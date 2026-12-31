/**
 * `job-runtime.mjs` — P0-E / P0-F 共享异步 Job 生命周期内核。
 *
 * 目标：Codex 桥、AGY 桥与未来的双端桥共用同一份「提交 → 运行 → 终态收口」内核。
 * 本文件 100% Provider-agnostic（只通过 `provider` 字符串区分来源），
 * 不认识任何具体 Provider：各桥把自家的 Provider 适配层包成 `run(ctx)` 传进来即可。
 *
 * 三条不变量：
 *  1. 原子落盘：Job 目录里的 `task.md` / `result.md` / `meta.json` 一律走
 *     「同目录 `.tmp` → `fs.renameSync`」替换，任何时刻磁盘上都是完整文件；
 *  2. 终态屏障（Terminal Barrier）：先把状态切 `finalizing`，再按顺序
 *     `result.md` → `meta.json` 终态字段 → 释放并发锁 → 发布终态事件 → 唤醒 `waitJob`。
 *     屏障内部没有任何 `await`，因此不存在“磁盘还没落盘就暴露 completed”的窗口；
 *  3. 三层互斥：请求幂等（`requestId` + `requestHash`）/ 逻辑会话锁 / 物理线程锁，
 *     终态统一释放，只保留 `requestId` 幂等记录供重放与历史查询。
 *
 * 零外部依赖，仅 Node.js >= 22 内置模块（`node:crypto` / `node:fs` / `node:os` /
 * `node:path`；`node:child_process` 只在取消真实外部 PID 时用于 `taskkill`）。
 * 单元测试通过注入 `killPid` 桩函数验证取消路径，不会 spawn 任何真实子进程。
 *
 * 时间口径与仓库其它 core 模块一致：状态字段用 epoch 毫秒，事件时间用 ISO-8601。
 * 本文件不含任何本机绝对路径。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 保持 Shared Core 静态导入边界（仅 Node 内置模块）：账本实现通过动态 import
// 载入，但仍使用与 BridgeStore / DshHostAdapter 相同的 CallbackDeliveryLedger
// 类与同一 JSON 文件真源。
const { CallbackDeliveryLedger } = await import('./callback-delivery.mjs');

/* ------------------------------------------------------------------ *
 * 常量与状态机
 * ------------------------------------------------------------------ */

/** 完整状态机枚举（V2 议题五）。 */
export const JOB_STATUSES = Object.freeze([
  'queued',
  'starting',
  'running',
  'waiting_input',
  'finalizing',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'orphaned',
]);

/** 非终态：仍持有并发锁。 */
export const ACTIVE_JOB_STATUSES = Object.freeze(['queued', 'starting', 'running', 'waiting_input', 'finalizing']);

/** 终态：一进入就释放并发锁，并发布终态事件。 */
export const TERMINAL_JOB_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'timed_out', 'orphaned']);

/** 四类时间预算（秒）。 */
export const DEFAULT_JOB_BUDGETS = Object.freeze({
  submitTimeoutSec: 10,
  waitTimeoutSec: 210,
  stallTimeoutSec: 120,
  executionTimeoutSec: 900,
});

const ACTIVE_STATUS_SET = new Set(ACTIVE_JOB_STATUSES);
const TERMINAL_STATUS_SET = new Set(TERMINAL_JOB_STATUSES);

/** `run` 回调允许自行设置的中间态；终态与 `finalizing` 只能由终态屏障写入。 */
const CALLBACK_SETTABLE_STATUSES = new Set(['starting', 'running', 'waiting_input']);

const META_VERSION = 1;
const EVENTS_FILE_NAME = '_events.json';
const EVENTS_FILE_VERSION = 1;
/** 单个事件分段文件的上限；超过后写入 `_events_<n>.json` 归档分段。 */
const MAX_PERSISTED_EVENTS = 1000;
const EVENT_TYPE_JOB_CALLBACK = 'job_callback';
const EVENT_SEGMENT_RE = /^_events(?:_(\d+))?\.json$/;
const DEFAULT_HOLDER_LEASE_MS = 60_000;
const RESULT_AVAILABILITY_VALUES = Object.freeze(['available', 'unreadable', 'missing']);
const RESULT_AVAILABILITY_SET = new Set(RESULT_AVAILABILITY_VALUES);
const JOB_FILE_NAMES = Object.freeze({ task: 'task.md', result: 'result.md', meta: 'meta.json' });

const MAX_JOB_ID_LENGTH = 120;
const SAFE_JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_PROGRESS_CHARS = 2000;
const MAX_PROMPT_PREVIEW_CHARS = 200;
const MAX_NOTIFICATION_ERROR_CHARS = 200;
const MAX_REQUEST_ID_CHARS = 200;
const MAX_METADATA_JSON_CHARS = 16_384;
const MAX_HANDLE_JSON_CHARS = 4_096;
const MAX_SHARED_HANDLES = 32;

const PROVIDER_LABELS = Object.freeze({ codex: 'Codex', agy: 'AGY', dsh: 'DSH' });
const STATUS_LABELS = Object.freeze({
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
  timed_out: '超时',
  orphaned: '孤儿',
});

/* ------------------------------------------------------------------ *
 * 结构化错误与小工具
 * ------------------------------------------------------------------ */

export class JobRuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'JobRuntimeError';
    this.code = code;
    for (const [key, value] of Object.entries(details)) {
      if (value !== undefined) this[key] = value;
    }
  }
}

