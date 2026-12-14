/**
 * codex-provider.mjs -- Codex provider adapter (Wave 0 / Chunk 0D).
 *
 * Frozen `ProviderAdapter` surface:
 *
 *   createCodexProvider(options?) -> {
 *     id: 'codex',
 *     discover(options?)               -> Promise<SourceDescriptor[]>,
 *     resolveById(sessionId, options?) -> Promise<SourceDescriptor | null>,
 *   }
 *
 * Layouts accepted under `<codexHome>/sessions` (both, bounded):
 *   <sessions>/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl   (current Codex)
 *   <sessions>/rollout-*.jsonl                               (flat / legacy)
 *
 * The `sessionId` is the trailing UUID of the rollout filename, exactly the
 * `rollout-(?:.*[-_])?<id>.jsonl` rule `session-resolver.mjs` uses, so both
 * modules agree on identity. When several rollouts share one id (resumed
 * sessions) the newest mtime wins; the older files stay reachable through
 * `resolveById` because it re-ranks the same way.
 *
 * Root resolution: `options.codexHome` -> `env.DSH_BRIDGE_CODEX_HOME` ->
 * `~/.codex`. A home that already *is* a rollout directory is accepted as a
 * compatibility shape for a caller that points the env var at `sessions/`.
 *
 * Zero external dependencies; Node 20+. `sessionId` is validated as one safe
 * path segment; scanned paths are containment-checked.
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

export const CODEX_PROVIDER_ID = 'codex';
export const CODEX_HOME_ENV = 'DSH_BRIDGE_CODEX_HOME';
export const CODEX_DEFAULT_MAX_ENTRIES = 20_000;

const PROVIDER = CODEX_PROVIDER_ID;
const MAX_SESSION_ID_LENGTH = 120;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** `sessions/YYYY/MM/DD/` is depth 3, so a file is reached at depth 3. */
const ROLLOUT_SCAN_MAX_DEPTH = 4;
const ROLLOUT_FILE_PATTERN = /^rollout-.*\.jsonl(?:\.zstd)?$/i;
const ROLLOUT_UUID_PATTERN =
  /^rollout-(?:.*[-_])?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl(?:\.zstd)?$/;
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
 * Sniff the owning workspace out of a rollout head. Codex writes a `<cwd>` tag
 * in session metadata; the JSON `cwd` fallback also covers resumed rollouts.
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
 * `options.codexHome` -> `env.DSH_BRIDGE_CODEX_HOME` -> `~/.codex`.
 *
 * @param {Record<string, any>} options
 * @returns {string}
 */
export function resolveCodexHome(options = {}) {
  const opts = toOptions(options);
  const direct = asText(opts.codexHome).trim();
  if (direct !== '') return path.resolve(direct);
  const fromEnv = typeof process.env[CODEX_HOME_ENV] === 'string' ? process.env[CODEX_HOME_ENV].trim() : '';
  if (fromEnv !== '') return path.resolve(fromEnv);
  return path.resolve(path.join(os.homedir(), '.codex'));
}

/**
 * Rollout root: `options.sessionsRoot`, else `<codexHome>/sessions`, with the
 * compatibility shape where `codexHome` itself already holds rollouts.
 *
 * @param {Record<string, any>} options
 * @returns {string}
 */
export function resolveCodexSessionsRoot(options = {}) {
  const opts = toOptions(options);
  const explicit = asText(opts.sessionsRoot).trim();
  if (explicit !== '') return path.resolve(explicit);
  const home = resolveCodexHome(opts);
  const nested = path.join(home, 'sessions');
  if (isDirectory(nested)) return nested;
  if (isDirectory(home)) {
    const listing = readDirectory(home);
    if (listing.ok) {
      for (const entry of listing.entries) {
        const name = asText(entry.name);
        if (name === '' || entry.isSymbolicLink() || !entry.isFile()) continue;
        if (ROLLOUT_FILE_PATTERN.test(name)) return home;
      }
    }
  }
  return nested;
}

// ---------------------------------------------------------------------------
// Session id extraction
// ---------------------------------------------------------------------------

/**
 * `rollout-2026-12-14T10-00-00-<uuid>.jsonl` -> `<uuid>`.
 *
 * The UUID form is preferred; anything else falls back to the trailing
 * `-`/`_` separated segment, then to the whole remainder, and is accepted only
 * when it is a safe single path segment (otherwise the file is skipped).
 *
 * @param {string} fileName @returns {string}
 */
export function codexSessionIdFromFilename(fileName) {
  const name = asText(fileName).trim();
  if (name === '') return '';
  const uuid = name.match(ROLLOUT_UUID_PATTERN);
  if (uuid) return uuid[1];

  let stem = name.replace(/\.jsonl(?:\.zstd)?$/i, '');
  if (!/^rollout-/i.test(stem)) return '';
  stem = stem.slice('rollout-'.length);
  const segments = stem.split(/[-_]/).filter((segment) => segment !== '');
  const last = segments.length > 0 ? segments[segments.length - 1] : '';
  if (isSafeSessionId(last)) return last;
  const whole = stem.replace(/[^A-Za-z0-9._-]+/g, '-');
  return isSafeSessionId(whole) ? whole : '';
}

