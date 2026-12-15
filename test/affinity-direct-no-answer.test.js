// PER-PERSON ROUTING — the DIRECT path's booking parity with the link path (2026-12-11).
// The link path books a turn as served only once scanLinkChunk has seen the answer begin:
// an event that is neither a keep-alive ping nor an error frame. The direct path
// (streamResponse) used to book at its first realWrite, whatever that chunk carried, so a
// 2xx SSE answer made only of pings, or of pings and an error frame, counted as served:
// the "[Maxpool] served" line, the last7d count, the claim and the one return home.
// Walked through the real proxy over loopback (a real upstream, real acquire/release), not
// a hand-built streamResponse call. What reaches the client is asserted too: the fix only
// changes WHAT IS BOOKED, never a byte sent, a retry or a refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { listen, close, captureLog } from './link-fixture.js';

const oauth = (n) => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const ERROR_FRAME = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
const ANSWER = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m_a","usage":{"input_tokens":5,"output_tokens":1}}}\n\n'
  + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const JSON_REPLY = JSON.stringify({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 5, output_tokens: 1 } });

/** A pool of two Claude accounts behind one loopback upstream that answers each turn with
 *  `chunks` in order (strings are written one chunk at a time, then the stream ends). */
async function withPool(chunks, fn, { contentType = 'text/event-stream', people = ['p'] } = {}) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    const match = /^(?:Bearer )?tok-(a[12])$/.exec(req.headers.authorization || req.headers['x-api-key'] || '');
    seen.push(match?.[1]);
    res.writeHead(200, { 'content-type': contentType });
    if (contentType !== 'text/event-stream') { res.end(chunks.join('')); return; }
    let i = 0;
    const next = () => {
      if (i >= chunks.length) { res.end(); return; }
      res.write(chunks[i++]);
      setTimeout(next, 5);
    };
    next();
  });
  const upPort = await listen(upstream);
  const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, {
    proxy: { clients: people.map(n => ({ name: n, key: `mp-${n}` })) },
    upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false }, routing: { perPerson: { enabled: true } },
  });
  const port = await listen(proxy);
  try { await fn({ am, port, seen }); } finally { await close(proxy); await close(upstream); }
}

const post = async (port, { key = 'mp-p', session = 'sess-1', stream = true } = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-maxpool-session': session, accept: stream ? 'text/event-stream' : 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ model: 'claude-opus-4-8', stream, max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] }),
  });
  return { status: r.status, text: await r.text() };
};

const servedRows = lines => lines.filter(l => l.startsWith('[Maxpool] served '));
const claims = am => am.accounts.map(a => am.perPerson.ownerOf(a.name));

async function booked(am, port, opts) {   // one turn; what the pool booked for it
  const lines = await captureLog(async () => { await post(port, opts); });
  return { rows: servedRows(lines), served: am.getStatus().perPerson.last7d.served, claims: claims(am), reservations: am.perPerson.reservations.size };
}

test('a 2xx SSE of keep-alive pings only reaches the client unchanged and books nothing', async () => {
  await withPool([PING, PING, PING], async ({ am, port }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.equal(r.text, PING + PING + PING, 'every ping relayed byte for byte');
    const after = await booked(am, port, { session: 'sess-1' });
    assert.equal(after.rows.length, 0, `no served line for a ping-only answer:\n${after.rows.join('\n')}`);
    assert.equal(after.served, 0, 'the count did not move');
    assert.deepEqual(after.claims, [null, null], 'nothing is claimed');
    assert.equal(after.reservations, 0, 'the provisional claim is given back');
  });
});

test('a 2xx SSE of pings then an error frame reaches the client unchanged and books nothing', async () => {
  await withPool([PING, ERROR_FRAME], async ({ am, port }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.equal(r.text, PING + ERROR_FRAME, 'the pings and the error frame relayed byte for byte');
    const after = await booked(am, port, { session: 'sess-1' });
    assert.equal(after.rows.length, 0, `no served line for an error-only answer:\n${after.rows.join('\n')}`);
    assert.equal(after.served, 0);
    assert.deepEqual(after.claims, [null, null]);
    assert.equal(after.reservations, 0);
  });
});

test('an error frame split across two chunks, after a ping, is still read as no answer', async () => {
  const cut = Math.floor(ERROR_FRAME.length / 2);
  await withPool([PING, ERROR_FRAME.slice(0, cut), ERROR_FRAME.slice(cut)], async ({ am, port }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.equal(r.text, PING + ERROR_FRAME, 'the split frame is relayed byte for byte');
    const after = await booked(am, port, { session: 'sess-1' });
    assert.equal(after.rows.length, 0, `a split error frame must not read as an answer:\n${after.rows.join('\n')}`);
    assert.equal(after.served, 0);
    assert.deepEqual(after.claims, [null, null]);
    assert.equal(after.reservations, 0);
  });
});

