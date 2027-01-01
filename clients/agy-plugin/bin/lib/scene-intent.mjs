/**
 * Session scene + single-turn intent state (Batch D Wave 2 Chunk R, D-3).
 *
 * Persistence is intentionally isolated from the shared settings document:
 *
 *   <runtimeRoot>/<productScope>/scene-intents/
 *     <workspaceFingerprint>/<conversationId>.json
 *
 * The global `dsh-bridge-settings.json` is read-only here (only as the final
 * "global preset" fallback) and is never written or polluted with session
 * state.
 *
 * Resolution priority:
 *   1. a single-turn intent bound to the current turnId (state machine
 *      pending -> reserved -> consumed; consumed intents no longer apply);
 *   2. the current session scene;
 *   3. the global preset (passed in or read from the shared settings file).
 *
 * PreInvocation reads the state and reserves a pending intent for its turnId;
 * PostInvocation consumes the reserved intent after the turn. Every public
 * helper is synchronous, atomic on write and fail-open: corrupt files,
 * missing directories and invalid ids never throw into a hook.
 */

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const SCENE_INTENT_SCHEMA_VERSION = 1;
export const SCENE_INTENT_DIRNAME = 'scene-intents';
export const DEFAULT_PRODUCT_SCOPE = 'dsh-agy-codex';
export const SCENE_INTENT_STATUSES = Object.freeze(['pending', 'reserved', 'consumed']);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_FINGERPRINT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const MAX_INTENTS = 32;
const MAX_SCENE_BYTES = 16 * 1024;
const MAX_INTENT_BYTES = 16 * 1024;

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asObject(value) {
  return isPlainRecord(value) ? value : {};
}

function textOrEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function firstText(...values) {
  for (const value of values) {
    const text = textOrEmpty(value);
    if (text !== '') return text;
  }
  return '';
}

function nowMs(options = {}) {
  const raw = asObject(options).now;
  try {
    const value = typeof raw === 'function' ? raw() : raw;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  } catch {
    /* fall through */
  }
  return Date.now();
}

function safeSegment(value) {
  const text = textOrEmpty(value);
  if (text === '' || text === '.' || text === '..') return '';
  if (!SAFE_SEGMENT_RE.test(text) || text.includes('..')) return '';
  return text;
}

function safeProductScope(value) {
  const text = textOrEmpty(value);
  if (text === '' || text === '.' || text === '..' || text.includes('/') || text.includes('\\')) {
    return DEFAULT_PRODUCT_SCOPE;
  }
  return text;
}

function readEnvText(env, ...keys) {
  for (const key of keys) {
    if (env && typeof env[key] === 'string' && env[key].trim() !== '') return env[key].trim();
  }
  return '';
}

/**
 * Normalize the liberal option shapes the hooks/tests use. A bare environment
 * map or `{ env }` both work.
 */
function normalizeOptions(options = {}, env = process.env) {
  let raw = asObject(options);
  let envSource = env && typeof env === 'object' ? env : process.env;
  if (raw.env && typeof raw.env === 'object') {
    envSource = raw.env;
  } else if (
    Object.keys(raw).some(
      (key) =>
        key === 'HOME' ||
        key === 'USERPROFILE' ||
        key.startsWith('DSH_BRIDGE_') ||
        key.startsWith('DSH_AGY_') ||
        key.startsWith('ANTIGRAVITY_'),
    )
  ) {
    envSource = raw;
    raw = {};
  }
  return { options: raw, env: envSource };
}

export function resolveRuntimeRoot(options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  for (const candidate of [
    raw.runtimeRoot,
    raw.runtimeDir,
    raw.dshHome,
    readEnvText(envSource, 'DSH_BRIDGE_RUNTIME_DIR', 'DSH_CODEX_RUNTIME_DIR'),
    readEnvText(envSource, 'DSH_BRIDGE_DSH_HOME'),
    readEnvText(envSource, 'HOME') || readEnvText(envSource, 'USERPROFILE')
      ? join(readEnvText(envSource, 'HOME') || readEnvText(envSource, 'USERPROFILE'), '.dsh')
      : '',
    join(homedir(), '.dsh'),
  ]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      try {
        return resolve(candidate.trim());
      } catch {
        /* try next */
      }
    }
  }
  return resolve(join(homedir(), '.dsh'));
}

