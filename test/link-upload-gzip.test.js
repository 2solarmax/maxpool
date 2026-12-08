// Link upload compression (2026-12-08). A Mac re-sends the whole conversation to the
// cloud pool on every turn; uncompressed, those uploads filled a home upload link and
// requests gave up after 120 s ("slow connection to cloud"). The cloud now reads gzip
// request bodies and says so on every reply; the Mac compresses only toward a pool whose
// latest reply said it can read them.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync, gunzipSync } from 'node:zlib';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, LINK_GZIP_HEADER, __serverTest } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close, remotePool, bootLink, bigBody, postTurn } from './link-fixture.js';

// The capability map is module-level: clear it so one test's pool cannot speak for another's.
beforeEach(() => __serverTest.linkGzipCapable.clear());

// What a pool on the first hop from a Mac says (the Mac sends hop 1).
const SAYS_GZIP = { [LINK_GZIP_HEADER]: 'gzip; hop=1' };

const oauth = (name = 'a1') => ({ name, type: 'oauth', accountUuid: `U-${name}`, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const SSE_OK = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok"}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

// A real pool (the "cloud") in front of a recording fake Anthropic. `wire` records the
// content-encoding of every request as it ARRIVED at the cloud (before decoding).
async function bootCloud() {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(SSE_OK);
  });
  const upPort = await listen(upstream);
  const am = new AccountManager([oauth()], 0.9);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'mp-cloud' }, upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false } });
  const wire = [];
  proxy.prependListener('request', req => { if (req.url.startsWith('/v1/messages')) wire.push(req.headers['content-encoding'] || null); });
  const port = await listen(proxy);
  return { port, seen, wire, cleanup: async () => { await close(proxy); await close(upstream); } };
}

test('the cloud decodes a gzip body, forwards the plain request, and says it reads gzip', async () => {
  const cloud = await bootCloud();
  try {
    const plain = bigBody(200_000, true);
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-api-key': 'mp-cloud' },
      body: gzipSync(Buffer.from(plain)),
    });
    await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get(LINK_GZIP_HEADER), 'gzip; hop=0', 'a direct client sent no hop count');
    assert.equal(cloud.seen.length, 1);
    assert.equal(cloud.seen[0].headers['content-encoding'], undefined, 'never forwards the encoding header upstream');
    assert.deepEqual(JSON.parse(cloud.seen[0].body).messages, JSON.parse(plain).messages);
  } finally { await cloud.cleanup(); }
});

test('the cloud answers 400 to a body that will not decompress, and calls nobody', async () => {
  const cloud = await bootCloud();
  try {
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-api-key': 'mp-cloud' },
      body: Buffer.from('this is not gzip'),
    });
    const text = await r.text();
    assert.equal(r.status, 400);
    assert.match(text, /could not be decompressed/);
    assert.equal(cloud.seen.length, 0);
  } finally { await cloud.cleanup(); }
});

