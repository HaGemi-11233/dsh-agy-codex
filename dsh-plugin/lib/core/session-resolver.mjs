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
  extractEvidenceForTurn,
  readDialogueSlice,
  resolveArchiveRoot,
  resolveSessionPaths,
} from './dialogue-exporter.mjs';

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
/** A session id is one path segment; nothing else may reach the filesystem. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_SESSION_ID_LENGTH = 120;
/** Refuse to load a runaway transcript into memory for evidence extraction. */
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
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
 * Load a whole transcript for evidence extraction.
 *
 * @param {string} filePath
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
function readSourceText(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, reason: 'SOURCE_NOT_FILE' };
    if (stat.size > MAX_SOURCE_BYTES) return { ok: false, reason: 'SOURCE_TOO_LARGE' };
    return { ok: true, text: fs.readFileSync(filePath, 'utf8') };
  } catch {
    return { ok: false, reason: 'SOURCE_UNREADABLE' };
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

  const tag = head.match(/<cwd>\s*([^<]{2,4096}?)\s*<\/cwd>/i);
  if (tag) return tag[1].trim();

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
  return raw.replace(/\\\\/g, '\\').replace(/\\"/g, '"').trim();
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
      ? path.resolve(asText(opts.agyBrainRoot).trim() || defaultAgyBrainRoot())
      : null,
    codexSessionsRoot: has('codex')
      ? path.resolve(asText(opts.codexSessionsRoot).trim() || defaultCodexSessionsRoot())
      : null,
    dshSessionsRoot: has('dsh')
      ? path.resolve(asText(opts.dshSessionsRoot).trim() || defaultDshSessionsRoot())
      : null,
    bridgeStore: opts.bridgeStore && typeof opts.bridgeStore === 'object' ? opts.bridgeStore : null,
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
 *   workspaceRoot: string|null, title: string,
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
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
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
  const workspaceRoot = manifestRoot || (livePath ? peekWorkspaceRootFromText(readHead(livePath)) : '');
  return [
    {
      provider: 'agy',
      sessionId,
      source: livePath ? 'live' : 'archive',
      sourcePath: livePath,
      archived,
      workspaceRoot: workspaceRoot || null,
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
  const workspaceRoot = manifestRoot || (livePath ? peekWorkspaceRootFromText(readHead(livePath)) : '');
  return [
    {
      provider: 'codex',
      sessionId,
      source: livePath ? 'live' : 'archive',
      sourcePath: livePath,
      archived,
      workspaceRoot: workspaceRoot || null,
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
      path.join(context.dshSessionsRoot, sessionId, 'session.jsonl'),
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
  const workspaceRoot =
    manifestRoot || storeRoot || (livePath ? peekWorkspaceRootFromText(readHead(livePath)) : '');
  const storeMessages = storeSession && Array.isArray(storeSession.messages) ? storeSession.messages : null;

  return [
    {
      provider: 'dsh',
      sessionId,
      source: storeSession ? 'store' : livePath ? 'live' : 'archive',
      sourcePath: livePath,
      archived,
      workspaceRoot: workspaceRoot || null,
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
  return next;
}

/**
 * @param {SessionCandidate} candidate @param {string[]} allowed @param {string} claimed */
function workspaceVerdict(candidate, allowed, claimed) {
  const target = asText(candidate.workspaceRoot).trim();
  if (target === '') return { allowed: true };
  if (claimed !== '' && !isSameWorkspace(target, claimed)) {
    return { allowed: false, reason: 'CLAIMED_MISMATCH' };
  }
  if (allowed.length > 0 && !allowed.some((root) => isSameWorkspace(target, root))) {
    return { allowed: false, reason: 'NOT_IN_ALLOWED' };
  }
  return { allowed: true };
}

/**
 * @param {ReturnType<typeof makeContext>} context
 * @param {Record<string, any>} options
 * @returns {Record<string, any>}
 */
function resolveSessionWith(context, options = {}) {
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
  for (const provider of requested.providers) {
    const lookup = PROVIDER_LOOKUPS[provider];
    if (!lookup) continue;
    for (const candidate of lookup(effective, sessionId)) {
      if (candidate) candidates.push(candidate);
    }
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: `session not found on any enabled provider: ${sessionId}`,
      sessionId,
      providers: requested.providers,
      archiveRoot: effective.archiveRoot,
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
  const allowed = Array.isArray(opts.allowedWorkspaces)
    ? opts.allowedWorkspaces.map((root) => asText(root).trim()).filter((root) => root !== '')
    : [];
  const claimed = asText(opts.workspaceRoot).trim();
  const verdict = workspaceVerdict(candidate, allowed, claimed);
  if (verdict.allowed !== true) {
    return {
      ok: false,
      code: 'WORKSPACE_SCOPE_DENIED',
      error: `session ${sessionId} does not belong to an allowed workspace`,
      sessionId,
      provider: candidate.provider,
      reason: verdict.reason,
      sessionWorkspaceRoot: candidate.workspaceRoot,
      requestedWorkspaceRoot: claimed === '' ? null : claimed,
      allowedWorkspaces: allowed,
    };
  }

  return {
    ok: true,
    provider: candidate.provider,
    sessionId,
    source: candidate.source,
    sourcePath: candidate.sourcePath,
    archived: candidate.archived,
    workspaceRoot: candidate.workspaceRoot,
    title: candidate.title,
    turnCount: candidate.turnCount,
    messageCount: candidate.messageCount,
    dialoguePath: candidate.archive.dialoguePath,
    manifestPath: candidate.archive.manifestPath,
    archiveDir: candidate.archive.dir,
    manifest: candidate.manifest,
    storeSession: candidate.storeSession,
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
function ensureDialogue(context, resolved, options) {
  const provider = resolved.provider;
  const sessionId = resolved.sessionId;
  const archiveRoot = context.archiveRoot;
  const force = options.force === true;
  const title = asText(options.title).trim() || undefined;
  const workspaceRoot = asText(resolved.workspaceRoot).trim() || undefined;

  // In-memory DSH session: fold the store's own messages (already trimmed to
  // CONTEXT_MESSAGE_LIMIT) into the archive through the DSH extractor.
  if (resolved.storeSession && typeof resolved.storeSession === 'object') {
    const rawText = serializeDshMessages(resolved.storeSession.messages);
    if (rawText !== '[]') {
      const exported = exportDialogue({
        provider,
        sessionId,
        rawText,
        archiveRoot,
        title,
        workspaceRoot,
        force,
      });
      if (exported.ok === true) return exported;
    }
  }

  if (resolved.sourcePath) {
    const exported = exportDialogue({
      provider,
      sessionId,
      sourcePath: resolved.sourcePath,
      archiveRoot,
      title,
      workspaceRoot,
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

/**
 * Raw transcript text for `view: 'evidence'`.
 *
 * @param {Record<string, any>} resolved
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
function loadRawText(resolved) {
  if (resolved.storeSession && typeof resolved.storeSession === 'object') {
    const rawText = serializeDshMessages(resolved.storeSession.messages);
    if (rawText !== '[]') return { ok: true, text: rawText };
  }
  if (resolved.sourcePath) return readSourceText(resolved.sourcePath);
  return { ok: false, reason: 'SOURCE_UNAVAILABLE' };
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
function quoteSessionDialogueWith(context, options = {}) {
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
  const resolved = resolveSessionWith(effective, opts);
  if (resolved.ok !== true) return { ...resolved, view };

  const provider = resolved.provider;
  const sessionId = resolved.sessionId;

  let exported;
  try {
    exported = ensureDialogue(effective, resolved, opts);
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
    return {
      ok: false,
      code: exported.error || 'EXPORT_FAILED',
      error: exported.detail || exported.error || 'dialogue export failed',
      provider,
      sessionId,
      view,
      dialoguePath: exported.dialoguePath,
      manifestPath: exported.manifestPath,
    };
  }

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
    const raw = loadRawText(resolved);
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

  const slice = readDialogueSlice({
    provider,
    sessionId,
    archiveRoot: effective.archiveRoot,
    dialoguePath: exported.dialoguePath,
    manifest: exported.manifest,
    fromTurn: toIntegerOrUndefined(opts.fromTurn),
    toTurn: toIntegerOrUndefined(opts.toTurn),
    turn: toIntegerOrUndefined(opts.turn),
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
    turns: slice.turns,
    text: slice.text,
  };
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
  return {
    providers: [...context.providers],
    archiveRoot: context.archiveRoot,
    agyBrainRoot: context.agyBrainRoot,
    codexSessionsRoot: context.codexSessionsRoot,
    dshSessionsRoot: context.dshSessionsRoot,
    hasProvider: (provider) => context.hasProvider(asText(provider).trim().toLowerCase()),
    /** @param {Record<string, any>} [options] */
    resolveSession: (options = {}) => resolveSessionWith(context, options),
    /** @param {Record<string, any>} [options] */
    quoteSessionDialogue: (options = {}) => quoteSessionDialogueWith(context, options),
  };
}

/**
 * Module-level convenience: resolve on every built-in provider.
 *
 * @param {Record<string, any>} [options]
 */
export function resolveSession(options = {}) {
  return resolveSessionWith(makeContext({ providers: RESOLVER_PROVIDERS }), options);
}

/**
 * Module-level convenience: quote on every built-in provider.
 *
 * @param {Record<string, any>} [options]
 */
export function quoteSessionDialogue(options = {}) {
  return quoteSessionDialogueWith(makeContext({ providers: RESOLVER_PROVIDERS }), options);
}

export default {
  RESOLVER_PROVIDERS,
  QUOTE_VIEWS,
  createSessionResolver,
  resolveSession,
  quoteSessionDialogue,
  normalizeWorkspacePath,
  isSameWorkspace,
  defaultAgyBrainRoot,
  defaultCodexSessionsRoot,
  defaultDshSessionsRoot,
};
