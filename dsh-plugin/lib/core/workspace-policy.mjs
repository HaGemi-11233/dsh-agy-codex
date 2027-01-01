/**
 * workspace-policy.mjs — 唯一授权决策中心（Wave P0-A1）。
 *
 * 设计基线（评审定稿）：
 *   1. 权限类型（`dialogue` / `read` / `exec`）与授权生命周期（临时会话租约 /
 *      持久授权）正交拆分，绝不隐式向上转换：
 *        - `readonlyRoots` 只授予 read；永不授予 exec。
 *        - `dialogueRoots` 只授予 dialogue；永不授予 read / exec。
 *        - `execRoots` 可派生必要的 read（评审允许），但永不产生对话访问权。
 *        - `UserIntentSessionGrant`（D1）只授予单个 sessionId 的 dialogue/evidence
 *          只读视图；绝不写入 `execRoots`，也绝不调用 `store.registerWorkspace()`。
 *        - `SessionReadLease`（D4）只授予当前可信会话专属 `<slug>` 的 read。
 *        - `SessionExecLease`（D4）只在用户通过可信宿主通道确认后签发，
 *          绑定 `{ bootId, clientId, callerSessionId, workspaceRoot, scope,
 *          expiresAt, policyVersion, leaseId }`。
 *   2. 路径判定基于 `fs.realpathSync.native`（不存在子路径回溯最近真实父目录），
 *      实现「精确优先 → 最长合法祖先匹配」；拒绝 UNC、设备路径、敏感凭据、
 *      跨盘、symlink/junction 重解析点逃逸与嵌套拒绝优先。
 *   3. 所有权限拒绝统一返回 `httpStatus: 403`、稳定 `code` 与 `recoverable` 标记。
 *   4. `challengeId` 仅可由可信宿主通道提交确认并原子消费，模型无法自签兑换。
 *
 * 零外部依赖；仅 Node.js >= 22 内置模块。本文件不含任何本机绝对路径。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isSensitiveCredentialPath,
  isUncPath,
  windowsDriveLetter,
} from './security-policy.mjs';

export const POLICY_VERSION = 'p0a-1';

export const PERMISSION_TYPES = Object.freeze(['dialogue', 'read', 'exec']);
export const GRANT_LIFECYCLES = Object.freeze(['session', 'persistent']);

/** 存量工作区授权来源分类（P0-09 审计与安全迁移）。 */
export const WORKSPACE_GRANT_SOURCES = Object.freeze([
  'host',
  'user-explicit',
  'legacy-migrated',
  'dialogue-only',
]);

export const POLICY_SCOPES = Object.freeze({
  DIALOGUE_SESSION_ONLY: 'dialogue-session-only',
  SESSION_READ: 'session-read',
  SESSION_EXEC: 'session-exec',
});

export const POLICY_CODES = Object.freeze({
  INVALID_PATH: 'INVALID_PATH',
  UNC_PATH_DENIED: 'UNC_PATH_DENIED',
  DEVICE_PATH_DENIED: 'DEVICE_PATH_DENIED',
  CREDENTIAL_PATH_DENIED: 'CREDENTIAL_PATH_DENIED',
  CROSS_DRIVE_DENIED: 'CROSS_DRIVE_DENIED',
  WORKSPACE_UNREGISTERED: 'WORKSPACE_UNREGISTERED',
  PATH_OUTSIDE_WORKSPACE: 'PATH_OUTSIDE_WORKSPACE',
  NESTED_WORKSPACE_DENIED: 'NESTED_WORKSPACE_DENIED',
  SYMLINK_ESCAPE_DENIED: 'SYMLINK_ESCAPE_DENIED',
  WORKSPACE_SCOPE_MISMATCH: 'WORKSPACE_SCOPE_MISMATCH',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  GRANT_NOT_FOUND: 'GRANT_NOT_FOUND',
  GRANT_EXPIRED: 'GRANT_EXPIRED',
  GRANT_SCOPE_DENIED: 'GRANT_SCOPE_DENIED',
  USER_INTENT_GRANT_REQUIRED: 'USER_INTENT_GRANT_REQUIRED',
  SESSION_ID_PREFIX_INVALID: 'SESSION_ID_PREFIX_INVALID',
  SESSION_ID_NOT_FOUND: 'SESSION_ID_NOT_FOUND',
  SESSION_ID_AMBIGUOUS: 'SESSION_ID_AMBIGUOUS',
  CHALLENGE_NOT_FOUND: 'CHALLENGE_NOT_FOUND',
  CHALLENGE_EXPIRED: 'CHALLENGE_EXPIRED',
  CHALLENGE_ALREADY_CONSUMED: 'CHALLENGE_ALREADY_CONSUMED',
  CHALLENGE_UNTRUSTED_CHANNEL: 'CHALLENGE_UNTRUSTED_CHANNEL',
  CHALLENGE_INVALID_DECISION: 'CHALLENGE_INVALID_DECISION',
  CONFIRMATION_NOT_FOUND: 'CONFIRMATION_NOT_FOUND',
  CONFIRMATION_EXPIRED: 'CONFIRMATION_EXPIRED',
  CONFIRMATION_ALREADY_CONSUMED: 'CONFIRMATION_ALREADY_CONSUMED',
  LEASE_CONFIRMATION_REQUIRED: 'LEASE_CONFIRMATION_REQUIRED',
  LEASE_NOT_FOUND: 'LEASE_NOT_FOUND',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  LEASE_IDENTITY_MISMATCH: 'LEASE_IDENTITY_MISMATCH',
  LEASE_SCOPE_DENIED: 'LEASE_SCOPE_DENIED',
  SLUG_LEASE_SCOPE_DENIED: 'SLUG_LEASE_SCOPE_DENIED',
});

/** 仅工作区授权类拒绝允许客户端自动降级（安全红线类拒绝不可降级）。 */
const RECOVERABLE_CODES = new Set([
  POLICY_CODES.WORKSPACE_UNREGISTERED,
  POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
  POLICY_CODES.CROSS_DRIVE_DENIED,
  POLICY_CODES.WORKSPACE_SCOPE_MISMATCH,
  POLICY_CODES.GRANT_NOT_FOUND,
  POLICY_CODES.GRANT_EXPIRED,
  POLICY_CODES.USER_INTENT_GRANT_REQUIRED,
  POLICY_CODES.CHALLENGE_EXPIRED,
  POLICY_CODES.LEASE_EXPIRED,
  POLICY_CODES.SESSION_ID_PREFIX_INVALID,
  POLICY_CODES.SESSION_ID_AMBIGUOUS,
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_PREFIX_MIN_LENGTH = 8;
const DEFAULT_GRANT_TTL_MS = 300_000;
const DEFAULT_CHALLENGE_TTL_MS = 300_000;
const DEFAULT_CONFIRMATION_TTL_MS = 120_000;
const DEFAULT_LEASE_TTL_MS = 300_000;
const DEFAULT_TRUSTED_HOST_CHANNEL = 'host-trusted';
const MAX_MEMORY_ENTRIES = 4096;

const EXEC_ELIGIBLE_SOURCES = new Set(['host', 'user-explicit']);
const READ_ELIGIBLE_SOURCES = new Set(['host', 'user-explicit']);

/** 凭据形状文件名（与 readonly-io 的硬黑名单保持同一 fail-closed 语义）。 */
const CREDENTIAL_BASENAMES = Object.freeze([
  /^\.env(?:\..*)?$/i,
  /\.(?:key|pem|p12|pfx|jks|keystore)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:dsh-agy-client|dsh-codex-client)\.json$/i,
  /^(?:auth\.json|\.sandbox-secrets|credentials\.json)$/i,
]);

const DOS_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const DATE_ONLY_RE = /^\d{4}(?:[-_.]?\d{2}){1,2}$/;

/* ------------------------------------------------------------------ *
 * 1. 基础工具与统一拒绝结构
 * ------------------------------------------------------------------ */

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

/** @param {unknown} value @param {number} fallback */
function timestampOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return Math.trunc(numeric);
  }
  return fallback;
}

/** @param {unknown} options */
function resolveNow(options, fallbackNow) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs)) return Math.trunc(opts.nowMs);
  if (typeof fallbackNow === 'function') {
    const value = Number(fallbackNow());
    if (Number.isFinite(value)) return Math.trunc(value);
  }
  return Date.now();
}

/**
 * 统一权限拒绝结构：所有拒绝均为 HTTP 403，带稳定 code 与 recoverable 标记。
 *
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 */
export function policyDeny(code, message = '', extra = {}) {
  const details = isPlainObject(extra) ? extra : {};
  const { recoverable, ...rest } = details;
  const text = message !== '' ? String(message) : String(code);
  return {
    ok: false,
    httpStatus: 403,
    status: 403,
    code,
    error: text,
    reason: text,
    recoverable: typeof recoverable === 'boolean' ? recoverable : RECOVERABLE_CODES.has(code),
    ...rest,
  };
}

/** @param {string} code */
export function isRecoverablePolicyCode(code) {
  return RECOVERABLE_CODES.has(code);
}

/** @param {unknown} permission */
function normalizePermission(permission) {
  const raw = asText(permission).trim().toLowerCase();
  return PERMISSION_TYPES.includes(raw) ? raw : '';
}

/** @param {unknown} input */
function normalizeClientId(input) {
  return asText(input).trim().toLowerCase();
}

/**
 * 比较用路径键：绝对化、统一分隔符、去尾分隔符、Windows 大小写折叠。
 *
 * @param {string} input
 */
export function pathComparisonKey(input) {
  let normalized = path.resolve(asText(input).trim()).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  normalized = normalized.replace(/\/+$/, '');
  if (/^[A-Za-z]:$/.test(normalized)) normalized = `${normalized}/`;
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(normalized)) normalized = normalized.toLowerCase();
  return normalized;
}

/**
 * 边界安全的包含判断（分隔符边界 + Windows 大小写）。
 *
 * @param {string} targetPath
 * @param {string} rootPath
 */