export function resolveProductScope(options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  return safeProductScope(
    firstText(raw.productScope, readEnvText(envSource, 'DSH_BRIDGE_PRODUCT_SCOPE'), DEFAULT_PRODUCT_SCOPE),
  );
}

export function resolveWorkspaceFingerprint(options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  const explicit = firstText(raw.workspaceFingerprint, raw.workspaceFingerprintHash);
  if (explicit !== '' && SAFE_FINGERPRINT_RE.test(explicit) && !explicit.includes('..')) return explicit;
  const root = firstText(
    raw.workspaceRoot,
    raw.cwd,
    readEnvText(envSource, 'DSH_BRIDGE_WORKSPACE_ROOT', 'DSH_WORKSPACE_ROOT'),
  );
  let normalized;
  try {
    normalized = resolve(root || process.cwd());
  } catch {
    normalized = String(root || process.cwd());
  }
  // Case-insensitive filesystems should not produce two fingerprints.
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function resolveConversationId(options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  return safeSegment(
    firstText(
      raw.conversationId,
      raw.conversation_id,
      raw.sessionId,
      readEnvText(envSource, 'ANTIGRAVITY_CONVERSATION_ID'),
    ),
  );
}

export function resolveSceneIntentPaths(options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  const runtimeRoot = resolveRuntimeRoot(raw, envSource);
  const productScope = resolveProductScope(raw, envSource);
  const workspaceFingerprint = resolveWorkspaceFingerprint(raw, envSource);
  const conversationId = resolveConversationId(raw, envSource);
  const explicitPath = textOrEmpty(raw.sceneIntentPath) || textOrEmpty(raw.sceneIntentFile);
  let path = '';
  if (explicitPath !== '') {
    path = resolve(explicitPath);
  } else if (conversationId !== '') {
    const baseDir =
      textOrEmpty(raw.sceneIntentDir) ||
      join(runtimeRoot, productScope, SCENE_INTENT_DIRNAME, workspaceFingerprint);
    path = join(resolve(baseDir), `${conversationId}.json`);
  }
  return {
    path,
    explicitPath: explicitPath !== '',
    runtimeRoot,
    productScope,
    workspaceFingerprint,
    conversationId,
    directory: path !== '' ? dirname(path) : '',
  };
}

export function resolveSceneIntentPath(options = {}, env = process.env) {
  return resolveSceneIntentPaths(options, env).path;
}

function safeCloneJson(value, maxBytes) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') return value.length > 2048 ? value.slice(0, 2048) : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (!value || typeof value !== 'object') return null;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return null;
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) return null;
    const parsed = JSON.parse(serialized);
    return isPlainRecord(parsed) || Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeSceneValue(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? null : text.slice(0, 512);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (isPlainRecord(value)) return safeCloneJson(value, MAX_SCENE_BYTES);
  return null;
}

function normalizeTurnId(value) {
  if (typeof value === 'string') return value.trim().slice(0, 256);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function extractTurnId(input = {}) {
  const safe = asObject(input);
  return firstText(
    normalizeTurnId(safe.turnId),
    normalizeTurnId(safe.turn_id),
    normalizeTurnId(safe.turn && safe.turn.id),
    normalizeTurnId(safe.turn && safe.turn.turnId),
    normalizeTurnId(safe.turn && safe.turn.turn_id),
    normalizeTurnId(safe.invocation && safe.invocation.turnId),
  );
}

function emptyDocument(meta) {
  return {
    schemaVersion: SCENE_INTENT_SCHEMA_VERSION,
    conversationId: meta.conversationId,
    workspaceFingerprint: meta.workspaceFingerprint,
    productScope: meta.productScope,
    generation: 0,
    scene: null,
    intents: [],
    updatedAt: null,
  };
}

function normalizeIntent(raw) {
  if (!isPlainRecord(raw)) return null;
  const turnId = normalizeTurnId(raw.turnId ?? raw.turn_id);
  if (turnId === '') return null;
  const status = SCENE_INTENT_STATUSES.includes(raw.status) ? raw.status : 'pending';
  const intent = {
    turnId,
    status,
    scene: normalizeSceneValue(raw.scene),
    intent: raw.intent === undefined ? null : safeCloneJson(raw.intent, MAX_INTENT_BYTES),
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : null,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : null,
  };
  for (const key of ['reservedAt', 'consumedAt']) {
    if (Number.isFinite(Number(raw[key]))) intent[key] = Number(raw[key]);
  }
  if (raw.reason !== undefined && typeof raw.reason === 'string') {
    intent.reason = raw.reason.trim().slice(0, 200);
  }
  return intent;
}

function normalizeDocument(raw, meta) {
  const base = emptyDocument(meta);
  if (!isPlainRecord(raw)) return base;
  base.schemaVersion = Number.isInteger(raw.schemaVersion)
    ? raw.schemaVersion
    : SCENE_INTENT_SCHEMA_VERSION;
  base.generation = Number.isFinite(Number(raw.generation))
    ? Math.max(0, Math.floor(Number(raw.generation)))
    : 0;
  base.scene = normalizeSceneValue(raw.scene);
  base.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : null;
  const intents = Array.isArray(raw.intents)
    ? raw.intents
    : Array.isArray(raw.turnIntents)
      ? raw.turnIntents
      : [];
  base.intents = intents.map(normalizeIntent).filter(Boolean).slice(-MAX_INTENTS);
  return base;
}

function readFileSafe(path) {
  try {
    return { exists: true, text: readFileSync(path, 'utf8') };
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return { exists: false, text: '' };
    }
    return { exists: true, text: '', error: error && error.message ? error.message : String(error) };
  }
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
      /* best effort */
    }
    renameSync(temporary, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* best effort */
    }
    return { ok: true };
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* best effort */
    }
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

