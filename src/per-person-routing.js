// PER-PERSON ROUTING (owner 2026-12-10, DESIGN v2 + switch). Each account in a provider
// family (Claude, ChatGPT/Codex, GLM) belongs to one person of the team pool, learned from
// use. A NEW chat goes to the person's own account with room, else to an unassigned one
// (claimed for them), else to another person's non-exclusive account, at once (no wait).
// A chat that had to borrow stays on that ONE borrowed account and goes home once, at its
// next turn after home has room. Running chats, the warm hold, the 60 s busy wait and the
// return after a GLM detour are untouched: this layer only re-orders candidates the
// account manager's selection loop already accepted, as a separate step after it.
//
// The person is the authenticated pool client name (proxy.clients[].name). `legacy-key`,
// `local-codex`, a keyless caller and any name not in proxy.clients keep today's routing,
// except on an account marked exclusive: that one serves ONLY its matching authenticated
// person, every other caller included (owner ruling, 2026-12-10).
// OFF (routing.perPerson.enabled: false) is today's routing exactly: nothing here runs on
// the selection path, no key is namespaced, and only the per-request log line remains.

import { applyTuiAccountChange } from './account-config.js';
import { applySettingsChange } from './config.js';
import { createHash } from 'node:crypto';
import { sharingPolicyOf, isDynamicPolicy } from './account-sharing.js';

export const PER_PERSON_FAMILIES = Object.freeze(['anthropic', 'codex', 'zai']);
export const UNATTRIBUTED_CALLERS = new Set(['legacy-key', 'local-codex']);
export const PER_PERSON_DEFAULTS = Object.freeze({
  enabled: true,
  policy: null,
  retentionDays: 7,
  resizeHours: 24,
  room: Object.freeze({ inFlight: 6, reserveInFlight: 4 }),
  returnHome: true,
  families: PER_PERSON_FAMILIES,
});

// Link protocol (Mac <-> cloud), modelled on the gzip upload handshake: the cloud says on
// every reply that it reads an eligible set, bound to the hop count it received. A Mac
// sends the set only toward a pool whose latest reply said so with the Mac's hop.
export const LINK_PER_PERSON_HEADER = 'x-maxpool-per-person';
export const PIN_ELIGIBLE_HEADER = 'x-maxpool-pin-eligible';
export const PIN_WARM_HEADER = 'x-maxpool-pin-warm';
export const SERVED_ACCOUNT_HEADER = 'x-maxpool-served-account';
export const MAX_ELIGIBLE_NAMES = 64;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SWEEP_EVERY_MS = 60_000;
const CONVERSATIONS_MAX = 5000;
// Timestamps restored from the state file must be real dates (2000-01-01 .. 2100-01-01):
// a finite but absurd value (1e20) would make the status throw at toISOString().
const TS_MIN = 946_684_800_000;
const TS_MAX = 4_102_444_800_000;
const validTs = (v) => { const n = Number(v); return Number.isFinite(n) && n >= TS_MIN && n <= TS_MAX ? n : null; };
// The per-person conversation record is stored BESIDE the conversation's own key (never a
// namespaced affinity key): this is only the router's own map key. The conversation key is
// hashed: it can carry a session id, and the router's maps go to the state file.
const keyHash = (key) => createHash('sha256').update(String(key)).digest('base64url').slice(0, 22);
const convoKey = (person, key) => `${person}\u0000${keyHash(key)}`;
const SERVED_WINDOWS = Object.freeze({ m10: 10 * 60_000, h5: 5 * HOUR_MS, d7: 7 * DAY_MS });

const posNum = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const posInt = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : d; };
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const dayStart = (k) => Date.parse(`${k}T00:00:00Z`);

// Characters that break a one-line rendering or reorder what is shown: C0/C1 controls, the
// soft hyphen and Arabic letter mark, zero-width and bidirectional marks, line and paragraph
// separators, bidi embeddings/isolates, invisible operators, the BOM, interlinear marks.
const DISPLAY_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
const hex4 = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
const LABEL_MAX = 64;

/** A label for DISPLAY (status, TUI): one line, every control shown as a visible \uXXXX
 *  escape (never dropped, so `a\u202eb` and `ab` stay apart), bounded. A label cut to the
 *  bound keeps a short hash of the whole, so two long names with a common prefix stay
 *  distinct. */
export function cleanLabel(s) {
  const raw = String(s ?? '');
  const shown = raw.replace(DISPLAY_CONTROLS, hex4);
  if (shown.length <= LABEL_MAX) return shown;
  return `${shown.slice(0, LABEL_MAX - 8)}~${createHash('sha256').update(raw).digest('hex').slice(0, 7)}`;
}

// A bare audit field: what a label without spaces, quotes, `=` or controls looks like.
const BARE_FIELD = /^[A-Za-z0-9._@+:/-]+$/;
const AUDIT_FIELD_MAX = 256;

/** A label as one AUDIT field of the served line, unambiguous and reversible: bare when it
 *  is plain, else a JSON string with every display control escaped too (so a line separator
 *  or bidi mark cannot split or reorder the line). Never cut short below the bound; past it,
 *  the field keeps a hash of the whole so distinct identities never collapse. */
export function auditField(s) {
  const raw = String(s ?? '');
  if (raw && raw.length <= AUDIT_FIELD_MAX && BARE_FIELD.test(raw)) return raw;
  const kept = raw.length <= AUDIT_FIELD_MAX ? raw
    : `${raw.slice(0, AUDIT_FIELD_MAX)}~${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`;
  return JSON.stringify(kept).replace(DISPLAY_CONTROLS, hex4);
}

const AUDIT_VALUE = String.raw`("(?:[^"\\]|\\.)*"|[^\s"]+)`;
const SERVED_HEAD = new RegExp(String.raw`\[Maxpool\] served person=${AUDIT_VALUE} account=${AUDIT_VALUE} family=(\S+)`);
const readAuditField = (f) => {
  if (!f.startsWith('"')) return f;
  try { return JSON.parse(f); } catch { return null; }
};

/** routing.perPerson as the router reads it: every field present and valid. A missing or
 *  malformed value takes the default (the same tolerance as the scheduler knobs). */
export function sanitizePerPersonConfig(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const room = r.room && typeof r.room === 'object' && !Array.isArray(r.room) ? r.room : {};
  const families = Array.isArray(r.families)
    ? [...new Set(r.families.map(f => String(f).toLowerCase()).filter(f => PER_PERSON_FAMILIES.includes(f)))]
    : [...PER_PERSON_FAMILIES];
  return {
    enabled: r.enabled !== false,
    retentionDays: posNum(r.retentionDays, PER_PERSON_DEFAULTS.retentionDays),
    resizeHours: posNum(r.resizeHours, PER_PERSON_DEFAULTS.resizeHours),
    room: {
      inFlight: posInt(room.inFlight, PER_PERSON_DEFAULTS.room.inFlight),
      reserveInFlight: posInt(room.reserveInFlight, PER_PERSON_DEFAULTS.room.reserveInFlight),
    },
    returnHome: r.returnHome !== false,
    families,
    // The sharing policy (src/account-sharing.js); null = none set, the earlier behaviour.
    policy: sharingPolicyOf(r),
  };
}

/** The switch as a block sets it: off only on a literal `enabled: false`. */
export const perPersonSwitchOf = (block) => sanitizePerPersonConfig(block).enabled;

