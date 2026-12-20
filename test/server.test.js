import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';

const { unavailableMessage, computeQueueWindowMs, isRetriableUpstreamStatus, ensureQueueHeartbeat, clearQueueHeartbeat, classifyRateLimit } = __serverTest;

const oauthAcct = { type: 'oauth', name: 'a1', provider: null };

test('classifyRateLimit tags modelScope on a per-model weekly cap (long reset, unified healthy)', () => {
  // Fable weekly maxed while unified 7d is 56% — the exact Curvo/2solarmax shape.
  const headers = { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-utilization': '0.56', 'anthropic-ratelimit-unified-5h-utilization': '0.11' };
  const r = classifyRateLimit(oauthAcct, headers, '{"error":{"message":"usage limit reached"}}', { model: 'claude-fable-5', retryAfter: 2 * 24 * 3600 });
  assert.equal(r.scope, 'account');
  assert.equal(r.modelScope, 'fable');
});

test('classifyRateLimit does NOT model-scope a genuine UNIFIED weekly cap', () => {
  // 1 = genuinely unified-exhausted at the 100% floor (use-it-or-lose-it); at
  // this the rejection is account-wide, not a per-model cap on a still-healthy account.
  const headers = { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-utilization': '1' };
  const r = classifyRateLimit(oauthAcct, headers, '{"error":{"message":"weekly limit reached"}}', { model: 'claude-fable-5', retryAfter: 2 * 24 * 3600 });
  assert.equal(r.scope, 'account');
  assert.equal(r.modelScope, null, 'unified is exhausted → whole-account bench, not model-scoped');
});

test('classifyRateLimit does NOT model-scope a SHORT throttle (not a weekly cap)', () => {
  const headers = { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-utilization': '0.56' };
  const r = classifyRateLimit(oauthAcct, headers, '{"error":{"message":"usage limit reached"}}', { model: 'claude-fable-5', retryAfter: 120 });
  assert.equal(r.modelScope, null, 'a 2-minute reset is a transient throttle, not a weekly model cap');
});

test('classifyRateLimit does NOT model-scope when the request has no model family', () => {
  const headers = { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-utilization': '0.56' };
  const r = classifyRateLimit(oauthAcct, headers, '{"error":{"message":"usage limit reached"}}', { model: 'gpt-4o', retryAfter: 2 * 24 * 3600 });
  assert.equal(r.modelScope, null);
});

test('classifyRateLimit does NOT model-scope a rejection with NO utilization headers (account-wide, safe)', () => {
  // Missing headers must NOT be read as "unified has headroom" — a genuine
  // account-wide cap with stripped headers has to bench the whole account.
  const headers = { 'anthropic-ratelimit-unified-status': 'rejected' };
  const r = classifyRateLimit(oauthAcct, headers, '{"error":{"message":"usage limit reached"}}', { model: 'claude-fable-5', retryAfter: 2 * 24 * 3600 });
  assert.equal(r.scope, 'account');
  assert.equal(r.modelScope, null);
});

test('hold window: a STREAMING capacity/throttle request holds for maxWaitMs, not the short 15m cap', () => {
  const cfg = { maxWaitMs: 24 * 3600_000, capacityMaxWaitMs: 15 * 60_000, nonStreamMaxWaitMs: 5 * 60_000, streamHoldMaxMs: 7 * 24 * 3600_000 };
  // THE FIX: a streaming "temporarily limiting requests" throttle (cause='capacity')
  // must be held on the heartbeat up to maxWaitMs, so a session-cap (~3h) or a
  // sustained throttle recovers instead of failing after 15m.
  // REVISED 2026-10-09 (the CLI stream-ceiling cap): every streaming hold is also
  // bounded by the 25-min CLI_STREAM_CEILING_MS — a 24h hold can never be observed
  // by the client that opened it (measured: capacity holds dying at 1820-1848s).
  assert.equal(
    computeQueueWindowMs({ cause: 'capacity', stream: true, retryPlanCause: 'session_limit', ...cfg }),
    25 * 60_000,
    'streaming capacity holds up to the CLI stream ceiling (25m), not 24h and not 15m',
  );
  // Ordinary per-account quota 429: also bounded by the 25m CLI stream ceiling
  // (was 7d — a hold the client that opened it can never observe).
  assert.equal(
    computeQueueWindowMs({ cause: 'quota', stream: true, retryPlanCause: 'session_limit', ...cfg }),
    25 * 60_000,
  );
  // Non-streaming has no heartbeat → still short-capped under capacity.
  assert.equal(
    computeQueueWindowMs({ cause: 'capacity', stream: false, retryPlanCause: 'session_limit', ...cfg }),
    Math.min(cfg.nonStreamMaxWaitMs, cfg.capacityMaxWaitMs),
  );
  assert.equal(
    computeQueueWindowMs({ cause: 'quota', stream: false, retryPlanCause: 'session_limit', ...cfg }),
    cfg.nonStreamMaxWaitMs,
  );
  // A pure concurrency-cap block stays short even for streaming (local transient).
  assert.equal(
    computeQueueWindowMs({ cause: 'capacity', stream: true, retryPlanCause: 'concurrency_cap', ...cfg }),
    cfg.capacityMaxWaitMs,
    'concurrency-cap is clamped short even for a streaming request',
  );
  // count_tokens: capped to the tiny countTokensMaxWaitMs regardless of the (non-stream,
  // 5-min) quota window — so it fast-fails with a 429 instead of hanging past the client
  // idle window. This is the "Stream idle timeout" fix.
  assert.equal(
    computeQueueWindowMs({ cause: 'quota', stream: false, retryPlanCause: 'session_limit', isCountTokens: true, countTokensMaxWaitMs: 8000, ...cfg }),
    8000,
    'count_tokens queue wait is capped low, not the 5-min non-stream window',
  );
});

test('hold window: streamClientToleranceMs clamps EVERY streaming cause (the Stream-idle fix)', () => {
  const tol = 3 * 3600_000; // 3h — the client-tolerance ceiling
  const cfg = { maxWaitMs: 24 * 3600_000, capacityMaxWaitMs: 15 * 60_000, nonStreamMaxWaitMs: 5 * 60_000, streamHoldMaxMs: 7 * 24 * 3600_000, streamClientToleranceMs: tol };
  // capacity AND quota/throttle clamp to min(tolerance, CLI stream ceiling = 25m).
  // A tolerance above the ceiling still yields the ceiling: no client survives past it.
  assert.equal(computeQueueWindowMs({ cause: 'capacity', stream: true, retryPlanCause: 'session_limit', ...cfg }), 25 * 60_000);
  assert.equal(computeQueueWindowMs({ cause: 'quota', stream: true, retryPlanCause: 'session_limit', ...cfg }), 25 * 60_000);
  // concurrency-cap (15m) is already below the tolerance → stays 15m.
  assert.equal(computeQueueWindowMs({ cause: 'capacity', stream: true, retryPlanCause: 'concurrency_cap', ...cfg }), cfg.capacityMaxWaitMs);
  // NON-streaming is untouched by the streaming tolerance.
  assert.equal(computeQueueWindowMs({ cause: 'quota', stream: false, retryPlanCause: 'session_limit', ...cfg }), cfg.nonStreamMaxWaitMs);
  // A tolerance ABOVE a cause's natural window never inflates it (min, not max) —
  // and the CLI stream ceiling bounds the result regardless.
  assert.equal(computeQueueWindowMs({ cause: 'capacity', stream: true, retryPlanCause: 'session_limit', ...cfg, streamClientToleranceMs: 48 * 3600_000 }), 25 * 60_000);
});

test('bug (ghost-leak): heartbeat reap releases the queue slot+bytes when the held client write throws EPIPE', async () => {
  // Binding test for reapDead: the heartbeat is the liveness probe. When the
  // held client's socket is gone, res.write throws and the reap MUST release the
  // queue slot + bytes via removeQueuedRequest — else a dead ticket squats the
  // queue for up to streamHoldMaxMs (7d), exhausting backpressure → "queue full".
  // (The independent res.once('close') path does NOT cover the write-throw/tick-
  // before-close window — only reapDead does, so this neuters green without it.)
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  const requestInfo = { stream: true, sessionKey: 'S' };
  // A real ticket occupying the queue (slot + bytes).
  am.registerQueuedRequest(requestInfo, { sessionKey: 'S', bytes: 4242, res: { destroyed: false, writableEnded: false } });
  assert.equal(am.queueState.waiting.length, 1, 'ticket queued');
  assert.equal(am.queueState.bytes, 4242, 'bytes accounted');

  // A live-looking res whose write throws (EPIPE) on the heartbeat tick — the
  // client vanished without the socket flipping destroyed/writableEnded first.
  let headersSent = false;
  const res = {
    get headersSent() { return headersSent; },
    writeHead() { headersSent = true; },
    flushHeaders() {},
    destroyed: false,
    writableEnded: false,
    write(chunk) {
      if (chunk.includes('event: ping') && headersSent && this._ticked) {
        const e = new Error('write EPIPE'); e.code = 'EPIPE'; throw e;
      }
      this._ticked = true;
    },
  };

  ensureQueueHeartbeat(res, requestInfo, { heartbeatMs: 1000 }, am);
  // Heartbeat floors to 1000ms; wait for one tick (which throws) → reap.
  await new Promise(r => setTimeout(r, 1300));

  assert.equal(am.queueState.waiting.length, 0, 'reap released the queue slot');
  assert.equal(am.queueState.bytes, 0, 'reap released the queued bytes');
  assert.equal(requestInfo.queueHeartbeatActive, false, 'heartbeat timer cleared by reap');
  clearQueueHeartbeat(requestInfo);
});

test('unavailableMessage tells the truth when no account will recover soon', () => {
  // cc all: the pool HAS GLM/Kimi providers → name them (thinking is NOT barred from them).
  const withProviders = {
    accounts: [{}, {}, { type: 'provider', provider: 'zai' }, { type: 'provider', provider: 'kimi' }],
    _requiresAnthropicThinkingIntegrity: () => false,
  };

  // Recoverable soon -> a retry hint is honest.
  assert.match(unavailableMessage(withProviders, {}, 60, true), /Retry in ~1m/);

  // Not recoverable soon -> no fake retry; counts only the Claude accounts + names providers.
  const exhausted = unavailableMessage(withProviders, {}, 60, false);
  assert.match(exhausted, /at their limit/);
  assert.match(exhausted, /2 Claude accounts/, 'counts only the 2 Claude accounts, not the providers');
  assert.match(exhausted, /GLM\/Kimi/, 'names the providers when present');
  assert.doesNotMatch(exhausted, /Retry in 60s/);
  assert.doesNotMatch(exhausted, /accounts exhausted\. Retry/);

  // cc ma (Claude-only): NO providers in the pool → must NOT invent them.
  const claudeOnly = { accounts: [{}, {}], _requiresAnthropicThinkingIntegrity: () => false };
  const exhaustedMa = unavailableMessage(claudeOnly, {}, 60, false);
  assert.match(exhaustedMa, /2 Claude accounts are at their limit/);
  assert.doesNotMatch(exhaustedMa, /GLM\/Kimi/, 'no providers in the pool → do not name them');
});

test('unavailableMessage no longer falsely claims GLM/Kimi is barred for a signed-thinking session', () => {
  const am = { accounts: [{}, {}], _requiresAnthropicThinkingIntegrity: () => true };
  const thinkingSoon = unavailableMessage(am, { requiresAnthropicThinkingIntegrity: true }, 45, true);
  assert.doesNotMatch(thinkingSoon, /fallback is disabled|fallback is unavailable/i, 'thinking sessions DO fall back to providers');
  assert.match(thinkingSoon, /Retry in ~45s/);
});

test('500 is treated as a retriable upstream status', () => {
  assert.equal(isRetriableUpstreamStatus(500), true);
  assert.equal(isRetriableUpstreamStatus(529), true);
  assert.equal(isRetriableUpstreamStatus(400), false);
  assert.equal(isRetriableUpstreamStatus(200), false);
});

function listen(server, host = '127.0.0.1') {
  return new Promise(resolve => server.listen(0, host, () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function accounts() {
  return [
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
    { name: 'a2', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 },
  ];
}

test('429 on one account fails over to another before sending response bytes', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer t1') {
      res.writeHead(429, { 'retry-after': '60', 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    retry: { maxRetryBufferBytes: 1024 * 1024 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
    assert.equal(am.accounts[0].status, 'throttled');
    assert.equal(am.accounts[0].inFlight, 0);
    assert.equal(am.accounts[1].inFlight, 0);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('temporary server 429 fails over before opening shared breaker', async () => {
  const seen = [];
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    attempts++;
    if (attempts === 1) {
      res.writeHead(429, {
        'retry-after': '1',
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-status': 'allowed',
      });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Server is temporarily limiting requests (not your usage limit)',
        },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 2);
    assert.ok(am.accounts[0].provisionalUpstreamUntil > Date.now());
    assert.deepEqual(am.accounts.map(a => a.status), ['active', 'active']);
    assert.deepEqual(am.accounts.map(a => a.failedRequests), [0, 0]);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('Anthropic 529 fails over to another Claude account before opening shared breaker', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer t1') {
      res.writeHead(529, { 'retry-after': '10', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /message_delta/);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
    assert.ok(am.accounts[0].provisionalUpstreamUntil > Date.now());
    assert.equal(am.accounts[0].lastError, 'upstream_throttled');
    assert.equal(am.accounts[1].provisionalUpstreamUntil, null);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('Anthropic 500 fails over to another Claude account instead of passing through', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer t1') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /message_delta/);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
    assert.ok(am.accounts[0].cooldownUntil > Date.now());
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('matching Anthropic 529s from two Claude accounts promote to shared breaker', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(529, { 'retry-after': '10', 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded incident 12345' },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 529);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
    assert.equal(am.getStatus().upstreamThrottle.active, true);
    assert.deepEqual(am.accounts.map(a => a.cooldownUntil), [null, null]);
    assert.deepEqual(am.accounts.map(a => a.lastError), [null, null]);
    assert.deepEqual(am.accounts.map(a => a.failedRequests), [0, 0]);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('Anthropic 529s keep failing over when another Claude account can succeed', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization !== 'Bearer t3') {
      res.writeHead(529, { 'retry-after': '10', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded incident 12345' },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    ...accounts(),
    { name: 'a3', type: 'oauth', accessToken: 't3', refreshToken: 'r3', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2', 'Bearer t3']);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
    assert.deepEqual(am.accounts.map(a => a.failedRequests), [0, 0, 0]);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('different Anthropic 529 fingerprints remain account-scoped', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    const suffix = req.headers.authorization === 'Bearer t1' ? 'alpha' : 'beta';
    res.writeHead(529, { 'retry-after': '10', 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'overloaded_error', message: `Overloaded ${suffix}` },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 529);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
    assert.ok(am.accounts.every(account => account.provisionalUpstreamUntil > Date.now()));
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('provider 529 remains provider-scoped and fails over', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer provider-token') {
      res.writeHead(529, { 'retry-after': '10', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'Provider overloaded' },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    {
      name: 'provider',
      type: 'provider',
      provider: 'zai',
      apiKey: 'provider-token',
      upstream: `http://127.0.0.1:${upstreamPort}`,
      profiles: ['all'],
      priority: 0,
    },
    {
      name: 'provider-2',
      type: 'provider',
      provider: 'kimi',
      apiKey: 'provider-token-2',
      upstream: `http://127.0.0.1:${upstreamPort}`,
      profiles: ['all'],
      priority: 1,
    },
    // Provider-only fleet exercising provider→provider 529 failover — needs the
    // cross-provider fallback ON (the default is now 'never', which keeps a compatible
    // session off providers entirely).
  ], 0.90, { cooldownMs: 100, maxCooldownMs: 100, crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
      },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['Bearer provider-token', 'Bearer provider-token-2']);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
    assert.ok(am.accounts[0].cooldownUntil > Date.now());
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('multiple queued streaming requests all recover without rotating out of the queue', async () => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (attempts <= 2) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Server is temporarily limiting requests (not your usage limit)',
        },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: {"type":"message_delta","attempt":${attempts}}\n\n`);
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 5000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const request = () => fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: AbortSignal.timeout(6000),
    }).then(res => res.text());
    const first = request();
    await new Promise(resolve => setTimeout(resolve, 100));
    const second = request();
    const third = request();
    const bodies = await Promise.all([first, second, third]);

    assert.equal(attempts, 5);
    for (const body of bodies) {
      assert.match(body, /"type":"message_delta"/);
      assert.doesNotMatch(body, /event: error/);
    }
    assert.equal(am.getStatus().upstreamThrottle.queued, 0);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('successful streaming probe clears breaker on response acceptance before stream end', async () => {
  let attempts = 0;
  let finishStream;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (attempts <= 2) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Server is temporarily limiting requests (not your usage limit)',
        },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"message_start"}\n\n');
    finishStream = () => res.end('data: {"type":"message_stop"}\n\n');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 5000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const responsePromise = fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(am.getStatus().upstreamThrottle.active, false);
    assert.equal(am.getStatus().upstreamThrottle.probeInFlight, false);
    finishStream();
    const res = await responsePromise;
    assert.match(await res.text(), /message_stop/);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('matching ambiguous 429s promote to shared throttle without poisoning all accounts', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Request pressure incident 12345' },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 429);
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
    assert.equal(am.getStatus().upstreamThrottle.active, true);
    assert.deepEqual(am.accounts.map(a => a.status), ['active', 'active']);
    assert.deepEqual(am.accounts.map(a => a.rateLimitedUntil), [null, null]);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('queued streaming request receives heartbeats and then the recovered upstream stream', async () => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (attempts <= 2) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Server is temporarily limiting requests (not your usage limit)',
        },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /event: ping/);
    assert.match(text, /"type":"message_delta"/);
    assert.ok(text.match(/event: ping/g).length >= 2);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('queued streaming request terminates with SSE error when recovery returns 400', async () => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (attempts <= 2) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Server is temporarily limiting requests (not your usage limit)',
        },
      }));
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'bad request' },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: AbortSignal.timeout(4000),
    });
    const text = await res.text();
    assert.match(text, /event: ping/);
    assert.match(text, /event: error/);
    assert.match(text, /invalid_request_error/);
    assert.equal(am.getStatus().upstreamThrottle.probeInFlight, false);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('queued streaming request HOLDS on a recovery network failure, then terminates with a network-honest SSE error when the outage persists', async () => {
  // After a rate-limit queue, the request resumes and its RECOVERY connection hits a
  // network failure (req.socket.destroy). Pre-v1.5.2 this immediately error-fasted
  // (connection_unavailable). Now a streaming request HOLDS and retries the blip; only
  // when the outage persists past the (short) hold window does it give up — and the
  // give-up message must be NETWORK-honest ("check your internet"), never the
  // misleading "all accounts at their 5h or weekly limit" (the accounts are fine).
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (attempts <= 2) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'rate_limit_error', message: 'Server is temporarily limiting requests (not your usage limit)' },
      }));
      return;
    }
    req.socket.destroy(); // recovery connection keeps failing (persistent outage)
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90, { networkCooldownMs: 50 });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    // streamHoldMaxMs short so the persistent-outage give-up is fast & deterministic
    // (the 30s network cooldown exceeds it). Still > the 1s 429 retry-after so the
    // first hold survives to reach the recovery attempt.
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20, heartbeatMs: 50, streamHoldMaxMs: 1500 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: AbortSignal.timeout(6000),
    });
    const text = await res.text();
    assert.match(text, /event: ping/, 'was held (queued) first');
    assert.match(text, /event: error/, 'terminates with an SSE error once the outage persists');
    assert.match(text, /internet|connect/i, 'network-honest give-up message');
    assert.doesNotMatch(text, /5h or weekly limit/, 'must NOT misattribute a network outage to quota');
    assert.ok(attempts >= 3, 'retried the recovery connection (held through the blip)');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('disconnecting a queued client removes it from queue telemetry', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(429, { 'retry-after': '2', 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: 'Server is temporarily limiting requests (not your usage limit)',
      },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 3000, pollMs: 20, heartbeatMs: 50 },
  });
  const proxyPort = await listen(proxy);

  try {
    const disconnected = new Promise((resolve, reject) => {
      const clientReq = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: '/v1/messages',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, clientRes => {
        clientRes.once('data', () => {
          try {
            assert.equal(am.getStatus().upstreamThrottle.queued, 1);
            clientReq.destroy();
            clientRes.destroy();
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      clientReq.on('error', error => {
        if (error.code !== 'ECONNRESET') reject(error);
      });
      clientReq.end(JSON.stringify({ model: 'test', stream: true, messages: [] }));
    });
    await disconnected;
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(am.getStatus().upstreamThrottle.queued, 0);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('explicit quota exhaustion overrides temporary-limit wording', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(429, { 'retry-after': '60', 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: 'Weekly quota exhausted while server is temporarily limiting requests',
      },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 429);
    assert.equal(am.getStatus().upstreamThrottle.active, false);
    assert.deepEqual(am.accounts.map(a => a.status), ['throttled', 'throttled']);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('streaming response is not committed until first upstream chunk is available', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer t1') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      res.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t2']);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('a body over the retry limit is held after a 429 for that account only: never sent to another account, and served when it frees', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (seen.length === 1) {
      res.writeHead(429, { 'retry-after': '60', 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    retry: { maxRetryBufferBytes: 10 },               // the body is too large to replay
    queue: { enabled: true, pollMs: 20, nonStreamMaxWaitMs: 4000 },
  });
  const proxyPort = await listen(proxy);
  // The refusal benches a1 for 60 s. a2 is free the whole time: the body must not go there.
  // a1 frees shortly after the hold begins.
  let seenWhileHeld = null;
  const free = setTimeout(() => {
    seenWhileHeld = [...seen];
    const a = am.accounts[0];
    a.status = 'active';
    a.rateLimitedUntil = Date.now() - 1;
  }, 150);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [{ content: 'this body is intentionally over ten bytes' }] }),
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(res.status, 200, 'held, not answered with a 429 while the account was about to free');
    assert.deepEqual(seenWhileHeld, ['Bearer t1'], 'while a1 was benched nothing was sent: a replay to the free a2 would break the retry limit');
    assert.deepEqual(seen, ['Bearer t1', 'Bearer t1'], 'sent once per attempt, both on the account that refused');
  } finally {
    clearTimeout(free);
    await close(proxy);
    await close(upstream);
  }
});

test('request queues instead of returning 429 when all routes are temporarily unavailable', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].status = 'throttled';
  am.accounts[0].rateLimitedUntil = Date.now() + 150;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['Bearer t1']);
    assert.ok(Date.now() - startedAt >= 100);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('request queues while an expired OAuth token recovers from temporary refresh failure', async () => {
  let refreshAttempts = 0;
  const refreshAccessToken = async () => {
    refreshAttempts++;
    if (refreshAttempts === 1) {
      const error = new Error('Token refresh failed (429)');
      error.status = 429;
      error.retryable = true;
      throw error;
    }
    return { accessToken: 'fresh-token', refreshToken: 'fresh-refresh', expiresAt: Date.now() + 3600_000 };
  };
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 'expired', refreshToken: 'r1', expiresAt: Date.now() - 1000 },
  ], 0.90, { cooldownMs: 20, maxCooldownMs: 20 }, { refreshAccessToken });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['Bearer fresh-token']);
    assert.equal(refreshAttempts, 2);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('large request can queue before upstream send even when it is too large for retry', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].status = 'throttled';
  am.accounts[0].rateLimitedUntil = Date.now() + 150;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    retry: { maxRetryBufferBytes: 10 },
    queue: { enabled: true, maxWaitMs: 2000, maxQueuedBodyBytes: 2048, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [{ content: 'this body is intentionally over ten bytes' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['Bearer t1']);
    assert.ok(Date.now() - startedAt >= 100);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('reset beyond the window: request HOLDS the window, then errors retriable (owner 2026-10-28 queue-never-fail)', async () => {
  // Old policy errored in <500ms when the reset (10 min throttle) exceeded the
  // window. Owner reversed it: ALWAYS hold the window first (recovery does not
  // need a schedule — a sibling finishing or a newly adopted account frees a
  // route), then hand back the ≤60s-retriable 429 the CLI obeys silently.
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].status = 'throttled';
  am.accounts[0].rateLimitedUntil = Date.now() + 10 * 60_000;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 60 * 60_000, autoMaxWaitMs: 100, nonStreamMaxWaitMs: 200, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.text();
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 429);
    assert.ok(elapsed >= 150, `held the window first (${elapsed}ms) — no instant drop`);
    assert.ok(elapsed < 1500, `bounded by the window, no spin (${elapsed}ms)`);
    assert.match(body, /Retry in|rate_limit/i, 'retriable error at expiry');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('capacity failures use capacity queue window instead of long quota window', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error' } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90, { cooldownMs: 150, maxCooldownMs: 150 });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, capacityMaxWaitMs: 50, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 503);
    // Order-of-magnitude check (the window is 50ms vs the 2000ms quota window it must
    // NOT use). A hard 500ms bound flakes on a loaded Mac (v1.24.68 release run
    // 2026-11-06: failed once under full-suite load, 3/3 green in isolation).
    assert.ok(Date.now() - startedAt < 1500, `capacity window took ${Date.now() - startedAt}ms`);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('weekly exhaustion queues and recovers when the reset is near (was a fail-fast bug)', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].quota.unified7d = 1;
  am.accounts[0].quota.unified7dReset = Date.now() + 200;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    // weeklyMaxWaitMs now defaults to 24h, so a near weekly reset is waited out.
    queue: { enabled: true, maxWaitMs: 5000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 200);              // it waited for the reset, didn't kill the session
    assert.ok(elapsed >= 150, `expected a wait for the weekly reset, got ${elapsed}ms`);
    assert.ok(elapsed < 5000, `should recover well inside the window, got ${elapsed}ms`);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('weekly exhaustion with reset FAR beyond the window errors promptly (no pointless spin)', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].quota.unified7d = 1;
  am.accounts[0].quota.unified7dReset = Date.now() + 3 * 24 * 60 * 60 * 1000; // 3 days out
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, weeklyMaxWaitMs: 2000, nonStreamMaxWaitMs: 200, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.text();
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 429);                 // holds the window, then honest bounded error
    assert.ok(elapsed >= 150 && elapsed < 1500, `held then errored within the window bound (${elapsed}ms), no spin`);
    assert.match(body, /Retry in|rate_limit/i, 'retriable error at expiry');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('weekly exhaustion with UNKNOWN reset errors honestly, does not wait forever', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].quota.unified7d = 1;
  am.accounts[0].quota.unified7dReset = null; // reset time unknown (cold start)
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 5000, weeklyMaxWaitMs: 5000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 429);
    assert.ok(Date.now() - startedAt < 800, 'must not wait forever on an unknown reset');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('network failures return connection unavailable instead of quota exhaustion', async () => {
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:1',
    queue: { enabled: true, maxWaitMs: 2000, autoMaxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    // The network hold is bounded by design (up to 45 s here); its honest 503 follows.
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(70_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.type, 'connection_unavailable');
    // Intent unchanged (rule out quota); wording now also names the real cause and the
    // error code instead of blaming the user's internet — see
    // test/connection-unavailable-message.test.js.
    assert.match(body.error.message, /not a quota problem/i);
    assert.doesNotMatch(body.error.message, /Check your internet connection/i);
  } finally {
    await close(proxy);
  }
});

test('nonretryable 400 is recorded as failure and passed through', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'messages.41.content.0: Invalid `signature` in `thinking` block',
      },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    // The raw upstream text ("messages.41.content.0: Invalid `signature`…") is now
    // replaced with the actionable cause + way out — a bare 400 left the user stuck for
    // hours on 2026-07-25. Status + failure accounting are unchanged.
    // No strip ran here (empty messages), so the message must NOT claim one — it states
    // only what actually happened and leads with the guaranteed remedy.
    assert.match(body.error.message, /Start a new session/, 'leads with the way out');
    assert.match(body.error.message, /could not repair automatically/,
      'honest: does not fabricate a GLM/Kimi story when nothing was repaired');
    // 2026-10-31: a thinking-signature rejection is a TRANSCRIPT fault — the account
    // releases NEUTRAL now (no failure charge, no cooldown); the strip-and-retry or the
    // surfaced remedy handles the request. The account stays at 0 failed.
    assert.equal(am.accounts[0].failedRequests, 0, 'signature 400 no longer charges the account');
    assert.equal(am.accounts[0].lastError, null);
    assert.equal(am.accounts[1].usage.totalRequests, 0);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('a rejected effort level is healed end-to-end: client sees 200, retry carries the new level', async () => {
  // The reported bug: every WebSearch in a session died on
  // "output_config.effort 'xhigh' is not supported when thinking is disabled".
  const bodies = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      bodies.push(JSON.parse(raw || '{}'));
      if (bodies.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
          message: "output_config.effort 'xhigh' is not supported when thinking is disabled on this model. Use effort 'high' or below, or enable thinking." } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [] }));
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [], output_config: { effort: 'xhigh' } }),
    });
    assert.equal(res.status, 200, 'the client never sees the 400 — the tool call succeeds');
    assert.equal(bodies.length, 2, 'exactly one repair retry, no loop');
    assert.equal(bodies[0].output_config.effort, 'xhigh', 'first attempt used what the client sent');
    assert.equal(bodies[1].output_config.effort, 'high', 'the retry carries the repaired level');
    // A request-shaped fault must not be charged against account health.
    assert.equal(am.accounts[0].consecutiveFailures, 0, 'healthy account not penalised for a client setting');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('a NON-signature 400 is still passed through verbatim (the rewrite is narrowly scoped)', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'messages: field required' },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.message, 'messages: field required', 'upstream text preserved exactly');
    assert.doesNotMatch(body.error.message, /GLM\/Kimi|new session/, 'no contamination story on an unrelated 400');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('all profile adds runtime GLM fallback and rewrites provider request', async () => {
  const claudeSeen = [];
  const glmSeen = [];

  const claudeUpstream = http.createServer((req, res) => {
    claudeSeen.push(req.headers.authorization);
    res.writeHead(429, { 'retry-after': '60', 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
  });
  const glmUpstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    glmSeen.push({
      auth: req.headers.authorization,
      internalHeader: req.headers['x-maxpool-zai-token'],
      beta: req.headers['anthropic-beta'],
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-ratelimit-limit': '100',
      'x-ratelimit-remaining': '99',
      'x-ratelimit-reset': '60',
    });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const claudePort = await listen(claudeUpstream);
  const glmPort = await listen(glmUpstream);
  const am = new AccountManager([
    { name: 'claude', type: 'oauth', accessToken: 'tc', refreshToken: 'rc', expiresAt: Date.now() + 3600_000 },
  ], 0.90, { crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${claudePort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'test-beta',
        'x-maxpool-profile': 'all',
        'x-maxpool-zai-token': 'zg',
        'x-maxpool-zai-base-url': `http://127.0.0.1:${glmPort}`,
        'x-maxpool-zai-opus-model': 'glm-opus',
        'x-maxpool-zai-sonnet-model': 'glm-sonnet',
        'x-maxpool-zai-haiku-model': 'glm-haiku',
      },
      body: JSON.stringify({ model: 'claude-sonnet-test', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(claudeSeen, ['Bearer tc']);
    assert.equal(glmSeen.length, 1);
    assert.equal(glmSeen[0].auth, 'Bearer zg');
    assert.equal(glmSeen[0].internalHeader, undefined);
    assert.equal(glmSeen[0].beta, undefined);
    assert.equal(glmSeen[0].body.model, 'glm-sonnet');
    const glmAccount = am.accounts.find(a => a.name === 'glm-fallback');
    assert.ok(glmAccount);
    assert.equal(glmAccount.completedRequests, 1);
    assert.equal(glmAccount.lastStatus, 200);
    assert.ok(glmAccount.lastResponseMs >= 0);
    assert.equal(glmAccount.quota.genericLimit, 100);
    assert.equal(glmAccount.quota.genericRemaining, 99);
  } finally {
    await close(proxy);
    await close(claudeUpstream);
    await close(glmUpstream);
  }
});

test('thinking history now FALLS BACK to GLM under when-exhausted (a lenient provider accepts an Anthropic signature)', async () => {
  const claudeSeen = [];
  const glmSeen = [];

  const claudeUpstream = http.createServer((req, res) => {
    claudeSeen.push(req.headers.authorization);
    res.writeHead(429, { 'retry-after': '60', 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
  });
  const glmUpstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    glmSeen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const claudePort = await listen(claudeUpstream);
  const glmPort = await listen(glmUpstream);
  const am = new AccountManager([
    { name: 'claude', type: 'oauth', accessToken: 'tc', refreshToken: 'rc', expiresAt: Date.now() + 3600_000 },
  ], 0.90, { crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${claudePort}`,
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
        'x-maxpool-session': 'thinking-session',
        'x-maxpool-zai-token': 'zg',
        'x-maxpool-zai-base-url': `http://127.0.0.1:${glmPort}`,
      },
      body: JSON.stringify({
        model: 'claude-sonnet-test',
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'summary', signature: 'signed-by-anthropic' },
              { type: 'text', text: 'done' },
            ],
          },
          { role: 'user', content: 'continue' },
        ],
      }),
    });
    // Claude 429'd and the default policy (when-exhausted) now lets the signed-thinking
    // session fall to the GLM provider — Claude was tried first, GLM served it.
    assert.equal(res.status, 200);
    assert.deepEqual(claudeSeen, ['Bearer tc'], 'Claude was tried first');
    assert.deepEqual(glmSeen, ['Bearer zg'], 'then the signed-thinking session fell to GLM');
    assert.equal(am.getStatus().sessions.thinkingProtected, 1, 'still tracked (for Claude-only migration)');
  } finally {
    await close(proxy);
    await close(claudeUpstream);
    await close(glmUpstream);
  }
});

test('react-and-heal: a transcript Claude 400s on (server_tool_use id) self-heals onto GLM, no 400 to the client', async () => {
  const claudeSeen = [];
  const glmSeen = [];
  // Claude rejects the replayed foreign server_tool_use id (the exact reported 400).
  const claudeUpstream = http.createServer(async (req, res) => {
    for await (const _c of req) {}
    claudeSeen.push(req.headers.authorization);
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: "messages.9.content.3.server_tool_use.id: String should match pattern '^srvtoolu_[a-zA-Z0-9_]+$'" } }));
  });
  const glmUpstream = http.createServer(async (req, res) => {
    for await (const _c of req) {}
    glmSeen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, served: 'glm' }));
  });
  const claudePort = await listen(claudeUpstream);
  const glmPort = await listen(glmUpstream);
  const am = new AccountManager([
    { name: 'claude', type: 'oauth', accessToken: 'tc', refreshToken: 'rc', expiresAt: Date.now() + 3600_000 },
  ], 0.90, { crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${claudePort}`,
    retry: { maxAttemptsPerRequest: 3 },
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    // A body with a foreign server_tool_use — but pretend detection missed it (send a
    // plain body) so we exercise the REACT path, not the predict path.
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
        'x-maxpool-session': 'heal-session',
        'x-maxpool-zai-token': 'zg',
        'x-maxpool-zai-base-url': `http://127.0.0.1:${glmPort}`,
      },
      body: JSON.stringify({ model: 'claude-sonnet-test', messages: [{ role: 'user', content: 'go' }] }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, 'client never sees the 400 — it self-healed');
    assert.equal(body.served, 'glm', 'GLM served the retry');
    assert.deepEqual(claudeSeen, ['Bearer tc'], 'Claude was tried once');
    assert.deepEqual(glmSeen, ['Bearer zg'], 'then it healed onto GLM');
    assert.equal(am.getStatus().sessions.providerPinned, 1, 'the session is now latched provider-pinned');
  } finally {
    await close(proxy);
    await close(claudeUpstream);
    await close(glmUpstream);
  }
});

test('Claude thinking response marks session as provider-protected', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      content: [
        { type: 'thinking', thinking: 'summary', signature: 'signed-by-anthropic' },
        { type: 'text', text: 'done' },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'claude', type: 'oauth', accessToken: 'tc', refreshToken: 'rc', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
        'x-maxpool-session': 'response-thinking-session',
      },
      body: JSON.stringify({ model: 'claude-sonnet-test', messages: [{ role: 'user', content: 'think' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(am.getStatus().sessions.thinkingProtected, 1);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('Z.AI 429 body reset hint controls provider cooldown when retry-after is missing', async () => {
  const resetAt = new Date(Date.now() + 120_000).toISOString();
  const zaiUpstream = http.createServer((_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        code: '1310',
        message: `Weekly Limit Exhausted. Your limit will reset at ${resetAt}`,
      },
    }));
  });
  const zaiPort = await listen(zaiUpstream);
  const am = new AccountManager([], 0.90, { crossProviderFallbackPolicy: 'when-exhausted' });
  const refused = [];
  am.providerReactiveReset = a => { refused.push(a.name); return false; };
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:1',
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
        'x-maxpool-zai-token': 'zg',
        'x-maxpool-zai-base-url': `http://127.0.0.1:${zaiPort}`,
      },
      body: JSON.stringify({ model: 'claude-sonnet-test', messages: [] }),
    });
    assert.deepEqual(refused, ['glm-fallback']);
    assert.equal(res.status, 429);
    const account = am.accounts.find(a => a.name === 'glm-fallback');
    assert.ok(account.rateLimitedUntil - Date.now() > 90_000);
    assert.equal(account.failedRequests, 1);
    assert.equal(account.lastStatus, 429);
    assert.equal(account.lastError, 'rate_limited');
    assert.equal(account.loadEvents.at(-1).success, false);
    assert.equal(account.loadEvents.at(-1).status, 429);
  } finally {
    await close(proxy);
    await close(zaiUpstream);
  }
});

test('Kimi 429 body wait hint controls provider cooldown when retry-after is missing', async () => {
  const kimiUpstream = http.createServer((_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        type: 'rate_limit_reached_error',
        message: 'Your account org<ak> request reached organization max RPM: 20, please try again after 75 seconds',
      },
    }));
  });
  const kimiPort = await listen(kimiUpstream);
  const am = new AccountManager([], 0.90, { crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:1',
    queue: { enabled: false },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
        'x-maxpool-kimi-token': 'kk',
        'x-maxpool-kimi-base-url': `http://127.0.0.1:${kimiPort}`,
      },
      body: JSON.stringify({ model: 'claude-sonnet-test', messages: [] }),
    });
    assert.equal(res.status, 429);
    const account = am.accounts.find(a => a.name === 'kimi-fallback');
    assert.ok(account.rateLimitedUntil - Date.now() > 60_000);
    assert.ok(account.rateLimitedUntil - Date.now() < 90_000);
  } finally {
    await close(proxy);
    await close(kimiUpstream);
  }
});

test('provider 403 → RECOVERABLE cooldown (not a permanent disable), fails over, un-benches after cooldown', async () => {
  const kimiUpstream = http.createServer((_req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        type: 'permission_error',
        message: 'forbidden',
      },
    }));
  });
  const kimiPort = await listen(kimiUpstream);
  const am = new AccountManager([], 0.90, { crossProviderFallbackPolicy: 'when-exhausted' });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:1',
    queue: { enabled: false },
    retry: { maxAttemptsPerRequest: 2 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-maxpool-profile': 'all',
        'x-maxpool-kimi-token': 'kk',
        'x-maxpool-kimi-base-url': `http://127.0.0.1:${kimiPort}`,
      },
      body: JSON.stringify({ model: 'claude-sonnet-test', messages: [] }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.type, 'provider_auth_error');

    const account = am.accounts.find(a => a.name === 'kimi-fallback');
    // A 403 is quota/plan exhaustion, not a bad key → a RECOVERABLE cooldown, never a
    // permanent 'error' disable that would strand the provider until a restart.
    assert.equal(account.status, 'throttled');
    assert.ok(account.rateLimitedUntil > Date.now(), 'cooled down with a recovery timer');
    assert.equal(account.lastStatus, 403);
    assert.equal(account.completedRequests, 0, 'not counted as a success');
    assert.equal(account.failedRequests, 0, 'neutral release — a transient quota-403 does not poison scoring');
    // Auto-recovery: once the cooldown elapses, the provider is available again with NO restart.
    account.rateLimitedUntil = Date.now() - 1;
    assert.equal(am._isAvailable(account), true, 'un-benches itself after the cooldown expires');
    assert.equal(account.status, 'active');
  } finally {
    await close(proxy);
    await close(kimiUpstream);
  }
});

