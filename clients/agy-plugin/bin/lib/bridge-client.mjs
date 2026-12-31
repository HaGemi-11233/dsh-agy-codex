#!/usr/bin/env node
/**
 * DSH 三域客户端（AGY 侧薄客户端）。
 *
 * 设计约束：
 *   - 0 运行时外部依赖，只 import Node 内置模块；
 *   - 绝不相对路径 import `dsh-plugin/` 内部文件——本目录会被整体复制到
 *     `~/.gemini/config/plugins/dsh-bridge`，复制后必须独立可运行。
 *
 * 密钥模型（与宿主 `dsh-plugin/lib/core/bridge-server.mjs` 一致）：
 *   同一个 clientId（本客户端固定为 `agy`）持有三把互不相通的 64 位十六进制密钥：
 *     readSecret    只读：context / wait / notify / ask / approve / quote / cli-sessions / status
 *     consultSecret 零跳问诊：peer/codex/{consult,review} + plan-chunks
 *     execSecret    执行：exec + session/{create,send,cancel}
 *   每次调用按「工具所属域」自动注入对应 `Authorization: Bearer <secret>`，
 *   调用方（模型）既看不到也选不了密钥；域越权由服务端做硬 403（INSUFFICIENT_SCOPE）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 与 bridge-server.mjs 的 DISCOVERY_FILENAMES.agy 保持一致。 */
export const CLIENT_DISCOVERY_FILENAME = 'dsh-agy-client.json';

/** 三域，按权限从低到高排列（仅用于展示与校验，服务端才是权威）。 */
export const SCOPES = Object.freeze(['read', 'consult', 'exec']);

/** 进程级默认调用方会话 ID 缓存：同一 clientId 在本 MCP 进程生命周期内稳定。 */
const PROCESS_CALLER_SESSION_IDS = new Map();

const DISCOVERY_FIELDS = Object.freeze([
  'clientId',
  'bootId',
  'buildId',
  'host',
  'port',
  'url',
  'pid',
  'startedAt',
  'requireServerTicket',
  'readSecret',
  'consultSecret',
  'execSecret',
]);

/**
 * 发现文件定位优先级（契约 §3）：
 *   1. `DSH_AGY_CLIENT_FILE`   —— 显式路径（测试与多实例隔离用）；
 *   2. `DSH_BRIDGE_DSH_HOME`   —— 自定义 DSH 家目录，下挂 `dsh-agy-client.json`；
 *   3. `~/.dsh/dsh-agy-client.json` —— 默认位置。
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string} 绝对路径
 */
export function resolveDiscoveryFile(env = process.env) {
  const explicit = className(env?.DSH_AGY_CLIENT_FILE);
  if (explicit !== '') return resolve(explicit);
  const customHome = className(env?.DSH_BRIDGE_DSH_HOME);
  if (customHome !== '') return join(customHome, CLIENT_DISCOVERY_FILENAME);
  return join(homedir(), '.dsh', CLIENT_DISCOVERY_FILENAME);
}

/** 把任意值收敛成去空白的字符串。 */
function className(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function firstText(...values) {
  for (const value of values) {
    const text = className(value);
    if (text !== '') return text;
  }
  return '';
}

/** An AbortSignal we can actually hook (duck-typed for cross-realm signals). */
function usableAbortSignal(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function'
  );
}

/** Explicit cancellation error: never collapsed into DSH_BRIDGE_OFFLINE. */
export function createBridgeAbortError() {
  const error = new Error('BRIDGE_REQUEST_CANCELLED: request aborted by caller');
  error.name = 'AbortError';
  error.code = 'BRIDGE_REQUEST_CANCELLED';
  error.aborted = true;
  return error;
}

function isBridgeAbortError(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error.code === 'BRIDGE_REQUEST_CANCELLED' || error.name === 'AbortError'),
  );
}

