// ACCOUNT SHARING POLICY (owner 2026-12-20). How a team pool shares its automatic accounts
// between people. One setting, routing.perPerson.policy, chosen in the terminal (Routing →
// `x`) or with `maxpool per-person <policy>`:
//   fixed        each person holds a share of the accounts, re-sized at most daily from
//                use; nobody runs on another person's account.
//   exclusive    an idle account goes to whoever needs it, at once; an account never serves
//                two people at the same time, so with none idle a request waits for one.
//   last-resort  as exclusive, but when no account of any allowed provider can take the
//                request without overlap, it may run beside another person's work on an
//                account with room. The next request checks again.
//   balance      no per-person preference: every automatic account is shared.
// Separately, an account assigned to a person by hand (Accounts → `o`) is that person's
// alone in every policy and is never redistributed. A pool without a policy keeps the
// earlier per-person behaviour (the on/off switch), so an upgrade changes nothing by itself.

export const SHARING_POLICIES = Object.freeze(['fixed', 'exclusive', 'last-resort', 'balance']);

export const SHARING_LABELS = Object.freeze({
  fixed: 'Fixed assignments',
  exclusive: 'One person at a time',
  'last-resort': 'Share as last resort',
  balance: 'Balance across everyone',
});

export const SHARING_HINTS = Object.freeze({
  fixed: 'each person keeps their own accounts; no borrowing',
  exclusive: 'idle accounts move to whoever needs them; never two at once, so it may wait',
  'last-resort': 'idle accounts move first; overlap only when nothing else can serve',
  balance: 'no per-person preference',
});

/** The same names for the routing screen's control row, which must fit 80 columns. */
export const SHARING_SHORT = Object.freeze({
  fixed: 'fixed', exclusive: 'one at a time', 'last-resort': 'last resort', balance: 'balance',
});

/** What the screen and the command offer, `null` first: no policy, the per-person rules from
 *  before policies existed. It is the way back from any policy. */
export const SHARING_CHOICES = Object.freeze([
  Object.freeze({ id: null, label: 'No policy', hint: 'own accounts first, a teammate\'s when full (the e switch)' }),
  ...SHARING_POLICIES.map(id => Object.freeze({ id, label: SHARING_LABELS[id], hint: SHARING_HINTS[id] })),
]);

/** The policy a routing.perPerson block names, or null (none set: the earlier behaviour). */
export function sharingPolicyOf(block) {
  const p = block && typeof block === 'object' && !Array.isArray(block) ? block.policy : undefined;
  return typeof p === 'string' && SHARING_POLICIES.includes(p) ? p : null;
}

/** Policies where accounts move between people on demand (no daily shares). */
export const isDynamicPolicy = (p) => p === 'exclusive' || p === 'last-resort';