/** routing.perPerson for the disk, or null when the disk block must stay exactly as it is.
 *  The switch is the ONE setting a running pool edits in memory (the TUI key); every other
 *  setting is hand-edited on disk and reaches memory through the sync. So a save carries
 *  a toggle only when memory's explicit switch differs from `applied`, the value memory
 *  last took from the disk (boot, a sync, a committed toggle). It is then merged, alone,
 *  into the disk's CURRENT block: a hand edit the pool has not synced yet is kept, never
 *  replaced by the stale in-memory copy. */
export function perPersonForDisk(disk, memory, applied) {
  const enabled = memory && typeof memory === 'object' ? memory.enabled : undefined;
  if (typeof enabled !== 'boolean' || enabled === applied) return null;
  const base = disk && typeof disk === 'object' && !Array.isArray(disk) ? disk : {};
  return { ...base, enabled };
}

/** routing for the disk from a TUI save: the pin (mode, preferred account) from memory as
 *  before, and routing.perPerson from the DISK, with a toggle merged in when this save
 *  carries one. The key is written only when the disk has it. routing.limits (adaptive
 *  per-account limits, its 'off' switch included) is hand-edited on disk only and is kept
 *  exactly as the disk has it: a save never drops or rewrites it. */
export function routingForDisk(diskRouting, memoryRouting, appliedSwitch) {
  const disk = diskRouting && typeof diskRouting === 'object' ? diskRouting : {};
  const current = disk.perPerson;
  const block = perPersonForDisk(current, memoryRouting?.perPerson, appliedSwitch) ?? current;
  const pin = memoryRouting?.mode === 'preferred' ? memoryRouting?.pinExpiresAt : undefined;
  return {
    mode: memoryRouting?.mode || 'automatic',
    preferredAccount: memoryRouting?.preferredAccount || null,
    ...(pin != null ? { pinExpiresAt: pin } : {}),
    ...(block !== undefined ? { perPerson: block } : {}),
    ...(disk.limits !== undefined ? { limits: disk.limits } : {}),
  };
}

/**
 * The terminal's save, applied to the config just read from disk (run inside the config
 * lock). One save changes exactly one thing:
 *  - a settings change (`settings`) writes only the settings its action names, and leaves
 *    routing alone;
 *  - any other save carries routing (the pin and the per-person switch), which is how an
 *    account edit that clears or retargets a pin reaches the disk;
 *  - an account edit (`accountChange`) is applied on top of either.
 * Returns the committed per-person block when this save carries a toggle, else null —
 * hand it to adoptCommittedSwitch once the write resolved.
 */
/** The routing step of a terminal save: the pin and the per-person switch as memory has
 *  them (the switch only when this save carries a toggle). Returns the committed block
 *  for such a toggle, else null. */
export function routingToDisk(diskConfig, memConfig, switchState) {
  const committed = perPersonForDisk(diskConfig.routing?.perPerson, memConfig.routing?.perPerson, switchState.applied);
  diskConfig.routing = routingForDisk(diskConfig.routing, memConfig.routing, switchState.applied);
  return committed;
}

export function applyTerminalSave(diskConfig, memConfig, switchState, { accountChange, settings } = {}) {
  let committed = null;
  if (settings) applySettingsChange(diskConfig, settings);
  else committed = routingToDisk(diskConfig, memConfig, switchState);
  const changed = accountChange ? applyTuiAccountChange(diskConfig, accountChange) : undefined;
  return { committed, changed };
}

/** routing for MEMORY from a disk sync: the disk's block, presence and absence alike (its
 *  removal is the default, on), so a hand edit applies within one sync. `switchState.applied`
 *  is the switch memory last took from the disk; while memory is ahead of it a TUI toggle is
 *  on its way to disk, and a snapshot read before that save committed must not flip the
 *  switch back — memory's own block is kept for this one sync. */
export function routingFromDisk(diskRouting, memoryRouting, switchState) {
  const onDisk = diskRouting && typeof diskRouting === 'object' ? diskRouting : {};
  const inFlight = perPersonSwitchOf(memoryRouting?.perPerson) !== switchState.applied;
  const block = inFlight ? memoryRouting?.perPerson : onDisk.perPerson;
  if (!inFlight) switchState.applied = perPersonSwitchOf(block);
  return {
    mode: onDisk.mode || 'automatic',
    preferredAccount: onDisk.preferredAccount || null,
    // The pin's end (design 6) rides with the pin: absent means a pin with no end, as before.
    ...(onDisk.pinExpiresAt != null ? { pinExpiresAt: onDisk.pinExpiresAt } : {}),
    ...(block !== undefined ? { perPerson: block } : {}),
    // routing.limits follows the disk, presence and absence alike (hand-edited only): the
    // 'off' switch and every bound apply within one sync and stay applied.
    ...(onDisk.limits !== undefined ? { limits: onDisk.limits } : {}),
  };
}

/** After a toggle's own save committed `committed`: memory takes that block exactly (the
 *  switch it asked for, every other setting as the disk has it now), unless a newer toggle
 *  was made meanwhile — that one's own save carries it. A toggle is not done until memory,
 *  disk and the router agree. */
export function adoptCommittedSwitch(memConfig, committed, switchState) {
  const pending = perPersonSwitchOf(memConfig.routing?.perPerson);
  switchState.applied = perPersonSwitchOf(committed);
  if (pending === switchState.applied) memConfig.routing = { ...(memConfig.routing || {}), perPerson: committed };
}

/** The provider family an account is routed in, or null when per-person routing never
 *  applies to it (Kimi, API-key relays of other providers). */
export function perPersonFamily(account) {
  if (!account) return null;
  if (account.provider === 'codex') return 'codex';
  if (account.type === 'oauth' || account.type === 'apikey') return 'anthropic';
  if (account.type === 'provider' && account.provider === 'zai') return 'zai';
  return null;
}

/** FIXED: how many of a family's accounts each person may hold. The shares never add up to
 *  more than the accounts there are: hand-assigned accounts count for their person, everyone
 *  without one gets one account, most used first, and the rest go by use (highest averages).
 *  With more people than accounts the last in that order get none (0). */
function fixedShares(rows, assignmentOf, uses) {
  const share = Object.fromEntries([...uses.keys()].map(p => [p, 0]));
  let free = 0;
  const holds = new Set();
  for (const a of rows) {
    const as = assignmentOf(a);
    if (as?.manual) { if (Object.hasOwn(share, as.person)) share[as.person]++; } else { free++; if (as) holds.add(as.person); }
  }
  const order = Object.keys(share).sort((a, b) => uses.get(b) - uses.get(a) || holds.has(b) - holds.has(a) || (a < b ? -1 : 1));
  for (const p of order) if (free > 0 && share[p] === 0) { share[p] = 1; free--; }
  const users = order.filter(p => uses.get(p) > 0);
  const claim = p => uses.get(p) / (share[p] + 1);
  for (; free > 0 && users.length; free--) share[users.reduce((m, p) => (claim(p) > claim(m) ? p : m))]++;
  return share;
}

/** [weekly tier, 5-hour band]: a candidate is "in a worse state" than another when either
 *  number is higher. */
export const rankWorse = (a, b) => a[0] > b[0] || a[1] > b[1];
const rankBefore = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);