function readDocumentInternal(options = {}, env = process.env) {
  const meta = resolveSceneIntentPaths(options, env);
  if (meta.path === '') {
    return {
      ok: false,
      exists: false,
      valid: false,
      code: 'INVALID_CONVERSATION_ID',
      path: '',
      meta,
      document: emptyDocument(meta),
    };
  }
  const read = readFileSafe(meta.path);
  if (!read.exists) {
    return {
      ok: true,
      exists: false,
      valid: true,
      code: 'NOT_FOUND',
      path: meta.path,
      meta,
      document: emptyDocument(meta),
    };
  }
  if (read.error) {
    return {
      ok: false,
      exists: true,
      valid: false,
      code: 'READ_FAILED',
      error: read.error,
      path: meta.path,
      meta,
      document: emptyDocument(meta),
    };
  }
  try {
    const trimmed = read.text.replace(/^\uFEFF/, '').trim();
    if (trimmed === '') {
      return {
        ok: false,
        exists: true,
        valid: false,
        code: 'EMPTY_FILE',
        path: meta.path,
        meta,
        document: emptyDocument(meta),
      };
    }
    const parsed = JSON.parse(trimmed);
    if (!isPlainRecord(parsed)) {
      return {
        ok: false,
        exists: true,
        valid: false,
        code: 'INVALID_DOCUMENT',
        path: meta.path,
        meta,
        document: emptyDocument(meta),
      };
    }
    return {
      ok: true,
      exists: true,
      valid: true,
      code: 'OK',
      path: meta.path,
      meta,
      document: normalizeDocument(parsed, meta),
    };
  } catch (error) {
    return {
      ok: false,
      exists: true,
      valid: false,
      code: 'INVALID_JSON',
      error: error && error.message ? error.message : String(error),
      path: meta.path,
      meta,
      document: emptyDocument(meta),
    };
  }
}

/** Full read result: `{ ok, exists, valid, code, path, meta, document }`. */
export function readSceneIntentState(options = {}, env = process.env) {
  return readDocumentInternal(options, env);
}

/** Convenience view returning only the normalized document (or null). */
export function readSceneIntentDocument(options = {}, env = process.env) {
  const read = readDocumentInternal(options, env);
  return read.valid ? read.document : null;
}

export function writeSceneIntentState(state, options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  const source = asObject(state);
  const metaOptions = { ...raw };
  for (const key of ['conversationId', 'conversation_id', 'workspaceFingerprint', 'productScope', 'sceneIntentPath', 'sceneIntentFile', 'sceneIntentDir', 'runtimeRoot', 'runtimeDir', 'workspaceRoot']) {
    if (source[key] !== undefined) metaOptions[key] = source[key];
  }
  const meta = resolveSceneIntentPaths(metaOptions, envSource);
  if (meta.path === '') {
    return { ok: false, code: 'INVALID_CONVERSATION_ID', path: '', document: null };
  }
  const document = normalizeDocument(source, meta);
  document.updatedAt = nowMs(raw);
  const written = writeJsonAtomic(meta.path, document);
  return {
    ok: written.ok,
    code: written.ok ? 'OK' : 'WRITE_FAILED',
    error: written.error,
    path: meta.path,
    meta,
    document,
  };
}

