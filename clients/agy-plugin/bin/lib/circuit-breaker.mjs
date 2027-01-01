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
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

const MODES = new Set(['off', 'observe', 'enforce']);
const DISABLED_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);
const STATE_SCHEMA_VERSION = 1;
const MAX_CONVERSATIONS = 50;
const DEFAULT_STALE_MS = 5 * 60 * 1000;
const BRIDGE_HEALTH_POSITIVE_TTL_MS = 15_000;
const BRIDGE_HEALTH_NEGATIVE_TTL_MS = 45_000;
const BRIDGE_HEALTH_PROBE_TIMEOUT_MS = 350;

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
export function readCircuitBreakerConfig(env = process.env, settings = {}) {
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
    advisoryHeavyIoStreak: readIntEnv(source, 'DSH_BRIDGE_CIRCUIT_ADVISORY_STREAK', settings.advisoryHeavyIoStreak ?? 4, 1),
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

  // readGuardDenyCount 仅作兼容统计字段保留（见 observeCircuitBreaker），不再据此升级
  // 熔断档位或阻断派发/委派；正向阻断只由重 I/O streak 与 heavyBytes 决定。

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
  const empty = (corrupted) => ({
    schemaVersion: STATE_SCHEMA_VERSION,
    conversations: {},
    corrupted,
  });
  let raw;
  try {
    raw = readFileSync(statePath, 'utf8');
  } catch (error) {
    // A missing file is a normal first run; an unreadable existing path or
    // any parse/structure problem degrades to observe instead of enforcing.
    return empty(Boolean(error && error.code !== 'ENOENT'));
  }
  if (raw.trim() === '') return empty(true);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty(true);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty(true);
  if (
    parsed.conversations !== undefined &&
    (!parsed.conversations ||
      typeof parsed.conversations !== 'object' ||
      Array.isArray(parsed.conversations))
  ) {
    return empty(true);
  }
  const conversations =
    parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)
      ? parsed.conversations
      : {};
  return { schemaVersion: STATE_SCHEMA_VERSION, conversations, corrupted: false };
}

/* ------------------------------------------------------------------ *
 * BridgeHealth snapshot awareness (no credentials, isolated caches)
 * ------------------------------------------------------------------ */

const bridgeHealthCache = new Map();

export function clearCircuitBreakerHealthCache() {
  bridgeHealthCache.clear();
}

function healthFirstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function normalizeHealthWorkspace(value) {
  let text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return '';
  try {
    text = resolve(text);
  } catch {
    // Keep raw value when resolution fails.
  }
  text = text.replace(/\\/g, '/');
  if (text.length > 1) text = text.replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(text) || process.platform === 'win32') text = text.toLowerCase();
  return text;
}

function healthWorkspaceMatches(candidate, workspace) {
  const left = normalizeHealthWorkspace(candidate);
  const right = normalizeHealthWorkspace(workspace);
  if (left === '' || right === '') return false;
  return right === left || right.startsWith(`${left}/`);
}

function healthTimeToMs(value) {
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

function healthUnregisteredEntry(entry) {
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

function healthWorkspaceUnregistered(snapshot, workspace) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const rootCodes = [
    snapshot.code,
    snapshot.errorCode,
    snapshot.error_code,
    snapshot.workspaceCode,
    snapshot.reasonCode,
    typeof snapshot.error === 'string' ? snapshot.error : '',
    typeof snapshot.error === 'object' && snapshot.error ? snapshot.error.code : '',
  ];
  if (rootCodes.some((value) => typeof value === 'string' && value.toUpperCase().includes('WORKSPACE_UNREGISTERED'))) {
    return true;
  }
  if (
    snapshot.workspaceAuthorized === false ||
    snapshot.workspaceRegistered === false ||
    snapshot.unregistered === true
  ) {
    return true;
  }
  for (const status of [snapshot.workspace, snapshot.currentWorkspace]) {
    if (!status || typeof status !== 'object' || Array.isArray(status)) continue;
    const declared = healthFirstString(status.cwd, status.path, status.workspaceRoot, status.root);
    if (declared !== '' && !healthWorkspaceMatches(declared, workspace) && !healthWorkspaceMatches(workspace, declared)) {
      continue;
    }
    if (healthUnregisteredEntry(status)) return true;
  }
  for (const listName of ['unregisteredWorkspaces', 'unregisteredCwds', 'unregisteredPaths']) {
    const list = snapshot[listName];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        if (healthWorkspaceMatches(item, workspace)) return true;
      } else if (item && typeof item === 'object') {
        const itemCwd = healthFirstString(item.cwd, item.path, item.workspaceRoot, item.root);
        if (itemCwd !== '' && healthWorkspaceMatches(itemCwd, workspace)) return true;
      }
    }
  }
  for (const mapName of ['workspaces', 'workspaceStatus', 'workspaceHealth', 'cwdStatus', 'workspaceStates']) {
    const map = snapshot[mapName];
    if (!map || typeof map !== 'object') continue;
    if (Array.isArray(map)) {
      for (const entry of map) {
        if (!entry || typeof entry !== 'object') continue;
        const entryCwd = healthFirstString(entry.cwd, entry.path, entry.workspaceRoot, entry.root);
        if (entryCwd !== '' && healthWorkspaceMatches(entryCwd, workspace) && healthUnregisteredEntry(entry)) {
          return true;
        }
      }
      continue;
    }
    for (const [key, entry] of Object.entries(map)) {
      if (!healthWorkspaceMatches(key, workspace)) continue;
      if (healthUnregisteredEntry(entry)) return true;
    }
  }
  return false;
}

