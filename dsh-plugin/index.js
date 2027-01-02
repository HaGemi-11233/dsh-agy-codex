/**
 * `@local/dsh-agy-codex` — unified DSH × Antigravity × Codex bridge plugin.
 *
 * Exactly one of each long-lived component is created here (store, ledger, exec
 * engine, handoff pool, host adapter, both drivers) and handed to the single
 * loopback gateway. `apply` returns the bridge service so callers and tests can
 * await readiness and then dispose it idempotently.
 *
 * Live-Cordis wiring:
 *   - `ctx.effect(setupFn, label)` receives a *setup* function that returns the
 *     disposer. Registering `ctx.effect(() => teardown())` would run teardown as
 *     soon as the boot resolved; the double arrow keeps teardown on the disposer.
 *   - Tools mount through `ctx.inject(['tools'], ...)` and the inbox digest through
 *     `ctx.inject(['systemPrompt'], ...)`; hosts without `ctx.inject` (the p1d mock
 *     and similar harnesses) fall back to a synchronous mount.
 *
 * Zero external dependencies; Node >= 22.
 */

import { createBridgePanel, mountBridgePanel } from './lib/bridge-panel.mjs';
import { ignoresQuota } from './lib/core/plugin-settings.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeStore } from './lib/core/bridge-store.mjs';
import { UnifiedLedger } from './lib/core/unified-ledger.mjs';
import { SqliteDeltaLedger, isSqliteAvailable } from './lib/core/sqlite-ledger.mjs';
import { ExecEngine } from './lib/core/exec-engine.mjs';
import { createHostAdapter } from './lib/core/dsh-host-adapter.mjs';
import { createWorkspaceRegistration } from './lib/workspace-registration.mjs';
import { startUnifiedBridgeServer, SERVICE_NAME } from './lib/core/bridge-server.mjs';
import { CapabilityHealthRegistry } from './lib/core/capability-health.mjs';
import { probeDrivers, registerUnifiedDshTools } from './lib/tools/dsh-tools.mjs';
import { CodexDriver, HandoffCasPool } from './lib/drivers/codex/codex-driver.mjs';
import { AgyDriver, closeAllAgySessions } from './lib/drivers/agy/agy-driver.mjs';
import { closeAllAcpSessions } from './lib/drivers/agy/acp-driver.mjs';
import {
  registerProgressRules,
  resolveProgressRulesConfig,
  shouldMountProgressRules,
} from './lib/progress-rules/index.mjs';
import {
  DEFAULT_TOKEN_USAGE_MODE,
  TOKEN_USAGE_MODES,
  ensureSharedSettingsSnapshot,
  isPilotEffectiveActive,
  normalizeTokenUsageMode,
  patchSharedSettings,
  readSharedSettings,
  resolveSharedProgressRules,
  resolvePilotsState,
} from './lib/core/plugin-settings.mjs';

/**
 * `@deepseek-ai/schemastery` ships with the DSH host, not this zero-dependency
 * package. Load it optionally: a missing module simply falls back to no Config
 * schema (the bridge still boots), and a present module validates the exposed
 * settings.
 */
let Schema = null;
try {
  const loaded = await import('@deepseek-ai/schemastery');
  const candidate = loaded && (loaded.default ?? loaded.Schema);
  if (
    typeof candidate === 'function' &&
    typeof candidate.object === 'function' &&
    typeof candidate.union === 'function'
  ) {
    Schema = candidate;
  }
} catch {
  Schema = null;
}

/**
 * DSH plugin config schema. `progressRules` stays open (`any`) so existing
 * boolean and object configurations keep working; `tokenUsageMode` exposes the
 * four supported display modes.
 */
export const Config = Schema
  ? Schema.object({
      autoArchiveBridgeSessions: Schema.boolean().default(false)
        .description('自动归档已完成且闲置 24 小时或空置 7 天的 Bridge 会话。默认关闭，工作区单独设置优先。'),
      tokenUsageMode: Schema.union([...TOKEN_USAGE_MODES])
        .default(DEFAULT_TOKEN_USAGE_MODE)
        .description('Token usage display mode in the AGY native session UI (both / turn / step / off).'),
      progressRules: Schema.any().description(
        'Progress-rules configuration: true, false, or an object; object structure is preserved.',
      ),
    })
  : undefined;

