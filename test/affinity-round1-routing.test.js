// PER-PERSON ROUTING — regression pins for the round-1 review's routing findings
// (2026-12-10). Each test names its finding; each was seen RED on the code before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditServedLine } from '../src/per-person-routing.js';
import { pool, claude, ri, turn, hold, busy, byName } from './affinity-fixture.js';

const served = logs => logs.filter(l => l.startsWith('[Maxpool] served '));
const row = (name, { room = true, rank = [0, 0], score = 1 } = {}) => ({ account: { name }, room, rank, score });

// ── NEW-1: sticky mode honours the per-person return and new-chat placement ──────────
test('NEW-1 sticky: H full → B; H free → back to H exactly once; a sibling chat in the terminal', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')], { mode: 'sticky' });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); hold(m, 'a3', 'q');
  busy(m, 'a1', 6);
  const t1 = turn(m, ri('p', 'b'));
  assert.equal(t1.kind, 'borrowed');
  const borrowedOn = t1.name;
  busy(m, 'a1', 0);
  const t2 = turn(m, ri('p', 'b'));
  assert.equal(t2.name, 'a1', 'the second sticky turn goes home');
  assert.equal(t2.kind, 'return-home');
  for (let i = 0; i < 3; i++) assert.equal(turn(m, ri('p', 'b')).name, 'a1', `stays home, turn ${i + 3}`);
  assert.equal(m.getStatus().perPerson.last7d.returnHome, 1, 'moved home exactly once');
  // A sibling chat of the same terminal (same session binding), started now: it is a new
  // chat and P's own account has room, so it is not left on the borrowed account.
  const sib = turn(m, ri('p', 'sibling'));
  assert.equal(sib.name, 'a1');
  assert.notEqual(sib.name, borrowedOn);
});

test('NEW-1 sticky: a new chat in a terminal bound to someone else\'s account goes to its own account with room', () => {
  const { m } = pool([claude('a1'), claude('a2')], { mode: 'sticky' });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  busy(m, 'a1', 6);
  assert.equal(turn(m, ri('p', 'first')).name, 'a2');      // the terminal is now bound to a2
  busy(m, 'a1', 0);
  const n = turn(m, ri('p', 'second'));
  assert.equal(n.name, 'a1');
  assert.equal(n.kind, 'own');
});

test('NEW-1 sticky: home without room keeps the binding (no move, no wait added)', () => {
  const { m } = pool([claude('a1'), claude('a2')], { mode: 'sticky' });
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  busy(m, 'a1', 6);
  assert.equal(turn(m, ri('p', 'b')).name, 'a2');
  assert.equal(turn(m, ri('p', 'b')).name, 'a2');
});

// ── R1: the "worse state" comparator counts only unassigned rows WITH room ──────────
test('R1: a full unassigned row with a better state does not shut a roomy home out', () => {
  const { m } = pool([claude('H'), claude('F'), claude('B')]);
  hold(m, 'H', 'p'); hold(m, 'B', 'q');
  const cfg = m.perPerson.config();
  const H = row('H', { rank: [1, 0] }); const F = row('F', { room: false, rank: [0, 0] }); const B = row('B');
  const fresh = m.perPerson.choose({ person: 'p', cfg, cands: [H, F, B], best: F.account });
  assert.equal(fresh.account.name, 'H', 'new chat: own soft-tier row with room over a full unassigned row');
  assert.equal(fresh.kind, 'own');
  const back = m.perPerson.choose({ person: 'p', cfg, cands: [H, F, B], best: B.account, last: 'B', convo: null });
  assert.equal(back.account.name, 'H', 'borrowed chat: the return home is not suppressed by a full row');
  assert.equal(back.kind, 'return-home');
  // Converse: the healthier unassigned row HAS room → it wins over the worse home.
  const roomyF = row('F', { room: true, rank: [0, 0] });
  const conv = m.perPerson.choose({ person: 'p', cfg, cands: [H, roomyF, B], best: B.account });
  assert.equal(conv.account.name, 'F');
  assert.equal(conv.kind, 'unassigned');
});