function parseCircuitHealthSnapshot(raw) {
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
  const rootHasHealthShape =
    Object.prototype.hasOwnProperty.call(raw, 'reachable') ||
    Object.prototype.hasOwnProperty.call(raw, 'offline') ||
    Object.prototype.hasOwnProperty.call(raw, 'readonlyAvailable') ||
    Object.prototype.hasOwnProperty.call(raw, 'workspaceAuthorized');
  const snapshot =
    raw.health && typeof raw.health === 'object' && !Array.isArray(raw.health) && !rootHasHealthShape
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
  return {
    raw: snapshot,
    reachable,
    readonlyAvailable: readonlyRaw !== false,
    bootId: healthFirstString(
      snapshot.bootId,
      snapshot.boot_id,
      snapshot.bridgeBootId,
      snapshot.bridge_boot_id,
      snapshot.boot,
    ),
    expiresAt: healthTimeToMs(
      snapshot.expiresAt ?? snapshot.expires_at ?? snapshot.expiry ?? snapshot.validUntil,
    ),
  };
}

function isDisabledCircuitHealthFileValue(value) {
  return (
    typeof value === 'string' &&
    ['off', '0', 'false', 'no', 'disabled', 'none'].includes(value.trim().toLowerCase())
  );
}

function circuitHealthFileCandidates(env, deps) {
  if (
    deps?.healthFile === false ||
    deps?.bridgeHealthFile === false ||
    deps?.skipHealthFile === true ||
    isDisabledCircuitHealthFileValue(deps?.healthFile) ||
    isDisabledCircuitHealthFileValue(deps?.bridgeHealthFile) ||
    isDisabledCircuitHealthFileValue(env?.DSH_BRIDGE_HEALTH_FILE)
  ) {
    return [];
  }
  const candidates = [];
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '' || isDisabledCircuitHealthFileValue(value)) return;
    try {
      candidates.push(resolve(value.trim()));
    } catch {
      // Ignore invalid path.
    }
  };
  push(deps?.healthFile);
  push(deps?.bridgeHealthFile);
  push(env?.DSH_BRIDGE_HEALTH_FILE);
  push(env?.DSH_BRIDGE_HEALTH_SNAPSHOT_FILE);
  push(env?.DSH_BRIDGE_HEALTH_SNAPSHOT_PATH);
  push(env?.DSH_BRIDGE_HEALTH_PATH);
  push(env?.DSH_HEALTH_FILE);
  const dshHome = healthFirstString(env?.DSH_BRIDGE_DSH_HOME, env?.DSH_HOME);
  if (dshHome !== '') {
    push(join(resolve(dshHome), 'bridge-health.json'));
    push(join(resolve(dshHome), 'health.json'));
  }
  if (deps?.skipDefaultHealthFile !== true) {
    push(join(healthFirstString(env?.HOME, env?.USERPROFILE, homedir()), '.dsh', 'bridge-health.json'));
  }
  const seen = new Set();
  return candidates.filter((file) => {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function circuitUnknownHealthResult(source = 'none', meta = {}) {
  return {
    ok: true,
    available: true,
    failOpen: false,
    reason: typeof meta.reason === 'string' ? meta.reason : 'unknown',
    status: 'unknown',
    reachable: meta.reachable ?? null,
    readonlyAvailable: null,
    workspaceAuthorized: null,
    workspaceUnregistered: false,
    bootId: typeof meta.bootId === 'string' ? meta.bootId : '',
    expiresAt: Number.isFinite(meta.expiresAt) ? meta.expiresAt : null,
    source,
    cached: meta.cached === true,
    expired: meta.expired === true,
    stale: meta.stale === true,
    file: typeof meta.file === 'string' ? meta.file : '',
  };
}

function circuitOfflineHealthResult(source, meta = {}) {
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
    expiresAt: null,
    source,
    cached: meta.cached === true,
    expired: meta.expired === true,
    stale: false,
    file: typeof meta.file === 'string' ? meta.file : '',
  };
}

function circuitHealthResult(snapshot, context, meta = {}) {
  const workspaceUnregistered = healthWorkspaceUnregistered(snapshot.raw, context.workspace);
  const expiresAt = snapshot.expiresAt;
  const expired = meta.expired === true || (expiresAt !== null && expiresAt <= context.nowMs);
  const base = {
    reachable: snapshot.reachable,
    readonlyAvailable: snapshot.readonlyAvailable,
    workspaceAuthorized: !workspaceUnregistered,
    workspaceUnregistered,
    bootId: snapshot.bootId,
    expiresAt,
    source: typeof meta.source === 'string' ? meta.source : 'unknown',
    cached: meta.cached === true,
    file: typeof meta.file === 'string' ? meta.file : '',
  };
  // 有效期优先：过期快照是 stale 证据而不是离线证据，转为 unknown 并优先探测。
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

const CIRCUIT_PROBE_SHAPE_KEYS = [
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

function hasCircuitHealthShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const snapshot =
    raw.health && typeof raw.health === 'object' && !Array.isArray(raw.health) ? raw.health : raw;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  for (const key of CIRCUIT_PROBE_SHAPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(snapshot, key)) return true;
  }
  return (
    typeof snapshot.status === 'string' &&
    ['healthy', 'ok', 'online', 'offline', 'degraded', 'unavailable', 'unknown'].includes(
      snapshot.status.trim().toLowerCase(),
    )
  );
}

function isCircuitAuthRejected(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.authRejected === true || raw.unauthorized === true) return true;
  const code = healthFirstString(raw.code, raw.errorCode, raw.error_code);
  if (code === 'DSH_BRIDGE_UNAUTHORIZED' || code === 'DSH_BRIDGE_FORBIDDEN') return true;
  return raw.statusCode === 401 || raw.statusCode === 403 || raw.httpStatus === 401 || raw.httpStatus === 403;
}

