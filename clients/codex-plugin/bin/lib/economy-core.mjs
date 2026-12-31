/**
 * economy-core.mjs — Wave 2-A/2-B shared economy kernel.
 *
 * Zero-dependency pure ESM module shared by the host plugin and the thin
 * clients (kept byte-identical in `clients/agy-plugin/bin/lib/economy-core.mjs`):
 * 1. Per-provider cache TTL (AGY 5min vs Codex Astra 30min read renewal).
 * 2. Two-tier context watermark gate (65k soft warn, 120k hard stop, 150k cap).
 * 3. $K^*$ switch break-even economics ($K^* = 24 * U_reread / J_dropped$).
 * 4. Shared economy constants (slim handoff, LRU cursor map, preview limits)
 *    and pure helpers (env/settings watermark config, LRU touch/evict).
 */

export const PROVIDER_CACHE_TTL_SEC = Object.freeze({
  agy: 300,
  codex_astra: 1800,
  codex: 1800,
});

export const DEFAULT_PROVIDER_CACHE_TTL_SEC = 300;

export const CONTEXT_WATERMARKS = Object.freeze({
  softWarnMin: 65_000,
  softWarnMax: 80_000,
  hardStopMin: 120_000,
  hardStopMax: 150_000,
});

/**
 * Preset watermark values mirroring `plugin-settings.mjs`
 * (`economy` / `balanced` / `turbo`). An effective settings snapshot's
 * `basePreset` resolves through this table before the built-in defaults.
 */
export const CONTEXT_WATERMARK_PRESETS = Object.freeze({
  economy: Object.freeze({ softWarnTokens: 40_000, hardStopTokens: 80_000 }),
  balanced: Object.freeze({ softWarnTokens: 65_000, hardStopTokens: 120_000 }),
  turbo: Object.freeze({ softWarnTokens: 80_000, hardStopTokens: 150_000 }),
});

export const SLIM_HANDOFF_TOKEN_BUDGET = 4000;

export const SLIM_HANDOFF_MAX_BYTES = 4096;

export const CURSOR_MAP_MAX_ENTRIES = 512;

export const PREVIEW_HISTORY_MAX_ITEMS = 3;

export const LIVE_PREVIEW_MAX_CHARS = 240;

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeProviderId(provider) {
  return String(provider ?? '').trim().toLowerCase().replace(/-/g, '_');
}

/**
 * Resolve the cache TTL (seconds) for a provider id.
 * Unknown providers fall back to the conservative AGY-like 300s TTL.
 *
 * @param {unknown} provider
 * @returns {number}
 */
export function resolveProviderCacheTtlSec(provider) {
  const id = normalizeProviderId(provider);
  if (Object.prototype.hasOwnProperty.call(PROVIDER_CACHE_TTL_SEC, id)) {
    return PROVIDER_CACHE_TTL_SEC[id];
  }
  return DEFAULT_PROVIDER_CACHE_TTL_SEC;
}

function toContextTokens(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return Math.trunc(numeric);
}

function readNonNegativeInt(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === '') return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.floor(numeric);
}

