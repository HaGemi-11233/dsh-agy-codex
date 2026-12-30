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

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { callBridge } from './lib/bridge-client.mjs';
import { compactResponse } from './lib/sparse-response.mjs';
import {
  WAIT_DEADLINE_DEFAULTS,
  classifyWaitToolBudget,
  deriveWaitGeneration,
  resolveCacheDeadlineInfo,
  resolvePostEffectiveDeadlineAt,
  resolveSliceBudget,
  resolveWaitStartedAtInfo,
} from './lib/wait-policy.mjs';
import {
  SteerInterruptError,
  clearSteerSignal,
  consumeSteerInterruptSignal,
  createSteerWatcher,
  isSteerInterruptError,
  readSteerInterruptEntry,
  readSteerInterruptSignal,
  resolveSteerSignalPath,
  sanitizeSteerSignal,
  writeSteerInterruptSignal,
  writeSteerSignal,
} from './lib/steer-signal.mjs';

export {
  SteerInterruptError,
  clearSteerSignal,
  consumeSteerInterruptSignal,
  createSteerWatcher,
  isSteerInterruptError,
  readSteerInterruptEntry,
  readSteerInterruptSignal,
  resolveSteerSignalPath,
  sanitizeSteerSignal,
  writeSteerInterruptSignal,
  writeSteerSignal,
};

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

function firstNonEmptyText(...values) {
  for (const value of values) {
    const text = asText(value);
    if (text !== '') return text;
  }
  return '';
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
  const stateEntry = readWaitDeadlineStateEntry(env, opts, waitId);
  const stateDocument = readWaitDeadlineStateDocument(env, opts);
  const stateDocumentHasEntries = Boolean(stateDocument && Object.keys(stateDocument).length > 0);
  const ttlSec = Number(config && config.defaultCacheTtlSec);
  const safeTtl =
    Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : WAIT_CONTINUE_DEFAULTS.defaultCacheTtlSec;
  // The pass-through deadline on an MCP result is the *call* deadline (240s
  // cap), not the whole-wait cache deadline. Never let it shorten a shared
  // 270s state deadline; it is only a fallback when no cache deadline exists.
  const info = resolveCacheDeadlineInfo({
    effectiveArgs,
    outerArgs,
    stateEntry,
    stateDocumentHasEntries,
    opts,
    env,
    startedAtMs: startedAt,
    defaultTtlSec: safeTtl,
    extraCallDeadlineAtMs: extraDeadlineAtMs,
  });
  return {
    deadlineAtMs: info.deadlineAtMs,
    cacheDeadlineAt: info.cacheDeadlineAt,
    callDeadlineAtMs: info.callDeadlineAtMs,
    source: info.source,
    fromState: info.fromState,
    stateEntry: info.stateEntry,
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

/** Extract the first structured tool payload from a hook input/output. */
function extractToolPayload(input) {
  const source = asObject(input) || {};
  const candidates = [
    source.result,
    source.toolResult,
    source.toolResponse,
    source.output,
    source.response,
    source,
  ];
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
    if (structured && Object.keys(structured).length > 0) return structured;
    if (Array.isArray(obj.content)) {
      for (const part of obj.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') {
          try {
            const parsed = asObject(JSON.parse(part.text));
            if (
              parsed &&
              (parsed.waitStatus ||
                parsed.jobId ||
                parsed.status ||
                parsed.waitId ||
                parsed.results ||
                parsed.targetCursors ||
                parsed.messages ||
                parsed.sessionId)
            ) {
              return parsed;
            }
          } catch {
            /* not JSON text */
          }
        }
      }
    }
    if (
      obj.waitStatus ||
      obj.jobId ||
      obj.status ||
      obj.waitId ||
      obj.results ||
      obj.targetCursors ||
      obj.messages ||
      obj.sessionId
    ) {
      return obj;
    }
  }
  return null;
}

