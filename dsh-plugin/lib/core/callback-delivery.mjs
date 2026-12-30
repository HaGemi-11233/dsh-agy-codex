/**
 * `callback-delivery.mjs` — D-1 零依赖投递账本与租约真源。
 *
 * 设计硬约束（必须保持）：
 *   - 仅使用 Node 内置 `node:fs` / `node:path` / `node:crypto`；
 *     严禁引入 `node:sqlite`（会触发 ExperimentalWarning 污染 MCP stdio）；
 *   - 账本为 JSON 文件，同目录临时文件 + `fs.renameSync` 原子替换；
 *   - 单事件投递租约互斥：被动上下文领取（claimForContext）与主动唤醒领取
 *     （leaseForWake）共用同一个内存 CAS 入口，杜绝双通道重复消费；
 *   - 主动唤醒越过提交边界后（submitting）只能进入 delivered 或 uncertain；
 *     `uncertain` 永不自动重发；
 *   - 租约过期只允许把 `leased_context` / `leased_wake` 回收为 `pending`；
 *   - 因果链跳数硬上限 `MAX_AUTO_WAKE_HOPS = 2`；缺少可信因果信息的旧事件
 *     只能被动领取，不能主动唤醒。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

export const CALLBACK_DELIVERY_SCHEMA_VERSION = 1;
export const CALLBACK_DELIVERY_FILENAME = 'callback-deliveries.json';
export const CALLBACK_DELIVERY_STATES = Object.freeze([
  'pending',
  'leased_context',
  'context_claimed',
  'leased_wake',
  'submitting',
  'delivered',
  'uncertain',
  'acknowledged',
]);
export const MAX_AUTO_WAKE_HOPS = 2;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const COALESCE_WINDOW_MS = 1500;
export const MAX_COALESCE_EVENTS = 6;
export const MAX_SUMMARY_BYTES = 2048;
export const DEFAULT_CALLBACK_LEASE_MS = 15_000;
export const CALLBACK_LEASE_MS = DEFAULT_CALLBACK_LEASE_MS;

const STATE_SET = new Set(CALLBACK_DELIVERY_STATES);
const RECOVERABLE_LEASE_STATES = new Set(['leased_context', 'leased_wake']);

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function trimText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function textOrNull(value) {
  const text = trimText(value);
  return text === '' ? null : text;
}

function finiteNumberOrNull(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? Math.floor(ms) : null;
  }
  const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof numeric === 'number' && Number.isFinite(numeric) ? Math.floor(numeric) : null;
}

function resolveNow(value, fallback) {
  const numeric = finiteNumberOrNull(value);
  return numeric === null ? fallback : numeric;
}

function normalizeHopCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
}

function nonNegativeInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback;
}

function utf8ByteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

/** 按 UTF-8 字节上限在码点边界截断。 */
export function truncateUtf8Bytes(value, maxBytes) {
  const text = String(value ?? '');
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) >= 0 ? Math.floor(Number(maxBytes)) : 0;
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= limit) return { text, byteLength: buffer.length, truncated: false };
  let end = limit;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  const sliced = buffer.subarray(0, end).toString('utf8');
  return { text: sliced, byteLength: Buffer.byteLength(sliced, 'utf8'), truncated: true };
}

function normalizeWorkspaceForCompare(workspaceRoot) {
  const raw = trimText(workspaceRoot);
  if (raw === '') return '';
  let resolved = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  if (resolved === '') resolved = '/';
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameWorkspace(left, right) {
  const a = normalizeWorkspaceForCompare(left);
  const b = normalizeWorkspaceForCompare(right);
  return a === b;
}

/** 稳定投递 id：与 job-runtime 的 `deliveryIdForJob` 保持一致。 */
export function deliveryIdForJob(jobId) {
  const id = trimText(jobId);
  return id === '' ? '' : `job_callback:${id}`;
}

export function resolveCallbackDeliveryFile(options = {}) {
  const raw = isPlainObject(options) ? options : {};
  const explicit = trimText(raw.ledgerFile) || trimText(raw.filePath);
  if (explicit !== '') return path.resolve(explicit);
  const jobsRoot = trimText(raw.jobsRoot);
  if (jobsRoot !== '') return path.join(path.resolve(jobsRoot), CALLBACK_DELIVERY_FILENAME);
  const runtimeDir = trimText(raw.runtimeDir);
  if (runtimeDir !== '') return path.join(path.resolve(runtimeDir), CALLBACK_DELIVERY_FILENAME);
  return '';
}

/**
 * 评估一条记录是否具备主动唤醒资格。
 * - 调用方必须是非空 callerSessionId（由调用方或 leaseForWake 再校验）；
 * - 必须同时具备非空 `causalChainId` 与非负整数 `causalHopCount`；
 * - `causalHopCount >= MAX_AUTO_WAKE_HOPS` 阻断主动唤醒。
 *
 * @returns {{ ok: boolean, reasonCode: string }}
 */
export function evaluateCausalWakeEligibility(record) {
  const source = isPlainObject(record) ? record : {};
  const chainId = trimText(source.causalChainId);
  const hopCount = normalizeHopCount(source.causalHopCount);
  if (chainId === '' || hopCount === null) {
    return { ok: false, reasonCode: 'CAUSAL_INFO_MISSING' };
  }
  if (hopCount >= MAX_AUTO_WAKE_HOPS) {
    return { ok: false, reasonCode: 'CAUSAL_HOP_LIMIT_REACHED' };
  }
  return { ok: true, reasonCode: 'OK' };
}

export function evaluateWakeEligibility(record) {
  const source = isPlainObject(record) ? record : {};
  if (trimText(source.callerSessionId) === '') {
    return { ok: false, reasonCode: 'CALLER_SESSION_MISSING' };
  }
  if (trimText(source.workspaceRoot) === '') {
    return { ok: false, reasonCode: 'WORKSPACE_MISSING' };
  }
  return evaluateCausalWakeEligibility(source);
}

/**
 * 合并多条事件摘要，严格遵守事件数量与 UTF-8 字节上限；超出部分留在队列。
 *
 * @param {object[]} records
 * @param {{ maxEvents?: number, maxBytes?: number }} [options]
 * @returns {{ summaryText: string, records: object[], byteLength: number, truncated: boolean }}
 */
export function buildCoalescedSummary(records, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const maxEvents = positiveInteger(opts.maxEvents, MAX_COALESCE_EVENTS);
  const maxBytes = nonNegativeInteger(opts.maxBytes, MAX_SUMMARY_BYTES);
  const selected = [];
  let summaryText = '';
  let truncated = false;
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') continue;
    if (selected.length >= maxEvents) {
      truncated = true;
      break;
    }
    const rawLine = trimText(record.summaryText) || trimText(record.title) || trimText(record.jobId) || 'job_callback';
    const line = truncateUtf8Bytes(rawLine, maxBytes).text;
    const candidate = selected.length === 0 ? line : `${summaryText}\n${line}`;
    if (utf8ByteLength(candidate) > maxBytes) {
      if (selected.length === 0) {
        // 理论上 line 已按 maxBytes 截断，此处只是兜底。
        summaryText = truncateUtf8Bytes(line, maxBytes).text;
        selected.push({ ...record, summaryText: summaryText });
        truncated = true;
      } else {
        truncated = true;
      }
      break;
    }
    summaryText = candidate;
    selected.push({ ...record, summaryText: line });
  }
  return { summaryText, records: selected, byteLength: utf8ByteLength(summaryText), truncated };
}