// ── NEW-4: no preference return once the return is off or spent ──────────────────
test('NEW-4: last=B, best=F, H has room: with the return off or spent, H is never substituted', () => {
  const { m, cfg } = pool([claude('H'), claude('F'), claude('B')]);
  hold(m, 'H', 'p'); hold(m, 'B', 'q');
  const cands = [row('H', { score: 5 }), row('F', { score: 1 }), row('B', { score: 3 })];
  const F = cands[1].account;
  const spent = m.perPerson.choose({ person: 'p', cfg: m.perPerson.config(), cands, best: F, last: 'B', convo: { returned: true } });
  assert.notEqual(spent.account.name, 'H', 'return already spent');
  cfg.routing.perPerson.returnHome = false;
  const off = m.perPerson.choose({ person: 'p', cfg: m.perPerson.config(), cands, best: F, last: 'B', convo: null });
  assert.notEqual(off.account.name, 'H', 'returns switched off');
  // B genuinely unavailable: the chat must move, and its own account is the right place.
  const gone = m.perPerson.choose({ person: 'p', cfg: m.perPerson.config(), cands: cands.filter(c => c.account.name !== 'B'), best: F, last: 'B', convo: { returned: true } });
  assert.equal(gone.account.name, 'H');
});

// ── tests-F6: the no-hop branch is what keeps an eligible B against the base scorer ──
test('tests-F6: base scorer picks another person\'s C; affinity keeps the chat on its ONE borrowed B', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q'); hold(m, 'a3', 'r');
  m.scheduler.claudeWarmHold = false;        // outlast the base warm hold
  m.scheduler.cacheAffinityBonus = 0;         // and the base cache-affinity discount
  busy(m, 'a1', 6);
  const B = turn(m, ri('p', 'b')).name;
  const C = B === 'a2' ? 'a3' : 'a2';
  busy(m, B, 5); busy(m, C, 0);              // B still eligible (5 < 6), C idle
  const base = m.getActiveAccount({ ...ri('p', 'b'), caller: null });
  assert.equal(base.name, C, 'the base scorer alone would hop to C');
  const t = turn(m, ri('p', 'b'));
  assert.equal(t.name, B);
  assert.equal(t.kind, 'borrowed');
});

// ── R3: a warm link pin opens only for a real return-home destination ─────────────
const warmSetup = (members = ['B', 'H', 'F']) => {
  const { m } = pool([claude('B'), claude('H'), claude('F')]);
  hold(m, 'B', 'q'); hold(m, 'H', 'p');
  m.perPerson.commit(m.perPerson.provisional({ person: 'p', account: byName(m, 'B'), family: 'anthropic', key: 's-p:warm' }));
  m.conversationLastAccount.set('s-p:warm', 'B');
  busy(m, 'B', m._pinBusyLimit(byName(m, 'B')));
  const r = ri('p', 'warm', { pinAccount: 'B', pinHop: '1', pinWarm: true, pinEligible: new Set(members) });
  return { m, r };
};
test('R3: healthy H in the offered set → the warm borrowed pin goes home', () => {
  const { m, r } = warmSetup();
  const t = turn(m, r);
  assert.equal(t.name, 'H');
  assert.equal(t.kind, 'return-home');
});
for (const [why, prep] of [
  ['H cooling', ({ m }) => { byName(m, 'H').cooldownUntil = Date.now() + 60_000; }],
  ['H excluded', ({ m }) => ({ excluded: new Set([byName(m, 'H').index]) })],
  ['H out of the offered set', null],
  ['H in a worse state than a roomy F', ({ m }) => { const h = byName(m, 'H'); h.quota.unified7d = 0.9; h.quota.unified7dReset = Date.now() + 3 * 86400_000; }],
]) {
  test(`R3: ${why} → today's busy refusal on the warm holder, not a move to F`, () => {
    const s = warmSetup(prep ? ['B', 'H', 'F'] : ['B', 'F']);
    const opts = (prep && prep(s)) || {};
    const t = turn(s.m, s.r, opts);
    assert.equal(t.name, null);
    assert.equal(s.r.pinRefusedBusy, true);
    assert.equal(s.r.pinRefusal, 'busy');
  });
}

