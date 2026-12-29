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

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_READ_BYTES = 16384;
export const DEFAULT_MAX_READS_PER_TURN = 4;
export const MIN_MULTI_FILE_READS = 3;
export const STATE_DIR_NAME = 'dsh-economy';
export const STATE_FILE_NAME = 'turn-reads.json';
export const NO_TURN_WINDOW_MS = 60_000;
export const BRIDGE_HEALTH_POSITIVE_TTL_MS = 15_000;
export const BRIDGE_HEALTH_NEGATIVE_TTL_MS = 45_000;
export const BRIDGE_HEALTH_PROBE_TIMEOUT_MS = 350;
export const TRUSTED_STARTUP_DOC_NAMES = Object.freeze(['skill.md', 'agents.md']);

export const GUARD_REASON =
  '本地重型/高频读扫已被 dsh-economy 拦截：只读检索与多文件切片请改调免审批的 `tri_bridge.dsh_search` / `tri_bridge.dsh_read_batch`；复杂批量统计或测试请合并为单脚本走 `tri_bridge.dsh_exec`。';

const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const STATE_MAX_ENTRIES = 256;
const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_TIMEOUT_MS = 1_500;
const STATE_LOCK_RETRY_MAX_MS = 40;
const RENAME_RETRY_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 15;
const CWD_SESSION_HASH_LENGTH = 12;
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

const SHELL_CODE_FUNCTIONS = new Set([
  'exec_command',
  'shell_command',
  'shell',
  'bash',
  'execCommand',
  'shellCommand',
]);
const FILE_EXEC_FUNCTIONS = new Set([
  'execFileSync',
  'execFile',
  'execSync',
  'spawnSync',
  'spawn',
]);
const EMBEDDED_FUNCTION_NAMES = new Set([...SHELL_CODE_FUNCTIONS, ...FILE_EXEC_FUNCTIONS]);

function skipQuotedLiteral(code, index) {
  const quote = code[index];
  let cursor = index + 1;
  while (cursor < code.length) {
    const ch = code[cursor];
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === quote) return cursor + 1;
    cursor += 1;
  }
  return code.length;
}

function skipLineComment(code, index) {
  let cursor = index + 2;
  while (cursor < code.length && code[cursor] !== '\n' && code[cursor] !== '\r') {
    cursor += 1;
  }
  return cursor;
}

function skipBlockComment(code, index) {
  const end = code.indexOf('*/', index + 2);
  return end === -1 ? code.length : end + 2;
}

function findMatchingDelimiter(code, openIndex, openChar, closeChar) {
  let depth = 0;
  let cursor = openIndex;
  while (cursor < code.length) {
    const ch = code[cursor];
    if (ch === '/' && code[cursor + 1] === '/') {
      cursor = skipLineComment(code, cursor);
      continue;
    }
    if (ch === '/' && code[cursor + 1] === '*') {
      cursor = skipBlockComment(code, cursor);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      cursor = skipStringLiteral(code, cursor);
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function skipTemplateLiteral(code, index) {
  let cursor = index + 1;
  while (cursor < code.length) {
    const ch = code[cursor];
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === '`') return cursor + 1;
    if (ch === '$' && code[cursor + 1] === '{') {
      const close = findMatchingDelimiter(code, cursor + 1, '{', '}');
      if (close === -1) return code.length;
      cursor = close + 1;
      continue;
    }
    cursor += 1;
  }
  return code.length;
}

function skipStringLiteral(code, index) {
  const quote = code[index];
  if (quote === '`') return skipTemplateLiteral(code, index);
  if (quote === '"' || quote === "'") return skipQuotedLiteral(code, index);
  return index + 1;
}

function splitTopLevel(text, delimiter = ',') {
  const parts = [];
  let start = 0;
  let depth = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '/' && text[cursor + 1] === '/') {
      cursor = skipLineComment(text, cursor);
      continue;
    }
    if (ch === '/' && text[cursor + 1] === '*') {
      cursor = skipBlockComment(text, cursor);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      cursor = skipStringLiteral(text, cursor);
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === delimiter) {
      parts.push(text.slice(start, cursor).trim());
      start = cursor + 1;
    }
    cursor += 1;
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function findTopLevelChar(text, target) {
  let depth = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '/' && text[cursor + 1] === '/') {
      cursor = skipLineComment(text, cursor);
      continue;
    }
    if (ch === '/' && text[cursor + 1] === '*') {
      cursor = skipBlockComment(text, cursor);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      cursor = skipStringLiteral(text, cursor);
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === target) return cursor;
    cursor += 1;
  }
  return -1;
}