export const name = SERVICE_NAME;
export const inject = [];

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** Default order of the injected inbox digest (matches the AGY bridge). */
const PROMPT_CONTEXT_ORDER = 640;

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} raw */
function asObject(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/**
 * Read a value off the Cordis context without tripping the inject guard.
 *
 * Service properties such as `cwd`, `prompts` and `systemPrompt` are guarded
 * getters on a live host: reading one whose service is not in this fiber's
 * `inject` list throws `cannot get property "<name>" without inject`. Those
 * surfaces are optional facilities for this bridge, so a guarded read must
 * degrade to `undefined` instead of aborting `apply` and failing the fiber.
 *
 * @param {object|null} ctx
 * @param {string} key
 * @returns {unknown}
 */
function hostContextValue(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  try {
    return ctx[key];
  } catch {
    return undefined;
  }
}

/** @param {object|null} ctx @param {string} message */
function warn(ctx, message) {
  try {
    const logger = ctx && typeof ctx === 'object' ? ctx.logger : null;
    if (logger && typeof logger.warn === 'function') {
      logger.warn(message);
      return;
    }
  } catch {
    /* a broken logger must never break the plugin */
  }
  try {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(message);
  } catch {
    /* no console available */
  }
}

/**
 * Extract the session id from a `systemPrompt.context` callback argument.
 *
 * @param {unknown} context
 * @returns {string}
 */
function sessionIdOf(context) {
  if (typeof context !== 'object' || context === null) return '';
  const holder = /** @type {any} */ (context);
  for (const candidate of [holder.agent, holder.scope]) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const id = candidate.session?.id ?? candidate.id;
    if (typeof id === 'string' && id !== '') return id;
  }
  const direct = holder.sessionId ?? holder.session?.id;
  return typeof direct === 'string' ? direct : '';
}

/**
 * @param {unknown} rawConfig
 * @param {object|null} [ctx]
 * @returns {{
 *   port?: number, discoveryDir?: string|false, requireServerTicket: boolean,
 *   allowedWorkspaces: string[], ledgerPath?: string,
 *   deltaLedgerPath: string, codexCompensateUserConfig: boolean, codexHome: string,
 *   peerTools: boolean, exposeUnavailablePeerTools: boolean,
 *   injectPromptContext: boolean, progressRules: unknown, tokenUsageMode: unknown,
 * }}
 */
function normalizeConfig(rawConfig, ctx = null) {
  const cfg = asObject(rawConfig);

  const portRaw = cfg.port;
  let port;
  if (portRaw !== undefined && portRaw !== null && asText(portRaw).trim() !== '') {
    const numeric = Number(portRaw);
    if (Number.isInteger(numeric) && numeric >= 0 && numeric <= 65535) port = numeric;
  }

  let discoveryDir;
  if (cfg.discoveryDir === false) discoveryDir = false;
  else if (asText(cfg.discoveryDir).trim() !== '') discoveryDir = asText(cfg.discoveryDir).trim();

  const workspaces = [];
  const seen = new Set();
  const pushRoot = (raw) => {
    const value = asText(raw).trim();
    if (value === '' || seen.has(value)) return;
    seen.add(value);
    workspaces.push(value);
  };
  if (Array.isArray(cfg.allowedWorkspaces)) for (const root of cfg.allowedWorkspaces) pushRoot(root);
  if (Array.isArray(cfg.workspaces)) for (const root of cfg.workspaces) pushRoot(root);
  if (asText(cfg.workspaceRoot).trim() !== '') pushRoot(cfg.workspaceRoot);
  if (workspaces.length === 0) {
    const hostCwd = asText(hostContextValue(ctx, 'cwd')).trim();
    if (hostCwd !== '') pushRoot(hostCwd);
  }

  const deltaLedgerPath = asText(cfg.deltaLedgerPath).trim();
  const compensateEnv = asText(process.env.DSH_CODEX_COMPENSATE_CONFIG).trim().toLowerCase();
  const compensateDisabledByEnv = compensateEnv === '0' || compensateEnv === 'false' || compensateEnv === 'off';
  const codexCompensateUserConfig =
    cfg.codexCompensateUserConfig === false ? false : !compensateDisabledByEnv;
  const codexHome =
    asText(cfg.codexHome).trim() ||
    asText(process.env.CODEX_HOME).trim() ||
    path.join(os.homedir(), '.codex');

  return {
    port,
    discoveryDir,
    autoArchiveBridgeSessions: cfg.autoArchiveBridgeSessions === true,
    requireServerTicket: cfg.requireServerTicket === true,
    allowedWorkspaces: workspaces,
    ledgerPath: asText(cfg.ledgerPath).trim() || undefined,
    deltaLedgerPath,
    healthFile: asText(cfg.healthFile).trim() || undefined,
    codexCompensateUserConfig,
    codexHome,
    peerTools: cfg.peerTools !== false,
    exposeUnavailablePeerTools: cfg.exposeUnavailablePeerTools === true,
    injectPromptContext: cfg.injectPromptContext !== false,
    progressRules: cfg.progressRules,
    tokenUsageMode: cfg.tokenUsageMode,
  };
}

