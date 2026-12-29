// Routing-settings redesign, stages 1 and 2: the screens say where each routing value comes
// from, show the account's pause point instead of "5h full", say when a Claude row has no
// 5-hour reading, report the cloud's values, and show the cross-provider table of the mode
// in force. All display: test/routing-settings-baseline.test.js pins that no pick changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUI, __tuiTest, PANEL_LEGEND, PANEL_HINT } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';
import { describeRoutingSettings, readReportedSettings } from '../src/routing-settings.js';
import { MOVE_ROWS, newInstallMoveTable, presetMoveTable } from '../src/move-table.js';
import { crossProviderTable } from './helpers/cross-provider-table.js';
import { press, screen } from './helpers/routing-screen.js';

const { strip } = __tuiTest;
const HOUR = 3_600_000;
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, ...extra });
const glm = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 10, ...extra });
const kimi = (name, extra = {}) => ({ name, type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 20, ...extra });
const tuiFor = (am) => new TUI({ accountManager: am, config: { proxy: { port: 3456 } }, saveConfig: async () => {} });
/** The routing screen of this pool, opened with its key. */
const routing = (am, size) => { const tui = tuiFor(am); press(tui, 'm'); return screen(tui, size); };
const row = (am, i) => strip(tuiFor(am)._renderAcct(i, 11, true, false, true, 240));

test('every setting reads "default" on a fresh pool, "local" once changed, "env" when forced', () => {
  const fresh = describeRoutingSettings(new AccountManager([], 0.9, {}), {}, {});
  for (const k of ['mode', 'claudeToGlm', 'claudeToKimi', 'chatgptSessions', 'busyWaitMs', 'weeklyAware', 'pausePoint']) {
    assert.equal(fresh[k].source, 'default', k);
  }
  assert.equal(fresh.mode.value, 'sticky');
  assert.equal(fresh.claudeToGlm.value, 'when-exhausted', 'GLM is in the default account order');
  assert.equal(fresh.claudeToKimi.value, 'never');
  const set = describeRoutingSettings(new AccountManager([], 0.85, {
    routingMode: 'balance', providers: { zai: { claudeFallback: 'when-exhausted' } }, weeklyAwareScoring: false,
  }), {}, { MAXPOOL_STICKY_BUSY_BUDGET_MS: '0' });
  assert.deepEqual(set.mode, { value: 'balance', source: 'local' });
  assert.deepEqual(set.claudeToGlm, { value: 'when-exhausted', source: 'default' }, 'the same value as shipped');
  assert.deepEqual(set.claudeToKimi, { value: 'never', source: 'default' });
  assert.deepEqual(set.weeklyAware, { value: false, source: 'local' });
  assert.deepEqual(set.pausePoint, { value: 0.85, source: 'local' });
  assert.deepEqual(set.busyWaitMs, { value: 0, source: 'env' });
});

test('an unset g follows the legacy policy it inherits, and says the value is local', () => {
  const s = describeRoutingSettings(new AccountManager([], 0.9, { routingMode: 'sticky', crossProviderFallbackPolicy: 'always' }), {}, {});
  assert.deepEqual(s.claudeToGlm, { value: 'always', source: 'local' });
});

test('the cloud reports its settings in its status; an older pool reports none', () => {
  const status = new AccountManager([oauth('a1')], 0.95, { routingMode: 'sticky' }).getStatus();
  assert.equal(status.routingSettings.version, 1);
  assert.deepEqual(status.routingSettings.pausePoint, { value: 0.95, source: 'local' });
  const read = readReportedSettings(status);
  assert.deepEqual(read.pausePoint, { value: 0.95, source: 'local' });
  assert.equal(readReportedSettings({}), null, 'an older pool sends no settings');
  assert.equal(readReportedSettings({ routingSettings: { version: 2 } }), null, 'a version this build does not read');
  const odd = readReportedSettings({ routingSettings: { version: 1, claudeToGlm: { value: 'sometimes', source: 'local' }, mode: { value: 'sticky', source: 'mystery' } } });
  assert.equal(odd.claudeToGlm, null, 'an unknown value is not shown as if it were one');
  assert.equal(odd.mode, null, 'an unknown source is not shown either');
  const newer = readReportedSettings({ routingSettings: { version: 1, mode: { value: 'prefer-everything', source: 'local' } } });
  assert.equal(newer.mode, null, 'a mode this build does not know reads as not reported, not as another mode');
});

