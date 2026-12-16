/**
 * Wave B2 双向经济性熔断器（零外部依赖，随 `bin/` 递归同步）。
 *
 * - 正向熔断：连续无委派的「重 I/O」工具调用逐级升级
 *   normal → advisory → throttle → recommend_delegate → trip_budget。
 *   `observe` 模式只告警不阻断；`enforce` 模式仅在 trip_budget 且当前为
 *   非委派重 I/O 工具时返回 deny。
 * - 反向熔断：拦截 `dsh_create_session` 启动的「本地 1 轮即可完成」的极小改动
 *   （paired-ab 基线 `ab-04-negative-tiny-edit` 走桥 36.6s）。
 *   `forceDelegate: true` 或显式 `taskHint/estimatedLines` 之外的跨文件任务豁免。
 * - 轻状态落独立 JSON 文件（默认 tempdir，可用
 *   `DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH` 覆盖）；所有 I/O 错误内部吞掉。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const MODES = new Set(['off', 'observe', 'enforce']);
const DISABLED_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);
const STATE_SCHEMA_VERSION = 1;
const MAX_CONVERSATIONS = 50;
const DEFAULT_STALE_MS = 5 * 60 * 1000;

const DELEGATION_TOOLS = new Set(['dsh_create_session', 'dsh_send_message', 'dsh_exec']);
const HEAVY_IO_TOOLS = new Set([
  'read_file',
  'view_file',
  'batch_search',
  'run_command',
  'grep_search',
  'list_dir',
  'find_by_name',
  'search_files',
  'run_terminal_command',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'command',
  'bash',
  'shell',
]);
const LAZY_MCP_DISPATCHERS = new Set(['call_mcp_tool', 'mcp_tool', 'mcp']);

const TINY_EDIT_KEYWORDS = ['单行', '常量', '注释', 'tiny edit', 'single line', 'one-line', 'typo'];
const TINY_EDIT_NEGATIVE_KEYWORDS = [
  '跨文件',
  '多文件',
  '全仓',
  '重构',
  '调查',
  'survey',
  'refactor',
];

const LEVEL_ORDER = ['normal', 'advisory', 'throttle', 'recommend_delegate', 'trip_budget'];

function normalizeFlag(value) {
  return value == null ? '' : String(value).trim().toLowerCase();
}

function readMode(env) {
  const raw = normalizeFlag(env && env.DSH_BRIDGE_CIRCUIT_BREAKER_MODE);
  return MODES.has(raw) ? raw : 'observe';
}

function readIntEnv(env, key, fallback, min = 0) {
  const raw = env && env[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const numeric = Number(String(raw).trim());
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.floor(numeric));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function maxLevel(left, right) {
  return LEVEL_ORDER.indexOf(right) > LEVEL_ORDER.indexOf(left) ? right : left;
}

/**
 * 读取熔断器配置（环境变量可覆盖阈值）。
 * @param {Record<string, string | undefined>} [env]
 */
export function readCircuitBreakerConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const statePathRaw = source.DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH;
  const statePath =
    isNonEmptyString(statePathRaw) && !DISABLED_VALUES.has(String(statePathRaw).trim().toLowerCase())
      ? String(statePathRaw).trim()
      : null;
  return {
    mode: readMode(source),
    statePath,
    staleMs: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_STALE_MS', DEFAULT_STALE_MS, 1),
    advisoryHeavyIoStreak: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_ADVISORY_STREAK', 4, 1),
    throttleHeavyIoStreak: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_THROTTLE_STREAK', 6, 1),
    recommendDelegateStreak: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_RECOMMEND_STREAK', 8, 1),
    tripHeavyIoStreak: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_TRIP_STREAK', 12, 1),
    readDenyRecommendThreshold: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_READ_DENY_THRESHOLD', 2, 1),
    heavyBytesRecommendThreshold: readIntEnv(
      source,
      'DSH_BRIDGE_CIRCUIT_HEAVY_BYTES_RECOMMEND',
      96 * 1024,
      1,
    ),
    heavyBytesTripThreshold: readIntEnv(
      source,
      'DSH_BRIDGE_CIRCUIT_HEAVY_BYTES_TRIP',
      256 * 1024,
      1,
    ),
    tinyEditMaxPromptChars: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_TINY_EDIT_MAX_CHARS', 220, 1),
  };
}

/* ------------------------------------------------------------------ *
 * 工具调用解析
 * ------------------------------------------------------------------ */