/* ------------------------------------------------------------------ *
 * Discovery cache + hot-restart state (Wave P2-B).
 *
 * The cached discovery is reused until a request proves the bridge moved
 * (connection refused/reset/socket hang up) or the secret went stale (401).
 * Only then is the cache discarded and the file re-read. A changed
 * (host, port, bootId, secrets) tuple clears boot-bound client state so a
 * restarted bridge never reuses old credentials or stale cached results.
 * ------------------------------------------------------------------ */

const DISCOVERY_CACHE = new Map();
const REQUEST_INFLIGHT = new Map();
const REQUEST_COMPLETED = new Map();
const RECONNECT_DEDUPE_TTL_MS = 30_000;
const RECONNECT_DEDUPE_MAX = 200;
let LAST_RECONNECT = null;

function statSignature(stat) {
  return `${stat.mtimeMs}:${stat.size}`;
}

function topologyKey(discovery) {
  if (!discovery || discovery.ok !== true) return '';
  const secrets = discovery.secrets && typeof discovery.secrets === 'object' ? discovery.secrets : {};
  return [
    discovery.host,
    discovery.port,
    discovery.bootId || '',
    secrets.read || '',
    secrets.consult || '',
    secrets.exec || '',
    discovery.hookSecret || '',
  ].join('|');
}

function topologyChanged(previous, current) {
  return Boolean(previous && current && topologyKey(previous) !== topologyKey(current));
}

function clearBootScopedState() {
  // In-flight promises stay registered: they are actively self-healing and
  // keeping them prevents a duplicate request at the restart instant.
  REQUEST_COMPLETED.clear();
}

function noteReconnect(previous, current) {
  const info = {
    reconnected: true,
    previousBootId: previous?.bootId || '',
    currentBootId: current?.bootId || '',
  };
  LAST_RECONNECT = { ...info, at: Date.now() };
  return info;
}

function observeDiscoveryChange(previous, current) {
  if (!topologyChanged(previous, current)) return null;
  clearBootScopedState();
  return noteReconnect(previous, current);
}

function cacheDiscovery(file, discovery) {
  if (!discovery || discovery.ok !== true) {
    DISCOVERY_CACHE.delete(file);
    return;
  }
  DISCOVERY_CACHE.set(file, {
    discovery,
    mtimeMs: discovery.mtimeMs,
    signature: discovery.signature,
    bootId: discovery.bootId,
  });
}

function readClientDiscoveryFresh(env = process.env) {
  const file = resolveDiscoveryFile(env);

  let raw;
  let stat = null;
  try {
    raw = readFileSync(file, 'utf8');
    try {
      stat = statSync(file);
    } catch {
      stat = null;
    }
  } catch (error) {
    return {
      ok: false,
      code: 'DSH_BRIDGE_OFFLINE',
      file,
      error: `cannot read DSH bridge discovery file (${file}): ${error?.message || error}`,
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      code: 'INVALID_DISCOVERY',
      file,
      error: `discovery file is not valid JSON (${file}): ${error?.message || error}`,
    };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, code: 'INVALID_DISCOVERY', file, error: `discovery file is not an object (${file})` };
  }

  const port = Number(data.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      code: 'INVALID_DISCOVERY',
      file,
      error: `discovery file has no usable port (${file})`,
    };
  }

  const secrets = {
    read: className(data.readSecret),
    consult: className(data.consultSecret),
    exec: className(data.execSecret),
  };
  const missing = SCOPES.filter((scope) => secrets[scope] === '');
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'INVALID_DISCOVERY',
      file,
      error: `discovery file is missing secret(s) for scope: ${missing.join(', ')} (${file})`,
      // 只报字段名，绝不回显任何密钥内容。
      missingFields: missing.map((scope) => `${scope}Secret`),
    };
  }

  const literal = className(data.host).toLowerCase() || '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(literal)) {
    return { ok: false, code: 'NON_LOOPBACK_DISCOVERY', error: 'Bridge must be local' };
  }
  const host = literal === '::1' ? '[::1]' : literal;
  const url = `http://${host}:${port}`;
  const bootId = firstText(data.bootId, data.instanceId);
  const signature = stat ? statSignature(stat) : '';

  return {
    ok: true,
    file,
    host,
    port,
    url,
    bootId,
    mtimeMs: stat ? stat.mtimeMs : 0,
    signature,
    clientId: className(data.clientId) || 'agy',
    requireServerTicket: data.requireServerTicket === true,
    secrets,
    hookSecret: className(data.hookSecret),
    // 只把非密钥字段以只读视图暴露出去，避免密钥被顺手打进日志或工具返回。
    raw: Object.fromEntries(
      DISCOVERY_FIELDS.filter(
        (field) =>
          field !== 'readSecret' &&
          field !== 'consultSecret' &&
          field !== 'execSecret' &&
          field !== 'hookSecret',
      )
        .filter((field) => data[field] !== undefined)
        .map((field) => [field, data[field]]),
    ),
  };
}

