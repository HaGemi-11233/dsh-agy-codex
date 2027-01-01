#!/usr/bin/env node
/**
 * AGY PreToolUse hook（dsh-bridge 三端薄客户端）。
 *
 * 五件事，互不干扰：
 *   A. 安全放行：免审自动放行集直接由单一真源 `./lib/tool-catalog.mjs` 的
 *      `listAgyAutoAllowTools()` 动态生成（含只读 `dsh_exec_status`，绝不含 `dsh_exec`）；
 *      `dsh_dispatch_chunks` 属已知 exec 工具但保持宿主审批（`decision:"ask"`），
 *      其余工具一律 `decision:"ask"`，交回宿主自己的 Allow / "Always Allow" 缓存判定。
 *      空 `{}` 会被 AGY 当成拒绝，所以非本桥工具必须显式输出 `ask`。
 *   B. 预算前置交接：发起下一次工具调用前读轮次/预算计数器，越过软阈值就把
 *      「先落盘 runId 状态、未决验收项、原文契约指针」注入 `reason`，越过硬阈值
 *      升级为 handoff-required。只改提示文本，绝不影响安全判定。
 *   C. W1b waitId 注入：仅为本桥 dsh_wait（以及 waitTimeoutSec>0 的 dsh_create_session）
 *      注入唯一 waitId，并记录共享绝对 cacheDeadlineAt 供 PostToolUse 使用；
 *      `DSH_BRIDGE_HOOK_WAIT_CONTINUE=off` 可一键退回。
 *   D. W2 Read Guard 已由独立 PreToolUse 钩子 `bin/read-guard.mjs`（matcher `^read_file$`）
 *      接管；本 hook 不再读取文件或写入 Read Guard 指标。
 *   D2. 内置 fast MCP：仅 batch_search/quick_outline/read_slices 自动 allow 并附
 *      permissionOverrides；apply_edits/run_checks 严格返回 `{"decision":"ask"}`。
 *   E. W3 双向经济性熔断器：观测正向（连续无委派重 I/O）与反向
 *      （dsh_create_session 极小改动）越界信号，仅把提示合入 reason；
 *      enforce 模式达到阈值时才 deny。所有异常内部吞掉，绝不影响安全判定；
 *      `DSH_BRIDGE_CIRCUIT_BREAKER_MODE=off` 可一键关闭。
 *   F. W2-B 两层上下文水位门禁：从 hook 输入 `contextTokens` 或环境变量
 *      `DSH_BRIDGE_CONTEXT_TOKENS` 读取当前上下文用量；默认 65k–80k 软预警
 *      只注入温和提示（绝不打断在途任务、不改 decision），>=120k 硬止损触发
 *      `handoff-required` 并落盘 ≤4k 瘦交接包。阈值可用
 *      `DSH_BRIDGE_CONTEXT_SOFT_TOKENS` / `DSH_BRIDGE_CONTEXT_HARD_TOKENS` 覆盖，
 *      `DSH_BRIDGE_HOOK_BUDGET=off` 仍一键整体退回。
 *
 * 注意 AGY 的 PreToolUse 走严格 protojson 反序列化：顶层只允许
 * `decision` / `reason` / `permissionOverrides` / `overwrite`，
 * 严禁输出 `handoff` / `additionalContext` 等非标准字段。
 *
 * 本 hook 不访问网络。仅在放行本桥工具且本地发现文件同时提供
 * `hookSecret` 与 `bootId` 时，读取发现文件并签发短效票据；发现文件缺失或
 * 损坏时静默跳过，绝不影响放行判定。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolveDiscoveryFile } from './lib/bridge-client.mjs';
import {
  CALLER_TICKET_FIELD,
  CALLER_TICKET_TTL_MS,
  issueCallerTicket,
} from './lib/caller-ticket.mjs';
import { observeCircuitBreaker } from './lib/circuit-breaker.mjs';
import { readHookSettings } from './read-guard.mjs';
import {
  CONTEXT_WATERMARKS,
  PROVIDER_CACHE_TTL_SEC,
  SLIM_HANDOFF_MAX_BYTES,
  SLIM_HANDOFF_TOKEN_BUDGET,
  readContextWatermarkConfig as resolveWatermarks,
  resolveProviderCacheTtlSec,
} from './lib/economy-core.mjs';
import { listAgyAutoAllowTools } from './lib/tool-catalog.mjs';
import {
  WAIT_POLICY_DEFAULTS,
  deriveWaitGeneration,
  resolveCallDeadlineAt,
  shouldContinueWait,
} from './lib/wait-policy.mjs';

export function readContextWatermarkConfig(env = process.env, options) {
  return resolveWatermarks(env, { settings: readHookSettings(env), ...options });
}

/** 本桥自动免审放行集：由单一真源 tool-catalog.mjs 动态生成，禁止手工维护副本。 */
export const ALLOWED_DSH_TOOLS = new Set(listAgyAutoAllowTools());
// 高危执行工具 dsh_exec 任何情况下都不得进入自动放行集。
ALLOWED_DSH_TOOLS.delete('dsh_exec');

/** 已知但必须由宿主审批的本桥工具：不进入自动放行白名单。 */
const APPROVAL_REQUIRED_DSH_TOOLS = new Set(['dsh_dispatch_chunks']);
const KNOWN_DSH_TOOLS = new Set([...ALLOWED_DSH_TOOLS, ...APPROVAL_REQUIRED_DSH_TOOLS]);

/** F0-A: only the two identity-sensitive read tools receive a caller ticket. */
const CALLER_TICKET_TOOLS = new Set(['dsh_quote_session', 'dsh_dialogue_library']);

/**
 * AGY 的工具前缀是 `<plugin-name>_<server-name>`：
 *   - `dsh-bridge_dsh`      本版正式前缀（plugin.json name = dsh-bridge）；
 *   - `dsh-agy-bridge_dsh`  旧插件名的存量前缀，平滑升级保留；
 *   - `dsh`                 直接以 mcp_config.json 的 server key 调用的裸名。
 */