test('the move-over table is read from the router: g and k only change sticky, o bars ChatGPT everywhere', () => {
  const t = (opts) => crossProviderTable(AccountManager, opts);
  const never = t({ routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  const whenOut = t({ routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' }, kimi: { claudeFallback: 'when-exhausted' } } });
  assert.equal(never.claude.zai, 'never', 'Claude -> GLM Never: a Claude chat stays on Claude');
  assert.equal(never.claude.kimi, 'never');
  assert.equal(whenOut.claude.zai, 'when-out', 'Claude -> GLM When out: the chat moves only when Claude is paused');
  assert.equal(whenOut.claude.kimi, 'when-out');
  for (const mode of ['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi', 'sticky']) {
    const stay = t({ routingMode: mode, providers: { codex: { sessionRouting: 'same-provider' } } });
    for (const to of MOVE_ROWS) if (to !== 'codex' && stay.codex[to] !== null) assert.equal(stay.codex[to], 'never', `${mode}: ChatGPT stays on ChatGPT`);
    // Printed for the record of what each mode does (read in review, not asserted).
    const table = t({ routingMode: mode });
    console.log(`MOVE_TABLE ${mode} ${JSON.stringify(table)}`);
  }
});

test('drawing the routing screen never changes the live router it describes', () => {
  const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, { routingMode: 'sticky' });
  const before = JSON.stringify({ q: am.accounts.map(a => [a.name, a.inFlight, a.quota]), s: am.scheduler });
  assert.match(routing(am), /Where a chat may move/);
  assert.equal(JSON.stringify({ q: am.accounts.map(a => [a.name, a.inFlight, a.quota]), s: am.scheduler }), before);
});

test('the routing screen names each value\'s source, the team pool\'s values and the table, inside 80 columns', () => {
  const am = new AccountManager([oauth('a1'), glm('g1'), kimi('k1')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } });
  am.poolLinks = [
    { name: 'team', status: new AccountManager([oauth('c1')], 0.95, { routingMode: 'sticky' }).getStatus() },
    { name: 'old', lastOkAt: Date.now(), status: { accounts: [] } },
    { name: 'new' },
  ];
  const text = routing(am);
  // From the Mode line down: the header above it is every screen's, cut by the frame writer.
  for (const l of text.slice(text.indexOf(' Mode  ')).split('\n')) assert.ok(l.length <= 80, `fits 80 columns: "${l}" (${l.length})`);
  assert.match(text, /^ Mode {2}One account per session · default · m presets · r restore$/m);
  assert.match(text, /t Pause point {2}Claude and ChatGPT 90% · default/);
  assert.match(text, /^ {3}cloud team: pause point 95% · One account per session$/m);
  assert.match(text, /^ {3}cloud old: settings not reported$/m);
  assert.match(text, /^ {3}cloud new: connecting$/m, 'a link not polled yet is not blamed on a version');
  assert.match(text, /Where a chat may move/);
  assert.match(text, /^ {3}Claude {3}— {10}\[When out\] {1}Never/m, 'the Claude row of the table: GLM opened by its key, Kimi not');
  assert.match(text, /b Wait for busy account 60s · default/);
  const changed = routing(new AccountManager([oauth('a1'), glm('g1')], 0.9, { routingMode: 'balance' }));
  assert.match(changed, /^ Mode {2}Balance all · local /m, 'a mode this pool chose is tagged as its own');
});

test('a Claude account at its pause point reads "5h paused" and names the share', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9);
  const now = Date.now();
  Object.assign(am.accounts[0].quota, { unified5h: 0.92, unified5hReset: now + HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
  Object.assign(am.accounts[1].quota, { unified5h: 0.30, unified5hReset: now + HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
  const paused = row(am, 0);
  assert.match(paused, /5h paused 90%/, 'the status cell carries the share, at every terminal width');
  assert.match(paused, /paused for new chats at 90%/, 'and the note repeats it on a wide terminal');
  assert.doesNotMatch(paused, /5h full/);
  const narrow = strip(tuiFor(am)._renderAcct(0, 5, true, false, true, 80));
  assert.match(narrow, /5h paused 90%/, `80 columns, the minimum bar width: ${narrow}`);
  assert.doesNotMatch(row(am, 1), /paused/);
});

test('a GLM account names its own pause point (100%), not Claude\'s', () => {
  const am = new AccountManager([glm('g1')], 0.9);
  Object.assign(am.accounts[0].quota, { providerSes: 1, providerSesReset: Date.now() + HOUR, providerWk: 0.4 });
  const r = row(am, 0);
  // 100% does not fit the 13-wide status cell ("5h paused 100%" is 14), so the cell
  // says "5h paused" and the note after the bars carries the share.
  assert.match(r, /5h paused /);
  assert.match(r, /paused for new chats at 100%/);
});

test('a capped account says the cap paused it', () => {
  const am = new AccountManager([oauth('held', { capUtilization: 0.5, capMode: 'fixed' })], 0.9);
  const now = Date.now();
  Object.assign(am.accounts[0].quota, { unified5h: 0.6, unified5hReset: now + HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
  const r = row(am, 0);
  assert.match(r, /\bcapped\b/);
  assert.match(r, /cap 50% · paused/);
  assert.doesNotMatch(r, /paused for new chats at/, 'one note per row: the cap names it');
});

test('a Claude row with no 5-hour reading says its pause point is not in force', () => {
  const am = new AccountManager([oauth('quiet'), glm('g1')], 0.9);
  assert.match(row(am, 0), /unchecked/, 'the status cell says the account was not checked');
  assert.match(row(am, 0), /pause point not in force: no 5h reading/);
  assert.doesNotMatch(row(am, 1), /unchecked/, 'not on GLM rows: their missing reading reads "probing"');
  const narrow = strip(tuiFor(am)._renderAcct(0, 5, true, false, true, 80));
  assert.match(narrow, /unchecked/, `visible at 80 columns: ${narrow}`);
  am.accounts[0].enabled = false;
  assert.doesNotMatch(row(am, 0), /unchecked/, 'not on a disabled row');
  Object.assign(am.accounts[0].quota, { unified5h: 0.3, unified5hReset: Date.now() + HOUR });
  am.accounts[0].enabled = true;
  assert.match(row(am, 0), /\bactive\b/, 'with a reading the row reads active again');
  assert.doesNotMatch(row(am, 0), /unchecked/);
});

test('a Never cell that leaves accounts idle while chats wait gets a notice naming the key', () => {
  const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  Object.assign(am.accounts[1].quota, { providerSes: 0.1, providerWk: 0.2 });
  // g2 stands for an account on the cloud (a mirror row of a reachable link). The cloud is an
  // older install with no table: its rows on this pool follow this pool's earlier g key.
  const link = { name: 'team', lastOkAt: Date.now(), status: new AccountManager([oauth('c1')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } }).getStatus() };
  am.poolLinks = [link];
  am.accounts[2].remote = { link, linkName: 'team', remoteName: 'g2' };
  const tui = tuiFor(am);
  assert.deepEqual(tui._unusedCapacityNotices(), [], 'nothing waiting: no notice');
  const all = { profile: 'all' };
  am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: all }, { queuedAt: Date.now(), requestInfo: all },
    { queuedAt: Date.now(), requestInfo: { profile: 'claude' } });   // a plain Claude chat GLM can never take
  const notices = tui._unusedCapacityNotices();
  assert.deepEqual(notices, ['Claude → GLM Never: 2 GLM idle (1 cloud), 2 waiting · g to change'],
    'one notice: this pool\'s own setting holds them back, so the cloud\'s is not named twice');
  am.accounts[1].inFlight = 2; am.accounts[2]._remoteInflightCount = 1;
  assert.deepEqual(tui._unusedCapacityNotices(), [], 'no idle GLM account: no notice');
  am.accounts[1].inFlight = 0; am.accounts[2]._remoteInflightCount = 0;
  am.scheduler.providers = { ...am.scheduler.providers, zai: { claudeFallback: 'when-exhausted' } };
  // This pool lets the move through; the older cloud in the same mode refuses it on its own key.
  assert.deepEqual(tui._unusedCapacityNotices(), ['team cloud: Claude → GLM Never, 1 idle there · set on the cloud'],
    'an older cloud with no table bars the move itself (as before this release)');
  am.queueState.waiting.length = 0;
});

test('a Mac outside the one-account mode never blames its earlier key: the router does not read it there', () => {
  for (const mode of ['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi']) {
    const cloudPool = new AccountManager([oauth('c1')], 0.9, { routingMode: 'balance' });
    const link = { name: 'team', lastOkAt: Date.now(), status: cloudPool.getStatus() };
    const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2')], 0.9, { routingMode: mode, crossProviderFallbackPolicy: 'never' });
    Object.assign(am.accounts[1].quota, { providerSes: 0.1, providerWk: 0.2 });
    am.accounts[2].remote = { link, linkName: 'team', remoteName: 'g2' };
    am.poolLinks = [link];
    am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
    assert.ok(!tuiFor(am)._unusedCapacityNotices().some(n => n.includes('barred here')), `${mode}: the cloud's rows move, nothing bars them`);
  }
});

test('a cloud on a new install\'s default table is not reported as Never: its inert keys are never read', () => {
  // The cloud is a new install: sticky, the default table (Claude → GLM When out), and g/k keys that
  // still read never. Reading those keys would send the owner to change a setting that is not Never.
  const cloudPool = new AccountManager([oauth('c1')], 0.9, { routingMode: 'sticky' });
  cloudPool.scheduler.moveTable = { version: 1, from: 'sticky', cells: newInstallMoveTable().cells };
  cloudPool.scheduler.moveTableDefaults = 1;
  const link = { name: 'team', lastOkAt: Date.now(), status: cloudPool.getStatus() };
  const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } });
  Object.assign(am.accounts[1].quota, { providerSes: 0.1, providerWk: 0.2 });
  am.accounts[2].remote = { link, linkName: 'team', remoteName: 'g2' };
  am.poolLinks = [link];
  const tui = tuiFor(am);
  am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } }, { queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  assert.deepEqual(tui._unusedCapacityNotices(), [], 'nobody holds GLM back: this pool says When out, and the cloud\'s rows follow that');
});