/**
 * Legacy mount for hosts without `ctx.inject`: try every plausible system-prompt
 * surface. Best-effort — a host without one still gets a working bridge.
 *
 * @param {object|null} ctx
 * @param {object} store
 * @returns {string} the hook name that was used, or `''`
 */
function mountSystemPrompt(ctx, store) {
  const renderer = (sessionId) => {
    try {
      return store.renderPromptContext(asText(sessionId));
    } catch {
      return '';
    }
  };

  const candidates = [];
  if (ctx && typeof ctx === 'object') {
    const prompts = asObject(hostContextValue(ctx, 'prompts'));
    candidates.push(
      hostContextValue(ctx, 'systemPrompt'),
      prompts.system,
      hostContextValue(ctx, 'system'),
    );
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate === 'function') {
      try {
        candidate(renderer);
        return 'callable';
      } catch {
        /* try the next shape */
      }
    }
    if (typeof candidate === 'object') {
      for (const method of ['register', 'add', 'contribute', 'append', 'use']) {
        if (typeof candidate[method] !== 'function') continue;
        try {
          candidate[method](renderer);
          return method;
        } catch {
          /* try the next method */
        }
      }
    }
  }
  return '';
}

/**
 * Mount the tool surface on a live host.
 *
 * With `probes` precomputed the registration inside the inject callback is fully
 * synchronous, so the tools exist as soon as Cordis resolves the `tools` service.
 *
 * @param {object|null} ctx
 * @param {object} deps
 * @param {{ onHandle: (handle: object|null) => void }} hooks
 * @returns {{ mode: 'inject'|'direct', injectDisposer: Function|null, ready: Promise<object|null> }}
 */
