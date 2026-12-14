/**
 * 回包稀疏化（默认开启）——零依赖纯函数，Node 20+。
 *
 * 定位：薄客户端把宿主桥的 HTTP/JSON 回包原样塞回模型上下文时，其中大量字段是
 * 「人看没用、机器已知」的噪声（默认否定布尔、零值计数、内部路由/耗时诊断）。
 * 本模块只做**无损语义裁剪**：默认值、内部元数据、重复状态一律省略；真正携带
 * 信息（非默认值、排障字段、业务字段）全部保留。
 *
 * 两条硬约束：
 *   1. 错误态（`ok === false`）保守裁剪：只掉 null 噪声与 `_timing`，排障所需的
 *      `code` / `status` / `error` / `stderr` / `stdout` / `body` / `reason` /
 *      `candidates` 一个都不动。判定按**每个对象自身的 `ok`**，不向下继承。
 *   2. 纯函数：绝不修改入参，返回新对象树；`verbose` 时按原引用返回入参。
 *
 * 与 `dsh-plugin/lib/core/sparse-response.mjs`（S1）的冻结规则完全一致，并与另一
 * 端插件里的同名模块字节级同构：两个薄客户端会被分别复制到各自家目录独立运行，
 * 严禁互相 import，也不 import `dsh-plugin/` 下任何文件。一致性由
 * `tests/p1-mcp-sparse-response.test.mjs` 比对。
 */

/** 打开完整回包的环境变量：`1` / `true`（大小写与首尾空白不敏感）。 */
export const VERBOSE_RESPONSE_ENV = 'DSH_BRIDGE_VERBOSE_RESPONSE';

/** 环境变量里视为「开启 verbose」的取值。 */
const VERBOSE_VALUES = new Set(['1', 'true']);

/** 正常态下恒省略的内部诊断/路由元数据（`_route`/`_scope` 由客户端压缩后再挂回）。 */
const ALWAYS_DROP_KEYS = new Set([
  '_timing',
  '_route',
  '_scope',
  'traceId',
  'sinceSeqUsed',
  'sinceSeqSource',
  'messagesMode',
  'roles',
  'hostMethod',
  'promptTransport',
  'transport',
  'method',
  'source',
  'waitMode',
]);

/** 默认否定布尔：只在 `=== false` 时省略，`true` 一定保留。 */
const FALSY_NOISE_KEYS = new Set([
  'stalled',
  'timedOut',
  'degraded',
  'reused',
  'merged',
  'clamped',
  'truncated',
  'compacted',
  'isNormalTimeout',
  'duplicate',
  'queued',
  'running',
  'replyReceived',
  'promptSent',
  'accepted',
]);

/** 零值噪声计数：只在 `=== 0` 时省略；`exitCode`/`nextSeq`/`lastSeq`/`messageCount`/`total` 永不按零裁剪。 */
const ZERO_NOISE_KEYS = new Set([
  'pendingApprovalsCount',
  'pendingAsksCount',
  'omittedIntermediateCount',
  'omittedCount',
]);

/** null / undefined 噪声（正常态省略）。 */
const NULL_NOISE_KEYS = new Set(['ask', 'approval', 'activeToolName', 'error', 'reason', 'clampReason', 'wakeReason']);

/** 错误态下允许省略的空值键：仅这些，且仅当值为 null/undefined。 */
const ERROR_NULL_NOISE_KEYS = new Set(['ask', 'approval', 'activeToolName']);

/** 空串噪声（正常态省略）。 */
const EMPTY_STRING_NOISE_KEYS = new Set(['code', 'clampReason', 'reason', 'workspaceId', 'threadOrConvId', 'taskId']);

/** 空数组噪声（正常态省略）。 */
const EMPTY_ARRAY_NOISE_KEYS = new Set(['notes', 'promptNotes', 'warnings', 'errors']);

/** 仅当 `clamped !== true && timedOut !== true` 时才省略的预算/耗时冗余字段。 */
const BUDGET_NOISE_KEYS = new Set([
  'requestedWaitMs',
  'effectiveWaitMs',
  'stallTimeoutMs',
  'timeoutMs',
  'maxConcurrency',
  'wakeReason',
  'elapsedMs',
]);

/** `messages[].meta` 里视为「常规记账」的键：只含这些时整块 meta 省掉。 */
const ROUTINE_META_KEYS = new Set(['source', 'final', 'mode', 'role', 'kind', 'at', 'seq', 'ts', 'index', 'part', 'type']);

/** 内部计时键：任何姿态下都不回传。 */
const TIMING_KEY = '_timing';

/**
 * 解析要读的环境变量袋：显式 `options.env` 优先（测试用），否则 `process.env`。
 *
 * @param {unknown} options
 * @returns {Record<string, unknown>|null}
 */
