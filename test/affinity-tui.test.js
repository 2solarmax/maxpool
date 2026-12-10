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
import { AccountManager, DEFAULT_CLAUDE_PLAN } from '../src/account-manager.js';
import { claude, codex, glm, pool, byName } from './affinity-fixture.js';

const { strip, acctHeader, barLayout, personCols, personCells, nextTerm, fitLine } = __tuiTest;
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

// ── TEST PLAN row 34: width, owner ruling 2026-12-10 (b) ──────────────────────────────────
// The four columns sit in the main view. They take their room from the quota bars (the bars
// keep their count and shrink to BAR_MIN_W) and are dropped in reverse order where even that is
// not enough. First width of each column, with and without a session reading in the pool.
const MIN_BAR = 5;
const FIRST_WITH_SESSION = [118, 158, 175, 187];
const FIRST_NO_SESSION = [107, 147, 164, 176];
const barCount = l => Number(l.showSession) + Number(l.showBoth) + Number(l.showFable);

test('row 34: each column appears from the width its bars can spare, in order, and none at 80 columns', () => {
  const firstWidth = (key, session) => { for (let W = 60; W <= 260; W++) if (personCols(W, session).some(c => c.key === key)) return W; return null; };
  assert.deepEqual(KEYS.map(k => firstWidth(k, true)), FIRST_WITH_SESSION);
  assert.deepEqual(KEYS.map(k => firstWidth(k, false)), FIRST_NO_SESSION);
  for (const session of [true, false]) {
    for (let W = 40; W <= 260; W++) {
      const l = barLayout(W, session);
      const keys = l.cols.map(c => c.key);
      assert.deepEqual(keys, KEYS.slice(0, keys.length), `W=${W}: a prefix of the order`);
      assert.deepEqual(personCols(W, session), l.cols);
    }
  }
  for (const session of [true, false]) {
    assert.deepEqual(personCols(80, session), [], 'at 80 columns the table is exactly what it was');
    assert.ok(!WORDS.some(w => strip(acctHeader(80, personCols(80, session))).includes(w)), 'no new header word at 80');
  }
  assert.deepEqual(barLayout(80), { showSession: true, showBoth: true, showFable: false, bw: MIN_BAR, cols: [], start: 79 });
});

test('row 34: bars keep their count and shrink to their minimum first; a column is dropped only where that is not enough', () => {
  for (const session of [true, false]) {
    for (let W = 70; W <= 260; W++) {
      const l = barLayout(W, session);
      // The Fable bar joins where it always did (127 with a session reading, 112 without).
      assert.equal(l.showFable, W >= (session ? 127 : 112), `W=${W}: the Fable bar is not traded for a column`);
      if (!l.cols.length) continue;
      assert.ok(l.bw >= MIN_BAR, `W=${W}: bars never below the minimum (${l.bw})`);
      const bars = barCount(l);
      const end = l.start + bars * l.bw + (bars - 1) * 6;
      assert.ok(end <= W, `W=${W}: the bars end inside the screen (${end})`);
      if (l.cols.length < PERSON_KEYS_N) {
        const next = __tuiTest.personCols(260).concat([])[l.cols.length];
        assert.ok(l.start + next.w + 1 + bars * MIN_BAR + (bars - 1) * 6 > W, `W=${W}: ${next.key} would push a bar under the minimum`);
      }
    }
  }
});
const PERSON_KEYS_N = KEYS.length;

// The lines of a full frame, cut to the terminal as the screen is.
function frameAt(tui, columns) {
  const saved = { columns: process.stdout.columns, rows: process.stdout.rows, write: process.stdout.write };
  let buf = '';
  process.stdout.columns = columns; process.stdout.rows = 30;
  process.stdout.write = s => { buf += s; return true; };
  try { tui._render(); } finally { Object.assign(process.stdout, saved); }
  return strip(buf).split(/\r?\n/);
}
const { cellWidth } = __tuiTest;
const rowsOf = lines => lines.filter(l => /^ {4}(c1|c2|x1|g1) /.test(l));
const headerOf = lines => lines.find(l => /Account +Cache/.test(l));
/** Cell offset of the first quota-bar label of an OAuth row. */
const barAt = row => { const m = /(?:Fbl|Ses|Wk|Tok|Req) /.exec(row.slice(60)); return m ? cellWidth(row.slice(0, 60 + m.index)) : -1; };
const withSession = m => { for (const a of m.accounts) if (a.type === 'oauth' && a.provider !== 'codex') a.quota = { ...a.quota, unified5h: 0.2, unified7d: 0.3, unified5hReset: NOW + 3600_000, unified7dReset: NOW + 3 * 86400_000 }; return m; };

