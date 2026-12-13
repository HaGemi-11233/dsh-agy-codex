// Shared, dependency-free: publish a copy with each independently installed bridge.
//
// P0-D unified wait contract (shared core: no imports, no `lib/drivers/*`).
//
// Two questions that used to be conflated are now separate fields:
//   `waitStatus` — how did THIS wait call end?
//                  completed | timeout | stalled | interrupted | error
//   `taskStatus` — what is the background task actually doing?
//                  queued | starting | running | waiting_input | finalizing |
//                  completed | failed | cancelled | timed_out | orphaned
// A wait that runs out of budget while the task is still running reports
// `timeout` + `running` with `isNormalTimeout: true`. That is a normal,
// expected outcome: it must never trigger an automatic retry or a cancel.
//
// Legacy exports `runOrdered` and `waitStatus` are preserved verbatim: both
// independently installed bridges import them by name from this module.

/** Outcome of one wait call (not the task's lifecycle). */
export const WAIT_STATUSES = Object.freeze([
  'completed',
  'timeout',
  'stalled',
  'interrupted',
  'error',
]);

/** True lifecycle state of the background task. */
export const TASK_STATUSES = Object.freeze([
  'queued',
  'starting',
  'running',
  'waiting_input',
  'finalizing',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'orphaned',
]);

/** States after which the task will not change on its own. */
export const TERMINAL_TASK_STATUSES = Object.freeze(new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'orphaned',
]));

/** States that are alive and merely need more wall-clock time. A wait that
 *  times out against one of these is normal (`isNormalTimeout: true`). */
export const ACTIVE_TASK_STATUSES = Object.freeze([
  'queued',
  'starting',
  'running',
  'waiting_input',
  'finalizing',
]);

export function isTerminalTaskStatus(status) {
  return TERMINAL_TASK_STATUSES.has(status);
}

export const DEFAULT_MIN_WAIT_MS = 1_000;
export const DEFAULT_TRANSPORT_MARGIN_MS = 15_000;
export const DEFAULT_REQUESTED_WAIT_MS = 120_000;

/** Per-caller wait ceilings and the host deadlines they must stay inside. */
export const CALLER_WAIT_CAPS = Object.freeze({
  agy: Object.freeze({ defaultMs: 120_000, capMs: 240_000, hostDeadlineMs: 360_000 }),
  codex: Object.freeze({ defaultMs: 180_000, capMs: 270_000, hostDeadlineMs: 300_000 }),
  dsh: Object.freeze({ defaultMs: 240_000, capMs: 600_000, hostDeadlineMs: 600_000 }),
});

// --- Legacy exports: signatures and return values must not change. ---------

export async function runOrdered(targets, concurrency, run) {
  const results = Array(targets.length).fill(null);
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const index = cursor++;
      try {
        results[index] = await run(targets[index], index);
      } catch {
        // Each bridge maps a null slot to its own structured per-target error.
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(targets.length, concurrency)}, worker));
  return results;
}

export function waitStatus(running, hasReply, stalled = false) {
  if (stalled) return 'stalled';
  if (running) return 'still_running';
  return hasReply ? 'completed' : 'timeout';
}

// --- P0-D wait contract ----------------------------------------------------

/** Coerce a millisecond value to a non-negative integer, or `null`. */
function toMsOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.max(0, Math.floor(parsed));
  }
  return null;
}

/** Coerce a millisecond value to a non-negative integer with a fallback. */
function toMs(value, fallback) {
  const parsed = toMsOrNull(value);
  return parsed == null ? fallback : parsed;
}

/**
 * Map the legacy `(running, hasReply, stalled)` signal set onto the unified
 * dual-status contract.
 *
 * @param {{running?: boolean, hasReply?: boolean, stalled?: boolean,
 *          interrupted?: boolean, error?: unknown, taskStatus?: string,
 *          timedOut?: boolean}} [input]
 * @returns {{waitStatus: string, taskStatus: string, legacyStatus: string,
 *            isNormalTimeout: boolean}}
 */
