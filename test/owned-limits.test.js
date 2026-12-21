// Limits held where the account lives (routing-settings design, sections 2, 4, 6, 8) and
// the five-hour measurement (stage 6). No network, no disk, no timers: scratch pools and a
// stubbed clock.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import {
  readCloudLimits, readCloudAccountLimits, QuotaObservations, fiveHourReading,
  OBSERVATION_WINDOW_HOURS, NEAR_PAUSE,
} from '../src/owned-limits.js';

const H = 3600_000;
const DAY = 24 * H;
const realNow = Date.now;
let clock;
afterEach(() => { Date.now = realNow; clock = null; });
const at = (ms) => { clock = { now: ms }; Date.now = () => clock.now; return clock; };

// 2026-12-21 is a Monday. 10:00 UTC is inside a 00:00-24:00 UTC window and outside the
// shipped GLM window (06:00-10:00 UTC is end-exclusive).
const MONDAY_10_UTC = Date.UTC(2026, 11, 21, 10, 0, 0);

const claude = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: MONDAY_10_UTC + H, ...extra });
const glm = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', apiKey: 'k', ...extra });
const kimi = (name, extra = {}) => ({ name, type: 'provider', provider: 'kimi', apiKey: 'k', ...extra });
const codex = (name, extra = {}) => ({ name, type: 'oauth', provider: 'codex', accessToken: 't', refreshToken: 'r', expiresAt: MONDAY_10_UTC + H, ...extra });
const read5h = (a, used, resetIn = 3 * H) => {
  if (a.type === 'provider') Object.assign(a.quota, { providerSes: used, providerSesReset: clock.now + resetIn });
  else Object.assign(a.quota, { unified5h: used, unified5hReset: clock.now + resetIn });
};
const manager = (accounts, cutoff = 0.9, options = {}) => { at(MONDAY_10_UTC); return new AccountManager(accounts, cutoff, options); };
const quiet = async (fn) => {
  const log = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try { return await fn(lines); } finally { console.log = log; }
};

// ── readCloudLimits / readCloudAccountLimits: validated cloud values ──────────────────────
const bands = (over = {}) => ({ soft: { value: 0.65 }, reserve: { value: 0.85 }, critical: { value: 0.95 }, exhausted: { value: 1 }, ...over });
const rs = (over = {}) => ({ version: 1, pausePoint: { value: 0.9, source: 'default' }, weeklyBands: bands(), ...over });

test('readCloudLimits: a full report is read as sent', () => {
  const c = readCloudLimits({ routingSettings: rs({ pausePoint: { value: 0.8, source: 'local' }, weeklyBands: bands({ reserve: { value: 0.7 } }) }), switchThreshold: 0.9 });
  assert.equal(c.pausePoint, 0.8);
  assert.deepEqual(c.bands, { soft: 0.65, reserve: 0.7, critical: 0.95, exhausted: 1 });
});

test('readCloudLimits: a partial, disordered or malformed band set is not reported', () => {
  assert.equal(readCloudLimits({ routingSettings: rs({ weeklyBands: { soft: { value: 0.65 }, reserve: { value: 0.85 } } }) }).bands, null, 'partial');
  assert.equal(readCloudLimits({ routingSettings: rs({ weeklyBands: bands({ critical: { value: 0.5 } }) }) }).bands, null, 'critical below reserve');
  assert.equal(readCloudLimits({ routingSettings: rs({ weeklyBands: bands({ exhausted: { value: 0 } }) }) }).bands, null, '0 is not a fraction');
  assert.equal(readCloudLimits({ routingSettings: rs({ weeklyBands: bands({ exhausted: { value: '1' } }) }) }).bands, null, 'a string is never coerced');
  assert.equal(readCloudLimits({ routingSettings: { version: 2, pausePoint: { value: 0.5 } } }).pausePoint, null, 'an unknown version reads as not reported');
});

test('readCloudLimits: the cutoff comes from switchThreshold on a cloud without routingSettings, and is absent when neither is sent', () => {
  assert.equal(readCloudLimits({ switchThreshold: 0.95 }).pausePoint, 0.95);
  assert.equal(readCloudLimits({ switchThreshold: 0 }).pausePoint, null, 'Number(null)-class values never pass');
  assert.equal(readCloudLimits({ switchThreshold: '0.9' }).pausePoint, null);
  assert.deepEqual(readCloudLimits({}), { pausePoint: null, bands: null });
  assert.deepEqual(readCloudLimits(null), { pausePoint: null, bands: null });
});

test('readCloudAccountLimits: a row with no cap is uncapped and carries no mode', () => {
  assert.deepEqual(readCloudAccountLimits({ name: 'a' }), { capUtilization: null, capMode: null, capCeiling: null, capRampStart: null, sessionThreshold: null });
  assert.deepEqual(readCloudAccountLimits({ capUtilization: 0.75, capMode: 'fixed', capCeiling: 0.85, capRampStart: 0.5, sessionThreshold: 0.6 }),
    { capUtilization: 0.75, capMode: 'fixed', capCeiling: 0.85, capRampStart: 0.5, sessionThreshold: 0.6 });
  // Out of range on the wire reads as not set, never as the hard-bar side.
  assert.equal(readCloudAccountLimits({ capUtilization: 50 }).capUtilization, null);
  assert.equal(readCloudAccountLimits({ capUtilization: 0.75, capMode: 'typo' }).capMode, 'dynamic', 'an unknown mode is the shipped dynamic, as at boot');
  assert.equal(readCloudAccountLimits({ capUtilization: 0.75, capRampStart: 1 }).capRampStart, null);
  assert.equal(readCloudAccountLimits({ capUtilization: 0.75, sessionThreshold: 1.5 }).sessionThreshold, null);
});

// ── Thresholds ────────────────────────────────────────────────────────────────────────────
test('pause point: no new defaults for a legacy install — Claude/ChatGPT at the cutoff, GLM/Kimi at 100%', () => {
  const am = manager([claude('c'), codex('x'), glm('g'), kimi('k')]);
  const [c, x, g, k] = am.accounts;
  assert.equal(c.sessionThreshold, null); assert.equal(g.sessionThreshold, null, 'no value is written onto an account that has none');
  assert.equal(am._pausePointFor(c), 0.9);
  assert.equal(am._pausePointFor(x), 0.9, 'ChatGPT pauses at the cutoff like Claude');
  assert.equal(am._pausePointFor(g), 1);
  assert.equal(am._pausePointFor(k), 1);
  assert.equal(am._sessionBenchThreshold(g), 1);
  assert.equal(am._sessionBenchThreshold(c), 0.9);
  // Crossing: at the pause point the account is benched, one point below it serves.
  read5h(c, 0.9); read5h(x, 0.89); read5h(g, 0.999);
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), true);
  assert.equal(am._isSessionQuotaUnavailable(x, clock.now, true), false);
  assert.equal(am._isSessionQuotaUnavailable(g, clock.now, true), false, 'GLM serves to the end of its window');
  read5h(g, 1);
  assert.equal(am._isSessionQuotaUnavailable(g, clock.now, true), true);
});

test('a key-based provider of any vendor keeps the 100% wall, not only GLM and Kimi', () => {
  // The wall follows the row TYPE, as before: a provider row with another or no vendor name
  // must not fall to the Claude/ChatGPT cutoff.
  const am = manager([{ name: 'other', type: 'provider', provider: 'someprovider', apiKey: 'k' }, { name: 'bare', type: 'provider', apiKey: 'k' }]);
  for (const a of am.accounts) {
    assert.equal(am._pausePointFor(a), 1, a.name);
    read5h(a, 0.95);
    assert.equal(am._isSessionQuotaUnavailable(a, clock.now, true), false, `${a.name} still serves at 95%`);
  }
});

