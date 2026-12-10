/**
 * `unified-ledger.mjs` — 三厂统一用量与配额账本（Chunk P1-A）。
 *
 * 升级自 `dsh-codex-bridge/lib/usage-ledger.mjs`，对齐
 * `contracts/ledger-event.schema.json`：一行一个事件，事件是 **闭合** 的
 * （`additionalProperties: false`），所以写入前必须把字段裁剪到契约形状，
 * 绝不能把调用方的任意字段带进 JSONL。
 *
 * 5 维 token 口径固定：
 *   inputTokens            上游报告的总 prompt tokens
 *   cachedInputTokens      其中走缓存的部分
 *   uncachedInputTokens    max(0, input - cached)
 *   reasoningOutputTokens  隐藏推理 tokens（缺失记 0）
 *   outputTokens           可见 completion tokens
 *
 * 零外部依赖；仅 Node.js >= 22 内置模块。本文件不含任何本机绝对路径。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 账本默认文件名（落在 os.tmpdir()，运行时决定，不写死）。 */
export const DEFAULT_LEDGER_FILENAME = 'dsh-agy-codex-unified-ledger.jsonl';

/** 允许的用量归属方。 */
const USAGE_PROVIDERS = new Set(['agy', 'codex', 'dsh']);
/** 允许的配额归属方：dsh 本身没有订阅配额窗口。 */
const QUOTA_PROVIDERS = new Set(['agy', 'codex']);
/** 5 维 token 键。 */
const TOKEN_DIMENSIONS = Object.freeze([
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'reasoningOutputTokens',
  'outputTokens',
]);

const ROLLOUT_MAX_DEPTH = 10;
const ROLLOUT_FILE_RE = /\.jsonl$/i;

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/**
 * @param {Record<string, any>} source
 * @param {string[]} keys
 * @returns {unknown}
 */
function pick(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function toCount(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function toStrOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function toNullableCount(value) {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.trunc(numeric);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>|null}
 */
function toObjectOrNull(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toIsoTimestamp(value) {
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    const millis = numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
    return new Date(millis).toISOString();
  }
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ *
 * 归一化：token 与速率限制
 * ------------------------------------------------------------------ */

/**
 * 把各种来源的 usage 形状归一成 5 维 token（含 totalTokens）。
 *
 * 兼容 camelCase / snake_case / OpenAI 原生字段名。
 *
 * @param {unknown} usage
 * @returns {{
 *   inputTokens: number, cachedInputTokens: number, uncachedInputTokens: number,
 *   reasoningOutputTokens: number, outputTokens: number, totalTokens: number
 * }}
 */
export function normaliseUsage(usage) {
  const source = usage && typeof usage === 'object' ? usage : {};

  const inputTokens = toCount(
    pick(source, ['inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokens', 'input']),
  );
  const cachedInputTokens = toCount(
    pick(source, ['cachedInputTokens', 'cached_input_tokens', 'cached_tokens', 'cache_read_input_tokens']),
  );
  const outputTokens = toCount(
    pick(source, ['outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens', 'output']),
  );
  const reasoningOutputTokens = toCount(
    pick(source, [
      'reasoningOutputTokens',
      'reasoning_output_tokens',
      'reasoning_tokens',
      'reasoningTokens',
      'reasoning',
    ]),
  );

  const explicitUncached = pick(source, ['uncachedInputTokens', 'uncached_input_tokens']);
  const uncachedInputTokens =
    explicitUncached === undefined || explicitUncached === null
      ? Math.max(0, inputTokens - cachedInputTokens)
      : toCount(explicitUncached);

  const explicitTotal = pick(source, ['totalTokens', 'total_tokens']);
  const totalTokens =
    explicitTotal === undefined || explicitTotal === null ? inputTokens + outputTokens : toCount(explicitTotal);

  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    reasoningOutputTokens,
    outputTokens,
    totalTokens,
  };
}

/**
 * 归一化速率限制快照。
 *
 * 兼容 Codex 的 `{primary:{used_percent,resets_at}, secondary:{...}}` 形状与
 * 扁平的 `{primary_used_percent, ...}`。`resets_at` 为秒或毫秒时间戳（也接受 ISO）。
 *
 * @param {unknown} rateLimits
 * @returns {{
 *   primary5hPercent: number|null, primaryResetsAt: number|null,
 *   secondary7dPercent: number|null, secondaryResetsAt: number|null
 * }}
 */
export function normaliseRateLimits(rateLimits) {
  const source = rateLimits && typeof rateLimits === 'object' ? rateLimits : {};
  const primary = toObjectOrNull(source.primary) ?? source;
  const secondary = toObjectOrNull(source.secondary) ?? source;

  /** @param {Record<string, any>} holder @param {string[]} keys */
  const percent = (holder, keys) => {
    const raw = pick(holder, keys);
    if (raw === undefined || raw === null) return null;
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) return null;
    return Math.min(100, Math.max(0, numeric));
  };

  /** @param {Record<string, any>} holder @param {string[]} keys */
  const resetsAt = (holder, keys) => {
    const raw = pick(holder, keys);
    if (raw === undefined || raw === null) return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
    }
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  };

  return {
    primary5hPercent: percent(primary, ['used_percent', 'usedPercent', 'primary_used_percent', 'used_pct']),
    primaryResetsAt: resetsAt(primary, ['resets_at', 'resetsAt', 'reset_at', 'primary_resets_at', 'resets_in_seconds']),
    secondary7dPercent: percent(secondary, [
      'used_percent',
      'usedPercent',
      'secondary_used_percent',
      'used_pct',
    ]),
    secondaryResetsAt: resetsAt(secondary, [
      'resets_at',
      'resetsAt',
      'reset_at',
      'secondary_resets_at',
      'resets_in_seconds',
    ]),
  };
}

