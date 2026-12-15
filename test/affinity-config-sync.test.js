// PER-PERSON ROUTING — the switch between memory, disk and the router (round-1 review
// Off-F4 + TUI-03 + tests-F1, and TUI-01). Exercised for real: a TUI on a pseudo-terminal
// saving to its config file, a headless worker following its config file, the
// `maxpool per-person` command on the serving host, and two Macs linked to that worker.
//
//   - a hand edit survives an unrelated TUI save, and a toggle merges ONLY `enabled` into
//     the block on disk (never the stale in-memory copy)
//   - the sync follows the disk, its removal included; an older snapshot applied while a
//     toggle's save is in flight does not flip the switch back
//   - a worker booted OFF routes as today (an exclusive row serves anyone); the block's
//     removal turns it on at the next sync, no restart
//   - TUI-01: a Mac's own switch changes only its own link; the team pool's switch, set on
//     its host, changes every client's next pick
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicConfigUpdate, loadConfig } from '../src/config.js';
import { perPersonSwitchOf, routingToDisk, routingFromDisk, adoptCommittedSwitch } from '../src/per-person-routing.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close } from './link-fixture.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HARNESS = fileURLToPath(new URL('./fixtures/pty-run.py', import.meta.url));
const EXIT_ON_STDIN_END = fileURLToPath(new URL('./fixtures/exit-on-stdin-end.cjs', import.meta.url));
const HAVE_PTY = spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = async p => JSON.parse(await readFile(p, 'utf8'));
const expiresAt = Date.now() + 3600_000;
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accountUuid: `U-${name}`, accessToken: `tok-${name}`, refreshToken: 'r', expiresAt, ...extra });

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

/** Records which account's token each provider call carried. */
async function startUpstream() {
  const tokens = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    tokens.push(String(req.headers.authorization || '').replace('Bearer ', ''));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id":"msg_ok","type":"message","content":[],"usage":{"input_tokens":3,"output_tokens":1}}');
  });
  const port = await listen(server);
  return { port, tokens, cleanup: () => close(server) };
}

async function post(port, key, session = 'conv-1') {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-maxpool-session': session },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(10_000),
    });
    await r.text();
    return r.status;
  } catch (e) {
    return `error: ${e.message}`;
  }
}

async function statusOf(port, key) {
  const r = await fetch(`http://127.0.0.1:${port}/maxpool/status`, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(5000) });
  return r.json();
}

/** A headless worker (no terminal: the cloud's shape) on a free port, following `config`.
 *  It stops itself when the test ends its stdin (test/fixtures/exit-on-stdin-end.cjs). */
