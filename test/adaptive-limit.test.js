/* global Response */
// Real leases and a controlled wall clock, including the actual provider bench.
// U1 and U5's admission regression live in adaptive-limit-regression.test.js (AccountManager
// only, so they fail on the old code at the assertion). A served request here carries the
// service trace the serving path writes (terminal 'completed'): only a real model answer grows
// a limit or promotes a trial.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { __serverTest, createProxyServer } from '../src/server.js';
import { sanitizePerPersonConfig, routingFromDisk, applyTerminalSave, perPersonSwitchOf } from '../src/per-person-routing.js';
import { trialJitterMs } from '../src/adaptive-limit.js';
import { codexConcurrencyRefusal } from '../src/codex-quota.js';

const { stickyBusyWaitEligible, concurrencyRefusal, classifyRateLimit } = __serverTest;

const MIN = 60_000;
const HOUR = 60 * MIN;
const glm = (name) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://glm', profiles: ['all'] });
const kimi = (name) => ({ name, type: 'provider', provider: 'kimi', apiKey: 'k', upstream: 'http://kimi', profiles: ['all'] });
const claude = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR });
// Production-like routing: a provider row is request-compatible (the default mode bars it).
const ROUTING = { routingMode: 'balance', crossProviderFallbackPolicy: 'when-exhausted' };
const ri = (extra = {}) => ({ profile: 'all', modelRequest: true, _service: {}, ...extra });

const realNow = Date.now;
let clock;
afterEach(() => { Date.now = realNow; clock = null; });
function manager(accounts, extra = {}) {
  clock ??= { now: realNow() };
  Date.now = () => clock.now;
  return { am: new AccountManager(accounts, 0.9, { ...ROUTING, ...extra }), clock };
}
const ok = (am, l) => {
  l.requestInfo._service = { terminal: 'completed', answer: true };   // the serving path's evidence of a model answer
  am.releaseAccount(l, { success: true, status: 200 });
};
const drop = (am, l) => am.releaseAccount(l, { neutral: true });
// The bench ran out: the next availability check expires it (the production path).
const readmit = a => { clock.now = Math.max(clock.now, a.rateLimitedUntil || 0); };
const st = (am, i = 0) => am.limitStatus(am.accounts[i]);

/** Lease `n` requests (asserting each one lands). */
function lease(am, n, extra = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const l = am.acquireAccount(ri(extra));
    assert.ok(l, `fixture: lease ${i + 1} of ${n}`);
    out.push(l);
  }
  return out;
}

/** How many requests the row takes at once right now (released without an outcome). */
function concurrentNow(am, max = 12, extra = {}) {
  const held = [];
  for (let i = 0; i < max; i++) {
    const l = am.acquireAccount(ri(extra));
    if (!l) break;
    held.push(l);
  }
  for (const l of held) drop(am, l);
  return held.length;
}

/** The serving path for one refused request: bench, then release the refused lease. */
function refuse(am, index, leaseObj, options = {}) {
  am.markRateLimited(index, 60, { status: 429, recordFailure: false, lease: leaseObj, ...options });
  am.releaseAccount(leaseObj, { status: 429, error: 'rate_limited' });
}

/** `n` successes on the only row that each USED its limit: limit - 2 requests are held in
 *  the background, so every one of the `n` starts limit - 1 deep. */
function usedRound(am, n) {
  const limit = am.accountLimit(am.accounts[0]);
  const background = lease(am, Math.max(0, limit - 2));
  for (let i = 0; i < n; i++) ok(am, lease(am, 1)[0]);
  for (const l of background) drop(am, l);
}

/** Six requests in flight on the only row, all refused (one burst). */
function burstOfSix(am, options = { providerCode: '1302' }) {
  for (const l of lease(am, 6)) refuse(am, 0, l, options);
}

// ── decrease: once per burst ────────────────────────────────────────────────────────────
// (U1, the six-refusal burst, is in adaptive-limit-regression.test.js.)
test('the limit is a gate only after a refusal: before it and an hour after it, admission is as before', () => {
  const { am, clock } = manager([glm('glm-a')]);
  const a = am.accounts[0];
  assert.equal(concurrentNow(am, 12), 12, 'never refused: no gate at the start value (the old depth, only the hard cap of 50)');
  assert.equal(st(am).gated, false);
  const t0 = clock.now;
  burstOfSix(am);
  readmit(a);
  assert.equal(st(am).gated, true, 'refused for being too busy: the limit is a gate');
  assert.equal(concurrentNow(am, 12), 3);
  clock.now = t0 + HOUR - 1;
  assert.equal(concurrentNow(am, 12), 3, 'for the whole hour after the refusal');
  clock.now = t0 + HOUR;
  assert.equal(st(am).gated, false, 'an hour with no refusal: the gate lifts');
  assert.equal(concurrentNow(am, 12), 12, 'and admission is as before the refusal');
  assert.equal(st(am).learned, 3, 'the learned number stays (nothing moves on time alone)');
  assert.equal(st(am).value, 6, 'while the limit in force is back at the start value (pin depth, warm hold, room)');
  assert.equal(am.pinDepthLimit(a), 6);
  // A new refusal does not establish a higher limit just because the gate was open.
  const ten = lease(am, 10);
  refuse(am, 0, ten[0], { providerCode: '1302' });
  for (const l of ten.slice(1)) drop(am, l);
  assert.deepEqual([st(am).gated, st(am).value], [true, 4], 'refused at 10 in flight: floor(min(6, 9) x 0.7) = 4');
});

// z.ai 1313 (fair use) and 1302 (concurrency), each on its own: the same cut, the same
// service at the lower limit, the same demand-driven recovery to the proven level.
for (const code of ['1302', '1313']) {
  test(`U5: z.ai ${code} lowers the limit by the one rule, the account keeps serving up to it, and demand brings it back after 15 clean minutes`, () => {
    const { am, clock } = manager([glm('glm-a')]);
    const a = am.accounts[0];
    const t0 = clock.now;
    const leases = lease(am, 4);
    refuse(am, 0, leases[0], { providerCode: code });   // refused beside 3 others: floor(min(6, 3) x 0.7) = 2
    for (const l of leases.slice(1)) ok(am, l);         // started before the cut: prove nothing
    clock.now = t0 + 59_999;
    assert.equal(am.acquireAccount(ri()), null, 'the ordinary bench still applies at 59.999 seconds');
    clock.now++;
    assert.equal(concurrentNow(am), 2, `code ${code}: new traffic resumes at two, not three`);
    assert.equal(st(am).provenLimit, 6);
    assert.notEqual(a.status, 'error', `code ${code}: never taken out of service`);
    assert.equal(a.restricted, undefined, `code ${code}: no special state`);
    clock.now = t0 + 15 * MIN - 1;
    usedRound(am, 2);
    assert.equal(st(am).value, 2, `code ${code}: one ms before the clean boundary, used capacity does not grow it yet`);
    clock.now = t0 + 15 * MIN;
    usedRound(am, 2);
    assert.equal(st(am).value, 3, `code ${code}: after 15 clean minutes, one round of used successes adds one`);
    assert.equal(concurrentNow(am), 3);
    for (const n of [3, 4, 5, 6]) usedRound(am, n);
    assert.equal(st(am).value, 6, `code ${code}: never past the proven level without a trial`);
  });
}

test('U5: a warm z.ai chat on the account that got 1313 moves at once; the account takes pinned work up to its limit and answers "busy" past it', () => {
  const { am } = manager([glm('glm-a'), glm('glm-b')]);
  const [a, b] = am.accounts;
  const chat = { affinityKey: 'chat-1', sessionKey: 'terminal-1' };
  am.setAccountEnabled(1, false);   // fixture: the chat starts on glm-a
  const first = am.acquireAccount(ri(chat));
  assert.equal(first?.account, a, 'fixture: the chat was served on glm-a');
  const others = [am.acquireAccount(ri()), am.acquireAccount(ri())];
  assert.ok(others.every(l => l?.account === a), 'fixture: two more requests on glm-a');
  ok(am, first);
  const refused = am.acquireAccount(ri());
  assert.equal(refused?.account, a, 'fixture: the refused request ran on glm-a');
  refuse(am, 0, refused, { providerCode: '1313' });
  am.setAccountEnabled(1, true);
  // The chat's next turn: no queue, no wait, another z.ai row (z.ai's cache is shared).
  const next = am.acquireAccount(ri(chat));
  assert.equal(next?.account, b, 'the warm chat moved to glm-b at once');
  ok(am, next);
  for (const l of others) ok(am, l);
  readmit(a);
  assert.equal(st(am, 0).value, 1, 'floor(min(6, 2) x 0.7) = 1');
  assert.equal(st(am, 1).value, 6);
  assert.equal(st(am, 1).lastRefusalAt, null);
  const pinned = am.acquireAccount(ri({ pinAccount: 'glm-a' }));
  assert.equal(pinned?.account, a, 'glm-a still serves after 1313');
  const extra = { profile: 'all', pinAccount: 'glm-a' };
  assert.equal(am.acquireAccount(extra), null, 'but only up to its limit');
  assert.equal(extra.pinRefusal, 'busy', 'a linked pool hears "busy" (a slot frees soon), never "unavailable"');
  ok(am, pinned);
  // Ordinary (unpinned) traffic still reaches glm-a while glm-b has room: it is a candidate.
  assert.equal(am._isAvailable(a, { allowWeeklyReserve: true }), true, 'glm-a is eligible for new ordinary requests');
});

// ── growth ──────────────────────────────────────────────────────────────────────────────
test('U2: an untaught account never grows past its start value on its own (above it is a trial\'s job)', () => {
  const { am } = manager([glm('glm-a')]);
  for (let i = 0; i < 30; i++) ok(am, am.acquireAccount(ri()));
  assert.equal(st(am).value, 6, 'one request at a time');
  const background = lease(am, 5);   // the next requests start at depth 6 = the whole limit
  for (let i = 0; i < 12; i++) ok(am, am.acquireAccount(ri()));
  for (const l of background) drop(am, l);
  assert.equal(st(am).value, 6, 'twelve used successes at the start value: still 6, no growth without a trial');
  assert.equal(st(am).provenLimit, 6);
});

