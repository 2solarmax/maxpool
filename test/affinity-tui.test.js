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
import { rememberZaiTerms, subscriptionTermsFor } from '../src/subscription-terms.js';
import { AccountManager, DEFAULT_CLAUDE_PLAN } from '../src/account-manager.js';
import { claude, codex, glm, pool, byName } from './affinity-fixture.js';

const { strip, acctHeader, barLayout, personCols, personCells, nextTerm, endingTerm, renewalCell, chargeCell, fitLine, show5hColumn } = __tuiTest;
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
// keep their count and shrink to their minimum) and are dropped in reverse order where even that
// is not enough. First width of each column, with and without a session reading in the pool.
// The bars' minimum is 5, or 9 where the Fable bar is on (FABLE_BAR): a narrower Fable bar
// loses its used percentage, so from 127 with a session reading (112 without) a column needs
// the bars at 9, and each one starts 8 to 12 columns later than it did at 5.
const MIN_BAR = 5;
const FABLE_BAR = 9;
const FIRST_WITH_SESSION = [118, 170, 187, 199];
const FIRST_NO_SESSION = [107, 155, 172, 184];
const barCount = l => Number(l.showSession) + Number(l.showBoth) + Number(l.showFable);
/** The smallest a bar may be in this layout: 9 with the Fable bar on, else 5. */
const barMin = l => (l.showFable ? FABLE_BAR : MIN_BAR);
const range = (a, b) => { const r = []; for (let W = a; W <= b; W++) r.push(W); return r; };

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
      // With the Fable bar on no bar goes under 9, whatever columns are shown: a narrower Fable
      // bar prints its reset date and drops the used percentage.
      if (l.showFable) assert.ok(l.bw >= FABLE_BAR, `W=${W}: bars are ${l.bw} wide with the Fable bar on`);
      if (!l.cols.length) continue;
      assert.ok(l.bw >= barMin(l), `W=${W}: bars never below the minimum for this layout (${l.bw})`);
      const bars = barCount(l);
      const end = l.start + bars * l.bw + (bars - 1) * 6;
      assert.ok(end <= W, `W=${W}: the bars end inside the screen (${end})`);
      if (l.cols.length < PERSON_KEYS_N) {
        const next = __tuiTest.personCols(260).concat([])[l.cols.length];
        assert.ok(l.start + next.w + 1 + bars * barMin(l) + (bars - 1) * 6 > W, `W=${W}: ${next.key} would push a bar under its minimum (${barMin(l)})`);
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
  // 160: the row had room to spare after its 9-wide bars; the first column still fits next to the note.
  // (155 before the bars' 9 minimum with the Fable bar on: the bars can no longer narrow to 5 for it.)
  const at160 = frameAt(build(true), 160);
  assert.match(c2Row(at160), /needs login/, `the note stays whole: ${c2Row(at160)}`);
  assert.match(headerOf(at160), /Assigned to/, 'the column is still there, bars narrower');
  assert.equal(barLayout(160, true, 13).bw, FABLE_BAR, 'as narrow as the bars go with the Fable bar on');
  // 157: room for the note only by dropping the first column; the note wins and the column is dropped.
  const noted = frameAt(build(true), 157);
  assert.match(c2Row(noted), /needs login/);
  assert.doesNotMatch(headerOf(noted), /Assigned to/, 'Assigned to gives way to the note');
  assert.match(headerOf(frameAt(build(false), 157)), /Assigned to/, 'with nothing to protect the column shows');
  // 170: room for Used by only by cutting the note; the note wins and the column is dropped.
  const at170 = frameAt(build(true), 170);
  assert.match(c2Row(at170), /needs login/);
  assert.doesNotMatch(headerOf(at170), /Used by/, 'Used by gives way to the note');
  assert.match(headerOf(frameAt(build(false), 170)), /Used by/, 'with nothing to protect the column shows');
  // A disabled provider row says it too ("no sub" rides on the same tags).
  assert.equal(__tuiTest.protectedNoteWidth(build(true).am, build(true).am.accounts), 2 + cellWidth('needs login'));
});

