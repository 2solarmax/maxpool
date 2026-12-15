// PER-PERSON ROUTING — the three families (owner 2026-12-10): Claude, ChatGPT/Codex and
// GLM, each routed per person within its own family. A Codex thread never moves (its
// account owns the thread; a continuation elsewhere is refused). Callers that are not a
// person (`legacy-key`, `local-codex`, keyless, a name not in proxy.clients) keep today's
// routing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pool, claude, glm, codex, ri, zaiReq, codexReq, turn, hold, busy } from './affinity-fixture.js';

const FAMILIES = [
  ['Claude', claude, ri, 'anthropic'],
  ['GLM', glm, zaiReq, 'zai'],
  ['ChatGPT relayed /v1/', codex, codexReq, 'codex'],
];

for (const [label, make, req, family] of FAMILIES) {
  test(`${label}: own, then unassigned, then another person's; room cut-off`, () => {
    const { m } = pool([make('x1'), make('x2'), make('x3')]);
    hold(m, 'x1', 'p'); hold(m, 'x3', 'q');
    m.perPerson.targets[family] = { p: 2, q: 1 };
    busy(m, 'x1', 2);
    assert.equal(turn(m, req('p', 'a')).name, 'x1');
    busy(m, 'x1', 6);
    const t2 = turn(m, req('p', 'b'));
    assert.equal(t2.name, 'x2');
    assert.equal(t2.kind, 'claimed');
    assert.equal(t2.info.family, family);
    busy(m, 'x2', 6);
    assert.equal(turn(m, req('p', 'c')).kind, 'borrowed');
  });
}

for (const [label, make, req] of FAMILIES.slice(0, 2)) {
  test(`${label}: a borrowed chat returns home once`, () => {
    const { m } = pool([make('x1'), make('x2')]);
    hold(m, 'x1', 'p'); hold(m, 'x2', 'q');
    busy(m, 'x1', 6);
    assert.equal(turn(m, req('p', 'r')).name, 'x2');
    busy(m, 'x1', 0);
    const back = turn(m, req('p', 'r'));
    assert.equal(back.name, 'x1');
    assert.equal(back.kind, 'return-home');
  });
}

test('a Codex thread never moves, even when its person\'s own account gets room', () => {
  const { m } = pool([codex('c1'), codex('c2')]);
  hold(m, 'c1', 'p'); hold(m, 'c2', 'q');
  busy(m, 'c1', 6);
  const t1 = turn(m, codexReq('p', 'thread'));
  assert.equal(t1.name, 'c2');
  busy(m, 'c1', 0);
  for (let i = 0; i < 3; i++) {
    const t = turn(m, codexReq('p', 'thread'));
    assert.equal(t.name, 'c2', 'the thread stays on the account that owns it');
    assert.notEqual(t.kind, 'return-home');
  }
});

test('a native Codex route is outside the per-person step', () => {
  const { m } = pool([codex('c1')]);
  assert.equal(m._perPersonSelectContext(codexReq('p', 't', { nativeCodexOwner: 'c1' })), null);
  assert.equal(m._perPersonSelectContext(codexReq('p', 't', { nativeCodexClient: true })), null);
  assert.ok(m._perPersonSelectContext(codexReq('p', 't')));
});

test('unattributed and unknown callers keep today\'s routing with the switch on', () => {
  const picks = (caller, enabled) => {
    const { m } = pool([claude('a1'), claude('a2'), claude('a3')], { perPerson: { enabled } });
    hold(m, 'a3', 'p'); busy(m, 'a1', 1); busy(m, 'a2', 2); busy(m, 'a3', 3);
    const out = [];
    for (const conv of ['k1', 'k2', 'k1']) { const t = turn(m, ri(caller, conv)); out.push([t.name, t.kind]); }
    return out;
  };
  for (const caller of ['legacy-key', 'local-codex', null, 'not-a-client']) {
    const on = picks(caller, true);
    assert.deepEqual(on, picks(caller, false), String(caller));
    assert.ok(on.every(([, kind]) => kind === null), `${caller}: no per-person placement`);
  }
});

test('an out-of-family account (Kimi) is never per-person routed', () => {
  const kimi = { name: 'k1', type: 'provider', provider: 'kimi', apiKey: 'k' };
  const { m } = pool([kimi]);
  const t = turn(m, ri('p', 'k', { onlyProvider: 'kimi' }));
  assert.equal(t.name, 'k1');
  assert.equal(t.kind, null);
  assert.equal(m.getStatus().accounts[0].perPerson, null);
});
