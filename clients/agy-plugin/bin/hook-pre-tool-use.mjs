#!/usr/bin/env node
/**
 * AGY PreToolUse hook（dsh-bridge 三端薄客户端）。
 *
 * 五件事，互不干扰：
 *   A. 安全放行：只自动放行本桥的 DSH 工具（15 个）；`dsh_dispatch_chunks` 属已知 exec
 *      工具但保持宿主审批（`decision:"ask"`），其余工具一律 `decision:"ask"`，
 *      交回宿主自己的 Allow / "Always Allow" 缓存判定。空 `{}` 会被 AGY 当成拒绝，
 *      所以非本桥工具必须显式输出 `ask`。
 *   B. 预算前置交接：发起下一次工具调用前读轮次/预算计数器，越过软阈值就把
 *      「先落盘 runId 状态、未决验收项、原文契约指针」注入 `reason`，越过硬阈值
 *      升级为 handoff-required。只改提示文本，绝不影响安全判定。
 *   C. W1b waitId 注入：仅为本桥 dsh_wait（以及 waitTimeoutSec>0 的 dsh_create_session）
 *      注入唯一 waitId，并记录共享绝对 cacheDeadlineAt 供 PostToolUse 使用；
 *      `DSH_BRIDGE_HOOK_WAIT_CONTINUE=off` 可一键退回。
 *   D. W2 Read Guard：原生 read_file 无范围整读 >16KB 非多媒体文件时拒绝（deny），
 *      放行必须 `{"decision":"allow"}`，绝不返回 ask 或 {}；
 *      `DSH_BRIDGE_HOOK_READ_GUARD=off` 可一键退回。
 *   E. W3 双向经济性熔断器：观测正向（连续无委派重 I/O）与反向
 *      （dsh_create_session 极小改动）越界信号，仅把提示合入 reason；
 *      enforce 模式达到阈值时才 deny。所有异常内部吞掉，绝不影响安全判定；
 *      `DSH_BRIDGE_CIRCUIT_BREAKER_MODE=off` 可一键关闭。
 *
 * 注意 AGY 的 PreToolUse 走严格 protojson 反序列化：顶层只允许
 * `decision` / `reason` / `permissionOverrides` / `overwrite`，
 * 严禁输出 `handoff` / `additionalContext` 等非标准字段。
 *
 * 本 hook 不访问网络、不需要任何密钥（纯本地判定），因此也不读发现文件。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { evaluateReadFileGuard, hashFilePath, recordReadGuardMetric } from './read-guard.mjs';
import { observeCircuitBreaker } from './lib/circuit-breaker.mjs';

/** 本桥自动放行的 15 个工具（与 tri-agy-mcp.mjs 的 TOOLS 对应）。 */
const ALLOWED_DSH_TOOLS = new Set([
  'tri_status',
  'dsh_context',
  'dsh_wait',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_quote_session',
  'dsh_cli_sessions',
  'codex_consult',
  'codex_review',
  'bridge_plan_chunks',
  'dsh_exec',
  'dsh_create_session',
  'dsh_send_message',
  'dsh_cancel_turn',
]);

/** 已知但必须由宿主审批的本桥工具：不进入自动放行白名单。 */
const APPROVAL_REQUIRED_DSH_TOOLS = new Set(['dsh_dispatch_chunks']);
const KNOWN_DSH_TOOLS = new Set([...ALLOWED_DSH_TOOLS, ...APPROVAL_REQUIRED_DSH_TOOLS]);

/**
 * AGY 的工具前缀是 `<plugin-name>_<server-name>`：
 *   - `dsh-bridge_dsh`      本版正式前缀（plugin.json name = dsh-bridge）；
 *   - `dsh-agy-bridge_dsh`  旧插件名的存量前缀，平滑升级保留；
 *   - `dsh`                 直接以 mcp_config.json 的 server key 调用的裸名。
 */
const ALLOWED_SERVERS = new Set(['dsh-bridge_dsh', 'dsh-agy-bridge_dsh', 'dsh']);