/* ------------------------------------------------------------------ *
 * Codex `--json` 事件流解析（批量 + 流式共用一套语法）
 * ------------------------------------------------------------------ */

/**
 * `codex --json` 事件语法的空累加器。
 *
 * @returns {{
 *   threadId: string, turnId: string, lastAgentMessage: string, messages: string[],
 *   usage: ReturnType<typeof normaliseUsage>|null,
 *   rateLimits: ReturnType<typeof normaliseRateLimits>|null,
 *   errors: string[], rawEventCount: number, eventCount: number,
 *   turnCompleted: boolean, stage: string
 * }}
 */
export function createCodexEventState() {
  return {
    threadId: '',
    turnId: '',
    lastAgentMessage: '',
    messages: [],
    usage: null,
    rateLimits: null,
    errors: [],
    rawEventCount: 0,
    eventCount: 0,
    turnCompleted: false,
    stage: '',
  };
}

/**
 * @param {Record<string, any>} state
 * @param {Record<string, any>} payload
 */
function applyTokenCount(state, payload) {
  const info = toObjectOrNull(payload.info) ?? {};
  const usageRaw =
    toObjectOrNull(info.total_token_usage) ??
    toObjectOrNull(info.last_token_usage) ??
    toObjectOrNull(payload.usage);
  if (usageRaw) state.usage = normaliseUsage(usageRaw);

  const rateLimitsRaw = toObjectOrNull(payload.rate_limits) ?? toObjectOrNull(payload.rateLimits);
  if (rateLimitsRaw) state.rateLimits = normaliseRateLimits(rateLimitsRaw);
}

/**
 * 把一个 `codex --json` 事件折叠进累加器。
 *
 * @param {Record<string, any>} event
 * @param {Record<string, any>} state
 */
