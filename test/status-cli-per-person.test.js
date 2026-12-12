// `maxpool status` prints the per-person state (round-1 review PP-8): the switch, the 7-day
// borrowed summary, an owner that names no client, each team pool's switch, and per account
// the assignment and the people it served lately. Snapshotted against a current worker's
// status response and an older worker's (no per-person fields), whose output is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen, close } from './link-fixture.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function statusStdout(t, body) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  const port = await listen(server);
  t.after(() => close(server));
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-status-pp-'));
  t.after(() => rm(dir, { recursive: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ proxy: { host: '127.0.0.1', port, apiKey: 'tc-test' }, accounts: [] }) + '\n');
  const { stdout } = await promisify(execFile)(process.execPath, [cliPath, 'status'], {
    env: { ...process.env, MAXPOOL_CONFIG: configPath, NODE_OPTIONS: '' },
    timeout: 15_000,  // Match the CLI subprocess budget in affinity-config-sync.test.js.
  });
  return stdout;
}

const row = (name, extra = {}) => ({
  name, type: 'oauth', status: 'active', enabled: true,
  quota: { unified5h: 0.25, unified7d: 0.5 },
  load: { current: { inFlight: 1, activeWeight: 3 } },
  usage: { totalInputTokens: 100, totalOutputTokens: 20, totalRequests: 4 },
  ...extra,
});

const OLDER = {
  routing: { mode: 'automatic' }, currentAccount: 'a1', switchThreshold: 0.9,
  accounts: [row('a1'), row('a2')],
  pools: [{ name: 'team', ok: true, accounts: [] }],
};

const OLDER_OUT = `Routing:        automatic load balancing
Last selected:  a1
Switch at:      90% usage

  a1 (oauth) *
    Status:   active
    Load:     current 1/3 weight, 15m 0 req, 1h 0 req
    Session:  25.0% used    Weekly: 50.0% used
    Total:    120 tokens, 4 requests

  a2 (oauth)
    Status:   active
    Load:     current 1/3 weight, 15m 0 req, 1h 0 req
    Session:  25.0% used    Weekly: 50.0% used
    Total:    120 tokens, 4 requests

`;

const RLO = String.fromCharCode(0x202e);
const CURRENT = {
  ...OLDER,
  perPerson: {
    enabled: true,
    last7d: { served: 40, borrowed: 3, returnHome: 2, legacyPin: 1, legacyPinBorrowed: 1, explicitPinBorrowed: 0, negotiated: 30 },
    unresolvedOwners: [{ account: 'a3', assignedTo: 'Ahmed', exclusive: true, near: 'ahmed' }],
  },
  pools: [{ name: 'team', ok: true, accounts: [], perPerson: { enabled: false } }],
  accounts: [
    row('a1', { perPerson: { family: 'anthropic', assignedTo: 'max', exclusive: true, setByHand: true, usedBy: [{ person: 'max', borrowed: false }, { person: `eve${RLO}x`, borrowed: true }], people: { m10: 2, h5: 3, d7: 4 } } }),
    row('a2', { perPerson: { family: 'anthropic', assignedTo: null, exclusive: false, setByHand: false, usedBy: [], people: { m10: 0, h5: 0, d7: 1 } } }),
    row('a3', { perPerson: { family: 'anthropic', assignedTo: 'Ahmed', ownerUnresolved: true, exclusive: true, setByHand: true, usedBy: [], people: { m10: 0, h5: 0, d7: 0 } } }),
    row('cloud ☁', { remote: true, perPerson: { assignedTo: 'ahmed', exclusive: false, usedBy: [{ person: 'max', borrowed: true }] } }),
  ],
};

const CURRENT_OUT = `Routing:        automatic load balancing
Last selected:  a1
Switch at:      90% usage

Per-person routing on
  Last 7 days:  40 served, 3 borrowed (also 1 by an older Mac), 2 returned home
  Owner not found: a3 is assigned to Ahmed (a client is named ahmed; names must match exactly); off for everyone until corrected
  Team pool team: Per-person routing off

  a1 (oauth) *
    Status:   active
    Load:     current 1/3 weight, 15m 0 req, 1h 0 req
    Assigned: max (exclusive, set by hand)
    Used by:  max, eve\\u202ex (borrowed) in the last 10 min
    People:   2 in 10 min, 3 in 5h, 4 in 7 days
    Session:  25.0% used    Weekly: 50.0% used
    Total:    120 tokens, 4 requests

  a2 (oauth)
    Status:   active
    Load:     current 1/3 weight, 15m 0 req, 1h 0 req
    Assigned: nobody
    People:   0 in 10 min, 0 in 5h, 1 in 7 days
    Session:  25.0% used    Weekly: 50.0% used
    Total:    120 tokens, 4 requests

  a3 (oauth)
    Status:   active
    Load:     current 1/3 weight, 15m 0 req, 1h 0 req
    Assigned: Ahmed (owner not found, exclusive, set by hand)
    People:   0 in 10 min, 0 in 5h, 0 in 7 days
    Session:  25.0% used    Weekly: 50.0% used
    Total:    120 tokens, 4 requests

  cloud ☁ (oauth)
    Status:   active
    Load:     current 1/3 weight, 15m 0 req, 1h 0 req
    Assigned: ahmed
    Used by:  max (borrowed) in the last 10 min
    Session:  25.0% used    Weekly: 50.0% used
    Total:    120 tokens, 4 requests

`;

test('PP-8: status prints the assignment, recent people and the borrowed summary from a current worker', async t => {
  assert.equal(await statusStdout(t, CURRENT), CURRENT_OUT);
});

test('PP-8: an older worker\'s status (no per-person fields) prints exactly what it printed before', async t => {
  assert.equal(await statusStdout(t, OLDER), OLDER_OUT);
});

// TUI-07: the note says "exclusive" only where routing enforces it (switch on, family in scope);
// a worker that reports no separate flag keeps its configured one.
test('TUI-07: status notes "exclusive" only for a row routing enforces', async t => {
  const pp = extra => ({ family: 'anthropic', assignedTo: 'max', exclusive: true, setByHand: false, usedBy: [], people: { m10: 0, h5: 0, d7: 0 }, ...extra });
  const out = await statusStdout(t, { ...OLDER, accounts: [
    row('on', { perPerson: pp({ exclusiveEffective: true }) }),
    row('off', { perPerson: pp({ exclusiveEffective: false }) }),
    row('old', { perPerson: pp({}) }),
  ] });
  const assigned = name => out.split('\n\n').find(b => b.includes(`  ${name} (oauth)`)).split('\n').find(l => l.includes('Assigned:'));
  assert.equal(assigned('on'), '    Assigned: max (exclusive)');
  assert.equal(assigned('off'), '    Assigned: max');
  assert.equal(assigned('old'), '    Assigned: max (exclusive)');
});