test('status endpoint requires proxy api key even from loopback', async () => {
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:1',
  });
  const proxyPort = await listen(proxy);

  try {
    const noKey = await fetch(`http://127.0.0.1:${proxyPort}/maxpool/status`);
    assert.equal(noKey.status, 401);

    const withKey = await fetch(`http://127.0.0.1:${proxyPort}/maxpool/status`, {
      headers: { 'x-api-key': 'tc-test' },
    });
    assert.equal(withKey.status, 200);
    const status = await withKey.json();
    assert.equal(status.scheduler.mode, 'adaptive-least-loaded');
  } finally {
    await close(proxy);
  }
});

test('headerValue falls back to legacy x-teamclaude-* names (backward compat)', () => {
  const { headerValue, getMaxpoolProfile } = __serverTest;
  // New name present → used.
  assert.equal(headerValue({ 'x-maxpool-zai-token': 'new' }, 'x-maxpool-zai-token'), 'new');
  // Only legacy name present → falls back.
  assert.equal(headerValue({ 'x-teamclaude-zai-token': 'old' }, 'x-maxpool-zai-token'), 'old');
  // New name wins when both present.
  assert.equal(headerValue({ 'x-maxpool-zai-token': 'new', 'x-teamclaude-zai-token': 'old' }, 'x-maxpool-zai-token'), 'new');
  // Profile from a legacy session still resolves to 'all'.
  assert.equal(getMaxpoolProfile({ 'x-teamclaude-profile': 'all' }), 'all');
  // Non-maxpool header names do not get a legacy fallback.
  assert.equal(headerValue({ 'x-teamclaude-other': 'x' }, 'x-other'), '');
});

