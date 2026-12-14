// PER-PERSON ROUTING — the daily re-size (owner 2026-12-10). At most once per resizeHours,
// each person's share of the family's last-7-day use sets how many accounts they may hold
// (at least one). A surge between re-sizes borrows instead of growing the hold. Hand-set
// assignments never move; a live chat is never moved by a re-size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pool, claude, ri, turn, hold, busy } from './affinity-fixture.js';

const DAY = 86400_000;
const use = (m, person, n, now = Date.now(), family = 'anthropic') => {
  const fams = m.perPerson.use.get(person) || {};
  const days = fams[family] ||= {};
  days[new Date(now).toISOString().slice(0, 10)] = n;
  m.perPerson.use.set(person, fams);
};
const resizeNow = (m, now = Date.now()) => { m.perPerson.lastResizeAt = 0; m.perPerson.lastSweepAt = 0; m.perPerson.maintain(now, m.perPerson.config()); };

test('zero use for 7 days: the extra holds are released; a live chat is not touched', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3'), claude('a4')]);
  const now = Date.now();
  hold(m, 'a1', 'p', { lastUse: now - 6 * DAY }); hold(m, 'a2', 'p', { lastUse: now - 5 * DAY });
  hold(m, 'a3', 'q', { lastUse: now - 1 * DAY });
  use(m, 'q', 40, now);
  const live = turn(m, ri('p', 'live'), { keep: true });
  resizeNow(m, now);
  assert.equal(m.perPerson.targets.anthropic.p, 1, 'at least one each');
  const pHeld = ['a1', 'a2'].filter(n => m.perPerson.ownerOf(n) === 'p');
  assert.equal(pHeld.length, 1, 'P keeps one');
  assert.ok(live.lease.account.name, 'the request in flight still holds its lease');
  m.releaseAccount(live.lease, { status: 200, success: true });
});

test('targets follow 7-day shares; a surge borrows, and the hold does not grow until the next re-size', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3'), claude('a4')], { resize: true });
  const now = Date.now();
  use(m, 'p', 30, now); use(m, 'q', 10, now);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  resizeNow(m, now);
  assert.deepEqual(m.perPerson.targets.anthropic, { p: 3, q: 1 });
  hold(m, 'a3', 'p'); hold(m, 'a4', 'p');
  // Q surges: its one account is full; the others are P's.
  busy(m, 'a2', 6);
  const t = turn(m, ri('q', 'surge'));
  assert.equal(t.kind, 'borrowed');
  assert.equal(m.perPerson.ownerOf(t.name), 'p', 'the hold did not grow');
  // Re-size happens at most once per cadence.
  let ran = 0;
  const orig = m.perPerson.resize.bind(m.perPerson);
  m.perPerson.resize = (...a) => { ran++; return orig(...a); };
  for (let i = 0; i < 5; i++) { m.perPerson.lastSweepAt = 0; m.perPerson.maintain(now + i * 3600_000, m.perPerson.config()); }
  assert.equal(ran, 0, 'no re-size within 24 h of the last');
  m.perPerson.lastSweepAt = 0; m.perPerson.maintain(now + 25 * 3600_000, m.perPerson.config());
  assert.equal(ran, 1);
});

test('at least one account each: 5 people, 4 accounts, no thrash', () => {
  const people = ['p', 'q', 'r', 's', 't'];
  const { m } = pool([claude('a1'), claude('a2'), claude('a3'), claude('a4')], { people });
  const now = Date.now();
  for (const [i, p] of people.entries()) use(m, p, 10 + i, now);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'p'); hold(m, 'a3', 'q'); hold(m, 'a4', 'r');
  resizeNow(m, now);
  const owners = () => ['a1', 'a2', 'a3', 'a4'].map(n => m.perPerson.ownerOf(n));
  const first = owners();
  assert.equal(first.filter(o => o === 'p').length, 1, 'P gave one back');
  assert.ok(first.every(o => o == null || people.includes(o)));
  // A claim of the freed account by someone without one; a second re-size keeps holds.
  const freed = ['a1', 'a2'].find(n => m.perPerson.ownerOf(n) == null);
  m.perPerson.targets.anthropic.s = 1;
  assert.equal(turn(m, ri('s', 'x')).name, freed);
  const second = owners();
  resizeNow(m, now + 25 * 3600_000);
  assert.deepEqual(owners(), second, 'every holder is at its target: nothing moves');
});

test('hand-set assignments are never released by a re-size', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: { a1: { assignedTo: 'p' }, a2: { assignedTo: 'p' } } });
  use(m, 'q', 50);
  resizeNow(m);
  assert.equal(m.perPerson.ownerOf('a1'), 'p');
  assert.equal(m.perPerson.ownerOf('a2'), 'p');
});
