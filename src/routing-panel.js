// The editable routing screen (routing-settings design 2 to 6, stages 2b to 5).
// PRESENTATION ONLY: pure helpers and line builders. The terminal (tui.js) owns the
// keys, the saves and the router calls; nothing here decides where a request goes.
// Lines are returned whole and uncut: tui.js fits them to the width with truncLine,
// which understands colour codes (cutting a coloured string by .length breaks it).
import { accountOrderText, CELL_LABEL, PROVIDER_LABEL } from './routing-settings.js';
import { providersFor } from './account-order.js';
import { CELL_VALUES, MOVE_ROWS } from './move-table.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const PIN_DURATIONS = [
  { id: '1h', label: '1 hour' },
  { id: '4h', label: '4 hours' },
  { id: 'tomorrow', label: 'until tomorrow' },
  { id: 'today', label: 'the rest of the day' },
];

/** A pin's end time. "Until tomorrow" is the next 04:00 local, "the rest of the day" the
 *  next midnight local; both are computed here and stored as an epoch, never as a word. */
export function pinEndTime(id, now = Date.now()) {
  if (id === '1h') return now + HOUR;
  if (id === '4h') return now + 4 * HOUR;
  const local = new Date(now);
  const midnight = new Date(local.getFullYear(), local.getMonth(), local.getDate()).getTime();
  if (id === 'today') return midnight + 24 * HOUR;
  if (id === 'tomorrow') return now < midnight + 4 * HOUR ? midnight + 4 * HOUR : midnight + 28 * HOUR;
  return null;
}

/** `15:40` in the machine's zone. */
export function clock(endAt) {
  const d = new Date(endAt);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** `2h05m` or `39m`. */
export function remaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const mins = Math.floor(ms / MINUTE);
  return mins >= 60 ? `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}m` : `${mins}m`;
}

const S = (code, s) => `\x1b[${code}m${s}\x1b[0m`;
const bold = (s) => S(1, s);
const dim = (s) => S(2, s);
const green = (s) => S(32, s);
const yellow = (s) => S(33, s);
const cyan = (s) => S(36, s);
/** Word-wrap plain text to `w` columns, each line dimmed with `indent`. Explanations are
 *  wrapped, never cut: a sentence cut at the edge explains nothing. */
