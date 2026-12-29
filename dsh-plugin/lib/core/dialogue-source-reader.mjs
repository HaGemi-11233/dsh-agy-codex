/**
 * dialogue-source-reader.mjs -- one streaming reader for every dialogue source.
 *
 * The frozen `SourceDescriptor` shape is:
 *
 *   {
 *     provider: 'dsh' | 'agy' | 'codex',
 *     sessionId: string,
 *     sourcePath: string,
 *     sourcePaths?: string[],
 *     sourceFormat: 'json' | 'jsonl' | 'jsonl.zstd',
 *     sourceMtimeMs: number,
 *     sourceSize: number,
 *     sourceFingerprint: string,
 *     workspaceRoot?: string | null,
 *     workspaceRoots?: string[],
 *     metadataComplete?: boolean,
 *   }
 *
 * Plain `json`/`jsonl` files and `.jsonl.zstd` files share one pipeline:
 * bounded byte chunks -> `splitLines` -> caller. Compression is delegated to
 * `zstd-decoder.mjs`, so a missing decoder is surfaced as
 * `ZSTD_DECODER_UNAVAILABLE` (`status: 'degraded'`, `retryable: true`) instead
 * of a silent empty read.
 *
 * `sourcePaths` is read in order; a synthetic newline is inserted only when a
 * file does not already end with one, so an AGY transcript set cannot glue the
 * last line of one file onto the first line of the next.
 *
 * Zero external dependencies; Node 20+.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  ZSTD_REASON_CODES,
  createZstdError,
  detectZstdCapability,
  readZstdChunks,
  splitLines,
} from './zstd-decoder.mjs';
import { normalizeWorkspacePath } from './dialogue-workspace-policy.mjs';

// ---------------------------------------------------------------------------
// Frozen contract constants
// ---------------------------------------------------------------------------

/** Formats a descriptor may declare. */
export const SOURCE_FORMATS = Object.freeze(['json', 'jsonl', 'jsonl.zstd']);

/** Providers the resolver knows about. */
export const SOURCE_PROVIDERS = Object.freeze(['dsh', 'agy', 'codex']);

/** Default hard boundaries for the three reader entry points. */
export const SOURCE_READER_LIMITS = Object.freeze({
  sourceMaxBytes: 64 * 1024 * 1024,
  textMaxBytes: 64 * 1024 * 1024,
  headMaxBytes: 128 * 1024,
  headMaxLines: 64,
  maxLineBytes: 8 * 1024 * 1024,
  timeoutMs: 30_000,
});

/**
 * `readSourceHead` reads through the shared, hard-capped chunk pipeline; the
 * cap gets this much slack so the head collector can stop at a byte boundary
 * itself instead of tripping `SOURCE_TOO_LARGE` on a normal chunk.
 */
