/**
 * Cross-process user Steer signal contract (Batch D Wave 2 Chunk R).
 *
 * The signal is intentionally metadata-only. It may carry session / wait
 * identity, a wait generation, a timestamp and a short reason, but it must
 * never store user-authored text. Writers keep the file owner-readable only
 * (directory 0700, file 0600) and publish atomically via a unique temp file.
 *
 * Compatibility: the legacy single-object format (`steer-interrupt.json` with
 * `timestamp` / `scope` / `conversationId` / `waitId` / `bootId`) is still
 * understood, and the default path remains `~/.dsh/steer-interrupt.json`.
 *
 * Isolation: a signal may target a session or a specific wait generation.
 * Signals carrying a generation only match a consumer that reports the same
 * generation; signals without one remain legacy global/session/wait markers.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const STEER_SIGNAL_SCHEMA_VERSION = 1;
export const STEER_SIGNAL_FILE = 'steer-interrupt.json';
export const STEER_SIGNAL_POLL_DEFAULTS = Object.freeze({
  minMs: 250,
  maxMs: 500,
  defaultMs: 250,
});

/** Metadata fields allowed in the signal file and its consumption ledger. */
const ALLOWED_SIGNAL_KEYS = Object.freeze([
  'schemaVersion',
  'scope',
  'sessionId',
  'conversationId',
  'conversation_id',
  'waitId',
  'jobId',
  'generation',
  'ts',
  'timestamp',
  'reason',
  'bootId',
  'source',
  'kind',
  'consumed',
  'consumedBy',
  'consumedAt',
  'acknowledged',
  'acknowledgedAt',
  'handled',
  'handledAt',
  'dismissed',
  'ttlMs',
]);

const TEXT_LIKE_KEY_RE = /(?:text|message|prompt|content|body|query|input|user)/i;
const MAX_REASON_CHARS = 200;
const MAX_SIGNAL_ENTRIES = 50;
const LEDGER_TTL_MS = 3_600_000;
const MAX_LEDGER_ENTRIES = 500;

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asObject(value) {
  return isPlainRecord(value) ? value : {};
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function firstText(...values) {
  for (const value of values) {
    const text = asText(value);
    if (text !== '') return text;
  }
  return '';
}

export function resolveSteerSignalPath(env = process.env, opts = {}) {
  const o = asObject(opts);
  for (const candidate of [o.steerSignalFile, o.steerSignalPath, o.steerInterruptFile]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  if (env && typeof env.DSH_BRIDGE_STEER_SIGNAL_FILE === 'string') {
    const fromEnv = env.DSH_BRIDGE_STEER_SIGNAL_FILE.trim();
    if (fromEnv !== '') return fromEnv;
  }
  return join(homedir(), '.dsh', STEER_SIGNAL_FILE);
}

export function parseSignalTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const numeric = Number(text);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['timestamp', 'ts', 'at', 'time', 'createdAt', 'steerAt', 'epochMs', 'signalAt', 'interruptedAt']) {
      if (value[key] !== undefined && value[key] !== null && value[key] !== '') {
        const ts = parseSignalTimestamp(value[key]);
        if (ts !== null) return ts;
      }
    }
  }
  return null;
}

/** Resolve the explicit scope (session | wait | global), inferring legacy shapes. */
export function resolveSignalScope(entry) {
  const safe = asObject(entry);
  const raw = asText(safe.scope).toLowerCase();
  if (raw === 'session' || raw === 'wait' || raw === 'global') return raw;
  if (asText(safe.waitId) !== '') return 'wait';
  if (
    asText(safe.conversationId) !== '' ||
    asText(safe.conversation_id) !== '' ||
    asText(safe.sessionId) !== ''
  ) {
    return 'session';
  }
  return 'global';
}

function entryIds(entry) {
  const safe = asObject(entry);
  return [asText(safe.sessionId), asText(safe.conversationId), asText(safe.conversation_id)].filter(
    (id) => id !== '',
  );
}

function contextIds(context) {
  const safe = asObject(context);
  return [
    asText(safe.sessionId),
    asText(safe.conversationId),
    asText(safe.conversation_id),
  ].filter((id) => id !== '');
}

