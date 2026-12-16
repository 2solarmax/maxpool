import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { subscriptionTermsFor, rememberZaiTerms } from '../src/subscription-terms.js';
import { listSubscriptions, monthlyPriceUSD } from '../src/zai-subs.js';
import { sanitizePlan } from '../src/account-manager.js';

const account = { name: 'example', provider: 'zai', credential: 'fixture' };

function snapshot(t, rows, permissions = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), 'maxpool-terms-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'registry.json');
  writeFileSync(file, JSON.stringify(rows), { mode: permissions });
  chmodSync(file, permissions);
  return file;
}

function source(file, pool) {
  return { ui: { subscriptionRegistries: [{ file, pool }] } };
}

const tracker = [{
  vendor: 'z.ai', maxpool_account: 'example', secret: 'private-source-identifier',
  subscriptions: [
    { status: 'VALID', auto_renew: true, cycle: 'quarterly', price: '20', renew_price: '18', next_renew: '2027-03-01T10:00:00Z' },
    { status: 'VALID', auto_renew: false, cycle: 'annually', price: 80, renew_price: 100, next_renew: '2027-10-01' },
    { status: 'EXPIRED', cycle: 'monthly', price: 100 },
  ],
}];

test('a plan with auto-renew off keeps its last paid day as endsOn, never as a renewal', t => {
  const file = snapshot(t, [
    { vendor: 'z.ai', account: 'named', subscriptions: [{ status: 'VALID', auto_renew: false, cycle: 'quarterly', price: 31.5, currency: 'USD', next_renew: '2999-04-23', paid_through: '2999-04-23' }] },
    { vendor: 'z.ai', account: 'listed', subscriptions: [{ status: 'VALID', auto_renew: false, cycle: 'annually', price: 96.5, next_renew: '2999-07-23 00:00:00' }] },
    { vendor: 'z.ai', account: 'none', subscriptions: [{ status: 'VALID', auto_renew: false, cycle: 'monthly', price: 100 }] },
    { vendor: 'z.ai', account: 'odd', subscriptions: [{ status: 'VALID', auto_renew: false, cycle: 'monthly', price: 100, paid_through: '2999-02-31', next_renew: 'not a date' }] },
    { vendor: 'z.ai', account: 'live', subscriptions: [{ status: 'VALID', auto_renew: false, cycle: 'monthly', price: 100, paid_through: '2999-05-04', next_renew: '2999-04-23' }] },
  ]);
  const config = source(file);
  const term = name => subscriptionTermsFor(config, { ...account, name });
  assert.deepEqual(term('named'), [{ price: 31.5, currency: 'USD', cadence: 'quarterly', nextRenewal: null, endsOn: '2999-04-23' }]);
  assert.deepEqual(term('listed'), [{ price: 96.5, currency: null, cadence: 'annual', nextRenewal: null, endsOn: '2999-07-23' }],
    'the z.ai list names the same day as next renew time');
  assert.deepEqual(term('none'), [{ price: 100, currency: null, cadence: 'monthly', nextRenewal: null }],
    'no day known: the term is unchanged and stays unknown');
  assert.deepEqual(term('odd'), [{ price: 100, currency: null, cadence: 'monthly', nextRenewal: null }], 'an impossible day is not shown');
  assert.deepEqual(term('live'), [{ price: 100, currency: null, cadence: 'monthly', nextRenewal: null, endsOn: '2999-05-04' }],
    'an explicit paid_through wins over the listed next renew time');
  // A renewing plan never gains endsOn, whatever else the row carries.
  const renewing = source(snapshot(t, [{ vendor: 'z.ai', account: 'example', subscriptions: [
    { status: 'VALID', auto_renew: true, cycle: 'quarterly', price: 20, next_renew: '2027-03-01', paid_through: '2027-03-01' }] }]));
  assert.deepEqual(subscriptionTermsFor(renewing, account), [{ price: 20, currency: null, cadence: 'quarterly', nextRenewal: '2027-03-01' }]);
});

test('a stopped plan with an invalid date or time never implies no charge', t => {
  for (const invalid of ['2999-04-23T99:99invalid', '2999-04-23 23:70:00', '2999-02-31']) {
    for (const input of [{ paid_through: invalid, next_renew: '2999-05-04' }, { next_renew: invalid }]) {
      const file = snapshot(t, [{ vendor: 'glm', account: 'example', subscriptions: [{ auto_renew: false, ...input }] }]);
      assert.deepEqual(subscriptionTermsFor(source(file), account), []);
    }
  }
});

