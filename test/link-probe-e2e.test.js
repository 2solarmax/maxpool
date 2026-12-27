// Dead link, end to end (2026-11-18, revised 2026-11-30). A missed health check takes the
// link's rows out of routing for NEW requests, but never aborts a request the cloud is
// already serving: it is answered once, by the cloud (601 false DOWN verdicts in 18.7 h
// had aborted 20,935 such requests). A request is ended only by its own result, its own
// first-byte / idle timer, its request deadline or its client. A request-level link fault
// cools EVERY mirror on that link (provider rows included: a dead tunnel kills z.ai
// egress too) and fires an immediate probe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close, captureLog, attempts } from './link-fixture.js';

const STATUS = { accounts: [
  { name: 'reports@gomokka.com', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 } },
  { name: 'personal', type: 'oauth', accountUuid: 'U2', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 } },
  { name: 'glm', type: 'provider', provider: 'zai', keyFingerprint: 'fp1', enabled: true, status: 'active', quota: {} },
] };
const LOCAL_SSE = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_local"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
const MISS = async () => ({ status: null, error: 'timeout' });

async function rig(onMsg, { probeFn = MISS } = {}) {
  const hits = [];
  const held = [];
  const remote = http.createServer((req, res) => {
    if (req.url === '/maxpool/status') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(STATUS)); return; }
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); res.end('{}'); return; }
    req.resume();
    hits.push(req.headers['x-maxpool-pin-account']);
    held.push(res);
    onMsg(req, res, hits.length);
  });
  const remotePort = await listen(remote);
  let localHits = 0;
  const keyUp = http.createServer((req, res) => {
    localHits++;
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(LOCAL_SSE); });
  });
  const keyPort = await listen(keyUp);
  const upstream = http.createServer((req, res) => { res.writeHead(500); res.end('{}'); });
  const upPort = await listen(upstream);
  const am = new AccountManager([{ name: 'key', type: 'apikey', apiKey: 'sk-ant-x', upstream: `http://127.0.0.1:${keyPort}` }], 0.9);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${remotePort}`, key: 'mp-max' }, { probeFn });
  await link.poll();
  am.setPoolLinks([link]);
  am.scheduler.accountOrder = { version: 1, first: 'cloud', providers: ['claude', 'codex', 'zai', 'kimi'] };   // a cloud row is the natural pick
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false } });
  const port = await listen(proxy);
  return {
    am, link, hits, port, localHits: () => localHits,
    cleanup: async () => { am.setPoolLinks([]); for (const r of held) r.destroy?.(); await close(proxy); await close(remote); await close(keyUp); await close(upstream); },
  };
}

// A distinct conversation per call: no affinity carried from one test into the next.
let convo = 0;
const post = (port, signal) => { const id = `probe-e2e-${process.pid}-${++convo}`; return fetch(`http://127.0.0.1:${port}/v1/messages`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': id },
  body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 10, messages: [{ role: 'user', content: `hi ${id}` }] }), signal,
}); };
const until = async (cond, ms = 5_000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); } };
const quiet = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

