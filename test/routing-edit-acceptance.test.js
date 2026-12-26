// Stage 2b acceptance: synthetic accounts, real selector and terminal key dispatch.
// v1.24.155 red verdict is pending the coordinator's rented run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUI, __tuiTest } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';
import { MOVE_ROWS as PROVIDERS } from '../src/move-table.js';

const { strip } = __tuiTest;
const HOUR = 3_600_000;

const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, ...extra });
const glm = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 10, ...extra });
const kimi = (name, extra = {}) => ({ name, type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 20, ...extra });
const codex = (name) => ({ name, type: 'oauth', provider: 'codex', codexAuth: 'native', codexAccountId: `w-${name}`, accountUuid: `u-${name}`,
  accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, priority: 30,
  codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['high'] }] });

/** The table of design 3.4 for "Balance all". */
const BALANCE_TABLE = {
  claude: { zai: 'anytime', kimi: 'anytime', codex: 'anytime' },
  zai: { claude: 'anytime', kimi: 'anytime', codex: 'anytime' },
  kimi: { claude: 'anytime', zai: 'anytime', codex: 'anytime' },
  codex: { claude: 'anytime', zai: 'anytime', kimi: 'anytime' },
};
const withTable = (from, cells) => ({ version: 1, from, cells: JSON.parse(JSON.stringify(cells)) });

