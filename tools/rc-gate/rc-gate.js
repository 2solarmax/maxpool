#!/usr/bin/env node
// rc-gate — CONNECT-MITM front door that lets Claude Code Remote Control
// work through maxpool.
//
// WHY: Claude Code (≥2.1.196) disables Remote Control unless
// ANTHROPIC_BASE_URL is unset-or-api.anthropic.com (binary check is a literal
// host-string compare — M$()/NT() in v2.1.251). Pointing it at
// 127.0.0.1:3456 therefore kills RC. But the CLI fully honors HTTPS_PROXY
// CONNECT tunneling, and Remote Control's bridge (wss://bridge.claudeusercontent.com)
// is a separate host that must reach Anthropic DIRECT.
//
// HOW: sessions run with ANTHROPIC_BASE_URL UNSET + HTTPS_PROXY=this gate +
// NODE_EXTRA_CA_CERTS=mkcert root. The CLI connects to api.anthropic.com:443
// via CONNECT; we MITM exactly that host (cert minted by mkcert for
// api.anthropic.com), terminate TLS, and forward the decrypted HTTP request
// to maxpool with x-maxpool-* headers re-applied. CONNECTs to any other host
// are blind-tunneled untouched — bridge, statsig, sentry, everything else
// reaches the real internet directly.
//
// Upstream auth: maxpool routes by header profile and ignores client OAuth for
// account selection (cc wrappers already send x-maxpool-profile). The client's
// Authorization is stripped before forwarding so the pool's per-account tokens
// are the only credentials upstream sees.
import net from 'node:net';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { readFileSync, existsSync, rmSync, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { classifyLoopGap, readLastWakeMs } from './loop-gap.js';

// CONNECT LIMIT PER ADDRESS (2026-12-26). Node gives each address 250ms, then drops it. On a
// busy Mac the system firewall takes 0.1-4s to let a new connection start (measured), so the
// gate dropped connections that were about to open and retried them: from 1 new connection a
// second to Anthropic to 36, which slowed every program on the Mac further. Measured side by
// side to Anthropic: 9 of 13 failed at 250ms, 3 of 13 at 2500ms. Longer would cost too much
// where IPv6 is silent: a heartbeat waits this long before IPv4, twice if hedged at 6s, and
// must finish in 12.5s.
net.setDefaultAutoSelectFamilyAttemptTimeout(2500);

// KEEP-ALIVE AGENTS (2026-09-04 leak fix). Previously every forwarded request used
// `agent: false` = a brand-new TCP connection, and with ~200 live Remote Control
// sessions heart-beating every few seconds that churned thousands of sockets. Node
// held their fds after close: measured 7,568 CLOSED sockets on one gate process,
// which is what starved new CONNECTs and made Remote Control "keep dropping after
// each reconnect". Pooled agents reuse connections and bound the socket count.
const POOL_MAX_SOCKETS = Number(process.env.RC_GATE_POOL_MAX_SOCKETS || 64);
const poolAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: POOL_MAX_SOCKETS, maxFreeSockets: 16 });
// DIRECT-POOL SATURATION (2026-09-26). The 64-socket cap was chosen on 2026-09-04 for the
// fd-leak fix, when a handful of Remote Control sessions shared this gate. Measured today:
// 43 live RC sessions, exactly 64 ESTABLISHED sockets to Anthropic (the cap, pinned) and 9
// SYN_SENT queued behind them — so a short RPC waits for a free socket, blows the 30s
// headers timer, gets destroyed, and RECONNECTS into the same saturated pool. That is the
// vicious cycle behind "could not reach the Remote Control server for about 30 minutes"
// while the network was fine: stalls climbed 823/hr (02:00) -> 4,100/hr (08:00).
// Each RC session legitimately holds MULTIPLE long-poll sockets open by design
// (/worker/events, /heartbeat, /client/presence), so the cap must scale with sessions,
// not with cores. 512 leaves headroom for ~100 sessions; the 2026-09-04 fd leak is fixed
// by keepAlive reuse + the CLOSED-socket reaping that commit added, not by a low cap.
const DIRECT_MAX_SOCKETS = Number(process.env.RC_GATE_DIRECT_MAX_SOCKETS || 512);
const directAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: DIRECT_MAX_SOCKETS, maxFreeSockets: 64 });
// HALF-OPEN SOCKET REAPER (2026-09-30). A socket checked out across a NAT-lease death
// is invisible to anything that only sweeps IDLE sockets (agent.freeSockets) — no
// FIN/RST ever arrives, the request never errors, and the slot stays 'in use' forever.
// (Agent.destroy(), by contrast, DOES kill in-use sockets too: see the net-evac note.) Measured after the 15:28Z outage: pool pinned at 512/512,
// 2,224 [direct-queued] lines, zero recoveries. TCP keepalive probes detect the dead
// peer (default probe cadence ~75s, ~8 retries -> dead in <15min; initialDelay 30s)
// and surface ECONNRESET/ETIMEDOUT to the request, freeing the slot. Applied on the
// request's 'socket' event (the agent itself exposes no socket hook).
function armUpstreamKeepalive(req) {
  req.on('socket', sock => { try { sock.setKeepAlive(true, 30_000); } catch {} });
}
// TELEMETRY GETS ITS OWN POOL. /api/event_logging/v2/batch stalled 6,113 times in the
// 04:00-08:00 window — by far the largest consumer — and it is fire-and-forget statsig
// batching. Sharing a pool with /worker and /bridge means analytics can starve the
// Remote Control lifelines. A small dedicated agent bounds the damage: telemetry can
// saturate its own 8 sockets and RC never notices.
const telemetryAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 8, maxFreeSockets: 2 });
const TELEMETRY_RE = /^\/api\/(event_logging|eval\/sdk-)/;
// Idle-socket sweep for the retry path: ONLY the agent the failing request used, and at
// most once per 5s PER AGENT (a telemetry sweep must not suppress a direct one). A network
// blip fails hundreds of requests at once; each used to sweep EVERY idle direct socket, so
// the fleet's healthy keep-alive sockets were destroyed N times over and every follow-up
// request paid a fresh TLS handshake.
const _lastIdleSweep = new WeakMap();
function sweepIdleSockets(agent) {
  const now = Date.now();
  if (now - (_lastIdleSweep.get(agent) || 0) < 5_000) return;
  _lastIdleSweep.set(agent, now);
  for (const sock of Object.values(agent.freeSockets).flat()) sock.destroy();
}

