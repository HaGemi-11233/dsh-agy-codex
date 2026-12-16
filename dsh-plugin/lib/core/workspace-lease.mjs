/**
 * Phase 1 workspace lease + baseline diff audit helpers (Wave B1 / Chunk 3).
 *
 * Zero external dependencies (only node:fs / node:path / node:crypto), plain ESM.
 * Provides:
 *   - normalizeWorkspacePath(): Windows/POSIX-safe workspace-relative path normalization
 *   - HOST_METADATA_DIRS / isHostMetadataPath(): DSH host metadata side-effect detection
 *   - WorkspaceLeaseManager: single-writer lease with monotonic fencing tokens + optional JSON persistence
 *   - captureBaselineSnapshot(): file hash baseline with host-metadata existence flags
 *   - auditWorkspaceDiff(): strict scope accounting, host metadata cleanup, never rolls back business files
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const HOST_METADATA_DIRS = Object.freeze(['.dsh-context', '.dsh-ops']);
export const DEFAULT_BASELINE_IGNORE = Object.freeze(['.git', 'node_modules', '.hg', '.svn']);

const DEFAULT_LEASE_TTL_MS = 300_000;
const STATE_VERSION = 1;

function toSlashes(value) {
  return String(value).replace(/\\/g, '/');
}

function makeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function resolveCaseInsensitive(workspaceRoot, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  if (process.platform === 'win32') return true;
  const raw = workspaceRoot == null ? '' : toSlashes(workspaceRoot);
  return /^[a-zA-Z]:\//.test(raw);
}

/**
 * Canonicalize an absolute path to forward slashes, collapsing `.` / `..` / duplicate
 * slashes while preserving drive roots (`E:/`) and UNC prefixes (`//server/share`).
 */
function canonicalizeAbsolute(input) {
  let p = toSlashes(input);
  let prefix = '';
  if (/^[a-zA-Z]:\//.test(p)) {
    prefix = p.slice(0, 2);
    p = p.slice(2);
  } else if (p.startsWith('//') && !p.startsWith('///')) {
    const segments = p.slice(2).split('/');
    const server = segments.shift() || '';
    const share = segments.shift() || '';
    if (server && share) {
      prefix = `//${server}/${share}`;
      p = `/${segments.join('/')}`;
    }
  }
  if (!p.startsWith('/')) p = `/${p}`;
  const normalized = path.posix.normalize(p);
  let out = prefix + (normalized === '.' ? '/' : normalized);
  out = out.replace(/\/+$/, '');
  if (/^[a-zA-Z]:$/.test(out)) out += '/';
  if (out === '') out = '/';
  return out;
}

function normalizeRootKey(workspaceRoot, caseInsensitive) {
  const absolute = canonicalizeAbsolute(path.resolve(workspaceRoot));
  return caseInsensitive ? absolute.toLowerCase() : absolute;
}

/**
 * Normalize a path to a workspace-relative POSIX path.
 * - Respects Windows separators, collapses `.`/`..` and trailing slashes.
 * - Lowercases on win32 or when `options.caseInsensitive === true`.
 * - Throws code `PATH_OUTSIDE_WORKSPACE` when the path escapes the workspace root.
 */
export function normalizeWorkspacePath(inputPath, workspaceRoot, options = {}) {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw makeError('INVALID_PATH', 'inputPath must be a non-empty string');
  }
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw makeError('INVALID_WORKSPACE_ROOT', 'workspaceRoot must be a non-empty string');
  }
  if (inputPath.includes('\0')) throw makeError('INVALID_PATH', 'inputPath contains a null byte');

  const caseInsensitive = resolveCaseInsensitive(workspaceRoot, options.caseInsensitive);
  const rootAbs = canonicalizeAbsolute(path.resolve(workspaceRoot));
  const rootKey = caseInsensitive ? rootAbs.toLowerCase() : rootAbs;

  const slashed = toSlashes(inputPath);
  let absolute;
  if (/^[a-zA-Z]:\//.test(slashed) || slashed.startsWith('/')) {
    absolute = canonicalizeAbsolute(slashed);
  } else {
    absolute = canonicalizeAbsolute(path.posix.join(rootAbs, slashed));
  }
  const absKey = caseInsensitive ? absolute.toLowerCase() : absolute;

  const rootWithSlash = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  let rel;
  if (absKey === rootKey) rel = '';
  else if (absKey.startsWith(rootWithSlash)) rel = absKey.slice(rootWithSlash.length);
  else throw makeError('PATH_OUTSIDE_WORKSPACE', `path escapes workspace root: ${inputPath}`);

  if (rel === '..' || rel.startsWith('../') || rel.endsWith('/..') || rel.includes('/../')) {
    throw makeError('PATH_OUTSIDE_WORKSPACE', `path escapes workspace root: ${inputPath}`);
  }
  return rel;
}

