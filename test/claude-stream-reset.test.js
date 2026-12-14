import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { HOP_HEADER, PoolLink } from '../src/pool-link.js';
import { PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER } from '../src/per-person-routing.js';
import { claude } from './affinity-fixture.js';
import { bootLink, close, listen, postTurn, remotePool } from './link-fixture.js';

const MODEL = 'claude-opus-5-5';
const NAMES = ['fixture-a', 'fixture-b'];
const LINK_KEY = 'fixture-link-key';
const SSE = { 'content-type': 'text/event-stream' };
const queue = { enabled: false, streamForwardGraceMs: 15_000 };
const options = { timeout: 10_000 };
const failedId = 'msg_fixture_failed';
const streamEvent = (type, fields = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const messageStart = (id) => streamEvent('message_start', { message: {
  id, type: 'message', role: 'assistant', model: MODEL, content: [],
  stop_reason: null, stop_sequence: null, usage: { input_tokens: id === failedId ? 108 : 8, output_tokens: 1 },
} });
const start = (index, content_block) => streamEvent('content_block_start', { index, content_block });
const delta = (index, value) => streamEvent('content_block_delta', { index, delta: value });
const stop = (index) => streamEvent('content_block_stop', { index });
const thinkingStart = start(0, { type: 'thinking', thinking: '' });
const signedEmptyThinking = (signature) => thinkingStart
  + delta(0, { type: 'signature_delta', signature }) + stop(0);
const failedPrefix = messageStart(failedId) + signedEmptyThinking('Zml4dHVyZS1mYWlsZWQ=');
const textBlock = (index, text) => start(index, { type: 'text', text: '' })
  + delta(index, { type: 'text_delta', text });
const finish = (index) => stop(index)
  + streamEvent('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } })
  + streamEvent('message_stop');
const cleanReply = messageStart('msg_fixture_clean') + textBlock(0, 'Clean reply') + finish(0);
const originalReply = messageStart('msg_fixture_original') + signedEmptyThinking('Zml4dHVyZS1vcmlnaW5hbA==')
  + textBlock(1, 'Original reply: café') + finish(1);
const requestBody = (tools) => JSON.stringify({
  model: MODEL, stream: true, max_tokens: 2048, thinking: { type: 'adaptive' },
  messages: [{ role: 'user', content: 'Synthetic turn' }], ...(tools ? { tools } : {}),
});
const url = (port) => `http://127.0.0.1:${port}`;

async function boot(t, { prefix, linked = false, onPrefix, partialThenCutSecond } = {}) {
  const cleanup = [];
  t.after(async () => { for (const fn of cleanup.reverse()) await fn(); });
  const origins = new Set();
  async function open(server) {
    const port = await listen(server);
    origins.add(url(port));
    cleanup.push(() => close(server));
    return port;
  }

  const calls = [];
  const reset = { status: null, contentType: null, bytes: [], fired: false, readRejected: false };
  let cutSocket, finishStream;
  let upstreamUrl;
  // Observe the proxy's actual reader, without fetching a second copy, consuming ahead,
  // or substituting a response. Only cut the socket after the proxy has read the prefix.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const target = new URL(input);
    assert.ok(origins.has(target.origin), 'fixture fetches must stay on its loopback servers');
    const response = await realFetch(input, init);
    if (target.origin !== upstreamUrl || response.headers.get('x-fixture-reset') !== '1') return response;
    if (partialThenCutSecond && reset.status != null) return response;   // observe only the marked (second) response
    reset.status = response.status;
    reset.contentType = response.headers.get('content-type');
    const getReader = response.body.getReader.bind(response.body);
    response.body.getReader = (...args) => {
      const reader = getReader(...args);
      const read = reader.read.bind(reader);
      reader.read = async () => {
        try {
          const result = await read();
          if (result.value) {
            reset.bytes.push(Buffer.from(result.value));
            if (Buffer.concat(reset.bytes).length >= Buffer.byteLength(prefix)) {
              onPrefix?.();
              if (!onPrefix) cutSocket();
            }
          }
          return result;
        } catch (error) {
          reset.readRejected = true;
          throw error;
        }
      };
      return reader;
    };
    return response;
  });

  const upstreamPort = await open(http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (partialThenCutSecond && calls.length === 1) {
      // A real answer begins, then the upstream closes mid-reply without finishing it.
      res.writeHead(200, SSE);
      res.write(messageStart('msg_fixture_partial') + textBlock(0, 'A real beginning'));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    if (partialThenCutSecond && calls.length === 2) {
      const socket = req.socket;
      finishStream = tail => res.end(tail);
      cutSocket = () => {
        setTimeout(() => { reset.fired = true; socket.destroy(); }, 30);
      };
      res.once('close', () => clearTimeout());
      res.writeHead(200, { ...SSE, 'x-fixture-reset': '1' });
      res.flushHeaders();
      res.write(prefix);
      return;
    }
    if (prefix !== undefined && calls.length === 1) {
      const socket = req.socket;
      finishStream = tail => res.end(tail);
      let timer;
      cutSocket = () => {
        timer ??= setTimeout(() => {
          reset.fired = true;
          socket.destroy();
        }, 30);
      };
      res.once('close', () => clearTimeout(timer));
      res.writeHead(200, { ...SSE, 'x-fixture-reset': '1' });
      res.flushHeaders();
      res.write(prefix);
      return;
    }
    res.writeHead(200, SSE);
    res.end(prefix === undefined ? originalReply : cleanReply);
  }));
  upstreamUrl = url(upstreamPort);
  const accounts = NAMES.map((name) => ({ ...claude(name), accessToken: `token-${name}`, upstream: upstreamUrl }));
  const manager = new AccountManager(accounts, 0.9, { routingMode: 'balance' });
  const capacity = [];
  const accrue = manager.accrueCapacity.bind(manager);
  t.mock.method(manager, 'accrueCapacity', (index, usage) => {
    capacity.push(usage.input);
    return accrue(index, usage);
  });
  const cloud = createProxyServer(manager, {
    proxy: linked ? { clients: [{ name: 'fixture-relay', key: LINK_KEY }] } : { apiKey: 'tc-test' },
    upstream: upstreamUrl, queue, routing: { perPerson: { enabled: linked } },
  });
  const hops = [];
  cloud.prependListener('request', (req) => {
    if (req.method === 'POST' && req.url === '/v1/messages') hops.push(req.headers);
  });
  const cloudPort = await open(cloud);
  let port = cloudPort;
  if (linked) {
    const macManager = new AccountManager([], 0.9, { routingMode: 'balance' });
    const link = new PoolLink({ name: 'fixture-cloud', url: url(cloudPort), key: LINK_KEY });
    // Negotiate on the first turn so the cloud can use either account. A bare or warm
    // pin would constrain cloud failover and test a different failure path.
    __serverTest.linkPerPersonCapable.set(url(cloudPort), true);
    cleanup.push(() => {
      macManager.setPoolLinks([]);
      __serverTest.linkPerPersonCapable.delete(url(cloudPort));
      __serverTest.linkGzipCapable.delete(url(cloudPort));
    });
    await link.poll();
    macManager.setPoolLinks([link]);
    port = await open(createProxyServer(macManager, {
      proxy: { apiKey: 'tc-test' }, upstream: upstreamUrl, queue, routing: { perPerson: { enabled: true } },
    }));
  }
  // Cut the upstream of the FIRST request once the proxy has read its prefix and the
  // test says so (the upstream handler above assigns cutSocket when that request arrives).
  const cut = () => { assert.equal(typeof cutSocket, 'function', 'the first upstream request has arrived'); cutSocket(); };
  return { port, calls, hops, reset, capacity, manager, finishStream: tail => finishStream(tail), cut };
}