function applyEvent(event, state) {
  const type = typeof event.type === 'string' ? event.type : '';

  if (type === 'thread.started' || type === 'thread_started') {
    const id = toStrOrNull(pick(event, ['thread_id', 'threadId']));
    if (id !== null) state.threadId = id;
    return;
  }
  if (type === 'turn.started' || type === 'turn_started') {
    const id = toStrOrNull(pick(event, ['turn_id', 'turnId']));
    if (id !== null) state.turnId = id;
    return;
  }
  if (type === 'turn.completed' || type === 'turn_completed') {
    state.turnCompleted = true;
    const payload = toObjectOrNull(event.payload) ?? {};
    const usageRaw = toObjectOrNull(event.usage) ?? toObjectOrNull(payload.usage);
    if (usageRaw) state.usage = normaliseUsage(usageRaw);
    const rateLimitsRaw = toObjectOrNull(pick(event, ['rate_limits', 'rateLimits'])) ?? toObjectOrNull(payload.rate_limits);
    if (rateLimitsRaw) state.rateLimits = normaliseRateLimits(rateLimitsRaw);
    return;
  }
  if (type === 'item.completed' || type === 'item_completed' || type === 'item.updated') {
    const item = toObjectOrNull(event.item) ?? toObjectOrNull((toObjectOrNull(event.payload) ?? {}).item) ?? {};
    if (item.type === 'agent_message' || item.type === 'assistant_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text !== '') {
        state.lastAgentMessage = text;
        state.messages.push(text);
      }
    }
    return;
  }
  if (type === 'event_msg' || type === 'event_message') {
    const payload = toObjectOrNull(event.payload) ?? {};
    if (payload.type === 'token_count') {
      applyTokenCount(state, payload);
      return;
    }
    if (payload.type === 'agent_message') {
      const message = typeof payload.message === 'string' ? payload.message : '';
      if (message !== '') {
        state.lastAgentMessage = message;
        state.messages.push(message);
      }
      return;
    }
    if (payload.type === 'error' && typeof payload.message === 'string') {
      state.errors.push(payload.message);
    }
    return;
  }
  if (type === 'token_count') {
    applyTokenCount(state, event);
    return;
  }
  if (type === 'error') {
    const message =
      toStrOrNull(event.message) ?? toStrOrNull((toObjectOrNull(event.payload) ?? {}).message) ?? 'unknown error';
    state.errors.push(message);
    return;
  }
  if (type === 'stage' || type === 'status') {
    const stage = toStrOrNull(event.stage) ?? toStrOrNull(event.message);
    if (stage !== null) state.stage = stage;
  }
}

/**
 * 喂一行原始文本。非 JSON 噪声会计数但永不致命。
 *
 * @param {Record<string, any>} state
 * @param {unknown} rawLine
 * @returns {boolean} 是否为可解析的 JSON 对象事件
 */
export function ingestCodexJsonlLine(state, rawLine) {
  if (!state || typeof state !== 'object') return false;
  if (typeof rawLine !== 'string') return false;
  const trimmed = rawLine.trim();
  if (trimmed === '') return false;

  state.rawEventCount = toCount(state.rawEventCount) + 1;

  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;

  state.eventCount = toCount(state.eventCount) + 1;
  applyEvent(event, state);
  return true;
}

/**
 * 批量解析 Codex `--json` 的 NDJSON 事件。
 *
 * @param {unknown} rawText
 * @returns {ReturnType<typeof createCodexEventState>}
 */
export function parseCodexJsonlEvents(rawText) {
  const state = createCodexEventState();
  if (typeof rawText !== 'string' || rawText.trim() === '') return state;
  for (const line of rawText.split(/\r?\n/)) ingestCodexJsonlLine(state, line);
  return state;
}

/**
 * 从某 thread 的 rollout 文件里读最后一个 `token_count` 快照。
 *
 * 只打开文件名包含 `threadId` 的 `.jsonl`；`auth.json` 之类凭据文件永不读取。
 *
 * @param {unknown} threadId
 * @param {{ codexHome?: string }} [options]
 * @returns {null|{
 *   usage: object|null, totalUsage: object|null, rateLimits: object|null, rolloutFile: string,
 *   tokenCountEventCount: number, tokenCountEvents: Array<{ turnId: string }>,
 *   turnIds: string[], lastTurnId: string, models: string[], model: string
 * }}
 */
export function readRolloutTokenSnapshot(threadId, options = {}) {
  if (typeof threadId !== 'string' || threadId.trim() === '') return null;
  const opts = options && typeof options === 'object' ? options : {};
  const codexHome =
    typeof opts.codexHome === 'string' && opts.codexHome.trim() !== ''
      ? opts.codexHome.trim()
      : path.join(os.homedir(), '.codex');

  const rolloutFiles = findRolloutFiles(path.join(codexHome, 'sessions'), threadId.trim(), 0);
  for (const rolloutFile of rolloutFiles) {
    const snapshot = scanRolloutFile(rolloutFile);
    if (snapshot === null) continue;
    return { ...snapshot, rolloutFile };
  }
  return null;
}