test('account.sessionThreshold overrides the owner default for every provider, and 1 is a real value', () => {
  const am = manager([claude('c', { sessionThreshold: 0.5 }), glm('g', { sessionThreshold: 0.4 }), kimi('k', { sessionThreshold: 1 }), codex('x', { sessionThreshold: 0.7 })]);
  const [c, g, k, x] = am.accounts;
  assert.equal(am._pausePointFor(c), 0.5);
  assert.equal(am._pausePointFor(g), 0.4, 'an account value also lowers a GLM account below its 100% wall');
  assert.equal(am._pausePointFor(k), 1, '1 is kept (GLM/Kimi serve to 100%), not read as unset');
  assert.equal(am._pausePointFor(x), 0.7);
  read5h(c, 0.5); read5h(g, 0.4);
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), true);
  assert.equal(am._isSessionQuotaUnavailable(g, clock.now, true), true);
  read5h(c, 0.49); read5h(g, 0.39);
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), false);
  assert.equal(am._isSessionQuotaUnavailable(g, clock.now, true), false);
});

test('an invalid sessionThreshold is dropped, never coerced (same guard as the terminal input)', () => {
  const am = manager([claude('a', { sessionThreshold: '0.5' }), claude('b', { sessionThreshold: 0 }), claude('c', { sessionThreshold: 1.5 }), claude('d', { sessionThreshold: null })]);
  for (const a of am.accounts) {
    assert.equal(a.sessionThreshold, null, a.name);
    assert.equal(am._pausePointFor(a), 0.9, `${a.name} stays on the install's cutoff`);
  }
  const added = am.addAccount({ name: 'late', type: 'oauth', sessionThreshold: 0.6 });
  assert.equal(am.accounts[added].sessionThreshold, 0.6, 'an account added later carries it too');
});

test('no 5-hour reading: the pause point is not in force, and the bench reads exactly the point', () => {
  const am = manager([claude('c')]);
  const [c] = am.accounts;
  assert.equal(c.quota.unified5h, null);
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), false, 'an account with no reading is never benched by it');
  assert.equal(am._sessionBenchThreshold(c), 0.9, 'the point itself is still reported for the screen');
});

test('the retry oracle reads the same bench as the bench check for an account pause point', () => {
  const am = manager([claude('c', { sessionThreshold: 0.5 }), claude('d')]);
  const [c, d] = am.accounts;
  read5h(c, 0.5); read5h(d, 0.5);
  const oc = am._shortTermRetry(c, clock.now, c.quota);
  assert.equal(oc.cause, 'session_limit');
  assert.equal(oc.retryAt, clock.now + 3 * H, 'a finite hold: the client waits for the window instead of being error-fasted');
  assert.equal(am._shortTermRetry(d, clock.now, d.quota), null, 'the same reading on an account without its own point: nothing to wait for');
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), true, 'and the bench agrees with the oracle');
  assert.equal(am._isSessionQuotaUnavailable(d, clock.now, true), false);
});

test('a cap below the pause point still wins, over an account value and the provider wall alike', () => {
  const am = manager([glm('g', { capUtilization: 0.3, capMode: 'fixed' }), claude('c', { sessionThreshold: 0.8, capUtilization: 0.5, capMode: 'fixed' })]);
  const [g, c] = am.accounts;
  assert.equal(am._sessionBenchThreshold(g), 0.3, 'a GLM capped at 30% never reaches its 100% wall');
  assert.equal(am._sessionBenchThreshold(c), 0.5, 'the cap is lower than the account pause point and wins');
  read5h(c, 0.5);
  assert.equal(am._shortTermRetry(c, clock.now, c.quota).cause, 'session_limit', 'and the oracle holds finite on it');
});

// ── Rising cap ceiling ────────────────────────────────────────────────────────────────────
test('a rising cap climbs to the owner cutoff, the same for every provider (no number changes)', () => {
  const am = manager([claude('c', { capUtilization: 0.5 }), glm('g', { capUtilization: 0.5 })], 0.9);
  const [c, g] = am.accounts;
  assert.equal(c.capMode, 'dynamic'); assert.equal(g.capMode, 'dynamic');
  // Window fully elapsed (cap at the ceiling): the ramp reads the ceiling itself.
  read5h(c, 0.1, 1000); read5h(g, 0.1, 1000);
  c.quota.unified5hReset = g.quota.providerSesReset = clock.now + 1000;
  assert.equal(am._effectiveCap(c, 'ses').toFixed(3), '0.900');
  assert.equal(am._effectiveCap(g, 'ses').toFixed(3), '0.900', 'a GLM rising cap still ends at the cutoff, not at 100%');
});

test('a rising cap with an account ceiling uses it, and a rising cap early in the window sits at its floor', () => {
  const am = manager([claude('c', { capUtilization: 0.5, capCeiling: 0.8 })]);
  const [c] = am.accounts;
  read5h(c, 0.1, 5 * H);                  // window just started
  assert.equal(am._effectiveCap(c, 'ses'), 0.5, 'fail closed at the floor early in the window');
  read5h(c, 0.1, 1000);                   // window nearly over
  assert.equal(am._effectiveCap(c, 'ses').toFixed(3), '0.800');
});

// ── Mirrors use the cloud's values ───────────────────────────────────────────────────────
let linkSeq = 0;
// A linked pool's status as its last poll left it. A plain object, never a started
// PoolLink: setPoolLinks starts a poller (network + timer), syncRemoteMirrors does not.
function mirror(am, rows, status = {}) {
  linkSeq += 1;
  const link = { name: `team-${linkSeq}`, url: 'http://x', key: 'k', lastOkAt: 1, lastError: null, status: { accounts: rows, ...status } };
  am.syncRemoteMirrors(link);
  return { link, rows: () => am.accounts.filter(a => a.remote) };
}

test('a mirror of a cloud Claude account pauses at the CLOUD cutoff, never at the Mac\'s', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.7);            // the Mac holds 0.7
  const { rows } = mirror(am, [{ name: 'cloud c', type: 'oauth', enabled: true, status: 'active', quota: {}, routingSettings: undefined }], { switchThreshold: 0.95 });
  const [m] = rows();
  assert.equal(am._pausePointFor(m), 0.95, 'the cloud reports 0.95');
  read5h(m, 0.9);
  assert.equal(am._isSessionQuotaUnavailable(m, clock.now, true), false, '0.90 is below the cloud point: the Mac does not refuse a chat the cloud takes');
  read5h(m, 0.95);
  assert.equal(am._isSessionQuotaUnavailable(m, clock.now, true), true);
  read5h(m, 0.75);
  assert.equal(am._isSessionQuotaUnavailable(m, clock.now, true), false, 'and the Mac does not take a chat the cloud would refuse');
});

test('a mirror reads routingSettings.pausePoint first, and a cloud that sends neither leaves the Mac value', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.7);
  // One row per link: a mirror is keyed by (link, remote name), so each cloud has its own.
  const mirrorOf = (linkName, status) => mirror(am, [{ name: linkName, type: 'oauth', enabled: true, status: 'active', quota: {} }], status).rows().at(-1);
  const withBoth = mirrorOf('a', { switchThreshold: 0.95, routingSettings: rs({ pausePoint: { value: 0.8, source: 'local' } }) });
  assert.equal(am._pausePointFor(withBoth), 0.8);
  const none = mirrorOf('b', {});
  assert.equal(am._pausePointFor(none), 0.7, 'no cloud value: unchanged behaviour, this pool\'s cutoff');
  const malformed = mirrorOf('c', { switchThreshold: 0.95, routingSettings: { version: 1, pausePoint: { value: '0.5' } } });
  assert.equal(am._pausePointFor(malformed), 0.95, 'a malformed value is skipped, the next valid source is read');
});

test('a mirror\'s GLM and Kimi rows keep the 100% wall, and their own pause point when the cloud set one', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.7);
  const { rows } = mirror(am, [
    { name: 'cloud g', type: 'provider', provider: 'zai', enabled: true, status: 'active', quota: {} },
    { name: 'cloud g2', type: 'provider', provider: 'zai', enabled: true, status: 'active', quota: {}, sessionThreshold: 0.6 },
  ], { switchThreshold: 0.95 });
  const [g, g2] = rows();
  assert.equal(am._pausePointFor(g), 1);
  assert.equal(am._pausePointFor(g2), 0.6);
});

