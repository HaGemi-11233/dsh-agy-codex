/**
 * `sqlite-ledger.mjs` — 三端统一 Append-Only Delta SQLite 账本。
 *
 * 基于 Node.js >= 22 内置 `node:sqlite` 的 `DatabaseSync`，零外部依赖。
 * 单次模型请求是最小粒度（`request_deltas`），另设配额快照表
 * （`quota_snapshots`）。账本严格 Append-Only：只提供 INSERT / SELECT
 * 业务 API，并在数据库层用触发器拒绝 UPDATE / DELETE。
 *
 * 遥测写入永不打断主流程：`recordRequestDelta` 出错时返回
 * `{ ...normalized, writeError }`，不抛异常。
 *
 * 本文件不含任何本机绝对路径；默认库文件落在 `os.tmpdir()`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { attributeRequestTokens } from './token-estimator.mjs';

/** 默认账本文件名（运行时落在 os.tmpdir()，不写死绝对路径）。 */
export const DEFAULT_SQLITE_LEDGER_FILENAME = 'dsh-agy-codex-delta-ledger.sqlite';

const USAGE_PROVIDERS = new Set(['agy', 'codex', 'dsh']);
const QUOTA_PROVIDERS = new Set(['agy', 'codex', 'dsh']);
const TOKEN_DIMENSIONS = Object.freeze([
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'reasoningOutputTokens',
  'outputTokens',
]);

const READ_GUARD_WINDOW_MS = 120_000;

let cachedSqlite = undefined;

/**
 * 惰性加载 `node:sqlite`，避免在不可用环境里于 import 期直接崩溃。
 *
 * @returns {{ DatabaseSync: Function } | null}
 */
function loadSqlite() {
  if (cachedSqlite !== undefined) return cachedSqlite;
  try {
    const require = createRequire(import.meta.url);
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') cachedSqlite = mod;
    else cachedSqlite = null;
  } catch {
    cachedSqlite = null;
  }
  return cachedSqlite;
}

/**
 * 检测当前 Node 运行时是否可用 `node:sqlite` 的 `DatabaseSync`。
 *
 * @returns {boolean}
 */
export function isSqliteAvailable() {
  return loadSqlite() !== null;
}

/* ------------------------------------------------------------------ *
 * P2-A: SQLite 锁死 / 损坏故障隔离
 * ------------------------------------------------------------------ */

export const LEDGER_ERROR_CODES = Object.freeze({
  LOCKED: 'LEDGER_LOCKED',
  CORRUPTED: 'LEDGER_CORRUPTED',
  UNAVAILABLE: 'LEDGER_UNAVAILABLE',
  CLOSED: 'LEDGER_CLOSED',
  WRITE_FAILED: 'LEDGER_WRITE_FAILED',
});

const SQLITE_HEADER = 'SQLite format 3\u0000';

function errorTextOf(error) {
  if (error instanceof Error) {
    return [error.code, error.errcode, error.errstr, error.message]
      .filter((part) => part !== undefined && part !== null)
      .map(String)
      .join(' ');
  }
  return String(error ?? '');
}

