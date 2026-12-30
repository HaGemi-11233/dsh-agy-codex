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
import { scanInlineSource } from './inline-source-scan.mjs';
import { getSharedRuntime, isTerminalStatus, resolveJobsRoot } from './job-runtime.mjs';
import { WorkspacePolicy } from './workspace-policy.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 50;
const DEFAULT_MAX_OUTPUT_CHARS = 20_000;
const MIN_MAX_OUTPUT_CHARS = 500;
const MAX_MAX_OUTPUT_CHARS = 100_000;
/** Async exec: log file capture cap (bytes) and default/max job wait budgets. */
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_EXEC_JOB_WAIT_MS = 600_000;
const DEFAULT_EXEC_JOB_WAIT_MS = 120_000;
const EXEC_JOB_LOG_FILE = 'exec.log';
const EXEC_JOB_RESULT_FILE = 'exec-result.json';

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
 * node 内联源码（-e / --eval）识别
 * ------------------------------------------------------------------ */

/** node CLI 中后接一段内联 JS 源码的选项。 */
const NODE_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

/** node CLI 中「选项本身需要吃掉下一个参数」的选项（值不是脚本路径）。 */
const NODE_OPTION_VALUE_FLAGS = new Set([
  '-C',
  '-r',
  '--conditions',
  '--diagnostic-dir',
  '--env-file',
  '--experimental-loader',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--loader',
  '--max-old-space-size',
  '--max-semi-space-size',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-filename',
  '--require',
  '--stack-size',
  '--title',
  '--trace-event-categories',
  '--trace-event-file-pattern',
]);

/**
 * @param {unknown} token
 * @returns {boolean}
 */
function isNodeExecutableToken(token) {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  if (trimmed === '') return false;
  if (trimmed.toLowerCase() === String(process.execPath).toLowerCase()) return true;
  const base = path.basename(trimmed).toLowerCase();
  return base === 'node' || base === 'node.exe' || base === 'nodejs' || base === 'nodejs.exe';
}

/**
 * 只识别第一个脚本路径之前的 `-e/--eval`（以及 `-p/--print`）内联代码。
 * 一旦遇到首个非选项参数（脚本路径）或 `--`，后续 `-e` 都只是脚本参数，
 * 不再视为 node 内联代码。
 *
 * @param {string[]} argv
 * @returns {{ index: number, source: string, whole: boolean }[] | null}
 */
function findNodeInlineEvalArgv(argv) {
  if (!Array.isArray(argv)) return null;
  const inline = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = typeof argv[index] === 'string' ? argv[index] : '';
    if (arg === '--') break;
    if (!arg.startsWith('-')) break; // 首个非选项 = 脚本路径，选项解析结束
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      const next = argv[index + 1];
      if (typeof next !== 'string') return inline.length > 0 ? inline : null;
      inline.push({ index: index + 1, source: next, whole: false });
      index += 1;
      continue;
    }
    if (arg.startsWith('--eval=') || arg.startsWith('--print=')) {
      const eq = arg.indexOf('=');
      inline.push({ index, source: arg.slice(eq + 1), whole: true });
      continue;
    }
    if (arg.startsWith('-e=') || arg.startsWith('-p=')) {
      inline.push({ index, source: arg.slice(3), whole: true });
      continue;
    }
    if (NODE_OPTION_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    // 其余以 `-` 开头的选项按布尔开关处理（未知选项若带值会退化成
    // 首个非选项 → 停止识别 → 维持原有严格扫描，属于 fail-closed）。
  }
  return inline.length > 0 ? inline : null;
}

/**
 * 极简 shell 分词：仅在不存在歧义（未加引号的 shell 元字符 / `$` / 反引号展开 /
 * 未闭合引号）时返回 token；否则返回 null，调用方维持原严格扫描。
 *
 * @param {string} command
 * @returns {{ value: string, start: number, end: number }[] | null}
 */
