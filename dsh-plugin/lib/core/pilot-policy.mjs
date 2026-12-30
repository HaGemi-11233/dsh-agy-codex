/**
 * Pilot policy: product-scoped releases behind independent default-off
 * switches, plus runtime capability evidence.
 *
 * The four `pilots.*` switches are ordinary boolean settings that live in the
 * unified settings document. Capability evidence is runtime state and is kept
 * outside the settings file under
 * `<runtimeDir>/<productScope>/pilot-capabilities.json`. Environment values
 * are read at resolution time only and are never persisted.
 *
 * Zero third-party dependencies; Node built-ins only. All writes are
 * synchronous and atomic (same-directory temporary file then rename).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const PILOT_EVIDENCE_SCHEMA_VERSION = 1;
export const PILOT_EVIDENCE_FILENAME = 'pilot-capabilities.json';
export const PILOT_GROUP = 'diagnostics';
export const CAPABILITY_STATES = Object.freeze(['verified', 'unverified', 'unsupported', 'degraded']);
export const DEFAULT_EVIDENCE_TTL_MS = 24 * 60 * 60 * 1000;

const TRUE_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_ENV_VALUES = new Set(['0', 'false', 'no', 'off']);
const DUAL_PRODUCT_SCOPES = new Set(['dsh-agy-bridge', 'dual']);
const DEFAULT_PRODUCT_SCOPE = 'dsh-agy-codex';
const EVIDENCE_CONTEXT_KEYS = Object.freeze(['hostBuild', 'bootId', 'endpointFingerprint']);

/**
 * The four independent default-off pilot switches. Each definition is shared
 * by the unified settings schema (`plugin-settings.mjs`) and the resolver.
 */
export const PILOT_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'pilots.asyncEventWake',
    pilotId: 'asyncEventWake',
    group: PILOT_GROUP,
    label: '异步事件唤醒（试点）',
    description: '异步事件任务的宿主唤醒试点；默认关闭，需已验证能力证据。',
    type: 'boolean',
    default: false,
    env: Object.freeze(['DSH_BRIDGE_PILOT_ASYNC_EVENT_WAKE']),
    envVar: 'DSH_BRIDGE_PILOT_ASYNC_EVENT_WAKE',
    envKind: 'pilotBoolean',
    appliesWhen: 'restart',
    storage: 'shared',
    defaultReasonCode: 'COMPOSER_PROBE_MISSING',
  }),
  Object.freeze({
    key: 'pilots.codexLongWait',
    pilotId: 'codexLongWait',
    group: PILOT_GROUP,
    label: 'Codex 长等待（试点）',
    description: '允许更长的对端等待预算；默认关闭，仅三端仓可用，需已验证能力证据。',
    type: 'boolean',
    default: false,
    env: Object.freeze(['DSH_BRIDGE_PILOT_CODEX_LONG_WAIT']),
    envVar: 'DSH_BRIDGE_PILOT_CODEX_LONG_WAIT',
    envKind: 'pilotBoolean',
    appliesWhen: 'restart',
    storage: 'shared',
    defaultReasonCode: 'HOST_BUDGET_UNPROVEN',
  }),
  Object.freeze({
    key: 'pilots.bridgeCapsule',
    pilotId: 'bridgeCapsule',
    group: PILOT_GROUP,
    label: '桥接胶囊（试点）',
    description: '桥接会话胶囊能力试点；默认关闭，需已验证能力证据。',
    type: 'boolean',
    default: false,
    env: Object.freeze(['DSH_BRIDGE_PILOT_BRIDGE_CAPSULE']),
    envVar: 'DSH_BRIDGE_PILOT_BRIDGE_CAPSULE',
    envKind: 'pilotBoolean',
    appliesWhen: 'restart',
    storage: 'shared',
    defaultReasonCode: 'CONVERSATION_SERVICE_UNVERIFIED',
  }),
  Object.freeze({
    key: 'pilots.autoArchiveOldSession',
    pilotId: 'autoArchiveOldSession',
    group: PILOT_GROUP,
    label: '旧会话自动归档（试点）',
    description: '旧会话自动归档试点；默认关闭，需已验证能力证据。',
    type: 'boolean',
    default: false,
    env: Object.freeze(['DSH_BRIDGE_PILOT_AUTO_ARCHIVE_OLD_SESSION']),
    envVar: 'DSH_BRIDGE_PILOT_AUTO_ARCHIVE_OLD_SESSION',
    envKind: 'pilotBoolean',
    appliesWhen: 'restart',
    storage: 'shared',
    defaultReasonCode: 'SENT_EVIDENCE_REQUIRED',
  }),
]);

