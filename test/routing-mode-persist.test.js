// Exercise the actual terminal save and a second process reading the same file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { TUI } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';
import { adoptCommittedSwitch, applyTerminalSave } from '../src/per-person-routing.js';
import { applySettingsChange } from '../src/config.js';
import { editTable } from '../src/move-table.js';
import { chooseMode, press, screen, setCell, settle } from './helpers/routing-screen.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HARNESS = fileURLToPath(new URL('./fixtures/pty-run.py', import.meta.url));
const HAVE_PTY = spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = async p => JSON.parse(await readFile(p, 'utf8'));
const expiresAt = Date.now() + 3600_000;
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accountUuid: `U-${name}`, accessToken: `tok-${name}`, refreshToken: 'r', expiresAt, ...extra });
const WORKER_ENV = { MAXPOOL_SERVER_WORKER: '1', MAXPOOL_DISABLE_SLEEP_GUARD: '1', MAXPOOL_DISABLE_QUOTA_PROBE: '1' };
// A terminal started by this file is always its own: never a viewer of a live pool session.
const FIXTURE_ENV = { ...WORKER_ENV, MAXPOOL_SERVICE: '0', MAXPOOL_TMUX_SOCK: '', TMUX: '' };
const KEY = 'tc-admin';
const accounts = () => [oauth('a1'), oauth('a2')];

/**
 * The production save (applyTerminalSave, the function src/index.js calls inside the
 * config lock), on one fixture file: read the file, apply the save, write it back.
 */
async function withConfigFile(t, run) {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmhook-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const config = { scheduler: {} };
  const switchState = { applied: undefined };
  const write = async updater => {
    const disk = await readJson(path).catch(() => ({}));
    const committed = await updater(disk);
    await writeFile(path, JSON.stringify(disk) + '\n');
    return committed;
  };
  const saveConfig = (_config, accountChange, settings) => {
    let committed = null;
    return write(disk => {
      const applied = applyTerminalSave(disk, config, switchState, { accountChange, settings });
      committed = applied.committed;
      return applied.changed;
    }).then(result => {
      if (committed) adoptCommittedSwitch(config, committed, switchState);
      return result;
    });
  };
  await run({ path, config, saveConfig, write });
}

