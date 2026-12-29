/**
 * readonly-roots.mjs -- persistent, fail-closed read-only workspace grants.
 *
 * Read-only roots are deliberately NOT exec roots. This module only feeds
 * `/bridge/readonly/*`; it never registers anything into the ExecEngine,
 * BridgeStore or `currentWorkspaceRoots()` used by write/exec routes.
 *
 * Invariants:
 *   1. Every stored/loaded/imported path is canonicalized (realpath) and must
 *      be an existing absolute local directory that is neither a drive /
 *      filesystem root nor the user's home directory itself.
 *   2. Persistence uses a same-directory temporary file followed by rename, so
 *      readers never observe a partial JSON document and no temp file is left
 *      behind on success or failure.
 *   3. Codex `trusted` project import is ON by default (D3) and can be
 *      disabled with `DSH_BRIDGE_IMPORT_CODEX_TRUSTED=off|0|false|no`; it
 *      passes through the same validation as manual registrations.
 *
 * Zero external dependencies; Node.js >= 22 built-ins only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isUncPath } from './security-policy.mjs';

export const READONLY_WORKSPACES_FILE_ENV = 'DSH_BRIDGE_READONLY_WORKSPACES_FILE';
export const IMPORT_CODEX_TRUSTED_ENV = 'DSH_BRIDGE_IMPORT_CODEX_TRUSTED';
export const READONLY_SCOPE = 'readonly';
export const READONLY_SOURCES = Object.freeze(['install', 'manual', 'codex-trusted']);

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {string} value */
function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** @param {string} left @param {string} right */
function sameFsPath(left, right) {
  const a = asText(left).trim();
  const b = asText(right).trim();
  if (a === '' || b === '') return false;
  let resolvedA;
  let resolvedB;
  try {
    resolvedA = path.resolve(a);
    resolvedB = path.resolve(b);
  } catch {
    return false;
  }
  return pathKey(resolvedA) === pathKey(resolvedB);
}

/** @param {string} target */
function realpathOrEmpty(target) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
  } catch {
    return '';
  }
}

/**
 * Resolve the host user home, honoring HOME / USERPROFILE over os.homedir()
 * so tests and callers can isolate the process without touching the real
 * user profile.
 *
 * @returns {string}
 */
function resolveUserHome() {
  const fromEnv = asText(process.env.HOME).trim() || asText(process.env.USERPROFILE).trim();
  return fromEnv !== '' ? fromEnv : os.homedir();
}

/**
 * Resolve the persistence file: explicit option, then env override, then the
 * per-user default `~/.dsh/readonly-workspaces.json`.
 *
 * @param {{file?: string}} [options]
 * @returns {string}
 */
export function resolveReadonlyWorkspacesFile(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const explicit = asText(opts.file).trim();
  if (explicit !== '') return path.resolve(explicit);
  const fromEnv = asText(process.env[READONLY_WORKSPACES_FILE_ENV]).trim();
  if (fromEnv !== '') return path.resolve(fromEnv);
  return path.join(resolveUserHome(), '.dsh', 'readonly-workspaces.json');
}

/** @param {{codexConfigFile?: string}} [options] */
function resolveCodexConfigFile(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const explicit = asText(opts.codexConfigFile).trim();
  if (explicit !== '') return path.resolve(explicit);
  const codexHome = asText(process.env.CODEX_HOME).trim();
  if (codexHome !== '') return path.join(path.resolve(codexHome), 'config.toml');
  return path.join(resolveUserHome(), '.codex', 'config.toml');
}

