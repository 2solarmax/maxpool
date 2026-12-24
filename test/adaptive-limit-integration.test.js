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
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const teach = limit => {
    const at = Date.now() - 41 * 60_000;
    am.restoreLimitState({ 'glm-a': { limit, provenLimit: 6, lastRefusalAt: at, lastDecreaseAt: at } });
    assert.equal(state().value, limit, 'the fixture restored the intended depth');
  };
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
  clock += 45 * 60_000; // the new reduction must postdate the previous successful trial
  teach(1);
  const baseline = am.acquireAccount({ profile: 'all' });
  assert.ok(baseline, 'fill the reduced working depth so real HTTP requests can trial');
  for (const kind of invalid) {
    await send(kind);
    assert.equal(state().learned, 1, `${kind} is not a successful recovery`);
  }
  await send('answer');
  assert.equal(state().learned, 2);
  am.releaseAccount(baseline, { neutral: true });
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

// Claude refusals traverse the real HTTP proxy; named-client pins select actual rows.
const ACCOUNT_429 = { type: 'rate_limit_error', message: 'Fixture pressure' };
const HEALTHY = { 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-5h-utilization': '0.3',
  'anthropic-ratelimit-unified-7d-utilization': '0.4' };
const sleep = globalThis.setTimeout;
const fixtureRefusal = (res, status, headers, error) => {
  res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '2', ...headers });
  res.end(JSON.stringify({ type: 'error', error }));
};

async function claudeFixture(t, { count = 2, oauth = false, glm = false } = {}) {
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  const upstreams = [], accounts = [];
  for (let i = 0; i < count; i++) {
    const upstream = { held: [], refusal: null, hits: 0 };
    const url = await listen(t, http.createServer((req, res) => {
      req.resume();
      assert.equal(req.url, '/v1/messages');
      upstream.hits++;
      if (upstream.refusal) upstream.refusal(res);
      else upstream.held.push(res);
    }));
    const name = `fixture-${i}`;
    accounts.push(oauth ? { name, upstream: url, type: 'oauth', accessToken: `synthetic-${i}`, expiresAt: Date.now() + 3600_000 }
      : { name, upstream: url, type: 'apikey', apiKey: `synthetic-${i}` });
    upstreams.push(upstream);
  }
  // Advance only the limiter's clock. Replacing global timers also advances HTTP
  // deadlines and uses different mock APIs on Node 18 and 22.
  let now = Date.now(), session = 0;
  const timers = new Map();
  const scheduleObservation = (fn, delay) => {
    const timer = setTimeout(fn, delay);
    timers.set(timer, { at: now + delay, fn });
    return timer;
  };
  t.after(() => { for (const timer of timers.keys()) clearTimeout(timer); });
  const am = new AccountManager(accounts, 0.9, { routingMode: 'balance', crossProviderFallbackPolicy: 'when-exhausted' }, { scheduleObservation });
  if (glm) {
    const upstream = await listen(t, http.createServer((req, res) => { req.resume(); reply(res, 200, answer); }));
    am.loadConfigProviders([{ name: 'fixture-glm', provider: 'zai', token: 'synthetic', upstream }]);
  }
  const proxy = await listen(t, createProxyServer(am, { upstream: accounts[0].upstream, queue: { enabled: false },
    proxy: { clients: [{ name: 'edge', key: 'fixture' }] } }));
  t.mock.method(Date, 'now', () => now);
  const tick = ms => {
    now += ms;
    for (const [timer, task] of timers) {
      if (task.at > now) continue;
      clearTimeout(timer);
      timers.delete(timer);
      task.fn(); // stale callbacks must also be harmless
    }
  };
  const send = async (i, body = message) => {
    const res = await post(`${proxy}/v1/messages`, body, { 'x-maxpool-session': `fixture-${session++}`,
      ...(i == null ? {} : { 'x-maxpool-pin-account': accounts[i].name }) });
    await res.text();
    return res.status;
  };
  async function hold(i, n = 1) {
    const up = upstreams[i], target = up.held.length + n;
    const requests = Promise.all(Array.from({ length: n }, () => send(i)));
    requests.catch(() => {});
    for (let j = 0; j < 400 && up.held.length < target; j++) await new Promise(resolve => sleep(resolve, 5));
    assert.equal(up.held.length, target, `pinned requests reached ${accounts[i].name}`);
    return { async finish(body = answer) {
      for (const res of up.held.splice(0, target)) reply(res, 200, body);
      assert.deepEqual(await requests, Array(n).fill(200));
    } };
  }
  const refuse = (i, headers = HEALTHY, error = ACCOUNT_429, status = 429) => {
    upstreams[i].refusal = res => fixtureRefusal(res, status, headers, error);
  };
  const state = i => {
    const s = am.limitStatus(am.accounts[i]);
    return [s.learned, s.gated, s.lastRefusalAt, s.trialFailures];
  };
  return { am, upstreams, send, hold, refuse, state, tick };
}

const untouched = [6, false, null, 0];
for (const oauth of [false, true]) {
  test(`Claude ${oauth ? 'OAuth' : 'API key'} learns only after an isolated healthy-window refusal`, async t => {
    const f = await claudeFixture(t, { oauth });
    const a = await f.hold(0, 4), b = await f.hold(1);
    f.refuse(0);
    const at = Date.now();
    assert.equal(await f.send(0), 429);
    assert.equal(f.am.accounts[0].rateLimitedUntil, at + 2000, 'cooldown starts immediately');
    assert.deepEqual(f.state(0), untouched);
    await b.finish();
    await a.finish(); // most recent completion now belongs to A; B's evidence still counts
    assert.equal(f.am.accounts[0].inFlight, 0);
    f.tick(29_999);
    assert.deepEqual(f.state(0), untouched);
    f.tick(1);
    assert.deepEqual(f.state(0), [2, true, at, 0], 'observed depth 5, not drain depth 0');
    assert.deepEqual(f.state(1), untouched);
  });
}

