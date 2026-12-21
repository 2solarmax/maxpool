// GLM FULL-ROW BOUNCE (2026-12-21). A Mac linked to a cloud pool kept pinning GLM requests to
// cloud GLM rows already at their pin depth (an adaptive limit of 1), the cloud refused them
// "busy" before any byte, and the Mac moved them, sometimes off GLM entirely. Two causes in
// the per-person link protocol:
//  - cloud: a WARM pin is kept a plain pin so the Mac's busy wait works, but the Mac never
//    busy-waits on a z.ai row, so a warm GLM pin on a full row had neither a wait nor a sibling;
//  - Mac: the offered set dropped every GLM sibling its 30 s poll snapshot called busy, and
//    at a limit of 1 that is any sibling with one request, so the set shrank to the pick.
// Fixed: a warm GLM pin whose row is at its pin depth uses the offered set, and the Mac offers
// GLM siblings whatever its stale depth says (the cloud judges them by real depth).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER } from '../src/per-person-routing.js';
import { listen, close, bigBody, postTurn, mirror, captureLog, attempts } from './link-fixture.js';
import { pool, glm, claude, zaiReq, ri, turn, busy, byName } from './affinity-fixture.js';

beforeEach(() => { __serverTest.linkPerPersonCapable.clear(); __serverTest.linkGzipCapable.clear(); });

const full = (m, n) => busy(m, n, m.pinDepthLimit(byName(m, n)));
const pinned = (over = {}) => zaiReq('p', 'warm', { pinAccount: 'g1', pinHop: '1', pinEligible: new Set(['g1', 'g2']), ...over });

// ── cloud side: _linkPinSet ────────────────────────────────────────────────────────────

test('cloud: a warm GLM pin on a full row is served on a sibling of the set, not refused busy', () => {
  const { m } = pool([glm('g1'), glm('g2')]);
  full(m, 'g1');
  const r = pinned({ pinWarm: true });
  const t = turn(m, r);
  assert.equal(t.name, 'g2');
  assert.equal(t.info.category, 'negotiated');
});

test('cloud control: a warm GLM pin whose row has room stays on that row', () => {
  const { m } = pool([glm('g1'), glm('g2')]);
  busy(m, 'g1', m.pinDepthLimit(byName(m, 'g1')) - 1);   // one slot left; g2 is idler
  assert.equal(turn(m, pinned({ pinWarm: true })).name, 'g1', 'the warm holder is kept while it has room');
});

test('cloud control: every GLM row of the set full still answers busy', () => {
  const { m } = pool([glm('g1'), glm('g2')]);
  full(m, 'g1'); full(m, 'g2');
  const r = pinned({ pinWarm: true });
  assert.equal(turn(m, r).name, null);
  assert.equal(r.pinRefusal, 'busy');
  assert.equal(r.pinRefusedBusy, true);
});

test('cloud control: a warm Claude pin on a full row is still refused busy (the Mac waits for it)', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  busy(m, 'a1', m._pinBusyLimit(byName(m, 'a1')));
  const r = ri('p', 'warm', { pinAccount: 'a1', pinHop: '1', pinEligible: new Set(['a1', 'a2']), pinWarm: true });
  assert.equal(turn(m, r).name, null);
  assert.equal(r.pinRefusal, 'busy');
});

test('cloud control: a sibling exclusive to another person is never used', () => {
  const { m } = pool([glm('g1'), glm('g2')], { settings: { g2: { assignedTo: 'q', exclusive: true } } });
  full(m, 'g1');
  const r = pinned({ pinWarm: true });
  assert.equal(turn(m, r).name, null);
  assert.equal(r.pinRefusal, 'busy');
  assert.equal(byName(m, 'g2').inFlight || 0, 0);
});

test('cloud control: a full pinned row this person may not use keeps its "ineligible" answer', () => {
  const { m } = pool([glm('g1'), glm('g2')], { settings: { g1: { assignedTo: 'q', exclusive: true } } });
  full(m, 'g1');
  const r = pinned({ pinWarm: true });
  assert.equal(turn(m, r).name, null, 'the set stays closed: the Mac must learn the row is not this person\'s');
  assert.equal(r.pinRefusal, 'ineligible');
});

test('cloud control: a row the Mac did not offer is never used', () => {
  const { m } = pool([glm('g1'), glm('g2'), glm('g3')]);
  full(m, 'g1');
  const t = turn(m, pinned({ pinWarm: true, pinEligible: new Set(['g1', 'g3']) }));
  assert.equal(t.name, 'g3', 'only an offered sibling serves');
  full(m, 'g3');
  const r = pinned({ pinWarm: true, pinEligible: new Set(['g1', 'g3']) });
  assert.equal(turn(m, r).name, null, 'g2 had room but was not offered');
  assert.equal(r.pinRefusal, 'busy');
});

