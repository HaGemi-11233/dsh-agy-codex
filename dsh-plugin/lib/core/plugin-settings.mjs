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
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const SETTINGS_FILENAME = 'dsh-bridge-settings.json';
export const SNAPSHOT_FILENAME = 'dsh-bridge-settings.snapshot.json';
export const LEGACY_SETTINGS_FILENAME = 'dsh-agy-bridge-settings.json';
export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_PRESET_VERSION = 1;
export const SETTINGS_SCOPE = 'dsh-agy-codex';
export const TOKEN_USAGE_MODES = Object.freeze(['both', 'turn', 'step', 'off']);
export const DEFAULT_TOKEN_USAGE_MODE = 'both';

const RESERVED_PATCH_KEYS = new Set(['schemaVersion', 'revision', 'updatedAt', 'presetVersion']);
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
  const values = { tokenUsageMode: normalizeTokenUsageMode(source.tokenUsageMode) };
  if (Object.prototype.hasOwnProperty.call(source, 'progressRules')) {
    values.progressRules = cloneValue(source.progressRules);
  }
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
function loadWriteBaseline(paths) {
  const current = readJsonObject(paths.settingsPath);
  if (current.exists) {
    if (!current.valid) {
      return { ok: false, code: 'INVALID_SETTINGS', error: current.error || 'settings file is invalid' };
    }
    const schemaVersion = current.value.schemaVersion;
    if (Number.isInteger(schemaVersion) && schemaVersion !== SETTINGS_SCHEMA_VERSION) {
      return {
        ok: false,
        code: 'UNSUPPORTED_SCHEMA_VERSION',
        error: `unsupported settings schemaVersion: ${schemaVersion}`,
      };
    }
    return {
      ok: true,
      source: 'settings',
      raw: current.value,
      revision: nonNegativeInteger(current.value.revision, 0),
    };
  }

  const legacy = readJsonObject(paths.legacyPath);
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
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return { ok: false, code: 'INVALID_PATCH', error: 'patch must contain at least one leaf field' };
  }
  const clean = {};
  for (const key of keys) {
    if (RESERVED_PATCH_KEYS.has(key)) {
      return { ok: false, code: 'INVALID_PATCH', error: `field "${key}" is managed by the store` };
    }
    const value = patch[key];
    if (value === undefined) continue;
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
  if (Object.keys(clean).length === 0) {
    return { ok: false, code: 'INVALID_PATCH', error: 'patch contains no leaf fields' };
  }

  const hasExpected =
    Object.prototype.hasOwnProperty.call(options, 'expectedRevision') &&
    options.expectedRevision !== undefined &&
    options.expectedRevision !== null;
  if (hasExpected) {
    const expected = Number(options.expectedRevision);
    if (!Number.isInteger(expected) || expected < 0) {
      return { ok: false, code: 'INVALID_REVISION', error: 'expectedRevision must be a non-negative integer' };
    }
    return { ok: true, clean, hasExpected: true, expectedRevision: expected };
  }
  return { ok: true, clean, hasExpected: false, expectedRevision: null };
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
  const validation = validatePatch(patch, normalized);
  if (!validation.ok) return { ...validation, settingsPath: paths.settingsPath };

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

  const nextDocument = cloneValue(baseline.raw);
  mergeLeafPatch(nextDocument, validation.clean);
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
