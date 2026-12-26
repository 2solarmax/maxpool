// Stage 2b storage: a move-over table is created only by an edit, restored by one key, read
// back validated, and never touches a setting its action did not name. Per-account pause
// points use the existing account-change API (fields: ['sessionThreshold']).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySettingsChange, createDefaultConfig, loadConfig, loadOrCreateConfig, saveConfig } from '../src/config.js';
import { applyTuiAccountChange } from '../src/account-config.js';
import {
  CELL_VALUES, MOVE_ROWS, cellOf, newInstallMoveTable, cellsFor, editTable, readMoveTable, presetMoveTable, sessionThresholdOf, validCells, withCell,
} from '../src/move-table.js';
import { describeRoutingSettings, readReportedSettings, routingSettingsStatusLines } from '../src/routing-settings.js';

const clone = (x) => JSON.parse(JSON.stringify(x));
const W = 'when-out', N = 'never', A = 'anytime';

// An install as v1.24.155 leaves it: every legacy raw key present or missing, no table.
function legacyScheduler() {
  return {
    routingMode: 'sticky',
    crossProviderFallbackPolicy: 'never',
    providerCrossFallback: true,
    weeklySoftThreshold: 0.65,
    stickyBusyBudgetMs: 60_000,
    providers: { zai: { claudeFallback: 'never', peakCap: 0.5 }, kimi: { claudeFallback: 'never' } },
    peakDefaultsVersion: 1,
  };
}

test('readMoveTable: null for no table, and for every malformed shape; a copy for a good one', () => {
  assert.equal(readMoveTable({}), null);
  assert.equal(readMoveTable(null), null);
  const good = { version: 1, from: 'balance', cells: presetMoveTable('balance') };
  const t = readMoveTable({ moveTable: good });
  assert.deepEqual(t, good);
  assert.notEqual(t.cells, good.cells, 'a copy: the caller cannot mutate the saved table');
  t.cells.claude.zai = N;
  assert.equal(good.cells.claude.zai, A);
  const bad = [
    { version: 2, from: 'balance', cells: good.cells },
    { cells: good.cells },
    { version: 1, from: 'balance', cells: { ...good.cells, claude: { zai: W, kimi: N } } },
    { version: 1, from: 'balance', cells: { ...good.cells, kimi: { claude: A, zai: 'sometimes', codex: W } } },
    { version: 1, from: 'balance', cells: { ...good.cells, codex: { claude: A, zai: A, kimi: null } } },
    { version: 1, from: 'balance', cells: [] },
    { version: 1, from: 'balance' },
    'balance',
    [],
  ];
  for (const b of bad) assert.equal(readMoveTable({ moveTable: b }), null, JSON.stringify(b));
  assert.equal(readMoveTable({ moveTable: { version: 1, cells: presetMoveTable('balance') } }).from, null, 'a missing origin reads as null, never invented');
});

test('cellOf: a known cell, Never for a missing one, null inside one provider', () => {
  const cells = presetMoveTable('balance');
  assert.equal(cellOf(cells, 'claude', 'zai'), A);
  assert.equal(cellOf(cells, 'nope', 'zai'), N);
  assert.equal(cellOf(cells, 'claude', 'nope'), N);
  assert.equal(cellOf(cells, 'claude', 'claude'), null);
  assert.equal(cellOf(null, 'claude', 'zai'), N);
});

// Design 3.4, cell by cell.
const DESIGN = {
  balance: { claude: [A, A, A], zai: [A, A, A], kimi: [A, A, A], codex: [A, A, A] },
  'prefer-claude': { claude: [W, W, W], zai: [A, W, W], kimi: [A, A, W], codex: [A, A, A] },
  'prefer-zai': { claude: [A, W, W], zai: [A, W, W], kimi: [A, A, W], codex: [A, A, A] },
  'prefer-kimi': { claude: [W, A, W], zai: [A, A, W], kimi: [A, W, W], codex: [A, A, A] },
  sticky: { claude: [W, N, W], zai: [A, N, W], kimi: [A, W, W], codex: [A, A, N] },   // g unset reads When out (owner 2026-12-26)
};
const TARGETS = { claude: ['zai', 'kimi', 'codex'], zai: ['claude', 'kimi', 'codex'], kimi: ['claude', 'zai', 'codex'], codex: ['claude', 'zai', 'kimi'] };

