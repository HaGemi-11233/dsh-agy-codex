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
import { DSH_MANAGE_ACTIONS, DSH_MANAGE_FIELDS, DSH_MANAGE_HELP } from '../core/dsh-session-management.mjs';
import { assertWorkspaceScopedPath } from '../core/security-policy.mjs';
import { JobRuntime, TERMINAL_JOB_STATUSES } from '../core/job-runtime.mjs';
import { compactResponse, isVerboseResponse } from '../core/sparse-response.mjs';
import { ACTIVE_TASK_STATUSES, computeEffectiveWaitBudget, normalizeWaitOutcome } from '../core/wait-contract.mjs';
import { resolvePeerCallMode } from '../core/tool-catalog.mjs';
import { isPilotEffectiveActive } from '../core/pilot-policy.mjs';
import { readSharedSettings } from '../core/plugin-settings.mjs';
import { resolveSavedDispatchModel } from '../core/model-catalog.mjs';

export const TOOL_NAMES = Object.freeze({
  status: 'bridge_status',
  planChunks: 'bridge_plan_chunks',
  usageReport: 'bridge_usage_report',
  inboxReply: 'bridge_inbox_reply',
  codexConsult: 'codex_consult',
  codexReview: 'codex_review',
  codexRun: 'codex_run',
  codexJobStatus: 'codex_status',
  codexJobWait: 'codex_wait',
  codexJobCancel: 'codex_cancel',
  codexSteer: 'codex_steer',
  agyConsult: 'agy_consult',
  agyReview: 'agy_review',
  agyRun: 'agy_run',
  agyJobStatus: 'agy_status',
  agyJobWait: 'agy_wait',
  agyJobCancel: 'agy_cancel',
  sessionsManage: 'bridge_sessions_manage',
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
    allowedKeys: Object.freeze([
      'prompt',
      'taskId',
      'cwd',
      'workspaceRoot',
      'sandboxMode',
      'timeoutSec',
      'model',
      'async',
      'dshPeerCallMode',
      'requestId',
      'sessionKey',
      'executionTimeoutSec',
    ]),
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
      'model',
      'conversationId',
      'async',
      'dshPeerCallMode',
      'requestId',
      'sessionKey',
      'executionTimeoutSec',
    ]),
  },
]);

/**
 * P0-E/P0-F lifecycle trio per provider. Identical shape on both ends so a host
 * agent never has to remember which vendor it is polling.
 */
