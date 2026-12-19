import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters as strip } from 'node:util';
import { AccountManager } from '../src/account-manager.js';
import { CapacityLedger } from '../src/capacity-ledger.js';
import { TUI } from '../src/tui.js';

const week = 7 * 86400e3, now = Date.now();
const cycle = { axis: 'all', startedAt: now - week, endedAt: now, complete: true, tokens: 4e9, finalUtilization: 1 };
function mirror(weekly, open, accounts = []) {
  const am = new AccountManager(accounts, 0.9);
  am.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
    type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'other', enabled: true,
    quota: { unified7d: 0.5 }, cycles: { wk: weekly.map(c => ({ owned: true, ...c })) }, open: { wk: open && { disabledDuring: false, peakReset: false, owned: true, ...open } },
  }] } });
  return am;
}
function page(am, config = {}, width = 180, window = 'wk') {
  const tui = new TUI({ accountManager: am, config });
  tui.capacityWindow = window;
  return tui._renderCapacityPage(width).map(strip);
}
function registry(t, subscriptions, pool = 'link') {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'terms.json');
  writeFileSync(file, JSON.stringify([{ vendor: 'codex', account: 'shared', subscriptions }]), { mode: 0o600 });
  return { ui: { subscriptionRegistries: [{ file, pool }] } };
}
const codex = lines => lines.find(line => line.includes('Codex'));

test('provider namesakes never share a capacity history or location', () => {
  const am = mirror([], { startedAt: now, windowStartedAt: now, est: 6e9 },
    [{ name: 'shared', type: 'oauth', accountUuid: 'first' }]);
  am.accrueCapacity(0, { input: 9e9 }, now - week);
  am.capacity.closeCycle('shared', 'wk', now, { finalUtilization: 1 });
  const row = codex(page(am));
  assert.match(row, /cloud.*6\.0B\s+@50%\s+1st wk/);
  assert.doesNotMatch(row, /9\.0B|both/);
  assert.match(page(am).find(l => l.includes('Anthropic')), /9\.0B/);
  am.removeAccount(0);
  const reused = new AccountManager([{ name: 'reused', type: 'oauth', accountUuid: 'old' }], 0.9);
  reused.accrueCapacity(0, { input: 9e9 }, now - week);
  reused.capacity.closeCycle('reused', 'wk', now, { finalUtilization: 1 });
  reused.removeAccount(0);
  reused.addAccount({ name: 'reused', type: 'oauth', accountUuid: 'new' });
  assert.doesNotMatch(page(reused).find(l => l.includes('reused ')), /9\.0B/, 'a reused name has its own history');
  const live = new AccountManager([{ name: 'live', type: 'oauth', accountUuid: 'old' }], 0.9);
  live.accrueCapacity(0, { input: 3e9 }, now);
  const window = live.capacity.openCycle('live', 'wk');
  window.windowStartedAt = window.startedAt;
  live.capacity.noteUtilizationObserved(now, [{ name: 'live', window: 'wk', utilization: 0.5 }]);
  assert.match(page(live).find(l => l.includes('live ')), /6\.0B/);
  live.removeAccount(0);
  live.addAccount({ name: 'live', type: 'oauth', accountUuid: 'new' });
  assert.doesNotMatch(page(live).find(l => l.includes('live ')), /6\.0B/, 'an open window keeps its owner');
  const org = new AccountManager([{ name: 'org', type: 'oauth', accountUuid: 'same' }], 0.9);
  org.accrueCapacity(0, { input: 1e9 }, now - week);
  org.accounts[0].organizationUuid = 'learned';
  org.accrueCapacity(0, { input: 3e9 }, now - week + 1000);
  org.capacity.closeCycle('org', 'wk', now, { finalUtilization: 1 });
  assert.match(page(org).find(l => l.includes('org ')), /4\.0B/, 'learning the organization keeps the window');
  assert.doesNotMatch(codex(page(am)), /9\.0B|both/, 'retired local alias is not ownership evidence');
});

test('a linked live window counts only when the pool proves it is eligible', () => {
  const open = { startedAt: now, windowStartedAt: now, tokensSoFar: 3e9, peakUtilization: 0.5,
    samples: [{ t: now, tokens: 3e9, util: 0.5 }] };
  for (const flags of [{ disabledDuring: undefined }, { peakReset: undefined }, { disabledDuring: true }, { owned: false }, { owned: undefined }]) {
    assert.match(codex(page(mirror([], { ...open, ...flags }))), /--\s+@50%\s+1st wk/);
  }
  assert.match(codex(page(mirror([], open))), /6\.0B\s+@50%\s+1st wk/);
});