const HEAD_READ_SLACK_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {unknown} value */
function asOptions(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** @param {unknown} value @returns {string} */
function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function toPositiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function resolveTimeoutValue(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.trunc(numeric);
}

/** @param {unknown} value @returns {string} */
function messageOf(value) {
  if (value instanceof Error) return value.message;
  return String(value);
}

/** @param {unknown} value @returns {boolean} */
function isSourceDecodeError(value) {
  return value instanceof Error && value.name === 'SourceDecodeError' && typeof value.code === 'string';
}

// ---------------------------------------------------------------------------
// Format detection
// ---------------------------------------------------------------------------

/**
 * @param {string} filePath
 * @returns {'jsonl.zstd' | 'jsonl' | 'json'}
 */
export function detectSourceFormat(filePath) {
  const text = typeof filePath === 'string' ? filePath.trim().toLowerCase() : '';
  if (text.endsWith('.jsonl.zstd')) return 'jsonl.zstd';
  if (text.endsWith('.jsonl')) return 'jsonl';
  return 'json';
}

/**
 * @param {string} filePath
 * @param {'json' | 'jsonl' | 'jsonl.zstd' | null} declaredFormat
 * @returns {'json' | 'jsonl' | 'jsonl.zstd'}
 */
function resolveFileFormat(filePath, declaredFormat) {
  const derived = detectSourceFormat(filePath);
  if (derived === 'jsonl.zstd') return 'jsonl.zstd';
  if (/\.jsonl$/i.test(filePath)) return 'jsonl';
  if (/\.json$/i.test(filePath)) return 'json';
  if (declaredFormat === 'jsonl' || declaredFormat === 'jsonl.zstd') return declaredFormat;
  return 'json';
}

// ---------------------------------------------------------------------------
// Source fingerprint
// ---------------------------------------------------------------------------

/**
 * Deterministic SHA-256 fingerprint over one file or an ordered/unordered set.
 *
 * Accepted entries: a path string, a `{ path, size?, mtimeMs? }` object, or an
 * array of either. Missing metadata is filled from `fs.statSync`, missing
 * files are encoded as `-1/-1` instead of throwing, duplicate/ordering noise is
 * removed by sorting canonical records, so the AGY `transcript*.jsonl` set has
 * one stable fingerprint regardless of directory enumeration order.
 *
 * @param {string | { path?: string, filePath?: string, sourcePath?: string, size?: number, mtimeMs?: number } | Array<string | Record<string, any>> | null | undefined} files
 * @param {{ caseSensitive?: boolean }} [options]
 * @returns {string} lowercase SHA-256 hex (64 chars)
 */
export function computeSourceFingerprint(files, options = {}) {
  const opts = asOptions(options);
  const entries = normalizeFingerprintEntries(files);
  const records = [];

  for (const entry of entries) {
    const absolute = path.resolve(entry.path);
    let size = entry.size;
    let mtimeMs = entry.mtimeMs;

    if (size === undefined || mtimeMs === undefined) {
      try {
        const stat = fs.statSync(absolute);
        if (size === undefined) size = stat.size;
        if (mtimeMs === undefined) mtimeMs = stat.mtimeMs;
      } catch (error) {
        if (size === undefined) size = -1;
        if (mtimeMs === undefined) mtimeMs = -1;
      }
    }

    const canonicalPath = normalizeFingerprintPath(absolute, opts.caseSensitive === true);
    records.push(
      `${canonicalPath}\u0000${formatFingerprintNumber(size)}\u0000${formatFingerprintNumber(mtimeMs)}`,
    );
  }

  records.sort();
  const hash = createHash('sha256');
  for (const record of records) hash.update(`${record}\n`);
  return hash.digest('hex');
}

/**
 * @param {unknown} files
 * @returns {Array<{ path: string, size?: number, mtimeMs?: number }>}
 */
function normalizeFingerprintEntries(files) {
  if (files === undefined || files === null) return [];
  const list = Array.isArray(files) ? files : [files];
  const entries = [];

  for (const item of list) {
    if (item === undefined || item === null) continue;

    if (typeof item === 'string') {
      const candidate = asNonEmptyString(item);
      if (candidate !== '') entries.push({ path: candidate });
      continue;
    }

    if (typeof item === 'object') {
      const record = /** @type {Record<string, any>} */ (item);
      const candidate = asNonEmptyString(record.path ?? record.filePath ?? record.sourcePath);
      if (candidate === '') continue;
      entries.push({
        path: candidate,
        size: toFiniteNumber(record.size),
        mtimeMs: toFiniteNumber(record.mtimeMs),
      });
    }
  }

  return entries;
}

/** @param {unknown} value @returns {number | undefined} */
function toFiniteNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

/**
 * @param {string} absolute
 * @param {boolean} caseSensitive
 */
function normalizeFingerprintPath(absolute, caseSensitive) {
  let text = absolute.replace(/\\/g, '/');
  text = text.replace(/\/{2,}/g, '/');
  text = text.replace(/\/+$/, '');
  if (!caseSensitive) text = text.toLowerCase();
  return text;
}

/** @param {number | undefined} value */
function formatFingerprintNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-1';
  return String(Math.trunc(value));
}

// ---------------------------------------------------------------------------
// Descriptor normalization
// ---------------------------------------------------------------------------

