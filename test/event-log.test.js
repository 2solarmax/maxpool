import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, truncate, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setEventLogPath, appendEventLog, flushEventLog, redactSecrets,
  installConsoleMirror, setConsoleStdoutSuppressed, __resetEventLogForTest,
} from '../src/event-log.js';

async function tmpLog() {
  const dir = await mkdtemp(join(tmpdir(), 'maxpool-evlog-'));
  return join(dir, 'maxpool.log');
}

test('appendEventLog writes a timestamped, redacted, newline-terminated line', async () => {
  const path = await tmpLog();
  setEventLogPath(path);
  appendEventLog('[Maxpool] Switched to account "personal"');
  await flushEventLog();
  const text = await readFile(path, 'utf-8');
  assert.match(text, /^\d{4}-\d\d-\d\dT[\d:.]+Z .*Switched to account "personal"\n$/);
  __resetEventLogForTest();
});

test('setConsoleStdoutSuppressed mutes the mirror STDOUT passthrough but keeps the event-log append', async () => {
  // Powers the seamless TUI reload: a worker that doesn't own the terminal must not
  // paint stdout, but its lines must still persist to the on-disk log.
  const path = await tmpLog();
  setEventLogPath(path);
  const realWrite = process.stdout.write.bind(process.stdout);
  let stdoutHits = 0;
  process.stdout.write = (...a) => { stdoutHits++; return realWrite(...a); };
  installConsoleMirror();
  try {
    setConsoleStdoutSuppressed(true);
    console.log('[Maxpool] muzzled-line-should-not-hit-stdout');
    const hitsWhileSuppressed = stdoutHits;
    setConsoleStdoutSuppressed(false);
    console.log('[Maxpool] audible-line');
    assert.equal(hitsWhileSuppressed, 0, 'suppressed → zero stdout writes');
    assert.ok(stdoutHits > 0, 'lifted → stdout writes resume');
  } finally {
    process.stdout.write = realWrite;
    await flushEventLog();
  }
  const text = await readFile(path, 'utf-8');
  assert.match(text, /muzzled-line-should-not-hit-stdout/, 'the suppressed line STILL reached the event log');
  assert.match(text, /audible-line/);
  __resetEventLogForTest();
});

test('redactSecrets strips tokens/bearer/refresh+access tokens/api keys', () => {
  assert.match(redactSecrets('authorization: Bearer abc.def-123'), /Bearer \[redacted\]/);
  assert.match(redactSecrets('key sk-ant-oat01-AbC_dEf'), /sk-ant-\[redacted\]/);
  assert.match(redactSecrets('{"refresh_token":"rt_9aZ-bc.dEf01"}'), /\[redacted\]/);
  assert.match(redactSecrets('apiKey=AKIA1234567890abcd'), /\[redacted\]/);
  // a normal account name / status is NOT mangled
  assert.equal(redactSecrets('Switched to account "max@dubner.io" (200)'), 'Switched to account "max@dubner.io" (200)');
});

test('a multi-line message is collapsed to ONE line and capped < PIPE_BUF (macOS 512B atomicity)', async () => {
  const path = await tmpLog();
  setEventLogPath(path);
  appendEventLog('[Maxpool] boom\n  at a()\n  at b()');                 // multi-line stack
  appendEventLog('X'.repeat(2000));                                     // oversized ASCII
  appendEventLog('的'.repeat(600));                                     // oversized MULTIBYTE (3 B/char → ~1800 B)
  appendEventLog('🔥'.repeat(400));                                     // oversized emoji (4 B/char)
  await flushEventLog();
  const lines = (await readFile(path, 'utf-8')).split('\n').filter(Boolean);
  for (const line of lines) {
    assert.ok(!line.slice(25).includes('\n'), 'collapsed to a single line');
    // BYTE length must stay under PIPE_BUF even for multibyte content (the char-cap bug).
    assert.ok(Buffer.byteLength(line) < 512, `line stays < PIPE_BUF (bytes) for atomic O_APPEND, got ${Buffer.byteLength(line)}`);
  }
  assert.match(lines[0], /boom at a\(\) at b\(\)/);
  __resetEventLogForTest();
});

test('installConsoleMirror tees console.log to the file AND preserves output; reset restores console', async () => {
  const path = await tmpLog();
  setEventLogPath(path);
  const realLog = console.log;
  let passthrough = '';
  console.log = (...a) => { passthrough += a.join(' '); }; // capture the "original" the mirror should still call
  installConsoleMirror();
  console.log('[Maxpool] hello from the mirror');
  await flushEventLog();
  const text = await readFile(path, 'utf-8');
  assert.match(text, /hello from the mirror/, 'teed to the file');
  assert.match(passthrough, /hello from the mirror/, 'original console.log still called (output preserved)');
  __resetEventLogForTest();
  console.log = realLog;
});