const CLOUD_ANSWER = (id) => `event: message_start\ndata: {"type":"message_start","message":{"id":"${id}"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;

test('NEGATIVE CONTROL: a sustained DOWN does not abort a request the cloud is still serving — its original answer arrives exactly once', async () => {
  const r = await rig((req, res) => {
    // Pings go unanswered (probeFn misses) but the cloud IS working on this request.
    const t = setTimeout(() => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(CLOUD_ANSWER('msg_cloud_original')); }, 1_500);
    res.on('close', () => clearTimeout(t));
  });
  try {
    let out;
    let second;
    const lines = await captureLog(async () => {
      const p = post(r.port);
      await until(() => r.hits.length === 1);
      for (let i = 0; i < 8; i++) await r.link.probe();   // sustained: 8 misses, DOWN from the 3rd
      assert.equal(r.link.probeDown, true, 'the link is declared DOWN and stays down');
      assert.ok(r.am.accounts.filter(x => x.remote).every(x => x.enabled === false), 'new routing avoids the link at once');
      assert.equal(r.link._inflight?.size, 1, 'the request is still on the link, not aborted');
      // NEW requests avoid the DOWN link and are served locally.
      const other = await post(r.port);
      second = { status: other.status, text: await other.text() };
      assert.equal(r.link.probeDown, true);
      const res = await p;
      out = { status: res.status, text: await res.text() };
    });
    assert.equal(out.status, 200, out.text.slice(0, 200));
    assert.equal(out.text.split('msg_cloud_original').length - 1, 1, 'the original cloud answer is delivered exactly once');
    assert.doesNotMatch(out.text, /msg_local/, 'never re-sent to a local route');
    assert.equal(r.hits.length, 1, 'the cloud saw the request once');
    assert.equal(r.localHits(), 1, 'only the NEW request was served locally');
    assert.match(second.text, /msg_local/);
    assert.deepEqual(attempts(lines), [], `no failed attempt: ${attempts(lines).join('\n')}`);
    assert.ok(lines.some(l => /link "team" DOWN — no answer to 3 probes/.test(l)), 'the transition is still logged');
    assert.equal(r.link._inflight?.size ?? 0, 0, 'in-flight registry emptied in finally');
  } finally { await r.cleanup(); }
});

// A non-streaming request with a client deadline is only MOVED to another account while at least
// NONSTREAM_MIN_MOVE_MS (60 s) of that deadline remain (resendAllowed): a re-send that cannot finish
// is worse than the honest error. CI 2026-11-30 caught the first version of these tests using a
// 20 s deadline, so the dead hop (3 s) left 14 s and the request was correctly NOT re-sent.
async function deadLinkRun(deadlineMs) {
  const keys = ['MAXPOOL_LINK_HOP_CAP_MS', 'MAXPOOL_LINK_RETURN_MARGIN_MS'];
  const saved = keys.map(k => process.env[k]);
  process.env.MAXPOOL_LINK_HOP_CAP_MS = '3000';
  process.env.MAXPOOL_LINK_RETURN_MARGIN_MS = '1000';
  const r = await rig(() => { /* accepts, never answers */ });
  try {
    let out;
    const t0 = Date.now();
    const lines = await captureLog(async () => {
      const id = `probe-e2e-dead-${process.pid}-${++convo}`;
      const p = fetch(`http://127.0.0.1:${r.port}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': id, 'x-maxpool-deadline-ms': String(deadlineMs) },
        body: JSON.stringify({ model: 'claude-opus-5-5', stream: false, max_tokens: 10, messages: [{ role: 'user', content: `hi ${id}` }] }),
      });
      await until(() => r.hits.length === 1);
      for (let i = 0; i < 3; i++) await r.link.probe();
      assert.equal(r.link.probeDown, true);
      const res = await p;
      out = { status: res.status, text: await res.text() };
    });
    return { out, lines, ms: Date.now() - t0, hits: r.hits.length, localHits: r.localHits() };
  } finally {
    keys.forEach((k, i) => { if (saved[i] == null) delete process.env[k]; else process.env[k] = saved[i]; });
    await r.cleanup();
  }
}

test('a truly dead link is bounded by the REQUEST\'s own hop wait, not by the probe: the hop times out on its own and, with time left to finish, the request moves to the local route', { timeout: 30_000 }, async () => {
  // 100 s of patience: after the 3 s dead hop about 94 s remain, above the 60 s move floor.
  const { out, lines, ms, hits } = await deadLinkRun(100_000);
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.match(out.text, /msg_local/, 'served by the local account once the hop timed out');
  assert.ok(ms >= 2_500, `the probe did NOT cut it early (${ms} ms)`);
  assert.ok(ms < 12_000, `bounded by the hop wait, not the full deadline (${ms} ms)`);
  assert.equal(hits, 1);
  assert.ok(attempts(lines).some(l => /\(link_ttfb\)/.test(l) && /moved$/.test(l)), attempts(lines).join('\n'));
  assert.ok(!lines.some(l => /\(link_down\)/.test(l)));
});

test('a truly dead link with LESS than the 60 s move floor left: the request is not re-sent, and the honest error comes after the hop\'s own timeout (never earlier, never a probe cut)', { timeout: 30_000 }, async () => {
  // 20 s of patience: ~14 s remain after the dead hop, below the floor, so nothing is re-sent.
  const { out, lines, ms, hits, localHits } = await deadLinkRun(20_000);
  assert.equal(out.status, 502, out.text.slice(0, 200));
  assert.match(out.text, /unreachable/);
  assert.ok(ms >= 2_500 && ms < 12_000, `ended by the hop's own timer (${ms} ms)`);
  assert.equal(hits, 1);
  assert.equal(localHits, 0, 'not re-sent: it could not finish inside the client\'s patience');
  assert.ok(!lines.some(l => /\(link_down\)/.test(l)));
});

