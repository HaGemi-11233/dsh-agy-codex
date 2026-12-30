#!/usr/bin/env node
/**
 * AGY PostToolUse hook（dsh-bridge 三端薄客户端，W1b）。
 *
 * 只处理本桥 `dsh_wait` / `dsh_create_session(waitTimeoutSec)` 且
 * `receipt.receiptStatus === 'still_running_budget'` 的调用：用 PreToolUse 注入的
 * 唯一 `waitId` 非破坏性读取回执，必要时在同一 waitId 上无思考续等并输出
 * `overwriteResult`（合并后的完整结果）。
 *
 * 同机制也覆盖 `codex_wait`：`waitStatus === 'timeout'` 且任务仍在运行时按分段
 * 调用 `/bridge/peer/codex/wait` 无思考续等并合并；Steer 中断秒停并保留 `jobId`，
 * 绝不调用 `/bridge/peer/codex/cancel`，也绝不重发 consult。
 *
 * 红线：
 *   1. 只看精确 waitId 回执；缺失 / 404 / waitId 不匹配 / 桥异常一律 `{}` fail-open，
 *      绝不按 sessionId + sinceSeq 或「最近回执」猜测。
 *   2. 已完成 / urgent / cancelled / failed / timeout 一律 `{}` 透传原结果。
 *   3. 续等只在 `still_running_budget` 下进行；批量目标逐目标推进游标，
 *      合并消息按 seq 去重升序，绝不丢消息；已有续等成果后发生异常仍输出合并结果。
 *   4. 共享绝对 cacheDeadlineAt 截断续等（不击穿 5 分钟缓存窗口），用户 Steer 中断秒停；
 *      最终 overwriteResult 默认走稀疏压缩（verbose: true 时保留完整回包）。
 *
 * 发现与鉴权复用三端版 `./lib/bridge-client.mjs`：
 * `$DSH_AGY_CLIENT_FILE` → `$DSH_BRIDGE_DSH_HOME/dsh-agy-client.json` → `~/.dsh/dsh-agy-client.json`，
 * 按 read 域注入 `x-bridge-secret` 对应授权。仅使用 Node.js >= 22 内置模块，不含任何本机绝对路径。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { callBridge } from './lib/bridge-client.mjs';
import { compactResponse } from './lib/sparse-response.mjs';

const WAIT_CONTINUE_DISABLED = new Set(['off', '0', 'false', 'no', 'disabled']);
const ALLOWED_SERVERS = new Set(['dsh-bridge_dsh', 'dsh-agy-bridge_dsh', 'dsh']);
const LAZY_DISPATCHER_NAMES = new Set(['call_mcp_tool', 'mcp_tool', 'mcp']);

export const WAIT_CONTINUE_DEFAULTS = Object.freeze({
  maxContinues: 3,
  sliceSec: 20,
  deadlineSec: 150,
  marginSec: 10,
  receiptTimeoutMs: 3000,
  defaultCacheTtlSec: 270,
});

/* ------------------------------------------------------------------ *
 * Config / pure helpers
 * ------------------------------------------------------------------ */

/** 一键退回开关：默认开启；off/0/false/no/disabled（大小写不敏感）时关闭。 */
export function isWaitContinueEnabled(env = process.env) {
  const raw = env && env.DSH_BRIDGE_HOOK_WAIT_CONTINUE != null
    ? String(env.DSH_BRIDGE_HOOK_WAIT_CONTINUE).trim().toLowerCase()
    : '';
  return !WAIT_CONTINUE_DISABLED.has(raw);
}

function clampEnvNumber(raw, fallback, min, max, integer = false) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (text === '') return fallback;
  let numeric = Number(text);
  if (!Number.isFinite(numeric)) return fallback;
  if (integer) numeric = Math.floor(numeric);
  return Math.min(max, Math.max(min, numeric));
}

/** Steer 中断感知开关：默认开启；off/0/false/no/disabled 时关闭。 */
export function isSteerCheckEnabled(env = process.env) {
  const raw = env && env.DSH_BRIDGE_HOOK_STEER_CHECK != null
    ? String(env.DSH_BRIDGE_HOOK_STEER_CHECK).trim().toLowerCase()
    : '';
  return !WAIT_CONTINUE_DISABLED.has(raw);
}

/** 读取带安全边界的续等配置。 */
export function readWaitContinueConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  return {
    enabled: isWaitContinueEnabled(source),
    maxContinues: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES,
      WAIT_CONTINUE_DEFAULTS.maxContinues,
      1,
      10,
      true,
    ),
    sliceSec: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_SLICE_SEC,
      WAIT_CONTINUE_DEFAULTS.sliceSec,
      1,
      120,
    ),
    deadlineSec: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC,
      WAIT_CONTINUE_DEFAULTS.deadlineSec,
      5,
      170,
    ),
    marginSec: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC,
      WAIT_CONTINUE_DEFAULTS.marginSec,
      0,
      600,
    ),
    receiptTimeoutMs: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_RECEIPT_TIMEOUT_MS,
      WAIT_CONTINUE_DEFAULTS.receiptTimeoutMs,
      10,
      60000,
      true,
    ),
    defaultCacheTtlSec: clampEnvNumber(
      source.DSH_BRIDGE_CACHE_TTL_SEC,
      WAIT_CONTINUE_DEFAULTS.defaultCacheTtlSec,
      30,
      600,
      true,
    ),
    steerCheckEnabled: isSteerCheckEnabled(source),
  };
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function normalizeWaitId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isNonEmptyError(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'object') {
    try {
      return Object.keys(value).length > 0;
    } catch {
      return true;
    }
  }
  return Boolean(value);
}

/**
 * 命中本桥 dsh_wait 或 dsh_create_session(waitTimeoutSec>0 + waitId)
 * （Lazy 分发器或直接/命名空间工具名）。
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @returns {{server: string, tool: string, form: 'lazy' | 'direct'} | null}
 */