test('a mirror\'s own pause point from its config is honoured over the cloud cutoff', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.7);
  const [m] = mirror(am, [{ name: 'cloud c', type: 'oauth', enabled: true, status: 'active', quota: {}, sessionThreshold: 0.6 }], { switchThreshold: 0.95 }).rows();
  assert.equal(am._pausePointFor(m), 0.6);
  read5h(m, 0.6);
  assert.equal(am._isSessionQuotaUnavailable(m, clock.now, true), true);
});

test('a mirror\'s weekly bands are the cloud\'s when it sent all four, else this pool\'s — never a mix', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.9, { weeklyReserveThreshold: 0.4, weeklyCriticalThreshold: 0.45 });
  const mirrorOf = (name, status) => mirror(am, [{ name, type: 'oauth', enabled: true, status: 'active', quota: {} }], status).rows().at(-1);
  const cloud = mirrorOf('a', { routingSettings: rs() });
  const local = mirrorOf('b', {});
  const partial = mirrorOf('c', { routingSettings: rs({ weeklyBands: { soft: { value: 0.65 }, reserve: { value: 0.85 } } }) });
  for (const m of [cloud, local, partial]) { m.quota.unified7d = 0.42; m.quota.unified7dReset = clock.now + 3 * DAY; }
  assert.equal(am._weeklyTier(cloud, clock.now), 'normal', 'cloud reserve is 0.85: 42% weekly is normal');
  assert.equal(am._weeklyTier(local, clock.now), 'reserve', 'this pool\'s reserve is 0.40');
  assert.equal(am._weeklyTier(partial, clock.now), 'reserve', 'a partial cloud set is discarded whole');
  assert.deepEqual(am._bandsFor(cloud), { soft: 0.65, reserve: 0.85, critical: 0.95, exhausted: 1 });
});

test('a mirror\'s rising cap climbs to the cloud cutoff, not the Mac\'s', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.7);
  const [m] = mirror(am, [{ name: 'cloud c', type: 'oauth', enabled: true, status: 'active', quota: {}, capUtilization: 0.5 }], { switchThreshold: 0.95 }).rows();
  assert.equal(m.capMode, 'dynamic');
  read5h(m, 0.1, 1000);
  assert.equal(am._effectiveCap(m, 'ses').toFixed(3), '0.950');
  // 80% of the window near its reset: under the cloud's 0.95 ceiling, over the Mac's 0.7.
  read5h(m, 0.8, 1000);
  assert.equal(am._sessionBenchThreshold(m, clock.now).toFixed(3), '0.950', 'the bench the mirror is held to');
  assert.equal(am._isSessionQuotaUnavailable(m, clock.now, true), false, 'serves: not benched at 0.7 as the Mac value would have it');
  read5h(m, 0.95, 1000);
  assert.equal(am._isSessionQuotaUnavailable(m, clock.now, true), true, 'at the cloud ceiling it is benched');
});

test('a mirror copies the cloud row\'s cap, ceiling and ramp as validated; an older cloud that omits them leaves them unset', () => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.9);
  const { rows } = mirror(am, [
    { name: 'cloud c', type: 'oauth', enabled: true, status: 'active', quota: {}, capUtilization: 0.5, capMode: 'fixed', capCeiling: 0.85, capRampStart: 0.3 },
    { name: 'cloud d', type: 'oauth', enabled: true, status: 'active', quota: {} },
    { name: 'cloud e', type: 'oauth', enabled: true, status: 'active', quota: {}, capUtilization: 50 },
  ]);
  const [c, d, e] = rows();
  assert.deepEqual([c.capUtilization, c.capMode, c.capCeiling, c.capRampStart], [0.5, 'fixed', 0.85, 0.3]);
  assert.deepEqual([d.capUtilization, d.capMode, d.capCeiling, d.capRampStart], [null, null, null, null]);
  assert.equal(e.capUtilization, null, 'an out-of-range cap on the wire never reaches a mirror');
});

// ── Status export ────────────────────────────────────────────────────────────────────────
test('getStatus: each row carries its pause point and source, and the account\'s own limit fields', () => quiet(() => {
  const am = manager([claude('c', { sessionThreshold: 0.6 }), claude('d'), glm('g')]);
  const st = am.getStatus();
  const [c, d, g] = st.accounts;
  assert.deepEqual(c.pausePoint, { value: 0.6, source: 'account' });
  assert.deepEqual(d.pausePoint, { value: 0.9, source: 'pool' });
  assert.deepEqual(g.pausePoint, { value: 1, source: 'pool' });
  assert.equal(c.sessionThreshold, 0.6);
  assert.equal(d.sessionThreshold, null);
  assert.equal(st.switchThreshold, 0.9, 'the install cutoff is still exported for an older linked pool');
}));

test('getStatus: a mirror row is labelled cloud when its point came from the cloud', () => quiet(() => {
  at(MONDAY_10_UTC);
  const am = new AccountManager([claude('mac')], 0.7);
  mirror(am, [{ name: 'cloud c', type: 'oauth', enabled: true, status: 'active', quota: {} }], { switchThreshold: 0.95 });
  const m = am.getStatus().accounts.find(a => a.remote);
  assert.deepEqual(m.pausePoint, { value: 0.95, source: 'cloud' });
  const mac = am.getStatus().accounts.find(a => !a.remote);
  assert.deepEqual(mac.pausePoint, { value: 0.7, source: 'pool' });
}));

// ── Peek / display cannot end an expired cap lift ────────────────────────────────────────
function lifted(am, account, over = {}) {
  account.capUtilization = 0.5; account.capMode = 'fixed';
  account.quota.unified7d = 0.8; account.quota.unified7dReset = clock.now + 3 * DAY;
  account.capLift = { active: true, since: clock.now - 1000, graceUntil: clock.now + 60_000, mode: 'full', sourceEndsAt: clock.now + 30 * DAY, reason: 'test' };
  Object.assign(account.capLift, over);
}

test('a display read answers an expired lift correctly and does not end it; the routing path ends it once, with its reason', () => quiet((lines) => {
  const am = manager([claude('c')]);
  const [c] = am.accounts;
  lifted(am, c, { graceUntil: clock.now - 1 });           // grace ran out
  read5h(c, 0.8);
  // Display / peek: the cap is back in the verdict (0.8 ≥ 0.5), and nothing is written.
  assert.equal(am._effectiveCap(c, 'ses', clock.now), 0.5, 'the display shows the cap');
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), true);
  assert.equal(am._weeklyTier(c, clock.now), 'capped');
  assert.equal(am._isAvailable(c, { peek: true, now: clock.now }), false);
  assert.equal(am.getStatus().accounts[0].capLift.active, false, 'mirrors are told the evaluated verdict');
  assert.equal(am._pausePointFor(c), 0.9);
  assert.equal(c.capLift.active, true, 'and the stored lift is untouched: a display never ends it');
  assert.equal(lines.filter(l => /cap restored/.test(l)).length, 0);
  // Routing: the lift ends, once, and the next read finds it already ended.
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now), true);
  assert.equal(c.capLift.active, false);
  am._isSessionQuotaUnavailable(c, clock.now); am._weeklyRawState(c, clock.now); am.capLiftActive(c, clock.now);
  assert.equal(lines.filter(l => /cap restored \(grace expired\)/.test(l)).length, 1, lines.join(' | '));
}));

test('a live lift is still read as lifted by every path (peek changes nothing for a lift in force)', () => quiet(() => {
  const am = manager([claude('c')]);
  const [c] = am.accounts;
  lifted(am, c);
  read5h(c, 0.8);
  assert.equal(am._effectiveCap(c, 'ses', clock.now), null, 'full lift: no cap on the session window');
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), false, '0.8 is under the 0.9 pause point and the cap is lifted: serves');
  assert.equal(am._weeklyTier(c, clock.now), 'normal', 'below the wall the lifted account tiers normal');
  assert.equal(am.capLiftActive(c, clock.now, { peek: true }), true);
  assert.equal(am.capLiftActive(c, clock.now), true, 'and the routing read ends nothing');
  assert.equal(c.capLift.active, true);
}));