test('appendEventLog NEVER throws on an unwritable path, and the queue drains', async () => {
  setEventLogPath('/this/path/does/not/exist/maxpool.log');
  assert.doesNotThrow(() => appendEventLog('[Maxpool] should be swallowed'));
  await flushEventLog(); // resolves (errors swallowed)
  __resetEventLogForTest();
});

const setEnv = (name, value) => {
  if (value == null) delete process.env[name];
  else process.env[name] = String(value);
};

for (const [mode, size, generations] of [['defaults', 20 * 1024 * 1024, 10], ['environment', 64, 3]]) {
  test(`event log rotation reads ${mode} for size and generations`, async t => {
    const sizeEnv = 'MAXPOOL_LOG_MAX_BYTES';
    const generationsEnv = 'MAXPOOL_LOG_GENERATIONS';
    const priorSize = process.env[sizeEnv];
    const priorGenerations = process.env[generationsEnv];
    t.after(() => { setEnv(sizeEnv, priorSize); setEnv(generationsEnv, priorGenerations); });
    setEnv(sizeEnv, mode === 'environment' ? size : null);
    setEnv(generationsEnv, mode === 'environment' ? generations : null);
    // A fresh module models worker startup with these environment settings.
    const log = await import(`../src/event-log.js?rotation=${mode}`);
    t.after(log.__resetEventLogForTest);
    const path = await tmpLog();
    log.setEventLogPath(path, { manageRotation: true });
    await writeFile(path, '');
    await truncate(path, size);
    await log.rotateIfNeeded();
    assert.equal(existsSync(`${path}.1`), false, 'does not rotate at the limit');
    for (let i = 1; i <= generations; i++) await writeFile(`${path}.${i}`, `generation ${i}`);
    await truncate(path, size + 1);
    await log.rotateIfNeeded();
    assert.equal((await stat(`${path}.1`)).size, size + 1, 'archives the whole file once over the limit');
    assert.equal(await readFile(`${path}.${generations}`, 'utf-8'), `generation ${generations - 1}`);
    assert.equal(existsSync(`${path}.${generations + 1}`), false);
    log.appendEventLog('[Maxpool] post-rotation line');
    await log.flushEventLog();
    assert.match(await readFile(path, 'utf-8'), /post-rotation line/, 'live log restarts cleanly after rotation');
  });
}

for (const bad of ['-5', '-1048576', '0', '0.4', '', '   ', 'abc', 'NaN', 'Infinity', '1e999']) {
  test(`event log settings fall back to the defaults when invalid (${JSON.stringify(bad)})`, async t => {
    const sizeEnv = 'MAXPOOL_LOG_MAX_BYTES';
    const generationsEnv = 'MAXPOOL_LOG_GENERATIONS';
    const priorSize = process.env[sizeEnv];
    const priorGenerations = process.env[generationsEnv];
    t.after(() => { setEnv(sizeEnv, priorSize); setEnv(generationsEnv, priorGenerations); });
    setEnv(sizeEnv, bad);
    setEnv(generationsEnv, bad);
    const log = await import(`../src/event-log.js?invalid=${encodeURIComponent(bad)}`);
    t.after(log.__resetEventLogForTest);
    const path = await tmpLog();
    log.setEventLogPath(path, { manageRotation: true });
    // Within the 20 MB default: an invalid value must not rotate (a zero or negative size would).
    await writeFile(path, Buffer.alloc(1024 * 1024, 0x61));
    await log.rotateIfNeeded();
    assert.equal(existsSync(`${path}.1`), false, 'no rotation at 1 MB');
    // Above the default size it rotates, and keeps 10 generations (not fewer, not unbounded).
    await truncate(path, 20 * 1024 * 1024 + 1);
    for (let i = 1; i <= 10; i++) await writeFile(`${path}.${i}`, `generation ${i}`);
    await log.rotateIfNeeded();
    assert.equal((await stat(`${path}.1`)).size, 20 * 1024 * 1024 + 1);
    assert.equal(await readFile(`${path}.10`, 'utf-8'), 'generation 9', 'ten generations are kept');
    assert.equal(existsSync(`${path}.11`), false);
  });
}

test('disabled path: appendEventLog is a no-op when no path is set', async () => {
  __resetEventLogForTest(); // logPath = null
  assert.doesNotThrow(() => appendEventLog('[Maxpool] nothing should happen'));
  await flushEventLog();
});