function toolCallArgs(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return {};
  const args = toolCall.args;
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

function resolveToolName(rawName) {
  const raw = String(rawName || '').trim();
  if (!raw) return '';
  if (DELEGATION_TOOLS.has(raw) || HEAVY_IO_TOOLS.has(raw)) return raw;
  const lower = raw.toLowerCase();
  for (const tool of DELEGATION_TOOLS) {
    if (
      lower.endsWith(`__${tool}`) ||
      lower.endsWith(`/${tool}`) ||
      lower.endsWith(`:${tool}`) ||
      lower.endsWith(`_${tool}`)
    ) {
      return tool;
    }
  }
  for (const tool of HEAVY_IO_TOOLS) {
    if (
      lower.endsWith(`__${tool}`) ||
      lower.endsWith(`/${tool}`) ||
      lower.endsWith(`:${tool}`) ||
      lower.endsWith(`_${tool}`)
    ) {
      return tool;
    }
  }
  return lower;
}

function resolveToolIdentity(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') {
    return { rawName: '', name: '', args: {}, innerArgs: {}, form: 'direct' };
  }
  const rawName = String(toolCall.name || '').trim();
  const args = toolCallArgs(toolCall);
  if (LAZY_MCP_DISPATCHERS.has(rawName)) {
    const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
    const innerRaw = args.Arguments ?? args.arguments;
    const innerArgs =
      innerRaw && typeof innerRaw === 'object' && !Array.isArray(innerRaw) ? innerRaw : {};
    return {
      rawName,
      name: resolveToolName(toolArg || rawName),
      args,
      innerArgs,
      form: 'lazy',
    };
  }
  return { rawName, name: resolveToolName(rawName), args, innerArgs: {}, form: 'direct' };
}

function isDelegationIdentity(identity) {
  return DELEGATION_TOOLS.has(identity.name);
}

function isCreateSessionIdentity(identity) {
  return identity.name === 'dsh_create_session';
}

function isHeavyIoIdentity(identity) {
  return !isDelegationIdentity(identity) && HEAVY_IO_TOOLS.has(identity.name);
}

/**
 * 合并 Direct args 与 lazy MCP 内层 Arguments（内层优先）。
 */
function mergedArgs(identity) {
  return { ...identity.args, ...identity.innerArgs };
}

/* ------------------------------------------------------------------ *
 * 正向熔断
 * ------------------------------------------------------------------ */

function describeForwardReason(level, signals, streak, cfg) {
  if (level === 'normal') return '';
  const advice = {
    advisory: '已连续多次未委派重 I/O，可考虑把独立块交给 DSH 执行',
    throttle: '重 I/O 连续累积，建议批次读取/分段读取，或委派给 DSH',
    recommend_delegate: '强烈建议现在委派给 DSH（dsh_create_session / dsh_send_message / dsh_exec），减少本地反复重 I/O',
    trip_budget:
      cfg.mode === 'enforce'
        ? '预算熔断：请改走 DSH 委派，或缩小读取范围后再试'
        : '预算已达熔断档（observe 模式仅告警，不阻断）',
  };
  return `[dsh-bridge circuit-breaker] level=${level} streak=${streak} signals=${signals.join(',')}：${advice[level] || ''}`;
}

/**
 * 评估一次工具调用的正向熔断状态（会就地更新 state.heavyIoStreak）。
 *
 * @param {Record<string, any>} state
 * @param {{ name?: string, args?: Record<string, any> }} toolCall
 * @param {Record<string, any>} [cfg]
 */