/** SC 2 audit of one `[Maxpool] served ...` line. Only a NEW placement carries the
 *  decision snapshot that makes it auditable: `turn=new own_room=N free_room=N`, taken at
 *  selection. A new borrow while the person's own account or an unassigned one had room is
 *  a violation; a legacy pin (an old Mac's bare pin) is reported apart, never judged.
 *  The fixed fields come last, so a label with spaces or `=` cannot shift them. */
export function auditServedLine(line) {
  const text = String(line);
  const m = / placement=(\S+)(?: pin=(\S+))?(?: turn=(new|cont) own_room=(\d+) free_room=(\d+))?$/.exec(text);
  if (!m) return null;
  const [, placement, pin = 'direct', turn = null, ownRoom = null, freeRoom = null] = m;
  const legacy = pin === 'legacy-pin';
  const violation = !legacy && placement === 'borrowed' && turn === 'new'
    && (Number(ownRoom) > 0 || Number(freeRoom) > 0);
  // person and account: the head is read only when it parses whole up to `family=` (a
  // line from an older worker, which printed labels bare, may not; they stay null).
  const h = SERVED_HEAD.exec(text);
  const head = h && h.index + h[0].length === m.index ? h : null;
  const person = head ? readAuditField(head[1]) : null;
  const account = head ? readAuditField(head[2]) : null;
  return { person, account, family: head ? head[3] : null, placement, pin, turn, ownRoom: ownRoom == null ? null : Number(ownRoom), freeRoom: freeRoom == null ? null : Number(freeRoom), legacy, violation };
}

export class PerPersonRouter {
  /**
   * getConfig()            → raw routing.perPerson (read live, every call)
   * getAccountSettings(n)  → { assignedTo, exclusive } set by hand for account n, or null
   * getClientNames()       → Set of proxy.clients names (the only people)
   * getAccounts()          → the pool's account rows
   * seedUse()              → Map person → 7-day requests, used once when no family use exists yet
   * log(line)              → where the per-request line and the assignment lines go
   */
  constructor({ getConfig = () => undefined, getAccountSettings = () => null, getClientNames = () => new Set(),
    getAccounts = () => [], seedUse = () => new Map(), log = (l) => console.log(l) } = {}) {
    this.getConfig = getConfig;
    this.getAccountSettings = getAccountSettings;
    this.getClientNames = getClientNames;
    this.getAccounts = getAccounts;
    this.seedUse = seedUse;
    this.log = log;
    this.assignments = new Map();     // account name → { person, since, lastUse }
    this.use = new Map();             // person → { family → { 'YYYY-MM-DD': served requests } }
    this.targets = {};                // family → { person → accounts the person may hold }
    this.lastResizeAt = 0;
    this.sizedFor = null;             // the policy last applied ('pending': an account is still to be given back)
    this.lastSweepAt = 0;
    this.served = new Map();          // account name → Map(person → { lastAt, borrowedAt })
    // (person, conversation key) → { person, last, borrowedOn, returned }. The person is
    // stored beside the conversation: two people whose chats share a key never read each
    // other's last account or return allowance.
    this.conversations = new Map();
    this.keyPerson = new Map();       // conversation key → the person it last served
    // PROVISIONAL CLAIMS: account name → { person, n }. Taken atomically at acquire (n
    // leases of that person), committed at the first deliverable byte, released unserved.
    this.reservations = new Map();
    this.counters = {};               // 'YYYY-MM-DD' → counts (see _count)
    this.lastPruneAt = 0;
    this.active = new Map();          // account object → Map(person or caller label → in flight)
  }

  setSources(sources = {}) {
    for (const k of ['getConfig', 'getAccountSettings', 'getClientNames', 'getAccounts', 'seedUse', 'log']) {
      if (typeof sources[k] === 'function') this[k] = sources[k];
    }
  }

  config() { return sanitizePerPersonConfig(this.getConfig()); }

  /** The sharing policy in force: the configured one, or 'balance' while the switch is off;
   *  null when no policy is set (the earlier per-person behaviour, switch on or off). */
  policy(cfg = this.config()) {
    if (cfg.policy == null) return null;
    return cfg.enabled ? cfg.policy : 'balance';
  }

  // ── ACTIVE WORK (account sharing policy) ─────────────────────────────────────────
  // Who has requests in flight on each of this pool's accounts, from acquire to release
  // (not to the first byte: a request is someone's until it ends). A caller that is not a
  // person counts by its own label, so it is never mistaken for one.
  _who(caller) { return this.personOf(caller) ?? `\u0000${caller ?? ''}`; }

  /** A lease started on `account` for `caller`. Keyed by the account object itself, not
   *  its name: a renamed account keeps the work it already carries. Returns the handle
   *  leaveActive takes. */
  enterActive(account, caller) {
    if (!account) return null;
    const who = this._who(caller);
    const per = this.active.get(account) || new Map();
    per.set(who, (per.get(who) || 0) + 1);
    this.active.set(account, per);
    return { account, who, done: false };
  }

  /** That lease ended (idempotent). */
  leaveActive(h) {
    if (!h || h.done) return;
    h.done = true;
    const per = this.active.get(h.account);
    if (!per) return;
    const n = (per.get(h.who) || 0) - 1;
    if (n > 0) per.set(h.who, n); else per.delete(h.who);
    if (!per.size) this.active.delete(h.account);
  }

  /** Requests in flight on `account` for `person`. */
  activeCount(account, person) { return this.active.get(account)?.get(person) || 0; }

  /** How many others (people or unattributed callers) have requests in flight on `account`. */
  activeOthers(account, person) {
    const per = this.active.get(account);
    if (!per) return 0;
    let n = 0;
    for (const [who, c] of per) if (who !== person && c > 0) n++;
    return n;
  }

  needsNoOverlapPass(requestInfo = {}) {
    const cfg = this.config();
    return this.policy(cfg) === 'last-resort' && this.personOf(requestInfo.caller) != null;
  }

  /** A hand lock in force on `account`, else null: an assignment set in the terminal
   *  (`locked`), or any exclusive hand assignment once a sharing policy is chosen. It holds
   *  in every provider family, Kimi included, switch on or off. An older exclusive setting
   *  with no policy chosen keeps its earlier meaning (only while per-person routing is on). */
  lockOf(account) {
    const as = this.assignmentOf(account.name);
    if (!as?.manual) return null;
    if (as.locked) return as;
    return as.exclusive && this.config().policy != null ? as : null;
  }

  /** A hand lock keeps everyone but its person off the account, in every sharing policy and
   *  with none set. It applies at once, also to a lock reassigned while work runs on the
   *  account: a request in flight there finishes on it, a later turn of that conversation
   *  waits for its person's next account. */
  lockExcludes(account, requestInfo = {}, person = this.personOf(requestInfo.caller)) {
    const lock = this.lockOf(account);
    return Boolean(lock) && person !== lock.person;
  }

