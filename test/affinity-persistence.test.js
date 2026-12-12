// PER-PERSON ROUTING — restarts and pool changes (owner 2026-12-10, SC 6). Assignments and
// last use survive a restart (state file) and a takeover (the old worker's final state);
// a removed account's assignment is dropped; a new person claims an unassigned account;
// an owner who has not used an account for the retention window loses it. None of this
// needs a manual step, and no live chat is moved by it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, saveState } from '../src/config.js';
import { pool, claude, ri, turn, hold, busy } from './affinity-fixture.js';

test('restart keeps holds: state file round-trip, then a takeover restore', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-pp-'));
  const prev = process.env.MAXPOOL_CONFIG;
  process.env.MAXPOOL_CONFIG = join(dir, 'maxpool.json');
  try {
    const { m } = pool([claude('a1'), claude('a2')]);
    assert.equal(turn(m, ri('p', 'c1')).kind, 'claimed');
    assert.equal(turn(m, ri('q', 'c2')).kind, 'claimed');
    const before = [...m.perPerson.assignments.entries()];
    await saveState({ perPerson: m.exportPerPersonState() });
    const raw = await readFile(join(dir, 'maxpool.state.json'), 'utf8');
    assert.doesNotMatch(raw, /s-p|s-q/, 'no session ids in the saved state');
    const { m: booted } = pool([claude('a1'), claude('a2')]);
    assert.equal(booted.restorePerPersonState((await loadState()).perPerson), true);
    assert.deepEqual([...booted.perPerson.assignments.entries()], before);
    assert.equal(turn(booted, ri('p', 'c3')).kind, 'own', 'P is placed on the account it held before the restart');
    // Takeover: the old worker claimed one more account after the new one booted.
    const { m: old } = pool([claude('a1'), claude('a2'), claude('a3')]);
    old.restorePerPersonState(booted.exportPerPersonState());
    hold(old, 'a3', 'r');
    const { m: next } = pool([claude('a1'), claude('a2'), claude('a3')]);
    next.restorePerPersonState(old.exportPerPersonState());
    assert.equal(next.perPerson.ownerOf('a3'), 'r');
  } finally {
    if (prev === undefined) delete process.env.MAXPOOL_CONFIG; else process.env.MAXPOOL_CONFIG = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable saved state means relearn, never a crash', () => {
  const { m } = pool([claude('a1')]);
  for (const bad of [null, 'x', 42, { v: 99 }, { v: 1, assignments: 'no' }, { v: 1, assignments: [['a1', { person: 7 }]] }]) {
    assert.doesNotThrow(() => m.restorePerPersonState(bad));
  }
  assert.equal(m.perPerson.ownerOf('a1'), null);
  assert.equal(turn(m, ri('p', 'x')).kind, 'claimed', 'relearned from traffic');
});

test('a removed account: its assignment is dropped and the person claims another', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p');
  const idx = m.accounts.findIndex(a => a.name === 'a1');
  assert.ok(m.removeAccount(idx));
  m.perPerson.lastSweepAt = 0;
  const t = turn(m, ri('p', 'x'));
  assert.equal(m.perPerson.assignments.has('a1'), false);
  assert.equal(t.name, 'a2');
  assert.equal(t.kind, 'claimed');
});

test('a new person claims an unassigned account; nothing is taken from existing owners', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2'), claude('a3')], { people: ['p', 'q'] });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  cfg.people.add('newcomer');
  const t = turn(m, ri('newcomer', 'x'));
  assert.equal(t.name, 'a3');
  assert.equal(t.kind, 'claimed');
  assert.equal(m.perPerson.ownerOf('a1'), 'p');
  assert.equal(m.perPerson.ownerOf('a2'), 'q');
});

test('a lapsed owner: the account becomes unassigned; a live chat on it is untouched', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  const now = Date.now();
  hold(m, 'a1', 'p', { lastUse: now - 8 * 86400_000 });
  hold(m, 'a2', 'p');
  m.perPerson.targets.anthropic = { p: 2, q: 1 };
  m.perPerson.lastSweepAt = now;                             // the sweep has not run yet
  busy(m, 'a2', 6);
  const live = turn(m, ri('q', 'live'), { keep: true });   // Q is borrowing a1 (still P's)
  assert.equal(live.name, 'a1');
  assert.equal(live.kind, 'borrowed');
  m.perPerson.lastSweepAt = 0;
  m.perPerson.maintain(now, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), null, 'lapsed: unassigned');
  assert.equal(live.lease.account.name, live.name, 'the request in flight keeps its account');
  m.releaseAccount(live.lease, { status: 200, success: true });
  const next = turn(m, ri('q', 'next'));
  assert.equal(next.name, 'a1');
  assert.equal(next.kind, 'claimed', 'Q may now take it');
});
