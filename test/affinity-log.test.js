// PER-PERSON ROUTING — observability (owner 2026-12-10, SC 1 and SC 4). One line per served
// request with the person's pool label and the account, switch on or off, for all three
// families; never prompt text or a session id. Status carries each account's assignment
// and distinct people per 10 min / 5 h / 7 d, plus borrowed turns, return-home moves and
// legacy pins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pool, claude, glm, codex, ri, zaiReq, codexReq, turn, hold, busy } from './affinity-fixture.js';

const servedLines = logs => logs.filter(l => l.startsWith('[Maxpool] served '));

for (const enabled of [true, false]) {
  test(`one served line per request with person and account, switch ${enabled ? 'on' : 'off'}`, () => {
    const { m } = pool([claude('a1'), glm('g1'), codex('c1')], { perPerson: { enabled } });
    const reqs = [ri('p', 'secret-conv', { body: 'PROMPT TEXT' }), zaiReq('q', 'z'), codexReq('p', 'c')];
    const expected = ['account=a1 family=anthropic', 'account=g1 family=zai', 'account=c1 family=codex'];
    for (const [i, r] of reqs.entries()) {
      const lines = servedLines(turn(m, r).logs);
      assert.equal(lines.length, 1, `exactly one line (${expected[i]})`);
      assert.match(lines[0], new RegExp(`^\\[Maxpool\\] served person=${r.caller} ${expected[i]} placement=\\S+`));
      assert.doesNotMatch(lines[0], /PROMPT|secret-conv|s-p|s-q/, 'no prompt text, no session id');
      if (!enabled) assert.match(lines[0], /placement=off$/);
    }
  });
}

test('no line for a keyless caller; an unattributed one is labelled as such', () => {
  const { m } = pool([claude('a1')]);
  assert.equal(servedLines(turn(m, ri(null, 'x')).logs).length, 0);
  const [line] = servedLines(turn(m, ri('legacy-key', 'y')).logs);
  assert.match(line, /person=legacy-key account=a1 .*placement=unattributed/);
});

test('a control character in a pool label cannot forge a log line', () => {
  const { m, cfg } = pool([claude('a1')]);
  cfg.people.add('evil\n[Maxpool] fake');
  const [line] = servedLines(turn(m, ri('evil\n[Maxpool] fake', 'x')).logs);
  assert.doesNotMatch(line, /\n/);
});

test('status: distinct people per account over 10 min, 5 h and 7 d; borrowed turns counted', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  const now = Date.now();
  // P on a1 now; Q borrowed a1 3 h ago; R borrowed a1 3 days ago.
  m.perPerson.noteServed({ caller: 'q', account: m.accounts[0], info: { account: 'a1', kind: 'borrowed', category: 'direct' }, now: now - 3 * 3600_000 });
  m.perPerson.noteServed({ caller: 'r', account: m.accounts[0], info: { account: 'a1', kind: 'borrowed', category: 'direct' }, now: now - 3 * 86400_000 });
  turn(m, ri('p', 'mine'));
  busy(m, 'a2', 6);
  const b = turn(m, ri('q', 'over'));
  assert.equal(b.name, 'a1');
  const st = m.getStatus();
  const a1 = st.accounts.find(a => a.name === 'a1').perPerson;
  assert.deepEqual(a1.people, { m10: 2, h5: 2, d7: 3 });
  assert.equal(a1.assignedTo, 'p');
  assert.deepEqual(a1.usedBy, [{ person: 'p', borrowed: false }, { person: 'q', borrowed: true }]);
  const a2 = st.accounts.find(a => a.name === 'a2').perPerson;
  assert.deepEqual(a2.people, { m10: 0, h5: 0, d7: 0 });
  assert.equal(st.perPerson.last7d.borrowed, 3, 'three borrowed turns, counted apart from own turns');
  assert.equal(st.perPerson.last7d.served, 4);
  assert.equal(st.perPerson.enabled, true);
});

test('a mirror row shows what its cloud reported, and nothing from an older cloud', () => {
  const { m } = pool([]);
  const status = { accounts: [
    { name: 'a1', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: {}, perPerson: { assignedTo: 'p', exclusive: true, usedBy: [{ person: 'q', borrowed: true }, { bad: 1 }] } },
    { name: 'a2', type: 'oauth', accountUuid: 'U2', enabled: true, status: 'active', quota: {} },
  ] };
  const link = { name: 'team', url: 'http://127.0.0.1:9', key: 'k', status, lastOkAt: Date.now(), lastError: null };
  m.syncRemoteMirrors(link);
  const rows = m.accounts.filter(a => a.remote);
  assert.equal(rows.length, 2);
  const r1 = rows.find(a => a.remote.remoteName === 'a1');
  assert.deepEqual(r1.remoteAssignment, { assignedTo: 'p', exclusive: true, usedBy: [{ person: 'q', borrowed: true }] });
  assert.equal(rows.find(a => a.remote.remoteName === 'a2').remoteAssignment, null);
});