/** Full unified-settings keys (`pilots.*`), in declaration order. */
export const PILOT_KEYS = Object.freeze(PILOT_DEFINITIONS.map((definition) => definition.key));

/** Stable pilot ids (also the keys of `resolvePilotsState()`). */
export const PILOT_IDS = Object.freeze(PILOT_DEFINITIONS.map((definition) => definition.pilotId));

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

/** @param {unknown} value */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
function asObject(value) {
  return isPlainObject(value) ? value : {};
}

/** @param {object} target @param {string} key */
function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** @param {unknown} value @returns {string} */
function textOrEmpty(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value @returns {string|null} */
function stringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

/** @param {unknown} pilotIdOrKey */
function findDefinition(pilotIdOrKey) {
  if (typeof pilotIdOrKey !== 'string') return null;
  const text = pilotIdOrKey.trim();
  if (text === '') return null;
  const id = text.startsWith('pilots.') ? text.slice('pilots.'.length) : text;
  return PILOT_DEFINITIONS.find((definition) => definition.pilotId === id || definition.key === text) || null;
}

/** @param {unknown} pilotId */
function normalizePilotId(pilotId) {
  const definition = findDefinition(pilotId);
  if (definition) return definition.pilotId;
  return typeof pilotId === 'string' ? pilotId.trim() : '';
}

/** @param {unknown} productScope */
function normalizeProductScope(productScope) {
  const text = textOrEmpty(productScope);
  if (text === '' || text === '.' || text === '..' || text.includes('/') || text.includes('\\')) {
    return DEFAULT_PRODUCT_SCOPE;
  }
  return text;
}

/** @param {unknown} scope */
function isDualProductScope(scope) {
  return DUAL_PRODUCT_SCOPES.has(normalizeProductScope(scope));
}

/** @param {unknown} value @returns {number|null} */
function normalizeTimeMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** @param {unknown} now @returns {number} */
function resolveNowMs(now) {
  const parsed = normalizeTimeMs(now);
  return parsed === null ? Date.now() : parsed;
}

/** @param {Record<string, unknown>|undefined|null} env @param {string} name */
function readEnvValue(env, name) {
  if (!env || typeof env !== 'object') return null;
  if (hasOwn(env, name)) {
    const value = env[name];
    if (typeof value === 'string') return value.trim() === '' ? null : value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return null;
  }
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = env[key];
    if (typeof value === 'string') return value.trim() === '' ? null : value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  return null;
}

/**
 * Parse a pilot environment switch. Only the documented boolean spellings
 * are accepted; `enabled` / `disabled` and arbitrary text are invalid. Any
 * other value is reported with `invalidEnv: true` and fail-closed `value:
 * false` so callers never activate a pilot on an unrecognized value.
 *
 * @param {unknown} raw
 * @returns {{ value: boolean, enabled: boolean, valid: boolean, invalidEnv: boolean, raw: unknown }}
 */
function pilotEnvResult(value, valid, invalidEnv, raw) {
  const result = { value, invalidEnv };
  Object.defineProperties(result, {
    enabled: { value, enumerable: false, configurable: true, writable: false },
    valid: { value: valid, enumerable: false, configurable: true, writable: false },
    raw: { value: raw, enumerable: false, configurable: true, writable: false },
  });
  return result;
}

export function parsePilotEnvBoolean(raw) {
  if (raw === undefined || raw === null) return pilotEnvResult(false, false, false, null);
  if (typeof raw === 'string' && raw.trim() === '') return pilotEnvResult(false, false, true, raw);
  const text = String(raw).trim().toLowerCase();
  if (TRUE_ENV_VALUES.has(text)) return pilotEnvResult(true, true, false, raw);
  if (FALSE_ENV_VALUES.has(text)) return pilotEnvResult(false, true, false, raw);
  return pilotEnvResult(false, false, true, raw);
}

/* ------------------------------------------------------------------ *
 * Capability evidence persistence
 * ------------------------------------------------------------------ */

/**
 * Resolve the evidence file path. Evidence always lives below the explicit
 * runtime directory, never beside the settings document.
 *
 * @param {{ runtimeDir?: string, productScope?: string }} [options]
 * @returns {string}
 */
export function resolvePilotEvidencePath(options = {}) {
  const raw = asObject(options);
  const runtimeDir = typeof raw.runtimeDir === 'string' ? raw.runtimeDir.trim() : '';
  if (runtimeDir === '') return '';
  return path.join(
    path.resolve(runtimeDir),
    normalizeProductScope(raw.productScope),
    PILOT_EVIDENCE_FILENAME,
  );
}

/**
 * @param {string} filePath
 * @returns {{ ok: boolean, exists: boolean, value: Record<string, any>|null, error: string|null }}
 */
function readEvidenceDocument(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const missing = error && typeof error === 'object' && error.code === 'ENOENT';
    return { ok: false, exists: !missing, value: null, error: missing ? null : 'READ_FAILED' };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '').trim());
    if (
      !isPlainObject(parsed) ||
      parsed.schemaVersion !== PILOT_EVIDENCE_SCHEMA_VERSION ||
      !isPlainObject(parsed.pilots)
    ) {
      return { ok: false, exists: true, value: null, error: 'INVALID_EVIDENCE' };
    }
    return { ok: true, exists: true, value: parsed, error: null };
  } catch {
    return { ok: false, exists: true, value: null, error: 'INVALID_EVIDENCE' };
  }
}