/** True when the MCP call already returned a Steer stop (never resume). */
function hasSteerInterruptedResult(input) {
  const source = asObject(input) || {};
  const seen = new Set();
  const check = (value, depth) => {
    if (value === null || value === undefined || depth > 5) return false;
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text.startsWith('{') && !text.startsWith('[')) return false;
      try {
        return check(JSON.parse(text), depth + 1);
      } catch {
        return false;
      }
    }
    if (Array.isArray(value)) return value.some((item) => check(item, depth + 1));
    if (typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    if (value.waitStatus === 'steer_interrupted' || value.steerInterrupted === true) return true;
    for (const key of [
      'structuredContent',
      'content',
      'result',
      'toolResult',
      'toolResponse',
      'output',
      'response',
      'data',
    ]) {
      if (check(value[key], depth + 1)) return true;
    }
    return false;
  };
  return (
    check(source.result, 0) ||
    check(source.toolResult, 0) ||
    check(source.toolResponse, 0) ||
    check(source.output, 0) ||
    check(source.response, 0) ||
    check(source, 0)
  );
}

/**
 * Call a bridge implementation while racing it against the watcher's
 * AbortSignal. The extra `signal` option is additive and ignored by older
 * callBridge implementations, so backward compatibility is preserved.
 */
async function callBridgeWithSignal(callBridgeImpl, route, bridgeOptions, signal) {
  const call = Promise.resolve().then(() =>
    callBridgeImpl(route, signal ? { ...bridgeOptions, signal } : bridgeOptions),
  );
  if (!signal) return call;
  if (signal.aborted) {
    call.catch(() => {});
    throw new SteerInterruptError();
  }
  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      call.catch(() => {});
      rejectPromise(new SteerInterruptError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    call.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        rejectPromise(error);
      },
    );
  });
}

function numericSeq(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.floor(numeric);
}

/** Only ever return a cursor the bridge actually confirmed; never lastSeq+1. */
function resolveSafeNextSeq(receipt, effectiveArgs, sourcePayload) {
  for (const cursor of receiptCursors(receipt)) {
    const value = numericSeq(cursor && cursor.nextSeq);
    if (value !== null) return value;
  }
  const sourceCursors = [
    sourcePayload && sourcePayload.targetCursors,
    sourcePayload && sourcePayload.latestSnapshot && sourcePayload.latestSnapshot.targetCursors,
    sourcePayload && sourcePayload.structuredContent && sourcePayload.structuredContent.targetCursors,
  ];
  for (const cursors of sourceCursors) {
    if (!Array.isArray(cursors)) continue;
    for (const cursor of cursors) {
      const value = numericSeq(cursor && cursor.nextSeq);
      if (value !== null) return value;
    }
  }
  const candidates = [
    receipt && receipt.nextSeq,
    receipt && receipt.latestSnapshot && receipt.latestSnapshot.nextSeq,
    sourcePayload && sourcePayload.nextSeq,
    sourcePayload && sourcePayload.structuredContent && sourcePayload.structuredContent.nextSeq,
    effectiveArgs && effectiveArgs.sinceSeq,
  ];
  for (const candidate of candidates) {
    const value = numericSeq(candidate);
    if (value !== null) return value;
  }
  return null;
}

