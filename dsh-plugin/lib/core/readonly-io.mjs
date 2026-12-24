/**
 * readonly-io.mjs -- deterministic, hard-locked read-only I/O for the read scope.
 *
 * Two operations, both pure Node.js built-ins and never writing anything:
 *   - readBatch: line slices / head / outline of workspace files.
 *   - search:    multi-query literal/regex search with compact file:line hits.
 *
 * Security invariants (fail-closed):
 *   1. `cwd` and every target path must realpath-resolve inside one of the
 *      server-provided allowed workspace roots. Lexical `..` traversal and
 *      symlink/junction escapes are refused.
 *   2. Credential-shaped paths (`.env*`, `*.key`, `*.pem`, `id_rsa`,
 *      `dsh-agy-client.json`, `dsh-codex-client.json`, `.dsh`/`.ssh`/...) are
 *      refused before any read.
 *   3. The serialized JSON response is hard-capped at
 *      `min(maxTotalBytes || 4096, 4096)` UTF-8 bytes.
 *
 * The module has no ambient authority: roots come from the caller (the bridge
 * passes its registered workspaces), and there is no write/exec code path.
 */

import fs from 'node:fs';
import path from 'node:path';

import { isSensitiveCredentialPath, isUncPath } from './security-policy.mjs';

export const READONLY_MAX_TOTAL_BYTES = 4096;
export const READONLY_MAX_ITEMS = 64;
export const READONLY_MAX_QUERIES = 16;
export const READONLY_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const READONLY_MAX_SEARCH_FILE_BYTES = 1024 * 1024;
export const READONLY_MAX_SEARCH_FILES = 5000;
export const READONLY_MAX_SEARCH_MATCHES = 5000;
export const READONLY_MAX_HITS_PER_QUERY = 100;

const SEARCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.tmp',
  '.next',
  '.cache',
  'coverage',
  '.turbo',
  'target',
  'vendor',
]);

const OUTLINE_PATTERNS = [
  /^\s{0,3}#{1,6}\s+\S/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|namespace|module)\s+[A-Za-z_$][\w$]*/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:async\s+)?def\s+\w+/,
  /^\s*(?:pub\s+)?(?:async\s+)?(?:fn|func|struct|impl|trait|enum|type|interface)\s+\w+/,
  /^\s*(?:public|private|protected|static|final|abstract|synchronized)\s+.*\b(?:class|interface|enum|void|fun)\b/,
];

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

/** @param {unknown} raw */
function normalizeCap(raw) {
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(READONLY_MAX_TOTAL_BYTES, Math.max(1, Math.floor(n)));
  return READONLY_MAX_TOTAL_BYTES;
}

/** @param {unknown} value @param {number} fallback */
function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/** @param {object} body */
function jsonBytes(body) {
  return Buffer.byteLength(JSON.stringify(body), 'utf8');
}

/** @param {number} status @param {string} code @param {string} error */
function failure(status, code, error) {
  return { ok: false, status, response: { status, body: { ok: false, code, error } } };
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {string} target @param {string} root */
function isWithin(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** @param {string} p */
function realpathOrEmpty(p) {
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return '';
  }
}

/** @param {string} p */
function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** @param {string} name */
function isSensitiveBasename(name) {
  const base = name.toLowerCase();
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(?:key|pem|p12|pfx|jks|keystore)$/.test(base)) return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/.test(base)) return true;
  if (base === 'dsh-agy-client.json' || base === 'dsh-codex-client.json') return true;
  if (base === 'auth.json' || base === '.sandbox-secrets' || base === 'credentials.json') return true;
  return false;
}

/**
 * True when the path names a credential-shaped file or location.
 *
 * @param {unknown} targetPath
 * @param {string} [home]
 * @param {string} [baseDir]
 * @returns {boolean}
 */
export function isReadonlySensitivePath(targetPath, home, baseDir) {
  const text = asText(targetPath).trim();
  if (text === '') return false;
  if (isUncPath(text)) return true;
  const options = baseDir ? { baseDir } : undefined;
  if (isSensitiveCredentialPath(text, home, options)) return true;
  const segments = text.replace(/\\/g, '/').split('/').filter(Boolean);
  for (const segment of segments) {
    if (isSensitiveBasename(segment)) return true;
  }
  return false;
}

/**
 * Resolve the allowed workspace roots, dropping unusable entries.
 *
 * @param {unknown} allowedRoots
 * @param {string} [home]
 */