function jobError(code, message, details = {}) {
  return new JobRuntimeError(code, message, details);
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeToken(value) {
  return trimString(value).toLowerCase();
}

function normalizeSessionKey(value) {
  const text = trimString(value);
  return text ? text : null;
}

function normalizeThreadId(value) {
  const text = trimString(value);
  return text ? text.slice(0, MAX_REQUEST_ID_CHARS) : null;
}

function normalizeRequestId(value) {
  const text = trimString(value);
  return text ? text.slice(0, MAX_REQUEST_ID_CHARS) : null;
}

function toIso(millis) {
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function isTerminalStatus(status) {
  return TERMINAL_STATUS_SET.has(status);
}

export { isTerminalStatus };

/** 一个 Job 终态回调事件的稳定投递 id（同一 job 永远得到同一个 id）。 */
function deliveryIdForJob(jobId) {
  return `job_callback:${jobId}`;
}

function normalizePid(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : 0;
}

/** 默认 PID 存活判定：只探测，不发信号、不终止任何进程。 */
function defaultIsPidAlive(pid) {
  const value = normalizePid(pid);
  if (!value) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function normalizeResultAvailability(value) {
  const text = trimString(value);
  return RESULT_AVAILABILITY_SET.has(text) ? text : null;
}

/**
 * 冻结一次提交的执行意图字段：model / taskId 与执行策略。
 * 这些字段同时进入 requestHash 与落盘刷新后的执行快照，避免同 requestId
 * 在不同模型、任务或策略下静默复用旧 Job。
 */
function normalizeExecutionPolicy(input = {}, metadata = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const pickText = (primary, fallback) => trimString(primary) || trimString(fallback);
  return {
    model: pickText(opts.model, meta.model) || null,
    taskId: pickText(opts.taskId, meta.taskId) || null,
    sandboxMode: normalizeToken(pickText(opts.sandboxMode, meta.sandboxMode)) || null,
    approvalPolicy: normalizeToken(pickText(opts.approvalPolicy, meta.approvalPolicy)) || null,
    conversationId: pickText(opts.conversationId, meta.conversationId) || null,
    threadId: normalizeThreadId(pickText(opts.threadId, meta.threadId)) || null,
    budgets: mergeBudgets(opts.budgets),
  };
}

/**
 * 可信因果执行上下文：只从服务端显式传入的 `trustedCausalContext` 读取。
 * 顶层参数或 metadata 中伪造的 `causalHopCount` / `causalChainId` 一律忽略。
 * 缺少 `causalChainId` 或 `causalHopCount` 不是非负整数时，保持 null，使旧事件
 * 只能被动领取、不能主动唤醒。
 */
function normalizeTrustedCausalContext(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const hop = source.causalHopCount;
  return {
    causalChainId: trimString(source.causalChainId) || null,
    causalHopCount: Number.isInteger(hop) && hop >= 0 ? hop : null,
    parentJobId: trimString(source.parentJobId) || null,
    originSessionId: trimString(source.originSessionId) || null,
    originTurnId: trimString(source.originTurnId) || null,
  };
}

/**
 * 收紧后的自动唤醒授权推导：
 *   - 缺少 callerSessionId 一律 false；
 *   - 显式服务端 `autoWakeAllowed: true/false` 保持旧工具调用兼容（优先）；
 *   - 否则只有可信 `dshPeerCallMode === 'async_event'`（可选显式
 *     `autoWakeAuthorized === true`）才允许主动唤醒。
 */
function resolveAutoWakeAllowed(options, callerSessionId) {
  if (callerSessionId === null) return false;
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.autoWakeAllowed === true) return true;
  if (opts.autoWakeAllowed === false) return false;
  if (trimString(opts.dshPeerCallMode) !== 'async_event') return false;
  if (opts.autoWakeAuthorized === false) return false;
  return true;
}

/* ------------------------------------------------------------------ *
 * 目录、原子落盘与 ID 安全
 * ------------------------------------------------------------------ */

/**
 * Job 根目录解析优先级：`overrideDir` > `DSH_BRIDGE_JOBS_DIR` > `~/.dsh/bridge-jobs`。
 * @param {string} [overrideDir]
 */
export function resolveJobsRoot(overrideDir) {
  const candidates = [overrideDir, process.env.DSH_BRIDGE_JOBS_DIR, path.join(os.homedir(), '.dsh', 'bridge-jobs')];
  for (const candidate of candidates) {
    const value = trimString(candidate);
    if (value) return path.resolve(value);
  }
  return path.resolve(path.join(os.homedir(), '.dsh', 'bridge-jobs'));
}

/**
 * 工作区规范键：绝对化、统一正斜杠、去尾分隔符，Windows 下再折叠大小写。
 * 只用于锁键与 requestHash，不改写调用方传入的 `workspaceRoot`。
 */
export function normalizeWorkspaceRoot(workspaceRoot) {
  const raw = trimString(workspaceRoot);
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    const real = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    if (real) resolved = real;
  } catch {
    /* 目录可能尚不存在：保留 path.resolve 结果 */
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  const withCase = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return withCase || '/';
}

/**
 * 校验 jobId 是否可安全用作单层目录名。
 * @returns {string} 规范化后的安全 id
 * @throws {JobRuntimeError} code=INVALID_JOB_ID
 */
export function safeJobId(jobId) {
  const raw = trimString(jobId);
  if (!raw) throw jobError('INVALID_JOB_ID', 'jobId 必须是非空字符串');
  if (raw.length > MAX_JOB_ID_LENGTH) throw jobError('INVALID_JOB_ID', `jobId 超过 ${MAX_JOB_ID_LENGTH} 字符`);
  const unsafe =
    raw === '.' ||
    raw === '..' ||
    raw.startsWith('_') || // `_events.json` 等根级保留名
    raw.startsWith('.') ||
    !SAFE_JOB_ID_RE.test(raw) ||
    /[. ]$/.test(raw) ||
    WINDOWS_RESERVED_NAME_RE.test(raw);
  if (unsafe) throw jobError('INVALID_JOB_ID', `jobId 含有不安全字符：${raw}`, { jobId: raw });
  return raw;
}

/** 非抛出版本的 `safeJobId`。 */
export function isSafeJobId(jobId) {
  try {
    safeJobId(jobId);
    return true;
  } catch {
    return false;
  }
}

let tempFileCounter = 0;

/**
 * 同目录 `.tmp` + `renameSync` 原子替换。
 * 写入失败时清理临时文件后原样抛出，磁盘上不会残留半截文件。
 */
function atomicWriteFileSync(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  tempFileCounter = (tempFileCounter + 1) % 1_000_000;
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid.toString(36)}${tempFileCounter.toString(36)}.tmp`,
  );
  fs.writeFileSync(tempPath, content, 'utf8');
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* 临时文件已不存在 */
    }
    throw error;
  }
}

function atomicWriteJsonSync(filePath, value) {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 锁键、预算、请求哈希
 * ------------------------------------------------------------------ */

function sessionLockKey(provider, normalizedWorkspace, effectiveSessionKey) {
  return `session:${provider}:${normalizedWorkspace}:${effectiveSessionKey}`;
}

function threadLockKey(provider, threadId) {
  return `thread:${provider}:${threadId}`;
}

/** 合并四类预算；显式 0 表示“关闭该计时器”，非法值回落默认。 */
export function mergeBudgets(budgets) {
  const source = budgets && typeof budgets === 'object' ? budgets : {};
  const merged = { ...DEFAULT_JOB_BUDGETS };
  for (const key of Object.keys(DEFAULT_JOB_BUDGETS)) {
    const value = Number(source[key]);
    if (Number.isFinite(value) && value >= 0) merged[key] = value;
  }
  return Object.freeze(merged);
}

/** prompt 规范化：统一换行、去行尾空白，保证语义相同的输入得到同一哈希。 */
function canonicalizePrompt(prompt) {
  return String(prompt ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\s+$/, '');
}

/**
 * 规范 requestHash：provider + action + normalizedWorkspace + prompt + sessionKey
 * + model + taskId + 冻结的执行策略（sandboxMode / approvalPolicy / conversationId /
 * threadId / budgets）的 SHA-256。
 * @param {{provider?: string, action?: string, workspaceRoot?: string, normalizedWorkspace?: string,
 *   prompt?: string, sessionKey?: string, model?: string, taskId?: string, sandboxMode?: string,
 *   approvalPolicy?: string, conversationId?: string, threadId?: string, budgets?: object,
 *   metadata?: object}} input
 */
export function computeRequestHash(input = {}) {
  const provider = normalizeToken(input.provider);
  const action = normalizeToken(input.action);
  const normalizedWorkspace =
    typeof input.normalizedWorkspace === 'string' && input.normalizedWorkspace
      ? input.normalizedWorkspace
      : normalizeWorkspaceRoot(input.workspaceRoot);
  const policy = normalizeExecutionPolicy(input, input.metadata);
  const causal = normalizeTrustedCausalContext(input.trustedCausalContext);
  const payload = JSON.stringify({
    provider,
    action,
    normalizedWorkspace,
    prompt: canonicalizePrompt(input.prompt),
    sessionKey: normalizeSessionKey(input.sessionKey),
    files: Array.isArray(input.files) ? input.files : [],
    addDirs: Array.isArray(input.addDirs) ? input.addDirs : [],
    model: policy.model || '',
    taskId: policy.taskId || '',
    sandboxMode: policy.sandboxMode || '',
    approvalPolicy: policy.approvalPolicy || '',
    conversationId: policy.conversationId || '',
    threadId: policy.threadId || '',
    causalChainId: causal.causalChainId || '',
    causalHopCount: causal.causalHopCount === null ? '' : causal.causalHopCount,
    parentJobId: causal.parentJobId || '',
    originSessionId: causal.originSessionId || '',
    originTurnId: causal.originTurnId || '',
    budgets: {
      submitTimeoutSec: policy.budgets.submitTimeoutSec,
      waitTimeoutSec: policy.budgets.waitTimeoutSec,
      stallTimeoutSec: policy.budgets.stallTimeoutSec,
      executionTimeoutSec: policy.budgets.executionTimeoutSec,
    },
  });
  return sha256(payload);
}

/* ------------------------------------------------------------------ *
 * 序列化与通知摘要
 * ------------------------------------------------------------------ */

function sanitizeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  try {
    const json = JSON.stringify(metadata);
    if (typeof json !== 'string' || json.length > MAX_METADATA_JSON_CHARS) return {};
    return JSON.parse(json);
  } catch {
    return {};
  }
}

/**
 * 句柄是可选的运行期附属信息（如 app-server turn 的 threadId/turnId 或连接池描述）。
 * 只接受可 JSON 序列化的普通对象并限制体积，避免把不可控结构写进 meta.json。
 *
 * @param {unknown} handle
 * @returns {Record<string, any>|null}
 */
function sanitizeHandle(handle) {
  if (!handle || typeof handle !== 'object' || Array.isArray(handle)) return null;
  try {
    const json = JSON.stringify(handle);
    if (typeof json !== 'string' || json.length > MAX_HANDLE_JSON_CHARS) return null;
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 判断一次 `registerPid(pid, options)` 是否登记的是共享持久连接池
 * （app-server）PID，而不是本任务独占的一次性子进程。
 *
 * @param {unknown} options
 * @returns {boolean}
 */
function isSharedPidRegistration(options) {
  if (options === true) return true;
  if (typeof options === 'string') {
    const kind = options.trim().toLowerCase();
    return kind === 'shared' || kind === 'pool' || kind === 'app-server' || kind === 'app_server' || kind === 'persistent';
  }
  if (!options || typeof options !== 'object') return false;
  const record = /** @type {Record<string, any>} */ (options);
  if (record.shared === true || record.persistent === true || record.pool === true) return true;
  const kind = typeof record.kind === 'string' ? record.kind.trim().toLowerCase() : '';
  return kind === 'shared' || kind === 'pool' || kind === 'app-server' || kind === 'app_server' || kind === 'persistent';
}

/** 结构化元数据（`meta.json` 的全部字段）。 */
function serializeMeta(record) {
  return {
    version: META_VERSION,
    jobId: record.jobId,
    provider: record.provider,
    action: record.action,
    workspaceRoot: record.workspaceRoot,
    normalizedWorkspace: record.normalizedWorkspace,
    sessionKey: record.sessionKey ?? null,
    effectiveSessionKey: record.effectiveSessionKey ?? null,
    threadId: record.threadId ?? null,
    requestId: record.requestId ?? null,
    requestHash: record.requestHash ?? null,
    model: record.model ?? null,
    taskId: record.taskId ?? null,
    sandboxMode: record.sandboxMode ?? null,
    approvalPolicy: record.approvalPolicy ?? null,
    conversationId: record.conversationId ?? null,
    executionPolicy:
      record.executionPolicy && typeof record.executionPolicy === 'object' ? { ...record.executionPolicy } : null,
    callerSessionId: record.callerSessionId ?? null,
    autoWakeAllowed: record.autoWakeAllowed === true,
    causalChainId: record.causalChainId ?? null,
    causalHopCount: Number.isInteger(record.causalHopCount) && record.causalHopCount >= 0 ? record.causalHopCount : null,
    parentJobId: record.parentJobId ?? null,
    originSessionId: record.originSessionId ?? null,
    originTurnId: record.originTurnId ?? null,
    prompt: typeof record.prompt === 'string' ? record.prompt : '',
    promptSha256: sha256(record.prompt),
    metadata: record.metadata ?? {},
    budgets: { ...(record.budgets ?? DEFAULT_JOB_BUDGETS) },
    status: record.status,
    executionStatus: record.executionStatus ?? null,
    resultAvailability: normalizeResultAvailability(record.resultAvailability) || 'missing',
    recoveryRequired: record.recoveryRequired === true,
    autoResumeBlocked: record.autoResumeBlocked === true,
    eventPersisted: record.eventPersisted === true,
    hostAccepted: record.hostAccepted === true,
    userRead: record.userRead === true,
    deliveredAt: record.deliveredAt ?? null,
    deliveredAtMs: Number.isFinite(record.deliveredAtMs) ? record.deliveredAtMs : null,
    deliveryId: record.deliveryId ?? (record.jobId ? deliveryIdForJob(record.jobId) : null),
    eventId: record.eventId ?? null,
    eventSeq: Number.isInteger(record.eventSeq) ? record.eventSeq : null,
    statusHistory: Array.isArray(record.statusHistory) ? record.statusHistory.map((entry) => ({ ...entry })) : [],
    createdAt: record.createdAt ?? null,
    createdAtIso: toIso(record.createdAt),
    updatedAt: record.updatedAt ?? null,
    updatedAtIso: toIso(record.updatedAt),
    startedAt: record.startedAt ?? null,
    startedAtIso: toIso(record.startedAt),
    finishedAt: record.finishedAt ?? null,
    finishedAtIso: toIso(record.finishedAt),
    durationMs: record.durationMs ?? null,
    bootId: record.bootId ?? null,
    pid: normalizePid(record.pid) || null,
    heartbeatAt: Number.isFinite(record.heartbeatAt) ? record.heartbeatAt : null,
    pids: Array.isArray(record.pids) ? [...record.pids] : [],
    sharedPids: Array.isArray(record.sharedPids) ? [...record.sharedPids] : [],
    sharedHandles: Array.isArray(record.sharedHandles) ? record.sharedHandles.map((handle) => ({ ...handle })) : [],
    handle: record.handle && typeof record.handle === 'object' ? { ...record.handle } : null,
    progress: record.progress ?? null,
    dir: record.dir ?? null,
    taskPath: record.taskPath ?? null,
    resultPath: record.resultPath ?? null,
    metaPath: record.metaPath ?? null,
    resultBytes: record.resultBytes ?? null,
    error: record.error ? { ...record.error } : null,
    cancelReason: record.cancelReason ?? null,
    notification: record.notification ?? null,
    barrierWarnings:
      Array.isArray(record.barrierWarnings) && record.barrierWarnings.length > 0
        ? record.barrierWarnings.map((warning) => ({ ...warning }))
        : null,
  };
}

function snapshotFromRecord(record, options = {}) {
  const snapshot = serializeMeta(record);
  if (options.includePrompt === false) {
    snapshot.promptPreview = typeof snapshot.prompt === 'string' ? snapshot.prompt.slice(0, MAX_PROMPT_PREVIEW_CHARS) : '';
    delete snapshot.prompt;
  }
  snapshot.settled = Boolean(record.settled);
  return snapshot;
}

function snapshotFromMeta(meta, options = {}) {
  if (!meta || typeof meta !== 'object') return null;
  const snapshot = { ...meta };
  if (options.includePrompt === false) {
    snapshot.promptPreview = typeof meta.prompt === 'string' ? meta.prompt.slice(0, MAX_PROMPT_PREVIEW_CHARS) : '';
    delete snapshot.prompt;
  }
  snapshot.settled = isTerminalStatus(meta.status);
  return snapshot;
}

/**
 * 对外视图选项。
 *
 * 默认**不**回传完整 `prompt`：快照里只保留 `promptPreview`（前 200 字）与
 * `promptSha256`，避免 `submitJob` / `getJob` / `waitJob` 的回包把同一段
 * prompt 在顶层和 `job` 内各复制一份。只有调用方显式传 `includePrompt: true`
 * 时才附带原文；落盘的 `meta.json` / `task.md` 始终不受影响。
 *
 * @param {object} [options]
 * @returns {{includePrompt: boolean}}
 */
function resolvePromptView(options = {}) {
  return { includePrompt: Boolean(options && options.includePrompt === true) };
}

/**
 * 紧凑通知摘要：`[Codex 完成] cxj_001 | 12.3s | <resultPath>`。
 * @param {object} job Job 快照（也接受 `{ job }` 包装）
 */
export function formatJobNotification(job) {
  const record = job && typeof job === 'object' && job.job && typeof job.job === 'object' ? job.job : job;
  if (!record || typeof record !== 'object') return '[Job 未知] unknown | n/a';
  const provider = String(record.provider ?? '').toLowerCase();
  const providerLabel = PROVIDER_LABELS[provider] ?? (record.provider ? String(record.provider) : 'Job');
  const status = String(record.status ?? '');
  const statusLabel = STATUS_LABELS[status] ?? (status || '未知');
  const jobId = record.jobId ?? 'unknown';
  const durationMs = Number.isFinite(record.durationMs)
    ? record.durationMs
    : Number.isFinite(record.finishedAt) && Number.isFinite(record.startedAt)
      ? record.finishedAt - record.startedAt
      : null;
  const durationText = Number.isFinite(durationMs) ? `${(Math.max(0, durationMs) / 1000).toFixed(1)}s` : 'n/a';
  const resultPath = record.resultPath || path.join(String(record.dir ?? ''), JOB_FILE_NAMES.result);
  let text = `[${providerLabel} ${statusLabel}] ${jobId} | ${durationText} | ${resultPath}`;
  const errorMessage = record.error && typeof record.error.message === 'string' ? record.error.message : '';
  if (errorMessage && status !== 'completed') {
    text += ` | ${errorMessage.replace(/\s+/g, ' ').slice(0, MAX_NOTIFICATION_ERROR_CHARS)}`;
  }
  return text;
}

/* ------------------------------------------------------------------ *
 * 结果正文与错误归一化
 * ------------------------------------------------------------------ */

function extractResultText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.output === 'string') return value.output;
    if (typeof value.message === 'string' && value.ok === false) return value.message;
    try {
      const json = JSON.stringify(value, null, 2);
      return typeof json === 'string' ? json : String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function buildResultText(outcome) {
  if (outcome.status === 'completed') return extractResultText(outcome.result);
  const code = outcome.error && outcome.error.code ? ` (${outcome.error.code})` : '';
  const message = String((outcome.error && outcome.error.message) ?? outcome.reason ?? '').trim();
  return `# Job ${outcome.status}${code}\n\n${message}\n`;
}

function normalizeError(error) {
  if (error && typeof error === 'object') {
    const code =
      typeof error.code === 'string' && error.code
        ? error.code
        : error.name === 'AbortError'
          ? 'ABORTED'
          : 'RUN_FAILED';
    return {
      code,
      message: typeof error.message === 'string' && error.message ? error.message : String(error),
      name: typeof error.name === 'string' ? error.name : 'Error',
    };
  }
  return { code: 'RUN_FAILED', message: String(error), name: 'Error' };
}

/** `run` 的返回值 → 终态 outcome；驱动式 `{ok:false}` 视作失败。 */
function outcomeFromResult(value) {
  if (value && typeof value === 'object' && value.ok === false) {
    return {
      status: 'failed',
      result: value,
      error: {
        code: typeof value.code === 'string' && value.code ? value.code : 'RUN_FAILED',
        message:
          typeof value.message === 'string'
            ? value.message
            : typeof value.text === 'string'
              ? value.text
              : 'run 返回 ok:false',
        name: 'RunResult',
      },
    };
  }
  return { status: 'completed', result: value };
}

/** 数组 + 非枚举附加字段：`Array.isArray()` 与 `res.events` / `res.jobs` 两种读法都成立。 */
function arrayResult(items, extra = {}) {
  const list = Array.isArray(items) ? items : [];
  Object.defineProperty(list, 'ok', { value: true, enumerable: false, configurable: true });
  Object.defineProperty(list, 'count', { value: list.length, enumerable: false, configurable: true });
  for (const [key, value] of Object.entries(extra)) {
    Object.defineProperty(list, key, {
      get: () => (Array.isArray(value) ? value.slice() : value),
      enumerable: false,
      configurable: true,
    });
  }
  return list;
}

function terminalWaitResult(status, snapshot) {
  const result = {
    ok: true,
    waitStatus: status === 'completed' ? 'completed' : status,
    taskStatus: status,
    job: snapshot,
  };
  if (snapshot && typeof snapshot === 'object') Object.assign(result, snapshot);
  return result;
}

function describeSignalReason(signal) {
  if (!signal || !('reason' in signal)) return null;
  const reason = signal.reason;
  if (typeof reason === 'string') return reason;
  if (reason && typeof reason.message === 'string') return reason.message;
  return null;
}

/* ------------------------------------------------------------------ *
 * 默认 PID 终止实现（仅在取消真实外部 PID 时使用）
 * ------------------------------------------------------------------ */

/**
 * 默认 killPid 实现：Windows 用 `taskkill /PID <pid> /T /F` 收整棵树，
 * POSIX 先 `process.kill(-pid, 'SIGTERM')` 打进程组，失败再杀单进程。
 * 只应传入本流程通过 `ctx.registerPid()` 登记过的 PID。
 */
export function defaultKillPid(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) throw jobError('INVALID_PID', `非法 pid：${pid}`);
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(value), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (result.error) throw result.error;
    return { ok: result.status === 0, pid: value, method: 'taskkill' };
  }
  try {
    process.kill(-value, 'SIGTERM');
    return { ok: true, pid: value, method: 'SIGTERM_PROCESS_GROUP' };
  } catch {
    process.kill(value, 'SIGTERM');
    return { ok: true, pid: value, method: 'SIGTERM' };
  }
}

