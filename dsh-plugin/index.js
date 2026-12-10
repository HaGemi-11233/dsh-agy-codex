/**
 * `@local/dsh-agy-codex` — unified DSH × Antigravity × Codex bridge plugin.
 *
 * Exactly one of each long-lived component is created here (store, ledger, exec
 * engine, handoff pool, host adapter, both drivers) and handed to the single
 * loopback gateway. `apply` returns the bridge service so callers and tests can
 * await readiness and then dispose it idempotently.
 *
 * Zero external dependencies; Node >= 22.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeStore } from './lib/core/bridge-store.mjs';
import { UnifiedLedger } from './lib/core/unified-ledger.mjs';
import { ExecEngine } from './lib/core/exec-engine.mjs';
import { createHostAdapter } from './lib/core/dsh-host-adapter.mjs';
import { startUnifiedBridgeServer, SERVICE_NAME } from './lib/core/bridge-server.mjs';
import { registerUnifiedDshTools } from './lib/tools/dsh-tools.mjs';
import { CodexDriver, HandoffCasPool } from './lib/drivers/codex/codex-driver.mjs';
import { AgyDriver, closeAllAgySessions } from './lib/drivers/agy/agy-driver.mjs';
import { closeAllAcpSessions } from './lib/drivers/agy/acp-driver.mjs';

export const name = SERVICE_NAME;
export const inject = [];

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));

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
 * @param {unknown} rawConfig
 * @param {object|null} [ctx]
 * @returns {{
 *   port?: number, discoveryDir?: string|false, requireServerTicket: boolean,
 *   allowedWorkspaces: string[], ledgerPath?: string,
 *   peerTools: boolean, exposeUnavailablePeerTools: boolean,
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
  if (workspaces.length === 0 && asText(ctx && ctx.cwd).trim() !== '') pushRoot(ctx.cwd);

  return {
    port,
    discoveryDir,
    requireServerTicket: cfg.requireServerTicket === true,
    allowedWorkspaces: workspaces,
    ledgerPath: asText(cfg.ledgerPath).trim() || undefined,
    peerTools: cfg.peerTools !== false,
    exposeUnavailablePeerTools: cfg.exposeUnavailablePeerTools === true,
  };
}

/**
 * Mount the inbox context into whatever system-prompt API this host exposes.
 * Every variant is best-effort: a host without one still gets the bridge.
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
    candidates.push(ctx.systemPrompt, ctx.prompts && ctx.prompts.system, ctx.system);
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
 * Bring the whole bridge up: one store, one ledger, one engine, one handoff pool,
 * one host adapter, one driver per peer, one server.
 *
 * @param {object|null} ctx
 * @param {ReturnType<typeof normalizeConfig>} config
 * @returns {Promise<object>} the bridge service
 */
async function bootPlugin(ctx, config) {
  const store = new BridgeStore({ allowedWorkspaces: config.allowedWorkspaces });
  const ledger = new UnifiedLedger(config.ledgerPath ? { ledgerPath: config.ledgerPath } : {});
  const engine = new ExecEngine({ allowedWorkspaces: config.allowedWorkspaces });
  const handoffPool = new HandoffCasPool();
  const hostAdapter = createHostAdapter(ctx, store);

  const codexDriver = new CodexDriver({
    ledger,
    handoffPool,
    allowedWorkspaces: config.allowedWorkspaces,
    isRegisteredWorkspace: (root) => store.hasWorkspace(root),
  });
  const agyDriver = new AgyDriver({
    ledger,
    handoffPool,
    allowedWorkspaces: config.allowedWorkspaces,
  });

  const serverHandle = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: config.port,
    discoveryDir: config.discoveryDir,
    requireServerTicket: config.requireServerTicket,
    allowedWorkspaces: config.allowedWorkspaces,
    store,
    ledger,
    engine,
    hostAdapter,
    codexDriver,
    agyDriver,
  });

  const toolsHandle = await registerUnifiedDshTools(ctx, {
    serverHandle,
    store,
    ledger,
    codexDriver,
    agyDriver,
    peerTools: config.peerTools,
    exposeUnavailablePeerTools: config.exposeUnavailablePeerTools,
  });

  const systemPromptHook = mountSystemPrompt(ctx, store);

  let disposed = false;
  let disposePromise = null;

  /** Idempotent, never throwing, safe to call twice. */
  async function dispose() {
    if (disposed) return { ok: true, alreadyDisposed: true };
    disposed = true;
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
        await attempt('tools', () => toolsHandle.dispose());
        await attempt('server', () => serverHandle.close());
        await attempt('agy-sessions', () => closeAllAgySessions());
        await attempt('acp-sessions', () => closeAllAcpSessions());
        await attempt('host-adapter', () => hostAdapter.dispose());
        await attempt('store', () => store.dispose());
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
    store,
    ledger,
    engine,
    handoffPool,
    hostAdapter,
    codexDriver,
    agyDriver,
    server: serverHandle,
    tools: toolsHandle,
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
 * Cordis plugin entry.
 *
 * @param {object} ctx Cordis context
 * @param {object} [rawConfig]
 * @returns {Promise<object>} the bridge service
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig, ctx);
  const bootPromise = bootPlugin(ctx, config);

  // Register teardown immediately, so a boot that fails halfway still releases
  // whatever it managed to claim (discovery files, listening socket, sessions).
  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() =>
        bootPromise
          .then((service) => service.dispose())
          .catch(() => {
            /* a failed boot has nothing left to release */
          }),
      );
    } catch {
      /* hosts that reject effect() still get an explicit service.dispose() */
    }
  }

  return bootPromise;
}

export default { name, inject, apply };
