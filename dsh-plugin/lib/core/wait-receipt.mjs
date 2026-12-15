/**
 * Wait receipts + per-target cursors (W1a).
 *
 * A Wait Receipt is the durable, addressable answer to "what did this exact wait
 * call observe?". It is keyed strictly by `waitId` (never guessed from
 * `sessionId + sinceSeq`, and never "the latest receipt"): callers can re-read
 * the same receipt any number of times without consuming its cursor or messages,
 * and continuing the same `waitId` merges the new snapshot into the original
 * one (messages are unioned by `seq`, so events are never dropped).
 *
 * Zero external dependencies (Node.js >= 22 built-ins only); every pure helper
 * is exported so the bridge store/server and the test-suite can share the exact
 * same classification and cursor rules.
 */

import { randomUUID } from 'node:crypto';

/** Priority-ordered standardized receipt classes (highest wins). */
export const WAIT_RECEIPT_STATUSES = Object.freeze([
  'urgent',
  'cancelled',
  'failed',
  'completed',
  'still_running_budget',
  'timeout',
]);

export const WAIT_ID_PREFIX = 'wrc_';
export const DEFAULT_WAIT_RECEIPT_MAX_ENTRIES = 512;
export const DEFAULT_WAIT_RECEIPT_TTL_MS = 30 * 60 * 1000;

/* ------------------------------------------------------------------ *
 * Small pure helpers
 * ------------------------------------------------------------------ */

function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function toNonNegativeInt(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.floor(numeric));
}

function cloneSnapshot(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }
}

/** Generate a fresh receipt id (`wrc_<uuid>`). */
export function generateWaitId() {
  return `${WAIT_ID_PREFIX}${randomUUID()}`;
}

/** Trimmed explicit wait id, or `''`. */
export function normalizeWaitId(value) {
  return asText(value).trim();
}

/** Use the caller's trimmed waitId when non-empty, else generate `wrc_<uuid>`. */
export function resolveWaitId(value, generate = generateWaitId) {
  const explicit = normalizeWaitId(value);
  if (explicit !== '') return explicit;
  return typeof generate === 'function' ? generate() : generateWaitId();
}

/** Count assistant turns in one message list (session model-turn baseline). */
export function countAssistantTurns(messages) {
  if (!Array.isArray(messages)) return 0;
  let count = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (asText(message.role).trim().toLowerCase() === 'assistant') count += 1;
  }
  return count;
}

/* ------------------------------------------------------------------ *
 * Receipt status classification
 * ------------------------------------------------------------------ */

/** First human-blocking / urgent trigger on one result, or `null`. */
export function urgentReasonFor(result) {
  const r = result && typeof result === 'object' ? result : {};
  if (r.blockedOnUserQuestion === true || r.status === 'waiting_for_user') {
    return 'urgent_user_question';
  }
  if (Number(r.pendingApprovalsCount) > 0) return 'urgent_approval';
  if (Number(r.pendingAsksCount) > 0) return 'urgent_ask';
  if (r.stalled === true) return 'urgent_stalled';
  if (r.status === 'incomplete') return 'urgent_incomplete';
  return null;
}

function isTargetUrgent(target) {
  return urgentReasonFor(target) !== null;
}

function isTargetCancelled(target, cancelReasons) {
  if (!target || typeof target !== 'object') return false;
  if (target.taskStatus === 'cancelled' || target.status === 'cancelled') return true;
  if (asText(target.cancelReason).trim() !== '') return true;
  if (target.failed === true && asText(target.code).trim() === 'CANCELLED') return true;
  const sessionId = asText(target.sessionId).trim();
  if (sessionId !== '' && cancelReasons && typeof cancelReasons === 'object') {
    if (asText(cancelReasons[sessionId]).trim() !== '') return true;
  }
  return false;
}

/**
 * Standardized receipt status (priority: urgent > cancelled > failed >
 * completed > still_running_budget > timeout).
 *
 * @param {object} result wait/batch response snapshot
 * @param {{ cancelReason?: string, cancelReasons?: Record<string,string> }} [options]
 * @returns {'urgent'|'cancelled'|'failed'|'completed'|'still_running_budget'|'timeout'}
 */
