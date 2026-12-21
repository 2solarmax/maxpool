import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters as strip } from 'node:util';
import { AccountManager, expectedCapacityProviders } from '../src/account-manager.js';
import { CapacityLedger, afterRefill, mergeCycles, tankStatsFromCycles } from '../src/capacity-ledger.js';
import { capacityReport } from '../src/capacity-report.js';
import { TUI } from '../src/tui.js';
import { reportStats } from '../src/capacity-report.js';
import { subscriptionTermsFor, isRenewalQuote } from '../src/subscription-terms.js';

const week = 7 * 86400e3, now = Date.now();
const cycle = { axis: 'all', startedAt: now - week, endedAt: now, complete: true, tokens: 4e9, finalUtilization: 1 };
function mirror(weekly, open, accounts = [], sesOpen = null) {
  const am = new AccountManager(accounts, 0.9);
  am.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
    type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'other', enabled: true,
    quota: { unified7d: 0.5 }, cycles: { wk: weekly.map(c => ({ owned: true, ...c })) }, open: { wk: open && { disabledDuring: false, peakReset: false, owned: true, ...open },
      ...(sesOpen ? { ses: { disabledDuring: false, peakReset: false, owned: true, ...sesOpen } } : {}) },
  }] } });
  return am;
}
function page(am, config = {}, width = 180, window = 'wk') {
  const tui = new TUI({ accountManager: am, config });
  tui.capacityWindow = window;
  return tui._renderCapacityPage(width).map(strip);
}
function registry(t, subscriptions, pool = 'link', account = 'shared') {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'terms.json');
  writeFileSync(file, JSON.stringify([{ vendor: 'codex', account, subscriptions }]), { mode: 0o600 });
  return { ui: { subscriptionRegistries: [{ file, pool }] } };
}
const codex = lines => lines.find(line => line.includes('Codex'));
// The report's own estimate for one cycle, read through a mirror row.
const reportEstimate = (cycle, win) => {
  const stats = reportStats([{ ...cycle, owned: true }], win);
  return stats ? stats.last : null;
};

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
  // The window mixes usage saved before and after the workspace was known. Only the
  // proven part can be shown, and a window cannot be split, so it is withheld.
  assert.doesNotMatch(page(org).find(l => l.includes('org ')), /4\.0B/, 'a window is not split by a workspace learned mid-window');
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
  assert.doesNotMatch(page(am).find(l => l.includes('legacy ')), /4\.0B/, 'a workspace learned later does not take legacy history');
  am.accounts[0].organizationUuid = null;
  assert.match(page(am).find(l => l.includes('legacy ')), /4\.0B/, 'control: the same history counts again while no workspace is known');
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
  // Two local aliases of one identity: the plan recorded on either one is the account's,
  // whichever the table lists first. A linked row still reads its link's registry first.
  for (const order of [[0, 1], [1, 0]]) {
    const aliases = new AccountManager(['one', 'two'].map(name => ({ name, type: 'oauth', accountUuid: 'same' })), 0.9);
    aliases.accounts[order[0] === 0 ? 1 : 0].plan = { priceUsd: 300, billingMonths: 3 };
    const rows = aliases.capacityRows(order);
    assert.equal(rows.length, 1, 'one row for the identity');
    assert.match(page(aliases, {}, 180).find(l => l.includes('one ')), /\$300\/qtr/, `order ${order}: no default price`);
  }
  for (const names of [['one', 'two'], ['two', 'one']]) {
    const aliases = new AccountManager(names.map(name => ({ name, type: 'oauth', accountUuid: 'same',
      plan: { priceUsd: name === 'one' ? 300 : 600, billingMonths: 3 } })), 0.9);
    const line = () => page(aliases).find(l => l.includes('Anthropic'));
    assert.match(line(), /Multiple plans.*--\s*$/, 'conflicting active prices do not depend on order');
    aliases.accounts.find(x => x.name === 'two').plan.priceUsd = 300;
    assert.match(line(), /\$300\/qtr/, 'two aliases of the same term agree');
  }
  // An alias holding only an ended term does not hide another alias's current one.
  const terms = join(mkdtempSync(join(tmpdir(), 'capacity-alias-')), 'terms.json');
  t.after(() => rmSync(dirname(terms), { recursive: true, force: true }));
  writeFileSync(terms, JSON.stringify([
    { vendor: 'anthropic', account: 'a1', subscriptions: [{ cycle: 'monthly', price: 100, currency: 'USD', auto_renew: false, paid_through: '2000-01-01' }] },
    { vendor: 'anthropic', account: 'a2', subscriptions: [{ cycle: 'monthly', price: 100, currency: 'USD' }] }]), { mode: 0o600 });
  for (const order of [['a1', 'a2'], ['a2', 'a1']]) {
    const aliases = new AccountManager(order.map(name => ({ name, type: 'oauth', accountUuid: 'same' })), 0.9);
    const row = page(aliases, { ui: { subscriptionRegistries: [{ file: terms }] } }, 180).find(l => l.includes(order[0] + ' '));
    assert.match(row, /\$100\/mo/, `order ${order}: ${row}`);
  }
  // Every word the Plan cell can show is in the legend, and none of them is priced.
  for (const [subs, word] of [[[euro, { ...euro, currency: 'USD' }], 'Multiple plans'],
    [[{ ...euro, auto_renew: false, paid_through: '2000-01-01' }], 'Ended'], [[{ ...euro, currency: null }], 'annual ?']]) {
    const row = codex(page(am, registry(t, subs), 180));
    assert.ok(row.includes(word), `${word}: ${row}`);
    assert.match(row, /--\s*$/, `${word} is never priced: ${row}`);
  }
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
  assert.match(row, /168M\s+@50%\/5h\s+134M\s+101M\s+84M\s+4×5h.*5h only/, 'a measured open session keeps its live percentage');
  const narrow = page(am, {}, 80).find(l => l.includes('short '));
  assert.ok(narrow.length <= 80 && narrow.includes('5h only'), narrow);
});

test('a cold boot binds history only after every account source has loaded', () => {
  // The worker restores the ledger after config, runtime and config-provider accounts.
  const boot = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const restore = boot.indexOf('accountManager.restoreCapacityState(savedState.capacity');
  assert.ok(restore > 0, 'the cold-boot restore exists');
  for (const source of ['accountManager.restoreRuntimeProviders(savedState.runtimeProviders)', 'accountManager.loadConfigProviders(entries)']) {
    assert.ok(boot.indexOf(source) > 0 && boot.indexOf(source) < restore, `${source} runs before the ledger is restored`);
  }
  // Why the order matters: an unstamped provider week saved before the upgrade.
  const saved = new CapacityLedger();
  saved.accrue('glm', { input: 4e9 }, now - week, ['wk']);
  saved.closeCycle('glm', 'wk', now, { finalUtilization: 1 });
  const payload = saved.serialize();
  const provider = [{ name: 'glm', provider: 'zai', token: 'fixture-key', profiles: ['all'] }];
  const ordered = new AccountManager([], 0.9);
  ordered.loadConfigProviders(provider);
  ordered.restoreCapacityState(payload);
  assert.match(page(ordered).find(l => l.includes('glm ')), /4\.0B\s+4\.0B\s+4\.0B\s+1/);
  const early = new AccountManager([], 0.9);
  early.restoreCapacityState(payload);
  early.loadConfigProviders(provider);
  assert.match(page(early).find(l => l.includes('glm ')), /unproven/, 'restoring first leaves the week unattributed');
});

test('a linked window ends at its quota reset even when it started late', () => {
  const open = { startedAt: now - 2 * 3600e3, tokensSoFar: 2e8, peakUtilization: 0.5,
    samples: [{ t: now - 3600e3, tokens: 1e8, util: 0.4 }, { t: now - 60e3, tokens: 2e8, util: 0.5 }] };
  const live = mirror([], open);
  assert.match(codex(page(live)), /1\.0B\s+@50%/, 'precondition: the window counts before its reset');
  live.accounts[0].quota.unified7dReset = now - 60e3;
  const row = codex(page(live));
  assert.doesNotMatch(row, /1\.0B|@50%|live/, row);
  // The 5h view: a session window that started late also ends at its own reset.
  const session = mirror([], null, [], open);
  session.accounts[0].quota.unified5h = 0.5;
  assert.match(codex(page(session, {}, 180, 'ses')), /1\.0B\s+@50%/, 'precondition: the session window counts before its reset');
  session.accounts[0].quota.unified5hReset = now - 60e3;
  assert.doesNotMatch(codex(page(session, {}, 180, 'ses')), /1\.0B/);
});

test('a small refill survives sample thinning in the report and the link export', () => {
  const am = new AccountManager([{ name: 'thin', type: 'oauth', accountUuid: 'thin' }], 0.9);
  am.accrueCapacity(0, { input: 1 }, now - week);
  const o = am.capacity.openCycle('thin', 'wk');
  o.windowStartedAt = o.startedAt;
  // 0..31%, a refill to 26%, then 32..63%. Before the refill 100M tokens per point;
  // after it 37 points hold 3.7B more tokens: one tank is 10.0B. Pairing 0% with 63%
  // across the refill would read 11B.
  const readings = [...Array.from({ length: 32 }, (_, u) => [u, u * 1e8]), [26, 3.2e9],
    ...Array.from({ length: 32 }, (_, i) => [32 + i, 3.2e9 + (6 + i) * 1e8])];
  readings.forEach(([u, tokens], i) => {
    am.capacity.openCycle('thin', 'wk').tokensSoFar = tokens;
    am.capacity.noteUtilizationObserved(now - week + (i + 1) * 60e3, [{ name: 'thin', window: 'wk', utilization: u / 100 }]);
  });
  am.capacity.closeCycle('thin', 'wk', now, { finalUtilization: 0.63 });
  const closed = am.capacity.closedCycles('thin', 'wk').at(-1);
  assert.equal(closed.spansRefill, undefined, 'precondition: below the 10-point placement refill');
  assert.equal(afterRefill(closed.samples).refill, false, 'precondition: thinning dropped the refill reading');
  assert.match(page(am).find(l => l.includes('thin ')), /10\.0B\s+10\.0B\s+10\.0B\s+1/);
  const [exported] = am.capacity.exportCycles('thin', 'wk', 1, () => true);
  assert.equal(exported.refillReading.util, 0.26);
  assert.equal(exported.samples.length, 16, 'placement samples keep the usual thinning');
  assert.match(codex(page(mirror([{ ...exported, owned: true }]))), /10\.0B\s+10\.0B\s+10\.0B\s+1/);
  // Laptop and cloud usage of one window merge into one cycle. It carries the refill
  // reading but no paired readings, and each pool's own estimate divides only that pool's
  // tokens by the shared quota, so the report withholds the merged window.
  assert.equal(exported.est, 1e10, 'the linked estimate does not pair readings across the refill');
  const [merged] = mergeCycles(am.capacity.closedCycles('thin', 'wk'), [exported]);
  assert.equal(merged.merged, true);
  assert.equal(merged.tokens, 2 * 6.9e9);
  assert.equal(merged.refillReading.util, 0.26);
  assert.equal(merged.samples, undefined);
  assert.equal(reportEstimate(merged, 'wk'), null, 'a merged window with a refill has no refill-safe estimate');
  // Placement reads the same merged week. Dividing the summed tokens by the closing
  // quota would read 13.8B ÷ 0.63 = 21.9B for a 10B tank, so it is withheld there too.
  assert.equal(merged.spansRefill, true);
  assert.equal(tankStatsFromCycles([merged], 'wk'), null);
  const plainMerge = mergeCycles([{ ...am.capacity.closedCycles('thin', 'wk')[0], refillReading: undefined }],
    [{ ...exported, refillAt: undefined, refillReading: undefined }]);
  assert.equal(plainMerge[0].spansRefill, false, 'a merged window without a refill is still estimated');
  assert.equal(plainMerge[0].refillReading, undefined);
  assert.equal(tankStatsFromCycles(plainMerge, 'wk').avg, Math.round(2 * 6.9e9 / 0.63), 'summed tokens ÷ closing quota');
});

