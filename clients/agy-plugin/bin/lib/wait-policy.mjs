/**
 * Unified wait-budget and deadline policy for the AGY hooks (Batch D Wave 2
 * Chunk R).
 *
 * Three tools have three distinct budget contracts:
 *
 *   dsh_wait (single / batch)
 *     - timeoutSec absent / empty / non-numeric -> continuation allowed
 *       (the bridge defaults to 120s);
 *     - timeoutSec > 0                         -> continuation allowed;
 *     - timeoutSec <= 0                        -> continuation forbidden.
 *
 *   dsh_create_session
 *     - waitTimeoutSec > 0                     -> continuation allowed;
 *     - absent / empty / <= 0 / invalid        -> continuation forbidden.
 *
 *   codex_wait
 *     - timeoutMs takes precedence over timeoutSec whenever it carries an
 *       explicit finite number (zero / negative included);
 *     - neither field present                  -> continuation allowed
 *       (the bridge defaults to 210s);
 *     - the decisive field is <= 0             -> continuation forbidden.
 *
 * "Absent", "empty" (`''`, `null`, whitespace) and "explicit zero / negative"
 * are deliberately kept apart: an empty UI field is not a zero-second wait.
 *
 * The module is pure and dependency-free (Node built-ins only) so it can be
 * copied with the AGY plugin and imported by both PreToolUse and PostToolUse.
 */

