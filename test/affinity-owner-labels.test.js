// PER-PERSON ROUTING — round-1 review PP-2 and PP-5.
//
// PP-2: a hand-set owner (accounts[].assignedTo) must name a client EXACTLY. A typo, a case
// variant, or a client that was removed is UNRESOLVED: it stays the row's owner (an exclusive
// row stays off for everyone; it is never made shared, never matched case-insensitively),
// and the status and the log say so, at load and at every sync.
//
// PP-5: the served line's person and account are audit fields: unambiguous and reversible
// for any label (spaces, `=`, quotes, Unicode line separators, bidi marks, long names with a
// common prefix). Display labels escape those controls visibly, on one line, and stay
// distinct when cut to the display bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditField, auditServedLine, cleanLabel } from '../src/per-person-routing.js';
import { pool, claude, ri, turn } from './affinity-fixture.js';

const ch = (...codes) => String.fromCharCode(...codes);

function owners(people, settings) {
  const { m, cfg } = pool([claude('a1'), claude('a2')], { people, settings });
  const all = [];
  m.perPerson.setSources({ log: l => all.push(l) });
  // Only the owner-validation lines (the router logs assignments and served turns too).
  const logs = { get length() { return this.list().length; }, list: () => all.filter(l => l.includes('per-person owner')) };
  return { m, cfg, logs };
}

test('PP-2: a typo\'d exclusive owner keeps the row off for everyone and is reported, once', () => {
  const { m, cfg, logs } = owners(['alice', 'bob'], { a1: { assignedTo: 'alise', exclusive: true } });
  const as = m.perPerson.assignmentOf('a1');
  assert.deepEqual([as.person, as.exclusive, as.manual, as.unresolved], ['alise', true, true, true]);
  for (const p of ['alice', 'bob', 'legacy-key', null]) {
    assert.equal(m.perPerson.excludes(m.accounts[0], ri(p, 'x')), true, `${p} is kept off`);
  }
  assert.deepEqual(m.perPerson.unresolvedOwners(), [{ account: 'a1', assignedTo: 'alise', exclusive: true, near: null }]);
  const st = m.perPerson.accountStatus(m.accounts[0]);
  assert.equal(st.assignedTo, 'alise');
  assert.equal(st.ownerUnresolved, true, 'the status says the owner is not a client');
  assert.deepEqual(m.perPerson.summary().unresolvedOwners, [{ account: 'a1', assignedTo: 'alise', exclusive: true, near: null }]);
  m.perPerson.checkOwners();
  m.perPerson.checkOwners();
  assert.deepEqual(logs.list(), ['[Maxpool] per-person owner not found: account=a1 assignedTo=alise (no client has this name); the account stays off for everyone until it is corrected'],
    'logged once, not at every sync');
  cfg.settings.a1.assignedTo = 'alice';
  m.perPerson.checkOwners();
  assert.equal(logs.list()[1], '[Maxpool] per-person owner resolved: account=a1 no longer names an unknown client');
  assert.equal(m.perPerson.accountStatus(m.accounts[0]).ownerUnresolved, false);
  assert.equal(m.perPerson.excludes(m.accounts[0], ri('alice', 'x')), false, 'corrected: the owner uses it');
});

test('PP-2: a case variant of a client is not that client (never merged); the client is named as a hint', () => {
  const { m, logs } = owners(['alice'], { a1: { assignedTo: 'Alice', exclusive: true } });
  assert.equal(m.perPerson.excludes(m.accounts[0], ri('alice', 'x')), true, 'alice is not Alice');
  assert.equal(turn(m, ri('alice', 'c')).name, 'a2');
  assert.deepEqual(m.perPerson.unresolvedOwners(), [{ account: 'a1', assignedTo: 'Alice', exclusive: true, near: 'alice' }]);
  m.perPerson.checkOwners();
  assert.match(logs.list()[0], /assignedTo=Alice \(a client is named alice; names must match exactly\); the account stays off for everyone/);
});

test('PP-2: a removed client keeps its exclusive row off; a non-exclusive one says it has no owner', () => {
  const { m, logs } = owners(['bob'], { a1: { assignedTo: 'alice', exclusive: true }, a2: { assignedTo: 'carol' } });
  assert.equal(turn(m, ri('bob', 'b')).name, 'a2', 'bob is served on the other row, never on the removed person\'s exclusive one');
  assert.equal(m.perPerson.excludes(m.accounts[0], ri('bob', 'y')), true);
  m.perPerson.checkOwners();
  assert.equal(logs.length, 2);
  assert.match(logs.list()[1], /account=a2 assignedTo=carol \(no client has this name\); no client is its owner until it is corrected$/);
});