  /** HARD FILTER. Two different things keep a caller off an account:
   *  - a hand lock (assignedTo + exclusive): only its person, in every sharing policy and
   *    with none set, in every provider family, switch on or off;
   *  - the sharing policy: in `fixed` an account held by someone else; in `exclusive` (and
   *    the first, no-overlap pass of `last-resort`) an account someone else is working on.
   *  `static` answers what holds regardless of who is working right now (a linked pool's
   *  status poll must not hide a row because someone happens to be on it this second). */
  excludes(account, requestInfo = {}, { static: staticOnly = false } = {}) {
    if (!account || account.remote) return false;
    if (this.lockExcludes(account, requestInfo)) return true;
    const cfg = this.config();
    const policy = this.policy(cfg);
    if (policy == null) {
      // No policy chosen: the earlier rule, unchanged. An exclusive hand setting keeps
      // everyone else off while per-person routing is on for its family.
      if (!cfg.enabled || !this.familyEnabled(cfg, perPersonFamily(account))) return false;
      const as = this.assignmentOf(account.name);
      if (!as || !as.exclusive) return false;
      return !(this.personOf(requestInfo.caller) === as.person);
    }
    if (policy === 'balance') return false;
    const person = this.personOf(requestInfo.caller);
    // An account outside the per-person families (Kimi) has no shares, so `fixed` leaves it
    // to everyone; "never two people at once" holds on it like on any other.
    const family = perPersonFamily(account);
    if (person == null || (family == null ? policy === 'fixed' : !this.familyEnabled(cfg, family))) return false;
    if (policy === 'fixed') {
      const owner = this.routingOwnerOf(account.name);
      return owner != null && owner !== person;
    }
    if (staticOnly) return false;
    if (policy === 'exclusive' || requestInfo._ppNoOverlap) return this.activeOthers(account, person) > 0;
    return false;
  }

  /** The routing person for a caller, or null (unattributed: today's routing). */
  personOf(caller) {
    if (caller == null || caller === '' || UNATTRIBUTED_CALLERS.has(caller)) return null;
    let names;
    try { names = this.getClientNames(); } catch { names = null; }
    if (!names || !names.has(caller)) return null;
    return String(caller);
  }

  /** { cfg, person } when per-person routing applies to this request, else null. */
  context(requestInfo = {}) {
    const cfg = this.config();
    if (!cfg.enabled || cfg.policy === 'balance') return null;
    const person = this.personOf(requestInfo.caller);
    return person ? { cfg, person } : null;
  }

  familyEnabled(cfg, family) { return Boolean(family) && cfg.families.includes(family); }

  /** The assignment in force for account `name`: a hand-set `assignedTo` wins over learning. */
  assignmentOf(name) {
    let manual = null;
    try { manual = this.getAccountSettings(name); } catch { manual = null; }
    if (manual && typeof manual.assignedTo === 'string' && manual.assignedTo) {
      // EXACT identity (PP-2): a hand-set owner that names no client exactly (a typo, a
      // case variant, a removed client) is UNRESOLVED. It stays the row's owner, so an
      // exclusive row stays off for everyone until the name is corrected (never shared,
      // never matched case-insensitively); the status and the log say so.
      return { person: manual.assignedTo, exclusive: manual.exclusive === true, locked: manual.locked === true, manual: true, unresolved: !this._isClient(manual.assignedTo) };
    }
    const learned = this.assignments.get(name);
    return learned ? { person: learned.person, exclusive: false, manual: false, since: learned.since, lastUse: learned.lastUse } : null;
  }

  ownerOf(name) { return this.assignmentOf(name)?.person ?? null; }

  _isClient(name) {
    let names;
    try { names = this.getClientNames(); } catch { names = null; }
    return Boolean(names && names.has(name));
  }

  /** Hand-set owners that name no client exactly (PP-2): { account, assignedTo, exclusive,
   *  near } per row, `near` being a client whose name differs only in case (a hint, never
   *  applied). */
  unresolvedOwners() {
    let names;
    try { names = this.getClientNames(); } catch { names = null; }
    const clients = names ? [...names] : [];
    const out = [];
    for (const a of this.getAccounts()) {
      if (!a || a.remote) continue;
      const as = this.assignmentOf(a.name);
      if (!as?.manual || !as.unresolved) continue;
      const near = clients.find(c => c.toLowerCase() === as.person.toLowerCase()) ?? null;
      out.push({ account: a.name, assignedTo: as.person, exclusive: as.exclusive, near });
    }
    return out;
  }

  /** Validate the hand-set owners (boot and every config sync): log each unresolved one
   *  once, and once more when it is corrected. Returns the current list. */
  checkOwners() {
    const bad = this.unresolvedOwners();
    const key = (b) => `${b.account}\u0000${b.assignedTo}\u0000${b.exclusive}`;
    const now = new Map(bad.map(b => [key(b), b]));
    const before = this._unresolvedLogged || new Map();
    for (const [k, b] of now) {
      if (before.has(k)) continue;
      const hint = b.near != null ? ` (a client is named ${auditField(b.near)}; names must match exactly)` : ' (no client has this name)';
      const effect = b.exclusive ? 'the account stays off for everyone until it is corrected' : 'no client is its owner until it is corrected';
      this.log(`[Maxpool] per-person owner not found: account=${auditField(b.account)} assignedTo=${auditField(b.assignedTo)}${hint}; ${effect}`);
    }
    for (const [k, b] of before) {
      if (!now.has(k)) this.log(`[Maxpool] per-person owner resolved: account=${auditField(b.account)} no longer names an unknown client`);
    }
    this._unresolvedLogged = now;
    return bad;
  }

  /** This person's record of the conversation `key` (null: none, or another person's). */
  conversation(key, person) {
    return key && person != null ? this.conversations.get(convoKey(person, key)) || null : null;
  }

  /** The account this person's conversation was last served on. `fallback` (the pool's
   *  own per-key memory, kept as today) counts only when no OTHER person was the last to
   *  be served under this key: same system prompt and first message from two people is
   *  two conversations. */
  lastFor(person, key, fallback = null) {
    if (!key || person == null) return fallback;
    const rec = this.conversations.get(convoKey(person, key));
    if (rec?.last) return rec.last;
    const kp = this.personOfKey(key);
    return kp != null && kp !== person ? null : fallback;
  }

  /** The person last served under conversation key `key`, or null. */
  personOfKey(key) { return key ? this.keyPerson.get(keyHash(key)) ?? null : null; }

  _setConversation(person, key, value, hashed = false) {
    if (!key || person == null) return;
    const h = hashed ? key : keyHash(key);
    const ck = `${person}\u0000${h}`;
    this.conversations.delete(ck);
    this.conversations.set(ck, { ...value, person });
    while (this.conversations.size > CONVERSATIONS_MAX) this.conversations.delete(this.conversations.keys().next().value);
    this.keyPerson.delete(h);
    this.keyPerson.set(h, person);
    while (this.keyPerson.size > CONVERSATIONS_MAX) this.keyPerson.delete(this.keyPerson.keys().next().value);
  }

  /** The owner as ROUTING sees it: the assignment, else a pending provisional claim. */
  routingOwnerOf(name) { return this.ownerOf(name) ?? this.reservations.get(name)?.person ?? null; }

  /** Accounts of `family` held by `person`: this pool's own ENABLED rows (the inventory the
   *  re-size counts), assigned to them or provisionally claimed by them. A disabled row's
   *  hand-set assignment stays in config; it just holds no place while disabled. */
  _held(person, family) {
    const out = [];
    for (const a of this.getAccounts()) {
      if (a.remote || a.enabled === false || perPersonFamily(a) !== family) continue;
      const as = this.assignmentOf(a.name);
      if (as) { if (as.person === person) out.push({ name: a.name, ...as }); continue; }
      const r = this.reservations.get(a.name);
      if (r && r.person === person) out.push({ name: a.name, person, manual: false, provisional: true });
    }
    return out;
  }