/**
 * @param {string} directory
 * @param {string} threadId
 * @param {number} depth
 * @param {string[]} [out]
 * @returns {string[]}
 */
function findRolloutFiles(directory, threadId, depth, out = []) {
  if (depth > ROLLOUT_MAX_DEPTH) return out;
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      findRolloutFiles(absolute, threadId, depth + 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!ROLLOUT_FILE_RE.test(entry.name)) continue;
    if (!entry.name.includes(threadId)) continue;
    out.push(absolute);
  }
  return out;
}

/**
 * @param {string} rolloutFile
 * @returns {object|null}
 */
function scanRolloutFile(rolloutFile) {
  let raw = '';
  try {
    raw = fs.readFileSync(rolloutFile, 'utf8');
  } catch {
    return null;
  }
  if (raw.trim() === '') return null;

  const state = createCodexEventState();
  let usage = null;
  let totalUsage = null;
  let rateLimits = null;
  let tokenCountEventCount = 0;
  const tokenCountEvents = [];
  const turnIds = [];
  const models = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;

    const model = toStrOrNull(event.model) ?? null;
    if (model !== null && !models.includes(model)) models.push(model);

    const type = typeof event.type === 'string' ? event.type : '';
    const payload = toObjectOrNull(event.payload) ?? {};

    if (type === 'turn_context') {
      const turnId = toStrOrNull(pick(payload, ['turn_id', 'turnId']));
      if (turnId !== null && !turnIds.includes(turnId)) turnIds.push(turnId);
      continue;
    }
    if (type === 'event_msg' && payload.type === 'token_count') {
      tokenCountEventCount += 1;
      const info = toObjectOrNull(payload.info) ?? {};
      const totalRaw = toObjectOrNull(info.total_token_usage);
      const lastRaw = toObjectOrNull(info.last_token_usage);
      if (totalRaw) {
        totalUsage = normaliseUsage(totalRaw);
        usage = totalUsage;
      } else if (lastRaw) {
        usage = normaliseUsage(lastRaw);
      }
      const rateLimitsRaw = toObjectOrNull(payload.rate_limits) ?? toObjectOrNull(payload.rateLimits);
      if (rateLimitsRaw) rateLimits = normaliseRateLimits(rateLimitsRaw);
      tokenCountEvents.push({ turnId: state.turnId });
      applyTokenCount(state, payload);
      continue;
    }
    if (type === 'turn.started' || type === 'turn_started') {
      const turnId = toStrOrNull(pick(event, ['turn_id', 'turnId'])) ?? toStrOrNull(pick(payload, ['turn_id', 'turnId']));
      if (turnId !== null) state.turnId = turnId;
      if (turnId !== null && !turnIds.includes(turnId)) turnIds.push(turnId);
      continue;
    }
    ingestCodexJsonlLine(state, trimmed);
  }

  if (tokenCountEventCount === 0 && !usage && !rateLimits) return null;

  return {
    usage,
    totalUsage: totalUsage ?? null,
    rateLimits: rateLimits ?? state.rateLimits ?? null,
    tokenCountEventCount,
    tokenCountEvents,
    turnIds,
    lastTurnId: turnIds.length > 0 ? turnIds[turnIds.length - 1] : state.turnId,
    models,
    model: models.length > 0 ? models[models.length - 1] : '',
  };
}

/* ------------------------------------------------------------------ *
 * 事件构造（严格裁剪到 schema 形状）
 * ------------------------------------------------------------------ */

/**
 * @param {Record<string, unknown>} entry
 * @returns {object} 闭合的 usageEvent
 */
