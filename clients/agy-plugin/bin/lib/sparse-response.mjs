/**
 * Sparse response shaping for the unified bridge (六向回传默认稀疏模式).
 *
 * The six回传 surfaces (status / wait / consult / run / job-lifecycle / inbox)
 * all re-inflate the same payload shape. A host model only reads a handful of
 * fields per turn, so by default every tool result is squeezed down to its
 * decision-bearing core:
 *
 *   - negative booleans (`stalled: false`, `timedOut: false`, ...) carry no
 *     information; a positive one (`running: true`, `commandFailed: true`) is
 *     always preserved.
 *   - zero-value counters (`pendingApprovalsCount: 0`, ...) are noise; a
 *     non-zero business number (`nextSeq`, `lastSeq`, `total`, `exitCode`, ...)
 *     is always preserved.
 *   - null placeholders (`ask: null`, `approval: null`, `activeToolName: null`),
 *     empty strings and empty collections (`errors: []`, `warnings: []`) are
 *     dropped.
 *   - internal routing/timing diagnostics (`_timing`, `traceId`, `waitMode`, ...)
 *     never reach the model.
 *
 * Two postures, chosen per object by its own `ok` field:
 *
 *   - error (`obj.ok === false`): conservatively sparse. Every troubleshooting
 *     field survives — `ok`, `code`, `status`, `error`, `exitCode`,
 *     `commandFailed`, non-empty `reason` / `stdout` / `stderr`, `candidates`,
 *     `token`, `spawnErrorCode`, `body` and the `WORKSPACE_SCOPE_DENIED` quote
 *     grant fields — while default-value noise (`false` flags, zero counters,
 *     null/empty placeholders, empty arrays), internal routing/timing metadata
 *     and unclamped budget fields are trimmed. Positive flags
 *     (`timedOut: true`, `commandFailed: true`) and `exitCode: 0` are kept.
 *   - normal (`obj.ok !== false`): sparse, per the frozen field lists below.
 *
 * The shaping is recursive (nested `results[]`, `session`, ...), pure (the input
 * is never mutated) and dependency-free: zero npm runtime dependencies, Node >= 20.
 *
 * Escape hatch: `{ verbose: true }` or the environment variable
 * `DSH_BRIDGE_VERBOSE_RESPONSE=1` restores the payload untouched.
 */

/** Set to `1` / `true` to disable sparse shaping for every tool result. */
export const VERBOSE_RESPONSE_ENV = 'DSH_BRIDGE_VERBOSE_RESPONSE';

/** Environment values that mean "verbose". */
const VERBOSE_VALUES = new Set(['1', 'true']);

/** Internal diagnostics that never carry model-facing meaning. */
const ALWAYS_DROP_KEYS = new Set([
  '_timing',
  '_route',
  '_scope',
  'traceId',
  'sinceSeqUsed',
  'sinceSeqSource',
  'messagesMode',
  'roles',
  'hostMethod',
  'promptTransport',
  'transport',
  'method',
  'source',
  'waitMode',
]);

/** Booleans whose `false` value is noise (`true` is meaningful and kept). */
const FALSY_NOISE_KEYS = new Set([
  'stalled',
  'timedOut',
  'degraded',
  'reused',
  'merged',
  'clamped',
  'truncated',
  'compacted',
  'isNormalTimeout',
  'duplicate',
  'queued',
  'running',
  'replyReceived',
  'promptSent',
  'accepted',
]);

/** Counters whose zero value is noise (non-zero values are kept). */
const ZERO_NOISE_KEYS = new Set([
  'pendingApprovalsCount',
  'pendingAsksCount',
  'omittedIntermediateCount',
  'omittedCount',
]);

/** Null placeholders dropped in the normal posture. */
const NULL_NOISE_KEYS = new Set([
  'ask',
  'approval',
  'activeToolName',
  'error',
  'reason',
  'clampReason',
  'wakeReason',
]);

/**
 * Null placeholders dropped in the conservative error posture. `exitCode: null`
 * is a real diagnostic (spawn/policy failure) and is never dropped.
 */
const ERROR_NULL_NOISE_KEYS = new Set([
  'ask',
  'approval',
  'activeToolName',
  'reason',
  'clampReason',
  'wakeReason',
]);

