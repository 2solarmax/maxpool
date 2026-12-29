// The editable routing screen (routing-settings design stages 2b to 5). Real TUI, real
// key dispatch, a real AccountManager; the only stand-in is the save sink. Each test
// writes through the contracts the router owns (cellsFor / editTable / sessionThresholdOf,
// setRoutingMode with an end time, expirePin), so a screen that saved the wrong shape fails.
// Written against a rented run: none of this was executed on the Mac (2026-12-21).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { TUI, __tuiTest, PANEL_LEGEND, PANEL_HINT } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';
import { APPLIES_TO } from '../src/routing-panel.js';
import { cellsFor, isCustomTable, isDefaultTable, presetMoveTable, sessionThresholdOf, newInstallMoveTable } from '../src/move-table.js';

const { strip } = __tuiTest;
const HOUR = 3_600_000;
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };

const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, ...extra });
const glm = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 10, ...extra });
const kimi = (name, extra = {}) => ({ name, type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 20, ...extra });
const codex = (name) => ({ name, type: 'oauth', provider: 'codex', codexAuth: 'native', codexAccountId: `w-${name}`, accountUuid: `u-${name}`,
  accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, priority: 30,
  codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['high'] }] });
const fleet = () => [oauth('a1'), oauth('a2'), glm('g1'), kimi('k1'), codex('c1')];
const CLOUD = { remote: { link: { name: 'team' }, linkName: 'team', remoteName: 'cloud-row' } };

const PEAK = { peakWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], startMin: 0, endMin: 1440 }], peakTimezone: 'UTC' };
const LABEL = { claude: 'Claude', zai: 'GLM', kimi: 'Kimi', codex: 'ChatGPT' };

/** One terminal on a fresh pool, already on the routing screen. `saved` is every call
 *  the sink received. */
function terminal({ accounts = fleet(), scheduler = {}, config: extra = {}, reject = false, routing = {} } = {}) {
  const config = { proxy: { port: 3456 }, switchThreshold: 0.9, accounts: structuredClone(accounts.filter(a => !a.remote)),
    scheduler: { routingMode: 'balance', ...scheduler }, routing: structuredClone(routing), ...extra };
  const am = new AccountManager(accounts, 0.9, structuredClone(config.scheduler));
  const saved = [];
  const tui = new TUI({ accountManager: am, config, saveConfig: async (proposed, accountChange, settings) => {
    saved.push(structuredClone({ proposed, accountChange, settings }));
    if (reject) throw new Error('fixture disk full');
  } });
  tui._addLog = () => {};
  const key = name => tui._key(name);
  const raw = s => tui._onData(s);
  /** The frame as plain lines at a size. */
  const frame = ({ W = 80, H = 24 } = {}) => {
    let rendered = '';
    const size = { columns: process.stdout.columns, rows: process.stdout.rows };
    process.stdout.columns = W; process.stdout.rows = H;
    tui._writeScreen = lines => { rendered = strip(Array.isArray(lines) ? lines.join('\n') : lines); };
    try { tui._render(); } finally { Object.assign(process.stdout, size); }
    return rendered;
  };
  key('m');
  return { am, config, tui, saved, key, raw, frame, settings: () => saved.map(s => s.settings) };
}

const balance = () => cellsFor({ routingMode: 'balance' });
const withCell = (cells, from, to, value) => ({ ...cells, [from]: { ...cells[from], [to]: value } });

/** Enter on the cursor's cell, move the choice to `value`, Enter, y. */
async function choose(t, value, { confirm = true } = {}) {
  const { key } = t;
  key('enter');
  const want = ['never', 'when-out', 'anytime'].indexOf(value);
  for (let at = t.tui._panel.pick; at < want; at++) key('down');
  for (let at = t.tui._panel.pick; at > want; at--) key('up');
  key('enter');
  if (confirm) { key('y'); await settle(); }
}

// ── the screen itself ─────────────────────────────────────────────────────────────────

test('m opens a dedicated routing screen: the editable table, no account list, every control named', () => {
  const { frame, tui } = terminal();
  assert.equal(tui.mode, 'routingPanel');
  const screen = frame();
  assert.match(screen, /Where a chat may move/);
  assert.match(screen, /Claude +GLM +Kimi +ChatGPT/);
  assert.match(screen, /Mode {2}Balance all/);
  for (const k of ['t Pause point', 'u Account cap', 'd back of queue', 'c back of queue from', 's Account order', 'p Pin',
    'b Wait for busy account', 'w Count the week', 'e Per-person routing', 'Esc Back']) {
    assert.ok(screen.includes(k), `the screen names "${k}":\n${screen}`);
  }
  assert.doesNotMatch(screen, /\bAnthropic\b|\bSes\b/, 'the account list is not repeated here');
  assert.match(screen, /\[Anytime\]/, 'the cursor is on Claude → GLM, the cell that mattered on 2026-12-14');
});

test('the screen fits 80x24 whole: 24 rows, nothing cut, the controls last', () => {
  const { frame } = terminal();
  const lines = frame().split('\n');
  assert.equal(lines.length, 24, `${lines.length} rows`);
  for (const l of lines) assert.ok(l.length <= 80, `too wide (${l.length}): ${l}`);
  assert.match(lines[23], /Enter change.*Esc Back/, lines[23]);
  assert.ok(lines.some(l => /e Per-person routing/.test(l)), 'the last control row is on screen');
  // Explanations are whole at 80 columns, never cut in a word.
  assert.ok(lines.some(l => l.trim() === PANEL_LEGEND), 'the full legend is on screen');
  assert.ok(lines.some(l => l.trim() === PANEL_HINT), 'the full hint is on screen');
  assert.ok(` ${PANEL_LEGEND}`.length <= 80 && ` ${PANEL_HINT}`.length <= 80);
  // Only the panel's own lines: the dashboard header above the Mode line is not this screen's.
  const own = lines.slice(lines.findIndex(l => /^ Mode /.test(l)));
  assert.ok(own.every(l => !l.endsWith('…')), `no panel line ends in a cut:\n${own.filter(l => l.endsWith('…')).join('\n')}`);
});

// ── cache misses, the last line of the main view ──────────────────────────────────────

/** 25 answered turns, so the 15-minute figures count as real traffic. */
const serve = (am, name, usage) => {
  const account = am.accounts.find(a => a.name === name);
  for (let i = 0; i < 25; i++) {
    account.inFlight++;
    am.releaseAccount({ account, weight: 1, startedAt: Date.now() - 100, requestInfo: {} }, { success: true, status: 200, usage });
  }
};

test('cache misses: the last line of the main view, naming only the providers with data; absent without any', () => {
  const t = terminal();
  const at = (H) => t.frame({ H }).split('\n');
  assert.ok(!at(40).some(l => /Cache misses/.test(l)), 'no traffic, no line');
  serve(t.am, 'a1', { in: 1000, cr: 90_000, cc: 0, out: 10 });
  serve(t.am, 'c1', { in: 2000, cr: 8000, cc: 0, out: 1 });
  const lines = at(40);
  const last = lines.slice(0, 38).findLastIndex(l => l.trim() !== '');
  assert.equal(lines[last], ' Cache misses [15m]  Claude 25k tok · Codex 50k tok');
  assert.equal(lines[last - 1].trim(), PANEL_HINT, 'after the hints');
  serve(t.am, 'g1', { in: 1000, cr: 9000, cc: 0, out: 1 });
  assert.ok(at(40).includes(' Cache misses [15m]  Claude 25k tok · GLM 25k tok · Codex 50k tok'));
  t.key('t');
  assert.ok(!at(40).some(l => /Cache misses/.test(l)), 'the main view only');
});

test('cache misses: the first line a short terminal drops', () => {
  const t = terminal();
  serve(t.am, 'a1', { in: 1000, cr: 90_000, cc: 0, out: 10 });
  const seen = [];
  for (let H = 40; H >= 22; H--) {
    const screen = t.frame({ H });
    seen.push({ H, misses: screen.includes('Cache misses'), hint: screen.includes(PANEL_HINT) });
  }
  assert.ok(seen.some(s => s.misses) && seen.some(s => !s.misses), 'both sides of the edge are covered');
  const dropped = seen.find(s => !s.misses);
  assert.equal(dropped.hint, true, `at ${dropped.H} rows the cache line is gone and the hints are still there`);
  assert.ok(seen.every(s => !s.misses || s.hint), 'never shown in place of a hint');
});

