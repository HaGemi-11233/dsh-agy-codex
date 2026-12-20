#!/usr/bin/env node
/**
 * audit-rollout.mjs — zero-dependency local Codex rollout economy audit.
 *
 * Scans Codex `rollout-*.jsonl` files (default: `<home>/.codex/sessions`)
 * and reports session count, turns, context peak tokens, cache hit rate,
 * tool-call / wait frequencies, and the sessions that crossed the 65k soft
 * warning or 120k hard stop watermark.
 *
 * Pure zero-dependency ESM (Node built-ins only). Core parsing/aggregation
 * helpers are exported for direct unit-test imports; the CLI supports:
 *   --file <path>  --dir <dir>  --days <N>  --json  --help
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUDIT_WATERMARKS = Object.freeze({
  softWarnMin: 65_000,
  softWarnMax: 80_000,
  hardStopMin: 120_000,
  hardStopMax: 150_000,
});

const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SCAN_DEPTH = 8;

const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens'];
const CACHED_KEYS = [
  'cached_input_tokens',
  'cachedInputTokens',
  'cache_read_input_tokens',
  'cacheReadInputTokens',
  'cached_tokens',
  'cachedTokens',
];
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens'];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function toTokenCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.trunc(numeric);
}

function firstNumber(source, keys) {
  if (!isPlainObject(source)) return null;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const parsed = toTokenCount(source[key]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function usageHasFields(source) {
  if (!isPlainObject(source)) return false;
  return firstNumber(source, [...INPUT_KEYS, ...CACHED_KEYS, ...OUTPUT_KEYS]) !== null;
}

function normaliseUsage(raw) {
  if (!isPlainObject(raw)) return null;
  const input = firstNumber(raw, INPUT_KEYS);
  const cached = firstNumber(raw, CACHED_KEYS);
  const output = firstNumber(raw, OUTPUT_KEYS);
  if (input === null && cached === null && output === null) return null;
  return {
    inputTokens: input ?? 0,
    cachedInputTokens: cached ?? 0,
    outputTokens: output ?? 0,
  };
}

function roundTo(value, digits) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clampRatio(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Classify a peak context token count against the two-tier watermark gate.
 *
 * @param {unknown} contextTokens
 */
export function classifyWatermark(contextTokens) {
  const tokens = toTokenCount(contextTokens) ?? 0;
  const softWarnTriggered = tokens >= AUDIT_WATERMARKS.softWarnMin;
  const hardStopTriggered = tokens >= AUDIT_WATERMARKS.hardStopMin;
  let level = 'ok';
  if (hardStopTriggered) level = 'hard_stop';
  else if (softWarnTriggered) level = 'soft_warn';
  return {
    level,
    contextTokens: tokens,
    softWarnTriggered,
    hardStopTriggered,
    softWarnMin: AUDIT_WATERMARKS.softWarnMin,
    softWarnMax: AUDIT_WATERMARKS.softWarnMax,
    hardStopMin: AUDIT_WATERMARKS.hardStopMin,
    hardStopMax: AUDIT_WATERMARKS.hardStopMax,
  };
}

function isWaitToolName(name) {
  const text = String(name || '')
    .trim()
    .toLowerCase();
  if (text === '') return false;
  if (text === 'wait' || text === 'wait_agent') return true;
  return /(?:^|[._:-])wait(?:$|[._:-])/.test(text);
}

function resolveToolCall(event, type, payload) {
  if (type === 'response_item') {
    const ptype = typeof payload.type === 'string' ? payload.type : '';
    if (
      ![
        'function_call',
        'custom_tool_call',
        'local_shell_call',
        'web_search_call',
        'tool_call',
      ].includes(ptype)
    ) {
      return null;
    }
    const invocation = isPlainObject(payload.invocation) ? payload.invocation : null;
    const name = firstString(
      payload.name,
      payload.tool_name,
      payload.tool,
      invocation && invocation.tool,
      invocation && invocation.name,
      ptype,
    );
    const callId = firstString(payload.call_id, payload.callId, payload.id);
    return { name, callId };
  }
  if (type === 'event_msg') {
    const ptype = typeof payload.type === 'string' ? payload.type : '';
    if (
      ![
        'tool_call',
        'mcp_tool_call_begin',
        'exec_command_begin',
        'patch_apply_begin',
        'function_call',
      ].includes(ptype)
    ) {
      return null;
    }
    const invocation = isPlainObject(payload.invocation) ? payload.invocation : null;
    const defaultName =
      ptype === 'exec_command_begin' ? 'shell' : ptype === 'patch_apply_begin' ? 'apply_patch' : '';
    const name = firstString(
      payload.name,
      payload.tool_name,
      payload.tool,
      invocation && invocation.tool,
      invocation && invocation.name,
      defaultName,
      ptype,
    );
    const callId = firstString(payload.call_id, payload.callId, payload.id);
    return { name, callId };
  }
  if (['function_call', 'custom_tool_call', 'local_shell_call', 'tool_call'].includes(type)) {
    const source = isPlainObject(event.payload) ? event.payload : event;
    const invocation = isPlainObject(source.invocation) ? source.invocation : null;
    const name = firstString(
      source.name,
      source.tool_name,
      source.tool,
      invocation && invocation.tool,
      invocation && invocation.name,
      type,
    );
    const callId = firstString(source.call_id, source.callId, source.id);
    return { name, callId };
  }
  return null;
}