  /** May `person` take one more unassigned account of `family`? Up to the target the last
   *  re-size gave them; a person without a target yet may hold one (at least one each). */
  canClaim(person, family) {
    const held = this._held(person, family).length;
    const target = this.targets[family]?.[person];
    // A share of 0 exists only under `fixed`; without a policy everyone may hold one.
    return target == null || (target === 0 && this.policy() == null) ? held === 0 : held < target;
  }

  /**
   * The per-person choice among the selection loop's own candidates. Returns
   * { account, kind, snapshot }: `account` is `best` itself when the base pick stands
   * (kind null). Null only without candidates.
   *   cands   [{ account, score, room, rank }] — same family and priority tier as `best`,
   *           past every hard gate, never soft-cooled for new placements
   *   last    name of the account that served this person's conversation last (or null)
   *   convo   this person's record of the conversation
   *   frozen  true for a thread that must never move (Codex)
   * The snapshot (new or continuing turn; own and unassigned accounts with room at this
   * selection) rides to the served line, so SC 2 can be audited from the log.
   */
  choose({ person, cfg, cands, best, last = null, convo = null, frozen = false }) {
    if (!best || !cands?.length) return null;
    const policy = this.policy(cfg);
    if (policy === 'balance') return { account: best, kind: null, snapshot: null };
    if (isDynamicPolicy(policy)) return this._chooseDynamic({ person, cands, best, last, frozen });
    const owner = c => this.routingOwnerOf(c.account.name);
    const own = cands.filter(c => owner(c) === person);
    const free = cands.filter(c => owner(c) == null);
    const freeRoom = free.filter(c => c.room);
    // "Not in a worse state" compares home against unassigned accounts that HAVE room: a
    // full unassigned row is no alternative, so its better rank must not shut home out.
    const freeBest = freeRoom.length ? freeRoom.reduce((m, c) => (rankBefore(c.rank, m.rank) < 0 ? c : m)) : null;
    const roomy = c => c.room && !(freeBest && rankWorse(c.rank, freeBest.rank));
    const ownRoom = own.filter(roomy);
    const others = cands.filter(c => { const o = owner(c); return o != null && o !== person; });
    const othersRoom = others.filter(c => c.room);
    const pickIn = list => list.find(c => c.account === best) || list.reduce((m, c) => (c.score < m.score ? c : m));
    const snapshot = { turn: last ? 'cont' : 'new', ownRoom: ownRoom.length, freeRoom: freeRoom.length };
    const out = (c, kind) => ({ account: c.account, kind, snapshot });
    const keep = { account: best, kind: null, snapshot };

    if (last) {
      if (frozen) return keep;
      const lastOwner = this.ownerOf(last);
      if (lastOwner != null && lastOwner !== person) {
        // BORROWED CHAT, resolved before any new-chat ordering. Home once, at the first
        // turn home has room (owner-approved cost: one cache re-write), even while the
        // borrowed copy is warm.
        if (cfg.returnHome && !convo?.returned && ownRoom.length) return out(pickIn(ownRoom), 'return-home');
        const lastCand = cands.find(c => c.account.name === last);
        if (lastCand) {
          // The borrowed account is still eligible. With the return off or spent, the chat
          // is never moved home for preference, and never hops to a third person's
          // account: it stays on its ONE borrowed account unless the base pick (today's
          // routing) already chose an account that is not another person's.
          if (best.name === last) return keep;
          const bestOwner = this.routingOwnerOf(best.name);
          if (bestOwner != null && bestOwner !== person) return out(lastCand, 'borrowed');
          return keep;
        }
        // The borrowed account is gone (a hard limit): the order below decides where it lands.
      } else if (best.name === last) {
        // Its own (or an unassigned) account: never moved for preference.
        return keep;
      }
    }
    // New chat, or a chat the loop moves anyway: own with room, else unassigned with room,
    // else another person's with room; only then the no-room fallbacks (hard gates stay).
    if (ownRoom.length) return out(pickIn(ownRoom), 'own');
    if (freeRoom.length) return out(pickIn(freeRoom), 'unassigned');
    if (othersRoom.length) return out(pickIn(othersRoom), 'borrowed');
    if (own.length) return out(pickIn(own), 'own');
    if (free.length) return out(pickIn(free), 'unassigned');
    return out(pickIn(others.length ? others : cands), 'borrowed');
  }

  /** EXCLUSIVE / LAST RESORT: accounts move between people on demand. In order: the
   *  conversation's own account while nobody else is on it; an account already serving only
   *  this person, with room; an idle account (this person's last one first, then one nobody
   *  has used, then any); this person's accounts past the soft room; and only then (last
   *  resort; never reached in exclusive, whose hard filter removed them) an account
   *  serving someone else, one this person already shares first, then the least loaded. */
  _chooseDynamic({ person, cands, best, last, frozen }) {
    const others = c => this.activeOthers(c.account, person) > 0;
    const mine = c => this.activeCount(c.account, person) > 0;
    const prefOf = c => this.assignments.get(c.account.name)?.person ?? null;
    const clean = cands.filter(c => !others(c));
    const snapshot = {
      turn: last ? 'cont' : 'new',
      ownRoom: clean.filter(c => c.room && mine(c)).length,
      freeRoom: clean.filter(c => c.room && !mine(c)).length,
    };
    const pickIn = list => list.find(c => c.account === best) || list.reduce((m, c) => (c.score < m.score ? c : m));
    const out = (c, kind) => ({ account: c.account, kind, snapshot });
    if (last) {
      const lc = (frozen ? cands : clean).find(c => c.account.name === last && (c.room || frozen));
      if (lc) return out(lc, others(lc) ? 'shared' : 'own');
    }
    const tiers = [
      [clean.filter(c => c.room && mine(c)), 'own'],
      [clean.filter(c => c.room && !mine(c) && prefOf(c) === person), 'own'],
      [clean.filter(c => c.room && !mine(c) && prefOf(c) == null), 'handoff'],
      [clean.filter(c => c.room && !mine(c)), 'handoff'],
      [clean.filter(mine), 'own'],
      [clean, 'handoff'],
    ];
    for (const [list, kind] of tiers) if (list.length) return out(pickIn(list), kind);
    const shared = cands.filter(c => c.room);
    const already = shared.filter(mine);
    if (already.length) return out(pickIn(already), 'shared');
    if (shared.length) return out(pickIn(shared), 'shared');
    return out(pickIn(cands), 'shared');
  }

  /** PROVISIONAL placement, at acquire. An unassigned account the person may claim is
   *  reserved for them atomically (acquire is synchronous), so a concurrent pick by
   *  someone else sees it as theirs; nothing is committed yet: no assignment, no last
   *  use, no return spent, no count. Returns the pending record for commit/discard. */
  provisional({ person, account, family, key, choice = null, category = 'direct', snapshot = null, countTokens = false }) {
    const name = account.name;
    const as = this.assignmentOf(name);
    let kind;
    let reserved = false;
    const policy = this.policy();
    if (isDynamicPolicy(policy)) {
      // No claims and no daily shares: the account is this person's while they use it.
      kind = this.activeOthers(account, person) > 0 ? 'shared'
        : (this.activeCount(account, person) > 0 || as?.person === person ? 'own' : 'handoff');
      return { person, family, account: name, key: key || null, choice, category, snapshot, countTokens: Boolean(countTokens), kind, reserved, done: false, dynamic: true };
    }
    if (as) {
      kind = as.person === person ? (choice === 'return-home' ? 'return-home' : 'own') : 'borrowed';
    } else {
      const r = this.reservations.get(name);
      if (r) {
        if (r.person === person) { reserved = true; kind = 'claimed'; } else kind = 'borrowed';
      } else if (this.canClaim(person, family)) {
        reserved = true; kind = 'claimed';
      } else kind = 'unassigned';
      if (reserved) {
        const cur = r || { person, n: 0 };
        cur.n++;
        this.reservations.set(name, cur);
      }
    }
    return { person, family, account: name, key: key || null, choice, category, snapshot, countTokens: Boolean(countTokens), kind, reserved, done: false };
  }

