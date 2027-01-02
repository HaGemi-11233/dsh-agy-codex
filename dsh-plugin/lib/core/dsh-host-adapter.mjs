import { createProgressSink } from './host-progress.mjs';
/**
 * dsh-host-adapter.mjs -- Cordis host bridge for `@local/dsh-agy-codex`.
 *
 * The fused bridge keeps an in-memory `BridgeStore` as its source of truth. This
 * adapter is the thin layer that also drives the real DSH host, so a session created
 * by AGY or Codex shows up in the desktop session list and host text can be read back:
 *
 *   workspaceRegistry  -> resolveByPath / list / create
 *   sessionController  -> create / prompt / (cancel|abort|interrupt|...)
 *   sessionQuery       -> readSession / listSessions
 *   agents             -> get (cancel fallback only)
 *   approval           -> setPolicy        (default `ask`)
 *   permissionPresets  -> set              (default `workspace-write`)
 *
 * Design rules:
 *  - **Every host capability is optional.** When a service is missing (plain unit
 *    tests, a stripped profile) each method degrades to the in-memory store and
 *    reports `degraded: true` instead of throwing.
 *  - **No `agent.inject()`.** Steering uses sessionController.prompt with the full message.
 *    This list is enforced by a name filter, not by
 *    convention, because inject bypasses the host's own turn accounting.
 *  - **Cross-workspace isolation is not delegated.** `quoteSession` forwards the
 *    claimed workspace root to the store and returns `SESSION_WORKSPACE_MISMATCH`
 *    verbatim; the host fallback repeats the same boundary check.
 *  - Failures downgrade, they never abort a bridge: a broken host must not take the
 *    memory path down with it.
 *
 * Zero external dependencies; Node.js >= 22 built-ins only.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BridgeStore } from './bridge-store.mjs';
import { isPathWithinRoot, pathComparisonKey, resolveCanonicalPath } from './workspace-policy.mjs';
import {
  DEFAULT_CALLBACK_LEASE_MS,
  MAX_AUTO_WAKE_HOPS,
  RATE_LIMIT_WINDOW_MS,
  COALESCE_WINDOW_MS,
  MAX_COALESCE_EVENTS,
  MAX_SUMMARY_BYTES,
  evaluateCausalWakeEligibility,
} from './callback-delivery.mjs';

const DEFAULT_PERMISSION_PRESET = 'workspace-write';
const DEFAULT_APPROVAL_POLICY = 'ask';

const CREATE_TIMEOUT_MS = 20_000;
const PROMPT_TIMEOUT_MS = 20_000;
const CANCEL_TIMEOUT_MS = 8_000;
const LIST_TIMEOUT_MS = 4_000;
const POLICY_TIMEOUT_MS = 4_000;

const DEFAULT_HOST_MESSAGES = 20;
const MAX_HOST_MESSAGES = 200;
const DEFAULT_QUOTE_BYTES = 8000;
const MAX_QUOTE_BYTES = 16_384;

/** D-1 active-wake hard limits. Every value is a floor, never a courtesy. */
const AUTO_WAKE_TURN_SETTLE_MS = 3000;
const AUTO_WAKE_KEYSTROKE_QUIET_MS = 5000;
const AUTO_WAKE_COMPOSER_SAMPLE_MAX_AGE_MS = 500;
export const AUTO_WAKE_GATE_LIMITS = Object.freeze({
  turnSettleMs: AUTO_WAKE_TURN_SETTLE_MS,
  keystrokeQuietMs: AUTO_WAKE_KEYSTROKE_QUIET_MS,
  composerSampleMaxAgeMs: AUTO_WAKE_COMPOSER_SAMPLE_MAX_AGE_MS,
  maxAutoWakeHops: MAX_AUTO_WAKE_HOPS,
  rateLimitWindowMs: RATE_LIMIT_WINDOW_MS,
  coalesceWindowMs: COALESCE_WINDOW_MS,
  maxCoalesceEvents: MAX_COALESCE_EVENTS,
  maxSummaryBytes: MAX_SUMMARY_BYTES,
});

/** @param {unknown} value @returns {number|null} */
function finiteMillis(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : null;
}

/**
 * Three-valued run state: only `idle` can ever be woken; `running`, unknown
 * and missing values are all treated as not idle.
 *
 * @param {unknown} value
 * @returns {'idle'|'running'|'unknown'}
 */
function normalizeWakeRunState(value) {
  const state = asText(value).trim().toLowerCase();
  if (state === 'idle' || state === 'run_state_idle') return 'idle';
  if (state === 'running' || state === 'run_state_running' || state === 'busy' || state === 'queued') return 'running';
  return 'unknown';
}

/** Stable session + workspace bucket key for the 1500ms coalescing window. */
function wakeBucketKey(callerSessionId, workspaceRoot) {
  const session = asText(callerSessionId).trim();
  let workspace = asText(workspaceRoot).trim();
  if (workspace !== '') {
    const resolved = path.resolve(workspace).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    workspace = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
  return `${session}\u0000${workspace}`;
}

/**
 * Gate 1 — the caller must be the single real active session, strictly idle,
 * settled for at least 3000ms after a trusted turn_end, with no pending
 * approvals or questions. Unknown state never passes.
 */
function evaluateIdleGate(event, evidence, now, limits) {
  const callerSessionId = asText(event.callerSessionId).trim();
  if (callerSessionId === '') {
    return { ok: false, code: 'CALLER_SESSION_MISSING', message: 'callerSessionId is required for active wake' };
  }
  const activeSessionId = asText(evidence.activeSessionId).trim();
  if (activeSessionId === '' || callerSessionId !== activeSessionId) {
    return { ok: false, code: 'SESSION_NOT_ACTIVE', message: 'caller session is not the active session' };
  }
  const runState = normalizeWakeRunState(evidence.runState);
  if (runState !== 'idle') {
    return {
      ok: false,
      code: 'RUN_STATE_NOT_IDLE',
      message: `runState must be idle (got ${asText(evidence.runState) || 'unknown'})`,
    };
  }
  const approvals = evidence.pendingApprovals;
  const questions = evidence.pendingQuestions;
  if (
    !Number.isInteger(approvals) ||
    !Number.isInteger(questions) ||
    approvals < 0 ||
    questions < 0
  ) {
    return { ok: false, code: 'PENDING_INTERACTIONS', message: 'pending approval/question counts are unknown (fail closed)' };
  }
  if (approvals > 0 || questions > 0) {
    return { ok: false, code: 'PENDING_INTERACTIONS', message: 'the session still has a pending approval or question' };
  }
  const turnEndedAt = finiteMillis(evidence.turnEndedAt);
  if (turnEndedAt === null) {
    return { ok: false, code: 'TURN_END_MISSING', message: 'a trusted turn_end timestamp is required' };
  }
  const settledFor = now - turnEndedAt;
  if (settledFor < 0 || settledFor < limits.turnSettleMs) {
    return {
      ok: false,
      code: 'TURN_NOT_SETTLED',
      message: `turn_end age ${settledFor}ms is below the ${limits.turnSettleMs}ms settle floor`,
    };
  }
  return { ok: true, code: 'OK' };
}

/**
 * Gate 2 — host-provided ComposerActivitySnapshot and a conditional-delivery
 * path (`promptIfIdle`) or atomic revision recheck. Missing probe data stays
 * unverified and therefore blocks.
 */
function evaluateComposerGate(evidence, now, limits) {
  const composer = evidence.composerActivity;
  if (!composer || typeof composer !== 'object' || Array.isArray(composer)) {
    return {
      ok: false,
      code: 'COMPOSER_PROBE_MISSING',
      verification: 'unverified',
      message: 'host did not provide a ComposerActivitySnapshot',
    };
  }
  const sampledAt = finiteMillis(composer.sampledAt);
  if (sampledAt === null) {
    return {
      ok: false,
      code: 'COMPOSER_SNAPSHOT_STALE',
      verification: 'unverified',
      message: 'composer snapshot has no sampling timestamp',
    };
  }
  const sampleAge = now - sampledAt;
  if (sampleAge < 0 || sampleAge > limits.composerSampleMaxAgeMs) {
    return {
      ok: false,
      code: 'COMPOSER_SNAPSHOT_STALE',
      verification: 'unverified',
      message: `composer snapshot age ${sampleAge}ms exceeds ${limits.composerSampleMaxAgeMs}ms`,
    };
  }
  if (composer.composerDirty !== false) {
    return {
      ok: false,
      code: composer.composerDirty === true ? 'COMPOSER_DIRTY' : 'COMPOSER_PROBE_INCOMPLETE',
      verification: 'unverified',
      message: 'composer must be provably clean',
    };
  }
  if (composer.isComposing !== false) {
    return {
      ok: false,
      code: composer.isComposing === true ? 'COMPOSER_COMPOSING' : 'COMPOSER_PROBE_INCOMPLETE',
      verification: 'unverified',
      message: 'composer must not be composing',
    };
  }
  const lastKeystrokeAt = finiteMillis(composer.lastKeystrokeAt);
  if (lastKeystrokeAt === null) {
    return {
      ok: false,
      code: 'COMPOSER_KEYSTROKE_UNKNOWN',
      verification: 'unverified',
      message: 'lastKeystrokeAt is required',
    };
  }
  const quietFor = now - lastKeystrokeAt;
  if (quietFor < 0 || quietFor < limits.keystrokeQuietMs) {
    return {
      ok: false,
      code: 'COMPOSER_KEYSTROKE_TOO_RECENT',
      verification: 'unverified',
      message: `last keystroke was ${quietFor}ms ago (needs ${limits.keystrokeQuietMs}ms)`,
    };
  }
  if (composer.windowFocused !== true) {
    return {
      ok: false,
      code: 'WINDOW_NOT_FOCUSED',
      verification: 'unverified',
      message: 'window is not focused',
    };
  }
  if (composer.userPresent !== true) {
    return {
      ok: false,
      code: 'USER_NOT_PRESENT',
      verification: 'unverified',
      message: 'user presence is not confirmed',
    };
  }
  const promptIfIdle = typeof evidence.promptIfIdle === 'function' ? evidence.promptIfIdle : null;
  const expectedRevision = finiteMillis(evidence.expectedActivityRevision);
  if (!promptIfIdle && expectedRevision === null) {
    return {
      ok: false,
      code: 'PROMPT_IF_IDLE_UNAVAILABLE',
      verification: 'unverified',
      message: 'host exposes neither promptIfIdle nor expectedActivityRevision',
    };
  }
  if (expectedRevision !== null) {
    const revision = finiteMillis(composer.activityRevision);
    if (revision === null || revision !== expectedRevision) {
      return {
        ok: false,
        code: 'ACTIVITY_REVISION_MISMATCH',
        verification: 'unverified',
        message: 'composer activity revision no longer matches the expected revision',
      };
    }
  }
  return {
    ok: true,
    code: 'OK',
    verification: 'verified',
    composer,
    promptIfIdle,
    expectedActivityRevision: expectedRevision,
  };
}

/**
 * Gate 3 — single-event delivery lease exclusivity. `uncertain` is a hard
 * stop: an event that crossed the submission boundary must never be resent.
 */
function evaluateLeaseGate(event, ledger, source) {
  const deliveryId = asText(event.deliveryId || event.eventId).trim();
  let deliveryState = typeof source.deliveryState === 'string' ? source.deliveryState : undefined;
  if (deliveryState === undefined && ledger && deliveryId !== '' && typeof ledger.getState === 'function') {
    deliveryState = ledger.getState(deliveryId) || undefined;
  }
  if (deliveryState === 'uncertain') {
    return { ok: false, code: 'DELIVERY_UNCERTAIN', message: 'delivery is uncertain and must not be retried automatically' };
  }
  if (deliveryState === 'leased_wake' || deliveryState === 'leased_context' || deliveryState === 'submitting') {
    return { ok: false, code: 'DELIVERY_LEASE_HELD', message: 'another delivery channel already holds the lease' };
  }
  if (deliveryState === 'delivered' || deliveryState === 'acknowledged' || deliveryState === 'context_claimed') {
    return { ok: false, code: 'DELIVERY_NOT_PENDING', message: `delivery is already ${deliveryState}` };
  }
  return { ok: true, code: 'OK' };
}

/** Gate 4 — server-trusted causal chain with a hard hop ceiling. */
function evaluateCausalGate(event, limits) {
  const causal = evaluateCausalWakeEligibility(event);
  if (!causal.ok) {
    return { ok: false, code: causal.reasonCode, message: 'trusted causal chain information is missing or exhausted' };
  }
  if (event.causalHopCount >= limits.maxAutoWakeHops) {
    return { ok: false, code: 'CAUSAL_HOP_LIMIT_REACHED', message: `causalHopCount ${event.causalHopCount} reached the limit ${limits.maxAutoWakeHops}` };
  }
  return { ok: true, code: 'OK' };
}


/** Method names that may carry a prompt. `inject` is deliberately absent. */
const CONTROLLER_CREATE_METHODS = ['create', 'createSession', 'newSession', 'openSession'];
const CONTROLLER_PROMPT_METHODS = ['send', 'sendMessage', 'submit', 'message'];
const CONTROLLER_CANCEL_METHODS = ['cancelTurn', 'cancel', 'abort', 'interrupt', 'stop'];
const AGENT_CANCEL_METHODS = ['abort', 'cancel', 'interrupt', 'stop'];
const QUERY_READ_METHODS = ['readSession', 'getSession', 'read', 'get'];
const QUERY_LIST_METHODS = ['listSessions', 'list'];

const TIMED_OUT = Symbol('dsh-host-adapter/timeout');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Service lookup: Cordis `ctx.get(name)` first, plain property second. */
function getService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const viaGet = ctx.get(name);
      if (viaGet !== undefined && viaGet !== null) return viaGet;
    }
  } catch {
    /* fall through to property access */
  }
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    /* a throwing property getter is the same as a missing service */
  }
  try {
    const scoped = ctx?.services?.[name];
    if (scoped !== undefined && scoped !== null) return scoped;
  } catch {
    /* ignore */
  }
  return null;
}

