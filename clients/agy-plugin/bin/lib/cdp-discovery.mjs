/**
 * cdp-discovery.mjs -- P1 Wave 0 / Chunk P1-A (dual repo, zero dependencies).
 *
 * 零配置定位 Antigravity 的 CDP 调试端点并做安全校验：
 * - 跨平台 DevToolsActivePort：%APPDATA%\Antigravity、macOS Application
 *   Support、${XDG_CONFIG_HOME:-~/.config}/Antigravity；可用
 *   DSH_BRIDGE_CDP_PORT 覆盖（仅 1..65535，非法值直接拒绝）。
 * - 仅允许 127.0.0.1/localhost；拒绝 HTTP 3xx；核对 DevToolsActivePort
 *   第二行 WS 路径与 /json/version 返回的浏览器 WS 路径。
 * - /json/list 只接受唯一 page 目标；多 page 返回 targetStatus=ambiguous
 *   与脱敏候选摘要，绝不盲连第一个。
 * - 200ms 探测超时、默认 2 次有限重试、2s 短 TTL 缓存（force 绕过）。
 *
 * 内部结果可能包含目标 webSocketDebuggerUrl，调用方不得直接展示；
 * 对外展示统一使用 toPublicCdpDiagnostics()。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PORT_ENV = 'DSH_BRIDGE_CDP_PORT';
const DEFAULT_HOST = '127.0.0.1';
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost']);
const CONNECT_HOST = '127.0.0.1';
const PROBE_TIMEOUT_MS = 200;
const MAX_ATTEMPTS = 2;
const MAX_ATTEMPTS_LIMIT = 5;
const RETRY_DELAY_MS = 40;
const CACHE_TTL_MS = 2000;
const CACHE_TTL_LIMIT_MS = 60_000;
const CACHE_MAX_ENTRIES = 32;
const MAX_PORT_FILE_BYTES = 4096;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_WS_PATH_LENGTH = 2048;
const VERSION_PATH = '/json/version';
const LIST_PATH = '/json/list';
const PUBLIC_STATUSES = new Set([
  'resolved',
  'ambiguous',
  'invalid-host',
  'invalid-env-port',
  'port-file-missing',
  'port-file-unreadable',
  'port-file-invalid',
  'redirect',
  'http-error',
  'timeout',
  'network-error',
  'invalid-response',
  'response-too-large',
  'missing-version-ws-url',
  'unsafe-version-ws-url',
  'version-ws-port-mismatch',
  'ws-path-mismatch',
  'no-page-target',
  'target-missing-ws-url',
  'unsafe-target-ws-url',
  'target-ws-port-mismatch',
  'unavailable',
]);
const PUBLIC_WARNINGS = new Set([
  'port-file-port-mismatch',
  'port-file-missing',
  'port-file-invalid',
  'port-file-unreadable',
  'ws-path-unverified',
]);
const PUBLIC_TARGET_TYPES = new Set([
  'page',
  'background_page',
  'service_worker',
  'shared_worker',
  'worker',
  'iframe',
  'webview',
  'browser',
  'other',
]);

const cacheStore = new Map();

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePlatform(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'win32' || raw === 'windows' || raw === 'win') return 'win32';
  if (raw === 'darwin' || raw === 'macos' || raw === 'mac' || raw === 'osx') return 'darwin';
  return 'linux';
}

function readBoundedInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(Math.max(Math.trunc(numeric), min), max);
}

function readEnvPort(env) {
  const raw = env ? env[PORT_ENV] : undefined;
  if (raw === undefined || raw === null) return { state: 'unset', port: null };
  const text = String(raw).trim();
  if (!text) return { state: 'unset', port: null };
  if (!/^[0-9]{1,5}$/.test(text)) return { state: 'invalid', port: null };
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { state: 'invalid', port: null };
  return { state: 'valid', port };
}

function parsePortText(text) {
  if (typeof text !== 'string' || !/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function isValidWsPath(value) {
  return typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= MAX_WS_PATH_LENGTH &&
    !/\s/.test(value);
}

function normalizeWsPath(value) {
  const raw = String(value ?? '');
  if (raw.length <= 1) return raw;
  return raw.replace(/\/+$/, '') || '/';
}

function sanitizeToken(value, fallback = null, maxLength = 80) {
  if (typeof value !== 'string') return fallback;
  const token = value.trim();
  if (!token || token.length > maxLength || !/^[A-Za-z0-9_.:-]+$/.test(token)) return fallback;
  return token;
}

function safePublicToken(value, fallback = null, maxLength = 80) {
  const token = sanitizeToken(value, fallback, maxLength);
  if (typeof token === 'string' && /websocketdebuggerurl/i.test(token)) return fallback;
  return token;
}

function sanitizeUrlScheme(value) {
  if (typeof value !== 'string') return null;
  const match = /^([a-z][a-z0-9+.-]{0,19}):/i.exec(value.trim());
  return match ? match[1].toLowerCase() : null;
}

function schemeOfUrl(value) {
  return sanitizeUrlScheme(value);
}

function idPrefixOf(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || /^wss?:\/\//i.test(raw)) return null;
  const prefix = raw.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 8);
  return prefix || null;
}

function clipText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\r\n\t]+/g, ' ').trim();
  return text ? text.slice(0, maxLength) : null;
}

function sanitizePublicText(value, product = false) {
  if (typeof value !== 'string') return null;
  const version = product
    ? /^[A-Za-z][A-Za-z0-9._-]{0,47}\/\d{1,8}(?:\.\d{1,8}){0,5}(?=\s|$)/
    : /^\d{1,8}(?:\.\d{1,8}){0,4}(?=\s|$)/;
  return value.trim().match(version)?.[0] ?? null;
}

function sanitizeIsoTimestamp(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function delay(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function readPortFile(filePath) {
  let stats;
  try {
    stats = await fs.promises.stat(filePath);
  } catch (error) {
    const code = error && error.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, reason: 'port-file-missing', detail: sanitizeToken(code, 'ENOENT') };
    }
    return { ok: false, reason: 'port-file-unreadable', detail: sanitizeToken(code, 'read-error') };
  }
  if (!stats.isFile()) {
    return { ok: false, reason: 'port-file-invalid', detail: 'not-a-file' };
  }
  if (stats.size > MAX_PORT_FILE_BYTES) {
    return { ok: false, reason: 'port-file-invalid', detail: 'too-large' };
  }
  let raw;
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    const code = error && error.code;
    return { ok: false, reason: 'port-file-unreadable', detail: sanitizeToken(code, 'read-error') };
  }
  if (raw.length > MAX_PORT_FILE_BYTES) {
    return { ok: false, reason: 'port-file-invalid', detail: 'too-large' };
  }
  const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length < 2) {
    return { ok: false, reason: 'port-file-invalid', detail: 'missing-ws-path' };
  }
  const port = parsePortText(lines[0].trim());
  if (port === null) {
    return { ok: false, reason: 'port-file-invalid', detail: 'invalid-port' };
  }
  const wsPath = lines[1].trim();
  if (!isValidWsPath(wsPath)) {
    return { ok: false, reason: 'port-file-invalid', detail: 'invalid-ws-path' };
  }
  return { ok: true, port, wsPath };
}

function inspectWebSocketUrl(raw, expectedPort) {
  if (typeof raw !== 'string' || !raw) return { ok: false, code: 'missing' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, code: 'malformed' };
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'ws:' && protocol !== 'wss:') return { ok: false, code: 'scheme' };
  if (url.username || url.password) return { ok: false, code: 'credentials' };
  const hostname = url.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(hostname)) return { ok: false, code: 'host' };
  const port = url.port ? Number(url.port) : (protocol === 'wss:' ? 443 : 80);
  if (!Number.isInteger(port) || port !== expectedPort) return { ok: false, code: 'port' };
  if (!url.pathname || !url.pathname.startsWith('/')) return { ok: false, code: 'path' };
  return { ok: true, url, hostname, port, pathname: url.pathname };
}

function requestJson({ host, port, pathname, timeoutMs, maxBytes = MAX_JSON_BYTES }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let request = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(value);
    };

    try {
      request = http.request({
        host,
        port,
        path: pathname,
        method: 'GET',
        agent: false,
        headers: { accept: 'application/json', connection: 'close' },
      }, (response) => {
        const status = typeof response.statusCode === 'number' ? response.statusCode : 0;
        if (status >= 300 && status < 400) {
          response.resume();
          finish({ ok: false, kind: 'redirect', httpStatus: status });
          request.destroy();
          return;
        }
        if (status !== 200) {
          response.resume();
          finish({ ok: false, kind: 'http-status', httpStatus: status });
          request.destroy();
          return;
        }
        const chunks = [];
        let bytes = 0;
        let tooLarge = false;
        response.on('data', (chunk) => {
          if (settled || tooLarge) return;
          bytes += chunk.length;
          if (bytes > maxBytes) {
            tooLarge = true;
            finish({ ok: false, kind: 'too-large' });
            response.destroy();
            request.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled || tooLarge) return;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish({ ok: true, json: parsed });
          } catch {
            finish({ ok: false, kind: 'invalid-json' });
          }
        });
        response.on('error', (error) => finish({
          ok: false,
          kind: 'network',
          code: error && error.code,
        }));
      });
    } catch (error) {
      finish({ ok: false, kind: 'network', code: error && error.code });
      return;
    }

    timer = setTimeout(() => {
      finish({ ok: false, kind: 'timeout' });
      request.destroy();
    }, Math.max(1, timeoutMs));

    request.on('error', (error) => finish({
      ok: false,
      kind: 'network',
      code: error && error.code,
    }));
    request.end();
  });
}

function isRetryable(failure) {
  if (!isRecord(failure)) return false;
  if (failure.kind === 'timeout' || failure.kind === 'network') return true;
  return failure.kind === 'http-status' &&
    Number.isInteger(failure.httpStatus) &&
    failure.httpStatus >= 500;
}

function describeRequestFailure(failure) {
  if (!isRecord(failure)) {
    return { status: 'unavailable', detail: 'no-probe-result', httpStatus: null };
  }
  const httpStatus = Number.isInteger(failure.httpStatus) ? failure.httpStatus : null;
  switch (failure.kind) {
    case 'redirect':
      return { status: 'redirect', detail: `HTTP_${httpStatus === null ? '3XX' : httpStatus}`, httpStatus };
    case 'http-status':
      return { status: 'http-error', detail: `HTTP_${httpStatus === null ? '000' : httpStatus}`, httpStatus };
    case 'timeout':
      return { status: 'timeout', detail: 'probe-timeout', httpStatus: null };
    case 'network':
      return { status: 'network-error', detail: sanitizeToken(failure.code, 'network-error'), httpStatus: null };
    case 'invalid-json':
      return { status: 'invalid-response', detail: 'invalid-json', httpStatus: null };
    case 'too-large':
      return { status: 'response-too-large', detail: 'response-too-large', httpStatus: null };
    default:
      return { status: 'invalid-response', detail: 'unknown-probe-failure', httpStatus };
  }
}

function resolvePortFilePlan(platform, env, getHome, options) {
  const portFileOption = typeof options.portFile === 'string' ? options.portFile.trim() : '';
  if (portFileOption) {
    return { filePath: path.resolve(portFileOption), origin: 'port-file-option' };
  }
  const userDataDir = typeof options.userDataDir === 'string' ? options.userDataDir.trim() : '';
  if (userDataDir) {
    return {
      filePath: path.join(path.resolve(userDataDir), 'DevToolsActivePort'),
      origin: 'user-data-dir-option',
    };
  }
  let baseDir;
  if (platform === 'win32') {
    const appData = env && typeof env.APPDATA === 'string' ? env.APPDATA.trim() : '';
    baseDir = appData || path.join(getHome(), 'AppData', 'Roaming');
  } else if (platform === 'darwin') {
    baseDir = path.join(getHome(), 'Library', 'Application Support');
  } else {
    const xdg = env && typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
    baseDir = xdg || path.join(getHome(), '.config');
  }
  return {
    filePath: path.join(baseDir, 'Antigravity', 'DevToolsActivePort'),
    origin: 'platform-default',
  };
}

function makeResult(platform, host) {
  return {
    ok: false,
    status: 'unavailable',
    targetStatus: 'none',
    source: null,
    platform,
    host,
    port: null,
    portFile: null,
    target: null,
    candidates: [],
    browser: null,
    protocolVersion: null,
    wsPathVerified: false,
    envPortInvalid: false,
    envPortState: 'unset',
    warnings: [],
    attempts: 0,
    cached: false,
    cacheAgeMs: 0,
    httpStatus: null,
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

function summarizeTarget(target, index, selected) {
  return {
    index,
    type: typeof target.type === 'string' ? target.type : 'unknown',
    idPrefix: idPrefixOf(target.id),
    urlScheme: schemeOfUrl(target.url),
    selected: selected === true,
  };
}

function collectPageTargets(list) {
  const pages = [];
  const seenIds = new Set();
  for (const target of list) {
    if (!isRecord(target) || target.type !== 'page') continue;
    const id = typeof target.id === 'string' && target.id ? target.id : '';
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    pages.push(target);
  }
  return pages;
}

function pruneCache(now) {
  for (const [key, entry] of cacheStore) {
    if (entry.expiresAt <= now) cacheStore.delete(key);
  }
  while (cacheStore.size > CACHE_MAX_ENTRIES) {
    const oldestKey = cacheStore.keys().next().value;
    if (oldestKey === undefined) break;
    cacheStore.delete(oldestKey);
  }
}

function readCache(key) {
  const entry = cacheStore.get(key);
  if (!entry) return null;
  const now = Date.now();
  if (entry.expiresAt <= now) {
    cacheStore.delete(key);
    return null;
  }
  const value = structuredClone(entry.value);
  value.cached = true;
  value.cacheAgeMs = Math.max(0, now - entry.storedAt);
  return value;
}

function writeCache(key, value, ttlMs) {
  const now = Date.now();
  const copy = structuredClone(value);
  copy.cached = false;
  copy.cacheAgeMs = 0;
  cacheStore.set(key, { value: copy, storedAt: now, expiresAt: now + ttlMs });
  pruneCache(now);
}

function finalizeResult(result, cacheKey, cacheTtlMs) {
  // An open port or a single page alone is insufficient to identify this app.
  result.discovered = result.candidates.length > 0;
  result.verified = result.wsPathVerified && result.discovered;
  result.matched = result.ok && result.verified && result.targetStatus === 'unique'
    && Boolean(result.target?.id)
    && new URL(result.target.webSocketDebuggerUrl).pathname === '/devtools/page/' + result.target.id;
  result.cached = false;
  result.cacheAgeMs = 0;
  result.checkedAt = new Date().toISOString();
  if (cacheTtlMs > 0) writeCache(cacheKey, result, cacheTtlMs);
  return result;
}

function sanitizePublicCandidate(candidate, index) {
  if (!isRecord(candidate)) {
    return { index, type: 'unknown', idPrefix: null, urlScheme: null, selected: false };
  }
  const rawId = typeof candidate.id === 'string'
    ? candidate.id
    : (typeof candidate.idPrefix === 'string' ? candidate.idPrefix : '');
  let idPrefix = null;
  if (rawId && !/^wss?:\/\//i.test(rawId)) {
    const token = safePublicToken(rawId.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 8), null, 8);
    idPrefix = token || null;
  }
  const scheme = candidate.urlScheme !== undefined
    ? sanitizeUrlScheme(candidate.urlScheme)
    : sanitizeUrlScheme(candidate.url);
  return {
    index,
    type: PUBLIC_TARGET_TYPES.has(candidate.type) ? candidate.type : 'unknown',
    idPrefix,
    urlScheme: scheme === 'ws' || scheme === 'wss' ? null : scheme,
    selected: candidate.selected === true,
  };
}

/**
 * 发现并验证 Antigravity 的 CDP 目标。
 *
 * @param {object} [options]
 * @param {boolean} [options.force] 绕过短 TTL 缓存重新探测。
 * @param {string} [options.platform] 'win32' | 'darwin' | 'linux'（默认 process.platform）。
 * @param {object} [options.env] 用于查找端口文件的注入环境（默认 process.env）。
 * @param {string} [options.homedir] 虚拟 home（默认 os.homedir()）。
 * @param {string} [options.portFile] 直接指定 DevToolsActivePort 文件路径。
 * @param {string} [options.userDataDir] 直接指定包含 DevToolsActivePort 的目录。
 * @param {string} [options.host] 仅允许 '127.0.0.1' / 'localhost'。
 * @param {number} [options.timeoutMs] 单次请求超时，默认 200ms。
 * @param {number} [options.attempts] 1..5，默认 2。
 * @param {number} [options.retryDelayMs] 重试间隔，默认 40ms。
 * @param {number} [options.cacheTtlMs] 0 禁用缓存；默认 2000ms。
 * @returns {Promise<object>}
 */
