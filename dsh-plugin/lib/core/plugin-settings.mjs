/**
 * Shared bridge settings: one authoritative JSON document plus a derived,
 * read-fast snapshot.
 *
 * Layout (all files live next to each other in the resolved settings
 * directory):
 *   - `dsh-bridge-settings.json`           authoritative shared preferences;
 *   - `dsh-bridge-settings.snapshot.json`  synchronously derived effective
 *                                          values for `dsh-agy-codex`;
 *   - `dsh-agy-bridge-settings.json`       legacy name, read-only migration
 *                                          fallback only.
 *
 * Resolution order:
 *   `$DSH_BRIDGE_SETTINGS_FILE`
 *     -> `$DSH_BRIDGE_DSH_HOME/dsh-bridge-settings.json`
 *     -> `~/.dsh/dsh-bridge-settings.json`.
 *
 * The authoritative document is deliberately permissive: unknown fields from
 * other bridge ends (and `progressRules` object structure) are preserved and
 * only leaf values named by an explicit patch are changed. Process-local
 * environment variables are never persisted here.
 *
 * Zero external dependencies; Node >= 22. All writes are synchronous.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  PILOT_DEFINITIONS,
  parsePilotEnvBoolean,
  resolvePilotsState,
} from './pilot-policy.mjs';

export * from './pilot-policy.mjs';

export const SETTINGS_FILENAME = 'dsh-bridge-settings.json';
export const SNAPSHOT_FILENAME = 'dsh-bridge-settings.snapshot.json';
export const LEGACY_SETTINGS_FILENAME = 'dsh-agy-bridge-settings.json';
export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_PRESET_VERSION = 1;
export const SETTINGS_SCOPE = 'dsh-agy-codex';
export const TOKEN_USAGE_MODES = Object.freeze(['both', 'turn', 'step', 'off']);
export const DEFAULT_TOKEN_USAGE_MODE = 'both';
const PILOT_DEFAULT_PRODUCT_SCOPE = SETTINGS_SCOPE;

const RESERVED_PATCH_KEYS = new Set(['schemaVersion', 'revision', 'updatedAt', 'presetVersion']);
const SETTINGS_BATCH_CONTROL_KEYS = new Set(['expectedRevision', 'unsetKeys', 'fieldActions']);
const OFF_ALIASES = new Set(['0', 'false', 'no', 'disabled']);
const RENAME_RETRY_DELAYS_MS = Object.freeze([5, 10, 20, 40, 80]);
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST', 'EAGAIN']);

/** @param {unknown} raw */
function asObject(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/** @param {unknown} value */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item));
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = cloneValue(item);
    return copy;
  }
  return value;
}

/** @param {unknown} value @param {number} fallback */
function nonNegativeInteger(value, fallback) {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

/** @param {Record<string, unknown>|undefined|null} env @param {string} key */
function readEnvText(env, key) {
  if (!env || typeof env !== 'object') return '';
  const direct = env[key];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  const wanted = key.toLowerCase();
  for (const candidate of Object.keys(env)) {
    if (candidate.toLowerCase() !== wanted) continue;
    const value = env[candidate];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

/** @param {unknown} error */
function errorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}

function safeHomedir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

/**
 * Normalize a token-usage mode. Canonical values win; the legacy off aliases
 * (`0`/`false`/`no`/`disabled`) map to `off`; anything else uses `fallback`.
 *
 * @param {unknown} raw
 * @param {'both'|'turn'|'step'|'off'} [fallback]
 * @returns {'both'|'turn'|'step'|'off'}
 */
export function normalizeTokenUsageMode(raw, fallback = DEFAULT_TOKEN_USAGE_MODE) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim().toLowerCase();
  if (TOKEN_USAGE_MODES.includes(text)) return text;
  if (OFF_ALIASES.has(text)) return 'off';
  return fallback;
}

/**
 * Strict canonical mode check used when validating a patch or snapshot.
 *
 * @param {unknown} raw
 * @returns {'both'|'turn'|'step'|'off'|null}
 */
function canonicalTokenUsageMode(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  return TOKEN_USAGE_MODES.includes(text) ? text : null;
}

/**
 * Resolve the shared settings paths. Pure: reads environment values only.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ settingsPath: string, snapshotPath: string, legacyPath: string, directory: string }}
 */
export function resolveSettingsPaths(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const explicit = readEnvText(source, 'DSH_BRIDGE_SETTINGS_FILE');
  let settingsPath;
  if (explicit !== '') {
    settingsPath = path.resolve(explicit);
  } else {
    const dshHomeOverride = readEnvText(source, 'DSH_BRIDGE_DSH_HOME');
    const home = readEnvText(source, 'HOME') || readEnvText(source, 'USERPROFILE') || safeHomedir();
    const dshHome = dshHomeOverride !== '' ? path.resolve(dshHomeOverride) : path.join(home, '.dsh');
    settingsPath = path.join(dshHome, SETTINGS_FILENAME);
  }
  const directory = path.dirname(settingsPath);
  return {
    settingsPath,
    snapshotPath: path.join(directory, SNAPSHOT_FILENAME),
    legacyPath: path.join(directory, LEGACY_SETTINGS_FILENAME),
    directory,
  };
}

/**
 * Accept either `{ env }` / `{ settingsPath }`, a bare environment map, or no
 * options at all. Keeping this liberal makes CLI and test callers agree.
 *
 * @param {unknown} options
 */
function normalizeOptions(options) {
  const raw = asObject(options);
  if (raw.env || raw.settingsPath || raw.settingsFile || raw.paths) return raw;
  const keys = Object.keys(raw);
  if (keys.some((key) => key === 'HOME' || key === 'USERPROFILE' || key.toUpperCase().startsWith('DSH_BRIDGE_'))) {
    return { ...raw, env: raw };
  }
  return raw;
}

/** @param {Record<string, any>} options */
function pathsFromOptions(options) {
  const raw = asObject(options);
  if (raw.paths && typeof raw.paths === 'object' && typeof raw.paths.settingsPath === 'string') {
    const settingsPath = path.resolve(raw.paths.settingsPath);
    const directory = path.dirname(settingsPath);
    return {
      settingsPath,
      snapshotPath:
        typeof raw.paths.snapshotPath === 'string' && raw.paths.snapshotPath.trim() !== ''
          ? path.resolve(raw.paths.snapshotPath)
          : path.join(directory, SNAPSHOT_FILENAME),
      legacyPath:
        typeof raw.paths.legacyPath === 'string' && raw.paths.legacyPath.trim() !== ''
          ? path.resolve(raw.paths.legacyPath)
          : path.join(directory, LEGACY_SETTINGS_FILENAME),
      directory,
    };
  }
  const explicit = typeof raw.settingsPath === 'string' && raw.settingsPath.trim() !== ''
    ? raw.settingsPath
    : typeof raw.settingsFile === 'string' && raw.settingsFile.trim() !== ''
      ? raw.settingsFile
      : '';
  if (explicit !== '') {
    const settingsPath = path.resolve(explicit);
    const directory = path.dirname(settingsPath);
    return {
      settingsPath,
      snapshotPath: path.join(directory, SNAPSHOT_FILENAME),
      legacyPath: path.join(directory, LEGACY_SETTINGS_FILENAME),
      directory,
    };
  }
  return resolveSettingsPaths(raw.env && typeof raw.env === 'object' ? raw.env : process.env);
}

/**
 * Read one JSON object from disk. Never throws.
 *
 * @param {string} filePath
 * @returns {{ exists: boolean, valid: boolean, value: Record<string, any>|null, error: string|null }}
 */
function readJsonObject(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const missing = error && typeof error === 'object' && error.code === 'ENOENT';
    return {
      exists: !missing,
      code: missing ? 'MISSING' : 'UNREADABLE',
      valid: false,
      value: null,
      error: missing ? null : errorMessage(error),
    };
  }
  try {
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    if (trimmed === '') {
      return { exists: true, valid: false, value: null, error: 'settings file is empty' };
    }
    const parsed = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) {
      return { exists: true, valid: false, value: null, error: 'settings root must be a JSON object' };
    }
    if (Object.hasOwn(parsed, 'schemaVersion') && parsed.schemaVersion !== SETTINGS_SCHEMA_VERSION) {
      return { exists: true, valid: false, value: null, code: 'UNSUPPORTED_SCHEMA', error: 'unsupported settings schemaVersion' };
    }
    return { exists: true, valid: true, value: parsed, error: null };
  } catch (error) {
    return { exists: true, valid: false, value: null, error: errorMessage(error) };
  }
}

/**
 * Fill known metadata defaults without discarding unknown fields or object
 * structure.
 *
 * @param {unknown} raw
 * @param {{ fallbackUpdatedAt?: string|null }} [options]
 */
function normalizeSettingsDocument(raw, options = {}) {
  const document = cloneValue(asObject(raw));
  if (!Number.isInteger(document.schemaVersion) || document.schemaVersion < 0) {
    document.schemaVersion = SETTINGS_SCHEMA_VERSION;
  }
  if (!Number.isInteger(document.revision) || document.revision < 0) document.revision = 0;
  if (!Number.isInteger(document.presetVersion) || document.presetVersion < 0) {
    document.presetVersion = SETTINGS_PRESET_VERSION;
  }
  if (typeof document.updatedAt !== 'string' || document.updatedAt.trim() === '') {
    const fallback = typeof options.fallbackUpdatedAt === 'string' && options.fallbackUpdatedAt.trim() !== ''
      ? options.fallbackUpdatedAt
      : null;
    document.updatedAt = fallback;
  }
  if (!Object.prototype.hasOwnProperty.call(document, 'tokenUsageMode')) {
    document.tokenUsageMode = DEFAULT_TOKEN_USAGE_MODE;
  } else {
    document.tokenUsageMode = normalizeTokenUsageMode(document.tokenUsageMode);
  }
  return document;
}

/**
 * Attach metadata without making it part of the JSON document shape.
 *
 * @param {Record<string, any>} document
 * @param {Record<string, any>} meta
 */
function attachMeta(document, meta) {
  for (const [key, value] of Object.entries(meta)) {
    try {
      Object.defineProperty(document, key, {
        value,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    } catch {
      /* metadata is diagnostic only */
    }
  }
  return document;
}

/**
 * Read the shared settings without writing anything. The returned object is
 * the authoritative document (unknown fields preserved) with known defaults
 * applied; metadata such as `source` / `settingsPath` is non-enumerable.
 *
 * Legacy `dsh-agy-bridge-settings.json` is consulted only when the new file is
 * missing, and only in the same resolved directory (the single trusted source).
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   settingsPath?: string,
 *   settingsFile?: string,
 *   paths?: { settingsPath?: string, snapshotPath?: string, legacyPath?: string },
 * } | Record<string, string|undefined>} [options]
 * @returns {Record<string, any>}
 */
export function readSharedSettings(options = {}) {
  const normalized = normalizeOptions(options);
  const paths = pathsFromOptions(normalized);
  const current = readJsonObject(paths.settingsPath);
  if (current.exists) {
    if (!current.valid) {
      return attachMeta(normalizeSettingsDocument({}), {
        exists: true,
        valid: false,
        source: 'settings',
        error: current.error,
        legacy: false,
        legacyError: null,
        migrated: false,
        settingsPath: paths.settingsPath,
        snapshotPath: paths.snapshotPath,
        legacyPath: paths.legacyPath,
      });
    }
    return attachMeta(normalizeSettingsDocument(current.value), {
      exists: true,
      valid: true,
      source: 'settings',
      error: null,
      legacy: false,
      legacyError: null,
      migrated: false,
      settingsPath: paths.settingsPath,
      snapshotPath: paths.snapshotPath,
      legacyPath: paths.legacyPath,
    });
  }

  const legacy = readJsonObject(paths.legacyPath);
  if (legacy.exists && legacy.valid) {
    return attachMeta(normalizeSettingsDocument(legacy.value), {
      exists: false,
      valid: true,
      source: 'legacy',
      error: null,
      legacy: true,
      legacyError: null,
      migrated: true,
      settingsPath: paths.settingsPath,
      snapshotPath: paths.snapshotPath,
      legacyPath: paths.legacyPath,
    });
  }

  return attachMeta(normalizeSettingsDocument({}), {
    exists: false,
    valid: true,
    source: 'default',
    error: null,
    legacy: false,
    legacyError: legacy.exists ? legacy.error : null,
    migrated: false,
    settingsPath: paths.settingsPath,
    snapshotPath: paths.snapshotPath,
    legacyPath: paths.legacyPath,
  });
}

/**
 * @param {Record<string, any>} document
 * @param {{ fallbackUpdatedAt?: string }} [options]
 */
function buildSnapshot(document, options = {}) {
  const source = normalizeSettingsDocument(document, {
    fallbackUpdatedAt: options.fallbackUpdatedAt,
  });
  const updatedAt =
    typeof source.updatedAt === 'string' && source.updatedAt.trim() !== ''
      ? source.updatedAt
      : new Date().toISOString();
  const values = resolveHookValues(source);
  const progressRules = resolveSharedProgressRules(source);
  if (progressRules !== undefined) values.progressRules = cloneValue(progressRules);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    revision: source.revision,
    presetVersion: source.presetVersion,
    scope: SETTINGS_SCOPE,
    updatedAt,
    values,
  };
}

/**
 * Build the snapshot shape without writing it.
 *
 * @param {Record<string, any>} document
 * @param {{ fallbackUpdatedAt?: string }} [options]
 */
export function buildSharedSettingsSnapshot(document, options = {}) {
  return buildSnapshot(document, options);
}

/**
 * Read the derived snapshot. Returns `null` when missing or malformed.
 *
 * @param {Parameters<typeof readSharedSettings>[0]} [options]
 * @returns {Record<string, any>|null}
 */
export function readSharedSettingsSnapshot(options = {}) {
  const normalized = normalizeOptions(options);
  const paths = pathsFromOptions(normalized);
  const result = readJsonObject(paths.snapshotPath);
  if (!result.exists || !result.valid) return null;
  const snapshot = result.value;
  if (snapshot.schemaVersion !== SETTINGS_SCHEMA_VERSION) return null;
  if (snapshot.scope !== SETTINGS_SCOPE) return null;
  if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) return null;
  if (!Number.isInteger(snapshot.presetVersion) || snapshot.presetVersion < 0) return null;
  if (typeof snapshot.updatedAt !== 'string') return null;
  if (!isPlainObject(snapshot.values)) return null;
  if (canonicalTokenUsageMode(snapshot.values.tokenUsageMode) === null) return null;
  return cloneValue(snapshot);
}

