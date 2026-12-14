/**
 * Dialogue archive locking + atomic writes.
 *
 * Zero npm dependencies. Node >= 20.
 *
 * Two independent mechanisms live here:
 *
 *   1. Locking
 *        - in-process single-flight / async mutex queue (same process, same path)
 *        - cross-process exclusive file lock via `fs.promises.open(lockPath, 'wx')`
 *          holding `{ pid, hostname, token, acquiredAt, expiresAt }`
 *        - stale lock reclaim: an expired `expiresAt`, or a file older than
 *          `staleMs` whose payload is corrupt/expired, is reclaimed safely
 *        - `withOrderedLocks()` — canonicalize, dedupe and sort lexicographically so
 *          a session lock plus the index lock are always taken in one global order
 *          (deadlock free), released in reverse order
 *
 *   2. Atomic persistence
 *        - `atomicWriteFile()` — same-directory unique temp file, `fh.sync()`, then
 *          `rename()`. The live target is never deleted first. On Windows the rename
 *          is retried with exponential backoff + jitter for `EPERM`/`EBUSY`/`EACCES`
 *          (antivirus / search indexer holding a transient handle). Exhausted retries
 *          clean up the temp file and throw, leaving the previous file fully intact.
 *        - optional `backupPath` keeps the last known-good copy.
 *
 * @module core/dialogue-lock
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default budget for waiting on a held lock, in ms. */
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

/** Default age at which a lock file is considered abandoned, in ms. */
export const DEFAULT_STALE_MS = 30_000;

/** Default expiry written into the lock payload, in ms. */
export const DEFAULT_LOCK_TTL_MS = 30_000;

/** Attempts for a Windows rename hitting a transient handle error. */
export const DEFAULT_RENAME_MAX_RETRIES = 6;

/** Base backoff for the rename retry loop, in ms. */
export const DEFAULT_RENAME_BASE_DELAY_MS = 12;

/** Rename errors that are transient on Windows and worth retrying. */
export const TRANSIENT_RENAME_CODES = Object.freeze(['EPERM', 'EBUSY', 'EACCES']);

/** Suffix used for lock files. */
export const LOCK_FILE_SUFFIX = '.lock';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @returns {number} epoch ms */
function now() {
  return Date.now();
}

/** @returns {string} */
export function createLockToken() {
  return `${process.pid}-${now()}-${randomBytes(8).toString('hex')}`;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  const budget = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  return new Promise((resolve) => setTimeout(resolve, budget));
}

/**
 * Exponential backoff with jitter (half fixed, half random).
 *
 * @param {number} attempt zero-based attempt index
 * @param {number} [baseMs]
 * @param {number} [capMs]
 * @returns {number} delay in ms, always >= 1
 */
export function backoffWithJitter(attempt, baseMs = DEFAULT_RENAME_BASE_DELAY_MS, capMs = 500) {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  const half = Math.max(1, Math.floor(exp / 2));
  const jitter = Math.random() * half;
  return Math.max(1, Math.floor(half + jitter));
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTransientRenameError(value) {
  if (!value || typeof value !== 'object') return false;
  const code = /** @type {{ code?: unknown }} */ (value).code;
  return typeof code === 'string' && TRANSIENT_RENAME_CODES.includes(code);
}

/**
 * Canonicalize a path for dedupe / ordering / dedup keys.
 *
 * @param {unknown} filePath
 * @returns {string} absolute path
 */
export function canonicalLockPath(filePath) {
  const raw = filePath == null ? '' : String(filePath).trim();
  if (raw === '') throw new TypeError('path must be a non-empty string');
  return path.resolve(raw);
}

/** @deprecated alias kept for symmetry with index callers */
export const canonicalPath = canonicalLockPath;

// ---------------------------------------------------------------------------
// In-process mutex (single-flight per path)
// ---------------------------------------------------------------------------

/** @type {Map<string, Promise<void>>} */
const inProcessTails = new Map();

/**
 * Acquire an explicit-release in-process mutex for `key`.
 *
 * The returned release function is idempotent.
 *
 * @param {string} key
 * @returns {Promise<() => void>}
 */
export async function acquireInProcessMutex(key) {
  const canonical = canonicalLockPath(key);
  const previous = inProcessTails.get(canonical) ?? Promise.resolve();
  /** @type {() => void} */
  let releaseHeld = () => {};
  const held = new Promise((resolve) => {
    releaseHeld = () => resolve(undefined);
  });
  const mine = previous.catch(() => undefined).then(() => held);
  inProcessTails.set(canonical, mine);

  // Wait until every earlier holder has released.
  await previous.catch(() => undefined);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseHeld();
    void mine
      .catch(() => undefined)
      .then(() => {
        if (inProcessTails.get(canonical) === mine) inProcessTails.delete(canonical);
      });
  };
}

