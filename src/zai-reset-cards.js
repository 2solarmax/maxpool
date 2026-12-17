/**
 * z.ai Quota Reset Cards — list + redeem, via the same API key the quota poller
 * already uses. Zero browser, zero captcha (the exact pain that motivated this:
 * ~6 provider accounts, each a manual web login with an aggressive captcha to
 * check for a card that usually isn't there).
 *
 * Endpoints (verified live 2026-09-30):
 *   GET  /api/biz/customer-package-reset/list?targetType=PERSONAL
 *        -> data.fiveHourResets[] / weekResets[], each {recordId, grantType,
 *           expireTime 'YYYY-MM-DD HH:mm:ss' (Beijing, UTC+8), available}
 *   POST /api/biz/customer-package-reset/use
 *        body {recordId, targetType:'PERSONAL', resetType:'WEEK'|'FIVE_HOUR',
 *              requestId}  -> envelope; data echoes the recordId on success
 *
 * Semantics measured live:
 *   - a WEEKLY card ALSO refills the 5h window (z.ai docs) — never spend a weekly
 *     card on a 5h wall.
 *   - `requestId` is the idempotency key: a retry with the SAME id cannot burn a
 *     second card. We derive it deterministically from recordId so any retry of a
 *     failed redeem is automatically safe.
 *   - the envelope returns HTTP 200 with success:false on failure — always check
 *     the envelope, never the status code.
 *   - an unavailable/expired/foreign card returns code 400 "The specified reset
 *     attempt is unavailable. Refresh and try again".
 *   - invalid resetType vocabulary yields 400 "Unsupported reset type: X" (safe
 *     probe that cannot spend anything).
 */
import { createHash } from 'node:crypto';
import { retryAfterAt } from './oauth.js';

const BASE = 'https://api.z.ai/api/biz/customer-package-reset';
const LIST_URL = `${BASE}/list?targetType=PERSONAL`;
const USE_URL = `${BASE}/use`;

/** 'YYYY-MM-DD HH:mm:ss' (z.ai has no timezone suffix; it is UTC+8) -> epoch ms. */
export function parseCardExpiry(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  // z.ai timestamps are BEIJING time (UTC+8), not UTC. Measured 2026-10-01: a card
  // redeemed at 16:08:43 UTC came back as lastWeekResetTime "00:08:44" next day, and
  // the weekly window it opened ends exactly 7d after 16:08:43 UTC. Reading these as
  // UTC put every expiry 8 hours LATE — the dying-value rule would fire 8h too late
  // and a card would look valid for 8h after it died.
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600_000;
}

/** Normalize a raw card array -> [{recordId, grantType, expiresAt, expired}], available only. */
function normalizeCards(arr, now = Date.now()) {
  const out = [];
  for (const c of (Array.isArray(arr) ? arr : [])) {
    if (!c || c.available !== true) continue;
    const recordId = Number(c.recordId);
    if (!Number.isFinite(recordId)) continue;
    const expiresAt = parseCardExpiry(c.expireTime);
    out.push({ recordId, grantType: typeof c.grantType === 'string' ? c.grantType : undefined, expiresAt, expired: expiresAt != null && expiresAt <= now });
  }
  // Soonest-expiring first — that's the one to spend first.
  out.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return out;
}

/** List this account's available reset cards. Zero-spend read.
 *  Returns { fiveHour: [], weekly: [] } | { error }.
 *  DRIFT (A4, 2026-11-10): a 200 whose expected arrays are missing, or whose raw
 *  entries all vanish in normalization (renamed field), is reported as an ERROR —
 *  never as an empty "good" list that overwrites the last known cards. */