export function wrap(text, w = 78, indent = ' ') {
  const out = []; let line = '';
  for (const word of String(text).split(/\s+/)) {
    if (line && indent.length + line.length + 1 + word.length > w) { out.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out.map(l => `${indent}${dim(l)}`);
}
/** A window of at most `max` rows around the cursor, with how many are hidden each side.
 *  `row(item, index)` renders one; the lists never run past a short terminal. */
export function listWindow(items, pick, max, row) {
  const n = items.length;
  if (!(max >= 1) || n <= max) return items.map(row);
  const start = Math.max(0, Math.min(n - max, pick - Math.floor(max / 2)));
  const out = items.slice(start, start + max).map((it, i) => row(it, start + i));
  if (start > 0) out.unshift(` ${dim(`↑ ${start} more`)}`);
  if (start + max < n) out.push(` ${dim(`↓ ${n - start - max} more`)}`);
  return out;
}
const pad = (txt, w) => txt + ' '.repeat(Math.max(0, w - txt.length));

/** A fresh editor. `view` is what the screen shows; the table cursor starts on
 *  Claude → GLM, the cell that mattered on 2026-12-14. */
export function createPanelState() {
  return {
    view: 'main',   // main | cell | preset | threshold | cap | pinAccount | pinDuration | order | sharing
    cell: { from: 'claude', to: 'zai' },
    pick: 0,        // the highlighted choice in whichever list view is open
    buf: '',        // digits typed in the threshold and cap editors
    typing: false,  // the threshold or cap editor is taking digits (after a target is chosen)
    target: null,   // the account or install default being edited
    pinAccount: null,
    peakFamily: 'zai',
    notice: null,   // one line: the last outcome or a failure, shown until the next key
    saveBusy: false,
  };
}

/** The twelve editable cells in reading order; a diagonal is never a stopping place. */
export const CELL_ORDER = MOVE_ROWS.flatMap(from => MOVE_ROWS.filter(to => to !== from).map(to => ({ from, to })));

/** One arrow step. Left and right walk the twelve cells in reading order (skipping the
 *  diagonal); up and down move to the same column in the next row, or the nearest cell
 *  in that row when the column is the diagonal. Wraps at the edges. */
export function moveCursor(cur, dir) {
  const rowOf = (c) => MOVE_ROWS.indexOf(c.from);
  const colOf = (c) => MOVE_ROWS.indexOf(c.to);
  if (dir === 'right' || dir === 'left') {
    const i = CELL_ORDER.findIndex(c => c.from === cur.from && c.to === cur.to);
    const n = CELL_ORDER.length;
    return { ...CELL_ORDER[(Math.max(0, i) + (dir === 'right' ? 1 : n - 1)) % n] };
  }
  if (dir === 'up' || dir === 'down') {
    const rows = MOVE_ROWS.length;
    const r = (rowOf(cur) + (dir === 'down' ? 1 : rows - 1)) % rows;
    const wanted = colOf(cur);
    const from = MOVE_ROWS[r];
    // The diagonal is skipped: land on the next column to the right (wrapping) that is not it.
    for (let step = 0; step < MOVE_ROWS.length; step++) {
      const to = MOVE_ROWS[(wanted + step) % MOVE_ROWS.length];
      if (to !== from) return { from, to };
    }
  }
  return { ...cur };
}

/** The mode line's wording: a saved table reads `custom (started from <Mode>)`. */
export function modeWord(scheduler, presetLabel, startedFromLabel) {
  if (!scheduler?.moveTable) return presetLabel;
  return startedFromLabel ? `custom (started from ${startedFromLabel})` : 'custom';
}

export const SWITCHES = [
  { id: 'orderedChoice', label: 'Keep a chat on its account first',
    help: 'The chat\'s current account and each person\'s own accounts outrank the account order.' },
  { id: 'wideBusyWait', label: 'Wait for a busy cloud account: any chat already on it, any size',
    help: 'A chat already on a busy cloud account waits for it, whatever its size. Today only a large warm Claude chat does. Accounts on this Mac do not wait yet.' },
];

/** Said under the table and under the pause point: which accounts a setting governs. */
export const APPLIES_TO = 'For this Mac\'s accounts. Cloud accounts follow the cloud\'s edited table, else this Mac\'s earlier Claude → GLM/Kimi keys (one-account mode; not on screen).';

export const PEAK_FAMILIES = MOVE_ROWS;

/** The pin banner, on every screen: `Pinned to <account> · ends 15:40 · 39m left`. A pin
 *  saved before pins had an end has none; it shows `no end set` and a restart keeps it. */
export function pinBanner({ account, endAt }, now = Date.now(), where = 'routing') {
  const end = endAt != null ? `ends ${clock(endAt)} · ${remaining(endAt - now)} left` : 'no end set';
  // `a` unpins only on the routing screen; elsewhere it opens Accounts.
  const how = where === 'routing' ? `${bold('a')} Unpin` : `${bold('m')} then ${bold('a')} to unpin`;
  return ` ${yellow(`Pinned to ${account}`)} ${dim(`· ${end}`)}${dim(' · ')}${how}`;
}

/** The move-over table, the cursor cell in brackets. */
export function tableLines(cells, sel) {
  const col = 11;
  const out = [` Where a chat may move ${dim('· row: where it started · column: where it may go')}`];
  out.push(`   ${pad('', 9)}${MOVE_ROWS.map(to => dim(pad(PROVIDER_LABEL[to], col))).join('')}`);
  for (const from of MOVE_ROWS) {
    const cellsText = MOVE_ROWS.map(to => {
      if (to === from) return dim(pad('—', col));
      const v = cells[from]?.[to];
      const txt = v ? CELL_LABEL[v] : 'n/a';
      const on = sel && sel.from === from && sel.to === to;
      const shown = pad(on ? `[${txt}]` : txt, col);
      return v === 'never' ? yellow(shown) : v === 'anytime' ? cyan(shown) : shown;
    }).join('');
    out.push(`   ${pad(PROVIDER_LABEL[from], 9)}${cellsText}`);
  }
  return out;
}

export const NO_PEAK_NOTE = dim('   No peak hours set for it: d and c do nothing until a window is.');

/** The control rows under the table. Each shows the value in force and its key. */
export function controlLines(ctx) {
  const pct = (x) => `${Math.round(x * 100)}%`;
  const onOff = (v) => (v ? green('on') : yellow('off'));
  const tag = (k) => (ctx.tags?.[k] ? ` ${ctx.tags[k]}` : '');
  const out = [];
  const pp = ctx.pausePoint;
  out.push(` ${bold('t')} Pause point  Claude and ChatGPT ${cyan(pct(pp?.value ?? 0.9))}${tag('pause')} ${dim('· GLM and Kimi 100%')}`);
  out.push(` ${bold('u')} Account cap  ${dim('this Mac\'s accounts only; cloud caps are set on the cloud')}`);
  const pk = ctx.peak;
  const share = pk.cap >= 1 ? 'off' : pct(pk.cap);
  const capPart = pk.cap === 0
    ? `${bold('c')} ${yellow('No requests during peak hours')}`
    : `${bold('c')} back of queue from ${cyan(share)}`;
  // Every word fits 80 columns: no "peak hours set" note on the row (the provider has none
  // when d and c read as shipped and no window is in force; the help under the row says it).
  out.push(` ${bold('[')}${bold(']')} Peak  ${cyan(PROVIDER_LABEL[pk.family])}  ${bold('d')} ${pk.depreference ? yellow('back of queue') : 'normal order'}  ${capPart}${tag('peak')}`);
  if (!pk.windows) out.push(NO_PEAK_NOTE);
  const on = SWITCHES.filter(sw => ctx.switches?.[sw.id]).length;
  out.push(` ${bold('s')} Account order  ${cyan(accountOrderText(ctx.order))}${on ? yellow(` +${on} switch${on > 1 ? 'es' : ''}`) : ''}${tag('order')}`);
  out.push(` ${bold('p')} Pin  ${ctx.pin ? `${cyan(ctx.pin.account)} ${dim('· a unpin')}` : dim('no account pinned · choose one, then how long')}`);
  out.push(` ${bold('b')} Wait for busy account ${cyan(ctx.busyWait)}${tag('busy')}   ${bold('w')} Count the week ${onOff(ctx.weeklyAware)}${tag('weekly')}`);
  out.push(` ${bold('e')} Per-person routing ${onOff(ctx.perPerson)}${tag('perPerson')} ${dim('· this pool')}${ctx.sharing ? `   ${bold('x')} Sharing ${cyan(ctx.sharing)}` : ''}`);
  return out;
}

/** The cell choice: the three values, the current one marked. */
export function cellChoiceLines(pair, current, pick) {
  const out = [` ${bold(`${PROVIDER_LABEL[pair.from]} → ${PROVIDER_LABEL[pair.to]}`)}  ${dim('up/down choose · Enter next · Esc cancel')}`];
  CELL_VALUES.forEach((v, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${CELL_LABEL[v]}${v === current ? dim('  (in force)') : ''}`));
  out.push(...wrap('Never: waits for its own provider. When out: a chat under way moves only when its own provider is out (its local accounts, for a move to a local account, when local comes first). Anytime: may move on any turn.'));
  return out;
}

const PLACE_ROW = { local: 'Local accounts, then cloud', cloud: 'Cloud accounts, then local', any: 'Local and cloud together' };

/** What a routing mode does to the provider list, or null when it leaves it alone. */
const modeOverOrder = (mode) => (mode === 'balance' ? 'Balance all treats every provider alike: only the first line applies.'
  : { 'prefer-claude': 'Prefer Claude puts Claude first, then this list.', 'prefer-zai': 'Prefer GLM puts GLM first, then this list.',
    'prefer-kimi': 'Prefer Kimi puts Kimi first, then this list.' }[mode] ?? null);

/** The account order editor: the place on the first line, the four providers, Z Code's three, then the two
 *  switches that keep a chat on its account. `pick` counts through all of them. */
export function orderLines(order, switches, pick, { mode, tags = {} } = {}) {
  const out = [` ${bold('Account order')}${tags.order ? ` ${tags.order}` : ''}`,
    ...wrap('A new chat gets the first account on this list with room. A chat under way stays on its account while it can.')];
  const mark = (i) => (i === pick ? cyan('›') : ' ');
  out.push(` ${mark(0)} ${PLACE_ROW[order.first]}`);
  order.providers.forEach((p, i) => out.push(` ${mark(i + 1)}   ${i + 1}  ${PROVIDER_LABEL[p]}`));
  const zcode = providersFor(order, 'zcode');
  out.push(` ${dim('Codex uses ChatGPT accounts only. Z Code has its own list, without Claude:')}`);
  zcode.forEach((p, i) => out.push(` ${mark(1 + order.providers.length + i)}   ${i + 1}  ${PROVIDER_LABEL[p]}`));
  const note = modeOverOrder(mode);
  if (note) out.push(` ${yellow(note)}`);
  SWITCHES.forEach((sw, i) => {
    const at = 1 + order.providers.length + zcode.length + i;
    out.push(` ${mark(at)} ${switches?.[sw.id] ? green('on ') : yellow('off')} ${sw.label}${tags[sw.id] ? ` ${tags[sw.id]}` : ''}`);
    if (at === pick) out.push(...wrap(sw.help, 78, '     '));
  });
  out.push(` ${dim('up/down choose · Enter changes: next place, provider up one, switch on/off')}`);
  out.push(` ${dim('r default order · Esc back')}`);
  return out;
}

/** How this pool shares its accounts between people: the choices, the one in force marked. */
export function sharingChoiceLines(choices, current, pick, team = []) {
  const out = [` ${bold('Account sharing')}  ${dim('up/down choose · Enter set · Esc back')}`];
  choices.forEach((c, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${c.label}${c.id === current ? dim('  (in force)') : ''}`));
  if (choices[pick]) out.push(...wrap(`${choices[pick].hint}.`));
  if (team.length) out.push(...wrap(`This pool only. ${team.join(', ')}: set on its host with maxpool per-person <policy>.`));
  return out;
}

export function presetChoiceLines(modes, current, pick, replaces) {
  const out = [` ${bold('Preset')}  ${dim('fills the whole table')}${replaces ? yellow(` · replaces ${replaces}`) : ''}`];
  modes.forEach((m, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${m.label}${m.id === current ? dim('  (in force)') : ''}`));
  if (modes[pick]) out.push(...wrap(modes[pick].help));
  return out;
}

/** The pause-point editor. Pick a target, then type a percentage 1-100. */
export function thresholdLines(targets, st, max = 8) {
  const pct = (x) => `${Math.round(x * 100)}%`;
  const out = [` ${bold('5-hour pause point')}`, ...wrap('An account stops taking new chats at this share of its 5-hour window.')];
  if (!st.typing) {
    out.push(...wrap('Below 100% because readings can lag, a running reply keeps using the window, and a refusal costs a move.'));
    out.push(...listWindow(targets, st.pick, max, (t, i) => ` ${i === st.pick ? cyan('›') : ' '} ${t.label}  ${cyan(pct(t.value))}${t.own ? dim(' · its own') : t.isDefault ? '' : dim(' · default')}`));
    out.push(` ${dim('up/down choose · Enter type a percentage · Esc back')}`);
    return out;
  }
  const t = st.target;
  out.push(` ${bold(t.label)}  ${dim('now')} ${cyan(pct(t.value))}${t.isDefault ? '' : dim(' · blank removes its own value')}`);
  out.push(...wrap('New turns stop at this point; a reply already running is not cut by it. Readings can lag and parallel chats keep using the window, so at 100% a running reply can end on a provider refusal. The ceiling rises toward this point as the window nears its reset.'));
  out.push(` Type 1-100: ${cyan(st.buf)}${dim(st.buf ? '%' : ' e.g. 90')}   ${dim('Enter save · Esc cancel')}`);
  return out;
}

export function capLines(accounts, st, max = 8) {
  if (!st.typing) {
    const out = [` ${bold('Usage cap')}  ${dim('this Mac\'s accounts only')}`];
    if (!accounts.length) out.push(` ${dim('No local account to cap. Cloud accounts are capped on the cloud.')}`);
    out.push(...listWindow(accounts, st.pick, max, (a, i) => ` ${i === st.pick ? cyan('›') : ' '} ${a.name}${a.cap != null ? dim(`  cap ${Math.round(a.cap * 100)}%`) : ''}`));
    out.push(` ${dim('up/down choose · Enter type a cap · Esc back')}`);
    return out;
  }
  return [` ${bold(`Cap for ${st.target.name}`)}`, ...wrap('1-99 keeps the rest free early in each window and opens up near the reset. A leading f makes it fixed. Blank removes the cap.'),
    ` Type: ${cyan(st.buf)}   ${dim('Enter save · Esc cancel')}`];
}

export function pinAccountLines(accounts, pick, max = 8) {
  const out = [` ${bold('Pin one Claude account')}`, ...wrap('It gets every request it can take; the others only cover for it.')];
  out.push(...listWindow(accounts, pick, max, (a, i) => ` ${i === pick ? cyan('›') : ' '} ${a.name}`));
  out.push(` ${dim('up/down choose · Enter next: how long · Esc cancel')}`);
  return out;
}

export function pinDurationLines(account, pick, now = Date.now()) {
  const out = [` ${bold(`How long should the pin on ${account} last?`)}  ${dim('a choice is required')}`];
  PIN_DURATIONS.forEach((d, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${d.label} ${dim(`(ends ${clock(pinEndTime(d.id, now))})`)}`));
  out.push(...wrap('Enter pins it, Esc cancels. The end time survives a restart. A paused or capped pinned account is skipped.'));
  return out;
}