function createEmptyRecord() {
  return {
    deliveryId: null,
    jobId: null,
    callerSessionId: null,
    workspaceRoot: null,
    deliveryState: 'pending',
    leaseOwner: null,
    leaseToken: null,
    leaseExpiresAt: null,
    wakeRequestId: null,
    batchId: null,
    hostAccepted: false,
    causalChainId: null,
    causalHopCount: null,
    parentJobId: null,
    originSessionId: null,
    originTurnId: null,
    summaryText: '',
    createdAt: null,
    updatedAt: null,
    acknowledgedAt: null,
    // 运行期诊断附加字段（不影响状态机）
    deliveredAt: null,
    submittedAt: null,
    failureReason: null,
  };
}

function normalizeRecord(raw, now) {
  const source = isPlainObject(raw) ? raw : {};
  const base = createEmptyRecord();
  const state = STATE_SET.has(source.deliveryState) ? source.deliveryState : 'pending';
  const record = {
    ...base,
    deliveryId: textOrNull(source.deliveryId),
    jobId: textOrNull(source.jobId),
    callerSessionId: textOrNull(source.callerSessionId),
    workspaceRoot: textOrNull(source.workspaceRoot),
    deliveryState: state,
    leaseOwner: textOrNull(source.leaseOwner),
    leaseToken: textOrNull(source.leaseToken),
    leaseExpiresAt: finiteNumberOrNull(source.leaseExpiresAt),
    wakeRequestId: textOrNull(source.wakeRequestId),
    batchId: textOrNull(source.batchId),
    hostAccepted: source.hostAccepted === true,
    causalChainId: textOrNull(source.causalChainId),
    causalHopCount: normalizeHopCount(source.causalHopCount),
    parentJobId: textOrNull(source.parentJobId),
    originSessionId: textOrNull(source.originSessionId),
    originTurnId: textOrNull(source.originTurnId),
    summaryText: truncateUtf8Bytes(typeof source.summaryText === 'string' ? source.summaryText : '', MAX_SUMMARY_BYTES).text,
    createdAt: finiteNumberOrNull(source.createdAt) ?? now,
    updatedAt: finiteNumberOrNull(source.updatedAt) ?? now,
    acknowledgedAt: textOrNull(source.acknowledgedAt),
    deliveredAt: textOrNull(source.deliveredAt),
    submittedAt: finiteNumberOrNull(source.submittedAt),
    failureReason: textOrNull(source.failureReason),
  };
  if (record.deliveryId === null) return null;
  return record;
}

function recordFromEvent(input, now) {
  const source = isPlainObject(input) ? input : {};
  const jobId = textOrNull(source.jobId);
  const deliveryId =
    textOrNull(source.deliveryId) || (jobId !== null ? deliveryIdForJob(jobId) : null);
  if (deliveryId === null) return null;
  const createdAt =
    finiteNumberOrNull(source.createdAt) ??
    finiteNumberOrNull(source.createdAtMs) ??
    now;
  const rawSummary =
    typeof source.summaryText === 'string' && source.summaryText.trim() !== ''
      ? source.summaryText
      : typeof source.title === 'string' && source.title.trim() !== ''
        ? source.title
        : typeof source.notification === 'string' && source.notification.trim() !== ''
          ? source.notification
          : typeof source.text === 'string'
            ? source.text
            : '';
  return {
    ...createEmptyRecord(),
    deliveryId,
    jobId,
    callerSessionId: textOrNull(source.callerSessionId) || textOrNull(source.sessionId),
    workspaceRoot: textOrNull(source.workspaceRoot),
    deliveryState: 'pending',
    hostAccepted: false,
    causalChainId: textOrNull(source.causalChainId),
    causalHopCount: normalizeHopCount(source.causalHopCount),
    parentJobId: textOrNull(source.parentJobId),
    originSessionId: textOrNull(source.originSessionId),
    originTurnId: textOrNull(source.originTurnId),
    summaryText: truncateUtf8Bytes(rawSummary, MAX_SUMMARY_BYTES).text,
    createdAt,
    updatedAt: now,
  };
}

/* ------------------------------------------------------------------ *
 * CallbackDeliveryLedger
 * ------------------------------------------------------------------ */

export class CallbackDeliveryLedger {
  constructor(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    this.jobsRoot = trimText(opts.jobsRoot) ? path.resolve(opts.jobsRoot) : '';
    this.runtimeDir = trimText(opts.runtimeDir) ? path.resolve(opts.runtimeDir) : '';
    this.filePath = resolveCallbackDeliveryFile(opts);
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.leaseMs = positiveInteger(opts.leaseMs ?? opts.defaultLeaseMs, DEFAULT_CALLBACK_LEASE_MS);
    this.leaseOwner =
      trimText(opts.leaseOwner) ||
      `callback-ledger-${process.pid}-${randomBytes(4).toString('hex')}`;
    this.jobRuntime = opts.jobRuntime && typeof opts.jobRuntime === 'object' ? opts.jobRuntime : null;
    this.onDelivered = typeof opts.onDelivered === 'function' ? opts.onDelivered : null;
    this.records = new Map();
    this.loaded = false;
    this.loadError = null;
    this.persistError = null;
    this.disposed = false;
    this.#load();
  }

  /* ---------------- 载入与持久化 ---------------- */