/**
 * 读取并校验发现文件。
 *
 * 默认按路径缓存，并用 mtimeMs + size 判断文件是否需要刷新；传
 * `{ force: true }` 可强制丢弃缓存后重读。请求路径本身使用缓存的
 * discovery，只有命中连接失败/401 时才强制重读（见 callBridge）。
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ force?: boolean }} [options]
 * @returns {{
 *   ok: true, file: string, host: string, port: number, url: string,
 *   bootId: string, mtimeMs: number, signature: string,
 *   clientId: string, requireServerTicket: boolean,
 *   secrets: {read: string, consult: string, exec: string},
 *   raw: Record<string, unknown>,
 * } | { ok: false, code: string, file: string, error: string }}
 */
export function readClientDiscovery(env = process.env, options = {}) {
  const file = resolveDiscoveryFile(env);
  const force = options && options.force === true;
  const existing = DISCOVERY_CACHE.get(file);

  if (!force && existing) {
    try {
      const stat = statSync(file);
      if (statSignature(stat) === existing.signature) return existing.discovery;
    } catch {
      /* fall through to a fresh read / offline result */
    }
  }

  const fresh = readClientDiscoveryFresh(env);
  if (!fresh.ok) {
    DISCOVERY_CACHE.delete(file);
    return fresh;
  }
  observeDiscoveryChange(existing?.discovery, fresh);
  cacheDiscovery(file, fresh);
  return fresh;
}

function getCachedOrFreshDiscovery(env) {
  const file = resolveDiscoveryFile(env);
  const cached = DISCOVERY_CACHE.get(file);
  if (cached) return cached.discovery;
  return readClientDiscovery(env);
}

function forceRediscover(env, previousHint = null) {
  const file = resolveDiscoveryFile(env);
  const previous = DISCOVERY_CACHE.get(file)?.discovery || previousHint;
  const fresh = readClientDiscoveryFresh(env);
  if (!fresh.ok) {
    DISCOVERY_CACHE.delete(file);
    return fresh;
  }
  if (previous) observeDiscoveryChange(previous, fresh);
  cacheDiscovery(file, fresh);
  return fresh;
}

/** 测试/诊断用：只读查看缓存状态，绝不返回任何密钥。 */
export function getBridgeClientState(env = process.env) {
  const file = resolveDiscoveryFile(env);
  const cached = DISCOVERY_CACHE.get(file);
  return {
    file,
    cached: Boolean(cached),
    bootId: cached?.bootId || '',
    mtimeMs: cached?.mtimeMs ?? null,
    signature: cached?.signature || '',
    lastReconnect: LAST_RECONNECT ? { ...LAST_RECONNECT } : null,
    inflight: REQUEST_INFLIGHT.size,
    completed: REQUEST_COMPLETED.size,
  };
}

