import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { PoolLink, HOP_HEADER } from '../src/pool-link.js';
import { PIN_ELIGIBLE_HEADER, SERVED_ACCOUNT_HEADER } from '../src/per-person-routing.js';
import { listen, close, bigBody, postTurn, mirror, captureLog } from './link-fixture.js';

// Two loopback pools: keep the original provider fully occupied, then vary
// only the fallback policy. No real provider requests or live settings.
const BUDGET = 2_000;
const TIMEOUT = { timeout: 30_000 };
const ALL = { headers: { 'x-maxpool-profile': 'all' } };
const BODY = bigBody(260_000, true);
const CODEX = ['codex a', 'codex b'];
const GLM = 'glm free';
const SSE = (type, fields = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const token = name => `fixture-${name.replaceAll(' ', '-')}`;

async function pools(t, { fallback = 'when-exhausted', claude = false, exclusive = false, throttle = false } = {}) {
  const random = Math.random;
  Math.random = () => 0.5;
  t.after(() => { Math.random = random; });

  const hits = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const name = req.headers.authorization?.slice('Bearer fixture-'.length).replaceAll('-', ' ');
    hits.push(name);
    // throttle: the Anthropic fixture refuses every Claude row with a real 529 + retry-after.
    if (throttle && name?.startsWith('claude')) {
      res.writeHead(529, { 'content-type': 'application/json', 'retry-after': '30' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (CODEX.includes(name)) {
      res.end(SSE('response.created', { response: { id: 'resp_fixture', model: 'gpt-6.2-astra' } })
        + SSE('response.output_text.delta', { item_id: 'item', delta: 'fixture' })
        + SSE('response.completed', { response: { usage: { input_tokens: 10, output_tokens: 3 } } }));
    } else {
      res.end(SSE('message_start', { message: { id: 'msg_fixture', usage: { input_tokens: 10 } } }) + SSE('message_stop'));
    }
  });
  const upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
  t.after(() => close(upstream));
  const incumbent = throttle ? ['claude a', 'claude b', ...CODEX] : claude ? ['claude a'] : CODEX;
  const rows = incumbent.map(name => ({ name, type: 'oauth', accountUuid: `fixture-${name}`,
    accessToken: token(name), expiresAt: Date.now() + 3_600_000,
    ...(!CODEX.includes(name) ? {} : { provider: 'codex', codexAuth: 'native', codexAccountId: `workspace-${token(name)}`,
      codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['low', 'high'] }], upstream: `${upstreamUrl}/v1/responses` }) }));
  rows.push({ name: GLM, type: 'provider', provider: 'zai', apiKey: token(GLM), upstream: upstreamUrl });
  if (exclusive) rows.push({ ...rows.at(-1), name: 'glm private', apiKey: token('glm private'), assignedTo: 'other', exclusive: true });

  const options = { routingMode: 'sticky', perAccountConcurrencyTarget: 1, stickyBusyBudgetMs: BUDGET,
    providers: { zai: { claudeFallback: fallback } } };
  const cloud = new AccountManager(rows, 0.9, options);
  const cloudServer = createProxyServer(cloud, {
    upstream: upstreamUrl, accounts: rows, queue: { enabled: false }, routing: { perPerson: { enabled: true } },
    proxy: { clients: [{ name: 'edge', key: 'mp-edge' }, { name: 'other', key: 'mp-other' }] },
  });
  const seen = [];
  const refusals = [];
  cloudServer.prependListener('request', (req, res) => {
    if (req.url !== '/v1/messages') return;
    seen.push(req.headers['x-maxpool-pin-account']);
    res.once('finish', () => refusals.push(res.getHeader('x-maxpool-pin-refusal') ?? null));
  });
  const cloudPort = await listen(cloudServer);
  t.after(() => close(cloudServer));

  const mac = new AccountManager([], 0.9, options);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key: 'mp-edge' });
  await link.poll();
  const firstAutomaticPoll = new Promise(resolve => mac.setPoolLinks([link], resolve));
  t.after(() => mac.setPoolLinks([]));
  await firstAutomaticPoll;
  for (const [i, name] of incumbent.entries()) mirror(mac, name).priority = i;
  mirror(mac, GLM).priority = 40;
  if (exclusive) mirror(mac, 'glm private').priority = 1;
  const macServer = createProxyServer(mac, { upstream: upstreamUrl, proxy: { apiKey: 'tc-test' },
    queue: { enabled: true, pollMs: 600, heartbeatMs: 1000, maxWaitMs: 12_000 } });
  const port = await listen(macServer);
  t.after(() => close(macServer));

  // Fill real cloud leases AFTER the link's first poll so the Mac learns of
  // congestion via the worker's real pinned busy responses, not a patched queue.
  const occupy = (names = incumbent) => {
    const leases = [];
    for (const name of names) {
      for (let i = 0; i < 2; i++) {
        const lease = cloud.acquireAccount({ pinAccount: name, profile: 'all', path: '/v1/messages',
          codexCompatible: true, model: 'claude-opus-5-5' });
        assert.equal(lease?.account.name, name, `the worker has a live occupant on ${name}`);
        leases.push(lease);
      }
    }
    const release = () => {
      for (const lease of leases.splice(0)) cloud.releaseAccount(lease, { neutral: true });
    };
    t.after(release);
    return release;
  };
  return { cloud, cloudPort, mac, port, hits, seen, refusals, occupy };
}

