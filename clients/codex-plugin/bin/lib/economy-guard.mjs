/**
 * Codex 薄客户端「省流护栏」（P0-1）——零依赖纯函数模块，Node 20+。
 *
 * 定位：薄客户端在 stdio MCP 层替宿主桥做三件省流/省轮次的事：
 *   1. 记住「本次真正交付给模型的 messages[] 最大 seq」，下一轮自动带 sinceSeq；
 *   2. 给 dsh_context 注入默认 maxMessageChars（封顶单条正文），给 dsh_wait
 *      注入默认 waitMode: 'turn_end'；
 *   3. 对 still_running 回包做 liveTextPreview 去重/截尾，并在活跃时自动续等。
 *
 * 硬约束：
 *   - 绝不从 payload.lastSeq 推进游标（那只说明服务端位置，不代表模型看到了）；
 *   - 没有实际交付 messages[] 时绝不推进游标；
 *   - 纯函数风格（除显式传入的 state 外无副作用），不 import `dsh-plugin/`，
 *     保证 Codex 插件自包含性测试与独立复制运行；共享常量与 LRU 逻辑取自
 *     同目录 byte-identical 的 `./economy-core.mjs`。
 */

import {
  CURSOR_MAP_MAX_ENTRIES,
  LIVE_PREVIEW_MAX_CHARS,
  PREVIEW_HISTORY_MAX_ITEMS,
  touchLruEntry,
} from './economy-core.mjs';

export { CURSOR_MAP_MAX_ENTRIES, LIVE_PREVIEW_MAX_CHARS, PREVIEW_HISTORY_MAX_ITEMS };

/** 单次 MCP dsh_wait 调用（含自动续等）的总预算上限。 */
export const CLIENT_WAIT_TOTAL_BUDGET_MS = 240_000;
/** 第一次等待之后最多额外续等的次数。 */
export const CLIENT_WAIT_MAX_EXTRA_ATTEMPTS = 2;
/** agy_wait / dsh_create_session 客户端自动续等的总预算硬上限（不击穿 600s）。 */
export const AUTO_CONTINUE_TOTAL_BUDGET_CAP_MS = 600_000;
/** dsh_context 默认单条正文上限。 */
export const DEFAULT_CONTEXT_MAX_CHARS = 3000;

const DISABLE_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);
const CONTEXT_OFF_VALUES = new Set(['0', 'off', 'false', 'none']);

function readEnvRaw(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  return env[key];
}