test('at 80x24 with cache data, a pin, a link and a notice, every control and the footer are still there', () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', providers: { zai: { ...PEAK, claudeFallback: 'never' } } }, accounts: [oauth('a1'), glm('g1')],
    routing: { mode: 'preferred', preferredAccount: 'a1' } });
  const shown = () => t.frame().split('\n').filter(l => l.trim() !== '');
  const plain = shown();
  serve(t.am, 'a1', { in: 1000, cr: 90_000, cc: 0, out: 10 });
  assert.deepEqual(shown().filter(l => !/Cache misses/.test(l)), plain, 'the cache line takes a free row and moves nothing out');
  t.am.setRoutingMode('preferred', 'a1');
  t.am.poolLinks = [{ name: 'team', url: 'http://127.0.0.1:9', status: new AccountManager([oauth('c1')], 0.9).getStatus(), lastOkAt: Date.now(), lastError: null }];
  Object.assign(t.am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
  t.am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  const screen = t.frame();
  const lines = screen.split('\n');
  assert.equal(lines.length, 24);
  assert.match(lines[23], /Enter change.*Esc Back/, lines[23]);
  for (const part of [/^ Pinned to a1 /m, /Unused Claude → GLM Never/, /^ Mode /m, /^ {3}ChatGPT /m, /^ t Pause point/m, /^ u Account cap/m, /^ \[\] Peak/m,
    /^ s Account order/m, /^ p Pin/m, /^ b Wait for busy account .* w Count the week/m, /^ e Per-person routing/m]) assert.match(screen, part, screen);
  assert.doesNotMatch(screen, /Cache misses/);
});

test('at 80x24 every control and the first notice stay, whatever else the screen has to say', () => {
  const STAYS = [/^ Mode /m, /^ {3}Claude /m, /^ {3}ChatGPT /m, /^ t Pause point/m, /^ u Account cap/m, /^ \[\] Peak/m, /^ s Account order/m,
    /^ p Pin/m, /^ b Wait for busy account .* w Count the week/m, /^ e Per-person routing/m];
  const NAMES = ['pin', 'parked', 'peak', 'link', 'down', 'caps', 'misses', 'update', 'throttle', 'error'];
  for (let mix = 0; mix < 2 ** NAMES.length; mix++) {
    const on = Object.fromEntries(NAMES.map((n, i) => [n, Boolean(mix & (1 << i))]));
    const t = terminal({ scheduler: { routingMode: 'sticky', crossProviderFallbackPolicy: 'never', providers: { zai: { ...(on.peak ? PEAK : {}), claudeFallback: 'never' } } },
      accounts: [oauth('a1', on.caps ? { capUtilization: 0.75 } : {}), glm('g1'), kimi('k1')], routing: on.pin ? { mode: 'preferred', preferredAccount: 'a1' } : {} });
    if (on.pin) t.am.setRoutingMode('preferred', 'a1');
    const status = new AccountManager([oauth('c1')], 0.95).getStatus();
    t.am.poolLinks = [];
    if (on.link) t.am.poolLinks.push({ name: 'team', url: 'http://127.0.0.1:9', status, lastOkAt: Date.now(), lastError: null });
    if (on.down) t.am.poolLinks.push({ name: 'down', url: 'http://127.0.0.1:8', status: null, lastOkAt: null, lastError: 'refused' });
    if (on.misses) serve(t.am, 'a1', { in: 1000, cr: 90_000, cc: 0, out: 10 });
    if (on.update) t.am.versionInfo = { current: '1.0.0', latest: '1.0.1', hasUpdate: true };
    if (on.throttle) t.am.upstreamThrottle.until = Date.now() + 60_000;
    if (on.error) t.tui._panel.notice = 'Not saved: fixture disk full';
    for (const a of t.am.accounts.slice(1)) Object.assign(a.quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
    if (on.parked) t.am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
    const screen = t.frame();
    const why = `${NAMES.filter(n => on[n]).join(' ')}\n${screen}`;
    const lines = screen.split('\n');
    assert.equal(lines.length, 24, why);
    assert.match(lines[23], /Enter change.*Esc Back/, why);
    for (const c of STAYS) assert.match(screen, c, why);
    if (on.pin) assert.match(screen, /^ Pinned to a1 /m, why);
    if (on.error) assert.match(screen, /^ Not saved: fixture disk full$/m, why);
    if (on.parked) assert.match(screen, /^ Unused Claude → GLM Never/m, why);
    // The scope sentence is whole or absent, never a part of it.
    const flat = screen.replace(/\s+/g, ' ');
    assert.equal(flat.includes(APPLIES_TO.slice(0, 30)), flat.includes(APPLIES_TO), why);
  }
});

test('a row the routing screen takes from the header is back on the normal screen, and is taken only when needed', () => {
  const t = terminal();
  t.am.versionInfo = { current: '1.0.0', latest: '1.0.1', hasUpdate: true };
  assert.match(t.frame({ H: 40 }), /Update available: v1\.0\.0/, 'room for everything');
  t.key('esc');
  assert.equal(t.tui.mode, 'normal');
  assert.match(t.frame(), /Update available: v1\.0\.0/);
});

test('each linked cloud names the pause point its accounts are held to; a long name never shortens the number', () => {
  const link = (name, status) => ({ name, url: 'http://127.0.0.1:9', status, lastOkAt: Date.now(), lastError: null });
  const t = terminal();
  const line = (name, status) => {
    t.am.poolLinks = [link(name, status)];
    return t.frame({ H: 40 }).split('\n').find(l => l.startsWith('   cloud '));
  };
  const fresh = { scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } };
  for (const at of [0.95, 1]) {
    const status = new AccountManager([oauth('c9')], at, fresh.scheduler).getStatus();
    for (const name of ['team', 'thirteen-char', 'honestwriter-1', 'x'.repeat(20), 'y'.repeat(40)]) {
      const shown = line(name, status);
      assert.ok(shown.length <= 80, shown);
      assert.match(shown, new RegExp(`: pause point ${at * 100}% · One account per session( · default table)?$`), shown);
    }
  }
  assert.match(line('team', new AccountManager([oauth('c9')], 0.95, fresh.scheduler).getStatus()), / · default table$/, 'said when it fits');
  assert.equal(line('old', { accounts: [], switchThreshold: 0.95 }), '   cloud old: pause point 95% · mode not reported', 'an older cloud: the figure the router uses');
  assert.equal(line('older', { accounts: [] }), '   cloud older: settings not reported', 'none reported, none claimed');
});

test('larger terminals get the same screen plus the hint lines', () => {
  const { frame } = terminal();
  const tall = frame({ W: 120, H: 40 }).split('\n');
  assert.equal(tall.length, 40);
  assert.ok(tall.some(l => l.trim() === PANEL_LEGEND) && tall.some(l => l.trim() === PANEL_HINT), 'the hints fit');
  assert.ok(tall.some(l => /Where a chat may move/.test(l)));
});

test('a real 80x24 frame is written to disk, sanitised, for inspection', t => {
  const dir = process.env.MAXPOOL_FRAME_LOG_DIR;
  if (!dir) { t.skip('set MAXPOOL_FRAME_LOG_DIR to keep the frame'); return; }
  const { frame } = terminal({ scheduler: { providers: { zai: PEAK, kimi: PEAK } } });
  const screen = frame();
  mkdirSync(dir, { recursive: true });
  // Synthetic accounts only (a1, a2, g1, k1, c1): nothing from a real config or pool.
  writeFileSync(`${dir}/routing-panel-80x24.txt`, screen + '\n');
  assert.equal(screen.split('\n').length, 24);
});

// ── arrows and the diagonal ───────────────────────────────────────────────────────────

test('right walks all twelve cells once and never stops on a diagonal', () => {
  const { key, tui } = terminal();
  const seen = [];
  for (let i = 0; i < 12; i++) { seen.push(`${tui._panel.cell.from}>${tui._panel.cell.to}`); key('right'); }
  assert.equal(new Set(seen).size, 12, seen.join(' '));
  assert.ok(seen.every(c => { const [f, t] = c.split('>'); return f !== t; }), seen.join(' '));
  assert.deepEqual(seen.slice(0, 4), ['claude>zai', 'claude>kimi', 'claude>codex', 'zai>claude'], 'the Claude diagonal is skipped');
  assert.deepEqual(tui._panel.cell, { from: 'claude', to: 'zai' }, 'wraps to the start');
  const back = terminal();
  back.key('left');
  assert.deepEqual(back.tui._panel.cell, { from: 'codex', to: 'kimi' }, 'left from the first cell wraps to the last');
});

test('down and up keep the column, and step off a diagonal they would land on', () => {
  const { key, tui } = terminal();
  key('down');
  assert.deepEqual(tui._panel.cell, { from: 'zai', to: 'kimi' }, 'the GLM column on the GLM row is the diagonal: the next column');
  key('up');
  assert.deepEqual(tui._panel.cell, { from: 'claude', to: 'kimi' }, 'coming back keeps the column it was shown on');
  key('right'); key('right'); key('right');      // GLM → Claude
  key('down'); key('down');
  assert.deepEqual(tui._panel.cell, { from: 'codex', to: 'claude' }, 'GLM column, ChatGPT row');
  key('down');
  assert.deepEqual(tui._panel.cell, { from: 'claude', to: 'zai' }, 'wraps to the top');
  key('up');
  assert.deepEqual(tui._panel.cell, { from: 'codex', to: 'zai' });
});

test('arrow keys arrive raw as application and cursor sequences alike', () => {
  const { raw, tui } = terminal();
  raw('\x1b[C'); assert.equal(tui._panel.cell.to, 'kimi');
  raw('\x1bOC'); assert.equal(tui._panel.cell.to, 'codex');
  raw('\x1b[B'); assert.equal(tui._panel.cell.from, 'zai');
  raw('\x1bOB'); assert.equal(tui._panel.cell.from, 'kimi');
  raw('\x1b[D'); assert.deepEqual(tui._panel.cell, { from: 'kimi', to: 'zai' });
  raw('\x1bOD'); assert.deepEqual(tui._panel.cell, { from: 'kimi', to: 'claude' });
  raw('\x1bOA'); assert.equal(tui._panel.cell.from, 'zai');
  raw('\x1b[A'); assert.equal(tui._panel.cell.from, 'claude');
});