const JOB_TOOL_MATRIX = Object.freeze([
  {
    provider: 'codex',
    status: TOOL_NAMES.codexJobStatus,
    wait: TOOL_NAMES.codexJobWait,
    cancel: TOOL_NAMES.codexJobCancel,
  },
  {
    provider: 'agy',
    status: TOOL_NAMES.agyJobStatus,
    wait: TOOL_NAMES.agyJobWait,
    cancel: TOOL_NAMES.agyJobCancel,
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

/**
 * Trusted DSH tool execution identity. `execute(args, exec)` receives the
 * executor-owned `ToolRunContext`; only `exec.agent.id` (the session-backed
 * agent identity) is trusted. Args, cwd, focus or server-global state are never
 * used to guess a caller session.
 *
 * @param {unknown} exec
 * @returns {string}
 */
function trustedCallerSessionId(exec) {
  const context = asObject(exec);
  const agent = asObject(context.agent);
  const session = asObject(agent.session);
  const candidates = [
    agent.id,
    agent.sessionId,
    session.id,
    context.sessionId,
    asObject(context.session).id,
  ];
  for (const candidate of candidates) {
    const text = asText(candidate).trim();
    if (text !== '') return text;
  }
  return '';
}

function jobRecordOf(value) {
  const object = asObject(value);
  return object.job && typeof object.job === 'object' && !Array.isArray(object.job)
    ? object.job
    : object;
}

/**
 * A status/wait/cancel target must belong to the tool's provider and to the
 * trusted caller session recorded at submit. Mismatch never exposes the job.
 *
 * @param {unknown} value
 * @param {string} expectedProvider
 * @param {unknown} exec
 * @param {string} jobId
 * @returns {Record<string, any>}
 */
function authorizeJobAccess(value, expectedProvider, exec, jobId) {
  const record = jobRecordOf(value);
  const envelope = asObject(value);
  const actualProvider = asText(
    record.provider !== undefined ? record.provider : envelope.provider,
  )
    .trim()
    .toLowerCase();
  if (actualProvider !== '' && actualProvider !== expectedProvider) {
    return {
      ok: false,
      code: 'PROVIDER_MISMATCH',
      provider: expectedProvider,
      jobId,
      actualProvider,
      recoverable: false,
      error: `job ${jobId} belongs to provider ${actualProvider}, not ${expectedProvider}`,
    };
  }
  const metadata = asObject(record.metadata !== undefined ? record.metadata : envelope.metadata);
  const owner = asText(
    record.callerSessionId || metadata.callerSessionId || envelope.callerSessionId || '',
  ).trim();
  const callerSessionId = trustedCallerSessionId(exec);
  if (owner !== '' && owner !== callerSessionId) {
    return {
      ok: false,
      code: 'JOB_OWNERSHIP_MISMATCH',
      provider: expectedProvider,
      jobId,
      owner,
      callerSessionId: callerSessionId || null,
      recoverable: false,
      error: `job ${jobId} belongs to another caller session`,
    };
  }
  return { ok: true, record, actualProvider, callerSessionId };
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

/**
 * Compact renderer for the sparse posture: one line of JSON, no pretty-print
 * indentation. The verbose posture keeps the legacy pretty rendering.
 *
 * @param {unknown} value
 * @returns {string}
 */
function renderCompact(value) {
  if (typeof value === 'string') return truncateChars(value);
  try {
    return truncateChars(JSON.stringify(value ?? ''));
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

/** Same envelope as {@link toToolResult}, but with compact (single-line) text. */
function toSparseToolResult(value) {
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
  return { text: renderCompact(data), data };
}

/**
 * Attach the live-Cordis half of the contract while leaving `handler` untouched,
 * so the very same definition serves both the host and the p1d style unit tests.
 *
 * `execute()` is the DSH-model-facing exit: by default it renders the sparsely
 * compacted payload (see `core/sparse-response.mjs`) as single-line JSON. Passing
 * `{ verbose: true }` — or exporting `DSH_BRIDGE_VERBOSE_RESPONSE=1` — restores the
 * full payload with the legacy pretty rendering. `verbose` is transport-level and
 * is stripped before the handler runs, so no tool ever rejects it as an unknown
 * parameter. `handler()` itself keeps returning the raw result object.
 *
 * @template {object} T
 * @param {T} definition
 * @returns {T}
 */
function withCordisShape(definition) {
  const definition_ = /** @type {any} */ (definition);
  const run = definition_.handler;
  definition_.output = { schema: OUT_SCHEMA, render: renderToolOutput };
  definition_.execute = async (args = {}, exec = null) => {
    const requested = asObject(args);
    const verboseRequested = requested.verbose === true;
    let input = requested;
    if (Object.prototype.hasOwnProperty.call(requested, 'verbose')) {
      input = { ...requested };
      delete input.verbose;
    }
    const result = await run(input, exec);
    if (isVerboseResponse({ verbose: verboseRequested })) return toToolResult(result);
    return toSparseToolResult(compactResponse(result, { verbose: false }));
  };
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
    async: {
      type: 'boolean',
      description: 'Launch this turn as a background Job and return a jobId immediately; omit to block.',
    },
    dshPeerCallMode: {
      type: 'string',
      enum: ['sync', 'async_poll', 'async_event'],
      description:
        'D-1 peer call mode. sync blocks; async_poll returns a jobId and only writes the inbox; async_event additionally requests a gated host wake (downgrades to async_poll unless pilots.asyncEventWake is effectiveActive).',
    },
    requestId: { type: 'string', description: 'Idempotency key: the same id + same input reuses one Job.' },
    sessionKey: { type: 'string', description: 'Logical session lock key (one non-terminal Job per key).' },
    executionTimeoutSec: { type: 'number', description: 'Wall-clock budget for the async Job itself.' },
  };
  properties.model = { type: 'string', description: 'Optional model override.' };
  if (entry.provider !== 'codex') {
    properties.conversationId = { type: 'string', description: 'Optional AGY conversation id to continue.' };
  }
  return { type: 'object', additionalProperties: false, required: ['prompt'], properties };
}

/** Shared shape for the status/wait/cancel trio: one job handle. */
function jobToolSchema(extra = {}) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['jobId'],
    properties: {
      jobId: { type: 'string', description: 'Job id returned by an `async: true` call.' },
      ...extra,
    },
  };
}

/** `codex_steer` is deliberately minimal: only jobId + text. */
const STEER_TOOL_KEYS = Object.freeze(['jobId', 'text']);

function steerToolSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'text'],
    properties: {
      jobId: { type: 'string', description: 'Job id returned by an `async: true` call.' },
      text: { type: 'string', description: 'Steer instruction for the active Codex turn.' },
    },
  };
}

function steerOverrideForbidden(key) {
  return [
    'sandbox',
    'sandboxMode',
    'sandbox_mode',
    'sandboxPolicy',
    'approval',
    'approvals',
    'approvalPolicy',
    'approval_policy',
    'model',
    'reasoningEffort',
    'reasoning_effort',
    'effort',
    'threadId',
    'thread_id',
    'turnId',
    'turn_id',
    'cwd',
    'workspaceRoot',
    'mode',
  ].includes(key);
}

/**
 * The steer route enforces active-job ownership, so the host tool rides the
 * consult secret of the client that owns the job (falling back to codex/agy).
 *
 * @param {object|null} serverHandle
 * @param {object|null} runtime
 * @param {string} jobId
 * @returns {string}
 */
function resolveSteerConsultSecret(serverHandle, runtime, jobId) {
  const clients =
    serverHandle && serverHandle.clients && typeof serverHandle.clients === 'object' ? serverHandle.clients : {};
  let owner = '';
  if (runtime && typeof runtime.getActiveJob === 'function') {
    try {
      const active = runtime.getActiveJob(jobId);
      if (active && active.ok === true) owner = asText(active.clientId || active.owner).trim();
    } catch {
      /* fall through to the default consult secret */
    }
  }
  const preferred = owner !== '' && clients[owner] && typeof clients[owner] === 'object' ? clients[owner] : null;
  const fallback =
    clients.codex && typeof clients.codex === 'object'
      ? clients.codex
      : clients.agy && typeof clients.agy === 'object'
        ? clients.agy
        : null;
  const chosen = preferred || fallback;
  return chosen ? asText(chosen.consultSecret).trim() : '';
}

