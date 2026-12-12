// PER-PERSON ROUTING — the Mac <-> cloud link (owner 2026-12-10). Modelled on the gzip
// upload handshake: the cloud says on every reply that it reads an eligible set (bound to
// the hop it received). Only then does a Mac send, beside its pin, every cloud row it would
// accept and whether its pick is the conversation's warm holder; the cloud picks per
// person and names the account it served, and the Mac books that row. An old Mac's bare
// pin is served as today and counted as a legacy pin; a new Mac toward an old cloud keeps
// sending the plain pin.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { PoolLink, HOP_HEADER } from '../src/pool-link.js';
import { LINK_PER_PERSON_HEADER, PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER, SERVED_ACCOUNT_HEADER } from '../src/per-person-routing.js';
import { listen, close, remotePool, bootLink, bigBody, postTurn, captureLog, mirror } from './link-fixture.js';

beforeEach(() => { __serverTest.linkPerPersonCapable.clear(); __serverTest.linkGzipCapable.clear(); });

const SSE_OK = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n'
  + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const oauth = (n) => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });

// A real cloud pool with two people. a1 is Ahmed's by hand; a2 is unassigned.
async function bootCloud({ perPerson = { enabled: true } } = {}) {
  const tokens = [];
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    tokens.push(String(req.headers.authorization || '').replace('Bearer ', ''));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(SSE_OK);
  });
  const upPort = await listen(upstream);
  const config = {
    proxy: { clients: [{ name: 'max', key: 'mp-max' }, { name: 'ahmed', key: 'mp-ahmed' }] },
    upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false },
    accounts: [{ name: 'a1', assignedTo: 'ahmed' }, { name: 'a2' }],
    routing: { perPerson },
  };
  const am = new AccountManager([oauth('a1'), oauth('a2')], 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, config);
  proxy.prependListener('request', req => { if (req.url.startsWith('/v1/messages')) seen.push({ ...req.headers }); });
  const port = await listen(proxy);
  return { am, config, port, tokens, seen, cleanup: async () => { await close(proxy); await close(upstream); } };
}

async function bootMac(cloudPort, key = 'mp-max') {
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key });
  await link.poll();
  am.setPoolLinks([link]);
  const mac = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const port = await listen(mac);
  return { am, link, port, cleanup: async () => { am.setPoolLinks([]); await close(mac); } };
}

test('old Mac, new cloud: a bare pin is served as today and counted as a legacy pin', async () => {
  const cloud = await bootCloud();
  try {
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mp-max', 'x-maxpool-pin-account': 'a1', [HOP_HEADER]: '1' },
      body: bigBody(2000, true),
    });
    await r.text();
    assert.equal(r.status, 200);
    assert.deepEqual(cloud.tokens, ['tok-a1'], 'served on the pinned account, even though it is Ahmed\'s');
    assert.equal(r.headers.get(LINK_PER_PERSON_HEADER), 'v1; hop=1', 'the cloud says it reads an eligible set');
    // v1.24.136 named the account only for a provider that sends the served-route headers;
    // a plain pin to a Claude row names none, before and after per-person routing.
    assert.equal(r.headers.get(SERVED_ACCOUNT_HEADER), null);
    const pp = cloud.am.getStatus().perPerson.last7d;
    assert.equal(pp.legacyPin, 1);
    assert.equal(pp.legacyPinBorrowed, 1);
    assert.equal(pp.negotiated, 0);
  } finally { await cloud.cleanup(); }
});

test('new Mac, old cloud: the plain pin only, and the request is served', async () => {
  const headers = [];
  const remote = remotePool((_pin, _n, req) => { headers.push(req.headers); return 'sse'; });
  const { am, port, cleanup } = await bootLink(remote);
  try {
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(port, bigBody(2000, true), { session: `s-old-${i}` })).status, 200);
    assert.equal(headers.length, 3);
    for (const h of headers) {
      assert.ok(h['x-maxpool-pin-account'], 'the pin is still sent');
      assert.equal(h[PIN_ELIGIBLE_HEADER], undefined, 'no eligible set toward a cloud that never said it reads one');
      assert.equal(h[PIN_WARM_HEADER], undefined);
    }
    assert.ok(mirror(am, 'personal'));
  } finally { await cleanup(); }
});

