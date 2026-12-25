/**
 * dialogue-search.mjs -- bounded, literal-only library search over archived
 * dialogues (Wave 1 / chunk 1C).
 *
 * Frozen contract:
 *
 *   1. **Backend abstraction.** `SearchBackend` is a factory contract, not a
 *      class hierarchy: `createSearchBackend({ kind })` picks an implementation
 *      and returns `{ kind, version, capabilities, search(request) }`. The first
 *      implementation is `FileScanBackend` (`createFileScanBackend`). A future
 *      SQLite FTS5 backend plugs in by registering the same shape; nothing in
 *      this module assumes a filesystem, and every dependency (`reader`,
 *      `archiveRoot`, `index`/`entries`, `policyContext`) is injected.
 *
 *   2. **Authorization precedes everything.** Candidates are filtered through
 *      `dialogue-workspace-policy.mjs#isSessionAllowed` *before* a title is read,
 *      before a counter is incremented and before any file is opened. A refused
 *      session can therefore leak neither a hit, a count, nor a title: denied
 *      sessions are not even counted in the response.
 *
 *   3. **No regex, ever.** Matching is a case-insensitive literal scan
 *      (`indexOf` on a folded copy, with a slice-compare fallback when Unicode
 *      case folding changes length). A query such as `(a+)+$` is eight literal
 *      characters; there is no pattern compiler and no backtracking, so ReDoS is
 *      structurally impossible rather than merely mitigated.
 *
 *   4. **No native source is ever touched.** Only the exported artefacts
 *      `dialogue.md` + `manifest.json` are read; JSONL parsing, zstd decoding
 *      and lazy export are all out of scope and never imported. The single
 *      non-builtin import is the workspace policy.
 *
 *   5. **Every boundary is hard.** Caller values are clamped (or rejected) into
 *      `SEARCH_LIMITS`: query 2..256 chars, `limit` 10/30, `maxHitsPerSession`
 *      2/3, `snippetChars` 240/400, `maxCandidates` 100/200, `maxBytesPerFile`
 *      1 MiB/2 MiB, `maxTotalBytes` 16 MiB/32 MiB, `timeoutMs` 1500/3000,
 *      `maxResponseBytes` 8 KiB/16 KiB, `concurrency` 2/4.
 *
 *   6. **Zero-conversion hits.** Each `hits[]` element is shaped exactly like a
 *      `dsh_quote_session` call: `{ provider, sessionId, title, turnStart,
 *      turnEnd, snippet, matchedIn, lastTurnAt }`. Machine-local paths are never
 *      copied into a result -- not even a file name.
 *
 * The module is dependency free (Node 20+ builtins only) and side-effect free:
 * it opens files read-only and writes nothing.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

import { isSessionAllowed, normalizeWorkspacePath } from './dialogue-workspace-policy.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Identifier of the only backend implemented in this wave. */
export const SEARCH_BACKEND_KIND = 'file-scan';

/** All backend kinds this build can construct. */
export const SEARCH_BACKENDS = Object.freeze(['file-scan']);

/** Backend contract version (`capabilities` may grow, never shrink). */
export const SEARCH_BACKEND_VERSION = 1;

/** Stable stop reasons. `null` means "the scan simply finished". */
export const SEARCH_STOP_REASONS = Object.freeze([
  'LIMIT_REACHED',
  'CANDIDATE_BUDGET',
  'TOTAL_BYTES_BUDGET',
  'TIMEOUT',
  'RESPONSE_BYTES_BUDGET',
]);

/** Stable machine-readable error codes. */
export const SEARCH_ERROR_CODES = Object.freeze({
  INVALID_QUERY: 'INVALID_QUERY',
  INVALID_CURSOR: 'INVALID_CURSOR',
  INVALID_TIME_RANGE: 'INVALID_TIME_RANGE',
  INVALID_ARCHIVE_ROOT: 'INVALID_ARCHIVE_ROOT',
  INVALID_TARGET: 'INVALID_TARGET',
  BACKEND_UNAVAILABLE: 'BACKEND_UNAVAILABLE',
});

/** Archived conversation file names (owned by the exporter). */
export const DIALOGUE_FILE_NAME = 'dialogue.md';
export const MANIFEST_FILE_NAME = 'manifest.json';

/** Query bounds, in characters. */
export const QUERY_MIN_CHARS = 2;
export const QUERY_MAX_CHARS = 256;

/** Largest manifest prefix that will ever be read. */
export const MANIFEST_READ_MAX_BYTES = 512 * 1024;

/**
 * Frozen hard boundaries. `defaultValue` applies when a caller omits the field;
 * `min`/`max` clamp whatever the caller passes.
 */
export const SEARCH_LIMITS = Object.freeze({
  query: Object.freeze({ minChars: QUERY_MIN_CHARS, maxChars: QUERY_MAX_CHARS }),
  limit: Object.freeze({ defaultValue: 10, min: 1, max: 30 }),
  maxHitsPerSession: Object.freeze({ defaultValue: 2, min: 1, max: 3 }),
  snippetChars: Object.freeze({ defaultValue: 240, min: 40, max: 400 }),
  maxCandidates: Object.freeze({ defaultValue: 100, min: 1, max: 200 }),
  maxBytesPerFile: Object.freeze({ defaultValue: 1024 * 1024, min: 512, max: 2 * 1024 * 1024 }),
  maxTotalBytes: Object.freeze({ defaultValue: 16 * 1024 * 1024, min: 1024, max: 32 * 1024 * 1024 }),
  timeoutMs: Object.freeze({ defaultValue: 1_500, min: 1, max: 3_000 }),
  maxResponseBytes: Object.freeze({ defaultValue: 8 * 1024, min: 512, max: 16 * 1024 }),
  concurrency: Object.freeze({ defaultValue: 2, min: 1, max: 4 }),
});

/** Cursor format version. */
const CURSOR_VERSION = 'v1';

/** Mirrors `dialogue-exporter.mjs` path-segment sanitation. */
const MAX_SESSION_SEGMENT_LENGTH = 120;
const UNKNOWN_SESSION_SEGMENT = 'unknown-session';
const UNKNOWN_PROVIDER_SEGMENT = 'unknown';

// ---------------------------------------------------------------------------
// Tiny coercion helpers (no external dependency)
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {string}
 */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
/**
 * Normalize an entry's multi-root list, merging the legacy primary root.
 *
 * @param {unknown} rootsValue
 * @param {unknown} primaryValue
 * @returns {string[]}
 */
