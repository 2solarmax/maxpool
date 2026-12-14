// ROUTING MODE — saved when chosen (owner 2026-12-14: "My settings should be saved ...
// settings should be saved when I change them").
//
// The defect, reproduced on the production Mac the same day: the TUI logged "Routing mode
// set to balance", the pool ran balance, and the config on disk held no `routingMode` —
// the index.js save hook persisted every other toggled scheduler key and skipped this
// one, so the choice lived until the next restart.
//
//   (a) the real TUI on a pseudo-terminal presses f; the real index.js save hook writes
//       scheduler.routingMode to disk; a worker booted on THAT FILE runs that mode
//   (b) an explicitly saved sticky survives the load
//   (c) an explicitly saved balance survives the load
// The mode a booted worker runs is observed by BEHAVIOUR, not by reading the file back:
// only sticky binds a session to an account, so `sessions.stickyBindings` after one
// served request tells sticky (1) from balance (0).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HARNESS = fileURLToPath(new URL('./fixtures/pty-run.py', import.meta.url));
const EXIT_ON_STDIN_END = fileURLToPath(new URL('./fixtures/exit-on-stdin-end.cjs', import.meta.url));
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

/** Answers every request. Loopback only. */
async function startUpstream() {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id":"msg_ok","type":"message","content":[],"usage":{"input_tokens":3,"output_tokens":1}}');
  });
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  return { port, cleanup: () => new Promise(r => server.close(() => r())) };
}

async function statusOf(port) {
  const r = await fetch(`http://127.0.0.1:${port}/maxpool/status`, { headers: { 'x-api-key': KEY }, signal: AbortSignal.timeout(5000) });
  return r.json();
}

async function post(port, session) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'x-maxpool-session': session },
    body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    signal: AbortSignal.timeout(10_000),
  });
  await r.text();
  return r.status;
}

async function waitListening(port) {
  await until(async () => {
    try { await statusOf(port); return true; } catch { return false; }
  }, 20_000, 'the worker to listen');
}

/** Boots a headless worker on `configPath` — the shape of a pool restarted from disk,
 *  which is where the chosen mode used to be lost — serves one request, and reports what
 *  the worker RUNS: 1 session binding ⇒ sticky, 0 ⇒ balance. */
async function bootOnFile(t, upstreamPort, configPath, port) {
  const proc = spawn(process.execPath, [cliPath, 'server'], {
    env: { ...process.env, ...WORKER_ENV, MAXPOOL_CONFIG: configPath, NODE_OPTIONS: `--require=${JSON.stringify(EXIT_ON_STDIN_END)}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(r => proc.once('exit', r));
  t.after(async () => {
    proc.stdin.end();
    await Promise.race([exited, sleep(5000)]);
  });
  await waitListening(port);
  assert.equal(await post(port, 'observe-1'), 200, 'the restarted worker serves a request');
  return (await statusOf(port)).sessions.stickyBindings;
}

/** Writes a temp config carrying `scheduler` and boots a worker on it. */
async function bootWith(t, upstream, scheduler) {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmpersist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await getFreePort();
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    updateCheck: false,
    proxy: { host: '127.0.0.1', port, apiKey: KEY },
    upstream: `http://127.0.0.1:${upstream.port}`,
    accounts: accounts(),
    scheduler,
  }) + '\n');
  const stickyBindings = await bootOnFile(t, upstream.port, configPath, port);
  return { stickyBindings, disk: (await readJson(configPath)).scheduler };
}

// ── (a) the real TUI on a pty: f → the real save hook → disk → a worker on that file ─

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

test('(a) f in the real TUI writes scheduler.routingMode to disk, and a worker restarted on that file runs that mode', { skip: HAVE_PTY ? false : 'python3 with pty not available', timeout: 60_000 }, async t => {
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const port = await getFreePort();
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-rmtui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  // An install that never chose a mode. It carries the legacy default every real one has,
  // so it boots in the default mode (sticky), and nothing writes a mode until a choice is made.
  await writeFile(configPath, JSON.stringify({
    proxy: { host: '127.0.0.1', port, apiKey: KEY },
    upstream: `http://127.0.0.1:${upstream.port}`,
    updateCheck: false,
    sync: { accountsIntervalMs: 600_000 },   // no sync during the test
    accounts: accounts(),
    scheduler: { crossProviderFallbackPolicy: 'never' },
  }) + '\n');
  const term = new Terminal({ ...process.env, ...WORKER_ENV, MAXPOOL_CONFIG: configPath, TERM: 'xterm-256color' });
  await term.next('PID ');
  term.cmd('read');
  let quit = false;
  t.after(async () => { if (!quit) await term.quit(); });
  await waitListening(port);
  assert.equal((await readJson(configPath)).scheduler?.routingMode, undefined, 'control: nothing is saved before a choice is made');

  await until(async () => (await term.screen()).includes('m Routing'), 10_000, 'the main screen');
  term.key('m');
  // sticky is the last mode in the cycle, so f takes the NEXT one: balance.
  await until(async () => (await term.screen()).includes('f Routing: One account per session'), 10_000, 'the routing screen, on the default mode');
  term.key('f');
  await until(async () => (await readJson(configPath)).scheduler?.routingMode !== undefined, 10_000, 'the save to reach the disk');
  const disk = await readJson(configPath);
  assert.equal(disk.scheduler.routingMode, 'balance', 'the real save hook wrote the mode the TUI set');
  assert.equal(disk.scheduler.crossProviderFallbackPolicy, undefined, 'and dropped the stale legacy policy the TUI method removes');
  quit = true;
  assert.equal((await term.quit()).trim(), 'EXIT 0');

  // The restart: a worker booted on the very file the TUI just wrote.
  const stickyBindings = await bootOnFile(t, upstream.port, configPath, port);
  assert.equal(stickyBindings, 0, 'the restarted worker does NOT run sticky: the saved mode is what it loaded');
  assert.equal((await readJson(configPath)).scheduler.routingMode, 'balance', 'and the file still carries the choice');
});

// ── (b) + (c) an explicitly saved mode survives the load ────────────────────────────

test('(b) an explicitly saved sticky survives the load and the worker runs sticky', { timeout: 60_000 }, async t => {
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const w = await bootWith(t, upstream, { routingMode: 'sticky' });
  assert.equal(w.disk.routingMode, 'sticky', 'the saved mode is untouched on disk');
  assert.equal(w.stickyBindings, 1, 'the worker runs sticky: the session bound to its account');
});

test('(c) an explicitly saved balance survives the load and the worker runs balance', { timeout: 60_000 }, async t => {
  const upstream = await startUpstream();
  t.after(upstream.cleanup);
  const w = await bootWith(t, upstream, { routingMode: 'balance' });
  assert.equal(w.disk.routingMode, 'balance', 'the saved mode is untouched on disk');
  assert.equal(w.stickyBindings, 0, 'the worker runs balance: no session binding');
});