test('the page keeps its price at 80 columns and explains every marker in full', t => {
  const am = mirror([{ ...cycle }], null, [{ type: 'provider', name: 'short', provider: 'zai', authToken: 'fixture', profiles: ['all'] }]);
  am.accounts[0].quota.weeklyAbsent = true;
  for (let i = 1; i <= 2; i++) {
    am.capacity.accrue('short', { input: 1e8 }, now - (3 - i) * 5 * 3600e3, ['ses']);
    am.capacity.closeCycle('short', 'ses', now - (2 - i) * 5 * 3600e3, { finalUtilization: 1 });
  }
  const anon = new AccountManager([{ name: 'anon', type: 'oauth' }], 0.9);
  for (const [view, lines] of [['wk', page(am, {}, 80)], ['ses', page(am, {}, 80, 'ses')], ['wk', page(anon, {}, 80)]]) {
    const header = lines.find(l => l.includes('Account') && l.includes('Current'));
    assert.match(header, /\$\/1M/, `${view}: the price column stays at 80 columns`);
    assert.match(header, /Med-3/, `${view}: the price's basis stays beside it`);
    for (const line of lines) assert.ok(line.length <= 80, `${view}: ${line.length} cells: ${line}`);
  }
  // Between 62 and 70 columns the summary columns go first and the price stays.
  const h70 = page(anon, {}, 70).find(l => l.includes('Account') && l.includes('Current'));
  assert.match(h70, /\$\/1M/, 'the price outlives the summary columns');
  assert.match(h70, /Med-3/, 'Med-3, the basis of the price, stays with it');
  assert.doesNotMatch(h70, /Med-all/, 'Med-all is dropped before Med-3');
  // On a narrow screen the 5h note is left off whole rather than cut by the screen writer.
  am.accounts[0].quota.providerSes = 1;
  const tableRow = (lines, name) => lines.find(l => l.startsWith('  ') && l.includes(name));
  for (const width of [24, 28, 29, 37, 40]) {
    // Table rows start with two spaces; the title and legend are cut by the screen writer.
    const narrow = page(am, {}, width).filter(l => l.startsWith('  '));
    for (const line of narrow) assert.ok(line.length <= width, `${width}: ${line.length} cells: ${line}`);
  }
  assert.equal(tableRow(page(am, {}, 28), 'short'), '  short    3.4B Proj', 'no room: the note is left off');
  assert.equal(tableRow(page(am, {}, 29), 'short'), '  short    3.4B Proj  5h only', 'the note returns when it fits');
  const legend = page(am, {}, 80, 'ses').join('\n');
  assert.match(legend, /Account \? = identity unknown/);
  assert.match(legend, /Plan -- = no terms on record/);
  assert.match(legend, /Plan or period with \? = missing price, currency or billing period/);
  assert.match(legend, /Current -- with @% = too little data, shared window or unverified usage/);
  assert.match(legend, /† = some history withheld/);
  assert.match(legend, /Unproven = owner not proven yet, or usage saved before the workspace was known/);
  assert.match(legend, /Weeks of an unproven owner count once it is\. The others never count/);
  assert.match(legend, /Est = monthly estimate used only when no plan file is configured/);
  assert.match(legend, /Cost column: -- = no usable price\. No data = no weekly basis/);
  assert.match(legend, /N×5h counts windows/);
  assert.match(legend, /1st wk MM-DD = first week ends then/);
  assert.match(legend, /5h only: weekly = 5h × 33\.6 in weekly columns and cost/, 'the 5h view explains the projected cost too');
  assert.ok(legend.includes('$/1M = Cost ÷ (weekly Med-3 in millions × 30.44/7)'));
  assert.match(legend, /Cost = plan price per month/);
  assert.match(legend, /Withheld = a shared window lacks another pool's part/);
  assert.match(legend, /Multiple plans = overlapping subscriptions or conflicting terms/);
  assert.match(legend, /@% \/5h = share of the current 5-hour window/);
  for (const line of page(am, {}, 80).slice(4)) assert.ok(line.length <= 80, `legend fits 80 columns: ${line}`);
  // The non-USD price header is three cells wider: its legend line must still fit.
  const euro = registry(t, [{ cycle: 'annual', currency: 'EUR', price: 1200 }]);
  const foreign = page(am, euro, 80);
  assert.match(foreign.find(l => l.includes('Account') && l.includes('Current')), /Plan.*Med-3.*Cost\/1M/);
  assert.match(codex(foreign), /€1200\/yr.*€0\.0057/);
  assert.ok(foreign.some(l => l.includes('No currency conversion')));
  assert.ok(foreign.some(l => l.includes('Cost/1M = Cost ÷ (weekly Med-3 in millions × 30.44/7)')));
  assert.ok(foreign.some(l => l.includes('quarter ÷ 3, year ÷ 12') && l.endsWith('in the plan currency')));
  for (const line of foreign.slice(4)) assert.ok(line.length <= 80, `legend fits 80 columns in EUR: ${line}`);
  // Two 100M sessions: the weekly projection is the median × 33.6.
  assert.match(page(am, {}, 120).find(l => l.includes('short ')), /3\.4B Proj\s/);
  assert.doesNotMatch(page(am, {}, 120).find(l => l.includes('short ')), /Proj @/, 'a projection carries no live percentage');
});

test('history waits for an identity that was not known at boot', () => {
  const saved = new CapacityLedger();
  saved.accrue('glm', { input: 4e9 }, now - week, ['wk']);
  saved.closeCycle('glm', 'wk', now, { finalUtilization: 1 });
  const payload = saved.serialize();
  // The provider's key did not resolve at boot, so it has no identity yet.
  const am = new AccountManager([], 0.9);
  am.loadConfigProviders([{ name: 'glm', provider: 'zai', token: null, profiles: ['all'] }]);
  am.restoreCapacityState(payload);
  assert.equal(am.capacity.identityOf('glm'), null, 'a held name waits instead of becoming unattributed');
  const waiting = am.capacity.serialize();
  page(am);
  am.getStatus();
  assert.deepEqual(am.capacity.serialize(), waiting, 'display and export do not claim a waiting name');
  am.loadConfigProviders([{ name: 'glm', provider: 'zai', token: 'fixture-key', profiles: ['all'] }]);
  assert.ok(am.capacity.identityOf('glm'), 'the lifecycle binds before the next display');
  assert.match(page(am).find(l => l.includes('glm')), /4\.0B\s+4\.0B\s+4\.0B\s+1/, 'the history follows once the key resolves');
  // A configured provider that did not load at all also waits.
  const pending = new AccountManager([], 0.9);
  pending.restoreCapacityState(payload, now, null, { pending: new Map([['glm', 'glm']]) });
  assert.equal(pending.capacity.identityOf('glm'), null);
  pending.loadConfigProviders([{ name: 'glm', provider: 'zai', token: 'fixture-key', profiles: ['all'] }]);
  assert.match(page(pending).find(l => l.includes('glm')), /4\.0B\s+4\.0B\s+4\.0B\s+1/);
  // A name nobody holds or expects stays unattributed for good.
  const orphan = new AccountManager([], 0.9);
  orphan.restoreCapacityState(payload);
  assert.equal(orphan.capacity.identityOf('glm'), 'unattributed');
  orphan.loadConfigProviders([{ name: 'glm', provider: 'zai', token: 'fixture-key', profiles: ['all'] }]);
  assert.match(page(orphan).find(l => l.includes('glm')), /unproven/, 'a late account with the name cannot inherit it');
  assert.equal(orphan.capacity.exportCycles('glm', 'wk', 12, c => orphan.capacityOwnedBy(orphan.accounts[0], c))[0].owned, false);
  // A name expected for one kind of provider is not claimed by another kind. The
  // pending provider's entry says z.ai; what later arrives under that name is a Kimi key.
  const firstBoot = new AccountManager([], 0.9);
  const runtime = [{ name: 'glm', type: 'provider', provider: 'kimi', authToken: 'fixture-kimi', upstream: 'https://kimi', profiles: ['all'] }];
  firstBoot.restoreRuntimeProviders(runtime);
  const expected = expectedCapacityProviders([{ name: 'glm', provider: 'zai' }], runtime);
  firstBoot.restoreCapacityState(payload, now, null, { pending: expected });
  assert.equal(firstBoot.capacity.kindExpectedFor('glm'), 'glm');
  assert.match(page(firstBoot).find(l => l.includes('glm ')), /unproven/, 'config takes precedence over a conflicting runtime holder');
  const otherKind = new AccountManager([], 0.9);
  otherKind.restoreCapacityState(payload, now, null, { pending: new Map([['glm', 'glm']]) });
  otherKind.upsertRuntimeAccount({ name: 'glm', type: 'provider', provider: 'kimi', authToken: 'fixture-kimi', upstream: 'https://kimi', profiles: ['all'] });
  assert.equal(otherKind.capacity.identityOf('glm'), null, 'a Kimi account cannot bind a week expected for z.ai');
  assert.match(page(otherKind).find(l => l.includes('glm ')), /unproven/);
  assert.equal(otherKind.capacity.exportCycles('glm', 'wk', 12, c => otherKind.capacityOwnedBy(otherKind.accounts[0], c))[0].owned, false,
    'and the waiting history is not exported as its own');
  // The expectation survives a restart: a later boot finds the Kimi account holding the
  // name, restored from its saved entry the way the worker restores providers.
  const restarted = new AccountManager([], 0.9);
  restarted.restoreRuntimeProviders([{ name: 'glm', type: 'provider', provider: 'kimi', authToken: 'fixture-kimi', upstream: 'https://kimi', profiles: ['all'] }]);
  restarted.restoreCapacityState(otherKind.capacity.serialize());
  assert.equal(restarted.capacity.identityOf('glm'), null, 'a restart does not bind the week to the other kind');
  assert.match(page(restarted).find(l => l.includes('glm ')), /unproven/);
  assert.equal(restarted.capacity.exportCycles('glm', 'wk', 12, c => restarted.capacityOwnedBy(restarted.accounts[0], c))[0].owned, false);
  restarted.removeAccount(0);
  restarted.upsertRuntimeAccount({ name: 'glm', type: 'provider', provider: 'zai', authToken: 'fixture-key', upstream: 'https://z.ai', profiles: ['all'] });
  assert.match(page(restarted).find(l => l.includes('glm ')), /4\.0B\s+4\.0B\s+4\.0B\s+1/, 'the expected kind still claims it afterwards');
  // A non-array config value is ignored, as every other reader ignores it.
  const pendingMap = expectedCapacityProviders({}, null, [{ name: 'glm', provider: 'zai' }, null, { name: 'x' }]);
  assert.deepEqual([...pendingMap], [['glm', 'glm']]);
});

// One account used from both the laptop and the cloud in the same weeks. Each pool used
// 4B of a week that reached 100%, so the whole tank is 8B.
function sharedWeeks(cloudCycles, weeks = 3) {
  const am = new AccountManager([{ name: 'local', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
  for (let k = weeks; k >= 1; k--) {
    const end = now - (k - 1) * week;
    am.accrueCapacity(0, { input: 4e9 }, end - week);
    am.capacity.closeCycle('local', 'wk', end, { resetAt: end, finalUtilization: 1 });
  }
  am.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
    type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'u1', enabled: true, quota: {},
    cycles: { wk: cloudCycles }, open: {} }] } });
  const [row] = am.capacityRows([0, 1]);
  return { am, report: capacityReport(am, row, 'wk'), placement: am.capacityTank(row.index, 'wk').avg };
}
const cloudWeek = k => {
  const end = now - (3 - k) * week;
  return { axis: 'all', startedAt: end - week, endedAt: end, resetAt: end, complete: true, tokens: 4e9, finalUtilization: 1, disabledDuring: false };
};

