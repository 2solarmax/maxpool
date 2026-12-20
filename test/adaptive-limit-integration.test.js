/* global Response */
// Real proxy, loopback providers. A service round ends only when the fixture releases
// its occupied slots. Arrivals (including refused sends) are counted before any release.
// Time jumps only across observed cooldowns, never during the throughput measurement.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function listen(t, server) {
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

const reply = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

function fakeProvider(cap, refusal) {
  const s = { cap, refusal, active: [], rejected: [], log: [], holdRefusals: false };
  s.handler = (req, res) => {
    req.resume();
    if (req.method !== 'POST' || req.url !== '/v1/messages') return reply(res, 404, {});
    const depth = s.active.length + 1;
    const refused = depth > s.cap;
    s.log.push({ refused, depth });
    if (!refused) s.active.push(res);
    else if (s.holdRefusals) s.rejected.push(res);
    else reply(res, 429, { error: s.refusal() });
  };
  s.reject = () => {
    s.holdRefusals = false;
    for (const res of s.rejected.splice(0)) reply(res, 429, { error: s.refusal() });
  };
  s.finish = () => {
    for (const res of s.active.splice(0)) {
      reply(res, 200, { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    }
  };
  return s;
}

async function until(ready, description) {
  const end = Date.now() + 4000;
  while (!ready() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(ready(), description);
}

test('adaptive limits end to end: Kimi learns its limit; a z.ai capacity drop settles; 1313 lowers what the router sends to that account only', { timeout: 60_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'maxpool-adaptive-limit-'));
  const env = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    await rm(home, { recursive: true, force: true });
  });
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'TMPDIR', 'LANG', 'TZ', 'SYSTEMROOT'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, MAXPOOL_CONFIG: join(home, 'fixture.json') });
  // First import of the production modules in this file: the environment above is in force.
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });

  const zai = (code) => () => ({ type: 'rate_limit_error', code, message: 'refused' });
  const zaiA = fakeProvider(6, zai('1302'));
  const zaiB = fakeProvider(6, zai('1302'));
  const kimi = fakeProvider(3, () => ({ type: 'rate_limit_reached_error', message: 'refused' }));
  am.loadConfigProviders([
    { name: 'glm-a', provider: 'zai', token: 'fixture-a', upstream: await listen(t, http.createServer(zaiA.handler)) },
    { name: 'glm-b', provider: 'zai', token: 'fixture-b', upstream: await listen(t, http.createServer(zaiB.handler)) },
    { name: 'kimi-a', provider: 'kimi', token: 'fixture-k', upstream: await listen(t, http.createServer(kimi.handler)) },
  ]);
  const row = (name) => am.accounts.find(a => a.name === name);
  const st = (name) => am.limitStatus(row(name));
  const proxy = await listen(t, createProxyServer(am, {
    upstream: 'http://127.0.0.1:1',
    proxy: { apiKey: 'fixture' },
    queue: { enabled: true, pollMs: 100, nonStreamMaxWaitMs: 180_000 },
  }));
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => realNow() + offset);
  const providers = [zaiA, zaiB, kimi];
  const occupied = () => providers.reduce((n, p) => n + p.active.length, 0);
  const finish = () => providers.forEach(p => p.finish());
  const abort = new AbortController();
  t.after(() => abort.abort());
  let id = 0;
  function wave(z, k) {
    const work = Promise.all(Array.from({ length: z + k }, async (_, i) => {
      const provider = i < z ? 'zai' : 'kimi';
      const session = `fixture-${provider}-${id++}`;
      const res = await fetch(`${proxy}/v1/messages`, {
        method: 'POST', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
        headers: { 'content-type': 'application/json', 'x-api-key': 'fixture', 'x-maxpool-profile': 'all',
          'x-maxpool-provider': provider, 'x-maxpool-session': session },
        body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: session }] }),
      });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.stop_reason, 'end_turn');
      assert.equal(body.content[0].text, 'ok');
      return provider;
    }));
    work.catch(() => {}); // a failed barrier may abort the pending clients
    return work;
  }
  function expireBench(name, since) {
    const a = row(name);
    assert.equal(a.status, 'throttled');
    assert.ok(a.rateLimitedUntil >= since + 60_000, `${name}: full provider cooldown`);
    assert.equal(am._isAvailable(a, { peek: true, now: a.rateLimitedUntil - 1 }), false);
    offset += a.rateLimitedUntil - Date.now(); // never edit the row or shorten its bench
  }

  // Kimi: six real leases before any answer. The last three wait through the
  // actual bench, then the production queue admits them at the new depth.
  kimi.holdRefusals = true;
  const initial = wave(6, 6);
  await until(() => kimi.rejected.length === 3 && occupied() === 9, 'initial upstream burst');
  const since = Date.now();
  kimi.reject();
  await until(() => am.queueState.waiting.length === 3, 'all three Kimi refusals queued');
  assert.equal(st('kimi-a').learned, 3);
  finish();
  await until(() => am.getGlobalInFlight() === 0, 'original leases drained');
  expireBench('kimi-a', since);
  await until(() => kimi.active.length === 3, 'Kimi refills three slots');
  finish();
  await initial;
  const kimiBefore = st('kimi-a').lastRefusalAt;
  assert.equal(st('glm-a').lastRefusalAt, null);
  assert.equal(st('glm-b').lastRefusalAt, null);

  async function drop(cap, code, sends, expected) {
    // Force the transition on A. Bring B back before delivering the 429s so
    // every rejected client can move. No response is released before all arrivals.
    am.setAccountEnabled(row('glm-b').index, false);
    zaiA.cap = cap;
    zaiA.refusal = zai(code);
    zaiA.holdRefusals = true;
    const pending = wave(sends, 0);
    await until(() => zaiA.rejected.length === sends - cap, `burst for ${code}`);
    assert.equal(row('glm-a').inFlight, sends);
    const start = Date.now();
    const cut = zaiA.log.length; // fixed before the first refusal reaches the worker
    am.setAccountEnabled(row('glm-b').index, true);
    zaiA.reject();
    await until(() => zaiB.active.length === sends - cap, `${code}: every overflow moved`);
    assert.equal(st('glm-a').learned, expected);
    assert.equal(st('glm-a').gated, true);
    finish();
    await pending;
    expireBench('glm-a', start);
    return cut;
  }

  // Six in flight at the first refusal -> floor(5 * .7) = 3. Independently
  // measured capacity per service round: 3 + 6 z.ai and 3 Kimi. Fill all slots
  // before releasing any. A second batch to make up for idle slots cannot count.
  const cut = await drop(3, '1302', 6, 3);
  const bStart = zaiB.log.length;
  const kStart = kimi.log.length;
  const rounds = 10;
  let completed = 0, completedZai = 0;
  for (let i = 0; i < rounds; i++) {
    const answers = wave(9, 3);
    await until(() => occupied() === 12, `round ${i}: all 12 slots filled concurrently`);
    finish();
    const served = await answers;
    completed += served.length;
    completedZai += served.filter(p => p === 'zai').length;
  }
  assert.ok(completed >= 0.9 * rounds * 12, `${completed}/120 completed across providers`);
  assert.ok(completedZai >= 0.9 * rounds * 9, `${completedZai}/90 completed on z.ai`);
  const aSends = zaiA.log.slice(cut), bSends = zaiB.log.slice(bStart);
  const zaiSends = [...aSends, ...bSends];
  const allSends = [...zaiSends, ...kimi.log.slice(kStart)];
  for (const sends of [zaiSends, allSends]) {
    const refused = sends.filter(e => e.refused).length;
    assert.ok(refused / sends.length < 0.05, `${refused} refusals in ${sends.length} attempted sends`);
  }
  assert.ok(aSends.length >= 30 && bSends.length >= 60, 'both accounts keep serving');
  assert.ok(aSends.every(e => e.depth <= 3), 'no oversend after the original cut');
  assert.equal(st('glm-a').learned, 3);

  const restricted = await drop(1, '1313', 3, 1);
  const sibling = zaiB.log.length;
  for (let i = 0; i < 3; i++) {
    const answers = wave(7, 0);
    await until(() => occupied() === 7, 'one ordinary slot on A and six on B');
    finish();
    await answers;
  }
  const attempts = zaiA.log.slice(restricted);
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every(e => !e.refused && e.depth === 1));
  assert.equal(zaiB.log.length - sibling, 18);
  assert.deepEqual([st('glm-b').lastRefusalAt, st('glm-b').value], [null, 6]);
  assert.deepEqual([st('kimi-a').lastRefusalAt, st('kimi-a').learned], [kimiBefore, 3]);
});