// ── NEW-3: the person is stored beside the conversation ──────────────────────────
test('NEW-3: two people, same first message, no session header: separate placements and return allowances', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a1', 'p');
  const same = (caller) => ri(caller, 'x', { sessionKey: null, affinityKey: 'same-system+first-message' });
  assert.equal(turn(m, same('p')).name, 'a1');
  const r = turn(m, same('r'));
  assert.notEqual(r.name, 'a1', 'R is not mistaken for a chat borrowing P\'s account');
  assert.equal(r.kind, 'claimed');
  // Independent return allowances.
  m.perPerson._setConversation('p', 'same-system+first-message', { last: 'a1', borrowedOn: null, returned: true });
  assert.equal(m.perPerson.conversation('same-system+first-message', 'r')?.returned ?? false, false);
  assert.equal(m.perPerson.conversation('same-system+first-message', 'p').returned, true);
  // The legacy key itself is never namespaced.
  assert.ok(m.conversationLastAccount.has('same-system+first-message'));
});

// ── R2 + off-F1 + NEW-2 (manager level): provisional claim, commit on delivery ─────
test('R2: two overlapping leases on one account: an unserved one never undoes the served one', () => {
  const { m } = pool([claude('a1')]);
  const r1 = ri('p', 'one'); const r2 = ri('p', 'two');
  const l1 = m.acquireAccount(r1); const l2 = m.acquireAccount(r2);
  assert.equal(l1.account.name, 'a1'); assert.equal(l2.account.name, 'a1');
  assert.equal(m.perPerson.ownerOf('a1'), null, 'nothing committed at acquire');
  assert.equal(m.perPerson.routingOwnerOf('a1'), 'p', 'but the claim is reserved for P');
  m.releaseAccount(l1, { status: 503 });     // refused before any byte
  m.commitPerPersonServed(r2, l2.account);
  m.releaseAccount(l2, { status: 200, success: true });
  assert.equal(m.perPerson.ownerOf('a1'), 'p');
  assert.equal(m.perPerson.reservations.size, 0);
  assert.equal(m.getStatus().perPerson.last7d.served, 1);
});

test('R2: a pending claim by P keeps Q off the account; a discarded one frees it', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  const rp = ri('p', 'c');
  const lp = m.acquireAccount(rp);
  const q = turn(m, ri('q', 'c'));
  assert.notEqual(q.name, lp.account.name, 'Q does not claim the row P is claiming');
  m.releaseAccount(lp, { status: 503 });
  assert.equal(m.perPerson.routingOwnerOf(lp.account.name), null);
});

test('R2: a failed attempt home does not spend the one return; the next turn still goes home', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  busy(m, 'a1', 6);
  assert.equal(turn(m, ri('p', 'b')).name, 'a2');
  busy(m, 'a1', 0);
  const r = ri('p', 'b');
  const home = m.acquireAccount(r);
  assert.equal(home.account.name, 'a1');
  m.releaseAccount(home, { status: 529 });                 // home failed before a byte
  const over = m.acquireAccount(r, new Set([byName(m, 'a1').index]));
  assert.equal(over.account.name, 'a2');
  m.noteConversationServed(r, over.account); m.commitPerPersonServed(r, over.account);
  m.releaseAccount(over, { status: 200, success: true });
  assert.equal(m.perPerson.conversation('s-p:b', 'p').returned, false, 'the return is not spent');
  const next = turn(m, ri('p', 'b'));
  assert.equal(next.name, 'a1');
  assert.equal(next.kind, 'return-home');
  assert.equal(m.getStatus().perPerson.last7d.returnHome, 1);
});

