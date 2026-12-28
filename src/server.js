import { LinkedMessageEnvelope, finishInference, capacityDenial, noteMessageBody, noteMessageEvent, noteRoutingUsage } from './routing-service-analytics.js';
import { createCodexClientRoute, isCodexClientPath } from './codex-client-route.js';
import { PEER_BASE, codexPeerCaller } from './codex-link.js';
import { fetchBoundedOpenAIResponse, fromOpenAIResponse, OPENAI_RESPONSES_URL, toOpenAIRequest, UnsupportedOpenAIRequest, webSearchesInTurn } from './openai-responses.js';
import { nativeCodexHeaders, NATIVE_CODEX_RESPONSES_URL } from './codex-native.js';
import { codexModelFor, validCodexCatalog } from './codex-model-routing.js';
import { codexRateLimit, codexWeeklyRefusal, codexConcurrencyRefusal } from './codex-quota.js';
import { ZAI_LIMIT_CODES, KIMI_LIMIT_TYPES } from './adaptive-limit.js';
import { CLAIM_FRESH_MS, weeklyLimitReached } from './reset-policy.js';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { clientApp, isGlmModel, normalizeClientHeaders, rewriteMetadataUserIdRaw } from './client-identity.js';
import { appendEventLog } from './event-log.js';
import { atomicConfigUpdate } from './config.js';
import { HOP_HEADER, nextHopCount, safeText } from './pool-link.js';
import { admitSessionRequest, sessionCapRoot } from './session-cap.js';
import { ThreadOwners, readThreadIntent, threadIntentOf, threadRefusalBody, isThreadlessAccount, isThreadedIntent } from './thread-gate.js';
import { ProviderThinkingScrubber, scrubProviderResponseBody, scrubEnabledFor, foreignToolBlockText, describeScrub } from './provider-thinking-scrub.js';
import { writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compressBody, COMPRESS_MIN_BYTES, fetchVendor, vendorUploads } from './request-compression.js';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

// Link upload compression. A pool that can read a gzip request body says so on every
// reply with this header, `gzip; hop=<the hop count it received>`. A Mac compresses its
// link uploads only toward a pool whose latest reply carried it with the hop the Mac sent,
// so a header relayed from a pool further down the chain never counts. A gzip upload that
// is refused by a pool that no longer says so (a rollback) is sent again uncompressed.
export const LINK_GZIP_HEADER = 'x-maxpool-accept-encoding';
// Account sharing across pools: a linked pool that has a route needing no overlap asks this
// pool not to overlap (`no-overlap-first`); the answer is then a refusal with cause `overlap`.
export const SHARING_HEADER = 'x-maxpool-sharing';
// Decompressed request bodies above this are refused (a small gzip can expand without
// bound). Anthropic's request limit is 32 MB; real requests are a few MB.
const MAX_DECODED_BODY_BYTES = 64 * 1024 * 1024;

/** The request body as the client wrote it: gunzips a `content-encoding: gzip` body and
 *  drops that header and content-length, so later steps forward plain bytes. Any other
 *  encoding is left untouched. Throws a 400-class error on a body that will not decode. */
async function decodeRequestBody(req, raw) {
  const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
  if (enc !== 'gzip') return raw;
  let out;
  try {
    out = await gunzipAsync(raw, { maxOutputLength: MAX_DECODED_BODY_BYTES });
  } catch (err) {
    throw Object.assign(new Error(`request body could not be decompressed: ${err.code || err.message}`), { statusCode: 400 });
  }
  delete req.headers['content-encoding'];
  delete req.headers['content-length'];
  return out;
}

/** A negotiated pin's eligible set: comma-separated, each name URI-encoded (account names
 *  may hold commas or non-ASCII). Null when absent or empty; at most MAX_ELIGIBLE_NAMES. */
function parseEligibleNames(value) {
  if (value == null || value === '') return null;
  const out = new Set();
  for (const part of String(value).split(',')) {
    if (out.size >= MAX_ELIGIBLE_NAMES) break;
    const t = part.trim();
    if (!t) continue;
    try { out.add(decodeURIComponent(t)); } catch { /* a malformed name is skipped */ }
  }
  return out.size ? out : null;
}
/** The mirror row (same link) of the cloud account a linked pool says it served on, when
 *  that differs from the row this pool picked; null otherwise. */
function linkServedRow(accountManager, account, headers) {
  const raw = headers?.get?.(SERVED_ACCOUNT_HEADER);
  if (!raw || !account?.remote) return null;
  // A refusal made before any of the linked pool's rows was acquired names no server.
  if (headers.get('x-maxpool-pin-refusal')) return null;
  let name;
  try { name = decodeURIComponent(raw); } catch { return null; }
  return linkMirrorNamed(accountManager, account, name);
}
/** The mirror row (same link as `account`) of the linked pool's account `name`, when that
 *  is not `account` itself; null otherwise. */
function linkMirrorNamed(accountManager, account, name) {
  if (!name || typeof name !== 'string' || !account?.remote || name === account.remote.remoteName) return null;
  return accountManager.accounts.find(a => a.remote?.linkName === account.remote.linkName && a.remote.remoteName === name) || null;
}

/** LINK (relaying side): read a relayed 2xx chunk BEFORE anything is booked on it. Says
 *  whether the answer has begun (an event that is not a keep-alive ping, a comment or an
 *  error frame; for a plain body, its first non-blank byte) and keeps the account the
 *  serving pool named in-band (its keep-alive had already sent the headers, so a failover
 *  there can only be told this way). SSE events split across chunks are re-joined. */
function scanLinkChunk(chunk, requestInfo, sse) {
  const st = requestInfo._linkScan ||= { buf: '', payload: false, account: null, decoder: new TextDecoder() };
  if (st.payload || !chunk?.length) return st;
  // a character split across chunks stays whole
  return scanAnswerChunk(st, st.decoder.decode(chunk, { stream: true }), sse);
}

/** One decoded chunk of the answer scan, for the link path (scanLinkChunk) and the direct
 *  path (streamResponse) alike: the same events count as "the answer has begun" on both. */
function scanAnswerChunk(st, text, sse) {
  if (st.payload || !text) return st;
  if (!sse) {
    if (text.trim()) st.payload = true;
    return st;
  }
  const events = (st.buf + text).replace(/\r\n/g, '\n').split('\n\n');
  st.buf = events.pop();
  for (const event of events) {
    let name = null;
    const data = [];
    for (const line of event.split('\n')) {
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (name == null && !data.length) continue;   // a comment or a blank frame
    let parsed = null;
    try { parsed = data.length ? JSON.parse(data.join('\n')) : null; } catch { parsed = null; }
    const type = parsed?.type ?? name;
    if (type === 'ping' || name === 'ping') {
      const served = parsed?.maxpool_served?.account;
      if (typeof served === 'string' && served) st.account = served;
      continue;
    }
    if (type === 'error' || name === 'error') continue;
    st.payload = true;
    st.buf = '';
    return st;
  }
  // One event larger than this is no keep-alive: something real is flowing.
  if (st.buf.length > 64 * 1024) { st.payload = true; st.buf = ''; }
  return st;
}
const encodeEligibleNames = (names) => names.slice(0, MAX_ELIGIBLE_NAMES).map(n => encodeURIComponent(n)).join(',');

// Which linked pools (by base URL) said on their latest reply that they read an eligible
// set (per-person link protocol). In memory only, like the gzip map below.
const linkPerPersonCapable = new Map();
/** Records what a linked pool's reply said about reading an eligible set. A successful
 *  reply without the header (an older pool, or a rollback) switches the eligible set off
 *  again. An error reply without it says nothing either way (a restarting pool refuses
 *  before intake, where the header is set): the last answer stands. */
function noteLinkPerPersonCapability(linkBase, headers, sentHop, status = 200) {
  const raw = headers?.get?.(LINK_PER_PERSON_HEADER);
  if (!raw && Number(status) >= 400) return linkPerPersonCapable.get(linkBase) === true;
  const parts = String(raw || '').toLowerCase().split(';').map(x => x.trim());
  const capable = parts[0] === 'v1' && parts.includes(`hop=${String(sentHop ?? '').trim()}`);
  linkPerPersonCapable.set(linkBase, capable);
  return capable;
}

// Which linked pools (by base URL) said on their latest reply that they read gzip bodies.
// In memory only: after a restart the first reply from each pool sets it again.
const linkGzipCapable = new Map();
/** Records what a linked pool's reply said about reading gzip request bodies. A reply
 *  without the header (an older pool, or a rollback) switches compression off again. */
function noteLinkGzipCapability(linkBase, headers, sentHop) {
  const parts = String(headers?.get?.(LINK_GZIP_HEADER) || '').toLowerCase().split(';').map(x => x.trim());
  const capable = parts[0] === 'gzip' && parts.includes(`hop=${String(sentHop ?? '').trim()}`);
  linkGzipCapable.set(linkBase, capable);
  return capable;
}

/** The body to send over a link hop: gzip when the pool on the other end has said it
 *  reads it and the body is big enough to matter. Cached on requestInfo so a failover
 *  to another hop does not compress twice. */
async function linkUploadBody(body, linkBase, requestInfo) {
  if (!linkGzipCapable.get(linkBase) || !body || body.length < COMPRESS_MIN_BYTES) return { body, gzip: false };
  const gz = await compressBody(body, 'gzip', requestInfo._compressed ||= {}, 6);
  return gz ? { body: gz, gzip: true } : { body, gzip: false };
}
import { modelFamily, organizationUnknownMatch, sameAccountIdentity, sameUser } from './oauth.js';
import { resolveStickyBusyBudget } from './account-manager.js';

// The provider a chat BELONGS to, as the linked pool that sent a pin read it (routing-settings
// design 3.1): the cloud reads that row of its move-over table, never the row of the provider
// the hop sends the chat to. Only a pool sets it; a client's own value is dropped.
const CHAT_PROVIDER_HEADER = 'x-maxpool-chat-provider';
const CHAT_PROVIDERS = new Set(['claude', 'zai', 'kimi', 'codex']);
import { LINK_PER_PERSON_HEADER, PIN_ELIGIBLE_HEADER, PIN_WARM_HEADER, SERVED_ACCOUNT_HEADER, MAX_ELIGIBLE_NAMES, perPersonFamily } from './per-person-routing.js';


const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);
const MAXPOOL_HEADER_PREFIX = 'x-maxpool-';
const MAX_HOPS_SRV = 2;
// Only the serving pool knows whether the failed request could have run a hosted tool.
// A linked edge must opt in; older workers give no permission to replay.
const CODEX_REPLAY_HEADER = 'x-maxpool-codex-replay';
const CODEX_REPLAY_PATH = `${PEER_BASE}/replay/v1/messages`;

const DEFAULT_RETRY = {
  maxAttemptsPerRequest: 0,
  maxRetryBufferBytes: 10 * 1024 * 1024,
};

// Upstream-hang guards. A half-open upstream (headers then silence, never closes)
// would block the request forever and LEAK its in-flight lease — the account climbs
// to safetyMaxActivePerAccount and is falsely "full", breaking routing (the "106
// phantom active" incident). Env-overridable with conservative defaults: this path
// serves EVERY provider (Anthropic/GLM/Kimi), so the idle gap is generous enough
// that a legitimately-slow-but-alive stream is never cut (each chunk resets it).
const UPSTREAM_TTFB_MS = Math.max(5_000, Number(process.env.MAXPOOL_TTFB_MS) || 120_000);        // headers must arrive within this
// D2 (2026-11-09): the first-byte wait scales with the prompt. A 650KB conversation
// legitimately needs longer than a 5KB one before its first byte (measured p95 300-350s
// on 400-650KB turns); the flat 120s was the engine of the hop loop — each timeout moved
// the turn to a cold account that re-read the whole prompt and timed out again.
// wait = max(floor, ceil(bodyBytes × msPerByte)), clamped at the client's patience.
// An explicit 0 disables scaling (flat floor, the pre-2026-11-09 behaviour).
const msPerByteFromEnv = (name, dflt) => {
  const raw = process.env[name];
  if (raw == null || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};
const TTFB_MS_PER_BYTE = msPerByteFromEnv('MAXPOOL_TTFB_MS_PER_BYTE', 0.6);
// D3: at/over this size a first-byte timeout retries the SAME account once (its stored
// copy is warm there) before the request is allowed to move.
const BIG_PROMPT_BYTES = (() => {
  const n = Number(process.env.MAXPOOL_BIG_PROMPT_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 250_000;
})();
// A real SSE EVENT, not a `:` comment. Claude Code's stall watchdog is reset only when its
// SSE iterator YIELDS an event; per the spec a comment line is discarded by the parser and
// never yields, so a comment keepalive resets nothing. That is why held requests died at
// EXACTLY 300.0s — the client's floor — despite a 10s heartbeat (60 such deaths in 2.4
// days). `ping` is an unknown event type the client ignores semantically while still
// counting as traffic.
const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
]);
const isNetworkCode = c => Boolean(c) && NETWORK_ERROR_CODES.has(c);
// How long a NON-STREAMING request may soak through a network blip. Short by construction:
// with no keepalive the client's hard 300s floor applies, so we must error first.
const NETWORK_SOAK_NONSTREAM_MS = Math.max(5_000,
  Number(process.env.MAXPOOL_NETWORK_SOAK_NONSTREAM_MS) || 45_000);
const QUEUE_KEEPALIVE = 'event: ping\ndata: {}\n\n';

// PER-REQUEST DEADLINE, NON-STREAMING (release B, 2026-11-13). A non-streaming request has
// no keep-alive, so the CLIENT's own timer decides when it is abandoned. maxpool used to
// wait a flat 120s per hop and chain hops without limit, serving into sockets the client had
// already closed. When the client tells us how long it will wait (X-Stainless-Timeout, or the
// pool header from the Mac), every wait is bounded by ONE deadline anchored at arrival.
// A request with no usable patience header gets NO deadline: today's behaviour, never a new cut-off.
const NONSTREAM_HOP_CAP_MS = 290_000;      // undici's own headers/body timeout is 300s: nothing waits past this
const NONSTREAM_FLOOR_PATIENCE_MS = 15_000; // usable patience is never below 15s once the margin is taken
const MAX_PATIENCE_MS = 3_600_000;
const posMsFromEnv = (name, dflt) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
// NETWORK HOLDS are bounded by three INDEPENDENT limits, so none of them can be starved or
// stretched by another (2026-11-30: 601 false outages in 18.7 h; a request cut twice was
// refused its second hold because ONE wall-clock stamp charged the time it spent being
// served as if it had been held):
//   1. time actually held, summed over its holds, against the soak budget AND against the
//      queue window (time on the wire is never charged);
//   2. the number of holds (a hold that ends at once costs ~0 ms and could otherwise repeat
//      until the client dies);
//   3. the request's whole lifetime against the client's absolute limit, less a reserve to
//      dispatch the resumed hop and still surface an honest error before the client expires.
const NETWORK_MAX_HOLDS = Math.max(1, Math.floor(posMsFromEnv('MAXPOOL_NETWORK_MAX_HOLDS', 10)));
const NETWORK_LIFETIME_RESERVE_MS = posMsFromEnv('MAXPOOL_NETWORK_LIFETIME_RESERVE_MS', 30_000);
// STICKY BUSY WAIT (2026-11-15) — a warm Claude conversation whose cloud account says
// "busy" waits for it (bounded) instead of moving and re-writing its prompt cache.
const PIN_BUSY_MAX_RETRY_AFTER_S = 10;     // a header-less 429/503 asking ≤ this is busy-class
const STICKY_BUSY_MAX_ATTEMPTS = posMsFromEnv('MAXPOOL_STICKY_BUSY_MAX_ATTEMPTS', 6);
const STICKY_BUSY_MIN_BYTES = posMsFromEnv('MAXPOOL_PIN_BUSY_MIN_BYTES', BIG_PROMPT_BYTES);
const STICKY_BUSY_WAIT_CAP_MS = 15_000;    // per-wait cap for the growing waits (nextStickyBusyWaitMs)
/** The total wait budget, read LIVE per request (TUI-editable `stickyBusyBudgetMs`);
 *  env MAXPOOL_STICKY_BUSY_BUDGET_MS overrides it only when set. Same resolver as the
 *  TUI setting, so the screen always shows the value in force. */
function stickyBusyBudgetMs(accountManager) {
  return resolveStickyBusyBudget(accountManager?.scheduler).ms;
}
/** Live knob values (env read per call so a two-pool test can inject a small cap). */
function deadlineKnobs() {
  return {
    NONSTREAM_MARGIN_MS: posMsFromEnv('MAXPOOL_NONSTREAM_MARGIN_MS', 15_000),       // client header: leave this much before its timer
    POOL_TRANSIT_MARGIN_MS: 3_000,                                                  // pool header: the Mac already took its margin
    NONSTREAM_MIN_MOVE_MS: posMsFromEnv('MAXPOOL_NONSTREAM_MIN_MOVE_MS', 60_000),   // below this, never re-send to another account
    LINK_RETURN_MARGIN_MS: posMsFromEnv('MAXPOOL_LINK_RETURN_MARGIN_MS', 10_000),   // G: the cloud's answer must travel back inside the Mac's wait
    LINK_HOP_CAP_MS: Math.min(posMsFromEnv('MAXPOOL_LINK_HOP_CAP_MS', NONSTREAM_HOP_CAP_MS), NONSTREAM_HOP_CAP_MS),
    UPSTREAM_BODY_MS,
  };
}
// A plain positive decimal. `Number('')` is 0, `Number('abc')` is NaN, `Number('Infinity')`
// is Infinity and `setTimeout(NaN)` fires in 1ms: every one of them must mean "no header".
const PLAIN_POSITIVE_NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
function parsePositiveHeader(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!PLAIN_POSITIVE_NUMBER.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}
/** The client's patience: first VALID of the pool header (ms) → X-Stainless-Timeout (s) →
 *  x-stainless-read-timeout (s). null = unknown, i.e. no deadline. */
function parsePatience(headers = {}) {
  const k = deadlineKnobs();
  const pool = parsePositiveHeader(headerValue(headers, 'x-maxpool-deadline-ms'));
  if (pool != null) return { ms: Math.min(pool, MAX_PATIENCE_MS), source: 'pool', poolSupplied: true };
  for (const [name, source] of [['x-stainless-timeout', 'stainless-timeout'], ['x-stainless-read-timeout', 'stainless-read-timeout']]) {
    const secs = parsePositiveHeader(headerValue(headers, name));
    if (secs == null) continue;
    const floor = k.NONSTREAM_MARGIN_MS + NONSTREAM_FLOOR_PATIENCE_MS;
    return { ms: Math.min(Math.max(secs * 1000, floor), MAX_PATIENCE_MS), source, poolSupplied: false };
  }
  return null;
}
/** deadlineAt for a request that arrived at `arrivedAt`; null when the client gave no usable patience. */
function computeDeadline(headers, arrivedAt) {
  const p = parsePatience(headers);
  if (!p) return null;
  // F1 (mixed version): a request FORWARDED BY ANOTHER POOL (hop header) that carries no pool deadline header
  // comes from an OLD Mac (v1.24.91). It forwards the client's x-stainless-timeout, but an old Mac books any
  // 5xx it passes through as an account failure, so this pool must behave exactly as before: no deadline.
  // (A new Mac always sends the pool header on a non-streaming link hop.)
  if (!p.poolSupplied && headerValue(headers, HOP_HEADER) !== '') return null;
  const k = deadlineKnobs();
  const usableMs = p.poolSupplied
    ? Math.max(p.ms - k.POOL_TRANSIT_MARGIN_MS, 1_000)
    : p.ms - k.NONSTREAM_MARGIN_MS;
  return { deadlineAt: arrivedAt + usableMs, patienceMs: p.ms, source: p.source, poolSupplied: p.poolSupplied };
}
/** Time left on a non-streaming request's deadline. Infinity = no deadline (streaming, or a header-less client). */
function nonStreamRemainingMs(requestInfo = {}) {
  if (requestInfo.stream || requestInfo.deadlineAt == null) return Infinity;
  return requestInfo.deadlineAt - Date.now();
}
/** First-byte wait for one DIRECT hop. WITH a deadline: min(remaining, hop cap) — the flat/scaled
 *  first-byte floor (120s) does NOT apply, because the client has said it will wait longer and a
 *  floor timeout would abandon an answer that still fits (F3). WITHOUT a deadline: `waitMs`, today's wait.
 *  The cap is the 290s undici bound (injectable lower via MAXPOOL_LINK_HOP_CAP_MS for scaled tests). */
function nonStreamFirstByteWait(requestInfo, waitMs) {
  const remaining = nonStreamRemainingMs(requestInfo);
  if (remaining === Infinity) return { ms: waitMs, deadlineBound: false };
  const cap = deadlineKnobs().LINK_HOP_CAP_MS;
  return remaining <= cap ? { ms: Math.max(1, Math.floor(remaining)), deadlineBound: true } : { ms: cap, deadlineBound: false };
}
/** Non-streaming body-read wait: min(UPSTREAM_BODY_MS, remaining). */
function nonStreamBodyWait(requestInfo, bodyMs) {
  const remaining = nonStreamRemainingMs(requestInfo);
  if (remaining === Infinity) return { ms: bodyMs, deadlineBound: false };
  return remaining <= bodyMs ? { ms: Math.max(1, Math.floor(remaining)), deadlineBound: true } : { ms: bodyMs, deadlineBound: false };
}
/** ONE NUMBER for a link hop: linkWait = min(remaining − G, cap) (never below min(15s, remaining)),
 *  header = linkWait − G. So header + G ≤ linkWait always: the cloud's whole hop chain ends
 *  inside this ONE Mac link wait. null = no usable time left (never arm a 0ms timer). */
function computeLinkHop(remainingMs, { capMs, marginMs } = {}) {
  const k = deadlineKnobs();
  const G = marginMs ?? k.LINK_RETURN_MARGIN_MS;
  const cap = capMs ?? k.LINK_HOP_CAP_MS;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const linkWaitMs = Math.floor(Math.min(cap, Math.max(remainingMs - G, Math.min(15_000, remainingMs))));
  const headerMs = linkWaitMs - G;
  if (headerMs < 1_000) return null;
  return { linkWaitMs, headerMs, deadlineBound: remainingMs - G <= cap };
}
/** The answer for a request whose client patience ran out: retryable by every SDK (5xx). */
function deadlineErrorPayload() {
  return {
    type: 'error',
    error: {
      type: 'timeout_error',
      message: 'This request ran out of time before Claude answered. Sending the message again normally works.',
    },
  };
}
/** 504 for a deadline expiry. The pool-only marker rides ONLY when the request itself carried the pool
 *  deadline header (an old Mac / header-less request keeps today's answer and never sees it). */
function sendDeadlineResponse(res, requestInfo) {
  const headers = requestInfo.deadlinePoolSupplied ? { 'x-maxpool-request-scoped': '1' } : {};
  sendErrorResponse(res, requestInfo, 504, deadlineErrorPayload(), headers);
}
// Account screen shell (served keyless at /maxpool/screen; the page itself prompts
// for a pool key and reads the key-gated /maxpool/status). Read once at boot.
const SCREEN_HTML = (() => {
  try {
    return readFileSync(new URL('./screen.html', import.meta.url), 'utf8');
  } catch {
    return '<!doctype html><title>Maxpool</title><p>screen.html missing</p>';
  }
})();
// Claude Code's absolute per-stream ceiling (binary-verified 2026-10-07: idle timeout =
// min(env-or-300s-floor, 1800000)). Nothing resets it; the stream dies at 30 min.
const CLI_STREAM_CEILING_MS = 25 * 60_000;   // bound network holds strictly below it
// 240s, strictly BELOW Claude Code's hard 300s stall floor. At the old 300_000 the two
// timers were a dead heat and the client always won — maxpool's clock starts when a chunk
// is READ from upstream, strictly before the client parses it. Result: `upstream idle
// timeout` fired 0 times in 2.4 days while 60 requests died silently client-side. Below the
// floor maxpool wins and turns a silent stall into a labelled error. Anthropic pings during
// extended thinking, so real gaps never approach 4 minutes.
const STREAM_IDLE_MS = Math.max(30_000, Number(process.env.MAXPOOL_STREAM_IDLE_MS) || 240_000);  // max gap BETWEEN streamed chunks (reset per chunk)
const UPSTREAM_BODY_MS = Math.max(30_000, Number(process.env.MAXPOOL_BODY_MS) || 300_000);       // non-streaming body read
const CLIENT_DRAIN_MS = Math.max(5_000, Number(process.env.MAXPOOL_DRAIN_MS) || 60_000);         // max wait for a backpressured client to drain (half-open client → free the lease)
// SAFEGUARD-REFUSAL REROUTE caps: how long streamResponse may hold the FIRST events
// unsent while deciding refusal-vs-content. Both fail OPEN (release + stream verbatim)
// so a pathological upstream can only cost a missed reroute, never a stall. Real
// refusals resolve in the first 2-3 events (<4KB, <5s — measured on 9 captures).
const REFUSAL_HOLD_MAX_BYTES = 64 * 1024;
const REFUSAL_HOLD_MAX_MS = 30_000;
// A provider 403 is (unlike a 401) almost always transient QUOTA/PLAN exhaustion — cool
// the provider down RECOVERABLY for this window, then re-probe, instead of permanently
// disabling it. Short (not reset-length) so a provider-pinned session's hold window
// isn't blown, and a still-exhausted provider just re-benches on the next single retry.
const PROVIDER_FORBIDDEN_COOLDOWN_SEC = Math.max(60, Number(process.env.MAXPOOL_PROVIDER_403_COOLDOWN_SEC) || 1800);
// Backstop reaper idle ceiling. Floored WELL above the longest a legit header-less
// NON-streaming request can go silent (no heartbeat there): TTFB 120s + nonStreamMaxWaitMs
// 300s + UPSTREAM_BODY_MS 300s ≈ 720s — so a slow-but-alive non-streaming request is never
// reaped at completion. A request with a client-patience deadline can legitimately stay
// silent longer (290s hops, up to ~1470s inside a 1h patience); the reaper extends to
// deadlineAt + DEADLINE_REAP_GRACE_MS for those, since the deadline itself ends them.
// Streaming holds heartbeat, so they're safe at any ceiling.
// Exported so index.js sizes RELOAD_DRAIN_MS off the SAME value (no drift).
export const REQUEST_IDLE_MAX_MS = Math.max(900_000, Number(process.env.MAXPOOL_REQUEST_IDLE_MAX_MS) || 1_200_000);
const DEADLINE_REAP_GRACE_MS = 60_000;

const DEFAULT_QUEUE = {
  enabled: true,
  maxWaitMs: 24 * 60 * 60 * 1000,
  autoMaxWaitMs: null,
  capacityMaxWaitMs: 15 * 60 * 1000,
  // NETWORK-cause hold ceiling. A quota/capacity hold is worth waiting out — a reset is
  // genuinely coming. A NETWORK hold is not: the connection is dead, and holding it just
  // parks the caller on a socket nothing is watching. On 2026-07-28 a request was held
  // 10,445s (2h54m) having produced ZERO bytes; nothing aborted it until the user touched
  // the keyboard. Give up quickly instead and return a retryable 429, so the client
  // reconnects on a FRESH connection — which is what actually self-heals a dead route.
  networkMaxWaitMs: 2 * 60 * 1000,
  weeklyMaxWaitMs: 24 * 60 * 60 * 1000, // legacy bound; streaming holds use streamHoldMaxMs
  // STREAMING hold ceiling: how long a streaming request may be HELD ALIVE on
  // the SSE heartbeat waiting for any account to free up. Defaults to 7d (the
  // max weekly window) so a session is never killed while a real reset is on the
  // way — it resumes the instant any account frees. The hold is gated by the
  // nextRetryForRequest oracle: it ONLY holds when ≥1 eligible route has a finite
  // reset within this ceiling; permanent failures (all accounts logged out / no
  // eligible route / reset unknown) error fast instead of hanging. The heartbeat
  // resets idle-gap client timeouts; if a client uses a wall-clock total-request
  // deadline, lower this to just under it.
  streamHoldMaxMs: 7 * 24 * 60 * 60 * 1000,
  // HARD ceiling on EVERY streaming hold (capacity/quota/throttle/concurrency alike).
  // maxpool CANNOT keep a client alive past its own stream watchdog — Claude Code aborts
  // "Stream idle timeout - no chunks received" after CLAUDE_STREAM_IDLE_TIMEOUT_MS of no
  // real content EVENTS, and it drops SSE ping/comment keep-alives before the watchdog
  // sees them (anthropic-sdk-typescript#998). So a 7-day/24h server-side hold only parks
  // a request the client already abandoned. Bound it to the wait the user actually wants
  // (front-loaded work waiting for a free account ≈ a few hours) so beyond that the
  // request error-fasts with an honest retryable 429 instead of a silent multi-day park.
  // Pair with a raised client watchdog (the cc launch sets CLAUDE_STREAM_IDLE_TIMEOUT_MS).
  // Only trust a long hold when the client's watchdog was ACTUALLY raised. The `cc` alias
  // exports CLAUDE_STREAM_IDLE_TIMEOUT_MS=3h, but a session started any other way keeps the
  // 300s floor — holding its request for hours just parks a caller that left at 5 minutes.
  // Derive from the env we can observe; otherwise stay under the real floor.
  // How long the CLIENT will tolerate a held stream. This is a fact about the PEER, so it
  // is read per-request from `x-maxpool-client-stream-idle-ms` (the cc alias forwards its
  // own CLAUDE_STREAM_IDLE_TIMEOUT_MS). Reading maxpool's OWN env was a category error: the
  // alias exports that variable to the Claude Code process, never to this one, so it always
  // fell to 240s and clamped every hold to 4 minutes despite a configured 24h.
  // The 240s default is CORRECT for a bare `claude` — without the alias the client dies at
  // a hard 300s and no keepalive can extend it — so it stays as the conservative floor.
  streamClientToleranceMs: Math.max(60_000, Number(process.env.MAXPOOL_STREAM_CLIENT_TOLERANCE_MS) || 240_000),
  // Non-streaming requests have no SSE heartbeat to keep them alive, so a long
  // hold would die on the client timeout anyway. Cap their wait conservatively.
  nonStreamMaxWaitMs: 5 * 60 * 1000,
  // Proactive streaming keep-alive: a STREAMING request gets ZERO client bytes
  // while maxpool selects a route, cycles failover, and waits for the upstream's
  // first byte (up to UPSTREAM_TTFB_MS=120s) — the queue heartbeat only starts
  // once a request is QUEUED. If that client-silent window exceeds the client's
  // own idle timeout (Claude Code aborts "Stream idle timeout - no chunks
  // received", observed as low as ~23s), the client gives up on a request maxpool
  // is still patiently serving. If the upstream hasn't delivered bytes within this
  // grace, commit the SSE stream + start the heartbeat so the client never idles
  // out. Kept above a normal fast TTFB (1-5s → common case never early-commits,
  // behavior unchanged) and well below the client idle floor. Env-overridable.
  streamForwardGraceMs: Math.max(1000, Number(process.env.MAXPOOL_STREAM_FORWARD_GRACE_MS) || 10000),
  // count_tokens is cheap non-streaming metadata — cap its queue wait VERY low so it
  // fast-fails with a retryable 429 instead of hanging silently past the client's idle
  // window. Kept well under any plausible client idle timeout (observed errors as low
  // as ~23s). Env-overridable for tuning as the "Stream idle timeout" reports resolve.
  countTokensMaxWaitMs: Math.max(1000, Number(process.env.MAXPOOL_COUNT_TOKENS_MAX_WAIT_MS) || 8000),
  // Backpressure: holds used to be 0ms, now they can be hours. Bound the queue
  // so 22 retrying agents can't grow the heap without limit.
  maxConcurrentQueued: 64,
  maxQueuedBytes: 1024 * 1024 * 1024, // 1 GiB aggregate across all held bodies
  pollMs: 1000,
  heartbeatMs: 10_000,
};

export function createProxyServer(accountManager, config, hooks = {}) {
  const upstream = config.upstream || 'https://api.anthropic.com';
  const proxyApiKey = config.proxy?.apiKey;
  const logDir = config.logDir || null;
  const capRoot = sessionCapRoot();
  let requestCounter = 0;
  const serveNativeCodex = createCodexClientRoute(accountManager, config, hooks,
    (req, res, info) => redeemCodexForRequest(req, res, info, hooks));

  // ── team clients (per-person keys + caller identity) ──
  // `clients: [{name, key}]` opts into strict auth: EVERY request (proxy traffic,
  // /maxpool/status, /maxpool/screen) must carry a listed key, the loopback bypass
  // is removed, and each request is attributed to the named person in logs/status.
  // A non-loopback listen host also forces strict even without clients (a shared
  // pool must never trust by address). Default local config (loopback host, no
  // clients) keeps today's behavior exactly.
  const rawClients = Array.isArray(config.proxy?.clients) ? config.proxy.clients : [];
  const clientList = rawClients.filter(c => c && typeof c.key === 'string' && c.key);
  // Fail CLOSED on intent: a non-empty `clients` list means the operator asked for
  // per-person keys, even if every entry is malformed (hand-edited VM config, a key
  // quoted as a number). Each dropped entry is logged so the typo is visible.
  for (const c of rawClients) {
    if (!(c && typeof c.key === 'string' && c.key)) {
      console.error(`[Maxpool] proxy.clients entry ignored (missing/invalid key): name=${safeText(String(c?.name ?? '?'))}`);
    }
  }
  const clientByKey = new Map(clientList.map(c => [c.key, c.name]));
  // PER-PERSON ROUTING (owner 2026-12-10): the people are exactly these client names; the
  // switch, its settings and each account's hand-set assignedTo / exclusive are read from
  // the live config on every use, so a TUI toggle or a synced edit applies at once.
  const perPersonClientNames = new Set(clientList.map(c => c.name).filter(n => typeof n === 'string' && n));
  // ADAPTIVE PER-ACCOUNT LIMIT (2026-12-20): routing.limits, read live like perPerson.
  accountManager.setLimitsSource?.(() => config.routing?.limits);
  accountManager.setPerPersonSource?.({
    getConfig: () => config.routing?.perPerson,
    getClientNames: () => perPersonClientNames,
    getAccountSettings: (name) => {
      for (const list of [config.accounts, config.providers]) {
        if (!Array.isArray(list)) continue;
        const entry = list.find(e => e && e.name === name);
        if (entry) return typeof entry.assignedTo === 'string' && entry.assignedTo
          ? { assignedTo: entry.assignedTo, exclusive: entry.exclusive === true, locked: entry.locked === true } : null;
      }
      return null;
    },
  });
  // '0.0.0.0' stays in the trusted set for backward compatibility (a solo user who
  // binds every interface keeps keyless local use); it is warned about at startup
  // because it also exposes the pool to the network. Shared pools set `clients`.
  const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);
  const hostIsLoopback = (config.proxy?.host == null) || LOOPBACK_HOSTS.has(String(config.proxy.host).toLowerCase());
  const strictClients = rawClients.length > 0 || !hostIsLoopback;
  const resolveCaller = (key, isLocal) => {
    if (key != null && clientByKey.has(key)) return { name: clientByKey.get(key), ok: true };
    // Legacy single key still works — including strict mode, so a solo user can
    // point clients at a shared host without defining named clients.
    if (proxyApiKey && key === proxyApiKey) return { name: null, ok: true };
    if (!strictClients) {
      // Legacy trust model: loopback callers are trusted; when NO key is
      // configured at all the pool is open (today's no-apiKey behavior).
      if (isLocal || !proxyApiKey) return { name: null, ok: true };
    }
    return { name: null, ok: false };
  };
  if (strictClients) {
    const who = clientByKey.size > 0 ? `${clientByKey.size} named client${clientByKey.size > 1 ? 's' : ''}` : 'non-loopback listen host';
    appendEventLog(`[Maxpool] Strict client auth ON (${who}; loopback bypass removed)`);
  } else if (String(config.proxy?.host) === '0.0.0.0') {
    appendEventLog('[Maxpool] WARNING: listening on every interface (0.0.0.0) with local callers trusted keyless — set proxy.clients to require a key from everyone');
  }

  if (logDir) {
    mkdir(logDir, { recursive: true }).catch(() => {});
  }

  // Reload drain flag. When the worker releases the baton it sets this so every
  // remaining response carries `Connection: close`, retiring the client's
  // keep-alive socket instead of letting it pipeline a NEW request onto a worker
  // that's shutting down. `connection` is hop-by-hop so it's stripped from the
  // upstream response headers — a setHeader here survives the later writeHead.
  let draining = false;

  // Identifies the WORKER process that served a response — proves the supervisor
  // (which holds the socket but does not serve) never swallowed the request. Set
  // before any writeHead; `x-maxpool-*` is informative-only and stripped from
  // upstream-bound request headers elsewhere.
  const workerStamp = String(process.pid);

  // REQUEST-ARRIVAL TIMEOUTS (2026-10-11 outage). Node's defaults (300s request
  // timeout, 30s checking interval) are what fired live — but they must be in the
  // constructor to be settable at all (property assignment after listen is a no-op
  // in Node 20, measured), so they are read here, env-tunable, never mutated later.
  const server = http.createServer({
    requestTimeout: Math.max(1_000, Number(process.env.MAXPOOL_REQUEST_TIMEOUT_MS) || 300_000),
    connectionsCheckingInterval: Math.max(100, Number(process.env.MAXPOOL_CONNECTIONS_CHECK_MS) || 30_000),
  }, async (req, res) => {
    // B1: the deadline is anchored HERE, at the request event, before auth and body buffering.
    const arrivedAt = Date.now();
    try {
      // Disable Nagle on the client socket: flush each SSE event immediately instead
      // of coalescing small writes into bursts. Smooths streaming cadence toward the
      // HTTP/2-direct shape, reducing how often a client terminal's re-render churns
      // on long streams. Same underlying socket as res, so this covers the write path.
      try { req.socket?.setNoDelay(true); } catch { /* socket may already be gone */ }
      try { res.setHeader('x-maxpool-worker', workerStamp); } catch { /* headers sent */ }
      if (draining) {
        try { res.setHeader('Connection', 'close'); } catch { /* headers may be sent */ }
      }
      const privateReplay = req.url === CODEX_REPLAY_PATH || req.url.startsWith(`${CODEX_REPLAY_PATH}?`);
      if (!privateReplay && isCodexClientPath(req.url)) {
        await serveNativeCodex(req, res, ++requestCounter);
        return;
      }
      // Dead-link probe target (2026-11-18): a linked pool pings this every 5 s on a
      // fresh connection to learn the tunnel + event loop are alive. Keyless and
      // data-free on purpose — it must answer before auth, and must never be
      // mistaken for a request to proxy upstream.
      if (req.method === 'GET' && req.url === '/maxpool/ping') {
        res.setHeader('x-maxpool-session-cap-version', '1');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{"ok":true}');
        return;
      }

      // Loop guard (owner D8): a request forwarded by another pool carries a hop
      // count. Refuse beyond MAX_HOPS with a clear error instead of cycling pools.
      const inboundHops = headerValue(req.headers, HOP_HEADER);
      if (inboundHops != null && Number.parseInt(inboundHops, 10) >= MAX_HOPS_SRV) {
        res.writeHead(508, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'request_loop', message: 'Maxpool hop limit reached — two pools are forwarding to each other. Check each pool\'s `pools` config.' } }));
        return;
      }

      // Auth check — per-person clients when configured, legacy single key otherwise.
      // strictClients (clients list present, or a non-loopback listen host) removes
      // the loopback bypass entirely: every caller must present a known key.
      const clientKey = req.headers['x-api-key'];
      const remoteAddr = req.socket.remoteAddress;
      const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const caller = resolveCaller(clientKey, isLocal);

      const rejectUnauthorized = () => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: strictClients ? 'Invalid or missing pool key' : 'Invalid proxy API key' },
        }));
      };

      if (privateReplay) {
        const peer = codexPeerCaller(req, config.proxy);
        if (!peer || !caller.ok || caller.name !== peer || peer === 'legacy-key') {
          rejectUnauthorized();
          return;
        }
        if (req.method !== 'POST' || !headerValue(req.headers, 'x-maxpool-pin-account')
          || req.headers[CODEX_REPLAY_HEADER] !== 'spent') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'A pinned Messages replay is required.' } }));
          return;
        }
        req.url = `/v1/messages${req.url.slice(CODEX_REPLAY_PATH.length)}`;
      }

      // Account screen: a static page with NO data in it — it asks the viewer for
      // their pool key and reads /maxpool/status with it (which stays key-gated
      // below), so serving the shell itself keyless leaks nothing.
      if (req.method === 'GET' && (req.url === '/maxpool/screen' || req.url === '/maxpool/screen/')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(SCREEN_HTML);
        return;
      }

      if (req.method === 'GET' && /^\/maxpool\/last-route(?:\?|$)/.test(req.url)) {
        const address = req.socket.remoteAddress;
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)
          || !((proxyApiKey && clientKey === proxyApiKey) || (strictClients && caller.ok))) {
          rejectUnauthorized();
          return;
        }
        const id = new URL(req.url, 'http://localhost').searchParams.get('messageId');
        const route = accountManager.recentMessageRoutes?.get(id);
        res.writeHead(route ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(route || { error: 'unknown_message' }));
        return;
      }

      // Status exposes account names and quota state, so require the local
      // proxy key even for loopback callers.
      if (req.method === 'GET' && req.url === '/maxpool/status') {
        if (strictClients ? !caller.ok : (proxyApiKey && clientKey !== proxyApiKey)) {
          rejectUnauthorized();
          return;
        }
        // Compact JSON (was pretty-printed: ~2x the bytes, ~1 MB per linked-laptop poll
        // through the tunnel — 2026-11-18 false-outage fix). Same field set. Gzipped
        // when the caller asks for it (every consumer is fetch(), which decodes it).
        // Each row says whether THIS caller may use it (a linked pool polls with its
        // person's key and skips another person's exclusive account).
        const status = accountManager.getStatus();
        accountManager.annotateLinkUsable?.(status, caller.name || (strictClients ? 'legacy-key' : null));
        status.vendorUploads = vendorUploads(config.requestCompression);
        const body = JSON.stringify(status);
        if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
          let gz = null;
          try { gz = await gzipAsync(body); } catch { gz = null; }
          if (gz) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
            res.end(gz);
            return;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Vary': 'Accept-Encoding' });
        res.end(body);
        return;
      }

      // Remote login inject (owner decision D15/D16, 2026-10-30): a linked pool
      // re-authenticates one of ITS accounts through the front door instead of
      // SSH. Any valid key may add or re-auth (one permission level — the door
      // is the per-person key + the audit log, not per-item rules). A uuid
      // match can only ever re-authorize the SAME account (the browser login
      // for X replaces the saved login for X), so no healthy-row refusal:
      // runtime refreshDead lags reality at boot anyway (scratch E2E 2026-10-30:
      // a dead-on-disk row read "healthy" and a real re-auth was refused 409).
      if (req.method === 'GET' && /^\/maxpool\/chatgpt-login(?:\?|$)/.test(req.url)) {
        if (strictClients ? !caller.ok : (!proxyApiKey || clientKey !== proxyApiKey)) {
          rejectUnauthorized();
          return;
        }
        const query = new URL(req.url, 'http://localhost').searchParams;
        const name = query.get('name');
        const prior = name ? config.accounts?.find(a => a.name === name) : null;
        if (prior && prior.provider !== 'codex') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'name_taken' }));
          return;
        }
        let hostId;
        if (query.get('native') !== '1') {
          await atomicConfigUpdate(diskConfig => {
            hostId = diskConfig.chatgptHostId ||= 'urn:uuid:' + randomUUID();
          });
          config.chatgptHostId = hostId;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        const identity = prior && (query.get('native') === '1'
          ? { provider: 'codex', codexAuth: prior.codexAuth, accountUuid: prior.accountUuid,
            organizationUuid: prior.organizationUuid, codexAccountId: prior.codexAccountId, model: prior.model }
          : { oauthClientId: prior.oauthClientId, accountUuid: prior.accountUuid, model: prior.model });
        res.end(JSON.stringify({ nativeCodex: true, hostId, ...(identity ? { prior: identity } : {}) }));
        return;
      }

      if (req.method === 'POST' && req.url === '/maxpool/accounts') {
        if (strictClients ? !caller.ok : (proxyApiKey && clientKey !== proxyApiKey)) {
          rejectUnauthorized();
          return;
        }
        // An oauth payload is ~2 KB; cap well above that so a key holder can't grow the heap.
        const chunks = []; let bodyBytes = 0;
        for await (const c of req) {
          bodyBytes += c.length;
          if (bodyBytes > 256 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'too_large' }));
            req.destroy();
            return;
          }
          chunks.push(c);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        const acct = body?.account;
        if (acct && typeof acct.name === 'string') acct.name = safeText(acct.name);
        if (acct && typeof acct.organizationUuid !== 'string') delete acct.organizationUuid;
        // PROVIDER (z.ai/Kimi) adds share this door (2026-11-18): a linked laptop's
        // add-key flow can land the key on the cloud exactly like a browser login.
        // No tokens are logged; the key rides the same authenticated channel.
        if (acct?.type === 'provider') {
          const who = caller.name || 'legacy-key';
          if ((acct.provider !== 'zai' && acct.provider !== 'kimi') || typeof acct.apiKey !== 'string' || !acct.apiKey
              || typeof acct.name !== 'string' || !acct.name.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'Expected {account: {type:"provider", provider:"zai"|"kimi", apiKey, name, secretName?}}' }));
            return;
          }
          // A row left over from a failed disk write (its rollback met an in-flight request)
          // never counts as "exists" — by name OR by key: drop it now, or ask for a retry
          // while it is still busy.
          const unsaved = accountManager.accounts.filter(x => x.notPersisted
            && (x.name === acct.name || (x.type === 'provider' && x.credential === acct.apiKey)));
          for (const row of unsaved) {
            if (accountManager.removeAccount(row.index) === false) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'busy', message: 'That key is still finishing a request — try again in a moment' }));
              return;
            }
          }
          const sameName = accountManager.accounts.find(x => x.name === acct.name);
          if (sameName && !(sameName.type === 'provider' && sameName.credential === acct.apiKey)) {
            // The name is taken by a DIFFERENT key: refuse, never report it as added. A
            // pasted key defaults to "glm primary", so a second key lands here.
            const base = acct.name.replace(/\s+\d+$/, '');
            let n = 2;
            while (accountManager.accounts.some(x => x.name === `${base} ${n}`)) n++;
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'name_taken', message: `The team pool already has "${acct.name}" with a different key — choose another name`, suggestedName: `${base} ${n}` }));
            return;
          }
          const dup = sameName
            || accountManager.accounts.find(x => x.type === 'provider' && x.credential === acct.apiKey);
          if (dup) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: 'exists', name: dup.name }));
            return;
          }
          const { name, provider, apiKey, secretName, modelMap } = acct;
          try {
            // The new entry joins the FULL current list: loadConfigProviders drops every
            // idle config provider that is not in what it is given.
            accountManager.loadConfigProviders([
              ...accountManager.configProviderEntries(),
              { name, provider, token: apiKey, ...(modelMap ? { modelMap } : {}) },
            ]);
            const added = accountManager.accounts.find(x => x.name === name);
            if (added && typeof secretName === 'string' && secretName) added.secretName = secretName;
            await atomicConfigUpdate(diskConfig => {
              if (!Array.isArray(diskConfig.providers)) diskConfig.providers = [];
              // The resolved key is saved too: a pool that cannot read the secret must
              // still serve it. secretName stays as metadata.
              diskConfig.providers.push({ name, provider, apiKey, ...(typeof secretName === 'string' && secretName ? { secretName } : {}) });
            });
            appendEventLog(`[Maxpool] Remote provider add: "${name}" (${provider}) by ${who}`);
          } catch (err) {
            // Not on disk means not added: roll the in-memory row back so a retry adds it
            // for real instead of answering "exists".
            const idx = accountManager.accounts.findIndex(x => x.name === name);
            let rolledBack = idx < 0;
            if (idx >= 0) {
              rolledBack = accountManager.removeAccount(idx) !== false;
              if (!rolledBack) {
                // A request already took the new row: it cannot be removed mid-flight. Take
                // it out of routing and mark it, so the next add replaces it.
                const row = accountManager.accounts[idx];
                row.enabled = false;
                row.notPersisted = true;
              }
            }
            console.error(`[Maxpool] Remote provider add NOT persisted for "${acct.name}" (${rolledBack ? 'rolled back' : 'in use — disabled, replaced on the next add'}): ${err?.message || err}`);
            res.writeHead(507, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'not_persisted', message: "Couldn't save the key to disk. Nothing was added — try again" }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: 'added', name: acct.name }));
          return;
        }
        if (!acct || acct.type !== 'oauth' || typeof acct.accountUuid !== 'string' || !acct.accountUuid ||
            typeof acct.refreshToken !== 'string' || !acct.refreshToken || typeof acct.accessToken !== 'string' || !acct.accessToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'Expected {account: {type:"oauth", accountUuid, accessToken, refreshToken, name?}}' }));
          return;
        }
        const codex = acct.provider === 'codex';
        const nativeCodex = codex && acct.codexAuth === 'native';
        const invalidCredentials = nativeCodex
          ? typeof acct.codexAccountId !== 'string' || !/^[a-z0-9_-]{1,150}$/i.test(acct.codexAccountId)
            || acct.organizationUuid !== acct.codexAccountId || !validCodexCatalog(acct.codexModels)
          : !/^oaiapp_[A-Za-z0-9_-]+$/.test(acct.oauthClientId || '') || acct.organizationUuid !== acct.oauthClientId;
        if (codex && (invalidCredentials || (acct.model != null && !/^[a-z0-9][a-z0-9._-]{0,100}$/i.test(acct.model)))) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_chatgpt_account' }));
          return;
        }
        const who = caller.name || 'legacy-key';
        // Exact match (user + org), else the ONE same-user row with no org yet: a
        // login to a pool saved before organizations were recorded re-authenticates
        // that row and stamps the organization onto it, exactly like the local path.
        // Healing, BOTH directions: (a) an org-bearing login into a pool whose row
        // predates orgs re-authenticates that row and stamps the org onto it; (b) an
        // org-less login from an OLDER client re-authenticates the user's single row
        // (any org) without touching its org. Two rows of the user → ambiguous: add.
        const sameUserRows = accountManager.accounts.filter(a => sameUser(a, acct));
        const amAcct = accountManager.accounts.find(a => sameAccountIdentity(a, acct))
          || (acct.organizationUuid ? organizationUnknownMatch(accountManager.accounts, acct)
            : (sameUserRows.length === 1 ? sameUserRows[0] : null));
        if (amAcct && acct.organizationUuid) amAcct.organizationUuid = acct.organizationUuid;
        const tokenFields = {
          accessToken: acct.accessToken,
          refreshToken: acct.refreshToken,
          expiresAt: typeof acct.expiresAt === 'number' ? acct.expiresAt : Date.now() + 3600_000,
          source: acct.source || 'remote-inject',
          ...(codex ? { provider: 'codex', oauthClientId: acct.oauthClientId, model: acct.model,
            ...(nativeCodex ? { codexAuth: 'native', codexAccountId: acct.codexAccountId, codexModels: acct.codexModels } : {}) } : {}),
        };
        if (amAcct) {
          // In-place revive, mirroring the TUI re-auth field set: fresh tokens
          // BEFORE persisting (the disk writer derives from the AM), refreshDead
          // cleared here or the row stays benched after a successful re-auth.
          amAcct.credential = tokenFields.accessToken;
          amAcct.refreshToken = tokenFields.refreshToken;
          amAcct.expiresAt = tokenFields.expiresAt;
          if (codex) {
            amAcct.oauthClientId = tokenFields.oauthClientId;
            amAcct.model = tokenFields.model;
            amAcct.codexAuth = tokenFields.codexAuth;
            amAcct.codexAccountId = tokenFields.codexAccountId;
            amAcct.codexModels = tokenFields.codexModels;
            delete amAcct.quota.codexModels;
            delete amAcct.quota.codexCatalogCheckedAt;
            amAcct.rateLimitedUntil = null;
            amAcct.cooldownUntil = null;
          }
          amAcct.refreshDead = false;
          if (amAcct.status === 'error') amAcct.status = 'active';
          appendEventLog(`[Maxpool] Remote re-auth: "${amAcct.name}" (uuid ${acct.accountUuid.slice(0, 8)}) by ${who}`);
        } else {
          const entry = newInjectedEntry(acct, tokenFields, accountManager.accounts);
          acct.name = entry.name; // the disk row and config mirror below take the same unique name
          accountManager.addAccount(entry);
          appendEventLog(`[Maxpool] Remote add: "${entry.name}" (uuid ${acct.accountUuid.slice(0, 8)}) by ${who}`);
        }
        try {
          await atomicConfigUpdate(diskConfig => {
            let onDisk = diskConfig.accounts.find(a => sameAccountIdentity(a, acct));
            if (!onDisk && acct.organizationUuid) onDisk = organizationUnknownMatch(diskConfig.accounts, acct);
            if (!onDisk && !acct.organizationUuid) onDisk = diskConfig.accounts.filter(a => sameUser(a, acct)).length === 1
              ? diskConfig.accounts.find(a => sameUser(a, acct)) : null;
            if (onDisk) {
              Object.assign(onDisk, tokenFields);
              if (acct.organizationUuid) onDisk.organizationUuid = acct.organizationUuid;
            } else {
              diskConfig.accounts.push(newInjectedEntry(acct, tokenFields, diskConfig.accounts));
            }
          });
          // Keep the in-memory config mirror in step so a later TUI saveConfig
          // can't clobber the fresh tokens with stale ones.
          // A NEW row must enter the mirror too: the disk sync adds any disk row whose
          // uuid the mirror lacks, so a missing entry became a second live row.
          let mem = (config.accounts || []).find(a => sameAccountIdentity(a, acct));
          if (!mem && acct.organizationUuid) mem = organizationUnknownMatch(config.accounts || [], acct);
          if (!mem && !acct.organizationUuid) mem = (config.accounts || []).filter(a => sameUser(a, acct)).length === 1
            ? (config.accounts || []).find(a => sameUser(a, acct)) : null;
          if (mem) {
            Object.assign(mem, tokenFields);
            if (acct.organizationUuid) mem.organizationUuid = acct.organizationUuid;
          } else if (Array.isArray(config.accounts)) config.accounts.push(newInjectedEntry(acct, tokenFields, config.accounts));
        } catch (err) {
          // A single-use credential write is only "ok" when it is DURABLE: the browser
          // login may have invalidated the previous refresh token, so memory-only means
          // a restart bricks the account while both sides recorded success (council
          // review 2026-10-31). Tell the caller to retry instead of claiming Done.
          console.error(`[Maxpool] Remote inject persisted to memory but NOT disk for uuid ${acct.accountUuid.slice(0, 8)}: ${err?.message || err}`);
          res.writeHead(507, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not_persisted', message: 'Saved in memory only — the pool could not write it to disk. Log in again.' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: amAcct ? 'reauthed' : 'added', name: amAcct ? amAcct.name : (acct.name || acct.accountUuid.slice(0, 8)) }));
        return;
      }

      if (!caller.ok) {
        rejectUnauthorized();
        return;
      }
      // In strict mode the legacy single key is still accepted; label it so its
      // traffic is attributed and logged rather than anonymous.
      req.callerName = caller.name || (strictClients ? 'legacy-key' : null);
      if (isLocal && req.method === 'POST' && /^\/v1\/messages\/?(?:\?|$)/.test(req.url)) {
        const session = headerValue(req.headers, 'x-maxpool-session');
        let message;
        try {
          if (!await admitSessionRequest(capRoot, session, req.callerName)) {
            message = 'Local terminal request cap reached. Disarm the session cap to continue.';
          }
        } catch (err) {
          appendEventLog('[Maxpool] Session cap check failed: ' + safeText(err.message));
          message = 'Unable to check the local terminal request cap.';
        }
        if (message) {
          req.resume();
          res.writeHead(403, { 'content-type': 'application/json', 'x-should-retry': 'false', 'x-maxpool-session-cap': 'blocked' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message } }));
          return;
        }
      }
      // SC22: count ONLY when this pool serves the request upstream. A request
      // later routed to a linked pool is UN-counted at release time (the serving
      // pool owns it) — see the pool-forward path's countRequest(name,{forwarded:true}).
      accountManager.countRequest?.(req.callerName);
      req._caller = req.callerName;

      // Let client token refresh requests pass through to upstream untouched.
      // The proxy manages its own tokens via ensureTokenFresh(); intercepting
      // or rewriting client refreshes would cause token rotation conflicts.
      if (req.method === 'POST' && req.url === '/v1/oauth/token') {
        const reqId = ++requestCounter;
        const ctx = { account: '(oauth relay)', status: null };
        const accepted = hooks.onRequestStart?.(reqId, { method: req.method, path: req.url, sessionKey: headerValue(req.headers, 'x-maxpool-session'), caller: req.callerName || null });
        if (accepted === false) {
          res.writeHead(503, {
            'Content-Type': 'application/json',
            'retry-after': '1',
            Connection: 'close',
          });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'restart_in_progress',
              message: 'Maxpool is restarting — finishing in-flight requests first. This retries automatically; your session is not lost.',
            },
          }));
          return;
        }
        hooks.onRequestRouted?.(reqId, { account: ctx.account });
        try {
          await relayRaw(req, res, upstream);
          ctx.status = res.statusCode;
        } finally {
          hooks.onRequestEnd?.(reqId, {
            method: req.method,
            path: req.url,
            account: ctx.account,
            status: ctx.status,
            caller: req.callerName || null,
          });
        }
        return;
      }

      // Track request
      const reqId = ++requestCounter;
      // sessionKey (from the per-terminal x-maxpool-session header) lets the TUI show
      // how many distinct client sessions the in-flight requests span — so "N in-flight"
      // isn't misread as "N sessions" (subagents of one terminal share one session key).
      const accepted = hooks.onRequestStart?.(reqId, { method: req.method, path: req.url, sessionKey: headerValue(req.headers, 'x-maxpool-session'), caller: req.callerName || null });
      if (accepted === false) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'retry-after': '1',
          Connection: 'close',
        });
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'restart_in_progress',
            message: 'Maxpool is restarting — finishing in-flight requests first. This retries automatically; your session is not lost.',
          },
        }));
        return;
      }

      markFirstByte(res, () => hooks.onRequestFirstByte?.(reqId));

      // The request is now TRACKED (onRequestStart accepted → tui.active +
      // restartController.activeRequests both hold it). EVERYTHING that can throw —
      // including body buffering — must run inside the try whose finally fires
      // onRequestEnd, or a client that dies mid-body-read throws to the OUTER catch
      // and leaks the active entry AND the restart drain counter (hangs a reload's
      // drain). requestInfo starts as {} so the error path never dereferences an
      // undefined (a body-read throw lands before describeRequest runs).
      const ctx = { account: null, status: null };
      let requestInfo = {};
      // Backstop reaper (defense-in-depth for any UNKNOWN future hang the specific
      // TTFB/idle/body/drain guards don't cover). See startIdleRequestReaper.
      const reaperTimer = startIdleRequestReaper(res, reqId, REQUEST_IDLE_MAX_MS, { getRequestInfo: () => requestInfo });
      try {
        // Buffer request body (needed for retry on 429)
        const bodyChunks = [];
        for await (const chunk of req) {
          bodyChunks.push(chunk);
        }
        // A Mac sends the cloud its request gzip-compressed once this pool has said it
        // reads that (LINK_GZIP_HEADER on any earlier reply): the whole conversation is
        // re-sent every turn, and uncompressed it filled home upload links (2026-12-08).
        // Decompressed here, before anything reads the body or the headers, so every
        // later step sees the plain request a client sent.
        const received = Buffer.concat(bodyChunks);
        let body;
        try {
          body = await decodeRequestBody(req, received);
        } catch (err) {
          ctx.status = 400;
          sendErrorResponse(res, requestInfo, 400, { type: 'error', error: { type: 'invalid_request_error', message: err.message } });
          return;
        }
        if (!res.headersSent) res.setHeader(LINK_GZIP_HEADER, `gzip; hop=${String(headerValue(req.headers, HOP_HEADER) || '0').trim()}`);
        // Per-person link protocol: this pool reads an eligible set beside a pin and names
        // the account it served (bound to the hop it received, like the gzip header).
        if (!res.headersSent) res.setHeader(LINK_PER_PERSON_HEADER, `v1; hop=${String(headerValue(req.headers, HOP_HEADER) || '0').trim()}`);
        const retryConfig = { ...DEFAULT_RETRY, ...(config.retry || {}) };
        const queueConfig = { ...DEFAULT_QUEUE, ...(config.queue || {}) };
        const canRetryBufferedBody = body.length <= retryConfig.maxRetryBufferBytes;
        requestInfo = describeRequest(req, body);
        // The client's own gzip form goes on as it came wherever the body is sent unchanged.
        if (body !== received) requestInfo._compressed = { src: body, encoding: 'gzip', out: received };
        // Request clock: the direct client-gone line ("Client left after Xs" — request
        // age) and the retry-same patience rule read it. (The link path reports time on
        // THIS account, from lease.startedAt.) Was never set, so every direct-path
        // client-gone line read 0.0s.
        requestInfo.startedAt = Date.now();
        // B1: non-streaming only; a request with no usable patience header gets NO deadline.
        if (!requestInfo.stream) {
          const dl = computeDeadline(req.headers, arrivedAt);
          if (dl) {
            requestInfo.deadlineAt = dl.deadlineAt;
            requestInfo.deadlineSource = dl.source;
            requestInfo.deadlinePoolSupplied = dl.poolSupplied;
          }
        }
        const maxQueuedBodyBytes = queueConfig.maxQueuedBodyBytes == null
          ? Infinity
          : Math.max(0, Number(queueConfig.maxQueuedBodyBytes) || 0);
        const canQueueBufferedBody = body.length <= maxQueuedBodyBytes;
        if (!canQueueBufferedBody) {
          requestInfo.queueBlockedReason = `request body ${body.length} bytes exceeds queue.maxQueuedBodyBytes ${maxQueuedBodyBytes}`;
        }
        requestInfo.client = clientApp(req.headers);
        // Z Code cannot be told to send a profile, and without one a request may use Claude
        // accounts only. Set on the headers, so a linked pool reads the same.
        if (requestInfo.client === 'zcode' && !headerValue(req.headers, 'x-maxpool-profile')) req.headers['x-maxpool-profile'] = 'all';
        requestInfo.profile = getMaxpoolProfile(req.headers);
        if (requestInfo.profile === 'codex' || requestInfo.openAIModel) requestInfo.onlyProvider = 'codex';
        const explicitProvider = headerValue(req.headers, 'x-maxpool-provider');
        if (!requestInfo.onlyProvider && ['claude', 'zai', 'kimi', 'codex'].includes(explicitProvider)) {
          requestInfo.onlyProvider = explicitProvider;
        }
        // PIN (owner D8 per-account shape): a linked pool chose a specific account
        // here. Honored only for an authenticated NAMED client — an anonymous/legacy
        // caller can't steer routing. Applied by selection as an exclusive filter.
        const pin = headerValue(req.headers, 'x-maxpool-pin-account');
        if (pin && req.callerName && req.callerName !== 'legacy-key') {
          requestInfo.pinAccount = String(pin);
          // The provider the chat belongs to, as the linked pool that sent the pin read it.
          const origin = String(headerValue(req.headers, CHAT_PROVIDER_HEADER) || '');
          if (CHAT_PROVIDERS.has(origin)) requestInfo.linkOrigin = origin;
          // The hop the pin arrived on: >0 means a linked pool sent it (a bare one is an
          // older Mac's "legacy pin"); 0 is a client's own explicit pin.
          requestInfo.pinHop = String(headerValue(req.headers, HOP_HEADER) || '0').trim();
          // Only a named, authenticated one-hop pin can carry the edge's replay state.
          if (requestInfo.pinHop === '1' && requestInfo.codexCompatible) {
            requestInfo.codexReplayOptIn = req.headers[CODEX_REPLAY_HEADER] === '1';
            requestInfo.codexReplayUsed = req.headers[CODEX_REPLAY_HEADER] === 'spent';
          }
          // NEGOTIATED PIN (per-person link protocol): a new Mac sends the cloud rows it
          // would accept beside its pick, and whether its pick is the conversation's warm
          // holder. Selection decides per person; with the switch off the pin is plain.
          // Read only while this pool's switch is on: off, the set is ignored and the pin is
          // plain in every respect (refusal evidence, served-account ping), as v1.24.136.
          const eligible = accountManager.perPerson?.config().enabled === true
            ? parseEligibleNames(headerValue(req.headers, PIN_ELIGIBLE_HEADER)) : null;
          if (eligible) {
            requestInfo.pinEligible = eligible;
            requestInfo.pinWarm = String(headerValue(req.headers, PIN_WARM_HEADER) || '') === '1';
          }
          // SHARE AS LAST RESORT across pools: the linked pool has another route that needs
          // no overlap, so this pool answers "overlap" instead of running beside someone.
          requestInfo.sharingNoOverlapFirst = String(headerValue(req.headers, SHARING_HEADER) || '') === 'no-overlap-first';
        }
      else if (pin) {
        // A pin from a legacy-key link is silently dropped — the local pool has
        // already made mirror-specific decisions on it. Name the misconfiguration
        // once instead (council review 2026-10-31: no warning fired anywhere).
        console.error('[Maxpool] x-maxpool-pin-account dropped: the link authenticated with the remote\'s legacy apiKey — mint a named client key (proxy.clients) so pins and per-person attribution work');
      }
        if (privateReplay && (!requestInfo.codexCompatible || !requestInfo.codexReplayUsed)) {
          ctx.status = 400;
          sendErrorResponse(res, requestInfo, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'A pinned Messages replay is required.' } });
          return;
        }
        requestInfo.sessionKey = headerValue(req.headers, 'x-maxpool-session');
        requestInfo.caller = req._caller || null;
        // Affinity key = terminal + conversation. Works without the session header
        // too (bare `claude`, teammates' launchers): the conversation hash alone.
        requestInfo.affinityKey = requestInfo.conversationHash
          ? `${requestInfo.sessionKey || ''}:${requestInfo.conversationHash}` : null;
        if (req.method === 'POST' && /^\/v1\/messages(?:\?|$)/.test(req.url) && requestInfo.model) {
          const session = requestInfo.sessionKey || requestInfo.codexCacheThreadId;
          requestInfo.modelRequest = true;
          requestInfo._service = accountManager.routingService?.begin({
            peer: Number(inboundHops) > 0, session: session ? JSON.stringify([requestInfo.caller, session]) : null,
          });
        }
        if (requestInfo.isCountTokens && (requestInfo.onlyProvider === 'codex'
          || accountManager.pinnedSessionProvider?.(requestInfo) === 'codex'
          || (requestInfo.profile === 'all'
            && accountManager.accounts.some(a => a.provider === 'codex')
            && !accountManager.hasAvailableRoute(requestInfo)
            && accountManager.hasAvailableRoute({ ...requestInfo, codexCompatible: true, onlyProvider: 'codex' })))) {
          ctx.status = 200;
          res.writeHead(200, { 'Content-Type': 'application/json', 'x-maxpool-token-count': 'estimated' });
          res.end(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(body.length / 4)) }));
          return;
        }
        accountManager.preferClaudeEndpoint?.(requestInfo);
        // Read per request (not captured at boot) so a config flip + seamless reload
        // takes effect on the next request with no restart.
        requestInfo.providerThinkingScrub = Boolean(config.providerThinkingScrub);
        // On unless switched off: each account presents as one fixed Claude Code install.
        requestInfo.accountIdentity = config.accountIdentity !== false;
        requestInfo.requestCompression = config.requestCompression;
        // The CLIENT tells us how long it will wait — the only source that is actually
        // true. A `cc` session exports CLAUDE_STREAM_IDLE_TIMEOUT_MS=3h and forwards it
        // here; a bare `claude` sends nothing and keeps the conservative 240s default,
        // which is correct for it (its watchdog dies at a hard 300s regardless).
        // Held at 80% so maxpool always gives up fractionally BEFORE the client does,
        // turning a silent client-side death into an honest retryable 429.
        const clientIdleMs = Number(headerValue(req.headers, 'x-maxpool-client-stream-idle-ms'));
        if (Number.isFinite(clientIdleMs) && clientIdleMs > 300_000) {
          requestInfo.clientToleranceMs = Math.floor(clientIdleMs * 0.8);
        }
        // (Removed a FALSE "provider fallback disabled for signed thinking" log here: it
        // fired on every thinking `all` request but was untrue under the default
        // when-exhausted/always policies — providers DO serve thinking requests — and it
        // repeatedly misdirected diagnosis of the "Stream idle timeout" reports.)
        prepareRuntimeProviders(accountManager, req.headers);

        await forwardRequest(
          req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, new Set(),
        );
      } catch (err) {
        ctx.status = ctx.status || 502;
        console.error('[Maxpool] Unhandled error:', err);
        // Only attempt an error body if the socket is still writable — a client
        // that aborted during body-read leaves res destroyed; writing then throws.
        if (!res.destroyed && !res.writableEnded && !res.headersSent) {
          sendErrorResponse(res, requestInfo, 502, {
            type: 'error',
            error: { type: 'proxy_error', message: 'Internal proxy error' },
          });
        }
      } finally {
        clearInterval(reaperTimer);
        const cancelled = requestInfo._clientCancelled || ctx.status === 499 || (res.destroyed && !res.writableFinished);
        if (ctx.codexReplayMoved) {
          const completed = requestInfo._service?.terminal === 'completed' && !requestInfo._service.denied
            && ctx.status >= 200 && ctx.status < 300 && res.writableFinished && !cancelled;
          console.log(`[Maxpool] codex_502_recovery ${completed ? 'completed' : 'not_completed'}`);
        }
        finishInference(requestInfo._service, ctx.status, cancelled);
        accountManager.noteClientOutcome?.(requestInfo, ctx.status);
        hooks.onRequestEnd?.(reqId, {
          method: req.method, path: req.url,
          account: ctx.account, status: ctx.status,
          caller: req.callerName || null,
          // Join keys for cache analysis (2026-11-08): which conversation each turn
          // belonged to, so a turn's account is exact instead of a timestamp guess.
          conversation: requestInfo?.conversationHash || null,
          sessionKey: headerValue(req.headers, 'x-maxpool-session') || null,
          // D (2026-11-10): the first REAL upstream byte (the fetch resolve), for
          // the TUI's ttfb= tag. Prefer this over the client-write stamp: a queued
          // request's heartbeat commits writes LONG before upstream answers.
          firstUpstreamByteAt: requestInfo?._firstUpstreamByteAt ?? null,
          upstreamForwardStartAt: requestInfo?._upstreamForwardStartAt ?? null,
          // B8: makes the non-streaming share measurable. null = no request shape was ever parsed.
          // F9: only the message-creating call (POST /v1/messages) has a streaming shape — count_tokens and GETs
          // must not read as "non-streaming" and swamp the share.
          stream: requestInfo?.method === 'POST' && /^\/v1\/messages(?:\?|$)/.test(String(req.url || '')) ? Boolean(requestInfo.stream) : null,
          // The served attempt's cache figures, for the `cache r… w… in…` line tag.
          cacheUsage: requestInfo && !requestInfo.isCountTokens && (requestInfo._capacityInput || requestInfo._capacityCacheRead || requestInfo._capacityCacheCreation)
            ? { input_tokens: requestInfo._capacityInput || 0, cache_read_input_tokens: requestInfo._capacityCacheRead || 0, cache_creation_input_tokens: requestInfo._capacityCacheCreation || 0 }
            : null,
        });
      }
    } catch (err) {
      console.error('[Maxpool] Unhandled error:', err);
    }
  });

  // Begin reload drain: every subsequent response gets `Connection: close` so
  // keep-alive clients retire their socket and don't pipeline a new request onto
  // this releasing worker.
  server.maxpoolBeginDrain = () => {
    draining = true;
    accountManager.sessionProviderDrain = true;
    serveNativeCodex.beginDrain();
  };

  // STALLED-UPLOAD ANSWER (2026-10-11 outage). When a request body never finishes
  // arriving, Node's requestTimeout fires and its default handler writes a BODY-LESS
  // `408 Request Timeout`, which Claude Code surfaces as the opaque "API Error: 408
  // status code (no body)" (1,711 of them overnight, while the Mac's network stack
  // was starved). Answer with the standard Anthropic error envelope instead, naming
  // the actual cause, so the user sees a real message and the CLI treats it like any
  // other retryable API error. Every other client error keeps Node's own handling.
  server.on('clientError', (err, socket) => {
    if (err?.code === 'ERR_HTTP_REQUEST_TIMEOUT' && socket.writable && !socket._httpMessage?.headersSent) {
      const body = JSON.stringify({
        type: 'error',
        error: {
          type: 'request_timeout',
          message: 'Maxpool did not receive the full request in time (the upload stalled — usually a network problem on this machine). Retrying should work once the network recovers.',
        },
      });
      // end-then-DESTROY: a half-closed socket kept parsing, so a client that resumed its
      // upload after the 408 got its request forwarded upstream anyway — a duplicate,
      // possibly billed call (red-team 2026-10-12, finding 6).
      socket.end(`HTTP/1.1 408 Request Timeout\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy());
      return;
    }
    socket.destroy(err);
  });

  return server;
}

/**
 * Relay a request to upstream with no header rewriting — pure passthrough.
 */
/** The account a remote login adds: one Claude user in one organization, plus its tokens. */
function newInjectedEntry(acct, tokenFields, existing = []) {
  // Two organizations of one user must never share a name: name-keyed lookups
  // (disk sync, config writer) would write one org's tokens over the other's.
  let name = acct.name || acct.accountUuid.slice(0, 8);
  if (existing.some(a => !sameAccountIdentity(a, acct) && a.name === name)) {
    const type = String(acct.orgType || '').replace(/^claude_/, '');
    const suffix = type || '2';
    let n = 2;
    while (existing.some(a => a.name === `${name} (${suffix}${n > 2 ? ' ' + n : ''})`)) n++;
    name = `${name} (${suffix}${n > 2 ? ' ' + n : ''})`;
  }
  const entry = { name, type: 'oauth', accountUuid: acct.accountUuid, enabled: true, ...tokenFields };
  if (acct.organizationUuid) entry.organizationUuid = acct.organizationUuid;
  if (entry.provider === 'codex') entry.priority = 30;
  return entry;
}

async function relayRaw(req, res, upstream) {
  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  const body = Buffer.concat(bodyChunks);

  try {
    const upstreamRes = await fetch(`${upstream}${req.url}`, {
      method: req.method,
      headers: {
        'content-type': req.headers['content-type'] || 'application/json',
        'accept': req.headers['accept'] || 'application/json',
        'user-agent': req.headers['user-agent'] || 'node',
      },
      body: body.length > 0 ? body : undefined,
    });

    const responseBody = await upstreamRes.text();
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key === 'transfer-encoding' || key === 'connection') continue;
      if (key === CODEX_REPLAY_HEADER) continue;   // hop-specific private verdict: never forwarded
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(responseBody);
  } catch (err) {
    console.error('[Maxpool] Raw relay error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}


function logTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

async function writeRequestLog(logDir, reqId, sections) {
  if (!logDir) return;
  const ts = logTimestamp();
  const filename = `${ts}_${String(reqId).padStart(5, '0')}.log`;
  try {
    await writeFile(join(logDir, filename), sections.join('\n\n'), 'utf-8');
  } catch (err) {
    console.error(`[Maxpool] Failed to write log: ${err.message}`);
  }
}

function formatHeaders(headers) {
  if (headers.entries) {
    return [...headers.entries()].map(([k, v]) => `  ${k}: ${v}`).join('\n');
  }
  return Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n');
}

async function redeemCodexForRequest(req, res, requestInfo, hooks) {
  if (!hooks.redeemCodexForRequest || !requestInfo.codexCompatible || requestInfo.pinAccount || requestInfo.codexReplayUsed
    || requestInfo._codexResetConsidered || req.aborted || res.destroyed || clientHasRealBytes(res, requestInfo)) return false;
  if (requestInfo.deadlineAt != null && requestInfo.deadlineAt - Date.now() < 10_000) return false;
  requestInfo._codexResetConsidered = true;
  try {
    return (await hooks.redeemCodexForRequest(requestInfo))?.redeemed === true;
  } catch {
    return false;
  }
}

async function forwardRequest(
  req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir,
  retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
) {
  const configuredAttempts = Number(retryConfig.maxAttemptsPerRequest) || accountManager.accounts.length;
  // A Codex 502 move consumes the last replay across both pools. No queue reset,
  // retry-same or follow-on account selection may extend it.
  if (requestInfo.codexReplayUsed) {
    canRetryBufferedBody = false;
    canQueueBufferedBody = false;
  }
  const maxAttempts = requestInfo.codexReplayUsed ? 1 : Math.max(1, configuredAttempts);
  // Which attempt of this request this step is. A step is judged on what ITS OWN
  // attempt delivered to the client, never on an earlier one's.
  const attempt = requestInfo._attemptSeq = (requestInfo._attemptSeq ?? 0) + 1;
  // A body REPAIR (strip a block, convert a tool pair, downgrade effort) is not an
  // account failover — it re-sends a FIXED body and consumes no account. Charging both
  // to one budget sized by ACCOUNT COUNT meant a 1-account fleet could never repair
  // anything and a 2-account fleet got exactly one repair, while the chain is now six
  // deep. Each repair latches its own flag, so this budget is a backstop, not the bound.
  const repairCount = requestInfo.repairCount || 0;
  const canRepairBody = repairCount < 6 && !clientHasRealBytes(res, requestInfo);

  // PRE-STRIP a session already known to carry provider-authored thinking. The client
  // resends the whole poisoned history every turn, so without this each turn pays another
  // rejected round-trip before the reactive repair kicks in. Latched by the first repair.
  // Apply the effort level this session's model already proved it accepts, so later turns
  // skip the rejected round-trip entirely (the client resends the same setting every turn).
  if (retryCount === 0 && !requestInfo.effortRepaired) {
    const latched = accountManager.getSessionEffort?.(requestInfo.sessionKey, requestInfo.model);
    if (latched) {
      const pre = repairEffort(body, latched.effort ? 'downgrade' : 'drop',
        latched.effort ? `Supported levels: ${latched.effort}` : '');
      if (pre.body) {
        body = pre.body;
        requestInfo = { ...requestInfo, effortRepaired: true };
      }
    }
  }

  // A session whose history already carried an unreadable image: repair before sending,
  // so each later turn does not pay a rejected round-trip first.
  const imageKey = damagedImageKey(requestInfo);
  if (retryCount === 0 && !requestInfo.imagesRepaired && imageKey && damagedImageSessions.has(imageKey)) {
    const pre = replaceUnreadableImages(body);
    if (pre.body) {
      body = pre.body;
      // In place: the outer handler keeps reading this object after we return.
      requestInfo.imagesRepaired = true;
      // Never re-arm a retry that was switched off on purpose (a spent Codex replay).
      if (!requestInfo.codexReplayUsed) canRetryBufferedBody = canRetryBufferedBody || body.length <= retryConfig.maxRetryBufferBytes;
      markDamagedImageSession(imageKey);
      console.log(`[Maxpool] Replaced ${pre.replaced} unreadable image(s) before sending [sess ${String(imageKey).slice(0, 8)}]`);
    }
    // A clean body does not clear the latch: a sibling request on the same session header
    // (a subagent, a title call) carries no image, and clearing would make the next main
    // turn pay a rejected send again. The bounded set ages the key out.
  }

  // ALSO repairs a transcript maxpool predicts Anthropic will reject (a provider web
  // search). That prediction happens BEFORE any request is sent and bars every Claude
  // account, so the reactive repair in the 4xx handler could never be reached for it —
  // the session stayed exiled to GLM/Kimi, or got NO ROUTE AT ALL when they're disabled
  // (8 healthy Claude accounts idle while the user is told nothing is available).
  // Repairing here, ahead of routing, is what makes that case recoverable.
  if (retryCount === 0 && !requestInfo.thinkingStripped
    && (requestInfo.anthropicIncompatible
      || accountManager.isSessionThinkingContaminated?.(requestInfo.sessionKey))) {
    const pre = stripForeignThinkingBlocks(body);
    if (pre.body) {
      body = pre.body;
      requestInfo = { ...requestInfo, thinkingStripped: true };
      // Never hide a repair (Anthropic gateway guidance): this pre-strip rewrites the
      // request body on EVERY turn of a latched session and was silent — the only
      // visible trace was the one-time latch line, so per-turn rewrites (each a cache
      // prefix change) were uncountable. One line per rewrite, same prefix as the
      // reactive repair so a single grep counts both.
      console.log(`[Maxpool] Recovering session on Claude: pre-strip removed ${pre.removed} provider thinking block(s), converted ${pre.converted} provider search block(s) [sess ${String(requestInfo.sessionKey || '?').slice(0, 8)}]`);
      if (pre.converted) {
        // The body now replays cleanly on Claude, so drop the predictive verdict —
        // otherwise routing still exiles it and _noteRequestPolicy latches it sticky.
        requestInfo = { ...requestInfo, anthropicIncompatible: false };
        // And un-latch a session pinned by an EARLIER turn: the sticky policy is ORed in
        // and never downgrades, so without this the user's already-broken sessions stay
        // pinned forever even though we can now repair them.
        accountManager.clearSessionIncompatible?.(requestInfo.sessionKey);
      }
    }
  }

  // Select account
  // D3/D5: a retry-same attempt's line waits for THIS acquire — the token is what
  // actually happened (acquireAccount consumes the one-shot hint either way).
  const pendingSame = requestInfo.pendingRetrySame || null;
  requestInfo.pendingRetrySame = null;
  // A cloud row this request already gave up waiting on stays out while it is still
  // busy — including after a queue resume, whose fresh exclusion set would re-pick it.
  // (Gated on the same pinBusyUntil hasAvailableRoute reads, so the two never disagree.)
  if (requestInfo._busyExcluded) {
    const now = Date.now();
    for (const a of accountManager.accounts) {
      if (requestInfo._busyExcluded.has(a.name) && a.pinBusyUntil > now) excludedIndexes.add(a.index);
    }
  }
  const lease = accountManager.acquireAccount(requestInfo, excludedIndexes);
  // `let`: a negotiated link hop re-points it at the cloud row that really served (below).
  let account = lease?.account;
  // Per-person link protocol (cloud side): name the account this request is served on, so
  // the Mac books the right row. Set on every acquire; a failover overwrites it.
  if (account && !account.remote && requestInfo.pinAccount != null && !res.headersSent) {
    try { res.setHeader(SERVED_ACCOUNT_HEADER, encodeURIComponent(account.name)); } catch { /* headers sent */ }
  }
  if (account && requestInfo._service) {
    const trace = requestInfo._service;
    trace.terminal = null;
    trace.answer = trace.rejected = false;
    trace.limited = false;
    trace.denied = false;
    trace.usage = null;
    trace.route(account.name);
  }
  requestInfo._hop = retryCount;
  // The sticky-wait retry pin is good for exactly this one acquire.
  if (requestInfo._stickyPin) {
    requestInfo.pinnedAccountName = requestInfo._stickyPinPrev ?? null;
    requestInfo._stickyPin = false;
  }
  if (pendingSame && account) {
    if (account.name === pendingSame.account) logFailedAttempt(pendingSame.account, pendingSame.kind, pendingSame.detail, 'retry-same');
    else logFailedAttempt(pendingSame.account, pendingSame.kind, `${pendingSame.detail}; same account refused by selection, served by "${account.name}"`, 'moved');
  }
  if (!account) {
    const redeemed = await redeemCodexForRequest(req, res, requestInfo, hooks);
    if (redeemed && !clientHasRealBytes(res, requestInfo)) {
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
    }
    const queued = await queueAndRetry(
      'no eligible account/provider currently available',
      req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
      retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'quota',
      ...(pendingSame ? [{ attempt: [pendingSame.account, pendingSame.kind, `${pendingSame.detail}; same account refused by selection, no route free`] }] : []),
    );
    if (queued) return;

    if (requestInfo.pinAccount != null) {
      ctx.status = 503;
      const busy = Boolean(requestInfo.pinRefusedBusy);
      const pinned = accountManager.accounts.find(a => !a.remote && a.name === requestInfo.pinAccount);
      if (pinned && requestInfo._service) {
        requestInfo._service.refusedOn(pinned.name);
        if (busy) requestInfo._service.denied = 'concurrencyDenied';
      }
      ctx.account = `(pinned ${requestInfo.pinAccount} ${busy ? 'busy' : 'unavailable'})`;
      try {
        res.setHeader('retry-after', busy ? '2' : '30');
        // Machine-readable cause + depth for the linked pool (additive; old pools ignore them).
        res.setHeader('x-maxpool-pin-refusal', requestInfo.pinRefusal || 'unavailable');
        if (pinned) {
          res.setHeader('x-maxpool-pin-inflight', String(pinned.inFlight || 0));
          // The account's depth limit now (same as getStatus().pinBusyAt).
          res.setHeader('x-maxpool-pin-limit', String(accountManager.pinDepthLimit(pinned)));
        }
      } catch { /* headers sent */ }
      sendErrorResponse(res, requestInfo, 503, { type: 'error', error: {
        type: busy ? 'pinned_account_busy' : 'pinned_account_unavailable',
        message: `Account "${requestInfo.pinAccount}" is ${busy ? 'busy' : 'not available'} right now` } });
      return;
    }
    ctx.status = 429;
    ctx.account = '(none available)';
    const retryPlan = accountManager.nextRetryForRequest?.(requestInfo, new Set()) || {};
    if (requestInfo._service) requestInfo._service.denied ||= capacityDenial(retryPlan);
    const willRecoverSoon = Number.isFinite(retryPlan.retryAfterMs);
    // CLI-RETRIABLE CAP (2026-10-11 "bricked sessions"). The real soonest reset can
    // be hours out; sending `retry-after: 10800` makes Claude Code's SDK treat the
    // 429 as terminal (binary-verified 2.1.296: a plain rate_limit 429 whose
    // retry-after exceeds 60s + 25% headroom aborts with tengu_api_retry_after_too_long
    // — it neither sleeps nor retries; the turn dies and the session looks dead).
    // The pool has ALREADY decided not to hold this request, so the honest and
    // useful header is "retry soon": every SDK retries ≤60s values with backoff,
    // and the pool answers again immediately with a fresh estimate. The body text
    // still carries the real wait.
    // Header = CLI-retriable cap; message = the REAL wait (2026-10-12: the capped
    // number leaked into the text as "Retry in ~1m" while the real wait was ~1h).
    const retryAfter = clientRetryAfterSeconds(retryPlan.retryAfterMs);
    const realWaitS = willRecoverSoon ? Math.max(1, Math.ceil(retryPlan.retryAfterMs / 1000)) : 60;
    // Surface the routing decision (logs go to the TUI; this is the only record
    // of WHY a request was rejected rather than queued).
    console.log(`[Maxpool] No route for request — returning 429 (cause: ${retryPlan.cause || 'unavailable'}, recovers-soon: ${willRecoverSoon})`);
    sendErrorResponse(res, requestInfo, 429, {
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: unavailableMessage(accountManager, requestInfo, realWaitS, willRecoverSoon),
      },
    }, { 'retry-after': String(retryAfter) });
    return;
  }

  // The admission (if this was a resumed queued request) has now been CONSUMED —
  // it got its account. Clear queueAdmitted so any subsequent internal failover
  // recursion (excludedIndexes path) re-enters the fairness gate as a normal
  // waiter instead of preferentially jumping ahead of the FIFO for the rest of
  // this request's failover chain.
  requestInfo.queueAdmitted = false;
  requestInfo._clientRes = res;   // B10: lets the shared chokepoints see the client socket

  // Abort the upstream fetch and release the lease if the CLIENT disconnects during
  // the pre-response window (token refresh + connect + waiting for the upstream's
  // first byte). Without this, a client that drops mid-flight leaves account.inFlight
  // pinned until the fetch resolves on its own (~undici body timeout), benching
  // scarce capacity — acute for the hold feature, which targets already-scarce
  // accounts. The listener is removed once the response arrives; mid-stream
  // disconnects are handled by streamResponse's res.destroyed checks.
  const clientGone = new AbortController();
  const onClientClose = () => clientGone.abort();
  res.once('close', onClientClose);
  const releaseOnClientGone = () => {
    res.off('close', onClientClose);
    // The client vanished — we never got an upstream answer, so this carries ZERO
    // evidence about Anthropic's health. Hand the recovery probe back instead of
    // letting releaseAccount score it as a FAILED probe (which would re-arm the
    // fleet-wide throttle for 5s on every disconnect — a second deadlock amplifier).
    accountManager.relinquishUpstreamProbe?.(lease);
    accountManager.releaseAccount(lease);
    clearQueueHeartbeat(requestInfo);
    accountManager.removeQueuedRequest?.(requestInfo);
  };

  // Track which account handles this request
  ctx.account = account.name;
  requestInfo._routeProvider = account.provider;
  requestInfo._routeModel = null;
  requestInfo._routeMessageId = null;
  hooks.onRequestRouted?.(reqId, { account: account.name });

  // SAFEGUARD-REFUSAL REROUTE (2026-09-14): arm the stream-side hold only for Anthropic
  // accounts on a streaming turn we could still fail over (nothing written yet). A
  // provider has its own classifier and never emits this stop_reason, so holding its
  // first events would be pure latency. See streamResponse + classifyHeldStreamPrefix.
  requestInfo._refusalRerouteEligible = account.type !== 'provider' && account.provider !== 'codex'
    && canRetryBufferedBody
    && !clientHasRealBytes(res, requestInfo);

  // Refresh OAuth token if needed
  const tokenReady = await accountManager.ensureTokenFresh(account.index);
  if (clientGone.signal.aborted) { releaseOnClientGone(); return; }
  if (!tokenReady) {
    // Token refresh failed (not a client disconnect). This frame is leaving via
    // recursion / queue / error WITHOUT reaching the post-fetch off() — drop the
    // 'close' listener now so it doesn't accumulate one-per-failover-hop on `res`
    // (MaxListenersExceededWarning + leak); the recursive/resumed frame registers
    // its own.
    res.off('close', onClientClose);
    // Token refresh failed — the request never reached Anthropic, so this is no
    // evidence about upstream health. Relinquish rather than fail the probe.
    accountManager.relinquishUpstreamProbe?.(lease);
    accountManager.releaseAccount(lease);
    excludedIndexes.add(account.index);
    if (
      retryCount + 1 < maxAttempts &&
      hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
    ) {
      logFailedAttempt(account.name, 'token_refresh', 'OAuth token refresh unavailable', 'moved');
      return forwardRequest(
        req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
      );
    }

    const queued = await queueAndRetry(
      `OAuth token refresh unavailable for "${account.name}"`,
      req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
      retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'quota',
      { attempt: [account.name, 'token_refresh', 'OAuth token refresh unavailable; no other route'] },
    );
    if (queued) return;

    ctx.status = 401;
    sendErrorResponse(res, requestInfo, 401, {
      type: 'error',
      error: {
        type: 'authentication_error',
        message: `Claude account "${account.name}" could not refresh its OAuth token. Run maxpool accounts -v or log in again.`,
      },
    });
    return;
  }

  if (accountManager.beginSessionProviderAttempt?.(lease) === false) {
    res.off('close', onClientClose);
    accountManager.relinquishUpstreamProbe?.(lease);
    accountManager.releaseAccount(lease, { neutral: true });
    ctx.status = 503;
    sendErrorResponse(res, requestInfo, 503, { type: 'error', error: {
      type: 'restart_in_progress', message: 'Maxpool is handing off this session. Retry on the new worker.',
    } }, { 'retry-after': '1' });
    return;
  }

  // Build upstream request headers
  const isOAuth = account.type === 'oauth';
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    if (lk.startsWith(MAXPOOL_HEADER_PREFIX)) continue;
    if (lk === 'x-api-key') continue;
    if (lk === 'content-length') continue;
    if (account.stripBetaHeaders && lk === 'anthropic-beta') continue;
    // Strip accept-encoding: Node fetch auto-decompresses, which would
    // mismatch the Content-Encoding header we forward to the client
    if (lk === 'accept-encoding') continue;
    headers[key] = value;
  }

  if (account.authHeader === 'authorization' || account.type === 'provider' || isOAuth) {
    headers['authorization'] = `Bearer ${account.credential}`;
    delete headers['x-api-key'];
  } else if (account.authHeader === 'x-api-key' || !isOAuth) {
    headers['x-api-key'] = account.credential;
    delete headers['authorization'];
  }
  if (requestInfo.accountIdentity && !account.remote) normalizeClientHeaders(headers);

  // POOL LINK (owner D8): this "account" is another maxpool. Forward the raw
  // request to it with the person's key, a stepped hop header, and the client's
  // session header preserved — the remote pool does its own account selection,
  // so no body rewriting, no credential substitution.
  if (account.remote) {
    const hop = nextHopCount(headerValue(req.headers, HOP_HEADER));
    if (hop == null) {
      accountManager.releaseAccount(lease, { neutral: true });
      ctx.status = 508;
      sendErrorResponse(res, requestInfo, 508, { type: 'error', error: { type: 'request_loop', message: 'Maxpool hop limit reached — pools are forwarding in a circle.' } });
      return;
    }
    const linkHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lk) || lk === 'content-length' || lk === 'host' || lk === 'connection') continue;
      // NEVER forward the client's provider credentials to a linked pool (live finding
      // 2026-10-29: `cc all` sends x-maxpool-zai-token / x-maxpool-kimi-token and the
      // cloud pool turned them into runtime accounts — a key the owner had disabled
      // locally went live remotely). The remote pool owns its own accounts.
      if (/^x-maxpool-(zai|kimi)-/.test(lk)) continue;
      if (lk === 'x-maxpool-pin-account') continue;   // M4: only this pool sets a pin
      if (lk === SHARING_HEADER) continue;             // hop-specific: only this pool sets it, below
      if (lk === CHAT_PROVIDER_HEADER) continue;      // only this pool says which provider a chat belongs to
      if (lk === PIN_ELIGIBLE_HEADER || lk === PIN_WARM_HEADER
        || lk === 'x-teamclaude-pin-eligible' || lk === 'x-teamclaude-pin-warm') continue; // only this pool offers rows
      if (lk === 'x-maxpool-deadline-ms') continue;   // B4: ONE number — this hop computes its own below
      if (lk === CODEX_REPLAY_HEADER || lk === 'x-teamclaude-codex-replay') continue;   // hop-specific: only this pool sets it, below
      linkHeaders[k] = v;
    }
    linkHeaders[HOP_HEADER] = String(hop);
    // person's pool key: the link row holds it; a mirror row carries its link's key
    linkHeaders['x-api-key'] = account.remote ? account.remote.key : account.credential;
    delete linkHeaders.authorization;
    if (account.remote) {
      linkHeaders['x-maxpool-pin-account'] = account.remote.remoteName;
      // The row of the move-over table the cloud must read for this chat (design 3.1): the
      // provider the chat belongs to, never the one this hop sends it to. An older cloud
      // ignores the header.
      const origin = accountManager._chatProvider?.(requestInfo);
      if (origin && CHAT_PROVIDERS.has(origin)) linkHeaders[CHAT_PROVIDER_HEADER] = origin;
    }
    const linkBase = account.remote ? String(account.remote.url).replace(/\/+$/, '') : account.upstream;
    // NEGOTIATED PIN (per-person link protocol): toward a cloud that said it reads one, send
    // every cloud row this pool would accept for the request beside the pick, and whether
    // the pick is the conversation's warm holder. The cloud picks per person and names the
    // account it served. The plain pin stays in the request, so a cloud rolled back to an
    // older version serves it exactly as before.
    // A replay is a single pin. Offering a set would let the cloud try a third account.
    let linkOffered = [];   // the rows this hop's answer speaks for, beside the pick
    if (account.remote && !requestInfo.codexReplayUsed && linkPerPersonCapable.get(linkBase)) {
      const names = accountManager.linkEligibleNames?.(account, requestInfo, excludedIndexes);
      if (names && names.length) {
        linkHeaders[PIN_ELIGIBLE_HEADER] = encodeEligibleNames(names);
        linkOffered = names;
        if (accountManager.linkPickIsWarm?.(account, requestInfo)) linkHeaders[PIN_WARM_HEADER] = '1';
      }
    }
    const linkedCodex = account.remote && account.provider === 'codex' && account.codexAuth === 'native'
      && requestInfo.codexCompatible;
    // Opt in even for an oversized body: the cloud must not independently
    // retry it by negotiating another row. The edge still enforces its own buffer.
    // A single pin restricts placement, not same-account timeout retries. Carry
    // the spent budget even if the eligible alternate belongs to another family.
    if (requestInfo.codexReplayUsed) linkHeaders[CODEX_REPLAY_HEADER] = 'spent';
    else if (linkedCodex) linkHeaders[CODEX_REPLAY_HEADER] = '1';
    // SHARE AS LAST RESORT (the edge's half): before the serving pool may run this request
    // beside someone else's work, every other allowed route is tried without overlap. A
    // cloud row offered alone reports "busy" when someone else is on it, and this pool then
    // moves on to another row or provider instead of overlapping.
    // Asked once per row for this request: a row that already answered "overlap" is not asked
    // again, so when the other routes refuse too it serves beside that work, never a loop.
    if (account.remote && accountManager.perPerson?.policy?.() === 'last-resort' && !requestInfo._overlapAsked?.has(account.name)) {
      // Every other route the serving pool would not already weigh for this request: this
      // pool's own accounts, another pool, or the same pool's other provider family.
      const sameOffer = new Set([...excludedIndexes]);
      for (const a of accountManager.accounts) {
        if (a.remote?.linkName === account.remote.linkName && perPersonFamily(a) === perPersonFamily(account)) sameOffer.add(a.index);
      }
      if (accountManager.hasNonOverlappingRoute?.(requestInfo, sameOffer)) linkHeaders[SHARING_HEADER] = 'no-overlap-first';
    }
    // A worker that does not honor spent must refuse the private operation, not
    // dispatch the body on its ordinary Messages route.
    const linkedReplay = requestInfo.codexReplayUsed && req.method === 'POST';
    const linkPath = linkedReplay ? `${CODEX_REPLAY_PATH}${req.url.slice('/v1/messages'.length)}` : req.url;
    const linkUrl = `${linkBase}${linkPath}`;
    ctx.account = account.name;
    // The client-gone listener from the pre-response window would release the
    // lease a SECOND time when the stream closes normally — remove just the
    // listener (calling releaseOnClientGone would release the lease itself).
    res.off('close', onClientClose);
    let linkDone = false;
    // Set by the res 'close' handler BEFORE it aborts the link fetch, so the catch can
    // tell "the client left" apart from the TTFB timer or a real link error. Mirrors
    // the direct path's clientGone handling (catch below, "Client left after").
    let linkClientGone = false;
    // The linked pool's status once headers arrived (null = no answer yet). Local, not
    // ctx.status: an earlier hop's 429 would otherwise leak into this hop's catch.
    let linkStatus = null;
    let linkGraceTimer = null;
    // One 'close' listener per link hop, detached at every exit (review r2 F) — like the
    // direct path's onClientClose, so a failover / queue-resume chain never stacks them.
    let onLinkClose = null;
    const detachLinkClose = () => { if (onLinkClose) res.off('close', onLinkClose); onLinkClose = null; };
    const finishLink = (outcome) => {
      if (linkDone) return; linkDone = true;
      accountManager.releaseAccount(lease, outcome);
    };
    // B4 (non-streaming with a deadline): linkWait = min(remaining − G, 290s); the cloud is told
    // linkWait − G, so its whole hop chain ends inside this ONE wait. No time left → 504, no call.
    let linkHop = null;
    if (!requestInfo.stream && requestInfo.deadlineAt != null) {
      linkHop = computeLinkHop(nonStreamRemainingMs(requestInfo));
      if (!linkHop) {
        finishLink({ neutral: true, error: 'deadline', kind: 'deadline' });
        detachLinkClose();
        ctx.status = 504;
        logFailedAttempt(account.name, 'deadline', 'no time left before the client gives up', 'surfaced');
        sendDeadlineResponse(res, requestInfo);
        return;
      }
      linkHeaders['x-maxpool-deadline-ms'] = String(linkHop.headerMs);
    }
    // This hop is registered on its link while it runs: the dead-link probe reads the
    // last-byte stamps (red team F3) to veto a DOWN verdict while replies still flow.
    // The probe NEVER aborts a hop (2026-11-30): a missed ping only removes the link's
    // rows from NEW routing. Each hop ends on its own result, its own first-byte / idle
    // timer, its client leaving, or its request deadline. Removed in the finally below.
    const hopLink = account.remote?.link || null;
    let linkEntry = null;
    try {
      // P4a: a blackholed link must not hang the request (and hold a lease) for
      // minutes — bound time-to-headers like the direct path's TTFB guard. GLM
      // thinking turns regularly sit silent 20-60s before headers, so the link
      // TTFB must match the direct path's UPSTREAM_TTFB_MS (120s default), not a
      // flat 15s (owner report 2026-10-30: every pinned GLM turn 502-aborted).
      // FLAT on purpose — no D2 size scaling and no D3 retry-same here (red-team r1,
      // 2026-11-09): the linked pool commits its own keep-alive headers ~1s in, which
      // clears this timer for every HEALTHY link, so a scaled wait only ever ran against
      // a dead/blackholed tunnel — stretching its detection from 120s to minutes. The
      // big-prompt first-byte timeouts measured were all on the direct path.
      const linkTtfbMs = linkHop ? linkHop.linkWaitMs : Math.max(15_000, Number(process.env.MAXPOOL_LINK_TTFB_MS) || UPSTREAM_TTFB_MS);
      const linkCtl = new AbortController();
      if (hopLink) {
        linkEntry = { ctl: linkCtl, res, requestInfo };
        if (!hopLink._inflight) hopLink._inflight = new Set();
        hopLink._inflight.add(linkEntry);
      }
      const linkTtfb = setTimeout(() => linkCtl.abort(), linkTtfbMs);
      // P2: the link path had NO pre-headers keep-alive — a streaming client sat on a
      // silent socket for the whole link wait (up to the 120s floor). Arm the same
      // stream-forward grace the direct path uses: after streamForwardGraceMs with no
      // headers, commit the SSE stream + heartbeat. The post-headers branch below
      // (queueHeartbeatActive) already clears it and frames a remote error correctly.
      linkGraceTimer = armStreamForwardGrace(res, requestInfo, queueConfig, accountManager);
      onLinkClose = () => { if (!res.writableEnded) linkClientGone = true; linkCtl.abort(); };
      res.once('close', onLinkClose);
      let upRes;
      try {
        const hasBody = !['GET', 'HEAD'].includes(req.method);
        const upload = hasBody ? await linkUploadBody(body, linkBase, requestInfo) : { body: undefined, gzip: false };
        const sendHeaders = upload.gzip ? { ...linkHeaders, 'content-encoding': 'gzip' } : linkHeaders;
        const redirect = linkedReplay ? 'error' : 'follow';
        upRes = await fetch(linkUrl, { method: req.method, headers: sendHeaders, body: upload.body, duplex: 'half', signal: linkCtl.signal, redirect });
        noteLinkPerPersonCapability(linkBase, upRes.headers, linkHeaders[HOP_HEADER], upRes.status);
        const capable = noteLinkGzipCapability(linkBase, upRes.headers, linkHeaders[HOP_HEADER]);
        // Rollback window: a compressed upload refused by a pool that no longer says it reads
        // gzip is sent once more, uncompressed, before anything reaches the client.
        // A pin refusal means the cloud understood the request. A gateway error
        // is not proof that a compressed Codex upload was rejected either.
        if (upload.gzip && !capable && !upRes.headers.has('x-maxpool-pin-refusal')
          && (linkedCodex || requestInfo.codexReplayUsed ? [400, 415].includes(upRes.status) : upRes.status >= 400)) {
          try { await upRes.arrayBuffer(); } catch { /* the refusal body is not needed */ }
          logFailedAttempt(account.name, `remote-${upRes.status}`, 'linked pool refused a compressed upload and no longer reads gzip', 'resent uncompressed');
          upRes = await fetch(linkUrl, { method: req.method, headers: linkHeaders, body, duplex: 'half', signal: linkCtl.signal, redirect });
          noteLinkGzipCapability(linkBase, upRes.headers, linkHeaders[HOP_HEADER]);
          noteLinkPerPersonCapability(linkBase, upRes.headers, linkHeaders[HOP_HEADER], upRes.status);
        }
      } finally { clearTimeout(linkTtfb); if (linkGraceTimer) clearTimeout(linkGraceTimer); }
      // The cloud answered a negotiated request from another of its rows: book it on that
      // row's mirror (lease, trace, conversation memory, every line below, and on an error
      // its cooldown, exclusion or failure) instead of the Mac's pick. A refusal made before
      // any row was acquired names no row and stays on the pick.
      if (account.remote) {
        const servedRow = linkServedRow(accountManager, account, upRes.headers);
        if (servedRow && accountManager.reattributeLease?.(lease, servedRow)) {
          console.log(`[Maxpool] team pool ${upRes.status < 300 ? 'served' : `answered ${upRes.status} for`} "${account.name}" on "${servedRow.name}" (per-person routing)`);
          account = servedRow;
          ctx.account = account.name;
        }
      }
      if (upRes.status >= 300) accountManager.settleSessionProviderAttempt?.(lease);
      linkStatus = upRes.status;
      ctx.status = upRes.status;
      if (linkedReplay && [401, 404].includes(upRes.status) && !upRes.headers.has(LINK_GZIP_HEADER)
        && !upRes.headers.has(LINK_PER_PERSON_HEADER) && !upRes.headers.has(CODEX_REPLAY_HEADER)
        && !upRes.headers.has(SERVED_ACCOUNT_HEADER)) {
        upRes.body?.cancel().catch(() => {});
        finishLink({ neutral: true, status: 502, error: 'remote_replay_unsupported' });
        ctx.status = 502;
        logFailedAttempt(account.name, `remote-${upRes.status}`, 'linked pool did not accept the private replay operation', 'surfaced');
        sendErrorResponse(res, requestInfo, 502, { type: 'error', error: { type: 'overloaded_error', message: 'Upstream returned 502' } });
        return;
      }
      // The linked pool refused the request's SHAPE (not Claude Code). The cloud
      // subscription accounts are healthy — exclude them (this mirror + every local
      // oauth row) and fail over to routes that CAN serve the shape (apikey/provider);
      // pass the refusal through only when none remains. (Red-team r2: answering
      // outright starved the request of local routes when a mirror was picked first.)
      if (account.remote && upRes.status === 429 && upRes.headers.get(REQUEST_SHAPE_REFUSAL_HEADER) && !clientHasRealBytes(res, requestInfo)) {
        const errorText = await readErrorBody(upRes);
        finishLink({ status: 429, error: 'request_shape_refused', neutral: true });
        excludedIndexes.add(account.index);
        for (const a of accountManager.accounts) {
          if (a.type === 'oauth') excludedIndexes.add(a.index);
        }
        // !clientHasRealBytes, not !headersSent: after the P2 keep-alive commits, headers
        // are out with only pings behind them — a slow-then-refused turn must still fail over.
        if (
          retryCount + 1 < maxAttempts
          && !clientHasRealBytes(res, requestInfo)
          && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
        ) {
          logFailedAttempt(account.name, 'request_shape_refused', 'linked pool refused the request shape (not Claude Code)', 'moved');
          detachLinkClose();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
        }
        logFailedAttempt(account.name, 'request_shape_refused', 'linked pool refused the request shape; no route serves it', 'surfaced');
        sendErrorBody(res, requestInfo, 429, errorText, upRes.headers);
        return;
      }
      // Pinned cloud account refused (rate-limited / unavailable) before any byte
      // streamed: cool THIS mirror row and fail over through the normal path to the
      // next-best account, local or cloud — exactly like a local account's 429.
      if (account.remote && (upRes.status === 429 || upRes.status === 503) && !clientHasRealBytes(res, requestInfo)) {
        const refusal = await readPinRefusal(upRes);
        // A linked worker can lose its own upstream. Preserve pre-output failover,
        // without treating the worker's network error as a refusal by this account.
        const transport = upRes.status === 503 && !upRes.headers.has('x-maxpool-pin-refusal')
          && refusal.bodyType === 'connection_unavailable';
        accountManager.noteRemoteDepth?.(account.name, refusal.inflight, refusal.limit);
        if (transport) {
          finishLink({ neutral: true, status: 503, error: 'remote_connection_unavailable' });
          requestInfo._moveCause = 'link';
        } else if (refusal.cause === 'busy') {
          // BUSY is seconds, not an account fault: a bounce (no cooldown, no failure
          // count), and the row repels new placements for a moment.
          const raMs = (refusal.retryAfterS ?? 1) * 1000;
          finishLink({ bounced: true, status: upRes.status, error: 'remote_pinned_busy', refusal: 'busy' });
          accountManager.markPinBusy(account.index, raMs);
          const waitMs = nextStickyBusyWaitMs(requestInfo._busyWaits || 0, raMs, requestInfo._busyWaitMs || 0, stickyBusyBudgetMs(accountManager));
          if (waitMs > 0 && stickyBusyWaitEligible(account, requestInfo, res, queueConfig, accountManager, waitMs)) {
            requestInfo._busyWaits = (requestInfo._busyWaits || 0) + 1;
            requestInfo._busyWaitMs = (requestInfo._busyWaitMs || 0) + waitMs;
            detachLinkClose();
            // KEEP-ALIVE through the wait (a wait can run 15 s+, the last one longer): re-arm the stream-forward
            // grace around EVERY sleep. Its deadline is anchored once per request (default 10 s
            // after arrival), so it fires mid-sleep and commits the SSE stream + the heartbeat
            // interval (a ping every queue.heartbeatMs, 10 s default) — the client's idle
            // watchdog is fed for the whole wait and every later hop, until the first real
            // chunk stops it. Only the grace TIMER is cleared after the sleep; a committed
            // heartbeat keeps running. No lease and no queue ticket is held while waiting.
            const grace = armStreamForwardGrace(res, requestInfo, queueConfig, accountManager);
            requestInfo._service?.wait({ sticky: true });
            const stayed = await sleepUnlessClientGone(waitMs, req, res);
            requestInfo._service?.resume();
            if (grace) clearTimeout(grace);
            if (!stayed) {
              clearQueueHeartbeat(requestInfo);
              // The CLIENT cancelled mid-wait: not a pool error. ctx.status still holds
              // the refusal's 503 — 499 (client closed) keeps the request-end log honest.
              requestInfo._clientCancelled = true;
              ctx.status = 499;
              logFailedAttempt(account.name, `remote-${upRes.status}`, 'linked pool busy; client left during the wait', 'released-cancel');
              return;
            }
            if (resendAllowed(requestInfo)) {
              // Retry the SAME row: a hard one-shot pin (selection cannot outscore it).
              requestInfo._stickyPinPrev = requestInfo.pinnedAccountName ?? null;
              requestInfo.pinnedAccountName = account.name;
              requestInfo._stickyPin = true;
              requestInfo.pendingRetrySame = { account: account.name, kind: `remote-${upRes.status}`,
                detail: `linked pool busy; waited ${(waitMs / 1000).toFixed(1)}s for the account holding this conversation` };
              return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
            }
          }
          (requestInfo._busyExcluded ||= new Set()).add(account.name);
          requestInfo._moveCause = 'busy';
        } else if (refusal.cause === 'overlap') {
          // The linked pool would only run this beside someone else's work, and this pool has
          // another route that needs no overlap: move on now, no wait and no cooldown.
          finishLink({ bounced: true, status: upRes.status, error: 'remote_pinned_overlap', refusal: 'overlap' });
          // The answer covers every row offered beside the pick.
          const asked = (requestInfo._overlapAsked ||= new Set()).add(account.name);
          const offered = new Set(linkOffered);
          for (const a of accountManager.accounts) {
            if (a.remote?.linkName !== account.remote.linkName || !offered.has(a.remote.remoteName)
              || perPersonFamily(a) !== perPersonFamily(account)) continue;
            asked.add(a.name);
            excludedIndexes.add(a.index);
          }
          requestInfo._moveCause = 'busy';
        } else if (refusal.cause === 'ineligible') {
          // The linked pool keeps THIS link's person off the row (another person's exclusive
          // account): not a fault of the row and not true for everyone, so no cooldown.
          // Left for this request, and for new picks until the next status poll says.
          finishLink({ bounced: true, status: upRes.status, error: 'remote_pinned_ineligible', refusal: 'ineligible' });
          accountManager.noteRemoteLinkUsable?.(account, false);
          requestInfo._moveCause = 'wall';
        } else if (refusal.cause === 'table') {
          // The linked pool's move-over table keeps THIS chat off the row (its own provider
          // still has room there). About the chat, never the row: no cooldown, and the row
          // stays usable for every other chat.
          finishLink({ bounced: true, status: upRes.status, error: 'remote_pinned_table', refusal: 'table' });
          requestInfo._moveCause = 'wall';
        } else if (refusal.cause === 'throttled') {
          // The linked pool's Anthropic egress is held: its Claude rows are out (Codex and
          // provider rows are not cooled) — one move.
          finishLink({ bounced: true, status: upRes.status, error: 'remote_pinned_throttled', refusal: 'throttled' });
          const cooled = accountManager.markLinkMirrorsCooldown(account, Math.min((refusal.retryAfterS || 5) * 1000, 30_000));
          for (const a of cooled) excludedIndexes.add(a.index);
          requestInfo._moveCause = 'wall';
        } else {
          const ra = refusal.retryAfterS;
          // "unavailable"/429 cools this row; booked as a bounce, not a failure.
          account.cooldownUntil = Date.now() + (ra != null ? Math.min(ra, 300) * 1000 : 30_000);
          finishLink({ bounced: true, status: upRes.status, error: 'remote_pinned_unavailable', refusal: 'unavailable' });
          requestInfo._moveCause = 'wall';
        }
        excludedIndexes.add(account.index);
        if (retryCount + 1 < maxAttempts && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
          logFailedAttempt(account.name, `remote-${upRes.status}`, transport ? 'upstream connection dropped' : `linked pool refused before any byte (${refusal.cause})${refusalShape(refusal, linkHeaders)}`, 'moved');
          detachLinkClose();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
        }
        // A transport failure uses the bounded network hold, not the capacity queue.
        detachLinkClose();
        const queued = await queueAndRetry(
          `all routes failed after ${upRes.status} from "${account.name}"`,
          req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, transport ? 'network' : 'capacity',
          { attempt: [account.name, `remote-${upRes.status}`, transport ? 'upstream connection dropped' : 'linked pool refused before any byte; no other route'] },
        );
        if (queued) return;
        ctx.status = upRes.status;
        if (transport) {
          sendErrorBody(res, requestInfo, 503, refusal.bodyText, upRes.headers);
          return;
        }
        if (requestInfo._service) requestInfo._service.denied ||= refusal.cause === 'busy' ? 'concurrencyDenied' : 'unclassifiedDenied';
        sendErrorResponse(res, requestInfo, upRes.status, { type: 'error', error: { type: 'overloaded_error', message: `Team pool account "${account.name}" is at capacity` } });
        return;
      }
      // B7: the cloud ran out of the deadline THIS request gave it (504 + request-scoped). It says
      // nothing about the cloud row or the link: release NEUTRAL (no cooldownUntil, no failed count,
      // no streak) and treat it like any other request-scoped miss — try another route only if time remains.
      if (account.remote && upRes.status === 504 && upRes.headers.get('x-maxpool-request-scoped') === '1' && !clientHasRealBytes(res, requestInfo)) {
        const errorText = await readErrorBody(upRes);
        finishLink({ neutral: true, error: 'deadline', kind: 'deadline' });
        excludedIndexes.add(account.index);
        if (retryCount + 1 < maxAttempts && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
          logFailedAttempt(account.name, 'remote-504', 'linked pool ran out of the request deadline', 'moved');
          detachLinkClose();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
        }
        logFailedAttempt(account.name, 'remote-504', 'linked pool ran out of the request deadline; no time to move', 'surfaced');
        sendErrorBody(res, requestInfo, 504, errorText, upRes.headers);
        return;
      }
      // Decide before either error relay. Keep edge pings running through the next hop.
      // A linked 502 is not a tunnel failure. Only exclude the mirror that actually failed.
      if (upRes.status === 502 && canRetryBufferedBody && linkHeaders[CODEX_REPLAY_HEADER] === '1'
        && upRes.headers.get(CODEX_REPLAY_HEADER) === '1'
        && upRes.headers.get(LINK_PER_PERSON_HEADER) === `v1; hop=${hop}`
        && !upRes.headers.has('x-maxpool-pin-refusal')
        && upRes.headers.get(SERVED_ACCOUNT_HEADER) === encodeURIComponent(account.remote.remoteName)
        && (account.remote.remoteName === linkHeaders['x-maxpool-pin-account']
          || parseEligibleNames(linkHeaders[PIN_ELIGIBLE_HEADER])?.has(account.remote.remoteName))
        && !linkClientGone && !res.writableEnded && !clientHasRealBytes(res, requestInfo)
        && retryCount + 1 < maxAttempts) {
        const remaining = new Set(excludedIndexes).add(account.index);
        if (hasEligibleRoute(accountManager, requestInfo, remaining)) {
          upRes.body?.cancel().catch(() => {});
          finishLink({ success: false, status: 502, error: 'remote_codex_502', scope: 'request' });
          detachLinkClose();
          requestInfo.codexReplayUsed = true;
          ctx.codexReplayMoved = true;
          requestInfo._moveCause = 'link';
          logFailedAttempt(account.name, 'remote-502', 'Codex failed before output', 'moved');
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, remaining);
        }
      }
      // A held stream already has headers; frame the error as SSE.
      if (requestInfo.queueHeartbeatActive && upRes.status >= 400) {
        clearQueueHeartbeat(requestInfo);
        const errorText = await readErrorBody(upRes);
        logFailedAttempt(account.name, `remote-${upRes.status}`, 'linked pool answered an error on a held stream', 'surfaced');
        sendErrorBody(res, requestInfo, upRes.status, errorText, upRes.headers);
        finishLink({ success: upRes.status < 500, status: upRes.status });
        return;
      }
      const outHeaders = {};
      // LINK_GZIP_HEADER is this pool's own (set at intake); a linked pool's must not override it.
      upRes.headers.forEach((v, k) => { if (!HOP_BY_HOP_HEADERS.has(k) && k !== 'content-length' && k !== 'transfer-encoding' && k !== LINK_GZIP_HEADER && k !== LINK_PER_PERSON_HEADER && k !== SERVED_ACCOUNT_HEADER && k !== CODEX_REPLAY_HEADER) outHeaders[k] = v; });
      // Headers committed exactly as before (review r4: the batch-7 deferral is REVERTED
      // — it let a stale grace timer commit keep-alive mid-failover, ERR_HTTP_HEADERS_SENT
      // on the next hop, and leaked pings into the real stream). Consequence, accepted:
      // once the link's own headers are written, a later stall can only SURFACE — the
      // idle guard below bounds the wait instead of undici's ~300s bodyTimeout. Failover
      // stays possible while only OUR keep-alive pings have been sent (no real chunk yet).
      if (!res.headersSent) res.writeHead(upRes.status, outHeaders);
      // r4: headers are committed but NO real byte has been written — keep the keep-alive
      // heartbeating through the link body wait and any failover hop (grace arm refuses
      // an already-committed response). clientHasRealBytes stays false until the first
      // real chunk, so a silent/stalled link can still fail over.
      if (requestInfo.stream && upRes.status < 300 && !res.destroyed && !res.writableEnded
        && !requestInfo.queueHeartbeatActive) {
        ensureQueueHeartbeatInterval(res, requestInfo, Math.max(1000, Number(queueConfig?.heartbeatMs) || 10_000));
      }
      // A refusal the cloud pool relays (4xx, not 429 — those have their own branches)
      // used to pass through with nothing logged here, so a 400 on a ☁ row had no
      // recorded reason on this side (2026-11-16: 13 instant 400/404s, cause unknowable).
      // Keep the first bytes while relaying them unchanged; log the reason at the end,
      // the same line shape as the direct path.
      const refusalTap = (upRes.status >= 400 && upRes.status < 500 && upRes.status !== 429) ? [] : null;
      let refusalTapBytes = 0;
      // The answer's first real byte (not a keep-alive ping or an error frame) is where the
      // conversation, the per-person booking and the served row are fixed.
      const linkSse = /text\/event-stream/i.test(upRes.headers.get('content-type') || '');
      // The switch read once for this reply, the same read the release below uses.
      const linkOff = accountManager.perPerson?.config().enabled !== true;
      let linkAnswered = false;
      let linkNoted = false;
      let linkThreadNoted = false;
      let linkBodyBytes = false;
      requestInfo._linkScan = null;
      if (upRes.body) {
        const reader = upRes.body.getReader();
        // R3-3/r4: bound the link body like the direct path bounds its stream
        // (MAXPOOL_LINK_IDLE_MS, default STREAM_IDLE_MS). Without this, a link that
        // answers headers then stalls is masked until undici's ~300s bodyTimeout — longer
        // than the direct path's bound, and the reaper exempts the link lease. The catch
        // below fails over while no real byte reached the client; after that it surfaces
        // honestly and releases the lease request-scoped.
        const linkIdleMs = Math.max(1_000, Number(process.env.MAXPOOL_LINK_IDLE_MS) || STREAM_IDLE_MS);
        try {
          for (;;) {
            const readP = reader.read();
            readP.catch(() => {});
            let idleTimer;
            const idle = new Promise((_, reject) => {
              idleTimer = setTimeout(
                () => reject(Object.assign(new Error('link body idle timeout'), { code: 'UPSTREAM_IDLE', linkBody: true })),
                linkIdleMs,
              );
              idleTimer.unref?.();
            });
            let r;
            try {
              r = await Promise.race([readP, idle]);
            } finally {
              clearTimeout(idleTimer);
            }
            const { done, value } = r;
            if (done) break;
            if (res.destroyed) { try { await reader.cancel(); } catch { } break; }
            // First REAL byte stops the keep-alive (review r2 D — UNCONDITIONAL, r4 M1:
            // a conditional clear let pings land inside the real stream when the grace
            // timer had already fired).
            if (requestInfo.queueHeartbeatActive) clearQueueHeartbeat(requestInfo);
            if (upRes.status < 300) {
              linkBodyBytes = true;
              // Read the chunk BEFORE booking anything on it: the serving pool may name, in
              // band, the row its failover really served on; keep-alive pings and error
              // frames are not an answer and commit nothing.
              const scan = scanLinkChunk(value, requestInfo, linkSse);
              if (!linkAnswered) {
                const servedRow = linkMirrorNamed(accountManager, account, scan.account);
                if (servedRow && accountManager.reattributeLease?.(lease, servedRow)) {
                  console.log(`[Maxpool] team pool served "${account.name}" on "${servedRow.name}" (per-person routing, named in band)`);
                  account = servedRow;
                  ctx.account = account.name;
                }
                linkAnswered = scan.payload;
              }
              // Answer content has reached this relay's client. Kept per attempt: a later
              // attempt starts clean, since this request may have failed over after it.
              if (linkAnswered) requestInfo._answerDeliveredAt = attempt;
              // The conversation now lives on this row, and its usage is read off the relayed
              // bytes — figures only, never a booking. With the switch off it is noted on the
              // first 2xx byte exactly as v1.24.136 did (a keep-alive included); with the switch
              // on, only once the answer has begun, on the row that is really serving it.
              const noteServed = () => { accountManager.stampMovedFrom?.(requestInfo); accountManager.noteConversationServed?.(requestInfo, account); };
              if (linkOff && !linkNoted) { linkNoted = true; noteServed(); }
              if (linkAnswered) {
                if (!linkOff) noteServed();
                accountManager.commitPerPersonServed?.(requestInfo, account);
              }
              tapLinkUsage(value, requestInfo);
              // This pool relays the reply, so it learns the thread here: the next continued
              // turn is then recognised as this chat's, on this side of the link too.
              if (requestInfo._threaded && requestInfo._linkMessageId && !linkThreadNoted) {
                linkThreadNoted = true;
                threadOwners.noteThreadId(requestInfo._linkMessageId, account.name, requestInfo.conversationHash);
              }
            }
            if (refusalTap && refusalTapBytes < 4096) { refusalTap.push(Buffer.from(value)); refusalTapBytes += value.length; }
            if (linkEntry) linkEntry.lastByteAt = Date.now();   // red team F3: proof the tunnel carries bytes
            res.write(Buffer.from(value));
          }
        } finally { try { await reader.cancel(); } catch { /* already done */ } }
        if (upRes.status < 300) {
          tapLinkUsage(null, requestInfo);   // flush the non-stream tail
          // A last event with no closing blank line still counts as the answer.
          if (!linkAnswered && linkBodyBytes && linkSse) linkAnswered = scanLinkChunk(Buffer.from('\n\n'), requestInfo, true).payload;
        }
      }
      // LINK LAST-ROUTE (2026-11-26): remember which provider/model served this relayed
      // reply, from the serving pool's served-route headers. Without it every link-served
      // GLM/Kimi turn answered /maxpool/last-route with 404 and the status line showed the
      // client's requested Claude name. An older serving pool sends no provider header:
      // fall back to this mirror row's own provider.
      if (upRes.status < 300 && requestInfo._linkMessageId) {
        // The serving pool answers in a header, or in-band when its keep-alive had already
        // committed the headers (a slow first byte).
        const inBand = requestInfo._linkServed || {};
        const servedProvider = upRes.headers.get(SERVED_PROVIDER_HEADER)
          || (typeof inBand.provider === 'string' ? inBand.provider : null)
          || (SERVED_ROUTE_PROVIDERS.has(account.provider) ? account.provider : null);
        const servedModel = upRes.headers.get(SERVED_MODEL_HEADER)
          || (typeof inBand.model === 'string' ? inBand.model : null);
        if (servedProvider && servedModel) accountManager.rememberMessageRoute?.(requestInfo._linkMessageId, servedProvider, servedModel);
      }
      if (refusalTap) {
        const text = Buffer.concat(refusalTap).toString('utf8');
        let why = text;
        try { why = JSON.parse(text)?.error?.message || text; } catch { /* not JSON — log raw */ }
        console.log(`[Maxpool] ${upRes.status} from "${account.name}": ${String(why).slice(0, 300)}`);
      }
      // An empty 2xx body is a complete answer (idempotent after a booked chunk). A body of
      // keep-alive pings or an error frame only is not.
      if (upRes.status < 300 && (!linkBodyBytes || linkAnswered)) accountManager.commitPerPersonServed?.(requestInfo, account);
      res.end();   // an empty 2xx body: the heartbeat reaps itself on res.writableEnded
      // A 2xx that carried only keep-alive pings or an error frame delivered no answer: the
      // serving pool booked its own failure, and no row here served the conversation. That
      // is the feature's reading and applies only with the switch on; off, the reply is
      // released exactly as v1.24.136 released it.
      if (upRes.status < 300 && linkBodyBytes && !linkAnswered && !linkOff) {
        finishLink({ neutral: true, status: ctx.status, error: 'link_no_answer' });
      } else finishLink({ success: ctx.status < 500, status: ctx.status });
      // SC22 no-double-count: this request was counted at auth; the serving pool
      // counted it too. Undo the local one.
      if (req.callerName && ctx.status < 500) {
        accountManager.callerCounts?.set(req.callerName, Math.max(0, (accountManager.callerCounts.get(req.callerName) || 1) - 1));
        accountManager._unbumpCaller?.(req.callerName);
      }
      hooks.onRequestRouted?.(reqId, { account: account.name });
    } catch (err) {
      const heldS = heldSeconds(lease);
      // D1: the client left before anything reached it. The account did nothing wrong
      // and the turn is abandoned — release neutral, do not exclude, never re-send.
      // (A cancel AFTER bytes flowed keeps the path below: a mid-response failure.)
      if (linkClientGone && !clientHasRealBytes(res, requestInfo)) {
        finishLink({ success: false, neutral: true, error: 'client_cancelled' });
        clearQueueHeartbeat(requestInfo);
        requestInfo._clientCancelled = true;
        console.log(`[Maxpool] Client left after ${heldS}s on "${account.name}" (link, still waiting) — released, not retried`);
        logFailedAttempt(account.name, 'client_cancelled', `client left after ${heldS}s, nothing sent`, 'released-cancel');
        return;
      }
      // B12: the wait was cut by the CLIENT'S deadline (not the per-hop cap, not a dead link): neither an
      // account fault nor a link fault — release neutral, and answer a retryable 504 (nothing left to move on).
      // (A no-headers AbortError that is not a client leaving can only be this hop's timer.)
      if (linkHop?.deadlineBound && err?.name === 'AbortError' && !linkClientGone && linkStatus == null && !clientHasRealBytes(res, requestInfo)) {
        finishLink({ neutral: true, error: 'deadline', kind: 'deadline' });
        detachLinkClose();
        ctx.status = 504;
        logFailedAttempt(account.name, 'deadline', `no answer after ${heldS}s (client patience), non-streaming`, 'surfaced');
        sendDeadlineResponse(res, requestInfo);
        return;
      }
      // Everything that reaches this catch is request-scoped (D4): a remote 429/503 is
      // handled — account-scoped — by its own branch above before anything can throw, so
      // only a TTFB abort, a mid-stream cancel or an unknown link error lands here. It
      // must not release every other conversation held on this row.
      const linkKind = linkClientGone ? 'client_cancelled'
        : err?.linkBody ? 'link_idle'
        : err?.name === 'AbortError' ? 'link_ttfb'
          : 'pool_link_unreachable';
      // D4 split (2026-11-12): a client leaving after output started says nothing about
      // the link either — neutral. A LINK-transport fault is booked as a link drop, not
      // a failure of the cloud row behind it.
      if (linkClientGone) {
        finishLink({ success: false, neutral: true, error: linkKind });
      } else {
        finishLink({ status: 502, error: linkKind, scope: 'request', linkFault: true });
      }
      excludedIndexes.add(account.index);   // P4b: never re-pick a row that just failed
      if (!linkClientGone) requestInfo._moveCause = 'link';
      const streamTag = requestInfo.stream ? 'streaming' : 'non-streaming';
      // A string code (UND_ERR_SOCKET, ECONNRESET) names the fault; DOMException
      // codes are numbers (AbortError = 20), so fall back to the cause, then the name.
      const errCode = (typeof err?.code === 'string' && err.code) || err?.cause?.code || err?.name || 'unknown';
      const linkDetail = `${linkStatus == null ? 'no answer' : `HTTP ${linkStatus}`} after ${heldS}s (${err?.message || err}) [${errCode}, ${streamTag}]`;
      // A link-transport fault says the TUNNEL may be dead, and every mirror row of
      // this link rides it (provider rows too — z.ai egress goes through the cloud):
      // cool them all for 30 s and keep the retry off them, then probe at once so a
      // truly dead link is declared down in seconds instead of on the next tick.
      if (!linkClientGone && LINK_TRANSPORT_FAULTS.has(linkKind) && !clientHasRealBytes(res, requestInfo)) {
        // PROBE FIRST (2026-11-18): ask the tunnel itself before benching anything. An
        // answer (any HTTP status, ≤3 s, usually ms) means the tunnel is alive and this was
        // a one-request blip — retry normally, sibling cloud rows included (the old path;
        // a pool with no local route still recovers). No answer → treat the tunnel as dead:
        // bench EVERY mirror of the link (providers too — z.ai egress rides it) for 30 s and
        // keep the retry off them.
        // (UP lifts this bench again — see AccountManager's onUp/onAlive wiring.)
        const link = account.remote?.link;
        let tunnelAlive = true;
        if (link?.probeDown) tunnelAlive = false;
        else if (typeof link?.probeNow === 'function') tunnelAlive = await link.probeNow();
        if (!tunnelAlive) {
          const cooled = accountManager.markLinkMirrorsCooldown(account, LINK_FAULT_COOLDOWN_MS, { includeProviders: true });
          for (const a of cooled) excludedIndexes.add(a.index);
        }
      }
      if (!clientHasRealBytes(res, requestInfo)) {
        if (retryCount + 1 < maxAttempts && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
          logFailedAttempt(account.name, linkKind, linkDetail, 'moved');
          detachLinkClose();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
        }
        detachLinkClose();
        const queued = await queueAndRetry(
          `all routes failed after a link error on "${account.name}"`,
          req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'network',
          { attempt: [account.name, linkKind, linkDetail] },
        );
        if (queued) return;
      } else {
        logFailedAttempt(account.name, linkKind, `${linkDetail}, output already sent`, 'surfaced');
      }
      ctx.status = 502;
      sendErrorResponse(res, requestInfo, 502, { type: 'error', error: { type: 'api_error', message: `Team pool "${account.name}" unreachable: ${err?.message || err}` } });
    } finally {
      detachLinkClose();
      if (linkEntry) hopLink?._inflight?.delete(linkEntry);
    }
    return;
  }

  const openAI = account.provider === 'codex';
  const nativeCodex = account.codexAuth === 'native';
  const openAIModel = openAI ? codexModelFor(requestInfo, account) : null;
  const upstreamUrl = openAI ? (account.upstream || (nativeCodex ? NATIVE_CODEX_RESPONSES_URL : OPENAI_RESPONSES_URL)) : `${account.upstream || upstream}${req.url}`;
  const method = req.method;

  // A threaded follow-up routed to an account that does not hold the thread cannot be
  // served by it: a different Anthropic account 404s, a provider rejects the truncated
  // transcript. Hand the client the signal it already knows how to act on — it resends
  // the turn stateless and stops threading for the session — instead of letting the
  // upstream produce an error the user sees.
  // `kind:'none'` when the gate is off makes every branch below a no-op, so the
  // disabled path costs one comparison and needs no further guarding.
  const threadIntent = THREAD_GATE_ENABLED || openAI ? readThreadIntent(body) : { kind: 'none' };
  if (threadOwners.shouldRefuse(requestInfo.sessionKey, account.name, threadIntent, isThreadlessAccount(account))) {
    threadOwners.noteRefused(requestInfo.sessionKey, account.name);
    res.off('close', onClientClose);
    accountManager.releaseAccount(lease, { neutral: true });
    console.log(`[Maxpool] thread not held by "${account.name}" — asking the client to resend this turn stateless [sess ${String(requestInfo.sessionKey || '?').slice(0, 8)}]`);
    ctx.status = 400;
    sendErrorResponse(res, requestInfo, 400, threadRefusalBody(account.name));
    return;
  }
  // This account is about to serve the turn, so it holds the thread from here on.
  // Recorded optimistically: if the turn fails, the next one is refused anyway.
  // The reply's own message id is captured during the response (message_start / body
  // head — see parseSSEEvent and the non-streaming read) and recorded there, so
  // the next continue is judged by THREAD identity rather than by terminal.
  threadOwners.noteServed(requestInfo.sessionKey, account.name, threadIntent);
  // Arm reply capture for THIS attempt only when the turn is threaded: a plain turn's
  // id names no thread, and recording it would push live thread holders out of the map.
  requestInfo._threadAccount = isThreadedIntent(threadIntent) ? account.name : null;

  let openAIRequest;
  let codexCacheKey;
  if (openAI) {
    try {
      if (nativeCodex && requestInfo.codexCacheThreadId) {
        // This is an upstream cache hint, independent of MaxPool's routing
        // affinity. Do not send raw Claude IDs, caller names or credentials.
        codexCacheKey = createHash('sha256').update(JSON.stringify([
          'maxpool-claude-to-codex', requestInfo.caller, requestInfo.codexCacheThreadId,
          account.accountUuid || account.name, account.codexAccountId, openAIModel,
        ])).digest('hex');
      }
      openAIRequest = toOpenAIRequest(JSON.parse(body.toString()), openAIModel, {
        native: nativeCodex, priorSearches: requestInfo.webSearchesInTurn, promptCacheKey: codexCacheKey,
      });
    } catch (error) {
      res.off('close', onClientClose);
      accountManager.releaseAccount(lease, { neutral: true });
      ctx.status = 400;
      sendErrorResponse(res, requestInfo, 400, {
        type: 'error', error: { type: 'invalid_request_error',
          message: error instanceof UnsupportedOpenAIRequest ? error.message : 'This Messages request could not be converted for OpenAI.' },
      });
      return;
    }
  }
  const upstreamBody = openAIRequest ? JSON.stringify(openAIRequest.body)
    : rewriteBodyForAccount(body, account, { identity: requestInfo.accountIdentity, client: requestInfo.client });
  const upstreamHeaders = openAI ? {
    authorization: `Bearer ${account.credential}`,
    ...(nativeCodex ? nativeCodexHeaders(account) : {}),
    ...(codexCacheKey ? { 'session-id': codexCacheKey } : {}),
    'content-type': 'application/json', accept: 'text/event-stream',
  } : headers;

  // Build log sections
  const logSections = [];
  if (logDir) {
    const safeHeaders = { ...upstreamHeaders };
    // Mask credentials in logs
    if (safeHeaders['x-api-key']) {
      safeHeaders['x-api-key'] = safeHeaders['x-api-key'].slice(0, 15) + '...';
    }
    if (safeHeaders['authorization']) {
      safeHeaders['authorization'] = '[redacted]';
    }
    logSections.push(
      `=== REQUEST (account: ${account.name}, retry: ${retryCount}) ===\n${method} ${upstreamUrl}\n${formatHeaders(safeHeaders)}`,
    );
    if (body.length > 0) {
      try {
        logSections.push(`=== REQUEST BODY ===\n${JSON.stringify(JSON.parse(body.toString()), null, 2)}`);
      } catch {
        logSections.push(`=== REQUEST BODY (${body.length} bytes) ===\n${body.toString().slice(0, 4096)}`);
      }
    }
  }

  // TTFB guard: an upstream that accepts the connection but never sends response
  // headers would hang `await fetch` forever (signal only covers client-disconnect)
  // and leak the lease. Abort via a DEDICATED controller (so the caller can tell a
  // TTFB timeout apart from a client-gone abort) and CLEAR it the moment headers
  // arrive — the streaming body is then governed by the per-chunk idle guard, never
  // this fixed clock, so a long healthy stream is never cut.
  const ttfbController = new AbortController();
  const ttfbCeilingMs = clientWaitCeilingMs(requestInfo, queueConfig);
  let ttfbMs = scaledTtfbMs(UPSTREAM_TTFB_MS, TTFB_MS_PER_BYTE, requestInfo.bodyBytes, ttfbCeilingMs);
  // B2/N-3: a non-streaming request with a deadline never waits past it (nor past 290s, undici's own
  // bound), and with no time left never reaches upstream at all (never arm a 0ms timer).
  let ttfbDeadlineBound = false;
  if (!requestInfo.stream && requestInfo.deadlineAt != null) {
    if (nonStreamRemainingMs(requestInfo) <= 0) {
      res.off('close', onClientClose);
      accountManager.relinquishUpstreamProbe?.(lease);
      accountManager.releaseAccount(lease, { neutral: true, error: 'deadline', kind: 'deadline' });
      ctx.status = 504;
      logFailedAttempt(account.name, 'deadline', 'no time left before the client gives up', 'surfaced');
      sendDeadlineResponse(res, requestInfo);
      return;
    }
    const w = nonStreamFirstByteWait(requestInfo, ttfbMs);
    ttfbMs = w.ms;
    ttfbDeadlineBound = w.deadlineBound;
  }
  noteScaledTtfb(requestInfo, account.name, 'direct', ttfbMs, UPSTREAM_TTFB_MS, ttfbCeilingMs);
  const ttfbTimer = setTimeout(
    () => ttfbController.abort(Object.assign(new Error('upstream TTFB timeout'), { code: ttfbDeadlineBound ? 'UPSTREAM_DEADLINE' : 'UPSTREAM_TTFB' })),
    ttfbMs,
  );
  ttfbTimer.unref?.();
  // Proactive streaming keep-alive. UPSTREAM_TTFB_MS (120s) is FAR above the
  // client's own idle timeout (~23-60s), and the queue heartbeat only starts once
  // a request is QUEUED — so a streaming request whose selected upstream is slow to
  // first byte, or that burns the client's timeout cycling failover, sends the
  // client ZERO bytes and is aborted ("Stream idle timeout - no chunks received")
  // on a request maxpool is still serving. If bytes haven't arrived within the
  // grace, commit the SSE stream + heartbeat so the client stays alive. The
  // deadline is anchored ONCE per request (??=) so it also bounds CUMULATIVE
  // failover time across re-forwards, not each attempt independently.
  const streamGraceTimer = armStreamForwardGrace(res, requestInfo, queueConfig, accountManager);
  try {
    let upstreamRes;
    let codexWireStatus = null;
    // D (finding 5): THIS attempt's upstream forward start. ttfb is measured from
    // here — never from the request's arrival, which includes queue wait and the
    // earlier attempts of a failover.
    const upstreamForwardStartAt = Date.now();
    try {
      const signal = AbortSignal.any([clientGone.signal, ttfbController.signal]);
      const compressed = requestInfo._compressed?.src === upstreamBody ? requestInfo._compressed : {};
      const fetchResponses = (requestBody = upstreamBody) => fetchVendor(fetch, upstreamUrl, {
        method,
        headers: upstreamHeaders,
        body: ['GET', 'HEAD'].includes(method) ? undefined : requestBody,
        redirect: 'manual',
        signal,
      }, { settings: requestInfo.requestCompression, cache: compressed });
      const fetchUpstream = () => {
        if (!openAIRequest?.boundedSearch) return fetchResponses();
        const searchUrl = new URL('alpha/search', upstreamUrl);
        requestInfo.codexSearchBudget ??= { used: 0, results: new Map() };
        return fetchBoundedOpenAIResponse(openAIRequest, {
          fetchResponses: requestBody => fetchResponses(JSON.stringify(requestBody)),
          fetchSearch: searchBody => fetch(searchUrl, { method: 'POST', headers: { ...upstreamHeaders, accept: 'application/json' },
            body: JSON.stringify(searchBody), redirect: 'manual', signal }),
          budget: requestInfo.codexSearchBudget,
        });
      };
      upstreamRes = await fetchUpstream();
      if (openAI && upstreamRes.status === 401 && !signal.aborted) {
        // Only the normal writer may refresh a rejected token. Reuse a token
        // another request refreshed, but don't restart a spent turn or search.
        if (upstreamHeaders.authorization === `Bearer ${account.credential}`) {
          await accountManager.ensureTokenFresh(account.index, true);
        }
        if (upstreamHeaders.authorization !== `Bearer ${account.credential}` && !signal.aborted
          && !requestInfo.codexReplayUsed && !(requestInfo.codexSearchBudget?.used > 0)) {
          await upstreamRes.body?.cancel();
          upstreamHeaders.authorization = `Bearer ${account.credential}`;
          upstreamRes = await fetchUpstream();
        }
      }
      if (upstreamRes.status >= 300) accountManager.settleSessionProviderAttempt?.(lease);
      codexWireStatus = upstreamRes.status;
      if (openAI) upstreamRes = await fromOpenAIResponse(upstreamRes, {
        model: requestInfo.model, stream: requestInfo.stream, upstreamModel: openAIModel, trace: requestInfo._service,
        upstreamEffort: openAIRequest.body.reasoning?.effort,
        defaultEffort: (account.quota?.codexModels ?? account.codexModels)?.find(m => m.slug === openAIModel)?.defaultEffort,
        toolNames: openAIRequest.toolNames, webSearch: openAIRequest.webSearch,
      });
    } finally {
      clearTimeout(ttfbTimer);
      // A hosted search can have executed before a wire or translated 502. Block
      // replay before the cloud's own retry, not only when granting the edge a move.
      const uncertainSearch = nativeCodex && upstreamRes?.status === 502
        && openAIRequest?.webSearch && openAIRequest.body.tool_choice !== 'none' && !openAIRequest.boundedSearch;
      if (uncertainSearch || (openAIRequest?.boundedSearch && requestInfo.codexSearchBudget?.used > 0)) {
        // The search may have already run even though its answer is not visible.
        // Another pool has no copy of this request's remaining search budget.
        canRetryBufferedBody = false;
        canQueueBufferedBody = false;
      }
      // Stop the grace timer for THIS attempt — but LEAVE streamGraceDeadline set so
      // a re-forward (failover) re-arms for the REMAINING time to the shared deadline.
      if (streamGraceTimer) clearTimeout(streamGraceTimer);
    }
    // D (2026-11-10, finding 5): the upstream ANSWERED (fetch resolved — a failed
    // or timed-out fetch threw above and never reaches here). Stamped on EVERY
    // attempt together with that attempt's forward start, so after a failover the
    // pair describes the attempt that actually served (a quick 429 then a slow
    // second account reports the slow one). The queue heartbeat never stamps it.
    // Log-only: no setting reads it.
    requestInfo._upstreamForwardStartAt = upstreamForwardStartAt;
    requestInfo._firstUpstreamByteAt = Date.now();
    accountManager.settleSessionProviderAttempt?.(lease);
    // A 2xx answer: the conversation now lives on this account (never on a refusal).
    if (upstreamRes.status < 300) { accountManager.stampMovedFrom?.(requestInfo); accountManager.noteConversationServed?.(requestInfo, account); }
    // Response arrived — the pre-response leak window is over. Stop guarding for
    // client-disconnect via abort (streamResponse handles mid-stream disconnects).
    res.off('close', onClientClose);

    // Extract rate limit headers
    requestInfo._routeModel = upstreamRes.headers.get('x-maxpool-served-model');
    const rateLimitHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      rateLimitHeaders[key] = value;
    }
    if (nativeCodex) {
      accountManager.applyCodexQuotaHeaders(account.index, rateLimitHeaders, upstreamForwardStartAt, openAIModel);
      if ([400, 404].includes(upstreamRes.status)) account.quota.codexCatalogCheckedAt = 0;
    } else {
      accountManager.updateQuota(account.index, rateLimitHeaders);
    }

    // SETTLE THE SHARED BREAKER AT THE HEADER BOUNDARY. Anthropic ANSWERED, so unless
    // the status is itself a capacity signal, the upstream is provably reachable and
    // serving — a per-request verdict (400 bad transcript, 401, 404, 413, 422) says
    // NOTHING about capacity and must never keep the fleet-wide throttle armed.
    // Without this, a poisoned request (e.g. a provider-authored thinking block that
    // Anthropic 400s) claimed the recovery probe, "failed" it, re-armed the shared
    // throttle every 5s, and benched EVERY healthy account indefinitely — a hard
    // production-down deadlock (2026-07-25: 6 of 13 re-arms were client-side 400s
    // while accounts sat at 2%/11%/25% weekly). confirmUpstreamProbe also clears
    // lease.upstreamThrottleProbe, so the releaseAccount probe branch below no-ops.
    if (!openAI && !isCapacitySignalStatus(upstreamRes.status)) accountManager.confirmUpstreamProbe?.(lease);

    if (nativeCodex && upstreamRes.headers.get('x-maxpool-openai-error-code') === 'codex_web_search_unavailable'
      && ![401, 429].includes(upstreamRes.status)) {
      // A standalone search failure says nothing about this account's ability to
      // answer normal model requests. Preserve the specific error without benching it.
      ctx.status = upstreamRes.status;
      accountManager.releaseAccount(lease, { status: ctx.status, neutral: true, error: 'codex_web_search_unavailable' });
      sendErrorResponse(res, requestInfo, ctx.status, await upstreamRes.json());
      return;
    }

    if (nativeCodex && ['model_not_found', 'model_not_supported', 'model_not_available'].includes(
      upstreamRes.headers.get('x-maxpool-openai-error-code'))
      && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)) {
      excludedIndexes.add(account.index);
      if (hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
        accountManager.releaseAccount(lease, { status: upstreamRes.status, neutral: true, error: 'model_unavailable' });
        await upstreamRes.body?.cancel();
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes);
      }
    }

    // Retry/failover can only happen before response bytes are sent. Once a
    // streaming response starts, rerouting would corrupt Claude Code's stream.
    if (upstreamRes.status === 429) {
      const refusalDepth = account.inFlight;
      const observedLeaseSeq = account.lastAdaptiveLeaseSeq;
      const errorBody = await readErrorBody(upstreamRes);
      let retryAfter = parseRetryAfter(upstreamRes.headers.get('retry-after'))
        || parseProviderRetryAfter(errorBody, account.provider);
      const nativeLimit = nativeCodex ? codexRateLimit(rateLimitHeaders, openAIModel, Date.now(), account.quota.codexLimitByModel?.[openAIModel]) : null;
      if (nativeLimit?.retryAfter) retryAfter = Math.max(retryAfter || 0, nativeLimit.retryAfter);
      // REQUEST-SHAPE refusal (2026-11-08): on a subscription login Anthropic serves
      // Opus/Sonnet only to Claude-Code-shaped requests; anything else gets a bare 429
      // ("Error", no quota headers) while Haiku on the same account is served —
      // bisected live, the identity system line alone flips 429 → 200. The ACCOUNT is
      // healthy, so benching it (60s) blocked every real session on it, and failing
      // over just collected the same refusal from every other account. Answer THIS
      // request and leave the account untouched.
      if (!openAI && account.type === 'oauth' && !/haiku/.test(String(requestInfo.model || '')) && isRequestShapeRefusal(rateLimitHeaders, errorBody, body)) {
        // Anthropic answered, but a bare headerless "Error" 429 is also what a REAL
        // fleet throttle looks like to this shape — evidence neither way. Hand the
        // recovery probe back UNUSED: no deferral, no clearing; the very next request
        // (often the apikey failover in this same chain) claims it (red-team r2).
        accountManager.relinquishUpstreamProbe(lease);
        accountManager.releaseAccount(lease, { status: 429, error: 'request_shape_refused', neutral: true });
        console.log(`[Maxpool] 429 on "${account.name}" is a request-shape refusal (not Claude Code) — subscription accounts left active`);
        if (logDir) {
          logSections.push(`=== RESPONSE 429 — "${account.name}" refused request shape (subscription accounts untouched) ===\n${formatHeaders(upstreamRes.headers)}`);
          if (errorBody) logSections.push(`=== ERROR BODY ===\n${errorBody}`);
        }
        // Only SUBSCRIPTION logins refuse this shape. API-key and provider rows can
        // still serve it — exclude every subscription-shaped account (local oauth rows
        // and their cloud mirrors) and fail over if such a route remains (red-team
        // 2026-11-08: answering outright starved a request GLM would have served).
        excludedIndexes.add(account.index);
        for (const a of accountManager.accounts) {
          if (a.type === 'oauth') excludedIndexes.add(a.index); // local logins AND their cloud mirrors
        }
        if (
          canRetryBufferedBody
          && retryCount + 1 < maxAttempts
          && !clientHasRealBytes(res, requestInfo)
          && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
        ) {
          if (logDir) writeRequestLog(logDir, reqId, logSections);
          logFailedAttempt(account.name, 'request_shape_refused', 'subscription refused the request shape (not Claude Code)', 'moved');
          return forwardRequest(
            req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
          );
        }
        if (logDir) writeRequestLog(logDir, reqId, logSections);
        logFailedAttempt(account.name, 'request_shape_refused', 'subscription refused the request shape; no route serves it', 'surfaced');
        ctx.status = 429;
        sendErrorResponse(res, requestInfo, 429, {
          type: 'error',
          error: { type: 'rate_limit_error', message: REQUEST_SHAPE_REFUSAL_MESSAGE },
        }, { [REQUEST_SHAPE_REFUSAL_HEADER]: '1' });
        return;
      }

      const rateLimit = nativeLimit || classifyRateLimit(account, rateLimitHeaders, errorBody, { model: requestInfo.model, retryAfter });
      if (rateLimit.scope === 'upstream') {
        const parsedError = parseJsonError(errorBody);
        const fingerprint = `429:${rateLimit.fingerprint || overloadFingerprint(errorBody, body)}`;
        const incident = recordRequestIncident(requestInfo, fingerprint, account.index, retryAfter);
        accountManager.markProvisionalUpstreamFailure(account.index, 429, fingerprint, retryAfter);
        accountManager.releaseAccount(lease, {
          status: 429,
          error: 'upstream_throttled',
          neutral: true,
        });
        excludedIndexes.add(account.index);

        if (logDir) {
          logSections.push(`=== RESPONSE 429 — "${account.name}" server-throttled ${retryAfter}s ===\n${formatHeaders(upstreamRes.headers)}`);
          if (errorBody) logSections.push(`=== ERROR BODY ===\n${errorBody}`);
        }

        if (
          canRetryBufferedBody
          && retryCount + 1 < maxAttempts
          && !clientHasRealBytes(res, requestInfo)
          && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
        ) {
          // Forced move (review 2026-11-16, 5b): label it, so the TUI breakdown and the
          // forced-moves signal see it instead of an unlabelled 'other'.
          requestInfo._moveCause = 'wall';
          logFailedAttempt(account.name, 'upstream_429', `server-side throttle, retry-after ${retryAfter}s`, 'moved');
          return forwardRequest(
            req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
          );
        }

        if (accountManager.shouldPromoteUpstreamFailure(incident, requestInfo)) {
          accountManager.clearProvisionalUpstreamFailures(fingerprint, incident.accounts);
          accountManager.markUpstreamThrottled(
            incident.retryAfter,
            parsedError?.message || parsedError?.type || 'matching_request_wide_429s',
          );
          console.log('[Maxpool] Every eligible Claude account returned the same server-side 429; opening shared Anthropic throttle');

          const queued = await queueAndRetry(
            'Anthropic upstream is temporarily limiting requests',
            req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'upstream_throttle',
            { attempt: [account.name, 'upstream_429', 'request-wide server-side throttle'] },
          );
          if (queued) return;

          ctx.status = 429;
          sendErrorResponse(res, requestInfo, 429, {
            type: 'error',
            error: {
              type: 'rate_limit_error',
              message: 'Anthropic is temporarily limiting requests. Maxpool will retry automatically when capacity returns.',
            },
          }, { 'retry-after': String(computeRetryAfter(accountManager, requestInfo)) });
          return;
        }

        const queued = await queueAndRetry(
          `all routes failed after server-side 429 from "${account.name}"`,
          req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'capacity',
          { attempt: [account.name, 'upstream_429', 'server-side throttle; no other route'] },
        );
        if (queued) return;

        ctx.status = 429;
        sendErrorBody(res, requestInfo, 429, errorBody, upstreamRes.headers);
        return;
      }

      const promotedAmbiguous = rateLimit.scope === 'unknown'
        && accountManager.noteAmbiguousRateLimit(account.index, rateLimit.fingerprint, retryAfter);
      if (promotedAmbiguous) {
        const parsedError = parseJsonError(errorBody);
        accountManager.markUpstreamThrottled(
          retryAfter,
          parsedError?.message || parsedError?.type || 'matching_ambiguous_429s',
        );
        accountManager.releaseAccount(lease, {
          status: 429,
          error: 'upstream_throttled',
          upstreamThrottled: true,
          neutral: true,
        });

        const queued = await queueAndRetry(
          'Anthropic upstream is temporarily limiting requests',
          req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'upstream_throttle',
          { attempt: [account.name, 'upstream_429', 'matching ambiguous 429s — shared throttle opened'] },
        );
        if (queued) return;

        ctx.status = 429;
        sendErrorBody(res, requestInfo, 429, errorBody, upstreamRes.headers);
        return;
      }

      const resetAtMs = fiveHourRefusalAt(account, errorBody);
      accountManager.markRateLimited(account.index, retryAfter, {
        zaiSessionDeadline: resetAtMs,
        status: 429,
        providerCode: providerErrorCode(errorBody),
        recordFailure: false,
        fingerprint: rateLimit.scope === 'unknown' ? rateLimit.fingerprint : null,
        modelScope: rateLimit.modelScope || null,
        modelWindow: nativeLimit?.modelWindow,
        // Claude can learn from an isolated refusal only after the incident window.
        limitSignal: concurrencyRefusal(account, rateLimitHeaders, errorBody, rateLimit, resetAtMs),
        deferLearning: rateLimit.deferLearning && retryAfter < 30 * 60 && refusalDepth >= 2
          ? { depth: refusalDepth, seq: observedLeaseSeq } : null,
        lease,
      });
      // C2 REACTIVE CLAIM (2026-11-10): a 429 on the serving lease claims a held
      // reset AT ONCE, not after a full prober sweep. Only on the lease's LOCAL
      // account holding the credential (never a mirror row — its 429 is the
      // cloud's, and the cloud claims on its own side). A weekly-CLASS 429 (the
      // 7d header itself ≥ the wall) claims a general grant; a scoped 429 claims
      // only if the probe MEASURED that model's bucket at the wall. Uses the
      // current token; a 401 defers to the sweep.
      // FIRE-AND-FORGET (finding 4): the claim (profile GET + POST) runs OFF the
      // user's request — this request fails over at once; the claim unbenches the
      // account for the NEXT request when it lands. Never awaited here.
      // ROUTE UNTIL THE PROVIDER REFUSES, THEN SPEND PROMPTLY (owner 2026-11-28): routing
      // serves an account up to the refusal, so a reading of 99.9% must never leave its
      // reset waiting for a probe to say exactly 100%. ONE entry for every provider
      // (accountManager.onWeeklyRefusal): Claude claims a grant, Codex redeems a credit,
      // GLM redeems a weekly card — each through its usual rule, free-refill hold included.
      if (!account.remote) {
        const refusal = weeklyRefusalOf(account, rateLimitHeaders, errorBody, rateLimit, nativeLimit);
        try {
          if (resetAtMs && accountManager.providerReactiveReset) {
            Promise.resolve().then(() => accountManager.providerReactiveReset(account, resetAtMs, '5h'))
              .catch(() => { /* best-effort; the sweep retries */ });
          } else if (refusal && accountManager.onWeeklyRefusal) {
            Promise.resolve(accountManager.onWeeklyRefusal(account, refusal))
              .catch(() => { /* best-effort; the sweep retries */ });
          } else if (rateLimit.modelScope && account.type === 'oauth' && account.provider !== 'codex' && accountManager.tryReactiveClaim) {
            // A Claude model-scoped 429 claims that model's grant (measured bucket only).
            Promise.resolve(accountManager.tryReactiveClaim(account, { kind: rateLimit.modelScope }))
              .catch(() => { /* best-effort; the sweep retries */ });
          }
        } catch { /* a synchronous throw must not break the failover below */ }
      }
      accountManager.releaseAccount(lease, { status: 429, error: rateLimit.modelScope ? 'model_rate_limited' : 'rate_limited' });

      if (logDir) {
        logSections.push(`=== RESPONSE 429 — "${account.name}" rate-limited ${retryAfter}s ===\n${formatHeaders(upstreamRes.headers)}`);
        if (errorBody) logSections.push(`=== ERROR BODY ===\n${errorBody}`);
      }
      console.log(`[Maxpool] 429 on "${account.name}" — failing over before first byte`);
      excludedIndexes.add(account.index);
      const rlKind = rateLimit.modelScope ? 'model_rate_limited' : 'rate_limited';

      if (
        canRetryBufferedBody &&
        retryCount + 1 < maxAttempts &&
        !clientHasRealBytes(res, requestInfo) &&
        hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
      ) {
        requestInfo._moveCause = 'wall';
        logFailedAttempt(account.name, rlKind, `HTTP 429, benched ${retryAfter}s`, 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      if (nativeCodex && canRetryBufferedBody && retryCount + 1 < maxAttempts) {
        const redeemed = await redeemCodexForRequest(req, res, requestInfo, hooks);
        if (redeemed && !clientHasRealBytes(res, requestInfo)) {
          // The selection policy and re-read decide which account recovered.
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, new Set());
        }
      }
      const queued = await queueAndRetry(
        `all routes failed after 429 from "${account.name}"`,
        req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'quota',
        { attempt: [account.name, rlKind, `HTTP 429, benched ${retryAfter}s; no other route`], holdFor: account },
      );
      if (queued) return;

      ctx.status = 429;
      if (logDir) writeRequestLog(logDir, reqId, logSections);
      const retryPlan = accountManager.nextRetryForRequest?.(requestInfo, new Set()) || {};
      if (requestInfo._service) requestInfo._service.denied ||= capacityDenial(retryPlan);
      const willRecoverSoon = Number.isFinite(retryPlan.retryAfterMs);
      const realWaitS = willRecoverSoon ? Math.max(1, Math.ceil(retryPlan.retryAfterMs / 1000)) : 60;
      console.log(`[Maxpool] No route after failover — returning 429 (cause: ${retryPlan.cause || 'unavailable'}, recovers-soon: ${willRecoverSoon})`);
      sendErrorResponse(res, requestInfo, 429, {
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: unavailableMessage(accountManager, requestInfo, realWaitS, willRecoverSoon),
        },
      }, { 'retry-after': String(clientRetryAfterSeconds(retryPlan.retryAfterMs)) });
      return;
    }

    if ((account.type === 'provider' || openAI) && isProviderAuthStatus(upstreamRes.status)) {
      const errorBody = await readErrorBody(upstreamRes);
      const forbidden = upstreamRes.status === 403;
      if (forbidden) {
        // 403 = almost always QUOTA/PLAN exhaustion (e.g. Kimi Coding-Plan weekly maxed),
        // NOT bad credentials — the usage probe still succeeds with the same key. Cool it
        // down RECOVERABLY (rides the rate-limit recovery in _isAvailable → auto-un-benches
        // at expiry) instead of the permanent auth-disable that stranded it until restart.
        // `neutral` release so a transient quota-403 doesn't bump failure/scoring counters.
        accountManager.markRateLimited(account.index, PROVIDER_FORBIDDEN_COOLDOWN_SEC, { status: 403, recordFailure: false });
        accountManager.releaseAccount(lease, { neutral: true });
      } else {
        // A wire or translated 401 can arrive after this credential was rotated.
        if (openAI && upstreamHeaders.authorization !== `Bearer ${account.credential}`) {
          accountManager.releaseAccount(lease, { neutral: true });
          ctx.status = 502;
          if (!res.destroyed && !res.writableEnded) {
            sendErrorResponse(res, requestInfo, 502, { type: 'error', error: { type: 'overloaded_error', message: 'Upstream returned 502' } });
          }
          return;
        }
        // 401 = genuinely bad/missing credentials → permanent disable (needs re-auth).
        accountManager.markAuthFailed(account.index, upstreamRes.status, 'auth_failed');
        accountManager.releaseAccount(lease, { status: upstreamRes.status, error: 'auth_failed' });
      }
      excludedIndexes.add(account.index);

      if (logDir) {
        logSections.push(`=== RESPONSE ${upstreamRes.status} — "${account.name}" ${forbidden ? `cooled down ${PROVIDER_FORBIDDEN_COOLDOWN_SEC}s (quota/forbidden)` : 'disabled (auth)'}, failing over ===\n${formatHeaders(upstreamRes.headers)}`);
        if (errorBody) logSections.push(`=== ERROR BODY ===\n${errorBody}`);
      }
      console.log(`[Maxpool] ${upstreamRes.status} on provider "${account.name}" — ${forbidden ? `cooled down ${PROVIDER_FORBIDDEN_COOLDOWN_SEC}s (recoverable)` : 'disabled'} and failing over before first byte`);
      const authKind = forbidden ? 'provider_403' : 'auth_failed';

      if (
        canRetryBufferedBody &&
        retryCount + 1 < maxAttempts &&
        !clientHasRealBytes(res, requestInfo) &&
        hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
      ) {
        logFailedAttempt(account.name, authKind, `HTTP ${upstreamRes.status}`, 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      logFailedAttempt(account.name, authKind, `HTTP ${upstreamRes.status}; no other route`, 'surfaced');
      ctx.status = 502;
      if (logDir) writeRequestLog(logDir, reqId, logSections);
      sendErrorResponse(res, requestInfo, 502, {
        type: 'error',
        error: {
          type: 'provider_auth_error',
          message: `Fallback provider "${account.name}" returned HTTP ${upstreamRes.status}. Check its token, base URL, and model config.`,
        },
      });
      return;
    }

    if (upstreamRes.status === 529 && account.type !== 'provider' && !openAI) {
      const errorBody = await readErrorBody(upstreamRes);
      const retryAfter = parseRetryAfter(upstreamRes.headers.get('retry-after')) || 30;
      const fingerprint = overloadFingerprint(errorBody, body);
      const incident = recordRequestIncident(requestInfo, fingerprint, account.index, retryAfter);

      if (logDir) {
        logSections.push(`=== RESPONSE 529 — "${account.name}" overloaded ${retryAfter}s ===\n${formatHeaders(upstreamRes.headers)}`);
        if (errorBody) logSections.push(`=== ERROR BODY ===\n${errorBody}`);
      }

      accountManager.markProvisionalUpstreamFailure(account.index, 529, fingerprint, retryAfter);
      accountManager.releaseAccount(lease, {
        status: 529,
        error: 'upstream_overloaded',
        neutral: true,
      });
      excludedIndexes.add(account.index);

      if (
        canRetryBufferedBody
        && retryCount + 1 < maxAttempts
        && !clientHasRealBytes(res, requestInfo)
        && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)
      ) {
        requestInfo._moveCause = 'wall';
        logFailedAttempt(account.name, 'upstream_529', `overloaded, retry-after ${retryAfter}s`, 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      if (accountManager.shouldPromoteUpstreamFailure(incident, requestInfo)) {
        accountManager.clearProvisionalUpstreamFailures(fingerprint, incident.accounts);
        accountManager.markUpstreamThrottled(incident.retryAfter, 'matching_request_wide_529s');
        console.log('[Maxpool] Every eligible Claude account returned the same 529; opening shared Anthropic throttle');

        const queued = await queueAndRetry(
          'Anthropic upstream is overloaded',
          req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'upstream_throttle',
          { attempt: [account.name, 'upstream_529', 'request-wide overload — shared throttle opened'] },
        );
        if (queued) return;

        ctx.status = 529;
        sendErrorResponse(res, requestInfo, 529, {
          type: 'error',
          error: {
            type: 'overloaded_error',
            message: 'Anthropic is temporarily overloaded. Maxpool will retry automatically when capacity returns.',
          },
        });
        return;
      }

      const queued = await queueAndRetry(
        `all routes failed after HTTP 529 from "${account.name}"`,
        req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'capacity',
        { attempt: [account.name, 'upstream_529', 'overloaded; no other route'] },
      );
      if (queued) return;

      ctx.status = 529;
      sendErrorBody(res, requestInfo, 529, errorBody, upstreamRes.headers);
      return;
    }

    if (isRetriableUpstreamStatus(upstreamRes.status)) {
      await upstreamRes.body?.cancel();
      accountManager.markTransientFailure(account.index, `HTTP ${upstreamRes.status}`);
      accountManager.releaseAccount(lease);
      excludedIndexes.add(account.index);

      if (logDir) {
        logSections.push(`=== RESPONSE ${upstreamRes.status} — "${account.name}" cooling down, failing over ===\n${formatHeaders(upstreamRes.headers)}`);
      }

      // Only delegate the original, uncommitted attempt. After a cloud move or
      // its first ping, keep the cloud's existing exclusions and retry budget.
      const edgeDecides = nativeCodex && upstreamRes.status === 502 && requestInfo.codexReplayOptIn
        && attempt === 1 && !repairCount && !res.headersSent && canRetryBufferedBody
        && !res.writableEnded && !clientAlreadyGone(requestInfo) && !isThreadedIntent(threadIntent);
      if (!edgeDecides && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
        && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
        requestInfo._moveCause = 'link';
        logFailedAttempt(account.name, `upstream_${upstreamRes.status}`, 'retriable upstream status, cooling down', 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      const queued = await queueAndRetry(
        `all routes failed after ${upstreamRes.status} from "${account.name}"`,
        req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'capacity',
        { attempt: [account.name, `upstream_${upstreamRes.status}`, 'retriable upstream status; no other route'], holdFor: account },
      );
      if (queued) return;

      if (nativeCodex && upstreamRes.status === 502) {
        if (edgeDecides) res.setHeader(CODEX_REPLAY_HEADER, '1');
        const origin = codexWireStatus === 502 ? 'http' : 'translated';
        console.log(`[Maxpool] codex_502_${origin} replay=${edgeDecides ? 'allowed' : 'blocked'}`);
      }

      ctx.status = upstreamRes.status;
      sendErrorResponse(res, requestInfo, upstreamRes.status, {
        type: 'error',
        error: { type: 'overloaded_error', message: `Upstream returned ${upstreamRes.status}` },
      });
      return;
    }

    if (upstreamRes.status >= 400 && upstreamRes.status < 500) {
      const errorBody = await readErrorBody(upstreamRes);
      // A transcript a lenient provider (GLM/Kimi) produced can be rejected by
      // Anthropic on replay (a non-srvtoolu_ server_tool_use id, or a thinking
      // signature it can't validate). Detect it on an Anthropic account so we can
      // self-heal onto a provider instead of surfacing the 400.
      const anthropicIncompat = account.type !== 'provider' && isAnthropicIncompatBody(errorBody);
      // A provider (GLM ~200K / Kimi 256K context) rejecting an oversized request that
      // only a large-context Claude (1M) can hold — e.g. "exceeded model token limit:
      // 262144". Detect it ONLY on a provider (a Claude account's context-length 400 is
      // terminal — nothing bigger to fall to) so we can pin the session to Claude.
      const providerTooSmall = account.type === 'provider' && isContextLengthError(errorBody);
      // Same shape as providerTooSmall: the PROVIDER cannot take this body, Claude can.
      const providerRejectedShape = account.type === 'provider'
        && !providerTooSmall && isProviderParamRejection(errorBody);
      // DETERMINISTIC signature rejection (exact Anthropic wording) — the only trigger
      // for the strip-and-recover retry below. Deliberately NOT the fuzzy
      // isAnthropicIncompatBody heuristic, so a merely malformed request can never cause
      // us to rewrite a user's transcript.
      // Two deterministic shapes, both repairable by stripping: a signature Anthropic
      // can't validate, AND a provider block that carries NO signature field at all
      // ("messages.4.content.0.thinking.signature: Field required"). The second variant
      // used to fall straight through to a PERMANENT provider pin even though stripping
      // fixes it. Still deterministic — never the fuzzy isAnthropicIncompatBody heuristic.
      const isSignatureRejection = account.type !== 'provider' && !openAI
        && (/invalid `signature` in `thinking`/i.test(errorBody)
          || /content\.\d+\.thinking\.signature/i.test(errorBody)
          // A provider web search: `server_tool_use.id: String should match pattern
          // '^srvtoolu_…'`. Repairable by converting the pair to text (verified 200 OK) —
          // it used to fall through to a PERMANENT provider pin.
          || /server_tool_use\.id: String should match pattern/i.test(errorBody));
      // ORDERING REJECTION (2026-09-23): a mid-conversation `system` message sitting where
      // the API no longer accepts it. Anthropic has now stated the rule twice, differently:
      //   Aug: "must precede an 'assistant' message or end the array"
      //   Sep: "must follow a 'user' message or an 'assistant' message ending in a server
      //         tool result; the directive-only form (content: []) is accepted at any position"
      // The CLI legitimately emits mid-conversation system messages (mid-conversation-system
      // beta: compaction boundaries, injected reminders) at messages.NNN deep in history, so
      // this fires on ordinary long sessions. Repairable WITHOUT dropping anything: convert
      // the offending system to the directive-only form the API accepts at any position
      // (content: [], text moved into output_config) — a shape-preserving transformation,
      // not the orphaning re-anchor.
      const isOrderingRejection = account.type !== 'provider' && !openAI
        && upstreamRes.status === 400
        && /role 'system' must (follow|precede)/i.test(errorBody);
      // LOG THE ACTUAL REASON. Previously a 4xx recorded only "HTTP 400" and the upstream
      // message was never written anywhere, so a whole class of failures (e.g. a rejected
      // effort level breaking every web search) was invisible in the log — you could not
      // even grep for it. Truncated so a huge validation dump can't wall the file.
      if (upstreamRes.status >= 400 && upstreamRes.status !== 429) {
        const why = (() => {
          try { return JSON.parse(errorBody)?.error?.message || errorBody; } catch { return errorBody; }
        })();
        console.log(`[Maxpool] ${upstreamRes.status} from "${account.name}": ${String(why).slice(0, 300)}`);
        // ORG-DISABLED SUBSCRIPTION (2026-09-20): "OAuth authentication is currently not
        // allowed for this organization" means the plan is GONE server-side (canceled
        // subscription lapsed). Fail-over handles this request, but without a latch every
        // later request would pick the account again. recordProbeError latches
        // subscriptionGone on 3 strikes — the request path strikes once per hit, so this
        // converges after three routed attempts and benches it exactly like the probe path.
        if (account.type !== 'provider' && upstreamRes.status === 403
          && /not allowed for this organization|organization has disabled/i.test(String(why))) {
          accountManager.recordProbeError?.(account.index, String(why).slice(0, 160), 403);
        }
        // Providers answer with a code and no field name, so record what WE sent.
        if (account.type === 'provider') {
          console.log(`[Maxpool]   request shape: ${describeBodyShape(upstreamBody || body).slice(0, 600)}`);
          // OPT-IN BODY CAPTURE. The shape line is content-free by design, which is right
          // for a log that runs always — but it cannot diagnose a rejection that lives in
          // the message CONTENT. Measured 2026-09-11: every top-level field of a failing
          // [1210] body, and the full combination of them, returned 200 OK when replayed;
          // the cause is inside the 940-message transcript and invisible from a summary.
          // Writes the WHOLE request (the user's transcript) so it is OFF unless a human
          // sets the directory, and stops after a handful of samples.
          if (PROVIDER_4XX_CAPTURE_DIR && _provider4xxCaptured < PROVIDER_4XX_CAPTURE_MAX) {
            _provider4xxCaptured += 1;
            const n = _provider4xxCaptured;
            (async () => {
              try {
                await mkdir(PROVIDER_4XX_CAPTURE_DIR, { recursive: true });
                const stamp = new Date().toISOString().replace(/[:.]/g, '-');
                await writeFile(join(PROVIDER_4XX_CAPTURE_DIR, `${stamp}-${account.provider || 'provider'}-${n}.json`),
                  JSON.stringify({ status: upstreamRes.status, error: errorBody.slice(0, 2000),
                    account: account.name, body: (upstreamBody || body).toString('utf8') }), 'utf-8');
                console.log(`[Maxpool]   captured failing body ${n}/${PROVIDER_4XX_CAPTURE_MAX} -> ${PROVIDER_4XX_CAPTURE_DIR}`);
              } catch (e) { console.log(`[Maxpool]   capture failed: ${e?.message || e}`); }
            })();
          }
        }
      }
      const errorType = errorBody.includes('Invalid `signature` in `thinking` block')
        ? 'invalid_thinking_signature'
        : anthropicIncompat ? 'anthropic_incompatible_transcript'
        : providerTooSmall ? 'provider_context_too_small'
        : providerRejectedShape ? 'provider_rejected_request_shape'
        : `HTTP ${upstreamRes.status}`;
      const effortMode = classifyEffortRejection(errorBody);
      // A rejected effort level is a REQUEST-shaped fault, not an account-health signal —
      // release neutral so it never charges a consecutive-failure to a healthy account.
      // Same for a thinking-signature rejection: the TRANSCRIPT carries another
      // account's/provider's thinking, the Claude account itself is healthy, and the
      // strip-and-retry below recovers the request. Charging it a failure cooled healthy
      // accounts and filled the screen with red counts (2026-10-31: 26 such 400s across
      // 14 sessions, every one recovered, while two accounts showed 39/40 failed).
      // A damaged image in the client's history is the transcript's fault, not the account's.
      const unreadableImage = upstreamRes.status === 400 && !openAI && isUnreadableImageRejection(errorBody);
      const imageFix = unreadableImage && !requestInfo.imagesRepaired ? replaceUnreadableImages(body) : null;
      if (unreadableImage && !imageFix?.body) {
        console.log(`[Maxpool] Image rejection from "${account.name}" but no unreadable image to replace${requestInfo.imagesRepaired ? ' (already repaired)' : ''}; surfacing`);
      }
      const neutral = Boolean(effortMode) || errorType === 'invalid_thinking_signature';
      const releaseNeutral = neutral || Boolean(imageFix?.body);
      accountManager.releaseAccount(lease, releaseNeutral
        ? { status: upstreamRes.status, error: errorType, neutral: true }
        : { status: upstreamRes.status, error: errorType });

      if (logDir) {
        logSections.push(`=== RESPONSE ${upstreamRes.status} — non-retryable client error from "${account.name}" ===\n${formatHeaders(upstreamRes.headers)}`);
        if (errorBody) logSections.push(`=== ERROR BODY ===\n${errorBody}`);
        writeRequestLog(logDir, reqId, logSections);
      }
      if (errorType === 'invalid_thinking_signature') {
        console.log(`[Maxpool] Transcript carries another provider's thinking; stripping and retrying (account "${account.name}" is fine, not penalized)`);
        // Fail-safe: if this request had been MIGRATED to a different Claude account
        // this turn (cross-account thinking rebalance), the rejected block was issued
        // by the PRE-MIGRATION account. Revert the session there, exclude the failed
        // target, and retry PINNED to the issuer — so a rejected cross-account replay
        // self-heals instead of poisoning the session into a 400 loop. Signatures are
        // portable in practice (verified 2026-07-02); this only fires if Anthropic
        // ever account-binds them.
        // ONLY for a Claude→Claude migration. When the issuer is a PROVIDER, reverting
        // there is not a repair — the provider happily serves the request, but the
        // transcript keeps its provider-authored thinking blocks, so the very next turn
        // that routes back to Claude 400s on the SAME block. Measured 2026-08-09: the
        // same coordinate (messages.5.content.23) failed 4 times in 2 minutes, each one
        // reverting to the issuer and never repairing anything.
        // The correct repair for a provider-authored block is the strip below.
        const issuer = lease.migratedFromName
          ? accountManager.accounts?.find(a => a.name === lease.migratedFromName)
          : null;
        const issuerIsClaude = issuer && issuer.type !== 'provider';
        if (lease.migratedFromName && issuerIsClaude && requestInfo.sessionKey
          && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
          && resendAllowed(requestInfo)) {
          accountManager.revertSessionBinding(requestInfo.sessionKey, lease.migratedFromName);
          excludedIndexes.add(account.index);
          console.log(`[Maxpool] Thinking-signature fail-safe: reverting session to issuer "${lease.migratedFromName}" and retrying`);
          logFailedAttempt(account.name, 'invalid_thinking_signature', `migrated replay rejected; back to issuer "${lease.migratedFromName}"`, 'moved');
          return forwardRequest(
            req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, { ...requestInfo, pinnedAccountName: lease.migratedFromName },
            canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
          );
        }
      }

      // EFFORT REPAIR. A rejected output_config.effort is a hard failure of whatever the
      // client was doing (a web search, a tool call) — worth healing rather than surfacing.
      if (effortMode && !requestInfo.effortRepaired
        && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
        && resendAllowed(requestInfo)) {
        const fix = repairEffort(body, effortMode, errorBody);
        if (fix.body) {
          // Latch it so LATER turns apply the working level up front: the client resends the
          // same rejected setting every turn, and each rejection would otherwise charge a
          // consecutive-failure to a healthy account and deprioritise it in the router.
          accountManager.markSessionEffort?.(requestInfo.sessionKey, requestInfo.model, fix.effort);
          console.log(`[Maxpool] "${requestInfo.model || 'model'}" rejected effort "${requestInfo.effort || 'xhigh'}" (via ${account.name}); retrying with ${fix.effort ? `effort "${fix.effort}"` : 'the effort setting removed'}`);
          return forwardRequest(
            req, res, fix.body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, { ...requestInfo, effortRepaired: true },
            canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
          );
        }
      }

      // UNREADABLE IMAGE REPAIR: replace the damaged images and resend on the same account.
      // One-shot per request; the session is latched so later turns are repaired up front.
      if (imageFix?.body && canRepairBody && resendAllowed(requestInfo)) {
        markDamagedImageSession(damagedImageKey(requestInfo));
        console.log(`[Maxpool] Replaced ${imageFix.replaced} unreadable image(s) in this session's history and retrying on "${account.name}" [sess ${String(damagedImageKey(requestInfo) || '?').slice(0, 8)}]`);
        return forwardRequest(
          req, res, imageFix.body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, { ...requestInfo, imagesRepaired: true, repairCount: repairCount + 1 },
          imageFix.body.length <= retryConfig.maxRetryBufferBytes, canQueueBufferedBody, excludedIndexes,
        );
      }

      // RECOVER-ON-CLAUDE (preferred over the provider pin below): the transcript
      // carries provider-authored thinking blocks whose signature Anthropic rejects.
      // Strip exactly those blocks and retry on Claude, so a session that took even one
      // GLM/Kimi fallback turn is NOT bricked (or exiled to a provider) for the rest of
      // its life. Verified against the real API — the stripped history returns 200, with
      // text + tool_use preserved. Tried once per request (thinkingStripped guard); if it
      // still fails, the provider pin below is the fallback.
      // NOT gated on canRetryBufferedBody. That limit exists to stop a huge body being
      // re-sent across accounts on a FAILOVER — but a repair SHRINKS the body (measured:
      // 11.5MB → 5.7MB in 20ms) and is the only thing standing between the user and a
      // dead session. The body is already fully in memory by this point, so refusing to
      // rewrite it saves nothing; it just guarantees the 400 surfaces. Reported
      // 2026-08-10: "history too large to rewrite automatically" on a session the strip
      // would have fixed in 20ms. The retry it schedules re-checks the SHRUNK size.
      // ORDERING RECOVERY (2026-09-23): convert the offending system message(s) to the
      // directive-only form and retry on the SAME account — the request is now valid by
      // the API's own stated rule, so no failover is needed and the user never sees the
      // 400. One-shot per request via its own flag so a second ordering 400 (a rule we
      // have not modeled) still surfaces honestly instead of looping.
      // THE REPAIR'S OWN REJECTION (2026-09-25): some accounts' validators 400 the
      // output_config FIELD ITSELF ("Extra inputs are not permitted") even though the
      // ordering rule's own error text names it as the accepted form — a gradual
      // rollout on Anthropic's side (two accounts rejected it the same day
      // while a third accepted the identical repaired body). When that happens,
      // fall back to position-preserving re-anchoring instead of surfacing the 400.
      const isDirectiveFormRejection = account.type !== 'provider'
        && upstreamRes.status === 400
        && /output_config[^:]*: *Extra inputs are not permitted/i.test(errorBody);
      if (isDirectiveFormRejection && requestInfo.orderingRepaired && !requestInfo.orderingFallback && canRepairBody && resendAllowed(requestInfo)) {
        // Rewrite every directive-only system (the repair's own output) as a PLAIN
        // assistant turn carrying the directives text — ordinary history, accepted by
        // every validator, nothing dropped. A system ENDING the array stays legal
        // everywhere, so it is left alone.
        const json = JSON.parse(body.toString('utf8'));
        let folded = 0;
        json.messages = (json.messages ?? []).map((m, i, arr) => {
          if (m?.role !== 'system' || !('output_config' in m)) return m;
          if (i === arr.length - 1) return m;   // end-of-array system is legal universally
          folded++;
          const text = String(m.output_config?.directives ?? '');
          return { role: 'assistant', content: text ? [{ type: 'text', text }] : [{ type: 'text', text: '(system directive)' }] };
        });
        if (folded > 0) {
          const fixedBody = Buffer.from(JSON.stringify(json));
          console.log(`[Maxpool] Account rejects the directive-only form — folded ${folded} system directive(s) into plain turns`);
          return forwardRequest(
            req, res, fixedBody, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, { ...requestInfo, orderingFallback: true, repairCount: repairCount + 1 },
            fixedBody.length <= retryConfig.maxRetryBufferBytes, canQueueBufferedBody, excludedIndexes,
          );
        }
      }
      if (isOrderingRejection && !requestInfo.orderingRepaired && canRepairBody && resendAllowed(requestInfo)) {
        const coord = /messages\.(\d+)/.exec(errorBody);
        const { messages: fixedMessages, converted } = directiveOnlySystemMessages(
          JSON.parse(body.toString('utf8')).messages ?? [],
          coord ? Number(coord[1]) : -1);
        if (converted > 0) {
          const json = JSON.parse(body.toString('utf8'));
          json.messages = fixedMessages;
          const fixedBody = Buffer.from(JSON.stringify(json));
          console.log(`[Maxpool] Recovering session on Claude: converted ${converted} mis-positioned system message(s) to directive-only form`);
          return forwardRequest(
            req, res, fixedBody, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, { ...requestInfo, orderingRepaired: true, repairCount: repairCount + 1 },
            fixedBody.length <= retryConfig.maxRetryBufferBytes, canQueueBufferedBody, excludedIndexes,
          );
        }
      }
      if (isSignatureRejection && !requestInfo.thinkingStripped && canRepairBody && resendAllowed(requestInfo)) {
        console.log(`[Maxpool] Anthropic rejected a block: ${describeRejectedBlock(body, errorBody)}`);
        const { body: cleanBody, removed, converted } = stripForeignThinkingBlocks(body);
        if (cleanBody) {
          // Latch it so EVERY later turn is stripped up front instead of re-paying this
          // rejected round-trip (the client resends the full poisoned history each turn).
          accountManager.markSessionThinkingContaminated?.(requestInfo.sessionKey);
          console.log(`[Maxpool] Recovering session on Claude: stripped ${removed} provider thinking block(s), converted ${converted} provider search block(s) to text`);
          // Re-derive the retry budget from the SHRUNK body. Inheriting the old flag
          // would leave a now-5.7MB body permanently marked "too big to retry" because
          // it was 11.5MB before the repair — barring the very failover the repair
          // exists to enable.
          return forwardRequest(
            req, res, cleanBody, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, { ...requestInfo, thinkingStripped: true, repairCount: repairCount + 1 },
            cleanBody.length <= retryConfig.maxRetryBufferBytes, canQueueBufferedBody, excludedIndexes,
          );
        }
      }

      // COORDINATE REPAIR (runs after the broad strip found nothing, or found the wrong
      // thing). Anthropic pointed at an exact block index; trust that over our own shape
      // model. Its own flag, so it still fires on a request whose broad strip already ran.
      // Same reasoning as the broad strip above: a repair SHRINKS the body, so the
      // re-send limit must not bar it.
      if (isSignatureRejection && !requestInfo.rejectedBlockStripped && canRepairBody && resendAllowed(requestInfo)) {
        const { body: fixedBody, removed, type } = stripRejectedBlockClass(body, errorBody);
        if (fixedBody) {
          // Latch the session ONLY for the class the pre-strip can actually repair up
          // front. `stripForeignThinkingBlocks` never touches `redacted_thinking`, so
          // latching on it would make every later turn pay a rejected round-trip that
          // the pre-strip cannot prevent — and would mislabel the give-up message as a
          // GLM/Kimi story. Same reason `thinkingStripped` is set only for `thinking`:
          // setting it here would bar the broad strip on the retry.
          const preStripCanRepeat = type === 'thinking';
          if (preStripCanRepeat) accountManager.markSessionThinkingContaminated?.(requestInfo.sessionKey);
          console.log(`[Maxpool] Recovering session on Claude: Anthropic rejected a "${type}" block by index; removed ${removed} block(s) of that type`);
          return forwardRequest(
            req, res, fixedBody, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
            retryConfig, queueConfig, {
              ...requestInfo,
              rejectedBlockStripped: true,
              thinkingStripped: preStripCanRepeat || requestInfo.thinkingStripped,
              repairCount: repairCount + 1,
            },
            fixedBody.length <= retryConfig.maxRetryBufferBytes, canQueueBufferedBody, excludedIndexes,
          );
        }
      }

      // React-and-heal: Claude refused THIS transcript although the server-tool ids and
      // thinking it would refuse were repaired before the send. The 400 is pre-stream and the body
      // is buffered, so latch the session Anthropic-incompatible (sticky → once per
      // session) and retry PROVIDER-only, rather than surfacing the 400. Only worth
      // it when a provider can actually serve it (profile=all with a GLM/Kimi token).
      //
      // NO post-rejection conversion retry (review r2, 2026-11-09): detectTranscriptOrigin
      // flags exactly the ids the converter can convert, so the up-front strip has
      // already converted every curable block before the first send (pinned by
      // glm-mcp-two-turn F2). A rejection that reaches here has nothing convertible —
      // re-sending it was a guaranteed identical 400, and its latch stripped valid Claude
      // thinking from every later turn. Move to GLM/Kimi when one is available; else
      // the original 400 surfaces (below).
      const providerAvailable = accountManager.accounts?.some(a => a.type === 'provider' && a.enabled !== false);
      // Exact-shape gate (red-team M2) for the surfaced attempt line: the loose
      // isAnthropicIncompatBody matcher also fires on unrelated unknown-tag 400s (its
      // expected-tags list mentions server_tool_use), so key on the two MCP wordings or
      // the deterministic server-tool-id wording, never the fuzzy predicate.
      const incompatTagRejection = /server_tool_use\.id: String should match pattern/i.test(errorBody)
        || /mcp_tool_(use|result)/.test(errorBody)
          && /(does not match any of the expected tags|without a corresponding)/i.test(errorBody);
      if (anthropicIncompat && requestInfo.sessionKey && providerAvailable
        && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
        && resendAllowed(requestInfo)) {
        accountManager.markSessionIncompatible?.(requestInfo.sessionKey, requestInfo.homeProvider);
        excludedIndexes.add(account.index);
        console.log(`[Maxpool] Anthropic rejected this transcript (server_tool_use/thinking); pinning session to GLM/Kimi and retrying`);
        logFailedAttempt(account.name, 'transcript_rejected', 'Anthropic rejected the transcript; pinning to GLM/Kimi', 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, { ...requestInfo, anthropicIncompatible: true },
          canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      // React-and-heal: a PROVIDER (GLM/Kimi coding endpoint, fixed ~256K context)
      // rejected an oversized request only a 1M-context Claude can hold — e.g. Kimi's
      // "exceeded model token limit: 262144 (requested: 643557)". The coding leg IGNORES
      // the model id, so a K3/GLM-1M plan doesn't lift its ceiling. Latch the session
      // large-context (so its follow-up turns skip the too-small providers) and retry
      // EXCLUDING every provider → routes to Claude, or HOLDS for a Claude account,
      // instead of surfacing a 400 the client just retry-loops on. Only worth it when a
      // Claude account exists to serve it; with none, the 400 surfaces (nothing bigger).
      const claudeAvailable = accountManager.accounts?.some(a => a.type !== 'provider' && a.enabled !== false);
      if (providerTooSmall && requestInfo.sessionKey && claudeAvailable
        && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
        && resendAllowed(requestInfo)) {
        accountManager.markSessionLargeContext?.(requestInfo.sessionKey);
        // Bench EVERY provider: today's GLM + Kimi coding legs both cap at ~256K, so once
        // one 400s on size the others can't hold it either. If a genuine 1M-context
        // provider is ever added, make this exclusion context-limit-aware instead of
        // type-wide (the _isRequestCompatible gate would need the same treatment).
        for (const a of (accountManager.accounts || [])) {
          if (a.type === 'provider') excludedIndexes.add(a.index);
        }
        console.log(`[Maxpool] Provider "${account.name}" context too small for this request; pinning session to Claude and retrying`);
        logFailedAttempt(account.name, 'provider_context_too_small', 'request exceeds the provider context; pinning to Claude', 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, { ...requestInfo, largeContext: true },
          canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      // A provider that will not take this body: retry on Claude instead of handing the
      // user an opaque provider code. Unlike the context-too-small case this does NOT
      // latch the session — the fault is one request's shape, not a durable property of
      // the conversation, and latching would evict a session from GLM on a single blip.
      if (providerRejectedShape && claudeAvailable
        && canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
        && resendAllowed(requestInfo)) {
        for (const a of (accountManager.accounts || [])) {
          if (a.type === 'provider') excludedIndexes.add(a.index);
        }
        console.log(`[Maxpool] Provider "${account.name}" rejected this request's shape (${String(errorBody).slice(0, 120)}); retrying on Claude`);
        logFailedAttempt(account.name, 'provider_shape_rejected', 'provider will not take this body; retrying on Claude', 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo,
          canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }

      // Nothing could heal it — replace the cryptic upstream 400 with the real cause and
      // the actual way out. This is what the user saw for hours as a bare
      // "400 messages.51.content.8: Invalid `signature` in `thinking` block".
      // Trigger on the DETERMINISTIC signature rejection only — never the fuzzy
      // isAnthropicIncompatBody heuristic, so an unrelated malformed request keeps its
      // own upstream error instead of being mislabelled a provider-contamination.
      if (isSignatureRejection && !clientHasRealBytes(res, requestInfo)) {
        const provs = (accountManager.accounts || []).filter(a => a.type === 'provider');
        // Say only what ACTUALLY happened. `thinkingStripped` is set only when the strip
        // ran; without it we found nothing provider-shaped, so claiming we stripped —
        // or blaming GLM/Kimi — would misdirect the user.
        // Log the shape on the way out: this is the ONE place a give-up is observable,
        // and without it the two surviving explanations (a block the strip cannot see
        // vs. a body over the retry buffer) are indistinguishable in the log.
        console.log(`[Maxpool] Unrepaired signature 400: ${describeRejectedBlock(body, errorBody)} bufferable=${canRetryBufferedBody} stripped=${!!requestInfo.thinkingStripped}`);
        // `peek` (not the full class-strip) — reads only `.type`, no parse+rebuild.
        // Read it regardless of body size: the repairs are no longer size-gated, so a
        // large body reaches here for a REAL reason (an unremovable block type) and the
        // user deserves to be told which one.
        const rejectedType = peekRejectedBlockType(body, errorBody);
        // NOTE: no "too large to rewrite" branch any more — the repairs above are no
        // longer gated on canRetryBufferedBody, so size never blocks a repair attempt.
        const what = rejectedType && rejectedType !== 'thinking' && rejectedType !== 'redacted_thinking'
            ? `Anthropic rejected a "${rejectedType}" block in this session's history, which maxpool cannot remove without losing conversation content.`
            : requestInfo.thinkingStripped || requestInfo.rejectedBlockStripped
              ? 'This session ran on GLM/Kimi earlier, and Anthropic will not accept parts of what they wrote. Maxpool repaired what it could and retried on Claude, but Anthropic still rejected the history.'
              : "Anthropic rejected part of this session's history that maxpool could not repair automatically.";
        const hint = provs.length === 0
          ? ''
          : provs.every(a => a.enabled === false)
            ? ' If this session previously ran on GLM/Kimi, re-enabling that provider in the maxpool TUI (a → t) lets it continue there.'
            : '';
        ctx.status = 400;
        sendErrorResponse(res, requestInfo, 400, {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            // The lead depends on whether the session is actually RECOVERABLE. Telling a
            // user "this one cannot continue" and then "run /compact and it will keep
            // going" is two mutually exclusive remedies in one sentence.
            message: canRetryBufferedBody
              ? `Start a new session to keep working — this one cannot continue. ${what}${hint}`
              : `${what}${hint}`,
          },
        });
        return;
      }

      if (anthropicIncompat && incompatTagRejection) {
        logFailedAttempt(account.name, 'transcript_rejected', 'Anthropic rejected the transcript; nothing convertible to repair', 'surfaced');
      }
      ctx.status = upstreamRes.status;
      sendErrorBody(res, requestInfo, upstreamRes.status, errorBody, upstreamRes.headers);
      return;
    }

    if (upstreamRes.status < 400) {
      // (the probe was already settled at the header boundary above — this only
      // records the account-level "upstream accepted us" signal)
      accountManager.markUpstreamAccepted?.(account.index);
    }

    // Log response headers
    if (logDir) {
      logSections.push(`=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers)}`);
    }

    ctx.status = upstreamRes.status;

    // Build response headers (skip hop-by-hop and encoding headers)
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key === 'transfer-encoding' || key === 'connection') continue;
      // Strip content-encoding/content-length since fetch may auto-decompress
      if (key === 'content-encoding' || key === 'content-length') continue;
      if (key === CODEX_REPLAY_HEADER) continue;   // hop-specific private verdict: never forwarded
      responseHeaders[key] = value;
    }
    // SERVED-ROUTE HEADERS (2026-11-26): the model echo below is normalized back to the
    // client's requested Claude name, so a pool that only RELAYS this answer (a laptop
    // forwarding over a pool link) cannot see which model really served it. Name the
    // provider and the model this pool sent upstream, so the relaying pool can answer
    // /maxpool/last-route for the reply. Codex already sets the model header itself.
    if (SERVED_ROUTE_PROVIDERS.has(account.provider)) {
      responseHeaders[SERVED_PROVIDER_HEADER] = account.provider;
      if (!responseHeaders[SERVED_MODEL_HEADER]) {
        const sent = servedModelFor(account, requestInfo.model, requestInfo.client);
        if (sent) responseHeaders[SERVED_MODEL_HEADER] = sent;
      }
    }
    // Per-person link protocol: the account this attempt serves on. When a keep-alive has
    // already sent the headers (naming an earlier attempt's account), streamResponse
    // carries it in band instead.
    if (requestInfo.pinEligible && requestInfo.pinAccount != null && !account.remote) responseHeaders[SERVED_ACCOUNT_HEADER] = encodeURIComponent(account.name);

    if (!upstreamRes.body) {
      if (!res.headersSent) res.writeHead(upstreamRes.status, responseHeaders);
      // An empty 2xx is the whole answer: book it before the release gives the claim back.
      if (upstreamRes.status < 300 && !requestInfo.queueHeartbeatActive) accountManager.commitPerPersonServed?.(requestInfo, account);
      accountManager.releaseAccount(lease, { success: upstreamRes.status < 500, status: upstreamRes.status });
      if (logDir) {
        logSections.push(`=== RESPONSE BODY ===\n(empty)`);
        writeRequestLog(logDir, reqId, logSections);
      }
      res.end();
      return;
    }

    const isStreaming = (upstreamRes.headers.get('content-type') || '').includes('text/event-stream');

    if (isStreaming) {
      const streamLog = logDir ? [] : null;
      // PROVIDER-THINKING SCRUB (owner 2026-11-05): applied inside streamResponse at the
      // res.write boundary only — usage accounting, capacity and streamLog below still
      // see the ORIGINAL upstream stream (red-team finding 6).
      const scrubber = scrubEnabledFor(account, { providerThinkingScrub: requestInfo.providerThinkingScrub })
        ? new ProviderThinkingScrubber({ onScrub: () => requestInfo._scrubbed = (requestInfo._scrubbed || 0) + 1 })
        : null;
      // CAPACITY LEDGER: accrue in a FINALLY — a stream that dies mid-flight throws
      // from streamResponse, and the tokens genuinely delivered before the failure
      // are real capacity; skipping them under-counts exactly the longest
      // generations (red-team F5). One accrual per request, per-stream running max
      // (M3 — cumulative interim deltas must not be summed).
      const discardedPrefix = {};
      try {
        await streamResponse(upstreamRes.body, res, upstreamRes.status, responseHeaders, account.index, accountManager, streamLog, requestInfo, undefined, scrubber, discardedPrefix, attempt);
      } finally {
        const capacity = discardedPrefix.usage ?? requestInfo;
        accountManager.accrueCapacity?.(account.index, {
          input: capacity._capacityInput || 0,
          output: capacity._capacityOutput || 0,
          cacheRead: capacity._capacityCacheRead || 0,
          cacheCreation: capacity._capacityCacheCreation || 0,
          model: requestInfo.model,
        });
      }
      accountManager.releaseAccount(lease, { success: true, status: upstreamRes.status });
      if (logDir) {
        logSections.push(`=== RESPONSE BODY (streamed) ===\n${streamLog.join('')}`);
        writeRequestLog(logDir, reqId, logSections);
      }
      // SCRUB VISIBILITY (E2E verification V1): the counter existed but was never
      // surfaced — client-side "no thinking" is indistinguishable from "z.ai emitted
      // none". One line whenever the scrub actually removed blocks.
      if (scrubber && (requestInfo._scrubbed || scrubber.convertedCount)) {
        console.log(`[Maxpool] scrub: ${describeScrub(scrubber.stats())} from "${account.name}" response [sess ${String(requestInfo.sessionKey || '?').slice(0, 8)}]`);
      }
    } else {      // Bound the non-streaming body read so a mid-body upstream stall can't hang
      // the request forever and leak the lease (same class as the streaming idle
      // guard). On timeout → UPSTREAM_BODY → the caller frees the lease.
      // F4: read through a reader we OWN so an abandoned read can really be cancelled — arrayBuffer() holds
      // the stream's lock, which made `body.cancel()` a no-op and left the orphaned read (and its socket) running.
      const bodyReader = upstreamRes.body?.getReader?.() ?? null;
      const bodyP = bodyReader
        ? (async () => {
          const chunks = [];
          for (;;) {
            const { done, value } = await bodyReader.read();
            if (done) return Buffer.concat(chunks);
            chunks.push(Buffer.from(value));
          }
        })()
        : upstreamRes.arrayBuffer();
      bodyP.catch(() => {});
      let bodyTimer;
      // B3: bounded by min(UPSTREAM_BODY_MS, remaining) when the request carries a deadline.
      const bodyWait = nonStreamBodyWait(requestInfo, UPSTREAM_BODY_MS);
      const bodyTimeout = new Promise((_, reject) => {
        bodyTimer = setTimeout(
          () => reject(Object.assign(new Error('upstream body timeout'), { code: bodyWait.deadlineBound ? 'UPSTREAM_DEADLINE' : 'UPSTREAM_BODY' })),
          bodyWait.ms,
        );
        bodyTimer.unref?.();
      });
      // B10: the pre-response close listener was dropped when the headers arrived, so during this
      // body read nobody watches the client. Without this, a client that left mid-read still gets
      // a second upstream call when the read fails (the move path re-sends for a dead socket).
      let onBodyClientClose;
      const clientLeft = new Promise((_, reject) => {
        const gone = () => reject(Object.assign(new Error('client closed during body read'), { code: 'CLIENT_GONE_BODY' }));
        if (res.destroyed || res.closed) { gone(); return; }
        onBodyClientClose = gone;
        res.once('close', onBodyClientClose);
      });
      clientLeft.catch(() => {});
      let arr;
      try {
        arr = await Promise.race([bodyP, bodyTimeout, clientLeft]);
      } catch (e) {
        // Client gone / deadline / stalled body: stop the orphaned read and close the upstream socket now.
        try { await (bodyReader ? bodyReader.cancel() : upstreamRes.body?.cancel()); } catch { /* already closed */ }
        throw e;
      } finally {
        clearTimeout(bodyTimer);
        if (onBodyClientClose) res.off('close', onBodyClientClose);
      }
      const buf = Buffer.from(arr);
      extractUsageFromBody(buf, account.index, accountManager, requestInfo);
      markThinkingFromResponse(buf, accountManager, requestInfo);
      if (upstreamRes.ok && ['codex', 'zai', 'kimi'].includes(account.provider)) {
        const reply = safeJsonParse(buf);
        accountManager.rememberMessageRoute?.(reply?.id, account.provider, requestInfo._routeModel || reply?.model);
      }
      // A heartbeat already committed SSE. The buffered answer below becomes a
      // downstream error; settle the placement comparison on that same outcome.
      if (requestInfo.queueHeartbeatActive && requestInfo._service) requestInfo._service.terminal = 'failed';
      // PER-PERSON booking: the whole body is in hand and goes to the client right below (a
      // heartbeat-committed stream gets an error instead, a gone client gets nothing).
      if (upstreamRes.status < 300 && !requestInfo.queueHeartbeatActive && !res.destroyed) {
        accountManager.commitPerPersonServed?.(requestInfo, account);
      }
      accountManager.releaseAccount(lease, { success: upstreamRes.status < 500, status: upstreamRes.status });
      if (logDir) {
        try {
          logSections.push(`=== RESPONSE BODY ===\n${JSON.stringify(JSON.parse(buf.toString()), null, 2)}`);
        } catch {
          logSections.push(`=== RESPONSE BODY (${buf.length} bytes) ===\n${buf.toString().slice(0, 8192)}`);
        }
        writeRequestLog(logDir, reqId, logSections);
      }
      if (requestInfo.queueHeartbeatActive) {
        clearQueueHeartbeat(requestInfo);
        if (!res.destroyed && !res.writableEnded) {
          // We already committed `200 text/event-stream` (the queue heartbeat), but
          // the resumed upstream returned a NON-streaming body. Writing the raw JSON
          // as a lone `data:` line corrupts the client's SSE parser (no message_start
          // envelope, no message_stop). Frame it as a proper SSE error event so the
          // client fails cleanly instead of hanging/mis-parsing. (Rare: an upstream
          // honoring stream:true never lands here; reachable on a fallback upstream
          // quirk.)
          res.write(`event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: {
              type: 'api_error',
              message: `Upstream returned a non-streaming ${upstreamRes.status} response for a streaming request`,
            },
          })}\n\n`);
          res.end();
        }
      } else {
        // MODEL ECHO: rewrite the provider's model id back to the client's before the
        // body reaches Claude Code. Computed BEFORE writeHead so a length change lands
        // in the SAME header block — setting content-length after writeHead is a no-op
        // and would ship a body/length mismatch (the client then hangs or truncates).
        // PROVIDER-THINKING SCRUB runs in the SAME lane (red team finding 2: CC falls
        // back to non-streaming exactly when providers misbehave; an SSE-only scrub
        // would re-poison histories on the degraded path). Same header rule applies.
        let outBuf = normalizeModelEcho(buf, requestInfo.model);
        if (scrubEnabledFor(account, { providerThinkingScrub: requestInfo.providerThinkingScrub })) {
          const scrubStats = {};
          const scrubbed = scrubProviderResponseBody(safeJsonParse(outBuf), scrubStats);
          if (scrubbed) {
            outBuf = Buffer.from(JSON.stringify(scrubbed));
            requestInfo._scrubbed = (requestInfo._scrubbed || 0) + scrubStats.thinking + scrubStats.unknown.length;
            // SCRUB VISIBILITY (E2E V1): ONE summary line per response, matching the
            // streaming lane's line.
            console.log(`[Maxpool] scrub: ${describeScrub(scrubStats)} from "${account.name}" response (buffered)`);
          }
        }
        const outHeaders = outBuf === buf
          ? responseHeaders
          : { ...responseHeaders, 'content-length': String(outBuf.length) };
        if (!res.headersSent) res.writeHead(upstreamRes.status, outHeaders);
        res.end(outBuf);
      }
    }
  } catch (err) {
    res.off('close', onClientClose);
    // Client disconnected mid-flight → we aborted the upstream fetch. Release the
    // lease (free the scarce account) and STOP: no retry (the client is gone), no
    // write (the socket is dead).
    if (clientGone.signal.aborted) {
      // LOG IT. This silent return hid every client-side give-up: 60 requests in 2.4 days
      // died here leaving only an indistinguishable `(null, 300.0s)` line. `committed`
      // separates "the user saw a partial answer" (real harm, unretryable) from "the user
      // was still waiting" — and the elapsed time is what exposes a client watchdog firing
      // at its floor while maxpool was still happily holding the request.
      const heldMs = Date.now() - (requestInfo.startedAt || Date.now());
      // clientHasRealBytes, not headersSent: the keep-alive commits headers with only pings.
      const gotOutput = clientHasRealBytes(res, requestInfo);
      console.log(`[Maxpool] Client left after ${(heldMs / 1000).toFixed(1)}s on "${account.name}" `
        + `(${gotOutput ? 'mid-response — output already sent' : 'still waiting, nothing sent'})`);
      logFailedAttempt(account.name, 'client_cancelled', `client left after ${(heldMs / 1000).toFixed(1)}s (${gotOutput ? 'mid-response' : 'still waiting'})`, 'released-cancel');
      requestInfo._clientCancelled = true;
      releaseOnClientGone();
      return;
    }
    // B10: the client left during the non-streaming BODY read. Not an account fault, nothing to move,
    // nothing to write to: release neutral and stop (the move path below would fetch on a dead socket).
    if (err?.code === 'CLIENT_GONE_BODY') {
      const heldMs = Date.now() - (requestInfo.startedAt || Date.now());
      console.log(`[Maxpool] Client left after ${(heldMs / 1000).toFixed(1)}s on "${account.name}" (during the response body read) — released, not retried`);
      logFailedAttempt(account.name, 'client_cancelled', `client left after ${(heldMs / 1000).toFixed(1)}s (body read)`, 'released-cancel');
      requestInfo._clientCancelled = true;
      accountManager.relinquishUpstreamProbe?.(lease);
      accountManager.releaseAccount(lease, { neutral: true, error: 'client_cancelled', kind: 'client_cancelled' });
      clearQueueHeartbeat(requestInfo);
      accountManager.removeQueuedRequest?.(requestInfo);
      return;
    }
    // B12: the wait was cut by the CLIENT'S deadline — neither an account fault (no markTransientFailure
    // streak) nor a link fault. Release neutral and answer a retryable 504; nothing is moved or re-sent.
    if (err.code === 'UPSTREAM_DEADLINE') {
      accountManager.relinquishUpstreamProbe?.(lease);
      accountManager.releaseAccount(lease, { neutral: true, error: 'deadline', kind: 'deadline' });
      ctx.status = 504;
      logFailedAttempt(account.name, 'deadline', `no answer after ${heldSeconds(lease)}s (client patience), non-streaming`, 'surfaced');
      if (logDir) {
        logSections.push(`=== DEADLINE ===\n${err.message}`);
        writeRequestLog(logDir, reqId, logSections);
      }
      sendDeadlineResponse(res, requestInfo);
      return;
    }
    // undici reports every socket/DNS/TLS failure as the bare string "fetch failed" and
    // hangs the REAL reason off err.cause. Logging err.message alone threw that away: 588
    // "fetch failed" lines and ZERO ECONNRESET/ENOTFOUND/UND_ERR in the whole log, leaving
    // every incident unattributable (DNS? TLS? socket exhaustion?).
    const rootCause = err.cause?.code || err.cause?.message || err.code || '';
    console.error(`[Maxpool] Upstream error (account "${account.name}"):`, err.message
      + (rootCause && !String(err.message).includes(rootCause) ? ` (cause: ${rootCause})` : ''));

    // SAFEGUARD-REFUSAL REROUTE (2026-09-14): streamResponse detected a
    // stop_reason:"refusal" while still holding the first events — nothing was ever
    // written to the client (usage is 0/0 on these; no model output exists). Every
    // Anthropic account shares the classifier, so retrying another Anthropic account
    // is guaranteed re-refusal: exclude ALL Anthropic accounts and re-dispatch onto a
    // provider. If no provider is available,
    // fall through to the normal error path — the client sees the same message it
    // would have seen before this feature existed.
    // !clientHasRealBytes, not !headersSent: a slow turn whose keep-alive committed
    // (pings only) is just as reroutable as a fast one (review r2 B).
    if (err.code === 'REFUSAL_RETRY' && canRetryBufferedBody && !clientHasRealBytes(res, requestInfo) && resendAllowed(requestInfo)) {
      const category = err.refusalCategory || 'unknown';
      const anthropicIndexes = accountManager.accounts
        .filter(a => a.type !== 'provider')
        .map(a => a.index);
      anthropicIndexes.forEach(i => excludedIndexes.add(i));
      const providerAvailable = accountManager.accounts.some(a => a.type === 'provider' && !excludedIndexes.has(a.index));
      // No re-reroute latch: once rerouted, the turn is served by a PROVIDER, which never
      // arms the hold (above), so it cannot refuse-and-reroute again. Mutation-tested
      // 2026-09-14: removing a latch changed nothing on any constructible path.
      if (providerAvailable && retryCount + 1 <= maxAttempts) {
        console.log(`[Maxpool] Anthropic safeguard refusal (${category}) on "${account.name}" — rerouting turn to a provider account`);
        logFailedAttempt(account.name, 'safeguard_refusal', `${category}; rerouting to a provider`, 'moved');
        accountManager.releaseAccount(lease, { success: true, status: 200, refusal: category });
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }
      console.log(`[Maxpool] Anthropic safeguard refusal (${category}) — no provider route available; surfacing error`);
    }

    if (logDir) {
      logSections.push(`=== ERROR ===\n${err.stack || err.message}`);
      writeRequestLog(logDir, reqId, logSections);
    }

    const isTransient = err instanceof Error &&
      (err.message.includes('fetch failed') ||
        // Read BOTH: on an undici fetch rejection err.code is undefined and the code lives
        // on err.cause, so the bare err.code branches were dead — only the 'fetch failed'
        // string match kept this classification alive.
        isNetworkCode(err.code) || isNetworkCode(err.cause?.code) ||
        // Upstream-hang guards: a stalled connection is network-class, not the
        // account's fault → 5s cooldown + release + (pre-headers) retry elsewhere;
        // once committed, isTransient falls through to sendErrorResponse which ends
        // the client's SSE cleanly (frees the lease AND unhangs the client).
        err.code === 'UPSTREAM_TTFB' || err.code === 'UPSTREAM_IDLE' || err.code === 'UPSTREAM_BODY' ||
        err.message.includes('terminated'));

    if (isTransient) {
      // Network-class (ECONNRESET / fetch failed / timeout / terminated): short fixed
      // cooldown, no exponential escalation — the fleet auto-recovers seconds after
      // connectivity returns instead of being benched for up to 15 min.
      const transientKind = err.code || (err.message || 'network_error').slice(0, 40);
      // D3 retry-same: a first-byte timeout on a BIG prompt goes back to the SAME
      // account once — no cooldown (it would make the account unavailable to its own
      // retry), no exclusion, through the normal acquire path via a one-hop hint (P1).
      // The second timeout falls through to the move path below.
      if (err.code === 'UPSTREAM_TTFB' && canRetryBufferedBody && !res.destroyed && !res.writableEnded
        && retrySameEligible(account, requestInfo, res, queueConfig)) {
        requestInfo.sameAccountRetried = true;
        requestInfo.retrySameAccountName = account.name;
        accountManager.releaseAccount(lease, { error: 'upstream_ttfb', scope: 'request' });
        requestInfo.pendingRetrySame = { account: account.name, kind: transientKind,
          detail: `no first byte after ${heldSeconds(lease)}s on a ${Math.round((requestInfo.bodyBytes || 0) / 1000)}KB prompt` };
        // retryCount NOT bumped: maxAttempts is sized by ACCOUNT COUNT (failover budget);
        // a same-account retry is not a failover and must not eat the move it may still
        // need (2 accounts: retry-same + move = 2 hops). sameAccountRetried bounds it.
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }
      // A first-byte / idle / stalled-body timeout is REQUEST-scoped (D4, review r2 A): it soft-cools the
      // account for NEW placements only — conversations held on it keep it — and only 3
      // in a row escalate to an account fault. Every other network class (reset, DNS,
      // fetch failed) is fleet-wide connectivity: the short fixed account cooldown. The
      // release carries no error/status, so it moves no counter itself.
      const requestScoped = isRequestScopedTimeout(err);
      accountManager.markTransientFailure(account.index, err.code || err.message || 'network_error',
        { network: true, scope: requestScoped ? 'request' : 'account' });
      accountManager.releaseAccount(lease);
      excludedIndexes.add(account.index);
      if (res.destroyed || res.writableEnded) return;
      // hasEligibleRoute like every sibling gate: with no route left the network-cause
      // hold below is the honest path (a move would land in the no-account queue and
      // answer with a misleading quota message).
      if (canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
        && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
        requestInfo._moveCause = 'link';
        logFailedAttempt(account.name, transientKind, `transient after ${heldSeconds(lease)}s`, 'moved');
        return forwardRequest(
          req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
          retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
        );
      }
      const interrupted = requestInfo._answerDeliveredAt === attempt;
      if (interrupted) logFailedAttempt(account.name, transientKind, 'interrupted after output', 'surfaced');
      const queued = !interrupted && await queueAndRetry(
        `all routes failed after network error from "${account.name}"`,
        req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'network',
        { attempt: [account.name, transientKind, 'transient; no other route'], holdFor: account },
      );
      if (queued) return;
      // F3: a request with a deadline that ran out of routes on a first-byte timeout answers the request-scoped
      // 504 (the Mac books it neutral), never a bare 503 that cools its row and counts a failure. Direct
      // long-patience clients get the same answer (R2-2); an old Mac never has a deadline here (F1 gate).
      if (err.code === 'UPSTREAM_TTFB' && !requestInfo.stream && requestInfo.deadlineAt != null) {
        ctx.status = 504;
        logFailedAttempt(account.name, 'deadline', `no first byte after ${heldSeconds(lease)}s (hop cap), no route left`, 'surfaced');
        sendDeadlineResponse(res, requestInfo);
        return;
      }
      ctx.status = 503;
      // Record the user-facing failure explicitly so it's greppable in the event
      // log (the in-memory TUI feed scrolls away). `err` is the last network error.
      const lastCode = err.code || err.cause?.code || (err.message || '').slice(0, 40);
      console.error(`[Maxpool] Returned connection_unavailable ${interrupted ? 'after output' : 'before output'} (last: "${account.name}" — ${lastCode})`);
      sendErrorResponse(res, requestInfo, 503, {
        type: 'error',
        error: {
          type: 'connection_unavailable',
          message: interrupted
            ? `The reply was interrupted (${lastCode}). Check any actions already taken before continuing`
            : `The connection dropped before the reply started (${lastCode}). This is not a quota problem. Try sending the message again`,
        },
      });
      return;
    }

    accountManager.releaseAccount(lease, { error: err.message });
    if (canRetryBufferedBody && retryCount + 1 < maxAttempts && !clientHasRealBytes(res, requestInfo)
      && hasEligibleRoute(accountManager, requestInfo, excludedIndexes)) {
      account.status = 'error';
      excludedIndexes.add(account.index);
      requestInfo._moveCause = 'link';
      logFailedAttempt(account.name, (err.code || err.message || 'error').toString().slice(0, 40), err.message, 'moved');
      return forwardRequest(
        req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir,
        retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, excludedIndexes,
      );
    }
    const queued = await queueAndRetry(
      `all routes failed after proxy error from "${account.name}"`,
      req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
      retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, 'proxy',
      { attempt: [account.name, (err.code || err.message || 'error').toString().slice(0, 40), `no other route after ${err.message}`], holdFor: account },
    );
    if (queued) return;
    ctx.status = 502;

    sendErrorResponse(res, requestInfo, 502, {
      type: 'error',
      error: { type: 'proxy_error', message: `Upstream error: ${err.message}` },
    });
  }
}

/**
 * The longest this request may sit waiting for a first byte before the CLIENT gives up.
 * Streaming: the client's own tolerance (x-maxpool-client-stream-idle-ms × 0.8, else the
 * conservative streamClientToleranceMs = 240s for a bare `claude`), never past the CLI's
 * absolute 30-min stream ceiling. The pre-headers keep-alive (streamForwardGraceMs) is
 * what keeps the client's idle watchdog fed during that wait, on both paths.
 * Non-streaming: nothing keeps the client alive pre-headers, so no scaling at all — the
 * ceiling IS the flat floor (null = "use the floor").
 */
function clientWaitCeilingMs(requestInfo = {}, queueConfig = {}) {
  if (!requestInfo.stream) return null;
  const tolerance = Number.isFinite(requestInfo.clientToleranceMs)
    ? requestInfo.clientToleranceMs
    : Math.max(0, Number(queueConfig?.streamClientToleranceMs ?? DEFAULT_QUEUE.streamClientToleranceMs) || 0);
  return Math.min(tolerance, CLI_STREAM_CEILING_MS);
}

/** D2: first-byte wait for one attempt. Never below `floorMs`; scaled part clamped at `ceilingMs`. */
function scaledTtfbMs(floorMs, msPerByte, bodyBytes, ceilingMs) {
  if (ceilingMs == null) return floorMs;   // 0 ms/byte needs no branch: max(floor, 0) = floor
  const scaled = Math.ceil((Number(bodyBytes) || 0) * msPerByte);
  return Math.max(floorMs, Math.min(scaled, ceilingMs));
}

/** Log the chosen first-byte wait once per request, only when it exceeds the floor. */
function noteScaledTtfb(requestInfo, accountName, path, waitMs, floorMs, ceilingMs) {
  if (waitMs <= floorMs || requestInfo._ttfbWaitLogged) return;
  requestInfo._ttfbWaitLogged = true;
  console.log(`[Maxpool] first-byte wait ${Math.round(waitMs / 1000)}s for ${Math.round((requestInfo.bodyBytes || 0) / 1000)}KB prompt on "${accountName}" (${path}; floor ${Math.round(floorMs / 1000)}s${waitMs >= ceilingMs ? ', clamped at client patience' : ''})`);
}

/**
 * D3: may this first-byte timeout retry the SAME account instead of moving?
 * Only for a big prompt, once per request, on an account that is not throttled /
 * auth-dead / cooling, while nothing real has reached the client, and only when the
 * second wait can still end inside the client's patience. Direct path only.
 */
function retrySameEligible(account, requestInfo, res, queueConfig = {}) {
  // B5: a non-streaming request is never retried on the same account — the second wait is a second
  // full hop of silence behind a client that cannot be told we are still working.
  if (!requestInfo.stream) return false;
  if (requestInfo.sameAccountRetried) return false;
  if ((requestInfo.bodyBytes || 0) < BIG_PROMPT_BYTES) return false;
  if (!account || account.status === 'throttled' || account.status === 'error'
    || account.subscriptionGone || account.refreshDead) return false;
  if (account.cooldownUntil && Date.now() < account.cooldownUntil) return false;
  // The second attempt must be able to FINISH inside the client's patience: a bare
  // `claude` (240s ceiling, hard 300s death) whose first wait already ran 240s cannot
  // get a first byte from a 240s retry — that is guaranteed-wasted load; move instead.
  // Non-streaming has no ceiling (null): its wait is the flat floor either way.
  const ceilingMs = clientWaitCeilingMs(requestInfo, queueConfig);
  if (ceilingMs != null) {
    const nextWaitMs = scaledTtfbMs(UPSTREAM_TTFB_MS, TTFB_MS_PER_BYTE, requestInfo.bodyBytes, ceilingMs);
    const elapsedMs = Date.now() - (requestInfo.startedAt || Date.now());
    if (elapsedMs + nextWaitMs > ceilingMs) return false;
  }
  return !clientHasRealBytes(res, requestInfo);
}

/** The next sticky wait (ms) for 0-based attempt `attempt`, or 0 = stop waiting and move.
 *  The 6-attempt cap bounds body re-uploads, so the waits GROW to still cover the budget:
 *  min(15 s, retry-after × 2^attempt) × full jitter (0.5-1.5), and the LAST attempt waits
 *  whatever is left. Every wait is clipped to the budget left, so the total equals the
 *  setting and never exceeds it. At retry-after 2 s, jitter midpoint:
 *    15 s → 2+4+8+1   30 s → 2+4+8+15+1   60 s → 2+4+8+15+15+16   120 s → 2+4+8+15+15+76
 *  Budget 0 ('off') → never waits (moves at once, as before). */
function nextStickyBusyWaitMs(attempt, retryAfterMs, spentMs, budgetMs, rand = Math.random) {
  const remaining = budgetMs - spentMs;
  if (attempt >= STICKY_BUSY_MAX_ATTEMPTS || remaining <= 0) return 0;
  if (attempt === STICKY_BUSY_MAX_ATTEMPTS - 1) return remaining;
  return Math.min(remaining, Math.min(STICKY_BUSY_WAIT_CAP_MS, retryAfterMs * 2 ** attempt) * (0.5 + rand()));
}

/** R3: may a busy refusal on this cloud row WAIT and retry the same row? Only a warm
 *  Claude conversation (its cache is on this row), a big prompt, nothing sent yet, and
 *  inside the client's patience (the attempt cap and the live budget: nextStickyBusyWaitMs). */
function stickyBusyWaitEligible(account, requestInfo, res, queueConfig, accountManager, waitMs) {
  if (requestInfo.codexReplayUsed || requestInfo.isCountTokens || clientHasRealBytes(res, requestInfo)) return false;
  // The wider wait (design 5.1, scheduler.wideBusyWait — off by default): any chat that is
  // already on the account, of any type, local or cloud, with the one budget. Off, today's
  // rule stands: a warm Claude chat on a cloud account with a request of 250 KB or more.
  const wide = accountManager.scheduler?.wideBusyWait === true;
  if (!wide && (requestInfo.bodyBytes || 0) < STICKY_BUSY_MIN_BYTES) return false;
  // Non-streaming waits only with a real deadline that still leaves time to move after.
  if (!requestInfo.stream && (requestInfo.deadlineAt == null
    || nonStreamRemainingMs(requestInfo) - waitMs < deadlineKnobs().NONSTREAM_MIN_MOVE_MS)) return false;
  if (!wide && !accountManager.holdsWarmConversation?.(account, requestInfo)) return false;
  if (wide && !accountManager.holdsWarmConversation?.(account, requestInfo)) {
    // Only a chat already ON this account waits for it; a new chat moves at once.
    const key = accountManager._affinityKey?.(requestInfo);
    if (!key || accountManager.conversationLastAccount?.get(key) !== account.name) return false;
  }
  // Adaptive limits: wait only when a slot is expected sooner than a move would cost.
  if (accountManager.waitBeatsMove && !accountManager.waitBeatsMove(account, requestInfo)) return false;
  const ceilingMs = clientWaitCeilingMs(requestInfo, queueConfig);
  if (ceilingMs != null && Date.now() - (requestInfo.startedAt || Date.now()) + waitMs > ceilingMs) return false;
  return true;
}

/** R1: classify a linked pool's 429/503 before any byte. Header cause first, then the
 *  503 body type (sent by every version), then a short retry-after = busy-class;
 *  anything else is "unavailable" (never guessed busy). Reads ≤ 4 KB of the body. */
async function readPinRefusal(upRes) {
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const ra = num(upRes.headers.get('retry-after'));
  const retryAfterS = ra != null && ra > 0 ? ra : null;
  let bodyType = null;
  let bodyText = '';
  if (upRes.body) {
    try {
      const reader = upRes.body.getReader();
      const chunks = [];
      let timer;
      const limit = new Promise(resolve => { timer = setTimeout(resolve, 2000); });
      try {
        let size = 0;
        while (size < 4096) {
          const part = await Promise.race([reader.read(), limit]);
          if (!part || part.done) break;
          const bytes = part.value.subarray(0, 4096 - size);
          chunks.push(bytes);
          size += bytes.length;
          bodyText = Buffer.concat(chunks).toString();
          try { bodyType = JSON.parse(bodyText)?.error?.type ?? null; break; } catch { /* split frame */ }
        }
      } finally {
        clearTimeout(timer);
        reader.cancel().catch(() => {});
      }
    } catch { /* drained */ }
  }
  const header = String(upRes.headers.get('x-maxpool-pin-refusal') || '').toLowerCase();
  const cause = ['busy', 'unavailable', 'throttled', 'ineligible', 'table', 'overlap'].includes(header) ? header
    : bodyType === 'pinned_account_busy' ? 'busy'
      : bodyType === 'pinned_account_unavailable' ? 'unavailable'
        : retryAfterS != null && retryAfterS <= PIN_BUSY_MAX_RETRY_AFTER_S ? 'busy'
          : 'unavailable';
  return { cause, retryAfterS, bodyType, bodyText,
    inflight: num(upRes.headers.get('x-maxpool-pin-inflight')), limit: num(upRes.headers.get('x-maxpool-pin-limit')) };
}

/** What the refused negotiation looked like, for the "moved" log line: how many rows were
 *  offered, whether the pick was the warm holder, and the depth the cloud reported. No
 *  names. Empty for a bare pin with no depth headers. */
function refusalShape(refusal, linkHeaders = {}) {
  const parts = [];
  const offered = linkHeaders[PIN_ELIGIBLE_HEADER] ? parseEligibleNames(linkHeaders[PIN_ELIGIBLE_HEADER])?.size : null;
  if (offered != null) parts.push(`offered=${offered}`, `warm=${linkHeaders[PIN_WARM_HEADER] === '1' ? 1 : 0}`);
  if (refusal?.inflight != null || refusal?.limit != null) parts.push(`depth=${refusal.inflight ?? '?'}/${refusal.limit ?? '?'}`);
  return parts.length ? ` [${parts.join(' ')}]` : '';
}

/** Sleep `ms` unless the client leaves first. true = slept the whole time. */
function sleepUnlessClientGone(ms, req, res) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer = null;
    const done = (stayed) => { clearTimeout(timer); req.off('aborted', gone); res.off('close', gone); resolve(stayed); };
    const gone = () => done(false);
    req.once('aborted', gone);
    res.once('close', gone);
    timer = setTimeout(() => done(!res.destroyed), ms);
  });
}

/**
 * D5: one line per FAILED attempt, naming the account, the error class and what the
 * pool did next — so "why did this move" is answerable from the log without a forensic
 * dig (the Mac pool logged failed attempts not at all before this). nextAction tokens:
 * released-cancel | retry-same | moved | queued | surfaced.
 */
function logFailedAttempt(account, kind, detail, nextAction) {
  console.log(`[Maxpool] attempt failed (${kind}) on "${account}" — ${detail} → ${nextAction}`);
}

/** A first-byte, mid-stream idle or stalled non-streaming body timeout concerns ONE
 *  request, not the account (review r2 A / r3 R3-1). Resets, DNS, fetch failures do not. */
function isRequestScopedTimeout(err) {
  return err?.code === 'UPSTREAM_TTFB' || err?.code === 'UPSTREAM_IDLE' || err?.code === 'UPSTREAM_BODY';
}

/** Seconds this lease has been held on its account, one decimal ("12.3"). */
function heldSeconds(lease) {
  return ((Date.now() - (lease.startedAt || Date.now())) / 1000).toFixed(1);
}

function parseRetryAfter(value) {
  if (value == null) return null;
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return null;
  return Math.min(Math.max(n, 1), 24 * 60 * 60);
}

function isProviderAuthStatus(status) {
  return status === 401 || status === 403;
}

/** F5: the re-send guard shared by EVERY site that sends a request upstream a second time (account moves
 *  AND body-repair / pin re-sends, which need no route check because they are not a fresh placement):
 *  B10 — never re-send for a client that left; B6 — a non-streaming request with under the minimum
 *  time left is not re-sent (a fresh hop cannot finish). */
function resendAllowed(requestInfo = {}) {
  if (requestInfo.codexReplayUsed) return false;
  if (clientAlreadyGone(requestInfo)) {
    if (!requestInfo._clientGoneLogged) {
      requestInfo._clientGoneLogged = true;
      console.log('[Maxpool] Client already left — not re-sending to another account');
      logFailedAttempt('-', 'client_cancelled', 'client left before a re-send', 'released-cancel');
    }
    return false;
  }
  return nonStreamRemainingMs(requestInfo) >= deadlineKnobs().NONSTREAM_MIN_MOVE_MS;
}

function hasEligibleRoute(accountManager, requestInfo = {}, excludedIndexes = new Set()) {
  if (!resendAllowed(requestInfo)) return false;
  return accountManager.hasAvailableRoute?.(requestInfo, excludedIndexes) || false;
}

/** B10: has the client socket of this request closed? (requestInfo carries its res; set at forwardRequest entry.) */
function clientAlreadyGone(requestInfo = {}) {
  const r = requestInfo._clientRes;
  return Boolean(r && (r.destroyed || r.closed));
}

function formatRetryDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s >= 86400) return `${Math.round(s / 86400)}d`;
  if (s >= 3600) return `${Math.round(s / 3600)}h`;
  if (s >= 60) return `${Math.round(s / 60)}m`;
  return `${s}s`;
}

/**
 * Hold-window ceiling for a queued request. The soonest-recovery oracle
 * (nextRetryForRequest) is the real governor — this is the backstop ceiling that
 * bounds how long a request may WAIT for that recovery.
 *
 *   non-streaming (no heartbeat)  → short cap (would die on the client's own timeout)
 *   streaming + capacity/429/throttle → maxWaitMs (24h): HELD on the SSE heartbeat
 *       until an account frees. This is the "hold, don't fail" fix — a throttle clears
 *       in seconds and a 5h session-cap in hours, both far under 24h; only a multi-day
 *       weekly reset exceeds it and error-fasts with the honest "add an account"
 *       message. Previously capped at the short capacityMaxWaitMs (15m), which failed
 *       the MOST-clearly-temporary throttle sooner than an ordinary per-account 429.
 *   streaming + other (quota)     → streamHoldMaxMs (7d)
 *   retryPlanCause==='concurrency_cap' → clamped to the short capacity window (a LOCAL
 *       transient: a slot frees in seconds; never spin a multi-day hold on it).
 */
function computeQueueWindowMs({
  cause, stream, retryPlanCause,
  maxWaitMs, capacityMaxWaitMs, nonStreamMaxWaitMs, streamHoldMaxMs, streamClientToleranceMs,
  isCountTokens, countTokensMaxWaitMs,
}) {
  let windowMs;
  if (!stream) {
    windowMs = cause === 'capacity' ? Math.min(nonStreamMaxWaitMs, capacityMaxWaitMs) : nonStreamMaxWaitMs;
  } else if (cause === 'capacity') {
    windowMs = maxWaitMs;
  } else {
    windowMs = streamHoldMaxMs;
  }
  if (retryPlanCause === 'concurrency_cap') windowMs = Math.min(windowMs, capacityMaxWaitMs);
  // Bound EVERY streaming cause to the client-tolerance ceiling — the client's own
  // watchdog kills the stream well before a 24h/7d server hold, so anything past this
  // just parks an abandoned request. A finite reset WITHIN the ceiling still holds +
  // resumes (via the nextRetryForRequest oracle); a reset beyond it error-fasts (a real
  // retryable 429 at the pre-heartbeat gate) instead of hanging.
  if (stream && streamClientToleranceMs != null) windowMs = Math.min(windowMs, streamClientToleranceMs);
  // count_tokens: cap the QUEUE wait low (bounds only the wait-for-an-account, never
  // the upstream processing once acquired) so a non-heartbeated metadata call fast-
  // fails with a retryable 429 instead of hanging past the client's idle window.
  if (isCountTokens && countTokensMaxWaitMs != null) windowMs = Math.min(windowMs, countTokensMaxWaitMs);
  // The cumulative network-only allowance is applied separately in queueAndRetryInner.
  // EVERY streaming hold is bounded by the CLI's absolute 30-min stream ceiling —
  // measured again 2026-10-09: five CAPACITY-cause holds (network-storm cooldowns)
  // from the 05:30 network switch died client-side at 1820-1848s with only pings
  // sent; the network-cause cap alone (2026-10-07) left this class behind. No
  // client survives past the ceiling, so a longer hold is always an orphan.
  windowMs = Math.min(windowMs, CLI_STREAM_CEILING_MS);
  return windowMs;
}

function isCodexOnlyRequest(accountManager, requestInfo) {
  return requestInfo.onlyProvider === 'codex' || accountManager.pinnedSessionProvider?.(requestInfo) === 'codex';
}

function unavailableMessage(accountManager, requestInfo = {}, retryAfter, willRecoverSoon = true) {
  if (isCodexOnlyRequest(accountManager, requestInfo)) {
    const wait = willRecoverSoon && retryAfter > 0 ? ` Try again in about ${formatRetryDuration(retryAfter)}.` : '';
    return `No Codex account can serve this request right now.${wait}`;
  }

  if (requestInfo.client === 'zcode' && isGlmModel(requestInfo.model)) {
    const wait = willRecoverSoon && retryAfter > 0 ? ` Try again in about ${formatRetryDuration(retryAfter)}.` : '';
    return `No GLM, ChatGPT or Kimi account can take this Z Code request right now.${wait}`;
  }

  const incompat = accountManager._effectiveIncompatible?.(requestInfo) || { incompatible: false, homeProvider: null };

  // Claude refused THIS chat's history once, even after repair, so it goes on with a provider.
  // Other chats move between providers freely. "All Claude at limit" would
  // be the wrong story (Claude is irrelevant to it); say what actually blocks it.
  if (incompat.incompatible) {
    const fam = incompat.homeProvider === 'zai' ? 'GLM' : incompat.homeProvider === 'kimi' ? 'Kimi' : 'GLM/Kimi';
    const eta = Number.isFinite(retryAfter) && retryAfter > 0 ? ` Retry in ${retryAfter}s.` : '';
    return `Claude refused this chat's history, so the chat continues on ${fam}. No ${fam} account is available right now.${eta} Check the x-maxpool-zai-token / x-maxpool-kimi-token headers, or resume with 'cc ${incompat.homeProvider === 'kimi' ? 'kimi' : 'glm'}'.`;
  }

  // A large-context session (a provider already 400'd it as too big for its ~256K leg):
  // only a 1M-context Claude can hold it — the providers are structurally BARRED, not
  // merely "at their limit". Say the oversized truth + the two real ways out (wait for a
  // Claude account, or /compact), instead of the misleading "providers at limit" line.
  if (accountManager._isSessionLargeContext?.(requestInfo)) {
    const eta = Number.isFinite(retryAfter) && retryAfter > 0
      ? ` A Claude account should free in ~${formatRetryDuration(retryAfter)}.` : '';
    return `This session is too large for the GLM/Kimi fallbacks (their ~256K limit) — it needs a 1M-context Claude account, and they're all busy right now.${eta} It sends as soon as one frees; /compact shortens the session if you'd rather not wait.`;
  }

  // PEAK (2026-08-18): a provider family hard-barred by peakCap:0 inside its window.
  // Placed AFTER the incompat + large-context branches on purpose — both have strictly
  // better explanations for THEIR requests, and this preempting them told a >256K
  // session to raise peakCap (which cannot help it). ENABLED accounts only, and the ETA
  // comes from the peak window end — never the caller's retryAfter, which may reflect
  // an entirely different blocker (red-team 2026-08-18).
  {
    const peakBarred = [];
    const seenPeakProviders = new Set();
    for (const a of accountManager.accounts || []) {
      if (a.type !== 'provider' || a.enabled === false || seenPeakProviders.has(a.provider)) continue;
      seenPeakProviders.add(a.provider);
      if (accountManager._peakHardBarred?.(a)) peakBarred.push(a);
    }
    if (peakBarred.length) {
      const names = [...new Set(peakBarred.map(a => (a.provider === 'zai' ? 'GLM' : a.provider === 'kimi' ? 'Kimi' : a.provider)))];
      const endsAt = Math.max(...peakBarred.map(a => accountManager._peakStateFor?.(a.provider)?.endsAt || 0));
      const leftMs = endsAt - Date.now();
      const eta = leftMs > 0 ? ` Peak ends in ~${formatRetryDuration(Math.round(leftMs / 1000))}.` : '';
      return `${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} switched off during peak hours (a setting: peakCap 0), and no other account can take this request.${eta} Set scheduler.providers.<provider>.peakCap above 0 to let it cover peak hours.`;
    }
  }


  // ENABLED only — a disabled account is not "at its limit", it is off; counting it
  // made a 1-enabled-account pool report "all 9 accounts at their limit".
  const claudeCount = accountManager.accounts.filter(a => a.type !== 'provider' && a.enabled !== false).length;
  // Only name the providers when this pool HAS them AND they are actually allowed to
  // serve this request. A provider set to Never (Kimi's default) is
  // barred by POLICY, not saturated — saying they are "at their limit" is a lie that
  // hides the real, one-keypress fix. Name the switch instead.
  const providerAccounts = accountManager.accounts.filter(a => a.type === 'provider');
  const usableNames = [['zai', 'GLM'], ['kimi', 'Kimi']].filter(([p]) => providerAccounts.some(a => a.provider === p
    && a.enabled !== false && accountManager._claudeFallbackFor?.(p) !== 'never')).map(([, name]) => name);
  const providersUsable = usableNames.length > 0;
  const providersClause = usableNames.length === 2 ? ' and the GLM/Kimi providers' : providersUsable ? ` and the ${usableNames[0]} accounts` : '';
  const providersBarredHint = providerAccounts.length && !providersUsable
    ? ' GLM and Kimi are switched off for Claude sessions — turn one on with m then g if you want them to cover this.'
    : '';

  // No route is expected to recover within the queue window — i.e. every Claude
  // account is at its own 5h/weekly limit. A short "retry in Ns" would be a lie;
  // tell the user the real fix.
  if (!willRecoverSoon) {
    const eta = Number.isFinite(retryAfter) && retryAfter > 0
      ? ` Soonest reset in ~${formatRetryDuration(retryAfter)}, beyond the hold window.`
      : '';
    return `No account can take this request — all ${claudeCount} Claude accounts${providersClause} are at their limit.${eta} Add another Claude account or wait for a quota reset.${providersBarredHint}`;
  }

  // "momentarily ... Retry in 2282s" was two bugs in one breath: 2282 seconds is 38
  // MINUTES (not momentary), and raw seconds are unreadable. Scale the wording to the
  // actual wait and render it in human units, the way every other branch already does.
  const waitLong = Number.isFinite(retryAfter) && retryAfter >= 120;

  // "at their limit" is a QUOTA claim. When the accounts are actually in short network
  // cooldowns (a connectivity blip drops every in-flight connection and cools each
  // account for ~5s), that claim sends the user to check quota and add accounts while
  // the fleet is healthy and recovers in seconds. Name the real cause.
  const census = accountManager.unavailabilityCensus?.(requestInfo.model);
  if (census && census.dominant === 'transient') {
    const netly = census.network > 0;
    const what = netly
      ? `${census.network} of ${census.total} Claude account${census.total === 1 ? '' : 's'} are in a brief reconnect cooldown`
      : census.total === 1
        ? 'the only enabled Claude account is momentarily busy'
        : `all ${census.total} Claude accounts are momentarily busy`;
    // When most of the pool is DISABLED, "1 account busy" begs the real question —
    // name the disabled share so the fix (re-enable/re-auth) is visible in the message
    // instead of reading like a fleet that mysteriously shrank.
    const offNote = census.disabled > 0
      ? ` (${census.disabled} account${census.disabled === 1 ? '' : 's'} disabled)`
      : '';
    return `No account can take this request right now — ${what}, not out of quota${offNote}. Retry in ~${formatRetryDuration(retryAfter)}; it clears on its own.${providersBarredHint}`;
  }

  // Which side is actually holding the request up? The one-line summary said "all N
  // Claude accounts and the GLM/Kimi providers are … at their limit" whenever ANY route
  // was missing, so a GLM-only slowdown read as a Claude problem and sent the reader to
  // the Claude rows. Classify each enabled row by the retry oracle's cause: when every
  // provider is blocked SHORT (a rate-limit bench or its learned concurrency limit,
  // seconds to minutes) while the Claude rows are blocked LONG (out of quota, or
  // off), the provider accounts are the momentary part and the Claude rows are out of
  // quota — say both, never "momentarily" about the Claude rows.
  {
    const split = providerVersusClaudeBlock(accountManager, requestInfo);
    if (split) {
      const label = providerLabel(split.providers);
      const claudePart = split.claude === 'quota'
        ? `the ${split.claudeCount} Claude account${split.claudeCount === 1 ? ' is' : 's are'} out of quota`
        : 'no Claude account is enabled';
      return `No account can take this request right now — the ${label} account${split.providers.length === 1 ? ' is' : 's are'} ${waitLong ? 'at their limit' : 'momentarily at their limit'}; ${claudePart}. Retry in ~${formatRetryDuration(retryAfter)}.${providersBarredHint}`;
    }
  }
  return `No account can take this request right now — all ${claudeCount} Claude account${claudeCount === 1 ? '' : 's'}${providersClause} are ${waitLong ? 'at their limit' : 'momentarily at their limit'}. Retry in ~${formatRetryDuration(retryAfter)}.${providersBarredHint}`;
}

function enabledProviders(accountManager) {
  return accountManager.accounts.filter(a => a.type === 'provider' && a.enabled !== false);
}

const PROVIDER_SHORT_CAUSES = new Set(['rate_limited', 'concurrency_cap']);
const CLAUDE_LONG_CAUSES = new Set(['weekly_exhausted', 'session_exhausted', 'disabled']);

/** Classify the enabled rows for unavailableMessage. Returns null (caller keeps its
 *  generic sentence) unless the manager exposes the oracle, at least one enabled
 *  provider row is blocked for a SHORT cause, every enabled provider row is blocked
 *  short with a recovery inside SHORT_RECOVERY_MS, and every Claude row is blocked
 *  LONG (out of quota) or none is enabled. */
function providerVersusClaudeBlock(accountManager, requestInfo = {}) {
  const isAvailable = accountManager._isAvailable;
  const retryInfo = accountManager._retryInfo;
  if (typeof isAvailable !== 'function' || typeof retryInfo !== 'function') return null;
  const now = Date.now();
  const SHORT_RECOVERY_MS = 15 * 60 * 1000;
  const providers = enabledProviders(accountManager);
  if (!providers.length) return null;
  // Every provider row: blocked, by a short cause, recovering within the window.
  for (const a of providers) {
    if (isAvailable.call(accountManager, a, { allowWeeklyReserve: true, allowWeeklyCritical: true, now })) return null;
    const { cause, retryAt } = retryInfo.call(accountManager, a, null, now);
    if (!PROVIDER_SHORT_CAUSES.has(cause)) return null;
    if (Number.isFinite(retryAt) && retryAt - now > SHORT_RECOVERY_MS) return null;
  }
  // Every Claude row: disabled, or blocked by a long (quota) cause.
  const claudeRows = accountManager.accounts.filter(a => a.type !== 'provider');
  const claudeEnabled = claudeRows.filter(a => a.enabled !== false);
  if (!claudeRows.every(a => {
    if (a.enabled === false) return true;
    const opts = { allowWeeklyReserve: true, allowWeeklyCritical: true, now };
    const model = accountManager._availabilityModel?.(a, requestInfo);
    if (model) opts.model = model;
    if (isAvailable.call(accountManager, a, opts)) return false;
    return CLAUDE_LONG_CAUSES.has(retryInfo.call(accountManager, a, null, now).cause);
  })) return null;
  return { providers, claude: claudeEnabled.length ? 'quota' : 'none', claudeCount: claudeEnabled.length };
}

function providerLabel(providers) {
  const names = [...new Set(providers.map(a => (a.provider === 'zai' ? 'GLM' : a.provider === 'kimi' ? 'Kimi' : 'GLM/Kimi')))];
  return names.join(' and ') || 'GLM/Kimi';
}

// A provider (GLM/Kimi) rejecting a request whose token count exceeds its context
// window — Kimi's coding leg ("exceeded model token limit: 262144"), GLM's, or an
// OpenAI-style "maximum context length". Kept narrow (specific context-overflow
// phrasings, NOT a bare "token limit" which a rate-limit body also carries) so the
// pin-to-Claude heal only fires on a genuine size overflow, not any 400. Rate-limit
// 429s are intercepted earlier (classifyRateLimit) and never reach this check.
/** A PROVIDER rejecting the request shape with a code and no field name.
 *
 *  z.ai answers `[1210][Invalid API parameter, please check the documentation.]` —
 *  a code family, not one fault: probing it on 2026-09-09 showed `max_tokens` too
 *  large gets its own 1210 text, while other members return only the generic line.
 *  Claude Code does not emit malformed requests, so on a provider this means "this
 *  provider will not take a body Anthropic accepts", which is the same class as
 *  `isContextLengthError` — repairable by moving the request to Claude, not by
 *  surfacing a 400 the user can do nothing with.
 *
 *  Matched by CODE, never by prose: an error whose message names its field (Anthropic's
 *  own 400s do) is a real client fault and keeps its own clear message.
 */
// Opt-in capture of a failing provider request, for the class of rejection that lives in
// message CONTENT and is therefore invisible to the content-free shape line. Writes the
// user's transcript, so it stays OFF unless a human names a directory.
const PROVIDER_4XX_CAPTURE_DIR = process.env.MAXPOOL_CAPTURE_PROVIDER_4XX || '';
const PROVIDER_4XX_CAPTURE_MAX = Number(process.env.MAXPOOL_CAPTURE_PROVIDER_4XX_MAX || 3);
let _provider4xxCaptured = 0;

function isProviderParamRejection(errorBody) {
  if (!errorBody) return false;
  // From 2026-12-04 z.ai sends the same generic message under code 400
  // (`[400][Invalid API parameter, …]`); every GLM rejection logged 2026-12-04..07 used it.
  // A bare 400 is far too common to match, so that variant is matched only with the exact
  // generic wording that follows the code in z.ai's bracketed envelope.
  return /\[1210\]|"code"\s*:\s*"?1210"?|\[400\]\[Invalid API parameter, please check the documentation\.\]/.test(errorBody);
}

function isContextLengthError(errorBody) {
  if (!errorBody) return false;
  return /exceeded model token limit|maximum context length|context length exceeded|context window (?:size )?(?:exceeded|too)|prompt is too long|input is too long|reduce the length of|too many (?:input )?tokens|request too large/i.test(errorBody);
}

export const __serverTest = { refusalShape, replaceUnreadableImages, isUnreadableImageRejection, decodeRequestBody, linkUploadBody, noteLinkGzipCapability, linkGzipCapable, noteLinkPerPersonCapability, linkPerPersonCapable, parseEligibleNames, encodeEligibleNames, linkServedRow, linkMirrorNamed, scanLinkChunk, queueAndRetryInner, nextStickyBusyWaitMs, readPinRefusal, sleepUnlessClientGone, stickyBusyWaitEligible, stickyBusyBudgetMs, usageFromSseData, usageFromBodyTail, tapLinkUsage, parseSSEEvent, extractUsageFromBody, threadOwners: () => threadOwners, stickyKnobs: () => ({ PIN_BUSY_MAX_RETRY_AFTER_S, STICKY_BUSY_MAX_ATTEMPTS, STICKY_BUSY_MIN_BYTES, STICKY_BUSY_WAIT_CAP_MS }), hasEligibleRoute, resendAllowed, directiveOnlySystemMessages, rewriteBodyForAccount, sanitizeBlocksForProvider, reanchorOrphanedSystemMessages, unavailableMessage, computeQueueWindowMs, networkHoldAllowance, networkLifetimeRemainingMs, networkMaxHolds: NETWORK_MAX_HOLDS, waitForAvailableRoute, isRetriableUpstreamStatus, classifyEffortRejection, repairEffort, isCapacitySignalStatus, isStrippableThinkingBlock, stripForeignThinkingBlocks, parseRejectedBlockPath, stripRejectedBlockClass, peekRejectedBlockType, describeRejectedBlock, headerValue, getMaxpoolProfile, ensureQueueHeartbeat, ensureQueueHeartbeatInterval, clearQueueHeartbeat, commitStreamGraceHeartbeat, describeRequest, classifyRateLimit, weeklyRefusalOf, concurrencyRefusal, isRequestShapeRefusal, looksLikeClaudeCode, parseProviderRetryAfter, secondsUntilParsedTime, detectTranscriptOrigin, isAnthropicIncompatBody, isContextLengthError, isProviderParamRejection, describeBodyShape, logFailedAttempt, isRequestScopedTimeout, clientWaitCeilingMs, scaledTtfbMs, retrySameEligible, parsePatience, computeDeadline, computeLinkHop, nonStreamFirstByteWait, nonStreamBodyWait, nonStreamRemainingMs, deadlineKnobs, deadlineErrorPayload, ttfbKnobs: () => ({ UPSTREAM_TTFB_MS, TTFB_MS_PER_BYTE, BIG_PROMPT_BYTES, CLI_STREAM_CEILING_MS }), streamResponse, startIdleRequestReaper, normalizeModelEcho, classifyHeldStreamPrefix };

async function readErrorBody(upstreamRes, limitBytes = 64 * 1024) {
  if (!upstreamRes.body) return '';
  try {
    const reader = upstreamRes.body.getReader();
    const chunks = [];
    let total = 0;
    while (limitBytes == null || total < limitBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const slice = limitBytes != null && value.length > limitBytes - total
        ? value.slice(0, limitBytes - total)
        : value;
      chunks.push(slice);
      total += slice.length;
      if (limitBytes != null && slice.length !== value.length) break;
    }
    reader.cancel().catch(() => {});
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  }
}

function zaiResetStamp(message) {
  const resetMatch = message.match(/reset at\s+`?(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)`?/i)
      || message.match(/next_flush_time[:\s]+`?([^`\]\n]+?)`?(?:\]|$)/i);
  return resetMatch?.[1];
}

function zaiResetAtMs(message) {
  const stamp = typeof message === 'string' && zaiResetStamp(message)?.trim();
  if (!stamp || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(stamp)) return null;
  const zoned = /Z$|[+-]\d{2}:?\d{2}$/i.test(stamp);
  return Date.parse(stamp.replace(' ', 'T') + (zoned ? '' : '+08:00'));
}

/** The provider's numeric error code from a 429 body (JSON `code`, or `error.code`):
 *  digits only, so nothing else from the body can reach a log line. */
function providerErrorCode(body) {
  const parsed = parseJsonError(body);
  const raw = parsed?.code ?? parsed?.error?.code;
  const text = String(raw ?? '');
  return /^\d{1,8}$/.test(text) ? text : null;
}

function fiveHourRefusalAt(account, body) {
  if (account.type !== 'provider' || account.provider !== 'zai') return null;
  const parsed = parseJsonError(body);
  if (String(parsed?.code) !== '1308') return null;
  const at = zaiResetAtMs(parsed.message);
  return at > Date.now() ? at : null;
}

function parseProviderRetryAfter(body, provider) {
  const parsed = parseJsonError(body);
  const code = parsed?.code;
  const message = parsed?.message || '';

  if (provider === 'zai') {
    // z.ai embeds the reset as "...will reset at 2026-11-12 04:28:53][<request-id>]"
    // (measured 2026-11-08, code 1310): the bracketed request id trails the time, so
    // an anchor to end-of-string never matches and the parsed time became garbage.
    // Capture the time inside ITS bracket and hand only that to the time parser.
    const resetSeconds = secondsUntilParsedTime(zaiResetStamp(message), { tzOffsetMs: ZAI_TZ_OFFSET_MS });
    if (resetSeconds) return resetSeconds;

    if (['1302', '1303', '1305'].includes(String(code))) return 60;
    if (['1304', '1308', '1310'].includes(String(code))) return 60 * 60;
  }

  if (provider === 'kimi') {
    const seconds = message.match(/after\s+(\d+)\s+seconds?/i)?.[1];
    if (seconds) return Math.min(Math.max(parseInt(seconds, 10), 1), 24 * 60 * 60);
    if (parsed?.type === 'rate_limit_reached_error' || parsed?.type === 'engine_overloaded_error') return 60;
    if (parsed?.type === 'exceeded_current_quota_error') return 60 * 60;
  }

  return 60;
}

function parseJsonError(body) {
  if (!body) return null;
  try {
    const json = JSON.parse(body);
    const error = json.error || json;
    return {
      type: error.type,
      code: error.code,
      message: error.message || '',
    };
  } catch {
    return { message: body };
  }
}

const REQUEST_SHAPE_REFUSAL_HEADER = 'x-maxpool-request-shape-refused';
const REQUEST_SHAPE_REFUSAL_MESSAGE = 'Anthropic serves this model on subscription accounts only to Claude Code requests. '
  + 'This request does not identify as Claude Code (its system prompt lacks the Claude Code identity line), '
  + 'so every pooled account refuses it the same way. Send it from Claude Code, or use a Haiku model.';
const CLAUDE_CODE_IDENTITY = /^You are (Claude Code, Anthropic's official CLI for Claude|a Claude agent, built on Anthropic's Claude Agent SDK)/;

/** True when the request carries Claude Code's identity line as a leading system
 *  block. Parse failure → true (unknown shape is never treated as a refusal). */
function looksLikeClaudeCode(requestBody) {
  let parsed;
  try { parsed = JSON.parse(Buffer.isBuffer(requestBody) ? requestBody.toString() : String(requestBody)); } catch { return true; }
  const sys = parsed?.system;
  const blocks = typeof sys === 'string' ? [sys] : Array.isArray(sys) ? sys.map(b => b?.text) : [];
  return blocks.slice(0, 3).some(t => typeof t === 'string' && CLAUDE_CODE_IDENTITY.test(t.trimStart()));
}

/** A 429 that refuses the request's SHAPE, not the account's quota: NO unified quota
 *  headers at all, Anthropic's bare `rate_limit_error` "Error" body, and a request
 *  that does not identify as Claude Code. All three must hold — a headerless 429 on a
 *  real Claude Code request keeps the account-wide handling (red-team: a genuine cap
 *  with stripped headers must still bench). */
function isRequestShapeRefusal(headers, errorBody, requestBody) {
  if (Object.keys(headers).some(k => k.toLowerCase().startsWith('anthropic-ratelimit-unified'))) return false;
  const parsed = parseJsonError(errorBody);
  if (String(parsed?.type || '') !== 'rate_limit_error' || String(parsed?.message || '').trim() !== 'Error') return false;
  return !looksLikeClaudeCode(requestBody);
}

// The 429-scope floor: a unified bucket at or above it is the account's own limit, not a
// per-model sub-limit. A hair below the 100% spend point, because a vendor's header can
// round a full window to 0.999. Shared by classifyRateLimit and weeklyRefusalOf.
const RATE_LIMIT_EXHAUSTION_FLOOR = 0.999;

/** Immediate concurrency evidence. Claude quota, overload and ambiguous refusals
 * never qualify; eligible ambiguous 429s take the deferred path instead. */
function concurrencyRefusal(account, headers, errorBody, rateLimit, zaiDeadline) {
  if (account.remote || rateLimit?.modelScope) return false;
  if (account.type === 'provider') {
    if (account.provider === 'zai') return zaiDeadline == null && ZAI_LIMIT_CODES.has(providerErrorCode(errorBody) || '');
    if (account.provider === 'kimi') return KIMI_LIMIT_TYPES.has(String(parseJsonError(errorBody)?.type || ''));
    return false;
  }
  if (account.provider === 'codex') {
    const code = headerValue(headers || {}, 'x-maxpool-openai-error-code') || parseJsonError(errorBody)?.code;
    return codexConcurrencyRefusal(headers, code);
  }
  return false;
}

/** Is this 429 the provider refusing the account for its WEEKLY limit? Returns
 *  `{ window: 'weekly', weeklyUtil }` (the reading the refusal carried, null when none)
 *  or null for any other refusal: a per-model sub-limit, a five-hour limit, a shared
 *  throttle. Claude: an account-wide refusal whose weekly header is at the limit while
 *  the session (5h) header is NOT the spent one — right before a weekly wall the week
 *  reads 0.999 with a FULL session window, and it is the session that refused; that
 *  clears on its own and must never spend a weekly reset. Codex: a refusal whose own
 *  weekly header is spent. GLM: z.ai code 1310 for the WEEK ("Weekly Limit Exhausted");
 *  the same code answers a monthly limit, which a weekly card does not clear, and 1308
 *  is the five-hour limit. */
function weeklyRefusalOf(account, headers, errorBody, rateLimit, nativeLimit) {
  if (account.type === 'provider') {
    if (account.provider !== 'zai') return null;
    const parsed = parseJsonError(errorBody);
    if (String(parsed?.code) !== '1310') return null;
    const weekly = /\bweekly\b/i.test(parsed.message);
    const monthly = /\bmonthly\b/i.test(parsed.message);
    // The combined vendor message is not proof by itself. Match its *uncapped*
    // absolute deadline to a fresh weekly reading before spending on that shape.
    if (!weekly) return null;
    if (monthly) {
      const q = account.quota || {};
      const at = zaiResetAtMs(parsed.message);
      const now = Date.now();
      if (!(at > now && q.providerWk >= RATE_LIMIT_EXHAUSTION_FLOOR && q.providerWkReset > now
        && now - q.lastProbeOkAt <= CLAIM_FRESH_MS && Math.abs(at - q.providerWkReset) <= 1000)) return null;
    }
    return { window: 'weekly', weeklyUtil: null };
  }
  if (account.provider === 'codex') return codexWeeklyRefusal(headers, nativeLimit);
  if (rateLimit?.scope !== 'account' || rateLimit.modelScope) return null;
  const weekly = Number(headers['anthropic-ratelimit-unified-7d-utilization']);
  if (!Number.isFinite(weekly) || weekly < RATE_LIMIT_EXHAUSTION_FLOOR) return null;
  // A session window that is itself at the floor is what refused: a full 5h window
  // refills for free and is never worth a weekly reset (the sweep re-reads the week).
  const fiveHour = Number(headers['anthropic-ratelimit-unified-5h-utilization']);
  if (Number.isFinite(fiveHour) && fiveHour >= RATE_LIMIT_EXHAUSTION_FLOOR
    && !weeklyLimitReached(weekly)) return null;
  // The refusal is the provider's own word that the week is full: read it as 100%.
  return { window: 'weekly', weeklyUtil: weekly };
}

function classifyRateLimit(account, headers, body, opts = {}) {
  if (account.type === 'provider' || account.provider === 'codex') return { scope: 'account', fingerprint: null };

  const parsed = parseJsonError(body);
  const message = String(parsed?.message || '').toLowerCase();
  const type = String(parsed?.type || '').toLowerCase();
  const unifiedStatus = String(headers['anthropic-ratelimit-unified-status'] || '').toLowerCase();
  const fiveHour = Number(headers['anthropic-ratelimit-unified-5h-utilization']);
  const weekly = Number(headers['anthropic-ratelimit-unified-7d-utilization']);
  const tokensRemaining = Number(headers['anthropic-ratelimit-tokens-remaining']);
  const requestsRemaining = Number(headers['anthropic-ratelimit-requests-remaining']);

  // A PER-MODEL weekly sub-limit (e.g. Fable) rejects while the account's UNIFIED
  // quota is healthy. We can't rely on a captured Fable-429 body shape, so detect
  // by the CONTRADICTION: a weekly-class (long) reset AND both unified buckets NOT
  // exhausted AND the request carries a known model family. Tagging modelScope
  // makes the failover bench only (account, model) — not the whole account (which
  // still has headroom for its other models). retryAfter is in SECONDS.
  const fam = modelFamily(opts.model);
  const retryAfter = Number(opts.retryAfter);
  // Model-scope requires POSITIVE evidence the unified quota has headroom: at least
  // one unified utilization header present AND both present ones below the floor. A
  // rejection with NO utilization headers is treated as account-wide (safer — a
  // genuine account cap with stripped headers must bench the whole account, not one
  // model). Neither bucket may be at/above the exhaustion floor.
  const haveUnifiedEvidence = Number.isFinite(weekly) || Number.isFinite(fiveHour);
  // Exhaustion floor for 429-SCOPE classification (RATE_LIMIT_EXHAUSTION_FLOOR). A 429
  // whose unified buckets are still below the floor isn't weekly-exhaustion, so a
  // model-family + long-retry-after 429 benches only that model, not the whole
  // (still-usable) account. Routing benches at 100% (weeklyExhaustedThreshold), so an
  // account below it keeps serving until the provider itself refuses.
  const EXHAUSTION_FLOOR = RATE_LIMIT_EXHAUSTION_FLOOR;
  const unifiedNotExhausted =
    (!Number.isFinite(weekly) || weekly < EXHAUSTION_FLOOR) && (!Number.isFinite(fiveHour) || fiveHour < EXHAUSTION_FLOOR);
  const modelScope =
    (fam && haveUnifiedEvidence && unifiedNotExhausted && Number.isFinite(retryAfter) && retryAfter >= 30 * 60)
      ? fam : null;

  const explicitSharedThrottle =
    message.includes('not your usage limit')
    || message.includes('temporarily limiting requests')
    || message.includes('server is temporarily limiting')
    || type === 'overloaded_error';

  const quotaHeaderExhaustion =
    unifiedStatus === 'rejected'
    || (Number.isFinite(fiveHour) && fiveHour >= EXHAUSTION_FLOOR)
    || (Number.isFinite(weekly) && weekly >= EXHAUSTION_FLOOR)
    || (headers['anthropic-ratelimit-tokens-remaining'] != null && tokensRemaining <= 0)
    || (headers['anthropic-ratelimit-requests-remaining'] != null && requestsRemaining <= 0);
  if (quotaHeaderExhaustion) return { scope: 'account', quota: true, fingerprint: null, modelScope: explicitSharedThrottle ? null : modelScope };

  const quotaBodyExhaustion =
    /\b(account|plan|session|weekly|quota)\b.{0,40}\b(exhausted|limit|exceeded|reached)\b/i.test(message)
    || /\busage\b.{0,40}\b(exhausted|exceeded|reached)\b/i.test(message);
  if (quotaBodyExhaustion) return { scope: 'account', quota: true, fingerprint: null, modelScope: explicitSharedThrottle ? null : modelScope };

  const normalized = `${type}:${message}`
    .replace(/\b[0-9a-f]{8,}\b/gi, '#')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  if (explicitSharedThrottle) return { scope: 'upstream', fingerprint: normalized || 'explicit_429' };
  if (modelScope) return { scope: 'account', fingerprint: null, modelScope };
  const healthyWindow = (key, utilization) => Boolean(String(headers[key] ?? '').trim())
    && utilization >= 0 && utilization < EXHAUSTION_FLOOR;
  const deferLearning = unifiedStatus === 'allowed' && type === 'rate_limit_error'
    && !message.includes('usage limit')
    && healthyWindow('anthropic-ratelimit-unified-5h-utilization', fiveHour)
    && healthyWindow('anthropic-ratelimit-unified-7d-utilization', weekly);
  return { scope: 'unknown', fingerprint: normalized || 'unknown_429', deferLearning };
}

function overloadFingerprint(errorBody, requestBody) {
  const parsed = parseJsonError(errorBody);
  let model = '';
  try {
    model = JSON.parse(requestBody.toString())?.model || '';
  } catch {
    // The response fingerprint still works when the request is not JSON.
  }
  return `529:${model}:${parsed?.type || ''}:${parsed?.message || ''}`
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/gi, '#')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function recordRequestIncident(requestInfo, fingerprint, accountIndex, retryAfter) {
  requestInfo.upstreamIncidents ||= new Map();
  const incident = requestInfo.upstreamIncidents.get(fingerprint) || {
    accounts: new Set(),
    firstAt: Date.now(),
    retryAfter: 0,
  };
  incident.accounts.add(accountIndex);
  incident.retryAfter = Math.max(incident.retryAfter, retryAfter);
  requestInfo.upstreamIncidents.set(fingerprint, incident);
  return incident;
}

// z.ai prints its reset timestamps in China time (UTC+8) with no zone marker —
// measured 2026-11-08: the 1310 message said 04:28:53 while the account's own
// quota API reported the same window as 20:28:53Z. Parsing it as UTC made every
// reset 8h too late and once even landed in the past. Anthropic's own header
// times are ISO-with-zone and never carry a raw offset.
const ZAI_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

function secondsUntilParsedTime(value, { tzOffsetMs = 0 } = {}) {
  if (!value) return null;
  const trimmed = String(value).trim();
  const naive = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/);
  const asUtcMs = naive
    ? Date.parse(`${naive[1]}T${naive[2]}Z`)
    : Date.parse(trimmed);
  if (!Number.isNaN(asUtcMs)) {
    // The offset applies ONLY to a zone-less "YYYY-MM-DD HH:MM:SS"; a time that
    // names its zone is already absolute.
    const dateMs = naive ? asUtcMs - tzOffsetMs : asUtcMs;
    return Math.min(Math.max(Math.ceil((dateMs - Date.now()) / 1000), 1), 24 * 60 * 60);
  }
  const n = Number(trimmed);
  if (Number.isFinite(n)) {
    const ms = n > 10_000_000_000 ? n : n > 1_000_000_000 ? n * 1000 : Date.now() + n * 1000;
    return Math.min(Math.max(Math.ceil((ms - Date.now()) / 1000), 1), 24 * 60 * 60);
  }
  return null;
}

// Provider thinking signatures CANNOT be told apart from Anthropic's by shape — measured
// against the live APIs 2026-07-25: Anthropic ~200-400 char base64, GLM a 24-char hex
// digest, Kimi(K3) a 12,946-char base64 blob. A shape heuristic tuned to GLM silently
// missed Kimi entirely. So the repair below does NOT guess: it strips EVERY `thinking`
// block. That is safe precisely because it only ever runs in response to Anthropic's own
// signature-rejection 400 — a healthy Claude-only session never reaches it — and a history
// with thinking removed is accepted (200 OK, verified, incl. tool_use → tool_result).
// `redacted_thinking` is never touched: it legitimately carries `data` and no signature.
function isStrippableThinkingBlock(block) {
  return block?.type === 'thinking';
}

/**
 * Anthropic's signature 400 names the EXACT block it rejected:
 *   "messages.29.content.58: Invalid `signature` in `thinking` block"
 * That coordinate is GROUND TRUTH. Every other repair here depends on maxpool's own
 * model of what a provider-authored block looks like, and that model is what silently
 * failed — the role gate above meant `stripForeignThinkingBlocks` returned "nothing to
 * remove" for a block Anthropic had just pointed at by index.
 *
 * Returns { mi, ci } or null.
 */
function parseRejectedBlockPath(errorBody) {
  const s = String(errorBody || '');
  const m = /messages\.(\d+)\.content\.(\d+)/.exec(s);
  if (!m) return null;
  // A NESTED path — `messages.29.content.58.content.3` — points INSIDE the block at
  // [58], not at it. Taking the outer coordinate would name the wrong block: the user
  // would be told a "tool_result" was rejected when a thinking block nested in it is
  // the real culprit, and a class-strip keyed on that type would be wrong too.
  if (/^\.content\./.test(s.slice(m.index + m[0].length))) return null;
  return { mi: Number(m[1]), ci: Number(m[2]) };
}

/**
 * The rejected block's TYPE only — no parse-and-rebuild. Used on the give-up path,
 * where the body may be the very one we just declared too large to rewrite (measured:
 * a full stripRejectedBlockClass on a 9.6MB body costs 15ms and allocates a 4.8MB
 * Buffer that is discarded, because only `.type` is ever read).
 */
function peekRejectedBlockType(body, errorBody) {
  const path = parseRejectedBlockPath(errorBody);
  if (!path) return null;
  try {
    const json = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    return json?.messages?.[path.mi]?.content?.[path.ci]?.type || null;
  } catch {
    return null;
  }
}

/**
 * One line naming exactly what Anthropic rejected: coordinate, role, block type, and
 * whether the body was even parseable. Without it, the two remaining explanations for a
 * silent give-up (a block shape the strip cannot see vs. a body over the retry buffer)
 * are indistinguishable in the log — and once the repair starts working, the successful
 * path logs the same line as the already-working one, so the question becomes
 * unanswerable. Types and roles only; no transcript content.
 */
function describeRejectedBlock(body, errorBody) {
  const path = parseRejectedBlockPath(errorBody);
  if (!path) return 'coordinate=unparsed';
  try {
    const json = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    const msg = json?.messages?.[path.mi];
    const block = msg?.content?.[path.ci];
    return `coordinate=messages.${path.mi}.content.${path.ci} role=${msg?.role ?? 'MISSING'} type=${block?.type ?? 'MISSING'} blocks=${Array.isArray(msg?.content) ? msg.content.length : 'n/a'}`;
  } catch {
    return `coordinate=messages.${path.mi}.content.${path.ci} body=UNPARSEABLE`;
  }
}

/** Anthropic (2026-08) accepts a mid-array `system` message under one positional rule,
 *  stated verbatim in its own 400:
 *    "role 'system' must precede an 'assistant' message or end the array; the
 *     directive-only form (content: [] with output_config) is accepted at any position"
 *
 *  Both transcript repairs DROP a turn whose content strips empty. When that turn is the
 *  assistant anchoring a preceding system, the system is orphaned and the NEXT request
 *  400s — and because the repair LATCHES the session (markSessionThinkingContaminated →
 *  the pre-strip at retryCount===0), the orphaning recurs on every later turn. The
 *  ordering 400 is not an isSignatureRejection, so it never reaches the recovery branches
 *  or the friendly give-up message: it surfaces raw and the session is bricked. Measured
 *  2026-08-24: "stripped 21 provider thinking block(s)" at 06:12:13.278Z → that exact 400
 *  at 06:12:13.835Z, 4 occurrences in one day.
 *
 *  RE-ANCHOR, never drop the system. A system message carries load-bearing directives;
 *  deleting one silently changes the user's session with no signal — a worse defect than
 *  the loud 400. The placeholder reuses the `(content removed)` string this file already
 *  emits for the messages[0] guard, so it is an established shape here, not a new one.
 *
 *  Runs as a POST-PASS over the rebuilt array so it fires only on real violations:
 *   - a system that ENDS the array is legal ("or end the array") — untouched
 *   - a system already followed by an assistant is legal — untouched
 *   - the directive-only form (content: [] + output_config) is legal ANYWHERE — untouched
 *  Idempotent: a second run finds no violation, so the latched re-strip cannot grow the
 *  transcript turn after turn.
 */
/** ORDERING REPAIR (2026-09-23): convert an illegally-positioned mid-conversation
 *  system message into the directive-only form the API accepts ANYWHERE — content: []
 *  with the original text preserved in output_config. Shape-preserving (nothing dropped,
 *  nothing orphaned), idempotent (a directive-only system is already legal), and driven
 *  by the upstream's own coordinate when it names one, else all violating systems.
 *  Returns { messages, converted }.
 */
function directiveOnlySystemMessages(messages, coordIndex = -1) {
  let converted = 0;
  // Under the Sep rule, a system is legal when preceded by nothing (start), by a user
  // message, or by an assistant ENDING IN a server tool result; and always when it is
  // already directive-only. Everything else is a violation.
  const violates = (i) => {
    const m = messages[i];
    if (m?.role !== 'system') return false;
    if (Array.isArray(m.content) && m.content.length === 0) return false; // directive-only
    if (i === 0) return false; // start-of-array — governed by first-message rules, not this
    const prev = messages[i - 1];
    if (prev?.role === 'user') return false;
    if (prev?.role === 'assistant' && Array.isArray(prev.content) && prev.content.length
      && prev.content[prev.content.length - 1]?.type === 'server_tool_result') return false;
    return true;
  };
  const out = messages.map((m, i) => {
    if (coordIndex >= 0 ? i !== coordIndex : !violates(i)) return m;
    // Content arrives BOTH ways: array-of-blocks (compaction boundaries) and a plain
    // STRING (injected reminders — the common CLI shape). Reading only the array form
    // silently DISCARDED every string system message's text: the directive went out
    // empty AND some accounts 400 the emptied shape (measured 2026-09-25: directives ""
    // -> "messages.6.output_config: Extra inputs are not permitted").
    const text = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? m.content : [])
          .map(b => (typeof b?.text === 'string' ? b.text : ''))
          .filter(Boolean).join('\n');
    converted++;
    // output_config shape per the API's own 400 text: directive-only system.
    return { role: 'system', content: [], output_config: { directives: text } };
  });
  return { messages: out, converted };
}

function reanchorOrphanedSystemMessages(messages) {
  let inserted = 0;
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    out.push(msg);
    if (msg?.role !== 'system') continue;
    const next = messages[i + 1];
    if (next === undefined) continue;                       // ends the array — legal
    if (next?.role === 'assistant') continue;               // already anchored — legal
    // The directive-only form is accepted at any position; re-anchoring it would mutate
    // a transcript the API already accepts.
    if (Array.isArray(msg.content) && msg.content.length === 0) continue;
    out.push({ role: 'assistant', content: [{ type: 'text', text: '(content removed)' }] });
    inserted++;
  }
  return { messages: out, inserted };
}



// UNREADABLE IMAGE REPAIR (2026-12-18). A transcript scrubber rewrote part of the BASE64
// of screenshots stored in tool results (a credential pattern matched inside image data),
// so the stored image is no longer valid base64. The client resends that history every
// turn and every upstream refuses it: Anthropic names it ("…image.source.base64: invalid
// base64 data"), z.ai answers "[1214][messages[0].content[0].file must contain at least
// one of file_id, file_url, or file_data]". Measured on the owner's session: the same
// body without the damaged images returned 200 from z.ai. The image cannot be recovered,
// so it is replaced by a text note; every other block and the tool pairing stay.
const UNREADABLE_IMAGE_NOTE = '[image removed: its stored data was damaged and could not be read; if it matters, ask the user to share it again]';
const damagedImageSessions = new Set();
const DAMAGED_IMAGE_SESSIONS_MAX = 2000;

function isUnreadableImageRejection(errorBody) {
  const s = String(errorBody || '');
  return /\[1214\]\[messages\[\d+\]\.content\[\d+\]\.file must contain at least one of file_id, file_url, or file_data\]/.test(s)
    || /image\.source\.base64: invalid base64 data/i.test(s);
}

function isReadableBase64(data) {
  if (typeof data !== 'string') return false;
  const compact = data.replace(/\s+/g, '');
  return compact.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(compact);
}

function isUnreadableImage(block) {
  return block?.type === 'image' && block.source?.type === 'base64' && !isReadableBase64(block.source.data);
}

function replaceUnreadableImages(body) {
  // Cheap guard: a body with no image block is never parsed (a latched session pays this
  // on every turn, and most turns carry no image at all).
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  if (!raw.includes('"image"')) return { body: null, replaced: 0 };
  try {
    const json = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    if (!Array.isArray(json?.messages)) return { body: null, replaced: 0 };
    let replaced = 0;
    const fix = (blocks) => blocks.map(block => {
      if (isUnreadableImage(block)) { replaced++; return { type: 'text', text: UNREADABLE_IMAGE_NOTE }; }
      if (block?.type === 'tool_result' && Array.isArray(block.content)) {
        const inner = fix(block.content);
        return inner.some((b, i) => b !== block.content[i]) ? { ...block, content: inner } : block;
      }
      return block;
    });
    json.messages = json.messages.map(m => (Array.isArray(m?.content) ? { ...m, content: fix(m.content) } : m));
    if (!replaced) return { body: null, replaced: 0 };
    return { body: Buffer.from(JSON.stringify(json)), replaced };
  } catch {
    return { body: null, replaced: 0 };
  }
}

// The latch key: the client's session header, else the conversation's affinity hash
// (a bare `claude` sends no session header). In memory only: after a restart the first
// turn pays one rejected send and latches again.
function damagedImageKey(requestInfo) {
  return requestInfo?.sessionKey || requestInfo?.affinityKey || null;
}

function markDamagedImageSession(key) {
  if (!key) return;
  damagedImageSessions.delete(key);   // refresh: least recently repaired leaves first
  if (damagedImageSessions.size >= DAMAGED_IMAGE_SESSIONS_MAX) damagedImageSessions.delete(damagedImageSessions.values().next().value);
  damagedImageSessions.add(key);
}

/**
 * Last-resort repair driven by the upstream's own coordinate, for a rejected block no
 * shape heuristic here recognised. Removes every block sharing the rejected block's
 * TYPE, on any role — fixing the whole class in ONE round-trip rather than replaying
 * once per bad block (a 47-block transcript would otherwise cost 47 rejected requests).
 *
 * Restricted to the thinking family on purpose: `text` / `tool_use` / `tool_result`
 * carry conversation content and tool pairing, so removing them would corrupt the
 * transcript rather than repair it. A rejected block outside that family returns null
 * and the 400 surfaces with its real cause intact.
 *
 * Returns { body, removed, type } — `body` is null when nothing was safe to remove.
 */
function stripRejectedBlockClass(body, errorBody) {
  const path = parseRejectedBlockPath(errorBody);
  if (!path) return { body: null, removed: 0, type: null };
  try {
    const json = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    if (!Array.isArray(json?.messages)) return { body: null, removed: 0, type: null };
    const target = json.messages[path.mi]?.content?.[path.ci];
    const type = target?.type;
    // Only the thinking family is safe to drop wholesale (verified 2026-07-25: a
    // history with thinking blocks removed replays 200 OK, text + tool_use preserved).
    if (type !== 'thinking' && type !== 'redacted_thinking') {
      return { body: null, removed: 0, type: type || null };
    }
    let removed = 0;
    const messages = [];
    for (const msg of json.messages) {
      if (!Array.isArray(msg?.content)) { messages.push(msg); continue; }
      const kept = msg.content.filter(b => {
        if (b?.type !== type) return true;
        removed++;
        return false;
      });
      if (kept.length === msg.content.length) { messages.push(msg); continue; }
      // A turn stripping empties is DROPPED — an empty content array is itself invalid,
      // and keeping the original would resend the exact body that just 400'd. Except
      // messages[0], which must survive as a `user` turn (see the same guard above).
      if (kept.length === 0) {
        // messages[0] must survive AS A USER TURN — Anthropic requires the first message
        // to be `user`, and preserving the original role (what this did until
        // 2026-08-24) left a system-first transcript system-first: the guard silently
        // not doing the one thing it exists for.
        if (messages.length === 0) {
          messages.push({ role: 'user', content: [{ type: 'text', text: '(content removed)' }] });
          continue;
        }
        // A SYSTEM turn is never dropped. Every other role can go — the turn carried
        // nothing but a poisoned block, and a gap is harmless. A system is an
        // INSTRUCTION channel: deleting it changes how the session behaves with no
        // signal to anyone, which is worse than the loud 400 the repair is fixing.
        // Keep the turn as a placeholder so its position and presence survive.
        if (msg?.role === 'system') {
          messages.push({ ...msg, content: [{ type: 'text', text: '(content removed)' }] });
          continue;
        }
        continue;
      }
      messages.push({ ...msg, content: kept });
    }
    if (!removed) return { body: null, removed: 0, type };
    json.messages = reanchorOrphanedSystemMessages(messages).messages;
    return { body: Buffer.from(JSON.stringify(json)), removed, type };
  } catch {
    return { body: null, removed: 0, type: null };
  }
}

/**
 * Recovery for a provider-contaminated transcript: drop the assistant `thinking` /
 * `redacted_thinking` blocks whose signature Anthropic can't validate, so the session
 * can CONTINUE ON CLAUDE instead of being pinned to a provider forever.
 *
 * Empirically verified 2026-07-25 against the real API: replaying a GLM-authored
 * thinking block to Anthropic returns 400; the SAME history with those blocks removed
 * returns 200 — including an assistant turn carrying `tool_use` followed by a
 * `tool_result` (thinking blocks are not required on replay for a new turn). Text and
 * tool_use blocks are preserved, so no conversation content or tool wiring is lost.
 *
 * Returns { body, removed } — `body` is null when nothing needed stripping.
 */
// A provider's web search leaves a `server_tool_use` id Anthropic rejects (it demands
// ^srvtoolu_). Verified 2026-07-26 against the live API: renaming the id is NOT enough —
// a second gate rejects the result's `encrypted_content`, which only Anthropic can mint.
// But converting the pair into plain TEXT is accepted (200 OK) and keeps what the search
// actually found, so the session survives with its information intact. This is what made
// the web-search case look permanently unrepairable.
// Claude Code can send an `output_config.effort` the target model won't take — usually
// after the session's model changes (a resume/fallback) while the effort setting stays.
// It is a HARD error: the tool call just fails, which is what killed the user's web
// searches. Three shapes seen live 2026-07-26, all repairable:
//   "does not support effort level 'xhigh'. Supported levels: high, low, medium" -> downgrade
//   "'xhigh' is not supported when thinking is disabled … Use effort 'high' or below" -> downgrade
//   "does not support the effort parameter."                                       -> drop it
function classifyEffortRejection(errorBody) {
  if (!/effort/i.test(errorBody)) return null;
  if (/does not support the effort parameter/i.test(errorBody)) return 'drop';
  if (/does not support effort level|is not supported when thinking is disabled/i.test(errorBody)
    || /output_config\.effort: Input should be/i.test(errorBody)) {   // invalid value from the client
    return 'downgrade';
  }
  return null;
}

/** Rewrite the request's effort so the model accepts it. 'downgrade' picks the best level
 *  the error itself advertises (falling back to 'high'); 'drop' removes the field. */
function repairEffort(body, mode, errorBody = '') {
  try {
    const json = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    const cur = json?.output_config?.effort;
    if (!cur) return { body: null, effort: null };
    if (mode === 'drop') {
      delete json.output_config.effort;
      if (Object.keys(json.output_config).length === 0) delete json.output_config;
      return { body: Buffer.from(JSON.stringify(json)), effort: null };
    }
    // Prefer a level the error explicitly lists, else 'high' (what the message recommends).
    const rank = ['max', 'xhigh', 'high', 'medium', 'low'];
    const listed = /supported levels:\s*([a-z, ']+)/i.exec(errorBody)?.[1];
    let allowed = listed ? listed.split(',').map(x => x.trim().replace(/'/g, '').toLowerCase()).filter(Boolean) : [];
    // The other real shape names a ceiling instead of a list: "Use effort 'high' or below".
    const ceiling = /use effort '([a-z]+)' or below/i.exec(errorBody)?.[1]?.toLowerCase();
    if (!allowed.length && ceiling) allowed = rank.slice(rank.indexOf(ceiling)).filter(Boolean);
    let next = rank.find(r => allowed.includes(r));
    // Nothing usable advertised (or it names the level we already sent) — step strictly
    // BELOW the current level rather than giving up, so we never retry the same value.
    if (!next || next === cur) {
      const below = rank.slice(rank.indexOf(cur) + 1);
      next = below.find(r => !allowed.length || allowed.includes(r)) || below[0];
    }
    if (!next || next === cur) return { body: null, effort: null };
    json.output_config.effort = next;
    return { body: Buffer.from(JSON.stringify(json)), effort: next };
  } catch {
    return { body: null, effort: null };
  }
}

/** Collect foreign server-tool ids across the WHOLE transcript first — a call sits on the
 *  assistant turn but its result is often carried on the FOLLOWING user turn, so a
 *  per-message scan would leave that result behind (and it alone still 400s).
 *  `mcp_tool_use` is collected the same way: GLM emits provider-authored MCP calls
 *  (webReader etc. with `call_…` ids), and Anthropic rejects them BOTH ways — the plain
 *  Messages API lists no `mcp_tool_use` tag at all, and the mcp beta rejects the pair
 *  because the provider puts the `mcp_tool_result` on the assistant turn (measured live
 *  2026-11-06, "customer fups" session). Conversion to text is accepted either way. */
function collectForeignServerToolIds(messages) {
  const ids = new Set();
  const clientIds = new Set();
  const walk = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const b of blocks) {
      if (b?.type === 'tool_use' && b.id) clientIds.add(b.id);
      if ((b?.type === 'server_tool_use' || b?.type === 'mcp_tool_use')
        && !ANTHROPIC_TOOL_ID.test(String(b.id || ''))) ids.add(b.id);
      if (Array.isArray(b?.content)) walk(b.content);   // nested, mirrors detectTranscriptOrigin
    }
  };
  for (const msg of messages) walk(msg?.content);
  // NEVER treat an id that a real client tool_use also owns as foreign: converting its
  // tool_result would orphan that tool_use and Anthropic 400s ("tool_use ids without
  // tool_result"), which the sticky pre-strip would then re-inflict every turn — a
  // permanent loop. Providers with per-turn counters (call_0, call_1) make the collision
  // likely, not theoretical.
  for (const id of clientIds) ids.delete(id);
  return ids;
}

function convertForeignServerTools(content, foreignIds) {
  if (!foreignIds || foreignIds.size === 0) return { content, converted: 0 };
  let converted = 0;
  const out = [];
  for (const b of content) {
    // Text conventions live in provider-thinking-scrub.js (foreignToolBlockText) so the
    // request-side repair and the response-side scrub can never drift apart.
    const isCall = (b?.type === 'server_tool_use' || b?.type === 'mcp_tool_use') && foreignIds.has(b.id);
    // Any result block referring to a foreign call — web_search_tool_result, mcp_tool_result and friends.
    const isResult = !isCall && b?.tool_use_id && foreignIds.has(b.tool_use_id);
    if (isCall || isResult) {
      out.push({ type: 'text', text: foreignToolBlockText(b) });
      converted++;
      continue;
    }
    out.push(b);
  }
  return { content: out, converted };
}

function stripForeignThinkingBlocks(body) {
  try {
    const json = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    if (!Array.isArray(json?.messages)) return { body: null, removed: 0 };
    let removed = 0;
    let converted = 0;
    const foreignToolIds = collectForeignServerToolIds(json.messages);
    const messages = [];
    for (const msg of json.messages) {
      if (!Array.isArray(msg?.content)) { messages.push(msg); continue; }
      // Foreign server-tool pairs are converted on EVERY role: the call sits on the
      // assistant turn but its result can be carried on the following user turn.
      const tools = convertForeignServerTools(msg.content, foreignToolIds);
      converted += tools.converted;
      // Thinking blocks are stripped on EVERY role, not just `assistant`. Anthropic
      // validates the signature wherever the block sits, so a role gate here made the
      // repair silently find NOTHING to remove — which left `thinkingStripped` false,
      // barred the session latch, and surfaced the 400 to the user as "maxpool could
      // not repair automatically" while healthy Claude accounts sat idle. Measured
      // 2026-08-06: 315 signature 400s, the broad strip finding nothing on a subset.
      let localRemoved = 0;
      const kept = tools.content.filter(block => {
        if (!isStrippableThinkingBlock(block)) return true;
        localRemoved++;
        return false;
      });
      removed += localRemoved;
      if (!localRemoved) {
        messages.push(tools.converted ? { ...msg, content: tools.content } : msg);
        continue;
      }
      // A turn that stripping empties is DROPPED, not left with its poisoned block:
      // leaving it would resend the exact body that just 400'd while reporting success
      // and burning the single recovery attempt. Verified against the live API — the
      // resulting consecutive user messages are accepted (200 OK).
      // EXCEPT messages[0]: Anthropic requires the first message to be role `user`, so
      // dropping it leaves an `assistant`-first transcript that is rejected outright.
      // Reachable only since the role gate was removed — before that, non-assistant
      // turns were never dropped at all.
      if (kept.length === 0) {
        // messages[0] must survive AS A USER TURN — Anthropic requires the first message
        // to be `user`, and preserving the original role (what this did until
        // 2026-08-24) left a system-first transcript system-first: the guard silently
        // not doing the one thing it exists for.
        if (messages.length === 0) {
          messages.push({ role: 'user', content: [{ type: 'text', text: '(content removed)' }] });
          continue;
        }
        // A SYSTEM turn is never dropped. Every other role can go — the turn carried
        // nothing but a poisoned block, and a gap is harmless. A system is an
        // INSTRUCTION channel: deleting it changes how the session behaves with no
        // signal to anyone, which is worse than the loud 400 the repair is fixing.
        // Keep the turn as a placeholder so its position and presence survive.
        if (msg?.role === 'system') {
          messages.push({ ...msg, content: [{ type: 'text', text: '(content removed)' }] });
          continue;
        }
        continue;
      }
      messages.push({ ...msg, content: kept });
    }
    if (!removed && !converted) return { body: null, removed: 0, converted: 0 };
    json.messages = reanchorOrphanedSystemMessages(messages).messages;
    return { body: Buffer.from(JSON.stringify(json)), removed, converted };
  } catch {
    return { body: null, removed: 0, converted: 0 };   // non-JSON / unparseable → no rewrite
  }
}

/**
 * Is this status a CAPACITY signal (i.e. evidence the upstream can't serve us right
 * now), as opposed to a per-request verdict? Only these may keep the shared Anthropic
 * throttle armed. 403 is included deliberately: on these plans a 403 is almost always
 * quota/plan exhaustion, NOT bad credentials (see the provider-auth handler). 408 is a
 * latency/capacity signal. Everything else in 4xx (400/401/404/413/422…) means Anthropic
 * answered a specific request — the upstream is alive.
 */
function isCapacitySignalStatus(status) {
  return status === 429 || status === 403 || status === 408 || status >= 500;
}

function isRetriableUpstreamStatus(status) {
  // 500 included: Anthropic 500s are transient server errors (same class as
  // 502/503/504). Without this they were passed straight through to the client
  // ("Internal server error") instead of failing over to another account.
  return status === 500 || status === 529 || status === 502 || status === 503 || status === 504;
}

function sendErrorResponse(res, requestInfo, status, payload, headers = {}) {
  if (requestInfo?._service) requestInfo._service.terminal = 'failed';
  if (requestInfo.queueHeartbeatActive || res.headersSent) {
    clearQueueHeartbeat(requestInfo);
    if (!res.destroyed && !res.writableEnded) {
      // Guarded: a write onto a half-dead socket throws, and there is no res.on('error')
      // anywhere here — an uncaught one reaches the worker's uncaughtException handler,
      // which process.exit()s and bounces EVERY other in-flight stream. ensureQueueHeartbeat
      // already guards its identical write; this one did not.
      try {
        const separator = payload.error?.type === 'connection_unavailable' && clientHasRealBytes(res, requestInfo) ? '\n\n' : '';
        res.write(`${separator}event: error\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch { /* peer vanished mid-write — nothing to deliver, fall through to end() */ }
      try { res.end(); } catch { /* already torn down */ }
    }
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function sendErrorBody(res, requestInfo, status, body, headers) {
  if (requestInfo.queueHeartbeatActive || res.headersSent) {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = {
        type: 'error',
        error: { type: 'upstream_error', message: body || `Upstream returned ${status}` },
      };
    }
    sendErrorResponse(res, requestInfo, status, payload);
    return;
  }

  const responseHeaders = {};
  for (const [key, value] of headers.entries()) {
    if (key === 'transfer-encoding' || key === 'connection') continue;
    if (key === 'content-encoding' || key === 'content-length') continue;
    if (key === LINK_GZIP_HEADER) continue;   // this pool's own, set at intake
    if (key === LINK_PER_PERSON_HEADER || key === SERVED_ACCOUNT_HEADER) continue;   // same
    if (key === CODEX_REPLAY_HEADER) continue;   // hop-specific private verdict: never leaves this pool
    responseHeaders[key] = value;
  }
  responseHeaders['content-type'] ||= 'application/json';
  res.writeHead(status, responseHeaders);
  res.end(body);
}

/** True once the client received REAL response bytes. The queue/grace keep-alive commits
 *  headers plus pings, so res.headersSent is true while nothing is delivered yet: repairs
 *  and failover stay safe until streamResponse stops the keep-alive. */
function clientHasRealBytes(res, requestInfo) {
  return res.headersSent && !requestInfo.queueHeartbeatActive;
}

// Link faults that say the Mac↔cloud tunnel itself may be dead (not the cloud row).
const LINK_TRANSPORT_FAULTS = new Set(['link_ttfb', 'link_idle', 'pool_link_unreachable']);
const LINK_FAULT_COOLDOWN_MS = 30_000;

/** Lifetime left for a network hold. The client's own absolute limit is never moved:
 *  streaming = the CLI's stream ceiling (measured from arrival), non-streaming = the
 *  client's own deadline when it gave one, else the 290 s hop cap. The reserve keeps room to
 *  dispatch the resumed hop and answer honestly before that limit. Wall time since arrival
 *  (dispatch, first byte, earlier holds) is already inside this figure. */
function networkLifetimeRemainingMs(requestInfo, now = Date.now()) {
  const startedAt = Number.isFinite(requestInfo.startedAt) ? requestInfo.startedAt : now;
  if (requestInfo.stream) return startedAt + CLI_STREAM_CEILING_MS - NETWORK_LIFETIME_RESERVE_MS - now;
  if (requestInfo.deadlineAt != null) {
    const span = Math.max(0, requestInfo.deadlineAt - startedAt);
    return requestInfo.deadlineAt - Math.min(NETWORK_LIFETIME_RESERVE_MS, span / 4) - now;
  }
  return startedAt + NONSTREAM_HOP_CAP_MS - NETWORK_LIFETIME_RESERVE_MS - now;
}

/** How long one more network hold may last. { ms, limit }: ms <= 0 means none (limit says
 *  which bound refused). `held` and `holds` are the request's own running totals. */
function networkHoldAllowance(requestInfo, { budgetMs, queueWindowMs = Infinity, now = Date.now() } = {}) {
  const held = requestInfo.networkHeldMs ?? 0;
  if ((requestInfo.networkHolds ?? 0) >= NETWORK_MAX_HOLDS) return { ms: 0, limit: 'holds' };
  const bounds = [
    ['soak budget', budgetMs - held],
    ['queue window', queueWindowMs - held],
    ['request lifetime', networkLifetimeRemainingMs(requestInfo, now)],
  ];
  let [limit, ms] = bounds[0];
  for (const [name, value] of bounds) if (value < ms) { limit = name; ms = value; }
  return { ms, limit };
}

async function queueAndRetry(...args) {
  // A call WITHOUT an attempt descriptor is exactly 16 args (through `cause`) — never
  // strip that. A 17th `{ attempt: [account, kind, detail] }` arg makes the queue print
  // the failed attempt's ONE line once its outcome is known (D5): `→ queued` when the
  // hold commits, `→ surfaced` when the queue declines without holding. A hold that
  // later gives up prints a separate `hold gave up` line — the attempt was queued.
  const desc = args.length > 16 ? args[args.length - 1] : null;
  if (!desc || !Array.isArray(desc.attempt)) return queueAndRetryInner(...args, null, null);
  const inner = args.slice(0, -1);
  const [acct, kind, detail] = desc.attempt;
  // A body too large to replay may wait for the account that refused it, and for no other.
  const holdFor = desc.holdFor || null;
  let held = false;
  let finalized = false;
  const onHold = () => {
    if (held) return;
    held = true;
    logFailedAttempt(acct, kind, detail, 'queued');
  };
  const onGiveUp = () => {
    if (finalized) return;
    finalized = true;
    if (held) console.log(`[Maxpool] hold gave up for the (${kind}) attempt on "${acct}" → surfaced`);
    else logFailedAttempt(acct, kind, `${detail}; not held`, 'surfaced');
  };
  const result = await queueAndRetryInner(...inner, onGiveUp, onHold, holdFor);
  if (!result) onGiveUp();
  return result;
}

async function queueAndRetryInner(
  reason, req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir,
  retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody = canRetryBufferedBody, cause = 'quota',
  onGiveUp = null, onHold = null, holdFor = null,
) {
  const giveUp = (msg) => { onGiveUp?.(); return finishQueuedStreamIfNeeded(res, requestInfo, msg); };
  if (!queueConfig.enabled || !canQueueBufferedBody || (res.headersSent && !requestInfo.queueHeartbeatActive) || res.destroyed || res.closed) {
    if (queueConfig.enabled && !canQueueBufferedBody && requestInfo.queueBlockedReason) {
      console.log(`[Maxpool] Not queueing request: ${requestInfo.queueBlockedReason}`);
    }
    return false;
  }
  // A 'proxy' (non-transient upstream) error fails fast. A 'network' error (the
  // upstream fetch threw — ECONNRESET / ETIMEDOUT / a VPN or internet blip) is the
  // MOST transient failure there is, and must NOT kill a live session: when the
  // request is a STREAMING, replayable one (heartbeat keeps it alive, buffered body
  // can be re-sent) and ≥1 account will recover on a finite schedule, hold it and
  // resume when connectivity returns — exactly the "a network drop shouldn't break
  // my session" goal (2026-06-27). The hold-vs-error gate below still error-fasts if
  // nextRetryForRequest reports no finite recovery (all accounts genuinely gone), so
  // a real outage doesn't spin. Non-streaming requests get a shorter hold (no keepalive).
  if (cause === 'proxy') return false;
  // A Claude-only call (the connector list) waits out a brief drop, but not after a silent
  // account has already kept it longer than that wait. A linked pool's 503 is 'network' too.
  if (cause === 'network' && requestInfo.claudeEndpoint
    && Date.now() - (requestInfo.startedAt ?? 0) >= (queueConfig.countTokensMaxWaitMs ?? 8000)) return false;
  // A PINNED request (a linked pool chose one specific account here) never holds:
  // the caller owns failover across its whole pool, so answer fast and let it pick
  // the next-best account instead of parking the request on one busy account.
  if (requestInfo.pinAccount != null) return false;
  if (cause === 'network' && !canQueueBufferedBody) return false;
  // A body too large to replay across accounts may hold only for the ONE account that
  // refused it: every other row is excluded from the wait and from the resumed send, so the
  // limit on replaying a large body is kept and the request still waits instead of failing.
  // If that account can never recover inside the window, the hold below declines as usual.
  const holdExcluded = holdFor && !canRetryBufferedBody
    ? new Set(accountManager.accounts.filter(a => a !== holdFor).map(a => a.index))
    : null;
  if (holdExcluded && holdExcluded.size >= accountManager.accounts.length) return false;
  // NETWORK SOAK, hard-bounded. A brief connectivity blip should not throw away a turn —
  // but an unbounded soak is worse than a fast error (it presents as a hang, which is the
  // failure mode the user explicitly fears). Bound the SUM of time actually HELD (never the
  // time spent being served between holds), the NUMBER of holds, and the request's whole
  // lifetime — see NETWORK_MAX_HOLDS. On 2026-11-30, 601 false outages in 18.7 h made the
  // once-stamped deadline refuse requests cut twice: time spent back on the wire counted
  // against the next hold even if the first was brief.
  //
  // Non-streaming gets a short budget: it has no keepalive, so the client's hard 300s
  // floor applies with nothing resetting it — we must give up well before that so the user
  // sees a real message instead of a client-side timeout.
  let networkBudgetMs = Infinity;
  if (cause === 'network') {
    // The client's ABSOLUTE stream ceiling (Claude Code binary, 2026-10-07: idle timeout
    // is min(env/300s floor, 1800000ms)) kills a stream at 30 min NO MATTER WHAT bytes
    // flow — pings reset the idle watchdog, not this ceiling. Measured 2026-10-07: 49
    // client-abandoned holds clustered at 1700-2100s (30-33 min) while streamHoldMaxMs
    // licensed 7-day holds; the user saw "Waiting for API response · will retry in X"
    // across sessions with no recovery because the hold outlived every client that
    // started it. Cap network holds at 25 min: when the network is actually back the
    // hold resumes in seconds; when it is not, error-fast lets the CLI's OWN retry
    // (which survives outages and reconnects — the native behavior the owner compared
    // against) take over instead of dying on our silent 30-min ceiling.
    const budgetMs = requestInfo.stream
      ? Math.min(Math.max(60_000, Number(queueConfig.networkMaxWaitMs) || 120_000), CLI_STREAM_CEILING_MS)
      : NETWORK_SOAK_NONSTREAM_MS;
    networkBudgetMs = budgetMs;
    // A non-streaming request with no client patience header has no deadline, so the resumed
    // hop would get a fresh 120 s first-byte wait and could outlast the client's own 300 s
    // limit, surfacing a client timeout instead of our honest error. Give it the one bound
    // every deadline-bearing request already has: the 290 s hop cap, from arrival.
    if (!requestInfo.stream && requestInfo.deadlineAt == null) {
      requestInfo.deadlineAt = (Number.isFinite(requestInfo.startedAt) ? requestInfo.startedAt : Date.now()) + NONSTREAM_HOP_CAP_MS;
    }
    const early = networkHoldAllowance(requestInfo, { budgetMs });
    if (early.ms <= 0) {
      console.log(`[Maxpool] Network soak spent (${early.limit}; held ${Math.round((requestInfo.networkHeldMs ?? 0) / 1000)}s over ${requestInfo.networkHolds ?? 0} hold(s), budget ${Math.round(budgetMs / 1000)}s) — returning the connection error instead of holding longer`);
      return false;
    }
  }

  const maxWaitMs = Math.max(0, Number(queueConfig.maxWaitMs) || 0);
  const autoMaxWaitMs = queueConfig.autoMaxWaitMs == null
    ? maxWaitMs
    : Math.max(0, Number(queueConfig.autoMaxWaitMs) || 0);
  const capacityMaxWaitMs = queueConfig.capacityMaxWaitMs == null
    ? autoMaxWaitMs
    : Math.max(0, Number(queueConfig.capacityMaxWaitMs) || 0);
  const nonStreamMaxWaitMs = queueConfig.nonStreamMaxWaitMs == null
    ? 5 * 60_000
    : Math.max(0, Number(queueConfig.nonStreamMaxWaitMs) || 0);
  const countTokensMaxWaitMs = queueConfig.countTokensMaxWaitMs == null
    ? 8000
    : Math.max(0, Number(queueConfig.countTokensMaxWaitMs) || 0);
  // A held large body may only return to the account that refused it: judge recovery on that
  // account alone (an idle sibling is no recovery for a body that must not be replayed).
  const retryPlan = accountManager.nextRetryForRequest?.(requestInfo, holdExcluded || new Set()) || {
    retryAfterMs: Infinity,
    cause: 'unavailable',
  };

  // Honest, cause-/thinking-aware message used for every give-up path below.
  // A 'network'-cause hold that ultimately gives up means connectivity never came
  // back within the window — say THAT (check your internet), not the misleading
  // "all accounts at their quota limit" (the accounts are fine; the network isn't).
  const honestMessage = cause === 'network'
    ? `Could not connect to ${isCodexOnlyRequest(accountManager, requestInfo) ? 'Codex' : 'Claude'} (network error) and connectivity did not return in time. Check your internet connection and try again. This is not an account quota issue.`
    : unavailableMessage(
      accountManager, requestInfo,
      Math.ceil((Number.isFinite(retryPlan.retryAfterMs) ? retryPlan.retryAfterMs : 0) / 1000),
      false,
    );

  // Weekly-capped but the reset time is unknown (cold start / probe failure):
  // we can't estimate a wait, so don't pretend to — error honestly now.
  if (retryPlan.cause === 'weekly_reset_unknown') {
    if (requestInfo._service) requestInfo._service.denied = 'unclassifiedDenied';
    return giveUp(honestMessage);
  }

  const streamHoldMaxMs = queueConfig.streamHoldMaxMs == null
    ? 7 * 24 * 60 * 60 * 1000
    : Math.max(0, Number(queueConfig.streamHoldMaxMs) || 0);
  // Per-request (from the client's own header) wins over the conservative default.
  const streamClientToleranceMs = Number.isFinite(requestInfo.clientToleranceMs)
    ? requestInfo.clientToleranceMs
    : Math.max(0, Number(queueConfig.streamClientToleranceMs) || 0);
  let queueWindowMs = computeQueueWindowMs({
    cause,
    stream: Boolean(requestInfo.stream),
    retryPlanCause: retryPlan.cause,
    maxWaitMs,
    capacityMaxWaitMs,
    nonStreamMaxWaitMs,
    streamHoldMaxMs,
    streamClientToleranceMs,
    isCountTokens: Boolean(requestInfo.isCountTokens || requestInfo.claudeEndpoint),
    countTokensMaxWaitMs,
  });

  // B6: a non-streaming hold is capped at the time the client still has; none left = give up now.
  const deadlineRemainingMs = nonStreamRemainingMs(requestInfo);
  if (deadlineRemainingMs !== Infinity) {
    if (deadlineRemainingMs <= 0) return giveUp(honestMessage);
    // A network hold's limit on the client deadline is networkLifetimeRemainingMs (with its
    // reserve). Clamping the WINDOW to the time left would charge wall time a second time.
    if (cause !== 'network') queueWindowMs = Math.min(queueWindowMs, deadlineRemainingMs);
  }

  if (queueWindowMs <= 0) return giveUp(honestMessage);

  // HOLD-vs-ERROR oracle (from nextRetryForRequest): HOLD only when a TEMPORARY
  // cause has a finite real reset within the ceiling. ERROR FAST for permanent /
  // unsatisfiable cases — nextRetryForRequest returns retryAfterMs === Infinity
  // for no_eligible_route, weekly_reset_unknown, and "all matching routes are
  // terminal (disabled / error / auth-dead)". This is what stops an indefinite
  // hold from silently hanging every session when something is actually broken
  // (all accounts logged out, the only healthy account removed, etc.).
  const retryAfterMs = retryPlan.retryMs ?? retryPlan.retryAfterMs;
  // ALWAYS HOLD FIRST (owner 2026-10-28: "zero reason to drop those requests… even
  // when I'm out of accounts completely, I buy new ones"). The old oracle errored
  // fast whenever no FINITE scheduled reset existed (no_eligible_route,
  // weekly_reset_unknown, reset beyond window) — but recovery does not need a
  // schedule: config auto-sync adopts a newly bought account in ~15s, and a sibling
  // completing frees a slot in seconds; hasAvailableRoute polls both every tick.
  // So: hold the FULL window regardless of the plan, and only at expiry end with
  // the ≤60s-retriable 429 (clientRetryAfterSeconds caps the header), which the
  // CLI obeys silently — that IS the chaining mechanism, for streams and
  // non-streams alike. Windows stay hard-capped at the client's own ceilings
  // (25m stream / 5m non-stream), so nothing can hang past what the client
  // survives. queueHoldChain is now purely informational in the log line.
  if (queueWindowMs > 0 && Number.isFinite(retryAfterMs)
      && retryAfterMs > queueWindowMs
      && !CAPACITY_CLASS_RETRY_CAUSES.has(retryPlan.cause)) {
    requestInfo.queueHoldChain = true;
  }

  const holdStartedAt = Date.now();
  // A network hold lasts at most what its three bounds leave (networkHoldAllowance). Every
  // other cause keeps its window measured from the request's FIRST NON-NETWORK hold: an
  // earlier network hold never starts that clock.
  let holdDeadline = holdStartedAt + queueWindowMs;
  let holdLimit = 'queue window';
  if (cause !== 'network') {
    requestInfo.queueStartedAt ||= holdStartedAt;
    holdDeadline = requestInfo.queueStartedAt + queueWindowMs;
  } else {
    const allowance = networkHoldAllowance(requestInfo, { budgetMs: networkBudgetMs, queueWindowMs, now: holdStartedAt });
    holdDeadline = holdStartedAt + allowance.ms;
    holdLimit = allowance.limit;
  }
  const ticket = accountManager.registerQueuedRequest?.(requestInfo, {
    bytes: body?.length || 0,
    deadlineAt: holdDeadline,
    sessionKey: requestInfo.sessionKey,
    res, // liveness check for ghost-only eviction
    maxConcurrentQueued: queueConfig.maxConcurrentQueued,
    maxQueuedBytes: queueConfig.maxQueuedBytes,
  });
  if (ticket === null) {
    if (requestInfo._service) requestInfo._service.denied = 'unclassifiedDenied';
    // Backpressure: too many requests already waiting / too many bytes buffered.
    // Reject honestly instead of growing the heap unbounded.
    return giveUp('Maxpool queue is full — too many requests are already waiting for capacity. Try again shortly.');
  }
  const remaining = holdDeadline - Date.now();
  if (remaining <= 0) {
    accountManager.removeQueuedRequest?.(requestInfo);
    if (cause === 'network') console.log(`[Maxpool] Network soak spent (${holdLimit}) — returning the connection error instead of holding longer`);
    return giveUp(honestMessage);
  }

  if (cause === 'network') requestInfo.networkHolds = (requestInfo.networkHolds ?? 0) + 1;
  onHold?.();   // the hold is committed: the attempt that led here is `→ queued`
  ctx.account = '(queued)';
  hooks.onRequestRouted?.(reqId, { account: '(queued)' });
  // Hold-chain note: when this hold expires still-full (queueHoldChain), the
  // finishQueuedStreamIfNeeded below ends the stream with the retriable error and
  // the client re-enters — the log line makes the chaining visible.
  console.log(`[Maxpool] ${reason}; queueing request for up to ${Math.ceil(remaining / 1000)}s (cause: ${cause}, retry: ${retryPlan.cause}${requestInfo.queueHoldChain ? ', hold-chain: reset beyond window' : ''})`);
  ensureQueueHeartbeat(res, requestInfo, queueConfig, accountManager);

  requestInfo._service?.wait({ network: cause === 'network' });
  let available;
  try {
    available = await waitForAvailableRoute(req, res, accountManager, requestInfo, queueConfig, holdDeadline - Date.now(), holdExcluded);
  } finally {
    // Charge exactly the time this hold lasted, once — ended by a route, expiry or the client leaving.
    if (cause === 'network') requestInfo.networkHeldMs = (requestInfo.networkHeldMs ?? 0) + Math.max(0, Date.now() - holdStartedAt);
    requestInfo._service?.resume();
  }
  if (!available && requestInfo._service) requestInfo._service.denied ||= capacityDenial(retryPlan);
  if (!available) {
    accountManager.removeQueuedRequest?.(requestInfo);
    return giveUp(honestMessage);
  }

  // NOTE: the heartbeat is deliberately NOT cleared here. It must stay alive
  // through the resumed forward's CONNECTION + failover attempts: if the freed
  // account 529s/throttles on the first resumed request (before any upstream
  // bytes), forwardRequest re-enters queueAndRetry — whose guard at the top
  // (`res.headersSent && !queueHeartbeatActive`) would otherwise BAIL on the
  // committed stream and DROP the held session. Keeping the heartbeat active lets
  // it re-hold. The heartbeat is instead stopped the instant real upstream bytes
  // start flowing, inside streamResponse — that prevents the Bug A interleave
  // (queue keepalive pings injected between real SSE events) without losing
  // re-holdability on a post-resume failover.
  return forwardRequest(
    req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir,
    retryConfig, queueConfig, requestInfo, canRetryBufferedBody, canQueueBufferedBody, holdExcluded || new Set(),
  ).then(() => true);
}

// Arms the stream-forward grace timer. Shared by the direct and link paths. The
// deadline is anchored ONCE per request (??=) so it bounds CUMULATIVE pre-headers time
// across re-forwards; returns the timer (or null) for the caller to clear the moment
// headers arrive.
function armStreamForwardGrace(res, requestInfo, queueConfig, accountManager) {
  if (!requestInfo.stream || res.headersSent) return null;
  const streamForwardGraceMs = queueConfig?.streamForwardGraceMs == null
    ? 10000
    : Math.max(0, Number(queueConfig.streamForwardGraceMs) || 0);
  requestInfo.streamGraceDeadline ??= Date.now() + streamForwardGraceMs;
  const graceDelay = Math.max(0, requestInfo.streamGraceDeadline - Date.now());
  const t = setTimeout(
    () => commitStreamGraceHeartbeat(res, requestInfo, queueConfig, accountManager),
    graceDelay,
  );
  t.unref?.();
  return t;
}

// The stream-forward grace-timer callback (extracted so its logic is unit-testable
// in isolation). Fires when a STREAMING request's upstream is slow to first byte:
// commits the SSE stream + heartbeat so the client never idle-times-out. Client-
// abort-safe — an async timer has NO synchronous liveness precondition (unlike the
// queue caller), so if the client vanished during the forward window (or the stream
// is already committed) it reaps the queue slot and bails WITHOUT touching the dead
// socket. ensureQueueHeartbeat is itself hardened against a throwing write, but this
// guard is the cheaper first line of defense against the worker-bounce race.
function commitStreamGraceHeartbeat(res, requestInfo, queueConfig, accountManager) {
  if (res.destroyed || res.writableEnded || res.headersSent) {
    clearQueueHeartbeat(requestInfo);
    accountManager.removeQueuedRequest?.(requestInfo);
    return;
  }
  ensureQueueHeartbeat(res, requestInfo, queueConfig, accountManager);
}

function ensureQueueHeartbeat(res, requestInfo, queueConfig, accountManager) {
  if (!requestInfo.stream || requestInfo.queueHeartbeatActive || res.headersSent) return;
  const heartbeatMs = Math.max(1000, Number(queueConfig.heartbeatMs) || 10_000);
  // The heartbeat is the liveness probe: if the client is gone (socket
  // destroyed/ended, or a write throws EPIPE/ERR_STREAM_DESTROYED), release
  // the queue slot + bytes IMMEDIATELY rather than letting a dead ticket occupy
  // the queue until its (up to 7d) deadline — the ghost-leak guard.
  const reapDead = () => {
    clearQueueHeartbeat(requestInfo);
    accountManager?.removeQueuedRequest?.(requestInfo);
  };
  // The INITIAL commit can throw if the socket died between the caller's last
  // liveness check and here. The synchronous queue caller (queueAndRetry) bails
  // on res.destroyed right before calling, but the ASYNC stream-forward grace
  // timer has no such precondition — the client can vanish mid-window. An
  // unguarded throw here has NO 'error' listener → uncaughtException → the worker
  // process.exits and bounces EVERY in-flight stream. Guard the initial write
  // exactly like the interval callback below so ensureQueueHeartbeat is safe from
  // ANY caller, sync or async.
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(QUEUE_KEEPALIVE);
  } catch {
    reapDead();
    return;
  }
  ensureQueueHeartbeatInterval(res, requestInfo, heartbeatMs, () => reapDead());
}

/** The keep-alive interval half of the queue heartbeat, for a response whose headers
 *  are ALREADY committed (the link pass-through writes the link's own headers, r4):
 *  pings every heartbeatMs until clearQueueHeartbeat, so the client stays alive across
 *  the link body wait and any failover hop while clientHasRealBytes stays false. */
function ensureQueueHeartbeatInterval(res, requestInfo, heartbeatMs, onDead = null) {
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded) { clearQueueHeartbeat(requestInfo); onDead?.(); return; }
    try {
      res.write(QUEUE_KEEPALIVE);
    } catch {
      clearQueueHeartbeat(requestInfo); onDead?.();
    }
  }, heartbeatMs);
  timer.unref?.();
  requestInfo.queueHeartbeatActive = true;
  requestInfo.queueHeartbeatTimer = timer;
}

function clearQueueHeartbeat(requestInfo) {
  if (requestInfo.queueHeartbeatTimer) clearInterval(requestInfo.queueHeartbeatTimer);
  requestInfo.queueHeartbeatTimer = null;
  requestInfo.queueHeartbeatActive = false;
}

function finishQueuedStreamIfNeeded(res, requestInfo, message) {
  if (!requestInfo.queueHeartbeatActive) return false;
  if (requestInfo._service) requestInfo._service.terminal = res.destroyed ? 'cancelled' : 'failed';
  clearQueueHeartbeat(requestInfo);
  if (!res.destroyed && !res.writableEnded) {
    res.write(`event: error\ndata: ${JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message },
    })}\n\n`);
    res.end();
  }
  return true;
}

async function waitForAvailableRoute(req, res, accountManager, requestInfo, queueConfig, maxWaitMs, excludedIndexes = new Set()) {
  // A caller may pass null for "no exclusions"; the default above only covers undefined.
  const skip = excludedIndexes || new Set();
  const startedAt = Date.now();
  const pollMs = Math.max(100, Number(queueConfig.pollMs) || 1000);
  let closed = false;
  const markClosed = () => { closed = true; };
  req.once('aborted', markClosed);
  res.once('close', markClosed);

  try {
    while (Date.now() - startedAt < maxWaitMs) {
      if (closed || res.destroyed) return false;
      if (
        accountManager.hasAvailableRoute(requestInfo, skip)
        && accountManager.canAdmitQueuedRequest?.(requestInfo) !== false
      ) return true;

      // Re-classify each tick: if no eligible route can EVER recover (every
      // matching account went terminal/auth-dead, the only healthy account was
      // removed, or the reset is unknown → retryAfterMs Infinity), stop holding
      // and error fast instead of spinning to the 7d ceiling. Hold is valid only
      // while ≥1 eligible route has a finite, known reset.
      // NOTE (owner 2026-10-28, queue-never-fail): the old non-finite-plan bail is
      // GONE. hasAvailableRoute above is checked every tick and returns true the
      // moment a route exists — including one created by config auto-sync adopting
      // a newly added account, which nextRetryForRequest cannot foresee. The
      // window (hard-capped at the client ceilings) bounds the poll; expiry hands
      // back a ≤60s-retriable 429 the client retries silently.

      const remaining = maxWaitMs - (Date.now() - startedAt);
      // Jitter the poll so a synchronized weekly-reset event doesn't re-align
      // every waiter's poll into the same instant (thundering scan).
      const jittered = pollMs * (0.8 + Math.random() * 0.4);
      await sleep(Math.min(jittered, remaining));
    }

    return accountManager.hasAvailableRoute(requestInfo, skip)
      && accountManager.canAdmitQueuedRequest?.(requestInfo) !== false;
  } finally {
    if (closed || res.destroyed) {
      accountManager.removeQueuedRequest?.(requestInfo);
      clearQueueHeartbeat(requestInfo);
    }
    req.off('aborted', markClosed);
    res.off('close', markClosed);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function claudeCodeId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(value) ? value : null;
}

function describeRequest(req, body) {
  let weight = Math.max(1, Math.ceil(body.length / 64_000));
  const info = {
    method: req.method,
    path: req.url,
    bodyBytes: body.length,
    weight,
    // count_tokens is cheap non-streaming metadata with NO SSE heartbeat, so a long
    // queue-hold just dies on the client's idle window ("Stream idle timeout - no
    // chunks received"). Flag it (URL-based, so it's set regardless of body parse) to
    // cap its queue wait short and fast-fail with a retryable 429 instead of hanging.
    isCountTokens: /\/v1\/messages\/count_tokens\b/.test(req.url),
  };
  try {
    const json = JSON.parse(body.toString());
    if (json.model) info.model = json.model;
    info.hasTools = Array.isArray(json.tools) && json.tools.some(tool => tool?.input_schema || /^web_search_\d{8}$/.test(tool?.type));
    info.webSearchesInTurn = webSearchesInTurn(json);
    if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(json.output_config?.effort)) {
      info.reasoningEffort = json.output_config.effort;
    }
    if (typeof json.model === 'string' && /^(?:gpt-[a-z0-9._-]+|o[1-9][a-z0-9._-]*)$/i.test(json.model)) {
      info.openAIModel = json.model;
    }
    info.codexCompatible = req.method === 'POST' && /^\/v1\/messages(?:\?|$)/.test(req.url)
      && Array.isArray(json.messages) && json.messages.length > 0;
    if (json.stream) info.stream = true;
    info._emptyThinkingReplaySafe = info.codexCompatible && isReplaySafeClaudeBody(json);
    const clientIdentity = json.metadata?.user_id;
    let sessionId;
    let agentId;
    if (typeof clientIdentity === 'string' && clientIdentity.length < 2048) {
      try {
        const identity = JSON.parse(clientIdentity);
        sessionId = claudeCodeId(identity?.session_id);
        agentId = claudeCodeId(identity?.agent_id);
        if (sessionId) info.clientThreadId = agentId ? sessionId + ':' + agentId : sessionId;
      } catch { /* legacy metadata is not a JSON string */ }
    }
    const cacheSession = claudeCodeId(req.headers?.['x-claude-code-session-id']) || sessionId
      || (typeof clientIdentity === 'string' && clientIdentity.length < 2048
        ? /_session_([a-f0-9-]{8,80})$/i.exec(clientIdentity)?.[1] : null);
    const agentHeader = req.headers?.['x-claude-code-agent-id'];
    const cacheAgent = agentHeader === 'main' ? null : claudeCodeId(agentHeader) || agentId;
    if (cacheSession) info.codexCacheThreadId = cacheAgent ? cacheSession + ':' + cacheAgent : cacheSession;
    // CONVERSATION identity for cache affinity (red-team 2026-11-08): the
    // x-maxpool-session header names a TERMINAL, and a main thread plus its parallel
    // subagents share it — so "last account used by this session" chased whichever
    // request landed last. A conversation's system prompt + first message never
    // change within it (Claude Code relies on that for its own cache prefix), so a
    // short hash of those separates the main thread from each subagent.
    if (Array.isArray(json.messages) && json.messages.length) {
      // CONVERSATION identity for cache affinity + the [cv] log tag. MUST be stable
      // across turns of one conversation: Claude Code MOVES the cache_control marker
      // every turn (turn 1: on messages[0]; later: stripped from [0], set on the
      // newest message) — hashing it verbatim gave every turn a DIFFERENT id (all
      // 1,360 tagged turns unique on 2026-11-08), which made the affinity inert and
      // the join useless. Strip cache_control (and any future positioning hints)
      // before hashing; identity = system text + first message CONTENT.
      // Positioning markers AND Claude Code's billing header both change per request:
      // the first system block carries `x-anthropic-billing-header: … cch=<checksum>;
      // cc_prev_req=<id>; …` whose values differ every turn (measured on live traffic
      // 2026-11-08: identical 170,024-char systems differing only inside that header).
      // Identity must come from CONTENT: drop cache_control/_pf keys and skip any
      // system block that starts with x-anthropic-billing-header.
      const stable = (v) => JSON.stringify(
        Array.isArray(v) ? v.filter(b => !(b && typeof b === 'object' && String(b.text || '').startsWith('x-anthropic-billing-header'))) : v,
        (k, val) => (k === 'cache_control' || k === '_pf') ? undefined : val);
      info.conversationHash = createHash('sha256')
        .update(stable(json.system ?? ''))
        .update('\u0000')
        .update(stable(json.messages[0] ?? ''))
        .digest('hex').slice(0, 16);
      // A CONTINUED turn (2026-12-23) carries only the messages since the last reply, so
      // messages[0] is new every time and the hash above names a chat nobody has seen: the
      // turn was placed like a new chat, landed on an account without its thread, and was
      // refused and resent in full. The reply it follows names its chat. An id this pool
      // never saw (a restart) keeps the hash.
      const intent = threadIntentOf(json);
      info._threaded = isThreadedIntent(intent);
      const chat = threadOwners.threadConversation(intent.previousMessageId);
      if (chat) info.conversationHash = chat;
    }
    if (json.max_tokens && json.max_tokens > 16_000) weight += 1;
    if (json.thinking || json.effort) weight += 1;
    if (requiresAnthropicThinkingIntegrity(json)) {
      info.requiresAnthropicThinkingIntegrity = true;
    }
    // We fully scanned this body for signed-thinking content. Only a successfully
    // scanned, thinking-free body is safe to migrate to another account (session
    // rebalancing); an unparsed body leaves this false → treated as NOT safe
    // (fail-closed) so we never replay a signed thinking block to a new account.
    info.bodyThinkingScanned = true;
    // Whether the resumed transcript can replay to a Claude account. A session with
    // a foreign server_tool_use id CANNOT (Anthropic 400s) → routing pins it to
    // providers. Everything else stays Claude-eligible (Kimi/GLM without server-tools
    // replay fine); a rare rejected-thinking 400 self-heals via react-and-heal.
    const origin = detectTranscriptOrigin(json);
    if (origin.anthropicIncompatible) info.anthropicIncompatible = true;
    if (origin.homeProvider) info.homeProvider = origin.homeProvider;
    // Image content (incl. tool_result-nested screenshots) keeps a request off Kimi
    // (Moonshot 400s on some images GLM/Anthropic accept, and a 400 is terminal).
    if (containsImageBlock(json.messages)) info.hasImage = true;
  } catch {
    // Non-JSON requests are rare; body size still gives a useful load signal.
  }
  info.weight = Math.max(1, weight);
  return info;
}

function requiresAnthropicThinkingIntegrity(json) {
  if (!json || typeof json !== 'object') return false;
  if (json.thinking || json.effort) return true;
  return containsThinkingBlock(json.messages);
}

// Anthropic tool-use ids: client tool_use is 'toolu_…', server_tool_use is 'srvtoolu_…'
// (the latter is REQUIRED — Anthropic 400s on replay of any other shape). GLM (z.ai)
// emits OpenAI-style 'call_…'; Kimi (moonshot) emits 'tool_…'. Allowlist, not denylist:
// anything NOT matching this is treated as foreign (fail-closed classification).
const ANTHROPIC_TOOL_ID = /^(toolu|srvtoolu)_/;

// Decide whether a resumed transcript can replay to an Anthropic (Claude) account,
// from the tool-use id shapes in its `messages`. Returns { anthropicIncompatible,
// homeProvider }.
//   anthropicIncompatible = the transcript has a `server_tool_use` id NOT matching
//     ^srvtoolu_, OR a foreign `mcp_tool_use` id (2026-11-06: GLM emits provider-authored
//     MCP calls with `call_…` ids; Anthropic rejects the block type on the plain API and
//     the mis-roled result pair under the mcp beta — both measured live). Either means
//     Anthropic 400s on replay, but BOTH are repairable by the pre-strip conversion, so
//     a `true` here routes into the up-front repair rather than a permanent exile.
//     Anthropic validates a client `tool_use.id` LOOSELY
//     (^[a-zA-Z0-9_-]+$), so GLM `call_…` / Kimi `tool_…` client ids PASS and a
//     Kimi/GLM session without server-tools is FINE on Claude — we do NOT predict
//     those (a rejected thinking signature, if it ever happens, self-heals via the
//     4xx react-and-heal in forwardRequest). server_tool_use is rare (GLM ~15%,
//     Kimi 0%), so most sessions are compatible.
//   homeProvider = the first foreign tool-use id shape (call_→zai, tool_→kimi), a
//     SOFT hint for the 'never' same-family preference only; ambiguous/none → null.
// The request MODEL is not used — Claude Code rewrites it to opus on resume.
function detectTranscriptOrigin(json) {
  if (!json || typeof json !== 'object') return { anthropicIncompatible: false, homeProvider: null };
  let incompatible = false;
  let homeProvider = null;
  const fam = id => id.startsWith('call_') ? 'zai' : id.startsWith('tool_') ? 'kimi' : null;
  const noteForeign = id => { if (!homeProvider) homeProvider = fam(id); };
  const visit = value => {
    if (incompatible) return; // server_tool_use is decisive — stop
    if (Array.isArray(value)) { for (const v of value) { visit(v); if (incompatible) return; } return; }
    if (!value || typeof value !== 'object') return;
    const t = value.type;
    // Incompatible only when the CONVERTER can also cure it (red-team M4): flagging a
    // nested or id-colliding block the converter skips would exile the session to GLM
    // before Claude is ever tried — the incident's dead-session outcome. The id set is
    // computed by the converter's own collector (nested-walking, collision-guarded).
    const convertibleIds = collectForeignServerToolIds(json?.messages || []);
    if ((t === 'server_tool_use' || t === 'mcp_tool_use') && typeof value.id === 'string' && convertibleIds.has(value.id)) {
      incompatible = true; noteForeign(value.id); return;
    }
    if (t === 'tool_use' && typeof value.id === 'string' && !ANTHROPIC_TOOL_ID.test(value.id)) noteForeign(value.id);
    if (t === 'tool_result' && typeof value.tool_use_id === 'string' && !ANTHROPIC_TOOL_ID.test(value.tool_use_id)) noteForeign(value.tool_use_id);
    if (value.content) visit(value.content);
    if (value.messages) visit(value.messages);
  };
  visit(json.messages);
  return { anthropicIncompatible: incompatible, homeProvider };
}

// Does this upstream 4xx error body indicate the transcript is un-replayable to
// Anthropic (a lenient GLM/Kimi provider produced content Anthropic rejects on
// replay)? Matches the three known shapes: a non-srvtoolu_ server_tool_use id, or a
// thinking-block signature Anthropic can't validate (invalid OR missing). Used to
// self-heal onto a provider instead of surfacing the 400.
function isAnthropicIncompatBody(body) {
  if (!body) return false;
  // The deterministic server-tool-id 400, the known invalid-signature error, a
  // thinking-block signature VALIDATION error (missing/invalid) — the last gated on
  // a validation verb so a user message merely echoing "thinking"/"signature" can't
  // false-latch the session provider-pinned for life — and the two MCP shapes
  // (2026-11-06, verbatim, measured live): the plain API's unknown-tag rejection and
  // the mcp beta's mis-roled-pair rejection. NB the plain-API text lists
  // 'server_tool_use' among its expected tags, which USED to be the only reason an
  // mcp-only transcript tripped this predicate — an accident of wording, now pinned.
  return /srvtoolu_|server_tool_use/.test(body)
    || /invalid `signature` in `thinking`/i.test(body)
    || (/thinking/.test(body) && /signature/.test(body) && /(should match|required|invalid|expected|must )/i.test(body))
    || (/mcp_tool_(use|result)/.test(body)
      && /(does not match any of the expected tags|without a corresponding)/i.test(body));
}

function containsThinkingBlock(value) {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(containsThinkingBlock);
  if (typeof value !== 'object') return false;

  if (value.type === 'thinking' || value.type === 'redacted_thinking') return true;
  if (value.type === 'signature_delta') return true;
  if (value.signature && (value.thinking != null || value.type == null)) return true;

  if (value.content && containsThinkingBlock(value.content)) return true;
  if (value.messages && containsThinkingBlock(value.messages)) return true;
  return false;
}

// True if any message carries an `{type:'image'}` content block at ANY nesting
// depth — including images nested inside a `tool_result` block (the primary
// Claude Code image path: a browser/Playwright tool returning a screenshot). A
// shallow 2-level scan misses those. Used to keep image requests off Kimi, whose
// decoder 400s on images Anthropic/GLM accept.
function containsImageBlock(value) {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(containsImageBlock);
  if (typeof value !== 'object') return false;
  if (value.type === 'image') return true;
  if (value.content && containsImageBlock(value.content)) return true;
  if (value.messages && containsImageBlock(value.messages)) return true;
  return false;
}

function getMaxpoolProfile(headers) {
  // headerValue() handles the x-teamclaude-* legacy fallback.
  // A request with NO x-maxpool-profile header is a bare `claude` session that
  // inherited ANTHROPIC_BASE_URL from a parent cc shell (measured 2026-08-10: 41% of
  // traffic). Defaulting those to 'claude' (Anthropic-only) silently excluded
  // providers from 7,489 requests that should have been able to use them. Configurable
  // so a setup that wants bare claude to be Anthropic-only can set it back.
  const fallback = String(headers?.['x-maxpool-default-profile'] || '').trim().toLowerCase();
  const profile = String(headerValue(headers, 'x-maxpool-profile') || fallback || 'claude').trim().toLowerCase();
  return profile || 'claude';
}

/**
 * A session key may belong to a login already in the pool. Check coverage by
 * provider, not token: a linked account keeps its key on the other machine.
 * Link faults can bench mirrors before the link is declared down. Preserve
 * failover then, but not for ordinary quota or throttling. An account the linked
 * pool lists as switched off also covers its provider.
 */
function managedProviderKinds(accountManager, now = Date.now()) {
  const kinds = new Set();
  const linkUp = l => Boolean(l && l.lastOkAt != null && !l.lastError && !l.probeDown);
  for (const a of accountManager.accounts || []) {
    if (!a.provider) continue;
    if (a.remote) {
      const linkFaultBenched = a._linkFaultUntil != null && a._linkFaultUntil > now;
      if (linkUp(a.remote.link) && !linkFaultBenched && a.enabled !== false && !a.refreshDead && a.status !== 'error') kinds.add(a.provider);
    } else if (a.configSourced && a.credential) {
      kinds.add(a.provider);
    }
  }
  // An account the linked pool lists but has switched off still covers its provider:
  // the session key is another route to that same login, and using it would undo the
  // off switch. Only a reachable link says so; an unreachable one keeps the safety net.
  for (const l of accountManager.poolLinks || []) {
    if (!linkUp(l)) continue;
    for (const ra of l.status?.accounts || []) {
      if (ra && !ra.remote && ra.provider && ra.enabled === false) kinds.add(ra.provider);
    }
  }
  return kinds;
}

function prepareRuntimeProviders(accountManager, headers) {
  if (getMaxpoolProfile(headers) !== 'all') return;

  // Config-sourced providers already exist (resolved from GCP at startup). A `cc all`
  // session sends the SAME token as a header → dedup by token so we don't create a
  // duplicate provider for every request. The config provider wins (it persists, has
  // the right name, and carries quota state from earlier requests).
  const configTokens = new Set(
    (accountManager.accounts || [])
      .filter(a => a.configSourced && a.credential)
      .map(a => a.credential),
  );
  // THE PROXY OWNS THE KEYS (2026-10-10). When config already manages accounts of a
  // provider kind, a session-supplied key for that kind is ignored outright. Dedup by
  // token alone was not enough: a session launched before a key rotation keeps sending
  // the OLD key for its whole life, and it surfaced as a duplicate "glm-fallback"
  // account for the same z.ai login (1,578 requests on the old key in 2 days).
  // A kind counts as proxy-managed only while at least one of its accounts can serve:
  // a config account HOLDING a key, or a live cloud row (managedProviderKinds). If every
  // one is unresolved (the secret-unresolved outages of 2026-10-05/08) or the cloud is
  // unreachable, the session key still stands in as the safety net.
  const managedKinds = managedProviderKinds(accountManager);
  // Self-clean: a fallback created before the config keys loaded or while the cloud
  // was down (or restored from state) is dropped as soon as it is idle — no restart,
  // no waiting for old sessions. (removeAccount refuses an account with a request in flight.)
  for (const a of [...(accountManager.accounts || [])]) {
    if (a.runtime && !a.configSourced && a.type === 'provider' && managedKinds.has(a.provider)
        && accountManager.removeAccount(accountManager.accounts.indexOf(a))) {
      console.log(`[Maxpool] Dropped session-supplied "${a.name}" — ${a.provider} keys are managed by the pool`);
    }
  }

  const zaiToken = headerValue(headers, 'x-maxpool-zai-token');
  if (zaiToken && !managedKinds.has('zai') && !configTokens.has(zaiToken)) {
    const opus = headerValue(headers, 'x-maxpool-zai-opus-model') || headerValue(headers, 'x-maxpool-zai-model') || 'glm-5.3';
    const sonnet = headerValue(headers, 'x-maxpool-zai-sonnet-model') || headerValue(headers, 'x-maxpool-zai-model') || opus;
    const haiku = headerValue(headers, 'x-maxpool-zai-haiku-model') || 'glm-5.3';
    accountManager.upsertRuntimeAccount({
      name: 'glm-fallback',
      type: 'provider',
      provider: 'zai',
      authToken: zaiToken,
      upstream: trimTrailingSlash(headerValue(headers, 'x-maxpool-zai-base-url') || 'https://api.z.ai/api/anthropic'),
      authHeader: 'authorization',
      profiles: ['all'],
      priority: 10,
      modelMap: { opus, sonnet, haiku, default: sonnet },
      stripBetaHeaders: true,
    });
  }

  const kimiToken = headerValue(headers, 'x-maxpool-kimi-token');
  if (kimiToken && !managedKinds.has('kimi') && !configTokens.has(kimiToken)) {
    // Fallback only — `cc all` always sends x-maxpool-kimi-model from the llm_config SSOT,
    // so this is what a bare/older client gets. Kept current deliberately: it read
    // 'kimi-k2.7' while the fleet had moved to k3.
    const model = headerValue(headers, 'x-maxpool-kimi-model') || 'kimi-k3';
    accountManager.upsertRuntimeAccount({
      name: 'kimi-fallback',
      type: 'provider',
      provider: 'kimi',
      authToken: kimiToken,
      upstream: trimTrailingSlash(headerValue(headers, 'x-maxpool-kimi-base-url') || 'https://api.kimi.com/coding'),
      authHeader: 'authorization',
      profiles: ['all'],
      priority: 20,
      model,
      stripBetaHeaders: true,
    });
  }
}

/**
 * Call `onFirst` once, the first time anything is flushed to the client (headers or
 * body). This is the moment a waiting client first sees life: Claude Code reports
 * "Waiting for API response" when nothing arrives for ~20s, so the request log carries
 * time-to-first-byte separately from the total duration. Pure observer: the wrapped
 * methods behave identically, and a throwing callback never affects the response.
 */
export function markFirstByte(res, onFirst) {
  let fired = false;
  const fire = () => { if (fired) return; fired = true; try { onFirst(); } catch { /* observer only */ } };
  for (const m of ['write', 'end', 'flushHeaders']) {
    const orig = res[m];
    if (typeof orig !== 'function') continue;
    res[m] = function (...args) {
      // end() with no body and write('') send no bytes of their own, but end() still
      // flushes the headers, so any call to these three means bytes are on the way.
      fire();
      return orig.apply(this, args);
    };
  }
}

function headerValue(headers, name) {
  const lname = name.toLowerCase();
  let value = headers[lname];
  // Backward compatibility: sessions launched before the teamclaude→maxpool
  // rename send x-teamclaude-* headers (a process's ANTHROPIC_CUSTOM_HEADERS is
  // fixed at launch). Fall back to the legacy name so already-running sessions
  // keep full routing/fallback without needing a restart.
  if ((value == null || value === '') && lname.startsWith('x-maxpool-')) {
    value = headers['x-teamclaude-' + lname.slice('x-maxpool-'.length)];
  }
  if (Array.isArray(value)) return value[0];
  return value ? String(value).trim() : '';
}

function trimTrailingSlash(value) {
  return String(value).replace(/\/+$/, '');
}

/** Compact, CONTENT-FREE shape of a request body, for diagnosing a provider 4xx.
 *  Carries no message text, tool input, or system prompt — only structure: which
 *  fields were sent and how large they were.
 *
 *  WHY (2026-09-09): z.ai answers a bad request with `[1210][Invalid API parameter,
 *  please check the documentation.]` and does NOT name the field. Two of those reached
 *  a session on 09-09 and nothing on disk could say which parameter was at fault —
 *  `config.logDir` writes the whole body, so it stays off, and the log line recorded
 *  only the provider's own unhelpful message. Probing z.ai showed 1210 is a FAMILY
 *  (`max_tokens` illegal is one member, each with its own text), so the field has to
 *  come from our side of the call.
 */
function describeBodyShape(buf) {
  try {
    const j = JSON.parse(buf.toString('utf8'));
    if (!j || typeof j !== 'object') return 'non-object body';
    const parts = [];
    parts.push(`bytes=${buf.length}`);
    parts.push(`keys=[${Object.keys(j).sort().join(',')}]`);
    if (j.model) parts.push(`model=${j.model}`);
    if (j.max_tokens !== undefined) parts.push(`max_tokens=${j.max_tokens}`);
    if (j.stream !== undefined) parts.push(`stream=${j.stream}`);
    if (j.thinking) parts.push(`thinking=${j.thinking.type}/${j.thinking.budget_tokens}`);
    if (j.system !== undefined) {
      parts.push(Array.isArray(j.system)
        ? `system=blocks(${j.system.length})`
        : `system=str(${String(j.system).length})`);
    }
    if (Array.isArray(j.tools)) parts.push(`tools=${j.tools.length}`);
    if (j.tool_choice) parts.push(`tool_choice=${j.tool_choice.type}`);
    let cacheMarks = 0, emptyBlocks = 0;
    if (Array.isArray(j.messages)) {
      const shapes = j.messages.map(m => {
        const c = m?.content;
        if (typeof c === 'string') { if (!c.length) emptyBlocks++; return `${m.role}:str(${c.length})`; }
        if (!Array.isArray(c)) return `${m.role}:?`;
        if (!c.length) emptyBlocks++;
        const types = {};
        for (const b of c) {
          const t = b?.type || '?';
          types[t] = (types[t] || 0) + 1;
          if (b?.cache_control) cacheMarks++;
          if (t === 'text' && !String(b.text || '').length) emptyBlocks++;
        }
        return `${m.role}:${Object.entries(types).map(([t, n]) => n > 1 ? `${t}x${n}` : t).join('+')}`;
      });
      parts.push(`msgs=${j.messages.length}`);
      // Only the tail: a long transcript's head is never the new thing that broke.
      parts.push(`tail=[${shapes.slice(-4).join(' ')}]`);
    }
    if (cacheMarks) parts.push(`cache_control=${cacheMarks}`);
    if (emptyBlocks) parts.push(`EMPTY_BLOCKS=${emptyBlocks}`);
    return parts.join(' ');
  } catch {
    return 'unparseable body';
  }
}

// THREAD GATE (2026-09-11). Runs AFTER routing has chosen, so it never influences the
// choice — it only decides what to say to the account that was picked. See
// src/thread-gate.js for why this replaces rebuilding the transcript.
const threadOwners = new ThreadOwners();
const THREAD_GATE_ENABLED = process.env.MAXPOOL_THREAD_GATE !== '0';

function rewriteBodyForAccount(body, account, { identity = false, client = null } = {}) {
  const needsProviderSanitize = account.type === 'provider';
  // Identity first, on the RAW string: splicing only the metadata.user_id value keeps
  // every other byte identical (a parse→serialize round-trip corrupts >2^53 integers
  // in tool results — red-team M1, 2026-11-07).
  if (identity && body.length && body.includes('"metadata"')) {
    const rewritten = rewriteMetadataUserIdRaw(body.toString(), account);
    if (rewritten != null && (!account.model && !account.modelMap && !needsProviderSanitize)) {
      return Buffer.from(rewritten);
    }
    if (rewritten != null) body = Buffer.from(rewritten);
  }
  if (!body.length || (!account.model && !account.modelMap && !needsProviderSanitize)) return body;

  try {
    const json = JSON.parse(body.toString());
    if (!json || typeof json !== 'object' || !json.model) return body;
    if (account.model || account.modelMap) json.model = mappedModel(json.model, account, client);
    if (needsProviderSanitize) sanitizeBlocksForProvider(json);
    return Buffer.from(JSON.stringify(json));
  } catch {
    return body;
  }
}

// Content-block types Anthropic's own client emits that a provider's validator rejects
// outright, taking the WHOLE request with it. Measured 2026-09-13 against z.ai: a body
// carrying one `tool_reference` block (Claude Code writes these into `tool_result` when
// ToolSearch loads a deferred tool) returns `[1210] Invalid API parameter` — the entire
// 5.5MB transcript refused over 12 blocks. Counterfactual on the owner's real failing
// session: identical body with ONLY these blocks rewritten to text returned 200 OK.
//
// It is not a size or token limit — z.ai has a distinct code for that (`[1261] Prompt
// too long`), and a 34KB body with the block fails while 5.5MB without it passes.
//
// We rewrite rather than drop: the block carries a tool NAME the conversation refers to,
// so replacing it with the equivalent sentence keeps the transcript truthful. Anthropic
// accounts are untouched — they understand the block natively.
const PROVIDER_UNSUPPORTED_BLOCKS = new Set(['tool_reference']);

function sanitizeBlocksForProvider(json) {
  const messages = json?.messages;
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      // The blocks live INSIDE tool_result content, not at the message top level.
      if (!block || typeof block !== 'object' || !Array.isArray(block.content)) continue;
      for (let i = 0; i < block.content.length; i++) {
        const inner = block.content[i];
        if (!inner || typeof inner !== 'object') continue;
        if (!PROVIDER_UNSUPPORTED_BLOCKS.has(inner.type)) continue;
        block.content[i] = { type: 'text', text: `Tool loaded: ${inner.tool_name || 'unknown'}` };
      }
    }
  }
}

const SERVED_ROUTE_PROVIDERS = new Set(['codex', 'zai', 'kimi']);
const SERVED_PROVIDER_HEADER = 'x-maxpool-served-provider';
const SERVED_MODEL_HEADER = 'x-maxpool-served-model';

/** The model id this pool sends upstream for a provider row — the same mapping the body
 *  rewrite applies. Null when the row has no mapping (the client's name passes through). */
function servedModelFor(account, requestedModel, client) {
  if (account.model) return account.model;
  if (account.modelMap && requestedModel) return mappedModel(requestedModel, account, client);
  return null;
}

function mappedModel(originalModel, account, client) {
  if (account.model) return account.model;
  // Z Code names real GLM models; the map is for Claude names.
  if (client === 'zcode' && account.provider === 'zai' && isGlmModel(originalModel)) return originalModel;
  const map = account.modelMap || {};
  const model = String(originalModel || '').toLowerCase();
  if (model.includes('haiku')) return map.haiku || map.default || originalModel;
  if (model.includes('opus')) return map.opus || map.default || originalModel;
  if (model.includes('sonnet')) return map.sonnet || map.default || originalModel;
  return map.default || originalModel;
}

/**
 * Stream an SSE response to the client, parsing usage data along the way.
 */
/**
 * Backstop reaper for a single request: force-abort it if it makes ZERO client-write
 * progress for idleMs. IDLE-keyed via res.socket.bytesWritten (a legit streaming HOLD
 * heartbeats → bytesWritten advances → never trips; only a genuinely stuck request
 * with no writes is reaped). res.destroy() routes into the normal onClose→finally
 * cleanup so the account lease + onRequestEnd release — never a direct releaseAccount
 * (which has no idempotency guard). Clock/timer injectable for tests. Returns the
 * interval handle (caller clearInterval()s it in the request's finally).
 */
function startIdleRequestReaper(res, reqId, idleMs, { now = Date.now, setIntervalFn = setInterval, getRequestInfo = null } = {}) {
  let lastBytes = res.socket?.bytesWritten ?? 0;
  let lastProgressAt = now();
  const timer = setIntervalFn(() => {
    // Count only REAL progress. `bytesWritten` includes maxpool's OWN queue keepalive,
    // which pings every 10s — so a request stuck forever kept resetting this watchdog with
    // our own noise and could never be reaped. Observed 2026-07-29: 50 requests pinned
    // "in-flight" on one account for up to 6.7h, serving zero, which distorted the load
    // balancer into avoiding a healthy account. A held request is progressing only if the
    // UPSTREAM produced something; heartbeat bytes prove nothing.
    // A QUEUE-HELD request is exempt. It has ALREADY released its account lease before
    // queueing, so reaping it frees no capacity — the thing this reaper exists to protect.
    // Its wait is bounded by its own queue ticket deadline instead. Reaping it here was
    // the blocker that made a longer hold window inert: the window can be hours, but the
    // socket was destroyed at 20 minutes with no error frame, just a reset.
    // (The 2026-07-29 case this reaper caught — 50 requests pinned on one account for 6.7h
    // — were IN-FLIGHT holding leases, not queue-held, so they are still reaped below.)
    if (getRequestInfo?.()?.queueHeartbeatActive) { lastProgressAt = now(); return; }
    const bytes = res.socket?.bytesWritten ?? lastBytes;
    if (bytes !== lastBytes) { lastBytes = bytes; lastProgressAt = now(); return; }
    // R2-1: a non-streaming request with a deadline is bounded by that deadline (504 at
    // deadlineAt); never cut it before deadline + grace. Never SHORTENS the ceiling.
    const info = getRequestInfo?.();
    if (info && !info.stream && info.deadlineAt != null && now() < info.deadlineAt + DEADLINE_REAP_GRACE_MS) return;
    if (now() - lastProgressAt >= idleMs && !res.writableEnded && !res.destroyed) {
      console.error(`[Maxpool] Request ${reqId} — no write progress for ${Math.round(idleMs / 1000)}s (backstop reaper); force-aborting a stuck request to free its account slot`);
      res.destroy();
    }
  }, Math.min(60_000, idleMs));
  timer.unref?.();
  return timer;
}


/** Rewrite a non-streaming JSON body's `model` back to the CLIENT'S requested model.
 *  Twin of the SSE model-echo normalization in streamResponse: provider upstreams
 *  (z.ai/GLM, Kimi) echo their own id, Claude Code persists it, and a resumed session
 *  then prints "Session model glm-5.3 could not be restored". The streaming half
 *  shipped in v1.19.1; this covers the buffered path, which is where the remaining
 *  5,719 contaminated turns came from (measured 2026-09-02). No-op when the ids
 *  already match, when the body is not JSON, or when no client model is known. */
function normalizeModelEcho(buf, clientModel) {
  if (!clientModel || !buf?.length) return buf;
  try {
    const json = JSON.parse(buf.toString('utf8'));
    if (!json || typeof json !== 'object' || typeof json.model !== 'string') return buf;
    if (json.model === clientModel) return buf;
    json.model = clientModel;
    return Buffer.from(JSON.stringify(json), 'utf8');
  } catch {
    return buf;  // non-JSON (or truncated) body — forward untouched
  }
}

function concatUint8(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
function totalLen(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  return n;
}

async function streamResponse(webStream, res, status, responseHeaders, accountIndex, accountManager, streamLog, requestInfo = {}, idleMs = STREAM_IDLE_MS, scrubber = null, discardedPrefix = {}, attemptSeq = null) {
  const reader = webStream.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let committed = res.headersSent;
  // SERVED ROUTE IN-BAND (2026-11-26): when a keep-alive already committed the headers
  // (a slow provider first byte past the stream-forward grace), the served-route headers
  // can no longer be sent. Carry them in one keep-alive-shaped ping instead, before the
  // first real byte; clients already ignore pings, and a relaying pool reads it.
  // The served ACCOUNT rides the same ping for a linked pool's request (per-person link
  // protocol): after a failover behind committed headers, the header names the wrong one.
  let servedRoutePing = null;
  if (committed) {
    const served = {};
    if (responseHeaders?.[SERVED_PROVIDER_HEADER] && responseHeaders?.[SERVED_MODEL_HEADER]) {
      served.provider = responseHeaders[SERVED_PROVIDER_HEADER];
      served.model = responseHeaders[SERVED_MODEL_HEADER];
    }
    if (responseHeaders?.[SERVED_ACCOUNT_HEADER]) {
      try { served.account = decodeURIComponent(responseHeaders[SERVED_ACCOUNT_HEADER]); } catch { /* malformed — say nothing */ }
    }
    if (Object.keys(served).length) servedRoutePing = `event: ping\ndata: ${JSON.stringify({ type: 'ping', maxpool_served: served })}\n\n`;
  }
  let readFailed = false;


  // The queue/keep-alive heartbeat keeps running until the FIRST REAL BYTE goes to the
  // client (review r2 D): until then the client has only pings, so a failure between
  // upstream headers and the first body chunk can still fail over (clientHasRealBytes
  // stays false) and the client's idle watchdog stays fed. realWrite stops it right
  // before the first real write, so no ping can land between live SSE events (Bug A).
  // B9: a SCRUBBED provider stream drops every thinking event, so a long GLM think leaves the client
  // (and a linked Mac's idle timer) with nothing for tens of seconds — Claude Code reads that as a
  // dead stream. Once the first real byte is out, and only while a scrubber is active, keep a
  // keep-alive ping flowing. Safe mid-stream: the scrubber hands realWrite WHOLE events only
  // (provider-thinking-scrub.js push/event), so a ping can only land between events. Never armed
  // before the first real write (the model-echo/refusal holds `continue` ahead of realWrite, and a
  // ping before writeHead would commit default headers).
  let scrubPingTimer = null;
  let scrubPingStopped = false;
  const armScrubPing = () => {
    if (!scrubber || scrubPingTimer || scrubPingStopped || res.destroyed) return;
    const ms = Math.max(100, Number(process.env.MAXPOOL_SCRUB_PING_MS) || 3000);
    scrubPingTimer = setInterval(() => {
      if (res.destroyed || res.writableEnded) return;
      try { res.write('event: ping\ndata: {"type":"ping"}\n\n'); } catch { /* client gone */ }
    }, ms);
    scrubPingTimer.unref?.();
  };
  let ppBooked = false;
  // BOOKING PARITY WITH THE LINK PATH (2026-12-11): the first chunk forwarded is not
  // always the answer. An upstream can send keep-alive pings and then close, or end with
  // nothing but an error frame; such a turn is relayed byte for byte and books nothing on
  // the link path (scanLinkChunk), and must book nothing here either. Only what is written
  // to the client is read (a scrubbed stream through the scrubber's whole events); the
  // bytes themselves, the keep-alives and every flush above are untouched. A plain body's
  // first write is its first deliverable byte, as before.
  const sseStream = /text\/event-stream/i.test(responseHeaders?.['content-type'] || '');
  const answerScan = { buf: '', payload: false, account: null, decoder: new TextDecoder() };
  // True while what is on its way to the client is only the empty startup events: from
  // the moment the hold is armed until a chunk with real content is written. The error
  // wording asks one question, did the reply begin, and these events do not begin it.
  let onlyStartupSoFar = false;
  const carriesAnswer = (chunk) => {
    if (!sseStream) return true;
    scanAnswerChunk(answerScan, typeof chunk === 'string' ? chunk : answerScan.decoder.decode(chunk, { stream: true }), true);
    return answerScan.payload;
  };
  const realWrite = (chunk) => {
    if (requestInfo.queueHeartbeatActive) clearQueueHeartbeat(requestInfo);
    // What the client has really been shown, for the one question the error wording asks:
    // did the reply begin? An event scan counts the empty startup events as payload, so
    // the writes that carry only those are named here instead.
    if (onlyStartupSoFar && !isEmptyThinkingPrefix(chunk, { phase: 'start' })) onlyStartupSoFar = false;
    if (status < 300 && !onlyStartupSoFar && carriesAnswer(chunk)) {
      requestInfo._answerDeliveredAt = attemptSeq;
    }
    // PER-PERSON booking at the first deliverable payload of THIS attempt's answer (never
    // on headers, never on a ping, never on an error frame alone): the claim, last use,
    // return home and served line.
    if (!ppBooked && status < 300 && carriesAnswer(chunk)) {
      ppBooked = true;
      const pending = requestInfo._ppPending;
      if (pending?.account && pending.account.index === accountIndex) accountManager.commitPerPersonServed?.(requestInfo, pending.account);
    }
    const ok = res.write(chunk);
    armScrubPing();
    return ok;
  };

  // Client left mid-stream: the caller drops its disconnect-abort once headers
  // arrive, and the loop below only checks res.destroyed AFTER a read resolves — so
  // a BLOCKED read() would never notice. Cancel the reader on 'close' to unblock it
  // (resolves the pending read as done) → the loop breaks → the lease frees instead
  // of leaking until the (maybe never) upstream close.
  const onClose = () => { reader.cancel().catch(() => {}); };
  res.once('close', onClose);

  // MODEL ECHO NORMALIZATION state (rationale at the write site).
  let modelEchoPending = true;
  let modelEchoBuffer = null;
  let modelEchoHoldStart = null;   // r4: the echo cap counts from the FIRST held byte, not stream start

  // SAFEGUARD-REFUSAL REROUTE (2026-09-14). Anthropic's server-side classifier can
  // terminate a turn with HTTP 200 + `stop_reason:"refusal"` + stop_details.category
  // (reasoning_extraction / cyber / bio / frontier_llm) and usage 0/0 — no model output
  // is produced, and the CLI renders "API Error: … safeguards flagged this message",
  // killing the turn. Every Anthropic account shares that classifier, so account
  // failover cannot help; only a PROVIDER hop escapes it.
  //
  // Because usage is 0/0 the client has seen no model text, so the turn is safely
  // retryable — but only while nothing has been WRITTEN yet. This rides the model-echo
  // hold above: we keep buffering until a DECISIVE event (real content → flush and
  // stream normally; refusal → throw REFUSAL_RETRY so the caller re-dispatches on a
  // provider). `ping` is not decisive. Fail-open on either cap, exactly as the
  // model-echo hold does — a missed reroute is a bad turn, a stall is a dead session.
  // Task: work/tooling/**/task-2026-09-14-maxpool-reroute-anthropic-refusals-to-provider
  let refusalRerouting = false;
  const refusalWatch = requestInfo?._refusalRerouteEligible === true;
  let refusalHoldBuffer = refusalWatch ? [] : null;
  let holdByteAt = null;   // r4/r5: when the FIRST byte entered the (refusal or echo) hold — ONE 30s budget from there
  const thinkingPrefix = { phase: 'start' };
  let thinkingChunks = null;
  let thinkingBytes = 0;
  let thinkingDeadline;
  const releaseThinking = (tail) => {
    const chunks = thinkingChunks;
    thinkingChunks = null;
    if (tail) chunks.push(tail);
    return concatUint8(chunks);
  };
  let pendingRead;
  let idleTimer;
  let eof = false;

  try {
    while (!eof) {
      // Idle guard: a half-open upstream (headers, then silence, never closes) would
      // block reader.read() forever → the whole request handler hangs → neither the
      // lease nor onRequestEnd is released (the "106 phantom active" leak). Bound each
      // read by a per-chunk idle timeout, RESET every chunk so a healthy slow stream
      // is never cut; on a real stall, UPSTREAM_IDLE → the caller frees the lease and
      // ends the client SSE cleanly (isTransient → sendErrorResponse).
      if (!pendingRead) {
        const idle = new Promise((_, reject) => {
          idleTimer = setTimeout(
            () => reject(Object.assign(new Error('upstream idle timeout'), { code: 'UPSTREAM_IDLE' })),
            idleMs,
          );
          idleTimer.unref?.();
        });
        pendingRead = Promise.race([reader.read(), idle]).finally(() => clearTimeout(idleTimer));
        pendingRead.catch(() => {}); // a rejection can arrive while a deadline flush is writing
      }
      let result;
      if (thinkingChunks) {
        // Flush on the prefix deadline, not the next upstream byte. Keep the same
        // outstanding read and its original idle timer when the flush wins the race.
        const remaining = thinkingDeadline - globalThis.performance.now();
        if (remaining > 0) {
          let prefixTimer;
          try {
            result = await Promise.race([pendingRead, new Promise(resolve => {
              prefixTimer = setTimeout(resolve, remaining);
            })]);
          } catch (err) {
            if (globalThis.performance.now() < thinkingDeadline) throw err;
            // Commit the expired hold before consuming this already-failed read.
          } finally {
            clearTimeout(prefixTimer);
          }
        }
      } else {
        result = await pendingRead;
      }
      if (result) pendingRead = null;
      if (res.destroyed || res.writableEnded) break;
      eof = result?.done === true;
      let value = result?.value;
      if (!value) {
        if (!thinkingChunks) break;
        value = releaseThinking();
      } else if (thinkingChunks) {
        thinkingBytes += value.byteLength;
        if (thinkingBytes < EMPTY_THINKING_MAX_BYTES && globalThis.performance.now() < thinkingDeadline
            && isEmptyThinkingPrefix(value, thinkingPrefix)) {
          thinkingChunks.push(value);
          continue;
        }
        value = releaseThinking(value);
      }

      // SAFEGUARD-REFUSAL HOLD (see the state block above). Runs BEFORE writeHead so a
      // rerouted turn leaves the client socket completely untouched — the caller can
      // then re-dispatch onto a provider as if the Anthropic attempt never happened.
      if (refusalHoldBuffer) {
        if (holdByteAt == null) {
          holdByteAt = Date.now();
          thinkingDeadline = globalThis.performance.now() + EMPTY_THINKING_MAX_MS;
        }
        refusalHoldBuffer.push(value);
        const held = decoder.decode(concatUint8(refusalHoldBuffer));
        const verdict = classifyHeldStreamPrefix(held);
        if (verdict.decision === 'refusal') {
          throw Object.assign(
            new Error(`anthropic safeguard refusal (${verdict.category || 'unknown'})`),
            { code: 'REFUSAL_RETRY', refusalCategory: verdict.category || 'unknown' },
          );
        }
        if (verdict.decision === 'hold'
            && totalLen(refusalHoldBuffer) <= REFUSAL_HOLD_MAX_BYTES
            && holdByteAt != null && Date.now() - holdByteAt <= REFUSAL_HOLD_MAX_MS) {   // r5: ONE 30s budget from the first held byte
          continue; // nothing decisive yet — keep holding, write nothing
        }
        // Decisive content, or either cap hit → fail open: release the held bytes as
        // this chunk and never hold again on this stream. The echo hold (below) inherits
        // when the FIRST byte was held, so the two stacked holds share ONE 30s budget.
        value = concatUint8(refusalHoldBuffer);
        refusalHoldBuffer = null;
        modelEchoHoldStart = holdByteAt;
        if (verdict.decision === 'content' && requestInfo._emptyThinkingReplaySafe
            && !requestInfo._emptyThinkingHoldUsed && status >= 200 && status < 300 && sseStream
            && value.byteLength < EMPTY_THINKING_MAX_BYTES && globalThis.performance.now() < thinkingDeadline
            && !clientHasRealBytes(res, requestInfo) && isEmptyThinkingPrefix(value, thinkingPrefix)) {
          requestInfo._emptyThinkingHoldUsed = true;
          onlyStartupSoFar = true;
          thinkingChunks = [value];
          thinkingBytes = value.byteLength;
          continue;
        }
      }

      if (!committed) {
        res.writeHead(status, responseHeaders);
        committed = true;
      }
      if (servedRoutePing) {
        try { res.write(servedRoutePing); } catch { /* peer gone — nothing to tell */ }
        servedRoutePing = null;
      }

      // MODEL ECHO NORMALIZATION (2026-08-31): provider upstreams echo their own model
      // id ("glm-5.3", kimi-*) in message_start, and Claude Code persists that id into
      // the session transcript — on resume the id fails model-family resolution and the
      // session prints "Session model ... could not be restored (not a model this
      // version of Claude Code recognizes)" (278 sessions affected, measured).
      // Rewrite the model field back to the CLIENT'S requested model (requestInfo.model,
      // captured before the per-account rewrite) inside the first complete SSE event
      // carrying a "model" key; afterwards chunks pass through untouched. ReadableStream
      // chunks are Uint8Array — Buffer.concat/toString would yield comma-joined byte
      // numbers (caught by the normalization tests), so hold an array of chunks and
      // concat with decoder-safe helpers.
      let out = value;
      if (requestInfo?.model && modelEchoPending) {
        modelEchoHoldStart ??= Date.now();
        modelEchoBuffer = modelEchoBuffer ? [...modelEchoBuffer, value] : [value];
        const s = decoder.decode(concatUint8(modelEchoBuffer));
        if (s.includes('"model"') && s.includes('\n\n')) {
          if (!requestInfo._routeModel) requestInfo._routeModel = /"model"\s*:\s*"([^"]+)"/.exec(s)?.[1];
          // \s* — providers serialize SSE JSON with spaces ("model": "glm-5.3"),
          // Anthropic compact ("model":"…"). The tight form shipped 2026-08-31 and never
          // matched a single real z.ai byte (all 1,546 glm rows in this very session
          // leaked through it; fixture JSON was hand-written compact, so tests stayed
          // green while production leaked. 2026-09-23.
          const normalized = s.replace(
            /("model"\s*:\s*")[^"]+(")/,
            `$1${requestInfo.model.replace(/["\\]/g, '\\$&')}$2`,
          );
          out = Buffer.from(normalized, 'utf8');
          modelEchoBuffer = null;
          modelEchoPending = false;
        } else if (totalLen(modelEchoBuffer) > 64 * 1024) {
          // Pathological upstream: 64KB with no complete model-bearing event. Flush
          // verbatim — the warning is the worst outcome of a missed rewrite.
          out = Buffer.from(concatUint8(modelEchoBuffer));
          modelEchoBuffer = null;
          modelEchoPending = false;
        } else if (modelEchoHoldStart != null && Date.now() - modelEchoHoldStart > REFUSAL_HOLD_MAX_MS) {
          // Same fail-open cap as the refusal hold (review r3 R3-4), anchored at the
          // first held byte (r4): a split model-bearing event arriving >30s after stream
          // START must still be rewritten, not released verbatim to leak the provider id.
          // trickles events without ever emitting a model-bearing one must not hold the
          // stream forever — release the held bytes verbatim (a missed rewrite warning
          // beats a dead session) so the idle guard and abort paths can act.
          out = Buffer.from(concatUint8(modelEchoBuffer));
          modelEchoBuffer = null;
          modelEchoPending = false;
        } else {
          continue; // hold until the model-bearing event is complete
        }
      }

      // Forward chunk immediately. Decode ONCE (B1, build review 2026-11-06): a second
      // decode({stream:true}) on this shared TextDecoder flushes a pending partial UTF-8
      // sequence as U+FFFD — the usage/streamLog lane garbled in BOTH flag states. The
      // single decoded text feeds the scrubber (client lane) and the accounting lane.
      const chunkText = decoder.decode(out, { stream: true });
      const writeText = scrubber ? scrubber.push(chunkText) : null;
      const ok = scrubber ? (writeText ? realWrite(writeText) : true) : realWrite(out);

      const text = chunkText;

      // Capture for logging
      if (streamLog) streamLog.push(text);

      // Parse SSE events for usage tracking
      sseBuffer += text;
      const events = sseBuffer.split('\n\n');
      sseBuffer = events.pop(); // keep incomplete event

      for (const event of events) {
        parseSSEEvent(event, accountIndex, accountManager, requestInfo);
      }

      // Handle backpressure — bail out if the client disconnects OR goes silently
      // half-open. A vanished peer (laptop sleep / Wi-Fi drop / lost TCP FIN) leaves
      // the send buffer full so this branch is entered, but sends no FIN ('close'
      // never fires) and never ACKs ('drain' never fires) — so a bare await here
      // hangs FOREVER, pinning the account lease and never firing onRequestEnd (the
      // phantom-"N active" leak). Bound it: if the client can't drain a small SSE
      // chunk within CLIENT_DRAIN_MS it's gone → break (same disposition as a
      // destroyed socket: the finally runs reader.cancel()+res.end(), the lease
      // frees with success:true, onRequestEnd fires). A legit slow client drains
      // each episode well within this window; the timer is per-episode, never summed.
      if (!ok) {
        let drainTimer, onDrain, onClose2;
        const settled = new Promise(resolve => {
          onDrain = () => resolve(true);
          onClose2 = () => resolve(true);
          res.once('drain', onDrain);
          res.once('close', onClose2);
          // Bound the wait by the drain cap, but never longer than this stream's
          // idle bound (keeps it injectable for tests; prod = min(300s, 60s) = 60s).
          drainTimer = setTimeout(() => resolve(false), Math.min(idleMs, CLIENT_DRAIN_MS));
          drainTimer.unref?.();
        });
        let drained;
        try {
          drained = await settled;
        } finally {
          clearTimeout(drainTimer);
          res.off('drain', onDrain);
          res.off('close', onClose2);
        }
        if (!drained || res.destroyed) break; // client gone/stalled → stop, clean up in finally
      }
    }

    // Parse any remaining buffer
    if (sseBuffer.trim()) {
      parseSSEEvent(sseBuffer, accountIndex, accountManager, requestInfo);
    }
  } catch (err) {
    readFailed = true;
    if (err?.code === 'REFUSAL_RETRY') refusalRerouting = true;
    throw err;
  } finally {
    clearTimeout(idleTimer);
    if (thinkingChunks) {
      // The discarded attempt consumed upstream capacity, but never owned a reply,
      // protected a thinking session, or served the client.
      const usage = discardedPrefix.usage = {};
      if (thinkingPrefix.usage) noteCapacityUsage(usage, thinkingPrefix.usage, false);
    }
    // B9: stop the keep-alive before anything else in the teardown, and never re-arm it.
    scrubPingStopped = true;
    if (scrubPingTimer) { clearInterval(scrubPingTimer); scrubPingTimer = null; }
    // SAFEGUARD-REFUSAL HOLD last-resort flush. A stream can end while the hold is
    // still undecided — a `usage`-only stream (message_delta with no content blocks
    // and no message_stop) reaches `done` having never produced a decisive event, and
    // an upstream that DIES mid-flight throws with bytes still held. Both must still
    // deliver and account for what arrived; only the refusal reroute discards, because
    // that turn is being re-run on another account and its usage will be counted there.
    // Caught by server.test.js "streaming response is not committed until first upstream
    // chunk" and capacity-integration H4 on the first full-suite run — the held bytes
    // were being dropped, truncating good responses and losing delivered tokens.
    if (refusalHoldBuffer) {
      const heldChunks = refusalHoldBuffer;
      refusalHoldBuffer = null;
      if (!refusalRerouting) {
        const held = Buffer.from(concatUint8(heldChunks));
        const heldText = held.toString('utf8');
        // Account for delivered tokens even when the write is impossible (dead socket):
        // capacity is about what the UPSTREAM produced, not what the client received.
        if (streamLog) streamLog.push(heldText);
        sseBuffer += heldText;
        for (const ev of sseBuffer.split('\n\n')) {
          if (ev.trim()) parseSSEEvent(ev, accountIndex, accountManager, requestInfo);
        }
        sseBuffer = '';
        if (!readFailed && !res.destroyed) {
          try {
            if (!committed && !res.headersSent) { res.writeHead(status, responseHeaders); committed = true; }
            realWrite(held);
          } catch { /* client already gone */ }
        }
      }
    }
    // MODEL ECHO NORMALIZATION last-resort flush: the read loop can exit via done,
    // error, or client disconnect while chunks are still HELD for the rewrite.
    // Whatever the exit path, deliver the held bytes and accrue their usage — a
    // mid-flight death must not swallow delivered tokens (H4) nor truncate the
    // body (empty '' responses, C1).
    if (modelEchoBuffer) {
      const held = Buffer.from(concatUint8(modelEchoBuffer));
      modelEchoBuffer = null;
      try {
        if (!readFailed && !res.destroyed) realWrite(held);
      } catch { /* client already gone */ }
      const heldText = held.toString('utf8');
      if (streamLog) streamLog.push(heldText);
      sseBuffer += heldText;
      for (const ev of sseBuffer.split('\n\n')) {
        if (ev.trim()) parseSSEEvent(ev, accountIndex, accountManager, requestInfo);
      }
      sseBuffer = '';
    }
    res.off('close', onClose);
    // Cancel upstream reader to stop consuming data nobody needs
    reader.cancel().catch(() => {});
    if (!readFailed) {
      clearQueueHeartbeat(requestInfo);   // finishing: no pings after this point
      if (!committed && !res.headersSent) res.writeHead(status, responseHeaders);
      // Truncation sentinel FIRST (before end()) — a write after end() throws and
      // would be swallowed, silently producing the truncated stream this guards.
      // Fires ONLY on a genuinely truncated stream: a non-empty residual SSE buffer
      // means the upstream died mid-event (an event without its '\n\n' terminator).
      // Complete-event streams without a terminal message_stop (z.ai compat shape,
      // test fixtures) end with an EMPTY residual and pass through unchanged.
      const truncatedMidEvent = Boolean(sseBuffer.trim());
      // Scrubber tail flush (an SSE event without its trailing '\n\n' is still buffered
      // inside the scrubber). Runs BEFORE the sentinel so the error frame is always the
      // last thing the client sees; skipped when the sentinel fires — the scrubber tail is
      // then the same half-event the sentinel reports, and emitting it would hand the
      // client a corrupt frame ahead of the error.
      if (scrubber && !truncatedMidEvent && !res.destroyed && !res.writableEnded) {
        const tail = scrubber.flush();
        if (tail) { try { realWrite(tail); } catch { /* client gone */ } }
      }
      if ((committed || res.headersSent) && truncatedMidEvent && !res.destroyed && !res.writableEnded) {
        try {
          realWrite(`event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: 'Upstream closed the stream before the response completed. Retry the message.' },
          })}\n\n`);
        } catch { /* client already gone */ }
      }
      if (!res.writableEnded) res.end();
    }
  }
}

/** Running-max the cache counters of one usage object into the request's capacity book.
 *  Capacity tokens = input + cache_read + cache_creation + output (every token the
 *  provider processed), the same definition for Anthropic and z.ai. */
function noteCapacityCache(requestInfo, usage) {
  requestInfo._capacityCacheRead = Math.max(requestInfo._capacityCacheRead || 0, usage?.cache_read_input_tokens || 0);
  requestInfo._capacityCacheCreation = Math.max(requestInfo._capacityCacheCreation || 0, usage?.cache_creation_input_tokens || 0);
}

/** Pure: the usage object one parsed SSE event carries — message_start's
 *  `message.usage` or message_delta's `usage` — else null. No side effects. */
function usageFromSseData(data) {
  if (data?.type === 'message_start' && data.message?.usage) return data.message.usage;
  if (data?.type === 'message_delta' && data.usage) return data.usage;
  return null;
}

/** Running-max one event's usage into the request's capacity figures. Output only from
 *  message_delta (Anthropic's interim delta usage is CUMULATIVE — M3). Providers differ
 *  in WHICH event carries the cache/input counters (z.ai: all of them on message_delta,
 *  message_start is zeros — captured 2026-11-06, pinned by test/capacity-seam.test.js +
 *  test/fixtures/zai-sse-usage.txt), so input/cache are a running max over BOTH events. */
function noteCapacityUsage(requestInfo, usage, withOutput) {
  requestInfo._capacityInput = Math.max(requestInfo._capacityInput || 0, usage?.input_tokens || 0);
  if (withOutput) requestInfo._capacityOutput = Math.max(requestInfo._capacityOutput || 0, usage?.output_tokens || 0);
  noteCapacityCache(requestInfo, usage);
  noteRoutingUsage(requestInfo._service, requestInfo);
}

/** Pure: the usage object at the END of a JSON message body, from its tail (the body
 *  may be cut at the front). Finds the last `"usage":{…}` and parses that object. */
function usageFromBodyTail(text) {
  const at = String(text || '').lastIndexOf('"usage"');
  if (at < 0) return null;
  const open = text.indexOf('{', at);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(open, i + 1)); } catch { return null; }
    }
  }
  return null;
}

/** LINK USAGE TAP: read the usage a linked pool relays (it is the SERVING pool and books
 *  the tokens itself), into this request's capacity figures ONLY — never a ledger,
 *  usage or caller booking. Streaming: SSE events split across chunks are re-joined.
 *  Non-streaming: keeps the last 64 KB, parsed when called with null at stream end. */
function tapLinkUsage(chunk, requestInfo) {
  if (requestInfo.isCountTokens) return;
  if (!requestInfo.stream) {
    if (chunk) {
      const text = Buffer.from(chunk).toString();
      // The reply id leads a non-streaming message body; keep only the head to find it.
      if (requestInfo._linkMessageId === undefined) {
        requestInfo._linkHead = ((requestInfo._linkHead || '') + text).slice(0, 4096);
        const m = /^\s*\{[^{}]*?"id"\s*:\s*"([^"\\]{1,300})"/.exec(requestInfo._linkHead);
        if (m) { requestInfo._linkMessageId = m[1]; delete requestInfo._linkHead; }
      }
      if (requestInfo._service) {
        requestInfo._linkedEnvelope ??= new LinkedMessageEnvelope();
        requestInfo._linkedEnvelope.push(text);
      }
      requestInfo._tapBuf = ((requestInfo._tapBuf || '') + text).slice(-64 * 1024);
      return;
    }
    if (requestInfo._linkedEnvelope) {
      noteMessageBody(requestInfo, requestInfo._linkedEnvelope.message());
      delete requestInfo._linkedEnvelope;
    }
    const u = usageFromBodyTail(requestInfo._tapBuf);
    requestInfo._tapBuf = '';
    if (u) noteCapacityUsage(requestInfo, u, true);
    return;
  }
  if (!chunk) return;
  const parts = ((requestInfo._tapBuf || '') + Buffer.from(chunk).toString()).split('\n\n');
  requestInfo._tapBuf = parts.pop().slice(-64 * 1024);
  for (const event of parts) {
    const dataLine = event.split('\n').find(l => l.startsWith('data: '));
    if (!dataLine) continue;
    let data;
    try { data = JSON.parse(dataLine.slice(6)); } catch { continue; }
    noteMessageEvent(requestInfo, data);
    if (data?.type === 'message_start' && typeof data.message?.id === 'string') requestInfo._linkMessageId ??= data.message.id;
    if (data?.type === 'ping' && data.maxpool_served && typeof data.maxpool_served === 'object' && typeof data.maxpool_served.provider === 'string') requestInfo._linkServed ??= data.maxpool_served;
    const u = usageFromSseData(data);
    if (u) noteCapacityUsage(requestInfo, u, data.type === 'message_delta');
  }
}

/** Record a threaded reply's id against the account serving THIS attempt (armed at the
 *  gate) and the chat it belongs to. Recorded as the id is read, not when the request ends:
 *  the client sends its next turn as soon as it reads message_stop, which can be before the
 *  upstream closes the stream. */
function captureThreadReply(requestInfo, id) {
  if (requestInfo?._threadAccount) threadOwners.noteThreadId(id, requestInfo._threadAccount, requestInfo.conversationHash);
}

function parseSSEEvent(event, accountIndex, accountManager, requestInfo = {}) {
  const dataLine = event.split('\n').find(l => l.startsWith('data:'));
  if (!dataLine) return;

  try {
    const data = JSON.parse(dataLine.slice(5));
    noteMessageEvent(requestInfo, data);
    // THREAD OWNERSHIP: message_start carries the reply's own id — the id the client
    // will continue from (previous_message_id). Capture it on the SERVING account so
    // the gate can judge the next continue by thread identity instead of by terminal.
    if (data?.type === 'message_start' && typeof data.message?.id === 'string') {
      captureThreadReply(requestInfo, data.message.id);
      requestInfo._routeMessageId = data.message.id;
      requestInfo._routeModel ||= data.message.model;
    }
    if (data?.type === 'message_stop') {
      accountManager.rememberMessageRoute?.(requestInfo._routeMessageId, requestInfo._routeProvider, requestInfo._routeModel);
    }
    // CAPACITY LEDGER (2026-08-22): stream-level usage feeds the per-cycle ledger.
    // M3: Anthropic interim message_delta usage is CUMULATIVE — add-semantics inflates
    // output on long generations. Track a per-stream RUNNING MAX, accrue once at end.
    // M4: count_tokens responses are prompt-size echoes, not delivered work — skip.
    // Per-account / per-caller totals are booked ONCE per request at the terminal
    // release, off the running-max capacity book (finding 3, 2026-11-17) — booking
    // here would double-count hops and re-add cumulative deltas.
    const usage = requestInfo.isCountTokens ? null : usageFromSseData(data);
    if (usage) {
      noteCapacityUsage(requestInfo, usage, data.type === 'message_delta');
    }
    if (sseEventContainsThinking(data)) {
      accountManager.markSessionThinkingProtected?.(requestInfo.sessionKey, requestInfo.model);
    }
  } catch {
    // not valid JSON, skip
  }
}

function sseEventContainsThinking(data) {
  return data?.content_block?.type === 'thinking'
    || data?.content_block?.type === 'redacted_thinking'
    || data?.delta?.type === 'signature_delta';
}

// SAFEGUARD-REFUSAL REROUTE — classify the held stream prefix (see streamResponse).
// Decisive events, on the first COMPLETE SSE event boundary:
//   - `stop_reason:"refusal"` (+ optional stop_details.category)  → { decision: 'refusal', category }
//   - any content_block_start/content_block_delta                  → { decision: 'content' }
//   - message_stop without a prior refusal                         → { decision: 'content' } (normal end)
// Non-decisive: message_start, ping, partial/binary garbage → { decision: 'hold' }.
// Works on the RAW prefix (not parsed events) so it can run per-chunk; a refusal
// `message_delta` always lands after `message_start` and before any content, and no
// provider-echo variant matters here because the hold is only armed on Anthropic
// accounts (requestInfo._refusalRerouteEligible).
function classifyHeldStreamPrefix(prefix) {
  for (const event of prefix.split('\n\n')) {
    const dataLine = event.split('\n').find(l => l.startsWith('data: '));
    if (!dataLine) continue; // ping/comment — not decisive
    let data;
    try { data = JSON.parse(dataLine.slice(6)); } catch { continue; }
    if (data?.delta?.stop_reason === 'refusal'
        || (data?.type === 'message' && data?.stop_reason === 'refusal')) {
      return { decision: 'refusal', category: data?.stop_details?.category || data?.delta?.stop_details?.category };
    }
    if (data?.type === 'content_block_start' || data?.type === 'content_block_delta') {
      return { decision: 'content' };
    }
    if (data?.type === 'message_stop') {
      // Terminal without refusal and without content blocks (usage-only edge) — release.
      return { decision: 'content' };
    }
  }
  return { decision: 'hold' };
}

const EMPTY_THINKING_MAX_BYTES = 64 * 1024;
const EMPTY_THINKING_MAX_MS = 20_000;
const STATELESS_CLAUDE_KEYS = [
  'model', 'stream', 'messages', 'max_tokens', 'system', 'metadata', 'diagnostics',
  'temperature', 'top_p', 'top_k', 'stop_sequences', 'thinking', 'output_config',
  'output_format', 'service_tier', 'inference_geo', 'tools', 'tool_choice',
];

function isReplaySafeClaudeBody(body) {
  // Unknown request extensions may carry server state. Only arm for the stateless
  // Messages shape; tools must be client callbacks, never hosted tools.
  return body.stream === true && typeof body.model === 'string' && /^claude-/i.test(body.model)
    && hasOnlyKeys(body, STATELESS_CLAUDE_KEYS)
    && (body.tools === undefined || (Array.isArray(body.tools) && body.tools.every(tool =>
      (tool?.type === undefined || tool.type === 'custom') && typeof tool?.name === 'string'
      && tool.input_schema && typeof tool.input_schema === 'object' && !Array.isArray(tool.input_schema))))
    && body.messages.every(message => typeof message?.content === 'string'
      || (Array.isArray(message?.content) && message.content.every(block =>
        ['text', 'image', 'document', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result', 'search_result'].includes(block?.type))));
}

function hasOnlyKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

function isPrefixUsage(usage) {
  if (usage === undefined) return true;
  return hasOnlyKeys(usage, ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
    'cache_creation', 'service_tier', 'inference_geo', 'server_tool_use'])
    && Object.entries(usage).every(([key, value]) => {
      if (value === null) return true;
      if (key === 'service_tier' || key === 'inference_geo') return typeof value === 'string';
      if (key === 'cache_creation') {
        return hasOnlyKeys(value, ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'])
          && Object.values(value).every(n => Number.isSafeInteger(n) && n >= 0);
      }
      if (key === 'server_tool_use') {
        return hasOnlyKeys(value, ['web_search_requests', 'web_fetch_requests'])
          && Object.values(value).every(n => n === 0);
      }
      return Number.isSafeInteger(value) && value >= 0;
    });
}

function isEmptyThinkingPrefix(bytes, state) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return false; }
  if (text.includes('\r')) return false;
  const events = text.split('\n\n');
  if (events.pop() !== '' || !events.length) return false;
  // Scan the entire chunk, not just the first decisive event used by the refusal
  // classifier: the same read may already include real output or a partial frame.
  for (const event of events) {
    const [name, data, ...rest] = event.split('\n');
    if (!name.startsWith('event: ') || !data?.startsWith('data: ') || rest.length) return false;
    let payload;
    try { payload = JSON.parse(data.slice(6)); } catch { return false; }
    if (typeof payload?.type !== 'string' || name.slice(7) !== payload.type) return false;
    if (payload.type === 'ping' && hasOnlyKeys(payload, ['type'])) continue;
    if (state.phase === 'start' && payload.type === 'message_start' && hasOnlyKeys(payload, ['type', 'message'])) {
      const message = payload.message;
      if (!hasOnlyKeys(message, ['id', 'type', 'role', 'model', 'content', 'stop_reason', 'stop_sequence',
        'stop_details', 'usage', 'container', 'context_management'])
        || message.type !== 'message' || message.role !== 'assistant' || !message.id || typeof message.id !== 'string'
        || typeof message.model !== 'string' || !/^claude-/i.test(message.model)
        || !Array.isArray(message.content) || message.content.length !== 0
        || message.stop_reason != null || message.stop_sequence != null || message.stop_details != null
        || message.container != null || message.context_management != null || !isPrefixUsage(message.usage)) return false;
      state.usage = usageFromSseData(payload);
      state.phase = 'block';
    } else if (state.phase === 'block' && payload.type === 'content_block_start' && payload.index === 0
        && hasOnlyKeys(payload, ['type', 'index', 'content_block'])
        && hasOnlyKeys(payload.content_block, ['type', 'thinking', 'signature'])
        && payload.content_block.type === 'thinking' && payload.content_block.thinking === ''
        && (payload.content_block.signature === undefined || payload.content_block.signature === '')) {
      state.phase = 'thinking';
    } else if ((state.phase === 'thinking' || state.phase === 'signed') && payload.index === 0
        && payload.type === 'content_block_stop' && hasOnlyKeys(payload, ['type', 'index'])) {
      state.phase = 'stopped';
    } else if (state.phase === 'thinking' && payload.index === 0 && payload.type === 'content_block_delta'
        && hasOnlyKeys(payload, ['type', 'index', 'delta'])) {
      if (payload.delta?.type === 'thinking_delta' && payload.delta.thinking === ''
          && hasOnlyKeys(payload.delta, ['type', 'thinking'])) continue;
      if (payload.delta?.type !== 'signature_delta' || typeof payload.delta.signature !== 'string'
          || !hasOnlyKeys(payload.delta, ['type', 'signature'])) return false;
      state.phase = 'signed';
    } else {
      return false;
    }
  }
  return true;
}

function extractUsageFromBody(buffer, accountIndex, accountManager, requestInfo = {}) {
  try {
    const json = JSON.parse(buffer.toString());
    noteMessageBody(requestInfo, json);
    // THREAD OWNERSHIP: a non-streaming reply's own id is the next continue's anchor.
    if (typeof json.id === 'string') captureThreadReply(requestInfo, json.id);
    if (json.usage) {
      // Per-account / per-caller totals book once per request at the terminal release
      // (finding 3, 2026-11-17) — off the running-max capacity figures booked here.
      // CAPACITY LEDGER — M4: a /count_tokens response is a prompt-size echo with ZERO
      // work delivered. Claude Code calls it constantly; counting it would inflate every
      // cycle by whole prompt sizes.
      if (!requestInfo.isCountTokens) {
        noteCapacityUsage(requestInfo, json.usage, true);   // efficiency figures (no booking)
        accountManager.accrueCapacity?.(accountIndex, {
          input: json.usage.input_tokens || 0,
          output: json.usage.output_tokens || 0,
          cacheRead: json.usage.cache_read_input_tokens || 0,
          cacheCreation: json.usage.cache_creation_input_tokens || 0,
          model: requestInfo.model,
        });
      }
    }
  } catch {
    // not JSON or no usage
  }
}

function markThinkingFromResponse(buffer, accountManager, requestInfo = {}) {
  try {
    const json = JSON.parse(buffer.toString());
    if (containsThinkingBlock(json?.content)) {
      accountManager.markSessionThinkingProtected?.(requestInfo.sessionKey, requestInfo.model);
    }
  } catch {
    // not JSON
  }
}

// CLI-RETRIABLE retry-after (2026-10-11/12). Claude Code 2.1.296 retries a 429 whose
// retry-after is ≤60s (+25% headroom) and treats anything longer as TERMINAL — the
// turn dies (binary-verified, then reproduced against the real CLI: retry-after 3600
// → "API Error: Request rejected (429)" at once; retry-after 60 → waits, retries,
// recovers). Every 429 the pool emits goes through this cap; the real wait still
// rides in the message text.
const RETRY_AFTER_RETRIABLE_S = 60;
// Retry causes whose 'reset' is a re-poll guess (load), not a scheduled quota rollover —
// these shed within the capacity window instead of hold-chaining (soft-deadlock guard).
const CAPACITY_CLASS_RETRY_CAUSES = new Set(['concurrency_cap']);
function clientRetryAfterSeconds(retryAfterMs) {
  if (!Number.isFinite(retryAfterMs)) return RETRY_AFTER_RETRIABLE_S;
  return Math.min(Math.max(1, Math.ceil(retryAfterMs / 1000)), RETRY_AFTER_RETRIABLE_S);
}

function computeRetryAfter(accountManager, requestInfo = {}) {
  const ms = accountManager.nextRetryForRequest?.(requestInfo, new Set())?.retryAfterMs ?? Infinity;
  return clientRetryAfterSeconds(ms);
}

// Test seam: prepareRuntimeProviders with a plain headers object.
export const __test = { prepareRuntimeProviders };

/** Parse-or-null helper for the buffered scrub lane (never throws on a non-JSON body). */
function safeJsonParse(buf) {
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}