test('whole-window observation beats an unrepresentative segment median', () => {
  const am = mirror([{ ...cycle, est: 1e9, samples: [
    { t: now - week, tokens: 0, util: 0 }, { t: now - 5000, tokens: 3.5e9, util: 0.5 },
    { t: now - 3000, tokens: 3.7e9, util: 0.7 }, { t: now - 1000, tokens: 3.99e9, util: 0.99 },
  ] }]);
  assert.match(codex(page(am)), /4\.0B\s+4\.0B\s+4\.0B\s+1/);
  assert.equal(am.capacityTank(0, 'wk').avg, 1e9, 'reporting cannot change placement');
});

test('a replacement cannot inherit a stamped open or closed window through status', () => {
  const am = new AccountManager([{ name: 'shared', type: 'oauth', accountUuid: 'old' }], 0.9);
  am.accrueCapacity(0, { input: 3e9 }, now - week);
  am.capacity.closeCycle('shared', 'wk', now, { finalUtilization: 0.5 });
  am.accrueCapacity(0, { input: 2e9 }, now);
  const o = am.capacity.openCycle('shared', 'wk');
  o.windowStartedAt = now;
  am.capacity.noteUtilizationObserved(now, [{ name: 'shared', window: 'wk', utilization: 0.5 }]);
  const linked = () => {
    const viewer = new AccountManager([], 0.9);
    const status = am.getStatus();
    const { cycles, open } = status.accounts[0];
    assert.doesNotMatch(JSON.stringify({ cycles, open }), /"owner"|otherOwners|uuid:/);
    viewer.syncRemoteMirrors({ name: 'link', lastOkAt: now, status });
    return page(viewer).find(l => l.includes('Anthropic'));
  };
  assert.match(linked(), /4\.0B\s+6\.0B/);
  am.removeAccount(0);
  am.addAccount({ name: 'shared', type: 'oauth', accountUuid: 'new' });
  assert.doesNotMatch(linked(), /4\.0B|6\.0B/);
});

test('an open counter from before the upgrade is not retroactively assigned', () => {
  const am = new AccountManager([{ name: 'upgrade', type: 'oauth', accountUuid: 'new' }], 0.9);
  am.capacity.accrue('upgrade', { input: 3e9 }, now - week);
  am.restoreCapacityState(am.capacity.serialize());
  am.accrueCapacity(0, { input: 1e9 }, now - 1000);
  assert.equal(am.getStatus().accounts[0].open.wk.owned, false);
  am.capacity.closeCycle('upgrade', 'wk', now, { finalUtilization: 1 });
  assert.equal(am.getStatus().accounts[0].cycles.wk[0].owned, false);
  assert.doesNotMatch(page(am).find(l => l.includes('upgrade ')), /4\.0B/);
});

test('laptop-first usage and two mirrors count as shared, but an expired snapshot does not', () => {
  const start = now - 60000;
  const open = { startedAt: start + 30000, windowStartedAt: start, tokensSoFar: 2e9,
    peakUtilization: 0.5, samples: [{ t: start + 30000, tokens: 2e9, util: 0.5 }] };
  const am = mirror([], open, [{ name: 'local', type: 'oauth', provider: 'codex', accountUuid: 'other' }]);
  assert.match(codex(page(am)), /4\.0B/);
  am.accrueCapacity(0, { input: 3e9 }, start + 5000);
  const local = am.capacity.openCycle('local', 'wk');
  local.windowStartedAt = start;
  am.capacity.noteUtilizationObserved(start + 5000, [{ name: 'local', window: 'wk', utilization: 0.5 }]);
  assert.doesNotMatch(codex(page(am)), /4\.0B|6\.0B/);
  am.accounts[1].enabled = false;
  assert.doesNotMatch(codex(page(am)), /6\.0B/);
  am.accounts[1].remoteOpen.wk.windowStartedAt -= week;
  am.accounts[1].remoteOpen.wk.startedAt -= week;
  assert.match(codex(page(am)), /6\.0B/);
  const two = mirror([], open);
  two.syncRemoteMirrors({ name: 'second', lastOkAt: now, status: { accounts: [{
    name: 'other', provider: 'codex', type: 'oauth', accountUuid: 'other', enabled: true,
    open: { wk: { ...open, disabledDuring: false, peakReset: false, owned: true } },
  }] } });
  assert.doesNotMatch(codex(page(two)), /4\.0B/);
});