test('no growth while idle overnight: a learned limit stays where the refusal put it until real demand uses it', () => {
  const { am, clock } = manager([glm('glm-a')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  burstOfSix(am);                     // 6 -> 3, proven 6
  clock.now = t0 + 50 * MIN;
  readmit(a);
  for (let i = 0; i < 20; i++) ok(am, lease(am, 1)[0]);
  assert.equal(st(am).learned, 3, 'twenty requests one at a time do not use a limit of 3');
  clock.now = t0 + 12 * HOUR;
  assert.equal(st(am).learned, 3, 'twelve idle hours later: still 3 (no time-only step)');
  assert.equal(st(am).lastTrialAt, null, 'and no trial ran while idle');
  usedRound(am, 3);
  assert.equal(st(am).learned, 4, 'real demand that uses the limit brings it back up');
});

// ── trials above the proven level ───────────────────────────────────────────────────────
test('trial jitter: different accounts get different offsets, each within 0-10 min, and so different due times', () => {
  const names = ['glm-a', 'glm-b', 'glm-c', 'kimi-a', 'claude-a', 'row-1', 'row-2', 'row-3'];
  const jitters = names.map(trialJitterMs);
  for (const [i, j] of jitters.entries()) {
    assert.ok(Number.isInteger(j) && j >= 0 && j < 10 * MIN, `${names[i]}: ${j} ms is inside 0-10 min`);
    assert.equal(trialJitterMs(names[i]), j, `${names[i]}: the same offset every time`);
  }
  assert.equal(new Set(jitters).size, names.length, `every account has its own offset: ${jitters.join(', ')}`);
  assert.ok(Math.max(...jitters) - Math.min(...jitters) >= MIN, 'spread over more than a minute');
  // Through the router: two rows refused at the same instant are due a trial at different times.
  const { am, clock } = manager([glm('glm-a'), glm('glm-b')]);
  const t0 = clock.now;
  am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0 }, 'glm-b': { limit: 6, provenLimit: 6, lastRefusalAt: t0 } });
  const due = [st(am, 0).trialDueAt, st(am, 1).trialDueAt];
  assert.notEqual(due[0], due[1], 'staggered');
  assert.deepEqual(due, [t0 + 30 * MIN + trialJitterMs('glm-a'), t0 + 30 * MIN + trialJitterMs('glm-b')]);
});

test('trial: due 30 min + the account\'s jitter after the last refusal (not at 29:59); one extra request at most; never a pin or count_tokens', () => {
  const { am, clock } = manager([glm('glm-a')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0, trialFailures: 0 } });
  const jitter = trialJitterMs('glm-a');
  assert.equal(st(am).trialDueAt, t0 + 30 * MIN + jitter);
  const extraAt = (ms) => {   // fill the row to its limit, then ask for one more ordinary request
    clock.now = t0 + ms;
    const held = lease(am, 6);
    const extra = am.acquireAccount(ri());
    if (extra) drop(am, extra);
    for (const l of held) drop(am, l);
    return extra;
  };
  assert.equal(extraAt(29 * MIN + 59_000), null, '29:59 after the refusal: no trial');
  assert.equal(extraAt(30 * MIN + jitter - 1), null, 'one ms before 30:00 + jitter: no trial');
  assert.equal(st(am).lastTrialAt, null, 'fixture: no trial ran yet');
  clock.now = t0 + 30 * MIN + jitter;
  const held = lease(am, 6);
  const pin = { profile: 'all', pinAccount: 'glm-a' };
  assert.equal(am.acquireAccount(pin), null, 'a pinned request never runs a trial (the linked pool moves)');
  assert.equal(am.acquireAccount(ri({ isCountTokens: true })), null, 'nor does count_tokens');
  assert.equal(am.acquireAccount({ profile: 'all', method: 'GET', path: '/v1/models' }), null);
  assert.equal(am.acquireAccount(ri({ modelRequest: false })), null, 'even a traced non-message is ineligible');
  assert.deepEqual([st(am).trialInFlight, st(am).lastTrialAt], [0, null]);
  const trial = am.acquireAccount(ri());
  assert.ok(trial?.trial, '30:00 + jitter: one ordinary request runs beyond the limit');
  assert.equal(trial.trial.base, 6);
  assert.equal(a.inFlight, 7);
  assert.equal(am.acquireAccount(ri()), null, 'never a second request beyond the limit while the trial runs');
  ok(am, trial);
  for (const l of held) drop(am, l);
  assert.equal(st(am).value, 7, 'the trial was served: the limit moves up by one');
  assert.equal(st(am).provenLimit, 7, 'and so does the proven level');
  assert.equal(concurrentNow(am), 7, 'the account takes 7 now (no second trial within 30 min of the first)');
  assert.equal(st(am).trialDueAt, t0 + 30 * MIN + jitter + 30 * MIN + jitter, 'the next one is 30 min + jitter after this one');
});

test('trial refused: the limit stays at the proven level, the next trial waits 60/120/240 min, and the gate lifts after the hour', () => {
  const { am, clock } = manager([glm('glm-a')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0, trialFailures: 0 } });
  const jitter = trialJitterMs('glm-a');
  const attempt = () => {
    readmit(a);
    const held = lease(am, 6);
    const extra = am.acquireAccount(ri());
    return { held, extra };
  };
  const release = ({ held, extra }) => { for (const l of [...held, ...(extra ? [extra] : [])]) drop(am, l); };
  clock.now = t0 + 30 * MIN + jitter;
  let r = attempt();
  assert.ok(r.extra?.trial, 'fixture: the trial runs at 30 min + jitter');
  const refusedAt = clock.now;
  refuse(am, 0, r.extra, { providerCode: '1302' });
  r.extra = null;
  release(r);
  assert.deepEqual([st(am).learned, st(am).provenLimit, st(am).trialFailures], [6, 6, 1], 'a refused trial: limit and proven level stay');
  assert.equal(st(am).trialDueAt, refusedAt + 60 * MIN, 'the next trial waits 60 min from the refusal (no jitter)');
  clock.now = refusedAt + 60 * MIN - 1;
  r = attempt();
  assert.equal(r.extra, null, 'one ms before: the gate holds and no trial runs');
  release(r);
  clock.now = refusedAt + 60 * MIN;
  r = attempt();
  assert.ok(r.extra, 'an hour after the refusal the gate has lifted: a seventh request is admitted');
  assert.equal(r.extra.trial, undefined, 'as an ordinary request, not a trial');
  assert.equal(st(am).lastTrialAt, refusedAt, 'no trial was booked');
  release(r);
  // The later backoff steps (the gate lifts before they are reached; status shows them).
  for (const [failures, waitMin] of [[2, 120], [3, 240], [4, 240]]) {
    const m = manager([glm('glm-a')]);
    const at = m.clock.now;
    m.am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: at, lastTrialAt: at, trialFailures: failures } });
    assert.equal(st(m.am).trialDueAt, at + waitMin * MIN, `${failures} refused trials: the next waits ${waitMin} min`);
  }
  // A fresh burst after the gate lifted starts a fresh schedule: 30 min + jitter after it.
  clock.now = refusedAt + 2 * HOUR;
  const six = lease(am, 6);
  refuse(am, 0, six[0], { providerCode: '1302' });
  for (const l of six.slice(1)) drop(am, l);
  assert.equal(st(am).trialFailures, 0, 'the refused-trial backoff belongs to the incident that lifted');
  assert.equal(st(am).trialDueAt, clock.now + 30 * MIN + jitter);
});

test('a refused trial does not cut the limit; a refusal of the proven level itself still does', () => {
  const { am, clock } = manager([glm('glm-a')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0 } });
  clock.now = t0 + 30 * MIN + trialJitterMs('glm-a');
  const held = lease(am, 6);
  const trial = am.acquireAccount(ri());
  assert.ok(trial?.trial, 'fixture: a trial runs');
  refuse(am, 0, trial, { providerCode: '1302' });
  assert.equal(st(am).value, 6, 'the trial\'s own refusal leaves the limit at the proven level');
  // A request that started before the trial and is refused afterwards: a new, counted burst
  // (its lease is newer than the last decrease), so the limit is cut as for any refusal.
  refuse(am, 0, held.pop(), { providerCode: '1302' });
  assert.equal(st(am).value, 3, 'a refusal of the proven level itself cuts the limit: floor(min(6, 5) x 0.7) = 3 (6 in flight)');
  assert.equal(st(am).provenLimit, 6);
  for (const l of held) drop(am, l);
  readmit(a);
});