/**
 * POST /bridge/peer/codex/steer with the consult secret. Kept dependency-free
 * (Node's global fetch) and strictly limited to `{ jobId, text }`.
 *
 * @param {object|null} serverHandle
 * @param {string} secret
 * @param {{jobId: string, text: string}} payload
 * @returns {Promise<object>}
 */
async function postCodexSteer(serverHandle, secret, payload) {
  const baseUrl = asText(serverHandle && serverHandle.url).trim();
  if (baseUrl === '') {
    return { ok: false, code: 'BRIDGE_NOT_STARTED', provider: 'codex', error: 'the unified bridge server is not running' };
  }
  let response;
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, '')}/bridge/peer/codex/steer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        'x-bridge-caller-session': asText(
          serverHandle?.callerSessionId ||
            serverHandle?.jobRuntime?.getActiveJob?.(payload.jobId)?.metadata?.callerSessionId ||
            'dsh',
        ).trim() || 'dsh',
      },
      body: JSON.stringify({ jobId: payload.jobId, text: payload.text }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return {
      ok: false,
      code: 'STEER_HTTP_FAILED',
      provider: 'codex',
      error: error && error.message ? String(error.message) : String(error),
    };
  }
  let raw = '';
  try {
    raw = await response.text();
  } catch {
    raw = '';
  }
  let parsed = null;
  try {
    parsed = raw === '' ? null : JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  return {
    ok: false,
    code: 'STEER_HTTP_ERROR',
    provider: 'codex',
    status: response.status,
    error: raw.slice(0, 500),
  };
}

/**
 * Unified wait vocabulary for a *task* status: `still_running` means "poll again",
 * everything else is a P0-D wait outcome.
 *
 * @param {string} taskStatus
 * @returns {string}
 */
function waitStatusForTask(taskStatus) {
  const status = asText(taskStatus).trim();
  if (status === 'completed') return 'completed';
  if (status === 'cancelled') return 'interrupted';
  if (status === 'failed') return 'error';
  if (status === 'orphaned') return 'stalled';
  if (status === 'timed_out') return 'timeout';
  if (TERMINAL_JOB_STATUSES.includes(status)) return 'timeout';
  return 'still_running';
}

/** Lazily created fallback runtime, shared by every tool mount in this process. */
let sharedJobRuntime = null;

/**
 * Resolve the Job kernel: an injected instance wins, then the one the server
 * already built, and only then a lazily created shared instance.
 *
 * @param {object} options registerUnifiedDshTools options
 * @param {object|null} serverHandle
 * @returns {object|null}
 */
function resolveJobRuntime(options, serverHandle) {
  const candidates = [options.jobRuntime, serverHandle?.jobRuntime, sharedJobRuntime];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && typeof candidate.submitJob === 'function') {
      return candidate;
    }
  }
  try {
    const jobsRoot = asText(options.jobsRoot).trim();
    sharedJobRuntime = new JobRuntime(jobsRoot === '' ? {} : { jobsRoot });
    return sharedJobRuntime;
  } catch {
    return null;
  }
}

/**
 * D-1 call-mode normalization on top of the pure catalog helper.
 *
 * - Missing / `async:false` -> `sync`; legacy `async:true` -> `async_poll`.
 * - Only an explicit `async_event` with `pilots.asyncEventWake.effectiveActive`
 *   stays `async_event`; otherwise it downgrades to `async_poll` plus an inbox
 *   reminder (never an error).
 * - Contradictory parameters (for example `async:false` together with
 *   `dshPeerCallMode:'async_event'`) keep `CALL_MODE_CONFLICT`.
 *
 * @param {object} [input]
 * @param {{ isAsyncEventWakeActive?: () => boolean, pilots?: unknown, pilotState?: unknown, settingsView?: { pilots?: unknown } }} [options]
 * @returns {{ ok: true, requestedMode: string, mode: string, fallback: object|null, inboxReminder: boolean } | { ok: false, errorCode: string, message: string }}
 */
export function resolveDshPeerCallMode(input = {}, options = {}) {
  const decision = resolvePeerCallMode(input);
  if (!decision || decision.ok !== true) {
    return {
      ok: false,
      errorCode: asText(decision && decision.errorCode) || 'CALL_MODE_CONFLICT',
      message: asText(decision && decision.message) || 'invalid dshPeerCallMode',
    };
  }
  const requestedMode = decision.mode;
  if (requestedMode !== 'async_event') {
    return {
      ok: true,
      requestedMode,
      mode: requestedMode,
      fallback: null,
      inboxReminder: requestedMode === 'async_poll',
    };
  }

  let active = false;
  try {
    const opts = asObject(options);
    if (typeof opts.isAsyncEventWakeActive === 'function') {
      active = opts.isAsyncEventWakeActive() === true;
    } else {
      const pilots =
        opts.pilots ??
        opts.pilotState ??
        (opts.settingsView && typeof opts.settingsView === 'object' ? opts.settingsView.pilots : null);
      active = isPilotEffectiveActive(pilots, 'asyncEventWake');
    }
  } catch {
    active = false;
  }

  if (active) {
    return { ok: true, requestedMode, mode: 'async_event', fallback: null, inboxReminder: false };
  }
  return {
    ok: true,
    requestedMode,
    mode: 'async_poll',
    fallback: {
      requested: 'async_event',
      effective: 'async_poll',
      code: 'PILOTS_ASYNC_EVENT_WAKE_INACTIVE',
      inboxReminder: true,
    },
    inboxReminder: true,
  };
}