function asText(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function resolveRoot(input) {
  const trimmed = asText(input).trim();
  if (trimmed === '') return '';
  let resolved = path.resolve(trimmed).replace(/[\\/]+$/, '');
  if (resolved === '') resolved = path.sep;
  if (/^[A-Za-z]:$/.test(resolved)) resolved = `${resolved}${path.sep}`;
  return resolved;
}

function workspaceKeyOf(input) {
  const resolved = resolveRoot(input);
  if (resolved === '') return '';
  const canonical = resolveCanonicalPath(resolved);
  const effective = canonical.ok ? canonical.canonicalPath : resolved;
  const slashed = effective.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function isSameWorkspacePath(left, right) {
  const a = workspaceKeyOf(left);
  const b = workspaceKeyOf(right);
  return a !== '' && a === b;
}

function normalizeMode(value) {
  const mode = asText(value).trim().toLowerCase();
  return mode === 'steer' || mode === 'queue' ? mode : 'auto';
}

function truncateUtf8(value, maxBytes) {
  const text = asText(value);
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false, byteLength: buffer.length };
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  const sliced = buffer.subarray(0, end).toString('utf8');
  return { text: sliced, truncated: true, byteLength: Buffer.byteLength(sliced, 'utf8') };
}

function describeFailure(outcome) {
  if (!outcome) return 'unknown failure';
  if (outcome.timedOut === true) return 'timed out';
  if (outcome.error) return asText(outcome.error?.message, String(outcome.error)) || 'threw';
  return 'failed';
}

/**
 * Only a signature/validation complaint justifies trying another argument shape.
 * Any other failure stops the cascade: a prompt that reached the host but errored on
 * the way back must never be delivered a second time.
 */
function looksLikeShapeError(error) {
  if (!error) return false;
  const message = asText(error?.message, String(error));
  return /is not a function|cannot read|not a function|unexpected|invalid|requires|expected|must be|too many|unknown/i.test(
    message,
  );
}

/** Race a host call against a hard timeout; never throws. */
async function callWithTimeout(fn, args, timeoutMs, abortController) {
  const limit = Number.isFinite(Number(timeoutMs)) ? Math.max(1, Math.floor(Number(timeoutMs))) : CREATE_TIMEOUT_MS;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT);
      abortController?.abort();
    }, limit);
  });
  try {
    const value = await Promise.race([Promise.resolve().then(() => fn(...args)), timeout]);
    if (value === TIMED_OUT) return { ok: false, timedOut: true };
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Pull a session id out of the many shapes a host may return. */
function extractSessionId(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  const candidates = [
    value.sessionId,
    value.id,
    value.session?.sessionId,
    value.session?.id,
    value.result?.sessionId,
    value.result?.id,
    value.data?.sessionId,
  ];
  for (const candidate of candidates) {
    const id = asText(candidate).trim();
    if (id !== '') return id;
  }
  return '';
}

function workspaceIdOf(record) {
  if (!record) return '';
  if (typeof record === 'string') return record.trim();
  const candidates = [record.workspaceId, record.id, record.workspace?.id, record.result?.workspaceId, record.result?.id];
  for (const candidate of candidates) {
    const id = asText(candidate).trim();
    if (id !== '') return id;
  }
  return '';
}

function workspaceLookupFailed() {
  return { ok: false, code: 'WORKSPACE_LOOKUP_FAILED', error: '无法核对 DSH 工作区目录，请检查默认环境。' };
}

function ambiguousWorkspace() {
  return { ok: false, code: 'WORKSPACE_AMBIGUOUS', error: '多个 DSH 工作区共用该主目录，请为目标工作区指定唯一的主目录。' };
}

function workspacePathOf(record, registry) {
  if (!record || typeof record === 'string') return '';
  // DSH 0.4 moved Workspace.path to the default environment. An unreadable
  // environment must not be treated as a legacy, id-only exact match.
  const environmentId = record.defaultEnvironmentId ?? record.workspace?.defaultEnvironmentId;
  if (environmentId !== undefined) {
    try {
      const directory = registry.environments.mainDirectory(environmentId);
      return typeof directory === 'string' && path.isAbsolute(directory) ? directory : null;
    } catch {
      return null;
    }
  }
  const candidates = [
    record.path,
    record.root,
    record.workspaceRoot,
    record.cwd,
    record.dir,
    record.workspace?.path,
    record.workspace?.root,
  ];
  for (const candidate of candidates) {
    const value = asText(candidate).trim();
    if (value !== '') return value;
  }
  return '';
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.items)) return value.items;
  if (Array.isArray(value?.sessions)) return value.sessions;
  if (Array.isArray(value?.records)) return value.records;
  return [];
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object') {
        if (block.type === 'reasoning' || block.type === 'thinking') continue;
        if (typeof block.text === 'string') parts.push(block.text);
        else if (typeof block.content === 'string') parts.push(block.content);
      }
    }
    return parts.join('');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

/** Normalise host transcript entries into `{ role, text, time }` records. */
function extractHostMessages(raw) {
  const source =
    (Array.isArray(raw) ? raw : null) ??
    raw?.messages ??
    raw?.turns ??
    raw?.events ??
    raw?.session?.messages ??
    raw?.result?.messages ??
    [];
  const list = Array.isArray(source) ? source : [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') {
      const text = asText(entry).trim();
      if (text !== '') out.push({ role: 'assistant', text, time: 0 });
      continue;
    }
    const text = asText(
      entry.text ?? textOfContent(entry.content) ?? textOfContent(entry.message?.content) ?? entry.message?.text ?? '',
    );
    if (text.trim() === '') continue;
    const role = asText(entry.role ?? entry.author ?? entry.kind ?? entry.source, 'assistant').trim().toLowerCase();
    out.push({ role: role === '' ? 'assistant' : role, text, time: Number(entry.time ?? entry.at ?? entry.createdAt) || 0 });
  }
  return out;
}

function hostSessionRoot(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const candidates = [raw.cwd, raw.workspaceRoot, raw.workspacePath, raw.path, raw.session?.cwd, raw.session?.workspaceRoot];
  for (const candidate of candidates) {
    const value = asText(candidate).trim();
    if (value !== '') return value;
  }
  return '';
}

// ---------------------------------------------------------------------------
// DshHostAdapter
// ---------------------------------------------------------------------------

export class DshHostAdapter {
  #lifecycleDispose = null;
  #disposed = false;
  #callbackInFlight = new Set();
  #wakeBuckets = new Map();
  #lastWakeBySession = new Map();
  #causalBySession = new Map();