test('the dead / refill-proximity endings are also peek-safe', () => quiet(() => {
  const am = manager([claude('a'), claude('b')]);
  const [a, b] = am.accounts;
  lifted(am, a); a.refreshDead = true;
  lifted(am, b); b.quota.unified7dReset = clock.now + 18 * H;      // refill inside 24h
  assert.equal(am.capLiftActive(a, clock.now, { peek: true }), false);
  assert.equal(am.capLiftActive(b, clock.now, { peek: true }), false);
  assert.equal(a.capLift.active, true); assert.equal(b.capLift.active, true);
  assert.equal(a.refreshDead, true, 'nothing else was written either');
  assert.equal(am.capLiftActive(a, clock.now), false);
  assert.equal(a.capLift.active, false, 'the routing read ends it');
}));

// ── Peak for any provider, by family ─────────────────────────────────────────────────────
const ALL_DAY = [{ days: [0, 1, 2, 3, 4, 5, 6], startMin: 0, endMin: 1440 }];

test('a peak rule set for Claude or ChatGPT now applies to their accounts; with no window nothing changes', () => {
  const am = manager([claude('c'), codex('x'), glm('g')], 0.9, { providers: { claude: { peakWindows: ALL_DAY, peakTimezone: 'UTC' }, codex: { peakWindows: ALL_DAY, peakTimezone: 'UTC', peakCap: 0 } } });
  const [c, x, g] = am.accounts;
  c.quota.unified7d = 0.6;
  assert.equal(am._peakTier(c, clock.now), 2, 'Claude in its peak window, weekly 60% over the 50% cap: back of queue');
  assert.equal(am._peakHardBarred(c, clock.now), false);
  c.quota.unified7d = 0.2;
  assert.equal(am._peakTier(c, clock.now), 1, 'under the cap: de-preferred only');
  assert.equal(am._peakTier(x, clock.now), 1, 'peakCap 0 is not the soft cap (that needs 0 < cap < 1); depreference still marks it');
  assert.equal(am._peakHardBarred(x, clock.now), true, 'ChatGPT with peakCap 0 in its window: not during peak hours');
  assert.equal(am._peakTier(g, clock.now), 0, 'GLM has its own window; 10:00 UTC is outside it');
});

test('the retry oracle holds a ChatGPT account barred by its peak until the window ends', () => {
  const am = manager([codex('x')], 0.9, { providers: { codex: { peakWindows: ALL_DAY, peakTimezone: 'UTC', peakCap: 0 } } });
  const [x] = am.accounts;
  x.status = 'active'; x.quota.unified7d = 0.1; x.quota.unified7dReset = clock.now + 3 * DAY;
  const info = am._retryInfo(x, null, clock.now);
  assert.equal(info.cause, 'peak_window');
  assert.equal(info.queueable, true);
  assert.equal(info.retryAt, Date.UTC(2026, 11, 22, 0, 0, 0), 'the hold ends when the window does');
  assert.equal(am._isAvailable(x, { now: clock.now }), false);
});

test('a legacy install has no peak for Claude or ChatGPT: tier 0, never barred, and peakSummary is unchanged', () => {
  const am = manager([claude('c'), codex('x'), glm('g'), kimi('k')], 0.9);
  for (const a of am.accounts) { assert.equal(am._peakTier(a, clock.now), 0, a.name); assert.equal(am._peakHardBarred(a, clock.now), false, a.name); }
  const summary = am.peakSummary(clock.now).providers;
  assert.deepEqual(Object.keys(summary).sort(), ['kimi', 'zai'], 'no new rows appear for a provider without a window');
  assert.equal(summary.zai.inPeak, false, 'Monday 10:00 UTC is after the GLM window');
});

test('peakSummary lists Claude and ChatGPT once they have a window', () => {
  const am = manager([claude('c'), codex('x')], 0.9, { providers: { claude: { peakWindows: ALL_DAY, peakTimezone: 'UTC' } } });
  const summary = am.peakSummary(clock.now).providers;
  assert.deepEqual(Object.keys(summary).sort(), ['claude']);
  assert.equal(summary.claude.inPeak, true);
  assert.equal(summary.claude.cap, 0.5, 'the shipped cap');
});

// ── Measurement: five-hour readings at dispatch ──────────────────────────────────────────
const inference = { profile: 'all', modelRequest: true, _service: {} };
// Production-like scoring: every request is scored (no session binding pins the second one
// to the first account), and a request that names one provider is compatible with it.
const SCORING = { routingMode: 'balance', crossProviderFallbackPolicy: 'when-exhausted' };
const scoringManager = (accounts, cutoff = 0.9, options = {}) => manager(accounts, cutoff, { ...SCORING, ...options });

test('fiveHourReading: utilization, reset and the time the 5-hour VALUE was taken; null when absent', () => {
  const am = manager([claude('c'), glm('g')]);
  const [c, g] = am.accounts;
  assert.deepEqual(fiveHourReading(c), { util: null, resetAt: null, at: null }, 'no reading at all');
  read5h(c, 0.7, 2 * H); c.quota.fiveHourReadAt = clock.now - 5000;
  assert.deepEqual(fiveHourReading(c), { util: 0.7, resetAt: clock.now + 2 * H, at: clock.now - 5000 });
  c.quota.lastHeaderQuotaAt = clock.now; c.quota.lastProbeOkAt = clock.now;
  assert.equal(fiveHourReading(c).at, clock.now - 5000, 'the last header and probe times are not the 5-hour reading\'s time');
  delete c.quota.fiveHourReadAt;
  assert.equal(fiveHourReading(c).at, null, 'a value this pool never stamped has no time (no stand-in from header or probe times)');
  read5h(g, 0.4);
  assert.equal(fiveHourReading(g).util, 0.4);
  read5h(c, 1.2);
  assert.equal(fiveHourReading(c).util, 1, 'clamped');
});

test('observation purity: a dispatch records no name, request or person, only counts by family', () => quiet(() => {
  const am = scoringManager([claude('secret account name'), glm('glm secret')]);
  const [c, g] = am.accounts;
  read5h(c, 0.5); read5h(g, 0.5);
  let lease = am.acquireAccount({ ...inference, sessionKey: 'private-session', affinityKey: 'private:affinity', now: clock.now, callerName: 'someone', onlyProvider: 'claude' });
  assert.equal(lease.account, c, 'precondition: the Claude request went to the Claude account');
  am.releaseAccount(lease, { success: true, status: 200 });
  lease = am.acquireAccount({ ...inference, now: clock.now, onlyProvider: 'zai' });
  assert.equal(lease.account, g, 'precondition: the GLM request went to the GLM account');
  am.releaseAccount(lease, { success: true, status: 200 });
  const text = JSON.stringify(am.getStatus().quotaObservations);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('private'), false);
  assert.equal(text.includes('someone'), false);
  const s = am.quotaObservations.summary(clock.now);
  assert.equal(s.total.dispatches, 2);
  assert.equal(s.families.claude.dispatches, 1);
  assert.equal(s.families.zai.dispatches, 1);
  assert.equal(s.version, 1);
  assert.equal(s.windowHours, OBSERVATION_WINDOW_HOURS);
  assert.equal(s.nearPause, NEAR_PAUSE);
  assert.equal(s.since, new Date(Math.floor(clock.now / H) * H).toISOString());
}));

test('counts: dispatches with no reading, below, near and at or past the pause point', () => {
  const q = new QuotaObservations();
  const now = MONDAY_10_UTC;
  const run = (util, pause = 0.9, at = now - 10_000) => {
    const snap = q.dispatch('claude', { util, resetAt: now + H, at }, pause, now);
    q.book(snap, { util, resetAt: now + H, at }, now + 1000);
  };
  run(null); run(0.5); run(0.5); run(0.87); run(0.9); run(0.99);
  const t = q.summary(now).total;
  assert.equal(t.dispatches, 6);
  assert.equal(t.noReading, 1);
  assert.deepEqual(t.atDispatch, { below: 2, near: 1, atOrPast: 2 });
  assert.deepEqual(q.summary(now).families, { claude: t });
});