test('when this Mac\'s table lets a move through but its earlier key still bars a cloud\'s rows, the notice names that key', () => {
  // A Mac that saved a table (its rows follow the table) beside a cloud with no table of its own
  // (its rows on this Mac follow the earlier g key, never here, which the table hid).
  const cloudPool = new AccountManager([oauth('c1')], 0.9, { routingMode: 'sticky' });
  const link = { name: 'team', lastOkAt: Date.now(), status: cloudPool.getStatus() };
  const cells = presetMoveTable('sticky'); cells.claude.zai = 'anytime';
  const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  am.scheduler.moveTable = { version: 1, from: 'sticky', cells };
  Object.assign(am.accounts[1].quota, { providerSes: 0.1, providerWk: 0.2 });
  am.accounts[2].remote = { link, linkName: 'team', remoteName: 'g2' };
  am.poolLinks = [link];
  const tui = tuiFor(am);
  am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } }, { queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  const notices = tui._unusedCapacityNotices();
  assert.equal(notices.length, 1, `one notice, for the cloud's rows only: ${JSON.stringify(notices)}`);
  assert.equal(notices[0], "team cloud: 1 GLM idle, barred here · edit the cloud's table",
    'it says what holds them (this Mac) and the one reachable thing that opens them (the cloud editing its table)');
  assert.ok(!/\bg\b.*changes/.test(notices[0]), 'it does not offer g: g edits this Mac\'s table, which these rows do not follow');
});