test('g, k and o select the cells they used to cycle; nothing is written', async () => {
  const { key, tui, saved } = terminal();
  key('g'); assert.deepEqual(tui._panel.cell, { from: 'claude', to: 'zai' });
  key('k'); assert.deepEqual(tui._panel.cell, { from: 'claude', to: 'kimi' });
  key('o'); assert.equal(tui._panel.cell.from, 'codex');
  await settle();
  assert.deepEqual(saved, []);
});

// ── editing a cell ────────────────────────────────────────────────────────────────────

test('Enter, up/down, Enter, y: one cell is written through editTable and takes effect in the router', async () => {
  const { key, frame, saved, am, settings } = terminal();
  key('enter');
  const choice = frame();
  assert.match(choice, /Claude → GLM/, 'the choice names the pair');
  for (const label of ['Never', 'When out', 'Anytime']) assert.ok(choice.includes(label), label);
  assert.match(choice, /Anytime {2}\(in force\)/, 'the value in force is marked');
  key('up'); key('up'); key('enter');            // When out, Never
  assert.deepEqual(saved, [], 'choosing does not save');
  key('y');
  await settle();
  assert.deepEqual(settings(), [{ scheduler: { moveTable: { version: 1, from: 'balance', cells: withCell(balance(), 'claude', 'zai', 'never') } } }]);
  assert.deepEqual(am.scheduler.moveTable, saved[0].settings.scheduler.moveTable, 'the running router holds the table');
  assert.match(frame(), /Mode {2}custom \(started from Balance all\)/);
});

test('Esc in the choice, and n at the confirmation, leave everything as it was', async () => {
  const { key, tui, saved, am, config } = terminal();
  const before = structuredClone({ config, scheduler: am.scheduler });
  key('enter'); key('esc');
  assert.equal(tui._panel.view, 'main');
  key('enter'); key('up'); key('enter');
  assert.equal(tui.mode, 'confirm');
  assert.equal(tui.confirmReturnMode, 'routingPanel', 'the confirmation returns to the routing screen');
  key('n');
  assert.equal(tui.mode, 'routingPanel');
  key('enter'); key('up'); key('enter'); key('esc');
  assert.equal(tui.mode, 'routingPanel');
  await settle();
  assert.deepEqual(saved, []);
  assert.deepEqual({ config, scheduler: am.scheduler }, before);
});

test('picking the value already in force writes nothing', async () => {
  const { key, saved } = terminal();
  key('enter'); key('enter');
  await settle();
  assert.deepEqual(saved, []);
});

test('a second edit changes only its own cell and keeps the table the first edit started', async () => {
  const t = terminal();
  t.key('k');
  await choose(t, 'never');                      // Claude → Kimi
  t.key('o');
  await choose(t, 'never');                      // ChatGPT → Claude
  const [first, second] = t.settings().map(s => s.scheduler.moveTable);
  assert.equal(second.from, 'balance', 'the table remembers where it started');
  assert.equal(second.cells.claude.kimi, 'never', 'the first edit survives');
  assert.equal(second.cells.codex.claude, 'never');
  const expected = withCell(withCell(balance(), 'claude', 'kimi', 'never'), 'codex', 'claude', 'never');
  assert.deepEqual(second.cells, expected);
  void first;
  assert.deepEqual(t.am.scheduler.moveTable.cells, expected);
});

test('a rejected save is said on the routing screen and changes nothing', async () => {
  const { key, frame, saved, am, config } = terminal({ reject: true });
  const before = structuredClone({ config, scheduler: am.scheduler });
  key('enter'); key('up'); key('up'); key('enter'); key('y');
  await settle();
  assert.equal(saved.length, 1, 'the rejection was exercised');
  assert.match(frame(), /Could not save: fixture disk full/);
  assert.equal(am.scheduler.moveTable, undefined);
  assert.deepEqual({ config, scheduler: am.scheduler }, before);
});

test('a key pressed while a save is running is refused out loud, and one save is made', async () => {
  const t = terminal();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sink = t.tui.saveConfig;
  let slow = true;
  t.tui.saveConfig = async (...args) => { if (slow) { slow = false; await gate; } return sink(...args); };
  t.key('enter'); t.key('up'); t.key('up'); t.key('enter'); t.key('y');
  await tick();
  assert.equal(t.tui._panel.saveBusy, true);
  t.key('t');
  assert.equal(t.tui._panel.view, 'main', 'a key during the save opens nothing');
  assert.match(t.frame(), /A save is still running/);
  release();
  await settle();
  assert.equal(t.saved.length, 1);
  assert.equal(t.tui._panel.saveBusy, false);
});

// ── presets and restore ───────────────────────────────────────────────────────────────

test('m lists the five presets with the one in force marked; a preset on a fresh pool saves at once', async () => {
  const { key, frame, settings, am } = terminal();
  key('m');
  const list = frame();
  assert.match(list, /Balance all {2}\(in force\)/);
  for (const label of ['Prefer Claude', 'Prefer GLM', 'Prefer Kimi', 'One account per session']) assert.ok(list.includes(label), label);
  key('down'); key('enter');
  await settle();
  assert.deepEqual(settings(), [{ scheduler: { routingMode: 'prefer-claude' }, clearMoveTable: true }]);
  assert.equal(am.scheduler.moveTable, undefined);
  assert.match(frame(), /Mode {2}Prefer Claude/);
});

test('a preset over an edited table asks first, and says the edited cells go', async () => {
  const t = terminal();
  await choose(t, 'never');
  t.key('m');
  assert.match(t.frame(), /replaces your edited cells/);
  t.key('down'); t.key('enter');
  assert.equal(t.settings().length, 1, 'the preset waits for y');
  assert.equal(t.tui.mode, 'confirm');
  assert.equal(t.tui.confirmReturnMode, 'routingPanel');
  t.key('y');
  await settle();
  assert.deepEqual(t.settings()[1], { scheduler: { routingMode: 'prefer-claude' }, clearMoveTable: true });
  assert.equal(t.am.scheduler.moveTable, undefined);
  assert.equal(t.am.scheduler.routingMode, 'prefer-claude');
  assert.equal(t.tui.mode, 'routingPanel');
});

