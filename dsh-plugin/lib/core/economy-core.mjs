/**
 * economy-core.mjs — Wave 2-A/2-B shared economy kernel.
 *
 * Zero-dependency pure ESM module shared by the host plugin and the thin
 * clients (kept byte-identical in `clients/agy-plugin/bin/lib/economy-core.mjs`):
 * 1. Per-provider cache TTL (AGY 5min vs Codex Astra 30min read renewal).
 * 2. Two-tier context watermark gate (65k soft warn, 120k hard stop, 150k cap).
 * 3. $K^*$ switch break-even economics ($K^* = 24 * U_reread / J_dropped$).
 * 4. Shared economy constants (slim handoff, LRU cursor map, preview limits)
 *    and pure helpers (env watermark config, LRU touch/evict).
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

export const SLIM_HANDOFF_TOKEN_BUDGET = 4000;

export const SLIM_HANDOFF_MAX_BYTES = 4096;

export const CURSOR_MAP_MAX_ENTRIES = 512;

export const PREVIEW_HISTORY_MAX_ITEMS = 3;

export const LIVE_PREVIEW_MAX_CHARS = 240;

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

function readPositiveInt(value, fallback) {
  const parsed = readNonNegativeInt(value);
  return parsed !== null && parsed > 0 ? parsed : fallback;
}

/**
 * Read the two-tier context watermark thresholds with env overrides.
 * Defaults come from `CONTEXT_WATERMARKS` / `SLIM_HANDOFF_MAX_BYTES`.
 * `hardStopTokens` is always clamped above `softWarnTokens`.
 *
 * Supported env aliases:
 * - soft: DSH_BRIDGE_CONTEXT_SOFT_TOKENS / _SOFT_WARN_TOKENS / _SOFT_THRESHOLD
 * - hard: DSH_BRIDGE_CONTEXT_HARD_TOKENS / _HARD_STOP_TOKENS / _HARD_THRESHOLD
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function readContextWatermarkConfig(env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  const softRaw =
    e.DSH_BRIDGE_CONTEXT_SOFT_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_SOFT_THRESHOLD;
  const hardRaw =
    e.DSH_BRIDGE_CONTEXT_HARD_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS ??
    e.DSH_BRIDGE_CONTEXT_HARD_THRESHOLD;
  const softWarnTokens = readPositiveInt(softRaw, CONTEXT_WATERMARKS.softWarnMin);
  let hardStopTokens = readPositiveInt(hardRaw, CONTEXT_WATERMARKS.hardStopMin);
  if (hardStopTokens <= softWarnTokens) hardStopTokens = softWarnTokens + 1;
  return {
    softWarnTokens,
    softWarnMaxTokens: CONTEXT_WATERMARKS.softWarnMax,
    hardStopTokens,
    hardStopMaxTokens: CONTEXT_WATERMARKS.hardStopMax,
    slimHandoffMaxBytes: SLIM_HANDOFF_MAX_BYTES,
  };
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
 * - < 65k: ok
 * - >= 65k and < 120k: soft_warn (compact/close out, never interrupt in-flight work)
 * - >= 120k or ttlExpired: hard_stop (checkpoint + handoff, 150k hard cap)
 *
 * @param {{ contextTokens?: number, inFlightStep?: boolean, ttlExpired?: boolean }} [input]
 */
export function evaluateContextWatermark({
  contextTokens = 0,
  inFlightStep = false,
  ttlExpired = false,
} = {}) {
  const tokens = toContextTokens(contextTokens);
  const inFlight = Boolean(inFlightStep);
  const expired = Boolean(ttlExpired);

  let level;
  let reason;
  if (expired) {
    level = 'hard_stop';
    reason = 'ttl_expired';
  } else if (tokens >= CONTEXT_WATERMARKS.hardStopMin) {
    level = 'hard_stop';
    reason = tokens >= CONTEXT_WATERMARKS.hardStopMax
      ? 'hard_stop_limit_reached'
      : 'hard_stop_threshold_reached';
  } else if (tokens >= CONTEXT_WATERMARKS.softWarnMin) {
    level = 'soft_warn';
    reason = tokens >= CONTEXT_WATERMARKS.softWarnMax
      ? 'soft_warn_high'
      : 'soft_warn_threshold_reached';
  } else {
    level = 'ok';
    reason = 'below_soft_warn';
  }

  const isHardStop = level === 'hard_stop';

  return {
    level,
    reason,
    contextTokens: tokens,
    inFlightStep: inFlight,
    ttlExpired: expired,
    softWarnMin: CONTEXT_WATERMARKS.softWarnMin,
    softWarnMax: CONTEXT_WATERMARKS.softWarnMax,
    hardStopMin: CONTEXT_WATERMARKS.hardStopMin,
    hardStopMax: CONTEXT_WATERMARKS.hardStopMax,
    shouldHandoff: isHardStop,
    shouldCompact: level === 'soft_warn' || isHardStop,
    allowNewBranch: level === 'ok',
    // Soft warnings never interrupt an in-flight Step A; hard stops only
    // interrupt at a safe checkpoint (not mid-step).
    interruptAllowed: isHardStop && !inFlight,
    requiresSafeCheckpoint: isHardStop && inFlight,
    deferUntilSafeCheckpoint: isHardStop && inFlight,
    atHardLimit: isHardStop && (expired || tokens >= CONTEXT_WATERMARKS.hardStopMax),
  };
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
 *
 * @param {{
 *   rereadUncachedTokens?: number,
 *   droppedContextTokens?: number,
 *   expectedRemainingSteps?: number,
 *   slimHandoffTokens?: number,
 *   contextTokens?: number,
 *   ttlExpired?: boolean,
 * }} [input]
 */
export function evaluateHandoffRoute({
  rereadUncachedTokens = 0,
  droppedContextTokens = 0,
  expectedRemainingSteps = 0,
  slimHandoffTokens,
  contextTokens = 0,
  ttlExpired = false,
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