// ── Claude: the same rule ───────────────────────────────────────────────────────────────
// The serving path decides what a Claude refusal means (concurrencyRefusal, below); the
// manager then applies the one rule. A refusal that means "too many at once for THIS
// account" lowers the limit exactly as a z.ai or Kimi one does.
test('a Claude 429 with account scope and no quota exhaustion lowers the limit by the same rule, gates admission for an hour, and never adds a wait before it', () => {
  const { am, clock } = manager([claude('claude-a')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  // Before any refusal nothing queues: admission is as before (the hard cap only).
  assert.equal(concurrentNow(am, 30), 30, 'never refused: no gate, no ceiling at the start value');
  assert.equal(st(am).gated, false);
  // Six in flight, the first refused for being too busy: the rest of the burst is one cut.
  const six = lease(am, 6);
  refuse(am, 0, six[0], { limitSignal: true });
  for (const l of six.slice(1)) drop(am, l);
  assert.deepEqual([st(am).value, st(am).provenLimit, st(am).gated], [3, 6, true], 'floor(min(6, 5) x 0.7) = 3, proven 6, gated');
  assert.equal(am.pinDepthLimit(a), 3, 'the pin depth follows the limit');
  readmit(a);
  assert.equal(concurrentNow(am, 12), 3, 'for the hour after the refusal the limit gates admission');
  clock.now = t0 + HOUR;
  assert.equal(concurrentNow(am, 12), 12, 'an hour after it: admission is as before');
  assert.equal(st(am).learned, 3, 'and the learned number stays');
  assert.notEqual(a.status, 'error');
});

test('a quota-wall Claude 429 and an explicit shared throttle do not lower the limit', () => {
  const { am } = manager([claude('claude-a')]);
  for (const l of lease(am, 6)) refuse(am, 0, l, { limitSignal: false });
  assert.deepEqual([st(am).value, st(am).gated, st(am).lastRefusalAt], [6, false, null], 'a quota wall leaves the limit alone');
  assert.deepEqual(am.exportLimitState(), {}, 'and nothing is learned');
});

test('every Anthropic account is in the Claude family: an API-key account gets providers.claude and the same ceiling rule', () => {
  const apikey = (name) => ({ name, type: 'apikey', apiKey: 'k' });
  const { am } = manager([apikey('key-a')]);
  assert.deepEqual([st(am).start, st(am).ceiling], [6, 50], 'start 6; without a configured ceiling it may trial up to the hard cap, like every family');
  assert.equal(concurrentNow(am, 12), 12, 'nothing gates admission before a refusal');
  const bounded = manager([apikey('key-a')], { limits: { providers: { claude: { start: 4, ceiling: 5 } } } });
  assert.deepEqual([st(bounded.am).start, st(bounded.am).ceiling], [4, 5], 'providers.claude applies to API-key accounts');
  assert.equal(concurrentNow(bounded.am), 5, 'and its configured ceiling bounds admission');
});

test('a Claude account grows through used demand and one trial like every other family', () => {
  const { am, clock } = manager([claude('claude-a')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  const six = lease(am, 6);
  refuse(am, 0, six[0], { limitSignal: true });   // 6 -> 3, proven 6
  for (const l of six.slice(1)) drop(am, l);
  readmit(a);
  // Used demand after 15 clean minutes brings the limit back one step at a time.
  clock.now = t0 + 15 * MIN;
  usedRound(am, 3);
  assert.equal(st(am).value, 4, 'three requests that used a limit of 3: one step up');
  for (const n of [4, 5]) usedRound(am, n);
  assert.equal(st(am).value, 6, 'back at the proven level; further growth needs a trial');
  // One trial beyond the proven level, served: the limit and the proven level move up.
  clock.now = t0 + 30 * MIN + trialJitterMs('claude-a');
  const held = lease(am, 6);
  const trial = am.acquireAccount(ri());
  assert.ok(trial?.trial, 'a Claude account runs a trial beyond its limit');
  assert.equal(a.inFlight, 7);
  assert.equal(am.acquireAccount(ri()), null, 'one trial at a time');
  ok(am, trial);
  for (const l of held) drop(am, l);
  assert.deepEqual([st(am).value, st(am).provenLimit], [7, 7], 'the served trial grew the limit past the old start value');
  assert.equal(am.pinDepthLimit(a), 7, 'and the pin depth follows it');
});

// ── the ambiguous cut and its undo ──────────────────────────────────────────────────────
// The serving path's order for an ambiguous 429: the first account cuts through
// markRateLimited (its fingerprint rides along); a second account's matching fingerprint
// promotes a shared throttle BEFORE its own cut, and that promotion undoes the first's.
const FP = 'rate_limit_error:pressure incident #';
/** `n` requests all on `name` (a pin keeps them off the sibling rows). */
const leaseOn = (am, name, n) => {
  const out = [];
  for (let i = 0; i < n; i++) {
    const l = am.acquireAccount(ri({ pinAccount: name }));
    assert.equal(l?.account?.name, name, `fixture: lease ${i + 1} of ${n} on ${name}`);
    out.push(l);
  }
  return out;
};
function ambiguousRefusal(am, name, leaseObj, fingerprint = FP) {
  // A 2 s bench (retry-after: 2), so the next event is inside the 30 s window.
  am.markRateLimited(leaseObj.account.index, 2, { status: 429, recordFailure: false, lease: leaseObj, fingerprint, limitSignal: true });
  am.releaseAccount(leaseObj, { status: 429, error: 'rate_limited' });
}
function promote(am, index, fingerprint = FP) {
  return am.noteAmbiguousRateLimit(index, fingerprint, 60);
}

test('two accounts with the same ambiguous fingerprint: the cut is undone and the limit is as before', () => {
  const { am } = manager([claude('claude-a'), claude('claude-b'), claude('claude-c')]);
  const six = leaseOn(am, 'claude-a', 6);
  ambiguousRefusal(am, 'claude-a', six[0]);
  for (const l of six.slice(1)) drop(am, l);
  assert.deepEqual([st(am, 0).value, st(am, 0).gated], [3, true], 'fixture: the first account cut 6 -> 3');
  assert.equal(promote(am, 1), false, 'one other account showing it is not yet a shared throttle');
  assert.equal(promote(am, 2), true, 'a second account with the same fingerprint promotes a shared throttle');
  assert.deepEqual([st(am, 0).value, st(am, 0).gated, st(am, 0).lastRefusalAt], [6, false, null],
    'the first cut is undone: limit 6, no gate (it used to stay at 3 for an hour)');
  assert.deepEqual([st(am, 1).value, st(am, 1).gated], [6, false], 'the reporting accounts never cut');
  readmit(am.accounts[0]);
  assert.equal(concurrentNow(am, 12), 12, 'admission is as before');
});

test('three accounts, staggered within the window: every cut is undone', () => {
  const { am, clock } = manager([claude('claude-a'), claude('claude-b'), claude('claude-c')]);
  const first = leaseOn(am, 'claude-a', 6);
  ambiguousRefusal(am, 'claude-a', first[0]);
  for (const l of first.slice(1)) drop(am, l);
  clock.now += 10_000;
  assert.equal(promote(am, 1), false, 'the second account alone: no promotion yet');
  const second = leaseOn(am, 'claude-b', 6);
  ambiguousRefusal(am, 'claude-b', second[0]);
  for (const l of second.slice(1)) drop(am, l);
  assert.deepEqual([st(am, 0).value, st(am, 1).value], [3, 3], 'fixture: two accounts cut on the same fingerprint');
  clock.now += 10_000;
  // The third account's promotion: 20 s after the first cut, inside the 30 s window.
  assert.equal(promote(am, 2), true, 'the third account promotes');
  assert.deepEqual([0, 1, 2].map(i => st(am, i).value), [6, 6, 6], 'every cut undone (it used to leave 3 and 3)');
  assert.deepEqual([0, 1].map(i => st(am, i).gated), [false, false], 'no gate remains');
});

test('a lone ambiguous refusal keeps its cut: no second account shows the fingerprint in time', () => {
  const { am, clock } = manager([claude('claude-a'), claude('claude-b'), claude('claude-c')]);
  const six = leaseOn(am, 'claude-a', 6);
  ambiguousRefusal(am, 'claude-a', six[0]);
  for (const l of six.slice(1)) drop(am, l);
  assert.equal(st(am, 0).value, 3, 'fixture: the account cut 6 -> 3');
  promote(am, 1, 'rate_limit_error:something else');
  assert.equal(promote(am, 2, 'rate_limit_error:something else'), true, 'a DIFFERENT fingerprint is shared: that is not this cut');
  assert.deepEqual([st(am, 0).value, st(am, 0).gated], [3, true], 'the lone cut stays');
  clock.now += 35_001;   // past the 30 s window and the record's 35 s
  promote(am, 1);
  promote(am, 2);
  assert.deepEqual([st(am, 0).value, st(am, 0).gated], [3, true], 'a match this late finds no record to undo: the cut stays');
  assert.equal(am._ambiguousCuts.length, 0, 'and no record is kept past 35 s');
});

test('a later, different incident on the same account keeps its cut; an old record cannot undo it', () => {
  // Two incidents on ONE account inside the window. Only the account's latest refusal can
  // be undone, so a promotion of the first fingerprint never reaches the second cut.
  const { am, clock } = manager([claude('claude-a'), claude('claude-b'), claude('claude-c')]);
  const a = am.accounts[0];
  const t0 = clock.now;
  const cut = (leaseObj, fingerprint) => {
    am.markRateLimited(a.index, 2, { status: 429, recordFailure: false, lease: leaseObj, fingerprint, limitSignal: true });
    am.releaseAccount(leaseObj, { status: 429, error: 'rate_limited' });
    readmit(a);   // a 2 s bench: the next incident is inside the 30 s window
  };
  // Two other accounts report a fingerprint: that is what promotes it.
  const shared = (fingerprint) => { promote(am, 1, fingerprint); return promote(am, 2, fingerprint); };
  const six = leaseOn(am, 'claude-a', 6);
  cut(six[0], FP);                                  // incident one: 6 -> 3
  for (const l of six.slice(1)) drop(am, l);
  // The account still refuses at its lower limit: three fresh requests (newer than the
  // cut), one of them refused with another fingerprint.
  const three = leaseOn(am, 'claude-a', 3);
  cut(three[0], 'rate_limit_error:second incident');  // incident two: 3 -> 1 (3 in flight)
  for (const l of three.slice(1)) drop(am, l);
  assert.deepEqual([st(am, 0).value, am._ambiguousCuts.length], [1, 2], 'fixture: two cuts (6 -> 3 -> 1), two records, 4 s apart');
  assert.ok(clock.now - t0 < 30_000, 'fixture: still inside the window');
  // The FIRST fingerprint turns out shared: that incident was the provider's, but account
  // A has refused again since, so its cut stays.
  assert.equal(shared(FP), true, 'the first fingerprint is shared');
  assert.deepEqual([st(am, 0).value, st(am, 0).gated], [1, true], 'the later cut stays (the old record no longer matches the account)');
  // The second fingerprint is shared too: the latest incident was the provider's, so that
  // cut is undone back to where it started from (3, incident one's limit).
  assert.equal(shared('rate_limit_error:second incident'), true, 'the second fingerprint is shared');
  assert.deepEqual([st(am, 0).value, st(am, 0).gated, st(am, 0).lastRefusalAt], [3, true, t0],
    'undone to 3; incident one stays by rule (the account did go on refusing after it)');
});

test('an undo after the account already grew restores the working and proven limit to what the cut came from', () => {
  const { am, clock } = manager([claude('claude-a'), claude('claude-b'), claude('claude-c')]);
  const t0 = clock.now;
  const six = leaseOn(am, 'claude-a', 6);
  am.markRateLimited(0, 2, { status: 429, recordFailure: false, lease: six[0], fingerprint: FP, limitSignal: true });
  am.releaseAccount(six[0], { status: 429, error: 'rate_limited' });
  for (const l of six.slice(1)) drop(am, l);
  assert.equal(st(am, 0).value, 3);
  // Growth between the cut and its undo (a step restored by a takeover, or a trial served
  // in the same window): the working limit is above what the cut left it at.
  Object.assign(am.accounts[0].adaptiveLimit, { value: 5 });
  clock.now = t0 + 20_000;   // inside the 30 s window and the record's 35 s
  promote(am, 1, FP);
  assert.equal(promote(am, 2, FP), true, 'the fingerprint is shared within the window');
  assert.deepEqual([st(am, 0).value, st(am, 0).provenLimit, st(am, 0).gated], [6, 6, false],
    'restored to the pre-cut limit of 6 (above the grown 5), proven 6, no gate');
});

// ── bounds ──────────────────────────────────────────────────────────────────────────────
test('U3: floor, ceiling and overrides clamp the limit; nothing goes above the hard cap of 50', () => {
  const { am } = manager([glm('glm-a')]);
  const [only] = lease(am, 1);
  refuse(am, 0, only, { providerCode: '1302' });
  assert.equal(st(am).value, 1, 'refused with nothing else running: the floor of 1, never 0');
  assert.equal(st(am).provenLimit, 6);

  const floored = manager([glm('glm-a')], { limits: { providers: { zai: { floor: 2 } } } });
  const [l2] = lease(floored.am, 1);
  refuse(floored.am, 0, l2, { providerCode: '1302' });
  assert.equal(st(floored.am).value, 2, 'a configured floor holds');

  const capped = manager([glm('glm-a')], { limits: { accounts: { 'glm-a': { ceiling: 4 } } } });
  assert.deepEqual([st(capped.am).start, st(capped.am).ceiling], [4, 4], 'a ceiling under the start value lowers the start');
  assert.equal(capped.am.getStatus().accounts[0].pinBusyAt, 4, 'and the pin depth follows the limit (it used to stay at 6)');
  const started = manager([glm('glm-a')], { limits: { providers: { zai: { start: 4 } } } });
  assert.equal(started.am.pinDepthLimit(started.am.accounts[0]), 4, 'a configured start of 4: pin depth 4');
  assert.equal(started.am._softTarget(started.am.accounts[0], 3), 2, 'and the soft target round(4 x 0.5) = 2');

  const huge = manager([glm('glm-a')], { limits: { providers: { zai: { start: 80, ceiling: 99 } } } });
  assert.deepEqual([st(huge.am).start, st(huge.am).ceiling], [50, 50], 'start and ceiling are clamped under the hard cap');
  assert.equal(concurrentNow(huge.am, 51), 50, 'request 51 cannot enter');
  assert.equal(concurrentNow(capped.am), 4, 'configured ceilings bound admission');
  assert.equal(st(manager([glm('glm-a')]).am).ceiling, 50, 'a z.ai account may trial up to the hard cap by default');
  assert.equal(st(manager([kimi('kimi-a')]).am).ceiling, 50, 'and so may a Kimi account');
});

// ── what is a signal ────────────────────────────────────────────────────────────────────
test('U4: quota walls leave the limit unchanged (z.ai 1308/1310, a long wall, Kimi quota, model-scoped, 403)', () => {
  const { am } = manager([glm('glm-a'), kimi('kimi-a')]);
  const [g] = lease(am, 1, { pinAccount: 'glm-a' });
  for (const providerCode of ['1308', '1310']) {
    am.markRateLimited(0, 3600, { status: 429, providerCode, zaiSessionDeadline: Date.now() + HOUR, recordFailure: false, lease: g });
  }
  am.markRateLimited(0, 2 * 3600, { status: 429, recordFailure: false, lease: g });
  am.markRateLimited(0, 3600, { status: 429, recordFailure: false, lease: g, modelScope: 'glm-5', modelWindow: 'weekly' });
  am.markRateLimited(0, 60, { status: 403, recordFailure: false, lease: g });
  assert.equal(st(am, 0).value, 6, 'no quota wall moves the z.ai limit');
  assert.equal(st(am).lastRefusalAt, null);
  am.releaseAccount(g, { neutral: true });
  const [k] = lease(am, 1, { pinAccount: 'kimi-a' });
  am.markRateLimited(1, 3600, { status: 429, providerErrorType: 'exceeded_current_quota_error', recordFailure: false, lease: k });
  assert.equal(st(am, 1).value, 6, 'Kimi quota exhaustion does not move it');
  am.markRateLimited(1, 60, { status: 429, providerErrorType: 'rate_limit_reached_error', recordFailure: false, lease: k });
  assert.equal(st(am, 1).value, 1, 'Kimi "too many at once" does (one in flight: the floor)');
  am.releaseAccount(k, { neutral: true });
});

test('U4: the serving path names the "too many at once" refusals of every provider, and only those', () => {
  const zai = { name: 'glm-a', type: 'provider', provider: 'zai' };
  const km = { name: 'kimi-a', type: 'provider', provider: 'kimi' };
  const codex = { name: 'codex-a', type: 'oauth', provider: 'codex' };
  const cl = { name: 'claude-a', type: 'oauth', provider: 'anthropic' };
  const body = (o) => JSON.stringify({ error: o });
  const acct = { scope: 'account', fingerprint: null };
  for (const code of ['1302', '1303', '1305', '1313']) {
    assert.equal(concurrencyRefusal(zai, {}, body({ code, message: 'x' }), acct, null), true, `z.ai ${code} lowers`);
  }
  for (const code of ['1308', '1310', '1304', '1210']) {
    assert.equal(concurrencyRefusal(zai, {}, body({ code, message: 'x' }), acct, null), false, `z.ai ${code} does not`);
  }
  assert.equal(concurrencyRefusal(zai, {}, body({ code: '1302' }), acct, Date.now() + HOUR), false, 'a five-hour deadline is a wall');
  assert.equal(concurrencyRefusal(km, {}, body({ type: 'rate_limit_reached_error' }), acct, null), true);
  assert.equal(concurrencyRefusal(km, {}, body({ type: 'engine_overloaded_error' }), acct, null), true);
  assert.equal(concurrencyRefusal(km, {}, body({ type: 'exceeded_current_quota_error' }), acct, null), false);
  // Codex: by the error code the translator forwards, never by the absence of usage headers.
  const code = (c) => ({ 'x-maxpool-openai-error-code': c });
  const fiveHourSpent = { 'x-codex-primary-used-percent': '100', 'x-codex-primary-window-minutes': '300' };
  const weeklySpent = { 'x-codex-secondary-used-percent': '100', 'x-codex-secondary-window-minutes': '10080' };
  const roomy = { 'x-codex-primary-used-percent': '20', 'x-codex-primary-window-minutes': '300' };
  assert.equal(concurrencyRefusal(codex, { ...roomy, ...code('rate_limit_exceeded') }, '', acct, null), true, 'a Codex rate limit with room in its windows lowers');
  assert.equal(concurrencyRefusal(codex, roomy, body({ code: 'rate_limit_exceeded' }), acct, null), true, 'the code read from the body too');
  assert.equal(concurrencyRefusal(codex, code('subscription_sharing_usage_limit_exceeded'), '', acct, null), false,
    'a plan-usage wall with no usage headers does not (it used to drop the account to 1)');
  assert.equal(concurrencyRefusal(codex, code('usage_limit_reached'), '', acct, null), false);
  assert.equal(concurrencyRefusal(codex, code('insufficient_quota'), '', acct, null), false);
  assert.equal(concurrencyRefusal(codex, roomy, '', acct, null), false, 'a Codex 429 with no code says nothing either way');
  assert.equal(concurrencyRefusal(codex, { ...fiveHourSpent, ...code('rate_limit_exceeded') }, '', acct, null), false, 'Codex five-hour wall does not');
  assert.equal(concurrencyRefusal(codex, { ...weeklySpent, ...code('rate_limit_exceeded') }, '', acct, null), false, 'Codex weekly wall does not');
  assert.equal(concurrencyRefusal(codex, { ...roomy, ...code('rate_limit_exceeded') }, '', { ...acct, modelScope: 'premium' }, null), false, 'model-scoped does not');
  // The native Codex route reads a Headers object (iterated by .entries(), like a Map): same answer.
  assert.equal(codexConcurrencyRefusal(new Map(Object.entries(roomy)), 'rate_limit_exceeded'), true);
  assert.equal(codexConcurrencyRefusal(new Map(Object.entries(weeklySpent)), 'rate_limit_exceeded'), false);
  // Claude: the classifier's scope is what the provider said. Scope 'account' carries
  // quota-exhaustion evidence (a wall: never a limit signal); a per-model sub-limit is
  // answered before. Everything else that is not an explicit shared throttle is the
  // account's own rate limit or an ambiguous refusal: both lower by the one rule, and an
  // ambiguous cut is undone when a second account shows the same fingerprint (below).
  const claudeRefusal = (headers, errBody = '') => concurrencyRefusal(cl, headers, errBody, classifyRateLimit(cl, headers, errBody, { model: 'claude-sonnet-5-5', retryAfter: 30 }), null);
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-5h-utilization': '0.3', 'anthropic-ratelimit-unified-7d-utilization': '0.4' },
    body({ type: 'rate_limit_error', message: 'limit' })), true,
    'a Claude 429 with room in both windows and no quota wording is the account\'s own rate limit: it lowers (it used not to)');
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-utilization': '0.3', 'anthropic-ratelimit-unified-7d-utilization': '0.4' },
    body({ type: 'rate_limit_error', message: 'limit' })), false, 'unified-status rejected is a quota wall: it does not');
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-unified-5h-utilization': '1', 'anthropic-ratelimit-unified-7d-utilization': '0.4' }), false, 'a 5-hour wall does not');
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-unified-7d-utilization': '1' }), false, 'a weekly wall does not');
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-requests-remaining': '0' }), false, 'no requests left in the window does not');
  assert.equal(claudeRefusal({}, body({ type: 'rate_limit_error', message: 'usage limit reached' })), false, 'a quota body does not');
  assert.equal(claudeRefusal({}, body({ type: 'rate_limit_error', message: 'weekly limit reached' })), false, 'nor a weekly one');
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-unified-5h-utilization': '0.3' }, body({ type: 'overloaded_error', message: 'x' })), false, 'an explicit shared throttle does not');
  assert.equal(claudeRefusal({ 'anthropic-ratelimit-unified-5h-utilization': '0.3' }, body({ type: 'rate_limit_error', message: 'Server is temporarily limiting requests (not your usage limit)' })), false,
    'nor the "not your usage limit" wording');
  assert.equal(claudeRefusal({}), true, 'a bare headerless 429 is ambiguous: it lowers, and is undone on promotion');
  assert.equal(concurrencyRefusal({ ...cl, remote: { linkName: 'cloud' } }, {}, '', { scope: 'account' }, null), false,
    'a cloud row never: the cloud owns its limit');
  assert.equal(concurrencyRefusal({ ...zai, remote: { linkName: 'cloud' } }, {}, body({ code: '1302' }), acct, null), false,
    'a cloud row never: the cloud owns its limit');
});