/** One account per family with a low, fresh reading, so every family can serve. */
const fleet = () => [oauth('a1'), glm('g1'), kimi('k1'), codex('c1')];
const readOf = (a, used, now) => {
  if (a.provider === 'zai' || a.provider === 'kimi') Object.assign(a.quota, { providerSes: used, providerSesReset: now + 2 * HOUR, providerWk: 0.2, providerWkReset: now + 96 * HOUR });
  else Object.assign(a.quota, { unified5h: used, unified5hReset: now + 2 * HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
};
const familyOf = (a) => (a.type === 'provider' ? a.provider : a.provider === 'codex' ? 'codex' : 'claude');
const manager = (accounts, scheduler) => new AccountManager(accounts, 0.9, scheduler);
const request = (over = {}) => ({ sessionKey: 's1', affinityKey: 's1:h', model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000,
  profile: 'all', path: '/v1/messages', codexCompatible: true, now: Date.now(), ...over });

const tick = () => new Promise(resolve => setImmediate(resolve));
const ready = (am) => { for (const a of am.accounts) readOf(a, 0.2, Date.now()); };
const out = (am, family) => { for (const a of am.accounts) if (familyOf(a) === family) readOf(a, 1, Date.now()); };
function turn(am, over = {}) {
  const ri = request(over);
  const lease = am.acquireAccount(ri);
  if (!lease) return null;
  am.noteConversationServed(ri, lease.account);
  am.releaseAccount(lease, { status: 200, success: true });
  return familyOf(lease.account);
}
function nextTurnFamily(am, origin) {
  assert.equal(turn(am, { onlyProvider: origin }), origin, 'origin served the first turn');
  out(am, origin);
  return turn(am);
}

for (const from of PROVIDERS) for (const to of PROVIDERS) {
  if (from === to) continue;
  const row = value => Object.fromEntries(PROVIDERS.map(source => [source, Object.fromEntries(
    PROVIDERS.filter(target => target !== source).map(target => [target, source === from && target === to ? value : 'never']),
  )]));
  for (const value of ['never', 'when-out']) {
    test(`${from} → ${to}: ${value} on a served chat`, () => {
      const am = manager(fleet().filter(a => [from, to].includes(familyOf(a))), {
        routingMode: 'balance', moveTable: withTable('balance', row(value)),
        providers: { zai: { peakWindows: [] }, kimi: { peakWindows: [] } },
      });
      ready(am);
      assert.equal(turn(am, { onlyProvider: from }), from, 'origin served the first turn');
      assert.equal(turn(am), from, 'origin still has room');
      out(am, from);
      assert.equal(turn(am), value === 'never' ? null : to, 'destination has room; only the origin is out');
    });
  }
}

test('a Claude chat on a GLM detour still reads the Claude row', () => {
  const cells = structuredClone(BALANCE_TABLE);
  Object.assign(cells.claude, { zai: 'when-out', kimi: 'never', codex: 'never' });
  cells.zai.kimi = 'when-out';
  const am = manager([oauth('a1'), glm('g1'), kimi('k1')], { routingMode: 'balance', moveTable: withTable('balance', cells) });
  ready(am);
  assert.equal(turn(am, { onlyProvider: 'claude' }), 'claude');
  out(am, 'claude');
  assert.equal(turn(am, { onlyProvider: 'zai' }), 'zai', 'GLM served the detour');
  out(am, 'zai');
  assert.equal(turn(am), null, 'the detour does not grant GLM → Kimi');
});

test('an untouched install keeps today\'s routing: with no moveTable the legacy keys still decide', () => {
  // The control for every test above, with the values v155 actually produces (probed on 1029164).
  const never = manager([oauth('a1'), glm('g1')], { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  for (const a of never.accounts) readOf(a, 0.2, Date.now());
  assert.equal(nextTurnFamily(never, 'claude'), null, 'legacy sticky, g=never: Claude out holds the chat');
  const unset = manager([oauth('a1'), glm('g1')], { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' });
  for (const a of unset.accounts) readOf(a, 0.2, Date.now());
  assert.equal(nextTurnFamily(unset, 'claude'), 'zai', 'g never set: GLM is in the default account order, so the chat moves');
  const whenOut = manager([oauth('a1'), glm('g1')], { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } });
  for (const a of whenOut.accounts) readOf(a, 0.2, Date.now());
  assert.equal(nextTurnFamily(whenOut, 'claude'), 'zai', 'legacy g=when-exhausted: Claude out moves to GLM');
  const always = manager([oauth('a1'), glm('g1')], { routingMode: 'sticky', providers: { zai: { claudeFallback: 'always' } } });
  for (const a of always.accounts) readOf(a, 0.2, Date.now());
  assert.equal(nextTurnFamily(always, 'claude'), 'zai', 'legacy g=always: moves too');
});

function terminal({ reject = false, accounts = fleet() } = {}) {
  const config = { proxy: { port: 3456 }, switchThreshold: 0.9, scheduler: { routingMode: 'balance' } };
  const am = manager(accounts, structuredClone(config.scheduler));
  const saved = [];
  const tui = new TUI({ accountManager: am, config, saveConfig: async proposed => {
    saved.push(structuredClone(proposed));
    if (reject) throw new Error('fixture disk full');
  } });
  const key = name => tui._key(name);
  const frame = () => {
    let rendered = '';
    const { columns, rows } = process.stdout;
    process.stdout.columns = 100;
    process.stdout.rows = 60;
    tui._writeScreen = lines => { rendered = strip(Array.isArray(lines) ? lines.join('\n') : lines); };
    try { tui._render(); } finally { Object.assign(process.stdout, { columns, rows }); }
    return rendered;
  };
  key('m');
  return { am, config, tui, saved, key, frame };
}

for (const [arrows, from, to, origin, destination] of [
  [[], 'claude', 'zai', 'Claude', 'GLM'],
  [['right'], 'claude', 'kimi', 'Claude', 'Kimi'],
]) {
  test(`Routing: Enter targets ${origin} → ${destination}; confirm writes only that cell`, async () => {
    const { am, key, frame, saved } = terminal();
    for (const arrow of arrows) key(arrow);
    await tick();
    assert.deepEqual(saved, [], 'navigation does not save');
    key('enter');
    const choice = frame();
    assert.match(choice, new RegExp(`${origin}\\s*→\\s*${destination}`), 'the choice names the selected pair');
    for (const label of ['Never', 'When out', 'Anytime']) assert.ok(choice.includes(label), `choice includes ${label}`);
    key('up'); key('up'); key('enter');
    await tick();
    assert.deepEqual(saved, [], 'choosing a value does not save before confirmation');
    key('y');
    await tick();
    assert.equal(saved.length, 1, 'one save after confirmation');
    const table = saved[0].scheduler?.moveTable;
    const cells = structuredClone(BALANCE_TABLE);
    cells[from][to] = 'never';
    assert.deepEqual(table, { version: 1, from: 'balance', cells });
    assert.deepEqual(am.scheduler.moveTable, table, 'the confirmed edit takes effect in the running router');
    const reopened = manager(fleet(), saved[0].scheduler);
    ready(reopened);
    assert.deepEqual(reopened.scheduler.moveTable, table);
  });
}

test('the four-provider table is visible with only a Claude account configured', () => {
  const { frame, saved } = terminal({ accounts: [oauth('a1')] });
  const screen = frame();
  assert.match(screen, /Where a chat may move/);
  assert.match(screen, /Claude +GLM +Kimi +ChatGPT/);
  assert.deepEqual(saved, []);
});

test('navigating the Routing table or cancelling a choice does not write or change settings', async () => {
  const { am, config, key, frame, saved } = terminal();
  const before = structuredClone({ config, scheduler: am.scheduler });
  key('right'); key('down'); key('left'); key('up');
  const routing = frame();
  key('enter');
  assert.notEqual(frame(), routing, 'a choice actually opened');
  key('up'); key('esc');
  await tick();
  assert.deepEqual(saved, []);
  assert.deepEqual({ config, scheduler: am.scheduler }, before);
});

test('a rejected save is visible and leaves the running and terminal settings intact', async () => {
  const { am, config, key, frame, saved } = terminal({ reject: true });
  const before = structuredClone({ config, scheduler: am.scheduler });
  key('enter'); key('up'); key('up'); key('enter'); key('y');
  await tick();
  assert.equal(saved.length, 1, 'the rejection was exercised');
  assert.match(frame(), /fixture disk full/);
  assert.deepEqual({ config, scheduler: am.scheduler }, before);
});

test('t opens the 5h pause-point editor without saving', async () => {
  const { key, frame, saved, am } = terminal();
  const routing = frame();
  key('t');
  const edit = frame();
  assert.notEqual(edit, routing, 't opens an editor');
  assert.match(edit, /(?:5h|5.hour|pause point)/i);
  assert.match(edit, /90%?/);
  key('esc');
  await tick();
  assert.deepEqual(saved, []);
  assert.equal(am.switchThreshold, 0.9);
});