test('linked busy wait: a warm chat on a slow, busy cloud row moves at once; with routing.limits off the same fixture waits', { timeout: 20_000 }, async () => {
  // Imported here, not at the top: the first test must be the first to load the production
  // modules, after it has isolated the environment.
  const { remotePool, bootLink, bigBody, pinRefusal, postTurn } = await import('./link-fixture.js');
  // The cloud reports a limit of 2 and a 2-minute average: a slot frees in ~60 s, far longer
  // than a move costs (1.6 s + 20 ms/KB x 254 KB ≈ 6.7 s).
  const slowRows = [
    { name: 'cloud-a', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 },
      pinBusyAt: 2, load: { last15m: { avgMs: 120_000 } } },
    { name: 'cloud-b', type: 'oauth', accountUuid: 'U2', enabled: true, status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 },
      pinBusyAt: 2, load: { last15m: { avgMs: 120_000 } } },
  ];
  async function walk(off) {
    let warm = null;
    const remote = remotePool((pin, n) => {
      if (warm == null) { warm = pin; return 'sse'; }
      if (pin === warm && n === 2) return pinRefusal('pinned_account_busy', 1);
      return 'sse';
    }, { accounts: slowRows });
    const { am, port, cleanup } = await bootLink(remote);
    if (off) am.setLimitsSource(() => ({ mode: 'off' }));
    try {
      const body = bigBody(260_000, true);
      assert.equal((await postTurn(port, body)).status, 200);
      const t0 = Date.now();
      const r = await postTurn(port, body);
      assert.equal(r.status, 200, r.text.slice(0, 200));
      const waits = am.accounts.flatMap(a => a.loadEvents || []).filter(e => e.busyWaitMs > 0);
      return { hits: remote.hits, warm, ms: Date.now() - t0, waits: waits.length };
    } finally { await cleanup(); }
  }
  const control = await walk(true);
  assert.deepEqual(control.hits, [control.warm, control.warm, control.warm], 'positive control: mode off waits and retries the same cloud row');
  assert.equal(control.waits, 1, 'and the fixture records that wait');
  const adaptive = await walk(false);
  assert.equal(adaptive.hits.length, 3);
  assert.notEqual(adaptive.hits[2], adaptive.warm, 'adaptive: the turn moved to the other cloud row');
  assert.equal(adaptive.waits, 0, 'zero sticky waits on the linked busy path');
  assert.ok(adaptive.ms < 1000, `moved without waiting (${adaptive.ms} ms)`);
});