function isCircuitUnknownMarker(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (isCircuitAuthRejected(raw)) return true;
  if (raw.unknown === true || raw.probeUnknown === true || raw.probe === 'unknown') return true;
  return healthFirstString(raw.code, raw.errorCode, raw.error_code) === 'DSH_BRIDGE_UNKNOWN';
}

function isCircuitExplicitOffline(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const code = healthFirstString(raw.code, raw.errorCode, raw.error_code);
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

function classifyCircuitProbe(probed, context, meta = {}) {
  const source = typeof meta.source === 'string' ? meta.source : 'probe';
  const cached = meta.cached === true;
  if (probed === false) return circuitOfflineHealthResult(source, { cached });
  if (
    probed === null ||
    probed === undefined ||
    typeof probed !== 'object' ||
    Array.isArray(probed) ||
    typeof probed.then === 'function'
  ) {
    return circuitUnknownHealthResult(source, { cached, reason: 'unknown' });
  }
  if (isCircuitAuthRejected(probed)) {
    return circuitUnknownHealthResult(source, { cached, reason: 'auth-rejected' });
  }
  if (isCircuitUnknownMarker(probed)) {
    return circuitUnknownHealthResult(source, { cached, reason: 'unknown' });
  }
  if (isCircuitExplicitOffline(probed)) {
    return circuitOfflineHealthResult(source, { cached });
  }
  if (!hasCircuitHealthShape(probed)) {
    return circuitUnknownHealthResult(source, { cached, reason: 'unknown' });
  }
  const snapshot = parseCircuitHealthSnapshot(probed);
  if (!snapshot) return circuitUnknownHealthResult(source, { cached, reason: 'unknown' });
  return circuitHealthResult(snapshot, context, { source, cached });
}

function readCircuitHealthCache(key, nowMs) {
  const entry = bridgeHealthCache.get(key);
  if (!entry) return null;
  if (nowMs < entry.at || nowMs - entry.at >= entry.ttlMs) {
    bridgeHealthCache.delete(key);
    return null;
  }
  return { ...entry.result, cached: true };
}

function writeCircuitHealthCache(key, result, nowMs) {
  if (!result || result.stale === true) return;
  let ttlMs = result.failOpen ? BRIDGE_HEALTH_NEGATIVE_TTL_MS : BRIDGE_HEALTH_POSITIVE_TTL_MS;
  if (Number.isFinite(result.expiresAt) && result.expiresAt > nowMs) {
    ttlMs = Math.min(ttlMs, Math.max(1, result.expiresAt - nowMs));
  }
  if (!(ttlMs > 0)) return;
  if (bridgeHealthCache.size > 128) bridgeHealthCache.clear();
  bridgeHealthCache.set(key, { at: nowMs, ttlMs, result: { ...result } });
}

function sanitizeCircuitLoopbackHost(value) {
  const raw = healthFirstString(value, '127.0.0.1').replace(/^\[|\]$/g, '');
  const lower = raw.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(lower)) return '';
  return lower;
}