/** 测试隔离用：清空本模块的 discovery 缓存与去重窗口。 */
export function resetBridgeClientStateForTests() {
  DISCOVERY_CACHE.clear();
  REQUEST_INFLIGHT.clear();
  REQUEST_COMPLETED.clear();
  LAST_RECONNECT = null;
}

/**
 * Resolve the caller session identity for bridge requests.
 *
 * Host-provided conversation/session env wins; otherwise generate one stable
 * per-process MCP id and reuse it for the lifetime of this process. R4 requires
 * a non-empty callerSessionId on exec/session/peer/readonly routes and never
 * falls back to the clientId, so the client must always send a real identity.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [clientId]
 * @returns {string}
 */
export function resolveCallerSessionId(env = process.env, clientId = 'agy') {
  const source = env && typeof env === 'object' ? env : {};
  const fromHost = firstText(
    source.ANTIGRAVITY_CONVERSATION_ID,
    source.DSH_CALLER_SESSION_ID,
    source.DSH_BRIDGE_CALLER_SESSION_ID,
  );
  if (fromHost !== '') return fromHost;
  const id = className(clientId) || 'agy';
  let generated = PROCESS_CALLER_SESSION_IDS.get(id);
  if (!generated) {
    generated = `mcp-${id}-${process.pid}-${randomUUID().slice(0, 8)}`;
    PROCESS_CALLER_SESSION_IDS.set(id, generated);
  }
  return generated;
}

/**
 * 按域取密钥；域非法或缺密钥时抛错（不静默降级到更弱的域）。
 *
 * @param {Extract<ReturnType<typeof readClientDiscovery>, { ok: true }>} discovery
 * @param {string} scope
 * @returns {string}
 */
export function secretForScope(discovery, scope) {
  if (!SCOPES.includes(scope)) {
    const error = new Error(`unknown bridge scope: ${scope}`);
    error.code = 'UNKNOWN_SCOPE';
    throw error;
  }
  const secret = discovery.secrets[scope];
  if (!secret) {
    const error = new Error(`the discovery file holds no ${scope} secret`);
    error.code = 'MISSING_SECRET';
    throw error;
  }
  return secret;
}

/** 把桥返回的结构化错误体压成可读一行（不截断 code，正文限长）。 */
function describeFailure(status, parsed, text) {
  const errorText = typeof parsed?.error === 'string' && parsed.error ? parsed.error : String(text || '').slice(0, 300);
  const code = typeof parsed?.code === 'string' ? parsed.code : '';
  return code ? `${code} (HTTP ${status}): ${errorText}` : `HTTP ${status}: ${errorText}`;
}

/** 等待类路由的客户端预算上限：服务端最多等 300s，客户端必须比它晚放手。 */
export const WAIT_TIMEOUT_CAP_MS = 315_000;
/** 等待类路由的默认客户端预算（与 Codex 侧 READ_TIMEOUT_MS=30s 对齐）。 */
export const WAIT_TIMEOUT_DEFAULT_MS = 30_000;
/** 调用方没给（或给了 0/非法）`timeoutSec` 时的服务端兜底等待秒数。 */
export const WAIT_TIMEOUT_FALLBACK_SEC = 30;
/** 客户端必须比服务端多留的余量：服务端要等 `turn/end`，收尾回包还要时间。 */
export const WAIT_TIMEOUT_MARGIN_SEC = 15;

/**
 * `/bridge/wait` 与 `/bridge/wait-batch` 的客户端 HTTP 超时预算。
 *
 * 这两条路由在服务端要一直阻塞到 `turn/end`（或 `timeoutSec` 到期）才回包。
 * 客户端若沿用普通读路由的 15s/30s 预算，就会在服务端仍在等待时被
 * `AbortSignal.timeout` 提前掐断，把「还在等」误报成 `BRIDGE_TIMEOUT`。
 * 因此统一放大为 `Math.max(默认超时, (timeoutSec + 15) * 1000)`，并封顶 315s。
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
 * Keep the request and transport on the same budget inside a 240s MCP call.
 *
 * V2.1: the cap moves 150 -> 240 so the single blocking watch
 * (`timeoutSec: 210, returnWhen: 'all_or_urgent'`) fits into one tool call.
 * `returnWhen` is forwarded only when it is a non-empty string, so single-target
 * waits keep a byte-identical payload.
 */
