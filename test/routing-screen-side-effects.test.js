// The routing screen must not change the router's state, and the status cell must keep
// every row in the same columns. Both were wrong in v1.24.147: the unused-capacity notice
// asked the live router whether each account was available, which marks an account whose
// pause has run out as active, and "5h paused 100%" is one character wider than the cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUI, __tuiTest } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';

const { strip, acctHeader } = __tuiTest;
const HOUR = 3_600_000;
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR, ...extra });
const glm = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 10, ...extra });
const tuiFor = (am) => new TUI({ accountManager: am, config: { proxy: { port: 3456 } }, saveConfig: async () => {} });

const waiting = (am, n = 2, requestInfo = { profile: 'all' }) => {
  am.queueState.waiting.push(...Array.from({ length: n }, () => ({ queuedAt: Date.now(), requestInfo })));
};
// A GLM account whose 60-second refusal pause ran out a second ago. Nothing has marked it
// active yet: the next router call would.
const restedGlm = (am, index) => {
  const a = am.accounts[index];
  a.status = 'throttled';
  a.rateLimitedUntil = Date.now() - 1000;
  a.lastError = 'rate_limited';
  a.lastErrorAt = Date.now() - HOUR;
};

test('drawing the unused-capacity notice leaves the router state as it was', () => {
  const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  restedGlm(am, 1);
  Object.assign(am.accounts[1].quota, { providerSes: 0.2, providerWk: 0.2 });
  // The row also carries a learned limit that has gone an hour with no refusal, and an
  // expired quota window: both are things a screen redraw must not tidy away.
  Object.assign(am.accounts[1], { providerCap: 2, providerCapAt: Date.now() - 61 * 60_000, inFlight: 0 });
  Object.assign(am.accounts[1].quota, { providerWkReset: Date.now() - 1000 });
  waiting(am);
  const tui = tuiFor(am);
  assert.equal(am.accounts[1].status, 'throttled', 'precondition: the GLM account is in its pause');
  const before = JSON.stringify(am.accounts[1], (k, v) => (k === 'remote' ? undefined : v));

  const notices = tui._unusedCapacityNotices();

  // The notice itself: GLM is barred by this pool's own setting and has an idle account.
  assert.match(notices.join('\n'), /Claude → GLM Never: 1 GLM idle, 2 waiting · g to change/);
  // What the screen must not have done.
  assert.equal(am.accounts[1].status, 'throttled', 'the screen marked the account active');
  assert.ok(am.accounts[1].rateLimitedUntil != null, 'the screen cleared the pause');
  assert.equal(am.accounts[1].lastError, 'rate_limited', 'the screen cleared the error');
  assert.equal(JSON.stringify(am.accounts[1], (k, v) => (k === 'remote' ? undefined : v)), before, 'the account row changed');
});

