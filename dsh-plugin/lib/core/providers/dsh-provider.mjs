/**
 * dsh-provider.mjs -- DSH session-store provider adapter (Wave 0 / Chunk 0D).
 *
 * Frozen `ProviderAdapter` surface:
 *
 *   createDshProvider(options?) -> {
 *     id: 'dsh',
 *     discover(options?)              -> Promise<SourceDescriptor[]>,
 *     resolveById(sessionId, options?) -> Promise<SourceDescriptor | null>,
 *   }
 *
 * Discovery is deliberately metadata-only: a session directory is resolved by
 * `readdir` + `stat`, and the fingerprint is computed from the `size`/`mtimeMs`
 * already in hand, so a `.jsonl.zstd` payload is **never decompressed** while
 * enumerating. A host with ~1000 compressed sessions must enumerate in
 * milliseconds, and a host without a zstd decoder must still be indexable.
 * The only reads discovery performs are:
 *   - a small plaintext `meta.json` / `session.json` sidecar (<= 64 KiB), and
 *   - the source head via `readSourceHead` **only** for
 *     `options.peekWorkspace === true`.
 *
 * Layouts accepted under `<dshHome>/sessions`:
 *   <sessions>/<workspaceBucket>/<sessionId>/session.v4.jsonl.zstd  (real host)
 *   <sessions>/<workspaceBucket>/<sessionId>/<any>.jsonl[.zstd]|.json
 *   <sessions>/<sessionId>/session.v4.jsonl.zstd   (single-level store)
 *   <sessions>/<sessionId>/<any>.jsonl.zstd
 *   <sessions>/<sessionId>/<any>.jsonl
 *   <sessions>/<sessionId>/<any>.json
 *   <sessions>/<sessionId>.jsonl[.zstd]            (flat compatibility)
 *
 * The two-level layout is what a real host actually has: the outer
 * `<workspaceBucket>` name is an opaque workspace slug such as
 * `--C-Users-foo-DSH~0020Box--` and therefore is **never** validated against
 * the session-id pattern -- only the inner `<sessionId>` is. A directory is
 * treated as a single-level session when it directly holds a session file and
 * its own name is a legal session id; otherwise it is treated as a bucket and
 * scanned exactly one level deeper.
 *
 * Root resolution: `options.dshHome` -> `env.DSH_BRIDGE_DSH_HOME` -> `~/.dsh`.
 *
 * Zero external dependencies; Node 20+. Every `sessionId` is validated as one
 * safe path segment (and re-checked for containment) before touching the disk.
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

export const DSH_PROVIDER_ID = 'dsh';
export const DSH_HOME_ENV = 'DSH_BRIDGE_DSH_HOME';
/** A real host holds ~942 sessions; keep generous headroom. */
export const DSH_DEFAULT_MAX_ENTRIES = 50_000;

const PROVIDER = DSH_PROVIDER_ID;
const MAX_SESSION_ID_LENGTH = 120;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** Anything the frozen reader understands as a source file. */
const SESSION_FILE_PATTERN = /\.(?:jsonl\.zstd|jsonl|json)$/i;
/** Sidecars are never session payloads, whatever their slot in the ranking. */
const SIDE_CAR_FILE_PATTERN = /(?:^|\.)(?:meta|index|summary|manifest)\.json$/i;
const META_FILE_NAMES = Object.freeze(['meta.json', 'session.meta.json', 'session.json', 'workspace.json']);
const META_FILE_MAX_BYTES = 64 * 1024;
/** Only the head of a source is inspected to sniff its `cwd`. */
const HEAD_LINES = 32;
/** Non-enumerable completeness channel shared with the registry (see below). */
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

/**
 * A session id is exactly one path segment: no separators, no `.`/`..`, no
 * NUL, bounded length. This is the single gate for traversal.
 *
 * @param {unknown} value @returns {boolean}
 */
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

