import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { codexModelFor } from '../src/codex-model-routing.js';
import { Prober } from '../src/prober.js';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

const model = (slug, efforts = ['low', 'high']) => ({ slug, efforts });
const models = [{ ...model('gpt-6.2-astra'), defaultVerbosity: 'low' }, model('gpt-6-luna'), model('gpt-6.2-sol')];

function native(name, upstream, codexModels = models) {
  return { name, type: 'oauth', provider: 'codex', codexAuth: 'native',
    codexAccountId: 'workspace-' + name, accessToken: 'fake-' + name, upstream, codexModels };
}

function request(url, modelName, session, prompt, extra = {}, headers = {}) {
  return fetch(url + '/v1/messages', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'fixture', 'x-maxpool-profile': 'all', ...headers },
    body: JSON.stringify({ model: modelName, stream: true, metadata: { user_id: JSON.stringify({ session_id: session }) },
      messages: [{ role: 'user', content: prompt }], ...extra }),
  });
}

test('newest compatible Codex model follows class and effort, while exact selections stay exact', () => {
  const account = native('one', '', [
    ...models,
    model('gpt-6.9-sol', ['low']),
    model('gpt-6.10-sol', ['high']),
    model('gpt-8-sol-preview'),
    model('gpt-8-new-family'),
  ]);
  assert.equal(codexModelFor({ model: 'claude-fable-5-2' }, account), 'gpt-6.2-astra');
  assert.equal(codexModelFor({ model: 'claude-opus-5-5' }, account), 'gpt-6.2-astra');
  assert.equal(codexModelFor({ model: 'claude-haiku-5' }, account), 'gpt-6-luna');
  assert.equal(codexModelFor({ model: 'claude-sonnet-5-2', reasoningEffort: 'high' }, account), 'gpt-6.10-sol');
  assert.equal(codexModelFor({ model: 'claude-sonnet-5-2', reasoningEffort: 'low' }, account), 'gpt-6.9-sol');
  assert.equal(codexModelFor({ openAIModel: 'gpt-6.10-sol', reasoningEffort: 'low' }, account), null);
});