/**
 * Merge the legacy single `workspaceRoot` with `workspaceRoots`, normalized and
 * de-duplicated, keeping the authoritative array order.
 *
 * @param {Record<string, any>} record
 * @returns {string[]}
 */
function normalizeDescriptorWorkspaceRoots(record) {
  /** @type {string[]} */
  const roots = [];
  const seen = new Set();
  /** @param {unknown} value */
  const push = (value) => {
    const normalized = normalizeWorkspacePath(value);
    if (normalized === '' || seen.has(normalized)) return;
    seen.add(normalized);
    roots.push(normalized);
  };
  if (Array.isArray(record.workspaceRoots)) {
    for (const entry of record.workspaceRoots) push(entry);
  }
  push(record.workspaceRoot);
  return roots;
}

/**
 * @param {unknown} descriptor
 * @returns {{
 *   provider: string | null,
 *   sessionId: string,
 *   declaredFormat: 'json' | 'jsonl' | 'jsonl.zstd' | null,
 *   files: Array<{ path: string, format: 'json' | 'jsonl' | 'jsonl.zstd' }>,
 *   workspaceRoot: string | null,
 *   workspaceRoots: string[],
 *   metadataComplete: boolean | undefined,
 * }}
 */
function normalizeDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw createZstdError(
      'SOURCE_INVALID_DESCRIPTOR',
      'A SourceDescriptor object is required.',
    );
  }

  const record = /** @type {Record<string, any>} */ (descriptor);
  const provider = record.provider === undefined || record.provider === null ? null : record.provider;
  if (provider !== null && !SOURCE_PROVIDERS.includes(provider)) {
    throw createZstdError(
      'SOURCE_INVALID_DESCRIPTOR',
      `Unknown source provider: ${String(provider)}`,
    );
  }

  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
  const rawPaths = [];
  if (Array.isArray(record.sourcePaths)) {
    for (const entry of record.sourcePaths) {
      if (typeof entry === 'string' && entry.trim() !== '') rawPaths.push(entry);
    }
  }
  if (rawPaths.length === 0) {
    const single = asNonEmptyString(record.sourcePath);
    if (single !== '') rawPaths.push(single);
  }
  if (rawPaths.length === 0) {
    throw createZstdError(
      'SOURCE_INVALID_DESCRIPTOR',
      'A SourceDescriptor needs a non-empty sourcePath or sourcePaths entry.',
    );
  }

  const declaredFormat = SOURCE_FORMATS.includes(record.sourceFormat) ? record.sourceFormat : null;
  const files = rawPaths.map((filePath) => ({
    path: filePath,
    format: resolveFileFormat(filePath, declaredFormat),
  }));

  const workspaceRoots = normalizeDescriptorWorkspaceRoots(record);
  const workspaceRoot = normalizeWorkspacePath(record.workspaceRoot) || workspaceRoots[0] || null;
  const metadataComplete = record.metadataComplete === true
    ? true
    : record.metadataComplete === false
      ? false
      : undefined;

  return {
    provider,
    sessionId,
    declaredFormat,
    files,
    workspaceRoot,
    workspaceRoots,
    metadataComplete,
  };
}

// ---------------------------------------------------------------------------
// Options plumbing
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} options
 * @param {'lines' | 'head' | 'text'} mode
 */
function resolveSourceLimits(options, mode) {
  const opts = asOptions(options);
  const defaultMaxBytes = mode === 'head'
    ? SOURCE_READER_LIMITS.headMaxBytes
    : (mode === 'text' ? SOURCE_READER_LIMITS.textMaxBytes : SOURCE_READER_LIMITS.sourceMaxBytes);
  const timeoutMs = resolveTimeoutValue(opts.timeoutMs, SOURCE_READER_LIMITS.timeoutMs);

  return {
    maxBytes: toPositiveInt(opts.maxBytes, defaultMaxBytes),
    maxLineBytes: toPositiveInt(opts.maxLineBytes, SOURCE_READER_LIMITS.maxLineBytes),
    maxLines: mode === 'head' ? toPositiveInt(opts.maxLines, SOURCE_READER_LIMITS.headMaxLines) : 0,
    timeoutMs,
    deadline: timeoutMs > 0 ? Date.now() + timeoutMs : 0,
    signal: opts.signal && typeof opts.signal === 'object' ? opts.signal : null,
  };
}