// A pool where c1's Fable week is MAXED (100%) and c2's is at 42%, every Claude row with a session
// reading: the widest percentage the Fable bar has to carry, beside a two-digit one.
function fablePool() {
  const { m, cfg } = pool([claude('c1'), claude('c2')], { settings: { c1: { assignedTo: 'p', exclusive: true } } });
  withSession(m);
  const DAY = 86400_000;
  byName(m, 'c1').quota = { ...byName(m, 'c1').quota, scopedWeekly: { fable: { utilization: 1, isActive: true, resetAt: NOW + 3 * DAY } } };
  byName(m, 'c2').quota = { ...byName(m, 'c2').quota, scopedWeekly: { fable: { utilization: 0.42, isActive: true, resetAt: NOW + 3 * DAY } } };
  return { m, cfg };
}
/** The Fable bar's own text on a row: the `bw` cells after "Fbl ". The label is centred in the bar. */
const fableCell = (row, bw) => { const i = row.indexOf('Fbl '); return i < 0 ? null : row.slice(i + 4, i + 4 + bw); };
const c1Row = lines => lines.find(l => l.startsWith('    c1 '));

test('a maxed Fable week keeps "100%" in its bar at every width that shows the bar, the 127 frame included', () => {
  const tui = tuiFor(fablePool().m);
  // 127 to 260 is every width with the Fable bar and a session reading, each frame painted once
  // (the renderer skips a frame identical to the last one). Before the 9 minimum the bar read
  // "3d" at 129-131, 158-160, 175-177 and 187-189, and dropped "100%" at 6 and 7 wide.
  for (let W = 127; W <= 260; W++) {
    const { bw, showFable } = barLayout(W, true);
    const lines = frameAt(tui, W);
    const rows = rowsOf(lines);
    assert.equal(rows.length, 2, `W=${W}: one line per account`);
    const [c1, c2] = [c1Row(lines), lines.find(l => l.startsWith('    c2 '))];
    const cell = fableCell(c1, bw);
    assert.ok(showFable, `W=${W}: the Fable bar is on`);
    assert.equal(cellWidth(cell), bw, `W=${W}: the bar is its laid-out width`);
    assert.equal(cell.trim(), '100% 3d', `W=${W}: the maxed week reads "${cell}"`);
    assert.equal(fableCell(c2, bw).trim(), '42% 3d', `W=${W}: 42% keeps its percentage`);
    for (const l of rows) assert.ok(cellWidth(l) <= W, `W=${W}: ${cellWidth(l)} cells: ${l}`);
    // The frame the Fable bar was born at: three bars, 9 wide, both percentages readable.
    if (W === 127) {
      assert.match(c1, /Fbl\s+100% 3d\s+Ses\s+20% 1h\s+Wk\s+30% 3d/, `127: ${c1}`);
      assert.match(c2, /Fbl\s+42% 3d\s+Ses\s+20% 1h\s+Wk\s+30% 3d/, `127: ${c2}`);
      assert.match(headerOf(lines), /Quota/, '127: the bars sit under their header');
    }
  }
});