export function waitOptions(args = {}) {
  const sec = args.timeoutSec;
  const timeoutSec = Number.isFinite(sec) && sec >= 0 ? Math.min(240, sec) : 120;
  const timeoutMs = Math.floor(timeoutSec * 1000);
  const payload = { ...args, timeoutSec, timeoutMs };
  if (typeof args.returnWhen === 'string' && args.returnWhen.trim() !== '') {
    payload.returnWhen = args.returnWhen.trim();
  } else {
    // A blank / non-string policy is not a policy: never leak it upstream, the
    // server default ('all') must apply.
    delete payload.returnWhen;
  }
  if (Number.isFinite(args.stallTimeoutSec) && args.stallTimeoutSec >= 0) {
    payload.stallTimeoutMs = Math.floor(args.stallTimeoutSec * 1000);
  }
  const httpMs = timeoutMs === 0 ? WAIT_TIMEOUT_MARGIN_SEC * 1000
    : Math.ceil(resolveWaitTimeoutMs(timeoutMs / 1000, { defaultMs: 15_000 }));
  return { payload, httpMs };
}

/**
 * 调用统一桥的一次 HTTP 请求，自动注入该域的 Bearer 密钥。
 *
 * 热重启自愈（Wave P2-B）：
 *   - 正常请求复用缓存的 discovery；
 *   - 连接失败（ECONNREFUSED/ECONNRESET/socket hang up）或 401 时强制重读
 *     discovery 文件；若 (port, bootId, secret) 已变化：
 *       · 只读/幂等请求（GET、read 域、consult 纯状态查询）或带 requestId
 *         的请求：用新端口/新凭据自动重试 1 次；
 *       · 无 requestId 的非幂等写/执行请求：绝不重发，抛出结构化错误
 *         BRIDGE_RECONNECTED_UNSAFE_RETRY（reconnected:true, retryable:true）。
 *   - 同一 requestId（或并发只读请求）走客户端去重窗口，热重启瞬间不会重复发出。
 *
 * @param {string} routePath 例如 `/bridge/context`
 * @param {{
 *   scope?: 'read' | 'consult' | 'exec',
 *   method?: string,
 *   body?: unknown,
 *   timeoutMs?: number,
 *   headers?: Record<string, string>,
 *   env?: Record<string, string | undefined>,
 *   requestId?: string,
 *   hookChannel?: boolean,
 *   hookSource?: string,
 *   callerSessionId?: string,
 *   callerTicket?: string,
 * }} [options]
 * @returns {Promise<any>}
 */
/**
 * 使用 `node:http` 发起单次 JSON 请求，避免 Node 内置 `fetch`（undici）
 * 默认 300s `headersTimeout` 在长 `dsh_exec` / `codex_consult` / `dsh_wait`
 * 期间先于调用方 `timeoutMs` 断开并误报 `DSH_BRIDGE_OFFLINE`。
 */