/**
 * Atomic same-directory write: temporary `.tmp` file -> flush -> rename.
 *
 * @param {string} filePath
 * @param {Record<string, any>} document
 * @returns {{ ok: boolean, error?: unknown }}
 */
function writeEvidenceDocument(filePath, document) {
  const directory = path.dirname(filePath);
  let temporaryPath = '';
  try {
    fs.mkdirSync(directory, { recursive: true });
    temporaryPath = path.join(
      directory,
      `.${path.basename(filePath)}.${process.pid}.${Date.now().toString(36)}.${randomBytes(6).toString('hex')}.tmp`,
    );
    const serialized = `${JSON.stringify(document, null, 2)}\n`;
    const descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, serialized, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporaryPath, filePath);
    temporaryPath = '';
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  } finally {
    if (temporaryPath !== '') {
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      } catch {
        /* best-effort cleanup only */
      }
    }
  }
}

/**
 * @param {Record<string, any>} rawRecord
 */
function pickEvidenceRecord(rawRecord) {
  return {
    capabilityState: CAPABILITY_STATES.includes(rawRecord.capabilityState)
      ? rawRecord.capabilityState
      : 'unverified',
    hostBuild: stringOrNull(rawRecord.hostBuild),
    bootId: stringOrNull(rawRecord.bootId),
    endpointFingerprint: stringOrNull(rawRecord.endpointFingerprint),
    evidenceType: stringOrNull(rawRecord.evidenceType),
    reasonCode: stringOrNull(rawRecord.reasonCode),
    verifiedAt: rawRecord.verifiedAt ?? null,
    expiresAt: rawRecord.expiresAt ?? null,
    circuitOpen: rawRecord.circuitOpen === true,
  };
}

/**
 * Read one pilot's persisted capability evidence. Freshness is evaluated
 * against `now` and the optional current host context; stale or mismatched
 * evidence automatically degrades to `unverified` with a stable reason code.
 *
 * @param {{
 *   runtimeDir?: string,
 *   productScope?: string,
 *   pilotId?: string,
 *   currentContext?: { hostBuild?: string, bootId?: string, endpointFingerprint?: string },
 *   now?: number|string|Date,
 * }} [options]
 */