test('bug A: resumed stream has NO heartbeat comment interleaved between real events', async () => {
  // Real red-green for the clear-before-forward fix (server.js, resume path).
  // ensureQueueHeartbeat floors heartbeatMs to 1000ms (Math.max(1000, ...)), so
  // the timer only ticks mid-stream when the upstream's inter-event gap exceeds
  // ~1s. The upstream below spaces message_delta 1300ms after message_start, so a
  // surviving heartbeat WOULD inject an `event: ping` frame between them. With the fix
  // the heartbeat is stopped at resume → clean stream. (Verified RED on the
  // pre-fix code, GREEN here — this defeats the old tautological 240ms test.)
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"message_start"}\n\n');
    setTimeout(() => res.write('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n'), 1300);
    setTimeout(() => res.end('data: {"type":"message_stop"}\n\n'), 2600);
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  // Only account is briefly throttled → the streaming request must QUEUE first
  // (heartbeat fires), then recover and RESUME onto the committed SSE stream.
  am.accounts[0].status = 'throttled';
  am.accounts[0].lastError = 'rate_limited';
  am.accounts[0].rateLimitedUntil = Date.now() + 150;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 5000, pollMs: 20, heartbeatMs: 1000 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /message_stop/, 'the resumed stream completed');
    // Heartbeat pings may appear BEFORE the first real event (while queued, and —
    // since review r2 D — until the first real byte is written), but NEVER after:
    // interleaving mid-stream is the corruption bug. Cut at the first REAL event (a
    // ping's own `data: {}` line is not one).
    const firstReal = body.indexOf('data: {"type"');
    assert.ok(firstReal >= 0, 'a real event arrived');
    const after = body.slice(firstReal);
    assert.ok(!after.includes('event: ping'),
      'no heartbeat comment interleaved into the live SSE body after the first event');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('major: a concurrency-cap hold is bounded by the capacity window, not the 7d streaming hold', async () => {
  // A streaming request blocked only by a SATURATED concurrency cap must shed load
  // within the short capacity window — never spin a queue slot for the multi-day
  // streaming hold (the soft-deadlock guard). Here the only account is pinned at its
  // cap and never frees, so the request must give up promptly with an SSE error.
  const upstream = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: {}\n\n'); });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].inFlight = am.scheduler.safetyMaxActivePerAccount; // pinned at the cap, never frees
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 7 * 24 * 3600 * 1000, streamHoldMaxMs: 7 * 24 * 3600 * 1000, capacityMaxWaitMs: 300, pollMs: 50, heartbeatMs: 1000 },
  });
  const proxyPort = await listen(proxy);

  try {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.text();
    const elapsed = Date.now() - started;
    // The decisive signal: the request RESOLVES bounded (vs hanging until the 7d
    // streamHoldMaxMs deadline, which would trip the 5s client timeout → throw).
    assert.ok(elapsed < 3000, `concurrency-cap hold bounded by the capacity window (${elapsed}ms), not the 7d streaming hold`);
    // Queue-never-fail (owner 2026-10-28): the hold runs FIRST (heartbeat commits the
    // stream), so the give-up is an in-stream retriable error — status 200 with an
    // SSE error event — rather than the old pre-hold 429. Either shape sheds load.
    assert.ok([200, 429].includes(res.status), `shed load with a rate-limit error, not an indefinite hold (got ${res.status})`);
    assert.match(body, /Retry in|rate_limit|error/i, 'gave up with an error response');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('major (lease): client disconnect during the resumed pre-stream window releases the account lease', async () => {
  // A resumed forward acquires a lease (inFlight++) then awaits the upstream. If
  // the client disconnects during that pre-first-byte window, the lease must be
  // released promptly (abort the fetch), NOT pinned until the upstream resolves on
  // its own (~undici timeout) — which would bench the scarce account it targets.
  let upstreamReqs = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamReqs++;
    // Hold the response open well past the client's disconnect.
    setTimeout(() => { try { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: {}\n\n'); } catch { /* client gone */ } }, 3000);
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].status = 'throttled';
  am.accounts[0].lastError = 'rate_limited';
  am.accounts[0].rateLimitedUntil = Date.now() + 100;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 8000, pollMs: 20, heartbeatMs: 1000 },
  });
  const proxyPort = await listen(proxy);

  try {
    const ac = new AbortController();
    const p = fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: ac.signal,
    }).catch(() => {});
    // Let it queue, resume, acquire the lease, and enter the slow upstream fetch.
    await new Promise(r => setTimeout(r, 600));
    assert.ok(upstreamReqs >= 1, 'request resumed and reached the upstream (lease acquired)');
    ac.abort();                       // client disconnects mid-fetch
    await p;
    await new Promise(r => setTimeout(r, 500));
    assert.equal(am.accounts[0].inFlight, 0, 'lease released on client disconnect — inFlight not pinned by the 3s upstream');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('minor: a non-streaming resumed response is framed as an SSE error, not a raw data blob', async () => {
  // After the heartbeat committed 200 text/event-stream, the resumed upstream
  // returns a NON-streaming JSON body. It must be emitted as a proper SSE
  // `event: error` (parseable), never a lone `data: {raw json}` that corrupts the
  // client's SSE state machine (no message_start envelope).
  let attempts = 0;
  const upstream = http.createServer((_req, res) => {
    attempts++;
    if (attempts === 1) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'limit' } }));
      return;
    }
    // Non-streaming JSON body for a stream request (an upstream contract quirk).
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  am.accounts[0].status = 'throttled';
  am.accounts[0].lastError = 'rate_limited';
  am.accounts[0].rateLimitedUntil = Date.now() + 120;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 8000, pollMs: 20, heartbeatMs: 1000, capacityMaxWaitMs: 8000 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: AbortSignal.timeout(7000),
    });
    const body = await res.text();
    const after = body.slice(body.indexOf('data:') >= 0 ? body.indexOf('data:') : 0);
    assert.match(body, /event: error/, 'non-streaming resume framed as a proper SSE error event');
    // The raw upstream JSON must NOT appear as a bare data line (would corrupt the parser).
    assert.ok(!/data: \{"type":"message"/.test(body), 'raw non-SSE JSON not written as a lone data blob');
    void after;
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('major: a post-resume failover RE-HOLDS the session instead of dropping it', async () => {
  // The feature's core promise: a held stream that resumes onto a freed account,
  // and that account 529s on the very first forwarded request, must be RE-HELD
  // (the heartbeat stays alive through the failover) and ultimately complete on
  // another account — NOT terminate abruptly. Pre-fix, clearQueueHeartbeat ran
  // before forwardRequest, so the post-529 queueAndRetry guard
  // (`headersSent && !heartbeatActive`) bailed and the session was dropped.
  let attempts = 0;
  const upstream = http.createServer((_req, res) => {
    attempts++;
    if (attempts === 1) {
      // First forwarded request (the resume) overloads → must re-hold, not drop.
      res.writeHead(529, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"message_start"}\n\ndata: {"type":"message_stop"}\n\n');
  });
  const upstreamPort = await listen(upstream);
  // Two accounts: both briefly throttled so the request queues+holds first; when
  // they free, the resume hits account-1's 529, re-holds, then completes on the
  // other account.
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
    { name: 'a2', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 },
  ], 0.90);
  for (const a of am.accounts) {
    a.status = 'throttled';
    a.lastError = 'rate_limited';
    a.rateLimitedUntil = Date.now() + 120;
  }
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 8000, pollMs: 20, heartbeatMs: 1000, capacityMaxWaitMs: 8000 },
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
      signal: AbortSignal.timeout(7000),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    // Re-held and completed on the retry, NOT dropped after the 529.
    assert.match(body, /message_stop/, 'session re-held after the post-resume 529 and completed');
    assert.ok(!/overloaded_error/.test(body.slice(body.indexOf('data:') >= 0 ? body.indexOf('data:') : 0)) || /message_stop/.test(body),
      'did not terminate on the 529');
    assert.ok(attempts >= 2, 'the request was actually retried (re-held), not dropped on the first 529');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('describeRequest marks bodyThinkingScanned only on a fully-scanned body (migration fail-closed)', () => {
  const { describeRequest } = __serverTest;
  const req = { method: 'POST', url: '/v1/messages' };
  // Plain JSON, no thinking → scanned + safe to migrate.
  const plain = describeRequest(req, Buffer.from(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] })));
  assert.equal(plain.bodyThinkingScanned, true);
  assert.notEqual(plain.requiresAnthropicThinkingIntegrity, true);
  assert.ok(!plain.isCountTokens, 'plain /v1/messages is not count_tokens');
  // Body carrying a signed thinking block → scanned but NOT migration-safe.
  const thinking = describeRequest(req, Buffer.from(JSON.stringify({ model: 'x', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '…', signature: 'sig' }] }] })));
  assert.equal(thinking.bodyThinkingScanned, true);
  assert.equal(thinking.requiresAnthropicThinkingIntegrity, true);
  // Non-JSON body → NOT scanned → fails closed (never migrates).
  const garbage = describeRequest(req, Buffer.from('not json at all'));
  assert.notEqual(garbage.bodyThinkingScanned, true);
});