// ---------------------------------------------------------------------------
// Rollout collection
// ---------------------------------------------------------------------------

/** @typedef {{ name: string, path: string, size: number, mtimeMs: number }} RolloutFile */

/**
 * Bounded, symlink-free rollout scan.
 *
 * @param {string} root
 * @param {number} maxEntries
 * @returns {{ files: RolloutFile[], truncated: boolean }}
 */
function collectRollouts(root, maxEntries) {
  /** @type {RolloutFile[]} */
  const files = [];
  let visited = 0;
  let truncated = false;

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const visit = (dir, depth) => {
    if (truncated || depth > ROLLOUT_SCAN_MAX_DEPTH) return;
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
      if (!entry.isFile() || !ROLLOUT_FILE_PATTERN.test(name)) continue;
      const stat = statFile(fullPath);
      if (!stat) continue;
      files.push({ name, path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };

  visit(root, 0);
  return { files, truncated };
}

/**
 * Collapse rollouts by session id, newest first (a resumed session keeps
 * exactly one descriptor in `discover`).
 *
 * @param {RolloutFile[]} files
 * @returns {Array<{ sessionId: string, file: RolloutFile }>}
 */
function groupBySessionId(files) {
  /** @type {Map<string, RolloutFile>} */
  const bySession = new Map();
  for (const file of files) {
    const sessionId = codexSessionIdFromFilename(file.name);
    if (!isSafeSessionId(sessionId)) continue;
    const existing = bySession.get(sessionId);
    if (!existing || file.mtimeMs > existing.mtimeMs) bySession.set(sessionId, file);
  }
  const groups = [...bySession.entries()].map(([sessionId, file]) => ({ sessionId, file }));
  groups.sort((left, right) =>
    left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0,
  );
  return groups;
}

// ---------------------------------------------------------------------------
// Descriptor construction
// ---------------------------------------------------------------------------

/**
 * @param {{ sessionId: string, file: RolloutFile, workspaceRoot?: string }} input
 * @returns {import('./dsh-provider.mjs').SourceDescriptor}
 */
function makeDescriptor(input) {
  const file = input.file;
  return {
    provider: PROVIDER,
    sessionId: input.sessionId,
    sourcePath: file.path,
    sourceFormat: detectSourceFormat(file.path),
    sourceMtimeMs: file.mtimeMs,
    sourceSize: file.size,
    sourceFingerprint: computeSourceFingerprint([
      { path: file.path, size: file.size, mtimeMs: file.mtimeMs },
    ]),
    workspaceRoot: normalizeWorkspacePath(input.workspaceRoot) || null,
  };
}

/**
 * @param {string} sessionId
 * @param {RolloutFile} file
 * @returns {Promise<string>}
 */
async function peekWorkspaceRoot(sessionId, file) {
  try {
    const head = await readSourceHead(
      {
        provider: PROVIDER,
        sessionId,
        sourcePath: file.path,
        sourceFormat: detectSourceFormat(file.path),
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
 *   codexHome?: string,
 *   sessionsRoot?: string,
 *   maxEntries?: number,
 *   peekWorkspace?: boolean,
 *   [key: string]: any,
 * }} [providerOptions]
 */
export function createCodexProvider(providerOptions = {}) {
  const defaults = toOptions(providerOptions);

  /**
   * @param {Record<string, any>} [options]
   * @returns {Promise<import('./dsh-provider.mjs').SourceDescriptor[]>}
   */
  async function discover(options = {}) {
    const opts = { ...defaults, ...toOptions(options) };
    const root = resolveCodexSessionsRoot(opts);
    const maxEntries = toPositiveInt(opts.maxEntries, CODEX_DEFAULT_MAX_ENTRIES);
    const peek = opts.peekWorkspace === true;
    /** @type {any[]} */
    const descriptors = [];

    const listing = readDirectory(root);
    if (!listing.ok) {
      const benign = listing.code === 'ENOENT' || listing.code === 'ENOTDIR';
      if (!benign) Object.defineProperty(descriptors, DISCOVERY_TRUNCATED, { value: true, enumerable: false });
      return descriptors;
    }

    const collected = collectRollouts(root, maxEntries);
    for (const group of groupBySessionId(collected.files)) {
      const workspaceRoot = peek ? await peekWorkspaceRoot(group.sessionId, group.file) : '';
      descriptors.push(makeDescriptor({ sessionId: group.sessionId, file: group.file, workspaceRoot }));
    }

    if (collected.truncated) {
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

    const root = resolveCodexSessionsRoot(opts);
    if (!isDirectory(root)) return null;

    const collected = collectRollouts(root, toPositiveInt(opts.maxEntries, CODEX_DEFAULT_MAX_ENTRIES));
    const match = groupBySessionId(collected.files).find((group) => group.sessionId === id);
    if (!match || !isWithinRoot(match.file.path, root)) return null;

    const peek = opts.peekWorkspace !== false;
    const workspaceRoot = peek ? await peekWorkspaceRoot(id, match.file) : '';
    return makeDescriptor({ sessionId: id, file: match.file, workspaceRoot });
  }

  return Object.freeze({ id: PROVIDER, discover, resolveById });
}

export default createCodexProvider;