test('freshness: reading age buckets, unknown when the reading has no time', () => {
  const q = new QuotaObservations();
  const now = MONDAY_10_UTC;
  const age = (ms) => q.book(q.dispatch('claude', { util: 0.5, resetAt: now + H, at: ms == null ? null : now - ms }, 0.9, now), null, now);
  age(10_000); age(59_000); age(60_000); age(299_000); age(300_000); age(1799_000); age(1800_000); age(null);
  // Buckets: under 1 min, under 5 min, under 30 min, older; the bounds are exclusive on the top.
  assert.deepEqual(q.summary(now).total.readingAge, { under1m: 2, under5m: 2, under30m: 2, older: 1, unknown: 1 });
});

// A finished reply in pure form: dispatched at `now` with the reading admission saw, its own
// first quota write (the baseline) at first byte, and the reading as it stands at release.
function reply(q, { now = MONDAY_10_UTC, admitted = 0.5, admittedAt = MONDAY_10_UTC - 10_000, own, ownAt, firstByteAt = MONDAY_10_UTC + 100, resetAt = MONDAY_10_UTC + 3 * H, ownResetAt, end }) {
  const snap = q.dispatch('claude', { util: admitted, resetAt, at: admittedAt }, 0.9, now);
  if (own !== undefined) q.setBaseline(snap, { util: own, resetAt: ownResetAt ?? resetAt, at: ownAt ?? firstByteAt }, firstByteAt);
  q.book(snap, end, now + 30_000);
}

test('crossing: a new reading during the reply, the window rolling, and the rise from the reply\'s own first reading', () => {
  const q = new QuotaObservations();
  const now = MONDAY_10_UTC;
  const later = (util, resetAt = now + 3 * H) => ({ util, resetAt, at: now + 20_000 });
  // Rose 4 points during the reply, still under the point.
  reply(q, { own: 0.80, end: later(0.84) });
  // Crossed the point while the reply ran (4 points: 88 → 92).
  reply(q, { own: 0.88, end: later(0.92) });
  // Rose 6 points and crossed: more than five.
  reply(q, { own: 0.85, end: later(0.91) });
  // The 5-hour window rolled: a new reading, not a rise.
  reply(q, { own: 0.70, end: later(0.02, now + 8 * H) });
  // A new reading of the same value: a new reading, no rise.
  reply(q, { own: 0.50, end: later(0.50) });
  // Reading at release missing: counted as such.
  reply(q, { own: 0.60, end: { util: null, resetAt: null, at: now + 20_000 } });
  const t = q.summary(now).total;
  assert.equal(t.newReadingDuringReply, 5, 'every fresh reading with a value, the rolled one included; the null one is counted apart');
  assert.equal(t.windowRolled, 1);
  assert.equal(t.crossedDuringReply, 2, 'two replies carried their account across its pause point');
  assert.deepEqual(t.rise, { none: 1, upTo1: 0, upTo3: 0, upTo5: 2, over5: 1 }, 'the rolled window is not a rise; the unchanged reading is a new reading with none');
  assert.equal(t.noReadingAtRelease, 1);
  assert.equal(t.noReplyBaseline, 0);
});

test('the reply\'s own admission-time reading is its starting point, never a reading during it', () => {
  const now = MONDAY_10_UTC;
  const total = (args) => { const q = new QuotaObservations(); reply(q, args); return q.summary(now).total; };
  // Admission saw 86%; the reply's own headers report 92% (this reply's admission put it
  // over the line). Nothing after that: nothing happened DURING the reply.
  let t = total({ admitted: 0.86, own: 0.92, end: { util: 0.92, resetAt: now + 3 * H, at: now + 100 } });
  assert.deepEqual(t.atDispatch, { below: 0, near: 1, atOrPast: 0 }, 'the dispatch counts still describe admission');
  assert.equal(t.newReadingDuringReply, 0, 'the reply\'s own reading is where it starts');
  assert.equal(t.crossedDuringReply, 0, 'measured from dispatch this read as a crossing during the reply');
  // A later reading, from 92% to 95%: a rise of 3 points from the reply's own reading, not 9
  // from admission, and no crossing (the reply started past the point).
  t = total({ admitted: 0.86, own: 0.92, end: { util: 0.95, resetAt: now + 3 * H, at: now + 20_000 } });
  assert.equal(t.newReadingDuringReply, 1);
  assert.deepEqual(t.rise, { none: 0, upTo1: 0, upTo3: 1, upTo5: 0, over5: 0 });
  assert.equal(t.crossedDuringReply, 0);
});

test('a reading counts as during the reply only if taken after the first byte and after the reply\'s own reading', () => {
  const now = MONDAY_10_UTC;
  const total = (args) => { const q = new QuotaObservations(); reply(q, args); return q.summary(now).total; };
  const base = { admitted: 0.5, own: 0.5, firstByteAt: now + 1000, ownAt: now + 1000 };
  assert.equal(total({ ...base, end: { util: 0.95, resetAt: now + 3 * H, at: null } }).newReadingDuringReply, 0, 'no time of its own proves nothing');
  assert.equal(total({ ...base, end: { util: 0.95, resetAt: now + 3 * H, at: now - 5000 } }).newReadingDuringReply, 0, 'taken before the dispatch (a late poll)');
  assert.equal(total({ ...base, end: { util: 0.95, resetAt: now + 3 * H, at: now + 500 } }).newReadingDuringReply, 0, 'after dispatch but before the first byte: still admission');
  assert.equal(total({ ...base, end: { util: 0.95, resetAt: now + 3 * H, at: now + 1000 } }).newReadingDuringReply, 0, 'the reply\'s own reading itself');
  // An own reading whose number did not move keeps its OLD time: the first byte still bounds.
  assert.equal(total({ ...base, ownAt: now - 60_000, end: { util: 0.95, resetAt: now + 3 * H, at: now + 500 } }).newReadingDuringReply, 0);
  const t = total({ ...base, end: { util: 0.95, resetAt: now + 3 * H, at: now + 1001 } });
  assert.equal(t.newReadingDuringReply, 1, 'taken after both: during the reply');
  assert.equal(t.crossedDuringReply, 1);
});

test('a reply with no own reading (no first byte, no quota write) is counted apart, never as quiet', () => {
  const now = MONDAY_10_UTC;
  const q = new QuotaObservations();
  reply(q, { end: { util: 0.95, resetAt: now + 3 * H, at: now + 20_000 } });
  const t = q.summary(now).total;
  assert.equal(t.dispatches, 1, 'it was still a dispatch');
  assert.equal(t.noReplyBaseline, 1);
  assert.equal(t.newReadingDuringReply, 0);
  assert.equal(t.crossedDuringReply, 0);
  const snap = q.dispatch('claude', { util: 0.5 }, 0.9, now);
  q.setBaseline(snap, { util: 0.6, at: now + 1 }, NaN);
  assert.equal(snap.base, null, 'a baseline needs a first-byte time');
  q.setBaseline(snap, { util: 0.6, at: now + 1 }, now + 1);
  q.setBaseline(snap, { util: 0.7, at: now + 2 }, now + 2);
  assert.equal(snap.base.util, 0.6, 'the FIRST own reading is the baseline; later ones are readings during the reply');
});

test('no double count: one lease books once however many times it is released; a bounced or link-faulted lease books nothing', () => quiet(() => {
  const am = scoringManager([claude('c'), claude('d')]);
  read5h(am.accounts[0], 0.5); read5h(am.accounts[1], 0.5);
  // A pin (a linked pool's request to this one row) names the account: one lease per row,
  // so no acquire can reuse the previous lease's account and mask a miscount.
  const on = (name, extra = {}) => am.acquireAccount({ ...inference, now: clock.now, pinAccount: name, onlyProvider: 'claude', ...extra });
  const lease = on('c');
  assert.equal(lease.account.name, 'c', 'precondition');
  am.releaseAccount(lease, { success: true, status: 200 });
  am.releaseAccount(lease, { success: true, status: 200 });
  assert.equal(am.quotaObservations.summary(clock.now).total.dispatches, 1);
  const bounced = on('d');
  assert.equal(bounced.account.name, 'd', 'precondition');
  am.releaseAccount(bounced, { bounced: true, status: 503 });
  const fault = on('d');
  am.releaseAccount(fault, { linkFault: true });
  const neutral = on('d');
  am.releaseAccount(neutral, { neutral: true });
  assert.equal(am.quotaObservations.summary(clock.now).total.dispatches, 1, 'bounced, link-fault and neutral releases book nothing');
}));

