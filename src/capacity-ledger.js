import { randomUUID } from 'node:crypto';
import { InvalidCapacityDrain } from './capacity-drain.js';
import { addCacheUsage, cacheHistoryFromHours, cacheWindows, emptyCacheHistory, mergeCacheDelta, restoreCacheHistory, validCacheSource } from './account-cache.js';

/**
 * True-capacity ledger — observed tokens per completed window cycle.
 *
 * The measurement model (user spec 2026-08-22): when a 5h or weekly window completes,
 * the tokens delivered during that cycle ARE the account's measured capacity for the
 * window. History per account per window: last / prev / prev-1 / avg3 / avg10 /
 * all-time — in tokens, so a GLM row and a Claude row compare apples to apples.
 *
 * The no-weekly account (legacy z.ai TOKENS_LIMIT, weeklyAbsent) has no weekly TANK:
 * it gets full 5h cycle history plus a rolling-7d THROUGHPUT from UTC day buckets —
 * a volume, never a limit, rendered distinctly.
 *
 * PURE: no I/O, injected clock. Persistence + accrual seams live in account-manager /
 * index; this module owns the data model and its invariants.
 * Pre-mortem (2026-08-22) blockers B1/B2 + majors M3-M7 are the load-bearing comments.
 */

// v3 (2026-08-23): every v2 row was written before the joined-mid-window fix, so each
// account's first cycle is a TAIL-only observation recorded as `complete` (measured on
// the live ledger: 14.6, 64.3, 64.4 and 74.4 minutes for 5h windows — all four rows it
// held). Rather than drop history a second time, v3 MIGRATES: closed v2 rows are kept
// and shown, marked partial with a reason, so they never reach an average and never
// re-alert. Forward rows are correct by construction.
//
// v2 (2026-08-23): v1 histories are POISONED and are deliberately dropped on load.
// The OAuth reset-stamp jitter (see AccountManager.noteCapacityWindowAdvance) shredded
// real windows into slivers and recorded future-dated weekly cycles, so a v1 payload's
// averages are wrong for weeks. Starting empty costs one window; keeping it costs trust.
//
// v4 (2026-11-06): open and closed cycles carry per-reading SAMPLES ({t, tokens, util})
// so a cycle's capacity is a MEDIAN OF SEGMENT SLOPES (Δtokens/Δutil) instead of one
// tokens/util division at close; plus recorded-not-used model-family and cache
// counters. v3 payloads restore unchanged (their cycles simply have no samples).
//
// v5 (2026-11-06): TOKEN AXIS CHANGE. Capacity tokens = input + cache_read + cache_creation
// + output — every token the provider processed — for Anthropic AND z.ai, so the two sit
// on one axis. Everything recorded before v5 counted input+output only (axis 'io') and
// is NOT comparable: it is never blended into a median. On restore from <v5, closed
// rows are tagged axis 'io' (kept, excluded from the tank) and each in-flight cycle is
// closed as a legacy row; the next accrual opens a fresh axis-'all' cycle. A row with no
// `axis` field (an older linked pool's export) is legacy by definition.
export const SCHEMA_VERSION = 5;
const READABLE_SCHEMAS = new Set([3, 4, 5]);
export const AXIS_ALL = 'all';

// A fall of this many points between neighbouring readings is treated as a refill; one
// point is vendor rounding. A stray late reading can fall this far too. Treating it as a
// refill can withhold a window or measure it over fewer readings; it never pairs two
// tanks. Used by the report and by the writer that keeps a refill reading.
export const REFILL_DROP = 0.02;
// Samples kept per cycle. Beyond the cap the series is thinned to evenly spaced points.
const MAX_SAMPLES_PER_CYCLE = 64;
// A slope is only taken across a utilization move at least this wide (vendors report
// whole percents; 1pp over 5pp is already 20% noise, over 1pp it is 100%).
const MIN_SEGMENT_DUTIL = 0.05;
// Close-time tokens/util is a lone-sample fallback; trusted only when the window was
// nearly full (1pp of rounding is then <=2%).
const CLOSE_FALLBACK_MIN_UTIL = 0.5;
// Samples exported per cycle to a linked pool (bounded payload).
const EXPORT_SAMPLES = 16;

// Two closes this far apart are the SAME boundary observed twice (a clock-close and a
// stamp-advance racing across the boundary second), not two windows.
const SAME_BOUNDARY_MS = 5_000;

// The minimum span of a COMPLETE cycle per window (80% of nominal): a real one is
// flagged partial by the writer, so a complete cycle below this is corrupt history.
const READ_FLOOR_MS = { ses: 4 * 3600_000, wk: 5 * 86400_000 };

// TANK floor. tank = tokens ÷ utilization, and vendors report WHOLE percents — so at
// 1% full, one percentage point of rounding swings the answer by 100% (measured live
// 2026-08-25: a 1%-full window read "≥45M"). Below this the reading is rounding noise,
// not a measurement. Exported because BOTH the closed-cycle average and the live
// in-window estimate must apply the same floor; one guarding without the other is how
// the absurd number reached the screen in the first place.
export const TANK_MIN_UTIL = 0.05;

// Nominal window length. A closed cycle much LONGER than its window swallowed a
// rollover it never saw (measured live 2026-10-13: "weekly" cycles of 11.9d-14d,
// "5h" cycles of 7-8h) — two tanks' tokens over one tank's percentage. Not an
// observation of one window; excluded from tank stats.
const WINDOW_MS = { ses: 5 * 3600_000, wk: 7 * 86400_000 };
const WINDOW_CEIL_FACTOR = 1.25;

export const MAX_CYCLES_PER_WINDOW = 50;
const MAX_DAY_BUCKETS = 10;

// Demote a pre-v3 closed cycle: unverifiable (every one predates the joined-mid-window
// fix) AND untrustworthy in its timestamps (the v1.8.4 advance-close could date a row
// hours into the future — live: a row ending 19:54 while the clock read 15:02). Also
// CLAMPS a future endedAt to startedAt so the stored row itself stops violating
// invariants after migration, not just the averages.
function demote(c) {
  // Timestamp repair is NOT done here — the load-time pass below handles a future
  // endedAt at every schema version, so doing it twice would be two places to fix.
  return { ...c, complete: false, partialReason: 'pre-v3-unverified' };
}


// Concurrent-cycle tolerance for merging two pools' histories of the SAME account window.
export const MERGE_TOLERANCE_MS = 10 * 60_000;

/** Model family tag for the recorded (not yet used) per-model accrual breakdown. */
export function capacityModelFamily(model) {
  const s = String(model || '').toLowerCase();
  if (s.includes('opus')) return 'opus';
  if (s.includes('sonnet')) return 'sonnet';
  if (s.includes('haiku')) return 'haiku';
  if (s.includes('glm')) return 'glm';
  return 'other';
}