const ALLOWED_SERVERS = new Set(['dsh-bridge_dsh', 'dsh-agy-bridge_dsh', 'dsh']);
const LAZY_DISPATCHER_NAMES = new Set(['call_mcp_tool', 'mcp_tool', 'mcp']);
const DIRECT_NAME_RE =
  /^(?:mcp_+)?(dsh-bridge_dsh|dsh-agy-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i;

export const WAIT_TOOL_NAMES = Object.freeze(['dsh_wait', 'dsh_create_session', 'codex_wait']);

export const WAIT_POLICY_DEFAULTS = Object.freeze({
  dshWaitDefaultTimeoutSec: 120,
  codexWaitDefaultTimeoutSec: 210,
  agyWaitCallerCapMs: 240_000,
  cacheTtlSec: 270,
  minSliceMs: 1_000,
});

export const WAIT_DEADLINE_DEFAULTS = Object.freeze({
  cacheTtlSec: 270,
  cacheTtlMinSec: 30,
  cacheTtlMaxSec: 600,
  callCapMs: 240_000,
  minSliceMs: 1_000,
});

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asObject(value) {
  return isPlainRecord(value) ? value : {};
}

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

/**
 * Resolve `{ tool, form }` for a tool call. A caller-supplied `matched` object
 * (from the hook's existing matchers) always wins; otherwise the accepted
 * Direct / Lazy shapes are recognized here.
 *
 * @param {{name?: string, args?: Record<string, unknown>, arguments?: Record<string, unknown>}|null} toolCall
 * @param {{tool?: string, form?: 'direct'|'lazy'}|null} [matched]
 * @returns {{tool: string, form: 'direct'|'lazy'}|null}
 */
export function resolveWaitToolIdentity(toolCall, matched = null) {
  if (matched && typeof matched === 'object') {
    const tool = nonEmptyText(matched.tool).toLowerCase();
    if (WAIT_TOOL_NAMES.includes(tool)) {
      return { tool, form: matched.form === 'lazy' ? 'lazy' : 'direct' };
    }
  }
  const source = asObject(toolCall);
  const rawName = nonEmptyText(source.name);
  if (rawName === '') return null;
  const args =
    asObject(source.args) || asObject(source.arguments) || asObject(source.Arguments) || {};

  if (LAZY_DISPATCHER_NAMES.has(rawName)) {
    const server = nonEmptyText(args.ServerName) || nonEmptyText(args.serverName);
    const tool = (nonEmptyText(args.ToolName) || nonEmptyText(args.toolName)).toLowerCase();
    if (WAIT_TOOL_NAMES.includes(tool) && (server === '' || ALLOWED_SERVERS.has(server))) {
      return { tool, form: 'lazy' };
    }
    return null;
  }

  const direct = DIRECT_NAME_RE.exec(rawName);
  if (direct) {
    const tool = direct[2].toLowerCase();
    if (WAIT_TOOL_NAMES.includes(tool)) return { tool, form: 'direct' };
    return null;
  }
  if (WAIT_TOOL_NAMES.includes(rawName)) return { tool: rawName, form: 'direct' };
  return null;
}

/**
 * Pull the effective argument bags out of a Direct or Lazy call. Lazy accepts
 * both `Arguments` and `arguments`; the outer bag remains available as a
 * legacy fallback for callers that placed a field at the dispatcher level.
 *
 * @param {unknown} toolCall
 * @param {{tool?: string, form?: string}|null} matched
 * @returns {{outer: Record<string, unknown>, inner: Record<string, unknown>, argKey: string|null}}
 */
export function extractWaitBudgetArgs(toolCall, matched = null) {
  const source = asObject(toolCall);
  const wrapped = isPlainRecord(source.args)
    ? source.args
    : isPlainRecord(source.arguments)
      ? source.arguments
      : isPlainRecord(source.Arguments)
        ? source.Arguments
        : null;
  // Tests and a few callers invoke the policy with a bare argument object
  // (no hook wrapper). Treat that object as the outer bag.
  const outer = wrapped || asObject(source);
  const form = matched && matched.form === 'lazy' ? 'lazy' : 'direct';
  if (form !== 'lazy') return { outer, inner: outer, argKey: null };

  let argKey = null;
  if (hasOwn(outer, 'Arguments') && isPlainRecord(outer.Arguments)) argKey = 'Arguments';
  else if (hasOwn(outer, 'arguments') && isPlainRecord(outer.arguments)) argKey = 'arguments';
  const inner = argKey ? outer[argKey] : {};
  return { outer, inner, argKey };
}

function readBudgetField(inner, outer, names) {
  for (const name of names) {
    if (hasOwn(inner, name)) return { name, value: inner[name], source: 'inner' };
    if (inner !== outer && hasOwn(outer, name)) return { name, value: outer[name], source: 'outer' };
  }
  return { name: names[0], value: undefined, source: 'none' };
}

/**
 * Classify one raw timeout value. Never throws.
 *
 * @param {unknown} raw
 * @returns {{state: 'absent'|'empty'|'invalid'|'zero'|'negative'|'positive', value: number|null, raw: unknown}}
 */
export function parseBudgetValue(raw) {
  if (raw === undefined || raw === null) return { state: 'absent', value: null, raw };
  if (typeof raw === 'string' && raw.trim() === '') return { state: 'empty', value: null, raw };
  if (typeof raw === 'string' || typeof raw === 'number') {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) return { state: 'invalid', value: null, raw };
    if (numeric > 0) return { state: 'positive', value: numeric, raw };
    if (numeric === 0) return { state: 'zero', value: 0, raw };
    return { state: 'negative', value: numeric, raw };
  }
  return { state: 'invalid', value: null, raw };
}

function explicitNumericState(state) {
  return state === 'positive' || state === 'zero' || state === 'negative';
}

/**
 * Classify the wait budget for one tool call.
 *
 * The returned object always carries `shouldContinue`. `timeoutState` is the
 * decisive field state (`absent|empty|invalid|zero|negative|positive`), and
 * `timeoutSource` names the field that decided it (`timeoutSec`, `timeoutMs`,
 * `waitTimeoutSec`, or `none`).
 *
 * @param {unknown} toolCall
 * @param {{tool?: string, form?: string}|null} [matched]
 * @returns {Record<string, any>}
 */
