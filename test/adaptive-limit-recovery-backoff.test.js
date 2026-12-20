import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 11, 20, 12);
const realNow = Date.now;
let now;
afterEach(() => { Date.now = realNow; });

const row = name => ({ name, type: 'provider', provider: 'zai', authToken: 'test', upstream: 'http://example.invalid', profiles: ['all'] });
const pool = (names = ['glm-a'], scheduler = {}) => new AccountManager(names.map(row), 0.9, {
  routingMode: 'balance', crossProviderFallbackPolicy: 'when-exhausted', ...scheduler,
});
function start() {
  now = START;
  Date.now = () => now;
  return pool();
}
const ask = (am, options) => am.acquireAccount({ profile: 'all', modelRequest: true, _service: { answer: true, terminal: 'completed' }, ...options });
function take(am, options) {
  const lease = ask(am, options);
  assert.ok(lease, 'expected eligible traffic to get a lease');
  return lease;
}
const serve = (am, lease = take(am)) => am.releaseAccount(lease, { success: true, status: 200 });
const drop = (am, lease) => am.releaseAccount(lease, { neutral: true });
function refuse(am, lease, providerCode) {
  am.markRateLimited(lease.account.index, 60, { lease, providerCode, status: 429, recordFailure: false });
  am.releaseAccount(lease, { status: 429, error: 'rate_limited' });
}
function cutToOne(am, code) {
  const baseline = take(am);
  refuse(am, take(am), code);
  drop(am, baseline);
  now += MIN - 1;
  assert.equal(ask(am), null, 'the ordinary provider bench is still active');
  now++;
  const one = take(am);
  assert.equal(ask(am), null, 'the first refusal leaves one working slot');
  serve(am, one);
}
function noExtra(am, message) {
  const one = take(am);
  assert.equal(ask(am), null, message);
  serve(am, one);
  serve(am); // a separate fresh request still routes normally at cap one
}

for (const code of ['1313', '1302']) {
  test(`${code}: refusal of depth two backs off without blocking depth one`, () => {
    let am = start();
    cutToOne(am, code);
    now = START + 15 * MIN;
    serve(am);
    const one = take(am);
    refuse(am, take(am), code);
    drop(am, one);
    const firstFailure = now;

    now = firstFailure + 15 * MIN;
    serve(am);
    noExtra(am, 'a successful depth-one answer must not reopen depth two after 15 min');
    noExtra(am, 'fresh requests still get only one slot after those successes');
    now = firstFailure + HOUR - 1;
    noExtra(am, 'the first retry is still too early');
    now++;
    const retryBaseline = take(am);
    refuse(am, take(am), code);
    drop(am, retryBaseline);
    const secondFailure = now;

    now = secondFailure + HOUR;
    const saved = JSON.parse(JSON.stringify(am.exportLimitState()));
    am = pool();
    am.restoreLimitState(saved);
    noExtra(am, 'the one-hour gate expiring must not reopen depth two before the two-hour retry');
    now = secondFailure + 2 * HOUR - 1;
    noExtra(am, 'still closed one ms before the two-hour retry');
    now++;
    const dueBaseline = take(am);
    const due = take(am);
    assert.equal(ask(am), null, 'a due retry admits only one extra request');
    serve(am, due);
    const restored = take(am);
    assert.equal(ask(am), null, 'a successful retry restores exactly the depth it tested');
    drop(am, restored);
    drop(am, dueBaseline);
  });
}

const linked = { pinAccount: 'glm-a', pinHop: '1', caller: 'p' };

test('linked traffic recovers on the serving worker, without bypassing a busy pin or an eligible alternative', () => {
  start();
  const am = pool(['glm-a', 'glm-b']);
  am.setPerPersonSource({
    getClientNames: () => new Set(['p', 'q']),
    getConfig: () => ({ enabled: true, families: ['zai'] }),
    getAccountSettings: name => name === 'glm-a' ? { assignedTo: 'p', exclusive: true } : null,
  });
  am.restoreLimitState({ 'glm-a': { limit: 1, provenLimit: 6, lastRefusalAt: START } });
  const baseline = take(am, linked);
  assert.equal(ask(am, linked), null, 'a one-hop pin cannot cross the working limit early');
  const blockedPin = { profile: 'all', ...linked };
  assert.equal(am.acquireAccount(blockedPin), null);
  assert.equal(blockedPin.pinRefusal, 'busy');
  now += 40 * MIN;
  assert.equal(ask(am, { ...linked, pinHop: '0' }), null, 'an explicit client pin does not run a trial');
  assert.equal(ask(am, { ...linked, isCountTokens: true }), null, 'token count does not run a trial');
  assert.equal(ask(am, { ...linked, caller: 'q' }), null, 'a linked trial does not bypass exclusivity');
  const withAlternatives = { ...linked, pinEligible: ['glm-a', 'glm-b'] };
  const alternative = take(am, withAlternatives);
  assert.equal(alternative.account.name, 'glm-b', 'an eligible route with room wins before a trial');
  drop(am, alternative);
  am.setAccountEnabled(1, false);
  am.setAdmissionPaused(true);
  assert.equal(ask(am, withAlternatives), null, 'one-hop trials respect admission pause');
  am.setAdmissionPaused(false);
  const trial = take(am, withAlternatives);
  assert.equal(trial.account.name, 'glm-a', 'eligible one-hop demand reaches the working account when nothing else has room');
  assert.equal(ask(am, linked), null, 'a second pin cannot exceed the working limit during the trial');
  serve(am, trial);
  const second = take(am, linked);
  assert.equal(ask(am, linked), null, 'only the tested depth has been restored');
  drop(am, second);
  drop(am, baseline);
});

test('retry timing starts at refusal, not admission, and caps at four hours', () => {
  let am = start();
  cutToOne(am, '1313');
  now = START + 15 * MIN;
  const initialBaseline = take(am);
  let trial = take(am);
  for (const wait of [HOUR, 2 * HOUR, 4 * HOUR, 4 * HOUR]) {
    // Depth dropped back to one by the time the extra lease refused. It was still the trial.
    if (wait === HOUR) drop(am, initialBaseline);
    now += 5 * MIN;
    refuse(am, trial, '1313');
    const due = now + wait;
    const saved = JSON.parse(JSON.stringify(am.exportLimitState()));
    am = pool();
    am.restoreLimitState(saved);
    assert.equal(ask(am), null, 'a reload keeps the ordinary refusal bench');
    now = due - 1;
    noExtra(am, 'retry stays closed until its full delay from refusal');
    now++;
    const baseline = take(am);
    trial = take(am);
    drop(am, baseline);
  }
  serve(am, trial);
  const one = take(am);
  const two = take(am);
  assert.equal(ask(am), null);
  drop(am, two);
  drop(am, one);
});


test('a baseline refusal while an extra lease is live is not a failed increase', () => {
  const am = start();
  cutToOne(am, '1313');
  now = START + 15 * MIN;
  const baseline = take(am);
  const extra = take(am);
  refuse(am, baseline, '1313');
  refuse(am, extra, '1313');
  now += 40 * MIN;
  const fill = take(am);
  const due = take(am); // no one-hour backoff: only the baseline refusal counted
  serve(am, due);
  drop(am, fill);
});
