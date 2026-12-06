// A stop or restart must not cut a reply that is still streaming.
//
// 2026-12-06, the Mokka cloud pool: a machine resize stopped the pool while two
// replies were streaming. The pool logged "waiting up to 15s for 2 active
// request(s), then forcing exit" and cut them; a user saw "The response stopped
// arriving". The drain's fixed ceiling was written for a person quitting their own
// terminal under a request flood, where waiting forever is the wrong answer. A
// service that streams for other people needs the opposite: an open stream is
// waited for, within a much longer bound, and the stop says which number it waits on.
//
// These tests drive the REAL CLI (`maxpool server`) with a stub upstream that
// streams a reply slowly, then send SIGTERM mid-stream.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// A stub Anthropic-style upstream. A real `message_start` carrying the model first
// (the pool holds chunks until that event is complete), then `chunks` deltas `gapMs`
// apart, then `message_delta` + `message_stop`.
function startStreamingUpstream({ chunks, gapMs }) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stub","type":"message","role":"assistant","model":"claude-stub","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n`);
    let i = 0;
    const timer = setInterval(() => {
      i += 1;
      res.write(`event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${i};"}}\n\n`);
      if (i >= chunks) {
        clearInterval(timer);
        res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      }
    }, gapMs);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen })));
}

// POST /v1/messages with stream:true; resolves with every text chunk received, in order.
function streamRequest(port, apiKey, { onFirstChunk, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: {
      'content-type': 'application/json', 'x-api-key': apiKey, accept: 'text/event-stream' } });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.on('response', res => {
      let buf = ''; const text = []; let first = false;
      res.setEncoding('utf8');
      res.on('data', c => {
        // Complete SSE events only: a network chunk can end mid-event, and a delta's
        // digits must never be read from a half-received JSON string.
        buf += c;
        const events = buf.split('\n\n');
        buf = events.pop();
        for (const ev of events) {
          const line = ev.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          let data; try { data = JSON.parse(line.slice(6)); } catch { continue; }
          if (data?.type === 'content_block_delta' && data.delta?.type === 'text_delta') {
            text.push(data.delta.text);
            if (!first) { first = true; onFirstChunk?.(); }
          }
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, text, raw: text.join('') }));
      res.on('aborted', () => resolve({ status: res.statusCode, text, raw: text.join(''), aborted: true }));
    });
    req.end(JSON.stringify({ model: 'claude-stub', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }));
  });
}

async function waitFor(pred, timeoutMs = 20000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await pred()) return true; await new Promise(r => setTimeout(r, stepMs)); }
  throw new Error('waitFor predicate never became true');
}