/** Empty-string placeholders dropped in the normal posture. */
const EMPTY_STRING_NOISE_KEYS = new Set([
  'code',
  'clampReason',
  'reason',
  'workspaceId',
  'threadOrConvId',
  'taskId',
]);

/**
 * Empty strings dropped in the error posture. Non-empty `reason` / `stdout` /
 * `stderr` remain troubleshooting evidence; only empty placeholders go.
 */
const ERROR_EMPTY_STRING_NOISE_KEYS = new Set([
  'reason',
  'taskId',
  'workspaceId',
  'threadOrConvId',
  'clampReason',
  'stdout',
  'stderr',
]);

/** Empty collections dropped in the normal posture. */
const EMPTY_ARRAY_NOISE_KEYS = new Set(['notes', 'promptNotes', 'warnings', 'errors']);

/**
 * Budget/timing restatements of the caller's own request. They only matter once
 * the runtime actually had to clamp or time out.
 */
const BUDGET_NOISE_KEYS = new Set([
  'requestedWaitMs',
  'effectiveWaitMs',
  'stallTimeoutMs',
  'timeoutMs',
  'maxConcurrency',
  'wakeReason',
  'elapsedMs',
]);

/** `messages[].meta` keys that are routine bookkeeping rather than content. */
const ROUTINE_META_KEYS = new Set([
  'source',
  'final',
  'mode',
  'role',
  'kind',
  'at',
  'seq',
  'ts',
  'index',
  'part',
  'type',
]);

const TIMING_KEY = '_timing';

/**
 * Resolve the environment bag to read: an explicit `options.env` wins (useful
 * for tests), otherwise `process.env` when it exists.
 *
 * @param {unknown} options
 * @returns {Record<string, unknown>|null}
 */
function resolveEnv(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const supplied = opts.env;
  if (supplied && typeof supplied === 'object') return supplied;
  return typeof process !== 'undefined' && process.env && typeof process.env === 'object'
    ? process.env
    : null;
}

/**
 * Should the caller receive the untouched payload?
 *
 * Verbose is on when `options.verbose === true`, or when the environment carries
 * `DSH_BRIDGE_VERBOSE_RESPONSE=1` / `=true`.
 *
 * @param {{ verbose?: boolean, env?: Record<string, unknown> }} [options]
 * @returns {boolean}
 */
export function isVerboseResponse(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.verbose === true) return true;
  const env = resolveEnv(opts);
  if (!env) return false;
  const raw = env[VERBOSE_RESPONSE_ENV];
  if (typeof raw !== 'string') return false;
  return VERBOSE_VALUES.has(raw.trim().toLowerCase());
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Rebuild a value: arrays are mapped, plain objects are compacted, everything
 * else (primitives, class instances) is returned as-is.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function compactValue(value) {
  if (Array.isArray(value)) return value.map((item) => compactValue(item));
  if (isPlainRecord(value)) return compactRecord(value);
  return value;
}

/**
 * Is this a routine `messages[].meta` bag (bookkeeping only, no content)?
 *
 * @param {unknown} meta
 * @returns {boolean}
 */
function isRoutineMeta(meta) {
  if (!isPlainRecord(meta)) return false;
  return Object.keys(meta).every((key) => ROUTINE_META_KEYS.has(key));
}

/**
 * Slim a `messages[]` array: drop the routine `meta` bag from every message,
 * then compact each message object.
 *
 * @param {unknown[]} list
 * @returns {unknown[]}
 */
function compactMessages(list) {
  return list.map((item) => {
    if (!isPlainRecord(item)) return compactValue(item);
    if (!Object.prototype.hasOwnProperty.call(item, 'meta') || !isRoutineMeta(item.meta)) {
      return compactRecord(item);
    }
    /** @type {Record<string, unknown>} */
    const rest = {};
    for (const key of Object.keys(item)) {
      if (key === 'meta') continue;
      rest[key] = item[key];
    }
    return compactRecord(rest);
  });
}

/**
 * Compact one plain object. Error objects take the conservative-but-clean
 * posture; every other object takes the sparse one. The input object is never
 * modified.
 *
 * @param {Record<string, unknown>} record
 * @returns {Record<string, unknown>}
 */
