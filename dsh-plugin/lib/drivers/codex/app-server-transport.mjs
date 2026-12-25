/**
 * `app-server-transport.mjs` — persistent JSON-RPC 2.0 transport over
 * `codex app-server --listen stdio://`.
 *
 * This module implements the `CodexTransport` duck-type contract for the
 * long-lived `app-server` protocol:
 *
 *   - one child process per normalized `cwd`, reused across turns;
 *   - newline-delimited JSON-RPC 2.0 over stdio (`initialize` -> `initialized`
 *     -> `thread/start|resume` -> `turn/start` -> notifications);
 *   - strict pre-accept vs accepted phase markers for W3-C controlled fallback:
 *       * before a `turn/start` success response (no `turnId` yet): spawn /
 *         handshake / request failure or disconnect -> `accepted: false`,
 *         `fallbackEligible: true`;
 *       * after `turn/start` succeeded: disconnect / timeout / failure ->
 *         `accepted: true`, `fallbackEligible: false` with `threadId` and
 *         `turnId` preserved for reconciliation (never blindly re-send);
 *   - `turn/steer` and `turn/interrupt` on the active persistent connection;
 *   - idle TTL reclamation and a bounded connection pool (`maxConnections`).
 *
 * Zero third-party dependencies; Node.js >= 22 built-in ESM only.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { sanitizePeerSpawnEnv } from '../../core/security-policy.mjs';

/** Stable error codes surfaced on `spawnError.code` / steer-interrupt results. */
export const APP_SERVER_ERROR_CODES = Object.freeze({
  SPAWN_FAILED: 'APP_SERVER_SPAWN_FAILED',
  INITIALIZE_FAILED: 'APP_SERVER_INITIALIZE_FAILED',
  INITIALIZE_TIMEOUT: 'APP_SERVER_INITIALIZE_TIMEOUT',
  REQUEST_TIMEOUT: 'APP_SERVER_REQUEST_TIMEOUT',
  TURN_TIMEOUT: 'APP_SERVER_TURN_TIMEOUT',
  CONNECTION_CLOSED: 'APP_SERVER_CONNECTION_CLOSED',
  RPC_ERROR: 'APP_SERVER_RPC_ERROR',
  TURN_FAILED: 'APP_SERVER_TURN_FAILED',
  CANCELLED: 'APP_SERVER_CANCELLED',
  INVALID_STATE: 'APP_SERVER_INVALID_STATE',
  NO_ACTIVE_TURN: 'NO_ACTIVE_TURN',
  POOL_BUSY: 'POOL_BUSY',
});

/**
 * Three-state acceptance marker for a turn submission.
 *
 *   - pre_submit_or_rejected: the `turn/start` request was never written, or
 *     the server explicitly rejected it. Only this state may fall back to
 *     ExecTransport.
 *   - submitted_unknown: the request was written but the response was lost /
 *     timed out / the connection broke. Never re-send or auto-fallback.
 *   - accepted: the server returned a `turn/start` success response. Never
 *     fall back.
 */
export const APP_SERVER_ACCEPTANCE_STATES = Object.freeze({
  PRE_SUBMIT_OR_REJECTED: 'pre_submit_or_rejected',
  SUBMITTED_UNKNOWN: 'submitted_unknown',
  ACCEPTED: 'accepted',
});

const READ_ONLY_SANDBOX = 'read-only';
const NEVER_APPROVAL_POLICY = 'never';
const STEER_FORBIDDEN_KEYS = Object.freeze([
  'sandbox',
  'sandboxMode',
  'sandboxPolicy',
  'approvalPolicy',
  'model',
  'reasoningEffort',
  'effort',
]);

/**
 * @returns {{ type: 'readOnly' }}
 */
function readOnlySandboxPolicy() {
  return { type: 'readOnly' };
}

/**
 * Hard-lock every thread/turn request to read-only + approvalPolicy=never.
 *
 * @param {Record<string, any>} params
 * @returns {Record<string, any>}
 */
function lockReadOnlyPolicy(params) {
  params.sandbox = READ_ONLY_SANDBOX;
  params.sandboxPolicy = readOnlySandboxPolicy();
  params.approvalPolicy = NEVER_APPROVAL_POLICY;
  return params;
}

/** Read the client version from the root manifest, then the plugin manifest. */
function readClientVersion() {
  for (const ref of ['../../../../package.json', '../../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(ref, import.meta.url), 'utf8'));
      const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
      if (version) return version;
    } catch {
      /* try the next manifest */
    }
  }
  return '0.0.0';
}

const CLIENT_INFO = Object.freeze({ name: 'dsh-agy-codex', version: readClientVersion() });
const APP_SERVER_ARGS = Object.freeze(['app-server', '--listen', 'stdio://']);

const DEFAULT_BIN_PATH = 'codex';
const DEFAULT_INITIALIZE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TTL_MS = 300_000;
const DEFAULT_MAX_CONNECTIONS = 4;

const CLOSE_GRACE_MS = 500;
const CLOSE_FORCE_WAIT_MS = 300;
const INTERRUPT_REQUEST_TIMEOUT_MS = 5_000;
const INTERRUPT_SETTLE_WAIT_MS = 750;

const MAX_CAPTURED_TEXT_CHARS = 4_000_000;
const MAX_LINE_CHARS = 1_000_000;
const MAX_STDERR_CHARS = 64_000;
const MAX_RAW_STDOUT_CHARS = 64_000;

// ---------------------------------------------------------------------------
// Errors & small helpers
// ---------------------------------------------------------------------------

export class AppServerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(String(message || code));
    this.name = 'AppServerError';
    this.code = String(code);
    if (details && typeof details === 'object') {
      for (const [key, value] of Object.entries(details)) {
        if (value !== undefined) this[key] = value;
      }
    }
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveMs(value, fallback) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  return fallback;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function nonNegativeMs(value, fallback) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.floor(numeric);
  return fallback;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInt(value, fallback) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric >= 1) return Math.floor(numeric);
  return fallback;
}

/**
 * @param {unknown} error
 * @param {string} fallbackCode
 * @param {Record<string, unknown>} [details]
 * @returns {AppServerError}
 */
function toAppServerError(error, fallbackCode = APP_SERVER_ERROR_CODES.INVALID_STATE, details = {}) {
  if (error instanceof AppServerError) {
    if (details && typeof details === 'object') {
      for (const [key, value] of Object.entries(details)) {
        if (value !== undefined && key !== 'code') error[key] = value;
      }
    }
    return error;
  }
  const source = error instanceof Error ? error : new Error(String(error ?? fallbackCode));
  const sourceCode = typeof /** @type {any} */ (source).code === 'string' ? /** @type {any} */ (source).code : '';
  const wrapped = new AppServerError(sourceCode !== '' ? sourceCode : fallbackCode, source.message || String(source), details);
  wrapped.cause = source;
  return wrapped;
}

/**
 * @param {unknown} info
 * @param {string} fallbackCode
 * @param {string} fallbackMessage
 * @param {Record<string, unknown>} [details]
 * @returns {AppServerError}
 */
function errorFromInfo(info, fallbackCode, fallbackMessage, details = {}) {
  if (info instanceof Error) return toAppServerError(info, fallbackCode, details);
  if (isObject(info)) {
    const code = typeof info.code === 'string' && info.code !== '' ? info.code : fallbackCode;
    const message =
      typeof info.message === 'string' && info.message.trim() !== ''
        ? info.message
        : (typeof info.error === 'string' && info.error.trim() !== '' ? info.error : fallbackMessage);
    return new AppServerError(code, message, details);
  }
  if (typeof info === 'string' && info.trim() !== '') return new AppServerError(fallbackCode, info.trim(), details);
  return new AppServerError(fallbackCode, fallbackMessage, details);
}

/**
 * @param {unknown} value
 * @returns {{ aborted: boolean, addEventListener: Function, removeEventListener: Function, reason?: unknown } | null}
 */
function normalizeCancelSignal(value) {
  if (!value || typeof value !== 'object') return null;
  const candidate = /** @type {any} */ (value);
  if (typeof candidate.aborted !== 'boolean') return null;
  if (typeof candidate.addEventListener !== 'function' || typeof candidate.removeEventListener !== 'function') return null;
  return candidate;
}

/**
 * @param {any} signal
 * @param {string} fallback
 * @returns {string}
 */
function cancelReasonText(signal, fallback) {
  const reason = signal && 'reason' in signal ? signal.reason : undefined;
  if (typeof reason === 'string' && reason.trim() !== '') return reason.trim();
  if (reason instanceof Error && reason.message) return reason.message;
  if (isObject(reason) && typeof reason.message === 'string' && reason.message.trim() !== '') return reason.message.trim();
  return fallback;
}

/**
 * @param {number} ms
 * @returns {{ promise: Promise<'timeout'>, cancel: () => void }}
 */
function createDelay(ms) {
  let timer = null;
  let cancel = () => {};
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(1, ms));
    cancel = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
  });
  return { promise, cancel };
}

/**
 * Race a promise against a hard limit, always clearing the timer.
 *
 * @param {Promise<unknown>} promise
 * @param {number} ms
 * @returns {Promise<unknown>}
 */
function withWaitLimit(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, Math.max(1, ms));
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * @param {unknown} cwd
 * @returns {{ path: string, key: string }}
 */