test('cloud control: with per-person routing off a warm GLM pin stays a plain pin', () => {
  const { m } = pool([glm('g1'), glm('g2')], { perPerson: { enabled: false } });
  full(m, 'g1');
  const r = pinned({ pinWarm: true });
  assert.equal(turn(m, r).name, null);
  assert.equal(r.pinRefusal, 'busy');
});

// ── both sides over loopback ─────────────────────────────────────────────────────────────

const SSE = (type, fields = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

async function linked(t, { claude = false, macPerPerson = true } = {}) {
  const hits = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits.push(String(req.headers.authorization || '').replace('Bearer ', ''));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(SSE('message_start', { message: { id: 'msg_fixture', usage: { input_tokens: 10 } } }) + SSE('message_stop'));
  });
  const upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
  t.after(() => close(upstream));
  const rows = ['g1', 'g2'].map(name => ({ name, type: 'provider', provider: 'zai', apiKey: `fixture-${name}`, upstream: upstreamUrl }));
  if (claude) for (const name of ['c1', 'c2']) rows.push({ name, type: 'oauth', accountUuid: `fixture-${name}`, accessToken: `fixture-${name}`, expiresAt: Date.now() + 3_600_000 });
  // GLM may serve these Claude-model requests (as the live pools are set up).
  const options = { routingMode: 'sticky', perAccountConcurrencyTarget: 1, providers: { zai: { claudeFallback: 'always' } } };
  const cloud = new AccountManager(rows, 0.9, options);
  const cloudServer = createProxyServer(cloud, {
    upstream: upstreamUrl, accounts: rows, queue: { enabled: false }, routing: { perPerson: { enabled: true } },
    proxy: { clients: [{ name: 'edge', key: 'mp-edge' }] },
  });
  const seen = [];
  cloudServer.prependListener('request', req => { if (req.url.startsWith('/v1/messages')) seen.push({ ...req.headers }); });
  const cloudPort = await listen(cloudServer);
  t.after(() => close(cloudServer));
  const mac = new AccountManager([], 0.9, options);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key: 'mp-edge' });
  await link.poll();
  mac.setPoolLinks([link]);
  t.after(() => mac.setPoolLinks([]));
  const macServer = createProxyServer(mac, { upstream: upstreamUrl, proxy: { apiKey: 'tc-test' }, queue: { enabled: false },
    routing: { perPerson: { enabled: macPerPerson } } });
  const port = await listen(macServer);
  t.after(() => close(macServer));
  __serverTest.linkPerPersonCapable.set(`http://127.0.0.1:${cloudPort}`, true);
  return { cloud, mac, port, seen, hits };
}

test('Mac: GLM siblings its stale poll calls busy are still offered; other exclusions hold', async t => {
  const { mac } = await linked(t);
  const g1 = mirror(mac, 'g1');
  const g2 = mirror(mac, 'g2');
  Object.assign(g2, { _remoteInflightCount: 1, _remotePinLimit: 1, _remoteOwnAtSync: 0 });
  assert.equal(mac._pinBusyForNew(g2), true, 'the Mac thinks g2 is busy');
  const r = { profile: 'all', onlyProvider: 'zai', model: 'claude-opus-5-5', path: '/v1/messages' };
  Object.assign(g2, { _remoteInflightCount: 0 });
  assert.deepEqual(mac.linkEligibleNames(g1, r), ['g1', 'g2'], 'precondition: an idle sibling is offered');
  Object.assign(g2, { _remoteInflightCount: 1 });
  assert.deepEqual(mac.linkEligibleNames(g1, r), ['g1', 'g2'], 'offered anyway: the cloud knows its real depth');
  mac.markPinBusy(g2.index, 2000);
  assert.deepEqual(mac.linkEligibleNames(g1, r), ['g1', 'g2'], 'a refusal to another request does not hide it either');
  assert.deepEqual(mac.linkEligibleNames(g1, r, new Set([g2.index])), ['g1'], 'a row this request was refused on is left out');
  assert.deepEqual(mac.linkEligibleNames(g1, { ...r, _linkPickForced: true }), ['g1'], 'a forced pick is still that one row');
});

