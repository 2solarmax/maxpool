// PER-PERSON ROUTING — a linked cloud row whose weekly window is about to reset (critical,
// inside criticalPreResetHours, fresh probe) joins the negotiated set, exactly as the Mac's
// own picker would accept it. Outside that window a critical row stays out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

const MIN = 60_000;

function linkedGlm(resetInMs) {
  const glm = (name) => ({ name, type: 'provider', provider: 'zai', authToken: 'z', upstream: 'https://z', profiles: ['all'], priority: 0, modelMap: { default: 'glm-5.2' } });
  const am = new AccountManager([glm('g-pick'), glm('g-dying')], 0.9, {});
  am.perPerson.setSources({ getConfig: () => ({ enabled: true }) });
  const now = Date.now();
  for (const a of am.accounts) {
    a.remote = { linkName: 'team', remoteName: a.name, url: 'http://x' };
    a.quota.providerWk = 0.2;
    a.quota.lastProbeOkAt = now;
  }
  am.accounts[1].quota.providerWk = 0.95;
  am.accounts[1].quota.providerWkReset = now + resetInMs;
  return { am, now };
}

test('a critical linked row inside its pre-reset window is offered to the cloud', () => {
  const { am, now } = linkedGlm(10 * MIN);
  assert.deepEqual(am.linkEligibleNames(am.accounts[0], { profile: 'all' }, new Set(), now), ['g-pick', 'g-dying']);
});

test('a critical linked row days from its reset stays out of the set', () => {
  const { am, now } = linkedGlm(3 * 24 * 60 * MIN);
  assert.deepEqual(am.linkEligibleNames(am.accounts[0], { profile: 'all' }, new Set(), now), ['g-pick']);
});