function mountTools(ctx, deps, hooks) {
  const state = { mode: /** @type {'inject'|'direct'} */ ('direct'), injectDisposer: null, ready: /** @type {Promise<object|null>} */ (Promise.resolve(null)) };

  if (ctx && typeof ctx.inject === 'function') {
    try {
      const disposer = ctx.inject(['tools'], (scopedCtx) => {
        const target =
          scopedCtx && typeof scopedCtx === 'object' && scopedCtx.tools && typeof scopedCtx.tools.register === 'function'
            ? scopedCtx
            : ctx;
        let disposed = false;
        let pending;
        try {
          // Synchronous when `probes` are supplied — the tools land in this tick.
          pending = registerUnifiedDshTools(target, deps);
        } catch (error) {
          warn(ctx, `dsh-agy-codex: tool registration failed: ${asText(error && error.message) || String(error)}`);
          return () => {};
        }
        state.ready = pending
          .then((handle) => {
            if (disposed) {
              try {
                handle.dispose();
              } catch {
                /* nothing to release */
              }
              return null;
            }
            hooks.onHandle(handle);
            return handle;
          })
          .catch((error) => {
            warn(ctx, `dsh-agy-codex: tool registration failed: ${asText(error && error.message) || String(error)}`);
            return null;
          });
        return () => {
          disposed = true;
          state.ready
            .then((handle) => {
              if (handle) handle.dispose();
            })
            .catch(() => {});
        };
      });
      state.mode = 'inject';
      state.injectDisposer = typeof disposer === 'function' ? disposer : null;
      return state;
    } catch (error) {
      warn(ctx, `dsh-agy-codex: ctx.inject failed, falling back to ctx: ${asText(error && error.message)}`);
    }
  }

  // Hosts without inject (unit-test mocks) mount straight onto the root context.
  const pending = registerUnifiedDshTools(ctx, deps)
    .then((handle) => {
      hooks.onHandle(handle);
      return handle;
    })
    .catch((error) => {
      warn(ctx, `dsh-agy-codex: tool registration failed: ${asText(error && error.message) || String(error)}`);
      return null;
    });
  state.ready = pending;
  return state;
}

/**
 * Inject the inbox digest and/or built-in progress-rules through the live
 * system-prompt surface. Both share one injection so a host sees at most one
 * `systemPrompt` request.
 *
 * @param {object|null} ctx
 * @param {object} store
 * @param {{ includeContext?: boolean, mountProgressRules?: (target: object) => void }} [options]
 * @returns {boolean} true when the inbox digest injection was registered
 */
function injectPromptContext(ctx, store, options = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return false;
  const includeContext = options.includeContext !== false;
  try {
    ctx.inject(['systemPrompt'], (scoped) => {
      const target = scoped && typeof scoped === 'object' ? scoped : ctx;
      if (includeContext) {
        const effect = typeof target.effect === 'function' ? target.effect.bind(target) : null;
        if (effect) {
          effect(
            () =>
              target.systemPrompt.context({
                name: 'dsh-agy-codex:inbox',
                order: PROMPT_CONTEXT_ORDER,
                interpolate: false,
                text(context) {
                  try {
                    return store.renderPromptContext(sessionIdOf(context));
                  } catch {
                    return '';
                  }
                },
              }),
            'dsh-agy-codex:inbox',
          );
        }
      }
      if (typeof options.mountProgressRules === 'function') {
        options.mountProgressRules(target);
      }
    });
    return includeContext;
  } catch (error) {
    warn(ctx, `dsh-agy-codex: systemPrompt injection failed: ${asText(error && error.message)}`);
    if (typeof options.mountProgressRules === 'function') {
      try {
        options.mountProgressRules(ctx);
      } catch {
        /* progress-rules mounting is best-effort */
      }
    }
    return false;
  }
}

/**
 * Public, JSON-shaped view of the shared preferences. Unknown fields stay in
 * the authoritative document; this view only advertises the values this bridge
 * consumes.
 *
 * @param {Record<string, any>} document
 */
function sharedSettingsView(document) {
  const source = asObject(document);
  const view = {
    path: asText(source.settingsPath),
    snapshotPath: asText(source.snapshotPath),
    revision: Number.isInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    schemaVersion:
      Number.isInteger(source.schemaVersion) && source.schemaVersion >= 0 ? source.schemaVersion : 1,
    presetVersion:
      Number.isInteger(source.presetVersion) && source.presetVersion >= 0 ? source.presetVersion : 1,
    tokenUsageMode: normalizeTokenUsageMode(source.tokenUsageMode),
  };
  if (Object.prototype.hasOwnProperty.call(source, 'progressRules')) {
    view.progressRules = source.progressRules;
  }
  return view;
}

/**
 * Explicit user change only: a leaf patch plus the revision the user saw.
 * Startup and environment overrides never call this.
 *
 * @param {Record<string, any>} patch
 * @param {{ expectedRevision?: number, env?: Record<string,string|undefined>, settingsPath?: string }} [options]
 * @returns {Record<string, any>}
 */