test('describeRequest flags count_tokens by URL (drives the short queue cap)', () => {
  const { describeRequest } = __serverTest;
  const body = Buffer.from(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(describeRequest({ method: 'POST', url: '/v1/messages/count_tokens?beta=true' }, body).isCountTokens, true);
  assert.equal(describeRequest({ method: 'POST', url: '/v1/messages/count_tokens' }, body).isCountTokens, true);
  assert.ok(!describeRequest({ method: 'POST', url: '/v1/messages?beta=true' }, body).isCountTokens, 'plain messages is not count_tokens');
  // No false-positive on a lookalike path.
  assert.ok(!describeRequest({ method: 'POST', url: '/v1/messages/count_tokens_extra' }, body).isCountTokens, 'word-boundary: not a prefix match');
});

test('network blip: a STREAMING request whose upstream connection RESETS holds then resumes (not a 503 kill)', async () => {
  // A VPN/internet drop makes the upstream fetch throw (ECONNRESET). Pre-fix,
  // queueAndRetry refused every 'network'-cause hold and 503'd the session. A
  // streaming, replayable request must instead HOLD on the cooled accounts' finite
  // recovery and resume when connectivity returns (2026-06-27 v1.5.2).
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (attempts <= 2) { req.socket.destroy(); return; } // the blip: kill the connection
    // A streaming request requires an SSE response (maxpool rejects a non-stream 200).
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: message\ndata: {"ok":true,"resumed":true}\n\n');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90, { cooldownMs: 80, maxCooldownMs: 80, networkCooldownMs: 80 });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    retry: { maxRetryBufferBytes: 1024 * 1024 },
    queue: { enabled: true, maxWaitMs: 5000, pollMs: 20, heartbeatMs: 1000, streamHoldMaxMs: 5000, nonStreamMaxWaitMs: 5000 },
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, 'held + resumed, not a 503 connection_unavailable');
    assert.ok(text.includes('resumed') || text.includes('"ok":true'), `resumed upstream body was streamed: ${text.slice(0, 200)}`);
    assert.ok(attempts >= 3, `retried after the blip cleared (attempts=${attempts})`);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('network blip: a NON-streaming request still fails fast (no keepalive to hold it)', async () => {
  // The hold is streaming-only: a non-streaming request has no heartbeat, so it would
  // die on the client's own timeout — fail fast with an honest connection error instead.
  const upstream = http.createServer((req) => { req.socket.destroy(); });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90, { cooldownMs: 80, maxCooldownMs: 80, networkCooldownMs: 80 });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 5000, pollMs: 20 },
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [] }), // NOT streaming
    });
    assert.ok(res.status === 503 || res.status === 502, `non-streaming network failure fails fast, got ${res.status}`);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('the latched effort level is applied UP FRONT on later turns (no repeat 400)', async () => {
  // Without the latch every turn of the session re-pays a rejected round-trip.
  const bodies = [];
  let rejectOnce = true;
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const json = JSON.parse(raw || '{}');
      bodies.push(json);
      if (rejectOnce && json.output_config?.effort === 'xhigh') {
        rejectOnce = false;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
          message: "This model does not support effort level 'xhigh'. Supported levels: high, low, medium." } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', content: [] }));
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts(), 0.90);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, maxWaitMs: 2000, pollMs: 25 },
  });
  const proxyPort = await listen(proxy);
  const turn = () => fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    signal: AbortSignal.timeout(20_000),
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-maxpool-session': 'sess-effort' },
    body: JSON.stringify({ model: 'test', messages: [], output_config: { effort: 'xhigh' } }),
  });
  try {
    assert.equal((await turn()).status, 200, 'turn 1 heals');
    const afterFirst = bodies.length;                 // 2: the 400 + the repaired retry
    assert.equal(afterFirst, 2);
    assert.equal((await turn()).status, 200, 'turn 2 succeeds');
    assert.equal(bodies.length, afterFirst + 1, 'turn 2 costs ONE upstream call, not two');
    assert.equal(bodies[bodies.length - 1].output_config.effort, 'high',
      'the latched level was applied before sending — the 400 never happens again');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

// ── stalled-body 408 (2026-10-10/11 outage) ──────────────────────────────────
// When a request body never finishes arriving (network death mid-upload), Node's
// requestTimeout cuts the request with a BODY-LESS `408 Request Timeout`. Claude
// Code shows that as a bare "API Error: 408 status code (no body)" — 1,711 times
// overnight (measured), each indistinguishable from an upstream failure. The pool
// must instead answer with the standard Anthropic error JSON the CLI can retry.
// Raw-socket client (fetch/undici cannot express "stop sending mid-body").
test('stalled request body gets a JSON error response, not a bodyless 408', async () => {
  const am = new AccountManager([], 0.9, {});
  // Scaled-down arrival timeout via the same env knobs the constructor reads
  // (a property assignment after listen is a no-op in Node 20).
  process.env.MAXPOOL_REQUEST_TIMEOUT_MS = '1500';
  process.env.MAXPOOL_CONNECTIONS_CHECK_MS = '300';
  const server = createProxyServer(am, { proxy: { port: 0, host: '127.0.0.1', apiKey: 'test' }, upstream: 'http://127.0.0.1:1' }, {});
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const t0 = Date.now();
    let onClose; const promise = new Promise(r => { onClose = r; });
    const net = await import('node:net');
    const c = net.connect(server.address().port, '127.0.0.1');
    c.on('connect', () => c.write('POST /v1/messages HTTP/1.1\r\nHost: localhost\r\nx-api-key: test\r\ncontent-type: application/json\r\ncontent-length: 100000\r\n\r\n{"model":"x"'));
    let got = Buffer.alloc(0);
    c.on('data', d => { got = Buffer.concat([got, d]); });
    c.on('close', () => onClose());
    await promise;
    const text = got.toString('utf8');
    const elapsed = Date.now() - t0;
    const status = /^HTTP\/1\.1 (\d+)/.exec(text)?.[1];
    assert.equal(status, '408');
    const body = text.split('\r\n\r\n')[1] || '';
    assert.match(body, /"type"\s*:\s*"error"/, `body must be an Anthropic-style error JSON, got: ${JSON.stringify(body.slice(0, 120))}`);
    assert.ok(elapsed < 8_000, `should fail on the scaled-down timeout quickly (${elapsed}ms)`);
  } finally {
    delete process.env.MAXPOOL_REQUEST_TIMEOUT_MS;
    delete process.env.MAXPOOL_CONNECTIONS_CHECK_MS;
    server.close(); server.closeAllConnections?.();
  }
});