export function classifyWaitToolBudget(toolCall, matched = null) {
  const identity = resolveWaitToolIdentity(toolCall, matched);
  if (!identity) {
    return {
      ok: false,
      tool: '',
      form: '',
      kind: 'unknown',
      shouldContinue: false,
      reason: 'unsupported_tool',
      timeoutSpecified: false,
      timeoutState: 'absent',
      timeoutSource: 'none',
      effectiveTimeoutSec: null,
      rawTimeout: undefined,
    };
  }
  const { inner, outer } = extractWaitBudgetArgs(toolCall, identity);
  const base = {
    ok: true,
    tool: identity.tool,
    form: identity.form,
    kind: 'single',
    shouldContinue: false,
    reason: 'unspecified',
    timeoutSpecified: false,
    timeoutState: 'absent',
    timeoutSource: 'none',
    effectiveTimeoutSec: null,
    rawTimeout: undefined,
  };

  if (identity.tool === 'dsh_wait') {
    const field = readBudgetField(inner, outer, ['timeoutSec']);
    const parsed = parseBudgetValue(field.value);
    const targets = Array.isArray(inner.targets)
      ? inner.targets
      : Array.isArray(outer.targets)
        ? outer.targets
        : [];
    const kind = targets.length > 0 ? 'batch' : 'single';
    let shouldContinue = true;
    let reason = 'default_timeout';
    let effectiveTimeoutSec = WAIT_POLICY_DEFAULTS.dshWaitDefaultTimeoutSec;
    if (parsed.state === 'zero' || parsed.state === 'negative') {
      shouldContinue = false;
      reason = 'explicit_zero_or_negative_timeout';
      effectiveTimeoutSec = 0;
    } else if (parsed.state === 'positive') {
      reason = 'positive_timeout';
      effectiveTimeoutSec = parsed.value;
    } else if (parsed.state === 'empty') {
      reason = 'empty_default_timeout';
    } else if (parsed.state === 'invalid') {
      reason = 'invalid_default_timeout';
    }
    return {
      ...base,
      kind,
      shouldContinue,
      reason,
      timeoutSpecified: field.source !== 'none' && parsed.state !== 'absent' && parsed.state !== 'empty',
      timeoutState: parsed.state,
      timeoutSource: field.source === 'none' ? 'none' : 'timeoutSec',
      effectiveTimeoutSec,
      rawTimeout: parsed.raw,
    };
  }

  if (identity.tool === 'dsh_create_session') {
    const field = readBudgetField(inner, outer, ['waitTimeoutSec']);
    const parsed = parseBudgetValue(field.value);
    const shouldContinue = parsed.state === 'positive';
    const reason = shouldContinue
      ? 'positive_wait_timeout'
      : parsed.state === 'zero' || parsed.state === 'negative'
        ? 'explicit_zero_or_negative_wait_timeout'
        : 'wait_timeout_absent';
    return {
      ...base,
      shouldContinue,
      reason,
      timeoutSpecified: field.source !== 'none' && parsed.state !== 'absent' && parsed.state !== 'empty',
      timeoutState: parsed.state,
      timeoutSource: field.source === 'none' ? 'none' : 'waitTimeoutSec',
      effectiveTimeoutSec: shouldContinue ? parsed.value : 0,
      rawTimeout: parsed.raw,
    };
  }

  // codex_wait: timeoutMs wins over timeoutSec when it is an explicit number.
  const msField = readBudgetField(inner, outer, ['timeoutMs']);
  const secField = readBudgetField(inner, outer, ['timeoutSec']);
  const msParsed = parseBudgetValue(msField.value);
  const secParsed = parseBudgetValue(secField.value);
  let chosen = null;
  if (explicitNumericState(msParsed.state)) {
    chosen = { source: 'timeoutMs', parsed: msParsed };
  } else if (explicitNumericState(secParsed.state)) {
    chosen = { source: 'timeoutSec', parsed: secParsed };
  }
  if (chosen) {
    const positive = chosen.parsed.state === 'positive';
    const effectiveTimeoutSec =
      chosen.source === 'timeoutMs'
        ? positive
          ? chosen.parsed.value / 1000
          : 0
        : positive
          ? chosen.parsed.value
          : 0;
    return {
      ...base,
      shouldContinue: positive,
      reason: positive ? 'positive_timeout' : 'explicit_zero_or_negative_timeout',
      timeoutSpecified: true,
      timeoutState: chosen.parsed.state,
      timeoutSource: chosen.source,
      effectiveTimeoutSec,
      rawTimeout: chosen.parsed.raw,
      timeoutMsState: msParsed.state,
      timeoutSecState: secParsed.state,
    };
  }
  const fallbackState =
    msParsed.state !== 'absent' && msParsed.state !== 'empty'
      ? msParsed.state
      : secParsed.state;
  return {
    ...base,
    shouldContinue: true,
    reason: 'default_timeout',
    timeoutSpecified: false,
    timeoutState: fallbackState,
    timeoutSource: 'none',
    effectiveTimeoutSec: WAIT_POLICY_DEFAULTS.codexWaitDefaultTimeoutSec,
    rawTimeout: undefined,
    timeoutMsState: msParsed.state,
    timeoutSecState: secParsed.state,
  };
}