// ── sticky wait-or-move ─────────────────────────────────────────────────────────────────
test('U6: a warm chat waits for its busy account only when a slot is expected sooner than a move costs', () => {
  const { am } = manager([claude('claude-a'), glm('glm-a')]);
  const [row, zai] = am.accounts;
  // A cloud row as the Mac sees it: the cloud's limit and load from its status.
  Object.assign(row, { remote: { linkName: 'cloud' }, _remotePinLimit: 6 });
  const res = { headersSent: false };
  const warm = (key, name) => { am.conversationLastAccount.set(key, name); am.conversationLastServedAt.set(key, Date.now()); };
  const req = (key) => ({ affinityKey: key, stream: true, bodyBytes: 300 * 1024, startedAt: Date.now() });
  warm('chat-1', 'claude-a');
  // Move cost here: 1.6 s + 20 ms/KB x 300 KB = 7.6 s.
  row._remoteLoad = { last15m: { avgMs: 6_000 } };       // a slot in ~1 s
  assert.equal(stickyBusyWaitEligible(row, req('chat-1'), res, {}, am, 1_000), true, 'waiting is quicker: wait');
  row._remoteLoad = { last15m: { avgMs: 120_000 } };     // a slot in ~20 s
  assert.equal(stickyBusyWaitEligible(row, req('chat-1'), res, {}, am, 1_000), false, 'moving is quicker: move now');
  row._remoteLoad = { last15m: { avgMs: 45_600 } };      // a slot in exactly 7.6 s
  assert.equal(stickyBusyWaitEligible(row, req('chat-1'), res, {}, am, 1_000), false, 'a tie moves (waiting must be strictly quicker)');
  row._remoteLoad = { last15m: { avgMs: 120_000 } };
  row._remotePinLimit = 24;                               // same load, four times the slots: ~5 s
  assert.equal(stickyBusyWaitEligible(row, req('chat-1'), res, {}, am, 1_000), true, 'a deeper limit frees a slot sooner');
  // A z.ai chat never reaches the cost comparison: the wait is for a warm CLAUDE copy only
  // (holdsWarmConversation), and z.ai's cache is shared across its accounts.
  warm('chat-2', 'glm-a');
  zai._remoteLoad = { last15m: { avgMs: 1_000 } };
  assert.equal(stickyBusyWaitEligible(zai, req('chat-2'), res, {}, am, 1_000), false, 'a z.ai chat never waits (existing provider rule)');
  const off = manager([claude('claude-a')], { limits: { mode: 'off' } }).am;
  Object.assign(off.accounts[0], { remote: { linkName: 'cloud' }, _remotePinLimit: 6, _remoteLoad: { last15m: { avgMs: 120_000 } } });
  off.conversationLastAccount.set('chat-1', 'claude-a'); off.conversationLastServedAt.set('chat-1', Date.now());
  assert.equal(stickyBusyWaitEligible(off.accounts[0], req('chat-1'), res, {}, off, 1_000), true, 'mode off keeps the old wait');
});