test('as the terminal widens no person column leaves again and no bar narrows beside the same columns', () => {
  for (const session of [true, false]) {
    let prev = barLayout(40, session);
    for (let W = 41; W <= 260; W++) {
      const l = barLayout(W, session);
      const before = prev.cols.map(c => c.key), now = l.cols.map(c => c.key);
      // The one dip is where the Fable bar joins: it needs the bars at 9, and "Assigned to",
      // shown from 118 (107 without) at 5, does not fit beside it until 147 (136).
      const fableJoin = l.showFable && !prev.showFable;
      assert.ok(now.length >= before.length || fableJoin, `W=${W} session=${session}: columns went from [${before}] to [${now}]`);
      // When a column is dropped it is the last one shown: what remains is the same order.
      if (now.length < before.length) assert.deepEqual(before.slice(0, now.length), now, `W=${W} session=${session}: a suffix is dropped, never a middle column`);
      // Beside the same columns the bar never narrows, except where the 5hR column takes its six
      // cells (139, its own width rule, not a person column).
      const fiveHourStep = show5hColumn(W) && !show5hColumn(W - 1);
      if (before.length === now.length && !fiveHourStep) assert.ok(l.bw >= prev.bw, `W=${W}: the bar narrowed ${prev.bw} to ${l.bw}`);
      assert.ok(!(prev.showFable && !l.showFable), `W=${W}: the Fable bar left`);
      prev = l;
    }
  }
  // The one dip, named: "Assigned to" is shown from 118, leaves when the Fable bar joins at 127,
  // and is back from 147 (107, 112 and 126 without a session reading). No other column ever
  // leaves once it has appeared, and nothing else may: before the 9 minimum the bars squeezed
  // to 5 and 6 to keep every column, and the Fable bar lost its percentage.
  for (const session of [true, false]) {
    const first = session ? FIRST_WITH_SESSION : FIRST_NO_SESSION;
    const dip = session ? [127, 146] : [112, 125];
    for (let i = 0; i < KEYS.length; i++) {
      const goneAgain = [];
      for (let W = first[i]; W <= 260; W++) if (!personCols(W, session).some(c => c.key === KEYS[i])) goneAgain.push(W);
      assert.deepEqual(goneAgain, i === 0 ? range(dip[0], dip[1]) : [], `${KEYS[i]} session=${session}: gone again at ${goneAgain.join(',')}`);
    }
    // Inside the dip the bars are the reason: 9 wide, the narrowest that still shows a percentage.
    assert.equal(barLayout(dip[0], session).bw, FABLE_BAR, `${dip[0]}: bars at 9 with no person column`);
    assert.deepEqual(personCols(dip[0], session), [], `${dip[0]}: no person column beside them`);
    assert.ok(personCols(dip[1] + 1, session).some(c => c.key === 'assigned'), `${dip[1] + 1}: the column is back`);
  }
});

test('an unresolved owner is never an assignee, never a second line, and its note is whole or absent', () => {
  const { m, cfg } = pool([claude('c1'), claude('c2')], { settings: { c1: { assignedTo: 'typo', exclusive: true } } });
  const tui = tuiFor(m);
  let shownAt = [];
  for (let W = 40; W <= 260; W++) {
    const lines = frameAt(tui, W);
    const rows = lines.filter(l => /^ {4}c\d /.test(l));
    assert.equal(rows.length, 2, `W=${W}: one line per account`);
    assert.ok(lines.every(l => !/Owner not found/.test(l)), `W=${W}: no separate warning line`);
    const row = c1Row(lines).trimEnd();
    assert.doesNotMatch(row, /typo only/, `W=${W}: the unresolved name is not an assignee`);
    // Whole, or not there: the screen cuts a line that is too long, and a half-cut warning
    // ("owner not fo") reads as a different fault.
    if (/owner not found/.test(row)) assert.match(row, /owner not found: typo$/, `W=${W}: whole`);
    else assert.doesNotMatch(row, /owner|not found|: typo/, `W=${W}: never a cut fragment`);
    if (row.includes('owner not found')) shownAt.push(W);
    for (const l of rows) assert.ok(cellWidth(l) <= W, `W=${W}: ${cellWidth(l)} cells: ${l}`);
  }
  // Whole from some width on, and never gone again: the note needs the row to spare its length
  // after the bars, so it first shows once the terminal is wide enough and then stays.
  assert.ok(shownAt.length > 0, 'the note is shown somewhere');
  assert.ok(shownAt.every((w, i) => i === 0 || w === shownAt[i - 1] + 1), 'contiguous: once shown it stays');
  assert.equal(shownAt[shownAt.length - 1], 260);
  assert.ok(shownAt[0] > 127, 'it is not shown where the three bars fill the row');
  // The note is protected: the layout keeps its room, so a person column gives way to it rather
  // than the bars growing to fill the row (which left the note nowhere until 228 columns).
  assert.equal(__tuiTest.protectedNoteWidth(m, m.accounts), 2 + cellWidth('owner not found: typo'));
  assert.deepEqual(personCols(170, true, 23).map(c => c.key), ['assigned'], '170: the note takes the room "Used by" would have had');
  assert.deepEqual(personCols(170, true, 0).map(c => c.key), ['assigned', 'usedBy'], '170: with nothing to protect both columns fit');
  assert.match(c1Row(frameAt(tui, 170)).trimEnd(), /owner not found: typo$/, '170: and so the note is there, whole');
  // Where the note is shown the "Assigned to" cell holds an en dash, not the name.
  assert.match(c1Row(frameAt(tui, WIDE)).trimEnd(), /–\s+.*owner not found: typo$/);
  cfg.settings.c1.assignedTo = 'p';
  const corrected = frameAt(tui, WIDE);
  assert.match(c1Row(corrected), /p only/);
  assert.ok(corrected.every(l => !l.includes('owner not found')), 'the note clears on correction');
});