test('a shared week whose other half is not proven is withheld, never shown at half size', () => {
  const whole = sharedWeeks([1, 2, 3].map(k => ({ ...cloudWeek(k), owned: true })));
  assert.equal(whole.report.stats.last, 8e9);
  assert.equal(whole.report.stats.n, 3);
  assert.equal(whole.report.stats.mergedCount, 3);
  // An older cloud sends no flag; a week open at the upgrade sends false.
  for (const owned of [undefined, false]) {
    const part = sharedWeeks([{ ...cloudWeek(3), owned }, { ...cloudWeek(2), owned: true }, { ...cloudWeek(1), owned: true }]);
    assert.equal(part.report.stats.n, 2, `owned ${owned}: only whole weeks count`);
    assert.equal(part.report.stats.last, 8e9, `owned ${owned}: the laptop's 4B is never read as the whole tank`);
    assert.equal(part.placement, 8e9, 'routing still reads the whole week from its own ledger');
  }
  // The other direction: the cloud's half is proven and the laptop's is not. This week was
  // saved before owner stamps under a name that no identified account held at the upgrade.
  const old = new CapacityLedger();
  old.accrue('legacy', { input: 4e9 }, now - week, ['wk']);
  old.closeCycle('legacy', 'wk', now, { resetAt: now, finalUtilization: 1 });
  const mirrorOnly = new AccountManager([], 0.9);
  mirrorOnly.restoreCapacityState(old.serialize());
  mirrorOnly.addAccount({ name: 'legacy', type: 'oauth', provider: 'codex', accountUuid: 'u1' });
  assert.equal(mirrorOnly.capacityOwnedBy(mirrorOnly.accounts[0], mirrorOnly.capacity.closedCycles('legacy', 'wk')[0]), false,
    'precondition: the laptop half is not this account\'s proven history');
  mirrorOnly.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
    type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'u1', enabled: true, quota: {},
    cycles: { wk: [{ ...cloudWeek(3), owned: true }] }, open: {} }] } });
  const [row] = mirrorOnly.capacityRows([0, 1]);
  assert.equal(capacityReport(mirrorOnly, row, 'wk').stats, null, 'the cloud half alone is not a whole week either');
});

test('a missing contribution from another link or local alias never prices a partial week', () => {
  for (const owned of [undefined, false, true]) {
    const am = mirror([cloudWeek(2), cloudWeek(3)], null);
    am.syncRemoteMirrors({ name: 'second', lastOkAt: now, status: { accounts: [{
      type: 'oauth', provider: 'codex', name: 'other', accountUuid: 'other', enabled: true, quota: {},
      cycles: { wk: [{ ...cloudWeek(2), owned: true }, { ...cloudWeek(3), owned }] }, open: {} }] } });
    const [row] = am.capacityRows([0, 1]);
    assert.equal(row.group.length, 2);
    const report = capacityReport(am, row, 'wk');
    assert.equal(report.stats.n, owned ? 2 : 1);
    assert.equal(report.weeklyTokens, 8e9);
    assert.match(codex(page(am)), owned ? /2\*(?!†)/ : /1\*†/);
  }
  const aliases = new AccountManager(['one', 'two'].map(name => ({ name, type: 'oauth', accountUuid: 'same' })), 0.9);
  for (const i of [0, 1]) {
    aliases.accrueCapacity(i, { input: 4e9 }, now - week);
    aliases.capacity.closeCycle(aliases.accounts[i].name, 'wk', now, { resetAt: now, finalUtilization: 1 });
  }
  const [row] = aliases.capacityRows([0, 1]);
  assert.equal(capacityReport(aliases, row, 'wk').weeklyTokens, 8e9);
  const payload = aliases.capacity.serialize();
  payload.accounts.two.wk.closed[0].owner = null;
  aliases.restoreCapacityState(payload);
  assert.equal(capacityReport(aliases, row, 'wk').stats, null);
});

test('a full linked export bounds every source without trimming placement or a short export', () => {
  const recent = Array.from({ length: 12 }, (_, i) => ({ ...cloudWeek(i - 8), owned: true }));
  const { am, report, placement } = sharedWeeks(recent, 30);
  assert.equal(report.stats.n, 12);
  assert.equal(report.stats.avg, 8e9);
  assert.equal(placement, 4e9, 'the placement median still includes all 30 weeks');
  assert.match(codex(page(am)), /12\*†/);
  assert.equal(sharedWeeks(recent.slice(1), 30).report.stats.n, 30, 'an uncapped link need not have used earlier weeks');
  const sessions = mirror([], null, [{ name: 'early', type: 'oauth', provider: 'codex', accountUuid: 'other' }]);
  const five = 5 * 3600e3;
  sessions.accrueCapacity(0, { input: 1e8 }, now - 51 * five);
  sessions.capacity.closeCycle('early', 'ses', now - 50 * five, { finalUtilization: 1 });
  sessions.accounts[1].remoteCycles.ses = Array.from({ length: 50 }, (_, i) => ({ ...cycle, owned: true,
    startedAt: now - (50 - i) * five, endedAt: now - (49 - i) * five }));
  const sessionReport = capacityReport(sessions, sessions.capacityRows([0, 1])[0], 'ses');
  assert.equal(sessionReport.stats.n, 50, 'ledger retention is tighter than the 60-session export');
  assert.equal(sessionReport.withheld, true);
  const two = mirror(recent, null);
  two.syncRemoteMirrors({ name: 'second', lastOkAt: now, status: { accounts: [{
    type: 'oauth', provider: 'codex', name: 'other', accountUuid: 'other', enabled: true, quota: {},
    cycles: { wk: [{ ...cloudWeek(-9), owned: true }, ...recent.slice(0, 11)] }, open: {} }] } });
  const [row] = two.capacityRows([0, 1]);
  assert.equal(capacityReport(two, row, 'wk').stats.n, 12, 'an older linked contribution is withheld too');
});

const capacityOwned = (am, i) => {
  const c = am.capacity.closedCycles(am.accounts[i].name, 'wk')[0];
  return am.capacityOwnedBy(am.accounts[i], c);
};

