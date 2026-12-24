/**
 * 外部独立 agy-fast 插件探测与内置 Vendor 版开关裁决。
 *
 * 规则：
 * - DSH_BRIDGE_BUILTIN_AGY_FAST=auto|on|off（默认 auto，兼容常见开关值）。
 * - on：强制使用内置版；off：强制关闭内置版。
 * - auto：优先通过本地 Language Server 的 GetAllPlugins 读取权威状态与版本；
 *   无 LS 环境 / 请求失败 / 超时（<=300ms）时回退读 plugin.json。
 * - 外部独立 agy-fast 只要处于 Enabled，内置版一律关闭让位；
 *   仅当外部版本 < 内置版本时给出升级/切换提示。
 *
 * 注意：本模块不把 dsh-agy-bridge / dsh-bridge 自身计作外部 agy-fast。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 内置 Vendor 版 agy-fast 版本（来源：外部 agy-fast 0.3.4 的 plugin.json）。 */
export const BUILTIN_AGY_FAST_VERSION = '0.3.4';

export const AGY_FAST_MODE_ENV = 'DSH_BRIDGE_BUILTIN_AGY_FAST';
export const AGY_FAST_GLOBAL_DIR_ENV = 'DSH_BRIDGE_AGY_FAST_GLOBAL_DIR';
export const AGY_FAST_WORKSPACE_DIR_ENV = 'DSH_BRIDGE_AGY_FAST_WORKSPACE_DIR';
export const AGY_FAST_HOME_DIR_ENV = 'DSH_BRIDGE_HOME_DIR';
export const AGY_FAST_WORKSPACE_ROOT_ENV = 'DSH_BRIDGE_WORKSPACE_DIR';

const LS_PLUGIN_SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/GetAllPlugins';
const AGY_FAST_PLUGIN_NAME = 'agy-fast';
const BRIDGE_PLUGIN_NAMES = new Set(['dsh-agy-bridge', 'dsh-bridge']);
const DEFAULT_LS_TIMEOUT_MS = 300;

/** 解析模式开关；无法识别时回退 auto（与默认值一致）。 */
export function parseAgyFastMode(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (raw === true || raw === 1) return 'on';
  if (raw === false || raw === 0) return 'off';
  switch (raw) {
    case 'on':
    case 'true':
    case '1':
    case 'yes':
    case 'y':
    case 'enable':
    case 'enabled':
    case 'force':
    case 'builtin':
      return 'on';
    case 'off':
    case 'false':
    case '0':
    case 'no':
    case 'n':
    case 'disable':
    case 'disabled':
    case 'never':
    case 'external':
      return 'off';
    case 'auto':
    case '':
    case undefined:
    case null:
      return 'auto';
    default:
      return 'auto';
  }
}

/** 解析语义化版本，返回可比较结构；不合法时返回 null。 */
export function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    parts: [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)],
    prerelease: match[4] || '',
  };
}

/** 比较版本：a < b 返回 -1，相等返回 0，a > b 返回 1；非法版本返回 null。 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

/** 生成单行升级/切换提示。 */
export function formatUpgradeHint({ externalVersion, builtinVersion = BUILTIN_AGY_FAST_VERSION }) {
  const external = externalVersion || 'unknown';
  return (
    `[dsh-agy-bridge] 外部 agy-fast v${external} 已启用，但低于内置版本 v${builtinVersion}；` +
    `建议在 Antigravity 中升级外部 agy-fast，或停用外部 agy-fast 以切换为内置版。`
  ).replace(/\s*[\r\n]+\s*/g, ' ');
}

/** AGY SessionStart hook 的 JSON 响应对象。 */
export function buildSessionStartNoticePayload(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: String(message) } }] };
}

function safeHomedir() {
  try {
    return homedir();
  } catch {
    return '';
  }
}

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LS_TIMEOUT_MS;
  return Math.min(DEFAULT_LS_TIMEOUT_MS, Math.max(1, n));
}

