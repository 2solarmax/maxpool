// The move-over table: where a chat may go when its provider runs out (routing-settings
// design, sections 3.1, 3.4, 8.2 and 10.1). One cell per ordered pair of providers:
//   never     the chat waits for its own provider, even if another provider is idle
//   when-out  the chat moves only when no account of its own provider can take it now; with
//             local accounts first, a move to a local account needs only the local ones out
//   anytime   the chat may move on any turn: the two providers share one place in the order
//
// NOTHING CHANGES UNTIL A CELL IS EDITED. An install without `scheduler.moveTable` is routed
// exactly as before: the mode and the keys g, k and o decide, through the code that has
// always read them. cellsFor() only derives what those settings produce, for the screen
// (design 3.4 item 1) and for the table the first edit saves (8.2).
//
// The saved shape is { version: 1, from, cells }. `from` is the snapshot design 8.2 keeps:
// the mode the install was on when the first cell was edited, so the screen can say
// "custom (started from …)". The legacy raw keys are the rest of the snapshot and are NOT
// modified by an edit: the snapshot is the untouched mode and keys left on disk, so
// `clearMoveTable` (return to the mode) needs to delete one key and nothing else.
//
// A chat reads the ROW OF THE PROVIDER IT BELONGS TO, never the row of the provider it is
// temporarily on (3.1): a detour grants nothing.
export const MOVE_TABLE_VERSION = 1;
export const CELL_VALUES = ['never', 'when-out', 'anytime'];
export const MOVE_ROWS = ['claude', 'zai', 'kimi', 'codex'];
/** The five routing modes of design 3.4, by id. */
export const MOVE_MODES = ['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi', 'sticky'];
const CELLS = new Set(CELL_VALUES);
const A = 'anytime', W = 'when-out', N = 'never';
const has = (o, k) => Object.hasOwn(o || {}, k);

/** The table a routing mode and the keys g, k, o produce TODAY, read from the router.
 *  `g` and `k` are each provider's `claudeFallback` once an unset value has inherited the
 *  legacy policy; `o` is ChatGPT's `sessionRouting` ('cross-provider' unless set). */
export function presetMoveTable(mode, g = 'never', k = 'never', o = undefined) {
  const codexRow = o === 'same-provider' ? { claude: N, zai: N, kimi: N } : { claude: A, zai: A, kimi: A };
  switch (mode) {
    case 'balance':
      return { claude: { zai: A, kimi: A, codex: A }, zai: { claude: A, kimi: A, codex: A }, kimi: { claude: A, zai: A, codex: A }, codex: codexRow };
    case 'prefer-claude':
      return { claude: { zai: W, kimi: W, codex: W }, zai: { claude: A, kimi: W, codex: W }, kimi: { claude: A, zai: A, codex: W }, codex: codexRow };
    case 'prefer-zai':
      return { claude: { zai: A, kimi: W, codex: W }, zai: { claude: A, kimi: W, codex: W }, kimi: { claude: A, zai: A, codex: W }, codex: codexRow };
    case 'prefer-kimi':
      return { claude: { zai: W, kimi: A, codex: W }, zai: { claude: A, kimi: A, codex: W }, kimi: { claude: A, zai: W, codex: W }, codex: codexRow };
    case 'sticky': {
      // Under sticky the two keys govern the PROVIDER, not only Claude chats: a provider
      // on Never takes no compatible chat while Claude can serve (verified on the released
      // router). GLM → Kimi and Kimi → GLM are Never unless both keys are open.
      const open = (v) => (v === 'never' ? N : v === 'always' ? A : W);
      return {
        claude: { zai: open(g), kimi: open(k), codex: W },
        zai: { claude: A, kimi: k !== 'never' ? W : N, codex: W },
        kimi: { claude: A, zai: g !== 'never' ? W : N, codex: W },
        codex: o === 'same-provider' ? codexRow : { claude: A, zai: g === 'never' ? N : A, kimi: k === 'never' ? N : A },
      };
    }
    default:
      return null;
  }
}

/** The table design 10.1 chose for a NEW install: Claude → GLM and Claude → Kimi When out,
 *  GLM ↔ Kimi and ChatGPT → GLM and Kimi Never, every other cell as the shipped sticky
 *  default has it. New installs only: an install that existed before that release keeps the
 *  values it had (8.1), except an unset Claude → GLM (unsetFallback). */
export function newInstallMoveTable() {
  const cells = presetMoveTable('sticky');
  cells.claude.zai = W;
  cells.claude.kimi = W;
  return { version: MOVE_TABLE_VERSION, from: 'sticky', cells };
}


/** True when `cells` is a complete table: every off-diagonal cell is a known value. */
export function validCells(cells) {
  return Boolean(cells) && typeof cells === 'object' && !Array.isArray(cells)
    && MOVE_ROWS.every(from => cells[from] && typeof cells[from] === 'object' && !Array.isArray(cells[from])
      && MOVE_ROWS.every(to => from === to || CELLS.has(cells[from][to])));
}

/** A private copy of a complete table. */
const copyCells = (cells) => Object.fromEntries(MOVE_ROWS.map(from => [from, { ...cells[from] }]));

/** The saved table, or null when none is in force (never edited, or unreadable: a wrong
 *  version, a missing or unknown cell, a non-object). Returns a copy, so a caller can
 *  neither mutate the saved table nor be surprised by a later write. */
export function readMoveTable(scheduler) {
  const t = scheduler?.moveTable;
  if (!t || typeof t !== 'object' || Array.isArray(t) || t.version !== MOVE_TABLE_VERSION || !validCells(t.cells)) return null;
  return { version: MOVE_TABLE_VERSION, from: typeof t.from === 'string' ? t.from : null, cells: copyCells(t.cells) };
}