function normalizeEntryWorkspaceRoots(rootsValue, primaryValue) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  /** @param {unknown} value */
  const push = (value) => {
    const text = asText(value).trim();
    if (text === '') return;
    const key = normalizeWorkspacePath(text) || text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  if (Array.isArray(rootsValue)) {
    for (const root of rootsValue) push(root);
  }
  push(primaryValue);
  return out;
}

function toTimeMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function toPositiveInt(value, fallback) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  const truncated = Math.trunc(number);
  return truncated > 0 ? truncated : fallback;
}

/**
 * Clamp a caller-supplied integer into `[min, max]`.
 *
 * @param {unknown} value
 * @param {{ defaultValue: number, min: number, max: number }} bounds
 * @returns {number}
 */
function clampInt(value, bounds) {
  const raw = typeof value === 'number' ? value : Number(value);
  if (value == null || value === '' || !Number.isFinite(raw)) return bounds.defaultValue;
  const truncated = Math.trunc(raw);
  if (truncated < bounds.min) return bounds.min;
  if (truncated > bounds.max) return bounds.max;
  return truncated;
}

// ---------------------------------------------------------------------------
// Query validation -- literal only, no pattern compiler
// ---------------------------------------------------------------------------

/**
 * Validate and normalize a search query.
 *
 * @param {unknown} value
 * @returns {{ ok: true, query: string, needleLower: string, needleLength: number } | { ok: false, code: string, error: string, query: string }}
 */
export function normalizeSearchQuery(value) {
  const raw = asText(value);
  const query = raw.trim();
  if (query.length < QUERY_MIN_CHARS) {
    return {
      ok: false,
      code: SEARCH_ERROR_CODES.INVALID_QUERY,
      error: `query must be at least ${QUERY_MIN_CHARS} characters after trimming (got ${query.length})`,
      query,
    };
  }
  if (query.length > QUERY_MAX_CHARS) {
    return {
      ok: false,
      code: SEARCH_ERROR_CODES.INVALID_QUERY,
      error: `query must be at most ${QUERY_MAX_CHARS} characters (got ${query.length})`,
      query,
    };
  }
  return { ok: true, query, needleLower: query.toLowerCase(), needleLength: query.length };
}

/**
 * Throwing variant of {@link normalizeSearchQuery}.
 *
 * @param {unknown} value
 * @returns {{ ok: true, query: string, needleLower: string, needleLength: number }}
 */
