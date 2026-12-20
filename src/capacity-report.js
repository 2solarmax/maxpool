/** Terminal reporting only. Never change placement estimates, stored cycles or subscription settings. */
import { afterRefill, median, TANK_MIN_UTIL } from './capacity-ledger.js';
import { subscriptionTermsFor, isRenewalQuote } from './subscription-terms.js';
import { isClaudeOAuthAccount } from './account-config.js';

const duration = { wk: 7 * 86400e3, ses: 5 * 3600e3 };
const sessionsPerWeek = duration.wk / duration.ses;
const positive = n => Number.isFinite(n) && n > 0;

// Sampling compresses older activity but preserves both endpoints. A median of
// small and large steps weights a noisy last 5 points as much as the first 75.
// Difference the paired observations, never a post-refill % against lifetime tokens.
function observed(c, win, closed) {
  // The writer keeps the first reading after a refill, and a linked pool exports it,
  // because thinning can hide the drop itself.
  const r = c.refillReading;
  const refillAt = Number.isFinite(c.refillAt) ? c.refillAt : r?.t;
  const exported = Number.isFinite(refillAt)
    ? [...(r && Number.isFinite(r.t) ? [r] : []), ...(c.samples || []).filter(s => s.t > refillAt)]
    : (c.samples || []);
  const { samples, refill: dropped } = afterRefill(exported);
  const first = samples[0], last = samples.at(-1);
  const total = closed ? c.tokens : c.tokensSoFar;
  const used = closed ? c.finalUtilization : c.peakUtilization;
  const fromStart = Number.isFinite(c.windowStartedAt) && Math.abs(c.startedAt - c.windowStartedAt) <= 60_000;
  const span = last?.util - first?.util;
  const delta = last?.tokens - first?.tokens;
  const paired = first?.util >= 0 && last?.util <= 1 && span >= TANK_MIN_UTIL - 1e-9
    && first.tokens >= 0 && positive(delta) && last.tokens <= total && last.t >= first.t;
  const refill = c.spansRefill || c.peakReset || dropped || Number.isFinite(refillAt);
  if (!closed && (c.disabledDuring || (c.axis && c.axis !== 'all'))) return null;
  // A missed rollover can leave several weeks in one counter. Only recover a
  // single, well-observed tail with dated post-reset samples inside the last window.
  if (closed && c.endedAt - c.startedAt > duration[win] * 1.25) {
    if (!refill || !paired || span < 0.2 - 1e-9 || !(first.t >= c.endedAt - duration[win] - 60_000 && last.t <= c.endedAt)) return null;
  }
  const completeLegacy = c.complete && c.windowStartedAt == null && !first;
  const whole = fromStart || completeLegacy || (first?.util <= 0.01 && first.tokens <= total * 0.02);
  if (closed && !refill && whole) {
    if (last?.util >= 0.5 && positive(last.tokens)) return last.tokens / last.util;
    if (!last && positive(total) && used >= 0.5 && used <= 1) return total / used;
  }
  if (paired) return delta / span;
  if (!closed && !refill && fromStart && last?.util >= TANK_MIN_UTIL && last.util < 1 && positive(last.tokens)) return last.tokens / last.util;
  // Older exports have only an aggregate. Never divide an unobserved reset tail.
  return positive(c.est) && !c.samples?.length ? c.est : null;
}

// A rejected measurement must not fall through to the placement estimator.
export function reportStats(history, win) {
  const values = [];
  let mergedCount = 0;
  for (const c of history) {
    if (c.axis !== 'all' || c.disabledDuring || !(c.endedAt > c.startedAt) || !positive(c.tokens)
      || ['pre-v3-unverified', 'no-weekly-plan', 'repaired-future-endedAt'].includes(c.partialReason)
      || c.finalUtilization > 1) continue;
    const short = c.endedAt - c.startedAt < (win === 'wk' ? 120 : 4) * 3600e3 - 1000;
    const span = c.samples?.at(-1)?.util - c.samples?.[0]?.util;
    if (short && !(span >= 0.2 - 1e-9 && c.finalUtilization >= 0.5)) continue;
    const estimate = observed(c, win, true);
    if (!positive(estimate)) continue;
    values.push(estimate);
    if (c.merged) mergedCount++;
  }
  return values.length ? { avg: median(values), recent: median(values.slice(-3)),
    last: values.at(-1), n: values.length, mergedCount } : null;
}

