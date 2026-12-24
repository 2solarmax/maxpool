import { readFile, writeFile, mkdir, rename, chmod, unlink, lstat, stat, realpath, readdir, rmdir } from 'node:fs/promises';
import { DEFAULT_PEAK_PROVIDERS, mergePeakDefaults } from './peak-window.js';
import { existsSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { InvalidCapacityDrain, parseCapacityDrain } from './capacity-drain.js';
import { SCHEMA_VERSION as CAPACITY_SCHEMA_VERSION } from './capacity-ledger.js';
import { MOVE_TABLE_VERSION, newInstallMoveTable, readMoveTable } from './move-table.js';

export function getConfigPath() {
  if (process.env.MAXPOOL_CONFIG) return process.env.MAXPOOL_CONFIG;
  if (process.env.TEAMCLAUDE_CONFIG) return process.env.TEAMCLAUDE_CONFIG; // legacy env
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const current = join(configDir, 'maxpool.json');
  if (existsSync(current)) return current;
  // Seamless upgrade from the project's former name: keep using an existing
  // teamclaude.json in place rather than starting empty.
  const legacy = join(configDir, 'teamclaude.json');
  if (existsSync(legacy)) return legacy;
  return current;
}

/**
 * Path to the runtime state file (a sibling of the config). Holds volatile data
 * learned at runtime — quota utilization observed passively from traffic — kept
 * out of the hand-editable config so config stays clean and isn't rewritten on
 * every state save.
 */
export function getStatePath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.state.json') : cfg + '.state';
}

/**
 * Path to the persistent event log (a sibling of the config). Default-on; holds a
 * rotating record of routing / network errors / cooldowns / reloads so incidents
 * are investigable after the in-memory TUI feed has scrolled away.
 */
export function getLogPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.log') : cfg + '.log';
}