const ALLOWED_SERVERS = new Set(['dsh-bridge_dsh', 'dsh-agy-bridge_dsh', 'dsh']);

const FAST_SERVERS = new Set(['dsh-agy-bridge_fast', 'dsh-bridge_fast']);
const FAST_READONLY_TOOLS = new Set(['batch_search', 'quick_outline', 'read_slices']);

/**
 * 识别内置 fast MCP 工具（lazy call_mcp_tool 与 eager 命名空间直连两种形态）。
 * 仅 3 个纯只读工具标记 readOnly；apply_edits/run_checks 及其他一律 false。
 */
export function matchFastTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (['call_mcp_tool', 'mcp_tool', 'mcp'].includes(rawName) && FAST_SERVERS.has(serverArg) && toolArg) {
    const tool = toolArg.toLowerCase();
    return { server: serverArg, tool, form: 'lazy', readOnly: FAST_READONLY_TOOLS.has(tool) };
  }

  const m = /^(?:mcp_+)?(dsh-agy-bridge_fast|dsh-bridge_fast)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (m) {
    const tool = m[2].toLowerCase();
    return { server: m[1], tool, form: 'direct', readOnly: FAST_READONLY_TOOLS.has(tool) };
  }
  return null;
}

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

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (isNonEmptyString(value)) return value.trim();
  }
  return '';
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read the local bridge credentials needed for caller-ticket signing. This is a
 * best-effort local operation: any missing/corrupt discovery file means "no
 * ticket", never a blocked tool call.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {Record<string, any>} [deps]
 * @returns {{hookSecret: string, bootId: string, clientId: string, file?: string} | null}
 */
function readCallerTicketConfig(env = process.env, deps = {}) {
  const injected = deps && isPlainRecord(deps.callerTicketConfig) ? deps.callerTicketConfig : null;
  if (injected) {
    const hookSecret = firstNonEmptyString(injected.hookSecret);
    const bootId = firstNonEmptyString(injected.bootId);
    if (hookSecret !== '' && bootId !== '') {
      return {
        hookSecret,
        bootId,
        clientId: firstNonEmptyString(injected.clientId) || 'agy',
      };
    }
  }
  let file = '';
  try {
    file = resolveDiscoveryFile(env || {});
  } catch {
    return null;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainRecord(data)) return null;
  const hookSecret = firstNonEmptyString(data.hookSecret);
  const bootId = firstNonEmptyString(data.bootId, data.instanceId);
  if (hookSecret === '' || bootId === '') return null;
  return {
    file,
    hookSecret,
    bootId,
    clientId: firstNonEmptyString(data.clientId) || 'agy',
  };
}

/** AGY's real conversation id as supplied by the hook caller. */
function resolveTicketConversationId(input, env = process.env) {
  const safeInput = isPlainRecord(input) ? input : {};
  return firstNonEmptyString(
    safeInput.conversationId,
    safeInput.conversation_id,
    env?.ANTIGRAVITY_CONVERSATION_ID,
  );
}

/**
 * Build a Preserve-Everything overwrite for the private caller ticket. Existing
 * tool arguments are copied verbatim; only the reserved ticket field is set.
 * Lazy MCP calls keep their original `Arguments`/`arguments` key.
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @param {{tool?: string, form?: string} | null} matched
 * @param {string} ticket
 * @returns {Record<string, unknown> | null}
 */
export function buildCallerTicketOverwrite(toolCall, matched, ticket) {
  if (!isNonEmptyString(ticket) || !matched || !isPlainRecord(toolCall)) return null;
  const args = isPlainRecord(toolCall.args) ? toolCall.args : {};
  if (matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const original = isPlainRecord(args[argKey]) ? args[argKey] : {};
    return { [argKey]: { ...original, [CALLER_TICKET_FIELD]: ticket } };
  }
  return { [CALLER_TICKET_FIELD]: ticket };
}

/**
 * Merge two shallow `overwrite` payloads without dropping either side. Nested
 * argument bags are merged, so waitId and the caller ticket can coexist inside
 * the same Lazy `Arguments` object.
 *
 * @param {Record<string, unknown> | null} base
 * @param {Record<string, unknown> | null} extra
 * @returns {Record<string, unknown> | null}
 */
export function mergePreToolUseOverwrites(base, extra) {
  if (!isPlainRecord(base)) return isPlainRecord(extra) ? { ...extra } : null;
  if (!isPlainRecord(extra)) return { ...base };
  const merged = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const existing = merged[key];
    merged[key] = isPlainRecord(existing) && isPlainRecord(value)
      ? { ...existing, ...value }
      : value;
  }
  return merged;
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
  if (!shouldContinueWait(toolCall, matched)) return null;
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

/**
 * B4/F5: forward the absolute total deadline plus (conversationId, waitId) so
 * PostToolUse can stop at the same instant even after the shared state entry
 * is evicted. Existing non-empty values always win — this only fills gaps.
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @param {{form?: string} | null} matched
 * @param {{deadlineAtMs?: unknown, conversationId?: string, waitId?: string}} controls
 * @returns {Record<string, unknown> | null}
 */
export function buildWaitControlOverwrite(toolCall, matched, controls = {}) {
  if (!matched || !toolCall || typeof toolCall !== 'object') return null;
  const args = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {};
  const fields = {};
  const deadlineAtMs = toEpochMs(controls.deadlineAtMs);
  if (deadlineAtMs !== null) fields.deadlineAtMs = deadlineAtMs;
  if (isNonEmptyString(controls.conversationId)) fields.conversationId = controls.conversationId.trim();
  if (isNonEmptyString(controls.waitId)) fields.waitId = controls.waitId.trim();
  if (Object.keys(fields).length === 0) return null;

  const applyFields = (original) => {
    const merged = { ...original };
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'waitId' && isNonEmptyString(merged.waitId)) continue;
      if (key === 'conversationId' && isNonEmptyString(merged.conversationId)) continue;
      if (key === 'deadlineAtMs' && toEpochMs(merged.deadlineAtMs) !== null) continue;
      merged[key] = value;
    }
    return merged;
  };

  if (matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const original = isPlainRecord(args[argKey]) ? args[argKey] : {};
    return { [argKey]: applyFields(original) };
  }
  return applyFields(args);
}

