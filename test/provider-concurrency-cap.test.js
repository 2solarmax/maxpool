// A provider that refuses a key's extra concurrent requests with a 429 (a short
// refusal, not a five-hour or weekly wall). The pool benched the row, and when the bench
// expired every waiter saw the row free on the same tick: several requests went out at
// once, the provider accepted one and refused the rest, and each refusal benched the row
// again. Working rows then sat benched with nothing running while chats failed with
// "No account can take this request".
//
// The fix: a provider 429 teaches the row how many requests it carried at that moment
// (at least one). The row then takes at most that many at a time, so a recovered row
// is eased back in instead of stampeded. The limit never grows on success or on parallel
// 429s; an hour without a refusal forgets it. The bench itself (owner 2026-10-21,
// provider-429-backoff) is unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

const glm = (name) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://glm', profiles: ['all'] });
const claude = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
const ri = (extra = {}) => ({ profile: 'all', ...extra });
// Production-like routing: a provider row is request-compatible (the default mode bars it).
// routing.limits 'off': this file pins the learned z.ai cap that predates the adaptive
// per-account limit, which 'off' keeps exactly (test/adaptive-limit.test.js covers adaptive).
const PRODUCTION_ROUTING = { routingMode: 'balance', crossProviderFallbackPolicy: 'when-exhausted', limits: { mode: 'off' } };
const manager = (accounts) => new AccountManager(accounts, 0.9, PRODUCTION_ROUTING);
// The bench ran out: the row stays 'throttled' on paper and the next availability
// check expires it (the production path), so nothing is re-admitted by hand.
const readmit = (a) => { assert.equal(a.status, 'throttled', 'fixture: the row is benched'); a.rateLimitedUntil = Date.now() - 1; };
const ok = (am, lease) => am.releaseAccount(lease, { success: true, status: 200 });

// z.ai refused a request while `others` of our requests were already running on the row.
// Returns the leases that stay held; asserts its own preconditions.
function refuse(am, others, options = {}) {
  // With several rows, pin every request to the first so the lease lands there.
  const req = () => (am.accounts.length > 1 ? ri({ pinAccount: am.accounts[0].name }) : ri());
  const held = [];
  for (let i = 0; i < others; i++) {
    const l = am.acquireAccount(req());
    assert.equal(l?.account?.name, am.accounts[0].name, `fixture: helper request ${i + 1} must get a lease on the row`);
    held.push(l);
  }
  assert.equal(am.accounts[0].inFlight, others, 'fixture: inFlight counts the held leases');
  const refused = am.acquireAccount(req());
  assert.equal(refused?.account?.name, am.accounts[0].name, 'fixture: the refused request must get a lease');
  // The request path benches before it releases the refused lease: inFlight includes it.
  am.markRateLimited(0, 5, { status: 429, recordFailure: false, ...options });
  assert.equal(am.accounts[0].status, 'throttled', 'fixture: the refusal benches the row');
  am.releaseAccount(refused, { status: 429, error: 'rate_limited' });
  assert.equal(am.accounts[0].providerCap ?? null, Math.max(1, others), 'fixture: the refusal taught the limit');
  return held;
}

// Let the helper's running requests finish.
function settle(am, held) {
  for (const l of held) ok(am, l);
  assert.equal(am.accounts[0].inFlight, 0, 'fixture: nothing is running any more');
}

// Lease the row up to its limit and release them all successfully: one full round.
function roundOk(am, limit) {
  const leases = [];
  for (let i = 0; i < limit; i++) {
    const l = am.acquireAccount(ri());
    assert.equal(l?.account?.name, am.accounts[0].name, `fixture: slot ${i + 1} of ${limit} must get a lease`);
    leases.push(l);
  }
  assert.equal(am.acquireAccount(ri()), null, `fixture: nothing past the limit of ${limit}`);
  for (const l of leases) ok(am, l);
}

test('a GLM row that refused a request beside one running request takes one at a time after its bench', () => {
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  readmit(am.accounts[0]);
  assert.equal(am.acquireAccount(ri()), null, 'no second request while the first is still running');
  ok(am, running);
  const next = am.acquireAccount(ri());
  assert.equal(next?.account.name, 'g1', 'the row serves again once its running request ends');
  assert.equal(am.acquireAccount(ri()), null, 'still one at a time');
});

test('a refusal with nothing else running still eases the row back in one request at a time', () => {
  const am = manager([glm('g1')]);
  refuse(am, 0);
  readmit(am.accounts[0]);
  const first = am.acquireAccount(ri());
  assert.equal(first?.account.name, 'g1', 'fixture: the eased-in request must get a lease');
  assert.equal(am.acquireAccount(ri()), null, 'a recovered row is not stampeded');
});

