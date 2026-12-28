// Compressed request bodies, on the Mac-to-cloud link (server.js linkUploadBody) and on the
// calls to the model vendors (fetchVendor). Every turn re-sends the whole conversation, so
// request bodies are most of what a pool uploads.
//
// The vendors' own clients do the same: Claude Code gzips large bodies to api.anthropic.com
// (https://code.claude.com/docs/en/env-vars, CLAUDE_CODE_GZIP_REQUEST_BODIES) and Codex
// zstd-compresses its Responses calls to the ChatGPT backend (openai/codex,
// codex-rs/features/src/lib.rs, enable_request_compression). z.ai documents nothing about it
// (docs.z.ai read 2026-12-28), so it is off there until someone switches it on.
import zlib from 'node:zlib';
import { promisify } from 'node:util';

// Below this a body is sent as is: compressing a small request saves almost nothing.
export const COMPRESS_MIN_BYTES = 16 * 1024;
// A vendor that refused an encoding gets plain bodies for this long, then is tried again.
const PLAIN_AFTER_REFUSAL_MS = 60 * 60_000;
const REPORT_EVERY_MS = 60 * 60_000;
const MAX_REFUSAL_BYTES = 64 * 1024;

// CPU per MB of conversation-shaped JSON (Node 22, one Neoverse-V2 core, 2026-12-28): gzip 1
// 10-13 ms, gzip 4 13-15 ms, gzip 6 21 ms; zstd 3 5-6 ms. gzip 4 saves within 1.2 points of
// gzip 6 for about a third less CPU, which counts on a small pool machine. zstd 3 is Codex's own.
const LEVEL = { gzip: 4, zstd: 3 };
// The callback forms run on zlib's worker threads, so compressing never holds the event loop.
const gzip = promisify(zlib.gzip);
const compressors = { gzip: (body, level) => gzip(body, { level }) };
// Node has zstd from 22.15; without it that encoding is unavailable and the body goes plain.
if (zlib.zstdCompress) {
  const zstd = promisify(zlib.zstdCompress);
  compressors.zstd = (body, level) => zstd(body, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
}

// Only the endpoints where the vendor's own client is known to compress (and the z.ai one
// that speaks the same protocol). Anything else, a custom `upstream` included, stays plain.
const VENDORS = {
  anthropic: { url: /^https:\/\/api\.anthropic\.com\/v1\/messages(?:\/count_tokens)?(?:\?|$)/, on: 'gzip', byDefault: 'gzip' },
  codex: { url: /^https:\/\/chatgpt\.com\/backend-api\/codex\/responses(?:\?|$)/, on: 'zstd', byDefault: 'zstd' },
  zai: { url: /^https:\/\/api\.z\.ai\/api\/anthropic\/v1\/messages(?:\/count_tokens)?(?:\?|$)/, on: 'gzip', byDefault: null },
};

const plainUntil = new Map();   // vendor -> when to try compressing again (in memory only)
const totals = new Map();       // vendor -> bytes since this worker started
let since = Date.now();

/** The encoding `config.requestCompression` asks for toward a vendor; null = send plain.
 *  Anything but `true` or an object (false, "off", 0) switches every vendor off. A value
 *  nobody can compress to reads as off. */
function encodingFor(vendor, settings) {
  const defaults = settings === undefined || settings === true;
  if (!defaults && (typeof settings !== 'object' || settings === null)) return null;
  const value = settings?.[vendor] ?? VENDORS[vendor].byDefault;
  const encoding = value === true ? VENDORS[vendor].on : value;
  return typeof encoding === 'string' && Object.hasOwn(compressors, encoding) ? encoding : null;
}

/** `body` compressed, or null when that fails or saves nothing. `cache` keeps the last result,
 *  keyed by the exact body: a repair path re-forwards a REWRITTEN body with a copy of the
 *  request's state, and must never send the compressed form of the old one. */
export async function compressBody(body, encoding, cache = {}, level = LEVEL[encoding]) {
  if (cache.src !== body || cache.encoding !== encoding) {
    let out = null;
    try { out = await compressors[encoding](body, level); } catch { /* sent plain */ }
    Object.assign(cache, { src: body, encoding, out });
  }
  return cache.out && cache.out.length < Buffer.byteLength(body) ? cache.out : null;
}

/** Did the vendor refuse the ENCODING, before reading the request? A 415 says so. A 400 does
 *  only when its message is about undoing the compression, or about a JSON/UTF-8 error in the
 *  first two bytes, which in a body that starts with `{"` can only be the compressed header.
 *  Every pattern is anchored: a message that starts with a field (`messages.3.content: …`)
 *  comes from a body that was read. */
async function refusedEncoding(response, body) {
  if (response.status === 415) return true;
  if (response.status !== 400 || !response.body) return false;
  let message;
  try {
    const chunks = [];
    let size = 0;
    const reader = response.clone().body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > MAX_REFUSAL_BYTES) {
        reader.cancel().catch(() => {});   // not awaited: it settles only once the original is read too
        return false;
      }
      chunks.push(part.value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let data = null;
    try { data = JSON.parse(text); } catch { /* a plain-text refusal */ }
    message = data ? data.error?.message ?? data.detail ?? data.message ?? data.error : text;
  } catch { return false; }
  if (typeof message !== 'string') return false;
  message = message.trim();
  if (/^(?:(?:unsupported|invalid|unknown|unexpected)\s+(?:request\s+)?content[- ]encoding\b|content[- ]encoding\b.{0,40}\b(?:not supported|unsupported|invalid)\b)/i.test(message)) return true;
  if (/^(?:(?:failed|unable) to|could not|cannot|can't|error)\s+(?:decompress|gunzip|inflat)/i.test(message)) return true;
  return Buffer.from(body.slice(0, 2)).toString('latin1') === '{"'
    && /^(?:the request body is not valid json|invalid json|request body\b|could not parse|failed to (?:parse|decode)|unable to (?:parse|decode)|'utf-?8' codec|json decode error)/i.test(message)
    && /(?:\bline 1 column [12]\b|\bchar [01]\)|\bin position [01]\b)/i.test(message);
}

const MB = bytes => `${(bytes / 1e6).toFixed(1)} MB`;

function count(vendor, before, after, compressed) {
  const now = Date.now();
  let t = totals.get(vendor);
  if (!t) totals.set(vendor, t = { requests: 0, compressed: 0, bytesBefore: 0, bytesAfter: 0, refused: 0, window: null });
  // One line an hour while there is traffic, so the saving can be read back from the log.
  if (t.window && now - t.window.at >= REPORT_EVERY_MS) {
    const w = t.window;
    console.log(`[Maxpool] uploads to ${vendor} over ${Math.round((now - w.at) / 60_000)} min: ${t.requests - w.requests} request(s), ${t.compressed - w.compressed} compressed, ${MB(t.bytesBefore - w.bytesBefore)} sent as ${MB(t.bytesAfter - w.bytesAfter)}`);
    t.window = null;
  }
  t.window ||= { at: now, requests: t.requests, compressed: t.compressed, bytesBefore: t.bytesBefore, bytesAfter: t.bytesAfter };
  t.requests += 1;
  t.compressed += compressed ? 1 : 0;
  t.bytesBefore += before;
  t.bytesAfter += after;
  return t;
}

/**
 * `fetchImpl(url, init)`, with the body compressed when it goes to a vendor that takes it.
 * A refusal of the encoding is answered by one plain resend here, before the caller sees any
 * response, so it is neither a retry nor a verdict on the account. Nothing else is resent.
 */
export async function fetchVendor(fetchImpl, url, init, { settings, cache } = {}) {
  const vendor = init.method === 'POST' && init.body
    ? Object.keys(VENDORS).find(name => VENDORS[name].url.test(String(url))) : null;
  if (!vendor) return fetchImpl(url, init);
  const size = Buffer.byteLength(init.body);
  const minBytes = Number.isFinite(settings?.minBytes) && settings.minBytes >= 0 ? settings.minBytes : COMPRESS_MIN_BYTES;
  const encoding = encodingFor(vendor, settings);
  // A body the client encoded itself (one this pool does not decode) goes on as it came.
  const alreadyEncoded = Object.keys(init.headers || {}).some(key => key.toLowerCase() === 'content-encoding');
  let packed = null;
  if (encoding && size >= minBytes && !alreadyEncoded && !(Date.now() < plainUntil.get(vendor))) {
    packed = await compressBody(init.body, encoding, cache);
    init.signal?.throwIfAborted();   // the client left meanwhile: send nothing
  }
  const sent = count(vendor, size, packed ? packed.length : size, packed);
  if (!packed) return fetchImpl(url, init);
  const response = await fetchImpl(url, { ...init, body: packed, headers: { ...init.headers, 'content-encoding': encoding } });
  if (!await refusedEncoding(response, init.body)) return response;

  sent.refused += 1;
  sent.bytesAfter += size;
  plainUntil.set(vendor, Date.now() + PLAIN_AFTER_REFUSAL_MS);
  response.body?.cancel().catch(() => {});
  console.log(`[Maxpool] ${vendor} refused a ${encoding} request body (${response.status}) — resent uncompressed; plain bodies to ${vendor} for ${PLAIN_AFTER_REFUSAL_MS / 60_000} min`);
  const plain = await fetchImpl(url, init);
  // The same complaint about the plain body: the encoding was not the cause.
  if (await refusedEncoding(plain, init.body)) plainUntil.delete(vendor);
  return plain;
}

/** For /maxpool/status: what each vendor is sent now, and the bytes since this worker started. */
export function vendorUploads(settings, now = Date.now()) {
  const vendors = {};
  for (const vendor of Object.keys(VENDORS)) {
    const { window: _window, ...bytes } = totals.get(vendor) || { requests: 0, compressed: 0, bytesBefore: 0, bytesAfter: 0, refused: 0 };
    const until = plainUntil.get(vendor);
    vendors[vendor] = { encoding: encodingFor(vendor, settings), plainUntil: until > now ? new Date(until).toISOString() : null, ...bytes };
  }
  return { since: new Date(since).toISOString(), vendors };
}

/** `maxpool status` lines, one per vendor that was sent anything. */
export function vendorUploadLines(uploads) {
  return Object.entries(uploads?.vendors || {}).filter(([, v]) => v.requests > 0).map(([vendor, v]) =>
    `Uploads:        ${vendor} ${MB(v.bytesBefore)} sent as ${MB(v.bytesAfter)} since ${uploads.since} (${v.encoding || 'plain'}${v.plainUntil ? `, refused: plain until ${v.plainUntil}` : ''})`);
}

export const __compressionTest = {
  compressors, plainUntil, totals, PLAIN_AFTER_REFUSAL_MS, REPORT_EVERY_MS,
  reset() { plainUntil.clear(); totals.clear(); since = Date.now(); },
};