function decodeTemplateLiteral(literal) {
  if (typeof literal !== 'string' || literal.length < 2) return '';
  const body = literal.slice(1, -1);
  const keepBackslashes = /[A-Za-z]:\\/.test(body);
  let out = '';
  let cursor = 0;
  while (cursor < body.length) {
    const ch = body[cursor];
    if (ch === '\\') {
      const next = body[cursor + 1];
      if (next === undefined) break;
      if (next === '\n') {
        cursor += 2;
        continue;
      }
      if (next === '\r') {
        cursor += body[cursor + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (next === '\\') {
        out += '\\';
        cursor += 2;
        continue;
      }
      if (next === '`' || next === '$') {
        out += next;
        cursor += 2;
        continue;
      }
      if (next === 'n' || next === 'r' || next === 't' || next === 'b' || next === 'f' || next === 'v') {
        if (keepBackslashes && (next === 'n' || next === 'r')) {
          out += `\\${next}`;
        } else {
          const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' };
          out += escapes[next];
        }
        cursor += 2;
        continue;
      }
      if (next === 'x') {
        const hex = body.slice(cursor + 2, cursor + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          cursor += 4;
        } else {
          out += keepBackslashes ? '\\x' : 'x';
          cursor += 2;
        }
        continue;
      }
      if (next === 'u') {
        if (body[cursor + 2] === '{') {
          const close = body.indexOf('}', cursor + 3);
          const hex = close === -1 ? '' : body.slice(cursor + 3, close);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const codePoint = parseInt(hex, 16);
            if (codePoint <= 0x10ffff) {
              out += String.fromCodePoint(codePoint);
              cursor = close + 1;
              continue;
            }
          }
          out += keepBackslashes ? '\\u' : 'u';
          cursor += 2;
          continue;
        }
        const hex = body.slice(cursor + 2, cursor + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          cursor += 6;
        } else {
          out += keepBackslashes ? '\\u' : 'u';
          cursor += 2;
        }
        continue;
      }
      if (next === '0') {
        out += '\0';
        cursor += 2;
        continue;
      }
      out += keepBackslashes ? `\\${next}` : next;
      cursor += 2;
      continue;
    }
    if (ch === '$' && body[cursor + 1] === '{') {
      const close = findMatchingDelimiter(body, cursor + 1, '{', '}');
      if (close === -1) {
        out += body.slice(cursor);
        break;
      }
      const expression = body.slice(cursor + 2, close);
      const staticValue = evaluateStaticValue(expression);
      out += staticValue === null ? `\${${expression}}` : staticValue;
      cursor = close + 1;
      continue;
    }
    out += ch;
    cursor += 1;
  }
  return out;
}

function formatArrayElement(value) {
  const text = String(value);
  if (text === '' || /[\s"'|&;()<>]/.test(text)) {
    return `"${text.replace(/"/g, "'")}"`;
  }
  return text;
}

function evaluateStaticValue(source) {
  const text = typeof source === 'string' ? source.trim() : '';
  if (text === '') return null;
  if (text[0] === '(') {
    const close = findMatchingDelimiter(text, 0, '(', ')');
    if (close === text.length - 1) return evaluateStaticValue(text.slice(1, -1));
  }
  if (text[0] === '"' || text[0] === "'") {
    const end = skipQuotedLiteral(text, 0);
    if (end === text.length) return decodeStaticStringLiteral(text);
  }
  if (text[0] === '`') {
    const end = skipTemplateLiteral(text, 0);
    if (end === text.length) return decodeTemplateLiteral(text);
  }
  if (text[0] === '[') {
    const close = findMatchingDelimiter(text, 0, '[', ']');
    if (close === text.length - 1) {
      const values = [];
      for (const element of splitTopLevel(text.slice(1, close), ',')) {
        if (element === '') continue;
        const value = evaluateStaticValue(element);
        if (value === null) return null;
        values.push(value);
      }
      return values.map(formatArrayElement).join(' ');
    }
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const plusParts = splitTopLevel(text, '+');
  if (plusParts.length > 1) {
    let combined = '';
    for (const part of plusParts) {
      const value = evaluateStaticValue(part);
      if (value === null) return null;
      combined += value;
    }
    return combined;
  }
  return null;
}

function extractObjectCommand(source) {
  const text = source.trim();
  if (!text.startsWith('{')) return '';
  const close = findMatchingDelimiter(text, 0, '{', '}');
  if (close === -1) return '';
  const body = text.slice(1, close);
  let command = '';
  let extraArgs = '';
  for (const entry of splitTopLevel(body, ',')) {
    if (entry === '') continue;
    const colon = findTopLevelChar(entry, ':');
    if (colon === -1) continue;
    let key = entry.slice(0, colon).trim();
    if (
      key.length >= 2 &&
      ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'")))
    ) {
      key = decodeStaticStringLiteral(key);
    }
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) continue;
    const valueSource = entry.slice(colon + 1).trim();
    if (key === 'cmd' || key === 'command' || key === 'script') {
      if (command === '') {
        const parsed = evaluateStaticValue(valueSource);
        if (typeof parsed === 'string' && parsed.trim() !== '') command = parsed.trim();
      }
    } else if (key === 'args' || key === 'argv') {
      if (extraArgs === '') {
        const parsed = evaluateStaticValue(valueSource);
        if (typeof parsed === 'string' && parsed.trim() !== '') extraArgs = parsed.trim();
      }
    }
  }
  if (command === '') return '';
  return extraArgs === '' ? command : `${command} ${extraArgs}`;
}

function extractCallArgsCommand(functionName, argsText) {
  const args = splitTopLevel(argsText, ',').filter((part) => part !== '');
  if (args.length === 0) return '';
  const first = args[0];
  if (first.startsWith('{')) {
    const objectCommand = extractObjectCommand(first);
    if (objectCommand !== '') return objectCommand;
  }
  if (SHELL_CODE_FUNCTIONS.has(functionName)) {
    const direct = evaluateStaticValue(first);
    return typeof direct === 'string' && direct.trim() !== '' ? direct.trim() : '';
  }
  if (FILE_EXEC_FUNCTIONS.has(functionName)) {
    const executable = evaluateStaticValue(first);
    if (typeof executable !== 'string' || executable.trim() === '') return '';
    if (args.length > 1) {
      const extra = evaluateStaticValue(args[1]);
      if (typeof extra === 'string' && extra.trim() !== '') {
        return `${executable.trim()} ${extra.trim()}`;
      }
    }
    return executable.trim();
  }
  return '';
}

function extractEmbeddedCommands(code) {
  if (typeof code !== 'string' || code === '') return [];
  const results = [];
  let cursor = 0;
  while (cursor < code.length) {
    const ch = code[cursor];
    if (ch === '/' && code[cursor + 1] === '/') {
      cursor = skipLineComment(code, cursor);
      continue;
    }
    if (ch === '/' && code[cursor + 1] === '*') {
      cursor = skipBlockComment(code, cursor);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      cursor = skipStringLiteral(code, cursor);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = cursor + 1;
      while (end < code.length && /[\w$]/.test(code[end])) end += 1;
      const name = code.slice(cursor, end);
      if (EMBEDDED_FUNCTION_NAMES.has(name)) {
        let open = end;
        while (open < code.length) {
          const gap = code[open];
          if (gap === ' ' || gap === '\t' || gap === '\n' || gap === '\r') {
            open += 1;
            continue;
          }
          if (gap === '/' && code[open + 1] === '/') {
            open = skipLineComment(code, open);
            continue;
          }
          if (gap === '/' && code[open + 1] === '*') {
            open = skipBlockComment(code, open);
            continue;
          }
          break;
        }
        if (code[open] === '(') {
          const close = findMatchingDelimiter(code, open, '(', ')');
          if (close !== -1) {
            const command = extractCallArgsCommand(name, code.slice(open + 1, close)).trim();
            if (command !== '') results.push(command);
            cursor = open + 1;
            continue;
          }
        }
      }
      cursor = end;
      continue;
    }
    cursor += 1;
  }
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

function resolveTargetPath(target, cwd, homeDir) {
  let text = String(target || '').trim();
  if (!text) return null;
  if (text.startsWith('~')) {
    const home = typeof homeDir === 'string' && homeDir.trim() !== '' ? homeDir : os.homedir();
    text = path.join(home, text.slice(1));
  }
  try {
    return path.resolve(cwd, text);
  } catch {
    return null;
  }
}

function detectBigFileRead(command, cwd, maxReadBytes, docContext) {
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
        const resolved = resolveTargetPath(target, cwd, docContext?.homeDir);
        if (!resolved) continue;
        if (isTrustedStartupDocPath(resolved, docContext)) continue;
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
        nowMs - entry.updatedAt < STATE_TTL_MS &&
        (!Number.isFinite(entry.expiresAt) || entry.expiresAt > nowMs)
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

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, Math.ceil(ms));
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Busy fallback when Atomics.wait is unavailable.
    }
  }
}

function isLockStale(lockFile, nowMs, staleMs) {
  try {
    const stat = fs.statSync(lockFile);
    if (nowMs - stat.mtimeMs > staleMs) return true;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const createdAt = Number(parsed && parsed.createdAt);
      if (Number.isFinite(createdAt) && nowMs - createdAt > staleMs) return true;
    } catch {
      // Empty or partially written lock: rely on mtime above.
    }
    return false;
  } catch {
    return false;
  }
}

function reclaimStaleLock(lockFile, staleMs, nowMs) {
  if (!isLockStale(lockFile, nowMs, staleMs)) return false;
  try {
    fs.unlinkSync(lockFile);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT');
  }
}