export function readPilotEvidence(options = {}) {
  const raw = asObject(options);
  const definition = findDefinition(raw.pilotId);
  const pilotId = definition ? definition.pilotId : normalizePilotId(raw.pilotId);
  const filePath = resolvePilotEvidencePath({ runtimeDir: raw.runtimeDir, productScope: raw.productScope });
  const base = {
    ok: false,
    pilotId,
    path: filePath,
    exists: false,
    valid: false,
    fresh: false,
    stale: false,
    contextMismatch: false,
    evidence: null,
    storedCapabilityState: null,
    capabilityState: 'unverified',
    reasonCode: null,
    circuitOpen: false,
    verifiedAt: null,
    expiresAt: null,
  };
  if (pilotId === '') return { ...base, reasonCode: 'UNKNOWN_PILOT' };
  if (!definition) return { ...base, reasonCode: 'UNKNOWN_PILOT' };
  if (filePath === '') return { ...base, reasonCode: 'EVIDENCE_PATH_UNAVAILABLE' };

  const document = readEvidenceDocument(filePath);
  if (!document.ok) {
    return {
      ...base,
      exists: document.exists,
      reasonCode: document.exists ? 'EVIDENCE_INVALID' : null,
    };
  }
  const rawRecord = document.value.pilots[pilotId];
  if (!isPlainObject(rawRecord)) {
    return { ...base, exists: true, reasonCode: 'EVIDENCE_MISSING' };
  }

  const evidence = pickEvidenceRecord(rawRecord);
  const nowMs = resolveNowMs(raw.now);
  const expiresMs = normalizeTimeMs(evidence.expiresAt);
  const stateValid = CAPABILITY_STATES.includes(rawRecord.capabilityState);
  const common = {
    ...base,
    ok: true,
    exists: true,
    evidence,
    storedCapabilityState: stateValid ? rawRecord.capabilityState : stringOrNull(rawRecord.capabilityState),
    circuitOpen: evidence.circuitOpen,
    verifiedAt: evidence.verifiedAt,
    expiresAt: evidence.expiresAt,
  };

  if (!stateValid) {
    return { ...common, valid: false, capabilityState: 'unverified', reasonCode: 'INVALID_EVIDENCE_STATE' };
  }

  if (expiresMs === null || expiresMs <= nowMs) {
    return {
      ...common,
      valid: true,
      stale: true,
      capabilityState: 'unverified',
      reasonCode: 'EVIDENCE_STALE',
    };
  }

  const currentContext = isPlainObject(raw.currentContext) ? raw.currentContext : null;
  let contextMismatch = false;
  if (currentContext) {
    for (const key of EVIDENCE_CONTEXT_KEYS) {
      if (!hasOwn(currentContext, key)) continue;
      const expected = currentContext[key];
      if (expected === undefined || expected === null || expected === '') continue;
      if (String(evidence[key] ?? '') !== String(expected)) {
        contextMismatch = true;
        break;
      }
    }
  }
  if (contextMismatch) {
    return {
      ...common,
      valid: true,
      contextMismatch: true,
      capabilityState: 'unverified',
      reasonCode: 'CONTEXT_MISMATCH',
    };
  }

  return {
    ...common,
    valid: true,
    fresh: true,
    capabilityState: evidence.capabilityState,
    reasonCode:
      evidence.reasonCode ||
      (evidence.capabilityState === 'verified' ? 'OK' : definition.defaultReasonCode),
  };
}

/**
 * Persist one pilot's capability evidence atomically. Other pilots in the
 * same product-scope file are preserved.
 *
 * @param {{
 *   runtimeDir?: string,
 *   productScope?: string,
 *   pilotId?: string,
 *   evidence?: Record<string, any>,
 *   now?: number|string|Date,
 * }} [options]
 */
export function writePilotEvidence(options = {}) {
  const raw = asObject(options);
  const definition = findDefinition(raw.pilotId);
  if (!definition) return { ok: false, code: 'UNKNOWN_PILOT', error: 'unknown pilot' };
  const filePath = resolvePilotEvidencePath({ runtimeDir: raw.runtimeDir, productScope: raw.productScope });
  if (filePath === '') {
    return { ok: false, code: 'EVIDENCE_PATH_UNAVAILABLE', error: 'runtimeDir is required' };
  }
  const nowMs = resolveNowMs(raw.now);
  const source = asObject(raw.evidence);
  const stateText = textOrEmpty(source.capabilityState);
  const capabilityState = CAPABILITY_STATES.includes(stateText) ? stateText : 'unverified';
  const verifiedAt =
    source.verifiedAt !== undefined && normalizeTimeMs(source.verifiedAt) !== null
      ? source.verifiedAt
      : nowMs;
  const verifiedMs = normalizeTimeMs(verifiedAt);
  const expiresAt =
    source.expiresAt !== undefined && normalizeTimeMs(source.expiresAt) !== null
      ? source.expiresAt
      : (verifiedMs === null ? nowMs : verifiedMs) + DEFAULT_EVIDENCE_TTL_MS;
  const reasonCode =
    textOrEmpty(source.reasonCode) ||
    (capabilityState === 'verified' ? 'OK' : definition.defaultReasonCode);
  const record = {
    capabilityState,
    hostBuild: stringOrNull(source.hostBuild),
    bootId: stringOrNull(source.bootId),
    endpointFingerprint: stringOrNull(source.endpointFingerprint),
    evidenceType: stringOrNull(source.evidenceType),
    reasonCode,
    verifiedAt,
    expiresAt,
    circuitOpen: source.circuitOpen === true,
  };

  const existing = readEvidenceDocument(filePath);
  const pilots = existing.ok ? { ...existing.value.pilots } : {};
  pilots[definition.pilotId] = record;
  const document = { schemaVersion: PILOT_EVIDENCE_SCHEMA_VERSION, pilots };
  const write = writeEvidenceDocument(filePath, document);
  if (!write.ok) {
    return { ok: false, code: 'WRITE_FAILED', error: write.error, path: filePath };
  }
  return {
    ok: true,
    code: 'OK',
    path: filePath,
    pilotId: definition.pilotId,
    evidence: record,
    document,
  };
}