export function isPathWithinRoot(targetPath, rootPath) {
  const target = pathComparisonKey(targetPath);
  const root = pathComparisonKey(rootPath);
  if (target === '' || root === '') return false;
  if (target === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return target.startsWith(prefix);
}

/** @param {string} input */
function pathDepth(input) {
  return pathComparisonKey(input).split('/').filter(Boolean).length;
}

/** @param {unknown} input @returns {boolean} */
export function isDevicePath(input) {
  const text = asText(input).trim();
  if (text === '') return false;
  const slashes = text.replace(/\\/g, '/');
  if (/^\/\/[.?]\//.test(slashes)) return true;
  const segments = slashes.split('/').filter(Boolean);
  for (const segment of segments) {
    const device = segment.split(':')[0];
    if (DOS_DEVICE_RE.test(device)) return true;
  }
  return false;
}

/** @param {string} candidate */
function isCredentialShapedPath(candidate) {
  const normalized = candidate.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const segment of segments) {
    if (CREDENTIAL_BASENAMES.some((pattern) => pattern.test(segment))) return true;
  }
  return false;
}

/**
 * 统一的路径形态拒绝检查（顺序：UNC → 设备 → 凭据）。
 *
 * @param {string} candidate
 * @param {{ home?: string, baseDir?: string }} [options]
 * @returns {null | ReturnType<typeof policyDeny>}
 */
function checkPathShape(candidate, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : os.homedir();
  const baseDir = typeof opts.baseDir === 'string' && opts.baseDir.trim() !== '' ? opts.baseDir.trim() : undefined;
  if (isUncPath(candidate)) {
    return policyDeny(POLICY_CODES.UNC_PATH_DENIED, `UNC path is not allowed: ${candidate}`, {
      recoverable: false,
    });
  }
  if (isDevicePath(candidate)) {
    return policyDeny(POLICY_CODES.DEVICE_PATH_DENIED, `device path is not allowed: ${candidate}`, {
      recoverable: false,
    });
  }
  if (isSensitiveCredentialPath(candidate, home, baseDir ? { baseDir } : undefined)) {
    return policyDeny(POLICY_CODES.CREDENTIAL_PATH_DENIED, 'path touches a protected credential location', {
      recoverable: false,
      targetPath: candidate,
    });
  }
  if (isCredentialShapedPath(candidate)) {
    return policyDeny(POLICY_CODES.CREDENTIAL_PATH_DENIED, 'path names a credential-shaped file or directory', {
      recoverable: false,
      targetPath: candidate,
    });
  }
  return null;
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

/** @param {string} target */
function safeStat(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/** @param {string} target */
function safeLstat(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * 展开首个 symlink/reparse point 之前的真实父目录前缀，消除 Windows 8.3 短路径
 * （如 `RUNNER~1`）与 `realpathSync.native` 长路径（如 `runneradmin`）的前缀失配，
 * 同时保留 symlink 段及后续词法路径以便准确检测逃逸。
 *
 * @param {string} lexicalPath
 */
function resolveLexicalBeforeSymlink(lexicalPath) {
  const parsed = path.parse(lexicalPath);
  if (!parsed.root) return lexicalPath;
  const rest = lexicalPath.slice(parsed.root.length);
  const segments = rest.split(/[\\/]+/).filter(Boolean);
  let current = parsed.root;
  let lastRealPrefix = '';
  let tailStartIndex = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const next = path.join(current, segments[i]);
    const lstat = safeLstat(next);
    if (!lstat || lstat.isSymbolicLink()) break;
    current = next;
    lastRealPrefix = next;
    tailStartIndex = i + 1;
  }
  if (lastRealPrefix === '') return lexicalPath;
  const realPrefix = realpathOrEmpty(lastRealPrefix);
  if (realPrefix === '') return lexicalPath;
  const remaining = segments.slice(tailStartIndex);
  return remaining.length > 0 ? path.join(realPrefix, ...remaining) : realPrefix;
}

/**
 * 规范化路径：优先 `realpathSync.native`；不存在时回溯最近真实父目录再拼接尾部。
 * 同时保留词法路径用于识别 symlink/junction 逃逸。
 *
 * @param {unknown} rawInput
 * @param {{ baseDir?: string, home?: string }} [options]
 */
export function resolveCanonicalPath(rawInput, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const raw = asText(rawInput).trim();
  if (raw === '' || raw.includes('\0')) {
    return policyDeny(POLICY_CODES.INVALID_PATH, 'path is empty or contains a NUL byte', {
      recoverable: true,
    });
  }
  const shape = checkPathShape(raw, opts);
  if (shape) return shape;

  const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : os.homedir();
  let expanded = raw;
  if (expanded === '~') expanded = home;
  else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) expanded = `${home}/${expanded.slice(2)}`;

  const baseDir = typeof opts.baseDir === 'string' && opts.baseDir.trim() !== '' ? path.resolve(opts.baseDir.trim()) : '';
  if (!path.isAbsolute(expanded) && baseDir === '') {
    return policyDeny(POLICY_CODES.INVALID_PATH, `relative path has no trusted base directory: ${raw}`, {
      recoverable: true,
    });
  }
  let lexical = '';
  try {
    lexical = path.resolve(baseDir, expanded);
  } catch {
    return policyDeny(POLICY_CODES.INVALID_PATH, `path cannot be resolved: ${raw}`, {
      recoverable: true,
    });
  }
  const lexicalShape = checkPathShape(lexical, opts);
  if (lexicalShape) return lexicalShape;

  const directReal = realpathOrEmpty(lexical);
  if (directReal !== '') {
    const canonicalShape = checkPathShape(directReal, opts);
    if (canonicalShape) return canonicalShape;
    const stat = safeStat(directReal);
    return {
      ok: true,
      requestedPath: raw,
      lexicalPath: lexical,
      canonicalPath: directReal,
      existed: true,
      isDirectory: Boolean(stat && stat.isDirectory()),
      isFile: Boolean(stat && stat.isFile()),
      isSymlink: (() => {
        const link = safeLstat(lexical);
        return Boolean(link && link.isSymbolicLink());
      })(),
    };
  }

  // 回溯最近的真实父目录（不存在的子路径按真实父目录规范化后再拼接）。
  let candidate = lexical;
  const tail = [];
  for (let guard = 0; guard < 256; guard += 1) {
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    tail.push(path.basename(candidate));
    candidate = parent;
    const realAncestor = realpathOrEmpty(candidate);
    if (realAncestor === '') continue;
    const ancestorStat = safeStat(realAncestor);
    if (tail.length > 0 && (!ancestorStat || !ancestorStat.isDirectory())) {
      return policyDeny(POLICY_CODES.INVALID_PATH, `path descends through a non-directory: ${raw}`, {
        recoverable: true,
      });
    }
    const canonical = path.join(realAncestor, ...tail.slice().reverse());
    const canonicalShape = checkPathShape(canonical, opts);
    if (canonicalShape) return canonicalShape;
    return {
      ok: true,
      requestedPath: raw,
      lexicalPath: lexical,
      canonicalPath: canonical,
      existed: false,
      isDirectory: false,
      isFile: false,
      isSymlink: false,
    };
  }

  // 没有可回溯的真实父目录（例如未挂载盘符）：保留词法绝对路径，
  // 由调用方按跨盘/越界规则拒绝；此时不存在可解析的 symlink/junction。
  return {
    ok: true,
    requestedPath: raw,
    lexicalPath: lexical,
    canonicalPath: lexical,
    existed: false,
    isDirectory: false,
    isFile: false,
    isSymlink: false,
  };
}

/* ------------------------------------------------------------------ *
 * 2. 根条目规范化与最长合法祖先匹配
 * ------------------------------------------------------------------ */

/**
 * 规范化一个授权根条目（允许字符串或带 source/scope 的对象）。
 *
 * @param {unknown} input
 * @param {{ kind?: string, source?: string, home?: string }} [options]
 */
export function normalizePolicyRoot(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const sourceEntry = isPlainObject(input) ? input : { root: input };
  const rawRoot =
    sourceEntry.root ?? sourceEntry.path ?? sourceEntry.workspaceRoot ?? sourceEntry.canonicalRoot ?? '';
  const kind = asText(opts.kind || sourceEntry.kind || sourceEntry.permission || 'exec').trim().toLowerCase();
  const rawSource = asText(sourceEntry.source ?? opts.source).trim().toLowerCase();
  let source = 'host';
  if (rawSource === 'codex-trusted' || rawSource === 'host') source = 'host';
  else if (rawSource === 'user-explicit' || rawSource === 'manual' || rawSource === 'explicit') source = 'user-explicit';
  else if (rawSource === 'legacy-migrated' || rawSource === 'legacy') source = 'legacy-migrated';
  else if (rawSource === 'dialogue-only' || rawSource === 'dialogue') source = 'dialogue-only';
  else if (rawSource === 'install') source = 'user-explicit';
  else if (rawSource !== '') source = 'legacy-migrated';

  const resolved = resolveCanonicalPath(rawRoot, { home: opts.home });
  if (!resolved.ok) {
    return { ok: false, ...resolved, stage: 'root' };
  }
  const canonical = resolved.canonicalPath;
  const parsed = path.parse(canonical);
  if (pathComparisonKey(parsed.root) === pathComparisonKey(canonical)) {
    return policyDeny(POLICY_CODES.INVALID_PATH, `filesystem or drive roots cannot be policy roots: ${rawRoot}`, {
      recoverable: false,
    });
  }
  return {
    ok: true,
    entry: {
      root: canonical,
      requestedRoot: asText(rawRoot).trim(),
      displayRoot: canonical,
      kind,
      source,
      grantedAt: typeof sourceEntry.grantedAt === 'string' ? sourceEntry.grantedAt : '',
      scope: asText(sourceEntry.scope).trim(),
      depth: pathDepth(canonical),
    },
  };
}

/** @param {unknown} input @returns {any[]} */
function toInputList(input) {
  if (Array.isArray(input)) return input;
  if (typeof input === 'string' && input.trim() !== '') return [input];
  if (isPlainObject(input) && ('root' in input || 'path' in input || 'workspaceRoot' in input)) return [input];
  return [];
}

/**
 * 精确优先 → 最长合法祖先匹配。
 * 任何命中的拒绝根（deniedRoots）无条件优先（嵌套拒绝优先）。
 *
 * @param {unknown} targetPath
 * @param {unknown[]|string} allowedRoots
 * @param {{
 *   deniedRoots?: unknown[]|string,
 *   baseDir?: string,
 *   home?: string,
 * }} [options]
 */
export function matchWorkspaceRoot(targetPath, allowedRoots, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : os.homedir();
  const baseDir = asText(opts.baseDir).trim();
  const target = resolveCanonicalPath(targetPath, { baseDir, home });
  if (!target.ok) return target;

  const deniedEntries = [];
  for (const item of toInputList(opts.deniedRoots)) {
    const normalized = normalizePolicyRoot(item, { kind: 'denied', home });
    if (normalized.ok) deniedEntries.push(normalized.entry);
  }
  const candidates = [];
  for (const item of toInputList(allowedRoots)) {
    const normalized = normalizePolicyRoot(item, { kind: 'allowed', home });
    if (normalized.ok) candidates.push(normalized.entry);
  }
  return authorizeCanonicalTarget(target, {
    candidates,
    deniedEntries,
    permission: asText(opts.permission).trim() || 'read',
  });
}

/**
 * 对已规范化的目标执行统一判定（拒绝根 → 空根 → 跨盘 → 精确/最长匹配）。
 * @param {{ lexicalPath: string, canonicalPath: string }} target
 * @param {{
 *   candidates: Array<{root: string, kind: string, source: string, depth: number}>,
 *   deniedEntries: Array<{root: string, kind: string, source: string, depth: number}>,
 *   permission: string,
 * }} context
 */
function authorizeCanonicalTarget(target, context) {
  const { candidates, deniedEntries, permission } = context;

  for (const deny of deniedEntries) {
    if (isPathWithinRoot(target.canonicalPath, deny.root)) {
      return policyDeny(POLICY_CODES.NESTED_WORKSPACE_DENIED, 'path falls inside an explicitly denied workspace root', {
        recoverable: false,
        permission,
        deniedRoot: deny.root,
        canonicalPath: target.canonicalPath,
      });
    }
  }

  if (candidates.length === 0) {
    return policyDeny(POLICY_CODES.WORKSPACE_UNREGISTERED, `no ${permission} workspace root is registered or leased`, {
      recoverable: true,
      permission,
      canonicalPath: target.canonicalPath,
    });
  }

  const targetDrive =
    windowsDriveLetter(target.canonicalPath) || windowsDriveLetter(target.lexicalPath) || '';
  if (targetDrive !== '') {
    const rootDrives = candidates
      .map((entry) => windowsDriveLetter(entry.root))
      .filter((drive) => drive !== '');
    if (rootDrives.length > 0 && !rootDrives.includes(targetDrive)) {
      return policyDeny(POLICY_CODES.CROSS_DRIVE_DENIED, `target drive ${targetDrive}: is on no allowed root drive`, {
        recoverable: true,
        permission,
        canonicalPath: target.canonicalPath,
      });
    }
  }

  let best = null;
  for (const entry of candidates) {
    if (!isPathWithinRoot(target.canonicalPath, entry.root)) continue;
    const exact = pathComparisonKey(target.canonicalPath) === pathComparisonKey(entry.root);
    const depth = entry.depth;
    if (
      best === null ||
      (exact && !best.exact) ||
      (exact === best.exact && (depth > best.depth || (depth === best.depth && entry.root.length > best.entry.root.length)))
    ) {
      best = { entry, exact, depth };
    }
  }

  if (best) {
    return {
      ok: true,
      permission,
      canonicalPath: target.canonicalPath,
      resolvedPath: target.canonicalPath,
      lexicalPath: target.lexicalPath,
      workspaceRoot: best.entry.root,
      matchedRoot: best.entry.root,
      matchedKind: best.entry.kind,
      matchedSource: best.entry.source,
      exact: best.exact,
      depth: best.depth,
    };
  }

  const lexicalNormalized = resolveLexicalBeforeSymlink(target.lexicalPath);
  const lexicalInside = candidates.some(
    (entry) =>
      isPathWithinRoot(target.lexicalPath, entry.root) ||
      isPathWithinRoot(lexicalNormalized, entry.root),
  );
  if (
    lexicalInside &&
    (pathComparisonKey(target.lexicalPath) !== pathComparisonKey(target.canonicalPath) ||
      pathComparisonKey(lexicalNormalized) !== pathComparisonKey(target.canonicalPath))
  ) {
    return policyDeny(
      POLICY_CODES.SYMLINK_ESCAPE_DENIED,
      'resolved path escapes the workspace via a symlink or reparse point',
      {
        recoverable: false,
        permission,
        canonicalPath: target.canonicalPath,
        lexicalPath: target.lexicalPath,
      },
    );
  }

  return policyDeny(POLICY_CODES.PATH_OUTSIDE_WORKSPACE, `path is outside every allowed workspace root`, {
    recoverable: true,
    permission,
    canonicalPath: target.canonicalPath,
  });
}

/* ------------------------------------------------------------------ *
 * 3. 会话 ID 匹配（完整 UUID 或 >=8 位唯一前缀）
 * ------------------------------------------------------------------ */

/**
 * 将用户显式给出的 sessionId（完整 UUID 或 >=8 位唯一前缀）解析为目标会话。
 *
 * @param {unknown} input
 * @param {unknown[]} [candidates]
 */
export function resolveSessionIdReference(input, candidates = []) {
  const raw = asText(input).trim();
  if (raw === '') {
    return policyDeny(POLICY_CODES.SESSION_ID_PREFIX_INVALID, 'session id reference is empty', {
      recoverable: true,
    });
  }
  const candidateList = Array.isArray(candidates)
    ? [...new Set(candidates.map((item) => asText(item).trim()).filter(Boolean))]
    : [];

  if (UUID_RE.test(raw)) {
    const exact = candidateList.find((item) => item.toLowerCase() === raw.toLowerCase());
    return {
      ok: true,
      sessionId: exact !== undefined ? exact : raw.toLowerCase(),
      matchedBy: 'full-uuid',
    };
  }

  if (raw.length < SESSION_PREFIX_MIN_LENGTH) {
    return policyDeny(
      POLICY_CODES.SESSION_ID_PREFIX_INVALID,
      'session id must be a full UUID or a prefix of at least 8 characters',
      { recoverable: true },
    );
  }
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) {
    return policyDeny(POLICY_CODES.SESSION_ID_PREFIX_INVALID, 'session id prefix contains invalid characters', {
      recoverable: true,
    });
  }
  const lowered = raw.toLowerCase();
  const matches = candidateList.filter((item) => item.toLowerCase().startsWith(lowered));
  if (matches.length === 0) {
    return policyDeny(POLICY_CODES.SESSION_ID_NOT_FOUND, 'no session matches the given id or prefix', {
      recoverable: true,
    });
  }
  if (matches.length > 1) {
    return policyDeny(POLICY_CODES.SESSION_ID_AMBIGUOUS, 'session id prefix is ambiguous', {
      recoverable: true,
      candidates: matches.slice(0, 8),
    });
  }
  return { ok: true, sessionId: matches[0], matchedBy: 'prefix' };
}

/* ------------------------------------------------------------------ *
 * 4. WorkspacePolicy 主体
 * ------------------------------------------------------------------ */

export class WorkspacePolicy {
  /**
   * @param {{
   *   bootId?: string,
   *   policyVersion?: string,
   *   execRoots?: unknown[]|string,
   *   allowedWorkspaces?: unknown[]|string,
   *   readonlyRoots?: unknown[]|string,
   *   dialogueRoots?: unknown[]|string,
   *   deniedRoots?: unknown[]|string,
   *   home?: string,
   *   now?: () => number,
   *   trustedHostChannel?: string,
   *   verifyHostContext?: (context: Record<string, unknown>) => boolean,
   * }} [options]
   */
  constructor(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    this.bootId =
      typeof opts.bootId === 'string' && opts.bootId.trim() !== '' ? opts.bootId.trim() : crypto.randomUUID();
    this.policyVersion =
      typeof opts.policyVersion === 'string' && opts.policyVersion.trim() !== ''
        ? opts.policyVersion.trim()
        : POLICY_VERSION;
    this.home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : os.homedir();
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.trustedHostChannel =
      typeof opts.trustedHostChannel === 'string' && opts.trustedHostChannel.trim() !== ''
        ? opts.trustedHostChannel.trim()
        : DEFAULT_TRUSTED_HOST_CHANNEL;
    this.verifyHostContext = typeof opts.verifyHostContext === 'function' ? opts.verifyHostContext : null;

    /** @type {{exec: Array<object>, readonly: Array<object>, dialogue: Array<object>, denied: Array<object>}} */
    this._roots = { exec: [], readonly: [], dialogue: [], denied: [] };
    /** @type {Array<{root: string, error: ReturnType<typeof policyDeny>}>} */
    this.rejectedRoots = [];

    /** @type {Map<string, object>} grantId -> UserIntentSessionGrant */
    this.userIntentGrants = new Map();
    /** @type {Map<string, object>} leaseId -> SessionReadLease | SessionExecLease */
    this.leases = new Map();
    /** @type {Map<string, object>} challengeId -> pending challenge */
    this.challenges = new Map();
    /** @type {Map<string, object>} confirmationId -> host confirmation */
    this.confirmations = new Map();
    /** @type {Set<string>} */
    this.consumedChallenges = new Set();
    /** @type {Set<string>} */
    this.consumedConfirmations = new Set();

    const execInputs = [...toInputList(opts.execRoots), ...toInputList(opts.allowedWorkspaces)];
    for (const item of execInputs) this.addExecRoot(item);
    for (const item of toInputList(opts.readonlyRoots)) this.addReadonlyRoot(item);
    for (const item of toInputList(opts.dialogueRoots)) this.addDialogueRoot(item);
    for (const item of toInputList(opts.deniedRoots)) this.addDeniedRoot(item);
  }

  // -- root management -----------------------------------------------------

  #addRoot(kind, input, defaultSource) {
    const normalized = normalizePolicyRoot(input, {
      kind,
      source: defaultSource,
      home: this.home,
    });
    if (!normalized.ok) {
      this.rejectedRoots.push({ root: asText(isPlainObject(input) ? input.root ?? input.path : input), error: normalized });
      return normalized;
    }
    const entry = normalized.entry;
    if (kind === 'exec' && !EXEC_ELIGIBLE_SOURCES.has(entry.source)) {
      return policyDeny(
        POLICY_CODES.PERMISSION_DENIED,
        `workspace grant source "${entry.source}" is not eligible for persistent exec`,
        { recoverable: false, source: entry.source, root: entry.root },
      );
    }
    if (kind === 'readonly' && !READ_ELIGIBLE_SOURCES.has(entry.source)) {
      return policyDeny(
        POLICY_CODES.PERMISSION_DENIED,
        `workspace grant source "${entry.source}" is not eligible for persistent read`,
        { recoverable: false, source: entry.source, root: entry.root },
      );
    }
    if (kind === 'dialogue' && entry.source !== 'dialogue-only' && entry.source !== 'user-explicit' && entry.source !== 'host') {
      return policyDeny(
        POLICY_CODES.PERMISSION_DENIED,
        `workspace grant source "${entry.source}" is not eligible for dialogue roots`,
        { recoverable: false, source: entry.source, root: entry.root },
      );
    }
    const list = this._roots[kind];
    const key = pathComparisonKey(entry.root);
    const existingIndex = list.findIndex((item) => pathComparisonKey(item.root) === key);
    if (existingIndex >= 0) list[existingIndex] = entry;
    else list.push(entry);
    return { ok: true, entry };
  }

  /** @param {unknown} input @param {{source?: string}} [meta] */
  addExecRoot(input, meta = {}) {
    const merged = isPlainObject(input) ? { ...meta, ...input } : { ...meta, root: input };
    // 显式对象已带 source 时以对象为准；否则使用默认 host。
    return this.#addRoot('exec', merged, 'host');
  }

  /** @param {unknown} input @param {{source?: string}} [meta] */
  addReadonlyRoot(input, meta = {}) {
    const merged = isPlainObject(input) ? { ...meta, ...input } : { ...meta, root: input };
    return this.#addRoot('readonly', merged, 'host');
  }

  /** @param {unknown} input @param {{source?: string}} [meta] */
  addDialogueRoot(input, meta = {}) {
    const merged = isPlainObject(input) ? { ...meta, ...input } : { ...meta, root: input };
    return this.#addRoot('dialogue', merged, 'dialogue-only');
  }

  /** @param {unknown} input */
  addDeniedRoot(input) {
    const normalized = normalizePolicyRoot(input, { kind: 'denied', home: this.home });
    if (!normalized.ok) {
      this.rejectedRoots.push({ root: asText(isPlainObject(input) ? input.root ?? input.path : input), error: normalized });
      return normalized;
    }
    const key = pathComparisonKey(normalized.entry.root);
    if (!this._roots.denied.some((item) => pathComparisonKey(item.root) === key)) {
      this._roots.denied.push(normalized.entry);
    }
    return { ok: true, entry: normalized.entry };
  }

  /** @returns {string[]} */
  listExecRoots() {
    return this._roots.exec.map((entry) => entry.root);
  }

  /** @returns {string[]} */
  listReadonlyRoots() {
    return this._roots.readonly.map((entry) => entry.root);
  }

  /** @returns {string[]} */
  listDialogueRoots() {
    return this._roots.dialogue.map((entry) => entry.root);
  }

  /** @returns {string[]} */
  listDeniedRoots() {
    return this._roots.denied.map((entry) => entry.root);
  }

  /** 兼容视图：execRoots 仅包含持久执行根，D1 授权永不写入这里。 */
  get execRoots() {
    return this.listExecRoots();
  }

  get readonlyRoots() {
    return this.listReadonlyRoots();
  }

  get dialogueRoots() {
    return this.listDialogueRoots();
  }

  /** 只读快照，便于审计与测试断言无副作用。 */
  snapshot() {
    return {
      bootId: this.bootId,
      policyVersion: this.policyVersion,
      execRoots: this.listExecRoots(),
      readonlyRoots: this.listReadonlyRoots(),
      dialogueRoots: this.listDialogueRoots(),
      deniedRoots: this.listDeniedRoots(),
      userIntentGrants: this.userIntentGrants.size,
      leases: this.leases.size,
      challenges: this.challenges.size,
      confirmations: this.confirmations.size,
    };
  }

  // -- host identity / trusted channel ------------------------------------

  /**
   * 校验可信宿主上下文（模型/HTTP/tool 通道一律拒绝）。
   * @param {unknown} hostContext
   */
  isTrustedHostContext(hostContext) {
    if (!isPlainObject(hostContext)) return false;
    if (asText(hostContext.channel).trim() !== this.trustedHostChannel) return false;
    if (hostContext.verified !== true) return false;
    if (this.verifyHostContext && this.verifyHostContext(hostContext) !== true) return false;
    return true;
  }

  #requireTrustedHost(hostContext, code = POLICY_CODES.CHALLENGE_UNTRUSTED_CHANNEL, message = 'only the trusted host channel may perform this action') {
    if (this.isTrustedHostContext(hostContext)) return null;
    return policyDeny(code, message, { recoverable: false });
  }

  // -- D1: UserIntentSessionGrant -----------------------------------------

  /**
   * 登记用户显式传入的 Session ID 单会话只读凭据（D1）。
   * 绑定 `{ bootId, clientId, callerSessionId, targetSessionId, scope, expiresAt, policyVersion }`；
   * 不写 execRoots、不注册任何工作区、不授予 Read/Exec。
   *
   * @param {{
   *   bootId?: string,
   *   clientId?: string,
   *   callerSessionId?: string,
   *   targetSessionId?: string,
   *   requestedTarget?: string,
   *   candidates?: unknown[],
   *   scope?: string,
   *   expiresAt?: number|string,
   *   ttlMs?: number,
   *   policyVersion?: string,
   *   nowMs?: number,
   * }} [input]
   */
  issueUserIntentSessionGrant(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const nowMs = resolveNow(opts, this.now);
    const bootId = asText(opts.bootId).trim() || this.bootId;
    if (bootId !== this.bootId) {
      return policyDeny(POLICY_CODES.GRANT_SCOPE_DENIED, 'grant bootId does not match the current bridge boot', {
        recoverable: false,
      });
    }
    const clientId = normalizeClientId(opts.clientId);
    const callerSessionId = asText(opts.callerSessionId).trim();
    if (clientId === '' || callerSessionId === '') {
      return policyDeny(POLICY_CODES.GRANT_SCOPE_DENIED, 'caller clientId and callerSessionId are required', {
        recoverable: false,
      });
    }
    const scope = asText(opts.scope).trim() || POLICY_SCOPES.DIALOGUE_SESSION_ONLY;
    if (scope !== POLICY_SCOPES.DIALOGUE_SESSION_ONLY) {
      return policyDeny(POLICY_CODES.GRANT_SCOPE_DENIED, 'UserIntentSessionGrant only supports dialogue-session-only scope', {
        recoverable: false,
      });
    }

    let targetSessionId = '';
    const requested = asText(opts.requestedTarget).trim() || asText(opts.targetSessionId).trim();
    if (asText(opts.requestedTarget).trim() !== '' || (asText(opts.targetSessionId).trim() !== '' && !UUID_RE.test(asText(opts.targetSessionId).trim()))) {
      const resolved = resolveSessionIdReference(requested, opts.candidates);
      if (!resolved.ok) return resolved;
      targetSessionId = resolved.sessionId;
    } else if (requested !== '') {
      const candidates = Array.isArray(opts.candidates) ? opts.candidates : [];
      const exact = candidates
        .map((item) => asText(item).trim())
        .find((item) => item.toLowerCase() === requested.toLowerCase());
      targetSessionId = exact !== undefined ? exact : requested.toLowerCase();
    }
    if (targetSessionId === '') {
      return policyDeny(POLICY_CODES.SESSION_ID_PREFIX_INVALID, 'targetSessionId is required', {
        recoverable: true,
      });
    }

    const explicitExpiry = timestampOr(opts.expiresAt, 0);
    const ttlMsRaw = Number(opts.ttlMs);
    const ttlMs = Number.isFinite(ttlMsRaw) && ttlMsRaw > 0 ? Math.trunc(ttlMsRaw) : DEFAULT_GRANT_TTL_MS;
    const expiresAt = explicitExpiry > 0 ? explicitExpiry : nowMs + ttlMs;
    if (expiresAt <= nowMs) {
      return policyDeny(POLICY_CODES.GRANT_EXPIRED, 'grant expiry must be in the future', {
        recoverable: true,
      });
    }
    const policyVersion = asText(opts.policyVersion).trim() || this.policyVersion;
    const grantId = `uig_${crypto.randomBytes(12).toString('hex')}`;
    const grant = {
      grantId,
      bootId: this.bootId,
      clientId,
      callerSessionId,
      targetSessionId,
      scope,
      ...(opts.agyHandoff === true ? { agyHandoff: true } : {}),
      expiresAt,
      policyVersion,
      lifecycle: 'session',
      createdAtMs: nowMs,
    };
    this.userIntentGrants.set(grantId, grant);
    this.#trimMap(this.userIntentGrants);
    return { ok: true, grant: { ...grant } };
  }

  /**
   * 校验某目标会话是否持有当前调用方的有效 D1 凭据。
   * 仅返回 `dialogue` / `evidence` 视图权限，绝不产生 Read/Exec 权限对象。
   */
  authorizeUserIntentSession(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const nowMs = resolveNow(opts, this.now);
    const caller = isPlainObject(opts.caller) ? opts.caller : {};
    const bootId = asText(caller.bootId ?? opts.bootId).trim() || this.bootId;
    const clientId = normalizeClientId(caller.clientId ?? opts.clientId);
    const callerSessionId = asText(caller.callerSessionId ?? opts.callerSessionId).trim();
    const targetRaw = asText(opts.targetSessionId).trim();
    if (targetRaw === '') {
      return policyDeny(POLICY_CODES.SESSION_ID_PREFIX_INVALID, 'targetSessionId is required', {
        recoverable: true,
      });
    }
    const requestedView = asText(opts.view).trim() || 'dialogue';
    if (requestedView !== 'dialogue' && requestedView !== 'evidence') {
      return policyDeny(POLICY_CODES.GRANT_SCOPE_DENIED, 'UserIntentSessionGrant only permits dialogue/evidence views', {
        recoverable: false,
      });
    }
    if (bootId !== this.bootId) {
      return policyDeny(POLICY_CODES.GRANT_SCOPE_DENIED, 'caller bootId does not match the current bridge boot', {
        recoverable: false,
      });
    }

    let expiredMatch = null;
    for (const grant of this.userIntentGrants.values()) {
      if (grant.bootId !== this.bootId) continue;
      if (grant.clientId !== clientId) continue;
      if (grant.callerSessionId !== callerSessionId) continue;
      if (grant.targetSessionId.toLowerCase() !== targetRaw.toLowerCase()) continue;
      if (grant.scope !== POLICY_SCOPES.DIALOGUE_SESSION_ONLY) continue;
      if (grant.agyHandoff && (requestedView !== 'dialogue' || opts.provider !== 'agy')) continue;
      if (grant.policyVersion !== this.policyVersion) continue;
      if (grant.expiresAt <= nowMs) {
        expiredMatch = grant;
        continue;
      }
      return {
        ok: true,
        permission: 'dialogue',
        lifecycle: 'session',
        scope: POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
        targetSessionId: grant.targetSessionId,
        grantId: grant.grantId,
        view: requestedView,
        readonlyView: true,
        canReadFiles: false,
        canExec: false,
      };
    }
    if (expiredMatch) {
      return policyDeny(POLICY_CODES.GRANT_EXPIRED, 'UserIntentSessionGrant has expired', {
        recoverable: true,
        grantId: expiredMatch.grantId,
      });
    }
    return policyDeny(
      POLICY_CODES.USER_INTENT_GRANT_REQUIRED,
      'no active UserIntentSessionGrant for this caller and target session',
      { recoverable: true },
    );
  }

  /** @param {string} grantId */
  revokeUserIntentSessionGrant(grantId) {
    const id = asText(grantId).trim();
    if (!this.userIntentGrants.has(id)) return false;
    this.userIntentGrants.delete(id);
    return true;
  }

  // -- D4: SessionReadLease / SessionExecLease -----------------------------

  /**
   * 校验 D4 `<slug>` 租约根：只允许当前会话专属 slug 目录，严禁父目录、
   *
   * @param {unknown} workspaceRoot
   * @param {{
   *   slug?: string,
   *   sessionsBase?: string,
   *   siblingSlugRoots?: unknown[],
   *   home?: string,
   * }} [options]
   */
  validateSlugLeaseRoot(workspaceRoot, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const resolved = resolveCanonicalPath(workspaceRoot, { home: opts.home || this.home });
    if (!resolved.ok) return resolved;
    if (!resolved.isDirectory) {
      return policyDeny(POLICY_CODES.SLUG_LEASE_SCOPE_DENIED, 'session lease root must be an existing directory', {
        recoverable: true,
      });
    }
    const canonical = resolved.canonicalPath;
    const baseName = path.basename(canonical);
    if (baseName === '' || baseName === '.' || baseName === '..') {
      return policyDeny(POLICY_CODES.SLUG_LEASE_SCOPE_DENIED, 'session lease root has no valid slug directory name', {
        recoverable: false,
      });
    }
    const lowerBase = baseName.toLowerCase();
    if (lowerBase === 'documents' || lowerBase === 'codex' || lowerBase === 'code') {
      return policyDeny(
        POLICY_CODES.SLUG_LEASE_SCOPE_DENIED,
        'broad parent directories cannot be leased to a session',
        { recoverable: false },
      );
    }
    if (DATE_ONLY_RE.test(baseName)) {
      return policyDeny(POLICY_CODES.SLUG_LEASE_SCOPE_DENIED, 'date parent directories cannot be leased to a session', {
        recoverable: false,
      });
    }
    const expectedSlug = asText(opts.slug).trim();
    if (expectedSlug !== '' && expectedSlug.toLowerCase() !== lowerBase) {
      return policyDeny(POLICY_CODES.SLUG_LEASE_SCOPE_DENIED, 'lease root does not match the session slug directory', {
        recoverable: false,
      });
    }
    const sessionsBaseRaw = asText(opts.sessionsBase).trim();
    if (sessionsBaseRaw !== '') {
      const sessionsBase = resolveCanonicalPath(sessionsBaseRaw, { home: opts.home || this.home });
      if (!sessionsBase.ok) return sessionsBase;
      if (!isPathWithinRoot(canonical, sessionsBase.canonicalPath)) {
        return policyDeny(POLICY_CODES.SLUG_LEASE_SCOPE_DENIED, 'lease root is outside the sessions base directory', {
          recoverable: false,
        });
      }
      if (pathComparisonKey(canonical) === pathComparisonKey(sessionsBase.canonicalPath)) {
        return policyDeny(POLICY_CODES.SLUG_LEASE_SCOPE_DENIED, 'sessions base directory cannot be leased', {
          recoverable: false,
        });
      }
    }
    const siblings = Array.isArray(opts.siblingSlugRoots) ? opts.siblingSlugRoots : [];
    for (const siblingRaw of siblings) {
      const sibling = resolveCanonicalPath(siblingRaw, { home: opts.home || this.home });
      if (!sibling.ok) continue;
      const siblingCanonical = sibling.canonicalPath;
      if (pathComparisonKey(siblingCanonical) === pathComparisonKey(canonical)) continue;
      if (isPathWithinRoot(siblingCanonical, canonical)) {
        return policyDeny(
          POLICY_CODES.SLUG_LEASE_SCOPE_DENIED,
          'lease root must be the session-specific slug directory, not an ancestor of sibling slugs',
          { recoverable: false },
        );
      }
    }
    return { ok: true, canonicalRoot: canonical, slug: baseName };
  }

  /**
   * 签发 D4 会话级只读租约（内存态；不注册工作区、不写 execRoots）。
   *
   * @param {{
   *   bootId?: string,
   *   clientId?: string,
   *   callerSessionId?: string,
   *   workspaceRoot?: string,
   *   slug?: string,
   *   sessionsBase?: string,
   *   siblingSlugRoots?: unknown[],
   *   scope?: string,
   *   expiresAt?: number|string,
   *   ttlMs?: number,
   *   policyVersion?: string,
   *   hostContext?: Record<string, unknown>,
   *   nowMs?: number,
   * }} [input]
   */
  issueSessionReadLease(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const hostCheck = this.#requireTrustedHost(opts.hostContext, POLICY_CODES.LEASE_SCOPE_DENIED, 'read leases require a verified trusted host session identity');
    if (hostCheck) return hostCheck;
    const nowMs = resolveNow(opts, this.now);
    const bootId = asText(opts.bootId).trim() || this.bootId;
    if (bootId !== this.bootId) {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'lease bootId does not match the current bridge boot', {
        recoverable: false,
      });
    }
    const clientId = normalizeClientId(opts.clientId);
    const callerSessionId = asText(opts.callerSessionId).trim();
    if (clientId === '' || callerSessionId === '') {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'clientId and callerSessionId are required for a session lease', {
        recoverable: false,
      });
    }
    const scope = asText(opts.scope).trim() || POLICY_SCOPES.SESSION_READ;
    if (scope !== POLICY_SCOPES.SESSION_READ) {
      return policyDeny(POLICY_CODES.LEASE_SCOPE_DENIED, 'SessionReadLease only supports session-read scope', {
        recoverable: false,
      });
    }
    const slugVerdict = this.validateSlugLeaseRoot(opts.workspaceRoot, {
      slug: opts.slug,
      sessionsBase: opts.sessionsBase,
      siblingSlugRoots: opts.siblingSlugRoots,
      home: this.home,
    });
    if (!slugVerdict.ok) return slugVerdict;

    const explicitExpiry = timestampOr(opts.expiresAt, 0);
    const ttlRaw = Number(opts.ttlMs);
    const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.trunc(ttlRaw) : DEFAULT_LEASE_TTL_MS;
    const expiresAt = explicitExpiry > 0 ? explicitExpiry : nowMs + ttlMs;
    if (expiresAt <= nowMs) {
      return policyDeny(POLICY_CODES.LEASE_EXPIRED, 'lease expiry must be in the future', { recoverable: true });
    }
    const policyVersion = asText(opts.policyVersion).trim() || this.policyVersion;
    const leaseId = `lease_${crypto.randomBytes(12).toString('hex')}`;
    const lease = {
      leaseId,
      type: 'read',
      bootId: this.bootId,
      clientId,
      callerSessionId,
      workspaceRoot: slugVerdict.canonicalRoot,
      slug: slugVerdict.slug,
      scope,
      expiresAt,
      policyVersion,
      lifecycle: 'session',
      createdAtMs: nowMs,
    };
    this.leases.set(leaseId, lease);
    this.#trimMap(this.leases);
    return { ok: true, lease: { ...lease } };
  }

  /**
   * 签发不可兑换的 challengeId（模型只能拿到 challengeId）。
   * 是否允许由可信宿主 UI 通过独立通道提交确认。
   *
   * @param {{
   *   bootId?: string,
   *   clientId?: string,
   *   callerSessionId?: string,
   *   permission?: string,
   *   scope?: string,
   *   workspaceRoot?: string,
   *   slug?: string,
   *   sessionsBase?: string,
   *   siblingSlugRoots?: unknown[],
   *   ttlMs?: number,
   *   expiresAt?: number|string,
   *   meta?: Record<string, unknown>,
   *   nowMs?: number,
   * }} [input]
   */
  issueChallenge(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const nowMs = resolveNow(opts, this.now);
    const bootId = asText(opts.bootId).trim() || this.bootId;
    if (bootId !== this.bootId) {
      return policyDeny(POLICY_CODES.CHALLENGE_NOT_FOUND, 'challenge bootId does not match the current bridge boot', {
        recoverable: false,
      });
    }
    const clientId = normalizeClientId(opts.clientId);
    const callerSessionId = asText(opts.callerSessionId).trim();
    if (clientId === '' || callerSessionId === '') {
      return policyDeny(POLICY_CODES.CHALLENGE_NOT_FOUND, 'clientId and callerSessionId are required to issue a challenge', {
        recoverable: false,
      });
    }
    const permission = normalizePermission(opts.permission || 'exec');
    if (permission === '') {
      return policyDeny(POLICY_CODES.PERMISSION_DENIED, 'invalid permission type for challenge', {
        recoverable: false,
      });
    }
    const scope = asText(opts.scope).trim() || (permission === 'exec' ? POLICY_SCOPES.SESSION_EXEC : POLICY_SCOPES.SESSION_READ);
    if (permission === 'exec' && scope !== POLICY_SCOPES.SESSION_EXEC) {
      return policyDeny(POLICY_CODES.LEASE_SCOPE_DENIED, 'exec challenges only support session-exec scope', {
        recoverable: false,
      });
    }
    let workspaceRoot = '';
    if (asText(opts.workspaceRoot).trim() !== '') {
      const slugVerdict = this.validateSlugLeaseRoot(opts.workspaceRoot, {
        slug: opts.slug,
        sessionsBase: opts.sessionsBase,
        siblingSlugRoots: opts.siblingSlugRoots,
        home: this.home,
      });
      if (!slugVerdict.ok) return slugVerdict;
      workspaceRoot = slugVerdict.canonicalRoot;
    }
    const explicitExpiry = timestampOr(opts.expiresAt, 0);
    const ttlRaw = Number(opts.ttlMs);
    const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.trunc(ttlRaw) : DEFAULT_CHALLENGE_TTL_MS;
    const expiresAt = explicitExpiry > 0 ? explicitExpiry : nowMs + ttlMs;
    if (expiresAt <= nowMs) {
      return policyDeny(POLICY_CODES.CHALLENGE_EXPIRED, 'challenge expiry must be in the future', {
        recoverable: true,
      });
    }
    const challengeId = `ch_${crypto.randomBytes(18).toString('hex')}`;
    const challenge = {
      challengeId,
      bootId: this.bootId,
      clientId,
      callerSessionId,
      permission,
      scope,
      workspaceRoot,
      slug: workspaceRoot !== '' ? path.basename(workspaceRoot) : '',
      expiresAt,
      policyVersion: this.policyVersion,
      status: 'pending',
      createdAtMs: nowMs,
      meta: isPlainObject(opts.meta) ? { ...opts.meta } : {},
    };
    this.challenges.set(challengeId, challenge);
    this.#trimMap(this.challenges);
    // 返回值不包含任何可直接兑换权限的 token/secret/confirmationId。
    return {
      ok: true,
      challengeId,
      permission,
      scope,
      workspaceRoot,
      expiresAt,
      policyVersion: this.policyVersion,
      requiresHostConfirmation: true,
      createdAtMs: nowMs,
    };
  }

  /**
   * 可信宿主通道提交确认并原子消费 challenge。
   * 模型/HTTP/tool 等非可信通道一律拒绝且不消费。
   *
   * @param {unknown} challengeId
   * @param {{
   *   channel?: string,
   *   verified?: boolean,
   *   decision?: string,
   *   actor?: string,
   *   nowMs?: number,
   * }} [hostConfirmation]
   */
  confirmChallenge(challengeId, hostConfirmation = {}) {
    const id = asText(challengeId).trim();
    const confirmation = isPlainObject(hostConfirmation) ? hostConfirmation : {};
    const hostCheck = this.#requireTrustedHost(confirmation);
    if (hostCheck) return hostCheck;
    const nowMs = resolveNow(confirmation, this.now);
    if (id === '') {
      return policyDeny(POLICY_CODES.CHALLENGE_NOT_FOUND, 'challengeId is required', { recoverable: false });
    }
    if (this.consumedChallenges.has(id)) {
      return policyDeny(POLICY_CODES.CHALLENGE_ALREADY_CONSUMED, 'challenge has already been consumed', {
        recoverable: false,
      });
    }
    const challenge = this.challenges.get(id);
    if (!challenge) {
      return policyDeny(POLICY_CODES.CHALLENGE_NOT_FOUND, 'challenge is unknown or expired', {
        recoverable: false,
      });
    }
    if (challenge.bootId !== this.bootId) {
      return policyDeny(POLICY_CODES.CHALLENGE_NOT_FOUND, 'challenge belongs to a previous bridge boot', {
        recoverable: false,
      });
    }
    const decision = asText(confirmation.decision).trim().toLowerCase() || 'allow';
    if (decision !== 'allow' && decision !== 'deny') {
      return policyDeny(POLICY_CODES.CHALLENGE_INVALID_DECISION, 'confirmation decision must be allow or deny', {
        recoverable: false,
      });
    }
    if (challenge.expiresAt <= nowMs) {
      this.challenges.delete(id);
      this.consumedChallenges.add(id);
      return policyDeny(POLICY_CODES.CHALLENGE_EXPIRED, 'challenge has expired', { recoverable: true });
    }
    // 原子消费：同步删除 pending 记录并登记已消费集合。
    this.challenges.delete(id);
    this.consumedChallenges.add(id);
    this.#trimSet(this.consumedChallenges);

    if (decision === 'deny') {
      return {
        ok: true,
        decision: 'deny',
        consumed: true,
        challengeId: id,
        permission: challenge.permission,
        scope: challenge.scope,
        workspaceRoot: challenge.workspaceRoot,
        actor: asText(confirmation.actor).trim(),
        decidedAtMs: nowMs,
      };
    }

    const confirmationId = `cfm_${crypto.randomBytes(18).toString('hex')}`;
    const record = {
      confirmationId,
      challengeId: id,
      bootId: challenge.bootId,
      clientId: challenge.clientId,
      callerSessionId: challenge.callerSessionId,
      permission: challenge.permission,
      scope: challenge.scope,
      workspaceRoot: challenge.workspaceRoot,
      policyVersion: challenge.policyVersion,
      expiresAt: nowMs + DEFAULT_CONFIRMATION_TTL_MS,
      createdAtMs: nowMs,
      actor: asText(confirmation.actor).trim(),
    };
    this.confirmations.set(confirmationId, record);
    this.#trimMap(this.confirmations);
    return {
      ok: true,
      decision: 'allow',
      consumed: true,
      challengeId: id,
      confirmationId,
      permission: record.permission,
      scope: record.scope,
      workspaceRoot: record.workspaceRoot,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * 用户确认后签发 D4 会话级执行租约。
   * 必须提供由可信宿主通道确认产生的 `confirmationId`；直接传 challengeId 无效。
   */
  issueSessionExecLease(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const nowMs = resolveNow(opts, this.now);
    const confirmationId = asText(opts.confirmationId).trim();
    if (confirmationId === '') {
      return policyDeny(
        POLICY_CODES.LEASE_CONFIRMATION_REQUIRED,
        'session exec lease requires a host-confirmed confirmationId (challengeId alone cannot be redeemed)',
        { recoverable: false },
      );
    }
    if (this.consumedConfirmations.has(confirmationId)) {
      return policyDeny(POLICY_CODES.CONFIRMATION_ALREADY_CONSUMED, 'host confirmation has already been consumed', {
        recoverable: false,
      });
    }
    const confirmation = this.confirmations.get(confirmationId);
    if (!confirmation) {
      return policyDeny(POLICY_CODES.CONFIRMATION_NOT_FOUND, 'host confirmation is unknown or already consumed', {
        recoverable: false,
      });
    }
    if (confirmation.expiresAt <= nowMs) {
      this.confirmations.delete(confirmationId);
      this.consumedConfirmations.add(confirmationId);
      return policyDeny(POLICY_CODES.CONFIRMATION_EXPIRED, 'host confirmation has expired', { recoverable: true });
    }
    if (confirmation.permission !== 'exec' || confirmation.scope !== POLICY_SCOPES.SESSION_EXEC) {
      return policyDeny(POLICY_CODES.LEASE_SCOPE_DENIED, 'confirmation does not authorize a session exec lease', {
        recoverable: false,
      });
    }
    const bootId = asText(opts.bootId).trim() || confirmation.bootId;
    const clientId = normalizeClientId(opts.clientId);
    const callerSessionId = asText(opts.callerSessionId).trim();
    if (
      bootId !== this.bootId ||
      bootId !== confirmation.bootId ||
      clientId !== confirmation.clientId ||
      callerSessionId !== confirmation.callerSessionId
    ) {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'exec lease identity does not match the host confirmation', {
        recoverable: false,
      });
    }
    if (asText(opts.policyVersion).trim() !== '' && asText(opts.policyVersion).trim() !== this.policyVersion) {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'exec lease policyVersion does not match', {
        recoverable: false,
      });
    }
    let workspaceRoot = confirmation.workspaceRoot;
    if (asText(opts.workspaceRoot).trim() !== '') {
      if (confirmation.workspaceRoot !== '' && policyDenyForMismatch(opts.workspaceRoot, confirmation.workspaceRoot, this.home)) {
        return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'exec lease workspaceRoot does not match the host confirmation', {
          recoverable: false,
        });
      }
      const slugVerdict = this.validateSlugLeaseRoot(opts.workspaceRoot, {
        slug: opts.slug,
        sessionsBase: opts.sessionsBase,
        siblingSlugRoots: opts.siblingSlugRoots,
        home: this.home,
      });
      if (!slugVerdict.ok) return slugVerdict;
      workspaceRoot = slugVerdict.canonicalRoot;
    }
    if (workspaceRoot === '') {
      return policyDeny(POLICY_CODES.WORKSPACE_UNREGISTERED, 'exec lease requires a workspace root', {
        recoverable: true,
      });
    }
    const explicitExpiry = timestampOr(opts.expiresAt, 0);
    const ttlRaw = Number(opts.ttlMs);
    const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.trunc(ttlRaw) : DEFAULT_LEASE_TTL_MS;
    const expiresAt = explicitExpiry > 0 ? explicitExpiry : nowMs + ttlMs;
    if (expiresAt <= nowMs) {
      return policyDeny(POLICY_CODES.LEASE_EXPIRED, 'lease expiry must be in the future', { recoverable: true });
    }

    // 原子消费确认，随后签发租约。
    this.confirmations.delete(confirmationId);
    this.consumedConfirmations.add(confirmationId);
    this.#trimSet(this.consumedConfirmations);

    const leaseId = `lease_${crypto.randomBytes(12).toString('hex')}`;
    const lease = {
      leaseId,
      type: 'exec',
      bootId: this.bootId,
      clientId,
      callerSessionId,
      workspaceRoot,
      slug: path.basename(workspaceRoot),
      scope: POLICY_SCOPES.SESSION_EXEC,
      expiresAt,
      policyVersion: this.policyVersion,
      lifecycle: 'session',
      confirmationId,
      createdAtMs: nowMs,
    };
    this.leases.set(leaseId, lease);
    this.#trimMap(this.leases);
    return { ok: true, lease: { ...lease } };
  }

  /** 吊销任意会话租约。 */
  revokeLease(leaseId) {
    const id = asText(leaseId).trim();
    if (!this.leases.has(id)) return false;
    this.leases.delete(id);
    return true;
  }

  /** 吊销某会话的全部租约（会话结束/撤销）。 */
  revokeLeasesForSession(callerSessionId) {
    const target = asText(callerSessionId).trim();
    if (target === '') return 0;
    let removed = 0;
    for (const [leaseId, lease] of this.leases) {
      if (lease.callerSessionId !== target) continue;
      this.leases.delete(leaseId);
      removed += 1;
    }
    return removed;
  }

  // -- authorization ------------------------------------------------------

  /**
   * 收集某权限域当前的合法根候选（持久根 + 匹配调用方且未过期的会话租约）。
   * @param {string} permission
   * @param {{bootId?: string, clientId?: string, callerSessionId?: string}} caller
   * @param {number} nowMs
   */
  #candidateEntries(permission, caller, nowMs) {
    const entries = [];
    const pushEntry = (entry) => {
      const duplicate = entries.some(
        (item) => pathComparisonKey(item.root) === pathComparisonKey(entry.root) && item.kind === entry.kind,
      );
      if (!duplicate) entries.push(entry);
    };
    const callerBoot = asText(caller.bootId).trim();
    const callerClient = normalizeClientId(caller.clientId);
    const callerSession = asText(caller.callerSessionId).trim();
    const leaseMatchesCaller = (lease) => {
      if (!lease || typeof lease !== 'object') return false;
      // Strict identity: a lease is never shared across boots, clients,
      // sessions, policy versions or past its expiry. Missing caller
      // identity must never downgrade to a client-wide grant.
      if (callerBoot === '' || callerBoot !== this.bootId) return false;
      if (callerClient === '' || callerSession === '') return false;
      if (lease.bootId !== this.bootId) return false;
      if (lease.policyVersion !== this.policyVersion) return false;
      if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= nowMs) return false;
      if (lease.clientId !== callerClient) return false;
      if (lease.callerSessionId !== callerSession) return false;
      return true;
    };
    const leaseEntry = (lease) => ({
      root: lease.workspaceRoot,
      kind: lease.type === 'exec' ? 'exec-lease' : 'read-lease',
      source: 'session-lease',
      depth: pathDepth(lease.workspaceRoot),
      leaseId: lease.leaseId,
    });

    if (permission === 'exec') {
      for (const entry of this._roots.exec) pushEntry({ ...entry, source: entry.source });
      for (const lease of this.leases.values()) {
        if (lease.type === 'exec' && leaseMatchesCaller(lease)) pushEntry(leaseEntry(lease));
      }
      return entries;
    }
    if (permission === 'read') {
      for (const entry of this._roots.readonly) pushEntry({ ...entry });
      // Exec 可按策略派生必要的文件读取权限。
      for (const entry of this._roots.exec) pushEntry({ ...entry, kind: 'exec' });
      for (const lease of this.leases.values()) {
        if (!leaseMatchesCaller(lease)) continue;
        if (lease.type === 'read' || lease.type === 'exec') pushEntry(leaseEntry(lease));
      }
      return entries;
    }
    if (permission === 'dialogue') {
      for (const entry of this._roots.dialogue) pushEntry({ ...entry });
      return entries;
    }
    return entries;
  }

  /**
   * 统一路径授权入口。
   *
   * - permission=dialogue 仅匹配 dialogueRoots；
   * - permission=read 仅匹配 readonlyRoots + execRoots（派生）+ 会话 read/exec 租约；
   * - permission=exec 仅匹配 execRoots + 会话 exec 租约；
   * - cwd 与 workspaceRoot 同时提供时必须一致（cwd 位于 workspaceRoot 内），
   *   且二者自身都必须在允许根内。
   *
   * @param {{
   *   permission?: string,
   *   targetPath?: string,
   *   cwd?: string,
   *   workspaceRoot?: string,
   *   caller?: { bootId?: string, clientId?: string, callerSessionId?: string },
   *   home?: string,
   *   nowMs?: number,
   * }} [input]
   */
  authorizePath(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const permission = normalizePermission(opts.permission);
    if (permission === '') {
      return policyDeny(POLICY_CODES.PERMISSION_DENIED, 'permission must be dialogue, read or exec', {
        recoverable: false,
      });
    }
    const nowMs = resolveNow(opts, this.now);
    const caller = isPlainObject(opts.caller) ? opts.caller : {};
    const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : this.home;

    let cwdInfo = null;
    if (asText(opts.cwd).trim() !== '') {
      const resolved = resolveCanonicalPath(opts.cwd, { home });
      if (!resolved.ok) return { ...resolved, field: 'cwd' };
      cwdInfo = resolved;
    }
    let workspaceInfo = null;
    if (asText(opts.workspaceRoot).trim() !== '') {
      const resolved = resolveCanonicalPath(opts.workspaceRoot, { home });
      if (!resolved.ok) return { ...resolved, field: 'workspaceRoot' };
      workspaceInfo = resolved;
    }
    if (cwdInfo && workspaceInfo) {
      if (!isPathWithinRoot(cwdInfo.canonicalPath, workspaceInfo.canonicalPath)) {
        return policyDeny(
          POLICY_CODES.WORKSPACE_SCOPE_MISMATCH,
          'cwd must be inside the provided workspaceRoot',
          {
            recoverable: true,
            permission,
            cwd: cwdInfo.canonicalPath,
            workspaceRoot: workspaceInfo.canonicalPath,
          },
        );
      }
    }

    const baseDir =
      cwdInfo?.canonicalPath || workspaceInfo?.canonicalPath || asText(opts.baseDir).trim() || undefined;
    const rawTarget = asText(opts.targetPath);
    if (rawTarget.trim() === '') {
      // 允许仅校验 cwd/workspaceRoot 的调用形态。
      if (!cwdInfo && !workspaceInfo) {
        return policyDeny(POLICY_CODES.INVALID_PATH, 'targetPath is required', { recoverable: true });
      }
    }

    const candidates = this.#candidateEntries(permission, caller, nowMs);
    if (candidates.length === 0) {
      return policyDeny(POLICY_CODES.WORKSPACE_UNREGISTERED, `no ${permission} workspace root is registered or leased`, {
        recoverable: true,
        permission,
      });
    }

    if (workspaceInfo) {
      const check = authorizeCanonicalTarget(workspaceInfo, {
        candidates,
        deniedEntries: this._roots.denied,
        permission,
      });
      if (!check.ok) return { ...check, field: 'workspaceRoot' };
    }
    if (cwdInfo) {
      const check = authorizeCanonicalTarget(cwdInfo, {
        candidates,
        deniedEntries: this._roots.denied,
        permission,
      });
      if (!check.ok) return { ...check, field: 'cwd' };
    }
    if (rawTarget.trim() === '') {
      return {
        ok: true,
        permission,
        policyVersion: this.policyVersion,
        cwd: cwdInfo?.canonicalPath || '',
        workspaceRoot: workspaceInfo?.canonicalPath || '',
      };
    }

    const target = resolveCanonicalPath(rawTarget, { baseDir, home });
    if (!target.ok) return target;
    return authorizeCanonicalTarget(target, {
      candidates,
      deniedEntries: this._roots.denied,
      permission,
    });
  }

  /** 显式校验某个租约是否可用于目标路径（供按 leaseId 定位的调用方使用）。 */
  authorizeLease(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const nowMs = resolveNow(opts, this.now);
    const leaseId = asText(opts.leaseId).trim();
    const lease = this.leases.get(leaseId);
    if (!lease) {
      return policyDeny(POLICY_CODES.LEASE_NOT_FOUND, 'session lease is unknown or revoked', { recoverable: true });
    }
    if (lease.bootId !== this.bootId) {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'lease belongs to a previous bridge boot', {
        recoverable: false,
      });
    }
    if (lease.policyVersion !== this.policyVersion) {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'lease policyVersion does not match', {
        recoverable: false,
      });
    }
    if (lease.expiresAt <= nowMs) {
      this.leases.delete(leaseId);
      return policyDeny(POLICY_CODES.LEASE_EXPIRED, 'session lease has expired', { recoverable: true });
    }
    const caller = isPlainObject(opts.caller) ? opts.caller : {};
    const callerClient = normalizeClientId(caller.clientId);
    const callerSession = asText(caller.callerSessionId).trim();
    if (callerClient !== lease.clientId || callerSession !== lease.callerSessionId) {
      return policyDeny(POLICY_CODES.LEASE_IDENTITY_MISMATCH, 'lease belongs to another client or session', {
        recoverable: false,
      });
    }
    const permission = normalizePermission(opts.permission) || (lease.type === 'exec' ? 'exec' : 'read');
    if (lease.type === 'read' && permission !== 'read') {
      return policyDeny(POLICY_CODES.LEASE_SCOPE_DENIED, 'read lease cannot authorize exec access', {
        recoverable: false,
      });
    }
    const target = resolveCanonicalPath(opts.targetPath, { baseDir: asText(opts.baseDir).trim() || undefined, home: this.home });
    if (!target.ok) return target;
    if (!isPathWithinRoot(target.canonicalPath, lease.workspaceRoot)) {
      return policyDeny(POLICY_CODES.PATH_OUTSIDE_WORKSPACE, 'target is outside the session lease scope', {
        recoverable: true,
        permission,
        leaseId,
      });
    }
    return {
      ok: true,
      permission,
      leaseId,
      scope: lease.scope,
      workspaceRoot: lease.workspaceRoot,
      canonicalPath: target.canonicalPath,
      exact: pathComparisonKey(target.canonicalPath) === pathComparisonKey(lease.workspaceRoot),
      policyVersion: this.policyVersion,
    };
  }

  // -- memory hygiene ------------------------------------------------------

  #trimMap(map) {
    while (map.size > MAX_MEMORY_ENTRIES) {
      const firstKey = map.keys().next().value;
      map.delete(firstKey);
    }
  }

  #trimSet(set) {
    while (set.size > MAX_MEMORY_ENTRIES) {
      const first = set.values().next().value;
      set.delete(first);
    }
  }
}