function resolveCircuitHealthDiscovery(env, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  if (d.discoveryFile === false || d.discovery === false || d.skipDiscovery === true) return null;
  const directPort = Number(d.port ?? d.discoveryPort ?? d.probePort);
  if (Number.isInteger(directPort) && directPort > 0 && directPort <= 65535) {
    const host = sanitizeCircuitLoopbackHost(healthFirstString(d.host, d.probeHost, '127.0.0.1'));
    if (host !== '') {
      return { source: 'deps', file: '', host, port: directPort, bootId: '', signature: 'deps' };
    }
  }
  if (d.discovery && typeof d.discovery === 'object' && !Array.isArray(d.discovery)) {
    const port = Number(d.discovery.port);
    const host = sanitizeCircuitLoopbackHost(healthFirstString(d.discovery.host, '127.0.0.1'));
    if (Number.isInteger(port) && port > 0 && port <= 65535 && host !== '') {
      return {
        source: 'deps',
        file: '',
        host,
        port,
        bootId: healthFirstString(d.discovery.bootId, d.discovery.boot_id),
        signature: 'deps',
      };
    }
  }
  const explicit = healthFirstString(
    env?.DSH_AGY_CLIENT_FILE,
    env?.DSH_CODEX_CLIENT_FILE,
    env?.DSH_BRIDGE_DISCOVERY_FILE,
  );
  const candidates = [];
  const pushFile = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    try {
      candidates.push(resolve(value.trim()));
    } catch {
      // Ignore unusable discovery path.
    }
  };
  pushFile(explicit);
  const discoveryDirRaw = healthFirstString(d.discoveryDir, env?.DSH_BRIDGE_DISCOVERY_DIR);
  if (discoveryDirRaw !== '') {
    let dir = '';
    try {
      dir = resolve(discoveryDirRaw);
    } catch {
      // Ignore unusable discoveryDir.
    }
    if (dir !== '') {
      pushFile(join(dir, 'dsh-agy-client.json'));
      pushFile(join(dir, 'dsh-codex-client.json'));
    }
  } else if (d.skipDefaultDiscovery !== true) {
    const dshHome = healthFirstString(env?.DSH_BRIDGE_DSH_HOME, env?.DSH_HOME);
    if (dshHome !== '') {
      let base = '';
      try {
        base = resolve(dshHome);
      } catch {
        // Ignore unusable DSH_HOME.
      }
      if (base !== '') {
        pushFile(join(base, 'dsh-agy-client.json'));
        pushFile(join(base, 'dsh-codex-client.json'));
      }
    }
    const home = healthFirstString(env?.HOME, env?.USERPROFILE, homedir());
    if (home !== '') {
      let base = '';
      try {
        base = resolve(home);
      } catch {
        // Ignore unusable home.
      }
      if (base !== '') {
        pushFile(join(base, '.dsh', 'dsh-agy-client.json'));
        pushFile(join(base, '.dsh', 'dsh-codex-client.json'));
      }
    }
  }
  for (const file of candidates) {
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const host = sanitizeCircuitLoopbackHost(parsed.host);
      if (host === '') continue;
      return {
        source: 'file',
        file,
        host,
        port,
        bootId: healthFirstString(parsed.bootId, parsed.boot_id),
        signature: `${stat.mtimeMs}:${stat.size}`,
      };
    } catch {
      // Try the next discovery candidate.
    }
  }
  return null;
}

