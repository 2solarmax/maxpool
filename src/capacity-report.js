/** Terminal reporting only. Never change placement estimates, stored cycles or link payloads. */
import { tankStatsFromCycles, TANK_MIN_UTIL } from './capacity-ledger.js';
import { subscriptionTermsFor, isRenewalQuote } from './subscription-terms.js';

const duration = { wk: 7 * 86400e3, ses: 5 * 3600e3 };
const sessionsPerWeek = duration.wk / duration.ses;
const positive = n => Number.isFinite(n) && n > 0;

// Sampling compresses older activity but preserves both endpoints. A median of
// small and large steps weights a noisy last 5 points as much as the first 75.
// Difference the paired observations, never a post-refill % against lifetime tokens.
function observed(c, win, closed) {
  const first = c.samples?.[0], last = c.samples?.at(-1);
  const total = closed ? c.tokens : c.tokensSoFar;
  const used = closed ? c.finalUtilization : c.peakUtilization;
  const fromStart = Number.isFinite(c.windowStartedAt) && Math.abs(c.startedAt - c.windowStartedAt) <= 60_000;
  const span = last?.util - first?.util;
  const delta = last?.tokens - first?.tokens;
  const paired = first?.util >= 0 && last?.util <= 1 && span >= TANK_MIN_UTIL - 1e-9
    && first.tokens >= 0 && positive(delta) && last.tokens <= total && last.t >= first.t;
  const refill = c.spansRefill || c.peakReset;
  if (!closed && (c.disabledDuring || (c.axis && c.axis !== 'all'))) return null;
  // A missed rollover can leave several weeks in one counter. Only recover a
  // single, well-observed tail with dated post-reset samples inside the last window.
  if (closed && c.endedAt - c.startedAt > duration[win] * 1.25) {
    if (!refill || !paired || span < 0.2 - 1e-9 || !(first.t >= c.endedAt - duration[win] - 60_000 && last.t <= c.endedAt)) return null;
  }
  if (closed && !refill && positive(total) && used >= 0.5 && used <= 1
    && (fromStart || (first?.util <= 0.01 && first.tokens <= total * 0.02))) return total / used;
  if (paired) return delta / span;
  if (!closed && !refill && fromStart && positive(total) && used >= TANK_MIN_UTIL && used < 1
    && (!first || (first.util > 0 && first.t - c.startedAt <= 60_000 && first.t >= c.startedAt))) return total / used;
  // Older exports have only an aggregate. Never divide an unobserved reset tail.
  return positive(c.est) && !c.samples?.length ? c.est : null;
}

function reportCycle(c, win) {
  if (c.partialReason === 'repaired-future-endedAt' || !(c.endedAt > c.startedAt)
    || !positive(c.tokens) || c.finalUtilization > 1) return [];
  const est = observed(c, win, true);
  const first = c.samples?.[0], last = c.samples?.at(-1);
  if (c.spansRefill && c.endedAt - c.startedAt > duration[win] * 1.25) {
    return est ? [{ ...c, startedAt: first.t, est }] : [];
  }
  // Let the ledger apply its usual axis, disabled, short-window and close guards.
  // A short export with retained samples must pass the same strength check as local.
  const short = c.endedAt - c.startedAt < (win === 'wk' ? 120 : 4) * 3600e3 - 1000;
  if (short && c.samples?.length && !(last?.util - first?.util >= 0.2 - 1e-9)) return [{ ...c, est: null }];
  return [{ ...c, est }];
}

function reading(am, row, win) {
  const a = am.accounts[row.index];
  const history = am.capacityHistory(a, win, { report: true });
  const stats = tankStatsFromCycles(history.flatMap(c => reportCycle(c, win)), win);
  const open = a.remote ? a.remoteOpen?.[win] : am.capacity.openCycle(a.name, win);
  const used = am._windowUtilization(a, win);
  let current = open ? observed(open, win, false) : null;
  if (!current && open && !a.remote && !open.disabledDuring && open.axis === 'all' && !open.peakReset && !open.samples?.length) {
    const live = am.capacityEstimate(a.index, win);
    if (live?.fresh && live.utilization >= TANK_MIN_UTIL && (!live.lowerBound || (!stats && open.windowStartedAt == null))) current = live.tokens;
  }
  return { current, used, stats, open, history };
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

const periods = { monthly: [1, 'mo'], quarterly: [3, 'qtr'], annual: [12, 'yr'] };
const currencyMark = currency => currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency + ' ';

export function capacityBilling(config, am, row) {
  const a = am.accounts[row.index];
  const local = row.group.map(i => am.accounts[i]).find(x => !x.remote);
  let terms = subscriptionTermsFor(config, a);
  if (!terms.length && local && local !== a) terms = subscriptionTermsFor(config, local);
  const today = new Date().toISOString().slice(0, 10);
  const active = terms.filter(t => !t.endsOn || t.endsOn >= today);
  if (active.length > 1) return { plan: 'Multiple plans' };
  if (terms.length && !active.length) return { plan: 'Ended' };
  if (active.length) {
    const { price, cadence, currency } = active[0];
    const period = periods[cadence];
    if (!period || !currency || price == null) return { plan: (cadence || 'Plan') + ' ?' };
    const mark = currencyMark(currency);
    const tier = currency === 'USD' && local?.plan?.tier && local.plan.priceUsd === price && local.plan.billingMonths === period[0]
      ? `${local.plan.tier} ${cadence[0].toUpperCase()} ` : '';
    const quote = isRenewalQuote(active[0]) ? 'quote ' : '';
    return { plan: `${tier}${quote}${mark}${price}/${period[1]}`, monthly: price / period[0], mark };
  }
  // Legacy local settings are monthly estimates, not evidence of a linked invoice.
  if (a.remote || config?.ui?.subscriptionRegistries?.length) return { plan: '--' };
  const monthly = am.monthlyPriceFor(row.priceAccount);
  return monthly == null ? { plan: '--' } : { plan: `est $${monthly}/mo`, monthly, mark: '$' };
}