function compactRecord(record) {
  const failing = record.ok === false;
  const status = typeof record.status === 'string' ? record.status : '';
  const keepBudget = record.clamped === true || (record.timedOut === true && record.isNormalTimeout !== true);

  // Pure normal-posture folding rules. The server keeps its full HTTP payload;
  // these only remove fields that restate information already present elsewhere.
  const foldAsyncPeerJob =
    record.async === true &&
    typeof record.jobId === 'string' &&
    record.jobId !== '' &&
    typeof record.taskStatus === 'string' &&
    isPlainRecord(record.job);
  const isBatchWait = Array.isArray(record.results);
  const hookContinued =
    record.hookContinued === true ||
    (record._hookContinue !== undefined && record._hookContinue !== null);
  const liveTextPreview =
    typeof record.liveTextPreview === 'string' ? record.liveTextPreview.trim() : '';
  const foldLiveTextPreview =
    liveTextPreview !== '' &&
    Array.isArray(record.messages) &&
    record.messages.some((message) => {
      if (!isPlainRecord(message) || typeof message.text !== 'string') return false;
      const text = message.text.trim();
      return text === liveTextPreview || text.includes(liveTextPreview);
    });

  /** @type {Record<string, unknown>} */
  const out = {};

  for (const key of Object.keys(record)) {
    const value = record[key];

    // ---- error posture: keep every diagnostic, trim only noise ------------
    if (failing) {
      if (key === TIMING_KEY || ALWAYS_DROP_KEYS.has(key)) continue;
      if (value === false && FALSY_NOISE_KEYS.has(key)) continue;
      if (value === 0 && ZERO_NOISE_KEYS.has(key)) continue;
      if ((value === null || value === undefined) && ERROR_NULL_NOISE_KEYS.has(key)) continue;
      if (value === '' && ERROR_EMPTY_STRING_NOISE_KEYS.has(key)) continue;
      if (Array.isArray(value) && value.length === 0 && EMPTY_ARRAY_NOISE_KEYS.has(key)) continue;
      if (!keepBudget && BUDGET_NOISE_KEYS.has(key)) continue;
      out[key] = compactValue(value);
      continue;
    }

    // ---- normal posture: sparse ------------------------------------------
    if (foldAsyncPeerJob && key === 'job') continue;
    if (isBatchWait && record.ok !== false) {
      if (key === 'targetCursors') continue;
      if (key === 'observability' && !hookContinued) continue;
    }
    if (foldLiveTextPreview && key === 'liveTextPreview') continue;
    if (ALWAYS_DROP_KEYS.has(key)) continue;
    if (value === false && FALSY_NOISE_KEYS.has(key)) continue;
    if (value === 0 && ZERO_NOISE_KEYS.has(key)) continue;
    if ((value === null || value === undefined) && NULL_NOISE_KEYS.has(key)) continue;
    if (value === '' && (EMPTY_STRING_NOISE_KEYS.has(key) || key === 'stderr')) continue;
    if (Array.isArray(value) && value.length === 0 && EMPTY_ARRAY_NOISE_KEYS.has(key)) continue;
    if (!keepBudget && BUDGET_NOISE_KEYS.has(key)) continue;

    // Redundant status restatements: keep only a genuinely diverging state.
    if (key === 'waitStatus' && status !== '' && (value === status || status === 'completed')) continue;
    if (key === 'taskStatus' && status !== '' && (value === status || status === 'completed')) continue;

    if (key === 'messages' && Array.isArray(value)) {
      out[key] = compactMessages(value);
      continue;
    }

    out[key] = compactValue(value);
  }

  return out;
}

/**
 * Return the model-facing form of a bridge tool payload.
 *
 * - `{ verbose: true }` or `DSH_BRIDGE_VERBOSE_RESPONSE=1` → the payload itself,
 *   by reference, untouched.
 * - otherwise → a freshly built, recursively compacted copy.
 *
 * The input is never mutated.
 *
 * @template T
 * @param {T} payload
 * @param {{ verbose?: boolean, env?: Record<string, unknown> }} [options]
 * @returns {T}
 */
export function compactResponse(payload, options = {}) {
  if (isVerboseResponse(options)) return payload;
  return /** @type {T} */ (compactValue(payload));
}

export default { VERBOSE_RESPONSE_ENV, isVerboseResponse, compactResponse };
