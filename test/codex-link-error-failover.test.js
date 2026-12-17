import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
// The server reads these at import. The test runner isolates each file in its own process.
process.env.MAXPOOL_TTFB_MS = '5000';
process.env.MAXPOOL_TTFB_MS_PER_BYTE = '0';
const { createProxyServer, __serverTest } = await import('../src/server.js');
const { AccountManager } = await import('../src/account-manager.js');
const { PoolLink } = await import('../src/pool-link.js');
const { listen, close, bigBody, captureLog, mirror } = await import('./link-fixture.js');

// A Claude Code turn that a cloud pool serves through a native Codex account is pinned to
// that account. When Codex ends the turn with a 502 before any content, a cloud that cannot
// move a plain pin says so in an internal header the Mac opted in to, and the Mac moves the
// turn to the other Codex account instead of showing the first account's error. Loopback fixtures only: two
// real MaxPool proxies (a Mac and a cloud) and one fake Codex upstream.
const REPLAY_HEADER = 'x-maxpool-codex-replay';
const REPLAY_PATH = '/maxpool/codex/link/v1/replay/v1/messages';
const TIMEOUT = { timeout: 30_000 };
const ALL = { 'x-maxpool-profile': 'all' };
const BODY = bigBody(260_000, true);
const ORIGINAL = 'original-fixture-failure';
const ANSWER = 'codex-fixture-answer';
const SSE = (type, fields = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const token = name => `fixture-${name.replaceAll(' ', '-')}`;
const ROWS = ['codex a', 'codex b'];

beforeEach(() => {
  __serverTest.linkPerPersonCapable.clear();
  __serverTest.linkGzipCapable.clear();
});

const OK = SSE('response.created', { response: { id: 'resp_ok', model: 'gpt-6.2-astra' } })
  + SSE('response.output_text.delta', { item_id: 'item', delta: ANSWER })
  + SSE('response.completed', { response: { usage: { input_tokens: 10, output_tokens: 3 } } });
const FAILURES = {
  '502': { status: 502, json: { error: { type: 'server_error', message: ORIGINAL } } },
  'early error event': { sse: SSE('error', { error: { type: 'server_error', code: 'server_error', message: ORIGINAL } }) },
  'response.failed': { sse: SSE('response.failed', { response: { id: 'resp_failed', error: { code: 'server_error', message: ORIGINAL } } }) },
  'empty stream': { sse: '' },
};
const SEARCH_TOOL = 'maxpool_tool_hosted_web_search';
const SEARCH_QUERY = 'reserved domains';
const SEARCH_CALL = 'call_fixture_search';
const MODES = {
  ok: { sse: OK },
  unauthorized: { status: 401, json: { error: { code: 'invalid_token', message: 'Expired fixture credential' } } },
  'expired in stream': { sse: SSE('response.failed', { response: { id: 'resp_expired', error: { code: 'invalid_token', message: ORIGINAL } } }) },
  planSearch: { sse: SSE('response.created', { response: { id: 'resp_fixture_search', model: 'gpt-6.2-astra' } })
    + SSE('response.output_item.done', { output_index: 0, item: {
      id: 'fc_fixture_search', type: 'function_call', name: SEARCH_TOOL, call_id: SEARCH_CALL,
      arguments: JSON.stringify({ query: SEARCH_QUERY }),
    } })
    + SSE('response.completed', { response: { usage: { input_tokens: 20, output_tokens: 13 } } }) },
  unavailable: { status: 503, json: { error: { type: 'server_error', message: ORIGINAL } } },
  bad: { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: ORIGINAL } } },
  started: { sse: SSE('response.created', { response: { id: 'resp_started' } })
    + SSE('response.output_text.delta', { item_id: 'item', delta: 'partial-output' })
    + SSE('response.failed', { response: { id: 'resp_started', error: { code: 'server_error', message: ORIGINAL } } }) },
  ...FAILURES,
};

function reply(res, mode) {
  if (mode.status && mode.json) {
    res.writeHead(mode.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mode.json));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(mode.sse);
}

