// Shared by the settings host, the bundled panel and the standalone AGY hooks.
// Keep this module pure: previewing a draft must not read or write settings.
function tier(soft, hard, rounds, advisory) {
  return Object.freeze({
    'modeBudget.softWarnTokens': soft,
    'modeBudget.maxContextTokens': hard,
    'modeBudget.maxRounds': rounds,
    'modeBudget.rateLimitNudgeAfterCalls': advisory,
  });
}

export const USAGE_TIERS = Object.freeze({
  economy: tier(40000, 80000, 12, 2),
  balanced: tier(65000, 120000, 20, 4),
  turbo: tier(80000, 150000, 32, 5),
});
export const AGY_THRESHOLDS = Object.freeze(Object.keys(USAGE_TIERS.balanced));

export function usageMode(value, fallback = 'balanced') {
  return typeof value === 'string' && Object.hasOwn(USAGE_TIERS, value) ? value : fallback;
}

// Zero means no additional preview cap. Explicit client caps bypass this policy.
export function previewChars(mode, fallback) {
  return mode === 'economy' ? 1200 : mode === 'turbo' ? 0 : fallback;
}

// Match the context hook's environment aliases and positive integer parsing.
export function contextLocks(env) {
  const soft = env.DSH_BRIDGE_CONTEXT_SOFT_TOKENS ?? env.DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS
    ?? env.DSH_BRIDGE_CONTEXT_SOFT_THRESHOLD;
  const hard = env.DSH_BRIDGE_CONTEXT_HARD_TOKENS ?? env.DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS
    ?? env.DSH_BRIDGE_CONTEXT_HARD_THRESHOLD;
  const locks = {};
  for (const [key, raw] of [['modeBudget.softWarnTokens', soft], ['modeBudget.maxContextTokens', hard]]) {
    const value = Math.floor(Number(raw));
    if (Number.isFinite(value) && value > 0) locks[key] = value;
  }
  return locks;
}

export function usageValues({ basePreset, overrides = {}, locked = {}, history = { agy: 0 } }) {
  const base = usageMode(locked.basePreset, usageMode(basePreset));
  const agy = usageMode(overrides['endpointQuota.agy.mode'], base);
  const values = {};
  for (const [app, fallback] of Object.entries(history)) {
    const key = `endpointQuota.${app}.historyPreviewChars`;
    const mode = usageMode(overrides[`endpointQuota.${app}.mode`], base);
    values[key] = locked[key] ?? previewChars(mode, fallback);
    const quota = `endpointQuota.${app}.ignoreQuota`;
    values[quota] = overrides[quota] === true;
  }
  for (const key of AGY_THRESHOLDS) {
    values[key] = locked[key] ?? overrides[key] ?? USAGE_TIERS[agy][key];
  }
  // The hook must warn before the handoff, even across mixed manual/preset values.
  const soft = 'modeBudget.softWarnTokens';
  const hard = 'modeBudget.maxContextTokens';
  if (values[hard] <= values[soft]) {
    // Move the inherited side of a mixed pair. For two explicit values keep
    // the hook's existing ordering rule without rewriting either saved value.
    if (values[hard] > 1 && locked[soft] == null && overrides[soft] == null) {
      values[soft] = values[hard] - 1;
    } else {
      values[hard] = values[soft] + 1;
    }
  }
  return values;
}

export function usageChanges(input, nextPreset, edits = {}, restore = []) {
  const overrides = { ...input.overrides, ...edits };
  for (const key of restore) delete overrides[key];
  const before = usageValues(input);
  const after = usageValues({ ...input, basePreset: nextPreset, overrides });
  return Object.keys(before)
    .filter(key => before[key] !== after[key])
    .map(key => ({ key, before: before[key], after: after[key] }));
}