/** @param {unknown} ms */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Number(ms) || 0));
  } catch {
    /* best-effort backoff only */
  }
}

/** @param {unknown} error @param {string} targetPath */
function writeFailure(error, targetPath) {
  return {
    ok: false,
    code: 'WRITE_FAILED',
    targetPath,
    error: errorMessage(error),
    errorCode: error && typeof error === 'object' && error.code ? String(error.code) : '',
  };
}

/**
 * Atomically write one JSON document.
 *
 * The temporary file is created in the same directory with a unique name,
 * flushed with `fsync`, and closed before `rename` replaces the target. A
 * small bounded backoff handles transient Windows sharing violations. On any
 * failure the original target is left untouched and `WRITE_FAILED` is
 * returned.
 *
 * `options.atomicWriter` is an optional injection hook used by tests; it
 * receives `(targetPath, value, { kind })`.
 *
 * @param {string} targetPath
 * @param {unknown} value
 * @param {{ atomicWriter?: Function, writeKind?: string }} [options]
 * @returns {{ ok: boolean, code: string, targetPath: string, error?: string, errorCode?: string, attempts?: number }}
 */
export function writeJsonAtomic(targetPath, value, options = {}) {
  const opts = asObject(options);
  const target = typeof targetPath === 'string' ? targetPath : '';
  if (target === '') return writeFailure(new Error('target path is empty'), target);

  if (typeof opts.atomicWriter === 'function') {
    try {
      const custom = opts.atomicWriter(target, value, {
        kind: typeof opts.writeKind === 'string' ? opts.writeKind : 'settings',
        filePath: target,
      });
      if (custom && typeof custom === 'object') {
        if (custom.ok === true) {
          return {
            ok: true,
            code: 'OK',
            targetPath: target,
            attempts: Number.isInteger(custom.attempts) ? custom.attempts : 1,
          };
        }
        return {
          ok: false,
          code: typeof custom.code === 'string' && custom.code !== '' ? custom.code : 'WRITE_FAILED',
          targetPath: target,
          error: typeof custom.error === 'string' ? custom.error : 'injected writer failure',
          errorCode: typeof custom.errorCode === 'string' ? custom.errorCode : '',
          attempts: Number.isInteger(custom.attempts) ? custom.attempts : 0,
        };
      }
      return writeFailure(new Error('injected writer returned no result'), target);
    } catch (error) {
      return writeFailure(error, target);
    }
  }

  const directory = path.dirname(target);
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    return writeFailure(error, target);
  }

  let temporaryPath = '';
  let descriptor = null;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = path.join(
        directory,
        `.${path.basename(target)}.${process.pid}.${Date.now().toString(36)}.${randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        descriptor = fs.openSync(candidate, 'wx');
        temporaryPath = candidate;
        break;
      } catch (error) {
        if (error && error.code === 'EEXIST' && attempt < 4) continue;
        return writeFailure(error, target);
      }
    }
    if (descriptor === null || temporaryPath === '') {
      return writeFailure(new Error('unable to allocate a unique temporary file'), target);
    }

    const serialized = JSON.stringify(value, null, 2);
    if (typeof serialized !== 'string') {
      return writeFailure(new Error('value is not JSON serializable'), target);
    }
    fs.writeFileSync(descriptor, `${serialized}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;

    let lastError = null;
    let attempts = 0;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      attempts = attempt + 1;
      try {
        fs.renameSync(temporaryPath, target);
        return { ok: true, code: 'OK', targetPath: target, attempts };
      } catch (error) {
        lastError = error;
        const code = error && typeof error === 'object' ? String(error.code || '') : '';
        if (attempt >= RENAME_RETRY_DELAYS_MS.length || !RETRYABLE_RENAME_CODES.has(code)) break;
        sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
      }
    }
    const failure = writeFailure(lastError || new Error('rename failed'), target);
    failure.attempts = attempts;
    return failure;
  } catch (error) {
    const failure = writeFailure(error, target);
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        /* already closed or never opened */
      }
    }
    return failure;
  } finally {
    if (temporaryPath !== '') {
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      } catch {
        /* the temporary file may already have been renamed */
      }
    }
  }
}

/**
 * Recursively merge leaf values. Plain objects are merged key by key (so
 * `progressRules` structure and unknown end fields survive), while scalars and
 * arrays replace the previous value.
 *
 * @param {Record<string, any>} target
 * @param {Record<string, any>} patch
 */
function mergeLeafPatch(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(target[key])) {
      mergeLeafPatch(target[key], value);
    } else {
      target[key] = cloneValue(value);
    }
  }
}

/**
 * @param {Record<string, any>} paths
 * @returns {{ ok: boolean, code?: string, error?: string, source?: string, raw?: Record<string, any>, revision?: number }}
 */
// Serialize the revision check, document commit and derived snapshot across hosts.
function withSettingsLock(settingsPath, commit) {
  const lock = settingsPath + '.lock';
  const owner = { pid: process.pid, bootId: randomUUID() };
  const deadline = Date.now() + 5000;
  let openRetries = 0;
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    while (true) {
      try {
        fs.writeFileSync(lock, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
        break;
      } catch (error) {
        // On Windows an exclusive open can report EPERM while the previous
        // owner releases its file. Only retry before acquiring the lock.
        if (error.code !== 'EEXIST') {
          if (error.syscall !== 'open' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) ||
              openRetries >= 4 || Date.now() >= deadline) throw error;
          sleepSync(5 * 2 ** openRetries++);
          continue;
        }
        openRetries = 0;
        if (reapDeadWriter(lock)) continue;
        if (Date.now() >= deadline) {
          return { ok: false, code: 'LOCK_TIMEOUT', error: 'settings writer is busy' };
        }
        sleepSync(10);
      }
    }
  } catch (error) {
    return { ok: false, code: 'WRITE_FAILED', error: error.message, preserved: true };
  }
  try {
    return commit();
  } finally {
    try {
      if (JSON.parse(fs.readFileSync(lock, 'utf8')).bootId === owner.bootId) fs.unlinkSync(lock);
    } catch { /* Never remove another writer's lock. */ }
  }
}

// Multiple waiters may have observed the same dead PID. Only the elected
// reaper may unlink, after verifying the exact owner again under the claim.
function reapDeadWriter(lock) {
  const claim = lock + '.reap';
  try {
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.bootId) return false;
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      if (error.code !== 'ESRCH') return false;
    }
    fs.writeFileSync(claim, '', { flag: 'wx', mode: 0o600 });
    try {
      if (JSON.parse(fs.readFileSync(lock, 'utf8')).bootId !== owner.bootId) return false;
      fs.unlinkSync(lock);
      return true;
    } finally {
      fs.unlinkSync(claim);
    }
  } catch {
    // Another process may still be writing its lock or have just released it.
    return false;
  }
}

// Resolve only persisted inputs. Each hook applies its own process environment.
function resolveHookValues(document) {
  const preset = unifiedReadBasePreset(document);
  const saved = (key) => unifiedResolveSavedValue(document, key, preset).value;
  return {
    tokenUsageMode: normalizeTokenUsageMode(saved('tokenUsageMode')),
    softWarnTokens: saved('modeBudget.softWarnTokens'),
    hardStopTokens: saved('modeBudget.maxContextTokens'),
    readGuardDedup: saved('modeBudget.readDedupe') !== false,
  };
}

function loadWriteBaseline(paths) {
  const current = readJsonObject(paths.settingsPath);
  if (current.exists) {
    if (!current.valid) {
      return { ok: false, code: current.code || 'INVALID_JSON', error: current.error || 'settings file is invalid' };
    }
    return {
      ok: true,
      source: 'settings',
      raw: current.value,
      revision: nonNegativeInteger(current.value.revision, 0),
    };
  }

  const legacy = readJsonObject(paths.legacyPath);
  if (legacy.exists && !legacy.valid) {
    return { ok: false, code: legacy.code || 'INVALID_JSON', error: legacy.error };
  }
  if (legacy.exists && legacy.valid) {
    return {
      ok: true,
      source: 'legacy',
      raw: legacy.value,
      revision: nonNegativeInteger(legacy.value.revision, 0),
    };
  }
  return { ok: true, source: 'default', raw: {}, revision: 0 };
}

/** @param {unknown} patch @param {Record<string, any>} options */
function validatePatch(patch, options) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_PATCH', error: 'patch must be a JSON object' };
  }
  const unifiedValidation = validateUnifiedSettingsPatch(patch);
  if (!unifiedValidation.ok) return unifiedValidation;
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return { ok: false, code: 'INVALID_PATCH', error: 'patch must contain at least one leaf field' };
  }
  const clean = {};
  for (const key of keys) {
    if (RESERVED_PATCH_KEYS.has(key)) {
      return { ok: false, code: 'INVALID_PATCH', error: `field "${key}" is managed by the store` };
    }
    if (SETTINGS_BATCH_CONTROL_KEYS.has(key)) continue;
    const value = patch[key];
    if (value === undefined) continue;
    if (key === 'preset') {
      clean.basePreset = String(value).trim().toLowerCase();
      continue;
    }
    if (key === 'tokenUsageMode') {
      const mode = canonicalTokenUsageMode(value);
      if (mode === null) {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: key,
          error: `tokenUsageMode must be one of ${TOKEN_USAGE_MODES.join(' / ')}`,
        };
      }
      clean[key] = mode;
      continue;
    }
    if (key === 'progressRules') {
      if (!(value === null || typeof value === 'boolean' || Array.isArray(value) || isPlainObject(value))) {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: key,
          error: 'progressRules must be true, false, null, an array, or an object',
        };
      }
      clean[key] = cloneValue(value);
      continue;
    }
    clean[key] = cloneValue(value);
  }
  const hasUnsetKeys = Array.isArray(patch.unsetKeys) && patch.unsetKeys.length > 0;
  const hasFieldActions = Array.isArray(patch.fieldActions) && patch.fieldActions.length > 0;
  if (Object.keys(clean).length === 0 && !hasUnsetKeys && !hasFieldActions) {
    return { ok: false, code: 'INVALID_PATCH', error: 'patch contains no leaf fields' };
  }

  const optionHasExpected =
    Object.prototype.hasOwnProperty.call(options, 'expectedRevision') &&
    options.expectedRevision !== undefined &&
    options.expectedRevision !== null;
  const patchHasExpected = patch.expectedRevision !== undefined && patch.expectedRevision !== null;
  const hasExpected = optionHasExpected || patchHasExpected;
  if (hasExpected) {
    const expected = Number(optionHasExpected ? options.expectedRevision : patch.expectedRevision);
    if (!Number.isInteger(expected) || expected < 0) {
      return { ok: false, code: 'INVALID_REVISION', error: 'expectedRevision must be a non-negative integer' };
    }
    return {
      ok: true,
      clean,
      unsetKeys: Array.isArray(patch.unsetKeys) ? patch.unsetKeys.slice() : [],
      fieldActions: Array.isArray(patch.fieldActions) ? cloneValue(patch.fieldActions) : [],
      hasExpected: true,
      expectedRevision: expected,
    };
  }
  return {
    ok: true,
    clean,
    unsetKeys: Array.isArray(patch.unsetKeys) ? patch.unsetKeys.slice() : [],
    fieldActions: Array.isArray(patch.fieldActions) ? cloneValue(patch.fieldActions) : [],
    hasExpected: false,
    expectedRevision: null,
  };
}

