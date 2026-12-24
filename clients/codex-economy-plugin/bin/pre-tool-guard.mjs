#!/usr/bin/env node
/**
 * pre-tool-guard.mjs — zero-dependency Codex PreToolUse economy guard.
 *
 * Reads a Codex PreToolUse JSON payload from stdin and answers with the
 * standard hook JSON: `{}` to allow, or a `hookSpecificOutput` deny decision
 * that points the model at the approval-free bridge tools.
 *
 * The guard is intentionally fail-open: malformed payloads, unexpected
 * shapes and internal errors all print `{}` and exit 0, so a broken hook can
 * never wedge a Codex session. `DSH_ECONOMY_GUARD=off` (also 0/false/no/
 * disabled) bypasses it entirely.
 *
 * Hard-deny rules:
 *   1. Unbounded read of a file larger than DSH_ECONOMY_MAX_READ_BYTES
 *      (default 16384 B): Get-Content/gc/cat/type without a bounded slice
 *      parameter (or with -Raw).
 *   2. One command reading >= 3 files via a loop / semicolon / comma list.
 *   3. Get-ChildItem -Recurse without -Depth 1/2 and without a
 *      Select-Object -First limit.
 *   4. The 5th local read/scan command in the same session_id + turn_id
 *      (DSH_ECONOMY_MAX_READS_PER_TURN, default 4 allowed).
 *
 * Local read/scan counts are persisted atomically as a single JSON file
 * under os.tmpdir()/dsh-economy/. Pure helpers are exported for unit tests.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_READ_BYTES = 16384;
export const DEFAULT_MAX_READS_PER_TURN = 4;
export const MIN_MULTI_FILE_READS = 3;
export const STATE_DIR_NAME = 'dsh-economy';
export const STATE_FILE_NAME = 'turn-reads.json';

export const GUARD_REASON =
  '本地重型/高频读扫已被 dsh-economy 拦截：只读检索与多文件切片请改调免审批的 `tri_bridge.dsh_search` / `tri_bridge.dsh_read_batch`；复杂批量统计或测试请合并为单脚本走 `tri_bridge.dsh_exec`。';

const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const STATE_MAX_ENTRIES = 256;
const DISABLED_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);
const SHELL_TOOL_NAMES = new Set(['bash', 'exec_command', 'shell', 'shell_command', 'exec']);
const COMMAND_TEXT_KEYS = ['command', 'cmd', 'script'];
const CODE_TEXT_KEYS = ['code', 'input'];

const CONTENT_READ_NAMES = ['Get-Content', 'gc', 'cat', 'type'];
const SLICE_READ_NAMES = ['head', 'tail', 'less', 'more'];
const SCAN_NAMES = [
  'Get-ChildItem',
  'gci',
  'dir',
  'ls',
  'find',
  'findstr',
  'Select-String',
  'rg',
  'grep',
];
const ALL_READ_SCAN_NAMES = [...CONTENT_READ_NAMES, ...SLICE_READ_NAMES, ...SCAN_NAMES];

const PATH_VALUE_PARAMS = new Set(['-path', '-literalpath', '-lp', '-pspath']);
const OTHER_VALUE_PARAMS = new Set([
  '-encoding',
  '-totalcount',
  '-tail',
  '-head',
  '-readcount',
  '-delimiter',
  '-filter',
  '-include',
  '-exclude',
  '-erroraction',
  '-errorvariable',
  '-warningaction',
  '-informationaction',
  '-outvariable',
  '-outbuffer',
  '-pipelinevariable',
  '-stream',
  '-first',
  '-last',
  '-skip',
  '-index',
  '-depth',
  '-property',
]);
const PARAM_VALUES = new Set([
  'utf8',
  'utf-8',
  'unicode',
  'ascii',
  'bigendianunicode',
  'utf32',
  'default',
  'oem',
  'byte',
  'string',
  'true',
  'false',
  'continue',
  'silentlycontinue',
  'stop',
  'ignore',
  'inquire',
  'outline',
  'none',
  'raw',
]);

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function commandPositionRegex(names) {
  const alternation = names.map(escapeRegex).join('|');
  const start = "(?:^|[;|&({\\n\\r\"'`])\\s*";
  return new RegExp(`${start}(?:${alternation})\\b`, 'gi');
}

const CONTENT_READ_RE = commandPositionRegex(CONTENT_READ_NAMES);
const SLICE_READ_RE = commandPositionRegex(SLICE_READ_NAMES);
const SCAN_RE = commandPositionRegex(SCAN_NAMES);
const ALL_READ_SCAN_RE = commandPositionRegex(ALL_READ_SCAN_NAMES);

function countMatches(regex, text) {
  const matches = [];
  regex.lastIndex = 0;
  let match = regex.exec(text);
  while (match !== null) {
    matches.push(match);
    if (match.index === regex.lastIndex) regex.lastIndex += 1;
    match = regex.exec(text);
  }
  regex.lastIndex = 0;
  return matches;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function stringifyCommandValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.join(' ');
  }
  return '';
}

function extractToolName(payload) {
  const value = firstString(payload.tool_name, payload.toolName, payload.tool);
  return value.trim().toLowerCase();
}

function decodeStaticStringLiteral(literal) {
  if (typeof literal !== 'string' || literal.length < 2) return '';
  const body = literal.slice(1, -1);
  const keepBackslashes = /[A-Za-z]:\\/.test(body);
  let out = '';
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) break;
    index += 1;
    if (next === '\\') out += '\\';
    else if (next === '"' || next === "'" || next === '`' || next === '$') out += next;
    else if (next === 'n' || next === 'r') {
      if (keepBackslashes) out += `\\${next}`;
      else out += next === 'n' ? '\n' : '\r';
    } else if (next === 'x') {
      const hex = body.slice(index + 1, index + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        index += 2;
      } else {
        out += '\\x';
      }
    } else if (next === 'u') {
      const hex = body.slice(index + 1, index + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        index += 4;
      } else {
        out += '\\u';
      }
    } else if ((next === '\n' || next === '\r') && !keepBackslashes) {
      if (next === '\r' && body[index + 1] === '\n') index += 1;
    } else {
      out += `\\${next}`;
    }
  }
  return out;
}

function findClosingBrace(code, openIndex) {
  let depth = 0;
  let quote = '';
  for (let index = openIndex; index < code.length; index += 1) {
    const ch = code[index];
    if (quote) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const EMBEDDED_CALL_RE =
  /(?:(?:tools|host|code_mode_host)\s*\.\s*)?(?:exec_command|shell_command|shell|bash)\s*\(\s*\{/gi;
const EMBEDDED_PROP_RE =
  /(?:^|[,{\s])["']?(?:cmd|command|script)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/;

function extractEmbeddedCommands(code) {
  const results = [];
  EMBEDDED_CALL_RE.lastIndex = 0;
  let match = EMBEDDED_CALL_RE.exec(code);
  while (match !== null) {
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = findClosingBrace(code, openIndex);
    if (closeIndex === -1) {
      match = EMBEDDED_CALL_RE.exec(code);
      continue;
    }
    const objectBody = code.slice(openIndex + 1, closeIndex);
    const propertyMatch = objectBody.match(EMBEDDED_PROP_RE);
    if (propertyMatch) {
      const command = decodeStaticStringLiteral(propertyMatch[1]).trim();
      if (command !== '') results.push(command);
    }
    EMBEDDED_CALL_RE.lastIndex = closeIndex + 1;
    match = EMBEDDED_CALL_RE.exec(code);
  }
  EMBEDDED_CALL_RE.lastIndex = 0;
  return results;
}

function extractCommandSource(payload, toolName) {
  const input = payload.tool_input ?? payload.toolInput ?? payload.input;
  if (typeof input === 'string') {
    return { text: input, isCode: toolName === 'exec' };
  }
  if (isPlainObject(input)) {
    for (const key of COMMAND_TEXT_KEYS) {
      const command = stringifyCommandValue(input[key]);
      if (command.trim() !== '') return { text: command, isCode: false };
    }
    for (const key of CODE_TEXT_KEYS) {
      const command = stringifyCommandValue(input[key]);
      if (command.trim() !== '') return { text: command, isCode: true };
    }
    const args = stringifyCommandValue(input.args);
    if (args.trim() !== '') return { text: args, isCode: false };
  }
  for (const key of COMMAND_TEXT_KEYS) {
    const command = stringifyCommandValue(payload[key]);
    if (command.trim() !== '') return { text: command, isCode: false };
  }
  for (const key of CODE_TEXT_KEYS) {
    const command = stringifyCommandValue(payload[key]);
    if (command.trim() !== '') return { text: command, isCode: true };
  }
  return { text: '', isCode: false };
}

function extractCommand(payload, toolName) {
  const source = extractCommandSource(payload, toolName);
  if (source.text.trim() === '') return '';
  if (source.isCode || toolName === 'exec') {
    const embedded = extractEmbeddedCommands(source.text);
    if (embedded.length > 0) return embedded.join('\n');
  }
  return source.text;
}

function extractSegmentAfter(command, startIndex) {
  const rest = command.slice(startIndex);
  let end = rest.length;
  for (const delimiter of [';', '\n', '\r', '|', '}', ')']) {
    const index = rest.indexOf(delimiter);
    if (index !== -1 && index < end) end = index;
  }
  const andIndex = rest.search(/&&|\|\|/);
  if (andIndex !== -1 && andIndex < end) end = andIndex;
  return rest.slice(0, end);
}

function tokenizeArguments(segment) {
  const tokens = [];
  const regex = /"([^"]*)"|'([^']*)'|([^\s,;|()]+)/g;
  let match = regex.exec(segment);
  while (match !== null) {
    const text = match[1] ?? match[2] ?? match[3] ?? '';
    if (text !== '') tokens.push({ text, quoted: match[1] !== undefined || match[2] !== undefined });
    match = regex.exec(segment);
  }
  return tokens;
}

function isNumericToken(text) {
  return /^-?\d+(?:\.\d+)?$/.test(text);
}

function looksLikePathToken(token) {
  const text = token.text;
  if (!text) return false;
  if (text.startsWith('-') || text.startsWith('$') || text.startsWith('@')) return false;
  if (isNumericToken(text)) return false;
  if (PARAM_VALUES.has(text.toLowerCase())) return false;
  if (token.quoted) return true;
  return text.includes('/') || text.includes('\\') || /\.[A-Za-z0-9_~-]+$/.test(text);
}

function extractReadTargets(command, startIndex) {
  const segment = extractSegmentAfter(command, startIndex);
  const tokens = tokenizeArguments(segment);
  const targets = [];
  let expectPathValue = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const text = token.text;
    if (expectPathValue) {
      expectPathValue = false;
      if (!text.startsWith('-') && !text.startsWith('$')) targets.push(text);
      continue;
    }
    if (text.startsWith('-')) {
      const lower = text.toLowerCase();
      if (PATH_VALUE_PARAMS.has(lower)) {
        expectPathValue = true;
      } else if (OTHER_VALUE_PARAMS.has(lower)) {
        index += 1;
      }
      continue;
    }
    if (looksLikePathToken(token)) targets.push(text);
  }
  return targets;
}

function extractPathLikeTokens(command) {
  const tokens = [];
  const regex = /"([^"]*)"|'([^']*)'|([^\s,;|(){}'"=]+)/g;
  let match = regex.exec(command);
  while (match !== null) {
    const text = match[1] ?? match[2] ?? match[3] ?? '';
    if (text !== '') {
      const quoted = match[1] !== undefined || match[2] !== undefined;
      if (
        !text.startsWith('-') &&
        !text.startsWith('$') &&
        !isNumericToken(text) &&
        !PARAM_VALUES.has(text.toLowerCase()) &&
        (quoted || text.includes('/') || text.includes('\\') || /\.[A-Za-z0-9_~-]+$/.test(text))
      ) {
        tokens.push(text);
      }
    }
    match = regex.exec(command);
  }
  return tokens;
}

function splitCommandSegments(command) {
  const entries = [];
  let current = '';
  let quote = '';
  let index = 0;
  const flush = (separator) => {
    const text = current.trim();
    if (text !== '') entries.push({ text, sepAfter: separator });
    current = '';
  };
  while (index < command.length) {
    const ch = command[index];
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = '';
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && index + 1 < command.length) {
        current += ch + command[index + 1];
        index += 2;
        continue;
      }
      current += ch;
      if (ch === '"') quote = '';
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      index += 1;
      continue;
    }
    if (ch === ';') {
      flush(';');
      index += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && command[index + 1] === '\n') index += 1;
      flush('\n');
      index += 1;
      continue;
    }
    if (ch === '|') {
      if (command[index + 1] === '|') {
        flush('||');
        index += 2;
        continue;
      }
      if (command[index + 1] === '&') {
        flush('|');
        index += 2;
        continue;
      }
      flush('|');
      index += 1;
      continue;
    }
    if (ch === '&' && command[index + 1] === '&') {
      flush('&&');
      index += 2;
      continue;
    }
    current += ch;
    index += 1;
  }
  if (current.trim() !== '') entries.push({ text: current.trim(), sepAfter: '' });
  return entries;
}

function segmentHasSliceParameter(text) {
  if (/(?:^|\s)-(?:TotalCount|Tail|Head|First|Last)\b/i.test(text)) return true;
  if (/\bSelect(?:-Object)?\b[^|;\n\r]*-(?:Skip|First|Last|Index)\b/i.test(text)) return true;
  return false;
}

function isSliceStage(text) {
  const trimmed = text.trim();
  if (/^(?:head|tail|less|more)\b/i.test(trimmed)) return true;
  if (/^Select(?:-Object)?\b/i.test(trimmed) && /(?:^|\s)-(?:First|Last|Skip|Index)\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function hasPipelineSliceBound(segments, segmentIndex) {
  for (let index = segmentIndex; index < segments.length - 1; index += 1) {
    if (segments[index].sepAfter !== '|') break;
    const next = segments[index + 1];
    if (!next) break;
    if (isSliceStage(next.text)) return true;
  }
  return false;
}

function segmentHasBoundedSlice(segments, segmentIndex) {
  const segment = segments[segmentIndex];
  if (!segment) return false;
  if (segmentHasSliceParameter(segment.text)) return true;
  if (hasPipelineSliceBound(segments, segmentIndex)) return true;
  return false;
}

function resolveTargetPath(target, cwd) {
  let text = String(target || '').trim();
  if (!text) return null;
  if (text.startsWith('~')) text = path.join(os.homedir(), text.slice(1));
  try {
    return path.resolve(cwd, text);
  } catch {
    return null;
  }
}

function detectBigFileRead(command, cwd, maxReadBytes) {
  const segments = splitCommandSegments(command);
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segmentText = segments[segmentIndex].text;
    const matches = countMatches(CONTENT_READ_RE, segmentText);
    for (const match of matches) {
      const start = match.index + match[0].length;
      const rest = extractSegmentAfter(segmentText, start);
      const hasRaw = /(?:^|\s)-Raw\b/i.test(rest);
      if (!hasRaw && segmentHasBoundedSlice(segments, segmentIndex)) continue;
      for (const target of extractReadTargets(segmentText, start)) {
        const resolved = resolveTargetPath(target, cwd);
        if (!resolved) continue;
        try {
          const stat = fs.statSync(resolved);
          if (stat.isFile() && stat.size > maxReadBytes) {
            return { path: resolved, size: stat.size };
          }
        } catch {
          // Missing or unreadable target: no size evidence, stay fail-open.
        }
      }
    }
  }
  return null;
}

function detectMultiFileRead(command) {
  const readMatches = [
    ...countMatches(CONTENT_READ_RE, command),
    ...countMatches(SLICE_READ_RE, command),
  ].sort((a, b) => a.index - b.index);
  if (readMatches.length === 0) return false;

  if (readMatches.length >= MIN_MULTI_FILE_READS) return true;

  const first = readMatches[0];
  const targets = extractReadTargets(command, first.index + first[0].length);
  if (targets.length >= MIN_MULTI_FILE_READS) return true;

  const loopHeader = command.match(/\bforeach\s*\(\s*\$?[\w:]+\s+in\s+([^)]*)\)/i);
  const hasLoop =
    Boolean(loopHeader) ||
    /\bForEach-Object\b/i.test(command) ||
    /%\s*\{/.test(command) ||
    /\bfor\s*\(/i.test(command);
  if (hasLoop) {
    if (loopHeader) {
      const collection = loopHeader[1];
      if (/\b(?:Get-ChildItem|gci|dir|ls)\b/i.test(collection)) return true;
      const range = collection.match(/(\d+)\s*\.\.\s*(\d+)/);
      if (range) {
        const span = Math.abs(Number(range[2]) - Number(range[1])) + 1;
        if (span >= MIN_MULTI_FILE_READS) return true;
      }
      const collectionTokens = tokenizeArguments(collection).filter(
        (token) => looksLikePathToken(token) || token.quoted,
      );
      if (collectionTokens.length >= MIN_MULTI_FILE_READS) return true;
    }
    if (
      /\b(?:Get-ChildItem|gci|dir|ls)\b/i.test(command) &&
      /\|\s*(?:ForEach-Object|%)\b/i.test(command)
    ) {
      return true;
    }
    if (extractPathLikeTokens(command).length >= MIN_MULTI_FILE_READS) return true;
  }
  return false;
}

function detectRecursiveScan(command) {
  const segments = splitCommandSegments(command);
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const text = segments[segmentIndex].text;
    if (countMatches(SCAN_RE, text).length === 0) continue;
    const hasPowerShellRecurse = /(?:^|\s)-Recurse\b/i.test(text);
    const hasCmdRecurse = /\bdir\b/i.test(text) && /(?:^|\s)\/s\b/i.test(text);
    if (!hasPowerShellRecurse && !hasCmdRecurse) continue;
    const hasBoundedDepth = /(?:^|\s)-Depth\s+[12]\b/i.test(text);
    const hasFirstLimit = /(?:^|\s)-First\s+\d+\b/i.test(text);
    if (hasBoundedDepth || hasFirstLimit) continue;
    if (hasPipelineSliceBound(segments, segmentIndex)) continue;
    return true;
  }
  return false;
}

function readIntegerEnv(env, name, fallback, minimum) {
  if (!env || typeof env !== 'object') return fallback;
  const raw = env[name];
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) return fallback;
  return value;
}

export function isGuardDisabled(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  const raw = env.DSH_ECONOMY_GUARD;
  if (typeof raw !== 'string') return false;
  return DISABLED_VALUES.has(raw.trim().toLowerCase());
}

export function buildDenyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function resolveStateFile(opts) {
  if (typeof opts.stateFile === 'string' && opts.stateFile.trim() !== '') {
    return opts.stateFile;
  }
  const dir =
    typeof opts.stateDir === 'string' && opts.stateDir.trim() !== ''
      ? opts.stateDir
      : path.join(os.tmpdir(), STATE_DIR_NAME);
  return path.join(dir, STATE_FILE_NAME);
}

function loadState(file, nowMs) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const turns =
      parsed && typeof parsed === 'object' && isPlainObject(parsed.turns) ? parsed.turns : {};
    const entries = Object.entries(turns).filter(([, entry]) => {
      return (
        entry &&
        typeof entry === 'object' &&
        typeof entry.count === 'number' &&
        Number.isFinite(entry.count) &&
        typeof entry.updatedAt === 'number' &&
        nowMs - entry.updatedAt < STATE_TTL_MS
      );
    });
    if (entries.length > STATE_MAX_ENTRIES) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt).splice(STATE_MAX_ENTRIES);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function saveState(file, turns) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, turns }), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function bumpTurnReadCount(key, opts) {
  let nowMs;
  if (typeof opts.now === 'function') nowMs = opts.now();
  else if (typeof opts.now === 'number') nowMs = opts.now;
  else nowMs = Date.now();
  if (!Number.isFinite(nowMs)) nowMs = Date.now();
  const file = resolveStateFile(opts);
  const turns = loadState(file, nowMs);
  const previous =
    turns[key] && typeof turns[key].count === 'number' && Number.isFinite(turns[key].count)
      ? turns[key].count
      : 0;
  const next = previous + 1;
  turns[key] = { count: next, updatedAt: nowMs };
  if (!saveState(file, turns)) return null;
  return next;
}

function turnKeyFor(sessionId, turnId) {
  return `${sessionId || 'no-session'}::${turnId || 'no-turn'}`;
}

/**
 * Evaluate one PreToolUse payload. Pure apart from the turn counter file and
 * the stat() calls used to size read targets.
 *
 * @param {unknown} payload Codex PreToolUse JSON object (or JSON string).
 * @param {{env?: object, cwd?: string, stateDir?: string, stateFile?: string,
 *   maxReadBytes?: number, maxReadsPerTurn?: number, now?: number|(() => number)}} [opts]
 * @returns {{decision: 'allow'|'deny', code: string, reason: string,
 *   hookOutput: object, readCount?: number}}
 */
