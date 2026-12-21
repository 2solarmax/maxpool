// A Claude row read "unchecked" with "pause point not in force: no 5h reading" while it was
// serving hundreds of requests an hour (owner 2026-12-21). Measured on both pools the same
// morning: every Claude account had a fresh weekly reading from live response headers and
// none had a five-hour one, because Anthropic's answers carried the weekly window only.
// "Anthropic reports no five-hour window" is positive knowledge, like weeklyAbsent; the
// row says so instead of claiming the account was never checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { TUI, __tuiTest } from '../src/tui.js';

const { strip } = __tuiTest;
const HOUR = 3_600_000;
const oauth = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR });
const tuiFor = (am) => new TUI({ accountManager: am, config: { proxy: { port: 3456 } }, saveConfig: async () => {} });
const row = (am, i, width = 240) => strip(tuiFor(am)._renderAcct(i, 11, true, false, true, width));
const weekOnly = () => ({
  'anthropic-ratelimit-unified-7d-utilization': '0.31',
  'anthropic-ratelimit-unified-7d-reset': new Date(Date.now() + 5 * 24 * HOUR).toISOString(),
  'anthropic-ratelimit-unified-status': 'allowed',
});

test('a live answer carrying only the weekly window marks the five-hour window absent', () => {
  const am = new AccountManager([oauth('busy')], 0.9);
  am.updateQuota(0, weekOnly());
  const q = am.accounts[0].quota;
  assert.equal(q.fiveHourAbsent, true);
  assert.deepEqual(q.unifiedWindowsSeen, ['7d'], 'names of what Anthropic reported, no values');
  assert.equal(q.unified5h, null);
  const r = row(am, 0);
  assert.doesNotMatch(r, /unchecked/, `the row does not claim it was never checked: ${r}`);
  assert.doesNotMatch(r, /pause point not in force/);
  assert.match(r, /\bactive\b/);
  assert.match(r, /Ses\s+none\s/, `the session cell says there is none: ${r}`);
  assert.doesNotMatch(row(am, 0, 80), /unchecked/, 'same at 80 columns');
});

test('a five-hour reading, or a refusal attributed to the five-hour window, clears the flag', () => {
  const am = new AccountManager([oauth('a')], 0.9);
  am.updateQuota(0, weekOnly());
  am.updateQuota(0, { ...weekOnly(), 'anthropic-ratelimit-unified-5h-utilization': '0.42' });
  assert.equal(am.accounts[0].quota.fiveHourAbsent, false);
  assert.equal(am.accounts[0].quota.unified5h, 0.42);
  assert.deepEqual(am.accounts[0].quota.unifiedWindowsSeen, ['5h', '7d']);
  am.updateQuota(0, weekOnly());
  assert.equal(am.accounts[0].quota.fiveHourAbsent, true);
  assert.match(row(am, 0), /Ses\s+42%/, 'a reading still on record is shown, not replaced by "none"');
  assert.doesNotMatch(row(am, 0), /Ses\s+none/);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-representative-claim': 'five_hour' });
  assert.equal(am.accounts[0].quota.fiveHourAbsent, false, 'a five-hour refusal proves the window exists');
});

test('a per-model weekly window counts as weekly; an unknown window name changes nothing', () => {
  const am = new AccountManager([oauth('a')], 0.9);
  am.updateQuota(0, { ...weekOnly(), 'anthropic-ratelimit-unified-7d_fable-utilization': '0.1' });
  assert.equal(am.accounts[0].quota.fiveHourAbsent, true);
  const logs = [];
  const real = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const fresh = new AccountManager([oauth('b')], 0.9);
    const renamed = { ...weekOnly(), 'anthropic-ratelimit-unified-session-utilization': '0.5' };
    fresh.updateQuota(0, renamed);
    fresh.updateQuota(0, renamed);
    assert.equal(fresh.accounts[0].quota.fiveHourAbsent, false, 'a renamed window must never read as "none"');
    assert.match(row(fresh, 0), /unchecked/, 'still honest: no five-hour reading we can use');
  } finally { console.log = real; }
  assert.equal(logs.filter(l => l.includes('"session"')).length, 1, `logged once by name: ${logs}`);
  const none = new AccountManager([oauth('c')], 0.9);
  none.updateQuota(0, { 'content-type': 'application/json' });
  assert.equal(none.accounts[0].quota.fiveHourAbsent, false, 'an answer with no window headers says nothing');
});