function normalizeCwd(cwd) {
  const raw = typeof cwd === 'string' && cwd.trim() !== '' ? cwd : process.cwd();
  let resolved = raw;
  try {
    resolved = path.resolve(raw);
  } catch {
    resolved = raw;
  }
  return {
    path: resolved,
    key: process.platform === 'win32' ? resolved.toLowerCase() : resolved,
  };
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function defaultIsProcessAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    const code = error && /** @type {any} */ (error).code;
    return code === 'EPERM';
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTimeoutCode(code) {
  return (
    code === APP_SERVER_ERROR_CODES.REQUEST_TIMEOUT ||
    code === APP_SERVER_ERROR_CODES.TURN_TIMEOUT ||
    code === APP_SERVER_ERROR_CODES.INITIALIZE_TIMEOUT
  );
}

// ---------------------------------------------------------------------------
// Usage normalisation (mirrors core/unified-ledger normaliseUsage)
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {number}
 */
function toCount(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.floor(numeric);
}

/**
 * @param {Record<string, any>} source
 * @param {string[]} keys
 * @returns {unknown}
 */
function pickFirst(source, keys) {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

/**
 * @returns {{ inputTokens: number, cachedInputTokens: number, uncachedInputTokens: number, reasoningOutputTokens: number, outputTokens: number, totalTokens: number }}
 */
function zeroUsage() {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}

/**
 * @param {unknown} raw
 * @returns {{ inputTokens: number, cachedInputTokens: number, uncachedInputTokens: number, reasoningOutputTokens: number, outputTokens: number, totalTokens: number }}
 */
function normaliseUsageLocal(raw) {
  const source = isObject(raw) ? raw : {};
  const inputTokens = toCount(
    pickFirst(source, ['inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokens', 'input']),
  );
  const cachedInputTokens = toCount(
    pickFirst(source, ['cachedInputTokens', 'cached_input_tokens', 'cached_tokens', 'cache_read_input_tokens']),
  );
  const outputTokens = toCount(
    pickFirst(source, ['outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens', 'output']),
  );
  const reasoningOutputTokens = toCount(
    pickFirst(source, [
      'reasoningOutputTokens',
      'reasoning_output_tokens',
      'reasoning_tokens',
      'reasoningTokens',
      'reasoning',
    ]),
  );
  const explicitUncached = pickFirst(source, ['uncachedInputTokens', 'uncached_input_tokens']);
  const uncachedInputTokens =
    explicitUncached === undefined || explicitUncached === null
      ? Math.max(0, inputTokens - cachedInputTokens)
      : toCount(explicitUncached);
  const explicitTotal = pickFirst(source, ['totalTokens', 'total_tokens']);
  const totalTokens =
    explicitTotal === undefined || explicitTotal === null ? inputTokens + outputTokens : toCount(explicitTotal);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    reasoningOutputTokens,
    outputTokens,
    totalTokens,
  };
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function maxUsage(a, b) {
  const left = a ? normaliseUsageLocal(a) : zeroUsage();
  const right = normaliseUsageLocal(b);
  return {
    inputTokens: Math.max(left.inputTokens, right.inputTokens),
    cachedInputTokens: Math.max(left.cachedInputTokens, right.cachedInputTokens),
    uncachedInputTokens: Math.max(left.uncachedInputTokens, right.uncachedInputTokens),
    reasoningOutputTokens: Math.max(left.reasoningOutputTokens, right.reasoningOutputTokens),
    outputTokens: Math.max(left.outputTokens, right.outputTokens),
    totalTokens: Math.max(left.totalTokens, right.totalTokens),
  };
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function addUsage(a, b) {
  const left = a ? normaliseUsageLocal(a) : zeroUsage();
  const right = normaliseUsageLocal(b);
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
    reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function diffUsage(a, b) {
  const next = normaliseUsageLocal(a);
  const prev = b ? normaliseUsageLocal(b) : zeroUsage();
  return {
    inputTokens: Math.max(0, next.inputTokens - prev.inputTokens),
    cachedInputTokens: Math.max(0, next.cachedInputTokens - prev.cachedInputTokens),
    uncachedInputTokens: Math.max(0, next.uncachedInputTokens - prev.uncachedInputTokens),
    reasoningOutputTokens: Math.max(0, next.reasoningOutputTokens - prev.reasoningOutputTokens),
    outputTokens: Math.max(0, next.outputTokens - prev.outputTokens),
    totalTokens: Math.max(0, next.totalTokens - prev.totalTokens),
  };
}

/**
 * @param {unknown} usage
 * @returns {boolean}
 */
function isZeroUsage(usage) {
  const value = normaliseUsageLocal(usage);
  return (
    value.inputTokens === 0 &&
    value.cachedInputTokens === 0 &&
    value.uncachedInputTokens === 0 &&
    value.reasoningOutputTokens === 0 &&
    value.outputTokens === 0
  );
}

/**
 * @param {Record<string, any>} source
 * @returns {boolean}
 */
function looksLikeUsage(source) {
  return (
    isObject(source) &&
    (pickFirst(source, [
      'inputTokens',
      'input_tokens',
      'input',
      'outputTokens',
      'output_tokens',
      'output',
      'totalTokens',
      'total_tokens',
    ]) !== undefined)
  );
}

/**
 * @param {Record<string, any>} params
 * @returns {{ total_token_usage?: Record<string, any>, last_token_usage?: Record<string, any> } | null}
 */
function extractTokenCountInfo(params) {
  const p = isObject(params) ? params : {};
  const holder = isObject(p.tokenUsage)
    ? p.tokenUsage
    : (isObject(p.token_usage) ? p.token_usage : (isObject(p.usage) ? p.usage : p));
  const total = pickFirst(holder, ['total_token_usage', 'totalTokenUsage', 'total']);
  const last = pickFirst(holder, ['last_token_usage', 'lastTokenUsage', 'last']);
  const info = {};
  if (isObject(total)) info.total_token_usage = total;
  if (isObject(last)) info.last_token_usage = last;
  if (!info.total_token_usage && !info.last_token_usage) {
    if (looksLikeUsage(holder)) info.total_token_usage = holder;
    else return null;
  }
  return info;
}

/**
 * @param {Record<string, any>} state
 * @param {Record<string, any>} params
 */
function updateUsageFromNotification(state, params) {
  const info = extractTokenCountInfo(params);
  if (!info) return;
  state.tokenCountEventCount += 1;
  let delta = null;
  if (info.total_token_usage) {
    const previous = state.usage ? normaliseUsageLocal(state.usage) : zeroUsage();
    const cumulative = normaliseUsageLocal(info.total_token_usage);
    const merged = maxUsage(previous, cumulative);
    if (!isZeroUsage(merged)) {
      const diff = diffUsage(merged, previous);
      state.usage = merged;
      state._lastCumulativeUsage = merged;
      if (!isZeroUsage(diff)) delta = diff;
    } else if (!state.usage) {
      state.usage = cumulative;
    }
  }
  if (!delta && info.last_token_usage) {
    const last = normaliseUsageLocal(info.last_token_usage);
    if (!isZeroUsage(last)) {
      if (!info.total_token_usage) {
        const previous = state.usage ? normaliseUsageLocal(state.usage) : zeroUsage();
        state.usage = addUsage(previous, last);
      }
      delta = last;
    }
  }
  if (delta && !isZeroUsage(delta)) {
    state.requestDeltas.push({
      requestSeq: state.requestDeltas.length + 1,
      timestamp: new Date().toISOString(),
      inputTokens: delta.inputTokens,
      cachedInputTokens: delta.cachedInputTokens,
      uncachedInputTokens: delta.uncachedInputTokens,
      reasoningOutputTokens: delta.reasoningOutputTokens,
      outputTokens: delta.outputTokens,
    });
  }
}

// ---------------------------------------------------------------------------
// Protocol field extraction / builders
// ---------------------------------------------------------------------------

/**
 * @param {unknown} result
 * @returns {string}
 */
function extractThreadId(result) {
  if (!isObject(result)) return '';
  for (const key of ['threadId', 'thread_id']) {
    if (typeof result[key] === 'string' && result[key] !== '') return result[key];
  }
  if (isObject(result.thread)) {
    for (const key of ['id', 'threadId', 'thread_id']) {
      if (typeof result.thread[key] === 'string' && result.thread[key] !== '') return result.thread[key];
    }
  }
  if (typeof result.id === 'string' && result.id !== '') return result.id;
  return '';
}

/**
 * @param {unknown} result
 * @returns {string}
 */
function extractThreadIdFromTurnResult(result) {
  if (!isObject(result)) return '';
  for (const key of ['threadId', 'thread_id']) {
    if (typeof result[key] === 'string' && result[key] !== '') return result[key];
  }
  if (isObject(result.turn)) {
    for (const key of ['threadId', 'thread_id']) {
      if (typeof result.turn[key] === 'string' && result.turn[key] !== '') return result.turn[key];
    }
  }
  if (isObject(result.thread)) {
    for (const key of ['id', 'threadId', 'thread_id']) {
      if (typeof result.thread[key] === 'string' && result.thread[key] !== '') return result.thread[key];
    }
  }
  return '';
}

/**
 * @param {unknown} result
 * @returns {string}
 */
function extractTurnId(result) {
  if (!isObject(result)) return '';
  for (const key of ['turnId', 'turn_id']) {
    if (typeof result[key] === 'string' && result[key] !== '') return result[key];
  }
  if (isObject(result.turn)) {
    for (const key of ['id', 'turnId', 'turn_id']) {
      if (typeof result.turn[key] === 'string' && result.turn[key] !== '') return result.turn[key];
    }
  }
  if (typeof result.id === 'string' && result.id !== '') return result.id;
  return '';
}

/**
 * @param {unknown} result
 * @returns {string}
 */
function extractModel(result) {
  if (!isObject(result)) return '';
  if (typeof result.model === 'string' && result.model !== '') return result.model;
  if (isObject(result.turn) && typeof result.turn.model === 'string' && result.turn.model !== '') return result.turn.model;
  if (isObject(result.thread) && typeof result.thread.model === 'string' && result.thread.model !== '') {
    return result.thread.model;
  }
  return '';
}

/**
 * @param {Record<string, any>} params
 * @returns {string}
 */
function extractThreadIdFromParams(params) {
  if (!isObject(params)) return '';
  for (const key of ['threadId', 'thread_id']) {
    if (typeof params[key] === 'string' && params[key] !== '') return params[key];
  }
  if (isObject(params.thread)) {
    for (const key of ['id', 'threadId', 'thread_id']) {
      if (typeof params.thread[key] === 'string' && params.thread[key] !== '') return params.thread[key];
    }
  }
  return '';
}

/**
 * @param {Record<string, any>} params
 * @returns {string}
 */
function extractTurnIdFromParams(params) {
  if (!isObject(params)) return '';
  for (const key of ['turnId', 'turn_id']) {
    if (typeof params[key] === 'string' && params[key] !== '') return params[key];
  }
  if (isObject(params.turn)) {
    for (const key of ['id', 'turnId', 'turn_id']) {
      if (typeof params.turn[key] === 'string' && params.turn[key] !== '') return params.turn[key];
    }
  }
  return '';
}

/**
 * @param {unknown} text
 * @returns {string}
 */
function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

/**
 * @param {Record<string, any>} opts
 * @param {string} cwd
 * @returns {Record<string, any>}
 */
function buildThreadStartParams(opts, cwd) {
  const params = { cwd };
  const model = typeof opts.model === 'string' ? opts.model.trim() : '';
  if (model !== '') params.model = model;
  return lockReadOnlyPolicy(params);
}

/**
 * @param {Record<string, any>} opts
 * @param {string} cwd
 * @param {string} threadId
 * @returns {Record<string, any>}
 */
function buildThreadResumeParams(opts, cwd, threadId) {
  const params = { threadId };
  if (typeof opts.cwd === 'string' && opts.cwd.trim() !== '') params.cwd = cwd;
  const model = typeof opts.model === 'string' ? opts.model.trim() : '';
  if (model !== '') params.model = model;
  return lockReadOnlyPolicy(params);
}

/**
 * @param {Record<string, any>} opts
 * @param {string} cwd
 * @param {string} prompt
 * @param {string} threadId
 * @returns {Record<string, any>}
 */
function buildTurnStartParams(opts, cwd, prompt, threadId) {
  const params = {
    threadId,
    input: [{ type: 'text', text: prompt }],
    cwd,
  };
  const model = typeof opts.model === 'string' ? opts.model.trim() : '';
  if (model !== '') params.model = model;
  const effort = firstNonEmpty(opts.reasoningEffort, opts.effort);
  if (effort !== '') params.effort = effort;
  return lockReadOnlyPolicy(params);
}

/**
 * @param {unknown} input
 * @param {unknown} text
 * @returns {Array<Record<string, unknown>>}
 */
function normalizeSteerInput(input, text) {
  if (Array.isArray(input)) return input;
  if (typeof input === 'string' && input !== '') return [{ type: 'text', text: input }];
  if (isObject(input)) {
    if (Array.isArray(input.input)) return input.input;
    if (typeof input.text === 'string') return [{ type: 'text', text: input.text }];
  }
  const fallback = typeof text === 'string' ? text : '';
  return [{ type: 'text', text: fallback }];
}

/**
 * Reject caller attempts to override policy/model fields on a steer call.
 *
 * @param {Record<string, any>} args
 * @returns {string}
 */
function findSteerOverrideKey(args) {
  for (const key of STEER_FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined && args[key] !== null) {
      return key;
    }
  }
  return '';
}

/**
 * @param {Record<string, any>} args
 * @returns {{ ok: false, supported: true, code: string, message: string } | null}
 */
function steerOverrideResult(args) {
  const key = findSteerOverrideKey(args);
  if (key === '') return null;
  return {
    ok: false,
    supported: true,
    code: 'STEER_OVERRIDE_FORBIDDEN',
    message: `turn/steer cannot override ${key}; the active turn keeps its read-only/never policy`,
  };
}

/**
 * @param {string} method
 * @param {Record<string, any>} params
 * @returns {Record<string, any>}
 */
function buildSyntheticEvent(method, params) {
  const p = isObject(params) ? params : {};
  const event = { ...p, type: method, method, params: p };
  if (method === 'thread/tokenUsage/updated') {
    const info = extractTokenCountInfo(p);
    if (info) event.payload = { type: 'token_count', info };
  }
  return event;
}

/**
 * @returns {Record<string, any>}
 */
function createTermination() {
  return {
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
  };
}

/**
 * @param {Record<string, any>} opts
 * @returns {Record<string, any>}
 */
function createTurnState(opts) {
  return {
    text: '',
    messages: [],
    threadId: typeof opts.threadId === 'string' ? opts.threadId.trim() : '',
    turnId: '',
    model: typeof opts.model === 'string' ? opts.model : '',
    usage: null,
    tokenCountEventCount: 0,
    rateLimits: null,
    eventCount: 0,
    requestDeltas: [],
    toolCallsCount: 0,
    cancelled: false,
    cancelReason: '',
    cancelConfirmed: false,
    timedOut: false,
    lastError: '',
    accepted: false,
    fallbackEligible: true,
    acceptanceState: APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED,
    submitted: false,
    termination: createTermination(),
    _lastCumulativeUsage: null,
  };
}

/**
 * @param {unknown} timeoutSec
 * @param {number} fallbackMs
 * @returns {number}
 */
function resolveTurnTimeoutMs(timeoutSec, fallbackMs) {
  const numeric = Number(timeoutSec);
  if (Number.isFinite(numeric) && numeric > 0) return Math.max(1, Math.floor(numeric * 1000));
  return fallbackMs;
}

/**
 * @param {unknown} exitCode
 * @returns {number | null}
 */
function normalizeExitCode(exitCode) {
  if (exitCode === 0 || exitCode === null || exitCode === undefined) {
    return exitCode === 0 ? 0 : null;
  }
  const numeric = Number(exitCode);
  return Number.isFinite(numeric) ? numeric : null;
}

// ---------------------------------------------------------------------------
// AppServerTransport
// ---------------------------------------------------------------------------

export class AppServerTransport {
  /**
   * @param {{
   *   binPath?: string,
   *   spawnFn?: Function,
   *   killTree?: Function,
   *   isProcessAlive?: Function,
   *   env?: Record<string, string|undefined>,
   *   baseEnv?: Record<string, string|undefined>,
   *   initializeTimeoutMs?: number,
   *   requestTimeoutMs?: number,
   *   idleTtlMs?: number,
   *   maxConnections?: number,
   *   onProgress?: Function,
   * }} [options]
   */
  constructor(options = {}) {
    const opts = isObject(options) ? options : {};
    this.kind = 'app-server';
    this.binPath = typeof opts.binPath === 'string' && opts.binPath.trim() !== '' ? opts.binPath.trim() : DEFAULT_BIN_PATH;
    this.spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : nodeSpawn;
    this.killTree = typeof opts.killTree === 'function' ? opts.killTree : null;
    this.isProcessAlive = typeof opts.isProcessAlive === 'function' ? opts.isProcessAlive : defaultIsProcessAlive;
    this.env = isObject(opts.env) ? opts.env : null;
    this.baseEnv = isObject(opts.baseEnv) ? opts.baseEnv : null;
    this.initializeTimeoutMs = positiveMs(opts.initializeTimeoutMs, DEFAULT_INITIALIZE_TIMEOUT_MS);
    this.requestTimeoutMs = positiveMs(opts.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.idleTtlMs = nonNegativeMs(opts.idleTtlMs, DEFAULT_IDLE_TTL_MS);
    this.maxConnections = positiveInt(opts.maxConnections, DEFAULT_MAX_CONNECTIONS);
    this.onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    /** @type {Map<string, Record<string, any>>} */
    this._connections = new Map();
    this._inFlightTurns = 0;
    this._totalTurns = 0;
    this._totalFallbacksEligible = 0;
    this._closed = false;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
  }

  // -------------------------------------------------------------------------
  // Public contract
  // -------------------------------------------------------------------------

  /**
   * @param {{ binPath?: string, opts?: Record<string, any>, attempt?: number, ingestEvent?: Function, onProgress?: Function, baseEnv?: Record<string, string|undefined>, signal?: any }} [request]
   * @returns {Promise<Record<string, any>>}
   */
  async executeTurn(request = {}) {
    const req = isObject(request) ? request : {};
    const opts = isObject(req.opts) ? req.opts : {};
    const attempt = Number.isInteger(req.attempt) ? req.attempt : 0;
    const startedAt = Date.now();
    const ingestEvent =
      typeof req.ingestEvent === 'function'
        ? req.ingestEvent
        : (typeof opts.ingestEvent === 'function' ? opts.ingestEvent : null);
    const onProgress =
      typeof req.onProgress === 'function'
        ? req.onProgress
        : (typeof opts.onProgress === 'function' ? opts.onProgress : this.onProgress);
    const signal = normalizeCancelSignal(req.signal || opts.signal || opts.cancelSignal || opts.cancel);
    const binPath = firstNonEmpty(req.binPath, opts.binPath, this.binPath, DEFAULT_BIN_PATH);
    const baseEnv = this._resolveBaseEnv(req.baseEnv);
    const cwdInfo = normalizeCwd(opts.cwd);
    const cwd = cwdInfo.path;
    const prompt = String(opts.prompt ?? '');
    const requestedThreadId = typeof opts.threadId === 'string' ? opts.threadId.trim() : '';
    const timeoutMs = resolveTurnTimeoutMs(opts.timeoutSec, this.requestTimeoutMs);
    const deadline = startedAt + timeoutMs;

    this._totalTurns += 1;
    this._inFlightTurns += 1;

    const state = createTurnState(opts);
    const rawLines = [];
    let rawChars = 0;
    let stdoutTruncated = false;
    let conn = null;
    let releaseSlot = null;
    let listener = null;
    let timeoutTimer = null;
    let cancelSettleTimer = null;
    let abortListener = null;
    let activeTurnMarker = null;
    let accepted = false;
    let turnStartSubmitted = false;
    let outcome = null;

    const reportProgress = (payload) => {
      if (typeof onProgress !== 'function') return;
      try {
        onProgress({ elapsedMs: Date.now() - startedAt, attempt, ...payload });
      } catch {
        /* progress callbacks must never break the turn */
      }
    };
    const emitIngest = (event) => {
      if (typeof ingestEvent !== 'function') return;
      try {
        ingestEvent(event);
      } catch {
        /* ingest callbacks must never break the turn */
      }
    };
    const pushRawLine = (line) => {
      if (rawChars >= MAX_RAW_STDOUT_CHARS) {
        stdoutTruncated = true;
        return;
      }
      const remaining = MAX_RAW_STDOUT_CHARS - rawChars;
      const piece = line.length > remaining ? line.slice(0, remaining) : line;
      rawLines.push(piece);
      rawChars += piece.length + 1;
      if (piece.length < line.length) stdoutTruncated = true;
    };

    // Assistant message assembly: deltas append into one entry per itemId;
    // `item/completed` supplies the full text only when no delta was seen.
    const agentEntries = [];
    let defaultAgentEntry = null;
    const seenToolItems = new Set();
    const getAgentEntry = (itemId) => {
      if (itemId !== '') {
        let entry = agentEntries.find((item) => item.id === itemId);
        if (!entry) {
          entry = { id: itemId, text: '' };
          agentEntries.push(entry);
        }
        return entry;
      }
      if (!defaultAgentEntry) {
        defaultAgentEntry = { id: '', text: '' };
        agentEntries.push(defaultAgentEntry);
      }
      return defaultAgentEntry;
    };
    const appendText = (delta) => {
      if (typeof delta !== 'string' || delta === '') return;
      const room = MAX_CAPTURED_TEXT_CHARS - state.text.length;
      if (room <= 0) return;
      state.text += delta.length > room ? delta.slice(0, room) : delta;
    };
    const recordAgentMessage = (itemId, fullText) => {
      if (typeof fullText !== 'string' || fullText === '') return;
      let entry = itemId !== '' ? agentEntries.find((item) => item.id === itemId) : defaultAgentEntry;
      if (entry && entry.text.trim() !== '') return;
      if (!entry) {
        entry = { id: itemId, text: '' };
        agentEntries.push(entry);
        if (itemId === '') defaultAgentEntry = entry;
      }
      entry.text = fullText;
      appendText(fullText);
    };

    let turnDoneSettled = false;
    let resolveTurnDone = () => {};
    const turnDonePromise = new Promise((resolve) => {
      resolveTurnDone = resolve;
    });
    const settleTurn = (value) => {
      if (turnDoneSettled) return;
      turnDoneSettled = true;
      resolveTurnDone(value);
    };

    const buildOutcome = ({
      spawnError = null,
      timedOut = false,
      cancelled = false,
      cancelReason = '',
      exitCode = null,
      signalValue = null,
      acceptedValue = accepted === true,
      fallbackEligible = accepted === true ? false : true,
      acceptanceState = acceptedValue === true
        ? APP_SERVER_ACCEPTANCE_STATES.ACCEPTED
        : fallbackEligible === true
          ? APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED
          : APP_SERVER_ACCEPTANCE_STATES.SUBMITTED_UNKNOWN,
      errorCode = '',
      errorMessage = '',
    } = {}) => {
      state.messages = agentEntries.map((entry) => entry.text).filter((text) => text.trim() !== '');
      if (state.text === '' && state.messages.length > 0) state.text = state.messages.join('\n');
      state.accepted = acceptedValue === true;
      state.fallbackEligible = fallbackEligible === true;
      state.acceptanceState = acceptanceState;
      state.submitted = acceptanceState !== APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED;
      state.threadId = state.threadId || requestedThreadId || '';
      const termination = state.termination;
      const built = {
        spawnError: spawnError || null,
        timedOut: timedOut === true,
        cancelled: cancelled === true,
        cancelReason: cancelled ? (cancelReason || state.cancelReason || 'cancelled') : null,
        termination,
        exitCode: normalizeExitCode(exitCode),
        signal: signalValue || null,
        stderr: String((conn && conn.stderr) || ''),
        rawStdout: rawLines.join('\n'),
        state,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        stdoutTruncated,
        transportKind: 'app-server',
        accepted: acceptedValue === true,
        fallbackEligible: fallbackEligible === true,
        acceptanceState,
        submitted: acceptanceState !== APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED,
        cancelConfirmed: state.cancelConfirmed === true,
        threadId: state.threadId || '',
        turnId: state.turnId || '',
        attempt,
      };
      if (errorCode) built.errorCode = errorCode;
      if (errorMessage) built.errorMessage = errorMessage;
      state.lastError = state.lastError || errorMessage || (spawnError && spawnError.message) || '';
      return built;
    };

    const preAcceptOutcome = (error) => {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.INVALID_STATE);
      const cancelled = Boolean(signal && signal.aborted) || appError.code === APP_SERVER_ERROR_CODES.CANCELLED;
      const timedOut = !cancelled && isTimeoutCode(appError.code);
      const cancelReason = cancelled ? cancelReasonText(signal, appError.message || 'cancelled') : '';
      const termination = state.termination;
      if (conn && conn.pid) {
        termination.pid = conn.pid;
        termination.registered = true;
        termination.registeredOk = true;
      }
      if (cancelled) {
        termination.requested = true;
        termination.method = 'cancelled';
      }
      if (timedOut) {
        termination.method = 'timeout';
      }
      if (conn && conn.exitSignal) {
        // Keep exit metadata available when the phase failed due to exit.
        state.lastError = state.lastError || appError.message;
      }
      state.timedOut = timedOut;
      state.cancelled = cancelled;
      state.cancelReason = cancelReason;
      state.threadId = state.threadId || requestedThreadId || '';
      state.turnId = '';
      state.accepted = false;
      state.fallbackEligible = true;
      state.acceptanceState = APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED;
      state.submitted = false;
      return buildOutcome({
        spawnError: timedOut || cancelled ? null : appError,
        timedOut,
        cancelled,
        cancelReason,
        exitCode: conn && conn.exitCode !== null && conn.exitCode !== undefined ? conn.exitCode : null,
        signalValue: conn && conn.exitSignal ? conn.exitSignal : null,
        acceptedValue: false,
        fallbackEligible: true,
        acceptanceState: APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED,
        errorCode: appError.code || '',
        errorMessage: appError.message || '',
      });
    };

    /**
     * `turn/start` was written but its outcome was lost (timeout / connection
     * break / abort while waiting). Never report this as pre-accept: neither
     * automatic fallback nor a blind re-send is safe.
     */
    const submittedUnknownOutcome = (error) => {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.INVALID_STATE);
      const cancelled = Boolean(signal && signal.aborted) || appError.code === APP_SERVER_ERROR_CODES.CANCELLED;
      const timedOut = !cancelled && isTimeoutCode(appError.code);
      const cancelReason = cancelled ? cancelReasonText(signal, appError.message || 'cancelled') : '';
      const termination = state.termination;
      if (conn && conn.pid) {
        termination.pid = conn.pid;
        termination.registered = true;
        termination.registeredOk = true;
      }
      if (cancelled) {
        termination.requested = true;
        termination.method = 'cancelled';
      }
      if (timedOut) termination.method = 'timeout';
      state.timedOut = timedOut;
      state.cancelled = cancelled;
      state.cancelReason = cancelReason;
      state.accepted = false;
      state.fallbackEligible = false;
      state.acceptanceState = APP_SERVER_ACCEPTANCE_STATES.SUBMITTED_UNKNOWN;
      state.submitted = true;
      if (!state.lastError) {
        state.lastError =
          'app-server turn/start was submitted but the outcome is unknown; ' +
          'do not resend or fall back automatically';
      }
      return buildOutcome({
        spawnError: timedOut || cancelled ? null : appError,
        timedOut,
        cancelled,
        cancelReason,
        exitCode: conn && conn.exitCode !== null && conn.exitCode !== undefined ? conn.exitCode : null,
        signalValue: conn && conn.exitSignal ? conn.exitSignal : null,
        acceptedValue: false,
        fallbackEligible: false,
        acceptanceState: APP_SERVER_ACCEPTANCE_STATES.SUBMITTED_UNKNOWN,
        errorCode: appError.code || APP_SERVER_ERROR_CODES.INVALID_STATE,
        errorMessage: state.lastError,
      });
    };

    const handleNotification = (method, params) => {
      const p = isObject(params) ? params : {};
      let raw = '';
      try {
        raw = JSON.stringify({ method, params: p });
      } catch {
        raw = '';
      }
      if (raw !== '') pushRawLine(raw);

      const nThreadId = extractThreadIdFromParams(p);
      const nTurnId = extractTurnIdFromParams(p);
      const scoped =
        method.startsWith('item/') ||
        method === 'turn/completed' ||
        method === 'turn/failed' ||
        method === 'turn/started' ||
        method === 'thread/tokenUsage/updated';
      if (scoped && nTurnId !== '' && state.turnId !== '' && nTurnId !== state.turnId) return;

      state.eventCount += 1;
      if (state.threadId === '' && nThreadId !== '') state.threadId = nThreadId;
      if (state.turnId === '' && nTurnId !== '') state.turnId = nTurnId;
      if (conn && conn.lastUsedAt !== undefined) conn.lastUsedAt = Date.now();

      if (method === 'item/agentMessage/delta' || method === 'item/agent_message/delta' || method === 'agentMessage/delta') {
        const deltaText =
          typeof p.delta === 'string' ? p.delta : (typeof p.text === 'string' ? p.text : (typeof p.message === 'string' ? p.message : ''));
        if (deltaText !== '') {
          const itemId = typeof p.itemId === 'string' ? p.itemId : (typeof p.item_id === 'string' ? p.item_id : '');
          getAgentEntry(itemId).text += deltaText;
          appendText(deltaText);
        }
      } else if (method === 'item/completed' && isObject(p.item)) {
        const item = p.item;
        const type = typeof item.type === 'string' ? item.type : '';
        const itemId = typeof item.id === 'string' ? item.id : (typeof p.itemId === 'string' ? p.itemId : '');
        if (type === 'agentMessage' || type === 'agent_message' || type === 'assistantMessage' || type === 'assistant_message') {
          const fullText =
            typeof item.text === 'string' ? item.text : (typeof item.message === 'string' ? item.message : '');
          recordAgentMessage(itemId, fullText);
        } else if (
          type === 'commandExecution' ||
          type === 'command_execution' ||
          type === 'mcpToolCall' ||
          type === 'mcp_tool_call' ||
          type === 'toolCall' ||
          type === 'tool_call' ||
          type === 'webSearch' ||
          type === 'web_search'
        ) {
          const key = itemId !== '' ? itemId : `${state.toolCallsCount}:${type}`;
          if (!seenToolItems.has(key)) {
            seenToolItems.add(key);
            state.toolCallsCount += 1;
          }
        }
      } else if (method === 'thread/tokenUsage/updated') {
        updateUsageFromNotification(state, p);
        if (isObject(p.rateLimits)) state.rateLimits = p.rateLimits;
        else if (isObject(p.rate_limits)) state.rateLimits = p.rate_limits;
      } else if (method === 'thread/started') {
        const startedThread = extractThreadIdFromParams(p);
        if (startedThread !== '') state.threadId = startedThread;
      } else if (method === 'turn/started') {
        if (nTurnId !== '') state.turnId = nTurnId;
      } else if (method === 'error') {
        const errInfo = p.error !== undefined ? p.error : p;
        const err = errorFromInfo(errInfo, APP_SERVER_ERROR_CODES.INVALID_STATE, 'app-server error notification');
        state.lastError = err.message;
      } else if (method === 'turn/failed') {
        const err = errorFromInfo(p.error !== undefined ? p.error : p, APP_SERVER_ERROR_CODES.TURN_FAILED, 'app-server turn failed');
        state.lastError = err.message;
        settleTurn({ kind: 'failed', error: err });
      } else if (method === 'turn/completed') {
        const turn = isObject(p.turn) ? p.turn : null;
        const statusRaw = String((turn && turn.status) || p.status || 'completed').toLowerCase();
        if (turn && typeof turn.model === 'string' && turn.model !== '') state.model = turn.model;
        if (state.usage === null) {
          const turnUsage = isObject(turn) && isObject(turn.usage) ? turn.usage : (isObject(p.usage) ? p.usage : null);
          if (turnUsage) state.usage = normaliseUsageLocal(turnUsage);
        }
        const errorInfo = (turn && turn.error) || p.error || null;
        if (statusRaw === 'failed' || statusRaw === 'error' || (errorInfo && statusRaw === 'completed')) {
          const err = errorFromInfo(errorInfo, APP_SERVER_ERROR_CODES.TURN_FAILED, `app-server turn ${statusRaw}`, {
            status: statusRaw,
          });
          state.lastError = err.message;
          settleTurn({ kind: 'failed', error: err });
        } else if (
          statusRaw === 'interrupted' ||
          statusRaw === 'cancelled' ||
          statusRaw === 'canceled' ||
          statusRaw === 'aborted'
        ) {
          state.cancelled = true;
          if (!state.cancelReason) state.cancelReason = statusRaw === 'aborted' ? 'aborted' : 'interrupted';
          state.termination.requested = true;
          state.termination.method = state.termination.method || 'turn/interrupt';
          state.cancelConfirmed = true;
          state.termination.confirmed = true;
          settleTurn({ kind: 'interrupted', reason: state.cancelReason });
        } else {
          settleTurn({ kind: 'completed' });
        }
      }

      emitIngest(buildSyntheticEvent(method, p));
      reportProgress({
        stage: 'notification',
        method,
        eventCount: state.eventCount,
        threadId: state.threadId,
        turnId: state.turnId,
      });
    };

    const run = async () => {
      // 1. Acquire a ready persistent connection for this cwd.
      try {
        const candidate = this._getOrCreateConnection(cwdInfo, binPath, baseEnv);
        await this._awaitWithDeadline(candidate.readyPromise, deadline, signal);
        if (candidate.closed) {
          throw candidate.readyError || new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server connection closed');
        }
        const release = await this._acquireTurnSlot(candidate, deadline, signal);
        conn = candidate;
        releaseSlot = release;
      } catch (error) {
        return preAcceptOutcome(error);
      }

      // 2. Register the turn notification listener before thread/turn start.
      listener = {
        onNotification: (method, params) => handleNotification(method, params),
        onDisconnect: (error) => {
          // A confirmed connection/process termination is a valid cancel
          // terminal state even when the turn/completed notification is lost.
          if (state.cancelled && state.termination.requested && conn && conn.exited) {
            state.cancelConfirmed = true;
            state.termination.confirmed = true;
            state.termination.exited = true;
          }
          settleTurn({ kind: 'disconnected', error });
        },
      };
      conn.turnListeners.add(listener);

      // 3. thread/start or thread/resume.
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new AppServerError(APP_SERVER_ERROR_CODES.TURN_TIMEOUT, 'turn timed out before thread request');
        const requestTimeout = Math.min(this.requestTimeoutMs, remaining);
        if (requestedThreadId !== '') {
          const resumeResult = await this._request(
            conn,
            'thread/resume',
            buildThreadResumeParams(opts, cwd, requestedThreadId),
            { timeoutMs: requestTimeout, signal },
          );
          const resumed = extractThreadId(resumeResult);
          state.threadId = resumed !== '' ? resumed : requestedThreadId;
        } else {
          const startResult = await this._request(conn, 'thread/start', buildThreadStartParams(opts, cwd), {
            timeoutMs: requestTimeout,
            signal,
          });
          const started = extractThreadId(startResult);
          if (started !== '') state.threadId = started;
        }
      } catch (error) {
        const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.INVALID_STATE);
        if (isTimeoutCode(appError.code)) this._evictConnection(conn, appError.code);
        return preAcceptOutcome(appError);
      }

      // 4. turn/start — the acceptance boundary.
      let turnStartResult;
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new AppServerError(APP_SERVER_ERROR_CODES.TURN_TIMEOUT, 'turn timed out before turn/start');
        turnStartResult = await this._request(
          conn,
          'turn/start',
          buildTurnStartParams(opts, cwd, prompt, state.threadId),
          {
            timeoutMs: Math.min(this.requestTimeoutMs, remaining),
            signal,
            onSent: () => {
              turnStartSubmitted = true;
            },
          },
        );
      } catch (error) {
        const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.INVALID_STATE);
        if (isTimeoutCode(appError.code)) this._evictConnection(conn, appError.code);
        // An explicit JSON-RPC error is a server rejection; anything lost
        // after the request hit the wire is submitted_unknown.
        if (turnStartSubmitted && appError.code !== APP_SERVER_ERROR_CODES.RPC_ERROR) {
          return submittedUnknownOutcome(appError);
        }
        return preAcceptOutcome(appError);
      }

      accepted = true;
      state.accepted = true;
      state.fallbackEligible = false;
      state.acceptanceState = APP_SERVER_ACCEPTANCE_STATES.ACCEPTED;
      state.submitted = true;
      const resultThreadId = extractThreadIdFromTurnResult(turnStartResult);
      if (resultThreadId !== '') state.threadId = resultThreadId;
      const resultTurnId = extractTurnId(turnStartResult);
      if (resultTurnId !== '') state.turnId = resultTurnId;
      const resultModel = extractModel(turnStartResult);
      if (resultModel !== '') state.model = resultModel;

      activeTurnMarker = {
        threadId: state.threadId,
        turnId: state.turnId,
        startedAt: Date.now(),
        attempt,
      };
      conn.activeTurn = activeTurnMarker;
      state.termination.pid = conn.pid;
      state.termination.registered = conn.pid !== null;
      state.termination.registeredOk = conn.pid !== null ? true : null;
      reportProgress({
        stage: 'accepted',
        threadId: state.threadId,
        turnId: state.turnId,
        eventCount: state.eventCount,
      });

      // 5. Wait for turn completion, cancellation, timeout or disconnect.
      let completion = null;
      if (!turnDoneSettled) {
        const sendInterrupt = (reason) => {
          state.termination.requested = true;
          state.termination.method = 'turn/interrupt';
          if (!conn || conn.closed || state.threadId === '' || state.turnId === '') return null;
          const interruptPromise = this._request(
            conn,
            'turn/interrupt',
            { threadId: state.threadId, turnId: state.turnId },
            { timeoutMs: Math.min(this.requestTimeoutMs, INTERRUPT_REQUEST_TIMEOUT_MS) },
          ).then(
            () => {
              // RPC ack only proves the request was received; cancelConfirmed
              // waits for turn/completed(interrupted|cancelled) or a confirmed
              // connection/process termination.
              state.termination.killAttempts += 1;
              return true;
            },
            (error) => {
              state.termination.error = String((error && error.message) || error);
              state.termination.killAttempts += 1;
              return false;
            },
          );
          void reason;
          return interruptPromise;
        };
        const confirmCancelFromTermination = () => {
          if (!state.cancelled || !state.termination.requested) return false;
          if (!conn || !conn.exited) return false;
          state.cancelConfirmed = true;
          state.termination.confirmed = true;
          state.termination.exited = true;
          return true;
        };
        const armCancelSettle = () => {
          if (turnDoneSettled || cancelSettleTimer) return;
          if (confirmCancelFromTermination()) {
            settleTurn({ kind: 'cancelled', reason: state.cancelReason });
            return;
          }
          cancelSettleTimer = setTimeout(() => {
            cancelSettleTimer = null;
            if (turnDoneSettled) return;
            // Graceful turn/interrupt lost: isolate only this connection.
            if (conn && !conn.exited) this._evictConnection(conn, 'cancel-unsettled');
            confirmCancelFromTermination();
            settleTurn({ kind: 'cancelled', reason: state.cancelReason });
          }, INTERRUPT_SETTLE_WAIT_MS);
          cancelSettleTimer.unref?.();
        };
        const handleSignalAbort = () => {
          if (turnDoneSettled) return;
          state.cancelled = true;
          state.cancelReason = state.cancelReason || cancelReasonText(signal, 'cancelled');
          state.termination.requested = true;
          state.termination.killRequested = false;
          const interruptPromise = sendInterrupt(state.cancelReason);
          if (interruptPromise) {
            Promise.resolve(withWaitLimit(interruptPromise, INTERRUPT_SETTLE_WAIT_MS)).then(
              () => armCancelSettle(),
              () => armCancelSettle(),
            );
          } else if (!confirmCancelFromTermination()) {
            armCancelSettle();
          } else {
            settleTurn({ kind: 'cancelled', reason: state.cancelReason });
          }
        };
        const triggerTimeout = () => {
          if (turnDoneSettled) return;
          state.timedOut = true;
          state.termination.requested = true;
          state.termination.method = 'turn/interrupt';
          const err = new AppServerError(
            APP_SERVER_ERROR_CODES.TURN_TIMEOUT,
            `app-server turn timed out after ${timeoutMs}ms`,
          );
          state.lastError = err.message;
          const interruptPromise = sendInterrupt('timeout');
          if (interruptPromise) interruptPromise.catch(() => {});
          settleTurn({ kind: 'timeout', error: err });
        };
        if (signal) {
          abortListener = handleSignalAbort;
          if (signal.aborted) handleSignalAbort();
          else signal.addEventListener('abort', abortListener, { once: true });
        }
        const remainingMs = deadline - Date.now();
        if (!turnDoneSettled) {
          if (remainingMs <= 0) triggerTimeout();
          else {
            timeoutTimer = setTimeout(() => {
              timeoutTimer = null;
              triggerTimeout();
            }, Math.max(1, remainingMs));
          }
        }
        completion = await turnDonePromise;
      } else {
        completion = await turnDonePromise;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }

      // 6. Map the completion into the CodexDriver._spawnOnce-shaped outcome.
      let spawnError = null;
      let timedOut = false;
      let cancelled = false;
      let cancelReason = '';
      let exitCode = null;
      let signalValue = null;
      let errorCode = '';
      let errorMessage = '';

      if (completion && completion.kind === 'completed') {
        exitCode = 0;
      } else if (completion && (completion.kind === 'cancelled' || completion.kind === 'interrupted')) {
        cancelled = true;
        cancelReason = completion.reason || state.cancelReason || cancelReasonText(signal, 'interrupted');
        state.cancelled = true;
        state.cancelReason = cancelReason;
        state.termination.requested = true;
      } else if (completion && completion.kind === 'timeout') {
        timedOut = true;
        state.timedOut = true;
        state.termination.requested = true;
        errorCode = APP_SERVER_ERROR_CODES.TURN_TIMEOUT;
        errorMessage = (completion.error && completion.error.message) || 'app-server turn timed out';
      } else if (completion && completion.kind === 'failed') {
        spawnError = completion.error || new AppServerError(APP_SERVER_ERROR_CODES.TURN_FAILED, 'app-server turn failed');
        errorCode = spawnError.code || APP_SERVER_ERROR_CODES.TURN_FAILED;
        errorMessage = spawnError.message;
        state.lastError = spawnError.message;
      } else if (completion && completion.kind === 'disconnected') {
        const disconnectError =
          completion.error || new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server connection closed during turn');
        exitCode = conn && conn.exitCode !== null && conn.exitCode !== undefined && conn.exitCode !== 0 ? conn.exitCode : 1;
        signalValue = (conn && conn.exitSignal) || null;
        state.lastError = disconnectError.message;
        errorCode = disconnectError.code || APP_SERVER_ERROR_CODES.CONNECTION_CLOSED;
        errorMessage = disconnectError.message;
        if (conn) {
          state.termination.exited = true;
          state.termination.pid = conn.pid || state.termination.pid;
        }
      } else {
        // Defensive: unexpected completion value behaves like a turn failure.
        spawnError = new AppServerError(APP_SERVER_ERROR_CODES.TURN_FAILED, 'app-server turn ended without a result');
        errorCode = spawnError.code;
        errorMessage = spawnError.message;
      }
      if (state.cancelled === true && !cancelled) {
        cancelled = true;
        cancelReason = state.cancelReason || cancelReasonText(signal, 'cancelled');
      }
      if (cancelled && state.termination.requested && conn && conn.exited) {
        state.cancelConfirmed = true;
        state.termination.confirmed = true;
        state.termination.exited = true;
      }

      return buildOutcome({
        spawnError,
        timedOut,
        cancelled,
        cancelReason,
        exitCode,
        signalValue,
        acceptedValue: true,
        fallbackEligible: false,
        errorCode,
        errorMessage,
      });
    };

    try {
      outcome = await run();
    } catch (error) {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.INVALID_STATE);
      if (accepted) {
        outcome = buildOutcome({
          spawnError: null,
          timedOut: isTimeoutCode(appError.code),
          cancelled: appError.code === APP_SERVER_ERROR_CODES.CANCELLED,
          cancelReason: appError.code === APP_SERVER_ERROR_CODES.CANCELLED ? cancelReasonText(signal, appError.message) : '',
          exitCode: 1,
          acceptedValue: true,
          fallbackEligible: false,
          errorCode: appError.code || '',
          errorMessage: appError.message || '',
        });
      } else {
        outcome = preAcceptOutcome(appError);
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (cancelSettleTimer) {
        clearTimeout(cancelSettleTimer);
        cancelSettleTimer = null;
      }
      if (signal && abortListener) {
        try {
          signal.removeEventListener('abort', abortListener);
        } catch {
          /* ignore listener removal errors */
        }
      }
      if (conn && listener) {
        try {
          conn.turnListeners.delete(listener);
        } catch {
          /* ignore */
        }
      }
      if (conn && activeTurnMarker && conn.activeTurn === activeTurnMarker) conn.activeTurn = null;
      if (releaseSlot) {
        try {
          releaseSlot();
        } catch {
          /* ignore */
        }
      }
      this._inFlightTurns = Math.max(0, this._inFlightTurns - 1);
      if (outcome && outcome.fallbackEligible === true) this._totalFallbacksEligible += 1;
    }

    return outcome;
  }

  /**
   * Send a `turn/steer` JSON-RPC request to the active persistent connection.
   * Caller attempts to override sandbox/approval/model are rejected: the
   * active turn keeps its hard-locked read-only/never policy.
   *
   * @param {{ cwd?: string, threadId?: string, turnId?: string, input?: unknown, text?: string }} [input]
   * @returns {Promise<Record<string, any>>}
   */
  async steer(input = {}) {
    return await this._steerActiveTurn(input);
  }

  /**
   * Same as `steer()`; explicit lower-layer entry for future Wave 2 wiring.
   *
   * @param {{ cwd?: string, threadId?: string, turnId?: string, input?: unknown, text?: string }} [input]
   * @returns {Promise<Record<string, any>>}
   */
  async steerTurn(input = {}) {
    return await this._steerActiveTurn(input);
  }

  /**
   * @param {unknown} input
   * @returns {Promise<Record<string, any>>}
   */
  async _steerActiveTurn(input = {}) {
    const args = isObject(input) ? /** @type {Record<string, any>} */ (input) : {};
    const override = steerOverrideResult(args);
    if (override) return override;
    const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : '';
    const turnId = typeof args.turnId === 'string' ? args.turnId.trim() : '';
    const conn = this._resolveActiveTurnConnection(args.cwd, threadId, turnId);
    if (!conn) {
      return {
        ok: false,
        supported: true,
        code: APP_SERVER_ERROR_CODES.NO_ACTIVE_TURN,
        message: 'no active app-server turn to steer',
      };
    }
    const params = {
      threadId,
      turnId,
      expectedTurnId: turnId,
      input: normalizeSteerInput(args.input, args.text),
    };
    if (typeof args.text === 'string' && args.text !== '') params.text = args.text;
    try {
      const result = await this._request(conn, 'turn/steer', params, { timeoutMs: this.requestTimeoutMs });
      return { ok: true, supported: true, result: result === undefined ? null : result };
    } catch (error) {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.RPC_ERROR);
      return { ok: false, supported: true, code: appError.code, message: appError.message };
    }
  }

  /**
   * Send a `turn/interrupt` JSON-RPC request to the active persistent connection.
   *
   * @param {{ cwd?: string, threadId?: string, turnId?: string }} [input]
   * @returns {Promise<Record<string, any>>}
   */
  async interrupt(input = {}) {
    const args = isObject(input) ? input : {};
    const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : '';
    const turnId = typeof args.turnId === 'string' ? args.turnId.trim() : '';
    const conn = this._resolveActiveTurnConnection(args.cwd, threadId, turnId);
    if (!conn) {
      return {
        ok: false,
        supported: true,
        code: APP_SERVER_ERROR_CODES.NO_ACTIVE_TURN,
        message: 'no active app-server turn to interrupt',
      };
    }
    try {
      const result = await this._request(conn, 'turn/interrupt', { threadId, turnId }, { timeoutMs: this.requestTimeoutMs });
      return { ok: true, supported: true, result: result === undefined ? null : result };
    } catch (error) {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.RPC_ERROR);
      return { ok: false, supported: true, code: appError.code, message: appError.message };
    }
  }

  /**
   * Gracefully close every persistent connection and clean up child processes
   * (with killTree escalation as a fallback).
   *
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    const connections = [...this._connections.values()];
    this._connections.clear();
    this._closePromise = Promise.all(connections.map((conn) => this._closeOneConnection(conn))).then(() => undefined);
    return this._closePromise;
  }

  /**
   * @returns {{ kind: 'app-server', activeConnections: number, inFlightTurns: number, totalTurns: number, totalFallbacksEligible: number }}
   */
  getStats() {
    let activeConnections = 0;
    for (const conn of this._connections.values()) {
      if (conn && !conn.closed) activeConnections += 1;
    }
    return {
      kind: 'app-server',
      activeConnections,
      inFlightTurns: this._inFlightTurns,
      totalTurns: this._totalTurns,
      totalFallbacksEligible: this._totalFallbacksEligible,
    };
  }

  // -------------------------------------------------------------------------
  // Pool management
  // -------------------------------------------------------------------------

  /**
   * @param {unknown} requestBaseEnv
   * @returns {Record<string, string|undefined>}
   */
  _resolveBaseEnv(requestBaseEnv) {
    if (isObject(requestBaseEnv)) return /** @type {any} */ (requestBaseEnv);
    if (isObject(this.baseEnv)) return /** @type {any} */ (this.baseEnv);
    if (isObject(this.env)) return /** @type {any} */ (this.env);
    return /** @type {any} */ (process.env);
  }

  /**
   * @param {{ key: string, path: string }} cwdInfo
   * @param {string} binPath
   * @param {Record<string, string|undefined>} baseEnv
   * @returns {Record<string, any>}
   */
  _getOrCreateConnection(cwdInfo, binPath, baseEnv) {
    let conn = this._connections.get(cwdInfo.key);
    if (conn && !conn.closed) return conn;
    if (conn && conn.closed) this._connections.delete(cwdInfo.key);
    if (this._connections.size >= this.maxConnections) {
      const victim = this._pickEvictionCandidate(cwdInfo.key);
      if (!victim) {
        throw new AppServerError(
          APP_SERVER_ERROR_CODES.POOL_BUSY,
          `app-server connection pool is full (${this.maxConnections}) and every connection is busy`,
          { maxConnections: this.maxConnections, activeConnections: this._connections.size },
        );
      }
      this._evictConnection(victim, 'max-connections');
    }
    conn = this._createConnection(cwdInfo, binPath, baseEnv);
    if (conn && !conn.closed) this._connections.set(cwdInfo.key, conn);
    return conn;
  }

  /**
   * @param {string} excludeKey
   * @returns {Record<string, any> | null}
   */
  _pickEvictionCandidate(excludeKey) {
    let best = null;
    let bestScore = Infinity;
    for (const conn of this._connections.values()) {
      if (!conn || conn.key === excludeKey) continue;
      // Hard exclusion: an in-flight turn (busy/activeTurn/listener) must
      // never be evicted to make room for another workspace.
      if (conn.busy || conn.activeTurn || (conn.turnListeners && conn.turnListeners.size > 0)) continue;
      const score = Number(conn.lastUsedAt || 0);
      if (score < bestScore) {
        bestScore = score;
        best = conn;
      }
    }
    return best;
  }

  /**
   * @param {{ key: string, path: string }} cwdInfo
   * @param {string} binPath
   * @param {Record<string, string|undefined>} baseEnv
   * @returns {Record<string, any>}
   */
  _createConnection(cwdInfo, binPath, baseEnv) {
    const transport = this;
    const conn = {
      key: cwdInfo.key,
      cwd: cwdInfo.path,
      binPath,
      child: null,
      pid: null,
      closed: false,
      exited: false,
      failed: false,
      ready: false,
      readySettled: false,
      initializeResult: null,
      readyError: null,
      nextId: 0,
      /** @type {Map<number, Record<string, any>>} */
      pending: new Map(),
      stderr: '',
      decoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      lineBuffer: '',
      idleTimer: null,
      forceKillTimer: null,
      lastUsedAt: Date.now(),
      busy: false,
      turnChain: Promise.resolve(),
      /** @type {Set<Record<string, any>>} */
      turnListeners: new Set(),
      activeTurn: null,
      exitCode: null,
      exitSignal: null,
      spawnError: null,
    };
    let resolveReady = () => {};
    let rejectReady = () => {};
    conn.readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    conn.readyPromise.catch(() => {});
    conn.readyResolve = (value) => {
      if (conn.readySettled) return;
      conn.readySettled = true;
      resolveReady(value);
    };
    conn.readyReject = (error) => {
      if (conn.readySettled) return;
      conn.readySettled = true;
      rejectReady(error);
    };

    if (this._closed) {
      const error = new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server transport is closed');
      conn.closed = true;
      conn.failed = true;
      conn.spawnError = error;
      conn.readyReject(error);
      return conn;
    }

    const env = sanitizePeerSpawnEnv(baseEnv);
    const spawnOptions = {
      cwd: cwdInfo.path,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    let child = null;
    try {
      child = this.spawnFn(binPath, [...APP_SERVER_ARGS], spawnOptions);
    } catch (error) {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.SPAWN_FAILED, { phase: 'spawn' });
      conn.closed = true;
      conn.failed = true;
      conn.spawnError = appError;
      conn.readyReject(appError);
      return conn;
    }
    if (!child || typeof child.on !== 'function') {
      const appError = new AppServerError(APP_SERVER_ERROR_CODES.SPAWN_FAILED, 'spawnFn did not return a child process', {
        phase: 'spawn',
      });
      conn.closed = true;
      conn.failed = true;
      conn.spawnError = appError;
      conn.readyReject(appError);
      return conn;
    }
    conn.child = child;
    const pidValue = Number(child.pid);
    conn.pid = Number.isInteger(pidValue) && pidValue > 0 ? pidValue : null;

    try {
      if (child.stdin && typeof child.stdin.on === 'function') child.stdin.on('error', () => {});
    } catch {
      /* stdin error listener is best-effort */
    }
    try {
      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => transport._onStdout(conn, chunk));
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => transport._onStderr(conn, chunk));
      }
    } catch (error) {
      const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.SPAWN_FAILED, { phase: 'spawn' });
      conn.spawnError = appError;
      transport._failConnection(conn, appError, { terminate: false });
      return conn;
    }
    child.on('error', (error) => transport._onChildError(conn, error));
    child.on('exit', (code, signal) => transport._onChildExit(conn, code, signal));
    child.on('close', (code, signal) => transport._onChildExit(conn, code, signal));

    this._startInitialize(conn);
    return conn;
  }

  /**
   * @param {Record<string, any>} conn
   */
  _startInitialize(conn) {
    this._request(
      conn,
      'initialize',
      { clientInfo: { ...CLIENT_INFO } },
      { timeoutMs: this.initializeTimeoutMs },
    )
      .then((result) => {
        if (conn.closed) {
          throw conn.readyError || new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server connection closed during initialize');
        }
        conn.ready = true;
        conn.initializeResult = isObject(result) ? result : null;
        this._writeNotification(conn, 'initialized');
        conn.readyResolve(conn);
        this._scheduleIdleReap(conn);
      })
      .catch((error) => {
        let appError = toAppServerError(error, APP_SERVER_ERROR_CODES.INITIALIZE_FAILED, { phase: 'initialize' });
        if (appError.code === APP_SERVER_ERROR_CODES.REQUEST_TIMEOUT) {
          appError = new AppServerError(
            APP_SERVER_ERROR_CODES.INITIALIZE_TIMEOUT,
            appError.message,
            { phase: 'initialize', method: 'initialize', timeoutMs: this.initializeTimeoutMs },
          );
        }
        conn.spawnError = conn.spawnError || appError;
        if (!conn.closed) {
          this._failConnection(conn, appError, { terminate: true });
        } else {
          conn.readyReject(appError);
        }
      });
  }

  // -------------------------------------------------------------------------
  // Connection I/O and lifecycle
  // -------------------------------------------------------------------------

  /**
   * @param {Record<string, any>} conn
   * @param {unknown} chunk
   */
  _onStdout(conn, chunk) {
    if (!conn || conn.closed) return;
    let text;
    try {
      text = typeof chunk === 'string' ? chunk : conn.decoder.write(/** @type {Buffer} */ (chunk));
    } catch {
      return;
    }
    if (!text) return;
    let working = text;
    let index = working.indexOf('\n');
    while (index >= 0) {
      const rawLine = working.slice(0, index).replace(/\r$/, '');
      working = working.slice(index + 1);
      if (rawLine.length <= MAX_LINE_CHARS && rawLine.trim() !== '') this._handleLine(conn, rawLine);
      index = working.indexOf('\n');
    }
    conn.lineBuffer += working;
    if (conn.lineBuffer.length > MAX_LINE_CHARS) conn.lineBuffer = '';
  }

  /**
   * @param {Record<string, any>} conn
   * @param {unknown} chunk
   */
  _onStderr(conn, chunk) {
    if (!conn) return;
    let text;
    try {
      text = typeof chunk === 'string' ? chunk : conn.stderrDecoder.write(/** @type {Buffer} */ (chunk));
    } catch {
      return;
    }
    if (!text) return;
    if (conn.stderr.length >= MAX_STDERR_CHARS) return;
    conn.stderr += text.slice(0, MAX_STDERR_CHARS - conn.stderr.length);
  }

  /**
   * @param {Record<string, any>} conn
   * @param {string} line
   */
  _handleLine(conn, line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) this._handleMessage(conn, message);
  }

  /**
   * @param {Record<string, any>} conn
   * @param {unknown} message
   */
  _handleMessage(conn, message) {
    if (!isObject(message)) return;
    const hasId = message.id !== undefined && message.id !== null;
    const hasMethod = typeof message.method === 'string' && message.method !== '';
    if (hasMethod && hasId) {
      // Server-initiated request: this transport never approves anything silently.
      this._safeWrite(conn, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not supported: ${message.method}` },
      });
      return;
    }
    if (hasMethod) {
      const params = isObject(message.params) ? message.params : {};
      for (const listener of [...conn.turnListeners]) {
        try {
          listener.onNotification?.(message.method, params, message);
        } catch {
          /* listener errors must never break the reader loop */
        }
      }
      return;
    }
    if (!hasId) return;
    const pending = conn.pending.get(message.id);
    if (!pending) return;
    conn.pending.delete(message.id);
    try {
      pending.cleanup?.();
    } catch {
      /* ignore */
    }
    if (message.error !== undefined && message.error !== null) {
      const rpcError = new AppServerError(
        APP_SERVER_ERROR_CODES.RPC_ERROR,
        String(
          (isObject(message.error) && message.error.message) ||
            message.error ||
            `JSON-RPC error for ${pending.method}`,
        ),
        {
          method: pending.method,
          rpcCode: isObject(message.error) ? message.error.code ?? null : null,
          data: isObject(message.error) ? message.error.data ?? null : null,
        },
      );
      pending.reject(rpcError);
    } else {
      pending.resolve(message.result === undefined ? null : message.result);
    }
  }

  /**
   * @param {Record<string, any>} conn
   * @param {string} payload
   */
  _writeRaw(conn, payload) {
    if (!conn || conn.closed) {
      throw new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server connection is closed');
    }
    const stdin = conn.child && conn.child.stdin;
    if (!stdin || typeof stdin.write !== 'function') {
      throw new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server stdin is not writable');
    }
    try {
      stdin.write(payload);
    } catch (error) {
      throw new AppServerError(
        APP_SERVER_ERROR_CODES.CONNECTION_CLOSED,
        `failed to write to app-server stdin: ${(error && error.message) || error}`,
      );
    }
  }

  /**
   * @param {Record<string, any>} conn
   * @param {Record<string, any>} payload
   */
  _writeLine(conn, payload) {
    this._writeRaw(conn, `${JSON.stringify(payload)}\n`);
  }

  /**
   * @param {Record<string, any>} conn
   * @param {string} method
   * @param {Record<string, any>} [params]
   */
  _writeNotification(conn, method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this._writeLine(conn, payload);
  }

  /**
   * @param {Record<string, any>} conn
   * @param {Record<string, any>} payload
   */
  _safeWrite(conn, payload) {
    try {
      this._writeLine(conn, payload);
    } catch {
      /* best-effort reply for server-initiated requests */
    }
  }

  /**
   * Send one JSON-RPC request and await its response (or timeout / cancellation).
   *
   * @param {Record<string, any>} conn
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ timeoutMs?: number, signal?: any, onSent?: Function }} [options]
   * @returns {Promise<any>}
   */
  _request(conn, method, params = {}, options = {}) {
    if (!conn || conn.closed) {
      return Promise.reject(
        new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, `app-server connection is closed (${method})`, {
          method,
        }),
      );
    }
    const signal = normalizeCancelSignal(options.signal);
    if (signal && signal.aborted) {
      return Promise.reject(
        new AppServerError(APP_SERVER_ERROR_CODES.CANCELLED, cancelReasonText(signal, 'cancelled'), { method }),
      );
    }
    const timeoutMs = positiveMs(options.timeoutMs, this.requestTimeoutMs);
    const id = (conn.nextId += 1);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
          onAbort = null;
        }
      };
      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const pending = {
        id,
        method,
        resolve: settleResolve,
        reject: settleReject,
        cleanup,
      };
      // Register before writing so a synchronous mock/process response is seen.
      conn.pending.set(id, pending);
      timer = setTimeout(() => {
        if (conn.pending.get(id) === pending) conn.pending.delete(id);
        pending.reject(
          new AppServerError(
            APP_SERVER_ERROR_CODES.REQUEST_TIMEOUT,
            `JSON-RPC ${method} timed out after ${timeoutMs}ms`,
            { method, timeoutMs },
          ),
        );
      }, Math.max(1, timeoutMs));
      if (signal) {
        onAbort = () => {
          if (conn.pending.get(id) === pending) conn.pending.delete(id);
          pending.reject(
            new AppServerError(APP_SERVER_ERROR_CODES.CANCELLED, cancelReasonText(signal, 'cancelled'), { method }),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        this._writeLine(conn, {
          jsonrpc: '2.0',
          id,
          method,
          params: isObject(params) ? params : {},
        });
        if (typeof options.onSent === 'function') {
          try {
            options.onSent();
          } catch {
            /* callbacks must never break the RPC */
          }
        }
      } catch (error) {
        if (conn.pending.get(id) === pending) conn.pending.delete(id);
        pending.reject(toAppServerError(error, APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, { method }));
      }
    });
  }

  /**
   * @param {Record<string, any>} conn
   * @param {unknown} error
   */
  _onChildError(conn, error) {
    const appError = toAppServerError(error, APP_SERVER_ERROR_CODES.SPAWN_FAILED, {
      phase: conn.ready ? 'runtime' : 'spawn',
    });
    conn.spawnError = conn.spawnError || appError;
    this._failConnection(conn, appError, { terminate: !conn.exited });
  }

  /**
   * @param {Record<string, any>} conn
   * @param {unknown} code
   * @param {unknown} signal
   */
  _onChildExit(conn, code, signal) {
    const numeric = Number(code);
    if (code !== null && code !== undefined && Number.isFinite(numeric)) conn.exitCode = numeric;
    if (signal) conn.exitSignal = String(signal);
    if (conn.exited) return;
    conn.exited = true;
    if (conn.forceKillTimer) {
      clearTimeout(conn.forceKillTimer);
      conn.forceKillTimer = null;
    }
    if (conn.closed) return;
    const exitError = new AppServerError(
      APP_SERVER_ERROR_CODES.CONNECTION_CLOSED,
      `app-server exited (code=${conn.exitCode === null ? 'null' : conn.exitCode}, signal=${conn.exitSignal || 'null'})`,
      {
        exitCode: conn.exitCode,
        signal: conn.exitSignal,
        phase: conn.ready ? 'runtime' : 'initialize',
      },
    );
    conn.spawnError = conn.spawnError || exitError;
    this._failConnection(conn, exitError, { terminate: false });
  }

  /**
   * @param {Record<string, any>} conn
   * @param {AppServerError} error
   * @param {{ terminate?: boolean }} [options]
   */
  _failConnection(conn, error, options = {}) {
    if (!conn) return;
    if (conn.closed) {
      conn.readyReject(error);
      return;
    }
    conn.closed = true;
    conn.failed = true;
    conn.ready = false;
    conn.readyError = conn.readyError || error;
    conn.spawnError = conn.spawnError || error;
    this._clearIdleTimer(conn);
    if (this._connections.get(conn.key) === conn) this._connections.delete(conn.key);
    conn.readyReject(error);
    const pendingEntries = [...conn.pending.values()];
    conn.pending.clear();
    for (const pending of pendingEntries) {
      try {
        pending.cleanup?.();
      } catch {
        /* ignore */
      }
      try {
        pending.reject(error);
      } catch {
        /* ignore */
      }
    }
    const listeners = [...conn.turnListeners];
    conn.turnListeners.clear();
    for (const listener of listeners) {
      try {
        listener.onDisconnect?.(error);
      } catch {
        /* ignore */
      }
    }
    if (options.terminate !== false && !conn.exited) this._stopConnectionProcess(conn);
  }

  /**
   * @param {Record<string, any>} conn
   */
  _stopConnectionProcess(conn) {
    if (!conn || conn.exited) return;
    try {
      if (conn.child && conn.child.stdin && typeof conn.child.stdin.end === 'function') conn.child.stdin.end();
    } catch {
      /* ignore */
    }
    this._signalChildStop(conn, { force: false });
    if (conn.forceKillTimer) return;
    const timer = setTimeout(() => {
      conn.forceKillTimer = null;
      if (conn.exited) return;
      this._signalChildStop(conn, { force: true });
    }, CLOSE_GRACE_MS);
    timer.unref?.();
    conn.forceKillTimer = timer;
  }

  /**
   * Graceful `child.kill` first; `killTree` is the escalation / tree-kill fallback.
   *
   * @param {Record<string, any>} conn
   * @param {{ force?: boolean }} [options]
   */
  _signalChildStop(conn, options = {}) {
    const force = options.force === true;
    if (force) {
      if (typeof this.killTree === 'function' && conn.pid) {
        try {
          const outcome = this.killTree(conn.pid, {
            force: true,
            signal: 'SIGKILL',
            reason: 'app-server-close',
            pid: conn.pid,
          });
          if (outcome && typeof outcome.then === 'function') outcome.catch(() => {});
          return;
        } catch {
          /* fall through to child.kill */
        }
      }
      try {
        if (conn.child && typeof conn.child.kill === 'function') conn.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      return;
    }
    let gracefulAttempted = false;
    if (conn.child && typeof conn.child.kill === 'function') {
      try {
        conn.child.kill('SIGTERM');
        gracefulAttempted = true;
      } catch {
        gracefulAttempted = false;
      }
    }
    if (!gracefulAttempted && typeof this.killTree === 'function' && conn.pid) {
      try {
        const outcome = this.killTree(conn.pid, {
          force: false,
          signal: 'SIGTERM',
          reason: 'app-server-close',
          pid: conn.pid,
        });
        if (outcome && typeof outcome.then === 'function') outcome.catch(() => {});
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * @param {Record<string, any>} conn
   * @param {number} ms
   * @returns {Promise<boolean>}
   */
  _waitForChildExit(conn, ms) {
    if (!conn || !conn.child || conn.exited) return Promise.resolve(true);
    const child = conn.child;
    if (typeof child.once !== 'function' && typeof child.on !== 'function') return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          if (typeof child.removeListener === 'function') {
            child.removeListener('exit', onExit);
            child.removeListener('close', onExit);
          } else if (typeof child.off === 'function') {
            child.off('exit', onExit);
            child.off('close', onExit);
          }
        } catch {
          /* ignore */
        }
      };
      const onExit = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(true);
      };
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      }, Math.max(1, ms));
      try {
        if (typeof child.once === 'function') {
          child.once('exit', onExit);
          child.once('close', onExit);
        } else {
          child.on('exit', onExit);
          child.on('close', onExit);
        }
      } catch {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
        return;
      }
      if (conn.exited) onExit();
    });
  }

  /**
   * @param {Record<string, any>} conn
   */
  _clearIdleTimer(conn) {
    if (conn && conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
  }

  /**
   * @param {Record<string, any>} conn
   */
  _scheduleIdleReap(conn) {
    this._clearIdleTimer(conn);
    if (!conn || conn.closed || this._closed || this.idleTtlMs <= 0) return;
    if (conn.busy || conn.activeTurn || conn.turnListeners.size > 0) return;
    const timer = setTimeout(() => {
      conn.idleTimer = null;
      if (this._closed || conn.closed) return;
      if (conn.busy || conn.activeTurn || conn.turnListeners.size > 0) return;
      this._evictConnection(conn, 'idle-ttl');
    }, this.idleTtlMs);
    timer.unref?.();
    conn.idleTimer = timer;
  }

  /**
   * @param {Record<string, any>} conn
   * @param {string} reason
   */
  _evictConnection(conn, reason) {
    if (!conn) return;
    this._clearIdleTimer(conn);
    if (this._connections.get(conn.key) === conn) this._connections.delete(conn.key);
    const error = new AppServerError(
      APP_SERVER_ERROR_CODES.CONNECTION_CLOSED,
      `app-server connection closed (${reason})`,
      { reason },
    );
    if (!conn.closed) this._failConnection(conn, error, { terminate: false });
    this._stopConnectionProcess(conn);
  }

  /**
   * @param {Record<string, any>} conn
   * @returns {Promise<void>}
   */
  async _closeOneConnection(conn) {
    if (!conn) return;
    this._clearIdleTimer(conn);
    if (conn.forceKillTimer) {
      clearTimeout(conn.forceKillTimer);
      conn.forceKillTimer = null;
    }
    if (!conn.closed) {
      const error = new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server transport closed');
      this._failConnection(conn, error, { terminate: false });
    }
    if (!conn.child || conn.exited) return;
    try {
      if (conn.child.stdin && typeof conn.child.stdin.end === 'function') conn.child.stdin.end();
    } catch {
      /* ignore */
    }
    this._signalChildStop(conn, { force: false });
    let exited = await this._waitForChildExit(conn, CLOSE_GRACE_MS);
    if (!exited && !conn.exited) {
      this._signalChildStop(conn, { force: true });
      exited = await this._waitForChildExit(conn, CLOSE_FORCE_WAIT_MS);
    }
  }

  // -------------------------------------------------------------------------
  // Turn slot serialization (one active turn per persistent connection)
  // -------------------------------------------------------------------------

  /**
   * @param {Promise<unknown>} promise
   * @param {number} deadline
   * @param {any} signal
   * @returns {Promise<unknown>}
   */
  _awaitWithDeadline(promise, deadline, signal) {
    if (signal && signal.aborted) {
      return Promise.reject(
        new AppServerError(APP_SERVER_ERROR_CODES.CANCELLED, cancelReasonText(signal, 'cancelled')),
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new AppServerError(APP_SERVER_ERROR_CODES.TURN_TIMEOUT, 'app-server turn timed out'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
        }
      };
      const succeed = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      timer = setTimeout(() => {
        fail(new AppServerError(APP_SERVER_ERROR_CODES.TURN_TIMEOUT, 'app-server turn timed out waiting for connection'));
      }, Math.max(1, remaining));
      if (signal) {
        onAbort = () => {
          fail(new AppServerError(APP_SERVER_ERROR_CODES.CANCELLED, cancelReasonText(signal, 'cancelled')));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve(promise).then(succeed, fail);
    });
  }

  /**
   * @param {Record<string, any>} conn
   * @param {number} deadline
   * @param {any} signal
   * @returns {Promise<() => void>}
   */
  async _acquireTurnSlot(conn, deadline, signal) {
    const previous = conn.turnChain || Promise.resolve();
    let releaseChain = () => {};
    const current = new Promise((resolve) => {
      releaseChain = resolve;
    });
    conn.turnChain = previous.then(() => current, () => current);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      conn.busy = false;
      conn.lastUsedAt = Date.now();
      try {
        releaseChain();
      } catch {
        /* ignore */
      }
      this._scheduleIdleReap(conn);
    };
    try {
      await this._awaitWithDeadline(previous.catch(() => {}), deadline, signal);
    } catch (error) {
      try {
        releaseChain();
      } catch {
        /* ignore */
      }
      throw error;
    }
    if (conn.closed) {
      try {
        releaseChain();
      } catch {
        /* ignore */
      }
      throw conn.readyError || new AppServerError(APP_SERVER_ERROR_CODES.CONNECTION_CLOSED, 'app-server connection closed');
    }
    if (signal && signal.aborted) {
      releaseOnce();
      throw new AppServerError(APP_SERVER_ERROR_CODES.CANCELLED, cancelReasonText(signal, 'cancelled'));
    }
    conn.busy = true;
    conn.lastUsedAt = Date.now();
    this._clearIdleTimer(conn);
    return releaseOnce;
  }

  /**
   * @param {unknown} cwd
   * @param {string} threadId
   * @param {string} turnId
   * @returns {Record<string, any> | null}
   */
  _resolveActiveTurnConnection(cwd, threadId, turnId) {
    if (threadId === '' || turnId === '') return null;
    let conn = null;
    if (typeof cwd === 'string' && cwd.trim() !== '') {
      const info = normalizeCwd(cwd);
      const candidate = this._connections.get(info.key);
      if (candidate && !candidate.closed && candidate.ready) conn = candidate;
    }
    if (!conn) {
      for (const candidate of this._connections.values()) {
        if (!candidate || candidate.closed || !candidate.ready) continue;
        const active = candidate.activeTurn;
        if (active && active.threadId === threadId && active.turnId === turnId) {
          conn = candidate;
          break;
        }
      }
    }
    if (!conn) return null;
    const active = conn.activeTurn;
    if (!active) return null;
    if (active.threadId && active.threadId !== threadId) return null;
    if (active.turnId && active.turnId !== turnId) return null;
    return conn;
  }
}

export default AppServerTransport;
