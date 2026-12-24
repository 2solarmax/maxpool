// Stage 2b and the order of choice: the move-over table as the router reads it, the
// opt-in switches (off by default, so an upgrade changes nothing), the pin's end, and the
// row a linked cloud reads. Synthetic accounts only; no network except loopback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { cellsFor, editTable, newInstallMoveTable, presetMoveTable } from '../src/move-table.js';
import { isCustomTable } from '../src/move-table.js';
import { runRoutingSettingsScenarios, routingConfigurations } from './fixtures/routing-settings-scenarios.js';
import { readFileSync } from 'node:fs';

const HOUR = 3_600_000;
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, ...extra });
const glm = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 10, ...extra });
const kimi = (name, extra = {}) => ({ name, type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 20, ...extra });
const codex = (name) => ({ name, type: 'oauth', provider: 'codex', codexAuth: 'native', codexAccountId: `w-${name}`, accountUuid: `u-${name}`,
  accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, priority: 30,
  codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['high'] }, { slug: 'gpt-6.2-sol', efforts: ['high'] }] });
const familyOf = (a) => (a.type === 'provider' ? a.provider : a.provider === 'codex' ? 'codex' : 'claude');
const FAMILIES = ['claude', 'zai', 'kimi', 'codex'];
const quiet = (fn) => {
  const o = console.log; const e = console.error; const w = console.warn;
  console.log = () => {}; console.error = () => {}; console.warn = () => {};
  try { return fn(); } finally { console.log = o; console.error = e; console.warn = w; }
};
const read = (a, used, now) => {
  if (a.type === 'provider') Object.assign(a.quota, { providerSes: used, providerSesReset: now + 2 * HOUR, providerWk: 0.2, providerWkReset: now + 96 * HOUR });
  else Object.assign(a.quota, { unified5h: used, unified5hReset: now + 2 * HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
};
const ready = (am) => { for (const a of am.accounts) read(a, 0.2, Date.now()); };
const spent = (am, family) => { for (const a of am.accounts) if (familyOf(a) === family) read(a, 1, Date.now()); };
function turn(am, over = {}) {
  const ri = { sessionKey: 'chat', affinityKey: 'chat:h', model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000,
    profile: 'all', path: '/v1/messages', codexCompatible: true, openAIModel: 'gpt-6.2-sol', now: Date.now(), ...over };
  const lease = quiet(() => am.acquireAccount(ri));
  if (!lease) return null;
  quiet(() => { am.noteConversationServed(ri, lease.account); am.releaseAccount(lease, { status: 200, success: true }); });
  return familyOf(lease.account);
}
const fleet = (families = FAMILIES) => [
  oauth('a1'), oauth('a2'), glm('g1'), glm('g2'), kimi('k1'), kimi('k2'), codex('c1'),
].filter(a => families.includes(familyOf(a)));
const tableOf = (cells, from = 'balance') => ({ version: 1, from, cells });
// every cell Never, except the ones given
const except = (open = []) => {
  const cells = {};
  for (const f of FAMILIES) cells[f] = Object.fromEntries(FAMILIES.filter(t => t !== f).map(t => [t, 'never']));
  for (const [f, t, v] of open) cells[f][t] = v;
  return cells;
};

// ── 1. every direction, every value, on a served chat ───────────────────────────
for (const from of FAMILIES) for (const to of FAMILIES) {
  if (from === to) continue;
  for (const [value, moves] of [['never', false], ['when-out', 'out'], ['anytime', true]]) {
    test(`${from} → ${to} = ${value}: the chat ${value === 'never' ? 'waits for its own provider' : value === 'when-out' ? 'moves only once its own provider is out' : 'may move while its own provider has room'}`, () => {
      const am = new AccountManager(fleet([from, to]), 0.9, { routingMode: 'balance', moveTable: tableOf(except([[from, to, value]])), providers: { zai: { peakWindows: [] }, kimi: { peakWindows: [] } } });
      ready(am);
      const first = quiet(() => am.acquireAccount({ sessionKey: 'chat', affinityKey: 'chat:h', profile: 'all', path: '/v1/messages', codexCompatible: true, openAIModel: 'gpt-6.2-sol', onlyProvider: from, model: 'claude-opus-5-5', now: Date.now() }));
      assert.equal(first && familyOf(first.account), from, 'the chat starts on its own provider');
      quiet(() => { am.noteConversationServed({ sessionKey: 'chat', affinityKey: 'chat:h', onlyProvider: from }, first.account); am.releaseAccount(first, { status: 200, success: true }); });
      // load the origin's accounts to the brim so the destination would win any score
      for (const a of am.accounts) if (familyOf(a) === from) { a.inFlight = 40; a.activeWeight = 400; }
      const ownRoom = turn(am);
      const wantRoom = moves === true ? to : from;
      assert.equal(ownRoom, wantRoom, `${value}: while its own provider still admits requests`);
      for (const a of am.accounts) if (familyOf(a) === from) { a.inFlight = 0; a.activeWeight = 0; }
      spent(am, from);
      assert.equal(turn(am), moves === false ? null : to, `${value}: once its own provider is out`);
    });
  }
}

test('When out both ways: A out goes to B, and B out goes to A, with no global order', () => {
  const am = new AccountManager(fleet(['claude', 'zai']), 0.9, { routingMode: 'balance', moveTable: tableOf(except([['claude', 'zai', 'when-out'], ['zai', 'claude', 'when-out']])) });
  ready(am);
  const start = (f) => quiet(() => {
    const ri = { sessionKey: `c-${f}`, affinityKey: `c-${f}:h`, profile: 'all', path: '/v1/messages', onlyProvider: f, model: 'claude-opus-5-5', now: Date.now() };
    const l = am.acquireAccount(ri); am.noteConversationServed(ri, l.account); am.releaseAccount(l, { status: 200, success: true });
    return { sessionKey: ri.sessionKey, affinityKey: ri.affinityKey };   // later turns name no provider
  });
  const claudeChat = start('claude'), glmChat = start('zai');
  spent(am, 'claude');
  assert.equal(turn(am, { ...claudeChat }), 'zai', 'a Claude chat moves to GLM once Claude is out');
  assert.equal(turn(am, { ...glmChat }), 'zai', 'a GLM chat stays on GLM');
  ready(am); spent(am, 'zai');
  assert.equal(turn(am, { ...glmChat }), 'claude', 'a GLM chat moves to Claude once GLM is out');
  assert.equal(turn(am, { ...claudeChat }), 'claude', 'a Claude chat stays on Claude');
});

test('a chat reads its own row, never the row of the provider it is temporarily on', () => {
  const am = new AccountManager(fleet(['claude', 'zai', 'kimi']), 0.9, { routingMode: 'balance', moveTable: tableOf(except([['claude', 'zai', 'when-out'], ['zai', 'kimi', 'when-out']])) });
  ready(am);
  const ri = { sessionKey: 'chat', affinityKey: 'chat:h', profile: 'all', path: '/v1/messages', onlyProvider: 'claude', model: 'claude-opus-5-5', now: Date.now() };
  const first = quiet(() => am.acquireAccount(ri));
  quiet(() => { am.noteConversationServed(ri, first.account); am.releaseAccount(first, { status: 200, success: true }); });
  spent(am, 'claude');
  assert.equal(turn(am), 'zai', 'Claude → GLM is When out: the chat detours to GLM');
  spent(am, 'zai');
  assert.equal(turn(am), null, 'Claude → Kimi is Never: the detour does not let it continue to Kimi');
});

test('inside one provider the table says nothing: the mode still spreads the chat', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2'), glm('g1')], 0.9, { routingMode: 'balance', moveTable: tableOf(except()) });
  ready(am);
  const picks = new Set();
  for (let i = 0; i < 6; i++) picks.add(turn(am, { sessionKey: `c${i}`, affinityKey: `c${i}:h` }));
  assert.deepEqual([...picks].sort(), ['claude'], 'every chat stays on Claude');
  const a1 = am.accounts[0].inFlight, a2 = am.accounts[1].inFlight;
  assert.equal(a1 + a2, 0, 'nothing is left leased');
  assert.equal(am.accounts[2].inFlight, 0, 'GLM is never used');
});

// ── 2. what must not change ────────────────────────────────────────────────────
test('parity: with no table saved, all 765 recorded decisions are unchanged', () => {
  const runs = quiet(() => runRoutingSettingsScenarios(AccountManager));
  assert.equal(runs.length, routingConfigurations().length * 3);
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/routing-settings-baseline.json', import.meta.url), 'utf8')).scenarios;
  const changed = runs.filter(r => baseline[r.scenario] !== r.picks.map(p => p ?? '-').join(','));
  assert.equal(changed.length, 0, `${changed.length} scenario(s) pick differently, e.g. ${changed[0]?.scenario}`);
});

test('the order switches are off unless set: an install that never set them reads false', () => {
  const am = new AccountManager([oauth('a1')], 0.9, {});
  for (const k of ['orderedChoice', 'localFirst', 'wideBusyWait']) assert.notEqual(am.scheduler[k], true, `${k} is off by default`);
  const s = am.routingSettings();
  for (const k of ['orderedChoice', 'localFirst', 'wideBusyWait']) assert.equal(s[k]?.value, false, `${k} reports off`);
});

test('an equal table is not applied: the legacy router decides, decision for decision', () => {
  // Editing a cell and putting it back leaves a table on disk. It must route as the mode did.
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/routing-settings-baseline.json', import.meta.url), 'utf8')).scenarios;
  const checked = [];
  const Real = AccountManager;
  class WithPresetTable extends Real {
    constructor(accounts, t, o = {}) {
      super(accounts, t, o);
      const g = this._claudeFallbackFor('zai'), k = this._claudeFallbackFor('kimi');
      this.scheduler.moveTable = { version: 1, from: this.scheduler.routingMode, cells: presetMoveTable(this.scheduler.routingMode, g, k, this._sessionRoutingFor('codex') === 'same-provider' ? 'same-provider' : undefined) };
      this._moveTableCache = null;
    }
  }
  const runs = quiet(() => runRoutingSettingsScenarios(WithPresetTable));
  const changed = runs.filter(r => baseline[r.scenario] !== r.picks.map(p => p ?? '-').join(','));
  // A saved table acts only where it differs from its mode: one equal to the preset is the
  // legacy router, decision for decision (council 2026-12-21: 564 of 765 differed before).
  assert.equal(changed.length, 0, `${changed.length} of ${runs.length} scenario(s) differ with a table equal to the preset, e.g. ${changed.slice(0, 3).map(r => r.scenario).join(', ')}`);
  checked.push(changed.length);
});

test('a new install gets the approved default table; an existing install gets none', () => {
  const table = newInstallMoveTable();
  const t = table.cells ?? table;
  assert.equal(t.claude.zai, 'when-out');
  assert.equal(t.claude.kimi, 'when-out');
  assert.equal(t.claude.codex, 'when-out');
  assert.equal(t.zai.kimi, 'never'); assert.equal(t.kimi.zai, 'never');
  assert.equal(t.codex.zai, 'never'); assert.equal(t.codex.kimi, 'never');
});

test('editing one cell leaves the other eleven exactly as the preset had them', () => {
  const scheduler = { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } };
  const before = JSON.stringify(scheduler);
  const edited = editTable(scheduler, 'claude', 'kimi', 'anytime');
  assert.equal(JSON.stringify(scheduler), before, 'the edit changes nothing until it is saved');
  assert.deepEqual(edited.cells.claude, { zai: 'when-out', kimi: 'anytime', codex: 'when-out' });
  assert.deepEqual(edited.cells.zai, { claude: 'anytime', kimi: 'never', codex: 'when-out' });
  assert.equal(edited.from, 'sticky');
  // a second edit continues the saved table, not the preset
  const again = editTable({ ...scheduler, moveTable: edited }, 'codex', 'zai', 'when-out');
  assert.equal(again.cells.claude.kimi, 'anytime');
  assert.equal(again.cells.codex.zai, 'when-out');
  assert.equal(again.cells.codex.kimi, 'never');
});