function idsMatch(entry, context) {
  const entryList = entryIds(entry);
  const contextList = contextIds(context);
  if (entryList.length === 0) return true;
  if (contextList.length === 0) return false;
  return entryList.some((id) => contextList.includes(id));
}

function generationOf(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function signalEntryMatches(entry, context = {}) {
  const scope = resolveSignalScope(entry);
  if (scope === 'global') return true;
  if (scope === 'session') return idsMatch(entry, context);
  if (scope === 'wait') {
    const targetWait = asText(context.waitId);
    if (targetWait === '' || asText(entry.waitId) !== targetWait) return false;
    const entryList = entryIds(entry);
    if (entryList.length === 0) return true;
    return idsMatch(entry, context);
  }
  return false;
}

export function signalEntryGenerationMatches(entry, context = {}) {
  const entryGeneration = generationOf(entry && entry.generation);
  if (entryGeneration === '') return true;
  const contextGeneration = generationOf(context && context.generation);
  return contextGeneration !== '' && entryGeneration === contextGeneration;
}

function signalEntryBootMatches(entry, context = {}) {
  const entryBoot = asText(entry && entry.bootId);
  const contextBoot = asText(context && context.bootId);
  return entryBoot === '' || contextBoot === '' || entryBoot === contextBoot;
}

export function isUnconsumedSignal(entry, context = {}) {
  const safe = asObject(entry);
  if (safe.consumed === true || safe.acknowledged === true || safe.handled === true || safe.dismissed === true) {
    return false;
  }
  const consumedBy = Array.isArray(safe.consumedBy) ? safe.consumedBy : [];
  if (consumedBy.length > 0) {
    const waitId = asText(context.waitId);
    const ids = contextIds(context);
    if (waitId !== '' && consumedBy.some((item) => item && asText(item.waitId) === waitId)) {
      return false;
    }
    if (ids.length > 0 && consumedBy.some((item) => item && entryIds(item).some((id) => ids.includes(id)))) {
      return false;
    }
    return true;
  }
  for (const key of ['consumedAt', 'acknowledgedAt', 'handledAt']) {
    if (safe[key] !== undefined && safe[key] !== null && safe[key] !== '') return false;
  }
  return true;
}

/** Whitelist metadata and explicitly drop every user-text-like field. */
export function sanitizeSteerSignal(record, options = {}) {
  const source = asObject(record);
  const allowed = new Set(ALLOWED_SIGNAL_KEYS);
  const clean = {};
  for (const key of Object.keys(source)) {
    if (TEXT_LIKE_KEY_RE.test(key) && !allowed.has(key)) continue;
    if (!allowed.has(key)) continue;
    const value = source[key];
    if (value === undefined || typeof value === 'function') continue;
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      clean[key] = value;
    } else if (key === 'consumedBy' && Array.isArray(value)) {
      clean[key] = value
        .filter((item) => isPlainRecord(item))
        .slice(-20)
        .map((item) => {
          const out = {};
          for (const metaKey of ['waitId', 'conversationId', 'sessionId', 'generation', 'bootId', 'at']) {
            if (item[metaKey] !== undefined) out[metaKey] = item[metaKey];
          }
          return out;
        });
    }
  }
  if (clean.reason !== undefined) {
    const text = String(clean.reason).replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS);
    if (text === '') delete clean.reason;
    else clean.reason = text;
  }
  const now = Number.isFinite(Number(options.now)) ? Math.floor(Number(options.now)) : Date.now();
  const parsedTs = parseSignalTimestamp(clean);
  const ts = parsedTs === null ? now : Math.floor(parsedTs);
  clean.schemaVersion = clean.schemaVersion || STEER_SIGNAL_SCHEMA_VERSION;
  clean.ts = ts;
  if (clean.timestamp === undefined) clean.timestamp = ts;
  clean.scope = resolveSignalScope(clean);
  if (clean.consumed === undefined) clean.consumed = false;
  clean.sessionId = clean.sessionId !== undefined ? asText(clean.sessionId) : '';
  clean.conversationId = clean.conversationId !== undefined
    ? asText(clean.conversationId)
    : clean.sessionId;
  if (clean.conversationId === '') delete clean.conversationId;
  if (clean.sessionId === '') delete clean.sessionId;
  if (clean.waitId !== undefined) clean.waitId = asText(clean.waitId);
  if (clean.waitId === '') delete clean.waitId;
  if (clean.jobId !== undefined) clean.jobId = asText(clean.jobId);
  if (clean.jobId === '') delete clean.jobId;
  if (clean.bootId !== undefined) clean.bootId = asText(clean.bootId);
  if (clean.generation !== undefined) {
    const gen = generationOf(clean.generation);
    if (gen === '') delete clean.generation;
    else clean.generation = gen;
  }
  return clean;
}