export function normalizeWaitOutcome(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const running = source.running === true;
  const hasReply = source.hasReply === true;
  const stalled = source.stalled === true;
  const interrupted = source.interrupted === true;
  const timedOut = source.timedOut === true;
  const hasError = source.error != null && source.error !== false;

  // The pre-P0-D protocol value, kept for consumers that still read it.
  const legacyStatus = waitStatus(running, hasReply, stalled);

  let resolvedWaitStatus;
  if (hasError) resolvedWaitStatus = 'error';
  else if (interrupted) resolvedWaitStatus = 'interrupted';
  else if (stalled || legacyStatus === 'stalled') resolvedWaitStatus = 'stalled';
  else if (hasReply) resolvedWaitStatus = 'completed';
  else if (timedOut) resolvedWaitStatus = 'timeout';
  else if (legacyStatus === 'completed') resolvedWaitStatus = 'completed';
  else resolvedWaitStatus = 'timeout';

  const declaredTaskStatus =
    typeof source.taskStatus === 'string' && TASK_STATUSES.includes(source.taskStatus)
      ? source.taskStatus
      : null;

  let taskStatus = declaredTaskStatus;
  if (!taskStatus) {
    if (resolvedWaitStatus === 'error') taskStatus = 'failed';
    else if (resolvedWaitStatus === 'interrupted') taskStatus = 'cancelled';
    else if (resolvedWaitStatus === 'stalled') taskStatus = running ? 'running' : 'orphaned';
    else if (resolvedWaitStatus === 'completed') taskStatus = 'completed';
    else taskStatus = running ? 'running' : 'timed_out';
  }

  const isNormalTimeout =
    resolvedWaitStatus === 'timeout' && ACTIVE_TASK_STATUSES.includes(taskStatus);

  return { waitStatus: resolvedWaitStatus, taskStatus, legacyStatus, isNormalTimeout };
}

/**
 * Layered wait budget:
 *   effectiveWaitMs = min(requestedWaitMs,
 *                         callerWaitCapMs,
 *                         remainingHostDeadlineMs - transportMarginMs)
 * floored at `minWaitMs` (default 1000 ms).
 *
 * Unknown or missing bounds are treated as unbounded (`Infinity`) rather than
 * guessed, except that a known `caller` supplies its own defaults.
 */
export function computeEffectiveWaitBudget(opts = {}) {
  const source = opts && typeof opts === 'object' ? opts : {};

  const callerKey =
    typeof source.caller === 'string' ? source.caller.trim().toLowerCase() : '';
  const caps = Object.prototype.hasOwnProperty.call(CALLER_WAIT_CAPS, callerKey)
    ? CALLER_WAIT_CAPS[callerKey]
    : null;
  const caller = caps ? callerKey : null;

  const minWaitMs = toMs(source.minWaitMs, DEFAULT_MIN_WAIT_MS);
  const transportMarginMs = toMs(source.transportMarginMs, DEFAULT_TRANSPORT_MARGIN_MS);

  let requestedWaitMs = toMsOrNull(source.requestedWaitMs);
  if (requestedWaitMs == null) {
    const requestedWaitSec = toMsOrNull(source.requestedWaitSec);
    if (requestedWaitSec != null) requestedWaitMs = requestedWaitSec * 1_000;
  }
  if (requestedWaitMs == null) {
    requestedWaitMs = toMs(
      source.defaultWaitMs,
      caps ? caps.defaultMs : DEFAULT_REQUESTED_WAIT_MS,
    );
  }

  const explicitCap = toMsOrNull(source.callerWaitCapMs);
  const callerWaitCapMs = explicitCap ?? (caps ? caps.capMs : Infinity);
  const explicitHostDeadline = toMsOrNull(source.remainingHostDeadlineMs);
  const remainingHostDeadlineMs = explicitHostDeadline ?? (caps ? caps.hostDeadlineMs : Infinity);

  const hostAllowanceMs = Number.isFinite(remainingHostDeadlineMs)
    ? remainingHostDeadlineMs - transportMarginMs
    : Infinity;

  let effectiveWaitMs = Math.min(requestedWaitMs, callerWaitCapMs, hostAllowanceMs);
  let clampReason = '';

  if (effectiveWaitMs !== requestedWaitMs) {
    clampReason = hostAllowanceMs < callerWaitCapMs ? 'host_deadline_margin' : 'caller_wait_cap';
  }
  if (effectiveWaitMs < minWaitMs) {
    effectiveWaitMs = minWaitMs;
    clampReason = 'min_wait_floor';
  }

  return {
    requestedWaitMs,
    effectiveWaitMs,
    clamped: effectiveWaitMs !== requestedWaitMs,
    clampReason,
    caller,
    callerWaitCapMs,
    remainingHostDeadlineMs,
    transportMarginMs,
  };
}

const BUDGET_FIELDS = [
  'requestedWaitMs',
  'effectiveWaitMs',
  'clamped',
  'clampReason',
  'caller',
  'callerWaitCapMs',
  'remainingHostDeadlineMs',
  'transportMarginMs',
];

function pickBudgetFields(budget) {
  const fields = {};
  for (const key of BUDGET_FIELDS) fields[key] = budget[key];
  return fields;
}