function splitSimpleShellCommand(command) {
  if (typeof command !== 'string') return null;
  const tokens = [];
  const length = command.length;
  let index = 0;
  while (index < length) {
    while (index < length && /\s/.test(command[index])) {
      if (command[index] === '\n' || command[index] === '\r') return null;
      index += 1;
    }
    if (index >= length) break;
    const start = index;
    let value = '';
    let quote = '';
    while (index < length) {
      const ch = command[index];
      if (quote === "'") {
        if (ch === "'") {
          quote = '';
          index += 1;
          continue;
        }
        if (ch === '\n' || ch === '\r') return null;
        value += ch;
        index += 1;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') {
          quote = '';
          index += 1;
          continue;
        }
        if (ch === '\n' || ch === '\r') return null;
        if (ch === '$' || ch === '`') return null;
        if (ch === '\\') {
          const escaped = command[index + 1];
          if (escaped === undefined) return null;
          if (escaped === '\n' || escaped === '\r') {
            index += 2;
            continue;
          }
          if (escaped === '"' || escaped === '\\' || escaped === '$' || escaped === '`') {
            value += escaped;
            index += 2;
            continue;
          }
          value += `\\${escaped}`;
          index += 2;
          continue;
        }
        value += ch;
        index += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        index += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (';&|<>(){}[]*?~^`$'.includes(ch)) return null;
      if (ch === '\\') {
        const escaped = command[index + 1];
        if (escaped === undefined || escaped === '\n' || escaped === '\r') return null;
        value += escaped;
        index += 2;
        continue;
      }
      value += ch;
      index += 1;
    }
    if (quote !== '') return null;
    tokens.push({ value, start, end: index });
  }
  return tokens.length > 0 ? tokens : null;
}

/**
 * 检测本次 exec 是否通过 node 执行内联源码，并返回：
 *  - `inline`：需要用 inline-source-scan.mjs 扫描的内联源码片段；
 *  - `skipArgIndexes`：args[] 中已被内联扫描覆盖、不再做文件系统严格扫描的下标；
 *  - `commandForScan`：command 文本中内联代码区间被替换为空格后的文本。
 *
 * 非 node 脚本或普通参数返回 null，调用方维持原有严格扫描。
 *
 * @param {{ resolvedFile: string, command: string, interpreter: string, args: string[] }} input
 * @returns {{ inline: { source: string }[], skipArgIndexes: Set<number>, commandForScan: string } | null}
 */
function detectNodeInlineEval({ resolvedFile, command, interpreter, args }) {
  const lowered = typeof interpreter === 'string' ? interpreter.trim().toLowerCase() : '';
  /** @type {{ source: string }[]} */
  const inline = [];
  const skipArgIndexes = new Set();
  let commandForScan = command;

  if (resolvedFile !== '') {
    if (lowered === 'node' || lowered === 'nodejs') {
      // spawn 计划为 node <resolvedFile> <args...>：resolvedFile 是脚本路径，
      // 首个位置参数之前才有 node 选项；若识别到内联代码，映射回 args 下标。
      const argv = [resolvedFile, ...args];
      const hints = findNodeInlineEvalArgv(argv);
      if (!hints) return null;
      for (const hint of hints) {
        const argIndex = hint.index - 1;
        if (argIndex < 0 || argIndex >= args.length) continue;
        inline.push({ source: hint.source });
        skipArgIndexes.add(argIndex);
      }
      return inline.length > 0 ? { inline, skipArgIndexes, commandForScan } : null;
    }
    if (!isNodeExecutableToken(resolvedFile)) return null;
    const hints = findNodeInlineEvalArgv(args);
    if (!hints) return null;
    for (const hint of hints) {
      inline.push({ source: hint.source });
      skipArgIndexes.add(hint.index);
    }
    return inline.length > 0 ? { inline, skipArgIndexes, commandForScan } : null;
  }

  if (command === '') return null;
  // command 整体就是一个 node 可执行文件（含带空格/括号的绝对路径）时，
  // 内联代码只可能来自 args[]。
  if (isNodeExecutableToken(command)) {
    const hints = findNodeInlineEvalArgv(args);
    if (!hints) return null;
    for (const hint of hints) {
      inline.push({ source: hint.source });
      skipArgIndexes.add(hint.index);
    }
    return inline.length > 0 ? { inline, skipArgIndexes, commandForScan } : null;
  }
  const needsShell = SHELL_METACHAR_RE.test(command) || (args.length === 0 && /\s/.test(command));
  if (!needsShell) return null;
  const tokens = splitSimpleShellCommand(command);
  if (!tokens || !isNodeExecutableToken(tokens[0].value)) return null;
  const commandArgv = tokens.slice(1).map((token) => token.value);
  const argv = [...commandArgv, ...args];
  const hints = findNodeInlineEvalArgv(argv);
  if (!hints) return null;

  const scrubRanges = [];
  for (const hint of hints) {
    if (hint.index < commandArgv.length) {
      const token = tokens[hint.index + 1];
      inline.push({ source: hint.source });
      scrubRanges.push([token.start, token.end]);
      continue;
    }
    const argIndex = hint.index - commandArgv.length;
    if (argIndex < 0 || argIndex >= args.length) continue;
    inline.push({ source: hint.source });
    skipArgIndexes.add(argIndex);
  }
  if (inline.length === 0) return null;
  if (scrubRanges.length > 0) {
    const chars = command.split('');
    for (const [start, end] of scrubRanges) {
      for (let i = start; i < end; i += 1) chars[i] = ' ';
    }
    commandForScan = chars.join('');
  }
  return { inline, skipArgIndexes, commandForScan };
}