/* ------------------------------------------------------------------ *
 * JobRuntime
 * ------------------------------------------------------------------ */

/**
 * 一个 JobRuntime 实例管理一个 `<jobsRoot>`：
 *  - 内存态（`jobs`）与磁盘态（`<jobsRoot>/<jobId>/meta.json`）互为回退；
 *  - 锁表 `sessionLocks` / `threadLocks` 的值是占用该锁的 jobId；
 *  - `waiters` 是事件驱动的等待者集合（无轮询）。
 */
export class JobRuntime {
  constructor(options = {}) {
    this.jobsRoot = resolveJobsRoot(options.jobsRoot);
    this.bootId = trimString(options.bootId) || crypto.randomUUID();
    this.pid = normalizePid(options.pid) || process.pid;
    this.isPidAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : defaultIsPidAlive;
    this.killPid = typeof options.killPid === 'function' ? options.killPid : defaultKillPid;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.logger = options.logger && typeof options.logger === 'object' ? options.logger : null;
    this.heartbeatAt = this.now();

    // D-1: 投递账本与 BridgeStore / DshHostAdapter 共享同一租约真源。
    this.callbackDelivery =
      options.callbackDelivery && typeof options.callbackDelivery.claimForContext === 'function'
        ? options.callbackDelivery
        : new CallbackDeliveryLedger({
            jobsRoot: this.jobsRoot,
            jobRuntime: this,
            now: this.now,
            leaseOwner: options.callbackLeaseOwner,
          });
    if (this.callbackDelivery && typeof this.callbackDelivery === 'object' && !this.callbackDelivery.jobRuntime) {
      try {
        this.callbackDelivery.jobRuntime = this;
      } catch {
        /* 冻结的注入账本保持只读；调用方需自行确保 jobRuntime 联动 */
      }
    }

    this.jobs = new Map(); // jobId -> record
    this.activeJobs = new Set(); // 非终态 jobId
    this.sessionLocks = new Map(); // session lock key -> jobId
    this.threadLocks = new Map(); // thread lock key -> jobId
    this.requestIndex = new Map(); // requestId -> jobId
    this.waiters = new Map(); // jobId -> Set<waiter>
    this.sequence = 0;

    this.events = [];
    this.lastEventSeq = 0;
    this.eventsLoaded = false;
    this.requestIndexScanned = false;

    for (const method of [
      'submitJob',
      'getJob',
      'getActiveJob',
      'setJobHandle',
      'listJobs',
      'waitJob',
      'cancelJob',
      'bindThreadId',
      'touchActivity',
      'heartbeatJob',
      'reconcileOrphanedJobs',
      'reconcileTerminalEvents',
      'ensureTerminalEvent',
      'ackEvent',
      'markEventDelivered',
      'getPendingEvents',
      'shutdownAll',
    ]) {
      this[method] = this[method].bind(this);
    }
  }

  /* ---------------- 提交 ---------------- */