function resolveEnv(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const supplied = opts.env;
  if (supplied && typeof supplied === 'object') return supplied;
  return typeof process !== 'undefined' && process.env && typeof process.env === 'object' ? process.env : null;
}

/**
 * 是否要求完整回包：`options.verbose === true`，或环境变量为 `1` / `true`。
 *
 * @param {{ verbose?: boolean, env?: Record<string, unknown> }} [options]
 * @returns {boolean}
 */
export function isVerboseResponse(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.verbose === true) return true;
  const env = resolveEnv(opts);
  if (!env) return false;
  const raw = env[VERBOSE_RESPONSE_ENV];
  if (typeof raw !== 'string') return false;
  return VERBOSE_VALUES.has(raw.trim().toLowerCase());
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 重建一个值：数组逐项映射，纯记录进裁剪，其余（原始值、类实例）原样返回。
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function compactValue(value) {
  if (Array.isArray(value)) return value.map((item) => compactValue(item));
  if (isPlainRecord(value)) return compactRecord(value);
  return value;
}

/**
 * 一段 meta 是否只是常规记账（不含正文）。
 *
 * @param {unknown} meta
 * @returns {boolean}
 */
function isRoutineMeta(meta) {
  if (!isPlainRecord(meta)) return false;
  return Object.keys(meta).every((key) => ROUTINE_META_KEYS.has(key));
}

/**
 * `messages[]` 瘦身：先摘掉常规 meta，再逐条裁剪。
 *
 * @param {unknown[]} list
 * @returns {unknown[]}
 */
function compactMessages(list) {
  return list.map((item) => {
    if (!isPlainRecord(item)) return compactValue(item);
    if (!Object.prototype.hasOwnProperty.call(item, 'meta') || !isRoutineMeta(item.meta)) {
      return compactRecord(item);
    }
    /** @type {Record<string, unknown>} */
    const rest = {};
    for (const key of Object.keys(item)) {
      if (key === 'meta') continue;
      rest[key] = item[key];
    }
    return compactRecord(rest);
  });
}

/**
 * 裁剪一个纯记录对象。错误对象走保守姿态，其余走稀疏姿态；入参永不修改。
 *
 * @param {Record<string, unknown>} record
 * @returns {Record<string, unknown>}
 */
function compactRecord(record) {
  const failing = record.ok === false;
  const status = typeof record.status === 'string' ? record.status : '';
  const keepBudget = record.clamped === true || record.timedOut === true;
  /** @type {Record<string, unknown>} */
  const out = {};

  for (const key of Object.keys(record)) {
    const value = record[key];

    // ---- 错误姿态：除明显 null 噪声外全部保留 ----
    if (failing) {
      if (key === TIMING_KEY) continue;
      if ((value === null || value === undefined) && ERROR_NULL_NOISE_KEYS.has(key)) continue;
      out[key] = compactValue(value);
      continue;
    }

    // ---- 正常姿态：稀疏 ----
    if (ALWAYS_DROP_KEYS.has(key)) continue;
    if (value === false && FALSY_NOISE_KEYS.has(key)) continue;
    if (value === 0 && ZERO_NOISE_KEYS.has(key)) continue;
    if ((value === null || value === undefined) && NULL_NOISE_KEYS.has(key)) continue;
    if (value === '' && (EMPTY_STRING_NOISE_KEYS.has(key) || key === 'stderr')) continue;
    if (Array.isArray(value) && value.length === 0 && EMPTY_ARRAY_NOISE_KEYS.has(key)) continue;
    if (!keepBudget && BUDGET_NOISE_KEYS.has(key)) continue;

    // 重复状态：只在真的分叉时保留。
    if (key === 'waitStatus' && status !== '' && (value === status || status === 'completed')) continue;
    if (key === 'taskStatus' && status !== '' && (value === status || status === 'completed')) continue;

    if (key === 'messages' && Array.isArray(value)) {
      out[key] = compactMessages(value);
      continue;
    }

    out[key] = compactValue(value);
  }

  return out;
}

/**
 * 返回面向模型的回包形态。
 *
 * - `{ verbose: true }` 或 `DSH_BRIDGE_VERBOSE_RESPONSE=1` → 原引用返回入参；
 * - 否则 → 重新构建的递归裁剪副本。
 *
 * @template T
 * @param {T} payload
 * @param {{ verbose?: boolean, env?: Record<string, unknown> }} [options]
 * @returns {T}
 */
export function compactResponse(payload, options = {}) {
  if (isVerboseResponse(options)) return payload;
  return /** @type {T} */ (compactValue(payload));
}

export default { VERBOSE_RESPONSE_ENV, isVerboseResponse, compactResponse };
