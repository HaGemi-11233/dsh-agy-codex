/**
 * Host-side DSH tools for the unified bridge.
 *
 * Registered into a Cordis context via `ctx.tools.register`. The peer tools are
 * mounted only when their CLI actually exists, and they force the same read-only
 * posture that the HTTP peer routes enforce — a tool call must never be a way to
 * talk the server into a writable peer turn.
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
  agyConsult: 'agy_consult',
  agyReview: 'agy_review',
});

const PEER_TOOL_MATRIX = Object.freeze([
  { name: TOOL_NAMES.codexConsult, provider: 'codex', action: 'consult', title: 'Ask Codex peer for a read-only consult' },
  { name: TOOL_NAMES.codexReview, provider: 'codex', action: 'review', title: 'Run a read-only Codex peer review' },
  { name: TOOL_NAMES.agyConsult, provider: 'agy', action: 'consult', title: 'Ask AGY peer for a read-only consult' },
  { name: TOOL_NAMES.agyReview, provider: 'agy', action: 'review', title: 'Run a read-only AGY peer review' },
]);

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

/** @param {object} entry */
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

/**
 * Register the unified host tools.
 *
 * @param {object|null} ctx Cordis context
 * @param {{
 *   serverHandle?: object, store?: object, ledger?: object,
 *   codexDriver?: object, agyDriver?: object,
 *   exposeUnavailablePeerTools?: boolean,
 *   peerTools?: boolean,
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

  /** @type {Map<string, object>} */
  const tools = new Map();
  const registered = [];
  const skipped = [];

  /** @param {object} definition @returns {boolean} */
  const mount = (definition) => {
    const accepted = registerTool(ctx, definition);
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
      const result = planChunks({
        chunks: args.chunks,
        contract: args.contract,
        maxConcurrency: args.maxConcurrency,
      });
      return result;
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
      if (askId !== '') {
        return store.replyAsk(askId, args.reply ?? args.answer ?? '');
      }
      if (approvalId !== '') {
        return store.resolveApproval(approvalId, args.decision, { reason: asText(args.reason) });
      }
      return { ok: false, code: 'REPLY_TARGET_REQUIRED', error: 'either askId or approvalId is required' };
    },
  });

  // ---- peer tools: mounted only when the CLI is really there -------------
  /** @type {Record<string, object>} */
  const probes = {};
  if (mountPeerTools) {
    for (const entry of PEER_TOOL_MATRIX) {
      const driver = entry.provider === 'codex' ? codexDriver : agyDriver;
      const probe = await probeDriver(driver, entry.provider);
      probes[entry.provider] = probes[entry.provider] || probe;

      if (!probe.available && !exposeUnavailablePeerTools) {
        // Hidden rather than broken: an absent subscription must not look like a bug.
        skipped.push(entry.name);
        continue;
      }

      const definition = {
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

          const roots = typeof store?.listWorkspaces === 'function' ? store.listWorkspaces() : [];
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
      };
      mount(definition);
    }
  } else {
    skipped.push(...PEER_TOOL_MATRIX.map((entry) => entry.name));
  }

  const dispose = () => {
    tools.clear();
  };

  return { ok: true, registered, skipped, probes, tools, dispose };
}

export default { registerUnifiedDshTools, TOOL_NAMES };
