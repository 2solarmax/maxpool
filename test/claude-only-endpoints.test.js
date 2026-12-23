// Claude Code's connector list and other account calls exist only on Anthropic's API. The pool
// spread them like chat traffic, so a GLM account answered 404 (owner 2026-12-23).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProxyServer } from '../src/server.js';
import { pool, glm, claude, ri, zaiReq, turn, busy, byName } from './affinity-fixture.js';

const LIST = '/v1/mcp_servers?limit=1000';
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise(r => s.close(r));
const list = (over = {}) => ({ method: 'GET', path: LIST, caller: 'p', sessionKey: 's-p', weight: 1, bodyBytes: 0, profile: 'all', ...over });
const place = (m, r) => { m.preferClaudeEndpoint(r); return turn(m, r).name; };
const out = (m, n) => { byName(m, n).enabled = false; };

test('through the server: the connector list reaches Claude even when GLM is the idler account', async () => {
  const seen = [];
  const make = (name, status) => http.createServer((req, res) => {
    seen.push(name); res.writeHead(status, { 'content-type': 'application/json' }); res.end('{}');
  });
  const servers = [make('claude', 200), make('glm', 404)];
  const [cp, gp] = [await listen(servers[0]), await listen(servers[1])];
  const { m } = pool([{ ...claude('a1'), upstream: `http://127.0.0.1:${cp}` }, { ...glm('g1'), upstream: `http://127.0.0.1:${gp}` }]);
  busy(m, 'a1', 2);
  const proxy = createProxyServer(m, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${cp}` });
  const port = await listen(proxy);
  try {
    for (const path of [LIST, '/v1/code/triggers']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(20_000), headers: { 'x-api-key': 'tc-test', 'x-maxpool-profile': 'all' } });
      assert.equal(res.status, 200, path);
    }
    assert.deepEqual(seen, ['claude', 'claude']);
  } finally { for (const s of [proxy, ...servers]) await close(s); }
});

test('a GLM chat keeps its account when its terminal asks for the connector list', () => {
  const { m } = pool([glm('g1'), claude('a1')], { mode: 'sticky' });
  assert.equal(turn(m, zaiReq('p', 'x')).name, 'g1');
  assert.equal(place(m, list()), 'a1');
  assert.equal(m._sessionBinding('s-p').currentName, 'g1');
});

test('a GLM chat waiting on Claude keeps its GLM home', () => {
  const { m } = pool([glm('g1'), claude('a1')], { mode: 'sticky' });
  const binding = { homeName: 'g1', homePriority: 0, currentName: 'a1' };
  m.sessionBindings.set('s-p', { ...binding });
  assert.equal(place(m, list()), 'a1');
  assert.deepEqual(m._sessionBinding('s-p'), binding);
});

test('a terminal with no chat yet is not bound by it; a Claude chat asks its own account', () => {
  const { m } = pool([claude('a1'), claude('a2')], { mode: 'sticky' });
  place(m, list({ sessionKey: 's-new' }));
  assert.equal(m._sessionBinding('s-new') ?? null, null);
  const own = turn(m, ri('p', 'x')).name;
  busy(m, own, 2);
  assert.equal(place(m, list()), own);
});

test('it gives nobody a Claude account of their own; a chat there still does', () => {
  const { m } = pool([claude('a1')]);
  assert.equal(place(m, list()), 'a1');
  assert.equal(m.perPerson.assignments.has('a1'), false);
  // The same call relayed by a linked pool arrives with its account already chosen.
  assert.equal(place(m, list({ pinAccount: 'a1', pinHop: '1', pinEligible: new Set(['a1']) })), 'a1');
  assert.equal(m.perPerson.assignments.has('a1'), false);
  turn(m, ri('p', 'x'));
  assert.equal(m.perPerson.assignments.get('a1')?.person, 'p');
});

test('with no Claude account available it routes as before', () => {
  const { m } = pool([glm('g1'), claude('a1')]);
  out(m, 'a1');
  const r = list();
  assert.equal(place(m, r), 'g1');
  assert.equal(r.onlyProvider, undefined);
  assert.equal(r.sessionKey, 's-p');
});

test('control: chats, model lists, pins, a named provider and a GLM terminal are untouched', () => {
  const { m } = pool([glm('g1'), claude('a1')]);
  for (const over of [{ path: '/v1/messages?beta=true' }, { path: '/v1/messages/count_tokens' }, { path: '/v1/models' },
    { path: '/favicon.ico' }, { pinAccount: 'a1' }, { onlyProvider: 'zai' }, { profile: 'zai' }]) {
    const r = list(over);
    const before = { ...r };
    m.preferClaudeEndpoint(r);
    assert.deepEqual(r, before, JSON.stringify(over));
  }
});

test('a failing Claude account ends the call soon instead of holding it', async () => {
  const upstream = http.createServer((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); });
  const up = await listen(upstream);
  const { m } = pool([{ ...claude('a1'), upstream: `http://127.0.0.1:${up}` }]);
  const proxy = createProxyServer(m, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${up}`, queue: { countTokensMaxWaitMs: 1000 } });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${LIST}`, {
      signal: AbortSignal.timeout(15_000), headers: { 'x-api-key': 'tc-test', 'x-maxpool-profile': 'all' } });
    assert.ok(res.status >= 429, `status ${res.status}`);
  } finally { proxy.closeAllConnections(); await close(proxy); await close(upstream); }
});

test('a connection that drops once is tried again', async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    if (++hits === 1) { req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  const up = await listen(upstream);
  const { m } = pool([{ ...claude('a1'), upstream: `http://127.0.0.1:${up}` }]);
  const proxy = createProxyServer(m, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${up}` });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${LIST}`, {
      signal: AbortSignal.timeout(20_000), headers: { 'x-api-key': 'tc-test', 'x-maxpool-profile': 'all' } });
    assert.equal(res.status, 200);
    assert.equal(hits, 2);
  } finally { for (const s of [proxy, upstream]) { s.closeAllConnections(); await close(s); } }
});
