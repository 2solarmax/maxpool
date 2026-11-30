// Network-hold accounting (2026-11-30). A request cut by a real connection failure is HELD
// until the link answers. Three independent bounds apply to every hold: the time actually
// held (summed, against the soak budget and the queue window), the number of holds, and
// the request's whole lifetime against the client's absolute limit less a reserve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { __serverTest } from '../src/server.js';

const { networkHoldAllowance, networkLifetimeRemainingMs, networkMaxHolds } = __serverTest;
const T0 = 1_000_000_000_000;
const STREAM = { budgetMs: 120_000 };
const req = (extra = {}) => ({ stream: true, startedAt: T0, ...extra });

test('a first hold gets the whole soak budget', () => {
  assert.deepEqual(networkHoldAllowance(req(), { ...STREAM, now: T0 + 1_000 }), { ms: 120_000, limit: 'soak budget' });
});

test('streaming: wall time since the first hold is NOT charged — only time held', () => {
  // The reported scenario: held 10 s, served for 240 s, cut again 250 s after the first cut.
  const r = req({ networkHeldMs: 10_000, networkHolds: 1 });
  assert.deepEqual(networkHoldAllowance(r, { ...STREAM, now: T0 + 250_000 }), { ms: 110_000, limit: 'soak budget' });
});

test('non-streaming: the same, against the 45 s budget', () => {
  const r = req({ stream: false, networkHeldMs: 10_000, networkHolds: 1 });
  assert.deepEqual(networkHoldAllowance(r, { budgetMs: 45_000, now: T0 + 100_000 }), { ms: 35_000, limit: 'soak budget' });
});

test('holds that were charged to the budget run it out: the allowance reaches zero, never goes unbounded', () => {
  const r = req({ networkHeldMs: 120_000, networkHolds: 3 });
  assert.ok(networkHoldAllowance(r, { ...STREAM, now: T0 + 130_000 }).ms <= 0);
});

test('zero-duration holds are finite: they cost no time, so the hold COUNT stops them', () => {
  const r = req({ networkHeldMs: 0, networkHolds: networkMaxHolds });
  assert.deepEqual(networkHoldAllowance(r, { ...STREAM, now: T0 + 5_000 }), { ms: 0, limit: 'holds' });
  const almost = req({ networkHeldMs: 0, networkHolds: networkMaxHolds - 1 });
  assert.ok(networkHoldAllowance(almost, { ...STREAM, now: T0 + 5_000 }).ms > 0);
});

test('the queue window bounds the SUM of holds too, and is charged held time exactly once', () => {
  const r = req({ networkHeldMs: 20_000, networkHolds: 2 });
  assert.deepEqual(networkHoldAllowance(r, { ...STREAM, queueWindowMs: 50_000, now: T0 + 60_000 }), { ms: 30_000, limit: 'queue window' });
});

test('streaming lifetime: the 25 min stream ceiling minus a 30 s reserve, measured from arrival', () => {
  assert.equal(networkLifetimeRemainingMs(req(), T0 + 1_000_000), 1_500_000 - 30_000 - 1_000_000);
  const r = req({ networkHeldMs: 10_000, networkHolds: 1 });
  assert.deepEqual(networkHoldAllowance(r, { ...STREAM, now: T0 + 1_430_000 }), { ms: 40_000, limit: 'request lifetime' });
});

test('streaming lifetime spent: no hold, however much soak budget remains (the honest error must still reach the client)', () => {
  const r = req({ networkHeldMs: 10_000, networkHolds: 1 });
  assert.ok(networkHoldAllowance(r, { ...STREAM, now: T0 + 1_480_000 }).ms <= 0);
  assert.ok(networkHoldAllowance(r, { ...STREAM, now: T0 + 1_600_000 }).ms <= 0, 'past the ceiling it stays refused');
});

test('non-streaming lifetime follows the client\'s OWN deadline when it gave one', () => {
  const r = req({ stream: false, deadlineAt: T0 + 60_000 });
  const left = networkLifetimeRemainingMs(r, T0 + 10_000);
  assert.ok(left < 50_000 && left > 30_000, `a reserve is taken inside the client's 60 s (${left} ms left)`);
  assert.ok(networkLifetimeRemainingMs(r, T0 + 60_000) < 0, 'at the deadline there is nothing left');
});

test('non-streaming with no client deadline: bounded by the 290 s hop cap less the reserve', () => {
  assert.equal(networkLifetimeRemainingMs(req({ stream: false }), T0 + 100_000), 290_000 - 30_000 - 100_000);
});