function isSqliteLockedError(error) {
  const text = errorTextOf(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|database schema is locked/i.test(
    text,
  );
}

function isSqliteCorruptError(error) {
  const text = errorTextOf(error);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database|database disk image is malformed|malformed database|invalid file header|not a database/i.test(
    text,
  );
}

function hasInvalidSqliteHeader(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    if (!stat.isFile() || stat.size === 0) return false;
    const fd = fs.openSync(dbPath, 'r');
    try {
      const buffer = Buffer.alloc(16);
      const read = fs.readSync(fd, buffer, 0, 16, 0);
      if (read < 16) return stat.size > 0;
      return buffer.toString('latin1') !== SQLITE_HEADER;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  } catch {
    return false;
  }
}

function ledgerFailurePayload(code, message, extra = {}) {
  return {
    ok: false,
    degraded: true,
    code,
    retryable: true,
    writeError: message,
    error: message,
    ...extra,
  };
}

/* ------------------------------------------------------------------ *
 * 基础归一化工具（与 unified-ledger.mjs 同风格）
 * ------------------------------------------------------------------ */

/** @param {Record<string, any>} source @param {string[]} keys */
function pick(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/** @param {unknown} value @returns {number} */
function toCount(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/** @param {unknown} value @returns {number} */
function toNonNegativeNumber(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric;
}

function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(1, Math.max(0, numeric));
}

/** @param {unknown} value @returns {string|null} */
function toStrOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** @param {unknown} value @returns {Record<string, unknown>|null} */
function toObjectOrNull(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

/** @param {unknown} value @returns {string} */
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

/** @param {unknown} value @returns {number|null} */
function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.trunc(numeric);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** @param {number} value @param {number} [digits] @returns {number} */
function round(value, digits = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/* ------------------------------------------------------------------ *
 * Astra 输入等效成本口径（Wave 1 统一）
 * C = 1.25 * uncached + 0.05 * cached（写/未命中 1.25，缓存读取 0.05，写读比 25:1）
 * ------------------------------------------------------------------ */

export const ASTRA_UNCACHED_INPUT_WEIGHT = 1.25;
export const ASTRA_CACHED_INPUT_WEIGHT = 0.05;
export const ASTRA_INPUT_COST_FORMULA = '1.25 * uncached + 0.05 * cached';
export const ASTRA_OUTPUT_TOKEN_WEIGHT = 1;
export const ASTRA_OUTPUT_COST_FORMULA = '1 * outputTokens';

/**
 * 按输出 token 计算输出成本（Wave 3，与加权输入成本并列追踪）。
 * 调用方显式提供 outputCost 时以显式值为准。
 *
 * @param {unknown} outputTokens
 * @returns {number}
 */
export function computeOutputCost(outputTokens = 0) {
  return round(toNonNegativeNumber(outputTokens) * ASTRA_OUTPUT_TOKEN_WEIGHT, 6);
}

/**
 * 按 Astra 输入等效成本公式计算加权输入成本与缓存读取成本占比。
 *
 * @param {unknown} uncachedInputTokens
 * @param {unknown} cachedInputTokens
 * @returns {{ uncachedInputCost: number, cachedInputCost: number, weightedInputCost: number, cachedCostShare: number }}
 */
export function computeAstraInputCost(uncachedInputTokens = 0, cachedInputTokens = 0) {
  const uncached = toNonNegativeNumber(uncachedInputTokens);
  const cached = toNonNegativeNumber(cachedInputTokens);
  const uncachedInputCost = round(uncached * ASTRA_UNCACHED_INPUT_WEIGHT, 6);
  const cachedInputCost = round(cached * ASTRA_CACHED_INPUT_WEIGHT, 6);
  const weightedInputCost = round(uncachedInputCost + cachedInputCost, 6);
  const cachedCostShare = weightedInputCost > 0 ? round(cachedInputCost / weightedInputCost) : 0;
  return {
    uncachedInputCost,
    cachedInputCost,
    weightedInputCost,
    cachedCostShare,
  };
}

/** @param {unknown} raw @returns {Record<string, unknown>|null} */
function parseMetaJson(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value @returns {string|null} */
function serializeJsonOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  const serialized = JSON.stringify(value);
  return typeof serialized === 'string' ? serialized : null;
}

/* ------------------------------------------------------------------ *
 * SQL schema（严格 Append-Only）
 * ------------------------------------------------------------------ */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS request_deltas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL DEFAULT 'request_delta',
  provider TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  session_id TEXT,
  thread_id TEXT,
  turn_id TEXT,
  task_id TEXT,
  workspace_root TEXT,
  mode TEXT,
  phase TEXT,
  model TEXT,
  requested_model TEXT,
  reasoning_effort TEXT,
  request_seq INTEGER NOT NULL DEFAULT 0,
  source_layer TEXT NOT NULL,
  cohort TEXT,
  experiment_tag TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  prefix_hash TEXT,
  heartbeat_cost REAL NOT NULL DEFAULT 0,
  cold_reentry_cost REAL NOT NULL DEFAULT 0,
  estimated_input_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_output_tokens INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  tool_calls_count INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT,
  dedupe_key TEXT,
  usage_quality TEXT,
  usage_source TEXT,
  output_cost REAL NOT NULL DEFAULT 0,
  empty_poll_count INTEGER NOT NULL DEFAULT 0,
  empty_poll_ratio REAL NOT NULL DEFAULT 0,
  duplicate_read_count INTEGER NOT NULL DEFAULT 0,
  duplicate_read_ratio REAL NOT NULL DEFAULT 0,
  offloaded_exec_count INTEGER NOT NULL DEFAULT 0,
  total_exec_count INTEGER NOT NULL DEFAULT 0,
  task_success INTEGER
);
CREATE INDEX IF NOT EXISTS idx_request_deltas_provider_timestamp
  ON request_deltas (provider, timestamp);
CREATE INDEX IF NOT EXISTS idx_request_deltas_experiment_cohort
  ON request_deltas (experiment_tag, cohort);
CREATE INDEX IF NOT EXISTS idx_request_deltas_session_turn_seq
  ON request_deltas (session_id, turn_id, request_seq);
CREATE INDEX IF NOT EXISTS idx_request_deltas_task_id
  ON request_deltas (task_id);

CREATE TABLE IF NOT EXISTS quota_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  plan_type TEXT,
  source TEXT NOT NULL,
  window5h_json TEXT,
  window7d_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_quota_snapshots_provider_timestamp
  ON quota_snapshots (provider, timestamp);

CREATE TRIGGER IF NOT EXISTS request_deltas_append_only_update
BEFORE UPDATE ON request_deltas
BEGIN
  SELECT RAISE(ABORT, 'request_deltas is append-only: UPDATE is forbidden');
END;
CREATE TRIGGER IF NOT EXISTS request_deltas_append_only_delete
BEFORE DELETE ON request_deltas
BEGIN
  SELECT RAISE(ABORT, 'request_deltas is append-only: DELETE is forbidden');
END;
CREATE TRIGGER IF NOT EXISTS quota_snapshots_append_only_update
BEFORE UPDATE ON quota_snapshots
BEGIN
  SELECT RAISE(ABORT, 'quota_snapshots is append-only: UPDATE is forbidden');
END;
CREATE TRIGGER IF NOT EXISTS quota_snapshots_append_only_delete
BEFORE DELETE ON quota_snapshots
BEGIN
  SELECT RAISE(ABORT, 'quota_snapshots is append-only: DELETE is forbidden');
END;
`;

/** W3 保活/收益评估与三端统一账本可选列：旧库启动时按 PRAGMA table_info 幂等补齐。 */
const CONTROLLER_EXTRA_COLUMNS = Object.freeze([
  { name: 'cache_write_tokens', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'prefix_hash', definition: 'TEXT' },
  { name: 'heartbeat_cost', definition: 'REAL NOT NULL DEFAULT 0' },
  { name: 'cold_reentry_cost', definition: 'REAL NOT NULL DEFAULT 0' },
  { name: 'dedupe_key', definition: 'TEXT' },
  { name: 'usage_quality', definition: 'TEXT' },
  { name: 'usage_source', definition: 'TEXT' },
  { name: 'output_cost', definition: 'REAL NOT NULL DEFAULT 0' },
  { name: 'empty_poll_count', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'empty_poll_ratio', definition: 'REAL NOT NULL DEFAULT 0' },
  { name: 'duplicate_read_count', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'duplicate_read_ratio', definition: 'REAL NOT NULL DEFAULT 0' },
  { name: 'offloaded_exec_count', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'total_exec_count', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'task_success', definition: 'INTEGER' },
]);

/** 依赖新加列的索引必须在旧库 ALTER TABLE 迁移完成后创建。 */
const POST_MIGRATION_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_request_deltas_dedupe_key
  ON request_deltas (dedupe_key) WHERE dedupe_key IS NOT NULL;
`;

const INSERT_DELTA_SQL = `
INSERT INTO request_deltas (
  event_type, provider, timestamp, ts_ms,
  session_id, thread_id, turn_id, task_id, workspace_root,
  mode, phase, model, requested_model, reasoning_effort,
  request_seq, source_layer, cohort, experiment_tag,
  input_tokens, cached_input_tokens, uncached_input_tokens,
  reasoning_output_tokens, output_tokens,
  cache_write_tokens, prefix_hash, heartbeat_cost, cold_reentry_cost,
  estimated_input_tokens, estimated_output_tokens,
  elapsed_ms, tool_calls_count, meta_json,
  dedupe_key, usage_quality, usage_source, output_cost,
  empty_poll_count, empty_poll_ratio, duplicate_read_count, duplicate_read_ratio,
  offloaded_exec_count, total_exec_count, task_success
) VALUES (${Array.from({ length: 43 }, () => '?').join(', ')})
`;

const INSERT_QUOTA_SQL = `
INSERT INTO quota_snapshots (
  provider, timestamp, ts_ms, plan_type, source, window5h_json, window7d_json
) VALUES (?, ?, ?, ?, ?, ?, ?)
`;

const SELECT_DELTA_COLUMNS = `
  id, event_type, provider, timestamp,
  session_id, thread_id, turn_id, task_id, workspace_root,
  mode, phase, model, requested_model, reasoning_effort,
  request_seq, source_layer, cohort, experiment_tag,
  input_tokens, cached_input_tokens, uncached_input_tokens,
  reasoning_output_tokens, output_tokens,
  cache_write_tokens, prefix_hash, heartbeat_cost, cold_reentry_cost,
  estimated_input_tokens, estimated_output_tokens,
  elapsed_ms, tool_calls_count, meta_json,
  dedupe_key, usage_quality, usage_source, output_cost,
  empty_poll_count, empty_poll_ratio, duplicate_read_count, duplicate_read_ratio,
  offloaded_exec_count, total_exec_count, task_success
`;

const USAGE_SOURCE_KEYS = [
  'inputTokens',
  'input_tokens',
  'prompt_tokens',
  'promptTokens',
  'input',
  'cachedInputTokens',
  'cached_input_tokens',
  'cached_tokens',
  'cache_read_input_tokens',
  'outputTokens',
  'output_tokens',
  'completion_tokens',
  'completionTokens',
  'output',
  'reasoningOutputTokens',
  'reasoning_output_tokens',
  'reasoning_tokens',
  'reasoningTokens',
  'reasoning',
  'uncachedInputTokens',
  'uncached_input_tokens',
  'totalTokens',
  'total_tokens',
];

/** 从扁平 entry 收集 usage 形状；无任何 token 字段时返回 null。 */
function buildUsageSource(source) {
  const nested = toObjectOrNull(source.usage);
  if (nested) return nested;
  const usage = {};
  let found = false;
  for (const key of USAGE_SOURCE_KEYS) {
    if (source[key] !== undefined && source[key] !== null) {
      usage[key] = source[key];
      found = true;
    }
  }
  return found ? usage : null;
}

/** 异常时的最小闭合形状，保证返回值仍带齐契约字段。 */
function emptyDeltaRecord() {
  return {
    eventType: 'request_delta',
    provider: 'codex',
    timestamp: new Date().toISOString(),
    sessionId: null,
    threadId: null,
    turnId: null,
    taskId: null,
    workspaceRoot: null,
    mode: null,
    phase: null,
    model: null,
    requestedModel: null,
    reasoningEffort: null,
    requestSeq: 0,
    sourceLayer: 'L2_estimate',
    cohort: null,
    experimentTag: null,
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    prefixHash: null,
    heartbeatCost: 0,
    coldReentryCost: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    elapsedMs: 0,
    toolCallsCount: 0,
    meta: null,
    dedupeKey: null,
    usageQuality: 'estimated',
    usageSource: 'local_estimate',
    outputCost: 0,
    emptyPollCount: 0,
    emptyPollRatio: 0,
    duplicateReadCount: 0,
    duplicateReadRatio: 0,
    offloadedExecCount: 0,
    totalExecCount: 0,
    taskSuccess: null,
  };
}

/** @param {Record<string, any>} row */
function rowToDelta(row) {
  const taskSuccessRaw = row.task_success;
  return {
    id: Number(row.id),
    eventType: row.event_type,
    provider: row.provider,
    timestamp: row.timestamp,
    sessionId: row.session_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    taskId: row.task_id,
    workspaceRoot: row.workspace_root,
    mode: row.mode,
    phase: row.phase,
    model: row.model,
    requestedModel: row.requested_model,
    reasoningEffort: row.reasoning_effort,
    requestSeq: Number(row.request_seq) || 0,
    sourceLayer: row.source_layer,
    cohort: row.cohort,
    experimentTag: row.experiment_tag,
    inputTokens: Number(row.input_tokens) || 0,
    cachedInputTokens: Number(row.cached_input_tokens) || 0,
    uncachedInputTokens: Number(row.uncached_input_tokens) || 0,
    reasoningOutputTokens: Number(row.reasoning_output_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    cacheWriteTokens: Number(row.cache_write_tokens) || 0,
    prefixHash: typeof row.prefix_hash === 'string' ? row.prefix_hash : null,
    heartbeatCost: Number(row.heartbeat_cost) || 0,
    coldReentryCost: Number(row.cold_reentry_cost) || 0,
    estimatedInputTokens: Number(row.estimated_input_tokens) || 0,
    estimatedOutputTokens: Number(row.estimated_output_tokens) || 0,
    elapsedMs: Number(row.elapsed_ms) || 0,
    toolCallsCount: Number(row.tool_calls_count) || 0,
    meta: parseMetaJson(row.meta_json),
    dedupeKey: typeof row.dedupe_key === 'string' ? row.dedupe_key : null,
    usageQuality:
      row.usage_quality === 'measured' || row.usage_quality === 'estimated'
        ? row.usage_quality
        : row.source_layer === 'L1_usage'
          ? 'measured'
          : 'estimated',
    usageSource: typeof row.usage_source === 'string' ? row.usage_source : null,
    outputCost: round(Number(row.output_cost) || 0, 6),
    emptyPollCount: Number(row.empty_poll_count) || 0,
    emptyPollRatio: clamp01(row.empty_poll_ratio),
    duplicateReadCount: Number(row.duplicate_read_count) || 0,
    duplicateReadRatio: clamp01(row.duplicate_read_ratio),
    offloadedExecCount: Number(row.offloaded_exec_count) || 0,
    totalExecCount: Number(row.total_exec_count) || 0,
    taskSuccess:
      taskSuccessRaw === null || taskSuccessRaw === undefined
        ? null
        : Number(taskSuccessRaw) !== 0,
  };
}

/* ------------------------------------------------------------------ *
 * 汇总 / A-B 辅助
 * ------------------------------------------------------------------ */

function emptyBucket() {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    elapsedMs: 0,
    toolCallsCount: 0,
    cacheHitRate: 0,
    weightedInputCost: 0,
    uncachedInputCost: 0,
    cachedInputCost: 0,
    cachedCostShare: 0,
    outputCost: 0,
    totalCost: 0,
    emptyPollCount: 0,
    emptyPollRatio: 0,
    duplicateReadCount: 0,
    duplicateReadRatio: 0,
    offloadedExecCount: 0,
    totalExecCount: 0,
    offloadRate: 0,
    totalDurationMs: 0,
    taskCount: 0,
    p50DurationMs: 0,
    p95DurationMs: 0,
    successRate: 0,
    _emptyPollDenominator: 0,
    _duplicateReadDenominator: 0,
    _emptyPollRatioSum: 0,
    _emptyPollRatioWeight: 0,
    _duplicateReadRatioSum: 0,
    _duplicateReadRatioWeight: 0,
  };
}

/** @param {ReturnType<typeof emptyBucket>} bucket @param {Record<string, any>} row */
function accumulateBucket(bucket, row) {
  bucket.requests += 1;
  for (const dimension of TOKEN_DIMENSIONS) bucket[dimension] += toCount(row[dimension]);
  bucket.estimatedInputTokens += toCount(row.estimatedInputTokens);
  bucket.estimatedOutputTokens += toCount(row.estimatedOutputTokens);
  bucket.elapsedMs += toCount(row.elapsedMs);
  bucket.toolCallsCount += toCount(row.toolCallsCount);

  bucket.outputCost += toNonNegativeNumber(row.outputCost);

  const emptyPollCount = toCount(row.emptyPollCount);
  const emptyPollRatio = clamp01(row.emptyPollRatio);
  bucket.emptyPollCount += emptyPollCount;
  if (emptyPollRatio > 0) {
    if (emptyPollCount > 0) {
      bucket._emptyPollDenominator += emptyPollCount / emptyPollRatio;
    } else {
      bucket._emptyPollRatioSum += emptyPollRatio;
      bucket._emptyPollRatioWeight += 1;
    }
  }

  const duplicateReadCount = toCount(row.duplicateReadCount);
  const duplicateReadRatio = clamp01(row.duplicateReadRatio);
  bucket.duplicateReadCount += duplicateReadCount;
  if (duplicateReadRatio > 0) {
    if (duplicateReadCount > 0) {
      bucket._duplicateReadDenominator += duplicateReadCount / duplicateReadRatio;
    } else {
      bucket._duplicateReadRatioSum += duplicateReadRatio;
      bucket._duplicateReadRatioWeight += 1;
    }
  }

  bucket.offloadedExecCount += toCount(row.offloadedExecCount);
  bucket.totalExecCount += toCount(row.totalExecCount);
}

function finalizeBucket(bucket) {
  bucket.cacheHitRate = bucket.inputTokens > 0 ? round(bucket.cachedInputTokens / bucket.inputTokens) : 0;
  const cost = computeAstraInputCost(bucket.uncachedInputTokens, bucket.cachedInputTokens);
  bucket.weightedInputCost = cost.weightedInputCost;
  bucket.uncachedInputCost = cost.uncachedInputCost;
  bucket.cachedInputCost = cost.cachedInputCost;
  bucket.cachedCostShare = cost.cachedCostShare;
  bucket.outputCost = round(bucket.outputCost, 6);
  bucket.totalCost = round(bucket.weightedInputCost + bucket.outputCost, 6);

  if (bucket._emptyPollDenominator > 0) {
    bucket.emptyPollRatio = round(
      Math.min(1, bucket.emptyPollCount / bucket._emptyPollDenominator),
      4,
    );
  } else if (bucket._emptyPollRatioWeight > 0) {
    bucket.emptyPollRatio = round(
      bucket._emptyPollRatioSum / bucket._emptyPollRatioWeight,
      4,
    );
  } else if (bucket.requests > 0 && bucket.emptyPollCount > 0) {
    bucket.emptyPollRatio = round(Math.min(1, bucket.emptyPollCount / bucket.requests), 4);
  } else {
    bucket.emptyPollRatio = 0;
  }

  if (bucket._duplicateReadDenominator > 0) {
    bucket.duplicateReadRatio = round(
      Math.min(1, bucket.duplicateReadCount / bucket._duplicateReadDenominator),
      4,
    );
  } else if (bucket._duplicateReadRatioWeight > 0) {
    bucket.duplicateReadRatio = round(
      bucket._duplicateReadRatioSum / bucket._duplicateReadRatioWeight,
      4,
    );
  } else if (bucket.toolCallsCount > 0 && bucket.duplicateReadCount > 0) {
    bucket.duplicateReadRatio = round(
      Math.min(1, bucket.duplicateReadCount / bucket.toolCallsCount),
      4,
    );
  } else {
    bucket.duplicateReadRatio = 0;
  }

  bucket.offloadRate =
    bucket.totalExecCount > 0
      ? round(Math.min(1, bucket.offloadedExecCount / bucket.totalExecCount), 4)
      : 0;

  delete bucket._emptyPollDenominator;
  delete bucket._duplicateReadDenominator;
  delete bucket._emptyPollRatioSum;
  delete bucket._emptyPollRatioWeight;
  delete bucket._duplicateReadRatioSum;
  delete bucket._duplicateReadRatioWeight;
  return bucket;
}

function buildBucketFromRows(rows) {
  const bucket = emptyBucket();
  for (const row of rows) accumulateBucket(bucket, row);
  return finalizeBucket(bucket);
}

function usageQualityOfRow(row) {
  if (row.usageQuality === 'measured' || row.usageQuality === 'estimated') {
    return row.usageQuality;
  }
  return row.sourceLayer === 'L1_usage' ? 'measured' : 'estimated';
}

/** 区分 measured（L1 实测）与 estimated（L2 估算）的用量/成本分层。 */
function buildQualitySplit(rows) {
  const measuredRows = [];
  const estimatedRows = [];
  for (const row of rows) {
    if (usageQualityOfRow(row) === 'measured') measuredRows.push(row);
    else estimatedRows.push(row);
  }
  const wrap = (subset) => {
    const bucket = buildBucketFromRows(subset);
    return {
      ...bucket,
      requests: subset.length,
      ratio: rows.length > 0 ? round(subset.length / rows.length, 4) : 0,
    };
  };
  return {
    measured: wrap(measuredRows),
    estimated: wrap(estimatedRows),
  };
}

/** 去重 turn 的键：优先 (sessionId, turnId)，其次 taskId，缺省按请求自身计。 */
function turnKey(row) {
  const turn = typeof row.turnId === 'string' && row.turnId !== '' ? row.turnId : '';
  if (turn !== '') return `${row.sessionId ?? ''}::${turn}`;
  const task = typeof row.taskId === 'string' && row.taskId !== '' ? row.taskId : '';
  if (task !== '') return `task:${task}`;
  return `row:${row.id}`;
}

/** 任务归并键：三端同一 taskId 串联；缺省退回 turn 粒度。 */
function taskIdentity(row) {
  const task = typeof row.taskId === 'string' && row.taskId !== '' ? row.taskId : '';
  if (task !== '') return `task:${task}`;
  return turnKey(row);
}

function percentileNearestRank(sortedValues, percentile) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0;
  const rank = Math.ceil((percentile / 100) * sortedValues.length);
  const index = Math.min(sortedValues.length - 1, Math.max(0, rank - 1));
  return toCount(sortedValues[index]);
}

/** 按任务聚合 elapsedMs 后计算 P50/P95（nearest-rank）。 */
function durationStatsForRows(rows) {
  const durations = new Map();
  for (const row of rows) {
    const key = taskIdentity(row);
    durations.set(key, (durations.get(key) || 0) + toCount(row.elapsedMs));
  }
  const sorted = [...durations.values()].sort((a, b) => a - b);
  const totalDurationMs = sorted.reduce((sum, value) => sum + value, 0);
  return {
    taskCount: sorted.length,
    totalDurationMs,
    p50DurationMs: percentileNearestRank(sorted, 50),
    p95DurationMs: percentileNearestRank(sorted, 95),
  };
}

/** 任务成功率：显式 taskSuccess=false 记失败；缺省视为已完成（成功）。 */
function successStatsForRows(rows) {
  const tasks = new Map();
  for (const row of rows) {
    const key = taskIdentity(row);
    if (!tasks.has(key)) tasks.set(key, true);
    if (row.taskSuccess === false) tasks.set(key, false);
  }
  let successfulTasks = 0;
  for (const ok of tasks.values()) if (ok) successfulTasks += 1;
  return {
    taskCount: tasks.size,
    successfulTasks,
    successRate: tasks.size > 0 ? round(successfulTasks / tasks.size, 4) : 0,
  };
}

function applyDerivedStats(bucket, rows) {
  const quality = buildQualitySplit(rows);
  const durations = durationStatsForRows(rows);
  const success = successStatsForRows(rows);
  bucket.byUsageQuality = quality;
  bucket.taskCount = durations.taskCount;
  bucket.totalDurationMs = durations.totalDurationMs;
  bucket.p50DurationMs = durations.p50DurationMs;
  bucket.p95DurationMs = durations.p95DurationMs;
  bucket.successRate = success.successRate;
  return bucket;
}

/** 按一组 delta 行构造 paired A/B 分组指标。 */
function buildAbGroup(rows) {
  const bucket = emptyBucket();
  const turns = new Set();
  for (const row of rows) {
    accumulateBucket(bucket, row);
    turns.add(turnKey(row));
  }
  finalizeBucket(bucket);
  const quality = buildQualitySplit(rows);
  const durations = durationStatsForRows(rows);
  const success = successStatsForRows(rows);
  const totalRequests = rows.length;
  const totalTurns = turns.size;
  const inputTokensPerTurn = totalTurns > 0 ? round(bucket.inputTokens / totalTurns) : 0;
  const uncachedInputPerTurn = totalTurns > 0 ? round(bucket.uncachedInputTokens / totalTurns) : 0;
  const requestsPerTurn = totalTurns > 0 ? round(totalRequests / totalTurns) : 0;
  const elapsedMsPerTurn = totalTurns > 0 ? round(bucket.elapsedMs / totalTurns) : 0;
  const weightedInputCostPerTurn =
    totalTurns > 0 ? round(bucket.weightedInputCost / totalTurns, 4) : 0;
  return {
    totalRequests,
    totalTurns,
    inputTokensPerTurn,
    uncachedInputPerTurn,
    requestsPerTurn,
    cacheHitRate: bucket.cacheHitRate,
    weightedInputCostPerTurn,
    cachedCostShare: bucket.cachedCostShare,
    elapsedMsPerTurn,
    totalCost: bucket.totalCost,
    weightedInputCost: bucket.weightedInputCost,
    outputCost: bucket.outputCost,
    emptyPollCount: bucket.emptyPollCount,
    emptyPollRatio: bucket.emptyPollRatio,
    duplicateReadCount: bucket.duplicateReadCount,
    duplicateReadRatio: bucket.duplicateReadRatio,
    offloadedExecCount: bucket.offloadedExecCount,
    totalExecCount: bucket.totalExecCount,
    offloadRate: bucket.offloadRate,
    totalDurationMs: durations.totalDurationMs,
    taskCount: durations.taskCount,
    p50DurationMs: durations.p50DurationMs,
    p95DurationMs: durations.p95DurationMs,
    successRate: success.successRate,
    byUsageQuality: quality,
    totals: {
      inputTokens: bucket.inputTokens,
      cachedInputTokens: bucket.cachedInputTokens,
      uncachedInputTokens: bucket.uncachedInputTokens,
      reasoningOutputTokens: bucket.reasoningOutputTokens,
      outputTokens: bucket.outputTokens,
      estimatedInputTokens: bucket.estimatedInputTokens,
      estimatedOutputTokens: bucket.estimatedOutputTokens,
      elapsedMs: bucket.elapsedMs,
      toolCallsCount: bucket.toolCallsCount,
      cacheHitRate: bucket.cacheHitRate,
      weightedInputCost: bucket.weightedInputCost,
      uncachedInputCost: bucket.uncachedInputCost,
      cachedInputCost: bucket.cachedInputCost,
      cachedCostShare: bucket.cachedCostShare,
      outputCost: bucket.outputCost,
      totalCost: bucket.totalCost,
      emptyPollCount: bucket.emptyPollCount,
      emptyPollRatio: bucket.emptyPollRatio,
      duplicateReadCount: bucket.duplicateReadCount,
      duplicateReadRatio: bucket.duplicateReadRatio,
      offloadedExecCount: bucket.offloadedExecCount,
      totalExecCount: bucket.totalExecCount,
      offloadRate: bucket.offloadRate,
      totalDurationMs: durations.totalDurationMs,
      taskCount: durations.taskCount,
      p50DurationMs: durations.p50DurationMs,
      p95DurationMs: durations.p95DurationMs,
      successRate: success.successRate,
      measuredRequests: quality.measured.requests,
      estimatedRequests: quality.estimated.requests,
    },
  };
}

function buildSummaryResult(rows, extra = {}) {
  const byProvider = {
    agy: emptyBucket(),
    codex: emptyBucket(),
    dsh: emptyBucket(),
  };
  const providerRows = { agy: [], codex: [], dsh: [] };
  const byModel = {};
  const totals = {
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    cacheHitRate: 0,
    weightedInputCost: 0,
    uncachedInputCost: 0,
    cachedInputCost: 0,
    cachedCostShare: 0,
    elapsedMs: 0,
    toolCallsCount: 0,
    outputCost: 0,
    totalCost: 0,
    emptyPollCount: 0,
    emptyPollRatio: 0,
    duplicateReadCount: 0,
    duplicateReadRatio: 0,
    offloadedExecCount: 0,
    totalExecCount: 0,
    offloadRate: 0,
    totalDurationMs: 0,
    taskCount: 0,
    p50DurationMs: 0,
    p95DurationMs: 0,
    successRate: 0,
    measuredRequests: 0,
    estimatedRequests: 0,
  };
  const sourceLayerCounts = { L1_usage: 0, L2_estimate: 0 };
  const turns = new Set();

  for (const row of rows) {
    turns.add(turnKey(row));

    const providerKey = USAGE_PROVIDERS.has(row.provider) ? row.provider : 'codex';
    providerRows[providerKey].push(row);
    accumulateBucket(byProvider[providerKey], row);

    const modelKey = typeof row.model === 'string' && row.model !== '' ? row.model : 'unknown';
    if (!byModel[modelKey]) byModel[modelKey] = emptyBucket();
    accumulateBucket(byModel[modelKey], row);

    const layer = row.sourceLayer === 'L1_usage' ? 'L1_usage' : 'L2_estimate';
    sourceLayerCounts[layer] += 1;

    for (const dimension of TOKEN_DIMENSIONS) totals[dimension] += toCount(row[dimension]);
    totals.estimatedInputTokens += toCount(row.estimatedInputTokens);
    totals.estimatedOutputTokens += toCount(row.estimatedOutputTokens);
    totals.elapsedMs += toCount(row.elapsedMs);
    totals.toolCallsCount += toCount(row.toolCallsCount);
  }

  totals.cacheHitRate = totals.inputTokens > 0 ? round(totals.cachedInputTokens / totals.inputTokens) : 0;
  const totalsCost = computeAstraInputCost(totals.uncachedInputTokens, totals.cachedInputTokens);
  totals.weightedInputCost = totalsCost.weightedInputCost;
  totals.uncachedInputCost = totalsCost.uncachedInputCost;
  totals.cachedInputCost = totalsCost.cachedInputCost;
  totals.cachedCostShare = totalsCost.cachedCostShare;

  for (const providerKey of ['agy', 'codex', 'dsh']) {
    const bucket = finalizeBucket(byProvider[providerKey]);
    const quality = buildQualitySplit(providerRows[providerKey]);
    const durations = durationStatsForRows(providerRows[providerKey]);
    const success = successStatsForRows(providerRows[providerKey]);
    bucket.byUsageQuality = quality;
    bucket.taskCount = durations.taskCount;
    bucket.totalDurationMs = durations.totalDurationMs;
    bucket.p50DurationMs = durations.p50DurationMs;
    bucket.p95DurationMs = durations.p95DurationMs;
    bucket.successRate = success.successRate;
  }
  for (const bucket of Object.values(byModel)) finalizeBucket(bucket);

  const totalsBucket = buildBucketFromRows(rows);
  const totalsDurations = durationStatsForRows(rows);
  const totalsSuccess = successStatsForRows(rows);
  totals.outputCost = totalsBucket.outputCost;
  totals.totalCost = totalsBucket.totalCost;
  totals.emptyPollCount = totalsBucket.emptyPollCount;
  totals.emptyPollRatio = totalsBucket.emptyPollRatio;
  totals.duplicateReadCount = totalsBucket.duplicateReadCount;
  totals.duplicateReadRatio = totalsBucket.duplicateReadRatio;
  totals.offloadedExecCount = totalsBucket.offloadedExecCount;
  totals.totalExecCount = totalsBucket.totalExecCount;
  totals.offloadRate = totalsBucket.offloadRate;
  totals.totalDurationMs = totalsDurations.totalDurationMs;
  totals.taskCount = totalsDurations.taskCount;
  totals.p50DurationMs = totalsDurations.p50DurationMs;
  totals.p95DurationMs = totalsDurations.p95DurationMs;
  totals.successRate = totalsSuccess.successRate;

  const totalRequests = rows.length;
  const totalTurns = turns.size;
  const avgRequestsPerTurn = totalTurns > 0 ? round(totalRequests / totalTurns) : 0;
  const totalsQuality = buildQualitySplit(rows);
  totals.measuredRequests = totalsQuality.measured.requests;
  totals.estimatedRequests = totalsQuality.estimated.requests;

  const missingProviders = ['agy', 'codex', 'dsh'].filter(
    (providerKey) => byProvider[providerKey].requests === 0,
  );
  const coverage = {
    complete: missingProviders.length === 0,
    missingProviders,
    dshTracked: byProvider.dsh.requests > 0,
    dshMeasuredRequests: byProvider.dsh.byUsageQuality.measured.requests,
    dshEstimatedRequests: byProvider.dsh.byUsageQuality.estimated.requests,
    measuredShare: totalRequests > 0 ? round(totalsQuality.measured.requests / totalRequests, 4) : 0,
    estimatedShare: totalRequests > 0 ? round(totalsQuality.estimated.requests / totalRequests, 4) : 0,
    warning:
      missingProviders.length > 0
        ? `未计量的 provider: ${missingProviders.join(', ')}；禁止把主会话成本隐形转嫁给未计量的 DSH / provider`
        : null,
  };

  return {
    ...(extra.taskId ? { taskId: extra.taskId } : {}),
    totalRequests,
    totalTurns,
    avgRequestsPerTurn,
    costFormula: ASTRA_INPUT_COST_FORMULA,
    outputCostFormula: ASTRA_OUTPUT_COST_FORMULA,
    outputCost: totals.outputCost,
    totalCost: totals.totalCost,
    emptyPollCount: totals.emptyPollCount,
    emptyPollRatio: totals.emptyPollRatio,
    duplicateReadCount: totals.duplicateReadCount,
    duplicateReadRatio: totals.duplicateReadRatio,
    offloadedExecCount: totals.offloadedExecCount,
    totalExecCount: totals.totalExecCount,
    offloadRate: totals.offloadRate,
    taskCount: totals.taskCount,
    p50DurationMs: totals.p50DurationMs,
    p95DurationMs: totals.p95DurationMs,
    successRate: totals.successRate,
    byProvider,
    byModel,
    byUsageQuality: totalsQuality,
    coverage,
    bySourceLayer: {
      L1_usage: {
        requests: sourceLayerCounts.L1_usage,
        ratio: totalRequests > 0 ? round(sourceLayerCounts.L1_usage / totalRequests) : 0,
      },
      L2_estimate: {
        requests: sourceLayerCounts.L2_estimate,
        ratio: totalRequests > 0 ? round(sourceLayerCounts.L2_estimate / totalRequests) : 0,
      },
    },
    totals,
  };
}

function pctChange(baseline, treatment) {
  if (!Number.isFinite(baseline) || !Number.isFinite(treatment)) return 0;
  if (baseline === 0) return treatment === 0 ? 0 : null;
  return round(((treatment - baseline) / baseline) * 100, 2);
}

/** 成本下降百分比（正数表示 treatment 更省）；无法判定时返回 null。 */
function costReductionPctOf(baselineCost, treatmentCost) {
  if (!Number.isFinite(baselineCost) || !Number.isFinite(treatmentCost)) return null;
  if (baselineCost <= 0) return baselineCost === treatmentCost ? 0 : null;
  return round(((baselineCost - treatmentCost) / baselineCost) * 100, 2);
}

/** 耗时增幅百分比（正数表示 treatment 变慢）；无法判定时返回 null。 */
function durationIncreasePctOf(baselineMs, treatmentMs) {
  if (!Number.isFinite(baselineMs) || !Number.isFinite(treatmentMs)) return null;
  if (baselineMs <= 0) return treatmentMs === 0 ? 0 : null;
  return round(((treatmentMs - baselineMs) / baselineMs) * 100, 2);
}

function recordEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** 复刻 read-guard.mjs `summarizeReadGuardMetrics` 的聚合口径（独立实现，无跨包依赖）。 */
function summarizeReadGuardRecords(records) {
  const rows = Array.isArray(records)
    ? records.filter((record) => record && typeof record === 'object' && !Array.isArray(record))
    : [];

  let deniedCount = 0;
  for (const record of rows) {
    if (record.action === 'deny') deniedCount += 1;
  }

  const indexed = rows.map((record, index) => ({
    record,
    index,
    time: recordEpochMs(record.ts),
    key: `${record.cid ?? ''}\u0000${record.pathHash ?? ''}`,
  }));
  indexed.sort((a, b) => {
    if (a.time !== null && b.time !== null) return a.time - b.time || a.index - b.index;
    if (a.time !== null) return -1;
    if (b.time !== null) return 1;
    return a.index - b.index;
  });

  let recoveredByRangeCount = 0;
  let savedBytesEstimate = 0;
  for (let i = 0; i < indexed.length; i += 1) {
    const current = indexed[i];
    if (current.record.action !== 'deny') continue;
    let recovered = false;
    for (let j = i + 1; j < indexed.length; j += 1) {
      const next = indexed[j];
      if (next.key !== current.key) continue;
      if (next.record.action === 'deny') break;
      if (
        current.time !== null &&
        next.time !== null &&
        next.time - current.time > READ_GUARD_WINDOW_MS
      ) {
        break;
      }
      if (next.record.action === 'allow_ranged') {
        recovered = true;
        break;
      }
    }
    if (recovered) {
      recoveredByRangeCount += 1;
      const bytes = Number(current.record.bytes);
      if (Number.isFinite(bytes) && bytes > 0) savedBytesEstimate += bytes;
    }
  }

  const total = rows.length;
  return {
    total,
    denied: deniedCount,
    denyRate: total > 0 ? round(deniedCount / total) : 0,
    recoveredByRangeCount,
    savedBytesEstimate,
  };
}

function summarizeReadGuardFile(filePath) {
  const empty = {
    total: 0,
    denied: 0,
    denyRate: 0,
    recoveredByRangeCount: 0,
    savedBytesEstimate: 0,
  };
  if (typeof filePath !== 'string' || filePath.trim() === '') return empty;
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return empty;
  }
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed);
    } catch {
      // 坏行跳过，不影响聚合
    }
  }
  return summarizeReadGuardRecords(records);
}