test('new Mac, new cloud: the first turn is a plain pin; later turns carry the set and the cloud picks per person', async () => {
  const cloud = await bootCloud();
  const mac = await bootMac(cloud.port);
  try {
    const logs = await captureLog(async () => {
      for (let i = 0; i < 4; i++) {
        const r = await postTurn(mac.port, bigBody(2000, true), { session: `s-new-${i}` });
        assert.equal(r.status, 200, r.text);
      }
    });
    assert.equal(cloud.seen[0][PIN_ELIGIBLE_HEADER], undefined, 'nothing is known about the cloud before its first reply');
    for (const h of cloud.seen.slice(1)) {
      assert.ok(h[PIN_ELIGIBLE_HEADER], 'the set is sent once the cloud said it reads one');
      assert.ok(h['x-maxpool-pin-account'], 'beside the plain pin');
    }
    // After the first turn, every new chat of Max's lands on the unassigned account he claimed.
    assert.deepEqual(cloud.tokens.slice(1), ['tok-a2', 'tok-a2', 'tok-a2']);
    assert.equal(cloud.am.perPerson.ownerOf('a2'), 'max');
    assert.equal(cloud.am.perPerson.ownerOf('a1'), 'ahmed');
    assert.equal(cloud.am.getStatus().perPerson.last7d.negotiated, 3);
    // The Mac booked the row that really served: its mirror of a2.
    const moved = logs.filter(l => l.includes('(per-person routing)'));
    for (const l of moved) assert.match(l, /team pool served ".+" on "a2 ☁"/);
    // The Mac's memory of each chat names the row that served it (turns 2-4: a2's mirror).
    const remembered = [...mac.am.conversationLastAccount.values()];
    assert.equal(remembered.filter(n => n === 'a2 ☁').length, 3, `the Mac remembers: ${remembered.join(', ')}`);
    assert.equal(mirror(mac.am, 'a1').inFlight, 0);
    assert.equal(mirror(mac.am, 'a2').inFlight, 0);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('the Mac\'s mirror rows show the cloud\'s assignment', async () => {
  const cloud = await bootCloud();
  const mac = await bootMac(cloud.port);
  try {
    const row = mirror(mac.am, 'a1');
    assert.deepEqual(row.remoteAssignment, { assignedTo: 'ahmed', exclusive: false, exclusiveEffective: false, usedBy: [] });
    const st = mac.am.getStatus().accounts.find(a => a.name === row.name);
    assert.deepEqual(st.perPerson, row.remoteAssignment);
  } finally { await mac.cleanup(); await cloud.cleanup(); }
});

test('switch off on the cloud: a negotiated pin is served as a plain pin', async () => {
  const cloud = await bootCloud({ perPerson: { enabled: false } });
  try {
    const r = await fetch(`http://127.0.0.1:${cloud.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mp-max', 'x-maxpool-pin-account': 'a1', [HOP_HEADER]: '1', [PIN_ELIGIBLE_HEADER]: 'a1,a2' },
      body: bigBody(2000, true),
    });
    await r.text();
    assert.equal(r.status, 200);
    assert.deepEqual(cloud.tokens, ['tok-a1']);
  } finally { await cloud.cleanup(); }
});

test('a relayed capability header from a pool further down the chain is ignored', () => {
  const h = new globalThis.Headers({ [LINK_PER_PERSON_HEADER]: 'v1; hop=2' });
  assert.equal(__serverTest.noteLinkPerPersonCapability('http://x', h, '1'), false);
  assert.equal(__serverTest.noteLinkPerPersonCapability('http://x', new globalThis.Headers({ [LINK_PER_PERSON_HEADER]: 'v1; hop=1' }), '1'), true);
  assert.equal(__serverTest.noteLinkPerPersonCapability('http://x', new globalThis.Headers(), '1'), false, 'a rolled-back cloud turns it off again');
});

test('eligible names: URI-encoded, bounded, malformed parts skipped', () => {
  const names = ['plain', 'with,comma', 'ünïcode', 'a b'];
  const enc = __serverTest.encodeEligibleNames(names);
  assert.deepEqual([...__serverTest.parseEligibleNames(enc)], names);
  assert.equal(__serverTest.parseEligibleNames(''), null);
  assert.deepEqual([...__serverTest.parseEligibleNames('ok,%E0%A4%A,also')], ['ok', 'also']);
  const many = Array.from({ length: 100 }, (_, i) => `n${i}`).join(',');
  assert.equal(__serverTest.parseEligibleNames(many).size, 64);
});