/** Accept either a pre-computed budget or the raw knobs for one. */
function resolveWaitBudget({ budget, caller, requestedWaitMs }) {
  if (budget && typeof budget === 'object' && Number.isFinite(budget.effectiveWaitMs)) {
    return {
      requestedWaitMs: Number.isFinite(budget.requestedWaitMs)
        ? budget.requestedWaitMs
        : budget.effectiveWaitMs,
      effectiveWaitMs: Math.max(0, Math.floor(budget.effectiveWaitMs)),
      clamped: budget.clamped === true,
      clampReason: typeof budget.clampReason === 'string' ? budget.clampReason : '',
      caller: budget.caller ?? null,
      callerWaitCapMs: budget.callerWaitCapMs ?? null,
      remainingHostDeadlineMs: budget.remainingHostDeadlineMs ?? null,
      transportMarginMs: budget.transportMarginMs ?? null,
    };
  }
  if (typeof budget === 'number' && Number.isFinite(budget)) {
    return computeEffectiveWaitBudget({
      ...(caller != null ? { caller } : {}),
      requestedWaitMs: budget,
    });
  }
  const opts = budget && typeof budget === 'object' ? { ...budget } : {};
  if (requestedWaitMs != null) opts.requestedWaitMs = requestedWaitMs;
  if (caller != null) opts.caller = caller;
  return computeEffectiveWaitBudget(opts);
}

function isSignalAborted(signal) {
  return Boolean(signal && signal.aborted === true);
}

/** Sleep, but wake immediately when the signal aborts. */
function sleepWithAbort(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', finish);
      }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) return finish();
      signal.addEventListener('abort', finish, { once: true });
    }
  });
}

const defaultIsDone = (snapshot) =>
  isTerminalTaskStatus(snapshot?.taskStatus) || snapshot?.done === true;

const snapshotTaskStatus = (snapshot) =>
  typeof snapshot?.taskStatus === 'string' && TASK_STATUSES.includes(snapshot.taskStatus)
    ? snapshot.taskStatus
    : null;

/**
 * Shared polling engine for any caller (AGY / Codex / DSH, either bridge).
 *
 * It never cancels the background task when its own budget runs out: the
 * result is `{ waitStatus: 'timeout', taskStatus: 'running' | ..., isNormalTimeout: true }`.
 *
 * @param {{poll: Function, isDone?: Function, budget?: object|number,
 *          requestedWaitMs?: number, caller?: string,
 *          pollIntervalMs?: number, signal?: AbortSignal}} options
 * @returns {Promise<{ok: boolean, waitStatus: string, taskStatus: string,
 *          isNormalTimeout: boolean, elapsedMs: number, snapshot: unknown,
 *          error?: unknown} & object>}
 */
export async function waitForTarget(options = {}) {
  const {
    poll,
    isDone,
    budget,
    requestedWaitMs,
    caller,
    pollIntervalMs = 100,
    signal,
  } = options && typeof options === 'object' ? options : {};

  if (typeof poll !== 'function') {
    throw new TypeError('waitForTarget: `poll` must be a function');
  }

  const resolvedBudget = resolveWaitBudget({ budget, caller, requestedWaitMs });
  const fields = pickBudgetFields(resolvedBudget);
  const interval = Math.max(0, Math.floor(Number.isFinite(pollIntervalMs) ? pollIntervalMs : 100));
  const done = typeof isDone === 'function' ? isDone : defaultIsDone;
  const startedAt = Date.now();

  let snapshot;
  let polls = 0;

  const elapsed = () => Date.now() - startedAt;

  const timedOut = () => ({
    ok: true,
    waitStatus: 'timeout',
    taskStatus: snapshotTaskStatus(snapshot) || 'running',
    isNormalTimeout: true,
    ...fields,
    elapsedMs: elapsed(),
    polls,
    snapshot,
  });

  const interrupted = () => ({
    ok: true,
    waitStatus: 'interrupted',
    taskStatus: snapshotTaskStatus(snapshot) || 'cancelled',
    isNormalTimeout: false,
    ...fields,
    elapsedMs: elapsed(),
    polls,
    snapshot,
  });

  const failed = (error) => ({
    ok: false,
    waitStatus: 'error',
    taskStatus: snapshotTaskStatus(snapshot) || 'failed',
    isNormalTimeout: false,
    error,
    ...fields,
    elapsedMs: elapsed(),
    polls,
    snapshot,
  });

  while (true) {
    if (isSignalAborted(signal)) return interrupted();
    if (polls > 0 && elapsed() >= resolvedBudget.effectiveWaitMs) return timedOut();

    try {
      snapshot = await poll();
      polls += 1;
    } catch (error) {
      return failed(error);
    }

    let finished = false;
    try {
      finished = done(snapshot) === true;
    } catch (error) {
      return failed(error);
    }
    if (finished) {
      return {
        ok: true,
        waitStatus: 'completed',
        taskStatus: snapshotTaskStatus(snapshot) || 'completed',
        isNormalTimeout: false,
        ...fields,
        elapsedMs: elapsed(),
        polls,
        snapshot,
      };
    }

    if (isSignalAborted(signal)) return interrupted();

    const remaining = resolvedBudget.effectiveWaitMs - elapsed();
    if (remaining <= 0) return timedOut();
    await sleepWithAbort(Math.min(interval, remaining), signal);
  }
}