async function bootPool(t, { upstreamPort, shutdown }) {
  const port = await getFreePort();
  const apiKey = 'mp-test-key';
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-stop-drain-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { host: '127.0.0.1', port, apiKey },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    updateCheck: false, switchThreshold: 0.90, eventLog: false, shutdown,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'sk-ant-stub' }],
  }) + '\n');
  let out = '';
  const child = spawn(process.execPath, [cliPath, 'server'], {
    env: { ...process.env, MAXPOOL_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  const exited = new Promise(r => child.once('exit', (code, signal) => r({ code, signal })));
  t.after(async () => {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  });
  await waitFor(async () => {
    try {
      const s = new net.Socket(); const ok = await new Promise(res => { s.once('connect', () => res(true)); s.once('error', () => res(false)); s.connect(port, '127.0.0.1'); });
      s.destroy(); return ok;
    } catch { return false; }
  }, 20000);
  return { child, port, apiKey, exited, out: () => out };
}

test('SIGTERM during a streaming reply: the reply finishes and the pool exits after it', { timeout: 90_000 }, async t => {
  // 40 chunks x 150 ms = a ~6 s stream: longer than the old 15 s? no — well within the new bound.
  const upstream = await startStreamingUpstream({ chunks: 40, gapMs: 150 });
  t.after(() => new Promise(r => upstream.server.close(r)));
  const pool = await bootPool(t, { upstreamPort: upstream.port, shutdown: { drainTimeoutMs: 15_000, streamDrainTimeoutMs: 60_000 } });

  let gotFirst = false;
  const reply = streamRequest(pool.port, pool.apiKey, { onFirstChunk: () => { gotFirst = true; } });
  await waitFor(() => gotFirst, 20000);

  // Stop the pool while the reply is streaming.
  pool.child.kill('SIGTERM');

  const [result, exit] = await Promise.all([reply, pool.exited]);
  assert.notEqual(result.aborted, true, `the streaming reply was cut by the stop (got ${result.text.length} deltas): ${pool.out().slice(-600)}`);
  assert.deepEqual(result.text, Array.from({ length: 40 }, (_, i) => `${i + 1};`), 'the reply arrived whole, every delta in order');
  assert.equal(result.status, 200);
  assert.equal(exit.code, 0, `the pool should exit cleanly after draining: exit ${exit.code}/${exit.signal}`);
  assert.match(pool.out(), /Stopped accepting new requests; waiting up to 60s for 1 active request\(s\)/, 'the stop names the longer bound and the count it waits on');
  assert.doesNotMatch(pool.out(), /Drain timeout/, 'nothing was force-closed');
});

test('a stream longer than the bound is still cut, and the stop says so', { timeout: 90_000 }, async t => {
  // 400 ms of stream, a 1 s bound: the bound is honoured and reported.
  const upstream = await startStreamingUpstream({ chunks: 60, gapMs: 100 });
  t.after(() => new Promise(r => upstream.server.close(r)));
  const pool = await bootPool(t, { upstreamPort: upstream.port, shutdown: { drainTimeoutMs: 1000, streamDrainTimeoutMs: 2000 } });

  let gotFirst = false;
  const reply = streamRequest(pool.port, pool.apiKey, { onFirstChunk: () => { gotFirst = true; } });
  await waitFor(() => gotFirst, 20000);
  pool.child.kill('SIGTERM');

  const [result, exit] = await Promise.all([reply, pool.exited]);
  assert.match(pool.out(), /Drain timeout after 2s; exiting with 1 active request\(s\) still open/, 'a stream that outlives the bound is reported, not silently dropped');
  assert.equal(exit.code, 1, 'a forced close is not a clean exit');
  assert.ok(result.aborted === true || result.text.length < 60, 'the over-long stream really was cut');
});

test('status reports the counter a stop waits on, and it follows a streaming reply', { timeout: 60_000 }, async t => {
  const upstream = await startStreamingUpstream({ chunks: 30, gapMs: 100 });
  t.after(() => new Promise(r => upstream.server.close(r)));
  const pool = await bootPool(t, { upstreamPort: upstream.port, shutdown: { drainTimeoutMs: 1000, streamDrainTimeoutMs: 60_000 } });
  const status = async () => {
    const body = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: pool.port, path: '/maxpool/status', headers: { 'x-api-key': pool.apiKey } }, res => {
        let b = ''; res.setEncoding('utf8'); res.on('data', c => b += c); res.on('end', () => resolve(b));
      }).on('error', reject);
    });
    return JSON.parse(body);
  };
  assert.equal((await status()).activeRequests, 0, 'idle: the stop log\'s counter is exposed');
  let gotFirst = false;
  const reply = streamRequest(pool.port, pool.apiKey, { onFirstChunk: () => { gotFirst = true; } });
  await waitFor(() => gotFirst, 20000);
  assert.equal((await status()).activeRequests, 1, 'while a reply streams, status says one request is active');
  await reply;
  await waitFor(async () => (await status()).activeRequests === 0, 5000);
});

test('an idle pool still stops at the short drain, not the long one', { timeout: 60_000 }, async t => {
  const upstream = await startStreamingUpstream({ chunks: 1, gapMs: 10 });
  t.after(() => new Promise(r => upstream.server.close(r)));
  const pool = await bootPool(t, { upstreamPort: upstream.port, shutdown: { drainTimeoutMs: 1000, streamDrainTimeoutMs: 120_000 } });
  const t0 = Date.now();
  pool.child.kill('SIGTERM');
  const exit = await Promise.race([pool.exited, new Promise(r => setTimeout(() => r({ timeout: true }), 8000))]);
  assert.notEqual(exit.timeout, true, 'an idle pool did not stop');
  assert.ok(Date.now() - t0 < 6000, `an idle stop took ${Date.now() - t0} ms; the long bound must not apply when nothing is streaming`);
  assert.match(pool.out(), /Shutdown complete\./);
});
