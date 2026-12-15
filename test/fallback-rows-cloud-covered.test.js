// Session keys can refer to the same GLM and Kimi accounts the team pool lists.
// Exercise the real proxy over HTTP with a linked pool and local provider stubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { PoolLink, FAILS_BEFORE_DOWN } from '../src/pool-link.js';

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
function close(server) { return new Promise(r => { server.closeAllConnections?.(); server.close(r); }); }

const POOL_KEY = 'mp-max';
const SESSION_ZAI_KEY = 'session-zai-key';
const SESSION_KIMI_KEY = 'session-kimi-key';
const msgBody = JSON.stringify({ model: 'claude-sonnet-test', messages: [{ role: 'user', content: 'hi' }] });

// The team pool: key-gated status listing GLM rows only, and /v1/messages that
// answers 200. `glmStatus` is mutable so a test can put the cloud row into error.
function teamPoolStub() {
  const state = { glmStatus: 'active', forwarded: 0, extraRows: [] };
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.headers['x-api-key'] !== POOL_KEY) { res.writeHead(401); res.end('{}'); return; }
    if (req.url === '/maxpool/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accounts: [
        { name: 'glm glm1@gomokka.com', type: 'provider', provider: 'zai', keyFingerprint: 'aaaaaaaaaaaa',
          enabled: true, status: state.glmStatus, inFlight: 0, quota: { providerSes: 0.1, providerWk: 0.2 } },
        ...state.extraRows,
      ] }));
      return;
    }
    if (req.url === '/v1/messages') {
      state.forwarded++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, via: 'team-pool', usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  return { server, state };
}

// Stands in for api.z.ai: records which key each request used.
function zaiStub() {
  const auth = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    auth.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, via: 'zai', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  return { server, auth };
}

// What `cc all` sends (see ~/.zshrc `cc`): profile all + the session provider keys.
function ccAllHeaders(zaiPort, { kimiPort = null } = {}) {
  const h = {
    'content-type': 'application/json',
    'x-api-key': 'tc-test',
    'x-maxpool-profile': 'all',
    'x-maxpool-zai-token': SESSION_ZAI_KEY,
    'x-maxpool-zai-base-url': `http://127.0.0.1:${zaiPort}`,
  };
  if (kimiPort) {
    h['x-maxpool-kimi-token'] = SESSION_KIMI_KEY;
    h['x-maxpool-kimi-base-url'] = `http://127.0.0.1:${kimiPort}`;
  }
  return h;
}

async function linkedPool(teamPort) {
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${teamPort}`, key: POOL_KEY });
  await link.poll();
  assert.equal(link.lastError, null, 'fixture: the team pool link is up');
  return link;
}

const names = am => am.accounts.map(a => a.name);

// PoolLink.poll() silently does nothing while another poll is in flight, and
// setPoolLinks() starts one it does not await. Wait for it, then poll: no await sits
// between the check and the call, so no timer poll can slip in.
async function pollNow(link) {
  while (link._polling) await new Promise(r => setTimeout(r, 5));
  await link.poll();
}

test('cloud-only GLM covers z.ai: the session key makes no row, a restored idle "glm-fallback" is dropped, the request goes to the cloud', async () => {
  const team = teamPoolStub();
  const zai = zaiStub();
  const kimi = zaiStub();
  const teamPort = await listen(team.server);
  const zaiPort = await listen(zai.server);
  const kimiPort = await listen(kimi.server);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  // As restored from state.json on boot: the row the owner saw.
  am.upsertRuntimeAccount({ name: 'glm-fallback', type: 'provider', provider: 'zai', authToken: SESSION_ZAI_KEY,
    upstream: `http://127.0.0.1:${zaiPort}`, authHeader: 'authorization', profiles: ['all'], priority: 10 });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const proxyPort = await listen(proxy);
  try {
    am.setPoolLinks([await linkedPool(teamPort)]);
    assert.ok(am.accounts.some(a => a.remote && a.provider === 'zai'), 'fixture: a cloud GLM row exists');

    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort), body: msgBody });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).via, 'team-pool', 'served by the cloud GLM account');
    assert.equal(team.state.forwarded, 1);
    assert.deepEqual(zai.auth, [], 'the session z.ai key was never used');
    assert.ok(!names(am).includes('glm-fallback'), `no glm-fallback row: ${names(am).join(', ')}`);
    assert.ok(!am.exportRuntimeProviders().some(p => p.provider === 'zai'), 'and none is saved for the next restart');

    // Negative control: the cloud lists no Kimi, so the Kimi session key is still the
    // only Kimi and its row is still made, while z.ai stays covered.
    const res2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort, { kimiPort }), body: msgBody });
    assert.equal(res2.status, 200);
    assert.ok(names(am).includes('kimi-fallback'), 'a kind the cloud does not cover keeps its fallback');
    assert.ok(!names(am).includes('glm-fallback'));
    assert.deepEqual(zai.auth, [], 'the session z.ai key was still never used');
  } finally {
    am.setPoolLinks([]);
    await close(proxy); await close(team.server); await close(zai.server); await close(kimi.server);
  }
});

