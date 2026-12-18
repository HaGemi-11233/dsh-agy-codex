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

/** 进程级经济护栏状态（cursors: sessionId -> 最后交付 seq；lastPreviews: sessionId -> 上次预览）。 */
export function createEconomyState() {
  return { cursors: new Map(), lastPreviews: new Map() };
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
      const itemSid = normalizeSid(item.sessionId);
      if (item.status === 'completed') {
        if (itemSid !== '' && previews) previews.delete(itemSid);
        return item;
      }
      if (item.status !== 'still_running' || typeof item.liveTextPreview !== 'string') return item;
      return shapeLiveTextPreview(item, itemSid, previews);
    });
    return { ...payload, results };
  }

  const sid = normalizeSid(opts.sessionId || payload.sessionId);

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

export default {
  CLIENT_WAIT_TOTAL_BUDGET_MS,
  CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
  LIVE_PREVIEW_MAX_CHARS,
  DEFAULT_CONTEXT_MAX_CHARS,
  isAutoCursorEnabled,
  resolveContextDefaultMaxChars,
  isAutoContinueEnabled,
  createEconomyState,
  recordDeliveredCursor,
  prepareContextArgs,
  prepareWaitArgs,
  shapeWaitResponse,
  shouldAutoContinueWait,
};