test('only this pool\'s own accounts are measured, and only real model requests', () => quiet(() => {
  const am = scoringManager([claude('mac')], 0.9);
  read5h(am.accounts[0], 0.5);
  const [m] = mirror(am, [{ name: 'cloud c', type: 'oauth', enabled: true, status: 'active', quota: { unified5h: 0.5, unified5hReset: clock.now + H } }]).rows();
  // No pin: a pin never lands on a mirror (no chained forwarding). Left to score, the
  // request takes the cloud row only when the Mac account cannot take it, so bench the
  // Mac row for this one request (an in-flight depth past the per-account safety cap).
  const mac = am.accounts[0];
  mac.inFlight = am.scheduler.safetyMaxActivePerAccount;
  // A mirror carries Anthropic-API traffic only: the request names a /v1/ path.
  let lease = am.acquireAccount({ ...inference, now: clock.now, onlyProvider: 'claude', path: '/v1/messages' });
  assert.equal(lease.account, m, 'precondition: the request went to the mirror');
  am.releaseAccount(lease, { success: true, status: 200 });
  assert.equal(am.quotaObservations.summary(clock.now).total.dispatches, 0, 'a mirror row is the cloud\'s account: the cloud measures it');
  mac.inFlight = 0;
  const onMac = (extra) => am.acquireAccount({ now: clock.now, pinAccount: 'mac', onlyProvider: 'claude', ...extra });
  const local = onMac({});
  assert.equal(local.account, mac, 'precondition');
  am.releaseAccount(local, { success: true, status: 200 });
  assert.equal(am.quotaObservations.summary(clock.now).total.dispatches, 0, 'a request without modelRequest (count-tokens, a probe) is not measured');
  const count = onMac({ ...inference, isCountTokens: true });
  assert.equal(count.account, mac, 'precondition');
  am.releaseAccount(count, { success: true, status: 200 });
  assert.equal(am.quotaObservations.summary(clock.now).total.dispatches, 0, 'a count-tokens request is not an inference request');
}));

test('a request with no 5-hour reading is counted as such, and one on a GLM account is measured against its 100% wall', () => quiet(() => {
  const am = scoringManager([claude('c'), glm('g')]);
  const [c, g] = am.accounts;
  read5h(g, 0.97);
  let lease = am.acquireAccount({ ...inference, now: clock.now, onlyProvider: 'claude' });
  assert.equal(lease.account, c);
  am.releaseAccount(lease, { success: true, status: 200 });
  lease = am.acquireAccount({ ...inference, now: clock.now, onlyProvider: 'zai' });
  assert.equal(lease.account, g);
  am.releaseAccount(lease, { success: true, status: 200 });
  const f = am.quotaObservations.summary(clock.now).families;
  assert.equal(f.claude.dispatches, 1);
  assert.equal(f.claude.noReading, 1);
  assert.deepEqual(f.zai.atDispatch, { below: 0, near: 1, atOrPast: 0 }, '97% of a GLM window is near its 100% pause point, not past it');
}));

test('the window is bounded: counts older than 24 hours leave the summary and memory', () => {
  const q = new QuotaObservations();
  const t0 = MONDAY_10_UTC;
  q.book(q.dispatch('claude', { util: 0.5, resetAt: t0 + H, at: t0 }, 0.9, t0), null, t0);
  assert.equal(q.summary(t0).total.dispatches, 1);
  const later = t0 + (OBSERVATION_WINDOW_HOURS + 1) * H + 5 * 60_000;
  q.book(q.dispatch('claude', { util: 0.5, resetAt: later + H, at: later }, 0.9, later), null, later);
  const s = q.summary(later);
  assert.equal(s.total.dispatches, 1, 'only the new dispatch is inside the window');
  assert.equal(q._hours.size, 1, 'the old bucket is dropped');
  assert.equal(s.since, new Date(Math.floor(later / H) * H).toISOString());
});

test('reading quotaObservations changes no routing state: getStatus() and summary() leave every account as it was', () => quiet(() => {
  const am = scoringManager([claude('c', { sessionThreshold: 0.6, capUtilization: 0.5 }), glm('g'), claude('d')]);
  const [c, g, d] = am.accounts;
  read5h(c, 0.3); read5h(g, 0.4); read5h(d, 0.2);
  // One finished dispatch, so the summary has something to read.
  const lease = am.acquireAccount({ ...inference, now: clock.now, pinAccount: 'c', onlyProvider: 'claude' });
  assert.equal(lease.account, c, 'precondition');
  am.releaseAccount(lease, { success: true, status: 200 });
  // Then: past its cap, with a stored lift past its grace (the one piece of state a display
  // read used to end).
  read5h(c, 0.55);
  c.capLift = { active: true, since: clock.now - 1000, graceUntil: clock.now - 1, mode: 'full', sourceEndsAt: clock.now + 30 * DAY, reason: 'test' };
  // A first status read may create per-account bookkeeping it keeps (the clock is frozen, so
  // nothing else moves between reads): compare the reads after it.
  am.getStatus();
  assert.equal(c.capLift.active, true, 'even the first status read does not end the lift');
  const snapshot = () => JSON.stringify(am.accounts);
  const before = snapshot();
  const settings = am.routingSettings();
  const peakBefore = am.peakSummary(clock.now);
  for (let i = 0; i < 3; i++) {
    const s = am.getStatus().quotaObservations;
    assert.equal(s.total.dispatches, 1, 'the counts are read');
    assert.deepEqual(am.quotaObservations.summary(clock.now), s, 'and getStatus() exposes the summary as it is');
  }
  assert.equal(snapshot(), before, 'no account field was written: readings, status, cooldowns, capLift and bindings all as they were');
  assert.equal(c.capLift.active, true, 'the expired lift was not ended by the read');
  assert.equal(am._isAvailable(c, { peek: true, now: clock.now }), false, 'and the router still reads the same verdict: capped at 0.5 with the lift expired');
  assert.deepEqual(am.routingSettings(), settings);
  assert.deepEqual(am.peakSummary(clock.now), peakBefore);
  assert.equal(am.quotaObservations.summary(clock.now).total.dispatches, 1, 'reading books nothing either');
}));

test('an unknown family or an unusable pause point records nothing', () => {
  const q = new QuotaObservations();
  const now = MONDAY_10_UTC;
  assert.equal(q.dispatch('nope', { util: 0.5, at: now }, 0.9, now), null);
  assert.equal(q.dispatch('claude', { util: 0.5, at: now }, NaN, now), null);
  assert.equal(q.dispatch('claude', { util: 0.5, at: now }, 0, now), null);
  q.book(null, null, now); q.book({ family: 'nope' }, null, now);
  assert.equal(q.summary(now).total.dispatches, 0);
  assert.deepEqual(q.summary(now).families, {});
});

// ── The 5-hour reading time moves only with the number ───────────────────────────────────
const H5 = 'anthropic-ratelimit-unified-5h-utilization';