test('r restores the original settings: clearMoveTable alone, and the old keys are unchanged', async () => {
  const { key, settings, am, config } = terminal({ scheduler: { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' }, kimi: { claudeFallback: 'always' } } } });
  const oldKeys = structuredClone(config.scheduler.providers);
  key('k'); key('enter'); key('up'); key('enter'); key('y');     // Claude → Kimi: Always → When out
  await settle();
  assert.ok(am.scheduler.moveTable, 'edited');
  key('r');
  assert.equal(tui0(), 1);
  assert.equal(am.scheduler.moveTable?.cells.claude.kimi, 'when-out', 'r asks before it restores');
  key('y');
  await settle();
  assert.deepEqual(settings()[1], { clearMoveTable: true });
  assert.equal(am.scheduler.moveTable, undefined);
  assert.deepEqual(config.scheduler.providers, oldKeys, 'g and k are exactly as they were');
  assert.equal(config.scheduler.routingMode, 'sticky');
  function tui0() { return settings().length; }
});

test('r with nothing edited says so and writes nothing', async () => {
  const { key, frame, saved } = terminal();
  key('r');
  await settle();
  assert.match(frame(), /Nothing edited/);
  assert.deepEqual(saved, []);
});

// ── pause point ───────────────────────────────────────────────────────────────────────

test('t edits the pause point: 1-100 typed, 100 accepted, with lag, running replies and the ceiling explained', async () => {
  const { key, frame, settings, am } = terminal();
  key('t');
  assert.match(frame(), /Claude and ChatGPT default {2}90%/);
  key('enter');
  const edit = frame().replace(/\s+/g, ' ');   // explanations wrap: match across line breaks
  assert.match(edit, /Type 1-100/);
  assert.match(edit, /Readings can lag/);
  assert.match(edit, /running reply/);
  assert.match(edit, /not cut by it/);
  assert.match(edit, /ceiling rises/);
  key('1'); key('0'); key('0');
  assert.match(frame(), /Type 1-100: 100%/);
  key('enter');
  await settle();
  assert.deepEqual(settings(), [{ top: { switchThreshold: 1 } }]);
  assert.equal(am.switchThreshold, 1);
  assert.match(frame(), /Pause point {2}Claude and ChatGPT 100% · local/);
});

test('t: out-of-range input is refused with a reason; an empty edit writes nothing', async () => {
  const { key, frame, saved, am } = terminal();
  key('t'); key('enter');
  key('1'); key('0'); key('1'); key('enter');
  assert.match(frame(), /Pause point must be 1-100%/);
  key('bs'); key('esc');
  assert.equal(am.switchThreshold, 0.9);
  key('enter'); key('enter');                 // empty on the default
  await settle();
  assert.deepEqual(saved, []);
});

test('t: an account\'s own pause point is saved through the account change as a fraction; blank removes it', async () => {
  const t = terminal({ accounts: [oauth('a1'), oauth('a2')] });
  const a2 = t.am.accounts[1];
  t.key('t'); t.key('down'); t.key('down'); t.key('enter');   // default, a1, a2
  t.key('9'); t.key('5'); t.key('enter');
  await settle();
  const change = t.saved[0].accountChange;
  assert.equal(change.collection, 'accounts');
  assert.deepEqual(change.fields, ['sessionThreshold']);
  assert.equal(change.after.sessionThreshold, 0.95);
  assert.equal(sessionThresholdOf(change.after), 0.95);
  assert.equal(a2.sessionThreshold, 0.95);
  assert.equal(t.config.accounts[1].sessionThreshold, 0.95);
  t.key('t'); t.key('down'); t.key('down'); t.key('enter'); t.key('enter');
  await settle();
  const again = t.saved[1].accountChange;
  assert.equal('sessionThreshold' in again.after, false, 'omitted resets it');
  assert.equal(sessionThresholdOf(again.after), null);
  assert.equal(a2.sessionThreshold ?? null, null);
});

test('t: a rejected account save leaves the entry and the account as they were', async () => {
  const t = terminal({ accounts: [oauth('a1'), oauth('a2')], reject: true });
  t.key('t'); t.key('down'); t.key('down'); t.key('enter');
  for (const d of '95') t.key(d);
  t.key('enter');
  await settle();
  assert.equal(t.saved.length, 1);
  assert.equal('sessionThreshold' in t.config.accounts[1], false, 'rolled back');
  // Unset and null both mean "the pool default"; the manager reads `?? null`.
  assert.equal(t.am.accounts[1].sessionThreshold ?? null, null);
  assert.match(t.frame(), /Could not save: fixture disk full/);
});

test('t: a cloud account is not offered its own pause point; a GLM row reads 100%', () => {
  const { key, frame, am } = terminal({ accounts: [oauth('a1'), glm('g1'), oauth('cloud-row')] });
  am.accounts[2].remote = { ...CLOUD.remote };
  key('t');
  const screen = frame();
  assert.match(screen, /^ › Claude and ChatGPT default {2}90%/m);
  assert.match(screen, /^ {3}g1 {2}100%/m, 'GLM pauses at 100% unless the account says otherwise');
  assert.doesNotMatch(screen, /cloud-row/, 'a cloud limit is set on the cloud');
});

// ── caps and peak controls ────────────────────────────────────────────────────────────

test('u caps this Mac\'s accounts through the existing cap path; a cloud row is not offered', async () => {
  const { key, frame, saved, am } = terminal({ accounts: [oauth('a1'), glm('g1'), oauth('cloud-row')] });
  am.accounts[2].remote = { ...CLOUD.remote };
  key('u');
  const screen = frame();
  assert.match(screen, /Usage cap {2}this Mac's accounts only/);
  assert.ok(screen.includes('g1'), 'GLM accounts can be capped, as before');
  assert.doesNotMatch(screen, /cloud-row/);
  key('enter');
  for (const d of 'f75') key(d);
  key('enter');
  await settle();
  const change = saved[0].accountChange;
  assert.deepEqual(change.fields, ['capUtilization', 'capMode']);
  assert.equal(change.after.capUtilization, 0.75);
  assert.equal(change.after.capMode, 'fixed');
  assert.equal(am.accounts[0].capUtilization, 0.75);
  assert.match(frame(), /Caps set: a1 75%/);
});

for (const family of ['claude', 'zai', 'kimi', 'codex']) {
  test(`[ and ] reach ${LABEL[family]}; d and c save that provider's peak settings`, async () => {
    const { key, frame, settings, am } = terminal({ scheduler: { providers: { [family]: { ...PEAK, peakCap: 1, peakDepreference: true } } } });
    for (const f of ['zai', 'kimi', 'codex', 'claude']) { if (f === family) break; key(']'); }
    assert.match(frame().replace(/\x1b\[[0-9;]*m/g, ''), new RegExp(`\\[\\] Peak {2}${LABEL[family]} {2}d back of queue {2}c back of queue from off · local`));   // off (1) is not the shipped 50%, so the value is this pool's own
    key('d');
    await settle();
    assert.deepEqual(settings(), [{ providers: { [family]: { peakDepreference: false } } }]);
    assert.equal(am._peakSettingsFor(family).depreference, false);
    key('c');
    await settle();
    assert.deepEqual(settings()[1], { providers: { [family]: { peakCap: 0.75 } } });
    assert.equal(am._peakSettingsFor(family).cap, 0.75);
  });
}

// ── the account order and its two switches ────────────────────────────────────────────

test('s opens the account order: Enter changes the place, moves a provider up, flips a switch; each saves only its own key', async () => {
  const { key, frame, settings, am } = terminal({ scheduler: { routingMode: 'sticky' } });
  assert.match(frame(), /s Account order {2}local first · Claude, ChatGPT, GLM, Kimi · default/);
  key('s');
  const screen = frame();
  assert.match(screen, /› Local accounts, then cloud/);
  assert.match(screen, /1 {2}Claude\n.*2 {2}ChatGPT\n.*3 {2}GLM\n.*4 {2}Kimi/);
  assert.match(screen, /off Keep a chat on its account first/);
  assert.match(screen, /off Wait for a busy cloud account: any chat already on it, any size/);
  assert.doesNotMatch(screen, /…/, 'nothing is cut');
  assert.match(screen.split('\n').at(-1), /Enter change {2}Esc Back/);
  key('enter'); await settle();
  const shipped = ['claude', 'codex', 'zai', 'kimi'];
  assert.deepEqual(settings(), [{ scheduler: { accountOrder: { version: 1, first: 'cloud', providers: shipped } } }]);
  assert.match(frame(), /› Cloud accounts, then local/);
  key('down'); key('enter'); await settle();
  assert.equal(settings().length, 1, 'the first provider cannot go higher');
  assert.match(frame(), /Claude is already first/);
  key('down'); key('down'); key('enter'); await settle();
  assert.deepEqual(settings()[1].scheduler.accountOrder.providers, ['claude', 'zai', 'codex', 'kimi']);
  assert.match(frame(), /› {3}2 {2}GLM/, 'the cursor follows the provider it moved');
  key('enter'); await settle();
  assert.deepEqual(am.scheduler.accountOrder, { version: 1, first: 'cloud', providers: ['zai', 'claude', 'codex', 'kimi'] }, 'the running router has it');
  for (let i = 0; i < 4; i++) key('down');
  assert.match(frame(), /Z Code has its own list:\n.*› {3}1 {2}GLM\n.*2 {2}ChatGPT\n.*3 {2}Kimi\n.*4 {2}Claude/);
  key('enter'); await settle();
  assert.match(frame(), /GLM is already first/);
  key('down'); key('enter'); await settle();
  assert.deepEqual(settings().at(-1), { scheduler: { accountOrder: { version: 1, first: 'cloud', providers: ['zai', 'claude', 'codex', 'kimi'], zcode: ['codex', 'zai', 'kimi', 'claude'] } } });
  assert.match(frame(), /› {3}1 {2}ChatGPT/, 'the cursor follows it');
  for (let i = 0; i < 4; i++) key('down');
  key('enter'); await settle();
  assert.deepEqual(settings().at(-1), { scheduler: { orderedChoice: true } });
  key('down'); key('down'); key('enter'); await settle();
  assert.deepEqual(settings().at(-1), { scheduler: { wideBusyWait: true } });
  key('esc');
  assert.match(frame(), /s Account order {2}cloud first · GLM, Claude, ChatGPT, Kimi \+2 switches · local/);
  key('s'); key('r'); await settle();
  assert.deepEqual(settings().at(-1), { scheduler: { accountOrder: { version: 1, first: 'local', providers: shipped } } }, 'r brings the default order back and leaves the switches');
});

test('a failed save leaves the order, the cursor and the router as they were, and says so', async () => {
  const { key, frame, am } = terminal({ reject: true });
  key('s'); key('down'); key('down'); key('enter'); await settle();
  assert.equal(am.scheduler.accountOrder, undefined);
  assert.match(frame(), /Could not save: fixture disk full/);
  assert.match(frame(), /› {3}2 {2}ChatGPT/);
});

test('the order row fits 80 columns with every place and both switches on; a mode that changes the order says so', () => {
  for (const first of ['local', 'cloud', 'any']) {
    const t = terminal({ scheduler: { orderedChoice: true, wideBusyWait: true, accountOrder: { version: 1, first, providers: ['zai', 'claude', 'codex', 'kimi'] } } });
    const row = t.frame().split('\n').find(l => l.includes('s Account order'));
    assert.ok(row.length <= 80 && row.trimEnd().endsWith('local') && !row.includes('…'), row);
    t.key('s');
    assert.match(t.frame(), /Balance all: only the first line applies\. Z Code keeps its own list\./);
  }
});

// ── the pin ───────────────────────────────────────────────────────────────────────────

test('p asks for an account, then a required duration; the pin ends then and the banner is on every screen', async () => {
  const { key, frame, saved, am, config } = terminal();
  const now = Date.now();
  key('p');
  assert.match(frame(), /Pin one Claude account/);
  key('down'); key('enter');
  const durations = frame();
  assert.match(durations, /How long should the pin on a2 last\? {2}a choice is required/);
  for (const d of ['1 hour', '4 hours', 'until tomorrow', 'the rest of the day']) assert.ok(durations.includes(d), d);
  assert.deepEqual(saved, [], 'nothing is saved until a duration is chosen');
  key('down'); key('enter');
  await settle();
  assert.equal(saved.length, 1);
  const end = saved[0].proposed.routing.pinExpiresAt;
  assert.ok(end >= now + 4 * HOUR && end <= Date.now() + 4 * HOUR, `about four hours ahead: ${end - now}`);
  assert.equal(config.routing.pinExpiresAt, end);
  assert.equal(config.routing.preferredAccount, 'a2');
  assert.equal(am.preferredAccountName, 'a2');
  assert.equal(am.pinExpiresAt, end);
  assert.match(frame(), /Pinned to a2 · ends \d\d:\d\d · [34]h\d\dm left · a Unpin/);
  key('esc');
  assert.equal(am.routingMode, 'preferred', 'leaving the screen keeps the pin');
  assert.match(frame(), /Pinned to a2 · ends \d\d:\d\d/, 'the banner is on the normal screen too');
});

test('"until tomorrow" ends at the next 04:00 local; "the rest of the day" at the next midnight', async () => {
  const t = terminal();
  t.key('p'); t.key('enter'); t.key('down'); t.key('down'); t.key('enter');
  await settle();
  const end = new Date(t.saved[0].proposed.routing.pinExpiresAt);
  assert.equal(end.getHours(), 4); assert.equal(end.getMinutes(), 0);
  const u = terminal();
  u.key('p'); u.key('enter'); u.key('down'); u.key('down'); u.key('down'); u.key('enter');
  await settle();
  const midnight = new Date(u.saved[0].proposed.routing.pinExpiresAt);
  assert.equal(midnight.getHours(), 0); assert.equal(midnight.getMinutes(), 0);
});

test('the pin ends once: expirePin, routing back to automatic, "Pin ended" shown until the next key', async () => {
  const t = terminal();
  t.key('p'); t.key('enter'); t.key('enter');
  await settle();
  const end = t.saved[0].proposed.routing.pinExpiresAt;
  assert.equal(t.am.expirePin(end - 1), false, 'not yet');
  assert.equal(t.am.expirePin(end + 1), true);
  assert.equal(t.am.expirePin(end + 1), false, 'once only');
  assert.equal(t.am.routingMode, 'automatic');
  const first = t.frame();
  assert.match(first, /Pin ended · routing is automatic again/);
  assert.doesNotMatch(first, /Pinned to a1/);
  t.key('right');
  assert.doesNotMatch(t.frame(), /Pin ended/);
  assert.equal(t.config.routing.mode, 'automatic', 'the file follows');
  assert.equal('pinExpiresAt' in t.config.routing, false);
});

test('a unpins after a confirmation that returns to the routing screen', async () => {
  const t = terminal({ routing: { mode: 'preferred', preferredAccount: 'a2' } });
  t.am.setRoutingMode('preferred', 'a2');
  assert.match(t.frame(), /Pinned to a2/);
  t.key('a');
  assert.equal(t.tui.mode, 'confirm');
  assert.equal(t.tui.confirmReturnMode, 'routingPanel');
  t.key('y');
  await settle();
  assert.equal(t.tui.mode, 'routingPanel');
  assert.equal(t.am.routingMode, 'automatic');
  assert.deepEqual(t.saved[0].proposed.routing, { mode: 'automatic', preferredAccount: null });
  assert.match(t.frame(), /p Pin {2}no account pinned/);
});

test('a with nothing pinned says so; p with no local Claude account says so', () => {
  const a = terminal();
  a.key('a');
  assert.match(a.frame(), /No account is pinned/);
  const p = terminal({ accounts: [glm('g1')] });
  p.key('p');
  assert.match(p.frame(), /No enabled local Claude account to pin/);
});

// ── what stays as it was ──────────────────────────────────────────────────────────────

test('Esc leaves the routing screen; b and w save exactly their own setting from it', async () => {
  const { key, settings, am, tui } = terminal();
  key('b'); await settle();
  key('w'); await settle();
  assert.deepEqual(settings(), [{ scheduler: { stickyBusyBudgetMs: 120000 } }, { scheduler: { weeklyAwareScoring: false } }]);
  key('esc');
  assert.equal(tui.mode, 'normal');
  assert.equal(am.scheduler.stickyBusyBudgetMs, 120000);
});

test('the cloud\'s table is shown as cloud, one value, and no override is offered', () => {
  const team = new AccountManager([oauth('c1')], 0.95, { routingMode: 'prefer-claude',
    moveTable: { version: 1, from: 'prefer-claude', cells: withCell(cellsFor({ routingMode: 'prefer-claude' }), 'claude', 'zai', 'never') } }).getStatus();
  const { frame, am } = terminal();
  am.poolLinks = [{ name: 'team', url: 'http://127.0.0.1:9', status: team, lastOkAt: Date.now(), lastError: null }];
  const screen = frame();
  assert.match(screen, /cloud team: pause point 95% · custom table/);
  assert.doesNotMatch(screen, /override/i);
});

test('a capacity notice is on the routing screen while it is true', () => {
  const { am, frame } = terminal({ scheduler: { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } }, accounts: [oauth('a1'), glm('g1')] });
  Object.assign(am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
  am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  assert.match(frame(), /Unused Claude → GLM Never: 1 GLM idle, 1 waiting · g to change/);
});

test('the pin banner is also on the analytics page', () => {
  const t = terminal({ routing: { mode: 'preferred', preferredAccount: 'a2' } });
  t.am.setRoutingMode('preferred', 'a2', Date.now() + 2 * HOUR);
  t.key('esc');
  t.key('v');
  assert.equal(t.tui.mode, 'analytics');
  const lines = t.frame().split('\n');
  assert.equal(lines.length, 24);
  assert.match(lines[1], /Pinned to a2 · ends \d\d:\d\d/);
  assert.match(lines[23], /Esc Back/, 'the footer is kept');
});

test('a pin that ends is removed from the file by the normal save, without a keypress or a panel', async () => {
  const endsAt = Date.now() + 1000;
  const t = terminal({ routing: { mode: 'preferred', preferredAccount: 'a2', pinExpiresAt: endsAt } });
  t.am.setRoutingMode('preferred', 'a2', endsAt);
  t.key('esc');
  assert.equal(t.am.expirePin(Date.now() + 2000), true);
  t.tui._expirePinIfDue();          // what the one-second tick calls
  await settle();
  assert.equal(t.saved.length, 1);
  assert.deepEqual(t.saved[0].proposed.routing, { mode: 'automatic', preferredAccount: null });
  t.tui._expirePinIfDue();
  await settle();
  assert.equal(t.saved.length, 1, 'once only');
});

// ── review fixes ──────────────────────────────────────────────────────────────────────

test('new install: its default table is not an edit; r and a preset restore it, never Never-for-Claude→GLM', async () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } });
  assert.match(t.frame(), /Mode {2}One account per session · default table/, 'names what is in force');
  assert.doesNotMatch(t.frame(), /custom/, 'the default table is not an edit');
  t.key('r');
  assert.match(t.frame(), /Nothing edited: this is the default table/);
  await choose(t, 'never');
  assert.match(t.frame(), /Mode {2}custom/);
  t.key('r'); t.key('y');
  await settle();
  assert.deepEqual(t.settings().at(-1), { scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable() } }, 'restore saves the default table and its mode, no clear');
  assert.equal(t.am.scheduler.moveTable.cells.claude.zai, 'when-out');
  t.key('m'); t.key('down'); t.key('down'); t.key('enter');
  assert.equal(t.tui.mode, 'confirm', 'a preset that would replace the default table asks first');
  t.key('y');
  await settle();
  assert.equal(t.tui.mode, 'routingPanel');
  assert.equal(t.settings().at(-1).clearMoveTable, true);
});

