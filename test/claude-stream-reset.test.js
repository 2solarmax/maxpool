import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { HOP_HEADER, PoolLink } from '../src/pool-link.js';
import { PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER } from '../src/per-person-routing.js';
import { claude } from './affinity-fixture.js';
import { close, listen, postTurn } from './link-fixture.js';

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
  stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 1 },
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

async function boot(t, { prefix, linked = false } = {}) {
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
  let cutSocket;
  let upstreamUrl;
  // Observe the proxy's actual reader, without fetching a second copy, consuming ahead,
  // or substituting a response. Only cut the socket after the proxy has read the prefix.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const target = new URL(input);
    assert.ok(origins.has(target.origin), 'fixture fetches must stay on its loopback servers');
    const response = await realFetch(input, init);
    if (target.origin !== upstreamUrl || response.headers.get('x-fixture-reset') !== '1') return response;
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
            if (Buffer.concat(reset.bytes).length >= Buffer.byteLength(prefix)) cutSocket();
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
    if (prefix !== undefined && calls.length === 1) {
      const socket = req.socket;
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
  return { port, calls, hops, reset };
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