test('the learned limit is the number of requests running at the refusal, not lower', () => {
  const am = manager([glm('g1')]);
  const held = refuse(am, 3);
  readmit(am.accounts[0]);
  assert.equal(am.acquireAccount(ri()), null, 'three running: at the limit');
  ok(am, held[0]);
  assert.ok(am.acquireAccount(ri()), 'two running: room for one more');
  assert.equal(am.acquireAccount(ri()), null, 'back at three');
});

test('after a refusal at depth 3 the limit stays 2 across full rounds of successes', () => {
  const am = manager([glm('g1')]);
  const a = am.accounts[0];
  settle(am, refuse(am, 2));
  readmit(a);
  roundOk(am, 2);
  assert.equal(a.providerCap, 2, 'one full round does not step into the refused depth');
  roundOk(am, 2);
  assert.equal(a.providerCap, 2, 'nor a second');
});

test('a new refusal overwrites the limit', () => {
  const am = manager([glm('g1')]);
  const a = am.accounts[0];
  settle(am, refuse(am, 3));
  assert.equal(a.providerCap, 3);
  readmit(a);
  const held = [am.acquireAccount(ri()), am.acquireAccount(ri())];
  assert.ok(held.every(Boolean), 'fixture: two leases under the limit');
  const refused = am.acquireAccount(ri());
  assert.ok(refused, 'fixture: a third lease under the limit of three');
  am.markRateLimited(0, 5, { status: 429, recordFailure: false });
  am.releaseAccount(refused, { status: 429, error: 'rate_limited' });
  assert.equal(a.providerCap, 2, 'the limit follows the new refusal down');
  settle(am, held);
});

// Keep every deadline on the same clock, including the actual provider cooldown.
function clock(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return ms => { now += ms; };
}

test('refusals that land while the row is benched keep the first limit: one burst is one cut', t => {
  const advance = clock(t);
  const am = manager([glm('g1')]);
  const a = am.accounts[0];
  const held = refuse(am, 5);
  const dated = a.providerCapAt;
  advance(10_000); // past the provider hint (5 s), inside the actual cooldown (60 s)
  assert.ok(a.rateLimitedUntil > Date.now());
  for (const l of held) {
    am.markRateLimited(0, 5, { status: 429, recordFailure: false });
    am.releaseAccount(l, { status: 429, error: 'rate_limited' });
    assert.equal(a.providerCap, 5, `still 5 with ${a.inFlight} running`);
  }
  assert.equal(a.providerCapAt, dated, 'the same burst does not renew the limit for another hour');
  assert.equal(a.inFlight, 0);
});

test('a bench from another cause is not the same burst: a later refusal still lowers the limit', t => {
  const advance = clock(t);
  const am = manager([glm('g1')]);
  const a = am.accounts[0];
  settle(am, refuse(am, 4));
  advance(50 * 60_000);
  assert.ok(a.rateLimitedUntil < Date.now(), 'the original cooldown ended');
  const forbidden = am.acquireAccount(ri());
  const limited = am.acquireAccount(ri());
  assert.ok(forbidden && limited, 'both requests started before the 403');
  assert.equal(a.providerCap, 4, 'the old limit has not expired');
  am.markRateLimited(0, 600, { status: 403, recordFailure: false });
  am.releaseAccount(forbidden, { status: 403, error: 'forbidden' });
  assert.equal(a.status, 'throttled');
  assert.equal(a.inFlight, 1);
  const until = a.rateLimitedUntil;
  am.markRateLimited(0, 5, { status: 429, recordFailure: false });
  am.releaseAccount(limited, { status: 429, error: 'rate_limited' });
  assert.equal(a.providerCap, 1, 'the 429 saw no other running request');
  assert.equal(a.providerCapAt, Date.now());
  assert.equal(a.rateLimitedUntil, until, 'respect the longer block');
  assert.equal(a.inFlight, 0);
});

test('a new burst after the first bench has run out lowers the limit again', t => {
  const advance = clock(t);
  const am = manager([glm('g1')]);
  settle(am, refuse(am, 4));
  advance(61_000);
  const held = refuse(am, 1);
  assert.equal(am.accounts[0].providerCap, 1);
  settle(am, held);
});

test('an expired limit is not advertised or applied to the first linked request', t => {
  const advance = clock(t);
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  assert.equal(am.getStatus().accounts[0].pinBusyAt, 1);
  advance(61 * 60_000);
  const row = am.getStatus().accounts[0];
  assert.equal(row.pinBusyAt, 6);
  assert.equal(row.providerCap, null);
  assert.equal(am.accounts[0].providerCap, 1, 'status reads do not edit the live account');
  const next = am.acquireAccount(ri({ pinAccount: 'g1' }));
  assert.equal(next?.account, am.accounts[0]);
  ok(am, next);
  ok(am, running);
});

