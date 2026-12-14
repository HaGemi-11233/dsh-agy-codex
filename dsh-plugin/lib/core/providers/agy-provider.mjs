/**
 * agy-provider.mjs -- Antigravity (AGY) provider adapter (Wave 0 / Chunk 0D).
 *
 * Frozen `ProviderAdapter` surface:
 *
 *   createAgyProvider(options?) -> {
 *     id: 'agy',
 *     discover(options?)               -> Promise<SourceDescriptor[]>,
 *     resolveById(sessionId, options?) -> Promise<SourceDescriptor | null>,
 *   }
 *
 * One AGY conversation is a **set** of files, not one file:
 *   <brain>/<sessionId>/transcript_full.jsonl
 *   <brain>/<sessionId>/transcript.jsonl
 *   <brain>/<sessionId>/transcript_*.jsonl
 *   <brain>/<sessionId>/.system_generated/logs/transcript*.jsonl
 *
 * Therefore the descriptor carries an ordered `sourcePaths`, a **set**
 * fingerprint via `computeSourceFingerprint(sourcePaths)` (stable regardless of
 * directory enumeration order, but sensitive to *any* member being rewritten),
 * `sourceSize` as the total byte count and `sourceMtimeMs` as the newest mtime.
 * `sourcePath` is the primary member: `transcript_full.jsonl` outranks
 * `transcript.jsonl`, which outranks everything else.
 *
 * Root resolution: `options.agyHome` -> `env.DSH_BRIDGE_AGY_HOME` ->
 * `~/.gemini/antigravity`, with `<agyHome>/brain` as the scan root. Because
 * `session-resolver.mjs` interprets the same env var as `~/.gemini` (and then
 * joins `antigravity/brain`), a home whose `brain` directory is missing but
 * which contains `antigravity/brain` resolves to the nested layout.
 *
 * Zero external dependencies; Node 20+. `sessionId` is validated as one safe
 * path segment and the resolved paths are containment-checked.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  computeSourceFingerprint,
  detectSourceFormat,
  readSourceHead,
} from '../dialogue-source-reader.mjs';
import { normalizeWorkspacePath } from '../dialogue-workspace-policy.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const AGY_PROVIDER_ID = 'agy';
export const AGY_HOME_ENV = 'DSH_BRIDGE_AGY_HOME';
export const AGY_DEFAULT_MAX_ENTRIES = 20_000;

const PROVIDER = AGY_PROVIDER_ID;
const MAX_SESSION_ID_LENGTH = 120;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** Every member of an AGY transcript set. */
const TRANSCRIPT_PATTERN = /^transcript.*\.jsonl$/i;
/** `<id>/transcript.jsonl` .. `<id>/.system_generated/logs/transcript.jsonl`. */
const TRANSCRIPT_SCAN_MAX_DEPTH = 3;
/** Only the head of a source is inspected to sniff its `cwd`. */
const HEAD_LINES = 32;
const DISCOVERY_TRUNCATED = Symbol.for('dsh.dialogue.discoveryTruncated');

// ---------------------------------------------------------------------------
// Small helpers (kept local so this adapter loads standalone)
// ---------------------------------------------------------------------------

/** @param {unknown} value @returns {string} */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value @returns {Record<string, any>} */
function toOptions(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function toPositiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

/** @param {unknown} value @returns {boolean} */
function isSafeSessionId(value) {
  const text = asText(value).trim();
  if (text === '' || text.length > MAX_SESSION_ID_LENGTH) return false;
  if (text === '.' || text === '..') return false;
  if (text.includes('/') || text.includes('\\') || text.includes('\0')) return false;
  return SESSION_ID_PATTERN.test(text);
}

/** @param {string} dir @returns {{ ok: true, entries: import('node:fs').Dirent[] } | { ok: false, code: string }} */
function readDirectory(dir) {
  try {
    return { ok: true, entries: fs.readdirSync(dir, { withFileTypes: true }) };
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'UNREADABLE';
    return { ok: false, code };
  }
}

/** @param {string} target @returns {{ size: number, mtimeMs: number } | null} */
function statFile(target) {
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile()) return null;
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/** @param {string} target @returns {boolean} */
function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} filePath @param {string} rootPath @returns {boolean} */
function isWithinRoot(filePath, rootPath) {
  const resolvedFile = path.resolve(filePath);
  const resolvedRoot = path.resolve(rootPath);
  const boundary = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  return resolvedFile.startsWith(boundary);
}

/**
 * Sniff the owning workspace out of a source head: a `<cwd>` tag or a JSON
 * `cwd` key, retried once on an escaped copy (`\\"cwd\\"`), which is how AGY
 * metadata wraps a Windows path inside another JSON string.
 *
 * @param {string} text @returns {string}
 */