const message = { model: 'claude-sonnet-5-5', max_tokens: 32, messages: [{ role: 'user', content: 'fixture' }] };
const answer = { id: 'msg_reply', model: 'fixture', type: 'message', role: 'assistant',
  content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' };
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', signal: AbortSignal.timeout(5000),
  headers: { 'content-type': 'application/json', 'x-api-key': 'fixture', 'x-maxpool-profile': 'all', ...headers },
  body: JSON.stringify(body) });

for (const target of [1, 5]) {
  test(`a linked pin serves through depth ${target * 2} and refuses the next with the configured depth`, async t => {
    const { AccountManager } = await import('../src/account-manager.js');
    const { createProxyServer } = await import('../src/server.js');
    const { HOP_HEADER } = await import('../src/pool-link.js');
    let hits = 0;
    const upstream = await listen(t, http.createServer((req, res) => {
      req.resume(); hits++; reply(res, 200, answer);
    }));
    const am = new AccountManager([{ name: 'row', type: 'apikey', apiKey: 'fixture-row', upstream }], 0.9,
      { perAccountConcurrencyTarget: target });
    const url = await listen(t, createProxyServer(am, { upstream, queue: { enabled: false },
      proxy: { clients: [{ name: 'edge', key: 'fixture' }] } }));
    const pin = () => post(`${url}/v1/messages`, message, { [HOP_HEADER]: '1', 'x-maxpool-pin-account': 'row' });
    const depth = 2 * target;
    const hold = () => am.acquireAccount({ profile: 'all', pinAccount: 'row' });
    const held = Array.from({ length: depth - 1 }, hold);
    assert.ok(held.every(Boolean));
    assert.equal(am.getStatus().accounts[0].pinBusyAt, depth);
    const accepted = await pin();
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).stop_reason, 'end_turn');
    held.push(hold());
    assert.ok(held.at(-1));
    const busy = await pin();
    await busy.text();
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('x-maxpool-pin-refusal'), 'busy');
    assert.equal(busy.headers.get('x-maxpool-pin-limit'), String(depth));
    assert.equal(hits, 1);
    for (const l of held) am.releaseAccount(l, { neutral: true });
  });
}