export function matchWaitTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = asObject(toolCall.args) || {};

  const matchCreateSession = (server, form) => {
    const effective = form === 'lazy'
      ? asObject(args.Arguments) || asObject(args.arguments) || {}
      : args;
    const waitTimeoutSec = Number(effective.waitTimeoutSec);
    const waitId = normalizeWaitId(effective.waitId);
    if (Number.isFinite(waitTimeoutSec) && waitTimeoutSec > 0 && waitId !== '') {
      return { server, tool: 'dsh_create_session', form };
    }
    return null;
  };

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (LAZY_DISPATCHER_NAMES.has(rawName) && ALLOWED_SERVERS.has(serverArg)) {
    if (toolArg === 'dsh_wait') return { server: serverArg, tool: 'dsh_wait', form: 'lazy' };
    if (toolArg === 'codex_wait') return { server: serverArg, tool: 'codex_wait', form: 'lazy' };
    if (toolArg === 'dsh_create_session') return matchCreateSession(serverArg, 'lazy');
  }

  const match = /^(?:mcp_+)?(dsh-bridge_dsh|dsh-agy-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (match) {
    const tool = match[2].toLowerCase();
    if (tool === 'dsh_wait') return { server: match[1], tool: 'dsh_wait', form: 'direct' };
    if (tool === 'codex_wait') return { server: match[1], tool: 'codex_wait', form: 'direct' };
    if (tool === 'dsh_create_session') return matchCreateSession(match[1], 'direct');
  }

  return null;
}

/**
 * 提取 waitId 与「有效参数」（Lazy 内层 Arguments/arguments，Direct 顶层）。
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @param {{form?: string} | null} matched
 * @returns {{waitId: string, effectiveArgs: Record<string, unknown>, argKey: string | null}}
 */
export function extractWaitContext(toolCall, matched) {
  const args = asObject(toolCall && toolCall.args) || {};
  if (matched && matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const inner = asObject(args[argKey]) || {};
    return { waitId: normalizeWaitId(inner.waitId), effectiveArgs: inner, argKey };
  }
  return { waitId: normalizeWaitId(args.waitId), effectiveArgs: args, argKey: null };
}

/* ------------------------------------------------------------------ *
 * Shared absolute cacheDeadlineAt + user steer interrupt signal
 * ------------------------------------------------------------------ */

const WAIT_DEADLINE_STATE_FILE = 'wait-deadline-state.json';
const STEER_SIGNAL_FILE = 'steer-interrupt.json';

function readEpochMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.floor(numeric);
}