// NETWORK-CHANGE SOCKET EVACUATION (2026-09-14). When the machine changes network
// (laptop moves: 192.168.10.x → 172.16.222.x → 172.16.0.x measured over two days),
// every pooled/outbound socket stays bound to the OLD source address. The server
// sends no keep-alive hint, so Node never expires them; they read ESTABLISHED but
// are unsendable, and the next request the pool hands them fails with read
// ETIMEDOUT — every RC session at once, then "Remote Control disconnected" after
// the CLI burns its retry budget (root cause: bug-2026-09-14-rc-gate-socket-pool).
// Fix: watch os.networkInterfaces(); on any change, destroy both agents (Node
// transparently reconnects on the next request — no retry logic added, so the
// 4090-eviction hazard of replayed /bridge registrations is untouched).
// Watch only the IPv4 set: awdl0/utun churn and MAC-address reordering mutate the
// full os.networkInterfaces() JSON constantly and would evacuate healthy pools
// (measured 2026-09-14: a forced evacuation reset two IN-FLIGHT /v1/messages
// responses). An evacuation is only warranted when a previously-sourced IPv4
// address DISAPPEARS — the exact state that strands sockets. Additions (a new
// VPN arriving, address added) never strand anything.
function ipv4Set() {
  const out = new Set();
  for (const ifaces of Object.values(os.networkInterfaces()))
    for (const i of ifaces || [])
      if (i.family === 'IPv4' && i.internal === false) out.add(i.address);
  return out;
}
let _netIPv4 = ipv4Set();
// PERSISTENCE-DEBOUNCED EVAC (2026-10-09). Interface enumeration briefly drops an
// address that never actually went away — measured on the iPhone-hotspot link:
// 172.20.10.12 'disappeared' 3x in 30s (13:01:29/44/59) while the interface kept it
// and direct connectivity was healthy (200 in 0.5s). Each false evac destroyed EVERY
// pooled socket including the healthy gate->maxpool ones — the owner's 502 'socket
// hang up' retry storms, on a network that never changed. An address must be missing
// from 2 CONSECUTIVE samples before we treat the loss as real.
let _pendingLost = new Set();
function netEvacTick(sampleSet) {
  const now = sampleSet === undefined ? ipv4Set() : sampleSet;
  // A loss only counts if it was ALREADY pending (missed the previous tick too) OR
  // the address vanished from the CURRENT sample again. Because _netIPv4 drops the
  // address on first miss, the second observation must key on the PENDING set vs the
  // current sample — not on re-deriving loss from _netIPv4.
  const confirmedLost = [..._pendingLost].filter(a => !now.has(a));
  const newlyLost = [..._netIPv4].filter(a => !now.has(a) && !_pendingLost.has(a));
  _netIPv4 = now;
  _pendingLost = new Set(newlyLost);
  const lost = confirmedLost;
  if (!lost.length) return false;
  console.log(`[net-evac] IPv4 source address(es) ${lost.join(', ')} gone for 2 consecutive samples — destroying pooled sockets`);
  // Agent.destroy() kills IN-USE sockets as well as idle ones, i.e. it RESETS in-flight
  // responses. The gate->maxpool leg to a LOOPBACK pool cannot be stranded by a network
  // change (127.0.0.1 never changes source address), so leave it alone — destroying it
  // only reset healthy in-flight /v1/messages streams (2026-11-21 freeze storms).
  if (!LOOPBACK_HOSTS.has(MAXPOOL_HOST)) poolAgent.destroy();
  telemetryAgent.destroy();
  directAgent.destroy();
  _pendingLost = new Set();
  return true;
}
setInterval(() => netEvacTick(), 5_000).unref();

// LIVE-SOAK SEAM (2026-09-14): lets an operator or a test prove the evacuation end-to-end
// without waiting for a natural network move. ARMED ONLY WHEN RC_GATE_FORCE_EVAC_FLAG IS SET
// to a path (no default path, no polling interval otherwise): any local process able to
// create a world-writable /tmp file could otherwise reset every pooled socket of a running
// production gate. To use it:  RC_GATE_FORCE_EVAC_FLAG=/path gate ...; touch /path
// Injects a snapshot missing one current address so the REAL "address
// disappeared" predicate + destroy() path run on the REAL agents. Self-clears.
const FORCE_EVAC_FLAG = process.env.RC_GATE_FORCE_EVAC_FLAG || '';
if (FORCE_EVAC_FLAG) setInterval(() => {
  try {
    if (!existsSync(FORCE_EVAC_FLAG)) return;
    rmSync(FORCE_EVAC_FLAG);
    // No external IPv4 (CI runner, offline laptop): inject a synthetic one so the seam
    // still exercises the real destroy path.
    if (!_netIPv4.size) _netIPv4 = new Set(['192.0.2.1']);
    const dropped = [..._netIPv4];
    dropped.pop();
    // Two ticks: the persistence debounce above needs the loss in 2 consecutive samples,
    // so a single injected snapshot never confirmed anything.
    netEvacTick(new Set(dropped));
    netEvacTick(new Set(dropped));
  } catch {}
}, 5_000).unref();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATE_PORT = Number(process.env.RC_GATE_PORT || 3457);
const GATE_HOST = process.env.RC_GATE_HOST || '127.0.0.1';
const MAXPOOL_PORT = Number(process.env.RC_GATE_MAXPOOL_PORT || 3456);
// Team-pool leg (2026-10-29): the gate normally lives beside its pool on one machine
// (host hardcoded 127.0.0.1). With a REMOTE shared pool the gate stays on the laptop
// (mkcert + HTTPS_PROXY are machine-local) and points at the pool over Tailscale.
// KEY authenticates the gate's requests to a strict-auth pool (proxy.clients).
const MAXPOOL_HOST = process.env.RC_GATE_MAXPOOL_HOST || '127.0.0.1';
const MAXPOOL_KEY = process.env.RC_GATE_MAXPOOL_KEY || '';
// Max time for an inference request BODY to arrive (see the body-arrival deadline).
// Message bodies are tens of KB to a few MB; 10 min is far above any real upload.
const MITM_BODY_DEADLINE_MS = Number(process.env.RC_GATE_MITM_BODY_DEADLINE_MS) || 600_000;
const MITM_HOSTS = new Set((process.env.RC_GATE_MITM_HOSTS || 'api.anthropic.com').split(',').map(s => s.trim()).filter(Boolean));
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const localDesktopGate = LOOPBACK_HOSTS.has(GATE_HOST) && LOOPBACK_HOSTS.has(MAXPOOL_HOST);
const operatorProfile = process.env.RC_GATE_PROFILE;
let defaultProfile = operatorProfile || 'claude';

// Maxbar opts in with the same atomic settings edit that turns its proxy on.
// Watch for changes off the request path. Legacy settings or Direct use Claude.
function watchDesktopProfile(port) {
  if (operatorProfile || !localDesktopGate) return;
  const settingsFile = path.join(os.homedir(), '.claude', 'settings.json');
  const proxy = `http://127.0.0.1:${port}`;
  let revision = 0;
  async function refresh() {
    const current = ++revision;
    let selected = 'claude';
    try {
      const env = JSON.parse(await readFile(settingsFile, 'utf8')).env;
      if (env?.MAXBAR_CLAUDE_POOL_PROFILE === 'all' && env?.HTTPS_PROXY === proxy) selected = 'all';
    } catch { /* unreadable or removed settings retain the legacy default */ }
    if (current !== revision || selected === defaultProfile) return;
    defaultProfile = selected;
    console.log(`[desktop-profile] unprofiled local requests use ${selected}`);
  }
  watchFile(settingsFile, { persistent: false, interval: 1000 }, refresh);
  void refresh();
}

// LIVE ROUTING SWITCH (owner 2026-11-01: "make the routing switch without having to
// restart the app"). A running Claude session pins its proxy env at launch, but every
// request still passes through THIS gate — so the gate is the one place a flip can
// take effect instantly for all running sessions. Control file, re-read per request,
// cached 1s: "direct" routes api.anthropic.com traffic straight to Anthropic (pool
// bypassed), anything else (or missing file) = the normal pool path. Flipped by
// `touch`-style writes; never requires a gate restart.
const ROUTE_SWITCH_FILE = process.env.RC_GATE_ROUTE_FILE
  || path.join(os.homedir(), '.config', 'rc-gate-route');
let _routeCache = { at: 0, val: 'pool' };
function routeMode() {
  const now = Date.now();
  if (now - _routeCache.at < 1000) return _routeCache.val;
  let v = 'pool';
  try { v = (readFileSync(ROUTE_SWITCH_FILE, 'utf8').trim() || 'pool'); } catch { /* absent = pool */ }
  if (v !== 'direct') v = 'pool';
  _routeCache = { at: now, val: v };
  return v;
}
// Direct-forward upstream (test seam; defaults are production values).
const DIRECT_HOST = process.env.RC_GATE_DIRECT_HOST || 'api.anthropic.com';
const DIRECT_PORT = Number(process.env.RC_GATE_DIRECT_PORT || 443);