test('fiveHourReadAt stamps every 5-hour reading a writer received, the same number included; no meter and no value move nothing', () => quiet(() => {
  const am = manager([claude('c'), glm('g')]);
  const [c, g] = am.accounts;
  am.updateQuota(0, { [H5]: '0.4' });
  assert.equal(c.quota.fiveHourReadAt, clock.now, 'a reply\'s 5-hour header is a reading');
  clock.now += 60_000;
  am.updateQuota(0, { [H5]: '0.4' });
  assert.equal(c.quota.fiveHourReadAt, clock.now, 'the same number measured again is a new reading: its age restarts');
  const measured = clock.now;
  clock.now += 60_000;
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.3' });
  am.applyUsageData(0, { fiveHour: { utilization: null, resetAt: clock.now + H } });
  assert.equal(c.quota.fiveHourReadAt, measured, 'a weekly-only header and a probe with no 5-hour value measured nothing');
  assert.equal(c.quota.lastHeaderQuotaAt, clock.now, 'while the header time did move: it is not the reading\'s time');
  am.applyUsageData(0, { fiveHour: { utilization: 0.4, resetAt: clock.now + H } });
  assert.equal(c.quota.fiveHourReadAt, clock.now, 'a probe of the same number is a reading too');
  assert.equal(c.quota.fiveHourReadValue, 0.4);
  am.applyProviderUsage(1, { source: 'zai', ses: { utilization: 0.2, resetAt: clock.now + H }, wk: null });
  const gFirst = g.quota.fiveHourReadAt;
  assert.equal(gFirst, clock.now);
  clock.now += 30_000;
  am.updateQuota(1, {});
  assert.equal(g.quota.fiveHourReadAt, gFirst, 'a GLM reply carries no 5-hour meter: not a reading');
  am.applyProviderUsage(1, { source: 'zai', ses: { utilization: 0.2, resetAt: g.quota.providerSesReset }, wk: null });
  assert.equal(g.quota.fiveHourReadAt, clock.now, 'a GLM probe of the same number is');
  // A window whose reset was already spent stores no reading, whatever the probe said.
  clock.now += 30_000;
  g.quota.zaiSessionRedeemedUntil = g.quota.providerSesReset;
  am.applyProviderUsage(1, { source: 'zai', ses: { utilization: 0.9, resetAt: g.quota.providerSesReset }, wk: null });
  assert.equal(g.quota.providerSes, null, 'precondition: the redeemed window stores nothing');
  assert.equal(g.quota.fiveHourReadAt, clock.now - 30_000, 'and so stamps nothing');
}));

test('a reading taken again with the same number restarts the age at dispatch and is the reply\'s rise of none', () => quiet(() => {
  const am = scoringManager([claude('c')]);
  const [c] = am.accounts;
  am.updateQuota(0, { [H5]: '0.5' });
  clock.now += 20 * 60_000;
  am.updateQuota(0, { [H5]: '0.5' });                  // measured again 20 minutes later
  clock.now += 10_000;
  const ri = { ...inference, now: clock.now, pinAccount: 'c', onlyProvider: 'claude' };
  const lease = am.acquireAccount(ri);
  assert.equal(lease.account, c, 'precondition');
  clock.now += 1000;
  ri._firstUpstreamByteAt = clock.now;
  am.updateQuota(0, { [H5]: '0.5' });                  // the reply's own reading
  clock.now += 30_000;
  am.updateQuota(0, { [H5]: '0.5' });                  // measured during the reply, unchanged
  am.releaseAccount(lease, { success: true, status: 200 });
  const t = am.quotaObservations.summary(clock.now).total;
  assert.equal(t.readingAge.under1m, 1, '10 s old at dispatch, not 20 minutes (it was measured, not changed)');
  assert.equal(t.newReadingDuringReply, 1, 'a reading taken during the reply, though the number held');
  assert.equal(t.rise.none, 1);
}));

// ── Live replies: the baseline is the reply's own first quota write ──────────────────────
test('a live reply takes its own first quota write as its baseline; another reply\'s later reading is during it', () => quiet(() => {
  const am = scoringManager([claude('c')]);
  const [c] = am.accounts;
  read5h(c, 0.86);
  const ri = { ...inference, now: clock.now, pinAccount: 'c', onlyProvider: 'claude' };
  const lease = am.acquireAccount(ri);
  assert.equal(lease.account, c, 'precondition');
  clock.now += 2000;
  ri._firstUpstreamByteAt = clock.now;                 // the proxy stamps the first byte ...
  am.updateQuota(0, { [H5]: '0.88' });                 // ... then applies this reply's own headers
  assert.equal(lease.quotaObs.base.util, 0.88);
  assert.equal(lease.quotaObs.base.firstByteAt, clock.now);
  clock.now += 20_000;
  am.updateQuota(0, { [H5]: '0.91' });                 // a concurrent reply's headers while this one streams
  assert.equal(lease.quotaObs.base.util, 0.88, 'only the first write after the first byte is the baseline');
  am.releaseAccount(lease, { success: true, status: 200 });
  const t = am.quotaObservations.summary(clock.now).total;
  assert.deepEqual(t.atDispatch, { below: 0, near: 1, atOrPast: 0 }, 'admission saw 86%');
  assert.equal(t.newReadingDuringReply, 1);
  assert.equal(t.crossedDuringReply, 1, '88% at its own first reading, 91% while it ran');
  assert.equal(t.rise.upTo3, 1, '3 points from its own reading, not 5 from admission');
  assert.equal(t.noReplyBaseline, 0);
}));

test('a reply whose own headers are its only reading shows no crossing during it, even when they crossed the point', () => quiet(() => {
  const am = scoringManager([claude('c')]);
  read5h(am.accounts[0], 0.86);
  const ri = { ...inference, now: clock.now, pinAccount: 'c', onlyProvider: 'claude' };
  const lease = am.acquireAccount(ri);
  clock.now += 2000;
  ri._firstUpstreamByteAt = clock.now;
  am.updateQuota(0, { [H5]: '0.92' });
  clock.now += 20_000;
  am.releaseAccount(lease, { success: true, status: 200 });
  const t = am.quotaObservations.summary(clock.now).total;
  assert.equal(t.newReadingDuringReply, 0, 'the reply\'s own admission-time headers are where it starts');
  assert.equal(t.crossedDuringReply, 0);
}));

test('no first byte, or a first-byte stamp left by an earlier attempt: the reply has no baseline yet', () => quiet(() => {
  const am = scoringManager([claude('c'), claude('d')]);
  read5h(am.accounts[0], 0.5); read5h(am.accounts[1], 0.5);
  // First attempt, on c: refused before any byte (no first byte at all): counted apart.
  const ri = { ...inference, now: clock.now, pinAccount: 'c', onlyProvider: 'claude' };
  let lease = am.acquireAccount(ri);
  assert.equal(lease.account.name, 'c', 'precondition');
  clock.now += 1000;
  am.updateQuota(0, { [H5]: '0.55' });                 // another reply's headers, before this one started
  assert.equal(lease.quotaObs.base, null);
  am.releaseAccount(lease, { status: 500, error: 'upstream_error' });
  assert.equal(am.quotaObservations.summary(clock.now).total.noReplyBaseline, 1);
  // The failover to d reuses the same request, which still carries a first-byte stamp from
  // an earlier answer (here: c answered, then the stream broke before the body).
  ri._firstUpstreamByteAt = clock.now - 500;
  ri.pinAccount = 'd';
  lease = am.acquireAccount(ri);
  assert.equal(lease.account.name, 'd', 'precondition');
  clock.now += 1000;
  am.updateQuota(1, { [H5]: '0.57' });
  assert.equal(lease.quotaObs.base, null, 'the earlier attempt\'s stamp is not this reply\'s first byte');
  ri._firstUpstreamByteAt = clock.now;
  am.updateQuota(1, { [H5]: '0.58' });
  assert.equal(lease.quotaObs.base.util, 0.58, 'this attempt\'s own first byte is');
  am.releaseAccount(lease, { success: true, status: 200 });
  assert.equal(am.quotaObservations.summary(clock.now).total.noReplyBaseline, 1, 'unchanged: this one had a baseline');
  assert.equal(am._quotaObsLeases.size, 0, 'released leases leave no trace on the account');
}));

test('a GLM reply carries no 5-hour header: its own quota write still sets the baseline, and a probe while it runs is during it', () => quiet(() => {
  const am = scoringManager([glm('g')]);
  const [g] = am.accounts;
  read5h(g, 0.5);
  const ri = { ...inference, now: clock.now, onlyProvider: 'zai' };
  const lease = am.acquireAccount(ri);
  assert.equal(lease.account, g, 'precondition');
  clock.now += 2000;
  ri._firstUpstreamByteAt = clock.now;
  am.updateQuota(0, {});
  assert.equal(lease.quotaObs.base.util, 0.5);
  clock.now += 60_000;
  am.applyProviderUsage(0, { source: 'zai', ses: { utilization: 0.62, resetAt: g.quota.providerSesReset }, wk: null });
  am.releaseAccount(lease, { success: true, status: 200 });
  const t = am.quotaObservations.summary(clock.now).families.zai;
  assert.equal(t.newReadingDuringReply, 1);
  assert.equal(t.rise.over5, 1);
  assert.equal(t.crossedDuringReply, 0, 'GLM pauses at 100%');
}));

