// PER-PERSON ROUTING — a linked cloud row whose weekly window is about to reset (critical,
// inside criticalPreResetHours, fresh probe) joins the negotiated set, as the Mac's own
// picker would accept it. Outside that window a critical row stays out. Mirrors are built
// from a cloud status through syncRemoteMirrors, the way the live Mac builds them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

const MIN = 60_000;
const REQ = { profile: 'claude', path: '/v1/messages' };

function linked(siblingQuota) {
  const now = Date.now();
  const row = (name, quota) => ({ name, type: 'oauth', accountUuid: `U-${name}`, enabled: true, status: 'active',
    quota: { unified5h: 0.1, unified7d: 0.2, lastProbeOkAt: now, ...quota } });
  const am = new AccountManager([], 0.9, { routingMode: 'balance' });
  am.perPerson.setSources({ getConfig: () => ({ enabled: true }) });
  const link = { name: 'team', url: 'http://127.0.0.1:9', key: 'k', lastOkAt: now, lastError: null,
    status: { accounts: [row('pick', {}), row('sib', siblingQuota)] } };
  am.syncRemoteMirrors(link);
  const pick = am.accounts.find(a => a.remote?.remoteName === 'pick');
  const sib = am.accounts.find(a => a.remote?.remoteName === 'sib');
  assert.ok(pick && sib, 'both cloud rows mirrored');
  return { am, pick, sib, now };
}

test('control: a healthy linked sibling is offered (the fixture reaches the changed line)', () => {
  const { am, pick, now } = linked({});
  assert.deepEqual(am.linkEligibleNames(pick, { ...REQ }, new Set(), now), ['pick', 'sib']);
});

test('a critical linked row inside its pre-reset window is offered to the cloud', () => {
  const { am, pick, sib, now } = linked({ unified7d: 0.96, unified7dReset: Date.now() + 10 * MIN });
  assert.equal(sib.quota.unified7d, 0.96, 'the mirror carries the cloud quota');
  assert.equal(am._criticalUnlock(sib, { ...REQ }, new Set(), null, now)?.reason, 'prereset');
  assert.deepEqual(am.linkEligibleNames(pick, { ...REQ }, new Set(), now), ['pick', 'sib']);
});

test('a critical linked row days from its reset stays out of the set', () => {
  const { am, pick, now } = linked({ unified7d: 0.96, unified7dReset: Date.now() + 3 * 24 * 60 * MIN });
  assert.deepEqual(am.linkEligibleNames(pick, { ...REQ }, new Set(), now), ['pick']);
});