/** @param {unknown} a @param {unknown} b @param {string} home */
function policyDenyForMismatch(a, b, home) {
  const left = resolveCanonicalPath(a, { home });
  const right = resolveCanonicalPath(b, { home });
  if (!left.ok || !right.ok) return true;
  return pathComparisonKey(left.canonicalPath) !== pathComparisonKey(right.canonicalPath);
}

/* ------------------------------------------------------------------ *
 * 5. 存量工作区授权来源审计与安全迁移（P0-09 辅助）
 * ------------------------------------------------------------------ */

/**
 * 将历史来源字段归一化为四类来源。
 * 无来源/隐式/项目 marker/引用授权等一律 fail-closed 归为 legacy-migrated 或 dialogue-only。
 *
 * @param {unknown} record
 * @returns {'host'|'user-explicit'|'legacy-migrated'|'dialogue-only'}
 */
export function classifyWorkspaceGrantSource(record) {
  const entry = isPlainObject(record) ? record : { root: record };
  const rawSource = asText(entry.source).trim().toLowerCase();
  const originText = [
    entry.origin,
    entry.evidence,
    entry.reason,
    entry.kind,
    entry.createdBy,
    entry.provenance,
    entry.registrationSource,
  ]
    .map((value) => asText(value).trim().toLowerCase())
    .filter(Boolean)
    .join(' ');

  if (rawSource === 'codex-trusted' || rawSource === 'host') return 'host';
  if (rawSource === 'user-explicit' || rawSource === 'manual' || rawSource === 'explicit' || rawSource === 'user') {
    return 'user-explicit';
  }
  if (
    rawSource === 'dialogue-only' ||
    rawSource === 'dialogue' ||
    rawSource === 'quote' ||
    rawSource === 'quote-workspace'
  ) {
    return 'dialogue-only';
  }
  if (
    rawSource === 'legacy-migrated' ||
    rawSource === 'legacy' ||
    rawSource === 'implicit' ||
    rawSource === 'marker'
  ) {
    return 'legacy-migrated';
  }
  if (/dialogue|quote|session[_-]?quote/.test(originText)) return 'dialogue-only';
  if (/marker|implicit|ensureworkspace|createsession|legacy|migrat|quote|dialogue/.test(originText)) {
    return 'legacy-migrated';
  }
  if (/^host$|allowedworkspaces|configured|server config/.test(originText)) return 'host';
  if (/user[_-]?explicit|manual|explicit/.test(originText)) return 'user-explicit';
  // 没有可证明来源的历史记录不得直接升级为可信执行根。
  return 'legacy-migrated';
}