export function classifyReceiptStatus(result, options = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const opts = options && typeof options === 'object' ? options : {};
  const isBatch = Array.isArray(r.results) || (r.summary && typeof r.summary === 'object');
  const results = Array.isArray(r.results) ? r.results : [];
  const summary = r.summary && typeof r.summary === 'object' ? r.summary : {};
  const targets = isBatch ? results : [];

  // 1) urgent (highest priority, both single and batch)
  if (
    r.blockedOnUserQuestion === true ||
    r.status === 'waiting_for_user' ||
    Number(r.pendingApprovalsCount) > 0 ||
    Number(r.pendingAsksCount) > 0 ||
    r.stalled === true ||
    r.status === 'incomplete'
  ) {
    return 'urgent';
  }
  if (isBatch) {
    const wakeReason = asText(r.wakeReason).trim();
    if (
      wakeReason.startsWith('urgent_') ||
      Number(summary.waitingForUser) > 0 ||
      Number(summary.stalled) > 0
    ) {
      return 'urgent';
    }
  }
  if (targets.some((target) => isTargetUrgent(target))) return 'urgent';

  // 2) cancelled (explicit task status or the target session's cancelReason)
  if (
    r.taskStatus === 'cancelled' ||
    r.status === 'cancelled' ||
    asText(r.cancelReason).trim() !== '' ||
    asText(opts.cancelReason).trim() !== ''
  ) {
    return 'cancelled';
  }
  if (opts.cancelReasons && typeof opts.cancelReasons === 'object') {
    for (const reason of Object.values(opts.cancelReasons)) {
      if (asText(reason).trim() !== '') return 'cancelled';
    }
  }
  if (targets.some((target) => isTargetCancelled(target, opts.cancelReasons))) {
    return 'cancelled';
  }

  // 3) failed
  if (r.ok === false || r.failed === true) return 'failed';
  if (isBatch && Number(summary.failed) > 0) return 'failed';
  if (targets.some((target) => target && (target.ok === false || target.failed === true))) {
    return 'failed';
  }

  // 4) completed
  if (isBatch) {
    const wakeReason = asText(r.wakeReason).trim();
    if (wakeReason === 'all_completed' || wakeReason === 'any_completed') return 'completed';
    if (results.length > 0 && results.every((target) => target && target.replyReceived === true)) {
      return 'completed';
    }
  } else if (r.replyReceived === true) {
    return 'completed';
  }

  // 5) still running when the budget/deadline ended the wait (continuable)
  if (isBatch) {
    if (Number(summary.stillRunning) > 0) return 'still_running_budget';
    if (!r.summary && results.some((target) => target && target.running === true)) {
      return 'still_running_budget';
    }
  } else if (r.running === true) {
    return 'still_running_budget';
  }

  // 6) other non-running timeout
  return 'timeout';
}

/** Human-readable reason the wait call ended, derived from the same snapshot. */
export function resolveExitReason(result, options = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const opts = options && typeof options === 'object' ? options : {};
  const wakeReason = asText(r.wakeReason).trim();
  if (wakeReason !== '') return wakeReason;

  const receiptStatus = opts.receiptStatus || classifyReceiptStatus(r, opts);
  if (receiptStatus === 'urgent') {
    const direct = urgentReasonFor(r);
    if (direct !== null) return direct;
    if (Array.isArray(r.results)) {
      for (const target of r.results) {
        const reason = urgentReasonFor(target);
        if (reason !== null) return reason;
      }
    }
    return 'urgent';
  }
  if (receiptStatus === 'cancelled') return 'cancelled';
  if (receiptStatus === 'failed') return asText(r.code).trim() || 'failed';
  if (receiptStatus === 'completed') return 'completed';
  if (receiptStatus === 'still_running_budget') return 'still_running_budget';
  if (receiptStatus === 'timeout') {
    return asText(r.status).trim() === 'stalled' ? 'stalled' : 'timeout';
  }
  return receiptStatus;
}