/**
 * Trusted causal context for a newly submitted job. It is derived from the
 * server-side adapter registry only; model-supplied arguments are never read.
 *
 * @param {string} callerSessionId
 * @param {object} options
 */
function trustedCausalContextFor(callerSessionId, options) {
  const session = asText(callerSessionId).trim();
  if (session === '') return null;
  const opts = asObject(options);
  const hostAdapter = opts.hostAdapter && typeof opts.hostAdapter === 'object' ? opts.hostAdapter : null;
  if (hostAdapter && typeof hostAdapter.getTrustedCausalContext === 'function') {
    try {
      const context = hostAdapter.getTrustedCausalContext(session);
      if (context && typeof context === 'object') {
        const chainId = asText(context.causalChainId).trim();
        const hopCount = context.causalHopCount;
        if (chainId !== '' && Number.isInteger(hopCount) && hopCount >= 0) {
          return {
            causalChainId: chainId,
            causalHopCount: hopCount,
            parentJobId: asText(context.parentJobId).trim() || undefined,
            originSessionId: asText(context.originSessionId).trim() || session,
            originTurnId: asText(context.originTurnId).trim() || undefined,
          };
        }
      }
    } catch {
      /* fall through to a fresh server-side chain */
    }
  }
  return { causalChainId: `chain:${session}`, causalHopCount: 0, originSessionId: session };
}

/** @param {object} waited JobRuntime.waitJob result @param {string} provider */
function jobWaitView(waited, provider) {
  const taskStatus =
    asText(waited.taskStatus) ||
    asText(waited.status) ||
    asText(waited.job && waited.job.status) ||
    'unknown';
  const outcome = normalizeWaitOutcome({
    running: ACTIVE_TASK_STATUSES.includes(taskStatus),
    hasReply: taskStatus === 'completed',
    interrupted: taskStatus === 'cancelled',
    error: taskStatus === 'failed' ? { code: 'JOB_FAILED' } : null,
    stalled: taskStatus === 'orphaned',
    timedOut: asText(waited.waitStatus) === 'timeout',
    taskStatus,
  });
  return { ...waited, provider, taskStatus, waitStatus: outcome.waitStatus, isNormalTimeout: outcome.isNormalTimeout };
}

const SESSION_MANAGE_ACTIONS = Object.freeze([
  ...DSH_MANAGE_ACTIONS,
  'list',
  'history',
  'pin',
  'unpin',
  'autoFold',
  'hostArchive',
  'manualTakeover',
]);

function sessionManageToolSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      ...DSH_MANAGE_FIELDS,
      action: {
        type: 'string',
        enum: [...SESSION_MANAGE_ACTIONS],
        description:
          'list/history overview, or pin/unpin/autoFold/hostArchive/manualTakeover a bridge-derived session preference. ' + DSH_MANAGE_HELP,
      },
      sessionId: { type: 'string', description: 'Bridge-derived session id for preference actions.' },
      workspaceRoot: { type: 'string', description: 'Optional workspace filter for list/history.' },
      status: {
        type: 'string',
        description: 'Optional status filter (active/terminal or one exact status) for sessions and dispatch history.',
      },
      value: {
        type: 'boolean',
        description: 'For pin/autoFold/hostArchive/manualTakeover: false undoes the action (default true).',
      },
    },
  };
}

/** @param {object|null} options @param {object|null} serverHandle */
function resolveSessionManager(options, serverHandle) {
  if (options && options.sessionManager && typeof options.sessionManager === 'object') {
    return options.sessionManager;
  }
  if (serverHandle && serverHandle.sessionManager && typeof serverHandle.sessionManager === 'object') {
    return serverHandle.sessionManager;
  }
  return null;
}

/** @param {object|null} store @param {object|null} serverHandle */
function sessionManagerRoots(store, serverHandle) {
  const roots = [];
  const push = (root) => {
    const value = asText(root).trim();
    if (value !== '' && !roots.includes(value)) roots.push(value);
  };
  for (const root of workspaceRoots(store)) push(root);
  if (store && typeof store.listReadonlyRoots === 'function') {
    try {
      for (const root of store.listReadonlyRoots()) push(root);
    } catch {
      /* a disposed store contributes no roots */
    }
  }
  const policy =
    serverHandle && serverHandle.workspacePolicy && typeof serverHandle.workspacePolicy === 'object'
      ? serverHandle.workspacePolicy
      : null;
  if (policy) {
    if (typeof policy.listExecRoots === 'function') {
      try {
        for (const root of policy.listExecRoots()) push(root);
      } catch {
        /* policy roots degrade to the store view */
      }
    }
    if (typeof policy.listReadonlyRoots === 'function') {
      try {
        for (const root of policy.listReadonlyRoots()) push(root);
      } catch {
        /* policy roots degrade to the store view */
      }
    }
  }
  return roots;
}

function storeSessionSnapshots(store) {
  if (!store || typeof store.listSessions !== 'function') return [];
  try {
    const value = store.listSessions({ compact: false, limit: 1_000_000 });
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.sessions)) return value.sessions;
  } catch {
    /* degrade to an empty overview */
  }
  return [];
}