/** Set (or clear with null/undefined) the current session scene. */
export function setSessionScene(scene, options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  const read = readDocumentInternal(raw, envSource);
  const document = read.valid ? read.document : emptyDocument(read.meta);
  const value = normalizeSceneValue(scene);
  const changed = JSON.stringify(document.scene) !== JSON.stringify(value);
  document.scene = value;
  document.generation = (Number(document.generation) || 0) + 1;
  const saved = writeSceneIntentState(document, raw, envSource);
  return {
    ok: saved.ok,
    code: saved.ok ? 'OK' : saved.code,
    changed,
    path: saved.path,
    scene: value,
    document: saved.document,
  };
}

export function clearSessionScene(options = {}, env = process.env) {
  return setSessionScene(null, options, env);
}

function mergeIntentOptions(input, options) {
  const safeInput = asObject(input);
  const raw = asObject(options);
  const merged = { ...raw, ...safeInput };
  if (raw.env && typeof raw.env === 'object') merged.env = raw.env;
  return merged;
}

/**
 * Bind one single-turn intent (typically `{ turnId, scene, intent }`) in the
 * `pending` state. A later call for the same turnId replaces it and resets the
 * lifecycle to pending.
 */
export function bindTurnIntent(input = {}, options = {}) {
  const source = asObject(input);
  const combined = mergeIntentOptions(source, options);
  const turnId = extractTurnId(source) || extractTurnId(options);
  if (turnId === '') return { ok: false, code: 'TURN_ID_REQUIRED', path: '', intent: null };
  const read = readDocumentInternal(combined, combined.env || process.env);
  if (read.path === '') return { ok: false, code: 'INVALID_CONVERSATION_ID', path: '', intent: null };
  const document = read.valid ? read.document : emptyDocument(read.meta);
  const now = nowMs(combined);
  const scene = normalizeSceneValue(source.scene ?? options.scene);
  const extraIntent =
    source.intent !== undefined
      ? safeCloneJson(source.intent, MAX_INTENT_BYTES)
      : options.intent !== undefined
        ? safeCloneJson(options.intent, MAX_INTENT_BYTES)
        : null;
  const existingIndex = document.intents.findIndex((item) => item.turnId === turnId);
  const intent = {
    turnId,
    status: 'pending',
    scene,
    intent: extraIntent,
    createdAt: existingIndex >= 0 && document.intents[existingIndex].createdAt
      ? document.intents[existingIndex].createdAt
      : now,
    updatedAt: now,
  };
  if (typeof source.reason === 'string' && source.reason.trim() !== '') {
    intent.reason = source.reason.trim().slice(0, 200);
  }
  if (existingIndex >= 0) document.intents[existingIndex] = intent;
  else document.intents.push(intent);
  document.intents = document.intents.slice(-MAX_INTENTS);
  document.generation = (Number(document.generation) || 0) + 1;
  const saved = writeSceneIntentState(document, combined, combined.env || process.env);
  return {
    ok: saved.ok,
    code: saved.ok ? 'OK' : saved.code,
    changed: saved.ok,
    path: saved.path,
    intent,
    document: saved.document,
  };
}

function readTurnInput(first, second) {
  if (typeof first === 'string' || typeof first === 'number') {
    return { turnId: normalizeTurnId(first), options: mergeIntentOptions(second, second) };
  }
  const source = asObject(first);
  const options = asObject(second);
  const combined = mergeIntentOptions(source, options);
  return { turnId: extractTurnId(source) || extractTurnId(options), options: combined };
}