test('a contributor the report cannot pair withholds the window: an open snapshot, an older axis, a moved ledger', () => {
  const thisWeek = cloudWeek(3);   // ends now, at the same reset as the laptop's week below
  const link = (am, cycles, open = {}) => {
    am.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
      type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'u1', enabled: true, quota: {}, cycles: { wk: cycles }, open }] } });
    return am;
  };
  const local = () => {
    const am = new AccountManager([{ name: 'local', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
    am.accrueCapacity(0, { input: 3e8 }, now - week);
    am.capacity.closeCycle('local', 'wk', now, { resetAt: now, finalUtilization: 1 });
    return am;
  };
  // [rows, withheld, unproven, n, last, merged]
  const read = am => {
    const rows = am.capacityRows(am.accounts.map(x => x.index));
    const r = capacityReport(am, rows[0], 'wk');
    return [rows.length, r.withheld, r.unproven, r.stats?.n ?? null, r.stats?.last ?? null, r.stats?.mergedCount ?? null];
  };
  // Control: both halves proven, so the week is whole.
  assert.deepEqual(read(link(local(), [{ ...thisWeek, tokens: 7e8, owned: true }])), [1, false, false, 1, 1e9, 1]);
  // The linked pool has not sent this week yet, but its open window used it.
  assert.deepEqual(read(link(local(), [], { wk: { startedAt: now - week, windowStartedAt: now - week, tokensSoFar: 7e8,
    peakUtilization: 0.99, disabledDuring: false, peakReset: false, owned: true } })), [1, true, false, null, null, null]);
  // An older pool counts tokens on the earlier axis; the two cannot be summed.
  for (const owned of [true, false]) {
    assert.deepEqual(read(link(local(), [{ ...thisWeek, tokens: 7e8, axis: 'io', owned }])), [1, true, false, null, null, null], `io axis, owned ${owned}`);
  }
  // The laptop account moved to the pool: its ledger keeps the pool's name and no row holds it.
  const movedLedger = () => {
    const am = new AccountManager([{ name: 'shared', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
    am.accrueCapacity(0, { input: 4e9 }, now - week);
    am.capacity.closeCycle('shared', 'wk', now, { resetAt: now, finalUtilization: 1 });
    return am;
  };
  const moved = movedLedger();
  const saved = moved.capacity.serialize();
  moved.removeAccount(0);
  assert.deepEqual(read(link(moved, [{ ...thisWeek, owned: true }])), [1, false, false, 1, 8e9, 1], 'the owner stamp proves the moved ledger');
  // Unstamped, a name bound to this identity still proves it; bound to nobody, it is unproven.
  const unstamped = JSON.parse(JSON.stringify(saved));
  delete unstamped.accounts.shared.wk.closed[0].owner;
  const bound = new AccountManager([], 0.9);
  bound.restoreCapacityState(JSON.parse(JSON.stringify(unstamped)));
  assert.deepEqual(read(link(bound, [{ ...thisWeek, owned: true }])), [1, false, false, 1, 8e9, 1]);
  delete unstamped.accounts.shared.identity;
  const unbound = new AccountManager([], 0.9);
  unbound.restoreCapacityState(unstamped);
  assert.equal(unbound.capacity.identityOf('shared'), 'unattributed', 'precondition: nobody owns the moved ledger');
  assert.deepEqual(read(link(unbound, [{ ...thisWeek, owned: true }])), [1, true, true, null, null, null]);
  // A login without an organization, once the user has two, could be either subscription's.
  const orgs = new AccountManager([], 0.9);
  orgs.restoreCapacityState(JSON.parse(JSON.stringify(saved)));
  orgs.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [
    { type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'u1', organizationUuid: 'org-a', enabled: true, quota: {},
      cycles: { wk: [{ ...thisWeek, owned: true }] }, open: {} },
    { type: 'oauth', provider: 'codex', name: 'other', accountUuid: 'u1', organizationUuid: 'org-b', enabled: true, quota: {},
      cycles: { wk: [{ ...thisWeek, tokens: 7e9, owned: true }] }, open: {} }] } });
  const byOrg = orgs.capacityRows(orgs.accounts.map(x => x.index)).map(r => capacityReport(orgs, r, 'wk'));
  assert.deepEqual(byOrg.map(r => [r.withheld, r.stats?.last ?? null]), [[true, null], [false, 7e9]], 'neither subscription claims the bare login');
  // A native Codex login is keyed by its user and workspace, both of which the pool reports.
  const native = new AccountManager([{ name: 'shared', type: 'oauth', provider: 'codex', codexAuth: 'native',
    accountUuid: 'user-1', codexAccountId: 'ws-1', organizationUuid: 'ws-1', accessToken: 'synthetic' }], 0.9);
  native.accrueCapacity(0, { input: 2e9 }, now - week);
  native.capacity.closeCycle('shared', 'wk', now, { resetAt: now, finalUtilization: 1 });
  native.removeAccount(0);
  native.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{ type: 'oauth', provider: 'codex', name: 'shared',
    accountUuid: 'user-1', organizationUuid: 'ws-1', enabled: true, quota: {}, cycles: { wk: [{ ...thisWeek, owned: true }] }, open: {} }] } });
  assert.deepEqual(read(native), [1, false, false, 1, 6e9, 1]);
  // An unrelated account that once had the pool's name used its own quota: the pool's week is whole.
  const namesake = new AccountManager([{ name: 'shared', type: 'oauth', provider: 'codex', accountUuid: 'someone-else' }], 0.9);
  namesake.accrueCapacity(0, { input: 4e9 }, now - week);
  namesake.capacity.closeCycle('shared', 'wk', now, { resetAt: now, finalUtilization: 1 });
  namesake.removeAccount(0);
  assert.deepEqual(read(link(namesake, [{ ...thisWeek, owned: true }])), [1, false, false, 1, 4e9, 0]);
  // Only the current holder guard separates this ambiguous ledger from the mirror.
  const holder = link(new AccountManager([{ name: 'shared', type: 'oauth', accountUuid: 'other-user' }], 0.9), []);
  holder.accrueCapacity(0, { input: 4e9 }, now - week);
  holder.capacity.closeCycle('shared', 'wk', now, { resetAt: now, finalUtilization: 1 });
  const heldState = holder.capacity.serialize();
  heldState.accounts.shared.wk.closed[0].owner = null;
  holder.restoreCapacityState(heldState);
  link(holder, [{ ...thisWeek, owned: true }]);
  const pool = capacityReport(holder, holder.capacityRows([0, 1]).find(r => r.group.includes(1)), 'wk');
  assert.deepEqual([pool.withheld, pool.unproven, pool.stats?.last], [false, false, 4e9]);
  // An owner that cannot be resolved is unknown, never another account's: the week is withheld,
  // not shown from one half.
  const orgLedger = new AccountManager([{ name: 'shared', type: 'oauth', provider: 'codex', accountUuid: 'u1', organizationUuid: 'org-1' }], 0.9);
  orgLedger.accrueCapacity(0, { input: 3e8 }, now - week);
  orgLedger.capacity.closeCycle('shared', 'wk', now, { resetAt: now, finalUtilization: 1 });
  const orgStamp = orgLedger.capacity.closedCycles('shared', 'wk')[0].owner;
  assert.equal(JSON.parse(orgStamp)[1], 'uuid:u1:org-1', 'precondition: stamped with its organization');
  orgLedger.removeAccount(0);
  // The pool reports the same login without an organization: it cannot vouch for that stamp,
  // and cannot disprove it either.
  const orgless = link(orgLedger, [{ ...thisWeek, owned: true }]);
  assert.deepEqual(read(orgless), [1, true, true, null, null, null]);
  // A window stamped before the organization was known, once the user has two here.
  const lateOrg = new AccountManager([{ name: 'same', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
  lateOrg.accrueCapacity(0, { input: 3e8 }, now - week);
  lateOrg.capacity.closeCycle('same', 'wk', now, { resetAt: now, finalUtilization: 1 });
  assert.equal(JSON.parse(lateOrg.capacity.closedCycles('same', 'wk')[0].owner)[1], 'uuid:u1', 'precondition: the bare form');
  lateOrg.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [
    { type: 'oauth', provider: 'codex', name: 'a', accountUuid: 'u1', organizationUuid: 'org-a', enabled: true, quota: {}, cycles: { wk: [] }, open: {} },
    { type: 'oauth', provider: 'codex', name: 'b', accountUuid: 'u1', organizationUuid: 'org-b', enabled: true, quota: {},
      cycles: { wk: [{ ...thisWeek, tokens: 7e8, owned: true }] }, open: {} }] } });
  lateOrg.accounts[0].organizationUuid = 'org-b';
  const learned = lateOrg.capacityRows(lateOrg.accounts.map(x => x.index)).find(r => r.group.includes(0));
  assert.equal(capacityOwned(lateOrg, 0), false, 'precondition: the bare stamp no longer proves this window');
  assert.equal(capacityReport(lateOrg, learned, 'wk').withheld, true, 'so the week is withheld, not shown from one half');
  assert.equal(capacityReport(lateOrg, learned, 'wk').stats?.last ?? null, null);
  assert.equal(Math.round(lateOrg.capacityTank(learned.index, 'wk').last / 1e6), 1000, 'placement still sees both halves');
  // An api-key account moved to the pool: the pool sends no identity for it at all.
  const keyLedger = new AccountManager([{ name: 'shared', type: 'apikey', apiKey: 'fixture-key', provider: 'anthropic' }], 0.9);
  keyLedger.accrueCapacity(0, { input: 3e8 }, now - week);
  keyLedger.capacity.closeCycle('shared', 'wk', now, { resetAt: now, finalUtilization: 1 });
  keyLedger.removeAccount(0);
  assert.equal(keyLedger.capacity.closedCycles('shared', 'wk')[0].tokens, 3e8, 'the laptop history survived removal');
  keyLedger.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{ type: 'apikey', provider: 'anthropic',
    name: 'shared', enabled: true, quota: {}, cycles: { wk: [{ ...thisWeek, owned: true }] }, open: {} }] } });
  assert.equal(keyLedger.capacityIdentity(keyLedger.accounts[0]), null, 'precondition: nothing to match on');
  const fromKey = capacityReport(keyLedger, keyLedger.capacityRows([0])[0], 'wk');
  assert.deepEqual([fromKey.withheld, fromKey.unproven, fromKey.stats?.last ?? null], [true, true, null]);
  // A moved ledger's week still open when the row went is use the pool's closed week cannot pair.
  const left = new AccountManager([{ name: 'shared', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
  left.accrueCapacity(0, { input: 2e9 }, now - week + 3600e3);
  left.removeAccount(0);
  assert.deepEqual(read(link(left, [{ ...thisWeek, owned: true }])), [1, true, false, null, null, null]);
  // A window opened after the reset is the next week: it leaves this week alone.
  const own = local();
  own.accrueCapacity(0, { input: 1e9 }, now + 60e3);
  assert.deepEqual(read(own), [1, false, false, 1, 3e8, 0]);
  const both = link(local(), [{ ...thisWeek, owned: true }]);
  both.accrueCapacity(0, { input: 1e9 }, now + 60e3);
  assert.deepEqual(read(both), [1, false, false, 1, 4.3e9, 1]);
});

test('a workspace learned later never takes the history saved before it', () => {
  const account = organizationUuid => ({ type: 'oauth', provider: 'codex', name: 'work', accountUuid: 'user', organizationUuid });
  const make = extra => {
    const am = new AccountManager([{ ...account(null), ...extra }], 0.9);
    am.accrueCapacity(0, { input: 3e8 }, now - week);
    am.capacity.closeCycle('work', 'wk', now, { resetAt: now, finalUtilization: 1 });
    return am;
  };
  const read = am => {
    const before = am.capacity.serialize();
    const rows = am.capacityRows(am.accounts.map(x => x.index));
    assert.equal(rows.length, 1);
    const r = capacityReport(am, rows[0], 'wk');
    page(am);
    assert.deepEqual(am.capacity.serialize(), before, 'rendering does not assign a cache owner');
    am.getStatus();
    assert.deepEqual(am.capacity.serialize(), before, 'status export is read-only too');
    return r;
  };
  // While no workspace is known for this user anywhere, the window counts.
  assert.equal(read(make()).stats?.last, 3e8);
  const native = make({ organizationUuid: 'first', codexAuth: 'native', codexAccountId: 'first' });
  native.removeAccount(0);
  native.addAccount(account('first'));
  assert.equal(read(native).stats?.last, 3e8, 'the same workspace keeps its native history');
  assert.equal(native.getStatus().accounts[0].cycles.wk[0].owned, true);
  // A workspace learned afterwards can never take what was saved before it.
  for (const org of ['first', 'second']) {
    const am = make();
    am.accounts[0].organizationUuid = org;
    const r = read(am);
    assert.deepEqual([r.withheld, r.unproven, r.stats?.last ?? null], [true, true, null], `learned ${org}`);
    assert.equal(Math.round(am.capacityTank(0, 'wk').last / 1e6), 300, 'placement still sees the window');
    // Saved that way and restored beside a mirror of either workspace.
    const saved = am.capacity.serialize();
    for (const mirrorOrg of ['first', 'second']) {
      const moved = new AccountManager([], 0.9);
      moved.restoreCapacityState(structuredClone(saved));
      moved.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
        ...account(mirrorOrg), enabled: true, quota: {}, cycles: { wk: [{ ...cloudWeek(3), owned: true, tokens: 7e8 }] }, open: {},
      }] } });
      const shared = capacityReport(moved, moved.capacityRows(moved.accounts.map(x => x.index))[0], 'wk');
      assert.deepEqual([shared.withheld, shared.stats?.last ?? null], [true, null],
        `restored with workspace ${mirrorOrg}: an unproven part of the same week withholds it`);
    }
  }
  // A later week measured with the workspace known counts on its own.
  const later = new AccountManager([account(null)], 0.9);
  later.accrueCapacity(0, { input: 3e8 }, now - 3 * week);
  later.capacity.closeCycle('work', 'wk', now - 2 * week, { resetAt: now - 2 * week, finalUtilization: 1 });
  later.accounts[0].organizationUuid = 'first';
  later.accrueCapacity(0, { input: 5e8 }, now - week);
  later.capacity.closeCycle('work', 'wk', now, { resetAt: now, finalUtilization: 1 });
  const grown = read(later);
  assert.equal(grown.stats?.last, 5e8, 'the first qualified week counts');
  assert.equal(grown.stats.n, 1);
  assert.equal(grown.withheld, true, 'the older unproven week still explains its exclusion');
});