/** @param {unknown} candidate @param {unknown} homeDir */
function checkDangerousRoot(candidate, homeDir) {
  const text = asText(candidate).trim();
  if (text === '') return { ok: false, code: 'INVALID_PATH', error: 'path is empty' };
  let parsedRoot = '';
  try {
    parsedRoot = path.parse(text).root;
  } catch {
    return { ok: false, code: 'INVALID_PATH', error: 'path cannot be parsed' };
  }
  if (parsedRoot !== '' && sameFsPath(parsedRoot, text)) {
    return { ok: false, code: 'ROOT_DIRECTORY', error: 'filesystem or drive roots cannot be read-only workspaces' };
  }
  const home = asText(homeDir).trim() || resolveUserHome();
  if (home !== '') {
    const homes = [home];
    const realHome = realpathOrEmpty(home);
    if (realHome !== '') homes.push(realHome);
    for (const candidateHome of homes) {
      if (sameFsPath(text, candidateHome)) {
        return { ok: false, code: 'HOME_DIRECTORY', error: 'the home directory itself cannot be a read-only workspace' };
      }
    }
  }
  return { ok: true };
}

/**
 * Core canonicalization + validation for one read-only root.
 *
 * @param {unknown} raw
 * @param {{homeDir?: string}} [options]
 * @returns {{ok: true, canonicalRoot: string} | {ok: false, code: string, error: string}}
 */
export function normalizeReadonlyRoot(raw, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const text = asText(raw).trim();
  if (text === '' || text.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', error: 'path is empty or contains a NUL byte' };
  }
  if (isUncPath(text)) {
    return { ok: false, code: 'UNC_PATH_DENIED', error: 'UNC paths cannot be read-only workspaces' };
  }
  if (!path.isAbsolute(text)) {
    return { ok: false, code: 'NOT_ABSOLUTE', error: 'read-only workspace roots must be absolute paths' };
  }
  let resolved;
  try {
    resolved = path.resolve(text);
  } catch {
    return { ok: false, code: 'INVALID_PATH', error: 'path cannot be resolved' };
  }
  if (isUncPath(resolved)) {
    return { ok: false, code: 'UNC_PATH_DENIED', error: 'UNC paths cannot be read-only workspaces' };
  }
  const resolvedVerdict = checkDangerousRoot(resolved, opts.homeDir);
  if (!resolvedVerdict.ok) return resolvedVerdict;

  const canonicalRoot = realpathOrEmpty(resolved);
  if (canonicalRoot === '') {
    return { ok: false, code: 'PATH_NOT_FOUND', error: 'read-only workspace root does not exist' };
  }
  if (isUncPath(canonicalRoot)) {
    return { ok: false, code: 'UNC_PATH_DENIED', error: 'UNC paths cannot be read-only workspaces' };
  }
  const canonicalVerdict = checkDangerousRoot(canonicalRoot, opts.homeDir);
  if (!canonicalVerdict.ok) return canonicalVerdict;

  let stat;
  try {
    stat = fs.statSync(canonicalRoot);
  } catch {
    return { ok: false, code: 'PATH_NOT_FOUND', error: 'read-only workspace root does not exist' };
  }
  if (!stat || !stat.isDirectory()) {
    return { ok: false, code: 'NOT_A_DIRECTORY', error: 'read-only workspace root must be a directory' };
  }
  return { ok: true, canonicalRoot };
}

/** @param {unknown} raw @param {{homeDir?: string}} [options] */
export function isSafeReadonlyRoot(raw, options = {}) {
  return normalizeReadonlyRoot(raw, options).ok === true;
}

/**
 * @param {unknown} inputRoot
 * @param {{source?: string, grantedAt?: string, homeDir?: string}} [options]
 */
function buildRecord(inputRoot, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const normalized = normalizeReadonlyRoot(inputRoot, opts);
  if (!normalized.ok) return normalized;
  const source = READONLY_SOURCES.includes(opts.source) ? opts.source : 'manual';
  const grantedAt =
    typeof opts.grantedAt === 'string' && opts.grantedAt.trim() !== ''
      ? opts.grantedAt.trim()
      : new Date().toISOString();
  return {
    ok: true,
    record: {
      canonicalRoot: normalized.canonicalRoot,
      source,
      scope: READONLY_SCOPE,
      grantedAt,
    },
  };
}

/**
 * Whether Codex trusted-project import is enabled. Default ON (D3):
 * only explicit `false`, `DSH_BRIDGE_IMPORT_CODEX_TRUSTED=off|0|false|no`,
 * or an explicit boolean option disables it.
 *
 * @param {{importCodexTrusted?: boolean}} [options]
 */