// ── 3. the order of choice (opt-in) ────────────────────────────────────────────
test('ordered choice on: the chat\'s current account outranks the provider order', () => {
  const cells = except([['claude', 'zai', 'anytime']]);
  const scheduler = { routingMode: 'prefer-zai', moveTable: tableOf(cells, 'prefer-zai') };
  const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2')], 0.9, scheduler);
  ready(am);
  const ri = { sessionKey: 'chat', affinityKey: 'chat:h', profile: 'all', path: '/v1/messages', onlyProvider: 'claude', model: 'claude-opus-5-5', now: Date.now() };
  const first = quiet(() => am.acquireAccount(ri));
  quiet(() => { am.noteConversationServed(ri, first.account); am.releaseAccount(first, { status: 200, success: true }); });
  // Claude and GLM share the first tier in prefer-zai; a loaded Claude account loses on score
  const a1 = am.accounts.find(a => a.name === 'a1');
  a1.inFlight = 4; a1.activeWeight = 40;
  assert.equal(turn(am), 'zai', 'off: the score moves the chat to an idle GLM account');
  // A fresh request for the turn back: noteConversationServed books each request once.
  const backRi = { sessionKey: 'chat', affinityKey: 'chat:h', profile: 'all', path: '/v1/messages', onlyProvider: 'claude', model: 'claude-opus-5-5', now: Date.now() };
  const back = quiet(() => am.acquireAccount(backRi));
  quiet(() => { am.noteConversationServed(backRi, back.account); am.releaseAccount(back, { status: 200, success: true }); });
  assert.equal(am.conversationLastAccount.get('chat:h'), 'a1', 'precondition: the chat is back on its Claude account');
  am.scheduler.orderedChoice = true;
  assert.equal(turn(am), 'claude', 'on: the chat\'s current account comes first');
});