function commitExplicitSharedSettings(patch, options = {}) {
  const opts = asObject(options);
  const expectedRevision = opts.expectedRevision;
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return {
      ok: false,
      code: 'REVISION_REQUIRED',
      error: 'an explicit settings update must include a non-negative integer expectedRevision',
    };
  }
  const candidate = asObject(patch);
  const fields = Object.keys(candidate);
  if (fields.length === 0) {
    return { ok: false, code: 'INVALID_PATCH', error: 'a non-empty leaf patch is required' };
  }
  const allowed = new Set(['tokenUsageMode', 'progressRules']);
  const unsupported = fields.filter((field) => !allowed.has(field));
  if (unsupported.length > 0) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SETTING',
      fields: unsupported,
      error: `unsupported shared setting(s): ${unsupported.join(', ')}`,
    };
  }
  return patchSharedSettings(candidate, {
    expectedRevision,
    ...(opts.env && typeof opts.env === 'object' ? { env: opts.env } : {}),
    ...(typeof opts.settingsPath === 'string' && opts.settingsPath.trim() !== ''
      ? { settingsPath: opts.settingsPath }
      : {}),
  });
}

/**
 * Standalone explicit-update entry point (same contract as the service method).
 *
 * @param {Record<string, any>} patch
 * @param {{ expectedRevision?: number, env?: Record<string,string|undefined>, settingsPath?: string }} [options]
 * @returns {Record<string, any>}
 */
export function updateSharedSettings(patch, options = {}) {
  return commitExplicitSharedSettings(patch, options);
}

/**
 * Bring the whole bridge up: one store, one ledger, one engine, one handoff pool,
 * one host adapter, one driver per peer, one server.
 *
 * @param {object|null} ctx
 * @param {ReturnType<typeof normalizeConfig>} config
 * @returns {Promise<object>} the bridge service
 */