export function createDefaultConfig() {
  return {
    proxy: {
      port: 3456,
      host: '127.0.0.1',
      apiKey: 'mp-' + randomBytes(24).toString('base64url'),
    },
    upstream: 'https://api.anthropic.com',
    // (macOS) Keep the system awake while requests are in flight so long overnight
    // streams survive Maintenance Sleep; the Mac sleeps normally when idle. Set false
    // to disable. AC power only; the display still sleeps (screen stays dark).
    preventSleep: true,
    // On startup, check npm for a newer maxpool and notify. Set false to disable.
    updateCheck: true,
    // When true, a newer version is installed automatically (npm i -g maxpool@latest)
    // and applied on the NEXT restart — running sessions are never interrupted.
    autoUpdate: false,
    // Per-account "stop using this account" gate, applied to BOTH the 5h
    // session window and the 7d weekly window (whichever utilization is
    // higher). 0.90 = stop routing to an account once it crosses 90% of a
    // window, leaving a 10% safety margin so it is never hard-limited (429).
    // Raise toward 0.97 to squeeze more out of accounts before rotating
    // (less margin, slightly higher 429 risk); lower to rotate more eagerly.
    switchThreshold: 0.90,
    // Background quota probe: poll every account's real 5h/7d utilization from the
    // zero-spend usage endpoint every N seconds. ON by default — without it maxpool
    // is blind to idle / out-of-band-used accounts and the scorer will pile traffic
    // onto exactly the account it cannot see. 0 = off.
    quotaProbeSeconds: 60,
    // Provider-thinking scrub (owner 2026-11-05): drop `thinking`/`redacted_thinking`
    // blocks (and any unknown block type) from PROVIDER responses before they reach the
    // client, so a mixed GLM+Claude session never stores foreign thinking — the stored
    // blocks are what Anthropic signature-400s on and the repair strips, breaking the
    // cache prefix. Claude-account responses are NEVER scrubbed. Default OFF until the
    // E2E package is owner-approved.
    providerThinkingScrub: false,
    // Each upstream account presents ONE fixed Claude Code identity (device id +
    // machine profile) regardless of who sent the request — pooled accounts stop
    // showing several installs alternating within seconds. On by default; false = verbatim.
    accountIdentity: true,
    routing: {
      mode: 'automatic',
      preferredAccount: null,
    },
    scheduler: {
      mode: 'adaptive-least-loaded',
      safetyMaxActivePerAccount: 50,
      safetyMaxGlobalActive: 150,
      cooldownMs: 30_000,
      maxCooldownMs: 15 * 60_000,
      // Fixed cooldown for network-class failures (lost connectivity / token-refresh
      // fetch-failed) — short + non-escalating so the fleet auto-recovers seconds after
      // connectivity returns, never the exponential maxCooldownMs bench.
      networkCooldownMs: 5_000,
      // Weekly (7d) quota tiers — how aggressively to de-prioritise an account
      // as its weekly usage climbs. Each is a fraction (0..1) of the weekly
      // limit. Below soft = full speed; soft..reserve = mild penalty;
      // reserve..critical = heavy penalty; above exhausted = effectively
      // parked until the weekly window resets. Tune to trade burst capacity
      // against weekly-limit safety.
      weeklySoftThreshold: 0.65,
      weeklyReserveThreshold: 0.85,
      weeklyCriticalThreshold: 0.95,
      // Bench at the LIMIT (100%): the pool routes to an account until the provider
      // itself refuses it, then spends a reset at once (owner 2026-11-28). A saved 0.999
      // from an older default is read as 1; any other operator value stands.
      weeklyExhaustedThreshold: 1,
      // Cross-PROVIDER fallback policy for 'cc all' (profile=all): whether a session
      // may be served by a provider family other than its home (Claude → GLM/Kimi).
      //   'never'         — (DEFAULT) a Claude Code session stays on Anthropic; no
      //                     GLM/Kimi fallback. Routing Claude→providers proved unreliable
      //                     (the coding legs 403/429 + ignore the model id), so it's OFF
      //                     by default — re-enable here or via the TUI 'f' key.
      //   'when-exhausted'— home family preferred; a Claude session falls to GLM/Kimi
      //                     only once all Claude accounts are unavailable.
      //   'always'        — providers peer with Claude for a Claude/unknown session.
      // A GLM/Kimi-origin session NEVER routes to Anthropic under ANY policy — that
      // direction 400s on the non-`srvtoolu_` tool-use id and is unfixable. Toggle
      // live in the TUI (Routing sub-mode, 'f' key).
      crossProviderFallbackPolicy: 'never',
      // The OTHER cross direction (independent of the policy above): may a provider-origin
      // (GLM/Kimi) session cross to the OTHER provider (GLM↔Kimi)? Default ON — reliable,
      // both legs accept each other's ids. Only has effect under policy:'never'.
      providerCrossFallback: true,
      // Per-provider Claude→provider control (TUI routing: g = GLM, k = Kimi). Same values
      // as the policy above; unset inherits it. Default 'never' — a Claude session that
      // finishes on a provider comes back with thinking blocks Anthropic rejects (Maxpool
      // repairs that automatically, but a provider server-tool call is unrepairable).
      // Left EMPTY: an unset provider inherits the policy above, so off-by-default holds
      // without shadowing it. The TUI writes an entry here only when you steer one
      // provider differently from the other.
      // Peak-hour governance defaults (2026-08-18). Fresh installs get the block ON
      // DISK; existing installs inherit it at load (see the migration in loadConfig).
      // NEVER in account-manager's DEFAULT_SCHEDULER.providers: the shallow spread
      // there wipes it for any config that already has `providers`, and a default in
      // that object reaches every directly-constructed AccountManager in the test
      // suite, making it time-dependent. Both proven by probe 2026-08-18.
      providers: structuredClone(DEFAULT_PEAK_PROVIDERS),
      peakDefaultsVersion: 1,
    },
    retry: {
      maxAttemptsPerRequest: 0,
      maxRetryBufferBytes: 10 * 1024 * 1024,
    },
    // On quit (q / Ctrl-C / SIGTERM): stop accepting new requests, give
    // in-flight requests up to drainTimeoutMs to finish, then force-exit.
    // A second signal forces an immediate exit. Kept short so quit works
    // under a continuous request flood instead of hanging.
    // `streamDrainTimeoutMs` is the bound used instead while a request is still
    // streaming: a pool that serves other people waits an open reply out.
    shutdown: {
      drainTimeoutMs: 15_000,
      streamDrainTimeoutMs: 10 * 60_000,
    },
    // When every account is rate-limited, hold the request and retry until one
    // frees up, instead of erroring and killing the session. Only error if
    // nothing recovers within the window below (the early-exit gates on each
    // account's REAL reset time, so a generous bound never spins pointlessly).
    queue: {
      enabled: true,
      maxWaitMs: 24 * 60 * 60 * 1000,    // hard ceiling for non-streaming/capacity holds; streaming uses streamHoldMaxMs
      autoMaxWaitMs: null,               // 5h/session-cap hold (null = maxWaitMs)
      capacityMaxWaitMs: 15 * 60 * 1000, // short cap for NON-streaming capacity holds + the concurrency-cap clamp. A STREAMING capacity/throttle hold uses maxWaitMs (held on the heartbeat until capacity frees), NOT this.
      weeklyMaxWaitMs: 24 * 60 * 60 * 1000, // legacy bound; streaming holds use streamHoldMaxMs
      // Streaming hold ceiling: how long a streaming session is held ALIVE on the
      // heartbeat waiting for any account to free up. 7d so a session is never
      // killed while a real reset is on the way; only permanent failures (all
      // accounts logged out / no eligible route) error fast. Lower if your client
      // uses a wall-clock total-request timeout the heartbeat can't reset.
      streamHoldMaxMs: 7 * 24 * 60 * 60 * 1000,
      nonStreamMaxWaitMs: 5 * 60 * 1000, // non-streaming requests have no keepalive; cap their wait
      maxConcurrentQueued: 64,           // backpressure: max requests held at once
      maxQueuedBytes: 1024 * 1024 * 1024, // backpressure: max aggregate buffered body bytes (1 GiB)
      maxQueuedBodyBytes: 256 * 1024 * 1024, // per-request cap on a queueable body
      pollMs: 1000,
      heartbeatMs: 10_000,
    },
    accounts: [],
    // Config-sourced provider accounts (GLM/Kimi). Each entry references a GCP
    // Secret Manager secret by NAME — the key is resolved at startup and held in
    // memory only. See src/secret-resolver.js.
    //   [{ name, provider:'zai'|'kimi', secretName, upstream?, priority? }]
    providers: [],
  };
}