async function until(pred, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await pred()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

class Terminal {
  constructor(env, width = 160) {
    this.proc = spawn('python3', [HARNESS, String(width), '50', '--', process.execPath, cliPath, 'server'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    this.lines = [];
    this.waiting = [];
    createInterface({ input: this.proc.stdout }).on('line', line => {
      const i = this.waiting.findIndex(w => line.startsWith(w.prefix));
      if (i >= 0) { const [w] = this.waiting.splice(i, 1); clearTimeout(w.timer); w.resolve(line); } else this.lines.push(line);
    });
  }
  cmd(s) { this.proc.stdin.write(`${s}\n`); }
  key(ch) { this.cmd(`keys ${Buffer.from(ch).toString('hex')}`); }
  next(prefix, timeoutMs = 15_000) {
    const i = this.lines.findIndex(l => l.startsWith(prefix));
    if (i >= 0) return Promise.resolve(this.lines.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { prefix, resolve };
      waiter.timer = setTimeout(() => {
        this.waiting = this.waiting.filter(w => w !== waiter);
        reject(new Error(`harness never said ${prefix.trim()}`));
      }, timeoutMs);
      this.waiting.push(waiter);
    });
  }
  async screen() {
    this.cmd('dump');
    return Buffer.from((await this.next('OUT ')).slice(4), 'base64').toString('utf8').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  }
  /** q then y: the pool stops itself, so the harness finds nothing to kill. */
  async quit() {
    for (let i = 0; i < 3; i++) {
      this.key('q');
      const asked = await until(async () => (await this.screen()).includes('Stop Maxpool?'), 1500, 'the quit prompt').then(() => true, () => false);
      if (asked) break;
    }
    this.key('y');
    this.cmd('wait 10');
    const exit = await this.next('EXIT ', 15_000).catch(() => 'EXIT TIMEOUT');
    this.proc.stdin.end();
    return exit;
  }
}

const options = { skip: HAVE_PTY ? false : 'python3 with pty not available', timeout: 60_000 };

async function checkTerminal(configPath, label, action) {
  const term = new Terminal({ ...process.env, ...FIXTURE_ENV, MAXPOOL_CONFIG: configPath, TERM: 'xterm-256color' });
  try {
    await term.next('PID ');
    term.cmd('read');
    await until(async () => (await term.screen()).includes('m Routing'), 10_000, 'the main screen');
    term.key('m');
    await until(async () => (await term.screen()).includes(`Mode  ${label}`), 10_000, `routing mode ${label}`);
    if (action) await action(term);
  } finally {
    assert.equal((await term.quit()).trim(), 'EXIT 0');
  }
}

for (const [initial, before, expected, after] of [
  [undefined, 'One account per session', 'balance', 'Balance all'],
  ['prefer-kimi', 'Prefer Kimi', 'sticky', 'One account per session'],
]) {
  test(`routing mode: save ${expected} in the terminal and reopen on the same file`, options, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmtui-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'config.json');
    const scheduler = { routingMode: initial, crossProviderFallbackPolicy: 'never', stickyBusyBudgetMs: 15000 };
    await writeFile(configPath, JSON.stringify({
      proxy: { host: '127.0.0.1', port: await getFreePort(), apiKey: KEY },
      upstream: 'http://127.0.0.1:9', updateCheck: false, accounts: accounts(), scheduler,
    }));
    await checkTerminal(configPath, before, async term => {
      assert.equal((await readJson(configPath)).scheduler.routingMode, initial);
      // The preset menu, the way a person drives it: f opens it on the mode in force, the
      // arrows move to the wanted one, Enter picks it (an unedited table needs no confirmation).
      const ids = ['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi', 'sticky'];
      const here = ids.indexOf(initial ?? 'sticky');
      term.key('f');
      await until(async () => (await term.screen()).includes('fills the whole table'), 10_000, 'the preset menu');
      // One key per read, as a person types: a terminal read that carries more than
      // MAX_COALESCED_KEYS keys is treated as a paste and dropped whole (src/tui.js), so
      // four arrows and Enter sent back to back would all be ignored.
      const press = async k => { term.key(k); await sleep(150); };
      for (let i = here; i < ids.indexOf(expected); i++) await press('\x1b[B');
      for (let i = here; i > ids.indexOf(expected); i--) await press('\x1b[A');
      await press('\r');
      await until(async () => (await readJson(configPath)).scheduler.routingMode === expected, 10_000, 'the mode on disk');
      const saved = (await readJson(configPath)).scheduler;
      assert.equal(saved.stickyBusyBudgetMs, 15000, 'an unrelated scheduler setting survives the save');
    });
    await checkTerminal(configPath, after);
    assert.equal((await readJson(configPath)).scheduler.routingMode, expected);
  });
}

// ── what a save may write, and what reaches an open terminal ───────────────────────

/** One terminal on `configPath`; `action` drives it; returns after a clean quit. */
async function withTerminal(t, configPath, action, { width = 160 } = {}) {
  const term = new Terminal({ ...process.env, ...FIXTURE_ENV, MAXPOOL_CONFIG: configPath, TERM: 'xterm-256color' }, width);
  try {
    await term.next('PID ');
    term.cmd('read');
    await until(async () => (await term.screen()).includes('m Routing'), 10_000, 'the main screen');
    await action(term);
  } finally {
    assert.equal((await term.quit()).trim(), 'EXIT 0');
  }
}

/** Edit the fixture file itself, never the path this process would resolve on its own
 *  (that can be the developer's real pool config). Written through a rename, so the
 *  terminal never reads a half-written file. */
async function editConfig(configPath, edit) {
  const cfg = await readJson(configPath);
  edit(cfg);
  const tmp = `${configPath}.edit-${process.pid}`;
  await writeFile(tmp, JSON.stringify(cfg) + '\n');
  await rename(tmp, configPath);
}