function reading(am, row, win) {
  const now = Date.now();
  const primary = am.accounts[row.index];
  const members = [primary, ...row.group.map(i => am.accounts[i])
    .filter(x => x !== primary && !am.supersededMirror(x))];
  const openOf = x => x.remote ? x.remoteOpen?.[win] : am.capacity.openCycle(x.name, win);
  // A link can keep its last snapshot past a reset. Its window must still be running,
  // and a quota reading past its own reset describes the previous window.
  const expired = x => {
    const o = openOf(x);
    const start = o?.windowStartedAt ?? o?.startedAt;
    return Boolean(x.remote && o) && !(Number.isFinite(start) && start + duration[win] > now);
  };
  const resetAt = x => {
    const q = x.quota || {};
    const at = win === 'wk' ? (q.unified7dReset ?? q.providerWkReset) : (q.unified5hReset ?? q.providerSesReset);
    return x.remote && Number.isFinite(at) && at <= now;
  };
  // Older linked pools omit these flags, so their live window cannot be shown eligible.
  const vouched = x => !x.remote || (() => {
    const o = openOf(x);
    return typeof o?.disabledDuring === 'boolean' && typeof o.peakReset === 'boolean' && o.owned === true;
  })();
  const mayRead = x => am.reportIdentityKnown(x) && !expired(x) && !resetAt(x);
  const running = x => mayRead(x) && x.enabled !== false && vouched(x) ? openOf(x) : null;
  // The live estimate comes from the first member with a window it can vouch for,
  // whatever the display order put first.
  const source = members.find(x => running(x)) || primary;
  const a = source;
  const { history, withheld, unproven } = am.capacityReportHistory(a, win);
  const stats = reportStats(history, win);
  const open = openOf(a);
  // Percentages count every pool's use of an account, while each window counts only its
  // own pool's tokens. Without proof the uses are separate, so the estimate is withheld.
  // One pool's percentage is a view of the same shared quota, so another member's serves.
  const readables = members.filter(mayRead);
  const used = readables.length ? am._windowUtilization(readables.includes(primary) ? primary : readables[0], win) : null;
  const since = Number.isFinite(open?.windowStartedAt) ? Math.min(open.windowStartedAt, open.startedAt)
    : (open?.startedAt ?? now) - duration[win];
  const sharedUse = members.some(x => {
    if (x === a) return false;
    if (x.remote) {
      const o = x.remoteOpen?.[win], start = o?.windowStartedAt ?? o?.startedAt;
      return o?.tokensSoFar > 0 && Number.isFinite(start) && start + duration[win] > now;
    }
    const o = am.capacity.openCycle(x.name, win);
    return o?.tokensSoFar > 0 && o.lastAccrualAt >= since;
  });
  const owned = a.remote || (open && am.capacityOwnedBy(a, open));
  const current = open && running(a) && owned && !sharedUse ? observed(open, win, false) : null;
  return { current, used, stats, open, history, unproven, withheld };
}

export function capacityReport(am, row, win) {
  const a = am.accounts[row.index];
  const only5h = a.type === 'provider' && a.quota?.weeklyAbsent === true;
  const basis = only5h ? 'ses' : 'wk';
  const weekly = reading(am, row, basis);
  const data = win === 'wk' || only5h ? weekly : reading(am, row, win);
  const scale = only5h && win === 'wk' ? sessionsPerWeek : 1;
  const weeklyTokens = (weekly.stats?.recent ?? weekly.current) * (only5h ? sessionsPerWeek : 1);
  return { ...data, scale, only5h, weeklyTokens, livePrice: !weekly.stats && positive(weeklyTokens) };
}

// One row from several incomplete ones that agree. A fact survives only when EVERY row
// states the same value; one row's fact is never filled in from another's, so two
// incomplete rows can never make a complete price.
function mergeIncomplete(rows) {
  const keys = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const merged = {};
  for (const key of keys) {
    const value = rows[0][key];
    if (value != null && rows.every(r => r[key] === value)) merged[key] = value;
  }
  // The renewal-quote mark is not a key of the row; carry it when every row has it.
  if (rows.every(isRenewalQuote)) Object.defineProperty(merged, 'renewalQuote', { value: true });
  return merged;
}

const periods = { monthly: [1, 'mo'], quarterly: [3, 'qtr'], annual: [12, 'yr'] };
const currencyMark = currency => currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency + ' ';