async function bootWorker(t, config) {
  const port = await getFreePort();
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-ppsync-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    updateCheck: false,
    ...config,
    proxy: { host: '127.0.0.1', port, ...config.proxy },
  }) + '\n');
  const env = {
    ...process.env,
    MAXPOOL_CONFIG: configPath,
    MAXPOOL_SERVER_WORKER: '1',
    MAXPOOL_DISABLE_SLEEP_GUARD: '1',
    MAXPOOL_DISABLE_QUOTA_PROBE: '1',
    NODE_OPTIONS: `--require=${JSON.stringify(EXIT_ON_STDIN_END)}`,
  };
  const proc = spawn(process.execPath, [cliPath, 'server'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  for (const s of [proc.stdout, proc.stderr]) createInterface({ input: s }).on('line', l => lines.push(l));
  const exited = new Promise(r => proc.once('exit', r));
  t.after(async () => {
    proc.stdin.end();
    await Promise.race([exited, sleep(5000)]);
    await rm(dir, { recursive: true, force: true });
  });
  const logPath = configPath.replace(/\.json$/, '.log');
  // Each served line reaches the test twice: on the worker's stdout, and in its event log
  // with an ISO timestamp in front (src/event-log.js), written asynchronously and later.
  // Merging both sources counted one event twice, and a late log copy of an EARLIER turn
  // looked like the next turn's line (Node 22, main CI 2026-12-12). Read ONE source, so each
  // event is one line: stdout when it carries served lines, else the event log. (Removing
  // duplicates by text instead would merge two real turns whose lines read the same.)
  const isServed = l => l.includes('[Maxpool] served person=');
  const served = async () => {
    const fromStdout = lines.filter(isServed);
    if (fromStdout.length) return fromStdout;
    return (await readFile(logPath, 'utf8').catch(() => '')).split('\n').filter(isServed);
  };
  await until(async () => {
    try { await statusOf(port, config.proxy.apiKey); return true; } catch { return false; }
  }, 20_000, 'the worker to listen');
  return { port, configPath, served, lines };
}

const runCli = (configPath, args) => promisify(execFile)(process.execPath, [cliPath, ...args], {
  env: { ...process.env, MAXPOOL_CONFIG: configPath, NODE_OPTIONS: '' },
  timeout: 15_000,
});

// ── Off-F4: the production helpers on a real config file ────────────────────────────────

/** The index.js save hook and 15 s sync, through the same exported steps they call. */
function memoryPool(initialRouting) {
  const config = { routing: structuredClone(initialRouting) };
  const switchState = { applied: perPersonSwitchOf(config.routing.perPerson) };
  return {
    config,
    switchState,
    // `duringWrite` runs inside the lock right after the routing step: the operator
    // pressing the key again while this save is being written.
    save: async (duringWrite = null) => {
      let committed = null;
      const r = await atomicConfigUpdate(disk => { committed = routingToDisk(disk, config, switchState); duringWrite?.(); });
      if (committed) adoptCommittedSwitch(config, committed, switchState);
      return r;
    },
    sync: (diskRouting) => { config.routing = routingFromDisk(diskRouting, config.routing, switchState); },
    flip: () => { config.routing = { ...config.routing, perPerson: { ...config.routing.perPerson, enabled: !perPersonSwitchOf(config.routing.perPerson) } }; },
  };
}

async function withConfigFile(t, routing) {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-ppcfg-'));
  const prev = process.env.MAXPOOL_CONFIG;
  process.env.MAXPOOL_CONFIG = join(dir, 'maxpool.json');
  await writeFile(process.env.MAXPOOL_CONFIG, JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, routing, accounts: [] }));
  t.after(async () => {
    if (prev === undefined) delete process.env.MAXPOOL_CONFIG; else process.env.MAXPOOL_CONFIG = prev;
    await rm(dir, { recursive: true, force: true });
  });
  const handEdit = (block) => atomicConfigUpdate(d => {
    if (block === undefined) delete d.routing.perPerson; else d.routing.perPerson = block;
  });
  const disk = async () => (await loadConfig()).routing;
  return { handEdit, disk };
}

const ROUTING = { mode: 'automatic', preferredAccount: null, perPerson: { enabled: true, retentionDays: 7 } };

test('Off-F4: hand edit then an unrelated save keeps the edit; hand edit then a toggle merges only enabled', async t => {
  const { handEdit, disk } = await withConfigFile(t, ROUTING);
  const p = memoryPool(ROUTING);
  await handEdit({ enabled: false, retentionDays: 3, room: { inFlight: 4 } });
  await p.save();
  assert.deepEqual((await disk()).perPerson, { enabled: false, retentionDays: 3, room: { inFlight: 4 } }, 'the unrelated save left the hand edit as it was');
  assert.equal(p.config.routing.perPerson.enabled, true, 'memory follows the disk at the sync, not at a save');
  await handEdit({ enabled: true, retentionDays: 2 });
  p.flip();   // the operator presses e: memory ON → OFF
  await p.save();
  assert.deepEqual((await disk()).perPerson, { enabled: false, retentionDays: 2 }, 'the toggle merged enabled into the edited block');
  assert.deepEqual(p.config.routing.perPerson, { enabled: false, retentionDays: 2 }, 'memory took the committed block');
  assert.equal(p.switchState.applied, false);
});

