/**
 * session-resolver.mjs -- provider-agnostic Session ID resolution and dialogue quotes.
 *
 * Contract (V2 gates #1-#3):
 *   1. A Session ID is **never** classified by its UUID shape. With
 *      `provider: 'auto'` every enabled provider is probed against its live
 *      index *and* an existing archive.
 *   2. Two providers owning the same id is `AMBIGUOUS_SESSION_ID`; silently
 *      picking one host is forbidden.
 *   3. Cross-workspace reads are refused (`WORKSPACE_SCOPE_DENIED`) after
 *      case/separator normalization -- boundary-exact, never a prefix match.
 *   4. Extraction is delegated to `dialogue-exporter.mjs`; this module performs
 *      no model call, holds zero external dependencies and imports **no**
 *      `lib/drivers/*` module, so a dual-end bridge can call
 *      `createSessionResolver({ providers: ['dsh', 'agy'] })` and the Codex
 *      surface disappears at runtime.
 *
 * Window discipline: `bridgeStore` keeps at most `CONTEXT_MESSAGE_LIMIT = 50`
 * messages per session, so a live DSH session is archived on demand
 * (`exportDialogue`) before the slice is read from `dialogue.md`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_EVIDENCE_MAX_CHARS,
  DEFAULT_SLICE_MAX_CHARS,
  exportDialogue,
  workspaceSummaryKey,
  extractEvidenceForTurn,
  readDialogueSlice,
  resolveArchiveRoot,
  resolveSessionPaths,
} from './dialogue-exporter.mjs';
import { createDefaultProviderRegistry } from './dialogue-provider-registry.mjs';
import {
  detectSourceFormat,
  readSourceHead,
  readSourceText as readSourceTextUnified,
} from './dialogue-source-reader.mjs';
import {
  ALLOW_ROOTS_ENV,
  POLICY_CODES,
  WORKSPACE_SCOPES,
  isPathWithinRoot,
  isSessionAllowed,
  parseAllowRoots,
  resolveEffectiveRoots,
} from './dialogue-workspace-policy.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Every provider this resolver knows about. */
export const RESOLVER_PROVIDERS = Object.freeze(['dsh', 'agy', 'codex']);
/** Views a caller may request; `legacy` stays a server-side concern. */
export const QUOTE_VIEWS = Object.freeze(['dialogue', 'evidence']);

export const AGY_HOME_ENV = 'DSH_BRIDGE_AGY_HOME';
export const CODEX_HOME_ENV = 'DSH_BRIDGE_CODEX_HOME';
export const DSH_HOME_ENV = 'DSH_BRIDGE_DSH_HOME';

const DEFAULT_VIEW = 'dialogue';

/** Scope a call gets when it never asks for one (frozen policy default). */
export const DEFAULT_WORKSPACE_SCOPE = 'current';
/** The single authorization code every refused dialogue read answers with. */
export const WORKSPACE_SCOPE_DENIED_CODE = 'WORKSPACE_SCOPE_DENIED';

export { ALLOW_ROOTS_ENV, POLICY_CODES, WORKSPACE_SCOPES };
/** A session id is one path segment; nothing else may reach the filesystem. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_SESSION_ID_LENGTH = 120;
/** Only the head of a transcript is inspected for its `cwd`. */
const WORKSPACE_PEEK_BYTES = 128 * 1024;
/** Bounded Codex rollout scan: `sessions/YYYY/MM/DD/rollout-*.jsonl`. */
const CODEX_SCAN_MAX_DEPTH = 4;
const CODEX_SCAN_MAX_ENTRIES = 20_000;
/** Bounded fallback scan for a DSH session file directly under its root. */
const DSH_SCAN_MAX_DEPTH = 2;
const DSH_SCAN_MAX_ENTRIES = 4_000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value */
function toObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : null;
}

/** @param {unknown} value */
function toPositiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

/** @param {unknown} value @returns {number | undefined} */
function toIntegerOrUndefined(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = Number(value);
  return Number.isInteger(numeric) ? numeric : undefined;
}

/**
 * Normalize a workspace root for comparison: lower case, forward slashes, no
 * duplicate or trailing separators. `E:\Repo\` and `e:/repo` are the same
 * workspace; `E:/repo-2` never is.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeWorkspacePath(value) {
  let text = asText(value).trim();
  if (text === '') return '';
  if (path.isAbsolute(text)) {
    try {
      const realpath = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
      text = realpath(text);
    } catch {
      /* keep lexical form for non-existent or virtual paths */
    }
  }
  text = text.replace(/\\/g, '/');
  text = text.replace(/\/{2,}/g, '/');
  text = text.replace(/\/+$/, '');
  return text.toLowerCase();
}

/**
 * Boundary-exact workspace comparison (both sides normalized).
 *
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
export function isSameWorkspace(left, right) {
  const a = normalizeWorkspacePath(left);
  const b = normalizeWorkspacePath(right);
  return a !== '' && a === b;
}

/**
 * Union workspace root lists from descriptor/manifest/store records, keeping
 * the legacy `workspaceRoot` primary merged in (normalized, de-duplicated).
 *
 * @param {Array<unknown>} sources
 * @returns {string[]}
 */
function mergeWorkspaceRoots(sources) {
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
  for (const source of sources) {
    const record = toObj(source);
    if (!record) continue;
    if (Array.isArray(record.workspaceRoots)) {
      for (const root of record.workspaceRoots) push(root);
    }
    push(record.workspaceRoot);
  }
  return out;
}

/**
 * First explicit `metadataComplete` boolean in precedence order; legacy
 * metadata without the flag yields `undefined` (policy treats it as complete).
 *
 * @param {Array<unknown>} sources
 * @returns {boolean | undefined}
 */
function resolveMetadataComplete(sources) {
  for (const source of sources) {
    const record = toObj(source);
    if (record && typeof record.metadataComplete === 'boolean') return record.metadataComplete;
  }
  return undefined;
}

/** @param {unknown} sessionId @returns {boolean} */
function isValidSessionId(sessionId) {
  const text = asText(sessionId).trim();
  if (text === '' || text.length > MAX_SESSION_ID_LENGTH) return false;
  if (text === '.' || text === '..') return false;
  return SESSION_ID_PATTERN.test(text);
}

/** @param {unknown} target */
function isFile(target) {
  try {
    return fs.statSync(String(target)).isFile();
  } catch {
    return false;
  }
}