export function median(arr) {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** The readings after the last refill. A fall of two points or more is a refill;
 *  one point is percentage rounding between neighbouring readings. Thinning can drop the
 *  drop itself, so the writer also keeps the first reading after it (`refillReading`). */
export function afterRefill(samples) {
  const all = Array.isArray(samples) ? samples : [];
  const drop = all.findLastIndex((s, i) => i > 0 && s?.util <= all[i - 1]?.util - REFILL_DROP + 1e-9);
  return drop > 0 ? { samples: all.slice(drop), refill: true } : { samples: all, refill: false };
}

// Placement receives the usual thinned list unchanged.
function exportSamples(samples) {
  return thin(samples, EXPORT_SAMPLES).map(({ t, tokens, util }) => ({ t, tokens, util }));
}

// Reports only: the first reading after the latest refill. Thinning may drop it from
// the samples, so the writer also keeps it on the cycle (`refillReading`).
export function refillFields(cycle) {
  const tail = afterRefill(cycle?.samples);
  const seen = tail.refill ? tail.samples[0] : null;
  const kept = cycle?.refillReading;
  const r = Number.isFinite(kept?.t) && !(seen?.t > kept.t) ? kept : seen;
  if (!r) return {};
  const { t, tokens, util } = r;
  return { refillAt: t, refillReading: { t, tokens, util } };
}

/** Keep `max` evenly spaced samples (first and last always survive). */
function thin(samples, max = MAX_SAMPLES_PER_CYCLE) {
  if (samples.length <= max) return samples;
  const out = [];
  for (let i = 0; i < max; i++) out.push(samples[Math.round(i * (samples.length - 1) / (max - 1))]);
  return out;
}

/** Segment slopes Δtokens/Δutil over a cycle's samples. Greedy non-overlapping
 *  segments: anchor at a sample, close the segment at the first later sample whose
 *  utilization is >= MIN_SEGMENT_DUTIL higher, then anchor there. Pairs with a
 *  narrower move are skipped (whole-percent rounding turns them into noise); pairs
 *  with no token flow carry no information and are skipped too. */
export function segmentSlopes(samples) {
  const out = [];
  if (!Array.isArray(samples)) return out;
  let anchor = null;
  for (const s of samples) {
    if (!Number.isFinite(s?.util) || !Number.isFinite(s?.tokens)) continue;
    if (!anchor) { anchor = s; continue; }
    if (s.util < anchor.util) { anchor = s; continue; }   // refill inside the cycle
    const du = s.util - anchor.util;
    if (du >= MIN_SEGMENT_DUTIL - 1e-9 && s.util >= TANK_MIN_UTIL) {
      const dt = s.tokens - anchor.tokens;
      if (dt > 0) out.push(dt / du);
      anchor = s;
    }
  }
  return out;
}

/** ONE cycle's capacity estimate (no cross-cycle clamp — the old "physical floor"
 *  turned one big cycle into a floor under every other cycle):
 *   1. median of segment slopes (the owner's "many measurements per cycle")
 *   2. an exported estimate (`est`) from a pool whose samples we do not hold
 *   3. close-time tokens/util, ONLY when the window ended nearly full (>= 0.5)
 *  else null = too little data (never shown as a bogus number). */
export function cycleEstimate(c) {
  // EXPORTED EST FIRST (red team F3, 2026-11-18): an export carries BOTH its own est
  // (computed from up to 64 samples) and the 16-sample thinned list; recomputing
  // slopes from the thinned list drifted every cloud row (e.g. −16% and +12%).
  // `est` is attached ONLY by exportCycles — a local cycle never carries it.
  if (Number.isFinite(c.est) && c.est > 0 && !c.merged) return { tokens: c.est, method: 'exported', segments: 0 };
  const slopes = segmentSlopes(c.samples);
  if (slopes.length) return { tokens: median(slopes), method: 'slopes', segments: slopes.length };
  if (Number.isFinite(c.finalUtilization) && c.finalUtilization >= CLOSE_FALLBACK_MIN_UTIL && c.tokens > 0) {
    return { tokens: c.tokens / c.finalUtilization, method: 'close', segments: 0 };
  }
  return null;
}

const RECENT_CYCLES = 3;

/** Tank stats from a list of closed cycles (local ledger rows, remote exports, or a
 *  merge of both). Per cycle: cycleEstimate. Across cycles: MEDIAN (not mean).
 *  `n` = contributing cycles; `tooLittleData` = admitted cycles that yielded nothing. */
export function tankStatsFromCycles(cycles, window, { readFloor = null, ignoreCeiling = false } = {}) {
  const floor = (readFloor ?? READ_FLOOR_MS)[window] ?? 0;
  // AXIS GATE: only all-token cycles are capacity observations. Legacy input+output rows
  // (axis 'io', or no axis from an older linked pool) are a different unit and are never
  // blended into the median — they stay in the ledger as history only.
  const admitted = (cycles || []).filter(c =>
    c.axis === AXIS_ALL
    && !c.disabledDuring
    && c.partialReason !== 'pre-v3-unverified'
    && c.partialReason !== 'no-weekly-plan'
    && (ignoreCeiling || (c.endedAt - c.startedAt) <= WINDOW_MS[window] * WINDOW_CEIL_FACTOR));
  const ests = [];
  let tooLittle = 0;
  for (const c of admitted) {
    const est = cycleEstimate(c);
    const span = c.endedAt - c.startedAt;
    // Read floor: a cycle shorter than 80% of its window is junk UNLESS it is a real
    // observation — it ended nearly full AND holds >= 2 qualifying samples (reports@
    // joined mid-week: a 4.3-day weekly tail at util 1.0 is a true reading, and the
    // slope method does not care that we joined late).
    const short = span < floor - 1_000;
    // A short cycle is a real observation when the estimate is refill-safe AND the
    // observation is STRONG: >=3 slope segments, or a util span >=0.20 (audit D6 —
    // one admitted cycle was ONE 5-point slice reading 3x low). Exported cycles
    // carry no samples; their est is trusted as exported (audit D7 — without this,
    // short cloud exports of 1.01d and 2.24d blank the row).
    // F4: SAMPLES ONLY — finalUtilization can be the throttled wall (1.0) that no
    // sample ever recorded; folding it into the span admitted one-slice cycles.
    const sampleUtils = (c.samples || []).map(x => x?.util).filter(Number.isFinite);
    const utilSpan = sampleUtils.length ? Math.max(...sampleUtils) - Math.min(...sampleUtils) : 0;
    const strong = est?.method === 'exported'
      || (est?.method === 'slopes' && (est.segments >= 3 || utilSpan >= 0.20 - 1e-9));
    const realShort = strong && c.finalUtilization >= CLOSE_FALLBACK_MIN_UTIL;
    // SPANS-REFILL (audit D1, 2026-11-18): excluded only when the estimate would use
    // close-time division, which a refill genuinely breaks (pre-refill tokens inflate
    // tokens÷util at close). Slope/exported estimates are refill-safe: the refill WIPES
    // the sample list (noteRefill) and slopes re-anchor on any util drop, so what
    // survives measures exactly the post-refill tank. The blanket pre-filter dashed
    // 9 of 25 rows on the 2026-11-18 screen.
    if (c.spansRefill && est?.method === 'close') { tooLittle++; continue; }
    if (!est || (short && !realShort)) { tooLittle++; continue; }
    ests.push({ c, est });
  }
  if (!ests.length) return null;
  let exact = 0, bounded = 0;
  for (const { c, est } of ests) {
    const fromStart = c.startedAt != null && c.windowStartedAt != null
      && c.startedAt <= c.windowStartedAt + 60_000 && c.complete;
    // A slope is invariant to when we started counting, so it is never a late-join lower bound.
    if (est.method === 'slopes' || est.method === 'exported' || fromStart) exact++; else bounded++;
  }
  const vals = ests.map(e => e.est.tokens);
  const last = ests[ests.length - 1], prev = ests[ests.length - 2];
  // `recent` = median over the LAST 3 qualifying cycles (fewer if fewer exist). `ests`
  // keeps the input order, which closedCycles delivers oldest-first.
  const recentVals = vals.slice(-RECENT_CYCLES);
  return {
    avg: Math.round(median(vals)),          // field name kept for consumers: it IS the median over ALL cycles
    recent: recentVals.length ? Math.round(median(recentVals)) : null,
    recentN: recentVals.length,
    exact, bounded, n: ests.length, tooLittleData: tooLittle,
    // contributing cycles that are two-pool merges (samples dropped → close-time precision)
    mergedCount: ests.filter(e => e.c.merged).length,
    last: Math.round(last.est.tokens),
    prev: prev ? Math.round(prev.est.tokens) : null,
    lowerBound: bounded > 0 && exact === 0,
  };
}

export const cycleKey = (c) => c.resetAt ?? c.endedAt;

/** Union two pools' closed-cycle histories for ONE account. A window both pools saw
 *  (resetAt within ±10 min) is ONE vendor window that each pool measured from its OWN
 *  traffic only: tokens SUM, utilization is the vendor's global reading (MAX, never
 *  summed). Measured at a weekly reset: Mac 9.04M + cloud 1.34M at util 1.0
 *  is a 10.38M cycle; deduping would drop the cloud's 1.3M.
 *  Sample alignment across pools is impractical (different clocks, polling cadence,
 *  each series counts only its own pool's tokens), so a merged cycle drops its samples
 *  and is estimated as summed tokens / max util at close (needs util >= 0.5, as for any
 *  close-time reading). A refill on either side makes that division wrong, so it marks
 *  the merged cycle as spanning a refill. The merge keeps no samples, so that week has no
 *  estimate, unlike a local refill week, which is still measured from its post-refill
 *  readings. Disjoint cycles pass through untouched, samples included. */
export function mergeCycles(localCycles, remoteCycles) {
  const local = (localCycles || []).map(c => ({ ...c }));
  const used = new Set();
  const out = [];
  const remotes = (remoteCycles || []).slice().sort((a, b) => cycleKey(a) - cycleKey(b));
  const matched = new Map();   // local idx -> merged cycle
  for (const r of remotes) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < local.length; i++) {
      if (used.has(i)) continue;
      if ((local[i].axis ?? 'io') !== (r.axis ?? 'io')) continue;   // never sum across token axes
      const d = Math.abs(cycleKey(local[i]) - cycleKey(r));
      if (d <= MERGE_TOLERANCE_MS && d < bestD) { best = i; bestD = d; }
    }
    if (best < 0) { out.push({ ...r }); continue; }
    used.add(best);
    const l = local[best];
    const utils = [l.finalUtilization, r.finalUtilization].filter(Number.isFinite);
    const starts = [l.windowStartedAt, r.windowStartedAt].filter(v => v != null);
    const merged = {
      startedAt: Math.min(l.startedAt, r.startedAt),
      endedAt: Math.max(l.endedAt, r.endedAt),
      tokens: (l.tokens || 0) + (r.tokens || 0),
      complete: Boolean(l.complete || r.complete),
      disabledDuring: Boolean(l.disabledDuring || r.disabledDuring),
      spansRefill: Boolean(l.spansRefill || r.spansRefill || l.refillReading || r.refillReading),
      resetAt: l.resetAt ?? r.resetAt,
      merged: true, sources: 2, axis: l.axis ?? r.axis,
      // The later of two refills ends the usable readings on both sides.
      ...(l.refillReading || r.refillReading ? { refillReading: [l.refillReading, r.refillReading].filter(Boolean)
        .sort((x, y) => x.t - y.t).at(-1) } : {}),
      ...(utils.length ? { finalUtilization: Math.max(...utils) } : {}),
      ...(starts.length ? { windowStartedAt: Math.min(...starts) } : {}),
      ...((l.partialReason || r.partialReason) ? { partialReason: l.partialReason || r.partialReason } : {}),
    };
    // pre-v3-unverified on EITHER side must keep the merged row out (never-trust reason)
    if (l.partialReason === 'pre-v3-unverified' || r.partialReason === 'pre-v3-unverified') merged.partialReason = 'pre-v3-unverified';
    matched.set(best, merged);
  }
  local.forEach((l, i) => out.push(matched.get(i) || l));
  return out.sort((a, b) => cycleKey(a) - cycleKey(b));
}