test('a sender cannot certify a workspace it does not identify on the link', () => {
  const make = (name, organizationUuid, tokens) => {
    const am = new AccountManager([{ type: 'oauth', provider: 'codex', name, accountUuid: 'user', organizationUuid }], 0.9);
    am.accrueCapacity(0, { input: tokens }, now - week);
    am.capacity.closeCycle(name, 'wk', now, { resetAt: now, finalUtilization: 1 });
    return am;
  };
  const sender = make('sender', 'first', 3e8);
  const qualified = sender.getStatus();
  assert.equal(qualified.accounts[0].cycles.wk[0].owned, true);
  sender.accounts[0].organizationUuid = null;
  sender.syncRemoteMirrors({ name: 'sibling', lastOkAt: now, status: make('sibling', 'first', 1).getStatus() });
  const before = sender.capacity.serialize();
  const unknown = sender.getStatus();
  assert.deepEqual(sender.capacity.serialize(), before);
  assert.equal(unknown.accounts[0].organizationUuid, null);
  assert.equal(unknown.accounts[0].cycles.wk[0].owned, false);
  assert.equal(unknown.accounts[0].open.ses.owned, false);
  const receive = (org, status) => {
    const am = make('viewer', org, 7e8);
    am.syncRemoteMirrors({ name: 'sender', lastOkAt: now, status });
    return am.capacityRows(am.accounts.map(a => a.index)).map(r => capacityReport(am, r, 'wk'));
  };
  for (const org of ['first', 'second']) {
    const rows = receive(org, unknown);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stats, null);
    assert.equal(rows[0].unproven, true);
  }
  assert.deepEqual(receive('first', qualified).map(r => r.stats.last), [1e9]);
  assert.deepEqual(receive('second', qualified).map(r => r.stats.last).sort((a, b) => a - b), [3e8, 7e8]);
});

test('a link that names no workspace proves nothing once a workspace is known here', t => {
  const make = (name, organizationUuid, tokens) => {
    const am = new AccountManager([{ type: 'oauth', provider: 'codex', name, accountUuid: 'user', organizationUuid }], 0.9);
    am.accrueCapacity(0, { input: tokens }, now - week);
    am.capacity.closeCycle(name, 'wk', now, { resetAt: now, finalUtilization: 1 });
    return am;
  };
  const status = make('sender', null, 3e8).getStatus();
  assert.equal(status.accounts[0].cycles.wk[0].owned, true, 'precondition: no workspace anywhere on the sender');
  const view = org => {
    const am = make('viewer', org, 7e8);
    am.syncRemoteMirrors({ name: 'sender', lastOkAt: now, status });
    return am.capacityRows(am.accounts.map(a => a.index)).map(r => capacityReport(am, r, 'wk'));
  };
  const known = view('second');
  assert.equal(known.length, 1, 'precondition: grouped with the only known workspace');
  assert.deepEqual([known[0].withheld, known[0].stats?.last ?? null], [true, null]);
  assert.deepEqual(view(null).map(r => r.stats?.last), [1e9], 'with no workspace here the claim still counts');
  // Its plan entry is not that workspace's price either.
  const dir = mkdtempSync(join(tmpdir(), 'capacity-terms-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const linked = join(dir, 'linked.json'), local = join(dir, 'local.json');
  writeFileSync(linked, JSON.stringify([{ vendor: 'codex', account: 'sender', subscriptions: [{ currency: 'USD', cycle: 'monthly', price: 100 }] }]), { mode: 0o600 });
  writeFileSync(local, JSON.stringify([{ vendor: 'codex', account: 'viewer', subscriptions: [{ currency: 'USD', cycle: 'monthly', price: 200 }] }]), { mode: 0o600 });
  const am = make('viewer', 'second', 7e8);
  am.syncRemoteMirrors({ name: 'sender', lastOkAt: now, status });
  assert.match(codex(page(am, { ui: { subscriptionRegistries: [{ file: linked, pool: 'sender' }, { file: local }] } })), /\$200\/mo/);
});

test('history saved without a workspace stays unproven once any workspace is known', () => {
  const user = (name, organizationUuid = null) => ({ type: 'oauth', provider: 'codex', name, accountUuid: 'user', organizationUuid });
  const accrue = (am, i, tokens) => {
    am.accrueCapacity(i, { input: tokens }, now - week);
    am.capacity.closeCycle(am.accounts[i].name, 'wk', now, { resetAt: now, finalUtilization: 1 });
  };
  const read = am => am.capacityRows(am.accounts.map(a => a.index)).map(r => {
    const x = capacityReport(am, r, 'wk');
    return [r.group.map(i => am.accounts[i].name).join('+'), x.withheld, x.stats?.last ?? null];
  });
  // A known sibling may supply the placement cache key, but not the usage or bill.
  const firstUse = new AccountManager([user('a'), user('b', 'second')], 0.9);
  firstUse.accounts[0].plan = { priceUsd: 100, billingMonths: 1 };
  accrue(firstUse, 0, 3e8);
  assert.equal(JSON.parse(firstUse.capacity.closedCycles('a', 'wk')[0].owner)[1], 'uuid:user');
  assert.equal(capacityReport(firstUse, firstUse.capacityRows([0, 1])[0], 'wk').unproven, true);
  assert.doesNotMatch(codex(page(firstUse)), /\$100\/mo/);
  // The same login later learns its workspace: the earlier week stays unproven, in any order.
  for (const order of [[0, 1], [1, 0]]) {
    const am = new AccountManager([user('a'), user('b')], 0.9);
    accrue(am, 0, 3e8);
    accrue(am, 1, 5e8);
    for (const i of order) am.accounts[i].organizationUuid = i ? 'second' : 'first';
    const saved = am.capacity.serialize();
    assert.deepEqual(['a', 'b'].map(n => JSON.parse(saved.accounts[n].identity)[1]), ['uuid:user', 'uuid:user'],
      'a binding records the first holder, never a workspace learned later');
    // Each row shows only the windows measured after its workspace was known.
    assert.deepEqual(read(am).map(([, withheld, last]) => [withheld, last]), [[true, null], [true, null]]);
    const restart = new AccountManager([user('a', 'first'), user('b', 'second')], 0.9);
    restart.restoreCapacityState(structuredClone(saved));
    assert.deepEqual(read(restart).map(r => r[2]), [null, null], 'a restart does not resolve it either');
  }
  // Once any workspace of the user is known here, workspace-less usage is unproven.
  const single = new AccountManager([user('a'), user('b')], 0.9);
  accrue(single, 0, 3e8);
  assert.deepEqual(read(single), [['a+b', false, 3e8]], 'precondition: no workspace anywhere');
  single.accounts[1].organizationUuid = 'second';
  assert.deepEqual(read(single), [['a+b', true, null]]);
  // A replacement that has a workspace never takes the name's workspace-less history.
  const reused = new AccountManager([user('a')], 0.9);
  accrue(reused, 0, 3e8);
  reused.removeAccount(0);
  reused.addAccount(user('a', 'second'));
  assert.equal(capacityOwned(reused, 0), false, 'a new local login is not a workspace discovery');
  // Another login added before this one resolves never takes its history.
  const added = new AccountManager([user('a')], 0.9);
  accrue(added, 0, 3e8);
  added.addAccount(user('b', 'second'));
  assert.equal(JSON.parse(added.capacity.serialize().accounts.a.identity)[1], 'uuid:user', 'precondition: still unresolved');
  assert.deepEqual(read(added), [['a+b', true, null]], 'withheld in either order');
});

test('link-specific prices are reconciled independently of mirror order', t => {
  const one = registry(t, [{ currency: 'USD', cycle: 'monthly', price: 100 }], 'one');
  const two = registry(t, [{ currency: 'USD', cycle: 'monthly', price: 200 }], 'two');
  const both = { ui: { subscriptionRegistries: [...one.ui.subscriptionRegistries, ...two.ui.subscriptionRegistries] } };
  for (const order of [['one', 'two'], ['two', 'one']]) {
    const am = new AccountManager([], 0.9);
    for (const name of order) am.syncRemoteMirrors({ name, lastOkAt: now, status: { accounts: [{
      type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'user', organizationUuid: 'org', enabled: true,
      quota: {}, cycles: { wk: [{ ...cloudWeek(3), owned: true }] }, open: {},
    }] } });
    assert.equal(am.capacityRows([0, 1])[0].group.length, 2);
    assert.match(codex(page(am, two)), /\$200\/mo/);
    assert.match(codex(page(am, both)), /Multiple plans.*--\s*$/);
  }
  // A link entry without a price cannot price the row, but a compatible local term still can.
  const cadence = registry(t, [{ cycle: 'monthly' }], 'one');
  const own = registry(t, [{ currency: 'USD', cycle: 'monthly', price: 150 }]);
  const am = new AccountManager([{ type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'user', organizationUuid: 'org' }], 0.9);
  am.syncRemoteMirrors({ name: 'one', lastOkAt: now, status: { accounts: [{ type: 'oauth', provider: 'codex', name: 'shared',
    accountUuid: 'user', organizationUuid: 'org', enabled: true, quota: {}, cycles: { wk: [] }, open: {} }] } });
  const terms = { ui: { subscriptionRegistries: [...cadence.ui.subscriptionRegistries, { file: own.ui.subscriptionRegistries[0].file }] } };
  assert.match(codex(page(am, terms)), /\$150\/mo/);
});

test('compatible alias metadata does not hide a verified price or pick a tier by order', t => {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-terms-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'terms.json');
  writeFileSync(file, JSON.stringify(['a', 'b'].map(account => ({ account, vendor: 'codex',
    subscriptions: [{ currency: 'USD', cycle: 'monthly', price: account === 'a' ? 100 : null }] }))), { mode: 0o600 });
  for (const names of [['a', 'b'], ['b', 'a']]) {
    const am = new AccountManager(names.map(name => ({ name, type: 'oauth', provider: 'codex', accountUuid: 'u',
      plan: { tier: name === 'a' ? 'Demo' : null, priceUsd: 100, billingMonths: 1 } })), 0.9);
    assert.match(codex(page(am)), /Demo M \$100\/mo/);
    assert.match(codex(page(am, { ui: { subscriptionRegistries: [{ file }] } })), /Demo M \$100\/mo/);
  }
});

test('a reused login name never credits workspace-less usage to a retired workspace', () => {
  const user = (name, organizationUuid = null) => ({ type: 'oauth', provider: 'codex', name, accountUuid: 'user', organizationUuid });
  const close = (am, i, at) => am.capacity.closeCycle(am.accounts[i].name, 'wk', at, { resetAt: at, finalUtilization: 1 });
  const last = am => am.capacityRows(am.accounts.map(a => a.index)).map(r => capacityReport(am, r, 'wk').stats?.last ?? null);
  // A qualified login is replaced, under the same name, by one that has not learned its
  // workspace yet. The replacement's own usage is never credited to the retired workspace.
  for (const predecessor of ['first', null]) {
    const am = new AccountManager([user('a', predecessor)], 0.9);
    am.accrueCapacity(0, { input: 3e8 }, now - 3 * week);
    close(am, 0, now - 2 * week);
    am.removeAccount(0);
    am.addAccount(user('a'));
    am.accrueCapacity(0, { input: 5e8 }, now - week);
    close(am, 0, now);
    // Restored beside a workspace-less login of the same name. After a qualified
    // predecessor the name is bound to its workspace, so nothing counts. After a
    // workspace-less one the two logins cannot be told apart, and both weeks count.
    const restored = new AccountManager([user('a')], 0.9);
    restored.restoreCapacityState(structuredClone(am.capacity.serialize()));
    assert.equal(capacityOwned(restored, 0), predecessor === null);
    assert.deepEqual(last(restored), predecessor ? [null] : [5e8]);
    am.removeAccount(0);
    am.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: { accounts: [{
      ...user('a', 'first'), enabled: true, quota: {}, cycles: { wk: [] }, open: {},
    }] } });
    assert.deepEqual(last(am), predecessor === 'first' ? [3e8] : [null], 'only the retired workspace\'s own proven week');
  }
});