test('a pin that ended does not clear a newer pin in the file', async () => {
  const t = terminal({ routing: { mode: 'preferred', preferredAccount: 'a1', pinExpiresAt: 5_000 } });
  t.am.lastPinEnded = { at: 9_000, account: 'a2', expiresAt: 8_000 };
  t.tui._expirePinIfDue();
  await settle();
  assert.deepEqual(t.saved, [], 'the file holds a different pin: untouched');
  assert.equal(t.config.routing.preferredAccount, 'a1');
  t.am.lastPinEnded = { at: 9_500, account: 'a1', expiresAt: 5_000 };
  t.tui._expirePinIfDue();
  await settle();
  assert.equal(t.saved.length, 1);
  assert.deepEqual(t.saved[0].proposed.routing, { mode: 'automatic', preferredAccount: null });
});

test('a pin with no end says "no end set"; outside routing the banner says how to unpin', async () => {
  const t = terminal({ routing: { mode: 'preferred', preferredAccount: 'a2' } });
  t.am.setRoutingMode('preferred', 'a2');
  assert.match(t.frame(), /Pinned to a2 · no end set · a Unpin/);
  assert.doesNotMatch(t.frame(), /pool restarts/);
  t.key('esc');
  const normal = t.frame();
  assert.match(normal, /Pinned to a2 · no end set · m then a to unpin/);
  assert.doesNotMatch(normal, /a Unpin/);
});