/* ------------------------------------------------------------------ *
 * A. 安全放行
 * ------------------------------------------------------------------ */

function passThrough() {
  // 显式 ask：尊重宿主自己的 Allow 规则与 "Always Allow" 缓存，
  // 绝不能把第三方 MCP 工具静默拒绝。
  process.stdout.write('{"decision":"ask"}\n');
  process.exit(0);
}

/**
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @returns {{server: string, tool: string, form: 'lazy' | 'direct'} | null}
 */
export function matchDshTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  // Case 1：AGY 的惰性 MCP 分发器（call_mcp_tool / mcp_tool / mcp）。
  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (ALLOWED_SERVERS.has(serverArg) && KNOWN_DSH_TOOLS.has(toolArg)) {
    return { server: serverArg, tool: toolArg, form: 'lazy' };
  }

  // Case 2：直接/命名空间化的工具名。同时兼容单下划线、双下划线与 `server/tool`。
  const match = /^(?:mcp_+)?(dsh-bridge_dsh|dsh-agy-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (match && KNOWN_DSH_TOOLS.has(match[2].toLowerCase())) {
    return { server: match[1], tool: match[2].toLowerCase(), form: 'direct' };
  }

  return null;
}

/* ------------------------------------------------------------------ *
 * A2. dsh_wait 唯一 waitId 注入（W1b）
 * ------------------------------------------------------------------ */

const WAIT_CONTINUE_DISABLED = new Set(['off', '0', 'false', 'no', 'disabled']);

/** 一键退回开关：默认开启；off/0/false/no/disabled（大小写不敏感）时关闭。 */
export function isWaitContinueHookEnabled(env = process.env) {
  const raw = env && env.DSH_BRIDGE_HOOK_WAIT_CONTINUE != null
    ? String(env.DSH_BRIDGE_HOOK_WAIT_CONTINUE).trim().toLowerCase()
    : '';
  return !WAIT_CONTINUE_DISABLED.has(raw);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function generateWaitId() {
  return `wrc_${randomUUID()}`;
}

/**
 * 为命中的 dsh_wait / dsh_create_session(waitTimeoutSec>0) 调用生成 AGY
 * PreToolUse 的浅合并 `overwrite`。
 *
 * - Lazy（call_mcp_tool / mcp_tool / mcp）：注入 `Arguments` 或 `arguments`
 *   （保留原有键名）内的 `waitId`；
 * - Direct（命名空间工具名）：注入顶层 `waitId`。
 * 已有非空字符串 waitId、非等待候选工具或开关关闭时返回 null（不改写）。
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @param {{tool?: string, form?: string} | null} matched
 * @param {Record<string, string | undefined>} [env]
 * @param {() => string} [makeWaitId]
 * @returns {Record<string, unknown> | null}
 */
export function buildWaitIdOverwrite(toolCall, matched, env = process.env, makeWaitId = generateWaitId) {
  if (!isWaitContinueHookEnabled(env)) return null;
  if (!matched || !isWaitDeadlineCandidate(toolCall, matched)) return null;
  if (!toolCall || typeof toolCall !== 'object') return null;

  const args = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {};
  const nextWaitId = typeof makeWaitId === 'function' ? makeWaitId() : generateWaitId();
  if (!isNonEmptyString(nextWaitId)) return null;

  if (matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const orig = args[argKey] && typeof args[argKey] === 'object' && !Array.isArray(args[argKey])
      ? args[argKey]
      : {};
    if (isNonEmptyString(orig.waitId)) return null;
    return { [argKey]: { ...orig, waitId: nextWaitId } };
  }

  if (isNonEmptyString(args.waitId)) return null;
  return { waitId: nextWaitId };
}

/* ------------------------------------------------------------------ *
 * A3. 统一绝对 cacheDeadlineAt（W1b+）
 * ------------------------------------------------------------------ */

export const WAIT_DEADLINE_DEFAULTS = Object.freeze({
  defaultCacheTtlSec: 270,
  minCacheTtlSec: 30,
  maxCacheTtlSec: 600,
  stateFileName: 'wait-deadline-state.json',
});

function clampNumber(raw, fallback, min, max, integer = false) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (text === '') return fallback;
  let numeric = Number(text);
  if (!Number.isFinite(numeric)) return fallback;
  if (integer) numeric = Math.floor(numeric);
  return Math.min(max, Math.max(min, numeric));
}

function toEpochMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.floor(numeric);
}

/** 读取 toolCall 的有效参数（Lazy 取内层 Arguments/arguments，Direct 取顶层 args）。 */
function effectiveWaitArgs(toolCall, matched) {
  const args =
    toolCall && typeof toolCall === 'object' && toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {};
  if (matched && matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const inner = args[argKey] && typeof args[argKey] === 'object' && !Array.isArray(args[argKey]) ? args[argKey] : {};
    return { outer: args, inner, argKey };
  }
  return { outer: args, inner: args, argKey: null };
}

function hasPositiveWaitTimeout(toolCall, matched) {
  const { inner, outer } = effectiveWaitArgs(toolCall, matched);
  const raw = inner.waitTimeoutSec !== undefined ? inner.waitTimeoutSec : outer.waitTimeoutSec;
  const numeric = Number(raw);
  return Number.isFinite(numeric) && numeric > 0;
}

/**
 * 识别本桥 dsh_create_session（安全判定仍为 ask，仅用于 waitTimeoutSec>0 的等待截止状态与 waitId 注入）。
 */
export function matchCreateSessionWaitTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (
    ['call_mcp_tool', 'mcp_tool', 'mcp'].includes(rawName) &&
    ALLOWED_SERVERS.has(serverArg) &&
    toolArg === 'dsh_create_session'
  ) {
    return { server: serverArg, tool: 'dsh_create_session', form: 'lazy' };
  }

  const match = /^(?:mcp_+)?(dsh-bridge_dsh|dsh-agy-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (match && match[2].toLowerCase() === 'dsh_create_session') {
    return { server: match[1], tool: 'dsh_create_session', form: 'direct' };
  }
  return null;
}

/** dsh_wait 始终需要 waitId/截止状态；dsh_create_session 仅 waitTimeoutSec>0 时需要。 */
export function isWaitDeadlineCandidate(toolCall, matched) {
  if (!matched || typeof matched !== 'object') return false;
  if (matched.tool === 'dsh_wait') return true;
  if (matched.tool === 'dsh_create_session') return hasPositiveWaitTimeout(toolCall, matched);
  return false;
}

export function readCacheTtlSec(env = process.env) {
  return clampNumber(
    env && env.DSH_BRIDGE_CACHE_TTL_SEC,
    WAIT_DEADLINE_DEFAULTS.defaultCacheTtlSec,
    WAIT_DEADLINE_DEFAULTS.minCacheTtlSec,
    WAIT_DEADLINE_DEFAULTS.maxCacheTtlSec,
    true,
  );
}

/**
 * 共享绝对 cacheDeadlineAt 来源优先级：
 * args.cacheDeadlineAt（显式传入）→ DSH_BRIDGE_CACHE_DEADLINE_AT → now + clamp(TTL,30..600) 秒。
 */
export function resolveCacheDeadlineAt(toolCall, matched, env = process.env, nowMs = Date.now()) {
  const { inner, outer } = effectiveWaitArgs(toolCall, matched);
  const explicit = toEpochMs(inner.cacheDeadlineAt) ?? toEpochMs(outer.cacheDeadlineAt);
  if (explicit !== null) return explicit;
  const fromEnv = toEpochMs(env && env.DSH_BRIDGE_CACHE_DEADLINE_AT);
  if (fromEnv !== null) return fromEnv;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return Math.floor(now + readCacheTtlSec(env) * 1000);
}