// script[n] names what the nth upstream hit does ('ok' once the script runs out); a script
// entry may be {after: ms, mode, before} to run `before` just before answering late.
async function pools(t, { script, accounts = ROWS, cloudRetry, macRetry, macQueue = {}, cloudQueue = {}, gate } = {}) {
  const hits = [];
  const upstreamHeaders = [];
  const modelCalls = [];
  const searches = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === '/alpha/search') {
      searches.push(body.commands);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ output: 'fixture search result', results: [] }));
      return;
    }
    const n = hits.length;
    hits.push(String(req.headers.authorization).slice('Bearer fixture-'.length).replaceAll('-', ' '));
    upstreamHeaders.push(req.headers);
    modelCalls.push(body);
    // Count only Responses requests; standalone searches are recorded separately.
    const step = script[n] ?? 'ok';
    const { after = 0, mode = step, before } = typeof step === 'object' ? step : {};
    const respond = () => {
      before?.();
      reply(res, MODES[mode]);
    };
    if (after) {
      const timer = setTimeout(respond, after);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    respond();
  });
  const upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
  t.after(() => close(upstream));

  // The native Codex endpoint is overridden to the fixture on every account.
  const rows = accounts.map(name => ({ name, type: 'oauth', accountUuid: `fixture-${name}`, accessToken: token(name),
    expiresAt: Date.now() + 3_600_000, provider: 'codex', codexAuth: 'native', codexAccountId: `workspace-${token(name)}`,
    codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['low', 'high'] }], upstream: `${upstreamUrl}/responses` }));
  const options = { routingMode: 'sticky', providers: {} };
  const cloud = new AccountManager(rows, 0.9, options);
  const cloudServer = createProxyServer(cloud, {
    upstream: upstreamUrl, accounts: rows, queue: { enabled: false, ...cloudQueue }, routing: { perPerson: { enabled: true } },
    proxy: { clients: [{ name: 'edge', key: 'mp-edge' }] }, ...(cloudRetry ? { retry: cloudRetry } : {}),
  });
  // Record what the cloud receives; `gate` may refuse a request before the pool sees it.
  const seen = [];
  const paths = [];
  const wire = [];
  const optIns = [];
  const offers = [];
  const handler = cloudServer.listeners('request')[0];
  cloudServer.removeAllListeners('request');
  cloudServer.on('request', (req, res) => {
    const path = req.url.split('?', 1)[0];
    if (path === '/v1/messages' || path === REPLAY_PATH) {
      paths.push(path);
      seen.push(req.headers['x-maxpool-pin-account']);
      wire.push(req.headers['content-encoding'] || null);
      optIns.push(req.headers[REPLAY_HEADER] ?? null);
      offers.push(req.headers['x-maxpool-pin-eligible']?.split(',').map(decodeURIComponent) ?? []);
      if (gate?.(req, res)) return;
    }
    handler(req, res);
  });
  const cloudPort = await listen(cloudServer);
  t.after(() => close(cloudServer));

  const mac = new AccountManager([], 0.9, options);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key: 'mp-edge' });
  await link.poll();
  const firstAutomaticPoll = new Promise(resolve => mac.setPoolLinks([link], resolve));
  t.after(() => mac.setPoolLinks([]));
  await firstAutomaticPoll;
  const macServer = createProxyServer(mac, { upstream: 'http://127.0.0.1:9', proxy: { apiKey: 'tc-test' },
    queue: { enabled: true, pollMs: 600, heartbeatMs: 1000, maxWaitMs: 12_000, ...macQueue },
    ...(macRetry ? { retry: macRetry } : {}) });
  const port = await listen(macServer);
  t.after(() => close(macServer));
  return { cloud, cloudPort, mac, port, hits, upstreamHeaders, modelCalls, searches, seen, paths, wire, optIns, offers };
}

async function turn(port, { session = 'sess-codex', body = BODY, signal } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', signal, body,
    headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': session, ...ALL } });
  return { status: r.status, headers: r.headers, text: await r.text() };
}

const count = (text, needle) => text.split(needle).length - 1;
const moves = (lines, kind = '(?:remote-502|upstream_502)') => lines.filter(line => new RegExp(`\\(${kind}\\).*→ moved$`).test(line)).length;

// A first turn served on one Codex account: the next turn is that account's warm, plain pin,
// which the cloud may not move itself (the reported case).
async function warmUp(h) {
  const first = await turn(h.port);
  assert.equal(first.status, 200, 'the first turn warms one Codex account');
  assert.equal(count(first.text, ANSWER), 1);
  return h.hits.length;
}

async function until(predicate, message, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(message);
}

const released = h => until(() => [...h.cloud.accounts, ...h.mac.accounts].every(a => a.inFlight === 0 && a.activeWeight === 0)
  && h.mac.queueState.waiting.length === 0, 'every cloud and Mac lease and queue ticket is released');

// The turn was answered once, by the account that did not fail, and nothing internal leaked.
function answeredOnce(h, out, hitsExpected = 2) {
  assert.equal(out.status, 200, `the turn is answered:\n${out.text.slice(0, 400)}`);
  assert.equal(count(out.text, ANSWER), 1, 'exactly one answer reaches the client');
  assert.equal(count(out.text, 'event: message_start'), 1, 'a single message');
  assert.equal(count(out.text, 'event: message_stop'), 1, 'a single completed message');
  assert.doesNotMatch(out.text, /event: error|original-fixture-failure/, 'the first account\'s error is never shown');
  assert.equal(h.hits.length, hitsExpected, 'one failed hit and one successful hit');
  assert.notEqual(h.hits[0], h.hits[1], 'the failed row and the success row differ');
  assert.ok(h.optIns.some(Boolean), 'the Mac sent the internal opt-in to the cloud');
  assert.ok(h.upstreamHeaders.every(headers => !(REPLAY_HEADER in headers)), 'the opt-in never reaches Codex');
  assert.equal(out.headers.get(REPLAY_HEADER), null, 'the opt-in never reaches the client');
}

