// PER-PERSON ROUTING — where a NEW chat goes (owner 2026-12-10, SC 2 and SC 3): the person's
// own account with room, else an unassigned account (claimed for them), else another
// person's account — at once, no added wait. Hard limits come first; the per-person step
// only re-orders candidates the selection loop already accepted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { pool, claude, ri, turn, hold, busy, byName } from './affinity-fixture.js';

test('own over unassigned over another person\'s; an unassigned account is claimed', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a1', 'p'); hold(m, 'a3', 'q');
  m.perPerson.targets.anthropic = { p: 2, q: 1 };
  busy(m, 'a1', 2);   // own, with room, busier than the others
  const t1 = turn(m, ri('p', 'n1'));
  assert.equal(t1.name, 'a1');
  assert.equal(t1.kind, 'own');
  busy(m, 'a1', 6);   // own account full
  const t2 = turn(m, ri('p', 'n2'));
  assert.equal(t2.name, 'a2');
  assert.equal(t2.kind, 'claimed');
  assert.equal(m.perPerson.ownerOf('a2'), 'p', 'the unassigned account became P\'s');
  busy(m, 'a2', 6);
  const t3 = turn(m, ri('p', 'n3'));
  assert.equal(t3.name, 'a3', 'both own accounts full: another person\'s');
  assert.equal(t3.kind, 'borrowed');
  assert.equal(m.perPerson.ownerOf('a3'), 'q', 'borrowing never changes the owner');
});

test('a claim stops at the person\'s share: past it, an unassigned account is used, not taken', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p');
  m.perPerson.targets.anthropic = { p: 1 };
  busy(m, 'a1', 6);
  const t = turn(m, ri('p', 'x'));
  assert.equal(t.name, 'a2');
  assert.equal(t.kind, 'unassigned');
  assert.equal(m.perPerson.ownerOf('a2'), null);
});

test('room thresholds: 5 in flight is room, 6 and 7 are not; config moves the cut-off', () => {
  for (const [n, expected] of [[5, 'a1'], [6, 'a2'], [7, 'a2']]) {
    const { m } = pool([claude('a1'), claude('a2')]);
    hold(m, 'a1', 'p'); busy(m, 'a1', n);
    assert.equal(turn(m, ri('p', 'x')).name, expected, `${n} in flight`);
  }
  const { m, cfg } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p'); busy(m, 'a1', 3);
  assert.equal(turn(m, ri('p', 'x1')).name, 'a1');
  cfg.routing.perPerson.room = { inFlight: 3, reserveInFlight: 2 };
  assert.equal(turn(m, ri('p', 'x2')).name, 'a2', 'the new limit applies to the next pick');
});

test('a reserve-tier own account has room only below 4', () => {
  const reserve = (m) => { const a = byName(m, 'a1'); a.quota.unified7d = 0.9; a.quota.unified7dReset = Date.now() + 3 * 86400_000; };
  for (const [n, room] of [[3, true], [4, false]]) {
    const { m } = pool([claude('a1'), claude('a2')]);
    hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); reserve(m); busy(m, 'a1', n);
    assert.equal(m._weeklyRawState(byName(m, 'a1')), 'reserve');
    assert.equal(m._perPersonRoom(byName(m, 'a1'), null, m.perPerson.config()), room, `${n} in flight on a reserve account`);
  }
});

test('weekly and 5-hour tie-break: an own account in a worse state yields to an unassigned one', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p');
  const a1 = byName(m, 'a1');
  a1.quota.unified7d = 0.9; a1.quota.unified7dReset = Date.now() + 3 * 86400_000;
  assert.equal(turn(m, ri('p', 'w1')).name, 'a2', 'worse weekly state');
  const { m: m2 } = pool([claude('a1'), claude('a2')]);
  hold(m2, 'a1', 'p');
  const b1 = byName(m2, 'a1');
  b1.quota.unified5h = 0.9; b1.quota.unified5hReset = Date.now() + 3600_000;
  assert.equal(turn(m2, ri('p', 'w2')).name, 'a2', 'worse 5-hour state');
  const { m: m3 } = pool([claude('a1'), claude('a2')]);
  hold(m3, 'a1', 'p'); busy(m3, 'a1', 1);
  assert.equal(turn(m3, ri('p', 'w3')).name, 'a1', 'equal state: the own account wins');
});

test('no added wait: with only another person\'s account free, it is taken at once', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  byName(m, 'a1').cooldownUntil = Date.now() + 60_000;
  const t0 = performance.now();
  const t = turn(m, ri('p', 'nw'));
  const ms = performance.now() - t0;
  assert.equal(t.name, 'a2');
  assert.ok(t.lease, 'a lease, not a queue entry');
  assert.ok(ms < 250, `placed in ${ms.toFixed(1)} ms`);
  assert.equal(m.queueState?.waiting?.length || 0, 0);
});

test('hard limits first: a cooled or walled own account is skipped; an explicit pin is honoured', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a1', 'p'); hold(m, 'a3', 'q');
  byName(m, 'a1').cooldownUntil = Date.now() + 60_000;
  assert.notEqual(turn(m, ri('p', 'h1')).name, 'a1', 'cooldown');
  byName(m, 'a1').cooldownUntil = 0;
  const a1 = byName(m, 'a1'); a1.quota.unified5h = 1; a1.quota.unified5hReset = Date.now() + 3600_000;
  assert.notEqual(turn(m, ri('p', 'h2')).name, 'a1', '5-hour wall');
  // A client's own explicit pin (hop 0) onto another person's account: served there, as today.
  const pinned = turn(m, ri('p', 'h3', { pinAccount: 'a3', pinHop: '0' }));
  assert.equal(pinned.name, 'a3');
  assert.equal(pinned.info.category, 'explicit-pin');
  assert.equal(m.getStatus().perPerson.last7d.explicitPinBorrowed, 1, 'counted in its own category');
});