test('legacy history follows the first bound identity, never a later namesake or an old link', () => {
  const am = new AccountManager([{ name: 'legacy', type: 'oauth', accountUuid: 'first' }], 0.9);
  am.capacity.accrue('legacy', { input: 4e9 }, now - week, ['wk']);
  am.capacity.closeCycle('legacy', 'wk', now, { finalUtilization: 1 });
  assert.match(page(am).find(l => l.includes('legacy ')), /4\.0B/);
  am.accounts[0].organizationUuid = 'learned-later';
  assert.match(page(am).find(l => l.includes('legacy ')), /4\.0B/, 'learning an organization keeps legacy history');
  const orgs = new AccountManager([{ name: 'org', type: 'oauth', accountUuid: 'u', organizationUuid: 'one' }], 0.9);
  orgs.capacity.accrue('org', { input: 4e9 }, now - week, ['wk']);
  orgs.capacity.closeCycle('org', 'wk', now, { finalUtilization: 1 });
  orgs.restoreCapacityState(orgs.capacity.serialize());
  orgs.removeAccount(0);
  orgs.addAccount({ name: 'org', type: 'oauth', accountUuid: 'u', organizationUuid: 'two' });
  assert.doesNotMatch(page(orgs).find(l => l.includes('org ')), /4\.0B/, 'another organization of the user cannot inherit it');
  const twin = mirror([], null, [{ name: 'shared', type: 'oauth', provider: 'codex', accountUuid: 'other' }]);
  twin.accrueCapacity(0, { input: 4e9 }, now - week);
  twin.capacity.closeCycle('shared', 'wk', now, { finalUtilization: 1 });
  const placed = twin.capacityHistory(twin.accounts[1], 'wk');
  assert.deepEqual(placed.map(c => [c.tokens, Boolean(c.merged)]), [[4e9, false]], 'a shared ledger name is read once');
  am.removeAccount(0);
  am.addAccount({ name: 'legacy', type: 'oauth', accountUuid: 'second' });
  am.restoreCapacityState(am.capacity.serialize());
  assert.doesNotMatch(page(am).find(l => l.includes('legacy ')), /4\.0B/);
  const orphan = new AccountManager([{ name: 'gone', type: 'oauth', accountUuid: 'gone' }], 0.9);
  orphan.capacity.accrue('gone', { input: 4e9 }, now - week, ['wk']);
  orphan.capacity.closeCycle('gone', 'wk', now, { finalUtilization: 1 });
  const saved = orphan.capacity.serialize();
  delete saved.accounts.gone.identity;
  const later = new AccountManager([], 0.9);
  later.restoreCapacityState(saved);
  later.addAccount({ name: 'gone', type: 'oauth', accountUuid: 'newcomer' });
  assert.doesNotMatch(page(later).find(l => l.includes('gone ')), /4\.0B/, 'history nobody held at upgrade stays unattributed');
  const noProof = mirror([{ ...cycle, owned: undefined }]);
  noProof.accounts[0].remoteCycles.wk[0].owned = undefined;
  assert.doesNotMatch(codex(page(noProof)), /4\.0B/);
  assert.match(codex(page(noProof)), /unproven/, 'a linked window without ownership still explains its exclusion');
  const unnamed = new AccountManager([{ name: 'anon', type: 'oauth' }], 0.9);
  unnamed.accrueCapacity(0, { input: 4e9 }, now - week);
  unnamed.capacity.closeCycle('anon', 'wk', now, { finalUtilization: 1 });
  assert.doesNotMatch(page(unnamed).find(l => l.includes('anon')), /4\.0B/, 'a name alone is not identity');
});