// ── room and warm hold ──────────────────────────────────────────────────────────────────
test('U7: per-person room and the warm-hold ceiling follow the limit; on a reserve account ceil(limit x 2/3) (2 at a limit of 2, 4 at 5)', () => {
  const { am } = manager([claude('claude-a')]);
  const a = am.accounts[0];
  const cfg = sanitizePerPersonConfig(undefined);
  a.inFlight = 5;
  assert.equal(am._perPersonRoom(a, null, cfg), true, 'at the start value: room below 6, as before');
  assert.equal(am._warmHoldMaxInFlight(a, null), 6);
  a.inFlight = 0;
  am.setLimitsSource(() => ({ providers: { claude: { start: 3 } } }));
  a.inFlight = 2;
  assert.equal(am._perPersonRoom(a, null, cfg), true, 'two in flight under a limit of 3: room');
  a.inFlight = 3;
  assert.equal(am._perPersonRoom(a, null, cfg), false, 'three: no room');
  assert.equal(am._warmHoldMaxInFlight(a, null), 3, 'the warm hold lets go at the limit');
  const reserve = (acct) => Object.assign(acct.quota, { unified7d: 0.9, unified7dReset: Date.now() + 3 * 24 * HOUR });
  reserve(a);
  assert.equal(am._weeklyRawState(a), 'reserve', 'fixture: a reserve account');
  a.inFlight = 1;
  assert.equal(am._perPersonRoom(a, null, cfg), true, 'reserve at limit 3: room under ceil(3 x 2/3) = 2');
  a.inFlight = 2;
  assert.equal(am._perPersonRoom(a, null, cfg), false);
  assert.equal(am._warmHoldMaxInFlight(a, null), 2);
  a.inFlight = 0;

  // Limit 2 is where rounding matters: ceil(2 x 2/3) = 2, nearest-integer rounding gives 1.
  const two = manager([claude('claude-a')], { limits: { providers: { claude: { start: 2 } } } });
  const b = two.am.accounts[0];
  assert.equal(st(two.am).value, 2, 'fixture: limit 2');
  reserve(b);
  b.inFlight = 1;
  assert.equal(two.am._perPersonRoom(b, null, cfg), true, 'reserve at limit 2: one in flight still leaves room (ceil(4/3) = 2)');
  assert.equal(two.am._warmHoldMaxInFlight(b, null), 2, 'and the reserve warm hold holds to 2');
  b.inFlight = 0;

  const five = manager([claude('claude-a')]);
  const c = five.am.accounts[0];
  five.am.setLimitsSource(() => ({ providers: { claude: { start: 5 } } }));
  reserve(c);
  c.inFlight = 3;
  assert.equal(five.am._perPersonRoom(c, null, cfg), true, 'reserve at limit 5: room under ceil(10/3) = 4 (rounding would give 3)');
  c.inFlight = 4;
  assert.equal(five.am._perPersonRoom(c, null, cfg), false);
  c.inFlight = 0;
});

test('a deep all-refused burst never proves a higher depth, even after restart', () => {
  const { am, clock } = manager([glm('glm-a')]);
  for (const l of lease(am, 20)) refuse(am, 0, l, { providerCode: '1302' });
  const saved = JSON.parse(JSON.stringify(am.exportLimitState()));
  assert.deepEqual([saved['glm-a'].limit, saved['glm-a'].provenLimit], [4, 6]);
  const restored = manager([glm('glm-a')]).am;
  restored.restoreLimitState(saved);
  clock.now += MIN;
  for (const m of [am, restored]) {
    assert.equal(concurrentNow(m, 20), 4, 'floor(min(6, 19) * 0.7), never 13');
    assert.equal(m.getStatus().accounts[0].pinBusyAt, 4);
    assert.equal(st(m).provenLimit, 6);
  }
  clock.now += 39 * MIN;
  usedRound(restored, 4);
  usedRound(restored, 5);
  const full = lease(restored, 6);
  const trial = restored.acquireAccount(ri());
  assert.equal(trial?.trial?.base, 6);
  ok(restored, trial);
  assert.equal(st(restored).provenLimit, 7, 'only a served trial can raise the high-water mark');
  for (const l of full) drop(restored, l);
});