/* ------------------------------------------------------------------ *
 * Per-target cursors
 * ------------------------------------------------------------------ */

function safeResolveSession(resolveSession, sessionId) {
  if (typeof resolveSession !== 'function' || asText(sessionId).trim() === '') return {};
  try {
    const info = resolveSession(asText(sessionId).trim());
    return info && typeof info === 'object' ? info : {};
  } catch {
    return {};
  }
}

function enrichResult(result, session, options = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const sourceSession = session && typeof session === 'object' ? session : {};
  const sessionId = asText(r.sessionId).trim() || asText(options.sessionId).trim();
  const pendingApprovalsCount = Math.max(
    toNonNegativeInt(r.pendingApprovalsCount, 0),
    toNonNegativeInt(sourceSession.pendingApprovalsCount, 0),
  );
  const pendingAsksCount = Math.max(
    toNonNegativeInt(r.pendingAsksCount, 0),
    toNonNegativeInt(sourceSession.pendingAsksCount, 0),
  );
  const cancelReason =
    asText(sourceSession.cancelReason).trim() ||
    asText(r.cancelReason).trim() ||
    asText(options.cancelReason).trim();
  return {
    ...r,
    sessionId,
    pendingApprovalsCount,
    pendingAsksCount,
    cancelReason,
  };
}

function maxMessageSeq(messages) {
  let max = 0;
  if (!Array.isArray(messages)) return max;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const seq = Number(message.seq);
    if (Number.isFinite(seq) && seq > max) max = Math.floor(seq);
  }
  return max;
}

/**
 * Build one per-target cursor.
 *
 * Cursor safety rule: a still-running target with no delivered messages NEVER
 * advances `nextSeq` past `sinceSeq` (an undelivered reply must stay visible to
 * the next wait). A completed target or one that delivered messages moves
 * `nextSeq` to max(sinceSeq, lastDeliveredSeq, session.lastSeq).
 *
 * @param {object} result one wait result
 * @param {{ session?: object, resolveSession?: Function, sessionId?: string,
 *           sinceSeq?: number, chunkId?: string, target?: object,
 *           cancelReason?: string }} [options]
 * @returns {object} target cursor
 */
export function buildTargetCursor(result, options = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const opts = options && typeof options === 'object' ? options : {};
  const targetSpec = opts.target && typeof opts.target === 'object' ? opts.target : {};
  const sessionId = asText(r.sessionId).trim() || asText(opts.sessionId).trim() || asText(targetSpec.sessionId).trim();
  const session =
    opts.session && typeof opts.session === 'object'
      ? opts.session
      : safeResolveSession(opts.resolveSession, sessionId);
  const enriched = enrichResult(r, session, {
    sessionId,
    cancelReason: opts.cancelReason ?? targetSpec.cancelReason ?? opts.session?.cancelReason,
  });
  const messages = Array.isArray(r.messages) ? r.messages : [];
  const chunkId = asText(r.chunkId).trim() || asText(opts.chunkId).trim() || asText(targetSpec.chunkId).trim();
  const sinceSeq = toNonNegativeInt(
    opts.sinceSeq ?? r.sinceSeq ?? r.sinceSeqUsed ?? targetSpec.sinceSeq,
    0,
  );
  const lastDeliveredSeq = maxMessageSeq(messages);
  const hasSessionLast =
    session && Object.prototype.hasOwnProperty.call(session, 'lastSeq') && Number.isFinite(Number(session.lastSeq));
  const hasResultLast = r.lastSeq !== undefined && r.lastSeq !== null && Number.isFinite(Number(r.lastSeq));
  const lastSeq = hasSessionLast
    ? toNonNegativeInt(session.lastSeq, 0)
    : hasResultLast
      ? toNonNegativeInt(r.lastSeq, 0)
      : Math.max(lastDeliveredSeq, sinceSeq);
  const replyReceived = r.replyReceived === true;
  const running = r.running === true;

  let nextSeq;
  if (running && !replyReceived && messages.length === 0) {
    nextSeq = sinceSeq;
  } else if (replyReceived || messages.length > 0) {
    nextSeq = Math.max(sinceSeq, lastDeliveredSeq, lastSeq);
  } else {
    nextSeq = sinceSeq;
  }

  const receiptStatus = classifyReceiptStatus(enriched, { cancelReason: enriched.cancelReason });
  const urgentReason = urgentReasonFor(enriched);
  const urgent = receiptStatus === 'urgent';
  const status = asText(r.status).trim() || asText(r.taskStatus).trim() || receiptStatus;

  let modelTurns;
  if (opts.modelTurns !== undefined && Number.isFinite(Number(opts.modelTurns))) {
    modelTurns = toNonNegativeInt(opts.modelTurns, 0);
  } else if (Number.isFinite(Number(session.modelTurns))) {
    modelTurns = toNonNegativeInt(session.modelTurns, 0);
  } else if (Array.isArray(session.messages)) {
    modelTurns = countAssistantTurns(session.messages);
  } else {
    modelTurns = countAssistantTurns(messages);
  }

  return {
    sessionId,
    ...(chunkId !== '' ? { chunkId } : {}),
    sinceSeq,
    nextSeq,
    lastSeq,
    status,
    receiptStatus,
    replyReceived,
    running,
    urgent,
    ...(urgentReason !== null ? { urgentReason } : {}),
    modelTurns,
  };
}