export class CapacityLedger {
  constructor({ now = () => Date.now() } = {}) {
    this._now = now;
    // accountName → { ses: {open?, closed: []}, wk: {open?, closed: []}, days: {utcDay: {tokens, partial}} }
    this._accounts = new Map();
    this.appliedDrains = new Set();
    this._ownerCache = new Map();
    this.poolCacheSource = randomUUID();
    this.legacyCacheImportComplete = false;
    // True only for a ledger restored with no usable history — see fromSerialized.
    // Cleared per account+window once that window's first boundary is behind us.
    this._joinedMidWindow = false;
    this._utilObservedAt = 0;   // last utilization-reading arrival (see estimateFromUtilization)
    // Test seam ONLY: real-window fixtures are laborious for every close-cycle test,
    // so tests may zero the read floor. Production never touches this.
    this._readFloorOverride = null;
  }

  /** Restore from a serialized payload (state.json). Tolerant: unknown schemaVersion →
   *  start empty and KEEP the file (the caller preserves it); a corrupt shape → empty. */
  static fromSerialized(payload, { now = () => Date.now() } = {}) {
    const l = new CapacityLedger({ now });
    // v2 → v3: keep the rows, demote them. They were all written before the
    // joined-mid-window fix, so each is a partial observation mislabelled complete.
    if (payload?.schemaVersion === 2) {
      const migrated = { schemaVersion: SCHEMA_VERSION, accounts: {} };
      for (const [name, rec] of Object.entries(payload.accounts || {})) {
        migrated.accounts[name] = {
          ses: { open: rec.ses?.open || null,
                 closed: (rec.ses?.closed || []).map(c => demote(c)) },
          wk: { open: rec.wk?.open || null,
                closed: (rec.wk?.closed || []).map(c => demote(c)) },
          days: rec.days || {},
        };
      }
      return CapacityLedger.fromSerialized(migrated, { now });
    }
    if (!payload || !READABLE_SCHEMAS.has(payload.schemaVersion)) {
      // No history to continue: whatever window each account is in RIGHT NOW is
      // already in progress, so the next cycle we close saw only its tail. Flag it so
      // it is shown but never averaged (live 2026-08-23: the first GLM cycle after the
      // v1.8.1 migration read 21,192 tokens for a 5h window it had watched 14.6 min —
      // and with one cycle recorded, that sliver WAS every column).
      l._joinedMidWindow = true;
      return l;
    }
    try {
      if (validCacheSource(payload.poolCacheSource)) {
        l.poolCacheSource = payload.poolCacheSource;
        // v1.24.116 wrote the source ID after switching to owner-keyed usage.
        // Its saved hourly totals are overlapping measurements on later boots.
        l.legacyCacheImportComplete = payload.legacyCacheImportComplete !== false;
      }
      const unverifiedLegacy = l.legacyCacheImportComplete && payload.legacyCacheImportComplete == null;
      for (const [key, raw] of Object.entries(payload.ownerCache || {})) {
        const history = restoreCacheHistory(raw, now(), { unverifiedLegacy });
        if (history) l._ownerCache.set(key, history);
      }
      l.appliedDrains = new Set(Array.isArray(payload.appliedDrains) ? payload.appliedDrains : []);
      for (const [name, rec] of Object.entries(payload.accounts || {})) {
        const a = { ses: { open: null, closed: [] }, wk: { open: null, closed: [] }, days: {} };
        if (typeof rec.identity === 'string') a.identity = rec.identity;
        if (typeof rec.expectedKind === 'string') a.expectedKind = rec.expectedKind;
        for (const w of ['ses', 'wk']) {
          if (rec[w]?.open) a[w].open = JSON.parse(JSON.stringify(rec[w].open));
          // Tokens restored without an owner may belong to an earlier account with this name.
          if (a[w].open && a[w].open.owner === undefined) a[w].open.owner = null;
          if (Array.isArray(rec[w]?.closed)) {
            // LOAD-TIME REPAIR, applied at EVERY version — not inside the v2→v3 branch,
            // which is where it was first (wrongly) placed: a future-dated row can be
            // written by any build whose writer had the bug, and the payload it lands in
            // is then already current, so a version-gated repair never runs. Measured
            // 2026-08-23: a row ending 19:54 survived the v3 migration untouched because
            // the state was already v3. A cycle cannot end after now; such a row is
            // corrupt, so demote it and clamp it rather than let it re-alert until evicted.
            a[w].closed.push(...rec[w].closed.slice(-MAX_CYCLES_PER_WINDOW).map(c => ({ ...c, axis: c.axis === AXIS_ALL ? AXIS_ALL : 'io' })).map(c =>
              (c.endedAt > Date.now() + 60_000)
                ? { ...c, endedAt: c.startedAt, complete: false, partialReason: 'repaired-future-endedAt' }
                : c));
          }
          // AXIS: an in-flight cycle counted input+output only. It cannot continue on the
          // all-tokens axis (half its tokens would be on the old definition), so it is
          // closed as a LEGACY row and the next accrual opens a fresh axis-'all' cycle.
          if (a[w].open && a[w].open.axis !== AXIS_ALL) {
            const o = a[w].open;
            if (o.tokensSoFar > 0) {
              a[w].closed.push({
                startedAt: o.startedAt, endedAt: Math.min(o.lastAccrualAt || o.startedAt, Date.now()),
                tokens: o.tokensSoFar, complete: false, disabledDuring: Boolean(o.disabledDuring),
                partialReason: 'legacy-axis', axis: 'io',
                ...(Number.isFinite(o.peakUtilization) ? { finalUtilization: o.peakUtilization } : {}),
                ...(o.windowStartedAt != null ? { windowStartedAt: o.windowStartedAt } : {}),
                resetAt: null,
              });
            }
            a[w].open = null;
          }
        }
        if (rec.days && typeof rec.days === 'object') {
          for (const [d, v] of Object.entries(rec.days)) a.days[d] = { ...v };
        }
        if (rec.cacheHistory) a.cacheHistory = restoreCacheHistory(rec.cacheHistory, now());
        l._accounts.set(name, a);
      }
    } catch { return new CapacityLedger({ now }); }
    return l;
  }

