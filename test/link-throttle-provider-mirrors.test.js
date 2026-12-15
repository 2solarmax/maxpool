// A 'throttled' pin refusal means the cloud's ANTHROPIC egress is held (the cloud refuses
// 'throttled' only for isClaudeAccount rows: Anthropic OAuth and API-key accounts). Cooling
// the link's GLM/Kimi provider mirrors or its Codex mirrors too would hold back requests the
// cloud would happily serve. markLinkMirrorsCooldown must cool only Claude-egress rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

function build() {
  const am = new AccountManager([
    { name: 'claude-a ☁', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 36e5 },
    { name: 'glm-a ☁', type: 'provider', provider: 'zai', authToken: 'k' },
    { name: 'glm-b ☁', type: 'provider', provider: 'zai', authToken: 'k2' },
  ], 0.9);
  for (const a of am.accounts) a.remote = { linkName: 'team' };
  return am;
}

test('a throttled link cooldown never touches provider (GLM/Kimi) mirror rows', () => {
  const am = build();
  const from = am.accounts[0];
  const cooled = am.markLinkMirrorsCooldown(from, 30_000);
  const cooledNames = cooled.map(a => a.name);
  assert.ok(cooledNames.includes('claude-a ☁'), 'the refusing Claude row is cooled');
  assert.ok(!cooledNames.includes('glm-a ☁'), 'a GLM provider mirror must NOT be cooled');
  assert.ok(!cooledNames.includes('glm-b ☁'), 'a GLM provider mirror must NOT be cooled');
  assert.equal(am.accounts[1].cooldownUntil || 0, 0, 'GLM row has no cooldown set');
  assert.equal(am.accounts[2].cooldownUntil || 0, 0, 'GLM row has no cooldown set');
});

test('the cooldown still covers every Claude mirror row of the link', () => {
  const am = build();
  am.addAccount({ name: 'claude-b ☁', type: 'oauth', configSourced: true, runtime: false });
  const claudeB = am.accounts.find(a => a.name === 'claude-b ☁');
  claudeB.remote = { linkName: 'team' };
  const cooled = am.markLinkMirrorsCooldown(am.accounts[0], 30_000);
  const cooledNames = cooled.map(a => a.name);
  assert.ok(cooledNames.includes('claude-a ☁') && cooledNames.includes('claude-b ☁'),
    'both Claude mirror rows of the link are cooled');
  assert.ok(!cooledNames.includes('glm-a ☁'));
});

// Regression: a Claude-egress throttle on the cloud cooled the link's CODEX mirror rows
// too (they are type 'oauth'), so idle Codex accounts that serve Claude turns sat out
// every throttle window while requests queued. The cloud never throttles Codex.
test('a throttled link cooldown never touches Codex mirror rows', () => {
  const am = build();
  am.addAccount({ name: 'codex-a ☁', type: 'oauth', provider: 'codex', configSourced: true, runtime: false });
  const codex = am.accounts.find(a => a.name === 'codex-a ☁');
  codex.remote = { linkName: 'team' };
  const cooled = am.markLinkMirrorsCooldown(am.accounts[0], 30_000).map(a => a.name);
  assert.deepEqual(cooled, ['claude-a ☁']);
  assert.equal(codex.cooldownUntil || 0, 0, 'Codex row has no cooldown set');
});

test('the cooldown covers a Claude API-key mirror row but not Codex', () => {
  const am = build();
  am.addAccount({ name: 'claude-key ☁', type: 'apikey', configSourced: true, runtime: false });
  am.addAccount({ name: 'codex-a ☁', type: 'oauth', provider: 'codex', configSourced: true, runtime: false });
  for (const name of ['claude-key ☁', 'codex-a ☁']) am.accounts.find(a => a.name === name).remote = { linkName: 'team' };
  const cooled = am.markLinkMirrorsCooldown(am.accounts[0], 30_000).map(a => a.name);
  assert.deepEqual(cooled, ['claude-a ☁', 'claude-key ☁']);
});

test('a link fault still cools Codex mirror rows with every other row', () => {
  const am = build();
  am.addAccount({ name: 'codex-a ☁', type: 'oauth', provider: 'codex', configSourced: true, runtime: false });
  am.accounts.find(a => a.name === 'codex-a ☁').remote = { linkName: 'team' };
  const cooled = am.markLinkMirrorsCooldown(am.accounts[0], 30_000, { includeProviders: true }).map(a => a.name);
  assert.deepEqual(cooled, ['claude-a ☁', 'glm-a ☁', 'glm-b ☁', 'codex-a ☁']);
});