test('a past end survives expiry but never overrides a current plan', t => {
  const sub = { auto_renew: false, next_renew: '2020-03-04T22:17:09.123Z' };
  const fileFor = subscriptions => snapshot(t, [{ vendor: 'glm', account: 'example', subscriptions }]);
  const expired = { ...sub, status: 'EXPIRED' };
  for (const status of ['VALID', 'EXPIRED']) {
    const [row] = subscriptionTermsFor(source(fileFor([{ ...sub, status }])), account);
    assert.equal(row.endsOn, '2020-03-04');
    assert.equal(row.nextRenewal, null);
  }
  const current = { next_renew: '2999-04-23', price: 17 };
  const mixed = subscriptionTermsFor(source(fileFor([expired, current])), account);
  assert.deepEqual(mixed.map(row => row.nextRenewal), [null, '2999-04-23']);
  const files = [fileFor([expired]), fileFor([current])];
  const unknown = fileFor([{ auto_renew: true }]);
  for (const pair of [[files[0], unknown], [unknown, files[0]]]) {
    const ui = { subscriptionRegistries: pair.map(file => ({ file })) };
    assert.deepEqual(subscriptionTermsFor({ ui }, account), []);
  }
  const incomplete = fileFor([sub, { auto_renew: true }]);
  assert.equal(subscriptionTermsFor(source(incomplete), account).length, 2);
  const probed = { ...account };
  rememberZaiTerms(probed, [{ autoRenew: true, nextRenewal: '2999-04-23', actualPrice: 17 }]);
  assert.equal(subscriptionTermsFor(source(incomplete), probed)[0].nextRenewal, '2999-04-23');
  for (const sources of [files, [fileFor([sub]), files[1]], [fileFor([{ ...sub, status: 'VALID' }]), files[1]],
    [incomplete, files[1]]]) {
    const ui = { subscriptionRegistries: sources.map(file => ({ file })) };
    assert.deepEqual(subscriptionTermsFor({ ui }, account).map(row => row.nextRenewal), ['2999-04-23']);
  }
});

test('a source with no displayable terms does not mask another source', t => {
  const fileFor = subscriptions => snapshot(t, [{ vendor: 'glm', account: 'example', subscriptions }]);
  const first = fileFor([{ auto_renew: true }]);
  const second = fileFor([{ next_renew: '2999-04-23', price: 17 }]);
  assert.deepEqual(subscriptionTermsFor(source(first), account), []);
  const ui = { subscriptionRegistries: [{ file: first }, { file: second }] };
  assert.deepEqual(subscriptionTermsFor({ ui }, account), [
    { price: 17, currency: null, cadence: null, nextRenewal: '2999-04-23' },
  ]);
});

test('owner snapshot reads active per-charge terms and hides unrelated tracker fields', t => {
  const config = source(snapshot(t, tracker));
  assert.deepEqual(subscriptionTermsFor(config, account), [
    { price: 18, currency: null, cadence: 'quarterly', nextRenewal: '2027-03-01' },
    { price: 80, currency: null, cadence: 'annual', nextRenewal: null, endsOn: '2027-10-01' },
  ]);
  const mirror = { ...account, remote: { linkName: 'team', remoteName: account.name } };
  assert.deepEqual(subscriptionTermsFor(config, mirror), []);
  const linked = source(config.ui.subscriptionRegistries[0].file, 'team');
  assert.equal(subscriptionTermsFor(linked, mirror).length, 2);
  assert.deepEqual(subscriptionTermsFor(linked, account), []);
  assert.deepEqual(subscriptionTermsFor(linked, { ...mirror, remote: { ...mirror.remote, linkName: 'other' } }), []);
  assert.deepEqual(subscriptionTermsFor(linked, { ...mirror, provider: 'codex' }), []);
});

