// A request body too large to replay across accounts (over retry.maxRetryBufferBytes)
// can still be HELD while it waits for capacity: the queue takes bodies up to its own
// larger limit, and holding needs no replay. The no-route path already queued such a
// request. But when the upstream refused the one attempt (a 429, a retriable status such
// as 503, or a linked pool's refusal), the failover branches handed the queue the RETRY limit
// instead, so the request was answered at once with "No account can take this request"
// although a route was about to free.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = s => { s.closeAllConnections?.(); return new Promise(r => s.close(r)); };
const oauth = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });

const BODY = JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'x'.repeat(600) }] });

const rateLimited = res => {
  const now = Math.floor(Date.now() / 1000);
  res.writeHead(429, {
    'content-type': 'application/json',
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-5h-utilization': '1.0',
    'anthropic-ratelimit-unified-5h-reset': String(now + 3 * 3600),
    'anthropic-ratelimit-unified-7d-utilization': '0.3',
    'anthropic-ratelimit-unified-7d-reset': String(now + 4 * 86400),
  });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'rejected' } }));
};

// `answer(res, am)` refuses the first send and frees the account shortly after.
async function run(answer) {
  const seen = [];
  let am;
  const upstream = http.createServer((req, res) => {
    req.resume();
    seen.push(Date.now());
    if (seen.length === 1) { answer(res, am); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  am = new AccountManager([oauth('a1')], 0.9);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    retry: { maxRetryBufferBytes: 10 },               // the body is too large to replay
    queue: { enabled: true, pollMs: 25, nonStreamMaxWaitMs: 4000, maxQueuedBodyBytes: 1 << 20 },
  });
  const port = await listen(proxy);
  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' }, body: BODY,
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    return { status: res.status, text, seen, elapsed: Date.now() - startedAt };
  } finally { await close(proxy); await close(upstream); }
}
const freeAfter = (am, ms, edit) => setTimeout(() => edit(am.accounts[0]), ms);

test('a body too large to replay is still held after a 429, and is served when the account frees', async () => {
  const r = await run((res, am) => { rateLimited(res); freeAfter(am, 150, a => { a.status = 'active'; a.rateLimitedUntil = Date.now() - 1; }); });
  assert.equal(r.status, 200, `held, not answered at once: ${r.text.slice(0, 160)}`);
  assert.equal(r.seen.length, 2, `sent again after the hold (sends: ${r.seen.length})`);
  assert.ok(r.elapsed >= 100, `it waited for the account (${r.elapsed}ms)`);
});

test('a body too large to replay is still held after a retriable upstream status (503)', async () => {
  // The retriable-status branch benches through cooldownUntil, so freeing the account means clearing exactly that.
  const r = await run((res, am) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'unavailable' } }));
    freeAfter(am, 150, a => { assert.ok(a.cooldownUntil, 'fixture: the 503 benched the account through cooldownUntil'); a.cooldownUntil = null; });
  });
  assert.equal(r.status, 200, `held, not answered at once: ${r.text.slice(0, 160)}`);
  assert.equal(r.seen.length, 2, `sent again after the hold (sends: ${r.seen.length})`);
  assert.ok(r.elapsed >= 100, `it waited for the account (${r.elapsed}ms)`);
});