// ── 'Retry in ~1h' then bricked sessions (2026-10-11, Max report) ────────────
// The pool returns a 429 rate_limit_error whose retry-after equals the SOONEST
// account reset (measured live: "Retry in ~1h"). Claude Code's SDK (2.1.296,
// binary-verified: tengu_api_retry_after_too_long) treats a plain rate_limit_429
// with retry-after > 60s (Pgr=60000, +25% headroom) as a TERMINAL error — it does
// NOT sleep and retry; the turn dies and the session looks bricked. The pool
// KNOWS the request is streamable and queueable; erroring with a >60s retry-after
// hands the client the one shape its SDK refuses to retry.
// The pool must cap the retry-after it advertises on this fast-429 path at 60s
// (retry-soon, the retriable shape) — or, better, hold the request. This test
// pins the retry-after cap.
test('fast-429 retry-after never exceeds the CLI-retriable bound (60s)', async () => {
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90, {});
  // All accounts session-limited with a reset 3h out — the reported state.
  am.accounts[0].quota = {
    unified5h: 0.95, unified7d: 0.3,
    unified5hReset: Date.now() + 3 * 3600_000,
    unified7dReset: Date.now() + 5 * 24 * 3600_000,
  };
  const upstream = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, pollMs: 25, nonStreamMaxWaitMs: 100, streamClientToleranceMs: 100 },
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
      body: JSON.stringify({ model: 'test', messages: [] }),  // non-streaming: the streaming shape is HELD (see the hold-chain test)
    });
    assert.equal(res.status, 429);
    const ra = Number(res.headers.get('retry-after'));
    assert.ok(Number.isFinite(ra), 'retry-after header present');
    assert.ok(ra <= 60, `retry-after must stay at/below the CLI's retriable bound (60s) — got ${ra}s; a longer value makes Claude Code give up permanently`);
    const body = JSON.parse(await res.text());
    assert.equal(body.error.type, 'rate_limit_error');
    // The MESSAGE carries the real wait (3h), never the capped header value.
    assert.match(body.error.message, /~3h/, `message must state the real wait, got: ${body.error.message}`);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