/**
 * 审计存量工作区授权记录，输出逐条分类与汇总。
 *
 * @param {unknown[]} records
 */
export function auditWorkspaceGrants(records) {
  const list = Array.isArray(records) ? records : [];
  const items = [];
  const summary = {
    total: 0,
    host: 0,
    userExplicit: 0,
    legacyMigrated: 0,
    dialogueOnly: 0,
    execEligible: 0,
    quarantined: 0,
  };
  for (const record of list) {
    const entry = isPlainObject(record) ? record : { root: record };
    const rootRaw = asText(entry.root ?? entry.workspaceRoot ?? entry.path ?? entry.canonicalRoot).trim();
    if (rootRaw === '') continue;
    const source = classifyWorkspaceGrantSource(entry);
    const execEligible = source === 'host' || source === 'user-explicit';
    const requiresReview = source === 'legacy-migrated';
    const item = {
      root: rootRaw,
      source,
      execEligible,
      readonlyEligible: execEligible,
      dialogueEligible: true,
      requiresReview,
      quarantined: requiresReview,
      reason:
        source === 'legacy-migrated'
          ? 'historical grant without trusted provenance must be reviewed before migration'
          : source === 'dialogue-only'
            ? 'dialogue-only grants never become exec or read roots'
            : `explicit ${source} grant`,
      grantedAt: asText(entry.grantedAt),
    };
    items.push(item);
    summary.total += 1;
    if (source === 'host') summary.host += 1;
    else if (source === 'user-explicit') summary.userExplicit += 1;
    else if (source === 'legacy-migrated') summary.legacyMigrated += 1;
    else if (source === 'dialogue-only') summary.dialogueOnly += 1;
    if (execEligible) summary.execEligible += 1;
    if (requiresReview) summary.quarantined += 1;
  }
  return {
    ok: true,
    policyVersion: POLICY_VERSION,
    items,
    summary,
  };
}