export async function loadConfig(path = getConfigPath()) {
  let raw;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // With atomic temp+rename writes a torn read is impossible, so a parse
    // failure means genuine corruption. Surface it clearly rather than as a
    // cryptic crash, and do NOT return null — that would let a caller overwrite
    // the file with defaults and lose recoverable OAuth credentials.
    throw new Error(`config at ${path} is not valid JSON (corrupt?): ${err.message}`);
  }
  // Backfill top-level keys ABSENT from an older on-disk config with the current
  // defaults, so a changed default (e.g. quotaProbeSeconds flipping on) actually
  // reaches existing installs instead of shipping inert. A key that is present —
  // even falsy, like an explicit `0` — is an intentional user choice and always
  // wins; only genuinely-missing keys inherit the default.
  if (parsed && typeof parsed === 'object') {
    const defaults = createDefaultConfig();
    for (const key of Object.keys(defaults)) {
      if (!(key in parsed)) parsed[key] = defaults[key];
    }
    // ── Peak-hours migration (2026-08-18) ──
    // The top-level backfill fills ABSENT top-level keys only, and every real config
    // already HAS `scheduler` — the nested provider defaults never reach an existing
    // install without this pass. Merges by key-PRESENCE (an explicit user value wins;
    // `peakWindows: []` = never-peak and survives), gated on peakDefaultsVersion so
    // deliberately-emptied windows are not re-seeded. CLONES — config.scheduler is
    // reference-shared with the TUI persist path, and mutating it would write the
    // defaults to disk on the next toggle (pre-mortem MINOR 8).
    if (parsed.scheduler && typeof parsed.scheduler === 'object') {
      parsed.scheduler.providers = mergePeakDefaults(parsed.scheduler.providers, parsed.scheduler.peakDefaultsVersion);
      parsed.scheduler.peakDefaultsVersion = 1;
    }
  }
  return parsed;
}