function normalizedEnvValue(env, key) {
  const raw = readEnvRaw(env, key);
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().toLowerCase();
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeSid(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 是否允许自动带游标（sinceSeq）。`off`/`0`/`false`/`no`/`disabled` 关闭。
 *
 * @param {Record<string, unknown>} [env]
 * @returns {boolean}
 */
export function isAutoCursorEnabled(env = process.env) {
  const value = normalizedEnvValue(env, 'DSH_BRIDGE_CLIENT_AUTO_CURSOR');
  return !DISABLE_VALUES.has(value);
}

/**
 * `dsh_context` 默认 `maxMessageChars`。
 *
 * 未设或非法时返回 3000；显式 `0`/`off`/`false`/`none` 返回 0（关闭注入）；
 * 正整数返回对应上限。
 *
 * @param {Record<string, unknown>} [env]
 * @returns {number}
 */
export function resolveContextDefaultMaxChars(env = process.env) {
  const value = normalizedEnvValue(env, 'DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS');
  if (value === '') return DEFAULT_CONTEXT_MAX_CHARS;
  if (CONTEXT_OFF_VALUES.has(value)) return 0;
  if (/^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_CONTEXT_MAX_CHARS;
}

/**
 * 是否允许客户端自动续等（dsh_wait / agy_wait / dsh_create_session）。
 *
 * 兼容两个一键回退开关：`DSH_BRIDGE_CLIENT_AUTO_CONTINUE` 与
 * `DSH_BRIDGE_CODEX_AUTO_CONTINUE`；任一为 `off`/`0`/`false`/`no`/`disabled`
 * 即退回单段等待。
 *
 * @param {Record<string, unknown>} [env]
 * @returns {boolean}
 */
export function isAutoContinueEnabled(env = process.env) {
  const codex = normalizedEnvValue(env, 'DSH_BRIDGE_CODEX_AUTO_CONTINUE');
  if (DISABLE_VALUES.has(codex)) return false;
  const legacy = normalizedEnvValue(env, 'DSH_BRIDGE_CLIENT_AUTO_CONTINUE');
  return !DISABLE_VALUES.has(legacy);
}

function resolveCursorMapMaxEntries(env = process.env) {
  const raw = readEnvRaw(env, 'DSH_BRIDGE_CURSOR_MAP_MAX_ENTRIES');
  if (raw === undefined || raw === null) return CURSOR_MAP_MAX_ENTRIES;
  const value = String(raw).trim();
  if (/^[1-9][0-9]*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return CURSOR_MAP_MAX_ENTRIES;
}

function mapMaxEntriesFor(state) {
  if (
    state &&
    typeof state === 'object' &&
    Number.isSafeInteger(state.maxEntries) &&
    state.maxEntries > 0
  ) {
    return state.maxEntries;
  }
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  return resolveCursorMapMaxEntries(env);
}

function refreshMapEntry(map, key) {
  if (!(map instanceof Map) || !map.has(key)) return undefined;
  const value = map.get(key);
  touchLruEntry(map, key, value, map.size);
  return value;
}

function setBoundedMapEntry(map, key, value, maxEntries) {
  if (!(map instanceof Map)) return;
  if (map.has(key) && value === undefined) map.delete(key);
  const limit =
    Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : Number.MAX_SAFE_INTEGER;
  touchLruEntry(map, key, value, limit);
}

/** 进程级经济护栏状态（cursors: targetKey -> 最后交付 seq；lastPreviews: targetKey -> 上次预览）。 */
export function createEconomyState(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const explicit = toFiniteNumber(opts.maxEntries);
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  const maxEntries =
    explicit !== null && Number.isSafeInteger(explicit) && explicit > 0
      ? explicit
      : resolveCursorMapMaxEntries(env);
  const state = { cursors: new Map(), lastPreviews: new Map() };
  Object.defineProperty(state, 'maxEntries', {
    value: maxEntries,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return state;
}

/**
 * 批量等待里一个 target 的稳定游标键：sessionId 优先，其次 runId+chunkId、
 * askId / approvalId。只读 target 自身字段，不依赖位置下标，保证服务端返回
 * `results[]` 顺序变化时仍能各自推进 sinceSeq。
 *
 * @param {unknown} target
 * @returns {string}
 */
export function waitTargetKey(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return '';
  const sessionId = normalizeSid(target.sessionId);
  if (sessionId !== '') return sessionId;
  const chunkId = normalizeSid(target.chunkId);
  if (chunkId !== '') {
    const runId = normalizeSid(target.runId);
    return runId !== '' ? `chunk:${runId}:${chunkId}` : `chunk:${chunkId}`;
  }
  const askId = normalizeSid(target.askId);
  if (askId !== '') return `ask:${askId}`;
  const approvalId = normalizeSid(target.approvalId);
  if (approvalId !== '') return `approval:${approvalId}`;
  return '';
}

function collectDeliveredMaxSeq(payload) {
  let maxSeq = -Infinity;
  const lists = [];
  if (Array.isArray(payload.messages)) lists.push(payload.messages);
  if (
    payload.transcript &&
    typeof payload.transcript === 'object' &&
    Array.isArray(payload.transcript.messages)
  ) {
    lists.push(payload.transcript.messages);
  }
  for (const list of lists) {
    for (const message of list) {
      if (!message || typeof message !== 'object') continue;
      const seq = toFiniteNumber(message.seq);
      if (seq !== null && seq > maxSeq) maxSeq = seq;
    }
  }
  return maxSeq;
}

/**
 * 根据本次实际交付给模型的回包推进游标（单调递增）。
 *
 * 安全红线：
 *   - 绝不读取 `payload.lastSeq`；
 *   - 只有回包里真的带了 `messages[]`（`payload.messages` 或
 *     `payload.transcript.messages`）才会推进；
 *   - `still_running` / 普通 `dsh_context` 即使 `nextSeq` 增大也不推进。
 *
 * @param {{ cursors: Map<string, number>, lastPreviews: Map<string, string> }} state
 * @param {string} sessionId
 * @param {unknown} payload
 */
export function recordDeliveredCursor(state, sessionId, payload) {
  if (!state || typeof state !== 'object' || !(state.cursors instanceof Map)) return;
  const sid = normalizeSid(sessionId);
  if (sid === '') return;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  if (payload.ok === false) return;
  // A streamed answer can be the final message of the turn. Keep the
  // previous cursor until the host observes the turn ending.
  if (payload.running === true && payload.replyReceived !== true) return;

  const deliveredMaxSeq = collectDeliveredMaxSeq(payload);
  let candidate = -Infinity;

  if (payload.status === 'completed' || payload.replyReceived === true) {
    const nextSeq = toFiniteNumber(payload.nextSeq);
    candidate = nextSeq === null ? deliveredMaxSeq : Math.max(deliveredMaxSeq, nextSeq);
  } else if (deliveredMaxSeq > -Infinity) {
    candidate = deliveredMaxSeq;
  }

  if (!Number.isFinite(candidate) || candidate < 0) return;
  const previous = state.cursors.get(sid);
  const previousValue = typeof previous === 'number' && Number.isFinite(previous) ? previous : -1;
  setBoundedMapEntry(state.cursors, sid, Math.max(previousValue, candidate), mapMaxEntriesFor(state));
}

/**
 * 批量等待回包：按每个 target 独立推进已交付游标。
 *
 * 只消费 `results[]` 里真实交付给模型的 `messages[]`（或完成时的
 * `nextSeq`），仍然绝不读 `lastSeq`；每个 target 用 `waitTargetKey`
 * （sessionId / runId+chunkId / askId / approvalId）独立记账，互不覆盖。
 *
 * @param {{ cursors: Map<string, number> }} state
 * @param {unknown} payload
 */
export function recordBatchDeliveredCursors(state, payload) {
  if (!state || typeof state !== 'object' || !(state.cursors instanceof Map)) return;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  if (payload.ok === false) return;
  const results = Array.isArray(payload.results) ? payload.results : [];
  for (const item of results) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const key = waitTargetKey(item);
    if (key === '') continue;
    recordDeliveredCursor(state, key, item);
  }
}

/**
 * 为 `dsh_context` 准备请求参数（浅拷贝，不改入参）。
 *
 * @param {Record<string, unknown>} args
 * @param {{ cursors: Map<string, number> }} state
 * @param {Record<string, unknown>} [env]
 * @returns {Record<string, unknown>}
 */
export function prepareContextArgs(args, state, env = process.env) {
  const base = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  const sid = normalizeSid(base.sessionId);
  const cursors = state && typeof state === 'object' && state.cursors instanceof Map ? state.cursors : null;

  if (
    isAutoCursorEnabled(env) &&
    base.full !== true &&
    base.sinceSeq === undefined &&
    sid !== '' &&
    cursors &&
    cursors.has(sid)
  ) {
    base.sinceSeq = refreshMapEntry(cursors, sid);
  }

  const defaultMax = resolveContextDefaultMaxChars(env);
  if (
    base.full !== true &&
    base.maxMessageChars === undefined &&
    (sid !== '' || base.includeTranscript === true) &&
    defaultMax > 0
  ) {
    base.maxMessageChars = defaultMax;
  }

  return base;
}

/**
 * 为 `dsh_wait` 准备请求参数（浅拷贝，不改入参）。
 *
 * @param {Record<string, unknown>} args
 * @param {{ cursors: Map<string, number> }} state
 * @param {Record<string, unknown>} [env]
 * @returns {Record<string, unknown>}
 */
export function prepareWaitArgs(args, state, env = process.env) {
  const base = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  const sid = normalizeSid(base.sessionId);
  const cursors = state && typeof state === 'object' && state.cursors instanceof Map ? state.cursors : null;

  if (base.waitMode === undefined) base.waitMode = 'turn_end';

  const hasTargets = Array.isArray(base.targets) && base.targets.length > 0;
  if (
    !hasTargets &&
    isAutoCursorEnabled(env) &&
    base.full !== true &&
    base.sinceSeq === undefined &&
    sid !== '' &&
    cursors &&
    cursors.has(sid)
  ) {
    base.sinceSeq = refreshMapEntry(cursors, sid);
  }

  // 批量等待：逐个 target 注入自己独立的 sinceSeq（浅拷贝 target，不改入参）。
  if (hasTargets && isAutoCursorEnabled(env) && base.full !== true && cursors) {
    base.targets = base.targets.map((target) => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return target;
      const copy = { ...target };
      const key = waitTargetKey(copy);
      if (copy.full !== true && copy.sinceSeq === undefined && key !== '' && cursors.has(key)) {
        copy.sinceSeq = refreshMapEntry(cursors, key);
      }
      return copy;
    });
  }

  return base;
}

/**
 * 对 `dsh_wait` 回包做省流整形（在 `compactResponse` 之后调用）。
 *
 * - still_running 的 `liveTextPreview` 重复时省略；首次出现超过 240 字符截尾；
 * - completed 时清理该 session 的预览记录；
 * - `verbose: true` / `DSH_BRIDGE_VERBOSE_RESPONSE=1` / 非对象 / `ok === false` 原样返回。
 *
 * @param {unknown} payload
 * @param {{ lastPreviews: Map<string, string> }} state
 * @param {{ sessionId?: string, verbose?: boolean }} [options]
 * @returns {unknown}
 */
function messagesContainPreview(messages, preview) {
  if (!Array.isArray(messages)) return false;
  const needle = preview.trim();
  if (needle === '') return false;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (typeof message.text !== 'string') continue;
    const text = message.text.trim();
    if (text === needle || text.includes(needle)) return true;
  }
  return false;
}

function omitLiveTextPreview(entry) {
  const { liveTextPreview: _omitted, ...rest } = entry;
  return rest;
}

function shapeLiveTextPreview(entry, sid, previews, state) {
  const preview = entry.liveTextPreview;
  if (messagesContainPreview(entry.messages, preview)) return omitLiveTextPreview(entry);
  if (sid !== '' && previews) {
    const previous = refreshMapEntry(previews, sid);
    if (previous === preview) return omitLiveTextPreview(entry);
  }
  const shaped =
    preview.length > LIVE_PREVIEW_MAX_CHARS
      ? `…${preview.slice(-(LIVE_PREVIEW_MAX_CHARS - 1))}`
      : preview;
  if (sid !== '' && previews) {
    setBoundedMapEntry(previews, sid, preview, mapMaxEntriesFor(state));
  }
  return { ...entry, liveTextPreview: shaped };
}

export function shapeWaitResponse(payload, state, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.verbose === true) return payload;
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  if (env.DSH_BRIDGE_VERBOSE_RESPONSE === '1') return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (payload.ok === false) return payload;

  const previews =
    state && typeof state === 'object' && state.lastPreviews instanceof Map ? state.lastPreviews : null;

  if (Array.isArray(payload.results)) {
    const results = payload.results.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const itemKey = waitTargetKey(item) || normalizeSid(item.sessionId);
      if (item.status === 'completed') {
        if (itemKey !== '' && previews) previews.delete(itemKey);
        return item;
      }
      if (item.status !== 'still_running' || typeof item.liveTextPreview !== 'string') return item;
      return shapeLiveTextPreview(item, itemKey, previews, state);
    });
    return { ...payload, results };
  }

  const sid = normalizeSid(opts.sessionId || payload.sessionId) || waitTargetKey(payload);

  if (payload.status === 'completed') {
    if (sid !== '' && previews) previews.delete(sid);
    return payload;
  }

  if (payload.status !== 'still_running' || typeof payload.liveTextPreview !== 'string') return payload;

  return shapeLiveTextPreview(payload, sid, previews, state);
}