function prepareRoots(allowedRoots, home) {
  const list = Array.isArray(allowedRoots) ? allowedRoots : [];
  const roots = [];
  const seen = new Set();
  for (const raw of list) {
    const text = asText(raw).trim();
    if (text === '') continue;
    if (isUncPath(text) || isReadonlySensitivePath(text, home)) continue;
    let resolved;
    try {
      resolved = path.resolve(text);
    } catch {
      continue;
    }
    if (isUncPath(resolved)) continue;
    const real = realpathOrEmpty(resolved);
    if (real === '') continue;
    if (isReadonlySensitivePath(real, home)) continue;
    const stat = safeStat(real);
    if (!stat || !stat.isDirectory()) continue;
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ resolved, real });
  }
  return roots;
}

/** @param {{resolved:string, real:string}[]} roots @param {string} candidate */
function isLexicallyInsideRoots(roots, candidate) {
  return roots.some((root) => isWithin(candidate, root.resolved) || isWithin(candidate, root.real));
}

/** @param {{resolved:string, real:string}[]} roots @param {string} real */
function isReallyInsideRoots(roots, real) {
  return roots.some((root) => isWithin(real, root.real));
}

/**
 * Resolve and validate `cwd` (defaults to the first allowed root).
 *
 * @param {unknown} rawCwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string} [home]
 */