test('a mixed burst preserves its actual deadline and only the original concurrency signal', () => {
  for (const seconds of [60, 3600]) {
    const { am, clock } = manager([glm('glm-a')]);
    const start = clock.now;
    const [busy, later] = lease(am, 2);
    refuse(am, 0, busy, { providerCode: '1302' });
    clock.now += 100;
    am.markRateLimited(0, seconds, { providerCode: seconds === 60 ? '9999' : '1308', status: 429,
      zaiSessionDeadline: seconds === 60 ? null : clock.now + seconds * 1000, lease: later, recordFailure: false });
    am.releaseAccount(later, { status: 429, error: 'rate_limited' });
    const deadline = start + 100 + seconds * 1000;
    assert.equal(am.accounts[0].rateLimitedUntil, deadline);
    clock.now = start + 10_000;
    const restored = manager([glm('glm-a')]).am;
    restored.restoreLimitState(JSON.parse(JSON.stringify(am.exportLimitState())));
    assert.equal(restored.accounts[0].rateLimitedUntil, deadline);
    assert.deepEqual(restored.accounts[0].zaiBench, am.accounts[0].zaiBench);
    assert.equal(st(restored).lastRefusalAt, start, 'not a second concurrency incident');
    assert.equal(restored.accounts[0].providerRateLimitStreak, 1);
    clock.now = deadline - 1;
    for (const m of [am, restored]) assert.equal(concurrentNow(m), 0);
    clock.now++;
    for (const m of [am, restored]) assert.equal(concurrentNow(m), seconds === 60 ? 1 : 12);
  }
});

test('configured pin starts cover every family without scaling the independent warm hold twice', () => {
  for (const target of [1, 5]) {
    const { am } = manager([glm('z'), kimi('k'), claude('c'), { ...claude('d'), provider: 'codex' }],
      { perAccountConcurrencyTarget: target });
    for (const row of am.accounts) {
      assert.equal(am.pinDepthLimit(row), target * 2);
      assert.equal(am._softTarget(row, target), target);
    }
    assert.equal(am._warmHoldMaxInFlight(am.accounts[2], null), 6);
  }
});

// ── persistence ─────────────────────────────────────────────────────────────────────────
test('U8: limits are saved and restored by account name, as absolute times; untouched rows are not saved', () => {
  const { am, clock } = manager([glm('glm-a'), glm('glm-b')]);
  am.setAccountEnabled(1, false);
  burstOfSix(am);                     // glm-a: 6 -> 3, proven 6
  am.setAccountEnabled(1, true);
  const saved = JSON.parse(JSON.stringify(am.exportLimitState()));
  assert.deepEqual(Object.keys(saved), ['glm-a'], 'nothing for the untouched sibling');
  const entry = saved['glm-a'];
  assert.deepEqual([entry.limit, entry.provenLimit, entry.lastRefusalAt, entry.lastTrialAt, entry.trialFailures], [3, 6, clock.now, null, 0]);
  assert.equal(entry.benchUntil, clock.now + MIN);

  // Restored before the provider rows load (the boot order), applied when the row appears.
  const next = manager([]);
  next.clock.now = clock.now;
  next.am.restoreLimitState(saved);
  next.am.loadConfigProviders([{ name: 'glm-a', provider: 'zai', token: 'k', upstream: 'http://glm' }]);
  assert.equal(st(next.am).value, 3, 'the learned limit survives a restart');
  assert.equal(concurrentNow(next.am), 0, 'restart did not shorten the bench');
  clock.now = entry.benchUntil;
  assert.equal(concurrentNow(next.am), 3, 'and is enforced');
  assert.equal(next.am.exportLimitState()['glm-a'].limit, 3, 'and saved again');

  const old = manager([glm('glm-a')]);
  old.am.restoreLimitState({ 'glm-a': { ...saved['glm-a'], lastRefusalAt: old.clock.now - 2 * 24 * HOUR } });
  assert.equal(st(old.am).learned, 3, 'a limit two days old is still the learned limit: it comes back by demand, never by forgetting');
  assert.deepEqual([st(old.am).gated, st(old.am).value], [false, 6], 'but no longer a gate: the limit in force is the start value');
  usedRound(old.am, 3);
  assert.equal(st(old.am).learned, 4, 'and the refusal is long clean, so demand grows it at once');
  const junk = manager([glm('glm-a')]);
  junk.am.restoreLimitState({ 'glm-a': { limit: 'x', at: Date.now() } });
  junk.am.restoreLimitState(['not', 'an', 'object']);
  assert.equal(st(junk.am).value, 6, 'malformed: the start value');
});

test('takeover: this worker\'s newer cut keeps the later bench, its own streak and zai bench, and the burst matches that bench', () => {
  // Production order: the worker boots from a state file (restored into the row), then
  // takes over from the outgoing worker's final snapshot. When the final snapshot's last
  // cut is OLDER than the one this worker already holds (the final write lagged its own
  // refusal), the newer cut wins for the limit; the bench in force is the later of the two.
  const { am, clock } = manager([glm('glm-a')]);
  const t0 = clock.now;
  const row = am.accounts[0];
  // The boot snapshot: cut to 1 at t0+10 s, streak 2, a 120 s bench, a z.ai "other" bench.
  const booted = { limit: 1, provenLimit: 6, lastRefusalAt: t0 + 10_000, lastDecreaseAt: t0 + 10_000, firstUseAt: t0,
    streak: 2, streakAt: t0 + 10_000, benchUntil: t0 + 130_000, burstUntil: t0 + 130_000,
    zaiBench: { sessionDeadline: null, otherUntil: t0 + 125_000 } };
  am.restoreLimitState({ 'glm-a': booted });
  const liveBench = row.rateLimitedUntil;
  assert.deepEqual([st(am).value, row.providerRateLimitStreak, row.providerRateLimitAt, liveBench], [1, 2, t0 + 10_000, t0 + 130_000],
    'fixture: the boot snapshot is in force');
  // The takeover snapshot: no cut after t0, a shorter bench, the streak of one refusal.
  const takeover = { limit: 6, provenLimit: 6, lastRefusalAt: t0, lastDecreaseAt: null, firstUseAt: t0,
    streak: 1, streakAt: t0, benchUntil: t0 + 60_000, burstUntil: t0 + 60_000,
    zaiBench: { sessionDeadline: null, otherUntil: t0 + 60_000 } };
  am.restoreLimitState({ 'glm-a': takeover });
  assert.equal(st(am).value, 1, 'the newer cut is kept (it used to be replaced by the snapshot\'s limit)');
  assert.equal(row.adaptiveLimit.lastDecreaseAt, t0 + 10_000);
  assert.equal(row.rateLimitedUntil, liveBench, 'the later bench is kept (it used to be cut to the snapshot\'s 60 s)');
  assert.equal(row.adaptiveLimit.burstUntil, liveBench, 'and the burst runs to the bench in force');
  assert.deepEqual([row.providerRateLimitStreak, row.providerRateLimitAt], [2, t0 + 10_000], 'the row\'s own, more recent streak is kept (it used to be reset to 1)');
  assert.deepEqual(row.zaiBench, { sessionDeadline: null, otherUntil: t0 + 125_000 }, 'and its own z.ai bench deadline');
  clock.now = t0 + 129_999;
  assert.equal(concurrentNow(am), 0, 'the later bench still holds');
  clock.now = t0 + 130_000;
  assert.equal(concurrentNow(am), 1, 'then the newer limit of 1 is what is enforced');

  // The mirror: the snapshot IS the newer observation. It wins for everything.
  const older = manager([glm('glm-a')]);
  older.clock.now = t0;
  older.am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0, lastDecreaseAt: null, firstUseAt: t0,
    streak: 1, streakAt: t0, benchUntil: t0 + 60_000, burstUntil: t0 + 60_000 } });
  older.am.restoreLimitState({ 'glm-a': booted });
  const b = older.am.accounts[0];
  assert.deepEqual([st(older.am).value, b.providerRateLimitStreak, b.rateLimitedUntil, b.adaptiveLimit.burstUntil],
    [1, 2, t0 + 130_000, t0 + 130_000], 'the snapshot is newer: its limit, streak and bench all apply');
  assert.deepEqual(b.zaiBench, { sessionDeadline: null, otherUntil: t0 + 125_000 });
});

test('restart: elapsed time is counted once — during the bench, a trial, and a trial backoff', () => {  // 1. Recovery clock. A and B see the same refusal at t0; B restarts at t0+30 s (A's bench
  //    still running) and comes back before t0+60 s. Both must grow at exactly t0+15 min.
  const A = manager([glm('glm-a')]);
  const t0 = A.clock.now;
  burstOfSix(A.am);                   // 6 -> 3, proven 6
  A.clock.now = t0 + 30_000;
  const saved = JSON.parse(JSON.stringify(A.am.exportLimitState()));
  const B = manager([]);
  B.clock.now = t0 + 59_999;
  B.am.restoreLimitState(saved);
  B.am.loadConfigProviders([{ name: 'glm-a', provider: 'zai', token: 'k', upstream: 'http://glm' }]);
  assert.equal(B.am.acquireAccount(ri()), null, 'the bench holds until the original deadline');
  B.clock.now++;
  assert.equal(concurrentNow(B.am), 3, 'not a fresh 60 s');
  const seen = { A: [], B: [] };
  for (const at of [14 * MIN + 59_000, 15 * MIN]) {
    for (const [name, m] of [['A', A], ['B', B]]) {
      m.clock.now = t0 + at;
      usedRound(m.am, 3);
      seen[name].push(st(m.am).value);
    }
  }
  assert.deepEqual(seen.A, [3, 4], 'uninterrupted: no growth at 14:59, one step at 15:00');
  assert.deepEqual(seen.B, seen.A, 'restarted: the same, downtime counted once');

  usedRound(B.am, 2);
  const resumed = manager([glm('glm-a')]).am;
  resumed.restoreLimitState(JSON.parse(JSON.stringify(B.am.exportLimitState())));
  assert.equal(concurrentNow(resumed), 4, 'saving a recovered step never replays it');
  usedRound(resumed, 1);
  assert.equal(st(resumed).value, 4);
  usedRound(resumed, 1);
  assert.equal(st(resumed).value, 5, 'only the two missing successes were required');

  // 2. A trial was running when the pool stopped: its outcome is unknown, so it neither
  //    promotes nor counts as refused, and the next real message can try again.
  const C = manager([glm('glm-a')]);
  const t1 = C.clock.now;
  const jitter = trialJitterMs('glm-a');
  C.am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t1 } });
  C.clock.now = t1 + 30 * MIN + jitter;
  const held = lease(C.am, 6);
  const trial = C.am.acquireAccount(ri());
  assert.ok(trial?.trial, 'fixture: a trial is running');
  const trialStart = C.clock.now;
  const mid = JSON.parse(JSON.stringify(C.am.exportLimitState()));
  for (const l of [...held, trial]) drop(C.am, l);
  const D = manager([glm('glm-a')]);
  D.clock.now = trialStart + 5 * MIN;
  D.am.restoreLimitState(mid);
  assert.deepEqual([st(D.am).value, st(D.am).provenLimit, st(D.am).trialFailures, st(D.am).trialInFlight], [6, 6, 0, 0], 'restored at the proven level, no failure, nothing running');
  assert.equal(st(D.am).trialDueAt, trialStart, 'the interrupted trial did not spend the opportunity');
  const h2 = lease(D.am, 6);
  const retry = D.am.acquireAccount(ri());
  assert.ok(retry?.trial, 'no phantom reservation after restart');
  drop(D.am, retry);
  for (const l of h2) drop(D.am, l);

  // 3. A backoff in progress (two refused trials) survives the restart as it was.
  const E = manager([glm('glm-a')]);
  const t2 = E.clock.now;
  E.am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t2, lastTrialAt: t2, trialFailures: 2 } });
  E.clock.now = t2 + 50 * MIN;
  const F = manager([glm('glm-a')]);
  F.clock.now = t2 + 50 * MIN;
  F.am.restoreLimitState(JSON.parse(JSON.stringify(E.am.exportLimitState())));
  assert.equal(st(F.am).trialFailures, 2);
  assert.equal(st(F.am).trialDueAt, t2 + 120 * MIN, 'still the second backoff step (120 min), not reset to 30');
});

