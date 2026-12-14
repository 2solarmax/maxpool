import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { remotePool, bootLink, bigBody, pinRefusal, postTurn, mirror, captureLog } from './link-fixture.js';

const BUDGET = 2_000;
const TIMEOUT = { timeout: 30_000 };
const ALL = { headers: { 'x-maxpool-profile': 'all' } };
const BODY = bigBody(260_000, true);
const CLAUDE = name => ({ name, type: 'oauth', accountUuid: `U-${name}`, enabled: true,
  status: 'active', quota: { unified5h: 0.1, unified7d: 0.2 }, inFlight: 0 });
const CODEX = name => ({ ...CLAUDE(name), provider: 'codex', codexAuth: 'native',
  codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['high'] }] });
const GLM = (name, extra = {}) => ({ name, type: 'provider', provider: 'zai', enabled: true,
  status: 'active', quota: {}, inFlight: 0, ...extra });
const busy = seconds => pinRefusal('pinned_account_busy', seconds, {
  'x-maxpool-pin-refusal': 'busy', 'x-maxpool-pin-inflight': '6', 'x-maxpool-pin-limit': '6',
});
const isCodex = name => name.startsWith('codex ');

async function fixture(t, rows, plan, { budget = BUDGET, mode = 'sticky', fallback = 'when-exhausted', maxWaitMs = 5_000 } = {}) {
  const remote = remotePool(plan, { accounts: rows });
  const { am, port, cleanup } = await bootLink(remote, { enabled: true, pollMs: 100, heartbeatMs: 1000, maxWaitMs });
  const random = Math.random;
  Math.random = () => 0.5;
  t.after(async () => { Math.random = random; await cleanup(); });
  am.setProviderRoutingMode(mode);
  am.setClaudeFallbackForProvider('zai', fallback);
  am.scheduler.stickyBusyBudgetMs = budget;
  // Codex is the incumbent. Keep overflow behind it in sticky's normal ranking.
  for (const row of am.accounts) if (row.provider === 'zai') row.priority = 40;
  return { am, port, remote };
}

// On this revision, already-eligible GLM is also a normal failover as soon as both
// Codex rows refuse. Make GLM eligible at the first successful queue admission instead,
// with one Codex backoff also expiring. No elapsed-time guess for the release itself.
function offerAtQueueRelease(am, ...names) {
  for (const name of names) mirror(am, name).cooldownUntil = Date.now() + 60_000;
  const admit = am.canAdmitQueuedRequest.bind(am);
  const released = [];
  am.canAdmitQueuedRequest = ri => {
    const queuedAt = ri.queueTicket?.queuedAt;
    const ok = admit(ri);
    if (ok && queuedAt != null) {
      released.push(Date.now() - queuedAt);
      for (const name of names) mirror(am, name).cooldownUntil = null;
    }
    return ok;
  };
  return released;
}

function assertServed(result) {
  assert.equal(result.status, 200, 'the client receives HTTP 200');
  assert.match(result.text, /event: message_stop/, 'the client receives a completed turn, not just queue pings');
}

for (const mode of ['sticky', 'balance']) {
  test(`${mode}: a spent Codex capacity hold escapes to an eligible idle GLM row`, TIMEOUT, async t => {
    const { am, port, remote } = await fixture(t, [CODEX('codex a'), CODEX('codex b'), GLM('glm free')],
      pin => isCodex(pin) ? busy(3) : 'sse', { mode });
    const releases = offerAtQueueRelease(am, 'glm free');
    let result;
    const lines = await captureLog(async () => { result = await postTurn(port, BODY, ALL); });
    assertServed(result);
    assert.equal(releases.length, 1, 'both refusals lead to one capacity hold');
    assert.ok(releases[0] >= BUDGET, `the capacity hold alone spends the ${BUDGET} ms budget`);
    assert.equal(new Set(remote.hits.slice(0, 2).filter(isCodex)).size, 2, 'both distinct Codex rows refuse before the hold');
    assert.deepEqual(remote.hits.slice(2), ['glm free'], 'the resumed acquire sends only to GLM, never Codex again');
    assert.equal(lines.filter(line => line.includes('why=congested')).length, 1, 'the escape logs one congestion reason');
    if (mode === 'sticky') {
      assert.equal(am.sessionBindings.get('sess-warm')?.homeName, `${remote.hits[1]} ☁`,
        'the congestion escape does not replace the preceding Codex binding');
    }
  });
}

test('below budget: fail over inside Codex and resume the existing queue on Codex', TIMEOUT, async t => {
  const budget = 10_000;
  let hits = 0;
  const { am, port, remote } = await fixture(t, [CODEX('codex a'), CODEX('codex b'), GLM('glm free')],
    pin => isCodex(pin) && ++hits <= 2 ? busy(1) : 'sse', { budget });
  const releases = offerAtQueueRelease(am, 'glm free');
  assertServed(await postTurn(port, BODY, ALL));
  assert.equal(releases.length, 1, 'the second refusal enters the existing capacity queue');
  assert.ok(releases[0] < budget, 'the queue resumes before spending the budget');
  assert.equal(new Set(remote.hits.slice(0, 2).filter(isCodex)).size, 2, 'the first refusal immediately fails over to the Codex sibling');
  assert.equal(remote.hits.length, 3, 'two refusals and one resumed serve reach upstream');
  assert.ok(remote.hits.every(isCodex), 'GLM is not tried below budget even when offered at release');
});

