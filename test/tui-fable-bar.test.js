import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { TUI, __tuiTest } from '../src/tui.js';

const DAY = 24 * 60 * 60 * 1000;
const { strip } = __tuiTest;

// Neutral fixtures: two Claude accounts and one z.ai provider.
function pool() {
  return new AccountManager([
    { name: 'home', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
    { name: 'work', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 },
    { name: 'glm', type: 'provider', provider: 'zai', authToken: 'zt', upstream: 'https://api.z.ai/api/anthropic' },
  ], 0.90);
}

function fable(am, idx, entry) {
  am.applyUsageData(idx, {
    fiveHour: { utilization: 0.30, resetAt: Date.now() + 3600_000 },
    sevenDay: { utilization: 0.40, resetAt: Date.now() + 3 * DAY },
    scopedWeekly: { fable: { severity: 'normal', isActive: true, resetAt: Date.now() + 3 * DAY, ...entry } },
  });
}

function row(am, idx, bw = 11, showBoth = true, showFable = showBoth) {
  return strip(new TUI({ accountManager: am })._renderAcct(idx, bw, showBoth, showFable));
}

// The cell that follows a label: the bar text between "Fbl " and the next bar label.
function fableCell(line) {
  const start = line.indexOf('Fbl ') + 4;
  const next = line.slice(start).search(/  (Ses|Tok|Wk|Req) /);
  return next < 0 ? line.slice(start) : line.slice(start, start + next);
}

// The ask: a third bar, first in the row before Ses and Wk, with the Fable weekly used% and reset.

test('an OAuth row shows a Fbl bar first, before Ses and Wk, with the Fable used% and resets-in', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.45 });
  const line = row(am, 0);
  const ses = line.indexOf('Ses '), fbl = line.indexOf('Fbl '), wk = line.indexOf(' Wk ');
  assert.ok(fbl >= 0 && ses > fbl && wk > ses, `Fbl, then Ses, then Wk: ${JSON.stringify(line)}`);
  assert.match(fableCell(line), /45% 3d/, 'used% and resets-in, like the other two bars');
});

test('an OAuth row with no Fable reading shows an empty dash cell under Fbl', () => {
  const am = pool();
  am.applyUsageData(1, {
    fiveHour: { utilization: 0.10, resetAt: Date.now() + 3600_000 },
    sevenDay: { utilization: 0.20, resetAt: Date.now() + 3 * DAY },
  });
  const line = row(am, 1);
  assert.match(line, /Fbl /);
  assert.equal(fableCell(line).trim(), '—');
});

// Owner 2026-11-16: "why does it say Fable for GLM? That makes no sense." Fable is an
// Anthropic model family; a GLM (or any non-Anthropic) row has no such limit, so it
// shows NO Fbl label at all — blank space of the same width keeps Ses and Wk aligned.
test('a provider row shows no Fbl label at all and keeps Ses and Wk aligned with the OAuth row', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.45 });
  am.applyProviderUsage(2, { source: 'zai', ses: { utilization: 0.42, resetAt: Date.now() + 3600_000 } });
  const oauth = row(am, 0), provider = row(am, 2);
  assert.doesNotMatch(provider, /Fbl|Fable/, 'a non-Anthropic provider has no Fable limit to label');
  assert.ok(oauth.indexOf('Fbl ') >= 0, 'the OAuth row still shows its Fable bar');
  for (const label of ['Ses ', ' Wk ']) {
    assert.ok(oauth.indexOf(label) > 0, `${label.trim()} present on the OAuth row`);
    assert.equal(provider.indexOf(label), oauth.indexOf(label), `${label.trim()} column aligned`);
  }
});

test('an exhausted Fable weekly (100%) shows 100% in the bar and still the "Fable maxed" tag', () => {
  const am = pool();
  fable(am, 0, { utilization: 1, severity: 'critical' });
  const line = row(am, 0);
  assert.match(fableCell(line), /100%/);
  assert.match(line, /Fable maxed/, 'the existing tag stays');
});

test('a Fable weekly one step under 100% shows 100% in the bar but is NOT "maxed" (the bench is the limit)', () => {
  // Owner 2026-11-27: the exhausted floor is 1.0. 99.95% rounds to 100% in the bar and
  // reads as the usable yellow tag, the same reading the router serves on.
  const am = pool();
  fable(am, 0, { utilization: 0.9995, severity: 'critical' });
  const line = row(am, 0);
  assert.match(fableCell(line), /100%/);
  assert.doesNotMatch(line, /maxed/, 'under the 100% floor: not maxed');
  assert.match(line, /Fable 100%/);
});

test('a Fable limit Anthropic reports as inactive still shows its number (the limit exists and counts)', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.99, isActive: false });
  const line = row(am, 0);
  assert.match(fableCell(line), /99%/, 'is_active=false is a real reading, not a dash');
});

test('a narrow terminal (showBoth=false) shows neither Fbl nor Wk', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.45 });
  const line = row(am, 0, 11, false);
  assert.match(line, /Ses /);
  assert.doesNotMatch(line, /Fbl|\bWk\b/);
});

test('a mid-width terminal (showBoth, no showFable) shows Ses and Wk but not Fbl', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.45 });
  const line = row(am, 0, 11, true, false);
  assert.match(line, /Ses /);
  assert.match(line, / Wk /);
  assert.doesNotMatch(line, /Fbl/);
});

// Width tiers: the third bar drops out on a narrow terminal the way the second one does.