for (const label of Object.keys(FAILURES)) {
  for (const warm of [false, true]) {
    test(`a ${warm ? 'warm' : 'fresh'} pinned turn whose first Codex hit ends in ${label} moves to the other account and answers once`, TIMEOUT, async t => {
      const h = await pools(t, { script: warm ? ['ok', label, 'ok'] : [label, 'ok'] });
      if (warm) await warmUp(h);
      const lines = await captureLog(async () => {
        const out = await turn(h.port);
        if (warm) {
          assert.equal(h.hits[1], h.hits[0], 'the second turn is pinned to the account that served the first');
          assert.deepEqual(h.seen, h.hits, 'warm-up, failed warm pin, then the new pin');
          answeredOnce({ ...h, hits: h.hits.slice(1) }, out);
          assert.equal(h.hits.length, 3);
        } else answeredOnce(h, out);
      });
      const origin = label === '502' ? 'http' : 'translated';
      assert.ok(lines.includes(`[Maxpool] codex_502_${origin} replay=allowed`));
      assert.equal(moves(lines), 1, `exactly one move:\n${lines.filter(l => /attempt failed|codex_502/.test(l)).join('\n')}`);
      if (warm) assert.equal(moves(lines, 'remote-502'), 1, 'the Mac moved the warm pin the cloud could not');
      await released(h);
    });
  }
}

// The Mac may already have told the client the stream is alive (a ping) when the failure
// lands. A ping is not content, so the turn is still moved.
for (const label of Object.keys(FAILURES)) {
  for (const [when, graceMs, after] of [['before', 5_000, 0], ['after', 100, 700]]) {
    test(`${label} ${when} the Mac's first ping is moved, and the client sees one answer`, TIMEOUT, async t => {
      const h = await pools(t, { script: ['ok', { after, mode: label }, 'ok'], macQueue: { streamForwardGraceMs: graceMs } });
      await warmUp(h);
      let out;
      const lines = await captureLog(async () => { out = await turn(h.port); });
      answeredOnce({ ...h, hits: h.hits.slice(1) }, out);
      assert.equal(moves(lines, 'remote-502'), 1, 'the Mac moved the turn');
      if (when === 'after') {
        const ping = out.text.indexOf('event: ping');
        assert.ok(ping >= 0 && ping < out.text.indexOf('event: message_start'), 'the client saw a ping before the answer');
      }
      await released(h);
    });
  }
}

const sourceCases = {
  'maxAttempts reached on the Mac': { macRetry: { maxAttemptsPerRequest: 1 } },
  'a body too large to replay on the cloud': { cloudRetry: { maxRetryBufferBytes: 100_000 } },
  'a body too large to replay on the Mac': { macRetry: { maxRetryBufferBytes: 100_000 } },
  'no other Codex route': { accounts: ['codex a'] },
};
for (const [label, setup] of Object.entries(sourceCases)) {
  test(`the original error reaches the client when ${label}`, TIMEOUT, async t => {
    const h = await pools(t, { script: ['ok', '502', 'ok'], ...setup });
    const before = await warmUp(h);
    const out = await turn(h.port);
    assert.ok(out.status >= 400 || /event: error/.test(out.text), `the turn fails: ${out.status}`);
    assert.match(out.text, /Upstream returned 502/, 'the cloud\'s original error is shown');
    assert.doesNotMatch(out.text, new RegExp(ANSWER));
    assert.equal(h.hits.length - before, 1, 'nothing is resent');
    await released(h);
  });
}

test('a cloud that may not retry itself still lets the Mac move the warm turn', TIMEOUT, async t => {
  const h = await pools(t, { script: ['ok', '502', 'ok'], cloudRetry: { maxAttemptsPerRequest: 1 } });
  await warmUp(h);
  const out = await turn(h.port);
  answeredOnce({ ...h, hits: h.hits.slice(1) }, out);
  await released(h);
});

test('a 400 from Codex is the answer: it is never replayed on another account', TIMEOUT, async t => {
  const h = await pools(t, { script: ['bad', 'ok'] });
  const out = await turn(h.port);
  assert.equal(out.status, 400);
  assert.match(out.text, new RegExp(ORIGINAL));
  assert.equal(h.hits.length, 1);
  await released(h);
});