function acquireStateLock(file, opts = {}) {
  const lockFile = `${file}.lock`;
  const timeoutMs =
    typeof opts.lockTimeoutMs === 'number' &&
    Number.isFinite(opts.lockTimeoutMs) &&
    opts.lockTimeoutMs >= 0
      ? opts.lockTimeoutMs
      : STATE_LOCK_TIMEOUT_MS;
  const staleMs =
    typeof opts.lockStaleMs === 'number' &&
    Number.isFinite(opts.lockStaleMs) &&
    opts.lockStaleMs > 0
      ? opts.lockStaleMs
      : STATE_LOCK_STALE_MS;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    // Let openSync decide whether the lock directory is usable.
  }
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { lockFile, token };
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : '';
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
        return null;
      }
      const nowMs = Date.now();
      if (reclaimStaleLock(lockFile, staleMs, nowMs)) continue;
      if (nowMs >= deadline) return null;
      attempt += 1;
      const backoff = Math.min(
        STATE_LOCK_RETRY_MAX_MS,
        4 + attempt * 3 + Math.floor(Math.random() * 4),
      );
      sleepSync(Math.min(backoff, Math.max(1, deadline - nowMs)));
    }
  }
}

function releaseStateLock(lock) {
  if (!lock || typeof lock.lockFile !== 'string') return;
  try {
    let owned = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(lock.lockFile, 'utf8'));
      owned = Boolean(parsed && parsed.token === lock.token);
    } catch {
      owned = false;
    }
    if (owned) fs.unlinkSync(lock.lockFile);
  } catch {
    // Lock already released or inaccessible: fail-open.
  }
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch {
      // Surface the failure through writeFileSync below.
    }
    fs.writeFileSync(tmp, data, 'utf8');
    for (let attempt = 0; attempt < RENAME_RETRY_ATTEMPTS; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        return true;
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : '';
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break;
        if (attempt + 1 < RENAME_RETRY_ATTEMPTS) {
          sleepSync(RENAME_RETRY_DELAY_MS * (attempt + 1));
        }
      }
    }
    try {
      fs.copyFileSync(tmp, file);
      return true;
    } catch {
      try {
        fs.writeFileSync(file, data, 'utf8');
        return true;
      } catch {
        return false;
      }
    }
  } catch {
    return false;
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function saveState(file, turns) {
  return writeFileAtomic(file, JSON.stringify({ version: 1, turns }));
}

function bumpTurnReadCount(key, opts, expiresAt = null) {
  let nowMs;
  if (typeof opts.now === 'function') nowMs = opts.now();
  else if (typeof opts.now === 'number') nowMs = opts.now;
  else nowMs = Date.now();
  if (!Number.isFinite(nowMs)) nowMs = Date.now();
  const file = resolveStateFile(opts);
  const lock = acquireStateLock(file, {
    lockTimeoutMs: opts.lockTimeoutMs,
    lockStaleMs: opts.lockStaleMs,
  });
  if (!lock) return null;
  try {
    const turns = loadState(file, nowMs);
    const previous =
      turns[key] && typeof turns[key].count === 'number' && Number.isFinite(turns[key].count)
        ? turns[key].count
        : 0;
    const next = previous + 1;
    const entry = { count: next, updatedAt: nowMs };
    if (Number.isFinite(expiresAt)) entry.expiresAt = expiresAt;
    turns[key] = entry;
    if (!saveState(file, turns)) return null;
    return next;
  } finally {
    releaseStateLock(lock);
  }
}

function hashCwdForSessionKey(cwd) {
  const text = typeof cwd === 'string' ? cwd.trim() : '';
  if (text === '') return '';
  try {
    return crypto
      .createHash('sha256')
      .update(text, 'utf8')
      .digest('hex')
      .slice(0, CWD_SESSION_HASH_LENGTH);
  } catch {
    return '';
  }
}

function resolveNowMs(value) {
  let nowMs;
  if (typeof value === 'function') nowMs = value();
  else if (typeof value === 'number') nowMs = value;
  else nowMs = Date.now();
  return Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
}

/* ------------------------------------------------------------------ *
 * BridgeHealth snapshot awareness (uncredentialed, bounded, cached)
 * ------------------------------------------------------------------ */

const bridgeHealthCache = new Map();

export function clearBridgeHealthCache() {
  bridgeHealthCache.clear();
}

function normalizeWorkspaceKey(value) {
  let text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return '';
  if (text.startsWith('~')) text = path.join(os.homedir(), text.slice(1));
  try {
    text = path.resolve(text);
  } catch {
    // Keep raw text when path resolution fails.
  }
  text = text.replace(/\\/g, '/');
  if (text.length > 1) text = text.replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(text) || process.platform === 'win32') text = text.toLowerCase();
  return text;
}

function workspacePathMatches(candidate, cwd) {
  const normalizedCandidate = normalizeWorkspaceKey(candidate);
  const normalizedCwd = normalizeWorkspaceKey(cwd);
  if (normalizedCandidate === '' || normalizedCwd === '') return false;
  if (normalizedCwd === normalizedCandidate) return true;
  return normalizedCwd.startsWith(`${normalizedCandidate}/`);
}

function snapshotTimeToMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.floor(value * 1000) : Math.floor(value);
  }
  const text = String(value).trim();
  if (text === '') return null;
  const numeric = Number(text);
  if (Number.isFinite(numeric) && /^-?\d+(?:\.\d+)?$/.test(text)) {
    return numeric < 1e12 ? Math.floor(numeric * 1000) : Math.floor(numeric);
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBridgeHealthSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (
    raw.unknown === true ||
    raw.authRejected === true ||
    raw.probeUnknown === true ||
    raw.code === 'DSH_BRIDGE_UNKNOWN' ||
    raw.code === 'DSH_BRIDGE_UNAUTHORIZED' ||
    raw.code === 'DSH_BRIDGE_FORBIDDEN'
  ) {
    return null;
  }
  const hasRootHealthFields =
    Object.prototype.hasOwnProperty.call(raw, 'reachable') ||
    Object.prototype.hasOwnProperty.call(raw, 'offline') ||
    Object.prototype.hasOwnProperty.call(raw, 'readonlyAvailable') ||
    Object.prototype.hasOwnProperty.call(raw, 'workspaceAuthorized');
  const snapshot =
    raw.health && typeof raw.health === 'object' && !Array.isArray(raw.health) && !hasRootHealthFields
      ? raw.health
      : raw;
  const reachable = !(
    snapshot.reachable === false ||
    snapshot.online === false ||
    snapshot.connected === false ||
    snapshot.offline === true ||
    snapshot.status === 'offline' ||
    snapshot.ok === false ||
    snapshot.code === 'DSH_BRIDGE_OFFLINE' ||
    snapshot.code === 'BRIDGE_OFFLINE' ||
    snapshot.errorCode === 'DSH_BRIDGE_OFFLINE' ||
    snapshot.errorCode === 'BRIDGE_OFFLINE'
  );
  const readonlyRaw =
    snapshot.readonlyAvailable ??
    snapshot.readOnlyAvailable ??
    snapshot.readonly_available ??
    snapshot.capabilities?.readonly ??
    snapshot.capabilities?.readonlyAvailable ??
    snapshot.readonly?.available;
  const readonlyAvailable = readonlyRaw !== false;
  return {
    raw: snapshot,
    reachable,
    readonlyAvailable,
    bootId: firstString(
      snapshot.bootId,
      snapshot.boot_id,
      snapshot.bridgeBootId,
      snapshot.bridge_boot_id,
      snapshot.boot,
    ),
    clientId: firstString(snapshot.clientId, snapshot.client_id),
    expiresAt: snapshotTimeToMs(
      snapshot.expiresAt ?? snapshot.expires_at ?? snapshot.expiry ?? snapshot.validUntil,
    ),
  };
}

