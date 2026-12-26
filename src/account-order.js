// The account order: which account a NEW chat gets first (owner 2026-12-26). It is each
// user's own setting, `scheduler.accountOrder` in that user's config; an install that never
// set it follows DEFAULT_ACCOUNT_ORDER. Two parts: whether this pool's own (local) accounts
// come before the linked (cloud) ones, and the order of the providers inside each place.
//
// The order places new chats and chats that have to move. A chat under way stays on its
// account while that account can take it, whatever its place on the list
// (account-manager.js, the held candidates of the selection loop).
export const ACCOUNT_ORDER_VERSION = 1;
export const ORDER_PLACES = ['local', 'cloud', 'any'];
export const DEFAULT_ACCOUNT_ORDER = Object.freeze({
  version: ACCOUNT_ORDER_VERSION, first: 'local', providers: Object.freeze(['claude', 'codex', 'zai', 'kimi']),
});

/** A complete order: a known place, and every provider exactly once. */
export function validAccountOrder(o) {
  const all = DEFAULT_ACCOUNT_ORDER.providers;
  return Boolean(o) && typeof o === 'object' && o.version === ACCOUNT_ORDER_VERSION && ORDER_PLACES.includes(o.first)
    && Array.isArray(o.providers) && o.providers.length === all.length && all.every(p => o.providers.includes(p));
}

/** The order in force: the saved one, else the default. Always a private copy. */
export function readAccountOrder(scheduler) {
  const o = validAccountOrder(scheduler?.accountOrder) ? scheduler.accountOrder : DEFAULT_ACCOUNT_ORDER;
  return { version: ACCOUNT_ORDER_VERSION, first: o.first, providers: [...o.providers] };
}

export function sameAccountOrder(a, b) {
  return a.first === b.first && a.providers.join() === b.providers.join();
}

/** The next choice of what comes first: local, cloud, no preference, and round again. */
export function withNextPlace(order) {
  return { ...order, first: ORDER_PLACES[(ORDER_PLACES.indexOf(order.first) + 1) % ORDER_PLACES.length] };
}

/** The provider at `index` moved one place up; the first one stays. */
export function withProviderUp(order, index) {
  const providers = [...order.providers];
  if (index > 0 && index < providers.length) [providers[index - 1], providers[index]] = [providers[index], providers[index - 1]];
  return { ...order, providers };
}