test('without the internal opt-in the cloud keeps its own behavior for a direct client', TIMEOUT, async t => {
  const h = await pools(t, { script: ['502', 'ok'] });
  const out = await fetch(`http://127.0.0.1:${h.cloudPort}/v1/messages`, { method: 'POST', signal: AbortSignal.timeout(10_000), body: BODY,
    headers: { 'content-type': 'application/json', 'x-api-key': 'mp-edge', ...ALL } });
  assert.equal(out.status, 200);
  assert.equal(count(await out.text(), ANSWER), 1);
  assert.equal(out.headers.get(REPLAY_HEADER), null, 'the opt-in header is never exposed');
  assert.ok(h.upstreamHeaders.every(headers => !(REPLAY_HEADER in headers)));
  assert.equal(h.optIns[0], null, 'this client sent no opt-in');
  assert.equal(new Set(h.hits).size, 2, 'ordinary direct failover is unchanged');
  await released(h);
});

test('a turn with an OpenAI-hosted web search is not resent after a Codex failure', TIMEOUT, async t => {
  // No max_uses: the search runs inside Codex, so this pool cannot know whether it ran.
  const body = JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 64,
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    messages: [{ role: 'user', content: `search for something ${'x'.repeat(40_000)}` }] });
  const h = await pools(t, { script: ['ok', '502', 'ok'] });
  const first = await turn(h.port, { body });
  assert.equal(first.status, 200, 'the first search turn warms one Codex account');
  const before = h.hits.length;
  const out = await turn(h.port, { body });
  assert.ok(out.status >= 400 || /event: error/.test(out.text), 'the failure is shown');
  assert.match(out.text, /Upstream returned 502/);
  assert.equal(h.hits.length - before, 1, 'a turn that may have searched is never repeated');
  assert.equal(out.headers.get(REPLAY_HEADER), null);
  await released(h);
});

test('an unbounded search declaration does not block a 502 replay when tool choice is none', TIMEOUT, async t => {
  const body = JSON.stringify({ ...JSON.parse(BODY), tool_choice: { type: 'none' },
    tools: [{ type: 'web_search_20250305', name: 'web_search' }] });
  const h = await pools(t, { script: ['502', 'ok'] });
  const out = await turn(h.port, { body });
  answeredOnce(h, out);
  assert.deepEqual(h.paths, ['/v1/messages', REPLAY_PATH]);
  assert.deepEqual(h.optIns, ['1', 'spent']);
  assert.deepEqual(h.modelCalls.map(call => call.tool_choice), ['none', 'none']);
  assert.deepEqual(h.searches, []);
  await released(h);
});

test('a private replay rejected by the peer key check preserves the original 502', TIMEOUT, async t => {
  const h = await pools(t, { script: ['502', 'ok'], gate(req, res) {
    if (req.url !== REPLAY_PATH) return false;
    req.resume();
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid or missing pool key' } }));
    return true;
  } });
  const out = await turn(h.port);
  assert.deepEqual(h.paths, ['/v1/messages', REPLAY_PATH]);
  assert.deepEqual(h.optIns, ['1', 'spent']);
  assert.deepEqual(h.hits, [h.seen[0]], 'the peer refused the replay before upstream dispatch');
  assert.equal(out.status, 502);
  assert.deepEqual(JSON.parse(out.text), {
    type: 'error', error: { type: 'overloaded_error', message: 'Upstream returned 502' },
  });
  assert.equal(out.headers.get(REPLAY_HEADER), null);
  await released(h);
});