function isUnregisteredWorkspaceEntry(entry) {
  if (typeof entry === 'string') {
    return entry.toUpperCase().includes('WORKSPACE_UNREGISTERED') || /unregistered/i.test(entry);
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const codes = [
    entry.code,
    entry.errorCode,
    entry.error_code,
    entry.reasonCode,
    entry.status,
    entry.state,
    entry.reason,
    entry.error && typeof entry.error === 'object' ? entry.error.code : '',
  ];
  if (codes.some((code) => typeof code === 'string' && code.toUpperCase().includes('WORKSPACE_UNREGISTERED'))) {
    return true;
  }
  return (
    entry.workspaceAuthorized === false ||
    entry.workspaceRegistered === false ||
    entry.authorized === false ||
    entry.registered === false
  );
}

function isWorkspaceUnregisteredInSnapshot(snapshot, cwd) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const rootStrings = [
    snapshot.code,
    snapshot.errorCode,
    snapshot.error_code,
    snapshot.workspaceCode,
    snapshot.reasonCode,
    typeof snapshot.error === 'string' ? snapshot.error : '',
    typeof snapshot.error === 'object' && snapshot.error ? snapshot.error.code : '',
  ];
  if (rootStrings.some((value) => typeof value === 'string' && value.toUpperCase().includes('WORKSPACE_UNREGISTERED'))) {
    return true;
  }
  if (
    snapshot.workspaceAuthorized === false ||
    snapshot.workspaceRegistered === false ||
    snapshot.unregistered === true
  ) {
    return true;
  }
  const statuses = [snapshot.workspace, snapshot.currentWorkspace];
  for (const status of statuses) {
    if (!status || typeof status !== 'object' || Array.isArray(status)) continue;
    const declaredCwd = firstString(status.cwd, status.path, status.workspaceRoot, status.root);
    if (declaredCwd !== '' && !workspacePathMatches(declaredCwd, cwd) && !workspacePathMatches(cwd, declaredCwd)) {
      continue;
    }
    if (isUnregisteredWorkspaceEntry(status)) return true;
  }
  for (const listName of ['unregisteredWorkspaces', 'unregisteredCwds', 'unregisteredPaths']) {
    const list = snapshot[listName];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        if (workspacePathMatches(item, cwd)) return true;
      } else if (item && typeof item === 'object') {
        const itemCwd = firstString(item.cwd, item.path, item.workspaceRoot, item.root);
        if (itemCwd !== '' && workspacePathMatches(itemCwd, cwd)) return true;
      }
    }
  }
  for (const mapName of ['workspaces', 'workspaceStatus', 'workspaceHealth', 'cwdStatus', 'workspaceStates']) {
    const map = snapshot[mapName];
    if (!map || typeof map !== 'object') continue;
    if (Array.isArray(map)) {
      for (const entry of map) {
        if (!entry || typeof entry !== 'object') continue;
        const entryCwd = firstString(entry.cwd, entry.path, entry.workspaceRoot, entry.root);
        if (entryCwd !== '' && workspacePathMatches(entryCwd, cwd) && isUnregisteredWorkspaceEntry(entry)) {
          return true;
        }
      }
      continue;
    }
    for (const [key, entry] of Object.entries(map)) {
      if (!workspacePathMatches(key, cwd)) continue;
      if (isUnregisteredWorkspaceEntry(entry)) return true;
    }
  }
  return false;
}

function buildBridgeHealthResult(snapshot, context, meta = {}) {
  const workspaceUnregistered = isWorkspaceUnregisteredInSnapshot(snapshot.raw, context.workspace);
  const expiresAt = snapshot.expiresAt;
  const expired = meta.expired === true || (expiresAt !== null && expiresAt <= context.nowMs);
  const base = {
    reachable: snapshot.reachable,
    readonlyAvailable: snapshot.readonlyAvailable,
    workspaceAuthorized: !workspaceUnregistered,
    workspaceUnregistered,
    bootId: snapshot.bootId,
    clientId: snapshot.clientId,
    expiresAt,
    source: typeof meta.source === 'string' ? meta.source : 'unknown',
    cached: meta.cached === true,
    file: typeof meta.file === 'string' ? meta.file : '',
  };
  // Validity comes first: an expired snapshot is stale evidence, never direct
  // offline evidence. Stale resolves to unknown (failOpen=false) and prefers
  // the lightweight probe instead of weakening the economy guard.
  if (expired) {
    return {
      ...base,
      ok: true,
      available: true,
      failOpen: false,
      reason: 'stale',
      status: 'unknown',
      expired: true,
      stale: true,
    };
  }
  let reason = 'healthy';
  let failOpen = false;
  if (!snapshot.reachable) {
    reason = 'offline';
    failOpen = true;
  } else if (snapshot.readonlyAvailable === false) {
    reason = 'readonly-unavailable';
    failOpen = true;
  } else if (workspaceUnregistered) {
    reason = 'workspace-unregistered';
    failOpen = true;
  }
  return {
    ...base,
    ok: !failOpen,
    available: !failOpen,
    failOpen,
    reason,
    status: failOpen ? 'unavailable' : 'healthy',
    expired: false,
    stale: false,
  };
}

function unknownBridgeHealthResult(client, source = 'none', meta = {}) {
  return {
    ok: true,
    available: true,
    failOpen: false,
    reason: typeof meta.reason === 'string' ? meta.reason : 'unknown',
    status: 'unknown',
    reachable: meta.reachable ?? null,
    readonlyAvailable: meta.readonlyAvailable ?? null,
    workspaceAuthorized: null,
    workspaceUnregistered: false,
    bootId: typeof meta.bootId === 'string' ? meta.bootId : '',
    clientId: client,
    expiresAt: Number.isFinite(meta.expiresAt) ? meta.expiresAt : null,
    source,
    cached: meta.cached === true,
    expired: meta.expired === true,
    stale: meta.stale === true,
    file: typeof meta.file === 'string' ? meta.file : '',
  };
}

function offlineBridgeHealthResult(client, source, meta = {}) {
  return {
    ok: false,
    available: false,
    failOpen: true,
    reason: typeof meta.reason === 'string' ? meta.reason : 'offline',
    status: 'unavailable',
    reachable: false,
    readonlyAvailable: null,
    workspaceAuthorized: null,
    workspaceUnregistered: false,
    bootId: '',
    clientId: client,
    expiresAt: null,
    source,
    cached: meta.cached === true,
    expired: meta.expired === true,
    stale: false,
    file: typeof meta.file === 'string' ? meta.file : '',
  };
}

function isDisabledHealthFileValue(value) {
  return (
    typeof value === 'string' &&
    ['off', '0', 'false', 'no', 'disabled', 'none'].includes(value.trim().toLowerCase())
  );
}

