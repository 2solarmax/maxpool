// PER-PERSON ROUTING — the Mac's 60 s busy wait is untouched (owner 2026-12-10). When the
// Mac's pick is the conversation's warm holder it says so; the cloud then treats the pin
// as a plain pin: a busy holder answers today's busy refusal (the Mac waits for a slot)
// instead of being moved to another account. The one exception is a borrowed chat going
// home, which the owner approved even while the borrowed copy is warm.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER } from '../src/per-person-routing.js';
import { listen, close, bigBody, postTurn, mirror } from './link-fixture.js';
import { pool, claude, ri, turn, hold, busy, byName } from './affinity-fixture.js';

beforeEach(() => { __serverTest.linkPerPersonCapable.clear(); __serverTest.linkGzipCapable.clear(); });

const pinned = (over = {}) => ri('p', 'warm', { pinAccount: 'a1', pinHop: '1', pinEligible: new Set(['a1', 'a2']), ...over });

test('cloud: a warm pin on a busy holder gets today\'s busy refusal, not a move', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p');
  busy(m, 'a1', m._pinBusyLimit(byName(m, 'a1')));
  const r = pinned({ pinWarm: true });
  assert.equal(turn(m, r).name, null);
  assert.equal(r.pinRefusedBusy, true, 'the Mac is told to wait for a slot on its warm holder');
  assert.equal(r.pinRefusal, 'busy');
});

test('cloud: the same pin, not warm, is placed on another account of the set at once', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p');
  busy(m, 'a1', m._pinBusyLimit(byName(m, 'a1')));
  const r = pinned({ pinWarm: false });
  const t = turn(m, r);
  assert.equal(t.name, 'a2');
  assert.equal(t.info.category, 'negotiated');
});

test('cloud: "busy" describes the Mac\'s pick only, never another member of the set', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  busy(m, 'a1', m._pinBusyLimit(byName(m, 'a1')));   // a member of the set, busy
  byName(m, 'a2').cooldownUntil = Date.now() + 60_000;  // the Mac's pick, cooling
  const r = pinned({ pinAccount: 'a2', pinWarm: false });
  assert.equal(turn(m, r).name, null);
  assert.notEqual(r.pinRefusedBusy, true, 'the pick is unavailable: the Mac moves at once instead of waiting');
});

test('cloud: a warm borrowed chat still goes home once home has room', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'q'); hold(m, 'a2', 'p');
  // The chat borrowed a1 (Q's) on this pool; P's own a2 now has room.
  m.perPerson.commit(m.perPerson.provisional({ person: 'p', account: byName(m, 'a1'), family: 'anthropic', key: 's-p:warm', choice: 'borrowed' }));
  m.conversationLastAccount.set('s-p:warm', 'a1');
  const r = pinned({ pinWarm: true });
  const t = turn(m, r);
  assert.equal(t.name, 'a2');
  assert.equal(t.kind, 'return-home');
});

test('Mac: a warm turn says so; the cloud keeps it on its holder', async () => {
  const tokens = [];
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    tokens.push(String(req.headers.authorization || '').replace('Bearer ', ''));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  const upPort = await listen(upstream);
  const oauth = (n) => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
  const cam = new AccountManager([oauth('a1'), oauth('a2')], 0.9, { routingMode: 'balance' });
  const cloud = createProxyServer(cam, { proxy: { clients: [{ name: 'max', key: 'mp-max' }] }, upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false }, routing: { perPerson: { enabled: true } } });
  cloud.prependListener('request', req => { if (req.url.startsWith('/v1/messages')) seen.push({ ...req.headers }); });
  const cport = await listen(cloud);
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cport}`, key: 'mp-max' });
  await link.poll();
  am.setPoolLinks([link]);
  const mac = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: 'http://127.0.0.1:9', queue: { enabled: false } });
  const mport = await listen(mac);
  try {
    for (let i = 0; i < 3; i++) assert.equal((await postTurn(mport, bigBody(2000, true), { session: 'same-chat' })).status, 200);
    assert.equal(seen[0][PIN_ELIGIBLE_HEADER], undefined);
    assert.ok(seen[1][PIN_ELIGIBLE_HEADER]);
    assert.equal(seen[1][PIN_WARM_HEADER], '1', 'the second turn of the chat names its warm holder');
    assert.equal(seen[2][PIN_WARM_HEADER], '1');
    assert.equal(new Set(tokens).size, 1, 'every turn on one account');
    const holder = tokens[0].replace('tok-', '');
    assert.equal(am.linkPickIsWarm(mirror(am, holder), { sessionKey: 'x', affinityKey: 'none' }), false, 'another chat is not warm there');
  } finally {
    am.setPoolLinks([]);
    await close(mac); await close(cloud); await close(upstream);
  }
});