test('HTTP: only a complete model answer spends a due trial or grows a recovery round', async t => {
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  let response = 'answer', hits = 0;
  const upstream = await listen(t, http.createServer((req, res) => {
    req.resume(); hits++;
    if (response === 'stream-refusal' || response === 'stream-answer') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [{ type: 'message_start', message: { id: 'msg_stream', model: 'fixture' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } },
        { type: 'message_delta', delta: { stop_reason: response === 'stream-answer' ? 'end_turn' : 'refusal' } },
        { type: 'message_stop' }];
      return res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    }
    if (response === 'error') return reply(res, 200, { type: 'error', error: { type: 'api_error' } });
    if (response === 'empty') return reply(res, 200, { ...answer, content: [] });
    reply(res, 200, response === 'refusal' ? { ...answer, stop_reason: 'refusal' } : answer);
  }));
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  am.loadConfigProviders([{ name: 'glm-a', provider: 'zai', token: 'fixture-a', upstream }]);
  const proxy = await listen(t, createProxyServer(am, { upstream, proxy: { apiKey: 'fixture' }, queue: { enabled: false } }));
  const state = () => am.limitStatus(am.accounts[0]);
  const teach = limit => am.restoreLimitState({ 'glm-a': { limit, provenLimit: 6, lastRefusalAt: Date.now() - 41 * 60_000 } });
  const send = async kind => {
    response = kind;
    const res = await post(`${proxy}/v1/messages`, { ...message, stream: kind.startsWith('stream') });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    // What the client saw: the real text for an answer, otherwise the refusal/error/empty shape.
    const seen = { 'stream-answer': 'answer', answer: 'answer', refusal: 'refusal', 'stream-refusal': 'refusal',
      error: 'api_error', empty: 'end_turn' }[kind];
    assert.ok(text.includes(seen), `${kind}: client received ${JSON.stringify(text.slice(0, 80))}`);
  };
  teach(6);
  const held = Array.from({ length: 6 }, () => am.acquireAccount({ profile: 'all' }));
  assert.ok(held.every(Boolean));
  const count = await post(`${proxy}/v1/messages/count_tokens`, message);
  await count.text();
  assert.equal(count.status, 429, 'a token count on a full row is not a trial');
  assert.equal(hits, 0);
  assert.deepEqual([state().trialInFlight, state().lastTrialAt], [0, null]);
  const invalid = ['refusal', 'stream-refusal', 'error', 'empty'];
  for (const kind of invalid) {
    await send(kind);
    assert.deepEqual([state().learned, state().provenLimit, state().trialInFlight, state().lastTrialAt], [6, 6, 0, null], kind);
  }
  await send('stream-answer');
  assert.deepEqual([state().learned, state().provenLimit], [7, 7]);
  for (const l of held) am.releaseAccount(l, { neutral: true });
  teach(1);
  for (const kind of invalid) {
    await send(kind);
    assert.equal(state().learned, 1, `${kind} is not a successful recovery`);
  }
  await send('answer');
  assert.equal(state().learned, 2);
});