/** @param {unknown} target */
function isDirectory(target) {
  try {
    return fs.statSync(String(target)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read an archived manifest, or `null` when it is missing/incomplete.
 *
 * @param {string} manifestPath
 * @returns {Record<string, any> | null}
 */
function readManifest(manifestPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const obj = toObj(parsed);
    if (!obj || !Array.isArray(obj.turnOffsets)) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * Read just the head of a transcript (used to sniff its `cwd`).
 *
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @returns {string}
 */
function readHead(filePath, maxBytes = WORKSPACE_PEEK_BYTES) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return '';
    const length = Math.min(stat.size, maxBytes);
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(filePath, 'r');
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Sniff the owning workspace out of a transcript head. Providers spell it
 * differently (`<cwd>` for Codex, an escaped `"cwd"` in AGY metadata), and it
 * is only ever used for the scope gate -- never as authoritative metadata.
 *
 * The AGY value lives inside a JSON string, so a Windows path arrives as
 * `\"C:\\repo\"`; both the escaped and the plain form must decode.
 *
 * @param {string} text
 * @returns {string}
 */
function peekWorkspaceRootFromText(text) {
  const head = asText(text);
  if (head === '') return '';

  /** Decode JSON string escapes, including nested AGY metadata layers. */
  const decodePath = (raw) => {
    let value = asText(raw);
    for (let depth = 0; depth < 3; depth += 1) {
      if (!/\\\\|\\"/.test(value)) break;
      try {
        const decoded = JSON.parse(`"${value}"`);
        if (typeof decoded !== 'string' || decoded === value) break;
        value = decoded;
      } catch {
        break;
      }
    }
    return value.trim();
  };

  const tag = head.match(/<cwd>\s*([^<]{2,4096}?)\s*<\/cwd>/i);
  if (tag) return decodePath(tag[1]);

  const keyIndex = head.search(/\\?"cwd\\?"\s*:/);
  if (keyIndex < 0) return '';
  let index = head.indexOf(':', keyIndex) + 1;
  /** Either `"` or the escaped `\"` that terminates the value. */
  let closing = '';
  while (index < head.length) {
    const ch = head[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index += 1;
      continue;
    }
    if (ch === '\\' && head[index + 1] === '"') {
      closing = '\\"';
      index += 2;
    } else if (ch === '"' || ch === "'") {
      closing = ch;
      index += 1;
    }
    break;
  }
  if (closing === '') return '';
  const end = head.indexOf(closing, index);
  if (end < 0) return '';
  const raw = head.slice(index, end);
  return decodePath(raw);
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A message is terminal when it belongs in the human-visible dialogue: user
 * input always is, an assistant reply only once the host stopped streaming it.
 *
 * @param {Record<string, any>} message
 * @returns {boolean}
 */
function isTerminalMessage(message) {
  const role = asText(message.role).trim().toLowerCase();
  if (role !== 'user' && role !== 'assistant') return false;
  const meta = toObj(message.meta);
  if (role === 'assistant' && meta) {
    if (meta.final === false) return false;
    if (meta.stream === true && meta.final !== true) return false;
    if (meta.partial === true) return false;
  }
  return true;
}

/**
 * Serialize in-memory bridge messages into the JSON array `extractDshDialogue`
 * understands, so a 50-message window can still be archived in full.
 *
 * Non-terminal stream chunks are dropped, keeping the on-demand export
 * byte-identical to what `BridgeStore` appends live.
 *
 * @param {unknown} messages
 * @returns {string}
 */
function serializeDshMessages(messages) {
  const rows = [];
  for (const raw of Array.isArray(messages) ? messages : []) {
    const message = toObj(raw);
    if (!message || !isTerminalMessage(message)) continue;
    const content =
      typeof message.text === 'string'
        ? message.text
        : typeof message.content === 'string'
          ? message.content
          : '';
    if (content === '') continue;
    const row = { role: asText(message.role), content };
    if (Number.isFinite(Number(message.seq))) row.seq = Number(message.seq);
    rows.push(row);
  }
  return JSON.stringify(rows);
}

// ---------------------------------------------------------------------------
// Provider roots (all overridable, all lazily resolved)
// ---------------------------------------------------------------------------

/** @param {string} envName @param {string} fallback */
function homeOverride(envName, fallback) {
  const raw = typeof process.env[envName] === 'string' ? process.env[envName].trim() : '';
  return raw === '' ? fallback : path.resolve(raw);
}

/** AGY keeps one brain directory per conversation id. */
export function defaultAgyBrainRoot() {
  return path.join(homeOverride(AGY_HOME_ENV, path.join(os.homedir(), '.gemini')), 'antigravity', 'brain');
}

/**
 * Every brain-root layout an `agyBrainRoot` or `DSH_BRIDGE_AGY_HOME` may name.
 *
 * The historical reader treated the env var as `~/.gemini` and joined
 * `antigravity/brain`, while chunk 0D treats it as `~/.gemini/antigravity` and
 * joins `brain`. Both conventions are accepted, and a value that already *is*
 * the brain directory keeps working, so one machine can host either layout.
 *
 * @param {{ agyBrainRoot?: string, brainRoot?: string, agyHome?: string }} [options]
 * @returns {string[]} ordered candidates, never empty
 */
export function resolveAgyBrainRoots(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const explicit = asText(opts.agyBrainRoot).trim() || asText(opts.brainRoot).trim();
  if (explicit !== '') {
    const base = path.resolve(explicit);
    return [path.join(base, 'antigravity', 'brain'), path.join(base, 'brain'), base];
  }
  const direct = asText(opts.agyHome).trim();
  const home = direct !== ''
    ? path.resolve(direct)
    : homeOverride(AGY_HOME_ENV, path.join(os.homedir(), '.gemini'));
  return [path.join(home, 'antigravity', 'brain'), path.join(home, 'brain'), home];
}

/**
 * The first candidate that exists on disk, else the first candidate, so a
 * missing install still answers one stable, never-throwing path.
 *
 * @param {{ agyBrainRoot?: string, brainRoot?: string, agyHome?: string }} [options]
 * @returns {string}
 */
export function resolveAgyBrainRoot(options = {}) {
  const candidates = resolveAgyBrainRoots(options);
  for (const candidate of candidates) {
    if (isDirectory(candidate)) return candidate;
  }
  return candidates[0];
}

/** Codex rollout files live under `sessions/YYYY/MM/DD/`. */
export function defaultCodexSessionsRoot() {
  return path.join(homeOverride(CODEX_HOME_ENV, path.join(os.homedir(), '.codex')), 'sessions');
}

/** DSH's own session store; never the archive root. */
export function defaultDshSessionsRoot() {
  return path.join(homeOverride(DSH_HOME_ENV, path.join(os.homedir(), '.dsh')), 'sessions');
}

// ---------------------------------------------------------------------------
// Context (provider trimming lives here)
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   providers?: string[],
 *   archiveRoot?: string,
 *   agyBrainRoot?: string,
 *   codexSessionsRoot?: string,
 *   dshSessionsRoot?: string,
 *   bridgeStore?: object,
 * }} [config]
 */
function makeContext(config = {}) {
  const opts = config && typeof config === 'object' ? config : {};
  const requested =
    Array.isArray(opts.providers) && opts.providers.length > 0 ? opts.providers : RESOLVER_PROVIDERS;

  /** @type {string[]} */
  const providers = [];
  for (const entry of requested) {
    const id = asText(entry).trim().toLowerCase();
    if (id === '') continue;
    if (!RESOLVER_PROVIDERS.includes(id)) throw new TypeError(`UNKNOWN_PROVIDER: ${entry}`);
    if (!providers.includes(id)) providers.push(id);
  }
  if (providers.length === 0) throw new TypeError('UNKNOWN_PROVIDER: at least one provider is required');

  const has = (provider) => providers.includes(provider);

  return {
    providers,
    hasProvider: has,
    archiveRoot: resolveArchiveRoot(opts.archiveRoot),
    agyBrainRoot: has('agy')
      ? resolveAgyBrainRoot({ agyBrainRoot: opts.agyBrainRoot, agyHome: opts.agyHome })
      : null,
    codexSessionsRoot: has('codex')
      ? path.resolve(asText(opts.codexSessionsRoot).trim() || defaultCodexSessionsRoot())
      : null,
    dshSessionsRoot: has('dsh')
      ? path.resolve(asText(opts.dshSessionsRoot).trim() || defaultDshSessionsRoot())
      : null,
    bridgeStore: opts.bridgeStore && typeof opts.bridgeStore === 'object' ? opts.bridgeStore : null,
    maxEntries: toPositiveInt(opts.maxEntries, undefined),
    /** Lazily built `dialogue-provider-registry` instance (async mainline). */
    registry: null,
  };
}

// ---------------------------------------------------------------------------
// Per-provider lookup
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   provider: string, sessionId: string,
 *   source: 'live'|'archive'|'store',
 *   sourcePath: string|null, archived: boolean,
 *   workspaceRoot: string|null, workspaceRoots: string[],
 *   metadataComplete?: boolean, title: string,
 *   turnCount: number, messageCount: number,
 *   manifest: Record<string, any>|null,
 *   archive: { dir: string, dialoguePath: string, manifestPath: string },
 *   storeSession: Record<string, any>|null,
 * }} SessionCandidate
 */

/** @param {SessionCandidate} candidate */
function summarizeCandidate(candidate) {
  return {
    provider: candidate.provider,
    sessionId: candidate.sessionId,
    source: candidate.source,
    sourcePath: candidate.sourcePath,
    archived: candidate.archived,
    workspaceRoot: candidate.workspaceRoot,
    workspaceRoots: Array.isArray(candidate.workspaceRoots) ? candidate.workspaceRoots.slice() : [],
    ...(candidate.metadataComplete === undefined ? {} : { metadataComplete: candidate.metadataComplete }),
    title: candidate.title,
    turnCount: candidate.turnCount,
    dialoguePath: candidate.archive.dialoguePath,
    manifestPath: candidate.archive.manifestPath,
  };
}

/** AGY: `<brain>/<id>/.system_generated/logs/transcript_full.jsonl` (+ archive). */
function lookupAgy(context, sessionId) {
  if (!context.agyBrainRoot) return [];
  const logsDir = path.join(context.agyBrainRoot, sessionId, '.system_generated', 'logs');
  let livePath = null;
  for (const name of [
    'transcript_full.jsonl',
    'transcript.jsonl',
    'transcript_full.jsonl.zstd',
    'transcript.jsonl.zstd',
  ]) {
    const candidate = path.join(logsDir, name);
    if (isFile(candidate)) {
      livePath = candidate;
      break;
    }
  }

  const archive = resolveSessionPaths({
    archiveRoot: context.archiveRoot,
    provider: 'agy',
    sessionId,
  });
  const manifest = readManifest(archive.manifestPath);
  const archived = manifest !== null && isFile(archive.dialoguePath);
  if (livePath === null && !archived) return [];

  const manifestRoot = asText(manifest && manifest.workspaceRoot).trim();
  const peekedRoot =
    manifestRoot === '' && livePath ? peekWorkspaceRootFromText(readHead(livePath)) : '';
  const workspaceRoot = manifestRoot || peekedRoot;
  const workspaceRoots = mergeWorkspaceRoots([manifest, { workspaceRoot: peekedRoot }]);
  const metadataComplete = resolveMetadataComplete([manifest]);
  return [
    {
      provider: 'agy',
      sessionId,
      source: livePath ? 'live' : 'archive',
      sourcePath: livePath,
      archived,
      workspaceRoot: workspaceRoot || null,
      workspaceRoots,
      ...(metadataComplete === undefined ? {} : { metadataComplete }),
      title: asText(manifest && manifest.title),
      turnCount: manifest && Array.isArray(manifest.turnOffsets) ? manifest.turnOffsets.length : 0,
      messageCount:
        manifest && Number.isFinite(Number(manifest.messageCount))
          ? Number(manifest.messageCount)
          : manifest && Array.isArray(manifest.turnOffsets)
            ? manifest.turnOffsets.length
            : 0,
      manifest,
      archive,
      storeSession: null,
    },
  ];
}

/**
 * Codex: `sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` (root-level rollouts too).
 * The scan is depth- and entry-bounded and never follows symlinks.
 *
 * @param {string} root
 * @param {string} sessionId
 * @returns {string[]} newest first
 */
function scanCodexRollouts(root, sessionId) {
  const pattern = new RegExp(`^rollout-(?:.*[-_])?${escapeRegExp(sessionId)}\\.jsonl$`);
  /** @type {{ path: string, mtimeMs: number }[]} */
  const matches = [];
  let visited = 0;

  const visit = (dir, depth) => {
    if (depth > CODEX_SCAN_MAX_DEPTH || visited >= CODEX_SCAN_MAX_ENTRIES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited >= CODEX_SCAN_MAX_ENTRIES) return;
      const name = asText(entry.name);
      if (name === '' || entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, name);
      if (entry.isDirectory()) {
        if (!name.startsWith('.')) visit(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !pattern.test(name)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      matches.push({ path: fullPath, mtimeMs });
    }
  };

  visit(root, 0);
  matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return matches.map((match) => match.path);
}

/** Codex: newest matching rollout (+ archive). */
function lookupCodex(context, sessionId) {
  if (!context.codexSessionsRoot) return [];
  const liveMatches = isDirectory(context.codexSessionsRoot)
    ? scanCodexRollouts(context.codexSessionsRoot, sessionId)
    : [];
  const livePath = liveMatches.length > 0 ? liveMatches[0] : null;

  const archive = resolveSessionPaths({
    archiveRoot: context.archiveRoot,
    provider: 'codex',
    sessionId,
  });
  const manifest = readManifest(archive.manifestPath);
  const archived = manifest !== null && isFile(archive.dialoguePath);
  if (livePath === null && !archived) return [];

  const manifestRoot = asText(manifest && manifest.workspaceRoot).trim();
  const peekedRoot =
    manifestRoot === '' && livePath ? peekWorkspaceRootFromText(readHead(livePath)) : '';
  const workspaceRoot = manifestRoot || peekedRoot;
  const workspaceRoots = mergeWorkspaceRoots([manifest, { workspaceRoot: peekedRoot }]);
  const metadataComplete = resolveMetadataComplete([manifest]);
  return [
    {
      provider: 'codex',
      sessionId,
      source: livePath ? 'live' : 'archive',
      sourcePath: livePath,
      archived,
      workspaceRoot: workspaceRoot || null,
      workspaceRoots,
      ...(metadataComplete === undefined ? {} : { metadataComplete }),
      title: asText(manifest && manifest.title),
      turnCount: manifest && Array.isArray(manifest.turnOffsets) ? manifest.turnOffsets.length : 0,
      messageCount:
        manifest && Number.isFinite(Number(manifest.messageCount))
          ? Number(manifest.messageCount)
          : manifest && Array.isArray(manifest.turnOffsets)
            ? manifest.turnOffsets.length
            : 0,
      manifest,
      archive,
      storeSession: null,
      duplicateSources: liveMatches.length > 1 ? liveMatches.slice(1) : undefined,
    },
  ];
}

/**
 * Look a session up in the live bridge store. `sessions` is a public Map on
 * `BridgeStore`; `getSession` is honoured for injected stand-ins.
 *
 * @param {object|null} store
 * @param {string} sessionId
 * @returns {Record<string, any>|null}
 */
function probeStoreSession(store, sessionId) {
  if (!store || typeof store !== 'object') return null;
  const map = store.sessions;
  if (map && typeof map.get === 'function') {
    try {
      const record = map.get(sessionId);
      if (record && typeof record === 'object') return record;
    } catch {
      /* a foreign store shape must never break resolution */
    }
  }
  if (typeof store.getSession === 'function') {
    try {
      const record = store.getSession(sessionId);
      if (record && typeof record === 'object') return record;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** DSH: bridge store, its own session root, then the archive. */
function lookupDsh(context, sessionId) {
  const storeSession = probeStoreSession(context.bridgeStore, sessionId);

  let livePath = null;
  if (context.dshSessionsRoot && isDirectory(context.dshSessionsRoot)) {
    const direct = [
      path.join(context.dshSessionsRoot, `${sessionId}.jsonl`),
      path.join(context.dshSessionsRoot, `${sessionId}.json`),
      path.join(context.dshSessionsRoot, `${sessionId}.jsonl.zstd`),
      path.join(context.dshSessionsRoot, sessionId, 'session.jsonl'),
      path.join(context.dshSessionsRoot, sessionId, 'session.v4.jsonl.zstd'),
    ];
    for (const candidate of direct) {
      if (isFile(candidate)) {
        livePath = candidate;
        break;
      }
    }
    if (livePath === null) {
      let visited = 0;
      /** @param {string} dir @param {number} depth */
      const visit = (dir, depth) => {
        if (depth > DSH_SCAN_MAX_DEPTH || visited >= DSH_SCAN_MAX_ENTRIES) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          visited += 1;
          if (visited >= DSH_SCAN_MAX_ENTRIES) return;
          const name = asText(entry.name);
          if (name === '' || entry.isSymbolicLink()) continue;
          const fullPath = path.join(dir, name);
          if (entry.isDirectory()) {
            if (!name.startsWith('.')) visit(fullPath, depth + 1);
            continue;
          }
          if (entry.isFile() && name.includes(sessionId) && /\.jsonl?$/.test(name)) {
            livePath = fullPath;
            return;
          }
        }
      };
      visit(context.dshSessionsRoot, 0);
    }
  }

  const archive = resolveSessionPaths({
    archiveRoot: context.archiveRoot,
    provider: 'dsh',
    sessionId,
  });
  const manifest = readManifest(archive.manifestPath);
  const archived = manifest !== null && isFile(archive.dialoguePath);
  if (!storeSession && livePath === null && !archived) return [];

  const manifestRoot = asText(manifest && manifest.workspaceRoot).trim();
  const storeRoot = asText(storeSession && storeSession.workspaceRoot).trim();
  const peekedRoot =
    manifestRoot === '' && storeRoot === '' && livePath
      ? peekWorkspaceRootFromText(readHead(livePath))
      : '';
  const workspaceRoot = manifestRoot || storeRoot || peekedRoot;
  const workspaceRoots = mergeWorkspaceRoots([
    manifest,
    storeSession,
    { workspaceRoot: peekedRoot },
  ]);
  const metadataComplete = resolveMetadataComplete([manifest, storeSession]);
  const storeMessages = storeSession && Array.isArray(storeSession.messages) ? storeSession.messages : null;

  return [
    {
      provider: 'dsh',
      sessionId,
      source: storeSession ? 'store' : livePath ? 'live' : 'archive',
      sourcePath: livePath,
      archived,
      workspaceRoot: workspaceRoot || null,
      workspaceRoots,
      ...(metadataComplete === undefined ? {} : { metadataComplete }),
      title: asText(storeSession && storeSession.title) || asText(manifest && manifest.title),
      turnCount: manifest && Array.isArray(manifest.turnOffsets) ? manifest.turnOffsets.length : 0,
      messageCount:
        storeMessages !== null
          ? storeMessages.length
          : manifest && Number.isFinite(Number(manifest.messageCount))
            ? Number(manifest.messageCount)
            : 0,
      manifest,
      archive,
      storeSession,
    },
  ];
}

/** @type {Record<string, (context: any, sessionId: string) => SessionCandidate[]>} */
const PROVIDER_LOOKUPS = Object.freeze({
  agy: lookupAgy,
  codex: lookupCodex,
  dsh: lookupDsh,
});

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Normalize the requested provider against what this resolver was trimmed to.
 *
 * @param {unknown} provider
 * @param {string[]} enabled
 * @returns {{ ok: true, providers: string[] } | { ok: false, code: string, error: string, [key: string]: unknown }}
 */
function normalizeProviderOption(provider, enabled) {
  const requested = asText(provider).trim().toLowerCase();
  if (requested === '' || requested === 'auto') return { ok: true, providers: [...enabled] };
  if (!RESOLVER_PROVIDERS.includes(requested)) {
    return { ok: false, code: 'UNKNOWN_PROVIDER', error: `unknown provider: ${requested}`, provider: requested };
  }
  if (!enabled.includes(requested)) {
    return {
      ok: false,
      code: 'PROVIDER_DISABLED',
      error: `provider ${requested} is not enabled on this resolver`,
      provider: requested,
      providers: [...enabled],
    };
  }
  return { ok: true, providers: [requested] };
}

/**
 * Apply per-call root overrides on top of the resolver's trimmed context.
 *
 * Roots may be passed either to `createSessionResolver(...)` (the documented
 * way for a long-lived bridge) or per call (module-level `resolveSession`).
 * An override can never re-enable a provider that was trimmed away, because a
 * disabled provider has a `null` root to begin with.
 *
 * @param {ReturnType<typeof makeContext>} context
 * @param {Record<string, any>} options
 */
function contextWithRoots(context, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const pick = (value) => asText(value).trim();
  const next = { ...context };

  if (pick(opts.archiveRoot) !== '') next.archiveRoot = path.resolve(pick(opts.archiveRoot));
  if (context.agyBrainRoot !== null && pick(opts.agyBrainRoot) !== '') {
    next.agyBrainRoot = path.resolve(pick(opts.agyBrainRoot));
  }
  if (context.codexSessionsRoot !== null && pick(opts.codexSessionsRoot) !== '') {
    next.codexSessionsRoot = path.resolve(pick(opts.codexSessionsRoot));
  }
  if (context.dshSessionsRoot !== null && pick(opts.dshSessionsRoot) !== '') {
    next.dshSessionsRoot = path.resolve(pick(opts.dshSessionsRoot));
  }
  if (opts.bridgeStore && typeof opts.bridgeStore === 'object') next.bridgeStore = opts.bridgeStore;
  // A per-call root override must never reuse a registry bound to other roots.
  next.registry = null;
  return next;
}

// ---------------------------------------------------------------------------
// Workspace policy layer (`dialogue-workspace-policy.mjs`)
// ---------------------------------------------------------------------------

/**
 * Option keys that switch the frozen policy layer on.
 *
 * A call that names none of them keeps the historical
 * `allowedWorkspaces`/`workspaceRoot` contract byte for byte, so an operator
 * setting `DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS` can never silently change the
 * answer of an existing call.
 */
const POLICY_OPTION_KEYS = Object.freeze([
  'scope',
  'allowRoots',
  'callerRoots',
  'registeredWorkspaces',
  'registeredRoots',
  'workspaceRoots',
  'cwd',
  'allowAllEnabled',
  'callerAllowAll',
]);

/**
 * There is deliberately no `bypassWorkspaceCheck`: a caller either names a
 * policy option or stays on the historical contract.
 *
 * @param {Record<string, any>} opts
 * @returns {boolean}
 */
function policyRequested(opts) {
  for (const key of POLICY_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(opts, key)) return true;
  }
  return false;
}

/** @param {Record<string, any>} opts @returns {string[]} */
function registeredRootList(opts) {
  for (const key of ['registeredWorkspaces', 'registeredRoots', 'workspaceRoots']) {
    const value = opts[key];
    if (Array.isArray(value)) return value.slice();
    if (typeof value === 'string' && value.trim() !== '') return [value];
  }
  return [];
}

/**
 * Build the frozen `visible = serviceAllowed ∩ callerAuthorized ∩ scope` view.
 *
 * The service side is `registeredWorkspaces` / `registeredRoots` /
 * `workspaceRoots` plus the operator whitelist (`allowRoots`, else
 * `DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`); `callerRoots` narrows further and `scope`
 * selects the slice. `cwd` (or the caller's `workspaceRoot`) is the current
 * workspace.
 *
 * @param {Record<string, any>} opts
 * @returns {ReturnType<typeof resolveEffectiveRoots>}
 */
function buildPolicyContext(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const env = options.env === undefined ? process.env : options.env;
  const registeredRoots = registeredRootList(options);
  const currentWorkspace = asText(options.cwd).trim() || asText(options.workspaceRoot).trim();
  const scope = options.scope === undefined ? DEFAULT_WORKSPACE_SCOPE : options.scope;

  const allowRootsPresent = options.allowRoots !== undefined
    ? parseAllowRoots(options.allowRoots).length > 0
    : parseAllowRoots(env ? env[ALLOW_ROOTS_ENV] : '').length > 0;

  // `scope: 'current'` with no service roots at all still means "my own
  // workspace": registering the caller's cwd cannot widen the result, because a
  // current scope always intersects down to exactly that root. When a whitelist
  // exists it stays authoritative, so a cwd can never bypass it.
  if (
    registeredRoots.length === 0
    && allowRootsPresent !== true
    && String(scope).trim().toLowerCase() === 'current'
    && currentWorkspace !== ''
  ) {
    registeredRoots.push(currentWorkspace);
  }

  /** @type {Record<string, any>} */
  const request = { registeredRoots, scope, currentWorkspace, env };
  if (options.allowRoots !== undefined) request.allowRoots = options.allowRoots;
  if (options.callerRoots !== undefined) request.callerRoots = options.callerRoots;
  if (options.allowAllEnabled !== undefined) request.allowAllEnabled = options.allowAllEnabled;
  if (options.callerAllowAll !== undefined) request.callerAllowAll = options.callerAllowAll;
  return resolveEffectiveRoots(request);
}

/**
 * Refuse one candidate the policy cannot see. `null` means "allowed", so the
 * historical success envelope stays untouched.
 *
 * @param {SessionCandidate} candidate
 * @param {ReturnType<typeof buildPolicyContext> | null} policy
 * @param {string} sessionId
 * @param {string} claimed
 * @returns {Record<string, any> | null}
 */
function policyGate(candidate, policy, sessionId, claimed) {
  if (policy === null) return null;

  if (policy.code === POLICY_CODES.INVALID_SCOPE) {
    return {
      ok: false,
      code: POLICY_CODES.INVALID_SCOPE,
      policyCode: POLICY_CODES.INVALID_SCOPE,
      error: `scope must be one of ${WORKSPACE_SCOPES.join(' | ')}`,
      sessionId,
      scope: policy.scope,
    };
  }

  // Every-Root: pass every discovered root plus the completeness flag so the
  // policy denies multi-root sessions whose other root is out of scope and
  // rejects metadataComplete=false outright.
  // A host registration can be the long spelling of a transcript's 8.3
  // Windows path. Use the same native comparison as workspaceVerdict.
  const expandAlias = root => typeof root === 'string' && process.platform === 'win32' &&
    /^[a-z]:[\\/]/i.test(root) && /~\d+(?:[.\\/]|$)/.test(root)
    ? normalizeWorkspacePath(root) : root;
  const verdict = isSessionAllowed(
    {
      workspaceRoot: expandAlias(candidate.workspaceRoot),
      workspaceRoots: candidate.workspaceRoots?.map(expandAlias),
      metadataComplete: candidate.metadataComplete,
    },
    { ...policy, effectiveRoots: policy.effectiveRoots?.map(expandAlias) },
  );
  if (verdict.allowed === true) return null;

  const policyCode = verdict.code || POLICY_CODES.WORKSPACE_SCOPE_DENIED;
  return {
    ok: false,
    code: WORKSPACE_SCOPE_DENIED_CODE,
    policyCode,
    error: `session ${sessionId} is outside the requested workspace scope (${policy.scope})`,
    sessionId,
    provider: candidate.provider,
    reason: policyCode === POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED ? 'ALL_SCOPE_DENIED' : 'NOT_IN_ALLOWED',
    scope: policy.scope,
    sessionWorkspaceRoot: candidate.workspaceRoot,
    requestedWorkspaceRoot: claimed === '' ? null : claimed,
    allowedWorkspaces: Array.isArray(policy.effectiveRoots) ? policy.effectiveRoots.slice() : [],
  };
}

/**
 * Legacy `allowedWorkspaces` gate, now Every-Root:
 *   - `metadataComplete === false` is always refused;
 *   - every known root of a multi-root session must be covered by `allowed`;
 *   - a caller-claimed workspace must match at least one of the session roots.
 *
 * @param {SessionCandidate} candidate @param {string[]} allowed @param {string} claimed */
function workspaceVerdict(candidate, allowed, claimed) {
  const restricted = allowed.length > 0;
  if (restricted && candidate.metadataComplete === false) {
    return { allowed: false, reason: 'NOT_IN_ALLOWED' };
  }
  const roots = Array.isArray(candidate.workspaceRoots) && candidate.workspaceRoots.length > 0
    ? candidate.workspaceRoots.map((root) => asText(root).trim()).filter((root) => root !== '')
    : asText(candidate.workspaceRoot).trim() === ''
      ? []
      : [asText(candidate.workspaceRoot).trim()];
  if (roots.length === 0) return { allowed: true };
  if (claimed !== '' && !roots.some((root) => isSameWorkspace(root, claimed))) {
    return { allowed: false, reason: 'CLAIMED_MISMATCH' };
  }
  if (restricted) {
    for (const root of roots) {
      const normRoot = normalizeWorkspacePath(root) || root;
      const covered = allowed.some((allowedRoot) => {
        const normAllowed = normalizeWorkspacePath(allowedRoot) || allowedRoot;
        return isPathWithinRoot(normRoot, normAllowed) || isSameWorkspace(root, allowedRoot);
      });
      if (!covered) return { allowed: false, reason: 'NOT_IN_ALLOWED' };
    }
  }
  return { allowed: true };
}

/**
 * Descriptor-only fields a registry-backed candidate may expose.
 *
 * @param {Record<string, any>} candidate
 * @returns {Record<string, any>}
 */
function sourceExtras(candidate) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of ['sourceFormat', 'sourcePaths', 'sourceSize', 'sourceMtimeMs', 'sourceFingerprint']) {
    if (candidate[key] !== undefined) out[key] = candidate[key];
  }
  return out;
}

/**
 * Shared tail of every resolution: ambiguity, workspace authorization, policy
 * authorization and the success envelope.
 *
 * @param {ReturnType<typeof makeContext>} context
 * @param {string[]} providers
 * @param {SessionCandidate[]} candidates
 * @param {Record<string, any>} opts
 * @param {string} sessionId
 * @returns {Record<string, any>}
 */
function finalizeResolution(context, providers, candidates, opts, sessionId) {
  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: `session not found on any enabled provider: ${sessionId}`,
      sessionId,
      providers,
      archiveRoot: context.archiveRoot,
    };
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      code: 'AMBIGUOUS_SESSION_ID',
      error: `session id ${sessionId} exists on ${candidates.length} hosts; pass an explicit provider`,
      sessionId,
      candidates: candidates.map(summarizeCandidate),
    };
  }

  const candidate = candidates[0];
  const extras = sourceExtras(candidate);
  const allowed = Array.isArray(opts.allowedWorkspaces)
    ? opts.allowedWorkspaces.map((root) => asText(root).trim()).filter((root) => root !== '')
    : [];
  const claimed = asText(opts.workspaceRoot).trim();
  const verdict = workspaceVerdict(candidate, allowed, claimed);
  if (verdict.allowed !== true) {
    return {
      ok: false,
      code: WORKSPACE_SCOPE_DENIED_CODE,
      error: `session ${sessionId} does not belong to an allowed workspace`,
      sessionId,
      provider: candidate.provider,
      reason: verdict.reason,
      sessionWorkspaceRoot: candidate.workspaceRoot,
      requestedWorkspaceRoot: claimed === '' ? null : claimed,
      allowedWorkspaces: allowed,
    };
  }

  const policy = policyRequested(opts) ? buildPolicyContext(opts) : null;
  const denied = policyGate(candidate, policy, sessionId, claimed);
  // Refusal envelopes stay metadata-free: no title, transcript, manifest,
  // sourcePaths or export paths leak before authorization succeeds.
  if (denied !== null) return denied;

  return {
    ok: true,
    provider: candidate.provider,
    sessionId,
    source: candidate.source,
    sourcePath: candidate.sourcePath,
    archived: candidate.archived,
    workspaceRoot: candidate.workspaceRoot,
    workspaceRoots: Array.isArray(candidate.workspaceRoots) ? candidate.workspaceRoots.slice() : [],
    ...(candidate.metadataComplete === undefined
      ? {}
      : { metadataComplete: candidate.metadataComplete }),
    title: candidate.title,
    turnCount: candidate.turnCount,
    messageCount: candidate.messageCount,
    dialoguePath: candidate.archive.dialoguePath,
    manifestPath: candidate.archive.manifestPath,
    archiveDir: candidate.archive.dir,
    manifest: candidate.manifest,
    storeSession: candidate.storeSession,
    ...extras,
    ...(policy === null
      ? {}
      : {
          scope: policy.scope,
          policy: { scope: policy.scope, code: policy.code, allowAll: policy.allowAll === true },
        }),
  };
}