test('asking without writing gives the router\'s own answer, and writing nothing else', () => {
  // Every state the screen must judge. [setup, does the router take it?]
  const cases = [
    ['free', () => {}, true],
    ['pause still running', (am) => { am.accounts[1].status = 'throttled'; am.accounts[1].rateLimitedUntil = Date.now() + 30_000; }, false],
    ['pause ran out', (am) => restedGlm(am, 1), true],
    ['cooldown running', (am) => { am.accounts[1].cooldownUntil = Date.now() + 30_000; }, false],
    ['cooldown ran out', (am) => { am.accounts[1].cooldownUntil = Date.now() - 1_000; }, true],
    ['5h window over', (am) => { Object.assign(am.accounts[1].quota, { providerSes: 1, providerSesReset: Date.now() + HOUR }); }, false],
    ['at its usage cap', (am) => { Object.assign(am.accounts[1], { capUtilization: 0.1, capMode: 'fixed' }); Object.assign(am.accounts[1].quota, { providerSes: 0.3 }); }, false],
    ['week nearly used', (am) => { Object.assign(am.accounts[1].quota, { providerWk: 0.97 }); }, false],   // a reserve row, asked for without allowWeeklyReserve
    ['week used up', (am) => { Object.assign(am.accounts[1].quota, { providerWk: 1 }); }, false],
    ['switched off', (am) => { am.accounts[1].enabled = false; }, false],
    ['exhausted', (am) => { am.accounts[1].status = 'exhausted'; }, false],
    ['upstream throttle running', (am) => { am.accounts[1].provisionalUpstreamUntil = Date.now() + 30_000; }, false],
    // The learned GLM limit of #59 (routing.limits 'off'): a row that refused a request takes no more than it was carrying.
    ['learned GLM limit full', (am) => { Object.assign(am.accounts[1], { providerCap: 1, providerCapAt: Date.now() - 1000, inFlight: 1 }); }, false],
    ['learned GLM limit with room', (am) => { Object.assign(am.accounts[1], { providerCap: 3, providerCapAt: Date.now() - 1000, inFlight: 1 }); }, true],
    // An hour with no refusal forgets the limit. The screen reads it as gone and must not forget it.
    ['learned GLM limit an hour old, row full', (am) => { Object.assign(am.accounts[1], { providerCap: 1, providerCapAt: Date.now() - 61 * 60_000, inFlight: 1 }); }, true],
  ];
  // The reduced limit still binds after an idle night; the screen must agree with
  // ordinary admission and must never reserve a trial.
  const adaptive = [
    ['adaptive limit full', (am) => { am.accounts[1].adaptiveLimit = { value: 2, lastDecreaseAt: Date.now(), lastRefusalAt: Date.now(), burstSeq: 0, usedOk: 0 }; am.accounts[1].inFlight = 2; }, false],
    ['adaptive limit with room', (am) => { am.accounts[1].adaptiveLimit = { value: 3, lastDecreaseAt: Date.now(), lastRefusalAt: Date.now(), burstSeq: 0, usedOk: 0 }; am.accounts[1].inFlight = 2; }, true],
    ['adaptive limit full, refused 59 min ago', (am) => {
      const at = Date.now() - 59 * 60_000;
      am.accounts[1].adaptiveLimit = { value: 2, lastDecreaseAt: at, lastRefusalAt: at, burstSeq: 0, usedOk: 0 };
      am.accounts[1].inFlight = 2;
    }, false],
    ['adaptive limit still binds after an idle night', (am) => {
      const at = Date.now() - 12 * HOUR;
      am.accounts[1].adaptiveLimit = { value: 2, lastDecreaseAt: at, lastRefusalAt: at, burstSeq: 0, usedOk: 0 };
      am.accounts[1].inFlight = 2;
    }, false],
  ];
  const runs = [
    ...cases.map(c => [...c, 'off']),
    // Every state that is not the 'off'-mode cap reads the same with the adaptive limit on.
    ...cases.filter(([name]) => !name.startsWith('learned GLM')).map(c => [...c, 'adaptive']),
    ...adaptive.map(c => [...c, 'adaptive']),
  ];
  for (const [name, setup, expected, mode] of runs) {
    const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, { limits: { mode } });
    Object.assign(am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
    setup(am);
    const row = JSON.parse(JSON.stringify(am.accounts[1]));
    assert.equal(am._isAvailable(am.accounts[1], { peek: true }), expected, `${name} (${mode}): the screen's answer`);
    assert.deepEqual(JSON.parse(JSON.stringify(am.accounts[1])), row, `${name} (${mode}): the screen changed the account`);
    // The router's real call answers the same, and is the one that does the writing.
    assert.equal(am._isAvailable(am.accounts[1]), expected, `${name} (${mode}): the router's answer`);
  }
});

test('a learned GLM limit an hour old is read as gone by the screen and forgotten by the router', () => {
  const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, { limits: { mode: 'off' } });
  Object.assign(am.accounts[1].quota, { providerSes: 0.2, providerSesReset: Date.now() + HOUR, providerWk: 0.2 });
  Object.assign(am.accounts[1], { providerCap: 1, providerCapAt: Date.now() - 61 * 60_000, inFlight: 1 });
  assert.equal(am._isAvailable(am.accounts[1], { peek: true }), true, 'the screen: the row has room');
  assert.equal(am.accounts[1].providerCap, 1, 'the screen did not forget the limit');
  assert.equal(am._isAvailable(am.accounts[1]), true, 'the router: the row has room');
  assert.equal(am.accounts[1].providerCap, null, 'the router forgot the limit');
});

