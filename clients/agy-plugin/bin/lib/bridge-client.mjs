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

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 与 bridge-server.mjs 的 DISCOVERY_FILENAMES.agy 保持一致。 */
export const CLIENT_DISCOVERY_FILENAME = 'dsh-agy-client.json';

/** 三域，按权限从低到高排列（仅用于展示与校验，服务端才是权威）。 */
export const SCOPES = Object.freeze(['read', 'consult', 'exec']);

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

/**
 * 读取并校验发现文件。
 *
 * 每次调用都重新读盘（不做缓存）：桥重启会换 bootId 与六把新密钥，
 * 缓存住旧密钥只会得到一串 401。读盘成本是一次几 KB 的本地 stat+read。
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{
 *   ok: true, file: string, host: string, port: number, url: string,
 *   clientId: string, requireServerTicket: boolean,
 *   secrets: {read: string, consult: string, exec: string},
 *   raw: Record<string, unknown>,
 * } | { ok: false, code: string, file: string, error: string }}
 */
export function readClientDiscovery(env = process.env) {
  const file = resolveDiscoveryFile(env);

  let raw;
  try {
    raw = readFileSync(file, 'utf8');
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

  const host = className(data.host) || '127.0.0.1';
  const url = `http://${host}:${port}`;

  return {
    ok: true,
    file,
    host,
    port,
    url,
    clientId: className(data.clientId) || 'agy',
    requireServerTicket: data.requireServerTicket === true,
    secrets,
    // 只把非密钥字段以只读视图暴露出去，避免密钥被顺手打进日志或工具返回。
    raw: Object.fromEntries(
      DISCOVERY_FIELDS.filter((field) => field !== 'readSecret' && field !== 'consultSecret' && field !== 'execSecret')
        .filter((field) => data[field] !== undefined)
        .map((field) => [field, data[field]]),
    ),
  };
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
 * 失败时抛出带 `{ code, status, body }` 的错误：结构化 body 必须随错误一起保留，
 * 否则调用方只能看到一句 error 文本（dsh_exec 早期就是这样吞掉输出的）。
 *
 * @param {string} routePath 例如 `/bridge/context`
 * @param {{
 *   scope?: 'read' | 'consult' | 'exec',
 *   method?: string,
 *   body?: unknown,
 *   timeoutMs?: number,
 *   headers?: Record<string, string>,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {Promise<any>}
 */
/**
 * 使用 `node:http` 发起单次 JSON 请求，避免 Node 内置 `fetch`（undici）
 * 默认 300s `headersTimeout` 在长 `dsh_exec` / `codex_consult` / `dsh_wait`
 * 期间先于调用方 `timeoutMs` 断开并误报 `DSH_BRIDGE_OFFLINE`。
 */
function httpRequestOnce({ host, port, path, method, headers, bodyText, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    const reqHeaders = { ...headers, connection: 'close' };
    let bodyBuf = null;
    if (bodyText !== undefined) {
      bodyBuf = Buffer.from(bodyText, 'utf8');
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

    const req = http.request(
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
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const status = Number(res.statusCode) || 0;
          resolvePromise({
            ok: status >= 200 && status < 300,
            status,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rejectPromise(err);
        });
      },
    );

    req.setTimeout(0);

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const err = new Error(`request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'BRIDGE_TIMEOUT';
      req.destroy(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut && err && !err.code) {
        err.name = 'TimeoutError';
        err.code = 'BRIDGE_TIMEOUT';
      }
      rejectPromise(err);
    });

    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

export async function callBridge(routePath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const scope = typeof opts.scope === 'string' && opts.scope ? opts.scope : 'read';
  const method = String(opts.method || (opts.body === undefined ? 'GET' : 'POST')).toUpperCase();
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Math.max(1, Number(opts.timeoutMs)) : 15_000;

  const discovery = readClientDiscovery(opts.env || process.env);
  if (!discovery.ok) {
    const error = new Error(discovery.error);
    error.code = discovery.code;
    error.file = discovery.file;
    throw error;
  }

  const target = `http://${discovery.host}:${discovery.port}${routePath}`;
  const headers = {
    authorization: `Bearer ${secretForScope(discovery, scope)}`,
    accept: 'application/json',
    'x-bridge-client': discovery.clientId,
    ...(opts.headers && typeof opts.headers === 'object' ? opts.headers : {}),
  };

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
    });
  } catch (error) {
    const causeCode = error?.cause?.code;
    const isTimeout =
      error?.name === 'TimeoutError' ||
      error?.code === 'BRIDGE_TIMEOUT' ||
      causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      causeCode === 'UND_ERR_BODY_TIMEOUT';
    const wrapped = new Error(`DSH bridge request failed (${target}): ${error?.message || error}`);
    wrapped.code = isTimeout ? 'BRIDGE_TIMEOUT' : 'DSH_BRIDGE_OFFLINE';
    wrapped.route = routePath;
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
