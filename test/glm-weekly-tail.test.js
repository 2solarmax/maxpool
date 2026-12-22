// GLM SPENDS ITS WHOLE WEEK (owner 2026-12-23). From 95% of its weekly quota an account is
// last resort: a link stops offering it and the picker leaves it for Claude or Codex. A GLM
// account then sat idle until its reset, when the rest was lost. With a weekly reading it now
// stays a reserve account up to 100%.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { editTable } from '../src/move-table.js';
import { pool, glm, claude, zaiReq, ri, turn, busy, byName } from './affinity-fixture.js';

const DAY = 86400_000;
const week = (m, name, used, resetIn = 3 * DAY) => Object.assign(byName(m, name).quota,
  { providerSes: 0.1, providerWk: used, providerWkReset: Date.now() + resetIn, lastProbeOkAt: Date.now() });
const tier = (m, name) => m._weeklyRawState(byName(m, name));
const full = (m, n) => busy(m, n, m.pinDepthLimit(byName(m, n)));

test('a GLM account between 95% and 100% of its week is reserve; at 100% it is exhausted', () => {
  const { m } = pool([glm('g1')]);
  for (const [used, want] of [[0.94, 'reserve'], [0.95, 'reserve'], [0.999, 'reserve'], [1, 'exhausted']]) {
    week(m, 'g1', used);
    assert.equal(tier(m, 'g1'), want, `at ${used}`);
  }
});

test('control: Kimi, Claude and a GLM plan with no weekly window keep last resort', () => {
  const { m } = pool([{ name: 'k1', type: 'provider', provider: 'kimi', apiKey: 'k' }, claude('a1'), glm('g1')]);
  week(m, 'k1', 0.97);
  Object.assign(byName(m, 'a1').quota, { unified5h: 0.1, unified7d: 0.97, unified7dReset: Date.now() + 3 * DAY });
  Object.assign(byName(m, 'g1').quota, { providerSes: 0.97, providerWk: null, weeklyAbsent: true });
  assert.deepEqual(['k1', 'a1', 'g1'].map(n => tier(m, n)), ['critical', 'critical', 'critical']);
});

test('control: a usage cap still stops it', () => {
  const { m } = pool([glm('g1')]);
  week(m, 'g1', 0.97);
  Object.assign(byName(m, 'g1'), { capUtilization: 0.9, capMode: 'fixed' });
  assert.equal(tier(m, 'g1'), 'capped');
});

test('near its reset it stays reserve, never costs more than a reserve account, and ends up first', () => {
  const { m } = pool([glm('late'), glm('kept')]);
  week(m, 'kept', 0.9);
  const cost = (n) => m._reserveCost(byName(m, n));
  for (const min of [119, 90, 60, 20]) {
    week(m, 'late', 0.97, min * 60_000);
    assert.equal(tier(m, 'late'), 'reserve', `${min} min`);
    assert.ok(cost('late') <= cost('kept'), `${min} min`);
  }
  assert.ok(cost('late') < 0, 'dying quota is cheaper than an idle healthy account');
  assert.equal(turn(m, zaiReq('p', 'one')).name, 'late');
  week(m, 'kept', 0.9, 20 * 60_000);
  assert.equal(cost('kept'), m.scheduler.reserveFloorCost, 'below 95% the reset changes nothing');
});

test('a healthier GLM account goes first; with that one full, the 97% one serves', () => {
  const { m } = pool([glm('g1'), glm('g2')]);
  week(m, 'g1', 0.97); week(m, 'g2', 0.3);
  assert.equal(turn(m, zaiReq('p', 'one')).name, 'g2');
  full(m, 'g2');
  assert.equal(turn(m, zaiReq('p', 'two')).name, 'g1');
});

test('cloud: a refused pick is served on an idle sibling at 97% of its week', () => {
  const { m } = pool([glm('g1'), glm('g2')]);
  week(m, 'g1', 0.3); week(m, 'g2', 0.97);
  full(m, 'g1');
  const r = zaiReq('p', 'warm', { pinAccount: 'g1', pinHop: '1', pinEligible: new Set(['g1', 'g2']), pinWarm: true });
  assert.equal(turn(m, r).name, 'g2');
});

test('GLM to Claude "when out": a GLM chat stays on a 97% account to the end of its week', () => {
  for (const mode of ['balance', 'sticky']) {
    const next = (used, resetIn) => {
      const { m } = pool([glm('g1'), claude('a1')], { mode });
      week(m, 'g1', 0.3);
      assert.equal(turn(m, zaiReq('p', 'x')).name, 'g1', 'fixture: the chat starts on GLM');
      m.scheduler.moveTable = editTable(m.scheduler, 'zai', 'claude', 'when-out');
      m.conversationLastAccount.clear();   // no cache hold: the table alone decides
      week(m, 'g1', used, resetIn);
      return turn(m, ri('p', 'x')).name;
    };
    for (const resetIn of [3 * DAY, 119 * 60_000, 20 * 60_000]) assert.equal(next(0.97, resetIn), 'g1', `${mode}, reset in ${resetIn / 60_000} min`);
    assert.equal(next(1, 3 * DAY), 'a1', `${mode}: a used-up week moves on`);
  }
});

test('Mac: a cloud GLM row at 97% is offered; a used-up row and a 97% Kimi row are not', () => {
  const now = Date.now();
  const row = (name, provider, used) => ({ name, type: 'provider', provider, enabled: true, status: 'active',
    quota: { providerSes: 0.1, providerWk: used, providerWkReset: now + 3 * DAY, lastProbeOkAt: now } });
  const offered = (provider) => {
    const am = new AccountManager([], 0.9, { routingMode: 'balance' });
    am.perPerson.setSources({ getConfig: () => ({ enabled: true }) });
    am.syncRemoteMirrors({ name: 'team', url: 'http://127.0.0.1:9', key: 'k', lastOkAt: now, lastError: null,
      status: { accounts: [row('pick', provider, 0.2), row('late', provider, 0.97), row('out', provider, 1)] } });
    const pick = am.accounts.find(a => a.remote?.remoteName === 'pick');
    return am.linkEligibleNames(pick, { profile: 'all', path: '/v1/messages' }, new Set(), now);
  };
  assert.deepEqual(offered('zai'), ['pick', 'late']);
  assert.ok(!(offered('kimi') || []).includes('late'));
});