test('Off-F4: the sync follows the disk block\'s removal (memory OFF, disk without a block → on)', async t => {
  const { handEdit, disk } = await withConfigFile(t, { ...ROUTING, perPerson: { enabled: false } });
  const p = memoryPool({ ...ROUTING, perPerson: { enabled: false } });
  await handEdit(undefined);
  p.sync(await disk());
  assert.equal(p.config.routing.perPerson, undefined, 'no block in memory either');
  assert.equal(perPersonSwitchOf(p.config.routing.perPerson), true, 'the default: on');
  assert.equal(p.switchState.applied, true);
});

test('Off-F4: an older snapshot synced while a toggle is saving does not flip it back; the next sync agrees', async t => {
  const { handEdit, disk } = await withConfigFile(t, ROUTING);
  const p = memoryPool(ROUTING);
  await handEdit({ enabled: true, retentionDays: 5 });
  p.sync(await disk());
  const stale = await disk();            // read before the toggle's save commits
  p.flip();
  const saving = p.save();
  p.sync(stale);                         // the 15 s timer applies it while the save is in flight
  assert.equal(perPersonSwitchOf(p.config.routing.perPerson), false, 'the in-flight toggle holds');
  await saving;
  assert.deepEqual((await disk()).perPerson, { enabled: false, retentionDays: 5 });
  assert.deepEqual(p.config.routing.perPerson, { enabled: false, retentionDays: 5 });
  p.sync(await disk());
  assert.deepEqual(p.config.routing.perPerson, { enabled: false, retentionDays: 5 }, 'memory, disk and the applied switch agree');
  assert.equal(p.switchState.applied, false);
});

test('Off-F4: a second toggle made while the first is saving wins once its own save lands', async t => {
  const { disk } = await withConfigFile(t, ROUTING);
  const p = memoryPool(ROUTING);
  p.flip();                              // OFF
  let second = null;
  const first = p.save(() => {           // ON again while the OFF is being written
    p.flip();
    second = p.save();
  });
  await first;
  assert.equal(perPersonSwitchOf(p.config.routing.perPerson), true, 'the newer toggle is not undone by the first commit');
  await second;
  assert.equal((await disk()).perPerson.enabled, true);
  assert.equal(p.switchState.applied, true);
});

// ── Off-F4 + TUI-03: a real TUI on a pseudo-terminal ────────────────────────────────────