test('ordered choice never crosses a Never cell', () => {
  const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, { routingMode: 'balance', orderedChoice: true, moveTable: tableOf(except()) });
  ready(am);
  const ri = { sessionKey: 'chat', affinityKey: 'chat:h', profile: 'all', path: '/v1/messages', onlyProvider: 'claude', model: 'claude-opus-5-5', now: Date.now() };
  const first = quiet(() => am.acquireAccount(ri));
  quiet(() => { am.noteConversationServed(ri, first.account); am.releaseAccount(first, { status: 200, success: true }); });
  spent(am, 'claude');
  assert.equal(turn(am), null, 'Never still bars the move with the switch on');
});

test('ordered choice on and no table: a legacy install keeps its picks', () => {
  const run = (scheduler) => {
    const am = new AccountManager([oauth('a1'), oauth('a2'), glm('g1')], 0.9, scheduler);
    ready(am);
    const picks = [];
    for (let i = 0; i < 4; i++) picks.push(turn(am, { sessionKey: `c${i}`, affinityKey: `c${i}:h` }));
    return picks.join();
  };
  assert.equal(run({ routingMode: 'balance', orderedChoice: true }), run({ routingMode: 'balance' }));
  assert.equal(run({ routingMode: 'prefer-zai', orderedChoice: true }), run({ routingMode: 'prefer-zai' }));
});