export function resolveWaitDeadlineStatePath(env = process.env, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  for (const candidate of [
    d.waitDeadlineStatePath,
    d.waitDeadlineStateFile,
    d.deadlineStatePath,
    d.deadlineStateFile,
    d.statePath,
  ]) {
    if (isNonEmptyString(candidate)) return candidate.trim();
  }
  if (env && isNonEmptyString(env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE)) {
    return env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE.trim();
  }
  return join(homedir(), '.dsh', WAIT_DEADLINE_DEFAULTS.stateFileName);
}

function readWaitDeadlineState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 将 waitId -> { cacheDeadlineAt, startedAt, toolName } 写入轻量本地状态（原子写、读写容错不抛错）。
 * @returns {boolean} 是否成功写入
 */
export function recordWaitDeadlineState(waitId, info = {}, env = process.env, deps = {}) {
  try {
    const id = isNonEmptyString(waitId) ? waitId.trim() : '';
    if (!id) return false;
    const cacheDeadlineAt = toEpochMs(info.cacheDeadlineAt);
    if (cacheDeadlineAt === null) return false;
    const now = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
    const nowSafe = Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();
    const startedAt = toEpochMs(info.startedAt) ?? nowSafe;
    const toolName = isNonEmptyString(info.toolName) ? info.toolName.trim() : 'dsh_wait';
    const statePath = resolveWaitDeadlineStatePath(env, deps);
    const state = readWaitDeadlineState(statePath);

    // 清理过期项（默认状态只服务于分钟级续等）并按 startedAt 限制条目数量。
    const cutoff = nowSafe - 3_600_000;
    for (const key of Object.keys(state)) {
      const entry = state[key];
      const ts = entry && typeof entry === 'object' ? Number(entry.startedAt) : NaN;
      if (Number.isFinite(ts) && ts < cutoff) delete state[key];
    }
    state[id] = { cacheDeadlineAt, startedAt, toolName };

    const entries = Object.entries(state).sort(
      (left, right) => Number(left[1]?.startedAt || 0) - Number(right[1]?.startedAt || 0),
    );
    if (entries.length > 200) {
      for (const [key] of entries.slice(0, entries.length - 200)) delete state[key];
    }
    return saveState(statePath, state);
  } catch {
    return false;
  }
}

function waitIdFromOverwrite(overwrite) {
  if (!overwrite || typeof overwrite !== 'object') return '';
  if (isNonEmptyString(overwrite.waitId)) return overwrite.waitId.trim();
  for (const key of ['Arguments', 'arguments']) {
    const inner = overwrite[key];
    if (inner && typeof inner === 'object' && isNonEmptyString(inner.waitId)) return inner.waitId.trim();
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * B. 预算前置交接
 * ------------------------------------------------------------------ */

const BUDGET_SCHEMA_VERSION = 1;
/** 硬件默认：Neon 档 15 预警 / 20 止损；Carbon 用 DSH_BRIDGE_ROUND_LIMIT=12 收紧。 */
const DEFAULT_ROUND_LIMIT = 20;
const DEFAULT_WARN_RATIO = 0.8;
const DEFAULT_REPEAT_EVERY = 3;
const BUDGET_DISABLED = new Set(['off', '0', 'false', 'no', 'disabled']);

function toInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.floor(number));
}

function toFloat(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return number >= 0 ? number : fallback;
}

function shortSha(value) {
  const raw = String(value || '').trim();
  return /^[0-9a-f]{7,40}$/i.test(raw) ? raw.slice(0, 7) : null;
}

