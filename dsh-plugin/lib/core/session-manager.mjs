/**
 * session-manager.mjs — Batch C / C-2: 双向桥会话管理器核心。
 *
 * 负责四件事，全部零外部依赖（仅 Node.js >= 22 内置模块）：
 *
 *  1. **同工作区多目录安全归组（验收 C1）**
 *     注册工作区根是唯一归组边界。Windows 盘符/UNC 路径按大小写不敏感、
 *     统一正斜杠归一；POSIX 路径保留大小写。同一注册根下的子目录、slug
 *     会话归入同一分组；绝不改写会话原始执行 `cwd`，绝不把不同工作区的
 *     会话混入同一组；没有注册根可判定的会话各自独立成组。
 *
 *  2. **双向外派任务历史与引用（Issue #4 / #9）**
 *     从 JobRuntime 实例、`listJobs()` 回包、jobs 数组或单个 Job 摘要汇总
 *     DSH 外派给 AGY / Codex 的任务，稳定保留 `jobId`、`provider`、
 *     `status`、`progress`、`resultPath` / `resultRef`、`callerSessionId`、
 *     `workspaceRoot`、`updatedAt`，支持按工作区 / 发起会话 / 状态筛选。
 *     历史只增不减，旧快照不会让已完成任务倒退。
 *
 *  3. **展示意愿与待处理状态严格分离（裁决 #5 / 验收 C1）**
 *     每个会话的 `displayPreference` 独立持久化：
 *       `{ autoFold, pinned, hostArchived, manualTakeover }`
 *     其中 `autoFold` 仅表示"从桥列表折叠"，`hostArchived` 仅表示"在宿主
 *     归档"，两者互不推导。`attentionState` 由运行/审批/提问/失败独立
 *     计算，不写回展示意愿。`recordMachineActivity` 永不修改展示意愿；
 *     `pin` / `markManualTakeover` 会把 `autoFold` 压回 false，之后的
 *     自动折叠策略也跳过该会话。待处理的提问/审批不会覆写偏好；结束后
 *     原 `displayPreference` 原样保留。`buildAttentionAlerts` 只对显式
 *     获授权的工作区窗口产出直达提醒。
 *
 *  4. **C3 信息可追溯与版本重读护栏**
 *     `evaluateRereadNeed` 在文件被改写（mtimeMs / size / sha256）、上下文
 *     压缩或跨会话重读时一律放行，并返回可重读版本元信息；`compactBatchPayload`
 *     精简批处理回包时强制保留全部失败项、截断标记、续读游标和每条任务的
 *     结果引用。
 *
 * 时间口径：状态时间字段统一 epoch 毫秒。状态文件使用同目录 `.tmp` +
 * `renameSync` 同步原子替换。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------------- *
 * 常量
 * ------------------------------------------------------------------------- */

export const SESSION_MANAGER_STATE_VERSION = 1;
/** 状态文件路径的环境变量覆盖（未显式传 `statePath` 时使用）。 */
export const SESSION_MANAGER_STATE_ENV = 'DSH_BRIDGE_SESSION_MANAGER_STATE';
export const DEFAULT_STATE_FILE_NAME = 'bridge-session-manager.json';

/** 展示意愿的四个独立开关。 */
export const DISPLAY_PREFERENCE_KEYS = Object.freeze([
  'autoFold',
  'pinned',
  'hostArchived',
  'manualTakeover',
]);

export const DEFAULT_DISPLAY_PREFERENCE = Object.freeze({
  autoFold: false,
  pinned: false,
  hostArchived: false,
  manualTakeover: false,
});

/**
 * Host archive read-back evidence is kept separate from the four-key display
 * preference so local fold state can never masquerade as a confirmed host
 * archive. Both fields are booleans and both are persisted.
 */
export const HOST_ARCHIVE_EVIDENCE_KEYS = Object.freeze([
  'hostArchiveVerified',
  'restoredByUser',
]);

export const DEFAULT_HOST_ARCHIVE_EVIDENCE = Object.freeze({
  hostArchiveVerified: false,
  restoredByUser: false,
});

/** 默认自动折叠空闲阈值：30 分钟。 */
export const DEFAULT_AUTO_FOLD_IDLE_MS = 30 * 60 * 1000;

/** DSH 外派任务的提供方集合（DSH 自身任务不会进入外派历史）。 */
export const DISPATCH_PROVIDERS = Object.freeze(['agy', 'codex']);

export const DISPATCH_ACTIVE_STATUSES = Object.freeze([
  'queued',
  'starting',
  'running',
  'waiting_input',
  'finalizing',
  'in_progress',
]);

export const DISPATCH_TERMINAL_STATUSES = Object.freeze([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'orphaned',
]);

const ACTIVE_STATUS_SET = new Set(DISPATCH_ACTIVE_STATUSES);
const TERMINAL_STATUS_SET = new Set(DISPATCH_TERMINAL_STATUSES);
const FAILED_ACTIVITY_STATUS_SET = new Set(['failed', 'timed_out', 'orphaned']);

const ATTENTION_REASON_RUNNING = 'running';
const ATTENTION_REASON_PENDING_ASK = 'pending_ask';
const ATTENTION_REASON_PENDING_APPROVAL = 'pending_approval';
const ATTENTION_REASON_FAILED = 'failed';

const PENDING_ACTION_RANK = Object.freeze({ approval: 0, ask: 1 });

/** 成功任务的精简字段白名单；`resultRef` 始终额外强制保留。 */
const DEFAULT_COMPACT_ITEM_FIELDS = Object.freeze([
  'id',
  'taskId',
  'jobId',
  'sessionId',
  'provider',
  'action',
  'status',
  'progress',
  'progressText',
  'resultPath',
  'resultRef',
  'workspaceRoot',
  'callerSessionId',
  'createdAt',
  'updatedAt',
  'finishedAt',
  'ok',
  'failed',
  'error',
  'reason',
  'title',
  'label',
  'slug',
  'targetAnchor',
  'inlineActionSupported',
]);

const DEFAULT_COMPACT_ITEM_FIELD_SET = new Set(DEFAULT_COMPACT_ITEM_FIELDS);
const FAILED_ITEM_STATUS_SET = new Set([
  'failed',
  'error',
  'timed_out',
  'orphaned',
  'cancelled',
  'canceled',
]);

let tempFileCounter = 0;

/* ------------------------------------------------------------------------- *
 * 通用小工具
 * ------------------------------------------------------------------------- */

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value */
function toObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : null;
}