function sessionIdFromFileName(fileName) {
  if (typeof fileName !== 'string' || fileName.trim() === '') return '';
  const base = path.basename(fileName.trim());
  return base.toLowerCase().endsWith('.jsonl') ? base.slice(0, -6) : base;
}

/**
 * Parse one rollout JSONL document into per-session economy statistics.
 *
 * @param {string} rawText
 * @param {{ fileName?: string, mtimeMs?: number }} [options]
 */
export function parseRolloutJsonl(rawText, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const fileName = typeof opts.fileName === 'string' ? opts.fileName : '';
  const mtimeMs = Number.isFinite(Number(opts.mtimeMs)) ? Number(opts.mtimeMs) : 0;
  const text = typeof rawText === 'string' ? rawText : '';

  let sessionId = '';
  let firstTimestamp = '';
  let lastTimestamp = '';
  let eventCount = 0;
  let malformedLines = 0;
  let tokenEvents = 0;
  let peakContextTokens = 0;
  let latestTotalUsage = null;
  let hasLastUsage = false;
  const summedLastUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const turnIds = new Set();
  let anonymousTurnEvents = 0;
  let userMessageCount = 0;
  let toolCalls = 0;
  let waitCalls = 0;
  const toolCallsByName = {};
  const seenCallIds = new Set();

  const countToolCall = (rawName) => {
    const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : 'unknown';
    toolCalls += 1;
    toolCallsByName[name] = (toolCallsByName[name] || 0) + 1;
    if (isWaitToolName(name)) waitCalls += 1;
  };

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isPlainObject(event)) {
      malformedLines += 1;
      continue;
    }
    eventCount += 1;

    const type = typeof event.type === 'string' ? event.type : '';
    const payload = isPlainObject(event.payload) ? event.payload : {};

    const timestamp = firstString(event.timestamp, event.ts, payload.timestamp);
    if (timestamp !== '') {
      if (firstTimestamp === '') firstTimestamp = timestamp;
      lastTimestamp = timestamp;
    }

    if (type === 'session_meta') {
      const id = firstString(
        payload.id,
        payload.session_id,
        payload.sessionId,
        event.session_id,
        event.sessionId,
      );
      if (id !== '' && sessionId === '') sessionId = id;
    } else if (sessionId === '') {
      const id = firstString(
        event.session_id,
        event.sessionId,
        event.thread_id,
        event.threadId,
        payload.session_id,
        payload.sessionId,
      );
      if (id !== '') sessionId = id;
    }

    if (type === 'turn_context' || type === 'turn.started' || type === 'turn_started') {
      const turnId = firstString(payload.turn_id, payload.turnId, event.turn_id, event.turnId);
      if (turnId !== '') turnIds.add(turnId);
      else anonymousTurnEvents += 1;
    }

    if (
      (type === 'response_item' &&
        payload.type === 'message' &&
        (payload.role === 'user' || payload.role === 'human')) ||
      (type === 'event_msg' && payload.type === 'user_message') ||
      type === 'user_message'
    ) {
      userMessageCount += 1;
    }

    if (type === 'token_count' || (type === 'event_msg' && payload.type === 'token_count')) {
      tokenEvents += 1;
      const tokenSource = isPlainObject(event.payload) ? event.payload : event;
      const info = isPlainObject(tokenSource.info) ? tokenSource.info : {};

      let totalRaw = null;
      for (const candidate of [
        info.total_token_usage,
        info.totalTokenUsage,
        tokenSource.total_token_usage,
        tokenSource.totalTokenUsage,
        tokenSource.usage,
        event.usage,
      ]) {
        if (isPlainObject(candidate)) {
          totalRaw = candidate;
          break;
        }
      }
      if (totalRaw === null && type === 'token_count' && usageHasFields(event)) totalRaw = event;

      let lastRaw = null;
      for (const candidate of [
        info.last_token_usage,
        info.lastTokenUsage,
        tokenSource.last_token_usage,
        tokenSource.lastTokenUsage,
      ]) {
        if (isPlainObject(candidate)) {
          lastRaw = candidate;
          break;
        }
      }

      const totalUsage = normaliseUsage(totalRaw);
      if (totalUsage) latestTotalUsage = totalUsage;

      const lastUsage = normaliseUsage(lastRaw);
      if (lastUsage) {
        hasLastUsage = true;
        summedLastUsage.inputTokens += lastUsage.inputTokens;
        summedLastUsage.cachedInputTokens += lastUsage.cachedInputTokens;
        summedLastUsage.outputTokens += lastUsage.outputTokens;
      }

      const directContext =
        firstNumber(event, ['contextTokens', 'context_tokens']) ??
        firstNumber(tokenSource, ['contextTokens', 'context_tokens']) ??
        firstNumber(info, ['contextTokens', 'context_tokens']);
      const lastInput = lastRaw ? firstNumber(lastRaw, INPUT_KEYS) : null;
      const totalInput = totalRaw ? firstNumber(totalRaw, INPUT_KEYS) : null;
      const contextTokens = directContext ?? lastInput ?? totalInput ?? 0;
      if (contextTokens > peakContextTokens) peakContextTokens = contextTokens;
    }

    const toolCall = resolveToolCall(event, type, payload);
    if (toolCall) {
      if (toolCall.callId !== '') {
        if (!seenCallIds.has(toolCall.callId)) {
          seenCallIds.add(toolCall.callId);
          countToolCall(toolCall.name);
        }
      } else {
        countToolCall(toolCall.name);
      }
    }
  }

  const usage = latestTotalUsage ?? {
    inputTokens: summedLastUsage.inputTokens,
    cachedInputTokens: summedLastUsage.cachedInputTokens,
    outputTokens: summedLastUsage.outputTokens,
  };
  const cacheHitRate =
    usage.inputTokens > 0
      ? roundTo(clampRatio(usage.cachedInputTokens / usage.inputTokens), 4)
      : 0;
  const turns =
    turnIds.size > 0
      ? turnIds.size
      : anonymousTurnEvents > 0
        ? anonymousTurnEvents
        : userMessageCount > 0
          ? userMessageCount
          : tokenEvents > 0
            ? 1
            : 0;
  const watermark = classifyWatermark(peakContextTokens);
  const resolvedSessionId = sessionId || sessionIdFromFileName(fileName) || 'unknown';

  return {
    sessionId: resolvedSessionId,
    file: fileName ? path.basename(fileName) : '',
    mtimeMs,
    eventCount,
    malformedLines,
    turns,
    tokenEvents,
    peakContextTokens,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    cacheHitRate,
    toolCalls,
    waitCalls,
    toolCallsByName,
    watermark: watermark.level,
    softWarnTriggered: watermark.softWarnTriggered,
    hardStopTriggered: watermark.hardStopTriggered,
    firstTimestamp: firstTimestamp || null,
    lastTimestamp: lastTimestamp || null,
  };
}