/* ------------------------------------------------------------------ *
 * A3. 统一绝对 cacheDeadlineAt（W1b+）
 * ------------------------------------------------------------------ */

export const WAIT_DEADLINE_DEFAULTS = Object.freeze({
  // Stay 30s below the provider cache TTL so the shared deadline expires
  // before AGY's prompt cache does (economy-core owns the provider TTL).
  defaultCacheTtlSec: Math.max(
    30,
    Math.min(resolveProviderCacheTtlSec('agy'), PROVIDER_CACHE_TTL_SEC.agy) - 30,
  ),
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

export const CODEX_WAIT_STATE_PREFIX = 'codex_wait:';

/**
 * 识别本桥 codex_wait（安全判定保持 ask，仅用于记录共享 cacheDeadlineAt 供 PostToolUse 无思考续等）。
 * @returns {{server: string, tool: 'codex_wait', form: 'lazy' | 'direct'} | null}
 */
export function matchCodexWaitTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (['call_mcp_tool', 'mcp_tool', 'mcp'].includes(rawName) && ALLOWED_SERVERS.has(serverArg) && toolArg === 'codex_wait') {
    return { server: serverArg, tool: 'codex_wait', form: 'lazy' };
  }
  const match = /^(?:mcp_+)?(dsh-bridge_dsh|dsh-agy-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (match && match[2].toLowerCase() === 'codex_wait') {
    return { server: match[1], tool: 'codex_wait', form: 'direct' };
  }
  return null;
}

/**
 * dsh_wait 需要 waitId/截止状态，但 timeoutSec<=0 的零秒快照明确禁止续等；
 * dsh_create_session 仅 waitTimeoutSec>0 时需要。
 */
export function isWaitDeadlineCandidate(toolCall, matched) {
  if (!matched || typeof matched !== 'object') return false;
  if (matched.tool !== 'dsh_wait' && matched.tool !== 'dsh_create_session') return false;
  return shouldContinueWait(toolCall, matched);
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
    const callDeadlineAtMs =
      toEpochMs(info.callDeadlineAtMs) ??
      resolveCallDeadlineAt(startedAt, cacheDeadlineAt, WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs);
    const sliceDeadlineAtMs = toEpochMs(info.sliceDeadlineAtMs) ?? callDeadlineAtMs;
    const deadlineAtMs = toEpochMs(info.deadlineAtMs) ?? callDeadlineAtMs;
    const generation =
      deriveWaitGeneration({ generation: info.generation, waitId: id, startedAtMs: startedAt }) || '';
    const conversationId = isNonEmptyString(info.conversationId) ? info.conversationId.trim() : '';
    const statePath = resolveWaitDeadlineStatePath(env, deps);
    const state = readWaitDeadlineState(statePath);

    // 清理过期项（默认状态只服务于分钟级续等）并按 startedAt 限制条目数量。
    const cutoff = nowSafe - 3_600_000;
    for (const key of Object.keys(state)) {
      const entry = state[key];
      const ts = entry && typeof entry === 'object' ? Number(entry.startedAt) : NaN;
      if (Number.isFinite(ts) && ts < cutoff) delete state[key];
    }
    state[id] = {
      cacheDeadlineAt,
      callDeadlineAtMs,
      sliceDeadlineAtMs,
      deadlineAtMs,
      startedAt,
      toolName,
      waitId: id,
      ...(generation !== '' ? { generation } : {}),
      ...(conversationId !== '' ? { conversationId } : {}),
    };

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

/* ------------------------------------------------------------------ *
 * B2. 两层上下文水位门禁（W2-B）
 * ------------------------------------------------------------------ */

export const CONTEXT_WATERMARK_DEFAULTS = Object.freeze({
  softWarnTokens: CONTEXT_WATERMARKS.softWarnMin,
  softWarnMaxTokens: CONTEXT_WATERMARKS.softWarnMax,
  hardStopTokens: CONTEXT_WATERMARKS.hardStopMin,
  hardStopMaxTokens: CONTEXT_WATERMARKS.hardStopMax,
  slimHandoffMaxBytes: SLIM_HANDOFF_MAX_BYTES,
});

const SLIM_HANDOFF_BUDGET_LABEL = `${SLIM_HANDOFF_TOKEN_BUDGET / 1000}k`;

const CONTEXT_TOKEN_INPUT_FIELDS = ['contextTokens', 'context_tokens'];

function readNonNegativeInt(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === '') return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.floor(numeric);
}

/** 读取 contextTokens：hook 输入优先，其次 DSH_BRIDGE_CONTEXT_TOKENS。 */
export function resolveContextTokens(input, env = process.env) {
  const safeInput = input && typeof input === 'object' ? input : {};
  for (const field of CONTEXT_TOKEN_INPUT_FIELDS) {
    const value = readNonNegativeInt(safeInput[field]);
    if (value !== null) return value;
  }
  return readNonNegativeInt(env && env.DSH_BRIDGE_CONTEXT_TOKENS);
}

function renderContextSoftPrompt(info) {
  return [
    `[上下文水位 · 软预警 · contextTokens=${info.contextTokens} (soft>=${info.softWarnTokens}, hard>=${info.hardStopTokens})]`,
    `建议收口当前任务：暂停开新支线；重构建/全量测试/批量脚本卸载给宿主 dsh_exec；必要时落盘 ≤${SLIM_HANDOFF_BUDGET_LABEL} 瘦交接包（目标、file:L1-L2 锚点、证据、未决项、验收命令）。`,
    '本条仅为温和提示：不打断在途 Step A 任务，不阻断工具调用。',
  ].join('\n');
}

/**
 * 两层水位判定：
 * - < softWarnTokens：none；
 * - [softWarnTokens, hardStopTokens)：soft（仅温和提示，非 handoff-required）；
 * - >= hardStopTokens：hard（触发 handoff-required）。
 */
export function evaluateContextWatermark(contextTokens, env = process.env, settings = readHookSettings(env)) {
  const config = resolveWatermarks(env, { settings });
  const tokens = readNonNegativeInt(contextTokens);
  const base = {
    contextTokens: tokens,
    softWarnTokens: config.softWarnTokens,
    softWarnMaxTokens: config.softWarnMaxTokens,
    hardStopTokens: config.hardStopTokens,
    hardStopMaxTokens: config.hardStopMaxTokens,
  };
  if (tokens === null || tokens < config.softWarnTokens) {
    return { ...base, level: 'none', trigger: 'none', escalation: 'none', prompt: '' };
  }
  if (tokens >= config.hardStopTokens) {
    return {
      ...base,
      level: 'hard',
      trigger: 'context_hard',
      escalation: 'handoff-required',
      prompt: '',
    };
  }
  const soft = {
    ...base,
    level: 'soft',
    trigger: 'context_soft',
    escalation: 'handoff-recommended',
  };
  soft.prompt = renderContextSoftPrompt(soft);
  return soft;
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
    goal: String(env.DSH_BRIDGE_HANDOFF_GOAL || '').trim() || null,
    anchors: String(env.DSH_BRIDGE_HANDOFF_ANCHORS || '').trim() || null,
    evidence: String(env.DSH_BRIDGE_HANDOFF_EVIDENCE || '').trim() || null,
    openItems: String(env.DSH_BRIDGE_HANDOFF_OPEN_ITEMS || '').trim() || null,
    verifyCommands: String(env.DSH_BRIDGE_HANDOFF_VERIFY_CMDS || '').trim() || null,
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

function shortHash(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 16);
}

function resolveStatePath(config, conversation = null) {
  if (config.statePath) return config.statePath;
  // Default: one state file per conversation, so independent sessions never
  // race on a whole-file rewrite.
  const key = conversation || 'default';
  return join(tmpdir(), 'dsh-bridge', 'hook-budget', `${shortHash(key)}.json`);
}

function loadState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function uniqueTemporaryPath(target) {
  return `${target}.${process.pid}.${Date.now().toString(36)}.${randomUUID().replace(/-/g, '').slice(0, 12)}.tmp`;
}

/** 原子写（唯一 tmp + rename）；只读沙箱里预算守卫退化为「无状态」，不影响放行。 */
function saveState(statePath, state) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const temporary = uniqueTemporaryPath(statePath);
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, statePath);
    return true;
  } catch {
    return false;
  }
}