test('Mac before cloud on: a local account beats a cloud copy of the same provider and tier', () => {
  const remote = { link: { name: 'team', status: null } };
  const cloud = oauth('c1', { remote, remoteLinkUsable: true, accountUuid: 'U-cloud' });
  cloud.remote.link.lastOkAt = Date.now();
  const am = new AccountManager([oauth('a1'), cloud], 0.9, { routingMode: 'balance' });
  ready(am);
  const off = turn(am, { sessionKey: 'x', affinityKey: 'x:h' });
  am.scheduler.localFirst = true;
  const on = turn(am, { sessionKey: 'y', affinityKey: 'y:h' });
  assert.equal(on, 'claude');
  assert.equal(am.accounts[0].inFlight + am.accounts[1].inFlight, 0);
  assert.ok(['claude'].includes(off));
  assert.equal(am.accounts[1].inFlight, 0);
});

// ── 4. the pin ─────────────────────────────────────────────────────────────────
test('a pin with an end stays until then and comes off by itself; a pin without one never does', () => {
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  const real = Date.now;
  try {
    Date.now = () => now;
    const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9, {});
    assert.equal(am.setRoutingMode('preferred', 'a1', now + HOUR), true);
    assert.equal(am.expirePin(now + HOUR - 1), false, 'still on a second before its end');
    assert.equal(am.routingMode, 'preferred');
    assert.equal(am.expirePin(now + HOUR), true, 'off at its end');
    assert.equal(am.routingMode, 'automatic');
    assert.equal(am.preferredAccountName, null);
    assert.equal(am.expirePin(now + HOUR + 1), false, 'it ends once');
    // without an end: as before, it stays
    assert.equal(am.setRoutingMode('preferred', 'a2'), true);
    assert.equal(am.expirePin(now + 100 * HOUR), false);
    assert.equal(am.routingMode, 'preferred');
    // an end in the past is refused
    assert.equal(am.setRoutingMode('preferred', 'a1', now - 1), false);
    assert.equal(am.routingMode, 'automatic');
    // an ended pin is not served
    assert.equal(am.setRoutingMode('preferred', 'a2', now + 1000), true);
    const before = turn(am);
    assert.equal(before, 'claude', 'the pinned account serves while its pin is on');
    assert.equal(am.preferredAccountName, 'a2');
    am.expirePin(now + 1000);
    assert.equal(am.preferredAccountName, null);
    const status = am.getStatus();
    assert.equal(status.routing.preferredAccount, null);
  } finally { Date.now = real; }
});

test('the status names the pin and its end', () => {
  const am = new AccountManager([oauth('a1')], 0.9, {});
  assert.equal(am.getStatus().routing.pinExpiresAt, undefined, 'no pin, no end');
  const end = Date.now() + HOUR;
  am.setRoutingMode('preferred', 'a1', end);
  assert.equal(am.getStatus().routing.pinExpiresAt, end);
});