/**
 * True when relPath is `.dsh-context`, `.dsh-ops` or anything nested beneath them.
 */
export function isHostMetadataPath(relPath) {
  if (relPath == null) return false;
  let p = toSlashes(String(relPath)).trim();
  if (!p) return false;
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '');
  if (!p) return false;
  const first = p.split('/')[0].toLowerCase();
  return HOST_METADATA_DIRS.some((dir) => dir === first);
}

function cloneLease(lease) {
  return {
    ...lease,
    ownedFiles: Array.isArray(lease.ownedFiles) ? [...lease.ownedFiles] : [],
  };
}

function normalizeOwnedFiles(workspaceRoot, ownedFiles, caseInsensitive) {
  const result = [];
  if (!Array.isArray(ownedFiles)) return result;
  for (const file of ownedFiles) {
    if (typeof file !== 'string' || file.trim() === '') continue;
    const rel = normalizeWorkspacePath(file, workspaceRoot, { caseInsensitive });
    if (rel && !result.includes(rel)) result.push(rel);
  }
  return result;
}

/**
 * In-memory single-writer lease manager with optional JSON persistence.
 * Read leases may coexist; only one active (unexpired) write lease per workspace root is allowed.
 * Every successful acquire/renew bumps a monotonic fencing token.
 */
export class WorkspaceLeaseManager {
  constructor(options = {}) {
    this.stateFile = options.stateFile ? path.resolve(String(options.stateFile)) : null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.leases = new Map();
    this.nextFencingToken = 1;
    this._load();
  }

  _load() {
    if (!this.stateFile) return;
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return;
      if (Number.isSafeInteger(data.nextFencingToken) && data.nextFencingToken >= 1) {
        this.nextFencingToken = data.nextFencingToken;
      }
      if (Array.isArray(data.leases)) {
        for (const lease of data.leases) {
          if (!lease || typeof lease.leaseId !== 'string') continue;
          this.leases.set(lease.leaseId, lease);
          if (Number.isSafeInteger(lease.fencingToken) && lease.fencingToken >= this.nextFencingToken) {
            this.nextFencingToken = lease.fencingToken + 1;
          }
        }
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      // Corrupt/unreadable state: fail safe by starting with an empty lease table.
      this.leases.clear();
      this.nextFencingToken = 1;
    }
  }