/**
 * Invalidate one pilot's evidence: mark it `unverified` with the supplied
 * reason while keeping the file present for diagnostics.
 *
 * @param {{
 *   runtimeDir?: string,
 *   productScope?: string,
 *   pilotId?: string,
 *   reasonCode?: string,
 *   now?: number|string|Date,
 * }} [options]
 */
export function invalidatePilotEvidence(options = {}) {
  const raw = asObject(options);
  const definition = findDefinition(raw.pilotId);
  if (!definition) return { ok: false, code: 'UNKNOWN_PILOT', error: 'unknown pilot' };
  const filePath = resolvePilotEvidencePath({ runtimeDir: raw.runtimeDir, productScope: raw.productScope });
  if (filePath === '') {
    return { ok: false, code: 'EVIDENCE_PATH_UNAVAILABLE', error: 'runtimeDir is required' };
  }
  const nowMs = resolveNowMs(raw.now);
  const document = readEvidenceDocument(filePath);
  const pilots = document.ok ? { ...document.value.pilots } : {};
  const existing = isPlainObject(pilots[definition.pilotId]) ? pilots[definition.pilotId] : {};
  const existingExpiresMs = normalizeTimeMs(existing.expiresAt);
  const expiresAt =
    existingExpiresMs !== null && existingExpiresMs > nowMs
      ? existing.expiresAt
      : nowMs + DEFAULT_EVIDENCE_TTL_MS;
  const record = {
    capabilityState: 'unverified',
    hostBuild: stringOrNull(existing.hostBuild),
    bootId: stringOrNull(existing.bootId),
    endpointFingerprint: stringOrNull(existing.endpointFingerprint),
    evidenceType: stringOrNull(existing.evidenceType),
    reasonCode: textOrEmpty(raw.reasonCode) || 'EVIDENCE_INVALIDATED',
    verifiedAt: existing.verifiedAt ?? null,
    expiresAt,
    circuitOpen: existing.circuitOpen === true,
  };
  pilots[definition.pilotId] = record;
  const write = writeEvidenceDocument(filePath, {
    schemaVersion: PILOT_EVIDENCE_SCHEMA_VERSION,
    pilots,
  });
  if (!write.ok) {
    return { ok: false, code: 'WRITE_FAILED', error: write.error, path: filePath };
  }
  return {
    ok: true,
    code: 'OK',
    path: filePath,
    pilotId: definition.pilotId,
    evidence: record,
    invalidated: true,
  };
}

/* ------------------------------------------------------------------ *
 * Saved setting / override / capability resolution
 * ------------------------------------------------------------------ */

/**
 * Look up a pilot setting in a flat or nested map.
 *
 * @param {unknown} map
 * @param {object} definition
 */
function lookupPilotSetting(map, definition) {
  if (!isPlainObject(map)) return { found: false, value: undefined };
  if (hasOwn(map, definition.key)) return { found: true, value: map[definition.key] };
  if (hasOwn(map, definition.pilotId)) return { found: true, value: map[definition.pilotId] };
  if (isPlainObject(map.pilots)) {
    if (hasOwn(map.pilots, definition.key)) return { found: true, value: map.pilots[definition.key] };
    if (hasOwn(map.pilots, definition.pilotId)) {
      return { found: true, value: map.pilots[definition.pilotId] };
    }
  }
  return { found: false, value: undefined };
}

