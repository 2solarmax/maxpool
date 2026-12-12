// PER-PERSON ROUTING — the Mac <-> cloud link, round-1 review fixes (link-F1, R4 + link-F4,
// NEW-5, PP-3, link-F2, link-F3). The relaying Mac books the cloud row that REALLY served:
// named in band when the cloud's keep-alive already sent the headers, read before anything
// is booked, never on a ping. An error is charged to the row that produced it. A forced or
// preferred pick goes as that one row. A row the cloud says this link's person may not use
// is skipped, and a refusal for it cools nothing. An inconclusive early error keeps the
// negotiated protocol; a real rollback still turns it off.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { PoolLink, HOP_HEADER } from '../src/pool-link.js';
import { RoutingServiceAnalytics } from '../src/routing-service-analytics.js';
import { LINK_PER_PERSON_HEADER, PIN_ELIGIBLE_HEADER, SERVED_ACCOUNT_HEADER } from '../src/per-person-routing.js';
import { listen, close, bigBody, postTurn, mirror, captureLog } from './link-fixture.js';

beforeEach(() => { __serverTest.linkPerPersonCapable.clear(); __serverTest.linkGzipCapable.clear(); });

const SSE_OK = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_r1","usage":{"input_tokens":5,"output_tokens":1}}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const servedPing = (account) => `event: ping\ndata: ${JSON.stringify({ type: 'ping', maxpool_served: { account } })}\n\n`;
const oauth = (n) => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const statusRow = (name, extra = {}) => ({ name, type: 'oauth', accountUuid: `U-${name}`, enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 }, ...extra });

// A real cloud pool: max and ahmed are its people; `upstreamPlan(token, req, res)` answers
// the provider call (return true when handled).
async function bootCloud({ accounts = [{ name: 'a1' }, { name: 'a2' }], perPerson = { enabled: true }, queue = { enabled: false }, upstreamPlan = null } = {}) {
  const tokens = [];
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const tok = String(req.headers.authorization || '').replace('Bearer ', '');
    tokens.push(tok);
    if (upstreamPlan && await upstreamPlan(tok, req, res)) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(SSE_OK);
  });
  const upPort = await listen(upstream);
  const config = {
    proxy: { clients: [{ name: 'max', key: 'mp-max' }, { name: 'ahmed', key: 'mp-ahmed' }] },
    upstream: `http://127.0.0.1:${upPort}`, queue, accounts, routing: { perPerson },
  };
  const am = new AccountManager(accounts.map(a => oauth(a.name)), 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, config);
  proxy.prependListener('request', req => { if (req.url.startsWith('/v1/messages')) seen.push({ ...req.headers }); });
  const port = await listen(proxy);
  return { am, config, port, tokens, seen, cleanup: async () => { await close(proxy); await close(upstream); } };
}

async function bootMac(cloudPort, { key = 'mp-max', macConfig = {} } = {}) {
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key });
  await link.poll();
  am.setPoolLinks([link]);
  const mac = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false }, ...macConfig });
  const port = await listen(mac);
  return { am, link, port, cleanup: async () => { am.setPoolLinks([]); await close(mac); } };
}

// A scripted cloud: `/maxpool/status` lists `rows`; each /v1/messages call is answered by
// `plan(pin, n, req, res)`, which writes the whole reply itself.
async function scriptedCloud(rows, plan) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/maxpool/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accounts: typeof rows === 'function' ? rows() : rows }));
      return;
    }
    if (req.url === '/maxpool/ping') { res.writeHead(200); res.end(); return; }
    for await (const _ of req) { /* drain */ }
    hits.push({ pin: req.headers['x-maxpool-pin-account'], set: req.headers[PIN_ELIGIBLE_HEADER] || null });
    await plan(req.headers['x-maxpool-pin-account'], hits.length, req, res);
  });
  const port = await listen(server);
  return { port, hits, cleanup: () => close(server) };
}
const cap = req => ({ [LINK_PER_PERSON_HEADER]: `v1; hop=${req.headers[HOP_HEADER] || '0'}` });
const other = pin => (pin === 'a1' ? 'a2' : 'a1');
const report = am => am.routingService.snapshot();
const completedOn = (am, name) => report(am).accounts.find(a => a.name === name)?.completed || 0;

