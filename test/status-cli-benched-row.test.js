// `maxpool status` must survive a benched duplicate row, which exports quota: null
// (its local numbers are stale by design — the cloud pool owns the live ones).
// Before this fix, `const q = acct.quota` + `q.unified5h` threw a TypeError and the
// command's catch printed "Cannot connect to proxy" and exited 1 on every linked Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { listen, close } from './link-fixture.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function runStatus(t, port) {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-status-'));
  t.after(() => rm(dir, { recursive: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ proxy: { host: '127.0.0.1', port, apiKey: 'tc-test' }, accounts: [] }) + '\n');
  const { stdout } = await promisify(execFile)(process.execPath, [cliPath, 'status'], {
    env: { ...process.env, MAXPOOL_CONFIG: configPath },
    timeout: 5000,
  });
  return stdout;
}

test('status prints every account and no connection error when a benched row has quota null', async t => {
  const am = new AccountManager([
    { name: 'healthy', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 36e5 },
    { name: 'benched', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + 36e5 },
  ], 0.9);
  for (const a of am.accounts) a.quota = { unified5h: 0.42, unified7d: 0.77 };
  am.accounts[1].quota.unified7d = 1;
  am.accounts[1].poolBenchedBy = 'cloud-team-row';
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9' });
  const port = await listen(proxy);
  t.after(() => close(proxy));
  const out = await runStatus(t, port);
  assert.match(out, /healthy \(oauth\)/, 'rows before the benched one print');
  assert.match(out, /benched \(oauth\)\n    Status: +active\n/, 'stale local quota does not relabel the benched row');
  assert.match(out, /Quota:\s+from team pool/, 'the benched row names its quota source');
  assert.match(out, /benched \(oauth\)\n(?:.*\n)*\s*Tokens:\s+- used\s+Requests: - used/, 'null quota renders as dashes, not a crash');
});

test('status labels live weekly exhaustion without hiding other account states', async t => {
  const now = Date.now();
  const reset = now + 86_400_000;
  const fixtures = [
    ['cloud-full', 'exhausted', {}],
    ['cloud-throttled-full', 'exhausted', { status: 'throttled' }],
    ['cloud-throttled-room', 'throttled', { status: 'throttled', quota: { unified7d: 0.4 } }],
    ['cloud-reset-passed', 'active', {}],
    ['cloud-throttle-reset-passed', 'throttled', { status: 'throttled' }],
    ['cloud-disabled', 'disabled', { enabled: false }],
    ['cloud-auth-error', 'error', { status: 'error', refreshDead: true }],
    ['cloud-auth-dead', 'active', { refreshDead: true }],
    ['cloud-error', 'error', { status: 'error' }],
    ['cloud-allowed', 'active', { quota: { unifiedStatus: 'allowed_warning' } }],
    ['cloud-throttle-allowed', 'throttled', { status: 'throttled', quota: { unifiedStatus: 'allowed_warning' } }],
    ['cloud-capped', 'active', { capUtilization: 0.8, capMode: 'fixed' }],
    ['cloud-codex', 'active', { provider: 'codex' }],
    ['cloud-codex-throttle', 'exhausted', { provider: 'codex', status: 'throttled' }],
    ['apikey-throttle', 'exhausted', { type: 'apikey', status: 'throttled' }],
    ['cloud-legacy-throttle', 'exhausted', { status: 'throttled' }],
  ];
  const am = new AccountManager(fixtures.map(([name, , { provider, capUtilization, capMode }]) => ({
    name, type: 'oauth', provider, capUtilization, capMode,
  })));
  for (const [i, [, , overrides]] of fixtures.entries()) {
    const { quota, ...fields } = overrides;
    const account = am.accounts[i];
    Object.assign(account, fields, { remote: { linkName: 'fixture' } });
    Object.assign(account.quota, { unified7d: 1, unified7dReset: reset, ...quota });
    if (account.status === 'throttled') account.rateLimitedUntil = now + 60_000;
  }
  const data = am.getStatus();
  assert.equal(data.accounts[0].remote, true);
  assert.equal(data.accounts[0].status, 'active');
  assert.equal(data.accounts[0].weekly.rawState, 'exhausted');
  // Model an older server without the weekly state export, and a reset that
  // passes between the status snapshot and the CLI rendering it.
  for (const row of data.accounts) {
    if (row.name === 'cloud-legacy-throttle') delete row.weekly;
    if (row.name.endsWith('reset-passed')) row.quota.unified7dReset = now - 60_000;
  }
  const proxy = http.createServer((req, res) => {
    if (req.url === '/maxpool/status') res.end(JSON.stringify(data));
    else res.writeHead(404).end();
  });
  const port = await listen(proxy);
  t.after(() => close(proxy));
  const out = await runStatus(t, port);
  const statuses = new Map([...out.matchAll(/^  (\S+) \((?:oauth|apikey)\)(?: \*)?\n    Status: +([^\n]+)$/gm)]
    .map(([, name, status]) => [name, status]));
  for (const [name, expected] of fixtures) assert.equal(statuses.get(name), expected, name);
  assert.match(out, /cloud-throttled-room \(oauth\)\n(?:    .*\n)*    Throttled until: /);
});
