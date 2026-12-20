// Local admission counts requests, not their scoring weights. Start is the initial
// recovery target; only a successful extra lease can establish a higher one.
// A refusal moves the working limit, never the high-water mark. No timer sends work.
// The limit is a hard admission gate only for an hour after the account refused for being
// too busy (gateMs). Before that, and an hour after the last such refusal, ordinary
// admission is what it was before the limit existed: only the hard per-account cap (50)
// and an explicitly configured ceiling stop it, so no request waits that did not before.
import { createHash } from 'node:crypto';

export const LIMIT_MODES = Object.freeze(['adaptive', 'off']);
export const LIMIT_FAMILIES = Object.freeze(['claude', 'codex', 'zai', 'kimi']);
export const LIMIT_DEFAULTS = Object.freeze({
  mode: 'adaptive',
  start: 6,
  floor: 1,
  decreaseFactor: 0.7,
  recoverCleanMs: 15 * 60_000,
  gateMs: 60 * 60_000,
  trialEveryMs: 30 * 60_000,
  trialJitterMs: 10 * 60_000,
  trialBackoffMs: Object.freeze([60, 120, 240].map(m => m * 60_000)),
  // How long a cut record is kept: the pool's 30 s matching window plus a margin for a
  // reply that is still in flight when the window closes (never longer: a cut that was
  // not shown to be the provider's in time is the account's own and stays).
  cutRecordMs: 35 * 1_000,
  // Sticky busy wait (Mac side): a warm conversation waits for its busy account only when
  // the expected wait for a slot is shorter than what moving costs. moveBaseMs is the
  // measured extra first-byte time of a move (2026-11-19); moveColdMsPerKB prices the
  // prompt re-write on the new account. Estimate, not yet measured.
  moveBaseMs: 1_600,
  moveColdMsPerKB: 20,
});

// The refusals that mean "too many at once" for one account (every other refusal leaves
// the limit alone). z.ai: 1302 concurrency, 1303 frequency, 1305 overload, 1313 fair-use
// restriction (an account z.ai wants used less: it simply gets a lower limit, like any
// other). Kimi: its rate and overload error types.
export const ZAI_LIMIT_CODES = Object.freeze(new Set(['1302', '1303', '1305', '1313']));
export const KIMI_LIMIT_TYPES = Object.freeze(new Set(['rate_limit_reached_error', 'engine_overloaded_error']));

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const posInt = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null; };
const posNum = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

function bounds(raw) {
  const r = isObj(raw) ? raw : {};
  const out = {};
  for (const k of ['start', 'floor', 'ceiling']) {
    const n = posInt(r[k]);
    if (n != null) out[k] = n;
  }
  return out;
}

/** routing.limits as the account manager reads it: every field present and valid. A
 *  missing or malformed value takes the default (the tolerance of the scheduler knobs). */
export function sanitizeLimitsConfig(raw) {
  const r = isObj(raw) ? raw : {};
  const providers = {};
  if (isObj(r.providers)) {
    for (const [k, v] of Object.entries(r.providers)) {
      const key = String(k).toLowerCase();
      if (LIMIT_FAMILIES.includes(key)) providers[key] = bounds(v);
    }
  }
  const accounts = Object.create(null);
  if (isObj(r.accounts)) {
    for (const [name, v] of Object.entries(r.accounts)) {
      const b = bounds(v);
      delete b.start;   // per-account entries are bounds only
      accounts[name] = b;
    }
  }
  const factor = Number(r.decreaseFactor);
  return {
    mode: LIMIT_MODES.includes(r.mode) ? r.mode : LIMIT_DEFAULTS.mode,
    providers,
    accounts,
    decreaseFactor: Number.isFinite(factor) && factor > 0 && factor < 1 ? factor : LIMIT_DEFAULTS.decreaseFactor,
    latencyHoldRatio: posNum(r.latencyHoldRatio, 2),
    moveBaseMs: posNum(r.moveBaseMs, LIMIT_DEFAULTS.moveBaseMs),
    moveColdMsPerKB: posNum(r.moveColdMsPerKB, LIMIT_DEFAULTS.moveColdMsPerKB),
  };
}

/** start / floor / ceiling for one account: provider entry, then per-account bounds, all
 *  clamped under the hard per-account cap (which nothing can raise). One rule for every
 *  family: without a configured ceiling an account may trial up to the hard cap. */
