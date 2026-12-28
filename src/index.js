#!/usr/bin/env node

import net from 'node:net';
import { listNativeCodexModels, loginNativeCodex, nativeCodexOwnerIdentity } from './codex-native.js';
import { validCodexCatalog } from './codex-model-routing.js';
import { ResetCreditRedeemer } from './codex-reset-credits.js';

// DUAL-STACK TUNING (2026-10-08). Node ≥20 enables happy-eyeballs with a 250ms
// per-family attempt timeout. On networks where IPv6 is degraded-but-not-dead and the
// IPv4 path needs >250ms to establish (measured today: every pool upstream call failed
// ETIMEDOUT in ~270ms while IPv4 alone answered in 3s — the whole fleet saw
// "connection dropped on every account (UPSTREAM_TTFB)"), 250ms aborts the fallback
// before IPv4 can win. 2000ms covers a slow IPv4 start; a healthy IPv6 still wins
// immediately, so well-connected networks are unaffected. Must run BEFORE any
// connection is opened, hence here at module top.
net.setDefaultAutoSelectFamilyAttemptTimeout(Number(process.env.MAXPOOL_FAMILY_ATTEMPT_MS) || 2000);
import { stat } from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { RoutingServiceAnalytics } from './routing-service-analytics.js';
import { RoutingCapacityAnalytics } from './routing-capacity-analytics.js';
import { applySettingsChange, loadOrCreateConfig, loadConfig, saveConfig, atomicConfigUpdate, getConfigPath, loadState, saveState, getStatePath, getLogPath, readGeneration, flushConfigWrites, flushStateWrites, writeCapacityDrain, readCapacityDrains, acknowledgeCapacityDrains } from './config.js';
import { setEventLogPath, installConsoleMirror, setConsoleStdoutSuppressed, setConsoleNonBlocking, reassertConsoleNonBlocking, appendEventLog, printFatal } from './event-log.js';
import { codexPoolEndpoint, sendLoginToPool, planCliLogin, resolveUsablePools } from './cloud-login.js';
import { fetchRemoteStatus } from './pool-link.js';
import { vendorUploadLines } from './request-compression.js';
import { SleepGuard } from './sleep-guard.js';
import { controllingTerminalAlive, terminalOutputAlive } from './terminal-alive.js';
import { AccountManager, combineEfficiency, expectedCapacityProviders } from './account-manager.js';
import { routingSettingsStatusLines } from './routing-settings.js';
import { applyTerminalSave, perPersonSwitchOf, routingFromDisk, adoptCommittedSwitch, cleanLabel } from './per-person-routing.js';
import { SHARING_POLICIES, SHARING_LABELS, SHARING_HINTS, sharingPolicyOf } from './account-sharing.js';
import { sessionThresholdOf } from './move-table.js';
import { sessionCapCommand } from './session-cap.js';
import { cacheUsageLabel } from './usage-label.js';
import { createProxyServer, REQUEST_IDLE_MAX_MS } from './server.js';

// ── Happy Eyeballs: stop racing a dead IPv6 leg ────────────────────────────────
// Node 20 resolves both families and, 250ms after starting the IPv4 connect, races an
// IPv6 one (autoSelectFamily, autoSelectFamilyAttemptTimeout=250). On a machine whose
// resolver returns an AAAA that BLACKHOLES — a VPN advertising IPv6 it cannot carry is
// the common case — that second leg never completes and takes the whole connect down
// with it, surfacing as UND_ERR_CONNECT_TIMEOUT / ETIMEDOUT on a network that is
// otherwise fine (curl, which falls back cleanly, succeeds in the same second).
//
// Measured 2026-08-01 on this fleet: 6,848 connect failures in one day; A/B over 14
// requests gave 12/14 at the 250ms default vs 14/14 with the timeout raised. Raising it
// is preferred over disabling the race outright: real IPv6 still wins where it works,
// and a blackholed leg simply loses instead of poisoning the attempt. `dns
// setDefaultResultOrder('ipv4first')` was ALSO measured and is NOT reliable (6 of 14 in a
// degraded window) — it reorders preference but still starts the doomed leg.
net.setDefaultAutoSelectFamilyAttemptTimeout(
  Math.max(1000, Number(process.env.MAXPOOL_FAMILY_ATTEMPT_TIMEOUT_MS) || 5000),
);
import { Prober } from './prober.js';
import { CapacityLedger } from './capacity-ledger.js';
import { loginOAuth, fetchProfile, refreshAccessToken, isTokenExpiringSoon, tokenFingerprint, isLoginCancelled, sameAccountIdentity, sameUser, organizationUnknownMatch, resolveOrganizations } from './oauth.js';
import { TUI, writeTerminalSync, reclaimRawModeLogged, whenTerminalCaughtUp } from './tui.js';
import { createTerminalModeSwitcher } from './terminal-mode.js';
import { RestartController } from './restart-controller.js';
import { canPersistOAuthRefresh, findAccountConfigIndex, isClaudeOAuthAccount, oauthTokensForDiskSync, planClaudeOAuthLogin, resolveAccounts } from './account-config.js';
import { maybeCheckForUpdate, getCurrentVersion, markApplied, clearQuarantine, captureBootVersion } from './updater.js';
import {
  runReloadBaton,
  RELOAD_SWAPPED, RELOAD_ROLLED_BACK, RELOAD_STOPPED,
  MSG_LISTEN, MSG_RELEASE, MSG_TAKEOVER, MSG_PROBE_READY,
  MSG_RELOAD_REQUEST, MSG_READY, MSG_STOPPING, MSG_FAILED, MSG_RELEASED, MSG_PRIMARY, MSG_ROLLED_BACK,
  MSG_TTY_REASSERT, MSG_CONN, describeOldWorkerExit, makeWorkerChannel, rollbackNoticeAction,
} from './reload-protocol.js';

const args = process.argv.slice(2);
const command = args[0];
const SERVER_RESTART_EXIT_CODE = 75;
// Reload readiness handshake budget. On a loaded machine (Bitdefender, many node procs,
// a local LLM) a fresh worker can need well over 10s to boot + signal ready; too tight →
// the seamless reload rolls back and the update/restart silently never lands. Generous +
// env-tunable; covers BOTH the ready and the takeover waits in runReloadBaton.
const RELOAD_READY_MS = Math.max(10_000, Number(process.env.MAXPOOL_RELOAD_READY_MS) || 30_000);
// If a seamless reload doesn't release us (→ take over) within this window, the new
// worker rolled back — self-heal admission so we don't 503 forever. Must sit ABOVE the
// baton readiness budget + margin so it never fires WHILE the baton is still handshaking.
// Default (RELOAD_READY_MS + 20s = 50s) sits comfortably above the readiness budget, so
// the self-heal never fires mid-handshake. An explicit MAXPOOL_RELOAD_SELFHEAL_MS override
// is honored down to a 15s floor (used by the reload integration test) — a sub-ready
// override only risks a spurious "rolled back" log + brief admission flap (no corruption:
// the new worker holds no lease until takeover), never a false double-writer.
const RELOAD_ROLLBACK_SELFHEAL_MS = Math.max(15_000, Number(process.env.MAXPOOL_RELOAD_SELFHEAL_MS) || RELOAD_READY_MS + 20_000);
// Seamless-reload drain cap. On a seamless reload the NEW worker already serves
// ALL new traffic while the OLD worker only finishes its own in-flight requests,
// so a long old-worker drain has zero request-facing cost — let a long streaming
// response complete instead of getting cut ("Connection closed mid-response").
// Sized ABOVE the per-request idle reaper (REQUEST_IDLE_MAX_MS, imported from
// server.js so both sizes share ONE source of truth) so an actively-progressing
// stream is never cut mid-flight; the reaper bounds a truly-stuck request, and
// this flat cap is only the last-resort ceiling. Quit/Ctrl-C keeps the short
// drainTimeoutMs (the user wants to exit now). An explicit MAXPOOL_RELOAD_DRAIN_MS
// override is honored down to a 60s floor (a shorter drain trades stream-
// completeness for faster reloads); leave it unset to auto-track the reaper +60s.
const RELOAD_DRAIN_MS = Math.max(60_000, Number(process.env.MAXPOOL_RELOAD_DRAIN_MS) || (REQUEST_IDLE_MAX_MS + 60_000));
const SERVER_WORKER_ENV = 'MAXPOOL_SERVER_WORKER';
// Set by the supervisor when it spawns a worker for a seamless reload: that
// worker boots HEADLESS (plain logs, no writer lease) and waits for the baton.
const SERVER_RELOAD_WORKER_ENV = 'MAXPOOL_RELOAD_WORKER';
// Set by the supervisor on every cold worker after its first (a restart / crash
// respawn): that worker switches raw mode off its serving thread (takeTerminal).
const SERVER_RESPAWNED_WORKER_ENV = 'MAXPOOL_RESPAWNED_WORKER';

// Is maxpool attached to an interactive terminal? Governs SIGNAL semantics: in a
// terminal a SIGHUP means "the window hung up → shut down" (never reload into a
// headless orphan that outlives the terminal and squats the port); headless /
// service mode keeps SIGHUP as the conventional reload trigger. MAXPOOL_FORCE_TTY
// lets the (non-pty) test suite exercise the terminal-hangup path deterministically.
function isInteractiveTerminal() {
  return Boolean(process.stdout.isTTY) || process.env.MAXPOOL_FORCE_TTY === '1';
}

function shutdownDrainMs(config) {
  return Math.max(1000, Number(config.shutdown?.drainTimeoutMs) || 15_000);
}

// The bound for a stop while a request is STILL STREAMING. `drainTimeoutMs` is the
// quick-quit bound (a person leaving their own terminal under a request flood must not
// hang), and it cut replies that were mid-stream when a pool serving other people was
// stopped (2026-12-06: two replies cut 15 s after a machine stop). An open stream is
// waited for up to this long instead.
function streamDrainMs(config) {
  return Math.max(1000, Number(config.shutdown?.streamDrainTimeoutMs) || 10 * 60_000);
}

// Wire up the persistent event log (default-on; disable with `eventLog: false` in
// config). Sets the path + tees console.log/error to disk so routing, network
// errors, cooldowns and reloads survive the in-memory TUI feed for later triage.
function initEventLog(config, { manageRotation = false } = {}) {
  if (config?.eventLog === false) return;
  try {
    setEventLogPath(getLogPath(), { manageRotation });
    installConsoleMirror();
  } catch { /* logging must never block startup */ }
}

// Which reload path an in-process reload request takes. ALL supervised reloads —
// TUI and headless alike — use the zero-downtime baton so the listening socket
// never closes (no ECONNREFUSED for the ~5 other sessions routing through us). A
// TUI reload additionally hands the terminal off worker→worker (the new worker
// re-renders the TUI at takeover; the old worker's terminalHandedOff guard stops
// it clobbering the shared TTY on exit). Only an UNsupervised process cold-restarts.
// The user escape hatch MAXPOOL_TUI_COLD_RESTART=1 forces the old cold path (see
// requestReload) if the TTY handoff ever misbehaves on their terminal.
function reloadStrategy({ supervised }) {
  return supervised ? 'seamless' : 'cold-restart';
}

