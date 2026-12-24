// ACCOUNT SHARING POLICY (owner 2026-12-20). Four policies for the automatic accounts of a
// team pool (fixed, one person at a time, share as last resort, balance), chosen in the
// terminal (Routing → x) or with `maxpool per-person <policy>`, and a hand assignment per
// account (Accounts → o) that holds in every policy and is never redistributed.
// Overlap is modelled with real held leases (acquire → release), never with timestamps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pool, claude, glm, codex, codexReq, ri, turn, byName, hold } from './affinity-fixture.js';
import { AccountManager } from '../src/account-manager.js';
import { sanitizePerPersonConfig } from '../src/per-person-routing.js';
import { applySettingsChange } from '../src/config.js';
import { SHARING_CHOICES, SHARING_POLICIES, SHARING_SHORT, sharingPolicyOf } from '../src/account-sharing.js';
import { editTable } from '../src/move-table.js';
import { TUI, __tuiTest } from '../src/tui.js';
import http from 'node:http';
import { createProxyServer } from '../src/server.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close, captureLog } from './link-fixture.js';

const P = (policy, more = {}) => ({ perPerson: { policy, ...more } });
const release = (m, t) => m.releaseAccount(t.lease, { status: 200, success: true });
const tick = () => new Promise(r => setImmediate(r));
const LOCK = (person) => ({ assignedTo: person, exclusive: true, locked: true });
const oauth = n => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const kimi = (n) => ({ name: n, type: 'provider', provider: 'kimi', apiKey: `k-${n}` });

test('a policy is read only from its known names; none set keeps the earlier rules', () => {
  assert.equal(sharingPolicyOf({ policy: 'last-resort' }), 'last-resort');
  assert.equal(sharingPolicyOf({ policy: 'Last-Resort' }), null);
  assert.equal(sharingPolicyOf({ policy: 'sometimes' }), null);
  assert.equal(sharingPolicyOf(undefined), null);
  assert.equal(sanitizePerPersonConfig({}).policy, null);
  assert.equal(sanitizePerPersonConfig({ policy: 'exclusive' }).policy, 'exclusive');
  assert.equal(sharingPolicyOf({ policy: null }), null, 'a policy taken back reads as none');
  assert.deepEqual(SHARING_CHOICES.map(c => c.id), [null, ...SHARING_POLICIES], 'the list offers every policy, and none');
  assert.ok(SHARING_POLICIES.every(id => SHARING_SHORT[id]), 'every policy has its short name');
  const { m } = pool([claude('a1')], P('exclusive', { enabled: false }));
  assert.equal(m.perPerson.policy(), 'balance', 'with the switch off a policy shares everything');
});

test('the policy is saved beside the other per-person settings, which stay as written', () => {
  const disk = { routing: { mode: 'automatic', perPerson: { enabled: true, retentionDays: 3 } } };
  applySettingsChange(disk, { perPerson: { policy: 'last-resort' } });
  assert.deepEqual(disk.routing, { mode: 'automatic', perPerson: { enabled: true, retentionDays: 3, policy: 'last-resort' } });
  assert.throws(() => applySettingsChange({}, { perPerson: { policy: undefined } }), /Missing setting value/);
});