const CIRCUIT_PROBE_SHARED_BYTES = 64 * 1024;
const CIRCUIT_PROBE_WORKER_SOURCE = `
import { workerData } from 'node:worker_threads';
import http from 'node:http';
const { sab, host, port, paths, query, timeoutMs } = workerData;
const control = new Int32Array(sab, 0, 2);
const data = new Uint8Array(sab, 8);
const deadline = Date.now() + timeoutMs;
let finished = false;
function finish(payload) {
  if (finished) return;
  finished = true;
  try {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8');
    const len = Math.min(encoded.length, data.length);
    data.set(encoded.subarray(0, len), 0);
    Atomics.store(control, 1, len);
  } catch {
    Atomics.store(control, 1, 0);
  }
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0, 1);
}
function getOnce(requestPath, budgetMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (value) => {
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
            done({ status, parsed });
          });
          res.on('error', () => done({ transport: true }));
        },
      );
      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {
          // Ignore destroy errors.
        }
        done({ transport: true, timeout: true });
      }, Math.max(1, budgetMs));
      if (typeof timer.unref === 'function') timer.unref();
      req.on('error', () => done({ transport: true }));
      req.end();
    } catch {
      done({ transport: true });
    }
  });
}
(async () => {
  try {
    for (const healthPath of paths) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish({ kind: 'timeout' });
        return;
      }
      const response = await getOnce(healthPath + query, remaining);
      if (response.transport) {
        finish({ kind: response.timeout ? 'timeout' : 'transport' });
        return;
      }
      if (response.status === 404) continue;
      finish({ kind: 'response', status: response.status, parsed: response.parsed });
      return;
    }
    finish({ kind: 'unknown' });
  } catch {
    finish({ kind: 'unknown' });
  }
})();
`;