/**
 * Accept both `{ zstd: {...} }` and top-level decoder seams so tests and
 * production callers can inject the same options.
 *
 * @param {Record<string, any>} options
 * @returns {Record<string, any>}
 */
function buildDecoderOptions(options) {
  const opts = asOptions(options);
  const nested = asOptions(opts.zstd);
  const merged = { ...nested };
  const passthrough = [
    'zlibModule',
    'zstdBin',
    'zstdRuntime',
    'execPath',
    'zstdOptions',
    'env',
    'disableNative',
    'disableCli',
    'maxConcurrency',
  ];
  for (const key of passthrough) {
    if (opts[key] !== undefined) merged[key] = opts[key];
  }
  return merged;
}

/**
 * Probe the decoder once, before any bytes are read, so a `.jsonl.zstd`
 * source can never degrade into an empty transcript.
 *
 * @param {Array<{ path: string, format: string }>} files
 * @param {Record<string, any>} decoderOptions
 * @returns {{ available: boolean, mode: string, bin: string | null, reasonCode: string | null } | null}
 */
function ensureZstdCapability(files, decoderOptions) {
  const needsZstd = files.some((file) => file.format === 'jsonl.zstd');
  if (!needsZstd) return null;

  const capability = detectZstdCapability(decoderOptions);
  if (capability.available !== true) {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODER_UNAVAILABLE,
      'No zstd decoder is available for .jsonl.zstd sources.',
      { sourcePaths: files.map((file) => file.path), mode: capability.mode },
    );
  }
  return capability;
}

/**
 * @param {Record<string, any>} limits
 * @returns {number}
 */
function remainingTimeoutMs(limits) {
  if (!(limits.timeoutMs > 0)) return 0;
  if (!(limits.deadline > 0)) return limits.timeoutMs;
  const remaining = limits.deadline - Date.now();
  return remaining > 0 ? Math.floor(remaining) : 0;
}

// ---------------------------------------------------------------------------
// Plain-file chunk stream
// ---------------------------------------------------------------------------

/**
 * @param {string} filePath
 * @param {{ maxBytes: number, timeoutMs: number, signal: AbortSignal | null }} limits
 * @returns {AsyncGenerator<Buffer, void, void>}
 */
async function* readPlainChunks(filePath, limits) {
  if (limits.signal !== null && limits.signal.aborted) throw createAbortedError(filePath);

  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (error) {
    throw normalizeReadError(error, filePath);
  }
  if (!stat.isFile()) {
    throw createZstdError(
      'SOURCE_READ_FAILED',
      `Source path is not a regular file: ${filePath}`,
      { filePath },
    );
  }

  const stream = fs.createReadStream(filePath);
  let timedOut = false;
  let timer = null;
  const onAbort = () => {
    try {
      stream.destroy();
    } catch (error) {
      /* ignore */
    }
  };
  if (limits.signal !== null) limits.signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (limits.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          stream.destroy();
        } catch (error) {
          /* ignore */
        }
      }, limits.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    let total = 0;
    for await (const rawChunk of stream) {
      if (limits.signal !== null && limits.signal.aborted) throw createAbortedError(filePath);
      if (timedOut) throw createTimeoutError(filePath, limits.timeoutMs);

      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
      total += chunk.length;
      if (total > limits.maxBytes) {
        throw createZstdError(
          'SOURCE_TOO_LARGE',
          `Source exceeds the ${limits.maxBytes} byte limit: ${filePath}`,
          { filePath, maxBytes: limits.maxBytes },
        );
      }
      yield chunk;
    }

    if (timedOut) throw createTimeoutError(filePath, limits.timeoutMs);
    if (limits.signal !== null && limits.signal.aborted) throw createAbortedError(filePath);
  } catch (error) {
    if (timedOut) throw createTimeoutError(filePath, limits.timeoutMs);
    if (limits.signal !== null && limits.signal.aborted) throw createAbortedError(filePath);
    if (isSourceDecodeError(error)) throw error;
    throw normalizeReadError(error, filePath);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (limits.signal !== null) limits.signal.removeEventListener('abort', onAbort);
    if (!stream.destroyed) {
      try {
        stream.destroy();
      } catch (error) {
        /* ignore */
      }
    }
  }
}

