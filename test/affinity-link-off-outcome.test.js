// PER-PERSON ROUTING — the switch (owner 2026-12-10, SC 9). With routing.perPerson.enabled
// :false, a relayed reply must be accounted exactly as v1.24.136 (4f62a6a) accounted it.
// That release ended every link reply with finishLink({ success: status < 500 }), so a 2xx
// that carried only keep-alive pings and then an error frame was a SUCCESS on the mirror row.
// The feature reads such a stream as "no answer" (neutral, link_no_answer); that reading is
// feature behaviour and must not apply while the feature is off. Walked through the normal
// path: a real proxy relaying from a cloud over loopback, not a hand-built releaseAccount.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Resolve every application path against an empty home before loading the proxy.
const fakeHome = mkdtempSync(join(tmpdir(), 'maxpool-link-regression-'));
for (const name of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'LANG', 'TZ', 'SYSTEMROOT'].includes(name)) delete process.env[name];
}
Object.assign(process.env, { HOME: fakeHome, XDG_CONFIG_HOME: fakeHome, MAXPOOL_CONFIG: join(fakeHome, 'fixture.json') });
const { AccountManager } = await import('../src/account-manager.js');
const { createProxyServer } = await import('../src/server.js');
const { PoolLink } = await import('../src/pool-link.js');
const { listen, close, bigBody, postTurn, captureLog, mirror } = await import('./link-fixture.js');

const SSE_OK = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok"}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
// A 2xx stream that never answers: keep-alive pings, then an error frame, then end.
const PING_THEN_ERROR = 'event: ping\ndata: {"type":"ping"}\n\n'
  + 'event: ping\ndata: {"type":"ping"}\n\n'
  + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';

/** A cloud that answers each /v1/messages hop with `body` as an SSE stream. */
function cloud(body) {
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/maxpool/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accounts: [
        { name: 'personal', type: 'oauth', accountUuid: 'U2', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 } },
      ] }));
      return;
    }
    if (req.url === '/maxpool/ping') { res.writeHead(200); res.end(); return; }
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); res.end('{}'); return; }
    req.resume();
    hits.push(req.headers['x-maxpool-pin-account'] || '?');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(body);
  });
  return { server, hits };
}

/** A Mac wired the way src/index.js wires it: the switch is read live from routing.perPerson. */
async function bootMac(remote, enabled) {
  const am = new AccountManager([], 0.9);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${remote.port}`, key: 'mp-max' });
  await link.poll();
  am.setPoolLinks([link]);
  // The switch is read by createProxyServer off config.routing.perPerson (src/server.js,
  // setPerPersonSource); passing it there is how production turns the feature off.
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false }, routing: { perPerson: { enabled } } });
  const port = await listen(proxy);
  return { am, port, cleanup: async () => { am.setPoolLinks([]); await close(proxy); await close(remote.server); } };
}

// One turn, relayed. Returns what the Mac booked on the mirror row that served it.
async function relayedTurn(mac, session) {
  const row = mirror(mac.am, 'personal');
  const before = {
    completed: row.completedRequests, failed: row.failedRequests, lastSuccessAt: row.lastSuccessAt,
    lastError: row.lastError, lastStatus: row.lastStatus, inFlight: row.inFlight,
  };
  const { status, text } = await postTurn(mac.port, bigBody(2000, true), { session });
  assert.equal(status, 200, `the relay itself answered 200: ${text.slice(0, 200)}`);
  // The keep-alive and the error frame are relayed verbatim; the client is not shown a local error.
  assert.ok(!text.includes('Maxpool'), `no locally generated error body: ${text.slice(0, 200)}`);
  const after = {
    completed: row.completedRequests, failed: row.failedRequests, lastSuccessAt: row.lastSuccessAt,
    lastError: row.lastError, lastStatus: row.lastStatus, inFlight: row.inFlight,
  };
  return { before, after, text };
}

test('switch OFF: a relayed 2xx of pings then an error frame is the success it was in v1.24.136', async () => {
  const remote = cloud(PING_THEN_ERROR);
  remote.port = await listen(remote.server);
  const mac = await bootMac(remote, false);
  try {
    const { before, after, text } = await relayedTurn(mac, 's-off-1');
    assert.match(text, /event: ping/, 'the stream under test is the ping-then-error one');
    assert.match(text, /event: error/, 'the stream under test is the ping-then-error one');
    // 4f62a6a: finishLink({ success: ctx.status < 500, status: ctx.status }) — nothing else.
    assert.equal(after.completed, before.completed + 1, 'OFF: booked as a completed request, as in v1.24.136');
    assert.equal(after.failed, before.failed, 'OFF: not a failure');
    assert.equal(after.lastStatus, 200, 'OFF: last status is the relayed 2xx');
    assert.equal(after.lastError, before.lastError, 'OFF: no error text on the row');
    assert.ok(Number.isFinite(after.lastSuccessAt) && after.lastSuccessAt > (before.lastSuccessAt ?? 0), 'OFF: first success sets the timestamp');
    assert.equal(after.inFlight, 0, 'the lease is released');
  } finally { await mac.cleanup(); }
});

test('switch OFF: the per-person reading of that stream is not applied — no link_no_answer release', async () => {
  const remote = cloud(PING_THEN_ERROR);
  remote.port = await listen(remote.server);
  const mac = await bootMac(remote, false);
  try {
    const seen = [];
    const orig = mac.am.releaseAccount.bind(mac.am);
    mac.am.releaseAccount = (lease, outcome = {}) => { seen.push({ ...outcome }); return orig(lease, outcome); };
    await postTurn(mac.port, bigBody(2000, true), { session: 's-off-2' });
    const releases = seen.filter(o => o.status != null || o.success != null || o.neutral);
    assert.equal(releases.length, 1, `exactly one outcome release for the hop: ${JSON.stringify(seen)}`);
    assert.equal(releases[0].neutral, undefined, `OFF: not neutral — ${JSON.stringify(releases[0])}`);
    assert.equal(releases[0].error, undefined, `OFF: no link_no_answer — ${JSON.stringify(releases[0])}`);
    assert.equal(releases[0].success, true, `OFF: a success — ${JSON.stringify(releases[0])}`);
  } finally { await mac.cleanup(); }
});

test('switch ON: the same stream is the feature\'s own neutral no-answer (unchanged)', async () => {
  const remote = cloud(PING_THEN_ERROR);
  remote.port = await listen(remote.server);
  const mac = await bootMac(remote, true);
  try {
    const { before, after } = await relayedTurn(mac, 's-on-1');
    assert.equal(after.completed, before.completed, 'ON: nothing is booked as served');
    assert.equal(after.failed, before.failed, 'ON: neutral, so not a failure either');
    assert.equal(after.lastStatus, before.lastStatus, 'ON: the row keeps its last status');
  } finally { await mac.cleanup(); }
});

test('switch OFF: a stream that does answer is a success, as before', async () => {
  const remote = cloud(SSE_OK);
  remote.port = await listen(remote.server);
  const mac = await bootMac(remote, false);
  try {
    const logs = await captureLog(async () => {
      const { before, after, text } = await relayedTurn(mac, 's-off-3');
      assert.match(text, /message_start/, 'the stream under test is the answering one');
      assert.equal(after.completed, before.completed + 1);
      assert.equal(after.failed, before.failed);
    });
    assert.ok(!logs.some(l => l.includes('per-person routing')), 'OFF: no per-person log line');
  } finally { await mac.cleanup(); }
});