// ── linked pools ────────────────────────────────────────────────────────────────────────
test('U9: a linked Mac is told the limit as pinBusyAt and in the refusal; an older cloud\'s 6 still works', () => {
  const { am } = manager([glm('glm-a'), glm('glm-b')]);
  const leases = lease(am, 6, { pinAccount: 'glm-a' });
  const [running] = leases.splice(5);   // one of the six keeps running
  for (const l of leases) refuse(am, 0, l, { providerCode: '1302' });
  const rows = am.getStatus().accounts;
  const a = rows.find(r => r.name === 'glm-a');
  const b = rows.find(r => r.name === 'glm-b');
  assert.equal(a.limit.value, 3, 'fixture: six in flight, five refused in one burst: 3');
  assert.equal(a.pinBusyAt, 3, 'pinBusyAt is the limit');
  assert.equal(am.pinDepthLimit(am.accounts[0]), 3, 'the refusal header carries the same number');
  assert.equal(b.pinBusyAt, 6, 'an untouched row: the start value, as before');
  am.releaseAccount(running, { neutral: true });

  // Mac side: the cloud's number decides "one short" for new placements. An older cloud
  // that always says 6 keeps today's behaviour.
  const mac = manager([]).am;
  const mirror = (limit, depth) => ({ remote: { linkName: 'cloud' }, _remotePinLimit: limit, _remoteInflightCount: depth, _remoteOwnAtSync: 0, inFlight: 0 });
  assert.equal(mac._pinBusyForNew(mirror(3, 2)), true, 'one short of the cloud limit of 3');
  assert.equal(mac._pinBusyForNew(mirror(3, 1)), false);
  assert.equal(mac._pinBusyForNew(mirror(6, 5)), true, 'an older cloud: one short of 6');
  assert.equal(mac._pinBusyForNew(mirror(6, 4)), false);
});

// ── off, and the live config ────────────────────────────────────────────────────────────
test('U10: routing.limits off is the code before the adaptive limit (the z.ai cap, no adaptive state)', () => {
  const { am } = manager([glm('glm-a'), claude('claude-a')], { limits: { mode: 'off' } });
  const a = am.accounts[0];
  const leases = lease(am, 6, { pinAccount: 'glm-a' });
  const [running] = leases.splice(5);   // one of the six keeps running
  for (const l of leases) refuse(am, 0, l, { providerCode: '1302' });
  assert.equal(a.providerCap, 5, 'the first refusal fixes the off-mode cap for the burst');
  const s = am.getStatus().accounts.find(r => r.name === 'glm-a');
  assert.equal(s.limit, null, 'no adaptive limit');
  assert.equal(s.pinBusyAt, 5, 'pinBusyAt follows the learned cap');
  assert.equal(am._pinBusyLimit(a), 6);
  assert.equal(am._warmHoldMaxInFlight(am.accounts[1], null), 6);
  assert.equal(a.adaptiveLimit, undefined, 'nothing learned');
  assert.deepEqual(am.exportLimitState(), {}, 'nothing saved');
  am.releaseAccount(running, { neutral: true });
});

test('U10: routing.limits (the off switch and every bound) survives the 15 s disk sync and terminal saves', () => {
  const { am, clock } = manager([glm('glm-a')]);
  // The server wires the live config (createProxyServer → setLimitsSource(config.routing.limits)).
  const config = { proxy: { apiKey: 'fixture' }, upstream: 'http://127.0.0.1:1', queue: { enabled: false },
    routing: { mode: 'automatic', preferredAccount: null } };
  createProxyServer(am, config);
  const switchState = { applied: perPersonSwitchOf(config.routing.perPerson) };
  const offBlock = { mode: 'off', providers: { zai: { ceiling: 4 } } };
  const disk = { accounts: [], providers: [], routing: { mode: 'automatic', preferredAccount: null, limits: structuredClone(offBlock) } };
  // syncAccountsFromDisk (index.js, every 15 s) sets memory routing from the disk like this.
  const sync = () => { config.routing = routingFromDisk(disk.routing, config.routing, switchState); clock.now += 15_000; };
  sync();
  assert.equal(am._limitsAdaptive(), false, 'off applies within one sync');
  sync();
  assert.equal(am._limitsAdaptive(), false, 'and is still off after the next sync (it used to be dropped here)');
  // A terminal save that is not a settings change (an account edit, a pin) rewrites disk routing.
  applyTerminalSave(disk, config, switchState, {});
  assert.deepEqual(disk.routing.limits, offBlock, 'a terminal save keeps routing.limits on disk (it used to delete it)');
  // A per-person toggle saved from the terminal keeps it too.
  config.routing = { ...config.routing, perPerson: { enabled: false } };
  applyTerminalSave(disk, config, switchState, {});
  assert.equal(disk.routing.perPerson?.enabled, false, 'fixture: the toggle was saved');
  assert.deepEqual(disk.routing.limits, offBlock, 'and routing.limits is still there');
  sync();
  assert.equal(am._limitsAdaptive(), false, 'off survives a save and the sync after it');
  // Bounds follow the same path.
  disk.routing.limits = { mode: 'adaptive', providers: { zai: { ceiling: 4 } } };
  sync();
  assert.equal(am._limitsAdaptive(), true);
  assert.equal(st(am).ceiling, 4, 'a hand-edited ceiling applies within one sync');
  sync();
  assert.equal(st(am).ceiling, 4, 'and stays');
  delete disk.routing.limits;
  sync();
  assert.equal(st(am).ceiling, 50, 'removing the block on disk returns to the defaults');
});


test('one trial at a time per family across the pool: two saturated, due accounts never trial at once', () => {
  const { am, clock } = manager([glm('row-a'), glm('row-b'), kimi('kimi-a')]);
  const [rowA, rowB] = am.accounts;
  const t0 = clock.now;
  const taught = { limit: 6, provenLimit: 6, lastRefusalAt: t0 };
  am.restoreLimitState({ 'row-a': taught, 'row-b': taught, 'kimi-a': taught });
  clock.now = t0 + 40 * MIN;   // past 30 min + either jitter, inside the hour's gate
  const held = [...lease(am, 6, { pinAccount: 'row-a' }), ...lease(am, 6, { pinAccount: 'row-b' }), ...lease(am, 6, { pinAccount: 'kimi-a' })];
  assert.ok(st(am, 0).trialDueAt <= clock.now && st(am, 1).trialDueAt <= clock.now, 'fixture: both z.ai rows are due a trial');
  const zai = () => am.acquireAccount(ri({ onlyProvider: 'zai' }));
  const first = zai();
  assert.ok(first?.trial, 'one z.ai row runs a trial');
  const other = first.account === rowA ? rowB : rowA;
  assert.equal(zai(), null, 'the other saturated, due z.ai row does not run a second one while it is out');
  assert.equal(st(am, other.index).lastTrialAt, null);
  const kimiTrial = am.acquireAccount(ri({ onlyProvider: 'kimi' }));
  assert.ok(kimiTrial?.trial, 'another family has its own slot');
  drop(am, first);   // ended with no answer: no promotion, and the slot is free again
  assert.equal(st(am, first.account.index).learned, 6);
  assert.equal(st(am, first.account.index).lastTrialAt, null);
  const next = am.acquireAccount(ri({ onlyProvider: 'zai' }), new Set([first.account.index]));
  assert.equal(next?.account, other, 'the slot freed: the other row (still due) runs its trial now');
  assert.ok(next.trial);
  assert.equal(zai(), null, 'and again only one');
  ok(am, next);
  assert.deepEqual([st(am, other.index).learned, st(am, other.index).provenLimit], [7, 7], 'the served trial promotes');
  // A later cut lowers the working limit and keeps the high-water mark.
  const cutAt = clock.now;
  const victim = held.find(l => l.account === other);
  refuse(am, other.index, victim, { providerCode: '1302' });
  assert.deepEqual([st(am, other.index).learned, st(am, other.index).provenLimit, st(am, other.index).lastRefusalAt], [3, 7, cutAt],
    'refused with 6 in flight at a limit of 7: floor(min(7, 5) x 0.7) = 3; the proven level stays 7');
  assert.equal(am.exportLimitState()[other.name].provenLimit, 7);
  for (const l of held) if (l !== victim) drop(am, l);
  drop(am, kimiTrial);
});