function sniffWorkspaceRoot(text) {
  const head = asText(text);
  if (head === '') return '';
  const direct = sniffPlain(head);
  if (direct !== '') return direct;
  const unescaped = head.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  if (unescaped !== head) return sniffPlain(unescaped);
  return '';
}

/** @param {string} text @returns {string} */
function sniffPlain(text) {
  const tag = text.match(/<cwd>\s*([^<]{2,4096}?)\s*<\/cwd>/i);
  if (tag) return tag[1].trim();
  const quoted = text.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (quoted) return quoted[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"').trim();
  return '';
}

// ---------------------------------------------------------------------------
// Root resolution
// ---------------------------------------------------------------------------

/**
 * `options.agyHome` -> `env.DSH_BRIDGE_AGY_HOME` -> `~/.gemini/antigravity`.
 *
 * @param {Record<string, any>} options
 * @returns {string}
 */
export function resolveAgyHome(options = {}) {
  const opts = toOptions(options);
  const direct = asText(opts.agyHome).trim();
  if (direct !== '') return path.resolve(direct);
  const fromEnv = typeof process.env[AGY_HOME_ENV] === 'string' ? process.env[AGY_HOME_ENV].trim() : '';
  if (fromEnv !== '') return path.resolve(fromEnv);
  return path.resolve(path.join(os.homedir(), '.gemini', 'antigravity'));
}

/**
 * Brain root: `options.brainRoot`, else `<agyHome>/brain`. A home that holds
 * `antigravity/brain` instead (the `session-resolver.mjs` reading of the env
 * var) is accepted too, so both conventions work on one machine.
 *
 * @param {Record<string, any>} options
 * @returns {string}
 */
export function resolveAgyBrainRoot(options = {}) {
  const opts = toOptions(options);
  const explicit = asText(opts.brainRoot).trim();
  if (explicit !== '') return path.resolve(explicit);
  const home = resolveAgyHome(opts);
  const direct = path.join(home, 'brain');
  if (isDirectory(direct)) return direct;
  const nested = path.join(home, 'antigravity', 'brain');
  if (isDirectory(nested)) return nested;
  return direct;
}

// ---------------------------------------------------------------------------
// Transcript collection
// ---------------------------------------------------------------------------

/**
 * @typedef {{ name: string, path: string, size: number, mtimeMs: number }} TranscriptFile
 */

/**
 * Collect every `transcript*.jsonl` of one session, bounded by depth and
 * entry count. Symlinks are never followed.
 *
 * @param {string} sessionDir
 * @param {number} maxEntries
 * @returns {{ files: TranscriptFile[], truncated: boolean }}
 */
function collectTranscripts(sessionDir, maxEntries) {
  /** @type {TranscriptFile[]} */
  const files = [];
  let visited = 0;
  let truncated = false;

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const visit = (dir, depth) => {
    if (truncated || depth > TRANSCRIPT_SCAN_MAX_DEPTH) return;
    if (visited >= maxEntries) {
      truncated = true;
      return;
    }
    const listing = readDirectory(dir);
    if (!listing.ok) {
      if (listing.code !== 'ENOENT') truncated = true;
      return;
    }
    for (const entry of listing.entries) {
      if (visited >= maxEntries) {
        truncated = true;
        return;
      }
      visited += 1;
      const name = asText(entry.name);
      if (name === '' || entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, name);
      if (entry.isDirectory()) {
        visit(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !TRANSCRIPT_PATTERN.test(name)) continue;
      const stat = statFile(fullPath);
      if (!stat) continue;
      files.push({ name, path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };

  visit(sessionDir, 0);
  return { files, truncated };
}

/**
 * `transcript_full.jsonl` -> `transcript.jsonl` -> anything else; newer first,
 * then path order, so the primary is stable across enumerations.
 *
 * @param {TranscriptFile} left @param {TranscriptFile} right
 */
function compareTranscripts(left, right) {
  const rank = (file) => {
    const base = path.basename(file.path).toLowerCase();
    if (base === 'transcript_full.jsonl') return 0;
    if (base === 'transcript.jsonl') return 1;
    return 2;
  };
  const rankDelta = rank(left) - rank(right);
  if (rankDelta !== 0) return rankDelta;
  if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
  const a = left.path.toLowerCase();
  const b = right.path.toLowerCase();
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** @param {string} left @param {string} right */
function comparePaths(left, right) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Descriptor construction
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   sessionId: string,
 *   files: TranscriptFile[],
 *   workspaceRoot?: string,
 * }} input
 * @returns {import('./dsh-provider.mjs').SourceDescriptor}
 */
function makeDescriptor(input) {
  const sorted = input.files.slice().sort((left, right) => comparePaths(left.path, right.path));
  const ordered = sorted.slice().sort(compareTranscripts);
  const primary = ordered[0];

  const sourcePaths = sorted.map((file) => file.path);
  let sourceSize = 0;
  let sourceMtimeMs = 0;
  for (const file of sorted) {
    sourceSize += file.size;
    if (file.mtimeMs > sourceMtimeMs) sourceMtimeMs = file.mtimeMs;
  }

  return {
    provider: PROVIDER,
    sessionId: input.sessionId,
    sourcePath: primary.path,
    sourcePaths,
    sourceFormat: detectSourceFormat(primary.path),
    sourceMtimeMs,
    sourceSize,
    sourceFingerprint: computeSourceFingerprint(
      sorted.map((file) => ({ path: file.path, size: file.size, mtimeMs: file.mtimeMs })),
    ),
    workspaceRoot: normalizeWorkspacePath(input.workspaceRoot) || null,
  };
}

/**
 * @param {string} sessionId
 * @param {TranscriptFile} primary
 * @returns {Promise<string>}
 */
async function peekWorkspaceRoot(sessionId, primary) {
  try {
    const head = await readSourceHead(
      {
        provider: PROVIDER,
        sessionId,
        sourcePath: primary.path,
        sourceFormat: detectSourceFormat(primary.path),
      },
      { maxLines: HEAD_LINES },
    );
    return sniffWorkspaceRoot(asText(head && head.text));
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   agyHome?: string,
 *   brainRoot?: string,
 *   maxEntries?: number,
 *   peekWorkspace?: boolean,
 *   [key: string]: any,
 * }} [providerOptions]
 */
export function createAgyProvider(providerOptions = {}) {
  const defaults = toOptions(providerOptions);

  /**
   * @param {Record<string, any>} [options]
   * @returns {Promise<import('./dsh-provider.mjs').SourceDescriptor[]>}
   */
  async function discover(options = {}) {
    const opts = { ...defaults, ...toOptions(options) };
    const brainRoot = resolveAgyBrainRoot(opts);
    const maxEntries = toPositiveInt(opts.maxEntries, AGY_DEFAULT_MAX_ENTRIES);
    const peek = opts.peekWorkspace === true;
    /** @type {any[]} */
    const descriptors = [];

    const listing = readDirectory(brainRoot);
    if (!listing.ok) {
      const benign = listing.code === 'ENOENT' || listing.code === 'ENOTDIR';
      if (!benign) Object.defineProperty(descriptors, DISCOVERY_TRUNCATED, { value: true, enumerable: false });
      return descriptors;
    }

    let visited = 0;
    let truncated = false;

    for (const entry of listing.entries) {
      if (visited >= maxEntries) {
        truncated = true;
        break;
      }
      visited += 1;

      const sessionId = asText(entry.name);
      if (sessionId === '' || sessionId.startsWith('.') || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory() || !isSafeSessionId(sessionId)) continue;

      const sessionDir = path.join(brainRoot, sessionId);
      if (!isWithinRoot(sessionDir, brainRoot)) continue;

      const collected = collectTranscripts(sessionDir, maxEntries);
      if (collected.truncated) truncated = true;
      if (collected.files.length === 0) continue;

      const ordered = collected.files.slice().sort(compareTranscripts);
      const workspaceRoot = peek ? await peekWorkspaceRoot(sessionId, ordered[0]) : '';
      descriptors.push(makeDescriptor({ sessionId, files: collected.files, workspaceRoot }));
    }

    descriptors.sort((left, right) =>
      left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0,
    );
    if (truncated) {
      Object.defineProperty(descriptors, DISCOVERY_TRUNCATED, { value: true, enumerable: false });
    }
    return descriptors;
  }

  /**
   * @param {string} sessionId
   * @param {Record<string, any>} [options]
   * @returns {Promise<import('./dsh-provider.mjs').SourceDescriptor | null>}
   */
  async function resolveById(sessionId, options = {}) {
    const opts = { ...defaults, ...toOptions(options) };
    const id = asText(sessionId).trim();
    if (!isSafeSessionId(id)) return null;

    const brainRoot = resolveAgyBrainRoot(opts);
    if (!isDirectory(brainRoot)) return null;

    const sessionDir = path.join(brainRoot, id);
    if (!isWithinRoot(sessionDir, brainRoot) || !isDirectory(sessionDir)) return null;

    const collected = collectTranscripts(sessionDir, toPositiveInt(opts.maxEntries, AGY_DEFAULT_MAX_ENTRIES));
    if (collected.files.length === 0) return null;
    for (const file of collected.files) {
      if (!isWithinRoot(file.path, sessionDir)) return null;
    }

    const ordered = collected.files.slice().sort(compareTranscripts);
    const peek = opts.peekWorkspace !== false;
    const workspaceRoot = peek ? await peekWorkspaceRoot(id, ordered[0]) : '';
    return makeDescriptor({ sessionId: id, files: collected.files, workspaceRoot });
  }

  return Object.freeze({ id: PROVIDER, discover, resolveById });
}

export default createAgyProvider;