test('native requests, quota, attribution and provider affinity survive compaction and account rotation', async t => {
  const hits = [];
  const ordinaryUpstream = await listen(t, http.createServer((req, res) => {
    hits.push({ provider: 'claude' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_011-claude","model":"claude-sonnet-5-2"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  }));
  const reset = Math.floor(Date.now() / 1000) + 9000;
  const codexUpstream = await listen(t, http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    hits.push({ provider: 'codex', workspace: req.headers['chatgpt-account-id'], body: parsed });
    res.writeHead(200, { 'x-codex-primary-used-percent': '52',
      'x-codex-primary-window-minutes': '10080', 'x-codex-primary-reset-at': String(reset) });
    const frames = [
      { type: 'response.created', response: { id: 'resp_' + hits.length, model: parsed.model } },
      { type: 'response.output_text.delta', item_id: 'item', delta: 'native fixture completed' },
      { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 3 } } },
    ];
    res.end(frames.map(frame => 'event: '+frame.type+'\ndata: '+JSON.stringify(frame)+'\n\n').join(''));
  }));
  const am = new AccountManager([
    { name: 'healthy Claude', type: 'apikey', apiKey: 'fake-claude', upstream: ordinaryUpstream },
    native('one', codexUpstream + '/v1/responses'),
    native('two', codexUpstream + '/v1/responses'),
  ], 0.95, { routingMode: 'balance', providers: { codex: { sessionRouting: 'same-provider' } } });
  const url = await listen(t, createProxyServer(am, { proxy: { apiKey: 'fixture' }, queue: { enabled: false } }));
  const session = 'thread-0001';
  const first = await request(url, 'claude-fable-5-2', session, 'first', {
    output_config: { effort: 'high' },
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
  }, { 'x-maxpool-provider': 'codex' });
  assert.equal(first.status, 200);
  const firstText = await first.text();
  const service = am.routingService.snapshot();
  assert.deepEqual([service.arrivals, service.requests, service.completed, service.inputTokens, service.peakSessions], [1, 1, 1, 10, 1]);
  assert.match(firstText, /native fixture completed/);
  assert.match(firstText, /"model":"claude-fable-5-2"/);
  const id = /"id":"(msg_maxpool_codex_[^"]+)"/.exec(firstText)?.[1];
  assert.ok(id);
  assert.match(id, /_effort-high_/);
  const routeURL = url + '/maxpool/last-route?messageId=' + encodeURIComponent(id);
  assert.deepEqual(await (await fetch(routeURL, { headers: { 'x-api-key': 'fixture' } })).json(),
    { provider: 'codex', model: 'gpt-6.2-astra' });
  assert.equal((await fetch(routeURL)).status, 401);
  const firstAccount = am.accounts.find(account => 'workspace-' + account.name === hits[0].workspace);
  assert.equal(firstAccount.quota.unified7d, 0.52);
  assert.equal(firstAccount.quota.unified7dReset, reset * 1000);
  assert.equal(firstAccount.usage.totalRequests, 1, 'Claude Code receives one response from the native Codex account');
  assert.ok(Number.isFinite(Date.parse(firstAccount.usage.lastUsed)));
  assert.deepEqual(hits[0].body.reasoning, { effort: 'high' });
  assert.deepEqual(hits[0].body.text, { verbosity: 'low' }, 'the model default Codex itself sends');
  assert.equal(hits[0].body.tools[0].type, 'function');
  const saved = am.exportSessionProviders();
  am.conversationProvider.clear();
  am.restoreSessionProviders(saved);

  firstAccount.enabled = false;
  const second = await request(url, 'claude-haiku-5', session, 'compacted replacement history');
  assert.equal(second.status, 200);
  assert.match(await second.text(), /native fixture completed/);
  assert.equal(hits[1].body.model, 'gpt-6-luna');
  assert.equal(hits[1].body.text, undefined, 'nothing is sent for a model with no known default');
  assert.notEqual(hits[1].workspace, hits[0].workspace);
  am.accounts.filter(account => account.provider === 'codex').forEach(account => { account.enabled = false; });
  const blocked = await request(url, 'claude-haiku-5', session, 'another turn');
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /No Codex account can serve this request/);
  assert.equal(hits.length, 2, 'with stickiness opted in, the healthy Claude account must not serve an OpenAI-origin session');
  const newThread = await request(url, 'claude-sonnet-5-2', 'thread-0002', 'new session');
  assert.equal(newThread.status, 200);
  await newThread.text();
  assert.equal(hits[2].provider, 'claude');
});