switch (command) {
  case 'server':
    await serverCommand();
    break;
  case 'run':
    await runCommand();
    break;
  case 'login':
    await loginCommand();
    process.exit(process.exitCode ?? 0);
    break;
  case 'env':
    await envCommand();
    process.exit(0);
    break;
  case 'pool':
    await poolCommand();
    process.exit(0);
    break;
  case 'session-cap':
    try {
      console.log(JSON.stringify(await sessionCapCommand(args.slice(1))));
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
    break;
  case 'route':
    await routeCommand();
    process.exit(0);
    break;
  case 'status':
    await statusCommand();
    process.exit(0);
    break;
  case 'per-person':
    await perPersonCommand();
    process.exit(process.exitCode ?? 0);
    break;
  case 'accounts':
    await accountsCommand();
    process.exit(0);
    break;
  case 'remove':
    await removeCommand();
    process.exit(0);
    break;
  case 'rename':
    await renameCommand();
    process.exit(0);
    break;
  case 'api':
    await apiCommand();
    process.exit(0);
    break;
  case 'help':
  case '--help':
  case '-h':
    showHelp();
    break;
  default:
    // No command or unknown command → start server
    if (command && !command.startsWith('-')) {
      console.error(`Unknown command: ${command}\n`);
      showHelp();
      process.exit(1);
    }
    await serverCommand();
    break;
}

// ── server ──────────────────────────────────────────────────

async function serverCommand() {
  // A spawned worker (env flag set by the supervisor) runs the proxy itself.
  if (process.env[SERVER_WORKER_ENV] === '1') {
    return serverWorkerCommand();
  }

  // Non-TTY (e.g. `maxpool server` as a background service): keep the existing
  // tested direct-listen path. The seamless-reload feature is only active under
  // the TTY supervisor; a service manager already handles restart/respawn.
  // MAXPOOL_FORCE_SUPERVISOR=1 forces the supervisor path without a TTY (used by
  // the reload integration tests; the worker still runs plain-log without a TTY).
  const forceSupervisor = process.env.MAXPOOL_FORCE_SUPERVISOR === '1';
  if (!forceSupervisor && (!process.stdout.isTTY || !process.stdin.isTTY)) {
    return serverWorkerCommand();
  }

  return supervisorCommand();
}

// ── supervisor (TTY) ─────────────────────────────────────────
//
// Owns the listening socket for its whole life (never closes it) and hands the
// socket HANDLE to exactly one worker at a time over IPC. A worker requests a
// seamless reload; the supervisor spawns a fresh headless worker, runs the
// single-writer baton, then swaps. Any failure falls back to the tested abrupt
// exit-75 respawn. A crash-loop degrades to loud single-worker failure via an
// exponential backoff, never a tight fork loop.

async function supervisorCommand() {
  const { createServer } = await import('node:net');
  // Test-only: the restart integration test delivers a GROUP SIGUSR2 to drive the
  // worker's restart path; ignore it on the supervisor so the group signal doesn't
  // kill it (default SIGUSR2 action is terminate). Gated — never active normally.
  if (process.env.MAXPOOL_TEST_RESTART_SIGNAL === '1') process.on('SIGUSR2', () => {});
  const config = await loadOrCreateConfig();
  initEventLog(config, { manageRotation: true }); // supervisor is the single rotation owner
  const port = config.proxy.port;
  const host = config.proxy.host || '127.0.0.1';

  // Bind once. EADDRINUSE / EACCES here is a cold-start failure → exit(1) is
  // correct (there's no worker to keep alive yet).
  // pauseOnConnect: a socket the supervisor accepts must reach the worker with every
  // byte still unread, so the supervisor never consumes the request it is relaying.
  let masterServer = createServer({ pauseOnConnect: true });
  // The supervisor's accept loop is LIVE from bind until a worker confirms it is the
  // sole acceptor (MSG_PRIMARY), and again over the reload cutover gap. It shares the
  // listening socket with the worker, so it WINS some accepts. A connection accepted
  // here used to be left dangling (this server had no 'connection' handler): the client
  // hung, then got ECONNRESET, and the request never reached any worker (the flaky
  // reload-oauth-refresh test, 2026-11-08). Hand every such socket to the worker that
  // is serving, or about to: `acceptTarget` (the incoming worker during a reload) else
  // the active one. No live worker → close it so the client retries now, never hangs.
  let acceptTarget = null;
  masterServer.on('connection', sock => {
    const target = acceptTarget || activeWorker;
    if (!target || !target.child.connected) { sock.destroy(); return; }
    try {
      target.child.send({ type: MSG_CONN }, sock, err => { if (err) sock.destroy(); });
    } catch { sock.destroy(); }
  });
  const relistenMaster = (retriesOnBusy = 20) => new Promise((resolve, reject) => {
    if (masterServer.listening) { resolve(); return; }
    const onListen = () => { masterServer.removeListener('error', onErr); resolve(); };
    const onErr = err => {
      masterServer.removeListener('listening', onListen);
      // A just-SIGKILLed worker (seamless-reload fallback) may not have released the
      // listening fd yet — SIGKILL is async; the port frees within a few ms. Retry
      // bounded (~1s) rather than crashing the supervisor via handleServerListenError.
      if (err.code === 'EADDRINUSE' && retriesOnBusy > 0) {
        setTimeout(() => relistenMaster(retriesOnBusy - 1).then(resolve, reject), 50);
        return;
      }
      reject(err);
    };
    masterServer.once('error', onErr);
    masterServer.once('listening', onListen);
    masterServer.listen(port, host);
  });
  // What goes over IPC to a worker: the RAW listening handle, not the net.Server wrapper.
  // Sent as a net.Server, Node builds an intermediate net.Server in the worker that
  // listen()s on it and ACCEPTS whatever is already queued before user code can attach
  // a listener (measured: with 8 connections queued, the worker's HTTP server got 0-5
  // and the rest sat unread in that intermediate server, black-holed). The raw handle
  // has no such wrapper: the worker's http.Server listen()s on it directly.
  // Falls back to the wrapper if a future Node hides the handle (old behaviour).
  const masterHandle = () => masterServer._handle || masterServer;
  const closeMasterAccept = () => new Promise(resolve => {
    if (!masterServer.listening) { resolve(); return; }
    masterServer.close(() => resolve());
  });
  try {
    await relistenMaster();
  } catch (err) {
    handleServerListenError(err, host, port);
    return;
  }

  // The supervisor shares the terminal with the workers but owns no dashboard, so its
  // lines went out as Node's default BLOCKING tty writes. With the terminal not reading,
  // one reload log line froze it for 7+ minutes (2026-11-13): no rollback notice, no
  // reap, no fallback. From here on a full terminal costs a line's terminal copy, never
  // the supervisor (the event log keeps every line). The mirror is installed even with
  // the event log off, since it is what drops the line. Bind errors above still print
  // blocking — the process exits right after them.
  installConsoleMirror();
  setConsoleNonBlocking();

  // Keep the supervisor attached to the shell. The worker shares the supervisor's
  // process group, so a terminal Ctrl-C (SIGINT/SIGTERM) is delivered by the TTY
  // to BOTH already — the supervisor must NOT forward those or the worker gets a
  // doubled signal (the "second Ctrl-C force-quits" footgun). The supervisor
  // ignores SIGINT/SIGTERM itself (the worker drains + exits, ending the turn).
  let activeWorker = null;
  const forwardSignal = sig => { try { activeWorker?.child.kill(sig); } catch { /* ignore */ } };
  // A legacy successor cannot announce its shutdown. If it exits 1 on a
  // not-yet-listening server, the foreground group signal explains that exit.
  const noteGroupStop = () => { if (acceptTarget) acceptTarget.sawStopSignal = true; };
  process.on('SIGINT', noteGroupStop);
  process.on('SIGTERM', noteGroupStop);
  // SIGHUP: in a terminal, a window hangup delivers SIGHUP to the whole foreground
  // group, so the worker ALSO received it and (interactive) is already shutting
  // itself down — the supervisor must NOT forward a second signal, or the worker
  // gets a doubled signal that force-quits it mid-drain (non-zero exit → a fast
  // exit is then misread as a crash → respawn into a headless orphan, the exact
  // bug). Only forward in headless/service mode, where SIGHUP is the conventional
  // reload trigger and reaches the supervisor alone.
  process.on('SIGHUP', () => {
    if (!isInteractiveTerminal()) { forwardSignal('SIGHUP'); return; }
    const worker = acceptTarget;
    if (!worker || worker.terminalClosed || terminalOutputAlive()) return;
    // The foreground terminal really closed during takeover. Give the worker
    // its configured shutdown drain. Some legacy workers block in open(/dev/tty)
    // when the pty is revoked and can never announce or complete that drain.
    worker.terminalClosed = true;
    const deadline = setTimeout(() => worker.child.kill('SIGKILL'), shutdownDrainMs(config));
    deadline.unref();
    worker.child.once('exit', () => clearTimeout(deadline));
  });
  // A dead controlling terminal (window closed) makes writes to stdout/stderr emit
  // EPIPE/EIO — swallow them so a shutdown-time log can't crash the supervisor.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  // A spawn failure / stray rejection must NOT kill the supervisor (it would
  // wedge the port and drop the service). Log and let the supervision loop or
  // the reload's own error handling recover.
  process.on('uncaughtException', err => {
    console.error(`[Maxpool] Supervisor uncaughtException (continuing): ${err?.stack || err}`);
  });
  process.on('unhandledRejection', reason => {
    console.error(`[Maxpool] Supervisor unhandledRejection (continuing): ${reason}`);
  });

  // After SIGKILLing a worker that may have owned the TUI, the worker had no
  // chance to restore the terminal — the supervisor emits the restore itself
  // (exit alt-screen + show cursor + raw off) so the user's shell is clean.
  // `exiting` alone may block (writeTerminalSync: a non-blocking queue is dropped at
  // exit). On a reload fallback the supervisor keeps running and is about to respawn
  // the worker that serves the port, so there the restore is a non-blocking write
  // (2026-11-13: the blocking one froze the supervisor behind a terminal that was not
  // reading). Raw mode is left alone there: the supervisor never set it, so its
  // setRawMode(false) is a libuv no-op, and the respawned worker sets its own.
  const restoreTerminalFromSupervisor = ({ exiting = true } = {}) => {
    try {
      if (!exiting) {
        if (process.stdout.isTTY) process.stdout.write('\x1b[?25h\x1b[?1049l');
        return;
      }
      if (process.stdout.isTTY) writeTerminalSync('\x1b[?25h\x1b[?1049l');
      if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* ignore */ } }
    } catch { /* never throw */ }
  };
  process.on('exit', () => restoreTerminalFromSupervisor({ exiting: true }));

  // Crash-loop guard: count rapid consecutive non-restart exits and back off so
  // a worker that crashes on boot doesn't spin the CPU forking. A clean run for
  // a while resets the counter.
  let crashCount = 0;
  let coldSpawns = 0;
  const CRASH_WINDOW_MS = 10_000;
  const MAX_BACKOFF_MS = 8_000;

  let reloadInFlight = false;
  // Resolver for the CURRENT supervision turn. A swap re-points monitoring to
  // the new worker WITHOUT ending the turn; only an exit/fallback resolves it.
  let endTurn = null;

  // Spawn a worker in the SAME process group as the supervisor. A terminal
  // Ctrl-C (SIGINT/SIGTERM) is delivered by the TTY to the whole foreground
  // group, so BOTH already receive it — the supervisor therefore does NOT
  // forward those (that would double-deliver). Same-group also means a group
  // SIGKILL of the supervisor reaps the worker (no orphan holding the port).
  const spawnWorker = ({ reload = false, respawn = false } = {}) => {
    const env = { ...process.env, [SERVER_WORKER_ENV]: '1' };
    if (reload) env[SERVER_RELOAD_WORKER_ENV] = '1';
    if (respawn) env[SERVER_RESPAWNED_WORKER_ENV] = '1';
    const child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(),
      env,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    // The child's libuv setup just made the shared terminal blocking again — undo it.
    reassertConsoleNonBlocking();
    const worker = makeWorkerChannel(child);
    if (!reload) {
      // Cold start: hand the socket and tell it to go primary immediately.
      worker.send({ type: MSG_LISTEN }, masterHandle());
    }
    return worker;
  };

  // Wire a worker as the active primary: its RELOAD_REQUEST triggers the baton;
  // its MSG_PRIMARY means it is now the sole acceptor (so the supervisor stops
  // its own competing accept loop); its exit/spawn-error ends the turn.
  const monitorAsActive = worker => {
    activeWorker = worker;
    worker.child.removeAllListeners('message');
    worker.child.on('message', msg => {
      if (msg?.type === MSG_RELOAD_REQUEST) orchestrateReload({ reloadId: msg.reloadId }).catch(() => {});
      else if (msg?.type === MSG_PRIMARY && activeWorker === worker) {
        // The worker is now sole acceptor on the handle → stop the supervisor
        // racing it for accepts (the steady-state ~78%-hang bug). The supervisor
        // still HOLDS the socket via the worker's fd; it re-arms only at reload.
        closeMasterAccept().catch(() => {});
      }
    });
    worker.child.once('exit', (code, signal) => {
      // Only the worker that is STILL active when it exits ends the turn. A
      // reaped old worker (already swapped out) exiting must be ignored here.
      if (activeWorker === worker && !worker.releasedForTakeover) endTurn?.({ code, signal });
    });
    // A spawn-time failure (EMFILE/EAGAIN under load) surfaces as 'error', not
    // 'exit' — treat it as a crashed turn so backoff handles it (M5).
    worker.child.once('error', err => {
      if (activeWorker === worker && !worker.releasedForTakeover) endTurn?.({ code: 1, signal: null, spawnError: err.message });
    });
  };

  // Reload orchestration: spawn a fresh headless worker, run the baton, swap.
  const orchestrateReload = async ({ reloadId } = {}) => {
    if (reloadInFlight) return;
    reloadInFlight = true;
    const oldWorker = activeWorker;
    const turnEnd = endTurn;
    let newWorker = null;
    // The abrupt-restart fallback ends THIS reload's turn. If the old worker already
    // exited mid-reload, that turn is over and the respawn loop has a fresh primary
    // serving: killing the reload worker is all that is left. Ending the turn again
    // ended the NEW worker's turn and spawned a second primary (red-team 2026-11-13).
    const fallBack = () => {
      try { newWorker?.child.kill('SIGKILL'); } catch { /* ignore */ }
      if (activeWorker !== oldWorker || endTurn !== turnEnd) {
        console.log('[Maxpool] reload: the old worker exited mid-reload; its replacement keeps serving');
        return;
      }
      try { oldWorker.child.kill('SIGKILL'); } catch { /* ignore */ }
      restoreTerminalFromSupervisor({ exiting: false }); // SIGKILLed workers can't restore the TUI
      activeWorker = null;
      endTurn?.({ code: null, signal: 'SIGKILL', fallback: true });
    };
    try {
      newWorker = spawnWorker({ reload: true });
      // A stop can arrive before the baton starts waiting for PRIMARY.
      newWorker.child.on('message', msg => {
        if (msg?.type === MSG_READY) newWorker.reportsShutdown = msg.reportsShutdown === true;
        if (msg?.type === MSG_STOPPING) newWorker.stopping = true;
      });
      // Hold the new worker's spawn-error so a fork failure mid-baton becomes a
      // clean ROLLED_BACK/FALLBACK instead of crashing the supervisor (M5).
      newWorker.child.once('error', () => { /* surfaced via waitFor reject */ });
      const outcome = await runReloadBaton({
        oldWorker,
        newWorker,
        // Only consulted after RELEASED. Old workers lack the shutdown message:
        // q or a hangup exits 0, and a group stop before listen can instead
        // make their server.close() fail and exit 1.
        shutdownRequested: () => newWorker.stopping || newWorker.terminalClosed ||
          (!newWorker.reportsShutdown && (newWorker.child.exitCode === 0 ||
            (newWorker.sawStopSignal && newWorker.child.exitCode === 1))),
        handle: masterHandle(),
        // After the OLD worker has released its fd, re-arm the supervisor's own
        // listener to cover the cutover gap, then hand THAT live handle to the
        // new worker. The new worker's MSG_PRIMARY then closes it again.
        // The old worker has released, so gap-accepted connections now belong to the
        // incoming worker (before this point the still-serving old one is the target).
        prepareHandle: async () => {
          // RELEASED is acknowledged before this callback. The old worker can
          // finish its drain before PRIMARY arrives. The baton now owns recovery
          // if takeover fails; that outgoing exit cannot end supervision.
          oldWorker.releasedForTakeover = true;
          acceptTarget = newWorker;
          await relistenMaster();
          return masterHandle();
        },
        // Generous, env-tunable readiness/takeover budgets — the 10s default rolled back
        // on this user's loaded Mac (the update never landed). See RELOAD_READY_MS.
        readyTimeoutMs: RELOAD_READY_MS,
        takeoverTimeoutMs: RELOAD_READY_MS,
        log: msg => console.log(`[Maxpool] ${msg}`),
        reloadId,
      });

      if (outcome === RELOAD_STOPPED) {
        if (activeWorker === oldWorker && endTurn === turnEnd) {
          reapOldWorker(oldWorker);
          turnEnd?.({ code: 0, signal: null });
        }
        return;
      }
      if (outcome === RELOAD_SWAPPED) {
        // Re-point monitoring to the new worker (it's now primary), THEN reap the
        // old one. Order matters: monitorAsActive sets activeWorker=new so the
        // old worker's pending exit handler no-ops. monitorAsActive also handles
        // the new worker's already-sent MSG_PRIMARY is moot here — the new worker
        // sent PRIMARY during the baton; re-assert the master-accept close.
        monitorAsActive(newWorker);
        closeMasterAccept().catch(() => {});
        // Tell the new primary to re-assert raw mode ONCE the old worker has actually
        // exited — its exit resets the shared terminal out from under the new worker
        // (see MSG_TTY_REASSERT). Driven off the real exit event, never a timer: with
        // in-flight streams the old worker can linger, so a timed guess would leave the
        // terminal working for a while and then die mid-session.
        reapOldWorker(oldWorker, () => {
          try { newWorker.send({ type: MSG_TTY_REASSERT }); } catch { /* worker gone */ }
        });
        return;
      }

      if (outcome === RELOAD_ROLLED_BACK) {
        // Old worker never released — it's still fully primary. Kill the new
        // headless worker; nothing else changed. ZERO disruption.
        try { newWorker.child.kill('SIGKILL'); } catch { /* ignore */ }
        return;
      }

      // FALLBACK: the old worker may have released; neither is reliably primary.
      // Kill both and let the respawn loop bring a fresh primary up on the
      // supervisor-owned socket. Queued conns sit in the OS backlog meanwhile.
      fallBack();
    } catch (err) {
      console.error(`[Maxpool] Reload error: ${err.message}; falling back to abrupt restart`);
      fallBack();
    } finally {
      acceptTarget = null;
      reloadInFlight = false;
    }
  };

  // One supervision turn: monitor `worker` until it exits (or a fallback forces a
  // respawn). Swaps re-point monitoring without resolving. Resolves exit info.
  const superviseTurn = worker => new Promise(resolve => {
    endTurn = info => { endTurn = null; resolve(info); };
    monitorAsActive(worker);
  });

  try {
    while (true) {
      // Ensure the master socket is LISTENING before handing it to a cold worker.
      // After the previous primary worker sent MSG_PRIMARY the supervisor ran
      // closeMasterAccept() (masterServer.close()), and the exiting worker released
      // the last fd — so on every respawn masterServer is closed. Without this,
      // spawnWorker sends a dead handle, the worker ignores it (falsy-handle guard),
      // and never becomes primary → the interactive `r` restart hangs blank. Idempotent
      // (no-op when already listening, e.g. the very first iteration after line 172).
      try {
        await relistenMaster();
      } catch (err) {
        handleServerListenError(err, host, port);
        return;
      }
      // Every cold worker after the first replaces one that may have left the terminal behind.
      const worker = spawnWorker({ reload: false, respawn: coldSpawns++ > 0 });
      const startedAt = Date.now();
      const result = await superviseTurn(worker);

      if (result.fallback) {
        // Fallback swap killed both workers; bring a fresh primary straight back.
        crashCount = 0;
        continue;
      }
      if (result.code === SERVER_RESTART_EXIT_CODE) {
        // Abrupt self-restart (worker-initiated exit-75 fallback path).
        crashCount = 0;
        continue;
      }

      // Non-restart exit. If it died fast, it's likely crash-looping on boot.
      const ranFor = Date.now() - startedAt;
      if (ranFor < CRASH_WINDOW_MS && (result.code ?? 1) !== 0) {
        crashCount++;
        const backoff = Math.min(MAX_BACKOFF_MS, 250 * 2 ** (crashCount - 1));
        console.error(`[Maxpool] Worker exited (code ${result.code}, signal ${result.signal}) after ${ranFor}ms — crash #${crashCount}. Backing off ${backoff}ms before respawn.`);
        await delay(backoff);
        continue;
      }

      // Clean shutdown (q / signal). Propagate the exit code and stop.
      if (result.signal) process.exitCode = 1;
      else process.exitCode = result.code ?? 1;
      return;
    }
  } finally {
    try { masterServer.close(); } catch { /* ignore */ }
  }
}

// Drain + reap a released worker. The worker exits itself once its bounded
// in-flight finishes; the supervisor SIGKILLs it if it outlives the drain cap.
function reapOldWorker(worker, onExited = () => {}) {
  if (!worker) return;
  // +30s grace over the worker's own RELOAD_DRAIN_MS hardCap so its clean exit(0)
  // (fired while its streaming socket keeps the loop alive) always wins the race —
  // SIGKILL only ever reaps a genuinely wedged worker, never cuts a live stream.
  const cap = RELOAD_DRAIN_MS + 30_000;
  let reaped = false;
  let killed = false;
  const swappedAt = Date.now();
  // `onExited` fires on BOTH paths (clean exit and SIGKILL): the terminal is clobbered
  // by the exit itself, however that exit came about.
  const finish = () => {
    if (reaped) return;
    reaped = true;
    clearTimeout(timer);
    // B11: the update-window record — when the old worker actually exited (its exit resets the shared terminal).
    // Event log ONLY (F6): the supervisor shares the terminal with the new worker's dashboard and is not
    // stdout-muted, so a console line here would paint over the dashboard in the very window it measures.
    try { appendEventLog(`[Maxpool] ${describeOldWorkerExit({ swappedAt, exitedAt: Date.now(), killed })}`); } catch { /* never break reaping */ }
    try { onExited(); } catch { /* never let the callback break reaping */ }
  };
  const timer = setTimeout(() => {
    if (reaped) return;
    console.error(`[Maxpool] Old worker outlived ${Math.ceil(cap / 1000)}s reload-drain cap; SIGKILL.`);
    try { worker.child.kill('SIGKILL'); } catch { /* ignore */ }
    killed = true;
    finish();
  }, cap);
  timer.unref?.();
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) finish();
  else worker.child.once('exit', finish);
}

// Test seam (gated: inert unless a MAXPOOL_TEST_* variable is set). '1' fires every
// time; any other value is a file path and fires ONCE across processes: the first
// process that deletes the file acts (a reload worker is a fresh process each time).
function testHookFires(name) {
  const v = process.env[name];
  if (!v) return false;
  if (v === '1') return true;
  try { unlinkSync(v); return true; } catch { return false; }
}

function delay(ms) {
  return new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); });
}