test('a failed per-person toggle and a rejected cap entry show on the routing screen', async () => {
  const t = terminal({ reject: true });
  t.key('e');
  await settle();
  assert.match(t.frame(), /Could not save: fixture disk full/);
  const c = terminal();
  c.key('u'); c.key('enter');
  for (const d of 'x') c.key(d);
  c.key('9'); c.key('9'); c.key('9'); c.key('9'); c.key('enter');
  await settle();
  assert.match(c.frame(), /Could not save: usage cap must be 1-99/);
});

test('long lists scroll at 80x24: a window around the cursor with how many are hidden', () => {
  const many = [oauth('a1'), ...Array.from({ length: 14 }, (_, i) => oauth(`acct-${String(i).padStart(2, '0')}`))];
  const t = terminal({ accounts: many });
  t.key('t');
  let screen = t.frame();
  assert.equal(screen.split('\n').length, 24);
  assert.match(screen, /↓ \d+ more/);
  assert.doesNotMatch(screen, /↑ \d+ more/);
  for (let i = 0; i < 12; i++) t.key('down');
  screen = t.frame();
  assert.match(screen, /↑ \d+ more/);
  assert.match(screen, /› acct-1\d/, 'the cursor row is on screen');
  assert.match(screen, /Esc Cancel/, 'the footer stays');
  t.key('esc');
  t.key('p');
  assert.match(t.frame(), /Pin one Claude account/);
});

test('drawing the weekly policy text never ends a cap lift (it peeks)', () => {
  const { am } = terminal();
  const calls = [];
  const orig = am._weeklyState.bind(am);
  am._weeklyState = (a, now, opts) => { calls.push(opts); return orig(a, now, opts); };
  __tuiTest.weeklyPolicyText(am, am.accounts[0]);
  assert.deepEqual(calls.map(o => o?.peek), [true]);
});

// ── council batch at ce90b0f ──────────────────────────────────────────────────────────

test('(1) isCustomTable is the one predicate: no table, a copy of the preset, and a new install\'s default are not edits', () => {
  assert.equal(isCustomTable({ routingMode: 'balance' }), false, 'no table');
  assert.equal(isCustomTable({ routingMode: 'balance', moveTable: { version: 1, from: 'balance', cells: presetMoveTable('balance') } }), false, 'equals the preset');
  assert.equal(isCustomTable({ routingMode: 'sticky', moveTable: newInstallMoveTable() }), true, 'without the marker it differs from sticky, so it is an edit');
  assert.equal(isCustomTable({ routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 }), false, 'the new install\'s default');
  assert.equal(isCustomTable({ routingMode: 'sticky', moveTableDefaults: 1 }), true, 'a new install with no saved table (a preset took it) is edited');
  assert.equal(isDefaultTable({ routingMode: 'sticky', moveTableDefaults: 1 }), false, 'the marker alone is not the default table');
  assert.equal(isDefaultTable({ routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 }), true);
  const edited = newInstallMoveTable(); edited.cells.claude.zai = 'never';
  assert.equal(isCustomTable({ routingMode: 'sticky', moveTable: edited, moveTableDefaults: 1 }), true, 'a changed default is an edit');
});

test('(1) describeRoutingSettings says custom only for an edited table; the panel, header and r agree', async () => {
  const fresh = terminal({ scheduler: { routingMode: 'balance', moveTable: { version: 1, from: 'balance', cells: presetMoveTable('balance') } } });
  assert.equal(fresh.am.routingSettings().mode.value, 'balance');
  assert.equal(fresh.tui._tableEdited(), false);
  assert.match(fresh.frame(), /Mode {2}Balance all/);
  assert.match(fresh.tui._routingLine(fresh.tui._routingModeDef('balance').label, ''), /Balance all/);
  fresh.key('r');
  assert.match(fresh.frame(), /Nothing edited/);
  const { AccountManager } = await import('../src/account-manager.js');
  const { describeRoutingSettings } = await import('../src/routing-settings.js');
  const dflt = new AccountManager([], 0.9, { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 });
  assert.equal(describeRoutingSettings(dflt, {}).mode.value, 'sticky', 'a new install reports its mode, not custom');
});

test('(2) new install: the Mode line names the mode and the default table; r has something to go back to', () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } });
  const screen = t.frame();
  assert.match(screen, /Mode {2}One account per session · default table/);
  assert.match(screen, /Claude {3}— {10}\[When out\] When out/, 'the default table has Claude → GLM and Kimi When out (the cursor on GLM)');
  assert.doesNotMatch(screen, /default table · default/, 'no stray source word after the default table');
});

