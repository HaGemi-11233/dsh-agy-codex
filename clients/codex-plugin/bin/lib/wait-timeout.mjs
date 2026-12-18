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