test('Mac → real cloud: the first upload is plain, later ones are gzip, the model gets identical bytes', async () => {
  const cloud = await bootCloud();
  const am = new AccountManager([], 0.9);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloud.port}`, key: 'mp-cloud' });
  await link.poll();
  am.setPoolLinks([link]);
  const mac = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const macPort = await listen(mac);
  try {
    const plain = bigBody(300_000, true);
    for (let i = 0; i < 3; i++) {
      const r = await postTurn(macPort, plain, { session: 'sess-gzip' });
      assert.equal(r.status, 200, `turn ${i + 1}: ${r.text.slice(0, 200)}`);
    }
    assert.deepEqual(cloud.wire, [null, 'gzip', 'gzip'], 'compression starts once the cloud has said it reads gzip');
    assert.equal(cloud.seen.length, 3);
    for (const s of cloud.seen) {
      assert.equal(s.headers['content-encoding'], undefined);
      assert.deepEqual(JSON.parse(s.body).messages, JSON.parse(plain).messages);
    }
  } finally {
    am.setPoolLinks([]);
    await close(mac);
    await cloud.cleanup();
  }
});

test('Mac → an older cloud that never says it reads gzip: uploads stay plain', async () => {
  const encodings = [];
  const remote = remotePool((_pin, _n, req) => { encodings.push(req.headers['content-encoding'] || null); return 'sse'; });
  const { port, cleanup } = await bootLink(remote);
  try {
    const plain = bigBody(300_000, true);
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(port, plain, { session: 'sess-old' })).status, 200);
    assert.deepEqual(encodings, [null, null, null]);
  } finally { await cleanup(); }
});

test('Mac → a cloud rolled back to a version that cannot read gzip: the refused upload is resent plain', async () => {
  const encodings = [];
  let rolledBack = false;
  const remote = remotePool((_pin, _n, req) => {
    const enc = req.headers['content-encoding'] || null;
    encodings.push(enc);
    // An old pool cannot read a gzip body: it fails the request, and says nothing about gzip.
    if (rolledBack) return enc ? { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'bad body' } } } : { status: 200, body: { id: 'msg_ok' } };
    return { status: 200, headers: SAYS_GZIP, body: { id: 'msg_ok' } };
  });
  const { port, cleanup } = await bootLink(remote);
  try {
    const plain = bigBody(300_000, false);
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    rolledBack = true;
    const r3 = await postTurn(port, plain, { session: 's-rb' });
    assert.equal(r3.status, 200, `the turn sent during the rollback still succeeds: ${r3.text.slice(0, 200)}`);
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    assert.deepEqual(encodings, [null, 'gzip', 'gzip', null, null], 'one refused gzip upload, resent plain, then plain');
  } finally { await cleanup(); }
});

test('a gzip signal relayed from a pool further down the chain is ignored', async () => {
  const encodings = [];
  // The reply carries a capability header for hop 2: it came from a pool behind the one
  // the Mac talks to, so it says nothing about whether THIS pool reads gzip.
  const remote = remotePool((_pin, _n, req) => {
    encodings.push(req.headers['content-encoding'] || null);
    return { status: 200, headers: { [LINK_GZIP_HEADER]: 'gzip; hop=2' }, body: { id: 'msg_ok' } };
  });
  const { port, cleanup } = await bootLink(remote);
  try {
    const plain = bigBody(300_000, false);
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(port, plain, { session: 's-relay' })).status, 200);
    assert.deepEqual(encodings, [null, null, null]);
  } finally { await cleanup(); }
});

test('small requests are never compressed', async () => {
  const encodings = [];
  const remote = remotePool((_pin, _n, req) => {
    encodings.push(req.headers['content-encoding'] || null);
    return { status: 200, headers: SAYS_GZIP, body: { id: 'msg_ok' } };
  });
  const { port, cleanup } = await bootLink(remote);
  try {
    const small = bigBody(4_000, false);
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(port, small, { session: 's-small' })).status, 200);
    assert.deepEqual(encodings, [null, null, null]);
  } finally { await cleanup(); }
});

test('the 16 KB threshold: below it plain, at it compressed', async () => {
  const base = 'http://capable.test';
  __serverTest.linkGzipCapable.set(base, true);
  const below = Buffer.alloc(16 * 1024 - 1, 'a');
  const at = Buffer.alloc(16 * 1024, 'a');
  assert.equal((await __serverTest.linkUploadBody(below, base, {})).gzip, false);
  assert.equal((await __serverTest.linkUploadBody(at, base, {})).gzip, true);
});

test('a re-forward with a rewritten body never sends the compressed form of the old body', async () => {
  const base = 'http://capable.test';
  __serverTest.linkGzipCapable.set(base, true);
  const first = Buffer.from(bigBody(50_000, false));
  const repaired = Buffer.from(bigBody(60_000, false));
  const info = {};
  const a = await __serverTest.linkUploadBody(first, base, info);
  // Repair paths re-forward with a COPY of requestInfo, so the cache travels with it.
  const b = await __serverTest.linkUploadBody(repaired, base, { ...info });
  assert.equal(gunzipSync(a.body).toString(), first.toString());
  assert.equal(gunzipSync(b.body).toString(), repaired.toString());
});

test('a body that would decompress past the cap is refused', async () => {
  const bomb = gzipSync(Buffer.alloc(65 * 1024 * 1024, 0));
  const req = { headers: { 'content-encoding': 'gzip' } };
  await assert.rejects(__serverTest.decodeRequestBody(req, bomb), err => err.statusCode === 400 && /could not be decompressed/.test(err.message));
  const ok = gzipSync(Buffer.alloc(1024 * 1024, 0));
  const req2 = { headers: { 'content-encoding': 'gzip', 'content-length': String(ok.length) } };
  const out = await __serverTest.decodeRequestBody(req2, ok);
  assert.equal(out.length, 1024 * 1024);
  assert.equal(req2.headers['content-encoding'], undefined);
  assert.equal(req2.headers['content-length'], undefined);
});
