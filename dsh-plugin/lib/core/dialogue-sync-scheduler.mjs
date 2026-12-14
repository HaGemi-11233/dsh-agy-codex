/**
 * In-process asynchronous sync scheduler for the dialogue library.
 *
 * Zero npm dependencies. Node >= 20.
 *
 * Design goals (Wave 2 / Chunk 2B):
 *   1. **Single-flight.** Concurrent `triggerSync()` calls never start a second
 *      run while one is in progress; an already-covered request simply reuses
 *      the running job id (`reused: true`).
 *   2. **Merge-and-queue.** A request that asks for providers the running job
 *      does not cover is merged into one `pendingNext` slot. When the running
 *      round settles, exactly one more round starts carrying the union of all
 *      merged providers. Repeated merges collapse into that same slot, so a
 *      burst of requests can never pile up an unbounded queue.
 *   3. **No caller-controlled force.** `force` is never honoured from an
 *      external caller. Only an internal, explicit `{ trusted: true }` option
 *      (used by `poll`/`manual` triggers created inside this module) may widen a
 *      run; the value coming over HTTP/MCP is strictly ignored.
 *   4. **Never block the event loop or the process.** Runs are background
 *      promises, the periodic timer is `unref()`ed, and `dispose()`/`waitForIdle()`
 *      exist for graceful shutdown and deterministic tests.
 *
 * HTTP/MCP-facing envelope (`triggerSync` returns synchronously):
 *   - started  -> { ok: true, accepted: true, statusCode: 202, jobId, status: 'running', reused: false, merged: false, providers, createdAt }
 *   - reused   -> { ok: true, accepted: true, statusCode: 202, jobId, status: 'running', reused: true,  merged: false, providers, createdAt }
 *   - merged   -> { ok: true, accepted: true, statusCode: 202, jobId, status: 'queued',  reused: false, merged: true, mergedProviders, ... }
 *
 * @module core/dialogue-sync-scheduler
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Providers enabled when the caller does not name any. */
export const DEFAULT_SYNC_PROVIDERS = Object.freeze(['dsh', 'agy', 'codex']);

/** Hard upper bound on retained job records (completed/failed included). */
export const DEFAULT_MAX_JOB_HISTORY = 50;

/** Job lifecycle statuses. */
export const SYNC_JOB_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed']);

/** Terminal statuses. */
export const SYNC_TERMINAL_STATUSES = Object.freeze(['completed', 'failed']);

/** Triggers a caller is allowed to label a request with. */
export const SYNC_TRIGGER_KINDS = Object.freeze(['api', 'poll', 'manual']);

/** Accepted `statusCode` for an accepted-but-still-running sync. */
export const SYNC_ACCEPTED_STATUS_CODE = 202;

/**
 * The stat counters every job reports. Kept explicit so a partial `syncFn`
 * result can still produce a fully shaped `stats` object.
 */
export const SYNC_STAT_KEYS = Object.freeze([
  'discovered',
  'decoded',
  'exported',
  'searchable',
  'degraded',
  'skipped',
  'removed',
  'errors',
]);

/** Error codes surfaced by the scheduler itself (never by `syncFn`). */
export const SCHEDULER_ERROR_CODES = Object.freeze({
  NO_SYNC_FN: 'NO_SYNC_FN',
  SYNC_THREW: 'SYNC_THREW',
  DISPOSED: 'DISPOSED',
});

const DEFAULT_POLL_INTERVAL_MS = 0;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {unknown} value @returns {string} */
function asText(value) {
  return typeof value === 'string' ? value : '';
}

/** @param {unknown} value @returns {number} */
function asCount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 0 ? 0 : Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed < 0 ? 0 : Math.trunc(parsed);
  }
  return 0;
}

