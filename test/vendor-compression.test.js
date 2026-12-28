// Request bodies compressed on the way to the model vendors (2026-12-28). A cloud pool sent
// every conversation, re-sent in full each turn, uncompressed over billed internet traffic.
// The real vendor addresses are used (compression is keyed to them); only the last step, the
// fetch, is pointed at a recording server here.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { fetchVendor, vendorUploadLines, __compressionTest } from '../src/request-compression.js';
import { listen, close, captureLog } from './link-fixture.js';

const { compressors, plainUntil, totals } = __compressionTest;
const TIMEOUT = { timeout: 30_000 };
const NO_ZSTD = compressors.zstd ? false : 'this Node has no zstd';
const VENDOR_HOSTS = ['https://api.anthropic.com', 'https://chatgpt.com', 'https://api.z.ai'];
const CODEX = '/maxpool/codex/v1';

beforeEach(() => __compressionTest.reset());

const until = async (cond, what) => {
  const end = Date.now() + 10_000;
  while (!await cond()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
};
/** Put `value` in place of a compressor for one test. */
function swap(t, name, value) {
  const original = compressors[name];
  t.after(() => { if (original) compressors[name] = original; else delete compressors[name]; });
  if (value) compressors[name] = value(original); else delete compressors[name];
}

const claude = (name = 'a') => ({ name, type: 'oauth', accountUuid: `U-${name}`, accessToken: `grant-${name}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const glm = { name: 'glm', type: 'provider', provider: 'zai', authToken: 'grant-glm', upstream: 'https://api.z.ai/api/anthropic' };
const codex = { name: 'gpt', type: 'oauth', provider: 'codex', codexAuth: 'native', accountUuid: 'U-gpt',
  organizationUuid: 'W-gpt', codexAccountId: 'W-gpt', accessToken: 'grant-gpt', codexModels: [{ slug: 'gpt-6.2-sol' }] };

const OK = { status: 200, type: 'text/event-stream', body: 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","model":"claude-opus-5-5"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' };
const CODEX_OK = { status: 200, type: 'text/event-stream', body: [
  { type: 'response.created', response: { id: 'resp_1', model: 'gpt-6.2-sol' } },
  { type: 'response.output_text.delta', item_id: 'i', delta: 'done' },
  { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 10, output_tokens: 3 } } },
].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('') };
const refusal = (status, message) => ({ status, type: 'application/json', body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }) });

const unpack = { gzip: zlib.gunzipSync, zstd: zlib.zstdDecompressSync };

/** A pool in front of a recording vendor. `answer(request, nth, res)` returns {status, type,
 *  body}, or null when it wrote the response itself. */
async function boot(t, { accounts = [claude()], config = {}, answer = () => OK } = {}) {
  const seen = [];
  const vendor = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const encoding = req.headers['content-encoding'] || null;
    const hit = { url: req.url, headers: req.headers, encoding, raw, text: (unpack[encoding]?.(raw) ?? raw).toString('utf8') };
    seen.push(hit);
    const out = answer(hit, seen.length, res);
    if (!out) return;
    res.writeHead(out.status, { 'content-type': out.type, ...out.headers });
    res.end(out.body);
  });
  const vendorPort = await listen(vendor);
  const realFetch = globalThis.fetch;
  const toVendor = (url, init) => {
    const host = VENDOR_HOSTS.find(h => String(url).startsWith(h + '/'));
    return realFetch(host ? `http://127.0.0.1:${vendorPort}${String(url).slice(host.length)}` : url, init);
  };
  globalThis.fetch = toVendor;
  const am = new AccountManager(accounts, 0.9);
  const pool = createProxyServer(am, { proxy: { apiKey: 'pool-key' }, upstream: 'https://api.anthropic.com', queue: { enabled: false }, ...config });
  const port = await listen(pool);
  t.after(async () => { globalThis.fetch = realFetch; await close(pool); await close(vendor); });
  const post = async (body, { headers = {}, path = '/v1/messages?beta=true', signal } = {}) => {
    const r = await realFetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', signal, body,
      headers: { 'content-type': 'application/json', 'x-api-key': 'pool-key', authorization: 'Bearer pool-key', ...headers } });
    return { status: r.status, headers: r.headers, text: await r.text() };
  };
  const uploads = async () => (await (await realFetch(`http://127.0.0.1:${port}/maxpool/status`, { headers: { 'x-api-key': 'pool-key' } })).json()).vendorUploads.vendors;
  return { am, seen, port, post, uploads, realFetch };
}

