// Recorded routing decisions for the routing-settings redesign. Every setting that today
// decides where a chat may move between providers is varied here: the routing mode (keys m/f),
// Claude -> GLM and Claude -> Kimi (keys g/k), ChatGPT session routing (key o), the legacy
// crossProviderFallbackPolicy an unset g or k inherits, and providerCrossFallback. Each
// combination runs with Claude available, with every Claude account paused at its 5-hour
// point, and inside GLM's peak hours, over the same sixteen requests.
//
// The picks were recorded on v1.24.146 (9025d19) before any change for the redesign, and
// test/routing-settings-baseline.test.js replays them: a stage that is meant to change only
// what the screen shows must leave every pick as recorded.
//
// Deterministic: a fresh manager per scenario and a frozen Date.now. Nothing here reads the
// network, the disk or the user's config.

import { DEFAULT_PEAK_PROVIDERS } from '../../src/peak-window.js';

export const ROUTING_MODES = ['balance', 'prefer-claude', 'prefer-zai', 'prefer-kimi', 'sticky'];
const FALLBACK = [undefined, 'never', 'when-exhausted', 'always'];          // keys g and k
const CODEX_SESSION = [undefined, 'same-provider', 'cross-provider'];       // key o
const CODEX_MODEL = 'gpt-6.2-sol';

// z.ai's peak is Mon-Fri 14:00-18:00 Asia/Singapore (UTC+8): 06:00-10:00 UTC.
const OFF_PEAK = Date.UTC(2026, 11, 15, 2, 0, 0);   // Tuesday 10:00 SGT
const IN_PEAK = Date.UTC(2026, 11, 15, 7, 0, 0);    // Tuesday 15:00 SGT
const HOUR = 3_600_000;

const claude = (n, now) => ({ name: n, type: 'oauth', accessToken: 't', refreshToken: 'r',
  expiresAt: now + HOUR, accountUuid: `U-${n}`, upstream: 'http://127.0.0.1:1' });
const provider = (n, key, priority) => ({ name: n, type: 'provider', provider: key, apiKey: `k-${n}`, priority });
const codex = (n) => ({ name: n, type: 'oauth', provider: 'codex', codexAuth: 'native',
  codexAccountId: 'workspace-' + n, accountUuid: 'user-' + n, priority: 30,
  accessToken: 'fixture-' + n, codexModels: [{ slug: CODEX_MODEL, efforts: ['high'] }] });

/** Every configuration of the routing settings, as [label, scheduler options]. */
export function routingConfigurations() {
  const out = [];
  const peak = () => JSON.parse(JSON.stringify(DEFAULT_PEAK_PROVIDERS));
  for (const mode of ROUTING_MODES) {
    for (const g of FALLBACK) {
      for (const k of FALLBACK) {
        for (const o of CODEX_SESSION) {
          const providers = peak();
          if (g) providers.zai.claudeFallback = g;
          if (k) providers.kimi.claudeFallback = k;
          if (o) providers.codex = { sessionRouting: o };
          out.push([`${mode}|g=${g ?? '-'}|k=${k ?? '-'}|o=${o ?? '-'}`,
            { routingMode: mode, providers, peakDefaultsVersion: 1 }]);
        }
      }
    }
    for (const policy of ['when-exhausted', 'always']) {
      out.push([`${mode}|legacy=${policy}`,
        { routingMode: mode, crossProviderFallbackPolicy: policy, providers: peak(), peakDefaultsVersion: 1 }]);
    }
    out.push([`${mode}|providerCrossFallback=false`,
      { routingMode: mode, providerCrossFallback: false, providers: peak(), peakDefaultsVersion: 1 }]);
  }
  return out;
}

const STATES = [
  ['claude-ok', OFF_PEAK, false],
  ['claude-paused', OFF_PEAK, true],
  ['glm-peak', IN_PEAK, false],
];

/** Runs every scenario. Returns [{ scenario, picks: [account name | null] }]. */
export function runRoutingSettingsScenarios(AccountManager) {
  const out = [];
  const realNow = Date.now;
  try {
    for (const [label, options] of routingConfigurations()) {
      for (const [state, now, claudePaused] of STATES) {
        Date.now = () => now;
        const m = new AccountManager([
          claude('a1', now), claude('a2', now), claude('a3', now),
          provider('g1', 'zai', 10), provider('g2', 'zai', 10),
          provider('k1', 'kimi', 20), provider('k2', 'kimi', 20),
          codex('c1'),
        ], 0.9, options);
        for (const a of m.accounts) {
          if (a.provider === 'zai' || a.provider === 'kimi') {
            Object.assign(a.quota, { providerSes: 0.2, providerSesReset: now + 2 * HOUR,
              providerWk: 0.3, providerWkReset: now + 96 * HOUR });
          } else {
            Object.assign(a.quota, { unified5h: claudePaused && a.provider !== 'codex' ? 0.95 : 0.3,
              unified5hReset: now + 2 * HOUR, unified7d: 0.3, unified7dReset: now + 72 * HOUR });
          }
        }
        const picks = [];
        const open = [];
        const step = (conv, over = {}, keep = false) => {
          const r = { sessionKey: `s-${conv}`, affinityKey: `s-${conv}:h`, model: 'claude-opus-5-5',
            weight: 3, bodyBytes: 20_000, profile: 'all', path: '/v1/messages', now, ...over };
          const lease = m.acquireAccount(r);
          picks.push(lease?.account?.name ?? null);
          if (!lease) return;
          m.noteConversationServed(r, lease.account);
          if (keep) open.push(lease); else m.releaseAccount(lease, { status: 200, success: true });
        };
        const codexReq = { onlyProvider: 'codex', openAIModel: CODEX_MODEL, codexCompatible: true };
        step('plain', { profile: 'claude' });                         // a chat started without other providers
        step('plain', { profile: 'claude' });
        step('all');                                                  // a chat that may use every provider
        step('all', { bodyBytes: 400_000, weight: 10 });
        step('image', { hasImage: true });
        step('refused', { anthropicIncompatible: true, homeProvider: 'zai' });
        step('refused');                                              // the refusal is latched for the session
        step('glm', { onlyProvider: 'zai' });                         // a chat that started on GLM
        step('glm');
        step('kimi', { onlyProvider: 'kimi' });                       // a chat that started on Kimi
        step('kimi');
        step('codex', codexReq);                                      // a chat that started on ChatGPT
        step('codex', { codexCompatible: true });
        step('large', { largeContext: true });
        for (let i = 0; i < 4; i++) step(`burst${i}`, {}, true);      // a burst that loads the pool
        for (const l of open) m.releaseAccount(l, { status: 200, success: true });
        step('all');
        out.push({ scenario: `${label}|${state}`, picks });
      }
    }
  } finally {
    Date.now = realNow;
  }
  return out;
}
