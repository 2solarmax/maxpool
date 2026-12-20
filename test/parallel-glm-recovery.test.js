import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function listen(t, server) {
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

const reply = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('queued GLM requests use one slot at a time after a 1302 refusal', { timeout: 8000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'maxpool-parallel-glm-'));
  const env = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    await rm(home, { recursive: true, force: true });
  });
  // Match the isolated loopback fixtures: no ambient proxy, credentials, or config.
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'TMPDIR', 'LANG', 'TZ', 'SYSTEMROOT'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, MAXPOOL_CONFIG: join(home, 'fixture.json') });
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  // routing.limits 'off': the learned z.ai cap that predates the adaptive limit (which grows
  // after a used success; test/adaptive-limit-integration.test.js covers adaptive).
  const am = new AccountManager([], 0.9, { routingMode: 'balance', limits: { mode: 'off' } });

  let hits = 0;
  let refusals = 0;
  let peak = 0;
  const active = new Set();
  let unpolled;
  const finishAll = () => { for (const pending of active) finish(pending); };
  const finish = res => {
    active.delete(res);
    reply(res, 200, { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'glm-5.3',
      content: [{ type: 'text', text: 'recovered' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const provider = await listen(t, http.createServer((req, res) => {
    req.resume();
    if (req.method !== 'POST' || req.url !== '/v1/messages') return reply(res, 404, {});
    hits++;
    if (hits === 1) {
      refusals++;
      return reply(res, 429, { error: { type: 'rate_limit_error', code: '1302', message: 'Concurrency limit reached' } });
    }
    active.add(res);
    peak = Math.max(peak, active.size);
    // Hold this response open until every other waiter has polled once. A proxy that
    // sends a second request anyway is released at once, so it can never hang.
    unpolled = new Set(am.queueState.waiting.map(ticket => ticket.id));
    if (active.size > 1 || unpolled.size === 0) finishAll();
  }));
  const hasAvailableRoute = am.hasAvailableRoute;
  t.mock.method(am, 'hasAvailableRoute', function (info, ...args) {
    const available = hasAvailableRoute.call(this, info, ...args);
    if (unpolled?.delete(info.queueTicket?.id) && unpolled.size === 0) finishAll();
    return available;
  });

  am.loadConfigProviders([{ name: 'fixture', provider: 'zai', token: 'fixture', upstream: provider }]);
  const [row] = am.accounts;
  const proxy = await listen(t, createProxyServer(am, {
    upstream: provider,
    proxy: { apiKey: 'fixture' },
    queue: { enabled: true, pollMs: 100, nonStreamMaxWaitMs: 4000 },
  }));
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
  const pending = [];
  function post(i) {
    pending.push(fetch(`${proxy}/v1/messages`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': 'fixture', 'x-maxpool-profile': 'all',
        'x-maxpool-provider': 'zai', 'x-maxpool-session': `parallel-${i}` },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: `fixture ${i}` }] }),
    }).then(async res => ({ status: res.status, body: await res.json() })));
    pending.at(-1).catch(() => {}); // observed below even if an admission assertion fails
  }
  async function waitForQueue(count) {
    const deadline = Date.now() + 2000;
    while (am.queueState.waiting.length < count && Date.now() < deadline) await delay(5);
    assert.equal(am.queueState.waiting.length, count, 'all expected requests entered the real queue');
  }

  try {
    post(0);
    await waitForQueue(1);
    assert.equal(row.status, 'throttled');
    for (let i = 1; i < 4; i++) post(i);
    await waitForQueue(4);
    assert.equal(hits, 1, 'nothing else reached the provider before expiry');
    assert.ok(row.rateLimitedUntil > Date.now(), 'the real refusal deadline is still in force');
    row.rateLimitedUntil = Date.now() - 1; // let normal routing observe expiry

    const answers = await Promise.all(pending);
    assert.equal(peak, 1, 'the provider never saw overlapping recovery requests');
    assert.equal(hits, 5, 'one refusal followed by one successful send per waiting request');
    assert.equal(refusals, 1, 'the reopened row was not refused a second time');
    for (const { status, body } of answers) {
      assert.equal(status, 200);
      assert.equal(body.content[0].text, 'recovered');
    }
  } finally {
    abort.abort();
    await Promise.allSettled(pending);
  }
});