/** @param {unknown} value */
function hasOwn(value, key) {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

/** 仅做 JSON 安全深拷贝；不可序列化的值原样返回。 */
function cloneJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

/** @param {unknown} value @returns {number | null} */
function numberOrNull(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/** @param {unknown} value */
function normalizeProvider(value) {
  return asText(value).trim().toLowerCase();
}

/** @param {unknown} value */
function normalizeProgress(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') return cloneJson(value);
  return '';
}

/** @param {unknown} value */
function requireSessionId(value) {
  const id = asText(value).trim();
  if (id === '') throw new TypeError('sessionId is required');
  return id;
}

/** @param {unknown} value */
function extractRootText(value) {
  if (typeof value === 'string') return value.trim();
  const obj = toObj(value);
  if (!obj) return '';
  return asText(obj.workspaceRoot ?? obj.root ?? obj.path ?? '').trim();
}

/** @param {unknown} value @returns {unknown[]} */
function toRootList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (value instanceof Set) return [...value];
  return [value];
}

/* ------------------------------------------------------------------------- *
 * 纯函数：路径规范化与工作区归组
 * ------------------------------------------------------------------------- */

/**
 * 会话/工作区路径比较键。
 *
 * - 反斜杠统一为正斜杠，折叠重复分隔符，消解 `.` / `..`，去尾分隔符；
 * - Windows 盘符路径（`C:/...`）、盘符根（`C:/`）与 UNC（`//host/share`）
 *   统一小写，跨平台都如此，便于同一份测试在 Windows / POSIX 上稳定；
 * - 普通 POSIX 路径（`/home/Repo`）**保留大小写**；
 * - 输入为空返回 `''`。
 *
 * 该函数只做词法规范化，不触碰文件系统，也不改变调用方任何原始字符串。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSessionPath(value) {
  let text = asText(value).trim();
  if (text === '') return '';
  text = text.replace(/\\/g, '/');
  if (/^\/\/\?\/unc\//i.test(text)) text = `//${text.slice(8)}`;
  else if (text.startsWith('//?/')) text = text.slice(4);

  const unc = text.startsWith('//') && text[2] !== '/';
  if (unc) text = `//${text.slice(2).replace(/\/+/g, '/')}`;
  else text = text.replace(/\/+/g, '/');

  const prefix = unc ? '//' : text.startsWith('/') ? '/' : '';
  const rest = unc ? text.slice(2) : text.startsWith('/') ? text.slice(1) : text;
  const stack = [];
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      const last = stack[stack.length - 1];
      if (last && last !== '..' && !/^[A-Za-z]:$/.test(last)) stack.pop();
      else if (prefix === '') stack.push('..');
      continue;
    }
    stack.push(part);
  }

  let normalized = stack.join('/');
  if (prefix === '//') normalized = normalized ? `//${normalized}` : '//';
  else if (prefix === '/') normalized = normalized ? `/${normalized}` : '/';
  else if (normalized === '') normalized = '.';

  const windowsPath =
    /^[A-Za-z]:\//.test(normalized) || /^[A-Za-z]:$/.test(normalized) || normalized.startsWith('//');
  if (/^[A-Za-z]:$/.test(normalized)) normalized = `${normalized}/`;
  if (windowsPath) normalized = normalized.toLowerCase();
  return normalized;
}

/**
 * 边界精确的"目录是否位于工作区根之下"判断（两侧都会规范化）。
 * `/repo` 包含 `/repo/sub`，但绝不包含 `/repo-2`。
 *
 * @param {unknown} targetPath
 * @param {unknown} rootPath
 * @returns {boolean}
 */
export function isWithinWorkspaceRoot(targetPath, rootPath) {
  const target = normalizeSessionPath(targetPath);
  const root = normalizeSessionPath(rootPath);
  if (target === '' || root === '') return false;
  if (target === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return target.startsWith(prefix);
}

/** Never let a declared root mask an out-of-scope cwd (or vice versa). */
export function isSessionAuthorized(record, roots) {
  if (!Array.isArray(roots) || !record) return false;
  const paths = [record.cwd, record.declaredWorkspaceRoot, record.workspaceRoot]
    .map((value) => asText(value).trim()).filter(Boolean);
  return paths.length > 0 && paths.every((value) => roots.some((root) => isWithinWorkspaceRoot(value, root)));
}

/**
 * 规范化展示意愿；`pinned` 或 `manualTakeover` 为真时强制 `autoFold` 为
 * false，保证人工接管过的会话不会被自动隐藏。
 *
 * @param {unknown} input
 * @returns {{ autoFold: boolean, pinned: boolean, hostArchived: boolean, manualTakeover: boolean }}
 */
export function normalizeDisplayPreference(input) {
  const obj = toObj(input) || {};
  const preference = {
    autoFold: obj.autoFold === true,
    pinned: obj.pinned === true,
    hostArchived: obj.hostArchived === true,
    manualTakeover: obj.manualTakeover === true,
  };
  if (preference.pinned || preference.manualTakeover) preference.autoFold = false;
  return preference;
}

/* ------------------------------------------------------------------------- *
 * 纯函数：C3 版本重读护栏
 * ------------------------------------------------------------------------- */

/**
 * @param {unknown} value
 * @returns {{ path: string | null, pathKey: string, mtimeMs: number | null,
 *   size: number | null, sha256: string | null, sessionId: string | null, compacted: boolean }}
 */
function normalizeFileSnapshot(value) {
  const obj = typeof value === 'string' ? { path: value } : toObj(value) || {};
  const pathText =
    asText(obj.path ?? obj.filePath ?? obj.file ?? obj.targetPath ?? obj.name ?? '').trim() || null;
  const shaRaw = obj.sha256 ?? obj.hash ?? obj.contentHash;
  const sha256 = typeof shaRaw === 'string' && shaRaw.trim() !== '' ? shaRaw.trim().toLowerCase() : null;
  const sessionText = asText(obj.sessionId ?? obj.session ?? '').trim();
  return {
    path: pathText,
    pathKey: normalizeSessionPath(pathText || ''),
    mtimeMs: numberOrNull(obj.mtimeMs ?? obj.mtime ?? obj.modifiedAt),
    size: numberOrNull(obj.size),
    sha256,
    sessionId: sessionText || null,
    compacted: obj.compacted === true,
  };
}

/** @param {ReturnType<typeof normalizeFileSnapshot>} snapshot */
function rereadVersionMetadata(snapshot) {
  const descriptor = {
    path: snapshot.pathKey || null,
    mtimeMs: snapshot.mtimeMs,
    size: snapshot.size,
    sha256: snapshot.sha256,
    sessionId: snapshot.sessionId,
    compacted: snapshot.compacted === true,
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex');
  return {
    path: snapshot.path,
    pathKey: snapshot.pathKey || null,
    mtimeMs: snapshot.mtimeMs,
    size: snapshot.size,
    sha256: snapshot.sha256,
    sessionId: snapshot.sessionId,
    compacted: snapshot.compacted === true,
    versionKey: `v1:${digest}`,
  };
}

/**
 * 评估一次读请求是否必须放行重读（C3 重读护栏）。
 *
 * 放行条件（任一成立，绝不误命中去重拦截）：
 *   - 没有 `fileRef`（首次读取）；
 *   - 文件路径变化；
 *   - 会话身份缺失或变化（跨会话重读必须重新读盘）；
 *   - `currentSnapshot.compacted === true`（上下文压缩后必须重读）；
 *   - `mtimeMs` / `size` / `sha256` 任一可比较字段发生变化；
 *   - 缺少足够版本元信息，无法证明文件未变（保守放行）。
 *
 * 只有"同路径 + 同会话 + 至少一个可比版本字段且全部相等 + 未压缩"时
 * 才返回 `shouldReread: false`（可安全去重）。
 *
 * @param {unknown} fileRef 上一次读取的引用/快照，或路径字符串
 * @param {unknown} [currentSnapshot] 当前文件版本快照
 * @returns {{
 *   shouldReread: boolean, allowed: boolean, blocked: boolean,
 *   reason: string, reasons: string[],
 *   currentVersion: ReturnType<typeof rereadVersionMetadata>,
 *   previousVersion: ReturnType<typeof rereadVersionMetadata> | null,
 * }}
 */
export function evaluateRereadNeed(fileRef, currentSnapshot = {}) {
  const current = normalizeFileSnapshot(currentSnapshot);
  const currentVersion = rereadVersionMetadata(current);

  /** @param {string} reason @param {ReturnType<typeof rereadVersionMetadata> | null} previous @param {string[]} reasons */
  const allowed = (reason, previous, reasons) => ({
    shouldReread: true,
    allowed: true,
    blocked: false,
    reason,
    reasons,
    currentVersion,
    previousVersion: previous,
  });

  if (fileRef === undefined || fileRef === null || fileRef === '') {
    return allowed('initial_read', null, ['initial_read']);
  }

  const previous = normalizeFileSnapshot(fileRef);
  const previousVersion = rereadVersionMetadata(previous);
  /** @type {string[]} */
  const reasons = [];

  if (previous.pathKey === '' || current.pathKey === '') reasons.push('path_unknown');
  else if (previous.pathKey !== current.pathKey) reasons.push('path_changed');

  if (previous.sessionId === null || current.sessionId === null) reasons.push('session_unknown');
  else if (previous.sessionId !== current.sessionId) reasons.push('session_changed');

  if (current.compacted === true) reasons.push('context_compacted');

  let comparableFields = 0;
  /** @param {'mtimeMs' | 'size' | 'sha256'} field @param {string} reason */
  const compare = (field, reason) => {
    if (previous[field] === null || current[field] === null) return;
    comparableFields += 1;
    if (previous[field] !== current[field]) reasons.push(reason);
  };
  compare('mtimeMs', 'mtime_changed');
  compare('size', 'size_changed');
  compare('sha256', 'sha256_changed');

  if (comparableFields === 0) reasons.push('version_unknown');

  if (reasons.length > 0) return allowed(reasons[0], previousVersion, reasons);
  return {
    shouldReread: false,
    allowed: false,
    blocked: true,
    reason: 'unchanged',
    reasons: [],
    currentVersion,
    previousVersion,
  };
}

/* ------------------------------------------------------------------------- *
 * 纯函数：C3 批处理回包精简
 * ------------------------------------------------------------------------- */

/** @param {unknown} item */
function isFailedTaskItem(item) {
  const obj = toObj(item);
  if (!obj) return false;
  if (obj.failed === true || obj.ok === false || obj.success === false) return true;
  return FAILED_ITEM_STATUS_SET.has(asText(obj.status).trim().toLowerCase());
}

/** @param {unknown} item */
function taskIdentity(item) {
  const obj = toObj(item);
  if (!obj) return '';
  return asText(obj.jobId ?? obj.id ?? obj.taskId ?? obj.requestId ?? '').trim();
}

/**
 * 每条任务的稳定结果引用 `{ jobId, resultPath, ... }`。原始 `resultRef`
 * 若是对象则保留其余字段，若是字符串则落到 `ref`。
 *
 * @param {unknown} item
 */
function compactResultRef(item) {
  const obj = toObj(item);
  if (!obj) return null;
  const rawRef = obj.resultRef;
  const rawObj = toObj(rawRef);
  const jobObj = toObj(obj.job);
  const jobId =
    asText(obj.jobId ?? rawObj?.jobId ?? jobObj?.jobId ?? '').trim() || null;
  const resultPath =
    asText(obj.resultPath ?? rawObj?.resultPath ?? jobObj?.resultPath ?? '').trim() || null;
  const extra = rawObj ? cloneJson(rawObj) || {} : {};
  const ref =
    typeof rawRef === 'string'
      ? rawRef.trim()
      : asText(extra.ref ?? extra.uri ?? '').trim();
  const resultRef = { ...extra, jobId, resultPath };
  if (ref !== '') resultRef.ref = ref;
  return resultRef;
}

/**
 * @param {unknown} item
 * @param {Set<string>} keepFields
 * @param {boolean} keepAllFields
 */
function compactTaskItem(item, keepFields, keepAllFields) {
  if (item === null || typeof item !== 'object') return cloneJson(item);
  const resultRef = compactResultRef(item);
  if (keepAllFields) {
    const cloned = toObj(cloneJson(item)) || {};
    if (resultRef !== null) cloned.resultRef = resultRef;
    return cloned;
  }
  if (Array.isArray(item)) return cloneJson(item);
  const out = {};
  for (const [key, value] of Object.entries(item)) {
    if (key === 'resultRef') continue;
    if (keepFields.has(key)) out[key] = cloneJson(value);
  }
  if (resultRef !== null) out.resultRef = resultRef;
  return out;
}

/**
 * 精简批处理 / 列表回包。
 *
 * 强制不变量：
 *   - `failedItems` 永远保留全部失败项（显式传入的失败项一个不丢；`items`
 *     里失败的条目也会自动转入 `failedItems`，不会被分页裁掉）；
 *   - `truncated` 始终存在；输入为 true 或本次裁剪发生时一定为 true；
 *   - 输入/选项里的 `nextCursor` / `nextLine` 原样保留；若因本次裁剪产生
 *     截断且没有任何续读游标，则写入 `nextCursor = String(maxItems)`；
 *   - 输出中每条任务（含失败项）都有 `resultRef`，至少含 `jobId` 与
 *     `resultPath`；
 *   - 成功项按默认字段白名单精简，失败项默认保留完整诊断字段；
 *   - 不修改输入对象。
 *
 * @param {unknown} input 回包对象或直接的任务数组
 * @param {{
 *   maxItems?: number, limit?: number, failedItems?: unknown[], truncated?: boolean,
 *   nextCursor?: unknown, nextLine?: unknown, ok?: boolean, total?: number,
 *   keepFields?: string[], keepAllFields?: boolean,
 * }} [options]
 */
export function compactBatchPayload(input, options = {}) {
  const opts = toObj(options) || {};
  const isArrayInput = Array.isArray(input);
  const payload = isArrayInput ? { items: input } : toObj(input) || {};

  const keepFields = new Set(DEFAULT_COMPACT_ITEM_FIELDS);
  if (Array.isArray(opts.keepFields)) {
    for (const field of opts.keepFields) {
      const name = asText(field).trim();
      if (name !== '') keepFields.add(name);
    }
  }
  const keepAllFields = opts.keepAllFields === true;

  /** @type {unknown[]} */
  const failedItems = [];
  const failedIds = new Set();
  /** 显式失败列表全部保留（允许调用方本身存在重复条目）。 */
  const explicitFailed = [
    ...(Array.isArray(payload.failedItems) ? payload.failedItems : []),
    ...(Array.isArray(opts.failedItems) ? opts.failedItems : []),
  ];
  for (const entry of explicitFailed) {
    failedItems.push(compactTaskItem(entry, keepFields, true));
    // 显式失败数组内部允许重复，但 items 内同任务的失败项不再重复追加。
    const id = taskIdentity(entry);
    if (id !== '') failedIds.add(id);
  }

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  /** @type {unknown[]} */
  const successes = [];
  for (const item of rawItems) {
    if (!isFailedTaskItem(item)) {
      successes.push(item);
      continue;
    }
    const id = taskIdentity(item);
    if (id !== '' && failedIds.has(id)) continue;
    if (id !== '') failedIds.add(id);
    failedItems.push(compactTaskItem(item, keepFields, true));
  }

  const maxRaw = hasOwn(opts, 'maxItems')
    ? opts.maxItems
    : hasOwn(opts, 'limit')
      ? opts.limit
      : undefined;
  const maxItems =
    maxRaw === undefined || maxRaw === null || !Number.isFinite(Number(maxRaw))
      ? Infinity
      : Math.max(0, Math.floor(Number(maxRaw)));

  const truncatedByLimit = maxItems !== Infinity && successes.length > maxItems;
  const keptSuccesses =
    maxItems === Infinity ? successes.slice() : successes.slice(0, Math.max(0, maxItems));
  const items = keptSuccesses.map((item) => compactTaskItem(item, keepFields, keepAllFields));

  const truncated =
    payload.truncated === true || opts.truncated === true || truncatedByLimit;

  let nextCursor = hasOwn(opts, 'nextCursor')
    ? opts.nextCursor
    : hasOwn(payload, 'nextCursor')
      ? payload.nextCursor
      : undefined;
  const nextLine = hasOwn(opts, 'nextLine')
    ? opts.nextLine
    : hasOwn(payload, 'nextLine')
      ? payload.nextLine
      : undefined;
  if (
    truncatedByLimit &&
    (nextCursor === undefined || nextCursor === null || nextCursor === '')
  ) {
    nextCursor = String(maxItems);
  }

  const result = {
    ok:
      typeof opts.ok === 'boolean'
        ? opts.ok
        : typeof payload.ok === 'boolean'
          ? payload.ok
          : failedItems.length === 0,
    items,
    failedItems,
    truncated,
  };
  if (nextCursor !== undefined) result.nextCursor = nextCursor;
  if (nextLine !== undefined) result.nextLine = nextLine;
  const totalRaw = hasOwn(opts, 'total') ? opts.total : payload.total;
  if (totalRaw !== null && totalRaw !== '' && Number.isFinite(Number(totalRaw))) {
    result.total = Number(totalRaw);
  }
  return result;
}

/* ------------------------------------------------------------------------- *
 * 状态文件：原子同步落盘
 * ------------------------------------------------------------------------- */

/** @param {unknown} input @returns {string | null} */
function resolveStatePath(input) {
  if (input === null || input === false) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') return null;
    return path.resolve(trimmed);
  }
  const envValue = typeof process.env[SESSION_MANAGER_STATE_ENV] === 'string'
    ? process.env[SESSION_MANAGER_STATE_ENV].trim()
    : '';
  if (envValue !== '') return path.resolve(envValue);
  return path.join(os.homedir(), '.dsh', DEFAULT_STATE_FILE_NAME);
}

/** @param {string} filePath @param {unknown} value */
function atomicWriteJsonSync(filePath, value) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  tempFileCounter = (tempFileCounter + 1) % 1_000_000;
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid.toString(36)}${tempFileCounter.toString(36)}.tmp`,
  );
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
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

/** @param {unknown} left @param {unknown} right */
function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/* ------------------------------------------------------------------------- *
 * BridgeSessionManager
 * ------------------------------------------------------------------------- */

export class BridgeSessionManager {
  /** @type {() => number} */
  #clock;
  /** @type {string | null} */
  #statePath;
  /** @type {Map<string, string>} normalized root -> original root spelling */
  #workspaceRoots;
  /** @type {Map<string, Record<string, any>>} */
  #sessions;
  /** @type {Map<string, { autoFold: boolean, pinned: boolean, hostArchived: boolean, manualTakeover: boolean }>} */
  #preferences;
  /** @type {Map<string, { hostArchiveVerified: boolean, restoredByUser: boolean }>} */
  #hostArchiveEvidence;
  /** @type {Map<string, Record<string, any>>} */
  #dispatches;
  #pendingSequence;

  /**
   * @param {{
   *   workspaceRoots?: Array<string | { workspaceRoot?: string, root?: string, path?: string }> | Set<string> | string,
   *   statePath?: string | null | false,
   *   now?: () => number,
   * }} [options]
   */
  constructor(options = {}) {
    const opts = toObj(options) || {};
    this.#clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.#statePath = resolveStatePath(opts.statePath);
    this.#workspaceRoots = new Map();
    this.#sessions = new Map();
    this.#preferences = new Map();
    this.#hostArchiveEvidence = new Map();
    this.#dispatches = new Map();
    this.#pendingSequence = 0;

    for (const root of toRootList(opts.workspaceRoots)) {
      this.registerWorkspaceRoot(root);
    }
    this.#loadState();
  }

  /** 状态文件绝对路径；`null` 表示纯内存模式。 */
  get statePath() {
    return this.#statePath;
  }

  /**
   * 当前时间（epoch 毫秒），自动兜底异常注入时钟。
   * @returns {number}
   */
  #now() {
    try {
      const value = Number(this.#clock());
      if (Number.isFinite(value)) return value;
    } catch {
      /* fall through */
    }
    return Date.now();
  }

  /* --------------------------- 状态加载 / 落盘 --------------------------- */

  #loadState() {
    if (this.#statePath === null) return;
    let raw;
    try {
      raw = fs.readFileSync(this.#statePath, 'utf8');
    } catch {
      return;
    }
    if (raw.trim() === '') return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const state = toObj(parsed);
    if (!state) return;

    const preferences = toObj(state.displayPreferences);
    if (preferences) {
      for (const [sessionId, value] of Object.entries(preferences)) {
        const id = asText(sessionId).trim();
        if (id === '') continue;
        this.#preferences.set(id, normalizeDisplayPreference(value));
      }
    }
    const history = toObj(state.dispatchHistory);
    if (history) {
      for (const [jobId, value] of Object.entries(history)) {
        const record = this.#restoreDispatchRecord(value, jobId);
        if (record) this.#dispatches.set(record.jobId, record);
      }
    }
    const archiveEvidence = toObj(state.hostArchiveEvidence);
    if (archiveEvidence) {
      for (const [sessionId, value] of Object.entries(archiveEvidence)) {
        const id = asText(sessionId).trim();
        const evidence = toObj(value);
        if (id === '' || !evidence) continue;
        const hostArchiveVerified = evidence.hostArchiveVerified === true;
        const restoredByUser = evidence.restoredByUser === true;
        if (hostArchiveVerified || restoredByUser) {
          this.#hostArchiveEvidence.set(id, { hostArchiveVerified, restoredByUser });
        }
      }
    }
  }

  #persist() {
    if (this.#statePath === null) return false;
    const displayPreferences = {};
    for (const sessionId of [...this.#preferences.keys()].sort()) {
      displayPreferences[sessionId] = this.#preferences.get(sessionId);
    }
    const hostArchiveEvidence = {};
    for (const sessionId of [...this.#hostArchiveEvidence.keys()].sort()) {
      hostArchiveEvidence[sessionId] = this.#hostArchiveEvidence.get(sessionId);
    }
    const dispatchHistory = {};
    for (const record of [...this.#dispatches.values()].sort((left, right) =>
      left.jobId.localeCompare(right.jobId),
    )) {
      dispatchHistory[record.jobId] = record;
    }
    atomicWriteJsonSync(this.#statePath, {
      version: SESSION_MANAGER_STATE_VERSION,
      updatedAt: this.#now(),
      displayPreferences,
      hostArchiveEvidence,
      dispatchHistory,
    });
    return true;
  }

  /* ------------------------------ 工作区根 ------------------------------ */

  /** @param {unknown} root */
  #matchRegisteredGroup(root) {
    const key = normalizeSessionPath(extractRootText(root));
    if (key === '') return null;
    let best = null;
    for (const [rootKey, rootText] of this.#workspaceRoots) {
      if (!isWithinWorkspaceRoot(key, rootKey)) continue;
      if (best === null || rootKey.length > best.workspaceKey.length) {
        best = { workspaceRoot: rootText, workspaceKey: rootKey };
      }
    }
    return best;
  }

  #applySessionGroup(session) {
    const cwdMatch = this.#matchRegisteredGroup(session.cwd);
    const declaredMatch = cwdMatch ? null : this.#matchRegisteredGroup(session.declaredWorkspaceRoot);
    const match = cwdMatch || declaredMatch;
    if (match) {
      session.workspaceRoot = match.workspaceRoot;
      session.workspaceKey = match.workspaceKey;
      session.registeredWorkspace = true;
      return;
    }
    const raw = asText(session.declaredWorkspaceRoot).trim() || asText(session.cwd).trim();
    const key = normalizeSessionPath(raw);
    if (key !== '') {
      session.workspaceRoot = raw;
      session.workspaceKey = key;
      session.registeredWorkspace = false;
      return;
    }
    // 没有任何路径线索的会话各自独立成组，避免不同来源被误混在一起。
    session.workspaceRoot = '';
    session.workspaceKey = `unknown:${session.sessionId}`;
    session.registeredWorkspace = false;
  }

  #regroupSessions() {
    for (const session of this.#sessions.values()) this.#applySessionGroup(session);
  }

  /**
   * 注册工作区根；返回规范化键。同一根重复注册不会改变首次登记的显示形式。
   * @param {unknown} root
   * @returns {string}
   */
  registerWorkspaceRoot(root) {
    const text = extractRootText(root);
    const key = normalizeSessionPath(text);
    if (key === '') return '';
    if (!this.#workspaceRoots.has(key)) this.#workspaceRoots.set(key, text);
    this.#regroupSessions();
    return key;
  }

  /**
   * 注销工作区根；返回是否存在。已登记会话会重新归组（`cwd` 不变）。
   * @param {unknown} root
   * @returns {boolean}
   */
  unregisterWorkspaceRoot(root) {
    const key = normalizeSessionPath(extractRootText(root));
    if (key === '' || !this.#workspaceRoots.has(key)) return false;
    this.#workspaceRoots.delete(key);
    this.#regroupSessions();
    return true;
  }

  /** @returns {string[]} 已注册工作区根的原始显示形式 */
  listWorkspaceRoots() {
    return [...this.#workspaceRoots.values()];
  }

  /* -------------------------------- 会话 -------------------------------- */

  /**
   * 新增或更新会话元数据；`cwd` 原样保存，绝不规范化改写。
   * 本方法不触碰展示意愿与待处理状态。
   *
   * @param {{
   *   sessionId?: string, id?: string, provider?: string, cwd?: string,
   *   workspaceRoot?: string, declaredWorkspaceRoot?: string,
   *   slug?: string, title?: string,
   * }} input
   */
  upsertSession(input) {
    const obj = toObj(input);
    if (!obj) throw new TypeError('upsertSession requires an object');
    const sessionId = requireSessionId(obj.sessionId ?? obj.id);
    const now = this.#now();
    let session = this.#sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        provider: 'dsh',
        cwd: '',
        declaredWorkspaceRoot: '',
        slug: '',
        title: '',
        registeredAt: now,
        updatedAt: now,
        lastActivityAt: null,
        lastStatus: null,
        progress: '',
        running: false,
        failed: false,
        machineActivityCount: 0,
        lastJobId: null,
        pendingAsks: [],
        pendingApprovals: [],
        workspaceRoot: '',
        workspaceKey: '',
        registeredWorkspace: false,
      };
      this.#sessions.set(sessionId, session);
    }

    if (hasOwn(obj, 'provider')) {
      const provider = normalizeProvider(obj.provider);
      if (provider !== '') session.provider = provider;
    }
    if (hasOwn(obj, 'cwd') && obj.cwd !== undefined && obj.cwd !== null) {
      const cwd = asText(obj.cwd);
      if (cwd !== '' || session.cwd === '') session.cwd = cwd;
    }
    if (hasOwn(obj, 'workspaceRoot') || hasOwn(obj, 'declaredWorkspaceRoot')) {
      const declared = hasOwn(obj, 'workspaceRoot') ? obj.workspaceRoot : obj.declaredWorkspaceRoot;
      if (declared !== undefined && declared !== null) {
        session.declaredWorkspaceRoot = asText(declared);
      }
    }
    if (hasOwn(obj, 'slug')) session.slug = asText(obj.slug);
    if (hasOwn(obj, 'title')) session.title = asText(obj.title);

    session.updatedAt = now;
    this.#applySessionGroup(session);
    return this.#sessionSummary(session);
  }

  /** @param {unknown} sessionId @returns {Record<string, any> | null} */
  getSession(sessionId) {
    const id = asText(sessionId).trim();
    if (id === '') return null;
    const session = this.#sessions.get(id);
    return session ? this.#sessionSummary(session) : null;
  }

  /**
   * @param {{ workspaceRoot?: string, provider?: string }} [filter]
   * @returns {Record<string, any>[]}
   */
  listSessions(filter = {}) {
    const opts = toObj(filter) || {};
    const workspaceText = asText(opts.workspaceRoot).trim();
    const workspaceFilterKey = workspaceText === '' ? '' : normalizeSessionPath(workspaceText);
    const workspaceGroup = workspaceText === '' ? null : this.#matchRegisteredGroup(workspaceText);
    const provider = normalizeProvider(opts.provider);
    const out = [];
    for (const session of this.#sessions.values()) {
      if (hasOwn(opts, 'authorizedRoots') && !isSessionAuthorized(session, opts.authorizedRoots)) continue;
      if (workspaceText !== '') {
        const keys = new Set([workspaceFilterKey]);
        if (workspaceGroup !== null) keys.add(workspaceGroup.workspaceKey);
        if (!keys.has(session.workspaceKey)) continue;
      }
      if (provider !== '' && session.provider !== provider) continue;
      out.push(this.#sessionSummary(session));
    }
    out.sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    return out;
  }

  /**
   * 按注册工作区根聚合会话；未注册的会话各自独立成组。
   * @returns {Array<{
   *   workspaceRoot: string, workspaceKey: string, registered: boolean,
   *   sessionIds: string[], sessions: Record<string, any>[],
   * }>}
   */
  listWorkspaceGroups(filter = {}) {
    /** @type {Map<string, any>} */
    const groups = new Map();
    for (const session of this.#sessions.values()) {
      if (hasOwn(filter, 'authorizedRoots') && !isSessionAuthorized(session, filter.authorizedRoots)) continue;
      const key = session.workspaceKey || `unknown:${session.sessionId}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          workspaceRoot: session.workspaceRoot,
          workspaceKey: session.workspaceKey,
          registered: session.registeredWorkspace === true,
          sessionIds: [],
          sessions: [],
        };
        groups.set(key, group);
      }
      group.sessionIds.push(session.sessionId);
      group.sessions.push(this.#sessionSummary(session));
    }
    const list = [...groups.values()];
    for (const group of list) {
      group.sessionIds.sort();
      group.sessions.sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    }
    list.sort((left, right) => left.workspaceKey.localeCompare(right.workspaceKey));
    return list;
  }

  /** @param {unknown} sessionId @returns {Record<string, any> | null} */
  getWorkspaceGroupForSession(sessionId) {
    const id = asText(sessionId).trim();
    if (id === '') return null;
    const session = this.#sessions.get(id);
    if (!session) return null;
    const key = session.workspaceKey || `unknown:${session.sessionId}`;
    return this.listWorkspaceGroups().find((group) => group.workspaceKey === key) || null;
  }

  /** @param {Record<string, any>} session */
  #sessionSummary(session) {
    const displayPreference = this.getDisplayPreference(session.sessionId);
    const hostArchiveEvidence = this.getHostArchiveEvidence(session.sessionId);
    const attentionState = this.#attentionStateFor(session);
    const hiddenByAutoFold =
      displayPreference.autoFold === true &&
      displayPreference.pinned !== true &&
      displayPreference.manualTakeover !== true &&
      attentionState.pendingAsk !== true &&
      attentionState.pendingApproval !== true;
    return {
      sessionId: session.sessionId,
      provider: session.provider,
      cwd: session.cwd,
      workspaceRoot: session.workspaceRoot,
      workspaceKey: session.workspaceKey,
      registeredWorkspace: session.registeredWorkspace === true,
      declaredWorkspaceRoot: session.declaredWorkspaceRoot || null,
      slug: session.slug || null,
      title: session.title || null,
      displayPreference,
      hostArchiveVerified: hostArchiveEvidence.hostArchiveVerified === true,
      restoredByUser: hostArchiveEvidence.restoredByUser === true,
      hostArchiveEvidence,
      attentionState,
      hiddenByAutoFold,
      lastStatus: session.lastStatus,
      progress: cloneJson(session.progress),
      lastActivityAt: session.lastActivityAt,
      registeredAt: session.registeredAt,
      updatedAt: session.updatedAt,
      machineActivityCount: session.machineActivityCount,
      lastJobId: session.lastJobId,
    };
  }

  /** @param {Record<string, any>} session */
  #attentionStateFor(session) {
    const running = session.running === true;
    const pendingAsk = session.pendingAsks.length > 0;
    const pendingApproval = session.pendingApprovals.length > 0;
    const failed = session.failed === true;
    /** @type {string[]} */
    const reasons = [];
    if (running) reasons.push(ATTENTION_REASON_RUNNING);
    if (pendingAsk) reasons.push(ATTENTION_REASON_PENDING_ASK);
    if (pendingApproval) reasons.push(ATTENTION_REASON_PENDING_APPROVAL);
    if (failed) reasons.push(ATTENTION_REASON_FAILED);
    return {
      running,
      pendingAsk,
      pendingApproval,
      failed,
      needsHuman: pendingAsk || pendingApproval || failed,
      reasons,
    };
  }

  /** @param {unknown} sessionId */
  getAttentionState(sessionId) {
    const session = this.#sessions.get(asText(sessionId).trim());
    if (!session) {
      return {
        running: false,
        pendingAsk: false,
        pendingApproval: false,
        failed: false,
        needsHuman: false,
        reasons: [],
      };
    }
    return this.#attentionStateFor(session);
  }

  /* ---------------------------- 展示意愿 ---------------------------- */

  /** @param {unknown} sessionId */
  getDisplayPreference(sessionId) {
    const id = asText(sessionId).trim();
    if (id === '') return { ...DEFAULT_DISPLAY_PREFERENCE };
    const stored = this.#preferences.get(id);
    return stored ? { ...stored } : { ...DEFAULT_DISPLAY_PREFERENCE };
  }

  /**
   * 合并写入展示意愿（只接受布尔字段）。`pinned` / `manualTakeover` 为真
   * 时 `autoFold` 被压回 false。
   * @param {unknown} sessionId
   * @param {unknown} patch
   */
  setDisplayPreference(sessionId, patch) {
    const id = requireSessionId(sessionId);
    const patchObj = toObj(patch) || {};
    const current = this.getDisplayPreference(id);
    const filtered = {};
    for (const key of DISPLAY_PREFERENCE_KEYS) {
      if (typeof patchObj[key] === 'boolean') filtered[key] = patchObj[key];
    }
    return this.#storePreference(id, normalizeDisplayPreference({ ...current, ...filtered }));
  }

  /** @param {string} sessionId @param {ReturnType<typeof normalizeDisplayPreference>} next */
  #storePreference(sessionId, next) {
    const current = this.getDisplayPreference(sessionId);
    if (sameJson(current, next)) return current;
    const isDefault = sameJson(next, DEFAULT_DISPLAY_PREFERENCE);
    if (isDefault) this.#preferences.delete(sessionId);
    else this.#preferences.set(sessionId, next);
    this.#persist();
    return { ...next };
  }

  /** 固定/取消固定；固定时立即停止自动折叠。 */
  pin(sessionId, pinned = true) {
    const value = pinned !== false;
    return this.setDisplayPreference(
      sessionId,
      value ? { pinned: true, autoFold: false } : { pinned: false },
    );
  }

  /** 人工接管/取消接管；接管时立即停止自动折叠。 */
  markManualTakeover(sessionId, value = true) {
    const takeover = value !== false;
    return this.setDisplayPreference(
      sessionId,
      takeover ? { manualTakeover: true, autoFold: false } : { manualTakeover: false },
    );
  }

  /** @param {unknown} sessionId */
  getHostArchiveEvidence(sessionId) {
    const id = asText(sessionId).trim();
    if (id === '') return { ...DEFAULT_HOST_ARCHIVE_EVIDENCE };
    const stored = this.#hostArchiveEvidence.get(id);
    return stored ? { ...stored } : { ...DEFAULT_HOST_ARCHIVE_EVIDENCE };
  }

  /** @param {string} sessionId @param {{ hostArchiveVerified?: boolean, restoredByUser?: boolean }} next */
  #storeHostArchiveEvidence(sessionId, next) {
    const current = this.getHostArchiveEvidence(sessionId);
    const normalized = {
      hostArchiveVerified: next?.hostArchiveVerified === true,
      restoredByUser: next?.restoredByUser === true,
    };
    if (sameJson(current, normalized)) return current;
    if (!normalized.hostArchiveVerified && !normalized.restoredByUser) {
      this.#hostArchiveEvidence.delete(sessionId);
    } else {
      this.#hostArchiveEvidence.set(sessionId, normalized);
    }
    this.#persist();
    return { ...normalized };
  }

  /**
   * Parse a host read-back receipt. Only an explicit archived boolean from
   * the read-back counts; a local autoFold marker is rejected.
   */
  #readHostArchiveReceipt(receipt) {
    const obj = toObj(receipt);
    if (!obj) {
      return {
        ok: false,
        archived: null,
        restoredByUser: false,
        reasonCode: 'HOST_ARCHIVE_RECEIPT_INVALID',
      };
    }
    const source = normalizeProvider(obj.source);
    const method = normalizeProvider(obj.method);
    const autoFoldSourced = obj.autoFold === true
      || obj.fromAutoFold === true
      || source === 'autofold'
      || method === 'autofold';
    if (autoFoldSourced) {
      return {
        ok: false,
        archived: null,
        restoredByUser: false,
        reasonCode: 'HOST_ARCHIVE_AUTOFOLD_NOT_READBACK',
      };
    }
    const conversation = toObj(obj.conversation) || {};
    const session = toObj(obj.session) || {};
    const raw = obj.hostArchived
      ?? obj.archived
      ?? conversation.archived
      ?? conversation.hostArchived
      ?? conversation.isArchived
      ?? session.archived
      ?? session.hostArchived
      ?? session.isArchived;
    const archived = typeof raw === 'boolean' ? raw : null;
    const denied = obj.verified === false
      || obj.hostArchiveVerified === false
      || obj.readback === false;
    const ok = archived !== null && !denied;
    return {
      ok,
      archived,
      restoredByUser: obj.restoredByUser === true || conversation.restoredByUser === true,
      reasonCode: ok ? 'OK' : 'HOST_ARCHIVE_UNVERIFIED',
    };
  }

  /**
   * 宿主侧归档/取消归档的本地偏好写入；只影响 `hostArchived`，不推导
   * `autoFold`。没有回读回执时 `hostArchiveVerified` 保持 false，本地状态
   * 绝不冒充经宿主 GetConversation 确认的归档成功。
   */
  setHostArchived(sessionId, archived = true, receiptOrOptions = null) {
    let targetId = sessionId;
    let value = archived !== false;
    let receiptInput = receiptOrOptions;
    const objectForm = toObj(sessionId);
    if (objectForm) {
      targetId = objectForm.sessionId ?? objectForm.id;
      const requested = objectForm.hostArchived ?? objectForm.archived;
      if (typeof requested === 'boolean') value = requested;
      if (objectForm.receipt !== undefined) receiptInput = objectForm.receipt;
      else if (!toObj(receiptOrOptions)) receiptInput = objectForm;
    }
    const id = requireSessionId(targetId);
    const previousPreference = this.getDisplayPreference(id);
    const preference = this.setDisplayPreference(id, { hostArchived: value });
    const receipt = toObj(receiptInput);
    if (receipt) {
      const parsed = this.#readHostArchiveReceipt(receipt);
      const matches = parsed.ok && parsed.archived === value;
      const current = this.getHostArchiveEvidence(id);
      let restoredByUser = current.restoredByUser;
      if (matches) {
        if (value) {
          restoredByUser = parsed.restoredByUser === true;
        } else {
          restoredByUser = parsed.restoredByUser === true
            || previousPreference.hostArchived === true
            || current.restoredByUser === true;
        }
      }
      this.#storeHostArchiveEvidence(id, {
        hostArchiveVerified: matches,
        restoredByUser,
      });
    } else {
      const current = this.getHostArchiveEvidence(id);
      const restoredByUser = value
        ? current.restoredByUser
        : (previousPreference.hostArchived === true || current.restoredByUser === true);
      this.#storeHostArchiveEvidence(id, {
        hostArchiveVerified: false,
        restoredByUser,
      });
    }
    return preference;
  }

  /**
   * 以宿主 GetConversation 回读回执确认归档/取消归档。只有回执中的显式
   * archived 布尔值才能更新 `hostArchived`；autoFold 来源或无效回执只会
   * 留下 `hostArchiveVerified = false` 的诊断证据。
   */
  confirmHostArchiveReceipt(sessionIdOrReceipt, maybeReceipt = undefined) {
    let sessionId = '';
    let receipt = null;
    if (typeof sessionIdOrReceipt === 'string') {
      sessionId = sessionIdOrReceipt;
      receipt = maybeReceipt;
    } else {
      const obj = toObj(sessionIdOrReceipt);
      if (obj) {
        sessionId = asText(obj.sessionId ?? obj.id ?? '').trim();
        if (toObj(obj.receipt)) receipt = obj.receipt;
        else if (toObj(maybeReceipt)) receipt = maybeReceipt;
        else receipt = obj;
      } else if (toObj(maybeReceipt)) {
        receipt = maybeReceipt;
        sessionId = asText(maybeReceipt.sessionId ?? maybeReceipt.id ?? '').trim();
      }
    }
    const id = asText(sessionId).trim();
    if (id === '') {
      return { ok: false, code: 'SESSION_ID_REQUIRED', error: 'sessionId is required' };
    }
    const currentPreference = this.getDisplayPreference(id);
    const currentEvidence = this.getHostArchiveEvidence(id);
    const parsed = this.#readHostArchiveReceipt(receipt);
    if (!parsed.ok) {
      this.#storeHostArchiveEvidence(id, {
        hostArchiveVerified: false,
        restoredByUser: currentEvidence.restoredByUser,
      });
      return {
        ok: false,
        code: parsed.reasonCode,
        sessionId: id,
        hostArchived: currentPreference.hostArchived,
        hostArchiveVerified: false,
        restoredByUser: currentEvidence.restoredByUser,
        displayPreference: currentPreference,
      };
    }
    const archived = parsed.archived;
    const preference = this.setDisplayPreference(id, { hostArchived: archived });
    let restoredByUser = currentEvidence.restoredByUser;
    if (archived) {
      restoredByUser = parsed.restoredByUser === true;
    } else {
      restoredByUser = parsed.restoredByUser === true
        || currentPreference.hostArchived === true
        || currentEvidence.restoredByUser === true;
    }
    const evidence = this.#storeHostArchiveEvidence(id, {
      hostArchiveVerified: true,
      restoredByUser,
    });
    return {
      ok: true,
      code: null,
      sessionId: id,
      hostArchived: archived,
      hostArchiveVerified: evidence.hostArchiveVerified,
      restoredByUser: evidence.restoredByUser,
      displayPreference: preference,
    };
  }

  /**
   * 桥列表折叠开关；被固定或人工接管的会话拒绝重新自动折叠。
   * @returns {ReturnType<typeof normalizeDisplayPreference>}
   */
  setAutoFold(sessionId, folded = true) {
    const value = folded !== false;
    if (value) {
      const pref = this.getDisplayPreference(requireSessionId(sessionId));
      if (pref.pinned || pref.manualTakeover) return pref;
    }
    return this.setDisplayPreference(sessionId, { autoFold: value });
  }

  /**
   * 自动折叠策略：仅折叠"已空闲且无待处理/运行/失败关注"的会话；
   * 跳过 `pinned`、`manualTakeover`、`hostArchived` 会话。返回本次新折叠
   * 的 sessionId 列表。
   *
   * @param {{ now?: number, maxIdleMs?: number, idleMs?: number }} [options]
   * @returns {string[]}
   */
  applyAutoFoldPolicy(options = {}) {
    const opts = toObj(options) || {};
    const now = numberOrNull(opts.now) ?? this.#now();
    const maxIdleRaw = opts.maxIdleMs ?? opts.idleMs ?? DEFAULT_AUTO_FOLD_IDLE_MS;
    const maxIdleMs =
      Number.isFinite(Number(maxIdleRaw)) && Number(maxIdleRaw) >= 0
        ? Number(maxIdleRaw)
        : DEFAULT_AUTO_FOLD_IDLE_MS;
    /** @type {string[]} */
    const changed = [];
    for (const session of this.#sessions.values()) {
      const pref = this.getDisplayPreference(session.sessionId);
      if (pref.pinned || pref.manualTakeover || pref.hostArchived || pref.autoFold) continue;
      const attention = this.#attentionStateFor(session);
      if (attention.running || attention.pendingAsk || attention.pendingApproval || attention.failed) {
        continue;
      }
      const last = Number.isFinite(session.lastActivityAt)
        ? session.lastActivityAt
        : Number.isFinite(session.updatedAt)
          ? session.updatedAt
          : null;
      if (last === null || now - last < maxIdleMs) continue;
      this.#preferences.set(session.sessionId, { ...pref, autoFold: true });
      changed.push(session.sessionId);
    }
    if (changed.length > 0) this.#persist();
    return changed;
  }

  /* --------------------------- 机器活动 / 待处理 --------------------------- */

  /** @param {unknown} sessionId @param {Record<string, any>} seed */
  #ensureSession(sessionId, seed = {}) {
    const id = requireSessionId(sessionId);
    const existing = this.#sessions.get(id);
    if (existing) return existing;
    const payload = { sessionId: id };
    for (const key of ['provider', 'cwd', 'workspaceRoot', 'slug', 'title']) {
      const value = seed[key];
      if (value !== undefined && value !== null && value !== '') payload[key] = value;
    }
    this.upsertSession(payload);
    return this.#sessions.get(id);
  }

  /**
   * 记录机器继续追发活动。只更新运行/进度/时间线，**绝不修改**
   * `displayPreference`，也不清除待处理提问/审批。
   *
   * @param {unknown} sessionId
   * @param {{
   *   status?: string, state?: string, running?: boolean, failed?: boolean,
   *   progress?: unknown, progressText?: unknown, jobId?: string,
   *   provider?: string, cwd?: string, workspaceRoot?: string,
   *   at?: number, updatedAt?: number, timestamp?: number, time?: number,
   * }} [event]
   */
  recordMachineActivity(sessionId, event = {}) {
    const id = requireSessionId(sessionId);
    const ev = toObj(event) || {};
    const session = this.#ensureSession(id, {
      provider: ev.provider,
      cwd: ev.cwd,
      workspaceRoot: ev.workspaceRoot ?? ev.workspace,
      slug: ev.slug,
      title: ev.title,
    });
    const now = this.#now();

    const status = asText(ev.status ?? ev.state).trim().toLowerCase();
    if (status !== '') {
      session.lastStatus = status;
      if (ACTIVE_STATUS_SET.has(status)) {
        session.running = true;
        session.failed = false;
      } else if (FAILED_ACTIVITY_STATUS_SET.has(status)) {
        session.running = false;
        session.failed = true;
      } else {
        session.running = false;
        session.failed = false;
      }
    }
    if (typeof ev.running === 'boolean') session.running = ev.running;
    if (typeof ev.failed === 'boolean') {
      session.failed = ev.failed;
      if (ev.failed === true) session.running = false;
    }
    if (hasOwn(ev, 'progress')) session.progress = normalizeProgress(ev.progress);
    else if (hasOwn(ev, 'progressText')) session.progress = normalizeProgress(ev.progressText);
    if (hasOwn(ev, 'jobId')) {
      const jobId = asText(ev.jobId).trim();
      if (jobId !== '') session.lastJobId = jobId;
    }

    const activityAt =
      numberOrNull(ev.at ?? ev.updatedAt ?? ev.timestamp ?? ev.time) ?? now;
    session.lastActivityAt = activityAt;
    session.updatedAt = now;
    session.machineActivityCount += 1;
    return this.#sessionSummary(session);
  }

  /** @param {'ask' | 'approval'} kind @param {Record<string, any>} input */
  #makePendingEntry(kind, input) {
    const obj = toObj(input) || {};
    const idField = kind === 'ask' ? 'askId' : 'approvalId';
    let id = asText(obj.id ?? obj[idField] ?? obj.pendingId ?? '').trim();
    if (id === '') id = `${kind}-${++this.#pendingSequence}`;
    const prefix = kind === 'ask' ? 'ask' : 'approval';
    const targetAnchor =
      asText(obj.targetAnchor ?? obj.anchor ?? '').trim() || `${prefix}:${id}`;
    const inlineActionSupported =
      obj.inlineActionSupported === true || obj.inlineAction === true || obj.inlineSupported === true;
    const createdAt =
      numberOrNull(obj.createdAt ?? obj.at ?? obj.timestamp) ?? this.#now();
    return { id, targetAnchor, inlineActionSupported, createdAt };
  }

  /** @param {unknown} sessionId @param {Record<string, any>} [ask] */
  requestAsk(sessionId, ask = {}) {
    const id = requireSessionId(sessionId);
    const seed = toObj(ask) || {};
    const session = this.#ensureSession(id, {
      workspaceRoot: seed.workspaceRoot ?? seed.workspace,
      cwd: seed.cwd,
    });
    const entry = this.#makePendingEntry('ask', seed);
    const index = session.pendingAsks.findIndex((item) => item.id === entry.id);
    if (index >= 0) session.pendingAsks[index] = entry;
    else session.pendingAsks.push(entry);
    session.updatedAt = this.#now();
    return { ...entry };
  }

  /** 结束提问；未传 `askId` 时清除该会话全部提问。返回是否移除了待处理项。 */
  resolveAsk(sessionId, askId) {
    const session = this.#sessions.get(asText(sessionId).trim());
    if (!session) return false;
    const id = asText(askId).trim();
    const before = session.pendingAsks.length;
    session.pendingAsks = id === ''
      ? []
      : session.pendingAsks.filter((item) => item.id !== id);
    if (session.pendingAsks.length === before) return false;
    session.updatedAt = this.#now();
    return true;
  }

  /** @param {unknown} sessionId @param {Record<string, any>} [approval] */
  requestApproval(sessionId, approval = {}) {
    const id = requireSessionId(sessionId);
    const seed = toObj(approval) || {};
    const session = this.#ensureSession(id, {
      workspaceRoot: seed.workspaceRoot ?? seed.workspace,
      cwd: seed.cwd,
    });
    const entry = this.#makePendingEntry('approval', seed);
    const index = session.pendingApprovals.findIndex((item) => item.id === entry.id);
    if (index >= 0) session.pendingApprovals[index] = entry;
    else session.pendingApprovals.push(entry);
    session.updatedAt = this.#now();
    return { ...entry };
  }

  /** 结束审批；未传 `approvalId` 时清除该会话全部审批。返回是否移除了待处理项。 */
  resolveApproval(sessionId, approvalId) {
    const session = this.#sessions.get(asText(sessionId).trim());
    if (!session) return false;
    const id = asText(approvalId).trim();
    const before = session.pendingApprovals.length;
    session.pendingApprovals = id === ''
      ? []
      : session.pendingApprovals.filter((item) => item.id !== id);
    if (session.pendingApprovals.length === before) return false;
    session.updatedAt = this.#now();
    return true;
  }

  /** @param {unknown} input @returns {string[]} */
  #authorizedWorkspaceKeys(input) {
    const entries = (() => {
      if (input === undefined || input === null) return [];
      if (typeof input === 'string') return [input];
      if (input instanceof Set) return [...input];
      if (Array.isArray(input)) return input;
      const obj = toObj(input);
      if (!obj) return [];
      if (Array.isArray(obj.workspaceRoots)) return obj.workspaceRoots;
      if (Array.isArray(obj.workspaces)) return obj.workspaces;
      return Object.entries(obj)
        .filter(([, value]) => value === true || toObj(value)?.authorized === true)
        .map(([key]) => key);
    })();
    /** @type {string[]} */
    const keys = [];
    for (const entry of entries) {
      const text = extractRootText(entry);
      if (text === '') continue;
      const direct = normalizeSessionPath(text);
      if (direct === '') continue;
      const matched = this.#matchRegisteredGroup(text);
      keys.push(matched ? matched.workspaceKey : direct);
    }
    return keys;
  }

  /**
   * 生成面向获授权主控窗口的待处理直达提醒。只暴露其工作区与
   * `authorizedWorkspaces` 匹配的待处理项（路径在注册工作区根内即视为
   * 该窗口获授权的工作区；未注册路径按精确路径匹配）。
   *
   * @param {string[] | Set<string> | string | Record<string, any>} authorizedWorkspaces
   * @returns {Array<{
   *   sessionId: string, workspaceRoot: string, workspaceKey: string,
   *   actionType: 'ask' | 'approval', targetAnchor: string,
   *   inlineActionSupported: boolean, pendingId: string, createdAt: number,
   * }>}
   */
  buildAttentionAlerts(authorizedWorkspaces) {
    const authorizedKeys = new Set(this.#authorizedWorkspaceKeys(authorizedWorkspaces));
    if (authorizedKeys.size === 0) return [];
    const alerts = [];
    for (const session of this.#sessions.values()) {
      if (!authorizedKeys.has(session.workspaceKey)) continue;
      for (const entry of session.pendingAsks) {
        alerts.push(this.#alertFor(session, 'ask', entry));
      }
      for (const entry of session.pendingApprovals) {
        alerts.push(this.#alertFor(session, 'approval', entry));
      }
    }
    alerts.sort(
      (left, right) =>
        (PENDING_ACTION_RANK[left.actionType] ?? 9) - (PENDING_ACTION_RANK[right.actionType] ?? 9) ||
        left.workspaceKey.localeCompare(right.workspaceKey) ||
        left.sessionId.localeCompare(right.sessionId) ||
        left.pendingId.localeCompare(right.pendingId),
    );
    return alerts;
  }

  /** @param {Record<string, any>} session @param {'ask' | 'approval'} actionType @param {Record<string, any>} entry */
  #alertFor(session, actionType, entry) {
    return {
      sessionId: session.sessionId,
      workspaceRoot: session.workspaceRoot,
      workspaceKey: session.workspaceKey,
      actionType,
      targetAnchor: entry.targetAnchor,
      inlineActionSupported: entry.inlineActionSupported === true,
      pendingId: entry.id,
      createdAt: entry.createdAt,
    };
  }

  /* --------------------------- 外派任务历史 --------------------------- */

  /** @param {unknown} source @returns {unknown[]} */
  #extractJobs(source) {
    if (source === undefined || source === null) return [];
    if (Array.isArray(source)) return source;
    const obj = toObj(source);
    if (!obj) return [];
    if (typeof obj.listJobs === 'function') {
      try {
        return this.#extractJobs(obj.listJobs());
      } catch {
        return [];
      }
    }
    if (Array.isArray(obj.jobs)) return obj.jobs;
    if (Array.isArray(obj.results)) return obj.results;
    if (obj.job !== undefined && obj.jobId === undefined) return this.#extractJobs(obj.job);
    return [obj];
  }

  /** @param {unknown} rawRoot */
  #resolveDispatchWorkspace(rawRoot) {
    const text = asText(rawRoot).trim();
    if (text === '') {
      return {
        workspaceRoot: '',
        workspaceKey: '',
        declaredWorkspaceRoot: null,
        declaredWorkspaceKey: '',
      };
    }
    const declaredWorkspaceKey = normalizeSessionPath(text);
    const matched = this.#matchRegisteredGroup(text);
    if (matched) {
      return {
        workspaceRoot: matched.workspaceRoot,
        workspaceKey: matched.workspaceKey,
        declaredWorkspaceRoot: text,
        declaredWorkspaceKey,
      };
    }
    return {
      workspaceRoot: text,
      workspaceKey: declaredWorkspaceKey,
      declaredWorkspaceRoot: text,
      declaredWorkspaceKey,
    };
  }

  /** @param {unknown} raw @returns {Record<string, any> | null} */
  #buildDispatchRecord(raw) {
    const job = toObj(raw);
    if (!job) return null;
    const jobId = asText(job.jobId ?? job.id ?? '').trim();
    if (jobId === '') return null;
    const provider = normalizeProvider(job.provider);
    if (!DISPATCH_PROVIDERS.includes(provider)) return null;
    const metadata = toObj(job.metadata) || {};
    const callerSessionId =
      asText(job.callerSessionId ?? metadata.callerSessionId ?? '').trim() || null;
    const rawWorkspaceRoot = asText(
      job.workspaceRoot ?? metadata.workspaceRoot ?? job.cwd ?? '',
    ).trim();
    const workspace = this.#resolveDispatchWorkspace(rawWorkspaceRoot);
    const resultPath = asText(job.resultPath ?? '').trim() || null;

    const rawRef = job.resultRef;
    let resultRef = { jobId, resultPath };
    if (typeof rawRef === 'string' && rawRef.trim() !== '') {
      resultRef.ref = rawRef.trim();
    } else if (toObj(rawRef)) {
      const refObj = cloneJson(rawRef) || {};
      resultRef = {
        ...refObj,
        jobId: asText(refObj.jobId ?? '').trim() || jobId,
        resultPath: asText(refObj.resultPath ?? '').trim() || resultPath,
      };
    }

    const updatedAt =
      numberOrNull(job.updatedAt ?? job.updatedAtMs ?? job.finishedAt ?? job.createdAt) ??
      this.#now();
    return {
      jobId,
      provider,
      action: asText(job.action ?? '').trim() || null,
      status: asText(job.status ?? '').trim().toLowerCase() || 'unknown',
      progress: normalizeProgress(job.progress),
      resultPath,
      resultRef,
      callerSessionId,
      workspaceRoot: workspace.workspaceRoot,
      workspaceKey: workspace.workspaceKey,
      declaredWorkspaceRoot: workspace.declaredWorkspaceRoot,
      declaredWorkspaceKey: workspace.declaredWorkspaceKey,
      taskId: asText(job.taskId ?? '').trim() || null,
      requestId: asText(job.requestId ?? '').trim() || null,
      createdAt: numberOrNull(job.createdAt),
      finishedAt: numberOrNull(job.finishedAt),
      resultAvailability: asText(job.resultAvailability ?? '').trim() || null,
      error: job.error === undefined ? null : cloneJson(job.error),
      updatedAt,
    };
  }

  /** @param {unknown} raw @param {unknown} fallbackJobId */
  #restoreDispatchRecord(raw, fallbackJobId) {
    const obj = toObj(raw);
    if (!obj) return null;
    // `workspaceRoot` 是归组后的注册根；还原时优先用 declaredWorkspaceRoot
    // 重新解析，确保原始子目录工作区与分组键在重启后都不丢失。
    const declared = asText(obj.declaredWorkspaceRoot ?? '').trim();
    return this.#buildDispatchRecord({
      ...obj,
      jobId: asText(obj.jobId ?? fallbackJobId ?? '').trim(),
      workspaceRoot: declared !== '' ? declared : obj.workspaceRoot,
    });
  }

  /** @param {Record<string, any>} prev @param {Record<string, any>} next */
  #mergeDispatchRecord(prev, next) {
    const prevUpdated = Number.isFinite(prev.updatedAt) ? prev.updatedAt : 0;
    const nextUpdated = Number.isFinite(next.updatedAt) ? next.updatedAt : 0;

    if (nextUpdated < prevUpdated) {
      // 旧快照只允许补齐缺失字段，绝不回退已完成状态/进度/结果引用。
      const merged = { ...prev };
      for (const key of [
        'resultPath',
        'callerSessionId',
        'workspaceRoot',
        'workspaceKey',
        'declaredWorkspaceRoot',
        'declaredWorkspaceKey',
        'action',
        'status',
        'taskId',
        'requestId',
        'progress',
        'provider',
        'resultAvailability',
      ]) {
        const missing =
          merged[key] === null || merged[key] === undefined || merged[key] === '';
        if (missing && next[key] !== null && next[key] !== undefined && next[key] !== '') {
          merged[key] = next[key];
        }
      }
      if (merged.finishedAt === null || merged.finishedAt === undefined) {
        if (next.finishedAt !== null && next.finishedAt !== undefined) {
          merged.finishedAt = next.finishedAt;
        }
      }
      if (merged.resultRef === null || merged.resultRef === undefined) {
        merged.resultRef = next.resultRef ? { ...next.resultRef } : { jobId: next.jobId, resultPath: null };
      } else if (
        (merged.resultRef.resultPath === null || merged.resultRef.resultPath === undefined) &&
        next.resultRef?.resultPath
      ) {
        merged.resultRef = { ...merged.resultRef, resultPath: next.resultRef.resultPath };
      }
      if (merged.error === null || merged.error === undefined) {
        if (next.error !== null && next.error !== undefined) merged.error = next.error;
      }
      merged.updatedAt = Math.max(prevUpdated, nextUpdated);
      return merged;
    }

    const merged = { ...prev };
    for (const [key, value] of Object.entries(next)) {
      if (key === 'resultRef') continue;
      if (value === null || value === undefined) continue;
      if (typeof value === 'string' && value === '' && merged[key] !== undefined) continue;
      if (key === 'status' && value === 'unknown' && merged.status && merged.status !== 'unknown') {
        continue;
      }
      merged[key] = value;
    }
    merged.resultRef = { ...(prev.resultRef || {}), ...(next.resultRef || {}) };
    if (!merged.resultRef.jobId) merged.resultRef.jobId = next.jobId;
    if (merged.resultPath) merged.resultRef.resultPath = merged.resultPath;
    else if (!merged.resultRef.resultPath) {
      merged.resultRef.resultPath = prev.resultRef?.resultPath ?? null;
    }
    merged.updatedAt = Math.max(prevUpdated, nextUpdated);
    return merged;
  }

  /**
   * 汇总 DSH 外派给 AGY / Codex 的任务历史。`source` 可为：
   *   - `JobRuntime` 实例（调用其 `listJobs()`）；
   *   - `{ ok, jobs: [...] }` / `{ jobs: [...] }` 列表回包；
   *   - 任务数组或单个任务摘要。
   *
   * 历史只增不减，结果引用独立可查。
   *
   * @param {unknown} source
   * @returns {{ ok: true, received: number, added: number, updated: number,
   *   unchanged: number, ignored: number, total: number, jobs: Record<string, any>[] }}
   */
  syncDispatchHistory(source) {
    const jobs = this.#extractJobs(source);
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let ignored = 0;
    let changed = false;
    for (const raw of jobs) {
      const next = this.#buildDispatchRecord(raw);
      if (!next) {
        ignored += 1;
        continue;
      }
      const prev = this.#dispatches.get(next.jobId);
      const merged = prev ? this.#mergeDispatchRecord(prev, next) : next;
      if (!prev) {
        added += 1;
        this.#dispatches.set(next.jobId, merged);
        changed = true;
      } else if (!sameJson(prev, merged)) {
        updated += 1;
        this.#dispatches.set(next.jobId, merged);
        changed = true;
      } else {
        unchanged += 1;
      }
    }
    if (changed) this.#persist();
    return {
      ok: true,
      received: jobs.length,
      added,
      updated,
      unchanged,
      ignored,
      total: this.#dispatches.size,
      jobs: this.listDispatchHistory(),
    };
  }

  /** `syncDispatchHistory` 的可读别名。 */
  syncDispatchedJobs(source) {
    return this.syncDispatchHistory(source);
  }

  /**
   * 查询外派历史（新到旧），支持按工作区 / 发起会话 / 状态 / 提供方筛选。
   * `status` 额外支持 `active` 与 `terminal` 聚合。
   *
   * @param {{ workspaceRoot?: string, callerSessionId?: string, status?: string,
   *   provider?: string, jobId?: string }} [filter]
   * @returns {Record<string, any>[]}
   */
  listDispatchHistory(filter = {}) {
    const opts = toObj(filter) || {};
    const workspaceText = asText(opts.workspaceRoot).trim();
    const workspaceKey = workspaceText === '' ? '' : normalizeSessionPath(workspaceText);
    const workspaceGroup = workspaceText === '' ? null : this.#matchRegisteredGroup(workspaceText);
    const callerSessionId = asText(opts.callerSessionId).trim();
    const provider = normalizeProvider(opts.provider);
    const status = asText(opts.status).trim().toLowerCase();
    const jobId = asText(opts.jobId).trim();
    const out = [];
    // A GET overlays current runtime jobs without changing persistent state or
    // leaving any uncommitted records for a subsequent preference write.
    const records = opts.source ? new Map(this.#dispatches) : this.#dispatches;
    if (opts.source) {
      for (const job of this.#extractJobs(opts.source)) {
        const next = this.#buildDispatchRecord(job);
        if (!next) continue;
        const previous = records.get(next.jobId);
        records.set(next.jobId, previous ? this.#mergeDispatchRecord(previous, next) : next);
      }
    }
    for (const record of records.values()) {
      if (hasOwn(opts, 'authorizedRoots') && !isSessionAuthorized(record, opts.authorizedRoots)) continue;
      if (workspaceKey !== '') {
        const keys = new Set([workspaceKey]);
        if (workspaceGroup !== null) keys.add(workspaceGroup.workspaceKey);
        if (!keys.has(record.workspaceKey) && !keys.has(record.declaredWorkspaceKey)) continue;
      }
      if (callerSessionId !== '' && record.callerSessionId !== callerSessionId) continue;
      if (provider !== '' && record.provider !== provider) continue;
      if (jobId !== '' && record.jobId !== jobId) continue;
      if (status !== '') {
        if (status === 'active') {
          if (!ACTIVE_STATUS_SET.has(record.status)) continue;
        } else if (status === 'terminal') {
          if (!TERMINAL_STATUS_SET.has(record.status)) continue;
        } else if (record.status !== status) {
          continue;
        }
      }
      out.push(cloneJson(record));
    }
    out.sort(
      (left, right) =>
        (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0) ||
        left.jobId.localeCompare(right.jobId),
    );
    return out;
  }

  /** `listDispatchHistory` 的别名。 */
  getDispatchHistory(filter = {}) {
    return this.listDispatchHistory(filter);
  }
}

export default BridgeSessionManager;
