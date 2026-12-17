import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { PoolLink, HOP_HEADER } from '../src/pool-link.js';
import { PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER } from '../src/per-person-routing.js';
import { listen, close, captureLog } from './link-fixture.js';

// A chat that Claude Code serves through Codex is pinned to the cloud account that
// served its previous turn. When Codex ends that turn with an error before any
// content, the cloud must move the turn to another account and the Mac must not
// surface the first account's error while a route remains.
beforeEach(() => { __serverTest.linkPerPersonCapable.clear(); });

const CLAUDE_SSE = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_claude","usage":{"input_tokens":5,"output_tokens":1}}}\n\n'
  + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"claude answered"}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const CODEX_DONE = [
  'event: response.created', 'data: {"type":"response.created","response":{"id":"resp_1"}}', '',
  'event: response.output_item.added', 'data: {"type":"response.output_item.added","item":{"type":"message"}}', '',
  'event: response.output_text.delta', 'data: {"type":"response.output_text.delta","delta":"codex answered"}', '',
  'event: response.completed', 'data: {"type":"response.completed","response":{"id":"resp_1"}}', '',
].join('\n');
const CODEX_ERROR = 'event: error\ndata: {"type":"error","error":{"type":"server_error","code":"server_error","message":"The server had an error"}}\n\n';
const FAILED = 'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_2","error":{"code":"server_error","message":"The server had an error"}}}\n\n';

const oauth = (name, n) => ({ name, type: 'oauth', accountUuid: `U-${name}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5,
  upstream: 'http://127.0.0.1:1' });
const codex = name => ({ name, type: 'oauth', provider: 'codex', codexAuth: 'native', accountUuid: `user-${name}`,
  organizationUuid: `workspace-${name}`, codexAccountId: `workspace-${name}`, accessToken: `grant-${name}`,
  codexModels: [{ slug: 'gpt-6.3-astra', efforts: ['high'] }] });

async function cloud({ codexPlan, claudePlan }) {
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const codexCall = req.url.endsWith('/responses');
    const tok = String(req.headers.authorization || '').replace('Bearer ', '');
    if (codexCall) return codexPlan(tok, res);
    return claudePlan(tok, res);
  });
  const upstreamPort = await listen(upstream);
  const accounts = [oauth('claude-a', 1), codex('codex-a'), codex('codex-b')];
  const am = new AccountManager(accounts.map(a => ({ ...a, upstream: `http://127.0.0.1:${upstreamPort}` })), 0.9,
    { routingMode: 'prefer-claude', crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { clients: [{ name: 'max', key: 'mp-max' }], upstream: `http://127.0.0.1:${upstreamPort}`, queue: { enabled: false } },
    routing: { perPerson: { enabled: true } },
  }, {
    async fetchNativeCodex(url, init) {
      const target = new URL(String(url));
      const response = await fetch(`http://127.0.0.1:${upstreamPort}/responses${target.search}`, init);
      return new Response(response.body, { status: response.status, headers: response.headers });
    },
  });
  const port = await listen(proxy);
  return { am, port, upstreamPort, cleanup: async () => { await close(proxy); await close(upstream); } };
}

async function mac(cloudPort, { queue = { enabled: true, pollMs: 50, heartbeatMs: 200, capacityMaxWaitMs: 4000 } } = {}) {
  const am = new AccountManager([], 0.9, { routingMode: 'prefer-claude', crossProviderFallbackPolicy: 'when-exhausted' });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key: 'mp-max' });
  await link.poll();
  am.setPoolLinks([link]);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue, routing: { perPerson: { enabled: true } } });
  const port = await listen(proxy);
  return { am, link, port, cleanup: async () => { am.setPoolLinks([]); await close(proxy); } };
}

const turnBody = (session, text) => JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 64,
  metadata: { user_id: JSON.stringify({ session_id: session }) },
  system: 'You are Claude Code, Anthropic\'s official CLI for Claude.', messages: [{ role: 'user', content: text }] });

async function post(port, session, text) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/messages?beta=true`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': session, 'x-claude-code-session-id': session,
      'anthropic-beta': 'claude-code-20250219' }, body: turnBody(session, text) });
  return { status: r.status, text: await r.text() };
}

const sse = (res, text) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(text); };

async function servedOnCodex(c, m, session) {
  // Warm the conversation on a Codex account: Claude is busy for this turn.
  let claudeBusy = true;
  c.claudeBusy = () => claudeBusy;
  const first = await post(m.port, session, 'first');
  assert.ok(first.text.includes('codex answered'), `first turn served by Codex:\n${first.text.slice(0, 400)}`);
  claudeBusy = false;
}

for (const [label, reply] of [['error event', () => CODEX_ERROR], ['response.failed', () => FAILED], ['empty stream', () => '']]) {
  test(`Mac→cloud: a Codex ${label} before content moves the pinned turn instead of surfacing 502`, async () => {
    let claudePlan = () => {};
    const c = await cloud({
      claudePlan: (tok, res) => (claudePlan(tok, res)),
      codexPlan: async (tok, res) => {
        if (tok === 'grant-codex-b') return sse(res, CODEX_DONE);
        return sse(res, reply());
      },
    });
    claudePlan = (_tok, res) => (c.claudeBusy ? res.writeHead(529, { 'retry-after': '1' }) && res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } })) : sse(res, CLAUDE_SSE));
    const m = await mac(c.port);
    try {
      const session = `sess-${label.replace(/\W/g, '')}`;
      await servedOnCodex(c, m, session);
      const lines = [];
      let out;
      await captureLog(async () => { out = await post(m.port, session, 'second'); });
      assert.ok(/(claude|codex) answered/.test(out.text), `second turn answered:\n${out.text.slice(0, 500)}\n${lines.filter(l => /attempt failed|queueing|No route|held stream/.test(l)).join('\n')}`);
      assert.equal(lines.filter(l => /\(remote-502\)/.test(l)).length, 0, lines.filter(l => /attempt failed/.test(l)).join('\n'));
    } finally { await m.cleanup(); await c.cleanup(); }
  });
}
