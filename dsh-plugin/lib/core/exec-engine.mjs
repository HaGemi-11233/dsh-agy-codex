/**
 * `exec-engine.mjs` — 工作区受限的本机执行引擎（Chunk P1-A）。
 *
 * 融合自 `dsh-codex-bridge/lib/exec-runner.mjs` 与 `dsh-agy-bridge/lib/exec-delegate.mjs`：
 * 取前者的策略前置（工作区/凭据/UNC 判定）与后者对 Windows 输出的处理经验。
 *
 * 零外部依赖；仅 Node.js >= 22 内置模块。本文件不含任何本机绝对路径。
 *
 * 约定：
 *  - 一切拒绝都发生在 `spawn` 之前，返回 `ok: false` + 具体 `code` + `exitCode: null`；
 *  - 子进程环境统一过 `sanitizeHostExecEnv`；
 *  - 输出按字节收集、整体解码（严格 UTF-8 失败后退回 GB18030/GBK），
 *    因此不存在跨 chunk 的多字节字符被拆半的问题；
 *  - 超时/强杀用 `taskkill /PID <pid> /T /F` 收整棵树，并把 Windows
 *    `TerminateProcess` 造成的假退出码 1 归一化为 `exitCode: null`。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertWorkspaceScopedPath,
  isSensitiveCredentialPath,
  isUncPath,
  sanitizeHostExecEnv,
  scanArgsForDeniedPaths,
} from './security-policy.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 50;
const DEFAULT_MAX_OUTPUT_CHARS = 20_000;
const MIN_MAX_OUTPUT_CHARS = 500;
const MAX_MAX_OUTPUT_CHARS = 100_000;

/** 明显破坏性的命令，执行前直接拒绝（不属于路径策略，单独一层）。 */
const DESTRUCTIVE_COMMAND_PATTERNS = Object.freeze([
  /(^|[;&|]\s*)rm\s+-[a-z]*[rf][a-z]*\s+(\/|~|\$HOME)(\s|$)/i,
  /\bmkfs(\.\w+)?\s/i,
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\b(shutdown|reboot)\b/i,
  /\bbcdedit\b/i,
  /\bdel\s+\/[a-z]*[sq][a-z]*\s+[a-z]:\\/i,
]);

