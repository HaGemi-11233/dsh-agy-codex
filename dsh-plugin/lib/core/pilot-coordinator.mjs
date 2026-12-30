/**
 * Pilot coordinator: one place that turns the saved settings, environment,
 * runtime evidence and host context into the pilots capability view, and that
 * records/invalidates verified capability evidence (Batch D / Chunk S).
 *
 * `pilot-policy.mjs` owns the policy; this module only adapts it to the bridge
 * surfaces:
 *   - discovery files need a compact boolean view because existing clients
 *     read `discovery.pilots.codexLongWait === true`;
 *   - status / settings / `/bridge/pilots` need the full resolved view
 *     (`capabilityState`, `effectiveActive`, `reasonCode`, ...).
 *
 * No third-party dependencies; Node built-ins only.
 */

import path from 'node:path';

import {
  CAPABILITY_STATES,
  PILOT_DEFINITIONS,
  PILOT_IDS,
  invalidatePilotEvidence,
  readPilotEvidence,
  resolvePilotsState,
  writePilotEvidence,
} from './pilot-policy.mjs';
import { readSharedSettings, resolveSettingsPaths } from './plugin-settings.mjs';

export const PILOT_COORDINATOR_PRODUCT_SCOPE = 'dsh-agy-codex';

/** @param {unknown} value @returns {string} */
function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value */
function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} pilotIdOrKey @returns {string} */
function normalizePilotId(pilotIdOrKey) {
  const raw = asText(pilotIdOrKey);
  if (raw === '') return '';
  const id = raw.startsWith('pilots.') ? raw.slice('pilots.'.length) : raw;
  const definition = PILOT_DEFINITIONS.find(
    (entry) => entry.pilotId === id || entry.key === raw,
  );
  return definition ? definition.pilotId : '';
}

/**
 * Compact capability view used by discovery: one boolean per pilot, true only
 * when the pilot is fully effective (enabled + verified + fresh + closed
 * circuit). `effectiveActive` is already that exact conjunction.
 *
 * @param {Record<string, any>} pilots resolved pilots map
 * @returns {Record<string, boolean>}
 */
export function buildPilotCapabilityView(pilots) {
  const source = isObject(pilots) ? pilots : {};
  /** @type {Record<string, boolean>} */
  const view = {};
  for (const pilotId of PILOT_IDS) {
    const entry = source[pilotId];
    view[pilotId] = Boolean(entry && entry.effectiveActive === true);
  }
  return view;
}

/**
 * Create a pilot coordinator bound to one deployment's settings/runtime.
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   productScope?: string,
 *   runtimeDir?: string,
 *   settingsPath?: string,
 *   currentContext?: object,
 *   now?: () => number|string|Date,
 *   readSettings?: () => unknown,
 * }} [options]
 */