export async function listResetCards(token, { signal, fetchImpl = fetch } = {}) {
  if (!token) return { error: 'no token' };
  try {
    const res = await fetchImpl(LIST_URL, {
      headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' },
      signal,
    });
    if (res.status === 401) return { error: 'unauthorized' };
    const data = await res.json();
    if (data?.code !== 200 || !data?.data) {
      return { error: `bad_envelope${data?.code != null ? ' code=' + data.code : ''}` };
    }
    const now = Date.now();
    const fiveHour = normalizeCards(data.data.fiveHourResets, now);
    const weekly = normalizeCards(data.data.weekResets, now);
    // Drift guard: the raw arrays are the expected shape; if either is missing, or
    // raw entries exist but none survived normalization, the schema moved. An
    // `available:false` entry is LEGITIMATELY dropped by normalizeCards — only
    // entries that claim to be available count toward the drift check.
    const rawFive = Array.isArray(data.data.fiveHourResets) ? data.data.fiveHourResets : null;
    const rawWeek = Array.isArray(data.data.weekResets) ? data.data.weekResets : null;
    if (rawFive == null || rawWeek == null) {
      return { error: 'drift: expected arrays missing' };
    }
    const availableRaw = [...rawFive, ...rawWeek].filter(c => c && c.available !== false).length;
    if (availableRaw > 0 && fiveHour.length + weekly.length === 0) {
      return { error: `drift: ${availableRaw} raw entr${availableRaw === 1 ? 'y' : 'ies'}, 0 kept` };
    }
    // Either type of manual reset can invalidate a pending session measurement.
    const lastResetAt = Math.max(parseCardExpiry(data.data.lastFiveHourResetTime) || 0,
      parseCardExpiry(data.data.lastWeekResetTime) || 0);
    return { fiveHour, weekly, source: 'zai', ...(lastResetAt ? { lastResetAt } : {}) };
  } catch (err) {
    return { error: err.message || String(err) };
  }
}

/** Deterministic requestId for a card: retries of the SAME redeem are idempotent
 *  server-side, so a network blip mid-redeem can never double-spend. The account
 *  key scopes it too — recordIds collide across z.ai accounts (card 9 on two
 *  accounts, 2026-10-23); z.ai idempotency measured per-account, but scoping keeps the
 *  two accounts' keys distinct even if that assumption ever changes (red-team).
 *  accountKey never changes semantics for a given account, so retries stay stable. */
function requestIdFor(recordId, accountKey = '') {
  const h = createHash('sha256').update(`maxpool-zai-card-${accountKey}-${recordId}`).digest('hex').slice(0, 24);
  return `maxpool-${h}`;
}

/** Redeem one card. NEVER retries on the wire here (the idempotency key makes a
 *  caller-level retry safe). Returns { ok:true, recordId } | { ok:false, error, code }. */
export async function redeemResetCard(token, recordId, resetType, { grantType, accountKey = '', signal, fetchImpl = fetch } = {}) {
  if (resetType !== 'WEEK' && resetType !== 'FIVE_HOUR') {
    return { ok: false, error: `invalid resetType ${resetType}` };
  }
  if (!Number.isFinite(recordId)) return { ok: false, error: 'invalid recordId' };
  try {
    // grantType is REQUIRED (2026-10-23): z.ai started rejecting card redeems without
    // it ("The specified reset attempt is unavailable") — their web UI sends
    // {targetType, resetType, recordId, requestId, grantType:'GLOBAL'}. A bogus
    // grantType answers "Unsupported coupon grant type" without spending anything.
    const body = {
      recordId, targetType: 'PERSONAL', resetType,
      requestId: requestIdFor(recordId, accountKey),
    };
    if (grantType) body.grantType = grantType;
    const res = await fetchImpl(USE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => null);
    if (data?.success === true && (data.code === 200 || data.code === 0)) {
      return { ok: true, recordId, data: data.data ?? null };
    }
    return {
      ok: false,
      error: data?.msg || `envelope code ${data?.code} (HTTP ${res.status})`,
      code: data?.code ?? null,
      ...(res.headers?.get?.('retry-after') ? { retryAt: retryAfterAt(res.headers.get('retry-after')) } : {}),
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

// z.ai's own hourly per-account model-call counts (zero-spend monitor read). The
// labels are UTC+8 ("YYYY-MM-DD HH:mm"); outside-usage.js converts. Consumed by
// the outside-usage detector (2026-10-27) — never by routing.
const MODEL_USAGE_URL = 'https://api.z.ai/api/monitor/usage/model-usage';
const zaiStamp = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');

/** Fetch the last `hours` (default 26) of z.ai hourly model-call counts for a key.
 *  Returns the raw `data` ({x_time, modelCallCount, ...}) or null on any failure. */
export async function fetchZaiModelUsage(token, { hours = 26, now = Date.now(), signal, fetchImpl = fetch } = {}) {
  if (!token) return null;
  try {
    const q = new URLSearchParams({ startTime: zaiStamp(now - hours * 3600_000), endTime: zaiStamp(now) });
    const res = await fetchImpl(`${MODEL_USAGE_URL}?${q}`, {
      headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json', 'Accept-Language': 'en-US' },
      signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.code === 200 && data?.data ? data.data : null;
  } catch {
    return null;
  }
}