test('one person at a time: an idle account goes to whoever needs it at once, a busy one never to two', () => {
  const { m } = pool([claude('a1'), claude('a2')], P('exclusive'));
  const q = turn(m, ri('q', 'q1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  assert.equal(q.name, 'a1');
  const p = turn(m, ri('p', 'p1'), { keep: true });
  assert.equal(p.name, 'a2', 'P gets the idle account');
  assert.equal(p.kind, 'handoff');
  assert.equal(turn(m, ri('r', 'r1')).name, null, 'R gets no account rather than running beside Q or P');
  const q2 = turn(m, ri('q', 'q2'), { keep: true });
  assert.equal(q2.name, 'a1', 'Q can add work to the account it is already on');
  assert.equal(turn(m, ri('r', 'r2')).name, null, 'still in use by Q');
  assert.equal(m.hasAvailableRoute(ri('r', 'r3')), false, 'and it is not a route R waits for');
  release(m, q);
  release(m, q2);
  assert.equal(turn(m, ri('r', 'r3')).name, 'a1', 'free for R the moment Q\'s last request ends');
  assert.equal(m.perPerson.activeOthers(byName(m, 'a1'), 'r'), 0);
});

test('one person at a time: the route check answers for a person with every account taken', () => {
  const { m } = pool([claude('a1'), claude('a2')], P('exclusive'));
  const qa = turn(m, ri('q', 'q1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  turn(m, ri('p', 'p1'), { keep: true });
  // The server's wait loop asks this on every tick. It used to call itself without end here.
  const r = ri('r', 'r1');
  assert.doesNotThrow(() => m.hasAvailableRoute(r));
  assert.equal(m.hasAvailableRoute(r), false, 'no account R may take without overlap');
  assert.equal(m.hasNonOverlappingRoute(ri('r', 'r2')), false, 'the linked pools\' ask answers too');
  release(m, qa);
});

test('one person at a time: the account is free for the next person the moment its last request ends', () => {
  const { m } = pool([claude('a1')], P('exclusive'));
  const q = turn(m, ri('q', 'q1'), { keep: true });
  assert.equal(q.name, 'a1');
  assert.equal(turn(m, ri('p', 'p1')).name, null);
  release(m, q);
  const p = turn(m, ri('p', 'p2'));
  assert.equal(p.name, 'a1', 'handed to P with no wait and no daily re-size');
  assert.equal(p.kind, 'handoff');
  release(m, q);   // a second release of the same lease changes nothing
  assert.equal(m.perPerson.activeOthers(byName(m, 'a1'), 'p'), 0);
});

test('one person at a time holds for pins and for a same-account retry hint', () => {
  const { m } = pool([claude('a1'), claude('a2')], P('exclusive'));
  const q = turn(m, ri('q', 'q1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  assert.equal(q.name, 'a1');
  const req = ri('p', 'p1', { pinAccount: 'a1', pinHop: '1' });
  assert.equal(turn(m, req).name, null, 'a pin to the account Q is on is refused');
  assert.equal(req.pinRefusal, 'busy', 'as busy: a passing state, not a standing wall');
  const retry = turn(m, ri('p', 'p2', { retrySameAccountName: 'a1' }), { keep: true });
  assert.equal(retry.name, 'a2', 'a same-account hint is a preference, not a way around the policy');
  release(m, retry);
});

test('share as last resort: an idle account first, then beside someone else, never a wait', () => {
  const { m } = pool([claude('a1'), claude('a2')], P('last-resort'));
  const q = turn(m, ri('q', 'q1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  assert.equal(q.name, 'a1');
  const p = turn(m, ri('p', 'p1'), { keep: true });
  assert.equal(p.name, 'a2', 'the idle account wins over the one Q is using');
  assert.equal(p.kind, 'handoff');
  const r = turn(m, ri('r', 'r1'), { keep: true });
  assert.ok(['a1', 'a2'].includes(r.name), 'with nothing idle R still runs at once');
  assert.equal(r.kind, 'shared');
  release(m, q);
  const r2 = turn(m, ri('r', 'r2'));
  assert.equal(r2.name, 'a1', 'once Q finished, R\'s next request goes where nobody else is');
  assert.equal(r2.kind, r.name === 'a1' ? 'own' : 'handoff');
});

test('share as last resort tries another provider before overlapping', () => {
  const { m } = pool([claude('a1'), glm('g1')], P('last-resort'));
  const q = turn(m, ri('q', 'q1'), { keep: true, excluded: new Set([byName(m, 'g1').index]) });
  assert.equal(q.name, 'a1');
  const p = turn(m, ri('p', 'p2'), { keep: true });
  assert.equal(p.name, 'g1', 'the idle GLM account, not the Claude account Q is using');
  assert.equal(p.kind, 'handoff');
});

test('share as last resort: a pinned request refused in the first pass is judged again, not refused', () => {
  const { m } = pool([claude('a1')], P('last-resort'));
  turn(m, ri('q', 'q1'), { keep: true });
  const req = ri('p', 'p1', { pinAccount: 'a1', pinHop: '1' });
  const t = turn(m, req);
  assert.equal(t.name, 'a1');
  assert.equal(req.pinRefusal ?? null, null, 'no refusal left over from the no-overlap pass');
  // Control: the same pin with no overlap allowed is refused by the first pass alone.
  const held = pool([claude('a1')], P('last-resort')).m;
  turn(held, ri('q', 'q1'), { keep: true });
  const ctl = ri('p', 'p1', { pinAccount: 'a1', pinHop: '1', sharingNoOverlapFirst: true });
  assert.equal(turn(held, ctl).name, null, 'refused: a route without overlap exists elsewhere');
  assert.equal(ctl.pinRefusal, 'overlap', 'and the first pass refused it as in use by someone else');
});

test('share as last resort: when the linked pool has a route without overlap, this pool refuses instead', () => {
  const { m } = pool([claude('a1')], P('last-resort'));
  turn(m, ri('q', 'q1'), { keep: true });
  const req = ri('p', 'p1', { pinAccount: 'a1', pinHop: '1', sharingNoOverlapFirst: true });
  assert.equal(turn(m, req).name, null, 'not run beside Q');
  assert.equal(req.pinRefusal, 'overlap', 'the cause the linked pool moves on for');
});

test('fixed assignments: an idle account of another person stays theirs; nobody borrows', () => {
  const { m } = pool([claude('a1'), claude('a2')], P('fixed'));
  hold(m, 'a1', 'q');
  hold(m, 'a2', 'r');
  assert.equal(turn(m, ri('p', 'f1')).name, null, 'P has no account and borrows none');
  assert.equal(turn(m, ri('q', 'f2')).name, 'a1');
});

test('fixed: a teammate with no account gets one at the daily re-size', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')], { ...P('fixed'), people: ['p', 'q', 'new'] });
  hold(m, 'a1', 'p', { lastUse: Date.now() - 1000 }); hold(m, 'a2', 'q'); hold(m, 'a3', 'p');
  assert.equal(turn(m, ri('new', 'n0')).name, null, 'no account of their own yet');
  // The re-size: everyone on the roster has a share, with or without served use.
  m.perPerson.lastSweepAt = 0; m.perPerson.lastResizeAt = 0;
  m.perPerson.maintain(Date.now() + 1000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), null, 'one account was given back for the new teammate');
  assert.ok(turn(m, ri('new', 'n1')).name, 'the new teammate is served after the re-size');
});

test('fixed: an account someone is working on is not moved by the re-size', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')], { ...P('fixed'), people: ['p', 'q', 'new'] });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'p'); hold(m, 'a3', 'q');
  const onA1 = turn(m, ri('p', 'w1'), { keep: true, excluded: new Set([byName(m, 'a2').index, byName(m, 'a3').index]) });
  assert.equal(onA1.name, 'a1');
  m.perPerson.resize(Date.now() + 1000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), 'p', 'the busy account stays assigned');
  assert.equal(m.perPerson.ownerOf('a2'), null, 'the idle account can still be released');
  assert.equal(turn(m, ri('new', 'w2')).name, 'a2');
  release(m, onA1);
});

test('fixed, chosen after an on-demand policy: the last user of every account does not own them all', () => {
  const people = ['p', 'q', 'r'];
  const { m, cfg } = pool([claude('a1'), claude('a2'), claude('a3')], { ...P('last-resort'), people });
  const only = n => new Set(m.accounts.filter(a => a.name !== n).map(a => a.index));
  for (const n of ['a1', 'a2', 'a3']) for (let i = 0; i < 5; i++) turn(m, ri('q', `${n}${i}`), { excluded: only(n) });
  assert.deepEqual(['a1', 'a2', 'a3'].map(n => m.perPerson.ownerOf(n)), ['q', 'q', 'q']);
  cfg.routing.perPerson.policy = 'fixed';
  // q goes first, the order that used to let them take back what was freed.
  const names = ['q', 'p', 'r'].map(who => turn(m, ri(who, `after-${who}`)).name);
  assert.ok(names.every(Boolean), `everyone is served at once: ${names}`);
  assert.equal(new Set(names).size, 3, 'each on an account of their own');
  assert.deepEqual(m.perPerson.targets.anthropic, { p: 1, q: 1, r: 1 }, 'the shares add up to the accounts there are');
});

test('fixed, chosen while accounts are in use: one goes to a waiting teammate when its work ends, with no new request', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2')], { ...P('exclusive'), people: ['p', 'q'] });
  hold(m, 'a1', 'q'); hold(m, 'a2', 'q');
  const only = n => new Set(m.accounts.filter(a => a.name !== n).map(a => a.index));
  const running = [turn(m, ri('q', 'w1'), { keep: true, excluded: only('a1') }), turn(m, ri('q', 'w2'), { keep: true, excluded: only('a2') })];
  const waiting = ri('p', 'f1');
  assert.equal(m.hasAvailableRoute(waiting), false, 'p waits');
  cfg.routing.perPerson.policy = 'fixed';
  assert.equal(m.hasAvailableRoute(waiting), false, 'both are still in use by q');
  release(m, running[0]);
  assert.equal(m.hasAvailableRoute(waiting), true, 'the first one to free is p\'s');
  release(m, running[1]);
  assert.equal(turn(m, waiting).name, 'a1');
  assert.equal(m.perPerson.ownerOf('a2'), 'q', 'q keeps the other');
});

test('fixed, chosen while every account is idle: a request already waiting finds its account at its next look', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2')], { ...P('last-resort'), people: ['p', 'q'] });
  hold(m, 'a1', 'q'); hold(m, 'a2', 'q');
  cfg.routing.perPerson.policy = 'fixed';
  assert.equal(m.hasAvailableRoute(ri('p', 'f1')), true);
});

test('fixed: a share of 0 survives a restart, and means nothing once no policy is set', () => {
  const day = new Date().toISOString().slice(0, 10);
  const people = ['p', 'q', 'r', 's'];
  const { m, cfg } = pool(['a1', 'a2', 'a3'].map(claude), { ...P('fixed'), people });
  for (const [who, n] of [['p', 30], ['q', 20], ['r', 10]]) m.perPerson.use.set(who, { anthropic: { [day]: n } });
  m.perPerson.resize(Date.now(), m.perPerson.config());
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  const back = pool(['a1', 'a2', 'a3'].map(claude), { ...P('fixed'), people }).m;
  assert.equal(back.perPerson.restoreState(JSON.parse(JSON.stringify({ ...m.perPerson.exportState(), sizedFor: 'fixed' }))), true);
  assert.equal(back.perPerson.targets.anthropic.s, 0);
  turn(back, ri('s', 'z1'));
  assert.equal(back.perPerson.ownerOf('a3'), null, 's has no share, so claims nothing');
  assert.equal(turn(back, ri('r', 'z2')).name, 'a3', 'r still gets theirs');
  assert.equal(m.perPerson.canClaim('s', 'anthropic'), false);
  cfg.routing.perPerson.policy = null;
  assert.equal(m.perPerson.canClaim('s', 'anthropic'), true);
});

test('fixed: shares follow use, count hand assignments, and with too few accounts leave the least user without', () => {
  const day = new Date().toISOString().slice(0, 10);
  const sized = (accounts, people, use, settings = {}) => {
    const { m } = pool(accounts.map(claude), { ...P('fixed'), people, settings });
    for (const [p, n] of Object.entries(use)) m.perPerson.use.set(p, { anthropic: { [day]: n } });
    m.perPerson.resize(Date.now(), m.perPerson.config());
    return m.perPerson.targets.anthropic;
  };
  assert.deepEqual(sized(['a1', 'a2', 'a3', 'a4', 'a5'], ['p', 'q'], { p: 30, q: 10 }), { p: 4, q: 1 });
  assert.deepEqual(sized(['a1', 'a2'], ['p', 'q', 'r'], { p: 30, q: 10 }), { p: 1, q: 1, r: 0 });
  assert.deepEqual(sized(['a1', 'a2', 'a3'], ['p', 'q', 'r'], { p: 30 }, { a1: LOCK('r') }), { p: 1, q: 1, r: 1 });
});

test('one person at a time and the no-overlap pass hold on a Kimi account too', () => {
  const one = pool([kimi('k1')], P('exclusive')).m;
  const q = turn(one, ri('q', 'k1', { onlyProvider: 'kimi' }), { keep: true });
  assert.equal(q.name, 'k1');
  assert.equal(turn(one, ri('p', 'k2', { onlyProvider: 'kimi' })).name, null, 'not beside q');
  release(one, q);
  assert.equal(turn(one, ri('p', 'k3', { onlyProvider: 'kimi' })).name, 'k1');
  const two = pool([kimi('k1'), kimi('k2')], P('last-resort')).m;
  const held = turn(two, ri('q', 'k4', { onlyProvider: 'kimi' }), { keep: true });
  assert.notEqual(turn(two, ri('p', 'k5', { onlyProvider: 'kimi' })).name, held.name, 'the idle one first');
  // `fixed` has no shares for Kimi: it stays open to everyone.
  const fixed = pool([kimi('k1')], P('fixed')).m;
  turn(fixed, ri('q', 'k6', { onlyProvider: 'kimi' }), { keep: true });
  assert.equal(turn(fixed, ri('p', 'k7', { onlyProvider: 'kimi' })).name, 'k1');
});

test('share as last resort: a ChatGPT chat stays on the account that owns its thread', () => {
  const { m } = pool([codex('c1'), codex('c2')], P('last-resort'));
  const first = turn(m, codexReq('p', 'thread'));
  const idx = byName(m, first.name === 'c1' ? 'c2' : 'c1').index;
  const other = turn(m, codexReq('q', 'other'), { keep: true, excluded: new Set([idx]) });
  assert.equal(other.name, first.name, 'q is now on the same account');
  assert.equal(turn(m, codexReq('p', 'thread')).name, first.name, 'the thread does not move');
  assert.notEqual(turn(m, codexReq('p', 'fresh')).name, first.name, 'a new chat takes the idle account');
});

test('share as last resort across pools: when every other route refuses too, the request runs beside the other person, once', async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  const U = `http://127.0.0.1:${await listen(upstream)}`;
  const routing = { perPerson: { enabled: true, policy: 'last-resort' } };
  const sched = { routingMode: 'balance', crossProviderFallbackPolicy: 'always' };
  const team = new AccountManager([{ ...oauth('a1'), upstream: U }, { ...glm('g1'), upstream: U, baseUrl: U }], 0.9, sched);
  team.scheduler.moveTable = editTable(team.scheduler, 'claude', 'zai', 'when-out');
  const cloud = createProxyServer(team, { proxy: { clients: [{ name: 'p', key: 'mp-p' }, { name: 'q', key: 'mp-q' }] }, upstream: U, queue: { enabled: false }, routing });
  cloud.prependListener('request', r => { if (r.url.startsWith('/v1/messages')) seen.push([r.headers['x-maxpool-pin-account'], r.headers['x-maxpool-sharing'] ?? null]); });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${await listen(cloud)}`, key: 'mp-p' });
  const edge = new AccountManager([], 0.9, sched);
  const mac = createProxyServer(edge, { proxy: { apiKey: 'tc-test' }, upstream: U, queue: { enabled: true, pollMs: 50 }, routing });
  const port = await listen(mac);
  try {
    await captureLog(async () => {
      await link.poll(); edge.setPoolLinks([link]);
      const only = n => new Set(team.accounts.filter(a => a.name !== n).map(a => a.index));
      for (const n of ['a1', 'g1']) assert.ok(team.acquireAccount(ri('q', n), only(n)), `q works on ${n}`);
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test', 'x-maxpool-session': 's1', 'x-maxpool-profile': 'all' },
        body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 5, messages: [{ role: 'user', content: 'hello' }] }),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /message_stop/);
    });
    const asked = seen.filter(([, share]) => share).map(([pin]) => pin);
    assert.equal(new Set(asked).size, asked.length, `no row is asked twice not to overlap: ${JSON.stringify(seen)}`);
    assert.ok(seen.length <= 5, `a few attempts, not a loop: ${seen.length}`);
  } finally { edge.setPoolLinks([]); await close(mac); await close(cloud); await close(upstream); }
});

test('fixed: when someone leaves, their learned accounts are released at the next re-size', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2'), claude('a3')], { ...P('fixed'), people: ['p', 'q', 'gone'] });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); hold(m, 'a3', 'gone');
  // The roster loses `gone` and gains `new`; the assignment map still names them.
  cfg.people = new Set(['p', 'q', 'new']);
  assert.equal(turn(m, ri('new', 'n0')).name, null, 'the departed person\'s account is still theirs before the re-size');
  m.perPerson.resize(Date.now() + 1000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a3'), null, 'released: nobody on the roster holds it');
  assert.equal(turn(m, ri('new', 'n1')).name, 'a3', 'free for whoever needs it');
});

test('fixed: an account a departed person left busy is released once that work ends', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2')], { ...P('fixed'), people: ['p', 'gone'] });
  hold(m, 'a1', 'gone'); hold(m, 'a2', 'p');
  const onA1 = turn(m, ri('gone', 'w1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  assert.equal(onA1.name, 'a1');
  cfg.people = new Set(['p']);
  m.perPerson.resize(Date.now() + 1000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), 'gone', 'not moved while its person\'s request runs');
  release(m, onA1);
  m.perPerson.resize(Date.now() + 1000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), null, 'released at the next re-size');
});

test('reassignment changes access immediately without interrupting existing work', () => {
  for (const policy of [undefined, 'exclusive', 'last-resort']) {
    const { m, cfg } = pool([claude('a1')], { ...P(policy), settings: { a1: LOCK('q') } });
    const flying = turn(m, ri('q', 'w1'), { keep: true });
    assert.equal(flying.name, 'a1');
    cfg.settings.a1 = LOCK('p');
    assert.equal(turn(m, ri('q', 'w2')).name, null, 'the previous owner cannot start more work');
    assert.equal(turn(m, ri('p', 'p1')).name, policy === 'exclusive' ? null : 'a1', 'only exclusive forbids overlap');
    assert.equal(m.perPerson.activeCount(byName(m, 'a1'), 'q'), 1, 'the old request is still running');
    release(m, flying);
    assert.equal(turn(m, ri('p', 'p2')).name, 'a1');
  }
});

test('one person at a time: a request with no idle account waits in the server hold and is served when one frees', async () => {
  // The real proxy: its wait loop asks hasAvailableRoute on every tick. Under this policy
  // that call must stop after one step (it recursed without end before this test).
  const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  let held;
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const tok = String(req.headers.authorization || req.headers['x-api-key'] || '').replace('Bearer ', '');
    seen.push(tok);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n');
    if (seen.length === 1) held = res;
    else res.end(stop);
  });
  const upPort = await listen(upstream);
  const am = new AccountManager([oauth('a1')], 0.9, { routingMode: 'balance' });
  const proxy = createProxyServer(am, {
    proxy: { clients: [{ name: 'p', key: 'mp-p' }, { name: 'q', key: 'mp-q' }] },
    upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: true }, routing: { perPerson: { enabled: true, policy: 'exclusive' } },
  });
  const port = await listen(proxy);
  const post = (key, session) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-maxpool-session': session, accept: 'text/event-stream' },
    body: JSON.stringify({ model: 'claude-opus-4-8', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] }),
    signal: AbortSignal.timeout(10_000),
  }).then(async r => ({ status: r.status, text: await r.text() }));
  const until = async (cond, what) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setTimeout(r, 20)); assert.ok(cond(), what); };
  try {
    await captureLog(async () => {
      const first = post('mp-q', 'sess-q');                       // takes a1; its answer is held open
      await until(() => held, 'the first request reached the account');
      const waiter = post('mp-p', 'sess-p').then(r => ({ ...r, tag: 'served' }), e => ({ status: 0, text: String(e), tag: 'error' }));
      await until(() => am.queueState.waiting.some(t => t.requestInfo.caller === 'p'), 'P entered the server queue');
      assert.equal(am.perPerson.activeCount(byName(am, 'a1'), 'q'), 1, 'Q still holds the only account');
      assert.equal(am.hasAvailableRoute({ caller: 'p', sessionKey: 's-p', profile: 'all' }), false, 'the wait loop\'s route check answers (no stack overflow) and finds no route');
      assert.equal(seen.length, 1, 'P\'s request has not reached any account: it is waiting, not refused');
      held.end(stop);
      assert.equal((await first).status, 200);
      const got = await waiter;
      assert.equal(got.status, 200, `the waiting request is served once the account frees: ${got.text}`);
      assert.deepEqual(seen, ['tok-a1', 'tok-a1'], 'the second request also reached the upstream');
      assert.equal(am.queueState.waiting.length, 0);
    });
  } finally {
    if (held && !held.writableEnded) held.end(stop);
    await close(proxy); await close(upstream);
  }
});

test('the earlier rules, with no policy set: an unused account lapses even while a request runs on it', () => {
  // Under a policy an account in use is never lapsed; with none the earlier rule stands.
  const { m } = pool([claude('a1'), claude('a2')], { perPerson: { enabled: true } });
  hold(m, 'a1', 'q');
  const onA1 = turn(m, ri('q', 'old'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  assert.equal(onA1.name, 'a1');
  m.perPerson.maintain(Date.now() + 8 * 86400_000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), null, 'lapsed under the earlier rule, request in flight or not');
  release(m, onA1);
});

test('the earlier rules, with no policy set: a holder above its target gives back an account, even one in use', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')], { perPerson: { enabled: true }, people: ['p', 'q'] });
  const now = Date.now();
  for (const i of [1, 2, 3]) hold(m, `a${i}`, 'p', { lastUse: now - i * 1000 });
  // No served use: every target is 1, so p (holding 3) gives back its two least recently used.
  // The least recent, a3, has a request running: under a policy it would be left alone.
  // Acquire without delivering the first byte: lastUse must not have been refreshed.
  const lease = m.acquireAccount(ri('p', 'busy'), new Set([byName(m, 'a1').index, byName(m, 'a2').index]));
  assert.equal(lease.account.name, 'a3');
  m.perPerson.resize(Date.now() + 1000, m.perPerson.config());
  assert.deepEqual([m.perPerson.ownerOf('a1'), m.perPerson.ownerOf('a2'), m.perPerson.ownerOf('a3')], ['p', null, null],
    'the earlier re-size moves an account in use too');
  m.releaseAccount(lease);
});

test('the earlier rules, with no policy set: only served use earns a share, so a newcomer gets none', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')], { perPerson: { enabled: true }, people: ['p', 'q', 'new'] });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); hold(m, 'a3', 'q', { lastUse: 1 });
  m.perPerson.use.set('p', { anthropic: { [new Date().toISOString().slice(0, 10)]: 10 } });
  m.perPerson.resize(Date.now() + 1000, m.perPerson.config());
  assert.deepEqual(m.perPerson.targets.anthropic, { p: 3, q: 1 }, 'no target for an unserved newcomer');
  assert.deepEqual([m.perPerson.ownerOf('a1'), m.perPerson.ownerOf('a2'), m.perPerson.ownerOf('a3')], ['p', 'q', null]);
});

test('the earlier rules, with no policy set, still borrow (an upgrade changes nothing by itself)', () => {
  const { m } = pool([claude('a1')]);
  hold(m, 'a1', 'q');
  const t = turn(m, ri('p', 'e1'));
  assert.equal(t.name, 'a1');
  assert.equal(t.kind, 'borrowed');
});

test('balance: no per-person preference, no claim, no assignment', () => {
  const { m } = pool([claude('a1')], P('balance'));
  const q = turn(m, ri('q', 'b1'), { keep: true });
  assert.equal(q.name, 'a1');
  const p = turn(m, ri('p', 'b2'), { keep: true });
  assert.equal(p.name, 'a1', 'a single account serves both');
  assert.equal(p.kind, null, 'the base pick stands, with no per-person placement');
  assert.equal(p.info, null, 'and nothing is booked as a placement');
  release(m, q); release(m, p);
  assert.equal(m.perPerson.ownerOf('a1'), null, 'no learned assignment either');
  // The same pool under a policy that does learn: the guard removed, this would book one.
  const learning = pool([claude('a1')], P('exclusive')).m;
  assert.equal(turn(learning, ri('q', 'c1')).info?.kind, 'handoff');
  assert.equal(learning.perPerson.ownerOf('a1'), 'q');
});

test('an assigned account serves only its person in every policy, switch on or off, and is never handed off', () => {
  for (const policy of SHARING_POLICIES) {
    for (const enabled of [true, false]) {
      const { m } = pool([claude('a1'), claude('a2')], { ...P(policy, { enabled }), settings: { a1: LOCK('q') } });
      byName(m, 'a2').enabled = false;
      const tag = `${policy}${enabled ? '' : ' (switch off)'}`;
      assert.equal(turn(m, ri('p', `x-${tag}`)).name, null, `${tag}: P never gets Q's account, even idle and alone`);
      assert.equal(turn(m, ri('legacy-key', `l-${tag}`)).name, null, `${tag}: nor does a caller without a name`);
      assert.equal(turn(m, ri('q', `y-${tag}`)).name, 'a1', `${tag}: Q uses it`);
    }
  }
});