export function resolveWaitDeadlineStatePath(env = process.env, opts = {}) {
  const o = asObject(opts) || {};
  for (const candidate of [
    o.waitDeadlineStatePath,
    o.waitDeadlineStateFile,
    o.deadlineStatePath,
    o.deadlineStateFile,
    o.statePath,
  ]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  if (env && typeof env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE === 'string') {
    const fromEnv = env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE.trim();
    if (fromEnv !== '') return fromEnv;
  }
  return join(homedir(), '.dsh', WAIT_DEADLINE_STATE_FILE);
}

function readWaitDeadlineStateEntry(env, opts, waitId) {
  try {
    const id = normalizeWaitId(waitId);
    if (id === '') return null;
    const statePath = resolveWaitDeadlineStatePath(env, opts);
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    let map = parsed;
    for (const key of ['waitDeadlines', 'waitDeadlineState', 'entries', 'waits']) {
      if (parsed[key] && typeof parsed[key] === 'object' && !Array.isArray(parsed[key])) {
        map = parsed[key];
        break;
      }
    }
    const entry = map[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const deadline =
      readEpochMs(entry.deadlineAtMs) ?? readEpochMs(entry.cacheDeadlineAt);
    if (deadline === null) return null;
    return {
      ...entry,
      cacheDeadlineAt: readEpochMs(entry.cacheDeadlineAt) ?? deadline,
      deadlineAtMs: deadline,
    };
  } catch {
    return null;
  }
}

function readWaitDeadlineStateDocument(env, opts) {
  try {
    const statePath = resolveWaitDeadlineStatePath(env, opts);
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    for (const key of ['waitDeadlines', 'waitDeadlineState', 'entries', 'waits']) {
      if (parsed[key] && typeof parsed[key] === 'object' && !Array.isArray(parsed[key])) {
        return parsed[key];
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * PostToolUse 侧解析同一把绝对截止：
 * args/options/回执透传 deadlineAtMs → 共享状态记录 → 环境变量 → 旧版
 * startedAt + defaultCacheTtlSec（仅当状态文件从未存在时）。
 *
 * If the shared state file already exists but this waitId's entry is gone
 * (e.g. evicted after 201 entries), there is NO safe future deadline. The
 * caller must stop auto-continue and keep the handle instead of inventing a
 * new 270s window.
 */
export function resolveSharedCacheDeadlineInfo(
  effectiveArgs,
  outerArgs,
  waitId,
  env,
  opts,
  config,
  startedAt,
  extraDeadlineAtMs,
) {
  const candidates = [];
  const add = (value) => {
    const deadline = readEpochMs(value);
    if (deadline !== null) candidates.push(deadline);
  };
  add(effectiveArgs && effectiveArgs.deadlineAtMs);
  add(effectiveArgs && effectiveArgs.cacheDeadlineAt);
  add(outerArgs && outerArgs.deadlineAtMs);
  add(outerArgs && outerArgs.cacheDeadlineAt);
  add(opts && opts.deadlineAtMs);
  add(opts && opts.cacheDeadlineAt);
  add(extraDeadlineAtMs);
  const stateEntry = readWaitDeadlineStateEntry(env, opts, waitId);
  if (stateEntry) add(stateEntry.deadlineAtMs);
  add(env && env.DSH_BRIDGE_CACHE_DEADLINE_AT);
  add(env && env.DSH_BRIDGE_DEADLINE_AT);
  if (candidates.length > 0) {
    return { deadlineAtMs: Math.min(...candidates), source: 'explicit', fromState: Boolean(stateEntry) };
  }
  const stateDocument = readWaitDeadlineStateDocument(env, opts);
  if (stateDocument && Object.keys(stateDocument).length > 0) {
    return { deadlineAtMs: null, source: 'missing', fromState: false };
  }
  const ttlSec = Number(config && config.defaultCacheTtlSec);
  const safeTtl = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : WAIT_CONTINUE_DEFAULTS.defaultCacheTtlSec;
  return {
    deadlineAtMs: Math.floor(startedAt + safeTtl * 1000),
    source: 'legacy-default',
    fromState: false,
  };
}

/** Backward-compatible numeric view; may be null when the deadline was lost. */
export function resolveSharedCacheDeadlineAt(
  effectiveArgs,
  outerArgs,
  waitId,
  env,
  opts,
  config,
  startedAt,
  extraDeadlineAtMs,
) {
  return resolveSharedCacheDeadlineInfo(
    effectiveArgs,
    outerArgs,
    waitId,
    env,
    opts,
    config,
    startedAt,
    extraDeadlineAtMs,
  ).deadlineAtMs;
}

/** Pull a pass-through absolute deadline out of the hook input / tool result. */
function extractPassThroughDeadlineAtMs(source) {
  const safe = asObject(source) || {};
  const candidates = [safe.deadlineAtMs, safe.cacheDeadlineAt];
  const outputs = [safe.result, safe.toolResult, safe.toolResponse, safe.output, safe.response];
  for (const output of outputs) {
    if (output === undefined || output === null) continue;
    if (typeof output === 'string') {
      try {
        const parsed = asObject(JSON.parse(output));
        if (parsed) candidates.push(parsed.deadlineAtMs, parsed.cacheDeadlineAt);
      } catch {
        /* not JSON */
      }
      continue;
    }
    const obj = asObject(output);
    if (!obj) continue;
    candidates.push(obj.deadlineAtMs, obj.cacheDeadlineAt);
    const structured = asObject(obj.structuredContent);
    if (structured) candidates.push(structured.deadlineAtMs, structured.cacheDeadlineAt);
    if (Array.isArray(obj.content)) {
      for (const part of obj.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') {
          try {
            const parsed = asObject(JSON.parse(part.text));
            if (parsed) candidates.push(parsed.deadlineAtMs, parsed.cacheDeadlineAt);
          } catch {
            /* not JSON */
          }
        }
      }
    }
  }
  for (const value of candidates) {
    const deadline = readEpochMs(value);
    if (deadline !== null) return deadline;
  }
  return null;
}

/** Session scope + bridge boot identity for targeted Steer matching. */
function resolveSteerIdentity(source, effectiveArgs, outerArgs, env, opts) {
  return {
    conversationId:
      asText(source && source.conversationId) ||
      asText(source && source.conversation_id) ||
      asText(effectiveArgs && effectiveArgs.conversationId) ||
      asText(outerArgs && outerArgs.conversationId) ||
      asText(env && env.ANTIGRAVITY_CONVERSATION_ID),
    bootId:
      asText(source && source.bootId) ||
      asText(opts && opts.bootId) ||
      asText(env && env.DSH_BRIDGE_BOOT_ID),
  };
}

function parseSignalTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const numeric = Number(text);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['timestamp', 'ts', 'at', 'time', 'createdAt', 'steerAt', 'epochMs', 'signalAt', 'interruptedAt']) {
      if (value[key] !== undefined && value[key] !== null && value[key] !== '') {
        const ts = parseSignalTimestamp(value[key]);
        if (ts !== null) return ts;
      }
    }
  }
  return null;
}

/** Resolve the explicit scope (session | wait | global), inferring legacy shapes. */
function resolveSignalScope(entry) {
  const raw = asText(entry && entry.scope).toLowerCase();
  if (raw === 'session' || raw === 'wait' || raw === 'global') return raw;
  const hasWait = asText(entry && entry.waitId) !== '';
  const hasConversation = asText(entry && (entry.conversationId || entry.conversation_id)) !== '';
  if (hasWait) return 'wait';
  if (hasConversation) return 'session';
  return 'global';
}

function signalEntryMatches(entry, context = {}) {
  const scope = resolveSignalScope(entry);
  if (scope === 'global') return true;
  const conversationId = asText(context.conversationId || context.conversation_id);
  if (scope === 'session') {
    const target = asText(entry.conversationId || entry.conversation_id);
    return conversationId !== '' && target === conversationId;
  }
  if (scope === 'wait') {
    const targetWait = asText(context.waitId);
    if (targetWait === '' || asText(entry.waitId) !== targetWait) return false;
    const targetConversation = asText(entry.conversationId || entry.conversation_id);
    return targetConversation === '' || targetConversation === conversationId;
  }
  return false;
}

function signalEntryBootMatches(entry, context = {}) {
  const entryBoot = asText(entry && entry.bootId);
  const contextBoot = asText(context.bootId);
  return entryBoot === '' || contextBoot === '' || entryBoot === contextBoot;
}

function isUnconsumedSignal(entry, context = {}) {
  if (entry.consumed === true || entry.acknowledged === true || entry.handled === true || entry.dismissed === true) {
    return false;
  }
  const consumedBy = Array.isArray(entry.consumedBy) ? entry.consumedBy : [];
  if (consumedBy.length > 0) {
    const waitId = asText(context.waitId);
    const conversationId = asText(context.conversationId);
    if (waitId !== '' && consumedBy.some((item) => item && asText(item.waitId) === waitId)) {
      return false;
    }
    if (
      conversationId !== '' &&
      consumedBy.some((item) => item && asText(item.conversationId) === conversationId)
    ) {
      return false;
    }
    return true;
  }
  for (const key of ['consumedAt', 'acknowledgedAt', 'handledAt']) {
    if (entry[key] !== undefined && entry[key] !== null && entry[key] !== '') return false;
  }
  return true;
}

export function resolveSteerSignalPath(env = process.env, opts = {}) {
  const o = asObject(opts) || {};
  for (const candidate of [o.steerSignalFile, o.steerSignalPath, o.steerInterruptFile]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  if (env && typeof env.DSH_BRIDGE_STEER_SIGNAL_FILE === 'string') {
    const fromEnv = env.DSH_BRIDGE_STEER_SIGNAL_FILE.trim();
    if (fromEnv !== '') return fromEnv;
  }
  return join(homedir(), '.dsh', STEER_SIGNAL_FILE);
}

function steerConsumedPath(signalPath) {
  return `${String(signalPath).trim()}.consumed.json`;
}

function readSteerConsumedLedger(signalPath) {
  try {
    const parsed = JSON.parse(readFileSync(steerConsumedPath(signalPath), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function steerConsumptionKey(entry, context = {}) {
  const scope = resolveSignalScope(entry);
  const ts = parseSignalTimestamp(entry);
  const entryConversation = asText(entry.conversationId || entry.conversation_id);
  const entryWait = asText(entry.waitId);
  const target = asText(context.waitId) || asText(context.conversationId);
  return [scope, ts === null ? '' : String(ts), entryConversation, entryWait, target].join('|');
}

function findSteerSignal(signalPath, startedAt, context = {}) {
  if (typeof signalPath !== 'string' || signalPath.trim() === '') return null;
  const raw = readFileSync(signalPath.trim(), 'utf8');
  if (raw.trim() === '') return null;
  const parsed = JSON.parse(raw);
  const threshold = Number(startedAt);
  if (!Number.isFinite(threshold)) return null;
  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed && parsed.signals)
      ? parsed.signals
      : [parsed];
  const ledger = readSteerConsumedLedger(signalPath.trim());
  for (const rawEntry of entries) {
    const entry =
      rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)
        ? rawEntry
        : { timestamp: rawEntry, scope: 'global' };
    if (!isUnconsumedSignal(entry, context)) continue;
    if (!signalEntryBootMatches(entry, context)) continue;
    if (!signalEntryMatches(entry, context)) continue;
    const ts = parseSignalTimestamp(entry);
    if (ts === null || ts < threshold) continue;
    if (Object.prototype.hasOwnProperty.call(ledger, steerConsumptionKey(entry, context))) continue;
    return entry;
  }
  return null;
}

/** 读取轻量中断标志文件；不存在或解析失败静默视为无中断。 */
export function readSteerInterruptSignal(signalPath, startedAt, context = {}) {
  try {
    return findSteerSignal(signalPath, startedAt, context) !== null;
  } catch {
    return false;
  }
}

/**
 * Read + record the consumed marker (scope, timestamp, conversationId, waitId,
 * bootId) so repeated reads or a restarted bridge cannot replay a steer signal.
 */
export function consumeSteerInterruptSignal(signalPath, startedAt, context = {}) {
  try {
    const path = signalPath.trim();
    const entry = findSteerSignal(path, startedAt, context);
    if (!entry) return false;
    const ledger = readSteerConsumedLedger(path);
    const key = steerConsumptionKey(entry, context);
    const now = Date.now();
    ledger[key] = {
      consumed: true,
      consumedAt: now,
      bootId: asText(context.bootId),
      waitId: asText(context.waitId),
      conversationId: asText(context.conversationId || context.conversation_id),
      scope: resolveSignalScope(entry),
      signalTimestamp: parseSignalTimestamp(entry),
    };
    const retained = Object.entries(ledger)
      .filter(([, item]) => {
        const at = Number(item && item.consumedAt);
        return !Number.isFinite(at) || now - at < 3_600_000;
      })
      .sort((left, right) => Number(left[1]?.consumedAt || 0) - Number(right[1]?.consumedAt || 0))
      .slice(-500);
    const nextLedger = {};
    for (const [ledgerKey, item] of retained) nextLedger[ledgerKey] = item;
    nextLedger[key] = ledger[key];
    const ledgerPath = steerConsumedPath(path);
    mkdirSync(dirname(ledgerPath), { recursive: true });
    const temporary = `${ledgerPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(nextLedger, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, ledgerPath);
    return true;
  } catch {
    return false;
  }
}

async function detectSteerInterrupt(opts, env, context) {
  if (opts && typeof opts.checkSteerInterrupt === 'function') {
    try {
      const verdict = await opts.checkSteerInterrupt(context);
      if (verdict === true) return true;
      if (verdict === false || verdict === undefined || verdict === null) return false;
      if (typeof verdict === 'object') {
        return (
          verdict.interrupted === true ||
          verdict.interrupt === true ||
          verdict.steer === true ||
          verdict.stop === true
        );
      }
      return Boolean(verdict);
    } catch {
      return false;
    }
  }
  const bootId =
    asText(context && context.bootId) ||
    asText(opts && opts.bootId) ||
    asText(env && env.DSH_BRIDGE_BOOT_ID);
  const signalPath = resolveSteerSignalPath(env, opts);
  return consumeSteerInterruptSignal(signalPath, context.startedAt, { ...context, bootId });
}

/** 按 seq 去重、升序合并消息（无 seq 的按到达顺序追加；incoming 覆盖同 seq）。 */
export function mergeMessages(previous = [], incoming = []) {
  const bySeq = new Map();
  const extras = [];
  const add = (message, preferNew) => {
    if (!message || typeof message !== 'object') return;
    const seq = Number(message.seq);
    if (!Number.isFinite(seq)) {
      extras.push(message);
      return;
    }
    const key = Math.floor(seq);
    if (!bySeq.has(key) || preferNew) bySeq.set(key, message);
  };
  if (Array.isArray(previous)) for (const message of previous) add(message, false);
  if (Array.isArray(incoming)) for (const message of incoming) add(message, true);
  const ordered = [...bySeq.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1]);
  return [...ordered, ...extras];
}

function targetIdentity(target) {
  if (!target || typeof target !== 'object') return '';
  const sessionId = asText(target.sessionId);
  if (sessionId !== '') return `session:${sessionId}`;
  const chunkId = asText(target.chunkId);
  if (chunkId !== '') return `chunk:${chunkId}`;
  return '';
}

function mergeTargetLists(previousTargets = [], incomingTargets = []) {
  const list = [];
  const byIdentity = new Map();
  const put = (target) => {
    if (!target || typeof target !== 'object') return;
    const identity = targetIdentity(target);
    if (identity === '') {
      list.push({ ...target, messages: Array.isArray(target.messages) ? [...target.messages] : [] });
      return;
    }
    const existing = byIdentity.get(identity);
    if (!existing) {
      const copy = { ...target, messages: Array.isArray(target.messages) ? [...target.messages] : [] };
      byIdentity.set(identity, copy);
      list.push(copy);
      return;
    }
    const combined = {
      ...existing,
      ...target,
      messages: mergeMessages(existing.messages, Array.isArray(target.messages) ? target.messages : []),
    };
    const index = list.indexOf(existing);
    if (index >= 0) list[index] = combined;
    byIdentity.set(identity, combined);
  };
  if (Array.isArray(previousTargets)) for (const target of previousTargets) put(target);
  if (Array.isArray(incomingTargets)) for (const target of incomingTargets) put(target);
  return list;
}

function receiptCursors(receipt) {
  if (receipt && Array.isArray(receipt.targetCursors)) return receipt.targetCursors;
  if (receipt && Array.isArray(receipt.targets)) return receipt.targets;
  return [];
}

function pickOriginalTarget(originalTargets, cursor) {
  const list = Array.isArray(originalTargets) ? originalTargets : [];
  const sessionId = asText(cursor && cursor.sessionId);
  if (sessionId !== '') {
    const matched = list.find((item) => asText(item && item.sessionId) === sessionId);
    if (matched) return matched;
  }
  const chunkId = asText(cursor && cursor.chunkId);
  if (chunkId !== '') {
    const matched = list.find((item) => asText(item && item.chunkId) === chunkId);
    if (matched) return matched;
  }
  return {};
}

function nextSeqFor(cursor, fallback) {
  const fromCursor = Number(cursor && cursor.nextSeq);
  if (Number.isFinite(fromCursor)) return Math.max(0, Math.floor(fromCursor));
  const fromFallback = Number(fallback);
  if (Number.isFinite(fromFallback)) return Math.max(0, Math.floor(fromFallback));
  return 0;
}

/* ------------------------------------------------------------------ *
 * Bridge calls
 * ------------------------------------------------------------------ */

async function readWaitReceipt(waitId, { env, timeoutMs, callBridgeImpl }) {
  try {
    const response = await callBridgeImpl('/bridge/wait/receipt', {
      scope: 'read',
      method: 'POST',
      body: { waitId },
      timeoutMs,
      env,
    });
    if (!response || typeof response !== 'object' || response.ok === false) return null;
    const receipt = response.receipt;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
    if (normalizeWaitId(receipt.waitId) !== waitId) return null;
    return receipt;
  } catch {
    return null;
  }
}

function buildSingleContinuationBody(effectiveArgs, receipt, waitId, sliceSec, toolName) {
  const cursor = receiptCursors(receipt)[0] || {};
  const sinceSeq = nextSeqFor(cursor, effectiveArgs.sinceSeq);
  if (toolName === 'dsh_create_session') {
    // 只走 /bridge/wait 续等：绝不携带 create-session 的建会话参数，避免二次建会话。
    const sessionId =
      asText(cursor.sessionId) ||
      asText(receipt && receipt.sessionId) ||
      asText(effectiveArgs.sessionId);
    const body = {
      waitId,
      sinceSeq,
      timeoutSec: sliceSec,
      timeoutMs: sliceSec * 1000,
    };
    if (sessionId !== '') body.sessionId = sessionId;
    const messagesMode = asText(effectiveArgs.messagesMode);
    if (messagesMode !== '') body.messagesMode = messagesMode;
    return body;
  }
  return {
    ...effectiveArgs,
    waitId,
    sinceSeq,
    timeoutSec: sliceSec,
    timeoutMs: sliceSec * 1000,
  };
}

function buildBatchContinuationBody(effectiveArgs, receipt, waitId, sliceSec) {
  const cursors = receiptCursors(receipt);
  const originalTargets = Array.isArray(effectiveArgs.targets)
    ? effectiveArgs.targets.filter((target) => target && typeof target === 'object' && !Array.isArray(target))
    : [];
  const targets = [];
  for (const cursor of cursors) {
    if (!cursor || cursor.running !== true || cursor.replyReceived === true) continue;
    const original = pickOriginalTarget(originalTargets, cursor);
    const base = original && typeof original === 'object' ? original : {};
    const sessionId = asText(cursor.sessionId) || asText(base.sessionId);
    const chunkId = asText(cursor.chunkId) || asText(base.chunkId);
    const sinceSeq = nextSeqFor(cursor, base.sinceSeq);
    targets.push({
      ...base,
      ...(sessionId !== '' ? { sessionId } : {}),
      ...(chunkId !== '' ? { chunkId } : {}),
      sinceSeq,
    });
  }
  const returnWhen = typeof effectiveArgs.returnWhen === 'string' && effectiveArgs.returnWhen.trim() !== ''
    ? effectiveArgs.returnWhen
    : 'all_or_urgent';
  return {
    targets,
    body: {
      ...effectiveArgs,
      waitId,
      targets,
      timeoutSec: sliceSec,
      timeoutMs: sliceSec * 1000,
      returnWhen,
    },
  };
}

function synthesizeReceipt(previousReceipt, response, isBatch, waitId) {
  const prev = asObject(previousReceipt) || {};
  const resp = asObject(response) || {};
  const respCursors = Array.isArray(resp.targetCursors) ? resp.targetCursors : [];
  const prevMerged = Array.isArray(prev.mergedTargets) ? prev.mergedTargets : [];
  let incoming;
  if (isBatch) {
    const results = Array.isArray(resp.results) ? resp.results : [];
    incoming = results.map((item, index) => {
      const cursor = asObject(respCursors[index]) || {};
      const sessionId = asText(item && item.sessionId) || asText(cursor.sessionId);
      return {
        ...cursor,
        ...(sessionId !== '' ? { sessionId } : {}),
        messages: Array.isArray(item && item.messages) ? item.messages : [],
      };
    });
  } else {
    const cursor = asObject(respCursors[0]) || {};
    const sessionId = asText(resp.sessionId) || asText(cursor.sessionId);
    incoming = [
      {
        ...cursor,
        ...(sessionId !== '' ? { sessionId } : {}),
        messages: Array.isArray(resp.messages) ? resp.messages : [],
      },
    ];
  }
  return {
    ...prev,
    waitId,
    kind: isBatch ? 'wait-batch' : 'wait',
    receiptStatus: asText(resp.receiptStatus) || prev.receiptStatus,
    exitReason: typeof resp.exitReason === 'string' ? resp.exitReason : prev.exitReason,
    targetCursors: respCursors.length > 0 ? respCursors : (Array.isArray(prev.targetCursors) ? prev.targetCursors : []),
    observability: asObject(resp.observability) || prev.observability,
    mergedTargets: mergeTargetLists(prevMerged, incoming),
    latestSnapshot: resp,
  };
}

/* ------------------------------------------------------------------ *
 * Merged payload construction
 * ------------------------------------------------------------------ */

function findSnapshotResult(results, target) {
  if (!Array.isArray(results)) return null;
  const sessionId = asText(target && target.sessionId);
  if (sessionId !== '') {
    const bySession = results.find((item) => item && asText(item.sessionId) === sessionId);
    if (bySession) return bySession;
  }
  const chunkId = asText(target && target.chunkId);
  if (chunkId !== '') {
    const byChunk = results.find((item) => item && asText(item.chunkId) === chunkId);
    if (byChunk) return byChunk;
  }
  return null;
}

function buildObservability(receipt, waitId) {
  const base = asObject(receipt && receipt.observability) || {};
  const merged = { ...base, hookContinued: true };
  if (asText(merged.waitId) === '' && waitId !== '') merged.waitId = waitId;
  return merged;
}

function resolvePayloadWaitId(receipt, latest, waitId) {
  return waitId || normalizeWaitId(receipt && receipt.waitId) || normalizeWaitId(latest && latest.waitId);
}

function summarizeBatchResults(results) {
  const list = Array.isArray(results) ? results : [];
  const summary = {
    total: list.length,
    completed: 0,
    stillRunning: 0,
    failed: 0,
    stalled: 0,
    waitingForUser: 0,
  };
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.failed === true || item.ok === false) {
      summary.failed += 1;
      continue;
    }
    if (item.blockedOnUserQuestion === true || item.status === 'waiting_for_user') {
      summary.waitingForUser += 1;
      continue;
    }
    if (item.replyReceived === true) {
      summary.completed += 1;
      continue;
    }
    if (item.status === 'incomplete') {
      summary.failed += 1;
      continue;
    }
    if (item.stalled === true) {
      summary.stalled += 1;
      continue;
    }
    if (item.running === true) {
      summary.stillRunning += 1;
      continue;
    }
    summary.failed += 1;
  }
  return summary;
}

export function buildMergedSinglePayload(receipt, waitId) {
  const prev = asObject(receipt) || {};
  const latest = asObject(prev.latestSnapshot) || {};
  const initial = asObject(prev.initialSnapshot) || {};
  const mergedTarget = Array.isArray(prev.mergedTargets) ? prev.mergedTargets[0] : null;
  const messages = mergeMessages(
    mergeMessages(
      Array.isArray(initial.messages) ? initial.messages : [],
      mergedTarget && Array.isArray(mergedTarget.messages) ? mergedTarget.messages : [],
    ),
    Array.isArray(latest.messages) ? latest.messages : [],
  );
  return {
    ...latest,
    messages,
    waitId: resolvePayloadWaitId(prev, latest, waitId),
    receiptStatus: prev.receiptStatus ?? latest.receiptStatus,
    exitReason: prev.exitReason ?? latest.exitReason,
    targetCursors: Array.isArray(prev.targetCursors)
      ? prev.targetCursors
      : Array.isArray(latest.targetCursors)
        ? latest.targetCursors
        : [],
    observability: buildObservability(prev, waitId),
    hookContinued: true,
  };
}

export function buildMergedBatchPayload(receipt, waitId) {
  const prev = asObject(receipt) || {};
  const latest = asObject(prev.latestSnapshot) || {};
  const initial = asObject(prev.initialSnapshot) || {};
  const latestResults = Array.isArray(latest.results) ? latest.results : [];
  const initialResults = Array.isArray(initial.results) ? initial.results : [];
  const mergedTargets = Array.isArray(prev.mergedTargets) ? prev.mergedTargets : [];

  const results = mergedTargets.map((target) => {
    const safeTarget = asObject(target) || {};
    const fromInitial = findSnapshotResult(initialResults, safeTarget) || {};
    const fromLatest = findSnapshotResult(latestResults, safeTarget) || {};
    const messages = mergeMessages(
      mergeMessages(
        Array.isArray(fromInitial.messages) ? fromInitial.messages : [],
        Array.isArray(safeTarget.messages) ? safeTarget.messages : [],
      ),
      Array.isArray(fromLatest.messages) ? fromLatest.messages : [],
    );
    return {
      ...fromInitial,
      ...fromLatest,
      ...safeTarget,
      messages,
    };
  });
  const finalResults = results.length > 0 ? results : latestResults;
  return {
    ...latest,
    results: finalResults,
    summary: summarizeBatchResults(finalResults),
    waitId: resolvePayloadWaitId(prev, latest, waitId),
    receiptStatus: prev.receiptStatus ?? latest.receiptStatus,
    exitReason: prev.exitReason ?? latest.exitReason,
    targetCursors: Array.isArray(prev.targetCursors)
      ? prev.targetCursors
      : Array.isArray(latest.targetCursors)
        ? latest.targetCursors
        : [],
    observability: buildObservability(prev, waitId),
    hookContinued: true,
  };
}

/* ------------------------------------------------------------------ *
 * W1b+: codex_wait (async Codex job) no-thinking continuation
 * ------------------------------------------------------------------ */

const CODEX_WAIT_STATE_PREFIX = 'codex_wait:';
const CODEX_TERMINAL_TASK_STATUSES = new Set(['completed', 'cancelled', 'failed', 'orphaned', 'timed_out']);

function extractCodexWaitPayload(input) {
  const source = asObject(input) || {};
  const candidates = [source.result, source.toolResult, source.toolResponse, source.output, source.response];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    let value = candidate;
    if (typeof value === 'string') {
      const text = value.trim();
      if (text === '') continue;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
    }
    const obj = asObject(value);
    if (!obj) continue;
    const structured = asObject(obj.structuredContent);
    if (structured && (structured.waitStatus || structured.jobId)) return structured;
    const content = Array.isArray(obj.content) ? obj.content : null;
    if (content) {
      for (const part of content) {
        if (part && part.type === 'text' && typeof part.text === 'string') {
          try {
            const parsed = asObject(JSON.parse(part.text));
            if (parsed && (parsed.waitStatus || parsed.jobId)) return parsed;
          } catch {
            /* not JSON text */
          }
        }
      }
    }
    if (obj.waitStatus || obj.jobId) return obj;
  }
  return null;
}

function normalizeCodexWaitStatus(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isCodexJobRunning(statusView) {
  const view = asObject(statusView) || {};
  const waitStatus = normalizeCodexWaitStatus(view.waitStatus);
  if (waitStatus === 'still_running' || waitStatus === 'timeout') return true;
  const taskStatus =
    normalizeCodexWaitStatus(view.taskStatus) ||
    normalizeCodexWaitStatus(view.status) ||
    normalizeCodexWaitStatus(view.job && view.job.status);
  if (taskStatus === '') return false;
  if (CODEX_TERMINAL_TASK_STATUSES.has(taskStatus)) return false;
  if (waitStatus === 'completed' || waitStatus === 'interrupted' || waitStatus === 'error' || waitStatus === 'stalled') {
    return false;
  }
  return true;
}

async function readCodexJobStatus(jobId, { env, timeoutMs, callBridgeImpl }) {
  try {
    const response = await callBridgeImpl('/bridge/peer/codex/status', {
      scope: 'consult',
      method: 'POST',
      body: { jobId },
      timeoutMs,
      env,
    });
    if (!response || typeof response !== 'object' || response.ok === false) return null;
    return response;
  } catch {
    return null;
  }
}

function mergeCodexWaitPayload(initial, latest, jobId) {
  const first = asObject(initial) || {};
  const last = asObject(latest) || {};
  return {
    ...first,
    ...last,
    ok: last.ok !== undefined ? last.ok : first.ok !== undefined ? first.ok : true,
    provider: 'codex',
    jobId: last.jobId || first.jobId || jobId,
    hookContinued: true,
  };
}

async function runCodexWaitContinuation(
  source,
  matched,
  effectiveArgs,
  outerArgs,
  config,
  opts,
  env,
  callBridgeImpl,
  now,
) {
  const initial = extractCodexWaitPayload(source);
  const jobId = asText(effectiveArgs.jobId) || asText(outerArgs.jobId) || asText(initial && initial.jobId);
  if (jobId === '') return {};
  if (initial) {
    const initialWaitStatus = normalizeCodexWaitStatus(initial.waitStatus);
    if (initialWaitStatus !== '' && initialWaitStatus !== 'timeout' && initialWaitStatus !== 'still_running') {
      return {};
    }
  }
  const startedAt = Number(now());
  const deadlineInfo = resolveSharedCacheDeadlineInfo(
    effectiveArgs,
    outerArgs,
    `${CODEX_WAIT_STATE_PREFIX}${jobId}`,
    env,
    opts,
    config,
    startedAt,
    extractPassThroughDeadlineAtMs(source),
  );
  const identity = resolveSteerIdentity(source, effectiveArgs, outerArgs, env, opts);
  if (deadlineInfo.deadlineAtMs === null) {
    // F5: never invent a new future deadline after the shared entry was
    // evicted. Stop auto-continue and keep the handle for the model.
    const base = initial || {};
    const stopped = {
      ...mergeCodexWaitPayload(initial, null, jobId),
      waitStatus: normalizeCodexWaitStatus(base.waitStatus) || 'timeout',
      taskStatus: asText(base.taskStatus) || 'running',
      hookContinued: false,
      deadlineMissing: true,
      backgroundRunning: true,
      _hookContinue: { stoppedReason: 'deadline_missing', hookContinued: false },
    };
    const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
    return { overwriteResult: JSON.stringify(compactResponse(stopped, { verbose, env })) };
  }
  const cacheDeadlineAt = deadlineInfo.deadlineAtMs;
  const deadlineByConfig = startedAt + config.deadlineSec * 1000;
  const effectiveDeadlineMs = Math.min(deadlineByConfig, cacheDeadlineAt);
  const cacheDeadlineBinding = cacheDeadlineAt <= deadlineByConfig;

  const steerContext = (round) => ({
    waitId: `${CODEX_WAIT_STATE_PREFIX}${jobId}`,
    jobId,
    startedAt,
    now: Number(now()),
    toolName: 'codex_wait',
    round,
    conversationId: identity.conversationId,
    bootId: identity.bootId,
  });

  if (
    initial &&
    normalizeCodexWaitStatus(initial.waitStatus) === 'timeout' &&
    config.steerCheckEnabled &&
    (await detectSteerInterrupt(opts, env, steerContext(0)))
  ) {
    const steerPayload = {
      ...mergeCodexWaitPayload(initial, null, jobId),
      waitStatus: 'steer_interrupted',
      taskStatus: asText(initial.taskStatus) || 'running',
      steerInterrupted: true,
      _hookContinue: { stoppedReason: 'user_steer_interrupt', hookContinued: false },
    };
    const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
    return { overwriteResult: JSON.stringify(compactResponse(steerPayload, { verbose, env })) };
  }

  const statusView = await readCodexJobStatus(jobId, {
    env,
    timeoutMs: Math.max(1_000, config.receiptTimeoutMs),
    callBridgeImpl,
  });
  if (!statusView || !isCodexJobRunning(statusView)) return {};

  let latest = initial || null;
  let completedContinues = 0;
  let stoppedReason = null;

  for (let round = 0; round < config.maxContinues; round += 1) {
    if (config.steerCheckEnabled) {
      const interrupted = await detectSteerInterrupt(opts, env, steerContext(round));
      if (interrupted) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }
    }
    const loopNow = Number(now());
    const remainingSec = (effectiveDeadlineMs - loopNow) / 1000;
    if (!(remainingSec > config.marginSec)) {
      if (cacheDeadlineBinding) stoppedReason = 'cache_deadline';
      break;
    }
    const sliceSec = Math.max(1, Math.min(config.sliceSec, Math.floor(remainingSec - config.marginSec)));
    const httpMs = Math.min(
      Math.max(5_000, (sliceSec + 15) * 1000),
      Math.max(2_000, effectiveDeadlineMs - loopNow),
    );
    let response;
    try {
      response = await callBridgeImpl('/bridge/peer/codex/wait', {
        scope: 'consult',
        method: 'POST',
        body: { jobId, timeoutMs: sliceSec * 1000, timeoutSec: sliceSec },
        timeoutMs: httpMs,
        env,
      });
    } catch {
      break;
    }
    if (!response || typeof response !== 'object' || response.ok === false) break;
    completedContinues += 1;
    latest = response;
    const waitStatus = normalizeCodexWaitStatus(response.waitStatus);
    if (waitStatus !== 'timeout' && waitStatus !== 'still_running') break;
  }

  if (stoppedReason === 'user_steer_interrupt') {
    const steerPayload = {
      ...mergeCodexWaitPayload(initial, latest, jobId),
      waitStatus: 'steer_interrupted',
      taskStatus: asText(latest && latest.taskStatus) || asText(initial && initial.taskStatus) || 'running',
      steerInterrupted: true,
      _hookContinue: { stoppedReason: 'user_steer_interrupt', hookContinued: completedContinues > 0 },
    };
    const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
    return { overwriteResult: JSON.stringify(compactResponse(steerPayload, { verbose, env })) };
  }

  if (completedContinues === 0) return {};
  const merged = mergeCodexWaitPayload(initial, latest, jobId);
  if (stoppedReason) {
    merged._hookContinue = {
      stoppedReason,
      ...(stoppedReason === 'cache_deadline' ? { cacheDeadlineAt } : {}),
      hookContinued: true,
    };
  }
  const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
  return { overwriteResult: JSON.stringify(compactResponse(merged, { verbose, env })) };
}

/* ------------------------------------------------------------------ *
 * Core entry (exported for tests)
 * ------------------------------------------------------------------ */

/**
 * @param {{toolCall?: {name?: string, args?: Record<string, unknown>}, error?: unknown}} input
 * @param {{env?: Record<string, string | undefined>, callBridge?: Function, now?: () => number}} [options]
 * @returns {Promise<Record<string, unknown>>} `{}` or `{overwriteResult: string}`
 */
export async function runPostToolUse(input, options = {}) {
  const opts = asObject(options) || {};
  const env = opts.env || process.env;
  const callBridgeImpl = typeof opts.callBridge === 'function' ? opts.callBridge : callBridge;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;

  const config = readWaitContinueConfig(env);
  if (!config.enabled) return {};

  const source = asObject(input) || {};
  if (isNonEmptyError(source.error)) return {};

  const matched = matchWaitTool(source.toolCall);
  if (!matched) return {};

  const context = extractWaitContext(source.toolCall, matched);
  const waitId = context.waitId;
  const effectiveArgs = asObject(context.effectiveArgs) || {};
  const outerArgs = asObject(source.toolCall && source.toolCall.args) || {};
  if (matched.tool === 'codex_wait') {
    return runCodexWaitContinuation(
      source,
      matched,
      effectiveArgs,
      outerArgs,
      config,
      opts,
      env,
      callBridgeImpl,
      now,
    );
  }
  if (waitId === '') return {};
  const startedAt = Number(now());
  const deadlineInfo = resolveSharedCacheDeadlineInfo(
    effectiveArgs,
    outerArgs,
    waitId,
    env,
    opts,
    config,
    startedAt,
    extractPassThroughDeadlineAtMs(source),
  );
  const identity = resolveSteerIdentity(source, effectiveArgs, outerArgs, env, opts);
  if (deadlineInfo.deadlineAtMs === null) {
    // F5: state entry evicted and no pass-through deadline — stop only, keep
    // the waitId handle. Never synthesize a fresh future deadline.
    const stopped = {
      ok: true,
      waitId,
      waitStatus: 'timeout',
      taskStatus: 'running',
      running: true,
      backgroundRunning: true,
      deadlineMissing: true,
      _hookContinue: { stoppedReason: 'deadline_missing', hookContinued: false },
    };
    const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
    return { overwriteResult: JSON.stringify(compactResponse(stopped, { verbose, env })) };
  }
  const cacheDeadlineAt = deadlineInfo.deadlineAtMs;
  const deadlineByConfig = startedAt + config.deadlineSec * 1000;
  const effectiveDeadlineMs = Math.min(deadlineByConfig, cacheDeadlineAt);
  const cacheDeadlineBinding = cacheDeadlineAt <= deadlineByConfig;

  let currentReceipt = await readWaitReceipt(waitId, {
    env,
    timeoutMs: config.receiptTimeoutMs,
    callBridgeImpl,
  });
  if (!currentReceipt || currentReceipt.receiptStatus !== 'still_running_budget') return {};

  let completedContinues = 0;
  let stoppedReason = null;

  for (let round = 0; round < config.maxContinues; round += 1) {
    if (!currentReceipt || currentReceipt.receiptStatus !== 'still_running_budget') break;

    const loopNow = Number(now());
    if (config.steerCheckEnabled) {
      const interrupted = await detectSteerInterrupt(opts, env, {
        waitId,
        startedAt,
        now: loopNow,
        toolName: matched.tool,
        round,
        conversationId: identity.conversationId,
        bootId: identity.bootId,
      });
      if (interrupted) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }
    }

    const remainingSec = (effectiveDeadlineMs - loopNow) / 1000;
    if (!(remainingSec > config.marginSec)) {
      if (cacheDeadlineBinding) stoppedReason = 'cache_deadline';
      break;
    }

    const sliceSec = Math.max(1, Math.min(config.sliceSec, Math.floor(remainingSec - config.marginSec)));
    const httpMs = Math.min(
      Math.max(5_000, (sliceSec + 15) * 1000),
      Math.max(2_000, effectiveDeadlineMs - loopNow),
    );

    const isBatch =
      matched.tool === 'dsh_create_session'
        ? false
        : (Array.isArray(effectiveArgs.targets) && effectiveArgs.targets.length > 0) ||
          currentReceipt.kind === 'wait-batch';

    let route;
    let body;
    if (isBatch) {
      const built = buildBatchContinuationBody(effectiveArgs, currentReceipt, waitId, sliceSec);
      if (built.targets.length === 0) break;
      route = '/bridge/wait-batch';
      body = built.body;
    } else {
      route = '/bridge/wait';
      body = buildSingleContinuationBody(effectiveArgs, currentReceipt, waitId, sliceSec, matched.tool);
    }

    let response;
    try {
      response = await callBridgeImpl(route, {
        scope: 'read',
        method: 'POST',
        body,
        timeoutMs: httpMs,
        env,
      });
    } catch {
      break;
    }
    if (!response || typeof response !== 'object' || response.ok === false) break;

    completedContinues += 1;
    const refreshed = await readWaitReceipt(waitId, {
      env,
      timeoutMs: config.receiptTimeoutMs,
      callBridgeImpl,
    });
    if (refreshed) {
      currentReceipt = refreshed;
    } else {
      // 回执重读失败时用本次 wait 响应回退，保留已收到的消息。
      currentReceipt = synthesizeReceipt(currentReceipt, response, isBatch, waitId);
    }
  }

  if (completedContinues === 0) {
    if (stoppedReason === 'user_steer_interrupt') {
      const steerPayload = {
        ok: true,
        waitId,
        waitStatus: 'steer_interrupted',
        taskStatus: 'running',
        steerInterrupted: true,
        backgroundRunning: true,
        _hookContinue: { stoppedReason: 'user_steer_interrupt', hookContinued: false },
      };
      const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
      return {
        overwriteResult: JSON.stringify(compactResponse(steerPayload, { verbose, env })),
      };
    }
    return {};
  }

  const finalIsBatch =
    matched.tool !== 'dsh_create_session' &&
    (currentReceipt.kind === 'wait-batch' ||
      (Array.isArray(effectiveArgs.targets) && effectiveArgs.targets.length > 0));
  const mergedPayload = finalIsBatch
    ? buildMergedBatchPayload(currentReceipt, waitId)
    : buildMergedSinglePayload(currentReceipt, waitId);
  if (stoppedReason) {
    mergedPayload._hookContinue = {
      stoppedReason,
      ...(stoppedReason === 'cache_deadline' ? { cacheDeadlineAt } : {}),
    };
  }
  const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
  const finalPayload = compactResponse(mergedPayload, { verbose, env });
  return { overwriteResult: JSON.stringify(finalPayload) };
}

/* ------------------------------------------------------------------ *
 * CLI entry
 * ------------------------------------------------------------------ */

async function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let result = {};
  try {
    result = await runPostToolUse(input, { env: process.env });
  } catch {
    result = {};
  }
  process.stdout.write(`${JSON.stringify(result || {})}\n`);
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch(() => {
    try {
      process.stdout.write('{}\n');
    } catch {
      /* stdout already gone */
    }
  });
}