/**
 * Apply an explicit leaf patch to the shared settings and synchronously derive
 * the effective snapshot.
 *
 * Revision semantics: a successful patch increments `revision` by one. When
 * `expectedRevision` is supplied and differs from the on-disk value the call
 * returns `REVISION_CONFLICT` without writing anything.
 *
 * @param {Record<string, any>} patch
 * @param {{
 *   expectedRevision?: number,
 *   env?: Record<string, string|undefined>,
 *   settingsPath?: string,
 *   settingsFile?: string,
 *   atomicWriter?: Function,
 * } | Record<string, string|undefined>} [options]
 * @returns {Record<string, any>}
 */
export function patchSharedSettings(patch, options = {}) {
  const normalized = normalizeOptions(options);
  const paths = pathsFromOptions(normalized);
  const validation = validatePatch(normalizeOverridePatch(patch), normalized);
  if (!validation.ok) return { ...validation, settingsPath: paths.settingsPath };
  return withSettingsLock(paths.settingsPath, () => commitPatch(validation, normalized, paths));
}

function commitPatch(validation, normalized, paths) {

  const baseline = loadWriteBaseline(paths);
  if (!baseline.ok) {
    return {
      ok: false,
      code: baseline.code,
      error: baseline.error,
      settingsPath: paths.settingsPath,
    };
  }
  const currentRevision = baseline.revision;

  if (validation.hasExpected && validation.expectedRevision !== currentRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      expectedRevision: validation.expectedRevision,
      actualRevision: currentRevision,
      revision: currentRevision,
      settingsPath: paths.settingsPath,
      error: `settings revision conflict: expected ${validation.expectedRevision}, found ${currentRevision}`,
    };
  }

  let nextDocument = cloneValue(baseline.raw);
  const replaceFields = new Set();
  if (Array.isArray(normalized.replaceFields)) {
    for (const field of normalized.replaceFields) {
      if (typeof field === 'string' && field.trim() !== '') replaceFields.add(field.trim());
    }
  }
  const leafPatch = { ...validation.clean };
  const unsetKeys = Array.isArray(validation.unsetKeys) ? validation.unsetKeys : [];
  const fieldActions = Array.isArray(validation.fieldActions) ? validation.fieldActions : [];

  // Batch control: pinnedKeys is an explicit replacement of the pin list.
  if (Object.prototype.hasOwnProperty.call(leafPatch, 'pinnedKeys')) {
    unifiedWritePinnedKeys(nextDocument, unifiedNormalizePinnedKeys(leafPatch.pinnedKeys));
    delete leafPatch.pinnedKeys;
  }
  // Pin-side effects from fieldActions must be visible to the preset switch so
  // a pinned value survives a simultaneous preset change.
  for (const action of fieldActions) {
    const type = unifiedFieldActionType(action);
    if (type === 'pin') unifiedAddPinnedKey(nextDocument, action.key);
    else if (type === 'unpin' || type === 'inherit') unifiedRemovePinnedKey(nextDocument, action.key);
  }

  const hasBasePreset = Object.prototype.hasOwnProperty.call(leafPatch, 'basePreset');
  const basePreset = hasBasePreset ? leafPatch.basePreset : null;
  if (hasBasePreset) delete leafPatch.basePreset;
  if (hasBasePreset) {
    nextDocument = applyPresetSwitch(nextDocument, basePreset);
  }

  // fieldActions: override / pin / unpin / inherit (restore is a legacy alias).
  for (const action of fieldActions) {
    const type = unifiedFieldActionType(action);
    const key = action.key;
    if (type === 'inherit') {
      unifiedRemoveInheritance(nextDocument, key);
    } else if (type === 'unpin') {
      unifiedRemovePinnedKey(nextDocument, key);
    } else if (type === 'pin') {
      let value = action.value;
      if (value === undefined || value === null) {
        const baseInfo = unifiedReadBasePreset(nextDocument);
        value = unifiedResolveSavedValue(nextDocument, key, baseInfo).value;
      }
      if (value !== undefined) unifiedSetOverrideValue(nextDocument, key, value);
      unifiedAddPinnedKey(nextDocument, key);
    } else {
      if (action.value === undefined || action.value === null) {
        unifiedRemoveInheritance(nextDocument, key);
      } else {
        unifiedSetOverrideValue(nextDocument, key, action.value);
      }
    }
  }

  // overrides are merged key by key; null/undefined deletes that key.
  if (Object.prototype.hasOwnProperty.call(leafPatch, 'overrides')) {
    if (unifiedIsPlainObject(leafPatch.overrides)) {
      unifiedApplyOverrideEntries(nextDocument, leafPatch.overrides);
    }
    delete leafPatch.overrides;
  }
  for (const key of unsetKeys) {
    if (typeof key === 'string' && key.trim() !== '') unifiedRemoveInheritance(nextDocument, key.trim());
  }

  for (const field of replaceFields) {
    if (field === 'overrides') continue;
    if (!Object.prototype.hasOwnProperty.call(leafPatch, field)) continue;
    if (RESERVED_PATCH_KEYS.has(field)) continue;
    nextDocument[field] = cloneValue(leafPatch[field]);
    delete leafPatch[field];
  }
  mergeLeafPatch(nextDocument, leafPatch);
  nextDocument.schemaVersion = SETTINGS_SCHEMA_VERSION;
  nextDocument.revision = currentRevision + 1;
  nextDocument.presetVersion = Number.isInteger(baseline.raw.presetVersion) && baseline.raw.presetVersion >= 0
    ? baseline.raw.presetVersion
    : SETTINGS_PRESET_VERSION;
  nextDocument.updatedAt = new Date().toISOString();
  if (!Object.prototype.hasOwnProperty.call(nextDocument, 'tokenUsageMode')) {
    nextDocument.tokenUsageMode = DEFAULT_TOKEN_USAGE_MODE;
  } else {
    nextDocument.tokenUsageMode = normalizeTokenUsageMode(nextDocument.tokenUsageMode);
  }

  const write = writeJsonAtomic(paths.settingsPath, nextDocument, {
    atomicWriter: normalized.atomicWriter,
    writeKind: 'settings',
  });
  if (!write.ok) {
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: write.error,
      errorCode: write.errorCode,
      settingsPath: paths.settingsPath,
      revision: currentRevision,
      preserved: true,
      source: baseline.source,
    };
  }

  const snapshot = buildSnapshot(nextDocument);
  const snapshotWrite = writeJsonAtomic(paths.snapshotPath, snapshot, {
    atomicWriter: normalized.atomicWriter,
    writeKind: 'snapshot',
  });

  return {
    ok: true,
    code: 'OK',
    revision: nextDocument.revision,
    previousRevision: currentRevision,
    settingsPath: paths.settingsPath,
    snapshotPath: paths.snapshotPath,
    source: baseline.source,
    legacyMigrated: baseline.source === 'legacy',
    document: nextDocument,
    snapshot: snapshotWrite.ok ? snapshot : null,
    snapshotWritten: snapshotWrite.ok,
    ...(snapshotWrite.ok
      ? {}
      : {
          snapshotCode: 'WRITE_FAILED',
          snapshotError: snapshotWrite.error,
        }),
  };
}

/** @param {Record<string, any>} a @param {Record<string, any>} b */
function sameSnapshot(a, b) {
  if (!a || !b) return false;
  return (
    a.schemaVersion === b.schemaVersion &&
    a.revision === b.revision &&
    a.presetVersion === b.presetVersion &&
    a.scope === b.scope &&
    a.updatedAt === b.updatedAt &&
    isDeepStrictEqual(a.values, b.values)
  );
}

/**
 * Validate the existing snapshot against the truth source and rebuild it when
 * missing, malformed, stale, or produced from a different source revision.
 * Only the snapshot is written; the authoritative settings file is untouched.
 *
 * @param {Parameters<typeof readSharedSettings>[0]} [options]
 */
export function ensureSharedSettingsSnapshot(options = {}) {
  const normalized = normalizeOptions(options);
  const paths = pathsFromOptions(normalized);
  const document = readSharedSettings(normalized);
  if (document.source === 'settings' && document.valid === false) {
    return {
      ok: false,
      code: 'INVALID_SETTINGS',
      error: document.error || 'settings file is invalid',
      snapshotPath: paths.snapshotPath,
      rebuilt: false,
    };
  }
  const hasSource = document.source === 'settings' || document.source === 'legacy';
  if (!hasSource) {
    return {
      ok: true,
      code: 'NO_SETTINGS',
      snapshotPath: paths.snapshotPath,
      rebuilt: false,
      reason: 'no-settings',
      snapshot: null,
    };
  }

  const existing = readSharedSettingsSnapshot(normalized);
  const fallbackUpdatedAt =
    existing && typeof existing.updatedAt === 'string' && existing.updatedAt.trim() !== ''
      ? existing.updatedAt
      : undefined;
  const expected = buildSnapshot(document, { fallbackUpdatedAt });
  if (existing && sameSnapshot(existing, expected)) {
    return {
      ok: true,
      code: 'OK',
      snapshotPath: paths.snapshotPath,
      rebuilt: false,
      reason: 'up-to-date',
      snapshot: existing,
    };
  }

  const write = writeJsonAtomic(paths.snapshotPath, expected, {
    atomicWriter: normalized.atomicWriter,
    writeKind: 'snapshot',
  });
  if (!write.ok) {
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: write.error,
      errorCode: write.errorCode,
      snapshotPath: paths.snapshotPath,
      rebuilt: false,
      snapshot: expected,
    };
  }
  return {
    ok: true,
    code: 'OK',
    snapshotPath: paths.snapshotPath,
    rebuilt: true,
    reason: 'rebuilt',
    snapshot: expected,
  };
}

/**
 * Unconditionally rebuild the snapshot from the current truth source (or from
 * defaults when no settings exist yet). The authoritative file is read-only.
 *
 * @param {Parameters<typeof readSharedSettings>[0]} [options]
 */
export function rebuildSharedSettingsSnapshot(options = {}) {
  const normalized = normalizeOptions(options);
  const paths = pathsFromOptions(normalized);
  const document = readSharedSettings(normalized);
  if (document.source === 'settings' && document.valid === false) {
    return {
      ok: false,
      code: 'INVALID_SETTINGS',
      error: document.error || 'settings file is invalid',
      snapshotPath: paths.snapshotPath,
      rebuilt: false,
    };
  }
  const existing = readSharedSettingsSnapshot(normalized);
  const fallbackUpdatedAt =
    existing && typeof existing.updatedAt === 'string' && existing.updatedAt.trim() !== ''
      ? existing.updatedAt
      : undefined;
  const snapshot = buildSnapshot(document, { fallbackUpdatedAt });
  const write = writeJsonAtomic(paths.snapshotPath, snapshot, {
    atomicWriter: normalized.atomicWriter,
    writeKind: 'snapshot',
  });
  if (!write.ok) {
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: write.error,
      errorCode: write.errorCode,
      snapshotPath: paths.snapshotPath,
      rebuilt: false,
      snapshot,
    };
  }
  return {
    ok: true,
    code: 'OK',
    snapshotPath: paths.snapshotPath,
    rebuilt: true,
    reason: 'rebuilt',
    snapshot,
  };
}