const post = (fixture, tools) => postTurn(fixture.port, requestBody(tools), { signal: AbortSignal.timeout(8_000) });

function assertBodyReset(fixture, prefix) {
  assert.equal(fixture.reset.status, 200, 'the proxy got upstream headers before the reset');
  assert.match(fixture.reset.contentType, /^text\/event-stream/);
  assert.deepEqual(Buffer.concat(fixture.reset.bytes), Buffer.from(prefix), 'the proxy read the full failed prefix');
  assert.equal(fixture.reset.fired, true, 'the upstream destroyed the socket');
  assert.equal(fixture.reset.readRejected, true, 'the proxy saw a body read failure, not a clean EOF');
}

for (const linked of [false, true]) {
  test(`${linked ? 'linked' : 'direct'}: reset after empty signed thinking retries with one clean reply`, options, async (t) => {
    const fixture = await boot(t, { prefix: failedPrefix, linked });
    const reply = await post(fixture);
    assertBodyReset(fixture, failedPrefix);
    assert.equal(fixture.calls.length, 2);
    assert.deepEqual(fixture.capacity, [108, 8], 'neither lose nor carry over abandoned input usage');
    assert.ok(fixture.manager.accounts.every(a => a.inFlight === 0));
    for (const body of fixture.calls) {
      assert.deepEqual(body, JSON.parse(requestBody()), 'the original stateless turn was sent');
    }
    if (linked) {
      assert.equal(fixture.hops.length, 1, 'the cloud recovered without another linked POST');
      const [headers] = fixture.hops;
      assert.equal(headers[HOP_HEADER], '1');
      assert.ok(NAMES.includes(headers['x-maxpool-pin-account']));
      assert.deepEqual(headers[PIN_ELIGIBLE_HEADER]?.split(',').sort(), NAMES);
      assert.equal(headers[PIN_WARM_HEADER], undefined);
    }
    assert.equal(reply.status, 200, reply.text);
    const text = linked ? reply.text.replace(/^event: ping\ndata: [^\n]*\n\n/gm, '') : reply.text;
    assert.equal(text, cleanReply, 'only the clean reply reaches the client');
  });
}