for (const search of [false, true]) {
  test(`a spent replay 401 may refresh credentials but never resends${search ? ' after bounded search' : ''}`, TIMEOUT, async t => {
    const script = ['502', ...(search ? ['planSearch'] : []), 'unauthorized', 'ok'];
    const h = await pools(t, { script });
    const forcedRefreshes = [];
    const freshCredential = 'fixture-refreshed-credential';
    const ensureTokenFresh = h.cloud.ensureTokenFresh.bind(h.cloud);
    h.cloud.ensureTokenFresh = async (index, force) => {
      if (!force) return ensureTokenFresh(index);
      const row = h.cloud.accounts[index];
      forcedRefreshes.push(row.name);
      row.credential = freshCredential;
      return true;
    };
    // Avoid the helper's direct-query shortcut: the alternate must plan a real search.
    const body = search ? JSON.stringify({ ...JSON.parse(BODY),
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }] }) : BODY;
    const out = await turn(h.port, { body });
    const [original, alternate] = h.seen;
    assert.notEqual(alternate, original);
    assert.deepEqual(h.paths, ['/v1/messages', REPLAY_PATH]);
    assert.deepEqual(h.optIns, ['1', 'spent']);
    assert.deepEqual(h.hits, search ? [original, alternate, alternate] : [original, alternate],
      'no model call after the 401, including no repeat planning call');
    assert.deepEqual(h.upstreamHeaders.map(headers => headers.authorization), h.hits.map(name => `Bearer ${token(name)}`));
    assert.deepEqual(forcedRefreshes, [alternate], 'the replay row was refreshed exactly once');
    const row = h.cloud.accounts.find(account => account.name === alternate);
    assert.equal(row.credential, freshCredential);
    assert.equal(row.status, 'active', 'a 401 for the old credential does not disable a refreshed row');
    assert.ok(!row.refreshDead);
    assert.equal(out.status, 502);
    assert.equal(JSON.parse(out.text).type, 'error');
    assert.equal(out.headers.get(REPLAY_HEADER), null);
    assert.deepEqual(h.searches, search ? [{ search_query: [{ q: SEARCH_QUERY }] }] : []);
    if (search) {
      assert.ok(h.modelCalls[1].tools.some(tool => tool.name === SEARCH_TOOL));
      const followUp = h.modelCalls[2];
      assert.ok(!followUp.tools?.some(tool => tool.name === SEARCH_TOOL), 'the search cap removed the planning tool');
      const result = followUp.input.find(item => item.type === 'function_call_output' && item.call_id === SEARCH_CALL);
      assert.equal(JSON.parse(result.output).text, 'fixture search result');
    }
    await released(h);
  });
}

for (const changed of [true, false]) {
  test(`a translated invalid_token on the spent alternate${changed ? ' with a credential changed in flight never repeats and keeps the row active' : ' with an unchanged credential fails the row once'}`, TIMEOUT, async t => {
    const freshCredential = 'fixture-refreshed-credential';
    const h = await pools(t, { script: ['502', { mode: 'expired in stream', before() {
      // Another request refreshed this row while the failing response was in flight.
      if (changed) h.cloud.accounts.find(account => account.name === h.seen.at(-1)).credential = freshCredential;
    } }, 'ok'] });
    const out = await turn(h.port);
    const [original, alternate] = h.seen;
    assert.notEqual(alternate, original);
    assert.deepEqual(h.paths, ['/v1/messages', REPLAY_PATH]);
    assert.deepEqual(h.optIns, ['1', 'spent']);
    assert.deepEqual(h.hits, [original, alternate], 'no repeat after the translated 401');
    const row = h.cloud.accounts.find(account => account.name === alternate);
    assert.equal(row.credential, changed ? freshCredential : token(alternate));
    assert.equal(row.status, changed ? 'active' : 'error', 'fail the row only if the rejected credential is still current');
    if (changed) assert.ok(!row.refreshDead);
    else assert.equal(row.lastError, 'auth_failed');
    assert.equal(out.status, 502);
    assert.equal(JSON.parse(out.text).type, 'error');
    assert.equal(out.headers.get(REPLAY_HEADER), null);
    await released(h);
  });
}

test('a second Codex failure after the move is shown once and never tried on a third account', TIMEOUT, async t => {
  const h = await pools(t, { script: ['ok', '502', '502', 'ok'], accounts: ['codex a', 'codex b', 'codex c'] });
  const before = await warmUp(h);
  let out;
  const lines = await captureLog(async () => { out = await turn(h.port); });
  assert.ok(out.status >= 400 || /event: error/.test(out.text), `the turn fails: ${out.status}`);
  assert.match(out.text, /Upstream returned 502/);
  assert.doesNotMatch(out.text, new RegExp(ANSWER));
  assert.equal(h.hits.length - before, 2, 'one move only');
  assert.equal(moves(lines, 'remote-502'), 1);
  assert.equal(h.optIns.at(-1), 'spent', 'the moved attempt carries the exhausted budget');
  assert.deepEqual(h.offers.at(-1), [], 'the alternate is a single pin');
  assert.notEqual(h.hits[1], h.hits[2]);
  await released(h);
});

test('output already streamed to the client is never resent on another account', TIMEOUT, async t => {
  const h = await pools(t, { script: ['started', 'ok'] });
  const out = await turn(h.port);
  assert.match(out.text, /partial-output/, 'the client got the started output');
  assert.doesNotMatch(out.text, new RegExp(ANSWER), 'no second answer is appended');
  assert.equal(count(out.text, 'event: message_start'), 1);
  assert.equal(h.hits.length, 1);
  await released(h);
});