/**
 * 活跃 `still_running` 是否值得自动续等一次。
 *
 * @param {unknown} prevPayload 上一次回包（首次为 null/undefined）
 * @param {unknown} currPayload 本次回包
 * @param {{ attempt?: number, maxExtraAttempts?: number, remainingBudgetMs?: number }} [options]
 * @returns {boolean}
 */
export function shouldAutoContinueWait(prevPayload, currPayload, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.d2LongWaitActive === true) {
    if (!d2LongWaitBudgetAllows(opts)) return false;
    return d2LongWaitTargetActive(currPayload);
  }
  const maxExtraAttemptsRaw = toFiniteNumber(opts.maxExtraAttempts);
  const maxExtraAttempts =
    maxExtraAttemptsRaw === null ? CLIENT_WAIT_MAX_EXTRA_ATTEMPTS : maxExtraAttemptsRaw;
  const attempt = toFiniteNumber(opts.attempt);
  if (attempt === null || attempt >= maxExtraAttempts) return false;

  const remainingBudgetMs = toFiniteNumber(opts.remainingBudgetMs);
  if (remainingBudgetMs === null || remainingBudgetMs < 15_000) return false;

  if (
    !currPayload ||
    typeof currPayload !== 'object' ||
    Array.isArray(currPayload) ||
    currPayload.ok === false ||
    currPayload.status !== 'still_running'
  ) {
    return false;
  }
  if (currPayload.stalled === true) return false;

  if (prevPayload == null) {
    return (
      Number(currPayload.streamedChars) > 0 ||
      Boolean(currPayload.phase) ||
      Boolean(currPayload.lastActivityAt)
    );
  }

  const streamedProgress =
    Number(currPayload.streamedChars || 0) > Number(prevPayload.streamedChars || 0);
  const phaseProgress = Boolean(
    currPayload.phase && currPayload.phase !== prevPayload.phase,
  );
  const activityProgress = Boolean(
    currPayload.lastActivityAt && currPayload.lastActivityAt !== prevPayload.lastActivityAt,
  );
  return streamedProgress || phaseProgress || activityProgress;
}

/* ------------------------------------------------------------------ *
 * 批量等待（/bridge/wait-batch）自动续等
 *
 * 语义与单会话一致，但按 target 独立维护游标与交付状态：
 *   - 只在整个批次仍然活跃（每个 target 都是 still_running 且未 stalled）并且
 *     确实有新进展时续等；
 *   - 任一 target 出现 waiting_for_user / 审批 / 提问 / 终态 / 错误 / 失速，
 *     立刻停止续等把当前快照交给模型（秒回，空轮询归零）；
 *   - 多轮之间的新消息按 seq 去重合并、中间预览累积到 liveTextPreviews，
 *     绝不丢消息。
 * ------------------------------------------------------------------ */

function batchItemProgress(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { streamedChars: 0, phase: '', lastActivityAt: null, nextSeq: 0, messageCount: 0 };
  }
  return {
    streamedChars: Number(item.streamedChars) || 0,
    phase: typeof item.phase === 'string' ? item.phase : '',
    lastActivityAt: item.lastActivityAt === undefined ? null : item.lastActivityAt,
    nextSeq: Number(item.nextSeq) || 0,
    messageCount: Array.isArray(item.messages) ? item.messages.length : 0,
  };
}

/** 单个 target 是否触发「立即交还模型」：人工阻塞、审批/提问、终态或错误。 */
function batchItemNeedsImmediateReturn(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
  if (item.ok === false || item.failed === true) return true;
  if (item.blockedOnUserQuestion === true || item.status === 'waiting_for_user') return true;
  if (Number(item.pendingApprovalsCount) > 0 || Number(item.pendingAsksCount) > 0) return true;
  if (item.status === 'completed' || item.replyReceived === true) return true;
  if (item.status === 'incomplete' || item.status === 'failed' || item.status === 'error') return true;
  if (item.stalled === true || item.status === 'stalled') return true;
  if (item.timedOut === true) return true;
  return false;
}