function syncDshSessionManager(manager, store, serverHandle, runtime) {
  for (const root of sessionManagerRoots(store, serverHandle)) manager.registerWorkspaceRoot(root);
  for (const entry of storeSessionSnapshots(store)) {
    if (!entry || typeof entry !== 'object') continue;
    const sessionId = asText(entry.sessionId).trim();
    if (sessionId === '') continue;
    try {
      manager.upsertSession({
        sessionId,
        provider: asText(entry.clientId).trim() || 'dsh',
        cwd: asText(entry.cwd).trim() || asText(entry.workspaceRoot).trim(),
        workspaceRoot: asText(entry.workspaceRoot).trim(),
        title: asText(entry.title),
      });
      const status = entry.running === true ? 'running' : 'completed';
      const progress =
        entry.running === true
          ? {
              phase: asText(entry.phase).trim() || null,
              activeToolName: asText(entry.activeToolName).trim() || null,
            }
          : {};
      const snapshot = typeof manager.getSession === 'function' ? manager.getSession(sessionId) : null;
      const sameStatus = snapshot && snapshot.lastStatus === status;
      const sameProgress = snapshot && JSON.stringify(snapshot.progress) === JSON.stringify(progress);
      const sameActivity = snapshot && snapshot.lastActivityAt === entry.updatedAt;
      if (!sameStatus || !sameProgress || !sameActivity) {
        manager.recordMachineActivity(sessionId, {
          status,
          running: status === 'running',
          progress,
          ...(Number.isFinite(entry.updatedAt) ? { at: entry.updatedAt } : {}),
        });
      }
    } catch {
      /* one malformed session must not break the overview */
    }
  }
  if (runtime && typeof runtime.listJobs === 'function') {
    try {
      manager.syncDispatchHistory(runtime);
    } catch {
      /* dispatch history sync is best-effort */
    }
  }
}