// ── hold-chain for a finite reset beyond the window (2026-10-12, Max: "they
// should have just waited") ────────────────────────────────────────────────────
// Live 08:13-09:34Z: every account session-limited, soonest reset ~1h out; the
// pool instant-429'd each streaming request (reset 3600s > hold window 240s) for
// 75 minutes. Sessions churned the CLI's retry budget and some gave up entirely
// before capacity returned. A STREAMING request whose reset is finite-but-beyond
// the window must be HELD for the window (heartbeat keeps the client alive) and
// then error retriable — the CLI re-enters and the hold chains, one window at a
// time, until the reset arrives. Instant-429 at entry is the defect.
test('streaming request with finite-beyond-window reset is HELD the window, not instant-429', async () => {
  const am = new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
  ], 0.90, {});
  am.accounts[0].quota = {
    unified5h: 0.95, unified7d: 0.3,
    unified5hReset: Date.now() + 3600_000,   // 1h out — beyond every hold window
    unified7dReset: Date.now() + 5 * 24 * 3600_000,
  };
  const upstream = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });
  const upstreamPort = await listen(upstream);
  const WINDOW_MS = 800;
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, pollMs: 25, streamClientToleranceMs: WINDOW_MS },
  });
  const proxyPort = await listen(proxy);
  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      signal: AbortSignal.timeout(20_000),
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
      body: JSON.stringify({ model: 'test', stream: true, messages: [] }),
    });
    // HELD: headers commit immediately (200 SSE + heartbeat) — the HOLD duration
    // is measured to the stream's END (the retriable error event), not to header
    // arrival.
    assert.equal(res.status, 200, 'held stream must be SSE 200, not an instant 429');
    const text = await res.text();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= WINDOW_MS, `should be held ~window (${WINDOW_MS}ms), errored after ${elapsed}ms`);
    assert.match(text, /rate_limit_error/, `held stream should end with a retriable SSE error, got: ${JSON.stringify(text.slice(0, 120))}`);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

