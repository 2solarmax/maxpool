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
// `local-codex`, a keyless caller and any name not in proxy.clients keep today's routing.
// OFF (routing.perPerson.enabled: false) is today's routing exactly: nothing here runs on
// the selection path, no key is namespaced, and only the per-request log line remains.

export const PER_PERSON_FAMILIES = Object.freeze(['anthropic', 'codex', 'zai']);
export const UNATTRIBUTED_CALLERS = new Set(['legacy-key', 'local-codex']);
export const PER_PERSON_DEFAULTS = Object.freeze({
  enabled: true,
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
const SERVED_WINDOWS = Object.freeze({ m10: 10 * 60_000, h5: 5 * HOUR_MS, d7: 7 * DAY_MS });

const posNum = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const posInt = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : d; };
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const dayStart = (k) => Date.parse(`${k}T00:00:00Z`);

/** Pool labels are printed in logs and the status: no control characters, bounded. */
export function cleanLabel(s) {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 64);
}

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
  };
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

/** [weekly tier, 5-hour band]: a candidate is "in a worse state" than another when either
 *  number is higher. */
export const rankWorse = (a, b) => a[0] > b[0] || a[1] > b[1];
const rankBefore = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);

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
    this.lastSweepAt = 0;
    this.served = new Map();          // account name → Map(person → { lastAt, borrowedAt })
    this.conversations = new Map();   // conversation key → { borrowedOn, returned }
    this.counters = {};               // 'YYYY-MM-DD' → counts (see _count)
  }

  setSources(sources = {}) {
    for (const k of ['getConfig', 'getAccountSettings', 'getClientNames', 'getAccounts', 'seedUse', 'log']) {
      if (typeof sources[k] === 'function') this[k] = sources[k];
    }
  }

  config() { return sanitizePerPersonConfig(this.getConfig()); }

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
    if (!cfg.enabled) return null;
    const person = this.personOf(requestInfo.caller);
    return person ? { cfg, person } : null;
  }

  familyEnabled(cfg, family) { return Boolean(family) && cfg.families.includes(family); }

  /** The assignment in force for account `name`: a hand-set `assignedTo` wins over learning. */
  assignmentOf(name) {
    let manual = null;
    try { manual = this.getAccountSettings(name); } catch { manual = null; }
    if (manual && typeof manual.assignedTo === 'string' && manual.assignedTo) {
      return { person: manual.assignedTo, exclusive: manual.exclusive === true, manual: true };
    }
    const learned = this.assignments.get(name);
    return learned ? { person: learned.person, exclusive: false, manual: false, since: learned.since, lastUse: learned.lastUse } : null;
  }

  ownerOf(name) { return this.assignmentOf(name)?.person ?? null; }

  /** HARD FILTER (SC 7): an exclusive account never serves anyone but its person. A keyless
   *  caller (a pool without proxy.clients has no people) is not restricted. */
  excludes(account, requestInfo = {}) {
    const caller = requestInfo.caller;
    if (caller == null || !account || account.remote) return false;
    const cfg = this.config();
    if (!cfg.enabled || !this.familyEnabled(cfg, perPersonFamily(account))) return false;
    const as = this.assignmentOf(account.name);
    return Boolean(as && as.exclusive && as.person !== caller);
  }

  conversation(key) { return key ? this.conversations.get(key) || null : null; }

  _setConversation(key, value) {
    if (!key) return;
    this.conversations.delete(key);
    this.conversations.set(key, value);
    while (this.conversations.size > CONVERSATIONS_MAX) this.conversations.delete(this.conversations.keys().next().value);
  }

  /** Accounts of `family` (this pool's own rows, enabled) held by `person`. */
  _held(person, family) {
    const out = [];
    for (const a of this.getAccounts()) {
      if (a.remote || perPersonFamily(a) !== family) continue;
      const as = this.assignmentOf(a.name);
      if (as && as.person === person) out.push({ name: a.name, ...as });
    }
    return out;
  }

  /** May `person` take one more unassigned account of `family`? Up to the target the last
   *  re-size gave them; a person without a target yet may hold one (at least one each). */
  canClaim(person, family) {
    const held = this._held(person, family).length;
    const target = this.targets[family]?.[person];
    return target == null ? held === 0 : held < target;
  }

  /**
   * The per-person choice among the selection loop's own candidates. Returns
   * { account, kind } to use instead of `best`, or null to keep `best`.
   *   cands   [{ account, score, room, rank }] — same family and priority tier as `best`,
   *           past every hard gate, never soft-cooled for new placements
   *   last    name of the account that served this conversation last (or null)
   *   convo   this conversation's borrow record
   *   frozen  true for a thread that must never move (Codex)
   */
  choose({ person, cfg, cands, best, last = null, convo = null, frozen = false }) {
    if (!best || !cands?.length) return null;
    const owner = c => this.ownerOf(c.account.name);
    const own = cands.filter(c => owner(c) === person);
    const free = cands.filter(c => owner(c) == null);
    const freeBest = free.length ? free.reduce((m, c) => (rankBefore(c.rank, m.rank) < 0 ? c : m)) : null;
    const roomy = c => c.room && !(freeBest && rankWorse(c.rank, freeBest.rank));
    const ownRoom = own.filter(roomy);
    const pickIn = list => list.find(c => c.account === best) || list.reduce((m, c) => (c.score < m.score ? c : m));

    if (last) {
      if (frozen) return null;
      const lastOwner = this.ownerOf(last);
      if (lastOwner != null && lastOwner !== person) {
        // BORROWED CHAT: home once, at the first turn home has room (owner-approved cost:
        // one cache re-write), even while the borrowed copy is warm. Otherwise it stays on
        // the ONE account it borrowed — never hops to a third person's account.
        if (cfg.returnHome && !convo?.returned && ownRoom.length) return { account: pickIn(ownRoom).account, kind: 'return-home' };
        const lastCand = cands.find(c => c.account.name === last);
        const bestOwner = this.ownerOf(best.name);
        if (best.name === last) return null;
        if (lastCand && bestOwner != null && bestOwner !== person) return { account: lastCand.account, kind: 'borrowed' };
      } else if (best.name === last) {
        // Its own (or an unassigned) account: never moved for preference.
        return null;
      }
      // The loop moves it anyway (a hard limit, a released hold, GLM scoring): the order
      // below decides where it lands.
    }
    if (ownRoom.length) return { account: pickIn(ownRoom).account, kind: 'own' };
    if (free.length) {
      const withRoom = free.filter(c => c.room);
      return { account: pickIn(withRoom.length ? withRoom : free).account, kind: 'unassigned' };
    }
    const others = cands.filter(c => { const o = owner(c); return o != null && o !== person; });
    const othersRoom = others.filter(c => c.room);
    if (othersRoom.length) return { account: pickIn(othersRoom).account, kind: 'borrowed' };
    if (own.length) return { account: pickIn(own).account, kind: 'own' };
    return { account: pickIn(others.length ? others : cands).account, kind: 'borrowed' };
  }

  /** Book an acquired lease: claims an unassigned account (atomic: acquire is synchronous),
   *  refreshes the owner's last use, records a borrow and the one return home. Returns the
   *  placement the served-request line prints. */
  noteAcquired({ person, account, family, key, choice = null, category = 'direct', now = Date.now() }) {
    const as = this.assignmentOf(account.name);
    let kind;
    if (as && as.person === person) {
      kind = choice === 'return-home' ? 'return-home' : 'own';
      if (!as.manual) {
        const learned = this.assignments.get(account.name);
        if (learned) learned.lastUse = now;
      }
    } else if (!as) {
      if (this.canClaim(person, family)) {
        this.assignments.set(account.name, { person, since: now, lastUse: now });
        this.log(`[Maxpool] assigned account=${cleanLabel(account.name)} to person=${cleanLabel(person)} (${family})`);
        kind = 'claimed';
      } else {
        kind = 'unassigned';
      }
    } else {
      kind = 'borrowed';
    }
    if (key) {
      const convo = this.conversation(key);
      if (kind === 'return-home') this._setConversation(key, { borrowedOn: convo?.borrowedOn ?? null, returned: true });
      else if (kind === 'borrowed') this._setConversation(key, { borrowedOn: account.name, returned: Boolean(convo?.returned) });
      else if (convo) this._setConversation(key, { ...convo, borrowedOn: null });
    }
    return { person, family, kind, category, account: account.name };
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
    const label = cleanLabel(caller);
    const family = perPersonFamily(account);
    const person = this.personOf(caller);
    const placement = info && info.account === account.name ? info.kind
      : (person ? (this.config().enabled ? 'unrouted' : 'off') : 'unattributed');
    const pin = info?.category && info.category !== 'direct' ? ` pin=${info.category}` : '';
    this.log(`[Maxpool] served person=${label} account=${cleanLabel(account.name)} family=${family || 'other'} placement=${placement}${pin}`);
    if (!person || !family || account.remote) return;
    // Use per person and family, for the daily re-size.
    const fams = this.use.get(person) || {};
    const days = fams[family] ||= {};
    const dk = dayKey(now);
    days[dk] = (days[dk] || 0) + 1;
    this.use.set(person, fams);
    // Who an account served, for the distinct-people counts and "Used by".
    const owner = this.ownerOf(account.name);
    const borrowed = owner != null && owner !== person;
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

  /** Lapse, removed accounts and the daily re-size. Cheap, at most once a minute. */
  maintain(now = Date.now(), cfg = this.config()) {
    if (now - this.lastSweepAt < SWEEP_EVERY_MS && now >= this.lastSweepAt) return;
    this.lastSweepAt = now;
    const rows = this.getAccounts().filter(a => !a.remote);
    const names = new Set(rows.map(a => a.name));
    const retentionMs = cfg.retentionDays * DAY_MS;
    for (const [name, as] of [...this.assignments]) {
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
    for (const [name, per] of [...this.served]) {
      if (!names.has(name)) { this.served.delete(name); continue; }
      for (const [p, s] of [...per]) if (now - s.lastAt > SERVED_WINDOWS.d7) per.delete(p);
      if (!per.size) this.served.delete(name);
    }
    for (const fams of this.use.values()) {
      for (const days of Object.values(fams)) {
        for (const k of Object.keys(days)) if (now - dayStart(k) > 35 * DAY_MS) delete days[k];
      }
    }
    for (const k of Object.keys(this.counters)) if (now - dayStart(k) > 8 * DAY_MS) delete this.counters[k];
    if (now - this.lastResizeAt >= cfg.resizeHours * HOUR_MS || now < this.lastResizeAt) {
      this.resize(now, cfg, rows);
      this.lastResizeAt = now;
    }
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
      const holders = new Map();
      for (const a of famRows) {
        const as = this.assignmentOf(a.name);
        if (!as) continue;
        const list = holders.get(as.person) || [];
        list.push({ name: a.name, ...as, lastUse: as.lastUse ?? Infinity });
        holders.set(as.person, list);
      }
      const persons = new Set([...uses.keys(), ...holders.keys()]);
      const total = [...uses.values()].reduce((s, v) => s + v, 0);
      const targets = {};
      for (const p of persons) targets[p] = Math.max(1, total > 0 && n > 0 ? Math.round(n * (uses.get(p) || 0) / total) : 1);
      const release = (p, x) => {
        this.assignments.delete(x.name);
        this.log(`[Maxpool] assignment released: account=${cleanLabel(x.name)} person=${cleanLabel(p)} (re-size, target ${targets[p]})`);
      };
      for (const [p, list] of holders) {
        const learned = list.filter(x => !x.manual).sort((a, b) => a.lastUse - b.lastUse);
        let surplus = list.length - (targets[p] ?? 1);
        while (surplus > 0 && learned.length) { release(p, learned.shift()); surplus--; }
      }
      // At least one each: a person with use and no account, when nothing is unassigned.
      const assignedCount = () => famRows.filter(a => this.assignmentOf(a.name)).length;
      for (const p of uses.keys()) {
        if (this._held(p, family).length) continue;
        if (assignedCount() < n) continue;
        let donor = null;
        for (const q of persons) {
          if (q === p) continue;
          const held = this._held(q, family).filter(x => !x.manual);
          const all = this._held(q, family).length;
          if (all < 2 || !held.length) continue;
          const surplus = all - (targets[q] ?? 1);
          if (!donor || surplus > donor.surplus) donor = { q, held, surplus };
        }
        if (!donor) continue;
        const x = donor.held.map(h => ({ ...h, lastUse: this.assignments.get(h.name)?.lastUse ?? 0 })).sort((a, b) => a.lastUse - b.lastUse)[0];
        release(donor.q, x);
      }
      this.targets[family] = targets;
    }
  }

  /** Per-account status block (cloud rows): who it belongs to, who it served lately. */
  accountStatus(account, now = Date.now()) {
    const as = this.assignmentOf(account.name);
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
      exclusive: Boolean(as?.exclusive),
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
      settings: cfg,
      lastResizeAt: this.lastResizeAt ? new Date(this.lastResizeAt).toISOString() : null,
      targets: this.targets,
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
    this.assignments = new Map();
    for (const [name, as] of Object.entries(saved.assignments || {})) {
      if (!as || typeof as.person !== 'string' || !as.person) continue;
      const lastUse = finite(as.lastUse);
      if (lastUse == null) continue;
      this.assignments.set(name, { person: as.person, since: finite(as.since) ?? lastUse, lastUse });
    }
    this.use = new Map();
    for (const [p, fams] of Object.entries(saved.use || {})) {
      if (!fams || typeof fams !== 'object') continue;
      const clean = {};
      for (const [f, days] of Object.entries(fams)) {
        if (!PER_PERSON_FAMILIES.includes(f) || !days || typeof days !== 'object') continue;
        clean[f] = {};
        for (const [k, v] of Object.entries(days)) if (/^\d{4}-\d{2}-\d{2}$/.test(k) && finite(v) != null) clean[f][k] = Number(v);
      }
      this.use.set(p, clean);
    }
    this.targets = {};
    for (const [f, t] of Object.entries(saved.targets || {})) {
      if (!PER_PERSON_FAMILIES.includes(f) || !t || typeof t !== 'object') continue;
      this.targets[f] = Object.fromEntries(Object.entries(t).filter(([, v]) => finite(v) != null && Number(v) >= 1).map(([p, v]) => [p, Math.floor(Number(v))]));
    }
    this.lastResizeAt = finite(saved.lastResizeAt) ?? 0;
    this.served = new Map();
    for (const [n, per] of Object.entries(saved.served || {})) {
      if (!per || typeof per !== 'object') continue;
      const m = new Map();
      for (const [p, s] of Object.entries(per)) if (s && finite(s.lastAt) != null) m.set(p, { lastAt: Number(s.lastAt), borrowedAt: finite(s.borrowedAt) });
      if (m.size) this.served.set(n, m);
    }
    this.conversations = new Map();
    if (Array.isArray(saved.conversations)) {
      for (const e of saved.conversations.slice(-CONVERSATIONS_MAX)) {
        if (Array.isArray(e) && typeof e[0] === 'string' && e[1] && typeof e[1] === 'object') {
          this.conversations.set(e[0], { borrowedOn: typeof e[1].borrowedOn === 'string' ? e[1].borrowedOn : null, returned: e[1].returned === true });
        }
      }
    }
    this.counters = {};
    for (const [k, c] of Object.entries(saved.counters || {})) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && c && typeof c === 'object') this.counters[k] = { ...c };
    }
    this.lastSweepAt = 0;
    return true;
  }
}