export function evaluatePreToolGuard(payload, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const env =
    options.env && typeof options.env === 'object' ? options.env : process.env;
  const allow = (code, extra = {}) => ({
    decision: 'allow',
    code,
    reason: '',
    hookOutput: {},
    ...extra,
  });

  if (isGuardDisabled(env)) return allow('bypass');

  let data = payload;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return allow('invalid-payload');
    }
  }
  if (!isPlainObject(data)) return allow('invalid-payload');

  const toolName = extractToolName(data);
  if (toolName && !SHELL_TOOL_NAMES.has(toolName)) return allow('unsupported-tool');

  const command = extractCommand(data, toolName).trim();
  if (!command) return allow('no-command');

  const cwd =
    firstString(data.cwd, data.workdir, data.working_directory, options.cwd) || process.cwd();
  const maxReadBytes =
    Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0
      ? options.maxReadBytes
      : readIntegerEnv(env, 'DSH_ECONOMY_MAX_READ_BYTES', DEFAULT_MAX_READ_BYTES, 1);
  const maxReadsPerTurn =
    Number.isInteger(options.maxReadsPerTurn) && options.maxReadsPerTurn >= 0
      ? options.maxReadsPerTurn
      : readIntegerEnv(env, 'DSH_ECONOMY_MAX_READS_PER_TURN', DEFAULT_MAX_READS_PER_TURN, 0);

  const deny = (code, detail) => {
    const reason = `${detail} ${GUARD_REASON}`;
    return { decision: 'deny', code, reason, hookOutput: buildDenyOutput(reason) };
  };

  const bigFile = detectBigFileRead(command, cwd, maxReadBytes);
  if (bigFile) {
    return deny(
      'big-file-read',
      `检测到无界整读大文件 ${path.basename(bigFile.path)}（${bigFile.size} B > ${maxReadBytes} B）。`,
    );
  }
  if (detectMultiFileRead(command)) {
    return deny('multi-file-read', '检测到单条命令用循环/拼接读取多个文件（≥3 个）。');
  }
  if (detectRecursiveScan(command)) {
    return deny(
      'recursive-scan',
      '检测到全仓无界递归扫描（缺少 -Depth 1/2 或 Select-Object -First 上限）。',
    );
  }

  if (countMatches(ALL_READ_SCAN_RE, command).length > 0) {
    const sessionId = firstString(
      data.session_id,
      data.sessionId,
      data.session,
      data.conversation_id,
      data.conversationId,
    );
    const turnId = firstString(data.turn_id, data.turnId, data.turn);
    const count = bumpTurnReadCount(turnKeyFor(sessionId, turnId), options);
    if (count !== null && count > maxReadsPerTurn) {
      return deny(
        'turn-read-limit',
        `本 Turn 本地读/扫命令累计第 ${count} 次（上限 ${maxReadsPerTurn} 次）。`,
      );
    }
    return allow('read-scan-allowed', count === null ? {} : { readCount: count });
  }

  return allow('allowed');
}