/** pending -> reserved. Idempotent while reserved. */
export function reserveTurnIntent(first, second) {
  const { turnId, options } = readTurnInput(first, second);
  if (turnId === '') return { ok: false, code: 'TURN_ID_REQUIRED', changed: false, intent: null };
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const read = readDocumentInternal(options, env);
  if (read.path === '') return { ok: false, code: 'INVALID_CONVERSATION_ID', changed: false, intent: null };
  if (!read.ok) return { ok: false, code: read.code, changed: false, intent: null, path: read.path };
  if (!read.exists) {
    return { ok: false, code: 'TURN_INTENT_NOT_FOUND', changed: false, intent: null, path: read.path };
  }
  const document = read.document;
  const intent = document.intents.find((item) => item.turnId === turnId);
  if (!intent) {
    return { ok: false, code: 'TURN_INTENT_NOT_FOUND', changed: false, intent: null, path: read.path };
  }
  if (intent.status === 'consumed') {
    return { ok: false, code: 'TURN_INTENT_CONSUMED', changed: false, intent, path: read.path };
  }
  if (intent.status === 'reserved') {
    return {
      ok: true,
      code: 'ALREADY_RESERVED',
      changed: false,
      status: 'reserved',
      intent,
      scene: intent.scene,
      path: read.path,
      document,
    };
  }
  const now = nowMs(options);
  intent.status = 'reserved';
  intent.reservedAt = now;
  intent.updatedAt = now;
  document.generation = (Number(document.generation) || 0) + 1;
  const saved = writeSceneIntentState(document, options, env);
  if (!saved.ok) {
    return { ok: false, code: saved.code, changed: false, intent, path: saved.path };
  }
  return {
    ok: true,
    code: 'OK',
    changed: true,
    status: 'reserved',
    intent,
    scene: intent.scene,
    path: saved.path,
    document: saved.document,
  };
}

/** reserved -> consumed. Idempotent once consumed; pending cannot skip a step. */
export function consumeTurnIntent(first, second) {
  const { turnId, options } = readTurnInput(first, second);
  if (turnId === '') return { ok: false, code: 'TURN_ID_REQUIRED', changed: false, intent: null };
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const read = readDocumentInternal(options, env);
  if (read.path === '') return { ok: false, code: 'INVALID_CONVERSATION_ID', changed: false, intent: null };
  if (!read.ok) return { ok: false, code: read.code, changed: false, intent: null, path: read.path };
  if (!read.exists) {
    return { ok: false, code: 'TURN_INTENT_NOT_FOUND', changed: false, intent: null, path: read.path };
  }
  const document = read.document;
  const intent = document.intents.find((item) => item.turnId === turnId);
  if (!intent) {
    return { ok: false, code: 'TURN_INTENT_NOT_FOUND', changed: false, intent: null, path: read.path };
  }
  if (intent.status === 'pending') {
    return { ok: false, code: 'TURN_INTENT_NOT_RESERVED', changed: false, intent, path: read.path };
  }
  if (intent.status === 'consumed') {
    return {
      ok: true,
      code: 'ALREADY_CONSUMED',
      changed: false,
      status: 'consumed',
      intent,
      scene: intent.scene,
      path: read.path,
      document,
    };
  }
  const now = nowMs(options);
  intent.status = 'consumed';
  intent.consumedAt = now;
  intent.updatedAt = now;
  document.generation = (Number(document.generation) || 0) + 1;
  const saved = writeSceneIntentState(document, options, env);
  if (!saved.ok) {
    return { ok: false, code: saved.code, changed: false, intent, path: saved.path };
  }
  return {
    ok: true,
    code: 'OK',
    changed: true,
    status: 'consumed',
    intent,
    scene: intent.scene,
    path: saved.path,
    document: saved.document,
  };
}

function resolveGlobalSettingsPaths(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const explicit = textOrEmpty(source.DSH_BRIDGE_SETTINGS_FILE);
  let settingsPath = '';
  if (explicit !== '') settingsPath = resolve(explicit);
  else {
    const dshHome = textOrEmpty(source.DSH_BRIDGE_DSH_HOME);
    const home = textOrEmpty(source.HOME) || textOrEmpty(source.USERPROFILE);
    if (dshHome !== '') settingsPath = join(resolve(dshHome), 'dsh-bridge-settings.json');
    else if (home !== '') settingsPath = join(resolve(home), '.dsh', 'dsh-bridge-settings.json');
  }
  const directory = settingsPath !== '' ? dirname(settingsPath) : '';
  return {
    settingsPath,
    snapshotPath: directory !== '' ? join(directory, 'dsh-bridge-settings.snapshot.json') : '',
    legacyPath: directory !== '' ? join(directory, 'dsh-agy-bridge-settings.json') : '',
  };
}

