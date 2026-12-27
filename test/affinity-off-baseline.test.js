// PER-PERSON ROUTING — the switch (owner 2026-12-10, SC 9). routing.perPerson.enabled:false
// must reproduce the account choices made without the feature. affinity-baseline.json was
// recorded from test/fixtures/affinity-scenarios.js on v1.24.136, before the feature existed,
// and again on 2026-12-26, when the account order changed the choices on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { TUI } from '../src/tui.js';
import { sanitizePerPersonConfig, PER_PERSON_DEFAULTS } from '../src/per-person-routing.js';
import { runAffinityScenarios } from './fixtures/affinity-scenarios.js';
import { pool, claude, ri, turn, hold, busy, byName } from './affinity-fixture.js';

const BASELINE = JSON.parse(readFileSync(new URL('./fixtures/affinity-baseline.json', import.meta.url), 'utf8')).scenarios;
const quiet = (fn) => { const o = console.log; const e = console.error; console.log = () => {}; console.error = () => {}; try { return fn(); } finally { console.log = o; console.error = e; } };
const wire = (cfgFn) => m => m.setPerPersonSource({ getConfig: cfgFn, getClientNames: () => new Set(['max', 'ahmed']) });

test('OFF equals the recorded picks, for named, unattributed and unknown callers', () => {
  const off = quiet(() => runAffinityScenarios(AccountManager, wire(() => ({ enabled: false }))));
  assert.equal(off.length, BASELINE.length);
  assert.ok(BASELINE.length >= 48, 'the scenario set covers 4 modes x 6 callers x idle/busy');
  for (let i = 0; i < off.length; i++) {
    assert.equal(off[i].scenario, BASELINE[i].scenario);
    assert.deepEqual(off[i].picks, BASELINE[i].picks, off[i].scenario);
  }
});

test('ON: unattributed and unknown callers still get the recorded picks; named people do not', () => {
  const on = quiet(() => runAffinityScenarios(AccountManager, wire(() => ({ enabled: true }))));
  let named = 0;
  for (let i = 0; i < on.length; i++) {
    const caller = on[i].scenario.split('|')[1];
    if (caller === 'max' || caller === 'ahmed') { if (JSON.stringify(on[i].picks) !== JSON.stringify(BASELINE[i].picks)) named++; continue; }
    assert.deepEqual(on[i].picks, BASELINE[i].picks, on[i].scenario);
  }
  assert.ok(named > 0, 'the switch is not inert: named people are routed per person when ON');
});

// Round-3 review: v1.24.136 never cleared a pin's refusal evidence between two selections of
// the same request. A plain pin refused as busy at the first selection, then found throttled
// at a later one, still reported busy (503 pinned_account_busy, retry-after 2). With the
// switch off that must hold; only a negotiated pin (its set re-derived each selection)
// starts each selection with no evidence.
test('OFF: a plain pin keeps the busy evidence of its first selection, as v1.24.136', () => {
  for (const enabled of [false, true]) {
    const { m } = pool([claude('a1'), claude('a2')], { perPerson: { enabled } });
    const r = ri('p', 'pin', { pinAccount: 'a1' });
    busy(m, 'a1', m._pinBusyLimit(byName(m, 'a1')));
    assert.equal(m.getActiveAccount(r), null, 'the pinned row is busy');
    assert.equal(r.pinRefusedBusy, true);
    assert.equal(r.pinRefusal, 'busy');
    byName(m, 'a1').inFlight = 0;
    m.markUpstreamThrottled(30);
    assert.equal(m.getActiveAccount(r), null, 'now this pool\'s egress is throttled');
    assert.equal(r.pinRefusedBusy, true, `switch ${enabled ? 'on' : 'off'}: a plain pin keeps its first refusal`);
    assert.equal(r.pinRefusal, 'throttled', 'the later cause is still recorded as it was');
  }
});

test('a negotiated pin starts each selection with no refusal evidence', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  const r = ri('p', 'neg', { pinAccount: 'a1', pinEligible: new Set(['a1']) });
  r.pinRefusedBusy = true;
  r.pinRefusal = 'busy';
  m.markUpstreamThrottled(30);
  assert.equal(m.getActiveAccount(r), null);
  assert.equal(r.pinRefusedBusy, false, 'cleared: the set is re-derived for this selection');
  assert.equal(r.pinRefusal, 'throttled');
});