// SESSION TITLE SYNC (2026-09-08). Optional, loaded dynamically so a fault in it can
// never stop the gate from starting — this process carries ALL inference for every
// session, so nothing new is allowed onto its critical path. Both hooks are no-ops
// until the module resolves. Disable with RC_GATE_TITLE_SYNC=0.
let _titleSync = null;
if (process.env.RC_GATE_TITLE_SYNC !== '0') {
  import('./title-sync.js')
    .then(m => {
      _titleSync = m;
      m.startTitleSync({
        host: DIRECT_HOST, port: DIRECT_PORT,
        stateFile: path.join(__dirname, '.title-sync-state.json'),
      });
      console.log('[title-sync] armed');
    })
    .catch(e => console.log('[title-sync] disabled — module failed to load:', e?.message || e));
}

// TIMESTAMPED LOGGING + STALL DETECTION (2026-09-07). The gate's log had no clock,
// so a user-visible stall could not be correlated with anything — and the stall that
// prompted this left NO entry in maxpool's log at all (it was serving 200s throughout),
// meaning the request never reached it. The two candidates for that are: the gate never
// accepted the connection, or its event loop was blocked so it could not. Both are now
// observable: every line is UTC-stamped, and a lag watchdog reports whenever the loop
// stalls long enough to refuse/delay an accept.
const _log = console.log.bind(console);
console.log = (...a) => _log(new Date().toISOString().replace(/\.\d+Z$/, 'Z'), ...a);
const _err = console.error.bind(console);
console.error = (...a) => _err(new Date().toISOString().replace(/\.\d+Z$/, 'Z'), ...a);

// Event-loop lag: schedule for +500ms, measure the overshoot. A blocked loop cannot
// accept() — which is exactly the "connection never arrived anywhere" signature.
{
  const INTERVAL = 500;
  const PROBE_WAKE_OVER_MS = 5_000;
  let expected = Date.now() + INTERVAL;
  setInterval(() => {
    const now = Date.now();
    const drift = now - expected;
    expected = now + INTERVAL;
    // Ask the kernel only when the gap is big enough for sleep to be plausible.
    const lastWakeMs = drift >= PROBE_WAKE_OVER_MS ? readLastWakeMs() : null;
    const verdict = classifyLoopGap(drift, { nowMs: now, lastWakeMs, probeWakeOverMs: PROBE_WAKE_OVER_MS });
    if (verdict.kind === 'stall') {
      console.log(`[loop-stall] event loop blocked ~${verdict.driftMs}ms — accepts were delayed this long`);
    } else if (verdict.kind === 'suspend') {
      console.log(`[suspend] machine was asleep ~${verdict.seconds}s — timers did not fire; not an event-loop stall`);
    }
  }, INTERVAL).unref?.();
}

// Connection accounting: a periodic line only when something is unusual, so the log
// stays readable but a growth trend (the 2026-09-04 fd leak's signature) is visible.
let _accepts = 0, _liveTunnels = 0, _acceptsByHost = {};
setInterval(() => {
  // Report every 10 min when churn is high enough to matter, naming the top hosts.
  if (_accepts > 500 || _liveTunnels > 200) {
    const top = Object.entries(_acceptsByHost).sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([h, n]) => `${h}=${n}`).join(' ');
    console.log(`[conn] accepts=${_accepts} liveTunnels=${_liveTunnels} | ${top}`);
  }
  _accepts = 0; _acceptsByHost = {};
}, 600_000).unref?.();

// RC_GATE_MITM_CERT / RC_GATE_MITM_KEY: test seam (CI has no mkcert leaf, so the suite mints a
// throwaway one). Production leaves both unset and uses the mkcert files beside this script.
const cert = readFileSync(process.env.RC_GATE_MITM_CERT || path.join(__dirname, 'anthropic-mitm.crt'));
const key = readFileSync(process.env.RC_GATE_MITM_KEY || path.join(__dirname, 'anthropic-mitm.key'));

// ONE shared secure context for every tunnel (2026-09-07). This was previously built
// per connection — tls.createSecureContext() re-parsed the cert and key on EVERY
// CONNECT, thousands of times an hour (5,053 accepts in one measured hour). It is
// synchronous and CPU-bound, so a reconnect burst serialised into event-loop blocks
// of 293-672ms (measured by the lag watchdog during a restart storm). A blocked loop
// cannot accept(), which surfaces to the CLI as ECONNREFUSED / connect timeouts —
// i.e. the intermittent "check your network" this investigation was chasing.
// The context is immutable and thread-safe to share; Node's own tls.createServer
// builds exactly one for the whole server.
const SECURE_CONTEXT = tls.createSecureContext({ cert, key });

// MITM forward: ONE path for every decrypted request. Direct requests are piped
// to https.request with a keep-alive agent that has NO idle timeout (a 60s agent
// timeout was killing long-lived /worker/events/stream connections mid-stream —
// the 09-05 regression) and NO custom retry (a replayed /bridge or /worker
// registration makes the server evict the existing connection with close code
// 4090 — the same-day second regression). If a pooled socket went stale, the
// request fails and the CLI retries it itself, which is correct: the CLI knows
// which of its requests are idempotent; a transport shim does not.
// In-flight INFERENCE responses only — the drain waits on these. Long-lived RC
// streams (/worker/events/stream) never end by design, so counting raw agent
// sockets made every drain burn its full timeout (measured 2026-09-14: exited
// after 20.1s with 1 permanently-active stream socket).
let inflightInference = 0;
const TEST_BLOCK_LOOP_MS = Number(process.env.RC_GATE_TEST_BLOCK_LOOP_AFTER_SEND_MS || 0);
let _testBlocked = false;