function normaliseUsageEvent(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const nested = toObjectOrNull(source.usage);
  const nestedUsage = nested ? normaliseUsage(nested) : null;

  const provider = typeof source.provider === 'string' && USAGE_PROVIDERS.has(source.provider) ? source.provider : 'codex';

  const inputTokens = toCount(pick(source, ['inputTokens', 'input_tokens']) ?? nestedUsage?.inputTokens);
  const cachedInputTokens = toCount(
    pick(source, ['cachedInputTokens', 'cached_input_tokens']) ?? nestedUsage?.cachedInputTokens,
  );
  const outputTokens = toCount(pick(source, ['outputTokens', 'output_tokens']) ?? nestedUsage?.outputTokens);
  const reasoningOutputTokens = toCount(
    pick(source, ['reasoningOutputTokens', 'reasoning_output_tokens']) ?? nestedUsage?.reasoningOutputTokens,
  );

  const explicitUncached = pick(source, ['uncachedInputTokens', 'uncached_input_tokens']) ?? nestedUsage?.uncachedInputTokens;
  const uncachedInputTokens =
    explicitUncached === undefined || explicitUncached === null
      ? Math.max(0, inputTokens - cachedInputTokens)
      : toCount(explicitUncached);

  return {
    eventType: 'usage',
    provider,
    timestamp: toIsoTimestamp(pick(source, ['timestamp', 'observedAt', 'ts'])),
    threadId: toStrOrNull(pick(source, ['threadId', 'thread_id'])),
    turnId: toStrOrNull(pick(source, ['turnId', 'turn_id'])),
    taskId: toStrOrNull(pick(source, ['taskId', 'task_id'])),
    workspaceRoot: toStrOrNull(pick(source, ['workspaceRoot', 'workspace_root'])),
    mode: toStrOrNull(source.mode),
    phase: toStrOrNull(source.phase),
    model: toStrOrNull(source.model),
    requestedModel: toStrOrNull(pick(source, ['requestedModel', 'requested_model'])),
    tokenCountEventCount: toNullableCount(pick(source, ['tokenCountEventCount', 'token_count_event_count'])),
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    reasoningOutputTokens,
    outputTokens,
    elapsedMs: toCount(pick(source, ['elapsedMs', 'elapsed_ms'])),
    rateLimits: toObjectOrNull(pick(source, ['rateLimits', 'rate_limits'])),
  };
}

/**
 * @param {Record<string, unknown>} entry
 * @returns {object} 闭合的 quotaObservation
 */
function normaliseQuotaEvent(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const provider = typeof source.provider === 'string' && QUOTA_PROVIDERS.has(source.provider) ? source.provider : 'codex';
  const sourceLabel = toStrOrNull(source.source) ?? 'unified-ledger';

  return {
    eventType: 'quota',
    provider,
    timestamp: toIsoTimestamp(pick(source, ['timestamp', 'observedAt', 'ts'])),
    planType: toStrOrNull(pick(source, ['planType', 'plan_type'])),
    source: sourceLabel,
    window5h: toObjectOrNull(pick(source, ['window5h', 'window_5h'])),
    window7d: toObjectOrNull(pick(source, ['window7d', 'window_7d'])),
  };
}

/** @returns {Record<string, any>} */
function emptyBucket() {
  return {
    totalTurns: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
  };
}

/**
 * @param {Record<string, any>} bucket
 * @param {Record<string, any>} entry
 */
function accumulateBucket(bucket, entry) {
  bucket.totalTurns += 1;
  for (const dimension of TOKEN_DIMENSIONS) bucket[dimension] += toCount(entry[dimension]);
}

/* ------------------------------------------------------------------ *
 * 账本
 * ------------------------------------------------------------------ */

/**
 * 追加式 JSONL 统一账本（用量 + 配额）。
 */
export class UnifiedLedger {
  /**
   * @param {{ ledgerPath?: string }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.ledgerPath =
      typeof opts.ledgerPath === 'string' && opts.ledgerPath.trim() !== ''
        ? opts.ledgerPath.trim()
        : path.join(os.tmpdir(), DEFAULT_LEDGER_FILENAME);
  }

  /**
   * 通用写入：按 `eventType` 分派（缺省视为 usage）。
   *
   * @param {Record<string, unknown>} entry
   * @returns {object} 归一化后的事件（写入失败时附带 `writeError`）
   */
  record(entry = {}) {
    const source = entry && typeof entry === 'object' ? entry : {};
    return source.eventType === 'quota' ? this.recordQuota(source) : this.recordUsage(source);
  }

  /**
   * @param {Record<string, unknown>} entry
   * @returns {object} 闭合的 usageEvent
   */
  recordUsage(entry = {}) {
    return this.#append(normaliseUsageEvent(entry));
  }