test('direct: a completed stream preserves all original bytes, including empty signed thinking', options, async (t) => {
  const fixture = await boot(t);
  const reply = await post(fixture);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(fixture.calls.length, 1);
  assert.equal(reply.text, originalReply);
});

const clientTool = { name: 'fixture_tool', input_schema: { type: 'object', properties: {} } };
const serverTool = { type: 'web_search_20250305', name: 'web_search' };
const unsafe = [
  ['unknown event', failedPrefix + streamEvent('fixture_unknown')],
  ['wrong index', messageStart(failedId) + thinkingStart + stop(1)],
  ['oversized prefix', messageStart(failedId) + signedEmptyThinking('x'.repeat(65_536))],
  ['text', failedPrefix + textBlock(1, 'Partial reply')],
  ['nonempty thinking', messageStart(failedId) + thinkingStart + delta(0, { type: 'thinking_delta', thinking: 'Partial thought' })],
  ['client tool use', failedPrefix + start(1, { type: 'tool_use', id: 'toolu_fixture', name: clientTool.name, input: {} }), [clientTool]],
  ['partial content frame', failedPrefix + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":'],
  ['unknown content block', failedPrefix + start(1, { type: 'fixture_unknown', content: 'unknown payload' })],
  ['request with a server tool', failedPrefix, [serverTool]],
];

for (const linked of [false, true]) {
  for (const [label, prefix, tools] of unsafe) {
    test(`${linked ? 'linked' : 'direct'}: reset with ${label} reports interruption without replay`, options, async (t) => {
      const fixture = await boot(t, { prefix, linked });
      const reply = await post(fixture, tools);
      assertBodyReset(fixture, prefix);
      assert.equal(fixture.calls.length, 1);
      assert.equal(fixture.hops.length, 1, 'no independent relay replay');
      if (tools) assert.deepEqual(fixture.calls[0].tools, tools);
      assert.doesNotMatch(reply.text, /msg_fixture_clean/);
      const frame = /(?:^|\n\n)event: error\ndata: ([^\n]+)\n\n/.exec(reply.text);
      if (!frame) assert.ok(reply.status >= 400, reply.text);
      const error = JSON.parse(frame ? frame[1] : reply.text);
      assert.equal(error.type, 'error');
      assert.match(error.error?.message, /interrupt/i);
      assert.doesNotMatch(error.error.message, /every account/i);
    });
  }
}

test('client cancellation during the empty prefix releases the lease without replay', options, async t => {
  const controller = new AbortController();
  const fixture = await boot(t, { prefix: failedPrefix, onPrefix: () => controller.abort() });
  await assert.rejects(postTurn(fixture.port, requestBody(), { signal: controller.signal }), { name: 'AbortError' });
  for (let i = 0; i < 100 && fixture.manager.accounts.some(a => a.inFlight); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(fixture.manager.accounts.every(a => a.inFlight === 0));
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(Buffer.concat(fixture.reset.bytes), Buffer.from(failedPrefix));
});

test('silence releases the prefix at the deadline and retains the pending read', { timeout: 35_000 }, async t => {
  let receivedAt;
  const fixture = await boot(t, { prefix: failedPrefix, onPrefix: () => { receivedAt = Date.now(); } });
  const response = await fetch(url(fixture.port) + '/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
    body: requestBody(), signal: AbortSignal.timeout(30_000),
  });
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes(failedId)) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    text += Buffer.from(value).toString();
  }
  const elapsed = Date.now() - receivedAt;
  assert.ok(elapsed >= 19_500 && elapsed < 26_000, `prefix released after ${elapsed} ms`);
  const tail = textBlock(1, 'Still here') + finish(1);
  fixture.finishStream(tail);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString();
  }
  assert.equal(text, failedPrefix + tail);
  assert.equal(fixture.calls.length, 1);
});