test('a cloud reply that already streamed real bytes is NOT cut by the probe', async () => {
  const r = await rig((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_cloud"}}\n\n');
    const t = setTimeout(() => res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'), 1_000);
    res.on('close', () => clearTimeout(t));
  });
  try {
    let out;
    await quiet(async () => {
      const res = await post(r.port);
      const reader = res.body.getReader();
      const first = await reader.read();
      assert.match(Buffer.from(first.value).toString(), /msg_cloud/, 'real bytes reached the client');
      // Age the hop's byte stamp so the F3 live-bytes veto does not apply: this test is
      // about the CUT skipping a hop that already sent real bytes once DOWN is declared.
      for (const e of r.link._inflight || []) e.lastByteAt = 0;
      for (let i = 0; i < 3; i++) await r.link.probe();
      assert.equal(r.link.probeDown, true);
      let rest = '';
      for (;;) { const c = await reader.read(); if (c.done) break; rest += Buffer.from(c.value).toString(); }
      out = { status: res.status, rest };
    });
    assert.equal(out.status, 200);
    assert.match(out.rest, /message_stop/, 'the cloud finished its reply');
    assert.equal(r.localHits(), 0, 'never re-sent to a local route');
    assert.equal(r.hits.length, 1);
  } finally { await r.cleanup(); }
});

// The probe itself answers here (the tunnel is fine as far as the 5 s ping knows) so
// the REQUEST-level fault path is what moves the request, not a probe cut.
const ALIVE = async () => ({ status: 200, error: null });
const DEAD = async () => ({ status: null, error: 'timeout' });
async function faultCase(onMsg, { probeFn = DEAD, expectLifted = false } = {}) {
  const r = await rig(onMsg, { probeFn });
  let probes = 0;
  const orig = r.link.probeNow.bind(r.link);
  r.link.probeNow = () => { probes++; return orig(); };
  try {
    let out;
    const lines = await captureLog(async () => { const res = await post(r.port); out = { status: res.status, text: await res.text() }; });
    assert.equal(out.status, 200, out.text.slice(0, 200));
    assert.match(out.text, /msg_local/);
    if (!expectLifted) assert.equal(r.hits.length, 1, `one link hop, then off the link: ${r.hits.join(', ')}`);
    assert.ok(probes >= 1, 'an immediate probe was fired');
    const now = Date.now();
    if (expectLifted) {
      // Probe FIRST (2026-11-18): the tunnel answered → nothing is benched link-wide.
      for (const m of r.am.accounts.filter(a => a.remote)) {
        assert.ok(!(m.cooldownUntil > now + 20_000), `${m.name}: an answering probe means no link-wide bench`);
      }
    } else {
      for (const m of r.am.accounts.filter(a => a.remote)) {
        assert.ok(m.cooldownUntil > now + 20_000, `${m.name} stays cooled while the probe gets no answer`);
      }
      assert.ok(r.am.accounts.some(a => a.remote && a.type === 'provider' && a.cooldownUntil > now + 20_000), 'provider mirror cooled too');
    }
    return lines;
  } finally { await r.cleanup(); }
}

test('request-level link fault (connection reset): every mirror on the link cooled + excluded, retry lands local, probeNow fired', async () => {
  await faultCase((req) => { req.socket.destroy(); });
});

test('a one-request blip on a LIVE tunnel: the immediate probe answers, so nothing is benched link-wide', async () => {
  await faultCase((req) => { req.socket.destroy(); }, { probeFn: ALIVE, expectLifted: true });
});
test('request-level link fault (no-headers timeout): same — and the throttle cooldown default still spares providers', { timeout: 60_000 }, async () => {
  const saved = process.env.MAXPOOL_LINK_TTFB_MS;
  process.env.MAXPOOL_LINK_TTFB_MS = '15000';   // the floor; the 120 s default stays untouched
  try {
    // The ping answers (tunnel alive, only the request hung): the request-level path
    // moves it as link_ttfb and, being probe-gated, lifts the link-wide bench. (With a
    // DEAD ping the probe declares the link down, which never aborts a request: see the
    // negative control above.)
    const lines = await faultCase(() => { /* never answers */ }, { probeFn: ALIVE, expectLifted: true });
    assert.ok(attempts(lines).some(l => /\(link_ttfb\)/.test(l)), attempts(lines).join('\n'));
  } finally { if (saved == null) delete process.env.MAXPOOL_LINK_TTFB_MS; else process.env.MAXPOOL_LINK_TTFB_MS = saved; }
  const am = new AccountManager([
    { name: 'c ☁', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 36e5 },
    { name: 'g ☁', type: 'provider', provider: 'zai', authToken: 'k' },
  ], 0.9);
  for (const a of am.accounts) a.remote = { linkName: 'team' };
  assert.deepEqual(am.markLinkMirrorsCooldown(am.accounts[0], 30_000).map(a => a.name), ['c ☁']);
  assert.deepEqual(am.markLinkMirrorsCooldown(am.accounts[0], 30_000, { includeProviders: true }).map(a => a.name), ['c ☁', 'g ☁']);
});

test('a pool answers /maxpool/ping keyless (before auth, never proxied) and the real probe sees 200', async () => {
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => { upstreamHits++; res.writeHead(500); res.end('{}'); });
  const upPort = await listen(upstream);
  const am = new AccountManager([{ name: 'key', type: 'apikey', apiKey: 'sk-ant-x' }], 0.9);
  const proxy = createProxyServer(am, { proxy: { clients: [{ name: 'max', key: 'mp-max' }] }, upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false } });
  const port = await listen(proxy);
  try {
    const { probeLink } = await import('../src/pool-link.js');
    const r = await probeLink(`http://127.0.0.1:${port}`);
    assert.equal(r.status, 200, 'strict-auth pool still answers the ping');
    assert.equal(upstreamHits, 0, 'never forwarded upstream');
  } finally { await close(proxy); await close(upstream); }
});