test('row 34: frames at every threshold, one either side, with and without session readings, hold together', () => {
  for (const session of [true, false]) {
    const first = session ? FIRST_WITH_SESSION : FIRST_NO_SESSION;
    const widths = new Set([80, 100, 120, 139, 140, 230]);
    for (const f of first) { widths.add(f - 1); widths.add(f); widths.add(f + 1); }
    const m = people();
    if (session) withSession(m);
    const tui = tuiFor(m);
    for (const W of [...widths].sort((x, y) => x - y)) {
      const lines = frameAt(tui, W);
      const rows = rowsOf(lines);
      const header = headerOf(lines);
      assert.equal(rows.length, 4, `W=${W}: one row per account`);
      for (const l of [...rows, header]) assert.ok(cellWidth(l) <= W, `W=${W}: ${cellWidth(l)} cells: ${l}`);
      const shown = personCols(W, session);
      assert.deepEqual(WORDS.filter(w => header.includes(w)), shown.map(c => WORDS[KEYS.indexOf(c.key)]), `W=${W}: exactly the columns that fit`);
      if (shown.length) assert.match(rows.find(l => l.startsWith('    c1 ')), /p only/, `W=${W}: the row carries the cell`);
      // Bars start where the header's Quota group starts, on every OAuth row (cells, not characters).
      const quotaAt = cellWidth(header.slice(0, header.indexOf('Quota')));
      for (const n of ['c1', 'c2']) assert.equal(barAt(rows.find(l => l.startsWith(`    ${n} `))), quotaAt, `W=${W} ${n}: bars start under their header`);
    }
  }
});

test('TUI-08: a "needs login" note survives the new columns; a column that would take its room is dropped instead', () => {
  const build = (login) => {
    const m = withSession(people());
    if (login) { const c2 = byName(m, 'c2'); c2.enabled = false; c2.refreshDead = true; }
    return tuiFor(m);
  };
  const c2Row = lines => rowsOf(lines).find(l => l.startsWith('    c2 '));
  // 155: the row had 16 cells to spare after its bars; the first column still fits next to the note.
  const at155 = frameAt(build(true), 155);
  assert.match(c2Row(at155), /needs login/, `the note stays whole: ${c2Row(at155)}`);
  assert.match(headerOf(at155), /Assigned to/, 'the column is still there, bars narrower');
  // 165: room for Used by only by cutting the note; the note wins and the column is dropped.
  const noted = frameAt(build(true), 165);
  assert.match(c2Row(noted), /needs login/);
  assert.doesNotMatch(headerOf(noted), /Used by/, 'Used by gives way to the note');
  assert.match(headerOf(frameAt(build(false), 165)), /Used by/, 'with nothing to protect the column shows');
  // A disabled provider row says it too ("no sub" rides on the same tags).
  assert.equal(__tuiTest.protectedNoteWidth(build(true).am, build(true).am.accounts), 2 + cellWidth('needs login'));
});

test('TUI-09: wide labels are measured in terminal cells, so every quota bar still lines up', () => {
  const { m } = pool([claude('c1'), claude('c2'), claude('山田太郎w3')], { settings: { c1: { assignedTo: '山田太郎', exclusive: true } } });
  m.perPerson.assignments.set('c2', { person: 'bob😀', since: NOW, lastUse: NOW });
  m.perPerson.served.set('c2', new Map([['bob😀', { lastAt: NOW, borrowedAt: 0 }], ['山田太郎', { lastAt: NOW, borrowedAt: NOW }]]));
  withSession(m);
  const tui = tuiFor(m);
  for (const W of [160, 176, 200, 230]) {
    const lines = frameAt(tui, W);
    const header = headerOf(lines);
    const quotaAt = cellWidth(header.slice(0, header.indexOf('Quota')));
    const rows = lines.filter(l => /^ {4}(c[12]|山田太郎w3) /.test(l));
    assert.equal(rows.length, 3, 'a wide ACCOUNT name too');
    for (const row of rows) {
      assert.ok(cellWidth(row) <= W, `W=${W}: ${cellWidth(row)} cells`);
      assert.equal(barAt(row), quotaAt, `W=${W}: the bar starts where the header says, after a wide label: ${row}`);
    }
    assert.match(rows.find(l => l.startsWith('    c1 ')), /山田太郎 only/);
  }
  // The cell measure itself: wide, combining, emoji sequences, plain.
  assert.deepEqual(['abc', '山田', 'é', '😀', '👨‍👩‍👧', 'áb'].map(cellWidth), [3, 4, 1, 2, 2, 2]);
  const cut = strip(fitLine('山田太郎x', 5));
  assert.equal(cellWidth(cut), 5, `a wide character that does not fit is not split: ${JSON.stringify(cut)}`);
  assert.ok(!cut.includes('郎'));
});