test('Claude Code uses a cacheable Codex prefix and scopes the cache key to the caller, thread, model and account', async t => {
  const calls = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const body = JSON.parse(payload);
    calls.push({ body, session: req.headers['session-id'] });
    const usage = { input_tokens: 2000, output_tokens: 5, input_tokens_details: {
      cached_tokens: calls.length === 2 ? 1500 : 0, cache_write_tokens: 200,
    } };
    const completed = { type: 'response.completed', response: { id: 'resp_' + calls.length, usage } };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(completed) + '\n\n');
  }));
  const am = new AccountManager([native('one', upstream), { ...native('two', upstream), enabled: false }]);
  const url = await listen(t, createProxyServer(am, { proxy: { clients: [
    { name: 'owner', key: 'fixture' }, { name: 'peer', key: 'peer-fixture' },
  ] }, queue: { enabled: false } }));
  const thread = '11bb22cc-3333-4444-5555-aaaabbbbcccc';
  const base = { system: [
    { type: 'text', text: 'x-anthropic-billing-header: turn=1' },
    { type: 'text', text: 'Stable developer instructions.', cache_control: { type: 'ephemeral' } },
  ], stream: false };
  const ask = async ({ session = thread, modelName = 'gpt-6.2-sol', extra = {}, headers = {} } = {}) => {
    const result = await request(url, modelName, session, 'Original question', { ...base, ...extra }, headers);
    assert.equal(result.status, 200);
    return result.json();
  };
  await ask();
  const reply = await ask({ session: 'different-metadata', extra: {
    system: [{ type: 'text', text: 'x-anthropic-billing-header: turn=2' }, { type: 'text', text: 'Stable developer instructions.' }],
    messages: [{ role: 'user', content: 'Compacted history and follow-up question' }],
  }, headers: { 'x-claude-code-session-id': thread } });
  assert.deepEqual(calls[0].body.input[0], { role: 'developer', content: [{ type: 'input_text', text: 'Stable developer instructions.' }] });
  assert.deepEqual(calls[1].body.input[0], calls[0].body.input[0]);
  assert.equal(calls[0].body.instructions, '');
  assert.notEqual(calls[1].body.input[1].content[0].text, calls[0].body.input[1].content[0].text);
  const cacheKey = calls[0].body.prompt_cache_key;
  assert.match(cacheKey, /^[a-f0-9]{64}$/);
  assert.equal(calls[0].session, cacheKey);
  assert.equal(calls[1].session, cacheKey);
  assert.equal(calls[1].body.prompt_cache_key, cacheKey);
  assert.deepEqual(reply.usage, { input_tokens: 300, cache_read_input_tokens: 1500,
    cache_creation_input_tokens: 200, output_tokens: 5 });
  const { cr, cc, promptTokens, hit } = am.efficiencyOverall().codex;
  assert.deepEqual({ cr, cc, promptTokens, hit }, { cr: 1500, cc: 400, promptTokens: 4000, hit: 0.375 });
  const observed = am.accountCacheWindows(am.accounts[0]).windows.all;
  assert.deepEqual([observed.input, observed.cacheRead, observed.cacheWrite, observed.output, observed.hit],
    [2100, 1500, 400, 10, 0.375]);

  await ask({ extra: { metadata: { user_id: 'legacy_user_account_session_' + thread } } });
  assert.equal(calls.at(-1).session, cacheKey);
  for (const selection of [
    { session: 'another-thread' },
    { headers: { 'x-claude-code-agent-id': 'subagent-1' } },
    { extra: { metadata: { user_id: JSON.stringify({ session_id: thread, agent_id: 'subagent-2' }) } } },
    { headers: { 'x-api-key': 'peer-fixture' } },
    { modelName: 'gpt-6.2-astra' },
  ]) await ask(selection);
  am.accounts[0].enabled = false;
  am.accounts[1].enabled = true;
  await ask();
  const otherKeys = calls.slice(3).map(({ body, session }) => {
    assert.equal(session, body.prompt_cache_key);
    assert.notEqual(session, cacheKey);
    return session;
  });
  assert.equal(new Set(otherKeys).size, otherKeys.length);
  await ask({ extra: { metadata: {}, system: undefined } });
  assert.equal(calls.at(-1).session, undefined);
  assert.equal(calls.at(-1).body.prompt_cache_key, undefined);
  assert.equal(calls.at(-1).body.instructions, 'You are a helpful coding assistant.');
});

test('Codex quota sweep refreshes ETag catalog without trying Anthropic endpoints', async () => {
  const am = new AccountManager([native('one', null)]);
  const original = am.accounts[0];
  original.quota.codexCatalogEtag = 'prior';
  let catalogCalls = 0;
  const prober = new Prober(am, { usageGapMs: 0,
    probeFn: async () => { assert.fail('Codex must not hit Anthropic'); },
    codexProbeFn: async () => ({ sevenDay: { utilization: 0.5, resetAt: Date.now() + 50000 },
      modelBuckets: [], resetCredits: { available: 3, applicable: 0 } }),
    codexCatalogFn: async (_account, { etag }) => {
      assert.equal(etag, 'prior');
      catalogCalls++;
      return { models: [model('gpt-6.3-sol')], etag: 'new', version: '0.200.0' };
    },
  });
  await prober.probeAll();
  await prober.probeAll();
  assert.equal(catalogCalls, 1);
  assert.equal(original.quota.codexCatalogEtag, 'new');
  assert.equal(original.quota.codexCatalogVersion, '0.200.0');
  assert.equal(original.quota.codexResetCredits.available, 3);
  assert.equal(codexModelFor({ model: 'claude-sonnet-5-2' }, original), 'gpt-6.3-sol');
});