async function serverWorkerCommand() {
  const isReloadWorker = process.env[SERVER_RELOAD_WORKER_ENV] === '1';
  const isRespawnedWorker = process.env[SERVER_RESPAWNED_WORKER_ENV] === '1';
  const useTUI = process.stdout.isTTY && process.stdin.isTTY;
  // The TUI makes stdout non-blocking; stderr too, or a console.error on a quit path
  // (drain timeout, force exit) blocks in write(2) while the terminal is not reading
  // (red-team round 2). The console mirror then drops a line's terminal copy while the
  // terminal is behind; the event log keeps it.
  if (useTUI) setConsoleNonBlocking({ streams: [process.stderr] });
  // A reload worker with a TUI must not write plain logs to the shared terminal while
  // booting toward takeover: the old worker's dashboard still owns it, and Node's
  // default tty write BLOCKS — with the terminal not reading, a boot line ("Duplicate
  // guard", "Team pools", "Config providers") stalled the worker before its IPC handler
  // existed, so it never answered the readiness probe (2026-11-13). So the muzzle goes
  // on BEFORE the first line this process can print (event-log appends still run once
  // the path is set; the mirror is installed even with the event log off, since it is
  // what does the muzzling). Lifted in becomePrimary at takeover.
  if (isReloadWorker && useTUI) {
    installConsoleMirror();
    setConsoleStdoutSuppressed(true);
  }
  const config = await loadOrCreateConfig();
  // The lone unsupervised worker owns rotation; under a supervisor, the supervisor does.
  initEventLog(config, { manageRotation: typeof process.send !== 'function' });

  // --log-to <dir>
  const logTo = argValue('--log-to');
  if (logTo) config.logDir = logTo;

  // Providers and team mirrors load after the AccountManager exists. A Mac
  // with an authenticated loopback listener may have no local grants at all.
  const hasProviders = Array.isArray(config.providers) && config.providers.length > 0;
  const secureLinks = ['127.0.0.1', 'localhost', '::1'].includes(config.proxy?.host || '127.0.0.1')
    && config.proxy?.apiKey && Array.isArray(config.pools) ? config.pools.filter(p => {
      if (!p?.name || !p.url || !(p.key || p.keySecret)) return false;
      try { codexPoolEndpoint(p.url, '/maxpool/status'); return true; }
      catch { return false; }
    }) : [];
  const hasOtherSources = hasProviders || secureLinks.length > 0;
  if (config.accounts.length === 0 && !hasOtherSources) {
    console.error('No accounts configured.\n');
    console.error('Add an account first:');
    console.error('  maxpool login            OAuth login via browser');
    console.error('  maxpool login --api      Add an API key');
    console.error('  (or add a GLM/Kimi provider from the TUI: press p → a)');
    process.exit(1);
  }

  const accounts = await resolveAccounts(config);
  // Config providers are loaded further below (they need an AccountManager first), so
  // a provider-only fleet legitimately has zero accounts HERE. Only bail when there is
  // nothing to load at all.
  if (accounts.length === 0 && !hasOtherSources) {
    console.error('No valid accounts after initialization');
    process.exit(1);
  }

  const threshold = config.switchThreshold || 0.90;
  const accountManager = new AccountManager(accounts, threshold, config.scheduler || {});
  accountManager.routingService.setServing(false);
  // The EXECUTING build: a disk read taken NOW, before any self-install can rewrite
  // package.json. Fire-and-forget — the status endpoint reports null until it lands
  // (milliseconds), never a wrong number.
  captureBootVersion().then(v => { accountManager.runningVersion = v; }).catch(() => {});
  // (macOS) Keep the system awake ONLY while there is work in flight or queued, so a
  // long overnight streaming request survives Maintenance Sleep; the Mac sleeps
  // normally when idle. Disable via `preventSleep: false` in config.
  const sleepGuard = new SleepGuard({
    enabled: config.preventSleep !== false && process.platform === 'darwin' && process.env.MAXPOOL_DISABLE_SLEEP_GUARD !== '1',
    getWorkPending: () => accountManager.getGlobalInFlight() > 0 || accountManager.queueState.waiting.length > 0,
    log: msg => console.log(`[Maxpool] ${msg}`),
  });
  accountManager.setRoutingMode(
    config.routing?.mode,
    config.routing?.preferredAccount,
    config.routing?.pinExpiresAt,
  );
  // PER-PERSON SWITCH (owner 2026-12-10, SC 9): the switch as memory last took it from the
  // disk — at boot, at each disk sync, and when a TUI toggle's own save commits. It is what
  // tells a toggle on its way to disk (memory ahead of it) from memory that is merely
  // behind a hand edit (the disk ahead): the first is saved, the second is never written
  // back over the edit.
  const switchState = { applied: perPersonSwitchOf(config.routing?.perPerson) };

  // Supervised = spawned by the TTY supervisor over IPC (handle-based listen +
  // baton). A reload worker boots HEADLESS without the writer lease and waits
  // for the baton; a cold-start worker takes the lease on MSG_LISTEN.
  const supervised = typeof process.send === 'function';

  // M6: a reload worker boots WITHOUT the writer lease so the AM-level brick
  // guard (ensureTokenFresh no-op) is CLOSED for the entire headless window —
  // before any code path could trigger a refresh. acquireLease() flips it true
  // at takeover. (writerLease defaults true for the standalone/direct path.)
  if (isReloadWorker) accountManager.setWriterLease(false);

  // Restore quota observed in a previous run so a restart doesn't lose routing
  // accuracy and re-probe from scratch. Stale windows clear on first use.
  // A reload worker restores quota IN-MEMORY only (state file handed via the
  // lease holder); a cold/direct worker reads the on-disk state file.
  const savedState = await loadState();
  accountManager.routingService.restoreState(savedState?.routingService);
  accountManager.routingCapacity.restore(savedState?.routingCapacity);
  if (savedState?.quota) accountManager.restoreQuotaState(savedState.quota);
  accountManager.restoreSessionProviders(savedState?.sessionProviders);
  accountManager.restoreNativeCodexConversationOwners(savedState?.nativeCodexConversationOwners);
  // Measured maxpool downtime = state-file last write → boot. A seamless reload
  // worker's state was handed over live (no gap) → null skips the partial check.
  // Measured now; the ledger itself is restored after every provider has loaded.
  const capacityBootAt = Date.now();
  let capacityDowntimeMs = null;
  if (savedState?.capacity) {
    try {
      if (!isReloadWorker) {
        const st = await stat(getStatePath());
        capacityDowntimeMs = capacityBootAt - st.mtimeMs;
      }
    } catch { capacityDowntimeMs = null; }
  }
  // Runtime fallback providers (glm-fallback/kimi-fallback) are created lazily from
  // `cc all` request headers, not config — so without restoring them here a restart
  // shows only the config OAuth accounts until the next `cc all` request re-sends the
  // tokens. NOTE: a SEAMLESS reload worker reads state at spawn (before the outgoing
  // worker's final flush), so a provider created <60s before that reload (not yet
  // interval-flushed) is missed until the next `cc all` request — the same
  // self-healing window as an abrupt SIGKILL. A cold restart reads the clean-shutdown
  // final flush and restores fully (the reported zero-request case).
  if (savedState?.runtimeProviders) accountManager.restoreRuntimeProviders(savedState.runtimeProviders);
  if (savedState?.callerStats) accountManager.restoreCallerStats?.(savedState.callerStats);
  // Per-person assignments + last use (unreadable or missing = relearn from traffic).
  if (savedState?.perPerson) accountManager.restorePerPersonState?.(savedState.perPerson);
  // Adaptive limits keep their absolute deadlines across restarts.
  if (savedState?.limits) accountManager.restoreLimitState?.(savedState.limits);

  // ── config-sourced providers (GCP Secret Manager) ──────────────────────────
  // Provider keys (GLM, Kimi) defined in the config's `providers` section, each
  // referencing a GCP Secret Manager secret by NAME — the key is resolved at
  // startup and held in memory only, never written to config or state.json.
  // Team members add a provider by storing the key in GCP, then pointing maxpool
  // at the secret name via the TUI. Deleting the GCP secret disables the provider
  // on the next restart — no key to hunt down in config files.
  if (Array.isArray(config.providers) && config.providers.length > 0) {
    try {
      const { resolveSecrets, providerTokenFromEntry } = await import('./secret-resolver.js');
      // Split: GCP-sourced (secretName) vs direct (apiKey). Both produce a token
      // the same way — the resolution path is the only difference.
      const secretNames = config.providers.filter(p => p.secretName).map(p => p.secretName);
      const resolved = await resolveSecrets(secretNames);
      const entries = config.providers.map(p => ({
        ...p,
        token: providerTokenFromEntry(p, resolved),
      }));
      accountManager.loadConfigProviders(entries);
      const ok = entries.filter(e => e.token).length;
      const fail = entries.length - ok;
      console.log(`[Maxpool] Config providers: ${ok} active${fail ? `, ${fail} unresolved` : ''}`);
      for (const p of config.providers) {
        const a = accountManager.accounts.find(a => a.name === p.name);
        if (a && p.secretName) a.secretName = p.secretName;
      }
    } catch (err) {
      console.error(`[Maxpool] Config provider resolution failed: ${err.message}`);
    }
  }

  // History saved before identity stamps is bound once to the account holding each
  // name, so every source of accounts (config OAuth, runtime and config providers)
  // must be loaded first. Nothing above reads or writes the ledger.
  if (savedState?.capacity) {
    // Configured or saved providers that did not load this boot keep their history
    // waiting for a provider of the same kind instead of losing it to "unattributed".
    accountManager.restoreCapacityState(savedState.capacity, capacityBootAt, capacityDowntimeMs,
      { pending: expectedCapacityProviders(config.providers, savedState.runtimeProviders) });
  }
  accountManager.restoreEfficiencyHours(savedState?.efficiencyHours);
  accountManager.restoreAccountCacheHours(savedState?.efficiencyHours);

  // ── team-pool links (owner D8): each remote pool becomes ONE routable account ──
  // config.pools: [{ name, url, keySecret? | key? }]. The person's pool key is
  // resolved from GCP Secret Manager when keySecret is set (never written to disk),
  // or taken literally from `key`. The link polls the remote status; duplicates of
  // local accounts are auto-benched (single writer per login/key).
  if (Array.isArray(config.pools) && config.pools.length > 0) {
    try {
      const { PoolLink } = await import('./pool-link.js');
      // Link-only startup must only resolve keys and poll the validated links.
      const defs = accounts.length === 0 && !hasProviders
        ? secureLinks : config.pools.filter(p => p && p.name && p.url);
      const secretNames = defs.map(p => p.keySecret).filter(Boolean);
      let resolved = {};
      if (secretNames.length) {
        const { resolveSecrets } = await import('./secret-resolver.js');
        resolved = await resolveSecrets(secretNames);
      }
      const links = defs.map(p => new PoolLink({
        ...p,
        key: p.keySecret ? (resolved[p.keySecret] || null) : (p.key || null),
      }));
      // Owner 2026-10-29: no single "team" account — each cloud account is mirrored
      // as its own row (syncRemoteMirrors on every link poll) and balanced with the
      // local accounts by the unchanged routing logic.
      accountManager.setPoolLinks(links);
      // Boot-time single-writer guard: seed from the last persisted run in the SAME
      // tick as setPoolLinks, before the first poll or probe can run. Links must exist
      // first (a seed above this point looped over an empty list and did nothing).
      accountManager.seedPoolLinks(savedState?.poolIdentities, savedState?.poolIdentitiesAt);
      const armed = links.filter(l => l.key).length;
      console.log(`[Maxpool] Team pools: ${armed} linked${links.length - armed ? `, ${links.length - armed} unresolved key` : ''}`);
    } catch (err) {
      console.error(`[Maxpool] Team pool link setup failed: ${err.message}`);
    }
  }

  // Track the state-file generation we last observed so a stale flush is refused.
  let stateGeneration = Number(savedState?._generation) || 0;

  // ── single-writer baton: refresh / probe / persistence gated by the lease ──
  // A worker without the lease writes NOTHING (no token rotation, no config
  // write, no state write, no probe). Only the lease holder may write.
  let hasLease = false;
  // `force` performs the FINAL flush during a baton release, AFTER releaseLease()
  // has already flipped hasLease=false (and cleared the periodic interval, so no
  // write races this one). Without force, this no-ops post-release and the reload's
  // learned-quota flush is silently dropped — the new worker would boot from up-to-
  // 60s-stale quota and the state generation would never advance across a reload.
  let drainBaseline = null;
  let quotaPersistChain = Promise.resolve();
  const persistQuotaState = (force = false, snapshotForDrain = false) => {
    if (!hasLease && !force) return Promise.resolve();
    const persist = async () => {
      const ledger = accountManager.capacity;
      const drains = await readCapacityDrains(ledger, getStatePath(), accountManager);
      const capacity = ledger.serialize();
      // Use the exact snapshot passed to the disk writer. Requests can finish
      // while the asynchronous write is in flight.
      const routingService = accountManager.routingService.exportState();
      const routingCapacity = accountManager.routingCapacity.serialize();
      if (snapshotForDrain) drainBaseline = { capacity, routingService, routingCapacity };
      const expectedGeneration = force ? null : stateGeneration;
      const written = await saveState(
        {
          quota: accountManager.exportQuotaState(),
          sessionProviders: accountManager.exportSessionProviders(),
          nativeCodexConversationOwners: accountManager.exportNativeCodexConversationOwners(),
          // Runtime providers so glm-fallback/kimi-fallback survive a restart (they're
          // header-derived, not in config). Empty [] when none — harmless.
          runtimeProviders: accountManager.exportRuntimeProviders(),
          // CAPACITY LEDGER (2026-08-22) rides the SAME payload on purpose: it inherits
          // the writer lease, the generation guard and the serialized write chain. A
          // separate file would need its own copy of all three (pre-mortem B2), and the
          // OPEN cycle must persist or a mid-cycle restart records a near-empty cycle as
          // a real capacity observation and poisons the averages forever (B1).
          capacity,
          routingService,
          routingCapacity,
          // SC22 per-person analytics — same generation-guarded payload, survives
          // restarts and seamless reloads.
          callerStats: accountManager.exportCallerStats?.() || {},
          // 24h efficiency rollup (hourly buckets) — the Cache line's long window.
          efficiencyHours: accountManager.exportEfficiencyHours?.() || null,
          // PER-PERSON ROUTING: account assignments, last use and per-person use, so a
          // restart keeps who holds which account (SC 6). Same guarded payload.
          perPerson: accountManager.exportPerPersonState?.() || null,
          // Adaptive per-account limits, recovery progress and trial backoff.
          limits: accountManager.exportLimitState?.() || null,
          // Last-good remote identity maps — the boot-time single-writer guard reads
          // these (see restore above). Rides the same generation-guarded payload.
          poolIdentities: accountManager.exportPoolIdentities?.() || null,
          poolIdentitiesAt: accountManager.poolIdentitiesAt?.() ?? null,
        },
        { expectedGeneration },
      );
      if (written != null) {
        stateGeneration = written;
        await acknowledgeCapacityDrains(ledger, drains);
      }
    };
    quotaPersistChain = quotaPersistChain.then(persist).catch(err => {
      console.error('[Maxpool] Could not persist quota/accounting state:', err.message);
    });
    return quotaPersistChain;
  };
  const publishCapacityDrain = async () => {
    if (drainBaseline) {
      const delta = CapacityLedger.drainDelta(drainBaseline.capacity, accountManager.capacity.serialize());
      const after = accountManager.routingService.exportState();
      delta.routingService = RoutingServiceAnalytics.drainDelta(drainBaseline.routingService, after);
      delta.routingCapacity = RoutingCapacityAnalytics.drainDelta(drainBaseline.routingCapacity, accountManager.routingCapacity.serialize());
      await writeCapacityDrain(delta);
    }
  };

  // Persist quota every minute; unref so it never keeps the process alive.
  let quotaSaveInterval = null;

  // Background quota probe (config.quotaProbeSeconds, default 60s). Keeps every
  // account's real 5h/7d utilization fresh so the scorer is never blind to an idle
  // or out-of-band-used account. MAXPOOL_DISABLE_QUOTA_PROBE=1 forces it off — used
  // by spawned integration tests so a startup probe can't race their refresh/rotation
  // assertions (mirrors MAXPOOL_DISABLE_SLEEP_GUARD).
  const probeSeconds = process.env.MAXPOOL_DISABLE_QUOTA_PROBE === '1' ? 0 : (config.quotaProbeSeconds || 0);
  // Late-bound: routes probe lines through the TUI once it owns the console (a TUI
  // render must be the only writer to the terminal, 2026-11-12).
  const uiLog = (...a) => console.log(...a);
  const codexReset = new ResetCreditRedeemer(accountManager, {
    config,
    applyUsage: (account, usage, timing) => {
      if (hasLease && accountManager.accounts[account.index] === account) {
        accountManager.applyCodexUsageData(account.index, usage, timing);
      }
    },
    transactState: async update => {
      if (!hasLease) throw new Error('Codex resets run on the primary worker');
      let value;
      await atomicConfigUpdate(disk => {
        if (!hasLease) throw new Error('Codex resets run on the primary worker');
        const result = update(disk.codexResetState);
        disk.codexResetState = result.state;
        value = result.value;
      });
      return value;
    },
  });
  accountManager.codexResetOpportunity = (account, now) => codexReset.expiringOpportunity(account, now);
  accountManager.codexResetExpiry = (account, now) => codexReset.expirySummary(account, now);
  accountManager.codexResetLiftRows = (account, now) => codexReset.liftRows(account, now);
  accountManager.codexResetSpendableExpiry = (account, now) => codexReset.spendableExpiry(account, now);
  const prober = new Prober(accountManager, {
    intervalMs: probeSeconds * 1000, log: uiLog,
    onCodexQuota: account => hasLease ? codexReset.maybeRedeemForPool([account]) : null,
  });
  // A provider's weekly refusal spends a reset promptly (accountManager.onWeeklyRefusal):
  // Codex through the same reactive redemption a request uses, GLM through the prober's
  // card rule. Primary worker only, like every other automatic reset.
  accountManager.codexReactiveReset = accounts => hasLease
    ? codexReset.maybeRedeemForPool(accounts, { reactive: true }).then(result => result?.redeemed === true) : false;
  accountManager.providerReactiveReset = (account, now, window) => hasLease
    ? (window === '5h' ? prober.checkFiveHourNow(account, now) : prober.redeemWeeklyCardNow(account, now)) : false;
  const owningCodex = name => accountManager.accounts.find(a => a.name === name && a.codexAuth === 'native' && !a.remote && !a.poolBenchedBy);
  // Tell the AM the probe cadence so the TUI can flag a scoped/provider tag whose
  // background probe has gone stale (> 3× interval since last success).
  accountManager.quotaProbeIntervalMs = probeSeconds * 1000;

  // SECRET RE-RESOLVE LOOP (2026-10-05). Provider keys resolve ONCE at startup; a
  // transient gcloud/ADC failure at that moment benched all four z.ai providers as
  // "secret-unresolved" permanently (measured 2026-10-05 20:18 startup: cache had
  // been rewritten without the RESTRICTED_* entries, the gcloud path failed, and
  // nothing retried — every GLM request 429'd "no_eligible_route" until restart).
  // Re-attempt unresolved providers every 5 min until they resolve; a resolved
  // provider is never touched again.
  {
    const { pendingProviders, reresolveProviders } = await import('./secret-resolver.js');
    if (pendingProviders(accountManager.accounts).length) {
      const secretTimer = setInterval(async () => {
        if (!pendingProviders(accountManager.accounts).length) { clearInterval(secretTimer); return; }
        try {
          const fixed = await reresolveProviders(accountManager.accounts);
          if (fixed) console.log(`[Maxpool] Secret re-resolve: ${fixed} provider(s) recovered`);
        } catch { /* next tick */ }
      }, 5 * 60_000);
      secretTimer.unref?.();
    }
    // Key rotation: a new secret version reaches the live pool within 30 min.
    const { refreshRotatedProviders } = await import('./secret-resolver.js');
    const rotateTimer = setInterval(async () => {
      try {
        const n = await refreshRotatedProviders(accountManager.accounts);
        if (n) console.log(`[Maxpool] Key rotation: ${n} provider key(s) updated from Secret Manager`);
      } catch { /* next tick */ }
    }, 30 * 60_000);
    rotateTimer.unref?.();
  }

  // Seed the running version immediately so the TUI header always shows it, even
  // before (or without) the npm update check. The cold worker's update check below
  // fills in latest/hasUpdate.
  getCurrentVersion()
    .then(v => {
      accountManager.versionInfo ||= { current: v, latest: null, hasUpdate: false, checkedAt: null };
    })
    .catch(() => {});

  // Persist refreshed tokens back to config. Defense-in-depth: the updater reads
  // the on-disk refresh token and SKIPS the rotation if a fresher writer already
  // advanced it (generation guard), so a stale write can't double-spend a token.
  //
  // We do NOT gate this on `hasLease`: a refresh that already STARTED (it passed
  // the lease gate in ensureTokenFresh) MUST persist its rotated single-use token
  // even if the lease was dropped while its POST was in flight — otherwise the
  // baton hands off and the new worker boots from the now-invalidated on-disk
  // token (B1/M3). New refreshes can't start without the lease (ensureTokenFresh
  // no-ops), so every callback here is from a legitimate lease-era refresh.
  //
  // BULLETPROOF CONTRACT: ensureTokenFresh now AWAITs this (persist-before-serve),
  // so it must NEVER throw or reject. A throw here — including from the synchronous
  // prologue (account lookup / addAccount) — would land in ensureTokenFresh's
  // refresh-FAILURE catch and latch `refreshDead` on an account whose refresh POST
  // actually SUCCEEDED (bricking a working account — strictly worse than the window
  // this fix closes). So the ENTIRE body is wrapped, prologue included, and every
  // exit resolves. Returns the awaitable persist promise.
  const persistTokenRefresh = async (_idx, newTokens, rotation) => {
    const { account, target } = rotation;
    try {
      const native = target.codexAuth === 'native';
      const owner = native ? nativeCodexOwnerIdentity(target) : null;
      const stillCurrent = () => accountManager.accounts[account.index] === account
        && account.refreshToken === newTokens.refreshToken && account.credential === newTokens.accessToken
        && (!native || (owner && nativeCodexOwnerIdentity(account) === owner));
      if (!stillCurrent()) return;
      let skipped = false; // guard-skip or account-not-on-disk → nothing was persisted
      await atomicConfigUpdate(diskConfig => {
        if (!stillCurrent()) { skipped = true; return; }
        const record = native ? target : account;
        const cfgIdx = findAccountConfigIndex(diskConfig.accounts, record);
        if (cfgIdx < 0) { skipped = true; return; }
        const onDisk = diskConfig.accounts[cfgIdx];
        if (!canPersistOAuthRefresh(onDisk, newTokens, rotation)) {
          skipped = true;
          return;
        }
        // Pick up any new accounts from disk so index matching stays correct
        // (only add, don't refresh credentials — we're about to write the authoritative tokens)
        for (const diskAcct of diskConfig.accounts) {
          const known = findAccountConfigIndex(config.accounts, diskAcct) >= 0
            || accountManager.accounts.some(a => a.name === diskAcct.name);
          if (!known) {
            config.accounts.push(diskAcct);
            accountManager.addAccount(diskAcct);
          }
        }
        const memIdx = findAccountConfigIndex(config.accounts, record);
        if (memIdx >= 0) Object.assign(config.accounts[memIdx], newTokens);
        Object.assign(onDisk, newTokens);
      });
      // Monitoring: the rotated token is now DURABLE on disk. Correlate this fp
      // with a later "REJECTED sent fp=" line to tell a lost-rotation double-spend
      // (no matching Persisted line) from an upstream revocation (fp matches).
      if (!skipped) {
        console.log(`[Maxpool] Persisted rotated token for "${account.name}" (fp=${tokenFingerprint(newTokens.refreshToken)})`);
      }
    } catch (err) {
      if (err?.code === 'STALE_GENERATION') return; // another writer advanced; benign
      console.error(`[Maxpool] Failed to save refreshed token for "${account.name}" (fp=${tokenFingerprint(newTokens?.refreshToken)}): ${err?.message || err}`);
    }
  };
  accountManager.onTokenRefresh(persistTokenRefresh);

  const port = config.proxy.port;
  const host = config.proxy.host || '127.0.0.1';
  // A reload worker constructs a TUI when on a TTY but only START()s it on baton
  // takeover (becomePrimary) — single-owner terminal, enforced by the baton order
  // (old worker's tui.stop() precedes MSG_RELEASED precedes the new worker's
  // MSG_TAKEOVER→tui.start()). It boots headless-silent until then (stdout muzzled
  // at the top of this function), so its boot logs can't paint over the old worker's
  // live TUI or block on a terminal that is not reading.

  let tui = null;
  let server = null;
  let syncTimer = null;
  let updateTimer = null;
  let draining = false;
  let restartController = null;
  // Set once this worker hands the terminal to a new worker during a seamless TUI
  // reload; makes this (now non-owner) worker's exit-path restoreTerminal a NO-OP
  // so it can't flip the shared TTY's raw-mode/alt-screen back and clobber the new
  // worker's live TUI. Only the current terminal owner (or the supervisor) restores.
  // A reload worker starts without the terminal (the old worker's dashboard owns it until
  // takeTerminal): dying before that — a build that fails at the readiness probe — must
  // not write an exit sequence over the live dashboard, or block on it.
  let terminalHandedOff = isReloadWorker;
  // Raw-mode switches that must not stall a serving worker (takeover, TTY re-assert).
  const terminalMode = createTerminalModeSwitcher();
  // An update's cold restart that waits for the terminal to catch up (cancel function).
  let cancelDeferredColdRestart = null;
  // Self-heal timer for a seamless reload that rolls back (new worker fails to boot,
  // we're never released). Cleared on MSG_RELEASE; fires cancelRestart otherwise.
  let reloadWatchdog = null;
  // One cold-restart fallback per reload request — see the rollback watchdog below.
  let coldFallbackUsed = false;
  // Set by the update paths just before they request a restart; the reload's settle
  // clears it, so it describes THAT reload and never a later one.
  let reloadIsForUpdate = false;
  // The reload this worker requested last: its id, echoed by the supervisor in
  // MSG_ROLLED_BACK.
  let reloadSeq = 0;
  let openReload = null;
  let preparingNativeReload = false;

  // Best-effort terminal restore on ANY abnormal exit path (uncaughtException,
  // a bare process.exit, a crash) so the user's shell is never left in raw mode
  // or the alt-screen. Idempotent and safe even when no TUI was running.
  // `exiting`: only the process-exit path may turn blocking writes back on (r2 B1,
  // 2026-11-12) — a TUI-owned stdout is NON-BLOCKING and its queued bytes are dropped
  // at exit, so there the exit sequence goes out synchronously or the shell stays in
  // the dashboard. A process that keeps running (a crash that does not exit) must
  // stay non-blocking, or a terminal that stops reading freezes it again (red-team S-1).
  const restoreTerminal = ({ exiting }) => {
    // Handed the TTY to a new worker (seamless TUI reload) → the new worker owns
    // it now; restoring here would clobber its live TUI. No-op.
    if (terminalHandedOff) return;
    try {
      if (tui?.running) { tui.stop({ exiting }); return; }
      if (process.stdout.isTTY) {
        if (exiting) writeTerminalSync('\x1b[?25h\x1b[?1049l');
        else process.stdout.write('\x1b[?25h\x1b[?1049l');
      }
      if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* ignore */ } }
    } catch { /* never throw from a restore */ }
  };
  process.on('exit', () => restoreTerminal({ exiting: true }));
  // Test seam: SIGUSR2 throws from a timer, so a pty test can crash a worker for real.
  if (process.env.MAXPOOL_TEST_CRASH_SIGNAL === '1') {
    process.on('SIGUSR2', () => setImmediate(() => { throw new Error('maxpool test crash (MAXPOOL_TEST_CRASH_SIGNAL)'); }));
  }
  process.on('uncaughtException', err => {
    console.error(`[Maxpool] Worker uncaughtException: ${err?.stack || err}`);
    // A reload worker must NEVER exit(1) (escapes the supervisor exit-75 loop).
    // Stay alive so the supervisor's baton timeouts roll us back cleanly. Also
    // skip the exit-75 restart while DRAINING: a shutdown-time write to a dead
    // terminal can throw here, and restarting then would respawn the very orphan
    // a terminal-close shutdown is trying to avoid — let the drain finish instead.
    // Exiting → the 'exit' listener restores the terminal (synchronously, once) —
    // unsupervised only. Supervised, the respawned worker takes the terminal over (as
    // after restartWorkerNow): a crashed primary that waited for the terminal on its way
    // out held the only accepting socket, and the port was dead until the terminal read
    // (red-team round 5). Same guard at every supervised exit-75 below.
    if (!isReloadWorker && !draining) {
      terminalMode.close();
      if (supervised) terminalHandedOff = true;
      process.exit(SERVER_RESTART_EXIT_CODE);
    }
    restoreTerminal({ exiting: false });
  });
  // Swallow EPIPE/EIO from writes to a hung-up terminal so they can't crash us.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  process.on('unhandledRejection', reason => {
    console.error(`[Maxpool] Worker unhandledRejection: ${reason}`);
  });
  // Quit drains in-flight requests, then force-exits. Kept short so a single
  // 'q' / Ctrl-C / SIGTERM actually quits under a continuous request flood
  // (where there are always active requests) instead of waiting indefinitely.
  // A second signal forces an immediate exit. Override via config.shutdown.drainTimeoutMs.
  const drainTimeoutMs = shutdownDrainMs(config);
  const streamDrainTimeoutMs = streamDrainMs(config);
  const hooks = {
    redeemCodexForRequest: info => {
      if (!hasLease) return null;
      const candidates = accountManager.accounts.filter(account => account.codexAuth === 'native' && !account.remote
        && accountManager._isRequestCompatible(account, info.profile, info));
      return codexReset.maybeRedeemForPool(candidates, { reactive: true });
    },
    onRequestStart: (id, info) => {
      const accepted = restartController.requestStarted(id);
      if (accepted) { accountManager.activeRequestCount = restartController.activeRequests.size; tui?.onRequestStart(id, info); }
      return accepted;
    },
    onRequestRouted: (id, info) => {
      restartController.requestRouted(id, info.account);
      tui?.onRequestRouted(id, info);
    },
    onRequestFirstByte: (id) => { tui?.onRequestFirstByte(id); },
    onRequestEnd: (id, info) => {
      restartController.requestEnded(id);
      accountManager.activeRequestCount = restartController.activeRequests.size;
      if (tui) {
        tui.onRequestEnd(id, info);
      } else if (info.caller) {
        // Headless (service / shared VM) pools have no TUI log buffer, so named-caller
        // attribution would otherwise reach no log at all. Only named callers are
        // logged here — a solo headless pool stays as quiet as before.
        const cache = cacheUsageLabel(info.cacheUsage);
        appendEventLog(`[Maxpool] ${info.caller} · ${info.method} ${info.path} → ${info.account || '?'} (${info.status})${info.conversation ? `  [cv ${info.conversation.slice(0, 8)}]` : ''}${cache ? ` ${cache}` : ''}`);
      }
    },
  };

  // ── writer lease (single-writer baton) ──
  // Acquiring the lease turns ON token rotation, the quota-save interval, and the
  // prober. Releasing turns them all OFF and flushes once. Exactly one worker
  // holds the lease at a time — enforced by the supervisor's baton sequencing.
  const acquireLease = async () => {
    if (hasLease) return;
    // M4: re-read the on-disk state generation NOW. A reload's old worker bumped
    // it during its final flush; without this re-sync the new primary's
    // saveState(expectedGeneration=<boot N>) would be refused for its whole
    // tenure (quota persistence wedged forever). As sole writer it safely adopts
    // the current on-disk generation.
    try { stateGeneration = await readGeneration(getStatePath()); } catch { /* keep prior */ }
    hasLease = true;
    accountManager.routingService.setServing(true);
    accountManager.setWriterLease(true);
    // Recover any completed drain that survived a restart before the first repaint.
    await readCapacityDrains(accountManager.capacity, getStatePath(), accountManager).catch(err => console.error('[Maxpool] Could not recover capacity drain:', err.message));
    if (!quotaSaveInterval) {
      quotaSaveInterval = setInterval(() => { persistQuotaState(); }, 60_000);
      quotaSaveInterval.unref?.();
    }
    prober.start();
    sleepGuard.start(); // (macOS) keep the system awake while serving, so long streams survive Maintenance Sleep
  };
  // Stop scheduling writes and flip the lease. Returns a promise that settles
  // once any in-flight prober cycle has finished (so no probe-driven token
  // rotation is still pending). Token-refresh draining is awaited separately in
  // the baton release (drainRefreshes) before the lease is handed off.
  const releaseLease = async () => {
    if (!hasLease) return;
    hasLease = false;
    accountManager.routingService.setServing(false);
    if (quotaSaveInterval) { clearInterval(quotaSaveInterval); quotaSaveInterval = null; }
    accountManager.setWriterLease(false);
    sleepGuard.stop(); // release the wake — only the active lease-holder keeps the Mac awake
    await prober.stop(); // awaits any in-flight probe cycle (B1)
  };

  // Abrupt self-restart — the tested fallback path. Cuts in-flight connections;
  // clients retry ~2s. Used when NOT supervised, or when a seamless reload can't
  // be requested. NEVER exit(1) here (that escapes the exit-75 supervisor loop).
  const restartWorkerNow = () => {
    if (draining) return;
    draining = true;
    // First: a raw-mode switch still waiting for the terminal must not hold this exit
    // (red-team round 2) — kill the helper; the next worker sets its own mode.
    terminalMode.close();
    if (syncTimer) clearInterval(syncTimer);
    if (updateTimer) clearInterval(updateTimer);
    // Supervised, the respawned worker takes the terminal over (and the supervisor's
    // exit restores it if none does): hand it off like a seamless reload does, so
    // neither this stop() nor the exit handler waits for the terminal — a mode switch
    // (TCSADRAIN) or the exit handler's synchronous write. A worker stuck there still
    // holds the listening socket, and the port went dead while the terminal was not
    // reading (red-team round 1, 2026-11-13). Node restores the terminal mode at exit
    // by itself, without waiting (measured on a pty). Unsupervised, nothing else will
    // restore the user's shell, so the exit path keeps its synchronous restore.
    if (supervised) terminalHandedOff = true;
    if (tui?.running) { tui.stop(supervised ? { keepRaw: true } : {}); }   // plain-log mode resumes for the drain messages
    console.log('\n[Maxpool] Restarting server now; queued requests will reconnect automatically.');
    server.closeAllConnections?.();
    // Best-effort: flush quota + settle in-flight refreshes/prober before exit so
    // the respawned worker doesn't boot from a half-written state. Bounded so the
    // abrupt path stays fast even if a write hangs.
    Promise.race([
      (async () => {
        // Drain in-flight token refreshes before exit so the cold-respawned worker
        // never boots mid-rotation of a single-use refresh token (→ invalid_grant
        // → bricked account). Mirrors shutdownGracefully + the seamless baton's
        // drainRefreshes — required now that interactive reload routes through here.
        await releaseLease();
        await accountManager.drainRefreshes();
        await persistQuotaState(true);
        await flushConfigWrites();
        await flushStateWrites();
      })(),
      delay(2000),
    ]).finally(() => process.exit(SERVER_RESTART_EXIT_CODE));
  };

  // A seamless reload that did not hand over: resume serving NOW (2026-11-13: waiting
  // for the 50s self-heal kept the pool admitting nothing that long, although the
  // supervisor had already said why) and decide whether an update must still land.
  // `answered`: the supervisor sent MSG_ROLLED_BACK; `reason` is its 'timeout' (the new
  // build was merely slow) or 'failed' (it reported failure / died before ready).
  // `idless`: the notice named no reload (a supervisor that predates ids): it settles,
  // but its reason is not trusted for a cold restart (see rollbackNoticeAction).
  // Nothing about a notice outlives this call: a reason recorded for later was what a
  // stale notice used to feed into the NEXT reload's self-heal (red-team round 2).
  const settleRolledBackReload = ({ answered, reason = null, idless = false }) => {
    if (reloadWatchdog) { clearTimeout(reloadWatchdog); reloadWatchdog = null; }
    if (draining) return; // MSG_RELEASE already arrived → a real reload, not a rollback
    // An update that asked while this reload was already open was folded into it.
    const forUpdate = reloadIsForUpdate;
    if (preparingNativeReload && hasLease) {
      preparingNativeReload = false;
      accountManager.setWriterLease(true);
      prober.start();
    }
    openReload = null;
    reloadIsForUpdate = false;
    const why = !answered ? 'the supervisor did not answer'
      : reason === 'failed' ? 'the new worker failed to start'
        : idless ? 'the supervisor gave up on the new worker'
          : reason === 'timeout' ? 'the new worker did not report ready in time'
            : 'the supervisor gave no reason';
    if (restartController?.cancelRestart()) {
      console.log(`[Maxpool] Reload rolled back (${why}).`);
    }
    // FALL BACK TO A COLD RESTART — but ONLY when a newer build is actually on disk
    // waiting to be picked up. Resuming the old worker is what made "press u → c"
    // look like nothing happened: the graceful swap failed under machine load and
    // the update was abandoned, forever. Gating on a real pending update preserves
    // the safety property that a plain failed reload leaves a HEALTHY worker serving
    // (never kill a working process for nothing), while an update still lands.
    // One attempt per reload request, so a build that cannot boot can't crash-loop.
    // Cold-restart ONLY when the new build was merely SLOW to signal ready (a
    // loaded machine — the reported case). If it reported failure or died before
    // ready, the build cannot boot: restarting into it would leave the user with no
    // working proxy at all, strictly worse than the bug being fixed. No answer / no
    // reason is treated as unsafe too — and so is an id-less 'timeout': a supervisor
    // that predates ids sends it for a new build that EXITED before ready as well, and
    // cold-restarting into that build left no working proxy, respawned forever
    // (red-team round 2). Such an update waits for a full relaunch of Maxpool.
    const swapWasSlowNotBroken = answered && reason === 'timeout' && !idless;
    if (forUpdate && swapWasSlowNotBroken && !coldFallbackUsed) {
      coldFallbackUsed = true;
      // The respawned worker switches the terminal to raw mode before it serves, and
      // that waits for the terminal to read: while this terminal is behind, keep serving
      // here and restart once it has caught up (red-team 2026-11-13: the port froze).
      if (tui?.running && tui._nb && process.stdout.writableLength > 0) {
        console.log('[Maxpool] The update will finish with a full restart as soon as this terminal shows output again.');
        cancelDeferredColdRestart = whenTerminalCaughtUp(() => {
          cancelDeferredColdRestart = null;
          if (draining) return;
          console.log('[Maxpool] Applying the update with a full restart instead — one moment.');
          restartWorkerNow();
        });
      } else {
        console.log('[Maxpool] Applying the update with a full restart instead — one moment.');
        restartWorkerNow();
      }
    } else if (forUpdate && reason === 'failed') {
      console.log('[Maxpool] The new version failed to start — resumed serving on the current version. Update NOT applied.');
    } else if (forUpdate && idless) {
      console.log('[Maxpool] The update did not hand over — resumed serving on the current version. Update NOT applied. Quit and start Maxpool again to finish it.');
    } else if (forUpdate) {
      console.log(`[Maxpool] The update did not hand over (${why}) — resumed serving on the current version. Update NOT applied.`);
    } else {
      console.log('[Maxpool] Rollback complete — resumed serving on the current version.');
    }
  };

  // Seamless reload entry point. When supervised, ask the supervisor to run the
  // baton (spawn new worker, hand off socket + lease). If anything is off
  // (not supervised, no IPC), fall back to the abrupt restart.
  const requestReload = () => {
    if (draining) return;
    // Supervised → zero-downtime seamless baton (socket never closes; TUI hands the
    // terminal off worker→worker). Unsupervised → cold restart.
    // Escape hatches force the cold path: MAXPOOL_TEST_FORCE_COLD_RESTART (in-suite,
    // no pty) and the USER-facing MAXPOOL_TUI_COLD_RESTART=1 (revert to the old
    // brief-ECONNREFUSED cold restart if the seamless TTY handoff ever misbehaves).
    const forceCold = process.env.MAXPOOL_TEST_FORCE_COLD_RESTART === '1'
      || process.env.MAXPOOL_TUI_COLD_RESTART === '1';
    if (!forceCold && reloadStrategy({ supervised }) === 'seamless') {
      try {
        coldFallbackUsed = false;   // fresh reload → fresh cold-fallback budget
        cancelDeferredColdRestart?.();   // this reload supersedes an update still waiting to restart
        cancelDeferredColdRestart = null;
        openReload = { id: `${process.pid}-${++reloadSeq}` };
        process.send({ type: MSG_RELOAD_REQUEST, reloadId: openReload.id });
        // Arm the rollback self-heal: restartController already latched
        // pending/restarting + paused admission (in _restart, before we got here).
        // On a SUCCESSFUL reload the supervisor sends MSG_RELEASE (→ releaseBaton­
        // AndDrain clears this) then we exit. On a ROLLBACK we're never released and
        // never exit — so if this fires, resume serving instead of 503-ing forever.
        // Backstop only: the supervisor normally answers with MSG_ROLLED_BACK, which
        // settles the rollback at once (settleRolledBackReload). This fires when no
        // answer came — a supervisor that predates the notice, or one that is stuck.
        if (reloadWatchdog) clearTimeout(reloadWatchdog);
        // Any notice while this reload is open settles it at once (MSG_ROLLED_BACK
        // handler), so firing here means no answer came at all.
        reloadWatchdog = setTimeout(() => {
          reloadWatchdog = null;
          settleRolledBackReload({ answered: false });
        }, RELOAD_ROLLBACK_SELFHEAL_MS);
        reloadWatchdog.unref?.();
        return;
      } catch { /* IPC gone — fall through to abrupt restart */ }
    }
    restartWorkerNow();
  };

  restartController = new RestartController({
    pauseAdmission: () => accountManager.setAdmissionPaused(true),
    resumeAdmission: () => accountManager.setAdmissionPaused(false),
    restartNow: requestReload,
    log: uiLog,   // via the TUI's console, not straight to the terminal (T6)
    // The pre-drain only earns its cost on the COLD path (the socket closes, so an
    // in-flight request would be severed). Seamless keeps serving them post-baton.
    isSeamless: () => {
      const forceCold = process.env.MAXPOOL_TEST_FORCE_COLD_RESTART === '1'
        || process.env.MAXPOOL_TUI_COLD_RESTART === '1';
      return !forceCold && reloadStrategy({ supervised }) === 'seamless';
    },
    // Configurable so ops can tune the bounded pre-restart drain, and so the
    // integration test can exercise the force-restart path without a 10s wait.
    ...(Number.isFinite(config.restartDrainTimeoutMs) ? { drainTimeoutMs: config.restartDrainTimeoutMs } : {}),
  });

  // The installed supervisor can outlive several package upgrades. Its release
  // acknowledgement deadline is 20s, while a native refresh alone can take 30s.
  // Finish rotations with admission still open, before starting its baton clock.
  const requestManagedRestart = async (headlessSignal = false) => {
    if (draining || openReload || preparingNativeReload) return;
    if (hasLease && restartController.isSeamless()
      && accountManager.accounts.some(a => a.codexAuth === 'native' && !a.remote)) {
      preparingNativeReload = true;
      accountManager.setWriterLease(false);
      await Promise.all([prober.stop(), accountManager.drainRefreshes()]);
      if (draining) return;
    }
    if (headlessSignal) requestReload();
    else restartController.requestRestart();
  };

  // Test-only: drive the real interactive restart path (the TUI `r` key) headless,
  // so the end-to-end "restart while requests are in flight completes bounded and
  // the server comes back" is provable without allocating a pty. Gated — never
  // active in normal runs.
  if (process.env.MAXPOOL_TEST_RESTART_SIGNAL === '1') {
    process.on('SIGUSR2', () => {
      if (testHookFires('MAXPOOL_TEST_SIGNAL_COLD_RESTART')) { restartWorkerNow(); return; }   // test seam: the abrupt restart
      if (testHookFires('MAXPOOL_TEST_RELOAD_IS_UPDATE')) reloadIsForUpdate = true;   // test seam: an update-driven reload
      requestManagedRestart();
    });
  }

  const shutdownGracefully = (reason, options = {}) => {
    if (supervised && isReloadWorker && process.connected && !options.restart) {
      try { process.send({ type: MSG_STOPPING }, () => {}); } catch { /* supervisor gone */ }
    }
    // A terminal-close shutdown must NEVER exit non-zero: the supervisor reads a
    // fast non-zero exit as a crash and respawns a fresh worker — onto the now-dead
    // terminal, re-creating the headless orphan. So even a drain-timeout or close
    // error during a terminal close exits 0 (the terminal is gone; there's nothing
    // to keep alive for).
    const cleanExitCode = options.terminalClose ? 0 : 1;
    if (draining) {
      console.error(`\n[Maxpool] Force exiting with ${restartController.activeRequests.size} active request(s) still open.`);
      process.exit(cleanExitCode);
    }

    draining = true;
    if (syncTimer) clearInterval(syncTimer);
    if (updateTimer) clearInterval(updateTimer);
    terminalMode.close();
    // Supervised, the supervisor's own exit restores the terminal (exit sequence + the
    // mode it started with) right after ours, so this worker never waits for the
    // terminal on its way out: no mode switch (TCSADRAIN) and no blocking exit write —
    // a quit (SIGTERM included) with the terminal not reading hung there (red-team
    // round 2). Unsupervised, nothing else restores the user's shell.
    if (supervised) terminalHandedOff = true;
    if (tui?.running) tui.stop(supervised ? { keepRaw: true } : {});
    // Best-effort final flush + settle writes (fire-and-forget; the drain timeout
    // below bounds total quit time, and write barriers protect the on-disk state).
    (async () => {
      await releaseLease();
      await accountManager.drainRefreshes();
      await persistQuotaState(true); // force: lease already dropped above (else no-op)
      await flushConfigWrites();
      await flushStateWrites();
    })().catch(() => {});

    console.log(`\n[Maxpool] Draining shutdown (${reason}).`);
    const activeNow = restartController.activeRequests.size;
    const waitingMs = activeNow > 0 ? Math.max(drainTimeoutMs, streamDrainTimeoutMs) : drainTimeoutMs;
    console.log(`[Maxpool] Stopped accepting new requests; waiting up to ${Math.ceil(waitingMs / 1000)}s for ${activeNow} active request(s), then forcing exit. Press Ctrl-C again to force now.`);

    let done = false;
    let reportTimer = null;
    let timeoutTimer = null;
    const finish = code => {
      if (done) return;
      done = true;
      if (reportTimer) clearInterval(reportTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (options.restart && code === 0) {
        console.log('[Maxpool] Restarting server...');
        process.exit(SERVER_RESTART_EXIT_CODE);
      }
      process.exit(code);
    };

    reportTimer = setInterval(() => {
      console.log(`[Maxpool] Still draining ${restartController.activeRequests.size} active request(s)...`);
    }, 5000);
    reportTimer.unref();

    timeoutTimer = setTimeout(() => {
      console.error(`[Maxpool] Drain timeout after ${Math.ceil(waitingMs / 1000)}s; exiting with ${restartController.activeRequests.size} active request(s) still open.`);
      finish(cleanExitCode);
    }, waitingMs);
    timeoutTimer.unref();

    server.close(err => {
      if (err) {
        console.error(`[Maxpool] Shutdown error: ${err.message}`);
        finish(cleanExitCode);
        return;
      }
      console.log('[Maxpool] Shutdown complete.');
      finish(0);
    });
    server.closeIdleConnections?.();
  };

  if (useTUI) {
    tui = new TUI({
      accountManager, config,
      onQuotaRecheck: account => prober.requestUsageRecheck(account),
      codexResetDetails: name => codexReset.readDetails(owningCodex(name)),
      redeemCodexReset: (name, creditId) => codexReset.manualRedeem(owningCodex(name), creditId),
      onSetCodexAutoRedeem: async (name, enabled) => {
        const account = owningCodex(name);
        if (!hasLease || !account) throw new Error('Only the owning pool can set automatic resets');
        const autoRedeemReset = enabled === true;
        await atomicConfigUpdate(disk => {
          if (!hasLease || owningCodex(name) !== account) throw new Error('Account ownership changed');
          const entry = disk.accounts[findAccountConfigIndex(disk.accounts, account)];
          if (!entry) throw new Error('The account is missing from the pool config');
          entry.autoRedeemReset = autoRedeemReset;
        });
        account.autoRedeemReset = autoRedeemReset;
        const entry = config.accounts[findAccountConfigIndex(config.accounts, account)];
        if (entry) entry.autoRedeemReset = autoRedeemReset;
      },
      saveConfig: (_config, accountChange, settings) => {
        let committed = null;
        const saved = atomicConfigUpdate(diskConfig => {
          const applied = applyTerminalSave(diskConfig, config, switchState, { accountChange, settings });
          // A sharing-policy save can turn the switch on with it: the committed block then
          // moves the applied switch exactly as a toggle's own save does.
          committed = applied.committed ?? (settings?.perPerson ? diskConfig.routing?.perPerson ?? null : null);
          return applied.changed;
        });
        // A committed toggle is not done until memory, disk and the router agree. Memory
        // takes the block exactly as committed — the switch it asked for, every other
        // setting as the disk has it now — unless a newer toggle was made meanwhile (that
        // one's own save carries it). Until then the router would answer with a state the
        // operator already flipped away from.
        return saved.then(result => {
          if (committed) adoptCommittedSwitch(config, committed, switchState);
          return result;
        });
      },
      syncAccounts: async () => {
        const diskConfig = await loadConfig();
        if (!diskConfig) return 0;
        return syncAccountsFromDisk(diskConfig, config, accountManager, switchState);
      },
      onQuit: () => {
        shutdownGracefully('quit');
      },
      onRestart: () => {
        if (testHookFires('MAXPOOL_TEST_RELOAD_IS_UPDATE')) reloadIsForUpdate = true;   // test seam: an update-driven reload
        requestManagedRestart();
      },
    });
  }

  server = createProxyServer(accountManager, config, hooks);
  // Hand-set owners are validated at load (PP-2), then after every sync.
  accountManager.perPerson?.checkOwners?.();
  let syncInFlight = false;
  const syncIntervalMs = config.sync?.accountsIntervalMs ?? 15_000;
  syncTimer = setInterval(async () => {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      const diskConfig = await loadConfig();
      if (!diskConfig) return;
      const added = await syncAccountsFromDisk(diskConfig, config, accountManager, switchState);
      if (added && tui) tui._addLog(`Auto-loaded ${added} account(s) from config`);
    } catch (err) {
      console.error(`[Maxpool] Account auto-sync failed: ${err.message}`);
    } finally {
      syncInFlight = false;
    }
  }, syncIntervalMs);
  syncTimer.unref();

  // Periodic update re-check. The startup probe (in becomePrimary) is one-shot, but a
  // long-lived session (days) must still be reminded of versions published AFTER it
  // started. This timer is UNCONDITIONAL (NOT reload-guarded) so it survives a seamless
  // `r`-reload — otherwise taking an update (which the banner tells users to do via `r`)
  // would permanently disable all future update detection. It only refreshes
  // versionInfo (the persistent TUI banner is the reminder, so no repeated log spam);
  // autoUpdate progress lines still surface. unref so it never blocks a clean exit.
  const notifyUpdate = msg => (tui?._addLog ? tui._addLog(msg) : console.log(`[Maxpool] ${msg}`));
  // Fully-automatic apply (opt-in autoApply): mark the version attempted, THEN seamlessly
  // reload into the freshly-installed code (sessions survive). Marking here — at the
  // moment we act — is what makes the quarantine truthful: a boot-broken release is
  // attempted once, then blocked until an even newer version appears (no reload loop, no
  // stranded download). Shared by the startup one-shot AND the periodic timer.
  const applyUpdateIfReady = r => {
    if (r?.applicable && config?.autoApply && restartController) {
      markApplied(r.installedVersion);
      notifyUpdate('Applying update — seamless reload…');
      // Mark this reload as UPDATE-driven: if the seamless swap rolls back (machine
      // under load), the watchdog cold-restarts so the update actually lands instead of
      // silently resuming the old build. A plain 'r' restart never does that — there a
      // rollback should leave the healthy worker serving.
      reloadIsForUpdate = true;
      requestManagedRestart();
    }
  };
  // Manual apply (the TUI 'u' → check & apply now): reload into a freshly-installed
  // newer version REGARDLESS of autoApply — the user asked for it explicitly, so it must
  // NOT no-op just because the AUTOMATIC path is off (that no-op is exactly the "relaunch
  // still shows the old version" pain this menu exists to kill).
  const applyNow = r => {
    if (r?.applicable && restartController) {
      markApplied(r.installedVersion);
      notifyUpdate('Applying update — seamless reload…');
      // Mark this reload as UPDATE-driven: if the seamless swap rolls back (machine
      // under load), the watchdog cold-restarts so the update actually lands instead of
      // silently resuming the old build. A plain 'r' restart never does that — there a
      // rollback should leave the healthy worker serving.
      reloadIsForUpdate = true;
      requestManagedRestart();
    }
  };
  // ONE in-flight latch shared by the periodic timer, the cold-start probe, AND the
  // manual action, so two `npm i -g` can never race (global-package corruption). hasLease
  // already blocks CROSS-worker races; this blocks same-worker timer-vs-manual overlap.
  let updateInFlight = false;
  const runUpdateCheck = async ({ announce, apply, forceInstall = false }) => {
    if (updateInFlight || !hasLease || config?.updateCheck === false) return undefined;
    updateInFlight = true;
    try {
      // The MANUAL action forces the install (autoUpdate:true) so pressing 'u' → 'c'
      // actually downloads + reloads even when AUTOMATIC updates are off. Without this,
      // maybeCheckForUpdate short-circuits before installing when config.autoUpdate is
      // false (the default) and just tells the user to run `npm i -g` by hand — the exact
      // quit/relaunch dance this menu exists to kill. The periodic + cold-start paths
      // pass the real config so they still respect the user's autoUpdate choice.
      const cfg = forceInstall ? { ...config, autoUpdate: true } : config;
      const r = await maybeCheckForUpdate(cfg, notifyUpdate, info => { accountManager.versionInfo = info; }, { announce });
      apply(r);
      return r;
    } catch { return undefined; /* update path is best-effort; never break the proxy */ }
    finally { updateInFlight = false; }
  };
  // 'u' → check & apply now: force an immediate check + install + seamless reload so the
  // user never has to quit/relaunch to pick up a release. Reports the up-to-date case too.
  const checkForUpdatesNow = async () => {
    if (updateInFlight) { notifyUpdate('Update check already running'); return; }
    if (!hasLease) { notifyUpdate('Updates run on the primary worker only'); return; }
    if (config?.updateCheck === false) { notifyUpdate('Update checks are disabled in config'); return; }
    // An EXPLICIT manual apply always re-attempts — clear any quarantine a prior auto-reload
    // left (e.g. a rollback from a too-tight readiness timeout), so 'u'→'c' can't dead-end on
    // "already attempted — will retry only a newer release".
    clearQuarantine();
    notifyUpdate('Checking for updates…');
    const r = await runUpdateCheck({ announce: true, apply: applyNow, forceInstall: true });
    if (r && !r.hasUpdate) notifyUpdate('Already on the latest version');
  };
  if (tui) tui.checkNow = checkForUpdatesNow;
  // 30 minutes, not 6 hours. At 6h a fix published minutes ago could sit unapplied until
  // the evening, which reads as "auto-update is broken" even when it works perfectly (it
  // did — a 4h gap between publish and pickup was the entire complaint). The check is one
  // cheap npm registry probe, and applying is a seamless reload, so a tighter cadence
  // costs almost nothing. Still env-tunable; still floored at 60s.
  const updateIntervalMs = Math.max(60_000, Number(process.env.MAXPOOL_UPDATE_CHECK_INTERVAL_MS) || 30 * 60 * 1000);
  updateTimer = setInterval(() => {
    // announce:false — the persistent TUI banner is the passive reminder; only real
    // actions (installing / applying) log. runUpdateCheck's latch + hasLease gate prevent
    // racing installs (a headless reload worker never holds the lease, so never installs).
    runUpdateCheck({ announce: false, apply: applyUpdateIfReady });
  }, updateIntervalMs);
  updateTimer.unref();

  // Become the live primary: start serving UI/logs, take the writer lease, run
  // the update check. `viaTakeover` true means we acquired the socket through the
  // baton (a reload) — freeze the update check so a reload doesn't re-probe npm
  // (only a cold supervisor start self-updates).
  // Take the terminal: lift the reload-worker boot muzzle so the TUI's first render +
  // any plain-mode fallback logs reach stdout (no-op for a worker that never muzzled),
  // then start the dashboard. On a TAKEOVER raw mode is switched on a helper thread
  // (terminal-mode.js): the old worker's frames may fill the terminal, this worker is
  // serving, and switching it blocks the switching thread while the terminal is behind
  // (2026-11-13: the takeover froze inside tui.start() and the port went dead; then a
  // frame small enough to look "taken" still stalled it ~1.7s on a bursty terminal). A cold
  // start keeps the synchronous switch, made before its first frame: with nothing of
  // ours queued yet it waits only for what the terminal already holds, and a deferred
  // switch there left a busy terminal's keyboard dead (tui-terminal-pty (b)/(c)).
  const takeTerminal = ({ viaTakeover }) => {
    setConsoleStdoutSuppressed(false);
    terminalHandedOff = false;   // ours now: our exit restores it
    // A RESPAWNED worker (the supervisor restarted one before it) also switches off its
    // serving thread: the worker before it may have left the terminal behind — an
    // update's deferred cold restart fires once our queue empties, while the kernel's
    // still holds a burst's worth (red-team round 2). Only the first launch keeps the
    // synchronous switch.
    const offThread = viaTakeover || isRespawnedWorker;
    if (tui) {
      if (tui.start(offThread ? { rawWhenDrained: true, modeSwitcher: terminalMode } : {})) {
        console.log(`Listening on ${host}:${port} with ${accounts.length} account(s)`);
      } else {
        tui = null;
        logPlainServerStart({ host, port, accounts, threshold, config });
      }
    } else {
      logPlainServerStart({ host, port, accounts, threshold, config });
    }
  };

  const restoreTakeoverState = async () => {
    // On a reload TAKEOVER, adopt the latest tokens from disk. The headless
    // reload worker loaded config at spawn time; the OLD worker may have rotated
    // a single-use refresh token DURING the handoff (and flushed it before
    // MSG_RELEASED). Without this re-sync the new worker would present the now-
    // invalidated token on its first refresh → invalid_grant → bricked account.
    try {
      const diskConfig = await loadConfig();
      if (diskConfig) await syncAccountsFromDisk(diskConfig, config, accountManager, switchState);
    } catch (err) {
      console.error(`[Maxpool] Token re-sync at takeover failed: ${err.message}`);
    }
    // The old worker could serve a first turn or evict an old conversation after
    // our headless boot. Adopt its final ownership maps before serving any socket.
    const finalState = await loadState();
    accountManager.restoreProbeRetryDeadlines(finalState?.quota);
    accountManager.routingService.restoreState(finalState?.routingService);
    accountManager.routingCapacity.restore(finalState?.routingCapacity);
    if (finalState?.capacity) {
      accountManager.restoreCapacityState(finalState.capacity, Date.now(), null,
        { pending: expectedCapacityProviders(config.providers, finalState.runtimeProviders) });
      accountManager.restoreAccountCacheHours(finalState.efficiencyHours);
    }
    accountManager.restoreSessionProviders(finalState?.sessionProviders);
    accountManager.restoreNativeCodexConversationOwners(finalState?.nativeCodexConversationOwners);
    // The old worker's final assignments (it may have claimed accounts after our boot).
    if (finalState?.perPerson) accountManager.restorePerPersonState?.(finalState.perPerson);
    if (finalState?.limits) accountManager.restoreLimitState?.(finalState.limits);
  };

  const becomePrimary = async ({ viaTakeover }) => {
    // Cold start: the terminal first, as always (nothing else to hand over). A reload
    // TAKEOVER serves and announces primacy FIRST and takes the terminal last (below):
    // whatever the terminal does, the baton completes and the port keeps answering.
    if (!viaTakeover) takeTerminal({ viaTakeover });
    // Acquire the lease (re-syncs state generation + enables writes) BEFORE we
    // announce primacy, so the moment the supervisor reaps the old worker we are
    // a fully-functional sole writer.
    await acquireLease();

    // Tell the supervisor we are the sole acceptor now → it stops its own accept
    // loop (the steady-state race fix). Cold start AND takeover both signal this.
    if (supervised) { try { process.send({ type: MSG_PRIMARY }); } catch { /* ignore */ } }
    // Same tick as the send: no supervisor message (MSG_TTY_REASSERT) can land between.
    if (viaTakeover) takeTerminal({ viaTakeover });

    // Reload-storm guard: only a cold (non-reload) lease holder probes npm.
    // A reload-spawned/takeover worker must NEVER re-probe (1x not 2x traffic).
    if (!viaTakeover && !isReloadWorker) {
      if (process.env.MAXPOOL_TEST_LOG_UPDATE_CHECK === '1') console.log('[Maxpool] UPDATE_CHECK_FIRED');
      // Cold-start-behind: download AND (autoApply) self-apply via the SAME latched helper
      // as the periodic path — so the version is applied, not marked-attempted-then-stranded,
      // and it can't race the periodic timer's install.
      runUpdateCheck({ announce: true, apply: applyUpdateIfReady });
    } else if (process.env.MAXPOOL_TEST_LOG_UPDATE_CHECK === '1') {
      console.log('[Maxpool] UPDATE_CHECK_SKIPPED (reload)');
    }
  };

  // ── start accepting ──
  if (supervised) {
    // Supervised: NEVER listen(port) directly — the supervisor owns the socket.
    // Wait for the baton over IPC. A cold worker gets MSG_LISTEN; a reload worker
    // boots headless (already done above) and waits for MSG_PROBE_READY/TAKEOVER.
    server.on('error', err => console.error(`[Maxpool] Server error: ${err.message}`));

    let finishTakeoverRestore;
    const restored = isReloadWorker ? new Promise(resolve => { finishTakeoverRestore = resolve; }) : null;
    const listenOnHandle = handle => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(handle, () => { server.removeListener('error', reject); resolve(); });
    });

    // Baton release: the old primary gives up acceptance + the writer lease.
    // MSG_RELEASED MUST mean "no write is in flight" — not merely "flag flipped"
    // — so the new worker can acquire the lease and rotate the single-use refresh
    // token WITHOUT racing a still-pending rotation here (B1) and boots from a
    // config that already has any rotated token persisted (M3).
    const releaseBatonAndDrain = async () => {
      if (draining) { try { process.send({ type: MSG_RELEASED }); } catch { /* ignore */ } return; }
      draining = true;
      // Terminal hand-off, part 1 (red-team S-2): stop drawing and taking keys NOW.
      const terminalCatchUp = tui?.running ? tui.beginHandOff({ timeoutMs: 1500 }) : null;
      // MSG_RELEASE arrived → the new worker booted OK and this reload is really
      // proceeding (not a rollback). Disarm the rollback self-heal.
      if (reloadWatchdog) { clearTimeout(reloadWatchdog); reloadWatchdog = null; }
      if (syncTimer) clearInterval(syncTimer);
      if (updateTimer) clearInterval(updateTimer);

      // Terminal hand-off, part 2 (r2 B2, 2026-11-12): let a slow terminal catch up,
      // then the exit sequence, each bounded (1.5s) — BEFORE releasing: the new worker
      // paints right after MSG_RELEASED, and its first frame must not interleave with
      // ours. Done while this worker STILL ACCEPTS: once it stops, only the supervisor's
      // re-armed listener (after MSG_RELEASED) takes connections, and a terminal wait
      // in between refused every connection for ~3s (red-team round 1, 2026-11-13).
      // Muzzle our remaining logs first, so none print once stop() gives console.log
      // back to plain stdout. Never turns blocking back on.
      setConsoleStdoutSuppressed(true);
      if (terminalCatchUp) {
        await terminalCatchUp;
        appendEventLog(`[Maxpool] Reload: handing the terminal to the new worker (${process.stdout.writableLength || 0} bytes not yet shown)`);
        // keepRaw: the incoming worker puts the terminal in raw mode itself, and
        // switching it here would freeze this worker — still streaming in-flight
        // responses — for as long as the terminal is behind (TCSADRAIN; see TUI.stop).
        await tui.handOff({ timeoutMs: 1500, flushing: terminalCatchUp, keepRaw: true });
      }
      // The terminal is now HANDED OFF: the incoming worker will take the TTY at
      // MSG_TAKEOVER. Arm the guard UNCONDITIONALLY (even if the TUI was already
      // stopped) so this worker's later exit(0) restoreTerminal can't clobber the
      // new worker's TUI.
      terminalHandedOff = true;

      // Stop accepting NEW connections; KEEP in-flight requests alive.
      server.maxpoolBeginDrain?.();
      server.close(() => {});
      server.closeIdleConnections?.(); // retire idle keep-alive sockets now

      // 1) Stop scheduling writes + flip the lease + await any in-flight prober
      //    cycle (releaseLease awaits prober.stop()).
      await releaseLease();
      // 2) Await every in-flight OAuth token refresh that started before the lease
      //    dropped — the headline brick hazard (B1).
      await accountManager.drainRefreshes();
      // 3) Final flush of learned quota. FORCE it: releaseLease() above already
      //    flipped hasLease=false, and persistQuotaState no-ops without the lease —
      //    so an unforced call here silently drops the reload's final quota flush.
      accountManager.sealSessionProviderHandoff();
      await persistQuotaState(true, true);
      // 4) Barrier: ensure every queued config write (a rotated-token persist is
      //    fire-and-forget) AND state write has actually hit disk before we hand
      //    off (M3 — otherwise the new worker boots from the invalidated token).
      await flushConfigWrites();
      await flushStateWrites();
      try { process.send({ type: MSG_RELEASED }); } catch { /* ignore */ }

      // (macOS) releaseLease() above dropped the wake-lock, but we still stream our
      // in-flight requests for up to RELOAD_DRAIN_MS. Re-arm the guard so an idle
      // Mac can't Maintenance-Sleep mid-drain and cut a long overnight stream (the
      // exact case the guard exists for). It re-checks getGlobalInFlight and
      // releases on its own once we're idle; caffeinate -w <pid> dies with us
      // regardless. Started AFTER the stdout muzzle so its log can't paint the new
      // worker's screen. No-op off macOS / when disabled.
      sleepGuard.start();

      // Drain bounded in-flight on EXISTING access tokens (no refresh needed), then
      // exit(0). Cap = RELOAD_DRAIN_MS (above the idle reaper) so a long streaming
      // response finishes instead of being cut; the supervisor SIGKILLs us only if
      // we outlive its (slightly longer) cap.
      // Exit after publishing the drain for the new lease holder to collect. Bounded (1s) and best-effort: losing the delta is a measurement
      // gap, hanging the released worker is an operational fault, so the timeout wins.
      let exiting = false;
      const exitAfterMergeFlush = () => {
        if (exiting) return;
        exiting = true;
        terminalMode.close();   // a switch still waiting for the terminal never holds the exit
        Promise.race([publishCapacityDrain(), delay(1000)])
          .catch(err => console.error('[Maxpool] Could not persist released worker capacity:', err.message))
          .finally(() => process.exit(0));
      };
      const waitForDrain = () => {
        if (restartController.activeRequests.size === 0) { exitAfterMergeFlush(); return; }
      };
      const drainPoll = setInterval(waitForDrain, 200);
      drainPoll.unref?.();
      const hardCap = setTimeout(() => {
        console.error(`[Maxpool] Released worker reload-drain cap reached with ${restartController.activeRequests.size} active; exiting.`);
        exitAfterMergeFlush();
      }, RELOAD_DRAIN_MS);
      hardCap.unref?.();
      waitForDrain();
    };

    process.on('message', async (msg, handle) => {
      try {
        if (msg?.type === MSG_LISTEN && handle) {
          // Cold start: take the socket and go primary immediately.
          await listenOnHandle(handle);
          await becomePrimary({ viaTakeover: false });
        } else if (msg?.type === MSG_LISTEN && !handle) {
          // Defense-in-depth for the stale-handle hang: if the supervisor ever hands
          // a cold worker a dead/absent socket, fail LOUD and exit-75 so it respawns —
          // never sit alive-but-not-primary (the blank-screen `r`-restart hang).
          console.error('[Maxpool] Cold worker received MSG_LISTEN with no socket handle — exiting for respawn.');
          terminalHandedOff = true;   // supervised (this branch is): never wait for the terminal on the way out
          process.exit(SERVER_RESTART_EXIT_CODE);
        } else if (msg?.type === MSG_CONN) {
          // A connection the supervisor's own accept loop won the race for (cold start
          // before MSG_PRIMARY, or the reload cutover gap). Serve it exactly as if we
          // had accepted it: http.Server wires up on the 'connection' event.
          if (handle) {
            if (restored && !await restored) { handle.destroy(); return; }
            server.emit('connection', handle);
            handle.resume?.();
          }
        } else if (msg?.type === MSG_PROBE_READY) {
          // Headless reload worker: we've booted the new code and restored quota
          // in memory. Confirm readiness (we are NOT yet accepting / writing).
          // Test hook: simulate a new-version that fails to boot → forces the
          // supervisor's rollback (old worker stays primary, zero disruption).
          if (process.env.MAXPOOL_TEST_FAIL_RELOAD_WORKER === '1') {
            process.send({ type: MSG_FAILED, reason: 'test-forced failure' });
          } else if (testHookFires('MAXPOOL_TEST_RELOAD_EXIT_BEFORE_READY')) {
            // Test seam: a new build that dies before it reports ready.
            process.exit(1);
          } else if (testHookFires('MAXPOOL_TEST_RELOAD_NEVER_READY')) {
            // Test seam: a new build too slow to ever report ready → the supervisor's
            // readiness timeout ('timeout' rollback).
          } else if (Number(process.env.MAXPOOL_TEST_RELOAD_READY_DELAY_MS) > 0) {
            // Test seam: a new build that reports ready only after a delay.
            setTimeout(() => { try { process.send({ type: MSG_READY, reportsShutdown: true }); } catch { /* gone */ } },
              Number(process.env.MAXPOOL_TEST_RELOAD_READY_DELAY_MS));
          } else {
            process.send({ type: MSG_READY, reportsShutdown: true });
          }
        } else if (msg?.type === MSG_TAKEOVER && handle) {
          // Baton acquire: the old worker already released, so we're the SOLE
          // acceptor. Start accepting + take the writer lease + TUI. becomePrimary
          // sends MSG_PRIMARY (the baton waits on it).
          // The supervisor holds the listening socket during this short disk read.
          // An encrypted continuation accepted early cannot recover its issuing
          // account from the incoming worker's boot snapshot.
          try {
            await restoreTakeoverState();
            finishTakeoverRestore?.(true);
          } catch (error) {
            finishTakeoverRestore?.(false);
            throw error;
          }
          await listenOnHandle(handle);
          await becomePrimary({ viaTakeover: true });
        } else if (msg?.type === MSG_TTY_REASSERT) {
          persistQuotaState(); // old worker has finished its drain
          // The old worker has now EXITED, and its exit reset the shared terminal out
          // of raw mode (libuv's uv_tty_reset_mode on process exit). Reclaim it on the
          // helper thread, so a terminal that is behind never stalls this worker;
          // without a helper, reclaimRawMode (waits for our queue to drain first).
          const r = await terminalMode.setRaw(true, { toggle: true });
          if (r.ok) appendEventLog(`[Maxpool] reload: terminal reclaimed in ${r.ms}ms (helper thread)`);
          else await reclaimRawModeLogged({ flush: tui?._nb ? o => tui.flushOutput(o) : null });
          // Re-assert the screen state too: the dying worker's alt-screen exit and
          // cursor-show can land after ours.
          if (tui?.running && process.stdout.isTTY) {
            try {
              process.stdout.write('\x1b[?1049h\x1b[?25l');
              tui.forceRender();
            } catch { /* ignore */ }
          }
        } else if (msg?.type === MSG_ROLLED_BACK) {
          // The supervisor gave up on the new worker; we were never released. Settle now
          // (resume admission, maybe cold-restart for an update) — not at the self-heal —
          // when the notice names the reload that is open: a late notice for an earlier
          // reload once settled the next one and cold-restarted mid-baton (red-team
          // 2026-11-13). An id-less notice comes from a supervisor that predates ids (it
          // survives seamless updates): it settles the open reload at once too — the
          // ~50s of 503s until the self-heal were the reported symptom — but never
          // authorizes a cold restart (red-team round 2).
          const action = rollbackNoticeAction({ noticeId: msg.reloadId, currentId: openReload?.id ?? null, open: Boolean(reloadWatchdog) });
          if (action === 'settle') settleRolledBackReload({ answered: true, reason: msg.reason || null });
          else if (action === 'settle-idless') settleRolledBackReload({ answered: true, reason: msg.reason || null, idless: true });
          else if (msg.reloadId != null) appendEventLog(`[Maxpool] Ignored a rollback notice for an earlier reload (${msg.reloadId}).`);
          else appendEventLog('[Maxpool] Ignored a rollback notice with no reload open.');
        } else if (msg?.type === MSG_RELEASE) {
          // Baton release: stop accepting NEW (keep in-flight), retire keep-alive
          // sockets with Connection: close, stop writing, flush once, drop TUI.
          await releaseBatonAndDrain();
        }
      } catch (err) {
        console.error(`[Maxpool] Worker message error: ${err.message}`);
        // A COLD worker that failed to listen / become primary has no baton to roll
        // back to — it would strand blank. Exit-75 so the supervisor respawns it
        // (closes the silent-non-primary hang class). A RELOAD worker mid-baton must
        // NOT exit (that kills the supervisor loop) — report MSG_FAILED so the
        // supervisor rolls back and the old worker stays primary (zero disruption).
        if (!isReloadWorker) { terminalHandedOff = true; process.exit(SERVER_RESTART_EXIT_CODE); }   // supervised: as above
        try { process.send({ type: MSG_FAILED, reason: err.message }); } catch { /* ignore */ }
      }
    });
    // Test seam (inert unless set): SIGUSR2 feeds the handler above a message, so a pty
    // test can drive its exit-75 paths for real. 'listen-no-handle' = MSG_LISTEN with no
    // socket; 'listen' = MSG_LISTEN with a handle, which a serving worker refuses
    // (ERR_SERVER_ALREADY_LISTEN) → the handler's error path.
    const ipcSignal = process.env.MAXPOOL_TEST_IPC_SIGNAL;
    if (ipcSignal === 'listen-no-handle' || ipcSignal === 'listen') {
      process.on('SIGUSR2', () => process.emit('message', { type: MSG_LISTEN }, ipcSignal === 'listen' ? {} : undefined));
    }
  } else {
    // Direct (non-TTY service) path: bind the port ourselves, exactly as before.
    const onListenError = err => handleServerListenError(err, host, port);
    server.once('error', onListenError);
    server.listen(port, host, () => {
      server.removeListener('error', onListenError);
      server.on('error', err => console.error(`[Maxpool] Server error: ${err.message}`));
      becomePrimary({ viaTakeover: false }).catch(err => console.error(`[Maxpool] ${err.message}`));
    });
  }

  process.on('SIGINT', () => shutdownGracefully('SIGINT'));
  process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
  // SIGHUP: in a terminal this means the controlling window hung up (closed) →
  // drain + exit cleanly so we never reload into a headless orphan that outlives
  // the terminal and squats the port. Headless/service mode keeps SIGHUP as the
  // conventional reload signal (baton under the supervisor, else exit-75).
  // A SIGHUP while the terminal is still open came from another program (`kill
  // -HUP`), not a closed window — ignore it rather than kill every session using
  // the pool. Re-check shortly after, in case the signal raced the terminal revoke.
  const hangupShutdown = () => shutdownGracefully('SIGHUP', { terminalClose: true });
  process.on('SIGHUP', () => {
    if (!isInteractiveTerminal()) return requestManagedRestart(true);
    if (!controllingTerminalAlive()) return hangupShutdown();
    console.log('[Maxpool] Ignored SIGHUP: this terminal is still open, so another program sent it (not a closed window). Maxpool keeps running — press r to restart it.');
    for (const ms of [500, 2000]) {
      setTimeout(() => { if (!draining && !controllingTerminalAlive()) hangupShutdown(); }, ms).unref?.();
    }
  });
}