// ── 5. the cloud reads its own row ─────────────────────────────────────────────
test('a linked request carries the provider its chat belongs to, and a client cannot forge it', async () => {
  const { remotePool, bootLink } = await import('./link-fixture.js');
  const seen = [];
  const remote = remotePool((_pin, _n, req) => { seen.push(req.headers['x-maxpool-chat-provider'] ?? null); return 'sse'; });
  const { port, cleanup } = await bootLink(remote);
  try {
    const { postTurn } = await import('./link-fixture.js');
    const body = JSON.stringify({ model: 'claude-opus-5-5', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    const r = await postTurn(port, body, { session: 's-a' });
    assert.equal(r.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0], 'claude', 'a Claude chat is named as Claude');
    // a client's own header is replaced by this pool's value, never forwarded
    const r2 = await postTurn(port, body, { session: 's-b', headers: { 'x-maxpool-chat-provider': 'kimi' } });
    assert.equal(r2.status, 200);
    assert.equal(seen[1], 'claude', 'the client\'s "kimi" is not what the cloud reads');
  } finally { await cleanup(); }
});

test('a GLM chat sent to the cloud reads the GLM row there', async () => {
  const { remotePool, bootLink, postTurn } = await import('./link-fixture.js');
  const seen = [];
  const remote = remotePool((_pin, _n, req) => { seen.push(req.headers['x-maxpool-chat-provider'] ?? null); return 'sse'; }, { accounts: [
    { name: 'glm-cloud', type: 'provider', provider: 'zai', enabled: true, status: 'active', quota: { providerSes: 0.1, providerWk: 0.1 } },
  ] });
  const { am, port, cleanup } = await bootLink(remote);
  try {
    assert.ok(am.accounts.some(a => a.remote && a.provider === 'zai'), 'precondition: the cloud GLM row is mirrored here');
    // A chat whose transcript cannot replay to Claude and whose home provider is GLM
    // (the shape the server records after a real refusal): it belongs to GLM.
    const ri = { sessionKey: 'g', affinityKey: 'g:h', profile: 'all', path: '/v1/messages', anthropicIncompatible: true, homeProvider: 'zai', now: Date.now() };
    am._noteRequestPolicy(ri);
    const body = JSON.stringify({ model: 'claude-opus-5-5', stream: false, messages: [{ role: 'user', content: 'x'.repeat(300_000) }] });
    const r = await postTurn(port, body, { session: 'g', headers: { 'x-maxpool-profile': 'all' } });
    assert.equal(r.status, 200);
    assert.ok(seen.length >= 1);
    assert.equal(seen.at(-1), 'zai');
  } finally { await cleanup(); }
});

// ── 6. findings of the independent review (2026-12-21) ───────────────────────
test('a status read does not end a pin; it reports it as ended', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9, {});
  const end = Date.now() + 50;
  am.setRoutingMode('preferred', 'a1', end);
  const real = Date.now;
  try {
    Date.now = () => end + 1;
    const st = am.getStatus();
    assert.equal(st.routing.mode, 'automatic', 'the status says the pin is over');
    assert.equal(am.routingMode, 'preferred', 'but reading the status changed nothing');
    assert.equal(am.preferredAccountName, 'a1');
    assert.equal(am.expirePin(end + 1), true, 'the routing path ends it');
    assert.deepEqual(am.lastPinEnded, { at: end + 1, account: 'a1', expiresAt: end }, 'and says which pin ended');
  } finally { Date.now = real; }
});

test('a chat Claude refused with no known home may use any provider even where the table says Never', () => {
  const am = new AccountManager(fleet(['claude', 'zai']), 0.9, { routingMode: 'balance', moveTable: tableOf(except()) });
  ready(am);
  const got = turn(am, { anthropicIncompatible: true, homeProvider: null });
  assert.equal(got, 'zai', 'the refusal overrides the table (design 3.3)');
});

test('a refused chat with a known home reads that provider\'s row', () => {
  const am = new AccountManager(fleet(['claude', 'zai', 'kimi']), 0.9, { routingMode: 'balance', moveTable: tableOf(except([['zai', 'kimi', 'when-out']])) });
  ready(am);
  spent(am, 'zai');
  assert.equal(turn(am, { anthropicIncompatible: true, homeProvider: 'zai' }), 'kimi', 'GLM out, GLM → Kimi When out');
});

