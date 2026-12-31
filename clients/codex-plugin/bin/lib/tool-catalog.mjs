/**
 * 三端 MCP 工具目录（单一真源）。
 *
 * 每个工具记录 11 类副作用分级、三态 scope、副作用等级、MCP 标准 annotations
 * 以及 AGY / Codex 两侧的自动放行标记。所有权限辅助函数只生成精确规则，
 * 绝不输出 command(*) / read_file(*) / read_url(*) / mcp(*) 这类通配规则。
 *
 * 薄客户端自包含：clients/agy-plugin/bin/lib/tool-catalog.mjs 是本文件的
 * 字节级同源副本，客户端不得通过 import 指向 dsh-plugin/。
 */
import { homedir } from 'node:os';

export const TOOL_CATEGORIES = Object.freeze([
  'status',
  'read',
  'wait',
  'notify',
  'interaction',
  'consult',
  'job_control',
  'orchestration',
  'session',
  'execute',
  'sync',
]);

const VALID_CATEGORIES = new Set(TOOL_CATEGORIES);
const VALID_SCOPES = new Set(['read', 'consult', 'exec']);
const VALID_SIDE_EFFECTS = new Set(['none', 'low', 'stateful', 'exec', 'interactive']);

const DEFAULT_AGY_MCP_SERVER = 'dsh-bridge_dsh';

const SENSITIVE_READ_WRITE_PATHS = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.dsh/.credentials.yaml',
  '.dsh/dsh-agy-bridge.json',
  '.dsh/dsh-agy-client.json',
  '.dsh/agy-token.json',
  '.dsh/gemini-keys.txt',
]);

const SENSITIVE_WRITE_ONLY_PATHS = Object.freeze([
  '.gemini/antigravity/mcp_config.json',
  '.gemini/antigravity-cli/settings.json',
  '.gemini/config/plugins',
  '.dsh/profiles',
]);

/** MCP 标准 annotations 四元组，全部冻结。 */
function annotations(readOnlyHint, destructiveHint, idempotentHint, openWorldHint) {
  return Object.freeze({
    readOnlyHint: Boolean(readOnlyHint),
    destructiveHint: Boolean(destructiveHint),
    idempotentHint: Boolean(idempotentHint),
    openWorldHint: Boolean(openWorldHint),
  });
}

/**
 * 工具表：
 * [name, category, scope, sideEffect, [readOnlyHint, destructiveHint, idempotentHint, openWorldHint], agyAutoAllow, codexAutoAllow]
 */
