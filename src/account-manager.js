import { RoutingServiceAnalytics } from './routing-service-analytics.js';
import { RoutingCapacityAnalytics, capacityKpiWindow } from './routing-capacity-analytics.js';
import { buildRoutingReport } from './routing-report.js';
import { combineCacheWindows, readCacheSnapshot } from './account-cache.js';
import { refreshOpenAIToken } from './openai-login.js';
import { isClaudeOAuthAccount, rememberNativeRefresh } from './account-config.js';
import { nativeCodexOwnerIdentity, refreshNativeCodexToken } from './codex-native.js';
import { codexModelFor } from './codex-model-routing.js';
import { parseCodexActiveLimit, parseCodexQuota } from './codex-quota.js';
import { refreshAccessToken, isTokenExpiringSoon, modelFamily, tokenFingerprint, sameUser, sameAccountIdentity } from './oauth.js';
import { computeDuplicates, credentialFp, accountIdentity, remoteAccountIdentity, STATUS_STALE_DOWN_MS } from './pool-link.js';
import { appendEventLog } from './event-log.js';
import { hourFloor, outsideUsageReading } from './outside-usage.js';
import { PerPersonRouter, perPersonFamily, MAX_ELIGIBLE_NAMES } from './per-person-routing.js';
import { isDynamicPolicy } from './account-sharing.js';
import { CapacityLedger, MAX_CYCLES_PER_WINDOW, MERGE_TOLERANCE_MS, TANK_MIN_UTIL, cycleKey, mergeCycles, refillFields, tankStatsFromCycles } from './capacity-ledger.js';
// A1: the ONE shared grant-scope answer (display, routing, claim and lift all read it).
import { appliesTo, clearsGeneralWeekly, forgetClaimOrg } from './claude-reset-grants.js';
import {
  POLICY, CLAUDE_WALL_WEEKLY, probeSentAt, wallClaimHeld, HOLD_POOL_HAS_ROOM, codexAutoResetOn,
  sameZaiWindow, steerForExpiringReset, weeklyUsedWithRefusal, resetOutcomeLabel, retryAfterFailedReset, RESET_OUTCOME, noteResetOutcome,
} from './reset-policy.js';
import {
  LISTING_FRESH_MS, LIFT_GRACE_MS, CLAIM_STALE_LISTING_MAX_MS, CLAIM_BACKOFF_STEPS_MS,
  CLAIM_BACKOFF_CAP_MS, MAX_QUOTA_RETRY_MS, REACTIVE_CLAIM_TIMEOUT_MS, CLAIM_FRESH_MS,
} from './reset-timing.js';

// Review r2 A: consecutive request-scoped faults before they count against the account.
const REQUEST_FAULT_ESCALATE = 3;

const CAPACITY_EXPORT_LIMIT = { wk: 12, ses: 60 };
// Nominal window length per kind — mirrors capacity-ledger's WINDOW_MS (kept here as a
// local table so account-manager does not import a private constant).
const WINDOW_MS_BY_KIND = { ses: 5 * 3600_000, wk: 7 * 86400_000 };
const PROVIDER_SES_WALL = 1;  // provider 5h bench: serve to 100% (owner 2026-10-30); a usage cap still wins
// The weekly bench every config written before 2026-11-28 carries (see the constructor).
const LEGACY_WEEKLY_EXHAUSTED_DEFAULT = 0.999;

// A capacity window boundary must move by at least this much to count as a real
// window ADVANCE rather than reset-stamp jitter (see noteCapacityWindowAdvance).
const WINDOW_ADVANCE_EPSILON_MS = 60_000;
import { peakWindowState, DEFAULT_PEAK_CAP } from './peak-window.js';
import { describeRoutingSettings, readReportedSettings } from './routing-settings.js';
import { readMoveTable, cellOf, cellsFor, sameCells, sessionThresholdOf, unsetFallback } from './move-table.js';
import { providersFor, readAccountOrder } from './account-order.js';
import { isGlmModel } from './client-identity.js';
import { readCloudLimits, readCloudAccountLimits, QuotaObservations, fiveHourReading } from './owned-limits.js';
import {
  sanitizeLimitsConfig, limitBounds, newLimitState, currentLimit, provenLimitOf, applyRefusal, applySuccess,
  latencyHold, trialDueAt, exportLimit, importLimit, limitGated, limitRecovering,
  ZAI_LIMIT_CODES, KIMI_LIMIT_TYPES, LIMIT_DEFAULTS,
} from './adaptive-limit.js';

// Bounded re-poll hold for an account blocked ONLY by a transient, self-clearing
// condition whose exact recovery time is unknown: (a) a weekly-critical account
// (last-resort usable, no learned reset), or (b) an otherwise-healthy account at
// its in-flight / global concurrency cap (a sibling completing frees a slot in
// seconds). Both are recoverable by definition, so they must HOLD finite and let
// waitForAvailableRoute's poll loop re-check real availability — never collapse to
// an Infinity session-kill / error-fast.
const BOUNDED_REPOLL_HOLD_MS = 60_000;
// An account held down only by its learned concurrency limit frees a slot the moment a
// sibling request finishes, so a waiter re-checks at the queue's own poll interval.
const PROVIDER_CAP_REPOLL_HOLD_MS = 1_000;

// Session rebalancing (issue #1): a bound session may migrate OFF a hot account
// onto a much-healthier one, but ONLY on a thinking-safe request (see
// _migrationSafeForRequest). These margins force a CLEAR, flap-stable win so a
// session can never ping-pong between two similarly-loaded accounts.
const REBALANCE_SCORE_MARGIN = 0.5;   // candidate score must be ≤ 50% of the bound account's
const REBALANCE_MIN_ABS_GAP = 0.5;    // …with a small absolute floor so near-zero scores don't micro-churn
// Warmup-pull: a freshly-ADDED account (mid-session, no reload) would otherwise idle
// until a reload clears bindings, because bound sessions only leave a HOT account. So
// for a bounded window pull migration-safe sessions onto it. Keyed on the account's
// own onboarding state (addedAt + completedRequests), NOT relative load — so it
// PROVABLY TERMINATES (once it has served WARMUP_REQUESTS, or WARMUP_MS elapses, it
// stops warming and never fires again) and cannot oscillate for any #sessions/#accounts
// ratio, unlike a share/concurrency-gap rebalance (which flaps on the lagging load signal).
const WARMUP_MS = 5 * 60 * 1000;      // a just-added account stays "warming" this long…
const WARMUP_REQUESTS = 5;            // …or until it has served this many requests, whichever comes first
// Weekly-pressure tiers, healthiest first. A fresh (unknown) account is the best
// migration target; migration requires the candidate be a STRICTLY healthier tier.
const WEEKLY_TIER = { unknown: 0, normal: 0, soft: 1, reserve: 2, critical: 3, exhausted: 4 };

function emptyQuota() {
  return {
    // Standard API rate limits (API key accounts)
    tokensLimit: null,
    tokensRemaining: null,
    requestsLimit: null,
    requestsRemaining: null,
    genericLimit: null,
    genericRemaining: null,
    genericReset: null,
    // Unified rate limits (Claude Max accounts)
    unified5h: null,       // utilization 0-1
    unified7d: null,       // utilization 0-1
    unified5hRaw: null,    // upstream-reported utilization before display clamp
    unified7dRaw: null,    // upstream-reported utilization before display clamp
    unified5hReset: null,  // ms timestamp
    unified7dReset: null,  // ms timestamp
    // Per-model weekly sub-limits Anthropic enforces SEPARATELY from the unified
    // weekly (e.g. Fable can be 100% while unified is 56%). Keyed by model family:
    // { fable:{utilization,resetAt,severity,isActive}, opus:{...}, sonnet:{...} }.
    scopedWeekly: {},
    unifiedStatus: null,   // allowed | allowed_warning | rejected
    // TRUE when a SUCCESSFUL probe reported no weekly cap for this account — i.e.
    // "this plan has no weekly limit", NOT "we couldn't read one". Without it both
    // states render as an empty bar and a healthy account reads as broken.
    weeklyAbsent: false,
    // TRUE when Anthropic's own answer carried no five-hour window for this account:
    // a live response with the weekly utilization header and no 5h one, or a successful
    // usage read whose limits list has no session entry. Positive knowledge, the
    // session twin of weeklyAbsent: "Anthropic reports no 5-hour window" is a
    // different state from "we have not read one" (the TUI's "unchecked"). Display
    // only: routing already treats a missing 5h reading as no pause. A 5h reading,
    // or a refusal Anthropic attributes to the five-hour window, clears it.
    fiveHourAbsent: false,
    // Window NAMES (never values) from the last Anthropic answer that carried any:
    // e.g. ['7d'] from the response headers, ['weekly_all','weekly_scoped'] from the
    // usage read. Lets anyone check from /maxpool/status what Anthropic reported.
    unifiedWindowsSeen: null,
    usageLimitKinds: null,
    resetsAt: null,
    // Provider (z.ai / Kimi) quota — kept SEPARATE from unified* so a provider
    // reading never leaks into the OAuth quota gates (_isAvailable / _weeklyRawState
    // / _accountScarcity read unified* only). z.ai is pollable; Kimi is not.
    // Largest "time until reset" ever OBSERVED for each window, i.e. a lower bound on
    // the window's true length. The dynamic cap needs a duration to know how far into a
    // window it is, and the nominal 5h/7d table is an assumption about the VENDOR: a
    // provider whose "weekly" is really 3 days would sit part-way up the ramp from the
    // moment the window is born. Learning the span from observation fixes that, and the
    // error direction of an UNDER-estimate (seen only late in a window) is conservative —
    // it reports less elapsed, so the cap stays nearer its floor. Grows monotonically and
    // self-corrects the first time a fresh window is seen.
    capSpanSes: null,
    capSpanWk: null,
    providerSes: null,          // utilization 0-1 (z.ai 5h token window)
    providerSesReset: null,     // ms
    providerWk: null,           // utilization 0-1 (z.ai weekly), null if plan has none
    providerWkReset: null,      // ms
    providerQuotaSource: null,  // 'zai' (pollable) | 'console-only' (kimi) | null
    // Freshness: last time a background usage PROBE succeeded for this account
    // (oauth fetchUsage OR provider fetchProviderUsage). Drives the TUI staleness
    // marker — a swallowed failing probe no longer silently freezes a stale tag.
    // Header-driven updates do NOT stamp this (headers can't refresh scoped/provider).
    lastProbeOkAt: null,        // ms
    lastProbeOkSentAt: null,    // ms — SEND time of that probe (claim ordering, C1)
    // Last background probe FAILURE — surfaced in the TUI/status so a persistently
    // failing probe (e.g. the usage endpoint rate-limiting us) is VISIBLE instead of
    // silently swallowed (which let a stale weekly keep looking fresh). Cleared on
    // the next successful probe. Not persisted (transient).
    lastProbeError: null,       // string
    lastProbeErrorAt: null,     // ms
    lastProbeErrorStatus: null, // http status (429, 500, …) or null
    // Last time the DISPLAYED bars (unified5h/7d for OAuth, tokens/requests for
    // API-key) were refreshed from a RESPONSE HEADER (updateQuota). Lets the TUI
    // staleness marker tell "probe stale but bars fresh from live traffic" (a busy
    // account — NOT stale) from "genuinely nothing refreshed it" (idle — stale).
    lastHeaderQuotaAt: null,    // ms
    // When a live reply last carried the WEEKLY utilization itself (updateQuota). Lets a
    // reset hold count a busy peer whose background usage check is rate-limited.
    weeklyHeaderAt: null,       // ms
  };
}

const DEFAULT_SCHEDULER = {
  // Kept high on purpose. A cap of 3 was tried 2026-11-07 (to look like one person)
  // and measured against the owner's real traffic first: peaks of 79 simultaneous
  // requests from his many sessions, with only ~4 accounts usable that day, would
  // have queued and failed. Spreading load is the router's job, not a hard cap's.
  safetyMaxActivePerAccount: 50,
  safetyMaxGlobalActive: 150,
  cooldownMs: 30_000,
  maxCooldownMs: 15 * 60_000,
  // Fixed cooldown for NETWORK-class failures (lost connectivity / token-refresh
  // fetch-failed). Short + non-escalating so the fleet auto-recovers seconds after
  // connectivity returns, instead of the exponential maxCooldownMs bench.
  networkCooldownMs: 5_000,
  weeklySoftThreshold: 0.65,
  weeklyReserveThreshold: 0.85,
  weeklyCriticalThreshold: 0.95,
  // Bench at the LIMIT (100%), the same point every automatic reset is spent at (owner
  // 2026-11-28: "route until the provider refuses, then spend promptly"). The old 99.9%
  // bench stopped routing while resets waited for 100%, so an account at 99.9% sat
  // benched with its reset unspent. Critical (0.95-1) stays last-resort-only (pass 2),
  // except on GLM, which has no critical band on its weekly window (_spendsWholeWeek).
  weeklyExhaustedThreshold: POLICY.limitReached,
  // ── Situational CRITICAL unlock (2026-08-24) ────────────────────────────────
  // An account at critical (≥0.95 weekly) used to be pass-2-only: spent ONLY during
  // a total-fleet outage for the exact request, so its last ~5% usually died unused
  // at reset. Three situational lifts make critical reachable without an outage.
  // preReset: a critical account whose weekly reset is < this many hours away is
  // unlocked, and its cost decays to NEGATIVE (below an idle healthy account — a
  // decay to 0 only TIES, which rotation splits ~1/N; the drain must actually win).
  // Stamp-freshness required (probe or header seen recently). 0 disables.
  criticalPreResetHours: 2,
  // pressure: unlock when at most this many healthy+reserve routes still have
  // CONCURRENCY HEADROOM for the request (an at-cap route cannot serve without
  // deepening the congestion). Congestion-based, not presence-based: an idle provider
  // or reserve account keeps serving and no unlock fires — critical becomes relief
  // exactly when the fleet is out of headroom, and never preempts an idle route.
  // Ordering vs reserve: reserve's attainable max is floor(5) + band(≤8) + weekly
  // scarcity(≤6) ≈ 19, PLUS utilization's weekly term (≤3, 2026-09-16) ⇒ up to ~22 —
  // this 21 sits above a lightly-priced reserve but can sit BELOW a maxed one. The
  // X3 pin holds for the idle-reserve case (0.90 ⇒ ~10-19); if that regresses, raise
  // this to 24 (see critical-unlock.test.js X3).
  // -1 disables; 0 = unlock only when every route is at cap.
  criticalPressureUnlockRoutes: 0,
  criticalPressureCost: 21,
  // Cost at the OPEN of the preReset window, decaying linearly to
  // -(reserveFloorCost+1) at reset — below every healthy account, bounded only by
  // the concurrency cap.
  criticalDrainFloorCost: 8,
  // peak: unlock critical Claude accounts while a provider peak de-preference is
  // ACTIVE (_peakTier ≥ 1). Default OFF — mechanism shipped, immediate use declined.
  criticalPeakUnlock: false,
  weeklyBurnDebtWeight: 0.6,
  // DYNAMIC CAP: the fraction of a quota window that elapses before a dynamic cap
  // starts lifting off its floor. 0.5 holds the owner's full reserve through the first
  // half of every window, then opens it up over the second half — so the reserve is
  // protected while there is still time to use it, and spent when there is not.
  capRampStart: 0.5,
  // SOAK MODE (owner-directed 2026-09-26): an account with NO weekly limit (z.ai
  // no-weekly plans, quota.weeklyAbsent) should soak up as much traffic as its session
  // window allows — its capacity expires unused every ~5h, while weekly-limited
  // siblings pay a whole week for the same requests. Escalates fast-refill from
  // "a preference that fades" to "the default route, bounded by the session window
  // and the hard anti-dogpile gates". soakDiscount 0.9 ≈ 10x early-window preference;
  // soakFadeUtil 0.9 keeps the preference until the session window is nearly full
  // (parity only in the last stretch, where capacity really is running out).
  soakDiscount: 0.9,
  soakFadeUtil: 0.9,
  // Routing-cost tuning (lower cost = preferred). The goal is to AVOID
  // short-term (rate/concurrency) throttling by spreading load across healthy
  // accounts. So in-flight concurrency is the DOMINANT term, with a steep
  // per-account soft cap; burn-pace is only a soft de-preference (never a
  // bench); quota "use-it-or-lose-it" is intentionally a minor signal here.
  // Cache-affinity discount (owner 2026-11-08, see _cacheAffinity): score points
  // a conversation's last-used healthy account sheds (every mode; not for a sticky terminal).
  // On an undiscounted row one in-flight weight unit costs ~12 points past the
  // per-account target (the bonus is rescaled per row so discounted rows match),
  // and a Claude Code turn weighs 3-30 units: 400 ≈ 33 units of extra depth before
  // the conversation moves. It scales up with conversation size (to 3x) but is then
  // CAPPED at cacheAffinityMaxExtraDepth below (40 units ≈ 480 points), so the
  // effective bonus is 400-480 whatever the size. 0 = pure per-request.
  cacheAffinityBonus: 400,
  // ANTI-DOGPILE CAP on what the hold may buy (owner hard rule 2026-11-08: many parallel
  // sessions must SPREAD; a hold must never stack conversations on one account until it
  // throttles). The size-scaled bonus above reaches 3x (1200 points ≈ 100 weight units ≈
  // 11 big turns) for a 450KB+ conversation — measured: 11 bound 450KB conversations on
  // one account, depth 110 (old code with the account in weekly reserve: 2, depth 30).
  // This is the most EXTRA depth, in weight units past the account's concurrency target
  // (perAccountConcurrencyTarget, or the tighter reserveConcurrencyTarget for reserve /
  // unlocked-critical), that a hold can ever tolerate on ANY account: 40 ≈ 4 turns of a
  // ~450KB conversation (weight ~10). Priced per row at that row's own unit cost, so a
  // discounted GLM row gets the same DEPTH. Hard bound on a held account's in-flight depth
  // = concTarget + this + one request's weight, whatever the body size or bonus. A reserve /
  // unlocked-critical row's hold is scaled by reserveConcurrencyTarget/perAccountConcurrencyTarget.
  cacheAffinityMaxExtraDepth: 40,
  // HOLD-UNTIL-CANNOT-SERVE (owner 2026-11-08): a bound conversation leaves its last
  // account only when that account truly cannot serve it. A re-store costs the same
  // whether the conversation leaves at 85% or at the wall, so leaving early buys
  // nothing and staying avoids it if the conversation ends / the window resets first.
  // This is the 5-hour-window level at which the hold lets go (providers; Claude
  // benches at switchThreshold anyway). Weekly reserve/soft tiers do NOT release.
  cacheAffinityFiveHourWall: 0.97,
  // CLAUDE WARM HOLD (owner 2026-11-18): a warm conversation (served within
  // cacheAffinityReturnWindowMs) whose last account is a CLAUDE account that can still
  // serve it — a candidate this pass and no hold-release gate — stays there when the
  // pick is another Claude account, WHATEVER the score. Anthropic's cache is per
  // account: measured 75 Claude→Claude moves in 2 h (why=outscored), 68% of Claude
  // cache writes were those re-writes. Priority tiers, provider rows and cross-family
  // picks are untouched. false = score-based moves (the 400-point bonus alone).
  claudeWarmHold: true,
  // The hold lets go once its holder has this many requests in flight (this turn
  // included; reserve/critical-unlock holders get the tightened share, 4 of 6).
  // Measured 2026-11-19 on the live log: first-byte median 2.5 s at 4 in flight,
  // 3.1 s at 5-6, 5.2 s at 7-9, while a move costs ~+1.6 s plus a full cache re-write.
  claudeWarmHoldMaxInFlight: 6,
  // Same ceiling for a reserve / unlocked-critical holder. Break-even measured at 6; reserve
  // stays at 4 (= the previous 2/3 tightening at the defaults) so reserve accounts fan out
  // sooner. Independent of perAccountConcurrencyTarget. Both knobs: a finite number >= 1
  // (floored); 0, negative or non-number fall back to the default (6 / 4). To turn the hold
  // off use claudeWarmHold:false.
  claudeWarmHoldReserveMaxInFlight: 4,
  // RETURN HOME after a provider detour (owner 2026-11-09): when a conversation's turn
  // went to GLM/Kimi and a later turn is routed back to Claude, it prefers the Claude
  // account it used last — that account still holds its stored copy. Only while the copy
  // is alive: Claude Code writes 1-hour copies (measured 2026-11-09: 272 of 272 cache
  // writes `ephemeral_1h`; 55 of 64 detours came back within the hour, median 533 s).
  cacheAffinityReturnWindowMs: 3_600_000,
  // STICKY BUSY WAIT (owner 2026-11-15): how long, in total, a warm Claude conversation
  // waits for its own cloud account to stop being busy before it moves (a move re-writes
  // its whole prompt cache). Edited live from the TUI routing screen (`b`); env
  // MAXPOOL_STICKY_BUSY_BUDGET_MS overrides it when set. 0 = never wait.
  stickyBusyBudgetMs: 60_000,
  // REPEAT COLD-HOP HOLD (owner 2026-11-17): a long conversation that already paid one
  // cold Claude re-write after a GLM turn, and is back on GLM, waits up to this long for
  // a GLM row instead of paying a second cold re-write on Claude (audit 2026-11-16: 55-58
  // conversations paid a >50k write more than once, 36M tokens in ~5h). Streaming only
  // (the SSE heartbeat keeps the client alive); off when no GLM row can serve soon.
  // 0 = never hold.
  coldClaudeRepeatHoldMs: 120_000,
  concurrencyWeight: 2,           // multiplies in-flight load (activeWeight+reqWeight) — dominant
  perAccountConcurrencyTarget: 3,  // D: soft per-account in-flight target; past it, capPenalty bites
  capPenaltyWeight: 10,            // steep penalty per unit of in-flight depth past D (throttle safety floor)
  paceCostWeight: 1.5,            // soft de-preference of accounts burning ahead of pace (was the ×6 term)
  utilizationWeight: 3,           // RAW utilization cost — drives load balancing in the mid-range
  // WEEKLY-AWARE SCORING (2026-09-16): when true, _rawUtilization also folds in the
  // WEEKLY utilization (unified7d / providerWk), not just the 5h session. Before this,
  // a Claude account at 89% weekly with a freshly-reset 5h window scored as CHEAP —
  // weekly-burning accounts kept winning the lease all day (backtest: 62%→35% mean
  // weekly burn once weekly-aware). Boolean; default ON was chosen because the
  // pre-flag behavior is the bug this fixes.
  weeklyAwareScoring: true,
  scarcityWeight: 6,              // legacy; superseded by paceCostWeight (kept so old configs don't error)
  // Reserve-account OVERFLOW model. A weekly-RESERVE account (util 0.85-0.95; GLM 0.85-1) used to
  // sit idle behind a healthy-only first pass; now it's eligible in the first pass but
  // ranked BELOW healthy accounts by _reserveCost (so healthy stays first-pick). Among
  // reserve accounts the SOONEST-to-reset is cheapest (use-it-or-lose-it); the further
  // into the band, the costlier (preserve). Critical (≥0.95)/exhausted stay hard-benched
  // in the second pass, never softened. See _reserveCost + _selectNext's 2-pass ladder.
  reserveFloorCost: 5,            // base overflow cost — keeps any reserve account behind an idle healthy one (~2)
  reserveBandWeight: 8,           // ×(util-0.85)/0.10: deeper into the reserve band ⇒ costlier ⇒ consumed later
  reserveScarcityWeight: 6,       // ×weekly _windowScarcity: reset-timing weight, ON TOP of the global paceCost, so
                                  // a near-reset reserve account is used freely and a far-from-reset one is used last
  reserveConcurrencyTarget: 2,    // tighter in-flight cap for reserve (capPenalty bites at inflight>2 ⇒ load fans out
                                  // across the fleet before any single reserve account is dogpiled toward a 429)
  spreadShareWeight: 3,           // multiplies an account's share of recent fleet load (0..1)
  // FAST-REFILL DISCOUNT (2026-08-25). The two LOAD-BALANCING terms — utilizationCost
  // and paceCost — price a window by how FULL it is, never by how much absolute
  // headroom it holds or how soon it refills. So "17% of a 5h window that refills 33.6x
  // a week" is priced identically to "17% of a weekly window that refills once", and an
  // account whose only cap is a fast-refilling session never pulls ahead of one guarding
  // a scarce weekly budget. That is the whole reason the fleet's largest-capacity
  // account sat at ~17% of fleet traffic (measured 2026-08-25) while four Claude
  // accounts ran at weekly 1.0.
  //
  // The discount is a MULTIPLIER on the BALANCING terms — never a flat bonus. A flat
  // bonus would drive an idle account's total NEGATIVE, below the entire band structure
  // that reserveFloorCost:5 / criticalPressureCost:21 assume is non-negative. A
  // multiplier in [0,1] cannot: it only ever REMOVES cost that is already there.
  // Term set as of 2026-08-29 (v1.19.0): utilization + pace (original, 2026-08-25),
  // spread (v1.18.0), and the in-flight terms — linear concurrency + capPenalty
  // (v1.19.0). The in-flight extension exists because live requests run 18-27s at
  // weight 10-50, making in-flight the marginal price of traffic: measured
  // 2026-08-28, spread-only left the unlimited account at parity (0.24x share),
  // defeating the owner's approved outcome. Reserve/critical/ramp/failure costs stay
  // undiscounted, as do the hard gates (safetyMaxActivePerAccount, usage cap,
  // cooldowns) — those are the anti-dogpile backstops, not price signals.
  fastRefillDiscount: 0.6,        // 0 = off (full cost), 0.6 = discount up to 60% of the two balancing terms
  // RESET-AWARE PREFERENCE (2026-10-08, owner): an account holding a usable, unexpired
  // limit reset (Claude cedar_ember grant / z.ai card) has capacity its siblings lack —
  // when it reaches its wall the prober redeems the reset and it refills (reset-policy
  // R1). So its BALANCING costs (pace, utilization, spread) are discounted: it soaks
  // more traffic and spends the reset instead of letting it expire. The SAFETY terms
  // (capPenalty, reserve/critical, ramp, failure) and every hard gate stay undiscounted,
  // so it is never dogpiled and never preferred over an unhealthy-looking pick.
  // 0 = off. 0.35 ≈ a 1.5x share at otherwise-equal health.
  resetBoostDiscount: 0.35,
  fastRefillFadeUtil: 0.65,       // discount reaches 0 at this session utilization (weeklySoftThreshold)
  recoveryRampWeight: 4,          // decaying penalty applied to a just-recovered account
  recoveryRampMs: 5 * 60_000,     // how long the post-recovery ramp lasts
  spreadWindowMs: 15 * 60_000,    // rolling window used to measure recent per-account load
  // Allow a signed-thinking session to rebalance onto a DIFFERENT Claude account
  // (never a provider — GLM/Kimi can't validate an Anthropic signature). Anthropic
  // thinking-block signatures are content/model integrity, NOT account-bound —
  // verified empirically 2026-07-02 (a block signed on one account and replayed under
  // another returned 200). ON by default: a heavy thinking session can now spread
  // its later load onto fresh accounts instead of stranding one. The revert-to-issuer
  // fail-safe (server.js, on `invalid_thinking_signature` for a migrated request)
  // makes this safe even if Anthropic ever account-binds signatures — a rejected
  // replay self-heals to the issuer instead of poisoning the session.
  crossAccountThinkingMigration: true,
  // Cross-PROVIDER fallback policy for 'cc all' (profile=all), i.e. whether a session
  // may be served by a provider FAMILY other than its home (Claude ↔ GLM ↔ Kimi).
  //
  // SUPERSEDED by `routingMode` below — kept for backward-compat migration only. An
  // old config carrying `crossProviderFallbackPolicy` but no `routingMode` is upgraded
  // at boot: 'always' → 'balance', 'when-exhausted' → 'prefer-claude', 'never' → 'sticky'. The
  // per-provider `providers[<key>].claudeFallback` field still controls the same thing
  // for its one provider under the legacy modes.
  crossProviderFallbackPolicy: 'never',
  // ROUTING MODE — the single knob that governs how sessions are distributed across
  // the account pool. Replaces the hidden per-session binding that made 'always' not
  // actually balance. Reported 2026-08-10: with cross-provider 'always' set, 20
  // long-lived sessions that happened to start on the same Anthropic account hammered
  // it at 82% while two GLM accounts at 2%/9% sat idle — because 'always' only governed
  // the FIRST request; after that the session was pinned to one account.
  //
  //   'balance'         — score EVERY request across the full pool. No session binding.
  //                       Accounts drain evenly. The behaviour 'always' should always
  //                       have been.
  //   'prefer-claude'   — score every request, but Anthropic accounts outrank providers
  //                       unless they are all loaded/exhausted.
  //   'prefer-zai'      — GLM accounts preferred; Claude/Kimi fill overflow.
  //   'prefer-kimi'     — Kimi preferred; Claude/GLM fill overflow.
  //   'sticky'          — the old behaviour, made explicit. Sessions stay on the account
  //                       they first land on until it goes hot, then rebalance.
  routingMode: 'sticky',
  // The OTHER cross direction, independent of the policy above: may a provider-origin
  // (GLM/Kimi) session cross to the OTHER provider (GLM↔Kimi)? Default ON — both legs are
  // lenient and accept each other's ids, and it's the reliable direction the user wants
  // kept even while Claude→provider is 'never'. Only has effect under policy:'never' (the
  // 'when-exhausted'/'always' paths never pinned to home). Set false for a strict home-pin.
  providerCrossFallback: true,
  // PER-PROVIDER Claude→provider control. One knob per provider so GLM and Kimi are
  // steered independently (their reliability and quota differ). Each takes the same
  // 'never' | 'when-exhausted' | 'always'. Undefined ⇒ inherit crossProviderFallbackPolicy,
  // where 'never' reads as 'when-exhausted' for GLM (move-table.js, unsetFallback). A chat can
  // move between providers either way: what Anthropic would refuse in a GLM or Kimi reply
  // (thinking blocks, server-tool ids) is repaired before the chat is sent to it.
  // Ships EMPTY on purpose: seeding explicit values here would mean cycling the global
  // policy silently did nothing — the two-gate trap.
  providers: {},
};
const LOAD_EVENT_MAX_AGE_MS = 60 * 60 * 1000;
// Absolute weekly headroom TIE-BREAK for new placements (2026-11-15): at equal load a
// fresh-weekly account beats a 60%-weekly one. ~0.75 points at 100% used vs ~70 per
// in-flight unit, so it only ever decides near-ties; held conversations are unaffected
// (their steering terms are zeroed).
const ABS_UTIL_WEIGHT = 0.25;
// Pinned-busy back-off bounds for a cloud row (markPinBusy).
const PIN_BUSY_MIN_MS = 1000;
const PIN_BUSY_MAX_MS = 5000;
// How long a linked pool's per-row eligibility report (status poll, refusal) is trusted:
// past this a down link's last word no longer steers picks (pool-link STATUS_STALE_DOWN_MS).
const LINK_USABLE_FRESH_MS = 5 * 60_000;
// Edge-pool client outcomes ring (noteClientOutcome).
const CLIENT_OUTCOME_MAX_AGE_MS = 60 * 60 * 1000;
// Consecutive failed recovery probes before we stop trusting the SHARED breaker and
// fall back to per-account handling. Bounds any future "poisoned probe" from becoming
// an indefinite fleet-wide outage (2026-07-25 incident).
const MAX_FAILED_PROBES = 4;
// Consecutive quota-probe failures before we say so. High enough that a network blip or a
// single 429 never trips it; low enough that a permanently dead endpoint surfaces the same
// day rather than never.
const PROBE_FAILURE_ALERT_AT = 20;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// Peak-hour governance (2026-08-18). A peak TIER, added to _effectivePriority after the
// mode layer: tier 1 = provider inside its peak window (de-prefer), tier 2 = also over
// its peakCap (last-resort). A STRIDE, not an additive constant, so a peak account ranks
// below every non-peak account BY CONSTRUCTION even against a hand-set `priority: 500`,
// while intra-tier ordering (the mode layer) is preserved. Not Infinity — the selector's
// `priority < bestPriority` is false for Infinity vs Infinity and an all-peaked pool
// would select nothing.
const PEAK_TIER_STRIDE = 1_000_000;
// ACCOUNT ORDER (account-order.js), as one number: place, then provider, then the account's own
// `priority` among the accounts of its provider. The whole of it stays below one peak tier.
const PLACE_STRIDE = 100_000;
const PROVIDER_STRIDE = 1_000;
// What each provider's accounts are created with. Only a `priority` a user set differently
// says anything about one account against its siblings.
const FAMILY_PRIORITY = { claude: 0, zai: 10, kimi: 20, codex: 30 };

// Memo for _pressureEligibleRoutes, keyed on the requestInfo object (one selection
// pass = one requestInfo instance).
const _pressureCache = new WeakMap();
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;

// Older snapshots can contain an uncapped provider deadline. Save the bounded
// absolute time on the next state write so future workers keep the same deadline.
function restoredProbeRetryAt(deadline, now = Date.now()) {
  return Number.isSafeInteger(deadline) && deadline > now ? Math.min(deadline, now + MAX_QUOTA_RETRY_MS) : null;
}

// Quota fields that survive a restart: utilization levels and their reset
// windows, learned passively from upstream responses. Transient/derived state
// (probing, requalify, rateLimitedUntil) and credentials are intentionally
// excluded. A stale restored window is wiped on first use by _clearExpiredQuotas.
const PERSISTED_QUOTA_FIELDS = [
  'unified5h', 'unified7d', 'unified5hReset', 'unified7dReset', 'unifiedStatus', 'scopedWeekly',
  'tokensLimit', 'tokensRemaining', 'requestsLimit', 'requestsRemaining', 'resetsAt',
  // Plan identity, not a utilization: a successful probe's "no weekly window" is
  // positive knowledge (2026-08-06). Without persisting it, every restart clears the
  // flag and the fast-refill discount (plus the TUI "Wk none" rendering) silently
  // drops until the next probe sweep re-learns it. The probe still rewrites it on
  // every successful sweep, so a plan change heals on the same cadence.
  'zaiSessionRedeemedUntil', 'zaiWeekRedeemedUntil',
  'weeklyAbsent', 'fiveHourAbsent', 'capSpanSes', 'capSpanWk', 'providerSes', 'providerSesReset', 'providerWk', 'providerWkReset',
  'providerQuotaSource', 'lastProbeOkAt', 'probeRetryAt', 'noPlan', 'codexModels', 'codexCatalogEtag', 'codexCatalogVersion',
  'codexCatalogCheckedAt', 'codexResetCredits', 'codexLimitByModel', 'codexScopedFiveHour', 'codexSharedFiveHourVerified', 'codexFiveHourAbsent', 'codexWeeklyReadingAt',
];

/** The sticky busy-wait budget actually in force, and where it comes from — ONE resolver
 *  for the server (per request, live) and the TUI setting (review 2026-11-16, 5c: the
 *  screen used to show the saved setting while an env override silently won). */
export function resolveStickyBusyBudget(scheduler, env = process.env) {
  const raw = env.MAXPOOL_STICKY_BUSY_BUDGET_MS;
  if (raw != null && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    return { ms: Number(raw), fromEnv: true };
  }
  const v = Number(scheduler?.stickyBusyBudgetMs);
  return { ms: Number.isFinite(v) && v >= 0 ? v : 60_000, fromEnv: false };
}

/** Figures only the EDGE pool (the one the client talks to) can know for a request it
 *  forwarded to a cloud row — see _mirrorEfficiencyAcc. */
const EDGE_EFFICIENCY_FIELDS = ['bounced', 'refused', 'waited', 'waitMs', 'waitThenMoved', 'moved', 'newConversation'];

const efficiencyWindowMs = (windowKey) => (windowKey === 'last1h' ? 60 * 60_000 : 15 * 60_000);

function emptyEfficiency() {
  return { served: 0, in: 0, out: 0, cr: 0, cc: 0, moved: 0, movedSame: 0, movedCross: 0,
    movedByCause: { busy: 0, wall: 0, balance: 0, link: 0, other: 0 },
    movedByWhy: { outscored: 0, holdCeiling: 0, released: 0, other: 0 },
    newConversation: 0, bounced: 0, refused: 0, waited: 0, waitMs: 0, waitThenMoved: 0, e2e: [] };
}
/** Bucket key for the 24h cache rollup: the ISO UTC hour ('YYYY-MM-DDTHH'). */
const efficiencyHourKey = (now) => new Date(now).toISOString().slice(0, 13);
/** Classify a move-reason string (from `_moveReason`, or `movedWhy` on the outcome)
 *  into the coarse dashboard families the Moves line shows. */
function moveWhyFamily(why) {
  if (!why) return 'other';
  if (why.startsWith('outscored')) return 'outscored';
  if (why.includes('hold-ceiling')) return 'holdCeiling';
  if (why.startsWith('released:')) return 'released';
  return 'other';
}
/** Add one exported/summarized efficiency block into an accumulator (missing fields = 0).
 *  Old blocks without movedSame/movedCross keep their moved total (shown as same-family
 *  — the cheap side, so a mixed fleet under-reports cross moves rather than inventing them). */
function addEfficiency(acc, e) {
  const hasSplit = Number.isFinite(Number(e.movedSame)) || Number.isFinite(Number(e.movedCross));
  for (const k of ['served', 'in', 'out', 'cr', 'cc', 'moved', 'movedSame', 'movedCross', 'newConversation', 'bounced', 'refused', 'waited', 'waitMs', 'waitThenMoved']) {
    acc[k] += Number(e[k]) || 0;
  }
  if (!hasSplit) acc.movedSame += Number(e.moved) || 0;
  for (const c of Object.keys(acc.movedByCause)) acc.movedByCause[c] += Number(e.movedByCause?.[c]) || 0;
  for (const w of Object.keys(acc.movedByWhy)) acc.movedByWhy[w] += Number(e.movedByWhy?.[w]) || 0;
  // Latency samples exist for this pool's own rows only (percentiles do not add).
  if (Array.isArray(e.e2e)) acc.e2e.push(...e.e2e);
}
const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
/** Derived figures: hit = cr/(cr+cc+in) (GLM has no cc → r/(r+in)); missTokens = in+cc;
 *  writeShare = 1.25·cc / (0.1·cr + 1.25·cc + in) — the price-weighted share of
 *  cost-equivalent spend the cache WRITES carry (reads 0.1x, writes 1.25x, uncached
 *  input 1x). hit% alone read green while writes carried 55% of Claude spend
 *  (2026-11-17 audit, finding 2). Cost-equivalent = quota-burn proxy (OAuth
 *  subscriptions), not dollars. */
function finishEfficiency(acc, provider) {
  const prompt = acc.cr + acc.cc + acc.in;
  const cost = 0.1 * acc.cr + 1.25 * acc.cc + acc.in;
  const { e2e, ...sums } = acc;
  return {
    ...sums,
    provider,
    hit: prompt > 0 ? acc.cr / prompt : null,
    writeShare: cost > 0 ? (1.25 * acc.cc) / cost : null,
    missTokens: acc.in + acc.cc,
    promptTokens: prompt,
    lowVolume: acc.served < 20 || prompt < 100_000,
    e2eP50: pct(e2e, 0.5),
    e2eP95: pct(e2e, 0.95),
  };
}

/** Combine efficiency blocks (summaries or exports) into one, with derived figures —
 *  `maxpool status` uses it to add linked pools' exported sums to the local ones. */
export function combineEfficiency(blocks, provider) {
  const acc = emptyEfficiency();
  for (const b of blocks) if (b) addEfficiency(acc, b);
  return finishEfficiency(acc, provider);
}

const CONVERSATION_AFFINITY_MAX = 5000;
/** Bounded LRU insert: re-insert = most recent; the oldest key drops past the cap. */
function lruSet(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > CONVERSATION_AFFINITY_MAX) map.delete(map.keys().next().value);
}
/** An Anthropic account with its own prompt cache (allow-list: a provider or legacy
 *  pool row can forward to GLM, so "not a provider" is not proof of a Claude cache). */
const isClaudeAccount = (a) => (a?.type === 'oauth' || a?.type === 'apikey') && a.provider !== 'codex';
// Providers whose prompt cache is shared by every account of that provider, so a
// conversation warm on one row is warm on all of them. Measured 2026-11-16 (Mac pool,
// 4.9h): z.ai GLM->GLM hops re-wrote ~150-2.6k tokens vs ~190k per GLM->Claude hop.
// Kimi is unmeasured, so it stays per account.
const SHARED_CACHE_PROVIDERS = new Set(['zai']);
// Per-person families with no Mac busy wait and one cache shared by every row: a linked pin
// to a full row of these may be served on a sibling (cloud), and the Mac offers their
// siblings whatever its own busy view says (2026-12-21 GLM full-row bounce).
const LINK_SET_IGNORES_BUSY_FAMILIES = new Set(['zai']);
const sharesProviderCache = (a, b) => Boolean(a && b && a.type === 'provider' && b.type === 'provider'
  && a.provider === b.provider && SHARED_CACHE_PROVIDERS.has(a.provider));
// A Claude copy of a conversation that went to GLM is treated as dead after this long:
// audit 2026-11-16 — returns <5 min after the last Claude turn stayed cheap (32 hops,
// 0.5M), later ones re-wrote nearly in full (median dead-copy age 519 s; a detour pushes
// the prefix past the cache lookback, so the 1-hour copy does not survive it).
const COLD_CLAUDE_AFTER_MS = 300_000;
// How long a paid cold GLM->Claude hop marks the conversation as a repeat offender.
const COLD_HOP_MEMORY_MS = 6 * 3_600_000;
// Only conversations big enough that a re-write matters (~40k+ tokens).
const COLD_HOLD_MIN_BYTES = 150_000;
/** ROUTING FAMILY for the moved split (2026-11-17 audit, finding 4): every Claude
 *  account shares one cache-per-account world; each provider (zai, kimi) is its own
 *  family — z.ai's cache is shared across that provider's accounts, so a zai→zai hop
 *  re-writes ~nothing while a Claude↔provider hop re-writes the whole prompt. */
const accountFamily = (a) => (isClaudeAccount(a) ? 'claude' : String(a?.provider || 'provider'));
// Paths only Anthropic serves. /v1/messages/batches is one too, but stays with messages.
const CLAUDE_ONLY_PATH = /^\/v1\/(?!(?:messages|models)(?:[/?]|$))/;
// Only actual Messages and native Responses requests can use an extra slot. Search,
// compaction, metadata and token counts are not evidence of model capacity.
const isInference = info => info?.modelRequest === true && info._service && !info.isCountTokens;
const cacheProvider = account => isClaudeAccount(account) ? 'claude' : account.provider === 'zai' ? 'glm' : account.provider;
const cacheOwnerKey = account => JSON.stringify([cacheProvider(account),
  nativeCodexOwnerIdentity(account) || accountIdentity(account) || (account.type === 'apikey' && credentialFp(account.credential)) || account.name]);
const efficiencyProvider = account => isClaudeAccount(account) ? 'claude' : account.provider === 'codex' ? 'codex' : 'glm';
const IDENTITY_WINDOW_MS = 15 * 60_000;
const IDENTITY_MAX_SAMPLES = 4000;
const IDENTITY_MIN_PER_SESSION = 8;
const IDENTITY_MIN_SAMPLE = 60;
const IDENTITY_DEGRADED_RATE = 0.9;
const IDENTITY_RECOVER_RATE = 0.7;
const PROVIDER_429_MIN_BENCH_SEC = 60;
const PROVIDER_429_MAX_BENCH_SEC = 15 * 60;
const PROVIDER_429_STREAK_FORGET_MS = 60 * 60 * 1000;
// routing.limits.mode 'off' only (the code before the adaptive limit, adaptive-limit.js):
// a z.ai 429 beside N running requests teaches the row a concurrency limit of N (never
// below 1), forgotten an hour after the last refusal.
const PROVIDER_CAP_FORGET_MS = 60 * 60 * 1000;
// How long a parsed routing.limits block is reused before the live config is read again.
const LIMITS_CONFIG_TTL_MS = 1_000;
// How long ambiguous 429s with the same fingerprint match across accounts (and how long a
// deferred Claude refusal waits before it may be learned).
const AMBIGUOUS_RATE_LIMIT_WINDOW_MS = 30_000;
function clampRetryAfterSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 60;
  return Math.min(Math.max(Math.ceil(n), 1), 24 * 60 * 60);
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function firstHeader(headers, names) {
  for (const name of names) {
    if (headers[name] != null) return headers[name];
  }
  return null;
}

function parseFirstInt(headers, names) {
  const value = firstHeader(headers, names);
  if (value == null) return null;
  const first = String(value).split(',')[0].trim();
  const n = parseInt(first, 10);
  return Number.isNaN(n) ? null : n;
}

function parseResetHeader(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  const first = raw.split(',')[0].trim();
  const asNumber = Number(first);
  if (Number.isFinite(asNumber)) {
    // Most reset headers are epoch seconds or delay seconds. Treat small
    // values as delay seconds; large values as epoch seconds.
    return asNumber > 10_000_000_000
      ? asNumber
      : asNumber > 1_000_000_000
        ? asNumber * 1000
        : Date.now() + asNumber * 1000;
  }
  const asDate = Date.parse(raw);
  return Number.isNaN(asDate) ? null : asDate;
}

/**
 * A capUtilization is valid only as a real number strictly inside (0,1). Everything
 * else — strings, NaN, negative, 0, >=1 — means "no cap"; an invalid EXPLICIT value
 * also logs once so a hand-edited config doesn't silently fail open (a NaN cap makes
 * every `util >= cap` comparison false = uncapped, with no error anywhere).
 */
const PLAN_CADENCE_MONTHS = { monthly: 1, quarterly: 3, annual: 12, annually: 12, yearly: 12 };

/** Optional per-account plan config: { tier, cadence, priceUsd, billingMonths }.
 *  Display-only (Capacity page Plan column + $/1M). Tolerant: anything malformed → null,
 *  never a guessed value. billingMonths defaults from the cadence word. */
export function sanitizePlan(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const rawPrice = plan.priceUsd;
  const priceUsd = typeof rawPrice === 'number' || (typeof rawPrice === 'string' && rawPrice.trim())
    ? Number(rawPrice) : NaN;
  const cadence = typeof plan.cadence === 'string' ? plan.cadence.toLowerCase() : null;
  let billingMonths = Number(plan.billingMonths);
  if (!(billingMonths > 0)) billingMonths = PLAN_CADENCE_MONTHS[cadence] || NaN;
  const out = {
    tier: typeof plan.tier === 'string' ? plan.tier.slice(0, 40) : null,
    cadence,
    priceUsd: priceUsd >= 0 && Number.isFinite(priceUsd) ? priceUsd : null,
    billingMonths: billingMonths > 0 ? billingMonths : null,
  };
  return (out.tier || out.priceUsd != null) ? out : null;
}

/** Default plan of every Anthropic (OAuth) account when none is configured (owner 2026-11-06). */
export const DEFAULT_CLAUDE_PLAN = { tier: 'Claude Max', cadence: 'monthly', priceUsd: 200, billingMonths: 1 };

/** Name → provider kind for configured or saved providers that may not have loaded
 *  this boot. A malformed config value is ignored, as every other reader ignores it. */
export function expectedCapacityProviders(...lists) {
  const pending = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (p?.name && p.provider && !pending.has(p.name)) pending.set(p.name, cacheProvider(p));
    }
  }
  return pending;
}

/** Monthly-normalized USD from a plan, or null when it cannot be derived. */
export function planMonthlyUSD(plan) {
  const p = sanitizePlan(plan);
  return (p && p.priceUsd != null && p.billingMonths) ? p.priceUsd / p.billingMonths : null;
}

function _sanitizeCap(value, name, quiet = false) {
  if (value == null) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0 && n < 1) return n;
  // `quiet` is for the second call that only resolves the MODE from the same value —
  // it would otherwise print the identical complaint twice per account per load.
  if (!quiet) console.log(`[Maxpool] Ignoring invalid capUtilization ${JSON.stringify(value)} for "${name}" — expected 0-1`);
  return null;
}

/**
 * The cap MODE for an account. Only meaningful when a cap is set. 'fixed' must be
 * asked for EXPLICITLY; everything else (absent, unknown string) resolves to
 * 'dynamic' — the owner's directive that the dynamic cap "become the new default for
 * the accounts that currently have the fixed cap", which is exactly the config shape
 * with a `capUtilization` and no `capMode`.
 */
/** A cap ramp start is a fraction of the window in [0,1); anything else means "use the
 *  default". 1 or more would mean "never ramp", which is what `capMode:'fixed'` says
 *  properly, so it is rejected here rather than silently creating a second way to say it. */
function _sanitizeRampStart(value, name) {
  if (value == null) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0 && n < 1) return n;
  console.log(`[Maxpool] Ignoring invalid capRampStart ${JSON.stringify(value)} for "${name}" — expected 0 to <1 (use capMode:"fixed" for no ramp)`);
  return null;
}

function _capMode(value, sanitizedCap, name) {
  if (sanitizedCap == null) return null;
  if (value === 'fixed' || value === 'dynamic') return value;
  // Absent is the migration case and is silent BY DESIGN — every pre-2026-09-24 config
  // has a cap and no mode, and the owner asked for those to become dynamic. A value that
  // is present but unrecognised is a typo, and swallowing it silently would be the same
  // fail-open-without-a-word shape _sanitizeCap exists to prevent for the number.
  if (value != null) {
    console.log(`[Maxpool] Ignoring unknown capMode ${JSON.stringify(value)} for "${name}" — expected "fixed" or "dynamic"; using dynamic`);
  }
  return 'dynamic';
}

/**
 * How far into a quota window we are, 0-1, from its reset stamp. Returns null when the
 * stamp is unusable (absent / non-finite) so every caller can fail CLOSED rather than
 * inventing a position in a window it cannot see. A stamp in the past clamps to 1
 * (window over) and one further out than a nominal window clamps to 0 — both are real
 * states around a rollover, and neither may produce a NaN.
 */
function _windowElapsedRatio(resetAt, durationMs, now) {
  if (!Number.isFinite(resetAt) || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  // A stamp in the PAST means the window already rolled and we have not yet learned the
  // new one — so our POSITION in the live window is unknown, and the utilization we hold
  // belongs to the window that closed. Treating that as "fully elapsed" would ramp the cap
  // to its ceiling on stale data: reproduced on a provider account (providerWk 0.55, stamp
  // 3 days past) reading `normal` where the fixed cap says `capped`, and provider stamps
  // are never cleared by _clearExpiredQuotas, so a probe outage holds that state open
  // indefinitely. Unknown position must fail CLOSED to the floor, like a missing stamp.
  if (resetAt <= now) return null;
  // `resetAt > now` is guaranteed above and `durationMs > 0`, so the ratio cannot exceed
  // 1; only the LOW side needs bounding, for a stamp further out than one nominal window
  // (a vendor window longer than we assume) which must read as "window just started".
  return Math.max(0, (durationMs - (resetAt - now)) / durationMs);
}

/** B1/B2 (2026-11-10): normalize a REMOTE status row's reset payload. One shared
 *  shape for syncRemoteMirrors and the TUI benched-twin overlay. An older cloud
 *  omits the new fields: a missing `eligible` reads `grants.length>0` (holdings
 *  still display, never a silent 0 — the "cloud rows show no resets" bug);
 *  missing new grant fields take the fail-closed default from A1; a missing
 *  capLift means no lift (never recomputed from the mirror's listing copy). */
export function normalizeRemoteResets(ra) {
  if (!ra) return { resetCards: null, resetGrants: null, capLift: null, resetOutcomes: null };
  const out = { resetCards: null, resetGrants: null, capLift: null, resetOutcomes: null };
  // The holder's reset outcomes (dashboard line), as exported: kind/util/at/seenAt per
  // window. An older cloud omits them; anything malformed is dropped window by window.
  if (ra.resetOutcomes && typeof ra.resetOutcomes === 'object') {
    const kept = {};
    for (const [w, o] of Object.entries(ra.resetOutcomes)) {
      if (['weekly', '5h', 'model'].includes(w) && Object.values(RESET_OUTCOME).includes(o?.kind) && Number.isFinite(o.at)) {
        kept[w] = { kind: o.kind, util: Number.isFinite(o.util) ? o.util : null, at: o.at,
          ...(Number.isFinite(o.seenAt) ? { seenAt: o.seenAt } : {}) };
      }
    }
    if (Object.keys(kept).length) out.resetOutcomes = kept;
  }
  if (ra.resetCards && typeof ra.resetCards === 'object') {
    out.resetCards = {
      fiveHour: Array.isArray(ra.resetCards.fiveHour) ? ra.resetCards.fiveHour : [],
      weekly: Array.isArray(ra.resetCards.weekly) ? ra.resetCards.weekly : [],
      checkedAt: ra.resetCards.checkedAt ?? null,
      stale: Boolean(ra.resetCards.stale),
      lastError: ra.resetCards.lastError ?? null,
    };
  }
  if (ra.resetGrants && typeof ra.resetGrants === 'object') {
    const grants = Array.isArray(ra.resetGrants.grants) ? ra.resetGrants.grants : [];
    out.resetGrants = {
      grants,
      nextGrantId: ra.resetGrants.nextGrantId ?? null,
      cooldownUntil: ra.resetGrants.cooldownUntil ?? null,
      // Missing eligible (an older cloud export) → display iff grants exist.
      eligible: ra.resetGrants.eligible !== undefined ? ra.resetGrants.eligible !== false : grants.length > 0,
      checkedAt: ra.resetGrants.checkedAt ?? null,
      stale: Boolean(ra.resetGrants.stale),
      lastError: ra.resetGrants.lastError ?? null,
    };
  }
  if (ra.capLift && typeof ra.capLift === 'object') {
    // `ceiling` is the holder's computed lifted cap (null = full lift). A give-back
    // lift MUST carry it — without it the mirror would read a full lift.
    const ceiling = Number.isFinite(ra.capLift.ceiling) ? ra.capLift.ceiling : null;
    out.capLift = { active: ra.capLift.active === true, since: ra.capLift.since ?? null, mode: ra.capLift.mode ?? null, ceiling };
  }
  return out;
}

/** A linked pool's banked-reset expiry summary (status field `codexResetExpiry`), cut
 *  down to three numbers. Anything else in the payload is dropped, so a credit id or
 *  title can never reach this pool's table, status or logs by this route. `null` =
 *  unknown, which is a different fact from `earliestExpiresAt: null` (non-expiring). */
export function normalizeCodexResetExpiry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { checkedAt, count, earliestExpiresAt } = raw;
  if (!Number.isFinite(checkedAt) || !Number.isInteger(count) || count < 0 || count > 999) return null;
  if (earliestExpiresAt != null && !Number.isFinite(earliestExpiresAt)) return null;
  return { checkedAt, count, earliestExpiresAt: earliestExpiresAt ?? null };
}


// Before meter provenance was persisted a shared 5h reading could be genuine
// or copied from a named meter. Preserve its protection only until the stated
// reset or an authoritative replacement. Never resurrect an unbounded reading.
function expireLegacyCodexSession(q, now) {
  if (!q.codexSharedFiveHourVerified && !(Number.isFinite(q.unified5hReset) && q.unified5hReset > now)) {
    q.unified5h = q.unified5hReset = null;
  }
}

function mergeScopedReadings(previous, readings) {
  const now = Date.now();
  const fresh = {};
  for (const [fam, e] of Object.entries(readings)) {
    if (!e) continue;
    fresh[fam] = {
      utilization: e.utilization != null ? clamp01(e.utilization) : null,
      resetAt: e.resetAt != null ? e.resetAt : null,
      severity: e.severity || null,
      isActive: e.isActive !== false,
      ...(e.reactive === true ? { reactive: true } : {}),
    };
  }
  for (const [fam, pe] of Object.entries(previous || {})) {
    if (!pe || !pe.reactive || pe.resetAt == null || pe.resetAt <= now) continue;
    const f = fresh[fam];
    // Probe absent, null, or LOWER than the reactive bench → keep the bench.
    // Probe CONFIRMS >= the reactive level → take the fresh reading (still >=
    // threshold, so still exhausted; no stickiness needed).
    if (!f || f.utilization == null || f.utilization < (pe.utilization ?? 0)) {
      fresh[fam] = { ...pe };
    }
  }
  return fresh;
}

/** A table with the set of cells that differ from its preset ('from>to'). */
function withEdits(table, preset) {
  const edited = new Set();
  for (const [from, row] of Object.entries(table.cells)) {
    for (const [to, v] of Object.entries(row)) if (preset?.[from]?.[to] !== v) edited.add(`${from}>${to}`);
  }
  return { ...table, edited };
}

function _legacyKeyStamp(s) {
  const p = s?.providers || {};
  return JSON.stringify([s?.crossProviderFallbackPolicy, s?.providerCrossFallback, s?.sessionRouting,
    p.zai?.claudeFallback, p.kimi?.claudeFallback, p.codex?.sessionRouting]);
}

export class AccountManager {
  constructor(accounts, switchThreshold = 0.90, schedulerOptions = {}, dependencies = {}) {
    this.scheduler = { ...DEFAULT_SCHEDULER, ...schedulerOptions };
    // A config written by an older default carries 0.999 — the bench that stalled resets
    // (owner 2026-11-28). It reads as the limit; any other operator value stands.
    if (this.scheduler.weeklyExhaustedThreshold === LEGACY_WEEKLY_EXHAUSTED_DEFAULT) {
      this.scheduler.weeklyExhaustedThreshold = POLICY.limitReached;
    }
    // Migrate the legacy single-value policy to the new mode if the caller (config)
    // set `crossProviderFallbackPolicy` but not `routingMode`. The per-provider
    // `providers[<key>].claudeFallback` still works under the prefer-* modes.
    // IMPORTANT: when schedulerOptions is empty (no explicit crossProviderFallbackPolicy),
    // the DEFAULT_SCHEDULER value 'never' triggers migration. But the old behaviour
    // under 'never' WAS sticky pinning — so the default must map to 'sticky', not
    // 'prefer-claude'. Only an EXPLICIT 'always' in the caller's config changes the mode.
    if (!schedulerOptions.routingMode) {
      const leg = schedulerOptions.crossProviderFallbackPolicy;
      if (leg === 'always') this.scheduler.routingMode = 'balance';
      else if (leg === 'when-exhausted') this.scheduler.routingMode = 'prefer-claude';
      // 'never' or unset → sticky (the historical default: sessions pin to one account)
      else this.scheduler.routingMode = 'sticky';
    }
    this._refreshAccessToken = dependencies.refreshAccessToken || refreshAccessToken;
    this._refreshOpenAIToken = dependencies.refreshOpenAIToken || refreshOpenAIToken;
    this._refreshNativeCodexToken = dependencies.refreshNativeCodexToken || refreshNativeCodexToken;
    // Named-caller request attribution (team pools): callerName → requests served.
    // Server-side (not TUI-side) so headless pools feed the web screen too.
    this.callerCounts = new Map();
    this.recentMessageRoutes = new Map();
    // Per-person usage analytics (owner 2026-10-29; red-team verdict: persisted
    // buckets, requests AND tokens, never the rotating event log). caller -> {
    //   hours: { 'YYYY-MM-DDTHH' UTC: {req, tok} } (rolling 48)
    //   days:  { 'YYYY-MM-DD' UTC: {req, tok} }    (rolling 35)
    //   total: {req, tok}
    // }. A request ROUTED TO A LINKED POOL is not counted here (SC22: no double
    // counting — the serving pool owns it), enforced by countRequest's caller.
    this.callerStats = new Map();
    // PER-PERSON ROUTING (owner 2026-12-10): account → person assignments learned from use.
    // Its config, the per-account hand settings and the client names are wired by the
    // server (setPerPersonSource); until then no caller is a person, so nothing changes.
    // ADAPTIVE PER-ACCOUNT LIMIT (2026-12-20, adaptive-limit.js): routing.limits, read
    // live from the server's config once wired (setLimitsSource), else from the scheduler
    // options (`limits`). Saved limits wait here, by account name, until the row exists.
    this._limitsSource = null;
    this._limitsCache = null;
    this._savedLimits = new Map();
    this._leaseSeq = 0;
    // The one trial in flight per limit family (claude / zai / kimi / codex): family → lease.
    this._limitTrials = new Map();
    this._scheduleObservation = dependencies.scheduleObservation ?? setTimeout;
    this._pendingRefusals = new Map(); // one in-memory observation and timer per Claude account
    this._claudePressureAt = -Infinity;
    // 5-hour readings at dispatch and during replies on this pool's own accounts (design
    // stage 6): anonymous counts, last 24 h, in getStatus().quotaObservations.
    this.quotaObservations = new QuotaObservations();
    // Live leases carrying a snapshot, by account: the reply's own first quota write sets
    // each one's baseline. Emptied at release, so it never outgrows what is in flight.
    this._quotaObsLeases = new Map();
    this.perPerson = new PerPersonRouter({
      getAccounts: () => this.accounts,
      seedUse: () => new Map([...this.callerWindowStats()].map(([n, w]) => [n, w?.d7?.req || 0])),
    });
    // Team-pool links (owner D8): remote pools as accounts + duplicate benching.
    this.poolLinks = [];
    this._remoteProviderCache = new Map();
    this._remoteIdentities = new Map();
    this._benchedByPool = [];
    this.poolUpSince = Date.now();
    this.accounts = accounts.map((acct, index) => ({
      index,
      name: acct.name,
      type: acct.type,
      provider: acct.provider || (acct.type === 'provider' ? 'provider' : 'anthropic'),
      accountUuid: acct.accountUuid || null,
      organizationUuid: acct.organizationUuid || null,
      oauthClientId: acct.oauthClientId || null,
      codexAuth: acct.codexAuth || null,
      codexAccountId: acct.codexAccountId || null,
      codexModels: acct.codexModels || null,
      autoRedeemReset: acct.autoRedeemReset,
      credential: acct.accessToken || acct.authToken || acct.apiKey,
      upstream: acct.upstream || null,
      authHeader: acct.authHeader || null,
      profiles: acct.profiles || (acct.type === 'provider' ? ['all'] : ['claude', 'all']),
      priority: Number.isFinite(acct.priority) ? acct.priority : 0,
      // USAGE CAP (owner-directed 2026-08-26): reserve capacity on this account —
      // the proxy benches it at capUtilization of BOTH the 5h and 7d windows, keeping
      // the rest for out-of-band use. null/undefined = fully utilized (the default;
      // no behavior change). SANITIZED at parse: non-finite/out-of-range values drop
      // to null HERE, visibly (below), so a hand-edited "50" or "abc" in the config
      // can never fail the >= comparisons open as NaN.
      capUtilization: _sanitizeCap(acct.capUtilization, acct.name),
      // CAP MODE (owner-directed 2026-09-24). 'dynamic' is the DEFAULT for any account
      // that carries a cap: the value above becomes a FLOOR, and the effective cap ramps
      // toward switchThreshold as the window nears its reset, so reserved-but-unused
      // capacity is spent instead of dying at reset. `capMode:'fixed'` opts back in to the
      // constant cap. Uncapped accounts carry no mode (nothing to modulate).
      capMode: _capMode(acct.capMode, _sanitizeCap(acct.capUtilization, acct.name, true), acct.name),
      // Per-account overrides for the two numbers that decide how much reserve is kept
      // and for how long. Defaults live in DEFAULT_SCHEDULER; these exist because the
      // right answer is the OWNER's (how much of their own account to hold back, and
      // from when), not a constant buried in the scheduler.
      capCeiling: _sanitizeCap(acct.capCeiling, acct.name, true),
      capRampStart: _sanitizeRampStart(acct.capRampStart, acct.name),
      // The account's own 5-hour pause point (design 2.5), or null: the install's cutoff for
      // Claude and ChatGPT, 100% for GLM and Kimi. A cap below it still wins.
      sessionThreshold: sessionThresholdOf(acct),
      model: acct.model || null,
      modelMap: acct.modelMap || null,
      plan: sanitizePlan(acct.plan),
      stripBetaHeaders: Boolean(acct.stripBetaHeaders),
      runtime: Boolean(acct.runtime),
      enabled: acct.enabled !== false,
      refreshToken: acct.refreshToken || null,
      expiresAt: acct.expiresAt || null,
      status: 'active',
      // No quota is known at startup, so start probing: the first response for
      // an account reveals its weekly limit and triggers re-evaluation.
      probing: true,
      quota: emptyQuota(),
      usage: {
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalPaidTokens: 0,
        totalRequests: 0,
        lastUsed: null,
      },
      inFlight: 0,
      activeWeight: 0,
      completedRequests: 0,
      failedRequests: 0,
      loadEvents: [],
      consecutiveFailures: 0,
      lastStatus: null,
      lastResponseMs: null,
      lastAcceptedAt: null,
      lastError: null,
      lastErrorAt: null,
      cooldownUntil: null,
      provisionalUpstreamFingerprint: null,
      provisionalUpstreamUntil: null,
      rateLimitedUntil: null,
      provisionalRateLimitFingerprint: null,
      recoveredAt: null,
      lastQuotaLogKey: null,
    }));
    this.currentIndex = 0;
    this.nextIndex = 0;
    this.switchThreshold = switchThreshold;
    this.routingMode = 'automatic';
    this.preferredAccountName = null;
    this.sessionBindings = new Map();
    // Cache affinity: conversation (terminal + prefix hash) → last account name.
    // Bounded LRU — oldest conversations drop first; a dropped entry only means the
    // next turn is balanced fresh.
    this.conversationLastAccount = new Map();
    this.conversationProvider = new Map();
    this.conversationOrigin = new Map();   // key -> the provider a chat belongs to (move-over table)
    this.pendingSessionProviders = new Map();
    this.sessionProviderDrain = false;
    this.nativeCodexConversationOwners = new Map();
    // When that account last SERVED the conversation (first real upstream byte) —
    // holdsWarmConversation reads it. Same LRU bound, in-memory like the map above.
    this.conversationLastServedAt = new Map();
    // CLAUDE WARM HOLD log memory: conversation key → the holder its one `warm-hold=…:kept`
    // line was written for (one line per conversation per holder, not per turn).
    this.conversationWarmHoldLogged = new Map();
    // Final client outcomes of POST /v1/messages at THIS (edge) pool, 1 h ring.
    this.clientOutcomes = [];
    // _homeKey (affinityKey, else sessionKey) → { name, at, detoured } of the last CLAUDE
    // account only (a GLM/Kimi turn never overwrites the name; it sets `detoured`), so a
    // conversation returning from a provider detour can go home.
    this.conversationLastClaudeAccount = new Map();
    // _homeKey → time of the last SERVED GLM->Claude hop that landed on a cold Claude copy
    // (repeat cold-hop hold, see _coldClaudeHold).
    this.conversationColdClaudeHops = new Map();
    // Conversation-identity HEALTH (owner 2026-11-08: "make sure this cannot degrade
    // silently"). Twice in one day a Claude Code request-shape detail (a moving
    // cache_control marker, then a per-request billing checksum) made every turn hash
    // to a new conversation id — affinity went silently inert. Rolling sample of
    // (terminal, conversation id) per request; see _noteIdentityHealth.
    this.identityHealth = { samples: [], degraded: false, since: null, lastRate: null, lastN: 0 };
    this._peakCache = null;   // per-UTC-minute peak-window memo (see _peakStateFor)
    // CAPACITY LEDGER (2026-08-22): observed tokens per completed window cycle, so
    // "true capacity" is comparable across providers. Restored from state on boot.
    this.capacity = new CapacityLedger();
    this._bindCapacityIdentity();
    this.routingService = new RoutingServiceAnalytics();
    this.placementCounts = { since: Date.now(), observed: 0, comparable: 0, disagreed: 0, successful: 0, failed: 0 };
    this.placementTanks = new WeakMap();
    this.routingCapacity = new RoutingCapacityAnalytics({
      demandBetween: (start, end) => this.routingService.demandBetween(start, end),
    });
    this.sessionPolicies = new Map();
    this.upstreamThrottle = {
      until: null,
      reason: null,
      probeInFlight: false,
      count: 0,
      lastAt: null,
    };
    this.ambiguousRateLimits = new Map();
    this.queueState = {
      nextId: 1,
      waiting: [],
      lastAdmissionAt: 0,
      rampUntil: 0,
      bytes: 0, // aggregate buffered body bytes across all held requests
    };
    this.admissionPaused = false;
    // Single-writer baton: only the lease holder may rotate OAuth refresh tokens
    // (refresh tokens are single-use; two refreshers brick the account). A worker
    // booted headless during a reload starts WITHOUT the lease and refreshes
    // nothing until it acquires the baton. Default true so the standalone /
    // direct-listen (non-supervised, headless service) path is unchanged.
    this.writerLease = true;
  }

  /**
   * Acquire/release the single-writer baton. While released, ensureTokenFresh is
   * a no-op (the worker serves on its existing access tokens but never rotates a
   * single-use refresh token — that's the lease holder's job).
   */
  setWriterLease(held) {
    if (this.writerLease !== Boolean(held)) this._cancelPendingRefusals();
    this.writerLease = Boolean(held);
  }

  /**
   * Get the best available account, rotating if the current one is near quota.
   * Returns null if all accounts are exhausted.
   */
  getActiveAccount(requestInfo = {}, excludedIndexes = new Set(), placement = null) {
    this.refreshExpiredQuotas();
    // SHARE AS LAST RESORT (owner 2026-12-20): first every allowed account of every allowed
    // provider WITHOUT running beside another person's work; only when that finds nothing,
    // the same selection again with overlap allowed. Nothing waits in between.
    if (this.perPerson.needsNoOverlapPass(requestInfo)) {
      return this._selectSharing(requestInfo, excludedIndexes, placement);
    }
    return this._selectNext(requestInfo, excludedIndexes, requestInfo.now, placement);
  }

  /** SHARE AS LAST RESORT: the same selection twice, first with no account that someone
   *  else is working on, then, only when that finds nothing, with overlap allowed. The two
   *  passes run on separate request views, so a per-request memo filled by the first (the
   *  pressure count of free routes) does not leak into the second. Nothing waits between
   *  them. Returns the account, or null. */
  _selectSharing(requestInfo, excludedIndexes, placement) {
    // A ChatGPT chat stays on the account that owns its thread, whoever else is on it.
    const lastName = this._perPersonLast(requestInfo, this.perPerson.personOf(requestInfo.caller));
    if (lastName && this.accounts.some(a => !a.remote && a.name === lastName && perPersonFamily(a) === 'codex')) {
      return this._selectNext(requestInfo, excludedIndexes, requestInfo.now, placement);
    }
    // A flat copy: the move-over table copies the request with { ...ri }, which would lose
    // every inherited field of a prototype view.
    const view = { ...requestInfo, _ppNoOverlap: true, pinRefusal: null, pinRefusedBusy: false };
    const now = requestInfo.now;
    const account = this._selectNext(view, excludedIndexes, now, placement);
    if (account) {
      // Keep every selection side effect (including limit trial booking), not the
      // pass marker or refusal evidence from candidates that lost.
      const { _ppNoOverlap, ...selected } = view;
      Object.assign(requestInfo, selected, { pinRefusal: null, pinRefusedBusy: false });
      return account;
    }
    if (requestInfo.sharingNoOverlapFirst && view.pinRefusal) {
      // A linked pool has another route with no overlap: refuse here (cause `overlap`)
      // instead of running beside someone else's work.
      requestInfo.pinRefusal = view.pinRefusal;
      requestInfo.pinRefusedBusy = view.pinRefusedBusy;
      return null;
    }
    // The no-overlap pass's refusal evidence (a pinned row refused as in use by someone
    // else) is not the second pass's answer.
    return this._selectNext(requestInfo, excludedIndexes, now, placement);
  }

  /** Is there an account this request could take WITHOUT running beside someone else's work?
   *  (A linked pool asks this before it lets the serving pool overlap: an idle account on
   *  another provider or pool comes first.) */
  hasNonOverlappingRoute(requestInfo = {}, excludedIndexes = new Set(), now = Date.now()) {
    const policy = this.perPerson.policy();
    if (policy !== 'last-resort') return this.hasAvailableRoute(requestInfo, excludedIndexes, now);
    return this.hasAvailableRoute({ ...requestInfo, _ppNoOverlap: true }, excludedIndexes, now);
  }

  nextRetryForRequest(requestInfo = {}, excludedIndexes = new Set(), now = Date.now()) {
    return this._withMoves(requestInfo, excludedIndexes, now, () => this._nextRetryForRequestWithPolicy(requestInfo, excludedIndexes, now));
  }

  _nextRetryForRequestWithPolicy(requestInfo, excludedIndexes, now) {
    this.refreshExpiredQuotas();
    const upstreamRetry = this._upstreamThrottleRetry();
    if (upstreamRetry && !this._hasAvailableProvider(requestInfo, excludedIndexes)) {
      return upstreamRetry;
    }

    const profile = requestInfo.profile || 'claude';
    let soonestTemporary = Infinity;
    let temporaryCause = null;
    let soonestWeekly = Infinity;
    let soonestBoundedHold = Infinity;    // recoverable-transient accounts (weekly-critical last-resort, or concurrency-capped): always a bounded re-poll (known short-term resets route through soonestTemporary instead)
    let boundedHoldCause = null;
    let weeklyUnknownReset = 0; // weekly-exhausted accounts whose reset time we don't know yet
    let matchingRoutes = 0;
    const reasons = {};

    const note = reason => {
      reasons[reason] = (reasons[reason] || 0) + 1;
    };

    for (const account of this.accounts) {
      if (excludedIndexes.has(account.index)) continue;
      const matches = this._matchesRequest(account, profile, requestInfo);

      // A signed-thinking request behind the TRANSIENT FIFO queue-fairness gate
      // (a ticket in its way is queued and this newcomer hasn't registered a ticket
      // yet - the `!requestInfo.queueTicket` clause in _matchesRequest) must still be
      // CONSIDERED for retry timing, not skipped. Such a request has NO fallback:
      // providers are barred (signed thinking), so dropping the account here — and
      // losing its REAL cooldown / rate-limit / 5h reset — collapses the oracle to
      // Infinity and KILLS the session. Two reproduced kills (2026-06-27): a queue
      // forms, then either (a) healthy accounts sit idle behind it, or (b) a
      // network blip has cooled EVERY account, and the thinking newcomer dies with
      // the false "all N are at their 5h or weekly limit". The gate lifts the
      // instant the request registers a ticket, so bypass it for retry timing here.
      // Still respected: admissionPaused (restart/shutdown shed → stays terminal),
      // upstream-throttle (handled by the early return above), and structural
      // profile / provider-thinking compatibility. Scoped to THINKING on purpose: a
      // non-thinking newcomer can fall back to a provider or be cheaply retried, so
      // the gate keeps shedding it as backpressure (never grow the queue past its
      // cap under a pure-concurrency burst).
      const fairnessOnlyBlock = !matches
        && this._requiresAnthropicThinkingIntegrity(requestInfo)
        && account.type !== 'provider'
        && this._isRequestCompatible(account, profile, requestInfo)
        && !this.admissionPaused
        && !this._isUpstreamThrottleBlocking()
        && !requestInfo.queueTicket
        && !requestInfo.queueAdmitted
        && this._queuedAheadInTheWay(requestInfo, account);

      if (!matches && !fairnessOnlyBlock) {
        if (account.type === 'provider' && this._requiresAnthropicThinkingIntegrity(requestInfo)) {
          note('provider_fallback_disabled_signed_thinking');
        }
        continue;
      }

      matchingRoutes++;

      // NEVER claim available:0 for a fairness-gated account — _selectNext still
      // refuses it (the gate), so an available verdict would desync the oracle from
      // selection and spin the caller. A healthy gated account holds a bounded
      // re-poll (queued_behind_fairness); a transiently-blocked one (cooldown /
      // rate-limit / 5h cap) falls through so its REAL short-term reset drives a
      // finite hold. It must NEVER contribute the WEEKLY reset (days) — that is the
      // multi-day-hang the bounded path fences off; see the !fairnessOnlyBlock
      // guards on the weekly branches below.
      if (!fairnessOnlyBlock && this._isAvailable(account, { allowWeeklyReserve: true, model: this._availabilityModel(account, requestInfo), now })) {
        return {
          available: true,
          retryAfterMs: 0,
          cause: 'available',
          reasons,
          matchingRoutes,
        };
      }
      if (fairnessOnlyBlock && this._isAvailable(account, { allowWeeklyReserve: true, allowWeeklyCritical: true, model: this._availabilityModel(account, requestInfo), now })) {
        soonestBoundedHold = Math.min(soonestBoundedHold, BOUNDED_REPOLL_HOLD_MS);
        if (!boundedHoldCause) boundedHoldCause = 'queued_behind_fairness';
        continue;
      }

      const retry = this._retryInfo(account, this._availabilityModel(account, requestInfo), now);
      note(retry.cause);
      if (!fairnessOnlyBlock && retry.weeklyCritical && this._isAvailable(account, { allowWeeklyReserve: true, allowWeeklyCritical: true, model: this._availabilityModel(account, requestInfo) })) {
        return {
          available: true,
          retryAfterMs: 0,
          cause: 'weekly_critical_last_resort',
          reasons,
          matchingRoutes,
        };
      }
      if (retry.queueable && retry.retryAt) {
        // A known, soon short-term reset (5h cap / rate-limit / cooldown) — even on
        // a weekly-critical account, this is the REAL near-term recovery time, so
        // it holds here with the true cause rather than the distant weekly reset.
        const ms = retry.retryAt - now;
        if (ms < soonestTemporary) {
          soonestTemporary = ms;
          temporaryCause = retry.cause;
        }
      } else if (retry.weeklyCritical || retry.transientCap) {
        // A recoverable-transient block with no queueable short-term reset — a
        // weekly-critical account (last-resort usable) or an otherwise-healthy
        // account at its concurrency cap. _retryInfo always reaches here with
        // retryAt:null (a KNOWN short-term reset is queueable and routes through
        // soonestTemporary above), so the hold is a bounded re-poll. Recoverable by
        // definition — hold finite, never collapse to Infinity and KILL the session.
        soonestBoundedHold = Math.min(
          soonestBoundedHold,
          retry.providerCapOnly && !retry.weeklyCritical ? PROVIDER_CAP_REPOLL_HOLD_MS : BOUNDED_REPOLL_HOLD_MS,
        );
        // Label precedence: an account that is BOTH weekly-critical and short-term
        // capped is fundamentally weekly_critical; concurrency_cap only labels the
        // hold when no weekly-critical account contributed it.
        if (retry.weeklyCritical) boundedHoldCause = 'weekly_critical';
        else if (!boundedHoldCause) boundedHoldCause = 'concurrency_cap';
      } else if (!fairnessOnlyBlock && retry.cause === 'weekly_exhausted' && retry.retryAt) {
        // A fairness-gated account NEVER contributes the weekly reset: holding a
        // thinking session for days behind the queue is the over-correction we
        // avoid (a weekly-exhausted gated fleet stays terminal → honest error,
        // matching the no-newcomer-vs-queue distinction). Only its short-term reset
        // (above) or the bounded hold may fire.
        const ms = retry.retryAt - now;
        if (ms < soonestWeekly) soonestWeekly = ms;
      } else if (!fairnessOnlyBlock && retry.cause === 'weekly_exhausted' && !retry.retryAt) {
        // Weekly-capped but we haven't learned the reset time (cold start /
        // probe failure). We cannot estimate a wait — flag it so the caller
        // emits an honest "reset time unknown" error instead of waiting forever.
        weeklyUnknownReset++;
      }
    }

    // Min-merge ALL THREE recovery buckets and emit the cause of the SOONEST one.
    // A weekly-critical account is last-resort usable and frees when its
    // short-term blocker clears (often ~minutes); a weekly-exhausted account is
    // unusable until its full 7d reset. Picking any one bucket ahead of the others
    // (the old temporary-then-weekly-then-critical order) could mask a sibling's
    // sooner recovery behind a far reset — error-fasting a holdable request and
    // emitting a misleading multi-day Retry-After.
    const recoveries = [
      { ms: soonestTemporary, cause: temporaryCause || 'temporary_unavailable' },
      { ms: soonestWeekly, cause: 'weekly_exhausted' },
      { ms: soonestBoundedHold, cause: boundedHoldCause || 'weekly_critical' },
    ].filter(r => Number.isFinite(r.ms));
    if (recoveries.length) {
      const best = recoveries.reduce((a, b) => (b.ms < a.ms ? b : a));
      return {
        available: false,
        retryAfterMs: Math.max(0, best.ms),
        cause: best.cause,
        reasons,
        matchingRoutes,
      };
    }

    if (weeklyUnknownReset > 0) {
      return {
        available: false,
        retryAfterMs: Infinity,
        cause: 'weekly_reset_unknown',
        reasons,
        matchingRoutes,
      };
    }

    return {
      available: false,
      retryAfterMs: Infinity,
      cause: matchingRoutes ? 'unavailable' : 'no_eligible_route',
      reasons,
      matchingRoutes,
    };
  }

  hasAvailableRoute(requestInfo = {}, excludedIndexes = new Set(), now = Date.now()) {
    this.perPerson.settle(now);
    return this._withMoves(requestInfo, excludedIndexes, now, () => this._hasAvailableRouteWithPolicy(requestInfo, excludedIndexes, now));
  }

  _hasAvailableRouteWithPolicy(requestInfo, excludedIndexes, now) {
    this.refreshExpiredQuotas();
    const profile = requestInfo.profile || 'claude';
    // Route-EXISTENCE check only (order-independent `.some`): unlike the acquire
    // path's re-home loop, pass ORDER doesn't matter here — the bound 2-entry set
    // covers the same accounts (reserve+critical) — so it intentionally is NOT
    // unified to the healthy-first ladder. Do not "sync" these.
    const hasBinding = Boolean(requestInfo.sessionKey && this.sessionBindings.has(requestInfo.sessionKey));
    const weeklyPasses = hasBinding
      ? [
          { allowWeeklyReserve: true, allowWeeklyCritical: false },
          { allowWeeklyReserve: true, allowWeeklyCritical: true },
        ]
      : [
          { allowWeeklyReserve: false, allowWeeklyCritical: false },
          { allowWeeklyReserve: true, allowWeeklyCritical: false },
          { allowWeeklyReserve: true, allowWeeklyCritical: true },
        ];

    const hasRoom = weeklyPasses.some(options => this.accounts.some(account => {
      if (excludedIndexes.has(account.index)) return false;
      if (!this._matchesRequest(account, profile, requestInfo)) return false;
      // A row that JUST refused busy (pinBusyUntil, clamped 1-5 s) is no route for a NEW
      // placement — else the queue pacer re-tries an all-busy pool in a sub-second spin.
      // Its holder may still use it, unless this request already gave up waiting on it
      // (_busyExcluded). The DEPTH half of _pinBusyForNew (30 s-poll snapshot, one slot
      // short of the limit) is deliberately NOT consulted here: the cloud still accepts
      // at limit-1, so that row is a route — depth belongs to placement RANKING only
      // (_selectNext's coolBest), matching what the acquire path would actually do.
      if (this._recentlyRefusedBusy(account, now)
        && (!this._holdsRequest(account, requestInfo) || requestInfo._busyExcluded?.has(account.name))) return false;
      return this._isAvailable(account, { ...options, model: this._availabilityModel(account, requestInfo), now });
    }));
    if (hasRoom) return true;
    // A due trial can wake a queued request even while every ordinary slot is full.
    // The queue poll still calls canAdmitQueuedRequest before resuming the waiter.
    return Boolean(requestInfo.queueTicket && this._canRunLimitTrial(requestInfo)
      && this.accounts.some(account => this._trialEligible(account, profile, requestInfo, excludedIndexes, now)));
  }

  /** Request-side trial gates, shared by the queue poll and selection. */
  _canRunLimitTrial(requestInfo) {
    const pinned = requestInfo.pinAccount != null;
    return this._limitsAdaptive() && isInference(requestInfo) && !requestInfo._limitTrialUsed
      && !requestInfo.pinnedAccountName && (!pinned || (requestInfo.pinHop === '1' && !requestInfo.codexReplayUsed));
  }

  /** Account-side trial gates, shared by the queue poll and selection. */
  _trialEligible(account, profile, requestInfo, excludedIndexes, now) {
    const pinned = requestInfo.pinAccount != null;
    if (excludedIndexes.has(account.index) || account.remote || account.poolBenchedBy) return false;
    // A pin recovers only on the row the linked pool named, never a set sibling.
    if (pinned && account.name !== requestInfo.pinAccount) return false;
    const b = this._limitBounds(account);
    const limit = currentLimit(account.adaptiveLimit, b);
    if ((account.inFlight || 0) !== limit || (pinned && !limitRecovering(account.adaptiveLimit, b))
      || !this._matchesRequest(account, profile, requestInfo, { trial: true })
      || !this._limitTrialOpen(account, now)) return false;
    // A trial is optional: never on a weekly-critical account.
    return this._isAvailable(account, { allowWeeklyReserve: true, allowWeeklyCritical: false, ignoreProviderCap: true, model: this._availabilityModel(account, requestInfo), now });
  }

  /** OUTSIDE-USAGE (2026-10-27): count every request the pool sends on a provider
   *  account, per UTC hour — the pool half of the outside-usage comparison. The
   *  map is bounded (last 25 hours) and in-memory only. */
  notePoolSend(account, at = Date.now()) {
    if (!account || account.type !== 'provider') return;
    account.poolHourly ||= new Map();
    const h = hourFloor(at);
    account.poolHourly.set(h, (account.poolHourly.get(h) || 0) + 1);
    if (account.poolHourly.size > 25) {
      for (const k of [...account.poolHourly.keys()].sort().slice(0, account.poolHourly.size - 25)) account.poolHourly.delete(k);
    }
  }

  acquireAccount(requestInfo = {}, excludedIndexes = new Set()) {
    this._noteRequestPolicy(requestInfo);
    // Capture the session's prior account BEFORE selection, so the caller can tell
    // whether this acquire MOVED the session (the thinking-signature fail-safe needs
    // the pre-migration issuing account to revert to).
    const prevCurrentName = requestInfo.sessionKey
      ? this._sessionBinding(requestInfo.sessionKey)?.currentName
      : null;
    requestInfo.returnedHome = null;   // set by the selection loop when it sends the turn home
    const key = this._affinityKey(requestInfo);
    // Compaction can replace the prompt-derived affinity key. Claude Code's
    // caller-scoped thread still identifies a previously served conversation.
    const knownThread = requestInfo.clientThreadId && this.conversationProvider.has(this._providerConversationKey(requestInfo));
    const placement = key && !knownThread && (!requestInfo.nativeCodexClient || requestInfo.identifiedSession) && !prevCurrentName && !this.conversationLastAccount.has(key) && !excludedIndexes.size
      && !requestInfo.nativeCodexOwner && !requestInfo.pinnedAccountName && !requestInfo.pinAccount
      && !requestInfo.retrySameAccountName && !requestInfo.isCountTokens && !requestInfo._placementCompared
      ? { candidates: [] } : null;
    const account = this.getActiveAccount(requestInfo, excludedIndexes, placement);
    // The D3 retry-same hint is good for exactly ONE acquire, honored or not — a stale
    // hint would pull a later failover hop back onto the account it just left.
    requestInfo.retrySameAccountName = null;
    if (!account) return null;
    let comparison = null;
    if (placement && placement.candidates.length) {
      requestInfo._placementCompared = true;
      try {
        comparison = this._comparePlacement(account, placement.candidates, requestInfo, requestInfo.now ?? Date.now());
      } catch {
        this._notePlacementFault();
      }
    }

    const weight = Math.max(1, Number(requestInfo.weight) || 1);
    const upstreamThrottleProbe = isClaudeAccount(account) && !account.remote && this._claimUpstreamThrottleProbe();
    // A turn served beside the terminal's account (its chat is warm there) does not re-home the
    // terminal: the next new chat would drag the terminal's other chats along. Nor does the
    // account it moves on to from there.
    if (requestInfo.sessionKey && !requestInfo._besideBinding) {
      // Same clock the selection above used, so the peak-failover guard can never
      // disagree with the peak tier that caused the move (defaults to real time).
      this._bindSession(requestInfo.sessionKey, account, requestInfo.model, requestInfo.now);
    }
    this._noteIdentityHealth(requestInfo);
    this._noteConversationAccount(requestInfo, account);
    this._perPersonAcquired(requestInfo, account);
    account.inFlight++;
    account.activeWeight += weight;
    account.lastUsedAt = Date.now();
    const poolSendAt = Date.now();
    this.notePoolSend(account, poolSendAt);
    // Non-null only when this acquire moved the session off its prior account.
    // A chat kept beside the terminal's account was last answered by the account it is kept on.
    const cameFrom = requestInfo._besideBinding ?? prevCurrentName;
    const migratedFromName = (cameFrom && account.name !== cameFrom) ? cameFrom : null;
    const returnedHome = requestInfo.returnedHome?.name === account.name;
    const returnedHomeSwitched = returnedHome && requestInfo.returnedHome.switched === true;
    // seq orders leases against a limit decrease (once per burst); depthAtStart is the
    // depth this request made, which says whether it used the account's whole limit.
    const lease = { account, weight, comparison, startedAt: Date.now(), upstreamThrottleProbe, migratedFromName, returnedHome, returnedHomeSwitched, requestInfo, ppPending: requestInfo._ppPending || null, poolSendAt,
      seq: ++this._leaseSeq, depthAtStart: account.inFlight };
    // The 5-hour reading at dispatch (design stage 6): this pool's own accounts, a real model
    // request only (never a count-tokens call). Booked once at release, then dropped.
    lease.quotaObs = !account.remote && isInference(requestInfo)
      ? this.quotaObservations.dispatch(accountFamily(account), fiveHourReading(account), this._pausePointFor(account), requestInfo.now ?? Date.now())
      : null;
    if (lease.quotaObs) {
      // A failover's earlier attempt left its own first-byte stamp on the shared request:
      // this lease's reply has started only once that stamp changes.
      lease.quotaObsFirstByteBefore = requestInfo._firstUpstreamByteAt ?? null;
      let live = this._quotaObsLeases.get(account);
      if (!live) this._quotaObsLeases.set(account, live = new Set());
      live.add(lease);
    }
    if (isClaudeAccount(account) && !account.remote) {
      account.lastAdaptiveLeaseSeq = lease.seq;
      this._cancelPendingRefusal(account);
    }
    // Selection and booking are synchronous: the trial pass names its pick, and the trial
    // and its family's slot are booked here in the same step. Start the clock on real traffic.
    const limit = this.accountLimit(account);
    const trialPick = requestInfo._limitTrialPick === account.name;
    requestInfo._limitTrialPick = null;
    if (limit != null && isInference(requestInfo)) {
      if (trialPick && account.inFlight > limit) {
        requestInfo._limitTrialUsed = true;
        this._limitTrialStart(account, lease);
      } else if (limit < this._limitBounds(account).ceiling) this._limitState(account);
    }
    return lease;
  }

  /** Fail-safe: snap a session's binding back to the pre-migration issuing account
   *  after a rejected cross-account thinking replay, so the retry (and future
   *  requests) route to the account that actually generated the thinking blocks.
   *  Defensive — signatures are portable in practice (verified 2026-07-02); this
   *  only fires if Anthropic ever account-binds them. */
  revertSessionBinding(sessionKey, name) {
    if (!sessionKey || !name) return;
    const binding = this._sessionBinding(sessionKey);
    if (!binding) return;
    binding.currentName = name;
    this.sessionBindings.set(sessionKey, binding);
  }

  // ── PER-PERSON ROUTING (owner 2026-12-10) ─────────────────────────────────────
  /** Wire the live config: `getConfig` → routing.perPerson, `getAccountSettings(name)` →
   *  the hand-set { assignedTo, exclusive } of that account, `getClientNames` → the
   *  proxy.clients names. All read on every call, so a change applies without a restart. */
  setPerPersonSource(sources = {}) {
    this.perPerson.setSources(sources);
  }

  /** The per-person context for THIS selection, or null when the layer must stay out:
   *  switch off, no person, a native Codex thread, a one-shot retry/sticky pin, or a bare
   *  pin (an old Mac's, or an explicit one) which is served exactly as today. */
  _perPersonSelectContext(requestInfo = {}, now = Date.now()) {
    const ctx = this.perPerson.context(requestInfo);
    if (!ctx) return null;
    if (requestInfo.nativeCodexOwner || requestInfo.nativeCodexClient) return null;
    if (requestInfo.pinnedAccountName || requestInfo.retrySameAccountName != null) return null;
    if (requestInfo.pinAccount != null && !requestInfo.pinSetActive) return null;
    this.perPerson.maintain(now, ctx.cfg);
    return ctx;
  }

  /** This person's conversation's last account on THIS pool. The pool's per-key memory
   *  counts only when no other person was last served under the key (two people with the
   *  same system prompt and first message are two conversations); a negotiated link request
   *  whose pin is the Mac's warm holder names it when this pool has no record (restart). */
  _perPersonLast(requestInfo = {}, person = null) {
    const key = this._affinityKey(requestInfo);
    const own = this.perPerson.lastFor(person, key, key ? this.conversationLastAccount.get(key) ?? null : null);
    if (own) return own;
    return requestInfo.pinWarm && requestInfo.pinAccount != null ? String(requestInfo.pinAccount) : null;
  }

  /** [weekly tier, 5-hour band] for the "not in a worse state" room test. */
  _perPersonRank(account, now = Date.now()) {
    const u = this._sessionWindowUsage(account);
    const band = u >= this.scheduler.cacheAffinityFiveHourWall ? 3
      : u >= this.scheduler.weeklyReserveThreshold ? 2
        : u >= this.scheduler.weeklySoftThreshold ? 1 : 0;
    return [WEEKLY_TIER[this._weeklyRawState(account, now)] ?? 0, band];
  }

  /** ROOM: fewer requests in flight than the measured hold limit (6; 4 on a reserve or
   *  unlocked-critical account), from routing.perPerson.room. With adaptive limits those are
   *  the values at the start limit and move with it: the limit, and on a reserve
   *  ceil(limit x 2/3) — rounded up, so a limit of 2 keeps room for 2 (design 2026-12-20). */
  _perPersonRoom(account, critUnlock, cfg) {
    const base = this._reserveTightening(account, critUnlock) < 1 ? cfg.room.reserveInFlight : cfg.room.inFlight;
    return (account.inFlight || 0) < this._scaledByLimitCeil(account, base);
  }

  /** The separate step after the selection loop: re-order its accepted candidates by
   *  person. Same family and priority tier as the loop's pick, own rows only. */
  _perPersonPick(ctx, requestInfo, best, bestPriority, cands, now = Date.now()) {
    if (!ctx || !best || best.remote) return null;
    const family = perPersonFamily(best);
    if (!this.perPerson.familyEnabled(ctx.cfg, family)) return null;
    const list = [];
    for (const c of cands) {
      if (c.priority !== bestPriority || c.account.remote || perPersonFamily(c.account) !== family) continue;
      list.push({ ...c, room: this._perPersonRoom(c.account, c.critUnlock, ctx.cfg), rank: this._perPersonRank(c.account, now) });
    }
    if (!list.some(c => c.account === best)) {
      // The loop's pick came from outside the plain candidates (a soft-cooled fallback,
      // a return home): keep it.
      return null;
    }
    const key = this._affinityKey(requestInfo);
    return this.perPerson.choose({
      person: ctx.person, cfg: ctx.cfg, cands: list, best,
      last: this._perPersonLast(requestInfo, ctx.person),
      convo: this.perPerson.conversation(key, ctx.person),
      // A Codex thread is owned by one account: a continuation elsewhere is refused.
      frozen: family === 'codex',
    });
  }

  /** The candidates the selection loop would accept for this request in `family`, outside
   *  the loop (this pool's own rows; the best priority tier among them): the same hard
   *  gates, with room and rank. `members` limits them to a link's offered set. Used where a
   *  decision is needed BEFORE the loop runs (a sticky binding, a warm link pin). */
  _perPersonCandidates(ctx, requestInfo, family, { members = null, excludedIndexes = new Set(), now = Date.now() } = {}) {
    const profile = requestInfo.profile || 'claude';
    const scoringCtx = this._scoringContext();
    const list = [];
    for (const a of this.accounts) {
      if (a.remote || perPersonFamily(a) !== family || excludedIndexes.has(a.index)) continue;
      if (members && !members.has(a.name)) continue;
      if (this.perPerson.excludes(a, requestInfo) || !this._isRequestCompatible(a, profile, requestInfo)) continue;
      const critUnlock = this._criticalUnlock(a, requestInfo, excludedIndexes, null, now);
      if (!this._isAvailable(a, { allowWeeklyReserve: true, allowWeeklyCritical: !!critUnlock, model: this._availabilityModel(a, requestInfo), now })) continue;
      // A row already at the pin-busy depth is left for the conversations it holds: the picker
      // falls back to its no-room tiers rather than piling more onto it.
      if ((this._softCooling(a, now) || this._pinBusyForNew(a, now) || this._localRowDeep(a)) && !this._holdsRequest(a, requestInfo)) continue;
      list.push({
        account: a, critUnlock, priority: this._effectivePriority(a, requestInfo, now),
        score: this._scoreAccount(a, requestInfo, scoringCtx, critUnlock),
        room: this._perPersonRoom(a, critUnlock, ctx.cfg), rank: this._perPersonRank(a, now),
      });
    }
    const tier = list.reduce((m, c) => Math.min(m, c.priority), Infinity);
    return list.filter(c => c.priority === tier);
  }

  /** Would the per-person step move this request off `held` (an account it is bound or
   *  pinned to) right now? Computed from the actual candidates — a home that is cooling,
   *  excluded, outside the offered set or in a worse state is no destination. */
  _perPersonMovesOff(ctx, requestInfo, held, opts = {}) {
    const family = perPersonFamily(held);
    if (!ctx || !held || held.remote || family === 'codex' || !this.perPerson.familyEnabled(ctx.cfg, family)) return null;
    const cands = this._perPersonCandidates(ctx, requestInfo, family, opts);
    if (!cands.length) return null;
    const key = this._affinityKey(requestInfo);
    const pick = this.perPerson.choose({
      person: ctx.person, cfg: ctx.cfg, cands, best: held,
      last: this._perPersonLast(requestInfo, ctx.person),
      convo: this.perPerson.conversation(key, ctx.person),
    });
    return pick && pick.account !== held ? pick : null;
  }

  /** Does this borrowed conversation want its one move home now, among `members`? (Opens a
   *  warm link pin to the eligible set; the selection step makes the actual pick.) */
  _perPersonReturnWanted(ctx, requestInfo = {}, members = null, excludedIndexes = new Set(), now = Date.now()) {
    if (ctx && isDynamicPolicy(this.perPerson.policy(ctx.cfg))) {
      // A warm pin stays a plain pin unless someone else is now working on that account.
      const last = this._perPersonLast(requestInfo, ctx.person);
      const lastRow = last ? this.accounts.find(a => !a.remote && a.name === last) : null;
      return Boolean(lastRow && this.perPerson.activeOthers(lastRow, ctx.person) > 0);
    }
    if (!ctx?.cfg.returnHome) return false;
    const last = this._perPersonLast(requestInfo, ctx.person);
    const lastRow = last ? this.accounts.find(a => !a.remote && a.name === last) : null;
    if (!lastRow) return false;
    const owner = this.perPerson.ownerOf(last);
    if (owner == null || owner === ctx.person) return false;
    return this._perPersonMovesOff(ctx, requestInfo, lastRow, { members, excludedIndexes, now })?.kind === 'return-home';
  }

  /** STICKY MODE: a session binding is accepted before the selection loop. For a named
   *  person it is left only when the per-person step would place this turn elsewhere: a
   *  NEW chat bound to another person's account while their own or an unassigned account
   *  has room, or a borrowed chat's one return home. Explicit pins and native Codex never
   *  get here (no per-person context); a home with no room keeps the binding. */
  _perPersonLeavesBound(ctx, requestInfo, bound, excludedIndexes, now) {
    if (!ctx || !bound || bound.remote) return false;
    if (isDynamicPolicy(this.perPerson.policy(ctx.cfg))) {
      // The session's account stays while nobody else is on it; with someone else on it the
      // per-person step looks for an account without overlap.
      if (this.perPerson.activeOthers(bound, ctx.person) === 0) return false;
      return Boolean(this._perPersonMovesOff(ctx, requestInfo, bound, { excludedIndexes, now }));
    }
    const owner = this.perPerson.routingOwnerOf(bound.name);
    if (owner == null || owner === ctx.person) return false;
    const pick = this._perPersonMovesOff(ctx, requestInfo, bound, { excludedIndexes, now });
    return Boolean(pick && (pick.kind === 'return-home' || (pick.snapshot?.turn === 'new' && pick.kind !== 'borrowed')));
  }

  /** LINK (cloud side): the accounts a negotiated pin may be served on. A new Mac sends its
   *  pick plus every eligible row of the same family and tier; this pool intersects with
   *  its own rows. While the Mac's pick is the conversation's warm holder, the pin stays a
   *  plain pin (the 60 s busy wait keeps working) unless the actual candidates send the
   *  chat home. */
  _linkPinSet(requestInfo = {}, excludedIndexes = new Set(), now = Date.now()) {
    const set = requestInfo.pinEligible;
    if (!set || requestInfo.pinAccount == null) return null;
    const ctx = this.perPerson.context(requestInfo);
    if (!ctx) return null;
    const own = name => this.accounts.find(a => !a.remote && a.name === name) || null;
    const pinned = own(String(requestInfo.pinAccount));
    let family = perPersonFamily(pinned);
    if (!family) for (const n of set) { family = perPersonFamily(own(n)); if (family) break; }
    if (!this.perPerson.familyEnabled(ctx.cfg, family)) return null;
    const members = new Set([String(requestInfo.pinAccount)]);
    for (const n of set) if (perPersonFamily(own(n)) === family) members.add(n);
    if (requestInfo.pinWarm && !this._perPersonReturnWanted(ctx, requestInfo, members, excludedIndexes, now)
      && !this._warmPinMayUseSet(pinned, family, requestInfo, now)) return null;
    return members;
  }

  /** LINK (cloud side): a warm pin stays a plain pin only so the Mac's busy wait works, and
   *  the Mac busy-waits on Claude rows alone (holdsWarmConversation). A z.ai row has no such
   *  wait and z.ai's cache is shared by every row (SHARED_CACHE_PROVIDERS), so a warm GLM pin
   *  whose row is AT its pin depth (the exact test that would refuse it "busy") may use the
   *  offered set instead: served on a sibling with room, not refused (2026-12-21 GLM
   *  full-row bounce). With room on its row it stays a plain pin, as before. A row that is
   *  unavailable without being full keeps today's "unavailable" answer, which cools the row
   *  on the Mac; a row this person may not use keeps "ineligible". */
  _warmPinMayUseSet(pinned, family, requestInfo = {}, now = Date.now()) {
    return LINK_SET_IGNORES_BUSY_FAMILIES.has(family) && pinned != null && perPersonFamily(pinned) === family
      && !this.perPerson.excludes(pinned, requestInfo)
      && (pinned.inFlight || 0) >= this.pinDepthLimit(pinned, now);
  }

  /** At acquire: the PENDING placement of this attempt. A named caller always gets one (the
   *  served line); a per-person request also gets its provisional claim. Nothing is booked
   *  until commitPerPersonServed (first deliverable byte); releaseAccount discards it. */
  _perPersonAcquired(requestInfo = {}, account) {
    requestInfo._perPerson = null;
    const prev = requestInfo._ppPending;
    if (prev && !prev.done) { prev.done = true; this.perPerson.discard(prev.prov); }
    // The lease retains this attempt even if a retry reuses requestInfo. Booking ends
    // at the first byte; occupancy lasts until release, even for an unnamed caller.
    let prov = null;
    const ctx = this.perPerson.context(requestInfo);
    const family = perPersonFamily(account);
    if (ctx && !account.remote && this.perPerson.familyEnabled(ctx.cfg, family)
      && !requestInfo.nativeCodexOwner && !requestInfo.nativeCodexClient
      && !CLAUDE_ONLY_PATH.test(requestInfo.path || '')) {
      const now = requestInfo.now ?? Date.now();
      this.perPerson.maintain(now, ctx.cfg);
      const hops = Number.parseInt(requestInfo.pinHop ?? '0', 10) || 0;
      const category = requestInfo.pinAccount == null ? 'direct'
        : requestInfo.pinEligible ? 'negotiated' : (hops > 0 ? 'legacy-pin' : 'explicit-pin');
      const ch = requestInfo._ppChoice?.account === account.name ? requestInfo._ppChoice : null;
      prov = this.perPerson.provisional({
        person: ctx.person, account, family, key: this._affinityKey(requestInfo), choice: ch?.kind ?? null,
        category, snapshot: ch?.snapshot ?? null, countTokens: Boolean(requestInfo.isCountTokens),
      });
    }
    const active = account.remote ? null : this.perPerson.enterActive(account, requestInfo.caller);
    requestInfo._ppPending = { caller: requestInfo.caller, account, prov, active, done: requestInfo.caller == null };
  }

  /** The answer's FIRST deliverable byte (never a heartbeat, never response headers alone)
   *  reached the client from `account`'s attempt: book it once — the served line, the claim,
   *  last use, the borrow and the one return home. Idempotent; a stale or foreign attempt
   *  is ignored. A forwarded count_tokens books the service, never the conversation. */
  commitPerPersonServed(requestInfo, account = null) {
    const pending = requestInfo?._ppPending;
    if (!pending || pending.done) return false;
    if (account && pending.account !== account) return false;
    pending.done = true;
    try {
      const now = requestInfo.now ?? Date.now();
      const info = pending.prov ? this.perPerson.commit(pending.prov, now) : null;
      requestInfo._perPerson = info;
      this.perPerson.noteServed({ caller: pending.caller, account: pending.account, info, now });
    } catch (e) {
      console.error(`[Maxpool] per-person bookkeeping failed: ${e.message}`);
    }
    return true;
  }

  /** Release-time half: an attempt that never delivered gives back its provisional claim
   *  (and only its own share of it). */
  _perPersonReleased(lease) {
    const pending = lease?.ppPending;
    this.perPerson.leaveActive(pending?.active);
    if (!pending || pending.done) return;
    pending.done = true;
    this.perPerson.discard(pending.prov);
  }

  /** LINK (Mac side): the cloud rows a negotiated pin may be served on — the pick first,
   *  then every row of the same link, family and priority tier that this pool would accept
   *  for the request now (exclusions and cooling left out; rows this pool thinks busy too,
   *  except z.ai rows, whose depth only the cloud knows). Null when the Mac's
   *  own switch is off or the family is out of scope (then a bare pin is sent, as today). */
  linkEligibleNames(account, requestInfo = {}, excludedIndexes = new Set(), now = Date.now()) {
    if (!account?.remote) return null;
    const cfg = this.perPerson.config();
    const family = perPersonFamily(account);
    if (!cfg.enabled || !this.perPerson.familyEnabled(cfg, family)) return null;
    const names = [account.remote.remoteName];
    // The operator's preferred account, or a forced retry of one row: that row only.
    if (requestInfo._linkPickForced) return names;
    const profile = requestInfo.profile || 'claude';
    const priority = this._effectivePriority(account, requestInfo, now);
    for (const r of this.accounts) {
      if (names.length >= MAX_ELIGIBLE_NAMES) break;
      if (r === account || !r.remote || r.remote.linkName !== account.remote.linkName) continue;
      if (excludedIndexes.has(r.index) || perPersonFamily(r) !== family || names.includes(r.remote.remoteName)) continue;
      if (!this._matchesRequest(r, profile, requestInfo)) continue;
      // A critical row joins only while its weekly window is about to reset (the picker's
      // prereset unlock); the cloud then weighs it with its own cost. Pressure and peak stay
      // the cloud's call: this pool's view of a mirror's load is partial.
      const prereset = this._weeklyRawState(r) === 'critical' && this._preresetUnlock(r, now) != null;
      if (!this._isAvailable(r, { allowWeeklyReserve: true, allowWeeklyCritical: prereset, model: this._availabilityModel(r, requestInfo), now })) continue;
      if (this._effectivePriority(r, requestInfo, now) !== priority) continue;
      if (this._softCooling(r, now)) continue;
      // This pool's depth for a GLM mirror is a 30 s poll snapshot, and at a limit of 1 it
      // calls a row "busy" after one request: offer it anyway. The cloud judges the set by
      // its real depth and silently skips a full member; only the pick can be refused
      // (2026-12-21 GLM full-row bounce). Other families keep the filter.
      if (!LINK_SET_IGNORES_BUSY_FAMILIES.has(family) && this._pinBusyForNew(r, now)) continue;
      names.push(r.remote.remoteName);
    }
    return names;
  }

  /** LINK (Mac side): is the picked cloud row this conversation's warm holder? */
  linkPickIsWarm(account, requestInfo = {}) {
    return Boolean(account) && this._servedRecentlyOn(account, requestInfo);
  }

  /** LINK (Mac side): the cloud served a negotiated request on another of its rows. Move the
   *  lease (in-flight count and weight) to that row's mirror, so this pool's accounting and
   *  the conversation's memory name the account that really served it. */
  reattributeLease(lease, to) {
    if (!lease?.account || !to || lease.account === to) return false;
    const from = lease.account;
    from.inFlight = Math.max(0, (from.inFlight || 0) - 1);
    from.activeWeight = Math.max(0, (from.activeWeight || 0) - lease.weight);
    to.inFlight = (to.inFlight || 0) + 1;
    to.activeWeight = (to.activeWeight || 0) + lease.weight;
    to.lastUsedAt = Date.now();
    lease.account = to;
    // The hourly send count (provider rows) moves to the row that sent, in the hour it was
    // sent; nothing is left behind on the pick.
    if (lease.poolSendAt != null) {
      if (from.type === 'provider' && from.poolHourly) {
        const h = hourFloor(lease.poolSendAt);
        const n = from.poolHourly.get(h) || 0;
        if (n > 1) from.poolHourly.set(h, n - 1); else from.poolHourly.delete(h);
      }
      this.notePoolSend(to, lease.poolSendAt);
    }
    const ri = lease.requestInfo;
    // The service trace and the pending served line follow the confirmed row.
    try { ri?._service?.reroute?.(to.name); } catch { /* analytics only */ }
    // This attempt's pending placement (the same object the request holds) names the row.
    if (lease.ppPending && !lease.ppPending.done && lease.ppPending.account === from) lease.ppPending.account = to;
    if (ri?.sessionKey && !ri._besideBinding && this.sessionBindings.has(ri.sessionKey)) this._bindSession(ri.sessionKey, to, ri.model, ri.now);
    return true;
  }

  /** LINK (relaying side): what the linked pool said about this link's person using cloud
   *  row `account` (its status poll, or an 'ineligible' refusal). */
  noteRemoteLinkUsable(account, usable, at = Date.now()) {
    if (!account?.remote) return;
    account.remoteLinkUsable = usable === false ? false : null;
    account.remoteLinkUsableAt = at;
  }

  /** LINK (serving side): beside each of this pool's rows in a status answer, whether the
   *  caller asking — a linked pool's person — may use it under the exclusivity in force now
   *  (switch and family scope included). The linked pool skips a row it may not use. */
  annotateLinkUsable(status, caller) {
    for (const s of status?.accounts || []) {
      if (!s?.perPerson || typeof s.perPerson !== 'object') continue;
      const row = this.accounts.find(a => !a.remote && a.name === s.name);
      if (row) s.perPerson = { ...s.perPerson, linkUsable: !this.perPerson.excludes(row, { caller }, { static: true }) };
    }
    return status;
  }

  exportPerPersonState() { return this.perPerson.exportState(); }
  restorePerPersonState(saved) { return this.perPerson.restoreState(saved); }

  // Named-caller attribution: one bump per CLIENT request (server calls this
  // right after auth, so retries/reroutes never double-count).
  countRequest(callerName, { forwarded = false } = {}) {
    if (!callerName || forwarded) return;
    this.callerCounts.set(callerName, (this.callerCounts.get(callerName) || 0) + 1);
    this._bumpCaller(callerName, 1, 0);
  }

  /** Attribute response TOKENS to the caller (SC22: tokens + requests).
   *  Counting callers are callers with no full-prompt booking (tests, legacy paths);
   *  full-prompt accounting books the SAME buckets once per request via
   *  noteCallerPrompt (the running-max capacity figures), so the two never mix on a
   *  request — releaseAccount books `caller` only when _callerPromptBooked is unset. */
  countCallerTokens(callerName, tokens) {
    if (!callerName || !tokens) return;
    this._bumpCaller(callerName, 0, tokens, 0);
  }

  /** Book one request's FULL token figures for the caller (audit 2026-11-17, finding 3):
   *  prompt = input + cache_read + cache_creation (provider-native), plus output; paid =
   *  cache write + uncached input — the part that actually consumes quota/money.
   *  Called ONCE per request, at the terminal release, off the request's running-max
   *  capacity book (per-request max ⇒ a rerouted request books once, not per hop).
   *  Legacy SSE/non-stream per-event countCallerTokens calls are dropped for requests
   *  that route through this — this supersedes them (they booked message_start input
   *  + output only: a 908k-token cache-write MISS booked 2 tokens). */
  noteCallerPrompt(callerName, { input = 0, cacheRead = 0, cacheCreation = 0, output = 0 }) {
    if (!callerName) return 0;
    const prompt = (input || 0) + (cacheRead || 0) + (cacheCreation || 0);
    const paid = (input || 0) + (cacheCreation || 0);
    if (!(prompt + (output || 0) > 0)) return 0;
    this._bumpCaller(callerName, 0, prompt + (output || 0), paid);
    return prompt;
  }

  _bumpCaller(callerName, req, tok, paid = 0) {
    const now = new Date();
    const hourKey = now.toISOString().slice(0, 13);        // 'YYYY-MM-DDTHH' UTC
    const dayKey = now.toISOString().slice(0, 10);         // 'YYYY-MM-DD' UTC
    let st = this.callerStats.get(callerName);
    if (!st) { st = { hours: {}, days: {}, total: { req: 0, tok: 0, paid: 0 } }; this.callerStats.set(callerName, st); }
    for (const [bucket, key] of [[st.hours, hourKey], [st.days, dayKey]]) {
      bucket[key] = bucket[key] || { req: 0, tok: 0, paid: 0 };
      bucket[key].req += req; bucket[key].tok += tok; bucket[key].paid += paid;
    }
    st.total.req += req; st.total.tok += tok;
    st.total.paid = (st.total.paid || 0) + paid;
    this._pruneCallerBuckets(st);
  }

  /** SC22: reverse one request bucket entry (a forwarded request re-counted at auth). */
  _unbumpCaller(callerName) {
    const st = this.callerStats.get(callerName);
    if (!st) return;
    const now = new Date();
    for (const [k, src] of [[now.toISOString().slice(0, 13), st.hours], [now.toISOString().slice(0, 10), st.days]]) {
      if (src[k]) { src[k].req = Math.max(0, src[k].req - 1); }
    }
    st.total.req = Math.max(0, st.total.req - 1);
  }

  _pruneCallerBuckets(st) {
    const now = Date.now();
    for (const k of Object.keys(st.hours)) if (now - Date.parse(k + ':00:00Z') > 48 * 3600_000) delete st.hours[k];
    for (const k of Object.keys(st.days)) if (now - Date.parse(k + 'T00:00:00Z') > 35 * 24 * 3600_000) delete st.days[k];
  }

  /** Restore persisted caller stats (restart survival). */
  restoreCallerStats(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const [name, st] of Object.entries(saved)) {
      if (st && st.hours && st.days && st.total) {
        this._pruneCallerBuckets(st);
        this.callerStats.set(name, st);
      }
    }
  }

  exportCallerStats() {
    return Object.fromEntries([...this.callerStats.entries()].map(([n, st]) => [n, {
      hours: st.hours, days: st.days, total: st.total,
    }]));
  }

  /** 24h efficiency rollup across restarts: per-account hourly buckets (pruned on
   *  export, so state.json never grows). Restore is additive into whatever buckets
   *  the running pool already has (a seamless reload folds the same events once). */
  exportEfficiencyHours() {
    const out = {};
    for (const a of this.accounts) {
      if (!a.efficiencyHours || !Object.keys(a.efficiencyHours).length) continue;
      out[a.name] = a.efficiencyHours;
    }
    return Object.keys(out).length ? out : null;
  }

  restoreEfficiencyHours(saved) {
    if (!saved || typeof saved !== 'object') return;
    const now = Date.now();
    for (const [name, hours] of Object.entries(saved)) {
      if (!hours || typeof hours !== 'object') continue;
      const a = this.accounts.find(x => x.name === name);
      if (!a) continue;
      a.efficiencyHours ||= {};
      for (const [k, b] of Object.entries(hours)) {
        if (Date.parse(k + ':00:00Z') <= now - 24 * 3600_000) continue;
        const dst = a.efficiencyHours[k] ||= { served: 0, in: 0, out: 0, cr: 0, cc: 0, bounced: 0, movedCross: 0, movedSame: 0 };
        for (const f of ['served', 'in', 'out', 'cr', 'cc', 'bounced', 'movedCross', 'movedSame']) dst[f] += Number(b[f]) || 0;
      }
    }
  }

  /** SC22 windows: rolling 24h (from hourly buckets), 7d/30d + prior (daily). */
  callerWindowStats() {
    const now = Date.now();
    const out = new Map();
    const win = (st, ms, hourly) => {
      let req = 0, tok = 0, paid = 0;
      const src = hourly ? st.hours : st.days;
      for (const [k, v] of Object.entries(src)) {
        const t = Date.parse(hourly ? k + ':00:00Z' : k + 'T00:00:00Z');
        if (t <= now && now - t < ms) { req += v.req; tok += v.tok; paid += v.paid || 0; }
      }
      return { req, tok, paid };
    };
    const winPrior = (st, fromMs, toMs) => {
      let req = 0, tok = 0, paid = 0;
      for (const [k, v] of Object.entries(st.days)) {
        const t = Date.parse(k + 'T00:00:00Z');
        const age = now - t;
        if (t <= now && age >= fromMs && age < toMs) { req += v.req; tok += v.tok; paid += v.paid || 0; }
      }
      return { req, tok, paid };
    };
    for (const [name, st] of this.callerStats) {
      out.set(name, {
        h24: win(st, 24 * 3600_000, true), h24p: winPrior(st, 24 * 3600_000, 48 * 3600_000),
        d7: win(st, 7 * 24 * 3600_000, false), d7p: winPrior(st, 7 * 24 * 3600_000, 14 * 24 * 3600_000),
        d30: win(st, 30 * 24 * 3600_000, false), d30p: winPrior(st, 30 * 24 * 3600_000, 60 * 24 * 3600_000),
        total: { ...st.total },
      });
    }
    return out;
  }

  /**
   * outcome.neutral  — the attempt says nothing about the account (client cancel,
   *                    request-shape refusal): no counters move at all.
   * outcome.scope    — 'account' (default) | 'request'. A request-scoped failure is
   *                    recorded (failedRequests, lastError) but never extends the
   *                    consecutiveFailures streak, so it cannot trip the hold-release
   *                    gate for the account's other conversations.
   * outcome.linkFault — a LINK-transport fault (link_ttfb / link_idle /
   *                    pool_link_unreachable): the Mac↔cloud link gave up, not the
   *                    account (2026-11-12: cloud rows showed 10-26 "failed" while the
   *                    cloud itself failed ≈6 of ~2,100). Records a link drop load
   *                    event and returns — no failedRequests, no streak, no error text.
   */
  releaseAccount(lease, outcome = {}) {
    if (!lease?.account) return;
    this._perPersonReleased(lease);
    this.settleSessionProviderAttempt(lease);
    if (lease.comparison) {
      const { alternative } = lease.comparison;
      lease.comparison = null;
      try {
        const trace = lease.requestInfo?._service;
        const completed = (!trace || trace.terminal === 'completed') && outcome.success
          && outcome.status >= 200 && outcome.status < 300 && !outcome.error && !outcome.refusal && !outcome.bounced && !outcome.linkFault;
        this.placementCounts[completed ? 'successful' : 'failed']++;
        if (completed && alternative?.owner) this.routingCapacity.noteAlternative(alternative);
      } catch {
        this._notePlacementFault();
      }
    }
    const account = lease.account;
    if (outcome.error === 'request_shape_refused') this._cancelPendingRefusal(account);
    this._limitTrialEnd(account, lease);
    // Book the dispatch's reading beside the reading now (design stage 6). A bounced or
    // link-faulted lease never reached the account, so it books nothing. Booked once.
    if (lease.quotaObs) {
      const live = this._quotaObsLeases.get(account);
      if (live) { live.delete(lease); if (!live.size) this._quotaObsLeases.delete(account); }
      if (!outcome.bounced && !outcome.linkFault && !outcome.neutral) {
        this.quotaObservations.book(lease.quotaObs, fiveHourReading(account), Date.now());
      }
      lease.quotaObs = null;
    }

    const depthBefore = account.activeWeight;
    account.inFlight = Math.max(0, account.inFlight - 1);
    this.perPerson.settle();
    account.activeWeight = Math.max(0, account.activeWeight - lease.weight);

    // Owner's throttling constraint: make any throttle on a return-home turn countable,
    // and say whether the switch (vs the loop's own pick) put the turn on home.
    if (lease.returnedHome && (outcome.status === 429 || (outcome.status === 503 && account.remote)) && outcome.error !== 'request_shape_refused') {
      // A pool-wide throttle (markUpstreamThrottled) is not about home's depth — tag it so
      // the post-release count can leave it out.
      const scope = outcome.upstreamThrottled ? ' pool-wide' : '';
      console.log(`[Maxpool] return-home lease throttled (${outcome.status} ${outcome.error || '-'}${scope}, ${lease.returnedHomeSwitched ? 'switched' : 'natural'}): ${account.name} depth=${depthBefore}`);
    }

    // Per-account + per-caller token totals, booked ONCE per request at its terminal
    // release off the running-max capacity book (finding 3, 2026-11-17): a stream that
    // died mid-flight still delivered its tokens, so this runs for every non-neutral
    // outcome, success or not. A request with no capacity figures (a refusal, a bounce)
    // books nothing.
    if (!outcome.neutral) this._bookRequestTokens(lease, account, outcome);

    if (lease.upstreamThrottleProbe) {
      if (outcome.success) {
        this.clearUpstreamThrottle('successful recovery probe');
      } else if (!outcome.upstreamThrottled) {
        this.deferUpstreamThrottleProbe(5, outcome.error || `HTTP ${outcome.status || 'failure'}`);
      }
    }

    if (outcome.neutral) return;

    // A link fault is not the account failing: tally it as a link drop (kept out of
    // avgMs too — a 120s give-up is not the account's latency) and stop here, before
    // every failure counter / error field.
    if (outcome.linkFault) {
      this._recordLoadEvent(account, lease, { success: false, linkFault: true });
      return;
    }

    // A pinned refusal (busy / unavailable / throttled cloud row) never reached the
    // client: one BOUNCED load event, no failure counters, no streak, no error text.
    if (outcome.bounced) {
      // ONE bounced request per row, however many queue releases it refuses on: a
      // request held in the queue re-asks the same full row every release, and counting
      // each refusal read "bounced 69%" when far fewer requests were ever refused
      // (2026-11-16). The event is still recorded (lease accounting); repeats are flagged
      // and left out of every bounced/refused count.
      const ri = lease.requestInfo;
      let repeat = false;
      if (ri) {
        ri._bouncedOn ||= new Set();
        repeat = ri._bouncedOn.has(account.name);
        ri._bouncedOn.add(account.name);
      }
      this._recordLoadEvent(account, lease, { ...outcome, success: false, bounced: true, repeatBounce: repeat });
      return;
    }

    // A per-model weekly cap is NOT an account failure — the account is healthy for
    // every other model. Don't poison its failure counters / scoring penalty (mirror
    // the network-blip carve-out); the scoped bench is already set in markRateLimited.
    if (outcome.error === 'model_rate_limited') return;

    if (outcome.success) {
      account.completedRequests++;
      account.consecutiveFailures = 0;
      // Review r2 A: any success ends a request-scoped fault run.
      account.requestFaultStreak = 0;
      account.requestFaultEscalated = false;
      account.softCooldownUntil = null;
      account.providerRateLimitStreak = 0;
      if (!account.remote && isClaudeAccount(account) && this._isRealInference(lease, outcome)) {
        const now = Date.now();
        for (const [other, pending] of this._pendingRefusals) {
          if (other !== account && now >= pending.at && now < pending.deadline) pending.siblingServed = true;
        }
      }
      this._limitNoteSuccess(account, lease, outcome);
      account.lastStatus = outcome.status || account.lastStatus;
      account.lastResponseMs = Date.now() - lease.startedAt;
      if (account.provisionalUpstreamFingerprint) {
        account.provisionalUpstreamUntil = null;
        account.provisionalUpstreamFingerprint = null;
      }
      if (account.status !== 'throttled' || account.lastError !== 'rate_limited') {
        account.lastError = null;
        account.lastErrorAt = null;
      }
      // Backstop for callers that never saw a first byte (unit callers): a 2xx served
      // the conversation. Idempotent — the first-byte note already ran on the real paths.
      if (lease.requestInfo && !(outcome.status >= 300)) { this.stampMovedFrom(lease.requestInfo); this.noteConversationServed(lease.requestInfo, account); }
      // Efficiency fields derived from the served request; a field the caller passed
      // explicitly on the outcome wins.
      const tel = this._servedTelemetry(lease.requestInfo, account);
      for (const k of Object.keys(tel)) if (outcome[k] != null) tel[k] = outcome[k];
      this._recordLoadEvent(account, lease, { ...outcome, ...tel, success: true });
      account.lastSuccessAt = Date.now();
      // A request that STARTED after a weekly refusal and was served proves the wall is
      // gone; one already streaming when the refusal came proves nothing
      // (weeklyUsedWithRefusal), so only the former ends the refusal.
      if (account.weeklyRefusal && lease.startedAt > account.weeklyRefusal.at) account.weeklyRefusal = null;
      return;
    }

    if (outcome.error || outcome.status) {
      account.failedRequests++;
      // scope:'request' (cancel-adjacent / first-byte timeout / link blip): the fault
      // belongs to THIS request, not the account. It must not bump the streak that
      // the hold-release gate (_affinityRelease `failures-N`) reads — one such fault
      // used to evict every conversation held on the account (4 in 1s, 2026-11-09
      // 08:13Z). Account-level faults (429 / caps / auth) keep the default 'account'.
      if (outcome.scope !== 'request') account.consecutiveFailures++;
      account.lastStatus = outcome.status || account.lastStatus;
      account.lastResponseMs = Date.now() - lease.startedAt;
      this._recordLoadEvent(account, lease, outcome);
      account.lastError = outcome.error || `HTTP ${outcome.status}`;
      account.lastErrorAt = Date.now();
    }
  }

  _recordLoadEvent(account, lease, outcome = {}) {
    const now = Date.now();
    account.loadEvents ||= [];
    account.loadEvents.push({
      at: now,
      durationMs: Math.max(0, now - lease.startedAt),
      weight: Math.max(1, lease.weight || 1),
      success: Boolean(outcome.success),
      linkFault: Boolean(outcome.linkFault),
      status: outcome.status || null,
      // Efficiency telemetry (2026-11-15) — optional, read by _efficiencySummary only.
      bounced: Boolean(outcome.bounced),
      repeatBounce: Boolean(outcome.repeatBounce),
      usage: outcome.usage || null,
      moved: Boolean(outcome.moved),
      // Moved split by routing family (finding 4): same = within one family (a zai→zai
      // hop, near-free — z.ai's cache is shared across its accounts); cross = the
      // prompt re-wrote wholesale on the new family (e.g. Claude↔provider). A caller
      // passing `moved` without a family gets it classified HERE (off the lease's
      // request when it exists, else off the serving account alone).
      movedSame: Boolean(outcome.movedSame)
        || (Boolean(outcome.moved) && outcome.movedCross !== true
          && !this._outcomeMoveCross(outcome, lease, account)),
      movedCross: Boolean(outcome.movedCross)
        || (Boolean(outcome.moved) && outcome.movedSame !== true
          && this._outcomeMoveCross(outcome, lease, account)),
      newConversation: Boolean(outcome.newConversation),
      moveCause: outcome.moveCause || null,
      // The `conversation moved:` line's why=, bucketed (outscored / holdCeiling /
      // released / other) — the Moves screen line shows these families. Older events
      // and outcome-passed moves without a reason stay null (shown as 'other').
      movedWhy: outcome.movedWhy ? moveWhyFamily(outcome.movedWhy) : null,
      busyWaitMs: outcome.busyWaitMs || 0,
      e2eFirstByteMs: Number.isFinite(outcome.e2eFirstByteMs) ? outcome.e2eFirstByteMs : null,
      refusal: outcome.refusal || null,
      // _efficiencyAcc skips these: a count_tokens call is not a conversation turn.
      countTokens: Boolean(outcome.countTokens),
    });
    // 24h rollup: same event, folded into the hourly bucket (survives restarts).
    const ev = account.loadEvents[account.loadEvents.length - 1];
    if (ev) this._bumpEfficiencyHour(account, ev);
    this._pruneLoadEvents(account, now);
  }

  /** Book one request's FULL token figures (input + cache read + cache write, provider-
   *  native, plus output) on the account's usage and the named caller — once per
   *  request (`_tokensBooked`), at the terminal release (finding 3, 2026-11-17: the
   *  old per-event booking counted message_start input + output only, so a 908k-token
   *  cache-write miss booked 2 tokens, and GLM input — which rides message_delta —
   *  never landed). Unit callers that pass `outcome.usage` instead of filling the
   *  request's capacity book are honoured when the request carries no figures. */
  _bookRequestTokens(lease, account, outcome) {
    const ri = lease.requestInfo;
    if (ri?.isCountTokens || ri?._tokensBooked) return;
    // A cloud MIRROR row is served by the linked pool, which books its own tokens (the
    // People page counts each request once, at the pool that served it); the edge only
    // taps the usage for efficiency figures.
    if (account.remote) return;
    const has = ri && (ri._capacityInput != null || ri._capacityCacheRead != null
      || ri._capacityCacheCreation != null || ri._capacityOutput != null);
    const u = has
      ? { input: ri._capacityInput || 0, cacheRead: ri._capacityCacheRead || 0, cacheCreation: ri._capacityCacheCreation || 0, output: ri._capacityOutput || 0 }
      : (outcome.success && outcome.usage
        ? { input: outcome.usage.in || 0, cacheRead: outcome.usage.cr || 0, cacheCreation: outcome.usage.cc || 0, output: outcome.usage.out || 0 }
        : null);
    if (!u || !(u.input + u.cacheRead + u.cacheCreation + u.output > 0)) return;
    if (ri) ri._tokensBooked = true;
    const idx = Number.isInteger(account.index) ? account.index : this.accounts.indexOf(account);
    this.updateUsage(idx, { input: u.input, cacheRead: u.cacheRead, cacheCreation: u.cacheCreation }, u.output);
    this.noteCallerPrompt(ri?.caller ?? outcome.caller, u);
  }

  /** Classify an outcome-passed move (no family on the outcome): cross unless the
   *  request's remembered previous holder is a same-family account. No previous holder
   *  known (no request identity, unit callers) → a Claude serve is cross (unknown prev
   *  could have re-written the whole prompt — over-report the costly side), a provider
   *  serve same (its family's shared cache makes the rewrite assumption weak). */
  _outcomeMoveCross(outcome, lease, account) {
    const ri = lease?.requestInfo;
    const fromName = ri ? (ri._servedMovedFrom ?? ri._prevServedName ?? null) : null;
    const fromAccount = fromName != null ? this.accounts.find(a => a.name === fromName) : null;
    if (fromAccount == null) return isClaudeAccount(account);
    return accountFamily(fromAccount) !== accountFamily(account);
  }

  /** Remember which account served this conversation's PREVIOUS turn, on the request,
   *  BEFORE noteConversationServed overwrites the memory (finding 4: the move's family
   *  split needs the previous holder). Idempotent per request; a request that already
   *  carries `_servedMovedFrom` (set by noteConversationServed itself) is left alone.
   *  Never touches the conversation maps — display/telemetry only. */
  stampMovedFrom(requestInfo) {
    if (!requestInfo || requestInfo._notedServed || requestInfo.isCountTokens || '_prevServedName' in requestInfo) return;
    const key = this._affinityKey(requestInfo);
    requestInfo._prevServedName = key ? (this.conversationLastAccount.get(key) ?? null) : null;
  }

  /** Efficiency fields of a SERVED event, read off the request that was served. */
  _servedTelemetry(ri, account) {
    if (!ri) return {};
    // A PINNED request was routed by the linked (edge) pool: the edge books its move,
    // cause, wait and client-felt latency on its own mirror row. Booking them here too
    // would double-count the move (as 'balance' — this pool never knew the cause) and
    // add a latency sample that starts AFTER the edge's wait. Served + tokens stay here.
    const pinned = ri.pinAccount != null;
    const moved = !pinned && Boolean(ri._servedMoved) && ri._notedServed === account.name;
    // Family split of the move (finding 4): prev family read off the request — the
    // other engineer's noteConversationServed will soon stamp `ri._servedMovedFrom`;
    // until then the name is derived here (same key, same map, no edit there).
    let movedSame = null, movedCross = null;
    if (moved) {
      const fromName = ri._servedMovedFrom ?? ri._prevServedName ?? null;
      const fromAccount = fromName != null ? this.accounts.find(a => a.name === fromName) : null;
      // No prev row found (renamed/offline) → CROSS: unknown prev family could have
      // re-written the whole prompt, and over-reporting the costly side is the honest
      // failure direction for an alarm.
      const cross = fromAccount == null || accountFamily(fromAccount) !== accountFamily(account);
      if (cross) movedCross = true; else movedSame = true;
    }
    return {
      countTokens: Boolean(ri.isCountTokens),
      usage: ri.isCountTokens ? null : {
        in: ri._capacityInput || 0, out: ri._capacityOutput || 0,
        cr: ri._capacityCacheRead || 0, cc: ri._capacityCacheCreation || 0,
      },
      moved,
      movedSame, movedCross,
      moveCause: moved ? (ri._moveCause || (ri._hop > 0 ? 'other' : 'balance')) : null,
      movedWhy: moved ? (ri._moveWhy || null) : null,
      newConversation: !pinned && Boolean(ri._newConversation) && ri._notedServed === account.name,

      busyWaitMs: ri._busyWaitMs || 0,
      e2eFirstByteMs: !pinned && ri._servedAt && ri.startedAt ? Math.max(0, ri._servedAt - ri.startedAt) : null,
    };
  }

  /** Cache / move / bounce figures for one account over a window (getStatus + TUI only —
   *  never on the scoring path). Additive sums plus derived hit share. */
  _efficiencySummary(account, windowMs, now = Date.now()) {
    return finishEfficiency(this._efficiencyAcc(account, windowMs, now), efficiencyProvider(account));
  }

  _efficiencyAcc(account, windowMs, now = Date.now()) {
    this._pruneLoadEvents(account, now);
    const since = now - windowMs;
    const out = emptyEfficiency();
    for (const e of account.loadEvents || []) {
      if (e.at < since || e.countTokens) continue;
      if (e.bounced) {
        if (e.repeatBounce) continue;
        out.bounced++;
        if (e.refusal && e.refusal !== 'busy') out.refused++;
        continue;
      }
      if (!e.success) continue;
      out.served++;
      if (e.usage) { out.in += e.usage.in; out.out += e.usage.out; out.cr += e.usage.cr; out.cc += e.usage.cc; }
      if (e.moved) {
        out.moved++;
        if (e.movedCross) out.movedCross++;
        else out.movedSame++;   // legacy events (no split) default to the cheap side
        const c = Object.hasOwn(out.movedByCause, e.moveCause) ? e.moveCause : 'other';
        out.movedByCause[c]++;
        // The why families (outscored / holdCeiling / released) describe the WARM
        // HOLD letting a same-family sibling win — counted there only, so the
        // Moves line's "same N (why …)" parenthetical attributes cleanly. A cross
        // move's story is the cross count itself.
        if (!e.movedCross) {
          const w = Object.hasOwn(out.movedByWhy, e.movedWhy) ? e.movedWhy : 'other';
          out.movedByWhy[w]++;
        }
        if (e.busyWaitMs > 0) out.waitThenMoved++;
      }
      if (e.newConversation) out.newConversation++;
      if (e.busyWaitMs > 0) { out.waited++; out.waitMs += e.busyWaitMs; }
      if (e.e2eFirstByteMs != null) out.e2e.push(e.e2eFirstByteMs);
    }
    return out;
  }

  /** 24h cache rollup, per family, from hourly buckets (owner question 2026-11-19:
   *  a heavy-moving 15m slice read 28% while the 24h truth was 92% — the line needs
   *  both windows side by side). Hourly buckets survive restarts (state.json), so a
   *  long-lived pool still shows a true 24h. Edge rows only: a mirror row's cache
   *  comes from the serving pool's export, and exports are 15m/1h — the 24h figure
   *  would silently cover this pool's clients alone. Callers that need the team-wide
   *  24h sum the linked pool's own exports when it grows a last24h window. */
  _rollup24(account, now = Date.now()) {
    account.efficiencyHours ||= {};
    const out = emptyEfficiency();
    const cutoff = now - 24 * 3600_000;
    for (const [k, b] of Object.entries(account.efficiencyHours)) {
      const t = Date.parse(k + ':00:00Z');
      if (!(t > cutoff)) continue;
      out.served += b.served; out.in += b.in; out.out += b.out; out.cr += b.cr; out.cc += b.cc;
      out.bounced += b.bounced;
      if (b.movedCross) out.movedCross += b.movedCross;
      if (b.movedSame) out.movedSame += b.movedSame;
    }
    return out;
  }

  /** Fold one load event into the account's hourly efficiency bucket (restart-safe 24h). */
  _bumpEfficiencyHour(account, e) {
    account.efficiencyHours ||= {};
    const key = efficiencyHourKey(e.at);
    const b = account.efficiencyHours[key] ||= { served: 0, in: 0, out: 0, cr: 0, cc: 0, bounced: 0, movedCross: 0, movedSame: 0 };
    if (e.bounced) {
      if (!e.repeatBounce) b.bounced++;
      return;
    }
    if (!e.success || e.countTokens) return;
    b.served++;
    if (e.usage) { b.in += e.usage.in; b.out += e.usage.out; b.cr += e.usage.cr; b.cc += e.usage.cc; }
    if (e.movedCross) b.movedCross++;
    else if (e.moved) b.movedSame++;
    const cutoff = e.at - 25 * 3600_000;   // 24h window + 1h slack so the prune never eats the live edge
    for (const k of Object.keys(account.efficiencyHours)) {
      if (Date.parse(k + ':00:00Z') < cutoff) delete account.efficiencyHours[k];
    }
  }

  /** Cache hit by tokens, per family, over the rolling 24h (TUI Cache line's long
   *  window). null when no prompt tokens in the window. */
  efficiency24h(now = Date.now()) {
    const by = { claude: emptyEfficiency(), glm: emptyEfficiency() };
    for (const a of this.accounts) {
      if (a.enabled === false) continue;
      const tag = efficiencyProvider(a);
      addEfficiency(by[tag] ||= emptyEfficiency(), this._rollup24(a, now));
    }
    const finish = (acc) => {
      const prompt = acc.cr + acc.cc + acc.in;
      return { served: acc.served, hit: prompt > 0 ? acc.cr / prompt : null };
    };
    return { claude: finish(by.claude), glm: finish(by.glm),
      ...(by.codex ? { codex: finish(by.codex) } : {}) };
  }

  /** One cloud MIRROR row's figures, each field taken from the only pool that can know it
   *  (review 2026-11-16, cluster 1):
   *  - served / tokens / cache hit: the SERVING pool's export (it saw every client of that
   *    account, teammates included);
   *  - bounced / refused / waited / waitMs / waitThenMoved / moved / movedByCause /
   *    newConversation, and first-byte latency: THIS pool's own events on the row. The
   *    cloud books a pin refusal before any lease, never sees the edge's wait or its move
   *    cause, and starts its clock after the edge's wait — and it no longer counts pinned
   *    requests as its own moves (_servedTelemetry), so nothing here is counted twice.
   *  An older cloud with no export: this pool's own events alone (it counts nothing). */
  _mirrorEfficiencyAcc(account, windowKey, windowMs, now = Date.now()) {
    const edge = this._efficiencyAcc(account, windowMs, now);
    const exp = account._remoteLoad?.[windowKey]?.efficiency;
    if (!exp) return edge;
    const acc = emptyEfficiency();
    for (const k of ['served', 'in', 'out', 'cr', 'cc']) acc[k] = Number(exp[k]) || 0;
    // Family split (finding 4): an export that carries it adds both halves; an older
    // export keeps its moved total on the cheap side (same) — never invents cross moves.
    const expSplit = Number.isFinite(Number(exp.movedSame)) || Number.isFinite(Number(exp.movedCross));
    acc.movedSame = (expSplit ? Number(exp.movedSame) || 0 : Number(exp.moved) || 0) + edge.movedSame;
    acc.movedCross = (expSplit ? Number(exp.movedCross) || 0 : 0) + edge.movedCross;
    for (const k of EDGE_EFFICIENCY_FIELDS) acc[k] = (Number(exp[k]) || 0) + edge[k];
    for (const field of ['movedByCause', 'movedByWhy']) {
      for (const key of Object.keys(acc[field])) {
        acc[field][key] = (Number(exp[field]?.[key]) || 0) + edge[field][key];
      }
    }
    acc.e2e = edge.e2e;
    return acc;
  }

  /** The per-row summary the TUI and `maxpool status` show: a mirror row merges the
   *  serving pool's export with this pool's edge-only fields; a local row is its own. */
  rowEfficiencySummary(account, windowKey = 'last15m', now = Date.now()) {
    const windowMs = efficiencyWindowMs(windowKey);
    const acc = account.remote ? this._mirrorEfficiencyAcc(account, windowKey, windowMs, now) : this._efficiencyAcc(account, windowMs, now);
    return finishEfficiency(acc, efficiencyProvider(account));
  }

  /** Overall efficiency, per provider, for the TUI / `maxpool status`: this pool's own
   *  rows plus each cloud mirror row (_mirrorEfficiencyAcc: cache/served from the cloud's
   *  export, bounces/waits/moves/latency from this pool's own events — each counted once).
   *  First-byte percentiles cover this pool's CLIENTS, mirror-served turns included, so
   *  an edge busy wait shows up in p95. */
  efficiencyOverall(windowKey = 'last15m', now = Date.now(), { mirrors = true } = {}) {
    const windowMs = efficiencyWindowMs(windowKey);
    const by = { claude: emptyEfficiency(), glm: emptyEfficiency(), codex: emptyEfficiency() };
    let hasCodex = false;
    for (const a of this.accounts) {
      if (a.enabled === false || (a.remote && !mirrors)) continue;
      const tag = efficiencyProvider(a);
      if (tag === 'codex') hasCodex = true;
      const e = a.remote ? this._mirrorEfficiencyAcc(a, windowKey, windowMs, now) : this._efficiencyAcc(a, windowMs, now);
      addEfficiency(by[tag], e);
    }
    const e2e = [...by.claude.e2e, ...by.glm.e2e, ...by.codex.e2e];
    return { claude: finishEfficiency(by.claude, 'claude'), glm: finishEfficiency(by.glm, 'glm'),
      ...(hasCodex ? { codex: finishEfficiency(by.codex, 'codex') } : {}),
      e2eP50: pct(e2e, 0.5), e2eP95: pct(e2e, 0.95) };
  }

  /** Final client outcome of one request at THIS pool. Edge-only: a request pinned to
   *  us by a linked pool is that pool's client, never ours (its refusals would read as
   *  our client errors). POST /v1/messages only, count_tokens skipped. */
  noteClientOutcome(requestInfo, status, now = Date.now()) {
    if (!requestInfo || requestInfo.pinAccount != null || requestInfo.isCountTokens) return;
    // The client cancelled (Esc / Ctrl-C) — no error was served to anyone.
    if (requestInfo._clientCancelled) return;
    if (requestInfo.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(requestInfo.path || '')) return;
    this.clientOutcomes.push({ at: now, status: Number(status) || 0 });
    const cutoff = now - CLIENT_OUTCOME_MAX_AGE_MS;
    while (this.clientOutcomes.length && this.clientOutcomes[0].at < cutoff) this.clientOutcomes.shift();
  }

  clientOutcomeSummary(windowMs = 15 * 60_000, now = Date.now()) {
    const ev = this.clientOutcomes.filter(e => e.at >= now - windowMs);
    const poolErrors = ev.filter(e => e.status >= 500 || e.status === 429).length;
    const requestErrors = ev.filter(e => e.status >= 400 && e.status < 500 && e.status !== 429).length;
    return { total: ev.length, poolErrors, requestErrors };
  }

  _pruneLoadEvents(account, now = Date.now()) {
    if (!account.loadEvents?.length) return;
    const cutoff = now - LOAD_EVENT_MAX_AGE_MS;
    while (account.loadEvents.length && account.loadEvents[0].at < cutoff) {
      account.loadEvents.shift();
    }
  }

  _loadSummary(account, windowMs, now = Date.now()) {
    this._pruneLoadEvents(account, now);
    const since = now - windowMs;
    const all = (account.loadEvents || []).filter(e => e.at >= since);
    // A BOUNCE (pinned refusal, 2026-11-15) never served anything: out of every
    // denominator — requests, weight (spread share), avgMs — and out of `failed`.
    const bounced = all.filter(e => e.bounced && !e.repeatBounce).length;
    const events = all.filter(e => !e.bounced);
    const requests = events.length;
    // "failed" is what the operator reads as the ACCOUNT misbehaving; a link fault is
    // the pool's own tunnel to the team pool and gets its own field (2026-11-12).
    const failed = events.filter(e => !e.success && !e.linkFault).length;
    const linkFailed = events.filter(e => !e.success && e.linkFault).length;
    // avgMs excludes link faults (N1, pre-mortem r2): a 120s give-up on the link is not
    // this account's response time.
    const timed = events.filter(e => !e.linkFault);
    const weight = events.reduce((sum, e) => sum + (e.weight || 1), 0);
    const durationMs = timed.reduce((sum, e) => sum + (e.durationMs || 0), 0);
    return {
      requests,
      failed,
      linkFailed,
      bounced,
      weight,
      avgMs: timed.length ? Math.round(durationMs / timed.length) : null,
    };
  }

  // True (with the scoped reset) when THIS request's model family has hit its
  // per-model weekly sub-limit on this account — a block SEPARATE from the unified
  // weekly (Fable can be 100% while unified is 56%). A model-agnostic request (no
  // family) or an account with no scoped data fails OPEN (returns null), matching
  // prior behavior. Gate: is_active AND (severity critical OR util ≥ exhausted).
  _availabilityModel(account, requestInfo) {
    return account.provider === 'codex' ? codexModelFor(requestInfo, account) : requestInfo.model;
  }

  _quotaScope(account, model) {
    if (!model) return null;
    if (account.provider !== 'codex') return modelFamily(model);
    const q = account.quota;
    if (Object.hasOwn(q.codexLimitByModel || {}, model)) return q.codexLimitByModel[model];
    if (Object.hasOwn(q.scopedWeekly || {}, model) || Object.hasOwn(q.codexScopedFiveHour || {}, model)) return model;
    const resolved = codexModelFor({ model, ...(/^gpt-|^o[1-9]/i.test(model) ? { openAIModel: model } : {}) }, account);
    return q.codexLimitByModel?.[resolved] || resolved;
  }

  /** This request's model limit on the account ({ resetAt, family }, plus session: true
   *  for a Codex 5-hour limit), or null when the model may still run here. An inactive
   *  limit never counts. A limit past its reset counts as lifted even before
   *  _clearExpiredQuotas drops it, so a caller that reads it first agrees with routing. */
  _scopedExhausted(account, model) {
    const family = this._quotaScope(account, model);
    if (!family) return null;
    const q = account.quota;
    const now = Date.now();
    const weekly = q.scopedWeekly?.[family];
    const session = q.codexScopedFiveHour?.[family];
    const pastReset = e => Boolean(e.resetAt) && now >= e.resetAt;
    const exhausted = e => e && e.isActive !== false && e.utilization >= this.scheduler.weeklyExhaustedThreshold && !pastReset(e);
    if (exhausted(weekly)) return { resetAt: Math.max(weekly.resetAt || 0, exhausted(session) ? session.resetAt || 0 : 0) || null, family };
    if (exhausted(session)) return { resetAt: session.resetAt || null, family, session: true };
    return null;
  }

  /** Review r2 A: inside a request-scoped soft cooldown (new placements only). */
  _softCooling(account, now = Date.now()) {
    return Boolean(account.softCooldownUntil && now < account.softCooldownUntil);
  }

  /** Does `account` already hold this request's conversation (so a soft cooldown must
   *  not move it)? The one-shot retry-same hint, or the last account for the affinity
   *  key (which falls back to the sessionKey, so a sticky binding is covered). A
   *  return-home target needs no clause: homeCand is captured before the skip. */
  _holdsRequest(account, requestInfo = {}) {
    if (requestInfo.retrySameAccountName === account.name) return true;
    const key = this._affinityKey(requestInfo);
    return Boolean(key && this.conversationLastAccount.get(key) === account.name);
  }

  /** Whether a learned provider concurrency limit has gone an hour with no new refusal. */
  _providerCapStale(account, now = Date.now()) {
    return Boolean(account.providerCap && now - (account.providerCapAt || 0) > PROVIDER_CAP_FORGET_MS);
  }

  // Status, retry planning and the first linked pin can precede _isAvailable. Never
  // advertise an expired limit while waiting for a real placement to clear its state.
  _effectiveProviderCap(account, now = Date.now()) {
    return this._providerCapStale(account, now) ? null : account.providerCap ?? null;
  }

  /** Drop a learned provider concurrency limit once an hour has passed with no new refusal. */
  _forgetStaleProviderCap(account, now = Date.now()) {
    if (this._providerCapStale(account, now)) {
      account.providerCap = null;
      account.providerCapAt = null;
      account.providerCapBurstUntil = null;
    }
  }

  /** Whether an account can take a request now. Changes the account on the way: a pause or
   *  cooldown that has run out ends here, and so do an expired quota window and a stale
   *  learned provider limit. A caller that only asks, and never routes (the screen, redrawn
   *  on every tick), passes `peek: true`: the same answer from the same rules, and none of
   *  those writes. */
  _isAvailable(account, options = {}) {
    if (!account) return false;
    if (!account.enabled) return false;
    // Forget a stale learned limit (read off the caller's clock, like every expiry below).
    // A peek reads a stale limit as gone without forgetting it.
    if (!options.peek) this._forgetStaleProviderCap(account, options.now ?? Date.now());
    // Subscription latched gone (org-disabled 403): benched until re-subscribed. The
    // clear path is a successful re-auth (updateAccountTokens) after re-purchasing.
    if (account.subscriptionGone) return false;
    // Remote mirror: available while its link is live and the cloud row itself is
    // usable (not needs-login, not error). Quota benches are handled by scoring /
    // the caller's weekly gates, mirroring local accounts.
    if (account.remote) {
      const l = account.remote.link;
      if (!l || l.lastError || l.lastOkAt == null) return false;
      if (account.refreshDead || account.status === 'error') return false;
    }
    const now = options.now ?? Date.now();

    // Check rate limit expiry
    if (account.status === 'throttled' && account.rateLimitedUntil) {
      if (now < account.rateLimitedUntil) return false;
      if (!options.peek) {
        account.status = 'active';
        account.rateLimitedUntil = null;
        account.recoveredAt = now;
        if (account.lastError === 'rate_limited') {
          account.lastError = null;
          account.lastErrorAt = null;
          account.provisionalRateLimitFingerprint = null;
        }
        console.log(`[Maxpool] Account "${account.name}" rate limit expired, marking active`);
      }
    }

    if (account.cooldownUntil) {
      if (now < account.cooldownUntil) return false;
      if (!options.peek) {
        account.cooldownUntil = null;
        account.recoveredAt = now;
      }
    }

    if (account.provisionalUpstreamUntil) {
      if (now < account.provisionalUpstreamUntil) return false;
      if (!options.peek) {
        account.provisionalUpstreamUntil = null;
        account.provisionalUpstreamFingerprint = null;
        account.recoveredAt = now;
        if (account.lastError === 'upstream_throttled') {
          account.lastError = null;
          account.lastErrorAt = null;
        }
      }
    }

    if (account.inFlight >= this.scheduler.safetyMaxActivePerAccount) return false;
    // `ignoreProviderCap` lets a pinned request ask whether the row is otherwise usable, so a
    // limit-full row answers 'busy' (a slot frees in seconds) rather than 'unavailable'.
    if (!options.ignoreProviderCap && this._capFull(account, now)) return false;
    if (this.getGlobalInFlight() >= this.scheduler.safetyMaxGlobalActive) return false;
    if (account.status === 'exhausted' || account.status === 'error') return false;
    // `now` is threaded deliberately: under a DYNAMIC cap the bench threshold moves with
    // the clock, so an availability decision and the retry oracle that explains it must
    // read the same instant. The drift is milliseconds today, but it is always in the
    // direction that manufactures a spurious 'capped' verdict, and nothing else enforces it.
    if (this._isSessionQuotaUnavailable(account, now, options.peek)) return false;
    // Gate on RAW weekly usage, not pace-adjusted: an account with real
    // headroom (e.g. 69% used, resets in days) must stay in the healthy-spread
    // pool even if it's burning fast. Pace is a soft SCORE cost, never a bench.
    const weeklyState = options.peek ? this._weeklyTier(account, now) : this._weeklyRawState(account, now);
    if (weeklyState === 'exhausted' || weeklyState === 'capped') return false;
    if (weeklyState === 'critical' && !options.allowWeeklyCritical) return false;
    if (weeklyState === 'reserve' && !options.allowWeeklyReserve) return false;

    // Per-model weekly cap for THIS request's model — unavailable for this request
    // (but the account still serves its other models). options.model is threaded in
    // by request-path callers; model-agnostic call sites skip this gate.
    if (options.model && this._scopedExhausted(account, options.model)) return false;

    // PEAK HARD BAR (peakCap: 0.0 — "never during peak"). The ONLY peak gate on
    // ELIGIBILITY; the soft cap is a priority tier and can never strand a request.
    // No allow* opt-out exists on purpose: zero means zero. The request parks on the
    // finite hold the _retryInfo peak branch hands the oracle — it must never die.
    if (this._peakHardBarred(account, now)) return false;

    return true;
  }

  getGlobalInFlight() {
    return this.accounts.filter(a => !a.remote).reduce((sum, account) => sum + account.inFlight, 0);
  }

  setAdmissionPaused(paused) {
    this.admissionPaused = Boolean(paused);
  }

  markUpstreamThrottled(retryAfterSeconds, reason = 'temporary_server_limit') {
    const retryAfter = clampRetryAfterSeconds(retryAfterSeconds);
    const until = Date.now() + retryAfter * 1000;
    this.upstreamThrottle.until = Math.max(this.upstreamThrottle.until || 0, until);
    this.upstreamThrottle.reason = reason;
    this.upstreamThrottle.probeInFlight = false;
    this.upstreamThrottle.failedProbes = 0;   // fresh breaker → fresh probe budget
    this.upstreamThrottle.count++;
    this.upstreamThrottle.lastAt = Date.now();
    console.log(`[Maxpool] Anthropic upstream temporarily limiting requests for ${retryAfter}s; pausing Claude routes`);
    this._noteSharedPressure(this.upstreamThrottle.lastAt);
  }

  clearUpstreamThrottle(reason = 'recovered') {
    if (!this.upstreamThrottle.until && !this.upstreamThrottle.probeInFlight) return;
    this.upstreamThrottle.until = null;
    this.upstreamThrottle.reason = null;
    this.upstreamThrottle.probeInFlight = false;
    this.upstreamThrottle.failedProbes = 0;
    this.queueState.rampUntil = Date.now() + 5000;
    this.queueState.lastAdmissionAt = Date.now();
    console.log(`[Maxpool] Anthropic upstream throttle cleared (${reason})`);
  }

  confirmUpstreamProbe(lease) {
    if (!lease?.upstreamThrottleProbe) return;
    this.clearUpstreamThrottle('Anthropic accepted recovery probe');
    lease.upstreamThrottleProbe = false;
  }

  /** Hand the recovery probe back UNUSED — the request never got an upstream answer
   *  (client disconnected, token refresh failed), so it is no evidence either way.
   *  Leaves the window open so the very next request can claim the probe, instead of
   *  scoring a failure that would re-arm the fleet-wide throttle. */
  relinquishUpstreamProbe(lease) {
    if (!lease?.upstreamThrottleProbe) return;
    lease.upstreamThrottleProbe = false;
    this.upstreamThrottle.probeInFlight = false;
  }

  deferUpstreamThrottleProbe(retryAfterSeconds = 5, reason = 'probe_failed') {
    if (!this.upstreamThrottle.until && !this.upstreamThrottle.probeInFlight) return;
    // PROBE BUDGET. A flat 5s retry with unbounded repetition is what let a single
    // poisoned request hold the whole fleet down forever. Escalate the backoff, and
    // after MAX_FAILED_PROBES consecutive failures give up on the shared breaker and
    // fall back to per-account handling — the fleet then retries for real, and if
    // Anthropic genuinely is throttling, shouldPromoteUpstreamFailure re-arms it.
    // (This is a circuit breaker's half-open state, paced by the backoff.)
    this.upstreamThrottle.failedProbes = (this.upstreamThrottle.failedProbes || 0) + 1;
    if (this.upstreamThrottle.failedProbes >= MAX_FAILED_PROBES) {
      this.clearUpstreamThrottle(`probe budget exhausted after ${this.upstreamThrottle.failedProbes} failures (${reason}) — deferring to per-account handling`);
      return;
    }
    const backoff = Math.min(60, retryAfterSeconds * 2 ** (this.upstreamThrottle.failedProbes - 1));
    const retryAfter = clampRetryAfterSeconds(backoff);
    this.upstreamThrottle.until = Date.now() + retryAfter * 1000;
    this.upstreamThrottle.reason = reason;
    this.upstreamThrottle.probeInFlight = false;
    this.upstreamThrottle.lastAt = Date.now();
    this._noteSharedPressure(this.upstreamThrottle.lastAt);
    console.log(`[Maxpool] Anthropic recovery probe failed (${this.upstreamThrottle.failedProbes}/${MAX_FAILED_PROBES}); retrying in ${retryAfter}s (${reason})`);
  }

  noteAmbiguousRateLimit(accountIndex, fingerprint, _retryAfterSeconds) {
    if (!fingerprint) return false;
    const now = Date.now();
    const windowMs = AMBIGUOUS_RATE_LIMIT_WINDOW_MS;
    for (const [key, incident] of this.ambiguousRateLimits) {
      if (now - incident.lastAt > windowMs) this.ambiguousRateLimits.delete(key);
    }

    const incident = this.ambiguousRateLimits.get(fingerprint) || {
      accounts: new Set(),
      firstAt: now,
      lastAt: now,
      replies: 0,
    };
    incident.accounts.add(accountIndex);
    incident.lastAt = now;
    incident.replies++;
    this.ambiguousRateLimits.set(fingerprint, incident);
    for (const [account, pending] of this._pendingRefusals) {
      if (pending.incident !== incident) this._cancelPendingRefusal(account);
    }
    if (incident.accounts.size < 2) return false;

    for (const index of incident.accounts) {
      const account = this.accounts[index];
      if (
        !account
        || account.lastError !== 'rate_limited'
        || account.provisionalRateLimitFingerprint !== fingerprint
      ) continue;
      account.status = 'active';
      account.rateLimitedUntil = null;
      account.lastError = null;
      account.lastErrorAt = null;
      account.provisionalRateLimitFingerprint = null;
    }
    // The same fingerprint on two accounts is the provider refusing, not either account:
    // nothing a deferred observation on either may learn from.
    this._noteSharedPressure(now);
    this.ambiguousRateLimits.delete(fingerprint);
    return true;
  }

  _isUpstreamThrottleBlocking() {
    const throttle = this.upstreamThrottle;
    if (!throttle.until) return false;
    if (Date.now() < throttle.until) return true;
    return throttle.probeInFlight;
  }

  _claimUpstreamThrottleProbe() {
    const throttle = this.upstreamThrottle;
    if (!throttle.until || Date.now() < throttle.until || throttle.probeInFlight) return false;
    throttle.probeInFlight = true;
    console.log('[Maxpool] Anthropic upstream throttle window expired; sending one recovery probe');
    return true;
  }

  _upstreamThrottleRetry() {
    const throttle = this.upstreamThrottle;
    if (!throttle.until) return null;
    const now = Date.now();
    if (now < throttle.until) {
      return {
        available: false,
        retryAfterMs: throttle.until - now,
        cause: 'upstream_throttle',
        reasons: { upstream_throttle: 1 },
        matchingRoutes: this.accounts.filter(a => a.type !== 'provider').length,
      };
    }
    if (throttle.probeInFlight) {
      return {
        available: false,
        retryAfterMs: 1000,
        cause: 'upstream_probe',
        reasons: { upstream_probe: 1 },
        matchingRoutes: this.accounts.filter(a => a.type !== 'provider').length,
      };
    }
    return null;
  }

  _hasAvailableProvider(requestInfo = {}, excludedIndexes = new Set()) {
    const profile = requestInfo.profile || 'claude';
    return this.accounts.some(account => {
      if (isClaudeAccount(account) || excludedIndexes.has(account.index)) return false;
      if (!this._matchesRequest(account, profile, requestInfo)) return false;
      return this._isAvailable(account, { allowWeeklyReserve: true, allowWeeklyCritical: true });
    });
  }

  // Drop wedged head tickets (deadline passed or explicitly marked dead) so a
  // single orphaned waiter cannot block every other request behind it. Cheap;
  // safe to call before every head check.
  _reapStaleQueueHead() {
    const q = this.queueState;
    const now = Date.now();
    let guard = 0;
    while (q.waiting.length && guard++ < 10_000) {
      const head = q.waiting[0];
      const stale = head.dead === true || (head.deadlineAt && now > head.deadlineAt);
      if (!stale) break;
      q.waiting.shift();
      q.bytes = Math.max(0, q.bytes - (head.bytes || 0));
    }
  }

  // Register a waiter. Returns the ticket, or null if a backpressure limit
  // (maxConcurrentQueued / maxQueuedBytes) would be exceeded — the caller then
  // rejects the request with a "queue full" error instead of holding it.
  // Evict any waiting ticket(s) for a session key, releasing their slot + bytes.
  // A client timeout-retry opens a fresh request for the same session; this lets
  // the retry SUPERSEDE its own ghost instead of leaving a dead ticket occupying
  // a queue slot for up to the hold ceiling (the steady-state ghost-leak DoS).
  _evictQueuedSession(sessionKey) {
    if (!sessionKey) return;
    const q = this.queueState;
    for (let i = q.waiting.length - 1; i >= 0; i--) {
      const t = q.waiting[i];
      if (t.sessionKey !== sessionKey) continue;
      // Only supersede a GHOST — a prior hold whose client connection is already
      // gone (a timeout-retry of the SAME logical request). NEVER evict a LIVE
      // concurrent sibling: a single Claude Code process fires concurrent
      // requests under ONE session id (the main stream + the haiku title/summary
      // call + parallel subagents), and evicting a live one orphans it for days.
      // Catch a half-dead EPIPE ghost too: after a client RST the ServerResponse
      // may not have flipped destroyed/writableEnded yet (it's noticed on the next
      // write), but its underlying socket is already destroyed. A LIVE sibling has a
      // live socket (socket.destroyed===false), so this never evicts one. (Mock-live
      // res objects leave socket undefined → not dead.) Uses socket.destroyed only —
      // a stable terminal signal — not the transient res.writable.
      const dead = !t.res || t.res.destroyed || t.res.writableEnded
        || t.res.socket?.destroyed === true;
      if (!dead) continue;
      if (t.requestInfo) t.requestInfo.queueTicket = null; // let its waiter exit fast
      t.dead = true;
      q.bytes = Math.max(0, q.bytes - (t.bytes || 0));
      q.waiting.splice(i, 1);
    }
  }

  registerQueuedRequest(requestInfo = {}, opts = {}) {
    if (requestInfo.queueTicket) return requestInfo.queueTicket;
    this._reapStaleQueueHead();
    const sessionKey = opts.sessionKey || requestInfo.sessionKey || null;
    this._evictQueuedSession(sessionKey); // a retry supersedes its own DEAD prior hold
    const bytes = Math.max(0, Number(opts.bytes) || 0);
    const { maxConcurrentQueued, maxQueuedBytes } = opts;
    if (maxConcurrentQueued != null && this.queueState.waiting.length >= maxConcurrentQueued) return null;
    if (maxQueuedBytes != null && this.queueState.waiting.length > 0
      && this.queueState.bytes + bytes > maxQueuedBytes) return null;
    const ticket = {
      id: this.queueState.nextId++,
      queuedAt: Date.now(),
      bytes,
      deadlineAt: opts.deadlineAt || null,
      sessionKey,
      res: opts.res || null,
      requestInfo,
    };
    this.queueState.waiting.push(ticket);
    this.queueState.bytes += bytes;
    requestInfo.queueTicket = ticket;
    // Re-queuing CONSUMES any prior admission: a request that was admitted
    // (ticket cleared, queueAdmitted=true) but then failed to acquire the freed
    // slot (lost the race) must re-enter the FIFO as a fair waiter, NOT keep
    // bypassing the fairness gate forever and starve everyone behind it.
    requestInfo.queueAdmitted = false;
    return ticket;
  }

  canAdmitQueuedRequest(requestInfo = {}) {
    const ticket = requestInfo.queueTicket;
    if (!ticket) return true;
    this._reapStaleQueueHead();
    // BOUNDED HEAD-SKIP (council red-team #5, 2026-10-31): strict FIFO let an
    // unserveable HEAD (claude-profile with every Claude weekly-walled) block a
    // serveable follower (all-profile, healthy GLM) for the head's full window —
    // up to 25 min of "pool dead" while capacity idled. A waiter that has already
    // waited HEAD_SKIP_MS may be admitted even when tickets ahead of it exist.
    // Fairness stays: the skip only fires after a real wait, and the head's own
    // window (queueAndRetry's ceiling) still bounds IT. A ticket stuck on another
    // model's weekly limit does not hold this one at all (_queuedAheadInTheWay).
    const HEAD_SKIP_MS = 60_000;
    // A cold-held ticket (waiting for a GLM row only) is no head for anyone else to
    // queue behind (red-team 2026-11-17 f1); it keeps its own FIFO place for GLM rows.
    const head = this._coldHeldTicket(ticket)
      ? this.queueState.waiting[0]
      : this.queueState.waiting.find(t => !this._coldHeldTicket(t));
    if (!head || head.id === ticket.id || this._exclusiveRowFreeFor(ticket, head)) {
      // fast path: unchanged FIFO
    } else if (this._queuedAheadInTheWay(requestInfo)) {
      const waited = Date.now() - (ticket.queuedAt ?? Date.now());
      if (waited < HEAD_SKIP_MS) return false;
    }
    const now = Date.now();
    if (now < this.queueState.rampUntil && now - this.queueState.lastAdmissionAt < 250) return false;
    // Remove THIS ticket, not the head: with the head-skip above, the admitted ticket
    // may not be waiting[0]. shift() here dropped the stuck head's ticket and left the
    // admitted one queued (found 2026-10-31 re-reading the shipped change).
    const pos = this.queueState.waiting.findIndex(t => t.id === ticket.id);
    if (pos >= 0) this.queueState.waiting.splice(pos, 1);
    this.queueState.bytes = Math.max(0, this.queueState.bytes - (ticket.bytes || 0));
    this.queueState.lastAdmissionAt = now;
    requestInfo.queueTicket = null;
    requestInfo.queueAdmitted = true;
    return true;
  }

  /** True when a queued ticket ahead of this request must go first (see _isInTheWay).
   *  Used by the fairness gate in _matchesRequest, the same check in the retry oracle
   *  and canAdmitQueuedRequest, so all three agree. A cold-held ticket (waiting for a
   *  GLM row only) holds no one else, unless this request is cold-held too. Given an
   *  account, a ticket that per-person routing keeps off that account does not count. */
  _queuedAheadInTheWay(requestInfo = {}, account = null) {
    const ownColdHeld = this._coldHeldTicket(requestInfo.queueTicket);
    const ahead = this._ticketsAhead(requestInfo.queueTicket)
      .filter(ticket => ownColdHeld || !this._coldHeldTicket(ticket))
      .filter(ticket => !account || !this.perPerson.excludes(account, ticket.requestInfo || {}));
    return ahead.some(ticket => this._isInTheWay(ticket.requestInfo || {}, requestInfo));
  }

  /** Waiting tickets ahead of this one. A request without a ticket (or whose ticket
   *  already left the queue) counts every waiting ticket as ahead. */
  _ticketsAhead(ticket) {
    const waiting = this.queueState.waiting;
    const own = ticket ? waiting.findIndex(t => t.id === ticket.id) : -1;
    return own < 0 ? waiting : waiting.slice(0, own);
  }

  /** A queued request is in another request's way, unless both hold:
   *  - the two ask for different model families (Fable and Opus, say), and
   *  - no account can serve the queued one right now, and its own model's weekly limit
   *    is part of the reason (_stuckOnItsModelLimit).
   *  Such a request does not compete for now. It is back in the way as soon as an
   *  account it could use opens again. */
  _isInTheWay(queuedInfo, requestInfo) {
    const family = modelFamily(requestInfo.model);
    const queuedFamily = modelFamily(queuedInfo.model);
    if (!family || family === queuedFamily) return true;
    return !this._stuckOnItsModelLimit(queuedInfo);
  }

  /** True when the request is stuck on its own model's weekly sub-limit:
   *  - at least one account that could serve it is at that limit, and
   *  - every other one is at that limit too, or is closed to every request.
   *  False when no account could serve it at all: that is not a model limit. */
  _stuckOnItsModelLimit(requestInfo) {
    const now = Date.now();
    const usable = this._accountsThatCouldServe(requestInfo);
    const benched = account => this._scopedExhausted(account, requestInfo.model);
    return usable.some(benched)
      && usable.every(account => benched(account) || this._closedToEveryRequest(account, now));
  }

  /** Enabled accounts whose profile and provider rules accept this request. Accounts
   *  that never serve are left out: they carry no model data, so they would look like
   *  room for the request and keep its ticket in other requests' way. */
  _accountsThatCouldServe(requestInfo) {
    const profile = requestInfo.profile || 'claude';
    return this.accounts.filter(account => account.enabled && !this._neverServes(account)
      && this._isRequestCompatible(account, profile, requestInfo));
  }

  /** A duplicate of a team-pool account, dead credentials or a cancelled subscription:
   *  the same rule refreshCapLift uses for an account that cannot serve. */
  _neverServes(account) {
    return Boolean(account.poolBenchedBy || account.refreshDead || account.subscriptionGone);
  }

  /** True when the account serves no request right now, whatever its model:
   *  - the weekly window all models share is used up, or held back by the owner's usage
   *    cap, or
   *  - a short-term block the retry oracle reports is on: rate limit, cooldown, upstream
   *    failure, full 5-hour window, or an API key's token or request limit.
   *  A provider's generic request counter (provider_limit) is left out: routing does not
   *  block on it. A busy account is not closed either: its next free slot is room every
   *  request competes for. */
  _closedToEveryRequest(account, now) {
    const weekly = this._weeklyRawState(account, now);
    const shortTerm = this._shortTermRetry(account, now, account.quota);
    return ['exhausted', 'capped'].includes(weekly)
      || (shortTerm !== null && shortTerm.cause !== 'provider_limit');
  }

  removeQueuedRequest(requestInfo = {}) {
    const ticket = requestInfo.queueTicket;
    if (!ticket) return;
    const index = this.queueState.waiting.findIndex(entry => entry.id === ticket.id);
    if (index >= 0) {
      this.queueState.waiting.splice(index, 1);
      this.queueState.bytes = Math.max(0, this.queueState.bytes - (ticket.bytes || 0));
    }
    requestInfo.queueTicket = null;
  }

  /**
   * Clear any quota counters whose reset time has passed. Cheap and safe to
   * call frequently (e.g. from the TUI render loop) — once a counter is cleared
   * it stays null until the next upstream response repopulates it, so the
   * "reset" log fires at most once per window.
   * @returns {{changed: boolean, session: boolean}} what was cleared.
   */
  _clearExpiredQuotas(account) {
    const q = account.quota;
    const now = Date.now();
    let changed = false;
    let session = false;

    // Clear expired unified quotas. The capacity cycle closes HERE, before the stamp
    // is nulled: this is the authoritative rollover moment, and it fires wherever the
    // rollover is noticed (TUI render tick, every routed request) — not only on a
    // prober sweep that happens to land inside the sub-second window before the stamp
    // disappears (without this, OAuth cycles essentially never close: red-team 2026-08-22).
    if (q.unified5h != null && q.unified5hReset && now >= q.unified5hReset) {
      console.log(`[Maxpool] Account "${account.name}" session quota reset`);
      // TANK: q.unified5h is still the CLOSING window's fullness here — the nulls below
      // come after. Snapshot into the cycle before the rollover wipes it.
      this.capacity?.closeCycle?.(account.name, 'ses', q.unified5hReset,
        { resetAt: q.unified5hReset, finalUtilization: q.unified5h });
      q.unified5h = null;
      q.unified5hReset = null;
      changed = true;
      session = true;
    }
    if (q.unified7d != null && q.unified7dReset && now >= q.unified7dReset) {
      console.log(`[Maxpool] Account "${account.name}" weekly quota reset`);
      this.capacity?.closeCycle?.(account.name, 'wk', q.unified7dReset,
        { resetAt: q.unified7dReset, finalUtilization: q.unified7d });
      q.unified7d = null;
      q.unified7dReset = null;
      q.unifiedStatus = null;
      changed = true;
    }

    // Expire per-model weekly sub-limits on their own reset (a family whose scoped
    // window has passed is usable again for that model, independent of unified).
    for (const [map, window] of [[q.scopedWeekly, 'weekly'], [q.codexScopedFiveHour, '5h']]) {
      for (const [fam, e] of Object.entries(map || {})) {
        if (e && e.resetAt && now >= e.resetAt) {
          console.log(`[Maxpool] Account "${account.name}" ${fam} ${window} sub-limit reset`);
          delete map[fam];
          changed = true;
        }
      }
    }

    // Clear expired standard quotas
    if (q.resetsAt && now >= new Date(q.resetsAt).getTime()) {
      q.tokensRemaining = null;
      q.tokensLimit = null;
      q.requestsRemaining = null;
      q.requestsLimit = null;
      q.resetsAt = null;
      changed = true;
    }

    return { changed, session };
  }

  /**
   * Clear expired quotas across all accounts. Called from the display loop and
   * the request path so a window expiry (e.g. the 5-hour session quota) resets
   * the view instantly rather than waiting for the next request.
   *
   * When an account's session quota resets, it may have become the better
   * choice — switch to it if its weekly limit expires sooner than the current
   * account's (and it still has weekly quota), so we spend the quota closest to
   * refreshing first.
   */
  refreshExpiredQuotas() {
    let changed = false;
    const now = Date.now();
    const sessionReset = [];
    for (const account of this.accounts) {
      const r = this._clearExpiredQuotas(account);
      if (r.changed) changed = true;
      if (r.session) sessionReset.push(account);
      this._clearRecoveredNetworkError(account, now);
    }
    if (sessionReset.length) this._switchOnSessionReset(sessionReset);
    return changed;
  }

  /**
   * Clear a fully-healed transient error so a long-gone blip stops showing as a
   * phantom "Err" in the TUI. A network blip (markTransientFailure network:true)
   * and an expired upstream_throttled window both set `lastError` WITHOUT bumping
   * `consecutiveFailures`; once the account is active again with no live backoff
   * window, that error is history. Runs for EVERY account on the display/request
   * refresh — required (not just `_isAvailable`, which never evaluates an idle
   * fallback provider that Claude-health keeps out of the candidate set, so its
   * blip lingered ~100 min until restart). Mirrors the rate_limited /
   * upstream_throttled recovery clears in `_isAvailable`.
   *
   * The `consecutiveFailures > 0` guard is load-bearing: a genuinely-flaky account
   * (markResult failure — windowless, status active, counter bumped) must KEEP its
   * error visible. Only the fleet-wide-blip paths leave the counter at 0.
   */
  _clearRecoveredNetworkError(account, now = Date.now()) {
    if (!account.lastError) return;
    if (account.status !== 'active') return;         // throttled / error / exhausted keep their error
    if (account.consecutiveFailures > 0) return;     // an ongoing per-account fault stays visible
    const blocked = Math.max(
      account.cooldownUntil || 0,
      account.rateLimitedUntil || 0,
      account.provisionalUpstreamUntil || 0,
    );
    if (blocked && now < blocked) return;            // still in a backoff window → keep showing why
    account.lastError = null;
    account.lastErrorAt = null;
    // Mirror _isAvailable's recovery: drop the now-past backoff windows + fingerprint
    // so getStatus() doesn't emit a stale past cooldown and no fingerprint dangles.
    account.cooldownUntil = null;
    account.provisionalUpstreamUntil = null;
    account.provisionalUpstreamFingerprint = null;
  }

  /**
   * Given accounts whose session quota just reset, switch to the one whose
   * weekly limit expires soonest — but only if that is sooner than the current
   * account's weekly limit and the account still has weekly quota to spend.
   */
  _switchOnSessionReset(candidates) {
    const current = this.accounts[this.currentIndex];
    // Need a known weekly reset on the current account to compare against;
    // if it is unknown we are still probing it, so leave it alone.
    if (!current || current.quota.unified7dReset == null) return;

    let best = null;
    let bestWeekly = current.quota.unified7dReset;
    for (const acc of candidates) {
      if (acc.index === this.currentIndex) continue;
      if (!this._isAvailable(acc, { allowWeeklyReserve: true })) continue; // enough session & weekly quota left
      const weekly = acc.quota.unified7dReset;
      if (weekly == null) continue; // need a known weekly to compare
      if (weekly < bestWeekly) {
        bestWeekly = weekly;
        best = acc;
      }
    }

    if (best) {
      this.currentIndex = best.index;
      console.log(`[Maxpool] Account "${best.name}" session quota reset and weekly expires sooner — switching to it`);
    }
  }

  /**
   * The session-bench threshold for THIS account: the global switchThreshold, lowered
   * to its usage cap when one is set. Shared by _isSessionQuotaUnavailable (the bench)
   * and _shortTermRetry (the retry oracle) — one helper, both call sites, so the
   * oracle can never desync from the bench (a capped-benched account MUST report a
   * finite retry time or a live session holding on it gets error-fasted).
   */
  _sessionBenchThreshold(account, now = Date.now()) {
    const cap = this._effectiveCap(account, 'ses', now);
    const wall = this._pausePointFor(account);
    return (cap != null && cap < wall) ? cap : wall;
  }

  /** The cutoff a rising cap climbs to when the account names no ceiling: the OWNER's
   *  switchThreshold, for every provider as today (the number does not change, design 11),
   *  read from the cloud for a mirror of a cloud account (design 2.5, 4.3). */
  _cutoffFor(account) {
    const cloud = account?.remote ? this._cloudLimits(account.remote.link)?.pausePoint : null;
    return cloud ?? this.switchThreshold;
  }

  /** The account's 5-hour pause point before any cap (design 2.5): the account's own value
   *  when it has one; otherwise the owner's. Claude and ChatGPT accounts pause at the cutoff
   *  of the pool that owns them (the cloud's for a mirror, never this Mac's: owner decision
   *  2026-12-14, no override); GLM and Kimi serve to 100% of the window (owner 2026-10-30).
   *  A mirror's own pause point is the one the cloud reported on its row; a cloud that sent
   *  none leaves the mirror on the cloud's cutoff, or on this pool's when it sent neither. */
  _pausePointFor(account) {
    const own = sessionThresholdOf(account);
    if (own != null) return own;
    // Every provider-type row (GLM, Kimi, any other key-based provider), exactly as before.
    if (account?.type === 'provider') return PROVIDER_SES_WALL;
    return this._cutoffFor(account);
  }

  /** The weekly bands an account is held to: the cloud's for a mirror when the cloud sent
   *  them all, else this pool's. Mirrors never mix the two sets. */
  _bandsFor(account) {
    const cloud = account?.remote ? this._cloudLimits(account.remote.link)?.bands : null;
    if (cloud) return cloud;
    const s = this.scheduler;
    return { soft: s.weeklySoftThreshold, reserve: s.weeklyReserveThreshold, critical: s.weeklyCriticalThreshold, exhausted: s.weeklyExhaustedThreshold };
  }

  /** The limits a linked pool applies to its own accounts, as its last status reported them
   *  (readCloudLimits), or null while the link has no status yet. Validated on read, so a
   *  value missing or malformed on the wire is absent here too. */
  _cloudLimits(link) {
    const status = link?.status;
    if (!status) return null;
    const c = this._cloudLimitsCache;
    if (c && c.status === status) return c.limits;
    const limits = readCloudLimits(status);
    this._cloudLimitsCache = { status, limits };
    return limits;
  }

  /**
   * The reset stamp + nominal duration of one quota window on this account. OAuth
   * accounts carry `unified*`; providers carry `provider*` (the two never mix — see
   * the note on emptyQuota). An account type with no reset stamp for the window
   * (API-key) yields a null stamp, which the caller treats as "cannot ramp".
   */
  /** Record the largest remaining-time seen for a window — see capSpanSes/capSpanWk. */
  _noteCapWindowSpan(account, window, resetAt, now = Date.now()) {
    if (!Number.isFinite(resetAt)) return;
    const remaining = resetAt - now;
    if (!(remaining > 0)) return;
    const key = window === 'ses' ? 'capSpanSes' : 'capSpanWk';
    const q = account.quota;
    const nominal = WINDOW_MS_BY_KIND[window];
    // Never learn a span LONGER than nominal: that direction would push the cap up the
    // ramp on an assumption, which is the fail-open side.
    const bounded = Math.min(remaining, nominal);
    if (q[key] == null || bounded > q[key]) q[key] = bounded;
  }

  _capWindowFields(account, window) {
    const q = account?.quota || {};
    const learned = window === 'ses' ? q.capSpanSes : q.capSpanWk;
    // Prefer the observed span over the nominal assumption; both are bounded above by
    // nominal, so this can only ever move the cap DOWN toward its floor.
    const durationMs = Number.isFinite(learned) && learned > 0
      ? Math.min(learned, WINDOW_MS_BY_KIND[window])
      : WINDOW_MS_BY_KIND[window];
    if (account?.type === 'provider') {
      return { resetAt: window === 'ses' ? q.providerSesReset : q.providerWkReset, durationMs };
    }
    return { resetAt: window === 'ses' ? q.unified5hReset : q.unified7dReset, durationMs };
  }

  /**
   * The cap THIS account is actually held to on THIS window RIGHT NOW.
   *
   *   fixed mode / no reset stamp  -> the configured value, unchanged
   *   dynamic mode                 -> floor early in the window, ramping to the
   *                                   ceiling (switchThreshold) as the reset nears
   *
   * The ceiling is switchThreshold and never 1.0, deliberately: the owner asked for a
   * cap that "always preserves some meaningful room for usage of those accounts outside
   * of MaxPool". NOTE the invariant is the WEAKER one: never LESS available than the
   * FIXED CAP it replaces (pinned by T3c) — NOT "identical to an uncapped account".
   * Above the ceiling the cap still hard-benches ('capped', ahead of the upstreamAllows
   * carve-out) where the uncapped twin would read 'reserve' and stay routable. That is
   * the reservation doing its job at the margin, not a parity bug.
   *
   * Fails CLOSED in every uncertain case (no stamp, unusable duration): an unknown
   * window position returns the floor, never an opened-up cap.
   */
  _effectiveCap(account, window = 'wk', now = Date.now()) {
    const floor = account?.capUtilization;
    if (floor == null) return null;                       // uncapped — unchanged
    // C3 CAP LIFT (D2, owner 2026-11-10): while an account holds a usable
    // full-refill reset (a `clears:['seven_day',...]` grant or a usable z.ai
    // weekly card), its cap does not apply — it runs to its weekly limit, the
    // pool spends the reset there, and the cap applies again after. Suspends the
    // cap on BOTH windows (the session bench reads the cap too) and the provider
    // max(ses,wk) cap (a GLM capped below 0.90 never reaches the z.ai wall).
    // Give-back-only grants (gives_back_weekly, no seven_day) lift to a measured
    // ceiling, not the full wall — see _capLiftCeiling.
    // Read without ending an expired lift: the screen asks this directly on every tick.
    // The routing path settles the lift first (_weeklyRawState, _isSessionQuotaUnavailable).
    if (this.capLiftActive(account, now, { peek: true })) {
      const ceil = this._capLiftCeiling(account, window, now);
      if (ceil != null) return ceil;
      return null;                                        // full lift for this window
    }
    if (account.capMode !== 'dynamic') return floor;      // fixed — byte-for-byte as before
    const ceiling = account.capCeiling ?? this._cutoffFor(account);
    if (floor >= ceiling) return floor;                   // never pull a high floor DOWN
    const { resetAt, durationMs } = this._capWindowFields(account, window);
    const elapsed = _windowElapsedRatio(resetAt, durationMs, now);
    if (elapsed == null) return floor;                    // fail closed
    const rampStart = account.capRampStart ?? this.scheduler.capRampStart;
    const ramp = rampStart >= 1 ? 0 : clamp01((elapsed - rampStart) / (1 - rampStart));
    return floor + (ceiling - floor) * ramp;
  }

  // ── C3: cap lift (D2) ─────────────────────────────────────────────────────
  // capLift is computed ONLY by the holder pool (pre-mortem #13): mirrors honour
  // the exported value and never recompute it from their copy of the listing.
  // State per account: account.capLift = { active, since, graceUntil, reason,
  // ceilingOverride? } — evaluated live by capLiftActive() from the CURRENT
  // listing, so a grant missing from a fresh listing ends the lift at once.

  /** D4 (finding 3): the free weekly refill of the limit the lift lets the account
   *  burn is < 24h away — the lift would spend a scarce reset for a few hours of
   *  capacity the free refill brings anyway. Held unless the lifting reset itself
   *  dies inside the same 24h (its value is lost either way). Unknown refill = no hold. */
  _liftRefillHeld(account, sourceEndsAt, now = Date.now()) {
    const q = account.quota || {};
    const refillAt = account.type === 'provider' ? q.providerWkReset : q.unified7dReset;
    if (refillAt == null || refillAt - now >= POLICY.dyingWindowMs) return false;
    const sourceDying = sourceEndsAt != null && sourceEndsAt - now < POLICY.dyingWindowMs;
    return !sourceDying;
  }

  /** C3: a listing failure holds an active lift LIFT_GRACE_MS from the FIRST failure
   *  of the streak — measured from the last good read, a failure late in the 5-min
   *  cycle left ~3 min of hold (live 2026-11-11). A good listing rewrites capLift,
   *  which ends the streak. */
  _holdLiftThroughFailure(account, now = Date.now()) {
    const st = account.capLift;
    if (!st?.active || st.failingSince != null) return;
    st.failingSince = now;
    st.graceUntil = Math.max(st.graceUntil ?? 0, now + LIFT_GRACE_MS);
  }

  /** A FULL lift (a held reset that refills the whole week) makes the weekly window
   *  not scarce: the pool picks the cheapest account, so pricing a lifted 0.97 on
   *  its weekly usage made it worst-of-pool and starved it (observed live
   *  2026-11-12). Weekly pace/utilization/pressure ignore it; the 5h window and the
   *  load terms still apply. A give-back lift refills only what the model used, so
   *  it keeps weekly pricing. */
  _weeklyRefilledByLift(account, now = Date.now()) {
    return this.capLiftActive(account, now, { peek: true }) && account.capLift?.mode !== 'giveback';
  }

  /** True while the account's usage cap is suspended by a held full-refill reset. On the
   *  routing path (the default): a lift that has run out is ENDED here, as before, and
   *  logged with the reason. With `peek` (the screen and the status export): the same
   *  answer and no write, so a display can never end a lift. A mirror honours the holder
   *  pool's export only (never recompute). */
  capLiftActive(account, now = Date.now(), { peek = false } = {}) {
    if (!account || account.enabled === false) return false;
    if (account.remote) return account.capLift?.active === true;
    if (!account.capLift?.active) return false;
    const ended = this._liftEnded(account, now);
    if (!ended) return true;
    if (!peek) this.endCapLift(account.index, ended, now);
    return false;
  }

  /** Why a stored lift is no longer in force ('account dead/benched', 'grace expired' or
   *  'free refill <24h away'), or null while it holds. DEAD/OUT conditions end the lift
   *  regardless of grace; listing failures hold it LIFT_GRACE_MS from the first failure. */
  _liftEnded(account, now) {
    const st = account.capLift;
    if (account.poolBenchedBy || account.refreshDead || account.subscriptionGone) return 'account dead/benched';
    if (now > (st.graceUntil ?? 0)) return 'grace expired';
    if (this._liftRefillHeld(account, st.sourceEndsAt ?? null, now)) return 'free refill <24h away';
    return null;
  }

  /** The lifted ceiling for a window, or null for "no cap at all".
   *  A give-back grant with a measured drop lifts only to cap + drop (per window,
   *  the weekly is where the give-back lands); a full seven_day grant lifts fully.
   *  A MIRROR reads the holder's exported ceiling (it carries no giveBack); a
   *  give-back lift whose ceiling is unknown fails CLOSED to the cap itself. */
  _capLiftCeiling(account, _window, _now) {
    const st = account.capLift;
    if (!st) return null;
    if (st.mode !== 'giveback') return null;   // full lift
    // Uncapped: the line it would otherwise stop at is the last-resort tier.
    const cap = account.capUtilization != null ? Number(account.capUtilization) || 0
      : this._bandsFor(account).critical;
    if (account.remote) return Number.isFinite(st.ceiling) ? st.ceiling : cap;
    const drop = Number(account.giveBack?.drop);
    return Number.isFinite(drop) && drop > 0 ? Math.min(1, cap + drop) : cap;
  }

  /** Re-evaluate the lift from the CURRENT listing (holder pool only). Called by
   *  applyResetGrants / applyResetCards after every successful listing, and by
   *  endCapLift on terminal events. Idempotent; logs each change once. */
  refreshCapLift(accountIndex, now = Date.now(), reason = 'listing refreshed') {
    const account = this.accounts[accountIndex];
    if (!account || account.remote) return;
    const was = Boolean(account.capLift?.active);

    // START conditions (all must hold).
    let active = false;
    let mode = null;
    let sources = [];      // the resets that carry the lift (their expiry decides the refill hold)
    // Capped OR uncapped (owner 2026-11-11): an uncapped account above 0.95 weekly
    // tiers last-resort and never reaches the 0.99 claim point, so its full reset
    // sat unspent while GLM took the load. The lift applies to every holder.
    if (account.enabled !== false && !account.poolBenchedBy && !account.refreshDead && !account.subscriptionGone) {
      const rg = account.resetGrants;
      const cards = account.resetCards;
      const listingOk = rg && rg.stale !== true && rg.eligible !== false
        && rg.checkedAt != null && (now - rg.checkedAt) <= LISTING_FRESH_MS
        // No cooldown, no claim backoff for the grant that would lift (C3).
        && !(rg.cooldownUntil != null && rg.cooldownUntil > now);
      if (listingOk) {
        const inBackoff = g => {
          const until = this._claimRetryUntil?.get(`${account.name}:${g.id}`);
          return until != null && until > now;
        };
        const fresh = (rg.grants || []).filter(g =>
          g && g.usableNow !== false && !g.paused && !g.expired && !g.blocking && !g.unavailableReason
          && (g.endsAt == null || g.endsAt > now) && (g.resetsLeft ?? 1) > 0 && !inBackoff(g));
        // appliesTo is the ONE scope answer: full = clears seven_day; give-back =
        // gives_back_weekly on a grant that does NOT clear seven_day.
        const fullGrants = fresh.filter(g => Array.isArray(g.clears) && g.clears.includes('seven_day'));
        const givebackGrants = fresh.filter(g => g.givesBackWeekly === true
          && !(Array.isArray(g.clears) && g.clears.includes('seven_day')));
        if (fullGrants.length) { active = true; mode = 'full'; sources = fullGrants.map(g => g.endsAt); }
        else if (givebackGrants.length) {
          // Give-back lifts ONLY once a measured claim recorded the drop (pre-mortem #7:
          // a give-back grant returns what the MODEL used, not the whole weekly).
          const drop = Number(account.giveBack?.drop);
          if (Number.isFinite(drop) && drop > 0) { active = true; mode = 'giveback'; sources = givebackGrants.map(g => g.endsAt); }
        }
      }
      // z.ai weekly card: a full refill by the same rule (pre-mortem #9: a GLM
      // capped below 0.90 never reaches the z.ai wall otherwise).
      if (!active && account.type === 'provider' && account.provider === 'zai' && cards && cards.stale !== true
        && cards.checkedAt != null && (now - cards.checkedAt) <= LISTING_FRESH_MS) {
        const hasWeeklyLimit = account.quota?.providerWk != null || account.quota?.providerWkReset != null;
        const liveWeekly = (cards.weekly || []).filter(c => c && !c.expired && (c.expiresAt == null || c.expiresAt > now));
        if (hasWeeklyLimit && liveWeekly.length) { active = true; mode = 'full'; sources = liveWeekly.map(c => c.expiresAt); }
      }
      // Codex banked credit (owner, 2026-11-27: "an available reset should alter the
      // cap"): the same full lift while a CONFIRMED redeemable credit is held and the
      // pool may spend it on its own. Rows come from the credit detail read (fresh,
      // plan-supported, unexpired, not in a redeem backoff) — never from the upstream
      // count, and never with automatic resets off: a reset nobody will spend must not
      // eat the reservation the cap keeps.
      if (!active && account.provider === 'codex' && codexAutoResetOn(account)) {
        const live = this.codexResetLiftRows?.(account, now);
        if (Array.isArray(live) && live.length) { active = true; mode = 'full'; sources = live.map(c => c.expiresAt ?? null); }
      }
    }
    // The soonest-expiring source is the one a claim would spend first.
    const known = sources.filter(t => t != null);
    const sourceEndsAt = known.length ? Math.min(...known) : null;
    // D4 (finding 3): never start or keep the lift inside 24h of the free refill.
    let endWhy = 'grant missing from fresh listing';
    if (active && this._liftRefillHeld(account, sourceEndsAt, now)) { active = false; endWhy = 'free refill <24h away'; }

    if (active) {
      const prev = account.capLift;
      account.capLift = {
        active: true,
        since: prev?.active ? prev.since : now,
        graceUntil: now + LIFT_GRACE_MS,
        mode: mode || 'full',
        sourceEndsAt,
        reason,
      };
      if (!was) this._logCapLift(account, 'cap lifted', reason);
    } else if (was) {
      this.endCapLift(accountIndex, endWhy, now);
    }
  }

  /** Force-end the lift (claim success/failure, grant gone, resetsLeft 0, cooldown). */
  endCapLift(accountIndex, why = 'lift ended', now = Date.now()) {
    const account = this.accounts[accountIndex];
    if (!account?.capLift?.active) return;
    account.capLift = { ...account.capLift, active: false, endedAt: now };
    this._logCapLift(account, 'cap restored', why);
  }

  _logCapLift(account, verb, why) {
    console.log(`[reset-grant] ${account.name}: ${verb} (${why})`);
    appendEventLog(`[reset-grant] ${account.name}: ${verb} (${why})`);
  }

  /**
   * When a DYNAMIC cap will have risen far enough to stop benching `utilization` on
   * this window — i.e. the instant the ramp crosses it. Null when that never happens
   * before the reset (utilization at/above the ceiling), when the cap is fixed, or
   * when the window position is unknown; the caller then falls back to the reset.
   *
   * Without this the cap's hold is keyed to the window RESET, which is correct for a
   * fixed cap (only a reset unbenches it) and systematically too long for a rising one:
   * util 0.85 on a 0.50-floor weekly with 20h left is routable in 15h, but the oracle
   * would have told the client to wait the full 20h — an over-hold that lands exactly
   * in this feature's own target regime (near reset). Linear in elapsed, so invert it.
   */
  _capUnbenchAt(account, utilization, window = 'wk', now = Date.now()) {
    if (account?.capMode !== 'dynamic' || utilization == null) return null;
    const floor = account.capUtilization;
    const ceiling = account.capCeiling ?? this._cutoffFor(account);
    if (floor == null || floor >= ceiling) return null;
    if (utilization >= ceiling) return null;              // the ramp never reaches it
    if (utilization < floor) return null;                 // not cap-benched at all
    const { resetAt, durationMs } = this._capWindowFields(account, window);
    if (_windowElapsedRatio(resetAt, durationMs, now) == null) return null;
    const rampStart = account.capRampStart ?? this.scheduler.capRampStart;
    if (rampStart >= 1) return null;
    // effective(t) = floor + (ceiling-floor) * (elapsed(t) - rampStart)/(1 - rampStart)
    // solve effective(t) = utilization for elapsed, then convert back to wall clock.
    const neededRamp = (utilization - floor) / (ceiling - floor);
    const neededElapsed = rampStart + neededRamp * (1 - rampStart);
    const at = resetAt - durationMs * (1 - neededElapsed);
    if (!Number.isFinite(at)) return null;
    // Never report a time outside (now, reset]: a crossing already behind us means the
    // account is not actually benched, and one past the reset is the reset's own case.
    if (at <= now) return null;
    // No upper bound needed: at = reset - duration*(1 - neededElapsed), and neededElapsed
    // exceeds 1 only when utilization exceeds the ceiling, which returned null above. A
    // `Math.min(at, resetAt)` here was dead defensive code — a brute-force sweep over
    // span x remaining x utilization found the crossing never once landed past the reset.
    return at;
  }

  /** True when the account's usage cap has it benched on the given window reading. */
  _capped(account, utilization, window = 'wk', now = Date.now()) {
    const cap = this._effectiveCap(account, window, now);
    return cap != null && utilization != null && utilization >= cap;
  }

  /** `peek`: answer from the readings as they stand and clear no expired window (the
   *  screen asks this way, every tick). Without it an expired window is closed here. */
  _isSessionQuotaUnavailable(account, now = Date.now(), peek = false) {
    const q = account.quota;
    if (!peek) {
      this._clearExpiredQuotas(account);
      this.capLiftActive(account, now);   // routing: end a lift that has run out, as before
    }
    const bench = this._sessionBenchThreshold(account, now);

    // Unified 5h quota is immediate availability. Weekly quota is handled
    // separately as long-horizon admission control.
    if (q.unified5h != null && q.unified5h >= bench) return true;

    // Standard quotas (API key accounts)
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      const used = 1 - (q.tokensRemaining / q.tokensLimit);
      if (used >= bench) return true;
    }

    if (q.requestsLimit != null && q.requestsRemaining != null) {
      const used = 1 - (q.requestsRemaining / q.requestsLimit);
      if (used >= bench) return true;
    }

    // Provider (z.ai/Kimi) session quota — the 5h token window. Without this a
    // provider at 95% of its 5h cap reads as fully available.
    if (q.providerSes != null && q.providerSes >= bench) return true;

    return false;
  }

  _isNearQuota(account) {
    // RAW weekly state (not pace): a raw-healthy account with real headroom is
    // never treated as near-quota just because it's burning fast. Pace stays a
    // soft cost in _scoreAccount only.
    return this._isSessionQuotaUnavailable(account)
      || ['reserve', 'critical', 'exhausted'].includes(this._weeklyRawState(account));
  }

  // ── Session rebalancing (issue #1) ────────────────────────────────────────
  // A bound session normally sticks to its account (continuity + Anthropic signed-
  // thinking signature validity). These let it migrate OFF a hot account onto fresh
  // capacity, but only when it's provably safe and clearly worth it.

  /** Per-request safety gate: a request is safe to migrate to a DIFFERENT account
   *  iff its body carries NO signed thinking (replaying a signed thinking block to
   *  another account → non-retryable "invalid signature"). Uses the PER-REQUEST
   *  body signal only — never the session-sticky policy — and fails CLOSED on any
   *  body we couldn't fully scan (non-JSON / parse error → bodyThinkingScanned unset). */
  _migrationSafeForRequest(requestInfo = {}) {
    // A same-PROVIDER migration (GLM→GLM, Kimi→Kimi) is always safe: the thinking
    // format is identical on both sides, so there is no cross-format replay risk.
    // The body-scanning gate below exists for Anthropic cross-account migration
    // (where a signed thinking block replayed to a different account can 400). It
    // was blocking provider rebalancing entirely — a GLM session bound to an account
    // at 92% weekly stayed there forever because bodyThinkingScanned was never set
    // on provider-origin requests (no Anthropic thinking blocks to scan).
    const boundName = this._sessionBinding(requestInfo.sessionKey)?.currentName;
    const boundAcct = boundName ? this.accounts.find(a => a.name === boundName) : null;
    if (boundAcct?.type === 'provider') return true;

    // Fail closed on any body we couldn't fully scan (non-JSON / parse error).
    if (requestInfo.bodyThinkingScanned !== true) return false;
    // An Anthropic-incompatible (provider-pinned) session's only possible cross is
    // GLM↔Kimi, whose mismatched thinking formats risk a reasoning-loop — keep it on
    // its bound provider rather than rebalancing.
    if (this._effectiveIncompatible(requestInfo).incompatible) return false;
    // A signed-thinking request is migration-safe when cross-account thinking
    // migration is enabled: the signature is content/model integrity, not account-
    // bound. The rebalance candidate loop (_shouldRebalanceBoundSession) additionally
    // skips PROVIDER targets for a signed-thinking request, so every migration target
    // stays a Claude account (a signed block isn't shuttled to a provider mid-session).
    // When the flag is off, keep the conservative bar (never migrate signed thinking).
    if (requestInfo.requiresAnthropicThinkingIntegrity === true) {
      return this.scheduler.crossAccountThinkingMigration === true;
    }
    return true;
  }

  /** Flap-stable "hot": burn-PACE reserve/critical/exhausted, or immediate session-
   *  quota pressure (5h cap or an API-key token/request limit via
   *  `_isSessionQuotaUnavailable`).
   *  Pace (not raw level) is the right trigger — it spreads a long/heavy session's
   *  later load onto fresh capacity BEFORE it exhausts one account, while a light or
   *  near-reset session (whose pace stays normal) never triggers → no churn. Does
   *  NOT flip the instant a request migrates (unlike live in-flight, left to the
   *  score loop), so a healthy bound account never ping-pongs. */
  _isBoundAccountHot(account, now = Date.now()) {
    return this._isSessionQuotaUnavailable(account)
      || ['reserve', 'critical', 'exhausted'].includes(this._weeklyPaceState(account))
      // SESSION-window pressure counts too. _isSessionQuotaUnavailable only fires at
      // switchThreshold (0.90), and the weekly bands don't see the 5h window at all —
      // so an account at 82% of a 5h window was "not hot" and every bound session
      // stayed on it while idle accounts sat at 2%. Measured 2026-08-10: Anthropic at
      // Ses 82% / Wk 66% hammered flat-out beside two GLM accounts at 2% and 9%.
      // Uses the SOFT band (0.65), not reserve (0.85): the point is to shed load while
      // there is still headroom, not at the cliff edge. _shouldRebalanceBoundSession
      // still requires a clearly-cheaper, strictly-healthier target, so a hot account
      // with no better alternative keeps its sessions — this only opens the question.
      || this._sessionWindowUsage(account) >= this.scheduler.weeklySoftThreshold
      // PEAK (2026-08-18): a provider inside its peak window is "hot" in the COST
      // sense — staying bound burns at 2x for hours. Peak-only ⇒ inert off-peak
      // (SC2). This only OPENS the question; the rebalance gates still decide.
      || this._peakTier(account, now) > 0;
  }

  /** Fraction of the SESSION (5h) window consumed, across both quota shapes.
   *  Anthropic reports unified5h; a provider reports providerSes. Returns 0 when
   *  unknown — an unreadable window must never make an account look hot. */
  _sessionWindowUsage(account) {
    const q = account?.quota;
    if (!q) return 0;
    const vals = [];
    if (q.unified5h != null) vals.push(clamp01(q.unified5h));
    if (q.providerSes != null) vals.push(clamp01(q.providerSes));
    return vals.length ? Math.max(...vals) : 0;
  }

  /** Decide whether a bound session should leave its (hot) account THIS request.
   *  All gates must hold: thinking-safe + not mid queue-admission + bound is hot +
   *  a genuinely-healthy alternative that is BOTH much cheaper AND a strictly
   *  healthier weekly tier (so concurrency jitter alone can never trigger a move). */
  /** Is this account still in its post-add onboarding window? A freshly-ADDED
   *  account (addedAt set only by addAccount, never on boot) that has served fewer
   *  than WARMUP_REQUESTS within WARMUP_MS. Providers are never "warming" targets. */
  _isWarming(account, now = Date.now()) {
    if (!account || account.type === 'provider') return false;
    if (account.addedAt == null) return false;                 // boot/config account → never warming
    if (account.completedRequests >= WARMUP_REQUESTS) return false; // onboarded → terminates the pull
    return (now - account.addedAt) < WARMUP_MS;
  }

  /** Warmup-pull target: the best (lowest-score) healthy, migration-eligible,
   *  still-WARMING NON-provider account to onboard a freshly-added account WITHOUT a
   *  reload, or null. Returned DIRECTLY (not via the score-loop fallthrough) so the
   *  destination is GUARANTEED non-provider even under 'always' cross-provider policy
   *  — a signed-thinking session can never be shuttled onto a provider here (which
   *  the shared candidate loop, keyed only on _matchesRequest, would not prevent).
   *  Fires only when the bound account is itself established (not warming) AND is
   *  actually carrying recent load — relieving a real carrier onto the fresh account,
   *  never churning fresh↔fresh or re-homing an idle session. */
  _warmupPullTarget(bound, profile, excludedIndexes, requestInfo, now = Date.now()) {
    // Cheapest early-out first: the overwhelmingly common steady state has NO warming
    // account, so bail before the migration-safety / load / fleet-scoring work. This
    // runs on every bound request's selection — keep the no-warming path near-free.
    if (!this.accounts.some(a => this._isWarming(a, now))) return null;
    if (!this._migrationSafeForRequest(requestInfo)) return null;
    if (requestInfo.queueTicket || requestInfo.queueAdmitted) return null;
    if (this._isWarming(bound, now)) return null;
    if (this._loadSummary(bound, this.scheduler.spreadWindowMs, now).weight <= 0) return null;
    const ctx = this._scoringContext();
    let best = null;
    let bestScore = Infinity;
    for (const account of this.accounts) {
      if (account.index === bound.index) continue;
      if (account.type === 'provider') continue;               // GUARANTEED non-provider destination
      if (excludedIndexes.has(account.index)) continue;
      if (!this._isWarming(account, now)) continue;
      if (!this._matchesRequest(account, profile, requestInfo)) continue;
      // Genuinely-healthy target only (same bar as the hot-rebalance candidate scan).
      if (!this._isAvailable(account, { allowWeeklyReserve: false, allowWeeklyCritical: false, model: this._availabilityModel(account, requestInfo), now })) continue;
      const score = this._scoreAccount(account, requestInfo, ctx);
      if (score < bestScore) {
        bestScore = score;
        best = account;
      }
    }
    return best;
  }

  _shouldRebalanceBoundSession(bound, profile, excludedIndexes, requestInfo, scoringCtx, now = Date.now()) {
    if (!this._migrationSafeForRequest(requestInfo)) return false;
    if (requestInfo.queueTicket || requestInfo.queueAdmitted) return false;
    if (!this._isBoundAccountHot(bound, now)) return false;

    const boundScore = this._scoreAccount(bound, requestInfo, scoringCtx);
    // Tier guard on the SAME axis as the trigger (pace, not raw). If the trigger is
    // pace but the tier guard is raw, a pace-hot fast-burner whose RAW tier is still
    // `normal` can never find a strictly-healthier raw tier → migration never fires
    // for the exact account this is meant to relieve. Match the axes.
    const boundTier = WEEKLY_TIER[this._weeklyPaceState(bound)] ?? 0;

    let bestScore = Infinity;
    let bestTier = Infinity;
    for (const account of this.accounts) {
      if (account.index === bound.index) continue;
      if (excludedIndexes.has(account.index)) continue;
      // Keep a signed-thinking session's live migration on Claude accounts only —
      // don't shuttle an Anthropic-signed block onto a provider mid-session even
      // though _isRequestCompatible now allows providers for thinking under policy.
      // LOAD-BEARING for the absolute-near-cap `return true` below: it's what
      // guarantees that path only fires with a CLAUDE target present (a signed
      // session with no healthy Claude alt → bestScore stays Infinity → return
      // false → stays on its Claude account, never re-homed to a provider). Do not
      // remove assuming the fall-through protects signed thinking — it does not.
      if (requestInfo.requiresAnthropicThinkingIntegrity === true && account.type === 'provider') continue;
      if (!this._matchesRequest(account, profile, requestInfo)) continue;
      // PEAK (2026-08-18): never migrate ONTO a peak-suppressed account — the move
      // would immediately be a 2x-burn destination. Peak-only ⇒ inert off-peak.
      if (this._peakTier(account, now) > 0) continue;
      // Genuinely-healthy alternatives only (normal/soft/unknown weekly + model headroom).
      if (!this._isAvailable(account, { allowWeeklyReserve: false, allowWeeklyCritical: false, model: this._availabilityModel(account, requestInfo), now })) continue;
      const score = this._scoreAccount(account, requestInfo, scoringCtx);
      if (score < bestScore) {
        bestScore = score;
        bestTier = WEEKLY_TIER[this._weeklyPaceState(account)] ?? 0;
      }
    }
    if (!Number.isFinite(bestScore)) return false; // no RAW-healthy alternative → don't move (no stranding)

    // Absolute near-cap: the bound account is genuinely low on weekly headroom
    // (RAW reserve+, not merely burning fast). Every candidate the loop kept is RAW
    // normal/soft, so this is a STRICT absolute-headroom improvement and flap-stable
    // (a reserve account can never be a target → no bounce-back). Skip the
    // concurrency-relief margin: it's calibrated for moving off a LOADED account and
    // is UNSATISFIABLE for an idle near-cap one — an idle boundScore ≈ the ~2
    // concurrency floor, so boundScore*0.5 ≈ 1 sits below every account's minimum
    // score, pinning the session to the near-exhausted account. Preserving the thin
    // remaining weekly headroom dominates concurrency spread; the per-request
    // candidate loop lands on the least-loaded healthy account, spreading the move.
    if ((WEEKLY_TIER[this._weeklyRawState(bound)] ?? 0) >= WEEKLY_TIER.reserve) return true;

    // Same absolute escape for the SESSION window. The tier test below compares WEEKLY
    // tiers, so a bound account burning down its 5h window can never satisfy it while
    // its weekly is merely soft — which is exactly how an account at Ses 82% kept every
    // session while idle accounts sat at 2%. Requires a MATERIALLY cheaper target so
    // this can't churn between two similarly-loaded accounts.
    // No score margin here, for the reason the weekly escape documents directly above:
    // boundScore*0.5 on an IDLE near-cap account sits below every candidate's minimum
    // score, so the margin is unsatisfiable and pins the session to the account it is
    // meant to relieve. The candidate loop has already kept only RAW-healthy targets,
    // and preserving the last of a 5h window beats concurrency spread.
    if (this._sessionWindowUsage(bound) >= this.scheduler.weeklyReserveThreshold) return true;

    // PEAK (2026-08-18) — absolute escape. The score margins below are calibrated for
    // LOAD relief and are UNSATISFIABLE for a healthy peak account: peak tier 1/2 with
    // weekly pace `normal` means bestTier < boundTier can never hold, so without this
    // escape the exact sessions causing the 2x spend would never move. Flap-stable:
    // clause (b) guarantees every candidate is non-peak, and within the window nothing
    // pulls the session back. Peak-only ⇒ inert off-peak (SC2).
    if (this._peakTier(bound, now) > 0) return true;

    // Otherwise the trigger was PACE-only on a RAW-healthy account — a fast-burner
    // that still has real absolute headroom (RAW soft but pace reserve/critical,
    // e.g. 79% used resetting in ~3.5d). Keep the conservative gate so it isn't
    // churned off an account that's genuinely fine: move only for a clearly-cheaper,
    // strictly-healthier-pace-tier target. (A RAW-soft/pace-normal fast-burner with
    // lots of headroom never even reaches here — _isBoundAccountHot gates it out.)
    return bestScore <= boundScore * REBALANCE_SCORE_MARGIN
      && (boundScore - bestScore) >= REBALANCE_MIN_ABS_GAP
      && bestTier < boundTier;
  }

  _retryInfo(account, model = null, now = Date.now()) {
    const q = account.quota || {};

    // TERMINAL (non-recoverable) states FIRST — before any weekly/short-term
    // bucket. An auth-dead / disabled / exhausted-status account is NOT
    // recoverable-by-definition: it must error-fast (retryAt:null, no weeklyCritical
    // tag → Infinity → 429), and a stale critical/exhausted QUOTA reading must never
    // shadow that into a finite hold that spins the session for up to 7 days.
    if (!account.enabled) return { cause: 'disabled', retryAt: null, queueable: false };
    if (account.status === 'error') return { cause: 'error', retryAt: null, queueable: false };
    if (account.status === 'exhausted') return { cause: 'exhausted', retryAt: null, queueable: false };

    // Per-model weekly cap for THIS request's model: a hard block until the scoped
    // weekly reset (days), exactly like weekly_exhausted but scoped to one model —
    // reuse that cause so the oracle's weekly-reset branches hold on the scoped
    // reset consistently (agreeing with _isAvailable's model gate above; the oracle
    // still returns available:true off any SIBLING account with model headroom).
    const scoped = model ? this._scopedExhausted(account, model) : null;
    if (scoped?.session) return { cause: 'session_limit', retryAt: scoped.resetAt, queueable: Boolean(scoped.resetAt), modelScoped: true };
    if (scoped) return { cause: 'weekly_exhausted', retryAt: scoped.resetAt, queueable: false, modelScoped: true };

    // RAW weekly state, so the retry oracle agrees with _isAvailable's raw gate.
    // (Pace must NOT classify a raw-healthy account as weekly_critical here, or
    // the queue keys on a far-future reset instead of the account's real
    // short-term availability — the session-kill bug.)
    const weeklyState = this._weeklyRawState(account);

    // Short-term blockers (rate-limit / cooldown / upstream / 5h session cap /
    // token-request-provider limits) clear on their OWN schedule — usually FAR
    // sooner than a 7d weekly reset. Compute them up front so a weekly-critical
    // account reports its REAL near-term recovery, not the distant weekly reset.
    const shortTerm = this._shortTermRetry(account, now, q);

    // PEAK HARD BAR (peakCap 0.0) — barred until a KNOWN wall-clock time, so the oracle
    // must hold FINITE. Placement is pinned: AFTER the terminal checks above, BEFORE
    // the weekly branches. A LATE placement falls through to the terminal
    // `{cause:'unavailable'}` return, contributes to NO recovery bucket, collapses
    // nextRetryForRequest to Infinity, and server.js error-fasts — a session KILL at
    // 06:00 UTC. Precedence: weekly_exhausted (below) outranks peak when the weekly
    // reset dominates; here the max() merge with shortTerm means BOTH must clear.
    if (this._peakHardBarred(account, now)) {
      const { endsAt } = this._peakStateFor(accountFamily(account), now);
      // Only a weekly reset that is ACTUALLY BLOCKING may dominate. providerWkReset is
      // set on every successfully-PROBED provider account — i.e. the steady state, not
      // an exceptional one — so reading it unconditionally made a HEALTHY account at 5%
      // weekly report a 72h "weekly_exhausted" hold instead of the real 3h peak hold.
      // That is the multi-day-hang class this branch exists to prevent, inverted.
      // (Caught by red-team probe 2026-08-18; the D5b control passed only because its
      // fixture left quota={}, a state a probed account is never in.)
      const weeklyBlocked = weeklyState === 'exhausted';
      const weeklyReset = weeklyBlocked ? (q.providerWkReset || q.unified7dReset || 0) : 0;
      // CAUSE follows the DOMINANT blocker, not merely the branch we are in. A
      // peak-barred account that is ALSO weekly-exhausted clears in DAYS, not at the
      // window end — labelling that `peak_window` would tell the user "peak ends in
      // 3h" while the real wait is 3 days (the misleading-message class this codebase
      // has been bitten by before). The TIME was always right via the max-merge; this
      // makes the LABEL agree with it.
      const retryAt = Math.max(endsAt || 0, shortTerm?.retryAt || 0, weeklyReset);
      const weeklyDominates = weeklyReset > 0 && weeklyReset >= (endsAt || 0);
      return {
        cause: weeklyDominates ? 'weekly_exhausted' : 'peak_window',
        retryAt,
        queueable: true,
      };
    }
    if (weeklyState === 'exhausted' || weeklyState === 'capped') {
      // Hard block: only a weekly reset unblocks it — a sooner short-term clear
      // does not help — so key the hold on the weekly reset. 'capped' (usage cap)
      // shares this arm: the cap's recovery time IS the window reset.
      //
      // Read the PROVIDER reset too. `unified7dReset` is an Anthropic-only field;
      // a GLM/Kimi account stores its weekly reset in `providerWkReset`
      // (applyProviderUsage). Reading only the Anthropic field returned retryAt:null
      // for every weekly-exhausted PROVIDER, which lands on `weeklyUnknownReset` in
      // nextRetryForRequest → retryAfterMs: Infinity → server.js error-fasts → the
      // live session is KILLED, despite the real reset time being known all along.
      // Reproduced 2026-08-18 with providerWk=0.9995 + a known providerWkReset.
      // A DYNAMIC cap unbenches on its own ramp, BEFORE the reset — so hold until the
      // crossing, not the window end. `weeklyState === 'capped'` is the only case where
      // that applies; a genuinely exhausted account still waits for the reset.
      const wkReset = q.unified7dReset || q.providerWkReset || null;
      const wkUtil = account.type === 'provider' ? q.providerWk : q.unified7d;
      const capCrossing = weeklyState === 'capped'
        ? this._capUnbenchAt(account, wkUtil, 'wk', now)
        : null;
      return {
        cause: 'weekly_exhausted',
        retryAt: capCrossing ?? wkReset,
        queueable: false,
      };
    }

    if (weeklyState === 'critical') {
      // Last-resort USABLE: the account becomes selectable (as last resort) the
      // moment its short-term blocker clears — NOT at the far weekly reset. So
      // report the SOONER real blocker (the 5h cap / rate-limit), not unified7dReset.
      // Tag weeklyCritical so the oracle ALWAYS holds (finite) on it: a critical
      // account is recoverable by definition and must never collapse to an
      // Infinity session-kill, even when no reset time is known.
      if (shortTerm) return { ...shortTerm, weeklyCritical: true };
      // No short-term blocker → the only thing keeping it out of the last-resort
      // pool is a TRANSIENT cap (in-flight/concurrency, admission pause), which
      // clears in seconds when a sibling completes — NOT the 7d weekly reset. Hold
      // a bounded re-poll (retryAt:null → BOUNDED_REPOLL_HOLD_MS), never the far
      // weekly reset, so a non-stream request isn't error-fasted for ~7d.
      return { cause: 'weekly_critical', retryAt: null, queueable: false, weeklyCritical: true };
    }

    // Healthy / soft / reserve weekly: the ordinary short-term blocker, if any.
    if (shortTerm) return shortTerm;

    // Otherwise-healthy but at the in-flight / global concurrency cap — a TRANSIENT,
    // self-clearing block (a sibling completing frees a slot in seconds). HOLD a
    // bounded re-poll rather than error-fasting (Infinity): the symmetric case to a
    // concurrency-capped weekly-critical account, which already holds finite above.
    const capFull = this._capFull(account, now);
    if (account.inFlight >= this.scheduler.safetyMaxActivePerAccount
        || capFull
        || this.getGlobalInFlight() >= this.scheduler.safetyMaxGlobalActive) {
      // Held only by the account's learned limit (not the safety or global ceilings)?
      const providerCapOnly = capFull
        && account.inFlight < this.scheduler.safetyMaxActivePerAccount
        && this.getGlobalInFlight() < this.scheduler.safetyMaxGlobalActive;
      return { cause: 'concurrency_cap', retryAt: null, queueable: false, transientCap: true, providerCapOnly };
    }

    return { cause: 'unavailable', retryAt: null, queueable: false };
  }

  /**
   * Why is every Claude account unavailable RIGHT NOW? Counts the per-account causes
   * the retry oracle already computes, so the 429 can name the real one.
   *
   * "All N accounts are at their limit" was wrong whenever the true cause was a short
   * NETWORK cooldown (5s each, applied on a connection drop): the user reads a quota
   * problem, waits, and considers adding accounts — when the fleet is actually fine and
   * recovers in seconds. Returns { total, quota, transient, network, dominant }.
   */
  unavailabilityCensus(model = null) {
    const QUOTA = new Set(['exhausted', 'weekly_exhausted', 'session_limit', 'token_limit', 'request_limit', 'rate_limited']);
    const TRANSIENT = new Set(['cooldown', 'upstream_failure', 'concurrency_cap', 'weekly_critical']);
    const c = { total: 0, quota: 0, transient: 0, network: 0, disabled: 0, error: 0, other: 0 };
    for (const a of this.accounts) {
      if (a.type === 'provider') continue;
      // DISABLED accounts are out of the serving pool — counting them in `total`
      // made the 429 say "all 9 Claude accounts are momentarily busy" when ONE
      // enabled account was reconnecting and EIGHT were disabled with dead tokens
      // (reported 2026-08-13). The user reads 9-busy as fleet saturation; the
      // truth is 1-busy + 8-off. Track them for the message, exclude from cause math.
      if (a.enabled === false) { c.disabled++; continue; }
      c.total++;
      const cause = this._retryInfo(a, model)?.cause || 'unavailable';
      if (cause === 'error') c.error++;
      else if (QUOTA.has(cause)) c.quota++;
      else if (TRANSIENT.has(cause)) {
        c.transient++;
        // A cooldown whose window matches the NETWORK cooldown is a connectivity blip,
        // not congestion — the distinction the user's report was about.
        if (cause === 'cooldown' && a.cooldownUntil
          && (a.cooldownUntil - Date.now()) <= this.scheduler.networkCooldownMs) c.network++;
      } else c.other++;
    }
    const eligible = c.total - c.error;
    c.dominant = eligible <= 0 ? 'none'
      : c.quota >= Math.max(1, Math.ceil(eligible / 2)) ? 'quota'
        : c.transient > 0 ? 'transient' : 'other';
    return c;
  }

  // The soonest active short-term (non-weekly) blocker for an account, or null if
  // none is active. Ordered most-specific-first; each entry is a {cause, retryAt,
  // queueable} the retry oracle can hold on. Kept separate from the weekly state
  // so weekly-critical accounts surface their real near-term recovery time.
  _shortTermRetry(account, now, q) {
    // USAGE CAP: the oracle reads the SAME per-account bench threshold as
    // _isSessionQuotaUnavailable (_sessionBenchThreshold) — a capped account benched
    // at 50% MUST report a finite retryAt here or a live session holding on it gets
    // error-fasted instead of waiting out the window (red-team blocker 2).
    const bench = this._sessionBenchThreshold(account, now);
    if (account.status === 'throttled' && account.rateLimitedUntil && now < account.rateLimitedUntil) {
      return { cause: 'rate_limited', retryAt: account.rateLimitedUntil, queueable: true };
    }

    if (account.cooldownUntil && now < account.cooldownUntil) {
      return { cause: 'cooldown', retryAt: account.cooldownUntil, queueable: true };
    }

    if (account.provisionalUpstreamUntil && now < account.provisionalUpstreamUntil) {
      return { cause: 'upstream_failure', retryAt: account.provisionalUpstreamUntil, queueable: true };
    }

    if (q.unified5h != null && q.unified5h >= bench) {
      // DYNAMIC CAP twin of the weekly arm's _capUnbenchAt: a rising session cap
      // unbenches at its own ramp crossing, often hours before the 5h reset. Without
      // this, util 0.55 over a floor 0.50 that has just rolled tells the client to wait
      // ~5h when the cap releases it at ~2.8h (architect finding 2026-09-24).
      // The crossing counts only while the cap can unbench BELOW the pause point: an
      // account's own pause point under the cutoff would otherwise be told to retry when
      // the cap releases it, though its own point still benches it until the reset.
      const crossing = q.unified5h < this._pausePointFor(account) ? this._capUnbenchAt(account, q.unified5h, 'ses', now) : null;
      const retryAt = crossing ?? (q.unified5hReset || null);
      return { cause: 'session_limit', retryAt, queueable: Boolean(retryAt) };
    }

    if (q.tokensLimit != null && q.tokensRemaining != null && q.tokensLimit > 0) {
      const used = 1 - q.tokensRemaining / q.tokensLimit;
      if (used >= bench) {
        const retryAt = q.resetsAt ? new Date(q.resetsAt).getTime() : null;
        return { cause: 'token_limit', retryAt, queueable: Boolean(retryAt) };
      }
    }

    if (q.requestsLimit != null && q.requestsRemaining != null && q.requestsLimit > 0) {
      const used = 1 - q.requestsRemaining / q.requestsLimit;
      if (used >= bench) {
        const retryAt = q.resetsAt ? new Date(q.resetsAt).getTime() : null;
        return { cause: 'request_limit', retryAt, queueable: Boolean(retryAt) };
      }
    }

    if (q.genericLimit != null && q.genericRemaining != null && q.genericRemaining <= 0) {
      return { cause: 'provider_limit', retryAt: q.genericReset || null, queueable: Boolean(q.genericReset) };
    }

    return null;
  }

  // `now` is the injected clock for every time-varying predicate on the selection
  // path (peak tier, sticky escape). Defaults to the real clock; tests pass it.
  _selectNext(requestInfo = {}, excludedIndexes = new Set(), now = Date.now(), placement = null) {
    return this._withMoves(requestInfo, excludedIndexes, now, () => this._selectNextWithPolicy(requestInfo, excludedIndexes, now, placement));
  }

  _selectNextWithPolicy(requestInfo, excludedIndexes, now, placement) {
    // Adaptive least-loaded balancing: spread requests across every healthy
    // account immediately, and let live load, quota pressure, and recent errors
    // push traffic away from weaker accounts.
    let best = null;
    let bestScore = Infinity;
    let bestPriority = Infinity;
    const profile = requestInfo.profile || 'claude';
    const scoringCtx = this._scoringContext();
    requestInfo._limitTrialPick = null;   // set only by the trial pass below, read once by acquireAccount
    // Per-person link protocol: which accounts a negotiated pin may use on THIS selection
    // (null = a plain pin, today's behaviour; always null with the switch off).
    if (requestInfo.pinEligible) requestInfo.pinSetActive = this._linkPinSet(requestInfo, excludedIndexes, now);
    if (requestInfo._ppChoice) requestInfo._ppChoice = null;
    // A pin's refusal evidence describes THIS selection only, never an earlier scan — for a
    // NEGOTIATED pin (per-person link protocol), whose set is re-derived here. A plain pin keeps
    // the evidence of its first scan, as v1.24.136 did: a later selection that finds nothing to
    // refuse must not turn a recorded "busy" into "unavailable".
    if (requestInfo.pinEligible) {
      requestInfo.pinRefusedBusy = false;
      requestInfo.pinRefusal = null;
    }
    // Why the pick was made: a forced retry pin or the operator's preferred account is sent
    // to a linked pool as that one row (linkEligibleNames), never as a balancing choice.
    requestInfo._linkPickForced = false;

    // Fail-safe retry pin: steer this request's remaining retry/queue chain onto a
    // specific account (the pre-migration issuer, after a cross-account thinking
    // replay was rejected). Honored ahead of everything else, but FALLS THROUGH to
    // normal selection whenever that account is excluded/unavailable — a down issuer
    // never strands the request (the retry then re-migrates and terminates via
    // excludedIndexes + maxAttempts). See the thinking-signature fail-safe in server.js.
    if (requestInfo.pinnedAccountName) {
      const pinned = this.accounts.find(a => a.name === requestInfo.pinnedAccountName);
      if (pinned && !excludedIndexes.has(pinned.index)
        && this._matchesRequest(pinned, profile, requestInfo)
        && this._isAvailable(pinned, { allowWeeklyReserve: true, allowWeeklyCritical: true, model: this._availabilityModel(pinned, requestInfo), now })) {
        this.currentIndex = pinned.index;
        requestInfo._linkPickForced = true;
        return pinned;
      }
    }

    this.expirePin(now);
    const preferred = this._preferredAccount(profile, excludedIndexes, requestInfo);
    if (preferred) {
      const preferredPasses = [
        { allowWeeklyReserve: true, allowWeeklyCritical: false },
        { allowWeeklyReserve: true, allowWeeklyCritical: true },
      ];
      if (preferredPasses.some(options => this._isAvailable(preferred, { ...options, model: this._availabilityModel(preferred, requestInfo), now }))) {
        this.currentIndex = preferred.index;
        requestInfo._linkPickForced = true;
        return preferred;
      }
    }
    // Session binding only applies in 'sticky' mode. Every other mode scores each
    // request — so 20 sessions that started on one account do NOT keep hammering it
    // while others idle — but with a bounded cache-affinity discount for the
    // conversation's last account (_cacheAffinity, owner 2026-11-08). Warmup-pull still works under the non-sticky modes because it keys on
    // `_isWarming`, not on a binding.
    const isStickyMode = this.scheduler.routingMode === 'sticky';
    const terminalBound = isStickyMode
      ? this._boundAccount(requestInfo.sessionKey, profile, excludedIndexes, requestInfo, now)
      : null;
    const beside = isStickyMode && requestInfo.sessionKey && this._warmElsewhere(terminalBound, profile, excludedIndexes, requestInfo, now);
    // acquireAccount: this turn does not re-home the terminal, nor does a retry of it elsewhere.
    requestInfo._besideBinding = beside?.name ?? requestInfo._besideBinding ?? null;
    const bound = beside || terminalBound;
    // A chat leaving an account it is warm on is compared without the local/cloud place.
    const leavingWarm = Boolean(bound) && this._servedRecentlyOn(bound, requestInfo);
    // PER-PERSON (sticky): the binding is not accepted when the per-person step would place
    // this turn elsewhere (a new chat with own/unassigned room; a borrowed chat's one return).
    const stickyPpCtx = bound ? this._perPersonSelectContext(requestInfo, now) : null;
    if (bound && !this._perPersonLeavesBound(stickyPpCtx, requestInfo, bound, excludedIndexes, now)) {
      // Warmup-pull: onboard a freshly-ADDED account (added mid-session, no reload)
      // by DIRECTLY re-homing this migration-safe session onto the warming account,
      // before the sticky "stay bound" return. Directed (not via the score loop) so
      // the destination is guaranteed non-provider. Bounded + self-terminating via
      // _isWarming; each session re-homes at most once → no flap. Skipped for a
      // preferred/pinned request (handled above) and any non-migration-safe request.
      const warmupTarget = this._warmupPullTarget(
        bound, profile, excludedIndexes, requestInfo, scoringCtx?.now,
      );
      if (warmupTarget) {
        this.currentIndex = warmupTarget.index;
        return warmupTarget;   // _bindSession re-homes the session on acquire
      }
      if (!this._hasHigherPriorityAvailable(bound, profile, excludedIndexes, requestInfo)
        && !this._shouldRebalanceBoundSession(bound, profile, excludedIndexes, requestInfo, scoringCtx, now)) {
        return bound;
      }
    }
    // Else fall through to the candidate score loop, which re-homes the session
    // onto the best healthy account via _bindSession on acquire.

    // Two-pass ladder for BOTH bound and unbound sessions. Pass 1 admits healthy AND
    // reserve accounts together; the reserve accounts carry _reserveCost so a healthy
    // account is preferred whenever one is comparably loaded — but a reserve account
    // CAN outrank a badly-slammed healthy one (its capPenalty is unbounded), which is
    // intended load-spread, not a regression. Pass 2 adds critical only when pass 1 is
    // empty (the untouched hard fallback). A bound session reaches this loop only once
    // we've decided to LEAVE its account (the sticky "stay put" path returns above); it
    // may now re-home onto a lightly-loaded reserve account rather than a slammed
    // healthy one — deliberate, since the whole point is to USE reserve accounts.
    const weeklyPasses = [
      { allowWeeklyReserve: true, allowWeeklyCritical: false },
      { allowWeeklyReserve: true, allowWeeklyCritical: true },
    ];

    const bestUnlockMap = new Map();
    const home = this._returnHome(requestInfo, now);
    const warmHolder = this._claudeWarmHolder(requestInfo);
    // PER-PERSON ROUTING: null with the switch off or for an unattributed caller — then
    // nothing below differs from the code before it existed.
    const ppCtx = this._perPersonSelectContext(requestInfo, now);
    for (const weeklyOptions of weeklyPasses) {
      if (placement) placement.candidates.length = 0;
      const ppCands = ppCtx ? [] : null;
      const orderCands = this.scheduler.orderedChoice ? [] : null;
      best = null;
      bestScore = Infinity;
      bestPriority = Infinity;
      let homeCand = null;   // the home account as a candidate THIS pass, scored as holder
      let holdCand = null;   // the warm Claude holder as a candidate THIS pass (CLAUDE WARM HOLD)
      let coolBest = null;   // best soft-cooled account (review r2 A): used only if nothing else fits
      let heldBest = null;   // best account holding this chat's live cache (its own, or a GLM sibling)
      let rival = null;      // best other account with the local/cloud place left out

      for (let i = 0; i < this.accounts.length; i++) {
        const idx = (this.nextIndex + i) % this.accounts.length;
        const account = this.accounts[idx];
        if (excludedIndexes.has(account.index)) continue;
        if (!this._matchesRequest(account, profile, requestInfo)) continue;
        // Situational critical unlock: computed per-account per-request (pressure
        // memoized by requestInfo). pass 2 keeps its unconditional fallback.
        const critUnlock = weeklyOptions.allowWeeklyCritical
          ? null
          : this._criticalUnlock(account, requestInfo, excludedIndexes, null, now);
        if (!this._isAvailable(account, { ...weeklyOptions, allowWeeklyCritical: weeklyOptions.allowWeeklyCritical || !!critUnlock, model: this._availabilityModel(account, requestInfo), now })) continue;

        const priority = this._effectivePriority(account, requestInfo, now);
        const score = this._scoreAccount(account, requestInfo, scoringCtx, critUnlock);
        if (home && account.name === home.name) {
          homeCand = { account, priority, critUnlock,
            score: this._scoreAccount(account, requestInfo, scoringCtx, critUnlock, home.name) };
        }
        // Captured only here, past every availability gate of this pass: an unavailable
        // holder (cooldown, 429, exclusion, in-flight cap, weekly bench) is never held.
        if (warmHolder && account.name === warmHolder) holdCand = { account, priority, score, critUnlock };
        // REQUEST-SCOPED SOFT COOLDOWN (review r2 A): after a request-scoped first-byte
        // timeout the account is deprioritised for NEW placements only — a cold pick
        // takes it last. A conversation it HOLDS (_holdsRequest) is not touched:
        // evicting those is exactly what a request-scoped fault must never do.
        // A provider row that is already carrying its pin-busy depth takes NEW placements
        // last (soft-cooled: deprioritised, never benched). Waiters on a reopened row poll
        // on their own ticks and all saw it free in the same instant, and nothing limited a
        // row that had not refused yet; this keeps the depth bounded before the first refusal.
        if ((this._softCooling(account, now) || this._pinBusyForNew(account, now)
          || this._localRowDeep(account)) && !this._holdsRequest(account, requestInfo)) {
          if (!coolBest || priority < coolBest.priority || (priority === coolBest.priority && score < coolBest.score)) {
            coolBest = { account, priority, score, critUnlock };
          }
          continue;
        }
        if (placement) placement.candidates.push({ account, priority, score });
        if (ppCands) ppCands.push({ account, priority, score, critUnlock });
        if (orderCands) orderCands.push({ account, priority, score, critUnlock });
        if (this._holdsLiveCache(account, requestInfo, critUnlock)) {
          if (!heldBest || priority < heldBest.priority || (priority === heldBest.priority && score < heldBest.score)) {
            heldBest = { account, priority, score, critUnlock };
          }
          continue;
        }
        const placeless = this._effectivePriority(account, requestInfo, now, true);
        if (!rival || placeless < rival.placeless || (placeless === rival.placeless && score < rival.score)) {
          rival = { account, priority, score, critUnlock, placeless };
        }
        if (priority < bestPriority || (priority === bestPriority && score < bestScore)) {
          bestPriority = priority;
          bestScore = score;
          best = account;
          if (critUnlock) bestUnlockMap.set(account.name, critUnlock); else bestUnlockMap.delete(account.name);
        }
      }

      // THE ORDER PLACES NEW CHATS: an account that holds this chat's cache competes with the
      // best other account on score, wherever the order puts it, so a chat under way is not
      // pulled to an account higher on the list each time one frees up (every such move
      // re-writes the whole chat). The local/cloud place is left out of this comparison, so a
      // busy local holder still gives its chat to an idle cloud account of the same provider.
      // A provider in its peak hours still gives way.
      const warmPick = heldBest && (!rival || this._effectivePriority(heldBest.account, requestInfo, now, true) < rival.placeless
        || (heldBest.score < rival.score && this._peakTier(heldBest.account, now) <= this._peakTier(rival.account, now)))
        ? heldBest : (heldBest || leavingWarm ? rival : null);
      if (warmPick) {
        best = warmPick.account; bestPriority = warmPick.priority; bestScore = warmPick.score;
        if (warmPick.critUnlock) bestUnlockMap.set(best.name, warmPick.critUnlock); else bestUnlockMap.delete(best.name);
      }
      // For the two holds below: their account against the pick, whichever place each is in.
      const notBehindPick = (account) => this._effectivePriority(account, requestInfo, now, true) <= this._effectivePriority(best, requestInfo, now, true);

      // Deprioritised, never benched: with no other candidate, the soft-cooled one serves.
      if (!best && coolBest) {
        best = coolBest.account;
        bestPriority = coolBest.priority;
        bestScore = coolBest.score;
        if (coolBest.critUnlock) bestUnlockMap.set(best.name, coolBest.critUnlock); else bestUnlockMap.delete(best.name);
      }

      // RETURN HOME: only once this pass already picked a Claude account — a provider
      // pick is never touched, so this never pulls a conversation off GLM sooner. Home
      // wins when it is a candidate here, in the same priority tier, and its score AS
      // HOLDER (release gates, zeroed steering, anti-dogpile cap) beats the pick.
      let homeNote = null;
      let homeSwitched = false;
      const pickedBeforeHome = best;
      if (best && home && isClaudeAccount(best)) {
        if (best.name === home.name) {
          homeNote = `home=${home.name}:returned`;
        } else if (home.stale) {
          homeNote = `home=${home.name}:skipped(stale-${Math.round(home.ageMs / 60_000)}m)`;
        } else if (homeCand && notBehindPick(homeCand.account) && homeCand.score < bestScore) {
          // A soft-cooled HOME is skipped from the best-pick above but
          // still recorded in homeCand — home at equal-or-better priority wins even then
          // (review r3 R3-5: soft-cooldown must never override return-home).
          best = homeCand.account;
          homeSwitched = true;
          if (homeCand.critUnlock) bestUnlockMap.set(best.name, homeCand.critUnlock); else bestUnlockMap.delete(best.name);
          homeNote = `home=${home.name}:returned`;
        } else if (homeCand && this._softCooling(homeCand.account, now)) {
          // R3-5: a soft-cooled home that did NOT win as holder: name the soft cooldown
          // (it kept home out of the best-pick) instead of an `outscored:` line computed
          // as if home had competed there.
          homeNote = `home=${home.name}:skipped(soft-cooled;${!notBehindPick(homeCand.account) ? 'priority-tier' : `holder-score ${homeCand.score.toFixed(1)}>=pick ${bestScore.toFixed(1)}`})`;
        } else {
          let why = 'unknown';
          try { why = this._moveReason(home.name, best, requestInfo, excludedIndexes, scoringCtx, weeklyOptions, bestUnlockMap.get(best.name) || null, now, true); } catch (e) { why = `error:${e.message}`; }
          homeNote = `home=${home.name}:skipped(${why})`;
        }
        if (best.name === home.name) requestInfo.returnedHome = { name: home.name, switched: homeSwitched };
      }

      // CLAUDE WARM HOLD (owner 2026-11-18): the warm Claude holder keeps the conversation
      // against another CLAUDE pick, whatever the score — a move only re-writes the prefix
      // on the new account. Not when the hold has let go (_affinityRelease), the holder sits
      // in a worse priority tier, the pick is a provider row (cross-family is untouched),
      // or return-home just chose home (that block owns the detour return).
      const holdMaxInFlight = !holdCand ? Infinity : this._warmHoldMaxInFlight(holdCand.account, holdCand.critUnlock);
      const holdInFlightNow = holdCand ? (holdCand.account.inFlight || 0) + 1 : 0;   // this turn included
      requestInfo.warmHoldCeiling = null;   // stale from an earlier pass of this request
      const holdUnderCeiling = holdInFlightNow <= holdMaxInFlight;
      if (best && holdCand && best !== holdCand.account
        && isClaudeAccount(holdCand.account) && isClaudeAccount(best)
        && !(home && best.name === home.name)
        && notBehindPick(holdCand.account)
        // DEPTH CEILING (red team F1): the hold never stacks a holder past a ceiling —
        // "regardless of score", not "regardless of depth". The ceiling counts in-flight
        // REQUESTS (this pool's own leases, this turn included), not conversation size:
        // latency follows the number of requests in flight. Past it the conversation moves.
        && !this._affinityRelease(holdCand.account, holdCand.critUnlock)
        && (holdUnderCeiling || (requestInfo.warmHoldCeiling = { holder: holdCand.account.name, n: holdInFlightNow, m: holdMaxInFlight }, false))) {
        const outscoredBy = best;
        best = holdCand.account;
        bestPriority = holdCand.priority;
        bestScore = holdCand.score;
        if (holdCand.critUnlock) bestUnlockMap.set(best.name, holdCand.critUnlock); else bestUnlockMap.delete(best.name);
        const hkey = this._affinityKey(requestInfo);
        if (hkey && this.conversationWarmHoldLogged.get(hkey) !== best.name) {
          lruSet(this.conversationWarmHoldLogged, hkey, best.name);
          console.log(`[Maxpool] warm-hold=${best.name}:kept(pick ${outscoredBy.name} depth=${best.activeWeight}/${outscoredBy.activeWeight} inflight=${holdInFlightNow}/${holdMaxInFlight}) (${requestInfo.bodyBytes ?? '?'}B)`);
        }
      }

      // The warm hold let go of its holder (depth ceiling or a release gate): the order step
      // must not put the chat straight back on it.
      const holdDeclined = Boolean(holdCand && best !== holdCand.account
        && (requestInfo.warmHoldCeiling || this._affinityRelease(holdCand.account, holdCand.critUnlock)));
      const swapTo = (cand, why) => {
        best = cand.account; bestPriority = cand.priority; bestScore = cand.score;
        if (cand.critUnlock) bestUnlockMap.set(best.name, cand.critUnlock); else bestUnlockMap.delete(best.name);
        if (requestInfo.returnedHome && requestInfo.returnedHome.name !== best.name) requestInfo.returnedHome = null;
        requestInfo._moveWhy = why;
      };
      // ORDER OF CHOICE (design 5, scheduler.orderedChoice — off by default): inside the chat's
      // OWN provider, its current account and then this person's own accounts outrank the
      // provider order. Across providers the table and the mode decide, as without the switch,
      // so a chat that moved under Anytime is not held on the other provider.
      if (orderCands && this.scheduler.orderedChoice && best && !(home && requestInfo.returnedHome)) {
        const origin = this._chatProvider(requestInfo);
        const key = this._affinityKey(requestInfo);
        const heldName = key ? this.conversationLastAccount.get(key) : null;
        const rank = (a) => {
          if (accountFamily(a) !== origin) return null;
          if (a.name === heldName) {
            if (this.identityHealth?.degraded || !requestInfo.affinityKey) return null;
            return holdDeclined && holdCand?.account?.name === a.name ? null : 0;
          }
          if (!a.remote && ppCtx && this.perPerson.routingOwnerOf(a.name) === ppCtx.person) return 1;
          return null;
        };
        const pick = orderCands.map(c => ({ c, r: rank(c.account) })).filter(x => x.r != null).sort((x, y) => (x.r - y.r) || (x.c.score - y.c.score))[0];
        if (pick && pick.c.account !== best) swapTo(pick.c, 'ordered-choice');
      }

      // PER-PERSON STEP (owner 2026-12-10): a separate step AFTER the loop, the return home
      // and the warm hold, so bestScore keeps its meaning. It only re-orders candidates the
      // loop accepted in this pass (same family and tier): own account with room, then an
      // unassigned one, then another person's; a borrowed chat goes home once. Never when
      // the detour return just chose home (that block owns it).
      let ppWhy = null;
      if (ppCands && best && !(home && best.name === home.name && requestInfo.returnedHome)) {
        const pp = this._perPersonPick(ppCtx, requestInfo, best, bestPriority, ppCands, now);
        if (pp) {
          requestInfo._ppChoice = { account: pp.account.name, kind: pp.kind, snapshot: pp.snapshot };
          if (pp.account !== best) {
            const cand = ppCands.find(c => c.account === pp.account);
            best = pp.account;
            bestScore = cand ? cand.score : bestScore;
            if (cand?.critUnlock) bestUnlockMap.set(best.name, cand.critUnlock); else bestUnlockMap.delete(best.name);
            ppWhy = `per-person:${pp.kind}`;
          }
        }
      }

      if (best) {
        const switched = best.index !== this.currentIndex;
        this.currentIndex = best.index;
        this.nextIndex = (best.index + 1) % this.accounts.length;
        // Unlock visibility: ONE line per account+reason when a critical account
        // first serves via a situational unlock (per-request would spam the log).
        const usedUnlock = bestUnlockMap.get(best.name);
        if (usedUnlock) {
          const key = usedUnlock.reason;
          if (best._lastUnlockLogged !== key) {
            best._lastUnlockLogged = key;
            const eta = usedUnlock.etaMs != null ? ` (reset in ${(usedUnlock.etaMs / 60000).toFixed(0)}m)` : '';
            console.log(`[Maxpool] Critical unlock "${key}": routing to "${best.name}"${eta}`);
          }
        } else if (best._lastUnlockLogged) {
          best._lastUnlockLogged = null;   // state left critical — re-log next unlock
        }
        // If we switched to an account whose weekly quota is still unknown, flag
        // it so we re-evaluate once that quota is learned (see updateQuota).
        best.probing = best.quota.unified7dReset == null;
        if (switched) {
          console.log(`[Maxpool] Switched to account "${best.name}"`);
        }
        // Evidence for the next cache measurement: one line each time a KNOWN
        // conversation leaves its last account (bounded by moves, not by requests).
        const ckey = this._affinityKey(requestInfo);
        const lastName = ckey ? this.conversationLastAccount.get(ckey) : null;
        const moveKey = lastName ? `${lastName}>${best.name}` : null;
        if (lastName && lastName !== best.name && requestInfo?._movedLogged !== moveKey) {
          // One line per request per move: a queued request re-routes on every release and
          // used to log the same move each time (29× in 27 min for one request, 2026-11-16).
          requestInfo._movedLogged = moveKey;
          // why= explains why the conversation LEFT its last account — measured against
          // the loop's own pick, before any return-home switch.
          let why = 'unknown';
          if (ppWhy) why = ppWhy;
          else try { why = this._moveReason(lastName, pickedBeforeHome, requestInfo, excludedIndexes, scoringCtx, weeklyOptions, bestUnlockMap.get(pickedBeforeHome.name) || null, now); } catch (e) { why = `error:${e.message}`; }
          // The same why= the log line prints rides the request, so the served event
          // books it (movedWhy) and the Moves screen line can split hold reasons.
          requestInfo._moveWhy = why;
          console.log(`[Maxpool] conversation moved: ${lastName} → ${best.name} (${requestInfo.bodyBytes ?? '?'}B) why=${why}${homeNote ? ` ${homeNote}` : ''}`);
        }
        return best;
      }
    }

    // After both normal passes found no eligible room, try one extra real request.
    // A one-hop pin can recover on the serving worker but cannot expand its eligible
    // set or start a speculative trial. A client pin cannot run a trial.
    const pinned = requestInfo.pinAccount != null;
    if (this._canRunLimitTrial(requestInfo)) {
      let trialBest = null;
      let trialScore = Infinity;
      let trialPriority = Infinity;
      for (const account of this.accounts) {
        if (!this._trialEligible(account, profile, requestInfo, excludedIndexes, now)) continue;
        const critUnlock = this._criticalUnlock(account, requestInfo, excludedIndexes, null, now);
        const priority = this._effectivePriority(account, requestInfo, now);
        const score = this._scoreAccount(account, requestInfo, scoringCtx, critUnlock);
        if (priority < trialPriority || (priority === trialPriority && score < trialScore)) {
          trialPriority = priority;
          trialScore = score;
          trialBest = account;
        }
      }
      if (trialBest) {
        this.nextIndex = (trialBest.index + 1) % this.accounts.length;
        this.currentIndex = trialBest.index;
        requestInfo._limitTrialPick = trialBest.name;
        if (pinned) {
          requestInfo.pinRefusedBusy = false;
          requestInfo.pinRefusal = null;
        }
        return trialBest;
      }
    }

    // All accounts unavailable — find the one that resets soonest
    let soonestAccount = null;
    let soonestTime = Infinity;

    for (const account of this.accounts) {
      if (!this._matchesRequest(account, profile, requestInfo)) continue;
      if (!account.enabled) continue;
      // A row at its learned limit has no free slot, whatever its reset says.
      this._forgetStaleProviderCap(account);
      if (this._capFull(account) || excludedIndexes.has(account.index)
        || account.inFlight >= this.scheduler.safetyMaxActivePerAccount
        || this.getGlobalInFlight() >= this.scheduler.safetyMaxGlobalActive) continue;
      const resetTime = account.rateLimitedUntil
        || account.quota.unified5hReset
        || account.quota.unified7dReset
        || (account.quota.resetsAt ? new Date(account.quota.resetsAt).getTime() : null);

      if (resetTime && resetTime < soonestTime) {
        soonestTime = resetTime;
        soonestAccount = account;
      }
    }

    if (soonestAccount && soonestTime <= Date.now()) {
      soonestAccount.status = 'active';
      soonestAccount.rateLimitedUntil = null;
      this.currentIndex = soonestAccount.index;
      console.log(`[Maxpool] Account "${soonestAccount.name}" reset, switching to it`);
      return soonestAccount;
    }

    return null;
  }

  _boundAccount(sessionKey, profile, excludedIndexes = new Set(), requestInfo = {}, now = Date.now()) {
    if (!sessionKey) return null;
    const binding = this._sessionBinding(sessionKey);
    if (!binding) return null;

    const home = this._eligibleBoundAccount(binding.homeName, profile, excludedIndexes, { allowWeeklyReserve: true, now }, requestInfo);
    if (home) return home;

    const current = this._eligibleBoundAccount(binding.currentName, profile, excludedIndexes, { allowWeeklyReserve: true, now }, requestInfo);
    if (current) return current;

    const homeExists = binding.homeName && this.accounts.some(a => a.name === binding.homeName);
    const currentExists = binding.currentName && this.accounts.some(a => a.name === binding.currentName);
    if (!homeExists && !currentExists) {
      this.sessionBindings.delete(sessionKey);
    }
    return null;
  }

  /** The account that holds THIS chat's warm cache, when it is another provider's or in the
   *  other place than the terminal's account: a new chat of the terminal, or its first account
   *  coming back, does not pull a chat under way across. Inside one provider and one place the
   *  terminal's account decides, as before. */
  _warmElsewhere(bound, profile, excludedIndexes, requestInfo, now) {
    if (this.identityHealth?.degraded || !requestInfo.affinityKey) return null;   // no per-chat key
    const name = this.conversationLastAccount.get(requestInfo.affinityKey);
    if (!name || name === bound?.name || !this._servedRecently(requestInfo.affinityKey)) return null;
    const holder = this._eligibleBoundAccount(name, profile, excludedIndexes, { allowWeeklyReserve: true, now }, requestInfo);
    if (!holder) return null;
    // The terminal has no account of its own now (it is out): the chat keeps its warm one, up
    // to the in-flight ceiling of every other hold.
    if (!bound) return (holder.inFlight || 0) < this._warmHoldMaxInFlight(holder, null) ? holder : null;
    if (accountFamily(holder) === accountFamily(bound) && Boolean(holder.remote) === Boolean(bound.remote)) return null;
    return this._peakTier(holder, now) > this._peakTier(bound, now) ? null : holder;
  }

  _eligibleBoundAccount(accountName, profile, excludedIndexes = new Set(), options = {}, requestInfo = {}) {
    if (!accountName) return null;
    const account = this.accounts.find(a => a.name === accountName);
    if (!account) return null;
    if (excludedIndexes.has(account.index)) return null;
    if (!this._matchesRequest(account, profile, requestInfo)) return null;
    if (!this._isAvailable(account, { ...options, model: this._availabilityModel(account, requestInfo) })) return null;
    return account;
  }

  _bindSession(sessionKey, account, model = null, now = Date.now()) {
    const binding = this._sessionBinding(sessionKey) || {
      homeName: account.name,
      currentName: account.name,
    };

    // PEAK FAILOVER GUARD (2026-08-18): a move forced by peak suppression is a
    // FAILOVER, not a by-choice rebalance — keep homeName so the session returns to
    // its home once the window closes. Without this, Claude ranking above GLM permanently re-homes every sticky GLM session live at
    // 06:00 UTC, and it never returns after 10:00 — an SC2 violation. Mirrors the
    // CHOICE-vs-FAILOVER distinction the equal-priority branch below already encodes.
    // Both legs need the previous home, so it is resolved once here.
    const oldHome = binding.homeName ? this.accounts.find(a => a.name === binding.homeName) : null;
    const oldHomeInPeak = oldHome != null && this._peakTier(oldHome, now) > 0;
    // Lower-priority leg: only a move ONTO a non-peak account is peak-driven.
    const peakFailover = oldHomeInPeak && this._peakTier(account, now) === 0;

    // Compared by the provider order now in force, wherever each account is, so a changed
    // order applies to terminals bound before it.
    const rankOf = (a) => this._effectivePriority(a, {}, now, true) % PEAK_TIER_STRIDE;
    const priority = rankOf(account);
    const homePriority = oldHome ? rankOf(oldHome) : Infinity;
    if (!binding.homeName || (priority < homePriority && !peakFailover)) {
      binding.homeName = account.name;
    } else if (priority === homePriority && account.name !== binding.homeName) {
      // Same-priority move. If the previous home is still AVAILABLE we left it by
      // CHOICE (session rebalancing off a hot-but-usable account) → re-home, so
      // _boundAccount (which prefers homeName) doesn't snap the session straight
      // back to the hot home next request. If the old home is UNAVAILABLE this is a
      // FAILOVER → keep homeName so the session returns to it once it recovers.
      // Model-aware: a move off a home that's capped for THIS model (but healthy
      // for others) is a FAILOVER, not a by-choice rebalance — keep homeName so the
      // session snaps back once the model's scoped cap resets.
      //
      // PEAK FAILOVER GUARD (equal-priority leg): an in-peak old home reads AVAILABLE
      // (tier 1/2 is a ranking, not an eligibility bar) — so without this check the
      // CHOICE branch would treat a peak-driven move as by-choice and permanently
      // re-home the session. A peak home is a FAILOVER cause: keep homeName.
      if (oldHome && !oldHomeInPeak && this._isAvailable(oldHome, { allowWeeklyReserve: true, model })) {
        binding.homeName = account.name;
      }
    }
    binding.currentName = account.name;
    this.sessionBindings.set(sessionKey, binding);
  }

  _sessionBinding(sessionKey) {
    const binding = this.sessionBindings.get(sessionKey);
    if (!binding) return null;
    if (typeof binding === 'string') {
      const normalized = {
        homeName: binding,
        currentName: binding,
      };
      this.sessionBindings.set(sessionKey, normalized);
      return normalized;
    }
    return binding;
  }

  _hasHigherPriorityAvailable(boundAccount, profile, excludedIndexes = new Set(), requestInfo = {}) {
    // A terminal leaves its account for one higher in the account order, not while this chat's
    // copy there is still warm.
    if (this._servedRecentlyOn(boundAccount, requestInfo)) return false;
    const boundPriority = this._effectivePriority(boundAccount, requestInfo);
    return this.accounts.some(account => {
      if (account.index === boundAccount.index) return false;
      if (excludedIndexes.has(account.index)) return false;
      if (!this._matchesRequest(account, profile, requestInfo)) return false;
      const priority = this._effectivePriority(account, requestInfo);
      return priority < boundPriority && this._isAvailable(account, { allowWeeklyReserve: true, model: this._availabilityModel(account, requestInfo) });
    });
  }

  _priority(account) {
    return Number.isFinite(account?.priority) ? account.priority : 0;
  }

  _preferredAccount(profile, excludedIndexes = new Set(), requestInfo = {}) {
    if (this.routingMode !== 'preferred' || !this.preferredAccountName) return null;
    const account = this.accounts.find(candidate => candidate.name === this.preferredAccountName);
    if (!account || excludedIndexes.has(account.index)) return null;
    if (!this._matchesRequest(account, profile, requestInfo)) return null;
    return account;
  }

  expirePin(now = Date.now()) {
    if (this.pinExpiresAt == null || now < this.pinExpiresAt) return false;
    // Which pin ended, so a caller clears its saved copy only if it is still that pin.
    this.lastPinEnded = { at: now, account: this.preferredAccountName, expiresAt: this.pinExpiresAt };
    this.setRoutingMode('automatic');
    return true;
  }

  setRoutingMode(mode, preferredAccount = null, expiresAt = null) {
    this.pinExpiresAt = null;
    if (mode === 'preferred' && expiresAt != null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) {
      this.setRoutingMode('automatic');
      return false;
    }
    if (mode !== 'preferred') {
      this.routingMode = 'automatic';
      this.preferredAccountName = null;
      return true;
    }
    const account = this.accounts.find(candidate => candidate.name === preferredAccount);
    if (!account || account.type === 'provider' || !account.enabled) {
      this.routingMode = 'automatic';
      this.preferredAccountName = null;
      return false;
    }
    this.routingMode = 'preferred';
    this.preferredAccountName = account.name;
    this.pinExpiresAt = expiresAt;
    this.currentIndex = account.index;
    return true;
  }

  setAccountEnabled(index, enabled) {
    const account = this.accounts[index];
    if (!account) return false;
    // CAPACITY LEDGER: a cycle that spent part of its life DISABLED did not get the
    // chance to deliver its true capacity, so it is not a capacity observation —
    // flag it partial (shown, excluded from the averages).
    if (!enabled && account.enabled) {
      this.capacity.markPartial(account.name, { disabled: true });
      if (!account.remote) this.routingCapacity.markUnavailable(this._localCacheKeys(account)[0]);
    }
    account.enabled = Boolean(enabled);
    if (!enabled) {
      this._cancelPendingRefusal(account);
      account.lastAdaptiveLeaseSeq = null;
    }
    if (!enabled && account.name === this.preferredAccountName) {
      this.setRoutingMode('automatic');
    }
    return true;
  }

  _matchesProfile(account, profile) {
    const profiles = account.profiles || ['claude', 'all'];
    return profiles.includes(profile);
  }

  /** The in-flight depth at which a PINNED request is refused busy (the cloud's only
   *  hard per-account cap for pinned traffic), before a learned 'off'-mode z.ai cap. With
   *  adaptive limits it is the account's limit (2x the soft target at the start value). */
  _pinBusyLimit(account, now = Date.now()) {
    return this.accountLimit(account, now) ?? 2 * this.scheduler.perAccountConcurrencyTarget;
  }

  pinDepthLimit(account, now = Date.now()) {
    const pin = this._pinBusyLimit(account, now);
    return this._limitsAdaptive() ? pin : Math.min(pin, this._effectiveProviderCap(account, now) ?? Infinity);
  }

  // ── ADAPTIVE PER-ACCOUNT LIMIT (2026-12-20, adaptive-limit.js) ───────────────────
  /** Wire the live config: `getConfig()` → routing.limits, read again at most once a second. */
  setLimitsSource(getConfig) {
    this._limitsSource = typeof getConfig === 'function' ? getConfig : null;
    this._limitsCache = null;
  }

  _limitsConfig(now = Date.now()) {
    const c = this._limitsCache;
    if (c && now - c.at < LIMITS_CONFIG_TTL_MS && now >= c.at) return c.cfg;
    const live = this._limitsSource?.();
    const cfg = sanitizeLimitsConfig(live ?? this.scheduler.limits);
    this._limitsCache = { at: now, cfg };
    if (cfg.mode !== 'adaptive') this._cancelPendingRefusals();
    return cfg;
  }

  /** routing.limits.mode: 'adaptive' (default) or 'off' (the code before 2026-12-20). */
  _limitsAdaptive() {
    return this._limitsConfig().mode === 'adaptive';
  }

  /** Both Anthropic OAuth and API keys use providers.claude. */
  _limitFamily(account) {
    return accountFamily(account);
  }

  _limitBounds(account) {
    return limitBounds(this._limitsConfig(), this._limitFamily(account), account.name,
      this.scheduler.safetyMaxActivePerAccount, this._legacyPinDepth());
  }

  _limitState(account) {
    return account.adaptiveLimit ??= newLimitState(Date.now());
  }

  /** The serving worker owns the learned limit; mirrors read it as pinBusyAt. */
  accountLimit(account, _now) {
    if (!account || account.remote || !this._limitsAdaptive()) return null;
    return currentLimit(account.adaptiveLimit, this._limitBounds(account));
  }

  _limitGated(account, now = Date.now()) {
    return limitGated(account.adaptiveLimit, this._limitBounds(account), now);
  }

  // Legacy targets change pin depth, not the independent warm-hold and room knobs.
  // Scale those knobs and the soft target only relative to the configured pin depth.
  _legacyPinDepth() {
    const depth = 2 * this.scheduler.perAccountConcurrencyTarget;
    return Number.isFinite(depth) && depth >= 1 ? Math.ceil(depth) : LIMIT_DEFAULTS.start;
  }

  _limitScale(account) {
    const limit = this.accountLimit(account);
    if (limit == null) return 1;
    return limit / this._legacyPinDepth();
  }

  /** A number that is `base` at the legacy pin depth and moves in proportion to the limit
   *  (pin depth, warm-hold ceiling, soft target), nearest integer. Never below 1. */
  _scaledByLimit(account, base) {
    const scale = this._limitScale(account);
    return scale === 1 ? base : Math.max(1, Math.round(base * scale));
  }

  /** A number that is `base` at the legacy pin depth and moves with the limit, rounded UP:
   *  the per-person room and the warm hold on a reserve account keep the design's
   *  ceil(limit x 2/3), where nearest-integer rounding would give 1 at limit 2. */
  _scaledByLimitCeil(account, base) {
    const scale = this._limitScale(account);
    return scale === 1 ? Math.max(1, Math.ceil(base)) : Math.max(1, Math.ceil(base * scale));
  }

  // The learned depth binds while recovering, in a refused trial's backoff, or for an
  // hour after a refusal; otherwise only an explicit ceiling constrains admission below
  // the safety caps.
  _capFull(account, now = Date.now()) {
    if (this._limitsAdaptive()) {
      const limit = this.accountLimit(account);
      if (limit == null) return false;
      if (this._limitGated(account, now)) return (account.inFlight || 0) >= limit;
      const b = this._limitBounds(account);
      return b.capped && (account.inFlight || 0) >= b.ceiling;
    }
    const cap = this._effectiveProviderCap(account, now);
    return Boolean(cap && account.inFlight >= cap);
  }

  /** Is this refusal a "too many at once" signal for the account? One rule for every
   *  family: the server says so explicitly (`limitSignal`), having read what the provider's
   *  refusal means (a quota wall, a request-shape rejection and an explicit shared throttle
   *  are not the account's depth). A direct caller is read from the z.ai code / Kimi type. */
  _limitSignalOf(account, options = {}) {
    if (typeof options.limitSignal === 'boolean') return options.limitSignal;
    if (account.type !== 'provider' || (options.status || 429) !== 429 || options.zaiSessionDeadline != null) return false;
    if (account.provider === 'zai') return ZAI_LIMIT_CODES.has(String(options.providerCode ?? ''));
    if (account.provider === 'kimi') return KIMI_LIMIT_TYPES.has(String(options.providerErrorType ?? ''));
    return false;
  }

  /** A refusal of `account` that may lower its limit (called before the refused lease is
   *  released, so inFlight still counts it). Once per burst: the refused request was sent
   *  before the last decrease (lease seq), or, with no lease, the row is still on the
   *  bench a counted refusal put it on. A trial's own refusal counts a trial failure and
   *  leaves the limit where it is. */
  _limitNoteRefusal(account, options, now = Date.now()) {
    if (account.remote || !this._limitsAdaptive()) return false;
    if (!this._limitSignalOf(account, options)) return false;
    const cfg = this._limitsConfig(now);
    const b = this._limitBounds(account);
    const s = this._limitState(account);
    const lease = options.lease;
    const seq = lease?.seq;
    // No lease: the bench a counted refusal set marks its burst (the bench runs on real time).
    const benchNow = Date.now();
    const sameBurst = seq != null
      ? seq <= s.burstSeq
      : Boolean(s.burstUntil && s.burstUntil > benchNow && account.status === 'throttled' && account.rateLimitedUntil > benchNow);
    const r = applyRefusal(s, b, {
      inFlight: account.inFlight, factor: cfg.decreaseFactor, now, sameBurst, seq: this._leaseSeq, trialLease: lease,
    });
    const code = options.providerCode != null && /^\d{1,8}$/.test(String(options.providerCode)) ? ` code ${options.providerCode}` : '';
    this._logLimitRefusal(account, b, r, now, account.inFlight, code);
    return true;
  }

  _logLimitRefusal(account, b, result, at, depth, detail) {
    if (result.trialFailed) {
      const due = trialDueAt(account.adaptiveLimit, b, account.name);
      console.log(`[Maxpool] Account "${account.name}" limit ${result.from} (trial beyond it refused; next trial in ${Math.round((due - at) / 60_000)} min${detail})`);
    } else if (result.decreased) {
      console.log(`[Maxpool] Account "${account.name}" limit ${result.from} → ${result.to} (refused at ${depth} in flight${detail})`);
    }
  }

  _isRealInference(lease, outcome) {
    if (!isInference(lease.requestInfo)) return false;
    const trace = lease.requestInfo?._service;
    return Boolean(trace.answer && !trace.rejected && trace.terminal === 'completed' && !trace.denied
      && !outcome.refusal && !outcome.error && outcome.status >= 200 && outcome.status < 300);
  }

  _cancelPendingRefusal(account) {
    const pending = this._pendingRefusals.get(account);
    if (!pending) return;
    clearTimeout(pending.timer);
    this._pendingRefusals.delete(account);
  }

  _cancelPendingRefusals() {
    for (const account of this._pendingRefusals.keys()) this._cancelPendingRefusal(account);
  }

  _noteSharedPressure(now) {
    this._claudePressureAt = now;
    this._cancelPendingRefusals();
  }

  /** Observe before releasing the lease. The incident log still owns cooldown and
   * promotion. This path retains only scalar lease observations, never a request. */
  _observeClaudeRefusal(account, options, now = Date.now()) {
    if (account.remote || !isClaudeAccount(account)) return;
    const { fingerprint, deferLearning: observed, lease } = options;
    const incident = this.ambiguousRateLimits.get(fingerprint);
    if (!observed || incident?.replies !== 1 || lease?.account !== account || !isInference(lease.requestInfo)
      || !account.enabled || !this.writerLease || !this._limitsAdaptive()
      || now - this._claudePressureAt <= AMBIGUOUS_RATE_LIMIT_WINDOW_MS || this.upstreamThrottle.until) {
      this._cancelPendingRefusal(account);
      return;
    }
    // A competing ambiguous incident makes either explanation unsafe to learn from.
    for (const other of this.ambiguousRateLimits.values()) {
      if (other !== incident && now - other.lastAt <= AMBIGUOUS_RATE_LIMIT_WINDOW_MS) {
        this._cancelPendingRefusals();
        return;
      }
    }
    const state = account.adaptiveLimit;
    if (observed.depth < 2 || !Number.isInteger(observed.seq) || observed.seq !== account.lastAdaptiveLeaseSeq
      || lease.seq > observed.seq || lease.seq <= (state?.burstSeq ?? 0)) return;
    const trialLease = lease.trial ? { trial: lease.trial, startedAt: lease.startedAt, depthAtStart: lease.depthAtStart } : null;
    const observation = { incident, at: now, deadline: now + AMBIGUOUS_RATE_LIMIT_WINDOW_MS,
      depth: observed.depth, seq: observed.seq, state, burstSeq: state?.burstSeq, siblingServed: false, trialLease };
    observation.timer = this._scheduleObservation(() => this._resolvePendingRefusal(account, observation), AMBIGUOUS_RATE_LIMIT_WINDOW_MS);
    observation.timer.unref?.();
    this._pendingRefusals.set(account, observation);
  }

  _resolvePendingRefusal(account, observation) {
    if (this._pendingRefusals.get(account) !== observation) return;
    this._pendingRefusals.delete(account);
    const now = Date.now();
    const { incident, at, deadline, depth, seq, state, burstSeq, siblingServed, trialLease } = observation;
    if (now < deadline || !siblingServed || !this._limitsAdaptive() || !account.enabled || account.remote
      || !isClaudeAccount(account) || this.accounts[account.index] !== account || account.status === 'error'
      || account.lastAdaptiveLeaseSeq !== seq || account.adaptiveLimit !== state || state?.burstSeq !== burstSeq
      || incident.replies !== 1 || this._claudePressureAt >= at) return;
    const s = this._limitState(account);
    const b = this._limitBounds(account);
    const r = applyRefusal(s, b, { inFlight: depth, factor: this._limitsConfig(now).decreaseFactor,
      now: at, sameBurst: false, seq, trialLease });
    this._logLimitRefusal(account, b, r, at, depth, '; isolated 429');
  }

  /** Ordinary answers at the working depth can make a trial eligible sooner. Only a
   *  completed extra lease promotes, and a newer burst invalidates it.
   *  Only a real model answer counts: the request's service trace says the inference
   *  completed (message_stop / a final message / response.completed). An error frame on a
   *  200 stream, a rerouted refusal, count_tokens, metadata (no trace) and a cancelled or
   *  cut-off stream never grow a limit or promote a trial. */
  _limitNoteSuccess(account, lease, outcome = {}) {
    if (account.remote || !this._limitsAdaptive()) return;
    if (!account.adaptiveLimit || !this._isRealInference(lease, outcome)) return;
    const grew = applySuccess(account.adaptiveLimit, this._limitBounds(account), lease, Date.now());
    if (grew != null) console.log(`[Maxpool] Account "${account.name}" limit ${grew - 1} → ${grew} (trial served)`);
  }

  // At most one trial in flight per family across the pool. A reservation whose account
  // holds no lease (removed row, nothing in flight) cannot be live and is dropped.
  _limitTrialSlotFree(account) {
    const family = this._limitFamily(account);
    const held = this._limitTrials.get(family);
    if (!held) return true;
    if (this.accounts[held.account.index] === held.account && (held.account.inFlight || 0) > 0) return false;
    this._limitTrials.delete(family);
    return true;
  }

  _limitTrialOpen(account, now = Date.now()) {
    const s = account.adaptiveLimit;
    if (!s || account.remote || this._pendingRefusals.has(account) || !this._limitTrialSlotFree(account)) return false;
    const b = this._limitBounds(account);
    const limit = currentLimit(s, b);
    return limitGated(s, b, now) && limit < b.ceiling
      && now >= trialDueAt(s, b, account.name) && !latencyHold(s, this._limitsConfig().latencyHoldRatio, now);
  }

  /** Book a trial lease on `account` (the request goes beyond the limit), reserving its
   *  family's one trial slot in the same synchronous step as the selection. */
  _limitTrialStart(account, lease) {
    const s = this._limitState(account);
    const b = this._limitBounds(account);
    this._limitTrials.set(this._limitFamily(account), { account, lease });
    // Only a completed answer or a real concurrency refusal spends the opportunity.
    // An interrupted trial (including a restart) has no durable outcome.
    lease.trial = { base: currentLimit(s, b), seq: s.burstSeq };
    console.log(`[Maxpool] Account "${account.name}" limit ${lease.trial.base}: one trial request beyond it (real demand, no account with room)`);
  }

  /** The trial lease ended (any outcome): free its family's slot. */
  _limitTrialEnd(account, lease) {
    if (!lease?.trial) return;
    const family = this._limitFamily(account);
    if (this._limitTrials.get(family)?.lease === lease) this._limitTrials.delete(family);
  }

  /** The status view of an account's limit (null with mode off and on cloud rows). */
  limitStatus(account, now = Date.now()) {
    const limit = this.accountLimit(account, now);
    if (limit == null) return null;
    const b = this._limitBounds(account);
    const s = account.adaptiveLimit;
    const learned = currentLimit(s, b);
    const trialHeld = this._limitTrials.get(this._limitFamily(account));
    return { value: limit, learned, gated: this._limitGated(account, now), start: b.start, floor: b.floor, ceiling: b.ceiling,
      full: this._capFull(account, now, true),
      provenLimit: provenLimitOf(s, b), lastRefusalAt: s?.lastRefusalAt ?? null, lastDecreaseAt: s?.lastDecreaseAt ?? null,
      lastTrialAt: s?.lastTrialAt ?? null, trialFailures: s?.trialFailures ?? 0, trialInFlight: trialHeld?.account === account ? 1 : 0,
      trialDueAt: !s || learned >= b.ceiling ? null : trialDueAt(s, b, account.name) };
  }

  exportLimitState() {
    if (!this._limitsAdaptive()) return {};
    const out = Object.fromEntries(this._savedLimits);
    for (const a of this.accounts) {
      if (a.remote || !a.adaptiveLimit) continue;
      const state = a.adaptiveLimit;
      const entry = exportLimit(state, this._limitBounds(a));
      // Preserve the doubling streak with its own timestamp whether or not a bench is still
      // running (a restart after the bench ended must not forget it), and the actual bench
      // deadline while it runs. A parallel quota or unknown refusal can extend that
      // deadline without being a new concurrency signal.
      if (a.type === 'provider') {
        if ((a.providerRateLimitStreak || 0) > 0 && Number.isSafeInteger(a.providerRateLimitAt)) {
          entry.streak = a.providerRateLimitStreak;
          entry.streakAt = a.providerRateLimitAt;
        }
        if (state.burstUntil != null && a.status === 'throttled' && a.rateLimitedUntil > Date.now()) {
          entry.benchUntil = a.rateLimitedUntil;
          entry.burstUntil = state.burstUntil;
          if (a.zaiBench) entry.zaiBench = { sessionDeadline: a.zaiBench.sessionDeadline, otherUntil: a.zaiBench.otherUntil };
        }
      }
      out[a.name] = entry;
    }
    return out;
  }

  _restoreLimit(row, entry, now) {
    const state = importLimit(entry, now);
    if (!state || row.remote || row.inFlight) return;
    this._cancelPendingRefusal(row);
    // Boot and takeover read separate snapshots. Order learned limit outcomes and
    // provider benches independently: quota can extend a bench without teaching depth.
    const live = row.adaptiveLimit;
    const limitChangeAt = s => Math.max(s?.lastDecreaseAt ?? -1, s?.lastTrialAt ?? -1, s?.lastTrialRefusedAt ?? -1);
    const newer = limitChangeAt(live) > limitChangeAt(state);
    if (row.type !== 'provider') {
      if (!newer) row.adaptiveLimit = state;
      return;
    }
    const streakAt = Number.isSafeInteger(entry.streakAt) && entry.streakAt <= now + 60_000 ? entry.streakAt : state.lastRefusalAt;
    const keepLocal = newer && (row.providerRateLimitAt ?? live.lastRefusalAt) > (streakAt ?? -1);
    if (!keepLocal && streakAt != null) {
      row.providerRateLimitAt = streakAt;
      row.providerRateLimitStreak = Math.min(64, Math.max(0, Math.floor(Number(entry.streak) || 0)));
    }
    if (state.lastRefusalAt != null && Number.isSafeInteger(entry.benchUntil) && entry.benchUntil > now
      && entry.benchUntil <= now + 86400_000 && row.status !== 'error') {
      const localBench = newer && row.status === 'throttled' ? row.rateLimitedUntil : null;
      row.status = 'throttled';
      row.lastError = 'rate_limited';
      row.rateLimitedUntil = Math.max(localBench || 0, entry.benchUntil);
      if (!newer) state.burstUntil = Number.isSafeInteger(entry.burstUntil) ? Math.min(entry.burstUntil, entry.benchUntil) : entry.benchUntil;
      if (!keepLocal && row.provider === 'zai' && entry.zaiBench) {
        const { sessionDeadline, otherUntil } = entry.zaiBench;
        row.zaiBench = { sessionDeadline: Number.isSafeInteger(sessionDeadline) ? sessionDeadline : null,
          otherUntil: Number.isSafeInteger(otherUntil) ? otherUntil : null };
      }
    }
    if (newer) {
      // This worker's own cut is the more recent one: its limit stays, its burst runs to
      // the bench actually in force (the later of the two, when both snapshots had one).
      if (row.status === 'throttled' && row.rateLimitedUntil > now) live.burstUntil = row.rateLimitedUntil;
      return;
    }
    row.adaptiveLimit = state;
  }

  // The outgoing worker's final snapshot supersedes the boot snapshot. Rows
  // loaded later adopt their saved state in addAccount, before first admission.
  restoreLimitState(saved, now = Date.now()) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [name, entry] of Object.entries(saved)) {
      const row = this.accounts.find(a => !a.remote && a.name === name);
      if (row) this._restoreLimit(row, entry, now);
      else if (importLimit(entry, now)) this._savedLimits.set(name, entry);
    }
  }

  /** Sticky busy wait (Mac side, adaptive mode): wait for this busy account only when the
   *  expected wait for a free slot (average completion time over its parallel slots) is
   *  shorter than what moving the conversation costs (the measured move penalty plus a
   *  re-write of the whole prompt on the new account). Unknown numbers keep today's wait. */
  waitBeatsMove(account, requestInfo = {}) {
    if (!account || !this._limitsAdaptive()) return true;
    const limit = account.remote ? account._remotePinLimit : this.pinDepthLimit(account);
    const remoteAvg = account.remote ? account._remoteLoad?.last15m?.avgMs : null;
    const avgMs = Number.isFinite(remoteAvg) ? remoteAvg : this._loadSummary(account, 15 * 60_000).avgMs;
    if (!Number.isFinite(limit) || limit < 1 || !Number.isFinite(avgMs)) return true;
    const cfg = this._limitsConfig();
    const expectedWaitMs = avgMs / limit;
    const moveCostMs = cfg.moveBaseMs + cfg.moveColdMsPerKB * ((requestInfo.bodyBytes || 0) / 1024);
    return expectedWaitMs < moveCostMs;
  }

  /** A cloud row NEW placements should skip right now: it just refused busy
   *  (pinBusyUntil), or its last known depth is one short of the cloud's pin limit.
   *  Placement-scoped only — never in _isAvailable, so a holder still reaches it. */
  _pinBusyForNew(a, now = Date.now()) {
    if (this._recentlyRefusedBusy(a, now)) return true;
    const depth = this._remoteDepthEstimate(a, now);
    return Boolean(a.remote && Number.isFinite(a._remotePinLimit) && depth != null
      && depth >= Math.max(1, a._remotePinLimit - 1));
  }

  /** A local account already at the pin-busy depth has no room for a NEW chat: it goes to the
   *  next account in the order. Placement-scoped only, like _pinBusyForNew — a conversation the row holds
   *  keeps its place, and with no other candidate the row still serves. */
  _localRowDeep(a) {
    return Boolean(!a.remote && (a.inFlight || 0) >= this._pinBusyLimit(a));
  }

  /** A cloud row's in-flight depth NOW, as best this pool can tell (review 2026-11-16,
   *  2c). The poll snapshot (every ~30 s) counted our own leases at poll time; swap those
   *  for our current leases. A refusal's depth header is fresher but describes one
   *  instant, so it counts only within the busy window it came with (pinBusyUntil). */
  _remoteDepthEstimate(a, now = Date.now()) {
    if (Number.isFinite(a._refusalDepth) && a._refusalDepthUntil > now) return a._refusalDepth;
    if (!Number.isFinite(a._remoteInflightCount)) return null;
    return Math.max(0, a._remoteInflightCount - (a._remoteOwnAtSync || 0)) + (a.inFlight || 0);
  }

  /** Only the TIME-CAPPED half of the busy signal: the row refused busy within its
   *  1-5 s pinBusyUntil window. Route-existence checks use this alone; the depth
   *  snapshot (30 s poll) ranks placement but never denies a route. */
  _recentlyRefusedBusy(a, now = Date.now()) {
    return Boolean(a.pinBusyUntil && now < a.pinBusyUntil);
  }

  /** A busy refusal on this row: repel new placements for `ms` (clamped 1-5 s). A
   *  success does NOT clear it — the refusal said the row is at its pin limit. */
  markPinBusy(index, ms) {
    const a = this.accounts[index];
    if (!a) return;
    const d = Math.min(PIN_BUSY_MAX_MS, Math.max(PIN_BUSY_MIN_MS, Number(ms) || PIN_BUSY_MIN_MS));
    a.pinBusyUntil = Math.max(a.pinBusyUntil || 0, Date.now() + d);
  }

  /** A throttled linked pool (its ANTHROPIC egress is held): cool every Claude-egress
   *  mirror row of that link at once, so the request moves off the link in ONE hop.
   *  Only isClaudeAccount rows are cooled, the same test the cloud applies when it
   *  refuses 'throttled' (see _matchesRequest). Provider (GLM/Kimi) and Codex mirrors
   *  are NEVER cooled by a Claude throttle: their egress is not Anthropic's, the cloud
   *  can still serve them, and cooling them would hold back requests that a ready
   *  account could take.
   *  includeProviders: a LINK fault (dead tunnel) kills every egress path behind the
   *  link (z.ai, Kimi, Codex), so that caller cools every mirror row of the link — and
   *  stamps the bench (_linkFaultUntil) so the probe's UP can lift exactly it
   *  (liftLinkFaultCooldown). */
  markLinkMirrorsCooldown(fromAccount, ms, { includeProviders = false } = {}) {
    const linkName = fromAccount?.remote?.linkName;
    if (!linkName) return [];
    const until = Date.now() + Math.max(0, Number(ms) || 0);
    const cooled = this.accounts.filter(a => a.remote && a.remote.linkName === linkName && (includeProviders || isClaudeAccount(a)));
    for (const a of cooled) {
      a.cooldownUntil = Math.max(a.cooldownUntil || 0, until);
      if (includeProviders) a._linkFaultUntil = until;
    }
    return cooled;
  }

  /** The probe declared `linkName` UP: the tunnel answers again, so a link-fault bench
   *  on its mirrors has nothing left to protect — a flat 30 s outlived a 17 s outage
   *  (2026-11-18 17:43Z: new requests got 429 "cooldown" for 13 s after UP). Clears
   *  cooldownUntil ONLY where it is still exactly the link-fault stamp; a throttle /
   *  unavailable / transient cooldown set or extended since is left alone. */
  liftLinkFaultCooldown(linkName) {
    const lifted = [];
    for (const a of this.accounts) {
      if (!a.remote || a.remote.linkName !== linkName || a._linkFaultUntil == null) continue;
      if (a.cooldownUntil === a._linkFaultUntil && a.cooldownUntil > Date.now()) {
        a.cooldownUntil = null;
        lifted.push(a);
      }
      a._linkFaultUntil = null;
    }
    if (lifted.length) console.log(`[Maxpool] link "${linkName}" back UP — lifted the link-fault bench on ${lifted.length} cloud row(s)`);
    return lifted;
  }

  /** Fresher depth for a cloud row from a refusal's x-maxpool-pin-* headers. */
  noteRemoteDepth(name, inflight, limit) {
    const a = this.accounts.find(x => x.remote && x.name === name);
    if (!a) return;
    // Held only for the busy window it came with — never overwrites the poll snapshot,
    // so a refusal can't keep the row repelled until the next poll.
    if (Number.isFinite(inflight)) {
      a._refusalDepth = inflight;
      a._refusalDepthUntil = Date.now() + PIN_BUSY_MAX_MS;
    }
    if (Number.isFinite(limit)) a._remotePinLimit ??= limit;
  }

  _matchesRequest(account, profile, requestInfo = {}, { trial = false } = {}) {
    if (this.admissionPaused) return false;
    // EXCLUSIVE ACCOUNT (per-person routing, SC 7): never serves anyone but its person,
    // even when that leaves the request to queue or fail. Off with the switch. A linked
    // pool's pin to such a row is refused as 'ineligible': the row is fine, this caller
    // may not use it, so the linked pool must not cool it for everyone.
    // A hand lock holds on every row, Kimi rows included (they have no per-person family).
    if (this.perPerson.lockExcludes?.(account, requestInfo)) {
      if (requestInfo.pinAccount != null && account.name === requestInfo.pinAccount) requestInfo.pinRefusal ??= 'ineligible';
      return false;
    }
    if (this.perPerson.excludes(account, requestInfo)) {
      if (requestInfo.pinAccount != null && account.name === requestInfo.pinAccount) {
        // Someone else is working on it right now: busy, a passing state (the linked pool
        // waits or moves on and does not bench the row). A hand lock or a fixed owner:
        // ineligible, a standing fact.
        const passing = !this.perPerson.excludes(account, requestInfo, { static: true });
        requestInfo.pinRefusal ??= passing ? (requestInfo.sharingNoOverlapFirst ? 'overlap' : 'busy') : 'ineligible';
        if (passing) requestInfo.pinRefusedBusy = true;
      }
      return false;
    }
    // LINK (relaying side): the linked pool reported, on its latest status poll, that this
    // link's person may not use the row (another person's exclusive account). A pin to it
    // would only be refused. The linked pool still decides: a refusal updates this early.
    if (account.remote && account.remoteLinkUsable === false
      && Date.now() - (account.remoteLinkUsableAt || 0) <= LINK_USABLE_FRESH_MS) return false;
    // A pinned request (from a linked pool) may ONLY run on the named account, and
    // never on a mirror row (no chained forwarding between pools). A negotiated pin
    // (per-person link protocol) may run on any account of its active eligible set.
    if (requestInfo.pinAccount != null) {
      const pinSet = requestInfo.pinSetActive;
      if (account.remote || (pinSet ? !pinSet.has(account.name) : account.name !== requestInfo.pinAccount)) return false;
      // P3: a pinned request isn't competing in this pool's queue — it skips the
      // queue-fairness gate (that alone 503'd every pinned Claude request). The
      // upstream throttle STAYS: it describes this pool's real egress to Anthropic.
      if (!this._isRequestCompatible(account, profile, requestInfo)) return false;
      if (isClaudeAccount(account) && this._isUpstreamThrottleBlocking()) {
        requestInfo.pinRefusal = 'throttled';
        return false;
      }
      // P1: the pin bypasses this pool's balancer, so keep its anti-dogpile floor
      // here — refuse past 2x the soft per-account target; the caller fails over.
      // 'busy' tells the edge "servable once a slot frees — wait for it", so it is said
      // ONLY for an account that is otherwise available (review 2026-11-16, 2d). An
      // unavailable one (rate-limited, cooling, exhausted) matches here and is rejected
      // by the selection loop's _isAvailable, so the refusal reads 'unavailable' and the
      // edge moves at once instead of waiting out its budget on it.
      // The final trial pass may cross only this depth check. It separately books
      // the extra lease and checks every other availability gate.
      if (trial) return true;
      const depthLimit = this.pinDepthLimit(account);
      if ((account.inFlight || 0) >= depthLimit
        && this._isAvailable(account, { allowWeeklyReserve: true, allowWeeklyCritical: true, ignoreProviderCap: true, model: this._availabilityModel(account, requestInfo) })) {
        // A negotiated set's other members are simply skipped: "busy" (wait for a slot)
        // describes the Mac's own pick only.
        if (pinSet && account.name !== requestInfo.pinAccount) return false;
        requestInfo.pinRefusedBusy = true;
        requestInfo.pinRefusal = 'busy';
        return false;
      }
      return true;
    }
    // Duplicate guard: a local account whose identity also lives in a team pool
    // never serves — the cloud copy is the single writer.
    if (account.poolBenchedBy) return false;
    if (!this._isRequestCompatible(account, profile, requestInfo)) return false;
    // Cloud mirrors egress from the cloud's own IP — this machine's upstream throttle
    // and local queue fairness don't describe them.
    const providerLike = !isClaudeAccount(account) || Boolean(account.remote);
    // A request parked by the repeat cold-hop hold (red-team 2026-11-17 f1) still
    // registers a queue ticket like any queued request, but its ticket must not count
    // as a WAITER for anyone else: a queued waiter makes local Claude rows refuse every
    // NEW request without a ticket, and a ticket-holder queues behind it — so one held
    // conversation stalled unrelated traffic on an idle Claude row for up to
    // HEAD_SKIP_MS (60 s). Held tickets are therefore skipped by the fairness gate
    // below and by the head pick in canAdmitQueuedRequest (_coldHeldTicket).
    const coldHeld = isClaudeAccount(account) && this._coldClaudeHold(requestInfo);
    if (
      !providerLike
      && !requestInfo.queueTicket
      && !requestInfo.queueAdmitted
      && this._queuedAheadInTheWay(requestInfo, account)
    ) return false;
    if (!providerLike && this._isUpstreamThrottleBlocking()) return false;
    if (coldHeld) return false;
    return true;
  }

  /**
   * REPEAT COLD-HOP HOLD (owner 2026-11-17, "yes"): true while Claude rows must NOT take
   * this request, so it waits (queue + SSE heartbeat) for a GLM row instead of paying a
   * second cold Claude re-write. All of: the knob is on; a big streaming /v1/messages
   * turn; the conversation is warm on z.ai (served there last); it already paid a cold
   * GLM->Claude hop in the last COLD_HOP_MEMORY_MS; its Claude copy is dead; some z.ai
   * row can serve before the cap ends; and the cap (from the first time the hold
   * engaged for this request) has not run out.
   */
  _coldClaudeHold(requestInfo = {}, now = Date.now()) {
    const capMs = Number(this.scheduler.coldClaudeRepeatHoldMs);
    if (!(capMs > 0) || requestInfo.isCountTokens || !requestInfo.stream) return false;
    if ((requestInfo.bodyBytes || 0) < COLD_HOLD_MIN_BYTES) return false;
    const homeKey = this._homeKey(requestInfo);
    const key = this._affinityKey(requestInfo);
    if (!homeKey || !key) return false;
    const last = this.accounts.find(a => a.name === this.conversationLastAccount.get(key));
    // A non-z.ai holder (Claude, Kimi) ends at _sharedCacheRowSoon: no row shares its cache.
    if (!last) return false;
    const hopAt = this.conversationColdClaudeHops.get(homeKey);
    if (hopAt == null || now - hopAt > COLD_HOP_MEMORY_MS) return false;
    const home = this.conversationLastClaudeAccount.get(homeKey);
    if (home && now - home.at <= COLD_CLAUDE_AFTER_MS) return false;
    const started = requestInfo._coldHoldStartedAt ?? now;
    const until = started + capMs;
    if (now >= until) return false;
    if (!this._sharedCacheRowSoon(last, requestInfo, until, now)) return false;
    if (requestInfo._coldHoldStartedAt == null) {
      requestInfo._coldHoldStartedAt = now;
      console.log(`[Maxpool] holding a ${requestInfo.bodyBytes}B conversation for GLM up to ${Math.round(capMs / 1000)}s: it already paid one cold Claude re-write and its Claude copy is ${home ? `${Math.round((now - home.at) / 1000)}s old` : 'absent'}`);
    }
    return true;
  }

  /** Is this queue ticket's request inside a LIVE repeat cold-hop hold? The stamp
   *  alone is not enough (red-team r2): when the hold releases early — every GLM row
   *  went dead mid-wait — the ticket becomes an ordinary fair waiter again at once,
   *  instead of staying invisible to the head pick until the cap expires. */
  /** PER-PERSON EXCLUSIVE (fairness): an account marked exclusive serves only its person,
   *  so a waiter kept off it is no competitor for it. True when `ticket`'s caller has such
   *  a row available now that `head` may not use: the ticket is admitted past that head at
   *  once instead of after the 60 s head-skip. FIFO between callers who can compete for the
   *  same row is unchanged. */
  _exclusiveRowFreeFor(ticket, head, now = Date.now()) {
    const ri = ticket?.requestInfo;
    const hri = head?.requestInfo;
    if (!ri || !hri) return false;
    const profile = ri.profile || 'claude';
    return this.accounts.some(a => !a.remote && this.perPerson.excludes(a, hri) && !this.perPerson.excludes(a, ri)
      && this._isRequestCompatible(a, profile, ri)
      && this._isAvailable(a, { allowWeeklyReserve: true, allowWeeklyCritical: false, model: this._availabilityModel(a, ri), now }));
  }

  _coldHeldTicket(t, now = Date.now()) {
    const started = t?.requestInfo?._coldHoldStartedAt;
    if (started == null) return false;
    const capMs = Number(this.scheduler.coldClaudeRepeatHoldMs);
    return capMs > 0 && now < started + capMs && this._coldClaudeHold(t.requestInfo, now);
  }

  /** Could a z.ai row sharing `holder`'s cache serve this request before `until`?
   *  (Enabled, eligible, not weekly-out, not benched or 5h-walled past `until`.) */
  _sharedCacheRowSoon(holder, requestInfo, until, now) {
    const profile = requestInfo.profile || 'claude';
    return this.accounts.some(a => {
      if (a.enabled === false || !sharesProviderCache(holder, a)) return false;
      // Permanent outs (red-team 2026-11-17 f2): auth-dead, subscription gone,
      // terminal statuses, a dead cloud mirror — no wait can end in a serve, so the
      // hold must release at once instead of idling to the cap.
      if (a.status === 'error' || a.status === 'exhausted' || a.subscriptionGone) return false;
      if (a.remote && (a.refreshDead || a.status === 'error')) return false;
      if (!this._matchesRequest(a, profile, requestInfo)) return false;
      if ((a.rateLimitedUntil || 0) > until && a.status === 'throttled') return false;
      if ((a.cooldownUntil || 0) > until) return false;
      if ((a.provisionalUpstreamUntil || 0) > until) return false;
      // Peak-hour hard bar (red-team r2 f3): peakCap 0 = never during the window, so
      // waiting cannot end in a serve. Judged at the END of the cap: a window that
      // closes before then still counts as soon.
      if (this._peakHardBarred(a, until)) return false;
      if (this._isSessionQuotaUnavailable(a, now)) return false;
      const w = this._weeklyRawState(a, now);
      return w !== 'exhausted' && w !== 'capped';
    });
  }

  /** The install's own move-over table, or null when none is saved (never edited): then the
   *  mode and the keys g, k, o decide through the code that has always read them, and
   *  nothing below changes. Cached per scheduler object and re-read when that object is
   *  replaced (the terminal saves a new scheduler block). */
  _moveTable() {
    const s = this.scheduler;
    const c = this._moveTableCache;
    if (c && c.s === s && c.raw === s.moveTable && c.mode === s.routingMode && c.keys === _legacyKeyStamp(s)) return c.table;
    // A saved table is the setting only where it differs from the cells its mode and keys
    // already produce. Equal cells leave the legacy router in charge, so editing a cell and
    // putting it back routes exactly as before (the 765 recorded decisions).
    const saved = readMoveTable(s);
    const preset = cellsFor({ ...s, moveTable: undefined });
    const table = saved && preset && !sameCells(saved.cells, preset) ? withEdits(saved, preset) : null;
    this._moveTableCache = { s, raw: s.moveTable, mode: s.routingMode, keys: _legacyKeyStamp(s), table, preset };
    return table;
  }

  /** The provider a chat BELONGS to (its row of the table): the provider that first served
   *  it, else the one its request names, else Claude. Never the provider it is temporarily on. */
  _chatProvider(requestInfo = {}) {
    // A linked pool that sent the pin knows the whole chat: its answer wins on this pool.
    if (requestInfo.linkOrigin) return requestInfo.linkOrigin;
    const refusal = this._effectiveIncompatible(requestInfo);
    if (refusal.incompatible && (refusal.homeProvider === 'zai' || refusal.homeProvider === 'kimi')) return refusal.homeProvider;
    const key = this._providerConversationKey(requestInfo);
    const recorded = key && this.conversationOrigin.get(key);
    if (recorded) return recorded;
    return this._requestedProvider(requestInfo);
  }

  /** Has a provider already served this chat (here, or on the pool that linked it)? The
   *  provider record is the one that survives a restart; the origin is in memory only. */
  _chatStarted(requestInfo = {}) {
    const key = this._providerConversationKey(requestInfo);
    return Boolean(requestInfo.linkOrigin || this._effectiveIncompatible(requestInfo).incompatible || (key && (this.conversationOrigin.get(key) || this.conversationProvider.has(key))));
  }

  /** The provider a request itself names: a real refusal's home, a named provider, a Codex
   *  profile, else Claude. Never the account that serves it. */
  _requestedProvider(requestInfo = {}) {
    const refusal = this._effectiveIncompatible(requestInfo);
    if (refusal.incompatible && (refusal.homeProvider === 'zai' || refusal.homeProvider === 'kimi')) return refusal.homeProvider;
    if (requestInfo.onlyProvider) return requestInfo.onlyProvider;
    if ((requestInfo.profile || '') === 'codex' || requestInfo.nativeCodexClient) return 'codex';
    // Z Code chats are GLM's, but one that Claude has been serving stays a Claude chat.
    if (requestInfo.client === 'zcode' && this.conversationProvider.get(this._providerConversationKey(requestInfo)) !== 'claude') return 'zai';
    return 'claude';
  }

  _crossProviderFallbackPolicy() {
    const p = this.scheduler.crossProviderFallbackPolicy;
    return (p === 'never' || p === 'always') ? p : 'when-exhausted';
  }

  /** Where the account order (account-order.js) puts this account for this request, as one
   *  number: lower is chosen first. `ignorePlace` leaves out local against cloud. */
  _effectivePriority(account, requestInfo = {}, now = Date.now(), ignorePlace = false) {
    // PEAK TIER (2026-08-18): a stride added AFTER the order, so a peak provider ranks
    // strictly below every non-peak account in EVERY routing mode with no per-mode branch.
    // The critical unlock deliberately does NOT touch this axis: priority dominates
    // score, so any unlock tier here would block same-family relief entirely. The
    // unlock's cross-class posture is enforced by the CONGESTION gate instead (an
    // idle provider has headroom → no pressure unlock → provider keeps serving), and
    // by the score cost (21 > reserve's max 19).
    const { rank, shared } = this._providerRank(account, requestInfo);
    // A provider that shares its rank with another competes on score alone.
    const own = shared || account.remote ? 0
      : Math.max(-499, Math.min(499, this._priority(account) - (FAMILY_PRIORITY[accountFamily(account)] ?? 0)));
    return (ignorePlace ? 0 : this._placeRank(account) * PLACE_STRIDE) + rank * PROVIDER_STRIDE + own
      + this._peakTier(account, now) * PEAK_TIER_STRIDE;
  }

  /** The order in force, re-read when the terminal saves another one. */
  _accountOrder() {
    const raw = this.scheduler.accountOrder;
    if (!this._accountOrderCache || this._accountOrderCache.raw !== raw) this._accountOrderCache = { raw, order: readAccountOrder(this.scheduler) };
    return this._accountOrderCache.order;
  }

  /** Does this provider rank above Claude while the shipped Claude → provider cell says When out? */
  _whenOutAboveClaude(provider) {
    const mode = this.scheduler.routingMode;
    if (mode === 'balance' || mode === 'prefer-claude') return false;
    const { providers } = this._accountOrder();
    if (providers.indexOf(provider) > providers.indexOf('claude')) return false;
    this._moveTable();
    return this._moveTableCache.preset?.claude?.[provider] === 'when-out';
  }

  /** Was this chat last answered by a Claude account, or first, after a restart? */
  _servedByClaude(requestInfo) {
    const last = this.conversationLastAccount.get(this._affinityKey(requestInfo));
    const account = last && this.accounts.find(a => a.name === last);
    return (account ? accountFamily(account) : this.conversationProvider.get(this._providerConversationKey(requestInfo))) === 'claude';
  }

  /** 0 for the place that comes first, 1 for the other; 0 for both without a preference. */
  _placeRank(account) {
    const { first } = this._accountOrder();
    return first === 'any' || (first === 'cloud') === Boolean(account.remote) ? 0 : 1;
  }

  /** The provider's place in the order for this request: { rank, shared }. The routing mode
   *  changes it: Balance puts every provider on one rank, Prefer <provider> puts that one
   *  first. Move-over cells on Anytime put the chat's own provider and those providers on one
   *  rank, the best any of them has. */
  _providerRank(account, requestInfo = {}) {
    const mode = this.scheduler.routingMode;
    // Z Code's own list holds in every mode, and Anytime cells do not level it.
    if (requestInfo.client === 'zcode') {
      const list = providersFor(this._accountOrder(), 'zcode');
      const at = list.indexOf(accountFamily(account));
      return { rank: at < 0 ? list.length : at, shared: false };
    }
    if (mode === 'balance') return { rank: 0, shared: true };
    const front = { 'prefer-claude': 'claude', 'prefer-zai': 'zai', 'prefer-kimi': 'kimi' }[mode];
    const { providers } = this._accountOrder();
    const rankOf = (family) => {
      if (family === front) return 0;
      const i = providers.indexOf(family);
      return 1 + (i < 0 ? providers.length : i);
    };
    const family = accountFamily(account);
    const alone = { rank: rankOf(family), shared: false };
    if (this._effectiveIncompatible(requestInfo).incompatible) return alone;
    const origin = this._chatProvider(requestInfo);
    const policy = this._movePolicy(account);
    const anytime = (to) => to !== origin && (policy?.edited.has(`${origin}>${to}`)
      ? policy.cells[origin]?.[to] === 'anytime'
      : mode === 'sticky' && (to === 'zai' || to === 'kimi') && this._claudeFallbackFor(to) === 'always');
    if (family !== origin && !anytime(family)) return alone;
    const partners = providers.filter(p => anytime(p) && this.accounts.some(a => a.enabled !== false && accountFamily(a) === p));
    return partners.length ? { rank: Math.min(rankOf(origin), ...partners.map(rankOf)), shared: true } : alone;
  }

  setProviderRoutingMode(mode) {
    if (!['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi', 'sticky'].includes(mode)) return false;
    this.scheduler.routingMode = mode;
    console.log(`[Maxpool] Routing mode set to "${mode}"`);
    return true;
  }

  // Legacy shim: nothing in src calls it any more. Maps to the new mode.
  setCrossProviderFallbackPolicy(policy) {
    if (!['never', 'when-exhausted', 'always'].includes(policy)) return false;
    this.scheduler.crossProviderFallbackPolicy = policy;
    // Map to the new mode so the binding/priority logic agrees.
    this.scheduler.routingMode = policy === 'always' ? 'balance' : policy === 'when-exhausted' ? 'prefer-claude' : 'sticky';
    console.log(`[Maxpool] Cross-provider fallback policy set to "${policy}" (routing mode: ${this.scheduler.routingMode})`);
    return true;
  }

  // Effective Anthropic-incompatibility for a request: the request's own transcript
  // verdict, OR a sticky latch on the session — set once a foreign server_tool_use
  // id is seen, or once Anthropic REJECTED the transcript on replay (react-and-heal
  // in server.js). Never downgrades, so a later no-tool follow-up turn stays
  // provider-pinned. Both the selector AND the retry oracle read this so they never
  // disagree. homeProvider is a SOFT hint (first foreign id shape) for 'never' only.
  _effectiveIncompatible(requestInfo = {}) {
    const sticky = requestInfo.sessionKey ? this.sessionPolicies.get(requestInfo.sessionKey) : null;
    return {
      incompatible: Boolean(requestInfo.anthropicIncompatible || sticky?.anthropicIncompatible),
      homeProvider: requestInfo.homeProvider || sticky?.homeProvider || null,
    };
  }

  /** Claude→provider policy for ONE provider. Unset follows the legacy global policy, except
   *  that GLM is in the default account order and so takes chats by default (unsetFallback). */
  _claudeFallbackFor(providerKey) {
    const per = this.scheduler.providers?.[providerKey]?.claudeFallback;
    const valid = new Set(['never', 'when-exhausted', 'always']);
    return valid.has(per) ? per : unsetFallback(providerKey, this._crossProviderFallbackPolicy());
  }

  /** Peak settings setter (TUI + config writes). Validates, spread-preserves sibling
   *  keys, clears the per-minute memo. Returns false on invalid input (no change). */
  setPeakSettingsForProvider(providerKey, { peakWindows, peakCap, peakDepreference, peakTimezone } = {}) {
    if (!providerKey) return false;
    const existing = this.scheduler.providers?.[providerKey] || {};
    const next = { ...existing };
    if (peakWindows !== undefined) {
      if (!Array.isArray(peakWindows)) return false;
      next.peakWindows = peakWindows;
    }
    if (peakCap !== undefined) {
      // The SAME coercion trap the read path documents: Number(null)/Number('')/
      // Number(false) are all 0 = the HARD BAR. A persisted 0 is then unreachable
      // by the read-path guard (typeof 0 === 'number'). Reject non-numbers here.
      if (typeof peakCap !== 'number' || !Number.isFinite(peakCap) || peakCap < 0 || peakCap > 1) return false;
      next.peakCap = peakCap;
    }
    if (peakDepreference !== undefined) next.peakDepreference = Boolean(peakDepreference);
    if (peakTimezone !== undefined) {
      // null = follow the machine's zone. A string must be a zone Intl accepts —
      // validate by construction so a typo is rejected here rather than silently
      // falling back at every routing decision.
      if (peakTimezone !== null) {
        if (typeof peakTimezone !== 'string') return false;
        try { new Intl.DateTimeFormat('en-US', { timeZone: peakTimezone }); } catch { return false; }
      }
      next.peakTimezone = peakTimezone;
    }
    const providers = { ...(this.scheduler.providers || {}) };
    providers[providerKey] = next;
    this.scheduler.providers = providers;
    this._peakCache = null;
    return true;
  }

  /** Machine-readable peak state for the status endpoint (SC9). Per provider:
   *  inPeak/endsAt/cap/depreference; plus which accounts are tier-1/2/barred. */
  peakSummary(now = Date.now()) {
    const providers = {};
    for (const a of this.accounts) {
      const family = accountFamily(a);
      if (providers[family]) continue;
      const { inPeak, endsAt, settings } = this._peakStateFor(family, now);
      // GLM and Kimi are always listed, as before; Claude and ChatGPT only once a peak window
      // is set for them (design 2.3), so the status of an install without one is unchanged.
      if (a.type !== 'provider' && !settings.windows.length) continue;
      providers[family] = { inPeak, endsAt, cap: settings.cap, depreference: settings.depreference };
    }
    return { providers };
  }

  // ── Peak-hour governance (2026-08-18) ─────────────────────────────────────────
  // Peak is a DERIVED, STATELESS overlay: a pure function of now + config. Never
  // persisted, never latched, never timer-driven — so sleep/wake, restart and the
  // zero-downtime reload need no recovery code. All peak predicates route through
  // these four helpers so the selector, the oracle and the TUI can never disagree.

  /** Merged peak settings for one provider family. A malformed cap falls back to the
   *  shipped default rather than throwing — but a malformed WINDOW yields `[]`, i.e.
   *  never peak, so a config typo degrades to today's behaviour instead of benching an
   *  account. Defaults resolve ONLY from scheduler.providers (seeded by the loadConfig
   *  migration / createDefaultConfig — see peak-window.js for why they must not live
   *  in DEFAULT_SCHEDULER). Resolved once per provider per minute via _peakStateFor. */
  _peakSettingsFor(providerKey) {
    const p = this.scheduler.providers?.[providerKey] || {};
    // Accept ONLY a real number. `Number(null)`/`Number('')`/`Number(false)`/`Number([])`
    // are all 0 — which is the HARD BAR — so a config carrying `peakCap: null` (the
    // natural JSON spelling of "no cap", and the very convention `peakTimezone: null`
    // uses in this same object) would silently bench every GLM account for 4h every
    // weekday. The window path already documents "a typo degrades to today's
    // behaviour"; the cap path must match it.
    const cap = typeof p.peakCap === 'number' && Number.isFinite(p.peakCap) ? p.peakCap : undefined;
    return {
      windows: Array.isArray(p.peakWindows) ? p.peakWindows : [],
      // null/absent ⇒ follow the MACHINE's local zone (wallClockIn's own default).
      // A string pins an IANA zone. Both are user-settable (2026-08-18).
      timezone: typeof p.peakTimezone === 'string' && p.peakTimezone ? p.peakTimezone : null,
      cap: cap === undefined ? DEFAULT_PEAK_CAP : Math.max(0, Math.min(1, cap)),
      depreference: p.peakDepreference !== false,
    };
  }

  /** {inPeak, endsAt, settings} for a provider family, memoized per UTC MINUTE (the
   *  evaluation is minute-stable by construction, so the memo is exact). Carrying the
   *  resolved settings in the same entry is what lets _peakTier / _peakHardBarred /
   *  peakSummary read them without re-resolving. Invalidated by the peak/provider
   *  setters, which are the only things that can change settings mid-minute. */
  _peakStateFor(providerKey, now = Date.now()) {
    const minute = Math.floor(now / 60_000);
    if (!this._peakCache || this._peakCache.minute !== minute) {
      this._peakCache = { minute, byProvider: new Map() };
    }
    let st = this._peakCache.byProvider.get(providerKey);
    if (!st) {
      const settings = this._peakSettingsFor(providerKey);
      st = { ...peakWindowState(settings.windows, now, settings.timezone), settings };
      this._peakCache.byProvider.set(providerKey, st);
    }
    return st;
  }

  /** WEEKLY utilization 0..1, or null when unreadable. The cap's basis (D2): TOTAL
   *  WEEKLY — deliberately NOT _weeklyRawState's max(providerSes, providerWk), which
   *  conflates the 5h session window with the weekly one. null (legacy TOKENS_LIMIT
   *  plan / weeklyAbsent) FAILS OPEN: unknown must never mean over-cap. Provider-only,
   *  like every peak predicate — OAuth accounts have no peak concept. */
  _peakWeeklyUtilization(account) {
    const wk = account?.type === 'provider' ? account?.quota?.providerWk : account?.quota?.unified7d;
    return wk != null ? clamp01(wk) : null;
  }

  /** SOFT cap: weekly utilization at/over the cap during peak ⇒ tier 2 (last-resort).
   *  cap >= 1 is "feature off" (SC4) — the strict < 1 guard also stops cap 1.0 firing
   *  at exactly util 1.0. cap === 0 is NOT handled here; it is the hard bar, a
   *  different mechanism entirely (utilization-independent). */
  _peakCapExceeded(account, settings) {
    if (!(settings.cap > 0 && settings.cap < 1)) return false;
    const util = this._peakWeeklyUtilization(account);
    if (util == null) return false;          // fail open
    return util >= settings.cap;
  }

  /** HARD bar: peakCap === 0.0 means "never use this provider during peak" (D4).
   *  Utilization is irrelevant — zero means zero. The ONLY peak predicate that gates
   *  ELIGIBILITY (_isAvailable); everything else is ranking. */
  _peakHardBarred(account, now = Date.now()) {
    if (!account) return false;
    const { inPeak, settings } = this._peakStateFor(accountFamily(account), now);
    return inPeak && settings.cap === 0;
  }

  /** 0 = unaffected · 1 = peak, de-preferred · 2 = peak + over the soft cap.
   *  Keyed by the account's family (design 2.3: a peak rule for any provider). A family
   *  with no window is 0 always: Claude, ChatGPT and Kimi by default (SC5). The cap is
   *  independent of depreference: turning depreference off must not disable the cap
   *  (both knobs exist, D7). */
  _peakTier(account, now = Date.now()) {
    if (!account) return 0;
    const { inPeak, settings } = this._peakStateFor(accountFamily(account), now);
    if (!inPeak) return 0;
    if (this._peakCapExceeded(account, settings)) return 2;
    return settings.depreference ? 1 : 0;
  }

  _isRequestCompatible(account, profile, requestInfo = {}) {
    const family = accountFamily(account);
    // Claude has no model by a GLM name: it would answer 404.
    if (requestInfo.client === 'zcode' && family === 'claude' && isGlmModel(requestInfo.model)) return false;
    const table = this._movePolicy(account);
    // An edited cell decides this move; every other move follows the mode and keys as before.
    let opened = false;
    if (table) {
      const refused = this._effectiveIncompatible(requestInfo);
      const unknownHome = refused.incompatible && !refused.homeProvider && account.type === 'provider';
      const decision = this._moveDecision(table, account, requestInfo);
      if (decision === 'deny' && !unknownHome) {
        // A table refusal is about this chat, never the row: a linked pool must not cool it.
        // A pool that named the chat's provider reads 'table' (this chat, this time); an older
        // one only knows 'ineligible'.
        if (requestInfo.pinAccount != null && account.name === requestInfo.pinAccount) requestInfo.pinRefusal ??= requestInfo.linkOrigin ? 'table' : 'ineligible';
        return false;
      }
      opened = decision === 'allow';
    }
    const pinnedFamily = opened ? null : this.pinnedSessionProvider(requestInfo);
    const only = pinnedFamily === 'codex' ? pinnedFamily : requestInfo.onlyProvider || (requestInfo.pinAccount ? null : pinnedFamily);
    if (only && family !== only) return false;
    if (family === 'codex') {
      if (requestInfo.nativeCodexClient) {
        if (account.codexAuth !== 'native' || account.remote || account.poolBenchedBy
          || !account.accountUuid || !account.codexAccountId) return false;
        if (requestInfo.nativeCodexOwner && nativeCodexOwnerIdentity(account) !== requestInfo.nativeCodexOwner) return false;
      }
      if ((!['all', 'codex'].includes(profile) && only !== 'codex') || requestInfo.codexCompatible !== true) return false;
      if (!codexModelFor(requestInfo, account)) return false;
      return !account.remote || String(requestInfo.path || '').startsWith('/v1/');
    }
    if (profile === 'codex' || !this._matchesProfile(account, profile)) return false;
    // A cloud mirror carries Anthropic-API traffic only (/v1/…). Browser noise
    // (favicon, stray GETs) must never be forwarded — on the remote it finds no
    // route, queues up to the hold window, and pins a link lease the whole time
    // (live-rehearsal 2026-10-29: 4 favicon GETs showed as "4 running").
    if (account.remote && !String(requestInfo.path || '').startsWith('/v1/')) return false;
    // A cloud mirror carries Anthropic-API traffic only (/v1/…). Browser noise
    // (favicon, stray GETs) must never be forwarded — on the remote it finds no
    // route, queues up to the hold window, and pins a link lease the whole time
    // (live-rehearsal 2026-10-29: 4 favicon GETs showed as "4 running"). This guard
    // used to key on the aggregate type:'pool' row; mirrors (account.remote) are the
    // only link rows now, so it moves to them.


    // Kimi (Moonshot) 400s on images Anthropic/GLM accept ("failed to decode
    // image") — and a provider 400 is TERMINAL (not retried to another account), so
    // an image request that fell back to Kimi FAILS the whole request. Keep image
    // requests off Kimi; they still route to GLM (handles images) + OAuth. If those
    // are all unavailable the request HOLDS/queues (recoverable) rather than 400ing.
    if (requestInfo.hasImage && account.provider === 'kimi') return false;

    // A large-context session: a provider already rejected THIS request with a
    // context-length 400. Deliberately REACTIVE — it never assumes a ceiling, it learns
    // one from an actual rejection, so it self-corrects as providers grow. That matters:
    // the old ~256K coding-endpoint cap is gone (verified 2026-08-02 — GLM 5.2 and Kimi
    // K3 both accepted a ~400K-token payload and both honoured the requested model id),
    // so this branch simply stops firing rather than needing a new constant.
    // Sticky per session (context only grows turn over turn) so no follow-up turn re-pays
    // the wasted attempt.
    if (account.type === 'provider' && this._isSessionLargeContext(requestInfo)) return false;

    const { incompatible, homeProvider } = this._effectiveIncompatible(requestInfo);
    const policy = this._crossProviderFallbackPolicy();

    if (incompatible) {
      // The transcript can't replay to Claude (a foreign server_tool_use id, or
      // content Anthropic rejected on replay) — provider accounts ONLY, regardless
      // of policy. Providers are lenient and accept each other's ids (GLM↔Kimi is
      // fine). Under 'never' we keep the session on its home provider ONLY when
      // providerCrossFallback is explicitly off; by default GLM↔Kimi crossing stays
      // allowed even under 'never' (that reliable direction is governed separately
      // from the Claude→provider policy).
      if (account.type !== 'provider' && account.type !== 'pool') return false;
      if (!opened && policy === 'never' && homeProvider && account.provider !== homeProvider
        && this.scheduler.providerCrossFallback === false) return false;
      return true;
    }

    if (opened) return true;
    // Compatible session — includes Kimi and GLM-without-server-tools, whose regular
    // tool_use ids pass Anthropic's loose validation, AND ordinary Claude sessions.
    // Under the new routing modes, providers are eligible whenever the mode allows
    // them to peer (balance + prefer-{zai,kimi}) or serve as fallback
    // (prefer-claude + sticky). The legacy per-provider `claudeFallback: 'never'`
    // gate only applies under 'sticky' — the old behaviour it was written for.
    if (account.type === 'provider') {
      const mode = this.scheduler.routingMode;
      // When out, for a provider the user ranks above Claude: the order no longer keeps a chat
      // Claude has served off it, so ask whether Claude has room, as an edited cell does. A
      // linked pin is not asked: the pool that sent it placed the chat by its own order.
      if (this._whenOutAboveClaude(family) && requestInfo.pinAccount == null
        && this._chatProvider(requestInfo) === 'claude' && this._servedByClaude(requestInfo)) {
        const scan = this._moveScan?.ri === requestInfo ? this._moveScan : null;
        return this._moveAllowed({ cells: { claude: { [family]: 'when-out' } } }, account, requestInfo, scan, 'claude');
      }
      // Balance and prefer-{zai,kimi}: providers are always eligible (scored, not gated).
      if (mode === 'balance' || mode === 'prefer-zai' || mode === 'prefer-kimi') return true;
      // Prefer-claude: providers serve as overflow. Still eligible — priority handles the
      // preference; an available Claude account always wins on priority.
      if (mode === 'prefer-claude') return true;
      // Sticky: the legacy per-provider gate applies — this is the mode it was written for.
      // It is about chats of other providers: a Z Code chat is GLM's own.
      if (!(requestInfo.client === 'zcode' && family === 'zai') && this._claudeFallbackFor(account.provider) === 'never') return false;
    }
    return true;
  }

  /** The edited table that decides moves to this row, or null when none does and the mode
   *  and the keys g, k, o decide. A local row follows this pool's table. A cloud row follows
   *  the serving pool's table when that pool reports an edited one; otherwise it follows this
   *  pool's MODE AND KEYS, never this pool's table. Validated on read; cached per status object. */
  _movePolicy(account) {
    if (!account.remote) return this._moveTable();
    // A mirror follows the serving pool's table only when that pool's own router would apply
    // one: it reports `mode: custom` exactly then (routing-settings.js: whenever a saved table
    // is edited). A pool with no edited table leaves its rows to this pool's rules, as before
    // the move-over table existed.
    const status = account.remote.link?.status;
    if (!status || typeof status !== 'object') return null;
    this._reportedPolicies ??= new WeakMap();
    if (!this._reportedPolicies.has(status)) {
      // `custom` is the serving pool's own word that ITS router applies this table
      // (routing-settings.js), so every cell of it is the rule for its rows here. This pool
      // does not re-derive "which cells are edits": the other pool may edit against a starting
      // table this pool cannot see (a new install's default), and a cell it set to Never would
      // then be missed (council, final round 2026-12-22).
      const r = readReportedSettings(status);
      const t = r?.mode?.value === 'custom' ? r.moveTable : null;
      this._reportedPolicies.set(status, t ? withEdits(t, null) : null);
    }
    return this._reportedPolicies.get(status);
  }

  // Scope the availability snapshot to ONE synchronous selector/oracle call.
  // In particular a retry can have different exclusions, and queue polls see
  // newly freed slots. A scan only looks at own-family candidates, so does not
  // depend on whether any cross-family destination has room.
  _withMoves(ri, excluded, now, run) {
    if (!this._moveTable() && !this._whenOutAboveClaude('zai') && !this._whenOutAboveClaude('kimi')
      && !this.accounts.some(a => a.remote && this._movePolicy(a))) return run();
    const previous = this._moveScan;
    this._moveScan = { ri, excluded, now, origin: this._chatProvider(ri) };
    try { return run(); } finally { this._moveScan = previous; }
  }

  /** What an edited table says about moving this chat to `account`: 'legacy' when the cell
   *  is not edited (the mode and keys decide, through their own code), else 'allow' or
   *  'deny'. Inside one provider the table says nothing. */
  _moveDecision(table, account, ri) {
    const family = accountFamily(account);
    const scan = this._moveScan?.ri === ri ? this._moveScan : null;
    const origin = scan?.origin ?? this._chatProvider(ri);
    if (origin === family || !table.edited.has(`${origin}>${family}`)) return 'legacy';
    return this._moveAllowed(table, account, ri, scan, origin) ? 'allow' : 'deny';
  }

  /** The cell's answer for a chat of `origin`, a different provider; `scan` is the selection
   *  this question belongs to, or null outside one. Asked by _moveDecision only. */
  _moveAllowed(table, account, ri, scan, origin) {
    const cell = cellOf(table.cells, origin, accountFamily(account));
    if (cell !== 'when-out') return cell === 'anytime';
    if (!scan || scan.checking) return true; // shape-only queries outside selection
    // The table is about chats that move. A chat no provider has served yet is placed by the
    // account order. A cloud row is still checked: the serving pool checks it again.
    if (!account.remote && ri.pinAccount == null && !this._chatStarted(ri)) return true;
    // A chat already warm on this account is not moving: the cell does not send it back.
    if (this._warmOn(account, ri)) return true;
    // "Out" is judged where the order would look first: local GLM comes before cloud Claude
    // when local accounts come first, so only local Claude has to be out for it.
    const place = this._placeRank(account);
    scan.room ??= [];
    if (scan.room[place] == null) {
      scan.checking = true;
      try {
        // A linked pin names a destination, not the complete inventory of its
        // origin. Check that inventory without permitting a different pin.
        const probe = ri.pinAccount == null ? ri : { ...ri, pinAccount: null, pinSetActive: null, queueAdmitted: true };
        scan.room[place] = this.accounts.some(a => accountFamily(a) === origin && !scan.excluded.has(a.index)
          && this._placeRank(a) <= place
          && !(ri.pinAccount != null && a.remote)
          && this._matchesRequest(a, ri.profile || 'claude', probe)
          && !this._recentlyRefusedBusy(a, scan.now)
          && (ri.pinAccount == null || (a.inFlight || 0) < this.pinDepthLimit(a, scan.now))
          // A provider kept for last resort (weekly critical) counts as out, as the mode
          // ladders always treated it: its first pass admits healthy and reserve rows only.
          && this._isAvailable(a, { allowWeeklyReserve: true, allowWeeklyCritical: false,
            model: this._availabilityModel(a, ri), now: scan.now }));
      } finally { scan.checking = false; }
    }
    return !scan.room[place];
  }

  rememberMessageRoute(id, provider, model) {
    if (!['codex', 'zai', 'kimi'].includes(provider) || typeof id !== 'string' || id.length > 300
      || typeof model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,100}$/i.test(model)) return;
    lruSet(this.recentMessageRoutes, id, { provider, model });
  }

  /** A request only a Claude account can answer, such as Claude Code's connector list
   *  (GET /v1/mcp_servers): GLM and Kimi return 404 for it. It goes to a Claude account
   *  whenever one can take it now; with none, it routes as before.
   *  It is not a chat turn: it claims no account for its person, never binds a chat, nor
   *  touches the binding of one whose home or current account is another provider's (a chat
   *  waiting out GLM's peak on Claude). A pin, a named provider and the terminal's profile
   *  still win. */
  preferClaudeEndpoint(requestInfo) {
    if (!CLAUDE_ONLY_PATH.test(requestInfo.path || '') || requestInfo.pinAccount != null || requestInfo.onlyProvider) return;
    const bound = this._sessionBinding(requestInfo.sessionKey);
    const onClaude = (name) => this.accounts.some(a => a.name === name && accountFamily(a) === 'claude');
    const sessionKey = bound && onClaude(bound.homeName) && onClaude(bound.currentName) ? requestInfo.sessionKey : null;
    if (!this.hasAvailableRoute({ ...requestInfo, sessionKey, onlyProvider: 'claude' })) return;
    Object.assign(requestInfo, { sessionKey, onlyProvider: 'claude', claudeEndpoint: true });
  }

  _noteRequestPolicy(requestInfo = {}) {
    if (!requestInfo.sessionKey) return;
    if (requestInfo.requiresAnthropicThinkingIntegrity) {
      this.markSessionThinkingProtected(requestInfo.sessionKey, requestInfo.model);
    }
    if (requestInfo.anthropicIncompatible) {
      this.markSessionIncompatible(requestInfo.sessionKey, requestInfo.homeProvider);
    }
    if (requestInfo.largeContext) {
      this.markSessionLargeContext(requestInfo.sessionKey);
    }
  }

  // Latch a session as Anthropic-incompatible (a foreign server_tool_use id, or a
  // transcript Anthropic rejected on replay). Sticky + never-downgrades so the
  // session stays provider-pinned across later follow-up turns.
  markSessionIncompatible(sessionKey, homeProvider = null) {
    if (!sessionKey) return;
    const existing = this.sessionPolicies.get(sessionKey) || {};
    if (!existing.anthropicIncompatible) {
      console.log(`[Maxpool] Session "${sessionKey}" is Anthropic-incompatible (${homeProvider || 'provider'} transcript) — pinned to GLM/Kimi`);
    }
    this.sessionPolicies.set(sessionKey, {
      ...existing,
      anthropicIncompatible: true,
      homeProvider: existing.homeProvider || homeProvider || null,
    });
  }

  // Latch a session as large-context: a provider (the GLM/Kimi coding endpoint, fixed
  // ~256K) rejected a request with a context-length 400 that only a 1M Claude can hold.
  // Sticky + never-downgrades so every follow-up turn (context only grows) skips the
  // too-small providers instead of re-paying a wasted 400. Cleared only by a new session.
  markSessionLargeContext(sessionKey) {
    if (!sessionKey) return;
    const existing = this.sessionPolicies.get(sessionKey) || {};
    if (!existing.largeContext) {
      console.log(`[Maxpool] Session "${sessionKey}" exceeds provider context limits — pinned to Claude (GLM/Kimi benched for this session)`);
    }
    this.sessionPolicies.set(sessionKey, { ...existing, largeContext: true });
  }

  // Latch a session whose transcript carries provider-authored thinking blocks Anthropic
  // rejects. Without this the repair is per-REQUEST: the client resends the whole poisoned
  // history every turn, so each turn pays another rejected round-trip before the strip
  // (measured: ~9 rejections per contaminated session). Sticky → later turns are stripped
  // BEFORE the first attempt. In-memory only, like the other session policies.
  markSessionThinkingContaminated(sessionKey) {
    if (!sessionKey) return;
    const existing = this.sessionPolicies.get(sessionKey) || {};
    if (!existing.thinkingContaminated) {
      console.log(`[Maxpool] Session "${sessionKey}" carries provider-authored thinking — stripping it up front from now on`);
    }
    this.sessionPolicies.set(sessionKey, { ...existing, thinkingContaminated: true });
  }

  /** Release a session pinned provider-only by an earlier turn. The incompatible latch is
   *  deliberately sticky (it never downgrades), which is right while the transcript really
   *  is unrepairable — but a repaired body IS replayable on Claude, so the pin must lift
   *  or every previously-broken session stays exiled forever. */
  clearSessionIncompatible(sessionKey) {
    if (!sessionKey) return;
    const existing = this.sessionPolicies.get(sessionKey);
    if (!existing?.anthropicIncompatible) return;
    this.sessionPolicies.set(sessionKey, { ...existing, anthropicIncompatible: false });
    console.log(`[Maxpool] Session "${sessionKey}" repaired — Claude routes re-enabled`);
  }

  /** Remember the effort level a MODEL actually accepted for this session, so later turns
   *  apply it up front. The client resends the same rejected setting every turn, so without
   *  this each turn pays a rejected round-trip AND charges a consecutive-failure to whichever
   *  account ate it — deprioritising a perfectly healthy account for a client-side setting.
   *  Keyed by model: opus-4-5 takes 'high' while opus-4-1 takes no effort at all. */
  markSessionEffort(sessionKey, model, effort) {
    if (!sessionKey || !model) return;
    const existing = this.sessionPolicies.get(sessionKey) || {};
    this.sessionPolicies.set(sessionKey, { ...existing, effortFix: { model, effort } });
  }

  getSessionEffort(sessionKey, model) {
    if (!sessionKey || !model) return undefined;
    const fix = this.sessionPolicies.get(sessionKey)?.effortFix;
    return fix && fix.model === model ? fix : undefined;
  }

  isSessionThinkingContaminated(sessionKey) {
    if (!sessionKey) return false;
    return Boolean(this.sessionPolicies.get(sessionKey)?.thinkingContaminated);
  }

  _isSessionLargeContext(requestInfo = {}) {
    if (requestInfo.largeContext) return true;
    if (!requestInfo.sessionKey) return false;
    return Boolean(this.sessionPolicies.get(requestInfo.sessionKey)?.largeContext);
  }

  // Marks a session as containing Anthropic signed thinking. This no longer bars
  // provider fallback (a lenient provider accepts an Anthropic signature) — it only
  // keeps the session's live cross-account MIGRATION on Claude (the rebalance guard),
  // so a signed block isn't needlessly shuttled to a provider mid-session.
  markSessionThinkingProtected(sessionKey, model = null) {
    if (!sessionKey) return;
    const existing = this.sessionPolicies.get(sessionKey) || {};
    this.sessionPolicies.set(sessionKey, {
      ...existing,
      requiresAnthropicThinkingIntegrity: true,
      model: existing.model || model || null,
    });
  }

  _requiresAnthropicThinkingIntegrity(requestInfo = {}) {
    if (requestInfo.requiresAnthropicThinkingIntegrity) return true;
    if (!requestInfo.sessionKey) return false;
    return Boolean(this.sessionPolicies.get(requestInfo.sessionKey)?.requiresAnthropicThinkingIntegrity);
  }

  /**
   * Per-selection context shared across the candidate loop so each account's
   * recent-load *share* can be computed against the live fleet total exactly
   * once (rather than O(N) per candidate).
   */
  _scoringContext() {
    const now = Date.now();
    // Denominator for the recent-load *share* term: the primary OAuth pool we
    // balance across. Exclude disabled accounts (never selectable) and provider
    // fallbacks (last-resort, not part of the spread) so a busy provider can't
    // shrink the share signal for the OAuth accounts.
    let fleetRecentWeight = 0;
    for (const account of this.accounts) {
      if (account.enabled === false || account.type === 'provider') continue;
      fleetRecentWeight += this._loadSummary(account, this.scheduler.spreadWindowMs, now).weight;
    }
    return { now, fleetRecentWeight };
  }

  /**
   * Routing cost — lower is preferred. Composed of independent forces rather
   * than a single quota ratio:
   *   - concurrency: never pile concurrent streams on one account (dominant when busy)
   *   - scarcity:    quota *rate* pressure — high only when an account would burn out
   *                  before its window resets; ~0 for a near-reset account with quota
   *                  left (use-it-or-lose-it), so that account is drained, not avoided
   *   - spread:      recent-load share, so sequential traffic rotates off whoever
   *                  served last instead of funnelling onto the lowest-quota account
   *   - ramp:        ease a just-recovered account back in instead of slamming it
   *   - failures:    direct per-account backoff after errors
   */
  /** R7 (owner, 2026-11-13 — task-2026-11-13-maxpool-hold-resets-when-pool-has-room):
   *  how many OTHER accounts in THIS pool have room to absorb the load while the
   *  GENERAL weekly wall claim waits for the account's free weekly refill (< 24h
   *  out). General only (red-team r3): model walls are never held, so there is no
   *  per-model count. The number
   *  feeds decideClaudeWithReason's hold gate (opts.peersWithRoom), so it must be
   *  computed LIVE from current account state — the hold re-evaluates every sweep.
   *  Conservative per peer: only a FRESH (≤ CLAIM_FRESH_MS) reading counts — the usage
   *  check's, or for Claude the one a live reply carried (_peerReadingFresh),
   *  every disqualifier means "cannot confirm room" (claim, never hold on a guess):
   *   - serves the SAME traffic (red-team r3 #4, r4 #5): counted PER routing profile
   *     self serves, by the router's own _matchesProfile, and the THINNEST profile
   *     decides — every kind of traffic the walled account carries needs its own
   *     roomy peers (a peer serving only 'all' takes none of its 'claude' requests).
   *     A self that serves no profile has no confirmed room (0).
   *   - routable NOW: enabled, not throttled/error/exhausted, not pool-benched
   *     (a benched local copy is counted through its cloud mirror, never twice),
   *     not auth/subscription-dead. A cloud MIRROR row counts like a local one,
   *     judged on the cloud's exported state; its freshness is the cloud's own
   *     quota.lastProbeOkAt (an older cloud that sends none = unknown = not counted).
   *   - weekly util (unified7d) leaves ≥ POLICY.holdPeerWeeklyRoom to the peer's
   *     weekly ceiling — its effective usage cap, else 1.0 (uncapped: below the 0.65
   *     `soft` tier the router already spreads load at). Red-team #4: room is
   *     measured to the CAP, so a 0.70 cap at 0.64 is not room.
   *   - 5h util (unified5h) leaves ≥ POLICY.holdPeerSessionRoom to the peer's
   *     session bench (_sessionBenchThreshold: its 5h cap, else the 0.90 switch
   *     threshold) — a session-benched account absorbs nothing.
   *   - a DIFFERENT identity (accountUuid/credential fingerprint) — not this same
   *     account under a second name; peers sharing one capacity group (two local
   *     names, or a mirror and its org-less twin, for one subscription) count ONCE
   *     (red-team #6).
   *   - every ACTIVE model bucket the peer reports also has ≥ holdPeerWeeklyRoom
   *     left (red-team #1) — the walled account serves no model at all, so a peer
   *     whose Fable is exhausted/full (or 429-marked, or unreadable) would leave
   *     Fable with no route for up to a day. An inactive bucket binds nothing (the
   *     router's _scopedExhausted rule).
   *   - a RESOLVABLE identity (red-team r2 #4): a peer whose capacityIdentity is
   *     null is unknown capacity and is not counted; one equal to self's is self
   *     (or self under a second name). Self itself is excluded by the same check —
   *     its identity is either null or its own.
   *  Returns a plain integer (the minimum over self's profiles); the POLICY decides
   *  sufficiency (holdMinPeers × holders). */
  countPeersWithRoom(self, now = Date.now()) {
    if (self?.provider === 'zai') {
      const selfGroup = new Set(this.capacityGroupOf(self));
      const groups = new Set();
      for (const peer of this.accounts) {
        if (peer.provider !== 'zai' || selfGroup.has(peer) || !peer.enabled || peer.poolBenchedBy
          || peer.status !== 'active' || peer.refreshDead || peer.subscriptionGone || peer.quota?.noPlan
          || peer.cooldownUntil > now || peer.remoteCooldownUntil > now || !this.capacityIdentity(peer)) continue;
        if (peer.remote && (!peer.remote.link?.lastOkAt || peer.remote.link.lastError)) continue;
        if (Object.entries(self.modelMap || {}).some(([slot, model]) => peer.modelMap?.[slot] !== model)) continue;
        const q = peer.quota || {};
        if (!(q.lastProbeOkAt > 0 && q.lastProbeOkAt <= now && now - q.lastProbeOkAt <= CLAIM_FRESH_MS)) continue;
        if ((!q.weeklyAbsent && !(Number.isFinite(q.providerWk) && q.providerWk <= (this._effectiveCap(peer, 'wk', now) ?? 1) - POLICY.holdPeerWeeklyRoom))
          || !(Number.isFinite(q.providerSes) && q.providerSes <= this._sessionBenchThreshold(peer, now) - POLICY.holdPeerSessionRoom)
          || !this._isAvailable(peer, { now })) continue;
        groups.add(Math.min(...this.capacityGroupOf(peer).map(a => a.index)));
      }
      return groups.size;
    }
    // Peers are deduped by capacity GROUP, not identity string: an org-less twin
    // of the same subscription (uuid:U vs uuid:U:org) groups with self and must
    // never count as a second roomy member of the pool.
    const selfGroup = new Set(this.capacityGroupOf(self));
    const family = self?.provider === 'codex' ? 'codex' : 'claude';
    const selfProfiles = self?.profiles || ['claude', 'all'];
    const ownModels = family === 'codex' ? self.quota?.codexModels ?? self.codexModels : null;
    const roomLeft = (util, ceiling, room) => Number.isFinite(util) && util <= ceiling - room;
    const roomy = [];
    for (const p of this.accounts) {
      const id = this.capacityIdentity(p);
      if (id == null || selfGroup.has(p)) continue;
      if (p.type !== 'oauth' || p.enabled === false || accountFamily(p) !== family) continue;
      if (family === 'codex') {
        const peerModels = p.quota?.codexModels ?? p.codexModels;
        // Codex threads stay on this provider, and accounts can have different
        // entitlements. An unknown or incomplete model set cannot cover a hold.
        if (!ownModels?.length || !peerModels?.length
          || ownModels.some(model => !peerModels.some(peer => peer.slug === model.slug))) continue;
      }
      // A benched local copy is skipped; its identity is counted through the cloud
      // MIRROR of the same account (one peer per capacity group, below).
      if (p.poolBenchedBy) continue;
      if (p.refreshDead || p.subscriptionGone) continue;
      if (p.status === 'throttled' || p.status === 'error' || p.status === 'exhausted') continue;
      if (p.cooldownUntil && p.cooldownUntil > now) continue;
      // A cloud MIRROR carries the cloud's own exported state (status, refreshDead,
      // quota incl. the cloud's lastProbeOkAt, cap, cap-lift) — judged below by the
      // same gates as a local row. Its cooldown is the cloud's, copied separately.
      if (p.remote && p.remoteCooldownUntil && p.remoteCooldownUntil > now) continue;
      const q = p.quota || {};
      const wkCeiling = this._effectiveCap(p, 'wk', now) ?? 1;
      if (!roomLeft(q.unified7d, wkCeiling, POLICY.holdPeerWeeklyRoom)) continue;
      // A peer whose provider reports no five-hour window has no session limit to keep
      // room under, so its weekly alone decides. Codex: codexFiveHourAbsent. Claude:
      // fiveHourAbsent with no 5h reading on record (measured 2026-12-21: Anthropic's
      // headers and usage read carry the weekly window only). Without the Claude half no
      // Claude peer ever counted, and every banked reset was spent at the weekly wall.
      const noSessionLimit = family === 'codex'
        ? q.codexFiveHourAbsent === true
        : q.fiveHourAbsent === true && q.unified5h == null;
      // Fresh only: a peer nobody has measured lately is unknown capacity, and unknown
      // capacity must not hold a claim.
      if (!this._peerReadingFresh(q, family, noSessionLimit, now)) continue;
      if (!noSessionLimit
        && !roomLeft(q.unified5h, this._sessionBenchThreshold(p, now), POLICY.holdPeerSessionRoom)) continue;
      if (family === 'codex' && Object.values(q.codexScopedFiveHour || {}).some(e => e && !roomLeft(e.utilization, 1, POLICY.holdPeerSessionRoom))) continue;
      const buckets = Object.values(q.scopedWeekly || {}).filter(e => e && e.isActive !== false);
      if (buckets.some(e => !roomLeft(e.utilization, 1, POLICY.holdPeerWeeklyRoom))) continue;
      // One peer per capacity GROUP (lowest member index as its key): an org-less twin
      // of the same login, or a mirror + a second mirror of it, is one subscription.
      roomy.push({ p, key: Math.min(...this.capacityGroupOf(p).map(x => x.index)) });
    }
    if (!selfProfiles.length) return 0;
    return Math.min(...selfProfiles.map(pr =>
      new Set(roomy.filter(({ p }) => family === 'codex' || this._matchesProfile(p, pr)).map(({ key }) => key)).size));
  }

  /** Is a peer's room reading recent enough to hold a claim on? The usage check's own
   *  reading (≤ CLAIM_FRESH_MS) always was. A Claude reply carries the same weekly number,
   *  so a peer serving right now is measured by its replies while its check is behind
   *  (2026-12-22: the shared usage endpoint answered 429, checks came 7–8 minutes apart,
   *  and a reset was spent while four accounts with room were serving). Its five-hour
   *  number must come from a reply too when the account has that window, and the last
   *  check must be within POLICY.holdPeerProbeMaxMs: only the check reads per-model
   *  buckets. */
  _peerReadingFresh(q, family, noSessionLimit, now) {
    const within = (at, ms) => Number.isFinite(at) && now - at <= ms;
    if (family === 'codex') return within(q.codexWeeklyReadingAt, CLAIM_FRESH_MS);
    if (within(q.lastProbeOkAt, CLAIM_FRESH_MS)) return true;
    return within(q.weeklyHeaderAt, CLAIM_FRESH_MS)
      && (noSessionLimit || within(q.fiveHourReadAt, CLAIM_FRESH_MS))
      && within(q.lastProbeOkAt, POLICY.holdPeerProbeMaxMs);
  }

  // ── R7 hold register (red-team r2 #1/#2) ──────────────────────────────────
  // account._wallHold = { at, refillAt } is stamped whenever either claim path HOLDS the
  // GENERAL weekly wall (the only wall R7 holds — red-team r3). It is live only
  // while the hold still describes reality — see isHoldingWall — so a general
  // claim, the refill or leaving the wall retires it without any clearing code.

  /** Record that `account`'s general weekly wall claim was held, and WHICH refill
   *  it waits for (red-team r4 #4). */
  noteWallHold(account, now = Date.now()) {
    if (account) account._wallHold = { at: now, refillAt: account.quota?.unified7dReset ?? null };
  }

  /** Is `account` holding its general weekly wall RIGHT NOW? A stamped hold that no
   *  claim CLEARING the general weekly has superseded (lastFullGeneralClaimAt before
   *  the stamp — a Fable claim refills nothing the hold waits on, red-team r3 #3; a
   *  give-back claim retires it only through the live reading below, r5 #1), on an
   *  enabled, live (r5 #2), locally-owned account still at the wall with its refill
   *  still ahead — and that refill is still the one it waited for (a later window is
   *  a new wall, not this hold; holdRefillSlackMs absorbs the two sources' reading
   *  precision). */
  isHoldingWall(account, now = Date.now()) {
    const h = account?._wallHold;
    if (!h || account.enabled === false || account.poolBenchedBy) return false;
    if (account.refreshDead || account.subscriptionGone) return false;   // a dead account serves nothing to hold for
    if (account.lastFullGeneralClaimAt != null && account.lastFullGeneralClaimAt >= h.at) return false;
    const q = account.quota || {};
    if (!(q.unified7dReset <= h.refillAt + POLICY.holdRefillSlackMs)) return false;
    // EXACT LIMIT: a hold is live only AT the limit. There is no hold from below it any
    // more (the early claim was removed), so a stamp never makes an account under the
    // limit count as a wall holder against the pool budget.
    return Number.isFinite(q.unified7d) && q.unified7d >= CLAUDE_WALL_WEEKLY && q.unified7dReset > now;
  }

  /** The walls a hold must budget for: every OTHER account holding now, plus
   *  `self` (the wall being decided). Feeds wallClaimHeld's holdersInPool. */
  countHoldingWalls(self, now = Date.now()) {
    // Cloud mirrors are peers in countPeersWithRoom, so the cloud's OWN holds draw on the
    // same spare capacity and count as holders here (review 2026-11-16, cluster 6) —
    // else two pools each budget the same roomy cloud accounts. A mirror of self's own
    // capacity group is self, never a second holder. An older cloud exports no
    // wallHolding, so it adds none (the previous behaviour).
    const selfGroup = new Set(this.capacityGroupOf(self).map(x => x.index));
    const family = accountFamily(self);
    const remoteHolders = this.accounts.filter(a => a !== self && accountFamily(a) === family && a.remote && a.enabled !== false
      && a._remoteWallHolding === true && !selfGroup.has(a.index)).length;
    return 1 + this.accounts.filter(a => a !== self && accountFamily(a) === family && this.isHoldingWall(a, now)).length + remoteHolders;
  }

  /** The sanitized banked-reset expiry the account table shows for `account`: the cloud's
   *  own summary for a mirror row, this pool's for a row it owns. Null = unknown (never
   *  read, too old, or an account whose rows this pool cannot see). */
  codexResetExpiryFor(account, now = Date.now()) {
    const summary = account?.remote ? account.remoteCodexResetExpiry : this.codexResetExpiry?.(account, now);
    return summary && Number.isFinite(summary.checkedAt) && now - summary.checkedAt <= LISTING_FRESH_MS ? summary : null;
  }

  /**
   * Does this account hold a banked reset that can actually lift its BINDING limit?
   * Claude grants: usable, not paused, unexpired. z.ai cards: unexpired five-hour cards
   * always count; weekly cards count only when the account HAS a weekly limit (a legacy
   * plan has none — z.ai support, 2026-10-03 — so a weekly card there lifts nothing).
   * Disabled accounts never count (owner gate R0). Display state only otherwise.
   */
  _holdsUsableReset(account, now = Date.now()) {
    if (!account || account.enabled === false) return false;
    if (account.refreshDead || account.subscriptionGone) return false;   // C4: a dead account can never spend
    // A spent/unknown listing holds nothing (C4: only a reset C1/C3 could spend).
    const grants = account.resetGrants?.grants || [];
    const listingFresh = account.resetGrants && account.resetGrants.stale !== true;
    // appliesTo is the ONE scope answer (C4): only a grant that can refill a WEEKLY
    // limit counts — session-only and unmapped-scope grants are never claimed, so
    // they earn no routing discount.
    if (grants.some(g => g && g.usableNow !== false && !g.paused && !g.blocking && !g.unavailableReason
      && (g.endsAt == null || g.endsAt > now) && (g.resetsLeft ?? 1) > 0
      && appliesTo(g).some(s => s !== 'session'))) return listingFresh;
    const cards = account.resetCards;
    if (!cards || cards.stale === true) return false;
    const live = c => c && !c.expired && (c.expiresAt == null || c.expiresAt > now);
    if ((cards.fiveHour || []).some(live)) return true;
    const hasWeeklyLimit = account.quota?.providerWk != null || account.quota?.providerWkReset != null;
    return hasWeeklyLimit && (cards.weekly || []).some(live);
  }

  _resetMultiplier(account, now = Date.now()) {
    const d = Number(this.scheduler.resetBoostDiscount) || 0;
    if (d <= 0) return 1;
    // C3/C4 (pre-mortem #10): NO discount while the cap lift is active — a lifted
    // reset-holder must attract ORDINARY share, not be preferred from 10% upward
    // (which would pile traffic onto ~10 accounts and 429 them).
    if (this.capLiftActive(account, now)) return 1;
    return this._holdsUsableReset(account, now) ? 1 - Math.min(d, 0.9) : 1;
  }

  _scoreTerms(account, requestInfo = {}, ctx = null, criticalUnlock = null, holderName = undefined) {
    const now = ctx?.now ?? Date.now();
    // CACHE AFFINITY — see _cacheAffinity.
    const affinity = this._cacheAffinity(account, requestInfo, criticalUnlock, holderName);
    const reqWeight = Math.max(1, requestInfo.weight || 1);
    // POOL LINK scores as the cloud's WORST-case load (owner 2026-10-29: "the team
    // pool will respect the accounts within it... included in the balancing act").
    // The link row's inFlight is mirrored from the remote status poll, so the
    // concurrency term already treats one link request as N remote requests.
    // A cloud mirror's depth includes OTHER teammates' live load on that same cloud
    // account (mirrored from the link poll), so every routing term below — the
    // unchanged balancing logic — sees it as busy as it really is.
    // Other teammates' load in WEIGHT units (the cloud's activeWeight minus ours, 2026-11-15);
    // an older cloud that omits activeWeight falls back to its in-flight count.
    const remoteLoadW = Number.isFinite(account._remoteOtherWeight) ? account._remoteOtherWeight : (account._remoteOtherLoad || 0);
    const inflight = account.activeWeight + reqWeight + remoteLoadW;
    const refillMult = this._fastRefillMultiplier(account);

    // DOMINANT term: in-flight concurrency. Short-term throttling is driven by
    // how many requests pile on one account, so least-loaded-first spread is
    // the primary objective.
    // FAST-REFILL (2026-08-29 extension): in the LIVE regime this term (plus the
    // capPenalty below) is what actually sets the equilibrium share — requests
    // run 18-27s at weight 10-50, so in-flight dwarfs every balancing term.
    // Measured 2026-08-28 post-v1.18.0: a spread-only discount left the
    // unlimited account at parity (12 of 56 GLM switches, share 0.24x). The
    // linear term is BALANCING (it shares load), so it carries the discount;
    // the steep past-D floor, the hard request gate, cooldowns and failure
    // backoff are the anti-dogpile machinery and are handled below.
    const concurrency = inflight * this.scheduler.concurrencyWeight * refillMult;

    // Steep soft cap past depth D — the throttle safety floor. No single
    // account absorbs a deep concurrent burst no matter how "cheap" it looks. A
    // RESERVE account gets a tighter D (reserveConcurrencyTarget) so its capPenalty
    // bites sooner — load fans out across the fleet before a low-quota account is
    // dogpiled toward a 429.
    const weeklyState = this._weeklyRawState(account);
    // An UNLOCKED critical account is the lowest-headroom tier of all — it gets the
    // same tight target as reserve (red team finding A: inheriting the looser
    // per-account target removed the anti-dogpile cap exactly where quota is lowest).
    const concTarget = this._softTarget(account, (weeklyState === 'reserve' || (weeklyState === 'critical' && criticalUnlock))
      ? this.scheduler.reserveConcurrencyTarget
      : this.scheduler.perAccountConcurrencyTarget);
    // FAST-REFILL (2026-08-29): carries the discount for the same reason as the
    // linear term — at live weights every account sits past D, so the marginal
    // in-flight price IS capPenalty; discounting one without the other changes
    // nothing. The floor stays STEEP in absolute terms (≥ capPenaltyWeight*mult
    // per unit, still >2x the largest balancing term at the max discount) and
    // the hard per-account request gate (safetyMaxActivePerAccount), cooldowns
    // and failurePenalty remain undiscounted backstops.
    // SAFETY TERM — carries fastRefill's discount but NOT soak's (2026-09-26). The
    // past-D floor is what forces load to fan out before an account is dogpiled toward
    // a 429. Under soakDiscount 0.9 a discounted floor is 10x weaker, and the
    // production-shaped simulation (RTT 20s, weight 50) showed the consequence: the
    // unlimited account wins EVERY pick until the weekly-limited sibling is fully
    // starved — the account then rides at extreme in-flight depth and eats 429s, the
    // exact outcome the floor exists to prevent. A soak preference should change WHERE
    // traffic goes at equal depth, not how deep one account is allowed to stack.
    const safetyMult = this.scheduler.soakDiscount < 1
      ? this._fastRefillMultiplier(account, { capFloor: true }) : refillMult;
    const capPenalty = this.scheduler.capPenaltyWeight
      * Math.max(0, inflight - concTarget) * safetyMult;

    // Burn-pace COST only (demoted from the old dominant scarcity×6 term): a
    // soft de-preference of accounts burning ahead of an even pace. Never a bench.
    // FAST-REFILL DISCOUNT: applied to the pace and utilization terms for an
    // account whose only cap is a fast-refilling session window — see the
    // DEFAULT_SCHEDULER block for the full rationale (refillMult computed above).
    // RESET-AWARE: discounts the three BALANCING terms only (see resetBoostDiscount).
    const resetMult = this._resetMultiplier(account, now);
    const paceCost = this._accountScarcity(account, now) * this.scheduler.paceCostWeight * refillMult * resetMult;

    // RAW utilization cost — direct, not pace-adjusted. The pace cost above discounts
    // by how far into the window you are, so an account at 80% with 2h left is only
    // "slightly ahead of pace" → tiny cost. That's right for avoiding premature
    // benching, but wrong for load balancing: an account at 80% should be clearly less
    // attractive than one at 10% even if both are "on pace". Measured 2026-08-10: cc at
    // 80% scored 52.30 vs glm at 10% at 52.15 — a 0.15 gap drowned by round-robin.
    // + the absolute weekly headroom tie-break (ABS_UTIL_WEIGHT), behind the same
    // weekly-aware flag so the 5h-only mode stays byte-identical.
    // A FULL lift refilled the week: like every other weekly term, the tie-break must
    // not price it on its pre-refill usage (else a lifted 0.97 is worst-of-pool again).
    const absUsed = this.scheduler.weeklyAwareScoring !== false && !this._weeklyRefilledByLift(account, now)
      && !this._steersForExpiringReset(account, now) ? this._absWeeklyUsed(account) : 0;
    const utilizationCost = (this._rawUtilization(account) + ABS_UTIL_WEIGHT * absUsed) * this.scheduler.utilizationWeight * refillMult * resetMult;

    // Per-model weekly de-preference: an account whose scoped weekly for THIS
    // request's model (e.g. Fable) is high-but-not-exhausted is a poor pick for
    // that model — shed its load toward healthier accounts BEFORE the hard bench
    // at weeklyExhaustedThreshold, so it's chosen only as overflow (rarely
    // re-429ing). Scoped weekly is otherwise absent from scoring. Soft, never a
    // bench; 0 below reserve and for models with no scoped cap.
    const scopedModel = this._availabilityModel(account, requestInfo);
    const scopedPace = scopedModel
      ? this._scopedScarcity(account, scopedModel, now) * this.scheduler.paceCostWeight
      : 0;

    const fleetRecentWeight = ctx?.fleetRecentWeight ?? 0;
    const recentWeight = this._loadSummary(account, this.scheduler.spreadWindowMs, now).weight;
    // Clamped: a provider is outside the denominator, so its raw share can exceed 1.
    const share = fleetRecentWeight > 0 ? Math.min(1, recentWeight / fleetRecentWeight) : 0;
    // SPREAD also carries the fast-refill discount (2026-08-29, owner option 1). The
    // spread term is the equaliser that pulls every account back to fleet parity — at
    // converged equal share it is ~10x larger than the utilization+pace gap the
    // discount bought before (measured: spread 1.500 vs 0.152 on the real fleet), so
    // without this the unlimited account's preference washes out to ~52/48 and a
    // weekly-limited sibling burns to 100% while the fast window's capacity expires
    // unused every 5h. Discounted, the equilibrium share of a weeklyAbsent account is
    // ~mult/(1-disc*(1-share)) of a sibling's — at the default 0.6 discount roughly
    // 2.3x early in its window, fading to parity at the same ses 0.65 the multiplier
    // already uses. A multiplier of 1 makes every discounted term byte-identical to
    // pre-2026-08-25 behaviour; reserve/critical/ramp/failure are never discounted.
    // A lifted weekly reset already zeroes the weekly costs. Let its last day still
    // attract more new work at equal load; never discount session or safety costs.
    const spreadMult = this.capLiftActive(account, now) && this._steersForExpiringReset(account, now)
      ? 1 - Math.min(0.9, Math.max(0, this.scheduler.resetBoostDiscount || 0)) : resetMult;
    const spread = share * this.scheduler.spreadShareWeight * refillMult * spreadMult;

    const ramp = this._recoveryRamp(account, now);
    const reserveCost = this._reserveCost(account, now, weeklyState);
    const criticalCost = this._criticalCost(account, now, criticalUnlock, weeklyState);
    const failurePenalty = account.consecutiveFailures * 5;
    // HELD conversation: the quota/steering terms (pace, utilization, scoped pace,
    // spread, recovery ramp, reserve/critical overflow cost) exist to steer NEW work
    // away from tight accounts. They must not, by themselves, pull an already-bound
    // conversation off an account that can still serve it — a re-store costs more
    // than any of them. Zeroed for the bound account only while the hold is live; the
    // LOAD terms (concurrency, capPenalty) stay, so the load-gap escape is untouched.
    // Structural, not a bonus-size accident: holds at any cacheAffinityBonus > the load gap.
    const held = affinity > 0;
    const steer = held ? { paceCost: 0, utilizationCost: 0, scopedPace: 0, spread: 0, ramp: 0, reserveCost: 0, criticalCost: 0 }
      : { paceCost, utilizationCost, scopedPace, spread, ramp, reserveCost, criticalCost };
    const terms = { concurrency, capPenalty, ...steer, failurePenalty, affinity };
    return terms;
  }

  /** Routing cost — lower is preferred. Sum of the named terms minus the affinity bonus. */
  _scoreAccount(account, requestInfo = {}, ctx = null, criticalUnlock = null, holderName = undefined) {
    const t = this._scoreTerms(account, requestInfo, ctx, criticalUnlock, holderName);
    return Math.max(0, t.concurrency + t.capPenalty + t.paceCost + t.utilizationCost + t.scopedPace + t.spread + t.ramp + t.reserveCost + t.criticalCost + t.failurePenalty - t.affinity);
  }

  /**
   * CACHE AFFINITY (owner 2026-11-08): Anthropic's prompt cache is PER ACCOUNT, so
   * a conversation that hops accounts re-writes its whole prefix — 72% of all
   * Anthropic cache writes over 24h were such re-writes (measured 2026-11-08). In
   * balance mode the account this session used LAST sheds `cacheAffinityBonus`
   * score points, so the conversation stays put unless there is a MAJOR reason to
   * move ("stay unless a major preference or truly no other account" — owner):
   *   - availability gates reject it (limit, exclusion, auth) → never rescued here;
   *   - it is no longer healthy: weekly at/over the reserve tier, the 5h window at
   *     or over the same mark, or a failure streak → affinity off, plain balancing;
   *   - it carries roughly two more large requests than the best sibling (one
   *     weight unit in flight costs ~12 points past the per-account target).
   * Every account type (owner 2026-11-08: treat GLM the same). Measured the same
   * day: GLM conversations hopped accounts on 39% of turns yet z.ai still reported
   * 98.6% cache reads, so z.ai's cache is not per-key — affinity buys GLM nothing
   * there but costs nothing either, and one rule is simpler to reason about.
   * Applies in every scored mode (balance, prefer-*), and in sticky mode only to a request
   * without a terminal id (_stickyBinds).
   */
  _noteConversationAccount(_requestInfo, _account) {
    // Both conversation memories are written at the first real upstream byte
    // (noteConversationServed), never here: a refused/failed attempt must not re-point
    // the conversation (last account: 2026-11-15; Claude home + detour flag: 2026-11-17).
  }

  /** Home memory: ONE key per conversation, independent of identity health, so the
   *  degraded <-> ok flip of _affinityKey can neither hide a home nor lend it to the
   *  sibling conversations that share the terminal key. The entry carries its own detour
   *  state: a served Claude turn clears it, a served provider turn sets it (same name and
   *  `at`, only the LRU position moves so other traffic cannot evict a long detour).
   *  Also remembers a served GLM->Claude hop that landed on a dead Claude copy. */
  _noteHomeServed(requestInfo, account, prevName) {
    const homeKey = this._homeKey(requestInfo);
    if (!homeKey) return;
    const now = requestInfo.now ?? Date.now();
    const home = this.conversationLastClaudeAccount.get(homeKey);
    if (isClaudeAccount(account)) {
      const prev = prevName != null ? this.accounts.find(a => a.name === prevName) : null;
      const copyDead = !home || home.name !== account.name || now - home.at > COLD_CLAUDE_AFTER_MS;
      if (prev && SHARED_CACHE_PROVIDERS.has(prev.provider) && prev.type === 'provider' && copyDead) {
        lruSet(this.conversationColdClaudeHops, homeKey, now);
      }
      lruSet(this.conversationLastClaudeAccount, homeKey, { name: account.name, at: now, detoured: false });
    } else if (home) {
      lruSet(this.conversationLastClaudeAccount, homeKey, { ...home, detoured: true });
    }
  }

  /** The conversation was SERVED by `account` (first real upstream byte). Idempotent
   *  per request. Records whether this turn moved the conversation (for telemetry). */
  noteConversationServed(requestInfo, account) {
    if (!requestInfo || !account || requestInfo._notedServed === account.name) return;
    // count_tokens carries no prompt cache: it must not re-point the conversation's
    // account memory (holdsWarmConversation / move telemetry read it).
    if (requestInfo.isCountTokens) return;
    requestInfo._notedServed = account.name;
    requestInfo._servedAt = Date.now();
    // The per-person booking (served line, claim, return home) is NOT made here: this runs
    // on 2xx response headers, before a byte of the answer. commitPerPersonServed does it
    // at the first deliverable payload.
    const providerKey = accountFamily(account);
    const providerKeyForConversation = this._providerConversationKey(requestInfo);
    // The provider the chat BELONGS to (design 3.1), recorded once from the request itself,
    // never from the account that served it: a detour does not change it.
    if (providerKeyForConversation && !this.conversationOrigin.has(providerKeyForConversation)) {
      lruSet(this.conversationOrigin, providerKeyForConversation, this._requestedProvider(requestInfo));
    }
    if (providerKeyForConversation && !this.conversationProvider.has(providerKeyForConversation)) {
      lruSet(this.conversationProvider, providerKeyForConversation, providerKey);
    }
    const key = this._affinityKey(requestInfo);
    const prev = key ? this.conversationLastAccount.get(key) : undefined;
    this._noteHomeServed(requestInfo, account, prev);
    if (!key) return;
    requestInfo._newConversation = prev == null;
    requestInfo._servedMoved = prev != null && prev !== account.name;
    requestInfo._servedMovedFrom = requestInfo._servedMoved ? prev : null;
    lruSet(this.conversationLastAccount, key, account.name);
    lruSet(this.conversationLastServedAt, key, Date.now());
  }

  /** Does `account` hold this conversation's WARM Claude cache — it served the last
   *  turn, within the cache window? (The sticky busy wait is only worth it then.) */
  holdsWarmConversation(account, requestInfo = {}) {
    return isClaudeAccount(account) && this._servedRecentlyOn(account, requestInfo);
  }

  /** The same for an account of any provider: it served this chat's last turn, within the
   *  cache window. */
  _servedRecentlyOn(account, requestInfo = {}) {
    const key = this._affinityKey(requestInfo);
    return Boolean(key) && this.conversationLastAccount.get(key) === account.name && this._servedRecently(key);
  }

  /** The same, counting accounts that share the last one's cache (GLM accounts do). */
  _warmOn(account, requestInfo = {}) {
    const key = this._affinityKey(requestInfo);
    const last = key && this.conversationLastAccount.get(key);
    if (!last || !this._servedRecently(key)) return false;
    return last === account.name || Boolean(sharesProviderCache(this.accounts.find(a => a.name === last), account));
  }

  _servedRecently(key) {
    return Date.now() - (this.conversationLastServedAt.get(key) || 0) <= this._cacheAffinityWindowMs();
  }

  /** Is this chat's cache on `account` still worth keeping it there against the account order?
   *  The affinity bonus alone never ages: a chat idle past the cache window is placed anew. */
  _holdsLiveCache(account, requestInfo, criticalUnlock = null, holderName = undefined) {
    if (this._cacheAffinity(account, requestInfo, criticalUnlock, holderName) <= 0) return false;
    return requestInfo.retrySameAccountName === account.name || this._servedRecently(this._affinityKey(requestInfo));
  }

  /** Does sticky mode's own binding decide for this request? It binds a TERMINAL, so a
   *  request without a terminal id has none: its chat is kept by the affinity bonus and the
   *  warm hold, as in the scored modes (2026-12-26: without them every turn of such a chat was
   *  placed anew, across accounts and between Claude and GLM). */
  _stickyBinds(requestInfo = {}) {
    return this.scheduler.routingMode === 'sticky' && Boolean(requestInfo.sessionKey);
  }

  /** CLAUDE WARM HOLD: the name of this conversation's last account when the hold may
   *  apply to it — knob on, no sticky terminal binding to decide instead, and that account
   *  holds the conversation's WARM Claude copy (holdsWarmConversation: a Claude account,
   *  served within the cache window). A one-shot retry-same onto ANOTHER account (D3)
   *  keeps its own scoring. Availability and release gates are checked per pass. */
  _claudeWarmHolder(requestInfo = {}) {
    if (!this.scheduler.claudeWarmHold) return null;
    if (this._stickyBinds(requestInfo)) return null;
    // TERMINAL-WIDE KEY IS NOT A CONVERSATION (red team F2, 2026-11-19): when identity
    // is degraded _affinityKey falls back to the per-terminal sessionKey, and "warm"
    // would mean "this terminal was served anything in the last hour" — pinning every
    // NEW conversation in the terminal (all of a session's parallel subagents) onto one
    // account at any depth. The hold needs a real per-conversation key.
    if (this.identityHealth?.degraded || !requestInfo.affinityKey) return null;
    const key = this._affinityKey(requestInfo);
    const name = key ? this.conversationLastAccount.get(key) : null;
    if (!name) return null;
    if (requestInfo.retrySameAccountName != null && requestInfo.retrySameAccountName !== name) return null;
    const holder = this.accounts.find(a => a.name === name);
    return holder && this.holdsWarmConversation(holder, requestInfo) ? name : null;
  }

  /** cacheAffinityReturnWindowMs, falling back to the default when unset/invalid. */
  _cacheAffinityWindowMs() {
    const w = Number(this.scheduler.cacheAffinityReturnWindowMs);
    return Number.isFinite(w) && w >= 0 ? w : DEFAULT_SCHEDULER.cacheAffinityReturnWindowMs;
  }

  /** Key of the conversation's home entry: the conversation itself, never the shared
   *  terminal key when a conversation id exists. When identity is genuinely broken
   *  (a fresh hash every request) the home is simply never found, so the normal pick
   *  stands — never a forced or wrong return. */
  _sessionRoutingFor(providerKey) {
    const mode = this.scheduler.providers?.[providerKey]?.sessionRouting ?? this.scheduler.sessionRouting;
    if (mode === 'same-provider' || mode === 'cross-provider') return mode;
    return 'cross-provider';
  }

  _providerConversationKey(requestInfo) {
    const caller = requestInfo.caller;
    const key = requestInfo.clientThreadId ? 'cc:' + requestInfo.clientThreadId : this._homeKey(requestInfo);
    return key && caller && caller !== 'legacy-key' ? caller + ':' + key : key;
  }

  pinnedSessionProvider(requestInfo) {
    const provider = this.conversationProvider.get(this._providerConversationKey(requestInfo));
    return provider && this._sessionRoutingFor(provider) === 'same-provider' ? provider : null;
  }

  nativeCodexOwner(key) {
    return this.nativeCodexConversationOwners.get(key) || null;
  }

  rememberNativeCodexOwner(key, identity) {
    if (/^codex-wire:[a-f0-9]{64}$/.test(key) && /^[a-f0-9]{64}$/.test(identity)) {
      lruSet(this.nativeCodexConversationOwners, key, identity);
    }
  }

  forgetNativeCodexOwner(key, identity) {
    if (this.nativeCodexConversationOwners.get(key) === identity) this.nativeCodexConversationOwners.delete(key);
  }

  exportNativeCodexConversationOwners() {
    return [...this.nativeCodexConversationOwners];
  }

  restoreNativeCodexConversationOwners(entries) {
    if (!Array.isArray(entries)) return;
    this.nativeCodexConversationOwners.clear();
    for (const entry of entries) {
      if (Array.isArray(entry)) this.rememberNativeCodexOwner(entry[0], entry[1]);
    }
  }

  beginSessionProviderAttempt(lease) {
    const { account, requestInfo } = lease;
    if (!requestInfo || requestInfo.isCountTokens || requestInfo.nativeCodexClient) return true;
    const key = this._providerConversationKey(requestInfo);
    if (!key) return true;
    const family = accountFamily(account);
    const origin = this.conversationProvider.get(key);
    if (origin) return !this.sessionProviderDrain || origin === family || this._sessionRoutingFor(origin) === 'cross-provider';
    const sticky = this._sessionRoutingFor(family) === 'same-provider';
    if (this.sessionProviderDrain) {
      // A new sticky send belongs to the next worker. Unrelated cross-provider
      // retries on this draining worker can still proceed.
      if (sticky) return false;
      for (const [pendingKey] of this.pendingSessionProviders.values()) {
        if (pendingKey === key) return false;
      }
    } else if (sticky) {
      this.pendingSessionProviders.set(lease, [key, family]);
    }
    return true;
  }

  settleSessionProviderAttempt(lease) {
    this.pendingSessionProviders.delete(lease);
  }

  sealSessionProviderHandoff() {
    // An outstanding first turn may finish successfully after this final flush.
    // A confirmed origin wins. Conservatively retain the family of an unresolved
    // send; a definitive failure before this point already released its lease.
    for (const [key, family] of this.pendingSessionProviders.values()) {
      if (!this.conversationProvider.has(key)) lruSet(this.conversationProvider, key, family);
    }
  }

  exportSessionProviders() {
    return [...this.conversationProvider];
  }

  restoreSessionProviders(entries) {
    if (!Array.isArray(entries)) return; // legacy or unreadable snapshot
    this.conversationProvider.clear();
    for (const entry of entries) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0]
        && typeof entry[1] === 'string' && entry[1] && !this.conversationProvider.has(entry[0])) {
        lruSet(this.conversationProvider, entry[0], entry[1]);
      }
    }
  }

  _homeKey(requestInfo = {}) {
    return requestInfo.affinityKey || requestInfo.sessionKey || null;
  }

  /**
   * RETURN HOME (owner 2026-11-09): the Claude account a conversation should go back to
   * after a provider detour, or null. A detour = a provider turn was served after the
   * last Claude turn (the entry's own `detoured` flag), so a conversation that never
   * left Claude has no home to return to. `stale` when the stored copy has outlived
   * cacheAffinityReturnWindowMs — going home then buys nothing.
   */
  _returnHome(requestInfo, now = Date.now()) {
    const homeKey = this._homeKey(requestInfo);
    if (!homeKey) return null;
    const home = this.conversationLastClaudeAccount.get(homeKey);
    if (!home || !home.detoured) return null;
    const ageMs = now - home.at;
    return { name: home.name, stale: ageMs > this._cacheAffinityWindowMs(), ageMs };
  }

  /** Conversation identity: terminal + prefix hash when the server computed one;
   *  falls back to the terminal session key (callers that never set the hash,
   *  e.g. tests and pre-hash call sites). */
  _affinityKey(requestInfo = {}) {
    // SELF-HEAL: while conversation identity looks broken, fall back to the
    // per-terminal key — cruder (subagents share it) but immune to request-shape
    // drift, so stickiness degrades instead of switching off.
    if (this.identityHealth.degraded) return requestInfo.sessionKey || requestInfo.affinityKey || null;
    return requestInfo.affinityKey || requestInfo.sessionKey || null;
  }

  /** Track how often each terminal's requests START a new conversation id. Healthy
   *  traffic reuses ids (measured 2026-11-08 on 1.24.77: 68 turns → 19 conversations;
   *  a busy terminal 32 requests → 6 ids). A broken identity gives ~every request a
   *  fresh id. Window: last IDENTITY_WINDOW_MS; judged only over terminals with at
   *  least IDENTITY_MIN_PER_SESSION requests in it (a terminal sending 2 requests
   *  proves nothing) and IDENTITY_MIN_SAMPLE requests in total. Flip to degraded at
   *  ≥ IDENTITY_DEGRADED_RATE new-id share; recover below IDENTITY_RECOVER_RATE
   *  (hysteresis — no flapping). One log line per transition; status shows the state. */
  _noteIdentityHealth(requestInfo, now = Date.now()) {
    if (!requestInfo.sessionKey || !requestInfo.conversationHash) return;
    const h = this.identityHealth;
    h.samples.push({ t: now, s: requestInfo.sessionKey, c: requestInfo.conversationHash });
    const cutoff = now - IDENTITY_WINDOW_MS;
    while (h.samples.length && h.samples[0].t < cutoff) h.samples.shift();
    if (h.samples.length > IDENTITY_MAX_SAMPLES) h.samples.splice(0, h.samples.length - IDENTITY_MAX_SAMPLES);
    const perSession = new Map();
    for (const x of h.samples) {
      if (!perSession.has(x.s)) perSession.set(x.s, []);
      perSession.get(x.s).push(x.c);
    }
    let reqs = 0; let fresh = 0;
    for (const ids of perSession.values()) {
      if (ids.length < IDENTITY_MIN_PER_SESSION) continue;
      reqs += ids.length; fresh += new Set(ids).size;
    }
    if (reqs < IDENTITY_MIN_SAMPLE) return;
    const rate = fresh / reqs;
    h.lastRate = rate; h.lastN = reqs;
    if (!h.degraded && rate >= IDENTITY_DEGRADED_RATE) {
      h.degraded = true; h.since = now;
      console.log(`[Maxpool] cache affinity: conversation identity looks BROKEN (${Math.round(rate * 100)}% of ${reqs} requests started a new conversation) — Claude Code's request shape probably changed. Falling back to per-terminal stickiness until it recovers; the hash in describeRequest needs updating.`);
    } else if (h.degraded && rate < IDENTITY_RECOVER_RATE) {
      h.degraded = false; h.since = now;
      console.log(`[Maxpool] cache affinity: conversation identity healthy again (${Math.round(rate * 100)}% new over ${reqs} requests) — per-conversation stickiness restored.`);
    }
  }

  /**
   * HOLD-UNTIL-CANNOT-SERVE (owner 2026-11-08). Returns null while the hold is live,
   * or the NAME of the gate that lets the conversation go. The hold survives the
   * weekly reserve (85%) and soft tiers and a high-but-not-walled 5-hour window: a
   * move costs one full re-store whenever it happens, so leaving early only spends
   * the re-store sooner. It releases only when the account truly cannot serve:
   *   critical-no-unlock / exhausted / capped weekly, the 5h window at/over
   *   cacheAffinityFiveHourWall, a failure streak, or Kimi's unreadable console-only
   *   quota (nothing would ever release the hold before a 429). Availability gates
   *   (cooldown, 429 bench, exclusion, in-flight cap) never reach here — the account
   *   is not a candidate at all — so a throttled account releases on the very next request.
   */
  _affinityRelease(account, criticalUnlock = null) {
    if (account.type === 'provider' && account.quota?.providerQuotaSource === 'console-only') return 'console-only';
    const weeklyState = this._weeklyRawState(account);
    if (weeklyState === 'critical') {
      if (!criticalUnlock) return 'critical-no-unlock';
    } else if (weeklyState === 'exhausted' || weeklyState === 'capped') {
      return `weekly-${weeklyState}`;
    }
    // 5-hour window: Anthropic reports unified5h; GLM/Kimi report providerSes.
    const five = account.type === 'provider' ? account.quota?.providerSes : account.quota?.unified5h;
    if (five != null && five >= this.scheduler.cacheAffinityFiveHourWall) return `5h-${five.toFixed(2)}`;
    const failures = account.consecutiveFailures || 0;
    if (failures > 0) return `failures-${failures}`;
    return null;
  }

  /** `holderName` scores `account` as if it held the conversation (return-home after a
   *  provider detour); omitted = the conversation's real last account. */
  _cacheAffinity(account, requestInfo = {}, criticalUnlock = null, holderName = undefined) {
    const base = Number(this.scheduler.cacheAffinityBonus) || 0;
    // A sticky terminal has its own binding; its score loop runs only once the session has
    // decided to LEAVE a hot account — a discount there would pull it straight back.
    // D3 retry-same (one acquire, set by server.js after a first-byte timeout on a big
    // prompt): the account that just timed out holds this prompt's warm copy, so it is
    // scored AS THE HOLDER — the same bonus, release gates, priority tiers, weekly
    // passes, fairness and anti-dogpile cap as any held conversation (red-team r1: no
    // bypass). Only the cooldown is skipped, upstream (server.js never cools it). It
    // applies in sticky mode too: pulling the turn back to that account IS the intent,
    // for exactly one acquire.
    const retrySame = requestInfo.retrySameAccountName != null && requestInfo.retrySameAccountName === account.name;
    if (base <= 0 || (this._stickyBinds(requestInfo) && !retrySame)) return 0;
    if (!retrySame) {
      const key = this._affinityKey(requestInfo);
      const holder = key ? (holderName ?? this.conversationLastAccount.get(key)) : null;
      // FAMILY AFFINITY (owner 2026-11-17): a z.ai holder makes every z.ai row warm (the
      // cache is shared), so when the holder is excluded/busy a GLM sibling — not a cold
      // Claude row — inherits the hold. Same bonus, release gates and anti-dogpile cap.
      if (!holder || (holder !== account.name
        && !sharesProviderCache(this.accounts.find(a => a.name === holder), account))) return 0;
    }
    // Scale with the CONVERSATION'S SIZE too: losing the cache costs the prefix a
    // hop re-writes, and requestInfo.bodyBytes ≈ prefix + this turn. Checkpoint
    // 2026-11-08 11:07Z: a flat 400 cut full re-writes only 18.9%→14.8% of turns —
    // the rest were 100K-500K-token conversations whose single in-flight turn
    // already outweighed it. 1x below 150KB, rising to 3x at 450KB+.
    const sizeMult = Math.min(3, Math.max(1, (requestInfo.bodyBytes || 0) / 150_000));
    if (this._affinityRelease(account, criticalUnlock)) return 0;
    // Scale to THIS row's price of one in-flight unit, so every account tolerates the
    // same extra DEPTH (~33 units) — a fast-refill/soak-discounted GLM row prices a
    // unit at ~0.4x, and an unscaled bonus let it run ~2.5x deeper (red-team r1).
    const refillMult = this._fastRefillMultiplier(account);
    const safetyMult = this.scheduler.soakDiscount < 1
      ? this._fastRefillMultiplier(account, { capFloor: true }) : refillMult;
    const unit = this.scheduler.concurrencyWeight * refillMult + this.scheduler.capPenaltyWeight * safetyMult;
    const fullUnit = this.scheduler.concurrencyWeight + this.scheduler.capPenaltyWeight;
    const bonus = base * sizeMult * Math.min(1, unit / fullUnit);
    // Anti-dogpile cap: never tolerate more than cacheAffinityMaxExtraDepth units of
    // extra depth at THIS row's unit price, however large the conversation or bonus.
    let maxExtra = Number(this.scheduler.cacheAffinityMaxExtraDepth);
    if (!Number.isFinite(maxExtra) || maxExtra < 0) return bonus;
    // A reserve (or unlocked-critical) account has the TIGHTER concurrency target; its
    // hold gets the same tightening so the hold never stretches the lowest-headroom tier
    // as far as a healthy one (reserveConcurrencyTarget / perAccountConcurrencyTarget).
    maxExtra *= this._reserveTightening(account, criticalUnlock);
    return Math.min(bonus, maxExtra * unit);
  }

  /** Warm-hold in-flight ceiling for `account`: the reserve knob when reserve/unlocked-critical
   *  tightening applies, else the normal knob. Invalid values (non-finite, < 1) fall back to 6 / 4.
   *  With adaptive limits the knob is the value at the start limit and moves with the limit
   *  (6 / 4 at the defaults: the limit, and two thirds of it on a reserve holder). */
  _warmHoldMaxInFlight(account, criticalUnlock) {
    const tight = this._reserveTightening(account, criticalUnlock) < 1;
    const v = Number(tight ? this.scheduler.claudeWarmHoldReserveMaxInFlight : this.scheduler.claudeWarmHoldMaxInFlight);
    const base = Number.isFinite(v) && v >= 1 ? Math.floor(v) : (tight ? 4 : 6);
    // Reserve: ceil(limit x 2/3), like per-person room (a limit of 2 holds to 2, not 1).
    return tight ? this._scaledByLimitCeil(account, base) : this._scaledByLimit(account, base);
  }

  /** The soft per-account in-flight target D (capPenalty bites past it): `base` at the
   *  start limit, moving with the account's adaptive limit (3 at 6: half the limit). */
  _softTarget(account, base) {
    return this._scaledByLimit(account, base);
  }

  /** Multiplier (<= 1) on the anti-dogpile depth allowance: a reserve (or unlocked-critical)
   *  account's tighter concurrency target, reserveConcurrencyTarget / perAccountConcurrencyTarget;
   *  1 for every other account. */
  _reserveTightening(account, criticalUnlock) {
    const wk = this._weeklyRawState(account);
    if (wk === 'reserve' || (wk === 'critical' && criticalUnlock)) {
      return Math.min(1, this.scheduler.reserveConcurrencyTarget / Math.max(1, this.scheduler.perAccountConcurrencyTarget));
    }
    return 1;
  }

  /**
   * WHY a known conversation left its last account — one short string for the
   * `conversation moved:` log line. `released:<gate>` = the hold let go (the gate
   * names the reason, incl. availability causes); `outscored:` = the hold was live and
   * the sibling still won, with the dominant score terms that beat the bonus.
   */
  _moveReason(lastName, best, requestInfo, excludedIndexes, scoringCtx, weeklyOptions, bestUnlock, now, asHolder = false) {
    // asHolder: explain why `lastName` lost while scored AS the holder (return-home).
    const holder = asHolder ? lastName : undefined;
    const last = this.accounts.find(a => a.name === lastName);
    if (!last) return 'released:account-gone';
    if (excludedIndexes.has(last.index)) return 'released:excluded';
    if (!this._matchesRequest(last, requestInfo.profile || 'claude', requestInfo)) return 'released:not-eligible';
    const unlock = weeklyOptions.allowWeeklyCritical ? null : this._criticalUnlock(last, requestInfo, excludedIndexes, null, now);
    const avail = { ...weeklyOptions, allowWeeklyCritical: weeklyOptions.allowWeeklyCritical || !!unlock, model: this._availabilityModel(last, requestInfo), now };
    if (!this._isAvailable(last, avail)) {
      if (this._capFull(last, now) && this._isAvailable(last, { ...avail, ignoreProviderCap: true })) {
        const ceiling = this._warmHoldMaxInFlight(last, unlock);
        if (isClaudeAccount(last) && last.inFlight >= ceiling) return `released:hold-ceiling(inflight=${last.inFlight + 1}/${ceiling})`;
        return 'released:unavailable(in-flight-cap)';
      }
      return `released:unavailable(${this._unavailableCause(last, now)})`;
    }
    const gate = this._affinityRelease(last, unlock);
    if (gate) return `released:${gate}`;
    // The order moves a chat only off an account that no longer holds its cache, or one in peak hours.
    if (this._effectivePriority(last, requestInfo, now) > this._effectivePriority(best, requestInfo, now)
      && (!this._holdsLiveCache(last, requestInfo, unlock, holder) || this._peakTier(last, now) > this._peakTier(best, now))) return 'released:priority-tier';
    // The warm hold was live and only its in-flight ceiling let go (recorded at the ceiling check).
    const wc = requestInfo.warmHoldCeiling;
    if (wc && wc.holder === lastName && !asHolder) return `released:hold-ceiling(inflight=${wc.n}/${wc.m})`;
    if (this._cacheAffinity(last, requestInfo, unlock, holder) <= 0) return 'released:no-hold';
    const lt = this._scoreTerms(last, requestInfo, scoringCtx, unlock, holder);
    const bt = this._scoreTerms(best, requestInfo, scoringCtx, bestUnlock);
    const sum = t => t.concurrency + t.capPenalty + t.paceCost + t.utilizationCost + t.scopedPace + t.spread + t.ramp + t.reserveCost + t.criticalCost + t.failurePenalty - t.affinity;
    const delta = sum(lt) - sum(bt);
    const diffs = ['concurrency', 'capPenalty', 'paceCost', 'utilizationCost', 'scopedPace', 'spread', 'ramp', 'reserveCost', 'criticalCost', 'failurePenalty', 'affinity']
      .map(k => [k, (k === 'affinity' ? -(lt[k] - bt[k]) : lt[k] - bt[k])])
      .filter(([, d]) => d > 0.05).sort((x, y) => y[1] - x[1]).slice(0, 2)
      .map(([k, d]) => `${k}+${d.toFixed(1)}`);
    return `outscored:${delta.toFixed(1)}(${diffs.join(',') || 'rank'};bonus=${lt.affinity.toFixed(0)};depth=${last.activeWeight}/${best.activeWeight})`;
  }

  /** Short human cause for a not-available account (log text only). */
  _unavailableCause(account, now) {
    if (!account.enabled) return 'disabled';
    if (account.status === 'throttled' && account.rateLimitedUntil && now < account.rateLimitedUntil) return 'rate-limited';
    if (account.cooldownUntil && now < account.cooldownUntil) return 'cooldown';
    if (account.provisionalUpstreamUntil && now < account.provisionalUpstreamUntil) return 'upstream-failure';
    if (account.inFlight >= this.scheduler.safetyMaxActivePerAccount) return 'in-flight-cap';
    if (this._isSessionQuotaUnavailable(account, now)) return '5h-wall';
    const w = this._weeklyRawState(account, now);
    if (w !== 'normal' && w !== 'soft' && w !== 'unknown') return `weekly-${w}`;
    return account.status || 'other';
  }

  _notePlacementFault() {
    if (this.placementFaultLogged) return;
    this.placementFaultLogged = true;
    console.log('[MaxPool] A placement comparison could not be recorded. Further comparison errors are suppressed for this worker.');
  }

  placementComparison() {
    return { ...this.placementCounts };
  }

  // A quota percentage is not a quantity of work. Use recent, completed, measured
  // cycles on the common token axis. Cache only the tank size; all quota and
  // eligibility checks still use current readings at the time of placement.
  _placementTank(account, window, now) {
    let cache = this.placementTanks.get(account);
    if (!cache) this.placementTanks.set(account, cache = {});
    if (!cache[window] || now >= cache[window].until || now < cache[window].at) {
      const t = this.capacityTank(account.index, window);
      const size = t?.source === 'cycles' && t.exact >= 2 && !t.bounded && t.recent > 0 ? t.recent : null;
      cache[window] = { at: now, until: now + 60_000, size };
    }
    return cache[window].size;
  }

  _placementOpportunity(account, model, now) {
    const q = account.quota;
    const window = capacityKpiWindow(account);
    if (account.provider === 'codex' && q.unified5h != null && !q.codexSharedFiveHourVerified) return null;
    const readAt = account.provider === 'codex' ? q.codexWeeklyReadingAt : q.lastProbeOkAt;
    if (!(readAt > 0 && readAt <= now && now - readAt <= CLAIM_FRESH_MS)) return null;
    const resetAt = this._capWindowFields(account, window).resetAt;
    if (!(resetAt > now)) return null;
    const scope = this._quotaScope(account, model);
    // No token-denominated tank is measured for a named sublimit. Decline the
    // comparison if it is near the wall rather than counting it as usable work.
    if ([q.scopedWeekly?.[scope], q.codexScopedFiveHour?.[scope]]
      .some(e => e?.isActive !== false && e?.utilization >= this.scheduler.weeklyReserveThreshold)) return null;
    const remaining = kind => {
      const used = this._windowUtilization(account, kind);
      const size = this._placementTank(account, kind, now);
      if (!size || !Number.isFinite(used)) return null;
      const ceiling = this._effectiveCap(account, kind, now) ?? 1;
      return Math.max(0, ceiling - used) * size;
    };
    let spare = remaining(window);
    if (!(spare > 0)) return null;
    if (window === 'wk' && this._windowUtilization(account, 'ses') != null) {
      const sessionSpare = remaining('ses');
      if (!(sessionSpare > 0)) return null;
      spare = Math.min(spare, sessionSpare);
    }
    const auto = account.remote ? account.autoRedeemReset === true : codexAutoResetOn(account);
    const reset = auto && (account.remote
      ? account.remoteCodexResetOpportunity : this.codexResetOpportunity?.(account, now));
    return { window, resetAt, rate: spare / (resetAt - now),
      credit: reset?.validUntil > now && reset.expiresAt > now ? reset.expiresAt : Infinity };
  }

  _comparePlacement(actual, candidates, request, now) {
    this.placementCounts.observed++;
    const chosen = candidates.find(c => c.account === actual);
    if (!chosen || candidates.length < 2) return null;
    const model = this._availabilityModel(actual, request);
    if (!model) return null;
    // Evaluate only near ties within the winning eligible tier. A different
    // provider/model, an override, or materially higher load is not a substitute.
    const others = candidates.filter(c => c !== chosen && c.priority === chosen.priority
      && c.score <= chosen.score + 0.5 && cacheProvider(actual) === cacheProvider(c.account)
      && this._availabilityModel(c.account, request) === model && c.account.model === actual.model
      && JSON.stringify(c.account.modelMap || {}) === JSON.stringify(actual.modelMap || {}));
    if (!others.length) return null;
    let best = this._placementOpportunity(actual, model, now);
    if (!best) return null;
    let alternate = null;
    let comparable = false;
    for (const { account } of others) {
      const opportunity = this._placementOpportunity(account, model, now);
      if (!opportunity || opportunity.window !== best.window) continue;
      comparable = true;
      if (opportunity.credit < best.credit || (opportunity.credit === best.credit && opportunity.rate > best.rate)) {
        best = opportunity;
        alternate = account;
      }
    }
    if (!comparable) return null;
    this.placementCounts.comparable++;
    if (alternate) this.placementCounts.disagreed++;
    const alternative = alternate && !alternate.remote && !alternate.poolBenchedBy
      ? { owner: this._localCacheKeys(alternate)[0], window: best.window, resetAt: best.resetAt, at: now } : null;
    return { alternative };
  }

  /**
   * Per-model weekly pace-overage for `model`'s family, or 0 when the account has
   * no scoped cap for it, the cap is inactive, or it's below the reserve tier
   * (plenty of headroom → no steering). Same pace discount as _windowScarcity, so
   * a scoped window about to reset is cheap to spend.
   */
  _scopedScarcity(account, model, now = Date.now()) {
    const family = this._quotaScope(account, model);
    if (!family) return 0;
    const scarcity = (reading, duration) => reading?.isActive !== false && reading?.utilization >= this.scheduler.weeklyReserveThreshold
      ? this._windowScarcity(reading.utilization, reading.resetAt, duration, now) : 0;
    return Math.max(scarcity(account.quota.scopedWeekly?.[family], WEEK_MS),
      scarcity(account.quota.codexScopedFiveHour?.[family], FIVE_HOUR_MS));
  }

  /**
   * Quota scarcity in [0, 1+]: the worst (max) pace-overage across all known
   * windows. Pace overage = how far an account's utilization is *ahead of* an
   * even burn over the window. It is ~0 when a window is about to reset (the
   * remaining quota is about to refresh, so it is cheap to spend) and grows
   * toward 1 for an account burning quota fast early in a long window (the
   * genuinely scarce case). When a reset time is unknown we fall back to raw
   * utilization (conservative — no time information to discount by).
   *
   * PLAN AHEAD (the final precaution only): an account holding a DYING spendable credit
   * is steered to, so its WEEKLY terms are left out — but its SESSION, token, request
   * and provider-session terms are kept exactly. The earlier version zeroed the whole
   * maximum, which is taken over the session term too: a steered account with a 90%
   * 5h window lost its session cost and was routed to as if it were empty (review
   * 2026-11-27: "expiry steering shouldn't remove session scarcity").
   */
  _accountScarcity(account, now = Date.now()) {
    const q = account.quota;
    // Only a GENUINELY dying weekly reset steers (see _steersForExpiringReset).
    const skipWeekly = this._steersForExpiringReset(account, now);
    let scarcity = 0;
    if (q.unified5h != null) {
      scarcity = Math.max(scarcity, this._windowScarcity(q.unified5h, q.unified5hReset, FIVE_HOUR_MS, now));
    }
    const weeklyFree = skipWeekly || this._weeklyRefilledByLift(account, now);
    if (q.unified7d != null && !weeklyFree) {
      scarcity = Math.max(scarcity, this._windowScarcity(q.unified7d, q.unified7dReset, WEEK_MS, now));
    }
    if (q.tokensLimit != null && q.tokensRemaining != null && q.tokensLimit > 0) {
      scarcity = Math.max(scarcity, 1 - q.tokensRemaining / q.tokensLimit);
    }
    if (q.requestsLimit != null && q.requestsRemaining != null && q.requestsLimit > 0) {
      scarcity = Math.max(scarcity, 1 - q.requestsRemaining / q.requestsLimit);
    }
    // Provider (z.ai/Kimi) quota — same scoring axis as Anthropic's windows. Without
    // this, a GLM account at 80% of its 5h session scored the same as one at 5%,
    // so the scheduler dogpiled the near-cap account until z.ai 429'd it.
    if (q.providerSes != null) {
      scarcity = Math.max(scarcity, this._windowScarcity(q.providerSes, q.providerSesReset, FIVE_HOUR_MS, now));
    }
    if (q.providerWk != null && !weeklyFree) {
      scarcity = Math.max(scarcity, this._windowScarcity(q.providerWk, q.providerWkReset, WEEK_MS, now));
    }
    return scarcity;
  }

  /** RAW utilization (0..1) — not pace-adjusted. Reads the same fields as
   *  _accountScarcity but WITHOUT the elapsed-fraction discount. This is the signal
   *  the load balancer needs: an account at 80% is more expensive than one at 10%,
   *  full stop. */
  _rawUtilization(account, now = Date.now()) {
    const q = account?.quota;
    if (!q) return 0;
    // SESSION windows use raw utilization — headroom is consumed immediately and an
    // 80%-used 5h window is genuinely more expensive than a 10%-used one right now.
    let util = 0;
    if (q.unified5h != null) util = Math.max(util, clamp01(q.unified5h));
    if (q.providerSes != null) util = Math.max(util, clamp01(q.providerSes));
    // WEEKLY windows use PACE-ADJUSTED utilization (via _windowScarcity), not raw —
    // a 79% account resetting in 2h has plenty of headroom and should be cheap to
    // spend (the use-it-or-lose-it principle). Using raw weekly would break that.
    // The pace cost already carries this signal; here we add only the session signal
    // the pace cost was too weak to express.
    if (q.tokensLimit != null && q.tokensLimit > 0 && q.tokensRemaining != null) {
      util = Math.max(util, 1 - q.tokensRemaining / q.tokensLimit);
    }
    // WEEKLY-AWARE (2026-09-16): fold the WEEKLY number in too, behind its own
    // flag — via _windowScarcity (reset-aware), NEVER raw. v1 of this block used
    // raw max(), which fixed the 89%-weekly-wins-all-day bug but broke the
    // near-reset contracts that predate it: the use-it-or-lose-it pin, the
    // preReset drain (X2/X5), and S10's flag-off parity. Pace-adjusted, a
    // 60%-weekly account mid-window adds (0.60 − elapsedFrac) here at weight 3
    // ON TOP of the paceCost's weight-1.5 copy — doubling the weekly steering
    // signal (the actual fix) while capacity dying at reset stays free (the
    // invariant the older tests pin). Unknown/absent reset → face value, same as
    // _accountScarcity. Turn the flag off to restore session-only exactly.
    if (this.scheduler.weeklyAwareScoring !== false && !this._weeklyRefilledByLift(account, now)
      && !this._steersForExpiringReset(account, now)) {
      if (q.unified7d != null) {
        util = Math.max(util, this._windowScarcity(q.unified7d, q.unified7dReset, WEEK_MS, now));
      }
      if (q.providerWk != null) {
        util = Math.max(util, this._windowScarcity(q.providerWk, q.providerWkReset, WEEK_MS, now));
      }
    }
    return util;
  }

  /** Absolute weekly used fraction (0..1), not pace-adjusted — the tie-break input. */
  _absWeeklyUsed(account) {
    const q = account?.quota;
    if (!q) return 0;
    return Math.max(q.unified7d != null ? clamp01(q.unified7d) : 0, q.providerWk != null ? clamp01(q.providerWk) : 0);
  }

  /** The soonest-expiring WEEKLY reset the pool may spend on `account` on its own, or
   *  null when it holds none it can spend. ONE answer for every provider (owner,
   *  2026-11-28: "We use the same machinery"): a Codex credit from its confirmed rows, a
   *  Claude grant that clears the general week, a z.ai weekly card. Session-only,
   *  model-scoped, paused, unusable and expired resets never steer — they refill no
   *  weekly window, so filling the account would spend ahead of the limit for nothing. */
  _spendableWeeklyResetExpiry(account, now = Date.now()) {
    if (!account || account.enabled === false || account.remote || account.poolBenchedBy
      || account.refreshDead || account.subscriptionGone) return null;
    if (account.provider === 'codex') {
      return codexAutoResetOn(account) ? (this.codexResetSpendableExpiry?.(account, now) ?? null) : null;
    }
    const live = endsAt => endsAt == null || endsAt > now;
    const dated = [];
    if (isClaudeOAuthAccount(account)) {
      // A restored (pre-reload) listing is a proof of a past count, never spendable.
      const rg = account.resetGrants;
      if (rg && rg.stale !== true && rg.eligible !== false && !(rg.cooldownUntil > now)) {
        for (const g of rg.grants || []) {
          if (g && !g.paused && !g.expired && g.usableNow !== false && !g.blocking && !g.unavailableReason
            && (g.resetsLeft ?? 1) > 0 && live(g.endsAt) && clearsGeneralWeekly(g)) dated.push(g.endsAt ?? Infinity);
        }
      }
    } else if (account.type === 'provider' && account.provider === 'zai') {
      const rc = account.resetCards;
      if (rc && rc.stale !== true && account.quota?.providerWk != null) {
        for (const c of rc.weekly || []) {
          if (c && !c.expired && c.recordId != null && live(c.expiresAt)) dated.push(c.expiresAt ?? Infinity);
        }
      }
    }
    if (!dated.length) return null;
    const soonest = Math.min(...dated);
    return Number.isFinite(soonest) ? soonest : null;   // never expires: nothing to plan for
  }

  /** PLAN AHEAD — ONE rule for every provider (reset-policy planExpiringReset): while a
   *  spendable weekly reset is in its last POLICY.dyingWindowMs and the account has not
   *  reached the limit, its WEEKLY terms are left out of scoring so work flows there and
   *  it can reach 100% before the reset dies. A reset with longer to live never steers: it
   *  is not dying, and filling its account would be spending ahead of the limit (owner,
   *  2026-11-27). The operator's usage cap plays no part — it is a reservation, not
   *  provider exhaustion. The SESSION terms stay (_accountScarcity, _rawUtilization), so a
   *  busy account is never routed to as if it were empty. */
  _steersForExpiringReset(account, now = Date.now()) {
    const expiresAt = this._spendableWeeklyResetExpiry(account, now);
    if (expiresAt == null) return false;
    const q = account.quota || {};
    // The weekly reading must be current: a stale one could hide an account already full.
    const readAt = account.provider === 'codex' ? q.codexWeeklyReadingAt : q.lastProbeOkAt;
    if (!(readAt != null && now - readAt <= CLAIM_FRESH_MS)) return false;
    return steerForExpiringReset({ expiresAt, util: this._weeklyUsedOf(account), refillAt: this._weeklyRefillOf(account), now });
  }

  /** The share of the WEEKLY window `account` has used (0..1), or null when unknown —
   *  the one reading every provider's expiry decision is made on. */
  _weeklyUsedOf(account) {
    const q = account?.quota || {};
    const used = account?.type === 'provider' ? q.providerWk : q.unified7d;
    return Number.isFinite(used) ? used : null;
  }

  /** When `account`'s own free weekly refill lands, or null when unknown. */
  _weeklyRefillOf(account) {
    const q = account?.quota || {};
    return account?.type === 'provider' ? (q.providerWkReset ?? null) : (q.unified7dReset ?? null);
  }

  _windowScarcity(util, resetMs, windowLen, now = Date.now()) {
    const used = clamp01(util);
    if (!resetMs || resetMs <= now) return used; // unknown / just-reset → face value
    const remainingMs = Math.max(0, resetMs - now);
    const elapsedFrac = clamp01((windowLen - remainingMs) / windowLen);
    return Math.max(0, used - elapsedFrac);
  }

  /**
   * Overflow cost for a weekly-RESERVE account (util 0.85-0.95; GLM 0.85-1). 0 for every other
   * tier — normal/soft aren't softened, and critical/exhausted are hard-benched by the
   * pass gate (never made cheaper here). This is what lets a reserve account be eligible
   * in the FIRST selection pass yet still rank below healthy accounts: floor keeps it
   * strictly behind an idle healthy pick, the band term makes deeper-into-reserve costlier
   * (consumed later / preserved), and the reset-timing term makes the soonest-to-reset the
   * cheapest reserve pick (use-it-or-lose-it). A slammed HEALTHY account can still score
   * above a lightly-loaded reserve one (its capPenalty is unbounded) — that's intended
   * load-spread, not a violation of "healthy first".
   */
  /** The prereset half of _criticalUnlock: the weekly window resets within
   *  criticalPreResetHours and the reading is fresh. No pressure scan, no memo write. */
  _preresetUnlock(account, now = Date.now()) {
    const hours = this.scheduler.criticalPreResetHours ?? 0;
    if (!(hours > 0)) return null;
    const q = account.quota;
    const resetAt = account.type === 'provider' ? q.providerWkReset : q.unified7dReset;
    const etaMs = resetAt != null ? resetAt - now : null;
    // Stamp freshness: a header or probe reading within max(2 probe intervals,
    // the window itself). Without this, quotaProbeSeconds=0 + an idle account can
    // carry a days-old future stamp and fire the drain far too early.
    const probeInterval = this.quotaProbeIntervalMs || 60_000;
    const freshBy = q.lastProbeOkAt != null && (now - q.lastProbeOkAt) < Math.max(2 * probeInterval, hours * 3600_000);
    return etaMs != null && etaMs > 0 && etaMs <= hours * 3600_000 && freshBy ? { reason: 'prereset', etaMs } : null;
  }

  /**
   * Situational CRITICAL unlock (2026-08-24). Returns null or { reason, etaMs }:
   *  - 'prereset'  — the account's weekly reset lands inside criticalPreResetHours.
   *                  That capacity is FREE: it dies at reset regardless, so it is
   *                  drained FIRST (cost decays negative) while every other account's
   *                  weekly budget survives. Requires a FRESH reset stamp (a stale
   *                  future stamp with probing off must not fire the window early).
   *  - 'pressure'  — ≤ criticalPressureUnlockRoutes healthy+reserve routes remain
   *                  for THIS request (full pre-pass incl. _matchesRequest and
   *                  excludedIndexes — an inline count is rotation-order-dependent).
   *                  Relief one step BEFORE the stall, not only during it.
   *  - 'peak'      — a provider peak de-preference is ACTIVE (tier ≥ 1, not merely
   *                  in-window) and criticalPeakUnlock is enabled. Default off.
   * Precedence prereset > pressure > peak: the cheaper drain wins.
   */
  _criticalUnlock(account, requestInfo = {}, excludedIndexes = new Set(), _pressureCache = null, now = Date.now()) {
    const state = this._weeklyRawState(account);
    if (state !== 'critical') return null;

    const pre = this._preresetUnlock(account, now);
    if (pre) return pre;

    const routes = this.scheduler.criticalPressureUnlockRoutes;
    if (routes != null && routes >= 0 && this._pressureEligibleRoutes(requestInfo, excludedIndexes, now) <= routes) {
      return { reason: 'pressure' };
    }

    if (this.scheduler.criticalPeakUnlock && this.accounts.some(a => a.type === 'provider' && this._peakTier(a, now) >= 1)) {
      return { reason: 'peak' };
    }
    return null;
  }

  /** Full pre-pass: how many healthy+reserve routes can take THIS request NOW —
   *  pass-1-eligible AND under their concurrency target (an at-cap route cannot serve
   *  without joining the congestion). Congestion-based, deliberately: a presence-only
   *  count forced the unlock onto the PRIORITY axis, which then blocked same-family
   *  relief entirely (priority dominates score — a slammed healthy account at priority
   *  0 always beat the unlocked critical at 0+21). Counting only routes with headroom
   *  keeps the unlock on the score axis where reserve/critical ordering lives.
   *  Memoized per requestInfo via a module WeakMap. */
  _pressureEligibleRoutes(requestInfo = {}, excludedIndexes = new Set(), now = Date.now()) {
    let cached = _pressureCache.get(requestInfo);
    if (cached != null) return cached;
    const profile = requestInfo.profile || 'claude';
    let n = 0;
    for (const a of this.accounts) {
      if (excludedIndexes.has(a.index)) continue;
      if (!this._matchesRequest(a, profile, requestInfo)) continue;
      if (!this._isAvailable(a, { allowWeeklyReserve: true, allowWeeklyCritical: false, model: this._availabilityModel(a, requestInfo), now })) continue;
      const target = this._softTarget(a, this._weeklyRawState(a) === 'reserve'
        ? this.scheduler.reserveConcurrencyTarget
        : this.scheduler.perAccountConcurrencyTarget);
      if (a.activeWeight + 1 > target) continue;   // at/over cap — cannot take more
      n++;
    }
    _pressureCache.set(requestInfo, n);
    return n;
  }

  /**
   * Score cost for a situationally-unlocked critical account. State-gated exactly like
   * _reserveCost (0 for any non-critical state) so the cost cannot linger past the
   * weekly reset into the fresh 'unknown' state.
   *  - prereset: decays linearly from criticalDrainFloorCost (window open) to
   *    -(reserveFloorCost+1) AT reset — BELOW an idle healthy account, so dying
   *    capacity is drained first (a decay to 0 only ties; rotation then splits the
   *    drain ~1/N and the point is lost). Bounded by the concurrency cap, which the
   *    shared target-2 keeps tight.
   *  - pressure/peak: a flat cost ABOVE reserve's attainable max, so critical is
   *    relief for a LOADED last route and never preempts an idle reserve.
   */
  _criticalCost(account, _now = Date.now(), unlock = null, weeklyState = this._weeklyRawState(account)) {
    if (weeklyState !== 'critical') return 0;
    if (!unlock) return 0;
    if (unlock.reason === 'prereset') {
      const hours = this.scheduler.criticalPreResetHours || 1;
      const floor = this.scheduler.criticalDrainFloorCost;
      const bottom = -(this.scheduler.reserveFloorCost + 1);
      const frac = unlock.etaMs != null ? Math.max(0, Math.min(1, 1 - unlock.etaMs / (hours * 3600_000))) : 1;
      return floor + (bottom - floor) * frac;
    }
    return this.scheduler.criticalPressureCost;
  }

  /** TUI/status summary: { reason, etaMs } or null, without request context. */
  criticalUnlockSummary(account, now = Date.now()) {
    return this._criticalUnlock(account, { profile: 'claude' }, new Set(), null, now);
  }

  /**
   * FAST-REFILL MULTIPLIER — 1.0 (no change) or a discount in (0,1) for an account
   * whose ONLY cap is a fast-refilling session window. The predicate is exactly the
   * one the TUI already renders ("Wk none"): a provider whose quota poll succeeded
   * and carried NO weekly window (positive knowledge the plan has none — measured
   * 2026-08-06, z.ai `max` returns one TOKENS_LIMIT unit 3 = 5h and no unit-6 weekly).
   *
   * The discount is LINEARLY FADED to 0 by session utilization: full at 0%, gone at
   * fastRefillFadeUtil. So the preference this grants decays as the window fills and
   * the account converges back to normal pricing — no cliff, no flap. At util ≥ fade
   * point the multiplier is exactly 1, making the term byte-identical to pre-2026-08-25
   * behaviour by construction.
   *
   * Rationale (why a weeklyAbsent account at all): its window refills 33.6× per week
   * vs a weekly window's 1×, so equal FULLNESS does not mean equal VALUE — capacity
   * that expires unused every 5h is worth spending faster than capacity that guards a
   * whole week. This is the use-it-or-lose-it principle _windowScarcity already applies
   * WITHIN a window, extended across window KINDS. It is a discount on balancing terms
   * only — never a flat bonus (a flat bonus drives the total negative, under the
   * non-negative band structure reserveFloorCost/criticalPressureCost were calibrated
   * against), and never on safety terms (concurrency, capPenalty, reserve, critical).
   */
  _fastRefillMultiplier(account, { capFloor = false } = {}) {
    // SOAK MODE (2026-09-26): the multiplier call-site is shared, so the escalation is
    // a knob swap here — the caller's invariants (balancing terms only, hard gates
    // untouched, fades to 1) all hold unchanged. `capFloor: true` clamps the discount
    // at fastRefill's historical 0.6 — used ONLY by the past-D safety floor so a soak
    // preference cannot weaken anti-dogpile protection (see the capPenalty site).
    const soak = account?.type === 'provider' && account.quota?.weeklyAbsent;
    let disc = soak ? this.scheduler.soakDiscount : this.scheduler.fastRefillDiscount;
    if (capFloor) disc = Math.min(disc, this.scheduler.fastRefillDiscount);
    if (!(disc > 0)) return 1;                       // feature off → multiplier 1
    if (!soak) return 1;                             // (non-weeklyAbsent never reaches here with soak)
    // The FADE is clamped under capFloor as well: clamping only the discount left
    // soak's wider fade (0.90) applying a residual ~0.98 multiplier at ses 0.87 —
    // inside the reserve band, which the floor is supposed to protect absolutely.
    let fade = soak ? this.scheduler.soakFadeUtil : this.scheduler.fastRefillFadeUtil;
    if (capFloor) fade = Math.min(fade, this.scheduler.fastRefillFadeUtil);
    const ses = clamp01(account.quota.providerSes ?? 0);
    if (ses >= fade) return 1;
    // 1 at ses=0 → 1-disc at ses=0; linear to 1 at ses=fade
    return 1 - disc * (1 - ses / Math.max(1e-6, fade));
  }

  /** GLM SPENDS ITS WHOLE WEEK (owner 2026-12-23): what is left at the weekly reset is lost,
   *  and as last resort an account sat idle from the critical band while requests went to
   *  Claude or Codex. So it stays `reserve` to 100%. Only a z.ai plan with a weekly reading. */
  _spendsWholeWeek(account) {
    return account.provider === 'zai' && account.quota?.providerWk != null;
  }

  _reserveCost(account, now = Date.now(), weeklyState = this._weeklyRawState(account)) {
    if (weeklyState !== 'reserve') return 0;
    const q = account.quota;
    // Close to its reset such an account keeps the drain-first price of the critical unlock,
    // never dearer than an ordinary reserve account.
    if (this._spendsWholeWeek(account) && q.providerWk >= this._bandsFor(account).critical) {
      const pre = this._preresetUnlock(account, now);
      if (pre) return Math.min(this.scheduler.reserveFloorCost, this._criticalCost(account, now, pre, 'critical'));
    }
    const util = clamp01(q.unified7d);
    const band = clamp01(
      (util - this.scheduler.weeklyReserveThreshold)
      / Math.max(1e-6, this.scheduler.weeklyCriticalThreshold - this.scheduler.weeklyReserveThreshold),
    );
    const pace = this._windowScarcity(q.unified7d, q.unified7dReset, WEEK_MS, now);
    return this.scheduler.reserveFloorCost
      + this.scheduler.reserveBandWeight * band
      + this.scheduler.reserveScarcityWeight * pace;
  }

  /**
   * Decaying penalty applied for `recoveryRampMs` after an account un-parks,
   * so a freshly-recovered account (which has ~0 recent load and may look most
   * attractive) is eased back in rather than instantly slammed back to a limit.
   */
  _recoveryRamp(account, now = Date.now()) {
    if (!account.recoveredAt) return 0;
    const age = now - account.recoveredAt;
    if (age < 0 || age >= this.scheduler.recoveryRampMs) return 0;
    return this.scheduler.recoveryRampWeight * (1 - age / this.scheduler.recoveryRampMs);
  }

  _weeklyState(account, now = Date.now(), { peek = false } = {}) {
    const rawState = peek ? this._weeklyTier(account, now) : this._weeklyRawState(account, now);
    if (rawState === 'unknown' || rawState === 'exhausted' || rawState === 'capped') return rawState;
    if (this._weeklyRefilledByLift(account, now)) return rawState;

    const bands = this._bandsFor(account);
    const pressure = Math.max(clamp01(account.quota.unified7d ?? 0), this._effectiveWeeklyUsage(account));
    if (pressure >= bands.critical) return 'critical';
    if (pressure >= bands.reserve) return 'reserve';
    if (pressure >= bands.soft) return 'soft';
    return 'normal';
  }

  // True only when the account is REJECTED ACCOUNT-WIDE — a 'rejected' unified
  // status CORROBORATED by an actually-exhausted unified bucket. A bare 'rejected'
  // with healthy unified buckets is a PER-MODEL sub-limit rejection (e.g. Fable
  // weekly, tracked in scopedWeekly) that Anthropic reports on the unified-status
  // header — it must NOT bench or "block" the whole account, which still has
  // headroom for its other models. Guards both routing (_weeklyRawState) and the
  // TUI "blocked" label against the per-model→account-wide conflation. NOTE: this
  // is a display/inter-429 hint, not the primary bench — a genuinely-dead account
  // is benched account-wide by markRateLimited (status='throttled') on its next 429.
  _isAccountWideRejected(account) {
    const q = account?.quota || {};
    if (q.unifiedStatus !== 'rejected') return false;
    const floor = this._bandsFor(account).exhausted;
    return (Number.isFinite(q.unified5h) && q.unified5h >= floor)
      || (Number.isFinite(q.unified7d) && q.unified7d >= floor);
  }

  _weeklyRawState(account, now = Date.now()) {
    this._clearExpiredQuotas(account);
    this.capLiftActive(account, now);   // routing: end a lift that has run out, as before
    return this._weeklyTier(account, now);
  }

  /** The weekly tier from the readings AS THEY STAND — no expiry clearing, so the
   *  account table can ask the router's exact question without mutating the quota
   *  mid-render (the "exhausted" status word must never disagree with routing). */
  _weeklyTier(account, now = Date.now()) {
    const q = account.quota;
    const bands = this._bandsFor(account);
    if (this._isAccountWideRejected(account)) return 'exhausted';

    // Provider accounts (GLM/Kimi) carry their quota in providerSes/providerWk, NOT
    // unified7d — those fields are Anthropic-only. Without this, a provider at 83%
    // weekly (Kimi measured 2026-08-08) reads as 'unknown' = healthy, so the scheduler
    // keeps piling onto it instead of spreading load. The same thresholds apply.
    if (account.type === 'provider') {
      const sesUsed = q.providerSes != null ? clamp01(q.providerSes) : null;
      const wkUsed = q.providerWk != null ? clamp01(q.providerWk) : null;
      // The WEEKLY ladder tiers on the weekly window ALONE when the plan HAS one
      // (owner 2026-10-30: GLM serves to 100% of the session window; the old
      // Math.max(ses, wk) demoted a 97%-session / 20%-weekly key to 'critical' —
      // last-resort behind every Claude account with four-fifths of its weekly
      // window empty — council review 2026-10-31). A weeklyAbsent plan (providerWk
      // null: z.ai unlimited-weekly) keeps its historical ses-driven tiering — the
      // session window is its ONLY quota signal. Session availability otherwise
      // belongs to _isSessionQuotaUnavailable + PROVIDER_SES_WALL.
      const used = wkUsed != null ? wkUsed : (sesUsed ?? 0);
      // C3 CAP LIFT (provider twin): a lifted z.ai account tiers `normal` below
      // the wall so it can climb to the 0.90 card wall instead of being stranded
      // in reserve/critical by its own cap. Read-only: a display asks this too.
      if (this.capLiftActive(account, now, { peek: true })) {
        const ceil = this._capLiftCeiling(account, 'wk', now);
        if ((ceil == null && used < bands.exhausted) || (ceil != null && used < ceil)) return 'normal';
      }
      // USAGE CAP — checked FIRST, before every tier: a reservation is owner intent
      // and outranks both the tier ladder and the upstream verdict. There is no
      // upstreamAllows carve-out for providers anyway, but the ordering documents
      // that a cap can never be talked out of by the vendor's "allowed". The cap
      // reads the WORST window (max of ses/wk): a z.ai cap bounds total spend, and
      // the 5h reading is real consumption against it.
      const capUsed = Math.max(sesUsed ?? 0, wkUsed ?? 0);
      if (this._capped(account, capUsed, 'wk', now)) return 'capped';
      if (used >= bands.exhausted) return 'exhausted';
      if (used >= bands.critical && !this._spendsWholeWeek(account)) return 'critical';
      if (used >= bands.reserve) return 'reserve';
      if (used >= bands.soft) return 'soft';
      return 'normal';
    }

    if (q.unified7d == null) return 'unknown';

    const used = clamp01(q.unified7d);
    // C3 CAP LIFT (pre-mortem #10): while a general reset can be spent, the
    // soft/reserve/critical tiers would strand it — above 0.95 an account is
    // last-resort-only, so it never reaches the 100% claim point. Below the wall
    // (100%, or the give-back ceiling cap+drop) a lifted account tiers as
    // `normal`, at ordinary share; above the ceiling the ordinary logic applies.
    if (this.capLiftActive(account, now, { peek: true })) {
      const ceil = this._capLiftCeiling(account, 'wk', now);
      if (ceil == null && used < bands.exhausted) return 'normal';
      if (ceil != null && used < ceil) return 'normal';
    }
    // NEVER bench on utilization alone while the upstream explicitly says the account is
    // ALLOWED. Anthropic reports both a percentage and a verdict; the verdict is the
    // authority, and it keeps saying "allowed"/"allowed_warning" at 100% used. This mirrors
    // _isAccountWideRejected above, which already treats an explicit 'rejected' as decisive
    // for the negative case — the positive case was simply missing.
    // Measured 2026-08-06: one account sat benched at unified7d=1.00 with
    // unifiedStatus='allowed_warning' and returned 200 to a live request. Capacity the user
    // was waiting on, withheld because a threshold outranked the upstream's own answer.
    // 'exhausted' is the only state that removes an account from routing, so the override
    // is scoped to it — critical/reserve still apply their soft costs unchanged.
    // USAGE CAP — before the upstreamAllows carve-out BY DESIGN (red-team blocker 1):
    // a capped account is below its REAL limit, so upstream keeps saying "allowed"
    // right through the cap — the override exists for genuine over-limit-but-allowed
    // states and would otherwise make the cap a no-op on exactly the account it is
    // for (measured: this exact shape sat at unified7d=1.00 'allowed_warning').
    if (this._capped(account, used, 'wk', now)) return 'capped';
    const upstreamAllows = typeof q.unifiedStatus === 'string' && q.unifiedStatus.startsWith('allowed');
    if (used >= bands.exhausted && !upstreamAllows) return 'exhausted';
    if (used >= bands.critical) return 'critical';
    if (used >= bands.reserve) return 'reserve';
    if (used >= bands.soft) return 'soft';
    return 'normal';
  }

  _weeklyPaceState(account, now = Date.now(), { peek = false } = {}) {
    // Provider quota lives in separate fields — see _weeklyRawState.
    if (account.type === 'provider') return peek ? this._weeklyTier(account, now) : this._weeklyRawState(account, now);
    if (account.quota.unified7d == null) return 'unknown';
    if (this._weeklyRefilledByLift(account, now)) return peek ? this._weeklyTier(account, now) : this._weeklyRawState(account, now);
    const effective = this._effectiveWeeklyUsage(account);
    const bands = this._bandsFor(account);
    if (effective >= bands.exhausted) return 'exhausted';
    if (effective >= bands.critical) return 'critical';
    if (effective >= bands.reserve) return 'reserve';
    if (effective >= bands.soft) return 'soft';
    return 'normal';
  }

  _effectiveWeeklyUsage(account) {
    const q = account.quota;
    const used = clamp01(q.unified7d ?? 0);
    if (!q.unified7dReset) return used;

    const remainingMs = Math.max(0, q.unified7dReset - Date.now());
    const elapsedRatio = clamp01((WEEK_MS - remainingMs) / WEEK_MS);
    const burnDebt = Math.max(0, used - elapsedRatio);
    return Math.min(1.5, used + burnDebt * this.scheduler.weeklyBurnDebtWeight);
  }

  /**
   * Update an account's quota from a background usage probe (fetchUsage result).
   * Same effect as learning quota from a live response, but for idle accounts.
   */
  applyUsageData(accountIndex, usage, { sentAt = null } = {}) {
    // A successful probe ends any escalation streak.
    if (this.accounts[accountIndex]?.quota) this.accounts[accountIndex].quota.consecutiveProbeFailures = 0;
    const account = this.accounts[accountIndex];
    if (!account || !usage) return;
    const q = account.quota;
    // CAPACITY LEDGER: prev stamps AND prev utilizations, so a probe observing the
    // window ADVANCE closes the old cycle with the OLD window's tank reading —
    // snapshot BEFORE the writes below clobber the fields with the new window's
    // values (the OAuth twin of the applyProviderUsage hook).
    const prevSesReset = q.unified5hReset;
    const prevWkReset = q.unified7dReset;
    const prevSesUtil = q.unified5h;
    const prevWkUtil = q.unified7d;

    if (usage.fiveHour) {
      if (usage.fiveHour.utilization != null) q.unified5h = clamp01(usage.fiveHour.utilization);
      if (usage.fiveHour.resetAt != null) {
        q.unified5hReset = usage.fiveHour.resetAt;
        this._noteCapWindowSpan(account, 'ses', usage.fiveHour.resetAt);
      }
      this._noteFiveHourReading(account, Date.now(), usage.fiveHour.utilization);
    }
    if (usage.sevenDay) {
      if (usage.sevenDay.utilization != null) q.unified7d = clamp01(usage.sevenDay.utilization);
      if (usage.sevenDay.resetAt != null) {
        q.unified7dReset = usage.sevenDay.resetAt;
        this._noteCapWindowSpan(account, 'wk', usage.sevenDay.resetAt);
      }
    }
    this.noteCapacityWindowAdvance(account.name, 'ses', prevSesReset, usage.fiveHour?.resetAt, prevSesUtil);
    this.noteCapacityWindowAdvance(account.name, 'wk', prevWkReset, usage.sevenDay?.resetAt, prevWkUtil);
    if (!usage.error) this.observeRoutingQuota(account, 'wk', usage.sevenDay, sentAt);
    // Utilization readings feed the capacity ESTIMATE. The probe path passes per-window
    // marks so the DELTA method can difference consecutive readings.
    this.capacity.noteUtilizationObserved(Date.now(), [
      { name: account.name, window: 'ses', utilization: usage.fiveHour?.utilization },
      { name: account.name, window: 'wk', utilization: usage.sevenDay?.utilization },
    ]);
    // Only a SUCCESSFUL probe carrying the flag speaks to this. A header-driven update
    // can't see the limits[] array, and a FAILED read knows nothing about the account's
    // caps — either one claiming "uncapped" would mislabel a capped account as having no
    // weekly limit, which is the exact wrong direction (it reads as free capacity).
    if (!usage.error && usage.weeklyAbsent !== undefined) q.weeklyAbsent = Boolean(usage.weeklyAbsent);
    // Same rule for the five-hour window. fetchUsage leaves the flag undefined when the
    // answer is ambiguous (old response shape, or a limit kind this build does not know).
    if (!usage.error && usage.fiveHourAbsent !== undefined) q.fiveHourAbsent = Boolean(usage.fiveHourAbsent);
    if (!usage.error && Array.isArray(usage.limitKinds)) q.usageLimitKinds = usage.limitKinds;
    // Per-model weekly sub-limits (Fable, Opus, ...). Replace wholesale with the
    // fresh probe set so a family that dropped out of the response doesn't linger
    // stale; expiry on reset is a backstop for the between-probe window. EXCEPTION:
    // a `reactive` scoped-429 bench is authoritative-high — while its resetAt is
    // still future, a lagging probe may neither lower it nor drop it (a probe that
    // omits the family, or reports the pre-429 level, would otherwise un-bench it
    // and trigger an immediate re-429 flap). _clearExpiredQuotas self-clears it at
    // resetAt even if probes die.
    if (usage.scopedWeekly) q.scopedWeekly = mergeScopedReadings(q.scopedWeekly, usage.scopedWeekly);
    if (usage.codexScopedFiveHour) q.codexScopedFiveHour = mergeScopedReadings(q.codexScopedFiveHour, usage.codexScopedFiveHour);

    q.lastProbeOkAt = Date.now();
    // C1 (finding 1): the SEND time orders this reading against a claim — a probe
    // sent before a claim and applied after it carries the pre-claim reading.
    q.lastProbeOkSentAt = Number.isFinite(sentAt) ? sentAt : q.lastProbeOkAt;
    // C3 give-back measurement: the FIRST successful probe after a give-back claim
    // records how far unified7d DROPPED — the value a give-back grant actually
    // returns (it only returns what the model used, never the whole weekly;
    // pre-mortem #7). Later lifts for this account use cap + drop as the ceiling.
    if (account.giveBack?.pendingAt != null && q.lastProbeOkSentAt > account.giveBack.pendingAt
      && usage.sevenDay?.utilization != null) {
      const utilBefore = account.giveBack.utilBefore;
      account.giveBack = { drop: Math.max(0, utilBefore - clamp01(usage.sevenDay.utilization)), at: Date.now() };
    }
    // A successful probe clears any recorded failure — freshness confirmed — including
    // the org-403 streak (a healthy probe proves the org still accepts OAuth).
    q.consecutiveOrgGone = 0;
    if (account.subscriptionGone) {
      account.subscriptionGone = false;
      console.log(`[Maxpool] "${account.name}" subscription check passed — un-benched (the org-403 was transient)`);
    }
    q.lastProbeError = null;
    q.lastProbeErrorAt = null;
    q.lastProbeErrorStatus = null;

    // If we just learned this account's weekly window while probing, re-evaluate
    // selection (same path as learning it from a live response).
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
  }

  applyCodexUsageData(accountIndex, usage, { sentAt = Date.now(), partial = false } = {}) {
    const account = this.accounts[accountIndex];
    if (!account || !usage || usage.error || sentAt < (account.codexQuotaSentAt || 0)) return;
    // A positive reset must be followed by a full, newer quota read showing
    // the weekly wall cleared before dropping its last observed 429 bench.
    const wall = this.scheduler.weeklyExhaustedThreshold;
    if (!partial && account.lastClaimAt && sentAt >= account.lastClaimAt
      && account.status === 'throttled' && account.lastError === 'rate_limited'
      && account.lastErrorAt <= account.lastClaimAt && account.quota.unified7d >= wall
      && usage.sevenDay?.utilization < wall && usage.sevenDay.resetAt > sentAt) {
      account.status = 'active';
      account.rateLimitedUntil = null;
      account.lastError = null;
      account.lastErrorAt = null;
    }
    account.codexQuotaSentAt = sentAt;
    const q = account.quota;
    const emptyInventory = !partial && usage.quotaInventoryPresent !== false && Array.isArray(usage.modelBuckets)
      && !usage.fiveHour && !usage.sevenDay && !usage.modelBuckets.length && !usage.modelFiveHourBuckets?.length;
    const confirmsNoWeekly = emptyInventory && !q.unified5hReset && !q.unified7dReset;
    if (usage.fiveHour) {
      q.codexSharedFiveHourVerified = true;
      q.codexFiveHourAbsent = false;
    } else if (emptyInventory || (!partial && (usage.sevenDay || usage.modelFiveHourBuckets?.length || usage.modelBuckets?.length))) {
      // A full provider snapshot supersedes the old parser's ambiguous shared value.
      q.unified5h = q.unified5hReset = null;
      q.codexSharedFiveHourVerified = true;
      q.codexFiveHourAbsent = true;
    }
    if (Number.isFinite(usage.sevenDay?.utilization) && Number.isFinite(usage.sevenDay?.resetAt)) {
      account.quota.codexWeeklyReadingAt = sentAt;
    }
    const named = (buckets, previous) => {
      const entries = partial ? { ...previous } : {};
      for (const bucket of buckets || []) {
        const key = bucket.normalModelSlug || bucket.slug;
        if (!key) continue;
        entries[key] = { utilization: bucket.utilization, resetAt: bucket.resetAt, isActive: true };
        // Some probes label a meter with an exact catalog model (e.g. Spark).
        // Observed active-limit headers are authoritative when both are present.
        if (/^(gpt-|o[1-9])/i.test(bucket.name || '') && !Object.hasOwn(q.codexLimitByModel || {}, bucket.name)) {
          q.codexLimitByModel = { ...q.codexLimitByModel, [bucket.name]: key };
        }
      }
      return entries;
    };
    this.applyUsageData(accountIndex, {
      fiveHour: usage.fiveHour,
      sevenDay: usage.sevenDay,
      scopedWeekly: named(usage.modelBuckets, q.scopedWeekly),
      codexScopedFiveHour: named(usage.modelFiveHourBuckets, q.codexScopedFiveHour),
      ...(usage.sevenDay ? { weeklyAbsent: false } : confirmsNoWeekly ? { weeklyAbsent: true } : {}),
    }, { sentAt });
    if (usage.resetCredits) {
      const summary = { ...usage.resetCredits, checkedAt: Date.now() };
      account.codexResetCredits = summary;
      account.quota.codexResetCredits = summary;
    }
  }

  applyCodexQuotaHeaders(accountIndex, headers, sentAt, model) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    this._noteAccountResponse(account);
    // This reply's own quota write sets its baseline on EVERY path: a header older than
    // another reply's (the guard below is about the quota write only) and one with no quota
    // headers still mark the moment this reply started. A fresh header sets it after its own
    // write, so the reply's own reading is where it starts, never a reading during it.
    if (sentAt < (account.codexQuotaSentAt || 0)) { this._noteFiveHourReading(account); return; }
    const parsed = parseCodexQuota(headers);
    const activeLimit = parseCodexActiveLimit(headers);
    if (model && activeLimit) {
      account.quota.codexLimitByModel = { ...account.quota.codexLimitByModel, [model]: activeLimit };
    }
    if (!Object.keys(parsed).length) { this._noteFiveHourReading(account); return; }
    account.quota.lastHeaderQuotaAt = Date.now();
    const window = (utilization, resetAt) => utilization == null ? null : { utilization, resetAt };
    this.applyCodexUsageData(accountIndex, {
      fiveHour: window(parsed.unified5h, parsed.unified5hReset),
      sevenDay: window(parsed.unified7d, parsed.unified7dReset),
      modelBuckets: parsed.modelBuckets,
      modelFiveHourBuckets: parsed.modelFiveHourBuckets,
    }, { sentAt, partial: true });
    this._noteFiveHourReading(account);   // a reply with no 5-hour meter: baseline only
  }

  /**
   * Record a background probe FAILURE for an account (called by the prober instead
   * of swallowing the error). Surfaced in getStatus()/the TUI so a persistently
   * failing probe is visible; the stored quota values are left untouched (they age
   * into the staleness marker rather than being blanked — see applyUsageData's
   * `!= null` guards, which are load-bearing for weekly routing).
   */
  recordProbeError(accountIndex, message, status = null) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    const q = account.quota;
    q.lastProbeError = message ? String(message).slice(0, 160) : 'probe failed';
    q.lastProbeErrorAt = Date.now();
    q.lastProbeErrorStatus = Number.isFinite(status) ? status : null;
    // ESCALATE A SYSTEMIC PROBE FAILURE. These fields were written and never read by
    // anything, so a probe failing on every call would do so in total silence.
    // (Correction: an earlier version of this comment claimed the Anthropic quota probe was
    // dead because /v1/usages and /v1/usage 404. Those are the KIMI PROVIDER endpoints
    // (src/oauth.js fetchProviderUsage). Anthropic's OAuth quota endpoint is
    // /api/oauth/usage and it is healthy — every account carries a recent lastProbeOkAt and
    // zero consecutive failures, and this escalation has never fired. The guard is still
    // worth having; the diagnosis that motivated it was wrong.)
    q.consecutiveProbeFailures = (q.consecutiveProbeFailures || 0) + 1;
    const n = q.consecutiveProbeFailures;
    // ORG-403 LATCH REQUIRES ITS OWN STRIKES (2026-10-08, false "no sub" on
    // a live account). `n` mixes EVERY probe failure — network timeouts first among
    // them — so after a flapping-network morning one genuine org-403 can arrive with
    // n already >= 3 and bench a LIVE subscription (measured: latch fired at "x6"
    // with exactly one org-403 in the whole week's log; 104 successful requests the
    // same day). The subscription verdict must count only consecutive org-403s.
    const isOrgGone = status === 403
      && /not allowed for this organization|disabled.*subscription|subscription.*disabled|organization has disabled/i.test(String(message));
    if (isOrgGone) {
      q.consecutiveOrgGone = (q.consecutiveOrgGone || 0) + 1;
    } else {
      q.consecutiveOrgGone = 0;   // any OTHER outcome breaks the org-gone streak
    }
    const orgN = q.consecutiveOrgGone;
    // A SUSTAINED ORG-403 is the subscription being gone (canceled Max plan lapsing
    // server-side — measured 2026-09-18/20: "OAuth authentication is currently not
    // allowed for this organization" on two canceled accounts).
    // The quota endpoint refuses before any quota question is answered, so probing is
    // pure waste. Latch subscriptionGone (3 strikes, like the 401 rule): the prober
    // skips the account, the TUI says why, and routing treats it as unavailable. A
    // successful re-auth clears it (updateAccountTokens).
    if (isOrgGone && orgN >= 3 && !account.subscriptionGone) {
      account.subscriptionGone = true;
      account._subRecheckAt = Date.now();   // first recheck one full window after latching
      console.error(`[Maxpool] "${account.name}" subscription disabled at the organization (HTTP 403 x${orgN}) — benching it. Re-enable after re-subscribing, or remove the account (a → d).`);
    }
    // A SUSTAINED 401 is dead credentials, not a blip. Latch refreshDead so (a) the
    // prober stops re-POSTing a rejected token every 60s forever — measured 2026-08-10:
    // 8 disabled accounts each past 20 consecutive 401s, hammering Anthropic's OAuth
    // endpoint for nothing — and (b) the TUI can SHOW that the account needs re-login
    // instead of leaving the user to guess. Cleared on a successful re-auth
    // (updateAccountTokens) exactly like a refresh-path invalid_grant.
    // Three strikes, not one: a single 401 can be a transient edge/token-rotation race.
    if (status === 401 && n >= 3 && !account.refreshDead) {
      account.refreshDead = true;
      console.error(`[Maxpool] "${account.name}" credentials rejected ${n}x (HTTP 401) — marking it needs re-login. `
        + 'Re-authenticate via the TUI (a → l). Probing stops until then.');
    }
    // Once, at a threshold that cannot be a blip, then every 100th so it stays visible
    // without walling the log.
    if (n === PROBE_FAILURE_ALERT_AT || (n > PROBE_FAILURE_ALERT_AT && n % 100 === 0)) {
      console.error(`[Maxpool] Quota probe has failed ${n}x in a row for "${account.name}"`
        + `${status ? ` (HTTP ${status})` : ''}: ${q.lastProbeError}. `
        + 'Weekly quota can only be learned from upstream 429 headers until this recovers, '
        + 'so an account that has not hit a 429 will show a blank weekly.');
    }
  }

  /**
   * Update a PROVIDER account's quota from a provider usage probe
   * (fetchProviderUsage). z.ai maps to Ses/Wk token windows; Kimi has no pollable
   * source and only sets a `console-only` marker. Writes ONLY the provider* fields
   * (never the unified or scopedWeekly fields) so a provider reading can't reach
   * the OAuth quota gates.
   */
  /** Store the latest Claude reset-grant listing (prober piggyback). */
  applyResetGrants(accountIndex, listing, now = Date.now()) {
    const account = this.accounts[accountIndex];
    if (!account || !listing) return;
    if (listing.error) {
      // A failed check must not erase the last good count (2026-11-10: "2~119d" went
      // blank after one transient non-2xx, with no reset claimed). Keep the previous
      // listing, mark it stale, and keep checkedAt = the last GOOD read. Never good
      // before → stay null (nothing to show).
      if (account.resetGrants) {
        account.resetGrants = { ...account.resetGrants, stale: true, lastError: String(listing.error), lastErrorAt: now };
      }
      this._holdLiftThroughFailure(account, now);
      return;
    }
    account.resetGrants = {
      grants: listing.grants || [],
      nextGrantId: listing.nextGrantId ?? null,
      cooldownUntil: listing.cooldownUntil ?? null,
      eligible: listing.eligible !== false,
      checkedAt: now,
      stale: false,
    };
    this.observeResetInventory(account, (listing.grants || [])
      .filter(g => g && (g.resetsLeft ?? 1) > 0)
      .map(g => ({ id: g.id, endsAt: g.endsAt ?? null, expired: g.expired === true || g.endsAt != null && g.endsAt <= now, window: appliesTo(g).includes('general') ? 'weekly' : 'model' })), now);
    // C3: re-evaluate the cap lift from the fresh listing.
    this.refreshCapLift(accountIndex, now, 'listing refreshed');
  }

  /** Store the latest reset-card listing for an account (prober piggyback).
   *  Read by redeem policy AND by _scoreAccount's reset-aware preference. */
  /** Monthly-normalized price for the Capacity page's $/1M column (display-only;
   *  never touches routing). Claude accounts read config.scheduler.monthlyPriceUSD
   *  (name → USD/mo; no per-account price API exists), providers get theirs from
   *  the z.ai subscription API via the prober. */
  applyMonthlyPrice(accountIndex, usd) {
    const a = this.accounts[accountIndex];
    if (a) a.monthlyPriceUSD = usd;
  }

  monthlyPriceFor(account) {
    // Billing belongs to the operator. Never use a linked worker's prices.
    if (account?.remote) return null;
    // GLM: the live z.ai subscription value (renewPrice ÷ cycle months, from the prober)
    // is authoritative; a configured `plan` (receipts) is only the fallback.
    if (account?.type === 'provider') return account.monthlyPriceUSD ?? planMonthlyUSD(account?.plan);
    const pm = planMonthlyUSD(account?.plan);
    if (pm != null) return pm;
    const tbl = this.scheduler?.monthlyPriceUSD;
    if (tbl && typeof tbl === 'object') {
      const hit = tbl[account?.name] ?? tbl['*'];
      if (Number.isFinite(hit)) return hit;
    }
    // Owner 2026-11-06: every Anthropic account is monthly $200 — the default plan below.
    return account && isClaudeOAuthAccount(account) ? DEFAULT_CLAUDE_PLAN.priceUsd / DEFAULT_CLAUDE_PLAN.billingMonths : null;
  }

  applyResetCards(accountIndex, cards) {
    const account = this.accounts[accountIndex];
    if (!account || !cards) return;
    if (cards.error) {
      // A4 (2026-11-10): keep-last-good, same as Claude grants. The old
      // `resetCards = null` blanked the count on any transient error (the z.ai
      // twin of the "2 → gone → back" flicker) and handed a wrong 0 to routing.
      // Never good before → stay null.
      if (account.resetCards) {
        account.resetCards = { ...account.resetCards, stale: true, lastError: String(cards.error), lastErrorAt: Date.now() };
      }
      this._holdLiftThroughFailure(account);
      return;
    }
    // DRIFT = a 200 the parser can't have meant (pre-mortem #17): expected arrays
    // missing, or raw entries present but none kept — treated EXACTLY like an
    // error: keep the last good cards (marked stale) and leave the cap lift on
    // its grace window (finding 11: re-evaluating the lift on a drifted listing
    // ended it at once instead of after the grace).
    const drift = !Array.isArray(cards.fiveHour) || !Array.isArray(cards.weekly);
    if (drift) {
      if (account.resetCards) {
        account.resetCards = { ...account.resetCards, stale: true, lastError: 'listing drift (unexpected payload shape)', lastErrorAt: Date.now() };
      }
      this._holdLiftThroughFailure(account);
      return;
    }
    account.resetCards = {
      fiveHour: cards.fiveHour,
      weekly: cards.weekly,
      checkedAt: Date.now(),
      stale: false,
      lastError: null,
    };
    const liveCard = window => c => c && c.recordId != null
      ? [{ id: c.recordId, endsAt: c.expiresAt ?? null, expired: c.expired || c.expiresAt != null && c.expiresAt <= account.resetCards.checkedAt, window }] : [];
    this.observeResetInventory(account, [...cards.weekly.flatMap(liveCard('weekly')), ...cards.fiveHour.flatMap(liveCard('5h'))]);
    // C3: a z.ai weekly card can start the lift too.
    this.refreshCapLift(accountIndex, Date.now(), 'cards refreshed');
  }

  /** A row the provider still reports unused at its deadline proves expiry. A row that
   *  simply disappeared may have been spent elsewhere: report that uncertainty. */
  observeResetInventory(account, items = [], now = Date.now()) {
    if (!account || account.remote) return;
    const prev = account._resetInventory || [];
    const live = items.filter(i => i?.id != null && !i.expired);
    account._resetInventory = live.map(({ id, endsAt, window }) => ({ id, endsAt, window }));
    for (const r of prev) {
      if (!Number.isFinite(r.endsAt) || r.endsAt > now) continue;
      const row = items.find(i => String(i.id) === String(r.id) && i.window === r.window);
      if (row && !row.expired) continue;
      const noted = noteResetOutcome(account, row?.expired ? RESET_OUTCOME.EXPIRED : RESET_OUTCOME.UNCONFIRMED,
        { window: r.window, id: r.id, now: r.endsAt });
      if (noted) noted.seenAt = now;
    }
  }

  /** Remove one card recordId from the stored list after a SUCCESSFUL redeem
   *  (A4): the follow-up read can fail, and a redeemed card that lingers keeps
   *  feeding _holdsUsableReset a discount for capacity that no longer exists. */
  removeResetCard(accountIndex, recordId) {
    const account = this.accounts[accountIndex];
    if (!account?.resetCards || recordId == null) return;
    const rm = c => c.recordId !== recordId;
    account.resetCards = {
      ...account.resetCards,
      fiveHour: (account.resetCards.fiveHour || []).filter(rm),
      weekly: (account.resetCards.weekly || []).filter(rm),
    };
  }

  applyProviderUsage(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    if (!account || !usage) return;
    const q = account.quota;
    // CAPACITY LEDGER: snapshot the previous reset stamps AND utilizations so a probe
    // observing the window ADVANCE (new stamp) closes the capacity cycle at the old
    // boundary WITH the old window's tank reading — covers windows whose old stamp
    // was never learned (clock-close can't fire). Snapshot before the writes below.
    const prevSesReset = q.providerSesReset;
    const prevWkReset = q.providerWkReset;
    const prevSesUtil = q.providerSes;
    const prevWkUtil = q.providerWk;
    if (usage.error) {
      // Distinguish "no pollable quota" (Kimi) from a transient probe failure.
      // Never clear existing values on a transient error — let them age into the
      // staleness marker instead of blanking the bars.
      if (usage.source === 'console-only') q.providerQuotaSource = 'console-only';
      return;
    }
    if (usage.noPlan) {
      // The key authenticates but the account HAS no plan (z.ai code 500 "no coding
      // plan", e.g. cancelled/expired — measured 2026-11-08). That is a stable
      // terminal state for the quota probe: show it in the row instead of "probing"
      // forever, and stop treating the row as a quota unknown.
      q.providerQuotaSource = 'zai';
      q.noPlan = true;
      q.providerSes = null; q.providerSesReset = null;
      q.providerWk = null; q.providerWkReset = null;
      q.lastProbeOkAt = Date.now();
      return;
    }
    q.providerQuotaSource = usage.source || 'zai';
    q.noPlan = false; // a real reading means the plan exists (renewed / re-bought)
    if (usage.ses) {
      if (sameZaiWindow(q.zaiSessionRedeemedUntil, usage.ses.resetAt)) q.providerSes = null;
      else if (usage.ses.utilization != null) q.providerSes = clamp01(usage.ses.utilization);
      if (usage.ses.resetAt != null) {
        q.providerSesReset = usage.ses.resetAt;
        this._noteCapWindowSpan(account, 'ses', usage.ses.resetAt);
      }
      // A window already redeemed stores no reading, whatever the probe carried.
      this._noteFiveHourReading(account, Date.now(), q.providerSes == null ? undefined : usage.ses.utilization);
    }
    if (usage.wk) {
      if (sameZaiWindow(q.zaiWeekRedeemedUntil, usage.wk.resetAt)) q.providerWk = null;
      else if (usage.wk.utilization != null) q.providerWk = clamp01(usage.wk.utilization);
      if (usage.wk.resetAt != null) {
        q.providerWkReset = usage.wk.resetAt;
        this._noteCapWindowSpan(account, 'wk', usage.wk.resetAt);
      }
      q.weeklyAbsent = false;
    } else {
      // Weekly window absent from this plan/response — clear so a stale weekly
      // reading doesn't linger after a plan/window change. A SUCCESSFUL poll that
      // carries no weekly is positive knowledge that the plan has none: measured
      // 2026-08-06, z.ai `max` returns exactly one TOKENS_LIMIT (unit 3 = the 5h
      // session) and no unit-6 weekly, so GLM's blank Wk is correct, not a gap.
      q.providerWk = null;
      q.providerWkReset = null;
      q.weeklyAbsent = true;
    }
    q.lastProbeOkAt = Date.now();
    const window = capacityKpiWindow(account);
    this.observeRoutingQuota(account, window, window === 'ses' ? usage.ses : usage.wk);
    this.noteCapacityWindowAdvance(account.name, 'ses', prevSesReset, usage.ses?.resetAt, prevSesUtil);
    this.noteCapacityWindowAdvance(account.name, 'wk', prevWkReset, usage.wk?.resetAt, prevWkUtil);
    this.capacity.noteUtilizationObserved(Date.now(), [
      { name: account.name, window: 'ses', utilization: usage.ses?.utilization },
      { name: account.name, window: 'wk', utilization: usage.wk?.utilization },
    ]);
  }

  /**
   * True when the background quota probe hasn't succeeded in > 3× its interval —
   * the last-known scoped/provider values are aging with no confirmation. Returns
   * false when the probe is off (nothing to be stale against) or has never yet
   * succeeded (startup — shown as "no data", not "stale").
   */
  _quotaProbeStale(account, now = Date.now()) {
    const interval = this.quotaProbeIntervalMs;
    if (!interval || interval <= 0) return false;
    const last = account?.quota?.lastProbeOkAt;
    if (last == null) return false;
    // 3× interval (min 3 min): the probe now rolls through accounts one at a time
    // (a full sweep ~ N × interval/6), so a healthy account refreshes well inside
    // this window — the marker only fires on a genuine multi-sweep probe failure.
    return (now - last) > Math.max(3 * interval, 180_000);
  }

  _noteAccountResponse(account) {
    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();
  }

  /** Called by every writer that stores a 5-hour utilization. Stamps the reading's own time
   *  whenever the writer received a 5-hour number (the same number again included: the stamp
   *  says when the number was last measured), and hands each live reply on the account its
   *  baseline: the first reading its own response applied, taken after its first upstream
   *  byte (design stage 6). */
  _noteFiveHourReading(account, when = Date.now(), received) {
    const q = account.quota;
    // Every reading a writer received is a reading, the same number again included: the
    // stamp says when the account's 5-hour number was last MEASURED, which is what a
    // reading's age and a reply's own baseline mean. `received` is the value the writer
    // got; absent means "no 5-hour meter in it", which moves nothing.
    if (Number.isFinite(received)) q.fiveHourReadAt = when;
    const live = this._quotaObsLeases?.get(account);
    if (!live) return;
    const reading = fiveHourReading(account);
    for (const lease of live) {
      const firstByteAt = lease.requestInfo?._firstUpstreamByteAt;
      if (!(Number.isFinite(firstByteAt) && firstByteAt !== lease.quotaObsFirstByteBefore)) continue;
      this.quotaObservations.setBaseline(lease.quotaObs, reading, firstByteAt);
    }
  }

  /**
   * Did this Anthropic answer carry a five-hour window? Reads header NAMES only.
   * - a 5h utilization header, or a refusal Anthropic attributes to the five-hour
   *   window (representative claim), means the window exists;
   * - utilization headers for the weekly only (7d, or a per-model 7d_*) mean
   *   Anthropic reported no five-hour window for this account;
   * - any other window name is one this build does not know: leave the flag as it
   *   was and log the name once, so a renamed window is never read as "absent".
   */
  _noteFiveHourWindow(account, headers) {
    const q = account.quota;
    const windows = [];
    for (const key of Object.keys(headers || {})) {
      const m = /^anthropic-ratelimit-unified-(.+)-utilization$/.exec(key.toLowerCase());
      if (m) windows.push(m[1]);
    }
    const claim = String(headers?.['anthropic-ratelimit-unified-representative-claim'] || '').toLowerCase();
    if (windows.length) q.unifiedWindowsSeen = [...new Set(windows)].sort();
    if (windows.includes('5h') || claim.includes('five_hour')) {
      q.fiveHourAbsent = false;
      return;
    }
    if (!windows.length) return;
    const unknown = windows.filter(w => w !== '7d' && !w.startsWith('7d_'));
    if (unknown.length) {
      this._unknownWindowsLogged ??= new Set();
      for (const w of unknown) {
        if (this._unknownWindowsLogged.has(w)) continue;
        this._unknownWindowsLogged.add(w);
        console.log(`[Maxpool] Anthropic reported a usage window this build does not know: "${w}"`);
      }
      return;
    }
    q.fiveHourAbsent = true;
  }

  /**
   * Update an account's quota tracking from upstream response headers.
   */
  updateQuota(accountIndex, headers) {
    const account = this.accounts[accountIndex];
    if (!account) return;

    // Utilization from RESPONSE HEADERS (every request) feeds the capacity estimate's
    // delta marks too — header-driven moves arrive far more often than probe cycles.
    const hdrU5 = parseFloat(headers['anthropic-ratelimit-unified-5h-utilization']);
    const hdrU7 = parseFloat(headers['anthropic-ratelimit-unified-7d-utilization']);
    if (!isNaN(hdrU5) || !isNaN(hdrU7)) {
      this.capacity.noteUtilizationObserved(Date.now(), [
        { name: account.name, window: 'ses', utilization: isNaN(hdrU5) ? undefined : clamp01(hdrU5) },
        { name: account.name, window: 'wk', utilization: isNaN(hdrU7) ? undefined : clamp01(hdrU7) },
      ]);
    }

    // Unified rate limits (Claude Max)
    const u5h = parseFloat(headers['anthropic-ratelimit-unified-5h-utilization']);
    const u7d = parseFloat(headers['anthropic-ratelimit-unified-7d-utilization']);
    if (!isNaN(u5h)) {
      account.quota.unified5hRaw = u5h;
      account.quota.unified5h = clamp01(u5h);
    }
    if (!isNaN(u7d)) {
      account.quota.unified7dRaw = u7d;
      account.quota.unified7d = clamp01(u7d);
      account.quota.weeklyHeaderAt = Date.now();
    }

    this._noteFiveHourWindow(account, headers);

    const r5h = headers['anthropic-ratelimit-unified-5h-reset'];
    const r7d = headers['anthropic-ratelimit-unified-7d-reset'];
    if (r5h) account.quota.unified5hReset = parseResetHeader(r5h);
    // A reply's own quota write, header or not: stamps the reading it carried and sets the
    // baseline of the reply it belongs to (GLM and Kimi replies carry no 5-hour header).
    this._noteFiveHourReading(account, Date.now(), isNaN(u5h) ? undefined : clamp01(u5h));
    if (r7d) {
      account.quota.unified7dReset = parseResetHeader(r7d);
      this.observeRoutingQuota(account, 'wk', { utilization: u7d, resetAt: account.quota.unified7dReset });
    }

    // We switched to this account to discover its weekly quota; now that we
    // know it, flag for re-evaluation so selection can pick the best account.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[Maxpool] Learned weekly quota for "${account.name}", re-evaluating selection`);
    }

    const uStatus = headers['anthropic-ratelimit-unified-status'];
    if (uStatus) {
      // 'rejected' with HEALTHY unified buckets is a PER-MODEL sub-limit rejection
      // (e.g. Fable weekly) — Anthropic surfaces it on the account-wide status
      // header, but recording it account-wide would bench the account for EVERY
      // model and render it "blocked" (the per-model cap is tracked in scopedWeekly).
      // Only honor 'rejected' when a unified bucket corroborates a real account block.
      const floor = this.scheduler.weeklyExhaustedThreshold;
      const unifiedExhausted =
        (Number.isFinite(account.quota.unified5h) && account.quota.unified5h >= floor)
        || (Number.isFinite(account.quota.unified7d) && account.quota.unified7d >= floor);
      account.quota.unifiedStatus = (uStatus === 'rejected' && !unifiedExhausted) ? 'allowed' : uStatus;
    }

    // Standard rate limits (API key accounts)
    const tokensLimit = parseInt(headers['anthropic-ratelimit-tokens-limit'], 10);
    const tokensRemaining = parseInt(headers['anthropic-ratelimit-tokens-remaining'], 10);
    const tokensReset = headers['anthropic-ratelimit-tokens-reset'];
    const requestsLimit = parseInt(headers['anthropic-ratelimit-requests-limit'], 10);
    const requestsRemaining = parseInt(headers['anthropic-ratelimit-requests-remaining'], 10);
    const requestsReset = headers['anthropic-ratelimit-requests-reset'];

    if (!isNaN(tokensLimit)) account.quota.tokensLimit = tokensLimit;
    if (!isNaN(tokensRemaining)) account.quota.tokensRemaining = tokensRemaining;
    if (!isNaN(requestsLimit)) account.quota.requestsLimit = requestsLimit;
    if (!isNaN(requestsRemaining)) account.quota.requestsRemaining = requestsRemaining;

    if (tokensReset) account.quota.resetsAt = tokensReset;
    else if (requestsReset) account.quota.resetsAt = requestsReset;

    const genericLimit = parseFirstInt(headers, [
      'x-ratelimit-limit',
      'x-rate-limit-limit',
      'ratelimit-limit',
      'x-ratelimit-limit-requests',
      'x-ratelimit-requests-limit',
    ]);
    const genericRemaining = parseFirstInt(headers, [
      'x-ratelimit-remaining',
      'x-rate-limit-remaining',
      'ratelimit-remaining',
      'x-ratelimit-remaining-requests',
      'x-ratelimit-requests-remaining',
    ]);
    const genericReset = parseResetHeader(firstHeader(headers, [
      'x-ratelimit-reset',
      'x-rate-limit-reset',
      'ratelimit-reset',
      'x-ratelimit-reset-requests',
      'x-ratelimit-requests-reset',
    ]));

    if (genericLimit != null) account.quota.genericLimit = genericLimit;
    if (genericRemaining != null) account.quota.genericRemaining = genericRemaining;
    if (genericReset != null) account.quota.genericReset = genericReset;

    // Stamp header-freshness ONLY when a real quota header actually arrived — so a
    // header-less response never falsely marks the bars fresh. Drives the TUI's
    // "busy account isn't stale even if its background probe is 429-throttled".
    const gotQuotaHeader = !isNaN(u5h) || !isNaN(u7d)
      || !isNaN(tokensLimit) || !isNaN(tokensRemaining)
      || !isNaN(requestsLimit) || !isNaN(requestsRemaining)
      || genericLimit != null || genericRemaining != null;
    if (gotQuotaHeader) account.quota.lastHeaderQuotaAt = Date.now();

    this._noteAccountResponse(account);

    // Log when approaching quota
    if (this._isNearQuota(account)) {
      const pct = account.quota.unified7d != null
        ? (account.quota.unified7d * 100).toFixed(1)
        : account.quota.tokensLimit
          ? ((1 - account.quota.tokensRemaining / account.quota.tokensLimit) * 100).toFixed(1)
          : '?';
      const reason = this._isSessionQuotaUnavailable(account) ? 'session quota' : `weekly ${this._weeklyRawState(account)}`;
      const logKey = `${reason}:${pct}`;
      if (account.lastQuotaLogKey !== logKey) {
        account.lastQuotaLogKey = logKey;
        console.log(`[Maxpool] Account "${account.name}" at ${pct}% usage — limiting new placement (${reason})`);
      }
    }
  }

  /** Restore the ledger from persisted state. A BOOT GAP (the open cycle's last
   *  accrual is far behind now) means maxpool was down for part of that cycle, so the
   *  cycle is no longer a truthful capacity observation — flag it partial (B2/SC6).
   *  It still displays; it is excluded from averages. */
  restoreCapacityState(payload, now = Date.now(), downtimeMs = null, { pending = null } = {}) {
    // Preserve the test seam across the ledger swap (fromSerialized returns a fresh
    // instance; without this the zero-floor harness override dies on any restore).
    const floorOverride = this.capacity?._readFloorOverride ?? null;
    this.capacity = CapacityLedger.fromSerialized(payload);
    this.capacity._readFloorOverride = floorOverride;
    this._bindCapacityIdentity({ pending });
    // Partial is keyed on MAXPOOL'S OWN downtime, NEVER on the account's last request:
    // an account parked >10min mid-cycle is normal fleet rotation, and keying on its
    // last request discarded valid observations on every reload (red-team F3). The
    // caller passes measured downtime (state mtime at save → boot now); when it
    // cannot (a seamless reload handoff — the old worker was provably serving
    // throughout), null skips the check entirely.
    // 60s absorbs a restart's own turnaround; anything longer is real downtime, and
    // it disqualifies EVERY open cycle (maxpool was not serving, so no account could
    // deliver its true capacity) — the downtime is a property of the process, not of
    // any one account's traffic.
    if (!(downtimeMs > 60_000)) return;
    const spannedDays = new Set();
    for (let t = now - downtimeMs; t <= now; t += 3600_000) spannedDays.add(new Date(t).toISOString().slice(0, 10));
    spannedDays.add(new Date(now).toISOString().slice(0, 10));
    for (const name of this.capacity.accounts()) {
      if (this.capacity.openCycle(name, 'ses') || this.capacity.openCycle(name, 'wk')) {
        this.capacity.markPartial(name, { reason: 'maxpool-downtime' });
      }
      for (const day of spannedDays) this.capacity.markDayPartial(name, day);
    }
  }

  /** Accrue ONE request's tokens into the capacity ledger (per-request values; the
   *  server seam has already applied max-semantics for streamed output). */
  /** The capacity ESTIMATE for an account+window, from live utilization. Falls back
   *  to null when the vendor reports no utilization for that window (the no-weekly GLM
   *  plans), the account has not accrued, or it is already throttled. */
  capacityEstimate(accountIndex, window) {
    const a = this.accounts[accountIndex];
    if (!a) return null;
    const q = a.quota || {};
    const util = window === 'wk'
      ? (a.type === 'provider' ? q.providerWk : q.unified7d)
      : (a.type === 'provider' ? q.providerSes : q.unified5h);
    return this.capacity.estimateFromUtilization(a.name, window, util) || null;
  }

  /** Measured TANK for an account+window: capacity, not delivery. Prefers completed
   *  cycles (tokens ÷ closing utilization, averaged); falls back to the live open
   *  window's estimate so a row is useful from minute one instead of reading
   *  "no completed cycle yet" while the vendor is plainly reporting a percentage. */
  capacityTank(accountIndex, window) {
    const a = this.accounts[accountIndex];
    if (!a) return null;
    // One account = one history, wherever it ran. A mirror/benched pair (same identity)
    // is the SAME account seen from two pools: union this pool's ledger cycles with the
    // cycles every linked pool exported — never "the ledger with more cycles wins".
    if (a.remote || a.poolBenchedBy) {
      const merged = this.capacityHistory(a, window);
      const t = tankStatsFromCycles(merged, window, {
        readFloor: this.capacity._readFloorOverride, ignoreCeiling: this.capacity._readFloorOverride != null });
      if (t) return { ...t, source: 'cycles' };
      // D3 (audit 2026-11-18): no admitted history — fall back to the exported OPEN
      // cycle's live estimate so the row shows the running week instead of '--'.
      const op = a.remoteOpen?.[window];
      if (op && Number.isFinite(op.est) && op.est > 0) {
        return { avg: Math.round(op.est), last: Math.round(op.est), prev: null, recent: Math.round(op.est),
          recentN: 1, n: 0, exact: 1, bounded: 0, lowerBound: false,
          source: 'live', utilization: op.peakUtilization ?? null, method: 'exported-open', fresh: true };
      }
      // An older cloud's exported aggregate (remoteTank) is on the legacy input+output
      // axis: never shown, never blended.
      return null;
    }
    const measured = this.capacity.tankStats(a.name, window);
    if (measured) return { ...measured, source: 'cycles' };
    const est = this.capacityEstimate(accountIndex, window);
    if (!est) return null;
    // Same rounding-noise guard as tankStats: a 1%-full window divides by vendor
    // whole-percent rounding and can read absurd (measured live: 455k ÷ 1% = "≥45M").
    // Below the floor the reading is noise — withhold rather than print a fiction.
    if (est.utilization < TANK_MIN_UTIL) return null;
    return {
      avg: est.tokens, last: est.tokens, n: 0, exact: est.lowerBound ? 0 : 1,
      bounded: est.lowerBound ? 1 : 0, lowerBound: Boolean(est.lowerBound),
      source: 'live', utilization: est.utilization, method: est.method, fresh: est.fresh,
    };
  }

  /** Identity of a row: local → accountIdentity; mirror → the remote's uuid / key
   *  fingerprint (same key shape). null = unresolvable (never merged by name). */
  capacityIdentity(a) {
    if (!a) return null;
    if (a.remote) return remoteAccountIdentity({ type: a.type, provider: a.provider, accountUuid: a.remoteUuid, organizationUuid: a.remoteOrganizationUuid, keyFingerprint: a.remoteKeyFp });
    return accountIdentity(a);
  }

  /** Every row of one identity (local rows + mirrors). An unresolvable row is alone. */
  capacityGroupOf(a) {
    const id = this.capacityIdentity(a);
    if (!id) return [a];
    const familyRows = this.accounts.filter(x => cacheProvider(x) === cacheProvider(a));
    const same = familyRows.filter(x => this.capacityIdentity(x) === id);
    // `uuid:<user>[:<org>]`: a row whose organization is unknown (saved before orgs
    // were recorded, or mirrored from an older pool) is still the same login as the
    // user's org-bearing row while that user has ONE known organization here. Two
    // known organizations are two subscriptions: then only exact ids group.
    if (!id.startsWith('uuid:')) return same;
    const user = id.split(':')[1];
    const rows = familyRows.filter(x => {
      const xid = this.capacityIdentity(x);
      return xid && xid.startsWith('uuid:') && xid.split(':')[1] === user;
    });
    const orgs = new Set(rows.map(x => this.capacityIdentity(x).split(':')[2]).filter(Boolean));
    return orgs.size > 1 ? same : rows;
  }

  /** Merged closed-cycle history of an account's whole identity: this pool's ledger
   *  (under the local name, and under a mirror's pre-migration remote name) plus every
   *  linked pool's exported cycles. */
  capacityHistory(a, window) {
    const group = this.capacityGroupOf(a);
    const names = new Set();
    for (const x of group) names.add(x.remote ? (x.remote.remoteName || x.name) : x.name);
    let local = [];
    for (const n of names) local = mergeCycles(local, this.capacity.closedCycles(n, window));
    let remote = [];
    for (const x of group) {
      if (x.remote && Array.isArray(x.remoteCycles?.[window])) remote = mergeCycles(remote, x.remoteCycles[window]);
    }
    return mergeCycles(local, remote);
  }

  /** A shared quota needs every contributor: each local ledger name (a row, an alias, or a
   *  mirror's pre-migration name), each linked pool, and the windows still open in any of
   *  them. Reports only; placement keeps capacityHistory as it was. */
  capacityReportHistory(a, window) {
    const group = this.capacityGroupOf(a);
    const length = WINDOW_MS_BY_KIND[window];
    const localNames = new Set(this.accounts.filter(x => !x.remote).map(x => x.name));
    const sources = [], held = [], seen = new Set();
    let cutoff = -Infinity;
    // Each window is this identity's ('mine'), provably another account's ('foreign': left
    // out, it never shared this quota), or of unknown owner ('unknown': it may have, so
    // an overlapping window elsewhere is withheld).
    const add = (member, cycles, limit, owner, open) => {
      if (Array.isArray(cycles)) {
        // Either the ledger or the link can omit older windows. Apply a full
        // source's boundary to all contributors, not just the laptop.
        if (cycles.length >= limit) {
          const keys = cycles.map(cycleKey).filter(Number.isFinite);
          if (keys.length) cutoff = Math.max(cutoff, Math.min(...keys) - MERGE_TOLERANCE_MS);
        }
        const owned = [];
        for (const c of cycles) {
          const who = owner(c);
          if (who === 'foreign') continue;
          // A ledger window saved before refill stamps still carries its readings: mark
          // the refill on the report's copy, so a merge never pairs two tanks.
          if (who === 'mine') owned.push(member.remote ? c : { ...c, ...refillFields(c) });
          // A window on the older token axis is use of the same quota that cannot be paired.
          if (who !== 'mine' || c.axis !== 'all') held.push({ member, cycle: c, unproven: who !== 'mine' && c.axis === 'all' });
        }
        sources.push({ member, owned });
      }
      // A window still open in this source over the same span is use of that quota the
      // report cannot see yet.
      // A late first request leaves startedAt after the window began: the vendor's
      // window start, when known, bounds the span so it never reaches into the next one.
      const from = Number.isFinite(open?.windowStartedAt) ? open.windowStartedAt : open?.startedAt;
      if (open?.tokensSoFar > 0 && Number.isFinite(from) && owner(open) !== 'foreign') {
        held.push({ member, cycle: { startedAt: from, endedAt: from + length }, unproven: false });
      }
    };
    for (const x of group) {
      if (this.supersededMirror(x)) continue;
      if (!x.remote) {
        if (seen.has(x.name)) continue;
        seen.add(x.name);
        add(x, this.capacity.closedCycles(x.name, window), MAX_CYCLES_PER_WINDOW,
          this._reportOwner(x, x.name), this.capacity.openCycle(x.name, window));
        continue;
      }
      const proven = this.reportIdentityKnown(x);
      add(x, x.remoteCycles?.[window], Math.min(MAX_CYCLES_PER_WINDOW, CAPACITY_EXPORT_LIMIT[window]),
        c => c.owned === true && proven ? 'mine' : 'unknown', x.remoteOpen?.[window]);
      // Placement also reads this ledger under a mirror's pre-migration name, left by the
      // laptop account that moved to the pool. A name held now by another local account is
      // that account's ledger, not this one's. Otherwise a window is this identity's only
      // when its owner stamp, or the identity its name was bound to, is this mirror's own.
      const old = x.remote.remoteName;
      if (!old || localNames.has(old) || seen.has(old)) continue;
      seen.add(old);
      add({ legacy: old }, this.capacity.closedCycles(old, window), MAX_CYCLES_PER_WINDOW,
        this._reportOwner(x, old), this.capacity.openCycle(old, window));
    }
    // The same window, or any span the two share beyond the merge tolerance.
    const overlaps = (w, c) => Math.abs(cycleKey(w) - cycleKey(c)) <= MERGE_TOLERANCE_MS
      || (w.startedAt < c.endedAt - MERGE_TOLERANCE_MS && c.startedAt < w.endedAt - MERGE_TOLERANCE_MS);
    let local = [], remote = [], withheld = held.some(h => h.unproven);
    for (const { member, owned } of sources) {
      const usable = owned.filter(c => {
        if (c.axis !== 'all') return true;
        if (cycleKey(c) >= cutoff && !held.some(h => h.member !== member && overlaps(h.cycle, c))) return true;
        withheld = true;
        return false;
      });
      if (member.remote) remote = mergeCycles(remote, usable);
      else local = mergeCycles(local, usable);
    }
    return { history: mergeCycles(local, remote), withheld, unproven: held.some(h => h.unproven) };
  }

  /** One read-only ownership rule for history, open windows and link exports.
   *  A bare login can already belong to a workspace no longer in the account list. */
  _reportOwner(x, name, { exporting = false } = {}) {
    const provider = cacheProvider(x);
    const id = this.capacityIdentity(x) || (!x.remote && x.type === 'apikey' && credentialFp(x.credential));
    const uuid = x.remote ? x.remoteUuid : x.accountUuid;
    const known = new Set();
    let org;
    if (x.type === 'oauth' && uuid) {
      const orgs = this._capacityOrgs(provider, uuid, { report: true });
      org = x.remote ? x.remoteOrganizationUuid : x.organizationUuid || x.codexAccountId;
      const bare = `uuid:${uuid}`;
      // The receiver sees only the row's explicit organization, not this pool's
      // other aliases. Never certify a workspace using evidence absent on the wire.
      if (exporting && !x.organizationUuid && (orgs.size || org)) return () => 'unknown';
      // Usage saved without a workspace is never credited to one learned later: a name
      // can pass between logins, and a single binding cannot tell them apart. It counts
      // only while no workspace is known for this user anywhere here, and only under a
      // name whose first holder was this workspace-less login.
      if (!org && !orgs.size && this.capacity.identityOf(name) === JSON.stringify([provider, bare])) known.add(bare);
      if (org) {
        known.add(`${bare}:${org}`);
        const native = nativeCodexOwnerIdentity({ provider: x.provider, codexAuth: 'native', accountUuid: uuid, codexAccountId: org });
        if (native) known.add(native);
      }
    } else if (id) known.add(id);
    const classify = stamp => {
      if (!id || typeof stamp !== 'string') return 'unknown';
      let pair;
      try { pair = JSON.parse(stamp); } catch { return 'unknown'; }
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(v => typeof v === 'string' && v)) return 'unknown';
      const [family, key] = pair;
      if (family !== provider) return 'foreign';
      if (known.has(key)) return 'mine';
      if (uuid && key.startsWith('unknown-organization:')) {
        const user = key.slice('unknown-organization:'.length);
        return user && user !== uuid ? 'foreign' : 'unknown';
      }
      if (uuid && key.startsWith('uuid:')) {
        const parts = key.split(':');
        if (parts.length > 3 || !parts[1]) return 'unknown';
        if (parts[1] !== uuid || (org && parts[2] && parts[2] !== org)) return 'foreign';
      }
      return 'unknown';
    };
    return c => {
      const primary = c.owner === undefined ? this.capacity.identityOf(name) : c.owner;
      const owners = [primary, ...(c.otherOwners || [])].map(classify);
      if (owners.every(who => who === 'foreign')) return 'foreign';
      return owners.every(who => who === 'mine') ? 'mine' : 'unknown';
    };
  }

  /** A mirror the link no longer reports because the same login's slot now arrives with a
   *  workspace it lacked before (an upstream login that learned its workspace). That is one
   *  account, so the earlier copy is superseded and a report reads only the enabled one; its
   *  stale snapshot would otherwise outvote the verified copy until a restart. It requires
   *  the same login: a slot name reused for ANOTHER login leaves the retired account's mirror
   *  its own last snapshot, which still counts. A link that is down disables every mirror of
   *  that link at once, so none counts as superseded then. */
  supersededMirror(x) {
    if (!x?.remote || x.enabled !== false || x.remoteOrganizationUuid) return false;
    const id = this.capacityIdentity(x);
    return Boolean(id) && this.accounts.some(y => y !== x && y.remote && y.enabled !== false
      && y.remote.linkName === x.remote.linkName && y.remote.remoteName === x.remote.remoteName
      && y.provider === x.provider && this.capacityGroupOf(y).includes(x) && this.capacityIdentity(y) !== id);
  }

  // Neither local nor linked metadata can identify a workspace by elimination.
  reportIdentityKnown(x) {
    if (x.type !== 'oauth') return true;
    const user = x.remote ? x.remoteUuid : x.accountUuid;
    const org = x.remote ? x.remoteOrganizationUuid : x.organizationUuid || x.codexAccountId;
    return !user || !!org || this._capacityOrgs(cacheProvider(x), user, { report: true }).size === 0;
  }

  _capacityOrgs(provider, uuid, { report = false } = {}) {
    return new Set(this.accounts.filter(a => cacheProvider(a) === provider && (a.remoteUuid || a.accountUuid) === uuid)
      .map(a => a.remoteOrganizationUuid || a.organizationUuid || (report && !a.remote && a.codexAccountId)).filter(Boolean));
  }

  /** Whether every identity that added tokens to a window is this row's. A window from
   *  before stamps belongs to the identity bound to its name (bound once, at the first
   *  boot or accrual after this change). A name alone is never identity evidence. */
  capacityOwnedBy(account, cycle, name = account.name) {
    return this._reportOwner(account, name)(cycle) === 'mine';
  }

  /** History saved before owner stamps belongs to the account configured under each
   *  name when it is first bound. A name reused for ANOTHER KIND of account before that
   *  binding cannot take it; the same kind under the same name cannot be told apart. */
  _bindCapacityIdentity({ pending = null } = {}) {
    const holder = name => this.accounts.find(x => !x.remote && x.name === name);
    // A record created from now on belongs to the account holding its name.
    this.capacity.identityFor = name => {
      const a = holder(name);
      return a ? this._capacityBinding(a) : null;
    };
    for (const name of this.capacity.accounts()) {
      const a = holder(name);
      // The kind is recorded once per name, on the ledger, and survives a restart.
      // A configured kind outranks the holder at the first boot after an upgrade.
      const kind = this.capacity.kindExpectedFor(name) ?? pending?.get(name) ?? (a ? cacheProvider(a) : null);
      if (kind) this.capacity.expectKind(name, kind);
      // Only a holder of that kind may bind the name now. A record whose name nobody
      // holds or expects stays unattributed for good, so a later account with that name
      // cannot inherit its windows. A name held by an account whose identity is not
      // known yet, by another kind of account, or only expected from the config, waits.
      const fits = a && cacheProvider(a) === this.capacity.kindExpectedFor(name);
      const identity = fits ? this._capacityBinding(a) : null;
      this.capacity.bindIdentity(name, identity || (kind ? null : 'unattributed'));
    }
  }


  bindWaitingCapacityName(name) {
    if (this.capacity.identityOf(name) != null || !this.capacity.kindExpectedFor(name)) return;
    const a = this.accounts.find(x => !x.remote && x.name === name);
    if (a && cacheProvider(a) === this.capacity.kindExpectedFor(name)) {
      this.capacity.bindIdentity(name, this._capacityBinding(a));
    }
  }

  _capacityBinding(account) {
    const id = nativeCodexOwnerIdentity(account) || accountIdentity(account)
      || (account.type === 'apikey' && credentialFp(account.credential));
    if (!id) return null;
    // Record the actual login even when its workspace is ambiguous. Otherwise a
    // later restore could fill a missing binding from an unrelated workspace.
    return JSON.stringify([cacheProvider(account), id]);
  }

  /** Where an account's measurements live: 'cloud' | 'laptop' | 'both' (ledgers with
   *  activity in the last 14 days, else where the live row routes). */
  capacityWhere(a, now = Date.now()) {
    const group = this.capacityGroupOf(a);
    const cutoff = now - 14 * 86400_000;
    let laptop = false, cloud = false;
    const hasMirror = group.some(x => x.remote && x.enabled !== false);
    for (const x of group) {
      if (x.remote) {
        const rc = x.remoteCycles || {};
        if ([...(rc.ses || []), ...(rc.wk || [])].some(c => c.endedAt >= cutoff)) cloud = true;
      } else if (this._ledgerActiveSince(x.name, cutoff)) laptop = true;
    }
    if (hasMirror) cloud = true;           // the live row routes through the cloud
    if (!laptop && !cloud) return group.some(x => !x.remote) ? 'laptop' : 'cloud';
    return laptop && cloud ? 'both' : (cloud ? 'cloud' : 'laptop');
  }

  _ledgerActiveSince(name, cutoff) {
    for (const w of ['ses', 'wk']) {
      if (this.capacity.closedCycles(name, w).some(c => c.endedAt >= cutoff)) return true;
      if ((this.capacity.openCycle(name, w)?.lastAccrualAt || 0) >= cutoff) return true;
    }
    return false;
  }

  /** Capacity-page rows: ONE per identity. Primary = the live authority (mirror when
   *  present, else the local row). Rows with no resolvable identity stay separate and
   *  are marked `unresolved` (never merged by name alone). */
  capacityRows(order, { hideDisabled = false } = {}) {
    // Pass 1: group by identity; the PRIMARY (live authority) anchors the row.
    const groups = new Map();   // primary.index -> { primary, group, id }
    const byMember = new Map(); // member.index -> primary.index
    for (const i of order) {
      const a = this.accounts[i];
      if (!a || byMember.has(a.index)) continue;
      const id = this.capacityIdentity(a);
      const group = id ? this.capacityGroupOf(a) : [a];
      const visible = group.filter(x => !this.hiddenOnMainScreen(x, hideDisabled));
      const primary = visible.length
        ? (visible.find(x => x.remote && x.enabled !== false) || visible.find(x => !x.remote) || visible[0])
        : null;
      for (const x of group) byMember.set(x.index, primary ? primary.index : -1);
      if (primary) groups.set(primary.index, { primary, group, id });
    }
    // Pass 2: emit each identity at its PRIMARY's position in the display order — the
    // row the main screen shows — never at a hidden (benched) local copy's position.
    const rows = [];
    for (const i of order) {
      const g = groups.get(i);
      if (!g) continue;
      const { primary, group, id } = g;
      const localRow = group.find(x => !x.remote);
      const withPrice = [primary, ...group].find(x => x && this.monthlyPriceFor(x) != null) || primary;
      rows.push({
        index: primary.index, group: group.map(x => x.index), unresolved: !id,
        displayName: (localRow || primary).name.replace(/ ☁$/, ''),
        where: this.capacityWhere(primary),
        priceAccount: withPrice,
      });
    }
    return rows;
  }

  /** The ONE visibility predicate shared by the main account table and the Capacity
   *  page: with "hide disabled" on, disabled rows and local copies benched by the
   *  duplicate guard (they live in the team pool) are hidden. */
  hiddenOnMainScreen(a, hideDisabled) {
    return Boolean(hideDisabled && a && (a.enabled === false || a.poolBenchedBy));
  }

  accrueCapacity(accountIndex, { input = 0, output = 0, cacheRead = 0, cacheCreation = 0, model = null } = {}, at) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    // A no-weekly plan (z.ai legacy TOKENS_LIMIT, weeklyAbsent) has no weekly window to
    // measure, so opening a wk cycle only creates a cycle that can NEVER close — dead
    // weight that grows until the stuck-open invariant false-alarms (~12d). Session
    // window + day buckets (the 7d volume) are the real signals for such accounts.
    const windows = account.type === 'provider' && account.quota?.weeklyAbsent
      ? ['ses'] : ['ses', 'wk'];
    if (!account.remote) this.bindWaitingCapacityName(account.name);
    // Placement may infer a cache bucket from another login. A measured window
    // must use this login's own stamp, never that inferred workspace.
    const cache = account.remote ? false : this._localCacheKeys(account)[0];
    const owner = !account.remote && account.type === 'oauth' ? cacheOwnerKey(account) : cache;
    this.capacity.accrue(account.name, { input, output, cacheRead, cacheCreation, model }, at, windows, cache, owner);
  }

  _localCacheKeys(account, { readOnly = false } = {}) {
    const key = cacheOwnerKey(account);
    if (account.type !== 'oauth' || !account.accountUuid || nativeCodexOwnerIdentity(account)) return [key];
    // The account/organization pair is often learned after the first request.
    // Scope the original observations once, only when one organization qualifies.
    const orgs = this._capacityOrgs(cacheProvider(account), account.accountUuid);
    const bare = cacheOwnerKey({ ...account, organizationUuid: null });
    const single = orgs.size === 1 ? cacheOwnerKey({ ...account, organizationUuid: [...orgs][0] }) : null;
    // A display read can project the same result without assigning the cache.
    const assigned = readOnly ? (this.capacity.assignedCacheOwner(bare) || single) : this.capacity.assignCacheOwner(bare, single);
    const primary = account.organizationUuid ? key : single || (assigned
      ? JSON.stringify([cacheProvider(account), 'unknown-organization:' + account.accountUuid]) : bare);
    return assigned === primary ? [primary, bare] : [primary];
  }

  _ownerCacheWindows(account, now) {
    if (account.remote) {
      const snapshot = account._remoteCacheWindows;
      if (!snapshot) return null;
      // On link loss, retain the observed lifetime total. The remote's old
      // rolling windows can no longer be evaluated at the current time.
      const stale = now - snapshot.asOf > STATUS_STALE_DOWN_MS;
      return account._remoteCacheOffline || stale ? { ...snapshot, offline: true } : snapshot;
    }
    const observations = this._localCacheKeys(account, { readOnly: true }).map(key => this.capacity.ownerCacheWindows(key, now)).filter(Boolean);
    if (observations.length <= 1) return observations[0] || null;
    return { ...combineCacheWindows(observations), source: observations.at(-1).source };
  }

  accountCacheWindows(account, now = Date.now()) {
    if (!account) return null;
    return combineCacheWindows(this.capacityGroupOf(account).map(a => this._ownerCacheWindows(a, now)));
  }

  _ownedProviderCache(now) {
    const by = new Map(), represented = new Set();
    const add = (provider, snapshot) => {
      if (!by.has(provider)) by.set(provider, []);
      by.get(provider).push(snapshot);
    };
    for (const account of this.accounts) {
      if (account.remote) continue;
      for (const key of this._localCacheKeys(account, { readOnly: true })) represented.add(key);
      add(cacheProvider(account), this._ownerCacheWindows(account, now));
    }
    // Keep unassigned organizations and removed accounts in the holder's total.
    for (const key of this.capacity.ownerCacheKeys()) {
      if (!represented.has(key)) add(JSON.parse(key)[0], this.capacity.ownerCacheWindows(key, now));
    }
    return Object.fromEntries([...by].map(([provider, rows]) => {
      const summary = combineCacheWindows(rows);
      return [provider, summary && { ...summary, source: this.capacity.poolCacheSource }];
    }));
  }

  providerCacheWindows(now = Date.now()) {
    const by = new Map(Object.entries(this._ownedProviderCache(now)).map(([provider, snapshot]) => [provider, [snapshot]]));
    const add = (provider, snapshot) => {
      if (!by.has(provider)) by.set(provider, []);
      by.get(provider).push(snapshot);
    };
    const coveredAccounts = new Set();
    for (const [name, peer] of this._remoteProviderCache) {
      for (const [provider, snap] of peer.providers) {
        const stale = now - snap.asOf > STATUS_STALE_DOWN_MS;
        add(provider, peer.offline || stale ? { ...snap, offline: true } : snap);
      }
      for (const a of this.accounts) {
        if (a.remote?.linkName === name && peer.providers.has(cacheProvider(a)) && a._remoteCacheWindows?.source) {
          coveredAccounts.add(a._remoteCacheWindows.source);
        }
      }
    }
    // Older peers have account snapshots only. Those cannot establish whether
    // historical provider traffic remains unattributed. Show the observed part.
    for (const account of this.accounts) {
      if (!account.remote) continue;
      const provider = cacheProvider(account);
      if (this._remoteProviderCache.get(account.remote.linkName)?.providers.has(provider)) continue;
      const snap = this._ownerCacheWindows(account, now);
      if (snap?.source && coveredAccounts.has(snap.source)) continue;
      add(provider, snap);
      add(provider, null);
    }
    return Object.fromEntries([...by].map(([provider, rows]) => [provider, combineCacheWindows(rows)]));
  }

  restoreAccountCacheHours(saved, now = Date.now()) {
    const locals = this.accounts.filter(account => !account.remote);
    const names = new Map(), owners = new Map();
    for (const account of locals) {
      names.set(account.name, (names.get(account.name) || 0) + 1);
      const key = this._localCacheKeys(account)[0];
      if (!owners.has(key)) owners.set(key, []);
      owners.get(key).push(account.name);
    }
    // Display names can be reassigned. Only the initial migration can use
    // name-based legacy hours. New owner keys start with their own observations.
    const legacy = this.capacity.legacyCacheImportComplete ? null : saved;
    for (const [key, aliases] of owners) {
      this.capacity.restoreOwnerCache(key, aliases.filter(name => names.get(name) === 1), legacy, now);
    }
    this.capacity.legacyCacheImportComplete = true;
  }

  /** The vendor's CURRENT fullness reading for a window — the tank numerator's
   *  denominator. Returns null when unreadable (a null reading divides nothing and
   *  must never coerce to 0, which would make tank = Infinity). */
  _windowUtilization(account, window) {
    const q = account?.quota;
    if (!q) return null;
    const v = account.type === 'provider'
      ? (window === 'wk' ? q.providerWk : q.providerSes)
      : (window === 'wk' ? q.unified7d : q.unified5h);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }

  /** Close any window cycle whose reset time has passed — CLOCK-AUTHORITATIVE, so a
   *  stale or dead probe can never leave a cycle open and mis-attribute the next
   *  window's tokens to it (pre-mortem M5; worst case is the no-weekly account whose
   *  probe latches refreshDead). Safe to call on every render tick and prober tick. */
  closeExpiredCapacityCycles(now = Date.now()) {
    this.routingCapacity.advance(now);
    for (const a of this.accounts) {
      const q = a.quota || {};
      const pairs = a.type === 'provider'
        ? [['ses', 'providerSesReset'], ['wk', 'providerWkReset']]
        : [['ses', 'unified5hReset'], ['wk', 'unified7dReset']];
      // A no-weekly plan's wk cycle can never close (no stamp will ever arrive).
      // Retire it as an explicitly-labelled partial so it stops occupying the open slot
      // and never trips the stuck-open invariant. Reachable for cycles opened before
      // the plan was confirmed no-weekly.
      if (a.type === 'provider' && q.weeklyAbsent) {
        const wkOpen = this.capacity.openCycle(a.name, 'wk');
        if (wkOpen) {
          wkOpen.complete = false;
          wkOpen.partialReason = 'no-weekly-plan';
          this.capacity.closeCycle(a.name, 'wk', now, {});
        }
      }
      // Keep the open cycle's windowStartedAt fresh: a NEW reset stamp whose window
      // start precedes the cycle's open means we joined mid-window (the absolute
      // estimate is then only a lower bound — see the delta method).
      for (const [win, stampKey] of pairs) {
        const resetAt = q[stampKey];
        const open = this.capacity.openCycle(a.name, win);
        if (resetAt && open && open.startedAt > resetAt - WINDOW_MS_BY_KIND[win]) {
          open.windowStartedAt = resetAt - WINDOW_MS_BY_KIND[win];
        }
      }
      for (const [win, stampKey] of pairs) {
        const resetAt = q[stampKey];
        // Close ONLY. This path deliberately does NOT null the stamp: the rollover
        // stays single-shot because closeCycle FOLDS a same-boundary repeat into the
        // already-closed cycle (one boundary, one cycle), and the very next
        // refreshExpiredQuotas / request-path _clearExpiredQuotas nulls the stamp with
        // its full original side effects — the reset log, the `session` signal that
        // drives _switchOnSessionReset, and the weekly `unifiedStatus` clear. Nulling
        // here as well (round-2) made a prober-first notice silently swallow all of
        // those whenever the sweep won the race (red-team round 3, RT3-1).
        if (resetAt && now >= resetAt) {
          this.capacity.closeCycle(a.name, win, resetAt, {
            resetAt,
            // TANK: the vendor's own fullness for the window we are closing. Read it
            // BEFORE _clearExpiredQuotas nulls it — this sweep runs first by design
            // (see the close-only note above), which is exactly why the reading is
            // still the CLOSING window's and not the new one's.
            finalUtilization: this._windowUtilization(a, win),
          });
        }
      }
    }
  }

  /** Close a cycle because a probe observed the window ADVANCE (a new reset stamp) —
   *  covers the case where the old stamp was never learned. */
  noteCapacityWindowAdvance(accountName, window, prevResetAt, nextResetAt, prevUtilization = null) {
    if (!prevResetAt || !nextResetAt) return;
    // TWO guards, both learned from live data (2026-08-23):
    // 1. PAST stamp = a probe that answered late (its window rolled mid-request) or
    //    vendor clock skew — honoring it closed a minutes-long "cycle" sliver. Close
    //    at NOW instead: the window genuinely rolled, just later than the stale stamp.
    // 2. JITTER: OAuth stamps derive per-response as Date.now()+delay*1000
    //    (parseResetHeader), so one boundary reads ~2s later on every response; a
    //    bare `>` comparison shredded one real 5h window into 9-10 fake cycles and
    //    dated a "weekly" cycle a week into the future. A real advance moves a whole
    //    window (>=5h) — the 60s epsilon separates it by three orders of magnitude.
    //    Provider stamps (z.ai/Kimi probe) are absolute and never jitter.
    const nowMs = Date.now();
    // A close can never be dated in the FUTURE. An advance stamp legitimately points
    // at the NEW window's reset (a fresh 5h away) — that is evidence the OLD window
    // rolled, not the moment it rolled. Close at NOW (live 2026-08-23: a 3,658-token
    // cycle was recorded as endedAt 4.9h in the future; the invariant checker caught
    // it minutes later). `min` also floors the late-probe case (a stamp already
    // expired) — endedAt is always within [start, now].
    const boundary = Math.min(nextResetAt, nowMs);
    if (boundary - prevResetAt < WINDOW_ADVANCE_EPSILON_MS) return;
    // TANK: the CLOSING window's own fullness, passed in by the caller. It must be the
    // caller's SNAPSHOT, never a re-read here: both probe paths write the new window's
    // utilization into the quota fields before calling us, so re-reading would divide
    // the old window's tokens by the NEW window's percentage — a silently wrong tank
    // on exactly the rollover this path exists to catch.
    this.capacity.closeCycle(accountName, window, boundary, {
      resetAt: prevResetAt,
      finalUtilization: Number.isFinite(prevUtilization) && prevUtilization >= 0 ? prevUtilization : null,
    });
  }

  /**
   * Update cumulative token usage from response body data.
   * `inputTokens` may be a number (legacy: uncached input only) or a usage object
   * {input, cacheRead, cacheCreation} — the object books FULL prompt tokens
   * (input + cache read + cache write, provider-native; finding 3, 2026-11-17), and
   * paid (write + uncached) into totalPaidTokens beside it.
   */
  updateUsage(accountIndex, inputTokens, outputTokens) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    let input = inputTokens, paid = null;
    if (inputTokens && typeof inputTokens === 'object') {
      input = (inputTokens.input || 0) + (inputTokens.cacheRead || 0) + (inputTokens.cacheCreation || 0);
      paid = (inputTokens.input || 0) + (inputTokens.cacheCreation || 0);
    }
    if (input) account.usage.totalInputTokens += input;
    if (outputTokens) account.usage.totalOutputTokens += outputTokens;
    // Legacy two-arg calls carry uncached input → it counts as paid too.
    const paidAdd = paid != null ? paid : (typeof inputTokens === 'number' ? inputTokens : 0);
    if (paidAdd) account.usage.totalPaidTokens = (account.usage.totalPaidTokens || 0) + paidAdd;
  }

  /**
   * Mark an account as rate-limited for a given duration.
   */
  /** Put an account back in service after its limit was RESET (a banked reset was
   *  spent on it). The "rate limited" bench recorded the OLD window; the reset opened a
   *  new one, so keeping the bench parks a freshly paid-for week (live 2026-11-27: a
   *  weekly card was redeemed on three z.ai accounts that then sat idle up to 24h).
   *  Only a rate-limit bench is lifted — an auth error, a cooldown or a provisional
   *  upstream failure is not about quota and stays. */
  clearRateLimited(accountIndex) {
    const account = this.accounts[accountIndex];
    // Status alone: a 429 burst benches with status 'throttled', and an in-flight request
    // that then fails with a timeout or a 5xx rewrites lastError while the bench stays.
    // Auth failures set status 'error', so they are not lifted.
    if (!account || account.status !== 'throttled') return false;
    account.status = 'active';
    account.rateLimitedUntil = null;
    account.lastError = null;
    account.lastErrorAt = null;
    account.provisionalRateLimitFingerprint = null;
    account.recoveredAt = Date.now();
    return true;
  }

  markRateLimited(accountIndex, retryAfterSeconds, options = {}) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    const retryAfter = clampRetryAfterSeconds(retryAfterSeconds);
    this._observeClaudeRefusal(account, options);

    // Model-scoped rate-limit: a per-model weekly cap (e.g. Fable) rejected this
    // request while the account's UNIFIED quota is healthy. Record ONLY the scoped
    // exhaustion — do NOT bench the whole account (its other models still have
    // headroom). The just-429'd request fails over to a headroom account via the
    // per-request excludedIndexes; future same-model requests are steered by the
    // scoped gate; future other-model requests keep using this account.
    if (options.modelScope) {
      const field = account.provider === 'codex' && options.modelWindow === '5h' ? 'codexScopedFiveHour' : 'scopedWeekly';
      account.quota[field] ||= {};
      account.quota[field][options.modelScope] = {
        utilization: 1,
        resetAt: Date.now() + (retryAfter * 1000),
        severity: 'critical',
        isActive: true,
        // Authoritative-high: a real reject. A lagging 60s probe reporting the
        // pre-429 level (e.g. 0.96) must NOT lower/drop this before resetAt, else
        // the account un-benches and immediately re-429s — a per-probe flap.
        reactive: true,
      };
      account.lastStatus = options.status || 429;
      account.lastErrorAt = Date.now();
      console.log(`[Maxpool] Account "${account.name}" ${options.modelScope} ${options.modelWindow || 'weekly'} limit hit — scoped bench ${retryAfter}s (account stays active for other models)`);
      return;
    }

    // Provider "slow down" backoff (2026-10-21): z.ai answers a GLM 429 with a 3-12s
    // hint, and honouring it re-selected the account seconds later — ~200 refusals on
    // one account over 2026-10-16/17, then a z.ai usage-risk notice. Bench a provider 429
    // for at least 60s, doubling per back-to-back 429 up to 15 min; a success resets
    // the streak (releaseAccount). Claude accounts keep the exact retry-after.
    // A parallel 429 landing while the account is already benched is the SAME refusal
    // burst — it keeps the bench and does not escalate (red-team 2026-10-21: up to 50
    // in-flight requests per account turned one burst into the 15-min cap). The streak
    // also forgets after an hour with no refusals.
    const sessionDeadline = options.zaiSessionDeadline;
    const zai = account.provider === 'zai';
    // Parallel responses can arrive after this very window was reset. A stale
    // refusal must neither bench the reopened account nor replace a newer block.
    if (zai && sameZaiWindow(sessionDeadline, account.quota?.zaiSessionRedeemedUntil)) return;
    // ADAPTIVE LIMIT: a "too many at once" refusal lowers this account's
    // limit, once per burst. Read before the bench below, which the burst test looks at.
    const limitRefusal = this._limitNoteRefusal(account, options);
    let benchSeconds = retryAfter;
    if (account.type === 'provider' && (options.status || 429) === 429) {
      const now = Date.now();
      // Learn only from the first short z.ai refusal of a burst. Later replies see
      // fewer leases as siblings finish, not evidence of a lower concurrency limit.
      // A different cooldown (403 or quota) does not identify a refusal burst.
      const sameBurst = account.providerCapBurstUntil > now && account.rateLimitedUntil > now;
      const learnCap = !this._limitsAdaptive() && zai && sessionDeadline == null && retryAfter < 30 * 60 && !sameBurst;
      if (account.status === 'throttled' && account.rateLimitedUntil > now) {
        benchSeconds = Math.max(retryAfter, Math.ceil((account.rateLimitedUntil - now) / 1000));
      } else {
        if (now - (account.providerRateLimitAt || 0) > PROVIDER_429_STREAK_FORGET_MS) account.providerRateLimitStreak = 0;
        const streak = account.providerRateLimitStreak || 0;
        benchSeconds = Math.max(retryAfter, Math.min(PROVIDER_429_MAX_BENCH_SEC, PROVIDER_429_MIN_BENCH_SEC * 2 ** streak));
        account.providerRateLimitStreak = streak + 1;
      }
      account.providerRateLimitAt = now;
      if (learnCap) {
        // The refused lease is still counted. Use the actual cooldown, not the shorter hint.
        account.providerCap = Math.max(1, (account.inFlight || 0) - 1);
        account.providerCapAt = now;
        account.providerCapBurstUntil = now + benchSeconds * 1000;
      }
    }
    // z.ai's numeric error code (1302 concurrency, 1303 frequency, ...) so a refusal can be
    // classified later. Digits only; the message text is never logged.
    const providerCode = /^\d{1,8}$/.test(String(options.providerCode ?? '')) ? String(options.providerCode) : null;

    if (zai && !(account.status === 'throttled' && account.rateLimitedUntil > Date.now())) account.zaiBench = null;
    account.status = 'throttled';
    account.rateLimitedUntil = Date.now() + (benchSeconds * 1000);
    // A counted refusal's bench marks its burst (the burst test of a caller with no lease).
    if (limitRefusal) account.adaptiveLimit.burstUntil = account.rateLimitedUntil;
    // Same deadline, same block: a successful in-flight reset clears the burst.
    if (zai && !sameZaiWindow(sessionDeadline, account.zaiBench?.sessionDeadline)) {
      const previous = account.zaiBench;
      const otherUntil = Number.isFinite(sessionDeadline) ? previous?.otherUntil
        : Math.max(previous?.otherUntil || 0, Date.now() + Math.max(retryAfter, PROVIDER_429_MIN_BENCH_SEC) * 1000);
      account.zaiBench = { sessionDeadline: sessionDeadline ?? previous?.sessionDeadline ?? null, otherUntil };
    }
    account.lastStatus = options.status || 429;
    account.lastError = 'rate_limited';
    account.lastErrorAt = Date.now();
    account.provisionalRateLimitFingerprint = options.fingerprint || null;
    if (options.recordFailure !== false) {
      account.failedRequests++;
      account.consecutiveFailures++;
    }
    console.log(`[Maxpool] Account "${account.name}" rate limited for ${benchSeconds}s${benchSeconds > retryAfter ? ` (provider asked ${retryAfter}s; backing off)` : ''}${providerCode ? ` (code ${providerCode})` : ''}`);
  }

  markAuthFailed(accountIndex, status = 403, reason = 'auth_failed') {
    const account = this.accounts[accountIndex];
    if (!account) return;
    account.status = 'error';
    account.rateLimitedUntil = null;
    account.cooldownUntil = null;
    account.provisionalUpstreamUntil = null;
    account.provisionalUpstreamFingerprint = null;
    account.lastStatus = status;
    account.lastError = reason;
    account.lastErrorAt = Date.now();
    console.log(`[Maxpool] Account "${account.name}" disabled after HTTP ${status} (${reason})`);
  }

  markTransientFailure(accountIndex, reason = 'transient_error', { network = false, scope = 'account' } = {}) {
    const account = this.accounts[accountIndex];
    if (!account) return;

    // REQUEST-SCOPED (review r2 A): a first-byte/idle timeout on ONE request says nothing
    // about the account's other conversations. Deprioritise it for new placements only
    // (softCooldownUntil — held conversations keep it), and count consecutive request-
    // scoped faults. REQUEST_FAULT_ESCALATE in a row (no success between) is no longer
    // "one slow request": escalate to the account-scoped shape below (real cooldown +
    // failure streak → held conversations released), logged once per run.
    if (network && scope === 'request') {
      account.failedRequests++;
      account.lastError = reason;
      account.lastErrorAt = Date.now();
      account.requestFaultStreak = (account.requestFaultStreak || 0) + 1;
      if (account.requestFaultStreak < REQUEST_FAULT_ESCALATE) {
        account.softCooldownUntil = Date.now() + this.scheduler.networkCooldownMs;
        console.log(`[Maxpool] Account "${account.name}" deprioritised for new placements for ${Math.ceil(this.scheduler.networkCooldownMs / 1000)}s after ${reason} (request-scoped ${account.requestFaultStreak}/${REQUEST_FAULT_ESCALATE}; held conversations stay)`);
        return;
      }
      account.consecutiveFailures++;
      account.cooldownUntil = Date.now() + this.scheduler.networkCooldownMs;
      if (!account.requestFaultEscalated) {
        account.requestFaultEscalated = true;
        console.log(`[Maxpool] Account "${account.name}": ${account.requestFaultStreak} request-scoped faults in a row (${reason}) — treating as an ACCOUNT fault: cooling down ${Math.ceil(this.scheduler.networkCooldownMs / 1000)}s, held conversations released`);
      }
      return;
    }

    if (network) {
      // A network-class failure (lost connectivity / token-refresh `fetch failed`)
      // is a FLEET-WIDE condition, not this account's fault — every account fails at
      // once. Use a SHORT FIXED cooldown so the whole fleet retries within seconds of
      // connectivity returning and recovers AUTOMATICALLY, never the exponential
      // 15-min bench that stranded the fleet long after a multi-hour outage and forced
      // a manual restart (2026-06-29 hotel-network nightly cutoff). Deliberately does
      // NOT bump consecutiveFailures: a network blip must not poison the scoring
      // penalty (_scoreAccount) or prime the next REAL per-account failure for the max
      // cooldown — so the counter stays a pure request-health signal and needs no reset.
      account.failedRequests++;
      account.lastError = reason;
      account.lastErrorAt = Date.now();
      account.cooldownUntil = Date.now() + this.scheduler.networkCooldownMs;
      console.log(`[Maxpool] Account "${account.name}" cooling down for ${Math.ceil(this.scheduler.networkCooldownMs / 1000)}s after ${reason} (network — short fixed, auto-recovers)`);
      return;
    }

    const failures = Math.max(1, account.consecutiveFailures + 1);
    const cooldown = Math.min(
      this.scheduler.maxCooldownMs,
      this.scheduler.cooldownMs * 2 ** Math.min(failures - 1, 5),
    );
    account.consecutiveFailures = failures;
    account.failedRequests++;
    account.lastError = reason;
    account.lastErrorAt = Date.now();
    account.cooldownUntil = Date.now() + cooldown;
    console.log(`[Maxpool] Account "${account.name}" cooling down for ${Math.ceil(cooldown / 1000)}s after ${reason}`);
  }

  markProvisionalUpstreamFailure(accountIndex, status, fingerprint, retryAfterSeconds = 10) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    // A 529 (or an explicit shared 429) is the provider's overload, never one account's
    // depth: it cools the account as before and ends every deferred observation.
    this._noteSharedPressure(Date.now());
    const retryAfter = Math.min(clampRetryAfterSeconds(retryAfterSeconds), 30);
    account.provisionalUpstreamUntil = Math.max(
      account.provisionalUpstreamUntil || 0,
      Date.now() + retryAfter * 1000,
    );
    account.lastStatus = status;
    account.lastError = 'upstream_throttled';
    account.lastErrorAt = Date.now();
    account.provisionalUpstreamFingerprint = fingerprint;
    console.log(`[Maxpool] Account "${account.name}" returned HTTP ${status}; trying another Claude account and retrying this one in ${retryAfter}s`);
  }

  clearProvisionalUpstreamFailures(fingerprint, accountIndexes) {
    for (const index of accountIndexes) {
      const account = this.accounts[index];
      if (!account || account.provisionalUpstreamFingerprint !== fingerprint) continue;
      account.provisionalUpstreamUntil = null;
      account.provisionalUpstreamFingerprint = null;
      if (account.lastError === 'upstream_throttled') {
        account.lastError = null;
        account.lastErrorAt = null;
      }
    }
  }

  shouldPromoteUpstreamFailure(incident, requestInfo = {}) {
    if (!incident || incident.accounts.size < 2) return false;
    for (const account of this.accounts) {
      if (
        !account.enabled
        || account.type === 'provider'
        || account.remote   // H4: cloud rows egress from the cloud, not this machine
        || !this._isRequestCompatible(account, requestInfo.profile || 'claude', requestInfo)
      ) {
        continue;
      }
      if (
        (account.lastSuccessAt && account.lastSuccessAt >= incident.firstAt)
        || (account.lastAcceptedAt && account.lastAcceptedAt >= incident.firstAt)
      ) return false;
      if (incident.accounts.has(account.index)) continue;
      if (account.status === 'exhausted' || account.status === 'error') continue;
      if (this._isSessionQuotaUnavailable(account)) continue;
      if (this._weeklyRawState(account) === 'exhausted') continue;
      return false;
    }
    return true;
  }

  markUpstreamAccepted(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    account.lastAcceptedAt = Date.now();
  }

  /**
   * Ensure an OAuth account's token is fresh, refreshing if needed.
   * Pass force=true to refresh regardless of expiry (e.g. after a 401).
   * Concurrent calls for the same account coalesce into a single refresh.
   */
  async ensureTokenFresh(accountIndex, force = false) {
    const account = this.accounts[accountIndex];
    if (!account || account.type !== 'oauth' || !account.refreshToken) return true;
    // The in-memory token changes before the disk write finishes. A concurrent
    // request must still await persistence even if that token is already fresh.
    if (account._refreshPromise) return account._refreshPromise;

    // Single-writer baton: a worker without the lease NEVER rotates a single-use
    // refresh token (doing so would invalidate the lease holder's token →
    // invalid_grant → bricked account). It serves on its existing access token
    // for the bounded drain; the lease holder owns all rotation.
    if (!this.writerLease) return true;

    // A dead refresh token (invalid_grant) is PERMANENT until browser re-auth —
    // never auto-retry it. Without this the prober re-POSTs the rejected token every
    // ~60s forever (hammering Anthropic's OAuth endpoint). Cleared on re-login.
    if (account.refreshDead || (account.subscriptionGone && !account._subRecheck)) return false;

    // A DISABLED account never spends its single-use refresh token. The prober still
    // READS its quota by design (you disable an exhausted account and still want to
    // watch it recover — prober.js:73), but rotation is a WRITE that can permanently
    // brick the account: each rotation invalidates the previous token, so a refresh
    // that races a restart (or another writer) loses the new token and the account
    // dies with invalid_grant. Spending that risk on an account the user has
    // explicitly benched is never worth it — it serves its existing access token for
    // read-only probing, and re-enabling refreshes on the next real request.
    // `force` still wins: an explicit re-auth/enable path may need the rotation.
    if (!force && account.enabled === false) return true;
    // Duplicate guard: a benched local copy must NEVER spend its single-use
    // refresh token — the cloud pool owns rotation now; a local rotation would
    // invalidate the cloud's token (invalid_grant → bricked account).
    if (account.poolBenchedBy) return true;

    if (!force && !isTokenExpiringSoon(account.expiresAt)) return true;

    const target = {
      name: account.name, provider: account.provider, codexAuth: account.codexAuth,
      accountUuid: account.accountUuid, organizationUuid: account.organizationUuid, codexAccountId: account.codexAccountId,
      oauthClientId: account.oauthClientId, credential: account.credential, refreshToken: account.refreshToken,
    };
    // Profile reads can fill missing Claude metadata while the same grant is
    // rotating. Known identity fields must remain stable, and the grant must
    // still match before writing the returned tokens.
    const matchesClaudeIdentity = () => target.provider === 'anthropic'
      && (!target.accountUuid || sameUser(account, target))
      && (!target.organizationUuid || account.organizationUuid === target.organizationUuid);
    const currentAccount = () => this.accounts[account.index] === account && account.provider === target.provider
      && account.codexAuth === target.codexAuth && account.codexAccountId === target.codexAccountId
      && (matchesClaudeIdentity() || (target.accountUuid ? sameAccountIdentity(account, target)
        : !account.accountUuid && account.organizationUuid === target.organizationUuid));
    const sameGrant = () => account.credential === target.credential && account.refreshToken === target.refreshToken;
    account._refreshPromise = (async () => {
      console.log(`[Maxpool] Refreshing token for account "${account.name}"...`);
      // Record the token we're rotating FROM so the persistence layer's
      // generation guard can detect another writer having already advanced it.
      account._refreshedFrom = target.refreshToken;
      account._refreshedAccessFrom = target.credential;
      try {
        const newTokens = target.codexAuth === 'native' ? await this._refreshNativeCodexToken(target)
          : target.provider === 'codex' ? await this._refreshOpenAIToken(target)
            : await this._refreshAccessToken(target.refreshToken);
        if (!currentAccount()) return false;
        if (!sameGrant()) return true;
        if (target.codexAuth === 'native') rememberNativeRefresh(account, newTokens);
        account.credential = newTokens.accessToken;
        account.refreshToken = newTokens.refreshToken;
        account.expiresAt = newTokens.expiresAt;
        account.status = 'active';
        account.cooldownUntil = null;
        console.log(`[Maxpool] Token refreshed for account "${account.name}" (rotated ${tokenFingerprint(account._refreshedFrom)} → ${tokenFingerprint(newTokens.refreshToken)})`);
        // Persist-before-serve: the rotated single-use refresh token must be
        // DURABLE on disk before we return true (before this request serves on the
        // new access token). A non-graceful kill (SIGKILL/crash/OOM/terminal-close)
        // between here and the disk write would otherwise leave the now-CONSUMED
        // token on disk → next boot POSTs it → invalid_grant → forced re-auth.
        // This minimizes the loss window to the write duration (it cannot be zero —
        // the upstream consumes the old token the instant the POST returns); the
        // fingerprint audit trail makes the irreducible residual diagnosable.
        // persistTokenRefresh is bulletproofed to never throw, but the refresh has
        // ALREADY succeeded — a persist anomaly must never be re-classified as a
        // refresh failure (which would latch refreshDead on a working account), so
        // guard the await too.
        try {
          await this._onTokenRefresh?.(account.index, newTokens, { account, target, refreshedFrom: target.refreshToken });
        } catch (persistErr) {
          console.error(`[Maxpool] Token persist raised unexpectedly for "${account.name}": ${persistErr?.message || persistErr}`);
        }
        return currentAccount();
      } catch (err) {
        if (!currentAccount()) return false;
        if (!sameGrant()) return true;
        console.error(`[Maxpool] Token refresh failed for "${account.name}": ${err.message}`);
        // Only mark as error if the access token is actually expired;
        // a failed proactive refresh shouldn't kill a still-valid token
        if (!account.expiresAt || Date.now() >= account.expiresAt) {
          if (err.retryable) {
            // A retryable refresh failure with NO HTTP status is a network/connectivity
            // failure (fetch failed / timeout) → short fixed cooldown so it auto-recovers
            // when the network returns. A retryable HTTP status (429 / 5xx from the OAuth
            // endpoint) is server-side → keep the exponential backoff.
            this.markTransientFailure(account.index, `token_refresh_${err.status || 'network'}`, { network: !err.status });
          } else {
            this.markAuthFailed(account.index, err.status || 401, 'token_refresh_failed');
            // The refresh TOKEN itself was rejected (invalid_grant) — permanent until
            // browser re-auth. Latch so ensureTokenFresh + the prober stop retrying a
            // dead token. Set ONLY here (a rejected refresh), never in markAuthFailed
            // (shared with provider auth failures).
            account.refreshDead = true;
            // Monitoring: name the exact token that was rejected + how to diagnose it
            // from the persistent event log next time this recurs. (fp= is safe from
            // the log's secret-redactor; refresh_token= would be redacted.)
            const rejFp = tokenFingerprint(account._refreshedFrom);
            console.error(`[Maxpool] Token refresh REJECTED for "${account.name}" (invalid_grant) — the refresh token maxpool sent (fp=${rejFp}) was not accepted. Diagnose from the event log: an earlier "rotated → ${rejFp}" that WAS "Persisted" ⇒ upstream revocation; NO persisted line for ${rejFp} ⇒ the rotation was lost across a restart (double-spend); the SAME source fp in two "rotated" lines in one window ⇒ two writers double-spent it. Re-login via the TUI ('l' key).`);
          }
          return false;
        }
        return true;
      } finally {
        account._refreshPromise = null;
      }
    })();

    return account._refreshPromise;
  }

  /**
   * Await every in-flight OAuth token refresh to settle. The single-writer baton
   * uses this on RELEASE: a refresh that passed the `if(!writerLease) return` gate
   * BEFORE the lease was dropped is still awaiting its OAuth POST; the new worker
   * must not acquire the lease and rotate the SAME single-use token until these
   * settle, or the upstream invalidates one token → invalid_grant → bricked.
   */
  async drainRefreshes() {
    const pending = this.accounts.map(a => a._refreshPromise).filter(Boolean);
    if (pending.length) await Promise.allSettled(pending);
  }

  /**
   * Set a callback to persist refreshed tokens to config.
   */
  onTokenRefresh(callback) {
    this._onTokenRefresh = callback;
  }

  /**
   * Update a specific account's OAuth tokens (e.g. after intercepting a token refresh).
   */
  updateAccountTokens(accountIndex, { accessToken, refreshToken, expiresAt }, { persist = true } = {}) {
    const account = this.accounts[accountIndex];
    if (!account || account.type !== 'oauth') return;

    const target = { ...account };
    this._cancelPendingRefusal(account);
    account.lastAdaptiveLeaseSeq = null;
    account.credential = accessToken;
    if (refreshToken) account.refreshToken = refreshToken;
    account.expiresAt = expiresAt;
    account.refreshDead = false;  // fresh tokens from re-auth revive a dead-refresh account
    account.subscriptionGone = false;  // a working re-auth means the org accepts OAuth again
    if (account.status === 'error') account.status = 'active';
    // A re-login may be a DIFFERENT org under the same name: forget the cached
    // claim org and the claim backoff (finding 10).
    this._forgetClaimState(account.name);
    console.log(`[Maxpool] Updated tokens for account "${account.name}"`);
    if (persist) this._onTokenRefresh?.(accountIndex, {
      accessToken,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
    }, { account, target, refreshedFrom: target.refreshToken });
  }

  /**
   * Add a new account at runtime.
   */
  addAccount(acctData) {
    const index = this.accounts.length;
    this.accounts.push({
      index,
      name: acctData.name,
      type: acctData.type,
      provider: acctData.provider || (acctData.type === 'provider' ? 'provider' : 'anthropic'),
      accountUuid: acctData.accountUuid || null,
      organizationUuid: acctData.organizationUuid || null,
      oauthClientId: acctData.oauthClientId || null,
      codexAuth: acctData.codexAuth || null,
      codexAccountId: acctData.codexAccountId || null,
      codexModels: acctData.codexModels || null,
      autoRedeemReset: acctData.autoRedeemReset,
      credential: acctData.accessToken || acctData.authToken || acctData.apiKey,
      upstream: acctData.upstream || null,
      authHeader: acctData.authHeader || null,
      profiles: acctData.profiles || (acctData.type === 'provider' ? ['all'] : ['claude', 'all']),
      priority: Number.isFinite(acctData.priority) ? acctData.priority : 0,
      model: acctData.model || null,
      modelMap: acctData.modelMap || null,
      plan: sanitizePlan(acctData.plan),
      stripBetaHeaders: Boolean(acctData.stripBetaHeaders),
      runtime: Boolean(acctData.runtime),
      configSourced: Boolean(acctData.configSourced),
      secretName: acctData.secretName || null,
      capUtilization: _sanitizeCap(acctData.capUtilization, acctData.name),
      capMode: _capMode(acctData.capMode, _sanitizeCap(acctData.capUtilization, acctData.name, true), acctData.name),
      capCeiling: _sanitizeCap(acctData.capCeiling, acctData.name, true),
      capRampStart: _sanitizeRampStart(acctData.capRampStart, acctData.name),
      sessionThreshold: sessionThresholdOf(acctData),
      enabled: acctData.enabled !== false,
      refreshToken: acctData.refreshToken || null,
      expiresAt: acctData.expiresAt || null,
      status: 'active',
      // Unknown quota until the first response — probe it like startup accounts.
      probing: true,
      quota: emptyQuota(),
      usage: { totalInputTokens: 0, totalOutputTokens: 0, totalPaidTokens: 0, totalRequests: 0, lastUsed: null },
      inFlight: 0,
      activeWeight: 0,
      completedRequests: 0,
      failedRequests: 0,
      loadEvents: [],
      consecutiveFailures: 0,
      lastStatus: null,
      lastResponseMs: null,
      lastAcceptedAt: null,
      lastError: null,
      lastErrorAt: null,
      cooldownUntil: null,
      provisionalUpstreamFingerprint: null,
      provisionalUpstreamUntil: null,
      rateLimitedUntil: null,
      provisionalRateLimitFingerprint: null,
      recoveredAt: null,
      lastQuotaLogKey: null,
      // Onboarding clock for the warmup-pull — set ONLY here (mid-session add),
      // never on the boot/config construction path, so an established fleet account
      // is never "warming". Lets a just-added account draw load without a reload.
      addedAt: Date.now(),
    });
    this.bindWaitingCapacityName(acctData.name);
    if (this._savedLimits.has(acctData.name)) {
      this._restoreLimit(this.accounts[index], this._savedLimits.get(acctData.name), Date.now());
      this._savedLimits.delete(acctData.name);
    }
    return index;
  }

  upsertRuntimeAccount(acctData) {
    const idx = this.accounts.findIndex(a => a.name === acctData.name);
    if (idx < 0) return this.addAccount({ ...acctData, runtime: true });

    const account = this.accounts[idx];
    const nextCredential = acctData.accessToken || acctData.authToken || acctData.apiKey || account.credential;
    const nextUpstream = acctData.upstream || account.upstream;
    const changed = nextCredential !== account.credential || nextUpstream !== account.upstream;
    if (changed) {
      this._cancelPendingRefusal(account);
      account.lastAdaptiveLeaseSeq = null;
    }

    account.type = acctData.type || account.type;
    account.provider = acctData.provider || account.provider;
    account.credential = nextCredential;
    account.upstream = nextUpstream;
    account.authHeader = acctData.authHeader || account.authHeader;
    account.profiles = acctData.profiles || account.profiles;
    account.priority = Number.isFinite(acctData.priority) ? acctData.priority : account.priority;
    account.model = acctData.model || account.model;
    account.modelMap = acctData.modelMap || account.modelMap;
    account.stripBetaHeaders = Boolean(acctData.stripBetaHeaders);
    account.runtime = true;
    if (acctData.configSourced !== undefined) account.configSourced = acctData.configSourced;
    if (acctData.secretName !== undefined) account.secretName = acctData.secretName;
    // Restore path carries an explicit enabled (persisted disable); honor it. The `cc
    // all` header path (prepareRuntimeProviders) omits enabled, so a re-sent token
    // NEVER silently re-enables a provider the user benched in the TUI.
    if (acctData.enabled !== undefined) account.enabled = acctData.enabled !== false;
    // Same guard for the usage cap: the restore path carries an explicit persisted
    // value; the `cc all` header path omits it, so a re-sent token never clears a
    // cap the user set in the TUI.
    if (acctData.capUtilization !== undefined) {
      account.capUtilization = _sanitizeCap(acctData.capUtilization, account.name);
      account.capMode = _capMode(acctData.capMode ?? account.capMode, account.capUtilization, account.name);
    }
    // The account's own 5-hour pause point, by the same guard: config load and the restore
    // path carry it (null = none); the header path omits it and never clears it.
    if (acctData.sessionThreshold !== undefined) account.sessionThreshold = sessionThresholdOf(acctData);
    if (account.status === 'error' && changed) {
      account.status = 'active';
      account.lastError = null;
      account.lastErrorAt = null;
      account.consecutiveFailures = 0;
      account.refreshDead = false;
    }
    this.bindWaitingCapacityName(account.name);
    return idx;
  }

  /**
   * Serialize runtime (client-supplied) PROVIDER accounts so they survive a
   * restart. They're created lazily from `cc all` request headers
   * (prepareRuntimeProviders), NOT from config — so without persistence a cold boot
   * / reload shows only the config OAuth accounts until the next `cc all` request
   * re-sends the tokens. Persisted to state.json (0600, same protection as the
   * OAuth-token-bearing config) alongside quota.
   */
  exportRuntimeProviders() {
    return this.accounts
      .filter(a => a.runtime && a.type === 'provider' && a.credential && !a.configSourced)
      .map(a => ({
        name: a.name,
        type: a.type,
        provider: a.provider,
        authToken: a.credential,
        upstream: a.upstream,
        authHeader: a.authHeader,
        profiles: a.profiles,
        priority: a.priority,
        model: a.model,
        modelMap: a.modelMap,
        stripBetaHeaders: a.stripBetaHeaders,
        // Persist the user's enable/disable so a provider they benched in the TUI stays
        // benched across a restart — without this an intentionally-disabled GLM/Kimi
        // silently comes back enabled on the next boot (restore defaults enabled:true).
        enabled: a.enabled,
        // And the usage cap, same reasoning: a TUI-set reservation must survive both
        // the restart AND the next `cc all` header re-send (the upsert guard).
        capUtilization: a.capUtilization ?? null,
        capMode: a.capMode ?? null,
        // And the account's own 5-hour pause point (null = the pool default).
        sessionThreshold: a.sessionThreshold ?? null,
      }));
  }

  /**
   * Restore persisted runtime providers on boot, via the SAME upsert the header
   * path uses (so a restored provider is byte-identical to a header-created one). A
   * live `cc all` request refreshes the token before routing (prepareRuntimeProviders
   * runs ahead of account selection), so a stale restored token never serves a
   * request. Idempotent — upsertRuntimeAccount matches by name.
   *
   * Config-sourced providers (resolved from GCP Secret Manager at startup) are
   * EXCLUDED — their source of truth is config + GCP, not state.json, so persisting
   * their token to disk would duplicate the secret and survive a GCP deletion.
   */
  restoreRuntimeProviders(list) {
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (!p || !p.name || !(p.authToken || p.credential)) continue;
      this.upsertRuntimeAccount({ ...p, authToken: p.authToken || p.credential });
    }
  }

  /**
   * Load config-sourced provider accounts — resolved from GCP Secret Manager at
   * startup, NOT from per-request headers. Each config entry is { name, provider,
   * secretName, upstream?, priority?, modelMap? }. The secret is resolved by the
   * caller (index.js) and passed as `token`; if null the provider is created but
   * marked error so the TUI shows WHY it's broken.
   *
   * These are marked configSourced so they're excluded from state.json persistence
   * (their source of truth is config + GCP, not disk) and so the header path can
   * dedup against them (same token → skip creating a duplicate runtime provider).
   */
  loadConfigProviders(entries) {
    if (!Array.isArray(entries)) return;
    // Remove existing config-sourced providers that are no longer in the config
    // (handles a config edit that removes an entry).
    const wantedNames = new Set(entries.map(e => e.name).filter(Boolean));
    // Iterate a COPY: removeAccount splices this.accounts, and splicing the array
    // being iterated makes the loop skip the element after each removal — so
    // dropping 2 of 3 config providers left one phantom behind.
    for (const a of [...this.accounts]) {
      if (a.configSourced && !a.remote && !wantedNames.has(a.name)) {
        const idx = this.accounts.indexOf(a);
        if (idx >= 0 && this.accounts[idx].inFlight === 0) this.removeAccount(idx);
      }
    }
    // Remove state-restored (header-based) providers whose token is now served by a
    // config provider — otherwise the same key shows up twice (once as the old
    // "glm-fallback"/"kimi-fallback" from state.json, once as the config provider).
    const configTokens = new Set(
      entries.map(e => e.token).filter(Boolean),
    );
    // Same rule for a provider KIND config already covers: a header-derived fallback
    // of that kind is a duplicate login even when its token differs (a pre-rotation key).
    const configKinds = new Set(entries.filter(e => e.token).map(e => e.provider).filter(Boolean));
    for (const a of [...this.accounts]) {
      if (!a.configSourced && a.type === 'provider' && a.credential
          && (configTokens.has(a.credential) || (a.runtime && configKinds.has(a.provider)))) {
        const idx = this.accounts.indexOf(a);
        if (idx >= 0 && this.accounts[idx].inFlight === 0) this.removeAccount(idx);
      }
    }
    for (const entry of entries) {
      if (!entry || !entry.name || !entry.provider) continue;
      // Default model maps — match what `cc all` sends via headers. Users can override
      // per-provider in config. Without these z.ai returns [1210 Invalid API parameter].
      const defaultModelMap = entry.provider === 'zai'
        ? { opus: 'glm-5.3', sonnet: 'glm-5.3', haiku: 'glm-5.3', default: 'glm-5.3' }
        : null;
      const defaultModel = entry.provider === 'kimi' ? 'kimi-k3' : null;
      this.upsertRuntimeAccount({
        name: entry.name,
        type: 'provider',
        provider: entry.provider,
        authToken: entry.token || null,
        upstream: entry.upstream || (entry.provider === 'kimi'
          ? 'https://api.kimi.com/coding'
          : 'https://api.z.ai/api/anthropic'),
        authHeader: 'authorization',
        profiles: ['all'],
        priority: Number.isFinite(entry.priority) ? entry.priority : 10,
        modelMap: entry.modelMap || defaultModelMap,
        model: entry.model || defaultModel,
        stripBetaHeaders: true,
        configSourced: true,
        // An explicitly-disabled provider in config stays benched across restarts —
        // a second GLM account you keep configured but off (a teammate's, a spare).
        enabled: entry.enabled !== false,
        // Config is the source of truth for a config provider's own pause point: an entry
        // without one (or with an invalid one) is set back to the pool default.
        sessionThreshold: sessionThresholdOf(entry),
      });
      if (!entry.token) {
        const a = this.accounts.find(a => a.name === entry.name);
        if (a) { a.status = 'error'; a.lastError = 'secret-unresolved'; }
      }
    }
  }

  /**
   * The live config-sourced providers as `loadConfigProviders` entries (tokens included,
   * in-process only). `loadConfigProviders` treats its list as the WHOLE config and drops
   * every idle config provider missing from it, so adding ONE provider must pass this
   * list plus the new entry — never the new entry alone.
   */
  configProviderEntries() {
    return this.accounts
      .filter(a => a.configSourced && a.type === 'provider' && !a.remote)
      .map(a => ({
        name: a.name,
        provider: a.provider,
        token: a.credential || null,
        upstream: a.upstream,
        priority: a.priority,
        modelMap: a.modelMap,
        model: a.model,
        enabled: a.enabled !== false,
        // Carried so adding ONE provider (which reloads this whole list) keeps the others'.
        ...(a.sessionThreshold != null ? { sessionThreshold: a.sessionThreshold } : {}),
        ...(a.secretName ? { secretName: a.secretName } : {}),
      }));
  }

  /**
   * Return the config-sourced provider definitions (name + provider + secretName)
   * for the TUI and for config serialization. Tokens are NEVER included.
   */
  configProviderDefs() {
    return this.accounts
      .filter(a => a.configSourced && a.type === 'provider')
      .map(a => ({
        name: a.name,
        provider: a.provider,
        secretName: a.secretName || null,
        upstream: a.upstream,
        priority: a.priority,
      }));
  }

  /**
   * Remove an account by index.
   */
  removeAccount(index) {
    if (index < 0 || index >= this.accounts.length) return;
    const removed = this.accounts[index];
    if (removed.inFlight > 0) return false;
    this._cancelPendingRefusal(removed);
    const removedName = removed.name;
    // A later account under the same name must start clean (finding 10). Mirrors
    // never claimed, so only local rows carry claim state.
    if (!removed.remote) this._forgetClaimState(removedName);
    this.accounts.splice(index, 1);
    this.accounts.forEach((a, i) => a.index = i);
    if (this.currentIndex >= this.accounts.length) {
      this.currentIndex = Math.max(0, this.accounts.length - 1);
    } else if (this.currentIndex > index) {
      this.currentIndex--;
    }
    if (removedName === this.preferredAccountName) {
      this.setRoutingMode('automatic');
    }
    return true;
  }

  /**
   * Match a saved state entry to a live account by stable identity: the account
   * UUID + organization UUID when both have a UUID, otherwise the name. A saved
   * entry without an organization (written before organizations were recorded)
   * also matches the same user under the same name, so quota survives the first
   * restart after an account learns its organization.
   */
  _sameIdentity(saved, account) {
    if (!saved.accountUuid || !account.accountUuid) return saved.name === account.name;
    return sameAccountIdentity(saved, account)
      || (!saved.organizationUuid && sameUser(saved, account) && saved.name === account.name);
  }

  /**
   * Serialize persistable quota state for all accounts (no credentials), keyed
   * by account identity so it can be matched back after a restart.
   */
  exportQuotaState() {
    return this.accounts.filter(a => !a.remote).map(a => {
      const quota = {};
      for (const f of PERSISTED_QUOTA_FIELDS) quota[f] = a.quota[f];
      const out = { accountUuid: a.accountUuid, organizationUuid: a.organizationUuid, name: a.name, quota,
        ...(a.provider === 'codex' ? { provider: 'codex' } : {}) };
      // OUTSIDE-USAGE flag survives restart (red-team R1.2): a restart is exactly
      // when a leak's cards are most at risk — remediation rotates keys and
      // restarts the pool, and the in-memory flag would vanish mid-remediation.
      if (a.outsideUsage?.outside) out.outsideUsage = { ...a.outsideUsage };
      // RESETS survive restart (2026-11-10, live during the 1.24.84 rollout:
      // every local row blanked ~5-10 min after each seamless reload because the
      // serialized grants sweep takes minutes to re-list all accounts). Persist a
      // grants/cards SNAPSHOT so the post-reload screen shows the last known
      // count instead of nothing; restoreQuotaState marks it stale.
      if (a.resetGrants) out.resetGrants = { ...a.resetGrants, grants: (a.resetGrants.grants || []).map(g => ({ ...g })) };
      if (a.resetCards) out.resetCards = { ...a.resetCards, fiveHour: (a.resetCards.fiveHour || []).map(c => ({ ...c })), weekly: (a.resetCards.weekly || []).map(c => ({ ...c })) };
      // The dashboard's reset outcomes survive a restart (a self-update restarts often).
      if (a._resetInventory?.length) out.resetInventory = a._resetInventory.map(i => ({ ...i }));
      if (a.resetOutcomes) out.resetOutcomes = JSON.parse(JSON.stringify(a.resetOutcomes));
      // R7 HOLD REGISTER survives restart (red-team r5 #3): the hold and the claim
      // stamps that retire it / guard one claim per wall. isHoldingWall re-checks the
      // restored hold against the live wall and refill, so a stale one self-retires.
      // Unset fields are undefined and drop out of the JSON state file; a hold is
      // only ever replaced whole (noteWallHold), so sharing the reference is safe.
      out.wallHold = a._wallHold;
      out.lastGeneralClaimAt = a.lastGeneralClaimAt;
      out.lastFullGeneralClaimAt = a.lastFullGeneralClaimAt;
      return out;
    });
  }

  restoreProbeRetryDeadlines(saved) {
    if (!Array.isArray(saved)) return;
    for (const account of this.accounts) {
      if (account.remote) continue;
      const prior = saved.find(row => this._sameIdentity(row, account))?.quota;
      if (prior && Object.hasOwn(prior, 'probeRetryAt')) {
        const now = Date.now();
        const live = restoredProbeRetryAt(account.quota.probeRetryAt, now);
        const final = restoredProbeRetryAt(prior.probeRetryAt, now);
        account.quota.probeRetryAt = Math.max(live ?? 0, final ?? 0) || null;
      }
    }
  }

  /**
   * Restore quota learned in a previous run, matched to accounts by identity.
   * Stale windows are not special-cased — _clearExpiredQuotas wipes any restored
   * window whose reset time has already passed on first use.
   */
  restoreQuotaState(saved) {
    if (!Array.isArray(saved)) return;
    for (const account of this.accounts) {
      const match = saved.find(s => this._sameIdentity(s, account));
      if (!match || !match.quota) continue;
      for (const f of PERSISTED_QUOTA_FIELDS) {
        if (match.quota[f] != null) account.quota[f] = match.quota[f];
      }
      account.quota.probeRetryAt = restoredProbeRetryAt(account.quota.probeRetryAt);
      // Only keep a restored utilization that carries a clearable reset window.
      // A stale value with no reset can't be cleared by _clearExpiredQuotas and
      // could otherwise pin the account unavailable until the first live response.
      if (account.quota.unified5hReset == null) account.quota.unified5h = null;
      if (account.quota.unified7dReset == null) account.quota.unified7d = null;
      // Drop restored scoped entries lacking a clearable reset window — they can't
      // be expired by _clearExpiredQuotas and would otherwise pin an account
      // unavailable-for-family until the first live probe.
      if (account.provider === 'codex') expireLegacyCodexSession(account.quota, Date.now());
      for (const field of ['scopedWeekly', 'codexScopedFiveHour']) {
        const entries = account.quota[field];
        if (entries && typeof entries === 'object') {
          for (const [family, e] of Object.entries(entries)) {
            if (!e || e.resetAt == null) delete entries[family];
          }
        }
      }
      // We already know this account's weekly window, so it isn't "probing".
      if (account.quota.unified7dReset != null) account.probing = false;
      // RESTORED RESETS (2026-11-10): a pre-reload snapshot is a proof, not a
      // live listing — restore it marked STALE so the screen shows the count
      // with the not-fresh marker (never blank) and the first live listing
      // (≤ GRANTS_EVERY_MS) overwrites it. Never claim off a restored listing:
      // usability is re-derived by the next live check (C5 gates on usableNow
      // from the LIVE response; a restored entry may be hours old).
      if (match.resetGrants && !account.resetGrants) {
        account.resetGrants = { ...match.resetGrants, stale: true, restored: true };
      }
      if (match.resetCards && !account.resetCards) {
        account.resetCards = { ...match.resetCards, stale: true };
      }
      if (Array.isArray(match.resetInventory) && !account._resetInventory) account._resetInventory = match.resetInventory;
      if (match.resetOutcomes && typeof match.resetOutcomes === 'object' && !account.resetOutcomes) {
        account.resetOutcomes = match.resetOutcomes;
      }
      // R7 hold register (r5 #3). Boot-time only (index.js), so nothing live is
      // overwritten; an absent field restores as undefined, i.e. never stamped.
      account._wallHold = match.wallHold;
      account.lastGeneralClaimAt = match.lastGeneralClaimAt;
      account.lastFullGeneralClaimAt = match.lastFullGeneralClaimAt;
      // OUTSIDE-USAGE restored: keep holding R7 and force the next sweep to
      // re-verify immediately (fresh poolHourly can only re-prove the leak).
      if (match.outsideUsage?.outside) {
        account.outsideUsage = { ...match.outsideUsage, stale: true };
        account._outsideCheckedAt = 0;
      }
    }
  }

  /**
   * Return a status summary of all accounts (safe to expose, no credentials).
   */
  /** Register pool links (from config.pools). Each link polls its remote pool's
   *  status; duplicate benching is re-computed on every poll tick. */
  setPoolLinks(links, onPoll) {
    for (const l of this.poolLinks) l.stop?.();
    for (const off of this._poolLinkUnsubs || []) off();
    this._poolLinkUnsubs = [];
    this.poolLinks = Array.isArray(links) ? links : [];
    this._remoteIdentities = new Map();
    const recompute = () => this.applyPoolLinks();
    for (const l of this.poolLinks) {
      const onChange = () => { recompute(); onPoll?.(l); };
      l.start(onChange);
      // Dead-link probe (2026-11-18): a 5 s fresh-connection ping; its DOWN/UP
      // transitions re-sync the mirrors through the same callback. stop() clears both.
      l.startProbe?.(onChange);
      // UP (after onChange revived the mirrors): drop any link-fault bench left on them.
      // Also lift on any answer while the link never went down (a blip: fault -> one miss ->
      // answer has no UP event), and poll at once on UP so a lastError left by a long outage
      // doesn't keep the mirrors out until the next 30 s tick.
      if (typeof l.onUp === 'function') {
        this._poolLinkUnsubs.push(l.onUp(() => {
          this.liftLinkFaultCooldown(l.name);
          Promise.resolve(l.poll?.()).then(() => onChange()).catch(() => {});
        }));
      }
      if (typeof l.onAlive === 'function') this._poolLinkUnsubs.push(l.onAlive(() => this.liftLinkFaultCooldown(l.name)));
    }
    this.applyPoolLinks();
  }

  /** Boot-time single-writer guard: seed each link's persisted identity map
   *  (state.json) so a boot during a link outage keeps local copies benched
   *  until the first successful poll (red-team 2026-10-31). */
  seedPoolLinks(saved, savedAt) {
    if (!saved || typeof saved !== 'object') return;
    for (const l of this.poolLinks) {
      const byName = saved[l.name];
      if (byName) l.seedPoolIdentities?.(byName, savedAt);
    }
    this.applyPoolLinks();
  }

  /** When these identities were last CONFIRMED by a good poll (a seed keeps its own
   *  age, so the expiry in seedPoolIdentities can actually fire in a long outage). */
  poolIdentitiesAt() {
    const times = this.poolLinks.map(l => l.lastOkAt ?? l._seedAt ?? 0);
    return times.length ? Math.max(...times) : null;
  }

  /** Per-link identity maps for state.json (keyed by link name). */
  exportPoolIdentities() {
    const out = {};
    for (const l of this.poolLinks) {
      const ids = l.exportPoolIdentities?.();
      if (ids) out[l.name] = ids;
    }
    return Object.keys(out).length ? out : null;
  }

  /** Apply duplicate benching + link health from the links' last polls. Idempotent. */
  applyPoolLinks() {
    const ids = new Map();
    for (const l of this.poolLinks) {
      if (l.identities) for (const [k, v] of l.identities) ids.set(k, v);
    }
    for (const l of this.poolLinks) this.syncRemoteMirrors(l);
    const dups = computeDuplicates(this.accounts.filter(a => !a.remote), ids);
    const benchedIdx = new Set(dups.map(d => d.index));
    for (const a of this.accounts) {
      const wasBenched = Boolean(a.poolBenchedBy);
      const d = dups.find(x => x.index === a.index);
      // Token-divergence alarm (red-team 2026-10-31): the cloud row for this
      // identity is refreshDead while the local copy holds a healthy credential —
      // both sides went dark in the boot-outage scenario. Name it loudly instead
      // of silently benching the only working copy.
      if (d) {
        const remoteRow = (this.poolLinks || [])
          .flatMap(l => (l.status?.accounts || []).filter(r => r.name === d.remoteName))[0];
        if (remoteRow?.refreshDead && !a.refreshDead && a.refreshToken) {
          // Once per episode: this runs on every 30s poll.
          if (!a._divergenceLogged) {
            a._divergenceLogged = true;
            const msg = `[Maxpool] Token divergence: team pool's "${d.remoteName}" needs login while local "${a.name}" still has a stored token — log in again on that row, or the account stays unavailable on both sides`;
            console.log(msg);
            appendEventLog(msg);
          }
        } else {
          a._divergenceLogged = false;
        }
      }
      a.poolBenchedBy = d ? (d.remoteName || 'team pool') : null;
      if (d && !wasBenched) {
        console.log(`[Maxpool] Duplicate guard: local account "${a.name}" also lives in team pool (${a.poolBenchedBy}) — benched locally, no routing, no token refresh`);
        appendEventLog(`[Maxpool] Duplicate guard benched "${a.name}" (also in team pool as ${a.poolBenchedBy})`);
      } else if (!d && wasBenched) {
        console.log(`[Maxpool] Duplicate guard released "${a.name}" (no longer in team pool)`);
        appendEventLog(`[Maxpool] Duplicate guard released "${a.name}"`);
      }
    }
    this._benchedByPool = [...benchedIdx];
    this._remoteIdentities = ids;
  }

  /** The linked pool's LIVE row for a benched local account (by identity), or null.
   *  The local copy's own quota/counters go stale the moment it's benched — the
   *  display must read the cloud's numbers (owner 2026-10-29: "I don't know if I can
   *  trust the session and weekly limits I'm seeing"). */
  remoteRowFor(account) {
    if (!account?.poolBenchedBy) return null;
    for (const l of this.poolLinks) {
      const row = (l.status?.accounts || []).find(ra => ra.name === account.poolBenchedBy);
      if (row) return { row, linkOk: l.lastOkAt != null && !l.lastError, linkName: l.name };
    }
    return null;
  }

  /** MIRROR the linked pool's accounts as individual routable rows (owner
   *  2026-10-29: "every cloud account listed the same way the local ones are ...
   *  pulled together without any aggregation"). Each mirror row carries the remote's
   *  live quota/status and NO credential — prober, token refresh, card redemption and
   *  persistence all skip credential-less rows by construction. A request routed to a
   *  mirror row is forwarded to its pool PINNED to that remote account. */
  syncRemoteMirrors(link) {
    if (!link) return;
    // probeDown (the 5 s dead-link probe) benches the link exactly like a failed poll.
    const offline = Boolean(link.lastError || link.probeDown || link.lastOkAt == null);
    const rows = offline ? [] : (link.status?.accounts || []);
    if (offline) {
      const peer = this._remoteProviderCache.get(link.name);
      if (peer) peer.offline = true;
    } else {
      const providers = new Map();
      for (const [name, raw] of Object.entries(link.status?.ownedProviderCache || {})) {
        const snapshot = readCacheSnapshot(raw);
        if (snapshot?.source) providers.set(name, snapshot);
      }
      this._remoteProviderCache.set(link.name, { providers, offline: false });
    }
    const seen = new Set();
    for (const ra of rows) {
      if (ra.remote) continue;                 // never mirror a mirror (no chained hops)
      const cache = readCacheSnapshot(ra.accountCache);
      // A disabled account with measured traffic still belongs in the historical
      // view, but can never acquire a lease. Older peers omit these rows.
      if (ra.enabled === false && !cache?.windows.all) continue;
      const name = `${ra.name} ☁`;
      const provider = ra.provider || (ra.type === 'provider' ? 'provider' : 'anthropic');
      const identity = remoteAccountIdentity(ra);
      const candidates = this.accounts.filter(x => x.remote?.linkName === link.name &&
        x.remote.remoteName === ra.name && x.provider === provider);
      let a = candidates.find(x => this.capacityIdentity(x) === identity);
      const previousCodexQuota = identity && provider === 'codex' ? a?.quota : null;
      if (!a && identity) a = candidates.find(x => !this.capacityIdentity(x));

      if (!a) {
        let internalName = name;
        if (this.accounts.some(row => row.name === name)) {
          internalName = `${ra.name} (${link.name}) ☁`;
          if (this.accounts.some(row => row.name === internalName)) internalName = `${ra.name} (${link.name} #${this.accounts.length + 1}) ☁`;
        }
        this.addAccount({
          name: internalName, type: ra.type === 'oauth' ? 'oauth' : (ra.type === 'provider' ? 'provider' : ra.type),
          provider: ra.provider, profiles: ra.type === 'provider' ? ['all'] : ['claude', 'all'],
          configSourced: true, runtime: false,
        });
        a = this.accounts[this.accounts.length - 1];
      }
      seen.add(a.index);
      a.remote = { linkName: link.name, remoteName: ra.name, url: link.url, key: link.key, link };
      a.credential = null; a.refreshToken = null;
      // M2: keep the cloud's uuid OFF accountUuid so uuid-first matchers (config
      // persistence, re-auth, disk sync) can never resolve to a mirror row.
      a.accountUuid = null;
      a.remoteUuid = ra.accountUuid || null;
      a.remoteOrganizationUuid = ra.organizationUuid || null;
      a.provider = ra.provider || a.provider;
      a.codexAuth = ra.codexAuth || null;
      a.codexModels = ra.codexModels || null;
      a.codexResetCredits = ra.codexResetCredits || null;
      a.remoteCodexResetOpportunity = ra.codexResetOpportunity || null;
      a.remoteCodexResetExpiry = normalizeCodexResetExpiry(ra.codexResetExpiry);
      a.autoRedeemReset = ra.autoRedeemReset;
      // On a rolling upgrade, an old worker can answer a poll after a newer
      // worker already identified this account's meters. Compare provider-read
      // times (not poll times) before replacing the newer quota snapshot.
      const incoming = ra.quota || {};
      const staleLegacy = previousCodexQuota?.codexSharedFiveHourVerified === true
        && incoming.codexSharedFiveHourVerified !== true
        && (previousCodexQuota.lastProbeOkSentAt || previousCodexQuota.lastProbeOkAt || 0) >= (incoming.lastProbeOkSentAt || incoming.lastProbeOkAt || 0);
      if (!staleLegacy) a.quota = { ...emptyQuota(), ...incoming };
      if (a.provider === 'codex') expireLegacyCodexSession(a.quota, Date.now());
      a.status = ra.status || 'active';
      a.refreshDead = Boolean(ra.refreshDead);
      // The CLOUD's cooldown (additive export; an older cloud omits it = none). Kept off
      // `cooldownUntil`, which is this process's own routing gate for the mirror row.
      { const cd = ra.cooldownUntil ? Date.parse(ra.cooldownUntil) : NaN; a.remoteCooldownUntil = Number.isFinite(cd) ? cd : null; }
      a.lastError = ra.lastError || null;
      a.rateLimitedUntil = ra.rateLimitedUntil ? Date.parse(ra.rateLimitedUntil) : null;
      // The account's own limits as the cloud that owns it holds them, validated (design 4.3:
      // a Mac holds no value of its own for a cloud account). A field an older cloud does not
      // send (ceiling, ramp, pause point) stays unset, which is what it was before.
      const owned = readCloudAccountLimits(ra);
      a.capUtilization = owned.capUtilization;
      a.capMode = owned.capMode;
      a.capCeiling = owned.capCeiling;
      a.capRampStart = owned.capRampStart;
      a.sessionThreshold = owned.sessionThreshold;
      a.addedAt = null;                        // H3: mirrors never count as "warming"
      // B1/B2 (2026-11-10): one shared normalizeRemoteResets for the mirror row AND
      // the benched-twin overlay — an OLDER cloud omits `eligible`/new fields; a
      // missing `eligible` reads grants.length>0 so its holdings still display.
      // The lift is NEVER recomputed here (C3/pre-mortem #13): the exported
      // capLift flag is honoured as-is, missing = no lift.
      const rr = normalizeRemoteResets(ra);
      a.resetCards = rr.resetCards;
      a.resetGrants = rr.resetGrants;
      a.capLift = rr.capLift;
      a.resetOutcomes = rr.resetOutcomes;
      a.remoteTank = ra.tank || null;
      a.remoteKeyFp = ra.keyFingerprint || null;
      // The cloud's per-person assignment for this row (null from an older cloud).
      a.remoteAssignment = ra.perPerson && typeof ra.perPerson === 'object' ? {
        assignedTo: typeof ra.perPerson.assignedTo === 'string' ? ra.perPerson.assignedTo : null,
        exclusive: ra.perPerson.exclusive === true,
        // The cloud's own verdict on whether routing enforces it (an older cloud omits it).
        ...(typeof ra.perPerson.exclusiveEffective === 'boolean' ? { exclusiveEffective: ra.perPerson.exclusiveEffective } : {}),
        ...(ra.perPerson.ownerUnresolved === true ? { ownerUnresolved: true } : {}),
        usedBy: Array.isArray(ra.perPerson.usedBy) ? ra.perPerson.usedBy
          .filter(u => u && typeof u.person === 'string').slice(0, 16)
          .map(u => ({ person: u.person, borrowed: u.borrowed === true })) : [],
      } : null;
      // Whether this link's person may use the row, as the cloud computed it for this link's
      // key (absent from an older cloud: no opinion).
      this.noteRemoteLinkUsable(a, ra.perPerson?.linkUsable === false ? false : null);
      a.remoteCycles = ra.cycles || null;
      a.remoteOpen = ra.open || null;
      // Other teammates' live load on this cloud account (remote inFlight minus our
      // own leases) — so the balancer sees the account as busy as it really is.
      a._remoteOtherLoad = Math.max(0, (ra.inFlight || 0) - (a.inFlight || 0));
      // The same in WEIGHT units (NaN → fallback when an older cloud omits activeWeight).
      a._remoteOtherWeight = Number.isFinite(ra.activeWeight) ? Math.max(0, ra.activeWeight - (a.activeWeight || 0)) : NaN;
      a._remoteInflightCount = Number.isFinite(ra.inFlight) ? ra.inFlight : null;
      // Our own leases on this row at poll time (already inside ra.inFlight): the depth
      // estimate swaps them for our CURRENT leases, so our finished requests stop
      // counting against the row until the next poll (review 2026-11-16, 2c).
      a._remoteOwnAtSync = a.inFlight || 0;
      a._remotePinLimit = Number.isFinite(ra.pinBusyAt) ? ra.pinBusyAt : null;
      a._remoteLoad = ra.load || null;
      a._remoteCacheWindows = cache;
      a._remoteCacheOffline = false;
      a._remoteWallHolding = ra.wallHolding === true;
      a.probing = false;
      a.enabled = ra.enabled !== false;
    }
    // A cloud account that left the cloud (or a down link): drop the mirror so
    // routing never targets it. Rows with in-flight leases drain first.
    // Never REMOVE at runtime (red-team P5): removal reindexes every account while
    // refreshes/exclusions hold numeric indexes. A gone or unreachable cloud account
    // is disabled in place (out of routing, hidden from the list) and revived when
    // it reappears.
    for (const a of this.accounts) {
      if (a.remote && a.remote.linkName === link.name && !seen.has(a.index)) {
        a.enabled = false;
        a._remoteCacheOffline = true;
        // The "used in the last 10 minutes" roster is live data from the last poll: a row the
        // cloud no longer reports (or a link that is down) must not keep showing it. The next
        // successful poll repopulates it (TUI-05). Who the row belongs to is configuration, so
        // that stays.
        if (a.remoteAssignment?.usedBy?.length) a.remoteAssignment = { ...a.remoteAssignment, usedBy: [] };
      }
    }
  }

  /** True when account is benched by the duplicate guard. */
  isPoolBenched(account) {
    return Boolean(account && account.poolBenchedBy);
  }

  // ── C2: the reactive claim (a 429 on the serving lease claims AT ONCE) ──────
  // Runs only on the serving lease's LOCAL account holding the credential — never
  // a mirror row (its 429 is the CLOUD's; the cloud claims on its own side) and
  // never a relayed 429 (pre-mortem #21: the wrong pool would double-spend).
  // The grant comes from the STORED listing: stale is allowed up to 6h with
  // endsAt>now (a fresh listing is exactly what's missing at the wall — the usage
  // endpoint 429s). The claim uses the CURRENT access token; a 401 defers to the
  // sweep (no refresh on this path).

  /** Pick the grant for a reactive claim. weekly=true → a general grant; a family
   *  name → that model's grant, only if the probe MEASURED the bucket at the wall
   *  (a reactive 429's own 1.0 mark is not measurement). Returns the grant or null. */
  _reactiveClaimGrant(account, kind, now = Date.now()) {
    if (!account?.resetGrants || account.resetGrants.eligible === false) return null;
    const checkedAt = account.resetGrants.checkedAt;
    if (checkedAt == null || now - checkedAt > CLAIM_STALE_LISTING_MAX_MS) return null;   // stored listing ≤ 6h
    const grants = (account.resetGrants.grants || [])
      .filter(g => g && g.usableNow !== false && !g.paused && !g.expired && !g.blocking && !g.unavailableReason
        && (g.endsAt == null || g.endsAt > now) && (g.resetsLeft ?? 1) > 0)
      .sort((a, b) => (a.endsAt ?? Infinity) - (b.endsAt ?? Infinity));
    if (!grants.length) return null;
    if (kind === 'weekly') return grants.find(g => appliesTo(g).includes('general')) || null;
    // Model-scoped: the probe must have MEASURED that family's bucket at the wall.
    const e = account.quota?.scopedWeekly?.[kind];
    const measured = e && e.reactive !== true && e.utilization != null && e.utilization >= CLAUDE_WALL_WEEKLY;
    if (!measured) return null;
    // NARROWEST FIRST (2026-11-11, owner report): a grant that directly CLEARS the
    // general weekly (full-reset shape: clears includes 'seven_day') is the
    // account's most powerful card — never spend it at a model-only wall while a
    // model-only grant remains. gives_back_weekly does NOT make a grant broad
    // (the give-back is a side effect of the model reset, not a weekly refill —
    // the client's own rule treats it as an OR). Within one breadth, the
    // soonest-expiry sort above still wins so nothing rots.
    const clearsWeekly = g => (Array.isArray(g.clears) ? g.clears : []).includes('seven_day');
    const narrow = grants.find(g => !clearsWeekly(g) && appliesTo(g).includes(kind));
    return narrow || grants.find(g => appliesTo(g).includes(kind)) || null;
  }

  /** A claim SUCCEEDED: spend it in the stored listing at once (finding 1). Until
   *  the next listing (≤ 5 min, or hours when the endpoint 429s) the stored copy
   *  otherwise still offers the spent reset to the reactive path, the lift and
   *  the routing discount. resetsLeft drops by one; at 0 the grant leaves. */
  noteGrantClaimed(account, grantId) {
    const rg = account?.resetGrants;
    if (!rg || !Array.isArray(rg.grants)) return;
    const grants = [];
    for (const g of rg.grants) {
      if (g?.id !== grantId) { grants.push(g); continue; }
      const left = Math.floor(g.resetsLeft ?? 1) - 1;
      if (left >= 1) grants.push({ ...g, resetsLeft: left });
    }
    account.resetGrants = { ...rg, grants };
  }

  /** Forget everything claim-related keyed by this account name: the cached org
   *  and the per-grant backoff (finding 10 — a same-name re-login to another org
   *  must not POST to the old org or inherit its backoff). */
  _forgetClaimState(accountName) {
    forgetClaimOrg(accountName);
    const prefix = `${accountName}:`;
    for (const m of [this._claimTries, this._claimRetryUntil]) {
      if (!m) continue;
      for (const k of [...m.keys()]) if (k.startsWith(prefix)) m.delete(k);
    }
  }

  /** C6: the ONE claim lock per account, shared by the prober and the reactive
   *  path. Returns true when the lock was ACQUIRED (caller must release). */
  acquireClaimLock(accountName) {
    if (!this._claimLocks) this._claimLocks = new Set();
    if (this._claimLocks.has(accountName)) return false;
    this._claimLocks.add(accountName);
    return true;
  }

  releaseClaimLock(accountName) {
    this._claimLocks?.delete(accountName);
  }

  /** C6: record a claim FAILURE — backoff per (account, grantId) 15m/30m/1h, cap 6h.
   *  A later provider Retry-After takes precedence within the six-hour cap. Both claim paths share the deadline.
   *  LAST RESORT (owner 2026-11-28): when the grant is inside POLICY.lastResortMs of expiry
   *  the usual steps would outlive it, so the next try is POLICY.lastResortRetryMs away. */
  noteClaimFailure(account, grantId, now = Date.now(), retryAt = 0) {
    // Tolerate the (name, grantId) spelling older callers used.
    if (typeof account === 'string') account = this.accounts.find(a => a.name === account) || { name: account };
    const key = `${account.name}:${grantId}`;
    if (!this._claimTries) this._claimTries = new Map();
    if (!this._claimRetryUntil) this._claimRetryUntil = new Map();
    const tries = (this._claimTries.get(key) || 0) + 1;
    this._claimTries.set(key, tries);
    const steps = CLAIM_BACKOFF_STEPS_MS;
    const policyWait = steps[Math.min(tries - 1, steps.length - 1)];
    const providerWait = Number.isFinite(retryAt) ? retryAt - now : 0;
    const grant = (account.resetGrants?.grants || []).find(g => g?.id === grantId);
    const waitMs = Math.min(CLAIM_BACKOFF_CAP_MS, retryAfterFailedReset({
      expiresAt: grant?.endsAt, util: weeklyUsedWithRefusal(account, this._weeklyUsedOf(account), this._weeklyRefillOf(account), now), refillAt: this._weeklyRefillOf(account), now,
      usualWaitMs: policyWait, providerWaitMs: providerWait,
    }));
    this._claimRetryUntil.set(key, now + waitMs);
    return { tries, waitMs };
  }

  /** The provider REFUSED `account` for its weekly limit (owner 2026-11-28: "route
   *  until the provider refuses, then spend promptly"). ONE entry for every provider, so
   *  no account waits for a probe to read exactly 100% while its reset sits unspent:
   *  a refusal is the provider's own word that the window is full. Fire-and-forget —
   *  returns a promise that settles once the attempt is over; never throws.
   *  `weeklyUtil` is the utilization the refusal carried (null when none): it is
   *  recorded as a reactive reading, so a reading of 99.9% no longer stalls the claim.
   *  The free-refill hold still applies (wallClaimHeld): a reset is kept when the refill
   *  lands first and two compatible spare accounts can carry the work. */
  async onWeeklyRefusal(account, { weeklyUtil = null, window = 'weekly' } = {}, now = Date.now()) {
    if (!account || account.remote || account.poolBenchedBy || account.enabled === false) return false;
    // The refusal stands as a 100% reading of this window for the sweep too, so a failed
    // claim is retried on the next check instead of waiting for a probe to say 100%.
    if (window === 'weekly') account.weeklyRefusal = { at: now, refillAt: this._weeklyRefillOf(account) };
    if (account.provider === 'codex') {
      // Codex: the reactive sweep reads the credit rows and applies the same decision.
      return Boolean(await this.codexReactiveReset?.([account]));
    }
    if (account.type === 'provider') {
      // GLM: the prober redeems the weekly card through the same decideZai rule. The
      // refusal is passed as the account's weekly reading when it carried one.
      if (Number.isFinite(weeklyUtil)) {
        account.quota ||= {};
        account.quota.providerWk = Math.max(account.quota.providerWk ?? 0, clamp01(weeklyUtil));
      }
      return Boolean(await this.providerReactiveReset?.(account, now));
    }
    if (window === 'weekly' && Number.isFinite(weeklyUtil)) {
      // A 429's own header is authoritative for the window it refused (the probe reading
      // may still say 0.999): let tryReactiveClaim's weekly gate read it.
      return this.tryReactiveClaim(account, { kind: 'weekly', weeklyUtil }, now);
    }
    return this.tryReactiveClaim(account, { kind: 'weekly' }, now);
  }

  /** C6: a SUCCESSFUL claim clears the backoff for that grant. */
  noteClaimSuccess(accountName, grantId) {
    this._claimRetryUntil?.set(`${accountName}:${grantId}`, 0);
    this._claimTries?.set(`${accountName}:${grantId}`, 0);
  }

  /** Try the reactive claim for a weekly-class 429 (a weekly refusal, onWeeklyRefusal) or a scoped
   *  429 (model family). Returns true when a claim was attempted. NEVER called for
   *  a mirror row or a benched/disabled account. Shares the C6 lock and backoff
   *  state with the prober path. The server calls it fire-and-forget; the claim
   *  itself gives up after REACTIVE_CLAIM_TIMEOUT_MS so the lock is never held for
   *  minutes. A 401 (token rejected) defers to the next sweep — it refreshes the
   *  token first — and is NOT counted as a failed claim (no backoff). */
  async tryReactiveClaim(account, { kind, weeklyUtil: _weeklyUtil = null }, now = Date.now()) {
    if (!account) return false;
    if (account.remote || account.poolBenchedBy || account.enabled === false) return false;
    if (!account.credential || account.type !== 'oauth' || account.provider === 'codex') return false;
    // C6 (finding 1): ONE claim per wall — after a claim, only a probe SENT after
    // it may show the wall again. Repeated 429s on the same wall never re-claim.
    // The general wall counts only claims that cleared it (red-team r4 #2): after a
    // Fable claim under the hold, a dark probe can't move past the account-wide
    // stamp, and the rescue / weekly 429 must still reach the general reset.
    const lastClaimAt = (kind === 'weekly' ? account.lastGeneralClaimAt : account.lastClaimAt) ?? null;
    if (lastClaimAt != null && !((probeSentAt(account.quota) ?? -Infinity) > lastClaimAt)) return false;
    // No grant (or a scoped 429 without a probe-measured bucket) → the next sweep
    // decides on its own fresh reading.
    if (kind === 'weekly' && !(weeklyUsedWithRefusal(account, _weeklyUtil ?? account.quota?.unified7d, account.quota?.unified7dReset, now) >= CLAUDE_WALL_WEEKLY)) return false;
    const grant = this._reactiveClaimGrant(account, kind, now);
    if (!grant) return false;
    // R7 (owner, 2026-11-13): a wall 429 claims a held reset only when the free
    // refill of the limit it clears ISN'T imminent-with-pool-room — the same
    // wallClaimHeld rule the sweep uses, so the fast path cannot spend a reset the
    // sweep deliberately holds. Evaluated DIRECTLY here, not via the sweep's full
    // decision (red-team #3): at the wall the account's own usage probe and listing
    // are routinely stale (the usage endpoint 429s), and the sweep's freshness skips
    // would read as "not held" and fall through to a claim. The hold needs no fresh
    // reading of THIS account: the refill stamp is kept current by every response's
    // rate-limit headers (updateQuota), the grant end comes from the stored listing,
    // and capacity comes from the PEERS' own fresh probes (countPeersWithRoom). A
    // grant dying before (or within 24h after) the refill never waits. The budget
    // counts every wall held in this pool right now (r2 #2) and the hold is
    // registered (r2 #1) so the sweep's rescue can find it again.
    // GENERAL ONLY (red-team r3): a model (Fable) 429 claims exactly as before R7.
    if (kind === 'weekly' && wallClaimHeld(account.quota?.unified7dReset, grant, now,
      { peersWithRoom: () => this.countPeersWithRoom(account, now),
        holdersInPool: () => this.countHoldingWalls(account, now),
        listingCheckedAt: account.resetGrants?.checkedAt })) {
      // Log once per hold EPISODE: the sweep's rescue re-evaluates a held wall every
      // failed tick, and a line per tick would bury the console.
      const already = this.isHoldingWall(account, now);
      this.noteWallHold(account, now);
      if (!already) console.log(`[reset-grant] ${account.name}: at wall, claim held (${HOLD_POOL_HAS_ROOM})`);
      return false;
    }
    // C6: shared backoff per (account, grantId).
    const key = `${account.name}:${grant.id}`;
    const until = this._claimRetryUntil?.get(key);
    if (until && until > now) return false;
    if (!this.acquireClaimLock(account.name)) return false;
    try {
      const { claimResetGrant } = await import('./claude-reset-grants.js');
      const r = await claimResetGrant(account.credential, grant.id, {
        accountKey: account.name, signal: AbortSignal.timeout(REACTIVE_CLAIM_TIMEOUT_MS),
      });
      if (!r?.ok && r?.status === 401) {
        console.log(`[reset-grant] ${account.name}: reactive claim deferred to the next sweep (token rejected)`);
        return true;   // attempted; no backoff, no lift change
      }
      if (r?.ok) {
        this.noteClaimSuccess(account.name, grant.id);
        const rawUsed = kind === 'weekly' ? (_weeklyUtil ?? account.quota?.unified7d) : account.quota?.scopedWeekly?.[kind]?.utilization;
        noteResetOutcome(account, kind === 'weekly' && !(rawUsed >= 1) ? RESET_OUTCOME.REFUSED : RESET_OUTCOME.SPENT, {
          window: appliesTo(grant).includes('general') && kind === 'weekly' ? 'weekly' : 'model',
          util: rawUsed,
          id: grant.id,
        });
        account.lastClaimAt = Date.now();
        // A spent grant that applies to the general weekly — whatever the 429 kind —
        // counts as the general wall's claim (r3 #3, r4 #3: one claim per wall). Only
        // one that CLEARS it retires the hold (r5 #1): a give-back returns just what
        // the model used, and the live reading retires the hold once a probe sees it.
        if (appliesTo(grant).includes('general')) {
          account.lastGeneralClaimAt = account.lastClaimAt;
          this.noteRoutingRefill?.(account, 'wk', account.lastClaimAt);
        }
        if (clearsGeneralWeekly(grant)) account.lastFullGeneralClaimAt = account.lastClaimAt;
        this.noteGrantClaimed(account, grant.id);
        // Clear the wall this claim refills.
        if (kind !== 'weekly' && account.quota?.scopedWeekly?.[kind]) delete account.quota.scopedWeekly[kind];
        if (account.status === 'throttled') {
          account.status = 'active'; account.rateLimitedUntil = null;
          if (account.lastError === 'rate_limited') { account.lastError = null; account.lastErrorAt = null; }
        }
        this.endCapLift(account.index, 'reactive claim succeeded');
        console.log(`[reset-grant] ${account.name}: grant ${grant.id} claimed reactively (${kind === 'weekly' ? 'weekly 429 at the wall' : `${kind} scoped 429`})`);
        return true;
      }
      const { tries, waitMs } = this.noteClaimFailure(account, grant.id, now, r?.retryAt);
      console.log(`[reset-grant] ${account.name}: reactive claim FAILED ${grant.id} (try ${tries}, next attempt in ${Math.round(waitMs / 60000)}min): ${r?.error}`);
      this.endCapLift(account.index, 'reactive claim failed');
      return true;   // attempted
    } catch (e) {
      console.log(`[reset-grant] ${account.name}: reactive claim error ${e.message}`);
      return true;
    } finally {
      this.releaseClaimLock(account.name);
    }
  }

  // Record paired fields from this vendor observation; an older reset stamp in
  // account.quota cannot establish which window a newly received reading covers.
  observeRoutingQuota(account, window, reading, sentAt = null) {
    if (account.remote || account.poolBenchedBy || !reading || window !== capacityKpiWindow(account)) return;
    if (!Number.isFinite(reading.utilization) || !Number.isFinite(reading.resetAt)) return;
    this.routingCapacity.observe({
      owner: this._localCacheKeys(account)[0], window, resetAt: reading.resetAt,
      utilization: reading.utilization, observedAt: sentAt ?? Date.now(),
      enabled: account.enabled !== false,
      lastClaimAt: account.lastGeneralClaimAt ?? account.lastFullGeneralClaimAt,
      freshForMs: Math.max(180_000, 3 * (this.quotaProbeIntervalMs || 0)),
    });
  }

  noteRoutingRefill(account, window, at = Date.now()) {
    if (!account.remote && window === capacityKpiWindow(account)) {
      this.routingCapacity.markRefill(this._localCacheKeys(account)[0], at);
    }
  }

  routingReport(now = Date.now()) {
    if (!this._routingReport || now - this._routingReport.asOf >= 1000 || now < this._routingReport.asOf) {
      this._routingReport = buildRoutingReport(this, now);
    }
    return this._routingReport;
  }

  /** This pool's routing settings, each with its source (default, local, env). Display only. */
  routingSettings(env = process.env) {
    return describeRoutingSettings(this, DEFAULT_SCHEDULER, env);
  }

  getStatus() {
    const now = Date.now();
    const pinOver = this.pinExpiresAt != null && now >= this.pinExpiresAt;
    const ownership = new Map();
    const owns = (a, c) => {
      if (!ownership.has(a)) ownership.set(a, this._reportOwner(a, a.name, { exporting: true }));
      return ownership.get(a)(c) === 'mine';
    };
    return {
      // Owner-only means a linked pool never re-exports an upstream total.
      ownedProviderCache: this._ownedProviderCache(now),
      routingAnalytics: this.routingReport(now),
      // Running version + npm update state (set at startup by maybeCheckForUpdate).
      // null until the check resolves; `current` is known even offline.
      version: this.versionInfo || null,
      // The version whose CODE is EXECUTING. `version.current` is a package.json DISK
      // read, so after a self-install (or on an npm-link'd checkout) it reports the
      // newest INSTALLED build, not the running one — a post-deploy check keyed on it
      // verifies the wrong thing (measured 2026-08-23: reported 1.8.7 while executing
      // 1.8.6). This field is the one to assert on.
      runningVersion: this.runningVersion || null,
      // The number the stop log prints ("waiting up to Ns for X active request(s)").
      // A pre-stop check reads THIS: it is the counter a stop actually waits on.
      // Set from index.js on every request start/end; null until the worker wires it.
      activeRequests: this.activeRequestCount ?? 0,
      // Cache-affinity identity health — 'ok' | 'degraded' (+ the measured new-id
      // share). A post-release check asserts 'ok' on live traffic.
      affinityIdentity: {
        state: this.identityHealth.degraded ? 'degraded' : 'ok',
        newConversationShare: this.identityHealth.lastRate,
        sampledRequests: this.identityHealth.lastN,
        since: this.identityHealth.since,
      },
      currentAccount: this.accounts[this.currentIndex]?.name,
      // Overall cache / move / bounce / wait figures — the SAME merge the TUI Cache line
      // uses (mirror rows: cache + served from the serving pool's export, edge-only
      // fields from this pool's own events), plus edge client outcomes.
      efficiency: { last15m: this.efficiencyOverall('last15m', now), last1h: this.efficiencyOverall('last1h', now), last24h: this.efficiency24h(now) },
      clientOutcomes: { last15m: this.clientOutcomeSummary(15 * 60_000, now), last1h: this.clientOutcomeSummary(60 * 60_000, now) },
      switchThreshold: this.switchThreshold,
      // 5-hour readings at dispatch and during replies on this pool's own accounts (design
      // stage 6): counts per provider family over the last 24 h, no identifiers.
      quotaObservations: this.quotaObservations.summary(now),
      // Every routing setting with where its value came from, so a linked Mac can show the
      // cloud's values as `cloud` instead of guessing (routing-settings stage 1).
      routingSettings: this.routingSettings(),
      routing: {
        mode: pinOver ? 'automatic' : this.routingMode,
        preferredAccount: pinOver ? null : this.preferredAccountName,
        ...(this.pinExpiresAt != null && !pinOver ? { pinExpiresAt: this.pinExpiresAt } : {}),
        crossProviderFallbackPolicy: this._crossProviderFallbackPolicy(),
      },
      accounts: this.accounts.map(a => ({
        name: a.name,
        type: a.type,
        provider: a.provider,
        ...(a.provider === 'codex' ? { codexAuth: a.codexAuth,
          codexModels: a.quota?.codexModels ?? a.codexModels,
          // The EFFECTIVE setting: on unless the owner turned it off, and never for an
          // account this pool does not own or cannot use (codexAutoResetOn).
          autoRedeemReset: a.remote ? a.autoRedeemReset : codexAutoResetOn(a),
          codexResetOpportunity: a.remote ? null : this.codexResetOpportunity?.(a, now) || null,
          // When the banked resets expire: counts and times only, no credit identifiers.
          codexResetExpiry: a.remote ? null : this.codexResetExpiry?.(a, now) || null,
          codexResetCredits: a.enabled === false ? null : a.quota?.codexResetCredits ?? a.codexResetCredits ?? null } : {}),
        enabled: a.enabled,
        poolBenchedBy: a.poolBenchedBy || null,
        remote: Boolean(a.remote),
        // Reset cards / grants (display + cross-pool routing preference). Card ids,
        // counts and expiry only — no credentials; the redeem stays with the holder.
        // B1 (2026-11-10): carries eligible/stale/lastError/checkedAt/capLift/giveBack
        // so a linked pool (and its TUI) can display and honour them; a DISABLED
        // account exports null resets (pre-mortem #20: the API must not report
        // resets for accounts the pool can't use).
        resetCards: a.enabled === false || !a.resetCards ? null : {
          fiveHour: a.resetCards.fiveHour, weekly: a.resetCards.weekly,
          checkedAt: a.resetCards.checkedAt, stale: Boolean(a.resetCards.stale), lastError: a.resetCards.lastError ?? null,
        },
        resetGrants: a.enabled === false || !a.resetGrants ? null : {
          grants: a.resetGrants.grants, cooldownUntil: a.resetGrants.cooldownUntil,
          checkedAt: a.resetGrants.checkedAt, stale: Boolean(a.resetGrants.stale), lastError: a.resetGrants.lastError ?? null,
          eligible: a.resetGrants.eligible !== false,
        },
        // What became of the account's last automatic reset in each window (spent at
        // 100%, spent as last resort with the share used, or expired unused). No ids.
        // Like every other reset export, null for a disabled account.
        resetOutcomes: a.enabled === false || !a.resetOutcomes ? null : Object.fromEntries(Object.entries(a.resetOutcomes)
          .map(([w, o]) => [w, { kind: o.kind, label: resetOutcomeLabel(o), util: o.util ?? null, at: o.at, ...(o.seenAt != null ? { seenAt: o.seenAt } : {}) }])),
        // The provider refused this account for its weekly limit and it has not served
        // since: the pool reads it as full until a reset is spent (weeklyUsedWithRefusal).
        weeklyRefused: !a.remote && a.enabled !== false && weeklyUsedWithRefusal(a, 0, this._weeklyRefillOf(a), now) === 1,
        // C3: the holder pool's cap-lift verdict. Mirrors honour this as-is;
        // missing = no lift. Never recomputed on the mirror side.
        // `ceiling` = the holder's lifted cap (null = full lift): a give-back lift
        // exported without it read as a FULL lift on every mirror (finding 2).
        // The EVALUATED verdict (grace, refill proximity, dead/benched), never the
        // raw stored flag — a lift that capLiftActive would end must not reach mirrors.
        // Read with peek: a status export ends no lift itself (the routing path does).
        capLift: (a.remote ? a.capLift?.active === true : this.capLiftActive(a, now, { peek: true }))
          ? { active: true, since: a.capLift.since ?? null, mode: a.capLift.mode ?? null,
              ceiling: a.remote ? (a.capLift.ceiling ?? null) : this._capLiftCeiling(a, 'wk', now) }
          : { active: false },
        giveBack: a.giveBack ?? null,
        // Linked operators can observe utilization without receiving commercial terms.
        tank: a.remote ? null : (() => {
          const pick = w => { const t = this.capacity?.tankStats(a.name, w);
            return t ? { avg: t.avg, n: t.n, prev: t.prev, last: t.last, lowerBound: t.lowerBound } : null; };
          const ses = pick('ses'), wk = pick('wk');
          return ses || wk ? { ses, wk } : null;
        })(),
        // Identity for duplicate matching by linked pools (D12). The Claude account
        // UUID is an identifier, not a credential; provider keys export only a
        // fingerprint. Without these a linked pool can't see a duplicate Claude login
        // (live-rehearsal 2026-10-29: status omitted accountUuid → no bench).
        accountUuid: a.type === 'oauth' ? (a.accountUuid || null) : null,
        organizationUuid: a.type === 'oauth' ? (a.organizationUuid || null) : null,
        keyFingerprint: (a.type === 'provider' && a.credential) ? credentialFp(a.credential) : null,
        // PER-PERSON ROUTING: whose account this is and who it served lately. A mirror row
        // shows what its cloud reported (null from an older cloud — shown as "–").
        perPerson: a.remote ? (a.remoteAssignment || null) : (perPersonFamily(a) || this.perPerson.assignmentOf(a.name)?.manual ? this.perPerson.accountStatus(a, now) : null),
        // Share bounded cycle observations for merging both workers’ history.
        // `owned` tells a linked report whether this identity earned each stamped
        // window. Owner keys stay here, and placement ignores the flag.
        cycles: a.remote ? null : {
          wk: this.capacity?.exportCycles(a.name, 'wk', CAPACITY_EXPORT_LIMIT.wk, c => owns(a, c)) || [],
          ses: this.capacity?.exportCycles(a.name, 'ses', CAPACITY_EXPORT_LIMIT.ses, c => owns(a, c)) || [],
        },
        // D3 (audit 2026-11-18): the OPEN window rides beside the closed ones so a
        // linked pool can show a LIVE Current for mirror rows — closed-only export
        // meant every cloud row could never show the running week.
        open: a.remote ? null : {
          wk: this.capacity?.exportOpenCycle(a.name, 'wk', c => owns(a, c)) || null,
          ses: this.capacity?.exportOpenCycle(a.name, 'ses', c => owns(a, c)) || null,
        },
        upstream: a.upstream,
        profiles: a.profiles,
        priority: a.priority,
        capUtilization: a.capUtilization ?? null,
        capMode: a.capMode ?? null,
        // The rest of the account's own limit, so a linked pool reads it instead of its own
        // (design 4.3). `pausePoint` is the 5-hour point in force before any cap, and its
        // source: 'account' (its own value), 'cloud' (a mirror on its cloud's cutoff) or
        // 'pool' (this pool's install value; routingSettings.pausePoint says default/local).
        capCeiling: a.capCeiling ?? null,
        capRampStart: a.capRampStart ?? null,
        sessionThreshold: a.sessionThreshold ?? null,
        pausePoint: {
          value: this._pausePointFor(a),
          source: a.sessionThreshold != null ? 'account'
            : a.remote && a.type !== 'provider' && this._cloudLimits(a.remote.link)?.pausePoint != null ? 'cloud' : 'pool',
        },
        runtime: a.runtime,
        status: a.status,
        refreshDead: Boolean(a.refreshDead),
        inFlight: a.inFlight,
        activeWeight: a.activeWeight,
        completedRequests: a.completedRequests,
        failedRequests: a.failedRequests,
        consecutiveFailures: a.consecutiveFailures,
        lastStatus: a.lastStatus,
        lastResponseMs: a.lastResponseMs,
        load: {
          current: {
            inFlight: a.inFlight,
            activeWeight: a.activeWeight,
          },
          last15m: { ...this._loadSummary(a, 15 * 60 * 1000, now), efficiency: this.rowEfficiencySummary(a, 'last15m', now) },
          last1h: { ...this._loadSummary(a, 60 * 60 * 1000, now), efficiency: this.rowEfficiencySummary(a, 'last1h', now) },
        },
        // The cloud's pin limit for this row (linked pools skip it one short of this).
        // The depth a NEW pinned request is refused at: the account's adaptive limit (or,
        // with routing.limits off, 2x the soft target lowered by a learned z.ai cap), so a
        // pool linked to this one ranks the row "one short" of what it can carry now.
        pinBusyAt: a.remote ? null : this.pinDepthLimit(a, now),
        providerCap: this._effectiveProviderCap(a, now),
        limit: this.limitStatus(a, now),
        // A cloud row's cache figures as the SERVING pool exported them (team-wide on
        // that account); null on an older cloud or a local row.
        accountCache: a.remote ? null : this._ownerCacheWindows(a, now),
        teamEfficiency: a.remote ? {
          last15m: a._remoteLoad?.last15m?.efficiency ?? null,
          last1h: a._remoteLoad?.last1h?.efficiency ?? null,
        } : null,
        lastError: a.lastError,
        lastErrorAt: a.lastErrorAt ? new Date(a.lastErrorAt).toISOString() : null,
        cooldownUntil: Math.max(a.cooldownUntil || 0, a.provisionalUpstreamUntil || 0)
          ? new Date(Math.max(a.cooldownUntil || 0, a.provisionalUpstreamUntil || 0)).toISOString()
          : null,
        // A BENCHED duplicate is never probed or refreshed locally, so its own quota is
        // stale by design — don't export it as current. The cloud pool owns the live
        // numbers (the TUI overlays them via remoteRowFor); consumers read this marker.
        quota: a.poolBenchedBy ? null : { ...a.quota },
        quotaSource: a.poolBenchedBy ? 'cloud-mirror' : 'local',
        // A linked pool counts this row's hold against the spare capacity it shares.
        wallHolding: a.remote ? false : this.isHoldingWall(a, now),
        outsideUsage: a.outsideUsage ? { ...a.outsideUsage } : null,
        weekly: {
          // Expired windows are cleared here as before; only the cap lift is read without
          // being ended (peek), so `maxpool status` and a linked poll never end a lift.
          state: (this._clearExpiredQuotas(a), this._weeklyState(a, now, { peek: true })),
          rawState: this._weeklyTier(a, now),
          effectiveUsage: this._effectiveWeeklyUsage(a),
          paceState: this._weeklyPaceState(a, now, { peek: true }),
        },
        usage: { ...a.usage },
        rateLimitedUntil: a.rateLimitedUntil
          ? new Date(a.rateLimitedUntil).toISOString()
          : null,
      })),
      scheduler: {
        mode: 'adaptive-least-loaded',
        globalInFlight: this.getGlobalInFlight(),
        admissionPaused: this.admissionPaused,
        safetyMaxActivePerAccount: this.scheduler.safetyMaxActivePerAccount,
        safetyMaxGlobalActive: this.scheduler.safetyMaxGlobalActive,
        peak: this.peakSummary(),
        // FAST-REFILL visibility (2026-08-25): monitors must be able to assert the
        // discount is ARMED (config > 0) and, per eligible account, the multiplier
        // actually being applied — a flag that can never show "inert" is not a
        // monitorable feature. Mirrors the peak block's shape.
        fastRefill: {
          // Reports BOTH regimes: `discount`/`fadeUtil` are fast-refill's, and `soak`
          // names what a weeklyAbsent account actually runs on — the per-account
          // `multiplier` rows below are computed from the soak knobs for those
          // accounts, so advertising only the fast-refill numbers made the block
          // describe settings that were not in force (caught 2026-09-26).
          enabled: this.scheduler.fastRefillDiscount > 0 || this.scheduler.soakDiscount > 0,
          soak: { discount: this.scheduler.soakDiscount, fadeUtil: this.scheduler.soakFadeUtil },
          discount: this.scheduler.fastRefillDiscount,
          fadeUtil: this.scheduler.fastRefillFadeUtil,
          accounts: this.accounts
            .filter(a => a.type === 'provider' && a.quota?.weeklyAbsent)
            .map(a => ({
              name: a.name,
              sesUtilization: clamp01(a.quota.providerSes ?? 0),
              multiplier: Number(this._fastRefillMultiplier(a).toFixed(3)),
            })),
        },
      },
      upstreamThrottle: {
        active: this._isUpstreamThrottleBlocking(),
        until: this.upstreamThrottle.until
          ? new Date(this.upstreamThrottle.until).toISOString()
          : null,
        reason: this.upstreamThrottle.reason,
        probeInFlight: this.upstreamThrottle.probeInFlight,
        count: this.upstreamThrottle.count,
        lastAt: this.upstreamThrottle.lastAt
          ? new Date(this.upstreamThrottle.lastAt).toISOString()
          : null,
        queued: this.queueState.waiting.length,
        oldestQueuedMs: this.queueState.waiting.length
          ? Math.max(0, now - this.queueState.waiting[0].queuedAt)
          : 0,
      },
      callers: Object.fromEntries([...this.callerCounts.entries()].map(([n, c]) => [n, { requests: c }])),
      // SC22: per-person analytics for linked pools (day buckets + windows + tokens).
      callerStats: Object.fromEntries([...this.callerStats.entries()].map(([n, st]) => [n, {
        days: st.days, total: { ...st.total },
      }])),
      callerWindows: Object.fromEntries([...this.callerWindowStats().entries()].map(([n, w]) => [n, w])),
      // PER-PERSON ROUTING: the switch, its settings and the 7-day counts (borrowed turns,
      // return-home moves, legacy pins). Per-account blocks are on each account above.
      perPerson: this.perPerson.summary(now),
      pools: this.poolLinks.map(l => ({
        name: l.name,
        url: l.url,
        ok: l.lastOkAt != null && !l.lastError,
        lastError: l.lastError,
        lastOkAt: l.lastOkAt ? new Date(l.lastOkAt).toISOString() : null,
        summary: l.summary,
        // The TEAM pool's own per-person switch, as it reports it (null: an older pool that
        // does not report one). This pool's switch is `perPerson` above.
        perPerson: typeof l.status?.perPerson?.enabled === 'boolean' ? { enabled: l.status.perPerson.enabled } : null,
        accounts: (l.status?.accounts || []).map(ra => ({
          name: ra.name,
          type: ra.type,
          provider: ra.provider,
          enabled: ra.enabled,
          refreshDead: Boolean(ra.refreshDead),
          quota: ra.quota || null,
          status: ra.status || null,
          inFlight: ra.inFlight || 0,
          completedRequests: ra.completedRequests || 0,
          failedRequests: ra.failedRequests || 0,
          lastError: ra.lastError || null,
          load: ra.load || null,
          outsideUsage: outsideUsageReading(ra.outsideUsage),
        })),
      })),
      sessions: {
        stickyBindings: this.sessionBindings.size,
        thinkingProtected: [...this.sessionPolicies.values()].filter(p => p.requiresAnthropicThinkingIntegrity).length,
        providerPinned: [...this.sessionPolicies.values()].filter(p => p.anthropicIncompatible).length,
        largeContextPinned: [...this.sessionPolicies.values()].filter(p => p.largeContext).length,
      },
    };
  }
}