test('TUI-09: wide labels are measured in terminal cells, so every quota bar still lines up', () => {
  const { m } = pool([claude('c1'), claude('c2'), claude('山田太郎w3')], { people: ['山田太郎'], settings: { c1: { assignedTo: '山田太郎', exclusive: true } } });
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

// ── A plan with auto-renew off: its last paid day and "No charge" ────────────────────────

test('a plan with auto-renew off shows the day it ends and "No charge"; unknown stays an en dash', t => {
  const file = registryFile(t, [
    { vendor: 'glm', account: 'g1', subscriptions: [{ cycle: 'quarterly', price: 31.5, currency: 'USD', next_renew: '2999-04-23', auto_renew: false, paid_through: '2999-04-23' }] },
    { vendor: 'claude', account: 'c1', subscriptions: [{ cycle: 'monthly', auto_renew: false, paid_through: '2999-01-02' }] },
    { vendor: 'claude', account: 'c2', subscriptions: [{ cycle: 'monthly', price: 17, auto_renew: false }] },
  ]);
  const tui = tuiFor(people(), { ui: { subscriptionRegistries: [{ file }] } });
  assert.deepEqual([cells(tui, 'g1').renewal, cells(tui, 'g1').charge], ['Ends 2999-04-23', 'No charge'], 'registry row with a paid-through day');
  assert.deepEqual([cells(tui, 'c1').renewal, cells(tui, 'c1').charge], ['Ends 2999-01-02', 'No charge'], 'the day alone is enough, with no price');
  assert.deepEqual([cells(tui, 'c2').renewal, cells(tui, 'c2').charge], ['–', '–'], 'stopped, but no day known: nothing is invented');
  assert.deepEqual([cells(tui, 'x1').renewal, cells(tui, 'x1').charge], ['–', '–'], 'no record at all');
});

test('a linked account with another undated subscription never promises No charge', t => {
  const file = registryFile(t, [{ vendor: 'glm', account: 'linked', subscriptions: [
    { auto_renew: false, paid_through: FUTURE }, { auto_renew: true },
  ] }]);
  const config = { ui: { subscriptionRegistries: [{ file, pool: 'team' }] } };
  const terms = subscriptionTermsFor(config, { provider: 'zai', remote: { linkName: 'team', remoteName: 'linked' } });
  assert.equal(terms.length, 2);
  assert.equal(strip(renewalCell(terms, NOW, 16)).trim(), '–');
  assert.equal(strip(chargeCell(terms, NOW, 11)).trim(), '–');
});

test('a blank companion plan in the same source prevents a no-charge claim', t => {
  const file = registryFile(t, [
    { vendor: 'glm', account: 'g1', subscriptions: [{ auto_renew: false, paid_through: FUTURE }] },
    { vendor: 'glm', account: 'g1', subscriptions: [{ price: null, cycle: null, next_renew: null }] },
  ]);
  const tui = tuiFor(people(), { ui: { subscriptionRegistries: [{ file }] } });
  const row = cells(tui, 'g1');
  assert.deepEqual([row.renewal, row.charge], ['–', '–']);
});

test('with auto-renew off and no other date, the longest remaining access is the one shown', () => {
  const stopped = (name, endsOn, price = 1) => ({ name, endsOn, nextRenewal: null, price, currency: 'USD' });
  assert.deepEqual(endingTerm([stopped('a', '2020-01-01'), stopped('b', '2996-01-01'), stopped('c', '2999-02-01')], NOW),
    { term: stopped('c', '2999-02-01'), ended: false });
  assert.deepEqual(endingTerm([stopped('a', '2020-01-01')], NOW), { term: stopped('a', '2020-01-01'), ended: true });
  assert.equal(endingTerm([stopped('a', '2020-01-01'), { price: 5, nextRenewal: PAST }], NOW), null, 'a renewal date, even past, wins');
  assert.equal(endingTerm([stopped('b', '2999-06-01'), { price: 5, nextRenewal: FUTURE }], NOW), null);
  assert.equal(endingTerm([], NOW), null);
  assert.equal(endingTerm(undefined, NOW), null);
  assert.equal(endingTerm([{ nextRenewal: FUTURE }], NOW), null);
  assert.equal(endingTerm([{ price: 9, cadence: 'monthly' }, null, 7], NOW), null, 'a term with no day of any kind');
});

test('a renewal still wins over an end date: nextTerm is unchanged and a live z.ai reading keeps its shape', () => {
  const renewing = { price: 10, currency: 'USD', nextRenewal: FUTURE };
  assert.deepEqual(nextTerm([renewing, { endsOn: '2999-01-01', nextRenewal: null }], NOW), { term: renewing, stale: false });
  assert.equal(renewalCell([renewing, { endsOn: '2999-01-01', nextRenewal: null }], NOW, 16).trim(), FUTURE);
  assert.equal(chargeCell([renewing, { endsOn: '2999-01-01', nextRenewal: null }], NOW, 11).trim(), 'USD 10');
  // The z.ai list path: rememberZaiTerms reads autoRenew and nextRenewal, as a local GLM account.
  const local = byName(pool([glm('g-local')]).m, 'g-local');
  rememberZaiTerms(local, [{ status: 'VALID', autoRenew: false, billingCycle: 'quarterly', currency: 'USD',
    actualPrice: 31.5, renewPrice: 31.5, nextRenewal: '2999-04-23 00:00:00' }]);
  const terms = subscriptionTermsFor({}, local);
  assert.deepEqual(terms, [{ price: 31.5, currency: 'USD', cadence: 'quarterly', nextRenewal: null, endsOn: '2999-04-23' }]);
  assert.equal(renewalCell(terms, NOW, 16).trim(), 'Ends 2999-04-23');
  assert.equal(chargeCell(terms, NOW, 11).trim(), 'No charge');
});

test('a second undated plan prevents a no-charge claim, and the last day is inclusive', () => {
  const now = Date.UTC(2031, 0, 1);
  const end = { endsOn: '2031-01-01' };
  const pair = (terms, day) => [strip(renewalCell(terms, day, 16)).trim(), strip(chargeCell(terms, day, 11)).trim()];
  assert.deepEqual(pair([end, { price: 20, nextRenewal: null }], now), ['–', '–']);
  assert.deepEqual(pair([end], now), ['Ends 2031-01-01', 'No charge']);
  assert.deepEqual(pair([end], now + 86400000), ['Ended 2031-01-01', 'No charge']);
});

test('a stopped row renders where the columns fit, and changes nothing below that', t => {
  const file = registryFile(t, [
    { vendor: 'glm', account: 'g1', subscriptions: [{ cycle: 'quarterly', price: 31.5, currency: 'USD', next_renew: '2999-04-23', auto_renew: false, paid_through: '2999-04-23' }] },
  ]);
  const tui = tuiFor(people(), { ui: { subscriptionRegistries: [{ file }] } });
  // The layout decides where the Next renewal column exists; the header is its witness.
  const widths = [80, 118, 160, 187, 200, 230];
  assert.ok(!strip(acctHeader(80)).includes('Next renewal') && strip(acctHeader(230)).includes('Next charge'));
  for (const W of widths) {
    const { bw, showBoth, showFable, showSession } = barLayout(W);
    const row = strip(tui._renderAcct(tui.am.accounts.findIndex(a => a.name === 'g1'), bw, showBoth, showFable, showSession, W));
    const header = strip(acctHeader(W));
    for (const [label, value, width] of [['Next renewal', 'Ends 2999-04-23', 16], ['Next charge', 'No charge', 11]]) {
      const at = header.indexOf(label);
      if (at < 0) assert.ok(!row.includes(value), `${label} hidden at ${W}`);
      else assert.equal(row.slice(at, at + width).trim(), value, `${label} at ${W}`);
    }
  }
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