test('a client that cancels before the failure lands is never replayed and releases every lease', TIMEOUT, async t => {
  const h = await pools(t, { script: [{ after: 600, mode: '502' }, 'ok'] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const pending = turn(h.port, { signal: controller.signal }).catch(err => err);
  await until(() => h.hits.length === 1, 'the first hit reaches Codex');
  controller.abort();
  assert.equal((await pending).name, 'AbortError');
  await delay(1_000);
  assert.equal(h.hits.length, 1, 'the cancelled turn is not sent to another account');
  await released(h);
});

test('a gzip upload refused during a rollback is resent plain, and the Codex failure is moved once', TIMEOUT, async t => {
  let rolledBack = false;
  // A rolled-back pool cannot read gzip: it refuses the body and no longer says it reads it.
  const gate = (req, res) => {
    if (!rolledBack || req.headers['content-encoding'] !== 'gzip') return false;
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad body' } }));
    return true;
  };
  const h = await pools(t, { script: ['ok', '502', 'ok'], gate });
  assert.equal((await turn(h.port)).status, 200, 'the first turn is plain and teaches the Mac the pool reads gzip');
  rolledBack = true;
  const out = await turn(h.port);
  assert.deepEqual(h.wire, [null, 'gzip', null, 'gzip', null], 'plain reply re-advertises gzip; both compressed attempts are refused before execution');
  assert.equal(out.status, 200, `the turn still answers:\n${out.text.slice(0, 300)}`);
  assert.equal(count(out.text, ANSWER), 1, 'one answer');
  assert.doesNotMatch(out.text, /bad body|event: error|original-fixture-failure/);
  assert.equal(h.hits.length, 3, 'the refusal never reached Codex: warm turn, one failed hit, one replay');
  assert.equal(h.hits[1], h.hits[0], 'the resent turn is still pinned to the warm account');
  assert.notEqual(h.hits[1], h.hits[2], 'the failed row and the success row differ');
  assert.equal(mirror(h.mac, h.hits[1])?.cooldownUntil || 0, 0, 'the refusal does not cool the Mac mirror');
  await released(h);
});


test('an old edge with a plain pin gets the original error and no permission', TIMEOUT, async t => {
  const h = await pools(t, { script: ['502', 'ok'] });
  const out = await fetch(`http://127.0.0.1:${h.cloudPort}/v1/messages`, { method: 'POST', body: BODY,
    headers: { ...ALL, 'x-api-key': 'mp-edge', 'x-maxpool-hops': '1', 'x-maxpool-pin-account': ROWS[0] } });
  assert.equal(out.status, 502);
  assert.match(await out.text(), /Upstream returned 502/);
  assert.equal(out.headers.get(REPLAY_HEADER), null);
  assert.deepEqual(h.hits, [ROWS[0]]);
  await released(h);
});

for (const oversized of [false, true]) {
  test(`an ambiguous gzip 502 is not resent plain (oversized: ${oversized})`, TIMEOUT, async t => {
    const h = await pools(t, { script: ['ok'], macRetry: oversized ? { maxRetryBufferBytes: 100_000 } : {},
      gate(req, res) {
        if (!req.headers['content-encoding']) return false;
        req.resume();
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"ambiguous"}}');
        return true;
      } });
    await warmUp(h);
    const out = await turn(h.port);
    assert.equal(out.status, 502);
    assert.match(out.text, /ambiguous/);
    assert.deepEqual(h.wire, [null, 'gzip']);
    assert.equal(h.hits.length, 1);
    await released(h);
  });
}

test('a cold negotiated turn cannot repeat an unbounded hosted search inside the cloud', TIMEOUT, async t => {
  const h = await pools(t, { script: ['ok', '502', 'ok'] });
  await warmUp(h);
  const body = JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 64,
    tools: [{ type: 'web_search_20250305', name: 'web_search' }], messages: [{ role: 'user', content: 'new conversation' }] });
  const out = await turn(h.port, { body, session: 'fresh-search' });
  assert.equal(h.offers[1].length, 2, 'the cloud really had an alternative');
  assert.equal(out.status, 502);
  assert.match(out.text, /Upstream returned 502/);
  assert.equal(h.hits.length, 2, 'warm-up and one failed search turn');
  await released(h);
});

test('bounded search performed before the model failed is not repeated', TIMEOUT, async t => {
  const h = await pools(t, { script: ['502', 'ok'] });
  const body = JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 64,
    system: 'You run a web search for another Claude model. Search once, then reply.',
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
    messages: [{ role: 'user', content: 'Perform a web search for the query: example' }] });
  const out = await turn(h.port, { body });
  assert.equal(out.status, 502);
  assert.match(out.text, /Upstream returned 502/);
  assert.equal(h.hits.length, 1);
  assert.equal(h.searches.length, 1);
  await released(h);
});

test('a cloud that already committed its own stream leaves the error in-band', TIMEOUT, async t => {
  const h = await pools(t, { script: [{ after: 500, mode: '502' }, 'ok'], cloudQueue: { streamForwardGraceMs: 20 } });
  const out = await turn(h.port);
  assert.equal(out.status, 200);
  assert.match(out.text, /event: ping[\s\S]*event: error[\s\S]*Upstream returned 502/);
  assert.equal(out.headers.get(REPLAY_HEADER), null);
  assert.equal(h.hits.length, 1);
  await released(h);
});