function resolveCwd(rawCwd, roots, home) {
  const raw = asText(rawCwd).trim();
  let base;
  if (raw === '') base = roots[0].real;
  else if (path.isAbsolute(raw)) base = raw;
  else base = path.resolve(roots[0].real, raw);

  if (isUncPath(base) || isReadonlySensitivePath(base, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', 'cwd touches a protected path');
  }
  let resolved;
  try {
    resolved = path.resolve(base);
  } catch {
    return failure(400, 'INVALID_PATH', 'cwd cannot be resolved');
  }
  if (isUncPath(resolved)) {
    return failure(403, 'UNC_PATH_DENIED', 'UNC cwd is not allowed');
  }
  const real = realpathOrEmpty(resolved);
  if (real === '') return failure(400, 'CWD_NOT_FOUND', 'cwd does not exist');
  const stat = safeStat(real);
  if (!stat || !stat.isDirectory()) return failure(400, 'CWD_NOT_DIRECTORY', 'cwd is not a directory');
  if (isReadonlySensitivePath(real, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', 'cwd touches a protected path');
  }
  if (!isReallyInsideRoots(roots, real)) {
    return failure(403, 'PATH_OUTSIDE_WORKSPACE', 'cwd is outside every allowed workspace root');
  }
  return { ok: true, cwd: real };
}

/**
 * Resolve and validate one target path relative to `cwd`.
 *
 * @param {unknown} rawPath
 * @param {string} cwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string} [home]
 */
function resolveTarget(rawPath, cwd, roots, home) {
  const text = asText(rawPath).trim();
  if (text === '') return failure(400, 'INVALID_PATH', 'path is empty');
  if (isUncPath(text)) return failure(403, 'UNC_PATH_DENIED', `UNC path is not allowed: ${text}`);
  if (isReadonlySensitivePath(text, home, cwd)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', `protected path is not readable: ${text}`);
  }
  let candidate;
  try {
    candidate = path.isAbsolute(text) ? path.resolve(text) : path.resolve(cwd, text);
  } catch {
    return failure(400, 'INVALID_PATH', `path cannot be resolved: ${text}`);
  }
  if (isUncPath(candidate)) {
    return failure(403, 'UNC_PATH_DENIED', `UNC path is not allowed: ${text}`);
  }
  if (isReadonlySensitivePath(candidate, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', `protected path is not readable: ${text}`);
  }
  if (!isLexicallyInsideRoots(roots, candidate)) {
    return failure(403, 'PATH_OUTSIDE_WORKSPACE', `path is outside every allowed workspace root: ${text}`);
  }
  const real = realpathOrEmpty(candidate);
  if (real === '') return failure(404, 'FILE_NOT_FOUND', `file not found: ${text}`);
  if (isUncPath(real) || isReadonlySensitivePath(real, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', `protected path is not readable: ${text}`);
  }
  if (!isReallyInsideRoots(roots, real)) {
    return failure(403, 'PATH_OUTSIDE_WORKSPACE', `resolved path escapes the workspace: ${text}`);
  }
  return { ok: true, real, candidate };
}

/** @param {string} text */
function splitLines(text) {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** @param {string} real @param {number} maxBytes */
function readFileLines(real, maxBytes) {
  const stat = safeStat(real);
  if (!stat || !stat.isFile()) return failure(400, 'NOT_A_FILE', 'target is not a regular file');
  if (stat.size > maxBytes) return failure(400, 'FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
  try {
    return { ok: true, lines: splitLines(fs.readFileSync(real, 'utf8')) };
  } catch (error) {
    return failure(400, 'READ_FAILED', error && error.message ? String(error.message) : 'read failed');
  }
}

/** @param {string[]} lines */
function outlineLines(lines) {
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!OUTLINE_PATTERNS.some((pattern) => pattern.test(line))) continue;
    out.push({ line: index + 1, text: line.trim().slice(0, 160) });
  }
  return out;
}

/**
 * Trim a read-batch result until its serialized JSON fits `cap` bytes.
 *
 * @param {{ok:boolean, items:object[], truncated:boolean}} result
 * @param {number} cap
 */
function fitReadResult(result, cap) {
  // sendJson appends one trailing newline; reserve it so the HTTP body fits.
  const budget = Math.max(1, cap - 1);
  let trimmed = false;
  while (jsonBytes(result) > budget) {
    trimmed = true;
    let changed = false;
    for (let index = result.items.length - 1; index >= 0; index -= 1) {
      const item = result.items[index];
      if (Array.isArray(item.outline)) {
        if (item.outline.length > 0) {
          item.outline.pop();
          item.truncated = true;
          changed = true;
          break;
        }
        result.items.splice(index, 1);
        changed = true;
        break;
      }
      if (typeof item.content === 'string' && item.content.length > 0) {
        const parts = item.content.split('\n');
        parts.pop();
        item.content = parts.join('\n');
        item.endLine = item.startLine - 1 + parts.length;
        item.truncated = true;
        if (item.endLine < item.totalLines) item.nextStartLine = item.endLine + 1;
        else delete item.nextStartLine;
        changed = true;
        break;
      }
      result.items.splice(index, 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  if (trimmed) result.truncated = true;
  if (jsonBytes(result) > budget) {
    return { ok: true, items: [], truncated: true };
  }
  return result;
}

/**
 * POST /bridge/readonly/read-batch handler core.
 *
 * @param {unknown} payload
 * @param {{allowedRoots?: unknown, home?: string}} [options]
 */
export function readonlyReadBatch(payload, options = {}) {
  const home = options.home;
  const roots = prepareRoots(options.allowedRoots, home);
  if (roots.length === 0) {
    return { status: 403, body: { ok: false, code: 'NO_WORKSPACE', error: 'no workspace is registered or configured on this bridge' } };
  }
  const body = isPlainObject(payload) ? payload : {};
  const cwdResult = resolveCwd(body.cwd, roots, home);
  if (!cwdResult.ok) return cwdResult.response;

  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (rawItems.length === 0) {
    return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'items must be a non-empty array' } };
  }
  if (rawItems.length > READONLY_MAX_ITEMS) {
    return {
      status: 400,
      body: { ok: false, code: 'TOO_MANY_ITEMS', error: `at most ${READONLY_MAX_ITEMS} items per call` },
    };
  }

  const cap = normalizeCap(body.maxTotalBytes);
  const result = { ok: true, items: [], truncated: false };

  for (const rawItem of rawItems) {
    const item = isPlainObject(rawItem) ? rawItem : {};
    const rawPath = asText(item.path).trim();
    if (rawPath === '') {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'each item needs a non-empty path' } };
    }
    const target = resolveTarget(rawPath, cwdResult.cwd, roots, home);
    if (!target.ok) return target.response;
    const stat = safeStat(target.real);
    if (!stat || !stat.isFile()) {
      return { status: 400, body: { ok: false, code: 'NOT_A_FILE', error: `not a regular file: ${rawPath}` } };
    }
    const read = readFileLines(target.real, READONLY_MAX_FILE_BYTES);
    if (!read.ok) return read.response;
    const lines = read.lines;
    const totalLines = lines.length;

    if (item.outlineOnly === true) {
      result.items.push({
        path: rawPath,
        totalLines,
        startLine: 1,
        endLine: totalLines,
        truncated: false,
        outline: outlineLines(lines),
      });
      continue;
    }

    const head = positiveInt(item.headLines, 0);
    let startLine = 1;
    let endLine = totalLines;
    let truncated = false;
    let contentLines = [];
    if (head > 0) {
      endLine = Math.min(totalLines, head);
      truncated = endLine < totalLines;
      contentLines = lines.slice(0, endLine);
    } else {
      startLine = Math.max(1, positiveInt(item.startLine, 1));
      const rawEnd = positiveInt(item.endLine, totalLines);
      if (startLine > totalLines) {
        endLine = totalLines;
        truncated = false;
        contentLines = [];
      } else {
        endLine = Math.min(totalLines, Math.max(startLine, rawEnd));
        truncated = endLine < totalLines;
        contentLines = lines.slice(startLine - 1, endLine);
      }
    }
    const entry = {
      path: rawPath,
      totalLines,
      startLine,
      endLine,
      truncated,
      content: contentLines.join('\n'),
    };
    if (truncated && endLine < totalLines) entry.nextStartLine = endLine + 1;
    result.items.push(entry);
  }

  return { status: 200, body: fitReadResult(result, cap) };
}

/** @param {string} glob */
function globToRegExp(glob) {
  const text = glob.replace(/\\/g, '/');
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '*') {
      if (text[index + 1] === '*') {
        index += 1;
        if (text[index + 1] === '/') {
          index += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(ch);
    }
  }
  try {
    return new RegExp(`^${out}$`, 'i');
  } catch {
    return null;
  }
}

/**
 * Collect candidate files under a validated start path.
 *
 * @param {string} startReal
 * @param {string} cwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string} [home]
 */
function collectSearchFiles(startReal, cwd, roots, home) {
  const files = [];
  let limitReached = false;
  const stat = safeStat(startReal);
  if (!stat) return { files, limitReached };
  const toRel = (real) => {
    const rel = path.relative(cwd, real);
    return (rel === '' ? path.basename(real) : rel).replace(/\\/g, '/');
  };
  if (stat.isFile()) {
    files.push({ real: startReal, rel: toRel(startReal) });
    return { files, limitReached };
  }
  if (!stat.isDirectory()) return { files, limitReached };

  const walk = (dir, depth) => {
    if (limitReached || depth > 32) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      if (limitReached) return;
      const name = asText(entry.name);
      if (name === '' || entry.isSymbolicLink()) continue;
      const full = path.join(dir, name);
      if (isReadonlySensitivePath(full, home)) continue;
      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(name.toLowerCase())) continue;
        const realDir = realpathOrEmpty(full);
        if (realDir === '' || !isReallyInsideRoots(roots, realDir)) continue;
        walk(realDir, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= READONLY_MAX_SEARCH_FILES) {
        limitReached = true;
        return;
      }
      const realFile = realpathOrEmpty(full);
      if (realFile === '' || !isReallyInsideRoots(roots, realFile)) continue;
      files.push({ real: realFile, rel: toRel(realFile) });
    }
  };
  walk(startReal, 0);
  return { files, limitReached };
}

/**
 * Trim a search result until its serialized JSON fits `cap` bytes.
 *
 * @param {{ok:boolean, queries:object[], totalMatches:number, truncated:boolean}} result
 * @param {number} cap
 */
function fitSearchResult(result, cap) {
  // sendJson appends one trailing newline; reserve it so the HTTP body fits.
  const budget = Math.max(1, cap - 1);
  let trimmed = false;
  while (jsonBytes(result) > budget) {
    trimmed = true;
    let changed = false;
    for (let index = result.queries.length - 1; index >= 0; index -= 1) {
      const query = result.queries[index];
      if (Array.isArray(query.hits) && query.hits.length > 0) {
        query.hits.pop();
        query.truncated = true;
        changed = true;
        break;
      }
      result.totalMatches -= Number(query.totalMatches) || 0;
      result.queries.splice(index, 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  if (trimmed) result.truncated = true;
  if (jsonBytes(result) > budget) {
    return { ok: true, queries: [], totalMatches: 0, truncated: true };
  }
  return result;
}

/**
 * POST /bridge/readonly/search handler core.
 *
 * @param {unknown} payload
 * @param {{allowedRoots?: unknown, home?: string}} [options]
 */
export function readonlySearch(payload, options = {}) {
  const home = options.home;
  const roots = prepareRoots(options.allowedRoots, home);
  if (roots.length === 0) {
    return { status: 403, body: { ok: false, code: 'NO_WORKSPACE', error: 'no workspace is registered or configured on this bridge' } };
  }
  const body = isPlainObject(payload) ? payload : {};
  const cwdResult = resolveCwd(body.cwd, roots, home);
  if (!cwdResult.ok) return cwdResult.response;

  const rawQueries = Array.isArray(body.queries) ? body.queries : [];
  if (rawQueries.length === 0) {
    return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'queries must be a non-empty array' } };
  }
  if (rawQueries.length > READONLY_MAX_QUERIES) {
    return {
      status: 400,
      body: { ok: false, code: 'TOO_MANY_QUERIES', error: `at most ${READONLY_MAX_QUERIES} queries per call` },
    };
  }

  const cap = normalizeCap(body.maxTotalBytes);
  const compiled = [];
  const fileCache = new Map();

  for (const rawQuery of rawQueries) {
    const query = isPlainObject(rawQuery) ? rawQuery : {};
    const pattern = asText(query.pattern).trim();
    if (pattern === '') {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'each query needs a non-empty pattern' } };
    }
    const isRegex = query.regex === true;
    let matcher;
    try {
      matcher = isRegex ? new RegExp(pattern, 'i') : new RegExp(escapeRegExp(pattern), 'i');
    } catch (error) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'INVALID_REGEX',
          error: error && error.message ? String(error.message) : 'invalid regular expression',
        },
      };
    }
    let startReal = cwdResult.cwd;
    let startKey = startReal;
    const rawPath = asText(query.path).trim();
    if (rawPath !== '') {
      const target = resolveTarget(rawPath, cwdResult.cwd, roots, home);
      if (!target.ok) return target.response;
      const stat = safeStat(target.real);
      if (!stat || (!stat.isFile() && !stat.isDirectory())) {
        return { status: 400, body: { ok: false, code: 'NOT_A_FILE', error: `invalid search path: ${rawPath}` } };
      }
      startReal = target.real;
      startKey = target.real;
    }
    const rawGlob = asText(query.glob).trim();
    let globMatcher = null;
    if (rawGlob !== '') {
      globMatcher = globToRegExp(rawGlob);
      if (!globMatcher) {
        return { status: 400, body: { ok: false, code: 'INVALID_GLOB', error: `invalid glob: ${rawGlob}` } };
      }
    }
    compiled.push({
      pattern,
      isRegex,
      matcher,
      startReal,
      startKey,
      globMatcher,
      globHasSlash: rawGlob.includes('/'),
      maxHits: Math.min(READONLY_MAX_HITS_PER_QUERY, positiveInt(query.maxHits, 20)),
    });
  }

  const queries = [];
  let totalMatches = 0;
  let scanTruncated = false;

  for (const query of compiled) {
    if (!fileCache.has(query.startKey)) {
      fileCache.set(query.startKey, collectSearchFiles(query.startReal, cwdResult.cwd, roots, home));
    }
    const collected = fileCache.get(query.startKey);
    if (collected.limitReached) scanTruncated = true;

    const hits = [];
    let queryMatches = 0;
    let filesWithHits = 0;
    let queryTruncated = collected.limitReached;
    for (const file of collected.files) {
      if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) {
        queryTruncated = true;
        break;
      }
      if (query.globMatcher) {
        const base = file.rel.slice(file.rel.lastIndexOf('/') + 1);
        const target = query.globHasSlash ? file.rel : base;
        if (!query.globMatcher.test(target)) continue;
      }
      const stat = safeStat(file.real);
      if (!stat || !stat.isFile() || stat.size > READONLY_MAX_SEARCH_FILE_BYTES) continue;
      let text;
      try {
        text = fs.readFileSync(file.real, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\u0000')) continue;
      const lines = splitLines(text);
      let fileMatched = false;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!query.matcher.test(line)) continue;
        fileMatched = true;
        queryMatches += 1;
        if (hits.length < query.maxHits) {
          hits.push({ path: file.rel, line: index + 1, text: line.trim().slice(0, 160) });
        }
        if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) {
          queryTruncated = true;
          break;
        }
      }
      if (fileMatched) filesWithHits += 1;
    }
    if (queryMatches > hits.length) queryTruncated = true;
    totalMatches += queryMatches;
    queries.push({
      pattern: query.pattern,
      regex: query.isRegex,
      totalMatches: queryMatches,
      filesWithHits,
      truncated: queryTruncated,
      hits,
    });
  }

  const result = {
    ok: true,
    queries,
    totalMatches,
    truncated: scanTruncated,
  };
  return { status: 200, body: fitSearchResult(result, cap) };
}