test('local-only GLM covers z.ai: the request uses the Mac\'s own key and no "glm-fallback" is made', async () => {
  const zai = zaiStub();
  const zaiPort = await listen(zai.server);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  am.loadConfigProviders([{ name: 'glm local', provider: 'zai', token: 'own-zai-key', upstream: `http://127.0.0.1:${zaiPort}` }]);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort), body: msgBody });
    assert.equal(res.status, 200);
    assert.deepEqual(zai.auth, ['Bearer own-zai-key'], 'served by the local account\'s own key');
    assert.ok(!names(am).includes('glm-fallback'), `no glm-fallback row: ${names(am).join(', ')}`);
  } finally {
    await close(proxy); await close(zai.server);
  }
});

test('safety net: local GLM key unresolved and the cloud GLM row in error → the session key serves, then the row goes once the cloud recovers', async () => {
  const team = teamPoolStub();
  team.state.glmStatus = 'error';
  const zai = zaiStub();
  const teamPort = await listen(team.server);
  const zaiPort = await listen(zai.server);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  am.loadConfigProviders([{ name: 'glm local', provider: 'zai', token: null }]);   // secret unresolved
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const proxyPort = await listen(proxy);
  try {
    const link = await linkedPool(teamPort);
    am.setPoolLinks([link]);
    const send = () => fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort), body: msgBody });

    const res = await send();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).via, 'zai');
    assert.deepEqual(zai.auth, [`Bearer ${SESSION_ZAI_KEY}`], 'the session key stood in');
    assert.ok(names(am).includes('glm-fallback'));
    assert.equal(team.state.forwarded, 0);

    // The cloud account recovers: the next request drops the idle fallback and goes to it.
    team.state.glmStatus = 'active';
    await pollNow(link);
    assert.equal(link.status.accounts[0].status, 'active', 'fixture: the poll saw the recovery');
    am.applyPoolLinks();
    const res2 = await send();
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).via, 'team-pool');
    assert.ok(!names(am).includes('glm-fallback'), `fallback dropped after recovery: ${names(am).join(', ')}`);
    assert.equal(zai.auth.length, 1, 'no further use of the session key');
  } finally {
    am.setPoolLinks([]);
    await close(proxy); await close(team.server); await close(zai.server);
  }
});

test('safety net: the team pool unreachable and no local GLM → the session key serves', async () => {
  const team = teamPoolStub();
  const zai = zaiStub();
  const teamPort = await listen(team.server);
  const zaiPort = await listen(zai.server);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const proxyPort = await listen(proxy);
  try {
    const link = await linkedPool(teamPort);
    am.setPoolLinks([link]);
    assert.ok(am.accounts.some(a => a.remote && a.provider === 'zai' && a.enabled !== false), 'fixture: cloud GLM row live');
    await close(team.server);                               // the tunnel goes away
    for (let i = 0; i < FAILS_BEFORE_DOWN; i++) await pollNow(link);
    assert.ok(link.lastError, 'fixture: link is down');
    am.applyPoolLinks();

    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort), body: msgBody });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).via, 'zai');
    assert.deepEqual(zai.auth, [`Bearer ${SESSION_ZAI_KEY}`], 'GLM stays reachable while the cloud is down');
    assert.ok(names(am).includes('glm-fallback'));
  } finally {
    am.setPoolLinks([]);
    await close(proxy); await close(zai.server);
  }
});