const PROSE = 'The pool forwards each turn with the whole conversation in it. ';
/** A Messages body of exactly `bytes` bytes. */
function turn(bytes = 200_000, extra = {}) {
  const make = text => JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 8, ...extra, messages: [{ role: 'user', content: text }] });
  const room = bytes - make('').length;
  return make(PROSE.repeat(Math.ceil(room / PROSE.length)).slice(0, room));
}
const codexTurn = (bytes = 200_000) => JSON.stringify({ model: 'gpt-6.2-sol', store: false, stream: true, input: [{ role: 'user', content: PROSE.repeat(Math.ceil(bytes / PROSE.length)) }] });

// ── what each vendor gets by default ────────────────────────────────────────────────────

test('Anthropic gets a large turn as gzip: same content, same headers, same answer, bytes counted', TIMEOUT, async t => {
  const h = await boot(t);
  const plain = turn();
  const r = await h.post(plain, { headers: { 'anthropic-beta': 'beta-one,beta-two', 'x-client-request-id': 'req-7' } });
  assert.deepEqual([r.status, r.text], [200, OK.body]);
  assert.equal(h.seen.length, 1);
  const [sent] = h.seen;
  assert.equal(sent.encoding, 'gzip');
  assert.equal(sent.text, plain);
  assert.equal(Number(sent.headers['content-length']), sent.raw.length);
  assert.deepEqual([sent.url, sent.headers['anthropic-beta'], sent.headers['x-client-request-id'], sent.headers.authorization],
    ['/v1/messages?beta=true', 'beta-one,beta-two', 'req-7', 'Bearer grant-a']);
  const { anthropic } = await h.uploads();
  assert.deepEqual(anthropic, { encoding: 'gzip', plainUntil: null, requests: 1, compressed: 1,
    bytesBefore: plain.length, bytesAfter: sent.raw.length, refused: 0 });
});

test('a native Codex turn goes to the ChatGPT backend as zstd; its other operations stay plain', { ...TIMEOUT, skip: NO_ZSTD }, async t => {
  const h = await boot(t, { accounts: [codex], answer: hit => hit.url.endsWith('/responses') ? CODEX_OK : { status: 200, type: 'application/json', body: '{"output":[{"type":"compaction"}]}' } });
  const plain = codexTurn();
  const r = await h.post(plain, { path: `${CODEX}/responses`, headers: { 'thread-id': 'thread-1' } });
  assert.deepEqual([r.status, r.text], [200, CODEX_OK.body]);
  assert.equal((await h.post(plain, { path: `${CODEX}/responses/compact`, headers: { 'thread-id': 'thread-1' } })).status, 200);
  assert.deepEqual(h.seen.map(s => [s.url, s.encoding]), [['/backend-api/codex/responses', 'zstd'], ['/backend-api/codex/responses/compact', null]]);
  assert.deepEqual(h.seen.map(s => s.text), [plain, plain]);
});

test('a Claude turn served by ChatGPT goes there as zstd too', { ...TIMEOUT, skip: NO_ZSTD }, async t => {
  const h = await boot(t, { accounts: [codex], answer: () => CODEX_OK });
  const r = await h.post(turn(200_000, { model: 'claude-sonnet-5-2' }), { headers: { 'x-maxpool-profile': 'all' } });
  assert.equal(r.status, 200);
  assert.match(r.text, /"text":"done"/);
  assert.deepEqual(h.seen.map(s => [s.url, s.encoding, s.text.includes(PROSE.repeat(100))]), [['/backend-api/codex/responses', 'zstd', true]]);
});

test('a Node without zstd sends Codex plain, and still gzips to Anthropic', TIMEOUT, async t => {
  swap(t, 'zstd', null);
  const h = await boot(t, { accounts: [codex, claude()], answer: hit => hit.url.includes('codex') ? CODEX_OK : OK });
  const plain = codexTurn();
  assert.equal((await h.post(plain, { path: `${CODEX}/responses` })).status, 200);
  assert.equal((await h.post(turn())).status, 200);
  assert.deepEqual(h.seen.map(s => s.encoding), [null, 'gzip']);
  assert.equal(h.seen[0].text, plain);
  assert.equal((await h.uploads()).codex.encoding, null);
});