  serialize() {
    const accounts = {};
    for (const [name, rec] of this._accounts) {
      accounts[name] = {
        ses: { open: rec.ses.open ? JSON.parse(JSON.stringify(rec.ses.open)) : null, closed: rec.ses.closed.slice() },
        wk: { open: rec.wk.open ? JSON.parse(JSON.stringify(rec.wk.open)) : null, closed: rec.wk.closed.slice() },
        days: Object.fromEntries(Object.entries(rec.days).map(([d, v]) => [d, { ...v }])),
        ...(rec.cacheHistory ? { cacheHistory: structuredClone(rec.cacheHistory) } : {}),
        ...(rec.identity ? { identity: rec.identity } : {}),
        ...(rec.expectedKind ? { expectedKind: rec.expectedKind } : {}),
      };
    }
    const ownerCache = Object.fromEntries([...this._ownerCache].map(([key, history]) => [key, structuredClone(history)]));
    return { schemaVersion: SCHEMA_VERSION, accounts, poolCacheSource: this.poolCacheSource, legacyCacheImportComplete: this.legacyCacheImportComplete, ...(this._ownerCache.size ? { ownerCache } : {}), ...(this.appliedDrains.size ? { appliedDrains: [...this.appliedDrains] } : {}) };
  }

  /** Unstamped windows under a name belong to the first identity bound to it here.
   *  Binding never moves, so a replacement under the same name cannot claim them. */
  bindIdentity(name, key) {
    const rec = this._accounts.get(name);
    if (rec && typeof key === 'string' && !rec.identity) rec.identity = key;
  }

  // Legacy ledgers may have a name binding but no per-owner cache record.
  qualifyIdentity(name, bare, qualified) {
    const rec = this._accounts.get(name);
    if (rec?.identity === bare) rec.identity = qualified;
  }

  identityOf(name) { return this._accounts.get(name)?.identity ?? null; }

  /** The kind of account that may claim a name's waiting history. Set once, when the
   *  name is first seen waiting; it travels with the saved ledger, so the rule holds
   *  after a restart even if a different kind of account then holds the name. */
  expectKind(name, kind) {
    const rec = this._accounts.get(name);
    if (rec && typeof kind === 'string' && !rec.expectedKind) rec.expectedKind = kind;
  }

  kindExpectedFor(name) { return this._accounts.get(name)?.expectedKind ?? null; }

  _rec(name) {
    let r = this._accounts.get(name);
    if (!r) {
      r = { ses: { open: null, closed: [] }, wk: { open: null, closed: [] }, days: {} };
      const identity = this.identityFor?.(name);
      if (typeof identity === 'string') r.identity = identity;
      this._accounts.set(name, r);
    }
    return r;
  }

  // ── Accrual ──────────────────────────────────────────────────────────────────

  /** Accrue one served request's tokens. `tokens` = {input, output} for THIS request,
   *  already per-request-max semantics for output (the caller derives them; see
   *  M3 in the pre-mortem — Anthropic interim deltas are CUMULATIVE, so the SSE seam
   *  passes the running max, and this adds it exactly once per request).
   *  count_tokens requests are the CALLER's job to skip (M4) — they never reach here. */
  accrue(name, { input, output, cacheRead = 0, cacheCreation = 0, model = null }, at = this._now(), windows = ['ses', 'wk'], cacheOwner = true, owner = cacheOwner) {
    // TOKEN DEFINITION (v5, owner 2026-11-06): every token the provider processed =
    // input + cache_read + cache_creation + output, identical for Anthropic and z.ai so
    // both sit on one axis. NOTE (audit 2026-11-17): "one axis" means
    // one DEFINITION — counts stay provider-native (GLM's tokenizer reads ~0.6x Anthropic's
    // for the same prompt) and a 0.1x cache read weighs the same as a 1.25x write; the
    // Capacity page labels the axis "processed tokens (provider-native)". (The cache counters are also kept separately per cycle.)
    const cr = cacheRead > 0 ? cacheRead : 0, cc = cacheCreation > 0 ? cacheCreation : 0;
    const total = (input > 0 ? input : 0) + (output > 0 ? output : 0) + cr + cc;
    if (!(total > 0)) return;
    // `model` is recorded as a per-family token breakdown (open.models), never used by the tank.
    const fam = capacityModelFamily(model);
    const rec = this._rec(name);
    if (cacheOwner) {
      const history = typeof cacheOwner === 'string' ? this._cacheForOwner(cacheOwner, at) : (rec.cacheHistory ||= emptyCacheHistory(at));
      addCacheUsage(history, at, [input || 0, cr, cc, output || 0]);
    }
    for (const w of windows) {
      // Open the window lazily if nothing is open (a mid-cycle boot or a window whose
      // reset stamp was never learned). startedAt is the accrual time then — the cycle
      // will be flagged partial by the caller if the boot gap warrants it (B1/B2).
      if (!rec[w].open) {
        const joined = this._joinedMidWindow && rec[w].closed.length === 0;
        rec[w].open = {
          startedAt: at, tokensSoFar: 0, lastAccrualAt: at,
          complete: !joined, disabledDuring: false, axis: AXIS_ALL,
          ...(joined ? { partialReason: 'joined-mid-window' } : {}),
          ...(typeof owner === 'string' ? { owner } : {}),
        };
      }
      const o = rec[w].open;
      // Reports compare every owner a window saw with the row's identity keys, so a
      // learned organization is not mistaken for a different account under one name.
      // Once a window is unstamped it stays unproven for its whole life.
      if (typeof owner === 'string' && o.owner !== null) {
        o.owner ??= owner;
        if (o.owner !== owner && !o.otherOwners?.includes(owner)) o.otherOwners = [...(o.otherOwners || []), owner];
      }
      o.tokensSoFar += total;
      o.cacheRead = (o.cacheRead || 0) + cr;
      o.cacheCreation = (o.cacheCreation || 0) + cc;
      o.models = o.models || {};
      o.models[fam] = (o.models[fam] || 0) + total;
      o.lastAccrualAt = at;
    }
    const day = new Date(at).toISOString().slice(0, 10);
    rec.days[day] = rec.days[day] || { tokens: 0, partial: false };
    rec.days[day].tokens += total;
    this._evictDays(rec);
  }

