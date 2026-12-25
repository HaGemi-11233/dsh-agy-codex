/**
 * `exec-transport.mjs` — spawn-based Codex transport.
 *
 * Owns the child-process boundary that used to live inside
 * `CodexDriver._spawnOnce`: executable spawn, env sanitisation, streaming
 * JSONL decoding through `StringDecoder`, heartbeat/timeout/cancel handling,
 * process-tree termination/confirmation, and the final outcome object.
 *
 * Zero external dependencies; Node.js >= 22 built-in ESM only.
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { sanitizePeerSpawnEnv } from '../../core/security-policy.mjs';
import { normaliseUsage, normaliseRateLimits } from '../../core/unified-ledger.mjs';

const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_TIMEOUT_SEC = 240;
const MAX_CAPTURED_CHARS = 4_000_000;
const MAX_LINE_CHARS = 1_000_000;
const MAX_STDERR_CHARS = 64_000;

// ---------------------------------------------------------------------------
// Usage accounting helpers (P1 [402])
// ---------------------------------------------------------------------------

function numberOrZero(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
}

/**
 * Normalise a raw Codex usage object through the frozen core contract, with a
 * defensive local fallback so a transport never crashes on an unexpected shape.
 *
 * @param {unknown} raw
 * @returns {{ inputTokens: number, cachedInputTokens: number, uncachedInputTokens: number, reasoningOutputTokens: number, outputTokens: number }}
 */
export function normalizeUsageSafe(raw) {
  if (raw && typeof raw === 'object') {
    try {
      const normalized = normaliseUsage(raw);
      if (normalized && typeof normalized === 'object' && Number.isFinite(Number(normalized.inputTokens))) {
        const inputTokens = numberOrZero(normalized.inputTokens);
        const cachedInputTokens = Math.min(inputTokens, numberOrZero(normalized.cachedInputTokens));
        return {
          inputTokens,
          cachedInputTokens,
          uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
          reasoningOutputTokens: numberOrZero(normalized.reasoningOutputTokens),
          outputTokens: numberOrZero(normalized.outputTokens),
        };
      }
    } catch {
      /* fall through to the local normaliser */
    }
  }

  const record = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  const inputTokens = numberOrZero(record.input_tokens ?? record.inputTokens ?? record.prompt_tokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    numberOrZero(record.cached_input_tokens ?? record.cachedInputTokens ?? record.cache_read_input_tokens),
  );
  const outputTokens = numberOrZero(record.output_tokens ?? record.outputTokens ?? record.completion_tokens);
  const reasoningOutputTokens = numberOrZero(record.reasoning_output_tokens ?? record.reasoningOutputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens,
    outputTokens,
  };
}

/**
 * @param {unknown} raw
 * @returns {object|null}
 */
export function normalizeRateLimitsSafe(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const normalized = normaliseRateLimits(raw);
    if (normalized && typeof normalized === 'object') return normalized;
  } catch {
    /* fall through to the raw snapshot */
  }
  return /** @type {object} */ (raw);
}

export function zeroUsage() {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
  };
}

export function isZeroUsage(usage) {
  return (
    !usage ||
    ((Number(usage.inputTokens) || 0) === 0 &&
      (Number(usage.cachedInputTokens) || 0) === 0 &&
      (Number(usage.outputTokens) || 0) === 0 &&
      (Number(usage.reasoningOutputTokens) || 0) === 0)
  );
}