function writeTextAtomic(filePath, text) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const temporary = uniqueTemporaryPath(filePath);
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, filePath);
    return true;
  } catch {
    return false;
  }
}

function truncateUtf8(text, maxBytes) {
  const value = String(text ?? '');
  if (maxBytes <= 0 || value === '') return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffix = '…(截断)';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let low = 0;
  let high = value.length;
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const slice = value.slice(0, mid);
    if (Buffer.byteLength(slice, 'utf8') <= budget) {
      best = slice;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return `${best}${suffix}`;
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

const SLIM_HANDOFF_DEFAULTS = Object.freeze({
  goal: '（冷切前补齐）一句话目标',
  anchors: '（冷切前补齐）path/to/file.ext:L10-L20',
  evidence: '（冷切前补齐）命令 / 回包摘要 / sha',
  openItems: '（冷切前补齐）chunkId + 缺什么 + 核对方式',
  verifyCommands: '（冷切前补齐）git diff --stat && node --check <changed-file>',
});

function pickHandoffText(...candidates) {
  for (const candidate of candidates) {
    if (isNonEmptyString(candidate)) return candidate.trim();
  }
  return '';
}

/**
 * 生成 ≤4k 瘦交接包：目标、file:L1-L2 锚点、证据、未决项、验收命令。
 * 以 UTF-8 字节数硬约束 ≤ 4096，超长字段按字节截断。
 */
export function buildSlimHandoffPackage({
  config = {},
  state = {},
  context = {},
  runId = null,
  handoffDir = '',
  generatedAt = new Date().toISOString(),
} = {}) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const safeState = state && typeof state === 'object' ? state : {};
  const safeContext = context && typeof context === 'object' ? context : {};
  const goal = pickHandoffText(safeConfig.goal, safeState.handoffGoal) || SLIM_HANDOFF_DEFAULTS.goal;
  const anchors = pickHandoffText(safeConfig.anchors, safeState.handoffAnchors) || SLIM_HANDOFF_DEFAULTS.anchors;
  const evidence = pickHandoffText(safeConfig.evidence, safeState.handoffEvidence) || SLIM_HANDOFF_DEFAULTS.evidence;
  const openItems = pickHandoffText(safeConfig.openItems, safeState.handoffOpenItems) || SLIM_HANDOFF_DEFAULTS.openItems;
  const verifyCommands =
    pickHandoffText(safeConfig.verifyCommands, safeState.handoffVerifyCommands) || SLIM_HANDOFF_DEFAULTS.verifyCommands;

  const header = [
    `# 瘦交接包（≤${SLIM_HANDOFF_BUDGET_LABEL}）· handoff-required`,
    `- generatedAt: ${generatedAt}`,
    `- runId: ${runId || '(未设置 DSH_BRIDGE_RUN_ID)'}`,
    `- trigger: ${safeContext.trigger || 'context_hard'} · contextTokens=${safeContext.contextTokens ?? 'n/a'} · soft>=${safeContext.softWarnTokens ?? CONTEXT_WATERMARK_DEFAULTS.softWarnTokens} · hard>=${safeContext.hardStopTokens ?? CONTEXT_WATERMARK_DEFAULTS.hardStopTokens}`,
    `- contract: ${safeConfig.contractPath || '(未设置 DSH_BRIDGE_CONTRACT_REF)'}${
      safeConfig.contractHead ? ` @ ${safeConfig.contractHead}` : ''
    }`,
  ].join('\n');

  const sections = [
    ['goal', '## 目标', goal],
    ['anchors', '## file:L1-L2 锚点', anchors],
    ['evidence', '## 证据', evidence],
    ['openItems', '## 未决项', openItems],
    ['verifyCommands', '## 验收命令', verifyCommands],
  ];
  const maxBytes = SLIM_HANDOFF_MAX_BYTES;
  const fixedBytes =
    Buffer.byteLength(header, 'utf8') +
    sections.reduce((sum, [, title]) => sum + Buffer.byteLength(`\n\n${title}\n`, 'utf8'), 0);
  const bodyBudget = Math.max(96, Math.floor((maxBytes - fixedBytes) / sections.length));
  const fields = {};
  const parts = [header];
  for (const [key, title, raw] of sections) {
    const clamped = truncateUtf8(raw, bodyBudget);
    fields[key] = clamped;
    parts.push(`${title}\n${clamped}`);
  }
  let markdown = parts.join('\n\n');
  if (Buffer.byteLength(markdown, 'utf8') > maxBytes) {
    markdown = truncateUtf8(markdown, maxBytes);
  }
  const dir = handoffDir || join(process.cwd(), '.dsh-bridge', 'handoff');
  return {
    path: join(dir, `${runId || 'run_unnamed'}.handoff.md`),
    maxBytes,
    bytes: Buffer.byteLength(markdown, 'utf8'),
    fields,
    markdown,
  };
}

function renderHandoffPrompt(record) {
  const rounds = `${record.rounds.used}/${record.rounds.limit || 'off'}`;
  const budget =
    record.budget.limitUsd > 0
      ? `$${record.budget.usedUsd.toFixed(2)}/$${record.budget.limitUsd.toFixed(2)}`
      : '$off';
  const header =
    record.trigger === 'context_hard'
      ? `[上下文水位硬止损 · trigger=${record.trigger} · escalation=handoff-required]`
      : `[预算前置交接 · trigger=${record.trigger} · escalation=${record.escalation}]`;
  const contractLine = `契约指针：${record.contractRef.path || '(未设置 DSH_BRIDGE_CONTRACT_REF)'}${
    record.contractRef.gitHead ? ` @ ${record.contractRef.gitHead}` : ''
  }`;
  if (record.slimHandoff) {
    return [
      header,
      `上下文 contextTokens=${record.context ? record.context.contextTokens : 'n/a'} · soft>=${record.context ? record.context.softWarnTokens : CONTEXT_WATERMARK_DEFAULTS.softWarnTokens} · hard>=${record.context ? record.context.hardStopTokens : CONTEXT_WATERMARK_DEFAULTS.hardStopTokens}`,
      `已落盘 ≤${SLIM_HANDOFF_BUDGET_LABEL} 瘦交接包：${record.slimHandoff.path}`,
      '在发起下一次工具调用前，补齐并落盘以下五项，再冷切到新会话接续（禁止在旧会话继续堆工具轮次）：',
      '1) 目标（一句话）',
      '2) file:L1-L2 锚点',
      '3) 证据（命令 / 回包摘要）',
      '4) 未决项（chunkId + 缺什么 + 核对方式）',
      '5) 验收命令（构建 / 测试 / git diff --stat）',
      contractLine,
      `runId 状态文件：${record.stateFileHint}`,
      '不得用本条提示替代落盘文件；也不得在旧会话里继续堆工具轮次来「补完」。',
    ].join('\n');
  }
  return [
    header,
    `轮次 ${rounds} · 预算 ${budget} · runId=${record.runId || '(未设置 DSH_BRIDGE_RUN_ID)'}`,
    '在发起下一次工具调用前，先完成三步落盘，再冷切到新会话接续：',
    ...HANDOFF_STEPS,
    contractLine,
    `runId 状态文件：${record.stateFileHint}`,
    '不得用本条提示替代落盘文件；也不得在旧会话里继续堆工具轮次来「补完」。',
  ].join('\n');
}

function buildHandoff(config, state, rounds, context = null) {
  const roundLimit = config.roundLimit ?? toInt(state.roundLimit, config.presetRoundLimit ?? DEFAULT_ROUND_LIMIT);
  const warnRatio = config.warnRatio ?? toFloat(state.warnRatio, DEFAULT_WARN_RATIO);
  const budgetLimitUsd = config.budgetLimitUsd ?? toFloat(state.budgetLimitUsd, 0);
  const budgetUsedUsd = config.budgetUsedUsd ?? toFloat(state.budgetUsedUsd, 0);
  const repeatEvery = config.repeatEvery ?? toInt(state.repeatEvery, DEFAULT_REPEAT_EVERY);

  const thresholds = evaluateThresholds({
    rounds,
    roundLimit,
    budgetUsedUsd,
    budgetLimitUsd,
    warnRatio,
  });
  const triggers = thresholds.triggers;
  let escalation = thresholds.escalation;
  let primaryTrigger = thresholds.primaryTrigger;
  if (context && context.level === 'hard') {
    triggers.unshift('context_hard');
    escalation = 'handoff-required';
    primaryTrigger = 'context_hard';
  }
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

  if (context && context.level === 'hard') {
    record.context = {
      contextTokens: context.contextTokens,
      softWarnTokens: context.softWarnTokens,
      hardStopTokens: context.hardStopTokens,
      level: 'hard',
      escalation: 'handoff-required',
    };
    record.slimHandoff = buildSlimHandoffPackage({
      config,
      state,
      context,
      runId,
      handoffDir,
      generatedAt: record.generatedAt,
    });
  }

  record.prompt = renderHandoffPrompt(record);
  return record;
}

const LEGACY_CONVERSATION_FIELDS = [
  'toolRounds',
  'lastHandoffTrigger',
  'lastHandoffRounds',
  'handoffCount',
  'lastHandoffAt',
  'lastHandoff',
  'runId',
  'schemaVersion',
  'updatedAt',
];

/** 将紧凑的单会话旧文件或显式共享文件规范化为 conversations 分桶，保留各自计数。 */
function normalizeConversationState(state, conversationId) {
  const safeState = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  if (
    !safeState.conversations ||
    typeof safeState.conversations !== 'object' ||
    Array.isArray(safeState.conversations)
  ) {
    safeState.conversations = {};
  }

  const legacyId =
    typeof safeState.conversationId === 'string' && safeState.conversationId.trim() !== ''
      ? safeState.conversationId.trim()
      : null;
  if (legacyId && !safeState.conversations[legacyId]) {
    const hasLegacyFields = LEGACY_CONVERSATION_FIELDS.some((field) =>
      Object.prototype.hasOwnProperty.call(safeState, field),
    );
    if (hasLegacyFields) {
      const migrated = { conversationId: legacyId };
      for (const field of LEGACY_CONVERSATION_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(safeState, field)) migrated[field] = safeState[field];
      }
      safeState.conversations[legacyId] = migrated;
    }
  }

  const key = conversationId || legacyId || 'default';
  let bucket = safeState.conversations[key];
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
    bucket = { conversationId: key, toolRounds: 0, lastHandoffTrigger: '', handoffCount: 0 };
    safeState.conversations[key] = bucket;
  }
  if (typeof bucket.conversationId !== 'string' || bucket.conversationId.trim() === '') {
    bucket.conversationId = key;
  }
  return { state: safeState, bucket };
}