export function limitBounds(cfg, family, name, hardCap, defaultStart = LIMIT_DEFAULTS.start) {
  const p = cfg.providers[family] || {};
  const a = cfg.accounts[name] || {};
  const cap = Math.min(50, Math.max(1, Math.floor(Number(hardCap) || 50)));
  const floor = Math.max(1, a.floor ?? p.floor ?? LIMIT_DEFAULTS.floor);
  const wantedStart = Math.max(floor, p.start ?? defaultStart);
  const configured = a.ceiling ?? p.ceiling ?? null;
  const ceiling = Math.min(cap, configured ?? cap);
  // `capped`: an owner-configured ceiling, which bounds admission even with no refusal.
  return { start: Math.min(ceiling, wantedStart), floor: Math.min(ceiling, floor), ceiling, capped: configured != null };
}

export function trialJitterMs(name) {
  return createHash('sha256').update(String(name)).digest().readUInt32BE(0) % LIMIT_DEFAULTS.trialJitterMs;
}

export function newLimitState(now) {
  return { value: null, provenLimit: null, firstUseAt: now, lastDecreaseAt: null, lastRefusalAt: null,
    lastTrialAt: null, trialFailures: 0, decreaseSeq: 0, usedOk: 0,
    // Which incident the last counted refusal belonged to (never saved: a restored state
    // matches no cut record, so nothing learned before a restart is ever undone).
    refusalId: null };
}

/** Clamp a learned value into the bounds in force (a changed start or ceiling applies at once). */
const inBounds = (v, b, dflt) => Math.min(b.ceiling, Math.max(b.floor, v ?? dflt));

/** The limit now (read-only; time moves nothing by itself). */
export function currentLimit(state, b) {
  return Math.min(inBounds(state?.value, b, b.start), provenLimitOf(state, b));
}

/** The recovery target: the highest limit the account has served at without a refusal,
 *  never under the start value in force. A start raised in the
 *  config therefore lifts a lower saved limit through the normal climb, and never leaves
 *  it below a target it can no longer reach. */
export function provenLimitOf(state, b) {
  return Math.max(inBounds(state?.provenLimit, b, b.start), b.start);
}

/** Is the limit a hard gate now: did the account refuse for being too busy in the last hour? */
export function limitGated(state, now) {
  return state?.lastRefusalAt != null && now - state.lastRefusalAt < LIMIT_DEFAULTS.gateMs;
}

// Only the regular interval is jittered. A refused trial waits exactly 60/120/240
// minutes from the refusal; adding jitter there would exceed the four-hour cap.
export function trialDueAt(state, name) {
  const { trialEveryMs, trialBackoffMs } = LIMIT_DEFAULTS;
  const base = Math.max(state.firstUseAt, state.lastRefusalAt ?? 0, state.lastTrialAt ?? 0);
  return base + (state.trialFailures ? trialBackoffMs[Math.min(state.trialFailures, 3) - 1]
    : trialEveryMs + trialJitterMs(name));
}

// Even ungated, a burst proves nothing about the pending requests. Never let a
// refusal increase the working depth or establish a higher recovery target.
export function applyRefusal(state, b, { inFlight, factor, now, sameBurst, seq, trial, gated }) {
  // `from` as reported: the limit that was in force (ungated: at least the start value).
  const from = gated ? currentLimit(state, b) : Math.max(currentLimit(state, b), b.start);
  state.lastRefusalAt = now;
  state.usedOk = 0;
  if (trial) {
    state.trialFailures++;
    return { from, to: from, decreased: false, trialFailed: true };
  }
  if (sameBurst) return { from, to: from, decreased: false, trialFailed: false };
  // A fresh incident (the gate had lifted) starts a fresh trial schedule: 30 min + jitter.
  if (!gated) state.trialFailures = 0;
  const others = Math.max(0, (Number(inFlight) || 0) - 1);
  const to = Math.max(b.floor, Math.floor(Math.min(from, others) * factor));
  state.provenLimit = provenLimitOf(state, b);
  state.value = to;
  state.lastDecreaseAt = now;
  state.decreaseSeq = seq;
  return { from, to: currentLimit(state, b), decreased: true, trialFailed: false };
}

