/**
 * capability-health.mjs — Wave P0-A2 capability health registry + BridgeHealth.
 *
 * Three rings (评审定稿):
 *   L0 minimal core        Transport / Auth / WorkspacePolicy / Health
 *   L1 independent units   ReadonlyIO / Session / Exec / Drivers
 *   L2 optional extensions DialogueLibrary / SQLite / Zstd / Ledger / Economy / ProgressUI
 *
 * Each capability keeps its own status, timeout budget, concurrency limit,
 * last error, consecutive failure counter and circuit-breaker deadline. The
 * `BridgeHealth` snapshot is deliberately lightweight and contains no
 * credentials or raw error payloads (clients/Hooks may cache it for 15s positive
 * / 45s negative).
 *
 * Zero external dependencies; Node.js >= 22 built-ins only.
 */

export const CAPABILITY_STATUSES = Object.freeze([
  'ready',
  'degraded',
  'unavailable',
  'circuit_open',
]);

export const CAPABILITY_TIERS = Object.freeze({
  L0: Object.freeze(['Transport', 'Auth', 'WorkspacePolicy', 'Health']),
  L1: Object.freeze(['ReadonlyIO', 'Session', 'Exec', 'Drivers']),
  L2: Object.freeze(['DialogueLibrary', 'SQLite', 'Zstd', 'Ledger', 'Economy', 'ProgressUI']),
});

/** Alias kept for callers that prefer "ring" terminology. */
export const CAPABILITY_RINGS = CAPABILITY_TIERS;

const DEFAULT_TIMEOUTS_MS = Object.freeze({
  Transport: 2000,
  Auth: 250,
  WorkspacePolicy: 500,
  Health: 250,
  ReadonlyIO: 2000,
  Session: 3000,
  Exec: 10000,
  Drivers: 5000,
  DialogueLibrary: 8000,
  SQLite: 5000,
  Zstd: 30000,
  Ledger: 5000,
  Economy: 1000,
  ProgressUI: 2000,
});

const DEFAULT_CONCURRENCY_LIMITS = Object.freeze({
  Transport: 32,
  Auth: 32,
  WorkspacePolicy: 32,
  Health: 8,
  ReadonlyIO: 4,
  Session: 4,
  Exec: 2,
  Drivers: 2,
  DialogueLibrary: 2,
  SQLite: 1,
  Zstd: 2,
  Ledger: 4,
  Economy: 8,
  ProgressUI: 2,
});

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

/** @param {unknown} error */
export function sanitizeCapabilityError(error) {
  if (error === null || error === undefined) return '';
  let message = '';
  if (typeof error === 'string') message = error;
  else if (typeof error === 'object' && typeof error.message === 'string') message = error.message;
  else message = asText(error);
  // Strip line breaks and cap length; registry-only, never returned in BridgeHealth.
  const oneLine = message.replace(/\s+/g, ' ').trim();
  return oneLine.length > 240 ? `${oneLine.slice(0, 237)}...` : oneLine;
}

function normalizeStatus(value, fallback = 'unavailable') {
  const text = asText(value).trim().toLowerCase();
  return CAPABILITY_STATUSES.includes(text) ? text : fallback;
}

function normalizeName(name) {
  const wanted = asText(name).trim().toLowerCase();
  if (wanted === '') return '';
  for (const [tier, names] of Object.entries(CAPABILITY_TIERS)) {
    for (const candidate of names) {
      if (candidate.toLowerCase() === wanted) return candidate;
    }
    if (tier.toLowerCase() === wanted) return tier;
  }
  return '';
}

function tierOf(name) {
  for (const [tier, names] of Object.entries(CAPABILITY_TIERS)) {
    if (names.includes(name)) return tier;
  }
  return '';
}

function positiveInt(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(1, Math.floor(numeric));
}

function positiveNumber(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return numeric;
}

function cloneEntry(entry) {
  return {
    name: entry.name,
    tier: entry.tier,
    status: entry.status,
    timeoutMs: entry.timeoutMs,
    concurrencyLimit: entry.concurrencyLimit,
    lastError: entry.lastError,
    consecutiveFailures: entry.consecutiveFailures,
    circuitOpenUntil: entry.circuitOpenUntil,
    updatedAt: entry.updatedAt,
  };
}