function resolveConfirmedSessionId(receipt, effectiveArgs, sourcePayload) {
  for (const cursor of receiptCursors(receipt)) {
    const value = asText(cursor && cursor.sessionId);
    if (value !== '') return value;
  }
  return firstNonEmptyText(
    receipt && receipt.sessionId,
    receipt && receipt.latestSnapshot && receipt.latestSnapshot.sessionId,
    sourcePayload && sourcePayload.sessionId,
    sourcePayload && sourcePayload.structuredContent && sourcePayload.structuredContent.sessionId,
    effectiveArgs && effectiveArgs.sessionId,
  );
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

async function readWaitReceipt(waitId, { env, timeoutMs, callBridgeImpl, signal }) {
  try {
    const response = await callBridgeWithSignal(
      callBridgeImpl,
      '/bridge/wait/receipt',
      {
        scope: 'read',
        method: 'POST',
        body: { waitId },
        timeoutMs,
        env,
      },
      signal,
    );
    if (!response || typeof response !== 'object' || response.ok === false) return null;
    const receipt = response.receipt;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
    if (normalizeWaitId(receipt.waitId) !== waitId) return null;
    return receipt;
  } catch (error) {
    if (isSteerInterruptError(error) || (signal && signal.aborted)) {
      throw error instanceof Error ? error : new SteerInterruptError();
    }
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

async function readCodexJobStatus(jobId, { env, timeoutMs, callBridgeImpl, signal }) {
  try {
    const response = await callBridgeWithSignal(
      callBridgeImpl,
      '/bridge/peer/codex/status',
      {
        scope: 'consult',
        method: 'POST',
        body: { jobId },
        timeoutMs,
        env,
      },
      signal,
    );
    if (!response || typeof response !== 'object' || response.ok === false) return null;
    return response;
  } catch (error) {
    if (isSteerInterruptError(error) || (signal && signal.aborted)) {
      throw error instanceof Error ? error : new SteerInterruptError();
    }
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

/**
 * Unified Steer stop payload. Required contract fields are restored after
 * sparse compaction, because the compactor intentionally drops batch
 * `targetCursors` and may fold `waitStatus` into `status`.
 */
function buildSteerOverwritePayload(input = {}) {
  const source = asObject(input) || {};
  const mode = source.mode === 'codex' ? 'codex' : 'dsh';
  const waitId = asText(source.waitId);
  const jobId = asText(source.jobId);
  const receipt = asObject(source.receipt);
  const effectiveArgs = asObject(source.effectiveArgs) || {};
  const outerArgs = asObject(source.outerArgs) || {};
  const sourcePayload = asObject(source.sourcePayload) || {};
  const identity = asObject(source.identity) || {};
  const batch = source.batch === true;
  const completedContinues = Number(source.completedContinues) > 0 ? Number(source.completedContinues) : 0;
  const cacheDeadlineAt = source.cacheDeadlineAt;

  let base = {};
  if (mode === 'codex') {
    base = mergeCodexWaitPayload(source.initial, source.latest, jobId);
  } else if (source.receipt) {
    base = batch
      ? buildMergedBatchPayload(receipt, waitId)
      : buildMergedSinglePayload(receipt, waitId);
  } else if (Object.keys(sourcePayload).length > 0) {
    base = { ...sourcePayload };
  }

  const sessionId =
    mode === 'codex'
      ? firstNonEmptyText(identity.conversationId, effectiveArgs.sessionId, base.sessionId)
      : resolveConfirmedSessionId(receipt, effectiveArgs, sourcePayload);
  const nextSeq = resolveSafeNextSeq(receipt, effectiveArgs, sourcePayload);
  let targetCursors;
  if (batch) {
    if (Array.isArray(base.targetCursors)) targetCursors = base.targetCursors;
    else if (receipt && Array.isArray(receipt.targetCursors)) targetCursors = receipt.targetCursors;
    else if (receipt && receipt.latestSnapshot && Array.isArray(receipt.latestSnapshot.targetCursors)) {
      targetCursors = receipt.latestSnapshot.targetCursors;
    } else if (Array.isArray(sourcePayload.targetCursors)) targetCursors = sourcePayload.targetCursors;
    else targetCursors = [];
  }

  const payload = {
    ...base,
    ok: true,
    waitStatus: 'steer_interrupted',
    reason: 'user_input_steer',
    steerInterrupted: true,
    backgroundRunning: true,
    ...(mode === 'codex' ? { jobId: jobId || base.jobId } : {}),
    ...(waitId !== '' ? { waitId } : base.waitId ? { waitId: base.waitId } : {}),
    ...(sessionId !== '' ? { sessionId } : {}),
    ...(nextSeq !== null ? { nextSeq } : {}),
    ...(batch ? { targetCursors, results: Array.isArray(base.results) ? base.results : [] } : {}),
    hookContinued: completedContinues > 0,
    _hookContinue: {
      ...(asObject(base._hookContinue)),
      stoppedReason: 'user_steer_interrupt',
      hookContinued: completedContinues > 0,
      ...(cacheDeadlineAt !== null && cacheDeadlineAt !== undefined ? { cacheDeadlineAt } : {}),
    },
  };
  const verbose = effectiveArgs.verbose === true || outerArgs.verbose === true;
  const compacted = compactResponse(payload, { verbose, env: source.env || process.env });
  const required = [
    'ok',
    'waitStatus',
    'reason',
    'steerInterrupted',
    'backgroundRunning',
    'waitId',
    'sessionId',
    'nextSeq',
    'targetCursors',
    'results',
    'jobId',
    'hookContinued',
    '_hookContinue',
  ];
  for (const key of required) {
    if (payload[key] !== undefined) compacted[key] = payload[key];
  }
  if (batch) {
    if (!Array.isArray(compacted.targetCursors)) compacted.targetCursors = targetCursors || [];
    if (!Array.isArray(compacted.results)) compacted.results = Array.isArray(base.results) ? base.results : [];
  }
  return compacted;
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
  const controlWaitId = `${CODEX_WAIT_STATE_PREFIX}${jobId}`;
  const nowMs = Number(now());
  const postStartedAtMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  const stateEntry = readWaitDeadlineStateEntry(env, opts, controlWaitId);
  const startedInfo = resolveWaitStartedAtInfo({
    stateEntry,
    effectiveArgs,
    outerArgs,
    opts,
    env,
    fallbackMs: postStartedAtMs,
  });
  const waitStartedAt = startedInfo.startedAtMs;
  const generation = deriveWaitGeneration({
    generation:
      (stateEntry && stateEntry.generation) ||
      effectiveArgs.generation ||
      outerArgs.generation,
    waitId: controlWaitId,
    startedAtMs: waitStartedAt,
  });
  const deadlineInfo = resolveSharedCacheDeadlineInfo(
    effectiveArgs,
    outerArgs,
    controlWaitId,
    env,
    opts,
    config,
    waitStartedAt,
    extractPassThroughDeadlineAtMs(source),
  );
  const identity = resolveSteerIdentity(source, effectiveArgs, outerArgs, env, opts);
  const steerContext = {
    waitId: controlWaitId,
    jobId,
    startedAt: waitStartedAt,
    now: postStartedAtMs,
    toolName: 'codex_wait',
    conversationId: identity.conversationId,
    sessionId: identity.conversationId,
    bootId: identity.bootId,
    generation,
  };
  const watcher = config.steerCheckEnabled
    ? createSteerWatcher({
        signalPath: resolveSteerSignalPath(env, opts),
        startedAt: waitStartedAt,
        context: steerContext,
        env,
        opts,
        checkSteerInterrupt: opts.checkSteerInterrupt,
        pollMs: opts.steerPollMs,
      })
    : null;
  if (watcher) watcher.start();
  const steerEnabled = Boolean(watcher);
  const signal = watcher ? watcher.signal : undefined;

  try {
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
    const deadlineByConfig = postStartedAtMs + config.deadlineSec * 1000;
    const effectiveDeadlineMs = resolvePostEffectiveDeadlineAt({
      cacheDeadlineAt,
      postStartedAtMs,
      deadlineSec: config.deadlineSec,
    });
    const cacheDeadlineBinding = cacheDeadlineAt <= deadlineByConfig;

    const steerResult = (latest, completedContinues) => ({
      overwriteResult: JSON.stringify(
        buildSteerOverwritePayload({
          mode: 'codex',
          jobId,
          waitId: controlWaitId,
          effectiveArgs,
          outerArgs,
          identity,
          initial,
          latest,
          sourcePayload: latest || initial,
          completedContinues,
          cacheDeadlineAt,
          env,
        }),
      ),
    });

    if (
      initial &&
      normalizeCodexWaitStatus(initial.waitStatus) === 'timeout' &&
      steerEnabled &&
      (await watcher.check())
    ) {
      return steerResult(null, 0);
    }

    let statusView;
    try {
      statusView = await readCodexJobStatus(jobId, {
        env,
        timeoutMs: Math.max(1_000, config.receiptTimeoutMs),
        callBridgeImpl,
        signal,
      });
    } catch (error) {
      if (isSteerInterruptError(error) || (steerEnabled && watcher.isInterrupted())) {
        return steerResult(null, 0);
      }
      statusView = null;
    }
    if (steerEnabled && watcher.isInterrupted()) return steerResult(null, 0);
    if (!statusView || !isCodexJobRunning(statusView)) return {};

    let latest = initial || null;
    let completedContinues = 0;
    let stoppedReason = null;

    for (let round = 0; round < config.maxContinues; round += 1) {
      if (steerEnabled && (await watcher.check())) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }
      const loopNow = Number(now());
      const sliceBudget = resolveSliceBudget({
        effectiveDeadlineMs,
        nowMs: loopNow,
        marginMs: config.marginSec * 1000,
        sliceSec: config.sliceSec,
      });
      if (!sliceBudget.feasible) {
        if (cacheDeadlineBinding) stoppedReason = 'cache_deadline';
        break;
      }
      const sliceSec = sliceBudget.sliceSec;
      const httpMs = Math.min(
        Math.max(5_000, (sliceSec + 15) * 1000),
        Math.max(1_000, sliceBudget.remainingMs),
      );
      let response;
      try {
        response = await callBridgeWithSignal(
          callBridgeImpl,
          '/bridge/peer/codex/wait',
          {
            scope: 'consult',
            method: 'POST',
            body: { jobId, timeoutMs: sliceSec * 1000, timeoutSec: sliceSec },
            timeoutMs: httpMs,
            env,
          },
          signal,
        );
      } catch (error) {
        if (isSteerInterruptError(error) || (steerEnabled && watcher.isInterrupted())) {
          stoppedReason = 'user_steer_interrupt';
        }
        break;
      }
      if (!response || typeof response !== 'object' || response.ok === false) break;
      completedContinues += 1;
      latest = response;
      const waitStatus = normalizeCodexWaitStatus(response.waitStatus);
      if (waitStatus === 'steer_interrupted' || response.steerInterrupted === true) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }
      if (waitStatus !== 'timeout' && waitStatus !== 'still_running') break;
      if (steerEnabled && (await watcher.check())) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }
    }

    if (stoppedReason === 'user_steer_interrupt' || (steerEnabled && watcher.isInterrupted())) {
      return steerResult(latest, completedContinues);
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
  } finally {
    if (watcher) watcher.dispose();
  }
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

  // Zero-second hard guard: intercept before any receipt read and before the
  // Codex branch, even when the caller manually supplied a waitId.
  if (!classifyWaitToolBudget(source.toolCall, matched).shouldContinue) return {};

  // If the MCP call itself already returned steer_interrupted, never resume.
  if (hasSteerInterruptedResult(source)) return {};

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

  const nowMs = Number(now());
  const postStartedAtMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  const stateEntry = readWaitDeadlineStateEntry(env, opts, waitId);
  const startedInfo = resolveWaitStartedAtInfo({
    stateEntry,
    effectiveArgs,
    outerArgs,
    opts,
    env,
    fallbackMs: postStartedAtMs,
  });
  const waitStartedAt = startedInfo.startedAtMs;
  const generation = deriveWaitGeneration({
    generation:
      (stateEntry && stateEntry.generation) ||
      effectiveArgs.generation ||
      outerArgs.generation,
    waitId,
    startedAtMs: waitStartedAt,
  });
  const deadlineInfo = resolveSharedCacheDeadlineInfo(
    effectiveArgs,
    outerArgs,
    waitId,
    env,
    opts,
    config,
    waitStartedAt,
    extractPassThroughDeadlineAtMs(source),
  );
  const identity = resolveSteerIdentity(source, effectiveArgs, outerArgs, env, opts);
  const sourcePayload = extractToolPayload(source);
  const steerContext = {
    waitId,
    startedAt: waitStartedAt,
    now: postStartedAtMs,
    toolName: matched.tool,
    conversationId: identity.conversationId,
    sessionId: identity.conversationId,
    bootId: identity.bootId,
    generation,
  };
  const watcher = config.steerCheckEnabled
    ? createSteerWatcher({
        signalPath: resolveSteerSignalPath(env, opts),
        startedAt: waitStartedAt,
        context: steerContext,
        env,
        opts,
        checkSteerInterrupt: opts.checkSteerInterrupt,
        pollMs: opts.steerPollMs,
      })
    : null;
  if (watcher) watcher.start();
  const steerEnabled = Boolean(watcher);
  const signal = watcher ? watcher.signal : undefined;

  try {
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
    const deadlineByConfig = postStartedAtMs + config.deadlineSec * 1000;
    const effectiveDeadlineMs = resolvePostEffectiveDeadlineAt({
      cacheDeadlineAt,
      postStartedAtMs,
      deadlineSec: config.deadlineSec,
    });
    const cacheDeadlineBinding = cacheDeadlineAt <= deadlineByConfig;
    const isBatchFor = (receipt) =>
      matched.tool === 'dsh_create_session'
        ? false
        : (Array.isArray(effectiveArgs.targets) && effectiveArgs.targets.length > 0) ||
          Boolean(receipt && receipt.kind === 'wait-batch');
    const steerResult = (receipt, completedContinues) => ({
      overwriteResult: JSON.stringify(
        buildSteerOverwritePayload({
          mode: 'dsh',
          waitId,
          receipt,
          effectiveArgs,
          outerArgs,
          sourcePayload,
          completedContinues,
          cacheDeadlineAt,
          identity,
          batch: isBatchFor(receipt),
          env,
        }),
      ),
    });

    // Check before the first receipt as well as during its HTTP call.
    if (steerEnabled && (await watcher.check())) return steerResult(null, 0);

    let currentReceipt = null;
    try {
      currentReceipt = await readWaitReceipt(waitId, {
        env,
        timeoutMs: config.receiptTimeoutMs,
        callBridgeImpl,
        signal,
      });
    } catch (error) {
      if (isSteerInterruptError(error) || (steerEnabled && watcher.isInterrupted())) {
        return steerResult(null, 0);
      }
      currentReceipt = null;
    }
    if (steerEnabled && watcher.isInterrupted()) return steerResult(currentReceipt, 0);
    if (!currentReceipt || currentReceipt.receiptStatus !== 'still_running_budget') return {};

    let completedContinues = 0;
    let stoppedReason = null;

    for (let round = 0; round < config.maxContinues; round += 1) {
      if (!currentReceipt || currentReceipt.receiptStatus !== 'still_running_budget') break;
      if (steerEnabled && (await watcher.check())) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }

      const loopNow = Number(now());
      const sliceBudget = resolveSliceBudget({
        effectiveDeadlineMs,
        nowMs: loopNow,
        marginMs: config.marginSec * 1000,
        sliceSec: config.sliceSec,
      });
      if (!sliceBudget.feasible) {
        if (cacheDeadlineBinding) stoppedReason = 'cache_deadline';
        break;
      }
      const sliceSec = sliceBudget.sliceSec;
      const httpMs = Math.min(
        Math.max(5_000, (sliceSec + 15) * 1000),
        Math.max(1_000, sliceBudget.remainingMs),
      );

      const isBatch = isBatchFor(currentReceipt);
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
        response = await callBridgeWithSignal(
          callBridgeImpl,
          route,
          {
            scope: 'read',
            method: 'POST',
            body,
            timeoutMs: httpMs,
            env,
          },
          signal,
        );
      } catch (error) {
        if (isSteerInterruptError(error) || (steerEnabled && watcher.isInterrupted())) {
          stoppedReason = 'user_steer_interrupt';
        }
        break;
      }
      if (!response || typeof response !== 'object' || response.ok === false) break;

      completedContinues += 1;
      const fallbackReceipt = synthesizeReceipt(currentReceipt, response, isBatch, waitId);
      if (
        response.waitStatus === 'steer_interrupted' ||
        response.steerInterrupted === true ||
        (steerEnabled && (await watcher.check()))
      ) {
        currentReceipt = fallbackReceipt;
        stoppedReason = 'user_steer_interrupt';
        break;
      }

      // Post-shard receipt re-read, raced against Steer as well.
      let refreshed = null;
      try {
        refreshed = await readWaitReceipt(waitId, {
          env,
          timeoutMs: config.receiptTimeoutMs,
          callBridgeImpl,
          signal,
        });
      } catch (error) {
        if (isSteerInterruptError(error) || (steerEnabled && watcher.isInterrupted())) {
          currentReceipt = fallbackReceipt;
          stoppedReason = 'user_steer_interrupt';
          break;
        }
      }
      currentReceipt = refreshed || fallbackReceipt;
      if (steerEnabled && (await watcher.check())) {
        stoppedReason = 'user_steer_interrupt';
        break;
      }
    }

    if (stoppedReason === 'user_steer_interrupt' || (steerEnabled && watcher.isInterrupted())) {
      return steerResult(currentReceipt, completedContinues);
    }
    if (completedContinues === 0) return {};

    const finalIsBatch = isBatchFor(currentReceipt);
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
  } finally {
    if (watcher) watcher.dispose();
  }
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