for (const route of ['native', 'translated']) {
  test(`Codex ${route} HTTP 429: rounded quota walls preserve a learned limit; a rate limit below them cuts`, async t => {
    const { AccountManager } = await import('../src/account-manager.js');
    const { createProxyServer } = await import('../src/server.js');
    for (const [five, week, expected] of [['20', '99.9', 4], ['99.9', '20', 4], ['99.9', '99.9', 4], ['99.8', '99.8', 1]]) {
      const headers = { 'x-codex-primary-window-minutes': '300', 'x-codex-primary-used-percent': five,
        'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-used-percent': week,
        'content-type': 'application/json', 'retry-after': '5' };
      const error = { error: { code: 'rate_limit_exceeded', message: 'fixture' } };
      let hits = 0;
      const upstream = await listen(t, http.createServer((req, res) => {
        req.resume(); hits++; res.writeHead(429, headers); res.end(JSON.stringify(error));
      }));
      const am = new AccountManager([{ name: 'codex-a', type: 'oauth', provider: 'codex', codexAuth: 'native',
        accountUuid: 'user-a', organizationUuid: 'workspace-a', codexAccountId: 'workspace-a', accessToken: 'fixture-a',
        upstream: `${upstream}/v1/responses`, codexModels: [{ slug: 'gpt-6.2-sol' }] }], 0.9, { routingMode: 'balance' });
      const old = Date.now() - 60_000;
      am.restoreLimitState({ 'codex-a': { limit: 4, provenLimit: 6, lastRefusalAt: old } });
      const proxy = await listen(t, createProxyServer(am, { upstream, proxy: { host: '127.0.0.1', apiKey: 'fixture' },
        queue: { enabled: false } }, { async fetchNativeCodex() {
        hits++;
        return new Response(JSON.stringify(error), { status: 429, headers });
      } }));
      const res = route === 'native' ? await post(`${proxy}/maxpool/codex/v1/responses`,
        { model: 'gpt-6.2-sol', input: message.messages, store: false, stream: true }, { authorization: 'Bearer fixture' })
        : await post(`${proxy}/v1/messages`, message, { 'x-maxpool-provider': 'codex' });
      await res.text();
      assert.equal(res.status, 429);
      assert.equal(hits, 1);
      const row = am.accounts[0];
      assert.equal(row.status, 'throttled');
      assert.equal(Boolean(row.weeklyRefusal), week === '99.9' && five === '20');
      assert.equal(am.limitStatus(row).learned, expected, `5h ${five}%, week ${week}%`);
      assert.equal(am.limitStatus(row).lastRefusalAt === old, expected === 4);
    }
  });
}

// ── Claude: one rule for every family ───────────────────────────────────────────────────
// An API-key row is an Anthropic account (the Claude family). The real proxy classifies
// each 429 (classifyRateLimit → concurrencyRefusal) and only then applies the limit.
const claudeRow = (name, upstream) => ({ name, type: 'apikey', apiKey: `fixture-${name}`, upstream });

/** A Claude upstream that refuses once `cap` requests are in flight, with `refusal`
 *  (headers + error body) per status, holding the refusals until released. */
function fakeClaude(cap, reply) {
  const s = { cap, reply, active: [], rejected: [], log: [], hold: false };
  s.handler = (req, res) => {
    req.resume();
    if (req.method !== 'POST' || req.url !== '/v1/messages') return reply(res, 404, {});
    const depth = s.active.length + 1;
    const refused = depth > s.cap;
    s.log.push({ refused, depth });
    if (!refused) s.active.push(res);
    else if (s.hold) s.rejected.push(res);
    else s.reply(res);
  };
  s.release = () => { s.hold = false; for (const res of s.rejected.splice(0)) s.reply(res); };
  s.finish = () => {
    for (const res of s.active.splice(0)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    }
  };
  return s;
}