/**
 * @param {unknown} error
 * @param {string} filePath
 */
function normalizeReadError(error, filePath) {
  if (isSourceDecodeError(error)) return error;
  const code = error && typeof error === 'object' ? String(error.code || '') : '';
  if (code === 'ENOENT') {
    return createZstdError(
      'SOURCE_NOT_FOUND',
      `Source file not found: ${filePath}`,
      { filePath, cause: error },
    );
  }
  return createZstdError(
    'SOURCE_READ_FAILED',
    `Failed to read source file ${filePath}: ${messageOf(error)}`,
    { filePath, cause: error },
  );
}

/**
 * @param {string} filePath
 */
function createAbortedError(filePath) {
  return createZstdError(
    'SOURCE_ABORTED',
    `Reading source was aborted: ${filePath}`,
    { filePath },
  );
}

/**
 * @param {string} filePath
 * @param {number} timeoutMs
 */
function createTimeoutError(filePath, timeoutMs) {
  return createZstdError(
    'SOURCE_TIMEOUT',
    `Reading ${filePath} exceeded the ${timeoutMs} ms timeout.`,
    { filePath, timeoutMs },
  );
}

// ---------------------------------------------------------------------------
// Shared chunk stream across every descriptor file
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   files: Array<{ path: string, format: string }>,
 * }} info
 * @param {{ maxBytes: number, maxLineBytes: number, timeoutMs: number, deadline: number, signal: AbortSignal | null }} limits
 * @param {Record<string, any>} decoderOptions
 * @param {(index: number) => void} [onFileStart]
 * @returns {AsyncGenerator<Buffer, void, void>}
 */
async function* readSourceChunks(info, limits, decoderOptions, onFileStart) {
  let remainingBytes = limits.maxBytes;
  let lastByte = 0x0a;

  for (let fileIndex = 0; fileIndex < info.files.length; fileIndex += 1) {
    onFileStart?.(fileIndex);
    const file = info.files[fileIndex];
    const hasFollowingFile = fileIndex < info.files.length - 1;
    const timeoutMs = remainingTimeoutMs(limits);
    if (limits.timeoutMs > 0 && timeoutMs <= 0) {
      throw createTimeoutError(file.path, limits.timeoutMs);
    }

    const fileBudget = remainingBytes > 0 ? remainingBytes : 1;

    if (file.format === 'jsonl.zstd') {
      const zstdOptions = {
        ...decoderOptions,
        maxDecompressedBytes: fileBudget,
        maxLineBytes: limits.maxLineBytes,
        timeoutMs,
        signal: limits.signal,
      };
      for await (const chunk of readZstdChunks(file.path, zstdOptions)) {
        remainingBytes -= chunk.length;
        if (remainingBytes < 0) {
          throw createZstdError(
            'SOURCE_TOO_LARGE',
            `Source exceeds the ${limits.maxBytes} byte limit: ${file.path}`,
            { filePath: file.path, maxBytes: limits.maxBytes },
          );
        }
        if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
        yield chunk;
      }
    } else {
      const plainOptions = {
        maxBytes: fileBudget,
        timeoutMs,
        signal: limits.signal,
      };
      for await (const chunk of readPlainChunks(file.path, plainOptions)) {
        remainingBytes -= chunk.length;
        if (remainingBytes < 0) {
          throw createZstdError(
            'SOURCE_TOO_LARGE',
            `Source exceeds the ${limits.maxBytes} byte limit: ${file.path}`,
            { filePath: file.path, maxBytes: limits.maxBytes },
          );
        }
        if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
        yield chunk;
      }
    }

    // Never glue the last line of one transcript onto the first line of the
    // next: insert a separator only *between* files, never after the last one,
    // so a single-file / final-file read stays byte-exact.
    if (hasFollowingFile && lastByte !== 0x0a) {
      lastByte = 0x0a;
      yield Buffer.from('\n');
    }
  }
}