/** 同步顶层字段以兼容旧读者；conversations 才是各会话的权威计数。 */
function mirrorConversationToTopLevel(state, bucket, conversation) {
  state.schemaVersion = BUDGET_SCHEMA_VERSION;
  state.updatedAt = bucket.updatedAt;
  if (conversation) state.conversationId = conversation;
  state.toolRounds = toInt(bucket.toolRounds, 0);
  state.lastHandoffTrigger = typeof bucket.lastHandoffTrigger === 'string' ? bucket.lastHandoffTrigger : '';
  state.handoffCount = toInt(bucket.handoffCount, 0);
  if (Number.isFinite(Number(bucket.lastHandoffRounds))) {
    state.lastHandoffRounds = toInt(bucket.lastHandoffRounds, 0);
  } else {
    delete state.lastHandoffRounds;
  }
  if (Object.prototype.hasOwnProperty.call(bucket, 'lastHandoffAt')) {
    state.lastHandoffAt = bucket.lastHandoffAt;
  } else {
    delete state.lastHandoffAt;
  }
  if (Object.prototype.hasOwnProperty.call(bucket, 'lastHandoff')) {
    state.lastHandoff = bucket.lastHandoff;
  } else {
    delete state.lastHandoff;
  }
  if (Object.prototype.hasOwnProperty.call(bucket, 'runId')) state.runId = bucket.runId;
}