async function bootPlugin(ctx, config) {
  // Startup is read-only with respect to user preferences: load the shared
  // document, validate/rebuild only the derived snapshot, never rewrite the
  // authoritative file or persist process-local environment overrides.
  let sharedDocument;
  try {
    sharedDocument = readSharedSettings();
  } catch (error) {
    sharedDocument = {
      schemaVersion: 1,
      revision: 0,
      presetVersion: 1,
      updatedAt: null,
      tokenUsageMode: DEFAULT_TOKEN_USAGE_MODE,
    };
    warn(ctx, `dsh-agy-codex: shared settings unreadable: ${asText(error && error.message) || String(error)}`);
  }
  try {
    const ensured = ensureSharedSettingsSnapshot();
    if (ensured && ensured.ok === false) {
      warn(
        ctx,
        `dsh-agy-codex: shared settings snapshot not rebuilt: ${asText(ensured.error || ensured.code) || 'unknown error'}`,
      );
    }
  } catch (error) {
    warn(
      ctx,
      `dsh-agy-codex: shared settings snapshot unavailable: ${asText(error && error.message) || String(error)}`,
    );
  }
  let sharedTokenUsageMode = normalizeTokenUsageMode(sharedDocument.tokenUsageMode);
  let sharedSettingsInfo = sharedSettingsView(sharedDocument);

  /**
   * D-1: only an explicit async_event plus a verified, fresh and enabled
   * `pilots.asyncEventWake` may request an active host wake. Recomputed from
   * the shared document each call so a settings change needs no restart.
   */
  const isAsyncEventWakeActive = () => {
    try {
      const document = readSharedSettings();
      const pilots = resolvePilotsState({
        settingsSnapshot: document,
        overrides: document && typeof document === 'object' ? document.overrides : undefined,
        env: process.env,
        productScope: 'dsh-agy-codex',
      });
      return isPilotEffectiveActive(pilots, 'asyncEventWake');
    } catch {
      return false;
    }
  };
  const sharedProgressRules = resolveSharedProgressRules(sharedDocument);

  const store = new BridgeStore({ allowedWorkspaces: config.allowedWorkspaces });
  const ledger = new UnifiedLedger(config.ledgerPath ? { ledgerPath: config.ledgerPath } : {});
  const capabilityHealth = new CapabilityHealthRegistry();
  let deltaLedger = null;
  if (isSqliteAvailable()) {
    try {
      deltaLedger = new SqliteDeltaLedger(
        config.deltaLedgerPath ? { dbPath: config.deltaLedgerPath } : {},
      );
    } catch (error) {
      deltaLedger = null;
      capabilityHealth.recordFailure('SQLite', error);
      warn(
        ctx,
        `dsh-agy-codex: delta ledger unavailable: ${asText(error && error.message) || String(error)}`,
      );
    }
  } else {
    capabilityHealth.markDegraded('SQLite', { error: 'sqlite unavailable' });
  }
  const engine = new ExecEngine({ allowedWorkspaces: config.allowedWorkspaces });
  const handoffPool = new HandoffCasPool();
  const hostAdapter = createHostAdapter(ctx, store);
  hostAdapter.attachLifecycleListeners();

  const codexDriver = new CodexDriver({
    ledger,
    deltaLedger,
    compensateUserConfig: config.codexCompensateUserConfig,
    codexHome: config.codexHome,
    handoffPool,
    allowedWorkspaces: config.allowedWorkspaces,
    isRegisteredWorkspace: (root) => store.hasWorkspace(root),
    allowColdReadOnlyConsult: () =>
      config.allowedWorkspaces.length === 0 && store.listWorkspaces().length === 0,
  });
  const agyDriver = new AgyDriver({
    ledger,
    handoffPool,
    allowedWorkspaces: config.allowedWorkspaces,
  });

  const serverHandle = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: config.port,
    autoArchiveBridgeSessions: config.autoArchiveBridgeSessions,
    discoveryDir: config.discoveryDir,
    requireServerTicket: config.requireServerTicket,
    allowedWorkspaces: config.allowedWorkspaces,
    ...(config.healthFile ? { healthFile: config.healthFile } : {}),
    store,
    ledger,
    engine,
    hostAdapter,
    workspaceRegistration: createWorkspaceRegistration(hostAdapter),
    codexDriver,
    agyDriver,
    deltaLedger,
    capabilityHealth,
  });

  // Probes are computed once so the inject callback can mount synchronously.
  const bridgePanel = createBridgePanel({
    runtime: () => serverHandle.jobRuntime,
    sessions: () => serverHandle.dshSessions,
    providers: ['agy', 'codex'],
    ignoreQuota: app => ignoresQuota(readSharedSettings(), app),
  });
  mountBridgePanel(ctx, bridgePanel, sessionIdOf);
  const probes = config.peerTools ? await probeDrivers({ codexDriver, agyDriver }) : {};

  /** @type {{ handle: object|null }} */
  const toolsHolder = { handle: null };
  const toolMount = mountTools(
    ctx,
    {
      bridgePanel,
      serverHandle,
      store,
      ledger,
      codexDriver,
      agyDriver,
      hostAdapter,
      probes,
      isAsyncEventWakeActive,
      peerTools: config.peerTools,
      exposeUnavailablePeerTools: config.exposeUnavailablePeerTools,
    },
    {
      onHandle(handle) {
        toolsHolder.handle = handle;
      },
    },
  );

  // 内置 progress-rules：默认开启（config.progressRules !== false），支持 true / false / 配置对象。
  // 插件配置未显式给出时回退到共享设置里的 progressRules（只读，不回写）。
  // 挂载前先做自动避让，避免与独立安装的 @local/dsh-progress-rules 双重注入。
  const progressRulesInput = config.progressRules !== undefined ? config.progressRules : sharedProgressRules;
  const progressRulesConfig = resolveProgressRulesConfig(progressRulesInput);
  let progressRulesDisposer = null;
  const mountProgressRules = (target) => {
    if (progressRulesConfig === null) return;
    try {
      // Register progress-rules through a host view without `effect`: its
      // section/event cleanup is returned and swept by the single lifecycle
      // disposer, never a second teardown effect.
      const host =
        target && (typeof target === 'object' || typeof target === 'function')
          ? new Proxy(target, {
              get(value, key) {
                if (key === 'effect') return undefined;
                const property = Reflect.get(value, key, value);
                return typeof property === 'function' ? property.bind(value) : property;
              },
            })
          : target;
      if (!shouldMountProgressRules(host, progressRulesInput)) {
        try {
          ctx?.logger?.info?.(
            '[dsh-agy-codex] standalone progress-rules detected, skipping built-in registration',
          );
        } catch {
          /* 诊断信息失败不影响主流程 */
        }
        return;
      }
      const disposeProgressRules = registerProgressRules(host, progressRulesConfig);
      if (typeof disposeProgressRules === 'function') progressRulesDisposer = disposeProgressRules;
    } catch (error) {
      warn(
        ctx,
        `dsh-agy-codex: progress rules registration failed: ${asText(error && error.message) || String(error)}`,
      );
    }
  };

  const canInjectSystemPrompt = Boolean(ctx && typeof ctx.inject === 'function');
  const wantsSystemPromptInjection = config.injectPromptContext || progressRulesConfig !== null;
  const promptInjected =
    canInjectSystemPrompt && wantsSystemPromptInjection
      ? injectPromptContext(ctx, store, {
          includeContext: config.injectPromptContext,
          mountProgressRules,
        })
      : false;
  const systemPromptHook =
    config.injectPromptContext && promptInjected ? 'inject:systemPrompt' : mountSystemPrompt(ctx, store);
  if (!canInjectSystemPrompt && progressRulesConfig !== null) {
    mountProgressRules(ctx);
  }

  let disposed = false;
  let disposePromise = null;

  /** Idempotent, never throwing, safe to call twice. */
  async function dispose() {
    if (disposed) return { ok: true, alreadyDisposed: true };
    if (!disposePromise) {
      disposePromise = (async () => {
        const errors = [];
        const attempt = async (label, fn) => {
          try {
            await fn();
          } catch (error) {
            errors.push(`${label}: ${error && error.message ? error.message : String(error)}`);
          }
        };
        await attempt('tools', async () => {
          // The inject callback (or the direct mount) may still be settling when a
          // caller disposes immediately after boot; wait for the handle once.
          const pending = toolsHolder.handle || (await toolMount.ready.catch(() => null));
          toolsHolder.handle = null;
          if (pending && typeof pending.dispose === 'function') pending.dispose();
          if (typeof toolMount.injectDisposer === 'function') toolMount.injectDisposer();
        });
        await attempt('progress-rules', () => {
          const disposeProgressRules = progressRulesDisposer;
          progressRulesDisposer = null;
          if (typeof disposeProgressRules === 'function') disposeProgressRules();
        });
        await attempt('codex-driver', () => {
          // 回收 AppServerTransport 连接池，避免插件卸载后遗留孤儿进程。
          void codexDriver.close().catch(() => {});
        });
        await attempt('server', () => serverHandle.close());
        await attempt('delta-ledger', () => deltaLedger && deltaLedger.close());
        await attempt('agy-sessions', () => closeAllAgySessions());
        await attempt('acp-sessions', () => closeAllAcpSessions());
        await attempt('host-adapter', () => hostAdapter.dispose());
        await attempt('store', () => store.dispose());
        disposed = true;
        return { ok: errors.length === 0, errors };
      })();
    }
    return disposePromise;
  }

  const service = {
    ok: true,
    service: SERVICE_NAME,
    pluginRoot: PLUGIN_ROOT,
    bootId: serverHandle.bootId,
    buildId: serverHandle.buildId,
    stale: serverHandle.stale === true,
    requireServerTicket: serverHandle.requireServerTicket === true,
    url: serverHandle.url,
    host: serverHandle.host,
    port: serverHandle.port,
    startedAt: serverHandle.startedAt,
    discoveryDir: serverHandle.discoveryDir,
    discoveryFiles: serverHandle.discoveryFiles,
    systemPromptHook,
    toolsMode: toolMount.mode,
    toolsReady: toolMount.ready,
    probes,
    sharedSettings: sharedSettingsInfo,
    get tokenUsageMode() {
      return sharedTokenUsageMode;
    },
    /** Read the authoritative shared settings (live, read-only). */
    getSharedSettings() {
      return readSharedSettings();
    },
    /** Explicit user update: leaf patch + the revision the caller observed. */
    updateSharedSettings(patch, options = {}) {
      const result = commitExplicitSharedSettings(patch, options);
      if (result && result.ok === true && result.document) {
        sharedTokenUsageMode = normalizeTokenUsageMode(result.document.tokenUsageMode);
        Object.assign(sharedSettingsInfo, sharedSettingsView(result.document));
        sharedSettingsInfo.path = asText(result.settingsPath);
        sharedSettingsInfo.snapshotPath = asText(result.snapshotPath);
      }
      return result;
    },
    store,
    ledger,
    deltaLedger,
    engine,
    handoffPool,
    hostAdapter,
    codexDriver,
    agyDriver,
    server: serverHandle,
    capabilityHealth: serverHandle.capabilityHealth || capabilityHealth,
    workspacePolicy: serverHandle.workspacePolicy,
    healthFile: serverHandle.healthFile,
    getBridgeHealth(options = {}) {
      if (typeof serverHandle.getBridgeHealth === 'function') {
        return serverHandle.getBridgeHealth({
          authenticated: true,
          ...(options && typeof options === 'object' ? options : {}),
        });
      }
      return capabilityHealth.bridgeHealth({
        authenticated: true,
        bootId: serverHandle.bootId,
        reachable: true,
      });
    },
    get tools() {
      return (
        toolsHolder.handle || {
          ok: true,
          registered: [],
          skipped: [],
          probes,
          tools: new Map(),
          dispose() {},
        }
      );
    },
    /** @param {{scope?: string, ttlMs?: number, nonce?: string}} [ticketOptions] */
    issueExecTicket(ticketOptions = {}) {
      return serverHandle.issueExecTicket(ticketOptions);
    },
    get disposed() {
      return disposed;
    },
    dispose,
  };

  try {
    if (ctx && typeof ctx.provide === 'function') ctx.provide('dshAgyCodexBridge', service);
  } catch {
    /* a host without a service registry is still a working bridge */
  }

  return service;
}