  /**
   * 提交一个 Job。同步返回（`run` 在后台推进），返回值总是带 `ok` 的结构化结果。
   *
   * @param {object} options
   * @param {string} options.provider codex | agy | 任意自定义来源
   * @param {string} options.action 动作名（exec / consult / review …）
   * @param {string} options.workspaceRoot 工作区根
   * @param {string} [options.sessionKey] 逻辑会话键（非空才加会话锁）
   * @param {string} [options.threadId] 物理线程/会话 id（非空才加线程锁）
   * @param {string} [options.requestId] 幂等键
   * @param {string} options.prompt 原始任务文本（落 `task.md`）
   * @param {object} [options.metadata] 任意结构化元数据
   * @param {object} [options.budgets] 覆盖四类预算
   * @param {(ctx: object) => any} options.run 真正干活：`{ jobId, signal, registerPid, bindThreadId, touchActivity, setStatus }`
   */
  submitJob(options = {}) {
    const provider = normalizeToken(options.provider);
    if (!provider) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'provider 必须是非空字符串' };
    const action = normalizeToken(options.action);
    if (!action) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'action 必须是非空字符串' };
    const workspaceRoot = trimString(options.workspaceRoot);
    if (!workspaceRoot) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'workspaceRoot 必须是非空字符串' };
    if (typeof options.prompt !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', detail: 'prompt 必须是字符串' };
    }
    if (typeof options.run !== 'function') {
      return { ok: false, code: 'INVALID_ARGUMENT', detail: 'run 必须是函数' };
    }

    const prompt = options.prompt;
    const view = resolvePromptView(options);
    const normalizedWorkspace = normalizeWorkspaceRoot(workspaceRoot);
    const sessionKey = normalizeSessionKey(options.sessionKey);
    const effectiveSessionKey = sessionKey; // 逻辑会话锁只在 sessionKey 非空时生效
    const threadId = normalizeThreadId(options.threadId);
    const requestId = normalizeRequestId(options.requestId);
    const budgets = mergeBudgets(options.budgets);
    const metadata = sanitizeMetadata(options.metadata);
    const executionPolicy = normalizeExecutionPolicy(options, metadata);
    const callerSessionId = trimString(options.callerSessionId) || trimString(metadata.callerSessionId) || null;
    const autoWakeAllowed = resolveAutoWakeAllowed(options, callerSessionId);
    const trustedCausalContext = normalizeTrustedCausalContext(options.trustedCausalContext);
    const requestHash = computeRequestHash({
      provider,
      action,
      normalizedWorkspace,
      prompt,
      sessionKey,
      files: options.files,
      addDirs: options.addDirs,
      model: executionPolicy.model || undefined,
      taskId: executionPolicy.taskId || undefined,
      sandboxMode: executionPolicy.sandboxMode || undefined,
      approvalPolicy: executionPolicy.approvalPolicy || undefined,
      conversationId: executionPolicy.conversationId || undefined,
      threadId: executionPolicy.threadId || undefined,
      trustedCausalContext: options.trustedCausalContext,
      budgets,
    });

    // 1) 请求幂等层
    if (requestId) {
      const existing = this.#lookupRequest(requestId);
      if (existing) {
        // Check ownership before returning either the job or its id. This also
        // covers persisted requests without changing their existing hashes.
        const job = existing.snapshot(view);
        const priorCaller = trimString(job.callerSessionId) || trimString(job.metadata?.callerSessionId) || null;
        if (priorCaller !== callerSessionId ||
            trimString(job.metadata?.clientId).toLowerCase() !== trimString(metadata.clientId).toLowerCase()) {
          return { ok: false, code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409, requestId,
            detail: '该 requestId 已由其他调用方使用，请换用新的 requestId' };
        }
        if (existing.requestHash === requestHash) {
          return { ok: true, reused: true, job, ...job };
        }
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          httpStatus: 409,
          existingJobId: existing.jobId,
          requestId,
          detail: '同一 requestId 已存在不同执行意图（model/taskId/策略/prompt 等不一致）',
        };
      }
    }

    // 2) 逻辑会话锁
    if (effectiveSessionKey) {
      const lockKey = sessionLockKey(provider, normalizedWorkspace, effectiveSessionKey);
      const busyJobId = this.sessionLocks.get(lockKey);
      if (busyJobId) {
        return {
          ok: false,
          code: 'SESSION_BUSY',
          busyJobId,
          sessionKey: effectiveSessionKey,
          detail: '同一逻辑会话已有非终态 Job 占用',
        };
      }
    }

    // 3) 物理线程锁
    if (threadId) {
      const busyJobId = this.threadLocks.get(threadLockKey(provider, threadId));
      if (busyJobId) {
        return {
          ok: false,
          code: 'THREAD_BUSY',
          busyJobId,
          threadId,
          detail: '同一物理线程已被其它非终态 Job 占用',
        };
      }
    }

    let jobId;
    try {
      jobId = this.#nextJobId(provider);
    } catch (error) {
      return { ok: false, code: 'SUBMIT_FAILED', detail: String(error && error.message), cause: error && error.code };
    }

    const now = this.now();
    const directory = path.join(this.jobsRoot, jobId);
    const controller = new AbortController();
    const record = {
      jobId,
      provider,
      action,
      workspaceRoot,
      normalizedWorkspace,
      sessionKey,
      effectiveSessionKey,
      threadId,
      requestId,
      requestHash,
      model: executionPolicy.model,
      taskId: executionPolicy.taskId,
      sandboxMode: executionPolicy.sandboxMode,
      approvalPolicy: executionPolicy.approvalPolicy,
      conversationId: executionPolicy.conversationId,
      executionPolicy,
      callerSessionId,
      autoWakeAllowed,
      causalChainId: trustedCausalContext.causalChainId,
      causalHopCount: trustedCausalContext.causalHopCount,
      parentJobId: trustedCausalContext.parentJobId,
      originSessionId: trustedCausalContext.originSessionId,
      originTurnId: trustedCausalContext.originTurnId,
      prompt,
      metadata,
      budgets,
      status: 'queued',
      executionStatus: null,
      resultAvailability: 'missing',
      recoveryRequired: false,
      autoResumeBlocked: false,
      eventPersisted: false,
      hostAccepted: false,
      userRead: false,
      deliveredAt: null,
      deliveredAtMs: null,
      deliveryId: deliveryIdForJob(jobId),
      eventId: null,
      eventSeq: null,
      statusHistory: [{ status: 'queued', at: toIso(now), atMs: now }],
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      bootId: this.bootId,
      pid: this.pid,
      heartbeatAt: now,
      pids: [],
      sharedPids: [],
      sharedHandles: [],
      handle: null,
      progress: null,
      dir: directory,
      taskPath: path.join(directory, JOB_FILE_NAMES.task),
      resultPath: null,
      metaPath: path.join(directory, JOB_FILE_NAMES.meta),
      resultBytes: null,
      error: null,
      cancelReason: null,
      notification: null,
      barrierWarnings: null,
      settled: false,
      controller,
      run: options.run,
      waiters: new Set(),
      timers: Object.create(null),
    };

    try {
      fs.mkdirSync(directory, { recursive: true });
      atomicWriteFileSync(record.taskPath, prompt); // 原始 prompt，逐字节保留
      atomicWriteJsonSync(record.metaPath, serializeMeta(record));
    } catch (error) {
      this.#cleanupDirectory(directory);
      return { ok: false, code: 'SUBMIT_FAILED', detail: String(error && error.message), cause: error && error.code };
    }

    this.jobs.set(jobId, record);
    this.activeJobs.add(jobId);
    if (requestId) this.requestIndex.set(requestId, jobId);
    if (effectiveSessionKey) {
      this.sessionLocks.set(sessionLockKey(provider, normalizedWorkspace, effectiveSessionKey), jobId);
    }
    if (threadId) this.threadLocks.set(threadLockKey(provider, threadId), jobId);

    this.#startRun(record);

    const job = snapshotFromRecord(record, view);
    return { ok: true, reused: false, job, ...job };
  }

  #startRun(record) {
    const now = this.now();
    record.startedAt = now;
    record.updatedAt = now;
    this.#beginSubmitTimer(record);
    this.#setStatusInternal(record, 'starting', { note: 'run_invoked' });

    const ctx = this.#createContext(record);
    let returned;
    try {
      returned = record.run(ctx);
    } catch (error) {
      this.#finalize(record, { status: 'failed', error: normalizeError(error) });
      return;
    }
    if (!record.settled && record.status === 'starting') {
      this.#setStatusInternal(record, 'running', { note: 'run_started' });
    }
    this.#startExecutionTimer(record);
    this.#armStallTimer(record);

    Promise.resolve(returned).then(
      (value) => {
        if (record.settled) return;
        this.#finalize(record, outcomeFromResult(value));
      },
      (error) => {
        if (record.settled) return;
        this.#finalize(record, { status: 'failed', error: normalizeError(error) });
      },
    );
  }

  #createContext(record) {
    return {
      jobId: record.jobId,
      provider: record.provider,
      action: record.action,
      workspaceRoot: record.workspaceRoot,
      signal: record.controller.signal,
      // 一次性子进程 PID：取消单任务时由 killPid 终止。
      registerPid: (pid, options) => this.#registerPid(record, pid, options),
      // 共享持久连接池（app-server）PID/句柄：只记录与去重，单任务取消绝不强杀。
      registerSharedPid: (pid, handle) => this.#registerPid(record, pid, { shared: true, ...(handle !== undefined ? { handle } : {}) }),
      registerPoolPid: (pid, handle) => this.#registerPid(record, pid, { shared: true, ...(handle !== undefined ? { handle } : {}) }),
      registerSharedHandle: (handle) => this.#registerSharedHandle(record, handle),
      registerPoolHandle: (handle) => this.#registerSharedHandle(record, handle),
      registerSharedPoolHandle: (handle) => this.#registerSharedHandle(record, handle),
      // 当前活跃 turn 的 steer 句柄（threadId / turnId 等）。
      registerHandle: (handle) => this.#registerHandle(record, handle),
      setHandle: (handle) => this.#registerHandle(record, handle),
      bindThreadId: (threadId) => this.#bindThread(record, threadId),
      touchActivity: (progressText) => this.#touchActivity(record, progressText),
      heartbeat: () => this.#heartbeatJob(record),
      setStatus: (status) => this.#setStatusFromCallback(record, status),
    };
  }

  #nextJobId(provider) {
    const prefix = provider === 'codex' ? 'cxj' : provider === 'agy' ? 'agj' : 'job';
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const sequence = this.sequence + 1;
      const stamp = Math.max(0, Math.floor(this.now())).toString(36);
      const nonce = crypto.randomBytes(2).toString('hex');
      const candidate = `${prefix}_${stamp}_${String(sequence).padStart(4, '0')}${nonce}`;
      if (!isSafeJobId(candidate)) continue;
      if (fs.existsSync(path.join(this.jobsRoot, candidate))) continue;
      this.sequence = sequence;
      return candidate;
    }
    throw jobError('JOB_ID_EXHAUSTED', '无法生成不冲突的 jobId');
  }

  #cleanupDirectory(directory) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响提交失败的结果 */
    }
  }

  /* ---------------- 查询 ---------------- */

  /** 优先读内存，内存无则回退 `<jobsRoot>/<jobId>/meta.json`（支持跨重启查询）。 */
  getJob(jobId, options = {}) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const view = resolvePromptView(options);
    const record = this.jobs.get(id);
    if (record) {
      const job = snapshotFromRecord(record, view);
      return { ok: true, job, ...job };
    }
    const meta = this.#readMeta(id);
    if (!meta) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
    const job = snapshotFromMeta(meta, view);
    return { ok: true, job, ...job };
  }

  /**
   * 查询活跃 Job 的归属与句柄，供 steer 路由在调用驱动前校验：
   *  - 只认内存中的非终态任务（活跃表），已结束/不存在一律 `NO_ACTIVE_TURN`；
   *  - `clientId` 来自 `metadata.clientId`（peer 异步提交时记录）；
   *  - `handle` 融合了运行期登记的 steer 句柄（threadId / turnId）与任务句柄。
   *
   * @param {string} jobId
   * @returns {Record<string, any>}
   */
  getActiveJob(jobId) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const record = this.jobs.get(id);
    if (!record) return { ok: false, code: 'NO_ACTIVE_TURN', jobId: id };
    if (record.settled || isTerminalStatus(record.status)) {
      return { ok: false, code: 'NO_ACTIVE_TURN', jobId: id, status: record.status };
    }
    const metadata =
      record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
        ? record.metadata
        : {};
    const ownerClientId =
      typeof metadata.clientId === 'string' && metadata.clientId.trim() !== '' ? metadata.clientId.trim() : null;
    const handle = record.handle && typeof record.handle === 'object' ? { ...record.handle } : {};
    if (handle.jobId === undefined) handle.jobId = record.jobId;
    if (handle.threadId === undefined && record.threadId) handle.threadId = record.threadId;
    return {
      ok: true,
      jobId: record.jobId,
      provider: record.provider,
      action: record.action,
      status: record.status,
      clientId: ownerClientId,
      ownerClientId,
      owner: ownerClientId,
      source: typeof metadata.source === 'string' ? metadata.source : null,
      metadata: { ...metadata },
      threadId: record.threadId ?? null,
      handle,
      pids: [...record.pids],
      sharedPids: [...record.sharedPids],
      sharedHandles: record.sharedHandles.map((entry) => ({ ...entry })),
      createdAt: record.createdAt ?? null,
      updatedAt: record.updatedAt ?? null,
      job: snapshotFromRecord(record, { includePrompt: false }),
    };
  }

  /**
   * 为活跃 Job 登记/更新 steer 句柄（threadId、turnId 等）。只对非终态任务生效。
   *
   * @param {string} jobId
   * @param {object} handle
   * @returns {Record<string, any>}
   */
  setJobHandle(jobId, handle) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const record = this.jobs.get(id);
    if (!record) return { ok: false, code: 'NO_ACTIVE_TURN', jobId: id };
    if (record.settled || isTerminalStatus(record.status)) {
      return { ok: false, code: 'NO_ACTIVE_TURN', jobId: id, status: record.status };
    }
    return this.#registerHandle(record, handle);
  }

  /**
   * 列出 Job（内存与磁盘合并，内存态覆盖磁盘态）。
   * `status` 额外支持 `active` / `terminal` 两个聚合过滤。
   */
  listJobs(filter = {}) {
    const provider = normalizeToken(filter.provider);
    const status = normalizeToken(filter.status);
    const workspace = trimString(filter.workspaceRoot) ? normalizeWorkspaceRoot(filter.workspaceRoot) : '';

    const byId = new Map();
    for (const meta of this.#scanMeta()) {
      const snapshot = snapshotFromMeta(meta, { includePrompt: false });
      if (snapshot) byId.set(snapshot.jobId, snapshot);
    }
    for (const record of this.jobs.values()) {
      byId.set(record.jobId, snapshotFromRecord(record, { includePrompt: false }));
    }

    const jobs = [...byId.values()]
      .filter((job) => (provider ? String(job.provider ?? '').toLowerCase() === provider : true))
      .filter((job) => {
        if (!status) return true;
        if (status === 'active') return ACTIVE_STATUS_SET.has(job.status);
        if (status === 'terminal') return isTerminalStatus(job.status);
        return job.status === status;
      })
      .filter((job) => {
        if (!workspace) return true;
        const candidate =
          typeof job.normalizedWorkspace === 'string' && job.normalizedWorkspace
            ? job.normalizedWorkspace
            : normalizeWorkspaceRoot(job.workspaceRoot);
        return candidate === workspace;
      })
      .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));

    return arrayResult(jobs, { jobs });
  }

  /**
   * 事件驱动等待：无轮询。终态立即返回；超时返回
   * `{ ok: true, waitStatus: 'timeout', taskStatus, job }`，**绝不取消 Job**。
   */
  waitJob(jobId, options = {}) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return Promise.resolve({ ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null });

    const view = resolvePromptView(options);
    const live = this.jobs.get(id);
    if (live && (live.settled || isTerminalStatus(live.status))) {
      return Promise.resolve(terminalWaitResult(live.status, snapshotFromRecord(live, view)));
    }

    let diskMeta = null;
    if (!live) {
      diskMeta = this.#readMeta(id);
      if (!diskMeta) return Promise.resolve({ ok: false, code: 'JOB_NOT_FOUND', jobId: id });
      const snapshot = snapshotFromMeta(diskMeta, view);
      if (snapshot && isTerminalStatus(snapshot.status)) {
        return Promise.resolve(terminalWaitResult(snapshot.status, snapshot));
      }
    }

    const budgetSec = live
      ? live.budgets.waitTimeoutSec
      : mergeBudgets(diskMeta && diskMeta.budgets).waitTimeoutSec;
    const requestedTimeout =
      Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
        ? Math.floor(options.timeoutMs)
        : Math.floor((Number.isFinite(budgetSec) ? budgetSec : DEFAULT_JOB_BUDGETS.waitTimeoutSec) * 1000);

    const currentSnapshot = () => {
      const record = this.jobs.get(id);
      if (record) return snapshotFromRecord(record, view);
      const meta = this.#readMeta(id);
      return meta ? snapshotFromMeta(meta, view) : null;
    };
    const currentStatus = () => {
      const record = this.jobs.get(id);
      if (record) return record.status;
      const meta = this.#readMeta(id);
      return meta ? (meta.status ?? null) : null;
    };

    return new Promise((resolve) => {
      const waiter = { finish: null, timer: null, signal: null, onAbort: null, view };
      let finished = false;
      const finish = (result) => {
        if (finished) return;
        finished = true;
        if (waiter.timer) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.signal && waiter.onAbort) {
          try {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
          } catch {
            /* 已移除 */
          }
        }
        const pending = this.waiters.get(id);
        if (pending) {
          pending.delete(waiter);
          if (pending.size === 0) this.waiters.delete(id);
        }
        resolve(result);
      };
      waiter.finish = finish;

      if (!this.waiters.has(id)) this.waiters.set(id, new Set());
      this.waiters.get(id).add(waiter);

      if (Number.isFinite(requestedTimeout)) {
        waiter.timer = setTimeout(() => {
          finish({ ok: true, waitStatus: 'timeout', taskStatus: currentStatus(), job: currentSnapshot() });
        }, Math.max(0, requestedTimeout));
        // 保持 ref：避免 Node 20 在无其他活跃句柄时把 await waitJob 判为事件循环已排空；finish() 会 clearTimeout。
      }

      const signal = options.signal;
      if (signal) {
        if (signal.aborted) {
          finish({
            ok: false,
            code: 'WAIT_ABORTED',
            taskStatus: currentStatus(),
            job: currentSnapshot(),
            reason: describeSignalReason(signal),
          });
          return;
        }
        waiter.signal = signal;
        waiter.onAbort = () =>
          finish({
            ok: false,
            code: 'WAIT_ABORTED',
            taskStatus: currentStatus(),
            job: currentSnapshot(),
            reason: describeSignalReason(signal),
          });
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
    });
  }

  /* ---------------- 取消 / 绑定 / 活动 ---------------- */

  /**
   * 取消 Job：`abort(reason)` → 已登记 PID 交给注入的 `killPid` →
   * 原子落盘 `cancelled` 并释放锁。已终态时幂等返回 `alreadyTerminal: true`。
   */
  cancelJob(jobId, options = {}) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };

    const record = this.jobs.get(id);
    if (!record) {
      const meta = this.#readMeta(id);
      if (!meta) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
      const snapshot = snapshotFromMeta(meta);
      if (!snapshot) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
      if (isTerminalStatus(snapshot.status)) {
        return { ok: true, alreadyTerminal: true, job: snapshot, ...snapshot };
      }
      return this.#cancelDetachedJob(id, meta, options);
    }

    if (record.settled || isTerminalStatus(record.status)) {
      const snapshot = snapshotFromRecord(record);
      return { ok: true, alreadyTerminal: true, job: snapshot, ...snapshot };
    }

    const reason = trimString(options.reason) || 'cancelled';
    record.cancelReason = reason;
    this.#stopExecution(record, reason);
    this.#finalize(record, { status: 'cancelled', reason, error: { code: 'CANCELLED', message: reason, name: 'Cancelled' } });

    const job = snapshotFromRecord(record);
    return { ok: true, alreadyTerminal: false, job, ...job };
  }

  #cancelDetachedJob(jobId, meta, options) {
    const reason = trimString(options.reason) || 'cancelled';
    const record = this.#rehydrateRecord(meta);
    record.cancelReason = reason;
    // 跨进程/跨重启遗留的 PID 不属于本流程持有，安全红线要求不按 PID 批量杀进程：
    // 这里只把磁盘状态收口为 cancelled。
    this.#finalize(record, {
      status: 'cancelled',
      reason,
      error: { code: 'CANCELLED', message: reason, name: 'Cancelled' },
    });
    this.jobs.set(jobId, record);
    const job = snapshotFromRecord(record);
    return { ok: true, alreadyTerminal: false, detached: true, job, ...job };
  }

  /** 运行中绑定物理线程；被其它活跃 Job 占用返回 `THREAD_BUSY`。 */
  bindThreadId(jobId, threadId) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const record = this.jobs.get(id);
    if (!record) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
    return this.#bindThread(record, threadId);
  }

  #bindThread(record, threadId) {
    if (record.settled || record.controller.signal.aborted || isTerminalStatus(record.status)) {
      return { ok: false, code: 'JOB_TERMINAL', jobId: record.jobId, status: record.status };
    }
    const tid = normalizeThreadId(threadId);
    if (!tid) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'threadId 必须是非空字符串' };
    if (record.threadId === tid) return { ok: true, jobId: record.jobId, threadId: tid };
    const key = threadLockKey(record.provider, tid);
    const busyJobId = this.threadLocks.get(key);
    if (busyJobId && busyJobId !== record.jobId) {
      return { ok: false, code: 'THREAD_BUSY', busyJobId, threadId: tid, detail: '同一物理线程已被其它非终态 Job 占用' };
    }
    if (record.threadId) {
      const previousKey = threadLockKey(record.provider, record.threadId);
      if (this.threadLocks.get(previousKey) === record.jobId) this.threadLocks.delete(previousKey);
    }
    record.threadId = tid;
    this.threadLocks.set(key, record.jobId);
    record.updatedAt = this.now();
    this.#persistMetaLight(record);
    return { ok: true, jobId: record.jobId, threadId: tid };
  }

  /** 刷新 Job 的持有者心跳并落盘（供长任务租约观测）。 */
  heartbeatJob(jobId) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const record = this.jobs.get(id);
    if (!record) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
    return this.#heartbeatJob(record);
  }

  /** 记录一次活动（也可带进度文本），同时重置失速计时器。 */
  touchActivity(jobId, progressText) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const record = this.jobs.get(id);
    if (!record) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
    return this.#touchActivity(record, progressText);
  }

  #heartbeatJob(record) {
    if (!record || record.settled) return { ok: false, code: 'JOB_TERMINAL', jobId: record?.jobId ?? null };
    const now = this.now();
    record.heartbeatAt = now;
    record.updatedAt = now;
    this.heartbeatAt = now;
    this.#persistMetaLight(record);
    return { ok: true, jobId: record.jobId, heartbeatAt: now };
  }

  #touchActivity(record, progressText) {
    if (record.settled) return { ok: false, code: 'JOB_TERMINAL', jobId: record.jobId };
    const now = this.now();
    record.updatedAt = now;
    record.heartbeatAt = now;
    this.heartbeatAt = now;
    if (typeof progressText === 'string') {
      const text = progressText.slice(0, MAX_PROGRESS_CHARS);
      if (text !== record.progress) {
        record.progress = text;
        this.#persistMetaLight(record);
      }
    }
    this.#armStallTimer(record);
    return { ok: true, jobId: record.jobId, updatedAt: now };
  }

  #registerPid(record, pid, options) {
    const value = typeof pid === 'number' ? pid : Number(pid);
    if (!Number.isInteger(value) || value <= 0) return { ok: false, code: 'INVALID_PID', pid };
    if (record.settled) return { ok: false, code: 'JOB_TERMINAL', jobId: record.jobId };
    const shared = isSharedPidRegistration(options);
    const handle =
      options && typeof options === 'object' && !Array.isArray(options) && options.handle !== undefined
        ? options.handle
        : null;

    if (shared || record.sharedPids.includes(value)) {
      // 共享持久连接池（app-server）PID：记录但绝不在单任务取消阶段强杀。
      if (!record.sharedPids.includes(value)) {
        record.sharedPids.push(value);
        const ephemeralIndex = record.pids.indexOf(value);
        if (ephemeralIndex !== -1) record.pids.splice(ephemeralIndex, 1);
        this.#persistMetaLight(record);
      }
      if (handle !== null) this.#registerSharedHandle(record, handle);
      if (record.controller.signal.aborted) {
        return { ok: false, code: 'JOB_ABORTED', pid: value, shared: true, jobId: record.jobId };
      }
      return { ok: true, pid: value, shared: true, jobId: record.jobId };
    }

    if (!record.pids.includes(value)) {
      record.pids.push(value);
      this.#persistMetaLight(record);
    }
    if (record.controller.signal.aborted) {
      this.#killRegisteredPid(record, value);
      return { ok: false, code: 'JOB_ABORTED', pid: value, jobId: record.jobId };
    }
    return { ok: true, pid: value, jobId: record.jobId };
  }

  #registerHandle(record, handle) {
    const clean = sanitizeHandle(handle);
    if (!clean) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'handle 必须是可序列化的普通对象' };
    if (record.settled) return { ok: false, code: 'JOB_TERMINAL', jobId: record.jobId };
    const current = record.handle && typeof record.handle === 'object' && !Array.isArray(record.handle) ? record.handle : {};
    record.handle = { ...current, ...clean };
    record.updatedAt = this.now();
    this.#persistMetaLight(record);
    return { ok: true, jobId: record.jobId, handle: { ...record.handle } };
  }

  #registerSharedHandle(record, handle) {
    const clean = sanitizeHandle(handle);
    if (!clean) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'handle 必须是可序列化的普通对象' };
    if (record.settled) return { ok: false, code: 'JOB_TERMINAL', jobId: record.jobId };
    const handlePid = Number(clean.pid);
    if (Number.isInteger(handlePid) && handlePid > 0 && !record.sharedPids.includes(handlePid)) {
      record.sharedPids.push(handlePid);
      const ephemeralIndex = record.pids.indexOf(handlePid);
      if (ephemeralIndex !== -1) record.pids.splice(ephemeralIndex, 1);
    }
    record.sharedHandles.push(clean);
    if (record.sharedHandles.length > MAX_SHARED_HANDLES) {
      record.sharedHandles.splice(0, record.sharedHandles.length - MAX_SHARED_HANDLES);
    }
    record.updatedAt = this.now();
    this.#persistMetaLight(record);
    return { ok: true, jobId: record.jobId, handle: { ...clean }, shared: true };
  }

  #killRegisteredPid(record, pid) {
    try {
      const outcome = this.killPid(pid);
      if (outcome && typeof outcome === 'object' && outcome.ok === false) {
        this.#log('warn', 'kill_pid_unconfirmed', {
          jobId: record.jobId,
          pid,
          method: outcome.method || null,
        });
        return { ok: false, pid, code: 'KILL_FAILED' };
      }
      const method = outcome && typeof outcome === 'object' && typeof outcome.method === 'string'
        ? outcome.method
        : null;
      return { ok: true, pid, ...(method ? { method } : {}) };
    } catch (error) {
      this.#log('warn', 'kill_pid_failed', { jobId: record.jobId, pid, message: error && error.message });
      return { ok: false, pid, code: 'KILL_FAILED' };
    }
  }

  #killAllPids(record) {
    const killed = [];
    const skippedShared = [];
    for (const pid of [...record.pids]) {
      // 双保险：共享连接池 PID 即使出现在一次性列表里也绝不强杀。
      if (record.sharedPids.includes(pid)) {
        skippedShared.push(pid);
        continue;
      }
      const result = this.#killRegisteredPid(record, pid);
      if (result.ok) killed.push(pid);
    }
    if (skippedShared.length > 0) {
      this.#log('warn', 'kill_skipped_shared_pid', { jobId: record.jobId, pids: skippedShared });
    }
    return killed;
  }

  /* ---------------- 重启对账 ---------------- */

  /**
   * 扫描 `<jobsRoot>/* /meta.json`，把「非当前 bootId、仍非终态且持有者已真实退出」的
   * Job 收口为 `orphaned`。持有者 PID 仍存活时绝不接管，避免双实例交叉启动误判孤儿。
   * @param {{bootId?: string, holderLeaseMs?: number}} [options]
   */
  reconcileOrphanedJobs(options = {}) {
    const bootId = trimString(options.bootId) || this.bootId;
    const holderLeaseMs =
      Number.isFinite(Number(options.holderLeaseMs)) && Number(options.holderLeaseMs) >= 0
        ? Number(options.holderLeaseMs)
        : DEFAULT_HOLDER_LEASE_MS;
    const orphanedIds = [];
    const scanned = [];
    const skipped = [];
    const holdersAlive = [];

    for (const meta of this.#scanMeta()) {
      const jobId = meta.jobId;
      scanned.push(jobId);
      const status = String(meta.status ?? '');
      if (!ACTIVE_STATUS_SET.has(status)) {
        skipped.push({ jobId, reason: 'terminal', status });
        continue;
      }
      if (trimString(meta.bootId) === bootId) {
        skipped.push({ jobId, reason: 'current_boot', status });
        continue;
      }
      if (this.jobs.has(jobId)) {
        skipped.push({ jobId, reason: 'live_in_memory', status });
        continue;
      }

      // 持有者租约：优先 PID 存活探测；缺 PID 的旧记录退化为心跳租约。
      const holderBootId = trimString(meta.bootId) || null;
      const holderPid = normalizePid(meta.pid);
      let holderAlive = false;
      if (holderPid > 0) {
        try {
          holderAlive = this.isPidAlive(holderPid, meta) === true;
        } catch {
          holderAlive = false;
        }
      } else {
        const heartbeat = Number(meta.heartbeatAt ?? meta.updatedAt);
        holderAlive = Number.isFinite(heartbeat) && heartbeat > 0 && this.now() - heartbeat <= holderLeaseMs;
      }
      if (holderAlive) {
        const holder = { jobId, bootId: holderBootId, pid: holderPid || null, status };
        holdersAlive.push(holder);
        skipped.push({ jobId, reason: 'holder_alive', ...holder });
        continue;
      }

      const record = this.#rehydrateRecord(meta);
      try {
        this.#finalize(record, {
          status: 'orphaned',
          reason: `boot ${meta.bootId ?? 'unknown'} 未收口`,
          error: {
            code: 'ORPHANED_AFTER_RESTART',
            message: `Job 在 boot ${meta.bootId ?? 'unknown'} 下未进入终态，持有者已退出，判定为孤儿`,
            name: 'OrphanedJob',
          },
        });
        this.jobs.set(jobId, record);
        orphanedIds.push(jobId);
      } catch (error) {
        skipped.push({ jobId, reason: 'finalize_failed', message: error && error.message });
      }
    }

    let terminalEvents = null;
    try {
      terminalEvents = this.reconcileTerminalEvents();
    } catch (error) {
      terminalEvents = {
        ok: false,
        code: 'TERMINAL_EVENT_RECONCILE_FAILED',
        error: error && error.message ? String(error.message) : String(error),
        backfilledIds: [],
      };
    }

    return {
      ok: true,
      bootId,
      orphanedIds,
      orphanedCount: orphanedIds.length,
      scannedCount: scanned.length,
      scanned,
      skipped,
      holdersAlive,
      terminalEvents,
      terminalEventBackfillIds: Array.isArray(terminalEvents && terminalEvents.backfilledIds)
        ? terminalEvents.backfilledIds
        : [],
    };
  }

  #rehydrateRecord(meta) {
    const directory = path.join(this.jobsRoot, meta.jobId);
    const status = String(meta.status ?? 'queued');
    const terminal = isTerminalStatus(status);
    const resultPath =
      typeof meta.resultPath === 'string' && meta.resultPath
        ? meta.resultPath
        : path.join(directory, JOB_FILE_NAMES.result);
    const declaredAvailability = normalizeResultAvailability(meta.resultAvailability);
    const resultAvailability = declaredAvailability || (terminal ? this.#probeResultAvailability(resultPath) : 'missing');
    const resultBlocked = terminal && resultAvailability !== 'available';
    return {
      jobId: meta.jobId,
      provider: normalizeToken(meta.provider) || String(meta.provider ?? 'unknown'),
      action: normalizeToken(meta.action) || String(meta.action ?? 'unknown'),
      workspaceRoot: typeof meta.workspaceRoot === 'string' ? meta.workspaceRoot : '',
      normalizedWorkspace:
        typeof meta.normalizedWorkspace === 'string' && meta.normalizedWorkspace
          ? meta.normalizedWorkspace
          : normalizeWorkspaceRoot(meta.workspaceRoot),
      sessionKey: meta.sessionKey ?? null,
      effectiveSessionKey: meta.effectiveSessionKey ?? meta.sessionKey ?? null,
      threadId: meta.threadId ?? null,
      requestId: meta.requestId ?? null,
      requestHash: meta.requestHash ?? null,
      model: trimString(meta.model) || null,
      taskId: trimString(meta.taskId) || null,
      sandboxMode: trimString(meta.sandboxMode) || null,
      approvalPolicy: trimString(meta.approvalPolicy) || null,
      conversationId: trimString(meta.conversationId) || null,
      executionPolicy:
        meta.executionPolicy && typeof meta.executionPolicy === 'object' ? { ...meta.executionPolicy } : null,
      callerSessionId: trimString(meta.callerSessionId) || null,
      autoWakeAllowed: meta.autoWakeAllowed === true,
      causalChainId: trimString(meta.causalChainId) || null,
      causalHopCount: Number.isInteger(meta.causalHopCount) && meta.causalHopCount >= 0 ? meta.causalHopCount : null,
      parentJobId: trimString(meta.parentJobId) || null,
      originSessionId: trimString(meta.originSessionId) || null,
      originTurnId: trimString(meta.originTurnId) || null,
      prompt: typeof meta.prompt === 'string' ? meta.prompt : '',
      metadata: sanitizeMetadata(meta.metadata),
      budgets: mergeBudgets(meta.budgets),
      status,
      executionStatus: typeof meta.executionStatus === 'string' ? meta.executionStatus : terminal ? status : null,
      resultAvailability,
      recoveryRequired: typeof meta.recoveryRequired === 'boolean' ? meta.recoveryRequired : resultBlocked,
      autoResumeBlocked: typeof meta.autoResumeBlocked === 'boolean' ? meta.autoResumeBlocked : resultBlocked,
      eventPersisted: meta.eventPersisted === true,
      hostAccepted: meta.hostAccepted === true,
      userRead: meta.userRead === true,
      deliveredAt: typeof meta.deliveredAt === 'string' ? meta.deliveredAt : null,
      deliveredAtMs: Number.isFinite(meta.deliveredAtMs) ? meta.deliveredAtMs : null,
      deliveryId: trimString(meta.deliveryId) || deliveryIdForJob(meta.jobId),
      eventId: trimString(meta.eventId) || null,
      eventSeq: Number.isInteger(meta.eventSeq) ? meta.eventSeq : null,
      statusHistory: Array.isArray(meta.statusHistory) ? meta.statusHistory.map((entry) => ({ ...entry })) : [],
      createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : this.now(),
      updatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : this.now(),
      startedAt: Number.isFinite(meta.startedAt) ? meta.startedAt : null,
      finishedAt: Number.isFinite(meta.finishedAt) ? meta.finishedAt : null,
      durationMs: null,
      bootId: meta.bootId ?? null,
      pid: normalizePid(meta.pid) || null,
      heartbeatAt: Number.isFinite(meta.heartbeatAt)
        ? meta.heartbeatAt
        : Number.isFinite(meta.updatedAt)
          ? meta.updatedAt
          : null,
      pids: Array.isArray(meta.pids) ? [...meta.pids] : [],
      sharedPids: Array.isArray(meta.sharedPids) ? [...meta.sharedPids] : [],
      sharedHandles: Array.isArray(meta.sharedHandles)
        ? meta.sharedHandles.filter((handle) => handle && typeof handle === 'object').map((handle) => ({ ...handle }))
        : [],
      handle: meta.handle && typeof meta.handle === 'object' ? { ...meta.handle } : null,
      progress: meta.progress ?? null,
      dir: directory,
      taskPath: path.join(directory, JOB_FILE_NAMES.task),
      resultPath,
      metaPath: path.join(directory, JOB_FILE_NAMES.meta),
      resultBytes: null,
      error: meta.error ? { ...meta.error } : null,
      cancelReason: null,
      notification: null,
      barrierWarnings: null,
      settled: false,
      controller: new AbortController(),
      run: null,
      waiters: new Set(),
      timers: Object.create(null),
    };
  }

  /* ---------------- 终态事件 ---------------- */

  /** 确认一个终态事件；重复确认不报错、不改变首次 `acknowledgedAt`。 */
  ackEvent(eventId) {
    this.#ensureEventsLoaded();
    const id = trimString(eventId);
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'eventId 必须是非空字符串' };
    const event = this.events.find((candidate) => candidate && candidate.eventId === id);
    if (!event) return { ok: false, code: 'EVENT_NOT_FOUND', eventId: id };
    if (event.acknowledgedAt) {
      return { ok: true, alreadyAcknowledged: true, event: { ...event } };
    }
    const now = this.now();
    const previous = {
      acknowledgedAt: event.acknowledgedAt ?? null,
      acknowledgedAtMs: event.acknowledgedAtMs ?? null,
    };
    event.acknowledgedAt = toIso(now);
    event.acknowledgedAtMs = now;
    try {
      this.#persistEventSegmentFor(event);
    } catch (error) {
      event.acknowledgedAt = previous.acknowledgedAt;
      event.acknowledgedAtMs = previous.acknowledgedAtMs;
      return { ok: false, code: 'EVENT_PERSIST_FAILED', eventId: id, detail: String(error && error.message) };
    }
    try {
      this.callbackDelivery?.acknowledge?.({
        deliveryId: event.deliveryId || event.eventId,
        eventId: event.eventId,
        now: event.acknowledgedAtMs ?? undefined,
      });
    } catch {
      /* 账本确认失败不得回滚已确认的终态事件 */
    }
    return { ok: true, alreadyAcknowledged: false, event: { ...event } };
  }

  /**
   * 投递确认：只允许 host adapter 在 prompt 真正返回 `accepted === true` 后调用。
   * 以固定 deliveryId（或 eventId 兼容）定位事件，首次写入 `deliveredAt` 与
   * `hostAccepted`，重复调用幂等。
   */
  markEventDelivered(deliveryId) {
    this.#ensureEventsLoaded();
    const id = trimString(deliveryId);
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'deliveryId 必须是非空字符串' };
    const event = this.events.find(
      (candidate) => candidate && (candidate.deliveryId === id || candidate.eventId === id),
    );
    if (!event) return { ok: false, code: 'EVENT_NOT_FOUND', deliveryId: id };
    if (event.deliveredAt && event.hostAccepted === true) {
      return {
        ok: true,
        alreadyDelivered: true,
        deliveryId: event.deliveryId || id,
        deliveredAt: event.deliveredAt,
        deliveredAtMs: event.deliveredAtMs ?? null,
        hostAccepted: true,
        event: { ...event },
      };
    }
    const now = this.now();
    const previous = {
      deliveredAt: event.deliveredAt ?? null,
      deliveredAtMs: event.deliveredAtMs ?? null,
      hostAccepted: event.hostAccepted === true,
    };
    event.hostAccepted = true;
    event.deliveredAt = toIso(now);
    event.deliveredAtMs = now;
    try {
      this.#persistEventSegmentFor(event);
    } catch (error) {
      event.deliveredAt = previous.deliveredAt;
      event.deliveredAtMs = previous.deliveredAtMs;
      event.hostAccepted = previous.hostAccepted;
      return { ok: false, code: 'EVENT_PERSIST_FAILED', deliveryId: id, detail: String(error && error.message) };
    }
    this.#applyDeliveryToJob(event, now);
    try {
      this.callbackDelivery?.syncHostDelivered?.(event.deliveryId || id, now);
    } catch {
      /* 账本同步失败不改变宿主已确认的投递事实 */
    }
    return {
      ok: true,
      alreadyDelivered: false,
      deliveryId: event.deliveryId || id,
      deliveredAt: event.deliveredAt,
      deliveredAtMs: now,
      hostAccepted: true,
      event: { ...event },
    };
  }

  /**
   * 未确认事件（按 eventSeq 升序）。
   * 默认只看待投递项：已确认或已成功投递的 `job_callback` 不再返回；
   * `includeDelivered` 可纳入已投递项，`includeAcknowledged` 可查看全部历史。
   */
  getPendingEvents(options = {}) {
    this.#ensureEventsLoaded();
    const jobId = trimString(options.jobId);
    const type = trimString(options.type);
    const includeAcknowledged = options.includeAcknowledged === true;
    const includeDelivered = options.includeDelivered === true;
    const events = this.events
      .filter((event) => {
        if (!event) return false;
        if (type && event.type !== type && !(type === EVENT_TYPE_JOB_CALLBACK && !event.type)) return false;
        if (includeAcknowledged) return true;
        if (event.acknowledgedAt) return false;
        if (!includeDelivered && event.type === EVENT_TYPE_JOB_CALLBACK && event.deliveredAt) return false;
        if (!includeDelivered && event.type === EVENT_TYPE_JOB_CALLBACK) {
          const state = this.callbackDelivery?.getState?.(event.deliveryId || event.eventId);
          // `uncertain` stays visible in the inbox so the next delivery can
          // report DELIVERY_UNCERTAIN; only actively leased/claimed events leave.
          if (state && state !== 'pending' && state !== 'uncertain') return false;
        }
        return true;
      })
      .filter((event) => (jobId ? event.jobId === jobId : true))
      .slice()
      .sort((left, right) => (left.eventSeq ?? 0) - (right.eventSeq ?? 0))
      .map((event) => ({ ...event }));
    const pendingCount = events.filter(
      (event) =>
        !event.acknowledgedAt &&
        !(event.type === EVENT_TYPE_JOB_CALLBACK && event.deliveredAt),
    ).length;
    return arrayResult(events, { events, pendingCount });
  }

  /**
   * 按任务终态核对并补建缺失的 `job_callback` 事件。只根据落盘/内存的终态记录
   * 重建通知，绝不重新执行 `run`（任务不重做）。
   */
  reconcileTerminalEvents(options = {}) {
    this.#ensureEventsLoaded();
    const onlyJobId = trimString(options.jobId);
    const candidates = new Map();
    for (const meta of this.#scanMeta()) {
      if (meta && typeof meta.jobId === 'string') candidates.set(meta.jobId, { meta, record: null });
    }
    for (const record of this.jobs.values()) {
      if (record && typeof record.jobId === 'string') candidates.set(record.jobId, { meta: null, record });
    }

    const scanned = [];
    const backfilledIds = [];
    const skipped = [];
    for (const [jobId, entry] of candidates) {
      if (onlyJobId && jobId !== onlyJobId) continue;
      scanned.push(jobId);
      const record = entry.record || this.#rehydrateRecord(entry.meta);
      if (!isTerminalStatus(record.status)) {
        skipped.push({ jobId, reason: 'active', status: record.status });
        continue;
      }
      const deliveryId = trimString(record.deliveryId) || deliveryIdForJob(jobId);
      record.deliveryId = deliveryId;
      if (!record.executionStatus) record.executionStatus = record.status;
      const existing = this.#findCallbackEvent(jobId, deliveryId);
      if (existing) {
        let changed = this.#upgradeCallbackEvent(existing, record);
        if (changed) {
          try {
            this.#persistEventSegmentFor(existing);
          } catch (error) {
            skipped.push({ jobId, reason: 'event_persist_failed', message: error && error.message });
            continue;
          }
        }
        record.eventId = existing.eventId;
        record.eventSeq = existing.eventSeq;
        record.eventPersisted = true;
        record.hostAccepted = existing.hostAccepted === true;
        record.deliveredAt = existing.deliveredAt ?? null;
        record.deliveredAtMs = existing.deliveredAtMs ?? null;
        this.#ingestCallbackEvent(existing);
        if (entry.record) {
          entry.record.eventId = record.eventId;
          entry.record.eventSeq = record.eventSeq;
          entry.record.eventPersisted = true;
        } else if (
          entry.meta &&
          (entry.meta.eventPersisted !== true ||
            entry.meta.eventId !== record.eventId ||
            entry.meta.eventSeq !== record.eventSeq ||
            entry.meta.deliveryId !== record.deliveryId)
        ) {
          try {
            atomicWriteJsonSync(record.metaPath, {
              ...entry.meta,
              eventPersisted: true,
              eventId: record.eventId,
              eventSeq: record.eventSeq,
              deliveryId: record.deliveryId,
              executionStatus: record.executionStatus,
              resultAvailability: record.resultAvailability,
              recoveryRequired: record.recoveryRequired,
              autoResumeBlocked: record.autoResumeBlocked,
              hostAccepted: record.hostAccepted === true,
              userRead: record.userRead === true,
              deliveredAt: record.deliveredAt ?? null,
              deliveredAtMs: record.deliveredAtMs ?? null,
            });
          } catch (error) {
            this.#log('warn', 'event_meta_persist_failed', { jobId, message: error && error.message });
          }
        }
        skipped.push({ jobId, reason: 'event_exists', eventId: existing.eventId });
        continue;
      }
      try {
        const event = this.#publishTerminalEvent(record);
        record.eventId = event.eventId;
        record.eventSeq = event.eventSeq;
        record.eventPersisted = true;
        try {
          if (entry.meta) {
            atomicWriteJsonSync(record.metaPath, {
              ...entry.meta,
              eventPersisted: true,
              eventId: record.eventId,
              eventSeq: record.eventSeq,
              deliveryId: record.deliveryId,
              executionStatus: record.executionStatus,
              resultAvailability: record.resultAvailability,
              recoveryRequired: record.recoveryRequired,
              autoResumeBlocked: record.autoResumeBlocked,
              hostAccepted: record.hostAccepted === true,
              userRead: record.userRead === true,
              deliveredAt: record.deliveredAt ?? null,
              deliveredAtMs: record.deliveredAtMs ?? null,
            });
          } else {
            atomicWriteJsonSync(record.metaPath, serializeMeta(record));
          }
        } catch (error) {
          this.#log('warn', 'event_meta_persist_failed', { jobId, message: error && error.message });
        }
        backfilledIds.push(jobId);
      } catch (error) {
        skipped.push({ jobId, reason: 'backfill_failed', message: error && error.message });
      }
    }

    return {
      ok: true,
      scannedCount: scanned.length,
      scanned,
      backfilledIds,
      backfilledCount: backfilledIds.length,
      skipped,
    };
  }

  /** 单任务版本：确保该终态 Job 有回调事件（不重跑任务）。 */
  ensureTerminalEvent(jobId) {
    const id = trimString(jobId);
    if (!id || !isSafeJobId(id)) return { ok: false, code: 'INVALID_JOB_ID', jobId: jobId ?? null };
    const result = this.reconcileTerminalEvents({ jobId: id });
    const event = this.#findCallbackEvent(id);
    return {
      ...result,
      jobId: id,
      backfilled: result.backfilledIds.includes(id),
      event: event ? { ...event } : null,
    };
  }

  ensureTerminalEvents(options = {}) {
    return this.reconcileTerminalEvents(options);
  }

  backfillTerminalEvents(options = {}) {
    return this.reconcileTerminalEvents(options);
  }

  repairMissingTerminalEvents(options = {}) {
    return this.reconcileTerminalEvents(options);
  }

  #eventsFilePath(segmentIndex = 0) {
    return path.join(this.jobsRoot, segmentIndex > 0 ? `_events_${segmentIndex}.json` : EVENTS_FILE_NAME);
  }

  #eventSegmentFiles() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.jobsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = EVENT_SEGMENT_RE.exec(entry.name);
      if (!match) continue;
      files.push({ name: entry.name, index: match[1] ? Number(match[1]) : 0 });
    }
    return files.sort((left, right) => left.index - right.index);
  }

  #eventSegmentOf(event) {
    const seq = Number(event && event.eventSeq);
    if (Number.isInteger(seq) && seq > 0) return Math.floor((seq - 1) / MAX_PERSISTED_EVENTS);
    return 0;
  }

  #ensureEventsLoaded() {
    if (this.eventsLoaded) return;
    this.eventsLoaded = true;
    const files = this.#eventSegmentFiles();
    const byId = new Map();
    let maxSeq = 0;
    let needsMigration = false;
    for (const file of files) {
      const parsed = readJsonFile(this.#eventsFilePath(file.index));
      if (!parsed || !Array.isArray(parsed.events)) continue;
      if (Number.isInteger(parsed.lastEventSeq)) maxSeq = Math.max(maxSeq, parsed.lastEventSeq);
      if (parsed.events.length > MAX_PERSISTED_EVENTS) needsMigration = true;
      for (const rawEvent of parsed.events) {
        if (!rawEvent || typeof rawEvent !== 'object' || typeof rawEvent.eventId !== 'string') continue;
        const event = { ...rawEvent };
        let changed = false;
        if (!event.type && event.jobId) {
          event.type = EVENT_TYPE_JOB_CALLBACK;
          changed = true;
        }
        if (event.type === EVENT_TYPE_JOB_CALLBACK) {
          if (!event.deliveryId && event.jobId) {
            event.deliveryId = deliveryIdForJob(event.jobId);
            changed = true;
          }
          // 旧版在创建事件时预填过 deliveredAt：无 hostAccepted 凭据一律视为未投递，
          // 让 host adapter 重新领取（绝不因此重跑任务）。
          if (event.hostAccepted !== true) {
            if (event.deliveredAt !== null && event.deliveredAt !== undefined) {
              event.deliveredAt = null;
              event.deliveredAtMs = null;
              changed = true;
            }
            if (event.hostAccepted !== false) {
              event.hostAccepted = false;
              changed = true;
            }
          }
          if (event.userRead === undefined) {
            event.userRead = false;
            changed = true;
          }
          if (event.eventPersisted !== true) {
            event.eventPersisted = true;
            changed = true;
          }
        }
        if (Number.isInteger(event.eventSeq)) maxSeq = Math.max(maxSeq, event.eventSeq);
        if (this.#eventSegmentOf(event) !== file.index) needsMigration = true;
        const existing = byId.get(event.eventId);
        if (existing && (existing.eventSeq ?? 0) >= (event.eventSeq ?? 0)) continue;
        byId.set(event.eventId, event);
        if (changed) needsMigration = true;
      }
    }
    this.events = [...byId.values()].sort((left, right) => (left.eventSeq ?? 0) - (right.eventSeq ?? 0));
    this.lastEventSeq = Math.max(
      maxSeq,
      this.events.reduce(
        (max, event) => (Number.isInteger(event.eventSeq) && event.eventSeq > max ? event.eventSeq : max),
        0,
      ),
    );
    if (needsMigration && this.events.length > 0) {
      try {
        this.#rewriteAllEventSegments();
      } catch (error) {
        this.#log('warn', 'event_segment_migration_failed', { message: error && error.message });
      }
    }
  }

  #rewriteAllEventSegments() {
    const groups = new Map();
    for (const event of this.events) {
      const index = this.#eventSegmentOf(event);
      if (!groups.has(index)) groups.set(index, []);
      groups.get(index).push(event);
    }
    const existingIndexes = this.#eventSegmentFiles().map((file) => file.index);
    const indexes = new Set([...groups.keys(), ...existingIndexes]);
    for (const index of [...indexes].sort((left, right) => left - right)) {
      const events = (groups.get(index) || []).slice().sort((a, b) => (a.eventSeq ?? 0) - (b.eventSeq ?? 0));
      if (index > 0 && events.length === 0) {
        try {
          fs.unlinkSync(this.#eventsFilePath(index));
        } catch {
          /* 归档分段已不存在 */
        }
        continue;
      }
      atomicWriteJsonSync(this.#eventsFilePath(index), {
        version: EVENTS_FILE_VERSION,
        segment: index,
        lastEventSeq: this.lastEventSeq,
        events,
      });
    }
  }

  #persistEventSegmentFor(event) {
    const index = this.#eventSegmentOf(event);
    const events = this.events
      .filter((candidate) => this.#eventSegmentOf(candidate) === index)
      .slice()
      .sort((left, right) => (left.eventSeq ?? 0) - (right.eventSeq ?? 0));
    atomicWriteJsonSync(this.#eventsFilePath(index), {
      version: EVENTS_FILE_VERSION,
      segment: index,
      lastEventSeq: this.lastEventSeq,
      events,
    });
  }

  #findCallbackEvent(jobId, deliveryId = deliveryIdForJob(jobId)) {
    return (
      this.events.find(
        (event) =>
          event &&
          (event.deliveryId === deliveryId ||
            (event.jobId === jobId && (event.type === EVENT_TYPE_JOB_CALLBACK || !event.type))),
      ) || null
    );
  }

  #upgradeCallbackEvent(event, record) {
    let changed = false;
    const setIf = (key, value) => {
      if (event[key] !== value) {
        event[key] = value;
        changed = true;
      }
    };
    if (event.type !== EVENT_TYPE_JOB_CALLBACK) setIf('type', EVENT_TYPE_JOB_CALLBACK);
    const deliveryId = trimString(record.deliveryId) || deliveryIdForJob(record.jobId);
    if (!trimString(event.deliveryId)) setIf('deliveryId', deliveryId);
    if (event.jobId === undefined) setIf('jobId', record.jobId);
    if (event.executionStatus === undefined) setIf('executionStatus', record.executionStatus ?? record.status);
    if (event.resultAvailability === undefined) {
      setIf('resultAvailability', normalizeResultAvailability(record.resultAvailability) || 'missing');
    }
    if (event.recoveryRequired === undefined) setIf('recoveryRequired', record.recoveryRequired === true);
    if (event.autoResumeBlocked === undefined) setIf('autoResumeBlocked', record.autoResumeBlocked === true);
    if (event.callerSessionId === undefined) setIf('callerSessionId', record.callerSessionId ?? null);
    if (event.autoWakeAllowed === undefined) setIf('autoWakeAllowed', record.autoWakeAllowed === true);
    if (event.causalChainId === undefined) setIf('causalChainId', record.causalChainId ?? null);
    if (event.causalHopCount === undefined) setIf('causalHopCount', record.causalHopCount ?? null);
    if (event.parentJobId === undefined) setIf('parentJobId', record.parentJobId ?? null);
    if (event.originSessionId === undefined) setIf('originSessionId', record.originSessionId ?? null);
    if (event.originTurnId === undefined) setIf('originTurnId', record.originTurnId ?? null);
    if (event.eventPersisted !== true) setIf('eventPersisted', true);
    if (event.hostAccepted === undefined) setIf('hostAccepted', false);
    if (event.userRead === undefined) setIf('userRead', false);
    if (event.hostAccepted !== true && event.deliveredAt) {
      event.deliveredAt = null;
      event.deliveredAtMs = null;
      changed = true;
    }
    if (event.acknowledgedAt === undefined) event.acknowledgedAt = null;
    if (event.acknowledgedAtMs === undefined) event.acknowledgedAtMs = null;
    return changed;
  }

  #publishTerminalEvent(record) {
    this.#ensureEventsLoaded();
    const deliveryId = trimString(record.deliveryId) || deliveryIdForJob(record.jobId);
    record.deliveryId = deliveryId;
    const existing = this.#findCallbackEvent(record.jobId, deliveryId);
    if (existing) {
      if (this.#upgradeCallbackEvent(existing, record)) {
        try {
          this.#persistEventSegmentFor(existing);
        } catch (error) {
          this.#log('warn', 'event_upgrade_persist_failed', { jobId: record.jobId, message: error && error.message });
        }
      }
      record.eventId = existing.eventId;
      record.eventSeq = existing.eventSeq;
      record.eventPersisted = true;
      record.hostAccepted = existing.hostAccepted === true;
      record.deliveredAt = existing.deliveredAt ?? null;
      record.deliveredAtMs = existing.deliveredAtMs ?? null;
      this.#ingestCallbackEvent(existing);
      return existing;
    }
    const snapshot = snapshotFromRecord(record);
    const event = {
      type: EVENT_TYPE_JOB_CALLBACK,
      eventId: `evt_${crypto.randomUUID()}`,
      eventSeq: (this.lastEventSeq += 1),
      deliveryId,
      jobId: record.jobId,
      provider: record.provider,
      action: record.action,
      status: record.status,
      executionStatus: record.executionStatus ?? record.status,
      resultAvailability: normalizeResultAvailability(record.resultAvailability) || 'missing',
      recoveryRequired: record.recoveryRequired === true,
      autoResumeBlocked: record.autoResumeBlocked === true,
      workspaceRoot: record.workspaceRoot,
      sessionKey: record.effectiveSessionKey ?? null,
      threadId: record.threadId ?? null,
      callerSessionId: record.callerSessionId ?? null,
      autoWakeAllowed: record.autoWakeAllowed === true,
      causalChainId: record.causalChainId ?? null,
      causalHopCount: Number.isInteger(record.causalHopCount) && record.causalHopCount >= 0 ? record.causalHopCount : null,
      parentJobId: record.parentJobId ?? null,
      originSessionId: record.originSessionId ?? null,
      originTurnId: record.originTurnId ?? null,
      title: formatJobNotification(snapshot),
      resultPath: record.resultPath ?? null,
      durationMs: record.durationMs ?? null,
      error: record.error ? { ...record.error } : null,
      bootId: this.bootId,
      eventPersisted: true,
      hostAccepted: false,
      userRead: false,
      deliveredAt: null,
      deliveredAtMs: null,
      acknowledgedAt: null,
      acknowledgedAtMs: null,
    };
    this.events.push(event);
    try {
      this.#persistEventSegmentFor(event);
    } catch (error) {
      const index = this.events.indexOf(event);
      if (index !== -1) this.events.splice(index, 1);
      throw error;
    }
    record.eventId = event.eventId;
    record.eventSeq = event.eventSeq;
    record.eventPersisted = true;
    this.#ingestCallbackEvent(event);
    return event;
  }

  #ingestCallbackEvent(event) {
    const ledger = this.callbackDelivery;
    if (!ledger || typeof ledger.ingestJobEvent !== 'function') return;
    if (!event || typeof event !== 'object') return;
    try {
      ledger.ingestJobEvent({
        type: event.type,
        deliveryId: event.deliveryId,
        eventId: event.eventId,
        jobId: event.jobId,
        callerSessionId: event.callerSessionId,
        workspaceRoot: event.workspaceRoot,
        causalChainId: event.causalChainId,
        causalHopCount: event.causalHopCount,
        parentJobId: event.parentJobId,
        originSessionId: event.originSessionId,
        originTurnId: event.originTurnId,
        title: event.title,
        summaryText: event.title,
        createdAt: event.createdAt,
      });
    } catch {
      /* 账本登记失败不得影响终态事件持久化 */
    }
  }

  #applyDeliveryToJob(event, now) {
    const iso = toIso(now);
    const record = this.jobs.get(event.jobId);
    if (record) {
      record.hostAccepted = true;
      record.deliveredAt = iso;
      record.deliveredAtMs = now;
      record.updatedAt = now;
      this.#persistMetaLight(record);
      return;
    }
    const meta = this.#readMeta(event.jobId);
    if (!meta) return;
    meta.hostAccepted = true;
    meta.deliveredAt = iso;
    meta.deliveredAtMs = now;
    meta.userRead = meta.userRead === true;
    try {
      atomicWriteJsonSync(path.join(this.jobsRoot, event.jobId, JOB_FILE_NAMES.meta), meta);
    } catch (error) {
      this.#log('warn', 'delivery_meta_persist_failed', {
        jobId: event.jobId,
        message: error && error.message,
      });
    }
  }

  /* ---------------- 关闭 ---------------- */

  /** Bridge 退出：取消所有活跃 Job（含进程清理），返回被取消的 jobId 列表。 */
  shutdownAll(options = {}) {
    const reason = trimString(options.reason) || 'bridge_shutdown';
    const cancelledIds = [];
    const failed = [];
    for (const [jobId, record] of [...this.jobs.entries()]) {
      if (record.settled || isTerminalStatus(record.status)) continue;
      try {
        const result = this.cancelJob(jobId, { reason });
        if (result.ok) cancelledIds.push(jobId);
        else failed.push({ jobId, code: result.code ?? null });
      } catch (error) {
        failed.push({ jobId, message: error && error.message });
      }
    }
    for (const record of this.jobs.values()) this.#clearTimers(record);
    return { ok: true, reason, cancelledIds, count: cancelledIds.length, failed };
  }

  /* ---------------- 内部：终态屏障 ---------------- */

  #stopExecution(record, reason) {
    // P0 [401]: abort first so the driver's AbortSignal listener stops
    // spawning/retrying and tears down its own process tree (app-server sends
    // a graceful turn/interrupt), then fall back to terminating every one-shot
    // PID registered through ctx.registerPid(). Shared persistent-pool PIDs
    // (ctx.registerSharedPid / pool handles) belong to other active turns too
    // and are never force-killed in per-job cleanup.
    try {
      record.controller.abort(reason);
    } catch (error) {
      this.#log('warn', 'abort_failed', { jobId: record.jobId, message: error && error.message });
    }
    this.#killAllPids(record);
  }

  /**
   * 终态屏障。全程同步、无 await：
   * finalizing → result.md → meta.json 终态字段 → 释放锁 → 终态事件 → 唤醒等待者。
   */
  #finalize(record, outcome) {
    if (record.settled) return null;
    record.settled = true;
    this.#clearTimers(record);
    // Stop owned work while this job still holds the session and thread locks.
    if (outcome.status === 'timed_out') this.#stopExecution(record, outcome.reason);

    const now = this.now();
    const startedAt = Number.isFinite(record.startedAt) ? record.startedAt : record.createdAt;
    const warnings = [];

    // 1) 先切 finalizing：此时还没有任何终态字段落盘
    record.status = 'finalizing';
    record.updatedAt = now;
    record.statusHistory.push({ status: 'finalizing', at: toIso(now), atMs: now });

    // 2) result.md（原子写）并核验可读性；写失败/不可读绝不伪装成正常完成
    const resultText = buildResultText(outcome);
    const resultPath = path.join(record.dir, JOB_FILE_NAMES.result);
    record.resultPath = resultPath;
    record.resultBytes = Buffer.byteLength(resultText, 'utf8');
    let resultAvailability = 'available';
    try {
      atomicWriteFileSync(resultPath, resultText);
      resultAvailability = this.#probeResultAvailability(resultPath);
    } catch (error) {
      resultAvailability = 'unreadable';
      warnings.push({ step: 'result_write', code: (error && error.code) ?? 'RESULT_WRITE_FAILED', message: String(error && error.message) });
    }
    record.resultAvailability = resultAvailability;
    record.recoveryRequired = resultAvailability !== 'available';
    record.autoResumeBlocked = resultAvailability !== 'available';
    if (resultAvailability !== 'available') {
      warnings.push({
        step: 'result_verify',
        code: resultAvailability === 'missing' ? 'RESULT_MISSING' : 'RESULT_UNREADABLE',
        message: `result.md is ${resultAvailability}`,
      });
    }

    // 3) meta.json 终态字段（原子写）
    record.status = outcome.status;
    record.executionStatus = outcome.status;
    record.hostAccepted = false;
    record.userRead = false;
    record.deliveredAt = null;
    record.deliveredAtMs = null;
    record.eventPersisted = false;
    record.heartbeatAt = now;
    record.finishedAt = now;
    record.durationMs = Math.max(0, now - (Number.isFinite(startedAt) ? startedAt : now));
    record.error = outcome.error ? { ...outcome.error } : null;
    record.notification = formatJobNotification(record);
    record.updatedAt = now;
    record.statusHistory.push({ status: outcome.status, at: toIso(now), atMs: now });
    if (warnings.length > 0) record.barrierWarnings = warnings;
    try {
      atomicWriteJsonSync(record.metaPath, serializeMeta(record));
    } catch (error) {
      warnings.push({ step: 'meta_write', code: (error && error.code) ?? 'META_WRITE_FAILED', message: String(error && error.message) });
    }

    // 4) 释放并发锁（requestId 幂等记录保留）
    try {
      this.#releaseLocks(record);
    } catch (error) {
      warnings.push({ step: 'release_locks', code: (error && error.code) ?? 'RELEASE_LOCK_FAILED', message: String(error && error.message) });
    }

    // 5) 独立回调事件（eventId / eventSeq / deliveryId；deliveredAt 必须保持 null）
    let event = null;
    try {
      event = this.#publishTerminalEvent(record);
      record.eventId = event.eventId;
      record.eventSeq = event.eventSeq;
    } catch (error) {
      warnings.push({ step: 'publish_event', code: (error && error.code) ?? 'PUBLISH_EVENT_FAILED', message: String(error && error.message) });
    }

    if (warnings.length > 0) record.barrierWarnings = warnings;
    if (event) {
      try {
        atomicWriteJsonSync(record.metaPath, serializeMeta(record));
      } catch (error) {
        this.#log('warn', 'meta_event_persist_failed', { jobId: record.jobId, message: error && error.message });
      }
    }
    this.activeJobs.delete(record.jobId);

    // 6) 唤醒等待者：此时 result.md 与 meta.json 都已落盘
    this.#wakeWaiters(record);
    return event;
  }

  #releaseLocks(record) {
    if (record.effectiveSessionKey) {
      const key = sessionLockKey(record.provider, record.normalizedWorkspace, record.effectiveSessionKey);
      if (this.sessionLocks.get(key) === record.jobId) this.sessionLocks.delete(key);
    }
    if (record.threadId) {
      const key = threadLockKey(record.provider, record.threadId);
      if (this.threadLocks.get(key) === record.jobId) this.threadLocks.delete(key);
    }
  }

  #wakeWaiters(record) {
    const pending = this.waiters.get(record.jobId);
    this.waiters.delete(record.jobId);
    if (!pending || pending.size === 0) return;
    // 每个 waiter 用自己的视图收口：默认不回传完整 prompt，避免等待完成时再复制一份。
    for (const waiter of [...pending]) {
      try {
        waiter.finish(terminalWaitResult(record.status, snapshotFromRecord(record, waiter.view || {})));
      } catch (error) {
        this.#log('warn', 'waiter_finish_failed', { jobId: record.jobId, message: error && error.message });
      }
    }
  }

  /* ---------------- 内部：状态与计时器 ---------------- */

  #setStatusInternal(record, status, options = {}) {
    if (record.settled) return;
    const now = this.now();
    if (record.status !== status) {
      record.status = status;
      record.statusHistory.push({
        status,
        at: toIso(now),
        atMs: now,
        ...(options.note ? { note: options.note } : {}),
      });
    }
    record.updatedAt = now;
    if (status !== 'starting') this.#clearTimer(record, 'submit');
    // finalizing 不落盘：终态字段由屏障一次性写入，避免中间态被外部读到。
    if (status !== 'finalizing') this.#persistMetaLight(record);
  }

  #setStatusFromCallback(record, status) {
    const next = normalizeToken(status);
    if (!next) return { ok: false, code: 'INVALID_ARGUMENT', detail: 'status 必须是非空字符串' };
    if (next === 'finalizing' || isTerminalStatus(next)) {
      return {
        ok: false,
        code: 'TERMINAL_STATUS_RESERVED',
        status: next,
        detail: '终态与 finalizing 只能由终态屏障写入',
      };
    }
    if (!CALLBACK_SETTABLE_STATUSES.has(next)) {
      return { ok: false, code: 'INVALID_TRANSITION', status: next, detail: `run 回调不允许设置 ${next}` };
    }
    if (record.settled) return { ok: false, code: 'JOB_TERMINAL', jobId: record.jobId };
    this.#setStatusInternal(record, next, { note: 'run_callback' });
    if (next !== 'waiting_input') this.#armStallTimer(record);
    return { ok: true, jobId: record.jobId, status: next };
  }

  #persistMetaLight(record) {
    if (!record.metaPath) return;
    record.heartbeatAt = this.now();
    try {
      atomicWriteJsonSync(record.metaPath, serializeMeta(record));
    } catch (error) {
      this.#log('warn', 'meta_persist_failed', { jobId: record.jobId, message: error && error.message });
    }
  }

  #probeResultAvailability(filePath) {
    if (!filePath) return 'missing';
    try {
      fs.readFileSync(filePath, 'utf8');
      return 'available';
    } catch (error) {
      return error && error.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
  }

  #setTimer(record, name, delayMs, callback) {
    this.#clearTimer(record, name);
    const timer = setTimeout(() => {
      record.timers[name] = null;
      try {
        callback();
      } catch (error) {
        this.#log('warn', 'job_timer_failed', { jobId: record.jobId, name, message: error && error.message });
      }
    }, Math.max(0, Math.floor(delayMs)));
    timer.unref?.();
    record.timers[name] = timer;
  }

  #clearTimer(record, name) {
    const timer = record.timers[name];
    if (timer) {
      clearTimeout(timer);
      record.timers[name] = null;
    }
  }

  #clearTimers(record) {
    for (const name of ['submit', 'stall', 'execution']) this.#clearTimer(record, name);
  }

  #beginSubmitTimer(record) {
    const seconds = record.budgets.submitTimeoutSec;
    if (!(seconds > 0)) return;
    this.#setTimer(record, 'submit', seconds * 1000, () => {
      if (record.settled) return;
      if (record.status !== 'starting' && record.status !== 'queued') return;
      this.#finalize(record, {
        status: 'timed_out',
        reason: 'submit_timeout',
        error: { code: 'SUBMIT_TIMEOUT', message: `提交阶段超过 ${seconds}s 未进入运行`, name: 'SubmitTimeout' },
      });
    });
  }

  #startExecutionTimer(record) {
    const seconds = record.budgets.executionTimeoutSec;
    if (!(seconds > 0)) return;
    this.#setTimer(record, 'execution', seconds * 1000, () => {
      if (record.settled) return;
      this.#finalize(record, {
        status: 'timed_out',
        reason: 'execution_timeout',
        error: { code: 'EXECUTION_TIMEOUT', message: `执行超过 ${seconds}s 预算`, name: 'ExecutionTimeout' },
      });
    });
  }

  #armStallTimer(record) {
    this.#clearTimer(record, 'stall');
    const seconds = record.budgets.stallTimeoutSec;
    if (!(seconds > 0)) return;
    // 等待人工输入时暂停失速检测：waiting_input 可能合法地长时间无活动。
    if (record.settled || record.status === 'waiting_input') return;
    this.#setTimer(record, 'stall', seconds * 1000, () => {
      if (record.settled) return;
      this.#finalize(record, {
        status: 'timed_out',
        reason: 'stall_timeout',
        error: { code: 'STALL_TIMEOUT', message: `超过 ${seconds}s 无活动`, name: 'StallTimeout' },
      });
    });
  }

  /* ---------------- 内部：磁盘访问 ---------------- */

  #readMeta(jobId) {
    if (!isSafeJobId(jobId)) return null;
    const meta = readJsonFile(path.join(this.jobsRoot, jobId, JOB_FILE_NAMES.meta));
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    return { ...meta, jobId: typeof meta.jobId === 'string' && meta.jobId ? meta.jobId : jobId };
  }

  #scanMeta() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.jobsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const metas = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafeJobId(entry.name)) continue;
      const meta = this.#readMeta(entry.name);
      if (meta) metas.push(meta);
    }
    return metas;
  }

  #ensureRequestIndexScanned() {
    if (this.requestIndexScanned) return;
    this.requestIndexScanned = true;
    for (const meta of this.#scanMeta()) {
      const requestId = typeof meta.requestId === 'string' ? meta.requestId : '';
      if (!requestId || !meta.jobId) continue;
      if (!this.requestIndex.has(requestId)) this.requestIndex.set(requestId, meta.jobId);
    }
  }

  #lookupRequest(requestId) {
    this.#ensureRequestIndexScanned();
    const jobId = this.requestIndex.get(requestId);
    if (!jobId) return null;
    const record = this.jobs.get(jobId);
    if (record) {
      return {
        jobId,
        requestHash: record.requestHash ?? null,
        record,
        snapshot: (snapshotOptions = {}) => snapshotFromRecord(record, snapshotOptions),
      };
    }
    const meta = this.#readMeta(jobId);
    if (!meta) return null;
    return {
      jobId,
      requestHash: meta.requestHash ?? null,
      record: null,
      snapshot: (snapshotOptions = {}) => snapshotFromMeta(meta, snapshotOptions),
    };
  }

  #log(level, event, fields = {}) {
    if (!this.logger) return;
    const method = typeof this.logger[level] === 'function' ? this.logger[level] : this.logger.log;
    if (typeof method !== 'function') return;
    try {
      method.call(this.logger, { level, event, ...fields, at: toIso(this.now()) });
    } catch {
      /* 日志失败不得影响 Job 生命周期 */
    }
  }
}