  _persist() {
    if (!this.stateFile) return;
    const payload = JSON.stringify({
      version: STATE_VERSION,
      nextFencingToken: this.nextFencingToken,
      leases: Array.from(this.leases.values()),
    }, null, 2);
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, this.stateFile);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      fs.writeFileSync(this.stateFile, payload, 'utf8');
    }
  }

  _now(now) {
    return Number.isFinite(now) ? now : this.now();
  }

  _prune(nowMs) {
    const removed = [];
    for (const [leaseId, lease] of this.leases) {
      if (Number.isFinite(lease.expiresAt) && lease.expiresAt <= nowMs) {
        removed.push(cloneLease(lease));
        this.leases.delete(leaseId);
      }
    }
    if (removed.length > 0) this._persist();
    return removed;
  }

  _findWriteConflict(rootKey, excludeLeaseId) {
    for (const lease of this.leases.values()) {
      if (lease.leaseId === excludeLeaseId) continue;
      if (lease.workspaceRoot === rootKey && lease.mode === 'write') return lease;
    }
    return null;
  }

  acquireLease(params = {}) {
    const {
      workspaceRoot,
      runId,
      chunkId,
      mode = 'write',
      ownedFiles = [],
      ttlMs = DEFAULT_LEASE_TTL_MS,
      now,
      caseInsensitive,
    } = params;
    if (!workspaceRoot || typeof workspaceRoot !== 'string') {
      throw makeError('INVALID_ARGUMENT', 'workspaceRoot is required');
    }
    if (typeof runId !== 'string' || runId === '') throw makeError('INVALID_ARGUMENT', 'runId is required');
    if (typeof chunkId !== 'string' || chunkId === '') throw makeError('INVALID_ARGUMENT', 'chunkId is required');
    if (mode !== 'write' && mode !== 'read') throw makeError('INVALID_MODE', `unsupported lease mode: ${mode}`);

    const nowMs = this._now(now);
    this._prune(nowMs);
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_LEASE_TTL_MS;
    const ci = resolveCaseInsensitive(workspaceRoot, caseInsensitive);
    const rootKey = normalizeRootKey(workspaceRoot, ci);
    const normalizedOwned = normalizeOwnedFiles(workspaceRoot, ownedFiles, ci);

    let existing = null;
    for (const lease of this.leases.values()) {
      if (lease.workspaceRoot === rootKey && lease.runId === runId && lease.chunkId === chunkId) {
        existing = lease;
        break;
      }
    }

    if (existing) {
      if (mode === 'write' && existing.mode !== 'write') {
        const conflict = this._findWriteConflict(rootKey, existing.leaseId);
        if (conflict) {
          return { ok: false, code: 'WRITE_LEASE_CONFLICT', status: 409, conflict: cloneLease(conflict) };
        }
        existing.mode = 'write';
      }
      if (normalizedOwned.length > 0) {
        const merged = new Set([...(existing.ownedFiles || []), ...normalizedOwned]);
        existing.ownedFiles = [...merged];
      }
      existing.ttlMs = ttl;
      existing.fencingToken = ++this.nextFencingToken;
      existing.updatedAt = nowMs;
      existing.expiresAt = nowMs + ttl;
      existing.renewedAt = nowMs;
      this._persist();
      const lease = cloneLease(existing);
      return { ok: true, renewed: true, lease, leaseId: lease.leaseId, fencingToken: lease.fencingToken };
    }

    if (mode === 'write') {
      const conflict = this._findWriteConflict(rootKey, null);
      if (conflict) {
        return { ok: false, code: 'WRITE_LEASE_CONFLICT', status: 409, conflict: cloneLease(conflict) };
      }
    }

    const fencingToken = ++this.nextFencingToken;
    const lease = {
      leaseId: `lease_${randomUUID()}`,
      workspaceRoot: rootKey,
      runId,
      chunkId,
      mode,
      ownedFiles: normalizedOwned,
      ttlMs: ttl,
      fencingToken,
      acquiredAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + ttl,
    };
    this.leases.set(lease.leaseId, lease);
    this._persist();
    const copy = cloneLease(lease);
    return { ok: true, renewed: false, lease: copy, leaseId: copy.leaseId, fencingToken: copy.fencingToken };
  }

  heartbeatLease(params = {}) {
    const { leaseId, ttlMs, now, fencingToken } = params;
    if (typeof leaseId !== 'string' || leaseId === '') {
      throw makeError('INVALID_ARGUMENT', 'leaseId is required');
    }
    const nowMs = this._now(now);
    const expired = this._prune(nowMs);
    const lease = this.leases.get(leaseId);
    if (!lease) {
      if (expired.some((item) => item.leaseId === leaseId)) {
        return { ok: false, code: 'LEASE_EXPIRED', status: 410 };
      }
      return { ok: false, code: 'LEASE_NOT_FOUND', status: 404 };
    }
    if (fencingToken !== undefined && fencingToken !== lease.fencingToken) {
      return {
        ok: false,
        code: 'FENCING_TOKEN_MISMATCH',
        status: 409,
        currentFencingToken: lease.fencingToken,
      };
    }
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : lease.ttlMs;
    lease.ttlMs = ttl;
    lease.updatedAt = nowMs;
    lease.expiresAt = nowMs + ttl;
    this._persist();
    return { ok: true, lease: cloneLease(lease) };
  }

  releaseLease(params = {}) {
    const { leaseId, fencingToken, now } = params;
    if (typeof leaseId !== 'string' || leaseId === '') {
      throw makeError('INVALID_ARGUMENT', 'leaseId is required');
    }
    const nowMs = this._now(now);
    const expired = this._prune(nowMs);
    const lease = this.leases.get(leaseId);
    if (!lease) {
      if (expired.some((item) => item.leaseId === leaseId)) {
        return { ok: false, code: 'LEASE_EXPIRED', status: 410 };
      }
      return { ok: false, code: 'LEASE_NOT_FOUND', status: 404 };
    }
    if (fencingToken !== lease.fencingToken) {
      return {
        ok: false,
        code: 'FENCING_TOKEN_MISMATCH',
        status: 409,
        currentFencingToken: lease.fencingToken,
      };
    }
    this.leases.delete(leaseId);
    this._persist();
    return {
      ok: true,
      released: true,
      leaseId,
      fencingToken: lease.fencingToken,
      releasedAt: nowMs,
      lease: cloneLease(lease),
    };
  }

  listActiveLeases(now, options = {}) {
    const nowMs = this._now(now);
    this._prune(nowMs);
    let leases = Array.from(this.leases.values());
    if (options && options.workspaceRoot) {
      const ci = resolveCaseInsensitive(options.workspaceRoot, options.caseInsensitive);
      const rootKey = normalizeRootKey(options.workspaceRoot, ci);
      leases = leases.filter((lease) => lease.workspaceRoot === rootKey);
    }
    return leases.map(cloneLease);
  }

  pruneExpired(now) {
    return this._prune(this._now(now));
  }

  getLease(leaseId, now) {
    const nowMs = this._now(now);
    this._prune(nowMs);
    const lease = this.leases.get(leaseId);
    return lease ? cloneLease(lease) : null;
  }
}

