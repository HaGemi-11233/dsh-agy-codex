/**
 * Codex 侧薄客户端的等待路由预算（纯函数，无副作用，可被单测直接 import）。
 *
 * 与 AGY 侧 `clients/agy-plugin/bin/lib/bridge-client.mjs` 的
 * `resolveWaitTimeoutMs` 保持同一公式：两个薄客户端会被分别复制到各自的
 * 家目录独立运行，所以各自留一份实现，由回归测试做一致性比对防漂移。
 *
 * `clients/codex-plugin/bin/tri-codex-mcp.mjs` 在模块顶层调用 `start()`，
 * 不能被测试 import；把公式放在本文件是它唯一可测的形态。
 */
import { computeCodexD2WaitBudget } from './host-budget.mjs';

/** 等待类路由的客户端预算上限：服务端最多等 300s，客户端必须比它晚放手。 */
export const WAIT_TIMEOUT_CAP_MS = 315_000;
/** 等待类路由的默认客户端预算（与 READ_TIMEOUT_MS 对齐）。 */
export const WAIT_TIMEOUT_DEFAULT_MS = 30_000;
/** 调用方没给（或给了 0/非法）`timeoutSec` 时的服务端兜底等待秒数。 */
export const WAIT_TIMEOUT_FALLBACK_SEC = 30;
/** 客户端必须比服务端多留的余量。 */
export const WAIT_TIMEOUT_MARGIN_SEC = 15;
/**
 * 单次等待分段的服务端/HTTP 预算上限：30min 是缓存参数而非传输超时，
 * 单次 HTTP 请求最多只等 270s（+15s 余量到 285s，仍低于 315s 硬上限），
 * 更长的活跃等待由客户端内部自动续等分段完成，绝不唤醒模型空轮询。
 */
export const WAIT_SEGMENT_MAX_MS = 270_000;
/**
 * B4: every wait fragment must keep the server-side business budget strictly
 * below its HTTP transport budget. 15s is reserved for response delivery so a
 * 270s payload can never collide with a 240s transport cap.
 */
export const WAIT_TRANSPORT_MARGIN_MS = 15_000;
/** Client-side total wait budget used when no caller deadline is supplied (B4). */
export const WAIT_TOTAL_BUDGET_MS = 240_000;