// ── PP-6: a forwarded count_tokens is one service, never a conversation turn ────────
test('PP-6: a forwarded count_tokens books one served line but never moves or spends the conversation', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  busy(m, 'a1', 6);
  assert.equal(turn(m, ri('p', 'b')).name, 'a2');
  busy(m, 'a1', 0);
  const count = turn(m, ri('p', 'b', { isCountTokens: true }));
  assert.equal(served(count.logs).length, 1, 'the count is booked as one service');
  assert.equal(m.perPerson.conversation('s-p:b', 'p').returned, false, 'the return is not spent');
  assert.equal(m.perPerson.conversation('s-p:b', 'p').last, 'a2', 'the conversation did not move');
  const next = turn(m, ri('p', 'b'));
  assert.equal(next.kind, 'return-home');
  assert.equal(m.getStatus().perPerson.last7d.returnHome, 1);
});

// ── NEW-7: the decision snapshot makes SC 2 auditable from the served line ──────────
test('NEW-7: the audit flags a wrong new borrow, passes a necessary one and separates legacy pins', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  hold(m, 'a1', 'p'); hold(m, 'a2', 'q');
  busy(m, 'a1', 6);
  const needed = served(turn(m, ri('p', 'need')).logs)[0];
  assert.match(needed, /placement=borrowed turn=new own_room=0 free_room=0$/);
  assert.equal(auditServedLine(needed).violation, false);
  busy(m, 'a1', 0);
  // A deliberately wrong decision (a routing bug) borrows Q's account while P's has room.
  const orig = m.perPerson.choose.bind(m.perPerson);
  m.perPerson.choose = (args) => { const c = orig(args); return c && { ...c, account: byName(m, 'a2'), kind: 'borrowed' }; };
  const wrong = served(turn(m, ri('p', 'wrong')).logs)[0];
  m.perPerson.choose = orig;
  assert.match(wrong, /placement=borrowed turn=new own_room=1 free_room=0$/);
  assert.equal(auditServedLine(wrong).violation, true);
  const legacy = served(turn(m, ri('p', 'old', { pinAccount: 'a2', pinHop: '1' })).logs)[0];
  assert.equal(auditServedLine(legacy).legacy, true);
  assert.equal(auditServedLine(legacy).violation, false);
  // A label with spaces and '=' cannot shift the fixed fields.
  assert.equal(auditServedLine('[Maxpool] served person=a b=c account=x family=anthropic placement=borrowed turn=new own_room=2 free_room=0').violation, true);
});

// ── PP-7: owner use keeps a learned hold alive with the switch off ─────────────────
test('PP-7: eight days OFF with daily owner use: the hold survives re-enable; an idle owner still lapses', () => {
  const { m, cfg } = pool([claude('a1'), claude('a2')]);
  const day = 86400_000;
  const t0 = Date.now() - 9 * day;
  hold(m, 'a1', 'p', { lastUse: t0 });
  hold(m, 'a2', 'q', { lastUse: t0 });
  cfg.routing.perPerson.enabled = false;
  for (let d = 1; d <= 8; d++) m.perPerson.noteServed({ caller: 'p', account: byName(m, 'a1'), now: t0 + d * day });
  assert.ok(m.perPerson.use.get('p').anthropic, 'use is recorded while off');
  cfg.routing.perPerson.enabled = true;
  m.perPerson.lastSweepAt = 0;
  m.perPerson.maintain(t0 + 8 * day + 1000, m.perPerson.config());
  assert.equal(m.perPerson.ownerOf('a1'), 'p', 'daily use while off kept it');
  assert.equal(m.perPerson.ownerOf('a2'), null, 'an owner who never used it lapses');
});