// ── link-F1 ─────────────────────────────────────────────────────────────────────────────

test('link-F1: a real cloud fails over behind its own keep-alive; the Mac books only the row that served', async () => {
  // a1 is Max's own, so the cloud tries it first; it answers 500 after the cloud's grace
  // keep-alive has already sent 200 headers naming a1. a2 serves the answer.
  const cloud = await bootCloud({
    accounts: [{ name: 'a1', assignedTo: 'max' }, { name: 'a2' }],
    queue: { enabled: false, streamForwardGraceMs: 30, heartbeatMs: 1000 },
    upstreamPlan: async (tok, _req, res) => {
      if (tok !== 'tok-a1') return false;
      await sleep(250);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"api_error","message":"boom"}}');
      return true;
    },
  });
  const mac = await bootMac(cloud.port);
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    const r = await postTurn(mac.port, bigBody(2000, true), { session: 's-f1' });
    assert.equal(r.status, 200, r.text);
    assert.match(r.text, /msg_r1/);
    assert.deepEqual(cloud.tokens, ['tok-a1', 'tok-a2'], 'a1 failed upstream, a2 served');
    assert.ok(cloud.seen[0][PIN_ELIGIBLE_HEADER], 'the request was negotiated');
    // The Mac's memory, accounting and next turn name a2 only.
    assert.deepEqual([...mac.am.conversationLastAccount.values()], ['a2 ☁']);
    assert.equal(mirror(mac.am, 'a2').completedRequests, 1);
    assert.equal(mirror(mac.am, 'a1').completedRequests || 0, 0);
    assert.equal(mirror(mac.am, 'a1').inFlight, 0);
    assert.equal(mirror(mac.am, 'a2').inFlight, 0);
    assert.equal(completedOn(mac.am, 'a2 ☁'), 1);
    assert.equal(completedOn(mac.am, 'a1 ☁'), 0);
    const r2 = await postTurn(mac.port, bigBody(2000, true), { session: 's-f1' });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(cloud.seen.at(-1)['x-maxpool-pin-account'], 'a2', 'the next turn is pinned to the row that served');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('link-F1: the cloud names the served account in band once its headers are out', async () => {
  const cloud = await bootCloud({
    accounts: [{ name: 'a1', assignedTo: 'max' }, { name: 'a2' }],
    queue: { enabled: false, streamForwardGraceMs: 30, heartbeatMs: 1000 },
    upstreamPlan: async (tok, _req, res) => {
      if (tok !== 'tok-a1') return false;
      await sleep(200);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"api_error","message":"boom"}}');
      return true;
    },
  });
  try {
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mp-max', 'x-maxpool-pin-account': 'a2', [HOP_HEADER]: '1', [PIN_ELIGIBLE_HEADER]: 'a2,a1' },
      body: bigBody(2000, true),
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get(SERVED_ACCOUNT_HEADER), 'a1', 'the keep-alive sent headers while a1 was trying');
    const at = text.indexOf('"account":"a2"');
    assert.ok(at > 0, `the served account rides a ping:\n${text}`);
    assert.ok(at < text.indexOf('message_start'), 'before the first answer byte');
  } finally { await cloud.cleanup(); }
});