test('(3) the notice reads the cells the panel draws, and a cloud\'s custom table bars a move whatever its mode', () => {
  const team = new AccountManager([oauth('c1')], 0.9, { routingMode: 'balance',
    moveTable: { version: 1, from: 'balance', cells: { ...presetMoveTable('balance'), claude: { zai: 'never', kimi: 'anytime', codex: 'anytime' } } } }).getStatus();
  const t = terminal({ scheduler: { routingMode: 'balance' }, accounts: [oauth('a1'), glm('g1')] });
  const link = { name: 'team', url: 'http://127.0.0.1:9', status: team, lastOkAt: Date.now(), lastError: null };
  t.am.poolLinks = [link];
  t.am.accounts[1].remote = { link, linkName: 'team', remoteName: 'g1' };
  Object.assign(t.am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
  t.am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  assert.deepEqual(t.tui._unusedCapacityNotices(), ['team cloud: Claude → GLM Never, 1 idle there · set on the cloud']);
  const local = terminal({ scheduler: { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } }, accounts: [oauth('a1'), glm('g1')] });
  Object.assign(local.am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
  local.am.queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  assert.deepEqual(local.tui._unusedCapacityNotices(), ['Claude → GLM Never: 1 GLM idle, 1 waiting · g to change']);
  assert.equal(local.tui._unusedCapacityNotices().includes('team'), false);
});

test('(4) one scope line under the table and one under the pause point; each cloud\'s mode or custom is named', () => {
  const t = terminal();
  const screen = t.frame();
  const plain = screen.split('\n').map(l => l.replace(/\x1b\[[0-9;]*m/g, ''));
  // The sentence wraps over a few lines: it starts once under the table, and its last words are all there.
  assert.equal(plain.filter(l => /For this Mac's accounts\. Cloud accounts follow the cloud's edited/.test(l)).length, 1,
    'under the table, once (the one under t is on the pause-point list):\n' + screen);
  // The sentence is wrapped over lines: joined with single spaces it reads whole, start to end.
  const sentence = plain.join(' ').replace(/\s+/g, ' ');
  assert.ok(sentence.includes("For this Mac's accounts. Cloud accounts follow the cloud's edited table, else this Mac's earlier Claude → GLM/Kimi keys (one-account mode; not on screen)."),
    'the sentence ends whole, never cut:\n' + screen);
  assert.equal(plain.filter((l, i) => i >= plain.findIndex(x => /For this Mac's accounts/.test(x)) && i <= plain.findIndex(x => /not on screen\)\.$/.test(x))).length, 2,
    'two lines: a longer sentence pushes the controls off an 80x24 screen');
  assert.ok(plain.every(l => !/\u001b/.test(l)), 'no escape code is nested inside another');
  // The whole sentence fits 80 columns: it wraps, it is never cut.
  for (const l of plain) assert.ok(l.length <= 80, `a line over 80 columns: ${JSON.stringify(l)}`);
  assert.ok(!plain.some(l => /no peak ho$/.test(l)), 'no row is cut mid-word');
  assert.ok(plain.findIndex(l => /For this Mac's accounts/.test(l)) > plain.findIndex(l => /^ +ChatGPT /.test(l)), 'it sits under the table');
  t.key('t');
  assert.match(t.frame().replace(/\x1b\[[0-9;]*m/g, ''), /For this Mac's accounts/, 'under the pause point');
  const team = new AccountManager([oauth('c1')], 0.9, { routingMode: 'prefer-claude' }).getStatus();
  const custom = new AccountManager([oauth('c1')], 0.9, { routingMode: 'prefer-claude',
    moveTable: { version: 1, from: 'prefer-claude', cells: { ...presetMoveTable('prefer-claude'), codex: { claude: 'never', zai: 'never', kimi: 'never' } } } }).getStatus();
  const u = terminal();
  u.am.poolLinks = [{ name: 'team', url: 'x', status: team, lastOkAt: 1 }, { name: 'east', url: 'x', status: custom, lastOkAt: 1 }];
  const withClouds = u.frame();
  assert.match(withClouds, /cloud team: pause point 90% · Prefer Claude/);
  assert.match(withClouds, /cloud east: pause point 90% · custom table/);
});

test('(5) the peak cycle asks before "No requests during peak hours"; the share steps save at once', async () => {
  const t = terminal({ scheduler: { providers: { zai: { ...PEAK, peakCap: 0.25 } } } });
  t.key('c');                                  // 25% → 0: the refusal step
  assert.equal(t.tui.mode, 'confirm');
  assert.match(t.tui.confirmTitle, /No GLM requests during peak hours\?/);
  assert.equal(t.settings().length, 0, 'nothing saved before y');
  t.key('y');
  await settle();
  assert.deepEqual(t.settings(), [{ providers: { zai: { peakCap: 0 } } }]);
  assert.match(t.frame(), /c No requests during peak hours/);
  assert.doesNotMatch(t.frame(), /back of queue from off|never in peak/);
  t.key('c');                                  // 0 → off: a share step
  await settle();
  assert.deepEqual(t.settings()[1], { providers: { zai: { peakCap: 1 } } });
  assert.equal(t.tui.mode, 'routingPanel', 'no confirmation for a share step');
});

test('(6) the t list gives one sentence on why the pause point is below 100%, with no minute figure', () => {
  const t = terminal();
  t.key('t');
  const screen = t.frame().replace(/\s+/g, ' ');
  assert.match(screen, /Below 100% because readings can lag, a running reply keeps using the window, and a refusal costs a move\./);
  assert.doesNotMatch(screen, /\d+ ?(minute|min|second)s?\b/, 'no fixed figure');
});

test('(7) each pin duration shows its end time', () => {
  const t = terminal();
  t.key('p'); t.key('enter');
  const screen = t.frame();
  assert.match(screen, /1 hour \(ends \d\d:\d\d\)/);
  assert.match(screen, /4 hours \(ends \d\d:\d\d\)/);
  assert.match(screen, /until tomorrow \(ends 04:00\)/);
  assert.match(screen, /the rest of the day \(ends 00:00\)/);
});

test('(8) the pin selection asks how long first, on the routing screen', async () => {
  const t = terminal({ accounts: [oauth('a1'), oauth('a2')] });
  t.key('p');
  assert.equal(t.tui._panel.view, 'pinAccount');
  t.key('enter');                              // on a1
  assert.equal(t.tui.mode, 'routingPanel', 'no confirmation: the duration choice');
  assert.equal(t.tui._panel.view, 'pinDuration');
  assert.match(t.frame(), /How long should the pin on a1 last\?/);
  assert.deepEqual(t.saved, [], 'nothing saved until a duration is chosen');
  t.key('enter');
  await settle();
  assert.equal(t.saved.length, 1);
  assert.equal(t.saved[0].proposed.routing.preferredAccount, 'a1');
  assert.equal(typeof t.saved[0].proposed.routing.pinExpiresAt, 'number');
});

test('(9) the preset confirmation says the edited table and its restore are replaced', async () => {
  const t = terminal();
  await choose(t, 'never');
  t.key('m'); t.key('down'); t.key('enter');
  assert.equal(t.tui.mode, 'confirm');
  assert.match(t.tui.confirmDetail, /edited table and its restore point are replaced/);
  assert.match(t.tui.confirmDetail, /r can no longer bring them back/);
});

test('(10) source tags on the peak, busy-wait, weekly-aware, per-person and switch rows', async () => {
  const t = terminal({ scheduler: { providers: { zai: { ...PEAK, peakCap: 0.5, peakDepreference: true } } } });
  const fresh = t.frame().replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(fresh, /c back of queue from 50% · default/, 'a value equal to the shipped one is default');
  assert.match(fresh, /b Wait for busy account 60s · default/);
  assert.match(fresh, /w Count the week on · default/);
  assert.match(fresh, /e Per-person routing on · default/);
  t.key('w'); await settle();
  t.key('s'); for (let n = 0; n < 9; n++) t.key('down'); t.key('enter'); await settle();
  const list = t.frame().replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(list, /› on {2}Keep a chat on its account first · local/, 'a switch turned on is this pool\'s own setting');
  t.key('esc');                                     // back to the main rows
  assert.equal(t.tui._panel.view, 'main');
  const changed = t.frame().replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(changed, /w Count the week off · local/);
  // The per-person switch is read by the pool's router from its own config source, which this
  // fixture does not wire: its off/local tag is covered by the pool-level per-person tests.
  assert.match(changed, /s Account order {2}local first · Claude, ChatGPT, GLM, Kimi \+1 switch · local/);
  const on = terminal({ scheduler: { providers: { zai: { ...PEAK, peakCap: 0.25 } } } });
  const claude = terminal();                   // no peak entry for Claude: read from its own settings
  claude.key(']'); claude.key(']'); claude.key(']');
  assert.match(claude.frame().replace(/\x1b\[[0-9;]*m/g, ''), /c back of queue from 50% · default/, 'an undescribed family reads default at the shipped cap');
  assert.match(on.frame().replace(/\x1b\[[0-9;]*m/g, ''), /c back of queue from 25% · local/, 'a changed peak cap is local');
});

// ── round-2 review ────────────────────────────────────────────────────────────────────

test('(11) restore on a new install brings back the mode with the table', async () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } });
  // The preset list opens on the mode in force, sticky, the last of five: four ups reach Balance all.
  t.key('m'); t.key('up'); t.key('up'); t.key('up'); t.key('up'); t.key('enter');   // Balance all replaces mode and table
  // A preset asks before it replaces this install's default table (the owner chose that table).
  assert.equal(t.tui.mode, 'confirm', 'a preset replaces the default table only after a confirmation');
  t.key('y');
  await settle();
  assert.equal(t.am.scheduler.routingMode, 'balance', 'the preset took the mode');
  t.key('g');                                                    // the cursor on Claude → GLM (Anytime under Balance)
  await choose(t, 'never');                                      // an edit, on the new install
  assert.ok(t.am.scheduler.moveTable, 'precondition: the edit saved a table');
  assert.equal(t.am.scheduler.moveTable.from, 'balance');
  t.key('r'); t.key('y');
  await settle();
  assert.deepEqual(t.settings().at(-1), { scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable() } });
  assert.equal(t.am.scheduler.routingMode, 'sticky', 'the default table\'s mode came back with it');
  assert.deepEqual(t.am.scheduler.moveTable, newInstallMoveTable());
  assert.equal(t.tui._tableEdited(), false);
});

test('(11) an edited table restores to the mode it started from, with that mode\'s own cells', async () => {
  const t = terminal({ scheduler: { routingMode: 'sticky' } });
  // The preset list opens on the mode in force, sticky (index 4): three ups reach Prefer Claude (index 1).
  t.key('m'); t.key('up'); t.key('up'); t.key('up'); t.key('enter');
  await settle();
  assert.equal(t.am.scheduler.routingMode, 'prefer-claude', 'precondition: the preset took the mode');
  t.key('g');                                                    // Claude → GLM is When out under Prefer Claude
  await choose(t, 'never');
  assert.ok(t.am.scheduler.moveTable, 'precondition: the edit saved a table');
  assert.equal(t.am.scheduler.moveTable.from, 'prefer-claude');
  t.key('r'); t.key('y');
  await settle();
  assert.deepEqual(t.settings().at(-1), { clearMoveTable: true }, 'same mode: nothing to switch, the table goes');
  assert.equal(t.am.scheduler.moveTable, undefined);
  assert.equal(t.am.scheduler.routingMode, 'prefer-claude');
  // Started from one mode, while another is in force: restore brings the starting mode back.
  const u = terminal({ scheduler: { routingMode: 'prefer-claude' } });
  u.key('g');                                                    // Claude → GLM: When out → Never
  await choose(u, 'never');
  assert.ok(u.am.scheduler.moveTable, 'precondition: the edit saved a table');
  assert.equal(u.am.scheduler.moveTable.from, 'prefer-claude');
  u.am.setProviderRoutingMode?.('prefer-kimi');   // the mode moved on without the table
  u.config.scheduler.routingMode = 'prefer-kimi';
  u.key('r'); u.key('y');
  await settle();
  assert.deepEqual(u.settings().at(-1), { scheduler: { routingMode: 'prefer-claude' }, clearMoveTable: true });
  assert.equal(u.am.scheduler.routingMode, 'prefer-claude');
  assert.equal(u.am.scheduler.moveTable, undefined);
});

test('(12) the header reads the table\'s cells while a table is in force, and the old keys otherwise', () => {
  const n = terminal({ scheduler: { routingMode: 'sticky', crossProviderFallbackPolicy: 'never', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } },
    ).tui;
  assert.match(strip(n._tableCrossProviderText()), /Cross-provider: GLM when out · Kimi when out/, 'each provider is named from its cell');
  const legacy = terminal({ scheduler: { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' } }).tui;
  assert.match(strip(legacy._crossProviderText()), /Cross-provider: GLM: when-exhausted \/ Kimi: never/);
  assert.equal(legacy.am.scheduler.moveTable, undefined);
});

test('(13) a failed pin-end save does not overwrite a pin set meanwhile, and never puts the dead pin back in memory', async () => {
  // The pin ended a moment ago: the manager refuses an end time already past when it is set,
  // so give it one still ahead, then end it.
  const endsAt = Date.now() + 50;
  const t = terminal({ routing: { mode: 'preferred', preferredAccount: 'a1', pinExpiresAt: endsAt } });
  assert.equal(t.am.setRoutingMode('preferred', 'a1', endsAt), true);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(t.am.expirePin(Date.now()), true);
  t.am.lastPinEnded = { at: Date.now(), account: 'a1', expiresAt: endsAt };
  t.tui.saveConfig = async () => { throw new Error('disk full'); };
  t.tui._expirePinIfDue();
  await settle();
  assert.equal(t.am.routingMode, 'automatic', 'the router stays automatic');
  assert.deepEqual(t.config.routing, { mode: 'preferred', preferredAccount: 'a1', pinExpiresAt: endsAt }, 'only the block this save wrote is put back');
  // A newer pin set while the failed save was in flight is not overwritten.
  const uEndsAt = Date.now() + 50;
  const u = terminal({ routing: { mode: 'preferred', preferredAccount: 'a1', pinExpiresAt: uEndsAt } });
  assert.equal(u.am.setRoutingMode('preferred', 'a1', uEndsAt), true);
  await new Promise(r => setTimeout(r, 80));
  u.am.expirePin(Date.now());
  u.am.lastPinEnded = { at: Date.now(), account: 'a1', expiresAt: uEndsAt };
  let reject;
  u.tui.saveConfig = () => new Promise((_res, rej) => { reject = rej; });
  u.tui._expirePinIfDue();
  u.config.routing = { mode: 'preferred', preferredAccount: 'a2', pinExpiresAt: Date.now() + HOUR };   // a newer pin
  reject(new Error('disk full'));
  await settle();
  assert.equal(u.config.routing.preferredAccount, 'a2', 'the newer pin is kept');
  assert.equal(u.am.routingMode, 'automatic');
  assert.equal(u.tui._seenPinEnd, null, 'the next tick retries');
});

test('(14) unused-capacity notices appear once on the routing screen and do not push the controls off at 80x24', () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } }, accounts: [oauth('a1'), glm('g1')] });
  Object.assign(t.am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
  am0(t).queueState.waiting.push({ queuedAt: Date.now(), requestInfo: { profile: 'all' } });
  const lines = t.frame().split('\n');
  assert.equal(lines.length, 24);
  assert.equal(lines.filter(l => /Claude → GLM Never/.test(l)).length, 1, 'once:\n' + lines.join('\n'));
  assert.ok(lines.some(l => /e Per-person routing/.test(l)), 'the last control row is still on screen');
  assert.match(lines[23], /Esc Back/);
  function am0(x) { return x.am; }
});

test('(15) a cloud account\'s own pause point is its bench: the row does not read "5h paused" while it serves', () => {
  const cloudStatus = new AccountManager([], 0.9).getStatus();   // the cloud\'s default: 90%
  const link = { name: 'team', url: 'http://127.0.0.1:9', status: cloudStatus, lastOkAt: Date.now(), lastError: null };
  const t = terminal({ accounts: [oauth('cloud-row', { remote: { link, linkName: 'team', remoteName: 'cloud-row' } })] });
  const a = t.am.accounts[0];
  a.sessionThreshold = 0.95;                                        // the account\'s own pause point, above the cloud default
  Object.assign(a.quota, { unified5h: 0.92, unified5hReset: Date.now() + HOUR, unified7d: 0.2, unified7dReset: Date.now() + 72 * HOUR });
  const row = strip(t.tui._renderAcct(0, 11, true));
  assert.doesNotMatch(row, /5h paused/, `92% is under the account\'s own 95%: ${row}`);
});

// ── council round 2 at a8fea62 ────────────────────────────────────────────────────────

test('(B1) new install, unedited: preset, then r brings back the default table with its mode', async () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } });
  assert.match(t.frame(), /Mode {2}One account per session · default table(?! · default)/, 'unedited: the default table is named');
  t.key('m'); t.key('up'); t.key('up'); t.key('up'); t.key('up');      // the list opens on sticky: Balance all
  assert.match(t.frame(), /replaces this install's default table/, 'the preset says the default table goes');
  t.key('enter');
  assert.equal(t.tui.mode, 'confirm', 'and asks first');
  t.key('y');
  await settle();
  assert.deepEqual(t.settings().at(-1), { scheduler: { routingMode: 'balance' }, clearMoveTable: true });
  assert.equal(t.am.scheduler.moveTable, undefined);
  assert.doesNotMatch(t.frame(), /default table/, 'no saved table: not the default table');
  t.key('r');
  assert.equal(t.tui.mode, 'confirm', 'r is live: the table is edited (absent) on a new install');
  t.key('y');
  await settle();
  assert.deepEqual(t.settings().at(-1), { scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable() } });
  assert.equal(t.am.scheduler.routingMode, 'sticky');
  assert.match(t.frame(), /Mode {2}One account per session · default table/, 'back to the default');
  t.key('r');
  assert.match(t.frame(), /Nothing edited: this is the default table/);
});