function healthFileCandidates(options, env, homeDir) {
  if (
    options.healthFile === false ||
    options.bridgeHealthFile === false ||
    isDisabledHealthFileValue(options.healthFile) ||
    isDisabledHealthFileValue(options.bridgeHealthFile) ||
    isDisabledHealthFileValue(env?.DSH_BRIDGE_HEALTH_FILE)
  ) {
    return [];
  }
  const candidates = [];
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '' || isDisabledHealthFileValue(value)) return;
    try {
      candidates.push(path.resolve(value.trim()));
    } catch {
      // Ignore unusable override.
    }
  };
  push(options.healthFile);
  push(options.bridgeHealthFile);
  push(env?.DSH_BRIDGE_HEALTH_FILE);
  push(env?.DSH_BRIDGE_HEALTH_SNAPSHOT_FILE);
  push(env?.DSH_BRIDGE_HEALTH_SNAPSHOT_PATH);
  push(env?.DSH_BRIDGE_HEALTH_PATH);
  push(env?.DSH_HEALTH_FILE);
  const dshHome = firstString(env?.DSH_BRIDGE_DSH_HOME, env?.DSH_HOME);
  if (dshHome !== '') {
    push(path.join(path.resolve(dshHome), 'bridge-health.json'));
    push(path.join(path.resolve(dshHome), 'health.json'));
  }
  const explicitDiscovery = firstString(
    env?.DSH_CODEX_CLIENT_FILE,
    env?.DSH_AGY_CLIENT_FILE,
    env?.DSH_BRIDGE_CLIENT_FILE,
  );
  if (explicitDiscovery !== '') {
    push(path.join(path.dirname(path.resolve(explicitDiscovery)), 'bridge-health.json'));
  }
  if (options.skipDefaultHealthFile !== true) {
    if (homeDir !== '') push(path.join(homeDir, '.dsh', 'bridge-health.json'));
  }
  const seen = new Set();
  return candidates.filter((file) => {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readHealthSnapshotFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.trim() === '') return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { parsed, signature: `${stat.mtimeMs}:${stat.size}` };
  } catch {
    return null;
  }
}

function readHealthCache(key, nowMs) {
  const entry = bridgeHealthCache.get(key);
  if (!entry) return null;
  if (nowMs < entry.at || nowMs - entry.at >= entry.ttlMs) {
    bridgeHealthCache.delete(key);
    return null;
  }
  return { ...entry.result, cached: true };
}

function writeHealthCache(key, result, nowMs) {
  if (!result || result.stale === true) return;
  let ttlMs = result.failOpen ? BRIDGE_HEALTH_NEGATIVE_TTL_MS : BRIDGE_HEALTH_POSITIVE_TTL_MS;
  if (Number.isFinite(result.expiresAt) && result.expiresAt > nowMs) {
    ttlMs = Math.min(ttlMs, Math.max(1, result.expiresAt - nowMs));
  }
  if (!(ttlMs > 0)) return;
  if (bridgeHealthCache.size > 128) bridgeHealthCache.clear();
  bridgeHealthCache.set(key, { at: nowMs, ttlMs, result: { ...result } });
}

const BRIDGE_HEALTH_SHAPE_KEYS = [
  'reachable',
  'online',
  'connected',
  'offline',
  'readonlyAvailable',
  'readOnlyAvailable',
  'readonly_available',
  'workspaceAuthorized',
  'workspaceRegistered',
  'unregistered',
  'bootId',
  'boot_id',
  'bridgeBootId',
  'bridge_boot_id',
  'expiresAt',
  'expires_at',
  'expiry',
  'validUntil',
  'workspaces',
  'workspaceStatus',
  'workspaceHealth',
  'workspaceStates',
  'unregisteredWorkspaces',
  'unregisteredCwds',
  'unregisteredPaths',
  'capabilities',
  'readonly',
];

function hasBridgeHealthShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const snapshot =
    raw.health && typeof raw.health === 'object' && !Array.isArray(raw.health) ? raw.health : raw;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  for (const key of BRIDGE_HEALTH_SHAPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(snapshot, key)) return true;
  }
  return (
    typeof snapshot.status === 'string' &&
    ['healthy', 'ok', 'online', 'offline', 'degraded', 'unavailable', 'unknown'].includes(
      snapshot.status.trim().toLowerCase(),
    )
  );
}

function isProbeAuthRejected(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.authRejected === true || raw.unauthorized === true) return true;
  const code = firstString(raw.code, raw.errorCode, raw.error_code);
  if (code === 'DSH_BRIDGE_UNAUTHORIZED' || code === 'DSH_BRIDGE_FORBIDDEN') return true;
  return raw.statusCode === 401 || raw.statusCode === 403 || raw.httpStatus === 401 || raw.httpStatus === 403;
}

function isProbeUnknownMarker(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (isProbeAuthRejected(raw)) return true;
  if (raw.unknown === true || raw.probeUnknown === true || raw.probe === 'unknown') return true;
  return firstString(raw.code, raw.errorCode, raw.error_code) === 'DSH_BRIDGE_UNKNOWN';
}

function isExplicitOfflineProbe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const code = firstString(raw.code, raw.errorCode, raw.error_code);
  return (
    raw.reachable === false ||
    raw.online === false ||
    raw.connected === false ||
    raw.offline === true ||
    raw.status === 'offline' ||
    raw.ok === false ||
    code === 'DSH_BRIDGE_OFFLINE' ||
    code === 'BRIDGE_OFFLINE' ||
    code === 'DSH_BRIDGE_TIMEOUT' ||
    code === 'DSH_BRIDGE_UNREACHABLE'
  );
}

function classifyProbeValue(probed, client, context, meta = {}) {
  const source = typeof meta.source === 'string' ? meta.source : 'probe';
  const cached = meta.cached === true;
  if (probed === false) return offlineBridgeHealthResult(client, source, { cached });
  if (
    probed === null ||
    probed === undefined ||
    typeof probed !== 'object' ||
    Array.isArray(probed) ||
    typeof probed.then === 'function'
  ) {
    return unknownBridgeHealthResult(client, source, { cached, reason: 'unknown' });
  }
  if (isProbeAuthRejected(probed)) {
    return unknownBridgeHealthResult(client, source, { cached, reason: 'auth-rejected' });
  }
  if (isProbeUnknownMarker(probed)) {
    return unknownBridgeHealthResult(client, source, { cached, reason: 'unknown' });
  }
  if (isExplicitOfflineProbe(probed)) {
    return offlineBridgeHealthResult(client, source, { cached });
  }
  if (!hasBridgeHealthShape(probed)) {
    return unknownBridgeHealthResult(client, source, { cached, reason: 'unknown' });
  }
  const snapshot = parseBridgeHealthSnapshot(probed);
  if (!snapshot) return unknownBridgeHealthResult(client, source, { cached, reason: 'unknown' });
  return buildBridgeHealthResult(snapshot, context, { source, cached });
}

function pickSyncProbe(options) {
  for (const key of ['probe', 'probeBridgeHealth', 'probeHealth']) {
    if (typeof options[key] === 'function') return options[key];
  }
  return null;
}

function bypassHealthCacheEnabled(opts) {
  return opts.bypassHealthCache === true || opts.bypassCache === true;
}