function served(result, message) {
  assert.equal(result.status, 200, message);
  assert.match(result.text, /event: message_stop/, `${message}: receives a completed turn, not only pings`);
}

async function until(predicate, message, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail(message);
}

function openTurn(t, port) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  let response;
  let text = '';
  let ended = false;
  const done = (async () => {
    response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST', signal: controller.signal, body: BODY,
      headers: { ...ALL.headers, 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': 'sess-warm' },
    });
    const decoder = new TextDecoder();
    for await (const chunk of response.body) text += decoder.decode(chunk, { stream: true });
    text += decoder.decode();
    return { status: response.status, text };
  })().catch(err => {
    if (!controller.signal.aborted) throw err;
    return null;
  }).finally(() => { ended = true; });
  // Attach a handler even if the test stops on an assertion before awaiting done.
  void done.catch(() => {});
  return { done, cancel: () => controller.abort(), get text() { return text; }, get ended() { return ended; } };
}

function queued(mac) {
  return until(() => mac.queueState.waiting[0], 'the Mac enters the real capacity queue');
}

test('GLM allowed: two busy Codex rows hand the turn to an idle GLM row at once, with no queue', TIMEOUT, async t => {
  const { port, mac, hits, seen, occupy } = await pools(t);
  occupy();
  const started = Date.now();
  served(await postTurn(port, BODY, ALL), 'a ready alternative serves immediately');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < BUDGET, `ordinary failover completes before ${BUDGET} ms; took ${elapsed} ms`);
  assert.deepEqual(seen, [...CODEX, GLM], 'the Mac tries both Codex pins and sends a new GLM pin');
  assert.deepEqual(hits, [GLM], 'only GLM reaches the upstream; both Codex workers refused busy');
  assert.equal(mirror(mac, GLM).completedRequests, 1, 'the Mac books the completed turn on the GLM mirror');
});

test('operator never: with GLM barred the turn waits for Codex, as the operator chose, then cancellation releases the ticket and leases', TIMEOUT, async t => {
  const { port, mac, hits, seen, occupy } = await pools(t, { fallback: 'never' });
  occupy();
  const turn = openTurn(t, port);
  const ticket = await queued(mac);
  await delay(Math.max(0, BUDGET + 1250 - (Date.now() - ticket.queuedAt)));
  assert.ok(!turn.ended, 'the budget does not end a turn with no eligible alternative');
  assert.ok((turn.text.match(/event: ping/g) || []).length >= 2, 'queue pings continue past the budget');
  assert.doesNotMatch(turn.text, /event: error|event: message_stop/, 'the held stream has neither an error nor a completed answer');
  assert.ok(seen.length >= 2 && seen.every(name => CODEX.includes(name)), 'the Mac never attempts the barred GLM row');
  assert.deepEqual(hits, [], 'no upstream is hit while Codex remains saturated');
  turn.cancel();
  await turn.done;
  await until(() => mac.queueState.waiting.length === 0 && mac.accounts.every(a => a.inFlight === 0 && a.activeWeight === 0),
    'cancellation releases the queue ticket and account leases');
});