  _evictDays(rec) {
    const keys = Object.keys(rec.days).sort();
    while (keys.length > MAX_DAY_BUCKETS) {
      delete rec.days[keys.shift()];
    }
  }

  cacheWindows(name, now = this._now()) {
    return cacheWindows(this._accounts.get(name)?.cacheHistory, now);
  }

  _cacheForOwner(key, at) {
    if (!this._ownerCache.has(key)) this._ownerCache.set(key, emptyCacheHistory(at));
    return this._ownerCache.get(key);
  }

  ownerCacheKeys() { return this._ownerCache.keys(); }

  // Once an org-less history is identified, keep it with that subscription
  // even if another organization for the same user is configured later.
  assignedCacheOwner(key) { return this._ownerCache.get(key)?.assignedOwner; }

  assignCacheOwner(key, target) {
    const history = this._ownerCache.get(key);
    if (history && target && !history.assignedOwner) history.assignedOwner = target;
    return history?.assignedOwner;
  }

  ownerCacheWindows(key, now) {
    return cacheWindows(this._ownerCache.get(key), now);
  }

  // The previous release stored efficiency by *display name*. Only a unique
  // local name can seed a classified account. New data is keyed by provider
  // and identity, independent of display order or aliases.
  restoreOwnerCache(key, names, savedHours, now) {
    if (this._ownerCache.has(key)) return;
    // Previous releases persisted per-name hourly telemetry. Multiple different
    // aliases of one holder each contributed separate requests to those buckets.
    const hours = {};
    for (const name of names) {
      for (const [hour, sample] of Object.entries(savedHours?.[name] || {})) {
        if (!sample || !['in', 'cr', 'cc', 'out'].every(f => Number.isFinite(sample[f]) && sample[f] >= 0)) continue;
        const total = hours[hour] ||= { in: 0, cr: 0, cc: 0, out: 0 };
        for (const field of ['in', 'cr', 'cc', 'out']) total[field] += sample[field];
      }
    }
    this._ownerCache.set(key, cacheHistoryFromHours(hours, now));
  }

  // ── Cycle lifecycle ─────────────────────────────────────────────────────────

  /** Mark the open cycles as partial (maxpool was down / an account was disabled).
   *  Called by the boot path when a gap is detected (B2), and by the disable hook. */
  markPartial(name, { disabled = false, reason = null } = {}) {
    const rec = this._accounts.get(name);
    if (!rec) return;
    for (const w of ['ses', 'wk']) {
      if (!rec[w].open) continue;
      // TWO INDEPENDENT axes, deliberately not collapsed: `complete:false` = maxpool
      // was down for part of the cycle; `disabledDuring` = the operator took the
      // account out of rotation. Setting both for a disable made the disabled flag
      // query-redundant and therefore untested (red-team F6-1) — each now excludes on
      // its own, and each is pinned by its own test.
      // `reason` ('maxpool-downtime', 'no-weekly-plan', …) rides along for display;
      // a bare-false (reason null) keeps the historic shape. It is NEVER
      // 'pre-v3-unverified' — that reason alone means "never trust this row"
      // (see tankStats' reason gate).
      if (disabled) rec[w].open.disabledDuring = true;
      else {
        rec[w].open.complete = false;
        if (reason != null && !rec[w].open.partialReason) rec[w].open.partialReason = reason;
      }
    }
  }

  /** Close the open cycle for a window (M5: clock-authoritative — the close is keyed
   *  on `endedAt`, which the caller derives from the reset stamp or the clock, and the
   *  cycle keeps its own book regardless of probe health). No-op if none open.
   *
   *  TANK (2026-08-25, owner-directed): the closed row records `finalUtilization` —
   *  the vendor's own fullness reading for the window at close. tank = tokens ÷ util
   *  is the CAPACITY of the plan, as distinct from the tokens we happened to deliver.
   *  Delivery measures demand; tank measures the plan. Both are recorded; the UI
   *  decides which to show. Recording happens on a best-effort basis here (the ledger
   *  keeps its own book — the caller passes the reading in, it does not poll). */
  closeCycle(name, window, endedAt = this._now(), { resetAt = null, finalUtilization = null } = {}) {
    const rec = this._accounts.get(name);
    if (!rec || !rec[window]?.open) return null;
    const open = rec[window].open;
    // The closing window's fullness is the HIGHEST reading the cycle saw, never
    // merely the latest: fullness only rises inside a window, so a caller's reading
    // BELOW the peak is the next window's, arrived before this close ran (measured
    // live 2026-10-13: one account closed a 3.1M-token week at "3% full" ⇒ a 105M tank —
    // the reading was the freshly-reset NEXT week's).
    if (Number.isFinite(open.peakUtilization)
        && !(Number.isFinite(finalUtilization) && finalUtilization >= open.peakUtilization)) {
      finalUtilization = open.peakUtilization;
    }
    // ONE CYCLE PER BOUNDARY CLOSURE — the structural backstop for the two-closer race
    // (round-2 F1). If both closers observe the SAME reset stamp within the same
    // rollover moment, the second close's tokens are a straddling tail of that same
    // window, so they FOLD INTO that cycle instead of becoming a tiny fabricated second
    // one that drags every average down. A LATER window reporting the same numeric stamp
    // value (clock coincidence) is distinguished by endedAt. Pinned by I3.
    const prev = rec[window].closed[rec[window].closed.length - 1];
    // Same boundary within a few seconds, not just byte-identical stamps: the two
    // closers can observe one rollover through slightly different stamps (jitter), and
    // an exact-match-only fold then admitted a 0.2-minute sliver as its own cycle.
    const sameBoundary = resetAt != null && prev
      && Math.abs((prev.resetAt ?? prev.endedAt) - resetAt) <= SAME_BOUNDARY_MS
      && Math.abs(prev.endedAt - endedAt) <= SAME_BOUNDARY_MS;
    if (sameBoundary && open.complete && !open.disabledDuring) {
      // Fold ONLY a complete tail: folding a partial/disabled tail would flip the
      // flags on the prior legitimate observation and ERASE it from the averages
      // (round 3, RT3-2) — strictly worse than leaving a tiny excluded cycle.
      // The fold ALSO takes the tail's tank reading if the prior row lacks one —
      // same boundary, same window, so the later reading is simply fresher.
      prev.tokens += open.tokensSoFar;
      if (prev.owner !== undefined || open.owner !== undefined) {
        const owners = [prev.owner, ...(prev.otherOwners || []), open.owner, ...(open.otherOwners || [])];
        if (owners.some(k => typeof k !== 'string')) { prev.owner = null; prev.otherOwners = []; } else {
          const [first, ...rest] = [...new Set(owners)];
          prev.owner = first; prev.otherOwners = rest;
        }
      }
      if (prev.finalUtilization == null && finalUtilization != null) prev.finalUtilization = finalUtilization;
      rec[window].open = null;
      return prev;
    }
    rec[window].closed.push({
      startedAt: open.startedAt,
      endedAt,
      tokens: open.tokensSoFar,
      complete: open.complete,
      disabledDuring: open.disabledDuring,
      ...(open.partialReason ? { partialReason: open.partialReason } : {}),
      ...(finalUtilization != null ? { finalUtilization } : {}),
      // Carried onto the closed row because tankStats needs it: a cycle observed from
      // its window START yields an EXACT tank; one we joined late yields a lower bound
      // (we only counted the tokens that flowed through maxpool, while the vendor's
      // percentage counts everything). Dropping it here made every tank read "bounded".
      ...(open.windowStartedAt != null ? { windowStartedAt: open.windowStartedAt } : {}),
      ...(open.peakReset ? { spansRefill: true } : {}),
      ...(open.refillReading ? { refillReading: { ...open.refillReading } } : {}),
      ...(open.owner !== undefined ? { owner: open.owner, otherOwners: open.otherOwners || [] } : {}),
      ...(open.samples?.length ? { samples: thin(open.samples) } : {}),
      axis: open.axis || 'io',
      ...(open.cacheRead !== undefined ? { cacheRead: open.cacheRead, cacheCreation: open.cacheCreation || 0 } : {}),
      ...(open.models ? { models: open.models } : {}),
      resetAt,
    });
    if (rec[window].closed.length > MAX_CYCLES_PER_WINDOW) rec[window].closed.shift();
    rec[window].open = null;
    return rec[window].closed[rec[window].closed.length - 1];
  }