test('z.ai stays plain until its setting is switched on', TIMEOUT, async t => {
  const settings = {};
  const h = await boot(t, { accounts: [glm], config: { requestCompression: settings } });
  const send = () => h.post(turn(), { headers: { 'x-maxpool-profile': 'all' } });
  assert.equal((await send()).status, 200);
  settings.zai = 'gzip';
  assert.equal((await send()).status, 200);
  assert.deepEqual(h.seen.map(s => [s.url, s.encoding]), [['/api/anthropic/v1/messages?beta=true', null], ['/api/anthropic/v1/messages?beta=true', 'gzip']]);
  assert.equal(h.seen[1].text, h.seen[0].text);
});

// ── threshold and settings ──────────────────────────────────────────────────────────────

test('the threshold: one byte under 16 KB goes plain, 16 KB is compressed; minBytes moves it', TIMEOUT, async t => {
  const settings = {};
  const h = await boot(t, { config: { requestCompression: settings } });
  await h.post(turn(16 * 1024 - 1));
  await h.post(turn(16 * 1024));
  settings.minBytes = 100_000;
  await h.post(turn(99_999));
  await h.post(turn(100_000));
  assert.deepEqual(h.seen.map(s => s.encoding), [null, 'gzip', null, 'gzip']);
});

test('switched off, for one vendor or for all, bodies go plain; an unknown value reads as off', TIMEOUT, async t => {
  const h = await boot(t);
  await h.post(turn());
  assert.equal(h.seen[0].encoding, 'gzip');
  for (const value of [false, 'off', 0, null, { anthropic: 'off' }, { anthropic: false }, { anthropic: 'gzpi' }]) {
    const off = await boot(t, { config: { requestCompression: value } });
    assert.equal((await off.post(turn())).status, 200);
    assert.deepEqual(off.seen.map(s => s.encoding), [null], JSON.stringify(value));
  }
});

test('a long 400 that is still arriving reaches the client without waiting for its end', TIMEOUT, async t => {
  let finish;
  const h = await boot(t, { answer: (_req, _nth, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.write('x'.repeat(200 * 1024));
    finish = () => res.end();
    return null;
  } });
  const answered = h.post(turn());
  await until(() => finish, 'the vendor call');
  const timer = setTimeout(() => finish(), 5_000);
  const started = Date.now();
  const response = await answered;
  assert.equal(response.status, 400);
  assert.ok(Date.now() - started < 4_000, 'answered only when the vendor ended the body');
  clearTimeout(timer);
  finish();
});

test('a custom upstream is not the vendor: it gets plain bodies', TIMEOUT, async t => {
  const h = await boot(t);
  const other = [];
  const gateway = http.createServer((req, res) => { other.push(req.headers['content-encoding'] || null); req.resume(); res.writeHead(200, { 'content-type': OK.type }); res.end(OK.body); });
  const pool = createProxyServer(new AccountManager([claude()], 0.9), { proxy: { apiKey: 'pool-key' }, upstream: `http://127.0.0.1:${await listen(gateway)}`, queue: { enabled: false } });
  const port = await listen(pool);
  t.after(async () => { await close(pool); await close(gateway); });
  await (await h.realFetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'pool-key' }, body: turn() })).text();
  await h.post(turn());
  assert.deepEqual([other, h.seen.map(s => s.encoding)], [[null], ['gzip']]);
});

// ── refusals ────────────────────────────────────────────────────────────────────────────

const REFUSED = {
  '415': refusal(415, 'Unsupported Media Type'),
  '400 naming the encoding': refusal(400, 'Unsupported content-encoding: gzip'),
  '400 on decompressing': refusal(400, 'Failed to decompress request body'),
  '400, JSON error at the first byte': refusal(400, 'The request body is not valid JSON: unexpected character: line 1 column 1 (char 0)'),
  '400, UTF-8 error at the second byte': { status: 400, type: 'application/json', body: JSON.stringify({ detail: "'utf-8' codec can't decode byte 0x8b in position 1: invalid start byte" }) },
};
for (const [name, answer] of Object.entries(REFUSED)) {
  test(`a refused encoding (${name}) is resent plain once, on the same account, and plain is remembered`, TIMEOUT, async t => {
    const h = await boot(t, { accounts: [claude('a'), claude('b')], answer: hit => hit.encoding ? answer : OK });
    const plain = turn();
    let first;
    const lines = await captureLog(async () => { first = await h.post(plain); });
    assert.deepEqual([first.status, first.text], [200, OK.body]);
    assert.deepEqual(h.seen.map(s => s.encoding), ['gzip', null]);
    assert.equal(h.seen[1].text, plain);
    assert.equal(h.seen[0].headers.authorization, h.seen[1].headers.authorization, 'no other account was asked');
    assert.equal(lines.filter(l => /anthropic refused a gzip request body \(4\d\d\) — resent uncompressed/.test(l)).length, 1);
    assert.equal(lines.some(l => l.includes('attempt failed')), false, 'not a failed attempt of the account');
    assert.deepEqual(h.am.accounts.map(a => [a.failedRequests, a.inFlight]), [[0, 0], [0, 0]]);

    await h.post(plain);
    assert.deepEqual(h.seen.map(s => s.encoding), ['gzip', null, null], 'the next turn goes plain at once');
    const { anthropic } = await h.uploads();
    assert.equal(anthropic.refused, 1);
    assert.equal(anthropic.bytesAfter, h.seen.reduce((n, s) => n + s.raw.length, 0), 'the refused upload is counted too');
    assert.ok(Date.parse(anthropic.plainUntil) > Date.now());

    plainUntil.set('anthropic', Date.now() - 1);   // the hour is over
    await h.post(plain);
    assert.deepEqual(h.seen.slice(3).map(s => s.encoding), ['gzip', null], 'then it is tried again');
  });
}