test('below budget: Codex reopens and serves before any GLM attempt', TIMEOUT, async t => {
  const { port, mac, hits, seen, occupy } = await pools(t);
  const release = occupy();
  mirror(mac, GLM).cooldownUntil = Date.now() + 12_000;
  mac.scheduler.stickyBusyBudgetMs = 5_000;
  const started = Date.now();
  const turn = openTurn(t, port);
  await queued(mac);
  release();
  served(await turn.done, 'freed Codex worker serves after its busy backoff');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5_000, `Codex resumes below budget; took ${elapsed} ms`);
  assert.ok(seen.length >= 3 && seen.every(name => CODEX.includes(name)), 'Codex is retried and GLM is never attempted');
  assert.equal(hits.length, 1, 'a single upstream handles the replay');
  assert.ok(CODEX.includes(hits[0]), 'the answer comes from Codex');
});

test('negative control: a negotiated cloud Codex pin cannot cross into an offered GLM row', TIMEOUT, async t => {
  const { cloudPort, hits, occupy } = await pools(t);
  occupy();
  const r = await fetch(`http://127.0.0.1:${cloudPort}/v1/messages`, {
    method: 'POST', signal: AbortSignal.timeout(5_000), body: BODY,
    headers: { 'content-type': 'application/json', 'x-api-key': 'mp-edge', ...ALL.headers,
      'x-maxpool-pin-account': CODEX[0], [HOP_HEADER]: '1',
      [PIN_ELIGIBLE_HEADER]: [...CODEX, GLM].map(encodeURIComponent).join(',') },
  });
  await r.text();
  assert.equal(r.status, 503, 'the worker refuses the busy Codex pin instead of changing families');
  assert.equal(r.headers.get('x-maxpool-pin-refusal'), 'busy', 'the Mac receives the busy reason');
  assert.equal(r.headers.get(SERVED_ACCOUNT_HEADER), null, 'the worker names no served account');
  assert.deepEqual(hits, [], 'the cloud never sends the pinned turn to GLM');
});

test('per-person cloud policy: an exclusive GLM row is barred, and an unassigned row serves', TIMEOUT, async t => {
  const { cloudPort, port, mac, hits, seen, occupy } = await pools(t, { exclusive: true });
  occupy();
  const denied = await fetch(`http://127.0.0.1:${cloudPort}/v1/messages`, {
    method: 'POST', signal: AbortSignal.timeout(5_000), body: BODY,
    headers: { 'content-type': 'application/json', 'x-api-key': 'mp-edge', ...ALL.headers,
      'x-maxpool-pin-account': 'glm private', [HOP_HEADER]: '1' },
  });
  await denied.text();
  assert.equal(denied.headers.get('x-maxpool-pin-refusal'), 'ineligible', 'the cloud rejects a pin to another person’s row');
  assert.equal(mirror(mac, 'glm private').remoteLinkUsable, false, 'the link status exposes that restriction to the Mac');
  served(await postTurn(port, BODY, ALL), 'the unassigned GLM worker serves');
  assert.deepEqual(seen.slice(1), [...CODEX, GLM], 'the Mac does not try the exclusive row');
  assert.deepEqual(hits, [GLM], 'only the eligible upstream is hit');
});

test('warm Claude at the Mac: one sticky wait then GLM', TIMEOUT, async t => {
  const { port, mac, hits, seen, occupy } = await pools(t, { claude: true });
  served(await postTurn(port, BODY, ALL), 'the first turn warms Claude');
  const warm = hits[0];
  assert.equal(warm, 'claude a', 'the warm holder is Claude');
  occupy();
  const started = Date.now();
  served(await postTurn(port, BODY, ALL), 'the turn that met a busy Claude row completes on GLM');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= BUDGET && elapsed <= BUDGET + 3000, `one full sticky wait, not immediate or unbounded: ${elapsed} ms`);
  assert.deepEqual(seen.slice(1), [warm, warm, GLM], 'one same-row replay confirms busy before the Mac moves');
  assert.deepEqual(hits, [warm, GLM], 'only the warmup and the successful alternative reach providers');
  assert.equal(mirror(mac, GLM).loadEvents.findLast(event => event.success)?.busyWaitMs, BUDGET, 'the served move records one full sticky wait');
});