  /**
   * ESTIMATED window capacity from live utilization: tokens observed in the OPEN
   * cycle ÷ the vendor's own fullness fraction (0..1). A window at 96% holding 812k
   * tokens implies a ~846k tank — no completed cycle needed. This is the same math the
   * user does in their head ("if 10% took A tokens, 100% is A×10") and it makes the
   * page useful from minute one, while completed cycles remain the precise column.
   *
   * Returns { tokens, utilization, fresh } or null when no estimate exists.
   *   null cases — utilization 0/unknown (0÷0), no accrual yet, or util ≥ 1 (the
   *   account is throttled; the fraction says nothing about the tank size).
   * `fresh` = the utilization reading and the accrual are from the same window
   * (utilization refreshes on probe/header; the open cycle closes at the boundary —
   * a stale util from the PREVIOUS window silently understates the estimate).
   */
  estimateFromUtilization(name, window, utilization) {
    if (!(utilization > 0) || !(utilization < 1)) return null;
    const open = this.openCycle(name, window);
    if (!open || !(open.tokensSoFar > 0)) return null;

    // DELTA METHOD (preferred). The absolute form (tokens ÷ utilization) silently
    // assumes we watched the WHOLE window — false whenever the ledger joined late (a
    // restart, a migration, a new account). Measured 2026-08-24: all four weekly
    // estimates joined 8.9-95h into their window, so every one understated the tank,
    // one by ~2x.
    //
    // Between two readings the tank is invariant, so pre-join usage cancels:
    //     tank = (tokens observed between them) / (u2 - u1)
    // No assumption about what happened before we started counting. Requires a rising
    // utilization AND tokens accrued across the same span; falls back to absolute when
    // we genuinely did watch from the start.
    const mark = this._utilMarks?.get(`${name}:${window}`);
    // WHOLE-WINDOW FIRST (audit D5, 2026-11-18): when the open cycle provably starts at
    // the window boundary, tokens/util is the EXACT observation — the delta form only
    // exists to cancel pre-join usage a late-joined ledger cannot see, and it amplifies
    // vendor whole-percent rounding (a 0.73->0.80 span ranged 1.42-2.08B on the same
    // account). Delta stays the fallback for late-joined windows.
    const wholeNow = open.startedAt != null && open.windowStartedAt != null
      && open.startedAt <= open.windowStartedAt + 60_000;
    if (!wholeNow && mark && utilization > mark.utilization) {
      const deltaTokens = open.tokensSoFar - mark.tokensSoFar;
      const deltaUtil = utilization - mark.utilization;
      // A meaningful denominator only: a 0.5pp move on a coarse-rounded percentage
      // (vendors report whole percents) turns rounding noise into a 200x multiplier.
      if (deltaTokens > 0 && deltaUtil >= 0.02) {
        return {
          tokens: Math.round(deltaTokens / deltaUtil),
          utilization, fresh: true, method: 'delta',
          basis: { deltaTokens, deltaUtil },
        };
      }
    }
    // Fresh = we can prove the reading and the accrual describe the SAME window: the
    // reading arrived after the open cycle began. A reading that predates the cycle (or
    // was never noted at all) describes the previous window — mark it and let the UI
    // caveat it, never silently trust it.
    const fresh = this._utilObservedAt > 0 && open.startedAt != null && this._utilObservedAt >= open.startedAt;
    // ABSOLUTE fallback. Only a LOWER BOUND unless we observed the window from its very
    // start — flagged so the UI can say "≥" rather than present a floor as the answer.
    return {
      tokens: Math.round(open.tokensSoFar / utilization),
      utilization, fresh, method: 'absolute', lowerBound: !wholeNow,
    };
  }

  /** Record when a utilization reading arrived, so estimateFromUtilization can tell
   *  same-window freshness from a stale previous-window reading. */
  noteUtilizationObserved(at = this._now(), marks = null) {
    this._utilObservedAt = at;
    // Snapshot (utilization, tokensSoFar) per account+window so the NEXT reading can be
    // differenced against it. `marks` is [{name, window, utilization}] from the caller,
    // which owns the per-account-type quota fields.
    if (!marks) return;
    this._utilMarks = this._utilMarks || new Map();
    for (const m of marks) {
      if (!Number.isFinite(m.utilization) || m.utilization < 0) continue;
      const open = this.openCycle(m.name, m.window);
      if (!open) continue;
      // PEAK: fullness only rises inside one window, so the highest reading a cycle
      // saw is its closing fullness (closeCycle prefers it over a later, lower one).
      if (!(m.utilization < 1)) continue;
      // A reading of 1.0 is the wall (throttled), not a fullness — the same reason
      // estimateFromUtilization refuses u>=1 — so it never becomes the peak.
      // A reading BELOW the peak by >=10pp means the tank was refilled under this
      // open cycle (a redeemed reset, or a rollover whose stamp arrived late): the
      // old peak no longer describes this window, so it is dropped rather than
      // left to divide the new window's tokens (red-team 2026-10-13, finding 2).
      if (Number.isFinite(open.peakUtilization) && open.peakUtilization - m.utilization >= 0.10) {
        open.peakUtilization = m.utilization;
        open.peakReset = true;
        open.samples = [];     // pre-refill readings describe a different tank
        delete open.refillReading;
      } else if (!Number.isFinite(open.peakUtilization) || m.utilization > open.peakUtilization) {
        open.peakUtilization = m.utilization;
      }
      // SAMPLE: {t, tokens (cumulative in-window), util, + cumulative cache/model counters}.
      // Only a CHANGED utilization is a new measurement: the first reading at a level is
      // the closest bracket of when that level was crossed; repeats add nothing.
      open.samples = open.samples || [];
      const lastS = open.samples[open.samples.length - 1];
      // Reports only: a smaller refill (two points or more) stays in the samples, where
      // thinning can drop it. Keep its first reading so a report never pairs two tanks.
      if (lastS && lastS.util - m.utilization >= REFILL_DROP - 1e-9) {
        open.refillReading = { t: at, tokens: open.tokensSoFar, util: m.utilization };
      }
      if (!lastS || lastS.util !== m.utilization) {
        open.samples.push({
          t: at, tokens: open.tokensSoFar, util: m.utilization,
          cr: open.cacheRead || 0, cc: open.cacheCreation || 0,
          ...(open.models ? { m: { ...open.models } } : {}),
        });
        if (open.samples.length > MAX_SAMPLES_PER_CYCLE * 2) open.samples = thin(open.samples);
      }
      const key = `${m.name}:${m.window}`;
      const prev = this._utilMarks.get(key);
      // Keep the OLDEST usable mark within this cycle: a wider span means a larger
      // denominator and less rounding sensitivity. Reset when the cycle rolls.
      if (!prev || prev.cycleStartedAt !== open.startedAt || m.utilization < prev.utilization) {
        this._utilMarks.set(key, {
          utilization: m.utilization, tokensSoFar: open.tokensSoFar,
          cycleStartedAt: open.startedAt, at,
        });
      }
    }
  }