test('a terminal save writes only the setting it changed: edits made on disk while it is open survive', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { host: '127.0.0.1', port: await getFreePort(), apiKey: KEY },
    upstream: 'http://127.0.0.1:9', updateCheck: false, accounts: accounts(),
    autoUpdate: false, autoApply: false,
    scheduler: { routingMode: 'balance', stickyBusyBudgetMs: 15000, weeklyAwareScoring: true,
      providers: { zai: { claudeFallback: 'when-exhausted' } } },
  }));
  // Changed on disk AFTER the terminal loaded its copy (a hand edit, or another terminal).
  // Every save used to copy this terminal's stale in-memory scheduler block over them.
  const elsewhere = { routingMode: 'sticky', stickyBusyBudgetMs: 30000, weeklyAwareScoring: false };
  await withTerminal(t, configPath, async term => {
    await editConfig(configPath, cfg => {
      Object.assign(cfg.scheduler, elsewhere);
      Object.assign(cfg, { updateCheck: true, autoApply: true, autoUpdate: true });
      cfg.routing = { mode: 'preferred', preferredAccount: 'a1' };
      cfg.scheduler.providers.zai.claudeFallback = 'always';
    });
    term.key('h');   // an unrelated action with its own save: the view choice
    await until(async () => (await readJson(configPath)).ui?.hideDisabled === true, 10_000, 'the view choice on disk');
  });
  const { scheduler: saved, routing, updateCheck, autoUpdate, autoApply } = await readJson(configPath);
  assert.deepEqual([updateCheck, autoUpdate, autoApply], [true, true, true], 'update flags are untouched');
  assert.equal(routing.preferredAccount, 'a1', 'a view change cannot replace the pin');
  assert.equal(saved.routingMode, 'sticky', 'a mode chosen elsewhere is not undone');
  assert.equal(saved.stickyBusyBudgetMs, 30000, 'a wait budget changed elsewhere is not undone');
  assert.equal(saved.weeklyAwareScoring, false, 'a scoring choice changed elsewhere is not undone');
  assert.equal(saved.providers.zai.claudeFallback, 'always', 'a provider setting changed elsewhere is not undone');
});

test('the settings merge writes exactly the keys an action names', () => {
  const disk = { scheduler: { routingMode: 'sticky', stickyBusyBudgetMs: 30000,
    providers: { zai: { claudeFallback: 'always', peakDepreference: false }, kimi: { claudeFallback: 'never' } } },
  ui: { subscriptionRegistries: [{ file: '/x' }] }, autoUpdate: false };
  applySettingsChange(disk, { providers: { zai: { peakCap: 0.5 } } });
  assert.deepEqual(disk.scheduler.providers.zai, { claudeFallback: 'always', peakDepreference: false, peakCap: 0.5 },
    'one provider field is added beside the fields already there');
  assert.deepEqual(disk.scheduler.providers.kimi, { claudeFallback: 'never' }, 'another provider is untouched');
  applySettingsChange(disk, { scheduler: { routingMode: 'balance' } });
  assert.equal(disk.scheduler.stickyBusyBudgetMs, 30000, 'a sibling scheduler key is untouched');
  applySettingsChange(disk, { ui: { hideDisabled: true } });
  assert.deepEqual(disk.ui.subscriptionRegistries, [{ file: '/x' }], 'the registry link survives a view save');
  applySettingsChange(disk, { top: { autoUpdate: true } });
  assert.equal(disk.autoUpdate, true);
  const before = JSON.stringify(disk);
  for (const patch of [{ scheduler: { stickyBusyBudgetMs: undefined } },
    { top: { autoApply: undefined } }, { ui: { hideDisabled: undefined } },
    { providers: { zai: { peakCap: undefined } } }]) {
    assert.throws(() => applySettingsChange(disk, patch), /Missing setting value/);
    assert.equal(JSON.stringify(disk), before, 'a bad patch cannot erase saved settings');
  }
  applySettingsChange(disk, {});
  applySettingsChange(disk);
  assert.equal(JSON.stringify(disk), before, 'a save naming no setting changes nothing');
});