  #load() {
    if (this.loaded) return;
    this.loaded = true;
    if (this.filePath === '') return;
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (!(error && error.code === 'ENOENT')) {
        this.loadError = error && error.message ? String(error.message) : String(error);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, '').trim());
    } catch {
      this.loadError = 'INVALID_LEDGER_JSON';
      return;
    }
    if (!isPlainObject(parsed)) {
      this.loadError = 'INVALID_LEDGER_DOCUMENT';
      return;
    }
    const rawRecords = Array.isArray(parsed.records)
      ? parsed.records
      : isPlainObject(parsed.records)
        ? Object.values(parsed.records)
        : [];
    const now = resolveNow(this.now(), Date.now());
    let dirty = false;
    for (const entry of rawRecords) {
      const record = normalizeRecord(entry, now);
      if (!record) continue;
      // 崩溃恢复：submitting 已经越过提交边界，绝不回到 pending；转入 uncertain。
      if (record.deliveryState === 'submitting') {
        record.deliveryState = 'uncertain';
        record.failureReason = record.failureReason || 'RECOVERED_AFTER_RESTART';
        record.leaseOwner = null;
        record.leaseToken = null;
        record.leaseExpiresAt = null;
        record.updatedAt = now;
        dirty = true;
      } else if (
        RECOVERABLE_LEASE_STATES.has(record.deliveryState) &&
        (record.leaseExpiresAt === null || record.leaseExpiresAt <= now)
      ) {
        record.deliveryState = 'pending';
        record.leaseOwner = null;
        record.leaseToken = null;
        record.leaseExpiresAt = null;
        record.wakeRequestId = null;
        record.batchId = null;
        record.updatedAt = now;
        dirty = true;
      }
      this.records.set(record.deliveryId, record);
    }
    if (dirty) this.#persist();
  }

  #persist() {
    if (this.filePath === '') {
      return { ok: false, code: 'LEDGER_PATH_UNAVAILABLE' };
    }
    const directory = path.dirname(this.filePath);
    const tempPath = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${Date.now().toString(36)}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      fs.mkdirSync(directory, { recursive: true });
      const document = {
        schemaVersion: CALLBACK_DELIVERY_SCHEMA_VERSION,
        updatedAt: resolveNow(this.now(), Date.now()),
        records: [...this.records.values()].sort(
          (left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0) || String(left.deliveryId).localeCompare(String(right.deliveryId)),
        ),
      };
      fs.writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
      fs.renameSync(tempPath, this.filePath);
      this.persistError = null;
      return { ok: true, path: this.filePath };
    } catch (error) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        /* 临时文件可能尚未创建或已不存在 */
      }
      this.persistError = error && error.message ? String(error.message) : String(error);
      return { ok: false, code: 'LEDGER_WRITE_FAILED', error };
    }
  }

  #resolveNow(now) {
    return resolveNow(now, resolveNow(this.now(), Date.now()));
  }

  #clone(record) {
    return record && typeof record === 'object' ? { ...record } : null;
  }

  #lookup(input) {
    if (typeof input === 'string') {
      const id = trimText(input);
      return id === '' ? null : this.records.get(id) || null;
    }
    const source = isPlainObject(input) ? input : {};
    const explicit = textOrNull(source.deliveryId) || textOrNull(source.eventId);
    if (explicit !== null) {
      const direct = this.records.get(explicit);
      if (direct) return direct;
    }
    const jobId = textOrNull(source.jobId);
    if (jobId !== null) {
      const record = this.records.get(deliveryIdForJob(jobId));
      if (record) return record;
    }
    if (explicit !== null) return this.records.get(explicit) || null;
    return null;
  }

  #recoverExpiredLeases(now) {
    const recovered = [];
    for (const record of this.records.values()) {
      if (!RECOVERABLE_LEASE_STATES.has(record.deliveryState)) continue;
      if (record.leaseExpiresAt !== null && record.leaseExpiresAt > now) continue;
      record.deliveryState = 'pending';
      record.leaseOwner = null;
      record.leaseToken = null;
      record.leaseExpiresAt = null;
      record.wakeRequestId = null;
      record.batchId = null;
      record.updatedAt = now;
      recovered.push(record.deliveryId);
    }
    let write = null;
    if (recovered.length > 0) write = this.#persist();
    return { ok: !write || write.ok, recovered, count: recovered.length, ...(write && !write.ok ? { code: write.code } : {}) };
  }

  #acquireLease(record, state, { leaseOwner, leaseMs, now, wakeRequestId, batchId }) {
    const previous = { ...record };
    record.deliveryState = state;
    record.leaseOwner = leaseOwner;
    record.leaseToken = randomUUID();
    record.leaseExpiresAt = now + leaseMs;
    record.updatedAt = now;
    if (wakeRequestId !== undefined && wakeRequestId !== null) record.wakeRequestId = wakeRequestId;
    if (batchId !== undefined) record.batchId = batchId;
    const write = this.#persist();
    if (!write.ok) {
      // 回滚到租约前的状态，避免内存与磁盘分叉。
      Object.assign(record, previous);
      return {
        ok: false,
        code: write.code || 'LEDGER_WRITE_FAILED',
        error: write.error,
        deliveryId: record.deliveryId,
        deliveryState: record.deliveryState,
      };
    }
    return {
      ok: true,
      deliveryId: record.deliveryId,
      deliveryState: record.deliveryState,
      leaseOwner: record.leaseOwner,
      leaseToken: record.leaseToken,
      leaseExpiresAt: record.leaseExpiresAt,
      wakeRequestId: record.wakeRequestId,
      batchId: record.batchId,
      record: this.#clone(record),
    };
  }

  /* ---------------- 公开读取/登记 ---------------- */

  get(deliveryIdOrJobId) {
    return this.#clone(this.#lookup(deliveryIdOrJobId));
  }

  getRecord(input) {
    return this.#clone(this.#lookup(input));
  }

  getState(deliveryIdOrJobId) {
    const record = this.#lookup(deliveryIdOrJobId);
    return record ? record.deliveryState : null;
  }

  list(filter = {}) {
    const opts = isPlainObject(filter) ? filter : {};
    const stateFilter = opts.state ?? opts.deliveryState;
    const allowedStates = Array.isArray(stateFilter)
      ? new Set(stateFilter)
      : typeof stateFilter === 'string' && stateFilter.trim() !== ''
        ? new Set([stateFilter.trim()])
        : null;
    const callerSessionId = trimText(opts.callerSessionId);
    const rawWorkspace = trimText(opts.workspaceRoot);
    const jobId = trimText(opts.jobId);
    const records = [];
    for (const record of this.records.values()) {
      if (allowedStates && !allowedStates.has(record.deliveryState)) continue;
      if (callerSessionId !== '' && record.callerSessionId !== callerSessionId) continue;
      if (rawWorkspace !== '' && !sameWorkspace(record.workspaceRoot, rawWorkspace)) continue;
      if (jobId !== '' && record.jobId !== jobId) continue;
      records.push(this.#clone(record));
    }
    records.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0) || String(left.deliveryId).localeCompare(String(right.deliveryId)));
    return records;
  }

  pendingCount() {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.deliveryState === 'pending') count += 1;
    }
    return count;
  }

  getStats() {
    const counts = {};
    for (const state of CALLBACK_DELIVERY_STATES) counts[state] = 0;
    for (const record of this.records.values()) counts[record.deliveryState] = (counts[record.deliveryState] || 0) + 1;
    return {
      filePath: this.filePath,
      total: this.records.size,
      pending: counts.pending,
      counts,
      loadError: this.loadError,
      persistError: this.persistError,
    };
  }

  /**
   * 从 job 终态事件/Job 字段登记一条账本记录（幂等；不覆盖已有状态）。
   */
  ingestJobEvent(input = {}) {
    const now = this.#resolveNow();
    const candidate = recordFromEvent(input, now);
    if (!candidate) return { ok: false, code: 'DELIVERY_ID_MISSING' };
    const existing = this.records.get(candidate.deliveryId);
    if (existing) {
      let changed = false;
      for (const key of [
        'jobId',
        'callerSessionId',
        'workspaceRoot',
        'causalChainId',
        'causalHopCount',
        'parentJobId',
        'originSessionId',
        'originTurnId',
      ]) {
        if ((existing[key] === null || existing[key] === undefined || existing[key] === '') && candidate[key] !== null) {
          existing[key] = candidate[key];
          changed = true;
        }
      }
      if ((existing.summaryText === '' || existing.summaryText === null) && candidate.summaryText !== '') {
        existing.summaryText = candidate.summaryText;
        changed = true;
      }
      if (changed) {
        existing.updatedAt = now;
        this.#persist();
      }
      return { ok: true, duplicate: true, record: this.#clone(existing), deliveryId: existing.deliveryId };
    }
    this.records.set(candidate.deliveryId, candidate);
    const write = this.#persist();
    if (!write.ok) {
      this.records.delete(candidate.deliveryId);
      return { ok: false, code: write.code || 'LEDGER_WRITE_FAILED', error: write.error, deliveryId: candidate.deliveryId };
    }
    return { ok: true, duplicate: false, record: this.#clone(candidate), deliveryId: candidate.deliveryId };
  }

  recordEvent(input = {}) {
    return this.ingestJobEvent(input);
  }

  /* ---------------- 租约 CAS ---------------- */

  /**
   * 被动上下文领取（与 leaseForWake 共用同一 CAS 状态检查）。
   * 不要求因果信息；hop >= 2 或缺少因果链的旧事件可正常被动领取。
   */
  claimForContext(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    this.#recoverExpiredLeases(now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    if (record.deliveryState !== 'pending') {
      return {
        ok: false,
        code: RECOVERABLE_LEASE_STATES.has(record.deliveryState) ? 'LEASE_HELD' : 'NOT_PENDING',
        reasonCode: 'DELIVERY_NOT_PENDING',
        deliveryId: record.deliveryId,
        deliveryState: record.deliveryState,
      };
    }
    const leaseOwner = trimText(opts.leaseOwner) || this.leaseOwner;
    const leaseMs = positiveInteger(opts.leaseMs, this.leaseMs);
    return this.#acquireLease(record, 'leased_context', { leaseOwner, leaseMs, now });
  }

  markContextClaimed(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    const token = textOrNull(opts.leaseToken);
    if (record.deliveryState === 'context_claimed') {
      return { ok: true, alreadyClaimed: true, deliveryId: record.deliveryId, deliveryState: record.deliveryState, record: this.#clone(record) };
    }
    if (record.deliveryState !== 'leased_context') {
      return { ok: false, code: 'NOT_PENDING', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    if (token === null || token !== record.leaseToken) {
      return { ok: false, code: 'LEASE_TOKEN_MISMATCH', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    const previous = { ...record };
    record.deliveryState = 'context_claimed';
    record.leaseOwner = null;
    record.leaseToken = null;
    record.leaseExpiresAt = null;
    record.updatedAt = now;
    const write = this.#persist();
    if (!write.ok) {
      Object.assign(record, previous);
      return { ok: false, code: write.code || 'LEDGER_WRITE_FAILED', error: write.error, deliveryId: record.deliveryId };
    }
    return { ok: true, deliveryId: record.deliveryId, deliveryState: record.deliveryState, record: this.#clone(record) };
  }

  /**
   * 主动唤醒领取：严格的 callerSessionId 精确匹配 + 因果链资格检查。
   */
  leaseForWake(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    this.#recoverExpiredLeases(now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    if (record.deliveryState !== 'pending') {
      return {
        ok: false,
        code: record.deliveryState === 'uncertain' ? 'DELIVERY_UNCERTAIN' : 'NOT_PENDING',
        reasonCode: 'DELIVERY_NOT_PENDING',
        deliveryId: record.deliveryId,
        deliveryState: record.deliveryState,
      };
    }
    const callerSessionId = trimText(record.callerSessionId);
    if (callerSessionId === '') {
      return { ok: false, code: 'CALLER_SESSION_MISSING', reasonCode: 'CALLER_SESSION_MISSING', deliveryId: record.deliveryId };
    }
    const requestedCaller = trimText(opts.callerSessionId);
    if (requestedCaller !== '' && requestedCaller !== callerSessionId) {
      return { ok: false, code: 'CALLER_SESSION_MISMATCH', reasonCode: 'CALLER_SESSION_MISMATCH', deliveryId: record.deliveryId };
    }
    const requestedWorkspace = trimText(opts.workspaceRoot);
    if (requestedWorkspace !== '' && trimText(record.workspaceRoot) !== '' && !sameWorkspace(requestedWorkspace, record.workspaceRoot)) {
      return { ok: false, code: 'WORKSPACE_MISMATCH', reasonCode: 'WORKSPACE_MISMATCH', deliveryId: record.deliveryId };
    }
    const causal = evaluateCausalWakeEligibility(record);
    if (!causal.ok) {
      return {
        ok: false,
        code: causal.reasonCode,
        reasonCode: causal.reasonCode,
        deliveryId: record.deliveryId,
        deliveryState: record.deliveryState,
      };
    }
    if (trimText(record.workspaceRoot) === '') {
      return { ok: false, code: 'WORKSPACE_MISSING', reasonCode: 'WORKSPACE_MISSING', deliveryId: record.deliveryId };
    }
    const leaseOwner = trimText(opts.leaseOwner) || this.leaseOwner;
    const leaseMs = positiveInteger(opts.leaseMs, this.leaseMs);
    const wakeRequestId = trimText(opts.wakeRequestId) || `wake_${randomUUID()}`;
    const batchId = trimText(opts.batchId) || null;
    if (typeof opts.summaryText === 'string' && opts.summaryText.trim() !== '') {
      record.summaryText = truncateUtf8Bytes(opts.summaryText, MAX_SUMMARY_BYTES).text;
    }
    return this.#acquireLease(record, 'leased_wake', { leaseOwner, leaseMs, now, wakeRequestId, batchId });
  }

  /**
   * 进入 submitting 前必须已持久化固定 wakeRequestId；本调用再次持久化状态。
   * 落盘异常统一进入 uncertain（绝不自动重发）。
   */
  beginWakeSubmission(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    if (record.deliveryState === 'submitting') {
      return { ok: false, code: 'WAKE_ALREADY_SUBMITTING', deliveryId: record.deliveryId, deliveryState: 'submitting' };
    }
    if (record.deliveryState !== 'leased_wake') {
      return {
        ok: false,
        code: record.deliveryState === 'uncertain' ? 'DELIVERY_UNCERTAIN' : 'NOT_PENDING',
        deliveryId: record.deliveryId,
        deliveryState: record.deliveryState,
        leaseToken: record.leaseToken,
      };
    }
    const token = textOrNull(opts.leaseToken);
    if (token === null || token !== record.leaseToken) {
      return { ok: false, code: 'LEASE_TOKEN_MISMATCH', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    const wakeRequestId = trimText(opts.wakeRequestId);
    if (wakeRequestId === '') {
      return { ok: false, code: 'WAKE_REQUEST_ID_REQUIRED', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    if (trimText(record.wakeRequestId) === '') {
      return { ok: false, code: 'WAKE_REQUEST_ID_NOT_PERSISTED', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    if (record.wakeRequestId !== wakeRequestId) {
      return { ok: false, code: 'WAKE_REQUEST_MISMATCH', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    record.deliveryState = 'submitting';
    record.submittedAt = now;
    record.updatedAt = now;
    record.failureReason = null;
    const write = this.#persist();
    if (!write.ok) {
      record.deliveryState = 'uncertain';
      record.leaseOwner = null;
      record.leaseToken = null;
      record.leaseExpiresAt = null;
      record.failureReason = 'LEDGER_WRITE_FAILED';
      record.updatedAt = now;
      this.#persist();
      return {
        ok: false,
        code: 'LEDGER_WRITE_FAILED',
        error: write.error,
        deliveryId: record.deliveryId,
        deliveryState: 'uncertain',
      };
    }
    return {
      ok: true,
      deliveryId: record.deliveryId,
      deliveryState: 'submitting',
      wakeRequestId: record.wakeRequestId,
      batchId: record.batchId,
      leaseToken: record.leaseToken,
      leaseOwner: record.leaseOwner,
      leaseExpiresAt: record.leaseExpiresAt,
      record: this.#clone(record),
    };
  }

  /**
   * 宿主明确 accepted === true 后的投递确认。只有 submitting 可以进入 delivered。
   * 任何落盘/联动异常都收口为 uncertain，避免二次付费回合。
   */
  markWakeDelivered(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    if (record.deliveryState === 'delivered') {
      return {
        ok: true,
        alreadyDelivered: true,
        deliveryId: record.deliveryId,
        deliveryState: 'delivered',
        deliveredAt: record.deliveredAt,
        hostAccepted: true,
        record: this.#clone(record),
      };
    }
    if (record.deliveryState === 'uncertain') {
      return { ok: false, code: 'DELIVERY_UNCERTAIN', deliveryId: record.deliveryId, deliveryState: 'uncertain' };
    }
    if (record.deliveryState !== 'submitting') {
      return { ok: false, code: 'NOT_PENDING', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    const token = textOrNull(opts.leaseToken);
    if (record.leaseToken !== null && (token === null || token !== record.leaseToken)) {
      return { ok: false, code: 'LEASE_TOKEN_MISMATCH', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    const wakeRequestId = trimText(opts.wakeRequestId);
    if (wakeRequestId !== '' && record.wakeRequestId !== null && wakeRequestId !== record.wakeRequestId) {
      return { ok: false, code: 'WAKE_REQUEST_MISMATCH', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    const iso = new Date(now).toISOString();
    record.deliveryState = 'delivered';
    record.hostAccepted = true;
    record.deliveredAt = iso;
    record.failureReason = null;
    record.leaseOwner = null;
    record.leaseToken = null;
    record.leaseExpiresAt = null;
    record.updatedAt = now;
    const write = this.#persist();
    if (!write.ok) {
      record.deliveryState = 'uncertain';
      record.hostAccepted = false;
      record.deliveredAt = null;
      record.failureReason = 'LEDGER_WRITE_FAILED';
      this.#persist();
      return {
        ok: false,
        code: 'LEDGER_WRITE_FAILED',
        error: write.error,
        deliveryId: record.deliveryId,
        deliveryState: 'uncertain',
      };
    }
    // 联动 jobRuntime.markEventDelivered()；失败统一收口 uncertain。
    let marked = null;
    try {
      if (this.jobRuntime && typeof this.jobRuntime.markEventDelivered === 'function') {
        marked = this.jobRuntime.markEventDelivered(record.deliveryId);
      }
    } catch (error) {
      marked = { ok: false, code: 'EVENT_MARK_FAILED', detail: error && error.message };
    }
    if (marked && marked.ok === false) {
      record.deliveryState = 'uncertain';
      record.hostAccepted = false;
      record.deliveredAt = null;
      record.failureReason = 'EVENT_MARK_FAILED';
      record.updatedAt = now;
      this.#persist();
      return {
        ok: false,
        code: marked.code || 'EVENT_MARK_FAILED',
        deliveryId: record.deliveryId,
        deliveryState: 'uncertain',
      };
    }
    if (this.onDelivered) {
      try {
        this.onDelivered(this.#clone(record));
      } catch {
        /* 通知失败不影响已完成的投递事实 */
      }
    }
    return {
      ok: true,
      alreadyDelivered: false,
      deliveryId: record.deliveryId,
      deliveryState: 'delivered',
      deliveredAt: record.deliveredAt,
      hostAccepted: true,
      record: this.#clone(record),
    };
  }

  markWakeUncertain(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    if (record.deliveryState === 'uncertain') {
      return { ok: true, alreadyUncertain: true, deliveryId: record.deliveryId, deliveryState: 'uncertain', record: this.#clone(record) };
    }
    if (record.deliveryState === 'delivered') {
      return { ok: false, code: 'ALREADY_DELIVERED', deliveryId: record.deliveryId, deliveryState: 'delivered' };
    }
    if (record.deliveryState !== 'submitting' && record.deliveryState !== 'leased_wake') {
      return { ok: false, code: 'NOT_PENDING', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    const token = textOrNull(opts.leaseToken);
    if (record.leaseToken !== null && (token === null || token !== record.leaseToken)) {
      return { ok: false, code: 'LEASE_TOKEN_MISMATCH', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    record.deliveryState = 'uncertain';
    record.hostAccepted = false;
    record.failureReason = textOrNull(opts.reason) || 'HOST_NOT_ACCEPTED';
    record.leaseOwner = null;
    record.leaseToken = null;
    record.leaseExpiresAt = null;
    record.updatedAt = now;
    const write = this.#persist();
    if (!write.ok) {
      // 内存已经处于 uncertain；磁盘失败也不得让调用方重发。
      return {
        ok: true,
        alreadyUncertain: false,
        deliveryId: record.deliveryId,
        deliveryState: 'uncertain',
        persistError: write.code || 'LEDGER_WRITE_FAILED',
        record: this.#clone(record),
      };
    }
    return { ok: true, alreadyUncertain: false, deliveryId: record.deliveryId, deliveryState: 'uncertain', record: this.#clone(record) };
  }

  /** 旧 host 适配层通过 jobRuntime.markEventDelivered 确认时同步账本。 */
  syncHostDelivered(deliveryIdOrJobId, nowArg) {
    const record = this.#lookup(deliveryIdOrJobId);
    if (!record) return null;
    if (record.deliveryState === 'delivered' || record.deliveryState === 'acknowledged') {
      return { ok: true, alreadyDelivered: true, deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    if (record.deliveryState === 'uncertain') {
      return { ok: false, code: 'DELIVERY_UNCERTAIN', deliveryId: record.deliveryId, deliveryState: 'uncertain' };
    }
    const now = this.#resolveNow(nowArg);
    record.deliveryState = 'delivered';
    record.hostAccepted = true;
    record.deliveredAt = new Date(now).toISOString();
    record.leaseOwner = null;
    record.leaseToken = null;
    record.leaseExpiresAt = null;
    record.updatedAt = now;
    record.failureReason = null;
    this.#persist();
    return { ok: true, alreadyDelivered: false, deliveryId: record.deliveryId, deliveryState: record.deliveryState };
  }

  acknowledge(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    const now = this.#resolveNow(opts.now);
    const record = this.#lookup(opts);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    if (record.deliveryState === 'acknowledged') {
      return { ok: true, alreadyAcknowledged: true, deliveryId: record.deliveryId, deliveryState: 'acknowledged', record: this.#clone(record) };
    }
    if (!['delivered', 'context_claimed', 'uncertain'].includes(record.deliveryState)) {
      return { ok: false, code: 'NOT_PENDING', deliveryId: record.deliveryId, deliveryState: record.deliveryState };
    }
    record.deliveryState = 'acknowledged';
    record.acknowledgedAt = new Date(now).toISOString();
    record.updatedAt = now;
    record.leaseOwner = null;
    record.leaseToken = null;
    record.leaseExpiresAt = null;
    const write = this.#persist();
    if (!write.ok) return { ok: false, code: write.code || 'LEDGER_WRITE_FAILED', error: write.error, deliveryId: record.deliveryId };
    return { ok: true, alreadyAcknowledged: false, deliveryId: record.deliveryId, deliveryState: 'acknowledged', record: this.#clone(record) };
  }

  recoverExpiredLeases(nowArg) {
    const now = this.#resolveNow(nowArg);
    return this.#recoverExpiredLeases(now);
  }

  /**
   * 自动唤醒候选：仅 pending、非空 callerSessionId 精确匹配、workspace 匹配且
   * 通过因果链资格检查。严禁把全局收件箱（空 session）事件当作候选。
   */
  listWakeCandidates(filter = {}) {
    const opts = isPlainObject(filter) ? filter : {};
    const callerSessionId = trimText(opts.callerSessionId);
    if (callerSessionId === '') {
      return { ok: false, code: 'CALLER_SESSION_REQUIRED', candidate: [], records: [], count: 0 };
    }
    const now = this.#resolveNow(opts.now);
    this.#recoverExpiredLeases(now);
    const workspaceRoot = trimText(opts.workspaceRoot);
    const records = [];
    for (const record of this.records.values()) {
      if (record.deliveryState !== 'pending') continue;
      if (record.callerSessionId !== callerSessionId) continue; // 严格精确匹配
      if (workspaceRoot !== '' && !sameWorkspace(record.workspaceRoot, workspaceRoot)) continue;
      if (!evaluateWakeEligibility(record).ok) continue;
      records.push(this.#clone(record));
    }
    records.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0) || String(left.deliveryId).localeCompare(String(right.deliveryId)));
    return { ok: true, code: 'OK', candidate: records, records, count: records.length };
  }

  dispose() {
    this.disposed = true;
    this.records.clear();
    this.loaded = true;
  }
}

export function createCallbackDeliveryLedger(options = {}) {
  return new CallbackDeliveryLedger(options);
}

/* ------------------------------------------------------------------ *
 * CallbackDeliveryCoordinator
 * ------------------------------------------------------------------ */

function normalizeBucketKey(callerSessionId, workspaceRoot) {
  return `${callerSessionId}\u0000${normalizeWorkspaceForCompare(workspaceRoot)}`;
}

export class CallbackDeliveryCoordinator {
  constructor(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    this.ledger =
      opts.ledger && typeof opts.ledger.claimForContext === 'function'
        ? opts.ledger
        : new CallbackDeliveryLedger(opts);
    this.now = typeof opts.now === 'function' ? opts.now : () => resolveNow(this.ledger.now(), Date.now());
    this.leaseMs = positiveInteger(opts.leaseMs, DEFAULT_CALLBACK_LEASE_MS);
    this.leaseOwner =
      trimText(opts.leaseOwner) ||
      `callback-coordinator-${process.pid}-${randomBytes(4).toString('hex')}`;
    this.rateLimitWindowMs = nonNegativeInteger(opts.rateLimitWindowMs, RATE_LIMIT_WINDOW_MS);
    this.coalesceWindowMs = nonNegativeInteger(opts.coalesceWindowMs, COALESCE_WINDOW_MS);
    this.maxCoalesceEvents = positiveInteger(opts.maxCoalesceEvents, MAX_COALESCE_EVENTS);
    this.maxSummaryBytes = nonNegativeInteger(opts.maxSummaryBytes, MAX_SUMMARY_BYTES);
    this.submitTimeoutMs = positiveInteger(opts.submitTimeoutMs ?? opts.leaseMs, this.leaseMs);
    this.submitWake = typeof opts.submitWake === 'function' ? opts.submitWake : null;
    this.disposed = false;
    this.buckets = new Map();
    this.timers = new Set();
    this.lastWakeBySession = new Map();
    this.stats = {
      offers: 0,
      rateLimited: 0,
      wakeRequests: 0,
      eventsDelivered: 0,
      eventsUncertain: 0,
      coalesced: 0,
      overflowEvents: 0,
    };
  }

  #resolveNow(nowArg) {
    return resolveNow(nowArg, resolveNow(this.now(), Date.now()));
  }

  #lastWakeForSession(callerSessionId) {
    let latest = null;
    const remembered = this.lastWakeBySession.get(callerSessionId);
    if (Number.isFinite(remembered)) latest = remembered;
    for (const record of this.ledger.list({ callerSessionId })) {
      const submittedAt = Number.isFinite(record.submittedAt) ? record.submittedAt : null;
      if (submittedAt !== null && (latest === null || submittedAt > latest)) latest = submittedAt;
    }
    return latest;
  }

  #retryAtForSession(callerSessionId, now) {
    const last = this.#lastWakeForSession(callerSessionId);
    if (last === null) return null;
    const retryAt = last + this.rateLimitWindowMs;
    return now < retryAt ? retryAt : null;
  }

  getPendingCount() {
    let count = 0;
    for (const bucket of this.buckets.values()) count += bucket.deliveryIds.length;
    return count;
  }

  getStats() {
    return {
      ...this.stats,
      pendingBuckets: this.buckets.size,
      pendingEvents: this.getPendingCount(),
      scheduledTimers: this.timers.size,
      disposed: this.disposed,
    };
  }

  /**
   * 事件触发入口：资格/限频校验通过后进入合并桶，并在首次入桶时设置
   * 唯一一次 `setTimeout`（1500ms）。不创建任何轮询定时器。
   *
   * @param {object} input 账本事件字段（deliveryId/jobId/callerSessionId/workspaceRoot/...）
   * @param {{ now?: number, submitWake?: Function }} [options]
   */
  offer(input = {}, options = {}) {
    if (this.disposed) return { ok: false, code: 'COORDINATOR_DISPOSED' };
    const opts = isPlainObject(options) ? options : {};
    const now = this.#resolveNow(opts.now);
    this.stats.offers += 1;
    const ingest = this.ledger.ingestJobEvent(input);
    if (!ingest.ok) return { ok: false, code: ingest.code || 'INGEST_FAILED', reasonCode: ingest.code || 'INGEST_FAILED' };
    const record = this.ledger.get(ingest.deliveryId);
    if (!record) return { ok: false, code: 'DELIVERY_NOT_FOUND' };
    const eligibility = evaluateWakeEligibility(record);
    if (!eligibility.ok) {
      return { ok: false, code: eligibility.reasonCode, reasonCode: eligibility.reasonCode, deliveryId: record.deliveryId };
    }
    if (record.deliveryState !== 'pending') {
      return {
        ok: false,
        code: 'NOT_PENDING',
        reasonCode: 'DELIVERY_NOT_PENDING',
        deliveryId: record.deliveryId,
        deliveryState: record.deliveryState,
      };
    }
    const retryAt = this.#retryAtForSession(record.callerSessionId, now);
    if (retryAt !== null) {
      this.stats.rateLimited += 1;
      return {
        ok: false,
        code: 'RATE_LIMITED',
        reasonCode: 'RATE_LIMITED',
        deliveryId: record.deliveryId,
        retryAtMs: retryAt,
      };
    }
    const key = normalizeBucketKey(record.callerSessionId, record.workspaceRoot);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        callerSessionId: record.callerSessionId,
        workspaceRoot: record.workspaceRoot,
        deliveryIds: [],
        handler: typeof opts.submitWake === 'function' ? opts.submitWake : null,
        timer: null,
        createdAt: now,
      };
      this.buckets.set(key, bucket);
    } else if (typeof opts.submitWake === 'function' && !bucket.handler) {
      bucket.handler = opts.submitWake;
    }
    if (!bucket.deliveryIds.includes(record.deliveryId)) bucket.deliveryIds.push(record.deliveryId);
    if (!bucket.timer) {
      const scheduledFor = now + this.coalesceWindowMs;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        const current = this.buckets.get(key);
        if (current) current.timer = null;
        Promise.resolve()
          .then(() => this.flushBucket(key, this.now()))
          .catch(() => {
            /* 定时器回调不得抛未捕获异常；事件保持 pending 由后续事件重试 */
          });
      }, Math.max(0, this.coalesceWindowMs));
      timer.unref?.();
      this.timers.add(timer);
      bucket.timer = timer;
      bucket.scheduledFor = scheduledFor;
      return {
        ok: true,
        scheduled: true,
        key,
        deliveryId: record.deliveryId,
        flushAtMs: scheduledFor,
        pendingInBucket: bucket.deliveryIds.length,
      };
    }
    return {
      ok: true,
      scheduled: true,
      key,
      deliveryId: record.deliveryId,
      flushAtMs: bucket.scheduledFor ?? now + this.coalesceWindowMs,
      pendingInBucket: bucket.deliveryIds.length,
    };
  }

  /**
   * 立即处理一个合并桶（事件触发的唯一出口，也供测试/停机时显式排空）。
   */
  async flushBucket(key, nowArg) {
    const bucket = this.buckets.get(key);
    if (!bucket) return { ok: false, code: 'NO_PENDING_BUCKET' };
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      this.timers.delete(bucket.timer);
      bucket.timer = null;
    }
    this.buckets.delete(key);
    const now = this.#resolveNow(nowArg);
    const handler = bucket.handler || this.submitWake;
    if (typeof handler !== 'function') {
      return {
        ok: false,
        code: 'SUBMIT_HANDLER_UNAVAILABLE',
        key,
        pendingEvents: bucket.deliveryIds.length,
      };
    }
    const retryAt = this.#retryAtForSession(bucket.callerSessionId, now);
    if (retryAt !== null) {
      this.stats.rateLimited += 1;
      return {
        ok: false,
        code: 'RATE_LIMITED',
        reasonCode: 'RATE_LIMITED',
        key,
        callerSessionId: bucket.callerSessionId,
        retryAtMs: retryAt,
        pendingEvents: bucket.deliveryIds.length,
      };
    }

    const candidates = [];
    const summaryLines = [];
    let summaryText = '';
    for (const deliveryId of bucket.deliveryIds) {
      if (candidates.length >= this.maxCoalesceEvents) {
        this.stats.overflowEvents += 1;
        break;
      }
      const record = this.ledger.get(deliveryId);
      if (!record || record.deliveryState !== 'pending') continue;
      if (record.callerSessionId !== bucket.callerSessionId) continue; // 绝不跨 callerSessionId
      if (!sameWorkspace(record.workspaceRoot, bucket.workspaceRoot)) continue; // 绝不跨 workspaceRoot
      if (!evaluateWakeEligibility(record).ok) continue;
      const line = (trimText(record.summaryText) || trimText(record.jobId) || deliveryId).replace(/\s+/g, ' ');
      const candidate = summaryLines.length === 0 ? line : `${summaryText}\n${line}`;
      if (utf8ByteLength(candidate) > this.maxSummaryBytes) {
        if (candidates.length === 0) {
          const clipped = truncateUtf8Bytes(line, this.maxSummaryBytes).text;
          summaryText = clipped;
          summaryLines.push(clipped);
          candidates.push(record);
        }
        this.stats.overflowEvents += 1;
        break;
      }
      summaryText = candidate;
      summaryLines.push(line);
      candidates.push(record);
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        code: 'NO_ELIGIBLE_EVENTS',
        key,
        callerSessionId: bucket.callerSessionId,
        pendingEvents: bucket.deliveryIds.length,
      };
    }

    const wakeRequestId = `wake_${randomUUID()}`;
    const batchId = `batch_${randomUUID()}`;
    const leased = [];
    for (const record of candidates) {
      const lease = this.ledger.leaseForWake({
        deliveryId: record.deliveryId,
        callerSessionId: bucket.callerSessionId,
        workspaceRoot: bucket.workspaceRoot,
        leaseOwner: this.leaseOwner,
        leaseMs: this.leaseMs,
        wakeRequestId,
        batchId,
        now,
      });
      if (!lease.ok) continue;
      leased.push({ record, lease });
    }
    if (leased.length === 0) {
      return { ok: false, code: 'LEASE_CONFLICT', key, callerSessionId: bucket.callerSessionId, pendingEvents: bucket.deliveryIds.length };
    }

    const submitted = [];
    for (const entry of leased) {
      const begun = this.ledger.beginWakeSubmission({
        deliveryId: entry.record.deliveryId,
        leaseToken: entry.lease.leaseToken,
        wakeRequestId,
        now,
      });
      if (begun.ok) submitted.push({ ...entry, leaseToken: entry.lease.leaseToken });
    }
    if (submitted.length === 0) {
      return {
        ok: false,
        code: 'SUBMIT_PREPARATION_FAILED',
        key,
        callerSessionId: bucket.callerSessionId,
        wakeRequestId,
        pendingEvents: bucket.deliveryIds.length,
      };
    }

    // 先占用滚动窗口，避免 handler 等待期间另一个桶超发。
    this.lastWakeBySession.set(bucket.callerSessionId, now);
    this.stats.wakeRequests += 1;
    this.stats.coalesced += submitted.length;
    const events = submitted.map((entry) => ({
      deliveryId: entry.record.deliveryId,
      jobId: entry.record.jobId,
      summaryText: entry.record.summaryText,
      causalChainId: entry.record.causalChainId,
      causalHopCount: entry.record.causalHopCount,
      parentJobId: entry.record.parentJobId,
      originSessionId: entry.record.originSessionId,
      originTurnId: entry.record.originTurnId,
      batchId,
    }));
    const payload = {
      wakeRequestId,
      batchId,
      callerSessionId: bucket.callerSessionId,
      workspaceRoot: bucket.workspaceRoot,
      summaryText,
      summaryBytes: utf8ByteLength(summaryText),
      events,
      deliveryIds: events.map((event) => event.deliveryId),
      submittedAtMs: now,
      leaseOwner: this.leaseOwner,
    };

    const settled = await this.#invokeSubmit(handler, payload);
    const accepted = settled.timedOut !== true && !settled.error && settled.value && settled.value.accepted === true;
    const delivered = [];
    const uncertain = [];
    for (const entry of submitted) {
      const deliveryId = entry.record.deliveryId;
      if (accepted) {
        const marked = this.ledger.markWakeDelivered({
          deliveryId,
          leaseToken: entry.leaseToken,
          wakeRequestId,
          now: this.#resolveNow(),
        });
        if (marked.ok) {
          delivered.push(deliveryId);
          this.stats.eventsDelivered += 1;
        } else {
          uncertain.push(deliveryId);
          this.stats.eventsUncertain += 1;
        }
      } else {
        const reason = settled.timedOut ? 'HOST_TIMEOUT' : settled.error ? 'HOST_ERROR' : 'HOST_NOT_ACCEPTED';
        this.ledger.markWakeUncertain({
          deliveryId,
          leaseToken: entry.leaseToken,
          wakeRequestId,
          reason,
          now: this.#resolveNow(),
        });
        uncertain.push(deliveryId);
        this.stats.eventsUncertain += 1;
      }
    }
    return {
      ok: accepted === true,
      code: accepted ? 'OK' : settled.timedOut ? 'HOST_TIMEOUT' : settled.error ? 'HOST_ERROR' : 'HOST_NOT_ACCEPTED',
      wakeRequestId,
      batchId,
      callerSessionId: bucket.callerSessionId,
      workspaceRoot: bucket.workspaceRoot,
      summaryText,
      summaryBytes: utf8ByteLength(summaryText),
      eventCount: submitted.length,
      events,
      delivered,
      deliveredCount: delivered.length,
      uncertain,
      uncertainCount: uncertain.length,
      accepted,
      ...(settled.timedOut ? { timedOut: true } : {}),
      ...(settled.error ? { error: settled.error } : {}),
    };
  }

  async #invokeSubmit(handler, payload) {
    const invocation = Promise.resolve().then(() => handler(payload));
    if (!(this.submitTimeoutMs > 0)) {
      try {
        return { value: await invocation };
      } catch (error) {
        return { error: error && error.message ? String(error.message) : String(error) };
      }
    }
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), this.submitTimeoutMs);
      timer.unref?.();
    });
    try {
      const settled = await Promise.race([
        invocation.then(
          (value) => ({ value }),
          (error) => ({ error: error && error.message ? String(error.message) : String(error) }),
        ),
        timeout,
      ]);
      return settled;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async flushAll(nowArg) {
    const keys = [...this.buckets.keys()];
    const results = [];
    for (const key of keys) {
      results.push(await this.flushBucket(key, nowArg));
    }
    return {
      ok: true,
      results,
      wakeRequests: results.filter((result) => result && result.ok === true).length,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.buckets.clear();
  }
}

export function createCallbackDeliveryCoordinator(options = {}) {
  return new CallbackDeliveryCoordinator(options);
}

export default {
  CallbackDeliveryLedger,
  CallbackDeliveryCoordinator,
  createCallbackDeliveryLedger,
  createCallbackDeliveryCoordinator,
};