test('a limit with no refusal for an hour is forgotten', () => {
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  readmit(am.accounts[0]);
  am.accounts[0].providerCapAt = Date.now() - 61 * 60_000;
  const again = am.acquireAccount(ri());
  assert.ok(again, 'an hour-old limit no longer holds the row back');
  assert.equal(am.accounts[0].providerCap ?? null, null, 'the limit is cleared');
  ok(am, running);
  ok(am, again);
});

test('a row at its limit tells the queue to wait a moment, never that the pool is gone', () => {
  const am = manager([glm('g1')]);
  refuse(am, 1);
  readmit(am.accounts[0]);
  assert.equal(am.hasAvailableRoute(ri()), false, 'no route while the row is full');
  const plan = am.nextRetryForRequest(ri());
  assert.ok(Number.isFinite(plan.retryAfterMs), `finite hold, got ${plan.retryAfterMs} (${plan.cause})`);
  assert.equal(plan.cause, 'concurrency_cap');
});

test('a request held only by the learned limit re-checks within about a second, not after the minute repoll', () => {
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  readmit(am.accounts[0]);
  const plan = am.nextRetryForRequest(ri());
  assert.equal(plan.cause, 'concurrency_cap', 'fixture: the hold is the learned limit');
  assert.ok(plan.retryAfterMs <= 2000, `a slot frees at any moment: repoll soon, got ${plan.retryAfterMs}ms`);
  ok(am, running);
});

test('the learned limit does not shorten the hold of an unrelated block (a benched row keeps its real wait)', () => {
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  // Bench for a while again (the production shape: every waiter refused at expiry).
  am.markRateLimited(0, 5, { status: 429, recordFailure: false });
  const plan = am.nextRetryForRequest(ri());
  assert.equal(plan.cause, 'rate_limited', 'fixture: the hold is the bench');
  assert.ok(plan.retryAfterMs > 2000, `the bench's real wait is reported, got ${plan.retryAfterMs}ms`);
  ok(am, running);
});

test('a linked pool pinning a full GLM row hears "busy" (wait for a slot), not "unavailable"', () => {
  const am = manager([glm('g1')]);
  refuse(am, 1);
  readmit(am.accounts[0]);
  const pinned = { profile: 'all', pinAccount: 'g1' };
  assert.equal(am.acquireAccount(pinned), null, 'the full row refuses the pin');
  assert.equal(pinned.pinRefusal, 'busy');
  assert.equal(pinned.pinRefusedBusy, true);
});

test('a cap-full row is not handed out by the "resets soonest" fallback', () => {
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  const a = am.accounts[0];
  // Past 5h reset on an active row: the only reason the fallback would pick it.
  a.status = 'active';
  a.rateLimitedUntil = null;
  a.quota.unified5hReset = Date.now() - 1000;
  assert.equal(a.inFlight, 1, 'fixture: one request still running');
  assert.equal(a.providerCap, 1);
  assert.equal(am.acquireAccount(ri()), null, 'no lease past the learned limit');
  ok(am, running);
});

test('a cap-full row with a past bench and a non-throttled status is not handed out by the fallback either', () => {
  const am = manager([glm('g1')]);
  const [running] = refuse(am, 1);
  const a = am.accounts[0];
  a.status = 'active';
  a.rateLimitedUntil = Date.now() - 1;
  assert.equal(a.providerCap, 1);
  assert.equal(am.acquireAccount(ri()), null, 'no lease past the learned limit');
  ok(am, running);
});

test('Claude accounts and GLM rows that never refused are untouched', () => {
  const am = manager([glm('g1'), claude('c1')]);
  const leases = [];
  for (let i = 0; i < 5; i++) leases.push(am.acquireAccount({ profile: 'all', onlyProvider: 'zai' }));
  assert.ok(leases.every(l => l?.account.name === 'g1'), 'no limit on a row that never refused');
  am.markRateLimited(1, 5, { status: 429, recordFailure: false });
  assert.equal(am.accounts[1].providerCap ?? null, null, 'a Claude 429 teaches no GLM limit');
});