// ---------------------------------------------------------------------------
// Archiving + quoting
// ---------------------------------------------------------------------------

/**
 * Ensure `dialogue.md` exists and is current, then report what happened.
 *
 * @param {ReturnType<typeof makeContext>} context
 * @param {Record<string, any>} resolved
 * @param {Record<string, any>} options
 * @returns {Record<string, any>}
 */
async function ensureDialogue(context, resolved, options) {
  const provider = resolved.provider;
  const sessionId = resolved.sessionId;
  const archiveRoot = context.archiveRoot;
  const force = options.force === true;
  const title = asText(options.title).trim() || undefined;
  const workspaceRoot = asText(resolved.workspaceRoot).trim() || undefined;
  const workspaceRoots =
    Array.isArray(resolved.workspaceRoots) && resolved.workspaceRoots.length > 0
      ? resolved.workspaceRoots.slice()
      : undefined;
  const metadataComplete =
    typeof resolved.metadataComplete === 'boolean' ? resolved.metadataComplete : undefined;
  const sourcePath = asText(resolved.sourcePath).trim() || undefined;
  const declaredPaths = Array.isArray(resolved.sourcePaths)
    ? resolved.sourcePaths.map((entry) => asText(entry).trim()).filter((entry) => entry !== '')
    : [];
  const sourceFormat = asText(resolved.sourceFormat).trim() || undefined;

  // In-memory DSH session: fold the store's own messages (already trimmed to
  // CONTEXT_MESSAGE_LIMIT) into the archive through the DSH extractor.
  if (resolved.storeSession && typeof resolved.storeSession === 'object') {
    const rawText = serializeDshMessages(resolved.storeSession.messages);
    if (rawText !== '[]') {
      const exported = await exportDialogue({
        provider,
        sessionId,
        rawText,
        archiveRoot,
        title,
        workspaceRoot,
        workspaceRoots,
        metadataComplete,
        ...decoderOptionsFrom(options),
        force,
      });
      if (exported.ok === true) return exported;
    }
  }

  if (sourcePath !== undefined || declaredPaths.length > 0) {
    // `exportDialogue` owns the source pipeline: plain JSON/JSONL and
    // `.jsonl.zstd` are both streamed through `dialogue-source-reader.mjs`
    // there, so this resolver never reads transcript bytes itself.
    const exported = await exportDialogue({
      provider,
      sessionId,
      sourcePath,
      sourcePaths: declaredPaths.length > 0 ? declaredPaths : undefined,
      sourceFormat,
      archiveRoot,
      title,
      workspaceRoot,
      workspaceRoots,
      metadataComplete,
      ...decoderOptionsFrom(options),
      force,
    });
    if (exported.ok === true) return exported;
    // A missing/unreadable live source may still have an archive to serve.
    if (exported.error !== 'SOURCE_MISSING' && !resolved.archived) return exported;
  }

  // Archive-only: report the cache exactly like a degraded live export.
  const manifest = resolved.manifest || readManifest(resolved.manifestPath);
  if (!manifest || !isFile(resolved.dialoguePath)) {
    return {
      ok: false,
      error: 'ARCHIVE_MISSING',
      provider,
      sessionId,
      dialoguePath: resolved.dialoguePath,
      manifestPath: resolved.manifestPath,
    };
  }
  return {
    ok: true,
    reused: true,
    degraded: true,
    reason: 'SOURCE_MISSING',
    provider,
    sessionId,
    dialoguePath: resolved.dialoguePath,
    manifestPath: resolved.manifestPath,
    manifest,
    turnCount: Array.isArray(manifest.turnOffsets) ? manifest.turnOffsets.length : 0,
    messageCount: Number.isFinite(Number(manifest.messageCount))
      ? Number(manifest.messageCount)
      : Array.isArray(manifest.turnOffsets)
        ? manifest.turnOffsets.length
        : 0,
    sourceAvailable: false,
  };
}