/**
 * 批量 `still_running` 是否值得自动续等一次。
 *
 * @param {unknown} prevPayload 上一轮回包（首次为 null/undefined）
 * @param {unknown} currPayload 本轮回包
 * @param {{ attempt?: number, maxExtraAttempts?: number, remainingBudgetMs?: number }} [options]
 * @returns {boolean}
 */
export function shouldAutoContinueBatchWait(prevPayload, currPayload, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.d2LongWaitActive === true) {
    if (!d2LongWaitBudgetAllows(opts)) return false;
    if (!currPayload || typeof currPayload !== 'object' || Array.isArray(currPayload)) return false;
    if (currPayload.ok === false) return false;
    if (currPayload.blockedOnUserQuestion === true) return false;
    const results = Array.isArray(currPayload.results) ? currPayload.results : null;
    if (!results || results.length === 0) return false;
    for (const item of results) {
      if (!d2LongWaitTargetActive(item)) return false;
    }
    return true;
  }
  const maxExtraAttemptsRaw = toFiniteNumber(opts.maxExtraAttempts);
  const maxExtraAttempts =
    maxExtraAttemptsRaw === null ? CLIENT_WAIT_MAX_EXTRA_ATTEMPTS : maxExtraAttemptsRaw;
  const attempt = toFiniteNumber(opts.attempt);
  if (attempt === null || attempt >= maxExtraAttempts) return false;
  const remainingBudgetMs = toFiniteNumber(opts.remainingBudgetMs);
  if (remainingBudgetMs === null || remainingBudgetMs < 15_000) return false;

  if (!currPayload || typeof currPayload !== 'object' || Array.isArray(currPayload)) return false;
  if (currPayload.ok === false) return false;
  if (currPayload.blockedOnUserQuestion === true) return false;
  if (
    currPayload.waitStatus === 'error' ||
    currPayload.taskStatus === 'error' ||
    currPayload.status === 'waiting_for_user' ||
    currPayload.status === 'error' ||
    currPayload.status === 'failed'
  ) {
    return false;
  }
  const results = Array.isArray(currPayload.results) ? currPayload.results : null;
  if (!results || results.length === 0) return false;
  for (const item of results) {
    if (batchItemNeedsImmediateReturn(item)) return false;
    if (item.status !== 'still_running') return false;
  }

  if (prevPayload == null) {
    return results.some((item) => {
      const progress = batchItemProgress(item);
      return (
        progress.streamedChars > 0 ||
        progress.phase !== '' ||
        progress.lastActivityAt !== null ||
        progress.messageCount > 0 ||
        progress.nextSeq > 0
      );
    });
  }

  const prevResults = Array.isArray(prevPayload.results) ? prevPayload.results : [];
  const prevByKey = new Map();
  prevResults.forEach((item, index) => {
    const key = waitTargetKey(item) || `#${index}`;
    if (!prevByKey.has(key)) prevByKey.set(key, item);
  });
  for (let index = 0; index < results.length; index += 1) {
    const item = results[index];
    const key = waitTargetKey(item) || `#${index}`;
    const previous = prevByKey.get(key);
    const currentProgress = batchItemProgress(item);
    if (!previous) {
      if (
        currentProgress.streamedChars > 0 ||
        currentProgress.phase !== '' ||
        currentProgress.lastActivityAt !== null ||
        currentProgress.messageCount > 0 ||
        currentProgress.nextSeq > 0
      ) {
        return true;
      }
      continue;
    }
    const prevProgress = batchItemProgress(previous);
    if (currentProgress.streamedChars > prevProgress.streamedChars) return true;
    if (currentProgress.phase !== '' && currentProgress.phase !== prevProgress.phase) return true;
    if (
      currentProgress.lastActivityAt !== null &&
      currentProgress.lastActivityAt !== prevProgress.lastActivityAt
    ) {
      return true;
    }
    if (currentProgress.nextSeq > prevProgress.nextSeq) return true;
    if (currentProgress.messageCount > 0) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * agy_wait / dsh_create_session 客户端自动续等判定（共享原始 deadline）
 * ------------------------------------------------------------------ */

const CONTINUE_ACTIVE_TASK_STATUSES = new Set([
  'queued',
  'starting',
  'running',
  'finalizing',
]);

const CONTINUE_TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'timed_out',
  'orphaned',
  'steer_interrupted',
  'interrupted',
  'error',
  'stalled',
  'incomplete',
  'waiting_for_user',
  'waiting_input',
]);

const CONTINUE_TERMINAL_WAIT_STATUSES = new Set([
  'completed',
  'error',
  'stalled',
  'interrupted',
  'cancelled',
  'canceled',
  'failed',
  'steer_interrupted',
  'waiting_for_user',
]);

const CONTINUE_TERMINAL_RECEIPT_STATUSES = new Set([
  'urgent',
  'cancelled',
  'canceled',
  'failed',
  'completed',
]);

function statusText(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hasRunningEvidence(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.running === true) return true;
  const waitResult =
    payload.waitResult && typeof payload.waitResult === 'object' && !Array.isArray(payload.waitResult)
      ? payload.waitResult
      : null;
  const job =
    payload.job && typeof payload.job === 'object' && !Array.isArray(payload.job)
      ? payload.job
      : null;
  for (const source of [payload, waitResult, job]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    const status = statusText(source.status);
    const taskStatus = statusText(source.taskStatus);
    if (status === 'still_running') return true;
    if (CONTINUE_ACTIVE_TASK_STATUSES.has(status)) return true;
    if (CONTINUE_ACTIVE_TASK_STATUSES.has(taskStatus)) return true;
  }
  return false;
}

function remainingBudgetAllows(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.remainingBudgetMs === undefined) return true;
  const remaining = toFiniteNumber(opts.remainingBudgetMs);
  return remaining !== null && remaining > 0;
}

/* ------------------------------------------------------------------ *
 * D-2 long wait: no attempt cap, no progress requirement; continuation is
 * controlled by the locked budget and whether the target is still active.
 * ------------------------------------------------------------------ */

function d2LongWaitBudgetAllows(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.signalAborted === true) return false;
  if (opts.signal && opts.signal.aborted === true) return false;
  if (opts.cancelled === true) return false;

  let remaining = toFiniteNumber(opts.remainingBudgetMs);
  if (remaining === null) {
    const totalDeadline = toFiniteNumber(opts.totalDeadline);
    const now = toFiniteNumber(opts.now);
    if (totalDeadline !== null && now !== null) {
      remaining = totalDeadline - now;
    } else if (opts.effectiveWaitMs !== undefined) {
      remaining = toFiniteNumber(opts.effectiveWaitMs);
    }
  }
  if (remaining === null) return true;
  return remaining > 0;
}

