// A chat that used GLM's web search goes back to Claude on its next turn: before an account
// is chosen, the proxy converts GLM's search call and result to text and clears the verdict
// that would bar Claude. These tests send such a transcript through the real proxy to a
// Claude-only pool, so a 200 from the Claude stub is the proof that Claude served it.
//
// This is why the question asked when Claude chats are allowed onto GLM or Kimi does not say
// "If GLM runs a web search, that session stays on GLM until you start a new one."
//
// One case is left as it is: a search block whose id is also a client tool call's id is not
// converted (converting it would orphan that tool call). It is sent to Claude unchanged, and
// only a real refusal by Claude moves the chat to GLM, through the recovery branch kept on
// purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { TUI } from '../src/tui.js';
import { press, screen } from './helpers/routing-screen.js';

const listen = (server) => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise(resolve => server.close(resolve));

const SEARCH_CALL = { type: 'server_tool_use', id: 'call_9f3c2a1b', name: 'web_search', input: { query: 'weather berlin' } };
const SEARCH_RESULT = { type: 'web_search_tool_result', tool_use_id: 'call_9f3c2a1b',
  content: [{ type: 'web_search_result', title: 'Berlin weather', url: 'https://weather.example', encrypted_content: 'FAKE' }] };

const searched = [
  { role: 'user', content: [{ type: 'text', text: 'what is the weather in berlin?' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Searching.' }, SEARCH_CALL, SEARCH_RESULT, { type: 'text', text: 'Sunny.' }] },
  { role: 'user', content: [{ type: 'text', text: 'and tomorrow?' }] },
];

async function claudeOnlyPool(t) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      seen.push(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_01Search', type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1',
    expiresAt: Date.now() + 3600_000 }], 0.90, { routingMode: 'sticky' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    retry: { maxRetryBufferBytes: 1024 * 1024 },
    queue: { enabled: false },
  });
  const port = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  const post = (messages, session) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': session },
    body: JSON.stringify({ model: 'claude-opus-4-5', max_tokens: 16, messages }),
    signal: AbortSignal.timeout(15_000),
  });
  return { am, seen, post };
}

test('a chat that used GLM web search is served by Claude on its next turn, and the turn after', async (t) => {
  const quiet = console.log; console.log = () => {};
  t.after(() => { console.log = quiet; });
  const { seen, post } = await claudeOnlyPool(t);
  const r1 = await post(searched, 'search-sess');
  assert.equal(r1.status, 200, 'Claude served the turn after the search');
  assert.equal(seen.length, 1, 'one upstream call, no rejected attempt first');
  assert.doesNotMatch(seen[0], /server_tool_use|web_search_tool_result|encrypted_content/, 'the search reached Claude as text');
  assert.match(seen[0], /weather berlin/, 'what was searched for is kept');
  assert.match(seen[0], /Berlin weather/, 'what the search found is kept');

  const r2 = await post([...searched, { role: 'assistant', content: [{ type: 'text', text: 'Rain.' }] },
    { role: 'user', content: [{ type: 'text', text: 'thanks' }] }], 'search-sess');
  assert.equal(r2.status, 200, 'the session is not kept on GLM: the next turn is served by Claude too');
  assert.equal(seen.length, 2);
});

test('a search block whose id is also a client tool call is sent to Claude unconverted, as before', async (t) => {
  // Converting it would orphan the client tool call, so the block is left as it is and the
  // request is not predicted incompatible: it reaches Claude as is. If Claude refuses it,
  // the existing recovery after a real refusal moves the chat to GLM (design 3.5 keeps that
  // branch). This pins today's behaviour; it does not change it.
  const quiet = console.log; console.log = () => {};
  t.after(() => { console.log = quiet; });
  const { seen, post } = await claudeOnlyPool(t);
  const collided = [
    { role: 'user', content: [{ type: 'text', text: 'look it up' }] },
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'call_0', name: 'Read', input: { file_path: '/tmp/x' } },
      { type: 'server_tool_use', id: 'call_0', name: 'web_search', input: { query: 'q' } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_0', content: 'file text' }] },
  ];
  const r = await post(collided, 'collide-sess');
  await r.text();
  assert.equal(seen.length, 1, 'Claude is tried');
  assert.match(seen[0], /server_tool_use/, 'the block is not converted: converting it would orphan the client tool call');
});

test('the question asked when Claude chats are allowed onto GLM or Kimi does not say a web search keeps the session there', () => {
  assert.doesNotMatch(readFileSync(new URL('../src/tui.js', import.meta.url), 'utf8'), /runs a web search, that session stays on/);
  for (const [label, moves] of [['GLM', []], ['Kimi', ['right']]]) {
    const am = new AccountManager([{ name: 'a1', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }],
      0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
    const tui = new TUI({ accountManager: am, config: { proxy: { port: 3456 } }, saveConfig: async () => {} });
    press(tui, 'm', ...moves, 'enter', 'down', 'enter');
    const asked = screen(tui);
    assert.match(asked, new RegExp(`Set Claude → ${label} to When out\\?`));
    assert.match(asked, /A chat moves only when no account of its own provider can take it/);
    assert.doesNotMatch(asked, /web search|stays on/);
  }
});