// ── every 429 the pool emits carries a CLI-retriable retry-after (2026-10-12
// red-team finding 2: the failover path and the upstream-throttle path still
// sent the raw multi-hour reset — the exact "bricked session" shape v1.24.20
// fixed on the entry path). Verified against the real CLI 2.1.296: retry-after
// 60 → the CLI waits 60s and retries, recovers when capacity returns;
// retry-after 3600 → the turn DIES immediately ("API Error: Request rejected").
const RETRIABLE_S = 60;
async function collect429(mkAm, queueOpts) {
  const am = mkAm();
  const upstream = http.createServer((ureq, ures) => {
    if (ureq.url.startsWith('/v1/messages') && !ureq.url.includes('count_tokens')) {
      // A REAL quota rejection: 5h bucket full, resets in 3h; weekly 30%, 4 days.
      const now = Math.floor(Date.now() / 1000);
      ures.writeHead(429, {
        'content-type': 'application/json', 'retry-after': String(3 * 3600),
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-5h-utilization': '1.0',
        'anthropic-ratelimit-unified-5h-reset': String(now + 3 * 3600),
        'anthropic-ratelimit-unified-7d-utilization': '0.3',
        'anthropic-ratelimit-unified-7d-reset': String(now + 4 * 86400),
      });
      ures.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'rejected' } }));
      return;
    }
    ures.writeHead(200); ures.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    queue: { enabled: true, pollMs: 25, ...queueOpts },
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
      body: JSON.stringify({ model: 'test', messages: [] }),   // non-streaming: the shape that fast-errors
      signal: AbortSignal.timeout(8000),
    });
    const ra = Number(res.headers.get('retry-after'));
    return { status: res.status, ra };
  } finally { await close(proxy); await close(upstream); }
}

