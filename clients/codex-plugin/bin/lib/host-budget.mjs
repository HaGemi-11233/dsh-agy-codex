/**
 * Codex D-2 host-budget proof (zero external dependencies).
 *
 * The Codex host owns the real MCP tool timeout.  A declaration in a config
 * file (`tool_timeout_sec`, `declaredBudgetMs`) is only a claim: it is shown
 * to the user but MUST NEVER raise the client's real wait ceiling.
 *
 * Only a two-phase, end-to-end roundtrip challenge proves a budget:
 *   1. `beginBudgetCalibrationProbe` performs an explicit, side-effect-free
 *      wait for one of the fixed calibration tiers and, right before it
 *      returns, mints a one-time `probeId` + `challenge`.
 *   2. The host receives that MCP result and makes the next independent
 *      request carrying both values.  `confirmBudgetCalibrationReceipt`
 *      verifies the connection epoch, the host fingerprint, the one-time
 *      challenge, the elapsed wait and the receipt window, then atomically
 *      writes `<runtimeDir>/dsh-agy-codex/codex-host-budget.json`.
 *
 * Any re-initialize (connection epoch change), host fingerprint change,
 * expiry, or explicit `invalidateHostBudgetProof` call makes the proof
 * immediately unusable.  This module never touches `~/.codex/config.toml`
 * or the project `.mcp.json`; everything happens below the caller-provided
 * `runtimeDir`.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Schema version written into the proof file. */
export const HOST_BUDGET_SCHEMA_VERSION = 1;
/** Evidence kind: only a host roundtrip challenge counts. */
export const HOST_BUDGET_EVIDENCE_TYPE = 'roundtrip_probe';
/** Proof path relative to the caller-provided runtime dir. */
export const HOST_BUDGET_RELATIVE_PATH = 'dsh-agy-codex/codex-host-budget.json';
/** The only user-requestable calibration tiers. */
export const CALIBRATION_TIERS_SEC = Object.freeze([75, 180, 300, 600]);
/** Conservative host budget used when no proof exists. */
export const HOST_BUDGET_DEFAULT_MS = 60_000;
/** How much of the proven host budget is held back as the host deadline. */
export const HOST_BUDGET_DEADLINE_MARGIN_MS = 5_000;
/** HTTP transport margin subtracted from the business wait budget. */
export const HOST_BUDGET_TRANSPORT_MARGIN_MS = 15_000;
/** Absolute ceiling for a single D-2 business wait (540s). */
export const HOST_BUDGET_WAIT_CAP_MS = 540_000;
/** A challenge must be redeemed within this window after the probe waited. */
export const HOST_BUDGET_RECEIPT_WINDOW_MS = 5 * 60_000;
/** Default lifetime of a successful proof. */
export const HOST_BUDGET_PROOF_TTL_MS = 24 * 60 * 60_000;

const MAX_PENDING_PROBES = 32;
/** @type {Map<string, { probeId: string, challenge: string, startedAt: number, completedWaitAt: number, targetBudgetMs: number, declaredBudgetMs: number, connectionEpoch: string, hostFingerprint: string, runtimeDir: string, completedAt: number }>} */
const pendingProbes = new Map();

function toFiniteMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.floor(numeric) : null;
}

function resolveNow(now) {
  if (typeof now === 'function') {
    const value = toFiniteMs(now());
    if (value !== null) return value;
  } else if (now !== undefined && now !== null) {
    const value = toFiniteMs(now);
    if (value !== null) return value;
  }
  return Date.now();
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`HOST_BUDGET_INVALID: ${label} must be a non-empty string`);
  }
  return value.trim();
}

function requireRuntimeDir(runtimeDir) {
  const value = requireText(runtimeDir, 'runtimeDir');
  return path.resolve(value);
}

function abortError(code) {
  const error = new Error(`${code || 'HOST_BUDGET_ABORTED'}: calibration probe aborted`);
  error.name = 'AbortError';
  error.code = code || 'HOST_BUDGET_ABORTED';
  error.aborted = true;
  return error;
}

function proofFilePath(runtimeDir) {
  return path.join(requireRuntimeDir(runtimeDir), ...HOST_BUDGET_RELATIVE_PATH.split('/'));
}

