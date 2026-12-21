// Limits held where the account lives (routing-settings design, sections 2, 4 and stage 6).
//
// A cloud account's limits are the cloud's (owner decision 2026-12-14, no override): a Mac
// mirror of a cloud account reads the cloud's cutoff, weekly bands and the account's own
// pause point from the cloud's status, validated here. A value the cloud did not send, or
// sent in a shape this version does not understand, is null, and the mirror keeps this
// pool's value exactly as before: nothing here invents a default.
//
// The measurement (stage 6) records, at the pool that owns an account, the 5-hour reading
// at each dispatch and whether a newer reading arrived while the reply ran: how often an
// account was near or past its pause point when a chat started, how old the reading was,
// and how often a running reply carried the account across it. Counts only: no account
// name, no request, no person, bounded to the last 24 hours.

import { sessionThresholdOf } from './move-table.js';
import { ROUTING_SETTINGS_VERSION } from './routing-settings.js';

const fraction = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1 ? v : null);
const openFraction = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1 ? v : null);

/** The account's own 5-hour pause point from its config entry or a status row, or null. */
export { sessionThresholdOf };

/** The cloud's weekly bands, all four or none: soft ≤ reserve ≤ critical ≤ exhausted, each
 *  in (0, 1]. A partial or disordered set is not reported, so cloud and local bands never mix. */
function readBands(wb) {
  if (!wb || typeof wb !== 'object') return null;
  const soft = fraction(wb.soft?.value);
  const reserve = fraction(wb.reserve?.value);
  const critical = fraction(wb.critical?.value);
  const exhausted = fraction(wb.exhausted?.value);
  if (soft == null || reserve == null || critical == null || exhausted == null) return null;
  if (!(soft <= reserve && reserve <= critical && critical <= exhausted)) return null;
  return { soft, reserve, critical, exhausted };
}

/** The limits a linked pool applies to its own accounts, as its status reports them:
 *  { pausePoint, bands }. `pausePoint` is the cutoff for Claude and ChatGPT accounts (from
 *  routingSettings, else the `switchThreshold` every status has carried); `bands` the weekly
 *  bands (routingSettings only). Each is null when not reported. */
export function readCloudLimits(status) {
  const rs = status?.routingSettings;
  const reported = rs && typeof rs === 'object' && rs.version === ROUTING_SETTINGS_VERSION ? rs : null;
  const pausePoint = fraction(reported?.pausePoint?.value) ?? fraction(status?.switchThreshold);
  return { pausePoint, bands: readBands(reported?.weeklyBands) };
}

/** One status row's account-owned limits, validated: the cap, its mode, its ceiling and ramp,
 *  and the account's own pause point. Anything out of range reads as not set. */
export function readCloudAccountLimits(row) {
  const capUtilization = openFraction(row?.capUtilization);
  const ramp = row?.capRampStart;
  return {
    capUtilization,
    capMode: capUtilization == null ? null : (row?.capMode === 'fixed' ? 'fixed' : 'dynamic'),
    capCeiling: openFraction(row?.capCeiling),
    capRampStart: typeof ramp === 'number' && Number.isFinite(ramp) && ramp >= 0 && ramp < 1 ? ramp : null,
    sessionThreshold: sessionThresholdOf(row),
  };
}

// ── Measurement (stage 6) ────────────────────────────────────────────────────────────────
export const QUOTA_OBSERVATIONS_VERSION = 1;
export const OBSERVATION_WINDOW_HOURS = 24;
const HOUR_MS = 3_600_000;
/** A reset stamp that moved by more than this is a new window, not jitter. */
const WINDOW_MOVE_MS = 60_000;
/** "Near" the pause point: within this many points below it when the chat started. */
export const NEAR_PAUSE = 0.05;
const FAMILIES = new Set(['claude', 'zai', 'kimi', 'codex']);
const AGE_BUCKETS = [['under1m', 60_000], ['under5m', 300_000], ['under30m', 1_800_000], ['older', Infinity]];
const RISE_BUCKETS = [['none', 0], ['upTo1', 0.01], ['upTo3', 0.03], ['upTo5', 0.05], ['over5', Infinity]];

const clamp01 = (v) => Math.max(0, Math.min(1, v));

/** The 5-hour reading of one account as it stands: utilization, its window's reset stamp and
 *  when it was measured: `fiveHourReadAt`, stamped by the pool's own quota writers for every
 *  5-hour reading they receive (the same number again included). A header or probe with no
 *  5-hour meter, or a window that stores no reading, leaves it alone, so another quota's
 *  arrival never makes an old 5-hour reading look new. A reading this pool never stamped
 *  (restored from before the stamp existed) has no time. Reads only. */
export function fiveHourReading(account) {
  const q = account?.quota || {};
  const provider = account?.type === 'provider';
  const util = provider ? q.providerSes : q.unified5h;
  const resetAt = provider ? q.providerSesReset : q.unified5hReset;
  const at = Number(q.fiveHourReadAt) || 0;
  return {
    util: typeof util === 'number' && Number.isFinite(util) ? clamp01(util) : null,
    resetAt: typeof resetAt === 'number' && Number.isFinite(resetAt) ? resetAt : null,
    at: at > 0 ? at : null,
  };
}

const emptyCounts = () => ({
  dispatches: 0,
  noReading: 0,
  readingAge: { under1m: 0, under5m: 0, under30m: 0, older: 0, unknown: 0 },
  atDispatch: { below: 0, near: 0, atOrPast: 0 },
  newReadingDuringReply: 0,
  windowRolled: 0,
  rise: { none: 0, upTo1: 0, upTo3: 0, upTo5: 0, over5: 0 },
  crossedDuringReply: 0,
  noReadingAtRelease: 0,
  noReplyBaseline: 0,
});