test('PP-7: history stays bounded with the switch off (pruned without placement)', () => {
  const { m, cfg } = pool([claude('a1')]);
  cfg.routing.perPerson.enabled = false;
  const day = 86400_000;
  const t0 = Date.now() - 60 * day;
  for (let d = 0; d < 60; d++) m.perPerson.noteServed({ caller: 'p', account: byName(m, 'a1'), now: t0 + d * day });
  const days = Object.keys(m.perPerson.use.get('p').anthropic).length;
  assert.ok(days <= 37, `daily history bounded (${days} days kept)`);
});

// ── NEW-6: one enabled inventory for holds, donors and claim limits ────────────────
test('NEW-6: P\'s only row disabled → P claims a replacement; re-enable then re-size releases the extra', () => {
  const { m } = pool([claude('a1'), claude('a2'), claude('a3')]);
  hold(m, 'a1', 'p');
  m.perPerson.targets.anthropic = { p: 1, q: 1 };
  byName(m, 'a1').enabled = false;
  const t = turn(m, ri('p', 'x'));
  assert.equal(t.kind, 'claimed', 'a disabled row holds no place');
  const replacement = t.name;
  assert.equal(m.perPerson.ownerOf(replacement), 'p');
  assert.equal(turn(m, ri('q', 'y')).kind, 'claimed', 'Q claims the remaining row, not the one P uses');
  byName(m, 'a1').enabled = true;
  m.perPerson.use.set('p', { anthropic: { [new Date().toISOString().slice(0, 10)]: 1 } });
  m.perPerson.use.set('q', { anthropic: { [new Date().toISOString().slice(0, 10)]: 3 } });
  m.perPerson.resize(Date.now(), m.perPerson.config());
  const held = ['a1', 'a2', 'a3'].filter(n => m.perPerson.ownerOf(n) === 'p');
  assert.equal(held.length, 1, `P holds one row after the re-size (${held})`);
});

test('NEW-6: a disabled hand-set exclusive row stays configured and comes back on re-enable', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: { a1: { assignedTo: 'p', exclusive: true } } });
  byName(m, 'a1').enabled = false;
  assert.equal(m.perPerson._held('p', 'anthropic').length, 0);
  assert.equal(m.perPerson.canClaim('p', 'anthropic'), true);
  byName(m, 'a1').enabled = true;
  assert.equal(m.perPerson.ownerOf('a1'), 'p');
  assert.equal(m.perPerson.assignmentOf('a1').exclusive, true);
});

// ── link-F5: refusal evidence is selection-local ─────────────────────────────────
test('link-F5: a busy refusal seen in one scan does not stick to a later selection of the same request', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  busy(m, 'a1', m._pinBusyLimit(byName(m, 'a1')));
  const r = ri('p', 'f5', { pinAccount: 'a1', pinHop: '1', pinEligible: new Set(['a1', 'a2']) });
  assert.equal(turn(m, r).name, 'a2', 'served on another member of the set');
  byName(m, 'a1').cooldownUntil = Date.now() + 60_000;     // the pick is now unavailable
  byName(m, 'a2').enabled = false;
  assert.equal(turn(m, r).name, null);
  assert.notEqual(r.pinRefusedBusy, true, 'not told to wait for a slot on an unavailable account');
  assert.equal(r.pinRefusal ?? null, null);
});

// ── tests-F2: an exclusive row does not make its owner queue behind a caller it bars ─
const queued = (m, r) => m.registerQueuedRequest(r, { deadlineAt: Date.now() + 60_000, maxConcurrentQueued: 10, maxQueuedBytes: 1e9 });
test('tests-F2: Q waits, only P\'s exclusive row is free: P is served at once without a ticket', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: { a1: { assignedTo: 'p', exclusive: true } } });
  byName(m, 'a2').cooldownUntil = Date.now() + 60_000;
  const rq = ri('q', 'waits');
  assert.equal(m.hasAvailableRoute(rq), false, 'Q cannot use the exclusive row');
  queued(m, rq);
  const rp = ri('p', 'mine');
  const t = turn(m, rp);
  assert.equal(t.name, 'a1', 'P is not refused by the FIFO gate');
  assert.equal(rp.queueTicket ?? null, null, 'no queue ticket for P');
  assert.equal(m.canAdmitQueuedRequest(rq), true, 'Q is still the head of its own FIFO');
  assert.equal(m.hasAvailableRoute(rq), false, 'and still has nowhere to go');
});

