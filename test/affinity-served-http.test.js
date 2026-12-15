// PER-PERSON ROUTING — what the REAL serving pool books, over HTTP (round-1 review R2,
// NEW-2, off-F1, PP-6, tests-F8). The claim, last use, the one return home and the served
// line are booked at the first deliverable byte of the answer, by the account whose attempt
// delivered it: never on 2xx headers alone, never on a refused or broken attempt. Every
// successful request books exactly one served line, a forwarded count_tokens included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { listen, close, captureLog } from './link-fixture.js';

const oauth = (n) => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const zai = (n, port) => ({ name: n, type: 'provider', provider: 'zai', authToken: `tok-${n}`, upstream: `http://127.0.0.1:${port}` });
const SSE = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":5,"output_tokens":1}}}\n\n'
  + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const JSON_REPLY = JSON.stringify({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 5, output_tokens: 1 } });
const tokenOf = req => String(req.headers.authorization || req.headers['x-api-key'] || '').replace('Bearer ', '');

async function withPool(handler, accounts, fn, { queue = { enabled: false } } = {}) {
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    handler(req, res, body);
  });
  const upPort = await listen(upstream);
  const am = new AccountManager(accounts(upPort), 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, {
    proxy: { clients: [{ name: 'p', key: 'mp-p' }, { name: 'q', key: 'mp-q' }] },
    upstream: `http://127.0.0.1:${upPort}`, queue, routing: { perPerson: { enabled: true } },
  });
  const port = await listen(proxy);
  try { await fn({ am, port }); } finally { await close(proxy); await close(upstream); }
}

const post = async (port, { path = '/v1/messages', key = 'mp-p', stream = true, session = 'sess-1', headers = {}, text = 'hello' } = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-maxpool-session': session, ...headers },
    body: JSON.stringify({ model: 'claude-opus-4-8', stream, max_tokens: 10, messages: [{ role: 'user', content: text }] }),
  });
  return { status: r.status, text: await r.text() };
};
const served = lines => lines.filter(l => l.startsWith('[Maxpool] served '));

test('one served line per successful request: Claude stream, non-stream, forwarded count_tokens, GLM', async () => {
  await withPool((req, res) => {
    if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":12}'); return; }
    const stream = /"stream":true/.test(req.headers['x-test-body'] || '') || (req.headers.accept || '').includes('event-stream');
    if (stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(SSE); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON_REPLY);
  }, port => [oauth('a1'), zai('g1', port)], async ({ am, port }) => {
    const lines = await captureLog(async () => {
      assert.equal((await post(port, { stream: true, headers: { accept: 'text/event-stream' } })).status, 200);
      assert.equal((await post(port, { stream: false, session: 'sess-2' })).status, 200);
      assert.equal((await post(port, { path: '/v1/messages/count_tokens', stream: false, session: 'sess-3' })).status, 200);
      assert.equal((await post(port, { stream: false, session: 'sess-4', headers: { 'x-maxpool-provider': 'zai', 'x-maxpool-profile': 'all' } })).status, 200);
    });
    const rows = served(lines);
    assert.equal(rows.length, 4, `one row per request:\n${rows.join('\n')}`);
    assert.equal(rows.filter(l => / account=a1 family=anthropic /.test(l)).length, 3);
    assert.equal(rows.filter(l => / account=g1 family=zai /.test(l)).length, 1);
    assert.equal(am.getStatus().perPerson.last7d.served, 4);
    // The count did not move the conversation memory (no warm holder, no return spent).
    assert.equal([...am.conversationLastAccount.keys()].some(k => k.includes('sess-3')), false);
  });
});

