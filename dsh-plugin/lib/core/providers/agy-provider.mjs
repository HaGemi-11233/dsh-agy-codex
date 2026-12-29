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
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  computeSourceFingerprint,
  detectSourceFormat,
  readSourceHead,
} from '../dialogue-source-reader.mjs';
import { isPathWithinRoot, normalizeWorkspacePath } from '../dialogue-workspace-policy.mjs';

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
/** Bounded workspace-metadata budget: at most 512 KiB of transcript bytes. */
const METADATA_MAX_BYTES = 512 * 1024;
/** Bounded workspace-metadata budget: at most 128 transcript records. */
const METADATA_MAX_RECORDS = 128;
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
 * Normalize one textual path value scraped from a system metadata block.
 *
 * @param {unknown} value
 * @returns {string}
 */
function cleanMetadataPath(value) {
  let text = asText(value).trim();
  if (text === '') return '';
  if (
    (text.startsWith('`') && text.endsWith('`'))
    || (text.startsWith('"') && text.endsWith('"'))
    || (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

/**
 * Remove fenced code blocks and quoted blockquote lines so `<user_information>`
 * text quoted inside a trusted system record cannot forge workspace roots.
 *
 * @param {string} text
 * @returns {string}
 */
function stripQuotedMetadata(text) {
  const lines = asText(text).split(/\r?\n/);
  /** @type {string[]} */
  const kept = [];
  let fence = '';
  for (const line of lines) {
    const trimmed = line.trim();
    const marker = trimmed.startsWith('```') ? '```' : (trimmed.startsWith('~~~') ? '~~~' : '');
    if (fence !== '') {
      if (marker === fence) fence = '';
      continue;
    }
    if (marker !== '') {
      fence = marker;
      continue;
    }
    if (trimmed.startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Parse one `<user_information>` payload for Command Working Directory and
 * Active Workspaces entries.
 *
 * @param {string} block
 * @returns {{ commandRoots: string[], activeRoots: string[] } | null}
 */
function parseUserInformationBlock(block) {
  /** @type {string[]} */
  const commandRoots = [];
  /** @type {string[]} */
  const activeRoots = [];
  const lines = asText(block).split(/\r?\n/);
  let inActive = false;

  /** @param {string} raw */
  const pushActive = (raw) => {
    const cleaned = cleanMetadataPath(raw);
    if (cleaned !== '') activeRoots.push(cleaned);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const command = line.match(/^command\s+working\s+directory\s*:\s*(.*)$/i);
    if (command) {
      const cleaned = cleanMetadataPath(command[1]);
      if (cleaned !== '') commandRoots.push(cleaned);
      inActive = false;
      continue;
    }
    const active = line.match(/^active\s+workspaces\s*:\s*(.*)$/i);
    if (active) {
      inActive = true;
      const rest = active[1].trim();
      if (rest !== '') {
        if (rest.startsWith('[')) {
          try {
            const parsed = JSON.parse(rest);
            if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string' || !item.trim())) return null;
            for (const item of parsed) pushActive(item);
          } catch {
            return null;
          }
        } else {
          const bullet = rest.match(/^[-*]\s*(.+)$/);
          pushActive(bullet ? bullet[1] : rest);
        }
      }
      continue;
    }
    if (inActive) {
      if (line === '') continue;
      const bullet = line.match(/^[-*]\s*(.+)$/);
      if (bullet) {
        pushActive(bullet[1]);
        continue;
      }
      inActive = false;
    }
  }
  return { commandRoots, activeRoots };
}

/**
 * Extract every trusted-looking `<user_information>` block from a text payload.
 * Blocks must start a line so inline quoted text cannot masquerade as a block.
 *
 * @param {string} text
 * @returns {Array<{ commandRoots: string[], activeRoots: string[] }> | null}
 */
function parseUserInformation(text) {
  const cleaned = stripQuotedMetadata(text);
  /** @type {Array<{ commandRoots: string[], activeRoots: string[] }>} */
  const blocks = [];
  const pattern = /^[ \t]*<user_information\b[^>]*>([\s\S]*?)<\/user_information\s*>/gim;
  let match = pattern.exec(cleaned);
  while (match !== null) {
    const block = parseUserInformationBlock(match[1]);
    if (!block) return null;
    blocks.push(block);
    match = pattern.exec(cleaned);
  }
  const openings = cleaned.match(/^[ \t]*<user_information\b/gim);
  return (openings?.length ?? 0) === blocks.length ? blocks : null;
}

/** Only standalone legacy host payloads may supply a working directory. */
function sniffLegacyRoots(text) {
  const roots = [];
  for (const raw of stripQuotedMetadata(text).split(/\r?\n/)) {
    const line = raw.trim();
    const tag = line.match(/^<cwd>([^<]{2,4096})<\/cwd>$/i);
    if (tag) {
      roots.push(cleanMetadataPath(tag[1]));
      continue;
    }
    if (/^<cwd>/i.test(line)) return null;
    if (!line.startsWith('{') && !line.startsWith('"')) continue;
    try {
      const parsed = JSON.parse(line);
      const value = typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
      if (value && typeof value.cwd === 'string' && classifyRecord(value) === 'header') {
        roots.push(cleanMetadataPath(value.cwd));
      }
    } catch {
      // Plain host prose is not JSON metadata.
    }
  }
  return roots;
}

/** A field named "system" or a substring such as "NOT_SYSTEM" is no identity. */
const SYSTEM_IDENTITIES = new Set([
  'SYSTEM', 'SYSTEM_MESSAGE', 'SYSTEMMESSAGE', 'SYSTEM_SDK', 'SYSTEM_INJECTED',
  'HOST', 'HOST_MESSAGE', 'INJECTED', 'INJECTED_MESSAGE', 'DEVELOPER',
]);
const MESSAGE_IDENTITY = /(?:^|_)(?:USER|HUMAN|MODEL|ASSISTANT|TOOL|FUNCTION|PLANNER|ENVIRONMENT)(?:_|$)/;

/**
 * @param {Record<string, any>} record
 * @returns {'system' | 'header' | 'untrusted'}
 */
function classifyRecord(record) {
  const ids = [record.role, record.author, record.source, record.type]
    .map((value) => asText(value).trim().toUpperCase()).filter(Boolean);
  if (ids.some((id) => MESSAGE_IDENTITY.test(id))) return 'untrusted';
  if (ids.some((id) => SYSTEM_IDENTITIES.has(id))) return 'system';
  // Untyped legacy headers can carry structured roots, never message bodies.
  if (ids.length || ['content', 'text', 'message', 'prompt', 'tool_calls', 'tool_result', 'output', 'input',
    'isSystem', 'system', 'systemMessage', 'system_message']
    .some((key) => Object.hasOwn(record, key))) return 'untrusted';
  return 'header';
}

/**
 * @param {unknown} value
 * @param {string[]} out
 * @param {number} depth
 */
function collectTextValues(value, out, depth = 0) {
  if (depth > 5) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextValues(item, out, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    const record = /** @type {Record<string, any>} */ (value);
    if ([record.role, record.author, record.source, record.type]
      .some((id) => MESSAGE_IDENTITY.test(asText(id).trim().toUpperCase()))) return;
    for (const key of ['text', 'content', 'message', 'value']) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        collectTextValues(record[key], out, depth + 1);
      }
    }
  }
}

/**
 * @param {Record<string, any>} record
 * @returns {string}
 */
function collectRecordText(record) {
  const out = [];
  const keys = [
    'content',
    'text',
    'message',
    'system',
    'systemMessage',
    'system_message',
    'user_information',
    'userInformation',
  ];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      collectTextValues(record[key], out);
    }
  }
  return out.join('\n');
}

/**
 * Structured legacy roots carried as fields on a trusted record.
 *
 * @param {Record<string, any>} record
 * @returns {string[] | null}
 */
function collectStructuredRoots(record) {
  /** @type {string[]} */
  const roots = [];
  /** @param {unknown} value */
  const push = (value) => {
    const cleaned = cleanMetadataPath(value);
    if (cleaned !== '') roots.push(cleaned);
  };
  const keys = ['cwd', 'workspaceRoot', 'workspace_root', 'workingDirectory', 'working_directory', 'workspace'];
  for (const container of [record, record.metadata, record.environment, record.context]) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const nested = /** @type {Record<string, any>} */ (container);
    if (nested !== record && classifyRecord(nested) === 'untrusted') continue;
    for (const key of keys) {
      if (!Object.hasOwn(nested, key)) continue;
      if (typeof nested[key] === 'string') push(nested[key]);
      else if (key !== 'workspace') return null;
    }
  }
  return roots;
}

/**
 * @typedef {{ workspaceRoot: string, workspaceRoots: string[], metadataComplete: boolean, workspaceScanTruncated?: boolean }} WorkspaceMetadata
 * @typedef {{ workspaceRoots: string[], stepCount: number }} HostWorkspaceSummary
 */

/** @returns {WorkspaceMetadata} */
function emptyWorkspaceMetadata() {
  return { workspaceRoot: '', workspaceRoots: [], metadataComplete: false };
}

/**
 * @param {string[]} candidates
 * @returns {string[]}
 */
function normalizeRoots(candidates) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const normalized = normalizeWorkspacePath(candidate);
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Scan one transcript for workspace metadata. Only system records
 * (identified by role/source/type) and leading header records are trusted;
 * user messages, quotes and tool output are ignored.
 *
 * @param {string[]} lines
 * @param {HostWorkspaceSummary} [host]
 * @returns {WorkspaceMetadata}
 */
function scanWorkspaceMetadata(lines, host) {
  /** @type {string[]} */
  const commandRoots = [];
  /** @type {string[]} */
  const activeRoots = [];
  /** @type {string[]} */
  const legacyRoots = [];
  let headerPhase = true;
  let complete = true;
  let step = 0;

  for (const raw of lines) {
    const line = asText(raw).trim();
    if (line === '') continue;

    /** @type {Record<string, any> | null} */
    let record = null;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        record = /** @type {Record<string, any>} */ (parsed);
      }
    } catch {
      record = null;
    }

    if (record === null) {
      // Historical raw `<cwd>...</cwd>` header line (never `<user_information>`).
      if (!host && headerPhase && /^<cwd>[^<]{2,4096}<\/cwd>$/i.test(line)) {
        legacyRoots.push(cleanMetadataPath(line.slice(5, -6)));
      } else {
        complete = false;
        headerPhase = false;
      }
      continue;
    }

    if (host && record.step_index !== step++) complete = false;
    const kind = classifyRecord(record);
    if (kind === 'untrusted') {
      headerPhase = false;
      continue;
    }
    const structured = collectStructuredRoots(record);
    if (!structured || (kind === 'header' && !headerPhase && structured.length)) complete = false;
    else legacyRoots.push(...structured);
    if (kind === 'header') continue;
    headerPhase = false;

    const text = collectRecordText(record);
    const blocks = parseUserInformation(text);
    if (!blocks || record.truncated_fields?.length) complete = false;
    for (const block of blocks ?? []) {
      for (const root of block.commandRoots) commandRoots.push(root);
      for (const root of block.activeRoots) activeRoots.push(root);
    }

    const legacy = sniffLegacyRoots(text);
    if (!legacy) complete = false;
    else for (const root of legacy) legacyRoots.push(root);
  }

  // A later system event can add roots using a different metadata format.
  const roots = normalizeRoots([...commandRoots, ...activeRoots, ...legacyRoots]);
  if (host) {
    // Host summaries describe complete, zero-based transcript mirrors. Never
    // use a partial mirror or silently discard roots added by another file.
    if (step !== host.stepCount || roots.some((root) =>
      !host.workspaceRoots.some((base) => isPathWithinRoot(root, base)))) complete = false;
    for (const root of host.workspaceRoots) if (!roots.includes(root)) roots.push(root);
  }

  return {
    workspaceRoot: roots[0] ?? '',
    workspaceRoots: roots,
    metadataComplete: complete && roots.length > 0,
  };
}