function httpRequestOnce({ host, port, path, method, headers, bodyText, timeoutMs, signal }) {
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw Object.assign(new Error('Bridge must be local'), { code: 'NON_LOOPBACK_DISCOVERY' });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const abortSignal = usableAbortSignal(signal) ? signal : null;
    if (abortSignal && abortSignal.aborted) {
      rejectPromise(createBridgeAbortError());
      return;
    }

    let settled = false;
    let timedOut = false;
    let timer = null;
    let req = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener('abort', onAbort);
        } catch {
          /* listener already detached */
        }
      }
    };
    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };
    const settleReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };
    const onAbort = () => {
      const error = createBridgeAbortError();
      settleReject(error);
      try {
        req?.destroy(error);
      } catch {
        /* socket may already be gone */
      }
    };

    const reqHeaders = { ...headers, connection: 'close' };
    let bodyBuf = null;
    if (bodyText !== undefined) {
      bodyBuf = Buffer.from(bodyText, 'utf8');
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

    req = http.request(
      {
        hostname: String(host).replace(/^\[|\]$/g, ''),
        port,
        path,
        method,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const status = Number(res.statusCode) || 0;
          settleResolve({
            ok: status >= 200 && status < 300,
            status,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          settleReject(abortSignal && abortSignal.aborted ? createBridgeAbortError() : err);
        });
      },
    );

    req.setTimeout(0);

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const err = new Error(`request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'BRIDGE_TIMEOUT';
      settleReject(err);
      req.destroy(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('error', (err) => {
      if (timedOut && err && !err.code) {
        err.name = 'TimeoutError';
        err.code = 'BRIDGE_TIMEOUT';
      }
      settleReject(abortSignal && abortSignal.aborted ? createBridgeAbortError() : err);
    });

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
    }

    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

function isReconnectNetworkFailure(error) {
  const codes = [error?.networkCode, error?.cause?.code, error?.code].filter(Boolean);
  if (codes.some((code) => ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code))) {
    return true;
  }
  return /socket hang up/i.test(String(error?.message || ''));
}

function isIdempotentBridgeRequest({ method, scope, routePath, requestId }) {
  if (requestId) return true;
  if (method === 'GET' || method === 'HEAD') return true;
  if (scope === 'read') return true;
  const pathname = String(routePath).split('?')[0];
  if (scope === 'consult' && /^\/bridge\/peer\/[^/]+\/(?:status|wait)$/.test(pathname)) return true;
  return false;
}

function requestIdFrom(options, body) {
  return firstText(
    options?.requestId,
    body && typeof body === 'object' && !Array.isArray(body) ? body.requestId : '',
  );
}

function bodyDigest(method, body) {
  if (method === 'GET' || method === 'HEAD' || body === undefined) return '';
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    text = String(body);
  }
  return createHash('sha1').update(String(text)).digest('hex');
}

function attachReconnectMetadata(value, info) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  for (const [key, fieldValue] of Object.entries(info)) {
    try {
      Object.defineProperty(value, key, {
        value: fieldValue,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      /* non-extensible response object: state still records the reconnect */
    }
  }
  return value;
}

function buildUnsafeRetryError({ previous, current, routePath, original }) {
  const previousBootId = previous?.bootId || '';
  const currentBootId = current?.bootId || '';
  const message =
    `Bridge restarted (boot ${previousBootId || 'unknown'} -> ${currentBootId || 'unknown'}); ` +
    `refusing to resend non-idempotent request ${routePath} without a requestId`;
  const error = new Error(message);
  error.code = 'BRIDGE_RECONNECTED_UNSAFE_RETRY';
  error.reconnected = true;
  error.retryable = true;
  error.previousBootId = previousBootId;
  error.currentBootId = currentBootId;
  error.route = routePath;
  if (original?.status) error.status = original.status;
  if (original?.code) error.originalCode = original.code;
  error.body = {
    ok: false,
    code: 'BRIDGE_RECONNECTED_UNSAFE_RETRY',
    error: message,
    reconnected: true,
    retryable: true,
    previousBootId,
    currentBootId,
    route: routePath,
    ...(original?.status ? { status: original.status } : {}),
  };
  return error;
}

function buildDiscoveryFailure(discovery) {
  const error = new Error(discovery.error);
  error.code = discovery.code;
  error.file = discovery.file;
  return error;
}

function buildBridgeHeaders(discovery, scope, env, opts) {
  const callerSessionId = firstText(
    opts.callerSessionId,
    resolveCallerSessionId(env, discovery.clientId),
  );
  const callerTicket = firstText(opts.callerTicket);
  return {
    authorization: `Bearer ${secretForScope(discovery, scope)}`,
    accept: 'application/json',
    'x-bridge-client': discovery.clientId,
    'x-bridge-caller-session': callerSessionId,
    ...(callerTicket !== '' ? { 'x-bridge-caller-ticket': callerTicket } : {}),
    ...(opts.hookChannel === true
      ? {
          ...(discovery.hookSecret !== '' ? { 'x-bridge-hook-secret': discovery.hookSecret } : {}),
          'x-bridge-hook-source': firstText(opts.hookSource, 'agy-pre-invocation'),
        }
      : {}),
    ...(opts.headers && typeof opts.headers === 'object' ? opts.headers : {}),
  };
}

async function sendDiscoveryRequest({ discovery, routePath, scope, method, opts, env, timeoutMs, signal }) {
  const abortSignal = usableAbortSignal(signal) ? signal : null;
  if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
  const target = `http://${discovery.host}:${discovery.port}${routePath}`;
  const headers = buildBridgeHeaders(discovery, scope, env, opts);
  let bodyText;
  if (opts.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
    bodyText = JSON.stringify(opts.body);
  }

  let response;
  try {
    response = await httpRequestOnce({
      host: discovery.host,
      port: discovery.port,
      path: routePath,
      method,
      headers,
      bodyText,
      timeoutMs,
      signal: abortSignal,
    });
  } catch (error) {
    if ((abortSignal && abortSignal.aborted) || isBridgeAbortError(error)) {
      throw isBridgeAbortError(error) ? error : createBridgeAbortError();
    }
    const causeCode = error?.cause?.code;
    const isTimeout =
      error?.name === 'TimeoutError' ||
      error?.code === 'BRIDGE_TIMEOUT' ||
      causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      causeCode === 'UND_ERR_BODY_TIMEOUT';
    const wrapped = new Error(`DSH bridge request failed (${target}): ${error?.message || error}`);
    wrapped.code = isTimeout ? 'BRIDGE_TIMEOUT' : 'DSH_BRIDGE_OFFLINE';
    wrapped.route = routePath;
    wrapped.networkCode = error?.code || causeCode || '';
    wrapped.cause = error;
    throw wrapped;
  }

  const text = response.text;
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }

  if (!response.ok) {
    const failure = new Error(describeFailure(response.status, parsed, text));
    failure.status = response.status;
    failure.body = parsed;
    failure.route = routePath;
    if (parsed && typeof parsed.code === 'string' && parsed.code) failure.code = parsed.code;
    throw failure;
  }

  return parsed;
}