const ORDINARY = {
  'too long': 'prompt is too long: 1048999 tokens > 1000000 maximum',
  'a JSON error further in': 'The request body is not valid JSON: no low surrogate in string: line 1 column 120 (char 119)',
  'a field that holds the word': "tools.0.name: gzip is an invalid content-encoding name",
  'a field with its own JSON error': 'messages.1.content.0.input: invalid JSON: line 1 column 1 (char 0)',
  'an unknown field called so': 'content_encoding: Extra inputs are not permitted',
};
for (const [name, message] of Object.entries(ORDINARY)) {
  test(`an ordinary 400 to a compressed turn reaches the client unchanged, sent once (${name})`, TIMEOUT, async t => {
    const answer = refusal(400, message);
    const h = await boot(t, { answer: () => answer });
    const r = await h.post(turn());
    assert.equal(r.status, 400);
    assert.deepEqual(JSON.parse(r.text), JSON.parse(answer.body));
    await h.post(turn());
    assert.deepEqual(h.seen.map(s => s.encoding), ['gzip', 'gzip'], 'one request per turn, and compression stays on');
  });
}

test('a refusal the plain body gets as well was not about the encoding: the client sees it, compression stays on', TIMEOUT, async t => {
  const h = await boot(t, { answer: () => REFUSED['415'] });
  const r = await h.post(turn());
  assert.deepEqual([r.status, JSON.parse(r.text)], [415, JSON.parse(REFUSED['415'].body)]);
  assert.deepEqual(h.seen.map(s => s.encoding), ['gzip', null]);
  assert.equal((await h.uploads()).anthropic.plainUntil, null);
});

test('a compressed turn the vendor may have started is never resent plain', TIMEOUT, async t => {
  for (const answer of [() => refusal(500, 'could not decompress'), () => refusal(529, 'Overloaded'), () => refusal(413, 'too large'),
    (_hit, _n, res) => { res.destroy(); return null; }]) {
    const h = await boot(t, { answer });
    assert.ok((await h.post(turn())).status >= 400);
    assert.ok(h.seen.length >= 1);
    assert.deepEqual([...new Set(h.seen.map(s => s.encoding))], ['gzip']);
    assert.equal((await h.uploads()).anthropic.refused, 0);
  }
});

test('Codex: a refused zstd body is resent plain, an ordinary 400 is not', { ...TIMEOUT, skip: NO_ZSTD }, async t => {
  const wrongModel = { status: 400, type: 'application/json', body: '{"error":{"message":"Invalid value: gpt","code":"invalid_value"}}' };
  let refuse = true;
  const h = await boot(t, { accounts: [codex], answer: hit => refuse ? (hit.encoding ? { status: 415, type: 'application/json', body: '{"detail":"Unsupported Media Type"}' } : CODEX_OK) : wrongModel });
  const send = () => h.post(codexTurn(), { path: `${CODEX}/responses`, headers: { 'thread-id': 'thread-2' } });
  assert.deepEqual([(await send()).status, h.seen.map(s => s.encoding)], [200, ['zstd', null]]);
  plainUntil.clear();
  refuse = false;
  const r = await send();
  assert.deepEqual([r.status, r.text], [400, wrongModel.body]);
  assert.deepEqual(h.seen.slice(2).map(s => s.encoding), ['zstd']);
});