/**
 * Recursively find `rollout-*.jsonl` files below a directory.
 *
 * @param {string} rootDir
 * @param {{ maxDepth?: number }} [options]
 * @returns {string[]}
 */
export function findRolloutFiles(rootDir, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const maxDepth =
    Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : MAX_SCAN_DEPTH;
  const root = typeof rootDir === 'string' ? rootDir : '';
  if (root.trim() === '') return [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && ROLLOUT_FILE_RE.test(entry.name)) out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Aggregate per-session stats into the structured report.
 *
 * @param {object[]} sessions
 * @param {{ now?: number, days?: number|null, root?: string, thresholds?: object }} [options]
 */
export function buildRolloutReport(sessions, options = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const opts = isPlainObject(options) ? options : {};
  const totals = {
    sessions: list.length,
    turns: 0,
    tokenEvents: 0,
    peakContextTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    toolCalls: 0,
    waitCalls: 0,
    waitCallRate: 0,
    softWarnSessions: 0,
    hardStopSessions: 0,
  };
  for (const session of list) {
    if (!isPlainObject(session)) continue;
    totals.turns += Number(session.turns) || 0;
    totals.tokenEvents += Number(session.tokenEvents) || 0;
    totals.peakContextTokens = Math.max(
      totals.peakContextTokens,
      Number(session.peakContextTokens) || 0,
    );
    totals.inputTokens += Number(session.inputTokens) || 0;
    totals.cachedInputTokens += Number(session.cachedInputTokens) || 0;
    totals.outputTokens += Number(session.outputTokens) || 0;
    totals.toolCalls += Number(session.toolCalls) || 0;
    totals.waitCalls += Number(session.waitCalls) || 0;
  }
  const hitRatio = totals.inputTokens > 0 ? totals.cachedInputTokens / totals.inputTokens : 0;
  totals.cacheHitRate = roundTo(clampRatio(hitRatio), 4);
  totals.waitCallRate =
    totals.toolCalls > 0 ? roundTo(clampRatio(totals.waitCalls / totals.toolCalls), 4) : 0;

  const summarize = (session) => ({
    sessionId: session.sessionId,
    file: session.file,
    turns: session.turns,
    peakContextTokens: session.peakContextTokens,
    cacheHitRate: session.cacheHitRate,
    toolCalls: session.toolCalls,
    waitCalls: session.waitCalls,
    watermark: session.watermark,
  });
  const softWarnSessions = list
    .filter((session) => isPlainObject(session) && session.watermark === 'soft_warn')
    .map(summarize);
  const hardStopSessions = list
    .filter((session) => isPlainObject(session) && session.watermark === 'hard_stop')
    .map(summarize);
  totals.softWarnSessions = softWarnSessions.length;
  totals.hardStopSessions = hardStopSessions.length;

  const thresholds = isPlainObject(opts.thresholds) ? opts.thresholds : AUDIT_WATERMARKS;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();

  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    scope: {
      root: typeof opts.root === 'string' ? opts.root : '',
      days: opts.days ?? null,
      filesScanned: list.length,
    },
    watermarks: {
      softWarnMin: thresholds.softWarnMin,
      softWarnMax: thresholds.softWarnMax,
      hardStopMin: thresholds.hardStopMin,
      hardStopMax: thresholds.hardStopMax,
    },
    totals,
    sessions: list,
    softWarnSessions,
    hardStopSessions,
  };
}