function readPositiveIntOrNull(value) {
  const parsed = readNonNegativeInt(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

const SOFT_WATERMARK_KEYS = Object.freeze([
  'softWarnTokens',
  'softWarnMin',
  'softWarn',
  'soft',
  'softThresholdTokens',
  'softWarnThresholdTokens',
  'warnTokens',
]);

const HARD_WATERMARK_KEYS = Object.freeze([
  'hardStopTokens',
  'maxContextTokens',
  'hardStopMin',
  'hardStop',
  'hard',
  'hardThresholdTokens',
  'hardStopThresholdTokens',
  'maxTokens',
  'handoffTokens',
]);

const WATERMARK_OPTION_KEYS = Object.freeze([
  'env',
  'settings',
  'effectiveSettings',
  'settingsSnapshot',
  'watermarks',
  'userWatermarks',
  'overrideWatermarks',
  'watermarkOverrides',
  'project',
  'projectConstraints',
  'projectWatermarks',
  'projectPolicy',
  'constraints',
  'enforced',
  'enforcedWatermarks',
  'forced',
  'forcedWatermarks',
  'lockedWatermarks',
  'preset',
  'basePreset',
]);

const PROJECT_WATERMARK_KEYS = Object.freeze([
  'project',
  'projectConstraints',
  'projectWatermarks',
  'projectPolicy',
  'constraints',
  'enforced',
  'enforcedWatermarks',
  'forced',
  'forcedWatermarks',
  'lockedWatermarks',
  'orgConstraints',
]);

function readBagValue(bag, key) {
  if (!isPlainRecord(bag)) return null;
  if (hasOwn(bag, key)) {
    const value = readPositiveIntOrNull(bag[key]);
    if (value !== null) return value;
  }
  const dotted = `modeBudget.${key}`;
  if (hasOwn(bag, dotted)) {
    const value = readPositiveIntOrNull(bag[dotted]);
    if (value !== null) return value;
  }
  if (isPlainRecord(bag.modeBudget) && hasOwn(bag.modeBudget, key)) {
    const value = readPositiveIntOrNull(bag.modeBudget[key]);
    if (value !== null) return value;
  }
  return null;
}

/** Read a watermark pair from one config-shaped object (flat, dotted or nested). */
function readPairFromContainer(container) {
  const pair = { softWarnTokens: null, hardStopTokens: null };
  if (!isPlainRecord(container)) return pair;
  const bags = [container];
  for (const nestedKey of ['modeBudget', 'watermarks', 'contextWatermarks', 'budget', 'context']) {
    if (isPlainRecord(container[nestedKey])) bags.push(container[nestedKey]);
  }
  for (const bag of bags) {
    if (pair.softWarnTokens === null) {
      for (const key of SOFT_WATERMARK_KEYS) {
        const value = readBagValue(bag, key);
        if (value !== null) {
          pair.softWarnTokens = value;
          break;
        }
      }
    }
    if (pair.hardStopTokens === null) {
      for (const key of HARD_WATERMARK_KEYS) {
        const value = readBagValue(bag, key);
        if (value !== null) {
          pair.hardStopTokens = value;
          break;
        }
      }
    }
    if (pair.softWarnTokens !== null && pair.hardStopTokens !== null) break;
  }
  return pair;
}

/**
 * Flatten a settings document / effective snapshot into ordered containers:
 * user overrides first, then effective values, then a nested snapshot, then
 * the document itself (preset/base defaults live on the document).
 */
function collectWatermarkContainers(settings) {
  const containers = [];
  const seen = new Set();
  const visit = (value, depth) => {
    if (!isPlainRecord(value) || depth > 4 || seen.has(value)) return;
    seen.add(value);
    for (const key of ['overrides', 'presetOverrides', 'userOverrides']) {
      if (isPlainRecord(value[key])) containers.push(value[key]);
    }
    for (const key of ['watermarks', 'contextWatermarks', 'userWatermarks']) {
      if (isPlainRecord(value[key])) containers.push(value[key]);
    }
    for (const key of ['values', 'effectiveValues', 'effective', 'snapshot']) {
      if (isPlainRecord(value[key])) {
        containers.push(value[key]);
        visit(value[key], depth + 1);
      }
    }
    if (isPlainRecord(value.settings)) visit(value.settings, depth + 1);
    containers.push(value);
  };
  visit(settings, 0);
  return containers;
}

function readPairFromContainers(containers) {
  const out = { softWarnTokens: null, hardStopTokens: null };
  for (const container of containers) {
    const pair = readPairFromContainer(container);
    if (out.softWarnTokens === null && pair.softWarnTokens !== null) {
      out.softWarnTokens = pair.softWarnTokens;
    }
    if (out.hardStopTokens === null && pair.hardStopTokens !== null) {
      out.hardStopTokens = pair.hardStopTokens;
    }
    if (out.softWarnTokens !== null && out.hardStopTokens !== null) break;
  }
  return out;
}

function normalizePresetId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim().toLowerCase();
  return hasOwn(CONTEXT_WATERMARK_PRESETS, id) ? id : '';
}

function readPresetFromSettings(settings) {
  if (!isPlainRecord(settings)) return '';
  for (const container of collectWatermarkContainers(settings)) {
    for (const key of ['basePreset', 'preset', 'base_preset']) {
      if (!hasOwn(container, key)) continue;
      const id = normalizePresetId(container[key]);
      if (id) return id;
    }
  }
  return '';
}

function collectProjectWatermarkContainers(options, settings) {
  const containers = [];
  const collect = (source) => {
    if (!isPlainRecord(source)) return;
    for (const key of PROJECT_WATERMARK_KEYS) {
      if (isPlainRecord(source[key])) containers.push(source[key]);
    }
  };
  collect(options);
  collect(settings);
  return containers;
}

function readEnvWatermarkPair(env) {
  const e = isPlainRecord(env) ? env : {};
  const softRaw =
    e.DSH_BRIDGE_CONTEXT_SOFT_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_SOFT_THRESHOLD;
  const hardRaw =
    e.DSH_BRIDGE_CONTEXT_HARD_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_HARD_THRESHOLD;
  return {
    softWarnTokens: readPositiveIntOrNull(softRaw),
    hardStopTokens: readPositiveIntOrNull(hardRaw),
  };
}

function isWatermarkOptionsObject(value) {
  if (!isPlainRecord(value)) return false;
  return WATERMARK_OPTION_KEYS.some((key) => hasOwn(value, key));
}

/**
 * Resolve the effective watermark config through the unified priority chain:
 * project hard constraint > environment > user override / effective settings >
 * preset > built-in defaults (65k / 120k).
 */
function resolveContextWatermarkConfig(env, options = {}) {
  const opts = isPlainRecord(options) ? options : {};
  const settings = isPlainRecord(opts.settings)
    ? opts.settings
    : isPlainRecord(opts.effectiveSettings)
      ? opts.effectiveSettings
      : isPlainRecord(opts.settingsSnapshot)
        ? opts.settingsSnapshot
        : null;

  let softWarnTokens = CONTEXT_WATERMARKS.softWarnMin;
  let hardStopTokens = CONTEXT_WATERMARKS.hardStopMin;
  let softSource = 'default';
  let hardSource = 'default';

  const applyPair = (pair, source) => {
    if (!isPlainRecord(pair)) return;
    if (pair.softWarnTokens !== null && pair.softWarnTokens !== undefined) {
      softWarnTokens = pair.softWarnTokens;
      softSource = source;
    }
    if (pair.hardStopTokens !== null && pair.hardStopTokens !== undefined) {
      hardStopTokens = pair.hardStopTokens;
      hardSource = source;
    }
  };

  // 1. Preset (lowest layer above built-in defaults).
  const presetId = normalizePresetId(
    opts.preset ?? opts.basePreset ?? readPresetFromSettings(settings),
  );
  if (presetId) applyPair(CONTEXT_WATERMARK_PRESETS[presetId], 'preset');

  // 2. User override / effective settings snapshot.
  if (settings) {
    applyPair(readPairFromContainers(collectWatermarkContainers(settings)), 'settings');
  }
  const directUserSources = [
    opts.watermarks,
    opts.userWatermarks,
    opts.overrideWatermarks,
    opts.watermarkOverrides,
    opts.modeBudget,
    opts.contextWatermarks,
  ].filter(isPlainRecord);
  const directUserPair = { softWarnTokens: null, hardStopTokens: null };
  for (const source of directUserSources) {
    const pair = readPairFromContainer(source);
    if (directUserPair.softWarnTokens === null && pair.softWarnTokens !== null) {
      directUserPair.softWarnTokens = pair.softWarnTokens;
    }
    if (directUserPair.hardStopTokens === null && pair.hardStopTokens !== null) {
      directUserPair.hardStopTokens = pair.hardStopTokens;
    }
  }
  applyPair(directUserPair, 'watermarks');

  // 3. Environment variables.
  applyPair(readEnvWatermarkPair(env), 'env');

  // 4. Project hard constraint (highest priority).
  applyPair(
    readPairFromContainers(collectProjectWatermarkContainers(opts, settings)),
    'project',
  );

  if (hardStopTokens <= softWarnTokens) hardStopTokens = softWarnTokens + 1;

  const config = {
    softWarnTokens,
    softWarnMaxTokens: CONTEXT_WATERMARKS.softWarnMax,
    hardStopTokens,
    hardStopMaxTokens: CONTEXT_WATERMARKS.hardStopMax,
    slimHandoffMaxBytes: SLIM_HANDOFF_MAX_BYTES,
  };
  Object.defineProperty(config, 'sources', {
    value: Object.freeze({
      softWarn: softSource,
      hardStop: hardSource,
      preset: presetId || 'default',
    }),
    enumerable: false,
  });
  return config;
}

/**
 * Read the two-tier context watermark thresholds through the unified chain.
 *
 * Backward compatible forms:
 * - `readContextWatermarkConfig(env)` reads only the env map (legacy callers).
 * - `readContextWatermarkConfig(env, options)` layers settings/watermarks/project.
 * - `readContextWatermarkConfig({ env, settings, watermarks, project, preset })`
 *   is accepted as a single options object too.
 *
 * Supported env aliases:
 * - soft: DSH_BRIDGE_CONTEXT_SOFT_TOKENS / _SOFT_WARN_TOKENS / _SOFT_THRESHOLD
 * - hard: DSH_BRIDGE_CONTEXT_HARD_TOKENS / _HARD_STOP_TOKENS / _HARD_THRESHOLD
 *
 * `hardStopTokens` is always clamped above `softWarnTokens`.
 *
 * @param {Record<string, string | undefined> | Record<string, any>} [env]
 * @param {Record<string, any>} [options]
 */
export function readContextWatermarkConfig(env = process.env, options) {
  let envSource = env;
  let opts = isPlainRecord(options) ? options : {};
  if (isWatermarkOptionsObject(env)) {
    opts = { ...env, ...opts };
    if (hasOwn(env, 'env')) {
      envSource = env.env;
    } else if (
      Object.keys(env).some((key) => /^DSH_BRIDGE_CONTEXT_/.test(key))
    ) {
      envSource = env;
    } else {
      envSource = opts.env !== undefined ? opts.env : process.env;
    }
  }
  return resolveContextWatermarkConfig(envSource, opts);
}

/**
 * Refresh an LRU entry (delete + re-insert so it becomes most-recent) and
 * evict the oldest entries beyond `maxEntries`.
 *
 * @template T
 * @param {Map<string, T>} map
 * @param {string} key
 * @param {T} value
 * @param {number} [maxEntries]
 * @returns {Map<string, T>}
 */
export function touchLruEntry(map, key, value, maxEntries = CURSOR_MAP_MAX_ENTRIES) {
  if (!(map instanceof Map)) return map;
  const numericLimit = Number(maxEntries);
  const limit = Number.isFinite(numericLimit)
    ? Math.max(0, Math.floor(numericLimit))
    : CURSOR_MAP_MAX_ENTRIES;
  const hadKey = map.has(key);
  const nextValue = hadKey && value === undefined ? map.get(key) : value;
  if (hadKey) map.delete(key);
  if (limit > 0) map.set(key, nextValue);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return map;
}

/**
 * Evaluate the two-tier context watermark gate.
 *
 * New call form: `evaluateContextWatermark(tokens, options)`.
 * Legacy object form `evaluateContextWatermark({ contextTokens, ... })` is
 * still supported and 100% behavior-compatible.
 *
 * Effective thresholds follow the unified chain: project hard constraint >
 * env > user settings/watermarks > preset > defaults (65k / 120k).
 *
 * - below soft: ok
 * - >= soft and < hard: soft_warn (compact/close out, never interrupt in-flight work)
 * - >= hard or ttlExpired: hard_stop (checkpoint + handoff, 150k hard cap)
 *
 * @param {number | string | { contextTokens?: number, inFlightStep?: boolean, ttlExpired?: boolean, env?: Record<string, any>, settings?: Record<string, any>, watermarks?: Record<string, any>, project?: Record<string, any>, preset?: string }} [tokensOrOptions]
 * @param {Record<string, any>} [maybeOptions]
 */
export function evaluateContextWatermark(tokensOrOptions = {}, maybeOptions) {
  const second = isPlainRecord(maybeOptions) ? maybeOptions : {};
  let input;
  if (isPlainRecord(tokensOrOptions)) {
    input = { ...second, ...tokensOrOptions };
  } else {
    input = { ...second, contextTokens: tokensOrOptions };
  }

  const tokens = toContextTokens(input.contextTokens ?? input.tokens ?? 0);
  const inFlight = Boolean(input.inFlightStep ?? input.inFlight);
  const expired = Boolean(input.ttlExpired ?? input.expired);
  const envSource = input.env === undefined ? process.env : input.env;
  const config = resolveContextWatermarkConfig(envSource, input);

  const softWarnMin = config.softWarnTokens;
  const softWarnMax = config.softWarnMaxTokens;
  const hardStopMin = config.hardStopTokens;
  const hardStopMax = config.hardStopMaxTokens;

  let level;
  let reason;
  if (expired) {
    level = 'hard_stop';
    reason = 'ttl_expired';
  } else if (tokens >= hardStopMin) {
    level = 'hard_stop';
    reason = tokens >= hardStopMax
      ? 'hard_stop_limit_reached'
      : 'hard_stop_threshold_reached';
  } else if (tokens >= softWarnMin) {
    level = 'soft_warn';
    reason = tokens >= softWarnMax
      ? 'soft_warn_high'
      : 'soft_warn_threshold_reached';
  } else {
    level = 'ok';
    reason = 'below_soft_warn';
  }

  const isHardStop = level === 'hard_stop';

  const result = {
    level,
    reason,
    contextTokens: tokens,
    inFlightStep: inFlight,
    ttlExpired: expired,
    softWarnMin,
    softWarnMax,
    hardStopMin,
    hardStopMax,
    shouldHandoff: isHardStop,
    shouldCompact: level === 'soft_warn' || isHardStop,
    allowNewBranch: level === 'ok',
    // Soft warnings never interrupt an in-flight Step A; hard stops only
    // interrupt at a safe checkpoint (not mid-step).
    interruptAllowed: isHardStop && !inFlight,
    requiresSafeCheckpoint: isHardStop && inFlight,
    deferUntilSafeCheckpoint: isHardStop && inFlight,
    atHardLimit: isHardStop && (expired || tokens >= hardStopMax),
  };
  // Non-enumerable aliases/metadata keep the legacy result shape intact.
  Object.defineProperty(result, 'softWarnTokens', {
    value: softWarnMin,
    enumerable: false,
  });
  Object.defineProperty(result, 'softWarnMaxTokens', {
    value: softWarnMax,
    enumerable: false,
  });
  Object.defineProperty(result, 'hardStopTokens', {
    value: hardStopMin,
    enumerable: false,
  });
  Object.defineProperty(result, 'hardStopMaxTokens', {
    value: hardStopMax,
    enumerable: false,
  });
  Object.defineProperty(result, 'config', {
    value: config,
    enumerable: false,
  });
  Object.defineProperty(result, 'sources', {
    value: config.sources,
    enumerable: false,
  });
  return result;
}

/**
 * Break-even remaining steps: $K^* = 24 * U_reread / J_dropped$.
 * When the dropped-context denominator is non-positive, switching never pays
 * back, so return Infinity.
 *
 * @param {{ rereadUncachedTokens?: number, droppedContextTokens?: number }} [input]
 * @returns {number}
 */
export function computeSwitchBreakEvenSteps({
  rereadUncachedTokens = 0,
  droppedContextTokens = 0,
} = {}) {
  const reread = Number(rereadUncachedTokens);
  const dropped = Number(droppedContextTokens);
  if (!Number.isFinite(dropped) || dropped <= 0) return Infinity;
  const safeReread = Number.isFinite(reread) && reread > 0 ? reread : 0;
  return (24 * safeReread) / dropped;
}

/**
 * Decide whether to switch warehouses (start a fresh session with a slim
 * handoff packet) or keep the current session.
 *
 * Switch only when:
 * - TTL expired, or context touched the 120k-150k hard stop; or
 * - a slim handoff packet (<= 4k tokens) exists AND expectedRemainingSteps > K*.
 *
 * A 65k-80k soft warning alone never switches or interrupts in-flight work.
 * Watermark inputs (`env`, `settings`, `watermarks`, `project`, `preset`) are
 * forwarded to `evaluateContextWatermark` so this helper consumes the same
 * unified priority chain.
 *
 * @param {{
 *   rereadUncachedTokens?: number,
 *   droppedContextTokens?: number,
 *   expectedRemainingSteps?: number,
 *   slimHandoffTokens?: number,
 *   contextTokens?: number,
 *   ttlExpired?: boolean,
 *   env?: Record<string, any>,
 *   settings?: Record<string, any>,
 *   effectiveSettings?: Record<string, any>,
 *   settingsSnapshot?: Record<string, any>,
 *   watermarks?: Record<string, any>,
 *   project?: Record<string, any>,
 *   projectConstraints?: Record<string, any>,
 *   projectWatermarks?: Record<string, any>,
 *   preset?: string,
 *   basePreset?: string,
 * }} [input]
 */
export function evaluateHandoffRoute({
  rereadUncachedTokens = 0,
  droppedContextTokens = 0,
  expectedRemainingSteps = 0,
  slimHandoffTokens,
  contextTokens = 0,
  ttlExpired = false,
  env,
  settings,
  effectiveSettings,
  settingsSnapshot,
  watermarks,
  project,
  projectConstraints,
  projectWatermarks,
  preset,
  basePreset,
} = {}) {
  const kStar = computeSwitchBreakEvenSteps({
    rereadUncachedTokens,
    droppedContextTokens,
  });
  const remainingRaw = Number(expectedRemainingSteps);
  const remaining = Number.isFinite(remainingRaw) && remainingRaw > 0 ? remainingRaw : 0;
  const slimRaw = Number(slimHandoffTokens);
  const slimProvided = slimHandoffTokens !== undefined && slimHandoffTokens !== null;
  const slimTokens = slimProvided && Number.isFinite(slimRaw) && slimRaw >= 0 ? slimRaw : null;
  const slimWithinBudget =
    slimTokens !== null && slimTokens <= SLIM_HANDOFF_TOKEN_BUDGET;

  const expired = Boolean(ttlExpired);
  const watermark = evaluateContextWatermark({
    contextTokens,
    inFlightStep: false,
    ttlExpired: expired,
    env,
    settings,
    effectiveSettings,
    settingsSnapshot,
    watermarks,
    project,
    projectConstraints,
    projectWatermarks,
    preset,
    basePreset,
  });

  let shouldSwitch = false;
  let reason;
  const reasons = [];

  if (expired) {
    shouldSwitch = true;
    reason = 'ttl_expired';
    reasons.push('ttl_expired');
  } else if (watermark.level === 'hard_stop') {
    shouldSwitch = true;
    reason = 'context_hard_stop';
    reasons.push('context_hard_stop');
  } else if (!slimWithinBudget) {
    reason = slimTokens === null ? 'slim_handoff_missing' : 'slim_handoff_over_budget';
    reasons.push(reason);
  } else if (remaining > kStar) {
    shouldSwitch = true;
    reason = 'economics_remaining_steps_exceed_break_even';
    reasons.push(reason);
  } else {
    reason = kStar === Infinity ? 'break_even_unreachable' : 'break_even_not_met';
    reasons.push(reason);
  }

  if (expired || watermark.level === 'hard_stop') {
    if (slimWithinBudget) reasons.push('slim_handoff_within_budget');
    else if (slimTokens === null) reasons.push('slim_handoff_missing');
    else reasons.push('slim_handoff_over_budget');
  }

  return {
    route: shouldSwitch ? 'switch' : 'keep',
    decision: shouldSwitch ? 'switch' : 'keep',
    shouldSwitch,
    shouldHandoff: shouldSwitch,
    reason,
    reasons,
    kStar,
    breakEvenSteps: kStar,
    expectedRemainingSteps: remaining,
    slimHandoffTokens: slimTokens,
    slimHandoffWithinBudget: slimWithinBudget,
    contextTokens: watermark.contextTokens,
    ttlExpired: expired,
    watermark,
  };
}
