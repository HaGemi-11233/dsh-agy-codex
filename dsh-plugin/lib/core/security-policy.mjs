/**
 * `security-policy.mjs` — 双厂（Antigravity / Codex）统一的安全边界（Chunk P1-A）。
 *
 * 零外部依赖；仅 Node.js >= 22 内置模块。
 *
 * 三条边界，全部 fail-closed：
 *  1. 环境变量：计费/路由/桥接密钥一律不进入任何子进程（大小写不敏感）。
 *  2. 路径：凭据目录、UNC、跨盘符、工作区外路径全部拒绝。
 *  3. 执行票据：档位 B（`requireServerTicket`）的一次性 HMAC 票据，进程内自持。
 *
 * 本文件不含任何本机绝对路径；所有根目录由调用方在运行时注入。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 * 1. 环境变量剥离
 * ------------------------------------------------------------------ */

/** 硬剥离：双厂计费与本地凭据，任何子进程都不得继承。 */
export const HARD_DENIED_ENV_KEYS = Object.freeze([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AGY_ADC_AUTH',
  'DSH_AGY_LOCAL_KEY',
]);

const HARD_DENIED_ENV_KEY_SET = new Set(HARD_DENIED_ENV_KEYS.map((key) => key.toUpperCase()));

/** 归一化后的敏感键形状：桥接密钥、任意 `*_API_KEY`、`*_AUTH_TOKEN`、双厂私有前缀。 */
const DENIED_ENV_PATTERN = /(?:BRIDGE_SECRET|_API_KEY|_AUTH_TOKEN|^DSH_CODEX_|^DSH_AGY_|^DSH_TRI_)/i;

/** 对等子进程额外剥离一切带 `BRIDGE` 的环境变量。 */
const BRIDGE_ENV_PATTERN = /BRIDGE/i;

/**
 * 剥离计费/路由/桥接密钥，大小写不敏感。
 *
 * @param {Record<string, string|undefined>|undefined} [env]
 * @param {{ stripBridgeVars?: boolean, extraAllowed?: Record<string, string|undefined> }} [options]
 * @returns {Record<string, string>}
 */
export function sanitizeSpawnEnv(env = process.env, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const stripBridgeVars = opts.stripBridgeVars === true;
  const extraAllowed = opts.extraAllowed && typeof opts.extraAllowed === 'object' ? opts.extraAllowed : null;

  // 显式允许的键只能由调用方合并进来，绝不从环境继承（否则等于白名单绕过）。
  const allowedKeys = new Set();
  if (extraAllowed) {
    for (const key of Object.keys(extraAllowed)) allowedKeys.add(key.toUpperCase());
  }

  const source = env && typeof env === 'object' ? env : {};
  const output = {};

  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    const upperKey = key.toUpperCase();
    if (allowedKeys.has(upperKey)) continue;
    if (HARD_DENIED_ENV_KEY_SET.has(upperKey)) continue;
    if (DENIED_ENV_PATTERN.test(key)) continue;
    if (stripBridgeVars && BRIDGE_ENV_PATTERN.test(key)) continue;
    output[key] = String(value);
  }

  if (extraAllowed) {
    for (const key of Object.keys(extraAllowed)) {
      const value = extraAllowed[key];
      if (value === undefined || value === null) continue;
      output[key] = String(value);
    }
  }

  return output;
}

/**
 * 对等子进程（另一厂商/另一个 bridge 进程）：额外剥离一切 `*BRIDGE*`。
 *
 * @param {Record<string, string|undefined>|undefined} [env]
 * @returns {Record<string, string>}
 */
export function sanitizePeerSpawnEnv(env = process.env) {
  return sanitizeSpawnEnv(env, { stripBridgeVars: true });
}

/**
 * Codex 子进程：剥离计费变量，但保留 DSH 自身的桥接路由变量。
 *
 * @param {Record<string, string|undefined>|undefined} [env]
 * @returns {Record<string, string>}
 */
export function sanitizeCodexSpawnEnv(env = process.env) {
  return sanitizeSpawnEnv(env, { stripBridgeVars: false });
}

/**
 * Antigravity 子进程：AGY 在本仓库里是对等厂商，桥接路由变量同样不得泄漏。
 *
 * @param {Record<string, string|undefined>|undefined} [env]
 * @returns {Record<string, string>}
 */
export function sanitizeAgySpawnEnv(env = process.env) {
  return sanitizeSpawnEnv(env, { stripBridgeVars: true });
}

