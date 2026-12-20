// Operator-only display data. Neither the registry nor the probe terms live in
// account status, link snapshots or the persisted usage ledger.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { credentialFp } from './pool-link.js';

const observed = new WeakMap();
// Marks a renewal amount that is not what was paid for the current period.
const quoteOnly = new WeakSet();
export const isRenewalQuote = term => quoteOnly.has(term) || term?.renewalQuote === true;
const files = new Map();
const MAX_BYTES = 2 * 1024 * 1024;
const REFRESH_MS = 30_000;
const cadences = new Map([
  ['monthly', 'monthly'], ['quarterly', 'quarterly'],
  ['annual', 'annual'], ['annually', 'annual'], ['yearly', 'annual'],
]);

function vendor(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (key === 'z.ai' || key === 'glm') return 'zai';
  if (key === 'claude') return 'anthropic';
  return key || null;
}

function amount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function renewalDate(value) {
  if (typeof value !== 'string') return null;
  const date = /^(\d{4}-\d\d-\d\d)(?:$|[ T]\d{2}:\d{2})/.exec(value)?.[1];
  const ms = date && Date.parse(date + 'T00:00:00Z');
  return date && Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date + 'T') ? date : null;
}

// An end date implies no future charge. Validate the entire provider timestamp,
// not just a plausible date at the front. Keep the provider's calendar day.
function endDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/.test(value)) return null;
  return renewalDate(value);
}

function terms(sub) {
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return null;
  const status = String(sub.status || 'VALID').toUpperCase();
  const stopped = [false, 0, '0', 'false'].includes(sub.auto_renew);
  const price = (!stopped ? amount(sub.renew_price) : null) ?? amount(sub.price);
  const currency = typeof sub.currency === 'string' && /^[a-z]{3}$/i.test(sub.currency)
    ? sub.currency.toUpperCase() : null;
  const cadence = cadences.get(String(sub.cycle ?? '').toLowerCase()) ?? null;
  const nextRenewal = stopped ? null : renewalDate(sub.next_renew);
  // A plan with auto-renew off still has a last paid day. A registry may name it paid_through;
  // the z.ai list reports the same day as its next renew time. It is when access ends, never
  // a charge, so it travels as endsOn and never as nextRenewal.
  const endsOn = stopped ? endDate(sub.paid_through ?? sub.next_renew) : null;
  if (status !== 'VALID') {
    if (status !== 'EXPIRED' || !endsOn || endsOn >= new Date().toISOString().slice(0, 10)) return null;
    return { price: null, currency: null, cadence: null, nextRenewal: null, endsOn };
  }
  const row = { price, currency, cadence, nextRenewal, ...(endsOn ? { endsOn } : {}) };
  if (price != null && price !== amount(sub.price)) {
    quoteOnly.add(row);
    // The same mark as a property of the row, so a report that merges rows can carry it
    // without it counting as a fact of the term or travelling with serialized data.
    Object.defineProperty(row, 'renewalQuote', { value: true });
  }
  return row;
}

// Preserve undated companions so that one stopped plan cannot hide an unknown
// charge. An entirely blank source must still yield to the next source.
function hasDetails(row) {
  return row.price !== null || row.cadence || row.nextRenewal || row.endsOn;
}

// A stale status can outlive the paid day. Decide at read time, not when
// caching a provider response. Keep mixed sources intact for analytics.
function currentRows(rows, today) {
  return rows.filter(row => !row.endsOn || row.endsOn >= today);
}

function readRegistry(file) {
  let fd;
  const byAccount = new Map();
  try {
    // Check the *opened* file before reading. Never open a FIFO in blocking
    // mode or follow a substituted symlink. Only the owning OS user may read it.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (typeof process.getuid !== 'function' || !stat.isFile() || stat.uid !== process.getuid()
        || (stat.mode & 0o077) || stat.size > MAX_BYTES) return byAccount;
    const data = Buffer.alloc(stat.size);
    let bytes = 0;
    while (bytes < data.length) {
      const n = readSync(fd, data, bytes, data.length - bytes, bytes);
      if (!n) return byAccount;
      bytes += n;
    }
    const rows = JSON.parse(data.toString('utf8'));
    if (!Array.isArray(rows)) return byAccount;
    for (const row of rows) {
      const provider = vendor(row?.vendor);
      const name = row?.maxpool_account ?? row?.account;
      if (!provider || typeof name !== 'string' || !name || !Array.isArray(row.subscriptions)) continue;
      const entries = row.subscriptions.map(terms).filter(Boolean);
      if (!entries.length) continue;
      const key = JSON.stringify([provider, name]);
      const previous = byAccount.get(key) || [];
      byAccount.set(key, previous.concat(entries));
    }
  } catch {
    // Missing, unreadable or malformed private settings never interrupt the TUI.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return byAccount;
}

