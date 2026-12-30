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

function workspacePathOf(record) {
  if (!record || typeof record === 'string') return '';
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
          outcome.ok ? finish(outcome.value) : { ok: false, code: 'WORKSPACE_LOOKUP_FAILED' },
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
        const hitPath = workspacePathOf(hit);
        if (hitPath === '') {
          workspaceId = workspaceIdOf(hit);
          matchedBy = 'exact';
        } else {
          const hitInfo = resolveCanonicalPath(hitPath);
          const hitCanonical = hitInfo.ok ? hitInfo.canonicalPath : resolveRoot(hitPath);
          const exact = pathComparisonKey(hitCanonical) === pathComparisonKey(canonicalTarget);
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
            const candidate = workspacePathOf(record);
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
              best = { record, candidate, exact, depth };
            }
          }
          if (best) {
            workspaceId = workspaceIdOf(best.record);
            hostRoot = best.candidate;
            matchedBy = best.exact ? 'exact' : 'ancestor';
          }
        } catch {
          /* ignore a broken list() */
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
    const createdRoot = workspacePathOf(outcome.value);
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
    const permissionMode = asText(opts.permissionMode).trim() || DEFAULT_PERMISSION_PRESET;
    const approvalPolicy = asText(opts.approvalPolicy).trim() || DEFAULT_APPROVAL_POLICY;

    let hostSessionId = '';
    let hostMethod = '';
    if (opts.preferHost !== false) {
      const controller = this.getService('sessionController');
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

    let policyOutcome = { ok: true, reason: '', verification: 'none' };
    if (hostSessionId !== '') {
      policyOutcome = await this.#applyHostPolicy({ sessionId: hostSessionId, permissionMode, approvalPolicy, notes });
    }

    const storeOptions = {
      workspaceRoot: workspace.workspaceRoot,
      cwd: workspace.workspaceRoot,
      clientId,
      threadOrConvId,
      title,
      permissionMode,
      approvalPolicy,
    };
    if (asText(opts.sessionId).trim() !== '') storeOptions.sessionId = asText(opts.sessionId).trim();
    else if (hostSessionId !== '') storeOptions.sessionId = hostSessionId;

    const created = this.store.createSession(storeOptions);
    if (!created.ok) return { ...created, source: 'store', notes };
    const sessionId = created.sessionId;
    const record = this.store.getSession(sessionId);
    if (hostSessionId) record.hostManaged = true;
    let permissionState = null;
    if (hostSessionId !== '') {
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
      if (!result.promptSent) result.notes.push(`prompt not delivered: ${asText(delivery.code, 'unknown')}`);
      if (result.promptSent && opts.wait === true) {
        result.reply = await this.store.waitForActivity({
          sessionId,
          sinceSeq: 0,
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
        requestId: randomUUID(),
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
    const delivery = await this.#deliverPrompt({
      sessionId, text, mode: effectiveMode, interrupt, timeoutMs: opts.timeoutMs,
    });
    const offline = !this.getService('sessionController') && effectiveMode === 'queue';
    if (!delivery.ok && !offline) {
      return { ok: false, sessionId, mode: effectiveMode, queued: false, accepted: false,
        transport: 'host', degraded: true, code: delivery.code, notes: delivery.notes };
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

  /**
   * Drain pending `job_callback` events through the host's existing
   * `sessionController.prompt(request, signal)` protocol.
   *
   * The receipt is the only delivery authority: an event is marked delivered
   * (via `jobRuntime.markEventDelivered(deliveryId)`) only when the host returns
   * `accepted === true`. Unknown/refused/unconfirmed outcomes leave the event
   * claimable for the next pass and never re-run the job.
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
    const runtime = this.#resolveJobRuntime(opts);
    const empty = {
      attempted: 0,
      pendingCount: 0,
      delivered: [],
      deliveredCount: 0,
      skipped: [],
      skippedCount: 0,
      failed: [],
      failedCount: 0,
    };
    if (!runtime) {
      return { ok: false, code: 'JOB_RUNTIME_UNAVAILABLE', ...empty };
    }
    let pending;
    try {
      pending = runtime.getPendingEvents({ type: 'job_callback', includeDelivered: false, jobId: opts.jobId });
    } catch (error) {
      return {
        ok: false,
        code: 'JOB_EVENT_LIST_FAILED',
        error: error && error.message ? String(error.message) : String(error),
        ...empty,
      };
    }
    const events = Array.isArray(pending)
      ? pending
      : Array.isArray(pending && pending.events)
        ? pending.events
        : [];
    const requestedLimit = Number(opts.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit >= 0 ? Math.floor(requestedLimit) : events.length;
    const delivered = [];
    const skipped = [];
    const failed = [];
    let attempted = 0;
    for (const event of events) {
      if (attempted >= limit) break;
      attempted += 1;
      if (!event || typeof event !== 'object') {
        skipped.push({ reason: 'INVALID_EVENT' });
        continue;
      }
      const eventId = asText(event.eventId).trim();
      const deliveryId = asText(event.deliveryId).trim();
      const jobId = asText(event.jobId).trim();
      const base = { deliveryId: deliveryId || null, eventId: eventId || null, jobId: jobId || null };
      if (event.type && event.type !== 'job_callback') {
        skipped.push({ ...base, reason: 'NOT_JOB_CALLBACK' });
        continue;
      }
      const key = deliveryId || eventId;
      if (key === '') {
        skipped.push({ ...base, reason: 'DELIVERY_ID_MISSING' });
        continue;
      }
      if (this.#callbackInFlight.has(key)) {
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
      if (event.autoWakeAllowed === false) {
        skipped.push({ ...base, reason: 'AUTO_WAKE_DISALLOWED' });
        continue;
      }
      const metadata = event.metadata && typeof event.metadata === 'object' ? event.metadata : {};
      const sessionId = asText(event.callerSessionId || metadata.callerSessionId || opts.sessionId).trim();
      if (sessionId === '') {
        skipped.push({ ...base, reason: 'CALLER_SESSION_MISSING' });
        continue;
      }
      const controller = this.getService('sessionController');
      if (!controller || typeof controller.prompt !== 'function') {
        failed.push({ ...base, sessionId, accepted: false, code: 'HOST_PROMPT_UNAVAILABLE' });
        continue;
      }
      this.#callbackInFlight.add(key);
      try {
        const delivery = await this.#deliverPrompt({
          sessionId,
          text: this.#callbackText(event),
          mode: 'queue',
          timeoutMs: opts.timeoutMs,
        });
        const accepted =
          delivery &&
          delivery.ok === true &&
          delivery.value &&
          delivery.value.accepted === true;
        if (!accepted) {
          failed.push({
            ...base,
            sessionId,
            accepted: false,
            code: (delivery && delivery.code) || 'HOST_ACCEPTANCE_UNCONFIRMED',
          });
          continue;
        }
        let marked = null;
        if (typeof runtime.markEventDelivered === 'function') {
          marked = runtime.markEventDelivered(deliveryId || eventId);
        }
        if (!marked || marked.ok !== true) {
          failed.push({
            ...base,
            sessionId,
            accepted: true,
            code: (marked && marked.code) || 'EVENT_MARK_FAILED',
          });
          continue;
        }
        delivered.push({
          ...base,
          sessionId,
          accepted: true,
          deliveredAt: marked.deliveredAt ?? event.deliveredAt ?? null,
        });
      } catch (error) {
        failed.push({
          ...base,
          sessionId,
          accepted: false,
          code: 'JOB_CALLBACK_DELIVERY_FAILED',
          error: error && error.message ? String(error.message) : String(error),
        });
      } finally {
        this.#callbackInFlight.delete(key);
      }
    }
    return {
      ok: true,
      attempted,
      pendingCount: events.length,
      delivered,
      deliveredCount: delivered.length,
      skipped,
      skippedCount: skipped.length,
      failed,
      failedCount: failed.length,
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
        const final = payload.final === true || payload.partial !== true;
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
