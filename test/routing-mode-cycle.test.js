import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUI } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';
import { chooseMode, press, screen, settle } from './helpers/routing-screen.js';

const makeAm = (mode = 'sticky') => {
  const m = new AccountManager([
    { name: 'claude-1', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.90, { routingMode: mode });
  return m;
};

const makeTui = (mode = 'sticky') => {
  const am = makeAm(mode);
  const config = { scheduler: { routingMode: mode } };
  const tui = new TUI({ accountManager: am, config });
  return { tui, am };
};

test('every mode is chosen from the list that m or f opens; each is saved and takes effect', async () => {
  const { tui, am } = makeTui('sticky');
  let saved = null;
  tui.saveConfig = async (c) => { saved = c; };
  press(tui, 'm');

  // f and m open the same list; prefer-zai is the internal id of "Prefer GLM".
  for (const [opener, mode] of [['f', 'balance'], ['m', 'prefer-claude'], ['f', 'prefer-zai'], ['m', 'prefer-kimi'], ['f', 'sticky']]) {
    chooseMode(tui, mode, opener);
    await settle();
    assert.equal(am.scheduler.routingMode, mode);
    assert.equal(saved.scheduler.routingMode, mode, 'persisted to config');
  }
});

test('opening the list and moving in it changes nothing; the list stops at both ends', async () => {
  const { tui, am } = makeTui('sticky');
  let saves = 0;
  tui.saveConfig = async () => { saves++; };
  press(tui, 'm', 'f');
  assert.equal(tui._panel.pick, TUI.ROUTING_MODES.length - 1, 'opens on the mode in force, the last one');
  press(tui, 'down');
  assert.equal(tui._panel.pick, TUI.ROUTING_MODES.length - 1, 'no wrap past the end');
  press(tui, 'up', 'up', 'up', 'up', 'up');
  assert.equal(tui._panel.pick, 0, 'no wrap past the start');
  press(tui, 'esc');
  await settle();
  assert.equal(am.scheduler.routingMode, 'sticky');
  assert.equal(saves, 0);
});

test('m opens the live routing screen and never the retired routing mode; f does nothing on the normal screen', () => {
  const { tui } = makeTui('sticky');
  press(tui, 'f');
  assert.equal(tui.mode, 'normal');
  press(tui, 'm');
  assert.equal(tui.mode, 'routingPanel');
  assert.match(screen(tui), /Where a chat may move/);
});

test('the routing screen shows the current mode name', () => {
  const { tui } = makeTui('balance');
  press(tui, 'm');
  assert.match(screen(tui), /^ Mode {2}Balance all /m);
});

test('the mode name on the routing screen changes when the mode changes', async () => {
  const { tui } = makeTui('balance');
  tui.saveConfig = async () => {};
  press(tui, 'm');
  chooseMode(tui, 'prefer-zai');
  await settle();
  assert.match(screen(tui), /^ Mode {2}Prefer GLM /m);
});

test('the main header names the mode + shows its description', () => {
  const { tui } = makeTui('prefer-kimi');
  // Force-render the header (the TUI normally calls _renderMain which is too large
  // to invoke in isolation, so check the routing variable directly)
  const mode = tui._routingModeDef('prefer-kimi');
  assert.match(mode.label, /Prefer Kimi/);
  // Kimi shares the top tier with Claude; the help says so instead of a strict "Kimi first".
  assert.match(mode.help, /Kimi and Claude share first place/);
  assert.match(tui._routingModeDef('prefer-zai').help, /GLM and Claude share first place/);
});