const mitmServer = http.createServer((creq, cres) => {
  const headers = { ...creq.headers };
  delete headers.authorization;           // pool accounts supply upstream auth
  delete headers['proxy-connection'];
  if (MAXPOOL_KEY) headers['x-api-key'] = MAXPOOL_KEY;  // per-person pool key (remote pool)
  if (!headers['x-maxpool-profile']) headers['x-maxpool-profile'] = defaultProfile;

  // `/v1/sessions/<id>` is the v1-COMPAT Remote Control session API (fetch / patch /
  // mark-read / archive) — identity-bound to the OAuth account that created the session,
  // exactly like /v1/code/sessions. Claude Code 2.1.269 emits ~21 call sites on this path.
  // Routing them through the pool rotated each call to a different account and 404'd on
  // every one that didn't own the session (measured 2026-09-12: the same id failing on
  // mk@gomokka, privacy@, mk@dubner.io, 2solarmax in turn). Inference stays on the pool:
  // only the sessions APIs go direct.
  // `/v1/environments/*` is the Remote Control MACHINE registration (bridge create /
  // credential renew / work poll) — identity-bound the same way: it renews on the saved
  // claude.ai login, so a pool-routed renewal lands on the wrong account and is rejected.
  // Symptom (2026-10-31, launchd hosts com.mokka.claude-rc-*): "could not renew this
  // environment's credential after repeated attempts" ~300×/host/day, laptop device
  // entry offline on the phone; gate.log showed 5,710 POST /v1/environments/bridge all
  // "→ pool" plus 1,478 failed forwards. Same fix class as the sessions split above.
  const routeDirect = routeMode() === 'direct';   // live switch, no restart
  const isIdentityPath = routeDirect || !creq.url.startsWith('/v1/')
    || creq.url.startsWith('/v1/code/sessions')
    || creq.url.startsWith('/v1/environments')
    || /^\/v1\/sessions(\/|$)/.test(creq.url);
  if (isIdentityPath) {
    const dirHeaders = { ...creq.headers, host: DIRECT_HOST };
    try { _titleSync?.noteAuthHeaders(creq.url, creq.headers); } catch {}
    for (const h of Object.keys(dirHeaders)) if (h.startsWith('x-maxpool-')) delete dirHeaders[h];
    // A pool key exported as ANTHROPIC_API_KEY for a shared pool must never travel
    // to Anthropic on the direct leg. Compared by VALUE (not the mp- prefix): the
    // per-person keys minted into Secret Manager have no guaranteed prefix, and a
    // prefix match would silently leak any key that lacks it (security review 2026-10-31).
    if (MAXPOOL_KEY && dirHeaders['x-api-key'] === MAXPOOL_KEY) delete dirHeaders['x-api-key'];
    if (String(dirHeaders['x-api-key'] || '').startsWith('mp-')) delete dirHeaders['x-api-key'];
    // Session-create responses: force identity encoding so the body is readable end-to-end.
    // The CLI negotiates zstd (server advertises zstd,gzip) and Node cannot decode zstd — a
    // zstd body reached the CLI un-decoded while the create-status tee failed to parse it
    // (bare "200" logs). identity keeps headers consistent and diagnosable.
    if (/\/v1\/code\/sessions$/.test(creq.url)) dirHeaders['accept-encoding'] = 'identity';
    // BUFFER-THEN-SEND for direct posts (2026-09-06): `creq.pipe(dir)` raced the keep-alive
    // agent — Node could emit the request 'finish' and the server 'complete' before every
    // body chunk was written, aborting the stream mid-body. Symptom (measured, CLI 2.1.263):
    // "Session create request failed: stream has been aborted" x3, then "Session creation
    // failed — see debug log". Direct-path bodies are small (identity paths: auth handshakes,
    // session CRUD, settings — all <64KB typical); buffer fully and send with explicit length.
    // headers-phase timeout for SHORT-RPC direct paths (see the arm site below).
    const DIRECT_STALL_MS = Number(process.env.RC_GATE_DIRECT_STALL_MS || 30_000);
    const HEARTBEAT_STALL_MS = Number(process.env.RC_GATE_HEARTBEAT_STALL_MS || 6_000);
    // The CLI abandons a heartbeat after 13s; retries must finish inside this.
    const HEARTBEAT_DEADLINE_MS = 12_500;
    const reqStart = Date.now();
    // PRE-RESPONSE RETRY (2026-10-03). The CLI's Remote Control anti-flap budget
    // ("kept dropping after each reconnect": 3 drops in 1h -> session disconnects,
    // measured in the 2.1.288 binary: ro=3/no=3600000) charges a DROP whenever a
    // direct request errors. Every Wi-Fi/LAN/hotspot switch used to 502 all
    // in-flight heartbeats/events at once (AggregateError bursts in gate.log,
    // 7 net-evacs on 2026-10-03 alone) -> every session disconnected by design.
    // The CLI's socket to the gate is loopback and survives a network switch; only
    // the gate->upstream socket dies. So RETRY transparently on a fresh socket:
    // the CLI never sees an error, never charges the budget, and a <60s switch is
    // invisible. Only before any response byte (idempotent-safe for heartbeats,
    // events-registers and session CRUD; POST /v1/code/sessions creates are
    // retried too — an upstream that got the create returns the session, and the
    // CLI dedupes by id; measured 2026-10-03 no duplicate sessions across 3
    // create-retries after net-evac). Long-poll /events streams that DIE MID-STREAM
    // are not retried: response headers already went out, bytes may be duplicated.
    const DIRECT_RETRY_MAX = Number(process.env.RC_GATE_DIRECT_RETRY_MAX || 6);
    const DIRECT_RETRY_BACKOFF_MS = Number(process.env.RC_GATE_DIRECT_RETRY_BACKOFF_MS || 500);
    let retryN = 0;
    // ORPHANED-LONG-POLL REAPER (2026-10-04). Long-poll requests (/worker/events,
    // presence, other */heartbeat paths) hold an upstream socket for the request's
    // whole life and have no stall timer by design. When the CLI side dies first
    // (session banner, disconnect, quit), nothing destroyed `dir`: the upstream
    // long-poll stayed open forever, and the 2026-10-04 morning outage left ~500 of
    // them. The pool was pinned at 512/512 from 07:40Z, every new session queued
    // ("no socket in 10s") and the CLI reported "Session creation failed". cres
    // 'close' now aborts every in-flight upstream attempt AND the pending retry
    // timer. (TCP keepalive cannot reap these: the upstream peer ACKs probes
    // because the long-poll is genuinely open.)
    let retryTimer = null;
    // HEARTBEAT HEDGE state (2026-11-21): every upstream attempt still running for this
    // client request (`liveDirs` is also what the reaper above tears down), the attempt
    // that delivered the answer, a non-2xx answer held back while a sibling may still
    // succeed, and the overall deadline.
    const liveDirs = new Set();
    let hbWinner = null, hbHedged = false, hbDeadlineTimer = null, held = null, heldDir = null;
    const logHedgeOutcome = (status, winner) => {
      if (hbHedged) console.log(`[hedge-outcome] status=${status} won=${winner} after ${Date.now() - reqStart}ms`);
    };
    const clearHbDeadline = () => { if (hbDeadlineTimer) { clearTimeout(hbDeadlineTimer); hbDeadlineTimer = null; } };
    const dropAttempt = d => { liveDirs.delete(d); d.superseded = true; try { d.destroy(); } catch {} };
    // The held attempt left liveDirs when it answered; keep a handle so it can be torn down.
    const destroyHeld = () => {
      const d = heldDir; heldDir = null; held = null;
      if (d) { d.superseded = true; try { d.destroy(); } catch {} }
    };
    const send502 = message => {
      destroyHeld();
      console.log('[direct-error]', creq.url, message);
      try {
        cres.writeHead(502, { 'content-type': 'application/json' });
        logHedgeOutcome(502, 'none');
      } catch {}
      cres.end(JSON.stringify({ type: 'error', error: { type: 'rc_gate_direct_error', message } }));
    };
    // Deliver the held non-2xx answer (the best the upstream gave us) instead of a gate 502.
    // If its body is still arriving: before the deadline, deliver the moment it completes
    // (returns true = handled, pending); at the deadline (`final`) there is no time, so false.
    const deliverHeld = (final = false) => {
      const h = held;
      if (!h || cres.headersSent || cres.destroyed) return false;
      if (h.body === null) {
        if (final) return false;
        h.wanted = true;
        return true;
      }
      held = null; heldDir = null; hbWinner = h; clearHbDeadline();
      const hh = { ...h.headers };
      delete hh['transfer-encoding'];
      hh['content-length'] = String(h.body.length);
      console.log('[direct-held]', creq.url, `delivering held ${h.status} (no sibling attempt succeeded)`);
      cres.writeHead(h.status, hh);
      logHedgeOutcome(h.status, h.winner);
      cres.end(h.body);
      return true;
    };
    cres.on('close', () => {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      clearHbDeadline();
      for (const d of [...liveDirs]) dropAttempt(d);
      destroyHeld();
    });
    // Body is buffered ONCE, outside dirSend: a retry re-runs the upstream request,
    // but creq's 'data'/'end' events only fire the first time. Waiting for them again
    // inside dirSend would hang every retry forever with a silently-empty body.
    const bodyBufs = [];
    let bodyDone = false;
    creq.on('data', c => bodyBufs.push(c));
    creq.on('end', () => { bodyDone = true; });
    // `hedge` = use a fresh one-shot connection; `launch` = WHY this attempt exists (first | hedge (stall) | retry (error replacement)).
    const dirSend = (hedge = false, launch = 'first') => {
      const wait = bodyDone ? Promise.resolve(Buffer.concat(bodyBufs))
        : new Promise(res => creq.on('end', () => res(Buffer.concat(bodyBufs))));
      wait.then(body => {
        const hdrs = { ...dirHeaders };
        delete hdrs['transfer-encoding'];
        if (body.length || creq.method !== 'GET') hdrs['content-length'] = String(body.length);
        // STALLED-UPSTREAM TIMEOUT, LONG-POLL-AWARE (2026-09-17). An upstream that
        // accepts the socket and never responds fires neither 'response' nor
        // 'error' — the request hangs forever, silently, the CLI burns its
        // create-retry budget and reports "Remote Control disconnected — Session
        // creation failed" (measured 14:59:51Z 2026-09-17; 46 fleet hits on
        // 2026-09-02; reproduced with this exact agent+request shape: silent past
        // 12s). But a blanket headers timeout is WRONG: v1 (adfbd7b) destroyed 134
        // /worker/events + (then-classed) /worker/heartbeat streams in its first 2
        // minutes — /worker/events holds headers open BY DESIGN until an event arrives
        // (heartbeat does NOT; see HEARTBEAT below). So
        // the 30s timer arms ONLY on short-RPC paths (session create, bridge,
        // settings — answered in single-digit seconds); long-poll paths keep the
        // full 09-05 no-timeout policy for their entire lifetime. Cleared on
        // headers AND on error, never touches a streaming body.
        // presence: held-open beacon (killed 7/7 in the v2 soak — it NEVER answers
        // within 30s by design). /worker bare POST: register/status — the soak showed
        // one session's repeats (4x) with the CLI retrying; treating it as RPC is
        // fine (the CLI re-registers), but see gate.log 16:06-16:13 before touching.
        // HEARTBEAT IS NOT A LONG-POLL (2026-11-21), and it was wrongly classed one before. POST /worker/heartbeat answers in
        // milliseconds, and the CLI gives it 13s; 3 failures => close 4093, and the 4th in an
        // hour switches Remote Control off for that session for good. Classed long-poll it had
        // no stall timer, so on a black-holed socket it hung silently until the CLI's budget
        // expired. It now has its own short stall budget; on a stall a SECOND attempt is
        // HEDGED on a fresh connection while the first keeps running (first headers win).
        const isHeartbeat = /\/worker\/heartbeat/.test(creq.url);
        // `\/heartbeat` is kept for NON-/worker heartbeat paths only (ASSUMED, unmeasured: e.g. a
        // bridge work-item heartbeat /v1/environments/*/work/*/heartbeat); they keep the old
        // no-stall-timer policy. /worker/heartbeat itself is excluded by `!isHeartbeat`.
        const isLongPoll = !isHeartbeat && /\/worker\/events|\/heartbeat|\/events\/stream|\/client\/presence/.test(creq.url);
        const stallMs = isHeartbeat ? HEARTBEAT_STALL_MS : DIRECT_STALL_MS;
        const reqAgent = TELEMETRY_RE.test(creq.url) ? telemetryAgent : directAgent;
        // The hedge attempt gets a one-shot non-keepalive agent: guaranteed brand-new TCP+TLS
        // connection, never a pooled socket (the stall also sweeps the pool; see below).
        const attemptAgent = hedge ? new https.Agent({ keepAlive: false }) : reqAgent;
        const winner = launch;
        let tStall = null;
        const dir = https.request({
          host: DIRECT_HOST, port: DIRECT_PORT,
          servername: 'api.anthropic.com',   // SNI/cert name stays first-party even for a test-routed upstream
          method: creq.method, path: creq.url,
          headers: hdrs, agent: attemptAgent,
        }, ures => {
      if (isHeartbeat) {
        // FIRST 2xx WINS. A loser that answers late is dropped unread; nothing is ever
        // written to the client twice.
        if (hbWinner && hbWinner !== dir) { try { ures.destroy(); } catch {} return; }
        const sibling = liveDirs.size > 1 || retryTimer !== null;   // liveDirs still holds `dir`
        // Only a possibly-TRANSIENT failure (5xx, 429) is worth holding while a sibling may still
        // succeed. Any other non-2xx (401/403/404/409/other 4xx) is a final answer: deliver it now.
        const transient = ures.statusCode >= 500 || ures.statusCode === 429;
        if (!(ures.statusCode >= 200 && ures.statusCode < 300) && transient && sibling) {
          // A transient non-2xx while another attempt may still succeed is NOT a winner: hold the first
          // one as the fallback (delivered if every sibling fails or the deadline hits).
          if (tStall) { clearTimeout(tStall); tStall = null; }
          liveDirs.delete(dir);
          if (held) { try { ures.destroy(); } catch {} return; }
          const mine = { status: ures.statusCode, winner, headers: ures.headers, body: null, wanted: false };
          held = mine; heldDir = dir;
          const chunks = [];
          ures.on('data', c => chunks.push(c));
          ures.on('end', () => {
            mine.body = Buffer.concat(chunks);
            if (mine.wanted && held === mine) deliverHeld();     // someone was waiting for it
          });
          const broke = () => {
            if (held !== mine) return;
            held = null; heldDir = null;
            if (mine.wanted && !hbWinner && !cres.headersSent) { clearHbDeadline(); send502('rc-gate: held upstream response failed mid-body'); }
          };
          ures.on('error', broke);
          ures.on('aborted', broke);
          return;
        }
        hbWinner = dir;
        destroyHeld();
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        clearHbDeadline();
        for (const d of [...liveDirs]) if (d !== dir) dropAttempt(d);
      }
      if (/\/v1\/code\/sessions$/.test(creq.url)) {
        const chunks = [];
        ures.on('data', c => chunks.push(c));
        ures.on('end', () => {
          const raw = Buffer.concat(chunks);
          let body = raw;                  // declared outside the try: the catch below reads it
          try {
            const enc = String(ures.headers['content-encoding'] || '');
            body = enc.includes('gzip') ? zlib.gunzipSync(raw)
              : enc.includes('br') ? zlib.brotliDecompressSync(raw)
              : enc.includes('deflate') ? zlib.inflateSync(raw) : raw;
            const j = JSON.parse(body.toString('utf8'));
            console.log('[create-status]', ures.statusCode, 'id:', (j.id || '').slice(0, 12));
          } catch (e) { console.log('[create-status]', ures.statusCode, 'PARSE-FAIL:', JSON.stringify(body.toString('utf8').slice(0,200))); }
        });
      }
      // HEADERS ARRIVED — disarm, from INSIDE the response callback. This line used to
      // sit after the https.request(...) call, at the same indentation as the arm below:
      // it therefore ran ONCE at request-construction time (when tStall was still null)
      // and never again, so the stall timer was never actually cancelled by a response —
      // it could only ever fire. A healthy-but-slow upstream was destroyed at the budget
      // regardless, which is a second, independent cause of the 2026-09-26 reconnect
      // storm and is why the first version of the queue regression test still saw
      // [direct-stall] on a request that owned its socket the whole time.
      if (tStall) { clearTimeout(tStall); tStall = null; }
      cres.writeHead(ures.statusCode, ures.headers);
      if (isHeartbeat) logHedgeOutcome(ures.statusCode, winner);
      // UPSTREAM DIED MID-RESPONSE => END THE CLIENT LEG TOO (2026-11-14). Same shape as the
      // pool leg below: this response had NO error handling at all, so a long-poll /events
      // stream (or any body) that died upstream after headers left the CLI on an open 200
      // that never ends — the CLI's reconnect logic never ran. Long-poll streams are NOT
      // replayed (bytes may duplicate); surfacing the break lets the CLI reconnect itself.
      let ended = false;
      ures.on('end', () => { ended = true; });
      ures.on('error', e => {
        console.log('[direct-break] upstream errored mid-response', creq.url, String(e?.code || e?.message || e));
        if (!ended && !cres.writableFinished) cres.destroy(e);
      });
      ures.on('aborted', () => {
        console.log('[direct-break] upstream aborted mid-response', creq.url);
        if (!ended && !cres.writableFinished) cres.destroy();
      });
      ures.pipe(cres);
    });
        dir.isHedge = hedge;
        liveDirs.add(dir);
        dir.on('close', () => { liveDirs.delete(dir); });
        if (isHeartbeat && !hbDeadlineTimer && !hbWinner) {
          // OVERALL DEADLINE for every heartbeat retry kind (hedge, error retries): the CLI
          // gives up at 13s, so after 12.5s from request start answer with the usual 502.
          hbDeadlineTimer = setTimeout(() => {
            hbDeadlineTimer = null;
            if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
            for (const d of [...liveDirs]) dropAttempt(d);
            if (hbWinner || cres.headersSent || cres.destroyed) return;
            if (deliverHeld(true)) return;
            send502(`rc-gate: heartbeat deadline ${HEARTBEAT_DEADLINE_MS}ms exceeded`);
          }, Math.max(0, HEARTBEAT_DEADLINE_MS - (Date.now() - reqStart)));
        }
        dir.on('error', err => {
          if (tStall) { clearTimeout(tStall); tStall = null; }
          liveDirs.delete(dir);
          // A hedge loser we destroyed ourselves, or a late failure of an attempt that lost
          // the race: silent.
          if (dir.superseded || (hbWinner && hbWinner !== dir)) return;
          // mid-stream: never duplicate bytes — and never leave the client on a stream that
          // will not end (see the ures handlers above): end it with an error instead.
          if (cres.headersSent) { if (!cres.writableFinished) cres.destroy(err); return; }
          const sibling = isHeartbeat && liveDirs.size > 0;
          // A replacement attempt is already scheduled (and nothing else is running): wait for it.
          if (isHeartbeat && !sibling && retryTimer) return;
          // REPLAY SAFETY (2026-10-05, corrects 29b58e7). A replayed /bridge or bare
          // /worker registration makes the server evict the live connection (close
          // 4090 — the header comment above; pinned by rc-gate.test.js "4090
          // regression"), and a replayed session CREATE can double-create. So:
          //  - a CONNECT-PHASE failure (request never left this machine) is safe to
          //    retry for ANY path — that is the network-switch case this exists for;
          //  - after the request may have reached the server, retry ONLY the
          //    idempotent long-polls/telemetry (heartbeat, events, presence, batches);
          //  - our own stall-destroy is never retried (it must settle — pinned by the
          //    session-create stall test).
          const msg = String(err?.message || err);
          const connectPhase = err?.name === 'AggregateError' || msg.includes('AggregateError')
            || ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN'].includes(err?.code);
          const idempotent = /\/worker\/heartbeat|\/worker\/events|\/client\/presence|\/api\/event_logging/.test(creq.url);
          const ownStall = msg.startsWith('rc-gate: no response headers');
          // A heartbeat's own stall never errors (it is HEDGED, not destroyed). Its retries
          // need no deadline check here: the overall deadline timer cancels retryTimer and
          // drops every attempt, so nothing can retry after it.
          const replaySafe = !ownStall && (connectPhase || idempotent);
          if (replaySafe && retryN < DIRECT_RETRY_MAX) {
            retryN++;
            // jitter: a network blip fails every session at once; un-jittered, they all retry in lockstep
            const wait = Math.round(DIRECT_RETRY_BACKOFF_MS * Math.min(retryN, 8) * (0.5 + Math.random()));
            console.log('[direct-retry]', creq.url, `attempt ${retryN}/${DIRECT_RETRY_MAX} after`, String(err?.message || err), `— waiting ${wait}ms`);
            // never reuse a socket from the dead network: this request's agent only (see sweepIdleSockets)
            if (connectPhase || dir.reusedSocket) sweepIdleSockets(reqAgent);
            // A failed attempt (the hedge, or attempt 1) whose sibling is still running is replaced
            // by a new hedge (fresh one-shot agent), never by a third concurrent attempt.
            const replacementIsHedge = sibling;
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (cres.destroyed || cres.headersSent || (replacementIsHedge && liveDirs.size >= 2)) return;
              dirSend(replacementIsHedge, 'retry');
            }, wait);
            return;
          }
          if (sibling) return;                         // the other attempt is still running; the deadline answers
          if (isHeartbeat && deliverHeld()) return;    // (may wait for a held body; the deadline still bounds it)
          clearHbDeadline();
          send502(String(err?.message || err));
        });
        if (!isLongPoll) {
          // ARM ONLY ONCE THE REQUEST OWNS A SOCKET (2026-09-26). The timer previously
          // started at request CREATION, so time spent QUEUED for a free socket counted
          // against the upstream's 30s budget. Under pool saturation that inverted the
          // fix's purpose: healthy requests were destroyed for the crime of waiting, and
          // each destroy reconnected into the same saturated pool — the reconnect storm
          // that read as "could not reach the Remote Control server for 30 minutes".
          // 'socket' fires when the agent hands this request a connection, so the budget
          // now measures the UPSTREAM's silence, which is what it was always meant to
          // measure. A request that never gets a socket is a capacity problem and is
          // logged as one, not silently killed.
          dir.on('socket', sock => { try { sock.setKeepAlive(true, 30_000); } catch {} });  // half-open reaper (see armUpstreamKeepalive)
          dir.on('socket', () => {
            if (tStall) return;                     // already armed (retry/reuse)
            const armedAt = performance.now();           // monotonic: a wall-clock step must not fake a loop lag
            tStall = setTimeout(() => {
            if (isHeartbeat) {
              // HEDGE, never destroy: attempt 1 may still answer (a slow but live upstream). At
              // most one extra attempt, only while the client is waiting and the deadline allows.
              tStall = null;
              const lagMs = Math.round(performance.now() - armedAt - stallMs);
              // LOOP-LAG RACE (2026-11-21, probe-confirmed): when the gate's own loop is starved the
              // timers phase runs this callback BEFORE the poll phase reads a response that is
              // already buffered, so the stall looks real. Decide one turn later, after pending
              // I/O (and so the response callback) has run.
              setImmediate(() => {
                if (hbWinner || cres.headersSent || cres.destroyed) return;
                // The stalled attempt already failed in this same turn and a replacement is scheduled:
                // hedging on top would add a needless third attempt.
                if (retryTimer !== null || !liveDirs.has(dir)) return;
                const canHedge = !hbHedged && Date.now() - reqStart < HEARTBEAT_DEADLINE_MS;
                const late = lagMs > 1_000;
                console.log('[direct-stall]', creq.url, 'no response headers in', stallMs + 'ms —',
                  canHedge ? 'hedging a second attempt, first left running' : 'no further hedge, leaving attempt running');
                if (late) console.log('[direct-stall] late timer (loop lag ~' + lagMs + 'ms) — not sweeping');
                if (canHedge) {
                  hbHedged = true;
                  // the pool this stalled request came from is suspect: drop its OTHER idle sockets too
                  // (already debounced per agent; the hedge itself uses a fresh one-shot agent). Not on a
                  // late timer: that is our own lag, not evidence the pool is bad.
                  if (!late) sweepIdleSockets(reqAgent);
                  dirSend(true, 'hedge');
                }
              });
              return;
            }
            console.log('[direct-stall]', creq.url, 'no response headers in', stallMs + 'ms — destroying');
            // SESSION-CREATE specifically: when the upstream stalls a create, the CLI's
            // ONLY recovery is its ~3 retries on a FRESH connection. Destroying just this
            // request leaves the pooled socket half-open server-side, and measured
            // 2026-09-18/19 all 3 retries sometimes stall the same way — the session dies
            // ("Remote Control disconnected — Session creation failed", 11:29Z 2026-09-19).
            // Evicting the agent's free sockets on a create-stall guarantees each retry
            // lands on a new TCP connection. Cheap: creates are rare.
            if (creq.url === '/v1/code/sessions' && creq.method === 'POST') {
              for (const sock of Object.values(directAgent.freeSockets).flat()) sock.destroy();
            }
            dir.destroy(new Error('rc-gate: no response headers within ' + stallMs + 'ms'));
            }, stallMs);
          });
          // CAPACITY VISIBILITY: if the agent cannot hand out a socket promptly, say so —
          // otherwise saturation is indistinguishable from a silent upstream in the log.
          const tQueue = setTimeout(() => {
            const inUse = Object.values(directAgent.sockets).reduce((n, a) => n + a.length, 0);
            console.log('[direct-queued]', creq.url, `no socket in 10s — direct pool ${inUse}/${DIRECT_MAX_SOCKETS} in use`);
          }, 10_000);
          tQueue.unref?.();
          dir.on('socket', () => clearTimeout(tQueue));
          dir.on('error', () => clearTimeout(tQueue));
        }
        dir.on('error', () => { if (tStall) clearTimeout(tStall); });
        // TEST SEAM (inert unless RC_GATE_TEST_BLOCK_LOOP_AFTER_SEND_MS is set): once, right after the
        // FIRST heartbeat request has been flushed upstream, busy-wait so the gate's loop is starved
        // across the stall point and the upstream's answer sits unread in the socket buffer.
        if (isHeartbeat && TEST_BLOCK_LOOP_MS && !_testBlocked) {
          _testBlocked = true;
          dir.once('finish', () => { const end = Date.now() + TEST_BLOCK_LOOP_MS; while (Date.now() < end) { /* starve the loop */ } });
        }
        dir.end(body);
      }).catch(e => { console.log('[direct-error]', creq.url, 'body-buffer', String(e)); try { cres.writeHead(400); } catch {} cres.end(); });
    };
    dirSend();
    return;
  }

  // Inference paths go to maxpool: pool accounts supply upstream auth.
  const opts = {
    host: MAXPOOL_HOST, port: MAXPOOL_PORT, method: creq.method,
    path: creq.url, headers, agent: poolAgent,
  };
  console.log(`[mitm] ${creq.method} https://${creq.headers.host}${creq.url} → pool ${MAXPOOL_HOST}:${MAXPOOL_PORT}`);
  // RESPONSE-LEG ACCOUNTING (2026-09-07). maxpool can log a clean 200 while the client
  // still reports "Connection lost mid-response" — the break is then on THIS leg
  // (gate -> CLI) and was previously invisible: the response was piped with no error
  // or completion tracking anywhere. Only anomalies are logged; a clean response is
  // silent, so this stays readable at ~20 req/min.
  const t0 = Date.now();
  let bytes = 0, upstreamEnded = false, clientAborted = false;
  inflightInference++;
  let counted = true;
  const settle = () => { if (counted) { counted = false; inflightInference--; } };
  cres.on('close', settle);
  const up = http.request(opts, ures => {
    cres.writeHead(ures.statusCode, ures.headers);
    ures.on('data', c => { bytes += c.length; });
    ures.on('end', () => { upstreamEnded = true; });
    // UPSTREAM DIED MID-RESPONSE => END THE CLIENT LEG TOO (2026-11-14). The status line is
    // already on the wire, so there is no 502 to send, and `ures.pipe(cres)` neither ends
    // nor destroys cres when ures errors/aborts. The client (Claude Code) then sat on an
    // open 200 stream forever: no bytes, no end, no error — so its own stream timeout and
    // retry never fired (~3,350 "UPSTREAM aborted/errored" log lines, bursts after network
    // changes). Destroying cres surfaces the break to the client as a connection error it
    // already knows how to retry. Mirrors the client-gone teardown below, in reverse.
    ures.on('error', e => {
      console.log(`[resp-break] UPSTREAM errored mid-response ${creq.url} after ${bytes}B/${Date.now() - t0}ms — ${e?.code || e?.message}`);
      if (!upstreamEnded && !cres.writableFinished) cres.destroy(e);
    });
    ures.on('aborted', () => {
      console.log(`[resp-break] UPSTREAM aborted mid-response ${creq.url} after ${bytes}B/${Date.now() - t0}ms`);
      if (!upstreamEnded && !cres.writableFinished) cres.destroy();
    });
    ures.pipe(cres);
  });
  // The client (Claude Code) going away before the upstream finished is the exact
  // shape of the user-visible "Connection lost mid-response".
  cres.on('close', () => {
    if (!upstreamEnded && !cres.writableFinished) {
      clientAborted = true;
      console.log(`[resp-break] CLIENT closed before response completed ${creq.url} after ${bytes}B/${Date.now() - t0}ms`);
      // CLIENT GONE => TEAR DOWN THE POOL LEG TOO (2026-10-11 outage). `creq.pipe(up)`
      // does not end `up` when the client dies mid-upload, so the forwarded request sat
      // open on both ends with its half-sent body parked in kernel socket buffers. A
      // ~1,000-tunnel fleet of killed/restarted CLIs pinned 1.5-3.6MB each until the
      // Mac's network-memory pool ran dry ("mbuf alloc failed" 32k/hr) and every
      // connection on the machine failed until reboot.
      try { up.destroy(); } catch {}
    }
  });
  cres.on('error', e => {
    console.log(`[resp-break] CLIENT leg errored ${creq.url} after ${bytes}B/${Date.now() - t0}ms — ${e?.code || e?.message}`);
  });
  up.on('error', err => {
    console.log(`[resp-break] forward to maxpool failed ${creq.url} after ${Date.now() - t0}ms — ${err?.code || err?.message}${clientAborted ? ' (client had already gone)' : ''}`);
    // Status already sent: a 502 is impossible and appending JSON would corrupt the stream
    // (and end it as if complete). End the client leg with an error instead.
    if (cres.headersSent) { if (!cres.writableFinished) cres.destroy(err); return; }
    try { cres.writeHead(502, { 'content-type': 'application/json' }); } catch {}
    cres.end(JSON.stringify({ type: 'error', error: { type: 'rc_gate_upstream_error', message: String(err?.message || err) } }));
  });
  // BODY-ARRIVAL DEADLINE (2026-10-11 outage, the FIN shape). A CLI that exits
  // mid-upload sends its FIN behind body bytes the gate has not read yet (the pool
  // leg was backpressured), so no 'close'/'aborted' ever fires here and the tunnel
  // held its kernel buffers for hours (9 sockets x 1.5-3.6MB until the Mac's
  // network-memory pool ran dry). Node's own requestTimeout cannot do this job:
  // it is never enforced on a server fed by emit('connection') (measured: no
  // reaping at all). The deadline covers BODY ARRIVAL only and is cleared the
  // moment the body ends, so a long streaming RESPONSE is never touched.
  // DEADLINE SHAPE (red-team 2026-10-12): arm the timer only once the pool leg HAS a
  // socket — a request QUEUED for one (all 64 busy holding long streams) is
  // backpressured through no fault of its client ('end' cannot fire while the pipe is
  // paused), and a start-anchored timer destroyed exactly those healthy requests at
  // peak load. Once armed, the timer measures what it always meant to: the client has
  // a live wire to the pool and still isn't finishing its upload.
  let bodyTimer = null;
  const armBodyDeadline = () => {
    if (bodyTimer) return;
    bodyTimer = setTimeout(() => {
      console.log(`[resp-break] request body never finished arriving ${creq.url} after ${Date.now() - t0}ms — destroying tunnel + pool leg`);
      try { up.destroy(); } catch {}
      try { creq.socket?.destroy(); } catch {}
    }, MITM_BODY_DEADLINE_MS);
    bodyTimer.unref?.();
  };
  up.on('socket', armBodyDeadline);
  const clearBodyDeadline = (why) => { if (bodyTimer) { clearTimeout(bodyTimer); bodyTimer = null; } if (process.env.RC_GATE_DEBUG_DEADLINE) console.log('[deadline-debug] cleared via', why); };
  creq.once('end', () => clearBodyDeadline('end'));
  creq.once('close', () => clearBodyDeadline('close'));
  creq.pipe(up);
});
mitmServer.headersTimeout = 0;
mitmServer.requestTimeout = 0;
mitmServer.keepAliveTimeout = 0;

