// Dead link that COMES BACK (first live outage after v1.24.105, 2026-11-18 17:43Z): the
// laptop had no room of its own, so requests whose connection to the cloud failed were
// held; the link was back UP 18 s later but the mirrors stayed benched, so the held
// requests could not be released and NEW requests got "No route — 429 (cause: cooldown)".
//   1. the probe's UP lifts any LINK-FAULT bench still on that link's mirrors (never a
//      throttle/unavailable cooldown);
//   2. a request held after its own connection failed is released onto a revived mirror
//      once the link is UP.
// (2026-11-30: the probe no longer aborts requests itself; every hold here starts from a
// REAL per-request failure. Network-hold accounting is covered further down.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close, captureLog, attempts } from './link-fixture.js';

const STATUS = { accounts: [
  { name: 'continuity@gomokka.com', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 } },
  { name: 'mk@gomokka', type: 'oauth', accountUuid: 'U2', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 } },
  { name: 'glm6', type: 'provider', provider: 'zai', keyFingerprint: 'fp1', enabled: true, status: 'active', quota: {} },
] };
const CLOUD_SSE = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_cloud"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
const MISS = { status: null, error: 'timeout' };
const ANSWER = { status: 200, error: null };

/** A fake cloud whose tunnel can die and come back: while `dead`, it answers neither the
 *  probe nor requests (requests are accepted and never answered — a blackholed tunnel). */
async function rig({ queue = { enabled: true, pollMs: 50, heartbeatMs: 1_000 } } = {}) {
  // dead = the probe gets no answer; mode = what the cloud does with a request:
  // 'ok' answers it, 'reset' drops the connection, 'silent' accepts it and never answers.
  const state = { dead: false, mode: 'ok' };
  const hits = [];
  const held = [];
  const remote = http.createServer((req, res) => {
    if (req.url === '/maxpool/status') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(STATUS)); return; }
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); res.end('{}'); return; }
    req.resume();
    hits.push({ pin: req.headers['x-maxpool-pin-account'], dead: state.dead });
    if (state.mode === 'reset') { req.socket.destroy(); return; }
    if (state.mode === 'silent') { held.push(res); return; }
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(CLOUD_SSE); });
  });
  const remotePort = await listen(remote);
  const upstream = http.createServer((req, res) => { res.writeHead(500); res.end('{}'); });
  const upPort = await listen(upstream);
  // NO local capacity: the laptop's own accounts had no room during the outage.
  const am = new AccountManager([], 0.9);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${remotePort}`, key: 'mp-max' }, {
    probeFn: async () => (state.dead ? MISS : ANSWER),
  });
  await link.poll();
  am.setPoolLinks([link]);
  link.stop();   // the test drives probe() by hand; no timers
  const ends = [];
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${upPort}`, queue }, {
    onRequestEnd: (id, info) => ends.push(info),
  });
  const port = await listen(proxy);
  return {
    am, link, state, hits, port, ends, held,
    mirrors: () => am.accounts.filter(a => a.remote),
    cleanup: async () => { am.setPoolLinks([]); for (const r of held) r.destroy?.(); await close(proxy); await close(remote); await close(upstream); },
  };
}