export function isCodexTrustedImportEnabled(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.importCodexTrusted === 'boolean') return opts.importCodexTrusted;
  const raw = asText(process.env[IMPORT_CODEX_TRUSTED_ENV]).trim().toLowerCase();
  if (raw === '' || raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true;
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
  return true;
}

/** @param {string} escaped */
function unescapeTomlBasic(escaped) {
  return escaped.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|["\\/bfnrt])/g, (match, code) => {
    switch (code[0]) {
      case 'u':
      case 'U':
        return String.fromCodePoint(Number.parseInt(code.slice(1), 16));
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      default:
        return match;
    }
  });
}

/** @param {string} rawKey */
function parseTomlKey(rawKey) {
  const text = asText(rawKey).trim();
  if (text === '') return '';
  const quote = text[0];
  if (quote === "'") {
    const end = text.indexOf("'", 1);
    return end < 0 ? '' : text.slice(1, end);
  }
  if (quote === '"') {
    let escaped = '';
    for (let index = 1; index < text.length; index += 1) {
      const ch = text[index];
      if (ch === '\\') {
        if (index + 1 >= text.length) return '';
        escaped += ch + text[index + 1];
        index += 1;
        continue;
      }
      if (ch === '"') return unescapeTomlBasic(escaped);
      escaped += ch;
    }
    return '';
  }
  const bare = /^[^\s]+/.exec(text);
  return bare ? bare[0] : '';
}

/**
 * Extract project paths marked `trust_level = "trusted"` from Codex
 * `config.toml` content. Other tables and `untrusted` projects are ignored.
 *
 * @param {unknown} tomlText
 * @returns {string[]}
 */
