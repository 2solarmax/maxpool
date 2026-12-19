// A provider that refuses a key's extra concurrent requests with a 429 (a short
// refusal, not a five-hour or weekly wall). The pool benched the row, and when the bench
// expired every waiter saw the row free on the same tick: several requests went out at
// once, the provider accepted one and refused the rest, and each refusal benched the row
// again. Working rows then sat benched with nothing running while chats failed with
// "No account can take this request".
//
// The fix: a provider 429 teaches the row how many requests it carried at that moment
// (at least one). The row then takes at most that many at a time, so a recovered row
// is eased back in instead of stampeded, and the cap grows back as requests succeed.
// The bench itself (owner 2026-10-21, provider-429-backoff) is unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

const glm = (name) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://glm', profiles: ['all'] });
const claude = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
const ri = (extra = {}) => ({ profile: 'all', ...extra });
// The bench ran out (same helper as provider-429-backoff.test.js).
const readmit = (a) => { a.status = 'active'; a.rateLimitedUntil = Date.now() - 1; };
const ok = (am, lease) => am.releaseAccount(lease, { success: true, status: 200 });

// z.ai refused a request while `others` of our requests were already running on the row.
function refuse(am, others) {
  const held = [];
  for (let i = 0; i < others; i++) held.push(am.acquireAccount(ri()));
  const refused = am.acquireAccount(ri());
  assert.ok(refused, 'the refused request had a lease');
  am.markRateLimited(0, 5, { status: 429, recordFailure: false });
  am.releaseAccount(refused, { status: 429, error: 'rate_limited' });
  return held;
}

test('a GLM row that refused a request beside one running request takes one at a time after its bench', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  const [running] = refuse(am, 1);
  readmit(am.accounts[0]);
  assert.equal(am.acquireAccount(ri()), null, 'no second request while the first is still running');
  ok(am, running);
  const next = am.acquireAccount(ri());
  assert.equal(next?.account.name, 'g1', 'the row serves again once its running request ends');
  assert.equal(am.acquireAccount(ri()), null, 'still one at a time');
});

test('a refusal with nothing else running still eases the row back in one request at a time', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  refuse(am, 0);
  readmit(am.accounts[0]);
  const first = am.acquireAccount(ri());
  assert.equal(first?.account.name, 'g1');
  assert.equal(am.acquireAccount(ri()), null, 'a recovered row is not stampeded');
});

test('the learned limit is the number of requests running at the refusal, not lower', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  const held = refuse(am, 3);
  readmit(am.accounts[0]);
  assert.equal(am.acquireAccount(ri()), null, 'three running: at the limit');
  ok(am, held[0]);
  assert.ok(am.acquireAccount(ri()), 'two running: room for one more');
  assert.equal(am.acquireAccount(ri()), null, 'back at three');
});

test('successes raise the limit again, one step per full round, and it disappears past the pin limit', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  refuse(am, 0);
  readmit(am.accounts[0]);
  const a = am.accounts[0];
  const limit = am._pinBusyLimit(a);
  let seen = 1;
  for (let round = 0; round < 40 && a.providerCap != null; round++) {
    const leases = [];
    for (let i = 0; i < a.providerCap; i++) leases.push(am.acquireAccount(ri()));
    assert.ok(leases.every(Boolean), `round ${round}: every slot under the limit is usable`);
    assert.equal(am.acquireAccount(ri()), null, `round ${round}: nothing past the limit`);
    for (const l of leases) ok(am, l);
    if (a.providerCap != null) { assert.ok(a.providerCap >= seen); seen = a.providerCap; }
  }
  assert.equal(a.providerCap ?? null, null, `the limit is dropped once it passes ${limit}`);
});

test('a limit with no refusal for an hour is forgotten', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  const [running] = refuse(am, 1);
  readmit(am.accounts[0]);
  am.accounts[0].providerCapAt = Date.now() - 61 * 60_000;
  assert.ok(am.acquireAccount(ri()), 'an hour-old limit no longer holds the row back');
  ok(am, running);
});

test('a row at its limit tells the queue to wait a moment, never that the pool is gone', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  refuse(am, 1);
  readmit(am.accounts[0]);
  assert.equal(am.hasAvailableRoute(ri()), false, 'no route while the row is full');
  const plan = am.nextRetryForRequest(ri());
  assert.ok(Number.isFinite(plan.retryAfterMs), `finite hold, got ${plan.retryAfterMs} (${plan.cause})`);
  assert.equal(plan.cause, 'concurrency_cap');
});

test('a linked pool pinning a full GLM row hears "busy" (wait for a slot), not "unavailable"', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  refuse(am, 1);
  readmit(am.accounts[0]);
  const pinned = { profile: 'all', pinAccount: 'g1' };
  assert.equal(am.acquireAccount(pinned), null);
  assert.equal(pinned.pinRefusal, 'busy');
  assert.equal(pinned.pinRefusedBusy, true);
});

test('Claude accounts and GLM rows that never refused are untouched', () => {
  const am = new AccountManager([glm('g1'), claude('c1')], 0.9);
  const leases = [];
  for (let i = 0; i < 5; i++) leases.push(am.acquireAccount({ profile: 'all', onlyProvider: 'zai' }));
  assert.ok(leases.every(l => l?.account.name === 'g1'), 'no limit on a row that never refused');
  am.markRateLimited(1, 5, { status: 429, recordFailure: false });
  assert.equal(am.accounts[1].providerCap ?? null, null, 'a Claude 429 teaches no GLM limit');
});

test('the status shows the learned limit for the row that owns the key', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  refuse(am, 2);
  const row = am.getStatus().accounts.find(a => a.name === 'g1');
  assert.equal(row.providerCap, 2);
});
