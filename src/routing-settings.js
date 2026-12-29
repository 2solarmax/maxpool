// What the routing settings are and where each value comes from: this pool's, for its status
// and its screens, and a linked pool's, as its status reports them.
//
// NOT DISPLAY ONLY. The router reads readReportedSettings (account-manager._movePolicy): a
// linked pool that reports an edited table has its rows here routed by the cells it sent, so
// a change to what is reported or accepted can change which account a request gets.
// test/routing-settings-baseline.test.js pins the picks recorded on v1.24.146.
//
// A value's source is one of:
//   default  the shipped value (whether or not the config file spells it out)
//   local    set on this pool to something other than the shipped value
//   env      forced by an environment variable
// A linked pool's values arrive in its status as `routingSettings`; the screen labels
// those `cloud`. An older pool sends none, which reads as "not reported".

import { resolveStickyBusyBudget } from './account-manager.js';
import { DEFAULT_PEAK_PROVIDERS } from './peak-window.js';
import { DEFAULT_ACCOUNT_ORDER, providersFor, readAccountOrder, sameAccountOrder, validAccountOrder } from './account-order.js';
import { isCustomTable, isDefaultTable, MOVE_MODES, MOVE_ROWS, cellsFor, readMoveTable, validCells } from './move-table.js';

export const ROUTING_SETTINGS_VERSION = 1;
export const PROVIDER_LABEL = { claude: 'Claude', zai: 'GLM', kimi: 'Kimi', codex: 'ChatGPT' };
export const PLACE_LABEL = { local: 'local first', cloud: 'cloud first', any: 'any place' };
/** `local first · Claude, ChatGPT, GLM, Kimi` */
export const accountOrderText = (o) => `${PLACE_LABEL[o.first]} · ${o.providers.map(p => PROVIDER_LABEL[p]).join(', ')}`;
/** Z Code's own list: `GLM, ChatGPT, Kimi` */
export const zcodeOrderText = (o) => providersFor(o, 'zcode').map(p => PROVIDER_LABEL[p]).join(', ');
export const CELL_LABEL = { never: 'Never', 'when-out': 'When out', anytime: 'Anytime' };

const SHIPPED = {
  routingMode: 'sticky',
  claudeFallback: { zai: 'when-exhausted', kimi: 'never' },
  sessionRouting: 'cross-provider',
  stickyBusyBudgetMs: 60_000,
  weeklyAwareScoring: true,
  switchThreshold: 0.9,
};

const sourceOf = (value, shipped) => (value === shipped ? 'default' : 'local');
const isFallback = (v) => v === 'never' || v === 'when-exhausted' || v === 'always';

/** This pool's routing settings, each as { value, source }. `bands` are the scheduler's
 *  shipped weekly bands, passed in so this file never imports the scheduler defaults. */