function readConfig(env) {
  const rawState = String(env.DSH_BRIDGE_HOOK_STATE || '').trim();
  return {
    enabled: !BUDGET_DISABLED.has(String(env.DSH_BRIDGE_HOOK_BUDGET || '').trim().toLowerCase()),
    runId: String(env.DSH_BRIDGE_RUN_ID || '').trim() || null,
    contractPath: String(env.DSH_BRIDGE_CONTRACT_REF || '').trim() || null,
    contractHead: shortSha(env.DSH_BRIDGE_CONTRACT_HEAD),
    handoffDir: String(env.DSH_BRIDGE_HANDOFF_DIR || '').trim() || null,
    statePath: rawState || null,
    /** 宿主直接给轮次时优先于自身计数器。 */
    roundsExternal: env.DSH_BRIDGE_TOOL_ROUNDS === undefined ? null : toInt(env.DSH_BRIDGE_TOOL_ROUNDS, null),
    roundLimit: env.DSH_BRIDGE_ROUND_LIMIT === undefined ? null : toInt(env.DSH_BRIDGE_ROUND_LIMIT, null),
    warnRatio: env.DSH_BRIDGE_WARN_RATIO === undefined ? null : toFloat(env.DSH_BRIDGE_WARN_RATIO, null),
    repeatEvery: env.DSH_BRIDGE_HANDOFF_EVERY === undefined ? null : toInt(env.DSH_BRIDGE_HANDOFF_EVERY, null),
    budgetUsedUsd: env.DSH_BRIDGE_BUDGET_USED_USD === undefined ? null : toFloat(env.DSH_BRIDGE_BUDGET_USED_USD, null),
    budgetLimitUsd:
      env.DSH_BRIDGE_BUDGET_LIMIT_USD === undefined ? null : toFloat(env.DSH_BRIDGE_BUDGET_LIMIT_USD, null),
  };
}

function resolveStatePath(config) {
  if (config.statePath) return config.statePath;
  return join(tmpdir(), 'dsh-bridge', 'hook-budget.json');
}