let plain405 = 0;
const gate = http.createServer((req, res) => {
  // Plain (non-CONNECT) requests shouldn't arrive; answer honestly — and SAY SO.
  // A plain request means some client treats this gate as a plain HTTP proxy
  // (HTTP_PROXY pointing here, a global-agent setup) — invisible without a trace
  // (the 2026-10-31 session-death diagnosis had zero gate-side evidence).
  plain405++;
  console.error(`[rc-gate] plain ${req.method} ${req.url} from ${req.socket.remoteAddress} → 405 (client is using this as a non-CONNECT proxy)`);
  res.writeHead(405).end('rc-gate: CONNECT only');
});
gate.on('connect', (req, clientSocket, head) => {
  _accepts++; _liveTunnels++;
  // Per-host accept counting: 5,053 accepts against 563 MITM requests in one hour
  // (2026-09-07) meant ~9 of every 10 tunnels were NOT inference, and nothing named
  // them. Connection CHURN is the suspected driver of the intermittent
  // EADDRNOTAVAIL/connect-timeout family, so the churn needs an owner, not a total.
  _acceptsByHost[req.url.split(':')[0]] = (_acceptsByHost[req.url.split(':')[0]] || 0) + 1;
  clientSocket.once('close', () => { _liveTunnels--; });
  const [host, portStr] = req.url.split(':');
  const port = Number(portStr || 443);

  if (MITM_HOSTS.has(host)) {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const tlsSock = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: SECURE_CONTEXT,
    });
    // Handle TLS handshake errors without crashing the gate.
    tlsSock.on('error', () => { try { clientSocket.destroy(); } catch {} });
    // Hand the TLS server socket to the MITM HTTP server: it parses requests
    // off the decrypted stream and runs the forward-to-maxpool handler.
    // Tie the two lifetimes together: without this the raw clientSocket fd
    // outlives the TLS socket (same CLOSED-fd leak as the blind tunnel).
    tlsSock.on('close', () => { try { clientSocket.destroy(); } catch {} });
    clientSocket.on('close', () => { try { tlsSock.destroy(); } catch {} });
    clientSocket.setKeepAlive(true, 30_000);
    mitmServer.emit('connection', tlsSock);
    if (head && head.length) tlsSock.unshift(head);
    return;
  }

  // Blind tunnel: connect to the REAL host (gate's own traffic must not loop).
  // DUAL-STACK FALLBACK (2026-10-08, peer-reported): Node's default resolver prefers
  // AAAA; on a network whose IPv6 route is black-holed (measured today: IPv6 SYN_SENT
  // forever to *.googleapis.com and others, IPv4 fine) the upstream connect never
  // establishes and every blind-tunneled host (bridge, sentry, statsig, and whatever a
  // dependent session tunnels) fails as a 0.76s reset. autoSelectFamily tries both
  // families, one address at a time, with the connect limit set at the top of this file.
  const up = net.connect({ port, host, autoSelectFamily: true }, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.write(head);
    up.pipe(clientSocket);
    clientSocket.pipe(up);
  });
  // Destroy BOTH ends whenever EITHER ends — on 'close' as well as 'error'. pipe()
  // only end()s the peer, which leaves its fd held after the TCP socket is already
  // CLOSED; that is the leak (7,568 CLOSED fds measured 2026-09-04). Keepalive
  // probes also stop a silently-vanished peer (laptop sleep, Wi-Fi drop) from
  // pinning a tunnel forever, since a WSS bridge can idle between heartbeats.
  const kill = () => { try { clientSocket.destroy(); } catch {} try { up.destroy(); } catch {} };
  up.on('error', kill);
  clientSocket.on('error', kill);
  up.on('close', kill);
  clientSocket.on('close', kill);
  up.setKeepAlive(true, 30_000);
  clientSocket.setKeepAlive(true, 30_000);
});