function logPlainServerStart({ host, port, accounts, threshold, config }) {
  const sep = '='.repeat(60);
  console.log('');
  console.log(sep);
  console.log('  Maxpool Proxy');
  console.log(sep);
  console.log(`  Listen:     ${host}:${port}`);
  console.log(`  Accounts:   ${accounts.length}`);
  console.log(`  Threshold:  ${(threshold * 100).toFixed(0)}%`);
  console.log(`  Scheduler:  adaptive least-loaded`);
  console.log(`  Upstream:   ${config.upstream || 'https://api.anthropic.com'}`);
  console.log('');
  accounts.forEach((a, i) => {
    console.log(`  [${i + 1}] ${a.name} (${a.type})`);
  });
  console.log('');
  console.log('  Run Claude through proxy:  maxpool run');
  console.log('  Show env vars:             maxpool env');
  console.log(sep);
  console.log('');
}

// ── login ───────────────────────────────────────────────────

async function loginCommand() {
  if (args.includes('--codex') || args.includes('--chatgpt')) {
    await loginChatGPTCommand();
    return;
  }
  if (args.includes('--api')) {
    await loginApiCommand();
    return;
  }
  if (args.includes('--oauth')) {
    await loginOAuthCommand();
    return;
  }

  // Default to OAuth if not a TTY
  if (!process.stdout.isTTY) {
    await loginOAuthCommand();
    return;
  }

  // Interactive menu
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  console.log('Select login method:\n');
  console.log('  1. Claude subscription  (Pro, Max, Team, Enterprise)');
  console.log('  2. Anthropic API key    (Console API billing)');
  console.log('  3. ChatGPT subscription');
  console.log('');
  const choice = await new Promise(resolve => rl.question('Choice [1]: ', resolve));
  rl.close();

  switch (choice.trim() || '1') {
    case '1': await loginOAuthCommand(); break;
    case '2': await loginApiCommand(); break;
    case '3': await loginChatGPTCommand(); break;
    default:
      console.error(`Invalid choice: ${choice.trim()}`);
      process.exit(1);
  }
}