/* ------------------------------------------------------------------ *
 * 异步 exec 落盘小工具
 * ------------------------------------------------------------------ */

let execTempCounter = 0;

/** 同目录 `.tmp` + rename 的原子文本写（对齐 job-runtime 的落盘语义）。 */
function atomicWriteTextSync(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  execTempCounter = (execTempCounter + 1) % 1_000_000;
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid.toString(36)}${execTempCounter.toString(36)}.tmp`,
  );
  fs.writeFileSync(tempPath, content, 'utf8');
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* 临时文件已不存在 */
    }
    throw error;
  }
}

function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function fileSizeSafe(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return null;
  }
}

/** 默认只回传的失败摘要：reason + 输出尾部最多 600 字符，总长封顶 1500。 */
function summarizeExecFailure(result) {
  if (!result || result.ok === true) return '';
  const parts = [];
  const reason = typeof result.reason === 'string' ? result.reason.trim() : '';
  if (reason !== '') parts.push(reason);
  const tail = (text, limit) => {
    const trimmed = String(text ?? '').trim();
    if (trimmed === '') return '';
    return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
  };
  const stderrTail = tail(result.stderr, 600);
  const stdoutTail = tail(result.stdout, 600);
  if (stderrTail !== '') parts.push(`stderr: ${stderrTail}`);
  else if (stdoutTail !== '') parts.push(`stdout: ${stdoutTail}`);
  let summary = parts.join(' | ');
  if (summary === '' && typeof result.exitCode === 'number') summary = `exit code ${result.exitCode}`;
  return summary.length > 1500 ? summary.slice(0, 1500) : summary;
}

/* ------------------------------------------------------------------ *
 * 执行引擎
 * ------------------------------------------------------------------ */

/**
 * 工作区受限执行引擎。
 */
export class ExecEngine {
  /**
   * @param {{ allowedWorkspaces?: string[]|string, defaultTimeoutMs?: number,
   *   jobsRoot?: string, jobRuntime?: object }} [options]
   *   `jobRuntime` 由宿主调用方注入时直接复用同一实例（共享事件表/幂等索引），
   *   绝不各自 `new JobRuntime()` 造成 `_events.json` 双内存副本互相覆盖。
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.allowedWorkspaces = normalizeRoots(opts.allowedWorkspaces);
    this.policy = new WorkspacePolicy({ execRoots: this.allowedWorkspaces });
    this.defaultTimeoutMs = clampInt(opts.defaultTimeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    this.jobsRoot = resolveJobsRoot(opts.jobsRoot);
    this.jobRuntime =
      opts.jobRuntime && typeof opts.jobRuntime === 'object' && typeof opts.jobRuntime.submitJob === 'function'
        ? opts.jobRuntime
        : null;
  }

  _runtime() {
    if (this.jobRuntime) return this.jobRuntime;
    this.jobRuntime = getSharedRuntime({ jobsRoot: this.jobsRoot });
    return this.jobRuntime;
  }

  _resolveRoots(_req) {
    return this.policy.listExecRoots();
  }

  /**
   * 统一授权：只能使用实例级显式登记的 exec 根；请求自带的 cwd /
   * workspaceRoot / allowedWorkspaces 一律不能自我授权。
   *
   * @param {Record<string, any>} req
   * @returns {object}
   */
  _authorizeExecRequest(req) {
    const roots = this.policy.listExecRoots();
    if (roots.length === 0) {
      const reason = 'no exec workspace root is registered';
      return { ok: false, code: 'WORKSPACE_UNREGISTERED', reason, error: reason, httpStatus: 403, recoverable: true };
    }
    const requestedWorkspaceRoot =
      typeof req.workspaceRoot === 'string' && req.workspaceRoot.trim() !== '' ? req.workspaceRoot.trim() : '';
    const requestedCwd =
      typeof req.cwd === 'string' && req.cwd.trim() !== ''
        ? req.cwd.trim()
        : requestedWorkspaceRoot !== ''
          ? requestedWorkspaceRoot
          : roots[0];
    if (requestedCwd === '') {
      const reason = 'cwd or workspaceRoot is required';
      return { ok: false, code: 'WORKSPACE_REQUIRED', reason, error: reason, httpStatus: 403, recoverable: true };
    }
    const decision = this.policy.authorizePath({
      permission: 'exec',
      targetPath: requestedCwd,
      cwd: requestedCwd,
      ...(requestedWorkspaceRoot !== '' ? { workspaceRoot: requestedWorkspaceRoot } : {}),
    });
    if (decision.ok) {
      return {
        ok: true,
        cwd: decision.canonicalPath,
        workspaceRoot: decision.workspaceRoot,
        roots,
      };
    }
    let code = decision.code;
    if (code === 'WORKSPACE_SCOPE_MISMATCH') code = 'PATH_OUTSIDE_WORKSPACE';
    const reason = decision.error || decision.reason || code;
    return {
      ok: false,
      code,
      reason,
      error: reason,
      httpStatus: decision.httpStatus || 403,
      recoverable: decision.recoverable === true,
      field: decision.field,
    };
  }

  /**
   * @param {string[]|string} roots
   * @returns {string[]} 归一化后的根列表
   */
  setAllowedWorkspaces(roots) {
    this.allowedWorkspaces = normalizeRoots(roots);
    this.policy = new WorkspacePolicy({ execRoots: this.allowedWorkspaces });
    return this.policy.listExecRoots();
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
    const reqInput = request && typeof request === 'object' ? request : {};
    // 异步执行与结果领取复用同一入口，同步路径保持不变。
    if (typeof reqInput.jobId === 'string' && reqInput.jobId.trim() !== '') {
      return this.getExecJob(reqInput.jobId, {
        waitTimeoutMs: reqInput.waitTimeoutMs,
        action: reqInput.action,
      });
    }
    if (reqInput.async === true) {
      return this.submitExecAsync(reqInput);
    }
    const startedAtMs = Date.now();
    const req = reqInput;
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

    // ---- 统一 WorkspacePolicy：未授权时绝不回退到请求 cwd / process.cwd() ----
    const auth = this._authorizeExecRequest(req);
    if (!auth.ok) {
      const denied = fail(auth.code, auth.reason, {
        httpStatus: auth.httpStatus,
        recoverable: auth.recoverable,
      });
      if (auth.field) denied.field = auth.field;
      return denied;
    }
    const roots = auth.roots;
    const resolvedCwd = auth.cwd;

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
    const interpreter =
      typeof req.interpreter === 'string' && req.interpreter.trim() !== '' ? req.interpreter.trim() : 'auto';

    // ---- node 内联源码（-e / --eval）与文件系统参数扫描解耦 ----
    // 内联 JS 源码（如 .replace(/\r\n/g, '\n') 中的正则字面量）走词法状态机扫描；
    // args[] 中其余参数以及非 node 脚本/普通参数继续走原有严格路径扫描。
    let strictArgs = args;
    let commandForScan = command;
    const nodeInline = detectNodeInlineEval({ resolvedFile, command, interpreter, args });
    if (nodeInline) {
      for (const entry of nodeInline.inline) {
        const inlineScan = scanInlineSource(entry.source, { baseDir: resolvedCwd });
        if (!inlineScan.ok) {
          return fail(
            inlineScan.code,
            inlineScan.reason,
            inlineScan.token ? { token: inlineScan.token } : {},
          );
        }
      }
      if (nodeInline.skipArgIndexes.size > 0) {
        strictArgs = args.filter((_, index) => !nodeInline.skipArgIndexes.has(index));
      }
      commandForScan = nodeInline.commandForScan;
    }

    // ---- 参数与命令文本的凭据/UNC 扫描（spawn 前，相对路径按 resolvedCwd 而非宿主 process.cwd() 解释） ----
    const argScan = scanArgsForDeniedPaths(strictArgs, roots, { baseDir: resolvedCwd });
    if (!argScan.ok) return fail(argScan.code, argScan.reason, { token: argScan.token });
    if (command !== '') {
      const commandScan = scanArgsForDeniedPaths([commandForScan], roots, { baseDir: resolvedCwd });
      if (!commandScan.ok) return fail(commandScan.code, commandScan.reason, { token: commandScan.token });
    }

    // ---- 破坏性命令 ----
    const destructive = findDestructiveCommand(command);
    if (destructive !== '') return fail('EXEC_COMMAND_DENIED', destructive);

    // ---- spawn 计划 ----
    let plan;
    if (resolvedFile !== '') {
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

    const logFilePath = typeof req.logFilePath === 'string' && req.logFilePath.trim() !== '' ? req.logFilePath : '';
    const abortSignal = req.signal && typeof req.signal.addEventListener === 'function' ? req.signal : null;

    return new Promise((resolve) => {
      let settled = false;
      let killRequested = false;
      let truncated = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks = [];
      const stderrChunks = [];
      let timer = null;
      let logFd = null;
      let logBytes = 0;
      let logTruncated = false;
      let lastLoggedStream = '';
      let onAbort = null;

      const maxBytesPerStream = maxOutputChars * 4 + 16;
      const elapsedMs = () => Date.now() - startedAtMs;
      const decodeStdout = () => decodeProcessOutput(Buffer.concat(stdoutChunks), { byteTruncated: truncated });
      const decodeStderr = () => decodeProcessOutput(Buffer.concat(stderrChunks), { byteTruncated: truncated });

      const openLog = () => {
        if (logFilePath === '' || logFd !== null) return;
        try {
          fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
          logFd = fs.openSync(logFilePath, 'w');
        } catch {
          logFd = null;
        }
      };

      const writeLogChunk = (stream, chunk) => {
        if (logFd === null || chunk.length === 0) return;
        try {
          if (stream !== lastLoggedStream) {
            const marker = Buffer.from(
              lastLoggedStream === '' ? `--- ${stream} ---\n` : `\n--- ${stream} ---\n`,
              'utf8',
            );
            const markerRoom = MAX_LOG_BYTES - logBytes;
            if (markerRoom <= 0) {
              logTruncated = true;
              return;
            }
            const keptMarker = marker.length > markerRoom ? marker.subarray(0, markerRoom) : marker;
            fs.writeSync(logFd, keptMarker);
            logBytes += keptMarker.length;
            if (keptMarker.length < marker.length) {
              logTruncated = true;
              return;
            }
            lastLoggedStream = stream;
          }
          const room = MAX_LOG_BYTES - logBytes;
          if (room <= 0) {
            logTruncated = true;
            return;
          }
          const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
          fs.writeSync(logFd, kept);
          logBytes += kept.length;
          if (kept.length < chunk.length) logTruncated = true;
        } catch {
          /* 日志失败不得影响执行结果 */
        }
      };

      const closeLog = () => {
        if (logFd !== null) {
          try {
            fs.closeSync(logFd);
          } catch {
            /* ignore close failure */
          }
          logFd = null;
        }
      };

      /** @param {object} result */
      const settle = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (abortSignal && onAbort) {
          try {
            abortSignal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
          onAbort = null;
        }
        closeLog();
        resolve(
          logFilePath === ''
            ? result
            : { ...result, logPath: logFilePath, logBytes, logTruncated },
        );
      };

      /**
       * @param {'stdout'|'stderr'} stream
       * @param {Buffer} chunk
       */
      const collect = (stream, chunk) => {
        // 日志文件收全量（直到 MAX_LOG_BYTES），回传仍按 maxOutputChars 截断。
        writeLogChunk(stream, chunk);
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
        openLog();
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

      if (typeof req.onSpawn === 'function') {
        try {
          req.onSpawn(child.pid);
        } catch {
          /* 登记失败不影响执行 */
        }
      }
      if (abortSignal) {
        onAbort = () => {
          killRequested = true;
          killProcessTree(child.pid);
        };
        if (abortSignal.aborted) onAbort();
        else abortSignal.addEventListener('abort', onAbort, { once: true });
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

  /**
   * 异步提交：把执行交给共享 JobRuntime（状态机/原子落盘与 `job-runtime.mjs`
   * 对齐），立即返回 `jobId` / `execJobId`、状态与日志路径引用。
   *
   * @param {Record<string, any>} [request]
   * @returns {Record<string, any>}
   */
  submitExecAsync(request = {}) {
    const req = request && typeof request === 'object' ? request : {};
    const startedAtMs = Date.now();
    const auth = this._authorizeExecRequest(req);
    if (!auth.ok) {
      return {
        ok: false,
        code: auth.code,
        exitCode: null,
        reason: auth.reason,
        error: auth.reason,
        httpStatus: auth.httpStatus,
        recoverable: auth.recoverable,
        elapsedMs: Date.now() - startedAtMs,
      };
    }
    const roots = auth.roots;
    const runtime = this._runtime();
    const jobsRoot = runtime.jobsRoot || this.jobsRoot;
    const timeoutMs = clampInt(
      req.timeoutMs ?? (req.timeoutSec === undefined ? undefined : Number(req.timeoutSec) * 1000),
      this.defaultTimeoutMs,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    const promptText = JSON.stringify({
      command: typeof req.command === 'string' ? req.command : '',
      file: typeof req.file === 'string' ? req.file : '',
      args: Array.isArray(req.args) ? req.args : [],
      cwd: typeof req.cwd === 'string' ? req.cwd : '',
      taskId: typeof req.taskId === 'string' ? req.taskId : '',
    });
    const taskId = typeof req.taskId === 'string' ? req.taskId.trim() : '';
    const model = typeof req.model === 'string' ? req.model.trim() : '';
    const requestId = typeof req.requestId === 'string' ? req.requestId.trim() : '';
    const sandboxMode = typeof req.sandboxMode === 'string' ? req.sandboxMode.trim() : '';
    const approvalPolicy = typeof req.approvalPolicy === 'string' ? req.approvalPolicy.trim() : '';
    const submitted = runtime.submitJob({
      provider: 'dsh',
      action: 'exec',
      workspaceRoot: roots[0],
      prompt: promptText,
      ...(requestId !== '' ? { requestId } : {}),
      ...(taskId !== '' ? { taskId } : {}),
      ...(model !== '' ? { model } : {}),
      ...(sandboxMode !== '' ? { sandboxMode } : {}),
      ...(approvalPolicy !== '' ? { approvalPolicy } : {}),
      metadata: {
        source: 'bridge_exec_async',
        ...(taskId !== '' ? { taskId } : {}),
        ...(model !== '' ? { model } : {}),
      },
      // 执行超时由 exec 自己的硬超时收口；禁掉 JobRuntime 的失速计时器，
      // 避免长构建在无输出阶段被误判为 timed_out。
      budgets: {
        stallTimeoutSec: 0,
        executionTimeoutSec: Math.ceil(timeoutMs / 1000) + 10,
      },
      includePrompt: false,
      run: (jobCtx) => this._runAsyncExecJob(req, jobCtx, jobsRoot),
    });
    if (!submitted || submitted.ok !== true) {
      const code = submitted && submitted.code ? submitted.code : 'EXEC_JOB_SUBMIT_FAILED';
      const detail = submitted && (submitted.detail || submitted.error) ? String(submitted.detail || submitted.error) : 'async exec submit failed';
      return {
        ok: false,
        code,
        jobId: submitted && submitted.jobId ? submitted.jobId : null,
        exitCode: null,
        reason: detail,
      };
    }
    const jobId = submitted.jobId;
    const status = typeof submitted.status === 'string' ? submitted.status : 'running';
    const jobDir = path.join(jobsRoot, jobId);
    return {
      ok: true,
      async: true,
      jobId,
      execJobId: jobId,
      status,
      taskStatus: status,
      settled: false,
      waitStatus: status,
      logPath: path.join(jobDir, EXEC_JOB_LOG_FILE),
      resultPath: path.join(jobDir, EXEC_JOB_RESULT_FILE),
      ...(typeof req.taskId === 'string' && req.taskId !== '' ? { taskId: req.taskId } : {}),
      reused: submitted.reused === true,
      elapsedMs: Date.now() - startedAtMs,
    };
  }

  /** @param {Record<string, any>} req @param {object} jobCtx @param {string} jobsRoot */
  async _runAsyncExecJob(req, jobCtx, jobsRoot) {
    const jobDir = path.join(jobsRoot, jobCtx.jobId);
    const logPath = path.join(jobDir, EXEC_JOB_LOG_FILE);
    const resultPath = path.join(jobDir, EXEC_JOB_RESULT_FILE);
    let result;
    try {
      const syncReq = { ...req };
      delete syncReq.async;
      delete syncReq.jobId;
      delete syncReq.waitTimeoutMs;
      delete syncReq.action;
      delete syncReq.jobsRoot;
      delete syncReq.logFilePath;
      delete syncReq.signal;
      delete syncReq.onSpawn;
      // 内部日志/中断钩子由引擎注入，外部请求无法伪造（桥端只挑白名单字段）。
      syncReq.logFilePath = logPath;
      syncReq.signal = jobCtx && jobCtx.signal ? jobCtx.signal : undefined;
      syncReq.onSpawn = (pid) => {
        try {
          jobCtx.registerPid(pid);
        } catch {
          /* 登记失败不影响执行 */
        }
      };
      result = await this.exec(syncReq);
    } catch (error) {
      result = {
        ok: false,
        code: 'EXEC_INTERNAL_ERROR',
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        truncated: false,
        reason: error && error.message ? error.message : String(error),
        elapsedMs: 0,
        taskId: typeof req.taskId === 'string' ? req.taskId : '',
      };
    }
    const failureSummary = summarizeExecFailure(result);
    // 校验/pre-spawn 失败不会创建日志文件：补一份最小失败日志引用。
    if (!fs.existsSync(logPath)) {
      try {
        atomicWriteTextSync(logPath, `${failureSummary || result.reason || 'exec produced no output'}\n`);
      } catch {
        /* 日志写失败不改变任务结果 */
      }
    }
    const compact = {
      ok: result.ok === true,
      code: result.code,
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      timedOut: result.timedOut === true,
      truncated: result.truncated === true,
      elapsedMs: result.elapsedMs,
      taskId: typeof result.taskId === 'string' ? result.taskId : '',
      failureSummary,
      logPath,
      logBytes: Number.isFinite(result.logBytes) ? result.logBytes : fileSizeSafe(logPath) ?? 0,
      logTruncated: result.logTruncated === true || result.truncated === true,
      resultPath,
    };
    try {
      atomicWriteTextSync(resultPath, `${JSON.stringify(compact, null, 2)}\n`);
    } catch {
      /* 结果快照写失败时仍可由 meta/error 还原状态 */
    }
    if (compact.ok) return { ok: true, ...compact };
    return {
      ok: false,
      code: compact.code || 'EXEC_FAILED',
      message: failureSummary || result.reason || 'exec failed',
      exitCode: compact.exitCode,
      ...compact,
    };
  }

  /**
   * 查询异步 exec 状态 / 领取结果（可选等待完成）。
   *
   * @param {string} jobId
   * @param {{ waitTimeoutMs?: number, action?: string }} [options]
   * @returns {Promise<Record<string, any>>}
   */
  async getExecJob(jobId, options = {}) {
    const id = typeof jobId === 'string' ? jobId.trim() : '';
    if (id === '') {
      return { ok: false, code: 'EXEC_JOB_ID_REQUIRED', jobId: null, error: 'jobId is required' };
    }
    const runtime = this._runtime();
    const found = runtime.getJob(id, { includePrompt: false });
    if (!found || found.ok !== true) {
      return { ok: false, code: 'EXEC_JOB_NOT_FOUND', jobId: id, error: `unknown exec job: ${id}` };
    }
    let job = found.job && typeof found.job === 'object' ? found.job : found;
    let status = typeof job.status === 'string' ? job.status : 'unknown';
    const opts = options && typeof options === 'object' ? options : {};
    const action = typeof opts.action === 'string' ? opts.action.trim().toLowerCase() : '';
    let waitMs = 0;
    if (opts.waitTimeoutMs !== undefined && opts.waitTimeoutMs !== null && opts.waitTimeoutMs !== '') {
      const numeric = Number(opts.waitTimeoutMs);
      if (Number.isFinite(numeric) && numeric > 0) {
        waitMs = Math.min(MAX_EXEC_JOB_WAIT_MS, Math.floor(numeric));
      }
    } else if (action === 'wait') {
      waitMs = DEFAULT_EXEC_JOB_WAIT_MS;
    }

    let settled = isTerminalStatus(status);
    let waitStatus = status;
    if (!settled && waitMs > 0) {
      const waited = await runtime.waitJob(id, { timeoutMs: waitMs, includePrompt: false });
      if (waited && waited.ok === true) {
        if (waited.job && typeof waited.job === 'object') job = waited.job;
        status =
          typeof waited.taskStatus === 'string'
            ? waited.taskStatus
            : typeof job.status === 'string'
              ? job.status
              : status;
        settled = isTerminalStatus(status);
        waitStatus = settled ? status : 'timeout';
      }
    } else if (!settled) {
      waitStatus = status;
    }

    const jobsRoot = runtime.jobsRoot || this.jobsRoot;
    const jobDir = path.join(jobsRoot, id);
    const logPath = path.join(jobDir, EXEC_JOB_LOG_FILE);
    const defaultResultPath = path.join(jobDir, EXEC_JOB_RESULT_FILE);

    if (!settled) {
      return {
        ok: true,
        async: true,
        jobId: id,
        execJobId: id,
        status,
        taskStatus: status,
        settled: false,
        waitStatus: waitStatus === 'timeout' ? 'timeout' : status,
        logPath,
        resultPath: defaultResultPath,
        ...(job.error ? { error: { ...job.error } } : {}),
      };
    }

    const compactRaw = readJsonFileSafe(defaultResultPath);
    const compact = compactRaw && typeof compactRaw === 'object' && !Array.isArray(compactRaw) ? compactRaw : {};
    const exitCode = typeof compact.exitCode === 'number' ? compact.exitCode : null;
    const timedOut = compact.timedOut === true || status === 'timed_out';
    const jobError = job.error && typeof job.error === 'object' ? job.error : null;
    const failureSummary =
      typeof compact.failureSummary === 'string'
        ? compact.failureSummary
        : jobError && typeof jobError.message === 'string'
          ? jobError.message
          : '';
    const failed = status !== 'completed' || (typeof exitCode === 'number' && exitCode !== 0) || timedOut;
    const resultPath =
      typeof found.resultPath === 'string' && found.resultPath !== '' ? found.resultPath : defaultResultPath;
    return {
      ok: true,
      async: true,
      jobId: id,
      execJobId: id,
      status,
      taskStatus: status,
      settled: true,
      waitStatus: status === 'completed' ? 'completed' : status,
      exitCode,
      timedOut,
      failed,
      code: compact.code || (jobError && jobError.code) || (status === 'completed' ? 'OK' : 'EXEC_FAILED'),
      failureSummary,
      elapsedMs: Number.isFinite(job.durationMs) ? job.durationMs : Number.isFinite(compact.elapsedMs) ? compact.elapsedMs : null,
      logPath,
      logBytes: typeof compact.logBytes === 'number' ? compact.logBytes : fileSizeSafe(logPath),
      logTruncated: compact.logTruncated === true,
      resultPath,
      ...(failed && status !== 'cancelled' ? { commandFailed: true } : {}),
    };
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
    ...(typeof config.jobsRoot === 'string' && config.jobsRoot.trim() !== '' ? { jobsRoot: config.jobsRoot } : {}),
    ...(config.jobRuntime && typeof config.jobRuntime === 'object' ? { jobRuntime: config.jobRuntime } : {}),
  });
  return engine.exec(config);
}