export async function loadOrCreateConfig() {
  let config = await loadConfig();
  if (!config) {
    // NEW INSTALLS ONLY (design 10.1): the config file did not exist, so this is the one
    // place the approved default table is written. An install that existed before this
    // release has no file change here and never gets the table backfilled: its unset g and
    // k keep inheriting Never. createDefaultConfig() alone is NOT the new-install signal —
    // it also backs atomicConfigUpdate's missing-file fallback and loadConfig's backfill.
    config = createDefaultConfig();
    config.scheduler.moveTable = newInstallMoveTable();
    config.scheduler.moveTableDefaults = MOVE_TABLE_VERSION;
    await saveConfig(config);
    console.log(`Created config at ${getConfigPath()}`);
  }
  return config;
}

/**
 * Atomic 0600 write: a crash/power-loss mid-write must never truncate the file
 * (config holds every account's OAuth tokens). Write a sibling temp file, force
 * 0600 (writeFile's mode only applies on create, not when overwriting an
 * existing 0644 file), then rename — atomic within a filesystem on POSIX.
 */
async function atomicWrite(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

// A draining worker may finish after the new worker has written several times.
// Hand its increments to the single active writer in an atomic private file.
// The applied id is committed with the counters before the file is removed.
export async function writeCapacityDrain(delta, statePath = getStatePath()) {
  if (!Object.keys(delta.accounts).length && !Object.keys(delta.owners).length && !delta.routingService && !delta.routingCapacity) return;
  const id = randomBytes(12).toString('hex');
  await atomicWrite(join(statePath + '.drains', id), JSON.stringify(delta));
}

// Retain the original file and receipt IDs for repairs. A rejected file revision
// costs only a stat per poll, and a worker restart revalidates it once.
const rejectedDrainFiles = new WeakMap();

export async function readCapacityDrains(ledger, statePath = getStatePath(), { routingService, routingCapacity } = {}) {
  const dir = statePath + '.drains';
  let rejected = rejectedDrainFiles.get(ledger);
  if (!rejected) {
    rejected = new Map();
    rejectedDrainFiles.set(ledger, rejected);
  }
  // A concurrent reader can consume a newly published ID while readdir is in
  // flight. Its receipt must survive until a later directory snapshot.
  const previous = [ledger.appliedDrains, routingService?.appliedDrains, routingCapacity?.appliedDrains, rejected]
    .filter(Boolean).map(receipts => [receipts, [...receipts.keys()]]);
  let files;
  try { files = await readdir(dir); }
  catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('[Maxpool] Could not read released worker capacity directory:', e.message);
      return [];
    }
    files = [];
  }
  const ids = files.filter(name => /^[a-f0-9]{24}$/.test(name));
  // A crash after deletion may leave an already-consumed id in the state.
  const present = new Set(ids);
  for (const [receipts, known] of previous) {
    for (const id of known) if (!present.has(id)) receipts.delete(id);
  }
  for (const id of ids) {
    if (ledger.appliedDrains.has(id)) continue;
    let revision;
    try {
      const path = join(dir, id);
      const info = await stat(path, { bigint: true });
      revision = [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':');
      if (rejected.get(id) === revision) continue;
      const delta = parseCapacityDrain(await readFile(path, 'utf8'));
      // Every store checkpoints its own progress. The legacy ledger receipt is
      // written last and acknowledges the complete drain in the shared state file.
      if (delta.routingService) {
        if (!routingService) throw Error('Routing service store unavailable');
        routingService.mergeDrain(delta.routingService.before, delta.routingService.after, id);
      }
      if (delta.routingCapacity) {
        if (!routingCapacity) throw Error('Routing quota store unavailable');
        routingCapacity.mergeDrain(delta.routingCapacity, id);
      }
      if (delta.routingService) routingCapacity?.reconcileDemand(delta.routingService.after, routingService);
      ledger.applyDrain(delta, id);
      rejected.delete(id);
    } catch (err) {
      if (err instanceof InvalidCapacityDrain) {
        if (rejected.get(id) === revision) continue; // another poll already reported this revision
        rejected.set(id, revision);
        console.error(`[Maxpool] Retained malformed capacity drain ${id}; waiting for a corrected file:`, err.message);
      } else {
        console.error('[Maxpool] Could not read released worker capacity:', err.message);
      }
    }
  }
  return ids.filter(id => ledger.appliedDrains.has(id));
}