test('pings then a real answer: booked exactly once, on the account that answered', async () => {
  await withPool([PING, PING, ANSWER], async ({ am, port, seen }) => {
    const lines = await captureLog(async () => {
      const r = await post(port);
      assert.equal(r.status, 200);
      assert.equal(r.text, PING + PING + ANSWER, 'pings and answer relayed byte for byte');
    });
    const rows = servedRows(lines);
    assert.equal(rows.length, 1, `exactly one served line:\n${rows.join('\n')}`);
    // placement is the claim kind; `pin=` (the category) is printed for every kind but direct.
    assert.match(rows[0], / placement=(claimed|own)(?: |$)/, 'booked as a served answer with its claim');
    assert.doesNotMatch(rows[0], / pin=/, 'a direct turn carries no pin category');
    assert.equal(seen.length, 1);
    const [answered] = seen;
    assert.ok(answered === 'a1' || answered === 'a2');
    assert.match(rows[0], new RegExp(` account=${answered} `), 'on the account that answered');
    assert.equal(am.perPerson.ownerOf(answered), 'p', 'the answering account is claimed');
    assert.equal(am.getStatus().perPerson.last7d.served, 1, 'counted once');
    assert.equal(am.perPerson.reservations.size, 0);
  });
});

test('an answer event split across chunks (after a ping) books once the event is whole', async () => {
  const cut = Math.floor(ANSWER.length / 3);
  await withPool([PING, ANSWER.slice(0, cut), ANSWER.slice(cut, 2 * cut), ANSWER.slice(2 * cut)], async ({ am, port }) => {
    const lines = await captureLog(async () => {
      const r = await post(port);
      assert.equal(r.status, 200);
      assert.equal(r.text, PING + ANSWER, 'the split answer relayed byte for byte');
    });
    const rows = servedRows(lines);
    assert.equal(rows.length, 1, `exactly one served line:\n${rows.join('\n')}`);
    assert.equal(am.getStatus().perPerson.last7d.served, 1);
    assert.equal(am.perPerson.reservations.size, 0);
  });
});

test('non-SSE is untouched: a plain JSON body books as before', async () => {
  await withPool([JSON_REPLY], async ({ am, port }) => {
    const lines = await captureLog(async () => {
      const r = await post(port, { stream: false });
      assert.equal(r.status, 200);
      assert.equal(r.text, JSON_REPLY);
    });
    const rows = servedRows(lines);
    assert.equal(rows.length, 1, `a plain body is booked at its first write, as before:\n${rows.join('\n')}`);
    assert.equal(am.getStatus().perPerson.last7d.served, 1);
  }, { contentType: 'application/json' });
});

test('request isolation: a ping-only turn books nothing for P and leaves Q\'s answered turn booked', async () => {
  await withPool([PING, PING], async ({ am, port }) => {
    const none = await booked(am, port, { key: 'mp-p', session: 'sess-p' });
    assert.equal(none.rows.length, 0, `nothing for P:\n${none.rows.join('\n')}`);
    assert.equal(none.served, 0);
  });
  await withPool([PING, ANSWER], async ({ am, port }) => {
    const some = await booked(am, port, { key: 'mp-q', session: 'sess-q' });
    assert.equal(some.rows.length, 1, `one row for Q:\n${some.rows.join('\n')}`);
    assert.match(some.rows[0], / person=q /);
    assert.equal(some.served, 1);
  }, { people: ['p', 'q'] });
});

test('request isolation: within one pool, Q\'s ping-only turn does not disturb P\'s answered turn', async () => {
  let answer = true;
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(answer ? PING + ANSWER : PING + ERROR_FRAME);
  });
  const upPort = await listen(upstream);
  const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, {
    proxy: { clients: [{ name: 'p', key: 'mp-p' }, { name: 'q', key: 'mp-q' }] },
    upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false }, routing: { perPerson: { enabled: true } },
  });
  const port = await listen(proxy);
  try {
    const lines = await captureLog(async () => {
      const ok = await post(port, { key: 'mp-p', session: 'sess-p' });
      assert.equal(ok.text, PING + ANSWER);
      answer = false;
      const bad = await post(port, { key: 'mp-q', session: 'sess-q' });
      assert.equal(bad.text, PING + ERROR_FRAME);
    });
    const rows = servedRows(lines);
    assert.equal(rows.length, 1, `only P's turn is booked:\n${rows.join('\n')}`);
    assert.match(rows[0], / person=p /);
    assert.equal(am.getStatus().perPerson.last7d.served, 1);
    assert.deepEqual(claims(am).filter(Boolean), ['p'], 'only the account P used is claimed, for P');
    assert.equal(am.perPerson.reservations.size, 0);
  } finally { await close(proxy); await close(upstream); }
});