function normalizeIgnoreRules(extraIgnore) {
  const rules = [...DEFAULT_BASELINE_IGNORE];
  if (Array.isArray(extraIgnore)) {
    for (const item of extraIgnore) {
      if (typeof item === 'string' && item.trim() !== '') rules.push(item);
    }
  }
  return rules;
}

function matchIgnore(relPath, name, rules, caseInsensitive) {
  const rel = caseInsensitive ? relPath.toLowerCase() : relPath;
  const base = caseInsensitive ? name.toLowerCase() : name;
  for (const raw of rules) {
    let rule = toSlashes(String(raw)).trim();
    if (!rule) continue;
    while (rule.startsWith('./')) rule = rule.slice(2);
    rule = rule.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!rule) continue;
    if (caseInsensitive) rule = rule.toLowerCase();
    if (rule.includes('/')) {
      if (rel === rule || rel.startsWith(`${rule}/`)) return true;
    } else if (base === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Scan the workspace and record relative path, size and SHA-256 for every file.
 * Ignores DEFAULT_BASELINE_IGNORE plus `options.ignore` (name or relative path, optional
 * `options.isIgnored(relPath, isDirectory)` callback). Also records whether `.dsh-context`
 * and `.dsh-ops` already existed at baseline time.
 */
export function captureBaselineSnapshot(workspaceRoot, options = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw makeError('INVALID_WORKSPACE_ROOT', 'workspaceRoot must be a non-empty string');
  }
  const fsRoot = path.resolve(workspaceRoot);
  const caseInsensitive = resolveCaseInsensitive(workspaceRoot, options.caseInsensitive);
  const customIgnore = Array.isArray(options.ignore) ? [...options.ignore] : [];
  const ignoreRules = normalizeIgnoreRules(customIgnore);
  const files = {};

  const walk = (dirAbs, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relRaw = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      const isDirectory = entry.isDirectory();
      if (matchIgnore(relRaw, entry.name, ignoreRules, caseInsensitive)) continue;
      if (typeof options.isIgnored === 'function' && options.isIgnored(relRaw, isDirectory)) continue;
      if (isDirectory) {
        walk(path.join(dirAbs, entry.name), relRaw);
        continue;
      }
      if (!entry.isFile()) continue;
      const key = caseInsensitive ? relRaw.toLowerCase() : relRaw;
      try {
        const buffer = fs.readFileSync(path.join(dirAbs, entry.name));
        files[key] = {
          path: key,
          size: buffer.length,
          sha256: createHash('sha256').update(buffer).digest('hex'),
        };
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw error;
      }
    }
  };
  walk(fsRoot, '');

  const hostMetadataPresent = {};
  for (const dir of HOST_METADATA_DIRS) {
    hostMetadataPresent[dir] = fs.existsSync(path.join(fsRoot, dir));
  }
  return {
    version: 1,
    workspaceRoot: normalizeRootKey(workspaceRoot, caseInsensitive),
    createdAt: Number.isFinite(options.now) ? options.now : Date.now(),
    caseInsensitive,
    ignore: customIgnore,
    files,
    hostMetadataPresent,
  };
}

function baselineHasMetadataDir(baseline, dir, baseFiles) {
  if (baseline.hostMetadataPresent && baseline.hostMetadataPresent[dir] === true) return true;
  const lowerDir = dir.toLowerCase();
  for (const key of Object.keys(baseFiles)) {
    if (!isHostMetadataPath(key)) continue;
    if (key.split('/')[0].toLowerCase() === lowerDir) return true;
  }
  return false;
}