// ---------------------------------------------------------------------------
// Public reader API
// ---------------------------------------------------------------------------

/**
 * Stream a descriptor's source as non-empty lines, in `sourcePaths` order.
 *
 * Bounded by `maxBytes` (default 64 MiB total), `maxLineBytes` (8 MiB),
 * `timeoutMs` (30 s) and `signal`. `.jsonl.zstd` files go through the zstd
 * decoder; without a decoder this rejects with `ZSTD_DECODER_UNAVAILABLE`
 * (`status: 'degraded'`, `retryable: true`) before yielding anything.
 *
 * @param {{
 *   provider?: 'dsh' | 'agy' | 'codex',
 *   sessionId?: string,
 *   sourcePath?: string,
 *   sourcePaths?: string[],
 *   sourceFormat?: 'json' | 'jsonl' | 'jsonl.zstd',
 *   sourceMtimeMs?: number,
 *   sourceSize?: number,
 *   sourceFingerprint?: string,
 *   workspaceRoot?: string | null,
 * }} descriptor
 * @param {{
 *   maxBytes?: number,
 *   maxLineBytes?: number,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   maxConcurrency?: number,
 *   zstd?: Record<string, any>,
 *   zstdBin?: string,
 *   zlibModule?: any,
 *   execPath?: string,
 *   disableNative?: boolean,
 *   disableCli?: boolean,
 *   onFileStart?: (index: number) => void,
 * }} [options]
 * @returns {AsyncGenerator<string, void, void>}
 */
export async function* readSourceLines(descriptor, options = {}) {
  const info = normalizeDescriptor(descriptor);
  const limits = resolveSourceLimits(options, 'lines');
  const decoderOptions = buildDecoderOptions(options);
  const capability = ensureZstdCapability(info.files, decoderOptions);
  if (capability !== null) decoderOptions.capability = capability;

  const chunks = readSourceChunks(info, limits, decoderOptions, options.onFileStart);
  for await (const line of splitLines(chunks, limits.maxLineBytes)) {
    if (line.trim() === '') continue;
    yield line;
  }
}

/**
 * Read only the head of a descriptor's source: at most `maxBytes` (default
 * 128 KiB) or `maxLines` (default 64), then close the stream / terminate the
 * registered CLI child before returning.
 *
 * Result shape:
 *   { provider, sessionId, sourceFormat, sourcePaths, sources,
 *     workspaceRoot, workspaceRoots, metadataComplete,
 *     text, lines, lineCount, bytes, truncated, maxBytes, maxLines }
 *
 * @param {Parameters<typeof readSourceLines>[0]} descriptor
 * @param {Parameters<typeof readSourceLines>[1] & { maxLines?: number }} [options]
 * @returns {Promise<{
 *   provider: string | null,
 *   sessionId: string,
 *   sourceFormat: string,
 *   sourcePaths: string[],
 *   sources: Array<{ path: string, format: string }>,
 *   workspaceRoot: string | null,
 *   workspaceRoots: string[],
 *   metadataComplete?: boolean,
 *   text: string,
 *   lines: string[],
 *   lineCount: number,
 *   bytes: number,
 *   truncated: boolean,
 *   maxBytes: number,
 *   maxLines: number,
 * }>}
 */