test('(B1) new install: Claude → GLM and Claude → Kimi both Never is not the default table; r restores', async () => {
  const t = terminal({ scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 } });
  await choose(t, 'never');                 // cursor on Claude → GLM (When out → Never)
  assert.doesNotMatch(t.frame(), /default table/, 'one cell changed: no longer the default table');
  t.key('g'); t.key('right');              // Claude → Kimi
  await choose(t, 'never');
  const cells = t.am.scheduler.moveTable.cells;
  assert.equal(cells.claude.zai, 'never');
  assert.equal(cells.claude.kimi, 'never');
  assert.equal(t.tui._defaultTable(), false);
  assert.match(t.frame(), /Mode {2}custom \(started from One account per session\)/);
  t.key('r'); t.key('y');
  await settle();
  assert.deepEqual(t.settings().at(-1), { scheduler: { routingMode: 'sticky', moveTable: newInstallMoveTable() } });
  assert.deepEqual(t.am.scheduler.moveTable.cells.claude, { zai: 'when-out', kimi: 'when-out', codex: 'when-out' });
});

test('(B2) maxpool status prints Claude → GLM and Claude → Kimi from the reported cells, for a new install too', async () => {
  const { routingSettingsStatusLines, readReportedSettings } = await import('../src/routing-settings.js');
  const status = new AccountManager([], 0.9, { routingMode: 'sticky', crossProviderFallbackPolicy: 'never',
    moveTable: newInstallMoveTable(), moveTableDefaults: 1 }).getStatus();
  // The k key still says never; the table says When out. The status must say what routes.
  assert.equal(status.routingSettings.claudeToKimi.value, 'never');
  const lines = routingSettingsStatusLines(status);
  assert.equal(lines[0], 'Routing mode:   One account per session · default table (default)');
  assert.equal(lines[3], 'Claude → GLM:   When out (default)');
  assert.equal(lines[4], 'Claude → Kimi:  When out (default)');
  const custom = new AccountManager([], 0.9, { routingMode: 'prefer-kimi', crossProviderFallbackPolicy: 'never' });
  custom.scheduler.moveTable = { version: 1, from: 'prefer-kimi', cells: withCell(balance(), 'claude', 'zai', 'anytime') };
  const customLines = routingSettingsStatusLines(custom.getStatus());
  assert.equal(customLines[0], 'Routing mode:   Custom (started from Prefer Kimi) (local)');
  assert.equal(customLines[3], 'Claude → GLM:   Anytime (local)');
  assert.ok(customLines.some(l => l.startsWith('Move-over table (local)')), 'the full custom table is still listed');
  assert.equal(readReportedSettings(status).moveTable.cells.claude.zai, 'when-out');
});

test('(C) a new install reports its default table and an honest mode, so a linked Mac applies the same cells', async () => {
  const { describeRoutingSettings, readReportedSettings } = await import('../src/routing-settings.js');
  const dflt = describeRoutingSettings(new AccountManager([], 0.9, { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1 }), {});
  assert.equal(dflt.mode.value, 'sticky', 'the mode is honest');
  assert.equal(dflt.defaultTable, true, 'and flags the default table');
  assert.equal(dflt.moveTable.source, 'default', 'the default table is the shipped choice; nobody set it');
  assert.deepEqual(dflt.moveTable.value.cells, newInstallMoveTable().cells);
  const edited = describeRoutingSettings(new AccountManager([], 0.9, { routingMode: 'balance',
    moveTable: { version: 1, from: 'balance', cells: withCell(balance(), 'claude', 'zai', 'never') } }), {});
  assert.equal(edited.mode.value, 'custom');
  assert.equal(edited.defaultTable, undefined);
  assert.equal(edited.moveTable.value.cells.claude.zai, 'never');
  const none = describeRoutingSettings(new AccountManager([], 0.9, { routingMode: 'balance' }), {});
  assert.equal(none.moveTable.source, 'default', 'no saved table: the mode\'s projection');
  const report = JSON.parse(JSON.stringify({ routingSettings: { version: 1, mode: dflt.mode, defaultTable: true, moveTable: dflt.moveTable, pausePoint: dflt.pausePoint } }));
  assert.equal(readReportedSettings(report).defaultTable, true, 'the flag survives the link');
  assert.equal(readReportedSettings(report).moveTable.cells.claude.kimi, 'when-out');
});