test('a mode change that cannot be saved is reported, and nothing changes in the running pool', { timeout: 20_000 }, async () => {
  const am = new AccountManager(accounts(), 0.9, { routingMode: 'sticky' });
  const config = { scheduler: { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' } };
  const tui = new TUI({ accountManager: am, config, saveConfig: async () => { throw new Error('disk full'); } });
  const logs = [];
  tui._addLog = line => logs.push(line);   // the constructor takes no logger
  press(tui, 'm');
  chooseMode(tui, 'balance');
  await settle();
  assert.equal(am.scheduler.routingMode, 'sticky', 'the running pool never leaves the mode that is on disk');
  assert.deepEqual(config.scheduler, { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' }, 'memory is untouched too');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Could not save: disk full/, 'the operator is told');
  assert.match(screen(tui), /Could not save: disk full/, 'on the routing screen too');
});

test('a mode change reaches the running pool only once it is saved, and a second press during the save is refused', { timeout: 20_000 }, async () => {
  const am = new AccountManager(accounts(), 0.9, { routingMode: 'sticky' });
  const config = { scheduler: { routingMode: 'sticky' } };
  const saves = [];
  let release;
  const tui = new TUI({ accountManager: am, config, saveConfig: (_c, _a, settings) => { saves.push(settings); return new Promise(resolve => { release = resolve; }); } });
  tui._addLog = () => {};
  press(tui, 'm');
  chooseMode(tui, 'balance');
  press(tui, 'f', 'up', 'enter');   // a second choice while the first is being saved
  await settle();
  assert.deepEqual(saves, [{ scheduler: { routingMode: 'balance' }, clearMoveTable: true }], 'one save for two presses');
  assert.match(screen(tui), /A save is still running/, 'and the second is refused out loud');
  assert.equal(am.scheduler.routingMode, 'sticky', 'the pool still runs the saved mode while the save is in flight');
  release();
  await settle();
  assert.equal(am.scheduler.routingMode, 'balance', 'the pool switches once the save has succeeded');
  assert.equal(config.scheduler.routingMode, 'balance');
});

// Each terminal action names exactly the settings it changed. Dropping an argument
// would make that setting revert on the next restart while every other test stays green.
test('each settings action saves exactly what it changed', async t => {
  const override = process.env.MAXPOOL_STICKY_BUSY_BUDGET_MS;
  delete process.env.MAXPOOL_STICKY_BUSY_BUDGET_MS;
  t.after(() => { if (override !== undefined) process.env.MAXPOOL_STICKY_BUSY_BUDGET_MS = override; });
  const zai = { name: 'glm', type: 'provider', provider: 'zai', apiKey: 'fixture', upstream: 'http://127.0.0.1:9' };
  const scheduler = { routingMode: 'sticky', weeklyAwareScoring: true, stickyBusyBudgetMs: 60000,
    providers: { zai: { claudeFallback: 'never', peakWindows: [{ days: [1], startMin: 540, endMin: 600 }], peakCap: 1, peakDepreference: true } } };
  // From the routing screen, by key; automatic updates by their own action.
  const cases = [
    ['a mode', tui => chooseMode(tui, 'balance'), { scheduler: { routingMode: 'balance' }, clearMoveTable: true }],
    ['b', tui => press(tui, 'b'), { scheduler: { stickyBusyBudgetMs: 120000 } }],
    ['w', tui => press(tui, 'w'), { scheduler: { weeklyAwareScoring: false } }],
    ['o, Never', tui => { press(tui, 'o'); setCell(tui, 'never'); }, { scheduler: { moveTable: editTable(scheduler, 'codex', 'claude', 'never') } }],
    ['g, When out', tui => { press(tui, 'g'); setCell(tui, 'when-out'); }, { scheduler: { moveTable: editTable(scheduler, 'claude', 'zai', 'when-out') } }],
    ['automatic updates', tui => tui._toggleAutoUpdate(), { top: { updateCheck: true, autoUpdate: true, autoApply: true } }],
    ['d', tui => press(tui, 'd'), { providers: { zai: { peakDepreference: false } } }],
    ['c', tui => press(tui, 'c'), { providers: { zai: { peakCap: 0.75 } } }],
  ];
  for (const [name, act, expected] of cases) {
    const saves = [];
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }, zai], 0.9, structuredClone(scheduler));
    const tui = new TUI({ accountManager: am, config: { scheduler: {}, updateCheck: false, autoUpdate: false, autoApply: false },
      saveConfig: async (_c, _a, settings) => { saves.push(settings); } });
    tui._addLog = () => {};
    press(tui, 'm');
    await act(tui);
    await settle();
    assert.deepEqual(saves, [expected], `${name} saves its own setting`);
  }
  // A cell change asks first: nothing is saved before the answer.
  const saves = [];
  const am = new AccountManager([zai], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  const tui = new TUI({ accountManager: am, config: { scheduler: {} }, saveConfig: async (_c, _a, settings) => { saves.push(settings); } });
  tui._addLog = () => {};
  press(tui, 'm', 'g', 'enter', 'down', 'enter');
  await settle();
  assert.equal(tui.mode, 'confirm', 'letting Claude chats move to GLM asks first');
  assert.deepEqual(saves, []);
  press(tui, 'y');
  await settle();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].scheduler.moveTable.cells.claude.zai, 'when-out');
});