let convo = 0;
const post = (port, stream = true, signal) => { const id = `recover-e2e-${process.pid}-${++convo}`; return fetch(`http://127.0.0.1:${port}/v1/messages`, {
  signal, method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': id },
  body: JSON.stringify({ model: 'claude-opus-5-5', stream, max_tokens: 10, messages: [{ role: 'user', content: `hi ${id}` }] }),
}); };
const until = async (cond, ms = 5_000, what = 'condition') => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)); } };
// A held stream commits its headers (200) at once, so bound the WHOLE body read, not the fetch.
const read = async (p) => { const res = await p; return { status: res.status, text: await res.text() }; };
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: not answered within ${ms} ms`)), ms).unref())]);
const down = async (link) => { for (let i = 0; i < 3; i++) await link.probe(); assert.equal(link.probeDown, true, 'probe declared DOWN'); };
const up = async (link) => { for (let i = 0; i < 2; i++) await link.probe(); assert.equal(link.probeDown, false, 'probe declared UP'); };

test('live sequence: the request\'s own connection fails during a DOWN, no local room, link back UP → held request is served by a cloud mirror (200), and a NEW request is served at once', { timeout: 30_000 }, async () => {
  const r = await rig();
  try {
    let held;
    const lines = await captureLog(async () => {
      r.state.dead = true;
      r.state.mode = 'reset';
      const p = post(r.port);
      await until(() => r.am.queueState.waiting.length === 1, 5_000, 'the failed request to be held');
      await down(r.link);
      for (const m of r.mirrors()) assert.equal(m.enabled, false, `${m.name}: out of routing while DOWN`);
      // The tunnel returns: the probe gets 2 answers → UP, which lifts the fault bench.
      r.state.dead = false;
      r.state.mode = 'ok';
      await up(r.link);
      const now = Date.now();
      for (const m of r.mirrors()) assert.ok(!((m.cooldownUntil || 0) > now), `${m.name}: UP lifted the link-fault bench (cooldownUntil=${m.cooldownUntil})`);
      held = await within(read(p), 5_000, 'the held request after UP');
    });
    assert.equal(held.status, 200);
    assert.match(held.text, /msg_cloud/, `served by the cloud once the link was back: ${held.text.slice(0, 300)}`);
    assert.doesNotMatch(held.text, /event: error/, 'no error frame on the held stream');
    assert.equal(r.ends[0]?.status, 200, `request log status: ${JSON.stringify(r.ends[0])}`);
    assert.match(String(r.ends[0]?.account), /☁$/, 'the request log names the cloud mirror that served it');
    assert.equal(r.hits.length, 2, 'one hop on the dead tunnel, one on the revived one');
    const a = attempts(lines);
    assert.ok(a.some(l => /\(pool_link_unreachable\)/.test(l) && /→ queued$/.test(l)), a.join('\n'));
    assert.ok(!lines.some(l => /\(link_down\)|hold gave up/.test(l)), 'the probe cut nothing and the hold did not give up');

    // A NEW request right after UP is served by a mirror — not a 429 "cooldown".
    const t0 = Date.now();
    const res2 = await within(read(post(r.port)), 3_000, 'a new request right after UP');
    assert.equal(res2.status, 200, res2.text.slice(0, 200));
    assert.match(res2.text, /msg_cloud/);
    assert.ok(Date.now() - t0 < 3_000);
  } finally { await r.cleanup(); }
});

test('UP lifts a LINK-FAULT bench on that link\'s mirrors (providers too) — never a throttle cooldown — and a new request is served, not 429', { timeout: 30_000 }, async () => {
  // Queue OFF: a stuck bench would answer the new request with an immediate 429.
  const r = await rig({ queue: { enabled: false } });
  try {
    await captureLog(async () => {
      const ms = r.mirrors();
      assert.equal(ms.length, 3);
      // A request-level link fault whose immediate probe got no answer benches every
      // mirror on the link for 30 s (the existing path; still correct while it is down).
      const cooled = r.am.markLinkMirrorsCooldown(ms[0], 30_000, { includeProviders: true });
      assert.equal(cooled.length, 3);
      // One row ALSO holds a later, unrelated cooldown (throttle / unavailable): UP must keep it.
      const throttled = ms[1];
      throttled.cooldownUntil = Date.now() + 90_000;
      r.state.dead = true;
      await down(r.link);
      r.state.dead = false;
      await up(r.link);
      const now = Date.now();
      assert.ok(!((ms[0].cooldownUntil || 0) > now), `${ms[0].name}: link-fault bench lifted on UP`);
      assert.ok(!((ms[2].cooldownUntil || 0) > now), `${ms[2].name}: provider mirror's link-fault bench lifted too`);
      assert.ok(throttled.cooldownUntil > now + 60_000, `${throttled.name}: a non-link cooldown survives UP`);
    });
    const res = await within(read(post(r.port)), 3_000, 'a new request right after UP');
    assert.equal(res.status, 200, `no "cooldown" 429 after UP: ${res.text.slice(0, 200)}`);
    assert.match(res.text, /msg_cloud/);
  } finally { await r.cleanup(); }
});