/** True for terminal / stalled / human-blocking / cancelled D-2 targets. */
function d2LongWaitTargetStopped(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return true;
  if (payload.ok === false || payload.failed === true) return true;
  if (payload.error != null && payload.error !== false) return true;
  if (payload.stalled === true || payload.timedOut === true) return true;
  if (payload.blockedOnUserQuestion === true) return true;
  if (payload.replyReceived === true || payload.waitCompleted === true) return true;
  if (Number(payload.pendingApprovalsCount) > 0 || Number(payload.pendingAsksCount) > 0) return true;
  if (payload.steerInterrupted === true || payload.interrupted === true) return true;
  if (payload.cancelled === true || payload.canceled === true) return true;

  const status = statusText(payload.status);
  const waitStatus = statusText(payload.waitStatus);
  const taskStatus = statusText(payload.taskStatus);
  const receiptStatus = statusText(payload.receiptStatus);

  if (CONTINUE_TERMINAL_WAIT_STATUSES.has(status)) return true;
  if (CONTINUE_TERMINAL_WAIT_STATUSES.has(waitStatus)) return true;
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(status)) return true;
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(taskStatus)) return true;
  if (receiptStatus !== '') {
    if (receiptStatus === 'urgent') return true;
    if (receiptStatus !== 'still_running_budget' && receiptStatus !== 'timeout') return true;
  }
  return false;
}

function d2LongWaitTargetActive(payload) {
  if (d2LongWaitTargetStopped(payload)) return false;
  const status = statusText(payload.status);
  const waitStatus = statusText(payload.waitStatus);
  const taskStatus = statusText(payload.taskStatus);

  if (payload.running === true) return true;
  if (status === 'still_running' || waitStatus === 'still_running') return true;
  if (CONTINUE_ACTIVE_TASK_STATUSES.has(status)) return true;
  if (CONTINUE_ACTIVE_TASK_STATUSES.has(taskStatus)) return true;
  // A shard-level wait timeout against a live target is normal.
  if (waitStatus === 'timeout' && payload.running !== false) return true;
  return false;
}

/**
 * `agy_wait`（/bridge/peer/agy/wait）回包是否仍处于运行中、应在原始 deadline
 * 内继续等待：
 *   - 预算内超时且 job 仍在运行（`waitStatus === 'timeout'` + running/taskStatus
 *     活跃，或仅给出 timeout 而没有任何终态/非运行证据）；
 *   - `receiptStatus === 'still_running_budget'`；
 *   - 命中 completed/failed/cancelled/steer_interrupted/stalled/error 等终态立刻停止。
 *
 * @param {unknown} payload
 * @param {{ remainingBudgetMs?: number }} [options]
 * @returns {boolean}
 */
export function shouldAutoContinueAgyWait(payload, options = {}) {
  if (!remainingBudgetAllows(options)) return false;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.ok === false) return false;
  if (payload.steerInterrupted === true) return false;
  if (payload.failed === true || payload.blockedOnUserQuestion === true) return false;
  if (payload.settled === true) return false;
  if (typeof payload.cancelReason === 'string' && payload.cancelReason.trim() !== '') return false;

  const waitStatus = statusText(payload.waitStatus);
  const taskStatus = statusText(payload.taskStatus);
  const status = statusText(payload.status);
  const receiptStatus = statusText(payload.receiptStatus);

  if (CONTINUE_TERMINAL_WAIT_STATUSES.has(waitStatus)) return false;
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(taskStatus)) return false;
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(status)) return false;
  const jobStatus = statusText(
    payload.job && typeof payload.job === 'object' ? payload.job.status : '',
  );
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(jobStatus)) return false;

  if (receiptStatus !== '') {
    if (receiptStatus === 'still_running_budget') return true;
    if (receiptStatus !== 'timeout') return false;
  }

  if (hasRunningEvidence(payload)) return true;
  if (waitStatus === 'still_running') return true;
  if (
    waitStatus === 'timeout' &&
    taskStatus === '' &&
    status === '' &&
    jobStatus === '' &&
    payload.running !== false
  ) {
    return true;
  }
  return false;
}

/**
 * `dsh_create_session(waitTimeoutSec)` 首轮回包以及其后 `/bridge/wait` 回包
 * 是否仍应在原始 deadline 内继续等待同一个 session：
 *   - 首轮已拿到 sessionId 且 `waitCompleted !== true`；
 *   - `receiptStatus === 'still_running_budget'`，或预算内超时但仍 running；
 *   - 永不触发再次调用 `/bridge/session/create`（由调用方的续等循环保证）；
 *   - 命中 completed / urgent / cancelled / failed / waiting_for_user 等立刻停止。
 *
 * @param {unknown} payload
 * @param {{ remainingBudgetMs?: number, requireSessionId?: boolean }} [options]
 * @returns {boolean}
 */
export function shouldAutoContinueSessionWait(payload, options = {}) {
  if (!remainingBudgetAllows(options)) return false;
  const opts = options && typeof options === 'object' ? options : {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.ok === false) return false;
  if (payload.waitCompleted === true) return false;
  if (opts.requireSessionId === true && normalizeSid(payload.sessionId) === '') return false;
  if (payload.steerInterrupted === true) return false;
  if (payload.blockedOnUserQuestion === true) return false;
  if (payload.replyReceived === true) return false;

  const waitStatus = statusText(payload.waitStatus);
  const taskStatus = statusText(payload.taskStatus);
  const status = statusText(payload.status);
  const receiptStatus = statusText(payload.receiptStatus);

  if (CONTINUE_TERMINAL_WAIT_STATUSES.has(waitStatus)) return false;
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(taskStatus)) return false;
  if (CONTINUE_TERMINAL_TASK_STATUSES.has(status)) return false;
  if (CONTINUE_TERMINAL_RECEIPT_STATUSES.has(receiptStatus)) return false;
  if (receiptStatus === 'still_running_budget') return true;
  if (receiptStatus !== '' && receiptStatus !== 'timeout') return false;
  if (waitStatus === 'still_running' || status === 'still_running') return true;

  return hasRunningEvidence(payload);
}

function messageSeqOf(message) {
  if (!message || typeof message !== 'object') return null;
  return toFiniteNumber(message.seq);
}

/** 合并多轮 messages[]：有 seq 的按 seq 去重，没有 seq 的原样保留（宁可重复也不丢）。 */
function mergeMessageLists(messageLists) {
  const merged = [];
  const seenSeq = new Set();
  for (const list of messageLists) {
    if (!Array.isArray(list)) continue;
    for (const message of list) {
      const seq = messageSeqOf(message);
      if (seq !== null) {
        if (seenSeq.has(seq)) continue;
        seenSeq.add(seq);
      }
      merged.push(message);
    }
  }
  return merged;
}