function registry(file) {
  const now = Date.now();
  const cached = files.get(file);
  if (cached && now - cached.time < REFRESH_MS) return cached.rows;
  const rows = readRegistry(file);
  files.set(file, { time: now, rows });
  return rows;
}

/** Reuse the existing z.ai probe. Keep only display fields, without adding
 * billing data to the runtime account that status/link serializers receive. */
export function rememberZaiTerms(account, subscriptions) {
  if (!account?.credential || account.remote || account.provider !== 'zai' || !Array.isArray(subscriptions)) return;
  const rows = subscriptions.map(s => terms({
    status: s.status, price: s.actualPrice, renew_price: s.autoRenew === true ? s.renewPrice : null, currency: s.currency,
    cycle: s.billingCycle, auto_renew: s.autoRenew,
    // Without a known flag the provider date cannot distinguish renewal from expiry.
    next_renew: typeof s.autoRenew === 'boolean' ? s.nextRenewal : null,
  })).filter(Boolean);
  observed.set(account, { fingerprint: credentialFp(account.credential), rows });
}

/** One row per current subscription, or known past ends if none remain. Link-scoped registry entries are explicitly
 * configured on the viewing machine. A remote's self-reported plan is never read. */
export function subscriptionTermsFor(config, account, { allSources = false } = {}) {
  if (!account) return [];
  const pool = account.remote ? account.remote.linkName : null;
  if (account.remote && !pool) return [];
  const provider = vendor(account.provider || (account.type === 'oauth' ? 'anthropic' : null));
  const name = account.remote ? account.remote.remoteName : account.name;
  if (!provider || !name) return [];
  const today = new Date().toISOString().slice(0, 10);
  let past = [];
  let uncertain = null;
  // With `allSources`, every source that carries a row is reported instead of the
  // first current one, so a caller can reconcile a registry row with the account's
  // own plan. The default form is unchanged.
  const found = [];
  // Only current details can win outright. Remember incomplete sources for
  // analytics, but keep looking for a definite charge before returning them.
  function select(rows) {
    if (!rows?.length) return null;
    found.push(rows);
    const current = currentRows(rows, today);
    if (current.some(hasDetails)) return rows;
    if (current.length) uncertain ??= rows.some(hasDetails) ? rows : [];
    else if (!past.length) past = rows;
    return null;
  }
  const sources = config?.ui?.subscriptionRegistries;
  if (Array.isArray(sources)) {
    const key = JSON.stringify([provider, name]);
    for (const source of sources) {
      if ((source?.pool ?? null) !== pool || typeof source?.file !== 'string' || !isAbsolute(source.file)) continue;
      const selected = select(registry(source.file).get(key));
      if (selected && !allSources) return selected;
    }
  }
  if (account.remote) return allSources ? found : uncertain ?? past;
  const live = observed.get(account);
  if (live && live.fingerprint === credentialFp(account.credential)) {
    const selected = select(live.rows);
    if (selected && !allSources) return selected;
  }
  // This is a plan explicitly entered for the local account. Never turn a
  // provider default or a monthly-normalized capacity estimate into invoice facts.
  const plan = account.plan;
  if (!plan) return allSources ? found : uncertain ?? past;
  const row = terms({ price: plan.priceUsd, currency: 'USD', cycle: plan.cadence });
  if (row && Number.isFinite(plan.billingMonths) && plan.billingMonths > 0) {
    const cadence = { 1: 'monthly', 3: 'quarterly', 12: 'annual' }[plan.billingMonths];
    row.cadence = cadence ?? null;
    if (!cadence) row.billingMonths = plan.billingMonths;
  }
  if (allSources) return row && hasDetails(row) ? [...found, [row]] : found;
  return row && hasDetails(row) ? [row] : uncertain ?? past;
}