test('Codex and Claude manual terms support other currencies, zero, partial information and missing dates', t => {
  const config = source(snapshot(t, [
    { vendor: 'codex', account: 'example', subscriptions: [{ price: 0, currency: 'eur', cycle: 'monthly', next_renew: '2027-02-31' }] },
    { vendor: 'claude', account: 'example', subscriptions: [{ price: null, next_renew: '2027-04-01' }] },
    { vendor: 'kimi', account: 'example', subscriptions: [{ price: '17' }] },
  ]));
  assert.deepEqual(subscriptionTermsFor(config, { ...account, provider: 'codex' }),
    [{ price: 0, currency: 'EUR', cadence: 'monthly', nextRenewal: null }]);
  assert.deepEqual(subscriptionTermsFor(config, { ...account, provider: 'anthropic' }),
    [{ price: null, currency: null, cadence: null, nextRenewal: '2027-04-01' }]);
  assert.deepEqual(subscriptionTermsFor(config, { ...account, provider: 'kimi' }),
    [{ price: 17, currency: null, cadence: null, nextRenewal: null }]);
});

test('unavailable/private-ineligible sources and remote-reported terms stay hidden', t => {
  const unprotected = snapshot(t, tracker, 0o644);
  const protectedPath = snapshot(t, tracker);
  symlinkSync(protectedPath, protectedPath + '.link');
  for (const path of [unprotected, protectedPath + '.link', protectedPath + '.missing', './registry.json']) {
    assert.deepEqual(subscriptionTermsFor(source(path), account), []);
  }
  const mirror = { name: 'example', provider: 'zai', remote: { linkName: 'example', remoteName: 'example' },
    remotePlan: { priceUsd: 99, cadence: 'monthly' }, remoteMonthlyPriceUSD: 99 };
  assert.deepEqual(subscriptionTermsFor({}, mirror), []);
  assert.deepEqual(subscriptionTermsFor({}, { type: 'oauth', name: 'example' }), []);
});

test('existing z.ai probe supplies private terms without changing legacy price or serializing into the account', async () => {
  const result = await listSubscriptions('test-only', { fetchImpl: async () => ({
    ok: true, json: async () => ({ data: [{ id: 1, status: 'VALID', autoRenew: 1,
      billingCycle: 'quarterly', currency: 'USD', actualPrice: 55, renewPrice: 60, nextRenewTime: '2027-05-12 00:00:00' }] }),
  }) });
  assert.equal(monthlyPriceUSD(result.subscriptions), 20);
  const local = { ...account };
  const saved = JSON.stringify(local);
  rememberZaiTerms(local, result.subscriptions);
  assert.deepEqual(subscriptionTermsFor({}, local), [{ price: 60, currency: 'USD', cadence: 'quarterly', nextRenewal: '2027-05-12' }]);
  assert.equal(JSON.stringify(local), saved);
  local.credential = 'replacement-fixture';
  assert.deepEqual(subscriptionTermsFor({}, local), []);
  rememberZaiTerms(local, []);
  assert.deepEqual(subscriptionTermsFor({}, local), []);
});

test('the live list distinguishes auto-renew on, off and unknown', async () => {
  for (const [flag, expected] of [[1, true], ['1', true], [true, true], [0, false], ['0', false], [false, false],
    [undefined, null], [null, null], ['', null], ['unknown', null]]) {
    const row = { status: 'VALID', actualPrice: 12, renewPrice: 19, nextRenewTime: '2999-02-01' };
    if (flag !== undefined) row.autoRenew = flag;
    const { subscriptions } = await listSubscriptions('fixture', { fetchImpl: async () => ({
      ok: true, json: async () => ({ data: [row] }),
    }) });
    assert.equal(subscriptions[0].autoRenew, expected);
    const local = { ...account };
    rememberZaiTerms(local, subscriptions);
    const [term] = subscriptionTermsFor({}, local);
    assert.equal(term.price, expected === true ? 19 : 12);
    assert.equal(term.nextRenewal, expected ? '2999-02-01' : null);
    assert.equal(term.endsOn, expected === false ? '2999-02-01' : undefined);
  }
});

test('explicit local plan keeps zero distinct from unknown and has no inferred renewal date', () => {
  for (const priceUsd of [null, '', '  ', false, true]) {
    const plan = sanitizePlan({ tier: 'Example', cadence: 'monthly', priceUsd });
    const [row] = subscriptionTermsFor({}, { ...account, plan });
    assert.deepEqual(row, { price: null, currency: 'USD', cadence: 'monthly', nextRenewal: null });
  }
  const plan = sanitizePlan({ tier: 'Example', cadence: 'monthly', priceUsd: 0 });
  assert.equal(subscriptionTermsFor({}, { ...account, plan })[0].price, 0);
});