async function loginApiCommand() {
  const config = await loadOrCreateConfig();
  let name = argValue('--name');

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const apiKey = await new Promise(resolve => rl.question('Anthropic API key: ', resolve));
  rl.close();

  if (!apiKey.trim()) {
    console.error('No API key provided');
    process.exit(1);
  }

  if (!name) {
    const n = config.accounts.filter(a => a.name.startsWith('api-')).length + 1;
    name = `api-${n}`;
  }

  config.accounts.push({ name, type: 'apikey', apiKey: apiKey.trim() });
  await saveConfig(config);
  console.log(`Added API key account "${name}"`);
  console.log(`Saved to ${getConfigPath()}`);
}

async function chooseCliLoginPlan(config, localMatch) {
  const { usable, unresolved, error } = await resolveUsablePools(config.pools, async (names) => {
    const { resolveSecrets } = await import('./secret-resolver.js');
    return resolveSecrets(names);
  });
  const flags = { local: args.includes('--local'), cloud: args.includes('--cloud'), pool: argValue('--pool') };
  const isTTY = !!(process.stdin.isTTY && process.stdout.isTTY);
  const ask = async (q) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const a = await new Promise(resolve => rl.question(q, resolve));
    rl.close();
    return a;
  };
  const input = { usable, unresolved, error, localMatch, flags, isTTY };
  let plan = planCliLogin(input);
  if (plan.action === 'ask-fallback') {
    console.error(plan.message);
    input.fallbackAnswer = await ask('Save on this laptop instead? [y/N]: ');
    plan = planCliLogin(input);
  }
  if (plan.action === 'ask-pool') {
    usable.forEach((p, i) => console.error(`  ${i + 1}. ${p.name}`));
    input.poolAnswer = await ask(`Which team pool? [1-${usable.length}, default 1]: `);
    plan = planCliLogin(input);
  }
  if (plan.action === 'ask-target') {
    input.answer = await ask(`Add/update this account in the team pool "${plan.pool.name}" (recommended) or this laptop only? [T/l]: `);
    plan = planCliLogin(input);
  }
  return plan;
}

