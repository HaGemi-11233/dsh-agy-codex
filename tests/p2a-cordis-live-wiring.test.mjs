/**
 * P2-A: live Cordis wiring for the unified bridge plugin.
 *
 * Coverage:
 *   1. `ctx.effect(setupFn)` is called immediately by Cordis and returns a
 *      *disposer*: registering the setup must never dispose the bridge as soon as
 *      boot resolves, and the disposer must be idempotent.
 *   2. `ctx.inject(['tools'], cb)` and `ctx.inject(['systemPrompt'], cb)` mount the
 *      tools and the inbox digest on a live host; a host without `ctx.inject`
 *      keeps the synchronous fallback.
 *   3. Every tool definition carries `handler()`, `execute()` (-> `{ text, data }`)
 *      and `output.render()`.
 *   4. `codex_run` / `agy_run` drive the documented hot-resume entry points behind
 *      workspace-scope and credential-path guards.
 *   5. `DEFAULT_BRIDGE_PORT === 47821` and the discovery directory honours
 *      `DSH_BRIDGE_DSH_HOME` (never the real `~/.dsh`).
 *   6. `GET` / `POST /bridge/cli-sessions` return sessions, message replay, the
 *      dual-vendor 5h/7d quota snapshot and per-driver online state.
 *
 * Every temporary artifact lives under `os.tmpdir()`; nothing touches a real
 * user home directory. Zero external dependencies.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { apply } from '../dsh-plugin/index.js';
import {
  registerUnifiedDshTools,
  probeDrivers,
  TOOL_NAMES,
} from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import {
  DEFAULT_BRIDGE_PORT,
  resolveDiscoveryDir,
  startUnifiedBridgeServer,
} from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { UnifiedLedger } from '../dsh-plugin/lib/core/unified-ledger.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');

/** Every temp root created by this suite, removed in `after()`. */
const TEMP_ROOTS = [];

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** @param {string} prefix */
function tempDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_ROOTS.push(root);
  return root;
}