/**
 * Audit a single rollout file or a directory tree of rollout files.
 *
 * @param {{ file?: string, dir?: string, days?: number|string, now?: number }} [options]
 */
export function auditRollout(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  let days = null;
  if (opts.days !== undefined && opts.days !== null && opts.days !== '') {
    const parsed = Number(opts.days);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`--days must be a positive number, got "${String(opts.days)}"`);
    }
    days = parsed;
  }
  const explicitFile =
    typeof opts.file === 'string' && opts.file.trim() !== '' ? path.resolve(opts.file.trim()) : '';
  const dirInput = typeof opts.dir === 'string' && opts.dir.trim() !== '' ? opts.dir.trim() : '';
  if (explicitFile !== '' && dirInput !== '') {
    throw new Error('use either --file or --dir, not both');
  }
  const defaultDir = path.join(os.homedir(), '.codex', 'sessions');
  const root = explicitFile !== '' ? explicitFile : path.resolve(dirInput || defaultDir);

  let candidateFiles;
  if (explicitFile !== '') {
    let stat;
    try {
      stat = fs.statSync(explicitFile);
    } catch {
      throw new Error(`rollout file not found: ${explicitFile}`);
    }
    if (!stat.isFile()) throw new Error(`not a file: ${explicitFile}`);
    candidateFiles = [explicitFile];
  } else {
    candidateFiles = findRolloutFiles(root);
  }

  const cutoff = days === null ? null : now - days * DAY_MS;
  const sessions = [];
  for (const file of candidateFiles) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (cutoff !== null && stat.mtimeMs < cutoff) continue;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    sessions.push(parseRolloutJsonl(raw, { fileName: file, mtimeMs: stat.mtimeMs }));
  }

  return buildRolloutReport(sessions, { now, days, root, thresholds: AUDIT_WATERMARKS });
}