const ACCOUNT_429 = { type: 'rate_limit_error', message: 'Request pressure incident #1' };
// The bare `rate_limit_error` "limit" body is the per-account rate limit as the fixtures
// record it; the quota wordings and the spent buckets are the walls.
for (const [name, headers, body, lowers] of [
  ['the account rate limit (room in both windows)', { 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-5h-utilization': '0.3',
    'anthropic-ratelimit-unified-7d-utilization': '0.4' }, { type: 'rate_limit_error', message: 'limit' }, 'lower'],
  ['the account rate limit (no quota headers)', {}, { type: 'rate_limit_error', message: 'limit' }, 'lower'],
  ['a five-hour wall', { 'anthropic-ratelimit-unified-5h-utilization': '1', 'anthropic-ratelimit-unified-7d-utilization': '0.4' }, ACCOUNT_429, 'keep'],
  ['a weekly wall', { 'anthropic-ratelimit-unified-7d-utilization': '1' }, ACCOUNT_429, 'keep'],
  ['a quota body', {}, { type: 'rate_limit_error', message: 'This request would exceed your account limit' }, 'keep'],
  ['unified-status rejected', { 'anthropic-ratelimit-unified-status': 'rejected' }, { type: 'rate_limit_error', message: 'limit' }, 'keep'],
  ['an explicit shared throttle', { 'anthropic-ratelimit-unified-status': 'allowed' },
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'keep'],
]) {
  test(`Claude HTTP 429, ${name}: ${lowers === 'lower' ? 'the limit is cut by the one rule' : 'the limit is not a signal'}`, async t => {
    const { AccountManager } = await import('../src/account-manager.js');
    const { createProxyServer } = await import('../src/server.js');
    const error = body.error ? body : { type: 'error', error: body };
    const up = fakeClaude(6, (res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2', ...headers }); res.end(JSON.stringify(error)); });
    const upstream = await listen(t, http.createServer(up.handler));
    const am = new AccountManager([claudeRow('claude-a', upstream)], 0.9, { routingMode: 'balance' });
    const proxy = await listen(t, createProxyServer(am, { upstream, queue: { enabled: false }, proxy: { apiKey: 'fixture' } }));
    const row = am.accounts[0];
    // Before any refusal nothing queues: six requests are admitted at once and all served.
    const first = Array.from({ length: 6 }, () => post(`${proxy}/v1/messages`, message));
    await until(() => up.active.length === 6, 'six Claude requests in flight at once');
    up.finish();
    for (const r of first) assert.equal((await r).status, 200);
    assert.deepEqual([am.limitStatus(row).value, am.limitStatus(row).gated], [6, false]);
    // The seventh, refused while six run: the serving path classifies it.
    up.hold = true;
    const held = Array.from({ length: 6 }, () => post(`${proxy}/v1/messages`, message));
    await until(() => up.active.length === 6, 'six in flight again');
    const refused = post(`${proxy}/v1/messages`, message);
    await until(() => up.rejected.length === 1, 'the seventh is refused');
    up.release();
    await refused;
    assert.deepEqual([am.limitStatus(row).learned, am.limitStatus(row).gated],
      lowers === 'lower' ? [4, true] : [6, false], lowers === 'lower' ? 'six others in flight: floor(min(6, 6) x 0.7) = 4' : `${name}: no cut`);
    up.finish();
    for (const r of held) await r;
    // Every 429 benches its row for the retry-after (as before); only a limit signal
    // leaves a cut behind, and that is what the hour-long gate reads.
    assert.equal(am.limitStatus(row).lastRefusalAt !== null, lowers === 'lower', `${name}: ${lowers === 'lower' ? 'a counted refusal' : 'no counted refusal'}`);
  });
}

test('Claude HTTP 429, ambiguous: the cut is undone when a second account shows the same fingerprint', { timeout: 20_000 }, async t => {
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  const refuse = (res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' }); res.end(JSON.stringify({ type: 'error', error: ACCOUNT_429 })); };
  const a = fakeClaude(6, refuse);
  const b = fakeClaude(6, refuse);
  const upA = await listen(t, http.createServer(a.handler));
  const upB = await listen(t, http.createServer(b.handler));
  // Each account serves one profile, so a request's profile names the account it reaches.
  const am = new AccountManager([
    { ...claudeRow('claude-a', upA), profiles: ['a'] }, { ...claudeRow('claude-b', upB), profiles: ['b'] },
  ], 0.9, { routingMode: 'balance' });
  const proxy = await listen(t, createProxyServer(am, { upstream: upA, queue: { enabled: false }, proxy: { apiKey: 'fixture' } }));
  const [ra, rb] = am.accounts;
  const send = (profile) => post(`${proxy}/v1/messages`, message, { 'x-maxpool-profile': profile });
  const st = (row) => am.limitStatus(row);
  // Account A alone: six in flight, a seventh is refused with no quota headers and no
  // quota wording. A's cut stands until a second account shows the same fingerprint.
  a.hold = true;
  const six = Array.from({ length: 6 }, () => send('a'));
  await until(() => a.active.length === 6, 'six in flight on A');
  const seventh = send('a');
  await until(() => a.rejected.length === 1, 'A refuses its seventh');
  a.release();
  await seventh;   // no other route serves profile "a": the refusal reaches the client
  a.finish();
  for (const r of six) await r;
  assert.deepEqual([st(ra).learned, st(ra).gated], [4, true], 'fixture: A cut 6 -> 4 on its own ambiguous refusal');
  // Account B refuses the same way: the pool promotes a shared throttle and undoes A's cut.
  b.hold = true;
  const sixB = Array.from({ length: 6 }, () => send('b'));
  await until(() => b.active.length === 6, 'six in flight on B');
  const seventhB = send('b');
  await until(() => b.rejected.length === 1, 'B refuses its seventh with the same fingerprint');
  b.release();
  await seventhB;
  assert.ok(am.upstreamThrottle.until > 0, 'the shared throttle opened');
  assert.deepEqual([st(ra).learned, st(ra).gated, st(ra).lastRefusalAt], [6, false, null], 'A\'s cut was undone: the refusal was the provider\'s');
  assert.deepEqual([st(rb).learned, st(rb).gated], [6, false], 'and B never carried one');
  b.finish();
  for (const r of sixB) await r;
});

test('Claude HTTP 529: on one account it lowers the limit; the request-wide 529 that opens the shared throttle does not', { timeout: 20_000 }, async t => {
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  const overloaded = (res) => { res.writeHead(529, { 'content-type': 'application/json', 'retry-after': '2' }); res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })); };
  const st = (am, name) => am.limitStatus(am.accounts.find(r => r.name === name));
  // One account overloaded beside five of its own requests, the other healthy: the 529 is
  // this account's, so its limit is cut by the one rule and no shared throttle opens.
  {
    const a = fakeClaude(6, overloaded);
    const b = fakeClaude(6, overloaded);
    const upA = await listen(t, http.createServer(a.handler));
    const upB = await listen(t, http.createServer(b.handler));
    const am = new AccountManager([{ ...claudeRow('claude-a', upA), profiles: ['a'] }, { ...claudeRow('claude-b', upB), profiles: ['b'] }],
      0.9, { routingMode: 'balance' });
    const proxy = await listen(t, createProxyServer(am, { upstream: upA, queue: { enabled: false }, proxy: { apiKey: 'fixture' } }));
    const send = (profile) => post(`${proxy}/v1/messages`, message, { 'x-maxpool-profile': profile });
    a.hold = true;
    const six = Array.from({ length: 6 }, () => send('a'));
    await until(() => a.active.length === 6, 'six in flight on A');
    const seventh = send('a');
    await until(() => a.rejected.length === 1, 'A answers its seventh with a 529');
    a.release();
    await seventh;
    assert.deepEqual([st(am, 'claude-a').learned, st(am, 'claude-a').gated], [4, true], 'six others in flight: floor(min(6, 6) x 0.7) = 4: the account\'s own 529 cut its limit');
    assert.equal(st(am, 'claude-b').learned, 6, 'the healthy account is untouched');
    assert.equal(am.getStatus().upstreamThrottle.active, false, 'one account: no shared throttle');
    a.finish();
    for (const r of six) await r;
  }
  // Every eligible account answers the same 529: the provider is overloaded, the shared
  // throttle opens, and no account keeps a cut for it.
  {
    const a = fakeClaude(0, overloaded);
    const b = fakeClaude(0, overloaded);
    const upA = await listen(t, http.createServer(a.handler));
    const upB = await listen(t, http.createServer(b.handler));
    const am = new AccountManager([{ ...claudeRow('claude-c', upA), profiles: ['all'] }, { ...claudeRow('claude-d', upB), profiles: ['all'] }],
      0.9, { routingMode: 'balance' });
    const proxy = await listen(t, createProxyServer(am, { upstream: upA, queue: { enabled: false }, proxy: { apiKey: 'fixture' } }));
    const res = await post(`${proxy}/v1/messages`, message);
    await res.text();
    assert.equal(res.status, 529);
    assert.deepEqual([a.log.length, b.log.length], [1, 1], 'both accounts answered the same 529');
    assert.equal(am.getStatus().upstreamThrottle.active, true, 'the shared throttle opened');
    assert.deepEqual(am.accounts.map(r => [st(am, r.name).learned, st(am, r.name).gated, st(am, r.name).lastRefusalAt]),
      [[6, false, null], [6, false, null]], 'no account keeps a cut for the provider\'s overload');
  }
});