/**
 * 本机 shell 执行：剥离计费与凭据，但保留 PATH/SystemRoot 等宿主必需项。
 *
 * @param {Record<string, string|undefined>|undefined} [env]
 * @param {Record<string, string|undefined>} [extraAllowed]
 * @returns {Record<string, string>}
 */
export function sanitizeHostExecEnv(env = process.env, extraAllowed = undefined) {
  const extras = extraAllowed && typeof extraAllowed === 'object' ? extraAllowed : undefined;
  return sanitizeSpawnEnv(env, { stripBridgeVars: false, ...(extras ? { extraAllowed: extras } : {}) });
}

/* ------------------------------------------------------------------ *
 * 2. 凭据黑名单与工作区边界
 * ------------------------------------------------------------------ */

/** 命中任意路径段即视为凭据目录。 */
const SENSITIVE_SEGMENTS = new Set(['.dsh', '.ssh', '.aws', '.gnupg']);

/** 仅当父段是 `.codex` 时才敏感的凭据文件。 */
const SENSITIVE_CODEX_FILES = new Set(['auth.json', '.sandbox-secrets', 'config.toml', 'credentials.json']);

/**
 * 检测 UNC 路径：`\\\\server\\share`、`//server/share`、`\\\\?\\UNC\\...`。
 * 扩展长度本地路径（`\\\\?\\C:\\...`）放行。
 *
 * @param {unknown} input
 * @returns {boolean}
 */