class Terminal {
  constructor(env) {
    this.proc = spawn('python3', [HARNESS, '160', '50', '--', process.execPath, cliPath, 'server'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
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

  /** q (from any screen: a sub-screen's q goes back first) then y: the pool stops itself,
   *  so the harness finds nothing to stop. */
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

test('Off-F4 + TUI-03: in the real TUI an unrelated save keeps a hand edit, and e merges only enabled into it', { skip: HAVE_PTY ? false : 'python3 with pty not available', timeout: 60_000 }, async t => {
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const port = await getFreePort();
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-pptui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { host: '127.0.0.1', port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstream.port}`,
    updateCheck: false,
    sync: { accountsIntervalMs: 600_000 },   // no sync during the test: memory stays behind the edits
    accounts: [oauth('a1')],
    routing: ROUTING,
  }) + '\n');
  const term = new Terminal({
    ...process.env, MAXPOOL_CONFIG: configPath, MAXPOOL_SERVER_WORKER: '1',
    MAXPOOL_DISABLE_SLEEP_GUARD: '1', MAXPOOL_DISABLE_QUOTA_PROBE: '1', TERM: 'xterm-256color',
  });
  await term.next('PID ');
  term.cmd('read');
  let quit = false;
  t.after(async () => { if (!quit) await term.quit(); });
  await until(async () => { try { await statusOf(port, 'tc-test'); return true; } catch { return false; } }, 20_000, 'the pool to listen');
  const setDisk = async (perPerson) => {
    const c = await readJson(configPath);
    c.routing = { ...c.routing, perPerson };
    await writeFile(configPath, JSON.stringify(c) + '\n');
  };

  // hand edit → unrelated save (routing screen, b = wait for busy account)
  await setDisk({ enabled: true, retentionDays: 3, room: { inFlight: 4 } });
  await until(async () => (await term.screen()).includes('m Routing'), 10_000, 'the main screen before opening routing');
  term.key('m');
  await until(async () => (await term.screen()).includes('b Wait for busy account'), 10_000, 'the routing controls before toggling');
  term.key('b');
  await until(async () => (await readJson(configPath)).scheduler?.stickyBusyBudgetMs !== undefined, 10_000, 'the unrelated save');
  assert.deepEqual((await readJson(configPath)).routing.perPerson, { enabled: true, retentionDays: 3, room: { inFlight: 4 } },
    'the unrelated save kept the hand edit');

  // hand edit → toggle (e)
  await setDisk({ enabled: true, retentionDays: 2 });
  term.key('e');
  await until(async () => (await readJson(configPath)).routing.perPerson?.enabled === false, 10_000, 'the toggle to reach the disk');
  assert.deepEqual((await readJson(configPath)).routing.perPerson, { enabled: false, retentionDays: 2 }, 'only enabled was merged');
  // Reported after memory, disk and the router agree.
  await until(async () => (await term.screen()).includes('Per-person routing off'), 10_000, 'the TUI to report the toggle');
  const s = await statusOf(port, 'tc-test');
  assert.equal(s.perPerson.enabled, false, 'the router reads the new switch');
  assert.equal(s.perPerson.settings.retentionDays, 2, 'and the block as committed, the hand edit included');

  quit = true;
  assert.equal((await term.quit()).trim(), 'EXIT 0');
});

// ── tests-F1: a worker booted OFF, then the block removed on disk ───────────────────────

test('tests-F1: a worker booted OFF routes as today; removing the block turns per-person on at the next sync', { timeout: 60_000 }, async t => {
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const w = await bootWorker(t, {
    proxy: { apiKey: 'tc-admin', clients: [{ name: 'max', key: 'mp-max' }, { name: 'ahmed', key: 'mp-ahmed' }] },
    upstream: `http://127.0.0.1:${upstream.port}`,
    sync: { accountsIntervalMs: 200 },
    accounts: [oauth('a1', { assignedTo: 'ahmed', exclusive: true })],
    routing: { mode: 'automatic', preferredAccount: null, perPerson: { enabled: false } },
  });
  assert.equal((await statusOf(w.port, 'tc-admin')).perPerson.enabled, false, 'booted OFF');
  assert.equal(await post(w.port, 'mp-max'), 200, 'OFF: max is served on ahmed\'s exclusive account, as today');
  assert.deepEqual(upstream.tokens, ['tok-a1']);
  await until(async () => (await w.served()).some(l => /served person=max account=a1 family=anthropic placement=off/.test(l)), 5000, 'the served line');

  const c = await readJson(w.configPath);
  delete c.routing.perPerson;
  await writeFile(w.configPath, JSON.stringify(c) + '\n');
  await until(async () => (await statusOf(w.port, 'tc-admin')).perPerson.enabled === true, 10_000, 'the sync to follow the removal');
  assert.notEqual(await post(w.port, 'mp-max', 'conv-2'), 200, 'ON: max is kept off the exclusive account');
  assert.deepEqual(upstream.tokens, ['tok-a1'], 'nothing reached the provider for max');
  assert.equal(await post(w.port, 'mp-ahmed', 'conv-3'), 200, 'ahmed is served on his own account');
  assert.deepEqual(upstream.tokens, ['tok-a1', 'tok-a1']);
});

// ── PP-2: hand-set owners validated at load and at every sync ───────────────────────────

test('PP-2: a worker reports an owner that names no client at load, keeps the row off, and reports the fix at the next sync', { timeout: 60_000 }, async t => {
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const w = await bootWorker(t, {
    proxy: { apiKey: 'tc-admin', clients: [{ name: 'max', key: 'mp-max' }, { name: 'ahmed', key: 'mp-ahmed' }] },
    upstream: `http://127.0.0.1:${upstream.port}`,
    sync: { accountsIntervalMs: 4000 },   // the first sync comes well after the load-time check
    accounts: [oauth('a1', { assignedTo: 'Ahmed', exclusive: true })],
  });
  const ownerLines = async () => {
    const fromLog = (await readFile(w.configPath.replace(/\.json$/, '.log'), 'utf8').catch(() => '')).split('\n');
    return [...new Set([...w.lines, ...fromLog])].filter(l => l.includes('per-person owner'));
  };
  await until(async () => (await ownerLines()).length > 0, 1500, 'the load-time report, before any sync');
  assert.match((await ownerLines())[0], /per-person owner not found: account=a1 assignedTo=Ahmed \(a client is named ahmed; names must match exactly\); the account stays off for everyone until it is corrected/);
  const st = await statusOf(w.port, 'tc-admin');
  assert.equal(st.accounts.find(a => a.name === 'a1').perPerson.ownerUnresolved, true);
  assert.deepEqual(st.perPerson.unresolvedOwners, [{ account: 'a1', assignedTo: 'Ahmed', exclusive: true, near: 'ahmed' }]);
  assert.notEqual(await post(w.port, 'mp-ahmed'), 200, 'ahmed is not Ahmed: the row stays off');
  assert.deepEqual(upstream.tokens, []);

  const c = await readJson(w.configPath);
  c.accounts[0].assignedTo = 'ahmed';
  await writeFile(w.configPath, JSON.stringify(c) + '\n');
  await until(async () => (await ownerLines()).some(l => l.includes('per-person owner resolved: account=a1')), 15_000, 'the sync to report the fix');
  assert.equal(await post(w.port, 'mp-ahmed', 'conv-2'), 200, 'corrected: the owner is served');
  assert.equal((await statusOf(w.port, 'tc-admin')).perPerson.unresolvedOwners.length, 0);
});

// ── TUI-01: two Macs against one headless worker ────────────────────────────────────────

async function bootMac(cloudPort, key) {
  const config = { proxy: { apiKey: 'tc-mac' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false }, routing: { perPerson: { enabled: true } } };
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key });
  await link.poll();
  am.setPoolLinks([link]);
  const proxy = createProxyServer(am, config);
  const port = await listen(proxy);
  return { am, link, config, port, cleanup: async () => { am.setPoolLinks([]); await close(proxy); } };
}