test('the usage read: limits without a session entry is absent; with one, present; an unknown kind, unknown', async () => {
  const { fetchUsage } = await import('../src/oauth.js');
  const reset = new Date(Date.now() + 3 * 24 * HOUR).toISOString();
  const read = async (body) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => body });
    try { return await fetchUsage('tok'); } finally { globalThis.fetch = realFetch; }
  };
  const weekly = { kind: 'weekly_all', percent: 31, resets_at: reset };
  const fable = { kind: 'weekly_scoped', percent: 0, resets_at: reset, scope: { model: { display_name: 'Fable' } } };
  const absent = await read({ limits: [weekly, fable], five_hour: null, seven_day: null });
  assert.equal(absent.fiveHourAbsent, true);
  assert.deepEqual(absent.limitKinds, ['weekly_all', 'weekly_scoped']);
  const present = await read({ limits: [{ kind: 'session', percent: 12, resets_at: reset }, weekly] });
  assert.equal(present.fiveHourAbsent, false);
  const renamed = await read({ limits: [{ kind: 'session_v2', percent: 12, resets_at: reset }, weekly] });
  assert.equal(renamed.fiveHourAbsent, undefined, 'a kind this build does not know leaves the flag alone');
  const legacyFive = await read({ limits: [weekly], five_hour: { utilization: 5, resets_at: reset } });
  assert.equal(legacyFive.fiveHourAbsent, false, 'a top-level five_hour reading is a reported window');
  const legacy = await read({ five_hour: null, seven_day: { utilization: 31, resets_at: reset } });
  assert.equal(legacy.fiveHourAbsent, undefined, 'the old shape without limits is ambiguous');

  const am = new AccountManager([oauth('a')], 0.9);
  am.applyUsageData(0, absent);
  assert.equal(am.accounts[0].quota.fiveHourAbsent, true);
  assert.deepEqual(am.accounts[0].quota.usageLimitKinds, ['weekly_all', 'weekly_scoped']);
  am.applyUsageData(0, renamed);
  assert.equal(am.accounts[0].quota.fiveHourAbsent, true, 'unknown leaves the last answer in place');
  am.applyUsageData(0, present);
  assert.equal(am.accounts[0].quota.fiveHourAbsent, false);
  am.applyUsageData(0, { error: 'HTTP 429', status: 429, fiveHourAbsent: true });
  assert.equal(am.accounts[0].quota.fiveHourAbsent, false, 'a failed read knows nothing');
});

test('the flag survives a restart and reaches a mirror row through the cloud status', () => {
  const cloud = new AccountManager([oauth('acct')], 0.9);
  cloud.updateQuota(0, weekOnly());
  const restarted = new AccountManager([oauth('acct')], 0.9);
  restarted.restoreQuotaState(cloud.exportQuotaState());
  assert.equal(restarted.accounts[0].quota.fiveHourAbsent, true);

  const status = cloud.getStatus();
  assert.equal(status.accounts[0].quota.fiveHourAbsent, true, 'the status export carries it');
  const mac = new AccountManager([], 0.9);
  mac.syncRemoteMirrors({ name: 'team', url: 'http://127.0.0.1:9', key: 'k', status, lastOkAt: Date.now(), lastError: null });
  const i = mac.accounts.findIndex(a => a.remote);
  assert.ok(i >= 0, 'the mirror row exists');
  assert.equal(mac.accounts[i].quota.fiveHourAbsent, true);
  assert.doesNotMatch(row(mac, i), /unchecked/, 'the Mac shows the cloud row as checked');

  const older = new AccountManager([], 0.9);
  const legacy = structuredClone(status);
  delete legacy.accounts[0].quota.fiveHourAbsent;
  older.syncRemoteMirrors({ name: 'team', url: 'http://127.0.0.1:9', key: 'k', status: legacy, lastOkAt: Date.now(), lastError: null });
  const j = older.accounts.findIndex(a => a.remote);
  assert.match(row(older, j), /unchecked/, 'an older cloud that sends no flag still reads unchecked');
});

test('the note after the bars rides only on a row whose status reads unchecked', () => {
  const am = new AccountManager([oauth('spent')], 0.9);
  const now = Date.now();
  Object.assign(am.accounts[0].quota, { unified7d: 1, unified7dReset: now + 4 * 24 * HOUR, unifiedStatus: 'rejected' });
  const r = row(am, 0);
  assert.match(r, /exhausted/, `precondition: the weekly limit holds this row: ${r}`);
  assert.doesNotMatch(r, /pause point not in force/, 'an exhausted row is held by its week, not by a pause point');
});

test('a Claude peer Anthropic reports no five-hour window for counts as having room', () => {
  const now = Date.now();
  const am = new AccountManager([0, 1, 2].map(i => oauth(`c${i}`)), 0.9);
  for (const a of am.accounts) {
    a.accountUuid = `u-${a.name}`;
    Object.assign(a.quota, { unified7d: 0.3, unified7dReset: now + 3 * 24 * HOUR, unified5h: null, unified5hReset: null, lastProbeOkAt: now });
  }
  Object.assign(am.accounts[0].quota, { unified7d: 1, unified7dReset: now + 18 * HOUR });
  assert.equal(am.countPeersWithRoom(am.accounts[0], now), 0, 'no five-hour reading and no answer about it: unknown room');
  am.accounts[1].quota.fiveHourAbsent = true;
  am.accounts[2].quota.fiveHourAbsent = true;
  assert.equal(am.countPeersWithRoom(am.accounts[0], now), 2, 'no five-hour limit: the weekly decides');
  Object.assign(am.accounts[2].quota, { unified5h: 0.99, unified5hReset: now + HOUR });
  assert.equal(am.countPeersWithRoom(am.accounts[0], now), 1, 'a five-hour reading on record still counts against room');
});