/* ------------------------------------------------------------------ *
 * C1 unified settings model
 *
 * Self-contained (no extra imports) and kept byte-identical with the
 * plugin-settings module of the sibling bridge repository.
 *
 * Document shape additions (all optional, legacy documents keep working):
 *   basePreset   'economy' | 'balanced' | 'turbo'
 *   overrides    sparse leaf overrides keyed by field key (object form kept
 *                as-is so `progressRules` and unknown fields are not flattened)
 *   pinnedKeys   string[] of field keys that survive a preset switch even
 *                when their value equals the current preset value
 *
 * Resolution precedence for field views: env > override > preset > default.
 * `previewPresetSwitch` previews a switch without writing anything.
 * ------------------------------------------------------------------ */

const UNIFIED_PRESET_ORDER = Object.freeze(['economy', 'balanced', 'turbo']);
const UNIFIED_GROUP_ORDER = Object.freeze([
  'mode_budget',
  'collab_wait',
  'model_scene',
  'security_perms',
  'diagnostics',
]);
const UNIFIED_GROUP_META = Object.freeze({
  mode_budget: Object.freeze({
    id: 'mode_budget',
    label: '工作模式与预算',
    description: '行为预设、上下文预算、读去重/工具打包/思考轮次与端级预算。',
    advanced: false,
  }),
  collab_wait: Object.freeze({
    id: 'collab_wait',
    label: '协作与等待',
    description: '等待、轮询、提问防抖、互审超时与进度通报规则。',
    advanced: false,
  }),
  model_scene: Object.freeze({
    id: 'model_scene',
    label: '模型与场景',
    description: '默认模型、端级模型与场景路由。',
    advanced: false,
  }),
  security_perms: Object.freeze({
    id: 'security_perms',
    label: '安全与权限',
    description: '审批、沙箱、工作区边界与只读根策略；预设不会放宽这些字段。',
    advanced: false,
  }),
  diagnostics: Object.freeze({
    id: 'diagnostics',
    label: '连接与诊断',
    description: '端点安装/可用状态、双端文案与诊断开关。',
    advanced: true,
  }),
});
const UNIFIED_ENDPOINT_ORDER = Object.freeze(['dsh', 'agy', 'codex']);
const UNIFIED_ENDPOINT_LABELS = Object.freeze({ dsh: 'DSH', agy: 'AGY', codex: 'Codex' });
const UNIFIED_ENDPOINT_STATUSES = Object.freeze([
  'installed',
  'not_installed',
  'offline',
  'unauthorized',
  'unsupported',
]);
const UNIFIED_STATUS_LABELS = Object.freeze({
  installed: '已安装可用',
  not_installed: '未安装',
  offline: '离线',
  unauthorized: '未授权',
  unsupported: '不受支持',
});
const UNIFIED_STATUS_MESSAGES = Object.freeze({
  installed: '端点已安装并可正常调用。',
  not_installed: '未检测到该端点，相关设置已自适应隐藏或降级。',
  offline: '端点已安装但当前离线或不可达。',
  unauthorized: '端点已安装但尚未完成授权。',
  unsupported: '端点版本或能力暂不受支持。',
});
const UNIFIED_APPLIES_WHEN = Object.freeze(['immediate', 'next_turn', 'restart']);
const UNIFIED_TOKEN_USAGE_MODES = Object.freeze(['both', 'turn', 'step', 'off']);
const UNIFIED_SOURCE_VALUES = Object.freeze(['env', 'override', 'preset', 'default']);

const UNIFIED_PRESET_VALUES = Object.freeze({
  economy: Object.freeze({
    'modeBudget.maxRounds': 3,
    'modeBudget.maxToolCallsPerTurn': 8,
    'modeBudget.maxContextTokens': 80000,
    'modeBudget.softWarnTokens': 40000,
    'modeBudget.readDedupe': true,
    'modeBudget.toolPacking': true,
    'modeBudget.reduceThinkingRounds': true,
    'modeBudget.rateLimitNudgeAfterCalls': 4,
    'modeBudget.repoSwitchNudgeAfterTokens': 30000,
    'collabWait.maxWaitMs': 60000,
    'collabWait.pollIntervalMs': 1500,
    'collabWait.autoContinue': false,
    'collabWait.peerReviewTimeoutMs': 30000,
    'modelScene.defaultModel': 'auto',
    'modelScene.agyModel': 'auto',
    'modelScene.codexModel': 'auto',
    'modelScene.sceneRouting': 'economy',
    'modelScene.fallbackToOtherEndpoint': false,
    'securityPerms.approvalPolicy': 'never',
    'securityPerms.sandboxMode': 'read-only',
    'securityPerms.allowWriteOutsideWorkspace': false,
    'securityPerms.requireExplicitGrant': true,
    'securityPerms.allowedWorkspacesMode': 'registered_only',
    'securityPerms.readOnlyRootsMode': 'strict',
  }),
  balanced: Object.freeze({
    'modeBudget.maxRounds': 6,
    'modeBudget.maxToolCallsPerTurn': 16,
    'modeBudget.maxContextTokens': 120000,
    'modeBudget.softWarnTokens': 65000,
    'modeBudget.readDedupe': true,
    'modeBudget.toolPacking': true,
    'modeBudget.reduceThinkingRounds': true,
    'modeBudget.rateLimitNudgeAfterCalls': 8,
    'modeBudget.repoSwitchNudgeAfterTokens': 65000,
    'collabWait.maxWaitMs': 120000,
    'collabWait.pollIntervalMs': 2000,
    'collabWait.autoContinue': false,
    'collabWait.peerReviewTimeoutMs': 60000,
    'modelScene.defaultModel': 'auto',
    'modelScene.agyModel': 'auto',
    'modelScene.codexModel': 'auto',
    'modelScene.sceneRouting': 'balanced',
    'modelScene.fallbackToOtherEndpoint': false,
    'securityPerms.approvalPolicy': 'never',
    'securityPerms.sandboxMode': 'read-only',
    'securityPerms.allowWriteOutsideWorkspace': false,
    'securityPerms.requireExplicitGrant': true,
    'securityPerms.allowedWorkspacesMode': 'registered_only',
    'securityPerms.readOnlyRootsMode': 'strict',
  }),
  turbo: Object.freeze({
    'modeBudget.maxRounds': 10,
    'modeBudget.maxToolCallsPerTurn': 24,
    'modeBudget.maxContextTokens': 150000,
    'modeBudget.softWarnTokens': 80000,
    'modeBudget.readDedupe': true,
    'modeBudget.toolPacking': true,
    'modeBudget.reduceThinkingRounds': true,
    'modeBudget.rateLimitNudgeAfterCalls': 16,
    'modeBudget.repoSwitchNudgeAfterTokens': 120000,
    'collabWait.maxWaitMs': 300000,
    'collabWait.pollIntervalMs': 3000,
    'collabWait.autoContinue': false,
    'collabWait.peerReviewTimeoutMs': 120000,
    'modelScene.defaultModel': 'auto',
    'modelScene.agyModel': 'auto',
    'modelScene.codexModel': 'auto',
    'modelScene.sceneRouting': 'turbo',
    'modelScene.fallbackToOtherEndpoint': true,
    'securityPerms.approvalPolicy': 'never',
    'securityPerms.sandboxMode': 'read-only',
    'securityPerms.allowWriteOutsideWorkspace': false,
    'securityPerms.requireExplicitGrant': true,
    'securityPerms.allowedWorkspacesMode': 'registered_only',
    'securityPerms.readOnlyRootsMode': 'strict',
  }),
});

/**
 * Behavior presets. The high-speed preset relaxes rate-limit / repo-switch
 * nudges only; the cost-reduction basics (`readDedupe`, `toolPacking`,
 * `reduceThinkingRounds`) stay forced-on in every preset.
 *
 * @type {Record<'economy'|'balanced'|'turbo', { id: string, label: string, name: string, description: string, values: Readonly<Record<string, unknown>> }>}
 */
export const SETTINGS_PRESETS = Object.freeze({
  economy: Object.freeze({
    id: 'economy',
    label: '尽量省',
    name: '尽量省',
    description: '先读较短的历史回复，AGY 更早提醒交接。',
    values: UNIFIED_PRESET_VALUES.economy,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '正常用',
    name: '正常用',
    description: '保持常规阅读篇幅和提醒时间。',
    values: UNIFIED_PRESET_VALUES.balanced,
  }),
  turbo: Object.freeze({
    id: 'turbo',
    label: '少做限制',
    name: '少做限制',
    description: '少截短历史回复，AGY 更晚提醒交接，可能多用一些额度。',
    values: UNIFIED_PRESET_VALUES.turbo,
  }),
});

/**
 * Field catalog. Labels/types/options are display metadata; the public field
 * view objects keep exactly the seven required enumerable keys and expose this
 * metadata through non-enumerable properties and `resolveSettingsView().meta`.
 */