function clipPreviewHistoryEntry(preview) {
  if (typeof preview !== 'string' || preview === '') return '';
  if (preview.length > LIVE_PREVIEW_MAX_CHARS) {
    return `…${preview.slice(-(LIVE_PREVIEW_MAX_CHARS - 1))}`;
  }
  return preview;
}

function mergePreviewHistory(items) {
  const previews = [];
  const seen = new Set();
  const appendPreview = (raw) => {
    const clipped = clipPreviewHistoryEntry(raw);
    if (clipped === '' || seen.has(clipped)) return;
    seen.add(clipped);
    previews.push(clipped);
  };
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.liveTextPreviews)) {
      for (const preview of item.liveTextPreviews) appendPreview(preview);
    }
    if (typeof item.liveTextPreview === 'string') appendPreview(item.liveTextPreview);
  }
  return previews.slice(-PREVIEW_HISTORY_MAX_ITEMS);
}

function collectMergedMessageList(merged) {
  const messages = [];
  if (Array.isArray(merged.messages)) messages.push(...merged.messages);
  if (
    merged.transcript &&
    typeof merged.transcript === 'object' &&
    Array.isArray(merged.transcript.messages)
  ) {
    messages.push(...merged.transcript.messages);
  }
  return messages;
}

function previewCoveredByMergedMessages(messages, preview) {
  if (messagesContainPreview(messages, preview)) return true;
  if (preview.startsWith('…') && preview.length > 1) {
    return messagesContainPreview(messages, preview.slice(1));
  }
  return false;
}

function applyMergedPreviewFields(merged, rounds) {
  const messages = collectMergedMessageList(merged);
  const previews = mergePreviewHistory(rounds).filter(
    (preview) => !previewCoveredByMergedMessages(messages, preview),
  );
  if (previews.length === 0) {
    delete merged.liveTextPreviews;
    delete merged.liveTextPreview;
    return merged;
  }
  merged.liveTextPreviews = previews;
  merged.liveTextPreview = previews[previews.length - 1];
  return merged;
}

function mergeSingleWaitPayloads(validRounds, last) {
  const merged = { ...last };
  const messageLists = validRounds.map((round) => round.messages).filter((list) => Array.isArray(list));
  if (messageLists.length > 0) merged.messages = mergeMessageLists(messageLists);
  const transcriptLists = validRounds
    .map((round) =>
      round.transcript && typeof round.transcript === 'object' && Array.isArray(round.transcript.messages)
        ? round.transcript.messages
        : null,
    )
    .filter((list) => Array.isArray(list));
  if (transcriptLists.length > 0) {
    const transcript = last.transcript && typeof last.transcript === 'object' ? last.transcript : {};
    merged.transcript = { ...transcript, messages: mergeMessageLists(transcriptLists) };
  }
  return applyMergedPreviewFields(merged, validRounds);
}

function mergeBatchWaitPayloads(validRounds, last) {
  const order = [];
  const itemsByKey = new Map();
  for (const round of validRounds) {
    if (!Array.isArray(round.results)) continue;
    round.results.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return;
      const key = waitTargetKey(item) || `#${index}`;
      if (!itemsByKey.has(key)) {
        order.push(key);
        itemsByKey.set(key, []);
      }
      itemsByKey.get(key).push(item);
    });
  }
  const results = [];
  for (const key of order) {
    const items = itemsByKey.get(key) || [];
    if (items.length === 0) continue;
    const latest = items[items.length - 1];
    const merged = { ...latest };
    const messageLists = items.map((item) => item.messages).filter((list) => Array.isArray(list));
    if (messageLists.length > 0) merged.messages = mergeMessageLists(messageLists);
    results.push(applyMergedPreviewFields(merged, items));
  }
  return { ...last, results };
}

/**
 * 合并自动续等多轮回包：以最后一轮状态为准，消息按 target 合并、预览累积。
 * 非对象 / 全部失败轮次返回 null。
 *
 * @param {unknown[]} rounds
 * @returns {Record<string, unknown>|null}
 */
export function mergeWaitPayloads(rounds) {
  const valid = Array.isArray(rounds)
    ? rounds.filter((payload) => payload && typeof payload === 'object' && !Array.isArray(payload) && payload.ok !== false)
    : [];
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];
  const last = valid[valid.length - 1];
  if (Array.isArray(last.results)) return mergeBatchWaitPayloads(valid, last);
  return mergeSingleWaitPayloads(valid, last);
}

/**
 * 续等前推进各 target 独立游标：只用本轮真实交付的 messages[]（完成时用
 * nextSeq），把 sinceSeq 写回对应 target 的浅拷贝，其它 target 保持原样。
 *
 * @param {{ cursors: Map<string, number> }} state
 * @param {Record<string, unknown>} payload 下一轮将发送的请求 payload
 * @param {unknown} deliveredPayload 本轮已收到并交付的回包
 * @returns {Record<string, unknown>}
 */
export function advanceBatchWaitCursors(state, payload, deliveredPayload) {
  const base = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const targets = Array.isArray(base.targets) ? base.targets : [];
  const next = {
    ...base,
    targets: targets.map((target) =>
      target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : target,
    ),
  };
  if (!state || typeof state !== 'object' || !(state.cursors instanceof Map)) return next;
  const before = new Map();
  for (const target of next.targets) {
    const key = waitTargetKey(target);
    if (key !== '') before.set(key, state.cursors.get(key));
  }
  recordBatchDeliveredCursors(state, deliveredPayload);
  for (const target of next.targets) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) continue;
    const key = waitTargetKey(target);
    if (key === '') continue;
    const after = state.cursors.get(key);
    if (after !== undefined && after !== before.get(key)) target.sinceSeq = after;
  }
  return next;
}

/* ------------------------------------------------------------------ *
 * 消息分页（P0 [201]）
 *
 * 模型可见输出有硬上限（客户端 MAX_RESULT_CHARS = 24000）。以前游标按
 * 截断前的 parsed 回包推进，而整包 JSON 随后被截断，导致：
 *   1. 多条消息时，被切掉的消息 seq 也被推进，后续 sinceSeq 永久跳过它们；
 *   2. 单条消息本身超限时被切在正文中间，游标却已越过它，后半段永久丢失。
 *
 * 这里在序列化之前按「完整消息」分页：
 *   - 页面只装能完整放进 maxChars 的消息；
 *   - 单条消息本身超过预算时，按字符 offset 切成连续片段，附
 *     `truncated / offset / nextOffset / originalChars`，调用方带
 *     `messageOffset` + `messageSeq` 续读；未读完前不推进该消息的 seq；
 *   - 服务端因 maxMessageChars 截断的消息（带 originalChars）同样按
 *     offset 续读，不把摘要当成全文交付；
 *   - 返回的 `delivered` 只含已完整交付的消息（且故意不带 completed /
 *     nextSeq），供 recordDeliveredCursor / recordBatchDeliveredCursors 使用。
 * ------------------------------------------------------------------ */

