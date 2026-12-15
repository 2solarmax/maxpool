// Keys typed while the TUI was busy arrive in ONE stdin read ("ad", "k\r"). The handler
// used to treat any multi-character chunk outside text input as one unknown key and drop
// it, so a fast operator lost keystrokes whenever a frame or a log burst held the event
// loop (seen as the tui-terminal-pty account-write test timing out on Node 20, 2026-12-12).
// A short burst is now handled key by key, in order; a paste is still ignored whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { TUI } from '../src/tui.js';

const oauth = (name) => ({ name, type: 'oauth', accountUuid: `u-${name}`, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });

function tuiWith(names = ['a1', 'a2']) {
  const accounts = names.map(oauth);
  const am = new AccountManager(accounts.map(a => ({ ...a })), 0.9);
  return new TUI({ accountManager: am, config: { accounts }, saveConfig: async () => {} });
}

test('a burst of keys in one read is handled key by key, each in the mode the one before left', () => {
  const tui = tuiWith();
  tui.mode = 'normal';
  tui._onData('ad');            // a: accounts menu, d: start the delete selection
  assert.equal(tui.mode, 'select');
  assert.equal(tui.selAction, 'delete');
  tui._onData('k\r');           // up, then Enter: the confirm for the selected row
  assert.equal(tui.mode, 'confirm');
  assert.match(tui.confirmTitle, /^Delete "a[12]"\?$/);
});

test('the same keys sent one per read reach the same state (the burst changes nothing else)', () => {
  const one = tuiWith(); one.mode = 'normal';
  for (const k of ['a', 'd', 'k', '\r']) one._onData(k);
  const burst = tuiWith(); burst.mode = 'normal';
  burst._onData('adk\r');
  assert.equal(burst.mode, one.mode);
  assert.equal(burst.confirmTitle, one.confirmTitle);
  assert.equal(burst.selIdx, one.selIdx);
});

test('an escape sequence inside a burst stays one key: an unhandled arrow is not Esc', () => {
  const tui = tuiWith();
  tui.mode = 'accounts';
  tui._onData('\x1b[Ca');       // right arrow (unhandled), then a: add-account picker
  assert.equal(tui.mode, 'addtype', 'the arrow did not leave the menu as Esc would');
  const up = tuiWith();
  up.mode = 'normal';
  up._onData('a');
  up._onData('t');
  const before = up.selIdx;
  up._onData('\x1b[Bk');        // down then up, in one read
  assert.equal(up.mode, 'select');
  assert.equal(up.selIdx, before, 'down then up returns to the same row');
});

test('a paste outside text input is never replayed as keys', () => {
  const marked = tuiWith();
  marked.mode = 'accounts';
  marked._onData('\x1b[200~d\ry\x1b[201~');
  assert.equal(marked.mode, 'accounts', 'a bracketed paste is ignored whole');
  const long = tuiWith();
  long.mode = 'accounts';
  long._onData('d\ryyyy');      // longer than a burst of typing: treated as a paste
  assert.equal(long.mode, 'accounts');
  assert.equal(long.confirmTitle || '', '');
});