// The pin lives in the same file as the settings. An account edit that clears or
// retargets the pin must write it in the same save, or the pin comes back on restart.
test('disabling, deleting or renaming the preferred account saves the pin change with it', async t => {
  await withConfigFile(t, async ({ path, config, saveConfig }) => {
    const am = new AccountManager(accounts(), 0.9);
    const tui = new TUI({ accountManager: am, config, saveConfig });
    tui._addLog = () => {};
    await writeFile(path, JSON.stringify({ accounts: accounts(),
      routing: { mode: 'automatic', preferredAccount: null } }) + '\n');
    config.accounts = accounts();

    config.routing = { mode: 'preferred', preferredAccount: 'a1' };
    await saveConfig(config);
    let disk = await readJson(path);
    assert.deepEqual(disk.routing, { mode: 'preferred', preferredAccount: 'a1' }, 'the pin is saved');

    await tui._doToggle(0, false);
    disk = await readJson(path);
    assert.equal(disk.accounts[0].enabled, false, 'the account edit is written');
    assert.deepEqual(disk.routing, { mode: 'automatic', preferredAccount: null },
      'disabling the preferred account clears the pin on disk');

    config.routing = { mode: 'preferred', preferredAccount: 'a2' };
    await saveConfig(config);
    await tui._doRename(1, 'renamed');
    disk = await readJson(path);
    assert.equal(disk.accounts[1].name, 'renamed', 'the rename is written');
    assert.equal(disk.routing.preferredAccount, 'renamed', 'the pin follows the renamed account on disk');

    await tui._doDelete(1);
    disk = await readJson(path);
    assert.equal(disk.accounts.length, 1, 'the delete is written');
    assert.deepEqual(disk.routing, { mode: 'automatic', preferredAccount: null },
      'deleting the preferred account clears the pin on disk');
  });
});

test('failed saves never activate or announce a new setting', async () => {
  const am = new AccountManager([{ name: 'glm', type: 'provider', provider: 'zai', apiKey: 'fixture' }], 0.9,
    { routingMode: 'sticky', providers: { zai: { peakWindows: [{ days: [1], startMin: 540, endMin: 600 }],
      peakCap: 1, peakDepreference: true, claudeFallback: 'never' } } });
  const config = { scheduler: {}, updateCheck: false, autoUpdate: false, autoApply: false };
  const tui = new TUI({ accountManager: am, config, saveConfig: async () => { throw new Error('disk full'); } });
  const logs = [];
  tui._addLog = line => logs.push(line);
  const state = () => JSON.stringify([config, am.scheduler, tui.hideDisabled]);
  const before = state();
  press(tui, 'm');
  for (const action of [() => { press(tui, 'g'); setCell(tui, 'when-out'); }, () => chooseMode(tui, 'balance'),
    () => tui._keyNormal('h'), () => press(tui, 'd'), () => press(tui, 'c'), () => press(tui, 'w'), () => press(tui, 'b'),
    () => tui._toggleAutoUpdate()]) {
    await action();
    await settle();
    assert.deepEqual(logs.splice(0), ['Could not save: disk full']);
    assert.equal(state(), before, 'neither the router nor its configuration changed');
  }
});

test('a renewal registry link added on disk reaches an open terminal without a restart', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmreg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const registry = join(dir, 'registry.json');
  await writeFile(registry, JSON.stringify([
    { vendor: 'claude', account: 'a1', subscriptions: [{ price: 200, currency: 'USD', cycle: 'monthly', next_renew: '2999-03-09' }] },
  ]) + '\n');
  await chmod(registry, 0o600);
  await writeFile(configPath, JSON.stringify({
    proxy: { host: '127.0.0.1', port: await getFreePort(), apiKey: KEY },
    upstream: 'http://127.0.0.1:9', updateCheck: false, sync: { accountsIntervalMs: 500 },
    accounts: accounts(), scheduler: { crossProviderFallbackPolicy: 'never' },
  }) + '\n');
  // Wide enough for the four person columns (Next renewal and Next charge are the first
  // dropped when the row is narrow), so their absence below is not a width effect.
  await withTerminal(t, configPath, async term => {
    const shown = async () => (await term.screen()).includes('2999-03-09');
    assert.equal(await shown(), false, 'control: no date is drawn while the file has no registry link');
    await editConfig(configPath, cfg => { cfg.ui = { ...cfg.ui, subscriptionRegistries: [{ file: registry }] }; });
    await until(shown, 15_000, 'the renewal date on the open terminal');
  }, { width: 220 });
});
