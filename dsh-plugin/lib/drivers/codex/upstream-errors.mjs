/**
 * `upstream-errors.mjs` — Codex upstream failure classification and turn-retry
 * policy (P1-C).
 *
 * Zero external dependencies. Two frozen rules drive this module:
 *   - `RATE_LIMITED` / HTTP 429 is never retried (retrying burns the shared
 *     subscription quota and never succeeds).
 *   - `UPSTREAM_ERROR` (502/503/504/529) is retried exactly once, and only when
 *     the failed attempt produced no user-visible output at all. A half-stream
 *     interruption (`hasOutput === true`) is never replayed: replaying would
 *     duplicate already-delivered text and corrupt usage attribution.
 */

export const RATE_LIMITED = 'RATE_LIMITED';
export const UPSTREAM_ERROR = 'UPSTREAM_ERROR';

/** Definitive (non-retryable, non-rate-limit) HTTP statuses. */
const DEFINITIVE_STATUS_CODES = new Set([400, 401, 403, 404, 405, 406, 413, 422]);
/** Transient upstream statuses classified as `UPSTREAM_ERROR`. */
const UPSTREAM_STATUS_CODES = new Set([502, 503, 504, 529]);

const DEFINITIVE_PATTERNS = [
  /invalid[_\s-]?api[_\s-]?key/i,
  /incorrect[_\s-]?api[_\s-]?key/i,
  /missing[_\s-]?api[_\s-]?key/i,
  /authentication[_\s-]?error/i,
  /unauthori[sz]ed/i,
  /permission[_\s-]?denied/i,
  /insufficient[_\s-]?permissions?/i,
  /account[_\s-]?(?:deactivated|disabled|suspended)/i,
  /(?:model|deployment)[_\s-]?not[_\s-]?found/i,
  /(?:no|unknown)[_\s-]?such[_\s-]?model/i,
  /invalid[_\s-]?model/i,
  /unsupported[_\s-]?model/i,
  /does[_\s-]?not[_\s-]?(?:exist|have access)/i,
  /context[_\s-]?length[_\s-]?(?:exceeded|error)/i,
  /maximum[_\s-]?context[_\s-]?length/i,
  /context[_\s-]?window[_\s-]?(?:exceeded|too[_\s-]?small)/i,
  /prompt[_\s-]?is[_\s-]?too[_\s-]?long/i,
  /invalid[_\s-]?request[_\s-]?error/i,
  /missing[_\s-]?required[_\s-]?parameter/i,
  /unsupported[_\s-]?(?:parameter|value)/i,
  /invalid[_\s-]?(?:argument|value|schema|parameters?)/i,
  /schema[_\s-]?validation[_\s-]?(?:error|failed)/i,
];

const RATE_LIMIT_PATTERNS = [
  /usage[_\s-]?limit[_\s-]?(?:reached|exceeded|exhausted|hit)/i,
  /(?:reached|hit|exceeded)[_\s-]?(?:the[_\s-]?)?(?:usage|rate)[_\s-]?limit/i,
  /rate[_\s-]?limit(?:ed|_exceeded|exceeded|ing)?/i,
  /too[_\s-]?many[_\s-]?requests/i,
  /quota[_\s-]?(?:exceeded|exhausted|reached)/i,
  /insufficient[_\s-]?quota/i,
  /resource[_\s-]?exhausted/i,
];

const UPSTREAM_PATTERNS = [
  /bad[_\s-]?gateway/i,
  /service[_\s-]?unavailable/i,
  /gateway[_\s-]?timeout/i,
  /upstream[_\s-]?(?:error|failure|timeout|unavailable)/i,
  /internal[_\s-]?server[_\s-]?error/i,
  /temporarily[_\s-]?unavailable/i,
  /server[_\s-]?(?:overloaded|busy)/i,
  /\boverloaded\b/i,
  /socket[_\s-]?hang[_\s-]?up/i,
  /\b(?:ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETRESET|ENETUNREACH|EHOSTUNREACH)\b/i,
  /timed?[_\s-]?out/i,
];

/** Words that turn a bare three-digit number into a measurement, not a status. */
const UNIT_WORDS = new Set([
  'byte', 'bytes', 'b', 'bit', 'bits',
  'char', 'chars', 'character', 'characters',
  'token', 'tokens', 'row', 'rows', 'line', 'lines', 'item', 'items', 'file', 'files',
  'ms', 'msec', 'msecs', 'millisecond', 'milliseconds',
  's', 'sec', 'secs', 'second', 'seconds',
  'm', 'min', 'mins', 'minute', 'minutes',
  'h', 'hr', 'hrs', 'hour', 'hours',
  'kb', 'mb', 'gb', 'tb', 'kib', 'mib', 'gib',
  '%', 'pct', 'percent',
]);

/**
 * Flatten any error-ish value into searchable text.
 *
 * @param {unknown} input
 * @returns {string}
 */