test('TUI-08: when the row is too wide the text in front of a protected note gives way, never the note', () => {
  const { joinTails } = __tuiTest;
  const head = ' head';
  const tails = [['  Cap 50% weekly policy text', false], ['  needs login', true], ['  Fable maxed', false]];
  assert.equal(strip(joinTails(head, tails, 40)), ' head  needs login  Fable maxed');
  assert.equal(strip(joinTails(head, tails, 80)), ' head  Cap 50% weekly policy text  needs login  Fable maxed', 'with room nothing is dropped');
  assert.equal(strip(joinTails(head, [['  a', false], ['  b', false]], 6)), ' head  a  b', 'no protected note: the screen cuts the line as before');
});

test('TUI-06: a long owner or borrower never makes a real borrower disappear from "Used by"', () => {
  const w = 22;
  const cell = status => strip(__tuiTest.usedByCell(status, w));
  const long = 'a'.repeat(40);
  const ownerAndBorrower = cell({ assignedTo: long, usedBy: [{ person: long, borrowed: false }, { person: 'q', borrowed: true }] });
  assert.equal(cellWidth(ownerAndBorrower), w);
  assert.match(ownerAndBorrower, /…/, 'the long name is clipped');
  assert.match(ownerAndBorrower, /\+1\s*$/, `the other person is still counted: ${ownerAndBorrower}`);
  const longBorrower = cell({ assignedTo: 'p', usedBy: [{ person: 'z'.repeat(40), borrowed: true }, { person: 'q', borrowed: true }, { person: 'r', borrowed: true }] });
  assert.match(longBorrower, /\(borrowed\)/, 'the marker stays on the clipped name');
  assert.match(longBorrower, /\+2\s*$/, `two more people: ${longBorrower}`);
  const single = cell({ assignedTo: 'p', usedBy: [{ person: 'y'.repeat(40), borrowed: false }] });
  assert.doesNotMatch(single, /\+\d/, 'one person alone has no suffix');
  assert.equal(cellWidth(single), w);
  const wide = cell({ assignedTo: 'p', usedBy: [{ person: '山'.repeat(20), borrowed: true }, { person: 'q', borrowed: true }] });
  assert.equal(cellWidth(wide), w, 'a wide name is clipped by cells');
  assert.match(wide, /\+1\s*$/);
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

// TUI-04: the approved OFF label is reserved before the manual preference is fitted.
test('TUI-04: in manual-preference mode the switch label is whole at 80 columns; the preference gives way', () => {
  const { tui, m } = wired({ enabled: false });
  m.routingMode = 'preferred';
  m.preferredAccountName = 'the-preferred-account@example.org';
  const headerLine = lines => lines.find(l => l.startsWith(' Routing ')) || '';
  const at80 = headerLine(frameAt(tui, 80));
  assert.ok(at80.includes('Per-person routing off (this pool)') || at80.includes('Per-person routing off'), `the label is whole: ${at80}`);
  assert.ok(at80.includes('Per-person routing off'), at80);
  assert.match(at80, /Manual preference: the-/, 'the preference is still named, shortened');
  assert.doesNotMatch(at80, /\(automatic failover\)/, 'the failover note is what went first');
  const wide = headerLine(frameAt(tui, 160));
  assert.match(wide, /Manual preference: the-preferred-account@example\.org \(automatic failover\)\s+·\s+Per-person routing off/, 'with room nothing is cut');
  // With the switch on there is no label to reserve for, so the preference keeps today's text.
  const on = wired({ enabled: true });
  on.m.routingMode = 'preferred';
  on.m.preferredAccountName = 'the-preferred-account@example.org';
  assert.match(headerLine(frameAt(on.tui, 80)), /Manual preference: the-preferred-account@example\.org \(automatic failov/, 'today\'s text, cut by the screen only');
});

// TUI-07: the cell says "only" when routing enforces it, the same answer selection gives.
test('TUI-07: "only" follows what routing enforces: switch on, switch off, family out of scope', () => {
  const { m, cfg } = pool([claude('c1'), codex('x1')], { settings: { c1: { assignedTo: 'p', exclusive: true }, x1: { assignedTo: 'q', exclusive: true } } });
  const c1 = byName(m, 'c1'), x1 = byName(m, 'x1');
  const tui = tuiFor(m);
  const only = name => cells(tui, name).assigned.endsWith('only');
  const keepsOut = a => m.perPerson.excludes(a, { caller: 'zz' });
  const answer = a => ({ label: only(a.name), selection: keepsOut(a), configured: m.perPerson.accountStatus(a).exclusive });
  assert.deepEqual(answer(c1), { label: true, selection: true, configured: true }, 'on: both say exclusive');
  cfg.routing.perPerson.families = ['codex'];
  assert.deepEqual(answer(c1), { label: false, selection: false, configured: true }, 'Claude out of scope: it is open to everyone, and says so');
  assert.deepEqual(answer(x1), { label: true, selection: true, configured: true }, 'ChatGPT in scope');
  cfg.routing.perPerson.families = ['anthropic', 'codex', 'zai'];
  cfg.routing.perPerson.enabled = false;
  assert.deepEqual(answer(c1), { label: false, selection: false, configured: true }, 'off: nothing is exclusive');
  assert.equal(m.perPerson.accountStatus(c1).exclusiveEffective, false);
  assert.equal(m.perPerson.accountStatus(c1).exclusive, true, 'the configured intent is still reported');
});

// TUI-05: a mirror whose link is down shows no roster; it comes back with the link.
test('TUI-05: an offline cloud row drops its "used by" roster and takes it back when the link recovers', () => {
  const { m } = pool([claude('c1')]);
  const link = { name: 'team', url: 'http://127.0.0.1:9', key: 'k', lastOkAt: Date.now(), lastError: null, status: { accounts: [
    { name: 'cloud-a', type: 'oauth', accountUuid: 'U1', enabled: true, status: 'active', quota: {},
      perPerson: { assignedTo: 'p', exclusive: false, exclusiveEffective: false, usedBy: [{ person: 'p', borrowed: false }, { person: 'q', borrowed: true }] } },
  ] } };
  m.syncRemoteMirrors(link);
  const tui = tuiFor(m);
  assert.equal(cells(tui, 'cloud-a').usedBy, 'p, q (borrowed)');
  // The link has been down for more than ten minutes: the roster read at the last poll is gone.
  link.lastError = 'connect ECONNREFUSED';
  link.lastOkAt = Date.now() - 11 * 60_000;
  m.syncRemoteMirrors(link);
  const down = cells(tui, 'cloud-a');
  assert.equal(down.usedBy, '–', 'no roster while the cloud cannot be asked');
  assert.equal(down.assigned, 'p', 'who the row belongs to is configuration and stays');
  // Recovered: the next poll repopulates it.
  link.lastError = null;
  link.lastOkAt = Date.now();
  m.syncRemoteMirrors(link);
  assert.equal(cells(tui, 'cloud-a').usedBy, 'p, q (borrowed)');
  // A cloud that says its exclusive flag is not enforced is believed.
  link.status.accounts[0].perPerson = { assignedTo: 'p', exclusive: true, exclusiveEffective: false, usedBy: [] };
  m.syncRemoteMirrors(link);
  assert.equal(cells(tui, 'cloud-a').assigned, 'p');
  link.status.accounts[0].perPerson = { assignedTo: 'p', exclusive: true, exclusiveEffective: true, usedBy: [] };
  m.syncRemoteMirrors(link);
  assert.equal(cells(tui, 'cloud-a').assigned, 'p only');
});

// tests-F9: the footer of the routing screen keeps its old controls whole.
test('tests-F9: with provider and peak controls in the footer, `w` and `Esc Back` stay whole where the old footer fit', () => {
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'glm one', type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'] },
  ], 0.90, { providers: { zai: { peakWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], startMin: 0, endMin: 1440 }], peakTimezone: 'UTC', peakCap: 0.5 } } });
  am.setPerPersonSource({ getConfig: () => ({ enabled: true }) });
  const config = { proxy: { port: 3456 } };
  const tui = new TUI({ accountManager: am, config, saveConfig: async () => {} });
  tui.mode = 'routing';
  const footerAt = W => frameAt(tui, W).filter(l => /Routing: /.test(l)).pop().replace(/\u001b\[\?25[lh]/g, '');
  // The footer as it was before the switch joined it: its width is where the old controls just fit.
  const oldWidth = cellWidth(footerAt(260).replace(/ {2}e Per-person: on/, '').trimEnd());
  const tightFrame = frameAt(tui, oldWidth + 1);
  const tight = tightFrame.filter(l => /Routing: /.test(l)).pop().replace(/\u001b\[\?25[lh]/g, '');
  assert.match(tight, /w score:\S+\s+Esc Back\s*$/, `the old controls are whole: ${tight}`);
  assert.ok(!/Per-person: /.test(tight), 'the duplicate gives way (the routing detail above carries the full line)');
  assert.ok(tightFrame.some(l => /e Per-person routing\s+on/.test(l)), "the switch is still on screen, in the detail");
  // Room to spare: the footer carries it too.
  assert.match(footerAt(230), /e Per-person: on.*Esc Back/);
});