  // ── Queries ─────────────────────────────────────────────────────────────────

  /** The columns the TUI renders: last, prev, prev1, avg3, avg10, allTime — over
   *  COMPLETE, not-disabled cycles only (D4/D5: partial and operator-disabled cycles
   *  are observations, not capacity). */
  windowStats(name, window) {
    const rec = this._accounts.get(name);
    // READ-TIME FLOOR. A cycle marked complete + never-disabled but spanning far less
    // than its window is junk from a writer bug — the live ledger held a 0.5-second /
    // 588-token "cycle" (clock-close and stamp-advance racing at one boundary, the fold
    // refused on an endedAt mismatch) and it dragged this account's Avg3 down ~188k.
    // Unlike the WRITE-time floor I tried first (reverted: it punished accounts that
    // were merely idle early in their window), at read time a genuinely short cycle is
    // already flagged complete:false by the writer — so a complete sub-floor cycle is
    // definitionally corrupt, never a real observation.
    const floor = (this._readFloorOverride ?? READ_FLOOR_MS)[window] ?? 0;
    // >= floor, with a 1s tolerance for the accrue-vs-close clock race (an accrue can
    // stamp Date.now() a tick AFTER the close computed its boundary, making a 0-span
    // cycle read as -1ms — found by debugging a D2 failure that only reproduced in-file).
    const closed = (rec?.[window]?.closed || []).filter(c =>
      c.complete && !c.disabledDuring && (c.endedAt - c.startedAt) >= floor - 1_000);
    if (!closed.length) return null;
    const avg = (arr) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null;
    const tokens = closed.map(c => c.tokens);
    return {
      last: closed[closed.length - 1].tokens,
      prev: closed.length >= 2 ? closed[closed.length - 2].tokens : null,
      prev1: closed.length >= 3 ? closed[closed.length - 3].tokens : null,
      avg3: avg(tokens.slice(-3)),
      avg10: avg(tokens.slice(-10)),
      allTime: avg(tokens),
      cycles: closed.length,
    };
  }

  /** Rolling-7d throughput (the no-weekly account's weekly figure). The window is
   *  keyed on CALENDAR days — [today-6 .. today] UTC — NOT "the last 7 buckets":
   *  buckets exist only where accrual happened, so a bucket-slice silently stretches
   *  across idle gaps and over-reports (red-team F4). A missing day contributes 0 by
   *  ABSENCE (present in dayKeys, absent from days) — and with MAX_DAY_BUCKETS=10 an
   *  idle day no longer even evicts; only real activity ages out. `partial` is true
   *  when any bucket in the window is flagged partial — the figure is ≤ observed. */
  /** TANK STATS — the CAPACITY of the plan, from the owner's own formula:
   *  tank = tokens delivered ÷ utilization at close, per cycle, averaged across
   *  cycles (2026-08-25, owner-directed). This measures the plan, not the demand:
   *  a cycle that delivered 812k at 96% and one that delivered 51k at 6% both say
   *  "~846k tank". Delivered-only averages (windowStats) measure demand and stay
   *  available separately.
   *
   *  Guards, because the raw formula lies in two ways:
   *  - We only count tokens that flowed THROUGH maxpool; a cycle whose vendor util
   *    includes spend we never saw (joined mid-window, or usage outside the proxy)
   *    yields a tank ≥ the truth but not equal to it. Only a cycle observed from its
   *    window start is exact; later ones are marked `lowerBound`.
   *  - Vendors report whole percents. At 3% full, 1pp of rounding = 33% error, so a
   *    reading below MIN_UTIL is excluded (rounding-dominated) rather than folded
   *    into the average as fake precision.
   *  Returns { avg, exact, n, bounded, last } or null when no usable readings. */
  tankStats(name, window) {
    return tankStatsFromCycles(this.closedCycles(name, window), window,
      { readFloor: this._readFloorOverride, ignoreCeiling: this._readFloorOverride != null });
  }

  /** Closed cycles of one account window (shallow copies). The tank reading set:
   *  partial cycles COUNT (a 7d window outlives every restart, so a complete-only gate
   *  deleted all weekly history — owner report 2026-10-13); disabledDuring and
   *  pre-v3-unverified are excluded in tankStatsFromCycles. */
  closedCycles(name, window) {
    return (this._accounts.get(name)?.[window]?.closed || []).map(c => ({ ...c }));
  }

  /** Bounded export for a linked pool (B1): closed cycles of one window, newest last,
   *  samples thinned. `est` carries this pool's own per-cycle estimate so a consumer
   *  that cannot re-derive it still has the slope-based number. */
  exportCycles(name, window, limit, owned = null) {
    const closed = (this._accounts.get(name)?.[window]?.closed || []).slice(-limit);
    return closed.map(c => {
      const e = cycleEstimate(c);
      const o = {
        startedAt: c.startedAt, endedAt: c.endedAt, resetAt: c.resetAt ?? null,
        axis: c.axis ?? 'io',
        tokens: c.tokens, complete: c.complete, disabledDuring: Boolean(c.disabledDuring),
        ...(c.partialReason ? { partialReason: c.partialReason } : {}),
        ...(c.spansRefill ? { spansRefill: true } : {}),
        ...refillFields(c),
        ...(Number.isFinite(c.finalUtilization) ? { finalUtilization: c.finalUtilization } : {}),
        ...(c.windowStartedAt != null ? { windowStartedAt: c.windowStartedAt } : {}),
        ...(e && e.method === 'slopes' ? { est: Math.round(e.tokens) } : {}),
        // Reports only: whether this pool proved the window belongs to the account.
        ...(owned ? { owned: Boolean(owned(c)) } : {}),
      };
      if (c.samples?.length) o.samples = exportSamples(c.samples);
      return o;
    });
  }

  /** The OPEN cycle of one window, export-shaped (audit D3, 2026-11-18): mirror rows
   *  need the running week to show a live Current, and today the export carries closed
   *  cycles only — so every cloud row could only ever show history, never the live
   *  number. Shape mirrors exportCycles plus { tokensSoFar, peakUtilization, est } so
   *  the consumer can compute its own slope or trust the exporter's estimate. */
  exportOpenCycle(name, window, owned = null) {
    const o = this.openCycle(name, window);
    if (!o || !(o.tokensSoFar > 0)) return null;
    // TWO qualifying segments already agree on the tank to within vendor rounding;
    // demanding three drops a 2-segment open week (the exporter's own live estimate
    // would be withheld for no reason — the consumer falls back to absolute anyway).
    const est = segmentSlopes(o.samples || []);
    return {
      startedAt: o.startedAt,
      disabledDuring: Boolean(o.disabledDuring), peakReset: Boolean(o.peakReset),
      ...refillFields(o),
      ...(owned ? { owned: Boolean(owned(o)) } : {}),
      ...(o.windowStartedAt != null ? { windowStartedAt: o.windowStartedAt } : {}),
      tokensSoFar: o.tokensSoFar,
      ...(Number.isFinite(o.peakUtilization) ? { peakUtilization: o.peakUtilization } : {}),
      ...(est.length >= 2 ? { est: Math.round(median(est)) } : {}),
      ...(o.samples?.length ? { samples: exportSamples(o.samples) } : {}),
    };
  }