const UNIFIED_FIELD_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'basePreset',
    group: 'mode_budget',
    label: '默认用量偏好',
    description: '调整读取 DSH 长回复时的篇幅和长会话交接提醒。保留单独设置的应用、模型和权限。',
    type: 'select',
    default: 'balanced',
    options: UNIFIED_PRESET_ORDER,
    env: Object.freeze(['DSH_BRIDGE_PRESET', 'DSH_BRIDGE_BASE_PRESET']),
    envKind: 'preset',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.maxRounds',
    group: 'mode_budget',
    label: '最大思考轮次',
    description: '单轮任务允许的最大推理轮次。',
    type: 'number',
    default: 6,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.maxToolCallsPerTurn',
    group: 'mode_budget',
    label: '每轮工具调用上限',
    description: 'Limit repeated tool calls in one turn to keep cost bounded.',
    type: 'number',
    default: 16,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.maxContextTokens',
    group: 'mode_budget',
    label: '上下文硬上限 (tokens)',
    description: '上下文硬停止阈值。',
    type: 'number',
    default: 120000,
    env: Object.freeze([
      'DSH_BRIDGE_CONTEXT_HARD_TOKENS',
      'DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS',
      'DSH_BRIDGE_CONTEXT_HARD_THRESHOLD',
    ]),
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.softWarnTokens',
    group: 'mode_budget',
    label: '上下文预警阈值 (tokens)',
    description: '上下文软预警阈值。',
    type: 'number',
    default: 65000,
    env: Object.freeze([
      'DSH_BRIDGE_CONTEXT_SOFT_TOKENS',
      'DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS',
      'DSH_BRIDGE_CONTEXT_SOFT_THRESHOLD',
    ]),
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.readDedupe',
    group: 'mode_budget',
    label: '读文件去重',
    description: '命中缓存的读文件请求不重复发给模型；所有预设默认开启。',
    env: Object.freeze(['DSH_BRIDGE_READ_GUARD_DEDUP']),
    type: 'boolean',
    default: true,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.toolPacking',
    group: 'mode_budget',
    label: '工具结果打包',
    description: '相近工具结果合并投递；所有预设强制开启。',
    type: 'boolean',
    default: true,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.reduceThinkingRounds',
    group: 'mode_budget',
    label: '减少思考轮次',
    description: '抑制无进展的重复思考轮次；所有预设强制开启。',
    type: 'boolean',
    default: true,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.rateLimitNudgeAfterCalls',
    group: 'mode_budget',
    label: '限流提醒触发（调用次数）',
    description: '达到该调用次数后才提示限流；数值越大提醒越宽松。',
    type: 'number',
    default: 8,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.repoSwitchNudgeAfterTokens',
    group: 'mode_budget',
    label: '换仓催促阈值 (tokens)',
    description: '达到该 token 量后提示换仓/新会话；高配预设放宽该阈值。',
    type: 'number',
    default: 65000,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.agy.mode',
    group: 'mode_budget',
    label: 'AGY 用量偏好',
    description: '调整读取长回复的篇幅和长会话交接提醒。',
    type: 'select',
    options: Object.freeze(['inherit', ...UNIFIED_PRESET_ORDER]),
    default: 'inherit',
    endpoint: 'agy',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.codex.mode',
    group: 'mode_budget',
    label: 'Codex 用量偏好',
    description: '调整从 DSH 读取长回复时的默认篇幅。',
    type: 'select',
    options: Object.freeze(['inherit', ...UNIFIED_PRESET_ORDER]),
    default: 'inherit',
    endpoint: 'codex',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.agy.tokenBudget',
    group: 'mode_budget',
    label: 'AGY 本机 token 预算',
    description: '旧版兼容值，仅保留记录，不执行扣费、限额或停用操作。',
    type: 'number',
    default: 0,
    endpoint: 'agy',
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.agy.requestSoftLimit',
    group: 'mode_budget',
    label: 'AGY 本机请求软上限',
    description: '旧版兼容值，仅保留记录，不执行扣费、限额或停用操作。',
    type: 'number',
    default: 0,
    endpoint: 'agy',
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.codex.tokenBudget',
    group: 'mode_budget',
    label: 'Codex 本机 token 预算',
    description: '旧版兼容值，仅保留记录，不执行扣费、限额或停用操作。',
    type: 'number',
    default: 0,
    endpoint: 'codex',
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.codex.requestSoftLimit',
    group: 'mode_budget',
    label: 'Codex 本机请求软上限',
    description: '旧版兼容值，仅保留记录，不执行扣费、限额或停用操作。',
    type: 'number',
    default: 0,
    endpoint: 'codex',
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'metrics',
    group: 'mode_budget',
    label: '面板查询额度与用量',
    description: '面板本地偏好（localStorage）；与对话 Token 注入、后端账本互不联动。',
    type: 'boolean',
    default: true,
    env: Object.freeze(['DSH_BRIDGE_PANEL_METRICS']),
    appliesWhen: 'immediate',
    storage: 'localStorage',
  }),
  Object.freeze({
    key: 'tokenUsageMode',
    group: 'mode_budget',
    label: '对话内 Token 注入',
    description: '对话内 Token 注入开关：both / turn / step / off；与面板 metrics 和后端账本相互独立。',
    type: 'select',
    default: 'both',
    options: UNIFIED_TOKEN_USAGE_MODES,
    env: Object.freeze(['DSH_BRIDGE_TOKEN_USAGE_MODE']),
    envKind: 'tokenUsageMode',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'ledgerEnabled',
    group: 'mode_budget',
    label: '后端用量账本',
    description: '后端用量账本开关；与面板 metrics、对话 Token 注入相互独立。',
    type: 'boolean',
    default: true,
    env: Object.freeze(['DSH_BRIDGE_LEDGER_ENABLED', 'DSH_BRIDGE_ENABLE_LEDGER']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.maxWaitMs',
    group: 'collab_wait',
    label: '等待子任务上限 (ms)',
    description: '协作/等待调用的最长等待时间。',
    type: 'number',
    default: 120000,
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.pollIntervalMs',
    group: 'collab_wait',
    label: '协作轮询间隔 (ms)',
    description: '轮询进度的间隔。',
    type: 'number',
    default: 2000,
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.autoContinue',
    group: 'collab_wait',
    label: '等待超时后自动续跑',
    description: '默认关闭；所有预设均保持关闭。',
    type: 'boolean',
    default: false,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.userQuestionDebounceMs',
    group: 'collab_wait',
    label: '提问防抖 (ms)',
    description: '用户提问工具的防抖时间。',
    type: 'number',
    default: 250,
    env: Object.freeze(['DSH_BRIDGE_USER_QUESTION_DEBOUNCE_MS']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.peerReviewTimeoutMs',
    group: 'collab_wait',
    label: '互审等待上限 (ms)',
    description: '对端评审/复核的最长等待时间。',
    type: 'number',
    default: 60000,
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'progressRules',
    group: 'collab_wait',
    label: '进度通报规则',
    description: 'true / false 或对象；对象结构原样保留，不做扁平化。',
    type: 'json',
    default: true,
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.defaultModel',
    group: 'model_scene',
    label: '默认模型',
    description: '未指定场景时的默认模型标识。',
    type: 'text',
    default: 'auto',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.agyModel',
    group: 'model_scene',
    label: 'AGY 模型',
    description: 'AGY 端模型标识。',
    type: 'text',
    default: 'auto',
    endpoint: 'agy',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.codexModel',
    group: 'model_scene',
    label: 'Codex 模型',
    description: 'Codex 端模型标识。',
    type: 'text',
    default: 'auto',
    endpoint: 'codex',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.sceneRouting',
    group: 'model_scene',
    label: '场景路由',
    description: '预设驱动的场景路由档位。',
    type: 'select',
    default: 'balanced',
    options: UNIFIED_PRESET_ORDER,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.fallbackToOtherEndpoint',
    group: 'model_scene',
    label: '允许跨端回退',
    description: '首选端不可用时是否回退到另一可用端点。',
    type: 'boolean',
    default: false,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.approvalPolicy',
    group: 'security_perms',
    label: '审批策略',
    description: '所有预设保持 never；不因预设切换放宽。',
    type: 'select',
    default: 'never',
    options: Object.freeze(['never', 'on-request', 'untrusted']),
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.sandboxMode',
    group: 'security_perms',
    label: '沙箱模式',
    description: '所有预设保持 read-only；不因预设切换放宽。',
    type: 'select',
    default: 'read-only',
    options: Object.freeze(['read-only', 'workspace-write', 'danger-full-access']),
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.allowWriteOutsideWorkspace',
    group: 'security_perms',
    label: '允许写工作区外',
    description: '默认禁止；不因预设切换放宽。',
    type: 'boolean',
    default: false,
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.requireExplicitGrant',
    group: 'security_perms',
    label: '需要显式授权',
    description: '敏感操作需要显式授权；默认开启。',
    type: 'boolean',
    default: true,
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.allowedWorkspacesMode',
    group: 'security_perms',
    label: '允许工作区',
    description: '工作区白名单策略。',
    type: 'select',
    default: 'registered_only',
    options: Object.freeze(['registered_only', 'all']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.readOnlyRootsMode',
    group: 'security_perms',
    label: '只读根目录策略',
    description: '只读根目录的严格程度。',
    type: 'select',
    default: 'strict',
    options: Object.freeze(['strict', 'allowlist']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'diagnostics.dshStatus',
    group: 'diagnostics',
    label: 'DSH 状态',
    description: 'DSH 端点实时状态。',
    type: 'select',
    default: 'not_installed',
    options: UNIFIED_ENDPOINT_STATUSES,
    runtime: 'endpointStatus',
    endpointKey: 'dsh',
    endpoint: 'dsh',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.agyStatus',
    group: 'diagnostics',
    label: 'AGY 状态',
    description: 'AGY 端点实时状态。',
    type: 'select',
    default: 'not_installed',
    options: UNIFIED_ENDPOINT_STATUSES,
    runtime: 'endpointStatus',
    endpointKey: 'agy',
    endpoint: 'agy',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.codexStatus',
    group: 'diagnostics',
    label: 'Codex 状态',
    description: 'Codex 端点实时状态。',
    type: 'select',
    default: 'not_installed',
    options: UNIFIED_ENDPOINT_STATUSES,
    runtime: 'endpointStatus',
    endpointKey: 'codex',
    endpoint: 'codex',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.dualModeCopy',
    group: 'diagnostics',
    label: '双端自适应文案',
    description: '无 DSH 时为 true，文案切换为双端自适应。',
    type: 'boolean',
    default: true,
    runtime: 'dualModeCopy',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.settingsRevision',
    group: 'diagnostics',
    label: '设置修订号',
    description: '共享设置文档当前 revision。',
    type: 'number',
    default: 0,
    runtime: 'documentRevision',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.verboseResponse',
    group: 'diagnostics',
    label: '冗长响应 (调试)',
    description: '调试时返回未裁剪响应；也可用环境变量 DSH_BRIDGE_VERBOSE_RESPONSE=1。',
    type: 'boolean',
    default: false,
    env: Object.freeze(['DSH_BRIDGE_VERBOSE_RESPONSE']),
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  ...PILOT_DEFINITIONS.map((definition) =>
    Object.freeze({
      key: definition.key,
      group: 'diagnostics',
      label: definition.label,
      description: definition.description,
      type: 'boolean',
      default: definition.default === true,
      env: definition.env,
      envKind: 'pilotBoolean',
      appliesWhen: definition.appliesWhen || 'restart',
      storage: 'shared',
    }),
  ),
]);

export const UNIFIED_PRESET_CONTROLLED_KEYS = Object.freeze([
  ...new Set(
    UNIFIED_PRESET_ORDER.flatMap((presetId) => Object.keys(UNIFIED_PRESET_VALUES[presetId])),
  ),
]);
const UNIFIED_PRESET_CONTROLLED_SET = new Set(UNIFIED_PRESET_CONTROLLED_KEYS);

// Changing a usage preference must not erase model selections or access policy.
function keepOnPresetSwitch(document, key) {
  if (key.startsWith('modelScene.') || key.startsWith('securityPerms.')) return true;
  return isAgyThreshold(key) && endpointMode(document, 'agy') !== 'inherit';
}

function isAgyThreshold(key) {
  return key === 'modeBudget.softWarnTokens' || key === 'modeBudget.maxContextTokens';
}

function endpointMode(document, endpoint) {
  const value = unifiedLookupOverride(document, `endpointQuota.${endpoint}.mode`).value;
  return UNIFIED_PRESET_ORDER.includes(value) ? value : 'inherit';
}

// A preview shortens only the returned assistant message. It never edits history.
export function historyPreviewLimit(document, endpoint, fallback = 0) {
  const mode = endpointMode(document, endpoint);
  const active = mode === 'inherit' ? unifiedReadBasePreset(document).value : mode;
  if (active === 'economy') return 1200;
  if (active === 'turbo') return 0;
  return fallback;
}

/** @param {unknown} value */
function unifiedIsPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
function unifiedAsObject(value) {
  return unifiedIsPlainObject(value) ? value : {};
}

/** @param {object} target @param {string} key */
function unifiedHasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** @param {unknown} value */
function unifiedClone(value) {
  if (Array.isArray(value)) return value.map(unifiedClone);
  if (unifiedIsPlainObject(value)) {
    const copy = {};
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      copy[key] = unifiedClone(value[key]);
    }
    return copy;
  }
  return value;
}

/** @param {unknown} a @param {unknown} b */
function unifiedDeepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => unifiedDeepEqual(item, b[index]));
  }
  if (unifiedIsPlainObject(a) && unifiedIsPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (key) => unifiedHasOwn(b, key) && unifiedDeepEqual(a[key], b[key]),
    );
  }
  return false;
}

/**
 * @param {Record<string, unknown>|undefined|null} env
 * @param {readonly string[]} names
 */
function unifiedReadEnvRaw(env, names) {
  if (!env || typeof env !== 'object') return '';
  for (const name of names) {
    if (!unifiedHasOwn(env, name)) continue;
    const value = env[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (!wanted.has(key.toLowerCase())) continue;
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  return '';
}

/** @param {unknown} raw */
function unifiedParseBoolean(raw) {
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(text)) return true;
  if (['0', 'false', 'off', 'no', 'disabled'].includes(text)) return false;
  return null;
}

/** @param {unknown} raw */
function unifiedParseNumber(raw) {
  const numeric = Number(String(raw).trim());
  return Number.isFinite(numeric) ? numeric : null;
}

/** @param {unknown} raw */
function unifiedTokenUsageModeFromEnv(raw) {
  const text = String(raw).trim().toLowerCase();
  if (UNIFIED_TOKEN_USAGE_MODES.includes(text)) return text;
  if (['0', 'false', 'no', 'disabled'].includes(text)) return 'off';
  return 'both';
}

/** @param {unknown} env @param {object} definition */
function unifiedReadEnvHit(env, definition) {
  if (!definition || !Array.isArray(definition.env) || definition.env.length === 0) {
    return { active: false, value: undefined };
  }
  const raw = unifiedReadEnvRaw(env, definition.env);
  if (raw === '') return { active: false, value: undefined };
  const kind = definition.envKind || definition.type || 'text';
  if (kind === 'preset') {
    const id = raw.trim().toLowerCase();
    if (!UNIFIED_PRESET_ORDER.includes(id)) return { active: false, value: undefined };
    return { active: true, value: id };
  }
  if (kind === 'tokenUsageMode') {
    return { active: true, value: unifiedTokenUsageModeFromEnv(raw) };
  }
  if (kind === 'pilotBoolean') {
    const parsed = parsePilotEnvBoolean(raw);
    if (parsed.invalidEnv) return { active: true, value: false };
    if (!parsed.valid) return { active: false, value: undefined };
    return { active: true, value: parsed.value };
  }
  if (kind === 'boolean') {
    const parsed = unifiedParseBoolean(raw);
    return parsed === null ? { active: false, value: undefined } : { active: true, value: parsed };
  }
  if (kind === 'number') {
    const parsed = unifiedParseNumber(raw);
    return parsed === null ? { active: false, value: undefined } : { active: true, value: parsed };
  }
  if (kind === 'select') {
    if (Array.isArray(definition.options) && !definition.options.includes(raw)) {
      return { active: false, value: undefined };
    }
    return { active: true, value: raw };
  }
  return { active: true, value: raw };
}

/** @param {unknown} value @param {string} [fallback] */
function unifiedNormalizePresetId(value, fallback = 'balanced') {
  if (typeof value === 'string') {
    const id = value.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return id;
  }
  return fallback;
}

/** @param {unknown} document */
function unifiedReadBasePreset(document) {
  const doc = unifiedAsObject(document);
  if (typeof doc.basePreset === 'string') {
    const id = doc.basePreset.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return { value: id, explicit: true };
  }
  if (typeof doc.preset === 'string') {
    const id = doc.preset.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return { value: id, explicit: true };
  }
  if (unifiedIsPlainObject(doc.presets) && typeof doc.presets.basePreset === 'string') {
    const id = doc.presets.basePreset.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return { value: id, explicit: true };
  }
  return { value: 'balanced', explicit: false };
}

/** @param {unknown} document */
function unifiedReadPinnedKeys(document) {
  const doc = unifiedAsObject(document);
  const raw = Array.isArray(doc.pinnedKeys)
    ? doc.pinnedKeys
    : Array.isArray(doc.pins)
      ? doc.pins
      : [];
  const keys = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (key === '' || keys.includes(key)) continue;
    keys.push(key);
  }
  return keys;
}