/**
 * Parse raw stdin text and return both the Codex hook output and the
 * evaluation result. Invalid JSON / unexpected shapes fail open with `{}`.
 */
export function handleRawInput(rawInput, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const env =
    options.env && typeof options.env === 'object' ? options.env : process.env;
  if (isGuardDisabled(env)) {
    return {
      output: {},
      result: { decision: 'allow', code: 'bypass', reason: '', hookOutput: {} },
    };
  }

  let payload;
  if (typeof rawInput === 'string') {
    const text = rawInput.trim();
    if (!text) {
      return {
        output: {},
        result: { decision: 'allow', code: 'invalid-payload', reason: '', hookOutput: {} },
      };
    }
    try {
      payload = JSON.parse(text);
    } catch {
      return {
        output: {},
        result: { decision: 'allow', code: 'invalid-payload', reason: '', hookOutput: {} },
      };
    }
  } else {
    payload = rawInput;
  }

  const result = evaluatePreToolGuard(payload, options);
  return { output: result.hookOutput || {}, result };
}

function runCli() {
  let output = {};
  try {
    if (isGuardDisabled(process.env) || process.stdin.isTTY) {
      process.stdout.write('{}');
      return;
    }
    const raw = fs.readFileSync(0, 'utf8');
    output = handleRawInput(raw, { env: process.env }).output || {};
  } catch {
    output = {};
  }
  try {
    process.stdout.write(JSON.stringify(output));
  } catch {
    process.stdout.write('{}');
  }
}

const isEntryPoint = (() => {
  try {
    if (!process.argv[1]) return false;
    const entry = path.resolve(process.argv[1]);
    const self = fileURLToPath(import.meta.url);
    return entry.toLowerCase() === self.toLowerCase();
  } catch {
    return false;
  }
})();

if (isEntryPoint) runCli();