test('one viewer reads a verified copy of a slot it first mirrored without a workspace', () => {
  const user = (name, organizationUuid = null, uuid = 'user') => ({ type: 'oauth', provider: 'codex', name, accountUuid: uuid, organizationUuid });
  const weekOpen = { startedAt: now - 3600e3, windowStartedAt: now - 3600e3, tokensSoFar: 1e9, disabledDuring: false, peakReset: false, owned: true };
  const snapshot = (organizationUuid, extra = []) => ({ accounts: [...extra, { ...user('s', organizationUuid), enabled: true, quota: {},
    cycles: { wk: [1, 2].map(k => ({ ...cloudWeek(k), owned: true })) }, open: { wk: weekOpen } }] });
  const read = am => am.capacityRows(am.accounts.map(a => a.index)).map(r => { const x = capacityReport(am, r, 'wk');
    return [x.stats?.last ?? null, x.stats?.n ?? 0, x.withheld]; });
  // The viewer mirrors an unqualified slot, then the same slot once its login has a workspace.
  for (const polls of [['bare', 'org'], ['org', 'bare']]) {
    const viewer = new AccountManager([user('local', 'first')], 0.9);
    for (const link of polls) viewer.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot(link === 'org' ? 'first' : null) });
    assert.equal(viewer.accounts.filter(a => a.remote).length, 2, 'precondition: the earlier mirror stays, disabled');
    const fresh = new AccountManager([user('local', 'first')], 0.9);
    fresh.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot(polls.at(-1) === 'org' ? 'first' : null) });
    assert.deepEqual(read(viewer), read(fresh), `polls ${polls}: the long-lived viewer reads like a fresh one`);
    if (polls[1] === 'org') assert.deepEqual(read(viewer), [[4e9, 2, false]], 'the stale unproven snapshot no longer outvotes the verified copy');
  }
  // A link that goes down disables every mirror at once: none is superseded then.
  const down = new AccountManager([user('local', 'first')], 0.9);
  down.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot(null) });
  down.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('first') });
  down.syncRemoteMirrors({ name: 'pool', lastOkAt: now, lastError: 'unreachable', status: null });
  assert.ok(down.accounts.filter(a => a.remote).every(a => a.enabled === false && !down.supersededMirror(a)), 'a down link supersedes nothing');
  // Independent linked sources of the same account are never read as each other's supersession.
  const two = new AccountManager([], 0.9);
  for (const link of ['west', 'east']) two.syncRemoteMirrors({ name: link, lastOkAt: now, status: snapshot('first') });
  assert.ok(two.accounts.filter(a => a.remote).every(a => !two.supersededMirror(a)));
  // A second login on the same link stops being reported. The remaining login is not its
  // supersession: that needs the same slot name and the same login.
  const slots = new AccountManager([], 0.9);
  const other = { ...user('other', 'first', 'other'), enabled: true, quota: {}, cycles: { wk: [] }, open: {} };
  slots.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('first', [other]) });
  slots.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('first') });
  assert.deepEqual(slots.accounts.filter(a => a.remote).map(a => [a.remote.remoteName, a.enabled, slots.supersededMirror(a)]).sort(),
    [['other', false, false], ['s', true, false]], 'a login that left the link keeps its own last snapshot');
});

test('a slot name reused for another login does not supersede the first account\'s mirror', () => {
  const user = (name, uuid, organizationUuid) => ({ type: 'oauth', provider: 'codex', name, accountUuid: uuid, organizationUuid });
  const read = am => am.capacityRows(am.accounts.map(a => a.index)).map(r => { const x = capacityReport(am, r, 'wk');
    return [r.group.map(i => am.accounts[i].accountUuid || am.accounts[i].remoteUuid).join('+'), x.stats?.last ?? null, x.withheld]; });
  const snapshot = (uuid, organizationUuid) => ({ accounts: [{ ...user('s', uuid, organizationUuid), enabled: true, quota: {},
    cycles: { wk: [1, 2].map(k => ({ ...cloudWeek(k), owned: true })) }, open: {} }] });
  // This laptop used 4B of each week; the cloud used the other 4B of the same weeks (100% full).
  const am = new AccountManager([user('work', 'A', 'org-a')], 0.9);
  for (const k of [1, 2]) {
    am.accrueCapacity(0, { input: 4e9 }, now - (4 - k) * week);
    am.capacity.closeCycle('work', 'wk', now - (3 - k) * week, { resetAt: now - (3 - k) * week, finalUtilization: 1 });
  }
  am.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('A', 'org-a') });
  assert.deepEqual(read(am), [['A+A', 8e9, false]], 'one account seen from two pools: the whole tank');
  // The link now reports ANOTHER user under the same slot name.
  am.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('B', 'org-b') });
  assert.equal(am.accounts.filter(a => a.remote).length, 2, 'precondition: the first account\'s mirror stays, disabled');
  assert.ok(am.accounts.every(a => !am.supersededMirror(a)), 'another login under the same name supersedes nothing');
  assert.deepEqual(read(am).sort(), [['A+A', 8e9, false], ['B', 4e9, false]],
    'the first account keeps its linked half: never shown at half size, never lost');
  // The same login learning its workspace is still superseded (the case the rule exists for).
  const learned = new AccountManager([user('work', 'A', 'org-a')], 0.9);
  for (const k of [1, 2]) {
    learned.accrueCapacity(0, { input: 4e9 }, now - (4 - k) * week);
    learned.capacity.closeCycle('work', 'wk', now - (3 - k) * week, { resetAt: now - (3 - k) * week, finalUtilization: 1 });
  }
  learned.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('A', null) });
  learned.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('A', 'org-a') });
  assert.equal(learned.accounts.filter(a => learned.supersededMirror(a)).length, 1, 'precondition: the stale copy is superseded');
  assert.deepEqual(read(learned), [['A+A+A', 8e9, false]]);
  // The first login has NO workspace either when the other login takes the slot: its mirror
  // is workspace-less and disabled, exactly like a superseded one, and must still count.
  const bare = new AccountManager([user('work', 'A', null)], .9);
  for (const k of [1, 2]) {
    bare.accrueCapacity(0, { input: 4e9 }, now - (4 - k) * week);
    bare.capacity.closeCycle('work', 'wk', now - (3 - k) * week, { resetAt: now - (3 - k) * week, finalUtilization: 1 });
  }
  bare.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('A', null) });
  bare.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('B', null) });
  assert.equal(bare.accounts.filter(a => bare.supersededMirror(a)).length, 0, 'another workspace-less login supersedes nothing');
  assert.deepEqual(read(bare).sort(), [['A+A', 8e9, false], ['B', 4e9, false]], 'each account keeps its own linked half');
  // Reverse: the proven copy arrives first, then an older worker answers without the workspace
  // and exports no week of its own. The proven weeks still count.
  const reverse = new AccountManager([user('work', 'A', 'org-a')], .9);
  reverse.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: snapshot('A', 'org-a') });
  reverse.syncRemoteMirrors({ name: 'pool', lastOkAt: now, status: { accounts: [{ ...user('s', 'A', null), enabled: true, quota: {}, cycles: { wk: [] }, open: {} }] } });
  assert.equal(reverse.accounts.filter(a => reverse.supersededMirror(a)).length, 0, 'the proven copy is never the superseded one');
  const kept = capacityReport(reverse, reverse.capacityRows(reverse.accounts.map(a => a.index))[0], 'wk');
  assert.deepEqual([kept.stats?.last, kept.withheld], [4e9, false], 'its exported weeks still count');
});