/* ------------------------------------------------------------------ *
 * 默认运行时（进程级单例，按 jobsRoot 缓存）
 * ------------------------------------------------------------------ */

const sharedRuntimes = new Map();

/** 取得（或创建）某个 jobsRoot 的进程级共享运行时；需要注入 `killPid` 时用 `createJobRuntime`。 */
export function getSharedRuntime(options = {}) {
  const jobsRoot = resolveJobsRoot(options.jobsRoot);
  let runtime = sharedRuntimes.get(jobsRoot);
  if (!runtime) {
    runtime = new JobRuntime({
      jobsRoot,
      bootId: options.bootId,
      pid: options.pid,
      isPidAlive: options.isPidAlive,
      killPid: options.killPid,
      now: options.now,
      logger: options.logger,
      callbackDelivery: options.callbackDelivery,
      callbackLeaseOwner: options.callbackLeaseOwner,
    });
    sharedRuntimes.set(jobsRoot, runtime);
  }
  return runtime;
}

/** 新建独立运行时（单元测试与多实例场景用它注入桩函数）。 */
export function createJobRuntime(options = {}) {
  return new JobRuntime(options);
}

/** 清空共享运行时缓存（测试隔离用）。 */
export function resetSharedRuntimes() {
  sharedRuntimes.clear();
}

