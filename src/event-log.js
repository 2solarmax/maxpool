// Persistent, rotating, low-overhead event log so incidents are investigable
// after the fact (the TUI activity feed is in-memory only and scrolls away). It
// mirrors the existing `[Maxpool] …` console stream — routing, network errors,
// cooldowns, token refreshes, reloads, upstream-throttle — to a file that
// survives the terminal. Logging must NEVER throw into the proxy path, so every
// write is fire-and-forget and all errors are swallowed.

import { appendFile, stat, rename, chmod } from 'node:fs/promises';
import { isatty } from 'node:tty';
import { writeSync } from 'node:fs';

// A whole number >= 1, else the default: zero, negative, fractional-below-one, blank or
// non-numeric settings must never turn rotation off or make it rotate on every check.
function positiveIntEnv(name, fallback) {
  const n = Math.floor(Number(process.env[name]));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
}

// Keep enough history to diagnose a burst without rotating its start away mid-investigation.
const MAX_BYTES = positiveIntEnv('MAXPOOL_LOG_MAX_BYTES', 20 * 1024 * 1024);
const MAX_GENERATIONS = positiveIntEnv('MAXPOOL_LOG_GENERATIONS', 10);
const ROTATE_CHECK_MS = 2000;        // rotation-owner size-check cadence
// Cap each line below the platform PIPE_BUF (512 B on macOS) so concurrent
// O_APPEND writes from coexisting processes during a reload stay atomic (never
// interleave). 24-char ISO timestamp + space + body + newline must fit.
const MAX_BODY = 480;
const MAX_QUEUED = 10_000;            // bound the in-flight queue if the disk stalls

let logPath = null;
let manageRotation = false;           // SINGLE owner rotates (supervisor, or the lone unsupervised worker)
let rotationTimer = null;
let writeChain = Promise.resolve();
let queued = 0;
let dropped = 0;
let origConsole = null;

export function setEventLogPath(path, { manageRotation: owns = false } = {}) {
  logPath = path || null;
  manageRotation = Boolean(owns);
  if (rotationTimer) { clearInterval(rotationTimer); rotationTimer = null; }
  if (logPath) {
    // 0600 even on a pre-existing file (appendFile's mode only applies on create).
    chmod(logPath, 0o600).catch(() => {});
    if (manageRotation) {
      rotationTimer = setInterval(() => { rotateIfNeeded().catch(() => {}); }, ROTATE_CHECK_MS);
      rotationTimer.unref?.();
    }
  }
}

/**
 * Redact obvious secrets BEFORE anything reaches disk. We only ever log summaries
 * (account names, statuses, error classes) — never raw tokens/headers/bodies — but
 * this is defense-in-depth so a future log line that happens to include a token
 * can't leak through the persisted file.
 */
