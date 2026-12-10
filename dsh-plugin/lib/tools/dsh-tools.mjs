/**
 * Host-side DSH tools for the unified bridge.
 *
 * Registered into a Cordis context via `ctx.tools.register`. Every definition is
 * shaped for a live Cordis host *and* keeps the unit-test contract:
 *
 *   { name, description, parameters, output: { schema, render }, execute(args) }
 *     -> `execute` resolves to `{ text, data }`
 *   { handler(input) } -> the raw result object (unchanged legacy contract)
 *
 * The peer tools are mounted only when their CLI actually exists, and they force
 * the same read-only posture that the HTTP peer routes enforce — a tool call must
 * never be a way to talk the server into a writable peer turn. The host-controlled
 * hot-resume tools (`codex_run` / `agy_run`) are the only writable-policy surface,
 * and they are still workspace-scoped and credential-path denied.
 *
 * Zero external dependencies; Node >= 22.
 */

import { planChunks } from '../orchestration/chunk-planner.mjs';
import { assertWorkspaceScopedPath } from '../core/security-policy.mjs';

export const TOOL_NAMES = Object.freeze({
  status: 'bridge_status',
  planChunks: 'bridge_plan_chunks',
  usageReport: 'bridge_usage_report',
  inboxReply: 'bridge_inbox_reply',
  codexConsult: 'codex_consult',
  codexReview: 'codex_review',
  codexRun: 'codex_run',
  agyConsult: 'agy_consult',
  agyReview: 'agy_review',
  agyRun: 'agy_run',
});

const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);

const PEER_TOOL_MATRIX = Object.freeze([
  { name: TOOL_NAMES.codexConsult, provider: 'codex', action: 'consult', title: 'Ask Codex peer for a read-only consult' },
  { name: TOOL_NAMES.codexReview, provider: 'codex', action: 'review', title: 'Run a read-only Codex peer review' },
  { name: TOOL_NAMES.agyConsult, provider: 'agy', action: 'consult', title: 'Ask AGY peer for a read-only consult' },
  { name: TOOL_NAMES.agyReview, provider: 'agy', action: 'review', title: 'Run a read-only AGY peer review' },
]);

/**
 * Host-controlled run tools. They take explicit parameters instead of borrowing
 * the caller's turn state, so the host agent stays in control of hot-resume.
 */
const RUN_TOOL_MATRIX = Object.freeze([
  {
    name: TOOL_NAMES.codexRun,
    provider: 'codex',
    title: 'Run a Codex turn with explicit host-controlled parameters (hot-resume by taskId)',
    allowedKeys: Object.freeze(['prompt', 'taskId', 'cwd', 'workspaceRoot', 'sandboxMode', 'timeoutSec', 'model']),
  },
  {
    name: TOOL_NAMES.agyRun,
    provider: 'agy',
    title: 'Run an AGY turn with explicit host-controlled parameters',
    allowedKeys: Object.freeze([
      'prompt',
      'taskId',
      'cwd',
      'workspaceRoot',
      'sandboxMode',
      'timeoutSec',
      'conversationId',
    ]),
  },
]);

/** Cordis output contract shared by every tool. */
const OUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  properties: {
    text: { type: 'string' },
    data: {},
  },
  required: ['text'],
});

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

/** @param {unknown} value @returns {number} */
function asPositiveInt(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.floor(numeric);
}

/** @param {unknown} value @param {readonly string[]} allowed @param {string} fallback */
function asEnum(value, allowed, fallback) {
  const raw = asText(value).trim();
  return allowed.includes(raw) ? raw : fallback;
}