function summarizeWaitObservability(observability) {
  const result = {
    waitCount: 0,
    totalContinueCount: 0,
    savedModelTurns: 0,
    totalDurationMs: 0,
  };
  if (!Array.isArray(observability)) return result;
  for (const item of observability) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    result.waitCount += toCount(item.waitCount ?? item.waits);
    result.totalContinueCount += toCount(item.totalContinueCount ?? item.continueCount);
    result.savedModelTurns += toCount(item.savedModelTurns);
    result.totalDurationMs += toCount(item.totalDurationMs ?? item.durationMs);
  }
  return result;
}

/**
 * 保活收益评估纯函数（W3）：tier0 已覆盖的重算成本不计入增量收益。
 *
 * @param {Record<string, any>} [input]
 * @returns {{ expectedBenefit: number, recommendation: 'keepalive' | 'natural_wait_or_handoff', incrementalAvoidable: number }}
 */
export function evaluateKeepaliveBenefit(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const toFinite = (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
  };
  const incrementalAvoidable =
    toFinite(source.avoidableRecomputeCost) * (1 - clamp01(source.tier0CoveredRatio));
  const rawBenefit =
    toFinite(source.coldWakeProb) * toFinite(source.keepaliveSuccessRate) * incrementalAvoidable -
    toFinite(source.totalHeartbeatCost) -
    toFinite(source.contextGrowthCost);
  const expectedBenefit = round(rawBenefit, 4);
  return {
    expectedBenefit,
    recommendation: expectedBenefit > 0 ? 'keepalive' : 'natural_wait_or_handoff',
    incrementalAvoidable: round(incrementalAvoidable, 4),
  };
}