const SERVER_TRUNCATED_SUFFIX = '…[truncated]';
const BATCH_IDENTITY_KEYS = ['sessionId', 'runId', 'chunkId', 'askId', 'approvalId'];

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function collectMessageSlots(payload) {
  /** @type {{ kind: string, owner: Record<string, unknown>, list: unknown[] }[]} */
  const slots = [];
  if (Array.isArray(payload.results)) {
    for (const item of payload.results) {
      if (isPlainRecord(item) && Array.isArray(item.messages)) {
        slots.push({ kind: 'batch', owner: item, list: item.messages });
      }
    }
    return slots;
  }
  if (Array.isArray(payload.messages)) {
    slots.push({ kind: 'top', owner: payload, list: payload.messages });
  }
  if (isPlainRecord(payload.transcript) && Array.isArray(payload.transcript.messages)) {
    slots.push({ kind: 'transcript', owner: payload.transcript, list: payload.transcript.messages });
  }
  return slots;
}

function pickBatchIdentity(owner) {
  const out = {};
  for (const key of BATCH_IDENTITY_KEYS) {
    if (owner && owner[key] !== undefined) out[key] = owner[key];
  }
  return out;
}

function buildDeliveredPayload(original, slots, completeBySlot) {
  const delivered = { ok: true };
  if (Array.isArray(original.results)) {
    const byOwner = new Map();
    slots.forEach((slot, index) => {
      if (slot.kind === 'batch') byOwner.set(slot.owner, completeBySlot[index] || []);
    });
    delivered.results = original.results.map((item) => {
      if (!isPlainRecord(item)) return item;
      const copy = pickBatchIdentity(item);
      if (item.running === true) copy.running = true;
      copy.messages = byOwner.get(item) || [];
      return copy;
    });
    return delivered;
  }
  if (original.running === true) delivered.running = true;
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (slot.kind === 'top') delivered.messages = completeBySlot[index] || [];
    if (slot.kind === 'transcript') delivered.transcript = { messages: completeBySlot[index] || [] };
  }
  if (!Object.prototype.hasOwnProperty.call(delivered, 'messages')) delivered.messages = [];
  return delivered;
}

function describeMessageForPaging(message) {
  const obj = isPlainRecord(message) ? message : {};
  const rawText = typeof obj.text === 'string' ? obj.text : '';
  const declaredOriginal = toFiniteNumber(obj.originalChars);
  const serverTruncated =
    obj.truncated === true && declaredOriginal !== null && declaredOriginal > rawText.length;
  let usable = rawText;
  let total = rawText.length;
  let headOnly = false;
  if (serverTruncated) {
    if (usable.endsWith(SERVER_TRUNCATED_SUFFIX)) {
      usable = usable.slice(0, -SERVER_TRUNCATED_SUFFIX.length);
    }
    total = Math.max(declaredOriginal, usable.length);
    headOnly = usable.length < total;
  }
  return { usable, total, headOnly };
}

function buildChunkedMessage(message, chunkText, startOffset, total) {
  const out = { ...(isPlainRecord(message) ? message : {}) };
  out.text = chunkText;
  delete out.nextOffset;
  const end = startOffset + chunkText.length;
  const partial = end < total;
  out.originalChars = total;
  out.offset = startOffset;
  if (partial) {
    out.truncated = true;
    out.nextOffset = end;
  } else if (out.truncated === true) {
    delete out.truncated;
  }
  return out;
}

function measurePageWithCandidate(page, list, candidate) {
  list.push(candidate);
  const length = JSON.stringify(page).length;
  list.pop();
  return length;
}

function adjustSurrogateStart(text, start, length, total) {
  if (length <= 0 || start + length >= total) return length;
  const code = text.charCodeAt(start + length - 1);
  if (code >= 0xd800 && code <= 0xdbff) return length - 1;
  return length;
}

/**
 * 按 maxChars（JSON 字符预算）对回包里的消息分页，并返回只能用于推进游标的
 * `delivered` 副本。纯函数，不修改入参。
 *
 * options:
 *   - maxChars: JSON.stringify(payload).length 的上限。
 *   - messageSeq: 续读目标消息的 seq（可选；省略且 offset>0 时取首条消息）。
 *   - offset: 目标消息正文的起始字符偏移（默认 0）。
 *
 * @param {unknown} input
 * @param {{ maxChars?: number, messageSeq?: unknown, offset?: unknown }} [options]
 * @returns {{
 *   payload: unknown,
 *   delivered: Record<string, unknown>,
 *   truncated: boolean,
 *   empty: boolean,
 *   missingTarget: boolean,
 *   needsFullText: boolean,
 *   pending: null | { seq: number | null, offset: number, nextOffset: number, originalChars: number },
 *   messageSeq: number | null,
 *   offset: number,
 * }}
 */