/**
 * Reuse only text already read to EOF by the bounded exporter. Each transcript
 * has its own legacy header and must independently establish its workspace.
 * @param {string | string[]} text
 * @param {HostWorkspaceSummary} [hostWorkspaceSummary]
 * @returns {WorkspaceMetadata}
 */
export function scanAgyWorkspaceMetadata(text, hostWorkspaceSummary) {
  const sources = Array.isArray(text) ? text : [text];
  let host;
  if (hostWorkspaceSummary != null) {
    const { stepCount, workspaceRoots } = hostWorkspaceSummary;
    if (!Number.isSafeInteger(stepCount) || stepCount <= 0 || !Array.isArray(workspaceRoots) ||
        !workspaceRoots.length || !workspaceRoots.every((root) => typeof root === 'string' &&
          path.isAbsolute(root) && !/^[\\/]{2}|[\x00-\x1f\x7f]/.test(root))) return emptyWorkspaceMetadata();
    host = { stepCount, workspaceRoots: normalizeRoots(workspaceRoots) };
  }
  const roots = new Set();
  let complete = true;
  for (const source of sources) {
    if (typeof source !== 'string') return emptyWorkspaceMetadata();
    const metadata = scanWorkspaceMetadata(source.split('\n'), host);
    if (!metadata.metadataComplete) complete = false;
    for (const root of metadata.workspaceRoots) roots.add(root);
  }
  const workspaceRoots = [...roots];
  return {
    workspaceRoot: workspaceRoots[0] ?? '',
    workspaceRoots,
    metadataComplete: complete && workspaceRoots.length > 0,
  };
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

/** Reject a whole row if any URI is malformed, remote, or ambiguous. */
function parseHostSummary(row, directories) {
  if (!Number.isSafeInteger(row?.step_count) || row.step_count <= 0 || typeof row.workspace_uris !== 'string') return null;
  const uris = JSON.parse(row.workspace_uris);
  if (!Array.isArray(uris) || !uris.length) return null;
  const roots = [];
  for (const uri of uris) {
    if (typeof uri !== 'string' || !/^file:\/\/\/[^/]/i.test(uri) || /[\\?#\s]|%2f|%5c/i.test(uri)) return null;
    const decoded = decodeURIComponent(uri.slice(7));
    if (/[\x00-\x1f\x7f]|(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded)) return null;
    const local = fileURLToPath(uri);
    if (!path.isAbsolute(local)) return null;
    if (!directories.has(local)) directories.set(local, isDirectory(local));
    if (!directories.get(local)) return null;
    roots.push(local);
  }
  return { workspaceRoots: normalizeRoots(roots), stepCount: row.step_count };
}

// Ordinary read-only opens can create WAL sidecars. Immutable handles ignore
// journals, so use one only for a standalone file unchanged throughout a read.
function summaryCatalogState(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || fs.lstatSync(file + '-journal', { throwIfNoEntry: false })) return null;
  const wal = fs.lstatSync(file + '-wal', { throwIfNoEntry: false });
  const shm = fs.lstatSync(file + '-shm', { throwIfNoEntry: false });
  if (wal || shm) return wal?.isFile() && shm?.isFile() ? 'wal' : null;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/**
 * Only consult the host catalog beside this exact brain directory. One
 * read-only connection serves a discovery pass. No search index, title,
 * preview, or message bodies are selected.
 */
function attachHostSummaries(descriptors, brainRoot, opts) {
  if (!descriptors.length || path.basename(brainRoot).toLowerCase() !== 'brain') return;
  const home = path.dirname(brainRoot);
  if (asText(opts.agyHome).trim()) {
    const configured = resolveAgyHome(opts);
    if (home !== configured && home !== path.join(configured, 'antigravity')) return;
  }
  const file = path.join(home, 'conversation_summaries.db');
  let db;
  const summaries = [];
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
        !fs.lstatSync(brainRoot).isDirectory() || !fs.lstatSync(home).isDirectory()) return;
    const state = summaryCatalogState(file);
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync || !state) return;
    const real = fs.realpathSync(file);
    const location = state === 'wal' ? real : pathToFileURL(real).href + '?mode=ro&immutable=1';
    db = new DatabaseSync(location, { readOnly: true });
    const query = db.prepare(
      'SELECT workspace_uris, step_count FROM conversation_summaries WHERE conversation_id = ? COLLATE BINARY LIMIT 2',
    );
    const directories = new Map();
    for (const descriptor of descriptors) {
      try {
        const rows = query.all(descriptor.sessionId);
        const summary = rows.length === 1 ? parseHostSummary(rows[0], directories) : null;
        if (summary) summaries.push([descriptor, summary]);
      } catch {
        // A bad row must not contaminate other sessions.
      }
    }
    if (state !== summaryCatalogState(file)) return;
  } catch {
    // Older runtimes and hosts can lack SQLite, the catalog or its columns.
    return;
  } finally {
    db?.close();
  }
  for (const [descriptor, summary] of summaries) {
    descriptor.hostWorkspaceSummary = summary;
    descriptor.workspaceRoots = normalizeRoots([...descriptor.workspaceRoots, ...summary.workspaceRoots]);
    descriptor.workspaceRoot ||= descriptor.workspaceRoots[0];
    descriptor.metadataComplete = false;
  }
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
 *   workspaceRoots?: string[],
 *   metadataComplete?: boolean,
 *   workspaceScanTruncated?: boolean,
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

  const requestedRoots = [];
  if (Array.isArray(input.workspaceRoots)) requestedRoots.push(...input.workspaceRoots);
  if (typeof input.workspaceRoot === 'string') requestedRoots.push(input.workspaceRoot);
  const workspaceRoots = normalizeRoots(requestedRoots);
  const workspaceRoot = normalizeWorkspacePath(input.workspaceRoot) || workspaceRoots[0] || '';
  const truncated = input.workspaceScanTruncated === true || sorted.length > 1;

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
    workspaceRoot: workspaceRoot || null,
    workspaceRoots,
    metadataComplete: !truncated && input.metadataComplete === true,
    ...(truncated ? { workspaceScanTruncated: true } : {}),
  };
}