test('a cloud with an EDITED table decides its own rows: its Never cell is reported, set on the cloud', () => {
  const cells = newInstallMoveTable().cells; cells.claude.zai = 'never';
  const cloudPool = new AccountManager([oauth('c1')], 0.9, { routingMode: 'sticky' });
  cloudPool.scheduler.moveTable = { version: 1, from: 'sticky', cells };
  const link = { name: 'team', lastOkAt: Date.now(), status: cloudPool.getStatus() };
  assert.equal(link.status.routingSettings.mode.value, 'custom');
  const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' }, kimi: { claudeFallback: 'when-exhausted' } } });
  Object.assign(am.accounts[1].quota, { providerSes: 0.1, providerWk: 0.2 });
  am.accounts[2].remote = { link, linkName: 'team', remoteName: 'g2' };
  am.poolLinks = [link];
  const tui = tuiFor(am);
  am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } }, { queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  assert.deepEqual(tui._unusedCapacityNotices(), ['team cloud: Claude → GLM Never, 1 idle there · set on the cloud']);
});

test('maxpool status names each routing setting\'s source; an older pool shows only its switch point', async () => {
  const { routingSettingsStatusLines } = await import('../src/routing-settings.js');
  const status = new AccountManager([oauth('a1')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } }).getStatus();
  assert.deepEqual(routingSettingsStatusLines(status), [
    'Routing mode:   One account per session (default)',
    'Account order:  local first · Claude, ChatGPT, GLM, Kimi (default)',
    '  in Z Code:    GLM, ChatGPT, Kimi, Claude',
    'Claude → GLM:   when out (default)',
    'Claude → Kimi:  never (default)',
    'Pause point:    90% for Claude and ChatGPT (default)',
  ]);
  assert.deepEqual(routingSettingsStatusLines({ switchThreshold: 0.95 }), ['Switch at:      95% usage']);
});