export async function readSourceHead(descriptor, options = {}) {
  const info = normalizeDescriptor(descriptor);
  const limits = resolveSourceLimits(options, 'head');
  const decoderOptions = buildDecoderOptions(options);
  const capability = ensureZstdCapability(info.files, decoderOptions);
  if (capability !== null) decoderOptions.capability = capability;

  const readLimits = { ...limits, maxBytes: limits.maxBytes + HEAD_READ_SLACK_BYTES };
  const iterator = readSourceChunks(info, readLimits, decoderOptions)[Symbol.asyncIterator]();
  const buffers = [];
  let bytes = 0;
  let newlineCount = 0;
  let limitHit = false;

  try {
    while (true) {
      const step = await iterator.next();
      if (step.done) break;

      const chunk = step.value;
      if (chunk.length === 0) continue;

      const remaining = limits.maxBytes - bytes;
      if (remaining <= 0) {
        limitHit = true;
        break;
      }

      if (chunk.length > remaining) {
        const slice = chunk.subarray(0, remaining);
        buffers.push(Buffer.from(slice));
        bytes += slice.length;
        newlineCount += countNewlines(slice);
        limitHit = true;
        break;
      }

      buffers.push(Buffer.from(chunk));
      bytes += chunk.length;
      newlineCount += countNewlines(chunk);

      if (bytes >= limits.maxBytes) {
        limitHit = true;
        break;
      }
      if (newlineCount >= limits.maxLines) {
        limitHit = true;
        break;
      }
    }
  } finally {
    if (typeof iterator.return === 'function') {
      try {
        await iterator.return();
      } catch (error) {
        /* early close is best-effort; the limit already decided the result */
      }
    }
  }

  const raw = Buffer.concat(buffers, bytes);
  const allLines = raw.toString('utf8').split(/\r?\n/);
  const lines = [];
  for (const line of allLines) {
    if (lines.length >= limits.maxLines) {
      limitHit = true;
      break;
    }
    if (line.trim() === '') continue;
    lines.push(line);
  }

  const sourceFormat = info.declaredFormat
    || (info.files.length === 1 ? info.files[0].format : 'jsonl');

  return {
    provider: info.provider,
    sessionId: info.sessionId,
    sourceFormat,
    sourcePaths: info.files.map((file) => file.path),
    sources: info.files.map((file) => ({ path: file.path, format: file.format })),
    workspaceRoot: info.workspaceRoot,
    workspaceRoots: info.workspaceRoots,
    ...(info.metadataComplete === undefined ? {} : { metadataComplete: info.metadataComplete }),
    text: lines.join('\n'),
    lines,
    lineCount: lines.length,
    bytes,
    truncated: limitHit,
    maxBytes: limits.maxBytes,
    maxLines: limits.maxLines,
  };
}

/**
 * Bounded full-text read (default 64 MiB). Throws `SOURCE_TOO_LARGE` rather
 * than truncating silently.
 *
 * @param {Parameters<typeof readSourceLines>[0]} descriptor
 * @param {Parameters<typeof readSourceLines>[1]} [options]
 * @returns {Promise<string>}
 */
export async function readSourceText(descriptor, options = {}) {
  const info = normalizeDescriptor(descriptor);
  const limits = resolveSourceLimits(options, 'text');
  const decoderOptions = buildDecoderOptions(options);
  const capability = ensureZstdCapability(info.files, decoderOptions);
  if (capability !== null) decoderOptions.capability = capability;

  const iterator = readSourceChunks(info, limits, decoderOptions)[Symbol.asyncIterator]();
  const buffers = [];
  let total = 0;

  try {
    while (true) {
      const step = await iterator.next();
      if (step.done) break;
      const chunk = step.value;
      total += chunk.length;
      if (total > limits.maxBytes) {
        throw createZstdError(
          'SOURCE_TOO_LARGE',
          `Source exceeds the ${limits.maxBytes} byte limit.`,
          { maxBytes: limits.maxBytes },
        );
      }
      buffers.push(Buffer.from(chunk));
    }
  } finally {
    if (typeof iterator.return === 'function') {
      try {
        await iterator.return();
      } catch (error) {
        /* early close is best-effort */
      }
    }
  }

  return Buffer.concat(buffers, total).toString('utf8');
}

/**
 * @param {Buffer} buffer
 * @returns {number}
 */
function countNewlines(buffer) {
  let count = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0x0a) count += 1;
  }
  return count;
}