export function capacityBilling(config, am, row) {
  const a = am.accounts[row.index];
  // Reconcile all link-scoped terms on the viewing machine before falling back
  // to local aliases. The primary row determines neither price nor precedence.
  const today = new Date().toISOString().slice(0, 10);
  const months = t => periods[t.cadence]?.[0] ?? t.billingMonths;
  const complete = t => t.price != null && t.currency && months(t) > 0;
  // Two rows describe one subscription when every fact they both carry is equal.
  const agree = (a, b) => [t => t.price, t => t.currency, months, t => t.endsOn, t => t.nextRenewal].every(get => {
    const x = get(a), y = get(b);
    return x == null || y == null || x === y;
  });
  // One member's sources describe one plan when every fact they share is equal. Each
  // source must itself be one plan: several subscriptions in one source are several plans.
  // A complete row stands for compatible incomplete ones (a registry row carrying only
  // the billing period must not hide a complete plan entered for the account). Incomplete
  // rows merge only on facts they state identically, so a price is never assembled from
  // two rows, and the merged row stays incomplete.
  const lookup = x => {
    const groups = subscriptionTermsFor(config, x, { allSources: true })
      .map(rows => rows.filter(t => !t.endsOn || t.endsOn >= today)).filter(rows => rows.length);
    const several = groups.some(rows => rows.length > 1);
    const rows = groups.flat();
    const conflicts = rows.some((r, i) => rows.slice(i + 1).some(o => !agree(r, o)));
    const active = several || conflicts ? rows
      : rows.filter(complete).length ? rows.filter(complete).slice(0, 1)
        : rows.length ? [mergeIncomplete(rows)] : [];
    // `active` is what this account would show on its own. `rows` keeps every current
    // row, so accounts of one row can be compared on every fact each of them states.
    return { x, terms: subscriptionTermsFor(config, x), active, rows, sources: groups };
  };
  const members = row.group.map(i => am.accounts[i]).filter(x => am.reportIdentityKnown(x));
  const linked = members.filter(x => x.remote).map(lookup);
  const local = members.filter(x => !x.remote).map(lookup);
  // An incomplete link entry cannot price the row, but a compatible local term still can.
  const sources = !linked.some(m => m.active.length) ? local
    : linked.some(m => m.active.some(complete)) ? linked : [...linked, ...local];
  const current = sources.filter(m => m.active.length);
  if (current.some(m => m.active.length > 1)) return { plan: 'Multiple plans' };
  if (current.length) {
    // The same rule as within one account (`agree`), over every current row of every
    // account: a fact stated anywhere by one account must not differ from a fact stated
    // anywhere by another. Only known facts are compared, so an incomplete term never
    // conflicts by what it leaves out, and a price is never assembled from two of them.
    // Whether an amount is the next renewal or the price paid describes that amount; it
    // is a second plan only when the two amounts differ.
    const stated = current.flatMap(m => m.rows);
    if (stated.some((r, i) => stated.slice(i + 1).some(o => !agree(r, o)))) return { plan: 'Multiple plans' };
    const terms = current.map(m => m.active[0]);
    const chosen = terms.find(complete);
    if (!chosen) return { plan: (terms.find(t => t.cadence)?.cadence || 'Plan') + ' ?' };
    const { price, cadence, currency } = chosen;
    const period = periods[cadence] || [months(chosen), `${months(chosen)}mo`];
    const mark = currencyMark(currency);
    const tiers = new Set(current.filter(({ x }) => !x.remote && x.plan?.tier && x.plan.priceUsd === price
      && x.plan.billingMonths === period[0]).map(({ x }) => x.plan.tier));
    const tier = cadence && currency === 'USD' && tiers.size === 1 ? `${[...tiers][0]} ${cadence[0].toUpperCase()} ` : '';
    const renewal = isRenewalQuote(chosen) ? 'renews ' : '';
    return { plan: `${tier}${renewal}${mark}${price}/${period[1]}`, monthly: price / period[0], mark, renewal: !!renewal,
      foreign: currency !== 'USD' };
  }
  if (linked.some(m => m.terms.length) || sources.some(m => m.terms.length)) return { plan: 'Ended' };
  // Legacy local settings are monthly estimates, not evidence of a linked invoice.
  if (a.remote || !isClaudeOAuthAccount(a) || !members.includes(row.priceAccount)
    || config?.ui?.subscriptionRegistries?.length) return { plan: '--' };
  const monthly = am.monthlyPriceFor(row.priceAccount);
  return monthly == null ? { plan: '--' } : { plan: `est $${monthly}/mo`, monthly, mark: '$', est: true };
}