test('folded tails, handoffs, refills and expired snapshots keep their evidence', () => {
  const am = new AccountManager([{ name: 'fold', type: 'oauth', accountUuid: 'one' }], 0.9);
  am.accrueCapacity(0, { input: 1e9 }, now - week);
  am.capacity.closeCycle('fold', 'wk', now, { resetAt: now, finalUtilization: 1 });
  const otherOwner = JSON.stringify(['claude', 'uuid:other']);
  am.capacity.accrue('fold', { input: 1 }, now, ['wk'], otherOwner);
  am.capacity.closeCycle('fold', 'wk', now, { resetAt: now });
  assert.equal(am.getStatus().accounts[0].cycles.wk.at(-1).owned, false);
  am.accrueCapacity(0, { input: 1e6 }, now + 1);
  const before = am.capacity.serialize();
  am.accrueCapacity(0, { input: 1e6 }, now + 2);
  const after = am.capacity.serialize();
  after.accounts.fold.wk.open.owner = otherOwner;
  const merged = new AccountManager([{ name: 'fold', type: 'oauth', accountUuid: 'one' }], 0.9);
  merged.restoreCapacityState(before);
  merged.capacity.applyDrain(CapacityLedger.drainDelta(before, after));
  assert.equal(merged.getStatus().accounts[0].open.wk.owned, false);
  const ledger = new CapacityLedger();
  ledger.accrue('r', { input: 1 }, now - 1000, ['wk'], 'k');
  const readings = [0, 1, 2, 3, 4, 5, 6, 7, 3, 8, 9, 10, 11, 12, 13, 14, 15];
  readings.forEach((u, i) => { ledger.openCycle('r', 'wk').tokensSoFar = (i + 1) * 1e6; ledger.noteUtilizationObserved(now + i, [{ name: 'r', window: 'wk', utilization: u / 100 }]); });
  const exported = ledger.exportOpenCycle('r', 'wk', () => true);
  assert.equal(exported.peakReset, false, 'placement data is unchanged');
  assert.equal(exported.refillReading.util, 0.03, 'the refill reading is reported separately');
  assert.equal(exported.samples.length, 16, 'placement samples keep the usual thinning');
  // 8M tokens over the 12 points after the refill: 67M. Starting later would read 100M.
  assert.match(codex(page(mirror([], exported))), /67M\s+@50%/, 'the report starts at the refill reading');
  const short = new CapacityLedger();
  short.accrue('s', { input: 1 }, now - 1000, ['wk'], 'k');
  [0, 7, 3, 15].forEach((u, i) => { short.openCycle('s', 'wk').tokensSoFar = [1, 8, 9, 17][i] * 1e6; short.noteUtilizationObserved(now + i, [{ name: 's', window: 'wk', utilization: u / 100 }]); });
  const kept = short.exportOpenCycle('s', 'wk', () => true);
  assert.ok(kept.samples.some(x => x.t === kept.refillAt), 'precondition: the refill reading is also a sample');
  assert.match(codex(page(mirror([], kept))), /67M\s+@50%/, 'a refill reading kept by thinning counts once');
  const stale = mirror([], { startedAt: now - 2 * week, windowStartedAt: now - 2 * week, tokensSoFar: 3e9,
    peakUtilization: 0.5, samples: [{ t: now - 2 * week, tokens: 3e9, util: 0.5 }] });
  assert.match(codex(page(stale)), /cloud\s+--\s+--\s+1st wk/);
  const idle = mirror([], null);
  assert.match(codex(page(idle)), /--\s+@50%/, 'no open window still shows the quota reading');
  idle.accounts[0].quota.unified7dReset = now - 1000;
  assert.doesNotMatch(codex(page(idle)), /@50%/, 'a reading past its reset is not shown');
});

test('a live estimate uses tokens recorded with its percentage', () => {
  const am = new AccountManager([{ name: 'paired', type: 'oauth', accountUuid: 'paired' }], 0.9);
  am.accrueCapacity(0, { input: 1e8 }, now);
  const o = am.capacity.openCycle('paired', 'wk');
  o.windowStartedAt = o.startedAt;
  am.capacity.noteUtilizationObserved(now, [{ name: 'paired', window: 'wk', utilization: 0.1 }]);
  am.accrueCapacity(0, { input: 1e8 }, now + 1);
  assert.match(page(am).find(l => l.includes('paired ')), /1\.0B/);
});

test('a small refill never pairs readings from two tanks', () => {
  const am = mirror([{ ...cycle, tokens: 3e9, est: 9e9, samples: [
    { t: now - week, tokens: 0, util: 0 }, { t: now - 5000, tokens: 2e9, util: 0.08 },
    { t: now - 4000, tokens: 2e9, util: 0.01 }, { t: now - 1000, tokens: 3e9, util: 0.51 },
  ] }]);
  assert.match(codex(page(am)), /2\.0B\s+2\.0B\s+2\.0B\s+1/);
});

test('a late join in a long window uses both endpoints even below a 20 point rise', () => {
  const am = mirror([{ ...cycle, tokens: 600e6, est: 9e9, samples: [
    { t: now - week, tokens: 0, util: 0.84 }, { t: now - 4000, tokens: 400e6, util: 0.89 },
    { t: now - 2000, tokens: 500e6, util: 0.94 }, { t: now - 1000, tokens: 600e6, util: 0.99 },
  ] }]);
  assert.match(codex(page(am)), /4\.0B\s+4\.0B\s+4\.0B\s+1/);
});