/**
 * Boolean convenience wrapper used by the hooks.
 *
 * @param {unknown} toolCall
 * @param {{tool?: string, form?: string}|null} [matched]
 */
export function shouldContinueWait(toolCall, matched = null) {
  return classifyWaitToolBudget(toolCall, matched).shouldContinue === true;
}

/** Read a positive epoch-millisecond value, or null. */
export function readEpochMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.floor(numeric);
}

export function clampCacheTtlSec(value, fallback = WAIT_DEADLINE_DEFAULTS.cacheTtlSec) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(
    WAIT_DEADLINE_DEFAULTS.cacheTtlMaxSec,
    Math.max(WAIT_DEADLINE_DEFAULTS.cacheTtlMinSec, Math.floor(numeric)),
  );
}

/** Whole-wait shared cache deadline recorded by PreToolUse (default now + 270s). */
export function resolveCacheDeadlineAt(args = {}, matchPlan = {}) {
  const plan = asObject(matchPlan);
  const env = asObject(plan.env);
  const cache =
    readEpochMs(args.cacheDeadlineAt) ??
    readEpochMs(plan.cacheDeadlineAt) ??
    readEpochMs(env.DSH_BRIDGE_CACHE_DEADLINE_AT);
  if (cache !== null) return cache;
  const legacy =
    readEpochMs(args.deadlineAtMs) ??
    readEpochMs(plan.deadlineAtMs) ??
    readEpochMs(env.DSH_BRIDGE_CACHE_DEADLINE_AT);
  if (legacy !== null) return legacy;
  const now = readEpochMs(plan.nowMs) ?? Date.now();
  const ttl = clampCacheTtlSec(plan.ttlSec ?? env.DSH_BRIDGE_CACHE_TTL_SEC);
  return Math.floor(now + ttl * 1000);
}

/**
 * The current MCP call's deadline is capped at 240s and can never outlive the
 * shared cache deadline.
 */
export function resolveCallDeadlineAt(nowMs, cacheDeadlineAt, capMs = WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs) {
  const cache = readEpochMs(cacheDeadlineAt);
  const now = readEpochMs(nowMs) ?? Date.now();
  const cap = Number.isFinite(Number(capMs)) && Number(capMs) > 0
    ? Math.floor(Number(capMs))
    : WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs;
  const byCap = now + cap;
  return cache === null ? byCap : Math.min(cache, byCap);
}

/**
 * Separated deadline resolver used by PostToolUse.
 *
 * `deadlineAtMs` is always the whole-wait cache deadline (never the MCP call's
 * 240s cap), so a 270s shared window is not silently shortened to 240s (or
 * 230s after a 10s margin). Callers that only have the legacy `deadlineAtMs`
 * field still work.
 *
 * @param {{
 *   effectiveArgs?: unknown,
 *   outerArgs?: unknown,
 *   stateEntry?: Record<string, any>|null,
 *   stateDocumentHasEntries?: boolean,
 *   opts?: Record<string, any>,
 *   env?: Record<string, any>,
 *   startedAtMs?: number,
 *   defaultTtlSec?: number,
 *   extraCacheDeadlineAt?: unknown,
 *   extraCallDeadlineAtMs?: unknown,
 * }} input
 */