for (const shape of ['split', 'coalesced']) {
  test(`link-F1: heartbeat naming a1, then a2 named in band (${shape} frames) — only a2 is booked`, async () => {
    const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (_pin, _n, req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: 'a1' });
      res.write(PING);
      await sleep(20);
      const named = servedPing('a2');
      if (shape === 'split') {
        res.write(named.slice(0, 17));
        await sleep(20);
        res.write(named.slice(17));
        await sleep(20);
        res.end(SSE_OK);
      } else {
        res.end(named + SSE_OK);
      }
    });
    // The Mac's own user is a named client, so the Mac writes its served line too.
    const mac = await bootMac(cloud.port, { macConfig: { proxy: { apiKey: 'tc-test', clients: [{ name: 'max', key: 'tc-test' }] } } });
    try {
      __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
      let r;
      const lines = await captureLog(async () => { r = await postTurn(mac.port, bigBody(2000, true), { session: `s-${shape}` }); });
      assert.equal(r.status, 200, r.text);
      const servedLines = lines.filter(l => l.startsWith('[Maxpool] served '));
      assert.equal(servedLines.length, 1, servedLines.join('\n'));
      // A mirror name has a space, so the audit field is JSON-quoted (PP-5).
      assert.match(servedLines[0], / account="a2 ☁" /, 'the served line names the row that served');
      assert.deepEqual([...mac.am.conversationLastAccount.values()], ['a2 ☁']);
      assert.equal(mirror(mac.am, 'a2').completedRequests, 1);
      assert.equal(mirror(mac.am, 'a1').completedRequests || 0, 0);
      assert.equal(completedOn(mac.am, 'a2 ☁'), 1);
      assert.equal(completedOn(mac.am, 'a1 ☁'), 0);
      assert.equal(mirror(mac.am, 'a1').inFlight + mirror(mac.am, 'a2').inFlight, 0);
    } finally { await mac.cleanup(); await cloud.cleanup(); }
  });
}

test('a plain pin whose headers a keep-alive already sent gets no in-band served-account ping', async () => {
  const cloud = await bootCloud({
    queue: { enabled: false, streamForwardGraceMs: 30, heartbeatMs: 1000 },
    upstreamPlan: async (tok, _req, res) => {
      if (tok !== 'tok-a1') return false;
      await sleep(200);   // past the grace: the cloud's keep-alive commits the headers first
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(SSE_OK);
      return true;
    },
  });
  try {
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mp-max', 'x-maxpool-pin-account': 'a1', [HOP_HEADER]: '1' },
      body: bigBody(2000, true),
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.match(text, /message_start/, 'the answer arrived');
    assert.doesNotMatch(text, /"account":/, `a plain pin carries no account-only ping:\n${text}`);
  } finally { await cloud.cleanup(); }
});

test('switch off on the cloud: an eligible set is ignored, so the pin stays plain (no account-only ping)', async () => {
  const cloud = await bootCloud({
    perPerson: { enabled: false },
    queue: { enabled: false, streamForwardGraceMs: 30, heartbeatMs: 1000 },
    upstreamPlan: async (tok, _req, res) => {
      if (tok !== 'tok-a1') return false;
      await sleep(200);   // past the grace: the cloud's keep-alive commits the headers first
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(SSE_OK);
      return true;
    },
  });
  try {
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mp-max', 'x-maxpool-pin-account': 'a1', [HOP_HEADER]: '1', [PIN_ELIGIBLE_HEADER]: 'a1,a2' },
      body: bigBody(2000, true),
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.deepEqual(cloud.tokens, ['tok-a1'], 'served on the pin, as a plain pin');
    assert.doesNotMatch(text, /"account":/, `switch off: the set is not read, so no account-only ping:\n${text}`);
  } finally { await cloud.cleanup(); }
});