  _unreserve(name) {
    const r = this.reservations.get(name);
    if (!r) return;
    if (--r.n <= 0) this.reservations.delete(name);
  }

  /** A pending placement whose attempt never delivered an answer (refused, failed before
   *  its first byte, client gone): only its own reservation goes; a concurrent lease of
   *  the same person on the same account keeps its own share. */
  discard(p) {
    if (!p || p.done) return;
    p.done = true;
    if (p.reserved) this._unreserve(p.account);
  }

  /** COMMIT at the first deliverable byte of THIS attempt's answer: the claim, last use,
   *  the conversation's borrow and its one return home. Only the account that actually
   *  served the answer gets them. A forwarded count_tokens books the service but never
   *  touches the conversation. Returns the placement the served line prints. */
  commit(p, now = Date.now()) {
    if (!p || p.done) return null;
    p.done = true;
    const name = p.account;
    if (p.reserved) this._unreserve(name);
    let as = this.assignmentOf(name);
    let kind;
    if (p.dynamic) {
      kind = p.kind;
      // The last person to use it alone is its preference (never a reservation).
      if (kind !== 'shared' && !as?.manual) this.assignments.set(name, { person: p.person, since: as?.person === p.person ? (as.since ?? now) : now, lastUse: now });
    } else if (!as) {
      if (p.reserved) {
        this.assignments.set(name, { person: p.person, since: now, lastUse: now });
        this.log(`[Maxpool] assigned account=${cleanLabel(name)} to person=${cleanLabel(p.person)} (${p.family})`);
        as = this.assignmentOf(name);
        kind = 'claimed';
      } else kind = 'unassigned';
    } else if (as.person === p.person) {
      // A count_tokens call is not the chat's turn: it never spends (or counts) the return.
      kind = p.choice === 'return-home' && !p.countTokens ? 'return-home' : 'own';
    } else kind = 'borrowed';
    if (p.key && !p.countTokens) {
      const rec = this.conversation(p.key, p.person);
      const next = { last: name, borrowedOn: rec?.borrowedOn ?? null, returned: Boolean(rec?.returned) };
      if (kind === 'return-home') { next.returned = true; next.borrowedOn = null; } else if (kind === 'borrowed') next.borrowedOn = name;
      else next.borrowedOn = null;
      this._setConversation(p.person, p.key, next);
    }
    return { person: p.person, family: p.family, kind, category: p.category, account: name, snapshot: p.snapshot, dynamic: Boolean(p.dynamic) };
  }

  _count(now, field, n = 1) {
    const k = dayKey(now);
    const c = this.counters[k] ||= { served: 0, borrowed: 0, returnHome: 0, legacyPin: 0, legacyPinBorrowed: 0, explicitPinBorrowed: 0, negotiated: 0 };
    c[field] = (c[field] || 0) + n;
  }

  /** One served request (first real byte). Always logged for a named caller, ON or OFF:
   *  person label, account, placement. Never prompt text or a session id. */
  noteServed({ caller, account, info = null, now = Date.now() }) {
    if (caller == null || !account) return;
    const family = perPersonFamily(account);
    const person = this.personOf(caller);
    const placement = info && info.account === account.name ? info.kind
      : (person ? (this.config().enabled ? 'unrouted' : 'off') : 'unattributed');
    const pin = info?.category && info.category !== 'direct' ? ` pin=${info.category}` : '';
    const snap = info && info.account === account.name && info.snapshot ? info.snapshot : null;
    const decision = snap ? ` turn=${snap.turn} own_room=${snap.ownRoom} free_room=${snap.freeRoom}` : '';
    this.log(`[Maxpool] served person=${auditField(caller)} account=${auditField(account.name)} family=${family || 'other'} placement=${placement}${pin}${decision}`);
    if (!person || !family || account.remote) return;
    // The owner's own use keeps a learned assignment alive, switch on or off: an owner who
    // uses the account daily while the switch is off must not lose it on re-enable.
    const learned = this.assignments.get(account.name);
    if (learned && learned.person === person && !(learned.lastUse > now)) learned.lastUse = now;
    // History is pruned on its own clock, whether or not placement runs (switch off).
    this.prune(now);
    // Use per person and family, for the daily re-size.
    const fams = this.use.get(person) || {};
    const days = fams[family] ||= {};
    const dk = dayKey(now);
    days[dk] = (days[dk] || 0) + 1;
    this.use.set(person, fams);
    // Who an account served, for the distinct-people counts and "Used by".
    const owner = this.ownerOf(account.name);
    // Under a sharing policy that moves accounts on demand, "borrowed" means it ran beside
    // someone else's work; a handoff of an idle account is not borrowing.
    const borrowed = info?.dynamic && info.account === account.name ? info.kind === 'shared' : (owner != null && owner !== person);
    const per = this.served.get(account.name) || new Map();
    const prev = per.get(person) || {};
    per.set(person, { lastAt: now, borrowedAt: borrowed ? now : (prev.borrowedAt ?? null) });
    this.served.set(account.name, per);
    this._count(now, 'served');
    if (info?.category === 'legacy-pin') {
      this._count(now, 'legacyPin');
      if (borrowed) this._count(now, 'legacyPinBorrowed');
    } else if (borrowed) {
      if (info?.category === 'explicit-pin') this._count(now, 'explicitPinBorrowed');
      else this._count(now, 'borrowed');
    }
    if (info?.category === 'negotiated') this._count(now, 'negotiated');
    if (info?.kind === 'return-home' && info.account === account.name) this._count(now, 'returnHome');
  }

  /** Bounded history (who an account served, daily use, daily counters): pruned at most
   *  once a minute, independent of placement, so it stays bounded with the switch off. */
  prune(now = Date.now(), names = null) {
    if (!names && now - this.lastPruneAt < SWEEP_EVERY_MS && now >= this.lastPruneAt) return;
    this.lastPruneAt = now;
    for (const [name, per] of [...this.served]) {
      if (names && !names.has(name)) { this.served.delete(name); continue; }
      for (const [p, s] of [...per]) if (now - s.lastAt > SERVED_WINDOWS.d7) per.delete(p);
      if (!per.size) this.served.delete(name);
    }
    for (const fams of this.use.values()) {
      for (const days of Object.values(fams)) {
        for (const k of Object.keys(days)) if (now - dayStart(k) > 35 * DAY_MS) delete days[k];
      }
    }
    for (const k of Object.keys(this.counters)) if (now - dayStart(k) > 8 * DAY_MS) delete this.counters[k];
  }

