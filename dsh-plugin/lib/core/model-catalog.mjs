/**
 * 外派模型目录（三端产品）— 按需动态探测 + 缓存管理（P1-C）。
 *
 * 核心原则：
 * - DSH 自己的模型由 DSH 决定；本模块不接管、不覆盖 DSH 默认模型；
 * - 仅管理主动外派的跨端请求，三端为 `dsh->agy` / `agy->codex` / `codex->agy`；
 *   另提供 `dual` 视图，只暴露 `dsh->agy`（与双端仓一致）；
 * - 默认选择 inherit（不传模型参数，跟随目标端当前配置）；auto 只由用户显式选择，
 *   不做默认自动跨端降级；
 * - 选项列表首两项固定为 inherit / auto，其后才是按需探测到的具体型号；
 * - 调用 `probeDispatchModelCatalog()` 本身就是“按需”信号（用户展开下拉或显式
 *   refresh:true）；模块 import 期间零探测；
 * - 只读适配器按需读取目标端元数据（驱动、CLI models 或本机缓存），不发起推理；
 * - 按 `target:endpointVersion` 缓存（默认 TTL 5 分钟）；适配器不可用、超时或报错时
 *   返回 degraded:true + fallbackReason，models 始终保留 inherit+auto 与静态目录。
 *
 * 生产 CLI 探测延迟加载，模块初始化不加载任何驱动。
 */

export const DISPATCH_MODEL_INHERIT = 'inherit';
export const DISPATCH_MODEL_AUTO = 'auto';
export const DISPATCH_MODEL_DEFAULT = DISPATCH_MODEL_INHERIT;
export const DISPATCH_MODEL_FIXED_HEAD = Object.freeze([DISPATCH_MODEL_INHERIT, DISPATCH_MODEL_AUTO]);
export const DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
// A cold CLI model listing can take several seconds. Leave time for the
// bridge response before the settings client's 15 s transport deadline.
export const DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS = 12_000;
export const DISPATCH_MODEL_CATALOG_CACHE_LIMIT = 256;

export const DISPATCH_MODEL_POLICY = Object.freeze({
  dshModelOwner: 'dsh',
  bridgeManagesOnlyDispatchedRequests: true,
  defaultSelection: DISPATCH_MODEL_INHERIT,
  automaticCrossEndpointFallback: false,
  fixedHead: DISPATCH_MODEL_FIXED_HEAD,
});

export const DISPATCH_MODEL_HEAD_OPTIONS = Object.freeze([
  Object.freeze({ value: DISPATCH_MODEL_INHERIT, label: 'inherit（跟随目标端默认）', kind: 'inherit' }),
  Object.freeze({ value: DISPATCH_MODEL_AUTO, label: 'auto（沿用现有自动路由）', kind: 'auto' }),
]);

export const DUAL_DISPATCH_MODEL_ROUTES = Object.freeze(['dsh->agy']);
export const DUAL_DISPATCH_MODEL_TARGETS = Object.freeze(['agy']);
export const TRI_DISPATCH_MODEL_ROUTES = Object.freeze(['dsh->agy', 'agy->codex', 'codex->agy']);
export const TRI_DISPATCH_MODEL_TARGETS = Object.freeze(['agy', 'codex']);
export const DISPATCH_MODEL_ROUTES = TRI_DISPATCH_MODEL_ROUTES;
export const DISPATCH_MODEL_TARGETS = TRI_DISPATCH_MODEL_TARGETS;
export const DISPATCH_MODEL_PROFILES = Object.freeze({
  dual: Object.freeze({ routes: DUAL_DISPATCH_MODEL_ROUTES, targets: DUAL_DISPATCH_MODEL_TARGETS }),
  tri: Object.freeze({ routes: TRI_DISPATCH_MODEL_ROUTES, targets: TRI_DISPATCH_MODEL_TARGETS }),
});

const DISPATCH_PROBE_TIMEOUT_CODE = 'DISPATCH_MODEL_PROBE_TIMEOUT';
const dispatchModelCatalogCache = new Map();

