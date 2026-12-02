// Owner 2026-12-02: a row read "throttled 23h" next to "Wk 100% 5d11h". The account was
// used up for the week; the 23h was only the pool's own capped cool-down after the
// refusal. Exhausted is a wait (gray); reauth needs the user (red).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { TUI, __tuiTest } from '../src/tui.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const strip = __tuiTest.strip;
const GRAY = '\x1b[90m';
const RED = '\x1b[31m';

function oauthAM() {
  return new AccountManager([
    { name: 'a1', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + HOUR },
    { name: 'a2', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + HOUR },
  ], 0.90);
}

function throttle(a, weekly) {
  a.status = 'throttled';
  a.lastError = 'rate_limited';
  a.rateLimitedUntil = Date.now() + 23 * HOUR;
  a.quota.unified7d = weekly;
  a.quota.unified7dReset = Date.now() + 5 * DAY + 11 * HOUR;
}

test('a throttled account with a full week reads "exhausted" in gray, not "throttled 23h"', () => {
  const am = oauthAM();
  throttle(am.accounts[0], 1.0);
  const raw = new TUI({ accountManager: am })._renderAcct(0, 11, true);
  const line = strip(raw);
  assert.doesNotMatch(line, /throttled/, 'the cool-down is not what holds this account');
  assert.match(line, /exhausted/);
  assert.ok(raw.includes(`${GRAY}exhausted`), 'exhausted is drawn gray');
  assert.ok(!raw.includes(`${RED}exhausted`), 'and never red');
});

test('a throttled account with weekly room keeps "throttled <countdown>"', () => {
  const am = oauthAM();
  throttle(am.accounts[0], 0.4);
  const line = strip(new TUI({ accountManager: am })._renderAcct(0, 11, true));
  assert.match(line, /throttled 23h/);
  assert.doesNotMatch(line, /exhausted/);
});

test('a throttled account whose weekly window already refilled keeps "throttled"', () => {
  const am = oauthAM();
  throttle(am.accounts[0], 1.0);
  am.accounts[0].quota.unified7dReset = Date.now() - 1000;
  const line = strip(new TUI({ accountManager: am })._renderAcct(0, 11, true));
  assert.match(line, /throttled/);
});

test('an account Anthropic rejects outright reads "exhausted" in gray', () => {
  const am = oauthAM();
  am.accounts[0].quota.unified5h = 0.3;
  am.accounts[0].quota.unified7d = 1.0;
  am.accounts[0].quota.unifiedStatus = 'rejected';
  const raw = new TUI({ accountManager: am })._renderAcct(0, 11, true);
  assert.ok(raw.includes(`${GRAY}exhausted`), 'gray, the colour of a wait');
});

test('an account that needs a new login reads "reauth" in red', () => {
  const am = oauthAM();
  am.accounts[0].status = 'error';
  am.accounts[0].refreshDead = true;
  const raw = new TUI({ accountManager: am })._renderAcct(0, 11, true);
  assert.ok(raw.includes(`${RED}reauth`), 'red: only the user can fix it');
});

test('a switched-off account with dead credentials carries a red "needs login" tag', () => {
  const am = oauthAM();
  am.accounts[0].enabled = false;
  am.accounts[0].refreshDead = true;
  const raw = new TUI({ accountManager: am })._renderAcct(0, 11, true);
  assert.ok(raw.includes(`${RED}needs login`));
});

// The web page (src/screen.html) runs the same words in the browser; load its stateOf.
function webStateOf() {
  const html = readFileSync(new URL('../src/screen.html', import.meta.url), 'utf8');
  const src = html.match(/function stateOf\(a\) \{[\s\S]*?\n {2}\}\n/);
  assert.ok(src, 'stateOf found in screen.html');
  return new Function(`${src[0]}; return stateOf;`)();
}

test('web page: a throttled account with a full week is "Exhausted this week" in the muted colour', () => {
  const stateOf = webStateOf();
  const [cls, word] = stateOf({ status: 'throttled', rateLimitedUntil: 'x', quota: { unified7d: 1 } });
  assert.equal(word, 'Exhausted this week');
  assert.equal(cls, 'wait');
  const html = readFileSync(new URL('../src/screen.html', import.meta.url), 'utf8');
  assert.match(html, /\.state\.wait\{color:var\(--muted\)\}/, 'the wait class is gray');
  assert.deepEqual(stateOf({ refreshDead: true, quota: {} }), ['bad', 'Needs login'], 'needs login stays red');
});