export function evaluateForwardCircuitBreaker(state, toolCall, cfg) {
  const config = cfg && typeof cfg === 'object' ? cfg : readCircuitBreakerConfig();
  const s = state && typeof state === 'object' ? state : {};
  const identity = resolveToolIdentity(toolCall);

  if (config.mode === 'off') {
    return { level: 'normal', triggered: false, signals: [], action: 'allow', reason: '' };
  }

  if (!Number.isFinite(Number(s.heavyIoStreak))) s.heavyIoStreak = 0;
  s.heavyIoStreak = Math.max(0, Math.floor(Number(s.heavyIoStreak)));

  if (isDelegationIdentity(identity)) {
    s.heavyIoStreak = 0;
    return { level: 'normal', triggered: false, signals: [], action: 'allow', reason: '' };
  }

  if (!isHeavyIoIdentity(identity)) {
    return { level: 'normal', triggered: false, signals: [], action: 'allow', reason: '' };
  }

  s.heavyIoStreak += 1;
  const streak = s.heavyIoStreak;
  const signals = [];
  let level = 'normal';

  if (streak >= config.tripHeavyIoStreak) {
    level = 'trip_budget';
    signals.push('heavy_io_streak_trip');
  } else if (streak >= config.recommendDelegateStreak) {
    level = 'recommend_delegate';
    signals.push('heavy_io_streak_recommend_delegate');
  } else if (streak >= config.throttleHeavyIoStreak) {
    level = 'throttle';
    signals.push('heavy_io_streak_throttle');
  } else if (streak >= config.advisoryHeavyIoStreak) {
    level = 'advisory';
    signals.push('heavy_io_streak_advisory');
  }

  const denyCount = Number(s.readGuardDenyCount);
  if (
    Number.isFinite(denyCount) &&
    config.readDenyRecommendThreshold > 0 &&
    denyCount >= config.readDenyRecommendThreshold
  ) {
    signals.push('read_guard_deny_threshold');
    level = maxLevel(level, 'recommend_delegate');
  }

  const heavyBytes = Number(s.heavyBytes);
  if (Number.isFinite(heavyBytes) && heavyBytes > 0) {
    if (config.heavyBytesTripThreshold > 0 && heavyBytes >= config.heavyBytesTripThreshold) {
      signals.push('heavy_bytes_trip');
      level = maxLevel(level, 'trip_budget');
    } else if (
      config.heavyBytesRecommendThreshold > 0 &&
      heavyBytes >= config.heavyBytesRecommendThreshold
    ) {
      signals.push('heavy_bytes_recommend');
      level = maxLevel(level, 'recommend_delegate');
    }
  }

  const triggered = level !== 'normal';
  const canDeny = config.mode === 'enforce' && level === 'trip_budget';
  const action = !triggered ? 'allow' : canDeny ? 'deny' : 'warn';
  const reason = describeForwardReason(level, signals, streak, config);
  return { level, triggered, signals, action, reason };
}

/* ------------------------------------------------------------------ *
 * 反向熔断
 * ------------------------------------------------------------------ */

function parseFiniteNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * 评估一次 `dsh_create_session` 是否属于「本地 1 轮即可完成的极小改动」。
 *
 * @param {{ name?: string, args?: Record<string, any> }} toolCall
 * @param {Record<string, any>} [cfg]
 */
export function evaluateReverseCircuitBreaker(toolCall, cfg) {
  const config = cfg && typeof cfg === 'object' ? cfg : readCircuitBreakerConfig();
  const identity = resolveToolIdentity(toolCall);
  const none = { overDelegation: false, signals: [], action: 'allow', reason: '' };
  if (!isCreateSessionIdentity(identity)) return none;
  if (config.mode === 'off') return none;

  const effective = mergedArgs(identity);
  if (effective.forceDelegate === true) return none;

  const signals = [];
  if (effective.taskHint === 'tiny_edit') signals.push('task_hint_tiny_edit');

  const estimatedLines = parseFiniteNumber(effective.estimatedLines);
  const fileCount = parseFiniteNumber(effective.fileCount);
  if (estimatedLines !== null && fileCount !== null && estimatedLines <= 20 && fileCount === 1) {
    signals.push('estimated_scope_tiny');
  }

  const rawPrompt =
    effective.prompt ??
    effective.Prompt ??
    effective.task ??
    effective.text ??
    effective.message ??
    effective.instruction ??
    effective.question ??
    '';
  const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
  if (prompt.length > 0 && prompt.length <= config.tinyEditMaxPromptChars) {
    const lowered = prompt.toLowerCase();
    const hasKeyword = TINY_EDIT_KEYWORDS.some((keyword) => lowered.includes(keyword));
    const hasNegative = TINY_EDIT_NEGATIVE_KEYWORDS.some((keyword) => lowered.includes(keyword));
    if (hasKeyword && !hasNegative) signals.push('prompt_tiny_edit');
  }

  const overDelegation = signals.length > 0;
  if (!overDelegation) return none;

  const action =
    config.mode === 'enforce' ? 'deny' : config.mode === 'observe' ? 'warn' : 'allow';
  const reason =
    `[dsh-bridge circuit-breaker] reverse 命中（signals=${signals.join(',')}）：` +
    '疑似本地 1 轮即可完成的极小改动（paired-ab 基线 ab-04-negative-tiny-edit 走桥 36.6s）。' +
    '建议本地直接修改；确需委派请显式传 forceDelegate: true。' +
    (action === 'deny' ? '（enforce 已阻断）' : '（observe 仅告警）');
  return { overDelegation, signals, action, reason };
}

/* ------------------------------------------------------------------ *
 * 轻状态持久化 + 统一观测入口
 * ------------------------------------------------------------------ */

function normalizeConversationState(entry) {
  const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  const toNonNegInt = (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
  };
  const toNonNegNumber = (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
  };
  return {
    heavyIoStreak: toNonNegInt(source.heavyIoStreak),
    readGuardDenyCount: toNonNegInt(source.readGuardDenyCount),
    heavyBytes: toNonNegNumber(source.heavyBytes),
    updatedAt: toNonNegNumber(source.updatedAt),
  };
}