test('failover-exhausted 429 carries a CLI-retriable retry-after (≤60s)', async () => {
  const { status, ra } = await collect429(() => {
    const am = new AccountManager([
      { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3600_000 },
    ], 0.90, {});
    return am;   // quota learned from the upstream's real 429 headers
  }, { nonStreamMaxWaitMs: 100 });
  assert.equal(status, 429);
  assert.ok(Number.isFinite(ra) && ra <= RETRIABLE_S,
    `failover-path retry-after must stay ≤${RETRIABLE_S}s (CLI-retriable) — got ${ra}s`);
});

test('a buffered reply rejected after the SSE heartbeat cannot count as a successful alternative placement', async () => {
  let finishUpstream;
  const held = new Promise(resolve => { finishUpstream = resolve; });
  const upstream = http.createServer(async (req, res) => {
    await held;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', stop_reason: 'end_turn', usage: { input_tokens: 8, output_tokens: 2 } }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(accounts());
  // Seed an already selected comparison on the actual lease; scoring has its
  // own tests. This path must settle it using the response delivered downstream.
  const acquire = am.acquireAccount.bind(am);
  am.acquireAccount = (...args) => {
    const lease = acquire(...args);
    lease.comparison = { alternative: { owner: 'fixture-alternative' } };
    return lease;
  };
  const alternatives = [];
  am.routingCapacity.noteAlternative = event => alternatives.push(event);
  const proxy = createProxyServer(am, { upstream: 'http://127.0.0.1:' + upstreamPort,
    queue: { streamForwardGraceMs: 1 } });
  const port = await listen(proxy);
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/messages', { method: 'POST',
      signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, model: 'test', messages: [] }) });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    finishUpstream();
    assert.match(await response.text(), /Upstream returned a non-streaming 200 response/);
    assert.equal(am.routingService.snapshot().failed, 1);
    assert.equal(am.placementComparison().successful, 0);
    assert.equal(am.placementComparison().failed, 1);
    assert.equal(alternatives.length, 0);
  } finally {
    finishUpstream();
    await close(proxy);
    await close(upstream);
  }
});