  /** Lapse, removed accounts and the daily re-size. Cheap, at most once a minute. */
  maintain(now = Date.now(), cfg = this.config()) {
    const policy = this.policy(cfg);
    // A policy just chosen applies now. Under the on-demand policies an account only remembers
    // its last user; `fixed` would read that as ownership, so it re-sizes at once.
    const switched = policy != null && policy !== this.sizedFor && this.sizedFor !== 'pending';
    if (!switched && now - this.lastSweepAt < SWEEP_EVERY_MS && now >= this.lastSweepAt) return;
    this.lastSweepAt = now;
    const rows = this.getAccounts().filter(a => !a.remote);
    const names = new Set(rows.map(a => a.name));
    const retentionMs = cfg.retentionDays * DAY_MS;
    const busy = new Set();
    for (const a of rows) if ((a.inFlight || 0) > 0) busy.add(a.name);
    const withPolicy = policy != null;
    for (const [name, as] of [...this.assignments]) {
      // Under a policy an account in use is never lapsed now; with no policy the earlier rule stands.
      if (withPolicy && busy.has(name)) continue;
      if (!names.has(name)) {
        this.assignments.delete(name);
        this.log(`[Maxpool] assignment dropped: account=${cleanLabel(name)} is no longer in the pool`);
      } else if (now - as.lastUse > retentionMs) {
        // LAPSE: the person has not used it for the retention window. It becomes
        // unassigned; a request in flight on it is untouched.
        this.assignments.delete(name);
        this.log(`[Maxpool] assignment lapsed: account=${cleanLabel(name)} person=${cleanLabel(as.person)} (unused ${cfg.retentionDays}d)`);
      }
    }
    this.prune(now, names);
    // Daily shares exist only without a policy (the earlier behaviour) and in `fixed`.
    const due = now - this.lastResizeAt >= cfg.resizeHours * HOUR_MS || now < this.lastResizeAt;
    if ((policy == null && due) || (policy === 'fixed' && (due || this.sizedFor !== 'fixed'))) {
      const done = this.resize(now, cfg, rows);
      this.lastResizeAt = now;
      // An account in use could not be given back: the next sweep tries again, not tomorrow's.
      if (policy === 'fixed' && !done) { this.sizedFor = 'pending'; this.lastSweepAt = now; return; }
    }
    this.sizedFor = policy;
  }

  /** FIXED was chosen and its shares are not in place yet (nobody has asked for an account
   *  since, or one is still in use): size them now. Asked when a request ends and when a
   *  waiting request looks for a route, so a waiter never needs someone else's new request. */
  settle(now = Date.now()) {
    if (this.sizedFor === 'fixed') return;
    const cfg = this.config();
    if (this.policy(cfg) !== 'fixed') return;
    this.lastSweepAt = 0;
    this.maintain(now, cfg);
  }

  _use7d(person, family, now) {
    const days = this.use.get(person)?.[family];
    if (!days) return 0;
    let n = 0;
    for (const [k, v] of Object.entries(days)) {
      const t = dayStart(k);
      if (t <= now && now - t < 7 * DAY_MS) n += Number(v) || 0;
    }
    return n;
  }

  /** DAILY RE-SIZE: each person's share of the family's last-7-day use sets how many of its
   *  accounts they may hold (at least one). A holder above it gives back its least recently
   *  used learned accounts; a person with use and nothing held gets one freed when nothing
   *  is unassigned. Hand-set assignments are never moved. A surge between two re-sizes
   *  borrows or uses an unassigned account without claiming it; the hold does not grow. */
  resize(now = Date.now(), cfg = this.config(), rows = this.getAccounts().filter(a => !a.remote)) {
    // An account with requests running on it is not moved now, whoever asks for one.
    const busy = new Set(rows.filter(a => (a.inFlight || 0) > 0).map(a => a.name));
    const withPolicy = this.policy(cfg) != null;   // with no policy the earlier re-size, unchanged
    let done = true;                               // false: an account in use is still to be given back
    for (const family of cfg.families) {
      const famRows = rows.filter(a => perPersonFamily(a) === family && a.enabled !== false);
      const n = famRows.length;
      const uses = new Map();
      for (const p of this.use.keys()) {
        if (!this.personOf(p)) continue;
        const u = this._use7d(p, family, now);
        if (u > 0) uses.set(p, u);
      }
      if (!uses.size) {
        let seed;
        try { seed = this.seedUse(); } catch { seed = null; }
        for (const [p, u] of seed || []) if (this.personOf(p) && Number(u) > 0) uses.set(p, Number(u));
      }
      // Under `fixed` everyone on the roster has a share, with or without served use: a new
      // teammate, or someone who never got an account in this family, must not be locked out.
      // With no policy the shares come from served use alone, as before.
      let roster = null;
      if (this.policy(cfg) === 'fixed') {
        try { roster = new Set([...this.getClientNames()]); } catch { /* An unreadable roster is not an empty one. */ }
        if (!roster) continue;
        for (const p of roster) if (this.personOf(p) && !uses.has(p)) uses.set(p, 0);
      }
      const holders = new Map();
      for (const a of famRows) {
        const as = this.assignmentOf(a.name);
        if (!as) continue;
        const list = holders.get(as.person) || [];
        list.push({ name: a.name, ...as, lastUse: as.lastUse ?? Infinity });
        holders.set(as.person, list);
      }
      const persons = roster ? new Set(uses.keys()) : new Set([...uses.keys(), ...holders.keys()]);
      const total = [...uses.values()].reduce((s, v) => s + v, 0);
      const targets = {};
      if (roster) Object.assign(targets, fixedShares(famRows, a => this.assignmentOf(a.name), uses));
      else for (const p of persons) targets[p] = Math.max(1, total > 0 && n > 0 ? Math.round(n * (uses.get(p) || 0) / total) : 1);
      const release = (p, x) => {
        this.assignments.delete(x.name);
        this.log(`[Maxpool] assignment released: account=${cleanLabel(x.name)} person=${cleanLabel(p)} (re-size, target ${targets[p] ?? 0})`);
      };
      for (const [p, list] of holders) {
        const gone = roster && !roster.has(p);
        const learned = list.filter(x => !x.manual).sort((a, b) => a.lastUse - b.lastUse);
        let surplus = gone ? list.length : list.length - (targets[p] ?? 1);
        while (surplus > 0 && learned.length) {
          // An account with work on it is not moved now; it gives back at the next re-size.
          const x = learned.shift();
          if (withPolicy && busy.has(x.name)) { done = false; continue; }
          release(p, x); surplus--;
        }
      }
      // Fixed shares add up to the accounts there are, so the step above freed one for everyone
      // who is owed one. Taking another would only move the shortage to someone else.
      if (roster) { this.targets[family] = targets; continue; }
      // At least one each: a person with use and no account, when nothing is unassigned.
      const assignedCount = () => famRows.filter(a => this.assignmentOf(a.name)).length;
      for (const p of uses.keys()) {
        if (this._held(p, family).length) continue;
        if (assignedCount() < n) continue;
        let donor = null;
        for (const q of persons) {
          if (q === p) continue;
          const accounts = this._held(q, family);
          const held = accounts.filter(x => !x.manual && !x.provisional && !(withPolicy && busy.has(x.name)));
          if (accounts.length < 2 || !held.length) continue;
          const surplus = accounts.length - (targets[q] ?? 1);
          if (!donor || surplus > donor.surplus) donor = { q, held, surplus };
        }
        if (!donor) continue;
        const x = donor.held.map(h => ({ ...h, lastUse: this.assignments.get(h.name)?.lastUse ?? 0 })).sort((a, b) => a.lastUse - b.lastUse)[0];
        release(donor.q, x);
      }
      this.targets[family] = targets;
    }
    return done;
  }