async function performBridgeRequest({ routePath, scope, method, env, opts, timeoutMs, requestId, signal }) {
  const abortSignal = usableAbortSignal(signal) ? signal : null;
  if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
  const idempotent = isIdempotentBridgeRequest({ method, scope, routePath, requestId });
  const discovery = getCachedOrFreshDiscovery(env);
  if (!discovery.ok) throw buildDiscoveryFailure(discovery);

  try {
    return await sendDiscoveryRequest({ discovery, routePath, scope, method, opts, env, timeoutMs, signal: abortSignal });
  } catch (error) {
    if ((abortSignal && abortSignal.aborted) || isBridgeAbortError(error)) {
      throw isBridgeAbortError(error) ? error : createBridgeAbortError();
    }
    const shouldRediscover = error?.status === 401 || isReconnectNetworkFailure(error);
    if (!shouldRediscover) throw error;

    if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
    const fresh = forceRediscover(env, discovery);
    if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
    if (!fresh.ok) throw error;
    if (!topologyChanged(discovery, fresh)) throw error;

    const info = {
      reconnected: true,
      previousBootId: discovery.bootId || '',
      currentBootId: fresh.bootId || '',
    };

    if (!idempotent) {
      throw buildUnsafeRetryError({ previous: discovery, current: fresh, routePath, original: error });
    }

    if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
    try {
      const retried = await sendDiscoveryRequest({
        discovery: fresh,
        routePath,
        scope,
        method,
        opts,
        env,
        timeoutMs,
        signal: abortSignal,
      });
      return attachReconnectMetadata(retried, info);
    } catch (retryError) {
      if ((abortSignal && abortSignal.aborted) || isBridgeAbortError(retryError)) {
        throw isBridgeAbortError(retryError) ? retryError : createBridgeAbortError();
      }
      if (retryError && typeof retryError === 'object') {
        retryError.reconnected = true;
        retryError.previousBootId = info.previousBootId;
        retryError.currentBootId = info.currentBootId;
      }
      throw retryError;
    }
  }
}