function runSyncHealthProbe(probe, opts, env, client, workspace, context, meta = {}) {
  const discovery = resolveHealthDiscovery(env, context.homeDir, opts);
  const discoveryKey = discovery
    ? `${discovery.file}|${discovery.signature}|${discovery.bootId}|${discovery.host}:${discovery.port}`
    : 'no-discovery';
  const snapshot = meta.snapshot || null;
  const probeKey = `${client}|${normalizeWorkspaceKey(workspace)}|snap:${
    snapshot ? `${snapshot.bootId}:${meta.signature || ''}` : ''
  }|${discoveryKey}|probe`;
  const bypass = bypassHealthCacheEnabled(opts);
  if (!bypass) {
    const cached = readHealthCache(probeKey, context.nowMs);
    if (cached) return cached;
  }
  let probed = null;
  try {
    probed = probe({
      env,
      client,
      workspace,
      cwd: workspace,
      timeoutMs: BRIDGE_HEALTH_PROBE_TIMEOUT_MS,
    });
  } catch {
    probed = null;
  }
  const result = classifyProbeValue(probed, client, context, {
    source: typeof meta.source === 'string' ? meta.source : 'probe',
    cached: false,
  });
  if (!bypass) writeHealthCache(probeKey, result, context.nowMs);
  return result;
}

/**
 * Resolve a bounded, uncredentialed BridgeHealth view. Explicitly injected
 * snapshots win; otherwise a local snapshot file is read (no credentials); if
 * neither exists an optional synchronous probe callback may be supplied.
 * Unknown health (no evidence at all) never weakens the economy guard.
 *
 * @param {Record<string, any>} [options]
 */
export function resolveBridgeHealth(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = resolveNowMs(opts.now);
  const client = firstString(opts.client, 'codex') || 'codex';
  const workspace = firstString(
    opts.workspace,
    opts.cwd,
    env.DSH_BRIDGE_WORKSPACE,
    env.DSH_BRIDGE_CURRENT_WORKSPACE,
  );
  const homeDir = firstString(opts.homeDir, env.HOME, env.USERPROFILE, os.homedir());
  const context = { workspace, nowMs, homeDir };
  const probe = pickSyncProbe(opts);
  const bypass = bypassHealthCacheEnabled(opts);

  let explicit = opts.bridgeHealth ?? opts.health ?? opts.healthSnapshot;
  if (typeof explicit === 'string') {
    try {
      explicit = JSON.parse(explicit);
    } catch {
      explicit = null;
    }
  }
  if (!explicit && typeof env.DSH_BRIDGE_HEALTH_JSON === 'string' && env.DSH_BRIDGE_HEALTH_JSON.trim() !== '') {
    try {
      explicit = JSON.parse(env.DSH_BRIDGE_HEALTH_JSON);
    } catch {
      explicit = null;
    }
  }
  if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) {
    if (isProbeAuthRejected(explicit)) {
      return unknownBridgeHealthResult(client, 'injected', { reason: 'auth-rejected' });
    }
    if (isProbeUnknownMarker(explicit)) {
      return unknownBridgeHealthResult(client, 'injected', { reason: 'unknown' });
    }
    const snapshot = parseBridgeHealthSnapshot(explicit);
    if (snapshot) {
      const result = buildBridgeHealthResult(snapshot, context, { source: 'injected' });
      if (result.stale === true && probe) {
        const probed = runSyncHealthProbe(probe, opts, env, client, workspace, context, {
          snapshot,
          signature: 'injected',
        });
        if (probed) return probed;
      }
      return result;
    }
    return unknownBridgeHealthResult(client, 'injected');
  }

  let staleSnapshotResult = null;
  for (const file of healthFileCandidates(opts, env, homeDir)) {
    const loaded = readHealthSnapshotFile(file);
    if (!loaded) continue;
    const snapshot = parseBridgeHealthSnapshot(loaded.parsed);
    if (!snapshot) continue;
    const key = `${client}|${normalizeWorkspaceKey(workspace)}|${snapshot.bootId}|${file}|${loaded.signature}`;
    if (!bypass) {
      const cached = readHealthCache(key, nowMs);
      if (cached) {
        if (cached.stale === true && probe) {
          const probed = runSyncHealthProbe(probe, opts, env, client, workspace, context, {
            snapshot,
            signature: loaded.signature,
          });
          if (probed) return probed;
        }
        return cached;
      }
    }
    const result = buildBridgeHealthResult(
      snapshot,
      context,
      { source: 'snapshot', cached: false, file },
    );
    if (result.stale === true) {
      if (!staleSnapshotResult) staleSnapshotResult = result;
      // Stale snapshots prefer the lightweight probe; only an inconclusive or
      // absent probe leaves the stale/unknown result in place.
      if (probe) {
        const probed = runSyncHealthProbe(probe, opts, env, client, workspace, context, {
          snapshot,
          signature: loaded.signature,
        });
        if (probed) return probed;
      }
      continue;
    }
    if (!bypass) writeHealthCache(key, result, nowMs);
    return result;
  }

  if (staleSnapshotResult) return staleSnapshotResult;
  if (probe) {
    const probed = runSyncHealthProbe(probe, opts, env, client, workspace, context, {});
    if (probed) return probed;
  }
  return unknownBridgeHealthResult(client, 'none');
}

function sanitizeLoopbackHost(value) {
  const raw = firstString(value, '127.0.0.1').replace(/^\[|\]$/g, '');
  const lower = raw.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(lower)) return '';
  return lower;
}

function resolveHealthDiscovery(env, homeDir, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.discoveryFile === false || opts.discovery === false || opts.skipDiscovery === true) {
    return null;
  }
  const explicit = firstString(
    env?.DSH_CODEX_CLIENT_FILE,
    env?.DSH_AGY_CLIENT_FILE,
    env?.DSH_BRIDGE_DISCOVERY_FILE,
  );
  const candidates = [];
  const pushFile = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    try {
      candidates.push(path.resolve(value.trim()));
    } catch {
      // Ignore unusable discovery path.
    }
  };
  pushFile(explicit);
  const discoveryDirRaw = firstString(opts.discoveryDir, env?.DSH_BRIDGE_DISCOVERY_DIR);
  if (discoveryDirRaw !== '') {
    let dir = '';
    try {
      dir = path.resolve(discoveryDirRaw);
    } catch {
      // Ignore unusable discoveryDir.
    }
    if (dir !== '') {
      pushFile(path.join(dir, 'dsh-codex-client.json'));
      pushFile(path.join(dir, 'dsh-agy-client.json'));
    }
  } else if (opts.skipDefaultDiscovery !== true) {
    const dshHome = firstString(env?.DSH_BRIDGE_DSH_HOME, env?.DSH_HOME);
    if (dshHome !== '') {
      let base = '';
      try {
        base = path.resolve(dshHome);
      } catch {
        // Ignore unusable DSH_HOME.
      }
      if (base !== '') {
        pushFile(path.join(base, 'dsh-codex-client.json'));
        pushFile(path.join(base, 'dsh-agy-client.json'));
      }
    }
    if (homeDir !== '') {
      let base = '';
      try {
        base = path.resolve(homeDir);
      } catch {
        // Ignore unusable homeDir.
      }
      if (base !== '') {
        pushFile(path.join(base, '.dsh', 'dsh-codex-client.json'));
        pushFile(path.join(base, '.dsh', 'dsh-agy-client.json'));
      }
    }
  }
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const host = sanitizeLoopbackHost(parsed.host);
      if (host === '') continue;
      return {
        file,
        host,
        port,
        clientId: firstString(parsed.clientId, parsed.client_id, 'codex'),
        bootId: firstString(parsed.bootId, parsed.boot_id),
        signature: `${stat.mtimeMs}:${stat.size}`,
      };
    } catch {
      // Try the next discovery candidate.
    }
  }
  return null;
}

