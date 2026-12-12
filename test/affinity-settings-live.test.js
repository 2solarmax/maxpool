// PER-PERSON ROUTING — every setting is read live (owner 2026-12-10, SC 9): retention,
// re-size cadence, room thresholds, return home and the per-family scope. The next pick
// uses the new value; nothing needs a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pool, claude, glm, ri, zaiReq, turn, hold, busy } from './affinity-fixture.js';

test('retentionDays: an assignment older than the new window lapses at the next sweep', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2')]);
  const now = Date.now();
  hold(m, 'a1', 'p', { lastUse: now - 3 * 86400_000 });
  m.perPerson.maintain(now, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), 'p', 'within 7 days');
  cfg.routing.perPerson.retentionDays = 2;
  m.perPerson.lastSweepAt = 0;
  m.perPerson.maintain(now, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), null, 'past the new 2-day window');
});

test('resizeHours: the next re-size waits for the configured cadence', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2')]);
  const now = Date.now();
  m.perPerson.lastResizeAt = now - 2 * 3600_000;
  let ran = 0;
  const orig = m.perPerson.resize.bind(m.perPerson);
  m.perPerson.resize = (...a) => { ran++; return orig(...a); };
  m.perPerson.lastSweepAt = 0; m.perPerson.maintain(now, m.perPerson.config());
  assert.equal(ran, 0, '2 h after the last one, with a 24 h cadence');
  cfg.routing.perPerson.resizeHours = 1;
  m.perPerson.lastSweepAt = 0; m.perPerson.maintain(now, m.perPerson.config());
  assert.equal(ran, 1, 'cadence 1 h: due now');
});

test('room thresholds, return home and families apply to the next pick', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2'), glm('g1'), glm('g2')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); hold(m, 'g1', 'p');
  busy(m, 'a1', 4);
  assert.equal(turn(m, ri('p', 'r1')).name, 'a1');
  cfg.routing.perPerson.room = { inFlight: 4 };
  assert.equal(turn(m, ri('p', 'r2')).name, 'a2', 'inFlight 4: a1 at 4 has no room');
  busy(m, 'a1', 0);
  cfg.routing.perPerson.returnHome = false;
  assert.equal(turn(m, ri('p', 'r2')).name, 'a2', 'return home off: the borrowed chat stays');
  cfg.routing.perPerson.returnHome = true;
  assert.equal(turn(m, ri('p', 'r2')).name, 'a1', 'return home on: next turn goes home');
  busy(m, 'g1', 1);
  assert.equal(turn(m, zaiReq('p', 'z1')).name, 'g1', 'GLM in scope: own account');
  cfg.routing.perPerson.families = ['anthropic', 'codex'];
  assert.equal(turn(m, zaiReq('p', 'z2')).name, 'g2', 'GLM out of scope: today\'s pick (the idle one)');
});