/* ------------------------------------------------------------------ *
 * SqliteDeltaLedger
 * ------------------------------------------------------------------ */

export class SqliteDeltaLedger {
  /**
   * @param {{ dbPath?: string, inMemory?: boolean, busyTimeoutMs?: number }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const sqlite = loadSqlite();
    const inMemory = Boolean(opts.inMemory) || opts.dbPath === ':memory:';
    let dbPath;
    if (inMemory) {
      dbPath = ':memory:';
    } else if (typeof opts.dbPath === 'string' && opts.dbPath.trim() !== '') {
      dbPath = opts.dbPath;
    } else {
      dbPath = path.join(os.tmpdir(), DEFAULT_SQLITE_LEDGER_FILENAME);
    }
    if (!inMemory) {
      const directory = path.dirname(dbPath);
      if (directory && directory !== '.') fs.mkdirSync(directory, { recursive: true });
    }

    this.inMemory = inMemory;
    this.dbPath = dbPath;
    this._sqlite = sqlite;
    this.db = null;
    const busyNumeric = Number(opts.busyTimeoutMs);
    this._busyTimeoutMs =
      Number.isFinite(busyNumeric) && busyNumeric >= 0 ? Math.trunc(busyNumeric) : 5000;
    this._closed = false;
    this._degraded = null;
    this._pendingRecovery = null;
    this._lastRecovery = null;
    this._lastError = '';
    this._lastErrorCode = '';
    this._consecutiveFailures = 0;
    this._lastSuccessAt = 0;
    this._updatedAt = Date.now();
    this._quarantinePaths = [];

    if (!sqlite) {
      this._degraded = {
        code: LEDGER_ERROR_CODES.UNAVAILABLE,
        message: 'node:sqlite DatabaseSync is not available in this Node.js runtime',
        retryable: true,
      };
      this._lastError = this._degraded.message;
      this._lastErrorCode = LEDGER_ERROR_CODES.UNAVAILABLE;
      return;
    }
    this._initializeOrRecover();
  }

  _openSqlite() {
    const sqlite = this._sqlite;
    if (!sqlite) throw new Error('node:sqlite DatabaseSync is not available in this Node.js runtime');
    const db = new sqlite.DatabaseSync(this.dbPath);
    try {
      if (!this.inMemory) db.exec('PRAGMA journal_mode = WAL;');
      db.exec(`PRAGMA busy_timeout = ${this._busyTimeoutMs};`);
      db.exec(SCHEMA_SQL);
      this.db = db;
      this._migrateRequestDeltaColumns();
      db.exec(POST_MIGRATION_INDEX_SQL);
      this._insertDeltaStatement = db.prepare(INSERT_DELTA_SQL);
      this._insertQuotaStatement = db.prepare(INSERT_QUOTA_SQL);
      this._selectByDedupeStatement = db.prepare(
        `SELECT ${SELECT_DELTA_COLUMNS} FROM request_deltas WHERE dedupe_key = ? LIMIT 1`,
      );
    } catch (error) {
      this.db = null;
      try {
        db.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  _initializeOrRecover() {
    if (!this.inMemory && hasInvalidSqliteHeader(this.dbPath)) {
      const message = `Invalid SQLite file header detected for ledger: ${this.dbPath}`;
      const quarantinedPaths = this._quarantineCorruptedFile('invalid-header');
      this._lastRecovery = {
        code: LEDGER_ERROR_CODES.CORRUPTED,
        message,
        quarantinedPaths,
        recoveredAt: Date.now(),
        rebuilt: false,
      };
      this._pendingRecovery = { ...this._lastRecovery };
      this._lastError = message;
      this._lastErrorCode = LEDGER_ERROR_CODES.CORRUPTED;
      this._updatedAt = Date.now();
    }
    try {
      this._openSqlite();
      if (this._lastRecovery) {
        this._lastRecovery.rebuilt = true;
        if (this._pendingRecovery) this._pendingRecovery = { ...this._lastRecovery };
      }
      return true;
    } catch (error) {
      if (isSqliteCorruptError(error)) {
        const message = errorTextOf(error);
        this._closeHandle();
        const quarantinedPaths = this._quarantineCorruptedFile('corrupt-open');
        const recovery = {
          code: LEDGER_ERROR_CODES.CORRUPTED,
          message,
          quarantinedPaths,
          recoveredAt: Date.now(),
          rebuilt: false,
        };
        this._lastRecovery = recovery;
        this._pendingRecovery = { ...recovery };
        this._lastError = message;
        this._lastErrorCode = LEDGER_ERROR_CODES.CORRUPTED;
        this._updatedAt = Date.now();
        try {
          this._openSqlite();
          recovery.rebuilt = true;
          this._pendingRecovery = { ...recovery };
          return true;
        } catch (secondError) {
          this._lastError = errorTextOf(secondError);
          this._degraded = {
            code: LEDGER_ERROR_CODES.CORRUPTED,
            message: this._lastError,
            retryable: true,
          };
          this._lastErrorCode = LEDGER_ERROR_CODES.CORRUPTED;
          this._updatedAt = Date.now();
          return false;
        }
      }
      if (isSqliteLockedError(error)) {
        const message = errorTextOf(error);
        this._closeHandle();
        this._degraded = {
          code: LEDGER_ERROR_CODES.LOCKED,
          message,
          retryable: true,
        };
        this._lastError = message;
        this._lastErrorCode = LEDGER_ERROR_CODES.LOCKED;
        this._updatedAt = Date.now();
        return false;
      }
      // 其他错误（例如路径是目录/无权限）保留原抛错语义，由上层 L2 加载器捕获降级。
      this._closeHandle();
      throw error;
    }
  }

  _quarantineCorruptedFile(reason = 'corrupt') {
    if (this.inMemory || !this.dbPath) return [];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const targets = [
      this.dbPath,
      `${this.dbPath}-wal`,
      `${this.dbPath}-shm`,
      `${this.dbPath}-journal`,
    ];
    const quarantined = [];
    for (const target of targets) {
      try {
        if (!fs.existsSync(target)) continue;
        let destination = `${target}.${reason}.corrupted-${stamp}`;
        let suffix = 1;
        while (fs.existsSync(destination)) {
          destination = `${target}.${reason}.corrupted-${stamp}-${suffix}`;
          suffix += 1;
        }
        try {
          fs.renameSync(target, destination);
        } catch {
          try {
            fs.copyFileSync(target, destination);
            fs.unlinkSync(target);
          } catch {
            continue;
          }
        }
        quarantined.push(destination);
      } catch {
        /* best effort; never block the main flow */
      }
    }
    this._quarantinePaths.push(...quarantined);
    return quarantined;
  }

  _closeHandle() {
    const db = this.db;
    this.db = null;
    if (!db) return;
    try {
      db.close();
    } catch {
      /* already closed or invalid */
    }
  }

  _clearDegraded() {
    this._degraded = null;
    this._lastError = '';
    this._lastErrorCode = '';
  }

  _markOperationSuccess() {
    this._consecutiveFailures = 0;
    this._lastSuccessAt = Date.now();
    this._updatedAt = this._lastSuccessAt;
    if (this._degraded && this._degraded.code === LEDGER_ERROR_CODES.LOCKED) this._clearDegraded();
  }

  _beforeOperation() {
    if (this._closed) {
      return ledgerFailurePayload(LEDGER_ERROR_CODES.CLOSED, 'SqliteDeltaLedger is closed', {
        retryable: false,
        supervisor: 'SQLite',
      });
    }
    if (this._pendingRecovery !== null) {
      const notice = this._pendingRecovery;
      this._pendingRecovery = null;
      return ledgerFailurePayload(
        LEDGER_ERROR_CODES.CORRUPTED,
        notice.message || 'SQLite ledger file was corrupted and quarantined.',
        {
          supervisor: 'SQLite',
          quarantinedPaths: Array.isArray(notice.quarantinedPaths)
            ? notice.quarantinedPaths.slice()
            : [],
          recovered: Boolean(this.db && notice.rebuilt === true),
        },
      );
    }
    if (!this.db && this._degraded && this._degraded.code === LEDGER_ERROR_CODES.LOCKED) {
      try {
        this._openSqlite();
        this._clearDegraded();
      } catch (error) {
        if (isSqliteCorruptError(error)) {
          return this._handleOperationError(error, { label: 'reopen' });
        }
        if (isSqliteLockedError(error)) {
          const message = errorTextOf(error);
          this._degraded = { code: LEDGER_ERROR_CODES.LOCKED, message, retryable: true };
          this._lastError = message;
          this._lastErrorCode = LEDGER_ERROR_CODES.LOCKED;
          this._updatedAt = Date.now();
          return ledgerFailurePayload(LEDGER_ERROR_CODES.LOCKED, message, {
            supervisor: 'SQLite',
          });
        }
        this._degraded = {
          code: LEDGER_ERROR_CODES.UNAVAILABLE,
          message: errorTextOf(error),
          retryable: true,
        };
        this._lastError = this._degraded.message;
        this._lastErrorCode = LEDGER_ERROR_CODES.UNAVAILABLE;
        return ledgerFailurePayload(LEDGER_ERROR_CODES.UNAVAILABLE, this._lastError, {
          supervisor: 'SQLite',
        });
      }
    }
    if (!this.db) {
      const code = this._degraded ? this._degraded.code : LEDGER_ERROR_CODES.UNAVAILABLE;
      const message = this._degraded
        ? this._degraded.message
        : 'SQLite ledger is unavailable';
      return ledgerFailurePayload(code, message, {
        supervisor: 'SQLite',
        retryable: this._degraded ? this._degraded.retryable !== false : true,
      });
    }
    return null;
  }

  _handleOperationError(error, context = {}) {
    const message = error instanceof Error ? error.message : String(error);
    this._lastError = message;
    this._updatedAt = Date.now();
    this._consecutiveFailures += 1;
    const text = errorTextOf(error);
    if (isSqliteCorruptError(error)) {
      this._lastErrorCode = LEDGER_ERROR_CODES.CORRUPTED;
      this._closeHandle();
      const quarantinedPaths = this._quarantineCorruptedFile(context.label || 'corrupt');
      let rebuilt = false;
      try {
        this._openSqlite();
        rebuilt = true;
      } catch (rebuildError) {
        this._lastError = errorTextOf(rebuildError);
        this._degraded = {
          code: LEDGER_ERROR_CODES.CORRUPTED,
          message: this._lastError,
          retryable: true,
        };
      }
      this._lastRecovery = {
        code: LEDGER_ERROR_CODES.CORRUPTED,
        message,
        quarantinedPaths,
        recoveredAt: Date.now(),
        rebuilt,
      };
      return ledgerFailurePayload(LEDGER_ERROR_CODES.CORRUPTED, message, {
        supervisor: 'SQLite',
        quarantinedPaths,
        recovered: rebuilt,
      });
    }
    if (isSqliteLockedError(error)) {
      this._lastErrorCode = LEDGER_ERROR_CODES.LOCKED;
      this._degraded = { code: LEDGER_ERROR_CODES.LOCKED, message, retryable: true };
      return ledgerFailurePayload(LEDGER_ERROR_CODES.LOCKED, message, {
        supervisor: 'SQLite',
      });
    }
    if (/SqliteDeltaLedger is closed/i.test(text)) {
      this._lastErrorCode = LEDGER_ERROR_CODES.CLOSED;
      return ledgerFailurePayload(LEDGER_ERROR_CODES.CLOSED, message, {
        retryable: false,
        supervisor: 'SQLite',
      });
    }
    this._lastErrorCode = LEDGER_ERROR_CODES.WRITE_FAILED;
    return ledgerFailurePayload(LEDGER_ERROR_CODES.WRITE_FAILED, message, {
      retryable: false,
      supervisor: 'SQLite',
    });
  }

  getHealthSnapshot() {
    const dbReady = Boolean(this.db);
    const pendingRecovery = this._pendingRecovery !== null;
    const degraded =
      Boolean(this._degraded) || pendingRecovery || (!dbReady && !this._closed);
    const updatedAt = this._updatedAt;
    return {
      name: 'SQLite',
      tier: 'L2',
      status: this._closed ? 'unavailable' : degraded ? 'degraded' : 'ready',
      ready: dbReady && !this._degraded && !pendingRecovery,
      degraded,
      code: this._degraded
        ? this._degraded.code
        : pendingRecovery
          ? LEDGER_ERROR_CODES.CORRUPTED
          : this._closed
            ? LEDGER_ERROR_CODES.CLOSED
            : null,
      retryable: this._degraded ? this._degraded.retryable !== false : false,
      available: this._sqlite !== null,
      inMemory: this.inMemory,
      dbPath: this.dbPath,
      lastError: this._lastError || '',
      lastErrorCode: this._lastErrorCode || '',
      consecutiveFailures: this._consecutiveFailures,
      quarantinedPaths: this._quarantinePaths.slice(),
      lastRecovery: this._lastRecovery
        ? {
            ...this._lastRecovery,
            quarantinedPaths: Array.isArray(this._lastRecovery.quarantinedPaths)
              ? this._lastRecovery.quarantinedPaths.slice()
              : [],
          }
        : null,
      lastSuccessAt: this._lastSuccessAt || null,
      updatedAt,
      timeoutMs: 5000,
      concurrencyLimit: 1,
      circuitOpenUntil: 0,
    };
  }

  /** 手动尝试从锁死/不可用状态恢复（不抛异常）。 */
  recover() {
    if (this._closed) {
      return ledgerFailurePayload(LEDGER_ERROR_CODES.CLOSED, 'SqliteDeltaLedger is closed', {
        retryable: false,
        supervisor: 'SQLite',
      });
    }
    if (this.db) {
      this._clearDegraded();
      return { ok: true, supervisor: 'SQLite' };
    }
    try {
      this._openSqlite();
      this._clearDegraded();
      this._updatedAt = Date.now();
      return { ok: true, supervisor: 'SQLite' };
    } catch (error) {
      return this._handleOperationError(error, { label: 'recover' });
    }
  }

  /** 幂等安全迁移：仅对旧库缺失的 W3 可选列执行 ALTER TABLE ADD COLUMN。 */
  _migrateRequestDeltaColumns() {
    const db = this._requireDb();
    const existing = new Set(
      db
        .prepare('PRAGMA table_info(request_deltas)')
        .all()
        .map((row) => String(row.name)),
    );
    for (const column of CONTROLLER_EXTRA_COLUMNS) {
      if (existing.has(column.name)) continue;
      db.exec(`ALTER TABLE request_deltas ADD COLUMN ${column.name} ${column.definition}`);
    }
  }

  _requireDb() {
    if (!this.db) throw new Error('SqliteDeltaLedger is closed');
    return this.db;
  }

  /**
   * 写入一条单次模型请求 delta（Append-Only INSERT）。
   * 若未提供 L1 token 但给了 promptText / completionText / messages，
   * 自动调用 `attributeRequestTokens` 走 L2 回退。
   * 任何异常都被吞掉并返回 `{ ...normalized, writeError }`。
   *
   * @param {Record<string, any>} entry
   * @returns {Record<string, any>}
   */
  recordRequestDelta(entry = {}) {
    const gate = this._beforeOperation();
    if (gate !== null) return { ...emptyDeltaRecord(), ...gate };
    let record = null;
    try {
      const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const usagePayload = buildUsageSource(source);
      const attribution = attributeRequestTokens({
        usage: usagePayload ?? undefined,
        promptText: pick(source, ['promptText', 'prompt_text']),
        completionText: pick(source, ['completionText', 'completion_text']),
        messages: source.messages,
        model: source.model,
      });

      let sourceLayer = attribution.sourceLayer;
      let inputTokens = attribution.inputTokens;
      let cachedInputTokens = attribution.cachedInputTokens;
      let uncachedInputTokens = attribution.uncachedInputTokens;
      let reasoningOutputTokens = attribution.reasoningOutputTokens;
      let outputTokens = attribution.outputTokens;
      let estimatedInputTokens = attribution.estimatedInputTokens;
      let estimatedOutputTokens = attribution.estimatedOutputTokens;

      if (sourceLayer === 'L2_estimate') {
        const explicitEstimatedInput = toCount(pick(source, ['estimatedInputTokens', 'estimated_input_tokens']));
        const explicitEstimatedOutput = toCount(pick(source, ['estimatedOutputTokens', 'estimated_output_tokens']));
        if (estimatedInputTokens === 0 && explicitEstimatedInput > 0) estimatedInputTokens = explicitEstimatedInput;
        if (estimatedOutputTokens === 0 && explicitEstimatedOutput > 0) {
          estimatedOutputTokens = explicitEstimatedOutput;
        }
        inputTokens = estimatedInputTokens;
        uncachedInputTokens = estimatedInputTokens;
        cachedInputTokens = 0;
        reasoningOutputTokens = 0;
        outputTokens = estimatedOutputTokens;
      }

      const providerRaw = typeof source.provider === 'string' ? source.provider.trim() : '';
      const provider = USAGE_PROVIDERS.has(providerRaw) ? providerRaw : 'codex';
      const sessionId = toStrOrNull(pick(source, ['sessionId', 'session_id']));
      const threadId = toStrOrNull(pick(source, ['threadId', 'thread_id']));
      const turnId = toStrOrNull(pick(source, ['turnId', 'turn_id']));
      const taskId = toStrOrNull(pick(source, ['taskId', 'task_id']));
      const timestamp = toIsoTimestamp(pick(source, ['timestamp', 'ts', 'observedAt']));
      const parsedTs = Date.parse(timestamp);
      const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      const cohort =
        source.cohort === 'baseline' || source.cohort === 'treatment' ? source.cohort : null;
      const meta = toObjectOrNull(source.meta);

      const usageQualityRaw = pick(source, ['usageQuality', 'usage_quality']);
      const usageQuality =
        usageQualityRaw === 'measured' || usageQualityRaw === 'estimated'
          ? usageQualityRaw
          : sourceLayer === 'L1_usage'
            ? 'measured'
            : 'estimated';
      const usageSourceRaw = toStrOrNull(pick(source, ['usageSource', 'usage_source']));
      const usageSource =
        usageSourceRaw ?? (sourceLayer === 'L1_usage' ? 'provider_reported' : 'local_estimate');
      const explicitOutputCost = pick(source, ['outputCost', 'output_cost']);
      const outputCost =
        explicitOutputCost !== undefined && explicitOutputCost !== null
          ? round(toNonNegativeNumber(explicitOutputCost), 6)
          : computeOutputCost(outputTokens);
      const emptyPollCount = toCount(pick(source, ['emptyPollCount', 'empty_poll_count']));
      const totalPollCount = toCount(
        pick(source, ['totalPollCount', 'total_poll_count', 'pollCount', 'poll_count']),
      );
      const explicitEmptyPollRatio = pick(source, ['emptyPollRatio', 'empty_poll_ratio']);
      const emptyPollRatio =
        explicitEmptyPollRatio !== undefined && explicitEmptyPollRatio !== null
          ? clamp01(explicitEmptyPollRatio)
          : totalPollCount > 0
            ? round(emptyPollCount / totalPollCount, 4)
            : 0;
      const duplicateReadCount = toCount(
        pick(source, ['duplicateReadCount', 'duplicate_read_count']),
      );
      const totalReadCount = toCount(
        pick(source, ['totalReadCount', 'total_read_count', 'readCount', 'read_count']),
      );
      const explicitDuplicateReadRatio = pick(source, [
        'duplicateReadRatio',
        'duplicate_read_ratio',
      ]);
      const duplicateReadRatio =
        explicitDuplicateReadRatio !== undefined && explicitDuplicateReadRatio !== null
          ? clamp01(explicitDuplicateReadRatio)
          : totalReadCount > 0
            ? round(duplicateReadCount / totalReadCount, 4)
            : 0;
      const offloadedExecCount = toCount(
        pick(source, ['offloadedExecCount', 'offloaded_exec_count']),
      );
      const totalExecCount = toCount(pick(source, ['totalExecCount', 'total_exec_count']));
      const taskSuccessRaw = pick(source, [
        'taskSuccess',
        'task_success',
        'success',
        'accepted',
        'strictAcceptancePass',
      ]);
      const taskSuccess =
        typeof taskSuccessRaw === 'boolean'
          ? taskSuccessRaw
          : taskSuccessRaw === 1 || taskSuccessRaw === 'true'
            ? true
            : taskSuccessRaw === 0 || taskSuccessRaw === 'false'
              ? false
              : null;
      const explicitDedupeKey = toStrOrNull(pick(source, ['dedupeKey', 'dedupe_key']));
      const requestId = toStrOrNull(pick(source, ['requestId', 'request_id']));
      const dedupeKey =
        explicitDedupeKey ??
        (requestId !== null ? `${provider}:${requestId}:${turnId ?? ''}` : null);

      record = {
        eventType: 'request_delta',
        provider,
        timestamp,
        sessionId,
        threadId,
        turnId,
        taskId,
        workspaceRoot: toStrOrNull(pick(source, ['workspaceRoot', 'workspace_root'])),
        mode: toStrOrNull(source.mode),
        phase: toStrOrNull(source.phase),
        model: toStrOrNull(attribution.model ?? source.model),
        requestedModel: toStrOrNull(pick(source, ['requestedModel', 'requested_model'])),
        reasoningEffort: toStrOrNull(pick(source, ['reasoningEffort', 'reasoning_effort'])),
        requestSeq: toCount(pick(source, ['requestSeq', 'request_seq', 'requestIndex'])),
        sourceLayer,
        cohort,
        experimentTag: toStrOrNull(pick(source, ['experimentTag', 'experiment_tag'])),
        inputTokens,
        cachedInputTokens,
        uncachedInputTokens,
        reasoningOutputTokens,
        outputTokens,
        cacheWriteTokens: toCount(pick(source, ['cacheWriteTokens', 'cache_write_tokens'])),
        prefixHash: toStrOrNull(pick(source, ['prefixHash', 'prefix_hash'])),
        heartbeatCost: toNonNegativeNumber(pick(source, ['heartbeatCost', 'heartbeat_cost'])),
        coldReentryCost: toNonNegativeNumber(pick(source, ['coldReentryCost', 'cold_reentry_cost'])),
        estimatedInputTokens,
        estimatedOutputTokens,
        elapsedMs: toCount(pick(source, ['elapsedMs', 'elapsed_ms'])),
        toolCallsCount: toCount(pick(source, ['toolCallsCount', 'tool_calls_count', 'toolCalls'])),
        meta,
        dedupeKey,
        usageQuality,
        usageSource,
        outputCost,
        emptyPollCount,
        emptyPollRatio,
        duplicateReadCount,
        duplicateReadRatio,
        offloadedExecCount,
        totalExecCount,
        taskSuccess,
      };

      const metaJson = meta === null ? null : JSON.stringify(meta);
      const db = this._requireDb();
      if (record.dedupeKey !== null) {
        const existing = this._selectByDedupeStatement.get(record.dedupeKey);
        if (existing) {
          this._markOperationSuccess();
          return { ...rowToDelta(existing), deduplicated: true };
        }
      }
      const result = db
        .prepare(INSERT_DELTA_SQL)
        .run(
          record.eventType,
          record.provider,
          record.timestamp,
          tsMs,
          record.sessionId,
          record.threadId,
          record.turnId,
          record.taskId,
          record.workspaceRoot,
          record.mode,
          record.phase,
          record.model,
          record.requestedModel,
          record.reasoningEffort,
          record.requestSeq,
          record.sourceLayer,
          record.cohort,
          record.experimentTag,
          record.inputTokens,
          record.cachedInputTokens,
          record.uncachedInputTokens,
          record.reasoningOutputTokens,
          record.outputTokens,
          record.cacheWriteTokens,
          record.prefixHash,
          record.heartbeatCost,
          record.coldReentryCost,
          record.estimatedInputTokens,
          record.estimatedOutputTokens,
          record.elapsedMs,
          record.toolCallsCount,
          metaJson,
          record.dedupeKey,
          record.usageQuality,
          record.usageSource,
          record.outputCost,
          record.emptyPollCount,
          record.emptyPollRatio,
          record.duplicateReadCount,
          record.duplicateReadRatio,
          record.offloadedExecCount,
          record.totalExecCount,
          record.taskSuccess === null ? null : record.taskSuccess ? 1 : 0,
        );
      this._markOperationSuccess();
      return { id: Number(result.lastInsertRowid), ...record };
    } catch (error) {
      const failure = this._handleOperationError(error, { label: 'record-request-delta' });
      if (
        record &&
        record.dedupeKey &&
        failure.code !== LEDGER_ERROR_CODES.LOCKED &&
        failure.code !== LEDGER_ERROR_CODES.CORRUPTED
      ) {
        try {
          const existing = this._requireDb()
            .prepare(
              `SELECT ${SELECT_DELTA_COLUMNS} FROM request_deltas WHERE dedupe_key = ? LIMIT 1`,
            )
            .get(record.dedupeKey);
          if (existing) return { ...rowToDelta(existing), deduplicated: true };
        } catch {
          // 去重兜底查询失败时继续返回原始 writeError
        }
      }
      const fallback = record ?? emptyDeltaRecord();
      return { ...fallback, ...failure };
    }
  }

  /**
   * 写入一条配额快照（Append-Only INSERT）。
   *
   * @param {Record<string, any>} entry
   * @returns {Record<string, any>}
   */
  recordQuota(entry = {}) {
    const gate = this._beforeOperation();
    if (gate !== null) {
      return {
        provider: 'dsh',
        timestamp: new Date().toISOString(),
        planType: null,
        source: 'sqlite-delta-ledger',
        window5h: null,
        window7d: null,
        ...gate,
      };
    }
    let row = null;
    try {
      const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const providerRaw = typeof source.provider === 'string' ? source.provider.trim() : '';
      const provider = QUOTA_PROVIDERS.has(providerRaw) ? providerRaw : 'codex';
      const timestamp = toIsoTimestamp(pick(source, ['timestamp', 'ts', 'observedAt']));
      const parsedTs = Date.parse(timestamp);
      const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      const planType = toStrOrNull(pick(source, ['planType', 'plan_type']));
      const sourceLabel = toStrOrNull(source.source) ?? 'sqlite-delta-ledger';
      const window5hJson = serializeJsonOrNull(
        pick(source, ['window5h', 'window5hJson', 'window5h_json']),
      );
      const window7dJson = serializeJsonOrNull(
        pick(source, ['window7d', 'window7dJson', 'window7d_json']),
      );
      row = {
        provider,
        timestamp,
        planType,
        source: sourceLabel,
        window5h: window5hJson,
        window7d: window7dJson,
      };
      const result = this._requireDb()
        .prepare(INSERT_QUOTA_SQL)
        .run(provider, timestamp, tsMs, planType, sourceLabel, window5hJson, window7dJson);
      this._markOperationSuccess();
      return { id: Number(result.lastInsertRowid), ...row };
    } catch (error) {
      const failure = this._handleOperationError(error, { label: 'record-quota' });
      return {
        ...(row ?? {
          provider: 'codex',
          timestamp: new Date().toISOString(),
          planType: null,
          source: 'sqlite-delta-ledger',
          window5h: null,
          window7d: null,
        }),
        ...failure,
      };
    }
  }

  /**
   * 按条件查询 delta（SELECT）。
   *
   * @param {Record<string, any>} [filter]
   * @returns {Array<Record<string, any>>}
   */
  queryDeltas(filter = {}) {
    const opts = filter && typeof filter === 'object' ? filter : {};
    const clauses = [];
    const params = [];
    const addEquals = (column, value) => {
      if (value === undefined || value === null) return;
      if (typeof value === 'string' && value.trim() === '') return;
      clauses.push(`${column} = ?`);
      params.push(typeof value === 'string' ? value.trim() : value);
    };

    addEquals('provider', opts.provider);
    addEquals('session_id', opts.sessionId ?? opts.session_id);
    addEquals('thread_id', opts.threadId ?? opts.thread_id);
    addEquals('turn_id', opts.turnId ?? opts.turn_id);
    addEquals('task_id', opts.taskId ?? opts.task_id);
    addEquals('workspace_root', opts.workspaceRoot ?? opts.workspace_root);
    addEquals('mode', opts.mode);
    addEquals('cohort', opts.cohort);
    addEquals('experiment_tag', opts.experimentTag ?? opts.experiment_tag);
    addEquals('source_layer', opts.sourceLayer ?? opts.source_layer);
    addEquals('dedupe_key', opts.dedupeKey ?? opts.dedupe_key);
    addEquals('usage_quality', opts.usageQuality ?? opts.usage_quality);

    const sinceMs = toEpochMs(opts.sinceMs);
    if (sinceMs !== null) {
      clauses.push('ts_ms >= ?');
      params.push(sinceMs);
    }
    const untilMs = toEpochMs(opts.untilMs);
    if (untilMs !== null) {
      clauses.push('ts_ms <= ?');
      params.push(untilMs);
    }

    let sql = `SELECT ${SELECT_DELTA_COLUMNS} FROM request_deltas`;
    if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY ts_ms ASC, id ASC';

    const limitNumeric = Number(opts.limit);
    if (Number.isFinite(limitNumeric) && limitNumeric > 0) {
      sql += ' LIMIT ?';
      params.push(Math.trunc(limitNumeric));
    }

    try {
      const rows = this._requireDb().prepare(sql).all(...params);
      this._markOperationSuccess();
      return rows.map(rowToDelta);
    } catch (error) {
      const failure = this._handleOperationError(error, { label: 'query-deltas' });
      const empty = [];
      for (const key of [
        'ok',
        'degraded',
        'code',
        'retryable',
        'writeError',
        'error',
        'quarantinedPaths',
      ]) {
        if (failure[key] !== undefined) {
          Object.defineProperty(empty, key, {
            value: failure[key],
            enumerable: false,
            configurable: true,
          });
        }
      }
      return empty;
    }
  }

  /**
   * 汇总近期窗口内的控制器指标（只读）：token 总量、缓存命中率、uncached
   * 半窗斜率比值与保活/冷回入成本。
   *
   * @param {{ provider?: string, windowMs?: number, nowMs?: number }} [options]
   * @returns {Record<string, number | null>}
   */
  getRecentControllerMetrics(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const provider =
      typeof opts.provider === 'string' && opts.provider.trim() !== '' ? opts.provider.trim() : 'agy';
    const windowNumeric = Number(opts.windowMs);
    const windowMs =
      Number.isFinite(windowNumeric) && windowNumeric > 0 ? Math.trunc(windowNumeric) : 15 * 60 * 1000;
    const nowNumeric = Number(opts.nowMs);
    const nowMs =
      Number.isFinite(nowNumeric) && nowNumeric > 0 ? Math.trunc(nowNumeric) : Date.now();
    const windowStartMs = nowMs - windowMs;
    const midMs = windowStartMs + Math.floor(windowMs / 2);

    const rows = this.queryDeltas({ provider, sinceMs: windowStartMs, untilMs: nowMs });
    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalUncachedInputTokens = 0;
    let totalCacheWriteTokens = 0;
    let totalOutputTokens = 0;
    let totalHeartbeatCost = 0;
    let totalColdReentryCost = 0;
    let earlierUncached = 0;
    let laterUncached = 0;

    for (const row of rows) {
      const input = toCount(row.inputTokens);
      const cached = toCount(row.cachedInputTokens);
      const uncached = toCount(row.uncachedInputTokens);
      totalInputTokens += input;
      totalCachedInputTokens += cached;
      totalUncachedInputTokens += uncached;
      totalCacheWriteTokens += toCount(row.cacheWriteTokens);
      totalOutputTokens += toCount(row.outputTokens);
      totalHeartbeatCost += toNonNegativeNumber(row.heartbeatCost);
      totalColdReentryCost += toNonNegativeNumber(row.coldReentryCost);

      const rowMs = Date.parse(row.timestamp);
      if (Number.isFinite(rowMs) && rowMs < midMs) earlierUncached += uncached;
      else laterUncached += uncached;
    }

    let uncachedSlope = 0;
    if (earlierUncached > 0) {
      uncachedSlope = round(laterUncached / earlierUncached, 4);
    } else if (laterUncached > 0) {
      uncachedSlope = null;
    }

    return {
      requestCount: rows.length,
      totalInputTokens,
      totalCachedInputTokens,
      totalUncachedInputTokens,
      totalCacheWriteTokens,
      totalOutputTokens,
      cacheHitRate: totalInputTokens > 0 ? round(totalCachedInputTokens / totalInputTokens, 4) : 0,
      uncachedSlope,
      totalHeartbeatCost: round(totalHeartbeatCost, 6),
      totalColdReentryCost: round(totalColdReentryCost, 6),
    };
  }

  /**
   * 汇总统计：请求数、去重 turn 数、按 provider/model/sourceLayer 分布与 5 维 token。
   *
   * @param {Record<string, any>} [filter]
   * @returns {Record<string, any>}
   */
  summarize(filter = {}) {
    const opts = filter && typeof filter === 'object' ? filter : {};
    const rows = this.queryDeltas({ ...opts, limit: undefined });
    const taskId = toStrOrNull(opts.taskId ?? opts.task_id);
    return buildSummaryResult(rows, taskId ? { taskId } : {});
  }

  /**
   * 按 taskId 串联 AGY + Codex + DSH 三端用量：返回分端明细 `byProvider`、
   * 三端总计 `totals`、measured/estimated 分层 `byUsageQuality` 与覆盖缺口
   * `coverage`（显式暴露未计量端，防止成本隐形转嫁）。
   *
   * @param {string} taskId
   * @param {Record<string, any>} [filter]
   * @returns {Record<string, any>}
   */
  summarizeTask(taskId, filter = {}) {
    const id = toStrOrNull(taskId);
    if (id === null) throw new Error('summarizeTask requires a non-empty taskId');
    const opts = filter && typeof filter === 'object' ? filter : {};
    const rows = this.queryDeltas({ ...opts, taskId: id, limit: undefined });
    return buildSummaryResult(rows, { taskId: id });
  }

  /**
   * 配对 A/B 对比视图。
   *
   * - 传 `splitAtMs`：按时间戳切分 baseline（ts < splitAtMs）与 treatment（ts >= splitAtMs）；
   * - 否则：按 `cohort='baseline'` vs `cohort='treatment'` 聚合。
   *
   * @param {Record<string, any>} [options]
   * @returns {{ baseline: Record<string, any>, treatment: Record<string, any>, delta: Record<string, any>, externalMetrics: Record<string, any> }}
   */
  compareAB(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const baseFilter = {};
    if (opts.provider !== undefined) baseFilter.provider = opts.provider;
    if (opts.mode !== undefined) baseFilter.mode = opts.mode;
    const experimentTag = opts.experimentTag ?? opts.experiment_tag;
    if (experimentTag !== undefined) baseFilter.experimentTag = experimentTag;
    if (opts.workspaceRoot !== undefined) baseFilter.workspaceRoot = opts.workspaceRoot;
    if (opts.taskId !== undefined) baseFilter.taskId = opts.taskId;
    if (opts.task_id !== undefined) baseFilter.taskId = opts.task_id;
    if (opts.sinceMs !== undefined) baseFilter.sinceMs = opts.sinceMs;
    if (opts.untilMs !== undefined) baseFilter.untilMs = opts.untilMs;

    const rows = this.queryDeltas(baseFilter);
    const splitAtMs = toEpochMs(opts.splitAtMs);

    let baselineRows;
    let treatmentRows;
    if (splitAtMs !== null) {
      baselineRows = [];
      treatmentRows = [];
      for (const row of rows) {
        const rowMs = Date.parse(row.timestamp);
        if (Number.isFinite(rowMs) && rowMs < splitAtMs) baselineRows.push(row);
        else treatmentRows.push(row);
      }
    } else {
      baselineRows = rows.filter((row) => row.cohort === 'baseline');
      treatmentRows = rows.filter((row) => row.cohort === 'treatment');
    }

    const baseline = buildAbGroup(baselineRows);
    const treatment = buildAbGroup(treatmentRows);

    const costReductionPct = costReductionPctOf(
      baseline.totals.totalCost,
      treatment.totals.totalCost,
    );
    const hasSuccessData = baseline.taskCount > 0 && treatment.taskCount > 0;
    const successRateDelta = hasSuccessData
      ? round(treatment.successRate - baseline.successRate, 4)
      : null;
    const p95DurationIncreasePct = durationIncreasePctOf(
      baseline.p95DurationMs,
      treatment.p95DurationMs,
    );
    const costGatePassed = Number.isFinite(costReductionPct) && costReductionPct >= 25;
    const successGatePassed = Number.isFinite(successRateDelta) && successRateDelta >= 0;
    const durationGatePassed =
      Number.isFinite(p95DurationIncreasePct) && p95DurationIncreasePct <= 10;
    const regressionGate = {
      passed: costGatePassed && successGatePassed && durationGatePassed,
      costReductionPct,
      successRateDelta,
      p95DurationIncreasePct,
      thresholds: {
        costReductionPct: 25,
        successRateDelta: 0,
        p95DurationIncreasePct: 10,
      },
      checks: {
        costReduction: {
          passed: costGatePassed,
          actual: costReductionPct,
          threshold: 25,
          operator: '>=',
          description: '三端总成本（加权输入成本 + 输出成本）下降 >= 25%',
        },
        successRate: {
          passed: successGatePassed,
          actual: successRateDelta,
          threshold: 0,
          operator: '>=',
          description: '任务成功率不下降（delta >= 0）',
        },
        p95Duration: {
          passed: durationGatePassed,
          actual: p95DurationIncreasePct,
          threshold: 10,
          operator: '<=',
          description: '任务耗时 P95 增幅 <= 10%',
        },
      },
    };

    const delta = {
      inputTokensPerTurnPct: pctChange(baseline.inputTokensPerTurn, treatment.inputTokensPerTurn),
      uncachedInputPerTurnPct: pctChange(baseline.uncachedInputPerTurn, treatment.uncachedInputPerTurn),
      requestsPerTurnPct: pctChange(baseline.requestsPerTurn, treatment.requestsPerTurn),
      cacheHitRateDiff: round(treatment.cacheHitRate - baseline.cacheHitRate),
      weightedInputCostPct: pctChange(
        baseline.totals.weightedInputCost,
        treatment.totals.weightedInputCost,
      ),
      cachedCostShareDiff: round(treatment.cachedCostShare - baseline.cachedCostShare),
      elapsedMsPerTurnPct: pctChange(baseline.elapsedMsPerTurn, treatment.elapsedMsPerTurn),
      totalCostPct: pctChange(baseline.totals.totalCost, treatment.totals.totalCost),
      outputCostPct: pctChange(baseline.totals.outputCost, treatment.totals.outputCost),
      p95DurationPct: pctChange(baseline.p95DurationMs, treatment.p95DurationMs),
      successRateDelta,
      emptyPollRatioDiff: round(treatment.emptyPollRatio - baseline.emptyPollRatio),
      duplicateReadRatioDiff: round(treatment.duplicateReadRatio - baseline.duplicateReadRatio),
      offloadRateDiff: round(treatment.offloadRate - baseline.offloadRate),
    };

    return {
      costFormula: ASTRA_INPUT_COST_FORMULA,
      outputCostFormula: ASTRA_OUTPUT_COST_FORMULA,
      baseline,
      treatment,
      delta,
      regressionGate,
      externalMetrics: {
        readGuard: summarizeReadGuardFile(opts.readGuardMetricsPath),
        waitContinue: summarizeWaitObservability(opts.waitObservability),
      },
    };
  }

  /** 安全关闭连接（幂等）。 */
  close() {
    this._closed = true;
    this._updatedAt = Date.now();
    if (!this.db) return;
    const db = this.db;
    this.db = null;
    try {
      db.close();
    } catch {
      // 已关闭或连接失效时保持幂等
    }
  }
}