test('only a real model answer grows a limit or promotes a trial (not an error stream, a rerouted refusal, a cut-off stream, count_tokens or metadata)', () => {
  const notAnswers = [
    ['an HTTP 200 stream that carried only an error frame', (am, l) => { l.requestInfo._service = { terminal: 'failed' }; am.releaseAccount(l, { success: true, status: 200 }); }],
    ['a safeguard refusal rerouted to another account', (am, l) => { l.requestInfo._service = { terminal: null }; am.releaseAccount(l, { success: true, status: 200, refusal: 'cyber' }); }],
    ['a stream cut off before its end', (am, l) => { l.requestInfo._service = { terminal: null }; am.releaseAccount(l, { success: true, status: 200 }); }],
  ];
  for (const [what, end] of notAnswers) {
    // A due trial.
    const t = manager([glm('glm-a')]);
    const t0 = t.clock.now;
    t.am.restoreLimitState({ 'glm-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0 } });
    t.clock.now = t0 + 30 * MIN + trialJitterMs('glm-a');
    const held = lease(t.am, 6);
    const trial = t.am.acquireAccount(ri());
    assert.ok(trial?.trial, `fixture (${what}): a trial runs`);
    end(t.am, trial);
    assert.deepEqual([st(t.am).trialInFlight, st(t.am).lastTrialAt], [0, null], `${what}: no slot or clock consumed`);
    const retry = t.am.acquireAccount(ri());
    assert.ok(retry?.trial, `${what}: the next real request can take the slot`);
    drop(t.am, retry);
    for (const l of held) drop(t.am, l);
    assert.deepEqual([st(t.am).learned, st(t.am).provenLimit], [6, 6], `${what}: the trial does not promote`);
    // A growth round below the proven level, 15 clean minutes after a cut.
    const g = manager([glm('glm-a')]);
    burstOfSix(g.am);                 // 6 -> 3, proven 6
    g.clock.now += 15 * MIN;
    const background = lease(g.am, 1);   // each request below starts 2 deep = limit - 1
    for (let i = 0; i < 3; i++) end(g.am, lease(g.am, 1)[0]);
    assert.equal(st(g.am).learned, 3, `${what}: three of them do not grow the limit`);
    for (let i = 0; i < 3; i++) ok(g.am, lease(g.am, 1)[0]);
    assert.equal(st(g.am).learned, 4, `${what}: positive control: three real answers do`);
    for (const l of background) drop(g.am, l);
  }
});

test('restart: the doubling bench streak and the bench deadline survive repeated restarts', () => {
  const A = manager([glm('glm-a')]);
  const t0 = A.clock.now;
  const benchOf = (m) => Math.round((m.am.accounts[0].rateLimitedUntil - A.clock.now) / 1000);
  refuse(A.am, 0, lease(A.am, 1)[0], { providerCode: '1302' });   // streak 1, bench 60 s
  assert.equal(benchOf(A), 60, 'fixture: the first refusal benches 60 s');
  const restart = (saved, at) => {
    const m = manager([]);
    m.clock.now = at;
    m.am.restoreLimitState(JSON.parse(JSON.stringify(saved)));
    m.am.loadConfigProviders([{ name: 'glm-a', provider: 'zai', token: 'k', upstream: 'http://glm' }]);
    return m;
  };
  A.clock.now = t0 + 30_000;
  const first = A.am.exportLimitState();
  // Restart once after the bench ran out, save, restart again: no success in between.
  const B = restart(first, t0 + 70_000);
  A.clock.now = t0 + 80_000;
  const second = B.am.exportLimitState();
  assert.deepEqual([second['glm-a'].streak, second['glm-a'].streakAt, second['glm-a'].benchUntil], [1, t0, undefined],
    'the streak is saved with its own time even with no bench running (it used to be dropped here)');
  const C = restart(second, t0 + 90_000);
  refuse(C.am, 0, lease(C.am, 1)[0], { providerCode: '1302' });
  // The same refusal without any restart.
  refuse(A.am, 0, lease(A.am, 1)[0], { providerCode: '1302' });
  assert.equal(benchOf(A), 120, 'uninterrupted: the second refusal benches 120 s');
  assert.equal(benchOf(C), 120, 'after two restarts: the same 120 s (it used to restart at 60 s)');
  // A running bench keeps its deadline across two restarts.
  const refusedAt = A.clock.now;
  A.clock.now = refusedAt + 30_000;
  const D = restart(C.am.exportLimitState(), refusedAt + 30_000);
  const E = restart(D.am.exportLimitState(), refusedAt + 60_000);
  E.clock.now = refusedAt + 119_999;
  assert.equal(E.am.acquireAccount(ri()), null, 'the bench holds to its original deadline');
  E.clock.now = refusedAt + 120_000;
  assert.ok(E.am.acquireAccount(ri()), 'and ends there, not a fresh 60 s after either restart');
});

test('a raised start value lifts a saved lower limit by the normal climb and never strands recovery; so does a removed lower ceiling', () => {
  const { am, clock } = manager([glm('glm-a')], { limits: { providers: { zai: { start: 4 } } } });
  am.restoreLimitState({ 'glm-a': { limit: 4, provenLimit: 4, lastRefusalAt: clock.now - 20 * MIN } });
  assert.deepEqual([st(am).learned, st(am).provenLimit, st(am).gated], [4, 4, true], 'fixture: saved at 4 under a start of 4, gated');
  am.setLimitsSource(() => ({ providers: { zai: { start: 6 } } }));
  assert.deepEqual([st(am).start, st(am).learned, st(am).provenLimit], [6, 4, 6], 'the recovery target is at least the new start');
  assert.equal(concurrentNow(am), 4, 'the saved limit is not jumped: still 4 while gated');
  usedRound(am, 4);
  assert.equal(st(am).learned, 5, 'used demand climbs it');
  usedRound(am, 5);
  assert.equal(st(am).learned, 6, 'up to the new start (it used to stay at 4 for good)');
  assert.notEqual(st(am).trialDueAt, null, 'and trials above it are possible again');

  const capped = manager([glm('glm-b')], { limits: { accounts: { 'glm-b': { ceiling: 3 } } } });
  capped.am.restoreLimitState({ 'glm-b': { limit: 3, provenLimit: 3, lastRefusalAt: clock.now - 20 * MIN } });
  capped.am.setLimitsSource(() => ({}));
  assert.deepEqual([st(capped.am).ceiling, st(capped.am).learned, st(capped.am).provenLimit], [50, 3, 6], 'ceiling removed: the target is the start again');
  usedRound(capped.am, 3);
  assert.equal(st(capped.am).learned, 4);
});

test('a slow first byte at depth holds growth above twice baseline, not at equality', () => {
  const { am, clock } = manager([glm('row-a')]);
  const t0 = clock.now;
  am.restoreLimitState({ 'row-a': { limit: 6, provenLimit: 6, lastRefusalAt: t0 } });   // gated, a trial due at 30 min + jitter
  const serve = ms => ok(am, lease(am, 1, { bodyBytes: 65536, _upstreamForwardStartAt: clock.now - ms, _firstUpstreamByteAt: clock.now })[0]);
  serve(100);
  const held = lease(am, 4);
  for (let i = 0; i < 10; i++) serve(201);
  clock.now += 40 * MIN;
  const fill = lease(am, 2);
  assert.equal(am.acquireAccount(ri()), null, 'slow samples veto a due trial');
  for (const l of fill) drop(am, l);
  for (let i = 0; i < 10; i++) serve(200);
  const full = lease(am, 2);
  const trial = lease(am, 1)[0];
  assert.ok(trial.trial);
  ok(am, trial);
  for (const l of [...full, ...held]) drop(am, l);
  assert.equal(st(am).value, 7);
});

test('native Codex: a completed response gives the limit a first-byte sample and counts; a cut-off response does not', { timeout: 15_000 }, async t => {
  const native = (name) => ({ name, type: 'oauth', provider: 'codex', codexAuth: 'native',
    accountUuid: `user-${name}`, organizationUuid: `workspace-${name}`, codexAccountId: `workspace-${name}`,
    accessToken: `upstream-grant-${name}`, codexModels: [{ slug: 'gpt-6.2-sol' }] });
  const am = new AccountManager([native('a')]);
  let terminal = 'response.completed';
  const server = createProxyServer(am, { proxy: { apiKey: 'owner-key', host: '127.0.0.1', clients: [{ name: 'team', key: 'team-key' }] } }, {
    async fetchNativeCodex() {
      await new Promise(r => setTimeout(r, 20));   // a measurable first byte
      return new Response(`data: {"type":"response.output_text.delta","delta":"answer"}\n\ndata: ${JSON.stringify({ type: terminal, response: { usage: { input_tokens: 8, output_tokens: 4 } } })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = async (id) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/maxpool/codex/v1/responses`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { authorization: 'Bearer owner-key', 'content-type': 'application/json', 'x-client-request-id': id },
      body: JSON.stringify({ model: 'gpt-6.2-sol', store: false, stream: true, input: [{ role: 'user', content: 'test only' }] }),
    });
    await res.text();
    return res.status;
  };
  assert.equal(await send('session-one'), 200);
  const samples = () => am.accounts[0].adaptiveLimit?.light?.length ?? 0;
  assert.equal(samples(), 1, 'the native route carries first-byte timing: a completed answer is sampled');
  assert.ok(am.accounts[0].adaptiveLimit.light[0].cost > 0);
  terminal = 'response.incomplete';
  assert.equal(await send('session-two'), 200);
  assert.equal(samples(), 1, 'a response that did not complete is not counted');
});