test('a row reads its live window from a member that can prove it, in either order', () => {
  const user = (name, organizationUuid = null) => ({ type: 'oauth', provider: 'codex', name, accountUuid: 'user', organizationUuid });
  const proven = { startedAt: now - 3600e3, windowStartedAt: now - 3600e3, tokensSoFar: 2e9, peakUtilization: 0.5,
    samples: [{ t: now - 1000, tokens: 2e9, util: 0.5 }], disabledDuring: false, peakReset: false, owned: true };
  const read = order => {
    const am = new AccountManager([], 0.9);
    for (const link of order) am.syncRemoteMirrors({ name: link, lastOkAt: now, status: { accounts: [{
      ...user('s', link === 'org' ? 'first' : null), enabled: true, quota: link === 'org' ? { unified7d: 0.5 } : {},
      cycles: { wk: [] }, open: link === 'org' ? { wk: proven } : {},
    }] } });
    const r = capacityReport(am, am.capacityRows(am.accounts.map(a => a.index))[0], 'wk');
    return [r.current, r.used];
  };
  assert.deepEqual(read(['bare', 'org']), [4e9, 0.5]);
  assert.deepEqual(read(['org', 'bare']), [4e9, 0.5], 'the display order does not decide the reading');
  // Another member with unproven use of the same window still withholds the estimate.
  const shared = new AccountManager([], 0.9);
  shared.syncRemoteMirrors({ name: 'org', lastOkAt: now, status: { accounts: [{ ...user('s', 'first'), enabled: true, quota: { unified7d: 0.5 },
    cycles: { wk: [] }, open: { wk: proven } }] } });
  shared.syncRemoteMirrors({ name: 'bare', lastOkAt: now, status: { accounts: [{ ...user('s', null), enabled: true, quota: {},
    cycles: { wk: [] }, open: { wk: { ...proven, tokensSoFar: 9e8 } } }] } });
  const r = capacityReport(shared, shared.capacityRows(shared.accounts.map(a => a.index))[0], 'wk');
  assert.deepEqual([r.current, r.used], [null, 0.5], 'the percentage still shows, the estimate does not');
});

test('a partial registry row does not hide a complete plan entered for the account', t => {
  const account = { type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'user', organizationUuid: 'org' };
  const local = plan => new AccountManager([{ ...account, plan }], 0.9);
  const link = (am, name = 'one') => am.syncRemoteMirrors({ name, lastOkAt: now, status: { accounts: [{ ...account, enabled: true, quota: {}, cycles: { wk: [] }, open: {} }] } });
  // `registry` writes one private file and returns { ui }. No pool: a local account reads it.
  // With a pool: only that link's mirror reads it.
  const bare = rows => ({ file: registry(t, rows).ui.subscriptionRegistries[0].file });
  const linked = rows => registry(t, rows, 'one').ui.subscriptionRegistries[0];
  const files = (...entries) => ({ ui: { subscriptionRegistries: entries } });
  const complete = { priceUsd: 200, billingMonths: 1 };
  // The same LOCAL account holds a cadence-only registry row and a complete plan.
  assert.match(codex(page(local(complete), files(bare([{ cycle: 'monthly' }])))), /\$200\/mo/,
    'a registry row with only the billing period does not hide the plan');
  // A linked cadence-only row beside the local plan and a local cadence-only row.
  const both = local(complete);
  link(both);
  assert.match(codex(page(both, files(linked([{ cycle: 'monthly' }]), bare([{ cycle: 'monthly' }])))), /\$200\/mo/);
  // Two incomplete rows that agree are one plan, still incomplete: never a conflict.
  const cadenceOnly = local({ cadence: 'monthly' });
  assert.match(codex(page(cadenceOnly, files(bare([{ cycle: 'monthly' }]), bare([{ cycle: 'monthly' }])))), /monthly \?/,
    'two cadence-only rows merge into one incomplete plan');
  assert.match(codex(page(cadenceOnly, files(bare([{ cycle: 'monthly' }]), bare([{ cycle: 'quarterly' }])))), /Multiple plans/,
    'a differing billing period is a conflict');
  // A row that names a different price is a conflict, never merged.
  assert.match(codex(page(local(complete), files(bare([{ cycle: 'monthly', price: 150 }])))), /Multiple plans/, 'a differing fact stays a conflict');
  // A complete registry row and the plan agree: no conflict either.
  assert.match(codex(page(local(complete), files(bare([{ cycle: 'monthly', price: 200, currency: 'USD' }])))), /\$200\/mo/);
  // The linked member alone: a cadence-only entry stays incomplete, a complete one prices the row.
  const remote = new AccountManager([], 0.9);
  link(remote);
  assert.match(codex(page(remote, files(linked([{ cycle: 'monthly' }])))), /monthly \?/);
  assert.match(codex(page(remote, files(linked([{ cycle: 'monthly', price: 100, currency: 'USD' }])))), /\$100\/mo/);
  // A price is never assembled from two incomplete rows.
  const priceOnly = [{ cycle: 'monthly', price: 150 }];
  const currencyOnly = [{ cycle: 'monthly', currency: 'EUR' }];
  const unpriced = codex(page(local({ cadence: 'monthly' }), files(bare(priceOnly))));
  assert.match(unpriced, /monthly \?/, 'a price without a currency beside a cadence-only plan');
  assert.match(unpriced, /--\s*$/, 'nothing is priced');
  assert.match(codex(page(local(), files(bare(priceOnly), bare(currencyOnly)))), /monthly \?/,
    'a price-only row beside a currency-only row, in two sources, never makes €150/mo');
  assert.match(codex(page(local(), files(bare(currencyOnly), bare(priceOnly)))), /monthly \?/, 'in either order');
  // Several subscriptions in one source are several plans, whatever they hold.
  assert.match(codex(page(local(), files(bare([...priceOnly, ...currencyOnly])))), /Multiple plans/, 'two rows in one source');
  assert.match(codex(page(local(), files(bare([{ cycle: 'monthly', price: 100, currency: 'USD' }, { cycle: 'monthly', price: 100, currency: 'USD' }])))),
    /Multiple plans/, 'two seats at the same price');
  assert.match(codex(page(local(), files(bare([{ cycle: 'monthly', price: 100, currency: 'USD' }, { cycle: 'monthly' }])))),
    /Multiple plans/, 'a complete and a cadence-only subscription in one source');
});

test('a row with withheld weeks says why, beside a measured week or an unmeasurable one', () => {
  const make = (tokens, util) => {
    const am = new AccountManager([{ type: 'oauth', provider: 'codex', name: 'work', accountUuid: 'user' }], 0.9);
    am.accrueCapacity(0, { input: 3e8 }, now - 3 * week);
    am.capacity.closeCycle('work', 'wk', now - 2 * week, { resetAt: now - 2 * week, finalUtilization: 1 });
    // The workspace is learned now: the first week can never be credited to it.
    am.accounts[0].organizationUuid = 'first';
    am.accrueCapacity(0, { input: tokens }, now - week);
    am.capacity.closeCycle('work', 'wk', now, { resetAt: now, finalUtilization: util });
    return am;
  };
  const row = am => page(am).find(l => l.includes('work ')).replace(/\s+/g, ' ').trim();
  const legend = page(make(5e8, 1)).join('\n');
  assert.match(legend, /Unproven = owner not proven yet, or usage saved before the workspace was known/);
  assert.match(legend, /Weeks of an unproven owner count once it is\. The others never count/);
  // A measured week beside the withheld one: the value shows, the dagger marks the withholding.
  assert.match(row(make(5e8, 1)), /-- -- 500M 500M† 500M 1† --$/, 'the measured week shows with the withheld marker');
  // A kept week too weak to measure must not hide the withholding behind "no sample".
  const weak = make(1e8, 0.1);
  const report = capacityReport(weak, weak.capacityRows([0])[0], 'wk');
  assert.deepEqual([report.withheld, report.unproven, report.history.length, report.stats], [true, true, 1, null], 'precondition');
  assert.match(row(weak), /-- -- unproven --† -- -- --$/, 'the reason is named, and the dagger marks the withheld weeks');
  // A priced row with a wide recent median and a withheld week keeps the dagger, the recent
  // median and the price at every width down to 52 columns.
  const priced = new AccountManager([{ type: 'oauth', provider: 'codex', name: 'work', accountUuid: 'user', plan: { priceUsd: 200, billingMonths: 1 } }], 0.9);
  priced.accrueCapacity(0, { input: 3e8 }, now - 3 * week);
  priced.capacity.closeCycle('work', 'wk', now - 2 * week, { resetAt: now - 2 * week, finalUtilization: 1 });
  priced.accounts[0].organizationUuid = 'first';
  for (const k of [1, 2, 3]) {
    priced.accrueCapacity(0, { input: 1234e6 }, now - (4 - k) * week);
    priced.capacity.closeCycle('work', 'wk', now - (3 - k) * week, { resetAt: now - (3 - k) * week, finalUtilization: 0.9 });
  }
  for (const width of [80, 72, 64, 60, 52]) {
    const lines = page(priced, {}, width);
    const r = lines.find(l => l.startsWith('  ') && l.includes('work'));
    const header = lines.find(l => l.includes('Account'));
    assert.ok(r.includes('†'), `${width}: the withheld marker survives`);
    assert.ok(header.includes('Med-3'), `${width}: the price's basis survives`);
    assert.ok(header.includes('$/1M'), `${width}: the price column survives`);
    assert.ok(r.length <= width && header.length <= width, `${width}: nothing overflows`);
  }
});