/**
 * Programmatic entry for callers that need the bridge service handle.
 *
 * @param {object} ctx Cordis context
 * @param {object} [rawConfig]
 * @returns {Promise<object>} the bridge service
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig, ctx);
  const bootPromise = bootPlugin(ctx, config);
  bootPromise.catch((error) => {
    const msg = asText(error && error.stack) || asText(error && error.message) || String(error);
    warn(ctx, `dsh-agy-codex: boot failed: ${msg}`);
  });

  let teardownPromise = null;

  /**
   * Idempotent teardown. The boot may still be in flight (and may have failed
   * halfway), so this always funnels through `bootPromise`.
   */
  const teardown = () => {
    if (teardownPromise) return teardownPromise;
    teardownPromise = bootPromise
      .then((service) => service.dispose())
      .catch(() => {
        /* a failed boot has nothing left to release */
      });
    return teardownPromise;
  };

  // Register teardown immediately, so a boot that fails halfway still releases
  // whatever it managed to claim (discovery files, listening socket, sessions).
  //
  // The double arrow is load-bearing: Cordis calls the *setup* function during
  // `apply` and keeps only the returned disposer. Returning the teardown promise
  // directly (the old shape) disposes the bridge as soon as boot resolves.
  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => teardown(), 'dsh-agy-codex:lifecycle');
    } catch (error) {
      warn(ctx, `dsh-agy-codex: ctx.effect registration failed: ${asText(error && error.message)}`);
    }
  }

  return bootPromise;
}

// Cordis treats the fulfilled value of apply() as a teardown effect.
// Keep the service available to direct callers and through ctx.provide,
// but leave cleanup to the single lifecycle effect registered above.
async function applyCordis(ctx, config) {
  await apply(ctx, config);
}

export default { name, inject, apply: applyCordis };