for (const invalidate of ['no real sibling answer', 'new lease']) {
  test(`Claude healthy-window 429 discarded with ${invalidate}`, async t => {
    const f = await claudeFixture(t);
    const a = await f.hold(0, 4), b = await f.hold(1);
    f.refuse(0);
    assert.equal(await f.send(0), 429);
    await b.finish(invalidate === 'no real sibling answer' ? { ...answer, stop_reason: 'refusal' } : answer);
    await a.finish();
    if (invalidate === 'new lease') {
      f.tick(2001);
      f.upstreams[0].refusal = res => reply(res, 200, answer);
      assert.equal(await f.send(0), 200);
    }
    f.tick(30_001);
    assert.deepEqual(f.state(0), untouched);
  });
}

for (const [label, headers, error, scoped] of [
  ['bare usage limit', {}, { type: 'rate_limit_error', message: 'You have reached your usage limit' }],
  ['usage limit with lagging meters', HEALTHY, { type: 'rate_limit_error', message: 'You have reached your usage limit' }],
  ['missing window', { ...HEALTHY, 'anthropic-ratelimit-unified-7d-utilization': '' }, ACCOUNT_429],
  ['five-hour wall', { ...HEALTHY, 'anthropic-ratelimit-unified-5h-utilization': '1' }, ACCOUNT_429],
  ['weekly wall', { ...HEALTHY, 'anthropic-ratelimit-unified-7d-utilization': '1' }, ACCOUNT_429],
  ['model wall', { ...HEALTHY, 'retry-after': '1800' }, ACCOUNT_429, true],
  ['explicit overload with long retry', { ...HEALTHY, 'retry-after': '1800' }, { type: 'overloaded_error', message: 'Overloaded' }],
]) {
  test(`Claude 429 ${label} preserves existing handling without learning`, async t => {
    const f = await claudeFixture(t);
    const a = await f.hold(0, 2), b = await f.hold(1);
    f.refuse(0, headers, error);
    assert.equal(await f.send(0), 429);
    const row = f.am.accounts[0];
    assert.equal(Boolean(row.quota.scopedWeekly?.sonnet?.reactive), Boolean(scoped));
    if (error.type === 'overloaded_error') assert.ok(row.provisionalUpstreamUntil > Date.now());
    else if (!scoped) assert.ok(row.rateLimitedUntil > Date.now());
    await b.finish();
    await a.finish();
    f.tick(30_001);
    assert.deepEqual(f.state(0), untouched);
  });
}

for (const overlap of [false, true]) {
  test(`Claude 429 does not learn from ${overlap ? 'overlapping fingerprints without promotion' : 'three staggered shared replies'}`, async t => {
    const f = await claudeFixture(t, { count: 4 });
    const a = await f.hold(0, 2), b = await f.hold(1, 2), c = await f.hold(2, 2), healthy = await f.hold(3);
    const delayed = [];
    for (let i = 0; i < 3; i++) f.upstreams[i].refusal = res => delayed.push(res);
    const responses = [];
    for (let i = 0; i < 3; i++) {
      responses.push(f.send(i));
      responses[i].catch(() => {});
      for (let j = 0; j < 400 && delayed.length <= i; j++) await new Promise(resolve => sleep(resolve, 5));
      assert.equal(delayed.length, i + 1);
    }
    for (let i = 0; i < 3; i++) {
      const error = overlap ? { ...ACCOUNT_429, message: ['First pressure', 'Second pressure', 'Third pressure'][i] } : ACCOUNT_429;
      fixtureRefusal(delayed[i], 429, HEALTHY, error);
      assert.equal(await responses[i], 429);
      for (let j = 0; j < 3; j++) assert.deepEqual(f.state(j), untouched);
      f.tick(3000); // short shared throttle may expire before the third reply
    }
    assert.equal(f.am.upstreamThrottle.count, overlap ? 0 : 1);
    await healthy.finish();
    await a.finish(); await b.finish(); await c.finish();
    f.tick(30_001);
    for (let i = 0; i < 3; i++) assert.deepEqual(f.state(i), untouched);
  });
}

for (const fallback of ['Claude', 'GLM']) {
  test(`Claude 529 cools the route without learning when ${fallback} answers`, async t => {
    const f = await claudeFixture(t, { count: fallback === 'Claude' ? 2 : 1, glm: fallback === 'GLM' });
    const a = await f.hold(0, 2);
    f.refuse(0, {}, { type: 'overloaded_error', message: 'Overloaded' }, 529);
    if (fallback === 'Claude') f.upstreams[1].refusal = res => reply(res, 200, answer);
    assert.equal(f.am.setRoutingMode('preferred', f.am.accounts[0].name), true);
    assert.equal(await f.send(), 200);
    assert.equal(f.upstreams[0].hits, 3, 'fallback followed a real wire 529');
    assert.ok(f.am.accounts[0].provisionalUpstreamUntil > Date.now());
    assert.deepEqual(f.state(0), untouched);
    await a.finish();
    f.tick(30_001);
    assert.deepEqual(f.state(0), untouched);
  });
}