export function resolveCacheDeadlineInfo(input = {}) {
  const raw = asObject(input);
  const effectiveArgs = asObject(raw.effectiveArgs);
  const outerArgs = asObject(raw.outerArgs);
  const opts = asObject(raw.opts);
  const env = asObject(raw.env);
  const stateEntry = isPlainRecord(raw.stateEntry) ? raw.stateEntry : null;

  const cacheCandidates = [];
  const addCache = (value) => {
    const ms = readEpochMs(value);
    if (ms !== null) cacheCandidates.push(ms);
  };
  addCache(opts.cacheDeadlineAt);
  addCache(effectiveArgs.cacheDeadlineAt);
  addCache(outerArgs.cacheDeadlineAt);
  addCache(stateEntry && stateEntry.cacheDeadlineAt);
  addCache(raw.extraCacheDeadlineAt);
  addCache(env.DSH_BRIDGE_CACHE_DEADLINE_AT);

  const callCandidates = [];
  const addCall = (value) => {
    const ms = readEpochMs(value);
    if (ms !== null) callCandidates.push(ms);
  };
  addCall(opts.callDeadlineAtMs);
  addCall(opts.deadlineAtMs);
  addCall(effectiveArgs.callDeadlineAtMs);
  addCall(effectiveArgs.deadlineAtMs);
  addCall(outerArgs.callDeadlineAtMs);
  addCall(outerArgs.deadlineAtMs);
  addCall(stateEntry && stateEntry.callDeadlineAtMs);
  addCall(raw.extraCallDeadlineAtMs);
  addCall(env.DSH_BRIDGE_DEADLINE_AT);

  const callDeadlineAtMs = callCandidates.length > 0 ? Math.min(...callCandidates) : null;

  if (cacheCandidates.length > 0) {
    const cacheDeadlineAt = Math.min(...cacheCandidates);
    return {
      deadlineAtMs: cacheDeadlineAt,
      cacheDeadlineAt,
      callDeadlineAtMs: callDeadlineAtMs === null ? null : Math.min(callDeadlineAtMs, cacheDeadlineAt),
      source: 'cache',
      fromState: Boolean(stateEntry),
      stateEntry,
    };
  }

  const stateLegacy = readEpochMs(stateEntry && stateEntry.deadlineAtMs);
  if (stateLegacy !== null) {
    return {
      deadlineAtMs: stateLegacy,
      cacheDeadlineAt: stateLegacy,
      callDeadlineAtMs: callDeadlineAtMs === null ? stateLegacy : Math.min(callDeadlineAtMs, stateLegacy),
      source: 'state-legacy',
      fromState: true,
      stateEntry,
    };
  }

  if (callCandidates.length > 0) {
    const explicit = Math.min(...callCandidates);
    return {
      deadlineAtMs: explicit,
      cacheDeadlineAt: explicit,
      callDeadlineAtMs: explicit,
      source: 'explicit',
      fromState: Boolean(stateEntry),
      stateEntry,
    };
  }

  // F5: a shared state document that exists but no longer holds this waitId
  // means the entry was evicted. Never invent a fresh 270s window.
  if (raw.stateDocumentHasEntries === true) {
    return {
      deadlineAtMs: null,
      cacheDeadlineAt: null,
      callDeadlineAtMs,
      source: 'missing',
      fromState: false,
      stateEntry,
    };
  }

  const base = readEpochMs(raw.startedAtMs) ?? Date.now();
  const ttl = clampCacheTtlSec(raw.defaultTtlSec ?? env.DSH_BRIDGE_CACHE_TTL_SEC);
  const legacyDeadline = Math.floor(base + ttl * 1000);
  return {
    deadlineAtMs: legacyDeadline,
    cacheDeadlineAt: legacyDeadline,
    callDeadlineAtMs:
      callDeadlineAtMs === null ? legacyDeadline : Math.min(callDeadlineAtMs, legacyDeadline),
    source: 'legacy-default',
    fromState: false,
    stateEntry,
  };
}

/** PostToolUse execution budget: shared cache deadline vs its own budget. */
export function resolvePostEffectiveDeadlineAt({
  cacheDeadlineAt,
  postStartedAtMs,
  deadlineSec = 150,
} = {}) {
  const cache = readEpochMs(cacheDeadlineAt);
  if (cache === null) return null;
  const started = readEpochMs(postStartedAtMs) ?? Date.now();
  const sec = Number(deadlineSec);
  if (!Number.isFinite(sec) || sec <= 0) return cache;
  return Math.min(cache, Math.floor(started + sec * 1000));
}

/**
 * Compute the next slice from the freshly recomputed remaining budget.
 *
 * A residual slice shorter than 1s is never issued: stopping early is better
 * than a 1s fragment that eats the configured safety margin.
 */
