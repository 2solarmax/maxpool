// A capacity/quota hold keeps its queue window measured from the request's FIRST such hold.
// An earlier NETWORK hold must not start that clock (2026-11-30 review): network holds have
// their own accounting (network-hold-allowance.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { __serverTest } from '../src/server.js';

const { queueAndRetryInner } = __serverTest;
const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

function harness(t) {
  let now = 1_000_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: 4_000_000_000_000 }], 0.9);
  const deadlines = [];
  am.nextRetryForRequest = () => ({ retryAfterMs: 5_000, cause: 'capacity' });
  // Refusing the ticket ends queueAndRetryInner right after the deadline is chosen.
  am.registerQueuedRequest = (_ri, opts) => { deadlines.push(opts.deadlineAt); return null; };
  const queueConfig = { enabled: true, maxWaitMs: 100_000, autoMaxWaitMs: 100_000, capacityMaxWaitMs: 100_000, nonStreamMaxWaitMs: 100_000, networkMaxWaitMs: 120_000, pollMs: 50 };
  const requestInfo = { stream: false, startedAt: now };
  const hold = cause => quiet(() => queueAndRetryInner(
    'test', { once() {}, off() {} }, { headersSent: false, destroyed: false, closed: false, once() {}, off() {} }, Buffer.from('{}'),
    am, 'http://127.0.0.1:1', {}, 'req', { }, null, {}, queueConfig, requestInfo, true, true, cause));
  return { hold, deadlines, requestInfo, at: () => now, advance: ms => { now += ms; } };
}

test('a capacity hold after a network hold is measured from the capacity hold, not from the network one', async t => {
  const h = harness(t);
  const start = h.at();
  await h.hold('network');
  assert.equal(h.deadlines.length, 1);
  assert.equal(h.requestInfo.queueStartedAt, undefined, 'a network hold does not start the capacity clock');
  h.advance(60_000);
  await h.hold('capacity');
  assert.equal(h.deadlines[1], start + 60_000 + 100_000, 'the capacity window starts at the capacity hold');
  h.advance(20_000);
  await h.hold('capacity');
  assert.equal(h.deadlines[2], start + 60_000 + 100_000, 'a later capacity hold keeps the first capacity hold\'s start');
});