function filterSessionByStatus(sessions, status) {
  if (status === '' || status === 'all') return sessions;
  return sessions.filter((item) => {
    if (status === 'active') return item.lastStatus === 'running' || item.attentionState?.running === true;
    if (status === 'terminal') return item.lastStatus !== 'running';
    return item.lastStatus === status;
  });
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

  // ---- bridge_sessions_manage ---------------------------------------------
  mount({
    name: TOOL_NAMES.sessionsManage,
    description:
      'Inspect bridge workspace groups, sessions and DSH -> AGY/Codex dispatch history (progress, result refs, caller session), or control a bridge-derived session: pin/unpin, autoFold, hostArchive (hide/show in host) and manualTakeover. ' + DSH_MANAGE_HELP,
    parameters: sessionManageToolSchema(),
    inputSchema: sessionManageToolSchema(),
    async handler(input, exec) {
      const args = asObject(input);
      const action = asText(args.action).trim() || 'list';
      if (!SESSION_MANAGE_ACTIONS.includes(action)) {
        return { ok: false, code: 'INVALID_ACTION', error: `unsupported session action: ${action}` };
      }
      if (DSH_MANAGE_ACTIONS.includes(action)) {
        const manager = serverHandle?.dshSessions;
        if (!manager) return { ok: false, code: 'SESSION_MANAGER_UNAVAILABLE', error: '会话管理尚未启动。' };
        const current = asText(exec?.agent?.session?.id).trim() || trustedCallerSessionId(exec);
        return manager.fromHost({ ...args, action }, current, exec?.signal);
      }
      const sessionManager = resolveSessionManager(options, serverHandle);
      if (!sessionManager) {
        return {
          ok: false,
          code: 'SESSION_MANAGER_UNAVAILABLE',
          error: 'no BridgeSessionManager is attached to this tool mount',
        };
      }
      const sessionId = asText(args.sessionId).trim();
      if (action !== 'list' && action !== 'history') {
        if (sessionId === '') {
          return { ok: false, code: 'SESSION_ID_REQUIRED', error: 'sessionId is required' };
        }
        const value = args.value === false ? false : true;
        const displayPreference =
          action === 'pin'
            ? sessionManager.pin(sessionId, value)
            : action === 'unpin'
              ? sessionManager.pin(sessionId, false)
              : action === 'autoFold'
                ? sessionManager.setAutoFold(sessionId, value)
                : action === 'hostArchive'
                  ? sessionManager.setHostArchived(sessionId, value)
                  : sessionManager.markManualTakeover(sessionId, value);
        return { ok: true, sessionId, displayPreference };
      }

      const runtimeCandidates = [options.jobRuntime, serverHandle?.jobRuntime];
      const runtime =
        runtimeCandidates.find((candidate) => candidate && typeof candidate.listJobs === 'function') || null;
      syncDshSessionManager(sessionManager, store, serverHandle, runtime);

      const workspaceRoot = asText(args.workspaceRoot).trim();
      const status = asText(args.status).trim().toLowerCase();
      const allSessions = sessionManager.listSessions(workspaceRoot !== '' ? { workspaceRoot } : {});
      const sessions = filterSessionByStatus(allSessions, status);
      const dispatchHistory = sessionManager.listDispatchHistory({
        ...(workspaceRoot !== '' ? { workspaceRoot } : {}),
        ...(status !== '' && status !== 'all' ? { status } : {}),
      });
      const allGroups = sessionManager.listWorkspaceGroups();
      let groups = allGroups;
      if (workspaceRoot !== '') {
        const ids = new Set(sessions.map((item) => item.sessionId));
        groups = allGroups
          .map((group) => ({
            ...group,
            sessionIds: group.sessionIds.filter((id) => ids.has(id)),
            sessions: group.sessions.filter((item) => ids.has(item.sessionId)),
          }))
          .filter((group) => group.sessionIds.length > 0);
      }
      const authorizedRoots =
        workspaceRoot !== '' ? [workspaceRoot] : sessionManagerRoots(store, serverHandle);
      return {
        ok: true,
        groups,
        sessions,
        dispatchHistory,
        attentionAlerts: sessionManager.buildAttentionAlerts(authorizedRoots),
      };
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
        async handler(input, exec) {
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
          const requested = asText(args.model).trim();
          const { model } = resolveSavedDispatchModel({
            model: requested,
            target: entry.provider,
            settings: requested ? null : readSharedSettings({ settingsPath: options.settingsPath }),
          });
          const conversationId = entry.provider === 'codex' ? '' : asText(args.conversationId).trim();
          const callerSessionId = trustedCallerSessionId(exec);
          const modeDecision = resolveDshPeerCallMode(args, options);
          if (modeDecision.ok !== true) {
            return {
              ok: false,
              code: modeDecision.errorCode,
              provider: entry.provider,
              error: modeDecision.message,
            };
          }
          const requestedCallMode = modeDecision.requestedMode;
          const callMode = modeDecision.mode;
          const autoWakeAllowed = callMode === 'async_event' && callerSessionId !== '';
          const trustedCausalContext = trustedCausalContextFor(callerSessionId, options);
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
          if (model) payload.model = model;
          if (conversationId !== '') payload.conversationId = conversationId;

          /**
           * One provider turn. `extra` only ever carries the Job signal/handle,
           * so the async path sends byte-identical payloads to the sync path.
           */
          const invokeTurn = async (extra = {}) => {
            const turnPayload = { ...payload, ...extra };
            if (entry.provider === 'codex') {
              if (typeof driver.runTurn !== 'function') {
                const failure = new Error('codex driver has no runTurn()');
                failure.code = 'DRIVER_METHOD_MISSING';
                throw failure;
              }
              return driver.runTurn(turnPayload);
            }
            const agyRun = resolveAgyRun(driver);
            if (!agyRun) {
              const failure = new Error('agy driver exposes none of runTurn / _runPeerTurn / consult');
              failure.code = 'DRIVER_METHOD_MISSING';
              throw failure;
            }
            return agyRun(turnPayload);
          };

          // ---- P0-E/P0-F: async_poll / async_event hand the turn to the kernel ----
          if (callMode !== 'sync') {
            const runtime = resolveJobRuntime(options, serverHandle);
            if (!runtime || typeof runtime.submitJob !== 'function') {
              return {
                ok: false,
                code: 'JOB_RUNTIME_UNAVAILABLE',
                provider: entry.provider,
                error: 'no JobRuntime is attached to this tool mount',
              };
            }
            const executionTimeoutSec = Number(args.executionTimeoutSec);
            const rawStall = args.stallTimeoutSec;
            const explicitStall =
              rawStall !== undefined && rawStall !== null && rawStall !== '' && Number.isFinite(Number(rawStall)) && Number(rawStall) >= 0
                ? Number(rawStall)
                : null;
            const budgets = {};
            if (Number.isFinite(executionTimeoutSec) && executionTimeoutSec > 0) {
              budgets.executionTimeoutSec = executionTimeoutSec;
            }
            if (explicitStall !== null) {
              budgets.stallTimeoutSec = explicitStall;
            } else if (entry.provider === 'codex') {
              budgets.stallTimeoutSec = 240;
            }
            const requestId = asText(args.requestId).trim();
            const submitted = runtime.submitJob({
              provider: entry.provider,
              action: entry.provider === 'codex' ? 'codex_run' : 'agy_run',
              workspaceRoot,
              model: model || undefined,
              taskId: taskId || undefined,
              sandboxMode,
              approvalPolicy: 'never',
              ...(conversationId !== '' ? { conversationId } : {}),
              callerSessionId: callerSessionId || undefined,
              autoWakeAllowed,
              dshPeerCallMode: callMode,
              autoWakeAuthorized: callMode === 'async_event',
              ...(trustedCausalContext ? { trustedCausalContext } : {}),
              sessionKey: asText(args.sessionKey).trim() || undefined,
              requestId: requestId === '' ? undefined : requestId,
              prompt,
              metadata: {
                source: 'dsh-tools',
                tool: entry.name,
                sandboxMode,
                taskId,
                dshPeerCallMode: callMode,
                ...(model !== '' ? { model } : {}),
                ...(callerSessionId !== '' ? { callerSessionId } : {}),
                autoWakeAllowed,
              },
              ...(Object.keys(budgets).length > 0 ? { budgets } : {}),
              run: (jobCtx) =>
                invokeTurn({
                  signal: jobCtx.signal,
                  jobId: jobCtx.jobId,
                  registerPid: jobCtx.registerPid,
                }),
            });
            if (!submitted || submitted.ok !== true) {
              const code = asText(submitted && submitted.code) || 'SUBMIT_FAILED';
              return {
                ...(submitted && typeof submitted === 'object' ? submitted : {}),
                ok: false,
                provider: entry.provider,
                code,
                requestId: asText(submitted && submitted.requestId) || (requestId === '' ? null : requestId),
                dshPeerCallMode: callMode,
                requestedPeerCallMode: requestedCallMode,
                callModeFallback: modeDecision.fallback || null,
                inboxReminder: modeDecision.inboxReminder === true,
                error: asText(submitted && submitted.detail) || 'async submit failed',
              };
            }
            const taskStatus = asText(submitted.status) || 'queued';
            return {
              ok: true,
              async: true,
              dshPeerCallMode: callMode,
              requestedPeerCallMode: requestedCallMode,
              callModeFallback: modeDecision.fallback || null,
              inboxReminder: modeDecision.inboxReminder === true,
              provider: entry.provider,
              jobId: submitted.jobId,
              requestId: asText(submitted.requestId) || null,
              reused: submitted.reused === true,
              callerSessionId: asText(submitted.callerSessionId) || callerSessionId || null,
              autoWakeAllowed: submitted.autoWakeAllowed === true,
              taskStatus,
              waitStatus: waitStatusForTask(taskStatus),
              job: submitted.job,
              resultPath: asText(submitted.resultPath) || null,
            };
          }

          try {
            const result = options.bridgePanel
              ? await options.bridgePanel.track({
                provider: entry.provider, session: callerSessionId, thread: conversationId, prompt, cwd: scoped.cwd, model,
              }, invokeTurn)
              : await invokeTurn();
            return {
              ...(result && typeof result === 'object' ? result : { ok: true, provider: entry.provider, result }),
              dshPeerCallMode: callMode,
              requestedPeerCallMode: requestedCallMode,
              callModeFallback: modeDecision.fallback || null,
              inboxReminder: false,
            };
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

    // ---- P0-E/P0-F lifecycle trio: status / wait / cancel ----------------
    for (const entry of JOB_TOOL_MATRIX) {
      const driver = entry.provider === 'codex' ? codexDriver : agyDriver;
      const probe = probes[entry.provider];

      if (!probe.available && !exposeUnavailablePeerTools) {
        skipped.push(entry.status, entry.wait, entry.cancel);
        continue;
      }

      mount({
        name: entry.status,
        description: `Report the true status of one ${entry.provider} async job (shared JobRuntime first, legacy in-driver consult jobs second).`,
        parameters: jobToolSchema(),
        inputSchema: jobToolSchema(),
        async handler(input, exec) {
          const args = asObject(input);
          const jobId = asText(args.jobId).trim();
          if (jobId === '') {
            return { ok: false, code: 'JOB_ID_REQUIRED', provider: entry.provider, error: 'jobId is required' };
          }
          const runtime = resolveJobRuntime(options, serverHandle);
          const found = runtime ? runtime.getJob(jobId) : null;
          if (found && found.ok === true) {
            const access = authorizeJobAccess(found, entry.provider, exec, jobId);
            if (!access.ok) return access;
            const taskStatus = asText(found.status) || 'queued';
            return { ...found, provider: entry.provider, jobId, taskStatus, waitStatus: waitStatusForTask(taskStatus) };
          }
          if (driver && typeof driver.getConsultJob === 'function') {
            try {
              const legacy = driver.getConsultJob(jobId);
              if (legacy && legacy.ok !== false) {
                const access = authorizeJobAccess(legacy, entry.provider, exec, jobId);
                if (!access.ok) return access;
                return legacy;
              }
            } catch {
              /* fall through to JOB_NOT_FOUND */
            }
          }
          return { ok: false, code: 'JOB_NOT_FOUND', provider: entry.provider, jobId };
        },
      });

      mount({
        name: entry.wait,
        description: `Block up to \`timeoutMs\` on one ${entry.provider} async job. A timeout never cancels the job; the budget and both statuses are returned.`,
        parameters: jobToolSchema({
          timeoutMs: { type: 'number', description: 'How long to block, in milliseconds (floored at 1000).' },
          timeoutSec: { type: 'number', description: 'Same budget in seconds.' },
        }),
        inputSchema: jobToolSchema({
          timeoutMs: { type: 'number', description: 'How long to block, in milliseconds (floored at 1000).' },
          timeoutSec: { type: 'number', description: 'Same budget in seconds.' },
        }),
        async handler(input, exec) {
          const args = asObject(input);
          const jobId = asText(args.jobId).trim();
          if (jobId === '') {
            return { ok: false, code: 'JOB_ID_REQUIRED', provider: entry.provider, error: 'jobId is required' };
          }
          const runtime = resolveJobRuntime(options, serverHandle);
          if (!runtime || typeof runtime.waitJob !== 'function') {
            return {
              ok: false,
              code: 'JOB_RUNTIME_UNAVAILABLE',
              provider: entry.provider,
              error: 'no JobRuntime is attached to this tool mount',
            };
          }
          if (typeof runtime.getJob === 'function') {
            const target = runtime.getJob(jobId, { includePrompt: false });
            if (target && target.ok === true) {
              const access = authorizeJobAccess(target, entry.provider, exec, jobId);
              if (!access.ok) return access;
            }
          }

          const budget = computeEffectiveWaitBudget({
            caller: 'dsh',
            ...(args.timeoutMs !== undefined && args.timeoutMs !== null
              ? { requestedWaitMs: args.timeoutMs }
              : args.timeoutSec !== undefined
                ? { requestedWaitSec: args.timeoutSec }
                : {}),
          });

          let waited;
          try {
            waited = await runtime.waitJob(jobId, { timeoutMs: budget.effectiveWaitMs });
          } catch (error) {
            return {
              ok: false,
              code: asText(error && error.code) || 'JOB_WAIT_FAILED',
              provider: entry.provider,
              jobId,
              error: error && error.message ? String(error.message) : String(error),
            };
          }
          if (!waited || waited.ok !== true) {
            return {
              ...(waited && typeof waited === 'object' ? waited : {}),
              ok: false,
              code: asText(waited && waited.code) || 'JOB_WAIT_FAILED',
              provider: entry.provider,
              jobId,
            };
          }

          const view = jobWaitView(waited, entry.provider);
          return {
            ...view,
            jobId,
            requestedWaitMs: budget.requestedWaitMs,
            effectiveWaitMs: budget.effectiveWaitMs,
            clamped: budget.clamped,
            clampReason: budget.clampReason,
          };
        },
      });

      mount({
        name: entry.cancel,
        description: `Cancel one ${entry.provider} async job: abort it, kill only its registered PIDs and release its session/thread locks.`,
        parameters: jobToolSchema({ reason: { type: 'string', description: 'Optional cancel reason.' } }),
        inputSchema: jobToolSchema({ reason: { type: 'string', description: 'Optional cancel reason.' } }),
        async handler(input, exec) {
          const args = asObject(input);
          const jobId = asText(args.jobId).trim();
          if (jobId === '') {
            return { ok: false, code: 'JOB_ID_REQUIRED', provider: entry.provider, error: 'jobId is required' };
          }
          const runtime = resolveJobRuntime(options, serverHandle);
          if (!runtime || typeof runtime.cancelJob !== 'function') {
            return {
              ok: false,
              code: 'JOB_RUNTIME_UNAVAILABLE',
              provider: entry.provider,
              error: 'no JobRuntime is attached to this tool mount',
            };
          }
          if (typeof runtime.getJob === 'function') {
            const target = runtime.getJob(jobId, { includePrompt: false });
            if (target && target.ok === true) {
              const access = authorizeJobAccess(target, entry.provider, exec, jobId);
              if (!access.ok) return access;
            }
          }
          const result = runtime.cancelJob(jobId, {
            reason: asText(args.reason).trim() || `${entry.provider}_cancel`,
          });
          if (!result || result.ok !== true) {
            return {
              ...(result && typeof result === 'object' ? result : {}),
              ok: false,
              code: asText(result && result.code) || 'CANCEL_FAILED',
              provider: entry.provider,
              jobId,
            };
          }
          const taskStatus = asText(result.status) || 'cancelled';
          return {
            ...result,
            provider: entry.provider,
            jobId,
            taskStatus,
            waitStatus: waitStatusForTask(taskStatus),
          };
        },
      });
    }

    // ---- Wave 2: codex_steer (consult-scope HTTP route) ------------------
    if (!probes.codex.available && !exposeUnavailablePeerTools) {
      skipped.push(TOOL_NAMES.codexSteer);
    } else {
      mount({
        name: TOOL_NAMES.codexSteer,
        description:
          'Steer the active turn of one running async Codex consult/review job via POST /bridge/peer/codex/steer (consult secret; read-only/never). Accepts only jobId and text.',
        parameters: steerToolSchema(),
        inputSchema: steerToolSchema(),
        async handler(input) {
          const args = asObject(input);
          const unexpected = Object.keys(args).filter((key) => !STEER_TOOL_KEYS.includes(key));
          if (unexpected.length > 0) {
            const forbidden = unexpected.find((key) => steerOverrideForbidden(key));
            return {
              ok: false,
              code: forbidden ? 'STEER_OVERRIDE_FORBIDDEN' : 'UNEXPECTED_PARAMETER',
              provider: 'codex',
              parameter: forbidden || unexpected[0],
              error: forbidden
                ? `steer cannot override ${forbidden}; the active turn keeps its read-only/never policy`
                : `codex_steer only accepts jobId and text (got: ${unexpected.join(', ')})`,
            };
          }
          const jobId = asText(args.jobId).trim();
          if (jobId === '') {
            return { ok: false, code: 'JOB_ID_REQUIRED', provider: 'codex', error: 'jobId is required' };
          }
          const text = asText(args.text);
          if (text.trim() === '') {
            return { ok: false, code: 'TEXT_REQUIRED', provider: 'codex', jobId, error: 'text is required' };
          }
          if (!probes.codex.available) return unavailableResult(codexDriver, 'codex');
          const runtime = resolveJobRuntime(options, serverHandle);
          const secret = resolveSteerConsultSecret(serverHandle, runtime, jobId);
          if (secret === '') {
            return {
              ok: false,
              code: 'STEER_SECRET_UNAVAILABLE',
              provider: 'codex',
              jobId,
              error: 'no consult secret is available for the bridge',
            };
          }
          const result = await postCodexSteer(serverHandle, secret, { jobId, text });
          const payload = result && typeof result === 'object' ? result : { ok: false, code: 'STEER_FAILED' };
          return { ...payload, provider: 'codex', jobId };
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