test('only a short provider 429 teaches a limit: a short 403, 1308/1310, a long quota 429 and a short Kimi 429 set none', () => {
  const kimi = { name: 'k1', type: 'provider', provider: 'kimi', apiKey: 'k', upstream: 'http://kimi', profiles: ['all'] };
  const am = manager([glm('g1'), kimi]);
  const lease = am.acquireAccount(ri({ pinAccount: 'g1' }));
  assert.equal(lease?.account?.name, 'g1', 'fixture: a request is running on the GLM row');
  const g = am.accounts[0];
  am.markRateLimited(0, 5, { status: 403, recordFailure: false });
  assert.equal(g.providerCap ?? null, null, 'a short 403 sets no cap');
  const deadline = Date.now() + 3600_000;
  for (const providerCode of ['1308', '1310']) {
    am.markRateLimited(0, 3600, { status: 429, providerCode, zaiSessionDeadline: deadline, recordFailure: false });
    assert.equal(g.providerCap ?? null, null, `code ${providerCode} sets no cap`);
  }
  am.markRateLimited(0, 2 * 3600, { status: 429, recordFailure: false });
  assert.equal(g.providerCap ?? null, null, 'a long quota 429 sets no cap');
  ok(am, lease);
  const kl = am.acquireAccount(ri({ pinAccount: 'k1' }));
  assert.equal(kl?.account?.name, 'k1', 'fixture: a request is running on the Kimi row');
  am.markRateLimited(1, 5, { status: 429, recordFailure: false });
  assert.equal(am.accounts[1].providerCap ?? null, null, 'a short Kimi 429 sets no cap');
  ok(am, kl);
});

test('the status shows the learned limit, and hands it to a linked pool as the pin limit', () => {
  const am = manager([glm('g1'), glm('g2')]);
  refuse(am, 2);
  const rows = am.getStatus().accounts;
  const capped = rows.find(a => a.name === 'g1');
  const free = rows.find(a => a.name === 'g2');
  assert.equal(capped.providerCap, 2);
  assert.equal(capped.pinBusyAt, 2, 'a linked pool sees the lowered limit');
  assert.equal(free.providerCap, null);
  assert.equal(free.pinBusyAt, am._pinBusyLimit(free), 'an untouched row keeps the usual limit');
});

test('a provider 429 logs the provider numeric code, and nothing else from the body', () => {
  const am = manager([glm('g1')]);
  const lines = [];
  const orig = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); orig(...args); };
  try {
    am.markRateLimited(0, 5, { status: 429, recordFailure: false, providerCode: '1302' });
    am.markRateLimited(0, 5, { status: 429, recordFailure: false, providerCode: 'not-a-code' });
    am.markRateLimited(0, 5, { status: 429, recordFailure: false });
  } finally { console.log = orig; }
  const limited = lines.filter(l => l.includes('rate limited for'));
  assert.equal(limited.length, 3, `fixture: three bench lines, got ${limited.length}`);
  assert.match(limited[0], /rate limited for \d+s.*\(code 1302\)/, 'the code reaches the log line');
  assert.doesNotMatch(limited[1], /code|not-a-code/, 'a non-numeric value is dropped');
  assert.doesNotMatch(limited[2], /\(code/, 'no code, no suffix');
});

// The "no account" sentence must name the side that is actually busy. When every GLM row
// is in a short refusal cooldown while the Claude rows are out of quota for days, the old
// text read "all N Claude accounts and the GLM/Kimi providers are momentarily at their
// limit", which sent the reader to look at Claude.
import { __serverTest } from '../src/server.js';
const { unavailableMessage } = __serverTest;

test('when the GLM rows are briefly busy and the Claude rows are out of quota, the no-account sentence says both', () => {
  const am = manager([glm('g1'), glm('g2'), claude('c1')]);
  am.accounts[0].status = 'throttled';
  am.accounts[0].rateLimitedUntil = Date.now() + 45_000;
  am.accounts[1].status = 'throttled';
  am.accounts[1].rateLimitedUntil = Date.now() + 45_000;
  am.accounts[2].quota.unified7d = 1;
  am.accounts[2].quota.unified7dReset = Date.now() + 5 * 86400_000;
  assert.equal(am._retryInfo(am.accounts[0], null).cause, 'rate_limited', 'fixture: GLM rows are in a short bench');
  assert.equal(am._retryInfo(am.accounts[2], null).cause, 'weekly_exhausted', 'fixture: the Claude row is out of weekly quota');
  const msg = unavailableMessage(am, {}, 45, true);
  assert.match(msg, /GLM/, 'names GLM as the busy side');
  assert.match(msg, /Claude account is out of quota/, 'says the Claude account is out of quota');
  assert.doesNotMatch(msg, /Claude accounts? (and|are|is) (momentarily )?at their limit/, 'does not say the Claude accounts are at their limit');
  assert.doesNotMatch(msg, /Claude accounts?[^.]*momentarily/, 'never "momentarily" about the Claude accounts');
});

test('a stub manager without the retry oracle keeps the generic no-account sentence', () => {
  const stub = { accounts: [{ name: 'g1', type: 'provider', provider: 'zai', enabled: true }], _claudeFallbackFor: () => 'when-exhausted' };
  const msg = unavailableMessage(stub, {}, 45, true);
  assert.match(msg, /No account can take this request/);
});