test('Mac control: a Claude sibling its poll or a refusal calls busy is still left out', async t => {
  const { mac } = await linked(t, { claude: true });
  const c1 = mirror(mac, 'c1');
  const c2 = mirror(mac, 'c2');
  const r = { profile: 'all', model: 'claude-opus-5-5', path: '/v1/messages' };
  assert.deepEqual(mac.linkEligibleNames(c1, r), ['c1', 'c2'], 'precondition: an idle Claude sibling is offered');
  Object.assign(c2, { _remoteInflightCount: 1, _remotePinLimit: 1, _remoteOwnAtSync: 0 });
  assert.deepEqual(mac.linkEligibleNames(c1, r), ['c1'], 'busy by the poll: left out, as before');
  Object.assign(c2, { _remoteInflightCount: 0 });
  mac.markPinBusy(c2.index, 2000);
  assert.deepEqual(mac.linkEligibleNames(c1, r), ['c1'], 'just refused busy: left out, as before');
});

test('the moved log line names the offered count, warm flag and depth, never a row name', () => {
  const shape = __serverTest.refusalShape;
  const set = { [PIN_ELIGIBLE_HEADER]: 'g1,g2', [PIN_WARM_HEADER]: '1' };
  assert.equal(shape({ inflight: 1, limit: 1 }, set), ' [offered=2 warm=1 depth=1/1]');
  assert.equal(shape({ inflight: null, limit: 3 }, { [PIN_ELIGIBLE_HEADER]: 'g1' }), ' [offered=1 warm=0 depth=?/3]');
  assert.equal(shape({ inflight: null, limit: null }, {}), '', 'a bare pin with no depth adds nothing');
  assert.doesNotMatch(shape({ inflight: 2, limit: 2 }, set), /g1|g2/);
});

test('end to end: a warm GLM chat whose row is full is served on a free sibling in one hop, no refusal', async t => {
  const { cloud, mac, port, seen, hits } = await linked(t);
  const body = bigBody(2000, true);
  let r = await postTurn(port, body, { session: 's-glm', headers: { 'x-maxpool-profile': 'all' } });
  assert.equal(r.status, 200, r.text);
  const holder = seen.at(-1)['x-maxpool-pin-account'];
  const sibling = holder === 'g1' ? 'g2' : 'g1';
  // The cloud's holder is now full; the Mac's 30 s snapshot wrongly calls the sibling full too.
  const h = cloud.accounts.find(a => a.name === holder);
  h.inFlight = cloud.pinDepthLimit(h);
  Object.assign(mirror(mac, sibling), { _remoteInflightCount: 1, _remotePinLimit: 1, _remoteOwnAtSync: 0 });
  const before = seen.length;
  const lines = await captureLog(async () => {
    r = await postTurn(port, body, { session: 's-glm', headers: { 'x-maxpool-profile': 'all' } });
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(seen.length - before, 1, 'one hop to the cloud, no refusal and retry');
  const sent = seen.at(-1);
  assert.equal(sent['x-maxpool-pin-account'], holder, 'the Mac still picks its warm holder');
  assert.equal(sent[PIN_WARM_HEADER], '1');
  assert.match(sent[PIN_ELIGIBLE_HEADER], new RegExp(sibling), 'the sibling was offered');
  assert.equal(attempts(lines).length, 0, 'no "refused before any byte" bounce');
  assert.equal(hits.at(-1), `fixture-${sibling}`, 'served on the sibling');
  assert.equal(cloud.accounts.find(a => a.name === sibling).inFlight || 0, 0, 'its lease was released after serving');
  h.inFlight = 0;
});

test('end to end control: a bare pin on a full GLM row is still refused and moved, and the log line carries the depth', async t => {
  // An old-style Mac (per-person off): a bare pin, so the cloud can only refuse it busy.
  const { cloud, mac, port, seen, hits } = await linked(t, { macPerPerson: false });
  const body = bigBody(2000, true);
  let r = await postTurn(port, body, { session: 's-bare', headers: { 'x-maxpool-profile': 'all' } });
  assert.equal(r.status, 200, r.text);
  const holder = seen.at(-1)['x-maxpool-pin-account'];
  const sibling = holder === 'g1' ? 'g2' : 'g1';
  const h = cloud.accounts.find(a => a.name === holder);
  h.inFlight = cloud.pinDepthLimit(h);
  const lines = await captureLog(async () => {
    r = await postTurn(port, body, { session: 's-bare', headers: { 'x-maxpool-profile': 'all' } });
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(seen.at(-2)[PIN_ELIGIBLE_HEADER], undefined, 'a bare pin');
  const moved = attempts(lines);
  assert.equal(moved.length, 1, 'one busy refusal, then a move');
  assert.match(moved[0], /linked pool refused before any byte \(busy\) \[depth=\d+\/\d+\] → moved$/);
  assert.equal(hits.at(-1), `fixture-${sibling}`, 'served on the sibling after the move');
  assert.ok(mirror(mac, holder));
  h.inFlight = 0;
});