/**
 * Per-capability health state machine. Every capability is tracked independently
 * so one broken L2 extension cannot mark L0/L1 unhealthy.
 */
export class CapabilityHealthRegistry {
  /**
   * @param {{
   *   now?: () => number,
   *   circuitThreshold?: number,
   *   circuitCooldownMs?: number,
   *   initialStatus?: string,
   *   ttlPositiveMs?: number,
   *   ttlNegativeMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.circuitThreshold = positiveInt(opts.circuitThreshold, 3);
    this.circuitCooldownMs = positiveInt(opts.circuitCooldownMs, 15_000);
    this.ttlPositiveMs = positiveInt(opts.ttlPositiveMs, 15_000);
    this.ttlNegativeMs = positiveInt(opts.ttlNegativeMs, 45_000);
    const startedAt = Number(this.now()) || 0;
    const initial = normalizeStatus(opts.initialStatus, 'unavailable');

    /** @type {Map<string, object>} */
    this.capabilities = new Map();
    for (const [tier, names] of Object.entries(CAPABILITY_TIERS)) {
      for (const name of names) {
        this.capabilities.set(name, {
          name,
          tier,
          status: initial,
          timeoutMs: DEFAULT_TIMEOUTS_MS[name] || 2000,
          concurrencyLimit: DEFAULT_CONCURRENCY_LIMITS[name] || 1,
          lastError: '',
          consecutiveFailures: 0,
          circuitOpenUntil: 0,
          updatedAt: startedAt,
        });
      }
    }
  }

  #resolve(name) {
    const canonical = normalizeName(name);
    if (canonical === '') return null;
    return this.capabilities.get(canonical) || null;
  }

  #touch(entry, extra = {}) {
    const now = Number(this.now()) || 0;
    Object.assign(entry, extra, { updatedAt: now });
    return entry;
  }

  /** @param {string} name */
  get(name) {
    const entry = this.#resolve(name);
    return entry ? cloneEntry(entry) : null;
  }

  /** @returns {object[]} */
  list() {
    return Array.from(this.capabilities.values(), cloneEntry);
  }

  /** @param {object} patch @returns {object|null} */
  configure(name, patch = {}) {
    const entry = this.#resolve(name);
    if (!entry) return null;
    const next = {};
    if (patch.timeoutMs !== undefined) next.timeoutMs = positiveInt(patch.timeoutMs, entry.timeoutMs);
    if (patch.concurrencyLimit !== undefined) {
      next.concurrencyLimit = positiveInt(patch.concurrencyLimit, entry.concurrencyLimit);
    }
    this.#touch(entry, next);
    return cloneEntry(entry);
  }

  /**
   * Set an explicit status. Does not bump the failure counter; use
   * `recordFailure` for failure accounting.
   *
   * @param {string} name
   * @param {string} status
   * @param {{ error?: unknown, lastError?: string, now?: number, circuitOpenUntil?: number }} [details]
   */
  setStatus(name, status, details = {}) {
    const entry = this.#resolve(name);
    if (!entry) return null;
    const nextStatus = normalizeStatus(status, 'unavailable');
    const now = Number.isFinite(Number(details.now)) ? Number(details.now) : Number(this.now()) || 0;
    const patch = { status: nextStatus };
    if (nextStatus === 'ready') {
      patch.consecutiveFailures = 0;
      patch.lastError = '';
      patch.circuitOpenUntil = 0;
    } else {
      if (details.error !== undefined || details.lastError !== undefined) {
        patch.lastError = sanitizeCapabilityError(details.error ?? details.lastError);
      }
      if (nextStatus === 'circuit_open') {
        patch.circuitOpenUntil =
          Number.isFinite(Number(details.circuitOpenUntil)) && Number(details.circuitOpenUntil) > 0
            ? Number(details.circuitOpenUntil)
            : now + this.circuitCooldownMs;
      } else if (details.circuitOpenUntil !== undefined) {
        patch.circuitOpenUntil = Number(details.circuitOpenUntil) || 0;
      } else if (nextStatus === 'ready') {
        patch.circuitOpenUntil = 0;
      }
    }
    this.#touch(entry, patch);
    entry.updatedAt = now;
    return cloneEntry(entry);
  }

  markReady(name, details = {}) {
    return this.setStatus(name, 'ready', details);
  }

  markDegraded(name, errorOrDetails = {}) {
    const details =
      errorOrDetails && typeof errorOrDetails === 'object' && !(errorOrDetails instanceof Error)
        ? errorOrDetails
        : { error: errorOrDetails };
    const entry = this.#resolve(name);
    if (!entry) return null;
    const updated = this.setStatus(name, 'degraded', details);
    if (updated && details.countFailure !== false) {
      entry.consecutiveFailures = Math.max(0, entry.consecutiveFailures) + 1;
      entry.updatedAt = Date.now();
    }
    return cloneEntry(entry);
  }

  markUnavailable(name, errorOrDetails = {}) {
    const details =
      errorOrDetails && typeof errorOrDetails === 'object' && !(errorOrDetails instanceof Error)
        ? errorOrDetails
        : { error: errorOrDetails };
    return this.setStatus(name, 'unavailable', details);
  }

  markCircuitOpen(name, errorOrDetails = {}) {
    const details =
      errorOrDetails && typeof errorOrDetails === 'object' && !(errorOrDetails instanceof Error)
        ? errorOrDetails
        : { error: errorOrDetails };
    return this.setStatus(name, 'circuit_open', details);
  }

  /** Successful operation: reset failures and close the circuit. */
  recordSuccess(name, details = {}) {
    const entry = this.#resolve(name);
    if (!entry) return null;
    const now = Number.isFinite(Number(details.now)) ? Number(details.now) : Number(this.now()) || 0;
    this.#touch(entry, {
      status: 'ready',
      lastError: '',
      consecutiveFailures: 0,
      circuitOpenUntil: 0,
      updatedAt: now,
    });
    entry.updatedAt = now;
    return cloneEntry(entry);
  }

  /**
   * Record a failure. Opens the circuit after `circuitThreshold` consecutive
   * failures (or immediately when `circuitOpen: true`).
   *
   * @param {string} name
   * @param {unknown} error
   * @param {{ status?: string, circuitOpen?: boolean, now?: number }} [options]
   */
  recordFailure(name, error, options = {}) {
    const entry = this.#resolve(name);
    if (!entry) return null;
    const opts = options && typeof options === 'object' ? options : {};
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Number(this.now()) || 0;
    const failures = Math.max(0, Number(entry.consecutiveFailures) || 0) + 1;
    const openCircuit = opts.circuitOpen === true || failures >= this.circuitThreshold;
    const status = openCircuit
      ? 'circuit_open'
      : normalizeStatus(opts.status, 'degraded');
    this.#touch(entry, {
      status,
      lastError: sanitizeCapabilityError(error),
      consecutiveFailures: failures,
      circuitOpenUntil: openCircuit ? now + this.circuitCooldownMs : 0,
      updatedAt: now,
    });
    entry.updatedAt = now;
    return cloneEntry(entry);
  }

  /** True when a half-open attempt is permitted right now. */
  canAttempt(name, nowInput) {
    const entry = this.#resolve(name);
    if (!entry) return false;
    if (entry.status !== 'circuit_open') return true;
    const now = Number.isFinite(Number(nowInput)) ? Number(nowInput) : Number(this.now()) || 0;
    return now >= Number(entry.circuitOpenUntil || 0);
  }

  /** Close a circuit without pretending the capability succeeded. */
  resetCircuit(name) {
    const entry = this.#resolve(name);
    if (!entry) return null;
    this.#touch(entry, {
      status: entry.status === 'circuit_open' ? 'unavailable' : entry.status,
      consecutiveFailures: 0,
      circuitOpenUntil: 0,
    });
    return cloneEntry(entry);
  }

  /**
   * Lightweight credential-free capability view used in `BridgeHealth`.
   * Deliberately omits `lastError` so no upstream payload can leak.
   */
  healthSummary() {
    const out = {};
    for (const [tier, names] of Object.entries(CAPABILITY_TIERS)) {
      out[tier] = {};
      for (const name of names) {
        const entry = this.capabilities.get(name);
        if (!entry) continue;
        out[tier][name] = {
          status: entry.status,
          timeoutMs: entry.timeoutMs,
          concurrencyLimit: entry.concurrencyLimit,
          consecutiveFailures: entry.consecutiveFailures,
          circuitOpenUntil: entry.circuitOpenUntil,
          updatedAt: entry.updatedAt,
        };
      }
    }
    return out;
  }

  /** Full diagnostic snapshot (includes lastError; registry-local only). */
  snapshot() {
    const out = {};
    for (const [tier, names] of Object.entries(CAPABILITY_TIERS)) {
      out[tier] = {};
      for (const name of names) {
        const entry = this.capabilities.get(name);
        if (entry) out[tier][name] = cloneEntry(entry);
      }
    }
    return out;
  }

  /** Whether every L0 and L1 capability is ready (L2 failures do not count). */
  coreHealthy() {
    for (const tier of ['L0', 'L1']) {
      for (const name of CAPABILITY_TIERS[tier]) {
        const entry = this.capabilities.get(name);
        if (!entry || entry.status !== 'ready') return false;
      }
    }
    return true;
  }

  /** @param {object} [input] */
  bridgeHealth(input = {}) {
    return buildBridgeHealth({ ...input, registry: this });
  }
}