test('link-F1: keep-alive pings and an error frame commit nothing', async () => {
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (_pin, _n, req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: 'a1' });
    res.write(PING);
    await sleep(20);
    res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n');
  });
  const mac = await bootMac(cloud.port);
  try {
    await postTurn(mac.port, bigBody(2000, true), { session: 's-pings' });
    assert.equal(mac.am.conversationLastAccount.size, 0, 'no row holds the conversation');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('link-F1: a last event with no closing blank line is still the answer', async () => {
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (pin, _n, req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: pin });
    res.write(PING);
    await sleep(20);
    res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_tail"}}');
  });
  const mac = await bootMac(cloud.port);
  try {
    await postTurn(mac.port, bigBody(2000, true), { session: 's-tail' });
    assert.deepEqual([...mac.am.conversationLastAccount.values()], [`${cloud.hits[0].pin} ☁`]);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('switch off: keep-alive pings and an error frame are the success v1.24.136 booked, and the conversation is noted on the first byte', async () => {
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (_pin, _n, req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: 'a1' });
    res.write(PING);
    await sleep(20);
    res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n');
  });
  const mac = await bootMac(cloud.port, { macConfig: { routing: { perPerson: { enabled: false } } } });
  try {
    const r = await postTurn(mac.port, bigBody(2000, true), { session: 's-off-pings' });
    assert.equal(r.status, 200);
    const row = mirror(mac.am, 'a1');
    assert.equal(row.completedRequests, 1, 'OFF: booked as a completed request, as v1.24.136');
    assert.deepEqual([...mac.am.conversationLastAccount.values()], [row.name], 'OFF: the conversation is noted on the first 2xx byte, a ping included');
    // A mirror row is only logged, never counted (no family, not a local row): 0 before and after.
    assert.equal(mac.am.getStatus().perPerson.last7d.served, 0);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('switch on: the same stream books nothing and names no served row (unchanged feature behaviour)', async () => {
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (_pin, _n, req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: 'a1' });
    res.write(PING);
    await sleep(20);
    res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n');
  });
  const mac = await bootMac(cloud.port);
  try {
    const r = await postTurn(mac.port, bigBody(2000, true), { session: 's-on-pings' });
    assert.equal(r.status, 200);
    assert.equal(mirror(mac.am, 'a1').completedRequests, 0, 'ON: no row is booked as served');
    assert.equal(mac.am.conversationLastAccount.size, 0, 'ON: no row holds the conversation');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('a cloud row whose owner names no client is no assignee on the Mac either', async () => {
  // The cloud has a client named ahmed; its a1 row says "Ahmed" (a case variant), exclusive.
  const cloud = await bootCloud({ accounts: [{ name: 'a1', assignedTo: 'Ahmed', exclusive: true }, { name: 'a2' }] });
  const mac = await bootMac(cloud.port);
  try {
    await mac.link.poll();
    const row = mirror(mac.am, 'a1');
    assert.equal(row.remoteAssignment?.ownerUnresolved, true, 'the cloud\'s verdict reaches the Mac');
    const { TUI } = await import('../src/tui.js');
    const tui = new TUI({ accountManager: mac.am, config: { proxy: { port: 3456 } }, saveConfig: async () => {} });
    const saved = { columns: process.stdout.columns, rows: process.stdout.rows, write: process.stdout.write };
    let buf = '';
    process.stdout.columns = 230; process.stdout.rows = 30;
    process.stdout.write = s => { buf += s; return true; };
    try { tui._render(); } finally { Object.assign(process.stdout, saved); }
    const plain = buf.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
    const line = plain.split(/\r?\n/).find(l => /^ {4}a1 /.test(l));
    assert.ok(line, 'the cloud row is on screen');
    assert.doesNotMatch(line, /Ahmed only|Assigned to *Ahmed/, 'an unresolved owner is never shown as the assignee');
    assert.match(line, /owner not found: Ahmed/, 'the note names the configured owner so it can be fixed');
    const shown = mac.am.getStatus().accounts.find(a => a.name === row.name).perPerson;
    assert.equal(shown.ownerUnresolved, true, '`maxpool status` sees it too');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('link-F1: the chunk scanner re-joins split events and skips pings, comments and errors', () => {
  const ri = { stream: true };
  const enc = s => Buffer.from(s);
  let st = __serverTest.scanLinkChunk(enc(': keep\n\n' + PING + 'event: pi'), ri, true);
  assert.equal(st.payload, false);
  st = __serverTest.scanLinkChunk(enc('ng\ndata: {"type":"ping","maxpool_served":{"account":"Q, one"}}\n\nevent: error\ndata: {"type":"error"}\n\n'), ri, true);
  assert.equal(st.payload, false);
  assert.equal(st.account, 'Q, one');
  st = __serverTest.scanLinkChunk(enc('event: message_start\ndata: {"type":"message_start"}\n\n'), ri, true);
  assert.equal(st.payload, true);
  // A name whose character is split across two chunks is read whole.
  const named = Buffer.from(servedPing('kü'));
  const cut = named.indexOf(Buffer.from('ü')) + 1;
  const ri2 = {};
  __serverTest.scanLinkChunk(named.subarray(0, cut), ri2, true);
  assert.equal(__serverTest.scanLinkChunk(named.subarray(cut), ri2, true).account, 'kü');
  const plain = {};
  assert.equal(__serverTest.scanLinkChunk(enc('  \n'), plain, false).payload, false);
  assert.equal(__serverTest.scanLinkChunk(enc('{"id":"m"}'), plain, false).payload, true);
});

// ── R4 + link-F4 ────────────────────────────────────────────────────────────────────────

test('R4: a 429 the cloud got from the row it chose (not the pin) cools that row, not the Mac\'s pick', async () => {
  let firstPin = null;
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (pin, n, req, res) => {
    if (n === 1) {
      firstPin = pin;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120', ...cap(req), [SERVED_ACCOUNT_HEADER]: other(pin) });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"limited"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: pin });
    res.end(SSE_OK);
  });
  const mac = await bootMac(cloud.port);
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    const r = await postTurn(mac.port, bigBody(2000, true), { session: 's-r4' });
    assert.equal(r.status, 200, r.text);
    const p = mirror(mac.am, firstPin), q = mirror(mac.am, other(firstPin));
    assert.ok(q.cooldownUntil > Date.now(), 'the row that was rate-limited is cooled');
    assert.ok(!(p.cooldownUntil > Date.now()), 'the healthy pick is not');
    assert.deepEqual(cloud.hits.map(h => h.pin), [firstPin, firstPin], 'the retry goes back to the healthy pick');
    assert.equal(p.inFlight + q.inFlight, 0);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('R4: a 5xx from the row the cloud chose is that row\'s failure, not the pick\'s', async () => {
  let firstPin = null;
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (pin, _n, req, res) => {
    firstPin ??= pin;
    res.writeHead(500, { 'content-type': 'application/json', ...cap(req), [SERVED_ACCOUNT_HEADER]: other(pin) });
    res.end('{"type":"error","error":{"type":"api_error","message":"boom"}}');
  });
  const mac = await bootMac(cloud.port);
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    await postTurn(mac.port, bigBody(2000, false), { session: 's-r4-5xx' });
    const p = mirror(mac.am, firstPin), q = mirror(mac.am, other(firstPin));
    assert.ok((q.consecutiveFailures || 0) >= 1, 'the failing row carries the failure');
    assert.equal(p.consecutiveFailures || 0, 0, 'the pick carries none');
    assert.equal(p.inFlight + q.inFlight, 0);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('R4: the cloud\'s no-acquire refusal names no served row and says why (mixed reasons)', async () => {
  const cloud = await bootCloud({ accounts: [{ name: 'a1', assignedTo: 'ahmed', exclusive: true }, { name: 'a2' }] });
  const ask = (pin, set) => fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'mp-max', 'x-maxpool-pin-account': pin, [HOP_HEADER]: '1', [PIN_ELIGIBLE_HEADER]: set },
    body: bigBody(2000, true),
  });
  try {
    const a2 = cloud.am.accounts.find(a => a.name === 'a2');
    // Pin a1 (Ahmed's exclusive row) with a2 cooling: refused as ineligible, nothing named.
    a2.cooldownUntil = Date.now() + 60_000;
    let r = await ask('a1', 'a1,a2');
    await r.text();
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('x-maxpool-pin-refusal'), 'ineligible');
    assert.equal(r.headers.get(SERVED_ACCOUNT_HEADER), null);
    // Pin a2 busy, a1 not Max's to use: the refusal is the pin's own busy.
    a2.cooldownUntil = null;
    a2.inFlight = cloud.am._pinBusyLimit(a2);
    r = await ask('a2', 'a2,a1');
    await r.text();
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('x-maxpool-pin-refusal'), 'busy');
    a2.inFlight = 0;
    // Pin a1 refused for Max, a2 free in the set: served on a2.
    r = await ask('a1', 'a1,a2');
    await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get(SERVED_ACCOUNT_HEADER), 'a2');
  } finally { await cloud.cleanup(); }
});

test('R4: a no-acquire busy refusal stays on the pick even if a stale served name rides along', async () => {
  let firstPin = null;
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (pin, n, req, res) => {
    if (n === 1) {
      firstPin = pin;
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1', 'x-maxpool-pin-refusal': 'busy', ...cap(req), [SERVED_ACCOUNT_HEADER]: other(pin) });
      res.end('{"type":"error","error":{"type":"pinned_account_busy","message":"x"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: pin });
    res.end(SSE_OK);
  });
  const mac = await bootMac(cloud.port);
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    const r = await postTurn(mac.port, bigBody(2000, true), { session: 's-busy' });
    assert.equal(r.status, 200, r.text);
    assert.ok(mirror(mac.am, firstPin).pinBusyUntil > 0, 'the busy mark is on the pick');
    assert.ok(!(mirror(mac.am, other(firstPin)).pinBusyUntil > 0), 'not on the stale name');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('R4 + PP-3: an "ineligible" refusal cools nothing; the Mac moves on and stops offering that row', async () => {
  let firstPin = null;
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (pin, n, req, res) => {
    if (n === 1) {
      firstPin = pin;
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '30', 'x-maxpool-pin-refusal': 'ineligible', ...cap(req) });
      res.end('{"type":"error","error":{"type":"pinned_account_unavailable","message":"x"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...cap(req), [SERVED_ACCOUNT_HEADER]: pin });
    res.end(SSE_OK);
  });
  const mac = await bootMac(cloud.port);
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    const r = await postTurn(mac.port, bigBody(2000, true), { session: 's-inel' });
    assert.equal(r.status, 200, r.text);
    const p = mirror(mac.am, firstPin);
    assert.ok(!(p.cooldownUntil > Date.now()), 'not cooled for everyone');
    assert.equal(cloud.hits[1].pin, other(firstPin), 'moved to the other row');
    assert.ok(!String(cloud.hits[1].set || '').split(',').includes(firstPin), 'and does not offer the refused row again');
    assert.equal(p.remoteLinkUsable, false);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

// ── NEW-5 ───────────────────────────────────────────────────────────────────────────────

test('NEW-5: an operator-preferred mirror goes as that one row; ordinary picks still negotiate', async () => {
  // a2 is Max's own on the cloud; the operator prefers a1 on the Mac.
  const cloud = await bootCloud({ accounts: [{ name: 'a1' }, { name: 'a2', assignedTo: 'max' }] });
  const mac = await bootMac(cloud.port);
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    assert.equal(mac.am.setRoutingMode('preferred', mirror(mac.am, 'a1').name), true);
    let r = await postTurn(mac.port, bigBody(2000, true), { session: 's-pref' });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(cloud.tokens, ['tok-a1'], 'the preferred row served although a2 is Max\'s own');
    assert.equal(cloud.seen[0][PIN_ELIGIBLE_HEADER], 'a1', 'a set of that one row');
    // The preferred row goes unavailable: ordinary failover, negotiated again.
    mirror(mac.am, 'a1').cooldownUntil = Date.now() + 60_000;
    r = await postTurn(mac.port, bigBody(2000, true), { session: 's-pref-2' });
    assert.equal(r.status, 200, r.text);
    assert.equal(cloud.tokens.at(-1), 'tok-a2');
    assert.equal(cloud.seen.at(-1)['x-maxpool-pin-account'], 'a2');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('NEW-5: a forced retry pin (selection pinnedAccountName) offers only that row', () => {
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  am.perPerson.setSources({ getConfig: () => ({ enabled: true }) });
  const rows = ['a1', 'a2'].map((n, i) => ({ name: `${n} ☁`, index: i, type: 'oauth', provider: 'anthropic', enabled: true, status: 'active', quota: {}, inFlight: 0, activeWeight: 0, remote: { linkName: 'team', remoteName: n, url: 'http://x' } }));
  const ri = { _linkPickForced: true };
  assert.deepEqual(am.linkEligibleNames(rows[0], ri), ['a1']);
});

// ── PP-3 ────────────────────────────────────────────────────────────────────────────────

test('PP-3: the cloud\'s status says, per row, whether the asking key\'s person may use it', async () => {
  const cloud = await bootCloud({ accounts: [{ name: 'a1', assignedTo: 'ahmed', exclusive: true }, { name: 'a2' }] });
  const status = async key => (await (await fetch(`http://127.0.0.1:${cloud.port}/maxpool/status`, { headers: { 'x-api-key': key } })).json())
    .accounts.reduce((m, a) => ({ ...m, [a.name]: a.perPerson?.linkUsable }), {});
  try {
    assert.deepEqual(await status('mp-max'), { a1: false, a2: true });
    assert.deepEqual(await status('mp-ahmed'), { a1: true, a2: true });
    cloud.config.routing.perPerson.enabled = false;
    assert.deepEqual(await status('mp-max'), { a1: true, a2: true }, 'switch off: nobody is kept off');
  } finally { await cloud.cleanup(); }
});

test('PP-3: the Mac skips a row the cloud keeps its link off, by the LINK identity, and follows a policy change', async () => {
  const cloud = await bootCloud({ accounts: [{ name: 'a1', assignedTo: 'ahmed', exclusive: true }, { name: 'a2' }] });
  // The Mac's own label for its user is "ahmed"; its link key is Max's. The link identity rules.
  const mac = await bootMac(cloud.port, { macConfig: { proxy: { apiKey: 'tc-test', clients: [{ name: 'ahmed', key: 'tc-test' }] } } });
  try {
    __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloud.port}`, true);
    assert.equal(mirror(mac.am, 'a1').remoteLinkUsable, false);
    for (let i = 0; i < 4; i++) assert.equal((await postTurn(mac.port, bigBody(2000, true), { session: `s-pp3-${i}` })).status, 200);
    assert.deepEqual(cloud.seen.map(h => h['x-maxpool-pin-account']), ['a2', 'a2', 'a2', 'a2'], 'never pinned to Ahmed\'s exclusive row');
    for (const h of cloud.seen) assert.ok(!h[PIN_ELIGIBLE_HEADER].split(',').includes('a1'), 'nor offered it');
    assert.equal(mirror(mac.am, 'a1').cooldownUntil || 0, 0, 'and never cooled it');
    // The cloud's owner lifts exclusivity: the next poll makes a1 usable again.
    cloud.config.accounts[0].exclusive = false;
    await mac.link.poll();
    mac.am.syncRemoteMirrors(mac.link);
    assert.equal(mirror(mac.am, 'a1').remoteLinkUsable, null);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('PP-3: the owner\'s own link may use the row', async () => {
  const cloud = await bootCloud({ accounts: [{ name: 'a1', assignedTo: 'ahmed', exclusive: true }, { name: 'a2' }] });
  const mac = await bootMac(cloud.port, { key: 'mp-ahmed' });
  try {
    assert.equal(mirror(mac.am, 'a1').remoteLinkUsable, null);
    assert.equal(mac.am._matchesRequest(mirror(mac.am, 'a1'), 'claude', { path: '/v1/messages' }), true);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('PP-3: a stale report stops steering picks', async () => {
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async () => {});
  const mac = await bootMac(cloud.port);
  try {
    const row = mirror(mac.am, 'a1');
    assert.equal(mac.am._matchesRequest(row, 'claude', { path: '/v1/messages' }), true);
    mac.am.noteRemoteLinkUsable(row, false);
    assert.equal(mac.am._matchesRequest(row, 'claude', { path: '/v1/messages' }), false, 'a fresh report is applied');
    mac.am.noteRemoteLinkUsable(row, false, Date.now() - 6 * 60_000);
    assert.equal(mac.am._matchesRequest(row, 'claude', { path: '/v1/messages' }), true, 'a stale one is not');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

// ── link-F2 ─────────────────────────────────────────────────────────────────────────────

test('link-F2: an early error without the header is inconclusive; a header-less success turns the set off', () => {
  const base = 'http://f2';
  const H = h => new globalThis.Headers(h);
  assert.equal(__serverTest.noteLinkPerPersonCapability(base, H({ [LINK_PER_PERSON_HEADER]: 'v1; hop=1' }), '1', 200), true);
  assert.equal(__serverTest.noteLinkPerPersonCapability(base, H({}), '1', 503), true, 'a restart refusal says nothing');
  assert.equal(__serverTest.linkPerPersonCapable.get(base), true);
  assert.equal(__serverTest.noteLinkPerPersonCapability(base, H({}), '1', 200), false, 'a rolled-back cloud\'s success turns it off');
  assert.equal(__serverTest.noteLinkPerPersonCapability(base, H({}), '1', 503), false, 'and an error does not turn it back on');
});

test('link-F2: negotiated → restart refusal → negotiated; negotiated → old cloud → bare pin', async () => {
  let mode = 'new';
  const cloud = await scriptedCloud([statusRow('a1'), statusRow('a2')], async (pin, _n, req, res) => {
    if (mode === 'restart') {
      mode = 'new';
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1', Connection: 'close' });
      res.end('{"type":"error","error":{"type":"restart_in_progress","message":"restarting"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(mode === 'new' ? cap(req) : {}) });
    res.end(SSE_OK);
  });
  const mac = await bootMac(cloud.port);
  try {
    assert.equal((await postTurn(mac.port, bigBody(2000, true), { session: 's-f2-0' })).status, 200);   // learns the protocol
    mode = 'restart';
    await postTurn(mac.port, bigBody(2000, true), { session: 's-f2-1' });
    assert.equal((await postTurn(mac.port, bigBody(2000, true), { session: 's-f2-2' })).status, 200);
    const last = cloud.hits.at(-1);
    assert.ok(last.set, `negotiated again after the restart refusal: ${JSON.stringify(cloud.hits)}`);
    mode = 'old';
    assert.equal((await postTurn(mac.port, bigBody(2000, true), { session: 's-f2-3' })).status, 200);
    assert.equal((await postTurn(mac.port, bigBody(2000, true), { session: 's-f2-4' })).status, 200);
    assert.equal(cloud.hits.at(-1).set, null, 'an old cloud\'s success turns the set off');
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

// ── link-F3 ─────────────────────────────────────────────────────────────────────────────

test('link-F3: a reroute moves the in-service count, the peak and the terminal booking', () => {
  let t = Date.UTC(2026, 11, 10, 9, 10);
  const rs = new RoutingServiceAnalytics(() => t);
  const trace = rs.begin({});
  trace.route('P');
  assert.equal(rs.servingAccounts.get('P'), 1);
  trace.reroute('Q');
  t += 1000;
  trace.finish('completed');
  const snap = rs.snapshot(24 * 3600_000, t);
  const row = n => snap.accounts.find(a => a.name === n) || { completed: 0, peakServing: 0 };
  assert.equal(row('Q').completed, 1);
  assert.equal(row('P').completed, 0);
  const hour = [...rs.hours.values()].at(-1);
  assert.equal(hour.accounts.get('Q').peakServing, 1);
  assert.equal(hour.accounts.get('P')?.peakServing || 0, 0, 'no peak invented on P');
  assert.equal(rs.servingAccounts.size, 0);
});

test('link-F3: a GLM row\'s hourly send moves to the row that sent, in the hour it was sent', () => {
  const zai = (n) => ({ name: n, type: 'provider', provider: 'zai', authToken: `tok-${n}`, upstream: 'http://127.0.0.1:9' });
  const am = new AccountManager([zai('g1'), zai('g2')], 0.9, { routingMode: 'balance' });
  const [g1, g2] = am.accounts;
  const realNow = Date.now;
  const t0 = Date.UTC(2026, 11, 10, 9, 59, 50);
  try {
    Date.now = () => t0;
    const lease = am.acquireAccount({ profile: 'all', model: 'glm-5.3' }, new Set([g2.index]));
    assert.equal(lease.account, g1);
    const h0 = [...g1.poolHourly.keys()][0];
    Date.now = () => t0 + 60_000;   // the next hour
    assert.equal(am.reattributeLease(lease, g2), true);
    assert.equal(g1.poolHourly.get(h0) || 0, 0, 'nothing left on the pick');
    assert.deepEqual([...g2.poolHourly.entries()], [[h0, 1]], 'one send, in the hour it was sent');
    am.releaseAccount(lease, { success: true, status: 200 });
    assert.equal(g1.inFlight + g2.inFlight, 0);
  } finally { Date.now = realNow; }
});