/** @param {unknown} view @returns {'dialogue'|'evidence'|null} */
function normalizeView(view) {
  const text = asText(view).trim().toLowerCase();
  if (text === '' || text === DEFAULT_VIEW) return DEFAULT_VIEW;
  if (text === 'evidence') return 'evidence';
  return null;
}

/**
 * @param {ReturnType<typeof makeContext>} context
 * @param {Record<string, any>} options
 * @returns {Record<string, any>}
 */
async function quoteSessionDialogueWith(context, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const view = normalizeView(opts.view);
  if (view === null) {
    return {
      ok: false,
      code: 'INVALID_VIEW',
      error: `view must be one of ${QUOTE_VIEWS.join(' | ')}`,
      view: opts.view,
    };
  }

  const effective = contextWithRoots(context, opts);
  const resolved = await resolveSessionWith(effective, opts);
  if (resolved.ok !== true) return { ...resolved, view };

  const provider = resolved.provider;
  const sessionId = resolved.sessionId;

  let exported;
  try {
    exported = await ensureDialogue(effective, resolved, opts);
  } catch (error) {
    return {
      ok: false,
      code: 'EXPORT_FAILED',
      error: error instanceof Error ? error.message : String(error),
      provider,
      sessionId,
      view,
    };
  }
  if (exported.ok !== true) {
    // `exportDialogue` already speaks the frozen `{reasonCode,status,retryable}`
    // triple: a `.jsonl.zstd` source without a decoder lands here as
    // `ZSTD_DECODER_UNAVAILABLE` with `status: 'degraded'`.
    const status = asText(exported.status).trim();
    const reasonCode = asText(exported.reasonCode).trim();
    return {
      ok: false,
      code: exported.error || reasonCode || 'EXPORT_FAILED',
      ...(reasonCode === '' ? {} : { reasonCode }),
      ...(status === '' ? {} : { status, degraded: status === 'degraded' }),
      retryable: exported.retryable === true,
      error: exported.detail || exported.error || reasonCode || 'dialogue export failed',
      provider,
      sessionId,
      view,
      dialoguePath: exported.dialoguePath,
      manifestPath: exported.manifestPath,
    };
  }

  const evidenceRaw = view === 'evidence'
    ? await loadRawTextAsync(provider, resolved, opts)
    : null;
  return buildQuoteEnvelope(effective, resolved, exported, view, opts, evidenceRaw);
}