/** 需要 shell 解释的元字符。命中才交给 shell，避免路径/引号被重解析。 */
const SHELL_METACHAR_RE = /[&|;<>()$`*?{}[\]~^]/;

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const UTF8_LOSSY = new TextDecoder('utf-8', { fatal: false });
const gbDecoders = new Map();

/* ------------------------------------------------------------------ *
 * 输出解码
 * ------------------------------------------------------------------ */

/**
 * @param {string} encoding
 * @returns {TextDecoder|null}
 */
function getGbDecoder(encoding) {
  if (gbDecoders.has(encoding)) return gbDecoders.get(encoding);
  let decoder = null;
  try {
    decoder = new TextDecoder(encoding, { fatal: false });
  } catch {
    decoder = null;
  }
  gbDecoders.set(encoding, decoder);
  return decoder;
}

/**
 * 字节流因上限被硬截断时，剥掉末尾可能只收到一半的 UTF-8 多字节序列（1~3 字节）。
 *
 * @param {Buffer} buffer
 * @returns {Buffer}
 */
function trimIncompleteUtf8Tail(buffer) {
  const length = buffer.length;
  if (length === 0) return buffer;
  let index = length - 1;
  while (index >= 0 && length - index <= 3 && (buffer[index] & 0xc0) === 0x80) index -= 1;
  if (index < 0 || length - index > 4) return buffer;
  const lead = buffer[index];
  const expected =
    (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return length - index < expected ? buffer.subarray(0, index) : buffer;
}

/**
 * 解码子进程输出：
 *  1) 严格 UTF-8 整块解码；
 *  2) 失败（例如 Windows 中文控制台 CP936/GBK）回退 GB18030，再退 GBK；
 *  3) 都不支持时退回宽容 UTF-8。
 *
 * @param {Buffer|Uint8Array|string|null|undefined} buffer
 * @param {{ byteTruncated?: boolean }} [options]
 * @returns {string}
 */
export function decodeProcessOutput(buffer, options = {}) {
  if (buffer === null || buffer === undefined) return '';
  if (typeof buffer === 'string') return buffer;
  let bytes;
  try {
    bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  } catch {
    return '';
  }
  if (bytes.length === 0) return '';

  const candidate = options && options.byteTruncated === true ? trimIncompleteUtf8Tail(bytes) : bytes;
  try {
    return UTF8_FATAL.decode(candidate);
  } catch {
    /* 非 UTF-8，按中文本地码页处理 */
  }

  for (const encoding of ['gb18030', 'gbk']) {
    const decoder = getGbDecoder(encoding);
    if (decoder === null) continue;
    try {
      return decoder.decode(bytes);
    } catch {
      /* 换下一个候选 */
    }
  }

  return UTF8_LOSSY.decode(bytes);
}

/* ------------------------------------------------------------------ *
 * 进程树回收
 * ------------------------------------------------------------------ */

/**
 * 强杀一棵进程树。
 *
 * 只对调用方显式交进来的 pid 生效 —— 这是本流程自己 spawn 并登记过的进程，
 * 绝不按进程名/窗口标题批量杀。
 *
 * @param {number|{ pid?: number }} pid
 * @returns {{ ok: boolean, method: 'taskkill'|'pgid'|'signal'|'invalid'|'none' }}
 */
export function killProcessTree(pid) {
  const target = typeof pid === 'number' ? pid : pid && typeof pid.pid === 'number' ? pid.pid : NaN;
  if (!Number.isInteger(target) || target <= 0) return { ok: false, method: 'invalid' };

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(target), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      if (typeof killer.unref === 'function') killer.unref();
      return { ok: true, method: 'taskkill' };
    } catch {
      /* 落到下面的直接 kill */
    }
  }

  try {
    process.kill(-target, 'SIGKILL');
    return { ok: true, method: 'pgid' };
  } catch {
    /* 没有进程组，退到单 pid */
  }
  try {
    process.kill(target, 'SIGKILL');
    return { ok: true, method: 'signal' };
  } catch {
    return { ok: false, method: 'none' };
  }
}

/* ------------------------------------------------------------------ *
 * 数值/结构工具
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function clampInt(value, fallback, min, max) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

/** @param {unknown} value */
function normalizeRoots(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return list.filter((root) => typeof root === 'string' && root.trim() !== '').map((root) => root.trim());
}

/** @param {string} directory */
function isExistingDirectory(directory) {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

const WIN_EXECUTABLE_EXTS = new Set(['.exe', '.cmd', '.bat', '.com']);

/** @param {string} target */
function isExistingExecutableFile(target) {
  try {
    if (!fs.statSync(target).isFile()) return false;
  } catch {
    return false;
  }
  if (process.platform === 'win32') {
    if (target.toLowerCase() === process.execPath.toLowerCase()) return true;
    return WIN_EXECUTABLE_EXTS.has(path.extname(target).toLowerCase());
  }
  return true;
}

/** @param {string} p */
function normDir(p) {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** @param {string} targetDir @param {string} rootDir */
function isDirWithin(targetDir, rootDir) {
  if (targetDir === '' || rootDir === '') return false;
  return targetDir === rootDir || targetDir.startsWith(`${rootDir}/`);
}

/**
 * 判断 `fileInput` 是否指向受信任的系统/工具链可执行文件（允许跨盘，如 `C:\Program Files\nodejs\node.exe` 或裸名 `node`）。
 * 绝不放行工作区外的任意脚本文件（`.js`/`.mjs`/`.ps1`/`.py` 等）。
 *
 * @param {string} fileInput
 * @returns {string}
 */
function resolveTrustedSystemExecutable(fileInput) {
  if (typeof fileInput !== 'string' || fileInput.trim() === '') return '';
  const trimmed = fileInput.trim();
  if (isUncPath(trimmed) || isSensitiveCredentialPath(trimmed)) return '';

  const pathEntries = (process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry !== '' && entry !== '.' && !isUncPath(entry) && !isSensitiveCredentialPath(entry));

  // 情况 1：裸命令名（不含路径分隔符与盘符，例如 `node` / `git` / `pwsh`）
  if (!/[\\/:]/.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    if (lower === 'node' || lower === 'node.exe') return process.execPath;
    const exts =
      process.platform === 'win32'
        ? path.extname(trimmed) !== ''
          ? ['']
          : ['.exe', '.cmd', '.bat', '.com']
        : [''];
    for (const dir of pathEntries) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${trimmed}${ext}`);
        if (!isUncPath(candidate) && !isSensitiveCredentialPath(candidate) && isExistingExecutableFile(candidate)) {
          return path.resolve(candidate);
        }
      }
    }
    return '';
  }

  // 情况 2：绝对路径的系统可执行文件
  if (!path.isAbsolute(trimmed)) return '';
  const resolved = path.resolve(trimmed);
  if (isUncPath(resolved) || isSensitiveCredentialPath(resolved)) return '';
  if (!isExistingExecutableFile(resolved)) return '';

  const targetDir = normDir(path.dirname(resolved));
  const execDir = normDir(path.dirname(process.execPath));
  if (targetDir === execDir) return resolved;

  const trustedSubtrees = [];
  if (process.platform === 'win32') {
    for (const envDir of [
      process.env.SystemRoot,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramW6432,
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '',
    ]) {
      if (typeof envDir === 'string' && envDir.trim() !== '') trustedSubtrees.push(normDir(envDir));
    }
  } else {
    trustedSubtrees.push('/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin');
  }
  if (trustedSubtrees.some((root) => isDirWithin(targetDir, root))) return resolved;

  for (const dir of pathEntries) {
    if (normDir(dir) === targetDir) return resolved;
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * spawn 计划
 * ------------------------------------------------------------------ */

/**
 * @param {{ filePath: string, args: string[], interpreter: string }} input
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
function buildFileSpawnPlan({ filePath, args, interpreter }) {
  const lowered = interpreter.toLowerCase();
  if (lowered === 'node' || lowered === 'nodejs') {
    return { command: process.execPath, args: [filePath, ...args], shell: false };
  }
  if (lowered === 'pwsh' || lowered === 'powershell' || lowered === 'ps1') {
    const shellBinary = lowered === 'pwsh' ? 'pwsh' : 'powershell.exe';
    return {
      command: shellBinary,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', filePath, ...args],
      shell: false,
    };
  }
  if (lowered === 'python' || lowered === 'python3' || lowered === 'py') {
    return { command: lowered === 'py' ? 'python' : lowered, args: [filePath, ...args], shell: false };
  }
  if (lowered === 'bash') return { command: 'bash', args: [filePath, ...args], shell: false };
  if (lowered === 'cmd') return { command: 'cmd', args: ['/d', '/s', '/c', filePath, ...args], shell: false };

  if (lowered !== 'auto' && lowered !== '') {
    // 显式解释器原样尊重：缺二进制会以 EXEC_INTERPRETER_MISSING 暴露，不静默换成 node。
    return { command: interpreter, args: [filePath, ...args], shell: false };
  }

  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.mjs' || extension === '.js' || extension === '.cjs') {
    return { command: process.execPath, args: [filePath, ...args], shell: false };
  }
  if (extension === '.ps1') {
    return {
      command: process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', filePath, ...args],
      shell: false,
    };
  }
  if (extension === '.py') return { command: 'python', args: [filePath, ...args], shell: false };
  if (extension === '.cmd' || extension === '.bat') {
    return { command: 'cmd', args: ['/d', '/s', '/c', filePath, ...args], shell: false };
  }
  return { command: filePath, args: [...args], shell: false };
}

/**
 * @param {{ command: string, args: string[] }} input
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
function buildCommandSpawnPlan({ command, args }) {
  // 只有命令串确实需要 shell 解释时才开 shell；`process.execPath` 这类
  // 无元字符、无内空格的绝对路径必须直连 spawn，否则引号与空格会被重解析。
  const needsShell = SHELL_METACHAR_RE.test(command) || (args.length === 0 && /\s/.test(command));
  if (!needsShell) return { command, args: [...args], shell: false };

  const quoted = args.map((argument) => (/\s/.test(argument) ? `"${argument}"` : argument)).join(' ');
  return { command: quoted === '' ? command : `${command} ${quoted}`, args: [], shell: true };
}

/**
 * @param {string} command
 * @returns {string}
 */
function findDestructiveCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return '';
  for (const pattern of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (pattern.test(command)) return `command matches a destructive pattern: ${command.trim().slice(0, 120)}`;
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * 执行引擎
 * ------------------------------------------------------------------ */

/**
 * 工作区受限执行引擎。
 */
export class ExecEngine {
  /**
   * @param {{ allowedWorkspaces?: string[]|string, defaultTimeoutMs?: number }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.allowedWorkspaces = normalizeRoots(opts.allowedWorkspaces);
    this.defaultTimeoutMs = clampInt(opts.defaultTimeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  }

  /**
   * @param {string[]|string} roots
   * @returns {string[]} 归一化后的根列表
   */
  setAllowedWorkspaces(roots) {
    this.allowedWorkspaces = normalizeRoots(roots);
    return this.allowedWorkspaces.slice();
  }

  /**
   * 执行一次受限命令。永不 reject；失败也返回结构化结果。
   *
   * @param {{
   *   file?: string, command?: string, args?: unknown[], cwd?: string, interpreter?: string,
   *   timeoutMs?: number, timeoutSec?: number, maxOutputChars?: number,
   *   allowedWorkspaces?: string[], workspaceRoot?: string, env?: Record<string, string|undefined>,
   *   taskId?: string
   * }} [request]
   * @returns {Promise<object>}
   */
  async exec(request = {}) {
    const startedAtMs = Date.now();
    const req = request && typeof request === 'object' ? request : {};
    const taskId = typeof req.taskId === 'string' ? req.taskId : '';

    /** @param {string} code @param {string} reason @param {Record<string, unknown>} [extra] */
    const fail = (code, reason, extra = {}) => ({
      ok: false,
      code,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      truncated: false,
      reason,
      elapsedMs: Date.now() - startedAtMs,
      taskId,
      ...extra,
    });

    // ---- 根目录：请求级覆盖 > 实例级；都没有则退到请求自己的工作区。 ----
    const requestRoots = normalizeRoots(req.allowedWorkspaces);
    let roots = requestRoots.length > 0 ? requestRoots : this.allowedWorkspaces.slice();
    if (roots.length === 0) {
      const fallbackRoot =
        (typeof req.workspaceRoot === 'string' && req.workspaceRoot.trim()) ||
        (typeof req.cwd === 'string' && req.cwd.trim()) ||
        process.cwd();
      roots = [String(fallbackRoot).trim()];
    }

    const cwdInput =
      typeof req.cwd === 'string' && req.cwd.trim() !== '' ? req.cwd.trim() : roots[0];
    const cwdCheck = assertWorkspaceScopedPath(cwdInput, roots);
    if (!cwdCheck.ok) return fail(cwdCheck.code, cwdCheck.reason);
    const resolvedCwd = cwdCheck.resolvedPath;

    // ---- file：优先按工作区脚本校验；跨盘/工作区外时仅放行受信任的系统可执行文件 ----
    const fileInput = typeof req.file === 'string' ? req.file.trim() : '';
    let resolvedFile = '';
    if (fileInput !== '') {
      if (isUncPath(fileInput)) {
        return fail('UNC_PATH_DENIED', `UNC path is not allowed: ${fileInput}`);
      }
      if (isSensitiveCredentialPath(fileInput, undefined, { baseDir: resolvedCwd })) {
        return fail('CREDENTIAL_PATH_DENIED', 'path touches a protected credential location');
      }
      const isBareName = !/[\\/:]/.test(fileInput);
      const candidate = path.isAbsolute(fileInput) ? fileInput : path.resolve(resolvedCwd, fileInput);
      if (isBareName && !fs.existsSync(candidate)) {
        const sysExe = resolveTrustedSystemExecutable(fileInput);
        if (sysExe !== '') resolvedFile = sysExe;
      }
      if (resolvedFile === '') {
        const fileCheck = assertWorkspaceScopedPath(candidate, roots);
        if (fileCheck.ok) {
          resolvedFile = fileCheck.resolvedPath;
        } else if (fileCheck.code === 'CROSS_DRIVE_DENIED' || fileCheck.code === 'PATH_OUTSIDE_WORKSPACE') {
          const sysExe = resolveTrustedSystemExecutable(fileInput);
          if (sysExe !== '') {
            resolvedFile = sysExe;
          } else {
            return fail(fileCheck.code, fileCheck.reason);
          }
        } else {
          return fail(fileCheck.code, fileCheck.reason);
        }
      }
    }

    const args = Array.isArray(req.args) ? req.args.map((argument) => (typeof argument === 'string' ? argument : String(argument))) : [];
    const command = typeof req.command === 'string' ? req.command.trim() : '';

    // ---- 参数与命令文本的凭据/UNC 扫描（spawn 前，相对路径按 resolvedCwd 而非宿主 process.cwd() 解释） ----
    const argScan = scanArgsForDeniedPaths(args, roots, { baseDir: resolvedCwd });
    if (!argScan.ok) return fail(argScan.code, argScan.reason, { token: argScan.token });
    if (command !== '') {
      const commandScan = scanArgsForDeniedPaths([command], roots, { baseDir: resolvedCwd });
      if (!commandScan.ok) return fail(commandScan.code, commandScan.reason, { token: commandScan.token });
    }

    // ---- 破坏性命令 ----
    const destructive = findDestructiveCommand(command);
    if (destructive !== '') return fail('EXEC_COMMAND_DENIED', destructive);

    // ---- spawn 计划 ----
    let plan;
    if (resolvedFile !== '') {
      const interpreter = typeof req.interpreter === 'string' && req.interpreter.trim() !== '' ? req.interpreter.trim() : 'auto';
      plan = buildFileSpawnPlan({ filePath: resolvedFile, args, interpreter });
    } else if (command !== '') {
      plan = buildCommandSpawnPlan({ command, args });
    } else {
      return fail('EXEC_BAD_REQUEST', 'either `file` or `command` is required');
    }

    if (resolvedFile !== '' && !fs.existsSync(resolvedFile)) {
      return fail('EXEC_BAD_REQUEST', `file does not exist: ${resolvedFile}`);
    }
    if (!isExistingDirectory(resolvedCwd)) {
      return fail('EXEC_SPAWN_ERROR', `cwd does not exist: ${resolvedCwd}`, { spawnErrorCode: 'ENOENT' });
    }

    const timeoutMs = clampInt(
      req.timeoutMs ?? (req.timeoutSec === undefined ? undefined : Number(req.timeoutSec) * 1000),
      this.defaultTimeoutMs,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    const maxOutputChars = clampInt(
      req.maxOutputChars,
      DEFAULT_MAX_OUTPUT_CHARS,
      MIN_MAX_OUTPUT_CHARS,
      MAX_MAX_OUTPUT_CHARS,
    );
    const spawnEnv = sanitizeHostExecEnv(
      req.env && typeof req.env === 'object' ? req.env : process.env,
    );

    return new Promise((resolve) => {
      let settled = false;
      let killRequested = false;
      let truncated = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks = [];
      const stderrChunks = [];
      let timer = null;

      const maxBytesPerStream = maxOutputChars * 4 + 16;
      const elapsedMs = () => Date.now() - startedAtMs;
      const decodeStdout = () => decodeProcessOutput(Buffer.concat(stdoutChunks), { byteTruncated: truncated });
      const decodeStderr = () => decodeProcessOutput(Buffer.concat(stderrChunks), { byteTruncated: truncated });

      /** @param {object} result */
      const settle = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(result);
      };

      /**
       * @param {'stdout'|'stderr'} stream
       * @param {Buffer} chunk
       */
      const collect = (stream, chunk) => {
        const used = stream === 'stdout' ? stdoutBytes : stderrBytes;
        const room = maxBytesPerStream - used;
        if (room <= 0) {
          truncated = true;
          return;
        }
        const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
        if (kept.length < chunk.length) truncated = true;
        if (stream === 'stdout') {
          stdoutChunks.push(kept);
          stdoutBytes += kept.length;
        } else {
          stderrChunks.push(kept);
          stderrBytes += kept.length;
        }
      };

      let child;
      try {
        child = spawn(plan.command, plan.args, {
          cwd: resolvedCwd,
          env: spawnEnv,
          shell: plan.shell,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        const spawnErrorCode = error && typeof error.code === 'string' ? error.code : '';
        settle({
          ok: false,
          code: spawnErrorCode === 'ENOENT' ? 'EXEC_INTERPRETER_MISSING' : 'EXEC_SPAWN_ERROR',
          exitCode: null,
          timedOut: false,
          spawnErrorCode,
          stdout: '',
          stderr: '',
          truncated: false,
          reason: error && error.message ? error.message : String(error),
          elapsedMs: elapsedMs(),
          taskId,
        });
        return;
      }

      if (child.stdout) child.stdout.on('data', (chunk) => collect('stdout', toBuffer(chunk)));
      if (child.stderr) child.stderr.on('data', (chunk) => collect('stderr', toBuffer(chunk)));

      timer = setTimeout(() => {
        killRequested = true;
        killProcessTree(child.pid);
        // Windows 上 TerminateProcess 会让 close 事件报 exitCode 1 —— 那是假退出码。
        // 这里先落定成 exitCode: null，close 之后到达也不会再覆盖。
        settle({
          ok: false,
          code: 'EXEC_TIMEOUT',
          exitCode: null,
          timedOut: true,
          stdout: decodeStdout(),
          stderr: decodeStderr(),
          truncated,
          reason: `process did not finish within ${timeoutMs}ms; process tree was terminated`,
          elapsedMs: elapsedMs(),
          taskId,
        });
      }, timeoutMs);

      child.on('error', (error) => {
        const spawnErrorCode = error && typeof error.code === 'string' ? error.code : '';
        settle({
          ok: false,
          code: spawnErrorCode === 'ENOENT' ? 'EXEC_INTERPRETER_MISSING' : 'EXEC_SPAWN_ERROR',
          exitCode: null,
          timedOut: false,
          spawnErrorCode,
          stdout: decodeStdout(),
          stderr: decodeStderr(),
          truncated,
          reason: error && error.message ? error.message : String(error),
          elapsedMs: elapsedMs(),
          taskId,
        });
      });

      child.on('close', (exitCode, signal) => {
        if (killRequested) {
          // 强杀后的退出码一律作废（Windows 常见假 1）。
          settle({
            ok: false,
            code: 'EXEC_TIMEOUT',
            exitCode: null,
            timedOut: true,
            stdout: decodeStdout(),
            stderr: decodeStderr(),
            truncated,
            reason: `process was terminated after ${timeoutMs}ms`,
            elapsedMs: elapsedMs(),
            taskId,
          });
          return;
        }
        const normalizedExit = typeof exitCode === 'number' ? exitCode : null;
        const ok = normalizedExit === 0;
        settle({
          ok,
          code: ok ? 'OK' : 'EXEC_FAILED',
          exitCode: normalizedExit,
          timedOut: false,
          stdout: decodeStdout(),
          stderr: decodeStderr(),
          truncated,
          reason: '',
          elapsedMs: elapsedMs(),
          taskId,
          ...(typeof signal === 'string' && signal !== '' ? { signal } : {}),
        });
      });
    });
  }
}

/**
 * @param {unknown} chunk
 * @returns {Buffer}
 */
function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  try {
    return Buffer.from(chunk);
  } catch {
    return Buffer.alloc(0);
  }
}

/**
 * 一次性执行（每次调用新建引擎）。
 *
 * @param {Record<string, any>} [options]
 * @returns {Promise<object>}
 */
export async function runScopedExec(options = {}) {
  const config = options && typeof options === 'object' ? options : {};
  const roots = Array.isArray(config.allowedWorkspaces)
    ? config.allowedWorkspaces
    : Array.isArray(config.allowedRoots)
      ? config.allowedRoots
      : [];
  const engine = new ExecEngine({
    allowedWorkspaces: roots,
    defaultTimeoutMs: config.timeoutMs,
  });
  return engine.exec(config);
}