export function parseCodexTrustedProjects(tomlText) {
  const projects = [];
  let current = null;
  const flush = () => {
    if (current && current.trusted && current.path !== '') projects.push(current.path);
    current = null;
  };
  for (const rawLine of asText(tomlText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      flush();
      const headerMatch = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
      if (!headerMatch) continue;
      const header = headerMatch[1].trim();
      if (header.startsWith('projects.')) {
        const projectPath = parseTomlKey(header.slice('projects.'.length));
        if (projectPath !== '') current = { path: projectPath, trusted: false };
      }
      continue;
    }
    if (!current) continue;
    if (/^trust_level\s*=\s*(['"])trusted\1\s*(?:#.*)?$/i.test(line)) {
      current.trusted = true;
    }
  }
  flush();
  return projects;
}

/** @param {string} file */
function readPersistedEntries(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObject(parsed) && Array.isArray(parsed.roots)) return parsed.roots;
  return [];
}

/**
 * Load validated read-only root records (including Codex trusted imports when
 * explicitly enabled). Corrupt or unsafe entries are dropped fail-closed.
 *
 * @param {{file?: string, homeDir?: string, codexConfigFile?: string, importCodexTrusted?: boolean}} [options]
 * @returns {{canonicalRoot: string, source: string, scope: string, grantedAt: string}[]}
 */
export function loadReadonlyWorkspaceRootRecords(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const file = resolveReadonlyWorkspacesFile(opts);
  const records = [];
  const seen = new Set();
  const add = (entry, sourceFallback) => {
    if (!isPlainObject(entry)) return;
    if (entry.scope !== undefined && entry.scope !== READONLY_SCOPE) return;
    const built = buildRecord(entry.canonicalRoot ?? entry.root, {
      source: READONLY_SOURCES.includes(entry.source) ? entry.source : sourceFallback,
      grantedAt: entry.grantedAt,
      homeDir: opts.homeDir,
    });
    if (!built.ok) return;
    const key = pathKey(built.record.canonicalRoot);
    if (seen.has(key)) return;
    seen.add(key);
    records.push(built.record);
  };

  for (const entry of readPersistedEntries(file)) add(entry, 'manual');

  if (isCodexTrustedImportEnabled(opts)) {
    let configText = '';
    try {
      configText = fs.readFileSync(resolveCodexConfigFile(opts), 'utf8');
    } catch {
      configText = '';
    }
    for (const projectPath of parseCodexTrustedProjects(configText)) {
      add(
        { canonicalRoot: projectPath, source: 'codex-trusted', scope: READONLY_SCOPE },
        'codex-trusted',
      );
    }
  }
  return records;
}

/**
 * Load validated, deduplicated read-only workspace root paths.
 *
 * @param {{file?: string, homeDir?: string, codexConfigFile?: string, importCodexTrusted?: boolean}} [options]
 * @returns {string[]}
 */
export function loadReadonlyWorkspaceRoots(options = {}) {
  return loadReadonlyWorkspaceRootRecords(options).map((record) => record.canonicalRoot);
}

/**
 * Atomically write read-only root records (same-directory tmp + rename).
 *
 * @param {unknown[]} records
 * @param {{file?: string, homeDir?: string}} [options]
 * @returns {{ok: true, file: string, records: object[], skipped: number} | {ok: false, code: string, error: string}}
 */
export function saveReadonlyWorkspaceRoots(records, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (!Array.isArray(records)) {
    return { ok: false, code: 'INVALID_RECORDS', error: 'records must be an array' };
  }
  const file = resolveReadonlyWorkspacesFile(opts);
  const cleaned = [];
  const positions = new Map();
  for (const entry of records) {
    const sourceEntry = typeof entry === 'string' ? { canonicalRoot: entry } : isPlainObject(entry) ? entry : null;
    if (!sourceEntry) continue;
    if (sourceEntry.scope !== undefined && sourceEntry.scope !== READONLY_SCOPE) continue;
    const built = buildRecord(sourceEntry.canonicalRoot ?? sourceEntry.root, {
      source: READONLY_SOURCES.includes(sourceEntry.source) ? sourceEntry.source : 'manual',
      grantedAt: sourceEntry.grantedAt,
      homeDir: opts.homeDir,
    });
    if (!built.ok) continue;
    const key = pathKey(built.record.canonicalRoot);
    if (positions.has(key)) {
      cleaned[positions.get(key)] = built.record;
    } else {
      positions.set(key, cleaned.length);
      cleaned.push(built.record);
    }
  }

  const payload = { version: 1, roots: cleaned };
  let tmpFile = '';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    tmpFile = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, file);
  } catch (error) {
    if (tmpFile !== '') {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        /* best-effort cleanup; the original write error is reported below */
      }
    }
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: error && error.message ? String(error.message) : String(error),
    };
  }
  return { ok: true, file, records: cleaned, skipped: records.length - cleaned.length };
}

/**
 * Register or update one read-only workspace root in the persistence file.
 * Does not touch any exec-capable registry.
 *
 * @param {unknown} root
 * @param {{file?: string, homeDir?: string, source?: string, grantedAt?: string}} [options]
 * @returns {{ok: true, record: object, file: string, records: object[]} | {ok: false, code: string, error: string}}
 */
export function registerReadonlyWorkspaceRoot(root, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const normalized = normalizeReadonlyRoot(root, opts);
  if (!normalized.ok) return normalized;
  const file = resolveReadonlyWorkspacesFile(opts);
  const record = {
    canonicalRoot: normalized.canonicalRoot,
    source: READONLY_SOURCES.includes(opts.source) ? opts.source : 'manual',
    scope: READONLY_SCOPE,
    grantedAt:
      typeof opts.grantedAt === 'string' && opts.grantedAt.trim() !== ''
        ? opts.grantedAt.trim()
        : new Date().toISOString(),
  };
  const existing = loadReadonlyWorkspaceRootRecords({ ...opts, file, importCodexTrusted: false });
  const key = pathKey(record.canonicalRoot);
  const next = existing.filter((entry) => pathKey(entry.canonicalRoot) !== key);
  next.push(record);
  const saved = saveReadonlyWorkspaceRoots(next, { ...opts, file });
  if (!saved.ok) return saved;
  return { ok: true, record, file: saved.file, records: saved.records };
}