test('browser account screen shows native quota and banked reset inventory', async t => {
  const { runInNewContext } = await import('node:vm');
  const am = new AccountManager([native('codex screen fixture', null)]);
  am.applyCodexUsageData(0, { sevenDay: { utilization: 0.45, resetAt: Date.now() + 1800000 },
    modelBuckets: [], resetCredits: { available: 3, applicable: 0 } });
  const url = await listen(t, createProxyServer(am, { proxy: { apiKey: 'fixture' }, queue: { enabled: false } }));
  const doc = await (await fetch(url + '/maxpool/screen')).text();
  const script = /<script>([\s\S]+)<\/script>/.exec(doc)?.[1];
  assert.ok(script);
  const app = {};
  let ready;
  const finished = new Promise(resolve => { ready = resolve; });
  runInNewContext(script, {
    document: { getElementById(id) { if (id === 'out') ready(); return id === 'app' ? app : {}; } },
    localStorage: { getItem() { return 'fixture'; } },
    fetch: (path, options) => fetch(url + path, options),
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {},
  });
  await finished;
  assert.match(app.innerHTML, /codex screen fixture/);
  assert.match(app.innerHTML, /class="sub">Codex/);
  assert.match(app.innerHTML, /45%/);
  assert.match(app.innerHTML, /Weekly reset/);
  assert.match(app.innerHTML, /3 banked resets/);
  // Unset means on for a locally owned native account; only an explicit off reads off.
  assert.match(app.innerHTML, /Automatic resets on/);
});

test('a native model-specific limit follows the account’s selected effort-compatible model', () => {
  const account = native('fixture', null, [model('gpt-6.3-astra', ['low']), model('gpt-6.2-astra', ['high'])]);
  const am = new AccountManager([account], 0.95, { routingMode: 'balance' });
  const stamp = Date.now() + 100000;
  am.applyCodexUsageData(0, { modelBuckets: [{ slug: 'premium', utilization: 1, resetAt: stamp }] });
  am.accounts[0].quota.codexLimitByModel = { 'gpt-6.3-astra': 'premium' };
  const info = { profile: 'all', path: '/v1/messages', model: 'claude-fable-5-2', codexCompatible: true };
  assert.equal(am.hasAvailableRoute({ ...info, reasoningEffort: 'low' }), false);
  assert.equal(am.hasAvailableRoute({ ...info, reasoningEffort: 'high' }), true);
});