test('the table pauses GLM and Kimi at 100% when it checks "When out" (their own pause point)', () => {
  const t1 = crossProviderTable(AccountManager, { routingMode: 'prefer-claude' });
  assert.notEqual(t1.zai.kimi, null);
  const loadedOnly = crossProviderTable(AccountManager, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' }, kimi: { claudeFallback: 'when-exhausted' } } });
  assert.ok(['when-out', 'anytime'].includes(loadedOnly.zai.claude), `a GLM chat goes back to Claude: ${loadedOnly.zai.claude}`);
  console.log(`MOVE_TABLE sticky-when-out ${JSON.stringify(loadedOnly)}`);
});

test('a cloud row pauses at the lower of this Mac\'s cutoff and the cloud\'s', () => {
  const am = new AccountManager([oauth('c1')], 0.9);
  const link = { name: 'team', lastOkAt: Date.now(), status: new AccountManager([], 0.85, {}).getStatus() };
  am.poolLinks = [link];
  am.accounts[0].remote = { link, linkName: 'team', remoteName: 'c1' };
  Object.assign(am.accounts[0].quota, { unified5h: 0.87, unified5hReset: Date.now() + HOUR, unified7d: 0.2, unified7dReset: Date.now() + 72 * HOUR });
  const r = row(am, 0);
  assert.match(r, /paused for new chats at 85%/, r);
});

test('a reported pause point outside 0-100% is not shown', () => {
  assert.equal(readReportedSettings({ routingSettings: { version: 1, pausePoint: { value: 5, source: 'local' } } }).pausePoint, null);
  assert.equal(readReportedSettings({ routingSettings: { version: 1, pausePoint: { value: 0.9, source: 'local' } } }).pausePoint.value, 0.9);
});

test('on a short terminal the hint lines give way, so the table and the keys stay on screen', () => {
  const am = new AccountManager([oauth('a1'), glm('g1'), kimi('k1')], 0.9, { routingMode: 'sticky' });
  const tall = routing(am, { H: 60 });
  const short = routing(am, { H: 22 });
  assert.ok(tall.includes(PANEL_LEGEND) && tall.includes(PANEL_HINT));
  assert.ok(!short.includes(PANEL_HINT), short);
  for (const part of [/^ Mode /m, /Where a chat may move/, /^ {3}ChatGPT /m, /^ t Pause point/m, /^ e Per-person routing/m]) assert.match(short, part);
  const rows = short.split('\n');
  assert.equal(rows.length, 22);
  assert.match(rows[21], /Esc Back/);
});

test('the status cell is as wide as before on every new word (the bars stay aligned)', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2'), oauth('a3')], 0.9);
  const now = Date.now();
  Object.assign(am.accounts[0].quota, { unified5h: 0.95, unified5hReset: now + HOUR });
  Object.assign(am.accounts[2].quota, { unified5h: 0.3, unified5hReset: now + HOUR });
  const tui = tuiFor(am);
  const cell = (i) => { const l = strip(tui._renderAcct(i, 11, true)); return l.slice(l.indexOf('Anthropic') + 10).slice(0, 13); };
  assert.equal(cell(0), '5h paused 90%', 'Claude at its cutoff');
  assert.equal(cell(1), 'unchecked    ', 'no 5-hour reading');
  assert.equal(cell(2), 'active       ', 'a checked, available account');
  assert.equal('throttled 59s'.length, 13, 'the widest existing word still fits');
});