test('safety net: the tunnel just died (cloud rows on the link-fault bench, link not yet declared down) → the session key serves', async () => {
  // Between the first transport fault and the link being declared down (2 missed polls
  // or 3 missed probes) the cloud rows sit on a 30 s link-fault bench and cannot route.
  const team = teamPoolStub();
  const zai = zaiStub();
  const teamPort = await listen(team.server);
  const zaiPort = await listen(zai.server);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const proxyPort = await listen(proxy);
  try {
    const link = await linkedPool(teamPort);
    am.setPoolLinks([link]);
    const cloudGlm = am.accounts.find(a => a.remote && a.provider === 'zai');
    am.markLinkMirrorsCooldown(cloudGlm, 30_000, { includeProviders: true });   // what a dead-tunnel probe does
    assert.equal(link.lastError, null, 'fixture: the link is not declared down yet');

    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort), body: msgBody });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).via, 'zai');
    assert.deepEqual(zai.auth, [`Bearer ${SESSION_ZAI_KEY}`], 'GLM stays reachable during the link-fault bench');
    assert.equal(team.state.forwarded, 0);
  } finally {
    am.setPoolLinks([]);
    await close(proxy); await close(team.server); await close(zai.server);
  }
});

test('a Kimi account the team pool lists as switched off covers Kimi: no second Kimi row; with the pool unreachable the session key still serves', async () => {
  const team = teamPoolStub();
  // The live shape: the team pool's Kimi row is switched off and in error, with no key fingerprint.
  team.state.extraRows.push({ name: 'kimi kimi1@gomokka.com', type: 'provider', provider: 'kimi', enabled: false, status: 'error', inFlight: 0, quota: {} });
  const zai = zaiStub();
  const kimi = zaiStub();
  const teamPort = await listen(team.server);
  const zaiPort = await listen(zai.server);
  const kimiPort = await listen(kimi.server);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  // As restored from state.json on boot: the duplicate Kimi row.
  am.upsertRuntimeAccount({ name: 'kimi-fallback', type: 'provider', provider: 'kimi', authToken: SESSION_KIMI_KEY,
    upstream: `http://127.0.0.1:${kimiPort}`, authHeader: 'authorization', profiles: ['all'], priority: 20 });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const proxyPort = await listen(proxy);
  try {
    const link = await linkedPool(teamPort);
    am.setPoolLinks([link]);
    const send = () => fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, { method: 'POST', headers: ccAllHeaders(zaiPort, { kimiPort }), body: msgBody });

    const res = await send();
    assert.equal(res.status, 200);
    assert.ok(!names(am).includes('kimi-fallback'), `no second Kimi row: ${names(am).join(', ')}`);
    assert.ok(!am.exportRuntimeProviders().some(p => p.provider === 'kimi'), 'and none is saved for the next restart');
    assert.deepEqual(kimi.auth, [], 'the session Kimi key was never used');

    // Control: with the team pool unreachable the switched-off row says nothing, so the
    // session key is the safety net again.
    await close(team.server);
    for (let i = 0; i < FAILS_BEFORE_DOWN; i++) await pollNow(link);
    assert.ok(link.lastError, 'fixture: link is down');
    am.applyPoolLinks();
    const res2 = await send();
    assert.equal(res2.status, 200);
    assert.ok(names(am).includes('kimi-fallback'), 'Kimi session route is back while the pool is unreachable');
  } finally {
    am.setPoolLinks([]);
    await close(proxy); await close(zai.server); await close(kimi.server);
  }
});