test('barLayout: one bar under 70 columns, two from 70, three from 127, three bars capped at 11', () => {
  // The bars before the per-person columns (owner ruling 2026-12-10: they now share the row with
  // them, shrinking to their minimum; the columns' own tests are in affinity-tui.test.js).
  const barLayout = __tuiTest.barLayoutWithoutPerson;
  assert.deepEqual(barLayout(69), { showSession: true, showBoth: false, showFable: false, bw: 5 });
  assert.deepEqual(barLayout(70), { showSession: true, showBoth: true, showFable: false, bw: 5 });
  assert.deepEqual(barLayout(108), { showSession: true, showBoth: true, showFable: false, bw: 7 });
  assert.deepEqual(barLayout(114), { showSession: true, showBoth: true, showFable: false, bw: 10 });
  assert.deepEqual(barLayout(126), { showSession: true, showBoth: true, showFable: false, bw: 16 });
  assert.deepEqual(barLayout(127), { showSession: true, showBoth: true, showFable: true, bw: 9 });
  assert.deepEqual(barLayout(132), { showSession: true, showBoth: true, showFable: true, bw: 10 });
  assert.deepEqual(barLayout(133), { showSession: true, showBoth: true, showFable: true, bw: 11 });
  assert.deepEqual(barLayout(135), { showSession: true, showBoth: true, showFable: true, bw: 11 });
  assert.deepEqual(barLayout(149), { showSession: true, showBoth: true, showFable: true, bw: 11 });
});

test('barLayout: a two-bar row fills the terminal exactly at 110 columns and never overflows it', () => {
  const { barLayoutWithoutPerson: barLayout, show5hColumn } = __tuiTest;
  // The fixed columns end at 88, plus six cells for 5hR when visible.
  for (let W = 104; W <= 149; W++) {
    const { showFable, bw } = barLayout(W);
    const resetSpan = show5hColumn(W) ? 6 : 0;
    const rowWidth = 88 + resetSpan + bw + (showFable ? 6 + bw : 0) + 6 + bw;
    assert.ok(rowWidth <= W, `W=${W}: bars end at column ${rowWidth}`);
    if (showFable) assert.ok(rowWidth <= 134 + resetSpan, `W=${W}: three bars end at column ${rowWidth}`);
  }
  assert.equal(88 + 2 * barLayout(110).bw + 6, 110);
});

// Capture the full-screen paint at a given terminal size, stripped of ANSI.
function frameAt(tui, columns) {
  const saved = { columns: process.stdout.columns, rows: process.stdout.rows, write: process.stdout.write };
  let buf = '';
  process.stdout.columns = columns; process.stdout.rows = 24;
  process.stdout.write = s => { buf += s; return true; };
  try { tui._render(); } finally { Object.assign(process.stdout, saved); }
  return strip(buf).split(/\r?\n/);
}

// The account rows of a full frame (an account with no reading yet renders Tok/Req, not Ses).
function frameRows(am, columns) {
  const tui = new TUI({ accountManager: am, config: { proxy: { port: 3456 } } });
  const lines = frameAt(tui, columns);
  return lines.filter(l => /^ {4}(home|work|glm) /.test(l));
}

test('a full frame at 127 columns shows three bars on every account row, each row fitting the width', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.45 });
  const rows = frameRows(am, 127);
  assert.equal(rows.length, 3, 'one row per account');
  for (const l of rows) {
    // A GLM row has no Fable limit: no Fbl label, its Ses/Wk in the same columns.
    if (/^ {4}glm /.test(l)) {
      assert.doesNotMatch(l, /Fbl|Fable/, `no Fable label on a GLM row: ${l}`);
      assert.match(l, /(Ses|Tok) .* (Wk|Req) /, 'its own two bars in order');
      assert.equal(l.indexOf(' Wk '), rows[0].indexOf(' Wk '), 'Wk aligned with the Claude rows');
    } else {
      assert.match(l, /Fbl .*(Ses|Tok) .* (Wk|Req) /, 'three bars in order');
    }
    assert.ok(l.length <= 127, `fits 127 columns: ${l.length}`);
  }
  assert.match(rows[0], /Fbl\s+45% 3d/, 'the used% is readable at the first three-bar width');
});

test('the full quota frame adds the 5h reset count without dropping any quota bars', () => {
  const am = pool();
  const now = Date.now();
  fable(am, 0, { utilization: 1 });
  am.applyProviderUsage(2, { source: 'zai', ses: { utilization: 1, resetAt: now + 3600_000 },
    wk: { utilization: 0.25, resetAt: now + 3 * DAY } });
  am.applyResetCards(2, { weekly: [], fiveHour: [{ recordId: 1, expiresAt: now + 2 * DAY }] });
  const tui = new TUI({ accountManager: am, config: { proxy: { port: 3456 } } });
  const narrow = frameAt(tui, 138);
  const wide = frameAt(tui, 139);
  const rowAt = (lines, name) => lines.find(line => line.trimStart().startsWith(`${name} `));
  assert.ok(!narrow.some(line => /\b5hR\b/.test(line)), 'no extra column at 138');
  assert.ok(wide.some(line => /\b5hR\b/.test(line)), 'column label at 139');
  assert.doesNotMatch(rowAt(narrow, 'glm'), /1~2d/);
  assert.match(rowAt(wide, 'glm'), /1~2d/);
  assert.match(rowAt(wide, 'home'), /Fbl .*Ses .*Wk /, 'all three bars remain visible');
  assert.doesNotMatch(rowAt(wide, 'home'), /1~2d/, 'no 5h card count on a Claude row');
});

test('a full frame at 109 columns keeps the two-bar layout', () => {
  const am = pool();
  fable(am, 0, { utilization: 0.45 });
  const rows = frameRows(am, 109);
  assert.equal(rows.length, 3);
  for (const l of rows) {
    assert.match(l, /(Ses|Tok) .* (Wk|Req) /);
    assert.doesNotMatch(l, /Fbl/);
  }
});