export function redactSecrets(s) {
  return String(s)
    .replace(/sk-ant-[A-Za-z0-9._-]+/g, 'sk-ant-[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/(["']?(?:access|refresh)_?token["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{8,}/gi, '$1[redacted]')
    .replace(/(["']?api[_-]?key["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{8,}/gi, '$1[redacted]');
}

export function appendEventLog(msg) {
  if (!logPath || msg == null) return;
  if (queued >= MAX_QUEUED) { dropped++; return; } // disk stalled — drop, don't grow memory unbounded
  queued++;
  writeChain = writeChain.then(() => writeLine(msg)).catch(() => {}).finally(() => { queued--; });
}

// Truncate to at most maxBytes UTF-8 bytes (not chars) without splitting a
// multibyte codepoint, so the final line stays under PIPE_BUF for atomic O_APPEND.
function capBytes(s, maxBytes) {
  if (Buffer.byteLength(s) <= maxBytes) return s;
  let str = Buffer.from(s).subarray(0, maxBytes - 3).toString('utf8'); // room for '…' (3 B)
  if (str.endsWith('�')) str = str.slice(0, -1); // drop a partial trailing codepoint
  return str + '…';
}

async function writeLine(rawMsg) {
  const path = logPath;
  if (!path) return;
  try {
    // The drop sentinel is its OWN append so neither write exceeds PIPE_BUF.
    if (dropped > 0) {
      const n = dropped; dropped = 0;
      await appendFile(path, `${new Date().toISOString()} [event-log] dropped ${n} line(s) (disk stalled)\n`, { mode: 0o600 });
    }
    // Redaction + formatting on the DRAINED async chain, off the request hot path.
    let body = redactSecrets(String(rawMsg)).replace(/\s*\n\s*/g, ' ');
    body = capBytes(body, MAX_BODY);
    await appendFile(path, `${new Date().toISOString()} ${body}\n`, { mode: 0o600 });
  } catch { /* logging must never throw into the proxy */ }
}

// Rotation is run by a SINGLE owner's timer (never inside writeLine), so two
// coexisting processes during a reload can't both rename and clobber each other's
// archive. Appends are O_APPEND to the path, so a rename mid-stream just means the
// next append re-creates the live file — no lost current lines.
export async function rotateIfNeeded() {
  const path = logPath;
  if (!path) return;
  const st = await stat(path).catch(() => null);
  if (st && st.size > MAX_BYTES) {
    // Cascade .N-1 -> .N (oldest first) so N generations survive instead of one.
    for (let i = MAX_GENERATIONS - 1; i >= 1; i--) {
      await rename(`${path}.${i}`, `${path}.${i + 1}`).catch(() => {});
    }
    await rename(path, `${path}.1`).catch(() => {});
  }
}

/**
 * Tee console.log/console.error to the event log while preserving their normal
 * output (stdout in plain mode; the TUI separately re-points console at its ring
 * buffer, whose _addLog also calls appendEventLog, so TUI-mode lines persist too).
 */
let stdoutSuppressed = false;

/**
 * Suppress the console mirror's STDOUT passthrough (the event-log append still
 * runs). Used during a seamless TUI reload so a worker that doesn't currently own
 * the terminal — the new worker before its takeover, or the old worker draining
 * after it handed the TTY off — can't paint plain log lines over the live TUI of
 * the worker that DOES own it. Per-process (each worker has its own module state),
 * so it never affects the other worker. Read live inside the mirror, so lifting it
 * takes effect immediately even for a console wrapper captured earlier.
 */
export function setConsoleStdoutSuppressed(v) { stdoutSuppressed = !!v; }

// Streams made non-blocking by setConsoleNonBlocking (real terminals only).
const nonBlockingStreams = new Set();

/**
 * Never let the terminal stall this process (2026-11-13: the supervisor sat inside a
 * console.log for 7+ minutes while the terminal was not reading, so a failed reload was
 * neither rolled back nor reaped). Node writes a TTY synchronously; this turns the real
 * terminal streams non-blocking — the same switch the TUI makes for its own frames
 * (tui.js start()) — and the console mirror then drops a line's terminal copy while the
 * terminal has not taken what it already got. The event log still gets every line.
 * libuv reopens a TTY per process, so this never changes another process's terminal.
 * Returns the number of streams switched.
 */
export function setConsoleNonBlocking({ streams = [process.stdout, process.stderr], isTTY = s => isatty(s.fd) } = {}) {
  let n = 0;
  for (const s of streams) {
    if (!s || nonBlockingStreams.has(s) || !isTTY(s) || typeof s._handle?.setBlocking !== 'function') continue;
    try { s._handle.setBlocking(false); nonBlockingStreams.add(s); n++; } catch { /* not a libuv tty */ }
  }
  return n;
}

/**
 * Turn the switched streams non-blocking AGAIN. Call right after spawning a child with
 * inherited stdio: libuv's child setup clears O_NONBLOCK on fds 0-2 (uv__process_child_init),
 * and an inherited fd shares the parent's open file description, so every such spawn
 * silently makes the parent's terminal blocking again (2026-11-13: the supervisor still
 * froze in write() after spawning the reload worker). spawn() returns only after the
 * child has exec'd, so the child's reset is already done when this runs.
 */
export function reassertConsoleNonBlocking() {
  for (const s of nonBlockingStreams) {
    try { s._handle?.setBlocking?.(false); } catch { /* stream gone */ }
  }
}

/**
 * Undo setConsoleNonBlocking — for EXIT paths only. A non-blocking write still queued at
 * process.exit is dropped, so a fatal message printed on the way out vanished
 * (red-team 2026-11-13: a respawn's EADDRINUSE). Blocking is right there: the process
 * is ending anyway, and the message waits for the terminal instead of being lost.
 */
export function setConsoleBlocking() {
  for (const s of nonBlockingStreams) {
    try { s._handle?.setBlocking?.(true); } catch { /* stream gone */ }
  }
  nonBlockingStreams.clear();
}

/**
 * Print the lines that explain why the process is about to exit, so that they reach the
 * terminal even when it is not reading. A stderr we made non-blocking is made blocking
 * again and written directly (fd 2), past anything still queued in front of it; every
 * other stderr prints through console.error as usual.
 */
export function printFatal(lines, { stream = process.stderr, write = writeSync } = {}) {
  if (!nonBlockingStreams.has(stream)) {
    for (const line of lines) console.error(line);
    return;
  }
  setConsoleBlocking();
  for (const line of lines) {
    try { appendEventLog(line); } catch { /* never */ }
    try { write(stream.fd, `${line}\n`); } catch { /* terminal gone */ }
  }
}

/** True when `stream` is one we made non-blocking and the terminal has not drained it. */
function terminalBehind(stream) {
  return nonBlockingStreams.has(stream) && Boolean(stream.writableNeedDrain);
}

export function installConsoleMirror() {
  if (origConsole) return; // idempotent
  origConsole = { log: console.log.bind(console), error: console.error.bind(console) };
  for (const method of ['log', 'error']) {
    const orig = origConsole[method];
    console[method] = (...args) => {
      try { appendEventLog(args.map(a => (typeof a === 'string' ? a : String(a))).join(' ')); } catch { /* never */ }
      if (stdoutSuppressed) return;
      // Read the stream live: a test (or the TUI) may swap process.stdout.
      if (terminalBehind(method === 'log' ? process.stdout : process.stderr)) return;
      orig(...args);
    };
  }
}

/** Test-only barrier: resolves once every queued append has settled. */
export const flushEventLog = () => writeChain;

/** Test-only: restore console + reset all module state so tests don't bleed. */
export function __resetEventLogForTest() {
  if (origConsole) { console.log = origConsole.log; console.error = origConsole.error; origConsole = null; }
  if (rotationTimer) { clearInterval(rotationTimer); rotationTimer = null; }
  logPath = null; manageRotation = false; writeChain = Promise.resolve(); queued = 0; dropped = 0; stdoutSuppressed = false;
  nonBlockingStreams.clear();
}