// ── Network-hold accounting (2026-11-30) ─────────────────────────────────────────────────────
// A request whose connection fails while the link is bad is HELD (no local room) and resumed
// when the link answers. The hold budget counts only time actually HELD, never the time the
// request spent being served between holds. `offset` moves the clock without sleeping.
import { __serverTest } from '../src/server.js';
const { networkMaxHolds } = __serverTest;
const span = ticket => ticket.deadlineAt - ticket.queuedAt;
const nearly = (actual, expected, what) => assert.ok(actual <= expected && actual >= expected - 1500, `${what}: ${actual} ms, expected ${expected} ms`);

/** First hold (connection reset), `firstHeldMs` later the link is UP and the request is on the
 *  wire again, `wireMs` after that the cloud drops that connection too → second hold. */
async function twoHolds(t, { stream, firstHeldMs, wireMs }) {
  let offset = 0;
  const wall = Date.now;
  t.mock.method(Date, 'now', () => wall() + offset);
  const r = await rig();
  const lines = [];
  const log = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  t.after(async () => { console.log = log; await r.cleanup(); });
  r.state.dead = true;
  r.state.mode = 'reset';
  const reply = read(post(r.port, stream));
  reply.catch(() => {});
  await until(() => r.am.queueState.waiting.length === 1, 5_000, 'the first hold');
  const first = { ...r.am.queueState.waiting[0] };
  await down(r.link);
  offset += firstHeldMs;
  r.state.dead = false;
  r.state.mode = 'silent';
  await up(r.link);
  await until(() => r.hits.length === 2 && r.am.queueState.waiting.length === 0, 5_000, 'the request to leave the first hold');
  offset += wireMs;
  r.state.dead = true;           // the probe misses, so this failure benches every mirror and the retry must hold
  r.held[0].destroy();
  await until(() => r.am.queueState.waiting.length === 1 || r.ends.length > 0, 5_000, 'the second hold or an answer');
  return { r, lines, reply, first, second: r.am.queueState.waiting[0] ? { ...r.am.queueState.waiting[0] } : null,
    finish: async () => { r.state.dead = false; r.state.mode = 'ok'; await up(r.link); return within(reply, 5_000, 'the reply after the second hold'); } };
}

test('streaming: a request cut twice, 250 s apart, is held again with exactly its unspent allowance (the reported scenario)', { timeout: 30_000 }, async t => {
  const x = await twoHolds(t, { stream: true, firstHeldMs: 10_000, wireMs: 240_000 });
  assert.ok(x.second, `a second hold exists (request ended: ${JSON.stringify(x.r.ends[0])})`);
  nearly(span(x.first), 120_000, 'first hold gets the whole soak budget');
  nearly(span(x.second), 110_000, 'second hold gets the budget minus the 10 s actually held — 240 s on the wire are not charged');
  const out = await x.finish();
  assert.equal(out.status, 200);
  assert.match(out.text, /msg_cloud/);
  assert.equal(x.r.hits.length, 3);
  assert.ok(!x.lines.some(l => l.includes('Network soak spent')), x.lines.filter(l => l.includes('Network soak')).join('\n'));
});

test('non-streaming: a request cut twice, 100 s apart, is held again with exactly its unspent 45 s allowance', { timeout: 30_000 }, async t => {
  const x = await twoHolds(t, { stream: false, firstHeldMs: 10_000, wireMs: 90_000 });
  assert.ok(x.second, `a second hold exists (request ended: ${JSON.stringify(x.r.ends[0])})`);
  nearly(span(x.first), 45_000, 'first hold gets the whole non-streaming budget');
  nearly(span(x.second), 35_000, 'second hold gets 45 s minus the 10 s held');
  const out = await x.finish();
  assert.equal(out.status, 200);
  assert.match(out.text, /msg_cloud/);
  assert.ok(!x.lines.some(l => l.includes('Network soak spent')));
});