test('cellsFor projects each of the five modes exactly as design 3.4, with g, k, o unset', () => {
  for (const [mode, rows] of Object.entries(DESIGN)) {
    const cells = cellsFor({ routingMode: mode, providers: { codex: {} } });
    for (const [from, values] of Object.entries(rows)) {
      assert.deepEqual(TARGETS[from].map(to => cells[from][to]), values, `${mode} ${from}`);
    }
  }
});

test('cellsFor honours g, k, o and the legacy policy an unset key inherits', () => {
  const gk = cellsFor({ routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' }, kimi: { claudeFallback: 'always' } } });
  assert.equal(gk.claude.zai, W); assert.equal(gk.claude.kimi, A);
  assert.equal(gk.zai.kimi, W, 'k open: GLM → Kimi when out');
  assert.equal(gk.kimi.zai, W);
  assert.equal(gk.codex.zai, A); assert.equal(gk.codex.kimi, A);
  // Legacy sessionRouting on the scheduler (not per provider) is inherited by codex.
  const stay = cellsFor({ routingMode: 'balance', sessionRouting: 'same-provider' });
  assert.deepEqual(TARGETS.codex.map(to => stay.codex[to]), [N, N, N]);
  // An unset g inherits crossProviderFallbackPolicy; a routingMode set wins over the policy.
  const inherit = cellsFor({ routingMode: 'sticky', crossProviderFallbackPolicy: 'when-exhausted' });
  assert.equal(inherit.claude.zai, W); assert.equal(inherit.claude.kimi, W);
  assert.equal(cellsFor({ crossProviderFallbackPolicy: 'always' }).codex.claude, A, 'legacy always → balance');
  assert.equal(cellsFor({ crossProviderFallbackPolicy: 'when-exhausted' }).claude.zai, W, 'legacy when-exhausted → prefer-claude');
  assert.equal(cellsFor({}).claude.zai, W, 'GLM is in the default account order');
  assert.equal(cellsFor({}).claude.kimi, N, 'Kimi still needs a setting');
  assert.equal(cellsFor({ providers: { zai: { claudeFallback: 'never' } } }).claude.zai, N, 'Never set for GLM itself holds');
});

test('cellsFor returns the saved cells, not the preset, once a table is saved; a malformed saved table falls back to the preset', () => {
  const s = legacyScheduler();
  s.routingMode = 'balance';
  const edited = editTable(s, 'claude', 'zai', N);
  s.moveTable = edited;
  assert.deepEqual(cellsFor(s), edited.cells);
  assert.equal(cellsFor(s).claude.kimi, A, 'the other cells stay the mode\'s');
  s.moveTable = { version: 1, from: 'balance', cells: { claude: {} } };
  assert.deepEqual(cellsFor(s), presetMoveTable('balance'), 'unreadable saved table: the router ignores it, so does the screen');
});

test('editTable: the first edit writes the twelve cells as they stood and names the mode; nothing in the scheduler moves', () => {
  const s = legacyScheduler();
  const before = clone(s);
  const t = editTable(s, 'claude', 'zai', W);
  assert.deepEqual(t, { version: 1, from: 'sticky', cells: { ...presetMoveTable('sticky'), claude: { zai: W, kimi: N, codex: W } } });
  assert.deepEqual(s, before, 'the scheduler block is not mutated; the caller saves the patch');
  assert.deepEqual(clone(s), before);
});

test('editTable: a second edit changes one cell of the saved table and keeps the origin', () => {
  const s = legacyScheduler();
  s.routingMode = 'prefer-kimi';
  s.moveTable = editTable(s, 'kimi', 'zai', A);
  s.routingMode = 'balance';   // the mode moved on under the saved table: the origin must not follow it
  const again = editTable(s, 'claude', 'codex', N);
  assert.equal(again.from, 'prefer-kimi');
  assert.equal(again.cells.kimi.zai, A, 'the first edit survives');
  assert.equal(again.cells.claude.codex, N);
  const expected = { ...presetMoveTable('prefer-kimi'), kimi: { claude: A, zai: A, codex: W }, claude: { zai: W, kimi: A, codex: N } };
  assert.deepEqual(again.cells, expected);
});

test('editTable refuses a cell that is not one of the twelve or a value that is not one of the three', () => {
  const s = legacyScheduler();
  for (const [from, to, v] of [['claude', 'claude', N], ['claude', 'nope', N], ['nope', 'kimi', N], ['claude', 'kimi', 'sometimes'], ['claude', 'kimi', undefined], ['claude', 'kimi', null]]) {
    assert.throws(() => editTable(s, from, to, v), RangeError, `${from}→${to}=${v}`);
    assert.throws(() => withCell(presetMoveTable('sticky'), from, to, v), RangeError);
  }
  assert.deepEqual(clone(s), legacyScheduler(), 'a refused edit changes nothing');
  for (const v of CELL_VALUES) assert.equal(editTable(s, 'claude', 'zai', v).cells.claude.zai, v);
});

test('applySettingsChange: the edit saves the table and leaves every other setting as the disk has it', () => {
  // The disk has moved on since this terminal read it: a hand edit and another terminal.
  const disk = { proxy: { port: 3456 }, switchThreshold: 0.85, scheduler: { ...legacyScheduler(), weeklySoftThreshold: 0.7, stickyBusyBudgetMs: 30_000 } };
  const t = editTable(legacyScheduler(), 'claude', 'zai', W);
  const out = applySettingsChange(clone(disk), { scheduler: { moveTable: t } });
  assert.deepEqual(out.scheduler.moveTable, t);
  assert.equal(out.scheduler.weeklySoftThreshold, 0.7, 'a hand edit this action did not name survives');
  assert.equal(out.scheduler.stickyBusyBudgetMs, 30_000, 'another terminal\'s change survives');
  assert.equal(out.switchThreshold, 0.85);
  assert.deepEqual(out.proxy, { port: 3456 });
  // The legacy raw keys are the snapshot and are written untouched: nothing here names them.
  for (const k of ['routingMode', 'crossProviderFallbackPolicy', 'providerCrossFallback', 'providers', 'peakDefaultsVersion']) {
    assert.deepEqual(out.scheduler[k], disk.scheduler[k], k);
  }
  assert.notEqual(out, disk, 'the disk object the caller handed in is not mutated');
});

test('applySettingsChange: a combined preset change (mode and one cell) and per-provider fields', () => {
  const disk = { scheduler: legacyScheduler() };
  const t = editTable({ ...legacyScheduler(), routingMode: 'balance' }, 'claude', 'zai', N);
  const out = applySettingsChange(clone(disk), { scheduler: { routingMode: 'balance', moveTable: t }, providers: { zai: { claudeFallback: 'always' } } });
  assert.equal(out.scheduler.routingMode, 'balance');
  assert.deepEqual(out.scheduler.moveTable, t);
  assert.deepEqual(out.scheduler.providers, { zai: { claudeFallback: 'always', peakCap: 0.5 }, kimi: { claudeFallback: 'never' } }, 'a provider field merges, the rest of the provider stays');
});

test('applySettingsChange: clearMoveTable is the undo and rolls nothing else back', () => {
  const s = legacyScheduler();
  const edited = { ...s, moveTable: editTable(s, 'claude', 'zai', W) };
  const disk = { switchThreshold: 0.85, scheduler: { ...edited, stickyBusyBudgetMs: 15_000 }, ui: { hideDisabled: true } };
  const out = applySettingsChange(clone(disk), { clearMoveTable: true });
  assert.equal(Object.hasOwn(out.scheduler, 'moveTable'), false, 'the table is gone');
  assert.deepEqual({ ...out.scheduler, moveTable: edited.moveTable }, disk.scheduler, 'every other scheduler key, the untouched legacy snapshot included, is as it was');
  assert.equal(out.scheduler.stickyBusyBudgetMs, 15_000, 'a later change to another setting is not rolled back');
  assert.equal(out.switchThreshold, 0.85);
  assert.deepEqual(out.ui, { hideDisabled: true });
  // After the undo the router reads the legacy keys again: the cells are the mode's.
  assert.deepEqual(cellsFor(out.scheduler), presetMoveTable('sticky'));
  // Undo on an install with no table is a no-op that changes nothing.
  const plain = { scheduler: legacyScheduler() };
  assert.deepEqual(applySettingsChange(clone(plain), { clearMoveTable: true }), plain);
});

test('applySettingsChange: a new install returns to its approved baseline by saving it, and the marker stays', () => {
  const fresh = createDefaultConfig();
  fresh.scheduler.moveTable = editTable({ routingMode: 'sticky' }, 'claude', 'zai', N);
  fresh.scheduler.moveTableDefaults = 1;
  const baseline = applySettingsChange(clone(fresh), { scheduler: { moveTable: newInstallMoveTable() } });
  assert.deepEqual(baseline.scheduler.moveTable, newInstallMoveTable());
  assert.equal(baseline.scheduler.moveTableDefaults, 1);
  assert.equal(cellOf(baseline.scheduler.moveTable.cells, 'claude', 'zai'), W);
  assert.equal(cellOf(baseline.scheduler.moveTable.cells, 'zai', 'kimi'), N);
  // Clearing instead returns what the unset keys read; the marker stays.
  const cleared = applySettingsChange(clone(fresh), { clearMoveTable: true });
  assert.equal(cleared.scheduler.moveTableDefaults, 1);
  assert.deepEqual(cellsFor(cleared.scheduler), presetMoveTable('sticky', 'when-exhausted'));
});

test('applySettingsChange refuses an unreadable table, a set-and-clear, and a non-true clear, before touching anything', () => {
  const disk = { scheduler: legacyScheduler() };
  const before = clone(disk);
  assert.throws(() => applySettingsChange(disk, { scheduler: { moveTable: { version: 1, from: 'sticky', cells: { claude: {} } } } }), TypeError);
  assert.throws(() => applySettingsChange(disk, { scheduler: { moveTable: editTable(legacyScheduler(), 'claude', 'zai', W) }, clearMoveTable: true }), TypeError);
  assert.throws(() => applySettingsChange(disk, { clearMoveTable: false }), TypeError);
  assert.throws(() => applySettingsChange(disk, { scheduler: { routingMode: undefined } }), TypeError);
  assert.deepEqual(disk, before);
});

test('a brand-new config gets the approved table; an existing one without it never does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-move-table-'));
  const path = join(dir, 'maxpool.json');
  try {
    process.env.MAXPOOL_CONFIG = path;
    await writeFile(path, JSON.stringify({ proxy: { port: 3456 }, accounts: [] }));
    const existing = await loadOrCreateConfig();
    assert.equal(Object.hasOwn(existing.scheduler, 'moveTable'), false, 'an existing install with an empty scheduler: no table, no backfill');
    assert.equal(Object.hasOwn(existing.scheduler, 'moveTableDefaults'), false);
    assert.equal(cellsFor(existing.scheduler).claude.zai, W, 'an unset g reads When out');
    assert.equal(cellsFor(existing.scheduler).claude.kimi, N, 'an unset k still reads Never');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { proxy: { port: 3456 }, accounts: [] }, 'and nothing was written to the file');

    await rm(path);
    const fresh = await loadOrCreateConfig();
    const t = readMoveTable(fresh.scheduler);
    assert.deepEqual(t, { version: 1, from: 'sticky', cells: {
      claude: { zai: W, kimi: W, codex: W }, zai: { claude: A, kimi: N, codex: W }, kimi: { claude: A, zai: N, codex: W }, codex: { claude: A, zai: N, kimi: N },
    } });
    assert.equal(fresh.scheduler.moveTableDefaults, 1);
    assert.equal(validCells(t.cells), true);
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(saved.scheduler.moveTable, t, 'the table is on disk');
    // Reopening the new install reads the same table back, and does not re-create anything.
    const reopened = await loadConfig(path);
    assert.deepEqual(readMoveTable(reopened.scheduler), t);
    assert.equal(createDefaultConfig().scheduler.moveTable, undefined, 'the defaults factory alone is not the new-install signal');
  } finally {
    delete process.env.MAXPOOL_CONFIG;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a malformed saved table survives a load untouched and is never shown as a table', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-move-table-'));
  const path = join(dir, 'maxpool.json');
  try {
    await saveConfig({ proxy: { port: 3456 }, scheduler: { ...legacyScheduler(), moveTable: { version: 1, from: 'sticky', cells: [] } } }, path);
    const loaded = await loadConfig(path);
    assert.deepEqual(loaded.scheduler.moveTable, { version: 1, from: 'sticky', cells: [] }, 'load never rewrites a value it cannot read');
    assert.equal(readMoveTable(loaded.scheduler), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('status: a custom install reports mode custom, its cells and origin; a preset install reports a projection with no raw snapshot', () => {
  const described = describeRoutingSettings({ scheduler: { ...legacyScheduler(), providers: { zai: { ...legacyScheduler().providers.zai, claudeFallback: 'when-exhausted' } } },
    _claudeFallbackFor() { return 'when-exhausted'; }, _sessionRoutingFor() { return 'cross-provider'; }, _peakSettingsFor: () => null }, {}, {});
  assert.deepEqual(described.mode, { value: 'sticky', source: 'default' });
  assert.equal(described.moveTable.source, 'default', 'a projection: never sent as a saved setting');
  assert.equal(described.moveTable.value.from, 'sticky');
  assert.deepEqual(described.moveTable.value.cells, presetMoveTable('sticky', 'when-exhausted', 'never', 'cross-provider'));
  assert.deepEqual(described.orderedChoice, { value: false, source: 'default' });
  assert.deepEqual(described.accountOrder, { value: { version: 1, first: 'local', providers: ['claude', 'codex', 'zai', 'kimi'] }, source: 'default' });
  assert.deepEqual(described.wideBusyWait, { value: false, source: 'default' });

  const custom = describeRoutingSettings({ scheduler: { ...legacyScheduler(), routingMode: 'balance', orderedChoice: true, moveTable: editTable({ routingMode: 'balance' }, 'claude', 'zai', N) },
    _claudeFallbackFor() { return 'never'; }, _sessionRoutingFor() { return 'cross-provider'; }, _peakSettingsFor: () => null }, {}, {});
  assert.deepEqual(custom.mode, { value: 'custom', source: 'local' });
  assert.equal(custom.moveTable.source, 'local');
  assert.equal(custom.moveTable.value.from, 'balance');
  assert.equal(custom.moveTable.value.cells.claude.zai, N);
  assert.equal(custom.moveTable.value.cells.claude.kimi, A);
  assert.deepEqual(custom.orderedChoice, { value: true, source: 'local' });
});

test('readReportedSettings.moveTable: the twelve cells, typed; unknown cells, versions or a missing table read as not reported', () => {
  const sent = { routingSettings: { version: 1, mode: { value: 'custom', source: 'local' }, moveTable: { value: { version: 1, from: 'prefer-kimi', cells: editTable({ routingMode: 'prefer-kimi' }, 'kimi', 'zai', A).cells }, source: 'local' },
    pausePoint: { value: 0.9, source: 'default' } } };
  const r = readReportedSettings(sent);
  assert.equal(r.mode.value, 'custom');
  assert.equal(r.moveTable.from, 'prefer-kimi');
  assert.equal(r.moveTable.source, 'local');
  assert.equal(cellOf(r.moveTable.cells, 'kimi', 'zai'), A);
  assert.equal(cellOf(r.moveTable.cells, 'kimi', 'codex'), W);
  assert.equal(cellOf(r.moveTable.cells, 'claude', 'zai'), W, 'the rest is the mode it started from');
  for (const [from, to] of MOVE_ROWS.flatMap(f => MOVE_ROWS.filter(t => t !== f).map(t => [f, t]))) assert.ok(CELL_VALUES.includes(r.moveTable.cells[from][to]));
  // No raw snapshot: the reported table has exactly the typed shape.
  assert.deepEqual(Object.keys(r.moveTable).sort(), ['cells', 'from', 'source']);

  const withTable = (moveTable) => readReportedSettings({ routingSettings: { ...sent.routingSettings, moveTable } }).moveTable;
  assert.equal(withTable(undefined), null, 'a pool that reports no table (a preset on an older 2b build) reads as not reported');
  assert.equal(withTable({ value: { version: 2, from: 'sticky', cells: presetMoveTable('sticky') }, source: 'local' }), null);
  assert.equal(withTable({ value: { version: 1, from: 'sticky', cells: { claude: { zai: 'never' } } }, source: 'local' }), null);
  assert.equal(withTable({ value: { version: 1, from: 'sticky', cells: { ...presetMoveTable('sticky'), kimi: { claude: A, zai: 'maybe', codex: W } } }, source: 'local' }), null);
  assert.equal(withTable({ value: { version: 1, from: 'sticky', cells: presetMoveTable('sticky') }, source: 'mystery' }), null);
  assert.equal(withTable({ value: { version: 1, from: 'made-up', cells: presetMoveTable('sticky') }, source: 'local' }).from, null, 'an unknown origin is not shown as a mode');
  // A preset-mode pool sends its projection: read back as cells with their source, and the mode stays the mode.
  const preset = readReportedSettings({ routingSettings: { version: 1, mode: { value: 'balance', source: 'local' }, moveTable: { value: { version: 1, from: 'balance', cells: presetMoveTable('balance') }, source: 'default' } } });
  assert.equal(preset.mode.value, 'balance');
  assert.equal(preset.moveTable.source, 'default');
  assert.equal(preset.moveTable.cells.codex.zai, A);
});

test('status lines: the typed table for a custom install; the g/k lines for a sticky preset; an older pool as before', () => {
  const cells = editTable({ routingMode: 'prefer-kimi' }, 'kimi', 'zai', A).cells;
  assert.deepEqual(routingSettingsStatusLines({ routingSettings: { version: 1, mode: { value: 'custom', source: 'local' }, moveTable: { value: { version: 1, from: 'prefer-kimi', cells }, source: 'local' }, pausePoint: { value: 0.9, source: 'default' } } }), [
    'Routing mode:   Custom (started from Prefer Kimi) (local)',
    // From the reported cells, never the inert g/k keys.
    'Claude → GLM:   When out (local)',
    'Claude → Kimi:  Anytime (local)',
    'Move-over table (local), row = where a chat started:',
    '  Claude  → GLM When out · → Kimi Anytime · → ChatGPT When out',
    '  GLM     → Claude Anytime · → Kimi Anytime · → ChatGPT When out',
    '  Kimi    → Claude Anytime · → GLM Anytime · → ChatGPT When out',
    '  ChatGPT → Claude Anytime · → GLM Anytime · → Kimi Anytime',
    'Pause point:    90% for Claude and ChatGPT (default)',
  ]);
  const sticky = { routingSettings: { version: 1, mode: { value: 'sticky', source: 'default' }, claudeToGlm: { value: 'when-exhausted', source: 'local' }, claudeToKimi: { value: 'never', source: 'default' }, pausePoint: { value: 0.9, source: 'default' } } };
  assert.deepEqual(routingSettingsStatusLines(sticky), [
    'Routing mode:   One account per session (default)',
    'Claude → GLM:   when out (local)',
    'Claude → Kimi:  never (default)',
    'Pause point:    90% for Claude and ChatGPT (default)',
  ]);
  assert.deepEqual(routingSettingsStatusLines({ switchThreshold: 0.95 }), ['Switch at:      95% usage']);
});

test('a per-account pause point goes through the existing account-change API, guarded', () => {
  const entry = { name: 'a1', type: 'oauth', accessToken: 't', refreshToken: 'r' };
  const disk = { accounts: [clone(entry)] };
  const out = applyTuiAccountChange(disk, { collection: 'accounts', before: clone(entry), after: { ...entry, sessionThreshold: 0.8 }, fields: ['sessionThreshold'] });
  assert.equal(out.sessionThreshold, 0.8);
  assert.deepEqual(Object.keys(out).sort(), ['accessToken', 'name', 'refreshToken', 'sessionThreshold', 'type'], 'no other field is added');
  // Reset: the field is omitted from `after`, which the API reads as "remove it".
  const reset = applyTuiAccountChange(disk, { collection: 'accounts', before: clone(out), after: entry, fields: ['sessionThreshold'] });
  assert.equal(Object.hasOwn(reset, 'sessionThreshold'), false);
  assert.deepEqual(reset, entry);
  // The guard: only a real fraction in (0, 1] is a pause point.
  for (const v of [0, -0.1, 1.01, NaN, '0.8', null, undefined, Infinity]) assert.equal(sessionThresholdOf({ sessionThreshold: v }), null, String(v));
  assert.equal(sessionThresholdOf({ sessionThreshold: 1 }), 1);
  assert.equal(sessionThresholdOf({ sessionThreshold: 0.9 }), 0.9);
  assert.equal(sessionThresholdOf({}), null);
});