/**
 * Run `fn` exclusively inside this process for `key`.
 *
 * Reentrancy is *not* granted: never await a second in-process lock for the same
 * key from inside `fn` (self-deadlock). Use `withOrderedLocks()` instead.
 *
 * @template T
 * @param {string} key
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withInProcessLock(key, fn) {
  const release = await acquireInProcessMutex(key);
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Number of currently tracked in-process lock keys (diagnostic helper).
 *
 * @returns {number}
 */
export function inProcessLockDepth() {
  return inProcessTails.size;
}

// ---------------------------------------------------------------------------
// Cross-process file lock
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} FileLockHandle
 * @property {string} path
 * @property {string} token
 * @property {number} pid
 * @property {string} hostname
 * @property {number} acquiredAt epoch ms
 * @property {number} expiresAt epoch ms
 */

/**
 * Build the `LOCK_TIMEOUT` error.
 *
 * @param {string} lockPath
 * @param {number} timeoutMs
 * @param {unknown} [cause]
 * @returns {Error & { code: string, lockPath: string, timeoutMs: number, cause?: unknown }}
 */
function lockTimeoutError(lockPath, timeoutMs, cause) {
  const error = /** @type {any} */ (new Error(`timed out after ${timeoutMs}ms waiting for lock ${lockPath}`));
  error.code = 'LOCK_TIMEOUT';
  error.lockPath = lockPath;
  error.timeoutMs = timeoutMs;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isLockTimeoutError(value) {
  return Boolean(value && typeof value === 'object' && /** @type {{ code?: unknown }} */ (value).code === 'LOCK_TIMEOUT');
}

/**
 * Read + parse a lock file without throwing.
 *
 * @param {string} lockPath
 * @returns {Promise<{ raw: string | null, payload: Record<string, any> | null, mtimeMs: number | null, missing: boolean }>}
 */
async function inspectLockFile(lockPath) {
  try {
    const [raw, stat] = await Promise.all([fsp.readFile(lockPath, 'utf8'), fsp.stat(lockPath)]);
    /** @type {Record<string, any> | null} */
    let payload = null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = /** @type {Record<string, any>} */ (parsed);
      }
    } catch {
      payload = null;
    }
    return { raw, payload, mtimeMs: stat.mtimeMs, missing: false };
  } catch {
    return { raw: null, payload: null, mtimeMs: null, missing: true };
  }
}

/**
 * Parse an epoch-ms timestamp from a lock payload.
 *
 * The on-disk payload stores ISO-8601 strings (`expiresAt`, `acquiredAt`) while
 * tests and older writers may use raw numbers, so both must be accepted.
 *
 * @param {unknown} value
 * @returns {number} epoch ms, or NaN when unusable
 */
export function parseLockTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : Number.NaN;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return Number.NaN;
    const numeric = Number(text);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Decide whether an existing lock may be reclaimed.
 *
 * Reclaim when the payload's `expiresAt` is past (ISO string or epoch number), or
 * when the lock file is older than `staleMs` and its payload is corrupt or carries
 * no usable expiry. An intact, unexpired, recently-touched payload is treated as
 * live and is never stolen.
 *
 * @param {{ payload: Record<string, any> | null, mtimeMs: number | null, missing: boolean }} inspected
 * @param {number} [staleMs]
 * @param {number} [atMs]
 * @returns {{ stale: boolean, reason: string }}
 */