/** @param {object} [options] */
export function createCapabilityHealthRegistry(options = {}) {
  return new CapabilityHealthRegistry(options);
}

function normalizeCapabilitiesInput(raw, registry) {
  if (registry && typeof registry.healthSummary === 'function') return registry.healthSummary();
  if (!raw || typeof raw !== 'object') {
    return { L0: {}, L1: {}, L2: {} };
  }
  // Already nested by tier.
  if (raw.L0 || raw.L1 || raw.L2) {
    const out = {};
    for (const tier of Object.keys(CAPABILITY_TIERS)) {
      const bucket = raw[tier];
      out[tier] = {};
      if (!bucket || typeof bucket !== 'object') continue;
      for (const [key, value] of Object.entries(bucket)) {
        if (value && typeof value === 'object') {
          out[tier][key] = {
            status: normalizeStatus(value.status, 'unavailable'),
            timeoutMs: positiveInt(value.timeoutMs, DEFAULT_TIMEOUTS_MS[key] || 2000),
            concurrencyLimit: positiveInt(value.concurrencyLimit, DEFAULT_CONCURRENCY_LIMITS[key] || 1),
            consecutiveFailures: Math.max(0, Number(value.consecutiveFailures) || 0),
            circuitOpenUntil: Number(value.circuitOpenUntil) || 0,
            updatedAt: Number(value.updatedAt) || 0,
          };
        } else {
          out[tier][key] = {
            status: normalizeStatus(value, 'unavailable'),
            timeoutMs: DEFAULT_TIMEOUTS_MS[key] || 2000,
            concurrencyLimit: DEFAULT_CONCURRENCY_LIMITS[key] || 1,
            consecutiveFailures: 0,
            circuitOpenUntil: 0,
            updatedAt: 0,
          };
        }
      }
    }
    return out;
  }
  // Flat capability-name map.
  const out = {};
  for (const tier of Object.keys(CAPABILITY_TIERS)) out[tier] = {};
  for (const [key, value] of Object.entries(raw)) {
    const canonical = normalizeName(key);
    if (!canonical || !tierOf(canonical)) continue;
    const tier = tierOf(canonical);
    const status = normalizeStatus(typeof value === 'string' ? value : value?.status, 'unavailable');
    out[tier][canonical] = {
      status,
      timeoutMs: DEFAULT_TIMEOUTS_MS[canonical] || 2000,
      concurrencyLimit: DEFAULT_CONCURRENCY_LIMITS[canonical] || 1,
      consecutiveFailures: Math.max(0, Number(value?.consecutiveFailures) || 0),
      circuitOpenUntil: Number(value?.circuitOpenUntil) || 0,
      updatedAt: Number(value?.updatedAt) || 0,
    };
  }
  return out;
}