function positiveFinite(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

/**
 * Lock an absolute wait deadline. An incoming `deadlineAtMs` can only tighten
 * the client budget, never extend it.
 *
 * @param {{ deadlineAtMs?: unknown, nowMs?: number, totalBudgetMs?: number }} [options]
 * @returns {{ deadlineAtMs: number, hardDeadlineAtMs: number, inherited: boolean }}
 */
export function resolveWaitDeadlineAt(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const nowRaw = positiveFinite(opts.nowMs);
  const nowMs = nowRaw === null ? Date.now() : Math.floor(nowRaw);
  const totalRaw = positiveFinite(opts.totalBudgetMs);
  const totalBudgetMs = totalRaw === null ? WAIT_TOTAL_BUDGET_MS : Math.floor(totalRaw);
  const hardDeadlineAtMs = nowMs + totalBudgetMs;
  const incoming = positiveFinite(opts.deadlineAtMs);
  const inherited = incoming !== null;
  return {
    deadlineAtMs: inherited ? Math.min(Math.floor(incoming), hardDeadlineAtMs) : hardDeadlineAtMs,
    hardDeadlineAtMs,
    inherited,
  };
}

/**
 * Split the remaining wall-clock time into the server-side wait payload budget
 * and the HTTP transport budget for one fragment.
 *
 * The payload is always at least `marginMs` below the transport budget. When
 * the remaining time cannot fit a minimum 1s payload plus margin, `feasible`
 * is false and the caller must stop instead of inflating the deadline.
 *
 * @param {{ remainingMs?: number, requestedPayloadMs?: number,
 *           marginMs?: number, maxTransportMs?: number }} [options]
 */
export function resolveWaitFragmentBudget(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const remainingRaw = Number(opts.remainingMs);
  const remainingMs = Number.isFinite(remainingRaw) && remainingRaw > 0
    ? Math.floor(remainingRaw)
    : 0;
  const marginRaw = Number(opts.marginMs);
  const marginMs = Number.isFinite(marginRaw) && marginRaw >= 0
    ? Math.floor(marginRaw)
    : WAIT_TRANSPORT_MARGIN_MS;
  const maxTransportRaw = positiveFinite(opts.maxTransportMs);
  const maxTransportMs = maxTransportRaw === null
    ? WAIT_SEGMENT_MAX_MS
    : Math.min(WAIT_SEGMENT_MAX_MS, Math.floor(maxTransportRaw));
  const transportMs = Math.min(maxTransportMs, remainingMs);
  const payloadCapMs = Math.max(0, transportMs - marginMs);
  const requestedRaw = positiveFinite(opts.requestedPayloadMs);
  const requestedMs = requestedRaw === null
    ? payloadCapMs
    : Math.floor(requestedRaw);
  const payloadMs = Math.max(0, Math.min(payloadCapMs, requestedMs));
  return {
    payloadMs,
    transportMs,
    marginMs,
    payloadCapMs,
    feasible: payloadMs >= 1000 && transportMs - payloadMs >= marginMs,
  };
}

/**
 * Apply a fragment budget to a wait payload without mutating the caller's
 * object. `stallTimeoutMs` never outlives the fragment payload.
 *
 * @param {Record<string, unknown>} payload
 * @param {{ payloadMs: number, transportMs: number }} budget
 */
export function applyWaitFragmentBudget(payload, budget) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const payloadMs = Math.max(0, Math.floor(Number(budget && budget.payloadMs) || 0));
  const transportMs = Math.max(0, Math.floor(Number(budget && budget.transportMs) || 0));
  const next = {
    ...source,
    timeoutMs: payloadMs,
    timeoutSec: payloadMs > 0 ? Math.max(1, Math.round(payloadMs / 1000)) : 0,
  };
  if (Number.isFinite(Number(next.stallTimeoutMs))) {
    next.stallTimeoutMs = Math.max(0, Math.min(Math.floor(Number(next.stallTimeoutMs)), payloadMs));
  }
  return { payload: next, httpMs: transportMs };
}

/**
 * `/bridge/wait` 与 `/bridge/wait-batch` 的客户端 HTTP 超时预算。
 *
 * 服务端阻塞到 `turn/end` 才回包，固定的 `READ_TIMEOUT_MS` 会把正常的长等待
 * 误判成 `BRIDGE_TIMEOUT`。公式：`Math.max(默认超时, (timeoutSec + 15) * 1000)`，
 * 封顶 315s。
 *
 * @param {unknown} timeoutSec 调用方给的等待秒数；缺省 / 非正数 / 非法值按 30s 计
 * @param {{ defaultMs?: number, capMs?: number }} [options]
 * @returns {number}
 */
export function resolveWaitTimeoutMs(timeoutSec, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const defaultMs = Number.isFinite(Number(opts.defaultMs))
    ? Math.max(1, Number(opts.defaultMs))
    : WAIT_TIMEOUT_DEFAULT_MS;
  const capMs = Number.isFinite(Number(opts.capMs)) ? Math.max(1, Number(opts.capMs)) : WAIT_TIMEOUT_CAP_MS;
  const raw = Number(timeoutSec);
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : WAIT_TIMEOUT_FALLBACK_SEC;
  return Math.min(capMs, Math.max(defaultMs, (seconds + WAIT_TIMEOUT_MARGIN_SEC) * 1000));
}

/**
 * 约束单次等待分段（服务端 timeoutMs 与本次 HTTP 预算）：
 * 下限 1s、上限 270s（WAIT_SEGMENT_MAX_MS）。任何自动续等轮次都不得把
 * 单次传输超时拉长到 1800s，只能在客户端内部按段续等。
 *
 * @param {unknown} valueMs
 * @param {{ fallbackMs?: number, capMs?: number }} [options]
 * @returns {number}
 */