/** The decision for a move from the chat's provider `from` to the candidate's `family`.
 *  Inside one provider (from === family) the table says nothing: null. */
export function cellOf(cells, from, family) {
  if (from === family) return null;
  return has(cells, from) && has(cells[from], family) ? cells[from][family] : N;
}

/** One cell changed in a copy; nothing else moves. */
export function withCell(cells, from, to, value) {
  if (from === to || !has(cells, from) || !has(cells[from], to) || !CELLS.has(value)) throw new RangeError('not a move-over cell');
  return { ...cells, [from]: { ...cells[from], [to]: value } };
}

/** True when every cell of two tables is equal. */
export function sameCells(a, b) {
  return MOVE_ROWS.every(from => MOVE_ROWS.every(to => from === to || a?.[from]?.[to] === b?.[from]?.[to]));
}


/** The mode the router resolves for a scheduler block, with the legacy upgrade an old
 *  config gets (crossProviderFallbackPolicy with no routingMode). */
function resolvedMode(scheduler) {
  const mode = scheduler?.routingMode;
  if (MOVE_MODES.includes(mode)) return mode;
  const legacy = scheduler?.crossProviderFallbackPolicy;
  return legacy === 'always' ? 'balance' : legacy === 'when-exhausted' ? 'prefer-claude' : 'sticky';
}

/** What an unset `g` or `k` means: the legacy cross-provider policy, except that a legacy
 *  Never, which every config was created with, reads as When out for GLM. GLM is the third
 *  provider of the default account order (owner 2026-12-26), so it has to be reachable
 *  without a setting; Never set for GLM itself still holds. */
export function unsetFallback(provider, legacyPolicy) {
  return provider === 'zai' && legacyPolicy === 'never' ? 'when-exhausted' : legacyPolicy;
}

const isFallback = (v) => v === 'never' || v === 'when-exhausted' || v === 'always';

/** The values of the keys g, k and o as the router reads them. An unset `g` or `k`
 *  follows unsetFallback(); an unset `o` is 'cross-provider'. */
function legacyKeys(scheduler) {
  // The router's defaults carry crossProviderFallbackPolicy 'never', so a raw scheduler that
  // does not spell it out reads as Never; only another value reads as when-exhausted.
  const legacy = scheduler?.crossProviderFallbackPolicy;
  const policy = legacy === undefined || legacy === 'never' ? 'never' : legacy === 'always' ? 'always' : 'when-exhausted';
  const per = (p) => {
    const v = scheduler?.providers?.[p]?.claudeFallback;
    return isFallback(v) ? v : unsetFallback(p, policy);
  };
  const codex = scheduler?.providers?.codex?.sessionRouting ?? scheduler?.sessionRouting;
  return { g: per('zai'), k: per('kimi'), o: codex === 'same-provider' ? 'same-provider' : 'cross-provider' };
}

/** All the cells in force for a scheduler block, as the screen shows them:
 *    - a saved table (a cell was edited): its cells;
 *    - otherwise the mode and keys g, k, o projected through presetMoveTable, after the
 *      legacy inheritance the router applies.
 *  Never null: an unknown mode reads as sticky, an unreadable saved table as none. */
export function cellsFor(scheduler) {
  const saved = readMoveTable(scheduler);
  if (saved) return saved.cells;
  const { g, k, o } = legacyKeys(scheduler);
  return presetMoveTable(resolvedMode(scheduler), g, k, o);
}

/** The table the first edit saves (design 8.2): the twelve cells as they stood, with the
 *  mode they came from. A later edit changes one cell of the saved table. `scheduler` is
 *  never mutated: the caller writes the result to `scheduler.moveTable` through the
 *  settings patch. Returns { version: 1, from, cells }. */
export function editTable(scheduler, from, to, value) {
  const saved = readMoveTable(scheduler);
  const cells = saved ? saved.cells : cellsFor(scheduler);
  return { version: MOVE_TABLE_VERSION, from: saved?.from ?? resolvedMode(scheduler), cells: withCell(cells, from, to, value) };
}

/** True on an install that started life with the default table of design 10.1. */
export function isNewInstall(scheduler) {
  return Boolean(scheduler?.moveTableDefaults);
}

/** THE one predicate for "the default table is in force". True only when the install is a
 *  new one AND a table is saved AND its cells equal the default: the marker alone says
 *  nothing (a preset deletes the table, an edit changes it). */
export function isDefaultTable(scheduler) {
  return isNewInstall(scheduler) && Boolean(readMoveTable(scheduler))
    && sameCells(readMoveTable(scheduler).cells, newInstallMoveTable().cells);
}

/** THE one predicate for "the table is edited", i.e. differs from what this install would
 *  use on its own. Everything that labels, warns or restores reads it.
 *    new install   edited unless the saved table IS the default (no table, a changed
 *                  table, or a table left by a preset: all edited)
 *    older install  edited only when a saved table differs from the preset its mode and
 *                  keys produce; no table is the mode's own, not an edit */
export function isCustomTable(scheduler) {
  // A new install departs from its start the moment its saved table is not the default:
  // an edit, a preset (which deletes the table), or both.
  if (isNewInstall(scheduler)) return !isDefaultTable(scheduler);
  const saved = readMoveTable(scheduler);
  return Boolean(saved) && !sameCells(saved.cells, cellsFor({ ...scheduler, moveTable: undefined }));
}

/** The per-account pause point stored on an account's config entry (design 2.5): a real
 *  number in (0, 1], or null when the account has none and follows the install default.
 *  The guard for the terminal's account-change input: anything else is refused, never
 *  coerced. */
export function sessionThresholdOf(entry) {
  const v = entry?.sessionThreshold;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1 ? v : null;
}
