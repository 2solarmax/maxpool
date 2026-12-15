// PER-PERSON ROUTING — exclusive accounts (owner 2026-12-10, SC 7). accounts[].exclusive
// with accounts[].assignedTo: the account never serves anyone but its person, even when
// that leaves a request to queue or fail. The assigned person is never restricted. A
// refused request gets today's text (no new wording).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { __serverTest } from '../src/server.js';
import { pool, claude, glm, ri, zaiReq, turn, busy, byName } from './affinity-fixture.js';

const EXCL = { a1: { assignedTo: 'p', exclusive: true } };

test('an exclusive account never serves another person, even when it is the only one free', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: EXCL });
  busy(m, 'a2', 30);
  for (let i = 0; i < 5; i++) assert.equal(turn(m, ri('q', `e${i}`)).name, 'a2', 'Q is served elsewhere');
  byName(m, 'a2').enabled = false;
  assert.equal(turn(m, ri('q', 'nowhere')).name, null, 'Q has nowhere else: no account, not a1');
  assert.equal(m.hasAvailableRoute(ri('q', 'nowhere')), false, 'Q queues or fails, as when every account is at its limit');
  assert.equal(turn(m, ri('legacy-key', 'lk')).name, null, 'unattributed callers are other people too');
  assert.equal(turn(m, ri(null, 'keyless')).name, null, 'a keyless caller too');
  assert.equal(turn(m, ri('p', 'mine')).name, 'a1', 'the assigned person is never restricted');
});

test('the assigned person can use other accounts too; exclusive only limits everyone else', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: EXCL });
  busy(m, 'a1', 6);
  assert.equal(turn(m, ri('p', 'over')).name, 'a2');
});

test('a refused request gets today\'s at-limit text, no new wording', () => {
  const { m } = pool([claude('a1')], { settings: EXCL });
  const r = ri('q', 'x');
  assert.equal(turn(m, r).name, null);
  const text = __serverTest.unavailableMessage(m, r, 30, true);
  // The existing "All Claude at limit" sentence (server.js unavailableMessage), unchanged.
  assert.equal(text, 'No account can take this request right now — all 1 Claude account are momentarily at their limit. Retry in ~30s.');
  assert.doesNotMatch(text, /exclusive|assigned|person/i);
});

test('exclusive applies per family and is off with the switch', () => {
  const { m, cfg } = pool([glm('g1'), glm('g2')], { settings: { g1: { assignedTo: 'p', exclusive: true } } });
  byName(m, 'g2').enabled = false;
  assert.equal(turn(m, zaiReq('q', 'g')).name, null, 'GLM exclusive');
  cfg.routing.perPerson.families = ['anthropic'];
  assert.equal(turn(m, zaiReq('q', 'g2')).name, 'g1', 'family out of scope: today');
  cfg.routing.perPerson.families = ['anthropic', 'zai'];
  cfg.routing.perPerson.enabled = false;
  assert.equal(turn(m, zaiReq('q', 'g3')).name, 'g1', 'switch off: today');
});

// OWNER RULING (2026-12-10): exclusive means only the named person. The whole caller matrix,
// switch ON (family in scope), switch OFF, and family out of scope.
const CALLERS = [
  ['p', 'the matching authenticated owner', true],
  ['q', 'another named person', false],
  [null, 'a keyless caller', false],
  ['legacy-key', 'the legacy key', false],
  ['local-codex', 'the native Codex route', false],
  ['stranger', 'a label not in proxy.clients', false],
  ['P', 'a label differing from the owner only in case', false],
];

for (const [caller, who, served] of CALLERS) {
  test(`exclusive row, switch on: ${who} is ${served ? 'served' : 'kept off'}`, () => {
    const { m } = pool([claude('a1')], { settings: EXCL });
    assert.equal(turn(m, ri(caller, `x-${who}`)).name, served ? 'a1' : null);
    assert.equal(m.perPerson.excludes(byName(m, 'a1'), { caller }), !served);
  });
}

test('exclusive row: a non-exclusive row keeps today\'s routing for unattributed callers', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: EXCL });
  for (const [caller] of CALLERS) {
    if (caller === 'p') continue;
    assert.equal(turn(m, ri(caller, `n-${caller}`)).name, 'a2', `${caller} uses the shared row`);
  }
});

test('exclusive row: the owner\'s label must also be an authenticated person', () => {
  const { m, cfg } = pool([claude('a1')], { settings: EXCL });
  cfg.people.delete('p');
  assert.equal(turn(m, ri('p', 'gone')).name, null, 'a removed client is no longer the owner');
});

test('exclusive row with the switch off or its family out of scope: every caller, as today', () => {
  for (const flip of [cfg => { cfg.routing.perPerson.enabled = false; }, cfg => { cfg.routing.perPerson.families = ['zai']; }]) {
    const { m, cfg } = pool([claude('a1')], { settings: EXCL });
    flip(cfg);
    for (const [caller, who] of CALLERS) assert.equal(turn(m, ri(caller, `off-${who}`)).name, 'a1', who);
  }
});

test('a hand-set assignedTo overrides what was learned, and shows in status', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: { a2: { assignedTo: 'q' } } });
  m.perPerson.assignments.set('a2', { person: 'p', since: Date.now(), lastUse: Date.now() });
  assert.equal(m.perPerson.ownerOf('a2'), 'q');
  const st = m.getStatus().accounts.find(a => a.name === 'a2').perPerson;
  assert.equal(st.assignedTo, 'q');
  assert.equal(st.setByHand, true);
  assert.equal(st.exclusive, false);
});