/** @param {unknown} document */
function unifiedReadOverrides(document) {
  const doc = unifiedAsObject(document);
  if (unifiedIsPlainObject(doc.overrides)) return doc.overrides;
  if (unifiedIsPlainObject(doc.presetOverrides)) return doc.presetOverrides;
  return null;
}

/**
 * @param {Record<string, unknown>} target
 * @param {string} key
 * @param {boolean} [exactFirst]
 */
function unifiedReadNested(target, key) {
  if (!unifiedIsPlainObject(target)) return { found: false, value: undefined };
  if (unifiedHasOwn(target, key)) return { found: true, value: target[key] };
  const parts = key.split('.');
  let cursor = target;
  for (const part of parts) {
    if (!unifiedIsPlainObject(cursor) || !unifiedHasOwn(cursor, part)) {
      return { found: false, value: undefined };
    }
    cursor = cursor[part];
  }
  return { found: true, value: cursor };
}

// Leave an absent value undefined so the host can apply its own progress rules.
export function resolveSharedProgressRules(document) {
  return unifiedLookupOverride(document, 'progressRules').value;
}

/** @param {unknown} document @param {string} key */
function unifiedLookupOverride(document, key) {
  const doc = unifiedAsObject(document);
  const overrides = unifiedReadOverrides(doc);
  if (overrides) {
    const found = unifiedReadNested(overrides, key);
    if (found.found) return found;
  }
  if (unifiedHasOwn(doc, key)) return { found: true, value: doc[key] };
  return unifiedReadNested(doc, key);
}

/**
 * @param {Record<string, unknown>} target
 * @param {string[]} parts
 * @param {number} index
 */
function unifiedDeleteNested(target, parts, index) {
  if (!unifiedIsPlainObject(target)) return false;
  const part = parts[index];
  if (!unifiedHasOwn(target, part)) return false;
  if (index === parts.length - 1) {
    delete target[part];
    return true;
  }
  const child = target[part];
  if (!unifiedDeleteNested(child, parts, index + 1)) return false;
  if (unifiedIsPlainObject(child) && Object.keys(child).length === 0) delete target[part];
  return true;
}

/** @param {Record<string, unknown>} document @param {string} key */
function unifiedDeleteOverride(document, key) {
  for (const containerKey of ['overrides', 'presetOverrides']) {
    const overrides = document[containerKey];
    if (!unifiedIsPlainObject(overrides)) continue;
    if (unifiedHasOwn(overrides, key)) {
      delete overrides[key];
      continue;
    }
    if (key.includes('.')) unifiedDeleteNested(overrides, key.split('.'), 0);
  }
}

/** @param {Record<string, unknown>} document @param {string} key */
function unifiedDeleteDocumentPath(document, key) {
  if (unifiedHasOwn(document, key)) {
    delete document[key];
    return;
  }
  if (key.includes('.')) unifiedDeleteNested(document, key.split('.'), 0);
}

/** @param {string} key */
function unifiedFindFieldDefinition(key) {
  return UNIFIED_FIELD_DEFINITIONS.find((definition) => definition.key === key) || null;
}

/**
 * @param {Record<string, unknown>} document
 * @param {string} key
 * @param {{ value: string, explicit: boolean }} baseInfo
 */
function unifiedResolveSavedValue(document, key, baseInfo) {
  const definition = unifiedFindFieldDefinition(key);
  if (key === 'basePreset') {
    return { value: baseInfo.value, source: baseInfo.explicit ? 'override' : 'default' };
  }
  const override = unifiedLookupOverride(document, key);
  if (override.found) return { value: override.value, source: 'override' };
  const appMode = isAgyThreshold(key) ? endpointMode(document, 'agy') : 'inherit';
  const presetValues = SETTINGS_PRESETS[appMode === 'inherit' ? baseInfo.value : appMode].values;
  if (unifiedHasOwn(presetValues, key)) {
    return { value: presetValues[key], source: 'preset' };
  }
  return { value: definition ? definition.default : undefined, source: 'default' };
}

/**
 * @param {Record<string, unknown>} document
 * @param {unknown} env
 * @param {unknown} endpointStates
 * @returns {Record<string, any>}
 */
function unifiedNormalizeEndpointStatus(raw) {
  if (raw === true) return 'installed';
  if (raw === false || raw === undefined || raw === null) return 'not_installed';
  if (typeof raw === 'string') {
    return unifiedNormalizeStatusText(raw) || 'not_installed';
  }
  if (typeof raw !== 'object') return 'not_installed';
  const value = raw;
  const direct =
    unifiedNormalizeStatusText(value.status) ||
    unifiedNormalizeStatusText(value.state) ||
    (unifiedIsPlainObject(value.state) ? unifiedNormalizeStatusText(value.state.status) : null) ||
    unifiedNormalizeStatusText(value.health);
  if (direct) return direct;
  if (typeof value.status === 'boolean') return value.status ? 'installed' : 'not_installed';
  if (typeof value.state === 'boolean') return value.state ? 'installed' : 'not_installed';

  const installed =
    typeof value.installed === 'boolean'
      ? value.installed
      : typeof value.exists === 'boolean'
        ? value.exists
        : undefined;
  const evidenceText = [value.code, value.errorCode, value.error, value.reason, value.message]
    .filter((item) => typeof item === 'string')
    .join(' ')
    .toLowerCase();
  if (evidenceText !== '') {
    if (installed === false || /enoent|not[\s._-]*(?:found|installed)/.test(evidenceText)) {
      return 'not_installed';
    }
    if (/unsupported|incompatible|version/.test(evidenceText)) return 'unsupported';
    if (/unauthor|forbidden|401|not[\s._-]*logged|login|auth/.test(evidenceText)) return 'unauthorized';
    if (/offline|econnrefused|econnreset|timeout|unreachable|disconnect/.test(evidenceText)) {
      return 'offline';
    }
  }
  if (installed === false) return 'not_installed';
  if (value.supported === false || value.compatible === false || value.unsupported === true) {
    return 'unsupported';
  }
  if (
    value.authorized === false ||
    value.authenticated === false ||
    value.authorized === 'false' ||
    value.authenticated === 'false' ||
    value.unauthorized === true ||
    value.authRequired === true ||
    value.requiresAuth === true ||
    value.loggedIn === false
  ) {
    return 'unauthorized';
  }
  const explicitlyOffline =
    value.offline === true ||
    value.online === false ||
    value.reachable === false ||
    value.connected === false ||
    (installed === true &&
      (value.available === false || value.running === false || value.ready === false));
  if (explicitlyOffline) return 'offline';
  if (installed === true) return 'installed';
  if (
    value.available === true ||
    value.online === true ||
    value.running === true ||
    value.reachable === true ||
    value.connected === true ||
    value.ready === true
  ) {
    return 'installed';
  }
  return 'not_installed';
}

/** @param {unknown} raw */
function unifiedNormalizeStatusText(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase().replace(/-/g, '_');
  if (UNIFIED_ENDPOINT_STATUSES.includes(text)) return text;
  if (['ready', 'ok', 'installed', 'available', 'online', 'connected', 'running', 'up'].includes(text)) {
    return 'installed';
  }
  if (['missing', 'not_installed', 'notinstalled', 'absent', 'none', 'uninstalled'].includes(text)) {
    return 'not_installed';
  }
  if (['offline', 'disconnected', 'stopped', 'not_running', 'unreachable', 'down'].includes(text)) {
    return 'offline';
  }
  if (
    ['unauthorized', 'unauthenticated', 'forbidden', 'auth_required', 'login_required', 'expired', 'no_auth'].includes(text)
  ) {
    return 'unauthorized';
  }
  if (['unsupported', 'incompatible', 'version_unsupported', 'not_supported'].includes(text)) {
    return 'unsupported';
  }
  return null;
}

/**
 * Normalize endpoint probe data into the five strict states
 * `installed` / `not_installed` / `offline` / `unauthorized` / `unsupported`.
 *
 * Accepts booleans, status strings, objects (`{ status }`, `{ installed,
 * available, authorized, supported, ... }`), arrays of `{ id, ... }`, or a
 * wrapper with an `endpoints` / `states` map. The returned object exposes the
 * endpoints directly (`result.agy.status`) and under non-enumerable
 * `endpoints` / `states` maps. `dualModeCopy` is true whenever DSH is not
 * installed (so the UI switches to dual-end AGY / Codex copy).
 *
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeEndpointStates(raw) {
  let source = raw;
  if (Array.isArray(source)) {
    const mapped = {};
    for (const item of source) {
      if (!unifiedIsPlainObject(item)) continue;
      const id =
        typeof item.id === 'string'
          ? item.id
          : typeof item.key === 'string'
            ? item.key
            : typeof item.endpoint === 'string'
              ? item.endpoint
              : '';
      if (id !== '') mapped[id.toLowerCase()] = item;
    }
    source = mapped;
  }
  if (!unifiedIsPlainObject(source)) source = {};
  if (unifiedIsPlainObject(source.endpoints)) source = { ...source, ...source.endpoints };
  else if (unifiedIsPlainObject(source.states)) source = { ...source.states };

  const metaKeys = new Set([
    'endpoints',
    'states',
    'dualModeCopy',
    'mode',
    'copy',
    'labels',
    'list',
    'visible',
  ]);
  const endpointIds = [...UNIFIED_ENDPOINT_ORDER];
  for (const key of Object.keys(source)) {
    if (metaKeys.has(key) || endpointIds.includes(key)) continue;
    endpointIds.push(key);
  }
  const result = {};
  const statuses = {};
  for (const id of endpointIds) {
    const rawState = source[id];
    const status = unifiedNormalizeEndpointStatus(rawState);
    const label =
      UNIFIED_ENDPOINT_LABELS[id] ||
      (unifiedIsPlainObject(rawState) && typeof rawState.label === 'string' && rawState.label.trim() !== ''
        ? rawState.label.trim()
        : id);
    const message =
      unifiedIsPlainObject(rawState) &&
      typeof rawState.message === 'string' &&
      rawState.message.trim() !== ''
        ? rawState.message.trim()
        : UNIFIED_STATUS_MESSAGES[status];
    result[id] = {
      id,
      label,
      status,
      statusLabel: UNIFIED_STATUS_LABELS[status],
      message,
    };
    statuses[id] = status;
  }
  const dualModeCopy = statuses.dsh !== 'installed';
  result.dualModeCopy = dualModeCopy;
  result.mode = dualModeCopy ? 'dual' : 'tri';
  result.copy = dualModeCopy
    ? {
        mode: 'dual',
        title: '双端设置',
        description: '未检测到 DSH，已切换为双端自适应文案（AGY / Codex）。',
      }
    : {
        mode: 'tri',
        title: '三端设置',
        description: '已检测到 DSH，显示三端完整文案（DSH / AGY / Codex）。',
      };
  const endpointMap = {};
  for (const id of endpointIds) endpointMap[id] = result[id];
  try {
    Object.defineProperties(result, {
      endpoints: { value: endpointMap, enumerable: false, configurable: true },
      states: { value: endpointMap, enumerable: false, configurable: true },
      list: {
        value: endpointIds.map((id) => result[id]),
        enumerable: false,
        configurable: true,
      },
    });
  } catch {
    /* metadata is only a convenience */
  }
  return result;
}

/**
 * Resolve the saved source value and the effective (env-aware) value of one
 * field. Kept private; `resolveSettingsView` exposes the flattened result.
 *
 * @param {object} definition
 * @param {Record<string, any>} context
 */