/** @param {string} prefix */
function tempWorkspace(prefix) {
  const sandbox = tempDir(prefix);
  const workspace = path.join(sandbox, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  return { sandbox, workspace };
}

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** @param {unknown} secret */
function auth(secret) {
  return { authorization: `Bearer ${secret}` };
}

/**
 * @param {() => (boolean|Promise<boolean>)} predicate
 * @param {{timeoutMs?: number, stepMs?: number}} [options]
 * @returns {Promise<boolean>}
 */
async function waitFor(predicate, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 5000;
  const stepMs = Number.isFinite(Number(opts.stepMs)) ? Number(opts.stepMs) : 20;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

/** @param {number} ms */
function tick(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Live-Cordis stand-in: `effect` invokes the setup immediately and keeps only a
 * returned disposer (that is the contract the double arrow must satisfy), and
 * `inject` resolves the named services into a scoped context synchronously.
 *
 * @param {string} cwd
 */
function createLiveCordis(cwd) {
  /** @type {{label: string, returned: unknown}[]} */
  const effectSetups = [];
  /** @type {Function[]} */
  const disposers = [];
  /** @type {Array<string[]>} */
  const injected = [];
  /** @type {object[]} */
  const registeredTools = [];
  /** @type {object[]} */
  const promptContexts = [];
  const provided = new Map();
  /** @type {Map<string, Function[]>} */
  const listeners = new Map();

  const createEffect = (defaultLabel) => (fn, label) => {
    // Cordis semantics: the setup runs now, the returned function is the teardown.
    const returned = fn();
    effectSetups.push({ label: label || defaultLabel || '', returned });
    if (typeof returned === 'function') disposers.push(returned);
    return () => {
      if (typeof returned === 'function') returned();
    };
  };

  const scopedTools = {
    tools: {
      register(definition) {
        registeredTools.push(definition);
        return { ok: true, name: definition && definition.name };
      },
    },
    effect: createEffect('scoped:tools'),
    get() {
      return null;
    },
  };

  const scopedPrompt = {
    effect: createEffect('scoped:systemPrompt'),
    systemPrompt: {
      context(definition) {
        promptContexts.push(definition);
        return () => {
          const index = promptContexts.indexOf(definition);
          if (index >= 0) promptContexts.splice(index, 1);
        };
      },
    },
    get() {
      return null;
    },
  };

  const ctx = {
    cwd,
    services: {},
    logger: {
      warn() {},
    },
    get() {
      return null;
    },
    provide(name, service) {
      provided.set(name, service);
      return service;
    },
    on(event, listener) {
      const list = listeners.get(event) || [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect: createEffect('root'),
    inject(deps, callback) {
      const names = Array.isArray(deps) ? deps : [];
      injected.push(names);
      const scoped = names.includes('systemPrompt') ? scopedPrompt : scopedTools;
      const returned = callback(scoped);
      return typeof returned === 'function' ? returned : () => {};
    },
  };

  return {
    ctx,
    effectSetups,
    injected,
    registeredTools,
    promptContexts,
    provided,
    listeners,
    /** Invoke every collected disposer, as Cordis would on scope teardown. */
    async disposeAll() {
      for (const disposer of disposers.splice(0)) {
        disposer();
      }
    },
    /** Invoke only the first (lifecycle) disposer, twice, to prove idempotence. */
    async disposeLifecycleTwice() {
      const [first] = disposers;
      if (typeof first !== 'function') return false;
      first();
      first();
      return true;
    },
  };
}

/**
 * Cordis' Service access guard, as a live host enforces it.
 *
 * On a real context every service property is a guarded getter: reading one the
 * fiber did not declare in `inject` throws
 * `cannot get property "<name>" without inject` and the fiber ends up
 * `failed`. `createLiveCordis` is a plain object, so it can never catch that
 * class of bug — this bridge ships `inject: []`, so the guarded reading path
 * needs to be exercised explicitly.
 *
 * @param {{ctx: object}} live
 * @returns {object} the same context, with guarded service properties
 */
function withInjectGuard(live) {
  const guarded = new Set(['cwd', 'systemPrompt', 'prompts', 'system', 'tools', 'workingDirectory']);
  return new Proxy(live.ctx, {
    get(target, key, receiver) {
      if (typeof key === 'string' && guarded.has(key)) {
        throw new Error(`cannot get property "${key}" without inject`);
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

/**
 * Minimal driver stub: `probe` reports availability, every entry point records
 * the payload it received.
 *
 * @param {'codex'|'agy'} provider
 * @param {{methods?: string[], available?: boolean}} [options]
 */
function stubDriver(provider, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const methods = Array.isArray(opts.methods) ? opts.methods : ['consult', 'review', 'runTurn', 'probe'];
  /** @type {Array<{method: string, payload: any}>} */
  const calls = [];
  const driver = {
    calls,
    async probe() {
      return { available: opts.available !== false, provider, binPath: `/fake/${provider}`, version: '9.9.9' };
    },
  };
  for (const method of methods) {
    if (method === 'probe') continue;
    driver[method] = async (payload, kind) => {
      calls.push({ method, payload, kind });
      return { ok: true, provider, method, text: `${provider} ${method} ok` };
    };
  }
  return driver;
}

/**
 * Mount the tool surface on a plain recording context (the p1d style signature).
 *
 * @param {{store?: object, codexDriver?: object, agyDriver?: object, peerTools?: boolean,
 *          exposeUnavailablePeerTools?: boolean}} [deps]
 */
async function mountToolHarness(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {};
  const registered = [];
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return { ok: true, name: definition && definition.name };
      },
    },
  };
  const handle = await registerUnifiedDshTools(ctx, options);
  return { ctx, registered, handle };
}

after(() => {
  for (const root of TEMP_ROOTS.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

/* ------------------------------------------------------------------ *
 * 1. ctx.effect: immediate setup, disposer-only teardown
 * ------------------------------------------------------------------ */

test('ctx.effect(setupFn) does not tear the bridge down as soon as boot resolves', async () => {
  const { sandbox, workspace } = tempWorkspace('p2a-lifecycle-');
  const discoveryDir = path.join(sandbox, 'discovery');
  const live = createLiveCordis(workspace);

  let service = null;
  try {
    service = await apply(live.ctx, {
      port: 0,
      discoveryDir,
      allowedWorkspaces: [workspace],
      peerTools: false,
    });

    // Cordis called the setup during apply ...
    const lifecycle = live.effectSetups.find((entry) => entry.label === 'dsh-agy-codex:lifecycle');
    assert.ok(lifecycle, 'the lifecycle effect must be registered under its label');

    // ... and what it handed back must be a disposer, not a teardown promise.
    for (const entry of live.effectSetups) {
      assert.equal(
        typeof entry.returned,
        'function',
        `effect "${entry.label}" must return a disposer function (double arrow)`,
      );
    }

    // A teardown that ran on boot would flip this immediately.
    assert.equal(service.disposed, false, 'boot must not dispose the bridge');
    await tick(60);
    assert.equal(service.disposed, false, 'the bridge must still be alive a tick after boot');
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-agy-client.json')), true);
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-codex-client.json')), true);

    // The disposer closes the service, and calling it twice stays harmless.
    assert.equal(await live.disposeLifecycleTwice(), true);
    assert.equal(await waitFor(() => service.disposed === true), true, 'the disposer must close the bridge');
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-agy-client.json')), false);
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-codex-client.json')), false);

    const again = await service.dispose();
    assert.equal(again.alreadyDisposed, true, 'dispose must stay idempotent after the disposer ran');
  } finally {
    if (service && !service.disposed) await service.dispose();
  }
});

test('a host without ctx.inject still mounts tools synchronously', async () => {
  const { sandbox, workspace } = tempWorkspace('p2a-fallback-');
  const registered = [];
  const ctx = {
    cwd: workspace,
    tools: {
      register(definition) {
        registered.push(definition);
      },
    },
    effect() {
      return () => {};
    },
    on() {
      return () => {};
    },
  };

  let service = null;
  try {
    service = await apply(ctx, {
      port: 0,
      discoveryDir: path.join(sandbox, 'discovery'),
      allowedWorkspaces: [workspace],
      peerTools: false,
    });

    assert.equal(service.toolsMode, 'direct');
    const names = registered.map((definition) => definition.name);
    for (const required of [TOOL_NAMES.status, TOOL_NAMES.planChunks, TOOL_NAMES.usageReport, TOOL_NAMES.inboxReply]) {
      assert.ok(names.includes(required), `${required} must be mounted without ctx.inject`);
    }
  } finally {
    if (service && !service.disposed) await service.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 1b. Inject guard: `inject` is [] so no service property may be read bare
 * ------------------------------------------------------------------ */

test('an inject-guarded host boots when allowedWorkspaces is not configured', async () => {
  const { sandbox, workspace } = tempWorkspace('p2a-guard-');
  const live = createLiveCordis(workspace);

  let service = null;
  try {
    // No allowedWorkspaces: config normalization falls back to the host cwd,
    // which on a live fiber is an inject-guarded getter. v0.2.0 read it bare
    // and the whole entry died with `cannot get property "cwd" without inject`.
    service = await apply(withInjectGuard(live), {
      port: 0,
      discoveryDir: path.join(sandbox, 'discovery'),
      peerTools: false,
    });

    assert.ok(Number.isInteger(service.port) && service.port > 0, 'the gateway must bind a real port');
    assert.equal(service.toolsMode, 'inject');
    assert.equal(live.provided.get('dshAgyCodexBridge'), service);
  } finally {
    if (service && !service.disposed) await service.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 2. ctx.inject: tools + systemPrompt digest
 * ------------------------------------------------------------------ */

test('ctx.inject mounts the tool surface and the inbox system-prompt digest', async () => {
  const { sandbox, workspace } = tempWorkspace('p2a-inject-');
  const live = createLiveCordis(workspace);

  let service = null;
  try {
    service = await apply(live.ctx, {
      port: 0,
      discoveryDir: path.join(sandbox, 'discovery'),
      allowedWorkspaces: [workspace],
      peerTools: false,
    });
    await service.toolsReady;

    assert.deepEqual(live.injected, [['commands'], ['tools'], ['systemPrompt']], 'mount the session command, tools and inbox in order');
    assert.equal(service.toolsMode, 'inject');
    assert.equal(service.systemPromptHook, 'inject:systemPrompt');

    const names = live.registeredTools.map((definition) => definition.name);
    for (const required of [TOOL_NAMES.status, TOOL_NAMES.planChunks, TOOL_NAMES.usageReport, TOOL_NAMES.inboxReply]) {
      assert.ok(names.includes(required), `${required} must be mounted through ctx.inject(['tools'])`);
    }

    assert.equal(live.promptContexts.length, 1, 'exactly one prompt context must be contributed');
    const digest = live.promptContexts[0];
    assert.equal(digest.name, 'dsh-agy-codex:inbox');
    assert.equal(digest.order, 640);
    assert.equal(digest.interpolate, false, 'the digest must never be interpolated');
    assert.equal(typeof digest.text, 'function');

    // Empty inbox -> empty string; a session id may come from either host shape.
    assert.equal(digest.text({ agent: { session: { id: 'session-1' } } }), '');
    assert.equal(digest.text({ scope: { id: 'session-2' } }), '');
    assert.equal(digest.text({ sessionId: 'session-3' }), '');
    assert.equal(digest.text(null), '');

    // Event listeners are attached for the live activity mirror.
    assert.ok(live.listeners.has('agent/status'), 'agent/status must be observed');
    assert.ok(live.listeners.has('session/event'), 'session/event must be observed');
  } finally {
    if (service && !service.disposed) await service.dispose();
  }
});

test('session events mirror the running state into the store', async () => {
  const { workspace } = tempWorkspace('p2a-activity-');
  const live = createLiveCordis(workspace);

  let service = null;
  try {
    service = await apply(live.ctx, {
      port: 0,
      discoveryDir: false,
      allowedWorkspaces: [workspace],
      peerTools: false,
    });

    const session = service.store.createSession({ workspaceRoot: workspace, clientId: 'agy', threadOrConvId: 'run-1' });
    assert.equal(session.ok, true);

    const [statusListener] = live.listeners.get('agent/status');
    const [sessionListener] = live.listeners.get('session/event');

    statusListener({ agent: { session: { id: session.sessionId } }, status: 'running' });
    assert.equal(service.store.getSession(session.sessionId).running, true);

    sessionListener({ id: session.sessionId }, { type: 'turn/end' });
    assert.equal(service.store.getSession(session.sessionId).running, false);
  } finally {
    if (service && !service.disposed) await service.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 3. Tool contract: handler + execute + output.render
 * ------------------------------------------------------------------ */

test('every tool carries handler(), execute() and output.render()', async () => {
  const { workspace } = tempWorkspace('p2a-tools-');
  const store = new BridgeStore({ allowedWorkspaces: [workspace] });
  const codexDriver = stubDriver('codex');
  const agyDriver = stubDriver('agy');

  try {
    const { registered, handle } = await mountToolHarness({ store, codexDriver, agyDriver });

    assert.ok(handle.registered.includes(TOOL_NAMES.codexRun), 'codex_run must be mounted when the CLI exists');
    assert.ok(handle.registered.includes(TOOL_NAMES.agyRun), 'agy_run must be mounted when the CLI exists');

    for (const definition of registered) {
      assert.equal(typeof definition.handler, 'function', `${definition.name} must keep handler()`);
      assert.equal(typeof definition.execute, 'function', `${definition.name} must expose execute()`);
      assert.equal(typeof definition.output, 'object', `${definition.name} must declare output`);
      assert.equal(typeof definition.output.schema, 'object', `${definition.name} must declare output.schema`);
      assert.equal(typeof definition.output.render, 'function', `${definition.name} must declare output.render`);

      const result = await definition.execute({});
      assert.equal(typeof result.text, 'string', `${definition.name} execute() must return text`);
      assert.equal(
        result.data !== null && typeof result.data === 'object',
        true,
        `${definition.name} execute() must return an object data payload`,
      );

      const blocks = definition.output.render({}, result);
      assert.ok(Array.isArray(blocks) && blocks.length > 0, `${definition.name} render() must return content blocks`);
      assert.equal(typeof blocks[0].text, 'string', `${definition.name} render() must return text blocks`);
    }

    // The legacy handler contract is untouched: it returns the raw result object.
    const statusTool = registered.find((definition) => definition.name === TOOL_NAMES.status);
    const raw = await statusTool.handler({});
    assert.equal(typeof raw, 'object');
    assert.equal(raw.ok, false, 'no server handle is attached in this harness');
    assert.equal(raw.code, 'BRIDGE_NOT_STARTED');

    const planTool = registered.find((definition) => definition.name === TOOL_NAMES.planChunks);
    const plan = await planTool.execute({
      chunks: [{ chunkId: 'solo', ownedFiles: ['solo.mjs'], readOnlyRefs: [], verifyCmd: 'node --check solo.mjs' }],
    });
    assert.equal(plan.data.ok, true);
    assert.ok(plan.text.length > 0);
  } finally {
    store.dispose();
  }
});

test('unavailable peers are hidden unless explicitly exposed', async () => {
  const { workspace } = tempWorkspace('p2a-hidden-');
  const store = new BridgeStore({ allowedWorkspaces: [workspace] });
  const unavailable = {
    async probe() {
      return { available: false, provider: 'agy', reason: 'SIMULATED_MISSING' };
    },
  };

  try {
    const hidden = await mountToolHarness({ store, codexDriver: stubDriver('codex'), agyDriver: unavailable });
    assert.equal(hidden.registered.some((definition) => definition.name === TOOL_NAMES.agyRun), false);
    assert.equal(hidden.handle.skipped.includes(TOOL_NAMES.agyRun), true);

    const exposed = await mountToolHarness({
      store,
      codexDriver: stubDriver('codex'),
      agyDriver: unavailable,
      exposeUnavailablePeerTools: true,
    });
    const agyRun = exposed.registered.find((definition) => definition.name === TOOL_NAMES.agyRun);
    assert.ok(agyRun, 'agy_run must be mounted when exposeUnavailablePeerTools is set');
    const result = await agyRun.handler({ prompt: 'hello', cwd: workspace });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PEER_UNAVAILABLE');
  } finally {
    store.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 4. codex_run / agy_run
 * ------------------------------------------------------------------ */

test('codex_run forwards explicit parameters to CodexDriver.runTurn', async () => {
  const { workspace } = tempWorkspace('p2a-codex-run-');
  const store = new BridgeStore({ allowedWorkspaces: [workspace] });
  const codexDriver = stubDriver('codex');

  try {
    const { registered } = await mountToolHarness({
      store,
      codexDriver,
      agyDriver: stubDriver('agy', { available: false }),
    });
    const codexRun = registered.find((definition) => definition.name === TOOL_NAMES.codexRun);
    assert.ok(codexRun, 'codex_run must be mounted');

    const result = await codexRun.handler({
      prompt: 'continue the work',
      cwd: workspace,
      taskId: 'task-42',
      sandboxMode: 'workspace-write',
      timeoutSec: 90,
    });
    assert.equal(result.ok, true);
    assert.equal(codexDriver.calls.length, 1);
    const forwarded = codexDriver.calls[0].payload;
    assert.equal(forwarded.prompt, 'continue the work');
    assert.equal(forwarded.taskId, 'task-42');
    assert.equal(forwarded.sandboxMode, 'workspace-write');
    assert.equal(forwarded.approvalPolicy, 'never', 'approvalPolicy is always forced to never');
    assert.equal(forwarded.timeoutSec, 90);
    assert.equal(forwarded.mode, 'codex_run');

    // execute() surfaces the same data as the Cordis envelope.
    const envelope = await codexRun.execute({ prompt: 'again', cwd: workspace, taskId: 'task-42' });
    assert.equal(envelope.data.ok, true);
    assert.equal(codexDriver.calls.length, 2);

    // Unknown parameters are rejected instead of silently dropped.
    const unexpected = await codexRun.handler({ prompt: 'again', cwd: workspace, threadId: 'th-1' });
    assert.equal(unexpected.ok, false);
    assert.equal(unexpected.code, 'UNEXPECTED_PARAMETER');

    // Prompt is mandatory.
    const noPrompt = await codexRun.handler({ cwd: workspace });
    assert.equal(noPrompt.ok, false);
    assert.equal(noPrompt.code, 'PROMPT_REQUIRED');

    // Scope guards: outside the registered workspace and credential directories.
    const outside = await codexRun.handler({ prompt: 'x', cwd: path.join(os.tmpdir(), 'p2a-not-a-workspace') });
    assert.equal(outside.ok, false);
    assert.equal(outside.code, 'PATH_OUTSIDE_WORKSPACE');

    const credential = await codexRun.handler({ prompt: 'x', cwd: path.join(os.homedir(), '.dsh') });
    assert.equal(credential.ok, false);
    assert.equal(credential.code, 'CREDENTIAL_PATH_DENIED');

    assert.equal(codexDriver.calls.length, 2, 'a denied run must never reach the driver');
  } finally {
    store.dispose();
  }
});

test('agy_run uses runTurn, then _runPeerTurn, then consult', async () => {
  const { workspace } = tempWorkspace('p2a-agy-run-');

  // 1) A driver with runTurn wins.
  {
    const store = new BridgeStore({ allowedWorkspaces: [workspace] });
    try {
      const agyDriver = stubDriver('agy', { methods: ['probe', 'runTurn', 'consult'] });
      const { registered } = await mountToolHarness({ store, codexDriver: stubDriver('codex'), agyDriver });
      const agyRun = registered.find((definition) => definition.name === TOOL_NAMES.agyRun);
      const result = await agyRun.handler({ prompt: 'plan', cwd: workspace, taskId: 'agy-task' });
      assert.equal(result.ok, true);
      assert.equal(agyDriver.calls[0].method, 'runTurn');
      assert.equal(agyDriver.calls[0].payload.taskId, 'agy-task');
      assert.equal(agyDriver.calls[0].payload.sandboxMode, 'read-only');
      assert.equal(agyDriver.calls[0].payload.approvalPolicy, 'never');
    } finally {
      store.dispose();
    }
  }

  // 2) Without runTurn, the private peer turn is used with an explicit kind.
  {
    const store = new BridgeStore({ allowedWorkspaces: [workspace] });
    try {
      const agyDriver = stubDriver('agy', { methods: ['probe', '_runPeerTurn', 'consult'] });
      const { registered } = await mountToolHarness({ store, codexDriver: stubDriver('codex'), agyDriver });
      const agyRun = registered.find((definition) => definition.name === TOOL_NAMES.agyRun);
      const result = await agyRun.handler({ prompt: 'plan', cwd: workspace });
      assert.equal(result.ok, true);
      assert.equal(agyDriver.calls[0].method, '_runPeerTurn');
      assert.equal(agyDriver.calls[0].kind, 'consult');
    } finally {
      store.dispose();
    }
  }

  // 3) Only consult exists -> the peer-specific guard is fallback compatible.
  {
    const store = new BridgeStore({ allowedWorkspaces: [workspace] });
    try {
      const agyDriver = stubDriver('agy', { methods: ['probe', 'consult'] });
      const { registered } = await mountToolHarness({ store, codexDriver: stubDriver('codex'), agyDriver });
      const agyRun = registered.find((definition) => definition.name === TOOL_NAMES.agyRun);
      const result = await agyRun.handler({ prompt: 'plan', cwd: workspace, conversationId: 'conv-9' });
      assert.equal(result.ok, true);
      assert.equal(agyDriver.calls[0].method, 'consult');
      assert.equal(agyDriver.calls[0].payload.conversationId, 'conv-9');
    } finally {
      store.dispose();
    }
  }
});

/* ------------------------------------------------------------------ *
 * 5. Port + discovery directory
 * ------------------------------------------------------------------ */

test('the default port is 47821 and discovery honours DSH_BRIDGE_DSH_HOME', async () => {
  assert.equal(DEFAULT_BRIDGE_PORT, 47821);

  const { sandbox, workspace } = tempWorkspace('p2a-discovery-');
  const explicit = path.join(sandbox, 'explicit');

  assert.equal(resolveDiscoveryDir(false), '', 'discoveryDir:false disables discovery');
  assert.equal(resolveDiscoveryDir(explicit), path.resolve(explicit));
  assert.equal(resolveDiscoveryDir(undefined), path.join(os.homedir(), '.dsh'));

  const previous = process.env.DSH_BRIDGE_DSH_HOME;
  const envDir = path.join(sandbox, 'env-home');
  try {
    process.env.DSH_BRIDGE_DSH_HOME = envDir;
    assert.equal(resolveDiscoveryDir(undefined), path.resolve(envDir));
    assert.equal(resolveDiscoveryDir(''), path.resolve(envDir));

    // A server started without an explicit dir writes there, not to the real home.
    const server = await startUnifiedBridgeServer({
      pluginRoot: PLUGIN_ROOT,
      port: 0,
      allowedWorkspaces: [workspace],
    });
    try {
      assert.equal(server.discoveryDir, path.resolve(envDir));
      assert.equal(fs.existsSync(path.join(envDir, 'dsh-agy-client.json')), true);
      assert.equal(fs.existsSync(path.join(envDir, 'dsh-codex-client.json')), true);
      if (process.platform !== 'win32') {
        assert.equal((fs.statSync(path.join(envDir, 'dsh-agy-client.json')).mode & 0o777).toString(8), '600');
      }
    } finally {
      await server.close();
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_DSH_HOME;
    else process.env.DSH_BRIDGE_DSH_HOME = previous;
  }

  // Back to the documented default (pure computation: nothing is written).
  delete process.env.DSH_BRIDGE_DSH_HOME;
  assert.equal(resolveDiscoveryDir(undefined), path.join(os.homedir(), '.dsh'));
  assert.equal(resolveDiscoveryDir(null), path.join(os.homedir(), '.dsh'));
});

/* ------------------------------------------------------------------ *
 * 6. /bridge/cli-sessions
 * ------------------------------------------------------------------ */

test('GET/POST /bridge/cli-sessions report sessions, replay, quotas and drivers', async () => {
  const { sandbox, workspace } = tempWorkspace('p2a-sessions-');
  const store = new BridgeStore({ allowedWorkspaces: [workspace] });
  const ledger = new UnifiedLedger({ ledgerPath: path.join(sandbox, 'ledger.jsonl') });
  const codexDriver = stubDriver('codex');
  const agyDriver = stubDriver('agy');

  const session = store.createSession({ workspaceRoot: workspace, clientId: 'agy', threadOrConvId: 'cli-1' });
  assert.equal(session.ok, true);
  store.appendMessage(session.sessionId, { role: 'user', text: 'first message' });
  store.appendMessage(session.sessionId, { role: 'assistant', text: 'second message' });

  ledger.recordQuota({ provider: 'agy', planType: 'edu', window5h: { usedPct: 12 }, window7d: { usedPct: 34 } });
  ledger.recordQuota({ provider: 'codex', planType: 'pro', window5h: { usedPct: 56 }, window7d: { usedPct: 78 } });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    store,
    ledger,
    codexDriver,
    agyDriver,
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));

    // GET: list + quota snapshot + driver state, reachable with the read secret.
    const list = await requestJson(`${server.url}/bridge/cli-sessions`, { headers: auth(discovery.readSecret) });
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.ok, true);
    assert.ok(Array.isArray(list.json.sessions));
    assert.equal(list.json.sessions.length, 1);
    assert.equal(list.json.sessions[0].sessionId, session.sessionId);
    assert.equal(list.json.totalSessions, 1);
    assert.equal(list.json.replay, null);

    assert.equal(list.json.quotas.available, true);
    assert.equal(list.json.quotas.agy.window5h.usedPct, 12);
    assert.equal(list.json.quotas.agy.window7d.usedPct, 34);
    assert.equal(list.json.quotas.codex.window5h.usedPct, 56);
    assert.equal(list.json.quotas.codex.window7d.usedPct, 78);

    assert.equal(list.json.drivers.agy.available, true);
    assert.equal(list.json.drivers.codex.available, true);

    // POST: replay the message slice of one session.
    const replay = await requestJson(`${server.url}/bridge/cli-sessions`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { sessionId: session.sessionId },
    });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.replay.ok, true);
    assert.ok(Array.isArray(replay.json.replay.messages));
    assert.equal(replay.json.replay.messages.length, 2);
    assert.equal(replay.json.replay.messages[0].text, 'first message');

    // A sinceSeq slice only replays what is newer.
    const tail = await requestJson(`${server.url}/bridge/cli-sessions`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { sessionId: session.sessionId, sinceSeq: replay.json.replay.messages[0].seq },
    });
    assert.equal(tail.status, 200);
    assert.equal(tail.json.replay.messages.length, 1);
    assert.equal(tail.json.replay.messages[0].text, 'second message');
  } finally {
    await server.close();
  }

  // Another tenant reading the same session is a hard 400, never a silent read.
  // The store stays alive here: `dispose()` clears the session map.
  const otherServer = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery-2'),
    allowedWorkspaces: [workspace],
    store,
    ledger,
    codexDriver,
    agyDriver,
  });
  try {
    const codexDiscovery = readJson(path.join(sandbox, 'discovery-2', 'dsh-codex-client.json'));
    const mismatch = await requestJson(`${otherServer.url}/bridge/cli-sessions`, {
      method: 'POST',
      headers: auth(codexDiscovery.readSecret),
      body: { sessionId: session.sessionId },
    });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.json.replay.code, 'SESSION_CLIENT_MISMATCH');
    assert.equal(mismatch.json.ok, false);
  } finally {
    await otherServer.close();
    store.dispose();
  }
});

test('a bridge without a ledger reports an explicit empty quota snapshot', async () => {
  const { sandbox, workspace } = tempWorkspace('p2a-no-ledger-');
  const store = new BridgeStore({ allowedWorkspaces: [workspace] });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    store,
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));
    const response = await requestJson(`${server.url}/bridge/cli-sessions`, {
      headers: auth(discovery.readSecret),
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.quotas.available, false);
    assert.equal(response.json.quotas.agy, null);
    assert.equal(response.json.quotas.codex, null);
    assert.equal(response.json.drivers.agy.available, false);
    assert.equal(response.json.drivers.codex.available, false);
  } finally {
    await server.close();
    store.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 7. probeDrivers helper stays usable for a synchronous inject mount
 * ------------------------------------------------------------------ */

test('probeDrivers reports both vendors without throwing', async () => {
  const probes = await probeDrivers({
    codexDriver: stubDriver('codex'),
    agyDriver: {
      async probe() {
        throw new Error('simulated probe failure');
      },
    },
  });

  assert.equal(probes.codex.available, true);
  assert.equal(probes.agy.available, false);
  assert.match(probes.agy.reason, /PROBE_FAILED/);
});

test('plugin boot mirrors host replies into HTTP wait and disposes listeners', async () => {
  const { workspace } = tempWorkspace('p2a-host-reply-');
  const live = createLiveCordis(workspace);
  const service = await apply(live.ctx, {
    port: 0, discoveryDir: false, allowedWorkspaces: [workspace], peerTools: false,
  });
  const emit = (name, ...args) => {
    for (const listener of live.listeners.get(name) || []) listener(...args);
  };
  try {
    const created = await service.hostAdapter.createSession({ cwd: workspace, preferHost: false });
    assert.equal(created.ok, true);
    const sessionId = created.sessionId;
    const session = { id: sessionId };
    const context = await service.hostAdapter.getContext({ sessionId, workspaceRoot: workspace });
    assert.equal(context.lifecycleAttached, true);
    assert.equal(live.listeners.get('session/event').length, 1);
    emit('session/event', session, { type: 'turn/start', data: {} });
    assert.equal(service.store.getSessionActivity(sessionId).running, true);
    emit('agent/assistant-stream', {agent:{session},frame:{
      type:'chunk',revision:1,chunk:{type:'tool-call-delta',name:'write',argumentsDelta:'hidden'},
    }});
    const legacy = await requestJson(service.url + '/bridge/wait-turn', {
      method:'POST', headers:auth(service.server.clients.agy.readSecret),
      body:{sessionId,timeoutSec:0},
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.timedOut, true);
    assert.equal(legacy.json.phase, 'streaming_tool_call');
    assert.equal(legacy.json.streamedChars, 6);
    assert.doesNotMatch(JSON.stringify(legacy.json), /hidden/);
    const pending = requestJson(service.url + '/bridge/wait', {
      method: 'POST', headers: auth(service.server.clients.codex.readSecret),
      body: { sessionId, sinceSeq: 0, roles: ['assistant'], timeoutMs: 2000 },
    });
    await tick(50);
    emit('session/event', session, {
      type: 'assistant/message', data: { message: { content: [
        { type: 'reasoning', text: 'private' },
        { type: 'text', text: 'DSH_BOOT_WIRING_RECEIVED' },
      ] } },
    });
    emit('session/event', session, { type: 'turn/end', data: {} });
    const reply = await pending;
    assert.equal(reply.status, 200);
    assert.equal(reply.json.replyReceived, true);
    assert.equal(reply.json.messages.length, 1);
    assert.equal(reply.json.messages[0].text, 'DSH_BOOT_WIRING_RECEIVED');
    assert.equal(service.store.getSessionActivity(sessionId).running, false);
  } finally {
    await service.dispose();
  }
  assert.equal(live.listeners.get('session/event').length, 0);
  assert.equal(live.listeners.get('agent/status').length, 0);
});

test('bridge wait stays parked across intermediate progress messages until turn/end', async () => {
  const { workspace } = tempWorkspace('p2a-wait-turn-end-');
  const live = createLiveCordis(workspace);
  const service = await apply(live.ctx, {
    port: 0, discoveryDir: false, allowedWorkspaces: [workspace], peerTools: false,
  });
  const emit = (name, ...args) => {
    for (const listener of live.listeners.get(name) || []) listener(...args);
  };
  try {
    const created = await service.hostAdapter.createSession({ cwd: workspace, preferHost: false });
    const sessionId = created.sessionId;
    const session = { id: sessionId };
    emit('session/event', session, { type: 'turn/start', data: {} });
    let settled = false;
    const pending = requestJson(service.url + '/bridge/wait', {
      method: 'POST', headers: auth(service.server.clients.codex.readSecret),
      body: { sessionId, sinceSeq: 0, roles: ['assistant'], messagesMode: 'final_only', timeoutMs: 2000 },
    }).then((res) => { settled = true; return res; });

    await tick(30);
    emit('session/event', session, {
      type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'PROGRESS_1' }] } },
    });
    await tick(50);
    assert.equal(settled, false, 'wait must not settle on intermediate progress while turn is still running');

    emit('session/event', session, {
      type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'PROGRESS_2' }] } },
    });
    await tick(40);
    assert.equal(settled, false, 'wait must remain parked until turn/end');

    emit('session/event', session, {
      type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'FINAL_TURN_ANSWER' }] } },
    });
    emit('session/event', session, { type: 'turn/end', data: {} });

    const reply = await pending;
    assert.equal(reply.status, 200);
    assert.equal(reply.json.replyReceived, true);
    assert.equal(reply.json.running, false);
    assert.equal(reply.json.messages.length, 1);
    assert.equal(reply.json.messages[0].text, 'FINAL_TURN_ANSWER');
    assert.equal(reply.json.omittedIntermediateCount, 2);
  } finally {
    await service.dispose();
  }
});