/**
 * Identity-sensitive read routes must never share in-flight/completed results:
 * two conversations may send the same body while carrying different tickets.
 */
function isIdentitySensitiveBridgeRoute(routePath) {
  const pathname = String(routePath || '').split('?')[0];
  return pathname === '/bridge/quote' ||
    pathname === '/bridge/dialogue-library' ||
    pathname.startsWith('/bridge/dialogue-library/');
}

export async function callBridge(routePath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const signal = usableAbortSignal(opts.signal) ? opts.signal : null;
  if (signal && signal.aborted) throw createBridgeAbortError();
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const scope = typeof opts.scope === 'string' && opts.scope ? opts.scope : 'read';
  const method = String(opts.method || (opts.body === undefined ? 'GET' : 'POST')).toUpperCase();
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Math.max(1, Number(opts.timeoutMs)) : 15_000;
  const requestId = requestIdFrom(opts, opts.body);
  const idempotent = isIdempotentBridgeRequest({ method, scope, routePath, requestId });
  const file = resolveDiscoveryFile(env);
  const digest = bodyDigest(method, opts.body);
  const callerTicket = firstText(opts.callerTicket);
  // A caller-owned cancellation domain must never join — or be joined by — a
  // shared inflight/completed entry: aborting it would disturb siblings.
  const skipDedupe = signal !== null || callerTicket !== '' || isIdentitySensitiveBridgeRoute(routePath);

  let dedupeKey = '';
  if (!skipDedupe && requestId !== '') {
    dedupeKey = `rid|${file}|${requestId}|${method}|${routePath}|${digest}`;
  } else if (!skipDedupe && idempotent) {
    dedupeKey = `safe|${file}|${method}|${routePath}|${digest}`;
  }

  if (dedupeKey !== '') {
    const active = REQUEST_INFLIGHT.get(dedupeKey);
    if (active) return active;
    if (requestId !== '') {
      const cached = REQUEST_COMPLETED.get(dedupeKey);
      if (cached) {
        if (Date.now() - cached.at <= RECONNECT_DEDUPE_TTL_MS) return cached.value;
        REQUEST_COMPLETED.delete(dedupeKey);
      }
    }
  }

  const task = performBridgeRequest({ routePath, scope, method, env, opts, timeoutMs, requestId, signal });

  if (dedupeKey !== '') {
    REQUEST_INFLIGHT.set(dedupeKey, task);
    const cleanup = () => {
      if (REQUEST_INFLIGHT.get(dedupeKey) === task) REQUEST_INFLIGHT.delete(dedupeKey);
    };
    task.then(cleanup, cleanup);
    if (requestId !== '' && !(opts.body?.async === true && routePath.startsWith('/bridge/peer/'))) {
      task.then(
        (value) => {
          if (value?.ok === false) return;
          REQUEST_COMPLETED.set(dedupeKey, { at: Date.now(), value });
          while (REQUEST_COMPLETED.size > RECONNECT_DEDUPE_MAX) {
            const oldest = REQUEST_COMPLETED.keys().next().value;
            if (oldest === undefined) break;
            REQUEST_COMPLETED.delete(oldest);
          }
        },
        () => {},
      );
    }
  }

  return task;
}