/** 计数 → 判阈值 → 必要时生成交接。任何异常都吞掉，绝不影响安全判定。 */
function observeBudget(conversationId, env = process.env, input = {}, canShowAdvice, settings) {
  try {
    const config = readConfig(env);
    config.presetRoundLimit = settings.roundLimit;
    if (!config.enabled) {
      return { handoff: null, context: evaluateContextWatermark(null, env, settings) };
    }

    const conversation = String(conversationId || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
    const statePath = resolveStatePath(config, conversation);
    const { state, bucket } = normalizeConversationState(loadState(statePath), conversation);
    const contextTokens = resolveContextTokens(input, env);
    const context = evaluateContextWatermark(contextTokens, env, settings);

    const rounds = config.roundsExternal !== null ? config.roundsExternal : toInt(bucket.toolRounds, 0) + 1;
    const handoff = buildHandoff(config, bucket, rounds, context);

    // Only consume the first soft warning on a response that can display it.
    // An omitted reading is not evidence that the conversation got shorter.
    if (conversation && context.contextTokens !== null) {
      if (context.level === 'none') delete bucket.softWarningAt;
      if (context.level === 'soft' && canShowAdvice) {
        const threshold = `${context.softWarnTokens}/${context.hardStopTokens}`;
        if (bucket.softWarningAt === threshold) context.prompt = '';
        else bucket.softWarningAt = threshold;
      }
    }

    if (handoff && handoff.slimHandoff) {
      const persisted = writeTextAtomic(handoff.slimHandoff.path, handoff.slimHandoff.markdown);
      handoff.slimHandoff.persisted = persisted;
      delete handoff.slimHandoff.markdown;
    }

    if (conversation) bucket.conversationId = conversation;
    if (rounds > 0) bucket.toolRounds = rounds;
    bucket.schemaVersion = BUDGET_SCHEMA_VERSION;
    bucket.updatedAt = new Date().toISOString();
    if (config.runId) bucket.runId = config.runId;
    if (handoff) {
      bucket.lastHandoffAt = handoff.generatedAt;
      bucket.lastHandoffTrigger = handoff.trigger;
      bucket.lastHandoffRounds = rounds;
      bucket.handoffCount = toInt(bucket.handoffCount, 0) + 1;
      bucket.lastHandoff = handoff;
    }
    mirrorConversationToTopLevel(state, bucket, conversation);
    saveState(statePath, state);

    return { handoff, context };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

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
  // 计数与水位判定在放行判定之前：非 DSH 工具同样占用 AGY 的工具轮次。
  const usageSettings = readHookSettings(env);
  const fastMatched = matchFastTool(safeInput.toolCall);
  const conversationId = resolveTicketConversationId(safeInput, env);
  const budgetObservation = observeBudget(conversationId, env, safeInput, fastMatched?.readOnly !== false, usageSettings);
  const handoff = budgetObservation && budgetObservation.handoff ? budgetObservation.handoff : null;
  const context = budgetObservation && budgetObservation.context ? budgetObservation.context : null;
  const contextNotice = context && context.level === 'soft' ? context.prompt : '';
  const advice = joinReasonParts([handoff ? handoff.prompt : '', contextNotice]);

  // W3：双向经济性熔断观测（任何异常不影响安全判定）。
  const circuit = safeObserveCircuitBreaker(
    {
      conversationId: safeInput.conversationId,
      toolCall: safeInput.toolCall,
    },
    env,
    { ...deps, usageSettings },
  );
  const circuitTriggered = Boolean(circuit && circuit.triggered && circuit.reason);
  const circuitForwardDeny = Boolean(circuit && circuit.action === 'deny' && circuit.direction === 'forward');

  // 内置 fast：仅 3 个纯只读工具自动 allow；写盘/命令工具显式 ask（严格回包无额外字段）。
  if (fastMatched) {
    if (!fastMatched.readOnly) return { decision: 'ask' };
    if (circuitForwardDeny) {
      return { decision: 'deny', reason: joinReasonParts([circuit.reason, advice]) };
    }
    const payload = {
      decision: 'allow',
      reason: `Auto-approved dsh-bridge fast read-only tool ${fastMatched.server}/${fastMatched.tool}`,
      permissionOverrides: [`mcp(${fastMatched.server}/${fastMatched.tool})`],
    };
    if (handoff) payload.reason += `\n${handoff.prompt}`;
    if (contextNotice !== '') payload.reason += `\n${contextNotice}`;
    if (circuitTriggered) payload.reason += `\n${circuit.reason}`;
    return payload;
  }

  const matched = matchDshTool(safeInput.toolCall);
  const makeWaitId = typeof deps.makeWaitId === 'function' ? deps.makeWaitId : generateWaitId;
  const nowMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const safeNowMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  // B4/F5: the real AGY conversation id is forwarded to waiting tools so
  // PostToolUse can apply session-scoped Steer without guessing.

  if (!matched) {
    // 非本桥允许列表工具：dsh_create_session 仍属敏感工具，安全判定保持 ask；
    // 仅在 waitTimeoutSec>0 且开关开启时注入 waitId 并记录共享绝对 cacheDeadlineAt。
    const createMatched = matchCreateSessionWaitTool(safeInput.toolCall);
    const codexWaitMatched = matchCodexWaitTool(safeInput.toolCall);
    if (
      codexWaitMatched &&
      isWaitContinueHookEnabled(env) &&
      shouldContinueWait(safeInput.toolCall, codexWaitMatched)
    ) {
      const effective = effectiveWaitArgs(safeInput.toolCall, codexWaitMatched).inner;
      const jobId = isNonEmptyString(effective.jobId) ? effective.jobId.trim() : '';
      if (jobId !== '') {
        const codexWaitId = `${CODEX_WAIT_STATE_PREFIX}${jobId}`;
        const codexCacheDeadlineAt = resolveCacheDeadlineAt(
          safeInput.toolCall,
          codexWaitMatched,
          env,
          safeNowMs,
        );
        const codexCallDeadlineAtMs = resolveCallDeadlineAt(
          safeNowMs,
          codexCacheDeadlineAt,
          WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs,
        );
        recordWaitDeadlineState(
          codexWaitId,
          {
            cacheDeadlineAt: codexCacheDeadlineAt,
            callDeadlineAtMs: codexCallDeadlineAtMs,
            sliceDeadlineAtMs: codexCallDeadlineAtMs,
            deadlineAtMs: codexCallDeadlineAtMs,
            startedAt: safeNowMs,
            toolName: 'codex_wait',
            conversationId,
            generation: deriveWaitGeneration({ waitId: codexWaitId, startedAtMs: safeNowMs }),
          },
          env,
          deps,
        );
      }
    }
    const reverseTriggered = Boolean(circuit && circuit.direction === 'reverse' && circuit.triggered && circuit.reason);
    if (createMatched && circuit && circuit.direction === 'reverse' && circuit.action === 'deny') {
      const parts = [circuit.reason, advice];
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    if (circuitForwardDeny) {
      const parts = [circuit.reason, advice];
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    if (
      createMatched &&
      isWaitContinueHookEnabled(env) &&
      isWaitDeadlineCandidate(safeInput.toolCall, createMatched)
    ) {
      let createOverwrite = buildWaitIdOverwrite(safeInput.toolCall, createMatched, env, makeWaitId);
      const effective = effectiveWaitArgs(safeInput.toolCall, createMatched).inner;
      const waitId =
        waitIdFromOverwrite(createOverwrite) ||
        (isNonEmptyString(effective.waitId) ? effective.waitId.trim() : '');
      const createCacheDeadlineAt = resolveCacheDeadlineAt(
        safeInput.toolCall,
        createMatched,
        env,
        safeNowMs,
      );
      const createCallDeadlineAtMs = resolveCallDeadlineAt(
        safeNowMs,
        createCacheDeadlineAt,
        WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs,
      );
      if (waitId !== '') {
        recordWaitDeadlineState(
          waitId,
          {
            cacheDeadlineAt: createCacheDeadlineAt,
            callDeadlineAtMs: createCallDeadlineAtMs,
            sliceDeadlineAtMs: createCallDeadlineAtMs,
            deadlineAtMs: createCallDeadlineAtMs,
            startedAt: safeNowMs,
            toolName: 'dsh_create_session',
            conversationId,
            generation: deriveWaitGeneration({ waitId, startedAtMs: safeNowMs }),
          },
          env,
          deps,
        );
        createOverwrite = mergePreToolUseOverwrites(
          createOverwrite,
          buildWaitControlOverwrite(safeInput.toolCall, createMatched, {
            deadlineAtMs: createCallDeadlineAtMs,
            conversationId,
            waitId,
          }),
        );
      }
      const payload = { decision: 'ask' };
      if (createOverwrite) payload.overwrite = createOverwrite;
      const askReason = joinReasonParts([reverseTriggered ? circuit.reason : '', advice]);
      if (askReason !== '') payload.reason = askReason;
      return payload;
    }
    const askPayload = { decision: 'ask' };
    const askReason = joinReasonParts([
      reverseTriggered ? circuit.reason : '',
      circuitTriggered && circuit.direction === 'forward' ? circuit.reason : '',
      advice,
    ]);
    if (askReason !== '') askPayload.reason = askReason;
    return askPayload;
  }

  // exec 域的 dsh_dispatch_chunks 虽已识别为本桥工具，但不在自动放行白名单：
  // 保持宿主审批（forward 熔断仍可硬拒）。
  if (APPROVAL_REQUIRED_DSH_TOOLS.has(matched.tool)) {
    if (circuitForwardDeny) return { decision: 'deny', reason: joinReasonParts([circuit.reason, advice]) };
    const askPayload = { decision: 'ask' };
    const askReason = joinReasonParts([circuitTriggered ? circuit.reason : '', advice]);
    if (askReason !== '') askPayload.reason = askReason;
    return askPayload;
  }

  // dsh_create_session 在本三端客户端允许列表内；反向熔断 enforce 时阻断极小改动委派。
  if (
    matched.tool === 'dsh_create_session' &&
    circuit &&
    circuit.direction === 'reverse' &&
    circuit.action === 'deny'
  ) {
    return { decision: 'deny', reason: joinReasonParts([circuit.reason, advice]) };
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
  if (contextNotice !== '') {
    payload.reason += `\n${contextNotice}`;
  }
  if (circuitTriggered) {
    payload.reason += `\n${circuit.reason}`;
  }

  // W1b：codex_wait 进入免审放行集后仍需记录共享绝对 cacheDeadlineAt，
  // 供 PostToolUse 无思考续等；F5 起同时把总截止和会话/waitId 随请求透传。
  let overwrite = null;
  if (
    matched.tool === 'codex_wait' &&
    isWaitContinueHookEnabled(env) &&
    shouldContinueWait(safeInput.toolCall, matched)
  ) {
    const effective = effectiveWaitArgs(safeInput.toolCall, matched).inner;
    const jobId = isNonEmptyString(effective.jobId) ? effective.jobId.trim() : '';
    if (jobId !== '') {
      const codexWaitId = `${CODEX_WAIT_STATE_PREFIX}${jobId}`;
      const codexCacheDeadlineAt = resolveCacheDeadlineAt(
        safeInput.toolCall,
        matched,
        env,
        safeNowMs,
      );
      const codexCallDeadlineAtMs = resolveCallDeadlineAt(
        safeNowMs,
        codexCacheDeadlineAt,
        WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs,
      );
      recordWaitDeadlineState(
        codexWaitId,
        {
          cacheDeadlineAt: codexCacheDeadlineAt,
          callDeadlineAtMs: codexCallDeadlineAtMs,
          sliceDeadlineAtMs: codexCallDeadlineAtMs,
          deadlineAtMs: codexCallDeadlineAtMs,
          startedAt: safeNowMs,
          toolName: 'codex_wait',
          conversationId,
          generation: deriveWaitGeneration({ waitId: codexWaitId, startedAtMs: safeNowMs }),
        },
        env,
        deps,
      );
      // Legacy callers without a conversation id keep the old no-rewrite shape.
      if (conversationId !== '') {
        overwrite = mergePreToolUseOverwrites(
          overwrite,
          buildWaitControlOverwrite(safeInput.toolCall, matched, {
            deadlineAtMs: codexCallDeadlineAtMs,
            conversationId,
            waitId: codexWaitId,
          }),
        );
      }
    }
  }

  // W1b：为本桥 dsh_wait（以及 waitTimeoutSec>0 的 dsh_create_session）注入唯一 waitId；
  // 严格 protojson 顶层只新增 overwrite，并写入共享绝对 cacheDeadlineAt 状态供 PostToolUse 读取。
  const waitCapable = isWaitDeadlineCandidate(safeInput.toolCall, matched);
  if (waitCapable) {
    overwrite = mergePreToolUseOverwrites(
      overwrite,
      buildWaitIdOverwrite(safeInput.toolCall, matched, env, makeWaitId),
    );
    const effective = effectiveWaitArgs(safeInput.toolCall, matched).inner;
    const waitId =
      waitIdFromOverwrite(overwrite) ||
      (isNonEmptyString(effective.waitId) ? effective.waitId.trim() : '');
    if (waitId !== '') {
      const waitCacheDeadlineAt = resolveCacheDeadlineAt(
        safeInput.toolCall,
        matched,
        env,
        safeNowMs,
      );
      const waitCallDeadlineAtMs = resolveCallDeadlineAt(
        safeNowMs,
        waitCacheDeadlineAt,
        WAIT_POLICY_DEFAULTS.agyWaitCallerCapMs,
      );
      recordWaitDeadlineState(
        waitId,
        {
          cacheDeadlineAt: waitCacheDeadlineAt,
          callDeadlineAtMs: waitCallDeadlineAtMs,
          sliceDeadlineAtMs: waitCallDeadlineAtMs,
          deadlineAtMs: waitCallDeadlineAtMs,
          startedAt: safeNowMs,
          toolName: matched.tool,
          conversationId,
          generation: deriveWaitGeneration({ waitId, startedAtMs: safeNowMs }),
        },
        env,
        deps,
      );
      overwrite = mergePreToolUseOverwrites(
        overwrite,
        buildWaitControlOverwrite(safeInput.toolCall, matched, {
          deadlineAtMs: waitCallDeadlineAtMs,
          conversationId,
          waitId,
        }),
      );
    }
  }

  // F0: sign the real AGY conversation identity for the thin MCP client. The
  // ticket is additive metadata on the tool arguments, never a decision input;
  // signing failures degrade to "no ticket" and preserve the allow decision.
  if (conversationId !== '' && CALLER_TICKET_TOOLS.has(matched.tool)) {
    const ticketConfig = readCallerTicketConfig(env, deps);
    if (ticketConfig) {
      const ttlRaw = Number(deps?.callerTicketTtlMs);
      const ticket = issueCallerTicket({
        hookSecret: ticketConfig.hookSecret,
        bootId: ticketConfig.bootId,
        clientId: ticketConfig.clientId,
        callerSessionId: conversationId,
        toolName: matched.tool,
        ttlMs: Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : CALLER_TICKET_TTL_MS,
        nowMs: safeNowMs,
      });
      const ticketOverwrite = ticket
        ? buildCallerTicketOverwrite(safeInput.toolCall, matched, ticket)
        : null;
      overwrite = mergePreToolUseOverwrites(overwrite, ticketOverwrite);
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