test('the router still ends a pause that has run out (the screen must not take that over)', () => {
  const am = new AccountManager([oauth('a1'), glm('g1')], 0.9);
  restedGlm(am, 1);
  Object.assign(am.accounts[1].quota, { providerSes: 0.2, providerWk: 0.2 });
  assert.equal(am.accounts[1].status, 'throttled', 'precondition: the GLM account is in its pause');
  assert.equal(am._isAvailable(am.accounts[1]), true);
  assert.equal(am.accounts[1].status, 'active');
  assert.equal(am.accounts[1].rateLimitedUntil, null);
});

test('the notice still finds room on an account that is not paused', () => {
  const am = new AccountManager([oauth('a1'), glm('g1')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  Object.assign(am.accounts[1].quota, { providerSes: 0.2, providerWk: 0.2 });
  waiting(am);
  const notices = tuiFor(am)._unusedCapacityNotices();
  assert.match(notices.join('\n'), /1 GLM idle, 2 waiting/);
});

test('a paused account is not counted as room, and neither is one with a request running', () => {
  const am = new AccountManager([oauth('a1'), glm('g1'), glm('g2'), glm('g3')], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'never' } } });
  for (const a of am.accounts.slice(1)) Object.assign(a.quota, { providerSes: 0.2, providerWk: 0.2 });
  am.accounts[1].status = 'throttled';
  am.accounts[1].rateLimitedUntil = Date.now() + 30_000;
  am.accounts[2].inFlight = 1;
  waiting(am);
  const notices = tuiFor(am)._unusedCapacityNotices();
  assert.match(notices.join('\n'), /1 GLM idle, 2 waiting/, `only the third: ${notices}`);
});

test('every status cell has the same visible width, so the columns after it stay put', () => {
  const am = new AccountManager([oauth('a1'), oauth('a2'), glm('g1'), kimi('k1')], 0.9);
  const now = Date.now();
  // Row 0 is fine, row 1 is a Claude account at its pause point, rows 2 and 3 are GLM and Kimi at 100%.
  Object.assign(am.accounts[0].quota, { unified5h: 0.30, unified5hReset: now + HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
  Object.assign(am.accounts[1].quota, { unified5h: 0.92, unified5hReset: now + HOUR, unified7d: 0.2, unified7dReset: now + 72 * HOUR });
  Object.assign(am.accounts[2].quota, { providerSes: 1, providerSesReset: now + HOUR, providerWk: 0.4 });
  Object.assign(am.accounts[3].quota, { providerSes:1, providerSesReset: now + HOUR, providerWk: 0.4 });
  const tui = tuiFor(am);
  for (const width of [80, 120, 240]) {
    const lines = [0, 1, 2, 3].map(i => strip(tui._renderAcct(i, 11, true, false, true, width)));
    assert.match(lines[1], /5h paused 90%/, `${width} columns`);
    // GLM and Kimi pause at 100%, which does not fit the cell: they read "5h paused".
    assert.match(lines[2], /5h paused /, `${width} columns`);
    assert.match(lines[3], /5h paused /, `${width} columns`);
    assert.doesNotMatch(lines[2], /5h paused 1/, `${width} columns: the 100% share does not fit the cell`);
    // The status cell starts at the same column on every row (the columns before it line up).
    const start = lines.map(l => l.search(/5h paused|(?<!\w)active(?!\w)/));
    assert.equal(new Set(start).size, 1, `${width} columns: the status cell starts at different columns: ${start.join(', ')}`);
    // The header puts MRst one separator after the Status cell. On every row the separator
    // must be a space and the MRst cell ('-': no model resets) must follow it. A status word
    // longer than the cell fills the separator and pushes every later column to the right.
    const header = strip(acctHeader(width));
    const sep = header.indexOf('MRst') - header.indexOf('Status') - 1;   // the cell's width
    assert.equal(sep, 13, `${width} columns: the Status cell is 13 wide`);
    for (const [i, l] of lines.entries()) {
      assert.equal(l[start[i] + sep], ' ', `${width} columns, row ${i}: the status word runs past the ${sep}-wide cell:\n${lines.join('\n')}`);
      assert.equal(l[start[i] + sep + 1], '-', `${width} columns, row ${i}: MRst does not start right after the status cell:\n${lines.join('\n')}`);
    }
  }
});
const kimi = (name, extra = {}) => ({ name, type: 'provider', provider: 'kimi', authToken: 'k', upstream: 'http://x', profiles: ['all'], priority: 20, ...extra });