/**
 * Descriptor provenance for a quote envelope. Empty for the historical
 * lookups, so their envelopes keep exactly the same keys.
 *
 * @param {Record<string, any>} resolved
 * @returns {Record<string, any>}
 */
function quoteSourceExtras(resolved) {
  const extras = {};
  if (resolved && resolved.policy && typeof resolved.policy === 'object') {
    extras.policy = resolved.policy;
  }
  if (resolved && Array.isArray(resolved.workspaceRoots) && resolved.workspaceRoots.length > 0) {
    extras.workspaceRoots = resolved.workspaceRoots.slice();
  }
  if (resolved && typeof resolved.metadataComplete === 'boolean') {
    extras.metadataComplete = resolved.metadataComplete;
  }
  const paths = Array.isArray(resolved.sourcePaths)
    ? resolved.sourcePaths.map((entry) => asText(entry).trim()).filter((entry) => entry !== '')
    : [];
  if (paths.length > 0) {
    extras.sourceFormat = asText(resolved.sourceFormat) || detectSourceFormat(paths[0]);
    extras.sourcePaths = paths;
  }
  return extras;
}

/**
 * Shared quote tail: turn counts, the evidence window and the dialogue slice.
 *
 * `rawText` carries the transcript already read through
 * `dialogue-source-reader.mjs` (the async mainline, including `.jsonl.zstd`);
 * the synchronous path passes its own bounded read, so both views answer from
 * one code path.
 *
 * @param {ReturnType<typeof makeContext>} effective
 * @param {Record<string, any>} resolved
 * @param {Record<string, any>} exported
 * @param {'dialogue'|'evidence'} view
 * @param {Record<string, any>} options
 * @param {{ ok: true, text: string } | { ok: false, reason: string } | null} rawText
 * @returns {Record<string, any>}
 */