export function resolveSliceBudget({
  effectiveDeadlineMs,
  nowMs,
  marginMs = 0,
  sliceSec = 20,
  minSliceMs = WAIT_DEADLINE_DEFAULTS.minSliceMs,
} = {}) {
  const effective = readEpochMs(effectiveDeadlineMs);
  const now = Number(nowMs);
  const margin = Number(marginMs);
  const requested = Number(sliceSec);
  const minimum = Number.isFinite(Number(minSliceMs)) && Number(minSliceMs) > 0
    ? Number(minSliceMs)
    : WAIT_DEADLINE_DEFAULTS.minSliceMs;
  if (effective === null || !Number.isFinite(now)) {
    return {
      feasible: false,
      remainingMs: 0,
      usableMs: 0,
      sliceSec: 0,
      sliceDeadlineAtMs: null,
      httpCapMs: 0,
    };
  }
  const remainingMs = Math.max(0, effective - now);
  const usableMs = remainingMs - (Number.isFinite(margin) && margin > 0 ? margin : 0);
  if (usableMs < minimum) {
    return {
      feasible: false,
      remainingMs,
      usableMs,
      sliceSec: 0,
      sliceDeadlineAtMs: null,
      httpCapMs: remainingMs,
    };
  }
  const windowSec = Math.floor(usableMs / 1000);
  const configuredSec = Number.isFinite(requested) && requested > 0 ? requested : 20;
  const slice = Math.max(1, Math.min(configuredSec, windowSec));
  return {
    feasible: true,
    remainingMs,
    usableMs,
    sliceSec: slice,
    sliceDeadlineAtMs: Math.floor(now + slice * 1000),
    httpCapMs: remainingMs,
  };
}

/** Whole-wait start time recorded by PreToolUse (used for Steer baselines). */
export function resolveWaitStartedAtInfo(input = {}) {
  const raw = asObject(input);
  const opts = asObject(raw.opts);
  const env = asObject(raw.env);
  const stateEntry = isPlainRecord(raw.stateEntry) ? raw.stateEntry : null;
  const effectiveArgs = asObject(raw.effectiveArgs);
  const outerArgs = asObject(raw.outerArgs);
  const candidates = [
    ['opts.startedAt', opts.startedAt],
    ['opts.waitStartedAt', opts.waitStartedAt],
    ['opts.preStartedAt', opts.preStartedAt],
    ['state', stateEntry && stateEntry.startedAt],
    ['effectiveArgs.startedAt', effectiveArgs.startedAt],
    ['effectiveArgs.waitStartedAt', effectiveArgs.waitStartedAt],
    ['outerArgs.startedAt', outerArgs.startedAt],
    ['env', env.DSH_BRIDGE_WAIT_STARTED_AT],
  ];
  for (const [source, value] of candidates) {
    const ms = readEpochMs(value);
    if (ms !== null) return { startedAtMs: ms, source };
  }
  const fallback = readEpochMs(raw.fallbackMs) ?? Date.now();
  return { startedAtMs: fallback, source: 'fallback' };
}

export function resolveWaitStartedAt(input = {}) {
  return resolveWaitStartedAtInfo(input).startedAtMs;
}

/** Deterministic wait-generation label used to isolate cross-wait signals. */
export function deriveWaitGeneration({ generation, waitId, startedAtMs } = {}) {
  if (typeof generation === 'string' && generation.trim() !== '') return generation.trim();
  if (typeof generation === 'number' && Number.isFinite(generation)) return String(generation);
  const id = nonEmptyText(waitId);
  if (id === '') return '';
  const start = readEpochMs(startedAtMs) ?? 0;
  return `${id}#${start}`;
}

export default {
  WAIT_POLICY_DEFAULTS,
  WAIT_DEADLINE_DEFAULTS,
  WAIT_TOOL_NAMES,
  classifyWaitToolBudget,
  shouldContinueWait,
  resolveWaitToolIdentity,
  extractWaitBudgetArgs,
  parseBudgetValue,
  readEpochMs,
  clampCacheTtlSec,
  resolveCacheDeadlineAt,
  resolveCallDeadlineAt,
  resolveCacheDeadlineInfo,
  resolvePostEffectiveDeadlineAt,
  resolveSliceBudget,
  resolveWaitStartedAt,
  resolveWaitStartedAtInfo,
  deriveWaitGeneration,
};