export function isUncPath(input) {
  if (typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (trimmed === '') return false;
  const normalized = normalizeSlashes(trimmed);

  if (/^\/\/\?\/unc\//i.test(normalized)) return true;
  // 扩展长度本地路径：\\?\C:\repo
  if (/^\/\/\?\/[a-z]:/i.test(normalized)) return false;
  // 设备命名空间（\\.\pipe\...、\\.\C:）未知来源 —— fail closed。
  if (/^\/\/\.\//.test(normalized)) return true;
  // 其余 \\?\ 形式无法证明是本地路径 —— fail closed。
  if (normalized.startsWith('//?/')) return true;
  // \\server\share 与 //server/share
  if (normalized.startsWith('//')) return normalized.length > 2;
  return false;
}

/**
 * 大写盘符；无盘符返回 `''`。
 *
 * @param {unknown} input
 * @returns {string}
 */
export function windowsDriveLetter(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (trimmed === '') return '';
  const normalized = stripExtendedPrefix(normalizeSlashes(trimmed));
  const match = /^([A-Za-z]):(?:\/|$)/.exec(normalized);
  return match ? match[1].toUpperCase() : '';
}

/**
 * `targetPath` 是否落在与 `refRoot` 不同的盘符上（任一侧无盘符则不算越界）。
 *
 * @param {unknown} targetPath
 * @param {unknown} refRoot
 * @returns {boolean}
 */
export function isCrossDrivePath(targetPath, refRoot) {
  const targetDrive = windowsDriveLetter(targetPath);
  const refDrive = windowsDriveLetter(refRoot);
  if (targetDrive === '' || refDrive === '') return false;
  return targetDrive !== refDrive;
}

/**
 * `true` 表示路径触碰受保护的凭据位置（UNC 同样视为受保护）。
 *
 * @param {unknown} targetPath
 * @param {string} [home]
 * @param {{ baseDir?: string }} [options]
 * @returns {boolean}
 */
export function isSensitiveCredentialPath(targetPath, home = os.homedir(), options = {}) {
  if (typeof targetPath !== 'string') return false;
  const trimmed = targetPath.trim();
  if (trimmed === '') return false;
  if (isUncPath(trimmed)) return true;

  const opts = options && typeof options === 'object' ? options : {};
  const baseDir = typeof opts.baseDir === 'string' && opts.baseDir.trim() !== '' ? opts.baseDir.trim() : '';

  const expanded = expandHome(trimmed, typeof home === 'string' && home !== '' ? home : os.homedir());
  const variants = new Set();
  addVariant(variants, expanded);
  addVariant(variants, toPosix(expanded));

  if (path.isAbsolute(expanded) || windowsDriveLetter(expanded) !== '') {
    const resolved = safeResolve(expanded);
    if (resolved !== '') addVariant(variants, resolved);
  } else {
    // 相对路径绝不按宿主 `process.cwd()` 展开（DSH 宿主常驻于 `~/.dsh`，会把 `-e` 误判为凭据路径）。
    addVariant(variants, path.posix.normalize(toPosix(expanded)));
    if (baseDir !== '') {
      const resolvedFromBase = safeResolveFromBase(baseDir, expanded);
      if (resolvedFromBase !== '') addVariant(variants, resolvedFromBase);
    }
  }

  for (const variant of variants) {
    if (matchesSensitiveSegments(variant.toLowerCase())) return true;
  }
  return false;
}

/**
 * 断言 `targetPath` 真实落在 `allowedRoots` 之一内部。
 *
 * 判定顺序（决定了返回的 `code`）：INVALID_PATH → UNC_PATH_DENIED
 * → CREDENTIAL_PATH_DENIED → CROSS_DRIVE_DENIED → PATH_OUTSIDE_WORKSPACE。
 *
 * @param {unknown} targetPath
 * @param {string[]|string} [allowedRoots]
 * @param {{ home?: string }} [options]
 * @returns {{ ok: true, resolvedPath: string, workspaceRoot: string }
 *          | { ok: false, code: string, reason: string }}
 */
/**
 * 规范化真实路径（不存在的叶节点回溯最近真实父目录），使 Windows 8.3 短路径
 * 与 `realpathSync.native` 展开后的工作区根一致对齐。
 *
 * @param {string} resolvedPath
 * @returns {string}
 */
function canonicalizeForScope(resolvedPath) {
  if (resolvedPath === '') return '';
  const realpath = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
  try {
    return realpath(resolvedPath);
  } catch {
    /* 不存在的子路径继续向上回溯最近真实父目录 */
  }
  let current = resolvedPath;
  const tail = [];
  for (let guard = 0; guard < 256; guard += 1) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.push(path.basename(current));
    current = parent;
    try {
      const realAncestor = realpath(current);
      return path.join(realAncestor, ...tail.slice().reverse());
    } catch {
      /* 继续向上回溯 */
    }
  }
  return resolvedPath;
}

export function assertWorkspaceScopedPath(targetPath, allowedRoots = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : os.homedir();
  const deny = (code, reason) => ({ ok: false, code, reason });

  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    return deny('INVALID_PATH', 'target path is empty');
  }

  const expanded = expandHome(targetPath.trim(), home);

  // 先判原始形态：把 UNC 丢给 path.resolve 会被重解释成当前盘下的路径，边界失效。
  if (isUncPath(expanded)) {
    return deny('UNC_PATH_DENIED', `UNC path is not allowed: ${expanded}`);
  }

  const resolvedPath = safeResolve(expanded);
  if (resolvedPath === '') {
    return deny('INVALID_PATH', `target path cannot be resolved: ${expanded}`);
  }
  if (isUncPath(resolvedPath)) {
    return deny('UNC_PATH_DENIED', `UNC path is not allowed: ${resolvedPath}`);
  }

  const canonicalTarget = canonicalizeForScope(resolvedPath);
  if (
    isSensitiveCredentialPath(expanded, home) ||
    isSensitiveCredentialPath(resolvedPath, home) ||
    isSensitiveCredentialPath(canonicalTarget, home)
  ) {
    return deny('CREDENTIAL_PATH_DENIED', 'path touches a protected credential location');
  }

  const roots = normalizeRoots(allowedRoots);
  if (roots.length === 0) {
    return deny('PATH_OUTSIDE_WORKSPACE', 'no allowed workspace roots configured');
  }

  // 跨盘符：目标盘符必须出现在至少一个已允许根上。
  const targetDrive = windowsDriveLetter(expanded) || windowsDriveLetter(canonicalTarget) || windowsDriveLetter(resolvedPath);
  if (targetDrive !== '') {
    const rootDrives = roots.map((root) => windowsDriveLetter(root)).filter((drive) => drive !== '');
    if (rootDrives.length > 0 && !rootDrives.includes(targetDrive)) {
      return deny('CROSS_DRIVE_DENIED', `target drive ${targetDrive}: is on no allowed root drive`);
    }
  }

  for (const root of roots) {
    const resolvedRoot = safeResolve(root);
    if (resolvedRoot === '') continue;
    const canonicalRoot = canonicalizeForScope(resolvedRoot);
    if (!isPathWithin(canonicalTarget, canonicalRoot)) continue;
    return { ok: true, resolvedPath: canonicalTarget, workspaceRoot: canonicalRoot };
  }

  return deny('PATH_OUTSIDE_WORKSPACE', `path is outside every allowed workspace root: ${resolvedPath}`);
}

/**
 * 扫描命令参数，拦截凭据目录与 UNC 引用。
 *
 * 参数里只查黑名单（凭据/UNC），不查「是否在工作区内」——参数常含 URL、
 * 正则与代码片段，按路径前缀比较会把正常命令误杀。
 *
 * @param {unknown[]|string} args
 * @param {string[]|string} [allowedRoots]
 * @param {{ baseDir?: string, home?: string }} [options]
 * @returns {{ ok: true, code: 'OK', checked: number } | { ok: false, code: string, reason: string, token: string }}
 */
export function scanArgsForDeniedPaths(args, allowedRoots = [], options = {}) {
  const list = Array.isArray(args) ? args : typeof args === 'string' ? [args] : [];
  const roots = normalizeRoots(allowedRoots);
  void roots;
  const opts = options && typeof options === 'object' ? options : {};
  const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : os.homedir();

  for (const item of list) {
    if (typeof item !== 'string') continue;
    const token = item.trim();
    if (token === '') continue;

    const parts = [token, ...token.split(/[\s"'`;|&<>()=,\[\]]+/).filter(Boolean)];
    for (const part of parts) {
      if (isUncPath(part)) {
        return { ok: false, code: 'UNC_PATH_DENIED', reason: `argument references a UNC path: ${token}`, token: part };
      }
      if (isSensitiveCredentialPath(part, home, opts)) {
        return {
          ok: false,
          code: 'CREDENTIAL_PATH_DENIED',
          reason: `argument references a protected credential path: ${token}`,
          token: part,
        };
      }
    }
  }

  return { ok: true, code: 'OK', checked: list.length };
}

/* ------------------------------------------------------------------ *
 * 3. Git worktree 检测
 * ------------------------------------------------------------------ */

/**
 * 从 `dirPath` 起向上找 `.git`。
 *
 * 兼容两种形态：普通仓库的 `.git` 目录，以及 worktree / submodule 的
 * `.git` 文件（内容以 `gitdir:` 开头）。
 *
 * @param {unknown} dirPath
 * @returns {{ isGitRepo: boolean, kind: 'dir'|'file'|'none', gitPath: string, worktreeRoot?: string, gitDirTarget?: string }}
 */
export function detectGitWorktree(dirPath) {
  const empty = { isGitRepo: false, kind: 'none', gitPath: '' };
  if (typeof dirPath !== 'string' || dirPath.trim() === '') return empty;

  const start = safeResolve(dirPath.trim());
  if (start === '') return empty;

  let current = start;
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = path.join(current, '.git');
    const stat = safeStat(dotGit);
    if (stat !== null) {
      if (stat.isDirectory()) {
        return { isGitRepo: true, kind: 'dir', gitPath: dotGit, worktreeRoot: current };
      }
      if (stat.isFile()) {
        let content = '';
        try {
          content = fs.readFileSync(dotGit, 'utf8');
        } catch {
          content = '';
        }
        const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(content);
        if (match) {
          const rawTarget = match[1].trim();
          const gitDirTarget = path.isAbsolute(rawTarget)
            ? path.normalize(rawTarget)
            : path.resolve(path.dirname(dotGit), rawTarget);
          return { isGitRepo: true, kind: 'file', gitPath: dotGit, worktreeRoot: current, gitDirTarget };
        }
        // `.git` 文件存在但不含 gitdir: —— 不是 worktree 指针，按非仓库处理。
        return { isGitRepo: false, kind: 'file', gitPath: dotGit, worktreeRoot: current };
      }
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return empty;
}

/* ------------------------------------------------------------------ *
 * 4. 档位 B：一次性 HMAC 执行票据
 * ------------------------------------------------------------------ */

const TICKET_PREFIX = 't1';
const TICKET_DEFAULT_TTL_MS = 60_000;
const TICKET_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const TICKET_PRUNE_THRESHOLD = 256;
const TICKET_DENY_CODE = 'EXEC_TICKET_REQUIRED';

/**
 * 进程内自持的一次性执行票据（0 数据库依赖）。
 *
 * 票据是自描述的：`t1.<b64url bootId>.<b64url nonce>.<expiresAtMs>.<b64url scope>.<hmac>`，
 * 验签覆盖 `${bootId}.${nonce}.${expiresAtMs}.${scope}`。重启后 `bootId` 与
 * `secret` 都会变，旧票据自然失效。
 */
export class ExecTicketManager {
  /**
   * @param {{ bootId?: string, secret?: string }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.bootId =
      typeof opts.bootId === 'string' && opts.bootId.trim() !== '' ? opts.bootId.trim() : crypto.randomUUID();
    this.secret =
      typeof opts.secret === 'string' && opts.secret !== '' ? opts.secret : crypto.randomBytes(32).toString('hex');
    /** @type {Map<string, number>} nonce -> expiresAtMs */
    this._consumed = new Map();
  }

  /**
   * 签发一张一次性票据。
   *
   * @param {{ scope?: string, ttlMs?: number, nonce?: string }} [options]
   * @returns {{ ticket: string, nonce: string, expiresAtMs: number, bootId: string }}
   */
  issueTicket(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const scope = typeof opts.scope === 'string' && opts.scope.trim() !== '' ? opts.scope.trim() : 'exec';
    const nonce = typeof opts.nonce === 'string' && opts.nonce.trim() !== '' ? opts.nonce.trim() : crypto.randomBytes(16).toString('hex');
    const ttlRaw = Number(opts.ttlMs);
    const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(TICKET_MAX_TTL_MS, Math.trunc(ttlRaw)) : TICKET_DEFAULT_TTL_MS;
    const expiresAtMs = Date.now() + ttlMs;

    const payload = `${this.bootId}.${nonce}.${expiresAtMs}.${scope}`;
    const signature = this._sign(payload);
    const ticket = [
      TICKET_PREFIX,
      encodeSegment(this.bootId),
      encodeSegment(nonce),
      String(expiresAtMs),
      encodeSegment(scope),
      signature,
    ].join('.');

    this._prune(Date.now());
    return { ticket, nonce, expiresAtMs, bootId: this.bootId };
  }

  /**
   * 验签 + 绑定 bootId + 校验过期 + 一次性消费。
   * 任何一步失败都返回同一个 code，调用方不需要区分拒绝原因。
   *
   * @param {unknown} ticket
   * @param {{ scope?: string, nowMs?: number }} [options]
   * @returns {{ ok: true, nonce: string } | { ok: false, code: 'EXEC_TICKET_REQUIRED', reason: string }}
   */
  verifyAndConsume(ticket, options = {}) {
    const deny = (reason) => ({ ok: false, code: TICKET_DENY_CODE, reason });
    const opts = options && typeof options === 'object' ? options : {};
    const scope = typeof opts.scope === 'string' && opts.scope.trim() !== '' ? opts.scope.trim() : 'exec';
    const nowRaw = Number(opts.nowMs);
    const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();

    if (typeof ticket !== 'string' || ticket.trim() === '') return deny('exec ticket is required');
    const parts = ticket.trim().split('.');
    if (parts.length !== 6 || parts[0] !== TICKET_PREFIX) return deny('malformed exec ticket');

    const bootId = decodeSegment(parts[1]);
    const nonce = decodeSegment(parts[2]);
    const scopeValue = decodeSegment(parts[4]);
    const expiresAtMs = Number(parts[3]);
    if (bootId === '' || nonce === '' || scopeValue === '' || !Number.isFinite(expiresAtMs)) {
      return deny('malformed exec ticket');
    }

    if (bootId !== this.bootId) return deny('exec ticket was issued for another boot');
    if (scopeValue !== scope) return deny('exec ticket scope mismatch');

    const payload = `${bootId}.${nonce}.${expiresAtMs}.${scopeValue}`;
    if (!this._signatureMatches(payload, parts[5])) return deny('exec ticket signature mismatch');

    if (nowMs > expiresAtMs) return deny('exec ticket has expired');

    this._prune(nowMs);
    if (this._consumed.has(nonce)) return deny('exec ticket was already consumed');

    this._consumed.set(nonce, expiresAtMs);
    return { ok: true, nonce };
  }

  /** @param {string} payload */
  _sign(payload) {
    return crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
  }

  /**
   * @param {string} payload
   * @param {unknown} provided
   * @returns {boolean}
   */
  _signatureMatches(payload, provided) {
    if (typeof provided !== 'string' || provided === '') return false;
    const expected = Buffer.from(this._sign(payload), 'utf8');
    const actual = Buffer.from(provided, 'utf8');
    if (expected.length !== actual.length) return false;
    try {
      return crypto.timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }

  /** @param {number} nowMs */
  _prune(nowMs) {
    if (this._consumed.size < TICKET_PRUNE_THRESHOLD) return;
    for (const [nonce, expiresAtMs] of this._consumed) {
      if (expiresAtMs < nowMs) this._consumed.delete(nonce);
    }
  }
}

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

/** @param {string} value */
function encodeSegment(value) {
  return Buffer.from(String(value), 'utf8').toString('base64url');
}

/** @param {unknown} value */
function decodeSegment(value) {
  if (typeof value !== 'string' || value === '') return '';
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8');
    // base64url 解码不抛错，用「再编码一致」判断是否被篡改过。
    return Buffer.from(decoded, 'utf8').toString('base64url') === value ? decoded : '';
  } catch {
    return '';
  }
}

/** @param {unknown} value */
function safeResolve(value) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  try {
    return path.resolve(value.trim());
  } catch {
    return '';
  }
}

/** @param {string} baseDir @param {string} relativePath */
function safeResolveFromBase(baseDir, relativePath) {
  try {
    return path.resolve(baseDir, relativePath);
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

/** @param {unknown} allowedRoots */
function normalizeRoots(allowedRoots) {
  const list = Array.isArray(allowedRoots)
    ? allowedRoots
    : typeof allowedRoots === 'string'
      ? [allowedRoots]
      : [];
  return list.filter((root) => typeof root === 'string' && root.trim() !== '').map((root) => root.trim());
}

/**
 * 大小写不敏感（Windows 语义）+ 分隔符边界的包含判断。
 *
 * @param {string} targetPath 绝对路径
 * @param {string} rootPath 绝对路径
 */
function isPathWithin(targetPath, rootPath) {
  const target = canonicalForCompare(targetPath);
  const root = canonicalForCompare(rootPath);
  if (target === '' || root === '') return false;

  const caseInsensitive =
    process.platform === 'win32' || windowsDriveLetter(target) !== '' || windowsDriveLetter(root) !== '';
  const haystack = caseInsensitive ? target.toLowerCase() : target;
  const needle = caseInsensitive ? root.toLowerCase() : root;

  if (haystack === needle) return true;
  if (needle === '/') return haystack.startsWith('/');
  return haystack.startsWith(needle.endsWith('/') ? needle : `${needle}/`);
}

/**
 * 归一化用于比较的路径：posix 分隔符、去扩展前缀、去重复/尾部分隔符，
 * 并按 Windows 语义剥掉每段的尾部点与空格（否则 `${root}/.` 之类可绕过）。
 *
 * @param {string} input
 */
function canonicalForCompare(input) {
  if (typeof input !== 'string' || input.trim() === '') return '';
  let normalized = stripExtendedPrefix(normalizeSlashes(input.trim()));
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '');
  const segments = normalized.split('/').map((segment) => {
    if (segment === '' || segment === '.' || segment === '..') return segment;
    return segment.replace(/[. ]+$/, '');
  });
  return segments.join('/');
}

/** @param {Set<string>} variants @param {string} candidate */
function addVariant(variants, candidate) {
  const canonical = canonicalForCompare(candidate);
  if (canonical !== '') variants.add(canonical);
}

/**
 * @param {string} lowerPath 已归一化并小写的路径
 */
function matchesSensitiveSegments(lowerPath) {
  const segments = lowerPath.split('/').filter((segment) => segment !== '');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (SENSITIVE_SEGMENTS.has(segment)) return true;
    if (segment !== '.codex') continue;
    const next = segments[index + 1];
    if (next !== undefined && SENSITIVE_CODEX_FILES.has(next)) return true;
  }
  return false;
}

/**
 * @param {string} input
 * @param {string} home
 */
function expandHome(input, home) {
  if (typeof home !== 'string' || home === '') return input;
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return `${home}/${input.slice(2)}`;
  return input;
}

/** @param {string} input */
function toPosix(input) {
  return String(input).replace(/\\/g, '/');
}

/** @param {string} input posix 形态 */
function stripExtendedPrefix(input) {
  return /^\/\/[?.]\//.test(input) ? input.slice(4) : input;
}

/**
 * 折叠重复分隔符，但保留有意义的前导 `//`（UNC 与 `\\?\` 设备前缀）。
 * 直接折叠会把 `\\\\server\\share` 变成人畜无害的 `/server/share`，静默废掉 UNC 判定。
 *
 * @param {string} input
 */
function normalizeSlashes(input) {
  const original = String(input).replace(/\\/g, '/');
  const hasLeadingDoubleSlash = original.startsWith('//');
  const collapsed = original.replace(/\/{2,}/g, '/');
  return hasLeadingDoubleSlash ? `/${collapsed}` : collapsed;
}