export async function acknowledgeCapacityDrains(ledger, ids, statePath = getStatePath()) {
  for (const id of ids) {
    try { await unlink(join(statePath + '.drains', id)); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    ledger.appliedDrains.delete(id);
  }
}

/**
 * Merge one terminal action's settings into the config read from disk, and nothing
 * else: `scheduler` keys, per-provider `providers` fields, top-level keys and `ui` keys.
 * Every other value stays as the disk has it, so a save never undoes a change made
 * elsewhere (a hand edit, another terminal) to a setting this action did not touch.
 */
export function applySettingsChange(diskConfig, { scheduler, providers, top, ui, clearMoveTable, perPerson } = {}) {
  // Every current terminal field is a scalar. An undefined value would silently
  // remove the saved key when serialized, so reject it before mutating anything.
  for (const fields of [scheduler, top, ui, perPerson, ...Object.values(providers || {})]) {
    if (fields && Object.values(fields).includes(undefined)) throw new TypeError('Missing setting value');
  }
  // The move-over table (design 3.4, 8.2). `clearMoveTable: true` is the undo: it removes
  // the saved table and nothing else, so the mode and the keys g, k, o the first edit left
  // untouched are the router's again. A saved table must be one the router will accept:
  // an unreadable table would be ignored on load and the edit silently lost.
  if (clearMoveTable !== undefined && clearMoveTable !== true) throw new TypeError('clearMoveTable must be true');
  if (clearMoveTable && scheduler && Object.hasOwn(scheduler, 'moveTable')) throw new TypeError('A save cannot both set and clear the move-over table');
  if (scheduler && Object.hasOwn(scheduler, 'moveTable') && !readMoveTable(scheduler)) throw new TypeError('Not a complete move-over table');
  if (scheduler || providers || clearMoveTable) {
    const next = { ...diskConfig.scheduler, ...scheduler };
    for (const [key, fields] of Object.entries(providers || {})) {
      next.providers = { ...next.providers, [key]: { ...next.providers?.[key], ...fields } };
    }
    if (clearMoveTable) delete next.moveTable;
    diskConfig.scheduler = next;
  }
  for (const [key, value] of Object.entries(top || {})) diskConfig[key] = value;
  if (ui) diskConfig.ui = { ...diskConfig.ui, ...ui };
  // routing.perPerson fields the terminal names (the sharing policy, the switch), merged
  // into the block as it is: every other per-person setting stays as written.
  if (perPerson) {
    const routing = diskConfig.routing && typeof diskConfig.routing === 'object' && !Array.isArray(diskConfig.routing) ? diskConfig.routing : {};
    const block = routing.perPerson && typeof routing.perPerson === 'object' && !Array.isArray(routing.perPerson) ? routing.perPerson : {};
    diskConfig.routing = { ...routing, perPerson: { ...block, ...perPerson } };
  }
  return diskConfig;
}

export async function saveConfig(config, path = getConfigPath()) {
  await atomicWrite(path, JSON.stringify(config, null, 2) + '\n');
}

/** Load runtime state (regenerable). Returns null if missing or unreadable —
 *  never throws, since stale/corrupt learned state must not crash startup. */
export async function loadState() {
  try {
    return JSON.parse(await readFile(getStatePath(), 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Read just the `_generation` integer of an on-disk JSON file (config or state)
 * without parsing it as a typed object. Returns 0 when the file is missing,
 * unreadable, or carries no generation (legacy files), so a first write always
 * advances to >=1. Never throws.
 */
export async function readGeneration(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8'));
    const g = Number(parsed?._generation);
    return Number.isFinite(g) && g > 0 ? g : 0;
  } catch {
    return 0;
  }
}

/**
 * Generation-guarded state write (defense-in-depth single-writer enforcement).
 *
 * `state.quota` carries the learned quota. We stamp a monotonic `_generation`
 * and refuse to clobber a file whose on-disk generation is NEWER than the one
 * we last observed — that means another writer (a stale ex-lease worker) raced
 * us, and overwriting would revert fresher quota. The baton sequencing already
 * guarantees a single writer; this guard catches a sequencing bug.
 *
 * Pass `{ expectedGeneration }` to assert the on-disk file is still at the
 * generation you read; omit it to read-then-bump unconditionally (single-owner
 * fast path). Returns the generation written, or null when refused.
 */
/**
 * Capacity-ledger rollback protection (red-team J2). An older build cannot read a newer
 * capacity schema, boots with an EMPTY ledger and its next flush would overwrite the
 * file, destroying the history. So, before every state write:
 *  - an on-disk `capacity.schemaVersion` NEWER than this build's refuses the write
 *    (throws loudly; the caller surfaces it) — never clobber a newer build's ledger;
 *  - the FIRST write of this build's schema over an OLDER one first copies the file to
 *    `<state>.v<old>.bak-<utc ts>` so a rollback keeps its history.
 */
async function guardCapacitySchema(path, nextState) {
  let disk;
  try { disk = JSON.parse(await readFile(path, 'utf-8')); } catch { return; }
  const onDiskV = Number(disk?.capacity?.schemaVersion);
  if (!Number.isFinite(onDiskV)) return;
  if (onDiskV > CAPACITY_SCHEMA_VERSION) {
    const msg = `refusing to write ${path}: its capacity ledger is schema v${onDiskV}, newer than this build's v${CAPACITY_SCHEMA_VERSION} (a newer maxpool owns it; overwriting would destroy its history)`;
    console.error(`[maxpool] ${msg}`);
    throw Object.assign(new Error(msg), { code: 'STATE_SCHEMA_NEWER' });
  }
  if (onDiskV < CAPACITY_SCHEMA_VERSION && Number(nextState?.capacity?.schemaVersion) === CAPACITY_SCHEMA_VERSION) {
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    await copyFile(path, `${path}.v${onDiskV}.bak-${ts}`);
  }
}

let _stateWriteChain = Promise.resolve();

export function saveState(state, { expectedGeneration = null } = {}) {
  // Serialize state writes (a 60s interval flush can otherwise race the final
  // baton flush, read the same on-disk generation, and double-write).
  const run = async () => {
    const path = getStatePath();
    const onDisk = await readGeneration(path);
    if (expectedGeneration != null && onDisk > expectedGeneration) {
      // A newer writer advanced the file under us — refuse the stale flush.
      return null;
    }
    const next = onDisk + 1;
    await guardCapacitySchema(path, state);
    await atomicWrite(path, JSON.stringify({ ...state, _generation: next }, null, 2) + '\n');
    return next;
  };
  const result = _stateWriteChain.then(run, run);
  _stateWriteChain = result.then(() => {}, () => {});
  return result;
}

/** Barrier: resolves once every queued state write has settled. */
export const flushStateWrites = () => _stateWriteChain;

let _configWriteChain = Promise.resolve();

/** Barrier: resolves once every queued config write (e.g. a fire-and-forget
 *  token-refresh persist) has settled. Awaited on baton release so a rotated
 *  token can't be left unwritten when the new worker boots from disk (M3). */
export const flushConfigWrites = () => _configWriteChain;

const CONFIG_LOCK_TIMEOUT_MS = 5000;

async function canonicalConfigPath() {
  const configured = getConfigPath();
  await mkdir(dirname(configured), { recursive: true });
  const path = join(await realpath(dirname(configured)), basename(configured));
  try { return await realpath(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // A new file has no realpath yet. A broken symlink is different: do not
    // replace the symlink or take a different lock from its eventual target.
    const entry = await lstat(path).catch(missing => {
      if (missing.code !== 'ENOENT') throw missing;
    });
    if (entry?.isSymbolicLink()) throw error;
    return path;
  }
}

async function removeConfigLockOwner(directory, marker) {
  await unlink(join(directory, marker)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  await rmdir(directory).catch(error => {
    // A contender may already have replaced the empty directory with its
    // own nonempty one. The unique marker above never removes its owner.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  });
}

async function clearDeadConfigWriter(directory) {
  const entries = await readdir(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!entries) return;
  const marker = entries.length === 1 ? entries[0] : '';
  const pid = /^([1-9]\d*)-[a-f0-9]{12}$/.exec(marker)?.[1];
  if (!pid) return;
  try {
    process.kill(Number(pid), 0);
  } catch (error) {
    // Lack of permission or a reused live PID cannot establish death.
    if (error.code === 'ESRCH') await removeConfigLockOwner(directory, marker);
  }
}

async function withConfigWriteLock(path, update) {
  const directory = path + '.write-lock';
  const marker = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const candidate = `${directory}.${marker}`;
  await mkdir(candidate, { mode: 0o700 });
  let held = false;
  try {
    await writeFile(join(candidate, marker), '', { mode: 0o600, flag: 'wx' });
    const until = performance.now() + CONFIG_LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        // Rename an already nonempty directory. Unlike a separately created
        // lock and owner record, observers can never see a half-acquired lock.
        await rename(candidate, directory);
        held = true;
        break;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(error.code)) throw error;
        await clearDeadConfigWriter(directory);
        if (performance.now() >= until) {
          throw Object.assign(new Error('Another MaxPool process is updating this config. Try again.'), { code: 'CONFIG_BUSY' });
        }
        await delay(25);
      }
    }
    return await update();
  } finally {
    await removeConfigLockOwner(held ? directory : candidate, marker).catch(error => {
      console.error('[Maxpool] Could not release the config write lock:', error.code || error.message);
    });
  }
}

/**
 * Serialize the config read-modify-write across processes, including local
 * Codex login and its running worker's OAuth token persistence. Re-read the
 * latest config inside the lock, apply updater(config), then save atomically.
 *
 * Defense-in-depth single-writer guard: the config carries a monotonic
 * `_generation`. If `guardGeneration` is supplied and the on-disk generation is
 * already NEWER than it, the write is REFUSED (a stale ex-lease worker raced the
 * current writer). The updater additionally receives the on-disk generation as
 * `config._generation` so a refresh updater can SKIP a token rotation it sees a
 * fresher writer already performed. The generation is bumped on every write.
 */
export function atomicConfigUpdate(updater, { guardGeneration = null } = {}) {
  const run = async () => {
    const path = await canonicalConfigPath();
    return withConfigWriteLock(path, async () => {
      const config = await loadConfig(path) || createDefaultConfig();
      const onDisk = Number(config._generation) || 0;
      if (guardGeneration != null && onDisk > guardGeneration) {
        // Refuse: a newer writer already advanced the config. Surface the live
        // config so the caller can reconcile, but write nothing.
        const refused = new Error('config generation advanced; stale write refused');
        refused.code = 'STALE_GENERATION';
        refused.onDiskGeneration = onDisk;
        refused.config = config;
        throw refused;
      }
      const result = await updater(config);
      config._generation = onDisk + 1;
      await saveConfig(config, path);
      return result === undefined ? config : result;
    });
  };
  // Run after any in-flight update regardless of whether it resolved or
  // rejected, so one failure doesn't poison the chain; the caller still sees
  // this update's real result/error.
  const result = _configWriteChain.then(run, run);
  _configWriteChain = result.then(() => {}, () => {});
  return result;
}
