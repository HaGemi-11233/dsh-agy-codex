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
 *     保证 Codex 插件自包含性测试与独立复制运行。
 */

/** 单次 MCP dsh_wait 调用（含自动续等）的总预算上限。 */
export const CLIENT_WAIT_TOTAL_BUDGET_MS = 240_000;
/** 第一次等待之后最多额外续等的次数。 */
export const CLIENT_WAIT_MAX_EXTRA_ATTEMPTS = 2;
/** still_running.liveTextPreview 回传给模型的最大字符数。 */
export const LIVE_PREVIEW_MAX_CHARS = 240;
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
 * 是否允许 dsh_wait 在活跃 still_running 时自动续等。
 *
 * @param {Record<string, unknown>} [env]
 * @returns {boolean}
 */
export function isAutoContinueEnabled(env = process.env) {
  const value = normalizedEnvValue(env, 'DSH_BRIDGE_CLIENT_AUTO_CONTINUE');
  return !DISABLE_VALUES.has(value);
}

/** 进程级经济护栏状态（cursors: targetKey -> 最后交付 seq；lastPreviews: targetKey -> 上次预览）。 */
export function createEconomyState() {
  return { cursors: new Map(), lastPreviews: new Map() };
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
  state.cursors.set(sid, Math.max(previousValue, candidate));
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
    base.sinceSeq = cursors.get(sid);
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
    base.sinceSeq = cursors.get(sid);
  }

  // 批量等待：逐个 target 注入自己独立的 sinceSeq（浅拷贝 target，不改入参）。
  if (hasTargets && isAutoCursorEnabled(env) && base.full !== true && cursors) {
    base.targets = base.targets.map((target) => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return target;
      const copy = { ...target };
      const key = waitTargetKey(copy);
      if (copy.full !== true && copy.sinceSeq === undefined && key !== '' && cursors.has(key)) {
        copy.sinceSeq = cursors.get(key);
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

function shapeLiveTextPreview(entry, sid, previews) {
  const preview = entry.liveTextPreview;
  if (messagesContainPreview(entry.messages, preview)) return omitLiveTextPreview(entry);
  if (sid !== '' && previews && previews.get(sid) === preview) return omitLiveTextPreview(entry);
  if (sid !== '' && previews) previews.set(sid, preview);
  const shaped =
    preview.length > LIVE_PREVIEW_MAX_CHARS
      ? `…${preview.slice(-(LIVE_PREVIEW_MAX_CHARS - 1))}`
      : preview;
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
      return shapeLiveTextPreview(item, itemKey, previews);
    });
    return { ...payload, results };
  }

  const sid = normalizeSid(opts.sessionId || payload.sessionId) || waitTargetKey(payload);

  if (payload.status === 'completed') {
    if (sid !== '' && previews) previews.delete(sid);
    return payload;
  }

  if (payload.status !== 'still_running' || typeof payload.liveTextPreview !== 'string') return payload;

  return shapeLiveTextPreview(payload, sid, previews);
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

function mergePreviewHistory(items) {
  const previews = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.liveTextPreviews)) {
      for (const preview of item.liveTextPreviews) {
        if (typeof preview === 'string' && preview !== '' && !previews.includes(preview)) {
          previews.push(preview);
        }
      }
    }
    if (
      typeof item.liveTextPreview === 'string' &&
      item.liveTextPreview !== '' &&
      !previews.includes(item.liveTextPreview)
    ) {
      previews.push(item.liveTextPreview);
    }
  }
  return previews;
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
  const previews = mergePreviewHistory(validRounds);
  if (previews.length > 0) merged.liveTextPreviews = previews;
  if (typeof merged.liveTextPreview !== 'string' || merged.liveTextPreview === '') {
    const lastPreview = previews.length > 0 ? previews[previews.length - 1] : '';
    if (lastPreview !== '') merged.liveTextPreview = lastPreview;
  }
  return merged;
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
    const previews = mergePreviewHistory(items);
    if (previews.length > 0) merged.liveTextPreviews = previews;
    if (typeof merged.liveTextPreview !== 'string' || merged.liveTextPreview === '') {
      const lastPreview = previews.length > 0 ? previews[previews.length - 1] : '';
      if (lastPreview !== '') merged.liveTextPreview = lastPreview;
    }
    results.push(merged);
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

export default {
  CLIENT_WAIT_TOTAL_BUDGET_MS,
  CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
  LIVE_PREVIEW_MAX_CHARS,
  DEFAULT_CONTEXT_MAX_CHARS,
  isAutoCursorEnabled,
  resolveContextDefaultMaxChars,
  isAutoContinueEnabled,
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
};
