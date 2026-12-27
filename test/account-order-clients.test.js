// Who is asking changes the provider list (owner 2026-12-27): Z Code gets GLM first, Codex uses
// ChatGPT only, everyone else follows the shared order. Local accounts come before cloud ones
// for all of them. Synthetic accounts and local servers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { providersFor, readAccountOrder, validAccountOrder, withProviderUp } from '../src/account-order.js';
import { clientApp } from '../src/client-identity.js';
import { createDefaultConfig } from '../src/config.js';
import { newInstallMoveTable } from '../src/move-table.js';
import { describeRoutingSettings, routingSettingsStatusLines } from '../src/routing-settings.js';
import { createProxyServer } from '../src/server.js';

const HOUR = 3_600_000;
const quiet = (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return fn(); } finally { [console.log, console.warn, console.error] = saved; }
};
const MODELS = [{ slug: 'gpt-6.2-sol', efforts: ['high'] }];
const oauth = { type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR };
const local = {
  claude: { ...oauth, name: 'L-claude' },
  codex: { ...oauth, name: 'L-codex', provider: 'codex', codexAuth: 'native', codexAccountId: 'w', accountUuid: 'u', codexModels: MODELS },
  zai: { name: 'L-zai', type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'] },
  kimi: { name: 'L-kimi', type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'] },
};
const FAMILIES = Object.keys(local);
const quota = (f, used, now = Date.now()) => (f === 'zai' || f === 'kimi'
  ? { providerSes: used, providerSesReset: now + 4 * HOUR, providerWk: 0.2, providerWkReset: now + 96 * HOUR }
  : { unified5h: used, unified5hReset: now + 4 * HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
const NO_PEAK = { zai: { peakWindows: [] }, kimi: { peakWindows: [], claudeFallback: 'when-exhausted' } };
function pool(scheduler = {}, { locals = FAMILIES, clouds = FAMILIES, settings } = {}) {
  const am = new AccountManager(locals.map(f => ({ ...local[f] })), 0.9, { providers: NO_PEAK, ...scheduler });
  for (const a of am.accounts) Object.assign(a.quota, quota(a.name.slice(2), 0.2));
  quiet(() => am.syncRemoteMirrors({ name: 'team', url: 'http://y', key: 'k', lastOkAt: Date.now(), status: { ...(settings ? { routingSettings: settings } : {}), accounts: clouds.map(f => ({
    name: `C-${f}`, type: f === 'zai' || f === 'kimi' ? 'provider' : 'oauth', provider: f === 'claude' ? 'anthropic' : f, enabled: true, status: 'active',
    ...(f === 'codex' ? { codexAuth: 'native', codexModels: MODELS } : {}), quota: quota(f, 0.2) })) } }));
  return am;
}
const short = (name) => name.replace(/ ☁$/, '');
const set = (am, name, used) => Object.assign(am.accounts.find(a => short(a.name) === name).quota, quota(name.slice(2), used));
let n = 0;
function turn(am, chat = `new${++n}`, over = {}) {
  const ri = { affinityKey: `${chat}:h`, conversationHash: chat, model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000, profile: 'all', path: '/v1/messages', codexCompatible: true, now: Date.now(), ...over };
  const lease = quiet(() => am.acquireAccount(ri));
  if (!lease) return null;
  quiet(() => { am.noteConversationServed(ri, lease.account); am.releaseAccount(lease, { status: 200, success: true }); });
  return short(lease.account.name);
}
function drain(am, over) {
  const seen = [];
  for (let i = am.accounts.length; i > 0; i--) {
    const got = turn(am, undefined, over);
    if (!got) break;
    seen.push(got); set(am, got, 1);
  }
  return seen;
}
const ZCODE = { client: 'zcode', model: 'GLM-5.3' };
const order = (providers, zcode) => ({ version: 1, first: 'local', providers, ...(zcode ? { zcode } : {}) });

test('Z Code: GLM first, Claude last, local before cloud; a GLM model never goes to Claude', () => {
  assert.deepEqual(drain(pool(), ZCODE), ['L-zai', 'L-codex', 'L-kimi', 'C-zai', 'C-codex', 'C-kimi']);
  assert.deepEqual(drain(pool(), { client: 'zcode', model: 'claude-sonnet-5-6' }), ['L-zai', 'L-codex', 'L-kimi', 'L-claude', 'C-zai', 'C-codex', 'C-kimi', 'C-claude']);
  // A linked pool that reports a table with GLM → Claude on Anytime does not lift Claude to GLM's place.
  const cells = { claude: { zai: 'anytime', kimi: 'anytime', codex: 'anytime' }, zai: { claude: 'anytime', kimi: 'anytime', codex: 'anytime' }, kimi: { claude: 'anytime', zai: 'anytime', codex: 'anytime' }, codex: { claude: 'anytime', zai: 'anytime', kimi: 'anytime' } };
  assert.equal(drain(pool({}, { locals: [], settings: { version: 1, mode: { value: 'custom', source: 'local' }, moveTable: { value: { version: 1, from: 'sticky', cells }, source: 'local' } } }), { client: 'zcode', model: 'claude-sonnet-5-6' }).join(), 'C-zai,C-codex,C-kimi,C-claude');
  assert.equal(turn(pool({}, { locals: ['claude'], clouds: ['claude'] }), 'x', ZCODE), null);
});

test('Claude Code and an unknown client follow the shared order', () => {
  for (const client of [null, undefined, 'other']) assert.equal(turn(pool(), undefined, { client }), 'L-claude');
  assert.equal(clientApp({ 'user-agent': 'claude-cli/2.1.400 (external, cli)' }), null);
  assert.equal(clientApp({ 'user-agent': 'ZCode/4.2.1' }), 'zcode');
  assert.equal(clientApp({ 'x-zcode-app-version': '4.2.1' }), 'zcode');
  assert.equal(clientApp(), null);
});

test('Codex models on the Claude route: a local ChatGPT account, then a cloud one, and nothing else', () => {
  assert.deepEqual(drain(pool(), { onlyProvider: 'codex', openAIModel: 'gpt-6.2-sol' }), ['L-codex', 'C-codex']);
});

test('Z Code takes the rest from the shared order, until it has a list of its own', () => {
  assert.deepEqual(providersFor(order(['kimi', 'claude', 'codex', 'zai']), 'zcode'), ['zai', 'kimi', 'codex', 'claude']);
  const own = withProviderUp(readAccountOrder(), 1, 'zcode');
  assert.deepEqual(own, order(['claude', 'codex', 'zai', 'kimi'], ['codex', 'zai', 'kimi', 'claude']));
  assert.deepEqual(readAccountOrder({ accountOrder: JSON.parse(JSON.stringify(own)) }), own, 'it survives the config file');
  const am = pool({ accountOrder: own });
  assert.deepEqual([turn(am, undefined, ZCODE), turn(am)], ['L-codex', 'L-claude']);
  for (const bad of [[], ['zai'], ['zai', 'claude', 'kimi'], ['zai', 'zai', 'kimi', 'codex'], 'zai']) assert.equal(validAccountOrder(order(['claude', 'codex', 'zai', 'kimi'], bad)), false);
  const lines = routingSettingsStatusLines({ routingSettings: describeRoutingSettings(am), switchThreshold: 0.9 });
  assert.ok(lines.includes('  in Z Code:    ChatGPT, GLM, Kimi, Claude'), lines.join('\n'));
});

test('Claude → GLM Never is about Claude chats: Z Code still gets GLM', () => {
  const never = { providers: { ...NO_PEAK, zai: { peakWindows: [], claudeFallback: 'never' } } };
  assert.equal(turn(pool(never), 'z', ZCODE), 'L-zai');
  assert.equal(turn(pool({ ...never, accountOrder: order(['zai', 'claude', 'codex', 'kimi']) }), 'c'), 'L-claude');
});

test('Z Code\'s list holds in every routing mode', () => {
  for (const routingMode of ['balance', 'prefer-claude', 'prefer-kimi', 'prefer-zai', 'sticky']) {
    assert.deepEqual(drain(pool({ routingMode }, { clouds: [] }), { client: 'zcode', model: 'claude-sonnet-5-6' }), ['L-zai', 'L-codex', 'L-kimi', 'L-claude'], routingMode);
  }
});

test('a Z Code chat that Claude was serving before this release stays a Claude chat', () => {
  const table = newInstallMoveTable();
  table.cells.zai.claude = 'never';
  const am = pool({ routingMode: 'sticky', moveTable: table, moveTableDefaults: 1 }, { locals: ['claude', 'zai'], clouds: [] });
  const chat = { client: 'zcode', model: 'claude-opus-5-5' };
  set(am, 'L-zai', 1);
  assert.equal(turn(am, 'old', { model: chat.model }), 'L-claude');   // the release before knew no Z Code
  am.conversationOrigin.clear();                                       // restarted into this one
  set(am, 'L-zai', 0.2);
  assert.equal(turn(am, 'old', chat), 'L-claude');
  assert.equal(turn(am, 'new', chat), 'L-zai');
});

test('GLM above Claude: new chats start on GLM, a Claude chat gone cold moves there only when Claude is out', () => {
  const fresh = createDefaultConfig().scheduler;
  for (const scheduler of [fresh, {}, { routingMode: 'prefer-kimi' }]) {
    const am = pool({ ...scheduler, providers: NO_PEAK, accountOrder: order(['zai', 'claude', 'codex', 'kimi']) }, { locals: ['claude', 'zai'] });
    if (scheduler.routingMode === 'prefer-kimi') set(am, 'C-kimi', 1);
    assert.equal(turn(am), 'L-zai');
    set(am, 'L-zai', 1);
    assert.equal(turn(am, 'chat'), 'L-claude');
    set(am, 'L-zai', 0.2);
    const cold = () => am.conversationLastServedAt.set('chat:h', Date.now() - 2 * HOUR);
    cold();
    assert.equal(turn(am, 'chat'), 'L-claude', 'Claude has room');
    set(am, 'L-claude', 1); cold();
    assert.equal(turn(am, 'chat'), 'L-zai', 'local Claude is out');
  }
});

test('GLM above Claude: a chat that started on GLM stays there after an idle hour, and a linked pin is not asked', () => {
  const am = pool({ accountOrder: order(['zai', 'claude', 'codex', 'kimi']) }, { locals: ['claude', 'zai'] });
  assert.equal(turn(am, 'born'), 'L-zai');
  am.conversationLastServedAt.set('born:h', Date.now() - 2 * HOUR);
  assert.equal(turn(am, 'born'), 'L-zai');
  set(am, 'L-zai', 1);
  assert.equal(turn(am, 'pinned'), 'L-claude');
  set(am, 'L-zai', 0.2);
  am.conversationLastServedAt.set('pinned:h', Date.now() - 2 * HOUR);
  assert.equal(turn(am, 'pinned', { pinAccount: 'L-zai', pinHop: '1', linkOrigin: 'claude' }), 'L-zai');
});

test('a retry of a chat beside its terminal\'s account does not change the terminal\'s account', () => {
  const am = pool({ routingMode: 'sticky' }, { locals: ['claude'], clouds: ['claude', 'zai'] });
  const terminal = { sessionKey: 'T' };
  assert.equal(turn(am, 'home', terminal), 'L-claude');
  set(am, 'L-claude', 1);
  assert.equal(turn(am, 'side', terminal), 'C-claude');
  set(am, 'L-claude', 0.2);
  assert.equal(turn(am, 'home', terminal), 'L-claude');
  const before = { ...am.sessionBindings.get('T') };
  const ri = { affinityKey: 'side:h', conversationHash: 'side', model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000, profile: 'all', path: '/v1/messages', now: Date.now(), ...terminal };
  const first = quiet(() => am.acquireAccount(ri));
  assert.equal(short(first.account.name), 'C-claude');
  quiet(() => am.releaseAccount(first, { status: 529, success: false }));
  set(am, 'L-claude', 1);
  const second = quiet(() => am.acquireAccount(ri, new Set([first.account.index])));
  assert.equal(short(second.account.name), 'C-zai');
  assert.deepEqual(am.sessionBindings.get('T'), before);
});

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise(r => { s.closeAllConnections?.(); s.close(r); });

test('through the server: Z Code reaches GLM with no profile header and gets the GLM model it named', async () => {
  const seen = [];
  const make = (name) => http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      seen.push([name, JSON.parse(body).model]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const servers = [make('claude'), make('glm')];
  const [cp, gp] = [await listen(servers[0]), await listen(servers[1])];
  const map = { opus: 'glm-5.3', sonnet: 'glm-5.3', haiku: 'glm-5.3', default: 'glm-5.3' };
  const am = new AccountManager([{ ...local.claude, upstream: `http://127.0.0.1:${cp}` }, { ...local.zai, upstream: `http://127.0.0.1:${gp}`, modelMap: map }], 0.9, { providers: NO_PEAK });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${cp}`, queue: { countTokensMaxWaitMs: 200 } });
  const port = await listen(proxy);
  const send = async (model, headers) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'x-api-key': 'tc-test', 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers },
      body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: `hi ${model}` }] }) });
    assert.equal(res.status, 200, await res.text());
  };
  try {
    await send('GLM-5.3-Flash', { 'user-agent': 'ZCode/4.2.1', 'x-zcode-app-version': '4.2.1' });
    await send('claude-opus-5-5', { 'user-agent': 'ZCode/4.2.1' });
    await send('claude-opus-5-5', { 'user-agent': 'claude-cli/2.1.400 (external, cli)' });
    assert.deepEqual(seen, [['glm', 'GLM-5.3-Flash'], ['glm', 'glm-5.3'], ['claude', 'claude-opus-5-5']]);
    await send('glm-4.7', { 'user-agent': 'claude-cli/2.1.400 (external, cli)', 'x-maxpool-profile': 'all', 'x-maxpool-provider': 'zai' });
    assert.deepEqual(seen.at(-1), ['glm', 'glm-5.3'], 'any other client gets the account\'s own GLM model, as before');
    am.accounts[1].enabled = false;
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, { method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'x-api-key': 'tc-test', 'content-type': 'application/json', 'user-agent': 'ZCode/4.2.1' },
      body: JSON.stringify({ model: 'GLM-5.3', messages: [{ role: 'user', content: 'hi' }] }) });
    assert.match(await res.text(), /No GLM, ChatGPT or Kimi account can take this Z Code request/);
  } finally { for (const s of [proxy, ...servers]) await close(s); }
});