export function addUsage(left, right) {
  const a = normalizeUsageSafe(left || {});
  const b = normalizeUsageSafe(right || {});
  const inputTokens = a.inputTokens + b.inputTokens;
  const cachedInputTokens = Math.min(inputTokens, a.cachedInputTokens + b.cachedInputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** Non-negative component-wise diff: next - previous. */
export function diffUsage(next, previous) {
  const a = normalizeUsageSafe(next || {});
  const b = normalizeUsageSafe(previous || {});
  const inputTokens = Math.max(0, a.inputTokens - b.inputTokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  );
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens: Math.max(0, a.reasoningOutputTokens - b.reasoningOutputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  };
}

export function maxUsage(left, right) {
  const a = normalizeUsageSafe(left || {});
  const b = normalizeUsageSafe(right || {});
  const inputTokens = Math.max(a.inputTokens, b.inputTokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(a.cachedInputTokens, b.cachedInputTokens),
  );
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens: Math.max(a.reasoningOutputTokens, b.reasoningOutputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
  };
}

export function sumUsageList(list) {
  let total = zeroUsage();
  for (const item of Array.isArray(list) ? list : []) {
    const usage = item && typeof item === 'object' && item.usage && typeof item.usage === 'object'
      ? item.usage
      : item;
    total = addUsage(total, usage);
  }
  return total;
}

export function mergeAttemptDeltas(attemptUsages) {
  const merged = [];
  for (const entry of Array.isArray(attemptUsages) ? attemptUsages : []) {
    const deltas = Array.isArray(entry && entry.requestDeltas) ? entry.requestDeltas : [];
    for (const delta of deltas) {
      if (!delta || typeof delta !== 'object') continue;
      const requestSeq = merged.length + 1;
      if ((!entry.attempt || entry.attempt === 1) && Number(delta.requestSeq) === requestSeq) {
        merged.push(delta);
        continue;
      }
      merged.push({ ...delta, requestSeq });
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Cancel + process-tree termination helpers (P0 [401])
// ---------------------------------------------------------------------------

export function normalizeCancelSignal(value) {
  if (
    value &&
    typeof value === 'object' &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function'
  ) {
    return value;
  }
  return null;
}

export function cancelReasonText(signal, fallback = 'cancelled') {
  if (signal && 'reason' in signal) {
    const reason = signal.reason;
    if (typeof reason === 'string' && reason.trim() !== '') return reason;
    if (reason && typeof reason.message === 'string' && reason.message.trim() !== '') return reason.message;
  }
  return fallback;
}

export function defaultKillProcessTree(pid, options = {}) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) {
    return { ok: false, pid: value, method: 'invalid', error: 'invalid pid' };
  }
  const force = options.force === true || options.signal === 'SIGKILL';
  if (process.platform === 'win32') {
    try {
      const result = nodeSpawnSync('taskkill', ['/PID', String(value), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      if (result.error) return { ok: false, pid: value, method: 'taskkill', error: result.error };
      return { ok: result.status === 0, pid: value, method: 'taskkill', status: result.status };
    } catch (error) {
      return { ok: false, pid: value, method: 'taskkill', error };
    }
  }
  const sig = force ? 'SIGKILL' : options.signal || 'SIGTERM';
  try {
    try {
      process.kill(-value, sig);
    } catch {
      process.kill(value, sig);
    }
    return { ok: true, pid: value, method: sig };
  } catch (error) {
    return { ok: false, pid: value, method: sig, error };
  }
}

export function defaultIsProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

// ---------------------------------------------------------------------------
// Streaming JSONL event state + ingestion (default hooks, overridable)
// ---------------------------------------------------------------------------

export function createExecTurnState() {
  return {
    text: '',
    messages: [],
    threadId: '',
    turnId: '',
    model: '',
    usage: null,
    tokenCountEventCount: 0,
    rateLimits: null,
    eventCount: 0,
    requestDeltas: [],
    toolCallsCount: 0,
    _lastCumulativeUsage: null,
    _lastDeltaSignature: null,
    cancelled: false,
    cancelReason: '',
    cancelConfirmed: false,
    termination: {
      pid: null,
      registered: false,
      registeredOk: null,
      requested: false,
      killRequested: false,
      killAttempts: 0,
      treeKilled: false,
      exited: false,
      confirmed: false,
      escalated: false,
      method: null,
      error: null,
    },
  };
}

/**
 * Record one assistant message. `messages` keeps every message in arrival
 * order (the last one is the final answer); `text` stays the legacy joined
 * transcript so existing consumers keep working.
 *
 * @param {object} state
 * @param {unknown} text
 */
export function appendAssistantMessage(state, text) {
  const value = String(text ?? '');
  if (value.trim() === '') return;
  state.text += `${state.text ? '\n' : ''}${value}`;
  if (!Array.isArray(state.messages)) state.messages = [];
  state.messages.push(value);
}

/**
 * Append one request-granularity usage delta to `state.requestDeltas`.
 * Prefers an explicit per-request `last_token_usage`; otherwise derives a
 * non-negative diff from the cumulative `total_token_usage`.
 *
 * @param {object} state
 * @param {{ lastRaw?: unknown, totalRaw?: unknown }} [input]
 */
export function appendRequestDelta(state, { lastRaw = null, totalRaw = null } = {}) {
  if (!Array.isArray(state.requestDeltas)) state.requestDeltas = [];
  const previousUsage = normalizeUsageSafe(state.usage || {});
  const cumulative = totalRaw && typeof totalRaw === 'object' ? normalizeUsageSafe(totalRaw) : null;
  let delta = null;
  if (cumulative) {
    delta = diffUsage(cumulative, previousUsage);
    if (isZeroUsage(delta)) {
      // Duplicate or stale cumulative snapshot: never count the same tokens twice.
      const previousCumulative =
        state._lastCumulativeUsage && typeof state._lastCumulativeUsage === 'object'
          ? normalizeUsageSafe(state._lastCumulativeUsage)
          : previousUsage;
      state._lastCumulativeUsage = maxUsage(previousCumulative, cumulative);
      return null;
    }
    state._lastCumulativeUsage = maxUsage(previousUsage, cumulative);
    state._lastDeltaSignature = null;
    state.usage = addUsage(previousUsage, delta);
  } else if (lastRaw && typeof lastRaw === 'object') {
    const normalizedLast = normalizeUsageSafe(lastRaw);
    if (isZeroUsage(normalizedLast)) return null;
    const signature = JSON.stringify(normalizedLast);
    if (state._lastDeltaSignature === signature) return null;
    state._lastDeltaSignature = signature;
    delta = normalizedLast;
    state.usage = addUsage(previousUsage, delta);
  } else {
    return null;
  }
  state.requestDeltas.push({
    requestSeq: state.requestDeltas.length + 1,
    timestamp: new Date().toISOString(),
    inputTokens: delta.inputTokens,
    cachedInputTokens: delta.cachedInputTokens,
    uncachedInputTokens: delta.uncachedInputTokens,
    reasoningOutputTokens: delta.reasoningOutputTokens,
    outputTokens: delta.outputTokens,
  });
  return delta;
}

/**
 * Fold one Codex JSONL event into the streaming state.
 *
 * @param {object} state
 * @param {unknown} event
 * @param {{ appendAssistantMessage?: Function, appendRequestDelta?: Function }} [hooks]
 */
export function ingestCodexEvent(state, event, hooks = {}) {
  if (!event || typeof event !== 'object') return;
  const appendMessage =
    hooks && typeof hooks.appendAssistantMessage === 'function'
      ? hooks.appendAssistantMessage
      : appendAssistantMessage;
  const appendDelta =
    hooks && typeof hooks.appendRequestDelta === 'function'
      ? hooks.appendRequestDelta
      : appendRequestDelta;
  const record = /** @type {Record<string, any>} */ (event);
  state.eventCount += 1;

  const threadId = record.thread_id || record.threadId || record.session_id;
  if (!state.threadId && typeof threadId === 'string' && threadId !== '') state.threadId = threadId;
  if (record.type === 'thread.started' && typeof record.thread_id === 'string' && record.thread_id !== '') {
    state.threadId = record.thread_id;
  }
  if (typeof record.turn_id === 'string' && record.turn_id !== '') state.turnId = record.turn_id;
  if (typeof record.model === 'string' && record.model !== '') state.model = record.model;

  const item = record.item;
  if (item && item.type === 'agent_message' && typeof item.text === 'string') {
    appendMessage(state, item.text);
  }
  const itemType = item && typeof item.type === 'string' ? item.type : '';
  if (
    itemType === 'command_execution' ||
    itemType === 'tool_call' ||
    itemType === 'mcp_tool_call' ||
    record.type === 'tool_call'
  ) {
    state.toolCallsCount =
      (Number.isFinite(Number(state.toolCallsCount)) ? Number(state.toolCallsCount) : 0) + 1;
  }

  const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
  let capturedUsageEvent = false;
  if (payload) {
    if (typeof payload.model === 'string' && payload.model !== '') state.model = payload.model;
    if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      appendMessage(state, payload.message);
    }
    if (payload.type === 'token_count') {
      const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
      const totalRaw = info && info.total_token_usage && typeof info.total_token_usage === 'object'
        ? info.total_token_usage
        : null;
      const lastRaw = info && info.last_token_usage && typeof info.last_token_usage === 'object'
        ? info.last_token_usage
        : null;
      const fallbackRaw = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
      const rawUsage = totalRaw || lastRaw || fallbackRaw;
      if (rawUsage) {
        state.tokenCountEventCount += 1;
        appendDelta(state, {
          lastRaw: lastRaw || (!totalRaw ? fallbackRaw : null),
          totalRaw,
        });
        capturedUsageEvent = true;
      }
    }
    if (payload.rate_limits && typeof payload.rate_limits === 'object') {
      state.rateLimits = payload.rate_limits;
    }
  }

  const usage = record.usage || record.info?.total_token_usage || (record.type === 'token_count' ? record.usage : null);
  if (!capturedUsageEvent && usage && typeof usage === 'object') {
    const info = record.info && typeof record.info === 'object' ? record.info : null;
    const totalRaw = info && info.total_token_usage && typeof info.total_token_usage === 'object'
      ? info.total_token_usage
      : null;
    const lastRaw = info && info.last_token_usage && typeof info.last_token_usage === 'object'
      ? info.last_token_usage
      : null;
    const recordUsage = record.usage && typeof record.usage === 'object' ? record.usage : null;
    state.tokenCountEventCount += 1;
    appendDelta(state, {
      lastRaw: lastRaw || (!totalRaw ? recordUsage : null),
      totalRaw,
    });
  }

  const rateLimits = record.rate_limits || record.rateLimits || record.quota;
  if (rateLimits && typeof rateLimits === 'object') state.rateLimits = rateLimits;
}

/**
 * @param {object} state
 * @param {string} line
 * @param {{ ingestEvent?: Function }} [hooks]
 */
export function ingestCodexLine(state, line, hooks = {}) {
  const trimmed = String(line || '').trim();
  if (trimmed === '') return;
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (hooks && typeof hooks.ingestEvent === 'function') {
    hooks.ingestEvent(state, event);
  } else {
    ingestCodexEvent(state, event, hooks);
  }
}

/**
 * @param {object} state
 * @param {string} text
 * @param {{ ingestLine?: Function, ingestEvent?: Function, appendAssistantMessage?: Function, appendRequestDelta?: Function }} [hooks]
 */
export function ingestCodexText(state, text, hooks = {}) {
  if (!text) return;
  const ingestLine =
    hooks && typeof hooks.ingestLine === 'function'
      ? hooks.ingestLine
      : (st, line) => ingestCodexLine(st, line, hooks);
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trim() !== '') ingestLine(state, line);
  }
}

/**
 * Flush a final decoder tail + leftover line buffer into the ingestion hooks.
 *
 * @param {object} state
 * @param {{
 *   lineBuffer?: string,
 *   stdoutDecoder?: { end?: Function },
 *   stderrDecoder?: { end?: Function },
 *   opts?: object,
 *   meta?: object,
 *   ingestLine?: Function,
 *   ingestText?: Function,
 *   ingestEvent?: Function,
 * }} [context]
 * @returns {string}
 */
export function flushCodexBuffers(state, context = {}) {
  let lineBuffer = typeof context.lineBuffer === 'string' ? context.lineBuffer : '';
  try {
    if (context.stdoutDecoder && typeof context.stdoutDecoder.end === 'function') {
      lineBuffer += context.stdoutDecoder.end();
    }
  } catch {
    /* ignore decoder teardown errors */
  }
  if (lineBuffer.trim() !== '') {
    const ingestLine =
      typeof context.ingestLine === 'function'
        ? context.ingestLine
        : (st, line) => ingestCodexLine(st, line, { ingestEvent: context.ingestEvent });
    ingestLine(state, lineBuffer, context.opts || {}, context.meta || {});
  }
  return lineBuffer;
}

// ---------------------------------------------------------------------------
// Transport contract
// ---------------------------------------------------------------------------

/**
 * Base transport contract for Codex driver turns. Subclasses (or test mocks)
 * override `executeTurn` and, when supported, `steer` / `interrupt`.
 */
export class CodexTransport {
  constructor(options = {}) {
    const kind = typeof options === 'string' ? options : options && typeof options === 'object' ? options.kind : '';
    this.kind = typeof kind === 'string' && kind.trim() !== '' ? kind.trim() : 'unknown';
  }

  /**
   * @param {object} _request
   * @returns {Promise<object>}
   */
  async executeTurn(_request) {
    throw new Error('CodexTransport.executeTurn() must be implemented');
  }

  /**
   * @param {object} [_options]
   * @returns {Promise<{ ok: false, supported: false, code: string, message: string }>}
   */
  async steer(_options) {
    return {
      ok: false,
      supported: false,
      code: 'TRANSPORT_UNSUPPORTED',
      message: 'transport does not support mid-turn steer',
    };
  }

  /**
   * Alias for `steer()`; underlying transports that cannot steer return
   * `TRANSPORT_UNSUPPORTED`.
   *
   * @param {object} [options]
   * @returns {Promise<{ ok: false, supported: false, code: string, message: string }>}
   */
  async steerTurn(options) {
    return await this.steer(options);
  }

  /**
   * @param {object} [_options]
   * @returns {Promise<{ ok: false, supported: false, code: string, message: string }>}
   */
  async interrupt(_options) {
    return {
      ok: false,
      supported: false,
      code: 'TRANSPORT_UNSUPPORTED',
      message: 'transport does not support mid-turn interrupt',
    };
  }

  async close() {
    /* default no-op */
  }

  getStats() {
    return { kind: this.kind };
  }
}

// ---------------------------------------------------------------------------
// ExecTransport
// ---------------------------------------------------------------------------

function hasOwn(object, key) {
  return Boolean(object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key));
}

function resolveCallFunction(request, callOpts, key, transportValue, fallback) {
  if (hasOwn(request, key)) {
    return typeof request[key] === 'function' ? request[key] : fallback;
  }
  if (hasOwn(callOpts, key) && typeof callOpts[key] === 'function') return callOpts[key];
  if (typeof transportValue === 'function') return transportValue;
  return fallback;
}

function resolveNumericOption(request, callOpts, key, transportValue, fallback, isValid) {
  for (const source of [request, callOpts]) {
    if (hasOwn(source, key)) {
      const value = Number(source[key]);
      if (Number.isFinite(value) && isValid(value)) return Math.floor(value);
    }
  }
  const ownValue = Number(transportValue);
  if (Number.isFinite(ownValue) && isValid(ownValue)) return Math.floor(ownValue);
  return fallback;
}

function resolveBaseEnv(request, callOpts, transportBaseEnv) {
  const candidates = [request, callOpts];
  for (const source of candidates) {
    if (source && typeof source === 'object' && hasOwn(source, 'baseEnv')) {
      const value = source.baseEnv;
      if (typeof value === 'function') return value();
      if (value && typeof value === 'object') return value;
    }
  }
  if (typeof transportBaseEnv === 'function') return transportBaseEnv();
  if (transportBaseEnv && typeof transportBaseEnv === 'object') return transportBaseEnv;
  return process.env;
}

/**
 * Child-process transport. All injectable collaborators are read from the
 * constructor defaults, but any `executeTurn(request)` may override them so a
 * caller (such as `CodexDriver`) can reflect live/mutated instance properties.
 */
export class ExecTransport extends CodexTransport {
  /**
   * @param {{
   *   spawnFn?: Function,
   *   killTree?: Function,
   *   isProcessAlive?: Function,
   *   terminationGraceMs?: number,
   *   terminationConfirmTimeoutMs?: number,
   *   heartbeatIntervalMs?: number,
   *   onProgress?: Function|null,
   *   baseEnv?: Record<string, string|undefined>|Function,
   * }} [options]
   */
  constructor(options = {}) {
    super({ kind: 'exec' });
    const opts = options && typeof options === 'object' ? options : {};
    this.spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : null;
    this.killTree = typeof opts.killTree === 'function' ? opts.killTree : defaultKillProcessTree;
    this.isProcessAlive = typeof opts.isProcessAlive === 'function' ? opts.isProcessAlive : defaultIsProcessAlive;
    this.terminationGraceMs =
      Number.isFinite(Number(opts.terminationGraceMs)) && Number(opts.terminationGraceMs) >= 0
        ? Math.floor(Number(opts.terminationGraceMs))
        : 1500;
    this.terminationConfirmTimeoutMs =
      Number.isFinite(Number(opts.terminationConfirmTimeoutMs)) && Number(opts.terminationConfirmTimeoutMs) > 0
        ? Math.floor(Number(opts.terminationConfirmTimeoutMs))
        : 3000;
    this.heartbeatIntervalMs =
      Number.isFinite(Number(opts.heartbeatIntervalMs)) && Number(opts.heartbeatIntervalMs) >= 0
        ? Math.floor(Number(opts.heartbeatIntervalMs))
        : DEFAULT_HEARTBEAT_MS;
    this.onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    this.baseEnv = typeof opts.baseEnv === 'function' || (opts.baseEnv && typeof opts.baseEnv === 'object')
      ? opts.baseEnv
      : null;
  }

  /**
   * Execute one spawned Codex turn.
   *
   * Request shape:
   *   `{ binPath, args, opts, attempt, ...overrides }`
   * where overrides may include `spawnFn`, `killTree`, `isProcessAlive`,
   * `terminationGraceMs`, `terminationConfirmTimeoutMs`, `heartbeatIntervalMs`,
   * `onProgress`, `baseEnv`, `ingestText(state, chunk, opts, meta)`,
   * `ingestLine(state, line, opts, meta)`, `ingestEvent(state, event, opts, meta)`,
   * `appendAssistantMessage`, `appendRequestDelta`, and
   * `flushBuffers(state, context)`.
   *
   * @param {object} [request]
   * @returns {Promise<object>}
   */
  async executeTurn(request = {}) {
    const callRequest = request && typeof request === 'object' ? request : {};
    const callOpts =
      callRequest.opts && typeof callRequest.opts === 'object' ? callRequest.opts : {};
    const binPath = callRequest.binPath;
    const args = Array.isArray(callRequest.args) ? callRequest.args : [];
    const attempt = callRequest.attempt === undefined ? 0 : callRequest.attempt;

    const spawnFn = resolveCallFunction(callRequest, callOpts, 'spawnFn', this.spawnFn, nodeSpawn);
    const killTree = resolveCallFunction(
      callRequest,
      callOpts,
      'killTree',
      this.killTree,
      defaultKillProcessTree,
    );
    const isProcessAlive = resolveCallFunction(
      callRequest,
      callOpts,
      'isProcessAlive',
      this.isProcessAlive,
      defaultIsProcessAlive,
    );
    const terminationGraceMs = resolveNumericOption(
      callRequest,
      callOpts,
      'terminationGraceMs',
      this.terminationGraceMs,
      1500,
      (value) => value >= 0,
    );
    const terminationConfirmTimeoutMs = resolveNumericOption(
      callRequest,
      callOpts,
      'terminationConfirmTimeoutMs',
      this.terminationConfirmTimeoutMs,
      3000,
      (value) => value > 0,
    );
    const heartbeatIntervalMs = resolveNumericOption(
      callRequest,
      callOpts,
      'heartbeatIntervalMs',
      this.heartbeatIntervalMs,
      DEFAULT_HEARTBEAT_MS,
      (value) => value >= 0,
    );
    const progressSink =
      callOpts && typeof callOpts.onProgress === 'function'
        ? callOpts.onProgress
        : callRequest && typeof callRequest.onProgress === 'function'
          ? callRequest.onProgress
          : typeof this.onProgress === 'function'
            ? this.onProgress
            : null;
    const registerPid =
      typeof callOpts.registerPid === 'function'
        ? callOpts.registerPid
        : typeof callRequest.registerPid === 'function'
          ? callRequest.registerPid
          : null;

    const defaultAppendMessage =
      typeof callRequest.appendAssistantMessage === 'function'
        ? callRequest.appendAssistantMessage
        : appendAssistantMessage;
    const defaultAppendDelta =
      typeof callRequest.appendRequestDelta === 'function'
        ? callRequest.appendRequestDelta
        : appendRequestDelta;
    const ingestEvent =
      typeof callRequest.ingestEvent === 'function'
        ? callRequest.ingestEvent
        : (state, event, opts, meta) =>
            ingestCodexEvent(state, event, {
              appendAssistantMessage: (st, text) => defaultAppendMessage(st, text, opts, meta),
              appendRequestDelta: (st, input) => defaultAppendDelta(st, input, opts, meta),
            });
    const ingestLine =
      typeof callRequest.ingestLine === 'function'
        ? callRequest.ingestLine
        : typeof callRequest.ingestText === 'function'
          ? (state, line, opts, meta) => callRequest.ingestText(state, line, opts, meta)
          : (state, line, opts, meta) => ingestCodexLine(state, line, { ingestEvent });
    const ingestText =
      typeof callRequest.ingestText === 'function'
        ? callRequest.ingestText
        : (state, text, opts, meta) => ingestCodexText(state, text, { ingestLine });
    const flushBuffers =
      typeof callRequest.flushBuffers === 'function' ? callRequest.flushBuffers : flushCodexBuffers;

    const envSource = resolveBaseEnv(callRequest, callOpts, this.baseEnv);
    const spawnOptions = {
      cwd: callOpts.cwd || process.cwd(),
      env: sanitizePeerSpawnEnv(envSource),
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    };

    const state = createExecTurnState();

    return new Promise((resolve) => {
      const startedAt = Date.now();
      const meta = { attempt, startedAt, transport: this.kind };
      let child;
      try {
        child = spawnFn(binPath, args, spawnOptions);
      } catch (error) {
        resolve({
          spawnError: error instanceof Error ? error : new Error(String(error)),
          timedOut: false,
          cancelled: false,
          termination: state.termination,
          exitCode: null,
          signal: null,
          stderr: '',
          rawStdout: '',
          state,
          elapsedMs: 0,
        });
        return;
      }

      // Minimal fake-child support for injected runners that return text only.
      if (!child || typeof child.on !== 'function') {
        const raw =
          child && typeof child === 'object'
            ? String(/** @type {any} */ (child).stdout ?? /** @type {any} */ (child).text ?? '')
            : '';
        ingestText(state, raw, callOpts, { ...meta, source: 'fake-child' });
        const cancelSignal = normalizeCancelSignal(
          callOpts.signal || callOpts.cancelSignal || callOpts.cancel,
        );
        const wasAborted = Boolean(cancelSignal && cancelSignal.aborted);
        if (wasAborted) {
          state.cancelled = true;
          state.cancelReason = cancelReasonText(cancelSignal, 'cancelled');
          state.cancelConfirmed = true;
          state.termination.requested = true;
          state.termination.exited = true;
          state.termination.confirmed = true;
        }
        resolve({
          spawnError: child ? null : new Error('spawnFn returned no child process'),
          timedOut: false,
          cancelled: wasAborted,
          cancelReason: state.cancelReason || null,
          termination: state.termination,
          exitCode:
            child && Number.isFinite(Number(/** @type {any} */ (child).exitCode))
              ? Number(/** @type {any} */ (child).exitCode)
              : 0,
          signal: null,
          stderr: '',
          rawStdout: raw,
          state,
          elapsedMs: Date.now() - startedAt,
        });
        return;
      }

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';
      let lineBuffer = '';
      let discarding = false;
      let settled = false;
      let timedOut = false;
      let spawnError = null;
      let stdoutTruncated = false;
      let timer = null;
      let heartbeat = null;
      let graceTimer = null;
      let confirmTimer = null;
      let cancelSignal = null;
      let onAbort = null;
      const termination = state.termination;
      const pidValue = Number(child.pid);
      const childPid = Number.isInteger(pidValue) && pidValue > 0 ? pidValue : null;
      termination.pid = childPid;

      const isAlive = (pid) => {
        try {
          return isProcessAlive(pid) === true;
        } catch {
          return true;
        }
      };

      const runKillTree = (force) => {
        const pid = termination.pid;
        if (!pid) return;
        termination.killAttempts += 1;
        const killOptions = {
          force: force === true,
          signal: force === true ? 'SIGKILL' : 'SIGTERM',
          reason: state.cancelReason,
          pid,
        };
        const recordOutcome = (outcome) => {
          if (!outcome || typeof outcome !== 'object') {
            termination.treeKilled = true;
            return;
          }
          if (outcome.ok !== false) termination.treeKilled = true;
          if (outcome.method) termination.method = String(outcome.method);
          if (outcome.ok === false && outcome.error && !termination.error) {
            termination.error = String(outcome.error.message || outcome.error);
          }
        };
        try {
          const outcome = killTree(pid, killOptions);
          if (outcome && typeof outcome.then === 'function') {
            outcome.then(recordOutcome, (error) => {
              if (!termination.error) termination.error = String((error && error.message) || error);
            });
          } else {
            recordOutcome(outcome);
          }
        } catch (error) {
          if (!termination.error) termination.error = String((error && error.message) || error);
        }
      };

      const finish = (exitCode, signal, error) => {
        if (settled) return;
        settled = true;
        try {
          flushBuffers(state, {
            lineBuffer,
            stdoutDecoder,
            stderrDecoder,
            opts: callOpts,
            meta: { ...meta, source: 'stdout' },
            ingestLine,
            ingestText,
            ingestEvent,
            appendAssistantMessage: defaultAppendMessage,
            appendRequestDelta: defaultAppendDelta,
          });
        } catch {
          /* ignore flush errors; teardown must still settle the turn */
        }
        if (error) spawnError = error;
        if (timer) clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
        if (graceTimer) clearTimeout(graceTimer);
        if (confirmTimer) clearTimeout(confirmTimer);
        if (cancelSignal && onAbort) {
          try {
            cancelSignal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore listener removal errors */
          }
        }
        if (termination.requested) {
          if (!termination.pid) {
            termination.exited = true;
            termination.confirmed = true;
            state.cancelConfirmed = true;
          } else {
            let alive = isAlive(termination.pid);
            if (alive && termination.killRequested) {
              termination.escalated = true;
              runKillTree(true);
              alive = isAlive(termination.pid);
            }
            termination.exited = !alive;
            termination.confirmed = !alive;
            state.cancelConfirmed = !alive;
          }
        }
        resolve({
          spawnError,
          timedOut,
          cancelled: state.cancelled === true,
          cancelReason: state.cancelReason || null,
          termination,
          exitCode: Number.isFinite(Number(exitCode)) ? Number(exitCode) : null,
          signal: signal || null,
          stderr,
          rawStdout: stdout,
          state,
          elapsedMs: Date.now() - startedAt,
          stdoutTruncated,
        });
      };

      const requestCancel = (reason) => {
        if (settled) return;
        const text = typeof reason === 'string' && reason.trim() !== '' ? reason : 'cancelled';
        state.cancelled = true;
        if (!state.cancelReason) state.cancelReason = text;
        termination.requested = true;
        if (timer) clearTimeout(timer);
        if (termination.killRequested) return;
        termination.killRequested = true;
        if (!termination.pid) return;
        runKillTree(false);
        if (settled) return;
        graceTimer = setTimeout(() => {
          if (settled) return;
          if (!termination.confirmed) {
            termination.escalated = true;
            runKillTree(true);
          }
        }, Math.max(0, terminationGraceMs));
        graceTimer.unref?.();
        confirmTimer = setTimeout(() => {
          if (settled) return;
          const alive = termination.pid ? isAlive(termination.pid) : false;
          termination.exited = !alive;
          termination.confirmed = !alive;
          state.cancelConfirmed = !alive;
          finish(null, 'SIGKILL', null);
        }, Math.max(1, terminationConfirmTimeoutMs));
      };

      const onStdout = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
        if (!text) return;
        if (stdout.length < MAX_CAPTURED_CHARS) {
          const remaining = MAX_CAPTURED_CHARS - stdout.length;
          stdout += text.slice(0, remaining);
          if (text.length > remaining) stdoutTruncated = true;
        } else {
          stdoutTruncated = true;
        }

        let working = text;
        let index = working.indexOf('\n');
        while (index >= 0) {
          const rawLine = lineBuffer + working.slice(0, index);
          lineBuffer = '';
          working = working.slice(index + 1);
          if (discarding) discarding = false;
          else if (rawLine.length <= MAX_LINE_CHARS) {
            ingestLine(state, rawLine.replace(/\r$/, ''), callOpts, { ...meta, source: 'stdout' });
          }
          index = working.indexOf('\n');
        }
        lineBuffer += working;
        if (lineBuffer.length > MAX_LINE_CHARS) {
          lineBuffer = '';
          discarding = true;
        }
      };

      const onStderr = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
        if (!text) return;
        if (stderr.length >= MAX_STDERR_CHARS) return;
        stderr += text.slice(0, MAX_STDERR_CHARS - stderr.length);
      };

      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      child.stdin?.on('error', () => {});
      child.on('error', (error) => finish(null, null, error instanceof Error ? error : new Error(String(error))));
      child.on('close', (exitCode, signal) => finish(exitCode, signal, null));

      cancelSignal = normalizeCancelSignal(callOpts.signal || callOpts.cancelSignal || callOpts.cancel);
      if (childPid && registerPid) {
        try {
          const registered = registerPid(childPid);
          termination.registered = true;
          termination.registeredOk = !(registered && registered.ok === false);
          if (registered && registered.ok === false && registered.code === 'JOB_ABORTED') {
            requestCancel(cancelReasonText(cancelSignal, 'aborted'));
          }
        } catch (error) {
          termination.registered = true;
          termination.registeredOk = false;
          if (!termination.error) termination.error = String((error && error.message) || error);
        }
      }

      try {
        if (child.stdin && typeof child.stdin.write === 'function') {
          if (callOpts.prompt) child.stdin.write(callOpts.prompt);
          child.stdin.end();
        }
      } catch {
        /* stdin may already be gone; the close handler settles the turn */
      }

      const timeoutMs = Math.max(1, Number(callOpts.timeoutSec) || DEFAULT_TIMEOUT_SEC) * 1000;
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        const force = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }, 1_500);
        force.unref?.();
      }, timeoutMs);
      timer.unref?.();

      if (cancelSignal) {
        onAbort = () => requestCancel(cancelReasonText(cancelSignal, 'cancelled'));
        if (cancelSignal.aborted) {
          requestCancel(cancelReasonText(cancelSignal, 'cancelled'));
        } else {
          try {
            cancelSignal.addEventListener('abort', onAbort, { once: true });
          } catch {
            onAbort = null;
          }
        }
      }

      if (heartbeatIntervalMs > 0 && progressSink) {
        heartbeat = setInterval(() => {
          try {
            progressSink({
              elapsedMs: Date.now() - startedAt,
              stage: 'streaming',
              eventCount: state.eventCount,
              attempt,
            });
          } catch {
            /* progress callbacks must never break the turn */
          }
        }, heartbeatIntervalMs);
        heartbeat.unref?.();
      }
    });
  }
}