test('a Codex-origin session continues on Claude through the proxy when every Codex account is out', async t => {
  const hits = [];
  const claudeUpstream = await listen(t, http.createServer((req, res) => {
    hits.push('claude');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_claude","model":"claude-haiku-5"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  }));
  const reset = Math.floor(Date.now() / 1000) + 9000;
  const codexUpstream = await listen(t, http.createServer(async (req, res) => {
    for await (const chunk of req) { void chunk; }
    hits.push('codex');
    res.writeHead(200, { 'x-codex-primary-used-percent': '52',
      'x-codex-primary-window-minutes': '10080', 'x-codex-primary-reset-at': String(reset) });
    res.end('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-6-luna"}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n');
  }));
  const am = new AccountManager([
    { name: 'healthy Claude', type: 'apikey', apiKey: 'fake-claude', upstream: claudeUpstream },
    native('one', codexUpstream + '/v1/responses'),
  ], 0.95, { routingMode: 'balance' });
  const url = await listen(t, createProxyServer(am, { proxy: { apiKey: 'fixture' }, queue: { enabled: false } }));
  const session = 'default-fallback-thread';
  const first = await request(url, 'claude-haiku-5', session, 'start on codex', {}, { 'x-maxpool-provider': 'codex' });
  assert.equal(first.status, 200);
  await first.text();
  assert.deepEqual(hits, ['codex']);
  const codex = am.accounts[1];
  codex.quota.unified7d = 1;
  codex.quota.unified7dReset = Date.now() + 5 * 86_400_000;
  const second = await request(url, 'claude-haiku-5', session, 'codex is out for days');
  assert.equal(second.status, 200);
  assert.match(await second.text(), /msg_claude/);
  assert.deepEqual(hits, ['codex', 'claude'], 'the default routing continues the Codex-origin session on Claude');
});

test('a named pin cannot override a sticky Codex provider on the same caller and session', () => {
  const am = new AccountManager([native('codex', null), { name: 'claude', type: 'apikey', apiKey: 'fake' }], 0.9,
    { providers: { codex: { sessionRouting: 'same-provider' } } });
  const info = { clientThreadId: 'session-1', caller: 'sam', profile: 'all',
    path: '/v1/messages', model: 'claude-sonnet-5-2', codexCompatible: true };
  am.noteConversationServed(info, am.accounts[0]);
  assert.equal(am.getActiveAccount({ ...info, pinAccount: 'claude' }), null);
  assert.equal(am.getActiveAccount({ ...info, caller: 'bleu', pinAccount: 'claude' })?.name, 'claude');
});

test('linked pool accepts a native grant and advertises routing and reset metadata to the edge', async t => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PoolLink } = await import('../src/pool-link.js');
  const { sendLoginToPool } = await import('../src/cloud-login.js');
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-linked-codex-'));
  const oldConfig = process.env.MAXPOOL_CONFIG;
  process.env.MAXPOOL_CONFIG = join(dir, 'config.json');
  t.after(async () => {
    if (oldConfig === undefined) delete process.env.MAXPOOL_CONFIG;
    else process.env.MAXPOOL_CONFIG = oldConfig;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(process.env.MAXPOOL_CONFIG, JSON.stringify({ accounts: [] }));
  const am = new AccountManager([]);
  const cloud = await listen(t, createProxyServer(am, { proxy: { clients: [{ name: 'edge', key: 'fixture' }] } }));
  const prepared = await fetch(cloud + '/maxpool/chatgpt-login?native=1', { headers: { 'x-api-key': 'fixture' } });
  assert.equal((await prepared.json()).nativeCodex, true);
  const profile = { provider: 'codex', accountUuid: 'user-fixture', organizationUuid: 'workspace-fixture' };
  const creds = { codexAuth: 'native', codexAccountId: 'workspace-fixture',
    accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: Date.now() + 60000, codexModels: models };
  const result = await sendLoginToPool({ url: cloud, key: 'fixture', name: 'Team Codex', profile, creds });
  assert.equal(result.ok, true);
  const saved = JSON.parse(await readFile(process.env.MAXPOOL_CONFIG, 'utf8')).accounts[0];
  assert.equal(saved.codexAccountId, profile.organizationUuid);
  assert.equal(saved.codexAuth, 'native');
  am.applyCodexUsageData(0, { sevenDay: { utilization: 0.24, resetAt: Date.now() + 900000 },
    modelBuckets: [], resetCredits: { available: 2, applicable: 1 } });
  am.accounts[0].autoRedeemReset = true;
  const link = new PoolLink({ name: 'team', url: cloud, key: 'fixture' });
  await link.poll();
  const edge = new AccountManager([]);
  edge.syncRemoteMirrors(link);
  const mirror = edge.accounts[0];
  assert.equal(mirror.name, 'Team Codex ☁');
  assert.equal(mirror.credential, null);
  assert.equal(mirror.refreshToken, null);
  assert.equal(mirror.codexResetCredits.available, 2);
  assert.equal(edge.getStatus().accounts[0].autoRedeemReset, true);
  assert.equal(mirror.quota.unified7d, 0.24);
  assert.equal(codexModelFor({ model: 'claude-fable-5-2' }, mirror), 'gpt-6.2-astra');
});

test('an opted-in banked reset can release a dry Codex-only request without rerouting it', async t => {
  const upstream = await listen(t, http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain input */ }
    res.writeHead(200);
    res.end('data: {"type":"response.output_text.delta","item_id":"m1","delta":"after the reset"}\n\n' +
      'data: {"type":"response.completed","response":{}}\n\n');
  }));
  const am = new AccountManager([native('dry', upstream), { name: 'other-provider', type: 'apikey', apiKey: 'fake' }]);
  const resetAt = Date.now() + 3600000;
  am.applyCodexUsageData(0, { sevenDay: { utilization: 1, resetAt }, modelBuckets: [] });
  let redeemed = 0;
  const hooks = { redeemCodexForRequest(info) {
    assert.equal(info.onlyProvider, 'codex');
    redeemed++;
    am.applyCodexUsageData(0, { sevenDay: { utilization: 0, resetAt: resetAt + 3600000 }, modelBuckets: [] });
    return { redeemed: true };
  } };
  const url = await listen(t, createProxyServer(am, { proxy: { apiKey: 'fixture' }, queue: { enabled: false } }, hooks));
  const result = await request(url, 'claude-sonnet-5-2', 'thread-reset-1', 'use the eligible account',
    {}, { 'x-maxpool-provider': 'codex' });
  assert.equal(result.status, 200);
  assert.match(await result.text(), /after the reset/);
  assert.equal(redeemed, 1);
  assert.equal(am.accounts[0].completedRequests, 1);
  assert.equal(am.accounts[1].completedRequests, 0);
});