test('a client cancelling during the warm Claude wait releases its lease and is never replayed', TIMEOUT, async t => {
  const { port, mac, hits, seen, occupy } = await pools(t, { claude: true });
  served(await postTurn(port, BODY, ALL), 'the first turn warms Claude');
  const warm = hits[0];
  occupy();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const holdsWarm = mac.holdsWarmConversation.bind(mac);
  mac.holdsWarmConversation = (...args) => {
    const held = holdsWarm(...args);
    // Observe the actual wait decision; the microtask runs once its close listener is installed.
    if (held) void Promise.resolve().then(() => controller.abort());
    return held;
  };
  const lines = await captureLog(async () => {
    await assert.rejects(postTurn(port, BODY, { ...ALL, signal: controller.signal }), { name: 'AbortError' },
      'the in-flight client sees its own cancellation');
    await delay(BUDGET + 250);
  });
  assert.equal(lines.filter(line => line.includes('client left during the wait')).length, 1, 'the busy wait observed cancellation');
  assert.deepEqual(seen.slice(1), [warm], 'past the wait deadline, no replay reached either cloud row');
  assert.ok(mac.accounts.every(account => account.inFlight === 0 && account.activeWeight === 0), 'all Mac leases are released');
});

test('real cloud Anthropic throttle: a Claude turn moves to a ready Codex row at once, with GLM barred', TIMEOUT, async t => {
  const { cloud, cloudPort, port, mac, hits, seen, refusals } = await pools(t, { fallback: 'never', throttle: true });
  // The Mac's link polled before the throttle, so it learns of it only from a real pinned refusal.
  // Open the cloud's shared Anthropic throttle with genuine upstream 529s from both Claude rows.
  const opener = await fetch(`http://127.0.0.1:${cloudPort}/v1/messages`, {
    method: 'POST', signal: AbortSignal.timeout(5_000), body: BODY,
    headers: { 'content-type': 'application/json', 'x-api-key': 'mp-edge' },
  });
  await opener.text();
  assert.equal(opener.status, 529, 'the Anthropic upstream refused the opening request');
  assert.deepEqual([...hits].sort(), ['claude a', 'claude b'], 'both Claude rows reached the upstream and were refused');
  assert.ok(cloud.upstreamThrottle.until > Date.now(), 'the cloud holds a real shared Anthropic throttle');
  hits.length = 0; seen.length = 0; refusals.length = 0;

  const started = Date.now();
  const result = await postTurn(port, BODY, ALL);
  const elapsed = Date.now() - started;
  served(result, 'the Claude-compatible turn is answered');
  assert.ok(elapsed < BUDGET, `the move needs no queue wait; took ${elapsed} ms`);
  assert.doesNotMatch(result.text, /event: error/, 'the answer carries no error event');
  // The cloud's 'finish' event can land just after the Mac's answer; wait for it rather than race it.
  await until(() => refusals.includes('throttled'), 'the cloud refused the Claude pin as throttled, with no Anthropic upstream call');
  assert.ok(CODEX.includes(seen.at(-1)) && seen.slice(0, -1).every(name => !CODEX.includes(name) && name !== GLM),
    'the Mac tried Claude pins first, then sent one Codex pin');
  assert.equal(hits.length, 1, 'exactly one upstream request: the Codex answer');
  assert.ok(CODEX.includes(hits[0]), 'the Codex fixture served the turn; no Claude or GLM upstream was hit');
  assert.ok(mirror(mac, 'claude a').cooldownUntil > Date.now(), 'the throttled Claude mirror is cooled');
  assert.ok(!mirror(mac, hits[0]).cooldownUntil, 'the Codex mirror was not cooled');
  assert.equal(mirror(mac, hits[0]).completedRequests, 1, 'the Mac books the completed turn on the Codex mirror');
  assert.equal(mirror(mac, GLM).completedRequests || 0, 0, 'GLM stays ineligible and unused');
});