// A handle per cache/key serves as its generation token. Old completions cannot
// publish over a refresh, even after the newer promise has already settled.
const dispatchFlights = new WeakMap();

function probeFailureReason(error) {
  const detail = [error?.code, error?.fallbackReason, error?.reason, error?.error, error?.message].join(' ');
  if (/not[-_ ]?logged[-_ ]?in|login required|sign in|unauthenticated|unauthorized|401|authentication required/i.test(detail)) return 'not-logged-in';
  if (/timeout|timed?\s*out|ETIMEDOUT|ABORT_ERR/i.test(detail)) return 'timeout';
  if (/unsupported|not supported|not found|ENOENT|unknown command|unrecognized subcommand|ENOSYS/i.test(detail)) return 'unsupported';
  return 'adapter-error';
}

function productionAdapter(staticModels, list) {
  return {
    staticModels,
    async listModels(context) {
      try {
        const raw = await list(context);
        if (raw?.ok === false || raw?.degraded || raw?.error) {
          return { ok: false, reason: probeFailureReason(raw) };
        }
        const models = (normalizeDispatchModelList(raw) || [])
          .filter((id) => /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id))
          .slice(0, DISPATCH_MODEL_CATALOG_CACHE_LIMIT);
        if (!models.length) return { ok: false, reason: 'unsupported' };
        return { models, endpointVersion: raw?.endpointVersion || raw?.version || '' };
      } catch (error) {
        return { ok: false, reason: probeFailureReason(error) };
      }
    },
  };
}

async function readLocalModels(home) {
  const [{ readFile }, { join }, { homedir }] = await Promise.all([
    import('node:fs/promises'), import('node:path'), import('node:os'),
  ]);
  const dir = home || process.env.CODEX_HOME || join(homedir(), '.codex');
  const catalog = JSON.parse(await readFile(join(dir, 'models_cache.json'), 'utf8'));
  return (catalog.models || [])
    .filter((item) => item.visibility !== 'hide' && item.supported_in_api !== false)
    .map((item) => item.slug || item.id);
}

// Only invoked on demand. No inference, session creation or configuration writes.
export function createProductionModelAdapters({ agyDriver, agyBin, codexDriver, codexHome } = {}) {
  return {
    agy: productionAdapter(['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-neon-medium'], async (ctx) => {
      if (typeof agyDriver?.listModels === 'function') return agyDriver.listModels(ctx);
      const { listAgyModels } = await import('../drivers/agy/agy-driver.mjs');
      return listAgyModels({ ...ctx, agyBin });
    }),
    codex: productionAdapter(['gpt-5-codex'], (ctx) =>
      typeof codexDriver?.listModels === 'function' ? codexDriver.listModels(ctx) : readLocalModels(codexHome)),
  };
}

// A stored endpoint override takes precedence over a generic default. Neither
// a missing value nor a preset's default can mask an explicit saved selection.
export function resolveSavedDispatchModel({ model, target = 'agy', settings, defaultModel = 'inherit' } = {}) {
  if (typeof model === 'string' && model.trim()) return resolveDispatchModelSelection(model);
  for (const name of [target + 'Model', 'defaultModel']) {
    for (const doc of [settings?.overrides, settings?.presetOverrides, settings]) {
      const value = doc?.['modelScene.' + name] ?? doc?.modelScene?.[name];
      if (typeof value === 'string' && value.trim()) return resolveDispatchModelSelection(value);
    }
  }
  return resolveDispatchModelSelection(defaultModel);
}

/**
 * 将 CLI 展示名（如 `Gemini 4 Neon (Medium)`、`GPT-5 Codex (High)`）转成模型 ID。
 * 与 AGY 目录的同名转换保持同一规则；纯函数。
 */