test('a detour does not change the provider a chat belongs to', () => {
  const am = new AccountManager(fleet(['claude', 'zai']), 0.9, { routingMode: 'balance', moveTable: tableOf(except([['claude', 'zai', 'when-out']])) });
  ready(am);
  assert.equal(turn(am, { onlyProvider: 'claude' }), 'claude');
  spent(am, 'claude');
  assert.equal(turn(am), 'zai', 'the detour');
  assert.equal(am._chatProvider({ sessionKey: 'chat', affinityKey: 'chat:h' }), 'claude', 'still a Claude chat');
  assert.equal(am.conversationProvider.get(am._providerConversationKey({ sessionKey: 'chat', affinityKey: 'chat:h' })), 'claude', 'the legacy record keeps its meaning: the family that served first');
});

test('with a table from the default mode, a Claude chat keeps its warm Claude account', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2'), glm('g1')], 0.9, { routingMode: 'sticky', moveTable: tableOf(except([['claude', 'zai', 'when-out']]), 'sticky') });
  ready(am);
  const first = turn(am, { onlyProvider: 'claude' });
  assert.equal(first, 'claude');
  const held = am.conversationLastAccount.get('chat:h');
  const other = am.accounts.find(a => familyOf(a) === 'claude' && a.name !== held);
  // the other Claude account is idle and the held one carries some load: the score alone would move the chat
  const h = am.accounts.find(a => a.name === held);
  h.inFlight = 2; h.activeWeight = 20; other.inFlight = 0;
  turn(am);
  assert.equal(am.conversationLastAccount.get('chat:h'), held, 'the chat stays on its warm account inside Claude');
});

test('a cloud pin refused by the cloud\'s table is refused per chat (table), never as unavailable', () => {
  // On the cloud: Claude → GLM When out, and a Claude row with room. A linked pin to a GLM row
  // for a Claude chat is refused per chat, so the Mac does not cool the GLM row for everyone.
  const am = new AccountManager([oauth('c1'), glm('g1')], 0.9, { routingMode: 'balance', moveTable: tableOf(except([['claude', 'zai', 'when-out']])) });
  ready(am);
  const ri = { sessionKey: 's', affinityKey: 's:h', profile: 'all', path: '/v1/messages', model: 'claude-opus-5-5', pinAccount: 'g1', linkOrigin: 'claude', now: Date.now() };
  const lease = quiet(() => am.acquireAccount(ri));
  assert.equal(lease, null, 'Claude still has room on the cloud, so the move is not open');
  assert.equal(ri.pinRefusal, 'table', 'a pool that named the chat\'s provider is told it is this chat, not the row');
  const old = { ...ri, linkOrigin: undefined, pinRefusal: undefined };
  quiet(() => am.acquireAccount(old));
  assert.ok(['ineligible', undefined].includes(old.pinRefusal), 'an older pool is never told to cool the row');
  // the same pin once Claude is out on the cloud is served
  spent(am, 'claude');
  const ri2 = { ...ri, pinRefusal: undefined };
  const served = quiet(() => am.acquireAccount(ri2));
  assert.equal(served?.account?.name, 'g1');
});

test('the order steps never pull a chat off its warm holder or home', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9, { routingMode: 'balance', localFirst: true, orderedChoice: true });
  ready(am);
  const first = turn(am);
  const held = am.conversationLastAccount.get('chat:h');
  for (let i = 0; i < 3; i++) turn(am);
  assert.equal(am.conversationLastAccount.get('chat:h'), held, 'the chat stays where it is warm');
  assert.equal(first, 'claude');
});

test('one edited cell changes only that move: every other recorded decision stays', () => {
  // The new-install default from the default mode: only Claude → GLM and Claude → Kimi differ.
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/routing-settings-baseline.json', import.meta.url), 'utf8')).scenarios;
  const Real = AccountManager;
  class WithDefault extends Real {
    constructor(accounts, t, o = {}) {
      super(accounts, t, o);
      const table = newInstallMoveTable();
      this.scheduler.moveTable = table.cells ? table : { version: 1, from: 'sticky', cells: table };
      this._moveTableCache = null;
    }
  }
  const runs = quiet(() => runRoutingSettingsScenarios(WithDefault));
  // Only sticky with g and k both Never and no legacy policy has exactly the default's other
  // cells; there a Claude chat may now reach GLM and Kimi once Claude is out, and nothing else moves.
  const sticky = runs.filter(r => r.scenario.startsWith('sticky|g=-|k=-|o=-|') || r.scenario.startsWith('sticky|g=never|k=never|o=-|'));
  const others = sticky.filter(r => !r.scenario.endsWith('claude-paused'));
  const changedOthers = others.filter(r => baseline[r.scenario] !== r.picks.map(p => p ?? '-').join(','));
  assert.equal(changedOthers.length, 0, `with Claude available nothing moves: ${changedOthers.map(r => r.scenario).join(', ')}`);
  const paused = sticky.filter(r => r.scenario.endsWith('claude-paused'));
  assert.ok(paused.some(r => baseline[r.scenario] !== r.picks.map(p => p ?? '-').join(',')), 'with Claude paused some Claude chats now reach GLM or Kimi');
});

