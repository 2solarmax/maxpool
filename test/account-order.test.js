// The account order (owner 2026-12-26): which account a NEW chat gets first. Local accounts
// before cloud ones, and in each place Claude, ChatGPT, GLM, Kimi, unless the user changed it.
// A chat under way stays where it is. Synthetic accounts only; nothing leaves the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { DEFAULT_ACCOUNT_ORDER, readAccountOrder, validAccountOrder, withNextPlace, withProviderUp } from '../src/account-order.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySettingsChange, createDefaultConfig, loadOrCreateConfig } from '../src/config.js';
import { newInstallMoveTable } from '../src/move-table.js';
import { describeRoutingSettings, readReportedSettings, routingSettingsStatusLines } from '../src/routing-settings.js';

const HOUR = 3_600_000;
const quiet = (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return fn(); } finally { [console.log, console.warn, console.error] = saved; }
};
const MODELS = [{ slug: 'gpt-6.2-sol', efforts: ['high'] }];
const local = {
  claude: (n) => ({ name: n, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR }),
  codex: (n) => ({ name: n, type: 'oauth', provider: 'codex', codexAuth: 'native', codexAccountId: `w-${n}`, accountUuid: `u-${n}`,
    accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, priority: 30, codexModels: MODELS }),
  zai: (n) => ({ name: n, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 10 }),
  kimi: (n) => ({ name: n, type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 20 }),
};
const quota = (family, used, now = Date.now()) => (family === 'zai' || family === 'kimi'
  ? { providerSes: used, providerSesReset: now + 2 * HOUR, providerWk: 0.2, providerWkReset: now + 96 * HOUR }
  : { unified5h: used, unified5hReset: now + 2 * HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
const FAMILIES = ['claude', 'codex', 'zai', 'kimi'];

/** One local and one linked cloud account of every provider: `L-zai`, `C-zai` and so on. The
 *  cloud ones are created by the real link code, from a status like a serving pool's. */
function pool(scheduler = {}, { locals = FAMILIES, clouds = FAMILIES, copies = 1, settings } = {}) {
  const rows = locals.flatMap(f => Array.from({ length: copies }, (_, i) => local[f](`L-${f}${i || ''}`)));
  const am = new AccountManager(rows, 0.9, { providers: { zai: { peakWindows: [] }, kimi: { peakWindows: [], claudeFallback: 'when-exhausted' } }, ...scheduler });
  for (const a of am.accounts) Object.assign(a.quota, quota(a.name.replace(/^L-|\d+$/g, ''), 0.2));
  quiet(() => am.syncRemoteMirrors({ name: 'team', url: 'http://y', key: 'k', lastOkAt: Date.now(), status: { ...(settings ? { routingSettings: settings } : {}), accounts: clouds.map(f => ({
    name: `C-${f}`, type: f === 'zai' || f === 'kimi' ? 'provider' : 'oauth', provider: f === 'claude' ? 'anthropic' : f, enabled: true, status: 'active',
    ...(f === 'codex' ? { codexAuth: 'native', codexModels: MODELS } : {}), quota: quota(f, 0.2) })) } }));
  return am;
}
const short = (name) => name.replace(/ ☁$/, '');
/** A new install's table with every key under it at Never, so the router reads the table's
 *  When out cells themselves (a cell equal to its key is left to the key). */
const TABLE = { routingMode: 'sticky', moveTable: newInstallMoveTable(), moveTableDefaults: 1,
  providers: { zai: { peakWindows: [], claudeFallback: 'never' }, kimi: { peakWindows: [], claudeFallback: 'never' } } };
let n = 0;
function turn(am, chat = `new${++n}`, over = {}) {
  const ri = { affinityKey: `${chat}:h`, model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000, profile: 'all', path: '/v1/messages',
    codexCompatible: true, openAIModel: 'gpt-6.2-sol', now: Date.now(), ...over };
  const lease = quiet(() => am.acquireAccount(ri));
  if (!lease) return null;
  quiet(() => { am.noteConversationServed(ri, lease.account); am.releaseAccount(lease, { status: 200, success: true }); });
  return short(lease.account.name);
}
const pause = (am, name) => {
  const a = am.accounts.find(x => short(x.name) === name);
  Object.assign(a.quota, quota(name.slice(2), 1));
};
/** Where new chats go as each account in turn runs out. */
function drain(am) {
  const seen = [];
  for (let i = am.accounts.length; i > 0; i--) {
    const got = turn(am);
    if (!got) break;
    seen.push(got); pause(am, got);
  }
  return seen;
}
const order = (first, providers) => ({ version: 1, first, providers });

test('with nothing set: every local account, then every cloud one; Claude, ChatGPT, GLM, Kimi in each', () => {
  assert.deepEqual(drain(pool()), ['L-claude', 'L-codex', 'L-zai', 'L-kimi', 'C-claude', 'C-codex', 'C-zai', 'C-kimi']);
});

test('a new install, whose table says When out for Claude to GLM, follows the same order', () => {
  const am = pool(TABLE);
  assert.deepEqual([...am._movePolicy(am.accounts[0]).edited].sort(), ['claude>kimi', 'claude>zai'], 'the table decides');
  assert.deepEqual(drain(am).slice(0, 5), ['L-claude', 'L-codex', 'L-zai', 'L-kimi', 'C-claude']);
});

test('a saved order decides: cloud first, GLM before Claude', () => {
  const am = pool({ accountOrder: order('cloud', ['zai', 'claude', 'kimi', 'codex']) });
  assert.deepEqual(drain(am), ['C-zai', 'C-claude', 'C-kimi', 'C-codex', 'L-zai', 'L-claude', 'L-kimi', 'L-codex']);
});

test('no preference between local and cloud: the provider order alone', () => {
  const am = pool({ accountOrder: order('any', ['codex', 'claude', 'zai', 'kimi']) });
  assert.deepEqual(drain(am).map(x => x.slice(2)), ['codex', 'codex', 'claude', 'claude', 'zai', 'zai', 'kimi', 'kimi']);
});

test('the order applies to the next chat after it is saved, with no restart', () => {
  const am = pool();
  assert.equal(turn(am), 'L-claude');
  am.scheduler.accountOrder = order('local', ['zai', 'claude', 'codex', 'kimi']);
  assert.equal(turn(am), 'L-zai');
});

test('a chat under way stays on its account when one higher in the order frees up', () => {
  for (const [out, stays] of [[['L-claude'], 'L-codex'], [['L-claude', 'L-codex', 'L-zai', 'L-kimi'], 'C-claude'], [['L-claude', 'L-codex', 'L-zai', 'L-kimi', 'C-claude', 'C-codex'], 'C-zai']]) {
    const am = pool();
    for (const name of out) pause(am, name);
    assert.equal(turn(am, 'chat'), stays);
    for (const name of out) Object.assign(am.accounts.find(x => short(x.name) === name).quota, quota(name.slice(2), 0.2));
    assert.equal(turn(am), 'L-claude', 'a new chat goes to the freed account');
    // GLM accounts share one cache, so there the local one is as warm as the cloud one.
    assert.equal(turn(am, 'chat'), stays === 'C-zai' ? 'L-zai' : stays, 'the chat under way does not');
  }
});

test('a chat idle past the cache window is placed by the order again', () => {
  for (const mode of ['prefer-claude', 'sticky']) {
    const am = pool({ routingMode: mode });
    pause(am, 'L-claude');
    assert.equal(turn(am, 'chat'), 'L-codex');
    Object.assign(am.accounts[0].quota, quota('claude', 0.2));
    assert.equal(turn(am, 'chat'), 'L-codex', 'still warm');
    am.conversationLastServedAt.set('chat:h', Date.now() - am._cacheAffinityWindowMs() - 1);
    assert.equal(turn(am, 'chat'), 'L-claude', mode);
  }
});

test('a chat whose account ran out moves by the order, a local account of another provider before cloud Claude', () => {
  for (const scheduler of [{}, TABLE]) {
    const am = pool({ routingMode: 'sticky', ...scheduler }, { locals: ['claude', 'zai'] });
    assert.equal(turn(am, 'chat'), 'L-claude');
    pause(am, 'L-claude');
    assert.equal(turn(am, 'chat'), 'L-zai');
  }
});

test('Never still bars a provider, wherever the order puts it', () => {
  const am = pool({ accountOrder: order('local', ['zai', 'claude', 'codex', 'kimi']), providers: { zai: { peakWindows: [], claudeFallback: 'never' }, kimi: { claudeFallback: 'never' } } });
  assert.deepEqual(drain(am), ['L-claude', 'L-codex', 'C-claude', 'C-codex']);
});

test('GLM takes chats without a setting; Kimi, not in the owner\'s order, still needs one', () => {
  const am = pool({ providers: { zai: { peakWindows: [] }, kimi: { peakWindows: [] } } });
  assert.deepEqual(drain(am), ['L-claude', 'L-codex', 'L-zai', 'C-claude', 'C-codex', 'C-zai']);
});

test('an account at its in-flight limit has no room for a new chat: the next in the order takes it', () => {
  const am = pool({}, { locals: ['claude'] });
  const held = am.accounts.find(a => a.name === 'L-claude');
  held.inFlight = am._pinBusyLimit(held);
  assert.equal(turn(am), 'C-claude');
  held.inFlight = 0;
  assert.equal(turn(am), 'L-claude');
});

test('modes: Balance ignores the provider order, Prefer GLM puts GLM first, local stays before cloud in both', () => {
  assert.ok(drain(pool({ routingMode: 'balance' })).slice(0, 4).every(x => x.startsWith('L-')));
  assert.deepEqual(drain(pool({ routingMode: 'prefer-zai' })).slice(0, 5), ['L-zai', 'L-claude', 'L-codex', 'L-kimi', 'C-zai']);
});

test('a provider in its peak hours goes behind every other account', () => {
  const am = pool({ accountOrder: order('local', ['zai', 'claude', 'codex', 'kimi']) }, { locals: ['claude', 'zai'], clouds: ['claude'] });
  am._peakTier = (a) => (a?.provider === 'zai' ? 1 : 0);
  assert.deepEqual(drain(am), ['L-claude', 'C-claude', 'L-zai']);
});

test('a terminal: its new chats follow the order, local before cloud; its chat under way stays put', () => {
  const am = pool({ routingMode: 'sticky' }, { locals: ['claude'] });
  const terminal = { sessionKey: 'T' };
  const free = (name) => Object.assign(am.accounts.find(a => short(a.name) === name).quota, quota('claude', 0.2));
  pause(am, 'L-claude'); pause(am, 'C-claude'); pause(am, 'C-codex');
  assert.equal(turn(am, 'one', terminal), 'C-zai');
  free('C-claude');
  assert.equal(turn(am, 'one', terminal), 'C-zai', 'warm on GLM: stays');
  assert.equal(turn(am, 'two', terminal), 'C-claude', 'a new chat goes to the better provider');
  free('L-claude');
  assert.equal(turn(am, 'three', terminal), 'L-claude', 'and to a local account once one is free');
  assert.equal(turn(am, 'one', terminal), 'C-zai', 'the first chat is not pulled along');
  assert.equal(turn(am, 'two', terminal), 'C-claude', 'nor the second');
  assert.equal(turn(am, 'three', terminal), 'L-claude');
});

test('a terminal whose first account comes back keeps a chat that is warm on another provider or in the other place', () => {
  for (const [locals, stays] of [[['claude'], 'C-claude'], [['claude', 'zai'], 'L-zai']]) {
    const am = pool({ routingMode: 'sticky' }, { locals });
    const terminal = { sessionKey: 'T' };
    assert.equal(turn(am, 'chat', terminal), 'L-claude');
    pause(am, 'L-claude');
    assert.equal(turn(am, 'chat', terminal), stays);
    Object.assign(am.accounts[0].quota, quota('claude', 0.2));
    assert.equal(turn(am, 'chat', terminal), stays, 'warm there');
    am.conversationLastServedAt.set('chat:h', Date.now() - am._cacheAffinityWindowMs() - 1);
    assert.equal(turn(am, 'chat', terminal), 'L-claude', 'idle past the window: back');
  }
});

test('a terminal leaving a hot cloud account: its warm chat goes to an account of that provider, not to a local one of a lower provider', () => {
  const am = pool({ routingMode: 'sticky' }, { locals: ['claude', 'zai'], clouds: ['claude'] });
  const terminal = { sessionKey: 'T', bodyThinkingScanned: true };
  pause(am, 'L-claude'); pause(am, 'L-zai');
  assert.equal(turn(am, 'chat', terminal), 'C-claude');
  const zai = am.accounts.find(a => a.name === 'L-zai');
  Object.assign(zai.quota, quota('zai', 0.05));
  am.accounts.find(a => a.remote).quota.unified5h = 0.88;   // hot, below its pause point
  assert.equal(turn(am, 'chat', terminal), 'C-claude', 'warm: local GLM does not take it for its place alone');
  assert.equal(turn(am, 'new', terminal), 'L-zai', 'a new chat follows the order');
});

test('a chat on a busy local account goes to an idle cloud account of the same provider', () => {
  const am = pool({ routingMode: 'prefer-claude' }, { locals: ['claude', 'zai'], clouds: ['claude'] });
  assert.equal(turn(am, 'chat'), 'L-claude');
  assert.equal(turn(am, 'chat'), 'L-claude');
  Object.assign(am.accounts[0], { inFlight: 12, activeWeight: 400 });
  assert.equal(turn(am, 'chat'), 'C-claude', 'on score, and not to the local GLM account');
});

test('a chat served beside its terminal\'s account does not become the terminal\'s home', () => {
  const am = pool({ routingMode: 'sticky' }, { locals: ['claude'], clouds: ['claude'], copies: 2 });
  const terminal = { sessionKey: 'T' };
  const set = (used, ...names) => names.forEach(name => Object.assign(am.accounts.find(a => a.name === name).quota, quota('claude', used)));
  assert.equal(turn(am, 'three', terminal), 'L-claude');
  set(1, 'L-claude', 'L-claude1');
  assert.equal(turn(am, 'one', terminal), 'C-claude');
  set(0.2, 'L-claude', 'L-claude1');
  assert.equal(turn(am, 'one', terminal), 'C-claude', 'warm in the cloud: stays there');
  assert.equal(am.sessionBindings.get('T').homeName, 'L-claude');
  assert.equal(turn(am, 'two', terminal), 'L-claude', 'the terminal\'s own account, not its sibling');
  assert.equal(turn(am, 'three', terminal), 'L-claude', 'and the chat warm there is not re-sent');
});

test('a turn beside the terminal\'s account is no migration, and a linked pool\'s own pick does not re-home the terminal', () => {
  const am = pool({ routingMode: 'sticky' }, { locals: ['claude'], clouds: ['claude', 'zai'] });
  const terminal = { sessionKey: 'T' };
  assert.equal(turn(am, 'home', terminal), 'L-claude');
  pause(am, 'L-claude');
  assert.equal(turn(am, 'side', terminal), 'C-claude');
  Object.assign(am.accounts[0].quota, quota('claude', 0.2));
  const ri = { affinityKey: 'side:h', model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000, profile: 'all', path: '/v1/messages', now: Date.now(), ...terminal };
  assert.equal(turn(am, 'home', terminal), 'L-claude');
  const lease = quiet(() => am.acquireAccount(ri));
  assert.equal(short(lease.account.name), 'C-claude');
  assert.equal(lease.migratedFromName, null, 'the chat was answered by this account before');
  const before = { ...am.sessionBindings.get('T') };
  assert.equal(quiet(() => am.reattributeLease(lease, am.accounts.find(a => short(a.name) === 'C-zai'))), true);
  assert.deepEqual(am.sessionBindings.get('T'), before);
});

test('a terminal whose own account runs out does not take along a chat that is warm on another one', () => {
  const am = pool({ routingMode: 'sticky' }, { locals: ['claude', 'codex'], clouds: ['claude'] });
  const terminal = { sessionKey: 'T' };
  pause(am, 'L-claude'); pause(am, 'L-codex');
  assert.equal(turn(am, 'one', terminal), 'C-claude');
  for (const name of ['L-claude', 'L-codex']) Object.assign(am.accounts.find(a => a.name === name).quota, quota('claude', 0.2));
  assert.equal(turn(am, 'two', terminal), 'L-claude');
  pause(am, 'L-claude');
  assert.equal(turn(am, 'one', terminal), 'C-claude', 'still warm in the cloud');
  assert.equal(turn(am, 'three', terminal), 'L-codex', 'a new chat follows the order');
});

test('after a restart a chat already under way is held to its When out cell, a new one is placed by the order', () => {
  for (const [record, want] of [[[], 'L-zai'], [[['chat:h', 'claude']], 'L-claude']]) {
    const am = pool({ ...TABLE, accountOrder: order('local', ['zai', 'claude', 'codex', 'kimi']) });
    am.restoreSessionProviders(record);
    assert.equal(turn(am, 'chat'), want);
  }
});

test('When out: a chat the order placed on another provider is not sent back on its next turn', () => {
  for (const over of [{}, { sessionKey: 'T' }]) {
    const first = pool({ ...TABLE, accountOrder: order('local', ['kimi', 'claude', 'codex', 'zai']) });
    assert.equal(turn(first, 'chat', over), 'L-kimi');
    assert.equal(turn(first, 'chat', over), 'L-kimi', 'Claude has room, the chat is warm on Kimi');
    const full = pool(TABLE, { locals: ['claude', 'kimi'] });
    const claude = full.accounts[0];
    claude.inFlight = full._pinBusyLimit(claude);
    assert.equal(turn(full, 'chat', over), 'L-kimi', 'the local Claude account is at its in-flight limit');
    claude.inFlight = 0;
    assert.equal(turn(full, 'chat', over), 'L-kimi');
  }
});

test('Anytime: the chat\'s own provider and the other share one place, whichever is higher on the list', () => {
  const cells = { ...newInstallMoveTable().cells, claude: { zai: 'anytime', kimi: 'never', codex: 'when-out' } };
  for (const providers of [['zai', 'claude', 'codex', 'kimi'], ['claude', 'zai', 'codex', 'kimi']]) {
    const am = pool({ routingMode: 'sticky', moveTable: { version: 1, from: 'sticky', cells }, accountOrder: order('local', providers) });
    const rank = (name) => am._effectivePriority(am.accounts.find(a => a.name === name), {});
    assert.equal(rank('L-zai'), rank('L-claude'));
    assert.ok(rank('L-codex') > rank('L-claude'));
  }
});

test('a user\'s own priority still ranks one account against its siblings, never across providers', () => {
  const am = new AccountManager([local.claude('a'), { ...local.claude('b'), priority: -5 }, { ...local.zai('g'), priority: -400 }], 0.9,
    { providers: { zai: { peakWindows: [] } } });
  for (const a of am.accounts) Object.assign(a.quota, quota(a.type === 'provider' ? 'zai' : 'claude', 0.2));
  assert.equal(turn(am), 'b');
});

test('an unreadable saved order is the default, and a save refuses one', () => {
  for (const bad of [null, 'local', {}, order('here', DEFAULT_ACCOUNT_ORDER.providers), order('local', ['claude']), order('local', ['claude', 'claude', 'zai', 'kimi']),
    { ...order('local', ['claude', 'codex', 'zai', 'kimi']), version: 2 }]) {
    assert.equal(validAccountOrder(bad), false);
    assert.deepEqual(readAccountOrder({ accountOrder: bad }), readAccountOrder({}));
    assert.throws(() => applySettingsChange(createDefaultConfig(), { scheduler: { accountOrder: bad } }), /account order/);
  }
  const am = pool({ accountOrder: { first: 'cloud' } });
  assert.equal(turn(am), 'L-claude');
});

test('a save keeps every other setting, and an install that saved nothing has no order on disk', () => {
  const config = createDefaultConfig();
  assert.equal(Object.hasOwn(config.scheduler, 'accountOrder'), false);
  const before = structuredClone(config);
  const next = withProviderUp(withNextPlace(readAccountOrder(config.scheduler)), 2);
  applySettingsChange(config, { scheduler: { accountOrder: next } });
  assert.deepEqual(config, { ...before, scheduler: { ...before.scheduler, accountOrder: order('cloud', ['claude', 'zai', 'codex', 'kimi']) } });
});

test('a saved order is read from the config file at the next start; a broken one starts the pool on the default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-order-'));
  const before = process.env.MAXPOOL_CONFIG;
  process.env.MAXPOOL_CONFIG = join(dir, 'maxpool.json');
  try {
    for (const [saved, first] of [[order('cloud', ['zai', 'claude', 'codex', 'kimi']), 'C-zai'], [{ version: 1, first: 'moon' }, 'L-claude']]) {
      await writeFile(process.env.MAXPOOL_CONFIG, JSON.stringify({ proxy: { port: 3456 }, accounts: [], scheduler: { accountOrder: saved } }));
      const config = await loadOrCreateConfig();
      assert.equal(turn(pool({ accountOrder: config.scheduler.accountOrder })), first);   // not its peak hours: they depend on the time of day
      assert.deepEqual(JSON.parse(await readFile(process.env.MAXPOOL_CONFIG, 'utf8')).scheduler.accountOrder, saved, 'the file is left as it was');
    }
  } finally {
    if (before === undefined) delete process.env.MAXPOOL_CONFIG; else process.env.MAXPOOL_CONFIG = before;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the edits: the place goes round, a provider moves up one, the first stays', () => {
  const o = readAccountOrder();
  assert.deepEqual([o.first, withNextPlace(o).first, withNextPlace(withNextPlace(o)).first, withNextPlace(withNextPlace(withNextPlace(o))).first], ['local', 'cloud', 'any', 'local']);
  assert.deepEqual(withProviderUp(o, 0).providers, o.providers);
  assert.deepEqual(withProviderUp(o, 3).providers, ['claude', 'codex', 'kimi', 'zai']);
  assert.deepEqual(o.providers, [...DEFAULT_ACCOUNT_ORDER.providers], 'the order it came from is untouched');
});

test('the status names the order and whether it is the default', () => {
  const lines = (scheduler) => routingSettingsStatusLines({ routingSettings: describeRoutingSettings(pool(scheduler)), switchThreshold: 0.9 });
  assert.ok(lines({}).includes('Account order:  local first · Claude, ChatGPT, GLM, Kimi (default)'), lines({}).join('\n'));
  assert.ok(lines({ accountOrder: order('cloud', ['zai', 'claude', 'codex', 'kimi']) }).includes('Account order:  cloud first · GLM, Claude, ChatGPT, Kimi (local)'));
  assert.equal(readReportedSettings({ routingSettings: { version: 1, accountOrder: { value: order('x', []), source: 'local' } } }).accountOrder, null);
});