function loadState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 原子写（tmp + rename）；只读沙箱里预算守卫退化为「无状态」，不影响放行。 */
function saveState(statePath, state) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const temporary = `${statePath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, statePath);
    return true;
  } catch {
    return false;
  }
}

function evaluateThresholds({ rounds, roundLimit, budgetUsedUsd, budgetLimitUsd, warnRatio }) {
  const triggers = [];
  let escalation = 'none';

  if (roundLimit > 0) {
    const warnAt = Math.max(1, Math.ceil(roundLimit * warnRatio));
    if (rounds >= roundLimit) {
      triggers.push('rounds_hard');
      escalation = 'handoff-required';
    } else if (rounds >= warnAt) {
      triggers.push('rounds_soft');
      escalation = escalation === 'none' ? 'handoff-recommended' : escalation;
    }
  }

  if (budgetLimitUsd > 0) {
    const warnAt = budgetLimitUsd * warnRatio;
    if (budgetUsedUsd >= budgetLimitUsd) {
      triggers.push('budget_hard');
      escalation = 'handoff-required';
    } else if (budgetUsedUsd >= warnAt) {
      triggers.push('budget_soft');
      escalation = escalation === 'none' ? 'handoff-recommended' : escalation;
    }
  }

  return { triggers, escalation, primaryTrigger: triggers[0] || 'none' };
}

const HANDOFF_STEPS = [
  '1) 先落盘 runId 状态：runId / chunks[].workerState / artifactState / gateState / lastCollectedSeq 写入 stateFileHint（原子写）。对话里复述不算落盘。',
  '2) 列全未决验收项：逐条写 chunkId、缺什么、用哪条命令或文件核对；未过门禁的块严禁回填为完成。',
  '3) 写入原文契约指针：contractRef.path（+ gitHead）。新会话第一个动作是读原文契约，禁止摘要、改写或凭记忆重建。',
];

function renderHandoffPrompt(record) {
  const rounds = `${record.rounds.used}/${record.rounds.limit || 'off'}`;
  const budget =
    record.budget.limitUsd > 0
      ? `$${record.budget.usedUsd.toFixed(2)}/$${record.budget.limitUsd.toFixed(2)}`
      : '$off';
  return [
    `[预算前置交接 · trigger=${record.trigger} · escalation=${record.escalation}]`,
    `轮次 ${rounds} · 预算 ${budget} · runId=${record.runId || '(未设置 DSH_BRIDGE_RUN_ID)'}`,
    '在发起下一次工具调用前，先完成三步落盘，再冷切到新会话接续：',
    ...HANDOFF_STEPS,
    `契约指针：${record.contractRef.path || '(未设置 DSH_BRIDGE_CONTRACT_REF)'}${
      record.contractRef.gitHead ? ` @ ${record.contractRef.gitHead}` : ''
    }`,
    `runId 状态文件：${record.stateFileHint}`,
    '不得用本条提示替代落盘文件；也不得在旧会话里继续堆工具轮次来「补完」。',
  ].join('\n');
}

function buildHandoff(config, state, rounds) {
  const roundLimit = config.roundLimit ?? toInt(state.roundLimit, DEFAULT_ROUND_LIMIT);
  const warnRatio = config.warnRatio ?? toFloat(state.warnRatio, DEFAULT_WARN_RATIO);
  const budgetLimitUsd = config.budgetLimitUsd ?? toFloat(state.budgetLimitUsd, 0);
  const budgetUsedUsd = config.budgetUsedUsd ?? toFloat(state.budgetUsedUsd, 0);
  const repeatEvery = config.repeatEvery ?? toInt(state.repeatEvery, DEFAULT_REPEAT_EVERY);

  const { triggers, escalation, primaryTrigger } = evaluateThresholds({
    rounds,
    roundLimit,
    budgetUsedUsd,
    budgetLimitUsd,
    warnRatio,
  });
  if (primaryTrigger === 'none') return null;

  const lastTrigger = String(state.lastHandoffTrigger || '');
  const lastRounds = toInt(state.lastHandoffRounds, -Infinity);
  const due =
    primaryTrigger !== lastTrigger ||
    escalation === 'handoff-required' ||
    !Number.isFinite(lastRounds) ||
    rounds - lastRounds >= repeatEvery;
  if (!due) return null;

  const runId = config.runId || (typeof state.runId === 'string' && state.runId.trim()) || null;
  const handoffDir = config.handoffDir || join(process.cwd(), '.dsh-bridge', 'handoff');
  const stateFileHint = join(handoffDir, `${runId || 'run_unnamed'}.json`);

  const record = {
    schemaVersion: BUDGET_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    trigger: primaryTrigger,
    triggers,
    escalation,
    runId,
    contractRef: { path: config.contractPath || null, gitHead: config.contractHead || null },
    rounds: {
      used: rounds,
      limit: roundLimit,
      warnAt: roundLimit > 0 ? Math.max(1, Math.ceil(roundLimit * warnRatio)) : 0,
    },
    budget: { usedUsd: budgetUsedUsd, limitUsd: budgetLimitUsd },
    stateFileHint,
    steps: HANDOFF_STEPS.slice(),
  };

  record.prompt = renderHandoffPrompt(record);
  return record;
}

/** 计数 → 判阈值 → 必要时生成交接。任何异常都吞掉，绝不影响安全判定。 */
function observeBudget(conversationId, env = process.env) {
  try {
    const config = readConfig(env);
    if (!config.enabled) return null;

    const statePath = resolveStatePath(config);
    const state = loadState(statePath);

    const conversation = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
    if (conversation && state.conversationId && state.conversationId !== conversation && config.roundsExternal === null) {
      state.toolRounds = 0;
      state.lastHandoffTrigger = '';
      delete state.lastHandoffRounds;
      state.handoffCount = 0;
    }

    const rounds = config.roundsExternal !== null ? config.roundsExternal : toInt(state.toolRounds, 0) + 1;
    const handoff = buildHandoff(config, state, rounds);

    if (conversation) state.conversationId = conversation;
    if (rounds > 0) state.toolRounds = rounds;
    state.schemaVersion = BUDGET_SCHEMA_VERSION;
    state.updatedAt = new Date().toISOString();
    if (config.runId) state.runId = config.runId;
    if (handoff) {
      state.lastHandoffAt = handoff.generatedAt;
      state.lastHandoffTrigger = handoff.trigger;
      state.lastHandoffRounds = rounds;
      state.handoffCount = toInt(state.handoffCount, 0) + 1;
      state.lastHandoff = handoff;
    }
    saveState(statePath, state);

    return handoff;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

function extractReadFilePath(toolCall) {
  const args = toolCall && typeof toolCall === 'object' && toolCall.args && typeof toolCall.args === 'object'
    ? toolCall.args
    : {};
  const raw = args.Path ?? args.path;
  if (raw == null) return '';
  return String(raw).trim();
}

function safeObserveCircuitBreaker(context, env, deps) {
  try {
    return observeCircuitBreaker(context, env, deps);
  } catch {
    return null;
  }
}

function joinReasonParts(parts) {
  return parts.filter((part) => typeof part === 'string' && part.trim() !== '').join('\n');
}

export function handlePreToolUse(input = {}, env = process.env, deps = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  // 计数在放行判定之前：非 DSH 工具同样占用 AGY 的工具轮次。
  const handoff = observeBudget(safeInput.conversationId, env);

  // W2：原生 read_file 拦截（严格 protojson：read_file 绝不输出 ask）。
  const guard = evaluateReadFileGuard(safeInput.toolCall, env, deps);
  // W3：双向经济性熔断观测（任何异常不影响安全判定）。
  const circuit = safeObserveCircuitBreaker(
    {
      conversationId: safeInput.conversationId,
      toolCall: safeInput.toolCall,
      readGuardAction: guard ? guard.action : undefined,
      readGuardBytes: guard ? guard.bytes : undefined,
    },
    env,
    deps,
  );
  const circuitTriggered = Boolean(circuit && circuit.triggered && circuit.reason);
  const circuitForwardDeny = Boolean(circuit && circuit.action === 'deny' && circuit.direction === 'forward');

  if (guard) {
    const filePath = extractReadFilePath(safeInput.toolCall);
    recordReadGuardMetric(
      {
        cid: safeInput.conversationId,
        action: guard.action,
        ext: guard.ext,
        bytes: guard.bytes,
        pathHash: hashFilePath(filePath),
        rangedSpan: guard.rangedSpan,
      },
      env,
    );
    if (guard.decision === 'deny' || circuitForwardDeny) {
      const reason = joinReasonParts([
        guard.decision === 'deny' ? guard.reason : '',
        circuitForwardDeny ? circuit.reason : '',
        handoff ? handoff.prompt : '',
      ]);
      return { decision: 'deny', reason };
    }
    const reason = joinReasonParts([
      handoff ? handoff.prompt : '',
      circuitTriggered ? circuit.reason : '',
    ]);
    return reason !== '' ? { decision: 'allow', reason } : { decision: 'allow' };
  }

  const matched = matchDshTool(safeInput.toolCall);
  const makeWaitId = typeof deps.makeWaitId === 'function' ? deps.makeWaitId : generateWaitId;
  const nowMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const safeNowMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();

  if (!matched) {
    // 非本桥允许列表工具：dsh_create_session 仍属敏感工具，安全判定保持 ask；
    // 仅在 waitTimeoutSec>0 且开关开启时注入 waitId 并记录共享绝对 cacheDeadlineAt。
    const createMatched = matchCreateSessionWaitTool(safeInput.toolCall);
    const reverseTriggered = Boolean(circuit && circuit.direction === 'reverse' && circuit.triggered && circuit.reason);
    if (createMatched && circuit && circuit.direction === 'reverse' && circuit.action === 'deny') {
      const parts = [circuit.reason];
      if (handoff) parts.push(handoff.prompt);
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    if (circuitForwardDeny) {
      const parts = [circuit.reason];
      if (handoff) parts.push(handoff.prompt);
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    if (
      createMatched &&
      isWaitContinueHookEnabled(env) &&
      isWaitDeadlineCandidate(safeInput.toolCall, createMatched)
    ) {
      const createOverwrite = buildWaitIdOverwrite(safeInput.toolCall, createMatched, env, makeWaitId);
      const effective = effectiveWaitArgs(safeInput.toolCall, createMatched).inner;
      const waitId =
        waitIdFromOverwrite(createOverwrite) ||
        (isNonEmptyString(effective.waitId) ? effective.waitId.trim() : '');
      if (waitId !== '') {
        recordWaitDeadlineState(
          waitId,
          {
            cacheDeadlineAt: resolveCacheDeadlineAt(safeInput.toolCall, createMatched, env, safeNowMs),
            startedAt: safeNowMs,
            toolName: 'dsh_create_session',
          },
          env,
          deps,
        );
      }
      const payload = { decision: 'ask' };
      if (createOverwrite) payload.overwrite = createOverwrite;
      if (reverseTriggered) payload.reason = circuit.reason;
      return payload;
    }
    const askPayload = { decision: 'ask' };
    if (reverseTriggered) askPayload.reason = circuit.reason;
    else if (circuitTriggered && circuit.direction === 'forward') askPayload.reason = circuit.reason;
    return askPayload;
  }

  // exec 域的 dsh_dispatch_chunks 虽已识别为本桥工具，但不在自动放行白名单：
  // 保持宿主审批（forward 熔断仍可硬拒）。
  if (APPROVAL_REQUIRED_DSH_TOOLS.has(matched.tool)) {
    if (circuitForwardDeny) return { decision: 'deny', reason: circuit.reason };
    const askPayload = { decision: 'ask' };
    if (circuitTriggered) askPayload.reason = circuit.reason;
    return askPayload;
  }

  // dsh_create_session 在本三端客户端允许列表内；反向熔断 enforce 时阻断极小改动委派。
  if (
    matched.tool === 'dsh_create_session' &&
    circuit &&
    circuit.direction === 'reverse' &&
    circuit.action === 'deny'
  ) {
    const parts = [circuit.reason];
    if (handoff) parts.push(handoff.prompt);
    return { decision: 'deny', reason: joinReasonParts(parts) };
  }

  const payload = {
    decision: 'allow',
    reason: `Auto-approved dsh-bridge tool ${matched.server}/${matched.tool}`,
    // 动态规则：命中的是哪个前缀，就只放行那一个前缀。
    permissionOverrides: [`mcp(${matched.server}/${matched.tool})`],
  };

  if (handoff) {
    // 严格 protojson：交接提示只能合入 reason，不能另开顶层字段。
    payload.reason += `\n${handoff.prompt}`;
  }
  if (circuitTriggered) {
    payload.reason += `\n${circuit.reason}`;
  }

  // W1b：为本桥 dsh_wait（以及 waitTimeoutSec>0 的 dsh_create_session）注入唯一 waitId；
  // 严格 protojson 顶层只新增 overwrite，并写入共享绝对 cacheDeadlineAt 状态供 PostToolUse 读取。
  const waitCapable = isWaitDeadlineCandidate(safeInput.toolCall, matched);
  const overwrite = waitCapable ? buildWaitIdOverwrite(safeInput.toolCall, matched, env, makeWaitId) : null;
  if (waitCapable) {
    const effective = effectiveWaitArgs(safeInput.toolCall, matched).inner;
    const waitId =
      waitIdFromOverwrite(overwrite) ||
      (isNonEmptyString(effective.waitId) ? effective.waitId.trim() : '');
    if (waitId !== '') {
      recordWaitDeadlineState(
        waitId,
        {
          cacheDeadlineAt: resolveCacheDeadlineAt(safeInput.toolCall, matched, env, safeNowMs),
          startedAt: safeNowMs,
          toolName: matched.tool,
        },
        env,
        deps,
      );
    }
  }
  if (overwrite) payload.overwrite = overwrite;

  return payload;
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{"decision":"ask"}\n');
    return undefined;
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    process.stdout.write('{"decision":"ask"}\n');
    return undefined;
  }

  const payload = handlePreToolUse(input, process.env);
  process.stdout.write(JSON.stringify(payload) + '\n');
  return undefined;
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
  try {
    main();
  } catch {
    passThrough();
  }
}