function unifiedBuildFieldView(definition, context) {
  const {
    document,
    environment,
    baseInfo,
    endpointStates,
    panelSettings,
    pinnedSet,
  } = context;
  let savedValue;
  let savedSource;
  if (definition.key === 'metrics') {
    if (unifiedIsPlainObject(panelSettings) && typeof panelSettings.metrics === 'boolean') {
      savedValue = panelSettings.metrics;
      savedSource = 'override';
    } else {
      savedValue = definition.default;
      savedSource = 'default';
    }
  } else if (definition.runtime === 'endpointStatus') {
    const endpointKey = definition.endpointKey || definition.endpoint || '';
    const state = endpointStates[endpointKey];
    savedValue = state ? state.status : 'not_installed';
    savedSource = 'default';
  } else if (definition.runtime === 'dualModeCopy') {
    savedValue = endpointStates.dualModeCopy === true;
    savedSource = 'default';
  } else if (definition.runtime === 'documentRevision') {
    savedValue =
      Number.isInteger(document.revision) && document.revision >= 0 ? document.revision : 0;
    savedSource = 'default';
  } else {
    const resolved = unifiedResolveSavedValue(document, definition.key, baseInfo);
    savedValue = resolved.value;
    savedSource = resolved.source;
  }
  const envHit = unifiedReadEnvHit(environment, definition);
  const pilotField = definition.key.startsWith('pilots.');
  if (pilotField && typeof savedValue !== 'boolean') savedValue = false;
  const resolvedEffective = envHit.active ? envHit.value : savedValue;
  const effectiveValue =
    pilotField && typeof resolvedEffective !== 'boolean' ? false : resolvedEffective;
  const source = envHit.active ? 'env' : savedSource;
  const field = {
    key: definition.key,
    group: definition.group,
    savedValue: unifiedClone(savedValue),
    effectiveValue: unifiedClone(effectiveValue),
    source,
    pinned: pinnedSet.has(definition.key),
    appliesWhen: definition.appliesWhen,
  };
  const metadata = {
    label: definition.label,
    description: definition.description,
    type: definition.type,
    options: definition.options ? [...definition.options] : undefined,
    storage: definition.storage || 'shared',
    endpoint: definition.endpoint || null,
    runtime: definition.runtime || null,
    env: definition.env ? [...definition.env] : [],
  };
  for (const [name, value] of Object.entries(metadata)) {
    try {
      Object.defineProperty(field, name, {
        value,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    } catch {
      /* display metadata only */
    }
  }
  return field;
}

/**
 * Build the unified settings field view.
 *
 * Returns an object with `groups` (4 daily groups in fixed order followed by
 * the collapsible `diagnostics` area), `fields` (flat list), `endpoints`
 * (normalized endpoint states), `dualModeCopy`, and `presets` (current preset,
 * options and per-preset `previews`). Every field carries exactly
 * `{ key, group, savedValue, effectiveValue, source, pinned, appliesWhen }`;
 * labels/options are exposed non-enumerably on fields and in `meta`.
 *
 * `panelSettings` is an optional fourth argument for the panel-local
 * `metrics` switch (localStorage), keeping it independent from shared fields.
 *
 * @param {Record<string, any>} doc
 * @param {Record<string, string|undefined>} [env]
 * @param {unknown} [endpointStates]
 * @param {{ metrics?: boolean }|null} [panelSettings]
 */
export function resolveSettingsView(doc, env, endpointStates, panelSettings = null, pilotOptions = {}) {
  const document = unifiedAsObject(doc);
  const environment = env && typeof env === 'object' ? env : process.env;
  const states = normalizeEndpointStates(endpointStates);
  const baseInfo = unifiedReadBasePreset(document);
  const pinnedKeys = unifiedReadPinnedKeys(document);
  const pinnedSet = new Set(pinnedKeys);
  const panel = unifiedIsPlainObject(panelSettings) ? panelSettings : {};
  const pilotInput = unifiedIsPlainObject(pilotOptions) ? pilotOptions : {};
  const pilotConfig = {
    productScope: unifiedHasOwn(pilotInput, 'productScope')
      ? pilotInput.productScope
      : panel.productScope,
    runtimeDir: unifiedHasOwn(pilotInput, 'runtimeDir') ? pilotInput.runtimeDir : panel.runtimeDir,
    currentContext: unifiedHasOwn(pilotInput, 'currentContext')
      ? pilotInput.currentContext
      : panel.currentContext,
    circuitStates: unifiedHasOwn(pilotInput, 'circuitStates')
      ? pilotInput.circuitStates
      : panel.circuitStates,
    capabilityOverrides: unifiedHasOwn(pilotInput, 'capabilityOverrides')
      ? pilotInput.capabilityOverrides
      : panel.capabilityOverrides,
    now: unifiedHasOwn(pilotInput, 'now') ? pilotInput.now : panel.now,
  };
  const pilots = resolvePilotsState({
    settingsSnapshot: document,
    overrides: unifiedReadOverrides(document) || undefined,
    env: environment,
    productScope: pilotConfig.productScope || PILOT_DEFAULT_PRODUCT_SCOPE,
    runtimeDir: pilotConfig.runtimeDir,
    currentContext: pilotConfig.currentContext,
    circuitStates: pilotConfig.circuitStates,
    capabilityOverrides: pilotConfig.capabilityOverrides,
    now: pilotConfig.now,
  });
  const context = {
    document,
    environment,
    baseInfo,
    endpointStates: states,
    panelSettings,
    pinnedSet,
  };
  const allFields = UNIFIED_FIELD_DEFINITIONS.map((definition) =>
    unifiedBuildFieldView(definition, context),
  );
  const fieldsByGroup = new Map();
  for (const field of allFields) {
    if (!fieldsByGroup.has(field.group)) fieldsByGroup.set(field.group, []);
    fieldsByGroup.get(field.group).push(field);
  }
  const groups = UNIFIED_GROUP_ORDER.map((groupId) => {
    const meta = UNIFIED_GROUP_META[groupId];
    return {
      id: groupId,
      label: meta.label,
      description: meta.description,
      advanced: meta.advanced,
      fields: fieldsByGroup.get(groupId) || [],
    };
  });
  const previews = {};
  for (const presetId of UNIFIED_PRESET_ORDER) {
    previews[presetId] = previewPresetSwitch(document, presetId, environment);
  }
  const definitions = {};
  for (const definition of UNIFIED_FIELD_DEFINITIONS) {
    definitions[definition.key] = {
      key: definition.key,
      group: definition.group,
      label: definition.label,
      description: definition.description,
      type: definition.type,
      options: definition.options ? [...definition.options] : undefined,
      default: unifiedClone(definition.default),
      env: definition.env ? [...definition.env] : [],
      appliesWhen: definition.appliesWhen,
      storage: definition.storage || 'shared',
      endpoint: definition.endpoint || null,
    };
  }
  return {
    groups,
    fields: allFields,
    meta: definitions,
    definitions,
    endpoints: states,
    endpointStates: states,
    dualModeCopy: states.dualModeCopy,
    currentPreset: baseInfo.value,
    pinnedKeys: pinnedKeys.slice(),
    pilots,
    presets: {
      current: baseInfo.value,
      options: UNIFIED_PRESET_ORDER.map((id) => ({
        id,
        label: SETTINGS_PRESETS[id].label,
        description: SETTINGS_PRESETS[id].description,
        current: id === baseInfo.value,
      })),
      previews,
    },
  };
}

/**
 * Preview a preset switch without mutating or writing anything.
 *
 * - `willChange`: field keys whose effective value changes when the switch is
 *   applied (unpinned preset-controlled overrides are dropped during a switch).
 * - `envControlled`: field keys currently governed by a process env override
 *   (these keep the env value and are never overwritten by the preset).
 * - `pinnedKept`: field keys pinned in `pinnedKeys` (preserved by the switch).
 *
 * @param {Record<string, any>} doc
 * @param {'economy'|'balanced'|'turbo'} nextPreset
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ fromPreset: string, toPreset: string, willChange: string[], envControlled: string[], pinnedKept: string[] }}
 */
export function previewPresetSwitch(doc, nextPreset, env = process.env) {
  const document = unifiedAsObject(doc);
  const environment = env && typeof env === 'object' ? env : {};
  const baseInfo = unifiedReadBasePreset(document);
  const fromPreset = baseInfo.value;
  const toPreset = unifiedNormalizePresetId(nextPreset, fromPreset);
  const pinnedKeys = unifiedReadPinnedKeys(document);
  const pinnedSet = new Set(pinnedKeys);
  const willChange = [];
  const envControlled = [];
  const pinnedKept = [];
  const fromValues = SETTINGS_PRESETS[fromPreset].values;
  const toValues = SETTINGS_PRESETS[toPreset].values;
  for (const definition of UNIFIED_FIELD_DEFINITIONS) {
    if (definition.runtime) continue;
    if (unifiedReadEnvHit(environment, definition).active) {
      envControlled.push(definition.key);
      continue;
    }
    if (definition.key === 'basePreset') continue;
    if (pinnedSet.has(definition.key)) {
      pinnedKept.push(definition.key);
      continue;
    }
    if (definition.key === 'metrics' || keepOnPresetSwitch(document, definition.key)) continue;
    if (fromPreset === toPreset) continue;
    const fromControlled = unifiedHasOwn(fromValues, definition.key);
    const toControlled = unifiedHasOwn(toValues, definition.key);
    if (!fromControlled && !toControlled) continue;
    const override = unifiedLookupOverride(document, definition.key);
    let currentValue;
    if (override.found) currentValue = override.value;
    else if (fromControlled) currentValue = fromValues[definition.key];
    else currentValue = definition.default;
    let nextValue;
    if (toControlled) nextValue = toValues[definition.key];
    else nextValue = definition.default;
    if (!unifiedDeepEqual(currentValue, nextValue)) willChange.push(definition.key);
  }
  return { fromPreset, toPreset, willChange, envControlled, pinnedKept };
}

/**
 * Pure preset switch: update `basePreset`, drop unpinned overrides for
 * preset-controlled keys, keep pinned overrides and every non-preset field
 * (including unknown end fields and the object shape of `progressRules`).
 * The input document is never mutated and metadata (revision, updatedAt) is
 * left to the single-writer patch layer.
 *
 * @param {Record<string, any>} doc
 * @param {'economy'|'balanced'|'turbo'} nextPreset
 * @returns {Record<string, any>}
 */
export function applyPresetSwitch(doc, nextPreset) {
  const document = unifiedClone(unifiedAsObject(doc));
  const baseInfo = unifiedReadBasePreset(document);
  const toPreset = unifiedNormalizePresetId(nextPreset, baseInfo.value);
  document.basePreset = toPreset;
  const pinnedSet = new Set(unifiedReadPinnedKeys(document));
  for (const key of UNIFIED_PRESET_CONTROLLED_KEYS) {
    if (pinnedSet.has(key) || keepOnPresetSwitch(document, key)) continue;
    unifiedDeleteOverride(document, key);
    unifiedDeleteDocumentPath(document, key);
  }
  return document;
}

/**
 * Pin the current saved value of a field: always writes it to `overrides` and
 * `pinnedKeys`, even when it already equals the current preset value, so a
 * later preset switch keeps it. Environment overrides are not persisted.
 *
 * @param {Record<string, any>} doc
 * @param {string} key
 * @param {unknown} [value] explicit value (defaults to the saved value)
 * @returns {Record<string, any>}
 */
export function pinSettingValue(doc, key, value) {
  const source = unifiedAsObject(doc);
  const document = unifiedClone(source);
  const definition = unifiedFindFieldDefinition(key);
  if (!definition || definition.runtime === 'endpointStatus') return document;
  if (!unifiedIsPlainObject(document.overrides)) document.overrides = {};
  let nextValue = value;
  if (nextValue === undefined) {
    if (key === 'metrics') {
      nextValue = definition.default;
    } else if (key === 'basePreset') {
      nextValue = unifiedReadBasePreset(document).value;
    } else {
      const baseInfo = unifiedReadBasePreset(document);
      nextValue = unifiedResolveSavedValue(document, key, baseInfo).value;
    }
  }
  document.overrides[key] = unifiedClone(nextValue);
  const pinned = unifiedReadPinnedKeys(document);
  if (!pinned.includes(key)) pinned.push(key);
  document.pinnedKeys = pinned;
  return document;
}

/**
 * Restore inheritance for one field: delete its override (flat or nested) and
 * remove its pin. Unknown end fields and other object members stay intact.
 *
 * @param {Record<string, any>} doc
 * @param {string} key
 * @returns {Record<string, any>}
 */
export function restoreSettingsInheritance(doc, key) {
  const document = unifiedClone(unifiedAsObject(doc));
  if (typeof key !== 'string' || key.trim() === '') return document;
  const cleanKey = key.trim();
  unifiedDeleteOverride(document, cleanKey);
  if (cleanKey !== 'basePreset') unifiedDeleteDocumentPath(document, cleanKey);
  const pinned = unifiedReadPinnedKeys(document).filter((item) => item !== cleanKey);
  if (Array.isArray(document.pinnedKeys)) {
    document.pinnedKeys = pinned;
  } else if (Array.isArray(document.pins)) {
    document.pins = pinned;
  } else if (pinned.length > 0) {
    document.pinnedKeys = pinned;
  }
  return document;
}

const UNIFIED_FIELD_ACTION_TYPES = new Set(['override', 'pin', 'unpin', 'inherit', 'restore']);
const UNIFIED_FIELD_NUMBER_RANGES = Object.freeze({
  'modeBudget.maxRounds': { min: 1, max: 1000 },
  'modeBudget.maxToolCallsPerTurn': { min: 1, max: 100000 },
  'modeBudget.maxContextTokens': { min: 1000, max: 2000000 },
  'modeBudget.softWarnTokens': { min: 1, max: 2000000 },
  'modeBudget.rateLimitNudgeAfterCalls': { min: 1, max: 100000 },
  'modeBudget.repoSwitchNudgeAfterTokens': { min: 1, max: 2000000 },
  'endpointQuota.agy.tokenBudget': { min: 0, max: 1000000000000 },
  'endpointQuota.agy.requestSoftLimit': { min: 0, max: 1000000000 },
  'endpointQuota.codex.tokenBudget': { min: 0, max: 1000000000000 },
  'endpointQuota.codex.requestSoftLimit': { min: 0, max: 1000000000 },
  'collabWait.maxWaitMs': { min: 1, max: 86400000 },
  'collabWait.pollIntervalMs': { min: 1, max: 3600000 },
  'collabWait.userQuestionDebounceMs': { min: 0, max: 600000 },
  'collabWait.peerReviewTimeoutMs': { min: 1, max: 86400000 },
});

/** @param {unknown} action */
function unifiedFieldActionType(action) {
  const raw = action && typeof action === 'object' && typeof action.type === 'string'
    ? action.type.trim().toLowerCase()
    : '';
  return raw === 'restore' ? 'inherit' : raw;
}

/** @param {unknown} values */
function unifiedNormalizePinnedKeys(values) {
  const keys = [];
  if (!Array.isArray(values)) return keys;
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (key === '' || keys.includes(key)) continue;
    keys.push(key);
  }
  return keys;
}

/** @param {Record<string, any>} document @param {string[]} keys */
function unifiedWritePinnedKeys(document, keys) {
  document.pinnedKeys = keys.slice();
  if (Array.isArray(document.pins)) document.pins = keys.slice();
}

/** @param {Record<string, any>} document @param {string} key */
function unifiedAddPinnedKey(document, key) {
  if (typeof key !== 'string' || key.trim() === '') return;
  const keys = unifiedReadPinnedKeys(document);
  const clean = key.trim();
  if (!keys.includes(clean)) keys.push(clean);
  unifiedWritePinnedKeys(document, keys);
}

/** @param {Record<string, any>} document @param {string} key */
function unifiedRemovePinnedKey(document, key) {
  if (typeof key !== 'string' || key.trim() === '') return;
  const clean = key.trim();
  const pinned = unifiedReadPinnedKeys(document).filter((item) => item !== clean);
  if (Array.isArray(document.pinnedKeys)) document.pinnedKeys = pinned;
  else if (Array.isArray(document.pins)) document.pins = pinned;
}

/** @param {Record<string, any>} document @param {string} key @param {unknown} value */
function unifiedSetOverrideValue(document, key, value) {
  if (!unifiedIsPlainObject(document.overrides)) document.overrides = {};
  unifiedDeleteOverride(document, key);
  document.overrides[key] = unifiedClone(value);
}

/** @param {Record<string, any>} document @param {string} key */
function unifiedRemoveInheritance(document, key) {
  if (typeof key !== 'string' || key.trim() === '') return;
  const clean = key.trim();
  unifiedDeleteOverride(document, clean);
  if (clean !== 'basePreset') unifiedDeleteDocumentPath(document, clean);
  unifiedRemovePinnedKey(document, clean);
}

// Preserve unknown objects as opaque values. Expand known field groups
// before validation so the checked keys are exactly the keys we write.
function normalizeOverridePatch(patch) {
  if (!unifiedIsPlainObject(patch?.overrides)) return patch;
  const overrides = Object.create(null);
  function visit(entries, prefix) {
    for (const [name, value] of Object.entries(entries)) {
      const key = prefix + name;
      if (unifiedIsPlainObject(value) && !unifiedFindFieldDefinition(key)
        && UNIFIED_FIELD_DEFINITIONS.some((field) => field.key.startsWith(key + '.'))) {
        visit(value, key + '.');
      } else {
        overrides[key] = value;
      }
    }
  }
  visit(patch.overrides, '');
  return { ...patch, overrides };
}

/** @param {Record<string, any>} document @param {Record<string, any>} entries */
function unifiedApplyOverrideEntries(document, entries) {
  if (!unifiedIsPlainObject(entries)) return;
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    if (value === null) {
      unifiedRemoveInheritance(document, key);
      continue;
    }
    unifiedSetOverrideValue(document, key, value);
  }
}