  /**
   * @param {object} [ctx] Cordis context; may be `null` in unit tests
   * @param {import('./bridge-store.mjs').BridgeStore} [store]
   */
  constructor(ctx = null, store = null, options = {}) {
    this.ctx = ctx && typeof ctx === 'object' ? ctx : null;
    this.store = store && typeof store === 'object' ? store : new BridgeStore();
    this.policyState = { permissionMode: '', approvalPolicy: '' };
    const opts = options && typeof options === 'object' ? options : {};
    const numberOption = (value, fallback, minimum = 0) => {
      const numeric = Number(value);
      return Number.isFinite(numeric) ? Math.max(minimum, Math.floor(numeric)) : fallback;
    };
    this.permissionOptions = {
      retryBaseMs: numberOption(opts.retryBaseMs, 50),
      retryMaxMs: numberOption(opts.retryMaxMs, 1000),
      maxRetries: numberOption(opts.maxRetries, 3),
      autoRetryTimers: opts.autoRetryTimers !== false,
    };
    /** @type {Map<string, object>} sessionId -> session-scoped permission FSM state */
    this.permissionStates = new Map();
    /** Optional shared JobRuntime used by the independent callback delivery path. */
    this.jobRuntime =
      opts.jobRuntime && typeof opts.jobRuntime === 'object' && typeof opts.jobRuntime.getPendingEvents === 'function'
        ? opts.jobRuntime
        : null;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    const wakeHostProbe = opts.wakeHostProbe;
    if (typeof wakeHostProbe === 'function') this.wakeHostProbe = wakeHostProbe;
    else if (wakeHostProbe && typeof wakeHostProbe.snapshot === 'function') this.wakeHostProbe = () => wakeHostProbe.snapshot();
    else this.wakeHostProbe = null;
    this.callbackLedger =
      opts.callbackLedger && typeof opts.callbackLedger.leaseForWake === 'function' ? opts.callbackLedger : null;
    this.wakeLeaseOwner =
      asText(opts.wakeLeaseOwner).trim() || `dsh-host-adapter-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.wakeLeaseMs = numberOption(opts.leaseMs, DEFAULT_CALLBACK_LEASE_MS, 1);
    this.wakeGateLimits = {
      turnSettleMs: numberOption(opts.turnSettleMs, AUTO_WAKE_TURN_SETTLE_MS),
      keystrokeQuietMs: numberOption(opts.keystrokeQuietMs, AUTO_WAKE_KEYSTROKE_QUIET_MS),
      composerSampleMaxAgeMs: numberOption(opts.composerSampleMaxAgeMs, AUTO_WAKE_COMPOSER_SAMPLE_MAX_AGE_MS),
      maxAutoWakeHops: Math.min(numberOption(opts.maxAutoWakeHops, MAX_AUTO_WAKE_HOPS), MAX_AUTO_WAKE_HOPS),
      rateLimitWindowMs: numberOption(opts.rateLimitWindowMs, RATE_LIMIT_WINDOW_MS),
      coalesceWindowMs: numberOption(opts.coalesceWindowMs, COALESCE_WINDOW_MS),
      maxCoalesceEvents: Math.min(numberOption(opts.maxCoalesceEvents, MAX_COALESCE_EVENTS, 1), MAX_COALESCE_EVENTS),
      maxSummaryBytes: numberOption(opts.maxSummaryBytes, MAX_SUMMARY_BYTES),
    };
  }

  /** @returns {object|null} */
  getService(name) {
    return getService(this.ctx, name);
  }

  /** True when the host exposes a prompt-like or create-like controller method. */
  hasHostSessionApi() {
    const controller = this.getService('sessionController');
    if (!controller) return false;
    return [...CONTROLLER_PROMPT_METHODS, ...CONTROLLER_CREATE_METHODS].some(
      (name) => typeof controller[name] === 'function' && !/inject/i.test(name),
    );
  }

  /**
   * Try candidate method names on a service, trying a few argument shapes per name.
   * Never throws; stops the cascade on a real (non-signature) failure.
   */
  async #tryVariants({ service, label, names, variants, timeoutMs }) {
    if (!service) return { ok: false, code: 'HOST_SERVICE_MISSING', notes: [`${label} unavailable`] };
    const usable = names.filter(
      (name) => typeof name === 'string' && !/inject/i.test(name) && typeof service[name] === 'function',
    );
    if (usable.length === 0) {
      return { ok: false, code: 'HOST_METHOD_MISSING', notes: [`${label} has no usable method`] };
    }
    const notes = [];
    for (const name of usable) {
      for (const args of variants(name)) {
        const outcome = await callWithTimeout(service[name].bind(service), args, timeoutMs);
        if (outcome.ok) {
          return { ok: true, method: `${label}.${name}`, value: outcome.value, notes };
        }
        notes.push(`${label}.${name}: ${describeFailure(outcome)}`);
        if (!looksLikeShapeError(outcome.error)) {
          return { ok: false, code: 'HOST_CALL_FAILED', notes, error: outcome.error };
        }
      }
    }
    return { ok: false, code: 'HOST_METHOD_MISSING', notes };
  }

  /**
   * Preserve the synchronous lookup for callers that only need the current list.
   * Async bridge routes also await the DSH registry's exact-path lookup.
   * @param {string} cwd
   * @param {{ autoRegister?: boolean, awaitRegistry?: boolean }} [options]
   */
  ensureWorkspace(cwd, { autoRegister = false, awaitRegistry = false } = {}) {
    const raw = asText(cwd).trim();
    if (raw === '') {
      return { ok: false, code: 'WORKSPACE_REQUIRED', error: 'ensureWorkspace requires a non-empty cwd' };
    }
    const workspaceRoot = resolveRoot(raw);
    const canonicalInfo = resolveCanonicalPath(raw);
    const canonicalTarget = canonicalInfo.ok ? canonicalInfo.canonicalPath : workspaceRoot;
    const registry = this.getService('workspaceRegistry');

    const finish = (hit) => this.#workspaceResult({ registry, workspaceRoot, canonicalTarget, autoRegister, hit });
    // In 0.4 resolveByPath picks the first of potentially several workspaces.
    // Only an unambiguous match may select the destination of a new session.
    if (typeof registry?.findByMainDirectory === 'function') {
      if (!awaitRegistry) return finish(null);
      return callWithTimeout(() => registry.findByMainDirectory(canonicalTarget), [], CREATE_TIMEOUT_MS)
        .then(({ ok, value }) => {
          if (!ok || !Array.isArray(value)) return workspaceLookupFailed();
          if (value.length > 1) return ambiguousWorkspace();
          if (value.length && !workspaceIdOf(value[0])) return workspaceLookupFailed();
          return finish(value[0]);
        });
    }
    let hit;
    try {
      if (typeof registry?.resolveByPath === 'function') {
        hit = registry.resolveByPath(canonicalTarget);
        if (!hit && canonicalTarget !== workspaceRoot) hit = registry.resolveByPath(workspaceRoot);
      }
    } catch {
      /* Fall back to the registry list. */
    }
    if (typeof hit?.then === 'function') {
      if (awaitRegistry) {
        return callWithTimeout(() => hit, [], CREATE_TIMEOUT_MS).then((outcome) =>
          outcome.ok ? finish(outcome.value) : workspaceLookupFailed(),
        );
      }
      void Promise.resolve(hit).catch(() => {});
      hit = null;
    }
    return finish(hit);
  }

  #workspaceResult({ registry, workspaceRoot, canonicalTarget, autoRegister, hit }) {
    let workspaceId = '';
    let hostRoot = '';
    let matchedBy = '';
    if (registry) {
      if (hit) {
        const hitPath = workspacePathOf(hit, registry);
        const byDirectory = typeof registry.findByMainDirectory === 'function';
        if (hitPath === null || (byDirectory && !hitPath)) return workspaceLookupFailed();
        if (hitPath === '') {
          workspaceId = workspaceIdOf(hit);
          matchedBy = 'exact';
        } else {
          const hitInfo = resolveCanonicalPath(hitPath);
          const hitCanonical = hitInfo.ok ? hitInfo.canonicalPath : resolveRoot(hitPath);
          const exact = pathComparisonKey(hitCanonical) === pathComparisonKey(canonicalTarget);
          if (!exact && byDirectory) return workspaceLookupFailed();
          if (exact || isPathWithinRoot(canonicalTarget, hitCanonical)) {
            workspaceId = workspaceIdOf(hit);
            hostRoot = hitPath;
            matchedBy = exact ? 'exact' : 'ancestor';
          }
        }
      }
      if (workspaceId === '' && typeof registry.list === 'function') {
        try {
          const listed = asArray(registry.list());
          let best = null;
          for (const record of listed) {
            const candidate = workspacePathOf(record, registry);
            if (candidate === null) return workspaceLookupFailed();
            if (candidate === '') continue;
            const candidateInfo = resolveCanonicalPath(candidate);
            const candidateCanonical = candidateInfo.ok ? candidateInfo.canonicalPath : resolveRoot(candidate);
            const exact = pathComparisonKey(candidateCanonical) === pathComparisonKey(canonicalTarget);
            if (!exact && !isPathWithinRoot(canonicalTarget, candidateCanonical)) continue;
            const depth = candidateCanonical.length;
            if (
              best === null ||
              (exact && !best.exact) ||
              (exact === best.exact && depth > best.depth)
            ) {
              best = { record, candidate, exact, depth, ambiguous: false };
            } else if (exact === best.exact && depth === best.depth && workspaceIdOf(record) !== workspaceIdOf(best.record)) {
              best.ambiguous = true;
            }
          }
          if (best?.ambiguous) return ambiguousWorkspace();
          if (best) {
            workspaceId = workspaceIdOf(best.record);
            hostRoot = best.candidate;
            matchedBy = best.exact ? 'exact' : 'ancestor';
          }
        } catch {
          if (typeof registry.findByMainDirectory === 'function') return workspaceLookupFailed();
          /* Legacy hosts may not have a working list(). */
        }
      }
    }

    const effectiveRoot = hostRoot !== '' ? resolveRoot(hostRoot) : workspaceRoot;
    if (autoRegister) {
      try {
        this.store.registerWorkspace(effectiveRoot, { source: 'host' });
      } catch {
        /* registration is idempotent and best-effort here */
      }
    }

    return {
      ok: true,
      workspaceRoot: effectiveRoot,
      workspaceKey: workspaceKeyOf(effectiveRoot),
      workspaceId,
      matchedBy,
      source: workspaceId !== '' ? 'host' : 'store',
      knownToStore: this.store.hasWorkspace(effectiveRoot),
      needsHostCreate: workspaceId === '' && Boolean(registry && typeof registry.create === 'function'),
    };
  }

  /** Async tail of `ensureWorkspace`: create the host workspace row when needed. */
  async #ensureHostWorkspace(cwd, options = {}) {
    const base = await this.ensureWorkspace(cwd, { ...options, awaitRegistry: true });
    if (!base.ok || !base.needsHostCreate || options.autoRegister !== true) return base;
    const registry = this.getService('workspaceRegistry');
    const outcome = await this.#tryVariants({
      service: registry,
      label: 'workspaceRegistry',
      names: ['create'],
      timeoutMs: CREATE_TIMEOUT_MS,
      variants: () => [
        [base.workspaceRoot, path.basename(base.workspaceRoot)],
        [{ path: base.workspaceRoot, name: path.basename(base.workspaceRoot) }],
        [{ root: base.workspaceRoot }],
        [{ workspaceRoot: base.workspaceRoot }],
      ],
    });
    if (!outcome.ok) {
      return { ...base, notes: outcome.notes, needsHostCreate: false };
    }
    const createdId = workspaceIdOf(outcome.value);
    const createdRoot = workspacePathOf(outcome.value, registry);
    if (createdRoot === null) return workspaceLookupFailed();
    return {
      ...base,
      workspaceId: createdId,
      workspaceRoot: createdRoot !== '' ? resolveRoot(createdRoot) : base.workspaceRoot,
      source: createdId !== '' ? 'host' : 'store',
      needsHostCreate: false,
      notes: outcome.notes,
    };
  }

  async #applyHostPolicy({ sessionId, permissionMode, approvalPolicy, notes }) {
    const note = (message) => {
      if (Array.isArray(notes) && typeof message === 'string' && message !== '') notes.push(message);
    };
    try {
      const agent = this.getService('agents')?.get?.(sessionId);
      if (!agent?.session) {
        const error = 'agent unavailable';
        note(error);
        return { ok: false, reason: 'AGENT_UNAVAILABLE', error };
      }
      let readbackVerified = false;
      for (const [name, setter, getter, target, expected] of [
        ['permissionPresets', 'set', 'current', agent.session, permissionMode],
        ['approval', 'setPolicy', 'getPolicy', agent, approvalPolicy],
      ]) {
        const service = this.getService(name);
        if (typeof service?.[setter] !== 'function') {
          const error = `${name} unavailable`;
          note(error);
          return { ok: false, reason: 'SETTER_UNAVAILABLE', error };
        }
        const result = await callWithTimeout(service[setter].bind(service), [target, expected], POLICY_TIMEOUT_MS);
        if (!result.ok) {
          const error = `${name} setter failed: ${describeFailure(result)}`;
          note(error);
          return { ok: false, reason: 'SETTER_ERROR', error };
        }
        if (result.value === false || result.value?.ok === false) {
          const error = `${name} rejected`;
          note(error);
          return { ok: false, reason: 'SETTER_REJECTED', error };
        }
        if (typeof service[getter] === 'function') {
          const read = await callWithTimeout(service[getter].bind(service), [target], POLICY_TIMEOUT_MS);
          if (!read.ok) {
            const error = `${name} readback failed: ${describeFailure(read)}`;
            note(error);
            return { ok: false, reason: 'SETTER_ERROR', error };
          }
          const actual = read.value?.name ?? read.value?.id ?? read.value;
          if (actual !== expected) {
            const error = `${name} readback mismatch`;
            note(error);
            return { ok: false, reason: 'READBACK_MISMATCH', error };
          }
          readbackVerified = true;
        }
      }
      this.policyState = { permissionMode, approvalPolicy };
      return { ok: true, reason: '', verification: readbackVerified ? 'readback' : 'setter' };
    } catch (err) {
      const error = err && err.message ? err.message : String(err);
      note(error);
      return { ok: false, reason: 'SETTER_ERROR', error };
    }
  }

  /** @returns {object|null} */
  getPermissionState(sessionId) {
    const id = asText(sessionId).trim();
    const state = this.permissionStates.get(id);
    if (!state) return null;
    return {
      sessionId: id,
      status: state.status,
      reason: state.reason,
      verification: state.verification,
      permissionMode: state.permissionMode,
      approvalPolicy: state.approvalPolicy,
      attempts: state.attempts,
    };
  }

  #clearPermissionTimer(state) {
    if (state && state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
  }

  #syncPermissionRecord(sessionId, state) {
    const record = this.store.getSession(sessionId);
    if (record) record.permissionState = state.status;
  }

  #schedulePermissionRetry(sessionId, state) {
    if (this.#disposed) return;
    if (!this.permissionOptions.autoRetryTimers) return;
    if (state.status !== 'retryable') return;
    if (state.attempts > this.permissionOptions.maxRetries) return;
    this.#clearPermissionTimer(state);
    const exponent = Math.max(0, state.attempts - 1);
    const delay = Math.min(
      this.permissionOptions.retryMaxMs,
      this.permissionOptions.retryBaseMs * 2 ** exponent,
    );
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (this.#disposed) return;
      void this.recheckPermission(sessionId).catch(() => {});
    }, Math.max(1, delay));
  }

  #recordPermissionOutcome(sessionId, outcome, config) {
    let state = this.permissionStates.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        status: 'retryable',
        reason: '',
        verification: 'none',
        attempts: 0,
        permissionMode: config.permissionMode,
        approvalPolicy: config.approvalPolicy,
        hostSessionId: config.hostSessionId || sessionId,
        retryTimer: null,
      };
      this.permissionStates.set(sessionId, state);
    }
    this.#clearPermissionTimer(state);
    state.permissionMode = config.permissionMode;
    state.approvalPolicy = config.approvalPolicy;
    state.hostSessionId = config.hostSessionId || state.hostSessionId || sessionId;
    if (outcome && outcome.ok === true) {
      state.status = 'confirmed';
      state.reason = '';
      state.verification = outcome.verification === 'readback' ? 'readback' : 'setter';
      state.attempts = 0;
    } else {
      state.attempts += 1;
      state.verification = 'none';
      const reason = outcome && outcome.reason ? outcome.reason : 'SETTER_ERROR';
      state.reason = reason;
      if (reason === 'SETTER_REJECTED') {
        state.status = 'denied';
      } else {
        state.status =
          state.attempts <= this.permissionOptions.maxRetries ? 'retryable' : 'degraded-readonly';
      }
    }
    this.#syncPermissionRecord(sessionId, state);
    this.#schedulePermissionRetry(sessionId, state);
    return state;
  }

  /**
   * Explicitly retry host policy confirmation for one session only.
   * @param {string} sessionId
   */
  async recheckPermission(sessionId) {
    const id = asText(sessionId).trim();
    const state = this.permissionStates.get(id);
    if (!state) {
      return {
        ok: false,
        sessionId: id,
        code: 'PERMISSION_NOT_TRACKED',
        status: '',
        reason: 'PERMISSION_NOT_TRACKED',
      };
    }
    if (state.status === 'revoked') {
      return {
        ok: false,
        sessionId: id,
        code: 'PERMISSION_NOT_CONFIRMED',
        status: state.status,
        reason: state.reason,
      };
    }
    const notes = [];
    const outcome = await this.#applyHostPolicy({
      sessionId: state.hostSessionId || id,
      permissionMode: state.permissionMode,
      approvalPolicy: state.approvalPolicy,
      notes,
    });
    const next = this.#recordPermissionOutcome(id, outcome, {
      hostSessionId: state.hostSessionId || id,
      permissionMode: state.permissionMode,
      approvalPolicy: state.approvalPolicy,
    });
    return {
      ok: next.status === 'confirmed',
      sessionId: id,
      status: next.status,
      permissionState: next.status,
      reason: next.reason,
      verification: next.verification,
      notes,
      ...(next.status === 'confirmed' ? {} : { code: 'PERMISSION_NOT_CONFIRMED' }),
    };
  }

  /** Explicitly revoke one session's permission (never other sessions). */
  revokeSessionPermission(sessionId, reason = '') {
    const id = asText(sessionId).trim();
    let state = this.permissionStates.get(id);
    if (!state) {
      state = {
        sessionId: id,
        status: 'revoked',
        reason: asText(reason) || 'REVOKED',
        verification: 'none',
        attempts: 0,
        permissionMode: '',
        approvalPolicy: '',
        hostSessionId: id,
        retryTimer: null,
      };
      this.permissionStates.set(id, state);
    }
    this.#clearPermissionTimer(state);
    state.status = 'revoked';
    state.reason = asText(reason) || 'REVOKED';
    state.verification = 'none';
    this.#syncPermissionRecord(id, state);
    return true;
  }

  /**
   * Create a session in the store and, when the host is available, in the host too.
   *
   * @param {{ cwd?: string, workspaceRoot?: string, clientId?: string, threadOrConvId?: string,
   *           sessionId?: string, title?: string, prompt?: string, wait?: boolean,
   *           timeoutMs?: number, messagesMode?: string, permissionMode?: string,
   *           approvalPolicy?: string, preferHost?: boolean }} [options]
   */
  async createSession(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const cwdInput = asText(opts.cwd ?? opts.workspaceRoot ?? this.ctx?.cwd).trim();
    if (cwdInput === '') {
      return { ok: false, code: 'WORKSPACE_REQUIRED', error: 'createSession requires cwd or workspaceRoot' };
    }

    const notes = [];
    const workspace = await this.#ensureHostWorkspace(cwdInput, { autoRegister: opts.autoRegister === true });
    if (!workspace.ok) return workspace;

    const clientId = asText(opts.clientId, 'default') || 'default';
    const threadOrConvId = asText(opts.threadOrConvId).trim();
    const title = asText(opts.title);
    const requestedId = asText(opts.sessionId).trim();
    const existing = requestedId ? this.store.getSession(requestedId) : null;
    const controller = opts.preferHost !== false ? this.getService('sessionController') : null;
    if (requestedId && controller && !existing) {
      return { ok: false, code: 'SESSION_NOT_FOUND', sessionId: requestedId, promptSent: false };
    }
    const permissionMode = asText(opts.permissionMode).trim() || existing?.permissionMode || DEFAULT_PERMISSION_PRESET;
    const approvalPolicy = asText(opts.approvalPolicy).trim() || existing?.approvalPolicy || DEFAULT_APPROVAL_POLICY;

    let hostSessionId = controller ? requestedId : '';
    let hostMethod = '';
    if (!requestedId && opts.preferHost !== false) {
      const attempt = await this.#tryVariants({
        service: controller,
        label: 'sessionController',
        names: CONTROLLER_CREATE_METHODS,
        timeoutMs: CREATE_TIMEOUT_MS,
        variants: () => {
          const variants = [];
          if (workspace.workspaceId !== '') variants.push([{ workspaceId: workspace.workspaceId, title, permissionMode }]);
          variants.push([{ cwd: workspace.workspaceRoot, title, permissionMode }]);
          variants.push([{ workspaceRoot: workspace.workspaceRoot, title, permissionMode, approvalPolicy }]);
          return variants;
        },
      });
      if (attempt.ok) {
        hostSessionId = extractSessionId(attempt.value);
        hostMethod = attempt.method;
        if (hostSessionId === '') notes.push(`${attempt.method} returned no sessionId`);
      } else {
        notes.push(...attempt.notes);
      }
    }

    const storeOptions = {
      workspaceRoot: workspace.workspaceRoot,
      cwd: workspace.workspaceRoot,
      clientId,
      threadOrConvId,
      title,
      bindThread: opts.bindThread !== false,
      permissionMode,
      approvalPolicy,
    };
    if (requestedId || hostSessionId) storeOptions.sessionId = requestedId || hostSessionId;

    const created = this.store.createSession(storeOptions);
    if (!created.ok) return { ...created, source: 'store', notes };
    const sessionId = created.sessionId;
    const record = this.store.getSession(sessionId);
    if (hostSessionId) record.hostManaged = true;
    let permissionState = null;
    if (hostSessionId !== '') {
      // The store has checked workspace, client and thread ownership before any policy change.
      const policyOutcome = await this.#applyHostPolicy({ sessionId, permissionMode, approvalPolicy, notes });
      permissionState = this.#recordPermissionOutcome(sessionId, policyOutcome, {
        hostSessionId,
        permissionMode,
        approvalPolicy,
      });
      if (permissionState.status !== 'confirmed') {
        return {
          ok: false,
          sessionId,
          permissionState: permissionState.status,
          permissionConfirmed: false,
          promptSent: false,
          code: 'PERMISSION_NOT_CONFIRMED',
          notes,
        };
      }
      if (!requestedId && !created.reused) {
        this.dshSessions?.remember({ sessionId, workspaceRoot: created.workspaceRoot, clientId: created.clientId,
          threadOrConvId, permissionMode, approvalPolicy, sourceConversationId: opts.sourceConversationId,
          batchId: opts.batchId, taskTitle: opts.taskTitle });
      }
    }

    const result = {
      ok: true,
      sessionId,
      workspaceRoot: created.workspaceRoot,
      workspaceId: workspace.workspaceId,
      clientId: created.clientId,
      threadOrConvId: created.threadOrConvId,
      source: hostSessionId !== '' ? 'host' : 'store',
      hostMethod,
      degraded: hostSessionId === '',
      reused: created.reused === true,
      permissionConfirmed: permissionState ? permissionState.status === 'confirmed' : true,
      permissionState: permissionState ? permissionState.status : 'confirmed',
      notes,
      session: this.#snapshot(sessionId),
    };

    const prompt = asText(opts.prompt);
    if (prompt.trim() !== '') {
      result.baselineSinceSeq = record.lastSeq;
      const delivery = await this.sendMessage({
        sessionId,
        text: prompt,
        mode: 'queue',
        clientId: created.clientId,
        timeoutMs: opts.timeoutMs,
      });
      result.promptSent = delivery.ok === true && (hostSessionId === '' || delivery.transport === 'host');
      result.promptTransport = delivery.transport;
      result.promptNotes = delivery.notes || [];
      if (!result.promptSent) {
        const code = delivery.code || 'PROMPT_NOT_DELIVERED';
        result.notes.push(`prompt not delivered: ${code}`);
        return { ...result, ok: false, code, error: 'The session exists but the host did not confirm prompt delivery.' };
      }
      if (opts.wait === true) {
        result.reply = await this.store.waitForActivity({
          sessionId,
          sinceSeq: result.baselineSinceSeq,
          timeoutMs: opts.timeoutMs,
          messagesMode: opts.messagesMode,
        });
      }
    }

    return result;
  }

  #snapshot(sessionId) {
    const session = this.store.getSession(sessionId);
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      workspaceRoot: session.workspaceRoot,
      clientId: session.clientId,
      threadOrConvId: session.threadOrConvId,
      running: session.running === true,
      lastSeq: session.lastSeq,
      messageCount: session.messages.length,
    };
  }

  /**
   * Deliver text to a host session through a prompt-like controller method.
   * No `agent.inject()`, by construction (see the name filter in `#tryVariants`).
   */
  async #deliverPrompt({ sessionId, text, mode = 'queue', interrupt = false, timeoutMs = PROMPT_TIMEOUT_MS }) {
    const controller = this.getService('sessionController');
    if (typeof controller?.prompt === 'function') {
      const method = 'sessionController.prompt';
      const abortController = new AbortController();
      const request = {
        sessionId,
        requestId: `tri-bridge-${randomUUID()}`,
        mode,
        content: [{ type: 'text', text }],
      };
      const outcome = await callWithTimeout(
        controller.prompt.bind(controller),
        [request, abortController.signal],
        timeoutMs,
        abortController,
      );
      if (outcome.ok && outcome.value?.ok !== false && outcome.value?.accepted === true) {
        return { ok: true, method, value: outcome.value, notes: [] };
      }
      return {
        ok: false,
        code: 'HOST_CALL_FAILED',
        notes: [`${method}: ${outcome.ok ? 'missing acceptance receipt' : describeFailure(outcome)}`],
      };
    }
    if (mode === 'steer') return { ok: false, code: 'HOST_STEER_UNAVAILABLE', notes: ['sessionController.prompt unavailable'] };
    return this.#tryVariants({
      service: controller,
      label: 'sessionController',
      names: CONTROLLER_PROMPT_METHODS,
      timeoutMs,
      variants: () => [
        [{ sessionId, text, interrupt }],
        [{ sessionId, message: text, interrupt }],
        [sessionId, text],
      ],
    });
  }

  /**
   * Send a message.
   *
   * - `mode: 'queue'`  -> host prompt (turn is queued by the host);
   * - `mode: 'steer'`  -> send content to the running host turn via prompt;
   * - `mode: 'auto'`   -> steer when the session is running, queue otherwise.
   *
   * @param {{ sessionId?: string, text?: string, message?: string, mode?: string,
   *           interrupt?: boolean, clientId?: string, timeoutMs?: number }} [options]
   */
  async sendMessage(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const sessionId = asText(opts.sessionId).trim();
    const text = asText(opts.text !== undefined ? opts.text : opts.message);
    const session = this.store.getSession(sessionId);
    if (!session) {
      return { ok: false, code: 'SESSION_NOT_FOUND', error: `session not found: ${sessionId}` };
    }
    const trackedPermission = this.permissionStates.get(sessionId);
    const permissionStatus = trackedPermission
      ? trackedPermission.status
      : asText(session.permissionState).trim();
    if (permissionStatus !== '' && permissionStatus !== 'confirmed') {
      return {
        ok: false,
        sessionId,
        accepted: false,
        code: 'PERMISSION_NOT_CONFIRMED',
        permissionState: permissionStatus,
      };
    }
    if (text.trim() === '') {
      return { ok: false, code: 'EMPTY_TEXT', error: 'text must not be empty', sessionId };
    }
    const senderClient = asText(opts.clientId).trim();
    if (senderClient !== '' && senderClient.toLowerCase() !== session.clientId) {
      return {
        ok: false,
        code: 'SESSION_CLIENT_MISMATCH',
        error: `session ${sessionId} belongs to client "${session.clientId}"`,
        sessionId,
      };
    }

    const requestedMode = normalizeMode(opts.mode);
    const interrupt = opts.interrupt === true;
    const activity = this.store.getSessionActivity(sessionId);
    const running = session.running === true || (activity ? activity.running === true : false);
    const effectiveMode = requestedMode === 'auto' ? (running ? 'steer' : 'queue') : requestedMode;

    // One host request per message. A local transcript is not a delivery receipt.
    const send = () => this.#deliverPrompt({
      sessionId, text, mode: effectiveMode, interrupt, timeoutMs: opts.timeoutMs,
    });
    const delivery = this.dshSessions ? await this.dshSessions.deliver(sessionId, send) : await send();
    const offline = !this.getService('sessionController') && effectiveMode === 'queue';
    if (!delivery.ok && !offline) {
      return { ok: false, sessionId, mode: effectiveMode, queued: false, accepted: false,
        transport: 'host', degraded: true, code: delivery.code, ...(delivery.error ? { error: delivery.error } : {}), notes: delivery.notes };
    }
    const appended = this.store.appendMessage(sessionId, {
      role: 'user', text,
      meta: { source: 'dsh-host-adapter', mode: effectiveMode, accepted: delivery.ok },
    });
    return {
      ok: true, sessionId, seq: appended.ok ? appended.seq : 0,
      mode: effectiveMode, accepted: delivery.ok, queued: delivery.ok && effectiveMode === 'queue',
      transport: delivery.ok ? 'host' : 'store', degraded: !delivery.ok,
      method: delivery.ok ? delivery.method : 'store.appendMessage', notes: delivery.notes,
    };
  }

  async recoverManagedSession(sessionId, clientId, allowed) {
    const id = asText(sessionId).trim();
    if (!id) return null;
    const recovered = await this.dshSessions?.recover(id, clientId, allowed);
    if (!recovered?.ok) return recovered;
    if (this.store.getSession(id)) return null;
    const { workspaceRoot, permissionMode, approvalPolicy, threadOrConvId } = recovered.record;
    const restored = this.store.createSession({ sessionId: id, workspaceRoot, clientId,
      permissionMode, approvalPolicy, threadOrConvId, bindThread: false });
    if (!restored.ok) return restored;
    const session = this.store.getSession(id);
    session.hostManaged = true;
    session.running = recovered.running;
    this.#recordPermissionOutcome(id, { ok: true, verification: 'readback' },
      { hostSessionId: id, permissionMode, approvalPolicy });
    this.dshSessions.cold.delete(id);
    return null;
  }

  attachDshSessions(manager) {
    this.dshSessions = manager;
  }

  /** Attach (or replace) the shared JobRuntime used for callback delivery. */
  attachJobRuntime(jobRuntime) {
    if (jobRuntime && typeof jobRuntime === 'object' && typeof jobRuntime.getPendingEvents === 'function') {
      this.jobRuntime = jobRuntime;
    }
    return this.jobRuntime;
  }

  setJobRuntime(jobRuntime) {
    return this.attachJobRuntime(jobRuntime);
  }

  #resolveJobRuntime(options = {}) {
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    for (const candidate of [opts.jobRuntime, this.jobRuntime, this.getService('jobRuntime')]) {
      if (candidate && typeof candidate === 'object' && typeof candidate.getPendingEvents === 'function') {
        return candidate;
      }
    }
    return null;
  }

  #callbackText(event) {
    const title = asText(event.title || event.notification).trim();
    const status = asText(event.status).trim();
    const lines = [
      title || `[Job ${status || 'terminal'}] ${asText(event.jobId, 'unknown')}`,
    ];
    if (event.resultAvailability && event.resultAvailability !== 'available') {
      lines.push(`Result availability: ${asText(event.resultAvailability)}`);
    }
    const resultPath = asText(event.resultPath).trim();
    if (resultPath !== '') lines.push(`Result: ${resultPath}`);
    lines.push('This is a completion callback; the job has already run and must not be rerun.');
    return lines.join('\n');
  }

  /** @param {object} [options] */
  #resolveCallbackLedger(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const injected = opts.ledger || opts.callbackLedger || this.callbackLedger;
    if (injected && typeof injected.leaseForWake === 'function') return injected;
    const runtime = this.#resolveJobRuntime(opts);
    const ledger = runtime && runtime.callbackDelivery;
    return ledger && typeof ledger.leaseForWake === 'function' ? ledger : null;
  }

  /** Read the host-owned activity probe. Missing/broken probe = fail closed. */
  #readWakeHostProbe(info) {
    if (!this.wakeHostProbe) return null;
    try {
      const value = this.wakeHostProbe(info);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      if (value.ok === false) return null;
      return value;
    } catch {
      return null;
    }
  }

  #lastWakeAtForSession(callerSessionId, ledger) {
    const session = asText(callerSessionId).trim();
    if (session === '') return null;
    let latest = finiteMillis(this.#lastWakeBySession.get(session));
    if (ledger && typeof ledger.list === 'function') {
      try {
        for (const record of ledger.list({ callerSessionId: session })) {
          const submittedAt = finiteMillis(record && record.submittedAt);
          if (submittedAt !== null && (latest === null || submittedAt > latest)) latest = submittedAt;
        }
      } catch {
        /* best effort; the in-memory map still bounds the window */
      }
    }
    return latest;
  }

  #eventForRecord(runtime, record) {
    let event = null;
    try {
      if (runtime && typeof runtime.getPendingEvents === 'function') {
        const listed = runtime.getPendingEvents({
          type: 'job_callback',
          includeDelivered: true,
          includeAcknowledged: true,
          jobId: record.jobId,
        });
        const list = Array.isArray(listed) ? listed : Array.isArray(listed && listed.events) ? listed.events : [];
        event = list.find((candidate) => candidate && candidate.deliveryId === record.deliveryId) || null;
      }
    } catch {
      event = null;
    }
    const base = event && typeof event === 'object' ? { ...event } : {};
    return {
      ...base,
      deliveryId: record.deliveryId,
      jobId: record.jobId,
      callerSessionId: record.callerSessionId,
      workspaceRoot: record.workspaceRoot,
      causalChainId: record.causalChainId,
      causalHopCount: record.causalHopCount,
      autoWakeAllowed: base.autoWakeAllowed === undefined ? true : base.autoWakeAllowed,
    };
  }

  #wakeBatchText(records, summaryText) {
    const lines = [`[Job callbacks] ${records.length} completion event(s)`];
    if (summaryText !== '') lines.push(summaryText);
    lines.push('This is a completion callback; the job has already run and must not be rerun.');
    return lines.join('\n');
  }

  #rememberWakeCausality(callerSessionId, entries) {
    const session = asText(callerSessionId).trim();
    if (session === '') return;
    const primary = entries[0] && entries[0].record ? entries[0].record : entries[0];
    if (!primary || typeof primary !== 'object') return;
    const chainId = asText(primary.causalChainId).trim();
    const hopCount = Number.isInteger(primary.causalHopCount) ? primary.causalHopCount : null;
    if (chainId === '' || hopCount === null) return;
    this.#causalBySession.set(session, {
      causalChainId: chainId,
      causalHopCount: hopCount + 1,
      parentJobId: asText(primary.jobId).trim() || null,
      originSessionId: asText(primary.originSessionId).trim() || session,
      originTurnId: asText(primary.originTurnId).trim() || null,
    });
  }

  /**
   * Evaluate the five D-1 active-wake hard gates without side effects.
   *
   * Gate 1 (true idleness): strict active caller session, three-valued
   * runState idle, trusted turn_end older than 3000ms, no pending approval or
   * question. Gate 2 (not typing): fresh ComposerActivitySnapshot plus
   * `promptIfIdle` or atomic `expectedActivityRevision`; without the host
   * probe the result is `unverified` and fail-closed. Gate 3 (lease): the
   * callback-delivery ledger must still be pending and not uncertain. Gate 4
   * (causal hops): trusted chain present and hopCount below 2. Gate 5 (rate +
   * coalescing): one wake per session per rolling 60s, at most 6 events and
   * 2KiB of summary per batch.
   *
   * @param {{ event?: object, evidence?: object, now?: number, ledger?: object, deliveryState?: string, lastWakeAt?: number, batch?: { eventCount?: number, byteLength?: number }, skipRateLimit?: boolean }} [input]
   * @returns {{ allowed: boolean, code: string, failedGate: number|null, verification: 'verified'|'unverified', message: string, [key: string]: any }}
   */
  evaluateAutoWakeGates(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const event = source.event && typeof source.event === 'object' ? source.event : {};
    const now = finiteMillis(source.now) ?? finiteMillis(this.now()) ?? Date.now();
    const limits = this.wakeGateLimits;
    const ledger =
      source.ledger && typeof source.ledger.leaseForWake === 'function' ? source.ledger : this.#resolveCallbackLedger();
    const evidence =
      source.evidence && typeof source.evidence === 'object'
        ? source.evidence
        : this.#readWakeHostProbe({
            callerSessionId: asText(event.callerSessionId).trim(),
            workspaceRoot: asText(event.workspaceRoot).trim(),
            now,
          });

    const fail = (gate, code, message, verification = 'unverified', extra = {}) => ({
      allowed: false,
      code,
      failedGate: gate,
      verification,
      message,
      ...extra,
    });

    if (!evidence) {
      return fail(1, 'HOST_PROBE_MISSING', 'host activity probe is unavailable; active wake stays unverified and inbox-only');
    }
    const idle = evaluateIdleGate(event, evidence, now, limits);
    if (!idle.ok) return fail(1, idle.code, idle.message);
    const composer = evaluateComposerGate(evidence, now, limits);
    if (!composer.ok) return fail(2, composer.code, composer.message, composer.verification || 'unverified');
    const lease = evaluateLeaseGate(event, ledger, source);
    if (!lease.ok) return fail(3, lease.code, lease.message, 'verified');
    const causal = evaluateCausalGate(event, limits);
    if (!causal.ok) return fail(4, causal.code, causal.message, 'verified');

    const batch = source.batch && typeof source.batch === 'object' ? source.batch : {};
    const eventCount = Number.isInteger(batch.eventCount) ? batch.eventCount : 1;
    const byteLength = Number.isFinite(batch.byteLength)
      ? batch.byteLength
      : Buffer.byteLength(asText(event.summaryText || event.title || event.jobId || ''), 'utf8');
    const verification = composer.verification;
    if (eventCount > limits.maxCoalesceEvents) {
      return fail(5, 'COALESCE_OVERFLOW', `batch has ${eventCount} events (max ${limits.maxCoalesceEvents})`, verification);
    }
    if (byteLength > limits.maxSummaryBytes) {
      return fail(
        5,
        'COALESCE_SUMMARY_TOO_LARGE',
        `summary is ${byteLength} bytes (max ${limits.maxSummaryBytes})`,
        verification,
      );
    }
    if (source.skipRateLimit !== true) {
      let lastWakeAt = finiteMillis(source.lastWakeAt);
      if (lastWakeAt === null) {
        lastWakeAt = this.#lastWakeAtForSession(asText(event.callerSessionId).trim(), ledger);
      }
      if (lastWakeAt !== null && lastWakeAt <= now && now - lastWakeAt < limits.rateLimitWindowMs) {
        return fail(
          5,
          'RATE_LIMITED',
          `an active wake was already sent ${now - lastWakeAt}ms ago`,
          verification,
          { retryAtMs: lastWakeAt + limits.rateLimitWindowMs },
        );
      }
    }
    return {
      allowed: true,
      code: 'AUTO_WAKE_ALLOWED',
      failedGate: null,
      verification,
      message: 'all five wake gates passed',
      checks: { idle: true, composer: true, lease: true, causal: true, rateLimit: true },
      composer: composer.composer,
      promptIfIdle: composer.promptIfIdle,
      expectedActivityRevision: composer.expectedActivityRevision,
      batch: { eventCount, byteLength },
    };
  }

  /**
   * Server-trusted causal context for the next job submitted by a session.
   * A delivered wake advances the hop count by one; model arguments never
   * contribute to this value.
   *
   * @param {string} callerSessionId
   * @returns {{ causalChainId: string, causalHopCount: number, parentJobId: string|null, originSessionId: string, originTurnId: string|null } | null}
   */
  getTrustedCausalContext(callerSessionId) {
    const session = asText(callerSessionId).trim();
    if (session === '') return null;
    const remembered = this.#causalBySession.get(session);
    if (remembered && typeof remembered === 'object') {
      return {
        causalChainId: asText(remembered.causalChainId),
        causalHopCount: Number.isInteger(remembered.causalHopCount) ? remembered.causalHopCount : 0,
        parentJobId: asText(remembered.parentJobId) || null,
        originSessionId: asText(remembered.originSessionId) || session,
        originTurnId: asText(remembered.originTurnId) || null,
      };
    }
    return {
      causalChainId: `chain:${session}`,
      causalHopCount: 0,
      parentJobId: null,
      originSessionId: session,
      originTurnId: null,
    };
  }

  /**
   * Event-driven entry for D-1 active wakes. Eligible callback events are
   * placed into a per-session/per-workspace bucket guarded by exactly one
   * one-shot 1500ms timer; no polling timer is ever created. Overflow and
   * rate-limited events simply stay in the inbox.
   *
   * @param {object} [options]
   */
  offerJobCallbacks(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const runtime = this.#resolveJobRuntime(opts);
    const empty = { ok: false, scheduled: [], scheduledCount: 0, skipped: [], skippedCount: 0, pendingCount: 0, inboxOnly: true };
    if (!runtime) return { ...empty, code: 'JOB_RUNTIME_UNAVAILABLE' };
    const ledger = this.#resolveCallbackLedger(opts);
    if (!ledger) return { ...empty, code: 'CALLBACK_LEDGER_UNAVAILABLE' };
    let pending;
    try {
      pending = runtime.getPendingEvents({ type: 'job_callback', includeDelivered: false, jobId: opts.jobId });
    } catch (error) {
      return {
        ...empty,
        code: 'JOB_EVENT_LIST_FAILED',
        error: error && error.message ? String(error.message) : String(error),
      };
    }
    const events = Array.isArray(pending) ? pending : Array.isArray(pending && pending.events) ? pending.events : [];
    const now = finiteMillis(opts.now) ?? finiteMillis(this.now()) ?? Date.now();
    const scheduled = [];
    const skipped = [];
    for (const event of events) {
      if (!event || typeof event !== 'object') {
        skipped.push({ reason: 'INVALID_EVENT' });
        continue;
      }
      const eventId = asText(event.eventId).trim();
      const deliveryId = asText(event.deliveryId).trim() || eventId;
      const jobId = asText(event.jobId).trim();
      const base = { deliveryId: deliveryId || null, eventId: eventId || null, jobId: jobId || null };
      if (event.type && event.type !== 'job_callback') {
        skipped.push({ ...base, reason: 'NOT_JOB_CALLBACK' });
        continue;
      }
      if (deliveryId === '') {
        skipped.push({ ...base, reason: 'DELIVERY_ID_MISSING' });
        continue;
      }
      if (this.#callbackInFlight.has(deliveryId)) {
        skipped.push({ ...base, reason: 'IN_FLIGHT' });
        continue;
      }
      if (
        event.autoResumeBlocked === true ||
        event.recoveryRequired === true ||
        (typeof event.resultAvailability === 'string' &&
          event.resultAvailability !== '' &&
          event.resultAvailability !== 'available')
      ) {
        skipped.push({ ...base, reason: 'AUTO_RESUME_BLOCKED', resultAvailability: event.resultAvailability ?? null });
        continue;
      }
      if (event.autoWakeAllowed !== true) {
        skipped.push({ ...base, reason: 'AUTO_WAKE_DISALLOWED', inboxOnly: true });
        continue;
      }
      const callerSessionId = asText(event.callerSessionId).trim();
      if (callerSessionId === '') {
        skipped.push({ ...base, reason: 'CALLER_SESSION_MISSING', inboxOnly: true });
        continue;
      }
      const gate = this.evaluateAutoWakeGates({ event, now, ledger });
      if (!gate.allowed) {
        skipped.push({
          ...base,
          reason: gate.code,
          gate: gate.failedGate,
          verification: gate.verification,
          inboxOnly: true,
        });
        continue;
      }
      const workspaceRoot = asText(event.workspaceRoot).trim();
      const key = wakeBucketKey(callerSessionId, workspaceRoot);
      let bucket = this.#wakeBuckets.get(key);
      if (!bucket) {
        bucket = { key, callerSessionId, workspaceRoot, deliveryIds: [], timer: null, createdAt: now };
        this.#wakeBuckets.set(key, bucket);
        const timer = setTimeout(() => {
          bucket.timer = null;
          void this.#flushWakeBucket(key).catch(() => {
            /* the event stays pending for the next event-driven attempt */
          });
        }, this.wakeGateLimits.coalesceWindowMs);
        if (typeof timer.unref === 'function') timer.unref();
        bucket.timer = timer;
      }
      if (!bucket.deliveryIds.includes(deliveryId)) bucket.deliveryIds.push(deliveryId);
      scheduled.push({ ...base, key, bucketSize: bucket.deliveryIds.length });
    }
    return {
      ok: true,
      scheduled,
      scheduledCount: scheduled.length,
      skipped,
      skippedCount: skipped.length,
      pendingCount: events.length,
      inboxOnly: scheduled.length === 0,
    };
  }

  /** Drain every pending coalescing bucket immediately (tests / shutdown). */
  async flushAutoWakeBuckets(nowArg) {
    const keys = [...this.#wakeBuckets.keys()];
    const results = [];
    for (const key of keys) results.push(await this.#flushWakeBucket(key, nowArg));
    return { ok: true, results, flushedCount: results.length };
  }

  async #flushWakeBucket(key, nowArg) {
    const bucket = this.#wakeBuckets.get(key);
    if (!bucket) return { ok: false, code: 'NO_PENDING_BUCKET', key };
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.#wakeBuckets.delete(key);
    const runtime = this.#resolveJobRuntime({});
    const ledger = this.#resolveCallbackLedger({});
    if (!ledger) {
      return {
        ok: false,
        code: 'CALLBACK_LEDGER_UNAVAILABLE',
        key,
        callerSessionId: bucket.callerSessionId,
        workspaceRoot: bucket.workspaceRoot,
        inboxOnly: true,
      };
    }
    const now = finiteMillis(nowArg) ?? finiteMillis(this.now()) ?? Date.now();
    const limits = this.wakeGateLimits;
    const skipped = [];
    const records = [];
    for (const deliveryId of bucket.deliveryIds) {
      const record = ledger.get(deliveryId);
      if (!record) {
        skipped.push({ deliveryId, reason: 'DELIVERY_NOT_FOUND' });
        continue;
      }
      if (record.deliveryState !== 'pending') {
        skipped.push({
          deliveryId,
          reason: record.deliveryState === 'uncertain' ? 'DELIVERY_UNCERTAIN' : 'DELIVERY_NOT_PENDING',
        });
        continue;
      }
      if (record.callerSessionId !== bucket.callerSessionId) {
        skipped.push({ deliveryId, reason: 'CALLER_SESSION_MISMATCH' });
        continue;
      }
      if (
        record.workspaceRoot &&
        bucket.workspaceRoot &&
        wakeBucketKey(record.callerSessionId, record.workspaceRoot) !== key
      ) {
        skipped.push({ deliveryId, reason: 'WORKSPACE_MISMATCH' });
        continue;
      }
      records.push(record);
    }
    const base = {
      key,
      callerSessionId: bucket.callerSessionId,
      workspaceRoot: bucket.workspaceRoot,
      delivered: [],
      failed: [],
      skipped,
      skippedCount: skipped.length,
      inboxOnly: true,
    };
    if (records.length === 0) return { ok: false, code: 'NO_ELIGIBLE_EVENTS', ...base };

    const lastWakeAt = this.#lastWakeAtForSession(bucket.callerSessionId, ledger);
    if (lastWakeAt !== null && lastWakeAt <= now && now - lastWakeAt < limits.rateLimitWindowMs) {
      for (const record of records) skipped.push({ deliveryId: record.deliveryId, reason: 'RATE_LIMITED' });
      return {
        ok: false,
        code: 'RATE_LIMITED',
        retryAtMs: lastWakeAt + limits.rateLimitWindowMs,
        ...base,
        skippedCount: skipped.length,
      };
    }

    const evidence = this.#readWakeHostProbe({
      callerSessionId: bucket.callerSessionId,
      workspaceRoot: bucket.workspaceRoot,
      now,
    });
    if (!evidence) {
      for (const record of records) {
        skipped.push({ deliveryId: record.deliveryId, reason: 'HOST_PROBE_MISSING', gate: 1, verification: 'unverified' });
      }
      return { ok: false, code: 'HOST_PROBE_MISSING', ...base, skippedCount: skipped.length };
    }

    const selected = [];
    let summaryText = '';
    for (const record of records) {
      if (selected.length >= limits.maxCoalesceEvents) {
        skipped.push({ deliveryId: record.deliveryId, reason: 'COALESCE_OVERFLOW' });
        continue;
      }
      const line = (asText(record.summaryText) || asText(record.jobId) || asText(record.deliveryId)).replace(/\s+/g, ' ').trim();
      const candidate = selected.length === 0 ? line : `${summaryText}\n${line}`;
      if (Buffer.byteLength(candidate, 'utf8') > limits.maxSummaryBytes) {
        skipped.push({ deliveryId: record.deliveryId, reason: 'COALESCE_SUMMARY_TOO_LARGE' });
        continue;
      }
      summaryText = candidate;
      selected.push(record);
    }
    if (selected.length === 0) return { ok: false, code: 'NO_ELIGIBLE_EVENTS', ...base, skippedCount: skipped.length };

    const eligible = [];
    for (const record of selected) {
      if (this.#callbackInFlight.has(record.deliveryId)) {
        skipped.push({ deliveryId: record.deliveryId, reason: 'IN_FLIGHT' });
        continue;
      }
      const event = this.#eventForRecord(runtime, record);
      const gate = this.evaluateAutoWakeGates({
        event,
        evidence,
        now,
        ledger,
        skipRateLimit: true,
        batch: { eventCount: 1, byteLength: Buffer.byteLength(asText(record.summaryText) || '', 'utf8') },
      });
      if (!gate.allowed) {
        skipped.push({
          deliveryId: record.deliveryId,
          reason: gate.code,
          gate: gate.failedGate,
          verification: gate.verification,
        });
        continue;
      }
      eligible.push({ record, event });
    }
    if (eligible.length === 0) return { ok: false, code: 'NO_ELIGIBLE_EVENTS', ...base, skippedCount: skipped.length };

    const promptIfIdle = evidence.promptIfIdle;
    if (typeof promptIfIdle !== 'function') {
      const controller = this.getService('sessionController');
      if (!controller || typeof controller.prompt !== 'function') {
        for (const entry of eligible) {
          skipped.push({ deliveryId: entry.record.deliveryId, reason: 'HOST_PROMPT_UNAVAILABLE' });
        }
        return { ok: false, code: 'HOST_PROMPT_UNAVAILABLE', ...base, skippedCount: skipped.length };
      }
      // Atomic revision recheck immediately before leasing (no await in between).
      const expectedRevision = finiteMillis(evidence.expectedActivityRevision);
      const recheckAt = finiteMillis(this.now()) ?? now;
      const fresh = this.#readWakeHostProbe({
        callerSessionId: bucket.callerSessionId,
        workspaceRoot: bucket.workspaceRoot,
        now: recheckAt,
      });
      const freshGate = fresh
        ? this.evaluateAutoWakeGates({
            event: eligible[0].event,
            evidence: fresh,
            now: recheckAt,
            ledger,
            skipRateLimit: true,
          })
        : null;
      if (
        !freshGate ||
        freshGate.allowed !== true ||
        freshGate.expectedActivityRevision === null ||
        (expectedRevision !== null && freshGate.expectedActivityRevision !== expectedRevision)
      ) {
        const reason = (freshGate && freshGate.code) || 'ACTIVITY_REVISION_MISMATCH';
        for (const entry of eligible) skipped.push({ deliveryId: entry.record.deliveryId, reason });
        return { ok: false, code: reason, ...base, skippedCount: skipped.length };
      }
    }

    const wakeRequestId = `wake_${randomUUID()}`;
    const batchId = `batch_${randomUUID()}`;
    const leased = [];
    for (const entry of eligible) {
      const deliveryId = entry.record.deliveryId;
      this.#callbackInFlight.add(deliveryId);
      const lease = ledger.leaseForWake({
        deliveryId,
        callerSessionId: bucket.callerSessionId,
        workspaceRoot: bucket.workspaceRoot,
        leaseOwner: this.wakeLeaseOwner,
        leaseMs: this.wakeLeaseMs,
        wakeRequestId,
        batchId,
        summaryText: entry.record.summaryText,
        now,
      });
      if (!lease.ok) {
        this.#callbackInFlight.delete(deliveryId);
        skipped.push({ deliveryId, reason: lease.code || lease.reasonCode || 'LEASE_CONFLICT' });
        continue;
      }
      const begun = ledger.beginWakeSubmission({
        deliveryId,
        leaseToken: lease.leaseToken,
        wakeRequestId,
        now,
      });
      if (!begun.ok) {
        this.#callbackInFlight.delete(deliveryId);
        skipped.push({ deliveryId, reason: begun.code || 'WAKE_PREPARE_FAILED' });
        continue;
      }
      leased.push({ ...entry, leaseToken: lease.leaseToken });
    }
    if (leased.length === 0) return { ok: false, code: 'LEASE_CONFLICT', ...base, skippedCount: skipped.length };

    const text = this.#wakeBatchText(
      leased.map((entry) => entry.record),
      summaryText,
    );
    let accepted = false;
    let failureCode = null;
    if (typeof promptIfIdle === 'function') {
      try {
        const outcome = await promptIfIdle({
          sessionId: bucket.callerSessionId,
          text,
          mode: 'queue',
          wakeRequestId,
          batchId,
          summaryText,
          summaryBytes: Buffer.byteLength(summaryText, 'utf8'),
          eventCount: leased.length,
        });
        accepted = Boolean(outcome && outcome.accepted === true);
        if (!accepted) failureCode = asText(outcome && outcome.code) || 'HOST_NOT_ACCEPTED';
      } catch {
        failureCode = 'PROMPT_IF_IDLE_FAILED';
      }
    } else {
      try {
        const delivery = await this.#deliverPrompt({
          sessionId: bucket.callerSessionId,
          text,
          mode: 'queue',
        });
        accepted = Boolean(delivery && delivery.ok === true && delivery.value && delivery.value.accepted === true);
        if (!accepted) failureCode = (delivery && delivery.code) || 'HOST_ACCEPTANCE_UNCONFIRMED';
      } catch {
        failureCode = 'WAKE_DELIVERY_FAILED';
      }
    }

    const delivered = [];
    const failed = [];
    if (accepted) {
      for (const entry of leased) {
        const marked = ledger.markWakeDelivered({
          deliveryId: entry.record.deliveryId,
          leaseToken: entry.leaseToken,
          wakeRequestId,
          now: finiteMillis(this.now()) ?? now,
        });
        this.#callbackInFlight.delete(entry.record.deliveryId);
        if (marked && marked.ok === true) {
          delivered.push({
            deliveryId: entry.record.deliveryId,
            jobId: entry.record.jobId,
            sessionId: bucket.callerSessionId,
            accepted: true,
            wakeRequestId,
            batchId,
            deliveredAt: marked.deliveredAt || null,
          });
        } else {
          failed.push({
            deliveryId: entry.record.deliveryId,
            accepted: true,
            code: (marked && marked.code) || 'EVENT_MARK_FAILED',
          });
        }
      }
      if (delivered.length > 0) {
        this.#lastWakeBySession.set(bucket.callerSessionId, now);
        this.#rememberWakeCausality(bucket.callerSessionId, leased);
      }
    } else {
      for (const entry of leased) {
        const marked = ledger.markWakeUncertain({
          deliveryId: entry.record.deliveryId,
          leaseToken: entry.leaseToken,
          wakeRequestId,
          reason: failureCode || 'HOST_NOT_ACCEPTED',
          now: finiteMillis(this.now()) ?? now,
        });
        this.#callbackInFlight.delete(entry.record.deliveryId);
        failed.push({
          deliveryId: entry.record.deliveryId,
          accepted: false,
          code: failureCode || (marked && marked.code) || 'HOST_NOT_ACCEPTED',
          deliveryState: (marked && marked.deliveryState) || 'uncertain',
        });
      }
    }
    return {
      ok: accepted,
      code: accepted ? 'OK' : failureCode || 'HOST_NOT_ACCEPTED',
      ...base,
      skippedCount: skipped.length,
      wakeRequestId,
      batchId,
      summaryText,
      summaryBytes: Buffer.byteLength(summaryText, 'utf8'),
      eventCount: leased.length,
      events: leased.map((entry) => entry.record.deliveryId),
      delivered,
      deliveredCount: delivered.length,
      failed,
      failedCount: failed.length,
      accepted,
      inboxOnly: delivered.length === 0,
    };
  }

  /**
   * Gate-protected callback delivery. Kept under the historical name: pending
   * `job_callback` events are offered to the D-1 gates and then drained
   * (the production event path is `offerJobCallbacks` with its one-shot
   * 1500ms coalescing timer). The receipt is still the only delivery
   * authority: only `accepted === true` marks an event delivered, and a
   * non-accepted submission is recorded `uncertain` (never auto-resent).
   *
   * @param {object|object} [optionsOrRuntime]
   * @returns {Promise<Record<string, any>>}
   */
  async deliverJobCallbacks(optionsOrRuntime = {}) {
    const isRuntime =
      optionsOrRuntime &&
      typeof optionsOrRuntime === 'object' &&
      typeof optionsOrRuntime.getPendingEvents === 'function' &&
      typeof optionsOrRuntime.markEventDelivered === 'function';
    const opts = isRuntime
      ? { jobRuntime: optionsOrRuntime }
      : optionsOrRuntime && typeof optionsOrRuntime === 'object' && !Array.isArray(optionsOrRuntime)
        ? optionsOrRuntime
        : {};
    const empty = {
      attempted: 0,
      pendingCount: 0,
      scheduled: [],
      scheduledCount: 0,
      delivered: [],
      deliveredCount: 0,
      skipped: [],
      skippedCount: 0,
      failed: [],
      failedCount: 0,
    };
    if (isRuntime) this.attachJobRuntime(opts.jobRuntime);
    const offered = this.offerJobCallbacks(opts);
    if (!offered.ok) return { ok: false, code: offered.code, ...empty, skipped: offered.skipped || [], skippedCount: offered.skippedCount || 0, inboxOnly: true };
    if (opts.flushNow === false) {
      return {
        ok: true,
        attempted: offered.pendingCount,
        pendingCount: offered.pendingCount,
        scheduled: offered.scheduled,
        scheduledCount: offered.scheduledCount,
        delivered: [],
        deliveredCount: 0,
        skipped: offered.skipped,
        skippedCount: offered.skippedCount,
        failed: [],
        failedCount: 0,
        inboxOnly: offered.scheduledCount === 0,
      };
    }
    const flushed = await this.flushAutoWakeBuckets(opts.now);
    const delivered = [];
    const failed = [];
    const skipped = [...offered.skipped];
    for (const result of Array.isArray(flushed.results) ? flushed.results : []) {
      if (!result || typeof result !== 'object') continue;
      for (const item of Array.isArray(result.delivered) ? result.delivered : []) delivered.push(item);
      for (const item of Array.isArray(result.failed) ? result.failed : []) failed.push(item);
      for (const item of Array.isArray(result.skipped) ? result.skipped : []) skipped.push(item);
      if (result.ok === false && result.code && result.code !== 'NO_PENDING_BUCKET' && result.code !== 'NO_ELIGIBLE_EVENTS') {
        skipped.push({
          reason: result.code,
          callerSessionId: result.callerSessionId || null,
          workspaceRoot: result.workspaceRoot || null,
          retryAtMs: result.retryAtMs ?? null,
          inboxOnly: true,
        });
      }
    }
    return {
      ok: true,
      attempted: offered.pendingCount,
      pendingCount: offered.pendingCount,
      scheduled: offered.scheduled,
      scheduledCount: offered.scheduledCount,
      delivered,
      deliveredCount: delivered.length,
      skipped,
      skippedCount: skipped.length,
      failed,
      failedCount: failed.length,
      inboxOnly: delivered.length === 0,
    };
  }

  deliverPendingJobCallbacks(optionsOrRuntime = {}) {
    return this.deliverJobCallbacks(optionsOrRuntime);
  }

  flushJobCallbacks(optionsOrRuntime = {}) {
    return this.deliverJobCallbacks(optionsOrRuntime);
  }

  drainJobCallbacks(optionsOrRuntime = {}) {
    return this.deliverJobCallbacks(optionsOrRuntime);
  }

  processJobCallbacks(optionsOrRuntime = {}) {
    return this.deliverJobCallbacks(optionsOrRuntime);
  }

  /**
   * Keep host activity authoritative until stop is confirmed.
   *
   * @param {{ sessionId?: string, reason?: string, turnId?: string, timeoutMs?: number }} [options]
   */
  async cancelTurn(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const sessionId = asText(opts.sessionId).trim();
    const reason = asText(opts.reason);
    const turnId = asText(opts.turnId).trim();
    if (sessionId === '') {
      return { ok: false, code: 'SESSION_REQUIRED', error: 'sessionId is required' };
    }
    const session = this.store.getSession(sessionId);
    if (!session) {
      return { ok: false, code: 'SESSION_NOT_FOUND', error: `session not found: ${sessionId}` };
    }

    if (turnId && session.turnId !== turnId) return {ok:false, cancelled:false, code:'TURN_CHANGED'};
    const activeTurn = session.turnId;
    const notes = [];
    let host = { ok: false };

    const controller = this.getService('sessionController');
    if (controller) {
      host = await this.#tryVariants({
        service: controller,
        label: 'sessionController',
        names: CONTROLLER_CANCEL_METHODS,
        timeoutMs: opts.timeoutMs ?? CANCEL_TIMEOUT_MS,
        variants: () => [[{ sessionId, turnId, reason }], [sessionId]],
      });
      if (!host.ok) notes.push(...host.notes);
    }

    if (!host.ok && host.code !== 'HOST_CALL_FAILED') {
      const agents = this.getService('agents');
      if (agents && typeof agents.get === 'function') {
        let agent = null;
        try {
          agent = agents.get(sessionId) || null;
        } catch {
          agent = null;
        }
        if (agent) {
          host = await this.#tryVariants({
            service: agent,
            label: 'agent',
            names: AGENT_CANCEL_METHODS,
            timeoutMs: opts.timeoutMs ?? CANCEL_TIMEOUT_MS,
            variants: () => [[{ reason }], []],
          });
          if (!host.ok) notes.push(...host.notes);
        } else {
          notes.push('agents.get returned no agent');
        }
      }
    }

    if (host.ok && (host.value === false || host.value?.ok === false || host.value?.accepted === false ||
        host.value?.cancelled === false || host.value?.success === false)) {
      return {ok:false, sessionId, cancelled:false, code:'CANCEL_REJECTED'};
    }
    if (!host.ok && (controller || session.hostManaged)) {
      return {ok:false, sessionId, cancelled:false, code:'CANCEL_UNCONFIRMED', notes};
    }
    if (host.ok && session.running) {
      if (session.turnId !== activeTurn) return {ok:false, sessionId, cancelled:false, code:'TURN_CHANGED'};
      return {ok:true, sessionId, cancelled:false, pending:true, transport:'host', code:'CANCEL_PENDING'};
    }
    const memory = this.store.cancelSessionTurn(sessionId, reason);
    return {
      ok: true,
      sessionId,
      cancelled: true,
      turnId: memory.turnId || turnId,
      reason,
      transport: host.ok ? 'host' : 'store',
      method: host.ok ? host.method : 'store.cancelSessionTurn',
      degraded: host.ok !== true,
      notes,
    };
  }

  /**
   * Incremental store context, enriched with host session rows when `sessionQuery`
   * is available. Cross-workspace reads stay refused by the store.
   *
   * @param {{ workspaceRoot?: string, sessionId?: string, sinceSeq?: number,
   *           compact?: boolean, clientId?: string }} [options]
   */
  async getContext(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const local = this.store.getContext(opts);
    if (!local.ok) return local;

    let hostSessions = null;
    const notes = [];
    const query = this.getService('sessionQuery');
    if (query) {
      const usable = QUERY_LIST_METHODS.filter(
        (name) => typeof query[name] === 'function' && !/inject/i.test(name),
      );
      for (const name of usable) {
        const outcome = await callWithTimeout(
          query[name].bind(query),
          [{ workspaceRoot: asText(opts.workspaceRoot).trim(), limit: 20 }],
          LIST_TIMEOUT_MS,
        );
        if (!outcome.ok) {
          notes.push(`sessionQuery.${name}: ${describeFailure(outcome)}`);
          continue;
        }
        const records = asArray(outcome.value);
        hostSessions = records.map((record) => ({
          sessionId: extractSessionId(record),
          workspaceRoot: hostSessionRoot(record),
          title: asText(record?.title ?? record?.name),
          running: record?.running === true,
          updatedAt: Number(record?.updatedAt ?? record?.updated_at) || 0,
        }));
        break;
      }
    }

    return {
      ...local,
      hostAvailable: this.hasHostSessionApi(),
      hostSessions,
      notes,
      lifecycleAttached: this.#lifecycleDispose !== null,
    };
  }

  /**
   * Byte-bounded transcript quote with the cross-workspace guard applied twice: once
   * by the store and once on the host fallback.
   *
   * @param {{ sessionId?: string, workspaceRoot?: string, maxMessages?: number,
   *           maxBytes?: number, sinceSeq?: number }} [options]
   */
  async quoteSession(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const sessionId = asText(opts.sessionId).trim();
    const claimedRoot = asText(opts.workspaceRoot).trim();

    const local = this.store.quoteSession(opts);
    if (local.ok === true) return { ...local, source: 'store' };
    // Only a missing local session may be re-read from the host. Any other failure --
    // especially SESSION_WORKSPACE_MISMATCH -- is authoritative and propagates.
    if (local.code !== 'SESSION_NOT_FOUND') return local;

    const query = this.getService('sessionQuery');
    if (!query) return local;
    const usable = QUERY_READ_METHODS.filter((name) => typeof query[name] === 'function' && !/inject/i.test(name));
    let raw = null;
    const notes = [];
    for (const name of usable) {
      const outcome = await callWithTimeout(query[name].bind(query), [{ sessionId }], LIST_TIMEOUT_MS);
      if (outcome.ok) {
        raw = outcome.value;
        break;
      }
      notes.push(`sessionQuery.${name}: ${describeFailure(outcome)}`);
    }
    if (!raw) return { ...local, notes };

    const hostRoot = hostSessionRoot(raw);
    if (claimedRoot !== '' && hostRoot !== '' && !isSameWorkspacePath(claimedRoot, hostRoot)) {
      return {
        ok: false,
        code: 'SESSION_WORKSPACE_MISMATCH',
        error: `session ${sessionId} belongs to ${hostRoot}, not ${resolveRoot(claimedRoot)}`,
        sessionId,
        sessionWorkspaceRoot: hostRoot,
        requestedWorkspaceRoot: resolveRoot(claimedRoot),
        source: 'host',
      };
    }

    const requestedMessages = Number(opts.maxMessages);
    const maxMessages = Math.max(
      1,
      Math.min(MAX_HOST_MESSAGES, Math.floor(requestedMessages > 0 ? requestedMessages : DEFAULT_HOST_MESSAGES)),
    );
    const requestedBytes = Number(opts.maxBytes);
    const maxBytes = Math.max(
      1,
      Math.min(MAX_QUOTE_BYTES, Math.floor(requestedBytes > 0 ? requestedBytes : DEFAULT_QUOTE_BYTES)),
    );
    const sinceSeq = Number.isFinite(Number(opts.sinceSeq)) ? Math.max(0, Math.floor(Number(opts.sinceSeq))) : 0;

    const all = extractHostMessages(raw);
    const fresh = sinceSeq > 0 ? all.slice(sinceSeq) : all;
    const candidates = fresh.slice(-maxMessages);
    let truncated = fresh.length > candidates.length;
    let usedBytes = 0;
    const kept = [];
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const message = candidates[index];
      const line = `[${message.role}] ${message.text}`;
      const cost = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
      if (usedBytes + cost > maxBytes) {
        if (kept.length === 0) {
          const partial = truncateUtf8(line, maxBytes);
          if (partial.text !== '') {
            kept.push({ seq: index + 1, role: message.role, text: partial.text, time: message.time, byteTruncated: true });
            usedBytes = partial.byteLength;
          }
        }
        truncated = true;
        break;
      }
      kept.push({ seq: index + 1, role: message.role, text: message.text, time: message.time, byteTruncated: false });
      usedBytes += cost;
    }
    kept.reverse();

    return {
      ok: true,
      source: 'host',
      sessionId,
      workspaceRoot: hostRoot,
      messages: kept,
      lastSeq: all.length,
      sinceSeq,
      maxMessages,
      maxBytes,
      byteLength: usedBytes,
      omitted: fresh.length - kept.length,
      truncated,
      notes,
    };
  }

  /**
   * Mirror host lifecycle events into the store: `agent/status` drives activity,
   * `session/event` drives both activity and the message stream.
   *
   * @returns {() => void} idempotent disposer
   */
  attachLifecycleListeners() {
    if (this.#lifecycleDispose) return this.#lifecycleDispose;
    if (this.#disposed) {
      this.#lifecycleDispose = () => {};
      return this.#lifecycleDispose;
    }
    if (typeof this.ctx?.on !== 'function') {
      // No event bus (unit-test ctx): expose a no-op disposer rather than throwing.
      this.#lifecycleDispose = () => {};
      return this.#lifecycleDispose;
    }

    const disposers = [];
    const store = this.store;

    const record = (sessionId, running) => {
      const id = asText(sessionId).trim();
      if (id === '') return;
      try {
        store.noteSessionActivity(id, running === true);
      } catch {
        /* activity mirroring must never break the host event loop */
      }
    };

    const recordMessage = (sessionId, payload) => {
      const id = asText(sessionId).trim();
      if (id === '') return;
      const text = asText(
        payload.text ?? (textOfContent(payload.content) || textOfContent(payload.message?.content)),
      );
      if (text.trim() === '') return;
      if (!store.getSession(id)) return;
      try {
        const role = asText(payload.role ?? payload.author, 'assistant').trim().toLowerCase() || 'assistant';
        const final = payload.final !== false && payload.partial !== true
          && payload.message?.final !== false && payload.message?.partial !== true;
        store.appendMessage(id, { role, text, meta: { source: 'host/event', final } });
      } catch {
        /* message mirroring is best-effort */
      }
    };

    const subscribe = (eventName, handler) => {
      try {
        const dispose = this.ctx.on(eventName, handler, { global: true });
        if (typeof dispose === 'function') disposers.push(dispose);
        else if (dispose && typeof dispose.dispose === 'function') disposers.push(() => dispose.dispose());
      } catch {
        try {
          const dispose = this.ctx.on(eventName, handler);
          if (typeof dispose === 'function') disposers.push(dispose);
        } catch {
          /* listener registration is optional */
        }
      }
    };

    const progress = createProgressSink(store);
    subscribe('agent/assistant-stream', progress.stream);
    subscribe('agent/status', (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const sessionId = payload.sessionId ?? payload.id ?? payload.session?.id ?? payload.agent?.session?.id;
      const status = asText(payload.status ?? payload.state).trim().toLowerCase();
      const running =
        payload.running === true || status === 'running' || status === 'busy' || status === 'working';
      record(sessionId, running);
    });

    subscribe('session/event', (session, event) => {
      const payload = event ?? session;
      if (!payload || typeof payload !== 'object') return;
      const id = session?.id ?? session?.header?.id ?? payload.sessionId ?? payload.session?.id ?? payload.data?.sessionId;
      const type = asText(payload.type).trim().toLowerCase();
      const data = payload.data ?? payload;
      this.dshSessions?.onEvent(id, payload);
      if (type === 'turn/start') record(id, true);
      else if (type === 'turn/end') record(id, false);
      else if (typeof payload.running === 'boolean') record(id, payload.running);
      else if (payload.status === 'running' || payload.status === 'idle') record(id, payload.status === 'running');
      progress.event(id, type, data);
      if (type === 'assistant/message' || type === 'agent/text' || type === 'message') {
        recordMessage(id, type === 'assistant/message' ? { ...data, role: 'assistant' } : data);
      }
    });

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const entry of disposers.splice(0)) {
        try {
          entry();
        } catch {
          /* one bad disposer must not block teardown */
        }
      }
      this.#lifecycleDispose = null;
    };
    this.#lifecycleDispose = dispose;
    return dispose;
  }

  /** Release adapter resources. The injected store stays the caller's to dispose. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const state of this.permissionStates.values()) this.#clearPermissionTimer(state);
    this.permissionStates.clear();
    for (const bucket of this.#wakeBuckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.#wakeBuckets.clear();
    this.#lastWakeBySession.clear();
    this.#causalBySession.clear();
    const dispose = this.#lifecycleDispose;
    this.#lifecycleDispose = null;
    if (typeof dispose === 'function') {
      try {
        dispose();
      } catch {
        /* teardown is best-effort */
      }
    }
  }
}

/**
 * Build a host adapter.
 *
 * @param {object} ctx Cordis context (may be `null`)
 * @param {import('./bridge-store.mjs').BridgeStore} store store to drive
 * @returns {DshHostAdapter}
 */
export function createHostAdapter(ctx, store, options = {}) {
  return new DshHostAdapter(ctx, store, options);
}

export default { createHostAdapter, DshHostAdapter };