test('tests-F2: once P queued behind Q, P is admitted as soon as its exclusive row frees, not after 60 s', () => {
  const { m } = pool([claude('a1'), claude('a2')], { settings: { a1: { assignedTo: 'p', exclusive: true } } });
  byName(m, 'a2').cooldownUntil = Date.now() + 60_000;
  byName(m, 'a1').cooldownUntil = Date.now() + 60_000;
  const rq = ri('q', 'head'); queued(m, rq);
  const rp = ri('p', 'behind'); queued(m, rp);
  assert.equal(m.canAdmitQueuedRequest(rp), false, 'nothing free yet: FIFO');
  byName(m, 'a1').cooldownUntil = 0;
  assert.equal(m.canAdmitQueuedRequest(rp), true, 'P\'s own exclusive row is free and Q may not use it');
});

test('tests-F2 control: two callers competing for one shared row keep strict FIFO', () => {
  const { m } = pool([claude('a1')]);
  byName(m, 'a1').cooldownUntil = Date.now() + 60_000;
  const rq = ri('q', 'head'); queued(m, rq);
  const rp = ri('p', 'behind'); queued(m, rp);
  byName(m, 'a1').cooldownUntil = 0;
  assert.equal(m.canAdmitQueuedRequest(rp), false, 'P waits its turn behind Q');
  assert.equal(turn(m, ri('r', 'fresh')).name, null, 'a new request without a ticket is refused by the FIFO gate');
});

// ── tests-F5: malformed saved state, then status AND selection ─────────────────────
test('tests-F5: a finite but absurd timestamp is not restored; status and selection keep working', () => {
  const { m } = pool([claude('a1'), claude('a2')]);
  const now = Date.now();
  const bad = {
    v: 1,
    assignments: { a1: { person: 'p', since: 1e20, lastUse: now }, a2: { person: 'q', since: now, lastUse: 1e20 } },
    served: { a1: { p: { lastAt: -5, borrowedAt: 1e20 } } },
    use: { p: { anthropic: { '9999-99-99': 3 } } },
    counters: { '2026-13-45': { served: 1 } },
    conversations: [['p\u0000xyz', { person: 'p', last: 'a1', returned: 'yes' }], ['bare-key', { borrowedOn: 'a1' }]],
    lastResizeAt: 1e20,
  };
  assert.equal(m.restorePerPersonState(bad), true);
  assert.doesNotThrow(() => m.getStatus());
  assert.equal(m.perPerson.ownerOf('a1'), 'p');
  assert.equal(m.perPerson.assignmentOf('a1').since, now, 'a bad `since` falls back to last use');
  assert.equal(m.perPerson.ownerOf('a2'), null, 'an absurd last use is dropped');
  assert.equal(m.perPerson.lastResizeAt, 0);
  assert.ok(turn(m, ri('p', 'after')).name, 'selection still works');
});

test('tests-F5: production entry points: snapshot, boot and takeover all carry the per-person state', () => {
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(index, /perPerson: accountManager\.exportPerPersonState\?\.\(\) \|\| null/, 'snapshot');
  assert.match(index, /if \(savedState\?\.perPerson\) accountManager\.restorePerPersonState\?\.\(savedState\.perPerson\);/, 'boot');
  assert.match(index, /if \(finalState\?\.perPerson\) accountManager\.restorePerPersonState\?\.\(finalState\.perPerson\);/, 'takeover');
});
