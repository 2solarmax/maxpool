// The editable routing screen (routing-settings design 2 to 6, stages 2b to 5).
// PRESENTATION ONLY: pure helpers and line builders. The terminal (tui.js) owns the
// keys, the saves and the router calls; nothing here decides where a request goes.
// Lines are returned whole and uncut: tui.js fits them to the width with truncLine,
// which understands colour codes (cutting a coloured string by .length breaks it).
import { CELL_LABEL, PROVIDER_LABEL } from './routing-settings.js';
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
const red = (s) => S(31, s);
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
const pad = (txt, w) => txt + ' '.repeat(Math.max(0, w - txt.length));
const title = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

/** A fresh editor. `view` is what the screen shows; the table cursor starts on
 *  Claude → GLM, the cell that mattered on 2026-12-14. */
export function createPanelState() {
  return {
    view: 'main',   // main | cell | preset | threshold | cap | pinAccount | pinDuration | switches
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
    help: 'The chat\'s current account and each person\'s own accounts outrank the provider order.' },
  { id: 'localFirst', label: 'Use this Mac\'s accounts before cloud',
    help: 'When a local and a cloud account can both serve, the local one wins.' },
  { id: 'wideBusyWait', label: 'Wait for a busy account on every account type',
    help: 'Today only a warm Claude chat on a cloud account waits. This extends the wait to all.' },
];

export const PEAK_FAMILIES = ['claude', 'zai', 'kimi', 'codex'];

/** The pin banner, on every screen: `Pinned to <account> · ends 15:40 · 39m left`. A pin
 *  saved before pins had an end has none; it ends when the pool restarts (design 8.4). */
export function pinBanner({ account, endAt }, now = Date.now(), unpinKey = true) {
  const end = endAt != null ? `ends ${clock(endAt)} · ${remaining(endAt - now)} left` : 'ends when the pool restarts';
  return ` ${yellow(`Pinned to ${account}`)} ${dim(`· ${end}`)}${unpinKey ? `${dim(' · ')}${bold('a')} Unpin` : ''}`;
}

