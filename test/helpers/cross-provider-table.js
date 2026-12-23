// Where a chat may move, read from the router itself instead of from move-table.js: the
// independent check that the table on the routing screen is what the router does.
import { MOVE_ROWS } from '../../src/move-table.js';

const HOUR = 3_600_000;
const scratchAccount = (family, now) => {
  if (family === 'claude') return { name: 'claude', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: now + HOUR, accountUuid: 'U-claude' };
  if (family === 'codex') return { name: 'codex', type: 'oauth', provider: 'codex', codexAuth: 'native', codexAccountId: 'w-codex', accountUuid: 'u-codex', accessToken: 't', priority: 30,
    codexModels: ['astra', 'sol', 'luna'].map(f => ({ slug: `gpt-6.2-${f}`, efforts: ['high'] })) };   // one model per Claude class
  return { name: family, type: 'provider', provider: family, apiKey: 'k', priority: family === 'zai' ? 10 : 20 };
};
const setReading = (a, used, now) => {
  if (a.type === 'provider') Object.assign(a.quota, { providerSes: used, providerSesReset: now + 2 * HOUR, providerWk: 0.3, providerWkReset: now + 96 * HOUR });
  else Object.assign(a.quota, { unified5h: used, unified5hReset: now + 2 * HOUR, unified7d: 0.3, unified7dReset: now + 72 * HOUR });
};

/** Where a chat may move between providers under these scheduler settings, read from the
 *  router itself: for each pair it builds a scratch pool of one account per provider (no
 *  network, no disk, no timers), starts a chat on the first provider, then asks the router
 *  for the next turn twice: once while that account is loaded but serving, and once while
 *  it is paused at its 5-hour point. table[from][to] is
 *    'anytime'  the chat moved while its own account could still serve
 *    'when-out' it moved only when its own account was paused (5-hour reading at 100%)
 *    'never'    it did not move
 *  Peak hours are left out: they change the order inside a provider, not whether a chat
 *  may cross. DISPLAY ONLY: the live router is never touched. */
export function crossProviderTable(AccountManager, scheduler = {}) {
  const options = JSON.parse(JSON.stringify(scheduler || {}));
  for (const p of Object.values(options.providers || {})) { if (p && typeof p === 'object') { delete p.peakWindows; } }
  const now = Date.now();
  const request = (over) => ({ sessionKey: 'scratch', affinityKey: 'scratch:h', model: 'claude-opus-5-5', weight: 3, bodyBytes: 20_000,
    profile: 'all', path: '/v1/messages', codexCompatible: true, now, ...over });
  const startOn = (family) => (family === 'codex'
    ? { onlyProvider: 'codex', openAIModel: 'gpt-6.2-sol' }
    : { onlyProvider: family });
  const movesTo = (from, to, ownState) => {
    const m = new AccountManager([scratchAccount(from, now), scratchAccount(to, now)], 0.9, options);
    for (const a of m.accounts) setReading(a, 0.2, now);
    const first = m.acquireAccount(request(startOn(from)));
    if (!first || first.account.name !== from) return null;   // a chat cannot start there
    m.noteConversationServed(request(startOn(from)), first.account);
    m.releaseAccount(first, { status: 200, success: true });
    const own = m.accounts.find(a => a.name === from);
    // 1.0 is past every pause point (Claude and ChatGPT pause at the cutoff, GLM and Kimi at 100%).
    if (ownState === 'loaded') { own.inFlight = 4; own.activeWeight = 40; } else setReading(own, 1, now);
    const next = m.acquireAccount(request({}));
    return next?.account?.name === to;
  };
  const log = console.log; const warn = console.warn; const err = console.error;
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  const table = {};
  try {
    for (const from of MOVE_ROWS) {
      table[from] = {};
      for (const to of MOVE_ROWS) {
        if (to === from) continue;
        const loaded = movesTo(from, to, 'loaded');
        if (loaded === null) { table[from][to] = null; continue; }
        table[from][to] = loaded ? 'anytime' : movesTo(from, to, 'paused') ? 'when-out' : 'never';
      }
    }
  } finally { console.log = log; console.warn = warn; console.error = err; }
  return table;
}