function resolveStatePath(env, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  for (const candidate of [d.circuitBreakerStatePath, d.statePath]) {
    if (isNonEmptyString(candidate)) return candidate.trim();
  }
  const raw = env && env.DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH;
  if (isNonEmptyString(raw) && !DISABLED_VALUES.has(String(raw).trim().toLowerCase())) {
    return String(raw).trim();
  }
  return join(tmpdir(), 'dsh-agy-bridge', 'circuit-breaker-state.json');
}

function loadStateFile(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { schemaVersion: STATE_SCHEMA_VERSION, conversations: {} };
    }
    const conversations =
      parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)
        ? parsed.conversations
        : {};
    return { schemaVersion: STATE_SCHEMA_VERSION, conversations };
  } catch {
    return { schemaVersion: STATE_SCHEMA_VERSION, conversations: {} };
  }
}

function saveStateFile(statePath, state) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmpPath, statePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 观察一次工具调用：更新轻量会话状态并返回统一评估结果。
 * 所有 I/O/解析异常内部吞掉，绝不抛错，也绝不阻断安全判定。
 *
 * @param {{ conversationId?: string, toolCall?: any, readGuardAction?: string, readGuardBytes?: number }} [context]
 * @param {Record<string, string | undefined>} [env]
 * @param {Record<string, any>} [deps]
 */
export function observeCircuitBreaker(context = {}, env = process.env, deps = {}) {
  const baseResult = {
    mode: 'observe',
    direction: 'none',
    level: 'normal',
    triggered: false,
    signals: [],
    action: 'allow',
    reason: '',
    overDelegation: false,
  };
  const safeContext = context && typeof context === 'object' ? context : {};
  try {
    const cfg = readCircuitBreakerConfig(env);
    if (cfg.mode === 'off') return { ...baseResult, mode: 'off' };

    const nowSource = deps && typeof deps === 'object' && typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
    const nowMs = Number.isFinite(nowSource) && nowSource > 0 ? Math.floor(nowSource) : Date.now();
    const conversationRaw =
      safeContext.conversationId ?? (env && env.ANTIGRAVITY_CONVERSATION_ID) ?? '';
    const conversationId = String(conversationRaw).trim() || 'default';
    const statePath = resolveStatePath(env, deps);
    const store = statePath ? loadStateFile(statePath) : { schemaVersion: STATE_SCHEMA_VERSION, conversations: {} };
    const previous = normalizeConversationState(store.conversations[conversationId]);
    if (previous.updatedAt > 0 && nowMs - previous.updatedAt > cfg.staleMs) {
      previous.heavyIoStreak = 0;
      previous.readGuardDenyCount = 0;
      previous.heavyBytes = 0;
    }

    const readGuardAction = typeof safeContext.readGuardAction === 'string'
      ? safeContext.readGuardAction.trim().toLowerCase()
      : '';
    if (readGuardAction.startsWith('deny')) previous.readGuardDenyCount += 1;
    const readGuardBytes = Number(safeContext.readGuardBytes);
    if (Number.isFinite(readGuardBytes) && readGuardBytes > 0) {
      previous.heavyBytes = Math.max(previous.heavyBytes, Math.floor(readGuardBytes));
    }

    const identity = resolveToolIdentity(safeContext.toolCall);
    let result;
    if (isCreateSessionIdentity(identity)) {
      const reverse = evaluateReverseCircuitBreaker(safeContext.toolCall, cfg);
      previous.heavyIoStreak = 0;
      result = {
        ...reverse,
        mode: cfg.mode,
        direction: 'reverse',
        level: reverse.overDelegation ? 'reverse_tiny_edit' : 'normal',
        triggered: Boolean(reverse.overDelegation),
      };
    } else {
      const forward = evaluateForwardCircuitBreaker(previous, safeContext.toolCall, cfg);
      result = {
        ...forward,
        mode: cfg.mode,
        direction: 'forward',
        overDelegation: false,
      };
    }

    previous.updatedAt = nowMs;
    store.schemaVersion = STATE_SCHEMA_VERSION;
    store.conversations[conversationId] = previous;

    const entries = Object.entries(store.conversations);
    if (entries.length > MAX_CONVERSATIONS) {
      entries.sort((a, b) => {
        const left = Number(a[1]?.updatedAt) || 0;
        const right = Number(b[1]?.updatedAt) || 0;
        return right - left;
      });
      const kept = {};
      for (const [key, value] of entries.slice(0, MAX_CONVERSATIONS)) kept[key] = value;
      store.conversations = kept;
    }

    if (statePath) saveStateFile(statePath, store);
    return result;
  } catch {
    return baseResult;
  }
}