function dispatchDisplayNameToModelId(rawName) {
  const s = String(rawName || '').trim();
  if (!s) return '';
  if (/^(gemini|claude|gpt|o\d)[a-z0-9._-]*$/i.test(s) && !/\s/.test(s)) {
    return s.toLowerCase();
  }
  const orch = /^Orchestrator\s*\(([^)]+)\)$/i.exec(s);
  if (orch) {
    const variant = orch[1].trim().toLowerCase();
    if (variant === 'carbon') return 'gemini-pro-orchestrator';
    return `gemini-pro-orchestrator-${variant}`;
  }
  const withEffort = /^(.+?)\s*\((Low|Medium|High|XHigh|Max)\)$/i.exec(s);
  if (withEffort) {
    const base = withEffort[1]
      .trim()
      .toLowerCase()
      .replace(/[.\s]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const eff = withEffort[2].trim().toLowerCase();
    return base ? `${base}-${eff}` : '';
  }
  return s
    .toLowerCase()
    .replace(/[.\s]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function isDispatchCatalogCache(value) {
  return Boolean(value) && typeof value.get === 'function' && typeof value.set === 'function';
}

function extractDispatchModelList(input) {
  if (typeof input === 'string') {
    return input
      .split(/[\r\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object') {
    for (const key of ['models', 'availableModels', 'catalog', 'items', 'data']) {
      if (Array.isArray(input[key])) return input[key];
    }
  }
  return null;
}

function normalizeDispatchModelId(raw) {
  let value = raw;
  if (value && typeof value === 'object') {
    value =
      value.id ??
      value.model ??
      value.modelId ??
      value.value ??
      value.name ??
      value.displayName ??
      value.label ??
      '';
  }
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const converted = /[\s()]/.test(trimmed) ? dispatchDisplayNameToModelId(trimmed) : trimmed;
  const id = converted.trim().toLowerCase();
  if (!id) return '';
  if (id === DISPATCH_MODEL_INHERIT || id === DISPATCH_MODEL_AUTO) return '';
  if (!/^[a-z0-9][a-z0-9._:@/+~-]*$/i.test(id)) return '';
  return id;
}

function normalizeDispatchModelList(input) {
  const list = extractDispatchModelList(input);
  if (list === null) return null;
  const models = [];
  const seen = new Set();
  for (const item of list) {
    const id = normalizeDispatchModelId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models;
}

function resolveDispatchAdapterInvoker(adapter) {
  if (typeof adapter === 'function') return (context) => adapter(context);
  if (Array.isArray(adapter)) return () => adapter;
  if (adapter && typeof adapter === 'object') {
    for (const method of ['listModels', 'probe', 'list', 'read', 'getModels']) {
      if (typeof adapter[method] === 'function') return (context) => adapter[method](context);
    }
    if (Array.isArray(adapter.models)) return () => adapter.models;
  }
  return null;
}

function parseDispatchProbeResult(raw) {
  if (raw === null || raw === undefined) return { ok: false, reason: 'invalid-adapter-result' };
  const isRecord = typeof raw === 'object' && !Array.isArray(raw);
  const list = extractDispatchModelList(raw);
  if (list === null) {
    if (isRecord && (raw.ok === false || raw.degraded === true || raw.error)) {
      return {
        ok: false,
        reason: String(raw.fallbackReason || raw.reason || raw.error || 'adapter-unavailable'),
      };
    }
    return { ok: false, reason: 'invalid-adapter-result' };
  }
  const models = normalizeDispatchModelList(list) || [];
  let degraded = false;
  let fallbackReason = '';
  let endpointVersion = '';
  if (isRecord) {
    endpointVersion = String(raw.endpointVersion ?? raw.version ?? '').trim();
    if (raw.degraded === true) {
      degraded = true;
      fallbackReason = String(raw.fallbackReason || raw.reason || 'adapter-degraded');
    } else if (raw.ok === false) {
      degraded = true;
      fallbackReason = String(raw.fallbackReason || raw.reason || 'adapter-unavailable');
    } else if (raw.error) {
      degraded = true;
      fallbackReason = String(raw.fallbackReason || raw.reason || raw.error || 'adapter-error');
    }
  }
  return { ok: true, models, endpointVersion, degraded, fallbackReason };
}

function awaitWithDispatchTimeout(work, timeoutMs, controller) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort?.();
      } catch {
        // abort 失败不影响超时回退
      }
      const error = new Error('dispatch model probe timed out');
      error.code = DISPATCH_PROBE_TIMEOUT_CODE;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => clearTimeout(timer));
}

function setDispatchCatalogEntry(store, cacheKey, entry) {
  if (
    typeof store.delete === 'function' &&
    typeof store.keys === 'function' &&
    Number.isFinite(store.size) &&
    store.size >= DISPATCH_MODEL_CATALOG_CACHE_LIMIT &&
    !store.has(cacheKey)
  ) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(cacheKey, entry);
}

function buildDispatchProbeResult({
  target,
  source,
  route,
  profile,
  endpointVersion,
  cacheKey,
  dynamicModels,
  staticModels,
  degraded,
  fallbackReason,
  cacheHit,
  probedAt,
  ttlMs,
  detectedEndpointVersion,
}) {
  const models = [];
  const seen = new Set();
  const push = (raw) => {
    const id = normalizeDispatchModelId(raw);
    if (!id || seen.has(id)) return;
    seen.add(id);
    models.push(id);
  };
  for (const id of DISPATCH_MODEL_FIXED_HEAD) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }

  const dynamic = [];
  for (const id of normalizeDispatchModelList(dynamicModels) || []) {
    if (!dynamic.includes(id)) dynamic.push(id);
    push(id);
  }

  const staticList = [];
  for (const id of normalizeDispatchModelList(staticModels) || []) {
    if (!staticList.includes(id)) staticList.push(id);
    push(id);
  }

  const options = models.map((value) => {
    if (value === DISPATCH_MODEL_INHERIT) return { ...DISPATCH_MODEL_HEAD_OPTIONS[0] };
    if (value === DISPATCH_MODEL_AUTO) return { ...DISPATCH_MODEL_HEAD_OPTIONS[1] };
    return { value, label: value, kind: 'model' };
  });

  return {
    target,
    source,
    route,
    profile,
    endpointVersion,
    cacheKey,
    models,
    options,
    dynamicModels: dynamic,
    staticModels: staticList,
    degraded: degraded === true,
    fallbackReason: degraded === true ? String(fallbackReason || 'probe-failed') : '',
    cacheHit: cacheHit === true,
    status: cacheHit ? 'cache-hit' : degraded ? fallbackReason : 'live',
    probedAt,
    ttlMs,
    expiresAt: probedAt + ttlMs,
    ...(detectedEndpointVersion ? { detectedEndpointVersion: String(detectedEndpointVersion) } : {}),
  };
}

/**
 * 按需探测外派模型目录。
 *
 * 调用本身即为“按需”信号：模块 import 期间不会触发任何探测；适配器只在调用此函数、
 * 且缓存未命中（或显式 `refresh: true` / `forceRefresh: true`）时被调用。适配器应只读
 * 本地配置或目标端只读元数据；本函数不会调用任何 LLM、子进程或网络。
 *
 * @param {object} [options]
 * @param {'agy'|'codex'} [options.target='agy'] 目标端
 * @param {'dsh'|'agy'|'codex'} [options.source] 请求来源端；缺省时 agy 取 dsh、codex 取 agy
 * @param {'tri'|'dual'} [options.profile='tri'] dual 视图只允许 `dsh->agy`
 * @param {string} [options.endpointVersion=''] 目标端版本；缓存键为 `${target}:${version || 'default'}`
 * @param {Record<string, Function|object|string[]>} [options.adapters] 只读适配器，按 target 索引
 * @param {Function|object|string[]} [options.adapter] 单适配器快捷方式（adapters[target] 优先）
 * @param {string[]} [options.staticModels] 已有静态目录，动态探测失败时兜底
 * @param {number} [options.ttlMs=300000] 缓存 TTL（毫秒）
 * @param {boolean} [options.refresh=false] 显式刷新（等价于 forceRefresh）
 * @param {boolean} [options.forceRefresh=false] 绕过缓存强制重新探测
 * @param {number} [options.timeoutMs=12000] 适配器超时（毫秒）
 * @param {number} [options.now=Date.now()] 可注入时钟（测试用）
 * @param {Map} [options.cache] 可注入缓存（默认使用模块级缓存）
 * @returns {Promise<{
 *   target: string, source: string, route: string, profile: string, endpointVersion: string,
 *   cacheKey: string, models: string[], options: Array<{value:string,label:string,kind:string}>,
 *   dynamicModels: string[], staticModels: string[], degraded: boolean, fallbackReason: string,
 *   cacheHit: boolean, probedAt: number, ttlMs: number, expiresAt: number
 * }>}
 */
export async function probeDispatchModelCatalog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const target = String(opts.target ?? 'agy').trim().toLowerCase() || 'agy';
  const defaultSource = target === 'codex' ? 'agy' : 'dsh';
  const source = String(opts.source ?? defaultSource).trim().toLowerCase() || defaultSource;
  const route = `${source}->${target}`;
  const profile = opts.profile === 'dual' ? 'dual' : 'tri';
  const allowedRoutes = profile === 'dual' ? DUAL_DISPATCH_MODEL_ROUTES : TRI_DISPATCH_MODEL_ROUTES;
  const rawVersion = opts.endpointVersion ?? opts.version ?? '';
  const endpointVersion = rawVersion === null || rawVersion === undefined ? '' : String(rawVersion).trim();
  const cacheKey = `${target}:${endpointVersion || 'default'}`;
  const nowValue = Number(opts.now);
  const now = Number.isFinite(nowValue) ? nowValue : Date.now();
  const rawTtl = Number(opts.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS;
  const rawTimeout = Number(opts.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS;
  const forceRefresh = opts.forceRefresh === true || opts.refresh === true || opts.force === true;
  const staticModels = normalizeDispatchModelList(opts.staticModels ?? opts.adapters?.[target]?.staticModels) || [];
  const base = {
    target,
    source,
    route,
    profile,
    endpointVersion,
    cacheKey,
    dynamicModels: [],
    staticModels,
    degraded: true,
    fallbackReason: 'probe-failed',
    cacheHit: false,
    probedAt: now,
    ttlMs,
  };
  const degrade = (fallbackReason, extra = {}) =>
    buildDispatchProbeResult({ ...base, ...extra, degraded: true, fallbackReason, cacheHit: false });

  if (!allowedRoutes.includes(route)) {
    return degrade('unsupported-route');
  }

  const store = isDispatchCatalogCache(opts.cache) ? opts.cache : dispatchModelCatalogCache;
  let flights = dispatchFlights.get(store);
  if (!flights) dispatchFlights.set(store, (flights = new Map()));
  const pending = flights.get(cacheKey);
  if (!forceRefresh && pending) {
    const shared = await pending;
    return buildDispatchProbeResult({
      ...shared, target, source, route, staticModels, ttlMs, profile,
    });
  }
  if (!forceRefresh && ttlMs > 0) {
    const cached = store.get(cacheKey);
    if (
      cached &&
      Array.isArray(cached.models) &&
      Number.isFinite(cached.probedAt) &&
      now - cached.probedAt >= 0 &&
      now - cached.probedAt < ttlMs
    ) {
      return buildDispatchProbeResult({
        ...base,
        dynamicModels: cached.models,
        degraded: false,
        fallbackReason: '',
        cacheHit: true,
        probedAt: cached.probedAt,
        detectedEndpointVersion: cached.detectedEndpointVersion || '',
      });
    }
  }

  let adapter;
  if (
    opts.adapters &&
    typeof opts.adapters === 'object' &&
    Object.prototype.hasOwnProperty.call(opts.adapters, target)
  ) {
    adapter = opts.adapters[target];
  } else if (opts.adapter !== undefined) {
    adapter = opts.adapter;
  }
  const invoker = resolveDispatchAdapterInvoker(adapter);
  if (!invoker) {
    return degrade('adapter-unavailable');
  }

  const generation = runProbe();
  flights.set(cacheKey, generation);
  try {
    return await generation;
  } finally {
    if (flights.get(cacheKey) === generation) flights.delete(cacheKey);
  }

  async function runProbe() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const context = {
      timeoutMs,
      target,
      source,
      route,
      profile,
      endpointVersion,
      cacheKey,
      reason: forceRefresh ? 'refresh' : 'on-demand',
      signal: controller ? controller.signal : undefined,
    };

    let rawResult;
    try {
      rawResult = await awaitWithDispatchTimeout(
        Promise.resolve().then(() => invoker(context)),
        timeoutMs,
        controller,
      );
    } catch (error) {
      return degrade(error && error.code === DISPATCH_PROBE_TIMEOUT_CODE ? 'timeout' : 'adapter-error');
    }

    const parsed = parseDispatchProbeResult(rawResult);
    if (!parsed.ok) {
      return degrade(parsed.reason);
    }
    if (parsed.degraded) {
      return degrade(parsed.fallbackReason, {
        dynamicModels: parsed.models,
        detectedEndpointVersion: parsed.endpointVersion,
      });
    }

    const entry = {
      models: parsed.models.slice(),
      probedAt: now,
      endpointVersion,
      detectedEndpointVersion: parsed.endpointVersion || '',
      ttlMs,
    };
    if (flights.get(cacheKey) === generation) setDispatchCatalogEntry(store, cacheKey, entry);

    return buildDispatchProbeResult({
      ...base,
      dynamicModels: parsed.models,
      degraded: false,
      cacheHit: false,
      detectedEndpointVersion: entry.detectedEndpointVersion,
    });
  }
}

/**
 * 解析一次外派请求最终使用的模型语义：
 * - 缺省 / null / 空串 / `inherit` → 不传模型参数，跟随目标端当前配置；
 * - `auto` → 显式沿用现有自动路由（兼容旧配置）；
 * - 其他具体型号 → 原样显式指定。
 *
 * 本函数不读取、不覆盖 DSH 自身模型配置。
 */
export function resolveDispatchModelSelection(model) {
  const requested = model === undefined || model === null ? '' : String(model).trim();
  const normalized = requested.toLowerCase();
  if (requested === '' || normalized === DISPATCH_MODEL_INHERIT) {
    return { mode: 'inherit', requested, model: '', passModel: false };
  }
  if (normalized === DISPATCH_MODEL_AUTO) {
    return { mode: 'auto', requested, model: DISPATCH_MODEL_AUTO, passModel: true };
  }
  return { mode: 'explicit', requested, model: requested, passModel: true };
}

export function createDispatchModelCatalogCache() {
  return new Map();
}

export function clearDispatchModelCatalogCache(cache) {
  const store = isDispatchCatalogCache(cache) ? cache : dispatchModelCatalogCache;
  dispatchFlights.get(store)?.clear();
  if (typeof store.clear === 'function') store.clear();
}

export const resetDispatchModelCatalogCache = clearDispatchModelCatalogCache;

export function invalidateDispatchModelCatalogCache(target, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = isDispatchCatalogCache(opts.cache) ? opts.cache : dispatchModelCatalogCache;
  const version =
    opts.endpointVersion === undefined || opts.endpointVersion === null
      ? ''
      : String(opts.endpointVersion).trim();
  const key = `${String(target ?? '').trim().toLowerCase()}:${version || 'default'}`;
  dispatchFlights.get(store)?.delete(key);
  return typeof store.delete === 'function' ? store.delete(key) : false;
}

export function getDispatchModelCatalogCacheSize(cache) {
  const store = isDispatchCatalogCache(cache) ? cache : dispatchModelCatalogCache;
  return Number.isFinite(store.size) ? store.size : 0;
}