function normalizeTargetSpec(target) {
  if (typeof target === 'string') return { sessionId: target.trim() };
  if (target && typeof target === 'object') return target;
  return {};
}

/**
 * Build the per-target cursor array for a single or batch wait response.
 *
 * @param {object} response wait result or batch response
 * @param {{ resolveSession?: Function, targets?: any[], sessionId?: string,
 *           sinceSeq?: number, chunkId?: string }} [options]
 * @returns {object[]}
 */
export function buildTargetCursors(response, options = {}) {
  const source = response && typeof response === 'object' ? response : {};
  const opts = options && typeof options === 'object' ? options : {};
  const requestTargets = Array.isArray(opts.targets) ? opts.targets : [];

  if (Array.isArray(source.results)) {
    return source.results.map((item, index) => {
      const spec = normalizeTargetSpec(requestTargets[index]);
      const sessionId = asText(item?.sessionId).trim() || asText(spec.sessionId).trim();
      const session = safeResolveSession(opts.resolveSession, sessionId);
      return buildTargetCursor(item || {}, {
        session,
        resolveSession: opts.resolveSession,
        sessionId,
        sinceSeq: spec.sinceSeq,
        chunkId: spec.chunkId,
        target: spec,
      });
    });
  }

  const sessionId = asText(source.sessionId).trim() || asText(opts.sessionId).trim();
  const session = safeResolveSession(opts.resolveSession, sessionId);
  return [
    buildTargetCursor(source, {
      session,
      resolveSession: opts.resolveSession,
      sessionId,
      sinceSeq: opts.sinceSeq,
      chunkId: opts.chunkId,
    }),
  ];
}

/* ------------------------------------------------------------------ *
 * Merging
 * ------------------------------------------------------------------ */

function messageSeq(message) {
  if (!message || typeof message !== 'object') return null;
  const seq = Number(message.seq);
  return Number.isFinite(seq) ? Math.floor(seq) : null;
}

/**
 * Merge two message lists by `seq` (dedupe, ascending order). Incoming wins on
 * a duplicate seq; messages without a seq are appended in arrival order.
 */
export function mergeMessages(previous = [], incoming = []) {
  const bySeq = new Map();
  const extras = [];
  const add = (message, preferNew) => {
    if (!message || typeof message !== 'object') return;
    const seq = messageSeq(message);
    if (seq === null) {
      extras.push(message);
      return;
    }
    if (!bySeq.has(seq) || preferNew) bySeq.set(seq, message);
  };
  if (Array.isArray(previous)) for (const message of previous) add(message, false);
  if (Array.isArray(incoming)) for (const message of incoming) add(message, true);
  const ordered = [...bySeq.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1]);
  return [...ordered, ...extras];
}

