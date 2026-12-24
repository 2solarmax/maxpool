// The live routing screen, driven the way an operator drives it: `m` from the normal screen,
// then real keys through the terminal's own dispatch. Used by every test that reads or edits
// a routing setting on screen.
import { TUI, __tuiTest } from '../../src/tui.js';

export const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };

/** Press keys one by one. */
export const press = (tui, ...keys) => { for (const k of keys) tui._key(k); };

/** The whole frame as plain text, at a terminal size. */
export function screen(tui, { W = 80, H = 40 } = {}) {
  const size = { columns: process.stdout.columns, rows: process.stdout.rows };
  let text = '';
  process.stdout.columns = W; process.stdout.rows = H;
  tui._writeScreen = lines => { text = __tuiTest.strip(lines.join('\n')); };
  try { tui._render(); } finally { delete tui._writeScreen; Object.assign(process.stdout, size); }
  return text;
}

/** On the routing screen: open the mode list with `opener` and apply the mode `id`. */
export function chooseMode(tui, id, opener = 'm') {
  tui._key(opener);
  if (tui._panel.view !== 'preset') throw new Error(`the mode list did not open: ${tui._panel.view}`);
  const want = TUI.ROUTING_MODES.findIndex(m => m.id === id);
  while (tui._panel.pick < want) tui._key('down');
  while (tui._panel.pick > want) tui._key('up');
  tui._key('enter');
}

/** On the routing screen: set the cell under the cursor, answering y to the question. */
export function setCell(tui, value) {
  tui._key('enter');
  const want = ['never', 'when-out', 'anytime'].indexOf(value);
  while (tui._panel.pick < want) tui._key('down');
  while (tui._panel.pick > want) tui._key('up');
  tui._key('enter');
  tui._key('y');
}
