// Routing-settings redesign, parity check. test/fixtures/routing-settings-baseline.json holds
// the account each request got when the account order shipped (2026-12-26; before that, v1.24.146),
// for every combination of the routing mode, keys g, k and o, the legacy fallback policy and
// providerCrossFallback (test/fixtures/routing-settings-scenarios.js). Every later change that
// is meant to alter only what the screen shows must leave all of these picks as recorded.
//
// Recording: with no baseline file, the test prints one `ROUTING_BASELINE` line per scenario
// and fails. Those lines, from a run on unchanged source, are the baseline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { runRoutingSettingsScenarios, routingConfigurations } from './fixtures/routing-settings-scenarios.js';

const BASELINE_URL = new URL('./fixtures/routing-settings-baseline.json', import.meta.url);
const quiet = (fn) => {
  const o = console.log; const e = console.error; const w = console.warn;
  console.log = () => {}; console.error = () => {}; console.warn = () => {};
  try { return fn(); } finally { console.log = o; console.error = e; console.warn = w; }
};

test('every routing setting picks the same account as recorded', () => {
  const runs = quiet(() => runRoutingSettingsScenarios(AccountManager));
  assert.equal(runs.length, routingConfigurations().length * 3);
  if (!existsSync(BASELINE_URL)) {
    for (const r of runs) console.log(`ROUTING_BASELINE ${r.scenario} ${r.picks.map(p => p ?? '-').join(',')}`);
    assert.fail('test/fixtures/routing-settings-baseline.json is not recorded yet; the lines above are this run');
  }
  const baseline = JSON.parse(readFileSync(BASELINE_URL, 'utf8')).scenarios;
  assert.equal(Object.keys(baseline).length, runs.length, 'the scenario set changed: record it again on unchanged source');
  const changed = [];
  for (const r of runs) {
    const want = baseline[r.scenario];
    const got = r.picks.map(p => p ?? '-').join(',');
    if (want !== got) changed.push(`${r.scenario}\n    recorded ${want}\n    now      ${got}`);
  }
  assert.equal(changed.length, 0, `${changed.length} scenario(s) now pick differently:\n  ${changed.slice(0, 20).join('\n  ')}`);
});

test('the scenarios cover every mode and every value of g, k and o', () => {
  const labels = routingConfigurations().map(([l]) => l);
  assert.equal(labels.length, 5 * 4 * 4 * 3 + 5 * 3, '240 key combinations, plus the legacy policy and providerCrossFallback');
  assert.equal(new Set(labels).size, labels.length, 'labels are unique');
  for (const mode of ['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi', 'sticky']) {
    for (const v of ['-', 'never', 'when-exhausted', 'always']) {
      assert.ok(labels.includes(`${mode}|g=${v}|k=${v}|o=-`), `${mode} g=k=${v}`);
    }
  }
});

test('the recorded picks are not all the same account (the fixture can tell settings apart)', () => {
  if (!existsSync(BASELINE_URL)) return;
  const baseline = JSON.parse(readFileSync(BASELINE_URL, 'utf8')).scenarios;
  const distinct = new Set(Object.values(baseline));
  assert.ok(distinct.size > 20, `only ${distinct.size} distinct pick sequences across ${Object.keys(baseline).length} scenarios`);
  const sticky = baseline['sticky|g=never|k=never|o=-|claude-paused'];
  const open = baseline['sticky|g=always|k=always|o=-|claude-paused'];
  assert.notEqual(sticky, open, 'Claude -> GLM Never and Anytime pick differently when Claude is paused');
});