function targetIdentity(target) {
  if (!target || typeof target !== 'object') return '';
  const sessionId = asText(target.sessionId).trim();
  if (sessionId !== '') return `session:${sessionId}`;
  const askId = asText(target.askId).trim();
  if (askId !== '') return `ask:${askId}`;
  const approvalId = asText(target.approvalId).trim();
  if (approvalId !== '') return `approval:${approvalId}`;
  const chunkId = asText(target.chunkId).trim();
  if (chunkId !== '') return `chunk:${chunkId}`;
  return 'anonymous';
}

/**
 * Align target lists by sessionId (ask/approval/chunk fallback), unioning each
 * target's `messages` by seq and letting the newer cursor fields win.
 */
export function mergeTargets(previousTargets = [], incomingTargets = []) {
  const map = new Map();
  const order = [];
  const put = (target) => {
    if (!target || typeof target !== 'object') return;
    const key = targetIdentity(target);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...target,
        messages: Array.isArray(target.messages) ? [...target.messages] : [],
      });
      order.push(key);
      return;
    }
    const mergedMessages = mergeMessages(
      existing.messages,
      Array.isArray(target.messages) ? target.messages : [],
    );
    const combined = { ...existing, ...target, messages: mergedMessages };
    if (Number.isFinite(Number(existing.modelTurns)) || Number.isFinite(Number(target.modelTurns))) {
      combined.modelTurns = Math.max(
        toNonNegativeInt(existing.modelTurns, 0),
        toNonNegativeInt(target.modelTurns, 0),
      );
    }
    if (Number.isFinite(Number(existing.lastSeq)) || Number.isFinite(Number(target.lastSeq))) {
      combined.lastSeq = Math.max(
        toNonNegativeInt(existing.lastSeq, 0),
        toNonNegativeInt(target.lastSeq, 0),
      );
    }
    map.set(key, combined);
  };
  if (Array.isArray(previousTargets)) for (const target of previousTargets) put(target);
  if (Array.isArray(incomingTargets)) for (const target of incomingTargets) put(target);
  return order.map((key) => map.get(key));
}

/* ------------------------------------------------------------------ *
 * Receipt snapshot builder
 * ------------------------------------------------------------------ */

/**
 * Build a single-call receipt snapshot from a wait/batch/session-create wait
 * response. Uses `resolveSession(sessionId)` (when provided) for session-level
 * `lastSeq` / `cancelReason` / assistant-turn count / pending inbox counts.
 *
 * @param {{ waitId?: string, toolCallId?: string, kind?: string, response?: object,
 *           durationMs?: number, targets?: any[], sessionId?: string,
 *           sinceSeq?: number, chunkId?: string, cancelReason?: string,
 *           resolveSession?: Function }} [input]
 * @returns {object}
 */