test('TUI-01: a Mac\'s own switch changes only its link; the team switch, set on the host, changes both clients\' next picks', { timeout: 90_000 }, async t => {
  __serverTest.linkPerPersonCapable.clear();
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const w = await bootWorker(t, {
    proxy: { apiKey: 'tc-admin', clients: [{ name: 'max', key: 'mp-max' }, { name: 'ahmed', key: 'mp-ahmed' }] },
    upstream: `http://127.0.0.1:${upstream.port}`,
    sync: { accountsIntervalMs: 200 },
    accounts: [oauth('a1', { assignedTo: 'ahmed', exclusive: true }), oauth('a2')],
    routing: { mode: 'automatic', preferredAccount: null, perPerson: { enabled: true, retentionDays: 9 } },
  });
  const macA = await bootMac(w.port, 'mp-max');      // max's Mac
  const macB = await bootMac(w.port, 'mp-ahmed');    // ahmed's Mac
  t.after(macA.cleanup);
  t.after(macB.cleanup);
  const linesFor = async (person) => (await w.served()).filter(l => l.includes(`served person=${person} `));
  const lastFor = async (person) => (await linesFor(person)).at(-1) || '';
  const turn = async (mac, person, session) => {
    const before = (await linesFor(person)).length;
    assert.equal(await post(mac.port, 'tc-mac', session), 200, `${person}'s Mac is served`);
    await until(async () => (await linesFor(person)).length > before, 5000, `${person}'s served line`);
    return lastFor(person);
  };

  // Team ON, both Macs ON. The first turn of each Mac learns the negotiated protocol.
  await turn(macA, 'max', 'a-0');
  await turn(macB, 'ahmed', 'b-0');
  const onA = await turn(macA, 'max', 'a-1');
  const onB = await turn(macB, 'ahmed', 'b-1');
  assert.match(onA, /account=a2 .*pin=negotiated/, 'max never gets ahmed\'s exclusive account');
  assert.match(onB, /account=a1 .*pin=negotiated/, 'ahmed goes to his own account');
  assert.equal((await statusOf(macA.port, 'tc-mac')).pools[0].perPerson.enabled, true, 'the Mac shows the team pool\'s switch');

  // Mac A's own switch OFF: its link sends a bare pin; Mac B and the team pool are untouched.
  macA.config.routing.perPerson.enabled = false;
  const localOffA = await turn(macA, 'max', 'a-2');
  const stillB = await turn(macB, 'ahmed', 'b-2');
  assert.match(localOffA, /pin=legacy-pin/, 'Mac A now pins bare');
  assert.match(localOffA, /account=a2 /, 'and the team pool still keeps max off the exclusive account');
  assert.match(stillB, /pin=negotiated/, 'Mac B still negotiates');
  assert.equal((await statusOf(w.port, 'tc-admin')).perPerson.enabled, true, 'the team pool\'s switch did not move');
  macA.config.routing.perPerson.enabled = true;

  // The team control on the serving host: same config, no restart, no client key needed.
  const { stdout: offOut } = await runCli(w.configPath, ['per-person', 'off']);
  assert.match(offOut, /^Saved: +Per-person routing off$/m);
  assert.match(offOut, /^Running pool: +Per-person routing off$/m, 'the command waited for the running pool to apply it');
  assert.deepEqual((await readJson(w.configPath)).routing.perPerson, { enabled: false, retentionDays: 9 }, 'only enabled changed');
  await Promise.all([macA.link.poll(), macB.link.poll()]);
  const teamOffA = await turn(macA, 'max', 'a-3');
  const teamOffB = await turn(macB, 'ahmed', 'b-3');
  assert.match(teamOffA, /placement=off/, 'max\'s next pick is today\'s routing');
  assert.match(teamOffB, /placement=off/, 'ahmed\'s next pick is today\'s routing');
  assert.equal((await statusOf(macA.port, 'tc-mac')).pools[0].perPerson.enabled, false, 'Mac A sees the team pool off');
  assert.equal((await statusOf(macB.port, 'tc-mac')).pools[0].perPerson.enabled, false, 'Mac B sees the team pool off');
  const { stdout: shown } = await runCli(w.configPath, ['per-person']);
  assert.match(shown, /^Saved: +Per-person routing off\nRunning pool: +Per-person routing off\n$/);

  const { stdout: onOut } = await runCli(w.configPath, ['per-person', 'on']);
  assert.match(onOut, /^Running pool: +Per-person routing on$/m);
  await Promise.all([macA.link.poll(), macB.link.poll()]);
  assert.match(await turn(macA, 'max', 'a-4'), /account=a2 .*placement=/, 'back on: max is kept off a1 again');
  assert.doesNotMatch(await lastFor('max'), /placement=off/);
});

test('TUI-01: per-person on a machine with no running pool saves the switch and says so', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-ppcli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const port = await getFreePort();
  await writeFile(configPath, JSON.stringify({ proxy: { host: '127.0.0.1', port, apiKey: 'k' }, accounts: [], routing: { perPerson: { enabled: true, room: { inFlight: 3 } } } }) + '\n');
  const { stdout } = await runCli(configPath, ['per-person', 'off']);
  assert.match(stdout, /^Saved: +Per-person routing off$/m);
  assert.match(stdout, /^Running pool: +not reachable at 127\.0\.0\.1:\d+ \(the saved setting applies when it starts\)$/m);
  assert.deepEqual((await readJson(configPath)).routing.perPerson, { enabled: false, room: { inFlight: 3 } });
  await assert.rejects(runCli(configPath, ['per-person', 'maybe']), /Usage: maxpool per-person \[on\|off\]/);
});