export function evaluateLockStaleness(inspected, staleMs = DEFAULT_STALE_MS, atMs = now()) {
  if (!inspected || inspected.missing) return { stale: true, reason: 'missing' };
  const payload = inspected.payload;
  const mtimeMs = typeof inspected.mtimeMs === 'number' ? inspected.mtimeMs : null;
  const ageMs = mtimeMs == null ? Number.POSITIVE_INFINITY : atMs - mtimeMs;

  if (!payload) {
    return ageMs > staleMs
      ? { stale: true, reason: 'corrupt+aged' }
      : { stale: false, reason: 'corrupt+fresh' };
  }

  const expiresAt = parseLockTimestamp(payload.expiresAt);
  if (Number.isFinite(expiresAt)) {
    if (atMs > expiresAt) return { stale: true, reason: 'expired' };
    if (ageMs > staleMs) {
      // Expiry claims live, but the file has not been touched for far longer than TTL.
      return { stale: true, reason: 'aged' };
    }
    return { stale: false, reason: 'held' };
  }
  return ageMs > staleMs
    ? { stale: true, reason: 'no-expiry+aged' }
    : { stale: false, reason: 'no-expiry+fresh' };
}

/**
 * Remove a stale lock, but only while its bytes still match what we inspected.
 *
 * This narrows the race in which two reclaimers both delete and one of them then
 * destroys the *new* lock another process just acquired.
 *
 * @param {string} lockPath
 * @param {string | null} expectedRaw
 * @returns {Promise<boolean>} true when this call removed the stale file
 */