export function clampWaitSegmentMs(valueMs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fallbackRaw = Number(opts.fallbackMs);
  const fallbackMs = Number.isFinite(fallbackRaw) && fallbackRaw > 0 ? fallbackRaw : 180_000;
  const capRaw = Number(opts.capMs);
  const capMs = Number.isFinite(capRaw) && capRaw > 0 ? Math.min(WAIT_SEGMENT_MAX_MS, capRaw) : WAIT_SEGMENT_MAX_MS;
  const raw = Number(valueMs);
  if (!Number.isFinite(raw) || raw <= 0) return Math.max(1000, Math.min(capMs, fallbackMs));
  return Math.max(1000, Math.min(capMs, Math.floor(raw)));
}

/**
 * Map the MCP wait fields onto the HTTP budget, including transport slack.
 *
 * `timeoutSec` (preferred) or `timeoutMs` is normalized into both `timeoutMs`
 * and `timeoutSec` on the payload, capped at 270s. `stallTimeoutSec` maps onto
 * `stallTimeoutMs` unless an explicit `stallTimeoutMs` was given. `returnWhen`
 * is trimmed and only forwarded when it is a non-empty string, so an empty or
 * non-string value falls back to the server default (`all`).
 *
 * @param {Record<string, unknown>} [args]
 */
export function waitOptions(args = {}) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let timeoutMs;
  if (typeof input.timeoutSec === 'number' && Number.isFinite(input.timeoutSec) && input.timeoutSec >= 0) {
    timeoutMs = Math.min(270_000, Math.floor(input.timeoutSec * 1000));
  } else if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs >= 0) {
    timeoutMs = Math.min(270_000, Math.floor(input.timeoutMs));
  } else {
    timeoutMs = 180_000;
  }

  let stallTimeoutMs;
  if (
    typeof input.stallTimeoutSec === 'number' &&
    Number.isFinite(input.stallTimeoutSec) &&
    input.stallTimeoutSec >= 0 &&
    input.stallTimeoutMs == null
  ) {
    stallTimeoutMs = Math.floor(input.stallTimeoutSec * 1000);
  } else {
    stallTimeoutMs = input.stallTimeoutMs ?? Math.max(90_000, timeoutMs);
  }

  const payload = {
    ...input,
    timeoutMs,
    timeoutSec: Math.round(timeoutMs / 1000),
    stallTimeoutMs,
  };

  if (typeof input.returnWhen === 'string' && input.returnWhen.trim() !== '') {
    payload.returnWhen = input.returnWhen.trim();
  } else {
    delete payload.returnWhen;
  }

  return {
    payload,
    httpMs: resolveWaitTimeoutMs(timeoutMs / 1000),
  };
}

/** 该路由是否属于「服务端阻塞等待」类，需要放大客户端预算。 */
export function isWaitRoute(routePath) {
  const route = String(routePath ?? '');
  return route === '/bridge/wait' || route === '/bridge/wait-batch';
}

/* ------------------------------------------------------------------ *
 * D-2 long wait (Batch D)
 *
 * Batch B's layered budget (`WAIT_TOTAL_BUDGET_MS` / `WAIT_SEGMENT_MAX_MS`
 * / at most two extra continuations) stays byte-for-byte in force when the
 * D-2 pilot is off.  The helpers below are only used when the pilot is on.
 * ------------------------------------------------------------------ */

/** D-2 absolute business wait ceiling. */
export const D2_WAIT_MAX_TOTAL_MS = 540_000;
/** A single HTTP wait fragment may never outlive 240s. */
export const D2_WAIT_HTTP_FRAGMENT_MAX_MS = 240_000;
/** The server-side business slice inside one 240s HTTP fragment (15s margin). */
export const D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS = 225_000;

/**
 * Compute the D-2 budget plus the locked business deadline.  The returned
 * `businessDeadlineAtMs` is derived once from the fixed `totalDeadline` and
 * must be reused for every fragment; fragments never get a fresh deadline.
 *
 * @param {{ requestedWaitMs?: number, provenHostBudgetMs?: number,
 *           inheritedDeadline?: number, startedAt?: number, now?: number }} [options]
 */