// ── streaming, a leaving client, passing the client's own gzip on ───────────────────────

test('a streaming answer reaches the client event by event, after a plain resend too', TIMEOUT, async t => {
  let finish;
  // With text in it: the pool holds a Claude answer back until its first content event.
  const first = OK.body.slice(0, OK.body.indexOf('event: message_stop'))
    + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Hel"}}\n\n';
  const rest = OK.body.slice(OK.body.indexOf('event: message_stop'));
  const h = await boot(t, { answer: (hit, n, res) => {
    if (n === 2) return REFUSED['415'];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(first);
    finish = () => res.end(rest);
    return null;
  } });
  for (const encodings of [['gzip'], ['gzip', 'gzip', null]]) {
    const r = await h.realFetch(`http://127.0.0.1:${h.port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'pool-key' }, body: turn() });
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let got = '';
    while (!got.includes('Hel')) {
      const part = await reader.read();
      assert.equal(part.done, false, `the answer ended early: ${got}`);
      got += decoder.decode(part.value, { stream: true });
    }
    assert.ok(!got.includes('message_stop'), 'the first event came while the vendor was still answering');
    finish();
    for (let part = await reader.read(); !part.done; part = await reader.read()) got += decoder.decode(part.value, { stream: true });
    assert.equal(got, first + rest);
    assert.deepEqual(h.seen.map(s => s.encoding), encodings);
  }
});

test('a client that leaves while its turn is being compressed: nothing is sent, the account is free again', TIMEOUT, async t => {
  let release;
  let compressing = false;
  swap(t, 'gzip', original => async (...args) => { compressing = true; await new Promise(r => { release = r; }); return original(...args); });
  const h = await boot(t);
  const leaving = new AbortController();
  const gone = assert.rejects(h.post(turn(), { signal: leaving.signal }));
  await until(() => compressing, 'the compression to start');
  assert.equal(h.am.accounts[0].inFlight, 1);
  leaving.abort();
  await gone;
  await new Promise(r => setTimeout(r, 100));   // the pool sees the closed socket
  release();
  await until(() => h.am.accounts[0].inFlight === 0, 'the account to be released');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(h.seen.length, 0);
  assert.equal(h.am.accounts[0].failedRequests, 0);
  assert.equal((await h.uploads()).anthropic.requests, 0, 'and nothing is counted as sent');
});

test('a gzip body from the client goes on byte for byte when unchanged, and is compressed anew when rewritten', TIMEOUT, async t => {
  let runs = 0;
  swap(t, 'gzip', original => (...args) => { runs++; return original(...args); });
  const h = await boot(t);
  const plain = turn();
  const own = zlib.gzipSync(plain, { level: 9 });
  assert.equal((await h.post(own, { headers: { 'content-encoding': 'gzip' } })).status, 200);
  assert.equal(runs, 0);
  assert.ok(h.seen[0].raw.equals(own));
  assert.equal(h.seen[0].encoding, 'gzip');

  // Claude Code's metadata.user_id is rewritten per account, so the client's bytes no longer hold it.
  const claudeCode = turn(200_000, { metadata: { user_id: JSON.stringify({ device_id: 'INSTALL-A', account_uuid: '', session_id: 's' }) } });
  assert.equal((await h.post(zlib.gzipSync(claudeCode), { headers: { 'content-encoding': 'gzip' } })).status, 200);
  assert.equal(runs, 1);
  assert.equal(h.seen[1].encoding, 'gzip');
  const sent = JSON.parse(h.seen[1].text);
  assert.notEqual(JSON.parse(sent.metadata.user_id).device_id, 'INSTALL-A');
  assert.deepEqual(sent.messages, JSON.parse(claudeCode).messages);
});

test('a body the client encoded in a way the pool does not read is passed on as it came', TIMEOUT, async t => {
  const h = await boot(t);
  const deflated = zlib.deflateSync(turn(400_000));
  const noise = Buffer.concat([deflated, Buffer.alloc(40_000, 'a')]);   // over the threshold, and compressible
  await h.post(noise, { headers: { 'content-encoding': 'deflate' } });
  await h.post(turn());
  assert.deepEqual(h.seen.map(s => s.encoding), ['deflate', 'gzip']);
  assert.ok(h.seen[0].raw.equals(noise));
});

// ── the compression itself ──────────────────────────────────────────────────────────────

test('compressing does not hold the event loop', TIMEOUT, async () => {
  let ticked = false;
  let sent;
  const pending = fetchVendor(async (_url, init) => { sent = { ticked, init }; return new globalThis.Response('ok'); },
    'https://api.anthropic.com/v1/messages', { method: 'POST', headers: {}, body: Buffer.from(turn(4_000_000)) });
  setImmediate(() => { ticked = true; });
  await pending;
  assert.equal(sent.init.headers['content-encoding'], 'gzip');
  assert.equal(sent.ticked, true, 'other work ran before the compressed body was sent');
});

test('a body that fails to compress, or does not get smaller, is sent plain', TIMEOUT, async t => {
  const h = await boot(t);
  await h.post(turn());
  const works = compressors.gzip;
  t.after(() => { compressors.gzip = works; });
  compressors.gzip = async () => { throw new Error('out of memory'); };
  assert.equal((await h.post(turn())).status, 200);
  compressors.gzip = async body => Buffer.concat([Buffer.from(body), Buffer.alloc(1)]);
  assert.equal((await h.post(turn())).status, 200);
  assert.deepEqual(h.seen.map(s => s.encoding), ['gzip', null, null]);
});

test('one log line an hour and `maxpool status` say what was saved', TIMEOUT, async t => {
  const h = await boot(t);
  const lines = await captureLog(async () => {
    await h.post(turn(1_000_000));
    totals.get('anthropic').window.at -= __compressionTest.REPORT_EVERY_MS;
    await h.post(turn(1_000_000));
    await h.post(turn(1_000_000));
  });
  const report = lines.filter(l => l.includes('uploads to'));
  assert.equal(report.length, 1);
  assert.match(report[0], /^\[Maxpool\] uploads to anthropic over 60 min: 1 request\(s\), 1 compressed, 1\.0 MB sent as 0\.0 MB$/);
  const shown = vendorUploadLines({ since: '2026-12-28T00:00:00.000Z', vendors: { ...await h.uploads() } });
  assert.deepEqual(shown, ['Uploads:        anthropic 3.0 MB sent as 0.0 MB since 2026-12-28T00:00:00.000Z (gzip)']);
  assert.deepEqual(vendorUploadLines(undefined), [], 'an older pool reports nothing');
});

test('the Mac-to-cloud link reuses the gzip form a client sent', TIMEOUT, async t => {
  const base = 'http://vendor-compression.test';
  __serverTest.linkGzipCapable.set(base, true);
  t.after(() => __serverTest.linkGzipCapable.delete(base));
  const body = Buffer.from(turn());
  const own = zlib.gzipSync(body, { level: 9 });
  const got = await __serverTest.linkUploadBody(body, base, { _compressed: { src: body, encoding: 'gzip', out: own } });
  assert.equal(got.gzip, true);
  assert.equal(got.body, own);
});

test('a running pool follows the setting on disk, both ways, without a restart', { timeout: 60_000 }, async t => {
  const probe = http.createServer();
  const port = await listen(probe);
  await close(probe);
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-compression-'));
  const configPath = join(dir, 'config.json');
  const save = async change => {
    const now = JSON.parse(await readFile(configPath, 'utf8').catch(() => '{}'));
    await writeFile(configPath, JSON.stringify({ ...now, ...change }));
  };
  await save({ proxy: { host: '127.0.0.1', port, apiKey: 'pool-key' }, updateCheck: false, sync: { accountsIntervalMs: 200 }, accounts: [claude()] });
  const worker = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), 'server'], {
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, MAXPOOL_CONFIG: configPath, MAXPOOL_SERVER_WORKER: '1', MAXPOOL_DISABLE_SLEEP_GUARD: '1', MAXPOOL_DISABLE_QUOTA_PROBE: '1',
      NODE_OPTIONS: `--require=${JSON.stringify(fileURLToPath(new URL('./fixtures/exit-on-stdin-end.cjs', import.meta.url)))}` },
  });
  const exited = new Promise(r => worker.once('exit', r));
  t.after(async () => { worker.stdin.end(); await exited; await rm(dir, { recursive: true, force: true }); });
  const encoding = async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/maxpool/status`, { headers: { 'x-api-key': 'pool-key' } });
      return (await r.json()).vendorUploads.vendors.anthropic.encoding;
    } catch { return undefined; }
  };
  await until(async () => await encoding() === 'gzip', 'the worker to start with compression on');
  await save({ requestCompression: false });
  await until(async () => await encoding() === null, 'compression to switch off');
  await save({ requestCompression: undefined });
  await until(async () => await encoding() === 'gzip', 'compression to come back');
});