/** Human-readable report (non-JSON CLI output). */
export function formatReport(report) {
  if (!isPlainObject(report)) return '';
  const totals = isPlainObject(report.totals) ? report.totals : {};
  const watermarks = isPlainObject(report.watermarks) ? report.watermarks : AUDIT_WATERMARKS;
  const scope = isPlainObject(report.scope) ? report.scope : {};
  const lines = [];
  lines.push('Codex rollout economy audit');
  lines.push(
    `Scope: ${scope.root || '(none)'} | sessions: ${totals.sessions ?? 0} | days: ${
      scope.days === null || scope.days === undefined ? 'all' : scope.days
    }`,
  );
  lines.push(
    `Turns: ${totals.turns ?? 0} | Token events: ${totals.tokenEvents ?? 0} | Context peak: ${
      totals.peakContextTokens ?? 0
    }`,
  );
  lines.push(
    `Tokens: input=${totals.inputTokens ?? 0} cached=${totals.cachedInputTokens ?? 0} output=${
      totals.outputTokens ?? 0
    }`,
  );
  lines.push(`Cache hit rate: ${(((totals.cacheHitRate ?? 0) * 100).toFixed(2))}%`);
  lines.push(
    `Tool calls: ${totals.toolCalls ?? 0} | wait calls: ${totals.waitCalls ?? 0} (${(
      (totals.waitCallRate ?? 0) * 100
    ).toFixed(1)}%)`,
  );
  const soft = Array.isArray(report.softWarnSessions) ? report.softWarnSessions : [];
  const hard = Array.isArray(report.hardStopSessions) ? report.hardStopSessions : [];
  lines.push(
    `Soft warn (${watermarks.softWarnMin}-${watermarks.hardStopMin}): ${
      totals.softWarnSessions ?? soft.length
    }`,
  );
  for (const item of soft) {
    lines.push(
      `  - ${item.sessionId} peak=${item.peakContextTokens} turns=${item.turns} file=${item.file}`,
    );
  }
  lines.push(`Hard stop (>=${watermarks.hardStopMin}): ${totals.hardStopSessions ?? hard.length}`);
  for (const item of hard) {
    lines.push(
      `  - ${item.sessionId} peak=${item.peakContextTokens} turns=${item.turns} file=${item.file}`,
    );
  }
  return lines.join('\n');
}

export const USAGE = [
  'Usage: node ./bin/audit-rollout.mjs [options]',
  '',
  'Options:',
  '  --file <path>   Audit one Codex rollout-*.jsonl file',
  '  --dir <dir>     Recursively scan a directory (default: ~/.codex/sessions)',
  '  --days <N>      Only include files modified within the last N days',
  '  --json          Print the structured JSON report',
  '  -h, --help      Show this help',
].join('\n');

/** Parse CLI arguments into an options object. */
export function parseCliArgs(argv = []) {
  const list = Array.isArray(argv) ? argv : [];
  const options = { file: '', dir: '', days: null, json: false, help: false };

  for (let index = 0; index < list.length; index += 1) {
    const token = String(list[index]);
    if (!token.startsWith('-')) throw new Error(`unexpected argument: ${token}`);
    let key = token;
    let inline;
    const eq = token.indexOf('=');
    if (eq > 0) {
      key = token.slice(0, eq);
      inline = token.slice(eq + 1);
    }
    if (key === '--help' || key === '-h') {
      options.help = true;
      continue;
    }
    if (key === '--json') {
      options.json = true;
      continue;
    }
    if (key === '--file' || key === '--dir' || key === '--days') {
      let value = inline;
      if (value === undefined) {
        const next = list[index + 1];
        if (next === undefined || String(next).startsWith('--')) {
          throw new Error(`${key} requires a value`);
        }
        value = String(next);
        index += 1;
      }
      if (value === '') throw new Error(`${key} requires a value`);
      if (key === '--file') options.file = value;
      else if (key === '--dir') options.dir = value;
      else options.days = Number(value);
      continue;
    }
    throw new Error(`unknown option: ${key}`);
  }

  if (options.file !== '' && options.dir !== '') {
    throw new Error('use either --file or --dir, not both');
  }
  if (options.days !== null && (!Number.isFinite(options.days) || options.days <= 0)) {
    throw new Error('--days must be a positive number');
  }
  return options;
}

/** Run the CLI; returns the process exit code. */
export function runCli(argv = [], io = {}) {
  const stdout = io && io.stdout ? io.stdout : process.stdout;
  const stderr = io && io.stderr ? io.stderr : process.stderr;
  try {
    const options = parseCliArgs(argv);
    if (options.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const report = auditRollout({
      file: options.file || undefined,
      dir: options.dir || undefined,
      days: options.days === null ? undefined : options.days,
    });
    if (options.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else stdout.write(`${formatReport(report)}\n`);
    return 0;
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    if (Array.isArray(argv) && argv.includes('--json')) {
      stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      stderr.write(`audit-rollout: ${message}\n`);
    }
    return 1;
  }
}

const isEntryPoint = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
    );
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  process.exitCode = runCli(process.argv.slice(2));
}