/** Resolve the proof file for a runtime dir. */
export function hostBudgetProofPath(runtimeDir) {
  return proofFilePath(runtimeDir);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(temp, text, 'utf8');
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    // Windows can refuse to replace an existing file; the fallback keeps the
    // write lossless but is only a second-best path.
    try {
      fs.rmSync(file, { force: true });
      fs.renameSync(temp, file);
    } catch (fallbackError) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
      throw fallbackError || error;
    }
  }
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

function prunePendingProbes(nowMs) {
  for (const [probeId, entry] of pendingProbes) {
    if (
      nowMs - entry.completedWaitAt > HOST_BUDGET_RECEIPT_WINDOW_MS ||
      nowMs < entry.startedAt
    ) {
      pendingProbes.delete(probeId);
    }
  }
  while (pendingProbes.size > MAX_PENDING_PROBES) {
    const oldest = pendingProbes.keys().next().value;
    if (oldest === undefined) break;
    pendingProbes.delete(oldest);
  }
}

function defaultWait(ms, context) {
  const signal = context && context.signal ? context.signal : null;
  if (signal && signal.aborted === true) {
    return Promise.reject(abortError('CALIBRATION_ABORTED'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      settle(value);
    };
    const onAbort = () => finish(reject, abortError('CALIBRATION_ABORTED'));
    timer = setTimeout(() => finish(resolve), Math.max(0, ms));
    timer.unref?.();
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted === true) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function fail(code, error) {
  return { ok: false, code, error };
}

/**
 * Stage 1: perform the explicit, side-effect-free calibration wait and mint a
 * one-time challenge that can only be redeemed by a later, independent host
 * request.
 *
 * @param {{ tierSec: number, connectionEpoch: string, hostFingerprint: string,
 *           runtimeDir: string, now?: number|(() => number),
 *           declaredBudgetMs?: number, waitFn?: (ms: number, context: object) => Promise<unknown>,
 *           signal?: AbortSignal }} options
 */
export async function beginBudgetCalibrationProbe(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const tierSec = Number(opts.tierSec);
  if (!Number.isInteger(tierSec) || !CALIBRATION_TIERS_SEC.includes(tierSec)) {
    const error = new Error(
      `INVALID_CALIBRATION_TIER: tierSec must be one of ${CALIBRATION_TIERS_SEC.join(', ')}`,
    );
    error.code = 'INVALID_CALIBRATION_TIER';
    throw error;
  }
  const connectionEpoch = requireText(opts.connectionEpoch, 'connectionEpoch');
  const hostFingerprint = requireText(opts.hostFingerprint, 'hostFingerprint');
  const runtimeDir = requireRuntimeDir(opts.runtimeDir);
  const targetBudgetMs = tierSec * 1000;
  const declaredRaw = toFiniteMs(opts.declaredBudgetMs);
  const declaredBudgetMs =
    declaredRaw !== null && declaredRaw >= 0 ? declaredRaw : targetBudgetMs;
  const signal = opts.signal && typeof opts.signal === 'object' ? opts.signal : null;
  if (signal && signal.aborted === true) {
    throw abortError('CALIBRATION_ABORTED');
  }

  const startedAt = resolveNow(opts.now);
  const waitFn = typeof opts.waitFn === 'function' ? opts.waitFn : defaultWait;
  await waitFn(targetBudgetMs, {
    tierSec,
    targetBudgetMs,
    connectionEpoch,
    hostFingerprint,
    runtimeDir,
    signal,
    startedAt,
  });
  if (signal && signal.aborted === true) {
    throw abortError('CALIBRATION_ABORTED');
  }

  // Minted only now, right before the MCP result is returned: the host can
  // only see the challenge after the requested wait has actually elapsed.
  const completedWaitAt = resolveNow(opts.now);
  const probeId = `probe_${randomUUID()}`;
  const challenge = randomBytes(32).toString('hex');
  prunePendingProbes(completedWaitAt);
  pendingProbes.set(probeId, {
    probeId,
    challenge,
    startedAt,
    completedWaitAt,
    targetBudgetMs,
    declaredBudgetMs,
    connectionEpoch,
    hostFingerprint,
    runtimeDir,
  });
  while (pendingProbes.size > MAX_PENDING_PROBES) {
    const oldest = pendingProbes.keys().next().value;
    if (oldest === undefined) break;
    pendingProbes.delete(oldest);
  }

  return {
    ok: true,
    probeId,
    challenge,
    tierSec,
    startedAt,
    completedWaitAt,
    targetBudgetMs,
    declaredBudgetMs,
    connectionEpoch,
    hostFingerprint,
    receiptWindowMs: HOST_BUDGET_RECEIPT_WINDOW_MS,
    receiptExpiresAt: completedWaitAt + HOST_BUDGET_RECEIPT_WINDOW_MS,
  };
}

/**
 * Stage 2: verify the challenge returned by the host's next independent
 * request and atomically persist the proven budget.
 *
 * Expected failures return `{ok:false, code, error}`; they never throw and
 * never write a proof.
 *
 * @param {{ probeId: string, challenge: string, connectionEpoch: string,
 *           hostFingerprint: string, runtimeDir: string,
 *           now?: number|(() => number), ttlMs?: number }} options
 */
export function confirmBudgetCalibrationReceipt(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let runtimeDir;
  try {
    runtimeDir = requireRuntimeDir(opts.runtimeDir);
  } catch (error) {
    return fail('INVALID_RUNTIME_DIR', error.message);
  }
  const probeId = typeof opts.probeId === 'string' ? opts.probeId.trim() : '';
  const challenge = typeof opts.challenge === 'string' ? opts.challenge.trim() : '';
  if (probeId === '') return fail('PROBE_ID_REQUIRED', 'probeId is required');
  if (challenge === '') return fail('CHALLENGE_REQUIRED', 'challenge is required');

  const entry = pendingProbes.get(probeId);
  if (!entry) return fail('PROBE_NOT_FOUND', 'unknown or already consumed calibration probe');
  // A challenge is single-use: any redemption attempt consumes it.
  pendingProbes.delete(probeId);

  if (
    typeof opts.connectionEpoch !== 'string' ||
    entry.connectionEpoch !== opts.connectionEpoch
  ) {
    return fail('PROBE_EPOCH_MISMATCH', 'connection epoch does not match the probe');
  }
  if (
    typeof opts.hostFingerprint !== 'string' ||
    entry.hostFingerprint !== opts.hostFingerprint
  ) {
    return fail('PROBE_FINGERPRINT_MISMATCH', 'host fingerprint does not match the probe');
  }
  if (entry.runtimeDir !== runtimeDir) {
    return fail('PROBE_RUNTIME_MISMATCH', 'runtime dir does not match the probe');
  }
  if (!safeEqual(entry.challenge, challenge)) {
    return fail('CHALLENGE_MISMATCH', 'challenge does not match the probe');
  }

  const nowMs = resolveNow(opts.now);
  if (nowMs < entry.completedWaitAt) {
    return fail('PROBE_NOT_COMPLETE', 'probe wait has not completed yet');
  }
  if (nowMs - entry.startedAt < entry.targetBudgetMs) {
    return fail('PROBE_WAIT_INCOMPLETE', 'probe has not waited for the requested tier');
  }
  if (nowMs - entry.completedWaitAt > HOST_BUDGET_RECEIPT_WINDOW_MS) {
    return fail('RECEIPT_EXPIRED', 'challenge receipt arrived outside the allowed window');
  }

  const ttlRaw = toFiniteMs(opts.ttlMs);
  const ttlMs = ttlRaw !== null && ttlRaw > 0 ? ttlRaw : HOST_BUDGET_PROOF_TTL_MS;
  const proof = {
    schemaVersion: HOST_BUDGET_SCHEMA_VERSION,
    hostFingerprint: entry.hostFingerprint,
    connectionEpoch: entry.connectionEpoch,
    declaredBudgetMs: entry.declaredBudgetMs,
    provenHostBudgetMs: entry.targetBudgetMs,
    evidenceType: HOST_BUDGET_EVIDENCE_TYPE,
    verifiedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
  const file = proofFilePath(runtimeDir);
  try {
    writeJsonAtomic(file, proof);
  } catch (error) {
    return fail('PROOF_WRITE_FAILED', error && error.message ? error.message : String(error));
  }
  return { ok: true, proof, proofFile: file };
}

/**
 * Load the current proof. Missing, malformed, expired, or mismatched proofs
 * are treated as absent and removed when it is safe to do so.
 *
 * @param {{ runtimeDir: string, now?: number|(() => number),
 *           hostFingerprint?: string, connectionEpoch?: string }} options
 */
export function loadHostBudgetProof(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let file;
  let runtimeDir;
  try {
    runtimeDir = requireRuntimeDir(opts.runtimeDir);
    file = proofFilePath(runtimeDir);
  } catch {
    return null;
  }

  let proof;
  try {
    proof = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    removeQuietly(file);
    return null;
  }
  if (
    proof.schemaVersion !== HOST_BUDGET_SCHEMA_VERSION ||
    proof.evidenceType !== HOST_BUDGET_EVIDENCE_TYPE
  ) {
    removeQuietly(file);
    return null;
  }
  const proven = toFiniteMs(proof.provenHostBudgetMs);
  const expiresAt = toFiniteMs(proof.expiresAt);
  const verifiedAt = toFiniteMs(proof.verifiedAt);
  if (proven === null || proven <= 0 || expiresAt === null) {
    removeQuietly(file);
    return null;
  }
  if (expiresAt <= resolveNow(opts.now)) {
    removeQuietly(file);
    return null;
  }
  if (
    typeof opts.hostFingerprint === 'string' &&
    proof.hostFingerprint !== opts.hostFingerprint
  ) {
    removeQuietly(file);
    return null;
  }
  if (
    typeof opts.connectionEpoch === 'string' &&
    proof.connectionEpoch !== opts.connectionEpoch
  ) {
    removeQuietly(file);
    return null;
  }
  return {
    ...proof,
    declaredBudgetMs: toFiniteMs(proof.declaredBudgetMs) ?? 0,
    provenHostBudgetMs: proven,
    verifiedAt: verifiedAt ?? 0,
    expiresAt,
  };
}

/**
 * Immediately invalidate the proof (remove the file) and drop every pending
 * calibration probe.  Called on re-initialize, host anomaly, or an explicit
 * `dsh_pilots({action:'invalidate_host_budget'})`.
 *
 * @param {{ runtimeDir: string, now?: number|(() => number), reason?: string }} options
 */
export function invalidateHostBudgetProof(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const runtimeDir = requireRuntimeDir(opts.runtimeDir);
  const file = proofFilePath(runtimeDir);
  const existed = fs.existsSync(file);
  const removed = existed ? removeQuietly(file) : false;
  const clearedPendingProbes = pendingProbes.size;
  pendingProbes.clear();
  return {
    ok: !existed || removed,
    invalidated: removed,
    existed,
    proofFile: file,
    clearedPendingProbes,
    at: resolveNow(opts.now),
    reason: typeof opts.reason === 'string' ? opts.reason : '',
  };
}

/**
 * Pure wait-budget formula for a D-2 `dsh_wait`.  Only a *proven* host
 * budget can raise the ceiling; a missing proof falls back to 60s.
 *
 * @param {{ requestedWaitMs?: number, provenHostBudgetMs?: number,
 *           inheritedDeadline?: number, startedAt?: number, now?: number }} options
 */
export function computeCodexD2WaitBudget(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const requestedRaw = toFiniteMs(opts.requestedWaitMs);
  const requestedWaitMs = requestedRaw !== null && requestedRaw > 0 ? requestedRaw : 0;
  const provenRaw = toFiniteMs(opts.provenHostBudgetMs);
  const provenHostBudgetMs = provenRaw !== null && provenRaw > 0 ? provenRaw : 0;
  const hostBudgetMs = provenHostBudgetMs > 0 ? provenHostBudgetMs : HOST_BUDGET_DEFAULT_MS;
  const inheritedRaw = toFiniteMs(opts.inheritedDeadline);
  const inheritedDeadline = inheritedRaw === null ? Infinity : inheritedRaw;
  const startedAtRaw = toFiniteMs(opts.startedAt);
  const startedAt = startedAtRaw === null ? resolveNow(opts.now) : startedAtRaw;
  const nowRaw = toFiniteMs(opts.now);
  const now = nowRaw === null ? startedAt : nowRaw;
  const totalDeadline = Math.min(
    inheritedDeadline,
    startedAt + hostBudgetMs - HOST_BUDGET_DEADLINE_MARGIN_MS,
  );
  const effectiveWaitMs = Math.max(
    0,
    Math.min(
      requestedWaitMs,
      HOST_BUDGET_WAIT_CAP_MS,
      totalDeadline - now - HOST_BUDGET_TRANSPORT_MARGIN_MS,
    ),
  );
  return {
    requestedWaitMs,
    provenHostBudgetMs,
    hostBudgetMs,
    hostBudgetProven: provenHostBudgetMs > 0,
    inheritedDeadline,
    startedAt,
    now,
    totalDeadline,
    effectiveWaitMs: Math.floor(effectiveWaitMs),
  };
}