test('a running quota probe cannot apply an old grant’s response to another account', async () => {
  const am = new AccountManager([native('old', null), native('replacement', null)]);
  const [old, replacement] = am.accounts;
  let start;
  const started = new Promise(resolve => { start = resolve; });
  let answer;
  const pending = new Promise(resolve => { answer = resolve; });
  const probe = new Prober(am, { usageGapMs: 0,
    codexProbeFn: account => {
      if (account === old) { start(); return pending; }
      return { modelBuckets: [] };
    },
    codexCatalogFn: () => ({ notModified: true }),
  });
  const sweep = probe.probeAll();
  await started;
  am.removeAccount(old.index);
  assert.equal(replacement.index, 0);
  answer({ sevenDay: { utilization: 0.9, resetAt: Date.now() + 3000000 }, resetCredits: { available: 5 } });
  await sweep;
  assert.equal(replacement.quota.unified7d, null);
  assert.equal(replacement.quota.codexResetCredits, undefined);
});

test('a quota probe 401 from a removed account never refreshes the replacement', async () => {
  let rotations = 0;
  const am = new AccountManager([native('old', null),
    { ...native('replacement', null), refreshToken: 'refresh-replacement', expiresAt: Date.now() + 3600000 }], 0.9, {},
  { refreshNativeCodexToken: async () => { rotations++; throw new Error('replacement grant was called'); } });
  const [old, replacement] = am.accounts;
  let start;
  const started = new Promise(resolve => { start = resolve; });
  let answer;
  const pending = new Promise(resolve => { answer = resolve; });
  const probe = new Prober(am, { usageGapMs: 0,
    codexProbeFn: account => {
      if (account === old) { start(); return pending; }
      return { modelBuckets: [] };
    },
    codexCatalogFn: () => ({ notModified: true }),
  });
  const sweep = probe.probeAll();
  await started;
  am.removeAccount(old.index);
  assert.equal(replacement.index, 0);
  answer({ status: 401, error: 'fixture expired' });
  await sweep;
  assert.equal(rotations, 0);
  assert.equal(replacement.refreshToken, 'refresh-replacement');
});