function readJsonObjectReadOnly(filePath) {
  if (filePath === '') return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pickGlobalPresetFromDocument(document) {
  if (!isPlainRecord(document)) return null;
  const containers = [
    document,
    document.values,
    document.settings,
    document.settingsValues,
    document.overrides,
    document.snapshot,
  ].filter(isPlainRecord);
  for (const container of containers) {
    const modelScene = container.modelScene;
    const routing = container['modelScene.sceneRouting'] ?? modelScene?.sceneRouting;
    if (routing !== undefined) {
      const value = normalizeSceneValue(routing);
      if (value !== null) return value;
    }
  }
  for (const container of containers) {
    // The base usage preset is independent of the requested model scene.
    for (const key of ['globalPreset', 'globalScene', 'sceneRouting', 'preset']) {
      if (container[key] === undefined) continue;
      if (key === 'preset' && ['economy', 'balanced', 'turbo'].includes(container[key])) continue;
      const value = normalizeSceneValue(container[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

/** Read-only global preset fallback (never writes the settings document). */
export function readGlobalPreset(options = {}, env = process.env) {
  const { options: raw, env: envSource } = normalizeOptions(options, env);
  if (raw.globalSettings !== undefined) {
    const fromObject = pickGlobalPresetFromDocument(raw.globalSettings);
    if (fromObject !== null) return fromObject;
  }
  for (const key of ['globalPreset', 'globalScene', 'preset']) {
    const value = normalizeSceneValue(raw[key]);
    if (value !== null) return value;
  }
  const paths = resolveGlobalSettingsPaths(envSource);
  const truth =
    readJsonObjectReadOnly(paths.settingsPath) || readJsonObjectReadOnly(paths.legacyPath);
  const fromTruth = pickGlobalPresetFromDocument(truth);
  if (fromTruth !== null) return fromTruth;
  return pickGlobalPresetFromDocument(readJsonObjectReadOnly(paths.snapshotPath));
}

function effectiveFromDocument(input, options, env, read) {
  const turnId = extractTurnId(input);
  const document = read.document;
  if (turnId !== '') {
    const intent = document.intents.find(
      (item) => item.turnId === turnId && (item.status === 'pending' || item.status === 'reserved'),
    );
    if (intent) {
      return {
        ok: true,
        scene: intent.scene,
        source: 'turn_intent',
        status: intent.status,
        intent,
        turnId,
        conversationId: read.meta.conversationId,
        path: read.path,
        document,
      };
    }
  }
  if (document.scene !== null && document.scene !== undefined) {
    return {
      ok: true,
      scene: document.scene,
      source: 'session_scene',
      status: 'session',
      intent: null,
      turnId,
      conversationId: read.meta.conversationId,
      path: read.path,
      document,
    };
  }
  const globalPreset = (() => {
    for (const key of ['globalPreset', 'globalScene', 'preset']) {
      if (input[key] !== undefined) {
        const value = normalizeSceneValue(input[key]);
        if (value !== null) return value;
      }
      if (options[key] !== undefined) {
        const value = normalizeSceneValue(options[key]);
        if (value !== null) return value;
      }
    }
    return readGlobalPreset(options, env);
  })();
  if (globalPreset !== null && globalPreset !== undefined) {
    return {
      ok: true,
      scene: globalPreset,
      source: 'global_preset',
      status: 'global',
      intent: null,
      turnId,
      conversationId: read.meta.conversationId,
      path: read.path,
      document,
    };
  }
  return {
    ok: true,
    scene: null,
    source: 'none',
    status: 'none',
    intent: null,
    turnId,
    conversationId: read.meta.conversationId,
    path: read.path,
    document,
  };
}

/**
 * Pure priority resolution (no state transition): bound turnId intent
 * (pending/reserved) > session scene > global preset.
 */
export function getEffectiveSceneIntent(input = {}, options = {}) {
  const source = asObject(input);
  const combined = mergeIntentOptions(source, options);
  const env = combined.env && typeof combined.env === 'object' ? combined.env : process.env;
  const read = readDocumentInternal(combined, env);
  return effectiveFromDocument(source, combined, env, read);
}

export const resolveEffectiveSceneIntent = getEffectiveSceneIntent;

/** Merge hook deps + payload + env into the module's path options. */
function hookOptions(input, env, deps) {
  const safeInput = asObject(input);
  const safeDeps = asObject(deps);
  const envSource = env && typeof env === 'object' ? env : process.env;
  return {
    env: envSource,
    runtimeRoot: safeDeps.runtimeRoot ?? safeDeps.runtimeDir,
    workspaceRoot:
      safeDeps.workspaceRoot ??
      safeInput.workspaceRoot ??
      envSource.DSH_BRIDGE_WORKSPACE_ROOT ??
      envSource.DSH_WORKSPACE_ROOT,
    productScope: safeDeps.productScope ?? envSource.DSH_BRIDGE_PRODUCT_SCOPE,
    workspaceFingerprint: safeDeps.workspaceFingerprint,
    conversationId: firstText(
      safeInput.conversationId,
      safeInput.conversation_id,
      safeInput.sessionId,
      envSource.ANTIGRAVITY_CONVERSATION_ID,
      safeDeps.conversationId,
    ),
    sceneIntentPath: safeDeps.sceneIntentPath,
    sceneIntentDir: safeDeps.sceneIntentDir,
    globalPreset: safeDeps.globalPreset,
    globalScene: safeDeps.globalScene,
    globalSettings: safeDeps.globalSettings,
    now: safeDeps.now,
  };
}

/**
 * PreInvocation entry: reserve a pending single-turn intent for this turnId
 * (if any) and resolve the effective scene. Always fail-open.
 */
export function prepareSceneIntentForTurn(input = {}, env = process.env, deps = {}) {
  try {
    const safeInput = asObject(input);
    const options = hookOptions(safeInput, env, deps);
    const turnId = extractTurnId(safeInput);
    let reserved = null;
    if (turnId !== '') {
      const result = reserveTurnIntent({ ...options, turnId }, options);
      reserved = result
        ? {
            ok: result.ok === true,
            code: result.code || '',
            changed: result.changed === true,
            status: result.status || '',
          }
        : null;
    }
    const effective = getEffectiveSceneIntent(safeInput, options);
    return {
      ok: true,
      ...effective,
      reserved,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'SCENE_INTENT_FAIL_OPEN',
      error: error && error.message ? error.message : String(error),
      scene: null,
      source: 'none',
      reserved: null,
    };
  }
}

/**
 * PostInvocation entry: consume the reserved single-turn intent for this
 * turnId. A pending (never reserved) intent is left alone. Fail-open.
 */
export function consumeSceneIntentAfterTurn(input = {}, env = process.env, deps = {}) {
  try {
    const safeInput = asObject(input);
    const options = hookOptions(safeInput, env, deps);
    const turnId = extractTurnId(safeInput);
    if (turnId === '') {
      return { ok: true, consumed: false, changed: false, code: 'NO_TURN_ID', turnId: '' };
    }
    const result = consumeTurnIntent({ ...options, turnId }, options);
    return {
      ...result,
      consumed: result.ok === true && result.changed === true,
      changed: result.ok === true && result.changed === true,
      turnId,
    };
  } catch (error) {
    return {
      ok: false,
      consumed: false,
      changed: false,
      code: 'SCENE_INTENT_FAIL_OPEN',
      turnId: '',
      error: error && error.message ? error.message : String(error),
    };
  }
}

/* Hook-facing aliases (kept explicit so the two call sites read clearly). */
export const preparePreInvocationSceneIntent = prepareSceneIntentForTurn;
export const resolvePreInvocationSceneIntent = prepareSceneIntentForTurn;
export const advancePostInvocationSceneIntent = consumeSceneIntentAfterTurn;
export const consumePostInvocationSceneIntent = consumeSceneIntentAfterTurn;

export function listTurnIntents(options = {}, env = process.env) {
  const read = readDocumentInternal(options, env);
  return read.valid ? read.document.intents.slice() : [];
}

export default {
  SCENE_INTENT_SCHEMA_VERSION,
  SCENE_INTENT_DIRNAME,
  DEFAULT_PRODUCT_SCOPE,
  SCENE_INTENT_STATUSES,
  resolveRuntimeRoot,
  resolveProductScope,
  resolveWorkspaceFingerprint,
  resolveConversationId,
  resolveSceneIntentPaths,
  resolveSceneIntentPath,
  extractTurnId,
  readSceneIntentState,
  readSceneIntentDocument,
  writeSceneIntentState,
  setSessionScene,
  clearSessionScene,
  bindTurnIntent,
  reserveTurnIntent,
  consumeTurnIntent,
  readGlobalPreset,
  getEffectiveSceneIntent,
  resolveEffectiveSceneIntent,
  prepareSceneIntentForTurn,
  consumeSceneIntentAfterTurn,
  preparePreInvocationSceneIntent,
  resolvePreInvocationSceneIntent,
  advancePostInvocationSceneIntent,
  consumePostInvocationSceneIntent,
  listTurnIntents,
};