for (const failure of ['busy', 'busy without gzip support', 'disconnect']) {
  test(`a ${failure} on the alternate cannot start a queue or a third attempt`, TIMEOUT, async t => {
    let attempts = 0;
    const h = await pools(t, { accounts: [...ROWS, 'codex c'], script: ['502', 'ok'], gate(req, res) {
      if (++attempts !== 2) return false;
      if (failure === 'disconnect') req.socket.destroy();
      else {
        req.resume();
        if (failure === 'busy') res.setHeader('x-maxpool-accept-encoding', 'gzip; hop=1');
        res.writeHead(503, { 'x-maxpool-pin-refusal': 'busy', 'retry-after': '1' });
        res.end('{}');
      }
      return true;
    } });
    const out = await turn(h.port);
    assert.equal(out.status, failure === 'disconnect' ? 502 : 503);
    assert.deepEqual(h.wire, [null, 'gzip']);
    assert.equal(h.seen.length, 2);
    assert.equal(h.hits.length, 1);
    await released(h);
  });
}

for (const options of [{ maxAttemptsPerRequest: 1 }, { maxRetryBufferBytes: 100_000 }]) {
  test(`negotiated cloud honors the edge limit: ${Object.keys(options)[0]}`, TIMEOUT, async t => {
    const h = await pools(t, { script: ['ok', '502', 'ok'], macRetry: options });
    await warmUp(h);
    const out = await turn(h.port, { body: bigBody(265_000, true), session: 'new-session' });
    assert.equal(h.offers[1].length, 2);
    assert.equal(out.status, 502);
    assert.equal(out.headers.get(REPLAY_HEADER), null);
    assert.equal(h.hits.length, 2);
    await released(h);
  });
}


test('a timeout on the alternate cannot cause a second send to that account', TIMEOUT, async t => {
  const h = await pools(t, { script: ['502', { after: 12_000, mode: 'ok' }, 'ok'],
    cloudQueue: { streamForwardGraceMs: 20_000 }, macQueue: { streamForwardGraceMs: 20_000 } });
  assert.ok(Buffer.byteLength(BODY) >= 250_000);
  assert.equal(__serverTest.ttfbKnobs().UPSTREAM_TTFB_MS, 5000);
  let out;
  const lines = await captureLog(async () => { out = await turn(h.port); });
  assert.equal(h.hits.length, 2, 'one failed account, one timed-out alternate');
  assert.deepEqual(h.optIns, ['1', 'spent']);
  assert.ok(h.upstreamHeaders.every(headers => !(REPLAY_HEADER in headers)));
  assert.notEqual(h.hits[0], h.hits[1]);
  assert.equal(out.status, 503);
  assert.match(out.text, /connection_unavailable/);
  assert.ok(lines.some(l => l.includes('(UPSTREAM_TTFB)') && l.endsWith('→ surfaced')));
  assert.equal(out.headers.get(REPLAY_HEADER), null);
  await released(h);
});

test('a private replay needs an authenticated one-hop pin and a spent Messages request', TIMEOUT, async t => {
  const h = await pools(t, { script: ['ok'] });
  const headers = { ...ALL, 'x-api-key': 'mp-edge', 'x-maxpool-hops': '1', 'x-maxpool-pin-account': ROWS[0], [REPLAY_HEADER]: 'spent' };
  for (const [extra, status, body = BODY] of [
    [{ 'x-api-key': 'not-the-link' }, 401], [{ 'x-maxpool-hops': '0' }, 401], [{ 'x-maxpool-hops': '2' }, 508],
    [{ 'x-maxpool-pin-account': '' }, 400], [{ [REPLAY_HEADER]: '1' }, 400], [{}, 400, '{}'],
  ]) {
    const r = await fetch(`http://127.0.0.1:${h.cloudPort}${REPLAY_PATH}?beta=true`, {
      method: 'POST', headers: { ...headers, ...extra }, body,
    });
    await r.text();
    assert.equal(r.status, status);
  }
  assert.equal(h.hits.length, 0);
  await released(h);
});