// A renewal-quote mark is not a fact of the term, so it must survive the plan merge. It
// only matters where one member has nothing but incomplete quote rows and another member
// of the same row holds a complete quote at the same price: without the mark the two read
// as a conflict.
test('merged plan rows keep their renewal-quote mark', t => {
  const user = name => ({ type: 'oauth', provider: 'codex', name, accountUuid: 'user', organizationUuid: 'org' });
  // A private registry file for one account, without a pool unless one is given. (The shared
  // `registry` helper defaults to a link pool, which a local account never reads.)
  const file = (account, subscriptions, pool) => {
    const entry = { file: registry(t, subscriptions, pool, account).ui.subscriptionRegistries[0].file };
    return pool ? { ...entry, pool } : entry;
  };
  const files = (...entries) => ({ ui: { subscriptionRegistries: entries } });
  const plan = (price, currency) => ({ cycle: 'monthly', price, ...(currency ? { currency } : {}) });
  const quote = (price, currency) => ({ cycle: 'monthly', price, renew_price: 150, ...(currency ? { currency } : {}) });
  const cell = (am, entries) => codex(page(am, files(...entries)));
  const aliases = () => new AccountManager([user('a'), user('b')], 0.9);
  // Two local aliases of one identity: one holds two incomplete quote rows, the other a complete one.
  const merged = cell(aliases(), [file('a', [quote(80)]), file('a', [quote(90)]), file('b', [quote(100, 'USD')])]);
  assert.match(merged, /renews \$150\/mo/, 'the merged quote rows and the complete one are one plan');
  assert.doesNotMatch(merged, /Multiple plans/, 'a renewal quote is not a conflict with its own terms');
  // The same through a link: the mirror's two incomplete quote rows beside a local complete quote.
  const linked = new AccountManager([user('shared')], 0.9);
  linked.syncRemoteMirrors({ name: 'one', lastOkAt: now, status: { accounts: [{ ...user('shared'), enabled: true, quota: {}, cycles: { wk: [] }, open: {} }] } });
  assert.match(cell(linked, [file('shared', [quote(80)], 'one'), file('shared', [quote(90)], 'one'), file('shared', [quote(100, 'USD')])]),
    /renews \$150\/mo/, 'one plan across the link');
  // The amounts decide. A renewal that equals the price paid is one plan, shown at the paid
  // price; a renewal that differs from it is two different facts.
  assert.match(cell(aliases(), [file('a', [quote(80)]), file('b', [plan(150, 'USD')])]), /\$150\/mo/,
    'a renewal equal to the price paid is not a second plan');
  assert.doesNotMatch(cell(aliases(), [file('a', [quote(80)]), file('b', [plan(150, 'USD')])]), /Multiple plans/);
  assert.match(cell(aliases(), [file('a', [quote(80)]), file('b', [plan(100, 'USD')])]), /Multiple plans/,
    'a renewal that differs from the price paid is');
  // The same facts read the same on one account and split across a laptop account and its mirror.
  const local = { ...user('shared'), plan: { priceUsd: 150, billingMonths: 1 } };
  const alone = new AccountManager([local], 0.9);
  const split = new AccountManager([local], 0.9);
  split.syncRemoteMirrors({ name: 'one', lastOkAt: now, status: { accounts: [{ ...local, plan: undefined, enabled: true, quota: {}, cycles: { wk: [] }, open: {} }] } });
  assert.match(cell(alone, [file('shared', [quote(80)])]), /\$150\/mo/, 'one account: the plan prices the row');
  assert.match(cell(split, [file('shared', [quote(80)], 'one')]), /\$150\/mo/,
    'split: an incomplete linked quote still falls back to the plan, instead of a conflict');
  assert.match(cell(split, [file('shared', [plan(100, 'USD')], 'one')]), /\$100\/mo/, 'a complete linked term still wins over the plan');
  // A different amount stated only by rows that are incomplete together is not hidden. Two
  // rows of one account, one with the amount and one with the billing period, disagree with
  // the other account's plan wherever they sit: on one account, on a mirror, or on an alias.
  const amountOnly = [{ price: 100, currency: 'USD' }], periodOnly = [{ cycle: 'monthly' }];
  const priced = { ...user('shared'), plan: { priceUsd: 150, billingMonths: 1 } };
  assert.match(cell(new AccountManager([priced], 0.9), [file('shared', amountOnly), file('shared', periodOnly)]), /Multiple plans/);
  const splitAmount = new AccountManager([priced], 0.9);
  splitAmount.syncRemoteMirrors({ name: 'one', lastOkAt: now, status: { accounts: [{ ...priced, plan: undefined, enabled: true, quota: {}, cycles: { wk: [] }, open: {} }] } });
  assert.match(cell(splitAmount, [file('shared', amountOnly, 'one'), file('shared', periodOnly, 'one')]), /Multiple plans/,
    'the same rows on the mirror: the plan does not hide a different recorded amount');
  assert.match(cell(aliases(), [file('a', amountOnly), file('a', periodOnly), file('b', [{ cycle: 'monthly', price: 150, currency: 'USD' }])]),
    /Multiple plans/, 'and on a second alias');
  // The same amount in those rows stays one plan.
  assert.match(cell(splitAmount, [file('shared', [{ price: 150, currency: 'USD' }], 'one'), file('shared', periodOnly, 'one')]), /\$150\/mo/);
  // The mark is not a fact of the term: rows compare equal to plain ones and never serialize it.
  const rows = subscriptionTermsFor(files(file('shared', [quote(100, 'USD')])), linked.accounts[0]);
  assert.deepEqual(rows, [{ price: 150, currency: 'USD', cadence: 'monthly', nextRenewal: null }]);
  assert.ok(isRenewalQuote(rows[0]), 'and the reader knows it is a quote');
  assert.equal(JSON.stringify(rows).includes('renewalQuote'), false, 'the mark never travels with data');
});

test('an open window late in its 5h window covers only that window', () => {
  const five = 5 * 3600e3, first = now - 2 * five;
  for (const late of [0, 10 * 60e3 + 1000, five - 5 * 60e3]) {
    const am = new AccountManager([{ name: 'local', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
    for (const [k, tokens] of [[2, 1e9], [1, 2e9]]) {
      const end = now - (k - 1) * five;
      am.capacity.accrue('local', { input: tokens }, end - five + 1000, ['ses']);
      am.capacity.openCycle('local', 'ses').windowStartedAt = end - five;
      am.capacity.closeCycle('local', 'ses', end, { resetAt: end, finalUtilization: 1 });
    }
    am.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{ type: 'oauth', provider: 'codex', name: 'shared',
      accountUuid: 'u1', enabled: true, quota: {}, cycles: { ses: [], wk: [] },
      open: { ses: { startedAt: first + late, windowStartedAt: first, tokensSoFar: 5e8, disabledDuring: false, peakReset: false, owned: true } } }] } });
    const r = capacityReport(am, am.capacityRows([0, 1])[0], 'ses');
    assert.deepEqual([r.withheld, r.stats?.n, r.stats?.last], [true, 1, 2e9], `first use ${late} ms into the window`);
  }
});

test('a window saved before refill stamps is measured after its refill when merged', () => {
  const saved = new CapacityLedger();
  const t0 = now - week;
  [[1, 0], [1.48e9, 0.4], [1e7, 0.35], [3.6e8, 0.5]].forEach(([tokens, util], i) => {
    saved.accrue('local', { input: tokens }, t0 + 2000 * i, ['wk']);
    saved.noteUtilizationObserved(t0 + 2000 * i + 1000, [{ name: 'local', window: 'wk', utilization: util }]);
  });
  saved.closeCycle('local', 'wk', now, { resetAt: now, finalUtilization: 0.5 });
  const payload = saved.serialize();
  const stored = payload.accounts.local.wk.closed[0];
  assert.deepEqual(stored.samples.map(x => x.util), [0, 0.4, 0.35, 0.5], 'precondition: the readings show a refill');
  delete stored.refillReading;   // as a cycle saved before the stamps
  const am = new AccountManager([{ name: 'local', type: 'oauth', provider: 'codex', accountUuid: 'u1' }], 0.9);
  am.restoreCapacityState(payload);
  am.syncRemoteMirrors({ name: 'link', lastOkAt: now, status: { accounts: [{
    type: 'oauth', provider: 'codex', name: 'shared', accountUuid: 'u1', enabled: true, quota: {},
    cycles: { wk: [{ ...cloudWeek(3), tokens: 1.85e9, finalUtilization: 0.5, owned: true }] }, open: {} }] } });
  const history = am.capacityReportHistory(am.accounts[1], 'wk').history;
  assert.equal(history.length, 1);
  assert.equal(history[0].merged, true, 'precondition: both halves are one window');
  assert.equal(Math.round(history[0].tokens / 1e6), 3700);
  assert.equal(history[0].spansRefill, true, 'the report reads the refill off the saved readings');
  assert.equal(capacityReport(am, am.capacityRows([0, 1])[0], 'wk').stats, null, 'two tanks are never divided by one quota');
  assert.equal(Math.round(am.capacityTank(am.capacityRows([0, 1])[0].index, 'wk').last / 1e6), 7400, 'placement is unchanged');
});

test('a refill reading is never second-guessed, and a week without readings does not crash', () => {
  const samples = readings => readings.map(([u, tokens], i) => ({ t: now - week + (i + 1) * 3600e3, tokens, util: u }));
  const last = list => list.at(-1);
  const closedWeek = list => ({ axis: 'all', startedAt: now - week, endedAt: now, resetAt: now, complete: true,
    tokens: last(list).tokens, finalUtilization: last(list).util, samples: list });
  const near = (a, b) => Math.abs(a - b) <= b * 0.05;
  // A reading two points under the last one is read as a refill. A stray late reading
  // looks the same as a small refill in tokens and quota, so the safe reading wins: the
  // window is withheld, never paired across a refill and overstated.
  assert.equal(reportEstimate(closedWeek(samples([[0, 0], [0.9, 9e9], [0.88, 9.1e9]])), 'wk'), null, 'withheld');
  // A small refill followed by readings that climb past the pre-refill level is still a refill.
  assert.equal(reportEstimate(closedWeek(samples([[0, 0], [0.9, 9e9], [0.05, 9e9], [0.3, 11.5e9]])), 'wk'), 1e10);
  assert.ok(near(reportEstimate(closedWeek(samples([[0, 0], [0.5, 5e9], [0.48, 5e9], [0.52, 5.2e9], [0.1, 5.4e9], [0.4, 8.4e9]])), 'wk'), 1e10), 'the latest refill wins');
  // An older export can carry a whole window with no readings at all.
  assert.equal(reportEstimate({ axis: 'all', startedAt: now - week, endedAt: now, resetAt: now, complete: true,
    tokens: 4e9, finalUtilization: 1, windowStartedAt: now - week }, 'wk'), 4e9, 'the closing quota still measures it');
  // The writer keeps the first reading after a small refill, as before.
  const am = new AccountManager([{ name: 'late', type: 'oauth', accountUuid: 'late' }], 0.9);
  am.accrueCapacity(0, { input: 1 }, now - week);
  am.capacity.openCycle('late', 'wk').windowStartedAt = now - week;
  [[0, 0], [0.4, 4e9], [0.35, 4.05e9], [0.38, 4.35e9], [0.5, 5.55e9]].forEach(([u, tokens], i) => {
    am.capacity.openCycle('late', 'wk').tokensSoFar = tokens;
    am.capacity.noteUtilizationObserved(now - week + (i + 1) * 60e3, [{ name: 'late', window: 'wk', utilization: u }]);
  });
  assert.equal(am.capacity.exportOpenCycle('late', 'wk').refillReading.util, 0.35);
});