/** @param {string} text @returns {Record<string, any> | null} */
function safeJsonParse(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value @returns {string} */
function workspaceFromRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const record = /** @type {Record<string, any>} */ (value);
  for (const key of ['workspaceRoot', 'cwd', 'workspace', 'projectPath', 'projectRoot', 'root']) {
    const entry = record[key];
    if (typeof entry === 'string' && entry.trim() !== '') return entry.trim();
    if (entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim() !== '') {
      return entry.path.trim();
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// Root resolution
// ---------------------------------------------------------------------------

/**
 * `options.dshHome` -> `env.DSH_BRIDGE_DSH_HOME` -> `~/.dsh`.
 *
 * @param {Record<string, any>} options
 * @returns {string}
 */
export function resolveDshHome(options = {}) {
  const opts = toOptions(options);
  const direct = asText(opts.dshHome).trim();
  if (direct !== '') return path.resolve(direct);
  const fromEnv = typeof process.env[DSH_HOME_ENV] === 'string' ? process.env[DSH_HOME_ENV].trim() : '';
  if (fromEnv !== '') return path.resolve(fromEnv);
  return path.resolve(path.join(os.homedir(), '.dsh'));
}

// ---------------------------------------------------------------------------
// Workspace sniffing
// ---------------------------------------------------------------------------

/**
 * Sniff the owning workspace out of a source head. Providers spell it
 * differently: Codex uses a `<cwd>` tag, everything else a JSON `cwd` key that
 * may itself arrive escaped once (`\\"cwd\\"`), so an escaped copy is retried.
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

/**
 * Read a small plaintext sidecar for the workspace root. Cheap (bounded bytes)
 * and never touches a compressed payload.
 *
 * @param {string} dir @returns {string}
 */
function readLightMetaWorkspace(dir) {
  for (const name of META_FILE_NAMES) {
    const filePath = path.join(dir, name);
    const stat = statFile(filePath);
    if (!stat || stat.size <= 0 || stat.size > META_FILE_MAX_BYTES) continue;
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const root = workspaceFromRecord(safeJsonParse(text));
    if (root !== '') return root;
  }
  return '';
}

/**
 * @param {string} sessionId
 * @param {{ path: string }} file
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
// File ranking
// ---------------------------------------------------------------------------

/**
 * Rank session files inside one session directory:
 *   1. `session.v<N>.*` before unnamed files, higher N first;
 *   2. `.jsonl.zstd` before `.jsonl` before `.json`;
 *   3. newer mtime;
 *   4. name, ascending.
 *
 * @param {{ name: string, path: string, size: number, mtimeMs: number }} file
 */
function rankSessionFile(file) {
  const lower = path.basename(file.path).toLowerCase();
  const versionMatch = lower.match(/^session\.v(\d+)\./);
  return {
    sessionNamed: /^session\./.test(lower) ? 0 : 1,
    version: versionMatch ? Number(versionMatch[1]) : 0,
    formatRank: lower.endsWith('.jsonl.zstd') ? 0 : lower.endsWith('.jsonl') ? 1 : 2,
    mtimeMs: file.mtimeMs,
    label: lower,
  };
}

/** @param {{ name: string, path: string, size: number, mtimeMs: number }} left @param {{ name: string, path: string, size: number, mtimeMs: number }} right */
function compareSessionFiles(left, right) {
  const a = rankSessionFile(left);
  const b = rankSessionFile(right);
  if (a.sessionNamed !== b.sessionNamed) return a.sessionNamed - b.sessionNamed;
  if (a.version !== b.version) return b.version - a.version;
  if (a.formatRank !== b.formatRank) return a.formatRank - b.formatRank;
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
  if (a.label === b.label) return 0;
  return a.label < b.label ? -1 : 1;
}

/**
 * Pick the primary payload file of a session directory (non-recursive).
 *
 * @param {string} dir
 * @returns {{ name: string, path: string, size: number, mtimeMs: number } | null}
 */
function pickPrimaryInDirectory(dir) {
  const listing = readDirectory(dir);
  if (!listing.ok) return null;
  /** @type {Array<{ name: string, path: string, size: number, mtimeMs: number }>} */
  const candidates = [];
  for (const entry of listing.entries) {
    const name = asText(entry.name);
    if (name === '' || entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!SESSION_FILE_PATTERN.test(name) || SIDE_CAR_FILE_PATTERN.test(name)) continue;
    const fullPath = path.join(dir, name);
    const stat = statFile(fullPath);
    if (!stat) continue;
    candidates.push({ name, path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareSessionFiles);
  return candidates[0];
}

/**
 * Flat compatibility: `<sessions>/<sessionId>.jsonl[.zstd]`.
 *
 * @param {string} root
 * @param {string} sessionId
 * @returns {{ name: string, path: string, size: number, mtimeMs: number } | null}
 */
function pickFlatFile(root, sessionId) {
  for (const suffix of ['.jsonl.zstd', '.jsonl', '.json']) {
    const fullPath = path.join(root, `${sessionId}${suffix}`);
    const stat = statFile(fullPath);
    if (stat) return { name: path.basename(fullPath), path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs };
  }
  return null;
}

/** @param {string} name @returns {string} */
function flatSessionId(name) {
  const lower = asText(name).toLowerCase();
  if (lower.endsWith('.jsonl.zstd')) return asText(name).slice(0, -'.jsonl.zstd'.length);
  if (lower.endsWith('.jsonl')) return asText(name).slice(0, -'.jsonl'.length);
  if (lower.endsWith('.json')) return asText(name).slice(0, -'.json'.length);
  return '';
}

/**
 * Collapse the scanned records to one descriptor per session id, so a session
 * reachable through several layouts can never appear twice (and `discover`
 * cannot disagree with `resolveById`). The shallowest source wins (a
 * single-level store beats a bucket), then the newest, then path order.
 *
 * @param {Array<{ depth: number, descriptor: any }>} records
 * @returns {any[]}
 */
function dedupeSessionRecords(records) {
  /** @type {Map<string, { depth: number, descriptor: any }>} */
  const bySession = new Map();
  for (const item of records) {
    const key = asText(item.descriptor.sessionId);
    const existing = bySession.get(key);
    if (!existing) {
      bySession.set(key, item);
      continue;
    }
    if (item.depth !== existing.depth) {
      if (item.depth < existing.depth) bySession.set(key, item);
      continue;
    }
    const candidate = item.descriptor;
    const current = existing.descriptor;
    if (candidate.sourceMtimeMs !== current.sourceMtimeMs) {
      if (candidate.sourceMtimeMs > current.sourceMtimeMs) bySession.set(key, item);
      continue;
    }
    if (asText(candidate.sourcePath) < asText(current.sourcePath)) bySession.set(key, item);
  }
  return [...bySession.values()].map((item) => item.descriptor);
}

// ---------------------------------------------------------------------------
// Descriptor construction
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   sessionId: string,
 *   file: { path: string, size: number, mtimeMs: number },
 *   workspaceRoot?: string,
 * }} input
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
 * Mark an enumeration that stopped early (entry cap / unreadable directory) so
 * the registry can withhold `complete: true` from Wave 2.
 *
 * @param {any[]} descriptors
 * @param {boolean} truncated
 * @returns {import('./dsh-provider.mjs').SourceDescriptorList}
 */
function finalizeDescriptors(descriptors, truncated) {
  if (truncated) {
    Object.defineProperty(descriptors, DISCOVERY_TRUNCATED, { value: true, enumerable: false });
  }
  return /** @type {import('./dsh-provider.mjs').SourceDescriptorList} */ (descriptors);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   provider: 'dsh' | 'agy' | 'codex',
 *   sessionId: string,
 *   sourcePath: string,
 *   sourcePaths?: string[],
 *   sourceFormat: 'json' | 'jsonl' | 'jsonl.zstd',
 *   sourceMtimeMs: number,
 *   sourceSize: number,
 *   sourceFingerprint: string,
 *   workspaceRoot?: string | null,
 * }} SourceDescriptor
 */

/**
 * @typedef {SourceDescriptor[] & { [DISCOVERY_TRUNCATED]?: boolean }} SourceDescriptorList
 */

/**
 * @param {{
 *   dshHome?: string,
 *   maxEntries?: number,
 *   peekWorkspace?: boolean,
 *   [key: string]: any,
 * }} [providerOptions]
 */
export function createDshProvider(providerOptions = {}) {
  const defaults = toOptions(providerOptions);

  /**
   * @param {Record<string, any>} [options]
   * @returns {Promise<SourceDescriptorList>}
   */
  async function discover(options = {}) {
    const opts = { ...defaults, ...toOptions(options) };
    const sessionsRoot = path.join(resolveDshHome(opts), 'sessions');
    const maxEntries = toPositiveInt(opts.maxEntries, DSH_DEFAULT_MAX_ENTRIES);
    const peek = opts.peekWorkspace === true;
    /** @type {any[]} */
    const descriptors = [];

    const listing = readDirectory(sessionsRoot);
    if (!listing.ok) {
      // A missing DSH home is a legitimate "nothing to index", an unreadable
      // one is not: only the latter can look like mass disappearance later.
      const benign = listing.code === 'ENOENT' || listing.code === 'ENOTDIR';
      return finalizeDescriptors(descriptors, !benign);
    }

    let visited = 0;
    let truncated = false;
    /** @type {Array<{ depth: number, descriptor: any }>} */
    const records = [];

    /**
     * @param {string} sessionId
     * @param {{ path: string, size: number, mtimeMs: number }} file
     * @param {number} depth 0 = `<sessions>/<id>`, 1 = `<sessions>/<bucket>/<id>`
     * @param {string} dir
     */
    const recordSession = async (sessionId, file, depth, dir) => {
      const workspaceRoot =
        readLightMetaWorkspace(dir) || (peek ? await peekWorkspaceRoot(sessionId, file) : '');
      records.push({ depth, descriptor: makeDescriptor({ sessionId, file, workspaceRoot }) });
    };

    for (const entry of listing.entries) {
      if (visited >= maxEntries) {
        truncated = true;
        break;
      }
      visited += 1;

      const name = asText(entry.name);
      if (name === '' || name.startsWith('.') || entry.isSymbolicLink()) continue;
      const fullPath = path.join(sessionsRoot, name);

      if (entry.isDirectory()) {
        // Single-level store: <sessions>/<sessionId>/<files>.
        const direct = isSafeSessionId(name) ? pickPrimaryInDirectory(fullPath) : null;
        if (direct) {
          await recordSession(name, direct, 0, fullPath);
          continue;
        }

        // Real host layout: <sessions>/<workspaceBucket>/<sessionId>/<files>.
        // The bucket name is an opaque workspace slug (`~`, uppercase, ...) and
        // is never validated; only the inner <sessionId> is.
        const bucket = readDirectory(fullPath);
        if (!bucket.ok) {
          if (bucket.code !== 'ENOENT') truncated = true;
          continue;
        }
        for (const child of bucket.entries) {
          if (visited >= maxEntries) {
            truncated = true;
            break;
          }
          visited += 1;
          const childName = asText(child.name);
          if (childName === '' || childName.startsWith('.') || child.isSymbolicLink()) continue;
          if (!child.isDirectory() || !isSafeSessionId(childName)) continue;
          const childDir = path.join(fullPath, childName);
          const primary = pickPrimaryInDirectory(childDir);
          if (!primary) {
            const probe = readDirectory(childDir);
            if (!probe.ok && probe.code !== 'ENOENT') truncated = true;
            continue;
          }
          await recordSession(childName, primary, 1, childDir);
        }
        continue;
      }

      if (!entry.isFile()) continue;
      if (!SESSION_FILE_PATTERN.test(name) || SIDE_CAR_FILE_PATTERN.test(name)) continue;
      const sessionId = flatSessionId(name);
      if (!isSafeSessionId(sessionId)) continue;
      // `session.v4.jsonl` at the root is a mis-placed store file, not a session.
      if (/^session(?:\.v\d+)?$/i.test(sessionId)) continue;
      const stat = statFile(fullPath);
      if (!stat) continue;
      const workspaceRoot = peek ? await peekWorkspaceRoot(sessionId, { path: fullPath }) : '';
      records.push({
        depth: 0,
        descriptor: makeDescriptor({
          sessionId,
          file: { path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs },
          workspaceRoot,
        }),
      });
    }

    for (const descriptor of dedupeSessionRecords(records)) descriptors.push(descriptor);
    descriptors.sort((left, right) =>
      left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0,
    );
    return finalizeDescriptors(descriptors, truncated);
  }

  /**
   * @param {string} sessionId
   * @param {Record<string, any>} [options]
   * @returns {Promise<SourceDescriptor | null>}
   */
  async function resolveById(sessionId, options = {}) {
    const opts = { ...defaults, ...toOptions(options) };
    const id = asText(sessionId).trim();
    if (!isSafeSessionId(id)) return null;

    const sessionsRoot = path.join(resolveDshHome(opts), 'sessions');
    if (!isDirectory(sessionsRoot)) return null;

    /** @type {{ path: string, size: number, mtimeMs: number } | null} */
    let primary = null;
    /** @type {string | null} */
    let sessionDir = null;

    // 1. Single-level store: <sessions>/<sessionId>/<files>.
    const directDir = path.join(sessionsRoot, id);
    if (isDirectory(directDir)) {
      const direct = pickPrimaryInDirectory(directDir);
      if (direct) {
        primary = direct;
        sessionDir = directDir;
      }
    }

    // 2. Flat compatibility: <sessions>/<sessionId>.<ext>.
    if (!primary) {
      const flat = pickFlatFile(sessionsRoot, id);
      if (flat) primary = flat;
    }

    // 3. Real host layout: <sessions>/<workspaceBucket>/<sessionId>/<files>.
    //    The bucket is opaque, so every directory is probed for the id; the
    //    newest match wins when several buckets hold the same id.
    if (!primary) {
      const buckets = readDirectory(sessionsRoot);
      if (buckets.ok) {
        for (const bucket of buckets.entries) {
          const bucketName = asText(bucket.name);
          if (bucketName === '' || bucketName.startsWith('.') || bucket.isSymbolicLink()) continue;
          if (!bucket.isDirectory()) continue;
          const candidateDir = path.join(sessionsRoot, bucketName, id);
          if (!isWithinRoot(candidateDir, sessionsRoot) || !isDirectory(candidateDir)) continue;
          const candidate = pickPrimaryInDirectory(candidateDir);
          if (!candidate) continue;
          if (!primary || candidate.mtimeMs > primary.mtimeMs) {
            primary = candidate;
            sessionDir = candidateDir;
          }
        }
      }
    }

    if (!primary || !isWithinRoot(primary.path, sessionsRoot)) return null;

    // Report the same workspace root `discover` reports: the cheap plaintext
    // sidecar first, then (a single lookup may afford it) the source head.
    const metaRoot = sessionDir ? readLightMetaWorkspace(sessionDir) : '';
    const peek = opts.peekWorkspace !== false;
    const workspaceRoot = metaRoot || (peek ? await peekWorkspaceRoot(id, primary) : '');
    return makeDescriptor({ sessionId: id, file: primary, workspaceRoot });
  }

  return Object.freeze({ id: PROVIDER, discover, resolveById });
}

export default createDshProvider;