export function describeRoutingSettings(am, bands = {}, env = process.env) {
  const s = am?.scheduler || {};
  const mode = s.routingMode || SHIPPED.routingMode;
  const fallback = (p) => {
    const v = am?._claudeFallbackFor?.(p);
    const value = isFallback(v) ? v : SHIPPED.claudeFallback[p];
    return { value, source: sourceOf(value, SHIPPED.claudeFallback[p]) };
  };
  const codex = am?._sessionRoutingFor?.('codex') || SHIPPED.sessionRouting;
  const busy = resolveStickyBusyBudget(s, env);
  const weeklyAware = s.weeklyAwareScoring !== false;
  const pause = Number.isFinite(am?.switchThreshold) ? am.switchThreshold : SHIPPED.switchThreshold;
  const band = (key) => {
    const value = Number(s[key]);
    const shipped = Number(bands[key]);
    const v = Number.isFinite(value) ? value : shipped;
    return { value: Number.isFinite(v) ? v : null, source: Number.isFinite(shipped) && v !== shipped ? 'local' : 'default' };
  };
  const peak = {};
  for (const p of ['zai', 'kimi']) {
    const cfg = am?._peakSettingsFor?.(p);
    if (!cfg) continue;
    const seed = DEFAULT_PEAK_PROVIDERS[p] || {};
    const windows = Array.isArray(cfg.windows) ? cfg.windows.length : 0;
    peak[p] = {
      windows,
      cap: { value: cfg.cap, source: sourceOf(cfg.cap, seed.peakCap) },
      depreference: { value: cfg.depreference !== false, source: sourceOf(cfg.depreference !== false, seed.peakDepreference !== false) },
    };
  }
  // A saved move-over table is the install's own setting: the mode then reads `custom` and the
  // table says which mode it started from. With none, the cells are what the mode and the
  // keys g, k, o produce today (a projection), and no raw snapshot is ever sent.
  const edited = isCustomTable(s);
  const saved = readMoveTable(s);
  const defaultTable = isDefaultTable(s);
  const cells = cellsFor(s);
  const order = readAccountOrder(s);
  const flag = (key) => ({ value: s[key] === true, source: s[key] === true ? 'local' : 'default' });
  return {
    version: ROUTING_SETTINGS_VERSION,
    // `custom` when this pool departs from what it would use untouched: a saved table that is
    // edited, or a new install that replaced its default table with a preset. A linked pool
    // follows the reported cells on that word (account-manager._movePolicy), so what is
    // reported with it must be the cells this pool's own router goes by, whatever they are.
    mode: edited ? { value: 'custom', source: 'local' } : { value: mode, source: sourceOf(mode, SHIPPED.routingMode) },
    ...(defaultTable ? { defaultTable: true } : {}),
    // The cells in force, whatever the mode line says: a saved table (local), the saved
    // default table of a new install (default: nobody chose it), or, with none saved, what
    // the mode and the keys g, k, o produce (a projection, default).
    moveTable: cells ? { value: { version: 1, from: saved?.from ?? mode, cells }, source: saved ? (defaultTable ? 'default' : 'local') : 'default' } : null,
    orderedChoice: flag('orderedChoice'),
    accountOrder: { value: order, source: sameAccountOrder(order, DEFAULT_ACCOUNT_ORDER) ? 'default' : 'local' },
    wideBusyWait: flag('wideBusyWait'),
    claudeToGlm: fallback('zai'),
    claudeToKimi: fallback('kimi'),
    chatgptSessions: { value: codex, source: sourceOf(codex, SHIPPED.sessionRouting) },
    busyWaitMs: { value: busy.ms, source: busy.fromEnv ? 'env' : sourceOf(busy.ms, SHIPPED.stickyBusyBudgetMs) },
    weeklyAware: { value: weeklyAware, source: sourceOf(weeklyAware, SHIPPED.weeklyAwareScoring) },
    pausePoint: { value: pause, source: sourceOf(pause, SHIPPED.switchThreshold) },
    weeklyBands: {
      soft: band('weeklySoftThreshold'),
      reserve: band('weeklyReserveThreshold'),
      critical: band('weeklyCriticalThreshold'),
      exhausted: band('weeklyExhaustedThreshold'),
    },
    peak,
  };
}

const SOURCES = new Set(['default', 'local', 'env']);
const setting = (x, ok) => (x && typeof x === 'object' && SOURCES.has(x.source) && ok(x.value) ? { value: x.value, source: x.source } : null);

/** A linked pool's settings as it reported them, or null when it reported none (an older
 *  pool) or sent something this version does not understand. Never guesses a value. */
export function readReportedSettings(status) {
  const r = status?.routingSettings;
  if (!r || typeof r !== 'object' || r.version !== ROUTING_SETTINGS_VERSION) return null;
  // Only known values: a newer pool's unknown mode must read as not reported, never be shown
  // as some other mode, and nothing from the link is ever printed as raw text.
  const MODES = new Set([...MOVE_MODES, 'custom']);
  const mode = (v) => MODES.has(v);
  const codex = (v) => v === 'same-provider' || v === 'cross-provider';
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  // A table is shown only when every cell is a known value; `from` is shown only as a known mode.
  const t = r.moveTable?.value;
  const table = r.moveTable && SOURCES.has(r.moveTable.source) && t && typeof t === 'object' && t.version === 1 && validCells(t.cells)
    ? { source: r.moveTable.source, from: MODES.has(t.from) ? t.from : null,
        cells: Object.fromEntries(MOVE_ROWS.map(a => [a, { ...t.cells[a] }])) }
    : null;
  const defaultTable = r.defaultTable === true;
  return {
    moveTable: table,
    ...(defaultTable ? { defaultTable: true } : {}),
    orderedChoice: setting(r.orderedChoice, (v) => typeof v === 'boolean'),
    accountOrder: setting(r.accountOrder, validAccountOrder),
    wideBusyWait: setting(r.wideBusyWait, (v) => typeof v === 'boolean'),
    mode: setting(r.mode, mode),
    claudeToGlm: setting(r.claudeToGlm, isFallback),
    claudeToKimi: setting(r.claudeToKimi, isFallback),
    chatgptSessions: setting(r.chatgptSessions, codex),
    busyWaitMs: setting(r.busyWaitMs, (v) => num(v) && v >= 0 && v < 86_400_000),
    weeklyAware: setting(r.weeklyAware, (v) => typeof v === 'boolean'),
    pausePoint: setting(r.pausePoint, (v) => num(v) && v > 0 && v <= 1),
  };
}