/** Read every entry from the legacy single-object / array / signals envelope. */
export function readSteerSignalEntries(signalPath) {
  try {
    if (typeof signalPath !== 'string' || signalPath.trim() === '') return [];
    const raw = readFileSync(signalPath.trim(), 'utf8');
    if (raw.trim() === '') return [];
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed && parsed.signals)
        ? parsed.signals
        : [parsed];
    return entries.map((rawEntry) => {
      if (isPlainRecord(rawEntry)) return rawEntry;
      return { timestamp: rawEntry, scope: 'global' };
    });
  } catch {
    return [];
  }
}

function steerConsumedPath(signalPath) {
  return `${String(signalPath).trim()}.consumed.json`;
}

function readSteerConsumedLedger(signalPath) {
  try {
    const parsed = JSON.parse(readFileSync(steerConsumedPath(signalPath), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function steerConsumptionKey(entry, context = {}) {
  const scope = resolveSignalScope(entry);
  const ts = parseSignalTimestamp(entry);
  const entryConversation = firstText(entry.sessionId, entry.conversationId, entry.conversation_id);
  const entryWait = firstText(entry.waitId);
  const entryGeneration = generationOf(entry.generation);
  const target = firstText(context.waitId, context.conversationId, context.sessionId);
  const targetGeneration = generationOf(context.generation);
  return [
    scope,
    ts === null ? '' : String(ts),
    entryConversation,
    entryWait,
    entryGeneration,
    target,
    targetGeneration,
  ].join('|');
}

function writeJsonAtomic(filePath, document) {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    chmodSync(directory, 0o700);
  } catch {
    /* best effort on Windows */
  }
  const temporary = `${filePath}.${process.pid}.${Date.now().toString(36)}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(temporary, 0o600);
    } catch {
      /* best effort on Windows */
    }
    renameSync(temporary, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* best effort on Windows */
    }
    return { ok: true, path: filePath };
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* best effort cleanup */
    }
    return { ok: false, path: filePath, error: error && error.message ? error.message : String(error) };
  }
}

function normalizeWriteArguments(first, second, third) {
  if (typeof first === 'string') return { signalPath: first, record: second, options: third };
  if (typeof second === 'string') return { signalPath: second, record: first, options: third };
  const record = asObject(first);
  return {
    signalPath: firstText(record.signalPath, record.signalFile, record.path),
    record,
    options: second,
  };
}

/**
 * Write one metadata-only Steer signal. By default the new entry is appended
 * to any live entries (so independent sessions cannot clobber each other); a
 * single active entry is stored as a legacy-shaped top-level object.
 *
 * Accepts `(signalPath, record, options)` or `(record, signalPath, options)`.
 */
export function writeSteerSignal(first, second, third) {
  const { signalPath, record, options } = normalizeWriteArguments(first, second, third);
  const opts = asObject(options);
  const path = firstText(signalPath);
  if (path === '') return { ok: false, error: 'signalPath is required' };
  const now = Number.isFinite(Number(opts.now)) ? Math.floor(Number(opts.now)) : Date.now();
  const sanitized = sanitizeSteerSignal(record, { now });
  if (sanitized.scope === 'global' && !sanitized.waitId && !sanitized.sessionId && !sanitized.conversationId) {
    // Explicit global markers are valid; keep them intentionally generic.
  }
  const append = opts.append !== false;
  const existing = append ? readSteerSignalEntries(path) : [];
  const live = existing
    .filter((entry) => {
      const ts = parseSignalTimestamp(entry);
      return ts === null || now - ts < LEDGER_TTL_MS;
    })
    .slice(-(MAX_SIGNAL_ENTRIES - 1));
  const next = [...live, sanitized].slice(-MAX_SIGNAL_ENTRIES);
  const document = next.length === 1 ? next[0] : { schemaVersion: STEER_SIGNAL_SCHEMA_VERSION, signals: next };
  const written = writeJsonAtomic(path, document);
  return {
    ...written,
    record: sanitized,
    entries: next,
  };
}

export function writeSteerInterruptSignal(first, second, third) {
  return writeSteerSignal(first, second, third);
}

export function clearSteerSignal(signalPath) {
  const path = firstText(signalPath);
  if (path === '') return false;
  let removed = false;
  for (const file of [path, steerConsumedPath(path)]) {
    try {
      unlinkSync(file);
      removed = true;
    } catch {
      /* missing is fine */
    }
  }
  return removed;
}

function findSteerSignal(signalPath, startedAt, context = {}) {
  if (typeof signalPath !== 'string' || signalPath.trim() === '') return null;
  const raw = readFileSync(signalPath.trim(), 'utf8');
  if (raw.trim() === '') return null;
  const parsed = JSON.parse(raw);
  const threshold = Number(startedAt);
  if (!Number.isFinite(threshold)) return null;
  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed && parsed.signals)
      ? parsed.signals
      : [parsed];
  const ledger = readSteerConsumedLedger(signalPath.trim());
  for (const rawEntry of entries) {
    const entry = isPlainRecord(rawEntry)
      ? rawEntry
      : { timestamp: rawEntry, scope: 'global' };
    if (!isUnconsumedSignal(entry, context)) continue;
    if (!signalEntryBootMatches(entry, context)) continue;
    if (!signalEntryGenerationMatches(entry, context)) continue;
    if (!signalEntryMatches(entry, context)) continue;
    const ts = parseSignalTimestamp(entry);
    if (ts === null || ts < threshold) continue;
    if (Object.prototype.hasOwnProperty.call(ledger, steerConsumptionKey(entry, context))) continue;
    return entry;
  }
  return null;
}

/** Read-only check used by PostToolUse/CLI; never throws. */
export function readSteerInterruptSignal(signalPath, startedAt, context = {}) {
  try {
    return findSteerSignal(signalPath, startedAt, context) !== null;
  } catch {
    return false;
  }
}

export function readSteerInterruptEntry(signalPath, startedAt, context = {}) {
  try {
    return findSteerSignal(signalPath, startedAt, context);
  } catch {
    return null;
  }
}

/**
 * Atomically record the consumed marker (scope, timestamp, identity,
 * generation and bootId) so repeated reads or a bridge restart cannot replay
 * the same signal.
 */
export function consumeSteerInterruptSignal(signalPath, startedAt, context = {}) {
  try {
    const path = signalPath.trim();
    const entry = findSteerSignal(path, startedAt, context);
    if (!entry) return false;
    const ledger = readSteerConsumedLedger(path);
    const key = steerConsumptionKey(entry, context);
    const now = Date.now();
    ledger[key] = {
      consumed: true,
      consumedAt: now,
      bootId: asText(context.bootId),
      waitId: asText(context.waitId),
      sessionId: firstText(context.sessionId, context.conversationId, context.conversation_id),
      conversationId: firstText(context.conversationId, context.sessionId, context.conversation_id),
      generation: generationOf(context.generation),
      scope: resolveSignalScope(entry),
      signalTimestamp: parseSignalTimestamp(entry),
      reason: entry.reason ? String(entry.reason).slice(0, MAX_REASON_CHARS) : '',
    };
    const retained = Object.entries(ledger)
      .filter(([, item]) => {
        const at = Number(item && item.consumedAt);
        return !Number.isFinite(at) || now - at < LEDGER_TTL_MS;
      })
      .sort((left, right) => Number(left[1]?.consumedAt || 0) - Number(right[1]?.consumedAt || 0))
      .slice(-MAX_LEDGER_ENTRIES);
    const nextLedger = {};
    for (const [ledgerKey, item] of retained) nextLedger[ledgerKey] = item;
    nextLedger[key] = ledger[key];
    const written = writeJsonAtomic(steerConsumedPath(path), nextLedger);
    return written.ok === true;
  } catch {
    return false;
  }
}

export function resolveSteerPollMs(env = process.env, opts = {}) {
  const o = asObject(opts);
  const raw = o.pollMs ?? (env && env.DSH_BRIDGE_HOOK_STEER_POLL_MS);
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) return STEER_SIGNAL_POLL_DEFAULTS.defaultMs;
  return Math.min(
    STEER_SIGNAL_POLL_DEFAULTS.maxMs,
    Math.max(STEER_SIGNAL_POLL_DEFAULTS.minMs, Math.floor(numeric)),
  );
}

export class SteerInterruptError extends Error {
  constructor(message = 'steer interrupted') {
    super(message);
    this.name = 'SteerInterruptError';
    this.code = 'STEER_INTERRUPTED';
  }
}

export function isSteerInterruptError(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error.code === 'STEER_INTERRUPTED' || error.name === 'SteerInterruptError'),
  );
}

function verdictIsInterrupted(verdict) {
  if (verdict === true) return true;
  if (!verdict || typeof verdict !== 'object') return false;
  return (
    verdict.interrupted === true ||
    verdict.interrupt === true ||
    verdict.steer === true ||
    verdict.stop === true
  );
}

/**
 * Lightweight in-process watcher: an independent AbortController plus a
 * 250-500ms poll (or the injected test hook). Every bridge call can race
 * against `watcher.signal`, so Steer stops the first receipt, a long shard
 * HTTP request, the post-shard receipt re-read and the handoff gap alike.
 *
 * The caller owns `dispose()` (or call `start()` and always `dispose()` in a
 * finally block). Timers are unref'ed so a forgotten dispose cannot pin a CLI
 * process alive forever.
 */
export function createSteerWatcher(options = {}) {
  const opts = asObject(options);
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const controller = new AbortController();
  const pollMs = resolveSteerPollMs(env, opts);
  const signalPath = firstText(opts.signalPath) || resolveSteerSignalPath(env, opts);
  const startedAt = Number(opts.startedAt);
  const context = asObject(opts.context);
  const customCheck =
    typeof opts.checkSteerInterrupt === 'function' ? opts.checkSteerInterrupt : null;
  let interrupted = false;
  let disposed = false;
  let timer = null;
  let checking = false;

  const markInterrupted = () => {
    if (interrupted) return true;
    interrupted = true;
    if (!controller.signal.aborted) controller.abort(new SteerInterruptError());
    return true;
  };

  const check = async () => {
    if (interrupted) return true;
    if (checking) return false;
    checking = true;
    try {
      if (customCheck) {
        let verdict;
        try {
          verdict = await customCheck(context);
        } catch {
          verdict = false;
        }
        if (verdictIsInterrupted(verdict)) return markInterrupted();
        return false;
      }
      if (Number.isFinite(startedAt) && startedAt > 0) {
        if (consumeSteerInterruptSignal(signalPath, startedAt, context)) return markInterrupted();
      }
      return false;
    } finally {
      checking = false;
    }
  };

  const start = () => {
    if (timer || disposed) return api;
    timer = setInterval(() => {
      if (disposed) return;
      void check().catch(() => {});
    }, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
    return api;
  };

  const dispose = () => {
    disposed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const race = (promise) => {
    if (interrupted || controller.signal.aborted) {
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
      return Promise.reject(new SteerInterruptError());
    }
    if (!promise || typeof promise.then !== 'function') return Promise.resolve(promise);
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (typeof promise.catch === 'function') promise.catch(() => {});
        reject(new SteerInterruptError());
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };

  const api = {
    signal: controller.signal,
    controller,
    pollMs,
    signalPath,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    context,
    start,
    dispose,
    check,
    race,
    isInterrupted: () => interrupted,
    abort: () => markInterrupted(),
    markInterrupted,
  };
  return api;
}

export default {
  STEER_SIGNAL_SCHEMA_VERSION,
  STEER_SIGNAL_FILE,
  STEER_SIGNAL_POLL_DEFAULTS,
  resolveSteerSignalPath,
  resolveSteerPollMs,
  parseSignalTimestamp,
  resolveSignalScope,
  sanitizeSteerSignal,
  writeSteerSignal,
  writeSteerInterruptSignal,
  clearSteerSignal,
  readSteerSignalEntries,
  readSteerInterruptSignal,
  readSteerInterruptEntry,
  consumeSteerInterruptSignal,
  createSteerWatcher,
  SteerInterruptError,
  isSteerInterruptError,
};