export function createWaitReceiptSnapshot(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const response = opts.response && typeof opts.response === 'object' ? opts.response : {};
  const resolveSession = typeof opts.resolveSession === 'function' ? opts.resolveSession : () => ({});
  const requestTargets = Array.isArray(opts.targets) ? opts.targets : [];
  const isBatch = Array.isArray(response.results);

  let aggregateInput;
  if (isBatch) {
    const enrichedResults = response.results.map((item, index) => {
      const spec = normalizeTargetSpec(requestTargets[index]);
      const sessionId = asText(item?.sessionId).trim() || asText(spec.sessionId).trim();
      const session = safeResolveSession(resolveSession, sessionId);
      return enrichResult(item || {}, session, { sessionId });
    });
    aggregateInput = { ...response, results: enrichedResults };
  } else {
    const sessionId = asText(response.sessionId).trim() || asText(opts.sessionId).trim();
    const session = safeResolveSession(resolveSession, sessionId);
    aggregateInput = enrichResult(response, session, {
      sessionId,
      cancelReason: opts.cancelReason,
    });
  }

  const targetCursors = buildTargetCursors(aggregateInput, {
    resolveSession,
    targets: requestTargets,
    sessionId: opts.sessionId,
    sinceSeq: opts.sinceSeq,
    chunkId: opts.chunkId,
  });
  const receiptStatus = classifyReceiptStatus(aggregateInput);
  const exitReason = resolveExitReason(aggregateInput, { receiptStatus });
  const durationMs = toNonNegativeInt(opts.durationMs, 0);
  const modelTurns = isBatch
    ? targetCursors.reduce((sum, cursor) => sum + toNonNegativeInt(cursor.modelTurns, 0), 0)
    : toNonNegativeInt(targetCursors[0]?.modelTurns, 0);

  let targetSnapshots;
  if (isBatch) {
    targetSnapshots = response.results.map((item, index) => ({
      ...(targetCursors[index] || { sessionId: asText(item?.sessionId) }),
      messages: Array.isArray(item?.messages) ? item.messages : [],
    }));
  } else {
    targetSnapshots = targetCursors.length > 0
      ? [
          {
            ...targetCursors[0],
            messages: Array.isArray(response.messages) ? response.messages : [],
          },
        ]
      : [];
  }

  const toolCallId = asText(opts.toolCallId).trim();
  const waitId = normalizeWaitId(opts.waitId);
  return {
    ...(waitId !== '' ? { waitId } : {}),
    ...(toolCallId !== '' ? { toolCallId } : {}),
    kind: asText(opts.kind).trim() || 'wait',
    receiptStatus,
    exitReason,
    durationMs,
    modelTurns,
    targets: targetCursors,
    targetCursors,
    targetSnapshots,
    initialSnapshot: cloneSnapshot(response),
    latestSnapshot: cloneSnapshot(response),
  };
}

/* ------------------------------------------------------------------ *
 * WaitReceiptStore (LRU + TTL)
 * ------------------------------------------------------------------ */

/**
 * Bounded, TTL-expiring receipt store keyed strictly by `waitId`.
 *
 * - `get(waitId)` is non-destructive (never mutates the receipt; it only marks
 *   the entry as most-recently-used for LRU eviction) and returns `null` once
 *   the entry expired or was evicted.
 * - `record(...)` creates a receipt (`continueCount = 0`) or continues an
 *   existing one (`continueCount += 1`, `totalDurationMs += durationMs`,
 *   `initialSnapshot` preserved, `latestSnapshot` replaced, messages merged).
 */
