// The two reported regressions of the z.ai learned limit, asserted only through what the
// pool does: how many requests the account takes at once afterwards. This file imports
// AccountManager alone (no module or export that exists only with the adaptive limit), so
// on the code before it every assertion runs and fails on the number, not on an import.
//   U1: the same-burst hotfix keeps five after six refusals; adaptive takes three.
//   U5: beside three other requests the hotfix keeps three; adaptive takes two.
// Real leases, a controlled wall clock, and the real provider bench (60 s) run out on it.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

const glm = (name) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://glm', profiles: ['all'] });
const ROUTING = { routingMode: 'balance', crossProviderFallbackPolicy: 'when-exhausted' };

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });
function manager() {
  const clock = { now: realNow() };
  Date.now = () => clock.now;
  return { am: new AccountManager([glm('glm-a')], 0.9, ROUTING), clock };
}

function lease(am, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const l = am.acquireAccount({ profile: 'all' });
    assert.ok(l, `fixture: lease ${i + 1} of ${n}`);
    out.push(l);
  }
  return out;
}

/** The serving path for one refused request: mark the refusal, then release its lease. */
function refuse(am, l, providerCode) {
  am.markRateLimited(0, 60, { status: 429, recordFailure: false, providerCode, lease: l });
  am.releaseAccount(l, { status: 429, error: 'rate_limited' });
}

/** How many requests the account takes at once now (each released without an outcome). */
function takesAtOnce(am, max = 12) {
  const held = [];
  for (let i = 0; i < max; i++) {
    const l = am.acquireAccount({ profile: 'all' });
    if (!l) break;
    held.push(l);
  }
  for (const l of held) am.releaseAccount(l, { neutral: true });
  return held.length;
}

test('U1: after one burst of six 1302 refusals with six in flight, the z.ai account takes three at once, not five', () => {
  const { am, clock } = manager();
  const t0 = clock.now;
  const six = lease(am, 6);
  assert.equal(am.accounts[0].inFlight, 6, 'fixture: six requests running');
  for (const l of six) refuse(am, l, '1302');
  assert.equal(am.accounts[0].inFlight, 0, 'fixture: every refused request was released');
  clock.now = t0 + 59_999;
  assert.equal(takesAtOnce(am), 0, 'fixture: the 60 s provider bench still applies');
  clock.now = t0 + 60_000;
  assert.equal(takesAtOnce(am), 3, 'once per burst: floor(min(6, 5) x 0.7) = 3 at a time (off: 5)');
});

for (const code of ['1313', '1302']) {
  test(`U5: z.ai ${code} beside three other requests leaves two slots`, () => {
    const { am, clock } = manager();
    const t0 = clock.now;
    const four = lease(am, 4);
    refuse(am, four[0], code);
    for (const l of four.slice(1)) am.releaseAccount(l, { success: true, status: 200 });
    clock.now = t0 + 60_000;
    assert.equal(takesAtOnce(am), 2, `code ${code}: floor(min(6, 3) x 0.7) = 2 at a time (the old code: 3)`);
    assert.notEqual(am.accounts[0].status, 'error', `code ${code}: the account stays in service`);
  });
}