test('an assigned account holds with no policy chosen and per-person routing off, and on a Kimi row', () => {
  const { m } = pool([claude('a1'), kimi('k1')], { perPerson: { enabled: false }, settings: { a1: LOCK('q'), k1: LOCK('q') } });
  assert.equal(turn(m, ri('p', 'n1')).name, null, 'no policy, switch off: Q\'s account is still Q\'s');
  assert.equal(turn(m, ri('q', 'n2')).name, 'a1');
  assert.equal(turn(m, ri('p', 'k1', { onlyProvider: 'kimi' })).name, null, 'a Kimi row (outside per-person families) is locked too');
  assert.equal(turn(m, ri('q', 'k2', { onlyProvider: 'kimi' })).name, 'k1');
});

test('an older exclusive setting with no policy keeps its earlier meaning', () => {
  const { m, cfg } = pool([claude('a1')], { perPerson: { enabled: false }, settings: { a1: { assignedTo: 'q', exclusive: true } } });
  assert.equal(turn(m, ri('p', 'o1')).name, 'a1', 'switch off: the old rule, anyone');
  cfg.routing.perPerson.enabled = true;
  assert.equal(turn(m, ri('p', 'o2')).name, null, 'switch on: only Q');
  assert.equal(turn(m, ri('q', 'o3')).name, 'a1');
});