/**
 * 生成安全迁移计划：只把 host / user-explicit 迁移为执行根；
 * dialogue-only 只进入对话根；legacy-migrated 进入隔离待审，绝不自动升级。
 *
 * @param {unknown[]} records
 */
export function planWorkspaceGrantMigration(records) {
  const audit = auditWorkspaceGrants(records);
  /** @type {Array<{root: string, source: string}>} */
  const exec = [];
  /** @type {Array<{root: string, source: string}>} */
  const readonly = [];
  /** @type {Array<{root: string, source: string}>} */
  const dialogue = [];
  /** @type {Array<{root: string, source: string, requiresReview: boolean}>} */
  const quarantined = [];
  const seen = new Set();
  for (const item of audit.items) {
    const key = pathComparisonKey(item.root);
    const dedupeKey = `${item.source}::${key}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (item.source === 'host' || item.source === 'user-explicit') {
      exec.push({ root: item.root, source: item.source });
    } else if (item.source === 'dialogue-only') {
      dialogue.push({ root: item.root, source: 'dialogue-only' });
    } else {
      quarantined.push({ root: item.root, source: 'legacy-migrated', requiresReview: true });
    }
  }
  return {
    ok: true,
    policyVersion: POLICY_VERSION,
    exec,
    readonly,
    dialogue,
    quarantined,
    items: audit.items,
    summary: audit.summary,
  };
}

/**
 * 将迁移计划显式应用到 BridgeStore（若提供）。
 * 隔离项不会被写入执行根，只记录审计事件。
 *
 * @param {any} store
 * @param {ReturnType<typeof planWorkspaceGrantMigration>} plan
 */
export function applyWorkspaceGrantMigration(store, plan) {
  if (!store || typeof store.registerWorkspace !== 'function') {
    return policyDeny(POLICY_CODES.INVALID_PATH, 'a compatible BridgeStore is required to apply migration', {
      recoverable: false,
    });
  }
  const result = {
    ok: true,
    execRegistered: 0,
    readonlyRegistered: 0,
    dialogueRegistered: 0,
    quarantined: 0,
  };
  for (const entry of plan.exec || []) {
    store.registerWorkspace(entry.root, { source: entry.source, scope: 'exec' });
    result.execRegistered += 1;
  }
  for (const entry of plan.readonly || []) {
    const target = typeof store.registerReadonlyRoot === 'function' ? store.registerReadonlyRoot : null;
    if (target) {
      target.call(store, entry.root, { source: entry.source, scope: 'readonly' });
      result.readonlyRegistered += 1;
    }
  }
  for (const entry of plan.dialogue || []) {
    if (typeof store.registerDialogueRoot === 'function') {
      store.registerDialogueRoot(entry.root, { source: 'dialogue-only', scope: 'dialogue' });
    } else {
      store.registerWorkspace(entry.root, { source: 'dialogue-only', scope: 'dialogue' });
    }
    result.dialogueRegistered += 1;
  }
  for (const entry of plan.quarantined || []) {
    if (typeof store.recordAudit === 'function') {
      store.recordAudit({ type: 'workspace_grant_quarantined', root: entry.root, source: 'legacy-migrated' });
    }
    result.quarantined += 1;
  }
  return result;
}

export default {
  WorkspacePolicy,
  POLICY_VERSION,
  POLICY_CODES,
  POLICY_SCOPES,
  PERMISSION_TYPES,
  GRANT_LIFECYCLES,
  WORKSPACE_GRANT_SOURCES,
  policyDeny,
  isRecoverablePolicyCode,
  pathComparisonKey,
  isPathWithinRoot,
  isDevicePath,
  resolveCanonicalPath,
  normalizePolicyRoot,
  matchWorkspaceRoot,
  resolveSessionIdReference,
  classifyWorkspaceGrantSource,
  auditWorkspaceGrants,
  planWorkspaceGrantMigration,
  applyWorkspaceGrantMigration,
};