export function paginateMessagePayload(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxCharsRaw = toFiniteNumber(opts.maxChars);
  const maxChars = maxCharsRaw !== null && maxCharsRaw > 0 ? Math.floor(maxCharsRaw) : Infinity;
  const requestedSeq = toFiniteNumber(opts.messageSeq);
  const requestedOffsetRaw = toFiniteNumber(opts.offset);
  const requestedOffset =
    requestedOffsetRaw !== null && requestedOffsetRaw > 0 ? Math.floor(requestedOffsetRaw) : 0;

  const baseResult = {
    payload: input,
    delivered: { ok: true, messages: [] },
    truncated: false,
    empty: true,
    missingTarget: false,
    needsFullText: false,
    pending: null,
    messageSeq: requestedSeq,
    offset: requestedOffset,
  };
  if (!isPlainRecord(input)) return baseResult;

  const original = input;
  const slots = collectMessageSlots(original);
  const page = cloneJson(original);
  const pageSlots = collectMessageSlots(page);
  for (const slot of pageSlots) slot.list.length = 0;

  const entries = [];
  for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
    const slot = slots[slotIndex];
    for (let index = 0; index < slot.list.length; index += 1) {
      entries.push({ slotIndex, message: slot.list[index] });
    }
  }
  const completeBySlot = slots.map(() => []);

  if (entries.length === 0) {
    const delivered = buildDeliveredPayload(original, slots, completeBySlot);
    return { ...baseResult, payload: page, delivered, empty: true };
  }

  let targetIndex = -1;
  if (requestedSeq !== null) {
    targetIndex = entries.findIndex(
      (entry) => toFiniteNumber(entry.message?.seq) === requestedSeq,
    );
    if (targetIndex === -1) {
      const delivered = buildDeliveredPayload(original, slots, completeBySlot);
      return {
        ...baseResult,
        payload: page,
        delivered,
        empty: true,
        missingTarget: true,
      };
    }
  } else if (requestedOffset > 0) {
    targetIndex = 0;
  }

  const startIndex = targetIndex === -1 ? 0 : targetIndex;
  let truncated = false;
  let includedAny = false;
  let pending = null;
  let needsFullText = false;

  for (let entryIndex = startIndex; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    const pageList = pageSlots[entry.slotIndex].list;
    const message = entry.message;
    const isTarget = entryIndex === targetIndex;
    const desc = describeMessageForPaging(message);
    const startOffset = isTarget && requestedOffset > 0 ? Math.min(requestedOffset, desc.total) : 0;
    const isPlainMessage = isPlainRecord(message);

    // Boundary: the requested offset is already at/after the end of the message.
    if (startOffset >= desc.total) {
      const candidate = buildChunkedMessage(
        isPlainMessage ? message : { text: '' },
        '',
        startOffset,
        desc.total,
      );
      const length = measurePageWithCandidate(page, pageList, candidate);
      if (length <= maxChars) {
        pageList.push(candidate);
        completeBySlot[entry.slotIndex].push(message);
        includedAny = true;
        continue;
      }
      truncated = true;
      break;
    }

    // Fast path: complete, unmodified message (no offset, not server-capped).
    if (startOffset === 0 && !desc.headOnly && isPlainMessage) {
      const candidate = cloneJson(message);
      const length = measurePageWithCandidate(page, pageList, candidate);
      if (length <= maxChars) {
        pageList.push(candidate);
        completeBySlot[entry.slotIndex].push(message);
        includedAny = true;
        continue;
      }
    } else if (startOffset > 0 && !desc.headOnly) {
      // Continuation: try to deliver the entire remainder in this page.
      const remainder = desc.usable.slice(startOffset);
      const candidate = buildChunkedMessage(
        isPlainMessage ? message : { text: '' },
        remainder,
        startOffset,
        desc.total,
      );
      const length = measurePageWithCandidate(page, pageList, candidate);
      if (length <= maxChars) {
        pageList.push(candidate);
        completeBySlot[entry.slotIndex].push(message);
        includedAny = true;
        continue;
      }
    } else if (desc.headOnly && startOffset === 0) {
      // Server-capped message: head is known but the tail needs a full re-fetch.
      const maxChunk = Math.min(desc.usable.length, desc.total);
      const candidate = buildChunkedMessage(
        isPlainMessage ? message : { text: '' },
        desc.usable.slice(0, maxChunk),
        0,
        desc.total,
      );
      const length = measurePageWithCandidate(page, pageList, candidate);
      if (length <= maxChars && maxChunk > 0) {
        pageList.push(candidate);
        truncated = true;
        pending = {
          seq: toFiniteNumber(message?.seq),
          offset: 0,
          nextOffset: maxChunk,
          originalChars: desc.total,
        };
        includedAny = true;
        break;
      }
    }

    // The complete message does not fit (or this is an inherently partial head).
    if (includedAny) {
      truncated = true;
      break;
    }

    // First message on the page cannot fit whole: split it at maxChars.
    const availableChars = Math.max(0, desc.usable.length - startOffset);
    const remainingChars = Math.max(0, desc.total - startOffset);
    const maxChunk = Math.min(availableChars, remainingChars);
    if (maxChunk <= 0) {
      needsFullText = desc.headOnly && startOffset < desc.total;
      truncated = true;
      break;
    }

    let lo = 0;
    let hi = maxChunk;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = buildChunkedMessage(
        isPlainMessage ? message : { text: '' },
        desc.usable.slice(startOffset, startOffset + mid),
        startOffset,
        desc.total,
      );
      if (measurePageWithCandidate(page, pageList, candidate) <= maxChars) lo = mid;
      else hi = mid - 1;
    }
    let chunkLength = adjustSurrogateStart(desc.usable, startOffset, lo, desc.total);
    while (chunkLength > 0) {
      const candidate = buildChunkedMessage(
        isPlainMessage ? message : { text: '' },
        desc.usable.slice(startOffset, startOffset + chunkLength),
        startOffset,
        desc.total,
      );
      if (measurePageWithCandidate(page, pageList, candidate) <= maxChars) break;
      chunkLength -= 1;
    }
    if (chunkLength <= 0) {
      needsFullText = desc.headOnly && startOffset < desc.total;
      truncated = true;
      break;
    }
    const chunkText = desc.usable.slice(startOffset, startOffset + chunkLength);
    const candidate = buildChunkedMessage(
      isPlainMessage ? message : { text: '' },
      chunkText,
      startOffset,
      desc.total,
    );
    pageList.push(candidate);
    includedAny = true;
    const end = startOffset + chunkLength;
    if (end < desc.total) {
      truncated = true;
      pending = {
        seq: toFiniteNumber(message?.seq),
        offset: startOffset,
        nextOffset: end,
        originalChars: desc.total,
      };
      break;
    }
    completeBySlot[entry.slotIndex].push(message);
  }

  if (!includedAny && entries.slice(startIndex).length > 0 && !pending) truncated = true;

  const delivered = buildDeliveredPayload(original, slots, completeBySlot);
  return {
    payload: page,
    delivered,
    truncated,
    empty: false,
    missingTarget: false,
    needsFullText,
    pending,
    messageSeq: requestedSeq,
    offset: requestedOffset,
  };
}

export default {
  CLIENT_WAIT_TOTAL_BUDGET_MS,
  CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
  AUTO_CONTINUE_TOTAL_BUDGET_CAP_MS,
  LIVE_PREVIEW_MAX_CHARS,
  DEFAULT_CONTEXT_MAX_CHARS,
  PREVIEW_HISTORY_MAX_ITEMS,
  CURSOR_MAP_MAX_ENTRIES,
  isAutoCursorEnabled,
  resolveContextDefaultMaxChars,
  isAutoContinueEnabled,
  shouldAutoContinueAgyWait,
  shouldAutoContinueSessionWait,
  createEconomyState,
  waitTargetKey,
  recordDeliveredCursor,
  recordBatchDeliveredCursors,
  prepareContextArgs,
  prepareWaitArgs,
  shapeWaitResponse,
  shouldAutoContinueWait,
  shouldAutoContinueBatchWait,
  mergeWaitPayloads,
  advanceBatchWaitCursors,
  paginateMessagePayload,
};