test('the affinity key is never person-prefixed, ON or OFF', () => {
  for (const enabled of [true, false]) {
    const { m } = pool([claude('a1')], { perPerson: { enabled } });
    const r = ri('p', 'conv');
    assert.equal(m._affinityKey(r), 's-p:conv');
    turn(m, r);
    assert.ok(m.conversationLastAccount.has('s-p:conv'));
    assert.ok(![...m.conversationLastAccount.keys()].some(k => k.startsWith('p:')));
  }
});

test('OFF flipped at runtime: picks follow the live config, no restart', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a3', 'p');
  busy(m, 'a1', 0); busy(m, 'a2', 0); busy(m, 'a3', 2);
  const on1 = turn(m, ri('p', 'n1'));
  assert.equal(on1.name, 'a3', 'ON: own account with room');
  cfg.routing.perPerson.enabled = false;
  const off = turn(m, ri('p', 'n2'));
  assert.notEqual(off.name, 'a3', 'OFF: today\'s pick (the idle account), not the own one');
  assert.equal(off.kind, null, 'OFF: no per-person placement recorded');
  cfg.routing.perPerson.enabled = true;
  assert.equal(turn(m, ri('p', 'n3')).name, 'a3', 'ON again, same manager');
});

// How the switch reaches the disk and comes back (save, toggle, hand edit, removal, an
// overlapping sync) is exercised for real in test/affinity-config-sync.test.js.
test('the learned state is snapshotted; the TUI key writes the switch', () => {
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(index, /perPerson: accountManager\.exportPerPersonState\?\.\(\) \|\| null/);
  const tui = readFileSync(new URL('../src/tui.js', import.meta.url), 'utf8');
  assert.match(tui, /k === 'e' \|\| k === 'E'/);
  assert.match(tui, /Per-person routing off/);
  // Every TUI write of routing keeps the per-person settings.
  assert.equal((tui.match(/this\.config\.routing = \{ mode:/g) || []).length, 0);
});

test('the TUI toggle flips the saved switch and rolls back when the save fails', async () => {
  const proto = TUI.prototype;
  assert.equal(typeof proto._togglePerPerson, 'function');
  const cfg = { routing: { mode: 'automatic', preferredAccount: null } };
  const { m } = pool([claude('a1')]);
  m.setPerPersonSource({ getConfig: () => cfg.routing.perPerson });
  const logs = [];
  const self = { config: cfg, am: m, saveConfig: async () => {}, _addLog: l => logs.push(l) };
  await proto._togglePerPerson.call(self);
  assert.equal(cfg.routing.perPerson.enabled, false);
  assert.equal(cfg.routing.mode, 'automatic', 'the pin settings are kept');
  assert.deepEqual(logs, ['Per-person routing off']);
  await proto._togglePerPerson.call(self);
  assert.equal(cfg.routing.perPerson.enabled, true);
  self.saveConfig = async () => { throw new Error('disk full'); };
  await proto._togglePerPerson.call(self);
  assert.equal(cfg.routing.perPerson.enabled, true, 'a failed save leaves the switch as it was');
});

test('config sanitising: defaults, bad values and unknown families', () => {
  assert.deepEqual(sanitizePerPersonConfig(undefined), { ...PER_PERSON_DEFAULTS, room: { ...PER_PERSON_DEFAULTS.room }, families: [...PER_PERSON_DEFAULTS.families] });
  const s = sanitizePerPersonConfig({ enabled: 'no', retentionDays: -1, resizeHours: 'x', room: { inFlight: 0, reserveInFlight: 2.7 }, returnHome: 0, families: ['ZAI', 'kimi'] });
  assert.equal(s.enabled, true, 'only a literal false turns it off');
  assert.equal(s.retentionDays, 7);
  assert.equal(s.resizeHours, 24);
  assert.deepEqual(s.room, { inFlight: 6, reserveInFlight: 2 });
  assert.equal(s.returnHome, true, 'only a literal false turns return-home off');
  assert.deepEqual(s.families, ['zai']);
  assert.equal(sanitizePerPersonConfig({ enabled: false }).enabled, false);
});