/* ---------------- 模块级便捷函数（走共享运行时） ---------------- */

export function submitJob(options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).submitJob(options);
}

export function getJob(jobId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).getJob(jobId, options);
}

export function getActiveJob(jobId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).getActiveJob(jobId);
}

export function setJobHandle(jobId, handle, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).setJobHandle(jobId, handle);
}

export function listJobs(filter = {}) {
  return getSharedRuntime({ jobsRoot: filter.jobsRoot }).listJobs(filter);
}

export function waitJob(jobId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).waitJob(jobId, options);
}

export function cancelJob(jobId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).cancelJob(jobId, options);
}

export function bindThreadId(jobId, threadId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).bindThreadId(jobId, threadId);
}

export function touchActivity(jobId, progressText, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).touchActivity(jobId, progressText);
}

export function heartbeatJob(jobId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).heartbeatJob(jobId);
}

export function reconcileOrphanedJobs(options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).reconcileOrphanedJobs(options);
}

export function reconcileTerminalEvents(options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).reconcileTerminalEvents(options);
}

export function ensureTerminalEvent(jobId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).ensureTerminalEvent(jobId);
}

export function ackEvent(eventId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).ackEvent(eventId);
}

export function markEventDelivered(deliveryId, options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).markEventDelivered(deliveryId);
}

export function getPendingEvents(options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).getPendingEvents(options);
}

export function shutdownAll(options = {}) {
  return getSharedRuntime({ jobsRoot: options.jobsRoot }).shutdownAll(options);
}