function normalizePathForCompare(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function pathBaseName(value) {
  const normalized = normalizePathForCompare(value);
  if (!normalized) return '';
  const parts = normalized.split('/');
  return parts[parts.length - 1] || '';
}

function isBridgePath(pluginPath) {
  const normalized = normalizePathForCompare(pluginPath);
  if (!normalized) return false;
  if (/(^|\/)(dsh-agy-bridge|dsh-bridge)(\/|$)/.test(normalized)) return true;
  if (/\/vendor\/agy-fast(\/|$)/.test(normalized)) return true;
  return false;
}

/** 判断一条插件记录是否是外部独立 agy-fast（排除桥自身与内置 vendor 路径）。 */
export function isExternalAgyFastPlugin(plugin) {
  if (!plugin || typeof plugin !== 'object') return false;
  const name = String(plugin.name || '').trim().toLowerCase();
  const dir = pathBaseName(plugin.path);
  if (BRIDGE_PLUGIN_NAMES.has(name) || BRIDGE_PLUGIN_NAMES.has(dir)) return false;
  if (isBridgePath(plugin.path)) return false;
  return name === AGY_FAST_PLUGIN_NAME || dir === AGY_FAST_PLUGIN_NAME;
}

function isPluginDisabled(plugin) {
  if (!plugin || typeof plugin !== 'object') return true;
  return plugin.disabled === true || plugin.disabled === 'true';
}

function readPluginJson(pluginDir) {
  if (!pluginDir) return null;
  try {
    const text = readFileSync(join(pluginDir, 'plugin.json'), 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function versionFromPluginEntry(plugin) {
  if (plugin && typeof plugin === 'object') {
    if (typeof plugin.version === 'string' && plugin.version.trim()) return plugin.version.trim();
    if (plugin.manifest && typeof plugin.manifest.version === 'string' && plugin.manifest.version.trim()) {
      return plugin.manifest.version.trim();
    }
    if (typeof plugin.path === 'string' && plugin.path.trim()) {
      const manifest = readPluginJson(plugin.path);
      if (manifest && typeof manifest.version === 'string' && manifest.version.trim()) {
        return manifest.version.trim();
      }
    }
  }
  return null;
}

function selectExternalFromLsPlugins(plugins) {
  const matches = plugins.filter(isExternalAgyFastPlugin);
  if (matches.length === 0) {
    return { found: false, externalEnabled: false, version: null, path: null, scope: 'global' };
  }
  const enabled = matches.filter((plugin) => !isPluginDisabled(plugin));
  const chosen = enabled.length > 0 ? enabled[0] : matches[0];
  const scope = chosen.isGlobal === false ? 'workspace' : 'global';
  return {
    found: true,
    externalEnabled: enabled.length > 0,
    version: versionFromPluginEntry(chosen),
    path: typeof chosen.path === 'string' ? chosen.path : null,
    scope,
  };
}

function collectFilesystemCandidate(pluginDir, scope) {
  if (!pluginDir) return null;
  const manifest = readPluginJson(pluginDir);
  if (!manifest) return null;
  const disabled = manifest.disabled === true || manifest.disabled === 'true';
  return {
    found: true,
    externalEnabled: !disabled,
    version: typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : null,
    path: pluginDir,
    scope,
  };
}

function selectExternalFromFilesystem({ homeDir, workspaceRoot, options, env }) {
  const globalDir =
    options.globalPluginDir ||
    env[AGY_FAST_GLOBAL_DIR_ENV] ||
    join(homeDir || '', '.gemini', 'config', 'plugins', AGY_FAST_PLUGIN_NAME);
  const workspaceDir =
    options.workspacePluginDir ||
    env[AGY_FAST_WORKSPACE_DIR_ENV] ||
    join(workspaceRoot || '', '.agents', 'plugins', AGY_FAST_PLUGIN_NAME);
  const candidates = [
    collectFilesystemCandidate(globalDir, 'global'),
    collectFilesystemCandidate(workspaceDir, 'workspace'),
  ].filter(Boolean);
  const enabled = candidates.filter((candidate) => candidate.externalEnabled);
  if (enabled.length > 0) return enabled[0];
  if (candidates.length > 0) return candidates[0];
  return { found: false, externalEnabled: false, version: null, path: null, scope: 'filesystem' };
}

async function normalizeLsResponse(value) {
  if (value === null || value === undefined) throw new Error('empty GetAllPlugins response');
  if (typeof value === 'string') return value.trim() ? JSON.parse(value) : {};
  if (typeof value === 'object' && typeof value.then === 'function') {
    return normalizeLsResponse(await value);
  }
  if (typeof value === 'object' && typeof value.json === 'function') {
    if (value.ok === false) throw new Error(`GetAllPlugins HTTP ${value.status ?? 'error'}`);
    return normalizeLsResponse(await value.json());
  }
  if (typeof value === 'object' && typeof value.status === 'number') {
    if (value.status < 200 || value.status >= 300) throw new Error(`GetAllPlugins HTTP ${value.status}`);
  }
  if (typeof value === 'object' && value.ok === false) throw new Error('GetAllPlugins request failed');
  if (typeof value === 'object' && typeof value.text === 'string' && !Array.isArray(value.plugins)) {
    return value.text.trim() ? JSON.parse(value.text) : {};
  }
  if (typeof value === 'object' && typeof value.body === 'string' && !Array.isArray(value.plugins)) {
    return value.body.trim() ? JSON.parse(value.body) : {};
  }
  if (typeof value === 'object' && value.data && typeof value.data === 'object' && Array.isArray(value.data.plugins)) {
    return value.data;
  }
  return value;
}

async function callGetAllPlugins({ lsAddress, csrfToken, cwd, timeoutMs, fetchImpl, requester }) {
  const address = String(lsAddress || '').trim().replace(/\/+$/, '');
  const baseUrl = /^https?:\/\//i.test(address) ? address : `http://${address}`;
  const url = `${baseUrl}${LS_PLUGIN_SERVICE_PATH}`;
  let workspaceUris = [];
  try {
    workspaceUris = [pathToFileURL(resolve(cwd || process.cwd())).href];
  } catch {
    workspaceUris = [];
  }
  const body = { workspaceUris };
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-codeium-csrf-token': csrfToken,
    'x-antigravity-csrf-token': csrfToken,
  };

  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
      reject(new Error('GetAllPlugins timeout'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  const runRequest = async () => {
    if (typeof requester === 'function') {
      const request = {
        url,
        method: 'POST',
        headers,
        body,
        bodyText: JSON.stringify(body),
        timeoutMs,
        signal: controller.signal,
      };
      const response =
        requester.length >= 2
          ? await requester(url, {
              method: request.method,
              headers: request.headers,
              body: request.bodyText,
              signal: controller.signal,
              timeoutMs,
            })
          : await requester(request);
      return normalizeLsResponse(response);
    }
    const fetchFn = fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') throw new Error('fetch is unavailable');
    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response || typeof response !== 'object') throw new Error('empty GetAllPlugins response');
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (response.ok === false || (typeof response.status === 'number' && (response.status < 200 || response.status >= 300))) {
        throw new Error(`GetAllPlugins HTTP ${response.status ?? 'error'}`);
      }
      return normalizeLsResponse(text);
    }
    return normalizeLsResponse(response);
  };

  try {
    const result = await Promise.race([runRequest(), timeoutPromise]);
    return result && typeof result === 'object' ? result : {};
  } finally {
    clearTimeout(timer);
  }
}

function relationLabel(externalVersion, builtinVersion) {
  const cmp = compareVersions(externalVersion, builtinVersion);
  if (cmp === null) return null;
  if (cmp < 0) return 'older';
  if (cmp > 0) return 'newer';
  return 'same';
}

function buildAutoState({ mode, builtinVersion, external, source, lsFallback, lsError }) {
  const builtinEnabled = !external.externalEnabled;
  const isExternalEnabled = Boolean(external.externalEnabled);
  const relation = isExternalEnabled ? relationLabel(external.version, builtinVersion) : null;

  let reason;
  if (source === 'ls') {
    if (!external.found) reason = 'external-not-found';
    else if (!isExternalEnabled) reason = 'external-disabled';
    else reason = relation ? `external-enabled-${relation}` : 'external-enabled';
  } else if (!external.found) {
    reason = 'filesystem-fallback-no-external';
  } else if (!isExternalEnabled) {
    reason = `external-disabled-${external.scope || 'filesystem'}`;
  } else {
    reason = `external-enabled-${external.scope || 'filesystem'}`;
    if (relation) reason += `-${relation}`;
  }

  const upgradeHint =
    isExternalEnabled && relation === 'older'
      ? formatUpgradeHint({ externalVersion: external.version, builtinVersion })
      : null;

  const state = {
    mode,
    builtinVersion,
    builtinEnabled,
    enabled: builtinEnabled,
    externalEnabled: isExternalEnabled,
    externalVersion: external.version || null,
    externalPath: external.path || null,
    source,
    reason,
    versionRelation: relation,
    upgradeHint,
    notice: upgradeHint,
  };
  if (lsFallback) state.lsFallback = true;
  if (lsError) state.lsError = String(lsError && lsError.message ? lsError.message : lsError);
  return state;
}

/**
 * 探测外部 agy-fast 并裁决是否启用内置 Vendor 版。
 *
 * @param {object} [options]
 * @param {'auto'|'on'|'off'|string} [options.mode] 覆盖环境变量开关
 * @param {object} [options.env] 注入环境变量对象（默认 process.env）
 * @param {string} [options.lsAddress] 覆盖 ANTIGRAVITY_LS_ADDRESS
 * @param {string} [options.csrfToken] 覆盖 ANTIGRAVITY_CSRF_TOKEN
 * @param {string} [options.cwd] 工作区根目录（用于 workspaceUris 与 .agents 回退）
 * @param {string} [options.homeDir] 用户目录（用于 ~/.gemini 回退）
 * @param {string} [options.globalPluginDir] 覆盖全局 agy-fast 插件目录
 * @param {string} [options.workspacePluginDir] 覆盖工作区 agy-fast 插件目录
 * @param {number} [options.timeoutMs] LS 超时（上限 300ms）
 * @param {Function} [options.fetch] 注入 fetch 实现
 * @param {Function} [options.requester] 注入请求器（返回对象/字符串/Response 均可）
 */
export async function probeExternalAgyFast(options = {}) {
  const env = options.env || process.env;
  const mode = parseAgyFastMode(options.mode !== undefined ? options.mode : env[AGY_FAST_MODE_ENV]);
  const builtinVersion = BUILTIN_AGY_FAST_VERSION;
  const base = {
    mode,
    builtinVersion,
    builtinEnabled: mode !== 'off',
    enabled: mode !== 'off',
    externalEnabled: false,
    externalVersion: null,
    externalPath: null,
    source: 'mode',
    reason: mode === 'on' ? 'forced-on' : mode === 'off' ? 'forced-off' : 'auto',
    versionRelation: null,
    upgradeHint: null,
    notice: null,
  };

  if (mode === 'on') return base;
  if (mode === 'off') return { ...base, builtinEnabled: false, enabled: false };

  const cwd = options.cwd || env[AGY_FAST_WORKSPACE_ROOT_ENV] || process.cwd();
  const homeDir = options.homeDir || env[AGY_FAST_HOME_DIR_ENV] || safeHomedir();
  const lsAddress = options.lsAddress !== undefined ? options.lsAddress : env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = options.csrfToken !== undefined ? options.csrfToken : env.ANTIGRAVITY_CSRF_TOKEN;
  const timeoutMs = normalizeTimeout(options.timeoutMs);

  let lsError = null;
  if (lsAddress && csrfToken) {
    try {
      const response = await callGetAllPlugins({
        lsAddress,
        csrfToken,
        cwd,
        timeoutMs,
        fetchImpl: options.fetch,
        requester: options.requester,
      });
      const plugins = Array.isArray(response && response.plugins) ? response.plugins : [];
      const external = selectExternalFromLsPlugins(plugins);
      return buildAutoState({ mode, builtinVersion, external, source: 'ls' });
    } catch (error) {
      lsError = error;
    }
  }

  const external = selectExternalFromFilesystem({ homeDir, workspaceRoot: cwd, options, env });
  return buildAutoState({
    mode,
    builtinVersion,
    external,
    source: 'filesystem',
    lsFallback: Boolean(lsError),
    lsError,
  });
}
