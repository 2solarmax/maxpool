// PER-PERSON ROUTING, terminal view (owner 2026-12-10, SC 8 and 9; TEST PLAN rows 32-35).
// The accounts table gains four columns, in the words of the task's Final Copy table:
//   Assigned to  (+ "only" when exclusive)   Used by  (+ "(borrowed)")   Next renewal   Next charge
// They are width-gated like the 5hR column, show an en dash for anything unknown (never a default
// price), read the same on every provider row, and the routing screen carries the on/off key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TUI, __tuiTest } from '../src/tui.js';
import { rememberZaiTerms } from '../src/subscription-terms.js';
import { DEFAULT_CLAUDE_PLAN } from '../src/account-manager.js';
import { claude, codex, glm, pool, byName } from './affinity-fixture.js';

const { strip, acctHeader, barLayout, barStart, personCols, personCells, nextTerm } = __tuiTest;
const WIDE = 230;                       // every column fits
const NOW = Date.now();
const FUTURE = '2999-01-14';
const PAST = '2020-01-03';
const WORDS = ['Assigned to', 'Used by', 'Next renewal', 'Next charge'];
const KEYS = ['assigned', 'usedBy', 'renewal', 'charge'];

function registryFile(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'maxpool-affinity-tui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'registry.json');
  writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

function tuiFor(m, config = {}) {
  return new TUI({ accountManager: m, config: { proxy: { port: 3456 }, ...config }, saveConfig: async () => {} });
}

/** The four cells of one row, cut at the header's own column offsets (so a column that drifts
 *  by one cell fails here, not just on someone's screen). */
function cells(tui, name, W = WIDE) {
  const idx = tui.am.accounts.findIndex(a => (a.remote ? a.remote.remoteName : a.name) === name);
  assert.ok(idx >= 0, `no row named ${name}`);
  const header = strip(acctHeader(W));
  const { bw, showBoth, showFable, showSession } = barLayout(W);
  const row = strip(tui._renderAcct(idx, bw, showBoth, showFable, showSession, W));
  const at = word => header.indexOf(word);
  assert.ok(WORDS.every(w => at(w) > 0), `header carries every word at ${W}: ${header}`);
  const cut = (from, to) => row.slice(at(from), at(to)).trim();
  return {
    row,
    assigned: cut('Assigned to', 'Used by'),
    usedBy: cut('Used by', 'Next renewal'),
    renewal: cut('Next renewal', 'Next charge'),
    charge: cut('Next charge', 'Quota'),
  };
}

// One pool with a Claude, a ChatGPT and a GLM family, each with a person and a borrower.
function people() {
  const { m } = pool([claude('c1'), claude('c2'), codex('x1'), glm('g1')], {
    settings: { c1: { assignedTo: 'p', exclusive: true } },
  });
  m.perPerson.assignments.set('c2', { person: 'q', since: NOW, lastUse: NOW });
  m.perPerson.assignments.set('x1', { person: 'r', since: NOW, lastUse: NOW });
  m.perPerson.assignments.set('g1', { person: 's', since: NOW, lastUse: NOW });
  const served = (account, ...who) => m.perPerson.served.set(account, new Map(who.map(([person, borrowed]) =>
    [person, { lastAt: NOW, borrowedAt: borrowed ? NOW : 0 }])));
  served('c1', ['p']);
  served('c2', ['q'], ['p', true]);
  served('x1', ['r'], ['q', true]);
  served('g1', ['s'], ['t', true]);
  return m;
}

// ── TEST PLAN row 32: the Final Copy words ────────────────────────────────────────────────

test('row 32: the headers are exactly the Final Copy words, once each, in this order', () => {
  const header = strip(acctHeader(WIDE));
  let last = header.indexOf('5hR');
  for (const word of WORDS) {
    assert.equal(header.split(word).length - 1, 1, `${word} appears once`);
    const at = header.indexOf(word);
    assert.ok(at > last, `${word} comes after the previous column`);
    last = at;
  }
  assert.ok(header.indexOf('Quota') > last, 'the quota bars stay last');
  assert.doesNotMatch(header, /Serving|Renews\b/, 'no word the Final Copy table did not pick');
});

test('row 32: "only" marks an exclusive account and "(borrowed)" marks a name that is not the assigned person', () => {
  const tui = tuiFor(people());
  const c1 = cells(tui, 'c1');
  assert.equal(c1.assigned, 'p only');
  assert.equal(c1.usedBy, 'p', 'the assigned person is not marked');
  const c2 = cells(tui, 'c2');
  assert.equal(c2.assigned, 'q', 'not exclusive: no marker');
  assert.equal(c2.usedBy, 'q, p (borrowed)', 'the owner first, the borrower marked');
});

test('row 32: the same words and markers on a Claude, a ChatGPT and a GLM row', () => {
  const tui = tuiFor(people());
  const owner = { c2: 'q', x1: 'r', g1: 's' };
  const borrower = { c2: 'p', x1: 'q', g1: 't' };
  for (const n of ['c2', 'x1', 'g1']) {
    const r = cells(tui, n);
    assert.equal(r.assigned, owner[n], `${n}: assigned person`);
    assert.equal(r.usedBy, `${owner[n]}, ${borrower[n]} (borrowed)`, `${n}: the borrowed marker reads the same on every provider`);
  }
});

test('row 32: a name that is not the assigned person is marked even when the status leaves the flag off', () => {
  const status = { assignedTo: 'p', exclusive: false, usedBy: [{ person: 'q', borrowed: false }, { person: 'p', borrowed: false }] };
  assert.match(strip(personCells(personCols(WIDE), status, [], NOW)), /p, q \(borrowed\)/);
});

test('row 32: a long list collapses to +N and a long name is clipped, never overflowing its cell', () => {
  const cols = personCols(WIDE);
  const used = cols.find(c => c.key === 'usedBy');
  const status = { assignedTo: 'p', usedBy: ['alice', 'bob', 'carol', 'dave', 'erin'].map(person => ({ person, borrowed: true })) };
  const text = strip(personCells([used], status, [], NOW)).trim();
  assert.match(text, /\+\d$/, 'the rest collapse to +N');
  assert.ok(text.length <= used.w, `fits its cell (${text.length} of ${used.w})`);
  const long = strip(personCells([used], { assignedTo: 'p', usedBy: [{ person: 'z'.repeat(60), borrowed: true }] }, [], NOW)).trim();
  assert.equal(long.length, used.w, 'clipped to the column');
  assert.match(long, /…/);
  assert.match(long, /\(borrowed\)$/, 'the marker survives the clip');
});

test('row 32: names from a cloud are printed without control characters', () => {
  const status = { assignedTo: 'p\u001b[31mred', usedBy: [{ person: 'q\u0007\u001b]0;x\u0007', borrowed: true }] };
  const out = personCells(personCols(WIDE), status, [], NOW);
  assert.doesNotMatch(out.replace(/\u001b\[[0-9;]*m/g, ''), /[\u0000-\u001f\u007f-\u009f]/, 'only the colour codes the TUI adds itself');
});

// ── TEST PLAN row 33: unknown renders an en dash ──────────────────────────────────────────

test('row 33: a Mac mirror row with no cloud assignment, and a Claude account with no registry entry, show an en dash', () => {
  const { m } = pool([claude('c1')]);
  m.syncRemoteMirrors({ name: 'team', url: 'http://127.0.0.1:9', key: 'k', lastOkAt: Date.now(), lastError: null, status: { accounts: [
    { name: 'cloud-old', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: {} },
    { name: 'cloud-new', type: 'oauth', accountUuid: 'U2', enabled: true, status: 'active', quota: {},
      perPerson: { assignedTo: 'p', exclusive: true, usedBy: [{ person: 'q', borrowed: true }] } },
  ] } });
  const tui = tuiFor(m);
  const old = cells(tui, 'cloud-old');
  assert.deepEqual([old.assigned, old.usedBy, old.renewal, old.charge], ['–', '–', '–', '–']);
  const cur = cells(tui, 'cloud-new');
  assert.equal(cur.assigned, 'p only', 'a mirror row takes the cloud assignment');
  assert.equal(cur.usedBy, 'q (borrowed)');
  const local = cells(tui, 'c1');
  assert.deepEqual([local.assigned, local.usedBy, local.renewal, local.charge], ['–', '–', '–', '–'], 'nobody holds it yet');
});

test('row 33: no default price is ever shown (a Claude login carries a $200 plan default)', () => {
  const m = people();
  assert.equal(DEFAULT_CLAUDE_PLAN.priceUsd, 200, 'precondition: a Claude login has a $200 default plan, which is not a billing fact');
  const tui = tuiFor(m);
  for (const n of ['c1', 'c2', 'x1', 'g1']) {
    const c = cells(tui, n);
    assert.equal(c.renewal, '–', `${n}: no date`);
    assert.equal(c.charge, '–', `${n}: no charge`);
    assert.doesNotMatch(c.row, /200|USD/, `${n}: no price anywhere`);
  }
});

test('row 33: a price without a renewal date is not a "next charge"', () => {
  const out = strip(personCells(personCols(WIDE), null, [{ price: 200, currency: 'USD', cadence: 'monthly', nextRenewal: null }], NOW));
  assert.doesNotMatch(out, /USD|200/);
  assert.equal(nextTerm([{ price: 5, nextRenewal: null }], NOW), null);
});

// ── TEST PLAN row 34: width gates ─────────────────────────────────────────────────────────

test('row 34: each column appears from its own width, in order, and below 153 the table is what it was', () => {
  const firstWidth = key => { for (let W = 80; W <= 260; W++) if (personCols(W).some(c => c.key === key)) return W; return null; };
  assert.deepEqual(KEYS.map(firstWidth), [153, 176, 193, 205]);
  for (let W = 40; W < 153; W++) {
    assert.deepEqual(personCols(W), [], `W=${W}: nothing added`);
    assert.ok(!WORDS.some(w => strip(acctHeader(W)).includes(w)), `W=${W}: no new header word`);
  }
  for (let W = 153; W <= 260; W++) {
    const keys = personCols(W).map(c => c.key);
    assert.deepEqual(keys, KEYS.slice(0, keys.length), `W=${W}: a prefix of the order`);
  }
});

test('row 34: a column costs no quota-bar width at any width', () => {
  for (let W = 133; W <= 260; W++) {
    const l = barLayout(W);
    assert.equal(l.showFable, true, `W=${W}: the Fable bar shows`);
    assert.equal(l.bw, 11, `W=${W}: bars keep their full width (${l.bw})`);
  }
  // The span a newly shown column adds is exactly its width and its gap.
  assert.equal(barStart(153) - barStart(152), 14);
  assert.equal(barStart(176) - barStart(175), 23);
  assert.equal(barStart(193) - barStart(192), 17);
  assert.equal(barStart(205) - barStart(204), 12);
});

// The lines of a full frame, cut to the terminal as the screen is.
function frameAt(tui, columns) {
  const saved = { columns: process.stdout.columns, rows: process.stdout.rows, write: process.stdout.write };
  let buf = '';
  process.stdout.columns = columns; process.stdout.rows = 30;
  process.stdout.write = s => { buf += s; return true; };
  try { tui._render(); } finally { Object.assign(process.stdout, saved); }
  return strip(buf).split(/\r?\n/);
}

test('row 34: a full frame at 80 to 230 columns has no overflow and shows only the columns that fit', () => {
  const tui = tuiFor(people());
  for (const W of [80, 100, 139, 152, 153, 176, 193, 205, 230]) {
    const lines = frameAt(tui, W);
    const rows = lines.filter(l => /^ {4}(c1|c2|x1|g1) /.test(l));
    const header = lines.find(l => /Account +Cache/.test(l));
    assert.equal(rows.length, 4, `W=${W}: one row per account`);
    for (const l of [...rows, header]) assert.ok(l.length <= W, `W=${W}: ${l.length} columns: ${l}`);
    assert.deepEqual(WORDS.filter(w => header.includes(w)), personCols(W).map(c => WORDS[KEYS.indexOf(c.key)]),
      `W=${W}: exactly the columns that fit`);
    if (personCols(W).length) assert.match(rows.find(l => l.startsWith('    c1 ')), /p only/, `W=${W}: the row carries the cell`);
  }
});

// ── TEST PLAN row 35: renewal and charge sources ──────────────────────────────────────────

test('row 35: a live GLM probe, a registry entry for Claude and for ChatGPT, and none', t => {
  const m = people();
  const g1 = byName(m, 'g1');
  rememberZaiTerms(g1, [{ status: 'VALID', actualPrice: 30, renewPrice: 28, currency: 'USD', billingCycle: 'monthly', autoRenew: true, nextRenewal: '2999-02-01' }]);
  const file = registryFile(t, [
    { vendor: 'claude', account: 'c1', subscriptions: [{ price: 200, currency: 'usd', cycle: 'monthly', next_renew: FUTURE }] },
    { vendor: 'codex', account: 'x1', subscriptions: [{ price: 100, currency: 'EUR', cycle: 'monthly', next_renew: '2999-03-09' }] },
  ]);
  const tui = tuiFor(m, { ui: { subscriptionRegistries: [{ file }] } });
  const c1 = cells(tui, 'c1'), x1 = cells(tui, 'x1'), g = cells(tui, 'g1'), none = cells(tui, 'c2');
  assert.deepEqual([c1.renewal, c1.charge], [FUTURE, 'USD 200'], 'Claude from the registry file');
  assert.deepEqual([x1.renewal, x1.charge], ['2999-03-09', 'EUR 100'], 'ChatGPT from the registry file');
  assert.deepEqual([g.renewal, g.charge], ['2999-02-01', 'USD 28'], 'GLM from the live probe: the renew price');
  assert.deepEqual([none.renewal, none.charge], ['–', '–'], 'nothing known: an en dash');
});

test('row 35: a registry entry fills a GLM row when there is no live probe', t => {
  const m = people();
  const file = registryFile(t, [{ vendor: 'glm', maxpool_account: 'g1', subscriptions: [{ price: 30, currency: 'USD', next_renew: FUTURE }] }]);
  const g = cells(tuiFor(m, { ui: { subscriptionRegistries: [{ file }] } }), 'g1');
  assert.deepEqual([g.renewal, g.charge], [FUTURE, 'USD 30']);
});

test('row 35: a past renewal date is marked stale, today and later are not', t => {
  const m = people();
  const today = new Date().toISOString().slice(0, 10);
  const file = registryFile(t, [
    { vendor: 'claude', account: 'c1', subscriptions: [{ price: 200, currency: 'USD', next_renew: PAST }] },
    { vendor: 'claude', account: 'c2', subscriptions: [{ price: 200, currency: 'USD', next_renew: today }] },
    { vendor: 'codex', account: 'x1', subscriptions: [{ price: 100, currency: 'USD', next_renew: FUTURE }] },
  ]);
  const tui = tuiFor(m, { ui: { subscriptionRegistries: [{ file }] } });
  assert.equal(cells(tui, 'c1').renewal, `${PAST} stale`);
  assert.equal(cells(tui, 'c2').renewal, today, 'a renewal due today is not stale yet');
  assert.equal(cells(tui, 'x1').renewal, FUTURE);
  // The stale date is greyed, like every other stale reading on the row.
  const raw = personCells(personCols(WIDE), null, [{ price: 200, currency: 'USD', nextRenewal: PAST }], NOW);
  assert.match(raw, /\u001b\[90m2020-01-03 stale/);
});

test('row 35: with several subscriptions the soonest date still ahead wins; all past shows the latest, stale', () => {
  const terms = [
    { price: 10, currency: 'USD', nextRenewal: '2999-05-01' },
    { price: 20, currency: 'USD', nextRenewal: '2999-04-01' },
    { price: 30, currency: 'USD', nextRenewal: PAST },
  ];
  assert.deepEqual(nextTerm(terms, NOW), { term: terms[1], stale: false });
  const past = [{ price: 1, nextRenewal: '2020-01-01' }, { price: 2, nextRenewal: '2021-01-01' }];
  assert.deepEqual(nextTerm(past, NOW), { term: past[1], stale: true });
});

test('row 35: a mirror row reads the registry scoped to its own link, never a plan the cloud reports', t => {
  const { m } = pool([]);
  m.syncRemoteMirrors({ name: 'team', url: 'http://127.0.0.1:9', key: 'k', lastOkAt: Date.now(), lastError: null, status: { accounts: [
    { name: 'cloud-a', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: {}, plan: { priceUsd: 999, cadence: 'monthly' } },
  ] } });
  const file = registryFile(t, [{ vendor: 'claude', account: 'cloud-a', subscriptions: [{ price: 90, currency: 'USD', next_renew: FUTURE }] }]);
  const unscoped = cells(tuiFor(m, { ui: { subscriptionRegistries: [{ file }] } }), 'cloud-a');
  assert.deepEqual([unscoped.renewal, unscoped.charge], ['–', '–'], 'a local registry entry is not a cloud account\'s');
  const scoped = cells(tuiFor(m, { ui: { subscriptionRegistries: [{ file, pool: 'team' }] } }), 'cloud-a');
  assert.deepEqual([scoped.renewal, scoped.charge], [FUTURE, 'USD 90']);
});

// ── The switch: header line and the routing-screen key ────────────────────────────────────

function wired(perPerson) {
  const { m, cfg } = pool([claude('c1')], { perPerson });
  const config = { proxy: { port: 3456 }, routing: cfg.routing };
  // The router reads the live config object the TUI writes, as the server wires it.
  m.setPerPersonSource({ getConfig: () => config.routing?.perPerson });
  const tui = new TUI({ accountManager: m, config, saveConfig: async () => {} });
  return { tui, cfg, config, m };
}

test('the header names the switch only while it is off, and still shows whole at 80 columns', () => {
  const on = wired({ enabled: true });
  const off = wired({ enabled: false });
  for (const W of [80, 100, 140]) {
    assert.ok(!frameAt(on.tui, W).some(l => l.includes('Per-person routing off')), `W=${W}: on says nothing`);
    assert.ok(frameAt(off.tui, W).some(l => l.includes('Per-person routing off')), `W=${W}: off is named in full`);
  }
});

test('the key e on the routing screen flips the switch, saves it, and the screen follows', async () => {
  const { tui, m, config } = wired({ enabled: true });
  const saved = [];
  tui.saveConfig = async c => { saved.push(c.routing.perPerson.enabled); };
  tui.mode = 'routing';
  tui._key('e');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(saved, [false], 'the new value went through saveConfig');
  assert.equal(config.routing.perPerson.enabled, false);
  assert.equal(m.perPerson.config().enabled, false, 'the router reads the same switch, so the next pick follows');
  const headerLine = lines => lines.find(l => l.startsWith(' Routing ')) || '';
  const lines = frameAt(tui, 100);
  assert.match(headerLine(lines), /Per-person routing off/);
  assert.match(lines.join('\n'), /e Per-person routing\s+off/, 'the routing screen shows the state beside the key');
  tui._key('E');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(saved, [false, true]);
  assert.doesNotMatch(headerLine(frameAt(tui, 100)), /Per-person routing off/);
});

test('the key is in the help text: the routing detail names it at 80 columns and the controls line carries it', () => {
  const { tui } = wired({ enabled: true });
  tui.mode = 'routing';
  const detail = tui._renderRoutingDetail(80).map(strip);
  const line = detail.find(l => l.includes('Per-person routing'));
  assert.ok(line, detail.join('\n'));
  assert.match(line, /^ e Per-person routing\s+on/);
  assert.ok(line.length <= 80, `fits 80 columns (${line.length})`);
  assert.match(strip(tui._renderFooter()), /e Per-person: on/);
});

// TUI-01: on a Mac linked to a team pool, `e` is THIS pool's switch; the team pool has its
// own, reported by it and set on its host. The screen and the log say which is which.
function linkedTo(tui, teamEnabled) {
  const status = teamEnabled === undefined ? { accounts: [] } : { accounts: [], perPerson: { enabled: teamEnabled } };
  tui.am.poolLinks = [{ name: 'team', url: 'http://127.0.0.1:9', status, lastOkAt: Date.now(), lastError: null }];
}

test('TUI-01: linked to a team pool, the header and the routing screen tell this pool\'s switch from the team pool\'s', () => {
  const headerLine = lines => lines.find(l => l.startsWith(' Routing ')) || '';
  const { tui } = wired({ enabled: true });
  linkedTo(tui, false);
  assert.match(headerLine(frameAt(tui, 140)), /Per-person routing off \(team pool\)/, 'the team pool\'s switch, as it reports it');
  tui.mode = 'routing';
  const detail = tui._renderRoutingDetail(100).map(strip);
  assert.ok(detail.some(l => /^ e Per-person routing\s+on — this pool$/.test(l)), detail.join('\n'));
  assert.ok(detail.some(l => /^ {3}Team pool team: off — set on its host: maxpool per-person on\|off$/.test(l)), detail.join('\n'));

  const local = wired({ enabled: false });
  linkedTo(local.tui, true);
  assert.match(headerLine(frameAt(local.tui, 140)), /Per-person routing off \(this pool\)/);
  linkedTo(local.tui, undefined);
  local.tui.mode = 'routing';
  assert.ok(local.tui._renderRoutingDetail(100).map(strip).some(l => /Team pool team: not reported/.test(l)), 'an older team pool reports nothing');
});

test('TUI-01: e on a linked Mac changes only this pool, and its log line says the team pool keeps its own', async () => {
  const { tui, m, config } = wired({ enabled: true });
  linkedTo(tui, true);
  const logs = [];
  tui._addLog = l => logs.push(l);
  tui.mode = 'routing';
  tui._key('e');
  await new Promise(r => setImmediate(r));
  assert.equal(config.routing.perPerson.enabled, false);
  assert.equal(m.perPerson.config().enabled, false);
  assert.equal(tui.am.poolLinks[0].status.perPerson.enabled, true, 'the team pool\'s switch is not touched');
  assert.deepEqual(logs, ['Per-person routing off on this pool. Team pool team: on (set on its host)']);
});

test('a failed save leaves the switch and the screen as they were', async () => {
  const { tui, config } = wired({ enabled: true });
  tui.saveConfig = async () => { throw new Error('disk full'); };
  tui.mode = 'routing';
  tui._key('e');
  await new Promise(r => setImmediate(r));
  assert.equal(config.routing.perPerson.enabled, true);
  const lines = frameAt(tui, 100);
  assert.doesNotMatch(lines.find(l => l.startsWith(' Routing ')) || '', /Per-person routing off/);
  assert.ok(lines.some(l => /Could not save: disk full/.test(l)), 'the failure is said on screen');
});