/**
 * Build the lightweight, credential-free `BridgeHealth` snapshot.
 *
 * Positive cache TTL 15s, negative cache TTL 45s (overridable).
 *
 * @param {{
 *   registry?: CapabilityHealthRegistry,
 *   capabilities?: object,
 *   reachable?: boolean,
 *   authenticated?: boolean,
 *   bootId?: string,
 *   readonlyAvailable?: boolean,
 *   execAvailable?: boolean,
 *   workspaceAuthorized?: boolean,
 *   supportedTools?: string[],
 *   policyVersion?: string,
 *   expiresAt?: number,
 *   now?: number,
 *   ttlMs?: number,
 * }} [input]
 */
export function buildBridgeHealth(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const registry = opts.registry && typeof opts.registry === 'object' ? opts.registry : null;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const reachable = opts.reachable === true;
  const ttlDefault = reachable
    ? positiveInt(registry?.ttlPositiveMs, 15_000)
    : positiveInt(registry?.ttlNegativeMs, 45_000);
  const ttlMs = Number.isFinite(Number(opts.ttlMs)) && Number(opts.ttlMs) > 0 ? Math.floor(Number(opts.ttlMs)) : ttlDefault;
  const tools = Array.isArray(opts.supportedTools)
    ? Array.from(
        new Set(
          opts.supportedTools
            .filter((item) => typeof item === 'string' && item.trim() !== '')
            .map((item) => item.trim()),
        ),
      )
    : [];
  return {
    reachable,
    authenticated: opts.authenticated === true,
    bootId: asText(opts.bootId).trim(),
    readonlyAvailable: opts.readonlyAvailable === true,
    execAvailable: opts.execAvailable === true,
    workspaceAuthorized: opts.workspaceAuthorized === true,
    supportedTools: tools,
    policyVersion: asText(opts.policyVersion).trim(),
    capabilities: normalizeCapabilitiesInput(opts.capabilities, registry),
    expiresAt: Number.isFinite(Number(opts.expiresAt)) ? Number(opts.expiresAt) : now + ttlMs,
  };
}