test('sticky never: a roomy but ineligible GLM row cannot serve after the Codex budget', TIMEOUT, async t => {
  const { am, port, remote } = await fixture(t, [CODEX('codex a'), CODEX('codex b'), GLM('glm barred')],
    pin => isCodex(pin) ? busy(3) : 'sse', { fallback: 'never', maxWaitMs: 4_000 });
  const releases = offerAtQueueRelease(am); // GLM is idle throughout, but policy bars it.
  const result = await postTurn(port, BODY, ALL);
  assert.ok(releases.some(ms => ms >= BUDGET), 'a capacity hold releases after spending the budget');
  assert.equal(result.status, 200, 'the existing queue heartbeat commits SSE headers');
  assert.match(result.text, /"type":"rate_limit_error"/, 'the queue expires with a retryable SSE error');
  assert.doesNotMatch(result.text, /event: message_stop/, 'the error is not a successful turn');
  assert.ok(remote.hits.length >= 3 && remote.hits.every(isCodex), 'no attempt leaves Codex even after the budget');
});

test('per-person on: skip the exclusive GLM mirror and other GLM mirrors without room', TIMEOUT, async t => {
  const exclusive = { assignedTo: 'other', exclusive: true, exclusiveEffective: true, linkUsable: false };
  // 'glm full' is three in flight on the cloud, the soft per-account target: at the limit.
  const rows = [CODEX('codex a'), CODEX('codex b'), GLM('glm exclusive', { perPerson: exclusive }),
    GLM('glm full', { inFlight: 3 }), GLM('glm free')];
  const { am, port, remote } = await fixture(t, rows, pin => isCodex(pin) ? busy(3) : 'sse');
  am.setPerPersonSource({ getConfig: () => ({ enabled: true }), getClientNames: () => new Set(['other']) });
  am.scheduler.perAccountConcurrencyTarget = 3;
  mirror(am, 'glm exclusive').priority = 0;
  mirror(am, 'glm full').priority = 1;
  const releases = offerAtQueueRelease(am, 'glm full', 'glm free');
  assert.equal(mirror(am, 'glm exclusive').remoteLinkUsable, false, 'the linked pool reports its exclusive row unavailable to this caller');
  assertServed(await postTurn(port, BODY, ALL));
  assert.ok(releases[0] >= BUDGET, 'the route change follows a spent Codex hold');
  assert.deepEqual(remote.hits.slice(2), ['glm free'], 'only the unassigned roomy GLM row is tried, not the exclusive or depth-capped row');
});

test('warm Claude: one sticky wait spends the budget and the next refusal escapes to GLM', TIMEOUT, async t => {
  let warm;
  const { am, port, remote } = await fixture(t, [CLAUDE('claude a'), CLAUDE('claude b'), GLM('glm free')],
    pin => warm && pin === warm ? busy(3) : 'sse');
  assertServed(await postTurn(port, BODY, ALL));
  [warm] = remote.hits;
  assert.match(warm, /^claude /, 'the first turn warms a Claude row');
  assertServed(await postTurn(port, BODY, ALL));
  assert.deepEqual(remote.hits.slice(1), [warm, warm, 'glm free'],
    'one sticky wait, one same-row retry that confirms busy, then GLM instead of the Claude sibling');
  const served = mirror(am, 'glm free').loadEvents.findLast(event => event.success);
  assert.equal(served?.busyWaitMs, BUDGET, 'the successful replay records exactly one full sticky wait');
  assert.equal(served?.moveCause, 'busy', 'the escape keeps the existing busy accounting label');
});

test('a client cancelling in a sticky wait releases the lease and is never replayed', TIMEOUT, async t => {
  let warm;
  const { am, port, remote } = await fixture(t, [CLAUDE('claude a'), GLM('glm free')],
    pin => warm && pin === warm ? busy(3) : 'sse');
  assertServed(await postTurn(port, BODY, ALL));
  [warm] = remote.hits;
  const controller = new AbortController();
  const holdsWarm = am.holdsWarmConversation.bind(am);
  am.holdsWarmConversation = (...args) => {
    const held = holdsWarm(...args);
    // In sticky mode this warm check is made by the busy-wait path. Start sleep
    // (and install its close listeners) before triggering the cancellation.
    if (held) queueMicrotask(() => controller.abort());
    return held;
  };
  const lines = await captureLog(async () => {
    await assert.rejects(postTurn(port, BODY, { ...ALL, signal: controller.signal }), { name: 'AbortError' },
      'the in-flight client sees its own cancellation');
    await delay(BUDGET + 250);
  });
  assert.equal(lines.filter(line => line.includes('client left during the wait')).length, 1, 'the busy wait observed cancellation');
  assert.deepEqual(remote.hits.slice(1), [warm], 'past the wait deadline, no replay reached Claude or GLM');
  assert.ok(am.accounts.every(account => account.inFlight === 0 && account.activeWeight === 0), 'all account leases are released');
});