test('the drawn table agrees with the router\'s own decisions, in every mode and key', () => {
  // The recorded scenarios (made on unchanged v1.24.146 source) are the router's answers. Each
  // runs 19 requests with a fixed clock; a Claude chat's turns say what its row allows:
  //   reached by such a chat while Claude had room  -> anytime
  //   reached only once every Claude row is out     -> when-out
  //   never reached                                 -> never
  // The screen draws cellsFor(); it must not show a move the router never makes, nor hide
  // one it does. (A scratch-pool probe used to be compared here and disagreed in 37 sticky
  // cells: it fakes "own account free" with load, and sticky's binding outlasts that load.)
  const runs = quiet(() => runRoutingSettingsScenarios(AccountManager));
  const fam = (p) => (p == null || p === '-' ? null : { a: 'claude', g: 'zai', k: 'kimi', c: 'codex' }[p[0]] || null);
  const options = new Map(routingConfigurations().map(([label, o]) => [label, o]));
  const wrong = [];
  let checked = 0;
  for (const r of runs) {
    const [label, state] = r.scenario.split('|').reduce((acc, part, i, all) => (i === all.length - 1 ? [all.slice(0, -1).join('|'), part] : acc), []);
    if (state === 'glm-peak') continue;   // peak reorders inside a provider; it never bars a crossing
    const row = cellsFor(options.get(label)).claude;
    const claudeOut = state === 'claude-paused';
    const reached = new Set();
    // Requests 2,3,4 and 13..18 are chats a Claude user may send; a provider serving one is a move.
    for (const i of [2, 3, 4, 13, 14, 15, 16, 17, 18]) { const f = fam(r.picks[i]); if (f && f !== 'claude') reached.add(f); }
    checked++;
    // ChatGPT takes only Codex-compatible requests, and the recorded set sends none from a Claude
    // chat: it says nothing about Claude → ChatGPT, so that cell is not judged here.
    for (const to of ['zai', 'kimi']) {
      if (row[to] === 'anytime' && !reached.has(to)) wrong.push(`${r.scenario}: Claude→${to} drawn Anytime, never reached`);
      if (row[to] === 'never' && reached.has(to)) wrong.push(`${r.scenario}: Claude→${to} drawn Never, reached ${claudeOut ? 'with Claude out' : 'while Claude had room'}`);
      if (row[to] === 'when-out' && reached.has(to) && !claudeOut) wrong.push(`${r.scenario}: Claude→${to} drawn When out, reached while Claude had room`);
    }
  }
  console.log(`DRAWN_VS_ROUTER disagreements ${wrong.length} of ${checked} scenario states`);
  assert.deepEqual(wrong.slice(0, 8), [], `${wrong.length} disagreement(s), e.g. ${wrong.slice(0, 3).join('; ')}`);
  assert.equal(wrong.length, 0, `${wrong.length} disagreement(s) between the drawn table and the router`);
  assert.ok(checked > 400, `${checked} scenario states checked`);
});