/**
 * Normalize one provider token. Providers are matched case-insensitively but
 * always stored lowercase so `DSH` and `dsh` cannot both end up in a run.
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeProvider(value) {
  return asText(value).trim().toLowerCase();
}

/**
 * De-duplicate and sort a provider list, preserving nothing else.
 *
 * @param {Iterable<unknown>} values
 * @returns {string[]}
 */
function normalizeProviders(values) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const value of values ?? []) {
    const provider = normalizeProvider(value);
    if (provider) out.add(provider);
  }
  return [...out].sort();
}

/**
 * Coerce an optional non-negative integer option.
 *
 * @param {unknown} value
 * @param {number | null} fallback
 * @returns {number | null}
 */
function optionalCount(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  return n < 0 ? 0 : n;
}

/**
 * Build a fully shaped `stats` object from a possibly partial `syncFn` result.
 *
 * @param {unknown} raw
 * @returns {{ discovered: number, decoded: number, exported: number, searchable: number, degraded: number, skipped: number, removed: number, errors: number }}
 */
function normalizeStats(raw) {
  const source = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  /** @type {Record<string, number>} */
  const stats = {};
  for (const key of SYNC_STAT_KEYS) stats[key] = asCount(source[key]);
  // `errors` may legitimately arrive as an array of error rows; the counter is
  // then the row count. A separate `errorCount` wins when both are present.
  if (Array.isArray(source.errors)) stats.errors = source.errors.length;
  if (source.errorCount !== undefined) stats.errors = asCount(source.errorCount);
  return /** @type {{ discovered: number, decoded: number, exported: number, searchable: number, degraded: number, skipped: number, removed: number, errors: number }} */ (stats);
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Create one process-local sync scheduler.
 *
 * @param {object} [options]
 * @param {(runOpts: object) => any} [options.syncFn] Injected worker, e.g.
 *   `(opts) => library.sync(opts)`. May be sync or async.
 * @param {string[]} [options.defaultProviders]
 * @param {number} [options.pollIntervalMs] Default for `startPeriodic()`; `0`
 *   means callers must pass an interval explicitly.
 * @param {number} [options.maxJobHistory]
 * @param {() => number} [options.now]
 * @param {(prefix?: string) => string} [options.idGenerator]
 * @param {(err: unknown) => void} [options.onError] Optional sink for failures
 *   that must not be swallowed (the job record keeps its own `error`).
 * @returns {object} The scheduler API.
 */
export function createDialogueSyncScheduler(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  /** @type {((runOpts: object) => any) | null} */
  const syncFn = typeof opts.syncFn === 'function' ? opts.syncFn : null;
  const defaultProviders = Object.freeze(
    normalizeProviders(
      Array.isArray(opts.defaultProviders) && opts.defaultProviders.length > 0
        ? opts.defaultProviders
        : DEFAULT_SYNC_PROVIDERS,
    ),
  );
  const pollIntervalMs = optionalCount(opts.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS) ?? DEFAULT_POLL_INTERVAL_MS;
  const maxJobHistory = Math.max(1, optionalCount(opts.maxJobHistory, DEFAULT_MAX_JOB_HISTORY) ?? DEFAULT_MAX_JOB_HISTORY);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const onError = typeof opts.onError === 'function' ? opts.onError : null;

  let idSeq = 0;
  const idGenerator =
    typeof opts.idGenerator === 'function'
      ? opts.idGenerator
      : (prefix = 'sync') => `${prefix}-${now()}-${(idSeq += 1)}`;

  // -- mutable state --------------------------------------------------------
  /** @type {any | null} */
  let activeJob = null;
  /** @type {any | null} */
  let pendingJob = null;
  /** @type {any | null} */
  let lastCompletedJob = null;
  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {Set<() => void>} */
  const idleWaiters = new Set();
  /** @type {ReturnType<typeof setInterval> | null} */
  let periodicTimer = null;
  let periodicIntervalMs = pollIntervalMs;
  let skippedBusyCount = 0;
  let roundCounter = 0;
  let lastError = null;
  let disposed = false;

  // -- helpers --------------------------------------------------------------

  /**
   * Resolve the effective provider list for a request.
   *
   * @param {unknown} providers
   * @returns {string[]}
   */
  function resolveProviders(providers) {
    const list = normalizeProviders(Array.isArray(providers) ? providers : []);
    return list.length > 0 ? list : [...defaultProviders];
  }

  /**
   * Build the normalized options handed to the injected `syncFn`.
   *
   * @param {any} job
   * @returns {any}
   */
  function buildRunOptions(job) {
    /** @type {Record<string, unknown>} */
    const runOpts = {
      providers: [...job.providers],
      trigger: job.trigger,
      jobId: job.jobId,
    };
    if (job.sinceMs !== null) runOpts.sinceMs = job.sinceMs;
    if (job.limit !== null) runOpts.limit = job.limit;
    if (job.concurrency !== null) runOpts.concurrency = job.concurrency;
    if (job.trusted === true) runOpts.trusted = true;
    return runOpts;
  }

  /** @param {any} job */
  function remember(job) {
    jobs.set(job.jobId, job);
    // Trim oldest terminal records only; never evict a live job.
    while (jobs.size > maxJobHistory) {
      let evicted = false;
      for (const [id, entry] of jobs) {
        if (SYNC_TERMINAL_STATUSES.includes(entry.status)) {
          jobs.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  function notifyIdle() {
    for (const resolve of idleWaiters) {
      try {
        resolve();
      } catch {
        /* waiter errors are not our business */
      }
    }
    idleWaiters.clear();
  }

  /** @returns {boolean} */
  function isBusy() {
    return Boolean(activeJob) || Boolean(pendingJob);
  }

  /** @returns {boolean} */
  function isIdle() {
    return !activeJob && !pendingJob;
  }

  /** Mark a job failed in place (used when the round cannot even start). */
  function failJobInPlace(job, error, code = SCHEDULER_ERROR_CODES.SYNC_THREW) {
    job.status = 'failed';
    job.finishedAt = now();
    job.error = error;
    job.errorCode = code;
    lastError = job.errorMessage ?? String(error?.message ?? error);
    lastCompletedJob = job;
    remember(job);
    if (onError) {
      try {
        onError(error);
      } catch {
        /* ignore sink failures */
      }
    }
  }

  /**
   * Execute one queued job. Always settles: never throws, always clears the
   * active slot and always arms the next merged round when one exists.
   *
   * @param {any} job
   * @returns {Promise<any>}
   */
  async function runJob(job) {
    job.status = 'running';
    job.startedAt = now();
    job.round = (roundCounter += 1);

    if (!syncFn) {
      job.errorMessage = 'No syncFn was injected; sync cannot run.';
      failJobInPlace(job, new Error(job.errorMessage), SCHEDULER_ERROR_CODES.NO_SYNC_FN);
      settle(job);
      return job;
    }

    let result;
    try {
      result = await syncFn(buildRunOptions(job));
    } catch (error) {
      job.finishedAt = now();
      job.status = 'failed';
      job.stats = normalizeStats(null);
      job.byProvider = {};
      job.errors = [];
      job.error = error ?? new Error('syncFn threw a falsy value');
      job.errorCode = SCHEDULER_ERROR_CODES.SYNC_THREW;
      job.errorMessage =
        error instanceof Error ? error.message : typeof error === 'string' ? error : 'syncFn threw';
      lastError = job.errorMessage;
      lastCompletedJob = job;
      remember(job);
      if (onError) {
        try {
          onError(error);
        } catch {
          /* ignore sink failures */
        }
      }
      settle(job);
      return job;
    }

    // A `syncFn` that resolves `{ ok: false }` is still a completed round (the
    // worker ran and reported), but it is surfaced as failed so callers do not
    // mistake it for a healthy pass.
    const ok = result === undefined || result === null ? true : result.ok !== false;
    const rawStats = result && typeof result === 'object' ? result.stats ?? result : null;
    const rawErrors = Array.isArray(result?.errors) ? result.errors : [];

    job.finishedAt = now();
    job.status = ok ? 'completed' : 'failed';
    job.stats = normalizeStats(rawStats);
    if (rawErrors.length > 0 && job.stats.errors === 0) job.stats.errors = rawErrors.length;
    job.byProvider = result?.byProvider && typeof result.byProvider === 'object' ? { ...result.byProvider } : {};
    job.errors = rawErrors.slice(0, 50);
    job.indexRevision =
      typeof result?.indexRevision === 'number' || typeof result?.indexRevision === 'string'
        ? result.indexRevision
        : null;
    job.ok = ok;
    job.error = ok ? null : result?.error ?? result?.errors?.[0] ?? new Error('sync reported ok:false');
    job.errorCode = ok ? null : result?.code ?? SCHEDULER_ERROR_CODES.SYNC_THREW;
    job.errorMessage = ok ? null : typeof job.error === 'string' ? job.error : job.error?.message ?? 'sync failed';
    if (!ok) lastError = job.errorMessage;
    if (result?.degraded === true) job.degraded = true;
    lastCompletedJob = job;
    remember(job);
    if (!ok && onError) {
      try {
        onError(job.error);
      } catch {
        /* ignore sink failures */
      }
    }
    settle(job);
    return job;
  }

  /**
   * Release the active slot and hand off to the merged round, if any.
   *
   * @param {any} job
   */
  function settle(job) {
    if (activeJob === job) activeJob = null;
    // Start the merged round on the next tick so the caller's promise chain
    // resumes first and a settled `syncFn` can never re-enter synchronously.
    if (pendingJob) {
      const next = pendingJob;
      pendingJob = null;
      activeJob = next;
      void runJob(next);
      return;
    }
    notifyIdle();
  }

  /**
   * Whether `request` is already fully covered by `job`.
   *
   * @param {any} job
   * @param {{ providers: string[], sinceMs: number | null, limit: number | null, concurrency: number | null }} request
   * @returns {boolean}
   */
  function covers(job, request) {
    if (!job) return false;
    for (const provider of request.providers) {
      if (!job.providers.includes(provider)) return false;
    }
    // A wider time window (smaller `sinceMs`) is new work the running job will
    // not have picked up; an equal-or-narrower window is covered.
    if (request.sinceMs !== null && (job.sinceMs === null || request.sinceMs < job.sinceMs)) return false;
    // A bigger limit is likewise not covered by the running round.
    if (request.limit !== null && (job.limit === null || request.limit > job.limit)) return false;
    return true;
  }

  /**
   * Widen the merged slot instead of creating a second one.
   *
   * @param {any} request
   * @returns {{ jobId: string, mergedProviders: string[], providers: string[], createdAt: number, coalesced: boolean }}
   */
  function mergeIntoPending(request) {
    if (!pendingJob) {
      const job = createJobRecord({
        providers: request.providers,
        sinceMs: request.sinceMs,
        limit: request.limit,
        concurrency: request.concurrency,
        trigger: request.trigger,
        status: 'queued',
        trusted: request.trusted,
      });
      pendingJob = job;
      return {
        jobId: job.jobId,
        mergedProviders: [...job.providers],
        providers: [...job.providers],
        createdAt: job.createdAt,
        coalesced: false,
      };
    }
    const before = pendingJob.providers;
    pendingJob.providers = normalizeProviders([...before, ...request.providers]);
    const mergedProviders = pendingJob.providers.filter((provider) => !before.includes(provider));
    if (request.sinceMs !== null && (pendingJob.sinceMs === null || request.sinceMs < pendingJob.sinceMs)) {
      pendingJob.sinceMs = request.sinceMs;
    }
    if (request.limit !== null && (pendingJob.limit === null || request.limit > pendingJob.limit)) {
      pendingJob.limit = request.limit;
    }
    if (request.concurrency !== null) pendingJob.concurrency = request.concurrency;
    if (request.trusted === true) pendingJob.trusted = true;
    pendingJob.mergeCount += 1;
    pendingJob.updatedAt = now();
    return {
      jobId: pendingJob.jobId,
      mergedProviders: mergedProviders.length > 0 ? mergedProviders : [...pendingJob.providers],
      providers: [...pendingJob.providers],
      createdAt: pendingJob.createdAt,
      coalesced: true,
    };
  }

  /**
   * Create (and register) one job record.
   *
   * @param {any} init
   * @returns {any}
   */
  function createJobRecord(init) {
    const createdAt = now();
    const job = {
      jobId: idGenerator('sync'),
      status: init.status ?? 'queued',
      trigger: init.trigger,
      providers: normalizeProviders(init.providers),
      sinceMs: init.sinceMs ?? null,
      limit: init.limit ?? null,
      concurrency: init.concurrency ?? null,
      trusted: init.trusted === true,
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
      round: 0,
      mergeCount: 0,
      coalesced: false,
      stats: normalizeStats(null),
      byProvider: {},
      errors: [],
      indexRevision: null,
      ok: null,
      degraded: false,
      error: null,
      errorCode: null,
      errorMessage: null,
    };
    remember(job);
    return job;
  }

  // -- public API -----------------------------------------------------------

  /**
   * Normalize a raw request (HTTP body / MCP args) into scheduler terms.
   *
   * External callers may NOT set `force`: the flag is dropped here, and only an
   * internal `trigger: 'poll' | 'manual'` call passing `{ trusted: true }` can
   * carry it through to `syncFn`.
   *
   * @param {any} request
   * @returns {any}
   */
  function normalizeRequest(request) {
    const raw = request && typeof request === 'object' ? request : {};
    const triggerRaw = normalizeProvider(raw.trigger);
    const trigger = SYNC_TRIGGER_KINDS.includes(triggerRaw) ? triggerRaw : 'api';
    // `trusted` is never read from the request body: it is derived from the
    // trigger, so `{ force: true }` from HTTP/MCP cannot widen a run.
    const trusted = raw.trusted === true && (trigger === 'poll' || trigger === 'manual');
    return {
      providers: resolveProviders(raw.providers),
      sinceMs: optionalCount(raw.sinceMs, null),
      limit: optionalCount(raw.limit, null),
      concurrency: optionalCount(raw.concurrency, null),
      trigger,
      trusted,
      forceRequested: raw.force === true,
    };
  }

  /**
   * Ask for a sync. Returns synchronously with an HTTP-202-shaped envelope.
   *
   * @param {object} [request]
   * @param {string[]} [request.providers]
   * @param {number} [request.sinceMs]
   * @param {number} [request.limit]
   * @param {number} [request.concurrency]
   * @param {'api'|'poll'|'manual'} [request.trigger]
   * @returns {any}
   */
  function triggerSync(request = {}) {
    const normalized = normalizeRequest(request);

    if (disposed) {
      return {
        ok: false,
        accepted: false,
        statusCode: 503,
        jobId: null,
        status: 'disposed',
        reused: false,
        merged: false,
        providers: normalized.providers,
        createdAt: now(),
        error: 'Scheduler has been disposed.',
        code: SCHEDULER_ERROR_CODES.DISPOSED,
        forceIgnored: normalized.forceRequested,
      };
    }

    // No run in flight -> start immediately and answer 202 right away.
    if (!activeJob && !pendingJob) {
      const job = createJobRecord({
        providers: normalized.providers,
        sinceMs: normalized.sinceMs,
        limit: normalized.limit,
        concurrency: normalized.concurrency,
        trigger: normalized.trigger,
        status: 'queued',
        trusted: normalized.trusted,
      });
      activeJob = job;
      void runJob(job);
      return {
        ok: true,
        accepted: true,
        statusCode: SYNC_ACCEPTED_STATUS_CODE,
        jobId: job.jobId,
        status: job.status === 'running' ? 'running' : job.status,
        reused: false,
        merged: false,
        providers: [...job.providers],
        createdAt: job.createdAt,
        trigger: job.trigger,
        forceIgnored: normalized.forceRequested,
      };
    }

    // A queued round exists but nothing is running yet (rare: between rounds).
    if (!activeJob && pendingJob) {
      const merged = mergeIntoPending(normalized);
      return {
        ok: true,
        accepted: true,
        statusCode: SYNC_ACCEPTED_STATUS_CODE,
        jobId: merged.jobId,
        status: 'queued',
        reused: false,
        merged: true,
        mergedProviders: merged.mergedProviders,
        coalesced: merged.coalesced,
        providers: merged.providers,
        createdAt: merged.createdAt,
        trigger: normalized.trigger,
        forceIgnored: normalized.forceRequested,
      };
    }

    // A run is in flight: reuse it when it already covers this request.
    if (covers(activeJob, normalized)) {
      return {
        ok: true,
        accepted: true,
        statusCode: SYNC_ACCEPTED_STATUS_CODE,
        jobId: activeJob.jobId,
        status: 'running',
        reused: true,
        merged: false,
        providers: [...activeJob.providers],
        requestedProviders: [...normalized.providers],
        createdAt: activeJob.createdAt,
        trigger: normalized.trigger,
        forceIgnored: normalized.forceRequested,
      };
    }

    // The request needs work the running round will not do -> one merged slot.
    const merged = mergeIntoPending(normalized);
    return {
      ok: true,
      accepted: true,
      statusCode: SYNC_ACCEPTED_STATUS_CODE,
      jobId: merged.jobId,
      status: 'queued',
      reused: false,
      merged: true,
      mergedProviders: merged.mergedProviders,
      coalesced: merged.coalesced,
      providers: merged.providers,
      activeJobId: activeJob.jobId,
      createdAt: merged.createdAt,
      trigger: normalized.trigger,
      forceIgnored: normalized.forceRequested,
    };
  }

  /**
   * Immutable detail view of one job record.
   *
   * @param {any} job
   * @returns {any}
   */
  function snapshotJob(job) {
    return {
      jobId: job.jobId,
      status: job.status,
      trigger: job.trigger,
      providers: [...job.providers],
      sinceMs: job.sinceMs,
      limit: job.limit,
      concurrency: job.concurrency,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      round: job.round,
      mergeCount: job.mergeCount,
      stats: { ...job.stats },
      byProvider: { ...job.byProvider },
      errors: [...job.errors],
      indexRevision: job.indexRevision,
      ok: job.ok,
      degraded: job.degraded === true,
      error: job.error,
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
    };
  }

  /**
   * Job detail, or `null` when unknown/evicted.
   *
   * @param {string} jobId
   * @returns {any | null}
   */
  function getJob(jobId) {
    const id = asText(jobId).trim();
    if (!id) return null;
    const job = jobs.get(id);
    if (!job) return null;
    return snapshotJob(job);
  }

  /**
   * Scheduler-wide status snapshot.
   *
   * @returns {any}
   */
  function getStatus() {
    const recentJobs = [];
    for (const job of jobs.values()) {
      recentJobs.push({
        jobId: job.jobId,
        status: job.status,
        trigger: job.trigger,
        providers: [...job.providers],
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        stats: { ...job.stats },
      });
    }
    return {
      running: Boolean(activeJob) && activeJob.status === 'running',
      activeJobId: activeJob ? activeJob.jobId : null,
      queuedJobId: pendingJob ? pendingJob.jobId : null,
      lastCompletedJob: lastCompletedJob ? snapshotJob(lastCompletedJob) : null,
      periodicActive: periodicTimer !== null,
      periodicIntervalMs: periodicTimer !== null ? periodicIntervalMs : pollIntervalMs,
      skippedBusyCount,
      lastError,
      disposed,
      jobCount: jobs.size,
      recentJobs,
    };
  }

  /**
   * Periodic sweep. Skips entirely (never queues) while any round is live.
   *
   * @returns {any} The trigger envelope, or `null` when the sweep was skipped.
   */
  function sweep() {
    if (disposed) return null;
    if (isBusy()) {
      skippedBusyCount += 1;
      return null;
    }
    return triggerSync({ trigger: 'poll', trusted: true });
  }

  /**
   * Start the background sweep timer.
   *
   * @param {number} [intervalMs] Falls back to the configured `pollIntervalMs`.
   * @returns {boolean} `true` when a timer is now armed.
   */
  function startPeriodic(intervalMs) {
    if (disposed) return false;
    const resolved = optionalCount(intervalMs, null);
    const every = resolved !== null && resolved > 0 ? resolved : pollIntervalMs;
    if (!every || every <= 0) return false;
    stopPeriodic();
    periodicIntervalMs = every;
    const timer = setInterval(() => {
      try {
        sweep();
      } catch {
        /* a sweep must never crash the timer */
      }
    }, every);
    timer.unref?.();
    periodicTimer = timer;
    return true;
  }

  /** Stop (and release) the sweep timer. @returns {boolean} */
  function stopPeriodic() {
    if (!periodicTimer) return false;
    clearInterval(periodicTimer);
    periodicTimer = null;
    return true;
  }

  /**
   * Resolve once nothing is running and nothing is queued.
   *
   * @param {number} [timeoutMs] `0`/omitted means wait indefinitely.
   * @returns {Promise<boolean>} `true` when idle, `false` on timeout/disposal.
   */
  function waitForIdle(timeoutMs = 0) {
    if (isIdle()) return Promise.resolve(true);
    const budget = optionalCount(timeoutMs, 0) ?? 0;
    return new Promise((resolve) => {
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const done = (idle) => {
        idleWaiters.delete(onIdle);
        if (timer) clearTimeout(timer);
        resolve(idle);
      };
      const onIdle = () => done(true);
      idleWaiters.add(onIdle);
      if (budget > 0) {
        timer = setTimeout(() => {
          idleWaiters.delete(onIdle);
          timer = null;
          resolve(false);
        }, budget);
        timer.unref?.();
      }
    });
  }

  /**
   * Stop timers, refuse new work, and let any in-flight round finish on its own.
   *
   * @returns {Promise<boolean>} `true` when the scheduler settled idle.
   */
  async function dispose() {
    disposed = true;
    stopPeriodic();
    // A queued round that never started is dropped: shutdown must not add work.
    if (pendingJob) {
      const dropped = pendingJob;
      pendingJob = null;
      dropped.status = 'failed';
      dropped.finishedAt = now();
      dropped.errorCode = SCHEDULER_ERROR_CODES.DISPOSED;
      dropped.errorMessage = 'Scheduler disposed before the queued round started.';
      dropped.error = new Error(dropped.errorMessage);
      lastError = dropped.errorMessage;
      remember(dropped);
    }
    if (!activeJob) {
      notifyIdle();
      return true;
    }
    // Wait for the live round; it settles through `settle()`.
    return waitForIdle(0);
  }

  return Object.freeze({
    // lifecycle
    triggerSync,
    // inspection
    getJob,
    getStatus,
    // periodic sweeps
    startPeriodic,
    stopPeriodic,
    sweep,
    // shutdown / tests
    waitForIdle,
    dispose,
    // introspection
    defaultProviders,
    pollIntervalMs,
    maxJobHistory,
    isIdle,
    isBusy,
  });
}

export default { createDialogueSyncScheduler };