  /**
   * @param {Record<string, unknown>} entry
   * @returns {object} 闭合的 quotaObservation
   */
  recordQuota(entry = {}) {
    return this.#append(normaliseQuotaEvent(entry));
  }

  /**
   * @param {object} event 已裁剪到契约形状的事件
   * @returns {object}
   */
  #append(event) {
    try {
      fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
      fs.appendFileSync(this.ledgerPath, `${JSON.stringify(event)}\n`, 'utf8');
      return event;
    } catch (error) {
      // 遥测永不打断主流程；失败内联暴露。
      return { ...event, writeError: error && error.message ? error.message : String(error) };
    }
  }

  /**
   * @param {{
   *   provider?: string, eventType?: string, workspaceRoot?: string, mode?: string,
   *   threadId?: string, taskId?: string, sinceMs?: number
   * }} [filter]
   * @returns {object[]}
   */
  readAll(filter = {}) {
    const opts = filter && typeof filter === 'object' ? filter : {};
    let raw = '';
    try {
      raw = fs.readFileSync(this.ledgerPath, 'utf8');
    } catch {
      return [];
    }

    const wantedProvider = typeof opts.provider === 'string' && opts.provider !== '' ? opts.provider : '';
    const wantedEventType = typeof opts.eventType === 'string' && opts.eventType !== '' ? opts.eventType : '';
    const wantedRoot =
      typeof opts.workspaceRoot === 'string' && opts.workspaceRoot.trim() !== '' ? opts.workspaceRoot.trim() : '';
    const wantedMode = typeof opts.mode === 'string' && opts.mode !== '' ? opts.mode : '';
    const wantedThreadId = typeof opts.threadId === 'string' && opts.threadId.trim() !== '' ? opts.threadId.trim() : '';
    const wantedTaskId = typeof opts.taskId === 'string' && opts.taskId.trim() !== '' ? opts.taskId.trim() : '';
    const sinceRaw = Number(opts.sinceMs);
    const sinceMs = Number.isFinite(sinceRaw) ? sinceRaw : null;

    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

      if (wantedProvider !== '' && parsed.provider !== wantedProvider) continue;
      // 历史行可能没有 eventType：按 usage 处理，避免旧账本整行被丢弃。
      if (wantedEventType !== '' && (parsed.eventType ?? 'usage') !== wantedEventType) continue;
      if (wantedMode !== '' && parsed.mode !== wantedMode) continue;
      if (wantedThreadId !== '' && parsed.threadId !== wantedThreadId) continue;
      if (wantedTaskId !== '' && parsed.taskId !== wantedTaskId) continue;
      if (wantedRoot !== '') {
        const entryRoot = typeof parsed.workspaceRoot === 'string' ? parsed.workspaceRoot : '';
        if (entryRoot === '' || !sameWorkspace(entryRoot, wantedRoot)) continue;
      }
      if (sinceMs !== null) {
        const at = Date.parse(parsed.timestamp);
        if (!Number.isFinite(at) || at < sinceMs) continue;
      }
      entries.push(parsed);
    }
    return entries;
  }

  /**
   * 汇总。只有 `eventType === 'usage'` 参与 turns/token 累计；
   * `eventType === 'quota'` 只更新 `latestQuotas[provider]`。
   *
   * @param {Parameters<UnifiedLedger['readAll']>[0]} [filter]
   * @returns {{
   *   totalTurns: number,
   *   byProvider: Record<string, ReturnType<typeof emptyBucket>>,
   *   byMode: Record<string, number>,
   *   byPhase: Record<string, number>,
   *   byModel: Record<string, ReturnType<typeof emptyBucket>>,
   *   totals: Record<string, number>,
   *   tokenCountEventCoverage: { recorded: number, missing: number, total: number, ratio: number, sum: number },
   *   latestQuotas: { agy: object|null, codex: object|null },
   *   latestRateLimits: object|null
   * }}
   */
  summarize(filter = {}) {
    const opts = filter && typeof filter === 'object' ? filter : {};
    // 用量与配额分成两次读取：配额是「最新快照」语义，不受调用方 eventType 过滤
    // 影响——否则 summarize({ eventType: 'usage' }) 会让 latestQuotas 永远是 null。
    const usageEntries = this.readAll({ ...opts, eventType: 'usage' });
    const quotaEntries = this.readAll({ ...opts, eventType: 'quota' });

    const byProvider = { agy: emptyBucket(), codex: emptyBucket(), dsh: emptyBucket() };
    const byMode = {};
    const byPhase = {};
    const byModel = {};
    const totals = {
      inputTokens: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      reasoningOutputTokens: 0,
      outputTokens: 0,
      cacheHitRate: 0,
      elapsedMs: 0,
    };
    const latestQuotas = { agy: null, codex: null };

    let totalTurns = 0;
    let latestRateLimits = null;
    let recordedTokenCountEvents = 0;
    let sumTokenCountEvents = 0;

    // 配额：同一 provider 只保留时间戳最新的一条快照。
    for (const entry of quotaEntries) {
      const provider = entry.provider === 'agy' || entry.provider === 'codex' ? entry.provider : '';
      if (provider === '') continue;
      const previous = latestQuotas[provider];
      const previousAt = previous ? Date.parse(previous.timestamp) : Number.NaN;
      const currentAt = Date.parse(entry.timestamp);
      if (previous === null || !Number.isFinite(previousAt) || !Number.isFinite(currentAt) || currentAt >= previousAt) {
        latestQuotas[provider] = entry;
      }
    }

    for (const entry of usageEntries) {
      totalTurns += 1;

      const provider = typeof entry.provider === 'string' && entry.provider !== '' ? entry.provider : 'codex';
      const providerKey = USAGE_PROVIDERS.has(provider) ? provider : 'codex';
      accumulateBucket(byProvider[providerKey], entry);

      const modeKey = typeof entry.mode === 'string' && entry.mode !== '' ? entry.mode : 'unknown';
      const phaseKey = typeof entry.phase === 'string' && entry.phase !== '' ? entry.phase : 'unknown';
      const modelKey = typeof entry.model === 'string' && entry.model !== '' ? entry.model : 'unknown';
      byMode[modeKey] = (byMode[modeKey] || 0) + 1;
      byPhase[phaseKey] = (byPhase[phaseKey] || 0) + 1;

      const modelBucket = byModel[modelKey] ?? emptyBucket();
      accumulateBucket(modelBucket, entry);
      byModel[modelKey] = modelBucket;

      // 缺失/历史值为 null：绝不当作 0 个事件统计。
      const tokenCountEventCount = toNullableCount(entry.tokenCountEventCount);
      if (tokenCountEventCount !== null) {
        recordedTokenCountEvents += 1;
        sumTokenCountEvents += tokenCountEventCount;
      }

      for (const dimension of TOKEN_DIMENSIONS) totals[dimension] += toCount(entry[dimension]);
      totals.elapsedMs += toCount(entry.elapsedMs);

      if (entry.rateLimits && typeof entry.rateLimits === 'object') latestRateLimits = entry.rateLimits;
    }

    totals.cacheHitRate = totals.inputTokens > 0 ? Number((totals.cachedInputTokens / totals.inputTokens).toFixed(4)) : 0;
    for (const bucket of Object.values(byProvider)) {
      bucket.cacheHitRate = bucket.inputTokens > 0 ? Number((bucket.cachedInputTokens / bucket.inputTokens).toFixed(4)) : 0;
    }
    for (const bucket of Object.values(byModel)) {
      bucket.cacheHitRate = bucket.inputTokens > 0 ? Number((bucket.cachedInputTokens / bucket.inputTokens).toFixed(4)) : 0;
    }

    const tokenCountEventCoverage = {
      recorded: recordedTokenCountEvents,
      missing: Math.max(0, totalTurns - recordedTokenCountEvents),
      total: totalTurns,
      ratio: totalTurns > 0 ? Number((recordedTokenCountEvents / totalTurns).toFixed(4)) : 0,
      sum: sumTokenCountEvents,
    };

    return {
      totalTurns,
      byProvider,
      byMode,
      byPhase,
      byModel,
      totals,
      tokenCountEventCoverage,
      latestQuotas,
      latestRateLimits,
    };
  }
}

/** 向后兼容别名：旧代码 import 的是 `UsageLedger`。 */
export { UnifiedLedger as UsageLedger };

/**
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function sameWorkspace(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const canonical = (value) => value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return canonical(left) === canonical(right);
}