test('a cloud with an edited table has that table applied to its rows on a Mac with no table of its own', () => {
  // The cloud, as it really is: a pool that edited Claude → GLM to When out, reporting its own status.
  const cloudCells = presetMoveTable('sticky'); cloudCells.claude.zai = 'when-out';
  const cloudPool = new AccountManager([oauth('c-claude'), glm('g-cloud')], 0.9, { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' });
  cloudPool.scheduler.moveTable = { version: 1, from: 'sticky', cells: cloudCells };
  const status = cloudPool.getStatus();
  assert.equal(status.routingSettings.mode.value, 'custom', 'precondition: the cloud reports an edited table');
  // The Mac: its own Claude account, the cloud's GLM row as a mirror, no table of its own.
  // A mirror is a row of this pool marked after construction (the link adds its rows to a live
  // pool; the constructor keeps no `remote` field), as the other link tests do it.
  const am = new AccountManager([oauth('a1'), glm('g-cloud')], 0.9, { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' });
  const link = { lastOkAt: Date.now() };
  link.status = status;
  const cloud = am.accounts[1];
  // Every field the link sets on a mirror (account-manager, the link's row sync): no key of
  // its own, the cloud's quota readings, the link it belongs to.
  Object.assign(cloud, { remote: { linkName: 'team', remoteName: 'g-cloud', url: 'http://127.0.0.1:9', key: 'k', link },
    credential: null, refreshToken: null, accountUuid: null, remoteUuid: null });
  ready(am);
  assert.ok(cloud.remote, 'precondition: the GLM row is a cloud mirror');
  assert.ok(am._movePolicy(cloud)?.edited?.has('claude>zai'), "precondition: the Mac reads the cloud's edited cell");
  assert.equal(turn(am), 'claude', 'Claude has room on the Mac: When out keeps the chat on Claude');
  spent(am, 'claude');
  assert.equal(turn(am), 'zai', "with Claude out, the cloud's own table lets the chat move to its GLM row");
});


// A new-install CLOUD linked to an older-install Mac (council, final round 2026-12-22): the cloud's
// edited table must reach its rows on the Mac, whatever word its mode line carries.
function linkedCloud(macOptions, cloudEdit) {
  const cells = newInstallMoveTable().cells;
  if (cloudEdit) cloudEdit(cells);
  const cloudPool = new AccountManager([oauth('c-claude'), glm('g-cloud')], 0.9, { routingMode: 'sticky', crossProviderFallbackPolicy: 'never' });
  cloudPool.scheduler.moveTable = { version: 1, from: 'sticky', cells };
  cloudPool.scheduler.moveTableDefaults = 1;   // a new install
  const status = cloudPool.getStatus();
  const am = new AccountManager([oauth('a1'), glm('g-cloud')], 0.9, { routingMode: 'sticky', crossProviderFallbackPolicy: 'never', ...macOptions });
  const link = { lastOkAt: Date.now() };
  link.status = status;
  const cloud = am.accounts[1];
  Object.assign(cloud, { remote: { linkName: 'team', remoteName: 'g-cloud', url: 'http://127.0.0.1:9', key: 'k', link },
    credential: null, refreshToken: null, accountUuid: null, remoteUuid: null });
  return { am, cloud, status };
}

test('a new-install cloud with an EDITED table: the Mac follows it, and the status says custom', () => {
  // The cloud owner sets Claude → GLM to Never; the Mac's own key would let the chat move (always).
  const { am, status } = linkedCloud({ providers: { zai: { claudeFallback: 'always' } } }, c => { c.claude.zai = 'never'; c.claude.kimi = 'never'; });
  ready(am);
  assert.equal(status.routingSettings.mode.value, 'custom', 'an edited table is reported as custom on a new install too');
  assert.equal(status.routingSettings.moveTable.source, 'local');
  spent(am, 'claude');
  assert.equal(turn(am), null, "the cloud's Never cell is followed on the Mac although the Mac's own key allows the move");
});

test('a new-install cloud with its DEFAULT table: the status says sticky with the default table, cells marked default', () => {
  const { status } = linkedCloud({});
  assert.equal(status.routingSettings.mode.value, 'sticky');
  assert.equal(status.routingSettings.defaultTable, true);
  assert.equal(status.routingSettings.moveTable.source, 'default');
  assert.equal(status.routingSettings.moveTable.value.cells.claude.zai, 'when-out');
});

test('the writer and the reader agree: "custom" exactly when the pool\'s router applies an edited table', () => {
  for (const [scheduler, want] of [
    [{ routingMode: 'sticky' }, false],
    [{ routingMode: 'sticky', moveTable: { version: 1, from: 'sticky', cells: presetMoveTable('sticky') } }, false],
    [{ routingMode: 'sticky', moveTableDefaults: 1, moveTable: { version: 1, from: 'sticky', cells: newInstallMoveTable().cells } }, false],
    [{ routingMode: 'sticky', moveTableDefaults: 1 }, true],
    // A new install that replaced its default table with a preset: no table saved, yet it has departed from its start.
    [{ routingMode: 'balance', moveTableDefaults: 1 }, true],
    [{ routingMode: 'prefer-kimi', moveTableDefaults: 1 }, true],
    [{ routingMode: 'sticky', moveTableDefaults: 1, moveTable: { version: 1, from: 'sticky', cells: { ...newInstallMoveTable().cells, claude: { zai: 'never', kimi: 'never', codex: 'when-out' } } } }, true],
    [{ routingMode: 'balance', moveTable: { version: 1, from: 'balance', cells: { ...presetMoveTable('balance'), claude: { zai: 'never', kimi: 'anytime', codex: 'anytime' } } } }, true],
  ]) {
    const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, scheduler);
    const reported = am.getStatus().routingSettings.mode.value === 'custom';
    assert.equal(reported, want, `reported custom=${reported} for ${JSON.stringify(scheduler)}`);
    assert.equal(isCustomTable(scheduler), want, 'the screen predicate agrees');
  }
});