test('200 headers then a broken body: the account that answered is booked, not the broken one', async () => {
  let broken = null;
  await withPool((req, res) => {
    const tok = tokenOf(req);
    broken ??= tok;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (tok === broken) { res.flushHeaders(); setTimeout(() => res.destroy(), 20); return; }
    res.end(SSE);
  }, () => [oauth('a1'), oauth('a2')], async ({ am, port }) => {
    const lines = await captureLog(async () => {
      const r = await post(port, { stream: true, headers: { accept: 'text/event-stream' } });
      assert.equal(r.status, 200);
      assert.match(r.text, /message_stop/);
    });
    const brokenName = broken.replace('tok-', '');
    const answered = brokenName === 'a1' ? 'a2' : 'a1';
    const rows = served(lines);
    assert.equal(rows.length, 1, `exactly one booked service:\n${rows.join('\n')}`);
    assert.match(rows[0], new RegExp(` account=${answered} `));
    assert.equal(am.perPerson.ownerOf(answered), 'p', 'the answering account is claimed');
    assert.equal(am.perPerson.ownerOf(brokenName), null, 'the broken attempt claims nothing');
    assert.equal(am.perPerson.reservations.size, 0, 'no provisional claim is left behind');
    assert.equal(am.getStatus().perPerson.last7d.served, 1);
  });
});

test('a refused attempt (503 before headers) books nothing; a client that leaves before a byte books nothing', async () => {
  let first = null;
  let hang = false;
  await withPool((req, res) => {
    const tok = tokenOf(req);
    first ??= tok;
    if (hang) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); setTimeout(() => res.destroy(), 400); return; }
    if (tok === first) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"type":"error","error":{"type":"overloaded_error","message":"busy"}}'); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(SSE);
  }, () => [oauth('a1'), oauth('a2')], async ({ am, port }) => {
    const lines = await captureLog(async () => {
      assert.equal((await post(port, { stream: true, headers: { accept: 'text/event-stream' } })).status, 200);
    });
    const refused = first.replace('tok-', '');
    assert.equal(served(lines).length, 1);
    assert.equal(am.perPerson.ownerOf(refused), null, 'the refusing account was not claimed');
    // A client that gives up before the first byte.
    hang = true;
    const ctl = new AbortController();
    const lines2 = await captureLog(async () => {
      const p = fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': 'mp-q', 'x-maxpool-session': 'sess-gone', accept: 'text/event-stream' },
        body: JSON.stringify({ model: 'claude-opus-4-8', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'bye' }] }),
      }).catch(() => null);
      await new Promise(r => setTimeout(r, 100));
      ctl.abort();
      await p;
      await new Promise(r => setTimeout(r, 600));
    });
    assert.equal(served(lines2).length, 0, 'nothing booked for a request that never delivered');
    assert.equal([...am.perPerson.assignments.values()].some(a => a.person === 'q'), false, 'Q claimed nothing');
    assert.equal(am.perPerson.reservations.size, 0);
  });
});

test('tests-F3: home full but healthy, a roomy borrowed row: served there at once, no queue ticket', async () => {
  const seen = [];
  await withPool((req, res) => {
    seen.push(tokenOf(req));
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(SSE);
  }, () => [oauth('a1'), oauth('a2')], async ({ am, port }) => {
    am.perPerson.assignments.set('a1', { person: 'p', since: Date.now(), lastUse: Date.now() });
    am.perPerson.assignments.set('a2', { person: 'q', since: Date.now(), lastUse: Date.now() });
    const home = am.accounts.find(a => a.name === 'a1');
    home.inFlight = 6; home.activeWeight = 18;            // full, but healthy
    let tickets = 0;
    const reg = am.registerQueuedRequest.bind(am);
    am.registerQueuedRequest = (...a) => { tickets++; return reg(...a); };
    const t0 = performance.now();
    const lines = await captureLog(async () => {
      assert.equal((await post(port, { stream: true, headers: { accept: 'text/event-stream' } })).status, 200);
    });
    const ms = performance.now() - t0;
    assert.deepEqual(seen, ['tok-a2'], 'the borrowed row served it');
    assert.equal(tickets, 0, 'no queue ticket was registered');
    assert.equal(am.queueState.waiting.length, 0);
    assert.match(served(lines)[0], /account=a2 .*placement=borrowed turn=new own_room=0 free_room=0$/);
    assert.ok(ms < 1000, `no added wait (${ms.toFixed(0)} ms end to end, upstream answers at once)`);
  }, { queue: { enabled: true } });
});