function buildQuoteEnvelope(effective, resolved, exported, view, options, rawText) {
  const opts = options && typeof options === 'object' ? options : {};
  const provider = resolved.provider;
  const sessionId = resolved.sessionId;
  const manifest = toObj(exported.manifest) || {};
  const title = asText(resolved.title) || asText(manifest.title);
  const workspaceRoot = asText(resolved.workspaceRoot) || asText(manifest.workspaceRoot);
  const turnCount =
    Number.isFinite(Number(exported.turnCount)) && Number(exported.turnCount) > 0
      ? Number(exported.turnCount)
      : Array.isArray(manifest.turnOffsets)
        ? manifest.turnOffsets.length
        : 0;
  const messageCount = Number.isFinite(Number(exported.messageCount))
    ? Number(exported.messageCount)
    : turnCount;

  if (view === 'evidence') {
    const raw = rawText || { ok: false, reason: 'SOURCE_UNAVAILABLE' };
    if (raw.ok !== true) {
      return {
        ok: false,
        code: 'EVIDENCE_SOURCE_UNAVAILABLE',
        error: `no live transcript for session ${sessionId} (${raw.reason})`,
        reason: raw.reason,
        provider,
        sessionId,
        view,
        dialoguePath: exported.dialoguePath,
        manifestPath: exported.manifestPath,
      };
    }
    const turn = toPositiveInt(
      opts.turn,
      toPositiveInt(opts.fromTurn, 1),
    );
    const maxChars = toPositiveInt(opts.maxChars, DEFAULT_EVIDENCE_MAX_CHARS);
    const evidence = extractEvidenceForTurn({ provider, rawText: raw.text, turn, maxChars });
    if (evidence.ok !== true) {
      return {
        ok: false,
        code: evidence.error || 'EVIDENCE_FAILED',
        error: `no evidence for turn ${turn}`,
        turn,
        provider,
        sessionId,
        view,
        totalTurns: evidence.totalTurns,
        dialoguePath: exported.dialoguePath,
        manifestPath: exported.manifestPath,
      };
    }
    return {
      ok: true,
      provider,
      sessionId,
      view: 'evidence',
      title,
      workspaceRoot: workspaceRoot || null,
      ...quoteSourceExtras(resolved),
      dialoguePath: exported.dialoguePath,
      manifestPath: exported.manifestPath,
      reused: exported.reused === true,
      degraded: exported.degraded === true,
      turn: evidence.turn,
      turnCount,
      messageCount,
      totalTurns: evidence.totalTurns,
      window: evidence.window,
      evidence: evidence.evidence,
      returnedRange: { fromTurn: evidence.turn, toTurn: evidence.turn },
      truncated: evidence.truncated === true,
      maxChars: evidence.maxChars,
      text: evidence.text,
    };
  }

  // Anchor recent turns to this export, never to a cached preview count.
  const lastTurns = toPositiveInt(opts.lastTurns, 0);
  const recent = lastTurns > 0 && opts.turn == null && opts.fromTurn == null && opts.toTurn == null;
  const slice = readDialogueSlice({
    provider,
    sessionId,
    archiveRoot: effective.archiveRoot,
    dialoguePath: exported.dialoguePath,
    manifest: exported.manifest,
    fromTurn: recent ? Math.max(1, turnCount - lastTurns + 1) : toIntegerOrUndefined(opts.fromTurn),
    toTurn: toIntegerOrUndefined(opts.toTurn),
    turn: toIntegerOrUndefined(opts.turn),
    charOffset: opts.charOffset,
    maxChars: toPositiveInt(opts.maxChars, DEFAULT_SLICE_MAX_CHARS),
  });
  if (slice.ok !== true) {
    return {
      ok: false,
      code: slice.error || 'SLICE_FAILED',
      error: `cannot slice dialogue for ${sessionId}`,
      provider,
      sessionId,
      view,
      dialoguePath: exported.dialoguePath,
      manifestPath: exported.manifestPath,
      ...(slice.turn !== undefined ? { turn: slice.turn } : {}),
      ...(slice.fromTurn !== undefined ? { fromTurn: slice.fromTurn, toTurn: slice.toTurn } : {}),
      ...(slice.totalTurns !== undefined ? { totalTurns: slice.totalTurns } : {}),
    };
  }

  return {
    ok: true,
    provider,
    sessionId,
    view: 'dialogue',
    title,
    workspaceRoot: workspaceRoot || null,
    ...quoteSourceExtras(resolved),
    dialoguePath: exported.dialoguePath,
    manifestPath: exported.manifestPath,
    reused: exported.reused === true,
    degraded: exported.degraded === true,
    turnCount: turnCount || slice.totalTurns,
    messageCount,
    totalTurns: slice.totalTurns,
    returnedRange: slice.returnedRange,
    truncated: slice.truncated === true,
    maxChars: slice.maxChars,
    // Resume point from the exporter, passed through untouched; a slice that
    // returned everything carries neither field (never `null`/`undefined`).
    ...(slice.nextLine === undefined ? {} : { nextLine: slice.nextLine }),
    ...(slice.nextTurn === undefined ? {} : { nextTurn: slice.nextTurn }),
    ...(slice.charOffset !== undefined ? { charOffset: slice.charOffset } : {}),
    ...(slice.nextCharOffset !== undefined ? { nextCharOffset: slice.nextCharOffset } : {}),
    turns: slice.turns,
    text: slice.text,
  };
}