// A refusal of ambiguous meaning is cut like an account one, on the chance that it is the
// account's own limit. When the pool then shows it was the provider's (the same fingerprint
// on a second account, or the same 529 on every eligible one), the cut is undone: the
// fields that refusal changed go back to what they were, and the working limit comes back
// to what the cut started from or stays above it (growth under the cut was still earned).
// Only the account's LATEST refusal can be undone: a record whose incident is not the
// state's current one belongs to an earlier incident, and a later refusal keeps its cut.
export function undoCut(cut) {
  const state = cut.account.adaptiveLimit;
  if (cut.undone || state == null || state.refusalId !== cut.id) return;
  Object.assign(state, cut.before);
  state.value = Math.max(cut.from, state.value ?? 0);
  state.provenLimit = Math.max(cut.from, state.provenLimit ?? 0);
  cut.undone = true;
}

// Estimate uncached bytes from the fraction of input not read from cache.
// Without usage data charge the whole body. Keep bounded samples per account.
function recordLatency(state, lease, limit, now) {
  const ri = lease.requestInfo;
  const ms = ri?._firstUpstreamByteAt - ri?._upstreamForwardStartAt;
  const bodyBytes = ri?._latencyBodyBytes ?? ri?.bodyBytes;
  if (!(ms > 0) || !(bodyBytes > 0)) return;
  const fresh = (ri._capacityInput || 0) + (ri._capacityCacheCreation || 0);
  const total = fresh + (ri._capacityCacheRead || 0);
  const bytes = bodyBytes * (total ? fresh / total : 1);
  const cost = ms / Math.max(1, bytes / 65536);
  if (lease.depthAtStart <= 2) {
    const light = state.light ??= [];
    light.push({ at: now, cost });
    if (light.length > 1024) light.shift();
  }
  if (lease.depthAtStart >= Math.max(3, limit - 1)) {
    const busy = state.busy ??= [];
    busy.push({ at: now, cost });
    if (busy.length > 10) busy.shift();
  }
}

export function latencyHold(state, ratio, now) {
  const since = now - 3600_000;
  if (!(state?.busy?.length === 10 && state.busy[0].at >= since && state.light?.length)) return false;
  const baseline = state.light.filter(x => x.at >= since).map(x => x.cost).sort((a, b) => a - b);
  if (!baseline.length) return false;
  const p10 = baseline[Math.ceil(baseline.length / 10) - 1];
  return state.busy.reduce((sum, x) => sum + x.cost, 0) / 10 > ratio * p10;
}

export function applySuccess(state, b, lease, now, ratio) {
  const limit = currentLimit(state, b);
  if (!(lease.seq > state.decreaseSeq)) return null;
  if (lease.trial) {
    if (lease.trial.base !== limit || limit >= b.ceiling || lease.trial.seq !== state.decreaseSeq) return null;
    state.provenLimit = limit + 1;
    state.trialFailures = 0;
  } else {
    recordLatency(state, lease, limit, now);
    if (limit >= provenLimitOf(state, b) || lease.depthAtStart < limit - 1
      || (state.lastRefusalAt != null && now - state.lastRefusalAt < LIMIT_DEFAULTS.recoverCleanMs)
      || latencyHold(state, ratio, now)) return null;
    if (++state.usedOk < limit) return null;
  }
  state.usedOk = 0;
  state.busy = [];
  state.value = limit + 1;
  return state.value;
}

// Persist absolute anchors and the unfinished round. Never replay elapsed time,
// transient lease IDs, latency samples, or a trial with an unknown outcome.
export function exportLimit(state, b) {
  const { firstUseAt, lastDecreaseAt, lastRefusalAt, lastTrialAt, trialFailures, usedOk } = state;
  return { limit: currentLimit(state, b), provenLimit: provenLimitOf(state, b), firstUseAt,
    lastDecreaseAt, lastRefusalAt, lastTrialAt, trialFailures, usedOk };
}

export function importLimit(saved, now) {
  if (!isObj(saved) || !posInt(saved.limit)) return null;
  const ts = v => Number.isSafeInteger(v) && v >= 0 && v <= now + 60_000 ? v : null;
  const lastRefusalAt = ts(saved.lastRefusalAt);
  const lastTrialAt = ts(saved.lastTrialAt);
  const firstUseAt = ts(saved.firstUseAt) ?? lastRefusalAt ?? lastTrialAt ?? now;
  const value = posInt(saved.limit);
  return { ...newLimitState(firstUseAt), value, provenLimit: posInt(saved.provenLimit),
    lastDecreaseAt: ts(saved.lastDecreaseAt), lastRefusalAt, lastTrialAt,
    trialFailures: posInt(saved.trialFailures) || 0, usedOk: Math.min(value - 1, posInt(saved.usedOk) || 0) };
}