// ── A GLM/Kimi pause point survives restart and re-sync ─────────────────────────────────
test('a config GLM/Kimi pause point survives a re-sync and adding another provider, and leaves when config drops it', () => {
  const am = manager([claude('c')]);
  const kimiEntry = { name: 'kimi 1', provider: 'kimi', token: 'k2' };
  am.loadConfigProviders([{ name: 'glm 1', provider: 'zai', token: 'k1', sessionThreshold: 0.7 }, kimiEntry]);
  const g = am.accounts.find(a => a.name === 'glm 1');
  const k = am.accounts.find(a => a.name === 'kimi 1');
  assert.equal(g.sessionThreshold, 0.7);
  assert.equal(am._pausePointFor(g), 0.7);
  assert.equal(k.sessionThreshold, null);
  assert.equal(am._pausePointFor(k), 1);
  am.loadConfigProviders([{ name: 'glm 1', provider: 'zai', token: 'k1', sessionThreshold: 0.7 }, kimiEntry]);
  assert.equal(g.sessionThreshold, 0.7, 're-sync of an existing provider keeps it');
  am.loadConfigProviders([...am.configProviderEntries(), { name: 'glm 2', provider: 'zai', token: 'k3' }]);
  assert.equal(am.accounts.find(a => a.name === 'glm 1').sessionThreshold, 0.7, 'adding one provider (the whole list reloads) keeps the others\'');
  const list = () => [kimiEntry, { name: 'glm 2', provider: 'zai', token: 'k3' }];
  am.loadConfigProviders([{ name: 'glm 1', provider: 'zai', token: 'k1' }, ...list()]);
  assert.equal(g.sessionThreshold, null, 'config dropped it: back to the default');
  am.loadConfigProviders([{ name: 'glm 1', provider: 'zai', token: 'k1', sessionThreshold: 0.6 }, ...list()]);
  assert.equal(g.sessionThreshold, 0.6, 'and an edit on disk applies to the live account');
  am.loadConfigProviders([{ name: 'glm 1', provider: 'zai', token: 'k1', sessionThreshold: 1.5 }, ...list()]);
  assert.equal(g.sessionThreshold, null, 'an invalid value is the default, never coerced');
});

test('a runtime GLM provider keeps its pause point across a restart, and a header re-send never clears it', () => {
  const am = manager([claude('c')]);
  am.upsertRuntimeAccount({ name: 'glm-fallback', type: 'provider', provider: 'zai', authToken: 'tok' });
  const g = am.accounts.find(a => a.name === 'glm-fallback');
  assert.equal(g.sessionThreshold, null);
  g.sessionThreshold = 0.8;                                            // set in the terminal
  am.upsertRuntimeAccount({ name: 'glm-fallback', type: 'provider', provider: 'zai', authToken: 'tok2' });   // `cc all` re-sends the key
  assert.equal(g.sessionThreshold, 0.8, 'the header path omits the field and clears nothing');
  const saved = JSON.parse(JSON.stringify(am.exportRuntimeProviders()));
  assert.equal(saved.find(p => p.name === 'glm-fallback').sessionThreshold, 0.8, 'written to state with the provider');
  const restarted = manager([claude('c')]);
  restarted.restoreRuntimeProviders(saved);
  const r = restarted.accounts.find(a => a.name === 'glm-fallback');
  assert.equal(r.sessionThreshold, 0.8);
  assert.equal(restarted._pausePointFor(r), 0.8);
  g.sessionThreshold = null;
  const again = manager([claude('c')]);
  again.restoreRuntimeProviders(JSON.parse(JSON.stringify(am.exportRuntimeProviders())));
  assert.equal(again._pausePointFor(again.accounts.find(a => a.name === 'glm-fallback')), 1, 'none saved, none restored: GLM\'s 100%');
});

// ── Round-2 review ────────────────────────────────────────────────────────────────────────
test('a native ChatGPT reply whose quota headers are older than another reply\'s still gets its own baseline', () => quiet(() => {
  const am = manager([codex('x')]);
  const [x] = am.accounts;
  x.quota.unified5h = 0.4; x.quota.fiveHourReadAt = clock.now - 1000;
  // A live reply on the account, registered as acquireAccount registers one.
  const live = (firstByteBefore = null) => {
    const ri = { _firstUpstreamByteAt: firstByteBefore };
    const lease = { account: x, requestInfo: ri, quotaObsFirstByteBefore: firstByteBefore,
      quotaObs: am.quotaObservations.dispatch('codex', fiveHourReading(x), 0.9, clock.now) };
    am._quotaObsLeases.set(x, new Set([lease]));
    return { ri, lease };
  };
  let { ri, lease } = live();
  clock.now += 1000;
  ri._firstUpstreamByteAt = clock.now;
  x.codexQuotaSentAt = clock.now;                      // another reply's newer reading is already in
  am.applyCodexQuotaHeaders(0, {}, clock.now - 5000, 'gpt-x');
  assert.ok(lease.quotaObs.base, 'the stale header is still this reply\'s first quota write');
  assert.equal(lease.quotaObs.base.firstByteAt, clock.now);
  assert.equal(lease.quotaObs.base.util, 0.4, 'its starting point is the reading as it stands (the newer one)');
  assert.equal(x.codexQuotaSentAt, clock.now, 'the stale quota write itself is still refused');
  assert.equal(x.quota.lastHeaderQuotaAt, null);
  ({ ri, lease } = live());
  clock.now += 1000;
  ri._firstUpstreamByteAt = clock.now;
  am.applyCodexQuotaHeaders(0, {}, clock.now, 'gpt-x');
  assert.ok(lease.quotaObs.base, 'a fresh reply with no quota headers is still a reply that started');
  ({ ri, lease } = live(clock.now));                   // a stamp left by an earlier attempt
  am.applyCodexQuotaHeaders(0, {}, clock.now - 5000, 'gpt-x');
  assert.equal(lease.quotaObs.base, null, 'before this attempt\'s own first byte: no baseline');
}));

test('retry time: an account pause point under the cutoff is not released early by a rising cap', () => {
  // Rising cap 0.5 → 0.9 (the cutoff), account pause point 0.7, reading 0.75. The cap passes
  // 0.75 about an hour before the reset, but 0.75 is past the account's own point, which
  // keeps it benched until the 5-hour reset: the retry time is the reset.
  const am = manager([claude('c', { sessionThreshold: 0.7, capUtilization: 0.5 })]);
  const [c] = am.accounts;
  read5h(c, 0.75, 2 * H);
  assert.equal(c.capMode, 'dynamic');
  assert.equal(am._isSessionQuotaUnavailable(c, clock.now, true), true, 'precondition: benched');
  const capCrossing = am._capUnbenchAt(c, 0.75, 'ses', clock.now);
  assert.ok(capCrossing != null && capCrossing < clock.now + 2 * H, 'precondition: the cap alone would release it before the reset');
  const info = am._shortTermRetry(c, clock.now, c.quota);
  assert.equal(info.cause, 'session_limit');
  assert.equal(info.retryAt, clock.now + 2 * H, 'the oracle waits for the reset');
  // Control: the same shape without an account pause point (the cutoff, 0.9): the cap's
  // crossing is the retry time, as before.
  const ctl = manager([claude('d', { capUtilization: 0.5 })]);
  const [d] = ctl.accounts;
  read5h(d, 0.75, 2 * H);
  assert.equal(ctl._shortTermRetry(d, clock.now, d.quota).retryAt, ctl._capUnbenchAt(d, 0.75, 'ses', clock.now));
  // And a reading UNDER the account's point is released by the cap's crossing.
  read5h(c, 0.65, 2 * H);
  const under = am._capUnbenchAt(c, 0.65, 'ses', clock.now);
  assert.ok(under != null);
  assert.equal(am._shortTermRetry(c, clock.now, c.quota).retryAt, under);
});