test('an assigned account whose person left the team stays off until it is reassigned', () => {
  const { m, cfg } = pool([claude('a1')], { ...P('last-resort'), settings: { a1: LOCK('gone') } });
  assert.equal(turn(m, ri('p', 'g1')).name, null);
  cfg.settings.a1 = LOCK('p');
  assert.equal(turn(m, ri('p', 'g2')).name, 'a1', 'reassigned: the new person uses it at once');
  delete cfg.settings.a1;
  assert.equal(turn(m, ri('q', 'g3')).name, 'a1', 'back to automatic: anyone');
});

test('a linked pool is told about assignments, never about who happens to be working right now', () => {
  const { m } = pool([claude('a1'), claude('a2')], { ...P('exclusive'), settings: { a2: LOCK('q') } });
  turn(m, ri('q', 'l1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  const st = m.annotateLinkUsable({ accounts: [{ name: 'a1', perPerson: {} }, { name: 'a2', perPerson: {} }] }, 'p');
  assert.equal(st.accounts[0].perPerson.linkUsable, true, 'in use now, but not off limits');
  assert.equal(st.accounts[1].perPerson.linkUsable, false, 'Q\'s account is off limits to P');
});

test('status: "Assigned to" names hand assignments only; the last person to use it is separate', () => {
  const { m } = pool([claude('a1'), claude('a2')], { ...P('exclusive'), settings: { a2: LOCK('q') } });
  turn(m, ri('p', 's1'), { excluded: new Set([byName(m, 'a2').index]) });
  const a1 = m.perPerson.accountStatus(byName(m, 'a1'));
  assert.equal(a1.assignedTo, null);
  assert.equal(a1.lastPerson, 'p');
  const a2 = m.perPerson.accountStatus(byName(m, 'a2'));
  assert.equal(a2.assignedTo, 'q');
  assert.equal(a2.exclusiveEffective, true);
  assert.equal(m.perPerson.summary().policy, 'exclusive');
});

test('a failed or cancelled request gives the account back: nobody is left looking busy', () => {
  const { m } = pool([claude('a1')], P('exclusive'));
  const q = turn(m, ri('q', 'a1'), { keep: true });
  assert.equal(turn(m, ri('p', 'p1')).name, null, 'Q is on it');
  m.releaseAccount(q.lease, { status: 429, error: 'rate_limited' });
  assert.equal(m.perPerson.activeOthers(byName(m, 'a1'), 'p'), 0);
  byName(m, 'a1').status = 'active'; byName(m, 'a1').rateLimitedUntil = null;
  const q2 = turn(m, ri('q', 'a2'), { keep: true });
  m.releaseAccount(q2.lease, { neutral: true, error: 'client_cancelled' });
  assert.equal(m.perPerson.activeOthers(byName(m, 'a1'), 'p'), 0);
});

test('renaming an account with work on it keeps that work visible', () => {
  const { m } = pool([claude('a1'), claude('a2')], P('exclusive'));
  const q = turn(m, ri('q', 'r1'), { keep: true, excluded: new Set([byName(m, 'a2').index]) });
  assert.equal(q.name, 'a1');
  byName(m, 'a1').name = 'a1-renamed';
  assert.equal(turn(m, ri('p', 'r2'), { excluded: new Set([byName(m, 'a2').index]) }).name, null, 'still Q\'s while Q\'s request runs');
  release(m, q);
  assert.equal(turn(m, ri('p', 'r3'), { excluded: new Set([byName(m, 'a2').index]) }).name, 'a1-renamed', 'and free once it ends');
});

// ── Terminal ────────────────────────────────────────────────────────────────────────────

const { strip } = __tuiTest;
function frameAt(tui, columns) {
  const saved = { columns: process.stdout.columns, rows: process.stdout.rows, write: process.stdout.write };
  let buf = '';
  process.stdout.columns = columns; process.stdout.rows = 40;
  process.stdout.write = s => { buf += s; return true; };
  try { tui._render(); } finally { Object.assign(process.stdout, saved); }
  return strip(buf).split(/\r?\n/);
}

function wired(perPerson, clients = []) {
  const { m, cfg } = pool([claude('c1'), claude('c2')], { perPerson });
  const config = {
    proxy: { port: 3456, clients: clients.map(name => ({ name, key: `key-${name}` })) },
    routing: cfg.routing,
    accounts: [{ name: 'c1', type: 'oauth', accountUuid: 'U-c1' }, { name: 'c2', type: 'oauth', accountUuid: 'U-c2' }],
  };
  // The router reads the live config the terminal writes, as the server wires it.
  m.setPerPersonSource({
    getConfig: () => config.routing?.perPerson,
    getClientNames: () => new Set(clients),
    getAccountSettings: name => {
      const e = config.accounts.find(a => a.name === name);
      return e?.assignedTo ? { assignedTo: e.assignedTo, exclusive: e.exclusive === true, locked: e.locked === true } : null;
    },
  });
  const tui = new TUI({ accountManager: m, config, saveConfig: async () => {} });
  return { tui, config, m };
}

/** Open the routing screen, open the sharing list and set the choice `steps` rows down from
 *  the one in force (negative: up). */
async function choose(tui, steps) {
  if (tui.mode !== 'routingPanel') { tui.mode = 'normal'; tui._key('m'); }
  tui._key('x');
  for (let i = 0; i < Math.abs(steps); i++) tui._key(steps > 0 ? 'down' : 'up');
  tui._key('enter');
  await tick(); await tick();
}

test('x on the routing screen lists the policies, saves only the one chosen, and routing follows', async () => {
  const { tui, config, m } = wired({ enabled: true });
  const saved = [];
  tui.saveConfig = async (_c, _change, patch) => { saved.push(patch); };
  tui._key('m');
  const row = () => frameAt(tui, 80).find(l => /^ e Per-person routing/.test(l)) || '';
  assert.match(row(), /x Sharing no policy/);
  tui._key('x');
  const list = frameAt(tui, 80).join('\n');
  for (const label of ['No policy  (in force)', 'Fixed assignments', 'One person at a time', 'Share as last resort', 'Balance across everyone']) assert.ok(list.includes(label), `${label}\n${list}`);
  tui._key('down'); tui._key('down');
  assert.equal(m.perPerson.policy(), null, 'moving through the list changes nothing');
  tui._key('esc');
  assert.equal(saved.length, 0, 'and Esc saves nothing');
  for (const [expected, short] of [['fixed', 'fixed'], ['exclusive', 'one at a time'], ['last-resort', 'last resort'], ['balance', 'balance']]) {
    await choose(tui, 1);
    assert.equal(m.perPerson.policy(), expected);
    assert.ok(row().includes(`x Sharing ${short}`), row());
    assert.ok(__tuiTest.cellWidth(row()) <= 80, 'the row fits 80 columns');
  }
  assert.deepEqual(saved[0], { perPerson: { policy: 'fixed' } }, 'one field, nothing else');
  assert.equal(config.routing.perPerson.policy, 'balance');
  await choose(tui, -4);
  assert.equal(m.perPerson.policy(), null, 'No policy is the way back');
  assert.deepEqual(saved.at(-1), { perPerson: { policy: null } }, 'the switch is left as it is');
  const before = saved.length;
  await choose(tui, 0);
  assert.equal(saved.length, before, 'choosing the one in force saves nothing');
});

test('choosing a policy while per-person routing is off turns it on, in the same save', async () => {
  const { tui, m } = wired({ enabled: false });
  const saved = [];
  tui.saveConfig = async (_c, _change, patch) => { saved.push(patch); };
  await choose(tui, 1);
  assert.deepEqual(saved, [{ perPerson: { policy: 'fixed', enabled: true } }]);
  assert.equal(m.perPerson.policy(), 'fixed');
});

test('a failed save leaves the policy as it was and says so', async () => {
  const { tui, m } = wired({ enabled: true, policy: 'exclusive' });
  tui.saveConfig = async () => { throw new Error('disk full'); };
  await choose(tui, 1);
  assert.equal(m.perPerson.policy(), 'exclusive');
  assert.match(frameAt(tui, 80).join('\n'), /Could not save: disk full/);
});

test('last resort keeps the whole request when an edited move-over table is in force', () => {
  // The table reads a copy of the request ({ ...ri }); a pinned chat of another provider is
  // where that copy is taken, so a view that lost its fields there would lose the person.
  const { m } = pool([claude('c1'), glm('g1')], P('last-resort'));
  m.scheduler.moveTable = editTable(m.scheduler, 'claude', 'zai', 'when-out');
  const seen = [];
  const inner = m._matchesRequest.bind(m);
  m._matchesRequest = (account, profile, r, o) => { if (r._ppNoOverlap) seen.push(r.caller); return inner(account, profile, r, o); };
  m.getActiveAccount({ ...ri('p', 'mt1'), homeProvider: 'claude', pinAccount: 'g1' });
  assert.ok(seen.length > 0, 'the no-overlap pass ran');
  assert.ok(seen.every(c => c === 'p'), `every check saw the caller: ${seen}`);
});

test('o assigns an account to one person, refuses unknown names, and blank makes it automatic', async () => {
  const { tui, config, m } = wired({ enabled: false }, ['p', 'q']);
  const changes = [];
  tui.saveConfig = async (_c, change) => { changes.push(change); };
  const assign = async (text) => {
    tui.mode = 'accounts';
    tui._key('o');
    assert.equal(tui.mode, 'select');
    const idx = tui.selIdx;
    tui._key('enter');
    assert.equal(tui.mode, 'input');
    for (const ch of text) tui._key(ch);
    tui._key('enter');
    await tick();
    return m.accounts[idx];
  };
  const acct = await assign('q');
  const entry = config.accounts.find(a => a.name === acct.name);
  assert.equal(entry.assignedTo, 'q');
  assert.equal(entry.exclusive, true);
  assert.equal(entry.locked, true, 'a terminal assignment is a lock in every mode');
  assert.deepEqual(changes[0].fields, ['assignedTo', 'exclusive', 'locked']);
  assert.equal(m.perPerson.excludes(acct, { caller: 'p' }), true, 'P is kept off at once, with no policy and the switch off');
  assert.equal(m.perPerson.excludes(acct, { caller: 'q' }), false);

  await assign('nobody');
  assert.equal(changes.length, 1, 'an unknown name saves nothing');
  assert.equal(config.accounts.find(a => a.name === acct.name).assignedTo, 'q');

  await assign('');
  assert.equal(changes.length, 2);
  assert.equal(config.accounts.find(a => a.name === acct.name).assignedTo, undefined);
  assert.equal(m.perPerson.excludes(acct, { caller: 'p' }), false, 'automatic again');
});

test('o explains what is missing instead of opening an empty list', () => {
  const { tui } = wired({ enabled: true, policy: 'last-resort' }, []);
  const logs = [];
  tui._addLog = l => logs.push(l);
  tui.mode = 'accounts';
  tui._key('o');
  assert.equal(tui.mode, 'accounts');
  assert.match(logs.join('\n'), /add them to proxy\.clients/);
});

test('the accounts footer names o Assign where an 80-column terminal shows it', () => {
  const { tui } = wired({ enabled: true });
  tui.mode = 'accounts';
  // The footer lists more keys than 80 columns hold; a real terminal cuts its tail. What the
  // user sees is the first 80 cells, and o Assign must be among them.
  const line = frameAt(tui, 80).find(l => l.includes('Add account')) || '';
  assert.match(line, /o Assign/, 'the footer names the key');
  const plain = strip(line);
  const at = plain.indexOf('o Assign');
  assert.ok(at >= 0 && __tuiTest.cellWidth(plain.slice(0, at)) + 'o Assign'.length <= 80,
    `o Assign ends inside 80 columns (it starts at ${__tuiTest.cellWidth(plain.slice(0, at))})`);
  // Control: the key that follows Assign is the one that no longer fits, not Assign itself.
  assert.ok(__tuiTest.cellWidth(plain) > 80, 'the footer is wider than 80 columns, so the cut is real');
});