test('one long record with one measured reset tail counts once, never across the refill', () => {
  const samples = [{ t: now - week, tokens: 8e9, util: 0 }, { t: now - 60000, tokens: 11e9, util: 0.75 }];
  const tail = { ...cycle, startedAt: now - 2 * week, tokens: 11e9, samples, spansRefill: true, finalUtilization: 0.75 };
  // The new live window is still running, separate from the closed reset tail.
  const am = mirror([tail], { startedAt: now, windowStartedAt: now, tokensSoFar: 2e9,
    samples: [{ t: now, tokens: 2e9, util: 0.5 }], peakUtilization: 0.5 });
  assert.match(codex(page(am)), /4\.0B\s+@50%\s+4\.0B\s+4\.0B\s+4\.0B\s+1/);
  for (const bad of [{ spansRefill: false }, { samples: [] }, { axis: 'io' }, { disabledDuring: true },
    { samples: [{ ...samples[0], t: now - 2 * week }, samples[1]] }, { startedAt: now, partialReason: 'repaired-future-endedAt' }]) {
    assert.doesNotMatch(codex(page(mirror([{ ...tail, ...bad }]))), /4\.0B|14\.7B/);
  }
});

test('private cadence and currency determine cost, including first-week accounts in either view', t => {
  const am = mirror([], { startedAt: now, windowStartedAt: now, est: 1e9 });
  for (const [cycle, price, label] of [['monthly', 100, '$100/mo'], ['quarterly', 300, '$300/qtr'], ['annually', 1200, '$1200/yr']]) {
    const cfg = registry(t, [{ cycle, price, currency: 'USD' }]);
    for (const view of ['wk', 'ses']) {
      const row = codex(page(am, cfg, 180, view));
      assert.ok(row.includes(label), row);
      assert.match(row, /\$0\.023/);
    }
  }
  const configured = new AccountManager([{ type: 'oauth', provider: 'anthropic', name: 'set', accountUuid: 'set',
    plan: { priceUsd: 300, billingMonths: 3 } }], 0.9);
  assert.match(page(configured).find(l => l.includes('set ')), /\$300\/qtr/);
  const renewal = registry(t, [{ cycle: 'monthly', price: 80, renew_price: 100, currency: 'USD' }]);
  assert.match(codex(page(am, renewal)), /renews \$100\/mo.*renews/);
  assert.doesNotMatch(codex(page(am, registry(t, [{ cycle: 'monthly', price: 100, renew_price: 100, currency: 'USD' }]))), /renews/);
  const euro = { cycle: 'annual', currency: 'EUR', price: 1200 };
  assert.match(codex(page(am, registry(t, [euro]))), /€1200\/yr.*€0\.023/);
  assert.doesNotMatch(codex(page(am, registry(t, [euro], 'another'))), /€|\$/);
  for (const subs of [[{ ...euro, currency: null }], [euro, { ...euro, currency: 'USD' }],
    [{ ...euro, auto_renew: false, paid_through: '2000-01-01' }], [{ ...euro, price: null }]]) {
    assert.doesNotMatch(codex(page(am, registry(t, subs))), /0\.023/);
  }
  assert.doesNotMatch(JSON.stringify(am.getStatus()), /1200\/yr|subscriptionRegistries|monthlyPriceUSD/);
  for (const width of [60, 80, 120, 180]) {
    const row = codex(page(am, {}, width));
    assert.ok(row.length <= width, row);
    assert.match(row, /1\.0B\s+@50%\s+1st wk/);
  }
});

test('5h-only row scales live, last, recent and all independently, leaving the sample count alone', () => {
  const am = new AccountManager([{ type: 'provider', name: 'short', provider: 'zai', authToken: 'fixture', profiles: ['all'] }], 0.9);
  const a = am.accounts[0]; a.quota.weeklyAbsent = true; a.quota.providerSes = 0.5;
  const session = 5 * 3600e3;
  for (let i = 1; i <= 4; i++) {
    const end = now - (4 - i) * session;
    am.capacity.accrue(a.name, { input: i * 1e6 }, end - session, ['ses']);
    am.capacity.closeCycle(a.name, 'ses', end, { finalUtilization: 1 });
  }
  am.accrueCapacity(0, { input: 2.5e6 }, now);
  am.capacity.openCycle(a.name, 'ses').windowStartedAt = now;
  am.capacity.noteUtilizationObserved(now, [{ name: a.name, window: 'ses', utilization: 0.5 }]);
  const row = page(am).find(l => l.includes('short '));
  assert.match(row, /168M\s+@50%\/5h\s+134M\s+101M\s+84M\s+4×5h.*5h only/);
  const narrow = page(am, {}, 80).find(l => l.includes('short '));
  assert.ok(narrow.length <= 80 && narrow.includes('5h only'), narrow);
});
