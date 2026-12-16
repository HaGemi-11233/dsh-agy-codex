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
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_request_deltas_provider_timestamp
  ON request_deltas (provider, timestamp);
CREATE INDEX IF NOT EXISTS idx_request_deltas_experiment_cohort
  ON request_deltas (experiment_tag, cohort);
CREATE INDEX IF NOT EXISTS idx_request_deltas_session_turn_seq
  ON request_deltas (session_id, turn_id, request_seq);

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

/** W3 保活/收益评估可选列：旧库启动时按 PRAGMA table_info 幂等补齐。 */
const CONTROLLER_EXTRA_COLUMNS = Object.freeze([
  { name: 'cache_write_tokens', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'prefix_hash', definition: 'TEXT' },
  { name: 'heartbeat_cost', definition: 'REAL NOT NULL DEFAULT 0' },
  { name: 'cold_reentry_cost', definition: 'REAL NOT NULL DEFAULT 0' },
]);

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
  elapsed_ms, tool_calls_count, meta_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
  elapsed_ms, tool_calls_count, meta_json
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
  };
}

/** @param {Record<string, any>} row */
function rowToDelta(row) {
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
}

function finalizeBucket(bucket) {
  bucket.cacheHitRate = bucket.inputTokens > 0 ? round(bucket.cachedInputTokens / bucket.inputTokens) : 0;
  return bucket;
}

/** 去重 turn 的键：优先 (sessionId, turnId)，其次 taskId，缺省按请求自身计。 */
function turnKey(row) {
  const turn = typeof row.turnId === 'string' && row.turnId !== '' ? row.turnId : '';
  if (turn !== '') return `${row.sessionId ?? ''}::${turn}`;
  const task = typeof row.taskId === 'string' && row.taskId !== '' ? row.taskId : '';
  if (task !== '') return `task:${task}`;
  return `row:${row.id}`;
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
  const totalRequests = rows.length;
  const totalTurns = turns.size;
  const inputTokensPerTurn = totalTurns > 0 ? round(bucket.inputTokens / totalTurns) : 0;
  const uncachedInputPerTurn = totalTurns > 0 ? round(bucket.uncachedInputTokens / totalTurns) : 0;
  const requestsPerTurn = totalTurns > 0 ? round(totalRequests / totalTurns) : 0;
  const elapsedMsPerTurn = totalTurns > 0 ? round(bucket.elapsedMs / totalTurns) : 0;
  return {
    totalRequests,
    totalTurns,
    inputTokensPerTurn,
    uncachedInputPerTurn,
    requestsPerTurn,
    cacheHitRate: bucket.cacheHitRate,
    elapsedMsPerTurn,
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
    },
  };
}

function pctChange(baseline, treatment) {
  if (!Number.isFinite(baseline) || !Number.isFinite(treatment)) return 0;
  if (baseline === 0) return treatment === 0 ? 0 : null;
  return round(((treatment - baseline) / baseline) * 100, 2);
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
   * @param {{ dbPath?: string, inMemory?: boolean }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const sqlite = loadSqlite();
    if (!sqlite) {
      throw new Error('node:sqlite DatabaseSync is not available in this Node.js runtime');
    }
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
    this.db = new sqlite.DatabaseSync(dbPath);
    if (!inMemory) this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
    this._migrateRequestDeltaColumns();
    this._insertDeltaStatement = this.db.prepare(INSERT_DELTA_SQL);
    this._insertQuotaStatement = this.db.prepare(INSERT_QUOTA_SQL);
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
    let record = null;
    try {
      const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const usageSource = buildUsageSource(source);
      const attribution = attributeRequestTokens({
        usage: usageSource ?? undefined,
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
      const timestamp = toIsoTimestamp(pick(source, ['timestamp', 'ts', 'observedAt']));
      const parsedTs = Date.parse(timestamp);
      const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      const cohort =
        source.cohort === 'baseline' || source.cohort === 'treatment' ? source.cohort : null;
      const meta = toObjectOrNull(source.meta);

      record = {
        eventType: 'request_delta',
        provider,
        timestamp,
        sessionId: toStrOrNull(pick(source, ['sessionId', 'session_id'])),
        threadId: toStrOrNull(pick(source, ['threadId', 'thread_id'])),
        turnId: toStrOrNull(pick(source, ['turnId', 'turn_id'])),
        taskId: toStrOrNull(pick(source, ['taskId', 'task_id'])),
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
      };

      const metaJson = meta === null ? null : JSON.stringify(meta);
      const result = this._requireDb()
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
        );
      return { id: Number(result.lastInsertRowid), ...record };
    } catch (error) {
      const fallback = record ?? emptyDeltaRecord();
      return {
        ...fallback,
        writeError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 写入一条配额快照（Append-Only INSERT）。
   *
   * @param {Record<string, any>} entry
   * @returns {Record<string, any>}
   */
  recordQuota(entry = {}) {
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
      return { id: Number(result.lastInsertRowid), ...row };
    } catch (error) {
      return {
        ...(row ?? {
          provider: 'codex',
          timestamp: new Date().toISOString(),
          planType: null,
          source: 'sqlite-delta-ledger',
          window5h: null,
          window7d: null,
        }),
        writeError: error instanceof Error ? error.message : String(error),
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

    const rows = this._requireDb().prepare(sql).all(...params);
    return rows.map(rowToDelta);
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

    const byProvider = {
      agy: emptyBucket(),
      codex: emptyBucket(),
      dsh: emptyBucket(),
    };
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
      elapsedMs: 0,
      toolCallsCount: 0,
    };
    const sourceLayerCounts = { L1_usage: 0, L2_estimate: 0 };
    const turns = new Set();

    for (const row of rows) {
      turns.add(turnKey(row));

      const providerKey = USAGE_PROVIDERS.has(row.provider) ? row.provider : 'codex';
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
    for (const bucket of Object.values(byProvider)) finalizeBucket(bucket);
    for (const bucket of Object.values(byModel)) finalizeBucket(bucket);

    const totalRequests = rows.length;
    const totalTurns = turns.size;
    const avgRequestsPerTurn = totalTurns > 0 ? round(totalRequests / totalTurns) : 0;

    return {
      totalRequests,
      totalTurns,
      avgRequestsPerTurn,
      byProvider,
      byModel,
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

    const delta = {
      inputTokensPerTurnPct: pctChange(baseline.inputTokensPerTurn, treatment.inputTokensPerTurn),
      uncachedInputPerTurnPct: pctChange(baseline.uncachedInputPerTurn, treatment.uncachedInputPerTurn),
      requestsPerTurnPct: pctChange(baseline.requestsPerTurn, treatment.requestsPerTurn),
      cacheHitRateDiff: round(treatment.cacheHitRate - baseline.cacheHitRate),
      elapsedMsPerTurnPct: pctChange(baseline.elapsedMsPerTurn, treatment.elapsedMsPerTurn),
    };

    return {
      baseline,
      treatment,
      delta,
      externalMetrics: {
        readGuard: summarizeReadGuardFile(opts.readGuardMetricsPath),
        waitContinue: summarizeWaitObservability(opts.waitObservability),
      },
    };
  }

  /** 安全关闭连接（幂等）。 */
  close() {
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