export function resolveD2WaitBudget(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const budget = computeCodexD2WaitBudget(opts);
  const businessDeadlineAtMs = budget.startedAt + budget.effectiveWaitMs;
  return {
    ...budget,
    d2LongWaitActive: true,
    businessDeadlineAtMs,
    effectiveDeadlineAtMs: businessDeadlineAtMs,
    maxPayloadMs: D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS,
    maxTransportMs: D2_WAIT_HTTP_FRAGMENT_MAX_MS,
    marginMs: WAIT_TRANSPORT_MARGIN_MS,
  };
}

/**
 * Plan one D-2 fragment.  `remainingMs` is the *business* time left before the
 * locked deadline, so the 15s transport margin is added on top instead of
 * being charged against the business budget.  The HTTP total is still capped
 * at 240s and the business slice at 225s.
 *
 * @param {{ remainingMs?: number, requestedPayloadMs?: number,
 *           marginMs?: number, maxPayloadMs?: number,
 *           maxTransportMs?: number }} [options]
 */
export function resolveD2WaitFragmentBudget(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const remainingRaw = Number(opts.remainingMs);
  const remainingMs =
    Number.isFinite(remainingRaw) && remainingRaw > 0 ? Math.floor(remainingRaw) : 0;
  const marginRaw = Number(opts.marginMs);
  const marginMs =
    Number.isFinite(marginRaw) && marginRaw >= 0
      ? Math.floor(marginRaw)
      : WAIT_TRANSPORT_MARGIN_MS;
  const maxPayloadRaw = Number(opts.maxPayloadMs);
  const maxPayloadMs =
    Number.isFinite(maxPayloadRaw) && maxPayloadRaw > 0
      ? Math.min(D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS, Math.floor(maxPayloadRaw))
      : D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS;
  const maxTransportRaw = Number(opts.maxTransportMs);
  const maxTransportMs =
    Number.isFinite(maxTransportRaw) && maxTransportRaw > 0
      ? Math.min(D2_WAIT_HTTP_FRAGMENT_MAX_MS, Math.floor(maxTransportRaw))
      : D2_WAIT_HTTP_FRAGMENT_MAX_MS;
  const requestedRaw = Number(opts.requestedPayloadMs);
  const requestedMs =
    Number.isFinite(requestedRaw) && requestedRaw > 0
      ? Math.min(maxPayloadMs, Math.floor(requestedRaw))
      : maxPayloadMs;
  const payloadMs = Math.max(0, Math.min(requestedMs, remainingMs));
  const transportMs = Math.min(maxTransportMs, payloadMs + marginMs);
  return {
    payloadMs,
    transportMs,
    marginMs,
    payloadCapMs: maxPayloadMs,
    transportCapMs: maxTransportMs,
    feasible: payloadMs >= 1000 && transportMs <= maxTransportMs && transportMs >= payloadMs,
  };
}

/**
 * Pure slice plan for a D-2 wait: `540s` with a proven 600s host budget and a
 * requested 540s wait yields `225s + 225s + 90s`.
 *
 * @param {{ requestedWaitMs?: number, provenHostBudgetMs?: number,
 *           inheritedDeadline?: number, startedAt?: number, now?: number,
 *           requestedPayloadMs?: number }} [options]
 */
export function planD2WaitFragments(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const startedAtRaw = Number(opts.startedAt);
  const nowRaw = Number(opts.now);
  const startedAt = Number.isFinite(startedAtRaw) ? Math.floor(startedAtRaw) : Date.now();
  const now = Number.isFinite(nowRaw) ? Math.floor(nowRaw) : startedAt;
  const budget = resolveD2WaitBudget({ ...opts, startedAt, now });
  const fragments = [];
  let remainingMs = budget.effectiveWaitMs;
  while (remainingMs > 0) {
    const fragment = resolveD2WaitFragmentBudget({
      remainingMs,
      requestedPayloadMs: opts.requestedPayloadMs,
    });
    if (!fragment.feasible) break;
    fragments.push(fragment);
    remainingMs -= fragment.payloadMs;
  }
  return {
    budget,
    fragments,
    totalPayloadMs: fragments.reduce((sum, fragment) => sum + fragment.payloadMs, 0),
    totalTransportMs: fragments.reduce((sum, fragment) => sum + fragment.transportMs, 0),
  };
}