// A gate crash drops Remote Control for EVERY live session at once, so no single
// stray socket error may take the process down. EADDRINUSE is the benign case —
// two `cc` launches racing to start the gate; the loser exits quietly (the log had
// 10 stack-trace crashes from this before).
gate.on('error', err => {
  if (err?.code === 'EADDRINUSE') { console.log('rc-gate: port already served by another instance — exiting quietly'); process.exit(0); }
  console.error('rc-gate server error:', err?.message || err);
});
mitmServer.on('clientError', (err, sock) => { try { sock.destroy(); } catch {} });
process.on('uncaughtException', err => {
  if (err?.code === 'EADDRINUSE') { console.log('rc-gate: port already in use — exiting quietly'); process.exit(0); }
  console.error('rc-gate uncaught:', err?.message || err);
});

gate.listen(GATE_PORT, GATE_HOST, () => {
  // Report the port the OS ACTUALLY bound, not the requested one: RC_GATE_PORT=0 is
  // how the tests get a private port, and echoing the literal 0 gave them nothing to
  // connect to. Identical output in production, where the requested port is the bound one.
  const boundPort = gate.address()?.port ?? GATE_PORT;
  watchDesktopProfile(boundPort);
  console.log(`rc-gate listening on ${GATE_HOST}:${boundPort}`);
  console.log(`  MITM hosts: ${[...MITM_HOSTS].join(', ')} -> maxpool ${MAXPOOL_HOST}:${MAXPOOL_PORT} (profile: ${operatorProfile || 'claude by default'}${MAXPOOL_KEY ? ', key: on' : ''})`);
  console.log(`  everything else: blind tunnel`);
});

