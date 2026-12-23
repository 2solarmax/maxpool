// A Claude account that accepts the connector list and never answers must not hold the call
// again after its first-byte limit (own file: the limit is read when the server loads).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { pool, claude } from './affinity-fixture.js';
import { AccountManager } from '../src/account-manager.js';
import { PoolLink } from '../src/pool-link.js';

process.env.MAXPOOL_TTFB_MS = '5000';
const { createProxyServer } = await import('../src/server.js');
const SHORT = { countTokensMaxWaitMs: 1000 };   // below the first-byte limit, as in production
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const stop = async (servers) => { for (const s of servers) { s.closeAllConnections(); await new Promise(r => s.close(r)); } };
const ask = (port) => fetch(`http://127.0.0.1:${port}/v1/mcp_servers`, {
  signal: AbortSignal.timeout(20_000), headers: { 'x-api-key': 'tc-test', 'x-maxpool-profile': 'all' } });

/** A pool with one Claude account whose upstream accepts and never answers. */
async function silentPool() {
  const seen = { hits: 0 };
  const upstream = http.createServer(() => { seen.hits++; });
  const url = `http://127.0.0.1:${await listen(upstream)}`;
  const { m } = pool([{ ...claude('a1'), upstream: url }]);
  const proxy = createProxyServer(m, { proxy: { apiKey: 'tc-test' }, upstream: url, queue: SHORT });
  return { seen, upstream, url, proxy, port: await listen(proxy) };
}

test('a silent Claude account ends the call after one first-byte limit', async () => {
  const p = await silentPool();
  try {
    assert.equal((await ask(p.port)).status, 503);
    assert.equal(p.seen.hits, 1);
  } finally { await stop([p.proxy, p.upstream]); }
});

test('the same through a linked pool: its 503 is not queued as a network failure', async () => {
  const p = await silentPool();
  const edge = new AccountManager([], 0.9);
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${p.port}`, key: 'tc-test' });
  await link.poll();
  edge.setPoolLinks([link]);
  assert.deepEqual(edge.accounts.map(a => a.remote != null), [true]);
  const front = createProxyServer(edge, { proxy: { apiKey: 'tc-test' }, upstream: p.url, queue: SHORT });
  const port = await listen(front);
  try {
    assert.ok((await ask(port)).status >= 500);
  } finally { edge.setPoolLinks([]); await stop([front, p.proxy, p.upstream]); }
});