for (const legacy of [true, false]) {
  test(`a Codex replay across links ${legacy ? 'never executes on a legacy worker' : 'answers once on an upgraded worker'}`, TIMEOUT, async t => {
    const queue = { streamForwardGraceMs: 20_000 };
    const [original, alternate] = ROWS;
    const h = await pools(t, { accounts: [original], script: ['ok', '502'], macQueue: queue, cloudQueue: queue });
    const before = await warmUp(h);
    const slowMs = 12_000;
    if (legacy) {
      const { UPSTREAM_TTFB_MS, BIG_PROMPT_BYTES } = __serverTest.ttfbKnobs();
      assert.ok(Buffer.byteLength(BODY) >= BIG_PROMPT_BYTES && UPSTREAM_TTFB_MS < slowMs,
        'the legacy script makes an ordinary Messages request eligible for a real first-byte retry');
    }
    const peer = await pools(t, { accounts: [alternate], cloudQueue: queue,
      script: legacy ? [{ after: slowMs, mode: 'ok' }, 'ok'] : ['ok'],
      gate: legacy ? (req, res) => {
        if (req.method === 'POST' && req.url.split('?', 1)[0] === REPLAY_PATH) {
          // v1.24.144's native peer router rejects unknown operations before dispatch.
          req.resume();
          res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: { message: 'Unknown native Codex operation.', type: 'not_found', code: 'not_found' } }));
          return true;
        }
        // Ordinary Messages ignores spent on the old worker. Let its real handler
        // hit a first-byte timeout and retry the same account if the edge uses this path.
        if (req.headers[REPLAY_HEADER] === 'spent') delete req.headers[REPLAY_HEADER];
        return false;
      } : undefined,
    });
    const originalLink = h.mac.poolLinks[0];
    const peerLink = new PoolLink({ name: 'alternate', url: `http://127.0.0.1:${peer.cloudPort}`, key: 'mp-edge' });
    await peerLink.poll();
    h.mac.setPoolLinks([originalLink, peerLink]);
    assert.equal(mirror(h.mac, original)?.remote.link, originalLink);
    assert.equal(mirror(h.mac, alternate)?.remote.link, peerLink);

    let out;
    const lines = await captureLog(async () => { out = await turn(h.port); });
    // Check upstream hits first: an ordinary Messages replay to the old worker can
    // send twice, even though the edge issued only one HTTP request to that worker.
    assert.deepEqual(peer.hits, legacy ? [] : [alternate], 'the alternate must not exceed its replay budget');
    assert.deepEqual(h.hits.slice(before), [original], 'only the original account hits Codex on the first link');
    assert.deepEqual(h.paths, ['/v1/messages', '/v1/messages'], 'warm-up and original attempt use ordinary Messages');
    assert.deepEqual(h.seen, [original, original], 'the 502 came from the warm pin');
    assert.equal(moves(lines, 'remote-502'), 1, 'the real upstream 502 moved the turn once');
    assert.deepEqual(h.optIns, ['1', '1']);
    assert.deepEqual(peer.paths, [REPLAY_PATH], 'exactly one alternate send, only on the reserved path');
    assert.deepEqual(peer.seen, [alternate]);
    assert.deepEqual(peer.optIns, ['spent']);
    assert.deepEqual(peer.offers, [[]], 'the replay remains a single pin');
    assert.deepEqual(lines.filter(line => line.includes('codex_502_recovery ')),
      [`[Maxpool] codex_502_recovery ${legacy ? 'not_completed' : 'completed'}`]);
    if (legacy) {
      assert.equal(out.status, 502);
      assert.match(out.text, /Upstream returned 502/);
      assert.equal(JSON.parse(out.text).error.type, 'overloaded_error');
      assert.doesNotMatch(out.text, /event: message_start|event: message_stop|codex-fixture-answer/);
    } else {
      answeredOnce({ ...h, hits: [...h.hits.slice(before), ...peer.hits],
        upstreamHeaders: [...h.upstreamHeaders, ...peer.upstreamHeaders] }, out);
    }
    assert.equal(out.headers.get(REPLAY_HEADER), null);
    await Promise.all([released(h), released(peer)]);
  });
}

for (const [label, first] of [['after a cloud ping', { after: 500, mode: '502' }], ['after a 503', 'unavailable']]) {
  test(`cloud retains its negotiated recovery budget ${label}`, TIMEOUT, async t => {
    const committed = first !== 'unavailable';
    const h = await pools(t, { accounts: [...ROWS, 'codex c'],
      script: ['ok', first, '502', 'ok'], cloudQueue: { streamForwardGraceMs: committed ? 30 : 10_000 } });
    await warmUp(h);
    const out = await turn(h.port, { body: bigBody(275_000, true), session: 'fresh-committed' });
    assert.equal(h.offers[1].length, 3);
    assert.equal(h.seen.length, 2, 'one warm-up, one edge request with no edge replay');
    assert.equal(h.hits.length, 4, 'one warm-up, then exactly three sends');
    assert.deepEqual(new Set(h.hits.slice(1)), new Set(h.offers[1]), 'cloud uses each offered account once');
    assert.equal(out.text.includes('event: ping'), committed);
    assert.equal(count(out.text, ANSWER), 1);
    assert.equal(count(out.text, 'event: message_stop'), 1);
    assert.doesNotMatch(out.text, /event: error/);
    await released(h);
  });
}