function toErrorText(input) {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return input;
  if (input instanceof Error) return `${input.name || 'Error'}: ${input.message || ''}`;
  if (typeof input === 'object') {
    const record = /** @type {Record<string, unknown>} */ (input);
    const parts = [];
    for (const key of ['message', 'error', 'stderr', 'stdout', 'detail', 'reason', 'body']) {
      const value = record[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string') parts.push(value);
      else if (value instanceof Error) parts.push(value.message);
    }
    if (parts.length > 0) return parts.join('\n');
    try {
      return JSON.stringify(input);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

/**
 * @param {unknown} rawInput
 * @returns {{ text: string, statusCode: number }}
 */
function normaliseInput(rawInput) {
  let statusCode = 0;
  let source = rawInput;

  if (rawInput && typeof rawInput === 'object' && !(rawInput instanceof Error)) {
    const record = /** @type {Record<string, unknown>} */ (rawInput);
    const explicit = Number(record.statusCode ?? record.status ?? record.httpStatus);
    if (Number.isFinite(explicit) && explicit > 0) statusCode = Math.trunc(explicit);
    source = record.error ?? record.input ?? rawInput;
    if (record.message && typeof record.message === 'string') source = record;
    else if (source && typeof source === 'object' && !(source instanceof Error)) {
      const nested = Number(/** @type {Record<string, unknown>} */ (source).statusCode);
      if (Number.isFinite(nested) && nested > 0) statusCode = Math.trunc(nested);
    }
  }

  return { text: toErrorText(source), statusCode };
}

/**
 * @param {string} text
 * @param {number} endIndex
 * @returns {boolean}
 */
function hasUnitSuffix(text, endIndex) {
  const match = /^\s*([a-zA-Z%]{1,12})/.exec(text.slice(endIndex, endIndex + 20));
  if (!match) return false;
  const word = match[1].toLowerCase();
  return UNIT_WORDS.has(word) || UNIT_WORDS.has(word.replace(/s$/, ''));
}

/**
 * Collect three-digit HTTP-ish status codes that are NOT part of a measurement
 * such as `429 bytes`, `503ms` or `502 tokens`.
 *
 * @param {string} text
 * @returns {number[]}
 */
function extractStandaloneStatusCodes(text) {
  const codes = [];
  const re = /(?<![\w.])([1-5]\d{2})(?![\w])/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (hasUnitSuffix(text, match.index + match[0].length)) continue;
    codes.push(Number(match[0]));
  }
  return codes;
}

/**
 * Classify a Codex upstream failure.
 *
 * Order (frozen): definitive auth/model/context failure -> `''`; rate limited ->
 * `RATE_LIMITED`; transient upstream -> `UPSTREAM_ERROR`; otherwise `''`.
 *
 * @param {unknown} input Raw error, error message, or `{ message, statusCode, stderr, ... }`.
 * @returns {'' | 'RATE_LIMITED' | 'UPSTREAM_ERROR'}
 */
export function classifyCodexUpstreamError(input) {
  const { text, statusCode } = normaliseInput(input);

  const codes = new Set();
  if (statusCode > 0) codes.add(statusCode);
  for (const code of extractStandaloneStatusCodes(text)) codes.add(code);

  // 1) Definitive failures are never retried and never rate-limited.
  if (DEFINITIVE_STATUS_CODES.has(statusCode)) return '';
  if (DEFINITIVE_PATTERNS.some((pattern) => pattern.test(text))) return '';
  for (const code of codes) {
    if (DEFINITIVE_STATUS_CODES.has(code)) return '';
  }

  // 2) Rate limiting (429 / quota exhaustion).
  if (statusCode === 429) return RATE_LIMITED;
  if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(text))) return RATE_LIMITED;
  if (codes.has(429)) return RATE_LIMITED;

  // 3) Transient upstream failures.
  if (UPSTREAM_STATUS_CODES.has(statusCode)) return UPSTREAM_ERROR;
  if (UPSTREAM_PATTERNS.some((pattern) => pattern.test(text))) return UPSTREAM_ERROR;
  for (const code of codes) {
    if (UPSTREAM_STATUS_CODES.has(code)) return UPSTREAM_ERROR;
  }

  return '';
}

/**
 * Decide whether a failed Codex turn may be retried once.
 *
 * Frozen matrix:
 *   - `RATE_LIMITED` / 429                     -> never
 *   - `UPSTREAM_ERROR` + no output + first try -> retry exactly once
 *   - half-stream interruption (`hasOutput`)   -> never
 *   - anything else                            -> never
 *
 * @param {{ errorCode?: string, hasOutput?: boolean, attempt?: number }} [input]
 * @returns {boolean}
 */
export function shouldRetryCodexTurn({ errorCode, hasOutput, attempt } = {}) {
  if (errorCode !== UPSTREAM_ERROR) return false;
  if (hasOutput !== false) return false;
  if (!Number.isInteger(attempt) || attempt !== 0) return false;
  return true;
}