export function createPilotCoordinator(options = {}) {
  const opts = isObject(options) ? options : {};
  const env = isObject(opts.env) ? opts.env : process.env;
  const productScope = asText(opts.productScope) || PILOT_COORDINATOR_PRODUCT_SCOPE;
  const settingsPath = asText(opts.settingsPath);
  const explicitRuntimeDir = asText(opts.runtimeDir);
  const runtimeDir =
    explicitRuntimeDir !== ''
      ? path.resolve(explicitRuntimeDir)
      : settingsPath !== ''
        ? path.dirname(path.resolve(settingsPath))
        : path.resolve(resolveSettingsPaths(env).directory);
  const currentContext = isObject(opts.currentContext) ? opts.currentContext : null;
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : () => Date.now();

  /**
   * Read the unified settings document without ever writing to disk. Read
   * failures degrade to an empty document; pilot resolution then reports the
   * default/disabled view instead of breaking a bridge surface.
   */
  function readSettingsDocument() {
    try {
      const snapshot =
        typeof opts.readSettings === 'function'
          ? opts.readSettings()
          : readSharedSettings(settingsPath !== '' ? { settingsPath } : { env });
      if (isObject(snapshot) && isObject(snapshot.settings)) return snapshot.settings;
      return isObject(snapshot) ? snapshot : {};
    } catch {
      return {};
    }
  }

  /** @param {object} [extra] */
  function resolvePilots(extra = {}) {
    const document = readSettingsDocument();
    const overrides = isObject(document.overrides) ? document.overrides : undefined;
    try {
      return resolvePilotsState({
        settingsSnapshot: document,
        ...(overrides ? { overrides } : {}),
        env,
        productScope,
        runtimeDir,
        ...(currentContext ? { currentContext } : {}),
        ...(isObject(extra) && extra.now !== undefined ? { now: extra.now } : { now: now() }),
      });
    } catch {
      // Fail closed: an unreadable policy can never activate a pilot.
      const fallback = {};
      for (const definition of PILOT_DEFINITIONS) {
        fallback[definition.pilotId] = {
          key: definition.key,
          pilotId: definition.pilotId,
          label: definition.label,
          envVar: definition.envVar,
          enabled: false,
          effectiveEnabled: false,
          source: 'default',
          capabilityState: 'unverified',
          effectiveActive: false,
          reasonCode: definition.defaultReasonCode,
          verifiedAt: null,
          expiresAt: null,
        };
      }
      return fallback;
    }
  }

  /** Full status view for `/bridge/status` and `/bridge/pilots`. */
  function status(extra = {}) {
    const pilots = resolvePilots(extra);
    const capabilityView = buildPilotCapabilityView(pilots);
    const active = PILOT_IDS.filter((pilotId) => capabilityView[pilotId] === true);
    return {
      ok: true,
      productScope,
      runtimeDir,
      pilots,
      capabilityView,
      active,
    };
  }

  /**
   * Read one pilot's persisted evidence, or all pilots' evidence when no id is
   * given. Resolution applies the same freshness/context checks as status.
   *
   * @param {string} [pilotId]
   * @param {object} [context] optional `{ now, currentContext }` override
   */
  function evidence(pilotId, context = {}) {
    const id = pilotId === undefined ? '' : normalizePilotId(pilotId);
    if (pilotId !== undefined && id === '') {
      return { ok: false, code: 'UNKNOWN_PILOT', error: 'unknown pilot id' };
    }
    const ids = id === '' ? [...PILOT_IDS] : [id];
    const source = isObject(context) ? context : {};
    const contextOverride =
      isObject(source.currentContext) ? source.currentContext : currentContext;
    const nowValue = source.now !== undefined ? source.now : now();
    const pilots = resolvePilots({ now: nowValue });
    const evidenceById = {};
    for (const pilotIdValue of ids) {
      evidenceById[pilotIdValue] = {
        pilot: pilots[pilotIdValue] || null,
        read: readPilotEvidence({
          runtimeDir,
          productScope,
          pilotId: pilotIdValue,
          ...(contextOverride ? { currentContext: contextOverride } : {}),
          now: nowValue,
        }),
      };
    }
    return {
      ok: true,
      productScope,
      runtimeDir,
      evidence: evidenceById,
    };
  }

  /**
   * Record capability evidence for one pilot. Defaults to `verified` (the only
   * state the bridge route is intended to persist); invalid states are rejected
   * instead of silently treated as unverified.
   *
   * @param {{
   *   pilotId?: string, key?: string, pilot?: string,
   *   capabilityState?: string, reasonCode?: string, evidenceType?: string,
   *   hostBuild?: string, bootId?: string, endpointFingerprint?: string,
   *   circuitOpen?: boolean, verifiedAt?: unknown, expiresAt?: unknown,
   *   evidence?: object, now?: number|string|Date,
   * }} [input]
   */
  function recordEvidence(input = {}) {
    const source = isObject(input) ? input : {};
    const pilotId = normalizePilotId(source.pilotId ?? source.key ?? source.pilot);
    if (pilotId === '') {
      return { ok: false, code: 'UNKNOWN_PILOT', error: 'a valid pilotId is required' };
    }
    const capabilityState = asText(source.capabilityState) || 'verified';
    if (!CAPABILITY_STATES.includes(capabilityState)) {
      return {
        ok: false,
        code: 'INVALID_CAPABILITY_STATE',
        error: `capabilityState must be one of ${CAPABILITY_STATES.join(' | ')}`,
      };
    }
    const nested = isObject(source.evidence) ? source.evidence : {};
    const field = (name) => (source[name] !== undefined ? source[name] : nested[name]);
    const evidenceInput = {
      capabilityState,
      reasonCode:
        field('reasonCode') !== undefined
          ? field('reasonCode')
          : capabilityState === 'verified'
            ? 'OK'
            : undefined,
      evidenceType: field('evidenceType'),
      hostBuild: field('hostBuild'),
      bootId: field('bootId'),
      endpointFingerprint: field('endpointFingerprint'),
      circuitOpen: field('circuitOpen') === true,
      verifiedAt: field('verifiedAt'),
      expiresAt: field('expiresAt'),
    };
    const written = writePilotEvidence({
      runtimeDir,
      productScope,
      pilotId,
      evidence: evidenceInput,
      ...(source.now !== undefined ? { now: source.now } : { now: now() }),
    });
    if (written.ok !== true) {
      return { ...written, ok: false, pilotId };
    }
    const pilots = resolvePilots();
    return {
      ok: true,
      code: 'OK',
      pilotId,
      evidence: written.evidence,
      path: written.path,
      pilot: pilots[pilotId] || null,
      pilots,
      capabilityView: buildPilotCapabilityView(pilots),
    };
  }

  /** Mark one pilot's evidence unverified while keeping the diagnostic file. */
  function invalidateEvidence(input = {}) {
    const source = isObject(input) ? input : {};
    const pilotId = normalizePilotId(source.pilotId ?? source.key ?? source.pilot);
    if (pilotId === '') {
      return { ok: false, code: 'UNKNOWN_PILOT', error: 'a valid pilotId is required' };
    }
    const invalidated = invalidatePilotEvidence({
      runtimeDir,
      productScope,
      pilotId,
      ...(asText(source.reasonCode) !== '' ? { reasonCode: asText(source.reasonCode) } : {}),
      ...(source.now !== undefined ? { now: source.now } : { now: now() }),
    });
    if (invalidated.ok !== true) {
      return { ...invalidated, ok: false, pilotId };
    }
    const pilots = resolvePilots();
    return {
      ok: true,
      code: 'OK',
      pilotId,
      evidence: invalidated.evidence,
      path: invalidated.path,
      pilot: pilots[pilotId] || null,
      pilots,
      capabilityView: buildPilotCapabilityView(pilots),
    };
  }

  return {
    env,
    productScope,
    runtimeDir,
    settingsPath,
    readSettingsDocument,
    resolvePilots,
    buildDiscoveryPilots: (pilots) => buildPilotCapabilityView(pilots || resolvePilots()),
    status,
    evidence,
    recordEvidence,
    invalidateEvidence,
  };
}

export default createPilotCoordinator;