function probeCircuitHealthEnvelope(discovery, workspace, env, timeoutMs) {
  const explicitPath = healthFirstString(env?.DSH_BRIDGE_HEALTH_PATH);
  const paths = [];
  if (explicitPath !== '' && explicitPath.startsWith('/')) paths.push(explicitPath);
  else paths.push('/v1/health', '/bridge/health');
  const query = `?client=agy&cwd=${encodeURIComponent(workspace || '')}`;
  let sab;
  let worker;
  try {
    sab = new SharedArrayBuffer(CIRCUIT_PROBE_SHARED_BYTES);
    worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(CIRCUIT_PROBE_WORKER_SOURCE)}`), {
      workerData: { sab, host: discovery.host, port: discovery.port, paths, query, timeoutMs },
    });
    if (typeof worker.unref === 'function') worker.unref();
  } catch {
    return { kind: 'unknown' };
  }
  const control = new Int32Array(sab, 0, 2);
  try {
    Atomics.wait(control, 0, 0, Math.max(1, timeoutMs));
    if (Atomics.load(control, 0) !== 1) return { kind: 'timeout' };
    const length = Atomics.load(control, 1);
    if (!(length > 0) || length > sab.byteLength - 8) return { kind: 'unknown' };
    const bytes = new Uint8Array(sab, 8, length);
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return { kind: 'unknown' };
    return parsed;
  } catch {
    return { kind: 'unknown' };
  } finally {
    try {
      void worker.terminate();
    } catch {
      // Ignore terminate errors.
    }
  }
}

function circuitProbeEnvelopeToResult(envelope, context) {
  if (!envelope || typeof envelope !== 'object') return circuitUnknownHealthResult('probe');
  if (envelope.kind === 'transport' || envelope.kind === 'timeout') {
    return circuitOfflineHealthResult('probe');
  }
  if (envelope.kind === 'response') {
    if (envelope.status === 401 || envelope.status === 403) {
      return circuitUnknownHealthResult('probe', { reason: 'auth-rejected' });
    }
    if (envelope.status >= 200 && envelope.status < 300) {
      return classifyCircuitProbe(envelope.parsed, context, { source: 'probe' });
    }
    return circuitUnknownHealthResult('probe');
  }
  return circuitUnknownHealthResult('probe');
}

function runCircuitProbe(env, deps, workspace, context, snapshotMeta = null) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const customProbe =
    typeof d.probe === 'function'
      ? d.probe
      : typeof d.probeBridgeHealth === 'function'
        ? d.probeBridgeHealth
        : typeof d.probeHealth === 'function'
          ? d.probeHealth
          : null;
  const discovery = resolveCircuitHealthDiscovery(env, d);
  if (!customProbe && !discovery) return null;
  const discoveryKey = discovery
    ? `${discovery.source}|${discovery.file}|${discovery.signature}|${discovery.bootId}|${discovery.host}:${discovery.port}`
    : 'callback';
  const snapKey =
    snapshotMeta && snapshotMeta.snapshot
      ? `snap:${snapshotMeta.snapshot.bootId}:${snapshotMeta.signature || ''}`
      : '';
  const cacheKey = `agy|${normalizeHealthWorkspace(workspace)}|${snapKey}|${discoveryKey}|probe`;
  const cached = readCircuitHealthCache(cacheKey, context.nowMs);
  if (cached) return cached;
  let result;
  if (customProbe) {
    let probed = null;
    try {
      probed = customProbe({
        env,
        client: 'agy',
        workspace: context.workspace,
        cwd: context.workspace,
        timeoutMs: BRIDGE_HEALTH_PROBE_TIMEOUT_MS,
      });
    } catch {
      probed = null;
    }
    if (probed && typeof probed.then === 'function') probed = null;
    result = classifyCircuitProbe(probed, context, { source: 'probe' });
  } else {
    const envelope = probeCircuitHealthEnvelope(
      discovery,
      workspace,
      env,
      BRIDGE_HEALTH_PROBE_TIMEOUT_MS,
    );
    result = circuitProbeEnvelopeToResult(envelope, context);
  }
  if (result.stale !== true) writeCircuitHealthCache(cacheKey, result, context.nowMs);
  return result;
}

function resolveCircuitBreakerHealth(env, deps, context = {}) {
  try {
    const nowMsSource = deps && typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
    const nowMs = Number.isFinite(nowMsSource) && nowMsSource > 0 ? Math.floor(nowMsSource) : Date.now();
    const workspace = healthFirstString(
      context.cwd,
      context.workspace,
      context.workspaceRoot,
      deps?.cwd,
      deps?.workspace,
      env?.DSH_BRIDGE_WORKSPACE,
    );
    const contextBag = { workspace, nowMs };
    const explicit = deps?.bridgeHealth ?? deps?.healthSnapshot ?? deps?.health ?? null;
    if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) {
      if (isCircuitAuthRejected(explicit)) {
        return circuitUnknownHealthResult('injected', { reason: 'auth-rejected' });
      }
      if (isCircuitUnknownMarker(explicit)) {
        return circuitUnknownHealthResult('injected');
      }
      const snapshot = parseCircuitHealthSnapshot(explicit);
      if (snapshot) {
        const result = circuitHealthResult(snapshot, contextBag, { source: 'injected' });
        if (result.stale === true) {
          const probed = runCircuitProbe(env, deps, workspace, contextBag, {
            snapshot,
            signature: 'injected',
          });
          if (probed) return probed;
        }
        return result;
      }
      return circuitUnknownHealthResult('injected');
    }
    let staleSnapshot = null;
    for (const file of circuitHealthFileCandidates(env, deps)) {
      let loaded;
      try {
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        const raw = readFileSync(file, 'utf8');
        if (raw.trim() === '') continue;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        loaded = { parsed, signature: `${stat.mtimeMs}:${stat.size}` };
      } catch {
        continue;
      }
      const snapshot = parseCircuitHealthSnapshot(loaded.parsed);
      if (!snapshot) continue;
      const cacheKey = `agy|${normalizeHealthWorkspace(workspace)}|${snapshot.bootId}|${file}|${loaded.signature}`;
      const cached = readCircuitHealthCache(cacheKey, nowMs);
      if (cached) return cached;
      const result = circuitHealthResult(snapshot, contextBag, { source: 'snapshot', file });
      if (result.stale === true) {
        if (!staleSnapshot) staleSnapshot = { snapshot, signature: loaded.signature, result };
        continue;
      }
      writeCircuitHealthCache(cacheKey, result, nowMs);
      return result;
    }
    if (staleSnapshot) {
      const probed = runCircuitProbe(env, deps, workspace, contextBag, {
        snapshot: staleSnapshot.snapshot,
        signature: staleSnapshot.signature,
      });
      if (probed) return probed;
      return staleSnapshot.result;
    }
    const probed = runCircuitProbe(env, deps, workspace, contextBag, null);
    if (probed) return probed;
  } catch {
    // Any health-read issue is treated as unknown (never weakens safety).
  }
  return circuitUnknownHealthResult('none');
}

function isSecurityDenialContext(context) {
  if (!context || typeof context !== 'object') return false;
  if (
    context.securityDenied === true ||
    context.securityBlocked === true ||
    context.safetyDenied === true ||
    context.safetyBlocked === true
  ) {
    return true;
  }
  return [context.securityAction, context.safetyAction, context.securityDecision].some(
    (value) => typeof value === 'string' && value.trim().toLowerCase().startsWith('deny'),
  );
}

function securityDenialResult(cfg, context) {
  const explicitReason =
    typeof context.securityReason === 'string' && context.securityReason.trim() !== ''
      ? context.securityReason.trim()
      : '';
  return {
    mode: cfg.mode,
    direction: 'security',
    level: 'security_deny',
    triggered: true,
    signals: ['security_deny_preserved'],
    action: 'deny',
    reason:
      explicitReason ||
      '[dsh-bridge circuit-breaker] 安全类拒绝状态保持生效，不因 BridgeHealth Fail-Open 解除',
    overDelegation: false,
    securityDenied: true,
  };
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
    const cfg = readCircuitBreakerConfig(env, deps.usageSettings);
    if (cfg.mode === 'off') return { ...baseResult, mode: 'off' };

    const health = resolveCircuitBreakerHealth(env, deps, safeContext);
    if (health.failOpen) {
      if (isSecurityDenialContext(safeContext)) {
        return { ...securityDenialResult(cfg, safeContext), bridgeHealth: health };
      }
      return {
        ...baseResult,
        mode: cfg.mode,
        signals: [`bridge_${health.reason}`],
        action: 'allow',
        suspended: true,
        suspendedReason: health.reason,
        bridgeHealth: health,
      };
    }

    const nowSource = deps && typeof deps === 'object' && typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
    const nowMs = Number.isFinite(nowSource) && nowSource > 0 ? Math.floor(nowSource) : Date.now();
    const conversationRaw =
      safeContext.conversationId ?? (env && env.ANTIGRAVITY_CONVERSATION_ID) ?? '';
    const conversationId = String(conversationRaw).trim() || 'default';
    const statePath = resolveStatePath(env, deps);
    const store = statePath
      ? loadStateFile(statePath)
      : { schemaVersion: STATE_SCHEMA_VERSION, conversations: {}, corrupted: false };
    const corrupted = store.corrupted === true;
    const effectiveCfg = corrupted ? { ...cfg, mode: 'observe' } : cfg;
    const previous = normalizeConversationState(store.conversations[conversationId]);
    if (previous.updatedAt > 0 && nowMs - previous.updatedAt > effectiveCfg.staleMs) {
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
      const reverse = evaluateReverseCircuitBreaker(safeContext.toolCall, effectiveCfg);
      previous.heavyIoStreak = 0;
      result = {
        ...reverse,
        mode: effectiveCfg.mode,
        direction: 'reverse',
        level: reverse.overDelegation ? 'reverse_tiny_edit' : 'normal',
        triggered: Boolean(reverse.overDelegation),
      };
    } else {
      const forward = evaluateForwardCircuitBreaker(previous, safeContext.toolCall, effectiveCfg);
      result = {
        ...forward,
        mode: effectiveCfg.mode,
        direction: 'forward',
        overDelegation: false,
      };
    }
    if (corrupted) {
      result.degraded = true;
      result.degradedReason = 'corrupt-state-file';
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

    // A corrupt state file is preserved (not overwritten) so degradation to
    // observe remains sticky until the operator repairs/removes the file.
    if (statePath && !corrupted) saveStateFile(statePath, store);
    return result;
  } catch {
    return baseResult;
  }
}