async function loginOAuthCommand() {
  const config = await loadOrCreateConfig();
  let name = argValue('--name');

  console.log('Starting OAuth login...');
  console.log('Note: this adds whatever account you are currently signed into at claude.ai —');
  console.log('there is no account picker. To add a DIFFERENT account, sign into THAT account at');
  console.log('claude.ai first (or use a logged-out / incognito browser window), then continue.');
  let creds;
  try {
    creds = await loginOAuth();
  } catch (err) {
    if (isLoginCancelled(err)) {
      console.error('Login cancelled.');
      process.exit(0);
    }
    console.error(`OAuth login failed: ${err.message}`);
    console.error('');
    console.error('Alternatives:');
    console.error('  maxpool login --api   Add an API key instead');
    process.exit(1);
  }

  // Cloud-aware: a linked team pool with a usable key may receive the login instead.
  // Profile FIRST (once): a local match must win over the cloud default.
  const profile = await fetchProfile(creds.accessToken);
  const claudeAccounts = config.accounts.filter(isClaudeOAuthAccount);
  const localMatch = (profile?.accountUuid && claudeAccounts.find(a => sameAccountIdentity(a, profile)))
    || (profile?.accountUuid && organizationUnknownMatch(claudeAccounts, profile))
    || (profile?.email && claudeAccounts.find(a => a.name === profile.email))
    || null;
  const plan = await chooseCliLoginPlan(config, localMatch);
  if (plan.action === 'fail') {
    console.error(plan.message);
    process.exit(1);
  }
  if (plan.action === 'local') {
    await upsertOAuthAccount(name, creds, profile);
    return;
  }

  const pool = plan.pool;
  if (!profile?.accountUuid) {
    // Without the uuid the server cannot match a re-authorization and would ADD a
    // duplicate row — the exact bug class v1.24.67 fixed on the server side. Abort.
    console.error(`Could not fetch the account profile (${profile?.error || 'no token'}) — the team pool needs the account id to add or re-authorize safely. NOTHING was saved on this laptop. Try again, or use --local.`);
    process.exit(1);
  }
  if (!name) name = profile?.email || `account-${Date.now().toString(36)}`;
  console.log(`Sending "${name}" to the team pool "${pool.name}"...`);
  const r = await sendLoginToPool({ url: pool.url, key: pool.key, name, profile, creds });
  if (r.ok) {
    console.log(`Done: "${r.name || name}" ${r.result === 'added' ? 'added to' : 're-authenticated in'} the team pool "${pool.name}". Nothing was saved on this laptop.`);
    return;
  }
  console.error(`${r.error}. NOTHING was saved on this laptop — not retried locally. Try again, or use --local to save here only.`);
  process.exit(1);
}