function httpGetJson(host, port, requestPath, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    let req;
    try {
      req = http.request(
        {
          hostname: host,
          port,
          path: requestPath,
          method: 'GET',
          headers: { accept: 'application/json', connection: 'close' },
          agent: false,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () => {
            const status = Number(res.statusCode) || 0;
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              parsed = null;
            }
            finish({ status, parsed });
          });
          res.on('error', () => finish({ status: 0, parsed: null, error: true }));
        },
      );
      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {
          // Ignore destroy errors.
        }
        finish({ status: 0, parsed: null, timeout: true });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      req.on('error', () => {
        clearTimeout(timer);
        finish({ status: 0, parsed: null, error: true });
      });
      req.end();
    } catch {
      finish({ status: 0, parsed: null, error: true });
    }
  });
}

/**
 * Lightweight 200-500ms uncredentialed probe used only when no local snapshot
 * exists. Returns a snapshot object or null when the probe is inconclusive.
 */
export async function probeBridgeHealth(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homeDir = firstString(opts.homeDir, env.HOME, env.USERPROFILE, os.homedir());
  const client = firstString(opts.client, 'codex') || 'codex';
  const workspace = firstString(opts.workspace, opts.cwd, env.DSH_BRIDGE_WORKSPACE);
  const requestedTimeout = Number(opts.timeoutMs);
  const timeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.max(50, Math.min(BRIDGE_HEALTH_PROBE_TIMEOUT_MS, Math.floor(requestedTimeout)))
      : BRIDGE_HEALTH_PROBE_TIMEOUT_MS;
  const discovery = resolveHealthDiscovery(env, homeDir, opts);
  if (!discovery) return null;
  const explicitPath = firstString(env.DSH_BRIDGE_HEALTH_PATH);
  const paths = [];
  if (explicitPath !== '' && explicitPath.startsWith('/')) paths.push(explicitPath);
  else paths.push('/v1/health', '/bridge/health');
  const query = `?client=${encodeURIComponent(client)}&cwd=${encodeURIComponent(workspace)}`;
  const deadline = Date.now() + timeoutMs;
  for (const healthPath of paths) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const response = await httpGetJson(
      discovery.host,
      discovery.port,
      `${healthPath}${query}`,
      remaining,
    );
    if (response.status === 0) {
      // Transport failure (connection refused / reset / timeout) is explicit
      // unavailability evidence and may fail-open.
      return { reachable: false, code: 'DSH_BRIDGE_OFFLINE' };
    }
    if (response.status === 401 || response.status === 403) {
      return { unknown: true, authRejected: true, statusCode: response.status };
    }
    if (response.status === 404) continue;
    if (response.status >= 200 && response.status < 300) {
      const parsed = response.parsed;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        hasBridgeHealthShape(parsed)
      ) {
        return parsed;
      }
      // Reachable HTTP but incompatible protocol shape is unknown evidence,
      // never offline evidence.
      continue;
    }
    // 5xx / other status: the peer answered HTTP, so health is unknown.
    continue;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Startup document exemption (trusted plugin install directories only)
 * ------------------------------------------------------------------ */

