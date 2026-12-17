import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Prober } from '../src/prober.js';
import { createProxyServer } from '../src/server.js';

// Exercise the real proxy and the provider parsers. Only the test client can open a socket.
async function rig(t, { code = '1308', used = 100, cards = 1, weekly, offset = 0, expiresIn } = {}) {
  const am = new AccountManager([], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } });
  am.loadConfigProviders([{ name: 'fixture', provider: 'zai', token: 'fixture' }]);
  const [a] = am.accounts;
  const state = { used, cards, posts: [], turns: 0, reads: 0, lists: 0, unexpected: [] };
  const reset = Date.now() + 2 * 3600_000;
  const stamp = new Date(reset + offset + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  const client = globalThis.fetch;
  const json = (data, status = 200) => new globalThis.Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/v1/messages')) {
      state.turns++;
      if (!state.posts.length) return json({ error: { type: 'rate_limit_error', code,
        message: `[${code}][Usage limit reached. Your limit will reset at ${stamp}][fixture]` } }, 429);
      return json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'glm-5.3', content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (path.endsWith('/usage/quota/limit')) {
      state.reads++;
      if (state.beforeRead) await state.beforeRead();
      const limits = [{ type: 'TOKENS_LIMIT', unit: 3, percentage: state.used, nextResetTime: state.reset ?? reset }];
      if (weekly != null) limits.push({ type: 'CREDIT_LIMIT', unit: 6, percentage: state.weekly ?? weekly, nextResetTime: reset + 86400_000 });
      return json({ code: 200, data: { limits } });
    }
    if (path.endsWith('/customer-package-reset/list')) {
      state.lists++;
      if (state.beforeList) await state.beforeList();
      const fiveHourResets = Array.from({ length: state.cards }, (_, i) => ({ recordId: i + 1, grantType: 'DIRECT',
        expireTime: expiresIn ? new Date(Date.now() + expiresIn + 8 * 3600_000).toISOString().slice(0, 19) : `2099-12-2${5 - i} 12:00:00`, available: true }));
      fiveHourResets.push({ recordId: 7, grantType: 'DIRECT', expireTime: '2020-01-01 11:30:00', available: false });
      const weekResets = Array.from({ length: state.weekCards ?? 0 }, (_, i) => ({ recordId: i + 10,
        grantType: 'GLOBAL', expireTime: '2099-12-29 12:00:00', available: true }));
      return json({ code: 200, data: { fiveHourResets, weekResets, lastFiveHourResetTime: state.lastUse } });
    }
    if (path.endsWith('/customer-package-reset/use') && init.method === 'POST') {
      const post = JSON.parse(init.body);
      state.posts.push(post);
      state.beforeResponse?.();
      if (post.resetType === 'WEEK') state.weekCards--;
      else state.cards--;
      if (!state.lag) {
        state.used = 0;
        state.reset = reset + 3 * 3600_000;
      }
      return json({ code: 200, success: true, data: post.recordId });
    }
    state.unexpected.push(path);
    throw Error('unexpected network call');
  };
  a._subsCheckedAt = Date.now();
  a._outsideCheckedAt = Date.now();
  const logs = [];
  const prober = new Prober(am, { log: line => logs.push(line) });
  const pending = [];
  am.providerReactiveReset = (account, now, window) => {
    const work = window === '5h' ? prober.checkFiveHourNow(account, now) : prober.redeemWeeklyCardNow(account, now);
    pending.push(work);
    return work;
  };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'fixture' }, queue: { enabled: false } });
  t.after(() => {
    globalThis.fetch = client;
    proxy.close();
    proxy.closeAllConnections();
    assert.deepEqual(state.unexpected, []);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  async function send() {
    const res = await client(`http://127.0.0.1:${proxy.address().port}/v1/messages`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-maxpool-api-key': 'fixture', 'x-maxpool-profile': 'all', 'x-maxpool-provider': 'zai' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }) });
    await res.text();
    await Promise.all(pending);
    return res.status;
  }
  return { a, state, prober, send, am, logs, reset };
}

test('GLM: five-hour refusal checks the actual window immediately, redeems once and restores service', async t => {
  const { a, state, send } = await rig(t, { cards: 2 });
  assert.equal(await send(), 429);
  assert.equal(state.turns, 1, 'provider actually refused');
  assert.equal(state.posts.length, 1, 'one card before the scheduled sweep');
  assert.deepEqual(state.posts.map(p => [p.resetType, p.recordId, p.grantType]), [['FIVE_HOUR', 2, 'DIRECT']]);
  assert.equal(a.quota.weeklyAbsent, true);
  assert.equal(a.quota.providerSes, 0);
  assert.equal(a.resetCards.fiveHour.length, 1);
  assert.equal(a.rateLimitedUntil, null);
  assert.equal(await send(), 200);
  assert.equal(state.turns, 2);
});

test('GLM: a card arriving after refusal is picked up by the normal sweep', async t => {
  const { a, state, prober, send } = await rig(t, { cards: 0 });
  assert.equal(await send(), 429);
  assert.equal(state.turns, 1);
  assert.equal(state.posts.length, 0);
  state.cards = 1;
  await prober.probeProvider(a);
  assert.equal(state.posts.length, 1);
  assert.equal(await send(), 200);
});

for (const [label, opts] of [['short throttle', { code: '1302' }], ['monthly or unspecified', { code: '1310' }],
  ['not full', { used: 55 }], ['week also full', { weekly: 100 }], ['different window', { offset: -3600_000 }]]) {
  test(`GLM refuses without spending a session card: ${label}`, async t => {
    const { state, send } = await rig(t, opts);
    assert.equal(await send(), 429);
    assert.equal(state.turns, 1);
    assert.equal(state.posts.length, 0);
    if (opts.code) assert.equal(state.reads, 0);
  });
}

// Regression: a session-only plan, card ending before the next free refill.
test('GLM: recover the value of a nearly full five-hour window in the final 25 minutes', async t => {
  const { a, state, prober } = await rig(t, { used: 99, expiresIn: 25 * 60_000 });
  await prober.probeProvider(a);
  assert.equal(state.lists > 0, true);
  assert.equal(a.quota.weeklyAbsent, true);
  assert.equal(state.posts.length, 1, 'one expiring five-hour card');
  assert.equal(state.posts[0].resetType, 'FIVE_HOUR');
  assert.equal(a.resetOutcomes['5h'].util, 0.99);
  assert.equal(a.resetOutcomes['5h'].kind, 'spent as last resort');
});

test('GLM: lagging usage cannot spend a second card for the same five-hour window', async t => {
  const { a, state, prober, send } = await rig(t, { cards: 2 });
  state.lag = true;
  await prober.probeProvider(a);
  assert.equal(state.posts.length, 1);
  assert.equal(state.used, 100, 'provider still reports the old window');
  assert.equal(await send(), 200, 'a successful reset removes the old routing block');
  assert.equal(a.resetCards.fiveHour.length, 1);
  const expiry = Date.now() + 1000;
  const item = { id: 'expired', endsAt: expiry, window: '5h' };
  prober.am.observeResetInventory(a, [item], expiry - 1);
  prober.am.observeResetInventory(a, [{ ...item, expired: true }], expiry + 1);
  assert.equal(a.resetOutcomes['5h'].kind, 'expired unused');
  await prober.probeProvider(a);
  assert.equal(state.posts.length, 1);
  const restarted = new AccountManager([], 0.9);
  restarted.loadConfigProviders([{ name: 'fixture', provider: 'zai', token: 'fixture' }]);
  restarted.restoreQuotaState(prober.am.exportQuotaState());
  const [restored] = restarted.accounts;
  restored._subsCheckedAt = restored._outsideCheckedAt = Date.now();
  assert.equal(restored.quota.zaiSessionRedeemedUntil, a.quota.providerSesReset);
  const after = new Prober(restarted, { log() {} });
  await after.probeProvider(restored);
  assert.equal(state.posts.length, 1, 'same deadline still protected after restart');
  state.reset = a.quota.providerSesReset + 5 * 3600_000;
  await after.probeProvider(restored);
  assert.equal(state.posts.length, 2, 'the next full window is independent');
});

test('GLM: short of a full session with an ordinary card, the cached high reading is not authority', async t => {
  const { a, state, prober, reset } = await rig(t, { used: 40 });
  Object.assign(a.quota, { providerSes: 1, providerSesReset: reset, weeklyAbsent: true });
  await prober.probeProvider(a);
  assert.equal(a.quota.providerSes, 0.4);
  assert.equal(state.posts.length, 0);
});

for (const [label, change] of [
  ['disabled', a => { a.enabled = false; }],
  ['owned elsewhere', a => { a.poolBenchedBy = 'other'; }],
  ['outside use', a => { a.outsideUsage = { outside: true }; }],
  ['changed credential', a => { a.credential = 'replacement'; }],
  ['writer replaced', (_a, am) => { am.setWriterLease(false); }],
]) {
  test(`GLM: no redemption if ${label} during listing`, async t => {
    const { state, a, am, prober } = await rig(t);
    state.beforeList = () => change(a, am);
    await prober.probeProvider(a);
    assert.equal(state.lists, 1);
    assert.equal(state.posts.length, 0);
  });
}


test('GLM: concurrent checks do not overlap an active sweep or pay twice', async t => {
  const { a, state, prober, reset } = await rig(t, { cards: 2 });
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  state.beforeRead = () => { entered(); return gate; };
  state.lag = true;
  const sweep = prober.probeProvider(a);
  await started;
  const burst = Array.from({ length: 3 }, () => prober.checkFiveHourNow(a, reset));
  const week = prober.redeemWeeklyCardNow(a);
  await new Promise(resolve => setImmediate(resolve));
  const firstReads = state.reads;
  release();
  await Promise.all([sweep, ...burst, week]);
  assert.equal(firstReads, 1);
  assert.equal(state.posts.length, 1);
  assert.equal(state.reads, 3, 'one sweep, one refresh and one coalesced check');
});

test('GLM: a manual reset reported during listing blocks a second spend on old usage', async t => {
  const { a, state, prober } = await rig(t);
  const before = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  state.beforeList = () => { state.lastUse = before; };
  await prober.probeProvider(a);
  assert.equal(state.lists, 1);
  assert.equal(state.posts.length, 0);
});

test('GLM: an unrelated short throttle is not lifted by a scheduled session check', async t => {
  const { a, state, prober, am, logs } = await rig(t);
  am.markRateLimited(a.index, 60, { status: 429 });
  await prober.probeProvider(a);
  assert.equal(state.posts.length, 0);
  assert.equal(a.status, 'throttled');
  await prober.probeProvider(a);
  assert.equal(logs.filter(line => line.includes('card kept (short throttle in force)')).length, 1, 'reason logged once per window');
});

test('GLM: the no-card reason appears once, not on every full reading', async t => {
  const { a, state, prober, logs } = await rig(t, { cards: 0 });
  await prober.probeProvider(a);
  await prober.probeProvider(a);
  assert.equal(state.lists, 2);
  assert.equal(logs.filter(line => line.includes('no card available')).length, 1);
});


test('GLM: weekly reset protects both old deadlines from queued checks', async t => {
  const { a, state, prober, reset } = await rig(t, { weekly: 100 });
  state.lag = true;
  state.weekCards = 2;
  await Promise.all([prober.probeProvider(a), prober.redeemWeeklyCardNow(a)]);
  assert.deepEqual(state.posts.map(p => p.resetType), ['WEEK']);
  state.weekly = 1;
  await prober.checkFiveHourNow(a, reset);
  assert.equal(state.posts.length, 1, 'a weekly reset already cleared this session');
});

test('GLM: a separate throttle while the reset is in flight survives completion', async t => {
  const { a, am, state, send } = await rig(t);
  state.beforeResponse = () => am.markRateLimited(a.index, 60, { status: 429 });
  assert.equal(await send(), 429);
  assert.equal(state.posts.length, 1);
  assert.equal(a.status, 'throttled');
  assert.ok(a.rateLimitedUntil <= Date.now() + 61_000, 'short throttle did not inherit hours');
});

test('GLM: a second refusal for the redeemed session cannot keep it unavailable', async t => {
  const { a, am, state, send, reset } = await rig(t);
  const duplicate = () => am.markRateLimited(a.index, 7200, { status: 429, zaiSessionDeadline: reset });
  state.beforeResponse = duplicate;
  assert.equal(await send(), 429);
  assert.equal(a.status, 'active', 'same refusal during the write');
  duplicate();
  assert.equal(a.status, 'active', 'same refusal after the write');
  assert.equal(await send(), 200);
  assert.equal(state.posts.length, 1);
});

test('GLM: outside usage blocks a full session and logs the reason once', async t => {
  const { a, logs, prober, state, reset } = await rig(t);
  a.outsideUsage = { outside: true };
  await prober.checkFiveHourNow(a, reset);
  await prober.probeProvider(a);
  assert.equal(state.posts.length, 0);
  assert.equal(logs.filter(l => l.includes('card kept (outside usage)')).length, 1);
});
