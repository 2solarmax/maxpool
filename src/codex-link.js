// A Mac chooses one serving pool during catalog discovery. Its loopback URL
// identifies that link, so a later outage cannot silently move saved state.
import { createHash } from 'node:crypto';
import { codexPoolEndpoint } from './cloud-login.js';
import { HOP_HEADER } from './pool-link.js';

export const PEER_BASE = '/maxpool/codex/link/v1';
export const LINKED_BASE = /^\/maxpool\/codex\/linked\/([a-f0-9]{64})\/v1\//;

export function codexLinks(manager) {
  const links = [];
  for (const link of manager.poolLinks || []) {
    if (!link.key || !link.lastOkAt || link.lastError || link.probeDown
      || !link.status?.accounts?.some(a => !a.remote && a.provider === 'codex' && a.codexAuth === 'native'
        && a.enabled !== false && !a.poolBenchedBy && !a.refreshDead && !a.subscriptionGone)) continue;
    let base;
    try { base = codexPoolEndpoint(link.url, PEER_BASE).href; }
    catch { continue; } // Never send the key or a turn over cleartext off-loopback.
    const id = createHash('sha256').update(JSON.stringify([link.name, base])).digest('hex');
    links.push({ id, base, key: link.key, name: link.name });
  }
  return links;
}

// The peer endpoint never accepts address-based trust, the Mac's bearer,
// forwarded browser requests, or another hop. Only configured team members
// can use it. The serving worker does all scheduling and owns all credentials.
export function codexPeerCaller(req, proxy) {
  const key = req.headers['x-api-key'];
  if (!key || req.headers[HOP_HEADER] !== '1' || req.headers.authorization || req.headers.origin != null
    || !Array.isArray(proxy?.clients)) return null;
  const client = proxy.clients.find(c => c?.key === key);
  return typeof client?.name === 'string' && client.name ? client.name : null;
}

export function codexLinkHeaders(link) {
  return { 'x-api-key': link.key, [HOP_HEADER]: '1' };
}