/** Backwards/alternate name. */
export const createBridgeHealthSnapshot = buildBridgeHealth;

const PROBE_TIMED_OUT = Symbol('capability-probe/timed-out');

/**
 * Run `fn` with a hard timeout. Never throws; returns a structured outcome:
 * `{ ok, timedOut, code?, value?, error?, elapsedMs }`.
 *
 * @template T
 * @param {() => T|Promise<T>} fn
 * @param {number} [timeoutMs]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, timedOut: boolean, code?: string, value?: T, error?: unknown, elapsedMs: number }>}
 */
export async function withTimeoutProbe(fn, timeoutMs = 500, options = {}) {
  const startedAt = Date.now();
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.max(1, Math.floor(Number(timeoutMs))) : 500;
  if (typeof fn !== 'function') {
    return {
      ok: false,
      timedOut: false,
      code: 'PROBE_NOT_FUNCTION',
      error: new TypeError('withTimeoutProbe requires a function'),
      elapsedMs: 0,
    };
  }
  const controller = new AbortController();
  let timer = null;
  let outerAbort = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        /* abort listeners must not break the outcome */
      }
      resolve(PROBE_TIMED_OUT);
    }, limit);
  });
  const externalSignal = options && options.signal;
  if (externalSignal && typeof externalSignal.addEventListener === 'function') {
    outerAbort = () => {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    };
    if (externalSignal.aborted) outerAbort();
    else externalSignal.addEventListener('abort', outerAbort, { once: true });
  }
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => fn(controller.signal)),
      timeout,
    ]);
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    if (value === PROBE_TIMED_OUT) {
      return {
        ok: false,
        timedOut: true,
        code: 'PROBE_TIMEOUT',
        error: new Error(`probe timed out after ${limit}ms`),
        elapsedMs,
      };
    }
    return { ok: true, timedOut: false, value, elapsedMs };
  } catch (error) {
    return {
      ok: false,
      timedOut: false,
      code: 'PROBE_FAILED',
      error,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && outerAbort && typeof externalSignal.removeEventListener === 'function') {
      try {
        externalSignal.removeEventListener('abort', outerAbort);
      } catch {
        /* ignore */
      }
    }
  }
}

export default {
  CAPABILITY_STATUSES,
  CAPABILITY_TIERS,
  CAPABILITY_RINGS,
  CapabilityHealthRegistry,
  createCapabilityHealthRegistry,
  buildBridgeHealth,
  createBridgeHealthSnapshot,
  sanitizeCapabilityError,
  withTimeoutProbe,
};