const addCounts = (into, from) => {
  for (const [k, v] of Object.entries(from)) {
    if (typeof v === 'number') into[k] += v;
    else for (const [kk, vv] of Object.entries(v)) into[k][kk] += vv;
  }
};

/**
 * Counts of 5-hour readings at dispatch and during replies, per provider family, in hourly
 * buckets over the last OBSERVATION_WINDOW_HOURS. Memory is bounded: at most
 * OBSERVATION_WINDOW_HOURS + 1 buckets per family. Holds no identifier of any kind.
 */
export class QuotaObservations {
  constructor() {
    this._hours = new Map();   // hour index → Map(family → counts)
  }

  /** The snapshot to keep on a lease at dispatch: numbers and the family only. */
  /** The snapshot to keep on a lease at dispatch: numbers and the family only. `util` is
   *  the reading ADMISSION saw; the reply's own first reading is set on it later as
   *  `base` (see setBaseline), and "during the reply" is measured from that. */
  dispatch(family, reading, pausePoint, now = Date.now()) {
    if (!FAMILIES.has(family) || !(Number.isFinite(pausePoint) && pausePoint > 0)) return null;
    return { family, util: reading?.util ?? null, resetAt: reading?.resetAt ?? null, at: reading?.at ?? null, pause: pausePoint, t0: now, base: null };
  }

  /** The reply's own first reading (the first quota write of the lease that serves it, which
   *  the proxy applies right after the first upstream byte). Taken once per snapshot: the
   *  admission-time headers a reply carries describe the window BEFORE this reply, so they
   *  are where the reply starts, not a reading taken while it ran. */
  setBaseline(snap, reading, firstByteAt) {
    if (!snap || snap.base || !Number.isFinite(firstByteAt)) return;
    snap.base = { util: reading?.util ?? null, resetAt: reading?.resetAt ?? null, at: reading?.at ?? null, firstByteAt };
  }

  /** Book one finished dispatch: its snapshot and the reading as it stands at release. Each
   *  snapshot is booked once by its caller, which drops it afterwards. */
  book(snap, end, now = Date.now()) {
    if (!snap || !FAMILIES.has(snap.family)) return;
    const c = this._bucket(snap.family, now);
    c.dispatches++;
    if (snap.util == null) {
      c.noReading++;
    } else {
      c.atDispatch[snap.util >= snap.pause ? 'atOrPast' : snap.util >= snap.pause - NEAR_PAUSE ? 'near' : 'below']++;
    }
    if (snap.at == null) c.readingAge.unknown++;
    else {
      const age = Math.max(0, snap.t0 - snap.at);
      c.readingAge[AGE_BUCKETS.find(([, max]) => age < max)[0]]++;
    }
    // "During the reply" is measured from the reply's own first reading (base), and only for
    // a reading TAKEN after both the first upstream byte and that baseline. Without a
    // baseline the proxy applied no quota write for this reply (no first byte, a refusal
    // before any header), so nothing can be said about it: counted apart, never as "no new
    // reading". Measuring from dispatch instead counted the reply's own admission-time
    // headers as a reading taken during it.
    if (!snap.base) { c.noReplyBaseline++; return; }
    const b = snap.base;
    const since = Math.max(snap.t0, Number.isFinite(b.at) ? b.at : -Infinity, Number.isFinite(b.firstByteAt) ? b.firstByteAt : -Infinity);
    if (!(Number.isFinite(end?.at) && end.at > since)) return;
    if (end.util == null) { c.noReadingAtRelease++; return; }
    c.newReadingDuringReply++;
    const rolled = b.resetAt != null && end.resetAt != null && Math.abs(end.resetAt - b.resetAt) > WINDOW_MOVE_MS;
    if (rolled) { c.windowRolled++; return; }
    if (b.util == null) return;
    const rise = end.util - b.util;
    // A hair of slack so float noise (0.92 − 0.88 = 0.04000000000000004) never flips a bucket.
    c.rise[RISE_BUCKETS.find(([, max]) => rise <= max + 1e-9)[0]]++;
    if (b.util < snap.pause && end.util >= snap.pause) c.crossedDuringReply++;
  }

  _bucket(family, now) {
    const hour = Math.floor(now / HOUR_MS);
    let fams = this._hours.get(hour);
    if (!fams) {
      fams = new Map();
      this._hours.set(hour, fams);
      for (const h of this._hours.keys()) if (h <= hour - OBSERVATION_WINDOW_HOURS) this._hours.delete(h);
    }
    let c = fams.get(family);
    if (!c) { c = emptyCounts(); fams.set(family, c); }
    return c;
  }

  /** The last OBSERVATION_WINDOW_HOURS, per family and in total. */
  summary(now = Date.now()) {
    const hour = Math.floor(now / HOUR_MS);
    const families = {};
    const total = emptyCounts();
    let first = null;
    for (const [h, fams] of this._hours) {
      if (h <= hour - OBSERVATION_WINDOW_HOURS || h > hour) continue;
      if (first == null || h < first) first = h;
      for (const [family, c] of fams) {
        families[family] ||= emptyCounts();
        addCounts(families[family], c);
        addCounts(total, c);
      }
    }
    return {
      version: QUOTA_OBSERVATIONS_VERSION,
      windowHours: OBSERVATION_WINDOW_HOURS,
      nearPause: NEAR_PAUSE,
      since: first == null ? null : new Date(first * HOUR_MS).toISOString(),
      families,
      total,
    };
  }
}