/**
 * @param {{ settingsSnapshot?: unknown, overrides?: unknown }} options
 * @param {object} definition
 */
function readSavedPilotSetting(options, definition) {
  if (isPlainObject(options.overrides)) {
    let hit = lookupPilotSetting(options.overrides, definition);
    if (!hit.found && isPlainObject(options.overrides.overrides)) {
      hit = lookupPilotSetting(options.overrides.overrides, definition);
    }
    if (hit.found) return { found: true, value: hit.value };
  }
  if (isPlainObject(options.settingsSnapshot)) {
    if (isPlainObject(options.settingsSnapshot.overrides)) {
      const hit = lookupPilotSetting(options.settingsSnapshot.overrides, definition);
      if (hit.found) return { found: true, value: hit.value };
    }
    let hit = lookupPilotSetting(options.settingsSnapshot, definition);
    if (!hit.found && isPlainObject(options.settingsSnapshot.values)) {
      hit = lookupPilotSetting(options.settingsSnapshot.values, definition);
    }
    if (hit.found) return { found: true, value: hit.value };
  }
  if (isPlainObject(options.settingsSnapshot) && isPlainObject(options.settingsSnapshot.settings)) {
    const inner = options.settingsSnapshot.settings;
    if (isPlainObject(inner.overrides)) {
      const hit = lookupPilotSetting(inner.overrides, definition);
      if (hit.found) return { found: true, value: hit.value };
    }
    const hit = lookupPilotSetting(inner, definition);
    if (hit.found) return { found: true, value: hit.value };
  }
  return { found: false, value: undefined };
}

/**
 * @param {unknown} raw
 * @param {object} definition
 * @param {number} nowMs
 */
function normalizeCapabilityOverride(raw, definition, nowMs) {
  let stateText = '';
  let reasonCode = '';
  let verifiedAt = null;
  let expiresAt = null;
  let circuitOpen = false;

  if (typeof raw === 'string') {
    stateText = raw.trim();
  } else if (typeof raw === 'boolean') {
    stateText = raw ? 'verified' : 'unverified';
    reasonCode = raw ? 'OK' : definition.defaultReasonCode;
  } else if (isPlainObject(raw)) {
    stateText =
      typeof raw.capabilityState === 'string'
        ? raw.capabilityState.trim()
        : typeof raw.state === 'string'
          ? raw.state.trim()
          : '';
    reasonCode = textOrEmpty(raw.reasonCode);
    verifiedAt = raw.verifiedAt ?? null;
    expiresAt = raw.expiresAt ?? null;
    circuitOpen = raw.circuitOpen === true;
  } else {
    return null;
  }

  if (!CAPABILITY_STATES.includes(stateText)) return null;
  let capabilityState = stateText;
  let effectiveReason = reasonCode;
  if (capabilityState === 'verified' && expiresAt !== null) {
    const expiresMs = normalizeTimeMs(expiresAt);
    if (expiresMs === null || expiresMs <= nowMs) {
      capabilityState = 'unverified';
      effectiveReason = 'EVIDENCE_STALE';
    }
  }
  if (effectiveReason === '') {
    effectiveReason = capabilityState === 'verified' ? 'OK' : definition.defaultReasonCode;
  }
  return {
    capabilityState,
    reasonCode: effectiveReason,
    fresh: capabilityState === 'verified',
    verifiedAt,
    expiresAt,
    circuitOpen,
  };
}

/**
 * @param {unknown} capabilityOverrides
 * @param {object} definition
 * @param {number} nowMs
 */