export function assertSearchQuery(value) {
  const result = normalizeSearchQuery(value);
  if (result.ok !== true) {
    const error = /** @type {any} */ (new RangeError(result.error));
    error.code = SEARCH_ERROR_CODES.INVALID_QUERY;
    error.query = result.query;
    throw error;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Bound resolution
// ---------------------------------------------------------------------------

/**
 * Resolve every numeric boundary for one request (clamped, never trusted).
 *
 * @param {Record<string, unknown>} [request]
 * @returns {Readonly<{ limit: number, maxHitsPerSession: number, snippetChars: number, maxCandidates: number, maxBytesPerFile: number, maxTotalBytes: number, timeoutMs: number, maxResponseBytes: number, concurrency: number }>}
 */
export function resolveSearchLimits(request = {}) {
  const req = request && typeof request === 'object' ? request : {};
  return Object.freeze({
    limit: clampInt(req.limit, SEARCH_LIMITS.limit),
    maxHitsPerSession: clampInt(req.maxHitsPerSession, SEARCH_LIMITS.maxHitsPerSession),
    snippetChars: clampInt(req.snippetChars, SEARCH_LIMITS.snippetChars),
    maxCandidates: clampInt(req.maxCandidates, SEARCH_LIMITS.maxCandidates),
    maxBytesPerFile: clampInt(req.maxBytesPerFile, SEARCH_LIMITS.maxBytesPerFile),
    maxTotalBytes: clampInt(req.maxTotalBytes, SEARCH_LIMITS.maxTotalBytes),
    timeoutMs: clampInt(req.timeoutMs, SEARCH_LIMITS.timeoutMs),
    maxResponseBytes: clampInt(req.maxResponseBytes, SEARCH_LIMITS.maxResponseBytes),
    concurrency: clampInt(req.concurrency, SEARCH_LIMITS.concurrency),
  });
}

// ---------------------------------------------------------------------------
// Path segments -- mirror the exporter so archives resolve identically
// ---------------------------------------------------------------------------

/**
 * @param {unknown} provider
 * @returns {string}
 */
function sanitizeProviderSegment(provider) {
  const raw = asText(provider).trim().toLowerCase();
  const out = raw.replace(/[^a-z0-9_-]+/g, '_').replace(/_+/g, '_').slice(0, 32);
  return out === '' ? UNKNOWN_PROVIDER_SEGMENT : out;
}

/**
 * @param {unknown} sessionId
 * @returns {string}
 */
function sanitizeSessionSegment(sessionId) {
  const raw = asText(sessionId).trim();
  let out = raw.replace(/[^A-Za-z0-9._-]+/g, '_');
  out = out.replace(/\.{2,}/g, '_');
  out = out.replace(/^\.+/, '');
  out = out.replace(/_+/g, '_');
  out = out.replace(/[._-]+$/, '');
  if (out.length > MAX_SESSION_SEGMENT_LENGTH) out = out.slice(0, MAX_SESSION_SEGMENT_LENGTH);
  out = out.replace(/\.{2,}/g, '_').replace(/[._-]+$/, '');
  return out === '' ? UNKNOWN_SESSION_SEGMENT : out;
}

/**
 * Compute a session directory and prove it stays inside `archiveRoot`.
 * Returns `null` when the joined path could escape the archive.
 *
 * @param {string} archiveRoot
 * @param {unknown} provider
 * @param {unknown} sessionId
 * @returns {string | null}
 */
function resolveSessionDir(archiveRoot, provider, sessionId) {
  const root = path.resolve(archiveRoot);
  const providerSegment = sanitizeProviderSegment(provider);
  const sessionSegment = sanitizeSessionSegment(sessionId);
  if (providerSegment === '' || sessionSegment === '') return null;
  const directory = path.join(root, providerSegment, sessionSegment);
  const relative = path.relative(root, directory);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return directory;
}

// ---------------------------------------------------------------------------
// Entry normalization -- accepts a whole index, an entries array or a map
// ---------------------------------------------------------------------------

/**
 * Flatten an index document / entries array / keyed entry map into a list of
 * normalized `IndexEntry`-shaped rows, de-duplicated by `provider:sessionId`
 * (first occurrence wins).
 *
 * @param {unknown} source
 * @returns {Array<{ key: string, provider: string, sessionId: string, title: string, workspaceRoot: string | null, workspaceRoots: string[], metadataComplete?: boolean, status: string, searchable: boolean, lastTurnAt: string | null, lastTurnAtMs: number | null, indexedAt: string | null, indexedAtMs: number | null, turnCount: number }>}
 */
export function normalizeSearchEntries(source) {
  /** @type {Array<Record<string, unknown>>} */
  const raw = [];

  if (Array.isArray(source)) {
    raw.push(...source);
  } else if (source && typeof source === 'object') {
    const doc = /** @type {Record<string, unknown>} */ (source);
    const entries = doc.entries;
    if (Array.isArray(entries)) {
      raw.push(...entries);
    } else if (entries && typeof entries === 'object') {
      for (const [key, value] of Object.entries(entries)) {
        if (!value || typeof value !== 'object') continue;
        const row = /** @type {Record<string, unknown>} */ ({ ...(/** @type {Record<string, unknown>} */ (value)) });
        const separator = key.indexOf(':');
        if (row.provider == null && separator > 0) row.provider = key.slice(0, separator);
        if (row.sessionId == null && separator > 0) row.sessionId = key.slice(separator + 1);
        raw.push(row);
      }
    }
  }

  const seen = new Set();
  /** @type {ReturnType<typeof normalizeSearchEntries>} */
  const out = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const provider = asText(item.provider).trim();
    const sessionId = asText(item.sessionId).trim();
    if (provider === '' || sessionId === '') continue;
    const key = `${provider}:${sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const status = asText(item.status).trim().toLowerCase() || 'degraded';
    const lastTurnAt = asText(item.lastTurnAt).trim() || null;
    const indexedAt = asText(item.indexedAt).trim() || null;
    const workspaceRoots = normalizeEntryWorkspaceRoots(item.workspaceRoots, item.workspaceRoot);

    out.push({
      key,
      provider,
      sessionId,
      title: asText(item.title),
      workspaceRoot: asText(item.workspaceRoot).trim() || workspaceRoots[0] || null,
      workspaceRoots,
      ...(typeof item.metadataComplete === 'boolean' ? { metadataComplete: item.metadataComplete } : {}),
      status,
      // Same default as `dialogue-index-store.mjs#normalizeIndexEntry`.
      searchable: item.searchable === undefined ? status === 'ok' || status === 'empty' : Boolean(item.searchable),
      lastTurnAt,
      lastTurnAtMs: toTimeMs(item.lastTurnAt),
      indexedAt,
      indexedAtMs: toTimeMs(item.indexedAt),
      turnCount: toPositiveInt(item.turnCount, 0),
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------

/**
 * @param {unknown[]} parts
 * @returns {string}
 */
function fingerprintFilters(parts) {
  const text = JSON.stringify(parts);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Encode a resumable cursor. The fingerprint binds a cursor to one filter set,
 * so a cursor cannot be replayed against a different query.
 *
 * @param {{ offset: number, fingerprint: string }} payload
 * @returns {string}
 */
export function encodeSearchCursor(payload) {
  const offset = Number.isFinite(payload && payload.offset) ? Math.max(0, Math.trunc(payload.offset)) : 0;
  const fingerprint = asText(payload && payload.fingerprint) || '00000000';
  return `${CURSOR_VERSION}:${offset}:${fingerprint}`;
}

/**
 * Decode a cursor. Returns `{ ok:false }` for anything malformed.
 *
 * @param {unknown} cursor
 * @returns {{ ok: true, offset: number, fingerprint: string } | { ok: false, error: string }}
 */
export function decodeSearchCursor(cursor) {
  const text = asText(cursor).trim();
  const match = /^v1:(\d{1,9}):([0-9a-f]{8})$/.exec(text);
  if (match === null) return { ok: false, error: 'cursor is malformed' };
  return { ok: true, offset: Number(match[1]), fingerprint: match[2] };
}

// ---------------------------------------------------------------------------
// Matching primitives -- literal scan only
// ---------------------------------------------------------------------------

/**
 * Case-insensitive literal search. Never builds a RegExp.
 *
 * `String#toLowerCase` can change length for some code points (`İ`), which
 * would shift report offsets, so a length-changing fold falls back to a
 * slice-compare scan.
 *
 * @param {string} haystack
 * @param {string} needleLower
 * @param {number} [from]
 * @returns {number} 0-based index or -1
 */
function findOccurrence(haystack, needleLower, from = 0) {
  if (needleLower === '' || haystack === '') return -1;
  const lower = haystack.toLowerCase();
  if (lower.length === haystack.length) return lower.indexOf(needleLower, from);
  const limit = haystack.length - needleLower.length;
  for (let index = Math.max(0, from); index <= limit; index += 1) {
    if (haystack.slice(index, index + needleLower.length).toLowerCase() === needleLower) return index;
  }
  return -1;
}

/**
 * Build a bounded snippet around one occurrence.
 *
 * Whitespace is collapsed, the window is centred on the match, and the result
 * is hard-clamped to `snippetChars` characters (ellipsis included).
 *
 * @param {string} line
 * @param {number} index
 * @param {number} matchLength
 * @param {number} snippetChars
 * @returns {string}
 */
function buildSnippet(line, index, matchLength, snippetChars) {
  const budget = Math.max(1, Math.trunc(snippetChars));
  if (line === '') return '';

  // Short line: the whole (whitespace-collapsed) line fits without ellipses.
  if (line.length <= budget) {
    const whole = line.replace(/\s+/g, ' ').trim();
    return whole.length > budget ? whole.slice(0, budget) : whole;
  }

  // Long line: reserve one character for each ellipsis *before* building the
  // window, so the composed snippet keeps both edges inside the budget instead
  // of being hard-cut (a hard cut used to drop the trailing ellipsis).
  const innerBudget = Math.max(1, budget - 2);
  const match = Math.min(Math.max(1, matchLength), innerBudget);
  const half = Math.max(0, Math.floor((innerBudget - match) / 2));
  const start = Math.max(0, index - half);
  let end = Math.min(line.length, index + match + half);
  if (end - start > innerBudget) end = start + innerBudget;

  let body = line.slice(start, end).replace(/\s+/g, ' ').trim();
  if (body.length > innerBudget) body = body.slice(0, innerBudget);

  const prefix = start > 0 ? '\u2026' : '';
  const suffix = end < line.length ? '\u2026' : '';
  const composed = `${prefix}${body}${suffix}`;
  return composed.length > budget ? composed.slice(0, budget) : composed;
}

/**
 * Normalize a manifest `turnOffsets` array. `startByte`/`endByte` (what the
 * exporter writes) and `byteStart`/`byteEnd` (the documented spelling) are both
 * accepted.
 *
 * @param {unknown} rawOffsets
 * @returns {Array<{ turn: number, role: string | null, startLine: number, endLine: number, byteStart: number | null, byteEnd: number | null }> | null}
 */
function normalizeTurnOffsets(rawOffsets) {
  if (!Array.isArray(rawOffsets)) return null;
  /** @type {Array<{ turn: number, role: string | null, startLine: number, endLine: number, byteStart: number | null, byteEnd: number | null }>} */
  const offsets = [];
  for (let index = 0; index < rawOffsets.length; index += 1) {
    const raw = rawOffsets[index];
    if (!raw || typeof raw !== 'object') continue;
    const row = /** @type {Record<string, unknown>} */ (raw);
    const startLine = toPositiveInt(row.startLine, 0);
    if (startLine <= 0) continue;
    const endLineRaw = toPositiveInt(row.endLine, startLine);
    const endLine = endLineRaw < startLine ? startLine : endLineRaw;
    const byteStartRaw = row.byteStart === undefined ? row.startByte : row.byteStart;
    const byteEndRaw = row.byteEnd === undefined ? row.endByte : row.byteEnd;
    offsets.push({
      turn: toPositiveInt(row.turn, index + 1),
      role: typeof row.role === 'string' ? row.role : null,
      startLine,
      endLine,
      byteStart: Number.isFinite(Number(byteStartRaw)) ? Math.max(0, Math.trunc(Number(byteStartRaw))) : null,
      byteEnd: Number.isFinite(Number(byteEndRaw)) ? Math.max(0, Math.trunc(Number(byteEndRaw))) : null,
    });
  }
  if (offsets.length === 0) return null;
  offsets.sort((left, right) => (left.startLine !== right.startLine ? left.startLine - right.startLine : left.turn - right.turn));
  return offsets;
}

/**
 * @param {string} manifestText
 * @returns {ReturnType<typeof normalizeTurnOffsets>}
 */
function parseManifestOffsets(manifestText) {
  if (typeof manifestText !== 'string' || manifestText.trim() === '') return null;
  try {
    const document = JSON.parse(manifestText);
    if (!document || typeof document !== 'object') return null;
    return normalizeTurnOffsets(/** @type {Record<string, unknown>} */ (document).turnOffsets);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hit collection for one session
// ---------------------------------------------------------------------------

/**
 * @param {ReturnType<typeof normalizeSearchEntries>[number]} candidate
 * @param {number} turnStart
 * @param {number} turnEnd
 * @param {string} snippet
 * @param {'dialogue' | 'title'} matchedIn
 * @returns {{ provider: string, sessionId: string, title: string, turnStart: number, turnEnd: number, snippet: string, matchedIn: 'dialogue' | 'title', lastTurnAt: string | null }}
 */
function makeHit(candidate, turnStart, turnEnd, snippet, matchedIn) {
  return {
    provider: candidate.provider,
    sessionId: candidate.sessionId,
    title: candidate.title,
    turnStart,
    turnEnd,
    snippet,
    matchedIn,
    lastTurnAt: candidate.lastTurnAt,
  };
}

/**
 * Collect at most `maxHitsPerSession` hits from one archived conversation.
 *
 * Title matches come first; dialogue hits follow in ascending turn order, and a
 * turn contributes only its first matching line.
 *
 * @param {{ text: string, title: string, offsets: ReturnType<typeof normalizeTurnOffsets>, candidate: ReturnType<typeof normalizeSearchEntries>[number], needle: string, needleLower: string, snippetChars: number, maxHitsPerSession: number }} input
 * @returns {Array<ReturnType<typeof makeHit>>}
 */
function collectHits(input) {
  const { text, title, offsets, candidate, needle, needleLower, snippetChars, maxHitsPerSession } = input;
  /** @type {Array<ReturnType<typeof makeHit>>} */
  const hits = [];
  const firstTurn = offsets && offsets.length > 0 ? offsets[0].turn : 1;

  const titleIndex = findOccurrence(title, needleLower);
  if (titleIndex >= 0) {
    hits.push(makeHit(candidate, firstTurn, firstTurn, buildSnippet(title, titleIndex, needle.length, snippetChars), 'title'));
  }
  if (hits.length >= maxHitsPerSession) return hits;

  const lines = text.split('\n');
  /** @type {Array<{ turn: number, startLine: number, endLine: number }>} */
  const ranges = offsets && offsets.length > 0
    ? offsets.map((offset) => ({ turn: offset.turn, startLine: offset.startLine, endLine: offset.endLine }))
    : [{ turn: 1, startLine: 1, endLine: Math.max(1, lines.length) }];

  const seenTurns = new Set();
  let rangeIndex = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex];
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const lineNumber = lineIndex + 1;
    while (rangeIndex < ranges.length - 1 && lineNumber > ranges[rangeIndex].endLine) rangeIndex += 1;
    const matchIndex = findOccurrence(line, needleLower);
    if (matchIndex < 0) continue;
    const range = ranges[Math.min(rangeIndex, ranges.length - 1)];
    if (seenTurns.has(range.turn)) continue;
    seenTurns.add(range.turn);
    hits.push(makeHit(candidate, range.turn, range.turn, buildSnippet(line, matchIndex, needle.length, snippetChars), 'dialogue'));
    if (hits.length >= maxHitsPerSession) break;
  }

  return hits;
}

// ---------------------------------------------------------------------------
// Bounded I/O
// ---------------------------------------------------------------------------

/**
 * Default reader: opens read-only, reads at most `maxBytes` from offset 0 and
 * reports whether the file was clipped.
 *
 * @param {{ absolutePath: string, maxBytes: number }} options
 * @returns {Promise<{ ok: boolean, text?: string, bytes?: number, clipped?: boolean, code?: string }>}
 */
async function defaultReadFile(options) {
  const absolutePath = asText(options && options.absolutePath);
  const maxBytes = Math.max(0, Math.trunc(Number(options && options.maxBytes) || 0));
  if (absolutePath === '') return { ok: false, code: 'READ_FAILED', bytes: 0 };

  /** @type {any} */
  let handle = null;
  try {
    handle = await fsp.open(absolutePath, 'r');
  } catch (error) {
    const code = error && /** @type {any} */ (error).code === 'ENOENT' ? 'ENOENT' : 'READ_FAILED';
    return { ok: false, code, bytes: 0 };
  }
  try {
    const stat = await handle.stat();
    const size = Math.max(0, Math.trunc(Number(stat && stat.size) || 0));
    if (maxBytes === 0) return { ok: true, text: '', bytes: 0, clipped: size > 0 };
    const take = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(take);
    const { bytesRead } = await handle.read(buffer, 0, take, 0);
    return {
      ok: true,
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      bytes: bytesRead,
      clipped: size > bytesRead,
    };
  } catch {
    return { ok: false, code: 'READ_FAILED', bytes: 0 };
  } finally {
    try {
      await handle.close();
    } catch {
      /* close failure cannot change the result */
    }
  }
}

/**
 * Race one dependency call against the request deadline. A losing promise is
 * always observed, so no unhandled rejection escapes.
 *
 * @param {() => Promise<unknown>} work
 * @param {number} deadlineAt epoch ms
 * @returns {Promise<any>}
 */
function runWithDeadline(work, deadlineAt) {
  const remaining = deadlineAt - Date.now();
  if (!Number.isFinite(remaining)) return Promise.resolve().then(work);
  if (remaining <= 0) return Promise.resolve({ ok: false, code: 'TIMEOUT' });

  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: 'TIMEOUT' }), Math.max(1, Math.floor(remaining)));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const guarded = Promise.resolve()
    .then(work)
    .catch(() => ({ ok: false, code: 'READ_FAILED' }));

  return Promise.race([guarded, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Per-request byte budget with reservation, so `concurrency` parallel reads
 * still cannot exceed `maxTotalBytes`.
 *
 * @param {number} maxTotalBytes
 * @returns {{ remaining: () => number, used: () => number, reserve: (maxBytes: number) => number, settle: (reserved: number, actual: number) => void }}
 */
function createByteBudget(maxTotalBytes) {
  const state = { remaining: Math.max(0, Math.trunc(maxTotalBytes)), reserved: 0, used: 0 };
  return {
    remaining: () => state.remaining,
    used: () => state.used,
    reserve(maxBytes) {
      const wanted = Math.max(0, Math.trunc(Number(maxBytes) || 0));
      const amount = Math.min(wanted, state.remaining);
      if (amount <= 0) return 0;
      state.remaining -= amount;
      state.reserved += amount;
      return amount;
    },
    settle(reserved, actual) {
      const usedActual = Math.max(0, Math.trunc(Number(actual) || 0));
      state.reserved = Math.max(0, state.reserved - reserved);
      // Refund only what the read did not actually consume; a reader that
      // reports more than it reserved cannot borrow future budget.
      state.remaining += Math.max(0, reserved - usedActual);
      state.used += usedActual;
    },
  };
}

/**
 * Read through the injected reader with deadline + byte accounting.
 *
 * @param {(options: { absolutePath: string, maxBytes: number }) => Promise<any>} reader
 * @param {string} absolutePath
 * @param {number} maxBytes
 * @param {number} deadlineAt
 * @returns {Promise<{ ok: boolean, text?: string, bytes?: number, clipped?: boolean, code?: string, timedOut?: boolean }>}
 */
async function readBounded(reader, absolutePath, maxBytes, deadlineAt) {
  const raw = await runWithDeadline(() => reader({ absolutePath, maxBytes }), deadlineAt);
  if (!raw || raw.ok !== true) {
    const code = asText(raw && raw.code) || 'READ_FAILED';
    return { ok: false, code, timedOut: code === 'TIMEOUT', bytes: 0 };
  }
  const text = typeof raw.text === 'string' ? raw.text : '';
  const bytes = Number.isFinite(Number(raw.bytes)) ? Math.max(0, Math.trunc(Number(raw.bytes))) : Buffer.byteLength(text, 'utf8');
  return { ok: true, text, bytes, clipped: raw.clipped === true };
}

// ---------------------------------------------------------------------------
// Candidate selection -- authorization first, then metadata filters
// ---------------------------------------------------------------------------

/**
 * @param {{ provider: string, searchable: boolean, status: string, lastTurnAtMs: number | null, indexedAtMs: number | null }} entry
 * @returns {number | null}
 */
function activityMsOf(entry) {
  if (entry.lastTurnAtMs !== null) return entry.lastTurnAtMs;
  if (entry.indexedAtMs !== null) return entry.indexedAtMs;
  return null;
}

/**
 * @param {{ activityMs: number | null, indexedMs: number | null, key: string }} left
 * @param {{ activityMs: number | null, indexedMs: number | null, key: string }} right
 * @returns {number}
 */
function compareCandidates(left, right) {
  if (left.activityMs !== right.activityMs) {
    if (left.activityMs === null) return 1;
    if (right.activityMs === null) return -1;
    return right.activityMs - left.activityMs;
  }
  if (left.indexedMs !== right.indexedMs) {
    if (left.indexedMs === null) return 1;
    if (right.indexedMs === null) return -1;
    return right.indexedMs - left.indexedMs;
  }
  if (left.key < right.key) return -1;
  if (left.key > right.key) return 1;
  return 0;
}

/**
 * Filter + order candidates. Authorization is decided before any metadata is
 * consulted, and refused sessions are dropped without a trace.
 *
 * @param {{ entries: unknown, providers: string[] | null, statuses: string[] | null, sinceMs: number | null, untilMs: number | null, policyContext: unknown }} input
 * @returns {Array<ReturnType<typeof normalizeSearchEntries>[number] & { activityMs: number | null, indexedMs: number | null }>}
 */
function buildCandidates(input) {
  const normalized = normalizeSearchEntries(input.entries);
  /** @type {Array<ReturnType<typeof normalizeSearchEntries>[number] & { activityMs: number | null, indexedMs: number | null }>} */
  const eligible = [];

  for (const entry of normalized) {
    // 1. Authorization. Nothing below this line can run for a refused entry.
    const verdict = isSessionAllowed(entry, /** @type {any} */ (input.policyContext));
    if (verdict.allowed !== true) continue;
    // 2. Searchability.
    if (entry.searchable !== true) continue;
    // 3. Provider filter.
    if (input.providers !== null && !input.providers.includes(entry.provider.toLowerCase())) continue;
    // 4. Status filter.
    if (input.statuses !== null && !input.statuses.includes(entry.status)) continue;
    // 5. Time window over last activity.
    const activityMs = activityMsOf(entry);
    if (input.sinceMs !== null && (activityMs === null || activityMs < input.sinceMs)) continue;
    if (input.untilMs !== null && (activityMs === null || activityMs > input.untilMs)) continue;
    eligible.push({ ...entry, activityMs, indexedMs: entry.indexedAtMs });
  }

  eligible.sort(compareCandidates);
  return eligible;
}

/**
 * @param {unknown} value
 * @returns {string[] | null}
 */
function normalizeStringFilter(value) {
  if (value == null) return null;
  const list = Array.isArray(value) ? value : [value];
  const out = list.map((item) => asText(item).trim().toLowerCase()).filter((item) => item !== '');
  return out.length > 0 ? out : null;
}

/**
 * @param {unknown} policyContext
 * @returns {string}
 */
function policySignature(policyContext) {
  if (!policyContext || typeof policyContext !== 'object') return 'none';
  const context = /** @type {Record<string, unknown>} */ (policyContext);
  if (context.denied === true) return `denied:${asText(context.code)}`;
  if (context.allowAll === true) return 'all';
  const roots = Array.isArray(context.effectiveRoots) ? context.effectiveRoots.map((root) => asText(root)).sort() : [];
  return `roots:${roots.join(';')}`;
}

// ---------------------------------------------------------------------------
// One-session scan
// ---------------------------------------------------------------------------

/**
 * @param {any} candidate
 * @param {any} context
 * @returns {Promise<{ ok: boolean, hits?: Array<ReturnType<typeof makeHit>>, bytes?: number, clipped?: boolean, code?: string, budgetExhausted?: boolean, timedOut?: boolean }>}
 */
async function scanCandidate(candidate, context) {
  const { archiveRoot, reader, budget, deadlineAt, limits } = context;
  const directory = resolveSessionDir(archiveRoot, candidate.provider, candidate.sessionId);
  if (directory === null) return { ok: false, code: SEARCH_ERROR_CODES.INVALID_TARGET };

  const dialoguePath = path.join(directory, DIALOGUE_FILE_NAME);
  const manifestPath = path.join(directory, MANIFEST_FILE_NAME);

  // --- manifest (optional, bounded) ---
  let offsets = null;
  let manifestBytes = 0;
  const manifestReservation = budget.reserve(Math.min(limits.maxBytesPerFile, MANIFEST_READ_MAX_BYTES));
  if (manifestReservation <= 0) return { ok: false, code: 'BUDGET', budgetExhausted: true };
  const manifestRead = await readBounded(reader, manifestPath, manifestReservation, deadlineAt);
  budget.settle(manifestReservation, manifestRead.ok ? manifestRead.bytes : 0);
  if (manifestRead.timedOut === true) return { ok: false, code: 'TIMEOUT', timedOut: true };
  if (manifestRead.ok === true) {
    manifestBytes = manifestRead.bytes || 0;
    if (manifestRead.clipped !== true) offsets = parseManifestOffsets(manifestRead.text);
  }

  // --- dialogue.md (required, bounded) ---
  const dialogueReservation = budget.reserve(limits.maxBytesPerFile);
  if (dialogueReservation <= 0) return { ok: false, code: 'BUDGET', budgetExhausted: true };
  const dialogueRead = await readBounded(reader, dialoguePath, dialogueReservation, deadlineAt);
  budget.settle(dialogueReservation, dialogueRead.ok ? dialogueRead.bytes : 0);
  if (dialogueRead.timedOut === true) return { ok: false, code: 'TIMEOUT', timedOut: true };
  if (dialogueRead.ok !== true) return { ok: false, code: dialogueRead.code || 'READ_FAILED' };

  const hits = collectHits({
    text: dialogueRead.text || '',
    title: candidate.title,
    offsets,
    candidate,
    needle: context.needle,
    needleLower: context.needleLower,
    snippetChars: limits.snippetChars,
    maxHitsPerSession: limits.maxHitsPerSession,
  });

  return {
    ok: true,
    hits,
    bytes: manifestBytes + (dialogueRead.bytes || 0),
    clipped: dialogueRead.clipped === true,
  };
}

// ---------------------------------------------------------------------------
// Response assembly
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {number}
 */
function byteLengthOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Shrink a response until it fits `maxResponseBytes`, dropping trailing hits and
 * then optional decoration. `matchedTotal` is never lowered, so `truncated`
 * stays truthful.
 *
 * @param {Record<string, any>} response
 * @param {number} maxResponseBytes
 * @returns {{ response: Record<string, any>, dropped: number }}
 */
function fitResponse(response, maxResponseBytes) {
  let current = response;
  let dropped = 0;
  let bytes = byteLengthOf(current);

  while (bytes > maxResponseBytes && current.hits.length > 0) {
    current = {
      ...current,
      hits: current.hits.slice(0, current.hits.length - 1),
      truncated: true,
      stopReason: 'RESPONSE_BYTES_BUDGET',
    };
    dropped += 1;
    bytes = byteLengthOf(current);
  }

  if (bytes > maxResponseBytes && current.limits !== undefined) {
    const { limits: _omittedLimits, ...rest } = current;
    current = rest;
    bytes = byteLengthOf(current);
  }

  if (bytes > maxResponseBytes) {
    // Contract-only floor: the envelope itself is the irreducible minimum.
    // Response-byte clipping never implies an incomplete scan, so `partial`
    // keeps whatever the scanner decided.
    current = {
      ok: true,
      query: current.query,
      backend: SEARCH_BACKEND_KIND,
      hits: [],
      nextCursor: current.nextCursor,
      partial: current.partial === true,
      truncated: true,
      stopReason: 'RESPONSE_BYTES_BUDGET',
      scannedSessions: current.scannedSessions,
      scannedBytes: current.scannedBytes,
      matchedTotal: current.matchedTotal,
    };
  }

  return { response: current, dropped };
}

// ---------------------------------------------------------------------------
// The search itself
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} config backend-level defaults
 * @param {Record<string, any>} request per-request overrides
 * @returns {Promise<Record<string, any>>}
 */
async function runSearch(config, request) {
  const req = request && typeof request === 'object' ? request : {};
  const base = config && typeof config === 'object' ? config : {};
  const limits = resolveSearchLimits(req);

  // --- query ---
  const queryResult = normalizeSearchQuery(req.query);
  if (queryResult.ok !== true) {
    return { ok: false, code: queryResult.code, error: queryResult.error, query: queryResult.query };
  }

  // --- archive root ---
  const archiveRootRaw = asText(req.archiveRoot ?? base.archiveRoot).trim();
  if (archiveRootRaw === '') {
    return {
      ok: false,
      code: SEARCH_ERROR_CODES.INVALID_ARCHIVE_ROOT,
      error: 'archiveRoot is required',
    };
  }
  const archiveRoot = path.resolve(archiveRootRaw);

  // --- filters ---
  const providers = normalizeStringFilter(req.providers);
  const statuses = normalizeStringFilter(req.statuses);
  const sinceMs = req.sinceMs == null ? null : toTimeMs(req.sinceMs);
  const untilMs = req.untilMs == null ? null : toTimeMs(req.untilMs);
  if (req.sinceMs != null && sinceMs === null) {
    return { ok: false, code: SEARCH_ERROR_CODES.INVALID_TIME_RANGE, error: 'sinceMs is not a valid timestamp' };
  }
  if (req.untilMs != null && untilMs === null) {
    return { ok: false, code: SEARCH_ERROR_CODES.INVALID_TIME_RANGE, error: 'untilMs is not a valid timestamp' };
  }
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    return { ok: false, code: SEARCH_ERROR_CODES.INVALID_TIME_RANGE, error: 'sinceMs must not be after untilMs' };
  }

  const policyContext = req.policyContext ?? base.policyContext ?? null;
  const entries = req.entries ?? req.index ?? base.entries ?? base.index ?? null;
  const reader = typeof req.reader === 'function' ? req.reader : typeof base.reader === 'function' ? base.reader : defaultReadFile;
  const nowMs = typeof base.now === 'function' ? base.now : () => Date.now();

  const fingerprint = fingerprintFilters([
    queryResult.query,
    providers,
    statuses,
    sinceMs,
    untilMs,
    policySignature(policyContext),
  ]);

  // --- cursor ---
  let offset = 0;
  if (req.cursor != null && asText(req.cursor).trim() !== '') {
    const decoded = decodeSearchCursor(req.cursor);
    if (decoded.ok !== true) {
      return { ok: false, code: SEARCH_ERROR_CODES.INVALID_CURSOR, error: decoded.error };
    }
    if (decoded.fingerprint !== fingerprint) {
      return {
        ok: false,
        code: SEARCH_ERROR_CODES.INVALID_CURSOR,
        error: 'cursor does not belong to this query/filter set',
      };
    }
    offset = decoded.offset;
  }

  const eligible = buildCandidates({ entries, providers, statuses, sinceMs, untilMs, policyContext });
  if (offset > eligible.length) offset = eligible.length;

  const startedAt = nowMs();
  const deadlineAt = startedAt + limits.timeoutMs;
  const budget = createByteBudget(limits.maxTotalBytes);

  const sliceEnd = Math.min(eligible.length, offset + limits.maxCandidates);
  const candidateBudgetHit = eligible.length - offset > limits.maxCandidates;

  /** @type {Array<Record<string, any>>} */
  const hits = [];
  let scannedSessions = 0;
  let scannedBytes = 0;
  let matchedPool = 0;
  let partial = false;
  let fileClipped = false;
  let timedOut = false;
  let budgetExhausted = false;
  let droppedByLimit = 0;
  /** @type {string | null} */
  let stopReason = null;

  let cursorIndex = offset;

  while (cursorIndex < sliceEnd) {
    if (hits.length >= limits.limit) {
      stopReason = 'LIMIT_REACHED';
      break;
    }
    if (Date.now() >= deadlineAt) {
      timedOut = true;
      partial = true;
      stopReason = 'TIMEOUT';
      break;
    }
    if (budget.remaining() <= 0) {
      budgetExhausted = true;
      partial = true;
      stopReason = 'TOTAL_BYTES_BUDGET';
      break;
    }

    /** @type {number[]} */
    const batch = [];
    for (let index = cursorIndex; index < sliceEnd && batch.length < limits.concurrency; index += 1) {
      batch.push(index);
    }

    // Split the remaining byte budget across the batch so `concurrency` parallel
    // reads can never exceed `maxTotalBytes`, and no candidate is starved by a
    // peer holding a large reservation. When fewer bytes remain than candidates,
    // the batch shrinks rather than over-reserving.
    const batchShare = Math.max(1, Math.floor(budget.remaining() / Math.max(1, batch.length)));
    const affordable = Math.max(1, Math.min(batch.length, Math.floor(budget.remaining() / batchShare)));
    const batchSlice = batch.slice(0, affordable);
    const batchLimits = Object.freeze({
      ...limits,
      maxBytesPerFile: Math.min(limits.maxBytesPerFile, batchShare),
    });

    const results = await Promise.all(
      batchSlice.map((index) => scanCandidate(eligible[index], {
        archiveRoot,
        reader,
        budget,
        deadlineAt,
        limits: batchLimits,
        needle: queryResult.query,
        needleLower: queryResult.needleLower,
      })),
    );

    for (let position = 0; position < results.length; position += 1) {
      const result = results[position];
      cursorIndex = batch[position] + 1;
      if (result.timedOut === true) {
        timedOut = true;
        continue;
      }
      if (result.budgetExhausted === true) {
        budgetExhausted = true;
        continue;
      }
      if (result.ok !== true) continue;
      scannedSessions += 1;
      scannedBytes += result.bytes || 0;
      if (result.clipped === true) fileClipped = true;
      for (const hit of result.hits || []) {
        hits.push(hit);
        matchedPool += 1;
      }
    }

    if (timedOut) {
      partial = true;
      stopReason = 'TIMEOUT';
      break;
    }
    if (budgetExhausted) {
      partial = true;
      stopReason = 'TOTAL_BYTES_BUDGET';
      break;
    }
  }

  // Post-loop stop reasons.
  if (timedOut) partial = true;
  if (budgetExhausted) partial = true;
  if (fileClipped) partial = true;
  if (stopReason === null && candidateBudgetHit && cursorIndex >= sliceEnd && sliceEnd < eligible.length) {
    partial = true;
    stopReason = 'CANDIDATE_BUDGET';
  }
  if (stopReason === 'CANDIDATE_BUDGET' || stopReason === 'TOTAL_BYTES_BUDGET' || stopReason === 'TIMEOUT') partial = true;

  // --- trim to the result limit (dropped hits stay inside matchedTotal) ---
  if (hits.length > limits.limit) {
    droppedByLimit = hits.length - limits.limit;
    hits.length = limits.limit;
    if (stopReason === null) stopReason = 'LIMIT_REACHED';
  }

  // --- cursor for the next page ---
  const nextCursor = cursorIndex < eligible.length
    ? encodeSearchCursor({ offset: cursorIndex, fingerprint })
    : null;

  const matchedTotal = matchedPool;
  let truncated = droppedByLimit > 0;

  /** @type {Record<string, any>} */
  let response = {
    ok: true,
    query: queryResult.query,
    backend: SEARCH_BACKEND_KIND,
    view: 'search',
    hits,
    nextCursor,
    partial,
    truncated,
    stopReason,
    scannedSessions,
    scannedBytes,
    matchedTotal,
    limits: { ...limits },
  };

  const fitted = fitResponse(response, limits.maxResponseBytes);
  response = fitted.response;
  if (fitted.dropped > 0) {
    // `matchedTotal` intentionally stays at the discovered pool size: the page
    // shrank, the match count did not.
    response = { ...response, truncated: true, stopReason: 'RESPONSE_BYTES_BUDGET' };
  } else if (response.truncated !== truncated) {
    response = { ...response, truncated };
  }

  return response;
}

// ---------------------------------------------------------------------------
// SearchBackend abstraction
// ---------------------------------------------------------------------------

/**
 * The backend contract, documented as a factory rather than a class so a future
 * SQLite FTS5 backend can be dropped in behind the same shape.
 *
 * A backend is `{ kind, version, capabilities, search(request) }`:
 *
 *  - `search()` resolves to the response envelope below or to
 *    `{ ok: false, code, error }`.
 *  - Implementations must decide authorization before counting, before reading
 *    a title and before touching storage, and must never emit local paths.
 *
 * Response envelope:
 * ```
 * {
 *   ok: true,
 *   query, backend, view: 'search',
 *   hits: Array<{ provider, sessionId, title, turnStart, turnEnd,
 *                 snippet, matchedIn, lastTurnAt }>,
 *   nextCursor: string | null,
 *   partial: boolean,      // candidate/byte/time budget stopped the scan
 *   truncated: boolean,    // result limit or response-byte budget cut the page
 *   stopReason: null | 'LIMIT_REACHED' | 'CANDIDATE_BUDGET'
 *             | 'TOTAL_BYTES_BUDGET' | 'TIMEOUT' | 'RESPONSE_BYTES_BUDGET',
 *   scannedSessions: number,
 *   scannedBytes: number,
 *   matchedTotal: number,
 *   limits: { ...resolved boundaries }
 * }
 * ```
 *
 * @param {Record<string, unknown>} [config]
 * @returns {Readonly<{
 *   kind: string,
 *   version: number,
 *   capabilities: Readonly<Record<string, unknown>>,
 *   search: (request?: Record<string, unknown>) => Promise<Record<string, any>>,
 * }>}
 */
export function createFileScanBackend(config = {}) {
  const base = config && typeof config === 'object' ? config : {};
  return Object.freeze({
    kind: SEARCH_BACKEND_KIND,
    version: SEARCH_BACKEND_VERSION,
    capabilities: Object.freeze({
      literalOnly: true,
      regex: false,
      pagination: 'cursor',
      streaming: true,
      readsNativeSource: false,
      maxQueryChars: QUERY_MAX_CHARS,
      maxLimit: SEARCH_LIMITS.limit.max,
      maxHitsPerSession: SEARCH_LIMITS.maxHitsPerSession.max,
      maxSnippetChars: SEARCH_LIMITS.snippetChars.max,
      maxCandidates: SEARCH_LIMITS.maxCandidates.max,
      maxBytesPerFile: SEARCH_LIMITS.maxBytesPerFile.max,
      maxTotalBytes: SEARCH_LIMITS.maxTotalBytes.max,
      maxTimeoutMs: SEARCH_LIMITS.timeoutMs.max,
      maxResponseBytes: SEARCH_LIMITS.maxResponseBytes.max,
      maxConcurrency: SEARCH_LIMITS.concurrency.max,
    }),
    search: (request = {}) => runSearch(base, request && typeof request === 'object' ? request : {}),
  });
}

/**
 * Construct a backend by kind. Unknown kinds are refused explicitly rather than
 * silently falling back, so a future FTS5 wiring bug cannot degrade into a scan.
 *
 * @param {{ kind?: string } & Record<string, unknown>} [options]
 * @returns {ReturnType<typeof createFileScanBackend> | { kind: string, ok: false, code: string, error: string }}
 */
export function createSearchBackend(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const kind = asText(opts.kind).trim().toLowerCase() || SEARCH_BACKEND_KIND;
  if (kind !== SEARCH_BACKEND_KIND) {
    return {
      kind,
      ok: false,
      code: SEARCH_ERROR_CODES.BACKEND_UNAVAILABLE,
      error: `unknown search backend ${JSON.stringify(kind)}; expected one of ${SEARCH_BACKENDS.join(', ')}`,
    };
  }
  return createFileScanBackend(opts);
}

/**
 * Convenience entry point: build the default (file-scan) backend from the
 * injected dependencies and run one search.
 *
 * Dependencies may live on the request itself (`index`/`entries`, `archiveRoot`,
 * `policyContext`, `reader`) or in `options`; request values win.
 *
 * @param {Record<string, unknown>} [request]
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function searchDialogueLibrary(request = {}, options = {}) {
  const req = request && typeof request === 'object' ? request : {};
  const opts = options && typeof options === 'object' ? options : {};
  const config = { ...opts, ...req };
  return runSearch(config, req);
}

/** A policy context that authorizes every registered workspace root. */
export function createAllowAllPolicyContext() {
  return Object.freeze({ allowAll: true, denied: false, effectiveRoots: [] });
}

// ---------------------------------------------------------------------------
// Namespace export (stable surface for hosts and future chunks)
// ---------------------------------------------------------------------------

export default {
  SEARCH_BACKEND_KIND,
  SEARCH_BACKENDS,
  SEARCH_BACKEND_VERSION,
  SEARCH_STOP_REASONS,
  SEARCH_ERROR_CODES,
  SEARCH_LIMITS,
  QUERY_MIN_CHARS,
  QUERY_MAX_CHARS,
  normalizeSearchQuery,
  assertSearchQuery,
  resolveSearchLimits,
  normalizeSearchEntries,
  encodeSearchCursor,
  decodeSearchCursor,
  createFileScanBackend,
  createSearchBackend,
  searchDialogueLibrary,
  createAllowAllPolicyContext,
};