// Empty startup events flushed at the end of the silent hold are not a reply. Once
// they are sent the turn cannot be retried (bytes have left), so what the client can
// honestly get is the right message: a drop BEFORE the reply started, never an
// interruption. Before the hold ends the same drop is retried (the case above).
test('direct: a drop after only the empty startup events is a drop before the reply, not an interruption', { timeout: 35_000 }, async t => {
  let prefixReadAt = null;
  let prefixRead = null;
  const read = new Promise(resolve => { prefixRead = resolve; });
  const fixture = await boot(t, { prefix: failedPrefix, onPrefix: () => { prefixReadAt = Date.now(); prefixRead(); } });
  const response = await fetch(url(fixture.port) + '/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
    body: requestBody(), signal: AbortSignal.timeout(33_000),
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  let text = '';
  const received = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += Buffer.from(value).toString();
    }
  })();
  await Promise.race([read, new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('the proxy never read the prefix')), 8_000).unref?.(); })]);
  // The proxy holds the empty prefix for 20 s, then writes it. Cut the upstream once
  // that hold has certainly ended: only the empty startup events have reached the client.
  await new Promise(resolve => setTimeout(resolve, Math.max(0, prefixReadAt + 20_600 - Date.now())));
  fixture.cut();
  await received;
  assert.equal(fixture.reset.fired, true, 'the upstream was really cut');
  assert.equal(fixture.calls.length, 1, 'bytes have left: the turn is not replayed');
  assert.match(text, /The connection dropped before the reply started/, text.slice(0, 300));
  assert.doesNotMatch(text, /The reply was interrupted/, 'no answer was shown, so nothing was interrupted');
  assert.doesNotMatch(text, /every account/i);
  assert.doesNotMatch(text, /msg_fixture_clean/);
});

// An attempt is judged on what IT delivered. The first attempt below really was
// interrupted after answer text reached the client; that is the only error, since bytes
// have left and nothing may be replayed. The mark must never outlive its attempt.
test('direct: real answer text then a drop is an interruption, and is never replayed', options, async t => {
  const fixture = await boot(t, { prefix: failedPrefix, partialThenCutSecond: true });
  const reply = await post(fixture);
  assert.equal(fixture.calls.length, 1, 'an attempt that delivered answer text is never replayed');
  assert.match(reply.text, /A real beginning/, 'the client keeps the answer text it was shown');
  assert.match(reply.text, /The reply was interrupted/, 'and is told the reply was interrupted');
  assert.doesNotMatch(reply.text, /every account/i);
});

test('linked: a transport failure before delivery is not reported as capacity', options, async t => {
  const accounts = [{ name: 'fixture-only', type: 'oauth', accountUuid: 'fixture-uuid', enabled: true,
    status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 } }];
  const remote = remotePool(() => ({ status: 503, body: { type: 'error', error: {
    type: 'connection_unavailable', message: 'connection lost',
  } } }), { accounts });
  const relay = await bootLink(remote, queue);
  t.after(relay.cleanup);
  const result = await post(relay);
  assert.equal(remote.hits.length, 1);
  assert.equal(result.status, 503);
  assert.equal(JSON.parse(result.text).error.type, 'connection_unavailable');
  assert.doesNotMatch(result.text, /capacity|fixture-only/);
});