test('streaming: the second hold is also limited by the request\'s lifetime against the 25 min stream ceiling, less a 30 s reserve', { timeout: 30_000 }, async t => {
  // 1430 s after arrival: 1500 - 30 - 1430 = 40 s of lifetime left, though 110 s of budget remain.
  const x = await twoHolds(t, { stream: true, firstHeldMs: 10_000, wireMs: 1_420_000 });
  assert.ok(x.second, `a second hold exists (request ended: ${JSON.stringify(x.r.ends[0])})`);
  nearly(span(x.second), 40_000, 'lifetime, not budget, limits this hold');
  await x.finish();
});

test('streaming: with less than the reserve left, no new hold starts — the honest error surfaces while the client is still there', { timeout: 30_000 }, async t => {
  const x = await twoHolds(t, { stream: true, firstHeldMs: 10_000, wireMs: 1_480_000 });
  assert.equal(x.second, null, 'no second hold');
  const out = await within(x.reply, 5_000, 'the error answer');
  assert.match(out.text, /event: error|unreachable|did not return/);
  assert.ok(x.lines.some(l => /Network soak spent \(request lifetime/.test(l)), x.lines.join('\n'));
  assert.equal(x.r.hits.length, 2, 'nothing was re-sent');
});

test('holds that end at once are finite: the request stops after the hold limit instead of re-queuing until the client dies', { timeout: 30_000 }, async () => {
  const r = await rig();
  try {
    r.state.mode = 'reset';     // every hop fails; the probe answers, so nothing is benched and each hold ends in ~0 ms
    let out;
    const lines = await captureLog(async () => { out = await within(read(post(r.port, false)), 10_000, 'a bounded failure'); });
    assert.equal(out.status, 502, out.text.slice(0, 200));
    assert.equal(lines.filter(l => /queueing request for up to/.test(l)).length, networkMaxHolds, 'exactly the hold limit');
    assert.ok(lines.some(l => /Network soak spent \(holds/.test(l)), lines.join('\n'));
    assert.ok(r.hits.length >= networkMaxHolds && r.hits.length <= 3 * (networkMaxHolds + 1), `bounded re-dispatch (${r.hits.length} hops)`);
  } finally { await r.cleanup(); }
});

test('a client that leaves during a network hold ends it: nothing is re-sent when the link comes back', { timeout: 30_000 }, async () => {
  const r = await rig();
  try {
    const ctl = new AbortController();
    await captureLog(async () => {
      r.state.dead = true;
      r.state.mode = 'reset';
      const reply = read(post(r.port, true, ctl.signal));
      reply.catch(() => {});
      await until(() => r.am.queueState.waiting.length === 1, 5_000, 'the hold');
      ctl.abort();
      await until(() => r.am.queueState.waiting.length === 0, 5_000, 'the hold to end with the client');
      r.state.dead = false;
      r.state.mode = 'ok';
      await up(r.link);
      await new Promise(resolve => setTimeout(resolve, 600));
    });
    assert.equal(r.hits.length, 1, 'the cancelled request was never replayed');
  } finally { await r.cleanup(); }
});


test('a non-streaming request with NO deadline header gets the 290 s hop cap at its first network hold; a streaming one gets none', { timeout: 30_000 }, async () => {
  for (const stream of [false, true]) {
    const r = await rig();
    try {
      await captureLog(async () => {
        r.state.dead = true;
        r.state.mode = 'reset';
        const reply = read(post(r.port, stream));
        reply.catch(() => {});
        await until(() => r.am.queueState.waiting.length === 1, 5_000, 'the hold');
        const info = r.am.queueState.waiting[0].requestInfo;
        if (stream) assert.equal(info.deadlineAt ?? null, null, 'streaming has its own ceiling, not a deadline');
        else assert.equal(info.deadlineAt - info.startedAt, 290_000, 'bounded like every deadline-bearing request, so a resumed hop cannot outlast the client');
      });
    } finally { await r.cleanup(); }
  }
});
