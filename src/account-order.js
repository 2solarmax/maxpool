// The account order: which account a NEW chat gets first (owner 2026-12-26). It is each
// user's own setting, `scheduler.accountOrder` in that user's config; an install that never
// set it follows DEFAULT_ACCOUNT_ORDER. Two parts: whether this pool's own (local) accounts
// come before the linked (cloud) ones, and the order of the providers inside each place.
//
// Clients differ in the provider list only (owner 2026-12-27); local against cloud is one
// choice for all. Claude Code and any unknown client follow `providers`. Codex has its own
// route and can use ChatGPT accounts only, so it needs no list. Z Code follows `zcode`: GLM
// first, then the rest as in `providers`, unless the user saved another order for it. Claude
// is not on that list: Anthropic allows subscription accounts in its own apps only
// (https://code.claude.com/docs/en/legal-and-compliance, read 2026-12-27).
//
// The order places new chats and chats that have to move. A chat under way stays on its
// account while that account can take it, whatever its place on the list
// (account-manager.js, the held candidates of the selection loop).
export const ACCOUNT_ORDER_VERSION = 1;
export const ORDER_PLACES = ['local', 'cloud', 'any'];
export const DEFAULT_ACCOUNT_ORDER = Object.freeze({
  version: ACCOUNT_ORDER_VERSION, first: 'local', providers: Object.freeze(['claude', 'codex', 'zai', 'kimi']),
});

const ZCODE_PROVIDERS = ['zai', 'codex', 'kimi'];
const permutationOf = (list, all) => Array.isArray(list) && list.length === all.length && all.every(p => list.includes(p));

/** A complete order: a known place, every provider exactly once, and the same for Z Code's
 *  own list when one is saved. */
export function validAccountOrder(o) {
  const all = DEFAULT_ACCOUNT_ORDER.providers;
  return Boolean(o) && typeof o === 'object' && o.version === ACCOUNT_ORDER_VERSION && ORDER_PLACES.includes(o.first)
    && permutationOf(o.providers, all) && (o.zcode === undefined || permutationOf(o.zcode, ZCODE_PROVIDERS));
}

/** The order in force: the saved one, else the default. Always a private copy. */
export function readAccountOrder(scheduler) {
  const o = validAccountOrder(scheduler?.accountOrder) ? scheduler.accountOrder : DEFAULT_ACCOUNT_ORDER;
  return { version: ACCOUNT_ORDER_VERSION, first: o.first, providers: [...o.providers], ...(o.zcode ? { zcode: [...o.zcode] } : {}) };
}

/** The provider list this client's chats follow. */
export function providersFor(order, client) {
  if (client !== 'zcode') return order.providers;
  return order.zcode ?? ['zai', ...order.providers.filter(p => p !== 'zai' && ZCODE_PROVIDERS.includes(p))];
}

export function sameAccountOrder(a, b) {
  return a.first === b.first && ['claude', 'zcode'].every(c => providersFor(a, c).join() === providersFor(b, c).join());
}

/** The next choice of what comes first: local, cloud, no preference, and round again. */
export function withNextPlace(order) {
  return { ...order, first: ORDER_PLACES[(ORDER_PLACES.indexOf(order.first) + 1) % ORDER_PLACES.length] };
}

/** The provider at `index` of a client's list moved one place up; the first one stays. */
export function withProviderUp(order, index, client) {
  const providers = [...providersFor(order, client)];
  if (index > 0 && index < providers.length) [providers[index - 1], providers[index]] = [providers[index], providers[index - 1]];
  return { ...order, [client === 'zcode' ? 'zcode' : 'providers']: providers };
}
