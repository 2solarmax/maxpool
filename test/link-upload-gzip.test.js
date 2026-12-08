// Link upload compression (2026-12-08). A Mac re-sends the whole conversation to the
// cloud pool on every turn; uncompressed, those uploads filled a home upload link and
// requests gave up after 120 s ("slow connection to cloud"). The cloud now reads gzip
// request bodies and says so on every reply; the Mac compresses only toward a pool whose
// latest reply said it can read them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, LINK_GZIP_HEADER } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close, remotePool, bootLink, bigBody, postTurn } from './link-fixture.js';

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
    assert.equal(r.headers.get(LINK_GZIP_HEADER), 'gzip');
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
  const remote = remotePool((pin, n, req) => { encodings.push(req.headers['content-encoding'] || null); return 'sse'; });
  const { port, cleanup } = await bootLink(remote);
  try {
    const plain = bigBody(300_000, true);
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(port, plain, { session: 'sess-old' })).status, 200);
    assert.deepEqual(encodings, [null, null, null]);
  } finally { await cleanup(); }
});

test('Mac → a cloud that stops saying it reads gzip (rollback): the next upload is plain again', async () => {
  const encodings = [];
  let advertise = true;
  const remote = remotePool((pin, n, req) => {
    encodings.push(req.headers['content-encoding'] || null);
    return { status: 200, headers: advertise ? { [LINK_GZIP_HEADER]: 'gzip' } : {}, body: { id: 'msg_ok' } };
  });
  const { port, cleanup } = await bootLink(remote);
  try {
    const plain = bigBody(300_000, false);
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    advertise = false;
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    assert.equal((await postTurn(port, plain, { session: 's-rb' })).status, 200);
    assert.deepEqual(encodings, [null, 'gzip', 'gzip', null]);
  } finally { await cleanup(); }
});

test('small requests are never compressed', async () => {
  const encodings = [];
  const remote = remotePool((pin, n, req) => {
    encodings.push(req.headers['content-encoding'] || null);
    return { status: 200, headers: { [LINK_GZIP_HEADER]: 'gzip' }, body: { id: 'msg_ok' } };
  });
  const { port, cleanup } = await bootLink(remote);
  try {
    const small = bigBody(4_000, false);
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(port, small, { session: 's-small' })).status, 200);
    assert.deepEqual(encodings, [null, null, null]);
  } finally { await cleanup(); }
});