/**
 * @param {string} sessionId
 * @param {TranscriptFile} primary
 * @returns {Promise<WorkspaceMetadata>}
 */
async function peekWorkspaceMetadata(sessionId, primary) {
  try {
    const head = await readSourceHead(
      {
        provider: PROVIDER,
        sessionId,
        sourcePath: primary.path,
        sourceFormat: detectSourceFormat(primary.path),
      },
      { maxBytes: METADATA_MAX_BYTES, maxLines: METADATA_MAX_RECORDS + 1 },
    );
    const lines = Array.isArray(head && head.lines) ? head.lines : [];
    const metadata = scanWorkspaceMetadata(lines.slice(0, METADATA_MAX_RECORDS));
    if (head.truncated || lines.length > METADATA_MAX_RECORDS) {
      return { ...metadata, metadataComplete: false, workspaceScanTruncated: true };
    }
    return metadata;
  } catch {
    return emptyWorkspaceMetadata();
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
    const peek = opts.peekWorkspace !== false;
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
      if (collected.truncated) {
        // An incomplete file set must never be promoted by a later full export.
        truncated = true;
        continue;
      }
      if (collected.files.length === 0) continue;

      const ordered = collected.files.slice().sort(compareTranscripts);
      const metadata = peek
        ? await peekWorkspaceMetadata(sessionId, ordered[0])
        : emptyWorkspaceMetadata();
      descriptors.push(
        makeDescriptor({
          sessionId,
          files: collected.files,
          ...metadata,
        }),
      );
    }

    if (peek) attachHostSummaries(descriptors, brainRoot, opts);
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
    if (collected.truncated || collected.files.length === 0) return null;
    for (const file of collected.files) {
      if (!isWithinRoot(file.path, sessionDir)) return null;
    }

    const ordered = collected.files.slice().sort(compareTranscripts);
    const peek = opts.peekWorkspace !== false;
    const metadata = peek
      ? await peekWorkspaceMetadata(id, ordered[0])
      : emptyWorkspaceMetadata();
    const descriptor = makeDescriptor({
      sessionId: id,
      files: collected.files,
      ...metadata,
    });
    if (peek) attachHostSummaries([descriptor], brainRoot, opts);
    return descriptor;
  }

  return Object.freeze({ id: PROVIDER, discover, resolveById });
}

export default createAgyProvider;