async function reclaimStaleLock(lockPath, expectedRaw) {
  try {
    if (expectedRaw != null) {
      const current = await fsp.readFile(lockPath, 'utf8').catch(() => null);
      if (current !== expectedRaw) return false;
    }
    await fsp.unlink(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire the cross-process exclusive lock at `lockPath`.
 *
 * @param {string} lockPath
 * @param {{
 *   timeoutMs?: number,
 *   staleMs?: number,
 *   ttlMs?: number,
 *   pollMs?: number,
 *   token?: string,
 *   now?: () => number,
 *   onStaleReclaim?: (info: { lockPath: string, reason: string }) => void,
 * }} [options]
 * @returns {Promise<FileLockHandle>}
 */
export async function acquireFileLock(lockPath, options = {}) {
  const target = canonicalLockPath(lockPath);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(options.staleMs) ? Number(options.staleMs) : DEFAULT_STALE_MS;
  const ttlMs = Number.isFinite(options.ttlMs) ? Number(options.ttlMs) : DEFAULT_LOCK_TTL_MS;
  const minPoll = Number.isFinite(options.pollMs) ? Math.max(1, Number(options.pollMs)) : 5;
  const clock = typeof options.now === 'function' ? options.now : now;
  const startedAt = clock();
  const token = typeof options.token === 'string' && options.token !== '' ? options.token : createLockToken();

  await fsp.mkdir(path.dirname(target), { recursive: true });

  /** @type {FileLockHandle} */
  const handle = {
    path: target,
    token,
    pid: process.pid,
    hostname: os.hostname(),
    acquiredAt: clock(),
    expiresAt: clock() + ttlMs,
  };

  let attempt = 0;
  for (;;) {
    const acquiredAtMs = clock();
    handle.acquiredAt = acquiredAtMs;
    handle.expiresAt = acquiredAtMs + ttlMs;
    const payload = `${JSON.stringify({
      pid: handle.pid,
      hostname: handle.hostname,
      token: handle.token,
      acquiredAt: new Date(handle.acquiredAt).toISOString(),
      expiresAt: new Date(handle.expiresAt).toISOString(),
    })}\n`;

    /** @type {import('node:fs/promises').FileHandle | null} */
    let fh = null;
    try {
      // 'wx' is atomic: exactly one creator wins across processes.
      fh = await fsp.open(target, 'wx');
      await fh.writeFile(payload, 'utf8');
      await fh.sync().catch(() => undefined);
      return handle;
    } catch (error) {
      const code = /** @type {{ code?: string }} */ (error)?.code;
      if (code !== 'EEXIST') throw error;
    } finally {
      if (fh) await fh.close().catch(() => undefined);
    }

    // Held by someone else: reclaim if stale, otherwise back off and retry.
    const inspected = await inspectLockFile(target);
    const staleness = evaluateLockStaleness(inspected, staleMs, clock());
    if (staleness.stale) {
      if (await reclaimStaleLock(target, inspected.raw)) {
        try {
          options.onStaleReclaim?.({ lockPath: target, reason: staleness.reason });
        } catch {
          /* an observer must never break the lock loop */
        }
        continue;
      }
    }

    const elapsed = clock() - startedAt;
    if (elapsed >= timeoutMs) throw lockTimeoutError(target, timeoutMs);
    attempt += 1;
    const delay = Math.min(
      Math.max(minPoll, backoffWithJitter(attempt, Math.max(minPoll, 4), 200)),
      Math.max(minPoll, timeoutMs - elapsed),
    );
    await sleep(delay);
  }
}

/**
 * Release a lock. Only unlinks when the on-disk token still matches this holder,
 * so a lock reclaimed and re-acquired by someone else is never destroyed.
 *
 * @param {FileLockHandle | string | null | undefined} handleOrPath
 * @param {{ token?: string }} [options]
 * @returns {Promise<boolean>} true when this call removed the lock file
 */
export async function releaseFileLock(handleOrPath, options = {}) {
  if (!handleOrPath) return false;
  const isHandle = typeof handleOrPath === 'object';
  const rawPath = isHandle ? /** @type {FileLockHandle} */ (handleOrPath).path : handleOrPath;
  const token = isHandle ? /** @type {FileLockHandle} */ (handleOrPath).token : options.token;
  let target;
  try {
    target = canonicalLockPath(rawPath);
  } catch {
    return false;
  }
  try {
    if (token != null) {
      const inspected = await inspectLockFile(target);
      if (inspected.missing) return false;
      const diskToken = inspected.payload && typeof inspected.payload.token === 'string' ? inspected.payload.token : null;
      if (diskToken !== token) return false; // someone else's newer lock: leave it alone
    }
    await fsp.unlink(target);
    return true;
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Run `fn` while holding the file lock at `lockPath`.
 *
 * Combines the in-process single-flight queue with the cross-process file lock so
 * same-process callers queue cheaply instead of spinning on `wx`.
 *
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T> | T} fn
 * @param {{
 *   timeoutMs?: number, staleMs?: number, ttlMs?: number, pollMs?: number, now?: () => number,
 *   onStaleReclaim?: (info: { lockPath: string, reason: string }) => void,
 * } & { inProcessLock?: boolean }} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, options = {}) {
  const target = canonicalLockPath(lockPath);
  const run = async () => {
    const handle = await acquireFileLock(target, options);
    try {
      return await fn();
    } finally {
      await releaseFileLock(handle).catch(() => undefined);
    }
  };
  if (options.inProcessLock === false) return run();
  return withInProcessLock(target, run);
}

/**
 * Resolve the lock path guarding one archived session.
 *
 * Mirrors the exporter's archive layout `<archiveRoot>/<provider>/<safeSessionId>/`
 * but keeps locks in a sibling `locks/` directory so they never collide with
 * `dialogue.md` / `manifest.json` and one directory can hold many session locks.
 *
 * @param {string} archiveRoot
 * @param {string} provider
 * @param {string} sessionId
 * @returns {string}
 */
export function resolveSessionLockPath(archiveRoot, provider, sessionId) {
  const root = canonicalLockPath(archiveRoot);
  const providerSegment =
    String(provider == null ? '' : provider)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/_+/g, '_')
      .slice(0, 32) || 'unknown';
  const rawSession = String(sessionId == null ? '' : sessionId).trim();
  let sessionSegment = rawSession.replace(/[^A-Za-z0-9._-]+/g, '_');
  sessionSegment = sessionSegment.replace(/\.{2,}/g, '_').replace(/^\.+/, '');
  sessionSegment = sessionSegment.replace(/_+/g, '_').replace(/[._-]+$/, '').slice(0, 96);
  if (sessionSegment === '') sessionSegment = 'unknown';
  return path.join(root, providerSegment, 'locks', `${sessionSegment}${LOCK_FILE_SUFFIX}`);
}

/**
 * Run `fn` while holding one session's exclusive lock.
 *
 * @template T
 * @param {string} archiveRoot
 * @param {string} provider
 * @param {string} sessionId
 * @param {() => Promise<T> | T} fn
 * @param {object} [options]
 * @returns {Promise<T>}
 */
export async function withSessionLock(archiveRoot, provider, sessionId, fn, options = {}) {
  return withFileLock(resolveSessionLockPath(archiveRoot, provider, sessionId), fn, options);
}

/**
 * Acquire several locks in one canonical order so deadlock is structurally
 * impossible: resolve, dedupe, sort lexicographically, take in that order, then
 * release in reverse order from a single `finally`.
 *
 * @template T
 * @param {string[]} lockPaths
 * @param {() => Promise<T> | T} fn
 * @param {{
 *   timeoutMs?: number, staleMs?: number, ttlMs?: number, pollMs?: number, now?: () => number,
 *   onStaleReclaim?: (info: { lockPath: string, reason: string }) => void,
 * } & { inProcessLock?: boolean }} [options]
 * @returns {Promise<T>}
 */
export async function withOrderedLocks(lockPaths, fn, options = {}) {
  const list = Array.isArray(lockPaths) ? lockPaths : [lockPaths];
  const unique = [
    ...new Set(list.filter((value) => value != null && String(value).trim() !== '').map(canonicalLockPath)),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (unique.length === 0) return fn();

  /** @type {Array<() => void>} */
  const inProcessReleases = [];
  /** @type {FileLockHandle[]} */
  const held = [];

  const releaseAll = async () => {
    for (let index = held.length - 1; index >= 0; index -= 1) {
      await releaseFileLock(held[index]).catch(() => undefined);
    }
    held.length = 0;
    for (let index = inProcessReleases.length - 1; index >= 0; index -= 1) inProcessReleases[index]();
    inProcessReleases.length = 0;
  };

  try {
    if (options.inProcessLock !== false) {
      for (const lockPath of unique) {
        inProcessReleases.push(await acquireInProcessMutex(lockPath));
      }
    }
    for (const lockPath of unique) {
      held.push(await acquireFileLock(lockPath, options));
    }
  } catch (error) {
    await releaseAll();
    throw error;
  }

  try {
    return await fn();
  } finally {
    await releaseAll();
  }
}

// ---------------------------------------------------------------------------
// Atomic write (Windows-safe)
// ---------------------------------------------------------------------------

/**
 * Read a UTF-8 file, returning `null` when it does not exist.
 *
 * @param {string} filePath
 * @returns {Promise<string | null>}
 */
async function readFileIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Write `content` to `filePath` atomically.
 *
 * Steps: mkdir -> unique same-directory temp file -> `fh.writeFile` -> `fh.sync()`
 * -> `fh.close()` -> optional backup of the live file -> `rename`. A rename failing
 * with a transient Windows code is retried with exponential backoff + jitter; when
 * retries are exhausted the temp file is removed and the error rethrown, leaving the
 * live file untouched. The live target is **never** deleted before the rename.
 *
 * @param {string} filePath
 * @param {string | Uint8Array} content
 * @param {{
 *   backupPath?: string,
 *   renameImpl?: (from: string, to: string) => Promise<void>,
 *   maxRetries?: number,
 *   retryBaseDelayMs?: number,
 *   encoding?: BufferEncoding,
 *   fsync?: boolean,
 *   mkdirp?: boolean,
 * }} [options]
 * @returns {Promise<{ filePath: string, bytes: number, backupPath: string | null, renameAttempts: number }>}
 */
export async function atomicWriteFile(filePath, content, options = {}) {
  const target = canonicalLockPath(filePath);
  const dir = path.dirname(target);
  if (options.mkdirp !== false) await fsp.mkdir(dir, { recursive: true });

  const renameImpl = typeof options.renameImpl === 'function' ? options.renameImpl : fsp.rename;
  const maxRetries = Number.isFinite(options.maxRetries)
    ? Math.max(0, Math.floor(Number(options.maxRetries)))
    : DEFAULT_RENAME_MAX_RETRIES;
  const baseDelay = Number.isFinite(options.retryBaseDelayMs)
    ? Math.max(0, Number(options.retryBaseDelayMs))
    : DEFAULT_RENAME_BASE_DELAY_MS;
  const encoding = options.encoding ?? 'utf8';
  const buffer = typeof content === 'string' ? Buffer.from(content, encoding) : Buffer.from(content ?? '');

  const tmpPath = `${target}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;

  try {
    const fh = await fsp.open(tmpPath, 'wx');
    try {
      await fh.writeFile(buffer);
      if (options.fsync !== false) await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (error) {
    await fsp.unlink(tmpPath).catch(() => undefined);
    throw error;
  }

  // Optional rolling backup of the last known-good file, taken before the swap.
  /** @type {string | null} */
  let backupPath = null;
  if (typeof options.backupPath === 'string' && options.backupPath.trim() !== '') {
    const resolvedBackup = canonicalLockPath(options.backupPath);
    const live = await readFileIfExists(target).catch(() => null);
    if (live != null) {
      try {
        await fsp.copyFile(target, resolvedBackup);
        backupPath = resolvedBackup;
      } catch {
        try {
          await fsp.writeFile(resolvedBackup, live, encoding);
          backupPath = resolvedBackup;
        } catch {
          // A backup failure must never corrupt or block the primary write.
          backupPath = null;
        }
      }
    }
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(tmpPath, target);
      return { filePath: target, bytes: buffer.length, backupPath, renameAttempts: attempt + 1 };
    } catch (error) {
      if (!isTransientRenameError(error) || attempt >= maxRetries) {
        await fsp.unlink(tmpPath).catch(() => undefined);
        if (error && typeof error === 'object') {
          const wrapped = /** @type {any} */ (error);
          wrapped.tmpPath = tmpPath;
          wrapped.targetPath = target;
          wrapped.renameAttempts = attempt + 1;
        }
        throw error;
      }
      await sleep(backoffWithJitter(attempt, baseDelay));
    }
  }
}

/**
 * Lock path guarding an index file (`<indexPath>.lock`).
 *
 * @param {string} indexPath
 * @returns {string}
 */
export function lockPathFor(indexPath) {
  return `${canonicalLockPath(indexPath)}${LOCK_FILE_SUFFIX}`;
}

export default {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STALE_MS,
  DEFAULT_LOCK_TTL_MS,
  DEFAULT_RENAME_MAX_RETRIES,
  TRANSIENT_RENAME_CODES,
  LOCK_FILE_SUFFIX,
  createLockToken,
  sleep,
  backoffWithJitter,
  canonicalLockPath,
  parseLockTimestamp,
  acquireInProcessMutex,
  withInProcessLock,
  inProcessLockDepth,
  acquireFileLock,
  releaseFileLock,
  isLockTimeoutError,
  evaluateLockStaleness,
  withFileLock,
  withOrderedLocks,
  withSessionLock,
  resolveSessionLockPath,
  atomicWriteFile,
  lockPathFor,
};