function pathKeyForCompare(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(root, target) {
  const rel = path.relative(pathKeyForCompare(root), pathKeyForCompare(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function canonicalPath(filePath) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(filePath)
      : fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function resolveDocHomeDir(env, homeOverride) {
  return firstString(
    homeOverride,
    env?.HOME,
    env?.USERPROFILE,
    env?.HOMEDRIVE && env?.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : '',
    os.homedir(),
  );
}

function resolveTrustedStartupDocRoots(env, homeOverride) {
  const roots = [];
  const homes = new Set();
  for (const candidate of [homeOverride, env?.HOME, env?.USERPROFILE, os.homedir()]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    try {
      homes.add(path.resolve(candidate.trim()));
    } catch {
      // Ignore invalid home candidate.
    }
  }
  for (const home of homes) {
    roots.push(path.join(home, '.codex', 'plugins'));
    roots.push(path.join(home, '.gemini', 'config', 'plugins'));
    roots.push(path.join(home, '.agents', 'skills'));
  }
  const codexHome = firstString(env?.CODEX_HOME);
  if (codexHome !== '') {
    try {
      roots.push(path.join(path.resolve(codexHome), 'plugins'));
      roots.push(path.join(path.resolve(codexHome), 'skills'));
    } catch {
      // Ignore invalid CODEX_HOME.
    }
  }
  const agyHome = firstString(env?.DSH_BRIDGE_AGY_HOME);
  if (agyHome !== '') {
    try {
      roots.push(path.join(path.resolve(agyHome), 'plugins'));
    } catch {
      // Ignore invalid DSH_BRIDGE_AGY_HOME.
    }
  }
  const extra = firstString(env?.DSH_ECONOMY_TRUSTED_DOC_ROOTS);
  if (extra !== '') {
    for (const piece of extra.split(process.platform === 'win32' ? ';' : path.delimiter)) {
      if (piece.trim() !== '') {
        try {
          roots.push(path.resolve(piece.trim()));
        } catch {
          // Ignore invalid extra root.
        }
      }
    }
  }
  const seen = new Set();
  return roots.filter((root) => {
    const key = pathKeyForCompare(root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function createStartupDocContext(env, options) {
  const homeDir = resolveDocHomeDir(env, options?.homeDir);
  return {
    env,
    homeDir,
    roots: resolveTrustedStartupDocRoots(env, options?.homeDir),
  };
}

function isTrustedStartupDocPath(resolvedPath, docContext) {
  if (typeof resolvedPath !== 'string' || resolvedPath.trim() === '') return false;
  if (!docContext || !Array.isArray(docContext.roots)) return false;
  const target = path.resolve(resolvedPath);
  const baseName = path.basename(target).toLowerCase();
  if (!TRUSTED_STARTUP_DOC_NAMES.includes(baseName)) return false;
  const targetCanonical = canonicalPath(target);
  for (const root of docContext.roots) {
    const rootResolved = path.resolve(root);
    if (!isPathInside(rootResolved, target)) continue;
    const rootCanonical = canonicalPath(rootResolved);
    if (isPathInside(rootCanonical, targetCanonical)) return true;
    // A symlink inside the trusted root pointing outside must never inherit
    // the startup-document exemption.
  }
  return false;
}

function isStartupDocOnlyCommand(command, cwd, docContext) {
  if (!docContext) return false;
  const segments = splitCommandSegments(command);
  const targetPaths = [];
  for (const segment of segments) {
    const segmentText = segment.text;
    for (const regex of [CONTENT_READ_RE, SLICE_READ_RE]) {
      for (const match of countMatches(regex, segmentText)) {
        const start = match.index + match[0].length;
        for (const target of extractReadTargets(segmentText, start)) {
          const resolved = resolveTargetPath(target, cwd, docContext.homeDir);
          if (resolved) targetPaths.push(resolved);
        }
      }
    }
  }
  if (targetPaths.length === 0) return false;
  return targetPaths.every((target) => isTrustedStartupDocPath(target, docContext));
}

/* ------------------------------------------------------------------ *
 * Security denials (never weakened by BridgeHealth fail-open)
 * ------------------------------------------------------------------ */

const CREDENTIAL_PATH_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/,
  /(?:^|\/)\.aws\/credentials$/,
  /(?:^|\/)\.netrc$/,
  /(?:^|\/)\.git-credentials$/,
  /(?:^|\/)\.kube\/config$/,
  /(?:^|\/)\.docker\/config\.json$/,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,
  /(?:^|\/)credentials\.json$/,
  /(?:^|\/)secrets\.json$/,
];

function looksLikeUncPath(text) {
  return /^(?:\\\\[^\\?]|\/\/[^/])/.test(String(text || '').trim());
}

function detectSecurityDeny(command, cwd, env, homeDir) {
  const tokens = extractPathLikeTokens(command);
  for (const token of tokens) {
    if (looksLikeUncPath(token)) {
      return {
        code: 'security-unc-path',
        detail: `检测到 UNC 网络路径读取 ${token}，按安全策略拒绝（BridgeHealth Fail-Open 不会放宽此限制）。`,
      };
    }
    const resolved = resolveTargetPath(token, cwd, homeDir);
    if (!resolved) continue;
    const normalized = resolved.replace(/\\/g, '/').toLowerCase();
    if (CREDENTIAL_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
      return {
        code: 'security-credential-read',
        detail: '检测到凭据敏感路径读取，按安全策略拒绝（BridgeHealth Fail-Open 不会放宽此限制）。',
      };
    }
  }
  return null;
}

function turnKeyFor(sessionId, turnId, inputCwd, nowMs = Date.now()) {
  const explicitTurn = typeof turnId === 'string' ? turnId.trim() : '';
  let turnPart = '';
  let expiresAt = null;
  if (explicitTurn !== '' && explicitTurn !== 'no-turn') {
    turnPart = explicitTurn;
  } else {
    const windowMs = NO_TURN_WINDOW_MS;
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    // Missing turn_id must never share a long-lived `no-turn` bucket across
    // turns/processes; isolate by process and short time window, auto-expire.
    turnPart = `no-turn@${windowStart}:p${process.pid}`;
    expiresAt = windowStart + windowMs;
  }
  let key = '';
  if (sessionId) key = `${sessionId}::${turnPart}`;
  else {
    const hash = hashCwdForSessionKey(inputCwd);
    if (hash !== '') key = `cwd:${hash}::${turnPart}`;
  }
  return { key, expiresAt };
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

  const inputCwd = firstString(data.cwd, data.workdir, data.working_directory, options.cwd);
  const cwd = inputCwd || process.cwd();
  const nowMs = resolveNowMs(options.now);
  const docContext = createStartupDocContext(env, options);

  const deny = (code, detail) => {
    const reason = `${detail} ${GUARD_REASON}`;
    return { decision: 'deny', code, reason, hookOutput: buildDenyOutput(reason) };
  };

  // Security denies (credentials / UNC) are evaluated before and are never
  // weakened by BridgeHealth fail-open; only economy intercepts are lifted.
  const securityDeny = detectSecurityDeny(command, cwd, env, docContext.homeDir);
  if (securityDeny) {
    return deny(securityDeny.code, securityDeny.detail);
  }

  const bridgeHealth = resolveBridgeHealth({
    env,
    client: 'codex',
    workspace: cwd,
    now: nowMs,
    bridgeHealth: options.bridgeHealth ?? options.health ?? options.healthSnapshot,
    healthFile: options.healthFile ?? options.bridgeHealthFile,
    probe: options.probe ?? options.probeBridgeHealth ?? options.probeHealth,
    bypassHealthCache: options.bypassBridgeHealthCache === true,
    bypassCache: options.bypassBridgeHealthCache === true,
    homeDir: options.homeDir,
    skipDefaultHealthFile: options.skipDefaultHealthFile === true,
    skipDefaultDiscovery: options.skipDefaultDiscovery === true,
    discoveryDir: options.discoveryDir,
    discoveryFile: options.discoveryFile,
  });
  if (bridgeHealth.failOpen) {
    const failOpenCode =
      bridgeHealth.reason === 'offline'
        ? 'bridge-offline-fail-open'
        : bridgeHealth.reason === 'readonly-unavailable'
          ? 'bridge-readonly-unavailable-fail-open'
          : 'bridge-workspace-unregistered-fail-open';
    return allow(failOpenCode, { bridgeHealth, bridgeFailOpen: true });
  }

  const maxReadBytes =
    Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0
      ? options.maxReadBytes
      : readIntegerEnv(env, 'DSH_ECONOMY_MAX_READ_BYTES', DEFAULT_MAX_READ_BYTES, 1);
  const maxReadsPerTurn =
    Number.isInteger(options.maxReadsPerTurn) && options.maxReadsPerTurn >= 0
      ? options.maxReadsPerTurn
      : readIntegerEnv(env, 'DSH_ECONOMY_MAX_READS_PER_TURN', DEFAULT_MAX_READS_PER_TURN, 0);

  const bigFile = detectBigFileRead(command, cwd, maxReadBytes, docContext);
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
    if (isStartupDocOnlyCommand(command, cwd, docContext)) {
      return allow('read-scan-allowed', { startupDocExempt: true });
    }
    const sessionId = firstString(
      data.session_id,
      data.sessionId,
      data.session,
      data.conversation_id,
      data.conversationId,
    );
    const turnId = firstString(data.turn_id, data.turnId, data.turn);
    const turn = turnKeyFor(sessionId, turnId, inputCwd, nowMs);
    if (turn.key === '') return allow('read-scan-allowed');
    const count = bumpTurnReadCount(turn.key, { ...options, now: nowMs }, turn.expiresAt);
    if (count !== null && count > maxReadsPerTurn) {
      return deny(
        'turn-read-limit',
        `本 Turn 本地读/扫命令累计第 ${count} 次（上限 ${maxReadsPerTurn} 次）。`,
      );
    }
    return allow('read-scan-allowed', count === null ? {} : { readCount: count });
  }

  return allow('allowed', { bridgeHealth });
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

async function runCli() {
  let output = {};
  try {
    if (isGuardDisabled(process.env) || process.stdin.isTTY) {
      process.stdout.write('{}');
      return;
    }
    const raw = fs.readFileSync(0, 'utf8');
    let cwd = '';
    try {
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') {
        cwd = firstString(parsed.cwd, parsed.workdir, parsed.working_directory);
      }
    } catch {
      // Malformed payload will fail open inside handleRawInput.
    }
    let bridgeHealth;
    try {
      const preHealth = resolveBridgeHealth({ env: process.env, client: 'codex', workspace: cwd });
      const preferProbe = preHealth.source === 'none' || preHealth.stale === true || preHealth.reason === 'stale';
      if (preferProbe && process.env.DSH_ECONOMY_HEALTH_PROBE !== 'off') {
        const probed = await probeBridgeHealth({ env: process.env, client: 'codex', workspace: cwd });
        if (probed) bridgeHealth = probed;
        else if (preHealth.stale === true) bridgeHealth = preHealth;
      } else if (preHealth.stale === true) {
        bridgeHealth = preHealth;
      }
    } catch {
      // Health probing is advisory and strictly fail-open.
    }
    output =
      handleRawInput(raw, { env: process.env, bridgeHealth }).output || {};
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

if (isEntryPoint) {
  void runCli();
}