/** @param {unknown} value @param {number} [maxChars] */
function truncateChars(value, maxChars = 8000) {
  const text = asText(value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

/** @param {unknown} value */
function renderData(value) {
  if (typeof value === 'string') return truncateChars(value);
  if (value && typeof value === 'object' && typeof value.text === 'string') return truncateChars(value.text);
  try {
    return truncateChars(JSON.stringify(value ?? '', null, 2));
  } catch {
    return truncateChars(String(value ?? ''));
  }
}

/** Cordis renderer: `(args, value) => content blocks`. */
function renderToolOutput(_args, value) {
  return [{ type: 'text', text: renderData(value) }];
}

/** Wrap a raw handler result into the Cordis `{ text, data }` shape. */
function toToolResult(value) {
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
  return { text: renderData(data), data };
}

/**
 * Attach the live-Cordis half of the contract while leaving `handler` untouched,
 * so the very same definition serves both the host and the p1d style unit tests.
 *
 * @template {object} T
 * @param {T} definition
 * @returns {T}
 */
function withCordisShape(definition) {
  const definition_ = /** @type {any} */ (definition);
  const run = definition_.handler;
  definition_.output = { schema: OUT_SCHEMA, render: renderToolOutput };
  definition_.execute = async (args = {}) => toToolResult(await run(asObject(args)));
  return definition;
}

/**
 * Register one tool across the plausible Cordis signatures: object-form first,
 * then `(name, definition)`. Returns `true` when the host accepted it.
 *
 * @param {object|null} ctx
 * @param {object} definition
 * @returns {boolean}
 */
function registerTool(ctx, definition) {
  const tools = ctx && typeof ctx === 'object' ? ctx.tools : null;
  if (!tools || typeof tools.register !== 'function') return false;
  try {
    tools.register(definition);
    return true;
  } catch {
    /* fall through to the two-argument form */
  }
  try {
    tools.register(definition.name, definition);
    return true;
  } catch {
    return false;
  }
}

/** @param {object|null} driver @param {string} provider */
async function probeDriver(driver, provider) {
  if (!driver || typeof driver.probe !== 'function') {
    return { available: false, provider, reason: 'PEER_UNAVAILABLE' };
  }
  try {
    const result = await driver.probe();
    const normalized = asObject(result);
    return {
      available: normalized.available === true,
      provider,
      binPath: asText(normalized.binPath),
      version: asText(normalized.version),
      ...(normalized.reason ? { reason: asText(normalized.reason) } : {}),
    };
  } catch (error) {
    return {
      available: false,
      provider,
      reason: `PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
    };
  }
}

/**
 * Probe both peer drivers up front.
 *
 * Callers that need a *synchronous* mount (a live Cordis `ctx.inject` callback)
 * precompute this and pass it back in as `deps.probes`: with probes supplied the
 * registration path contains no `await`, so every `tools.register` call lands in
 * the same tick.
 *
 * @param {{ codexDriver?: object|null, agyDriver?: object|null }} [deps]
 * @returns {Promise<{ agy: object, codex: object }>}
 */
export async function probeDrivers(deps = {}) {
  const options = asObject(deps);
  const [agy, codex] = await Promise.all([
    probeDriver(options.agyDriver || null, 'agy'),
    probeDriver(options.codexDriver || null, 'codex'),
  ]);
  return { agy, codex };
}

/** @param {unknown} driver @param {string} provider */
function unavailableResult(driver, provider) {
  return {
    ok: false,
    code: 'PEER_UNAVAILABLE',
    provider,
    error: `${provider} CLI is not available; install it or use the other peer`,
    ...(driver ? {} : { reason: 'driver-not-attached' }),
  };
}

function peerToolSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['cwd', 'prompt'],
    properties: {
      cwd: { type: 'string', description: 'Workspace-relative or absolute workspace root to read from.' },
      prompt: { type: 'string', description: 'The question or review instruction for the peer.' },
      workspaceRoot: { type: 'string', description: 'Registered workspace root (defaults to cwd).' },
      timeoutSec: { type: 'number', description: 'Optional hard timeout in seconds.' },
    },
  };
}

/** @param {object} entry */
function runToolSchema(entry) {
  /** @type {Record<string, object>} */
  const properties = {
    prompt: { type: 'string', description: 'Turn instruction. Required.' },
    taskId: { type: 'string', description: 'Bridge task id: the hot-resume key for warm sessions.' },
    cwd: { type: 'string', description: 'Workspace-scoped working directory (defaults to the registered root).' },
    workspaceRoot: { type: 'string', description: 'Registered workspace root used for the scope check.' },
    sandboxMode: { type: 'string', enum: [...SANDBOX_MODES], description: 'Sandbox mode (default read-only).' },
    timeoutSec: { type: 'number', description: 'Hard timeout in seconds.' },
  };
  if (entry.provider === 'codex') properties.model = { type: 'string', description: 'Optional model override.' };
  else properties.conversationId = { type: 'string', description: 'Optional AGY conversation id to continue.' };
  return { type: 'object', additionalProperties: false, required: ['prompt'], properties };
}

/** @param {object|null} store */
function workspaceRoots(store) {
  if (!store || typeof store.listWorkspaces !== 'function') return [];
  try {
    const roots = store.listWorkspaces();
    return Array.isArray(roots) ? roots.map((root) => asText(root).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** @param {object|null} store */
function defaultWorkspace(store) {
  const roots = workspaceRoots(store);
  return roots.length > 0 ? roots[0] : '';
}

/**
 * Fail closed: every run-tool cwd must resolve inside a registered workspace and
 * must never touch a credential location.
 *
 * @param {string} cwd
 * @param {string[]} roots
 * @returns {{ ok: true, cwd: string } | { ok: false, code: string, error: string }}
 */
function scopeRunTarget(cwd, roots) {
  if (roots.length === 0) {
    return {
      ok: false,
      code: 'WORKSPACE_NOT_ALLOWED',
      error: 'no workspace is registered on this bridge; run tools need a scoped workspace',
    };
  }
  if (cwd === '') {
    return { ok: false, code: 'WORKSPACE_REQUIRED', error: 'cwd is required: no default workspace is registered' };
  }
  const scoped = assertWorkspaceScopedPath(cwd, roots);
  if (!scoped.ok) {
    return { ok: false, code: asText(scoped.code) || 'PATH_OUTSIDE_WORKSPACE', error: asText(scoped.reason) || `path is not scoped: ${cwd}` };
  }
  return { ok: true, cwd };
}

/**
 * Resolve the AGY turn entry point without touching the driver file: the unified
 * driver exposes `consult`/`review` today and may grow a `runTurn` later.
 *
 * @param {object|null} driver
 * @returns {((payload: object) => Promise<object>)|null}
 */
function resolveAgyRun(driver) {
  if (!driver || typeof driver !== 'object') return null;
  if (typeof driver.runTurn === 'function') return (payload) => driver.runTurn(payload);
  if (typeof driver._runPeerTurn === 'function') return (payload) => driver._runPeerTurn(payload, 'consult');
  if (typeof driver.consult === 'function') return (payload) => driver.consult(payload);
  return null;
}

/**
 * Register the unified host tools.
 *
 * @param {object|null} ctx Cordis context (scoped or root)
 * @param {{
 *   serverHandle?: object, store?: object, ledger?: object,
 *   codexDriver?: object, agyDriver?: object,
 *   exposeUnavailablePeerTools?: boolean,
 *   peerTools?: boolean,
 *   probes?: { agy?: object, codex?: object },
 * }} [deps]
 * @returns {Promise<{ ok: boolean, registered: string[], skipped: string[], probes: object, tools: Map<string, object>, dispose: Function }>}
 */
export async function registerUnifiedDshTools(ctx, deps = {}) {
  const options = asObject(deps);
  const serverHandle = options.serverHandle && typeof options.serverHandle === 'object' ? options.serverHandle : null;
  const store = options.store && typeof options.store === 'object' ? options.store : serverHandle?.store || null;
  const ledger = options.ledger && typeof options.ledger === 'object' ? options.ledger : serverHandle?.ledger || null;
  const codexDriver = options.codexDriver || serverHandle?.codexDriver || null;
  const agyDriver = options.agyDriver || serverHandle?.agyDriver || null;
  const exposeUnavailablePeerTools = options.exposeUnavailablePeerTools === true;
  const mountPeerTools = options.peerTools !== false;
  const suppliedProbes = options.probes && typeof options.probes === 'object' ? options.probes : null;

  /** @type {Map<string, object>} */
  const tools = new Map();
  const registered = [];
  const skipped = [];

  /** @param {object} definition @returns {boolean} */
  const mount = (definition) => {
    const accepted = registerTool(ctx, withCordisShape(definition));
    tools.set(definition.name, definition);
    if (accepted) registered.push(definition.name);
    else skipped.push(definition.name);
    return accepted;
  };

  // ---- bridge_status -----------------------------------------------------
  mount({
    name: TOOL_NAMES.status,
    description:
      'Report unified bridge health: bootId, buildId, code freshness, requireServerTicket, per-driver availability, workspaces and inbox counts.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    async handler() {
      if (!serverHandle) {
        return { ok: false, code: 'BRIDGE_NOT_STARTED', error: 'the unified bridge server is not running' };
      }
      const drivers = {
        agy: await probeDriver(agyDriver, 'agy'),
        codex: await probeDriver(codexDriver, 'codex'),
      };
      return {
        ok: true,
        service: serverHandle.service,
        bootId: serverHandle.bootId,
        buildId: serverHandle.buildId,
        stale: serverHandle.stale === true,
        requireServerTicket: serverHandle.requireServerTicket === true,
        url: serverHandle.url,
        port: serverHandle.port,
        drivers,
        workspaces: typeof store?.listWorkspaces === 'function' ? store.listWorkspaces() : [],
        counts: typeof store?.getCounts === 'function' ? store.getCounts() : {},
      };
    },
  });

  // ---- bridge_plan_chunks ------------------------------------------------
  mount({
    name: TOOL_NAMES.planChunks,
    description:
      'Validate a multi-file chunk contract (exclusive ownership, dependencies, cycles) and lay the chunks out into parallel waves.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chunks: { type: 'array', description: 'Chunk list: { chunkId, ownedFiles, readOnlyRefs, verifyCmd, dependsOn }.' },
        maxConcurrency: { type: 'number', description: 'Maximum chunks per wave (default 3).' },
        contract: { type: 'object', description: 'Legacy wrapper: { chunks, maxConcurrency }.' },
      },
    },
    async handler(input) {
      const args = asObject(input);
      return planChunks({
        chunks: args.chunks,
        contract: args.contract,
        maxConcurrency: args.maxConcurrency,
      });
    },
  });

  // ---- bridge_usage_report ----------------------------------------------
  mount({
    name: TOOL_NAMES.usageReport,
    description: 'Summarise five-dimension token usage from the unified ledger (input / cached / uncached / reasoning / output).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: { type: 'string', description: 'Filter by provider (codex / agy).' },
        taskId: { type: 'string', description: 'Filter by bridge task id.' },
        sinceMs: { type: 'number', description: 'Only entries recorded at or after this epoch millisecond.' },
      },
    },
    async handler(input) {
      if (!ledger || typeof ledger.summarize !== 'function') {
        return { ok: false, code: 'LEDGER_UNAVAILABLE', error: 'no unified ledger is attached to this plugin instance' };
      }
      return { ok: true, summary: ledger.summarize(asObject(input)) };
    },
  });

  // ---- bridge_inbox_reply ------------------------------------------------
  mount({
    name: TOOL_NAMES.inboxReply,
    description: 'Answer a pending peer question (askId) or resolve a pending approval (approvalId).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        askId: { type: 'string', description: 'Pending ask id to answer.' },
        reply: { type: 'string', description: 'Answer text for the ask.' },
        approvalId: { type: 'string', description: 'Pending approval id to resolve.' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'Approval decision.' },
        reason: { type: 'string', description: 'Optional approval note.' },
      },
    },
    async handler(input) {
      if (!store) {
        return { ok: false, code: 'STORE_UNAVAILABLE', error: 'no bridge store is attached to this plugin instance' };
      }
      const args = asObject(input);
      const askId = asText(args.askId).trim();
      const approvalId = asText(args.approvalId).trim();
      if (askId !== '') return store.replyAsk(askId, args.reply ?? args.answer ?? '');
      if (approvalId !== '') return store.resolveApproval(approvalId, args.decision, { reason: asText(args.reason) });
      return { ok: false, code: 'REPLY_TARGET_REQUIRED', error: 'either askId or approvalId is required' };
    },
  });

  /** @type {Record<string, object>} */
  const probes = {};

  if (!mountPeerTools) {
    skipped.push(
      ...PEER_TOOL_MATRIX.map((entry) => entry.name),
      ...RUN_TOOL_MATRIX.map((entry) => entry.name),
    );
  } else {
    // Precomputed probes keep this whole block free of `await`, which is what lets
    // a live `ctx.inject(['tools'], cb)` mount synchronously in the same tick.
    if (suppliedProbes) {
      for (const provider of ['agy', 'codex']) {
        const supplied = suppliedProbes[provider];
        probes[provider] = supplied && typeof supplied === 'object'
          ? supplied
          : { available: false, provider, reason: 'PROBE_UNAVAILABLE' };
      }
    } else {
      const live = await probeDrivers({ codexDriver, agyDriver });
      probes.agy = live.agy;
      probes.codex = live.codex;
    }

    // ---- peer tools: mounted only when the CLI is really there -----------
    for (const entry of PEER_TOOL_MATRIX) {
      const driver = entry.provider === 'codex' ? codexDriver : agyDriver;
      const probe = probes[entry.provider];

      if (!probe.available && !exposeUnavailablePeerTools) {
        // Hidden rather than broken: an absent subscription must not look like a bug.
        skipped.push(entry.name);
        continue;
      }

      mount({
        name: entry.name,
        description: `${entry.title}. Hard-locked to sandboxMode=read-only and approvalPolicy=never; it can never write.`,
        parameters: peerToolSchema(),
        inputSchema: peerToolSchema(),
        async handler(input) {
          const args = asObject(input);
          if (!driver || typeof driver[entry.action] !== 'function') return unavailableResult(driver, entry.provider);
          if (!probe.available) return unavailableResult(driver, entry.provider);

          const cwd = asText(args.cwd).trim();
          const prompt = asText(args.prompt).trim();
          if (prompt === '') {
            return { ok: false, code: 'PROMPT_REQUIRED', provider: entry.provider, error: 'prompt is required' };
          }

          const roots = workspaceRoots(store);
          if (cwd !== '' && roots.length > 0) {
            const scoped = assertWorkspaceScopedPath(cwd, roots);
            if (!scoped.ok) {
              return { ok: false, code: scoped.code, provider: entry.provider, error: scoped.reason };
            }
          }

          try {
            return await driver[entry.action]({
              cwd,
              workspaceRoot: asText(args.workspaceRoot).trim() || cwd,
              prompt,
              timeoutSec: args.timeoutSec,
              sandboxMode: 'read-only',
              approvalPolicy: 'never',
              headlessDenyOnAsk: true,
            });
          } catch (error) {
            return {
              ok: false,
              code: asText(error && error.code) || 'PEER_FAILURE',
              provider: entry.provider,
              error: error && error.message ? String(error.message) : String(error),
            };
          }
        },
      });
    }

    // ---- host-controlled run tools: same availability gate ---------------
    for (const entry of RUN_TOOL_MATRIX) {
      const driver = entry.provider === 'codex' ? codexDriver : agyDriver;
      const probe = probes[entry.provider];

      if (!probe.available && !exposeUnavailablePeerTools) {
        skipped.push(entry.name);
        continue;
      }

      mount({
        name: entry.name,
        description: `${entry.title}. Workspace-scoped and credential-path denied; approvalPolicy is forced to never.`,
        parameters: runToolSchema(entry),
        inputSchema: runToolSchema(entry),
        async handler(input) {
          const args = asObject(input);
          if (!driver) return unavailableResult(driver, entry.provider);
          if (!probe.available) return unavailableResult(driver, entry.provider);

          const unexpected = Object.keys(args).filter((key) => !entry.allowedKeys.includes(key));
          if (unexpected.length > 0) {
            return {
              ok: false,
              code: 'UNEXPECTED_PARAMETER',
              provider: entry.provider,
              error: `unexpected parameter(s) for ${entry.name}: ${unexpected.join(', ')}`,
            };
          }

          const prompt = asText(args.prompt);
          if (prompt.trim() === '') {
            return { ok: false, code: 'PROMPT_REQUIRED', provider: entry.provider, error: 'prompt is required' };
          }

          const roots = workspaceRoots(store);
          const requestedCwd =
            asText(args.cwd).trim() || asText(args.workspaceRoot).trim() || defaultWorkspace(store);
          const scoped = scopeRunTarget(requestedCwd, roots);
          if (!scoped.ok) {
            return { ok: false, code: scoped.code, provider: entry.provider, error: scoped.error };
          }

          const timeoutSec = asPositiveInt(args.timeoutSec, 240);
          const sandboxMode = asEnum(args.sandboxMode, SANDBOX_MODES, 'read-only');
          const taskId = asText(args.taskId).trim();
          const workspaceRoot = asText(args.workspaceRoot).trim() || scoped.cwd;

          const payload = {
            prompt,
            cwd: scoped.cwd,
            workspaceRoot,
            taskId,
            sandboxMode,
            timeoutSec,
            approvalPolicy: 'never',
            mode: entry.provider === 'codex' ? 'codex_run' : 'agy_run',
          };
          if (entry.provider === 'codex') {
            payload.model = asText(args.model).trim();
            if (typeof driver.runTurn !== 'function') {
              return {
                ok: false,
                code: 'DRIVER_METHOD_MISSING',
                provider: entry.provider,
                error: 'codex driver has no runTurn()',
              };
            }
            try {
              const result = await driver.runTurn(payload);
              return result && typeof result === 'object' ? result : { ok: true, provider: 'codex', result };
            } catch (error) {
              return {
                ok: false,
                code: asText(error && error.code) || 'PEER_FAILURE',
                provider: entry.provider,
                error: error && error.message ? String(error.message) : String(error),
              };
            }
          }

          const agyRun = resolveAgyRun(driver);
          if (!agyRun) {
            return {
              ok: false,
              code: 'DRIVER_METHOD_MISSING',
              provider: entry.provider,
              error: 'agy driver exposes none of runTurn / _runPeerTurn / consult',
            };
          }
          const conversationId = asText(args.conversationId).trim();
          if (conversationId !== '') payload.conversationId = conversationId;
          try {
            const result = await agyRun(payload);
            return result && typeof result === 'object' ? result : { ok: true, provider: 'agy', result };
          } catch (error) {
            return {
              ok: false,
              code: asText(error && error.code) || 'PEER_FAILURE',
              provider: entry.provider,
              error: error && error.message ? String(error.message) : String(error),
            };
          }
        },
      });
    }
  }

  const dispose = () => {
    tools.clear();
  };

  return { ok: true, registered, skipped, probes, tools, dispose };
}

export default { registerUnifiedDshTools, probeDrivers, TOOL_NAMES };