export class WaitReceiptStore {
  /**
   * @param {{ maxEntries?: number, ttlMs?: number, now?: () => number,
   *           generateWaitId?: () => string }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.maxEntries =
      Number.isFinite(Number(opts.maxEntries)) && Number(opts.maxEntries) > 0
        ? Math.floor(Number(opts.maxEntries))
        : DEFAULT_WAIT_RECEIPT_MAX_ENTRIES;
    this.ttlMs = Number.isFinite(Number(opts.ttlMs))
      ? Math.max(0, Math.floor(Number(opts.ttlMs)))
      : DEFAULT_WAIT_RECEIPT_TTL_MS;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.generateWaitId =
      typeof opts.generateWaitId === 'function' ? opts.generateWaitId : generateWaitId;
    /** @type {Map<string, object>} insertion order = LRU order (oldest first) */
    this.receipts = new Map();
  }

  #isExpired(receipt, now) {
    if (!receipt || typeof receipt !== 'object') return true;
    const updatedAt = Number.isFinite(Number(receipt.updatedAt))
      ? Number(receipt.updatedAt)
      : Number.isFinite(Number(receipt.createdAt))
        ? Number(receipt.createdAt)
        : 0;
    return now - updatedAt >= this.ttlMs;
  }

  #activeRecord(waitId, now) {
    const existing = this.receipts.get(waitId);
    if (!existing) return null;
    if (this.#isExpired(existing, now)) {
      this.receipts.delete(waitId);
      return null;
    }
    return existing;
  }

  #put(waitId, receipt) {
    this.receipts.delete(waitId);
    this.receipts.set(waitId, receipt);
    while (this.receipts.size > this.maxEntries) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.receipts.delete(oldest);
    }
  }

  /** Non-destructive read (touches LRU recency only); `null` if absent/expired. */
  get(waitId) {
    const id = normalizeWaitId(waitId);
    if (id === '') return null;
    const now = this.now();
    const receipt = this.#activeRecord(id, now);
    if (!receipt) return null;
    this.receipts.delete(id);
    this.receipts.set(id, receipt);
    return receipt;
  }

  /** Same lookup without touching LRU order. */
  peek(waitId) {
    const id = normalizeWaitId(waitId);
    if (id === '') return null;
    return this.#activeRecord(id, this.now());
  }

  /** Remove all expired receipts; returns the number removed. */
  prune() {
    const now = this.now();
    let removed = 0;
    for (const [id, receipt] of [...this.receipts.entries()]) {
      if (this.#isExpired(receipt, now)) {
        this.receipts.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  delete(waitId) {
    return this.receipts.delete(normalizeWaitId(waitId));
  }

  clear() {
    this.receipts.clear();
  }

  get size() {
    return this.receipts.size;
  }

  /**
   * Write/continue a receipt.
   *
   * @param {object} input same fields as `createWaitReceiptSnapshot`, or an
   *   already-built `snapshot` (advanced callers).
   * @returns {object} stored receipt
   */
  record(input = {}) {
    const opts = input && typeof input === 'object' ? input : {};
    const now = this.now();
    const prebuilt = opts.snapshot && typeof opts.snapshot === 'object' ? opts.snapshot : null;
    const waitId = resolveWaitId(
      opts.waitId !== undefined && normalizeWaitId(opts.waitId) !== ''
        ? opts.waitId
        : prebuilt?.waitId,
      this.generateWaitId,
    );
    const snapshot =
      prebuilt ||
      createWaitReceiptSnapshot({
        ...opts,
        waitId,
      });
    const existing = this.#activeRecord(waitId, now);
    const durationMs = toNonNegativeInt(snapshot.durationMs ?? opts.durationMs, 0);
    const continueCount = existing ? toNonNegativeInt(existing.continueCount, 0) + 1 : 0;
    const totalDurationMs = existing
      ? toNonNegativeInt(existing.totalDurationMs, 0) + durationMs
      : durationMs;
    const modelTurns = toNonNegativeInt(snapshot.modelTurns, 0);
    const receiptStatus = asText(snapshot.receiptStatus) || 'timeout';
    const exitReason = asText(snapshot.exitReason) || receiptStatus;
    const toolCallId = asText(snapshot.toolCallId).trim() || asText(existing?.toolCallId).trim();
    const targetCursors = Array.isArray(snapshot.targets)
      ? snapshot.targets
      : Array.isArray(snapshot.targetCursors)
        ? snapshot.targetCursors
        : [];
    const mergedTargets = mergeTargets(
      existing?.mergedTargets,
      Array.isArray(snapshot.targetSnapshots)
        ? snapshot.targetSnapshots
        : Array.isArray(snapshot.mergedTargets)
          ? snapshot.mergedTargets
          : [],
    );
    const observability = {
      waitId,
      receiptStatus,
      continueCount,
      durationMs,
      totalDurationMs,
      exitReason,
      modelTurns,
    };
    const receipt = {
      waitId,
      ...(toolCallId !== '' ? { toolCallId } : {}),
      kind: asText(snapshot.kind).trim() || asText(existing?.kind).trim() || 'wait',
      receiptStatus,
      exitReason,
      continueCount,
      durationMs,
      totalDurationMs,
      modelTurns,
      initialSnapshot: existing ? existing.initialSnapshot : snapshot.initialSnapshot,
      latestSnapshot: snapshot.latestSnapshot,
      targets: targetCursors,
      targetCursors,
      mergedTargets,
      observability,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    this.#put(waitId, receipt);
    return receipt;
  }
}

export default {
  WAIT_RECEIPT_STATUSES,
  WaitReceiptStore,
  buildTargetCursor,
  buildTargetCursors,
  classifyReceiptStatus,
  countAssistantTurns,
  createWaitReceiptSnapshot,
  generateWaitId,
  mergeMessages,
  mergeTargets,
  normalizeWaitId,
  resolveExitReason,
  resolveWaitId,
  urgentReasonFor,
};