test('PP-2: two valid clients differing only in case are two people; each owns only its own row', () => {
  const { m, logs } = owners(['alice', 'Alice'], { a1: { assignedTo: 'Alice', exclusive: true }, a2: { assignedTo: 'alice', exclusive: true } });
  assert.deepEqual(m.perPerson.unresolvedOwners(), [], 'both resolve exactly');
  assert.equal(m.perPerson.excludes(m.accounts[0], ri('Alice', 'x')), false);
  assert.equal(m.perPerson.excludes(m.accounts[0], ri('alice', 'x')), true);
  assert.equal(m.perPerson.excludes(m.accounts[1], ri('alice', 'x')), false);
  assert.equal(m.perPerson.excludes(m.accounts[1], ri('Alice', 'x')), true);
  assert.equal(turn(m, ri('Alice', 'A')).name, 'a1');
  assert.equal(turn(m, ri('alice', 'a')).name, 'a2');
  m.perPerson.checkOwners();
  assert.deepEqual(logs.list(), []);
});

// ── PP-5 ────────────────────────────────────────────────────────────────────────────────

const LS = ch(0x2028);
const RLO = ch(0x202e);
const LONG = 'p'.repeat(300);
const LABELS = ['alice', 'a b=c', 'x account=y family=z', `line${LS}sep`, `para${ch(0x2029)}sep`, `rtl${RLO}evil`, `iso${ch(0x2066)}late`,
  'q"uote\\', 'tab\there', 'nl\nhere', 'é unicode', `${LONG}1`, `${LONG}2`];
const SEPARATORS = new RegExp(`[${ch(10, 13, 0x2028, 0x2029, 0x202e, 0x2066)}]`);

const servedLine = (person, account) => `2026-12-10T00:00:00Z [Maxpool] served person=${auditField(person)} account=${auditField(account)} family=anthropic placement=borrowed turn=new own_room=1 free_room=0`;

test('PP-5: every label round-trips through the served line, which stays one line', () => {
  for (const label of LABELS) {
    const line = servedLine(label, `acct ${label}`);
    assert.doesNotMatch(line, SEPARATORS, `${JSON.stringify(label)}: one line, no reordering mark`);
    const r = auditServedLine(line);
    assert.equal(r.placement, 'borrowed');
    assert.equal(r.violation, true, 'the fixed fields still parse');
    if (label.length <= 256) {
      assert.equal(r.person, label, `${JSON.stringify(label)} reads back exactly`);
      assert.equal(r.account, `acct ${label}`);
    }
  }
  const a = auditServedLine(servedLine(`${LONG}1`, 'x')).person;
  const b = auditServedLine(servedLine(`${LONG}2`, 'x')).person;
  assert.notEqual(a, b, 'two long names with a common prefix stay distinct');
  assert.equal(auditField('alice'), 'alice', 'a plain label prints as before');
  assert.equal(auditField('a b=c'), '"a b=c"');
});

test('PP-5: the router writes the served line with audit fields', () => {
  const { m } = pool([claude('acct one')], { people: ['a b=c'] });
  const { logs } = turn(m, ri('a b=c', 'conv'));
  const line = logs.find(l => l.includes('served person='));
  assert.ok(line, logs.join('\n'));
  const r = auditServedLine(line);
  assert.deepEqual([r.person, r.account, r.family], ['a b=c', 'acct one', 'anthropic']);
});

test('PP-5: an older worker\'s bare line still yields its fixed fields; an ambiguous head yields no person', () => {
  const r = auditServedLine('[Maxpool] served person=a b=c account=x family=anthropic placement=borrowed turn=new own_room=2 free_room=0');
  assert.equal(r.violation, true);
  assert.equal(r.person, null, 'not guessed from an ambiguous head');
  // An older worker printed the label "x account=y family=z" bare: the head that parses is
  // not the whole head, so neither the person nor the account is taken from it.
  const spoof = auditServedLine('[Maxpool] served person=x account=y family=z account=a1 family=anthropic placement=own');
  assert.deepEqual([spoof.person, spoof.account, spoof.placement], [null, null, 'own']);
  const plain = auditServedLine('[Maxpool] served person=max account=a1 family=anthropic placement=own');
  assert.deepEqual([plain.person, plain.account, plain.placement], ['max', 'a1', 'own']);
});

test('PP-5: display labels show controls as visible escapes on one line, and stay distinct when cut', () => {
  for (const label of LABELS) {
    const shown = cleanLabel(label);
    assert.doesNotMatch(shown, SEPARATORS, `${JSON.stringify(label)} renders on one line`);
    assert.ok(shown.length <= 64, `${JSON.stringify(label)} fits the bound`);
  }
  assert.equal(cleanLabel(`rtl${RLO}evil`), 'rtl\\u202eevil', 'the mark is shown, not dropped');
  assert.notEqual(cleanLabel(`a${RLO}b`), cleanLabel('ab'), 'a hidden mark cannot make two names look the same');
  assert.notEqual(cleanLabel(`${LONG}1`), cleanLabel(`${LONG}2`));
  assert.equal(cleanLabel('alice'), 'alice');
});