/** The routing settings in `maxpool status`, each with where its value comes from. A pool
 *  older than the routing-settings change reports none; then only the pause point is known. */
export function routingSettingsStatusLines(data) {
  const s = readReportedSettings(data);
  if (!s) return [`Switch at:      ${(data.switchThreshold * 100).toFixed(0)}% usage`];
  const FB = { never: 'never', 'when-exhausted': 'when out', always: 'anytime' };
  const MODE = { balance: 'Balance all', 'prefer-claude': 'Prefer Claude', 'prefer-zai': 'Prefer GLM', 'prefer-kimi': 'Prefer Kimi', sticky: 'One account per session' };
  const v = (x, text) => (x ? `${text} (${x.source})` : 'not reported');
  const custom = s.mode?.value === 'custom';
  const arrow = '\u2192';   // the same character the screen uses: "Claude → GLM"
  // With no saved table (a new install that chose a preset) the report's `from` is the preset.
  const modeText = custom
    ? s.moveTable?.from && MODE[s.moveTable.from] ? `Custom (started from ${MODE[s.moveTable.from]})` : 'Custom'
    : `${MODE[s.mode?.value]}${s.defaultTable ? ' \u00b7 default table' : ''}`;
  const lines = [`Routing mode:   ${v(s.mode, modeText)}`];
  if (s.accountOrder) lines.push(`Account order:  ${v(s.accountOrder, accountOrderText(s.accountOrder.value))}`, `  in Z Code:    ${zcodeOrderText(s.accountOrder.value)}`);
  const pause = `Pause point:    ${v(s.pausePoint, `${Math.round((s.pausePoint?.value || 0) * 100)}% for Claude and ChatGPT`)}`;
  // The cells whenever a table is saved or the mode is custom: they are what routes.
  if (s.moveTable?.source === 'local' || s.defaultTable || custom) {
    // From the reported CELLS, never the g/k keys: with a table in force the keys are inert,
    // and a new install's table (Claude → GLM and Kimi When out) would read "never".
    lines.push(`Claude ${arrow} GLM:   ${CELL_LABEL[s.moveTable.cells.claude.zai]} (${s.moveTable.source})`);
    lines.push(`Claude ${arrow} Kimi:  ${CELL_LABEL[s.moveTable.cells.claude.kimi]} (${s.moveTable.source})`);
    if (custom) {
      lines.push(`Move-over table (${s.moveTable.source}), row = where a chat started:`);
      for (const from of MOVE_ROWS) {
        lines.push(`  ${PROVIDER_LABEL[from].padEnd(8)}${MOVE_ROWS.filter(to => to !== from).map(to => `${arrow} ${PROVIDER_LABEL[to]} ${CELL_LABEL[s.moveTable.cells[from][to]]}`).join(' \u00b7 ')}`);
      }
    }
    return [...lines, pause];
  }
  if (s.mode?.value === 'sticky') {
    lines.push(`Claude ${arrow} GLM:   ${v(s.claudeToGlm, FB[s.claudeToGlm?.value])}`);
    lines.push(`Claude ${arrow} Kimi:  ${v(s.claudeToKimi, FB[s.claudeToKimi?.value])}`);
  }
  return [...lines, pause];
}
