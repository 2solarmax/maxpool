// Scenario set for the per-person routing OFF-equals-baseline test. The same function was
// run against the code before per-person routing existed (origin/main 4f62a6a, v1.24.136)
// to record test/fixtures/affinity-baseline.json; the test replays it with the switch off
// (and with unattributed callers, switch on) and asserts the same account every time.
// Deterministic: fresh manager per scenario, no clock reads that change a pick.

const claude = (n) => ({ name: n, type: 'oauth', accessToken: 't', refreshToken: 'r',
  expiresAt: Date.now() + 3600_000, accountUuid: `U-${n}`, upstream: 'http://127.0.0.1:1' });
const glm = (n) => ({ name: n, type: 'provider', provider: 'zai', apiKey: `k-${n}` });
const codexModel = 'gpt-6.2-sol';
const codex = (n) => ({ name: n, type: 'oauth', provider: 'codex', codexAuth: 'native',
  codexAccountId: 'workspace-' + n, accountUuid: 'user-' + n,
  accessToken: 'fixture-' + n, codexModels: [{ slug: codexModel, efforts: ['high'] }] });

export const BASELINE_MODES = ['balance', 'prefer-claude', 'prefer-zai', 'sticky'];
export const BASELINE_CALLERS = [null, 'legacy-key', 'local-codex', 'stranger', 'max', 'ahmed'];

const req = (caller, conv, over = {}) => ({
  caller, sessionKey: `s-${conv}`, affinityKey: `s-${conv}:h`, model: 'claude-opus-5-5',
  weight: 3, bodyBytes: 20_000, profile: 'all', ...over,
});

/** Runs every scenario; `configure(manager)` lets the caller wire per-person sources.
 *  Returns [{ scenario, picks: [account name | null] }]. */
export function runAffinityScenarios(AccountManager, configure = () => {}) {
  const out = [];
  for (const mode of BASELINE_MODES) {
    for (const caller of BASELINE_CALLERS) {
      for (const busy of [false, true]) {
        const m = new AccountManager(
          [claude('a1'), claude('a2'), claude('a3'), glm('g1'), glm('g2'), codex('c1'), codex('c2')],
          0.9, { routingMode: mode, crossProviderFallbackPolicy: 'always' });
        configure(m);
        if (busy) {
          // Other teammates' load on the first Claude row and the first GLM row.
          const a1 = m.accounts.find(a => a.name === 'a1'); a1.inFlight = 6; a1.activeWeight = 40;
          const g1 = m.accounts.find(a => a.name === 'g1'); g1.inFlight = 5; g1.activeWeight = 30;
        }
        const picks = [];
        const open = [];
        const step = (r, keep = false) => {
          const lease = m.acquireAccount(r);
          picks.push(lease?.account?.name ?? null);
          if (!lease) return;
          m.noteConversationServed(r, lease.account);
          if (keep) open.push(lease); else m.releaseAccount(lease, { status: 200, success: true });
        };
        // cold Claude conversations, some kept in flight
        step(req(caller, 'c1'), true);
        step(req(caller, 'c2'), true);
        step(req(caller, 'c3'));
        // warm turns of the same conversations
        step(req(caller, 'c1'));
        step(req(caller, 'c2', { bodyBytes: 400_000, weight: 10 }));
        // GLM-only and Codex-only requests
        step(req(caller, 'g', { onlyProvider: 'zai' }));
        step(req(caller, 'g', { onlyProvider: 'zai' }));
        step(req(caller, 'x', { onlyProvider: 'codex', openAIModel: codexModel, codexCompatible: true, path: '/v1/messages' }));
        step(req(caller, 'x', { onlyProvider: 'codex', openAIModel: codexModel, codexCompatible: true, path: '/v1/messages' }));
        // a burst that fills the pool
        for (let i = 0; i < 6; i++) step(req(caller, `burst${i}`), true);
        step(req(caller, 'c3'));
        for (const l of open) m.releaseAccount(l, { status: 200, success: true });
        step(req(caller, 'c1'));
        out.push({ scenario: `${mode}|${caller ?? 'none'}|${busy ? 'busy' : 'idle'}`, picks });
      }
    }
  }
  return out;
}