async function loginChatGPTCommand() {
  try {
    const config = await loadOrCreateConfig();
    const requestedName = argValue('--name')?.trim();
    const existing = requestedName && config.accounts.find(account => account.name === requestedName
      && account.provider === 'codex');
    const localPrior = !args.includes('--cloud') && !argValue('--pool') ? existing : null;
    const plan = await chooseCliLoginPlan(config, localPrior);
    if (plan.action === 'fail') throw new Error(plan.message);
    let prior = localPrior;
    if (plan.action === 'cloud') {
      const pool = plan.pool;
      const route = codexPoolEndpoint(pool.url, '/maxpool/chatgpt-login');
      route.searchParams.set('native', '1');
      if (requestedName) route.searchParams.set('name', requestedName);
      const result = await fetch(route, {
        headers: { 'x-api-key': pool.key }, redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
      if (result.status === 409) throw new Error('That account name is already used on the team pool. Choose a different name.');
      if (!result.ok) throw new Error('The team pool could not prepare Codex sign-in (HTTP ' + result.status + ').');
      const capabilities = await result.json();
      if (capabilities.nativeCodex !== true) throw new Error('Update the team pool to a MaxPool release that supports native Codex sign-in.');
      prior = capabilities.prior;
    }
    const { profile, creds } = await loginNativeCodex({ prior: prior?.codexAuth === 'native' ? prior : null });
    const catalog = await listNativeCodexModels(creds);
    if (!validCodexCatalog(catalog.models)) throw new Error('This Codex account returned no eligible models.');
    creds.codexModels = catalog.models;
    const requestedModel = argValue('--model');
    if (requestedModel && !creds.codexModels.some(model => model.slug === requestedModel)) {
      throw new Error('This Codex account does not list ' + requestedModel + '.');
    }
    if (requestedModel) creds.model = requestedModel;
    let name = (requestedName || profile.email || 'ChatGPT ' + profile.accountUuid.slice(0, 8))
      .replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
    if (plan.action === 'cloud') {
      if (config.accounts.some(account => sameAccountIdentity(account, profile))) {
        throw new Error('This Codex account already lives on this Mac. Reconnect it locally.');
      }
      const pool = plan.pool;
      const result = await sendLoginToPool({ url: pool.url, key: pool.key, name, profile, creds });
      if (!result.ok) throw new Error(result.error);
      console.log('Connected "' + result.name + '" to "' + pool.name + '".');
      return;
    }
    const { usable } = await resolveUsablePools(config.pools, async names => {
      const { resolveSecrets } = await import('./secret-resolver.js');
      return resolveSecrets(names);
    });
    const linkedAccounts = await Promise.all(usable.map(async pool => {
      const status = await fetchRemoteStatus(pool.url, pool.key, { timeoutMs: 5000 });
      const owned = status.ok && status.json?.accounts?.some(account => !account.remote && sameAccountIdentity(account, profile));
      return owned ? pool.name : null;
    }));
    const owningPool = linkedAccounts.find(Boolean);
    if (owningPool) throw new Error('This Codex account already lives in "' + owningPool + '". Reconnect it there.');
    await atomicConfigUpdate(disk => {
      const match = disk.accounts.find(account => sameAccountIdentity(account, profile));
      if (match) {
        Object.assign(match, creds);
        name = match.name;
        return;
      }
      const base = name;
      for (let suffix = 2; disk.accounts.some(account => account.name === name); suffix++) name = base + ' ' + suffix;
      disk.accounts.push({ name, type: 'oauth', provider: 'codex', priority: 30,
        accountUuid: profile.accountUuid, organizationUuid: profile.organizationUuid, ...creds });
    });
    console.log('Connected "' + name + '" on this Mac.');
  } catch (error) {
    console.error('ChatGPT sign-in failed. ' + error.message);
    process.exitCode = 1;
  }
}

// ── env ─────────────────────────────────────────────────────

async function envCommand() {
  const config = await loadOrCreateConfig();
  // A `pool shared` switch redirects this machine's client traffic at the team
  // pool; `env`/`run` must follow it or they'd keep hitting the local pool.
  const client = config.client?.mode === 'shared' && config.client?.sharedHost
    ? { host: config.client.sharedHost, key: config.client.sharedKey || '' }
    : { host: `${config.proxy.host || '127.0.0.1'}:${config.proxy.port}`, key: '' };
  console.log(`export ANTHROPIC_BASE_URL=http://${client.host}`);
  if (args.includes('--with-key')) {
    console.log(`export ANTHROPIC_API_KEY=${client.key || config.proxy.apiKey}`);
  }
}

// ── pool (client-side switch between local and shared pool) ─

/** `maxpool route [pool|direct|status]` — flip rc-gate routing LIVE (owner
 *  2026-11-01: "if there is a way to make the routing switch without having to
 *  restart the app, that would be amazing"). The gate re-reads the switch file
 *  per request (1s cache), so already-running Claude Code sessions change route
 *  instantly — no restart of anything. status shows what Claude Code routes
 *  through RIGHT NOW. */
async function routeCommand() {
  const { homedir } = await import('node:os');
  const { writeFile, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const file = join(homedir(), '.config', 'rc-gate-route');
  const arg = process.argv[3] || 'status';
  const readIt = async () => { try { return (await readFile(file, 'utf8')).trim() || 'pool'; } catch { return 'pool'; } };
  if (arg === 'pool' || arg === 'direct') {
    await writeFile(file, arg + '\n', { mode: 0o600 }).catch(async () => {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(homedir(), '.config'), { recursive: true });
      await writeFile(file, arg + '\n', { mode: 0o600 });
    });
    console.log(`Routing: ${arg === 'pool' ? 'through maxpool (all accounts, cloud + local)' : 'direct to Anthropic (pool bypassed)'} — takes effect on the next request, no restart needed`);
    return;
  }
  // status
  const mode = await readIt();
  const gateUp = await (async () => { try { await fetch('http://127.0.0.1:3457/', { signal: AbortSignal.timeout(1000) }).catch(() => {}); return true; } catch { return false; } })();
  console.log('Claude Code routes through: ' + (gateUp
    ? (mode === 'direct'
      ? 'rc-gate → DIRECT to Anthropic (pool bypassed)'
      : 'rc-gate → maxpool (local :3456, cloud accounts via the team tunnel)')
    : 'no rc-gate on :3457 — sessions use whatever ANTHROPIC_BASE_URL they started with'));
  console.log(`Switch file: ${file} = ${mode}`);
}

async function poolCommand() {
  const sub = args[1];
  const config = await loadOrCreateConfig();
  config.client = config.client || {};

  if (sub === 'shared') {
    const host = args[2];
    const key = args[3];
    if (!host || !key || key.startsWith('-')) {
      console.error('Usage: maxpool pool shared <host:port> <your-pool-key>');
      console.error('  e.g. maxpool pool shared maxpool.tail-scale.ts.net:3456 mp-personal-key');
      process.exit(1);
    }
    // atomicConfigUpdate, not load→save: a running local pool may rotate an OAuth
    // token in the same instant, and a whole-file save would undo that refresh.
    await atomicConfigUpdate(c => {
      c.client = { ...(c.client || {}), mode: 'shared', sharedHost: host, sharedKey: key };
    });
    console.log(`This machine now points at the SHARED pool: http://${host}`);
    console.log('Apply it in your shells (or restart terminals):');
    console.log(`  export ANTHROPIC_BASE_URL=http://${host}`);
    console.log(`  export ANTHROPIC_API_KEY=${key}`);
    console.log('rc-gate users: also set RC_GATE_MAXPOOL_HOST/PORT/KEY in the LaunchAgent and restart it.');
  } else if (sub === 'team') {
    // The onboarding command the team DMs should name (2026-11-02: `pool shared`
    // was mistakenly sent to teammates — it redirects the WHOLE machine at an
    // address that is only reachable through the tunnel, and adds no cloud rows).
    // This adds a pools[] link: the remote pool's accounts appear as extra rows
    // beside the local ones; duplicates auto-bench. With no args it operates on
    // the standard wireproxy tunnel (127.0.0.1:13456 → 10.7.0.1:3456).
    const url = args[2] || 'http://127.0.0.1:13456';
    const key = args[3];
    if (key && key.startsWith('-')) {
      console.error('Usage: maxpool pool team [url] <your-pool-key>');
      process.exit(1);
    }
    await atomicConfigUpdate(c => {
      c.pools = (c.pools || []).filter(p => p.name !== 'team');
      c.pools.push(key ? { name: 'team', url, key } : { name: 'team', url });
    });
    console.log(`Team pool linked: cloud accounts will appear as extra rows marked Cloud.`);
    console.log('Restart your local pool (maxpool restart, or quit and start again) to load them.');
    console.log('If a local account also exists in the cloud, the local copy pauses itself automatically.');
  } else if (sub === 'local') {
    await atomicConfigUpdate(c => {
      c.client = { ...(c.client || {}), mode: 'local' };
      delete c.client.sharedHost;
      delete c.client.sharedKey;
    });
    console.log(`This machine points at its OWN local pool: http://${config.proxy.host || '127.0.0.1'}:${config.proxy.port}`);
    console.log('Unset ANTHROPIC_BASE_URL/ANTHROPIC_API_KEY (or re-export the local ones) and restart terminals.');
  } else if (sub === 'status') {
    const mode = config.client?.mode || 'local';
    if (mode === 'shared') {
      console.log(`mode:    shared → http://${config.client.sharedHost}`);
    } else {
      console.log(`mode:    local  → http://${config.proxy.host || '127.0.0.1'}:${config.proxy.port}`);
    }
  } else {
    console.error('Usage: maxpool pool <team [url] <key> | shared <host:port> <key> | local | status>');
    process.exit(1);
  }
}

// ── run ─────────────────────────────────────────────────────

async function runCommand() {
  const config = await loadOrCreateConfig();

  // Everything after 'run' (skip -- separator if present)
  const claudeArgs = args.slice(1);
  if (claudeArgs[0] === '--') claudeArgs.shift();

  // Only set ANTHROPIC_BASE_URL — Claude Code keeps its own OAuth token
  // which the proxy accepts from localhost. Not setting ANTHROPIC_API_KEY
  // lets Claude Code stay in subscription mode (full model access).
  // Use spawnSync so the Node process blocks entirely — behaves like execvp.
  const shared = config.client?.mode === 'shared' && !!config.client?.sharedHost;
  const result = spawnSync('claude', claudeArgs, {
    stdio: 'inherit',
    env: {
      ...process.env,
      // Follows the `pool shared` switch like envCommand (client.mode 'shared'
      // redirects run-subcommand traffic at the team pool).
      ANTHROPIC_BASE_URL: shared
        ? `http://${config.client.sharedHost}`
        : `http://${config.proxy.host || '127.0.0.1'}:${config.proxy.port}`,
      // A shared pool trusts no address, so it needs the person's key; the local
      // pool keeps today's keyless subscription-mode behavior.
      ...(shared && config.client.sharedKey ? { ANTHROPIC_API_KEY: config.client.sharedKey } : {}),
    },
  });

  if (result.error) {
    if (result.error.code === 'ENOENT') {
      console.error('Claude Code not found in PATH. Install it first.');
    } else {
      console.error(`Failed to start claude: ${result.error.message}`);
    }
    process.exit(1);
  }

  process.exit(result.status ?? 1);
}

// ── status ──────────────────────────────────────────────────

async function statusCommand() {
  const config = await loadOrCreateConfig();
  const url = `http://${config.proxy.host || '127.0.0.1'}:${config.proxy.port}/maxpool/status`;

  try {
    const res = await fetch(url, { headers: { 'x-api-key': config.proxy.apiKey } });
    const data = await res.json();

    const routing = data.routing?.mode === 'preferred'
      ? `prefer ${data.routing.preferredAccount} with automatic failover`
      : 'automatic load balancing';
    console.log(`Routing:        ${routing}`);
    console.log(`Last selected:  ${data.currentAccount}`);
    for (const line of routingSettingsStatusLines(data)) console.log(line);
    console.log('');
    if (data.upstreamThrottle?.active || data.upstreamThrottle?.queued) {
      const state = data.upstreamThrottle.active
        ? data.upstreamThrottle.probeInFlight
          ? 'probing recovery'
          : `retry at ${data.upstreamThrottle.until}`
        : 'recovering';
      const queued = data.upstreamThrottle.queued || 0;
      const oldest = queued ? `, oldest ${formatDurationMs(data.upstreamThrottle.oldestQueuedMs)}` : '';
      console.log(`Anthropic:      temporarily throttled (${state}, queued ${queued}${oldest})\n`);
    }

    for (const line of efficiencyLines(data)) console.log(line);
    for (const line of perPersonSummaryLines(data)) console.log(line);
    for (const line of vendorUploadLines(data.vendorUploads)) console.log(line);

    for (const acct of data.accounts) {
      // A benched duplicate exports quota: null (its local numbers are stale by design —
      // the cloud owns the live ones). {} keeps every quota read below safe.
      const q = acct.quota || {};
      const current = acct.name === data.currentAccount ? ' *' : '';

      console.log(`  ${acct.name} (${acct.type})${current}`);
      // Use the manager's quota verdict, not the percentage (Anthropic can still
      // allow requests at 100%). A snapshot can outlive its weekly reset.
      const weekCurrent = acct.quota && !(q.unified7dReset && Date.now() >= q.unified7dReset);
      const anthropicOAuth = acct.type === 'oauth' && (acct.provider ?? 'anthropic') === 'anthropic';
      const weeklyExhausted = weekCurrent && (anthropicOAuth && acct.weekly?.rawState != null
        ? !acct.refreshDead && acct.weekly.rawState === 'exhausted'
        // Other accounts and older servers retain their throttle-only display rule.
        : acct.type !== 'provider' && acct.status === 'throttled' && q.unified7d >= 1);
      const shownStatus = (acct.status === 'active' || acct.status === 'throttled') && weeklyExhausted
        ? 'exhausted' : acct.status;
      console.log(`    Status:   ${acct.enabled === false ? 'disabled' : shownStatus}`);
      console.log(`    Load:     current ${acct.load?.current?.inFlight || 0}/${acct.load?.current?.activeWeight || 0} weight, 15m ${formatLoadWindow(acct.load?.last15m)}, 1h ${formatLoadWindow(acct.load?.last1h)}`);
      if (acct.quotaSource === 'cloud-mirror') {
        console.log('    Quota:    from team pool (this local copy is benched)');
      }
      for (const line of perPersonAccountLines(acct.perPerson)) console.log(line);
      // Cloud rows merge server-side: cache + served from the serving pool's export
      // (team-wide on that account), bounced from this pool's own refusals on it.
      const eff = acct.load?.last1h?.efficiency;
      const team = acct.remote && acct.teamEfficiency?.last1h ? ' (team)' : '';
      if (eff && (eff.served || eff.bounced)) console.log(`    Cache:    ${pctOrDash(eff.hit)} over 1h${team}, ${eff.served || 0} served, ${eff.bounced || 0} bounced`);

      if (acct.type === 'provider') {
        const last = acct.lastStatus ? `${acct.lastStatus} in ${formatDurationMs(acct.lastResponseMs)}` : '-';
        console.log(`    Active:   ${acct.inFlight}    OK: ${acct.completedRequests}    Failed: ${acct.failedRequests}`);
        console.log(`    Last:     ${last}`);
        if (q.genericLimit != null && q.genericRemaining != null) {
          const used = q.genericLimit - q.genericRemaining;
          const reset = q.genericReset ? `    Reset: ${new Date(q.genericReset).toISOString()}` : '';
          console.log(`    Limit:    ${used}/${q.genericLimit} used${reset}`);
        }
      } else if (q.unified5h != null || q.unified7d != null) {
        const ses = q.unified5h != null ? (q.unified5h * 100).toFixed(1) + '%' : '-';
        const wk = q.unified7d != null ? (q.unified7d * 100).toFixed(1) + '%' : '-';
        console.log(`    Session:  ${ses} used    Weekly: ${wk} used`);
      } else {
        const tok = q.tokensLimit ? ((1 - q.tokensRemaining / q.tokensLimit) * 100).toFixed(1) + '%' : '-';
        const req = q.requestsLimit ? ((1 - q.requestsRemaining / q.requestsLimit) * 100).toFixed(1) + '%' : '-';
        console.log(`    Tokens:   ${tok} used    Requests: ${req} used`);
      }

      // Full prompt (input + cache read + cache write) + output, provider-native; paid =
      // cache write + uncached input (audit 2026-11-17, finding 3). Older servers book
      // uncached input only and carry no paid figure — then Total reads as before.
      const paidTok = acct.usage.totalPaidTokens;
      console.log(`    Total:    ${acct.usage.totalInputTokens + acct.usage.totalOutputTokens} tokens${paidTok != null ? ` (paid ${paidTok})` : ''}, ${acct.usage.totalRequests} requests`);
      if (acct.rateLimitedUntil) console.log(`    Throttled until: ${acct.rateLimitedUntil}`);
      console.log('');
    }
  } catch {
    console.error(`Cannot connect to proxy at ${config.proxy.host || '127.0.0.1'}:${config.proxy.port}`);
    console.error('Is the server running? Start with: maxpool server');
    process.exit(1);
  }
}

// ── per-person ──────────────────────────────────────────────

/** The key this machine's CLI reads its own pool's status with: the admin key, else (a
 *  team pool with named clients only) the first client's. */
function localStatusKey(config) {
  if (config.proxy?.apiKey) return config.proxy.apiKey;
  const c = (Array.isArray(config.proxy?.clients) ? config.proxy.clients : []).find(x => x && typeof x.key === 'string' && x.key);
  return c ? c.key : undefined;
}

async function fetchLocalStatus(config) {
  const url = `http://${config.proxy.host === '0.0.0.0' ? '127.0.0.1' : (config.proxy.host || '127.0.0.1')}:${config.proxy.port}/maxpool/status`;
  try {
    const key = localStatusKey(config);
    const res = await fetch(url, { headers: key ? { 'x-api-key': key } : {}, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch {
    return { ok: false, reason: 'not reachable' };
  }
}

/** `maxpool per-person [on|off]` (TUI-01). Sets THIS machine's per-person switch in its
 *  config — on a team pool's host, the team pool's switch for every client — through the
 *  same locked config write the TUI uses (only `enabled` changes; the rest of the block is
 *  kept), then waits for the running pool to apply it at its next config sync. No restart,
 *  no new endpoint: only someone on the host can change it. No argument prints the saved
 *  and running state, and each linked team pool's as it reports it. */
async function perPersonCommand() {
  const arg = String(args[1] || 'status').toLowerCase();
  const policy = SHARING_POLICIES.includes(arg) ? arg : null;
  const setsPolicy = policy != null || arg === 'none';   // none: back to the rules without a policy
  if (!['on', 'off', 'status'].includes(arg) && !setsPolicy) {
    console.error(`Usage: maxpool per-person [on|off] or maxpool per-person <${SHARING_POLICIES.join('|')}|none>`);
    process.exitCode = 1;
    return;
  }
  if (arg !== 'status') {
    // A policy also turns per-person routing on (Balance is the "no preference" policy).
    const fields = policy ? { policy, enabled: true } : setsPolicy ? { policy: null } : { enabled: arg === 'on' };
    await atomicConfigUpdate(disk => applySettingsChange(disk, { perPerson: fields }));
  }
  const config = await loadOrCreateConfig();
  const saved = perPersonSwitchOf(config.routing?.perPerson);
  console.log(`Saved:         Per-person routing ${saved ? 'on' : 'off'}`);
  const savedPolicy = sharingPolicyOf(config.routing?.perPerson);
  if (setsPolicy && !policy) console.log('Sharing:       No policy');
  if (savedPolicy) console.log(`Sharing:       ${SHARING_LABELS[savedPolicy]} — ${SHARING_HINTS[savedPolicy]}`);
  // The running pool reads the config at its next sync; wait one interval and a margin.
  const waitMs = arg === 'status' ? 0 : (config.sync?.accountsIntervalMs ?? 15_000) + 5_000;
  const deadline = Date.now() + waitMs;
  let live = await fetchLocalStatus(config);
  const runningPolicy = d => d?.perPerson?.settings?.policy ?? null;
  while (live.ok && (live.data?.perPerson?.enabled !== saved || (setsPolicy && runningPolicy(live.data) !== policy))
    && typeof live.data?.perPerson?.enabled === 'boolean' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250));
    live = await fetchLocalStatus(config);
  }
  if (!live.ok) {
    console.log(`Running pool:  ${live.reason} at ${config.proxy.host || '127.0.0.1'}:${config.proxy.port} (the saved setting applies when it starts)`);
    return;
  }
  const running = live.data?.perPerson?.enabled;
  if (typeof running !== 'boolean') {
    console.log('Running pool:  does not report per-person routing (an older version)');
  } else {
    console.log(`Running pool:  Per-person routing ${running ? 'on' : 'off'}${running === saved ? '' : ' (not applied yet)'}`);
    if (running !== saved && arg !== 'status') process.exitCode = 1;
    if (setsPolicy && runningPolicy(live.data) !== policy) {
      console.log('Running pool:  sharing policy not applied yet');
      process.exitCode = 1;
    }
  }
  for (const p of live.data?.pools || []) {
    const st = typeof p.perPerson?.enabled === 'boolean' ? `Per-person routing ${p.perPerson.enabled ? 'on' : 'off'}` : 'not reported';
    console.log(`Team pool ${cleanLabel(p.name)}: ${st} (set on its host)`);
  }
}

/** PP-8: the per-person block of `maxpool status` (the switch, the 7-day borrowed
 *  summary, hand-set owners that name no client, each team pool's switch). Empty for an
 *  older worker whose status carries no per-person block, so its output is unchanged. */
function perPersonSummaryLines(data) {
  const pp = data?.perPerson;
  const out = [];
  if (pp && typeof pp === 'object' && typeof pp.enabled === 'boolean') {
    out.push(`Per-person routing ${pp.enabled ? 'on' : 'off'}`);
    if (SHARING_POLICIES.includes(pp.policy)) out.push(`  Sharing:      ${SHARING_LABELS[pp.policy]} — ${SHARING_HINTS[pp.policy]}`);
    const w = pp.last7d;
    if (w && typeof w === 'object') {
      const n = (k) => Number(w[k]) || 0;
      const pins = [n('explicitPinBorrowed') && `${n('explicitPinBorrowed')} pinned`, n('legacyPinBorrowed') && `${n('legacyPinBorrowed')} by an older Mac`].filter(Boolean);
      out.push(`  Last 7 days:  ${n('served')} served, ${n('borrowed')} borrowed${pins.length ? ` (also ${pins.join(', ')})` : ''}, ${n('returnHome')} returned home`);
    }
    for (const b of Array.isArray(pp.unresolvedOwners) ? pp.unresolvedOwners : []) {
      const hint = b.near ? ` (a client is named ${cleanLabel(b.near)}; names must match exactly)` : ' (no client has this name)';
      out.push(`  Owner not found: ${cleanLabel(b.account)} is assigned to ${cleanLabel(b.assignedTo)}${hint}; ${b.exclusive ? 'off for everyone until corrected' : 'no owner until corrected'}`);
    }
  }
  for (const p of Array.isArray(data?.pools) ? data.pools : []) {
    if (!p || !('perPerson' in p)) continue;
    const st = typeof p.perPerson?.enabled === 'boolean' ? `Per-person routing ${p.perPerson.enabled ? 'on' : 'off'}` : 'per-person routing not reported';
    out.push(`  Team pool ${cleanLabel(p.name)}: ${st}`);
  }
  if (out.length) out.push('');
  return out;
}

/** PP-8: one account's assignment and recent people, when its status carries them. */
function perPersonAccountLines(pp) {
  if (!pp || typeof pp !== 'object') return [];
  const out = [];
  if (pp.assignedTo) {
    const notes = [pp.ownerUnresolved && 'owner not found', (pp.exclusiveEffective ?? pp.exclusive) && 'exclusive', pp.setByHand && 'set by hand'].filter(Boolean);
    out.push(`    Assigned: ${cleanLabel(pp.assignedTo)}${notes.length ? ` (${notes.join(', ')})` : ''}`);
  } else {
    out.push('    Assigned: nobody');
  }
  const used = Array.isArray(pp.usedBy) ? pp.usedBy.filter(u => u && typeof u.person === 'string') : [];
  if (used.length) out.push(`    Used by:  ${used.map(u => `${cleanLabel(u.person)}${u.borrowed ? ' (borrowed)' : ''}`).join(', ')} in the last 10 min`);
  const pe = pp.people;
  if (pe && typeof pe === 'object') out.push(`    People:   ${Number(pe.m10) || 0} in 10 min, ${Number(pe.h5) || 0} in 5h, ${Number(pe.d7) || 0} in 7 days`);
  return out;
}

// ── accounts ────────────────────────────────────────────────

async function accountsCommand() {
  const config = await loadOrCreateConfig();
  const verbose = args.includes('-v') || args.includes('--verbose');

  if (config.accounts.length === 0) {
    console.log('No accounts configured.');
    console.log('Add one with: maxpool login (browser) or maxpool login --api');
    return;
  }

  // Refresh expired tokens before fetching profiles
  let configDirty = false;
  await Promise.all(config.accounts.map(async (a) => {
    if (a.type !== 'oauth' || a.provider === 'codex' || !a.refreshToken) return;
    if (!isTokenExpiringSoon(a.expiresAt)) return;
    try {
      const newTokens = await refreshAccessToken(a.refreshToken);
      a.accessToken = newTokens.accessToken;
      a.refreshToken = newTokens.refreshToken;
      a.expiresAt = newTokens.expiresAt;
      configDirty = true;
    } catch {
      // refresh failed — fetchProfile will report the specific error
    }
  }));
  if (configDirty) await saveConfig(config);

  // Fetch profiles in parallel for all OAuth accounts
  const profiles = await Promise.all(
    config.accounts.map(a =>
      a.type === 'oauth' && a.provider !== 'codex' && a.accessToken ? fetchProfile(a.accessToken) : null
    )
  );

  // Deduplicate by user + organization — keep the last (most recently added) entry
  const seen = new Map();
  let removed = 0;
  for (let i = config.accounts.length - 1; i >= 0; i--) {
    const a = config.accounts[i];
    const uuid = profiles[i]?.accountUuid || a.accountUuid;
    const org = profiles[i]?.organizationUuid || a.organizationUuid || '';
    const identity = uuid ? `${uuid}/${org}` : null;
    if (identity) {
      if (seen.has(identity)) {
        config.accounts.splice(i, 1);
        profiles.splice(i, 1);
        removed++;
      } else {
        seen.set(identity, i);
        // Update stored UUIDs and name from profile. Two organizations of one user
        // share the email, so the name is only taken when no other account has it.
        if (profiles[i] && !profiles[i].error) {
          a.accountUuid = profiles[i].accountUuid;
          a.organizationUuid = profiles[i].organizationUuid;
          const email = profiles[i].email;
          if (email && !config.accounts.some((other, j) => j !== i && other.name === email)) a.name = email;
        }
      }
    }
  }
  if (removed > 0) {
    await saveConfig(config);
    console.log(`Removed ${removed} duplicate account(s)\n`);
  }

  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];

    if (a.type === 'apikey') {
      console.log(`  [${i + 1}] ${a.name} (apikey)  ${a.apiKey?.slice(0, 15)}...`);
      continue;
    }

    // OAuth account
    const hasProfile = p && !p.error;
    const tier = hasProfile ? (p.hasClaudeMax ? 'Max' : p.hasClaudePro ? 'Pro' : 'subscription') : null;
    const status = hasProfile ? `Claude ${tier}` : `unknown (${p?.error || 'no token'})`;
    const src = a.source ? `, ${a.source}` : '';
    console.log(`  [${i + 1}] ${a.name} (${status}${src})`);
    if (hasProfile && p.email && p.email !== a.name) console.log(`       Email: ${p.email}`);
    if (hasProfile && p.orgName) console.log(`       Org:   ${p.orgName}`);
    if (verbose && a.expiresAt) {
      const remaining = a.expiresAt - Date.now();
      if (remaining <= 0) {
        console.log(`       Token: expired`);
      } else {
        const mins = Math.floor(remaining / 60000);
        const hrs = Math.floor(mins / 60);
        const expiry = hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
        console.log(`       Token: expires in ${expiry}`);
      }
    }
  }
}

// ── api ─────────────────────────────────────────────────────

async function apiCommand() {
  const config = await loadOrCreateConfig();
  const path = args[1];

  if (!path) {
    console.error('Usage: maxpool api <path> [--account NAME] [--method POST] [--data JSON]');
    console.error('Example: maxpool api /api/oauth/claude_cli/roles');
    process.exit(1);
  }

  // Find account to use
  const accountName = argValue('--account');
  const method = (argValue('--method') || 'GET').toUpperCase();
  const data = argValue('--data');

  const accounts = await resolveAccounts(config);
  let account;
  if (accountName) {
    account = accounts.find(a => a.name === accountName);
    if (!account) { console.error(`Account "${accountName}" not found`); process.exit(1); }
  } else {
    account = accounts.find(a => a.type === 'oauth') || accounts[0];
    if (!account) { console.error('No accounts configured'); process.exit(1); }
  }

  const credential = account.accessToken || account.apiKey;
  const isOAuth = account.type === 'oauth';
  const upstream = config.upstream || 'https://api.anthropic.com';
  const url = path.startsWith('http') ? path : `${upstream}${path}`;

  const headers = isOAuth
    ? { 'Authorization': `Bearer ${credential}` }
    : { 'x-api-key': credential };

  const fetchOpts = { method, headers };
  if (data) {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = data;
  }

  const res = await fetch(url, fetchOpts);

  // Print response headers to stderr
  console.error(`${res.status} ${res.statusText}`);
  for (const [k, v] of res.headers.entries()) {
    console.error(`  ${k}: ${v}`);
  }
  console.error('');

  // Print body to stdout
  const body = await res.text();
  try {
    console.log(JSON.stringify(JSON.parse(body), null, 2));
  } catch {
    console.log(body);
  }
}

// ── remove ──────────────────────────────────────────────────

async function removeCommand() {
  const config = await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: maxpool remove <account-name>');
    process.exit(1);
  }

  const idx = config.accounts.findIndex(a => a.name === name);
  if (idx < 0) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  config.accounts.splice(idx, 1);
  await saveConfig(config);
  console.log(`Removed account "${name}"`);
}