  /** Per-account status block (cloud rows): who it belongs to, who it served lately. */
  accountStatus(account, now = Date.now()) {
    const policy = this.policy();
    const learned = this.assignmentOf(account.name);
    // Under a policy that moves accounts on demand a learned assignment is only the last
    // person to use it, never an owner: "Assigned to" shows hand-set assignments alone.
    const as = policy != null && policy !== 'fixed' && !learned?.manual ? null : learned;
    const per = this.served.get(account.name);
    const people = { m10: 0, h5: 0, d7: 0 };
    const usedBy = [];
    if (per) {
      for (const [p, s] of per) {
        for (const [w, ms] of Object.entries(SERVED_WINDOWS)) if (now - s.lastAt <= ms) people[w]++;
        if (now - s.lastAt <= SERVED_WINDOWS.m10) {
          usedBy.push({ person: cleanLabel(p), borrowed: as ? as.person !== p : Boolean(s.borrowedAt && now - s.borrowedAt <= SERVED_WINDOWS.m10) });
        }
      }
    }
    usedBy.sort((a, b) => Number(a.borrowed) - Number(b.borrowed) || a.person.localeCompare(b.person));
    return {
      family: perPersonFamily(account),
      assignedTo: as ? cleanLabel(as.person) : null,
      ownerUnresolved: Boolean(as?.unresolved),
      exclusive: Boolean(as?.exclusive),
      // What routing enforces for this row now (TUI-07). A hand assignment is a lock in every
      // policy and with none set; an older hand-set exclusive row (pre-policy) counts only
      // while per-person routing is on for its family.
      exclusiveEffective: Boolean(this.lockOf(account)) || (policy == null && Boolean(as?.exclusive) && this.config().enabled && this.familyEnabled(this.config(), perPersonFamily(account))),
      lastPerson: !as && learned ? cleanLabel(learned.person) : null,
      setByHand: Boolean(as?.manual),
      since: as?.since ? new Date(as.since).toISOString() : null,
      lastUse: as?.lastUse && Number.isFinite(as.lastUse) ? new Date(as.lastUse).toISOString() : null,
      usedBy,
      people,
    };
  }

  /** Pool-wide status block. */
  summary(now = Date.now()) {
    const cfg = this.config();
    const d7 = { served: 0, borrowed: 0, returnHome: 0, legacyPin: 0, legacyPinBorrowed: 0, explicitPinBorrowed: 0, negotiated: 0 };
    for (const [k, c] of Object.entries(this.counters)) {
      const t = dayStart(k);
      if (t > now || now - t >= 7 * DAY_MS) continue;
      for (const f of Object.keys(d7)) d7[f] += Number(c[f]) || 0;
    }
    return {
      enabled: cfg.enabled,
      policy: this.policy(cfg),
      settings: cfg,
      lastResizeAt: this.lastResizeAt ? new Date(this.lastResizeAt).toISOString() : null,
      targets: this.targets,
      unresolvedOwners: this.unresolvedOwners().map(b => ({ account: cleanLabel(b.account), assignedTo: cleanLabel(b.assignedTo), exclusive: b.exclusive, near: b.near == null ? null : cleanLabel(b.near) })),
      today: { ...d7, ...Object.fromEntries(Object.keys(d7).map(f => [f, Number(this.counters[dayKey(now)]?.[f]) || 0])) },
      last7d: d7,
    };
  }

  exportState() {
    return {
      v: 1,
      assignments: Object.fromEntries(this.assignments),
      use: Object.fromEntries(this.use),
      targets: this.targets,
      lastResizeAt: this.lastResizeAt,
      sizedFor: this.sizedFor,
      served: Object.fromEntries([...this.served].map(([n, per]) => [n, Object.fromEntries(per)])),
      conversations: [...this.conversations].slice(-CONVERSATIONS_MAX),
      counters: this.counters,
    };
  }

  /** Restore persisted assignments and last use (boot and takeover). Anything malformed is
   *  skipped: an unreadable state means relearning, never a crash. Accounts that left the
   *  pool are dropped by the next sweep (providers load after this runs at boot). */
  restoreState(saved) {
    if (!saved || typeof saved !== 'object' || saved.v !== 1) return false;
    const finite = v => Number.isFinite(Number(v)) ? Number(v) : null;
    const obj = v => v && typeof v === 'object' && !Array.isArray(v);
    this.assignments = new Map();
    for (const [name, as] of Object.entries(obj(saved.assignments) ? saved.assignments : {})) {
      if (!as || typeof as.person !== 'string' || !as.person) continue;
      const lastUse = validTs(as.lastUse);
      if (lastUse == null) continue;
      this.assignments.set(name, { person: as.person, since: validTs(as.since) ?? lastUse, lastUse });
    }
    this.use = new Map();
    for (const [p, fams] of Object.entries(saved.use || {})) {
      if (!fams || typeof fams !== 'object') continue;
      const clean = {};
      for (const [f, days] of Object.entries(fams)) {
        if (!PER_PERSON_FAMILIES.includes(f) || !days || typeof days !== 'object') continue;
        clean[f] = {};
        for (const [k, v] of Object.entries(days)) if (/^\d{4}-\d{2}-\d{2}$/.test(k) && validTs(dayStart(k)) != null && finite(v) != null) clean[f][k] = Number(v);
      }
      this.use.set(p, clean);
    }
    this.targets = {};
    for (const [f, t] of Object.entries(saved.targets || {})) {
      if (!PER_PERSON_FAMILIES.includes(f) || !t || typeof t !== 'object') continue;
      this.targets[f] = Object.fromEntries(Object.entries(t).filter(([, v]) => finite(v) != null && Number(v) >= 0).map(([p, v]) => [p, Math.floor(Number(v))]));
    }
    this.lastResizeAt = validTs(saved.lastResizeAt) ?? 0;
    this.sizedFor = typeof saved.sizedFor === 'string' ? saved.sizedFor : null;
    this.served = new Map();
    for (const [n, per] of Object.entries(obj(saved.served) ? saved.served : {})) {
      if (!obj(per)) continue;
      const m = new Map();
      for (const [p, s] of Object.entries(per)) if (s && validTs(s.lastAt) != null) m.set(p, { lastAt: validTs(s.lastAt), borrowedAt: validTs(s.borrowedAt) });
      if (m.size) this.served.set(n, m);
    }
    this.conversations = new Map();
    this.keyPerson = new Map();
    this.reservations = new Map();
    if (Array.isArray(saved.conversations)) {
      for (const e of saved.conversations.slice(-CONVERSATIONS_MAX)) {
        if (!Array.isArray(e) || typeof e[0] !== 'string' || !obj(e[1])) continue;
        const r = e[1];
        const sep = e[0].indexOf('\u0000');
        // Only person-stamped records (this version's shape); an older record has no person
        // and is relearned at the conversation's next turn.
        if (typeof r.person !== 'string' || !r.person || sep < 0 || e[0].slice(0, sep) !== r.person) continue;
        this._setConversation(r.person, e[0].slice(sep + 1), {
          last: typeof r.last === 'string' ? r.last : null,
          borrowedOn: typeof r.borrowedOn === 'string' ? r.borrowedOn : null,
          returned: r.returned === true,
        }, true);
      }
    }
    this.counters = {};
    for (const [k, c] of Object.entries(saved.counters || {})) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && validTs(dayStart(k)) != null && obj(c)) this.counters[k] = { ...c };
    }
    this.lastSweepAt = 0;
    return true;
  }
}