const RAW_TOOLS = [
  ['tri_status', 'status', 'read', 'none', [true, false, true, false], true, true],
  ['dsh_context', 'read', 'read', 'none', [true, false, true, false], true, true],
  ['dsh_wait', 'wait', 'read', 'none', [true, false, true, false], true, true],
  ['dsh_notify', 'notify', 'read', 'low', [false, false, false, false], true, true],
  ['dsh_ask', 'interaction', 'read', 'interactive', [false, false, false, false], true, true],
  ['dsh_approve', 'interaction', 'read', 'interactive', [false, false, false, false], true, true],
  ['dsh_quote_session', 'read', 'read', 'none', [true, false, true, false], true, true],
  ['dsh_cli_sessions', 'read', 'read', 'none', [true, false, true, false], true, false],
  ['dsh_settings_panel', 'read', 'read', 'none', [true, false, true, false], true, false],
  ['dsh_dialogue_library', 'read', 'read', 'none', [true, false, true, false], true, true],
  ['dsh_dialogue_sync', 'sync', 'exec', 'stateful', [false, false, false, false], false, false],
  ['codex_consult', 'consult', 'consult', 'low', [false, false, false, true], true, false],
  ['codex_review', 'consult', 'consult', 'low', [false, false, false, true], true, false],
  ['codex_status', 'status', 'consult', 'none', [true, false, true, false], true, false],
  ['codex_wait', 'wait', 'consult', 'none', [true, false, true, false], true, false],
  ['codex_cancel', 'job_control', 'consult', 'stateful', [false, true, false, false], false, false],
  ['codex_steer', 'job_control', 'consult', 'stateful', [false, false, false, false], false, false],
  ['bridge_plan_chunks', 'orchestration', 'consult', 'none', [true, false, true, false], true, true],
  ['dsh_exec', 'execute', 'exec', 'exec', [false, true, false, true], false, false],
  ['dsh_create_session', 'orchestration', 'exec', 'stateful', [false, false, false, false], false, false],
  ['dsh_dispatch_chunks', 'orchestration', 'exec', 'stateful', [false, false, false, false], false, false],
  ['dsh_send_message', 'session', 'exec', 'stateful', [false, false, false, false], false, false],
  ['dsh_cancel_turn', 'session', 'exec', 'stateful', [false, true, true, false], false, false],
  ['dsh_settings', 'status', 'exec', 'stateful', [false, false, false, false], false, false],
  ['dsh_session_manage', 'session', 'exec', 'stateful', [false, false, true, false], false, false],
  ['dsh_handoff_draft', 'session', 'exec', 'stateful', [false, false, false, false], false, false],
  ['dsh_pilots', 'status', 'exec', 'stateful', [false, false, false, false], false, false],
  ['dsh_read_batch', 'read', 'read', 'none', [true, false, true, false], true, true],
  ['dsh_search', 'read', 'read', 'none', [true, false, true, false], true, true],
  ['agy_consult', 'consult', 'consult', 'low', [false, false, false, true], false, true],
  ['agy_review', 'consult', 'consult', 'low', [false, false, false, true], false, true],
  ['agy_status', 'status', 'consult', 'none', [true, false, true, false], false, true],
  ['agy_wait', 'wait', 'consult', 'none', [true, false, true, false], false, true],
  ['agy_cancel', 'job_control', 'consult', 'stateful', [false, true, false, false], false, false],
  ['dsh_exec_status', 'status', 'read', 'none', [true, false, true, false], true, true],
  ['cli_app_usage', 'status', 'read', 'none', [true, false, true, false], true, false],
  ['cli_app_stats', 'status', 'read', 'none', [true, false, true, false], true, false],
  ['cli_app_list', 'read', 'read', 'none', [true, false, true, false], true, false],
  ['cli_app_get', 'read', 'read', 'none', [true, false, true, false], true, false],
  ['cli_app_continue', 'session', 'exec', 'stateful', [false, false, false, true], false, false],
];

export const TOOL_CATALOG = Object.freeze(
  RAW_TOOLS.map(([name, category, scope, sideEffect, hints, agyAutoAllow, codexAutoAllow]) => {
    if (!VALID_CATEGORIES.has(category)) throw new Error(`unknown tool category: ${category}`);
    if (!VALID_SCOPES.has(scope)) throw new Error(`unknown tool scope: ${scope}`);
    if (!VALID_SIDE_EFFECTS.has(sideEffect)) throw new Error(`unknown sideEffect: ${sideEffect}`);
    return Object.freeze({
      name,
      category,
      scope,
      sideEffect,
      annotations: annotations(...hints),
      agyAutoAllow: Boolean(agyAutoAllow),
      codexAutoAllow: Boolean(codexAutoAllow),
    });
  }),
);

const TOOL_BY_NAME = new Map(TOOL_CATALOG.map((spec) => [spec.name, spec]));

/** 按工具名取完整规格；未知工具返回 undefined。 */
export function getToolSpec(name) {
  if (typeof name !== 'string') return undefined;
  return TOOL_BY_NAME.get(name);
}

/** 按工具名取 MCP annotations；未知工具返回 undefined。 */
export function getMcpAnnotations(name) {
  const spec = getToolSpec(name);
  return spec ? spec.annotations : undefined;
}

/** 返回所有可由 AGY 侧免审放行的工具名（保持目录顺序）。 */
export function listAgyAutoAllowTools() {
  return TOOL_CATALOG.filter((spec) => spec.agyAutoAllow).map((spec) => spec.name);
}

/** 返回所有可由 Codex 侧免审放行的工具名（保持目录顺序）。 */
export function listCodexAutoAllowTools() {
  return TOOL_CATALOG.filter((spec) => spec.codexAutoAllow).map((spec) => spec.name);
}

/** 返回目录内全部工具名（保持目录顺序）。 */
export function listAllToolNames() {
  return TOOL_CATALOG.map((spec) => spec.name);
}