function readCapabilityOverride(capabilityOverrides, definition, nowMs) {
  if (!isPlainObject(capabilityOverrides)) return null;
  const containers = [capabilityOverrides];
  if (isPlainObject(capabilityOverrides.pilots)) containers.push(capabilityOverrides.pilots);
  if (isPlainObject(capabilityOverrides.capabilities)) containers.push(capabilityOverrides.capabilities);
  if (isPlainObject(capabilityOverrides.states)) containers.push(capabilityOverrides.states);
  for (const container of containers) {
    let raw;
    if (hasOwn(container, definition.pilotId)) raw = container[definition.pilotId];
    else if (hasOwn(container, definition.key)) raw = container[definition.key];
    else continue;
    const normalized = normalizeCapabilityOverride(raw, definition, nowMs);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * @param {unknown} circuitStates
 * @param {object} definition
 */
function readCircuitState(circuitStates, definition) {
  if (!isPlainObject(circuitStates)) return false;
  const containers = [circuitStates];
  if (isPlainObject(circuitStates.pilots)) containers.push(circuitStates.pilots);
  if (isPlainObject(circuitStates.states)) containers.push(circuitStates.states);
  if (isPlainObject(circuitStates.byPilot)) containers.push(circuitStates.byPilot);
  for (const container of containers) {
    let raw;
    if (hasOwn(container, definition.pilotId)) raw = container[definition.pilotId];
    else if (hasOwn(container, definition.key)) raw = container[definition.key];
    else continue;
    if (typeof raw === 'boolean') return raw;
    if (isPlainObject(raw)) {
      return raw.open === true || raw.circuitOpen === true || raw.state === 'open' || raw.status === 'open';
    }
  }
  return false;
}

/**
 * Resolve all four pilots from the saved settings snapshot, the environment,
 * the product scope, runtime evidence, overrides and circuit state.
 *
 * Output is keyed by pilot id. Each entry contains exactly:
 * `{ key, pilotId, label, envVar, enabled, effectiveEnabled, source,
 *    capabilityState, effectiveActive, reasonCode, verifiedAt, expiresAt }`.
 *
 * `enabled` is the saved user preference; `effectiveEnabled` layers a valid
 * environment override on top. `effectiveActive` additionally requires a
 * verified capability, fresh evidence, a closed circuit and valid inputs.
 * Environment values are never written back to disk.
 *
 * @param {{
 *   settingsSnapshot?: unknown,
 *   overrides?: unknown,
 *   env?: Record<string, string|undefined>,
 *   productScope?: string,
 *   runtimeDir?: string,
 *   currentContext?: { hostBuild?: string, bootId?: string, endpointFingerprint?: string },
 *   circuitStates?: unknown,
 *   capabilityOverrides?: unknown,
 *   now?: number|string|Date,
 * }} [options]
 */
export function resolvePilotsState(options = {}) {
  const raw = asObject(options);
  const productScope = normalizeProductScope(raw.productScope);
  const dual = isDualProductScope(productScope);
  const environment = raw.env && typeof raw.env === 'object' ? raw.env : process.env;
  const nowMs = resolveNowMs(raw.now);
  const resolved = {};

  for (const definition of PILOT_DEFINITIONS) {
    const saved = readSavedPilotSetting(raw, definition);
    let enabled = definition.default === true;
    let invalidSetting = false;
    if (saved.found) {
      if (typeof saved.value === 'boolean') {
        enabled = saved.value;
      } else {
        enabled = false;
        invalidSetting = true;
      }
    }
    const savedSource = saved.found ? 'override' : 'default';

    let effectiveEnabled = enabled;
    let source = savedSource;
    let invalidEnv = false;
    const rawEnv = readEnvValue(environment, definition.envVar);
    if (rawEnv !== null) {
      const parsed = parsePilotEnvBoolean(rawEnv);
      source = 'env';
      if (parsed.invalidEnv) {
        effectiveEnabled = false;
        invalidEnv = true;
      } else {
        effectiveEnabled = parsed.value === true;
      }
    }

    let capabilityState = 'unverified';
    let reasonCode = definition.defaultReasonCode;
    let evidenceFresh = false;
    let verifiedAt = null;
    let expiresAt = null;
    let circuitOpen = readCircuitState(raw.circuitStates, definition);
    let capabilityResolved = false;

    if (dual && definition.pilotId === 'codexLongWait') {
      capabilityState = 'unsupported';
      reasonCode = 'PRODUCT_NO_CODEX';
      evidenceFresh = false;
      verifiedAt = null;
      expiresAt = null;
      circuitOpen = false;
      capabilityResolved = true;
    } else {
      const capabilityOverride = readCapabilityOverride(raw.capabilityOverrides, definition, nowMs);
      if (capabilityOverride) {
        capabilityState = capabilityOverride.capabilityState;
        reasonCode = capabilityOverride.reasonCode;
        evidenceFresh = capabilityOverride.fresh;
        verifiedAt = capabilityOverride.verifiedAt;
        expiresAt = capabilityOverride.expiresAt;
        circuitOpen = circuitOpen || capabilityOverride.circuitOpen;
        capabilityResolved = true;
      } else {
        let evidence = null;
        try {
          evidence = readPilotEvidence({
            runtimeDir: raw.runtimeDir,
            productScope,
            pilotId: definition.pilotId,
            currentContext: raw.currentContext,
            now: raw.now,
          });
        } catch {
          evidence = null;
        }

        const dualDeferred =
          dual && (definition.pilotId === 'asyncEventWake' || definition.pilotId === 'bridgeCapsule');
        if (dualDeferred) {
          if (evidence && evidence.evidence) {
            capabilityState = evidence.capabilityState || 'unverified';
            reasonCode =
              evidence.reasonCode ||
              (capabilityState === 'verified' ? 'OK' : definition.defaultReasonCode);
            evidenceFresh = evidence.fresh === true;
            verifiedAt = evidence.verifiedAt ?? null;
            expiresAt = evidence.expiresAt ?? null;
            circuitOpen = circuitOpen || evidence.circuitOpen === true;
            capabilityResolved = true;
          } else {
            capabilityState = 'unsupported';
            reasonCode = 'DUAL_REPO_PILOT_DEFERRED';
            evidenceFresh = false;
            verifiedAt = null;
            expiresAt = null;
            circuitOpen = false;
            capabilityResolved = true;
          }
        } else if (evidence && evidence.evidence) {
          capabilityState = evidence.capabilityState || 'unverified';
          reasonCode =
            evidence.reasonCode ||
            (capabilityState === 'verified' ? 'OK' : definition.defaultReasonCode);
          evidenceFresh = evidence.fresh === true;
          verifiedAt = evidence.verifiedAt ?? null;
          expiresAt = evidence.expiresAt ?? null;
          circuitOpen = circuitOpen || evidence.circuitOpen === true;
          capabilityResolved = true;
        }
      }
    }

    if (!capabilityResolved) {
      capabilityState = 'unverified';
      reasonCode = definition.defaultReasonCode;
      evidenceFresh = false;
      verifiedAt = null;
      expiresAt = null;
    }

    const fixedProductBoundary = dual && definition.pilotId === 'codexLongWait';
    if (!fixedProductBoundary) {
      if (invalidSetting) reasonCode = 'INVALID_SETTING_VALUE';
      else if (invalidEnv) reasonCode = 'INVALID_ENV_VALUE';
    }

    const effectiveActive =
      effectiveEnabled === true &&
      capabilityState === 'verified' &&
      evidenceFresh === true &&
      circuitOpen !== true &&
      invalidSetting !== true &&
      invalidEnv !== true;

    resolved[definition.pilotId] = {
      key: definition.key,
      pilotId: definition.pilotId,
      label: definition.label,
      envVar: definition.envVar,
      enabled,
      effectiveEnabled,
      source,
      capabilityState,
      effectiveActive,
      reasonCode,
      verifiedAt,
      expiresAt,
    };
  }

  return resolved;
}

/**
 * Convenience active check accepting a full settings view, a pilots map, or a
 * single pilot view. `pilotId` may be either the pilot id or `pilots.*` key.
 *
 * @param {unknown} viewOrPilots
 * @param {unknown} pilotId
 * @returns {boolean}
 */
export function isPilotEffectiveActive(viewOrPilots, pilotId) {
  if (!viewOrPilots || typeof viewOrPilots !== 'object') return false;
  const definition = findDefinition(pilotId);
  const id = definition ? definition.pilotId : normalizePilotId(pilotId);
  if (id === '') return false;

  let container = viewOrPilots;
  if (isPlainObject(viewOrPilots.pilots)) container = viewOrPilots.pilots;
  else if (isPlainObject(viewOrPilots.settings) && isPlainObject(viewOrPilots.settings.pilots)) {
    container = viewOrPilots.settings.pilots;
  }
  if (!isPlainObject(container)) return false;

  if (hasOwn(container, id)) {
    const entry = container[id];
    if (isPlainObject(entry) && entry.effectiveActive === true) return true;
  }
  for (const entry of Object.values(container)) {
    if (!isPlainObject(entry)) continue;
    if (entry.pilotId === id || entry.key === (definition ? definition.key : `pilots.${id}`)) {
      return entry.effectiveActive === true;
    }
  }
  if (container.pilotId === id || (definition && container.key === definition.key)) {
    return container.effectiveActive === true;
  }
  return false;
}
