// PER-PERSON ROUTING — borrowed chats (owner 2026-12-10, SC 5). A chat that had to borrow
// stays on that ONE borrowed account and goes home once, at its next turn after the
// person's own account has room, even while the borrowed copy is warm (owner-approved
// cost: one cache re-write). It never moves more than once for this reason, and a chat is
// never moved away from its own account for preference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pool, claude, ri, turn, hold, busy, byName } from './affinity-fixture.js';

const setup = () => {
  const { m, cfg } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); hold(m, 'a3', 'q');
  return { m, cfg };
};

test('returns home at the next turn once home has room, even while warm; counted once', () => {
  const { m } = setup();
  busy(m, 'a1', 6);
  const t1 = turn(m, ri('p', 'b'));
  assert.equal(t1.kind, 'borrowed');
  assert.notEqual(t1.name, 'a1');
  busy(m, 'a1', 0);
  // The borrowed copy was served a moment ago: it is warm.
  assert.equal(m.conversationLastAccount.get('s-p:b'), t1.name);
  const t2 = turn(m, ri('p', 'b'));
  assert.equal(t2.name, 'a1');
  assert.equal(t2.kind, 'return-home');
  assert.ok(t2.logs.some(l => l.includes('why=per-person:return-home')), 'the move line names the reason');
  assert.equal(m.getStatus().perPerson.last7d.returnHome, 1);
});

test('a chat moves home only once: a second would-be move is refused', () => {
  const { m } = setup();
  busy(m, 'a1', 6);
  turn(m, ri('p', 'b'));
  busy(m, 'a1', 0);
  assert.equal(turn(m, ri('p', 'b')).kind, 'return-home');
  byName(m, 'a1').enabled = false;          // forced off home by a hard limit
  const away = turn(m, ri('p', 'b'));
  assert.notEqual(away.name, 'a1');
  byName(m, 'a1').enabled = true;
  const again = turn(m, ri('p', 'b'));
  assert.equal(again.name, away.name, 'no second return-home move');
  assert.equal(m.getStatus().perPerson.last7d.returnHome, 1);
});

test('a borrowed chat stays on its ONE borrowed account across turns', () => {
  const { m } = setup();
  busy(m, 'a1', 6);
  const t1 = turn(m, ri('p', 'b'));
  const other = t1.name === 'a2' ? 'a3' : 'a2';
  for (let i = 0; i < 3; i++) {
    busy(m, t1.name, 4); busy(m, other, 0);  // the other borrowed account looks better
    assert.equal(turn(m, ri('p', 'b')).name, t1.name, `turn ${i + 2}`);
  }
});

test('return-home off in config: the chat stays where it borrowed', () => {
  const { m, cfg } = setup();
  cfg.routing.perPerson.returnHome = false;
  busy(m, 'a1', 6);
  const t1 = turn(m, ri('p', 'b'));
  busy(m, 'a1', 0);
  assert.equal(turn(m, ri('p', 'b')).name, t1.name);
});

test('a chat on its own account is never moved for preference', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p');
  assert.equal(turn(m, ri('p', 'h')).name, 'a1');
  busy(m, 'a1', 4);                          // an idle unassigned account scores better now
  assert.equal(turn(m, ri('p', 'h')).name, 'a1');
});

test('a chat on an unassigned account is not pulled to the own account', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a2', 'p');
  m.perPerson.targets.anthropic = { p: 1 };
  busy(m, 'a2', 6);
  const t1 = turn(m, ri('p', 'u'));
  assert.equal(t1.name, 'a1');
  assert.equal(t1.kind, 'unassigned');
  busy(m, 'a2', 0);
  assert.equal(turn(m, ri('p', 'u')).name, 'a1');
});