/** peer 调用模式：同步、异步轮询、异步事件唤醒。 */
export const PEER_CALL_MODES = Object.freeze(['sync', 'async_poll', 'async_event']);

/**
 * 归一化 peer 调用模式。兼容旧的 async 布尔参数与显式 dshPeerCallMode：
 * - 缺省（且未传 async）→ sync；
 * - async=false → 仅允许 sync；
 * - async=true 且未显式传 dshPeerCallMode → async_poll（旧行为）；
 * - 显式合法 dshPeerCallMode 且与 async 不冲突 → 返回该模式；
 * - 冲突或未知取值 → { ok: false, errorCode: 'CALL_MODE_CONFLICT', message }。
 */
export function resolvePeerCallMode(input = {}) {
  const args = input && typeof input === 'object' ? input : {};
  const rawMode = args.dshPeerCallMode;
  const hasMode = rawMode !== undefined && rawMode !== null;
  const legacyAsync = typeof args.async === 'boolean' ? args.async : undefined;

  if (hasMode && !PEER_CALL_MODES.includes(rawMode)) {
    return {
      ok: false,
      errorCode: 'CALL_MODE_CONFLICT',
      message: `unknown dshPeerCallMode: ${String(rawMode)}`,
    };
  }
  if (legacyAsync === false && hasMode && rawMode !== 'sync') {
    return {
      ok: false,
      errorCode: 'CALL_MODE_CONFLICT',
      message: `async=false conflicts with dshPeerCallMode=${rawMode}`,
    };
  }
  if (legacyAsync === true && hasMode && rawMode === 'sync') {
    return {
      ok: false,
      errorCode: 'CALL_MODE_CONFLICT',
      message: 'async=true conflicts with dshPeerCallMode=sync',
    };
  }

  if (hasMode) return { ok: true, mode: rawMode };
  return { ok: true, mode: legacyAsync === true ? 'async_poll' : 'sync' };
}

function resolveServerNames(options) {
  let raw;
  if (typeof options === 'string') {
    raw = [options];
  } else if (Array.isArray(options)) {
    raw = options;
  } else if (options && typeof options === 'object') {
    if (Array.isArray(options.servers)) raw = options.servers;
    else if (Array.isArray(options.serverNames)) raw = options.serverNames;
    else raw = [options.server ?? options.serverName ?? DEFAULT_AGY_MCP_SERVER];
  } else {
    raw = [DEFAULT_AGY_MCP_SERVER];
  }
  const names = raw.map((value) => String(value ?? '').trim()).filter(Boolean);
  if (names.length === 0) names.push(DEFAULT_AGY_MCP_SERVER);
  return names;
}

/**
 * 生成精确的 AGY MCP 权限 allow 规则：只列 agyAutoAllow=true 的工具，
 * 每条规则固定为 `mcp(<server>/<tool>)`，不含任何通配符。
 */
export function buildExactAgyPermissionAllowList(options = {}) {
  const servers = resolveServerNames(options);
  const tools = listAgyAutoAllowTools();
  const rules = [];
  for (const server of servers) {
    for (const toolName of tools) rules.push(`mcp(${server}/${toolName})`);
  }
  return rules;
}

function normalizeAgyHome(homeInput) {
  let raw;
  if (typeof homeInput === 'string') raw = homeInput;
  else if (homeInput && typeof homeInput === 'object') raw = homeInput.home ?? homeInput.agyHome ?? homeInput.homeDir ?? '';
  else raw = '';
  if (!raw) raw = homedir();
  let normalized = String(raw).replace(/^[A-Za-z]:/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) normalized = '/';
  return normalized;
}

/**
 * 生成精确的凭据/宿主配置 deny 规则。只包含逐路径的 read_file/write_file，
 * 严禁出现 command(*) / read_file(*) / read_url(*) / mcp(*) 等宽泛规则。
 */
export function buildSensitiveDenyRules(homeInput = homedir()) {
  const base = normalizeAgyHome(homeInput);
  const deny = [];
  for (const rel of SENSITIVE_READ_WRITE_PATHS) {
    const target = `${base}/${rel}`;
    deny.push(`read_file(${target})`, `write_file(${target})`);
  }
  for (const rel of SENSITIVE_WRITE_ONLY_PATHS) {
    deny.push(`write_file(${base}/${rel})`);
  }
  return deny;
}