/** The move-over table, the cursor cell in brackets. */
export function tableLines(cells, sel) {
  if (!cells) return [` ${dim('Where a chat may move: the router has not reported its cells')}`];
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

/** The control rows under the table. Each shows the value in force and its key. */
export function controlLines(ctx) {
  const pct = (x) => `${Math.round(x * 100)}%`;
  const onOff = (v) => (v ? green('on') : yellow('off'));
  const out = [];
  const pp = ctx.pausePoint;
  out.push(` ${bold('t')} Pause point  Claude and ChatGPT ${cyan(pct(pp?.value ?? 0.9))}${pp?.source && pp.source !== 'default' ? dim(` · ${pp.source}`) : ''} ${dim('· GLM and Kimi 100%')}`);
  out.push(` ${bold('u')} Account cap  ${dim('this Mac\'s accounts only; cloud caps are set on the cloud')}`);
  const pk = ctx.peak;
  const cap = pk.cap >= 1 ? 'off' : pk.cap === 0 ? 'never in peak' : pct(pk.cap);
  out.push(` ${bold('[')}${bold(']')} Peak  ${cyan(PROVIDER_LABEL[pk.family])}  ${bold('d')} ${pk.depreference ? yellow('back of queue') : 'normal order'}  ${bold('c')} back of queue from ${cyan(cap)}${pk.windows ? '' : dim('  · no peak hours set')}`);
  const on = SWITCHES.filter(sw => ctx.switches?.[sw.id]).length;
  out.push(` ${bold('s')} Order of choice  ${on ? yellow(`${on} of ${SWITCHES.length} switches on`) : dim('today\'s order (all three off)')}`);
  out.push(` ${bold('p')} Pin  ${ctx.pin ? `${cyan(ctx.pin.account)} ${dim('· a unpin')}` : dim('no account pinned · choose one, then how long')}`);
  out.push(` ${bold('b')} Wait for busy account ${cyan(ctx.busyWait)}   ${bold('w')} Count the week when ordering ${onOff(ctx.weeklyAware)}`);
  out.push(` ${bold('e')} Per-person routing ${onOff(ctx.perPerson)} ${dim('· this pool')}`);
  return out;
}

/** The cell choice: the three values, the current one marked. */
export function cellChoiceLines(pair, current, pick) {
  const out = [` ${bold(`${PROVIDER_LABEL[pair.from]} → ${PROVIDER_LABEL[pair.to]}`)}  ${dim('up/down choose · Enter next · Esc cancel')}`];
  CELL_VALUES.forEach((v, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${CELL_LABEL[v]}${v === current ? dim('  (in force)') : ''}`));
  out.push(...wrap('Never: waits for its own provider. When out: moves only when its own provider is out. Anytime: may move on any turn.'));
  return out;
}

export function presetChoiceLines(modes, current, pick, edited) {
  const out = [` ${bold('Preset')}  ${dim('fills the whole table')}${edited ? yellow(' · replaces your edited cells') : ''}`];
  modes.forEach((m, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${m.label}${m.id === current ? dim('  (in force)') : ''}`));
  if (modes[pick]) out.push(...wrap(modes[pick].help));
  return out;
}

/** The pause-point editor. Pick a target, then type a percentage 1-100. */
export function thresholdLines(targets, st) {
  const pct = (x) => `${Math.round(x * 100)}%`;
  const out = [` ${bold('5-hour pause point')}`, ...wrap('An account stops taking new chats at this share of its 5-hour window.')];
  if (!st.typing) {
    targets.forEach((t, i) => out.push(` ${i === st.pick ? cyan('›') : ' '} ${t.label}  ${cyan(pct(t.value))}${t.own ? dim(' · its own') : t.isDefault ? '' : dim(' · default')}`));
    out.push(` ${dim('up/down choose · Enter type a percentage · Esc back')}`);
    return out;
  }
  const t = st.target;
  out.push(` ${bold(t.label)}  ${dim('now')} ${cyan(pct(t.value))}${t.isDefault ? '' : dim(' · blank removes its own value')}`);
  out.push(...wrap('New turns stop at this point; a reply already running is not cut by it. Readings lag about a minute and parallel chats keep using the window, so at 100% a running reply can end on a provider refusal. The ceiling rises toward this point as the window nears its reset.'));
  out.push(` Type 1-100: ${cyan(st.buf)}${dim(st.buf ? '%' : ' e.g. 90')}   ${dim('Enter save · Esc cancel')}`);
  return out;
}

export function capLines(accounts, st) {
  if (!st.typing) {
    const out = [` ${bold('Usage cap')}  ${dim('this Mac\'s accounts only')}`];
    if (!accounts.length) out.push(` ${dim('No local account to cap. Cloud accounts are capped on the cloud.')}`);
    accounts.forEach((a, i) => out.push(` ${i === st.pick ? cyan('›') : ' '} ${a.name}${a.cap != null ? dim(`  cap ${Math.round(a.cap * 100)}%`) : ''}`));
    out.push(` ${dim('up/down choose · Enter type a cap · Esc back')}`);
    return out;
  }
  return [` ${bold(`Cap for ${st.target.name}`)}`, ...wrap('1-99 keeps the rest free early in each window and opens up near the reset. A leading f makes it fixed. Blank removes the cap.'),
    ` Type: ${cyan(st.buf)}   ${dim('Enter save · Esc cancel')}`];
}

export function pinAccountLines(accounts, pick) {
  const out = [` ${bold('Pin one Claude account')}`, ...wrap('It gets every request it can take; the others only cover for it.')];
  accounts.forEach((a, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${a.name}`));
  out.push(` ${dim('up/down choose · Enter next: how long · Esc cancel')}`);
  return out;
}

export function pinDurationLines(account, pick) {
  const out = [` ${bold(`How long should the pin on ${account} last?`)}  ${dim('a choice is required')}`];
  PIN_DURATIONS.forEach((d, i) => out.push(` ${i === pick ? cyan('›') : ' '} ${d.label}`));
  out.push(...wrap('Enter pins it, Esc cancels. The end time survives a restart. A paused or capped pinned account is skipped.'));
  return out;
}

export function switchesLines(switches, pick) {
  const out = [` ${bold('Order of choice')}`, ...wrap('Each switch is off on a fresh install; off keeps today\'s routing.')];
  SWITCHES.forEach((sw, i) => {
    out.push(` ${i === pick ? cyan('›') : ' '} ${switches?.[sw.id] ? green('on ') : yellow('off')} ${sw.label}`);
    if (i === pick) out.push(...wrap(sw.help, 78, '     '));
  });
  out.push(` ${dim('up/down choose · Enter flip · Esc back')}`);
  return out;
}

export { title, red };