// GRACEFUL SHUTDOWN (2026-09-14). launchd restarts the gate on deploys (SIGTERM, and with
// the launchd default ExitTimeOut=5s) and the default Node behavior kills every open CONNECT tunnel
// and in-flight MITM response instantly — surfacing in sessions as "API Error: Connection
// lost mid-response". Measured: 12 of 12 all-time mid-response breaks coincide with a
// proxy-layer restart (2 with maxpool's config reload, 10 with gate restarts); zero
// spontaneous. On SIGTERM: stop accepting, close both servers, and wait (bounded 20s) for
// the in-flight responses the [resp-break] tracker counts. ProcessType and ExitTimeOut reach launchd
// ONLY through tools/rc-gate/install-launchagent.sh (unload/load of the installed plist);
// `launchctl kickstart -k` restarts the job but keeps its OLD spawn type and ExitTimeOut. com.mokka.rc-gate.plist
// ExitTimeOut must stay ≥ 25s: it is set in tools/rc-gate/launchd/com.mokka.rc-gate.plist and
// pinned by test/rc-gate-plist.test.js (nothing checks it at startup).
const DRAIN_MS = 20_000;
let draining = false;
function drainAndExit(signal) {
  if (draining) return;
  draining = true;
  gate.close();
  try { mitmServer.close(); } catch {}
  console.log(`[drain] ${signal} received — waiting up to ${DRAIN_MS / 1000}s for in-flight responses`);
  const t0 = Date.now();
  (function poll() {
    if (inflightInference === 0 || Date.now() - t0 >= DRAIN_MS) {
      console.log(`[drain] exiting after ${((Date.now() - t0) / 1000).toFixed(1)}s (in-flight inference responses: ${inflightInference})`);
      process.exit(0);
    }
    setTimeout(poll, 250);
  })();
}
process.on('SIGTERM', () => drainAndExit('SIGTERM'));
process.on('SIGINT', () => drainAndExit('SIGINT'));