/** @param {string} key @param {unknown} value */
function unifiedFieldValueError(key, value) {
  if (['groupBy', 'automatic', 'metrics'].includes(key)) {
    return {
      ok: false, code: 'INVALID_VALUE', field: key,
      error: `${key} is a local panel preference. Change it in the panel settings.`,
    };
  }
  const definition = unifiedFindFieldDefinition(key);
  if (!definition) return null;
  if (definition.key === 'tokenUsageMode') {
    return canonicalTokenUsageMode(value) === null
      ? {
          ok: false,
          code: 'INVALID_VALUE',
          field: key,
          error: `tokenUsageMode must be one of ${TOKEN_USAGE_MODES.join(' / ')}`,
        }
      : null;
  }
  if (definition.type === 'boolean') {
    if (typeof value !== 'boolean') {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be a boolean` };
    }
    return null;
  }
  if (definition.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be an integer` };
    }
    const range = UNIFIED_FIELD_NUMBER_RANGES[key];
    const min = range ? range.min : 0;
    const max = range ? range.max : Number.MAX_SAFE_INTEGER;
    if (value < min || value > max) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `${key} must be an integer between ${min} and ${max}`,
      };
    }
    return null;
  }
  if (definition.type === 'select') {
    if (typeof value !== 'string') {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be a string option` };
    }
    if (Array.isArray(definition.options) && !definition.options.includes(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `${key} must be one of ${definition.options.join(' / ')}`,
      };
    }
    return null;
  }
  if (definition.type === 'text') {
    if (typeof value !== 'string') {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be a string` };
    }
    return null;
  }
  if (definition.type === 'json') {
    if (!(value === null || typeof value === 'boolean' || Array.isArray(value) || unifiedIsPlainObject(value))) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `${key} must be a JSON value (boolean, null, array, or object)`,
      };
    }
    return null;
  }
  return null;
}

/** @param {Record<string, any>} entries @param {string} [prefix] */
function unifiedValidateOverrideEntries(entries, prefix = '') {
  if (!unifiedIsPlainObject(entries)) return null;
  for (const [rawKey, value] of Object.entries(entries)) {
    if (value === undefined || value === null) continue;
    const key = prefix === '' ? rawKey : `${prefix}.${rawKey}`;
    if (unifiedIsPlainObject(value)) {
      const hasNestedFields = UNIFIED_FIELD_DEFINITIONS.some((definition) =>
        definition.key.startsWith(`${key}.`),
      );
      if (hasNestedFields) {
        const nested = unifiedValidateOverrideEntries(value, key);
        if (nested) return nested;
        continue;
      }
    }
    const error = unifiedFieldValueError(key, value);
    if (error) return error;
  }
  return null;
}

/**
 * Validate the batch fields inside a patch. Unknown leaf fields stay permitted
 * (for other ends / future fields) and are never flattened. Known fields are
 * validated by type and range, including values inside `overrides` and
 * `fieldActions`.
 *
 * @param {unknown} patch
 */
function validateUnifiedSettingsPatch(patch) {
  if (!unifiedIsPlainObject(patch)) return { ok: true };
  const hasBasePreset = unifiedHasOwn(patch, 'basePreset');
  const hasPreset = unifiedHasOwn(patch, 'preset');
  if (hasBasePreset) {
    const value = patch.basePreset;
    if (typeof value !== 'string' || !UNIFIED_PRESET_ORDER.includes(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'basePreset',
        error: `basePreset must be one of ${UNIFIED_PRESET_ORDER.join(' / ')}`,
      };
    }
  }
  if (hasPreset) {
    const value = patch.preset;
    if (typeof value !== 'string' || !UNIFIED_PRESET_ORDER.includes(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'preset',
        error: `preset must be one of ${UNIFIED_PRESET_ORDER.join(' / ')}`,
      };
    }
    if (hasBasePreset && patch.basePreset !== value) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'basePreset',
        error: 'basePreset and preset must not disagree',
      };
    }
  }
  if (unifiedHasOwn(patch, 'overrides')) {
    if (!unifiedIsPlainObject(patch.overrides)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'overrides',
        error: 'overrides must be a JSON object (sparse override map)',
      };
    }
    const overrideError = unifiedValidateOverrideEntries(patch.overrides);
    if (overrideError) return overrideError;
  }
  if (unifiedHasOwn(patch, 'pinnedKeys')) {
    const keys = patch.pinnedKeys;
    if (!Array.isArray(keys) || keys.some((item) => typeof item !== 'string')) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'pinnedKeys',
        error: 'pinnedKeys must be an array of field key strings',
      };
    }
  }
  if (unifiedHasOwn(patch, 'unsetKeys')) {
    const keys = patch.unsetKeys;
    if (!Array.isArray(keys) || keys.some((item) => typeof item !== 'string' || item.trim() === '')) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'unsetKeys',
        error: 'unsetKeys must be an array of non-empty field key strings',
      };
    }
  }
  if (unifiedHasOwn(patch, 'fieldActions')) {
    const actions = patch.fieldActions;
    if (!Array.isArray(actions)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'fieldActions',
        error: 'fieldActions must be an array of { type, key, value? } objects',
      };
    }
    for (const action of actions) {
      if (!unifiedIsPlainObject(action)) {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'fieldActions',
          error: 'fieldActions entries must be objects',
        };
      }
      const rawType = typeof action.type === 'string' ? action.type.trim().toLowerCase() : '';
      if (!UNIFIED_FIELD_ACTION_TYPES.has(rawType)) {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'fieldActions',
          error: `fieldActions type must be one of ${[...UNIFIED_FIELD_ACTION_TYPES].join(' / ')}`,
        };
      }
      if (typeof action.key !== 'string' || action.key.trim() === '') {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'fieldActions',
          error: 'fieldActions key must be a non-empty field key string',
        };
      }
      if (action.value !== undefined && action.value !== null) {
        const valueError = unifiedFieldValueError(action.key.trim(), action.value);
        if (valueError) return valueError;
      }
    }
  }
  if (unifiedHasOwn(patch, 'expectedRevision')) {
    const expected = Number(patch.expectedRevision);
    if (!Number.isInteger(expected) || expected < 0) {
      return {
        ok: false,
        code: 'INVALID_REVISION',
        field: 'expectedRevision',
        error: 'expectedRevision must be a non-negative integer',
      };
    }
  }

  const skipped = new Set([
    'basePreset',
    'preset',
    'overrides',
    'pinnedKeys',
    'unsetKeys',
    'fieldActions',
    'expectedRevision',
    'tokenUsageMode',
    'progressRules',
  ]);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || skipped.has(key) || RESERVED_PATCH_KEYS.has(key)) continue;
    if (unifiedIsPlainObject(value)) {
      const nestedError = unifiedValidateOverrideEntries(value, key);
      if (nestedError) return nestedError;
      continue;
    }
    const valueError = unifiedFieldValueError(key, value);
    if (valueError) return valueError;
  }
  return { ok: true };
}