export async function discoverCdpTarget(options = {}) {
  const opts = isRecord(options) ? options : {};
  const platform = normalizePlatform(opts.platform ?? process.platform);
  const timeoutMs = readBoundedInt(opts.timeoutMs, PROBE_TIMEOUT_MS, 1, 10_000);
  const maxAttempts = readBoundedInt(opts.attempts, MAX_ATTEMPTS, 1, MAX_ATTEMPTS_LIMIT);
  const retryDelayMs = readBoundedInt(opts.retryDelayMs, RETRY_DELAY_MS, 0, 1000);
  const cacheTtlMs = readBoundedInt(opts.cacheTtlMs, CACHE_TTL_MS, 0, CACHE_TTL_LIMIT_MS);
  const force = opts.force === true;

  const rawHost = opts.host === undefined ? DEFAULT_HOST : opts.host;
  const requestedHost = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : '';
  if (!ALLOWED_HOSTS.has(requestedHost)) {
    const result = makeResult(platform, requestedHost || null);
    result.status = 'invalid-host';
    result.error = { code: 'invalid-host', detail: 'loopback-only' };
    return result;
  }

  const env = isRecord(opts.env) ? opts.env : process.env;
  const envInfo = readEnvPort(env);
  if (envInfo.state === 'invalid') {
    const result = makeResult(platform, requestedHost);
    result.envPortState = 'invalid';
    result.envPortInvalid = true;
    result.status = 'invalid-env-port';
    result.error = { code: 'invalid-env-port', detail: 'expected-port-1-65535' };
    return result;
  }

  let cachedHome = null;
  const getHome = () => {
    if (cachedHome === null) {
      const fromOption = typeof opts.homedir === 'string' ? opts.homedir.trim() : '';
      cachedHome = fromOption || os.homedir();
    }
    return cachedHome;
  };

  const plan = resolvePortFilePlan(platform, env, getHome, opts);
  const cacheKey = JSON.stringify([
    'p1-cdp-discovery-v1',
    platform,
    requestedHost,
    plan.filePath,
    plan.origin,
    envInfo.state,
    envInfo.port ?? null,
  ]);

  if (!force && cacheTtlMs > 0) {
    const cachedResult = readCache(cacheKey);
    if (cachedResult) return cachedResult;
  }

  const result = makeResult(platform, requestedHost);
  result.envPortState = envInfo.state;
  result.portFile = plan.filePath;
  const warnings = [];

  let source;
  let port;
  let expectedWsPath = null;
  let requireWsPath = false;

  if (envInfo.state === 'valid') {
    source = 'env';
    port = envInfo.port;
    const fileProbe = await readPortFile(plan.filePath);
    if (fileProbe.ok && fileProbe.port === port) {
      expectedWsPath = fileProbe.wsPath;
      requireWsPath = true;
    } else if (fileProbe.ok) {
      warnings.push('port-file-port-mismatch');
    } else if (fileProbe.reason !== 'port-file-missing') {
      warnings.push(fileProbe.reason);
    }
    if (!requireWsPath) warnings.push('ws-path-unverified');
  } else {
    source = 'devtools-active-port';
    const fileProbe = await readPortFile(plan.filePath);
    if (!fileProbe.ok) {
      result.source = source;
      result.status = fileProbe.reason;
      result.error = { code: fileProbe.reason, detail: fileProbe.detail };
      result.warnings = warnings;
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }
    port = fileProbe.port;
    expectedWsPath = fileProbe.wsPath;
    requireWsPath = true;
  }

  result.source = source;
  result.port = port;
  result.warnings = warnings;

  let attempt = 0;
  let lastFailure = null;

  for (let index = 1; index <= maxAttempts; index += 1) {
    attempt = index;
    result.attempts = attempt;
    result.wsPathVerified = false;

    const versionResponse = await requestJson({
      host: CONNECT_HOST,
      port,
      pathname: VERSION_PATH,
      timeoutMs,
    });
    if (!versionResponse.ok) {
      lastFailure = versionResponse;
      if (!isRetryable(versionResponse) || attempt >= maxAttempts) break;
      await delay(retryDelayMs);
      continue;
    }

    const version = versionResponse.json;
    if (!isRecord(version)) {
      result.status = 'invalid-response';
      result.error = { code: 'invalid-response', detail: 'version-not-object' };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }
    if (typeof version.webSocketDebuggerUrl !== 'string' || version.webSocketDebuggerUrl.length === 0) {
      result.status = 'missing-version-ws-url';
      result.error = { code: 'missing-version-ws-url', detail: 'version-ws-missing' };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }

    const versionWs = inspectWebSocketUrl(version.webSocketDebuggerUrl, port);
    if (!versionWs.ok) {
      const status = versionWs.code === 'port'
        ? 'version-ws-port-mismatch'
        : 'unsafe-version-ws-url';
      result.status = status;
      result.error = { code: status, detail: versionWs.code };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }
    if (requireWsPath) {
      if (normalizeWsPath(versionWs.pathname) !== normalizeWsPath(expectedWsPath)) {
        result.status = 'ws-path-mismatch';
        result.error = { code: 'ws-path-mismatch', detail: 'devtools-port-ws-path' };
        return finalizeResult(result, cacheKey, cacheTtlMs);
      }
      result.wsPathVerified = true;
    }

    result.browser = clipText(version.Browser, 120);
    result.protocolVersion = clipText(version['Protocol-Version'], 40);

    const listResponse = await requestJson({
      host: CONNECT_HOST,
      port,
      pathname: LIST_PATH,
      timeoutMs,
    });
    if (!listResponse.ok) {
      lastFailure = listResponse;
      if (!isRetryable(listResponse) || attempt >= maxAttempts) break;
      await delay(retryDelayMs);
      continue;
    }

    if (!Array.isArray(listResponse.json)) {
      result.status = 'invalid-response';
      result.error = { code: 'invalid-response', detail: 'list-not-array' };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }

    const targets = collectPageTargets(listResponse.json);
    // The desktop shell opens data: utility pages alongside its loopback editor.
    // Never choose between different editors or drop a non-utility candidate.
    const editors = targets.filter(p => !/^data:text\/html[;,]/i.test(p.url || ''));
    const pages = result.wsPathVerified && editors.length === 1 &&
      /^http:\/\/127\.0\.0\.1:\d+\/(?:c\/[a-f0-9-]+\/?)?(?:[?#].*)?$/i.test(editors[0].url) &&
      /Antigravity/i.test(editors[0].title || '') ? editors : targets;
    if (pages.length === 0) {
      result.status = 'no-page-target';
      result.targetStatus = 'none';
      result.error = { code: 'no-page-target', detail: 'no-page-targets' };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }
    if (pages.length > 1) {
      result.candidates = pages.map((page, pageIndex) => summarizeTarget(page, pageIndex, false));
      result.status = 'ambiguous';
      result.targetStatus = 'ambiguous';
      result.error = { code: 'ambiguous', detail: `page-targets:${pages.length}` };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }

    const page = pages[0];
    result.candidates = [summarizeTarget(page, 0, true)];
    const pageWs = inspectWebSocketUrl(page.webSocketDebuggerUrl, port);
    if (!pageWs.ok) {
      const status = pageWs.code === 'missing'
        ? 'target-missing-ws-url'
        : (pageWs.code === 'port' ? 'target-ws-port-mismatch' : 'unsafe-target-ws-url');
      result.status = status;
      result.targetStatus = 'invalid';
      result.error = { code: status, detail: pageWs.code };
      return finalizeResult(result, cacheKey, cacheTtlMs);
    }

    result.ok = true;
    result.status = 'resolved';
    result.targetStatus = 'unique';
    result.target = {
      id: typeof page.id === 'string' && page.id ? page.id : null,
      type: 'page',
      webSocketDebuggerUrl: page.webSocketDebuggerUrl,
    };
    result.error = null;
    return finalizeResult(result, cacheKey, cacheTtlMs);
  }

  const failure = describeRequestFailure(lastFailure);
  result.ok = false;
  result.status = failure.status;
  result.targetStatus = 'none';
  result.error = { code: failure.status, detail: failure.detail };
  if (failure.httpStatus !== null) result.httpStatus = failure.httpStatus;
  result.attempts = attempt;
  return finalizeResult(result, cacheKey, cacheTtlMs);
}

/**
 * 将发现结果转为可安全日志/展示的脱敏诊断对象。
 * 仅白名单字段，绝不包含 ws:// / wss://、webSocketDebuggerUrl、目标
 * title/url 或其它页面内容。
 *
 * @param {object|null|undefined} result
 * @returns {object}
 */
export function toPublicCdpDiagnostics(result) {
  try {
    const input = isRecord(result) ? result : {};
    const platform = input.platform === 'win32' || input.platform === 'darwin' || input.platform === 'linux'
      ? input.platform
      : null;
    const source = input.source === 'env' || input.source === 'devtools-active-port'
      ? input.source
      : null;
    const host = typeof input.host === 'string' && ALLOWED_HOSTS.has(input.host.toLowerCase())
      ? input.host.toLowerCase()
      : null;
    const ok = input.ok === true;
    const status = PUBLIC_STATUSES.has(input.status) ? input.status : 'unavailable';
    const error = !ok && isRecord(input.error) ? { code: status } : null;
    const candidates = Array.isArray(input.candidates)
      ? Array.from(input.candidates.slice(0, 32), (candidate, index) => sanitizePublicCandidate(candidate, index))
      : [];
    const warnings = Array.isArray(input.warnings)
      ? input.warnings
        .slice(0, 16)
        .filter((warning) => PUBLIC_WARNINGS.has(warning))
      : [];
    return {
      ok,
      status,
      targetStatus: ['unique', 'ambiguous', 'none', 'invalid'].includes(input.targetStatus)
        ? input.targetStatus
        : 'none',
      source,
      platform,
      host,
      port: Number.isInteger(input.port) && input.port >= 1 && input.port <= 65535
        ? input.port
        : null,
      browser: sanitizePublicText(input.browser, true),
      protocolVersion: sanitizePublicText(input.protocolVersion),
      discovered: input.discovered === true,
      verified: input.verified === true && input.wsPathVerified === true,
      matched: ok && input.matched === true && input.targetStatus === 'unique'
        && input.verified === true && input.wsPathVerified === true,
      wsPathVerified: input.wsPathVerified === true,
      envPortInvalid: input.envPortInvalid === true,
      candidates,
      warnings,
      attempts: Number.isInteger(input.attempts) && input.attempts >= 0 && input.attempts <= 1000
        ? input.attempts
        : 0,
      cached: input.cached === true,
      cacheAgeMs: Number.isInteger(input.cacheAgeMs) && input.cacheAgeMs >= 0
        ? input.cacheAgeMs
        : 0,
      httpStatus: Number.isInteger(input.httpStatus) && input.httpStatus >= 100 && input.httpStatus <= 599
        ? input.httpStatus
        : null,
      checkedAt: sanitizeIsoTimestamp(input.checkedAt),
      error,
      redacted: true,
    };
  } catch {
    return {
      ok: false,
      status: 'unavailable',
      targetStatus: 'none',
      source: null,
      platform: null,
      host: null,
      port: null,
      browser: null,
      protocolVersion: null,
      wsPathVerified: false,
      envPortInvalid: false,
      candidates: [],
      warnings: [],
      attempts: 0,
      cached: false,
      cacheAgeMs: 0,
      httpStatus: null,
      checkedAt: null,
      error: null,
      redacted: true,
    };
  }
}

/**
 * 返回 CDP 启动与关闭说明。纯函数，不写文件、不改快捷方式/系统设置。
 *
 * @param {string} [platform]
 * @returns {object}
 */
export function getCdpLaunchGuide(platform = process.platform) {
  const normalized = normalizePlatform(platform);
  let portFile;
  if (normalized === 'win32') {
    portFile = '%APPDATA%\\Antigravity\\DevToolsActivePort';
  } else if (normalized === 'darwin') {
    portFile = '~/Library/Application Support/Antigravity/DevToolsActivePort';
  } else {
    portFile = '${XDG_CONFIG_HOME:-~/.config}/Antigravity/DevToolsActivePort';
  }

  const flags = ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'];
  const launchArgs = flags.join(' ');
  const risks = [
    '开启 CDP 后，本机任何能访问该回环端口的进程都可完全控制 Antigravity/Electron 渲染进程。',
    '只允许回环端点：不要传入 --remote-debugging-address=0.0.0.0，也不要做端口转发或隧道；本模块拒绝非 127.0.0.1/localhost 端点和任何 HTTP 3xx 重定向。',
    '--remote-debugging-port=0 只是让系统分配随机端口，不等于安全隔离；共享机器或不受信任的本机账户不要开启。',
    'DSH_BRIDGE_CDP_PORT 仅接受 1..65535。多开无法唯一确认 page 目标时，本模块返回 targetStatus: "ambiguous" 与脱敏候选摘要，不会盲连第一个目标。',
  ];
  const shutdown = [
    '完全退出 Antigravity（含托盘/后台进程），移除启动时追加的调试参数后重新启动。',
    '关闭调试应移除 --remote-debugging-port（以及仅供调试的 --remote-debugging-address）并重启，而非只删除 DevToolsActivePort 文件。',
    '如果设置过 DSH_BRIDGE_CDP_PORT，请在启动环境或终端会话中取消它，并确认没有残留实例仍在监听。',
  ];
  const notes = [
    `端口文件位置：${portFile}`,
    '本模块只读端口文件与回环 HTTP 端点，不修改快捷方式、开始菜单项、登录项、启动脚本或系统设置。',
    '需要更改启动参数时请由用户手动操作；本指引不会自动写入任何启动项。',
  ];
  const text = [
    `Antigravity CDP 自动发现启动指引（${normalized}）`,
    `手动启动时追加：${launchArgs}`,
    `端口文件：${portFile}`,
    '',
    '风险：',
    ...risks.map((item) => `- ${item}`),
    '',
    '关闭：',
    ...shutdown.map((item) => `- ${item}`),
    '',
    '说明：',
    ...notes.map((item) => `- ${item}`),
  ].join('\n');

  return {
    platform: normalized,
    product: 'Antigravity',
    flags,
    launchArgs,
    portFile,
    environment: { port: PORT_ENV, portRange: [1, 65535] },
    risks,
    shutdown,
    notes,
    text,
    modifiesShortcut: false,
    modifiesSystemSettings: false,
    automaticChanges: false,
  };
}