/**
 * Compare the current workspace with a baseline snapshot.
 * - Non-host changes must be listed in ownedFiles (write mode) to be in scope.
 * - In read mode ANY non-host change is out of scope.
 * - Host metadata changes (.dsh-context/.dsh-ops) are reported separately and never
 *   counted as business scope violations.
 * - `cleanupHostMetadata: true` removes ONLY metadata dirs that did not exist at baseline.
 * - Business files are NEVER rolled back or reset; violations freeze the workspace for the controller.
 */
export function auditWorkspaceDiff(options = {}) {
  const {
    workspaceRoot,
    baseline,
    ownedFiles = [],
    mode = 'write',
    cleanupHostMetadata = false,
  } = options;
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw makeError('INVALID_WORKSPACE_ROOT', 'workspaceRoot must be a non-empty string');
  }
  if (!baseline || typeof baseline !== 'object' || !baseline.files || typeof baseline.files !== 'object') {
    throw makeError('INVALID_BASELINE', 'baseline with files map is required');
  }
  if (mode !== 'write' && mode !== 'read') {
    throw makeError('INVALID_MODE', `unsupported audit mode: ${mode}`);
  }

  const caseInsensitive = typeof baseline.caseInsensitive === 'boolean'
    ? baseline.caseInsensitive
    : resolveCaseInsensitive(workspaceRoot, options.caseInsensitive);
  const ignore = Array.isArray(options.ignore)
    ? options.ignore
    : (Array.isArray(baseline.ignore) ? baseline.ignore : []);
  const fsRoot = path.resolve(workspaceRoot);
  const snapshot = captureBaselineSnapshot(workspaceRoot, {
    ignore,
    caseInsensitive,
    isIgnored: options.isIgnored,
  });

  const ownedSet = new Set();
  if (mode === 'write') {
    for (const file of ownedFiles || []) {
      const rel = normalizeWorkspacePath(file, workspaceRoot, { caseInsensitive });
      if (rel) ownedSet.add(rel);
    }
  }

  const baseFiles = baseline.files;
  const currentFiles = snapshot.files;
  const allKeys = Array.from(new Set([...Object.keys(baseFiles), ...Object.keys(currentFiles)])).sort();

  const added = [];
  const modified = [];
  const deleted = [];
  const inScopeFiles = [];
  const outOfScopeFiles = [];
  const hostMetadataSideEffects = [];

  for (const key of allKeys) {
    const before = baseFiles[key];
    const after = currentFiles[key];
    let changeType = null;
    if (!before && after) changeType = 'added';
    else if (before && !after) changeType = 'deleted';
    else if (before && after && (before.sha256 !== after.sha256 || before.size !== after.size)) changeType = 'modified';
    if (!changeType) continue;

    if (changeType === 'added') added.push(key);
    else if (changeType === 'modified') modified.push(key);
    else deleted.push(key);

    if (isHostMetadataPath(key)) {
      const hostDir = key.split('/')[0].toLowerCase();
      hostMetadataSideEffects.push({
        path: key,
        changeType,
        hostDir,
        existedAtBaseline: baselineHasMetadataDir(baseline, hostDir, baseFiles),
        cleaned: false,
      });
      continue;
    }

    if (mode === 'read') {
      outOfScopeFiles.push({ path: key, changeType });
      continue;
    }
    if (ownedSet.has(key)) inScopeFiles.push({ path: key, changeType });
    else outOfScopeFiles.push({ path: key, changeType });
  }

  const cleanedHostMetadata = [];
  if (cleanupHostMetadata) {
    for (const dir of HOST_METADATA_DIRS) {
      if (baselineHasMetadataDir(baseline, dir, baseFiles)) continue;
      const target = path.join(fsRoot, dir);
      let stat;
      try {
        stat = fs.lstatSync(target);
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      cleanedHostMetadata.push(dir);
      for (const effect of hostMetadataSideEffects) {
        if (effect.hostDir === dir) effect.cleaned = true;
      }
    }
  }

  const scopeViolation = outOfScopeFiles.length > 0;
  return {
    ok: !scopeViolation,
    scopeViolation,
    freezeRequired: scopeViolation,
    mode,
    workspaceRoot: normalizeRootKey(workspaceRoot, caseInsensitive),
    outOfScopeFiles,
    inScopeFiles,
    hostMetadataSideEffects,
    cleanedHostMetadata,
    added,
    modified,
    deleted,
    changedCount: added.length + modified.length + deleted.length,
  };
}
