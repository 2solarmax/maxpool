// Shared fixture for the per-person routing tests (owner 2026-12-10). A pool with named
// people (proxy.clients names), a live config object the tests mutate in place (the router
// reads it on every pick, as the server wires it), and helpers that run one turn the way
// the server does: acquire, first real byte (noteConversationServed), release.
import { AccountManager } from '../src/account-manager.js';

export const claude = (n) => ({ name: n, type: 'oauth', accessToken: 't', refreshToken: 'r',
  expiresAt: Date.now() + 3600_000, accountUuid: `U-${n}`, upstream: 'http://127.0.0.1:1' });
export const glm = (n) => ({ name: n, type: 'provider', provider: 'zai', apiKey: `k-${n}` });
export const CODEX_MODEL = 'gpt-6.2-sol';
export const codex = (n) => ({ name: n, type: 'oauth', provider: 'codex', codexAuth: 'native',
  codexAccountId: 'workspace-' + n, accountUuid: 'user-' + n,
  accessToken: 'fixture-' + n, codexModels: [{ slug: CODEX_MODEL, efforts: ['high'] }] });

export const PEOPLE = ['p', 'q', 'r', 's', 't'];

/** A manager wired like createProxyServer wires it. `cfg.routing.perPerson` and
 *  `cfg.accounts[].assignedTo/exclusive` are read live. The daily re-size is held off
 *  (it ran "just now", for the policy given) unless `resize: true`, so tests set holds by hand. */
export function pool(accounts, { perPerson = {}, settings = {}, people = PEOPLE, mode = 'balance', resize = false } = {}) {
  const cfg = { routing: { perPerson: { enabled: true, ...perPerson } }, settings, people: new Set(people) };
  const m = new AccountManager(accounts, 0.9, { routingMode: mode, crossProviderFallbackPolicy: 'always' });
  m.setPerPersonSource({
    getConfig: () => cfg.routing.perPerson,
    getClientNames: () => cfg.people,
    getAccountSettings: (name) => cfg.settings[name] || null,
  });
  if (!resize) { m.perPerson.lastResizeAt = Date.now(); m.perPerson.sizedFor = perPerson.policy ?? null; }
  return { m, cfg };
}

export const byName = (m, n) => m.accounts.find(a => a.name === n);
export const hold = (m, account, person, { lastUse = Date.now(), since = lastUse } = {}) =>
  m.perPerson.assignments.set(account, { person, since, lastUse });

export const ri = (caller, conv, over = {}) => ({
  caller, sessionKey: `s-${caller}`, affinityKey: `s-${caller}:${conv}`,
  model: 'claude-opus-5-5', weight: 3, bodyBytes: 10_000, profile: 'all', ...over,
});
export const zaiReq = (caller, conv, over = {}) => ri(caller, conv, { onlyProvider: 'zai', ...over });
export const codexReq = (caller, conv, over = {}) => ri(caller, conv, {
  onlyProvider: 'codex', openAIModel: CODEX_MODEL, codexCompatible: true, path: '/v1/messages', ...over,
});

/** One served turn the way the server runs it: acquire, 2xx headers
 *  (noteConversationServed), first deliverable byte (commitPerPersonServed), release.
 *  Returns { name, kind, logs, lease, info }. `keep` leaves it in flight. */
export function turn(m, r, { keep = false, excluded } = {}) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  let lease;
  try {
    lease = m.acquireAccount(r, excluded);
    if (lease) { m.noteConversationServed(r, lease.account); m.commitPerPersonServed(r, lease.account); }
  } finally { console.log = orig; }
  if (lease && !keep) m.releaseAccount(lease, { status: 200, success: true });
  return { name: lease?.account.name ?? null, kind: r._perPerson?.kind ?? null, logs, lease, info: r._perPerson };
}

/** Loads an account with other people's in-flight requests. */
export const busy = (m, n, inFlight = 6) => { const a = byName(m, n); a.inFlight = inFlight; a.activeWeight = inFlight * 3; return a; };
