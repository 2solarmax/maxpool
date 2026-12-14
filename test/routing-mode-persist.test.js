// Exercise the actual terminal save and a second process reading the same file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { chmod } from 'node:fs/promises';
import { TUI } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';
import { atomicConfigUpdate } from '../src/config.js';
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
const KEY = 'tc-admin';
const accounts = () => [oauth('a1'), oauth('a2')];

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
  const term = new Terminal({ ...process.env, ...WORKER_ENV, MAXPOOL_CONFIG: configPath, TERM: 'xterm-256color' });
  try {
    await term.next('PID ');
    term.cmd('read');
    await until(async () => (await term.screen()).includes('m Routing'), 10_000, 'the main screen');
    term.key('m');
    await until(async () => (await term.screen()).includes(`f Routing: ${label}`), 10_000, `routing mode ${label}`);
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
      term.key('f');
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
  const term = new Terminal({ ...process.env, ...WORKER_ENV, MAXPOOL_CONFIG: configPath, TERM: 'xterm-256color' }, width);
  try {
    await term.next('PID ');
    term.cmd('read');
    await until(async () => (await term.screen()).includes('m Routing'), 10_000, 'the main screen');
    await action(term);
  } finally {
    assert.equal((await term.quit()).trim(), 'EXIT 0');
  }
}

test('the mode action owns the routing mode: an unrelated save leaves the choice on disk alone', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { host: '127.0.0.1', port: await getFreePort(), apiKey: KEY },
    upstream: 'http://127.0.0.1:9', updateCheck: false, accounts: accounts(),
    scheduler: { routingMode: 'balance' },
  }));
  // h is a different action with its own save (the view choice). It used to copy the
  // whole in-memory scheduler block, so a mode changed elsewhere was undone by it.
  await withTerminal(t, configPath, async term => {
    term.key('h');
    await until(async () => (await readJson(configPath)).ui?.hideDisabled === true, 10_000, 'the view choice on disk');
  });
  await atomicConfigUpdate(disk => { disk.scheduler = { ...disk.scheduler, routingMode: 'sticky' }; });   // chosen elsewhere meanwhile
  await withTerminal(t, configPath, async term => {
    term.key('h');
    await until(async () => (await readJson(configPath)).ui?.hideDisabled === false, 10_000, 'the view choice on disk');
  });
  assert.equal((await readJson(configPath)).scheduler.routingMode, 'sticky', 'an unrelated save must not undo a mode chosen elsewhere');
  assert.equal((await readJson(configPath)).ui.hideDisabled, false, 'the setting that save is about is written');
});

test('a mode change that cannot be saved is reported, and the pool keeps the mode still on disk', { timeout: 20_000 }, async () => {
  const am = new AccountManager(accounts(), 0.9, { routingMode: 'sticky' });
  const config = { scheduler: { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' } };
  const logs = [];
  const tui = new TUI({ accountManager: am, config, saveConfig: async () => { throw new Error('disk full'); }, _addLog: l => logs.push(l) });
  tui._keyNormal('m');   // enters the routing screen without depending on screen layout
  await tui._cycleRoutingMode();
  assert.equal(am.scheduler.routingMode, 'sticky', 'the running pool keeps the mode that is still on disk');
  assert.equal(config.scheduler.routingMode, 'sticky');
  assert.match(logs.at(-1), /Could not save: disk full/, 'the operator is told');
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
    await atomicConfigUpdate(disk => { disk.ui = { ...disk.ui, subscriptionRegistries: [{ file: registry }] }; });
    await until(shown, 15_000, 'the renewal date on the open terminal');
  }, { width: 220 });
});