// Resolve an account by exact name, else by 1-based index. Returns -1 if none.
function resolveAccountIndex(accounts, target) {
  let idx = accounts.findIndex(a => a.name === target);
  if (idx < 0 && /^\d+$/.test(String(target))) idx = Number(target) - 1;
  return idx >= 0 && idx < accounts.length ? idx : -1;
}

async function renameCommand() {
  const config = await loadOrCreateConfig();
  const target = args[1];
  const newName = args[2];

  if (!target || !newName) {
    console.error('Usage: maxpool rename <account-name|number> <new-name>');
    process.exit(1);
  }

  const idx = resolveAccountIndex(config.accounts, target);
  if (idx < 0) {
    console.error(`Account "${target}" not found`);
    process.exit(1);
  }
  if (config.accounts.some((a, i) => i !== idx && a.name === newName)) {
    console.error(`An account named "${newName}" already exists`);
    process.exit(1);
  }

  const old = config.accounts[idx].name;
  config.accounts[idx].name = newName;
  // Keep manual-preference routing pointing at the renamed account.
  if (config.routing?.preferredAccount === old) config.routing.preferredAccount = newName;
  await saveConfig(config);
  console.log(`Renamed "${old}" → "${newName}"`);
  console.log('Restart maxpool to apply this to a running proxy (or rename live from the TUI: a → n).');
}

// ── help ────────────────────────────────────────────────────

function showHelp() {
  console.log(`Maxpool - Multi-account Claude proxy

Usage: maxpool [command] [options]

Commands:
  server              Start the proxy server (default)
  login               OAuth login via browser (adds the account you're signed into at claude.ai)
  login --api         Add an API key account
  login --codex       Connect a ChatGPT subscription [--cloud|--local] [--name <name>] [--model <model>]
  login --cloud|--local [--pool <name>]  Send the login to the linked team pool (default when one is configured) or keep it on this laptop
  env [--with-key]    Print env vars to use with Claude
  pool shared <host> <key>  Point this machine at a shared team pool
  pool local          Point this machine back at its own local pool
  pool status         Show which pool this machine points at
  session-cap         Arm, inspect, or disarm a local terminal request limit (session-cap for usage)
  run [-- args...]    Run Claude Code through the proxy
  status              Show proxy & account status (live)
  per-person [on|off|fixed|exclusive|last-resort|balance|none]
                      Show or set per-person routing and how accounts are shared, for this machine's pool
                      (on a team pool's host: for the whole team)
  accounts            List configured accounts
  remove <name>       Remove an account
  rename <name|#> <new>  Rename an account (by name or list number)
  api <path>          Call an API endpoint with account credentials
  help                Show this help

Options:
  --name NAME         Set account name (login)
  --log-to DIR        Log full requests/responses to DIR (server, one file per request)
  --with-key          Include proxy API key in maxpool env output

Env:
  MAXPOOL_TUI_COLD_RESTART=1   Reload (r) via a full cold restart instead of the
                               zero-downtime seamless handoff — a fallback if the
                               terminal ever misbehaves after a reload.

Config: ${getConfigPath()}
`);
}

// ── shared account upsert ────────────────────────────────────

async function upsertOAuthAccount(name, creds, profile) {
  const profileOk = profile && !profile.error;
  if (!profileOk) {
    console.error(`Warning: could not fetch account profile — ${profile?.error || 'no token'}`);
  }
  // Do the legacy profile reads before taking the write lock. Only carry an org
  // back to the exact Claude grant it was read from.
  const resolved = ((await loadConfig())?.accounts || []).filter(a => isClaudeOAuthAccount(a) && !a.organizationUuid);
  if (profileOk) await resolveOrganizations(resolved, profile.accountUuid);
  const { entry, index, uncertain } = await atomicConfigUpdate(disk => {
    const claudeAccounts = disk.accounts.filter(isClaudeOAuthAccount);
    for (const a of claudeAccounts) {
      if (a.organizationUuid) continue;
      const match = resolved.find(candidate => candidate.organizationUuid && candidate.name === a.name
        && sameUser(candidate, a) && candidate.accessToken === a.accessToken);
      if (match) a.organizationUuid = match.organizationUuid;
    }
    const uncertain = profileOk && !name ? organizationUnknownMatch(claudeAccounts, profile) : null;
    const { index, entry } = planClaudeOAuthLogin(disk.accounts, {
      creds, profile, name: name || uncertain?.name, source: 'login',
    }, disk.providers || []);
    if (index < 0) disk.accounts.push(entry);
    else disk.accounts[index] = entry;
    return { entry, index, uncertain };
  });
  if (uncertain) {
    console.log(`Same Claude user as "${entry.name}", and its organization could not be checked: re-authenticating it in place. To add this login as a second account, run again with --name <new name>.`);
  } else if (!name && profile?.email) {
    const tier = profile.hasClaudeMax ? 'Max' : profile.hasClaudePro ? 'Pro' : null;
    if (tier) console.log(`Detected Claude ${tier} account: ${profile.email}`);
  }
  console.log(`${index >= 0 ? 'Updated' : 'Added'} account "${entry.name}"`);
  console.log(`Saved to ${getConfigPath()}`);
}

// ── config sync helpers ─────────────────────────────────────

/**
 * Sync accounts from disk config: add new accounts and refresh credentials
 * for existing ones (handles re-imported OAuth tokens, rotated API keys, etc.).
 * Returns the number of new accounts added.
 *
 * `switchState` ({ applied }) is the per-person switch as memory last took it from the
 * disk; this sync moves it to what the disk says now (see routing.perPerson below).
 */
async function syncAccountsFromDisk(diskConfig, memConfig, accountManager, switchState) {
  let added = 0;
  for (const diskAcct of diskConfig.accounts) {
    const memIdx = findAccountConfigIndex(memConfig.accounts, diskAcct);
    // Per-person hand settings (accounts[].assignedTo / exclusive) follow the disk,
    // including their removal, whatever else this entry carries.
    if (memIdx >= 0) {
      const mem = memConfig.accounts[memIdx];
      for (const key of ['assignedTo', 'exclusive', 'locked']) {
        if (diskAcct[key] === undefined) delete mem[key]; else mem[key] = diskAcct[key];
      }
    }

    if (memIdx < 0) {
      // The normal enrollment path gives new owners distinct names. A hand-edited
      // collision must not turn a live account into another workspace.
      if (accountManager.accounts.some(a => a.name === diskAcct.name)) continue;
      // New account discovered on disk — add to running server
      memConfig.accounts.push(diskAcct);
      accountManager.addAccount(diskAcct);
      added++;
      console.log(`[Maxpool] Picked up new account "${diskAcct.name}" from config`);
      continue;
    }

    // Existing account — resolve fresh credentials from disk
    let freshCred = null;
    if (diskAcct.type === 'oauth' && diskAcct.accessToken) {
      freshCred = { accessToken: diskAcct.accessToken, refreshToken: diskAcct.refreshToken, expiresAt: diskAcct.expiresAt };
    } else if (diskAcct.type === 'apikey' && diskAcct.apiKey) {
      freshCred = { apiKey: diskAcct.apiKey };
    } else if (diskAcct.type === 'provider' && (diskAcct.authToken || diskAcct.apiKey)) {
      freshCred = { authToken: diskAcct.authToken || diskAcct.apiKey };
    }

    if (!freshCred) continue;

    // Find the corresponding AccountManager entry and update credentials
    const mgr = accountManager.accounts[findAccountConfigIndex(accountManager.accounts, diskAcct)];
    if (!mgr) continue;
    if (diskAcct.provider === 'codex') {
      mgr.oauthClientId = diskAcct.oauthClientId;
      mgr.codexAuth = diskAcct.codexAuth;
      mgr.codexAccountId = diskAcct.codexAccountId;
      mgr.codexModels = diskAcct.codexModels;
      mgr.autoRedeemReset = diskAcct.autoRedeemReset;
      mgr.model = diskAcct.model;
    }
    if (diskAcct.organizationUuid && !mgr.organizationUuid) mgr.organizationUuid = diskAcct.organizationUuid;
    const enabled = diskAcct.enabled !== false;
    if (mgr.enabled !== enabled) {
      accountManager.setAccountEnabled(mgr.index, enabled);
      console.log(`[Maxpool] ${enabled ? 'Enabled' : 'Disabled'} account "${mgr.name}" from config`);
    }
    // Propagate a hand-edited usage cap the same way as enabled (red-team: without
    // this a config-edit cap is stale until the next full reload).
    const diskCap = Number.isFinite(diskAcct.capUtilization) && diskAcct.capUtilization > 0 && diskAcct.capUtilization < 1
      ? diskAcct.capUtilization : null;
    // The MODE and the two per-account OVERRIDES ride along with the cap: a hand
    // edit to any of them must not sit stale until a restart (the staleness class
    // this whole block exists to fix). a hand-edited config that adds/changes a cap
    // without naming a mode gets the dynamic default, exactly as a fresh load would —
    // otherwise a hot edit would silently produce a capped account with no mode, whose
    // effective cap is the floor forever (a fixed cap wearing the new feature's name).
    // Same validation as boot (_capMode): a typo'd capMode must not fail open in
    // silence on the hot path either — the boot path logs, so this does too.
    if (diskCap != null && diskAcct.capMode != null && diskAcct.capMode !== 'fixed' && diskAcct.capMode !== 'dynamic') {
      console.log(`[Maxpool] Ignoring unknown capMode ${JSON.stringify(diskAcct.capMode)} for "${mgr.name}" on hot sync — expected "fixed" or "dynamic"; using dynamic`);
    }
    const diskMode = diskCap == null ? null : (diskAcct.capMode === 'fixed' ? 'fixed' : 'dynamic');
    if (mgr.capUtilization !== diskCap || mgr.capMode !== diskMode) {
      mgr.capUtilization = diskCap;
      mgr.capMode = diskMode;
      const dCeil = Number.isFinite(diskAcct.capCeiling) && diskAcct.capCeiling > 0 && diskAcct.capCeiling < 1 ? diskAcct.capCeiling : null;
      const dRamp = Number.isFinite(diskAcct.capRampStart) && diskAcct.capRampStart >= 0 && diskAcct.capRampStart < 1 ? diskAcct.capRampStart : null;
      mgr.capCeiling = dCeil;
      mgr.capRampStart = dRamp;
      console.log(`[Maxpool] Usage cap for "${mgr.name}" ${diskCap ? `set to ${Math.round(diskCap * 100)}% (${diskMode})` : 'removed'} from config`);
    }
    // The account's own 5-hour pause point (design 2.1), applied live like the cap: without
    // this a threshold set in the terminal would wait for a restart. Null = the pool's own.
    const diskThreshold = sessionThresholdOf(diskAcct);
    if ((mgr.sessionThreshold ?? null) !== (diskThreshold ?? null)) {
      mgr.sessionThreshold = diskThreshold ?? null;
      console.log(`[Maxpool] 5-hour pause point for "${mgr.name}" ${diskThreshold ? `set to ${Math.round(diskThreshold * 100)}%` : 'back to the pool default'} from config`);
    }
    if (freshCred.accessToken) freshCred = oauthTokensForDiskSync(mgr, freshCred);
    if (!mgr.accountUuid && diskAcct.accountUuid && freshCred.accessToken === mgr.credential
      && freshCred.refreshToken === mgr.refreshToken) mgr.accountUuid = diskAcct.accountUuid;
    memConfig.accounts[memIdx] = { ...memConfig.accounts[memIdx], ...diskAcct, ...(freshCred.accessToken ? freshCred : {}) };

    if (freshCred.accessToken) {
      const changed = mgr.credential !== freshCred.accessToken ||
        mgr.refreshToken !== freshCred.refreshToken;
      if (changed) {
        accountManager.updateAccountTokens(mgr.index, freshCred, { persist: false });
        console.log(`[Maxpool] Refreshed credentials for "${mgr.name}"`);
      }
    } else if (freshCred.apiKey && mgr.credential !== freshCred.apiKey) {
      mgr.credential = freshCred.apiKey;
      if (mgr.status === 'error') mgr.status = 'active';
      console.log(`[Maxpool] Updated API key for "${mgr.name}"`);
    } else if (freshCred.authToken && mgr.credential !== freshCred.authToken) {
      mgr.credential = freshCred.authToken;
      if (mgr.status === 'error') mgr.status = 'active';
      console.log(`[Maxpool] Updated provider token for "${mgr.name}"`);
    }
    accountManager.bindWaitingCapacityName(mgr.name);
  }
  // The terminal reads private registry paths from memory, not from link status.
  if (diskConfig.ui?.subscriptionRegistries !== undefined || memConfig.ui?.subscriptionRegistries !== undefined) {
    memConfig.ui = { ...memConfig.ui, subscriptionRegistries: diskConfig.ui?.subscriptionRegistries };
  }
  // So a hand edit switches request compression off, or on, within one sync, no restart.
  memConfig.requestCompression = diskConfig.requestCompression;
  // routing.perPerson and routing.limits follow the disk, presence and absence alike
  // (routingFromDisk): a hand edit, or the block's removal, applies within one sync, no
  // restart — except a per-person toggle still on its way to disk.
  memConfig.routing = routingFromDisk(diskConfig.routing, memConfig.routing, switchState);
  const preferredApplied = accountManager.setRoutingMode(
    memConfig.routing.mode,
    memConfig.routing.preferredAccount,
    memConfig.routing.pinExpiresAt,
  );
  if (memConfig.routing.mode === 'preferred' && !preferredApplied) {
    memConfig.routing = { ...memConfig.routing, mode: 'automatic', preferredAccount: null };
  }

  // Config PROVIDERS (GLM/Kimi) sync too. Without this a provider added to config —
  // by the TUI or by hand — stayed invisible until a full restart, because this
  // function only ever walked `accounts`. Reported 2026-08-10: a new GLM key was in
  // GCP and in config and served ZERO requests.
  if (Array.isArray(diskConfig.providers)) {
    const before = JSON.stringify(memConfig.providers || []);
    const after = JSON.stringify(diskConfig.providers);
    if (before !== after) {
      try {
        const { resolveSecrets, providerTokenFromEntry } = await import('./secret-resolver.js');
        const names = diskConfig.providers.filter(p => p.secretName).map(p => p.secretName);
        const resolved = await resolveSecrets(names);
        const entries = diskConfig.providers.map(p => ({
          ...p,
          token: providerTokenFromEntry(p, resolved),
        }));
        accountManager.loadConfigProviders(entries);
        for (const p of diskConfig.providers) {
          const a = accountManager.accounts.find(a => a.name === p.name);
          if (a && p.secretName) a.secretName = p.secretName;
        }
        memConfig.providers = diskConfig.providers;
        const ok = entries.filter(e => e.token).length;
        console.log(`[Maxpool] Config providers re-synced from disk: ${ok} active`);
        added += Math.max(0, entries.length - JSON.parse(before).length);
      } catch (err) {
        console.error(`[Maxpool] Provider re-sync failed: ${err.message}`);
      }
    }
  }

  // A hand-set assignedTo must name a client exactly (PP-2): validated after every sync.
  accountManager.perPerson?.checkOwners?.();
  return added;
}

// ── helpers ─────────────────────────────────────────────────

function argValue(flag) {
  const i = args.indexOf(flag);
  return (i >= 0 && args[i + 1]) ? args[i + 1] : null;
}

function handleServerListenError(err, host, port) {
  let lines;
  if (err.code === 'EADDRINUSE') {
    lines = [
      `[Maxpool] ${host}:${port} is already in use.`,
      'Another Maxpool proxy may already be running.',
      'Check the existing server with: maxpool status',
      'Dashboard: maxpool (attaches to the running service)',
      `Find the listener with: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
    ];
  } else if (err.code === 'EACCES') {
    lines = [
      `[Maxpool] Permission denied while listening on ${host}:${port}.`,
      'Choose a non-privileged port in the Maxpool config.',
    ];
  } else {
    lines = [`[Maxpool] Failed to listen on ${host}:${port}: ${err.message}`];
  }
  // The supervisor's terminal may be non-blocking by now (a respawn's bind): print
  // synchronously, or the reason is dropped at exit.
  printFatal(lines);
  process.exit(1);
}

function formatDurationMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.floor(sec / 60)}m${String(Math.round(sec % 60)).padStart(2, '0')}s`;
}

// A function declaration, not a const: commands dispatch before later consts initialise.
function pctOrDash(x) { return x == null ? '—' : `${Math.round(x * 100)}%`; }

/** `maxpool status` Efficiency block. The server merges every row once (mirror rows:
 *  cache + served from the serving pool's export, bounces / waits / moves / latency from
 *  this pool's own events) — the same figures the TUI Cache line shows. With nothing
 *  served or bounced in the window, rates read '—', never a measured-looking 0. */
function efficiencyLines(data, key = 'last15m') {
  const accts = data.accounts || [];
  const overall = data.efficiency?.[key];
  if (!overall) return [];
  const day = data.efficiency?.last24h;
  const groups = [['claude', 'Claude'], ['glm', 'GLM']];
  if (overall.codex || day?.codex) groups.push(['codex', 'Codex']);
  const families = groups.map(([provider, label]) => ({
    provider, label, block: overall[provider] || combineEfficiency([], provider),
  }));
  const sum = field => families.reduce((total, { block }) => total + (block[field] || 0), 0);
  const by = (field, key) => families.reduce((total, { block }) => total + (block[field]?.[key] || 0), 0);
  const served = sum('served');
  const cause = key => by('movedByCause', key);
  const why = key => by('movedByWhy', key);
  const cache = families.map(({ provider, label, block }) => {
    const miss = (block.missTokens / 1e6).toFixed(1);
    const writes = provider === 'claude' && block.writeShare != null
      ? ` · writes ${pctOrDash(block.writeShare)} of cost (quota-burn proxy, not money)` : '';
    return `${label} ${pctOrDash(block.hit)} (miss ${miss}M tok${writes})`;
  }).join(' · ');
  const cache24h = day ? families.map(({ provider, label }) => {
    const summary = day[provider];
    const hit = summary?.hit != null && summary.served >= 20 ? `${pctOrDash(summary.hit)} (${summary.served} served)` : '—';
    return `${label} ${hit}`;
  }).join(' · ') : '—';
  const anyData = served + sum('bounced') > 0;
  const n = (x) => (anyData ? String(x) : '—');
  const failed = accts.reduce((t, a) => t + (a.load?.[key]?.failed || 0), 0);
  const linkDrops = accts.reduce((t, a) => t + (a.load?.[key]?.linkFailed || 0), 0);
  const co = data.clientOutcomes?.[key];
  const s = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);
  return [
    `Efficiency (${key === 'last1h' ? '1h' : '15m'}):`,
    `  Cache:        ${cache}`,
    `  24h cache:    ${cache24h}`,
    `  Moves:        ${served ? `${Math.round(sum('moved') * 100 / served)}/100 served` : '—'} (cross-family ${n(sum('movedCross'))} · same-family ${n(sum('movedSame'))} · why: outscored ${n(why('outscored'))} · hold-ceiling ${n(why('holdCeiling'))} · released ${n(why('released'))} · other ${n(why('other'))})`,
    `  Move causes:  busy ${n(cause('busy'))} · balance ${n(cause('balance'))} · wall ${n(cause('wall'))} · link ${n(cause('link'))} · other ${n(cause('other'))}`,
    `  Bounced:      ${n(sum('bounced'))} (refused ${n(sum('refused'))}) · failed ${failed} · slow connections to cloud ${linkDrops}`,
    `  Busy waits:   ${n(sum('waited'))}${sum('waited') ? ` (avg ${s(sum('waitMs') / sum('waited'))})` : ''} · waited then moved ${n(sum('waitThenMoved'))} (busy-bounce waits only; queue holds show in first-byte p95)`,
    `  Client errors: ${co ? `${co.poolErrors + co.requestErrors} of ${co.total} (pool ${co.poolErrors} · request ${co.requestErrors})` : '—'}`,
    `  First byte:   p50 ${s(overall.e2eP50)} · p95 ${s(overall.e2eP95)} (this pool's clients, waits included)`,
    '',
  ];
}

function formatLoadWindow(load = {}) {
  const avg = load.avgMs != null ? ` avg ${formatDurationMs(load.avgMs)}` : '';
  const failed = load.failed ? `, ${load.failed} failed` : '';
  const linkFailed = load.linkFailed ? `, ${load.linkFailed} slow connection${load.linkFailed === 1 ? '' : 's'} to cloud` : '';
  return `${load.requests || 0} req${avg}${failed}${linkFailed}`;
}