// ---------------------------------------------------------------------------
// Async mainline: provider registry + one source-reading pipeline
// ---------------------------------------------------------------------------

/** Reader/decoder seams a caller may inject (never a policy bypass). */
const READER_OPTION_KEYS = Object.freeze([
  'zlibModule',
  'zstdBin',
  'zstdRuntime',
  'execPath',
  'zstdOptions',
  'disableNative',
  'disableCli',
  'maxConcurrency',
  'maxBytes',
  'maxLineBytes',
  'timeoutMs',
  'signal',
]);

/**
 * @param {Record<string, any>} opts
 * @returns {Record<string, any>}
 */
function decoderOptionsFrom(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  /** @type {Record<string, any>} */
  const out = {};
  if (options.zstd && typeof options.zstd === 'object' && !Array.isArray(options.zstd)) {
    Object.assign(out, options.zstd);
  }
  for (const key of READER_OPTION_KEYS) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

/**
 * One registry per effective context, built from the roots this resolver was
 * trimmed to. A provider removed by `createSessionResolver({ providers })` is
 * never even constructed here.
 *
 * @param {ReturnType<typeof makeContext>} context
 * @returns {ReturnType<typeof createDefaultProviderRegistry> | null}
 */
function registryFor(context) {
  if (context.registry && typeof context.registry.resolveById === 'function') return context.registry;
  /** @type {Record<string, any>} */
  const config = { providers: [...context.providers], peekWorkspace: true };
  if (context.maxEntries !== undefined) config.maxEntries = context.maxEntries;
  if (context.agyBrainRoot) config.brainRoot = context.agyBrainRoot;
  if (context.codexSessionsRoot) config.sessionsRoot = context.codexSessionsRoot;
  if (context.dshSessionsRoot) {
    const base = path.basename(context.dshSessionsRoot).toLowerCase();
    config.dshHome = base === 'sessions' ? path.dirname(context.dshSessionsRoot) : context.dshSessionsRoot;
  }

  /** @type {ReturnType<typeof createDefaultProviderRegistry> | null} */
  let registry = null;
  try {
    registry = createDefaultProviderRegistry(config);
  } catch {
    // A hostile/partial layout must degrade to the historical lookups, never
    // make resolution throw.
    registry = null;
  }
  context.registry = registry;
  return registry;
}

/**
 * Sniff a source's owning workspace through the shared reader (so a
 * `.jsonl.zstd` head decodes exactly like a plain one).
 *
 * @param {string} provider
 * @param {string} sessionId
 * @param {string} sourcePath
 * @param {Record<string, any>} opts
 * @returns {Promise<string>}
 */
async function peekWorkspaceRootAsync(provider, sessionId, sourcePath, opts) {
  const text = asText(sourcePath).trim();
  if (text === '') return '';
  try {
    const head = await readSourceHead(
      { provider, sessionId, sourcePath: text, sourceFormat: detectSourceFormat(text) },
      { ...decoderOptionsFrom(opts), maxLines: 32 },
    );
    return peekWorkspaceRootFromText(asText(head && head.text));
  } catch {
    return '';
  }
}

/**
 * Describe one provider's candidate asynchronously.
 *
 * The injected registry answers first (multi-file sets, `.jsonl.zstd`,
 * fingerprints); the historical per-provider lookup stays as a parity fallback,
 * so a custom root shape or an archive-only session cannot regress.
 *
 * @param {ReturnType<typeof makeContext>} context
 * @param {string} provider
 * @param {string} sessionId
 * @param {Record<string, any>} opts
 * @returns {Promise<SessionCandidate | null>}
 */
async function describeCandidateAsync(context, provider, sessionId, opts) {
  const archive = resolveSessionPaths({
    archiveRoot: context.archiveRoot,
    provider,
    sessionId,
  });
  const manifest = readManifest(archive.manifestPath);
  const archived = manifest !== null && isFile(archive.dialoguePath);
  const storeSession = provider === 'dsh' ? probeStoreSession(context.bridgeStore, sessionId) : null;

  /** @type {Record<string, any> | null} */
  let descriptor = null;
  const registry = registryFor(context);
  if (registry) {
    try {
      const hit = await registry.resolveById(sessionId, { provider });
      if (hit && hit.ok === true && hit.descriptor) descriptor = hit.descriptor;
    } catch {
      descriptor = null;
    }
  }

  if (descriptor === null && !archived && storeSession === null) {
    const lookup = PROVIDER_LOOKUPS[provider];
    const fallback = typeof lookup === 'function' ? lookup(context, sessionId) : [];
    if (fallback.length > 0) return fallback[0];
  }
  if (descriptor === null && !archived && storeSession === null) return null;

  const declared = descriptor && Array.isArray(descriptor.sourcePaths)
    ? descriptor.sourcePaths.map((entry) => asText(entry).trim()).filter((entry) => entry !== '')
    : [];
  const primary = asText(descriptor && descriptor.sourcePath).trim();
  const sourcePaths = declared.length > 0 ? declared : (primary === '' ? [] : [primary]);
  const manifestRoot = asText(manifest && manifest.workspaceRoot).trim();
  const storeRoot = asText(storeSession && storeSession.workspaceRoot).trim();
  const storeMessages = storeSession && Array.isArray(storeSession.messages) ? storeSession.messages : null;

  let workspaceRoot = asText(descriptor && descriptor.workspaceRoot).trim() || manifestRoot || storeRoot;
  if (workspaceRoot === '' && primary !== '') {
    workspaceRoot = await peekWorkspaceRootAsync(provider, sessionId, primary, opts);
  }
  const workspaceRoots = mergeWorkspaceRoots([
    descriptor,
    manifest,
    storeSession,
    { workspaceRoot },
  ]);
  if (workspaceRoot === '' && workspaceRoots.length > 0) workspaceRoot = workspaceRoots[0];
  // A descriptor with no trusted roots reports `metadataComplete: false` only
  // because its trusted scan found nothing; that is legacy metadata, not a
  // proven partial multi-root view, so it must not override the historical
  // root-based gate. Descriptors that actually discovered roots keep the flag.
  const descriptorHasRoots =
    Array.isArray(descriptor && descriptor.workspaceRoots)
      ? descriptor.workspaceRoots.length > 0
      : asText(descriptor && descriptor.workspaceRoot).trim() !== '';
  const descriptorMetadata =
    descriptor && typeof descriptor.metadataComplete === 'boolean' && descriptorHasRoots
      ? { metadataComplete: descriptor.metadataComplete }
      : null;
  // A truncated peek cannot authorize a quote. Reuse a trusted full scan
  // only for the identical file set and keep the union of all known roots.
  const partialAgy = provider === 'agy' && descriptor?.metadataComplete === false;
  const scanned = partialAgy && manifest?.metadataComplete === true &&
    (manifest.workspaceSummaryKey ?? null) === workspaceSummaryKey(descriptor.hostWorkspaceSummary) &&
    !!descriptor.sourceFingerprint && manifest.workspaceScanFingerprint === descriptor.sourceFingerprint &&
    manifest.sourceFingerprint === descriptor.sourceFingerprint;
  const metadataComplete = partialAgy ? Boolean(scanned)
    : resolveMetadataComplete([descriptorMetadata, manifest, storeSession]);

  const descriptorFormat = asText(descriptor && descriptor.sourceFormat);
  const sourceFormat = descriptorFormat || (primary === '' ? undefined : detectSourceFormat(primary));

  return {
    provider,
    sessionId,
    source: storeSession !== null ? 'store' : primary !== '' ? 'live' : 'archive',
    sourcePath: primary === '' ? null : primary,
    archived,
    workspaceRoot: workspaceRoot === '' ? null : workspaceRoot,
    workspaceRoots,
    ...(metadataComplete === undefined ? {} : { metadataComplete }),
    title: asText(storeSession && storeSession.title) || asText(manifest && manifest.title),
    turnCount: manifest && Array.isArray(manifest.turnOffsets) ? manifest.turnOffsets.length : 0,
    messageCount:
      storeMessages !== null
        ? storeMessages.length
        : manifest && Number.isFinite(Number(manifest.messageCount))
          ? Number(manifest.messageCount)
          : manifest && Array.isArray(manifest.turnOffsets)
            ? manifest.turnOffsets.length
            : 0,
    manifest,
    archive,
    storeSession,
    sourceFormat,
    sourcePaths: sourcePaths.length > 0 ? sourcePaths : undefined,
    sourceSize:
      descriptor && Number.isFinite(Number(descriptor.sourceSize)) ? Number(descriptor.sourceSize) : undefined,
    sourceMtimeMs:
      descriptor && Number.isFinite(Number(descriptor.sourceMtimeMs))
        ? Number(descriptor.sourceMtimeMs)
        : undefined,
    sourceFingerprint: asText(descriptor && descriptor.sourceFingerprint) || undefined,
  };
}

/**
 * Resolve a Session ID through the provider registry (async mainline).
 *
 * Same contract as the synchronous `resolveSession`: `auto` probes every
 * enabled host, two owners are `AMBIGUOUS_SESSION_ID`, and a refused workspace
 * is `WORKSPACE_SCOPE_DENIED`.
 *
 * @param {ReturnType<typeof makeContext>} context
 * @param {Record<string, any>} [options]
 * @returns {Promise<Record<string, any>>}
 */
async function resolveSessionWith(context, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const effective = contextWithRoots(context, opts);
  const sessionId = asText(opts.sessionId).trim();
  if (sessionId === '') {
    return { ok: false, code: 'SESSION_ID_REQUIRED', error: 'sessionId is required' };
  }
  if (!isValidSessionId(sessionId)) {
    return {
      ok: false,
      code: 'INVALID_SESSION_ID',
      error: `sessionId must be a single [A-Za-z0-9._-] segment: ${sessionId}`,
      sessionId,
    };
  }

  const requested = normalizeProviderOption(opts.provider, effective.providers);
  if (requested.ok !== true) return requested;

  /** @type {SessionCandidate[]} */
  const candidates = [];
  /** @type {Array<{ provider: string, message: string }>} */
  const errors = [];

  for (const provider of requested.providers) {
    try {
      const candidate = await describeCandidateAsync(effective, provider, sessionId, opts);
      if (candidate) candidates.push(candidate);
    } catch (error) {
      errors.push({
        provider,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (candidates.length === 0 && errors.length > 0) {
    return {
      ok: false,
      code: 'RESOLVE_FAILED',
      error: `could not probe ${errors.length} provider(s) for session ${sessionId}`,
      sessionId,
      providers: requested.providers,
      errors,
    };
  }

  return finalizeResolution(effective, requested.providers, candidates, opts, sessionId);
}

/**
 * Raw transcript for `view: 'evidence'`: the one `dialogue-source-reader`
 * pipeline, so plain `json`/`jsonl` and `.jsonl.zstd` files share a road.
 *
 * @param {string} provider
 * @param {Record<string, any>} resolved
 * @param {Record<string, any>} options
 * @returns {Promise<Record<string, any>>}
 */
async function loadRawTextAsync(provider, resolved, options) {
  if (resolved.storeSession && typeof resolved.storeSession === 'object') {
    const storeText = serializeDshMessages(resolved.storeSession.messages);
    if (storeText !== '[]') return { ok: true, text: storeText, source: 'store' };
  }

  const declared = Array.isArray(resolved.sourcePaths)
    ? resolved.sourcePaths.map((entry) => asText(entry).trim()).filter((entry) => entry !== '')
    : [];
  const primary = asText(resolved.sourcePath).trim();
  const paths = declared.length > 0 ? declared : (primary === '' ? [] : [primary]);
  if (paths.length === 0) {
    return {
      ok: false,
      code: 'SOURCE_UNAVAILABLE',
      reasonCode: 'SOURCE_UNAVAILABLE',
      status: 'error',
      retryable: false,
      reason: 'SOURCE_UNAVAILABLE',
      paths,
    };
  }

  /** @type {Record<string, any>} */
  const descriptor = {
    provider,
    sessionId: resolved.sessionId,
    sourceFormat: asText(resolved.sourceFormat) || detectSourceFormat(paths[0]),
  };
  if (declared.length > 0) descriptor.sourcePaths = declared;
  else descriptor.sourcePath = primary;

  try {
    const text = await readSourceTextUnified(descriptor, decoderOptionsFrom(options));
    return { ok: true, text, source: 'source' };
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'SOURCE_READ_FAILED';
    return {
      ok: false,
      code,
      reasonCode: error && typeof error.reasonCode === 'string' ? error.reasonCode : code,
      status: error && typeof error.status === 'string' ? error.status : 'error',
      retryable: error ? error.retryable === true : false,
      reason: code,
      paths,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/**
 * Build a resolver trimmed to an explicit provider set.
 *
 * `createSessionResolver({ providers: ['dsh', 'agy'] })` never touches
 * `~/.codex` and never loads a Codex adapter, so the dual-end bridge can reuse
 * this module with zero Codex dependency.
 *
 * @param {{
 *   providers?: string[],
 *   archiveRoot?: string,
 *   agyBrainRoot?: string,
 *   codexSessionsRoot?: string,
 *   dshSessionsRoot?: string,
 *   bridgeStore?: object,
 * }} [config]
 */
export function createSessionResolver(config = {}) {
  const context = makeContext(config);
  const resolve = (options = {}) => resolveSessionWith(context, options);
  const quote = (options = {}) => quoteSessionDialogueWith(context, options);
  return {
    providers: [...context.providers],
    archiveRoot: context.archiveRoot,
    agyBrainRoot: context.agyBrainRoot,
    codexSessionsRoot: context.codexSessionsRoot,
    dshSessionsRoot: context.dshSessionsRoot,
    hasProvider: (provider) => context.hasProvider(asText(provider).trim().toLowerCase()),
    /** @param {Record<string, any>} [options] @returns {Promise<Record<string, any>>} */
    resolveSession: resolve,
    /** `resolveSessionAsync` is the same function, kept for existing callers. */
    resolveSessionAsync: resolve,
    /** @param {Record<string, any>} [options] @returns {Promise<Record<string, any>>} */
    quoteSessionDialogue: quote,
    /** `quoteSessionDialogueAsync` is the same function, kept for compatibility. */
    quoteSessionDialogueAsync: quote,
    /** The frozen policy view for these options (no session involved). */
    resolveWorkspaceScope: (options = {}) => buildPolicyContext(options),
  };
}

/**
 * Module-level convenience: resolve on every built-in provider.
 *
 * The one pipeline: the provider registry enumerates, and every transcript
 * (plain `json`/`jsonl` or `.jsonl.zstd`) is read by `dialogue-source-reader`
 * inside the async `exportDialogue`.
 *
 * @param {Record<string, any>} [options]
 * @returns {Promise<Record<string, any>>}
 */
export function resolveSession(options = {}) {
  return resolveSessionWith(makeContext({ providers: RESOLVER_PROVIDERS }), options);
}

/**
 * Module-level convenience: quote on every built-in provider.
 *
 * @param {Record<string, any>} [options]
 * @returns {Promise<Record<string, any>>}
 */
export function quoteSessionDialogue(options = {}) {
  return quoteSessionDialogueWith(makeContext({ providers: RESOLVER_PROVIDERS }), options);
}

/** Backward-compatible aliases of the one async pipeline. */
export {
  quoteSessionDialogue as quoteSessionDialogueAsync,
  resolveSession as resolveSessionAsync,
};

export default {
  RESOLVER_PROVIDERS,
  QUOTE_VIEWS,
  DEFAULT_WORKSPACE_SCOPE,
  WORKSPACE_SCOPE_DENIED_CODE,
  WORKSPACE_SCOPES,
  ALLOW_ROOTS_ENV,
  POLICY_CODES,
  createSessionResolver,
  resolveSession,
  resolveSessionAsync: resolveSession,
  quoteSessionDialogue,
  quoteSessionDialogueAsync: quoteSessionDialogue,
  normalizeWorkspacePath,
  isSameWorkspace,
  defaultAgyBrainRoot,
  resolveAgyBrainRoot,
  resolveAgyBrainRoots,
  defaultCodexSessionsRoot,
  defaultDshSessionsRoot,
};