  rollingThroughput(name, days = 7) {
    const rec = this._accounts.get(name);
    if (!rec) return { tokens: 0, partial: false };
    // The window is anchored on the ledger's OWN clock — the last `days` CALENDAR days
    // ending today. An earlier "latest recorded day" anchor reported a weeks-old window
    // as if it were current (idle GLM fallback showed a stale 25M "7d volume" with no
    // disclosure — red-team round 2, F2). Now: idle → 0, honestly.
    const today = new Date(this._now()).toISOString().slice(0, 10);
    const cutoff = this._utcDayMinus(today, Math.min(days - 1, MAX_DAY_BUCKETS - 1));
    let tokens = 0, partial = false;
    for (const [d, v] of Object.entries(rec.days)) {
      if (d >= cutoff && d <= today) { tokens += v.tokens; if (v.partial) partial = true; }
    }
    return { tokens, partial };
  }

  _utcDayMinus(day, n) {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
  }

  // A released worker reports only observations made after its final snapshot.
  // No account identifiers outside the local state directory or closed cycles travel.
  static drainDelta(beforePayload, afterPayload) {
    const changed = {};
    for (const [name, after] of Object.entries(afterPayload?.accounts || {})) {
      const before = beforePayload?.accounts?.[name] || {};
      const delta = {};
      const cacheHistory = mergeCacheDelta(null, before.cacheHistory, after.cacheHistory);
      if (cacheHistory) delta.cacheHistory = cacheHistory;
      for (const window of ['ses', 'wk']) {
        const current = after[window]?.open, prior = before[window]?.open;
        if (!current) continue;
        const tokens = current.tokensSoFar - (prior?.startedAt === current.startedAt ? prior.tokensSoFar : 0);
        if (tokens > 0) delta[window] = { startedAt: current.startedAt, lastAccrualAt: current.lastAccrualAt, tokens,
          owner: typeof current.owner === 'string' ? current.owner : null, otherOwners: current.otherOwners || [] };
      }
      for (const [day, value] of Object.entries(after.days || {})) {
        const tokens = value.tokens - (before.days?.[day]?.tokens || 0);
        if (tokens > 0) (delta.days ||= {})[day] = tokens;
      }
      if (Object.keys(delta).length) changed[name] = delta;
    }
    const owners = {};
    for (const [key, after] of Object.entries(afterPayload?.ownerCache || {})) {
      const delta = mergeCacheDelta(null, beforePayload?.ownerCache?.[key], after);
      if (delta) owners[key] = delta;
    }
    return { accounts: changed, owners };
  }

  applyDrain(delta, id) {
    if (id && this.appliedDrains.has(id)) return;
    const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
    const validCounter = value => Number.isFinite(value) && value >= 0;
    const updateCache = (current, change) => {
      const vector = value => Array.isArray(value) && value.length === 4 && value.every(validCounter);
      if (!isRecord(change) || !vector(change.total) || !Number.isFinite(change.since) || !isRecord(change.minutes)
        || !Object.entries(change.minutes).every(([minute, counts]) => /^\d+$/.test(minute) && vector(counts))) {
        throw new InvalidCapacityDrain('Invalid capacity cache drain');
      }
      // A cache history can span a week of minutes. Only the minute vectors
      // named by the retiring worker can change.
      const copy = current && { ...current, total: [...current.total], minutes: { ...current.minutes } };
      if (copy) for (const minute of Object.keys(change.minutes)) {
        if (copy.minutes[minute]) copy.minutes[minute] = [...copy.minutes[minute]];
      }
      return mergeCacheDelta(copy, null, change);
    };
    if (!isRecord(delta) || (delta.accounts != null && !isRecord(delta.accounts))
      || (delta.owners != null && !isRecord(delta.owners))) throw new InvalidCapacityDrain('Invalid capacity drain');
    const ownerUpdates = new Map(), accountUpdates = new Map();
    for (const [key, change] of Object.entries(delta.owners || {})) {
      ownerUpdates.set(key, updateCache(this._ownerCache.get(key), change));
    }
    for (const [name, changes] of Object.entries(delta.accounts || {})) {
      if (!isRecord(changes)) throw new InvalidCapacityDrain('Invalid capacity account drain');
      const existing = this._accounts.get(name);
      const rec = existing ? { ...existing } : { ses: { open: null, closed: [] }, wk: { open: null, closed: [] }, days: {} };
      if (changes.cacheHistory) rec.cacheHistory = updateCache(rec.cacheHistory, changes.cacheHistory);
      for (const window of ['ses', 'wk']) {
        const open = rec[window].open;
        const change = changes[window];
        // A window that rolled during the drain must never be reopened or charged again.
        if (!change) continue;
        if (!isRecord(change) || !validCounter(change.tokens) || !Number.isFinite(change.startedAt)
          || (change.lastAccrualAt != null && !Number.isFinite(change.lastAccrualAt))) throw new InvalidCapacityDrain('Invalid capacity window drain');
        if (!open || change.startedAt !== open.startedAt) continue;
        // Different or unknown owners leave the merged window unproven for reports.
        const owners = [open.owner, ...(open.otherOwners || []), change.owner, ...(Array.isArray(change.otherOwners) ? change.otherOwners : [])];
        const known = owners.every(k => typeof k === 'string') ? [...new Set(owners)] : null;
        rec[window] = { ...rec[window], open: { ...open, tokensSoFar: open.tokensSoFar + change.tokens,
          lastAccrualAt: Math.max(open.lastAccrualAt || 0, change.lastAccrualAt || 0),
          owner: known ? known[0] : null, otherOwners: known ? known.slice(1) : [] } };
      }
      if (changes.days != null) {
        if (!isRecord(changes.days)) throw new InvalidCapacityDrain('Invalid capacity day drain');
        rec.days = { ...rec.days };
        for (const [day, tokens] of Object.entries(changes.days)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !validCounter(tokens)) throw new InvalidCapacityDrain('Invalid capacity day drain');
          const bucket = rec.days[day] || { tokens: 0, partial: false };
          rec.days[day] = { ...bucket, tokens: bucket.tokens + tokens };
        }
      }
      accountUpdates.set(name, rec);
    }
    for (const [key, history] of ownerUpdates) if (history) this._ownerCache.set(key, history);
    for (const [name, rec] of accountUpdates) this._accounts.set(name, rec);
    if (id) this.appliedDrains.add(id);
  }

  /** Merge a worker's handoff delta into `basePayload`. `now` is optional; without it the
   *  ledger reads the wall clock, which drops history older than its retention window. A
   *  caller that accrues against a frozen clock (a test, a replay) passes the same clock. */
  static mergeDelta(basePayload, beforePayload, afterPayload, { now = () => Date.now() } = {}) {
    const ledger = CapacityLedger.fromSerialized(basePayload, { now });
    ledger.applyDrain(CapacityLedger.drainDelta(beforePayload, afterPayload));
    return ledger.serialize();
  }

  dayKeys(name) { return Object.keys(this._accounts.get(name)?.days || {}).sort(); }
  openCycle(name, window) { return this._accounts.get(name)?.[window]?.open || null; }
  accounts() { return [...this._accounts.keys()]; }
  markDayPartial(name, utcDay) {
    const rec = this._accounts.get(name);
    if (rec?.days[utcDay]) rec.days[utcDay].partial = true;
  }
}
