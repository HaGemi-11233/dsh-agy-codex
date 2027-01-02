/**
 * Unified loopback bridge gateway.
 *
 * One HTTP core on 127.0.0.1, two isolated clients (agy / codex), three scopes of
 * secret per client (read < consult < exec) and zero-hop peer routes. Everything
 * that can escape the workspace is either scoped (`assertWorkspaceScopedPath` via
 * `ExecEngine`) or gated behind a one-shot `ExecTicketManager` ticket.
 *
 * Design invariants:
 *   1. Six independent 64-hex secrets, never shared across clients or scopes.
 *   2. `readSecret` can never reach a peer route, the chunk planner or exec.
 *   3. Peer routes force `read-only` + `approvalPolicy: never` and refuse to run
 *      when `hopDepth` is anything but zero. The server, not the caller, decides.
 *   4. Tier B (`requireServerTicket: true`) never lets a bare `execSecret` execute:
 *      a signed, boot-bound, single-use ticket is mandatory.
 *
 * Zero external dependencies; Node >= 22.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkPluginCodeFreshness } from './code-freshness.mjs';
import {
  ExecTicketManager,
  detectGitWorktree,
  isSensitiveCredentialPath,
  isUncPath,
} from './security-policy.mjs';
import { ExecEngine } from './exec-engine.mjs';
import { BridgeStore, MAX_WAIT_MS } from './bridge-store.mjs';
import { createSessionResolver } from './session-resolver.mjs';
import { createDialogueLibrary } from './dialogue-library.mjs';
import { createDialogueSyncScheduler } from './dialogue-sync-scheduler.mjs';
import { compactResponse, isVerboseResponse } from './sparse-response.mjs';
import { planChunks } from '../orchestration/chunk-planner.mjs';
import { DEFAULT_JOB_BUDGETS, JobRuntime, TERMINAL_JOB_STATUSES } from './job-runtime.mjs';
import { ACTIVE_TASK_STATUSES, computeEffectiveWaitBudget, normalizeWaitOutcome } from './wait-contract.mjs';
import { WaitReceiptStore, countAssistantTurns, resolveWaitId } from './wait-receipt.mjs';
import { ALLOW_ROOTS_ENV, isPathWithinRoot, parseAllowRoots } from './dialogue-workspace-policy.mjs';
import { readonlyReadBatch, readonlySearch } from './readonly-io.mjs';
import { loadReadonlyWorkspaceRoots } from './readonly-roots.mjs';
import {
  POLICY_CODES as WORKSPACE_POLICY_CODES,
  POLICY_SCOPES as WORKSPACE_POLICY_SCOPES,
  WorkspacePolicy,
  matchWorkspaceRoot,
  resolveCanonicalPath,
  resolveSessionIdReference,
} from './workspace-policy.mjs';
import {
  CapabilityHealthRegistry,
  buildBridgeHealth,
  withTimeoutProbe,
} from './capability-health.mjs';
import { detectZstdCapability } from './zstd-decoder.mjs';
import {
  CALLER_TICKET_HEADER,
  verifyCallerTicket,
} from './caller-ticket.mjs';
import {
  applyPresetSwitch,
  normalizeEndpointStates,
  patchSharedSettings,
  pinSettingValue,
  previewPresetSwitch,
  readSharedSettings,
  ignoresQuota,
  resolveSettingsPaths,
  historyPreviewLimit,
  resolveSettingsView,
  restoreSettingsInheritance,
} from './plugin-settings.mjs';
import { BridgeSessionManager, isSessionAuthorized } from './session-manager.mjs';
import { DshSessionManager } from './dsh-session-management.mjs';
import { HandoffDraftManager } from './handoff-draft.mjs';
import { buildPilotCapabilityView, createPilotCoordinator } from './pilot-coordinator.mjs';
import { createProductionModelAdapters, createDispatchModelCatalogCache, probeDispatchModelCatalog } from './model-catalog.mjs';

export const SERVICE_NAME = '@local/dsh-agy-codex';
export const DEFAULT_BRIDGE_PORT = 47821;
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_DISCOVERY_DIR_NAME = 'dsh-agy-codex-discovery';
export const HEALTH_FILE_ENV = 'DSH_BRIDGE_HEALTH_FILE';
export const HOST_SECRET_ENV = 'DSH_BRIDGE_HOST_SECRET';
export const EXEC_STATUS_PATH = '/v1/exec/status';

export const CLIENT_IDS = Object.freeze(['agy', 'codex']);
export const SCOPES = Object.freeze(['read', 'consult', 'exec']);

export const DISCOVERY_FILENAMES = Object.freeze({
  agy: 'dsh-agy-client.json',
  codex: 'dsh-codex-client.json',
});

/** Higher rank subsumes lower rank: exec ⊃ consult ⊃ read. */
const SCOPE_RANK = Object.freeze({ read: 0, consult: 1, exec: 2 });

/** `codex_steer` 的极简请求契约：只允许 jobId + text。 */
const STEER_ALLOWED_KEYS = Object.freeze(['jobId', 'text']);
/** 任何试图改写安全姿态/目标 turn 的覆盖字段都必须被明确拒绝。 */
const STEER_FORBIDDEN_OVERRIDE_KEYS = Object.freeze([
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
]);

const MAX_BODY_BYTES = 1024 * 1024;

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const LOOPBACK_HOSTNAMES = Object.freeze(
  new Set(['127.0.0.1', 'localhost', '::1', '[::1]']),
);

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/* ------------------------------------------------------------------ *
 * HTTP query/body coercion
 *
 * A `GET` only ever carries strings, so every dialogue route parses its own
 * inputs instead of trusting the transport. Each helper answers `undefined` for
 * "the caller said nothing", which is what keeps a bare `?providers=` from
 * being misread as an explicit empty filter.
 * ------------------------------------------------------------------ */

/** Trimmed non-empty text, or `undefined` when absent. @param {unknown} value */
function asOptionalText(value) {
  const text = asText(value).trim();
  return text === '' ? undefined : text;
}

/** A finite number from a JSON number or a query-string value. @param {unknown} value */
function asOptionalNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const text = asText(value).trim();
  if (text === '') return undefined;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric : undefined;
}

/** Strict boolean, so the string `"false"` never becomes truthy. @param {unknown} value */
function asOptionalBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = asText(value).trim().toLowerCase();
  if (text === '') return undefined;
  if (text === 'true' || text === '1' || text === 'yes') return true;
  if (text === 'false' || text === '0' || text === 'no') return false;
  return undefined;
}

/**
 * A list from a JSON array or a comma/whitespace separated query value.
 * An empty result is `undefined`: "no filter" must never collapse into
 * "filter everything out".
 *
 * @param {unknown} value
 * @returns {string[] | undefined}
 */
function asOptionalList(value) {
  const parts = Array.isArray(value) ? value : [value];
  const list = [];
  for (const part of parts) {
    for (const piece of asText(part).split(/[,\s]+/)) {
      const text = piece.trim();
      if (text !== '' && !list.includes(text)) list.push(text);
    }
  }
  return list.length > 0 ? list : undefined;
}

/** @param {string} text */
function sha256Digest(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest();
}

/**
 * Constant-time comparison over fixed-length digests, so token length and the
 * point of divergence never leak through timing.
 *
 * @param {Buffer} left
 * @param {Buffer} right
 * @returns {boolean}
 */
function safeEqualDigest(left, right) {
  if (!Buffer.isBuffer(left) || !Buffer.isBuffer(right) || left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

/** 64 lowercase hex characters of CSPRNG output. */
function randomHexSecret() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Draw a secret that no other client/scope already holds. Six draws must all be
 * distinct: a shared secret would silently collapse two tenants into one.
 *
 * @param {Set<string>} used
 * @returns {string}
 */
function drawUniqueSecret(used) {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = randomHexSecret();
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new Error('failed to draw a unique bridge secret');
}

/** @param {unknown} raw */
function normalizeHostname(raw) {
  const value = asText(raw).trim().toLowerCase();
  if (value === '::1') return value;
  return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.exec(value)?.[1] || '';
}

/** @param {string} hostname */
function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/**
 * Where the two 0600 discovery files land.
 *
 *   - `false`          -> discovery disabled (no files at all)
 *   - explicit string  -> that directory (resolved)
 *   - omitted / empty  -> `$DSH_BRIDGE_DSH_HOME` when set, else `~/.dsh`
 *
 * The default is the live host's own service directory, which is where a real
 * DSH installation looks for client descriptors; unit tests always pass an
 * explicit temp directory so nothing is ever written to the real home.
 *
 * @param {unknown} value
 * @returns {string} resolved directory, or `''` when discovery is disabled
 */
export function resolveDiscoveryDir(value) {
  if (value === false) return '';
  const raw = asText(value).trim();
  if (raw !== '') return path.resolve(raw);
  const fromEnv = asText(process.env.DSH_BRIDGE_DSH_HOME).trim();
  if (fromEnv !== '') return path.resolve(fromEnv);
  return path.join(os.homedir(), '.dsh');
}

/**
 * Write JSON atomically with owner-only permissions: no partially written
 * discovery file is ever readable by a peer, and the secrets never land 0644.
 *
 * @param {string} target
 * @param {object} data
 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user/privilege level
    return Boolean(error && error.code === 'EPERM');
  }
}

function inspectStaleLockFile(filePath, staleMs = 5000, liveForceStaleMs = 30_000) {
  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { stale: false, token: null, mtimeMs: 0, size: 0 };
  }
  const now = Date.now();
  const mtimeAge = now - stat.mtimeMs;
  const forceStaleMs = Math.max(staleMs, liveForceStaleMs);
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      return { stale: mtimeAge > staleMs, token: null, mtimeMs: stat.mtimeMs, size: stat.size, emptyOrCorrupt: true };
    }
    const meta = JSON.parse(raw);
    const ownerPid = meta && typeof meta === 'object' ? Number(meta.pid) : NaN;
    const ownerAt = meta && typeof meta === 'object' ? Number(meta.at) : NaN;
    const ownerToken = meta && typeof meta === 'object' && typeof meta.token === 'string' && meta.token ? meta.token : null;
    const age = Number.isFinite(ownerAt) ? now - ownerAt : mtimeAge;
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      if (isProcessAlive(ownerPid)) {
        // Hard upper bound prevents permanent deadlock if a live process failed to release its lock.
        return { stale: age > forceStaleMs, token: ownerToken, mtimeMs: stat.mtimeMs, size: stat.size, emptyOrCorrupt: !ownerToken };
      }
      return { stale: age > staleMs, token: ownerToken, mtimeMs: stat.mtimeMs, size: stat.size, emptyOrCorrupt: !ownerToken };
    }
    return { stale: mtimeAge > staleMs, token: ownerToken, mtimeMs: stat.mtimeMs, size: stat.size, emptyOrCorrupt: !ownerToken };
  } catch {
    // Truncated/corrupted JSON lock file can still be reclaimed once older than staleMs
    return { stale: mtimeAge > staleMs, token: null, mtimeMs: stat.mtimeMs, size: stat.size, emptyOrCorrupt: true };
  }
}

function unlinkLockFileChecked(filePath, expected, waitBuf = null) {
  const maxAttempts = 4;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (expected && typeof expected.token === 'string' && expected.token) {
        const meta = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!meta || typeof meta !== 'object' || meta.token !== expected.token) {
          return { removed: false };
        }
      } else if (expected && expected.emptyOrCorrupt === true) {
        const stat = fs.statSync(filePath);
        if (stat.mtimeMs !== expected.mtimeMs || stat.size !== expected.size) {
          return { removed: false };
        }
        const raw = fs.readFileSync(filePath, 'utf8').trim();
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token) {
              return { removed: false };
            }
          } catch {
            /* still corrupted, safe to unlink */
          }
        }
      } else {
        return { removed: false };
      }
      fs.unlinkSync(filePath);
      return { removed: true };
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { removed: true };
      }
      lastError = error;
      const code = error && typeof error === 'object' ? error.code : '';
      if (attempt < maxAttempts && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        if (waitBuf) {
          try {
            Atomics.wait(waitBuf, 0, 0, 5);
          } catch {
            /* fallback */
          }
        }
        continue;
      }
      return { removed: false, error: lastError };
    }
  }
  return { removed: false, error: lastError };
}

function cleanupFailedLockWrite(filePath, expectedToken, waitBuf = null) {
  const checked = unlinkLockFileChecked(filePath, { token: expectedToken }, waitBuf);
  if (checked.removed) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      fs.unlinkSync(filePath);
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.token === expectedToken) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Truncated JSON written by this failed attempt
      fs.unlinkSync(filePath);
    }
  } catch {
    /* already gone or inaccessible */
  }
}

/**
 * Execute `fn` under a cross-process lockfile in `lockDir` so concurrent bridge
 * startup writes and old-instance shutdown cleanups cannot race (TOCTOU).
 * Never executes `fn` if the lock cannot be acquired.
 */
function withDiscoveryOwnershipLock(lockDir, fn, timeoutMs = 1500) {
  if (!lockDir) return { acquired: true, value: fn() };
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, '.bridge-ownership.lock');
  const reclaimLockPath = `${lockPath}.reclaim`;
  const lockToken = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const waitBuf = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let acquired = false;
  let attempts = 0;
  while (attempts === 0 || Date.now() < deadline) {
    attempts += 1;
    let mainFd = null;
    let mainCreated = false;
    try {
      mainFd = fs.openSync(lockPath, 'wx', 0o600);
      mainCreated = true;
      fs.writeFileSync(mainFd, JSON.stringify({ pid: process.pid, at: Date.now(), token: lockToken }), 'utf8');
      const fdToClose = mainFd;
      mainFd = null;
      fs.closeSync(fdToClose);
      acquired = true;
      break;
    } catch (error) {
      if (mainFd !== null) {
        try { fs.closeSync(mainFd); } catch { /* ignore */ }
      }
      if (mainCreated) {
        cleanupFailedLockWrite(lockPath, lockToken, waitBuf);
        return { acquired: false, error };
      }
      if (!error || error.code !== 'EEXIST') {
        return { acquired: false, error };
      }
      if (Date.now() >= deadline) break;
      let reclaimFd = null;
      let reclaimCreated = false;
      const reclaimToken = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      try {
        reclaimFd = fs.openSync(reclaimLockPath, 'wx', 0o600);
        reclaimCreated = true;
        fs.writeFileSync(reclaimFd, JSON.stringify({ pid: process.pid, at: Date.now(), token: reclaimToken }), 'utf8');
        const rfd = reclaimFd;
        reclaimFd = null;
        fs.closeSync(rfd);
        const staleMain = inspectStaleLockFile(lockPath, 5000, 30_000);
        if (staleMain.stale) {
          unlinkLockFileChecked(lockPath, staleMain, waitBuf);
        }
      } catch (reclaimErr) {
        if (reclaimErr && reclaimErr.code === 'EEXIST') {
          const staleReclaim = inspectStaleLockFile(reclaimLockPath, 15_000, 30_000);
          if (staleReclaim.stale) {
            unlinkLockFileChecked(reclaimLockPath, staleReclaim, waitBuf);
          }
        }
      } finally {
        if (reclaimFd !== null) {
          try { fs.closeSync(reclaimFd); } catch { /* ignore */ }
        }
        if (reclaimCreated) {
          cleanupFailedLockWrite(reclaimLockPath, reclaimToken, waitBuf);
        }
      }
      if (Date.now() >= deadline) break;
      if (waitBuf) {
        try {
          Atomics.wait(waitBuf, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
        } catch {
          /* fallback */
        }
      }
    }
  }
  if (!acquired) {
    return { acquired: false, error: new Error('DISCOVERY_OWNERSHIP_LOCK_TIMEOUT') };
  }
  let releaseResult = { removed: true };
  try {
    const value = fn();
    releaseResult = unlinkLockFileChecked(lockPath, { token: lockToken }, waitBuf);
    return {
      acquired: true,
      value,
      ...(releaseResult.error ? { releaseError: releaseResult.error } : {}),
    };
  } catch (err) {
    unlinkLockFileChecked(lockPath, { token: lockToken }, waitBuf);
    throw err;
  }
}

function writeJsonAtomic(target, data) {
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const text = `${JSON.stringify(data, null, 2)}\n`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* chmod is best-effort on filesystems without POSIX modes */
    }
    const maxAttempts = process.platform === 'win32' ? 3 : 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmp, target);
        renamed = true;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const code = error && typeof error === 'object' ? error.code : '';
        if (attempt >= maxAttempts || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
          throw error;
        }
      }
    }
    if (lastError) throw lastError;
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      /* same */
    }
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* best-effort cleanup so failed renames never leak temp files */
      }
    }
  }
}

// Use the settings schema as the public allowlist. Project before deriving the
// view, so unknown pins, nested values and preset previews cannot bypass it.
let publicSettingKeys;
function publicSettingsDocument(raw) {
  publicSettingKeys ??= new Set(Object.keys(resolveSettingsView({}, {}, {}).definitions));
  const document = {};
  for (const name of ['schemaVersion', 'revision', 'presetVersion', 'updatedAt', 'preset']) {
    if (['string', 'number'].includes(typeof raw[name])) document[name] = raw[name];
  }
  const project = (source, prefix = '') => {
    const result = {};
    for (const [name, value] of Object.entries(source || {})) {
      const key = prefix + name;
      if (publicSettingKeys.has(key)) {
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) result[name] = value;
        else if (key === 'progressRules') {
          const visible = ['enabled', 'section', 'order', 'enforce', 'dynamicContext', 'dynamicSystemSection',
            'dynamicContextMaxTools', 'dynamicContextMaxChars', 'wrapSystemReminder'];
          result[name] = Object.fromEntries(visible.filter((key) =>
            ['string', 'boolean', 'number'].includes(typeof value[key])).map((key) => [key, value[key]]));
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value) &&
                 [...publicSettingKeys].some((field) => field.startsWith(key + '.'))) {
        result[name] = project(value, key + '.');
      }
    }
    return result;
  };
  Object.assign(document, project(raw));
  for (const name of ['overrides', 'presetOverrides']) {
    if (raw[name] && typeof raw[name] === 'object') document[name] = project(raw[name]);
  }
  if (Array.isArray(raw.pinnedKeys)) document.pinnedKeys = raw.pinnedKeys.filter((key) => publicSettingKeys.has(key));
  return document;
}

// Apply the boundary at serialization as well as on handled failures. Nested
// driver errors and filesystem exceptions must never expose launch details.
function publicResponseJson(status, payload) {
  const failure = status >= 400 || payload?.ok === false;
  const diagnostics = Boolean(payload?.settings || payload?.productScope || payload?.preview ||
    payload?.action === 'models' || payload?.degraded === true);
  const details = new WeakSet();
  return JSON.stringify(payload, function (key, value) {
    const error = failure || details.has(this) || ['error', 'errors', 'errorMessage', 'cause', 'lastError'].includes(key);
    if (error && value && typeof value === 'object') details.add(value);
    if (!error && !diagnostics) return value;
    if (error && ['sessionWorkspaceRoot', 'allowedWorkspaces', 'workspaceRoot', 'cwd', 'dir', 'resultPath'].includes(key)) {
      return undefined;
    }
    if (['runtimeDir', 'evidencePath', 'settingsPath', 'snapshotPath', 'legacyPath', 'stack', 'path'].includes(key)) {
      return undefined;
    }
    if (typeof value !== 'string') return value;
    if (/(?:wss?|file):\/\/|[a-z]:[\\/]|\\\\[^\\]+\\|(?:^|[\s'"(\x60=])\/(?!bridge\/|v1\/)[^\s/]+\/[^\s]*/i.test(value)) {
      return error ? 'Local resource unavailable' : '[redacted]';
    }
    return value;
  });
}

/** @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  // Never write to a socket that is already gone (client disconnect cleanup).
  if (!res || res.destroyed === true || res.writableEnded === true) return;
  const body = Buffer.from(`${publicResponseJson(status, payload)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<object>} parsed JSON object (never a raw array/primitive)
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { code: 'INVALID_JSON' }));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

/** @param {unknown} raw */
function extractBearerToken(raw) {
  const header = asText(raw).trim();
  if (header === '') return '';
  const match = /^bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : '';
}

/* ------------------------------------------------------------------ *
 * Server
 * ------------------------------------------------------------------ */

/**
 * Start the unified loopback bridge.
 *
 * @param {{
 *   host?: string, port?: number,
 *   pluginRoot?: string,
 *   discoveryDir?: string|false|null,
 *   requireServerTicket?: boolean,
 *   allowedWorkspaces?: string[],
 *   store?: object, ledger?: object, engine?: object,
 *   hostAdapter?: object, codexDriver?: object, agyDriver?: object,
 *   deltaLedger?: object,
 *   execTicketManager?: object,
 *   dialogueProviders?: string[], dialogueArchiveRoot?: string,
 *   dialogueProduct?: 'tri'|'dual', dialoguePollIntervalMs?: number,
 *   dialogueLibrary?: object, dialogueSyncScheduler?: object,
 *   agyBrainRoot?: string, codexSessionsRoot?: string, dshSessionsRoot?: string,
 * }} [options]
 * @returns {Promise<object>} server handle
 */
export async function startUnifiedBridgeServer(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  const bootId = crypto.randomUUID();
  const pluginRoot = asText(opts.pluginRoot).trim() !== '' ? path.resolve(opts.pluginRoot) : PLUGIN_ROOT;
  const freshness = checkPluginCodeFreshness({ pluginRoot });
  const buildId = asText(freshness.buildId);
  const stale = freshness.stale === true;

  const requireServerTicket = opts.requireServerTicket === true;
  const discoveryDir = resolveDiscoveryDir(opts.discoveryDir);

  // ---- single core: one store, one engine, at most one of each driver ----
  const store = opts.store && typeof opts.store === 'object' ? opts.store : new BridgeStore();
  const ledger = opts.ledger && typeof opts.ledger === 'object' ? opts.ledger : null;
  let isolatedAgyRoot;
  let isolatedCodexRoot;
  const hostAdapter = opts.hostAdapter && typeof opts.hostAdapter === 'object' ? opts.hostAdapter : null;
  const codexDriver = opts.codexDriver && typeof opts.codexDriver === 'object' ? opts.codexDriver : null;
  const agyDriver = opts.agyDriver && typeof opts.agyDriver === 'object' ? opts.agyDriver : null;
  const modelAdapters = createProductionModelAdapters({ agyDriver, codexDriver, agyBin: opts.agyBin, codexHome: opts.codexHome });
  const modelCache = createDispatchModelCatalogCache();
  const deltaLedger = opts.deltaLedger && typeof opts.deltaLedger === 'object' ? opts.deltaLedger : null;

  // ---- provider-agnostic Session ID resolver (V2 quote) ----
  // Trimmed by `dialogueProviders` so a dual-end deployment can drop the Codex
  // surface entirely; a broken resolver must never take the bridge down, so a
  // failure degrades to the legacy `store.quoteSession` path.
  let dialogueResolver = null;
  try {
    dialogueResolver = createSessionResolver({
      providers: Array.isArray(opts.dialogueProviders) ? opts.dialogueProviders : undefined,
      archiveRoot: opts.dialogueArchiveRoot,
      agyBrainRoot: opts.agyBrainRoot,
      codexSessionsRoot: opts.codexSessionsRoot,
      dshSessionsRoot: opts.dshSessionsRoot,
      bridgeStore: store,
    });
  } catch {
    dialogueResolver = null;
  }

  // ---- Wave 3: dialogue library + sync scheduler ----
  // Both are injectable (`options.dialogueLibrary` / `options.dialogueSyncScheduler`)
  // so a host or a test can drive them without a real archive; otherwise they are
  // built from the current store/env. Construction failure degrades the dialogue
  // routes to an explicit 503 instead of taking the whole bridge down — the same
  // rule `dialogueResolver` follows above.
  let dialogueLibrary = null;
  if (opts.dialogueLibrary && typeof opts.dialogueLibrary === 'object') {
    dialogueLibrary = opts.dialogueLibrary;
  } else {
    const archiveRoot = asText(opts.dialogueArchiveRoot).trim();
    const product = asText(opts.dialogueProduct).trim();
    try {
      dialogueLibrary = createDialogueLibrary({
        ...(Array.isArray(opts.dialogueProviders) ? { providers: opts.dialogueProviders } : {}),
        ...(product === '' ? {} : { product }),
        ...(archiveRoot === '' ? {} : { archiveRoot: path.resolve(archiveRoot) }),
      });
    } catch {
      dialogueLibrary = null;
    }
  }

  // A scheduler built here owns no timer until `startPeriodic()` is called, so an
  // idle bridge leaks nothing; `close()` still disposes it to be explicit.
  let dialogueSyncScheduler = null;
  if (opts.dialogueSyncScheduler && typeof opts.dialogueSyncScheduler === 'object') {
    dialogueSyncScheduler = opts.dialogueSyncScheduler;
  } else {
    const library = dialogueLibrary;
    const pollIntervalMs = Number(opts.dialoguePollIntervalMs);
    try {
      dialogueSyncScheduler = createDialogueSyncScheduler({
        syncFn: (runOptions) =>
          library && typeof library.sync === 'function'
            ? library.sync(runOptions)
            : { ok: false, code: 'LIBRARY_UNAVAILABLE', error: 'dialogue library is not available' },
        ...(Array.isArray(opts.dialogueProviders) ? { defaultProviders: opts.dialogueProviders } : {}),
        ...(Number.isFinite(pollIntervalMs) && pollIntervalMs >= 0 ? { pollIntervalMs } : {}),
      });
    } catch {
      dialogueSyncScheduler = null;
    }
  }

  const configuredWorkspaces = Array.isArray(opts.allowedWorkspaces)
    ? opts.allowedWorkspaces.map((root) => asText(root).trim()).filter(Boolean)
    : [];

  // ---- P0-E/P0-F: one shared async Job runtime per bridge ----
  // `options.jobRuntime` lets the host (and `dsh-tools.mjs`) share a single
  // lifecycle kernel; `options.jobsRoot` keeps tests isolated on a temp dir.
  const resolvedJobsRoot =
    asText(opts.jobsRoot).trim() !== '' ? path.resolve(asText(opts.jobsRoot).trim()) : '';
  const jobRuntime =
    opts.jobRuntime && typeof opts.jobRuntime === 'object' && typeof opts.jobRuntime.submitJob === 'function'
      ? opts.jobRuntime
      : new JobRuntime({
          ...(resolvedJobsRoot !== '' ? { jobsRoot: resolvedJobsRoot } : {}),
          bootId,
        });

  // F1: the exec engine and peer job paths MUST share this exact instance.
  // Two JobRuntime instances over one jobsRoot keep competing `_events.json`
  // copies in memory and lose interleaved terminal events.
  const engine =
    opts.engine && typeof opts.engine === 'object'
      ? opts.engine
      : new ExecEngine({
          allowedWorkspaces: configuredWorkspaces,
          ...(resolvedJobsRoot !== '' ? { jobsRoot: resolvedJobsRoot } : {}),
          jobRuntime,
        });
  if (engine && typeof engine === 'object') {
    const isExecEngine = engine instanceof ExecEngine;
    if (
      isExecEngine ||
      Object.prototype.hasOwnProperty.call(engine, 'jobRuntime') ||
      typeof engine._runtime === 'function'
    ) {
      engine.jobRuntime = jobRuntime;
    }
  }
  // The DSH host callback-delivery path must drain the same shared runtime.
  if (hostAdapter && typeof hostAdapter.attachJobRuntime === 'function') {
    try {
      hostAdapter.attachJobRuntime(jobRuntime);
    } catch {
      /* host adapter may be a test double without a writable runtime slot */
    }
  }

  // 重启对账：上一个 boot 留下的非终态 Job 收口为 orphaned。对账失败不能拖垮启动。
  let jobReconcile = null;
  try {
    jobReconcile = jobRuntime.reconcileOrphanedJobs({ bootId: jobRuntime.bootId || bootId });
  } catch (error) {
    jobReconcile = { ok: false, code: 'RECONCILE_FAILED', error: error && error.message ? String(error.message) : String(error) };
  }

  // ---- six independent secrets, three per client ----
  const usedSecrets = new Set();
  /** @type {Record<string, {clientId: string, readSecret: string, consultSecret: string, execSecret: string}>} */
  const clients = {};
  /** @type {{clientId: string, scope: string, digest: Buffer, secret: string}[]} */
  const secretIndex = [];

  for (const clientId of CLIENT_IDS) {
    const record = {
      clientId,
      readSecret: drawUniqueSecret(usedSecrets),
      consultSecret: drawUniqueSecret(usedSecrets),
      execSecret: drawUniqueSecret(usedSecrets),
    };
    clients[clientId] = record;
    secretIndex.push(
      { clientId, scope: 'read', secret: record.readSecret, digest: sha256Digest(record.readSecret) },
      { clientId, scope: 'consult', secret: record.consultSecret, digest: sha256Digest(record.consultSecret) },
      { clientId, scope: 'exec', secret: record.execSecret, digest: sha256Digest(record.execSecret) },
    );
  }

  // ---- exec tickets: boot-bound, HMAC-signed, single use ----
  const ticketManager =
    opts.execTicketManager instanceof ExecTicketManager
      ? opts.execTicketManager
      : new ExecTicketManager({ bootId, secret: crypto.randomBytes(32).toString('hex') });
  if (ticketManager.bootId !== bootId) {
    // An injected manager with a foreign bootId would make cross-boot replay
    // indistinguishable from a legitimate ticket, so refuse the combination.
    throw new TypeError('execTicketManager.bootId must equal the server bootId');
  }

  // ---- P0/P1: capability health, workspace policy, hook identity ----
  const capabilityHealth =
    opts.capabilityHealth instanceof CapabilityHealthRegistry
      ? opts.capabilityHealth
      : new CapabilityHealthRegistry(typeof opts.now === 'function' ? { now: opts.now } : {});
  const hookSecret =
    asText(opts.hookSecret).trim() !== '' ? asText(opts.hookSecret).trim() : randomHexSecret();
  /** F0-A one-shot caller-ticket registry: jti -> ticket expiry (ms). */
  const usedCallerTicketJtis = new Map();
  const registrationSecret = opts.workspaceRegistration ? drawUniqueSecret(usedSecrets) : '';
  const hostConfirmationSecret =
    asText(opts.hostConfirmationSecret).trim() || asText(process.env[HOST_SECRET_ENV]).trim() || '';

  // ---- B-0: is a trusted confirmation host UI actually connected? ----
  // `CONFIRM_IN_HOST_UI` is only actionable when a trusted channel exists:
  // either a host secret was provisioned for the confirmation route, or a DSH
  // host adapter exposes its session/confirmation capability. Never point a
  // caller at a DSH window that is not attached.
  function detectTrustedConfirmationChannel() {
    if (hostConfirmationSecret !== '') return 'host-secret';
    if (!hostAdapter) return 'none';
    try {
      if (typeof hostAdapter.hasHostSessionApi === 'function' && hostAdapter.hasHostSessionApi() === true) {
        return 'dsh-host-adapter';
      }
    } catch {
      /* a probe failure means "not confirmed", never "assume available" */
    }
    try {
      if (typeof hostAdapter.getService === 'function') {
        const controller = hostAdapter.getService('sessionController');
        if (controller && (typeof controller === 'object' || typeof controller === 'function')) {
          return 'dsh-host-adapter';
        }
      }
    } catch {
      /* see above */
    }
    const capabilities =
      hostAdapter.capabilities && typeof hostAdapter.capabilities === 'object' ? hostAdapter.capabilities : null;
    const flags = [
      hostAdapter.hasHostConfirmation,
      hostAdapter.confirmationCapable,
      hostAdapter.hasConfirmationUi,
      hostAdapter.confirmationChannel,
      capabilities ? capabilities.hostConfirmation : undefined,
      capabilities ? capabilities.confirmation : undefined,
    ];
    for (const flag of flags) {
      if (flag === true) return 'dsh-host-adapter';
      if (typeof flag === 'string' && flag.trim() !== '' && flag.trim().toLowerCase() !== 'none') {
        return flag.trim();
      }
    }
    for (const name of [
      'confirmWorkspaceChallenge',
      'confirmWorkspace',
      'confirmChallenge',
      'requestHostConfirmation',
      'requestConfirmation',
    ]) {
      if (typeof hostAdapter[name] === 'function') return 'dsh-host-adapter';
    }
    return 'none';
  }
  const trustedConfirmationChannel = detectTrustedConfirmationChannel();
  const hasTrustedConfirmationChannel = trustedConfirmationChannel !== 'none';

  const dialogueAllowRoots = parseAllowRoots(process.env[ALLOW_ROOTS_ENV]);
  const workspacePolicy =
    opts.workspacePolicy instanceof WorkspacePolicy
      ? opts.workspacePolicy
      : new WorkspacePolicy({
          bootId,
          execRoots: configuredWorkspaces.map((root) => ({ root, source: 'host' })),
          dialogueRoots: dialogueAllowRoots.map((root) => ({ root, source: 'dialogue-only' })),
        });
  if (workspacePolicy.bootId !== bootId) {
    throw new TypeError('workspacePolicy.bootId must equal the server bootId');
  }

  // BridgeStore historically had no dialogue-root surface. Keep the grant in
  // the store view too (without registering it as a workspace/exec root).
  const storeDialogueRoots = [];
  if (typeof store.listDialogueRoots !== 'function') {
    store.listDialogueRoots = () => storeDialogueRoots.slice();
  }
  function addDialogueWorkspaceRoot(root) {
    const value = asText(root).trim();
    if (value === '') return false;
    try {
      workspacePolicy.addDialogueRoot({ root: value, source: 'dialogue-only' });
    } catch {
      /* policy ignores malformed roots */
    }
    if (typeof store.registerDialogueRoot === 'function') {
      try {
        store.registerDialogueRoot(value, { source: 'dialogue-only' });
      } catch {
        /* store view is best-effort */
      }
    }
    if (!storeDialogueRoots.some((item) => sameWorkspaceKey(item, value))) {
      storeDialogueRoots.push(value);
    }
    return true;
  }

  function syncWorkspacePolicyRoots() {
    for (const root of configuredWorkspaces) workspacePolicy.addExecRoot({ root, source: 'host' });
    let stored = [];
    try {
      stored = typeof store.listWorkspaces === 'function' ? store.listWorkspaces() : [];
    } catch {
      stored = [];
    }
    for (const root of stored) {
      if (asText(root).trim() === '') continue;
      try {
        workspacePolicy.addExecRoot({ root, source: 'host' });
      } catch {
        /* ignore malformed store roots */
      }
    }
    for (const root of loadReadonlyWorkspaceRoots()) {
      if (asText(root).trim() === '') continue;
      try {
        workspacePolicy.addReadonlyRoot({ root, source: 'host' });
      } catch {
        /* ignore malformed readonly roots */
      }
    }
    for (const root of parseAllowRoots(process.env[ALLOW_ROOTS_ENV])) {
      try {
        workspacePolicy.addDialogueRoot({ root, source: 'dialogue-only' });
      } catch {
        /* ignore */
      }
    }
    for (const root of storeDialogueRoots) {
      try {
        workspacePolicy.addDialogueRoot({ root, source: 'dialogue-only' });
      } catch {
        /* ignore */
      }
    }
    if (typeof store.listDialogueRoots === 'function') {
      try {
        for (const root of store.listDialogueRoots()) {
          if (asText(root).trim() === '') continue;
          workspacePolicy.addDialogueRoot({ root, source: 'dialogue-only' });
        }
      } catch {
        /* ignore */
      }
    }
    if (typeof store.listReadonlyRoots === 'function') {
      try {
        for (const root of store.listReadonlyRoots()) {
          if (asText(root).trim() === '') continue;
          workspacePolicy.addReadonlyRoot({ root, source: 'host' });
        }
      } catch {
        /* ignore */
      }
    }
  }
  syncWorkspacePolicyRoots();

  // ---- Batch C: shared settings, bridge sessions and handoff drafts ----
  const settingsPathInput = asText(opts.settingsPath).trim();
  const explicitSettingsPath = settingsPathInput !== '' ? path.resolve(settingsPathInput) : '';
  const settingsOptions = explicitSettingsPath !== '' ? { settingsPath: explicitSettingsPath } : {};
  const settingsRoot = resolveSettingsPaths(process.env).directory;
  const customSettingsRoot =
    explicitSettingsPath !== '' || asText(opts.stateDir).trim() !== '';
  const stateDir =
    asText(opts.stateDir).trim() !== ''
      ? path.resolve(asText(opts.stateDir).trim())
      : path.join(explicitSettingsPath !== '' ? path.dirname(explicitSettingsPath) : settingsRoot, 'bridge-state');

  // Batch D: pilots capability view + verified evidence. The runtime root is
  // injectable so tests stay inside os.tmpdir(); it defaults to the bridge
  // state directory (pilot-policy appends the product scope itself).
  const pilotRuntimeDirInput = asText(opts.pilotRuntimeDir).trim();
  const pilotRuntimeDir =
    pilotRuntimeDirInput !== '' ? path.resolve(pilotRuntimeDirInput) : stateDir;
  const pilotCoordinator = createPilotCoordinator({
    runtimeDir: pilotRuntimeDir,
    productScope: 'dsh-agy-codex',
    env: process.env,
    ...(explicitSettingsPath !== '' ? { settingsPath: explicitSettingsPath } : {}),
  });

  const sessionManager =
    opts.sessionManager && typeof opts.sessionManager === 'object'
      ? opts.sessionManager
      : new BridgeSessionManager(
          customSettingsRoot ? { statePath: path.join(stateDir, 'bridge-session-manager.json') } : {},
        );
  const dshSessions = new DshSessionManager({
    defaultAuto: opts.autoArchiveBridgeSessions,
    stateDir: !customSettingsRoot && asText(opts.discoveryDir).trim() && discoveryDir
      ? path.join(discoveryDir, 'bridge-state') : stateDir,
    store,
    getService: name => hostAdapter?.getService?.(name),
    preference: id => sessionManager.getDisplayPreference?.(id),
    busy: id => {
      for (const job of jobRuntime?.jobs?.values?.() || []) {
        if (!job.settled && (job.callerSessionId || job.metadata?.sessionId) === id) return true;
      }
      return false;
    },
  });
  hostAdapter?.attachDshSessions?.(dshSessions);

  /**
   * Locate an optional host conversation service. Without one the handoff
   * manager never creates a conversation; drafts stay `draft_local_only`.
   */
  function resolveConversationBinding() {
    const candidates = [];
    if (opts.conversationService && typeof opts.conversationService === 'object') {
      candidates.push(opts.conversationService);
    }
    if (hostAdapter && typeof hostAdapter === 'object') {
      if (typeof hostAdapter.getService === 'function') {
        for (const name of ['conversationService', 'conversations', 'conversation']) {
          try {
            const service = hostAdapter.getService(name);
            if (service && typeof service === 'object') candidates.push(service);
          } catch {
            /* a missing service is a deployment fact */
          }
        }
      }
      for (const name of ['conversationService', 'conversations']) {
        if (hostAdapter[name] && typeof hostAdapter[name] === 'object') candidates.push(hostAdapter[name]);
      }
      if (typeof hostAdapter.createConversation === 'function') candidates.push(hostAdapter);
    }
    for (const service of candidates) {
      for (const name of [
        'createConversation',
        'newConversation',
        'createSession',
        'create',
        'startConversation',
      ]) {
        if (typeof service[name] === 'function') return { service, createMethod: name };
      }
    }
    return null;
  }
  const conversationBinding = resolveConversationBinding();

  function handoffWorkspaceResolver(root) {
    if (!conversationBinding) {
      return { ok: false, reason: 'CONVERSATION_SERVICE_UNAVAILABLE' };
    }
    try {
      const verdict = workspacePolicy.authorizePath({
        permission: 'read',
        targetPath: root,
        workspaceRoot: root,
      });
      if (verdict && verdict.ok === true) return { ok: true };
      return { ok: false, reason: asText(verdict && verdict.code) || 'WORKSPACE_NOT_AUTHORIZED' };
    } catch {
      return { ok: false, reason: 'WORKSPACE_POLICY_ERROR' };
    }
  }

  function buildConversationCallbacks(binding) {
    const { service, createMethod } = binding;
    const seedMethod = ['seedDraft', 'appendDraft', 'addDraft', 'seedConversationDraft'].find(
      (name) => typeof service[name] === 'function',
    );
    const sendMethod = ['sendFirstMessage', 'sendMessage', 'send'].find(
      (name) => typeof service[name] === 'function',
    );
    const unavailable = (message, code) => {
      const error = new Error(message);
      error.code = code;
      throw error;
    };
    return {
      createSession: async (payload) => {
        const roots = Array.isArray(payload.workspaceRoots) ? payload.workspaceRoots : [];
        return service[createMethod]({
          workspaceRoots: [...roots],
          workspaceRoot: roots[0] || '',
          cwd: roots[0] || '',
          title: `Handoff ${payload.handoffId}`,
          draft: payload.draft,
          brief: payload.draft,
          sourceSessionId: payload.sourceSessionId,
          idempotencyKey: payload.idempotencyKey,
        });
      },
      seedDraft: async (payload) => {
        if (!seedMethod) return unavailable('conversation service cannot seed a draft', 'CONVERSATION_SEED_UNAVAILABLE');
        return service[seedMethod]({
          ...payload,
          targetSessionId: payload.targetSessionId,
          draft: payload.draft,
        });
      },
      sendFirstMessage: async (payload) => {
        if (!sendMethod) return unavailable('conversation service cannot send a message', 'CONVERSATION_SEND_UNAVAILABLE');
        return service[sendMethod]({
          ...payload,
          targetSessionId: payload.targetSessionId,
          message: payload.draft,
        });
      },
    };
  }

  const handoffDraftManager =
    opts.handoffDraftManager && typeof opts.handoffDraftManager === 'object'
      ? opts.handoffDraftManager
      : new HandoffDraftManager({
          stateDir,
          resolver: handoffWorkspaceResolver,
          ...(conversationBinding ? buildConversationCallbacks(conversationBinding) : {}),
        });

  function workspacePolicyCaller(caller) {
    const source = caller && typeof caller === 'object' ? caller : {};
    return {
      bootId: asText(source.bootId).trim() || bootId,
      clientId: asText(source.clientId).trim() || 'agy',
      callerSessionId: asText(source.callerSessionId).trim(),
    };
  }

  /** 所有路径权限统一经 WorkspacePolicy；拒绝一律映射为 HTTP 403。 */
  function authorizeWorkspacePolicy(permission, input = {}) {
    syncWorkspacePolicyRoots();
    const verdict = workspacePolicy.authorizePath({
      permission,
      ...(input && typeof input === 'object' ? input : {}),
    });
    if (verdict && verdict.ok === true) return verdict;
    const code = asText(verdict && verdict.code) || WORKSPACE_POLICY_CODES.PERMISSION_DENIED;
    return {
      ...(verdict && typeof verdict === 'object' ? verdict : {}),
      ok: false,
      status: 403,
      httpStatus: 403,
      code,
      error: asText(verdict && (verdict.error || verdict.reason)) || code,
      recoverable:
        typeof verdict?.recoverable === 'boolean' ? verdict.recoverable : true,
    };
  }

  function callerFromRequest(ctx, body = null) {
    const source = body && typeof body === 'object' && !Array.isArray(body) ? body : ctx.body || {};
    const headers = ctx.headers || {};
    // A caller ticket verified by this bridge boot is the only authoritative
    // session identity. Without one, the historical self-reported fields are
    // still carried for backward compatibility, but they are never "verified".
    const verified = asText(ctx.verifiedCallerSessionId).trim();
    const raw =
      verified ||
      asText(source.callerSessionId).trim() ||
      asText(source.caller_session_id).trim() ||
      asText(source.conversationId).trim() ||
      asText(headers['x-bridge-caller-session']).trim() ||
      asText(headers['x-dsh-caller-session-id']).trim() ||
      asText(headers['x-dsh-conversation-id']).trim();
    return {
      bootId,
      clientId: ctx.clientId,
      callerSessionId: raw,
      ...(verified !== '' ? { callerSessionIdVerified: true } : {}),
    };
  }

  function callerTicketToolsForRoute(method, pathname) {
    const verb = asText(method).toUpperCase();
    if (verb === 'POST' && pathname === '/bridge/quote') return ['dsh_quote_session'];
    if (
      pathname === '/bridge/dialogue-library/list' ||
      pathname === '/bridge/dialogue-library/search' ||
      pathname === '/bridge/dialogue-library/status'
    ) {
      return ['dsh_dialogue_library'];
    }
    return undefined;
  }

  /**
   * Single-use jti registry with expiry cleanup. Check-and-set is synchronous,
   * so two concurrent requests cannot both consume the same ticket.
   */
  function consumeCallerTicketJti(jti, expiresAt) {
    const now = Date.now();
    for (const [seen, seenExpiry] of usedCallerTicketJtis) {
      if (!(Number(seenExpiry) > now)) usedCallerTicketJtis.delete(seen);
    }
    if (usedCallerTicketJtis.has(jti)) return false;
    usedCallerTicketJtis.set(jti, Number(expiresAt));
    return true;
  }

  /**
   * Verify the optional short-lived caller ticket. A present but invalid ticket
   * is a hard failure: silently downgrading to a self-reported identity would
   * erase the difference between "verified" and "claimed" precisely when an
   * attacker is probing the trust boundary. Only the two mapped read-only
   * routes may consume a ticket.
   */
  function verifyCallerTicketForRequest(ctx) {
    const raw = asText(ctx.headers[CALLER_TICKET_HEADER]).trim();
    if (raw === '') return { ok: true };
    const allowedTools = callerTicketToolsForRoute(ctx.method, ctx.pathname);
    if (!Array.isArray(allowedTools) || allowedTools.length === 0) {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: {
            ok: false,
            code: 'CALLER_TICKET_ROUTE_UNSUPPORTED',
            error: 'caller tickets are accepted only on mapped read-only routes',
            recoverable: false,
            httpStatus: 403,
          },
        },
      };
    }
    const verdict = verifyCallerTicket(raw, {
      hookSecret,
      bootId,
      clientId: ctx.clientId,
      allowedTools,
    });
    if (verdict.ok !== true) {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: {
            ok: false,
            code: 'CALLER_TICKET_INVALID',
            ticketCode: verdict.code,
            error: `caller ticket rejected: ${verdict.reason}`,
            recoverable: false,
            httpStatus: 403,
          },
        },
      };
    }
    if (!consumeCallerTicketJti(verdict.payload.jti, verdict.payload.expMs)) {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: {
            ok: false,
            code: 'CALLER_TICKET_REPLAYED',
            error: 'caller ticket has already been consumed',
            recoverable: false,
            httpStatus: 403,
          },
        },
      };
    }
    ctx.verifiedCallerSessionId = asText(verdict.payload.callerSessionId).trim();
    ctx.verifiedCallerTicket = verdict.payload;
    return { ok: true };
  }

  function requireCallerSession(ctx, body = null) {
    const caller = callerFromRequest(ctx, body);
    if (caller.callerSessionId === '') {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: {
            ok: false,
            code: 'CALLER_SESSION_REQUIRED',
            error: 'callerSessionId is required',
            recoverable: false,
            httpStatus: 403,
          },
        },
      };
    }
    return { ok: true, caller };
  }

  /**
   * F0-B is intentionally off by default: the historical main-control root
   * self-authorization must be explicitly enabled by the operator.
   */
  function agySelfWorkspaceAuthEnabled() {
    return asText(process.env.DSH_BRIDGE_AGY_SELF_WORKSPACE_AUTH).trim() === '1';
  }

  /**
   * F0-B opt-in AGY self-proof: the AGY main control may read dialogue (never
   * execute) inside the workspace recorded for its own verified session. This
   * is a request-local allowlist only; nothing is added to execRoots, policy
   * roots or persisted store roots.
   */
  async function verifiedAgyCallerWorkspaceRoots(ctx) {
    if (!ctx || ctx.clientId !== 'agy') return [];
    const sessionId = asText(ctx.verifiedCallerSessionId).trim();
    if (sessionId === '' || !dialogueResolver || typeof dialogueResolver.resolveSession !== 'function') {
      return [];
    }
    try {
      const descriptor = await dialogueResolver.resolveSession({ sessionId, provider: 'agy' });
      if (!descriptor || descriptor.ok !== true || descriptor.metadataComplete !== true) return [];
      if (asText(descriptor.provider).trim().toLowerCase() !== 'agy') return [];
      const roots = Array.isArray(descriptor.workspaceRoots)
        ? descriptor.workspaceRoots
        : [descriptor.workspaceRoot];
      const out = [];
      const seen = new Set();
      for (const root of roots) {
        const value = asText(root).trim();
        if (value === '') continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
      }
      return out;
    } catch {
      return [];
    }
  }

  function currentReadLeaseRoots(caller) {
    const roots = [];
    const seen = new Set();
    const push = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = sameWorkspaceKey(value, value) ? value : value;
      const norm = typeof store.normalizeWorkspaceKey === 'function'
        ? store.normalizeWorkspaceKey(value)
        : value.toLowerCase();
      if (seen.has(norm)) return;
      seen.add(norm);
      roots.push(value);
    };
    try {
      for (const entry of workspacePolicy._roots.exec) push(entry.root);
      for (const entry of workspacePolicy._roots.readonly) push(entry.root);
      for (const lease of workspacePolicy.leases.values()) {
        if (!lease || lease.bootId !== bootId || lease.policyVersion !== workspacePolicy.policyVersion) continue;
        if (lease.expiresAt <= Date.now()) continue;
        if (lease.clientId !== caller.clientId || lease.callerSessionId !== caller.callerSessionId) continue;
        if (lease.type !== 'read' && lease.type !== 'exec') continue;
        push(lease.workspaceRoot);
      }
    } catch {
      /* a malformed policy store degrades to no read roots */
    }
    return roots;
  }

  function currentCwdFrom(options) {
    const source = options && typeof options === 'object' ? options : {};
    return (
      asText(source.cwd).trim() ||
      asText(source.currentWorkspace).trim() ||
      asText(source.workspaceRoot).trim()
    );
  }

  function getBridgeHealth(options = {}) {
    const optsSource = options && typeof options === 'object' ? options : {};
    const cwd = currentCwdFrom(optsSource);
    let workspaceAuthorized = false;
    if (cwd !== '') {
      const verdict = authorizeWorkspacePolicy('read', {
        cwd,
        targetPath: cwd,
        caller: optsSource.caller || { bootId, clientId: 'agy', callerSessionId: 'health' },
      });
      workspaceAuthorized = verdict.ok === true;
    }
    return buildBridgeHealth({
      registry: capabilityHealth,
      reachable: true,
      authenticated: optsSource.authenticated === true,
      bootId,
      readonlyAvailable: true,
      execAvailable: typeof engine?.exec === 'function',
      workspaceAuthorized,
      supportedTools: [
        'bridge_status',
        'bridge_plan_chunks',
        'bridge_usage_report',
        'bridge_inbox_reply',
      ],
      policyVersion: workspacePolicy.policyVersion,
      now: Date.now(),
    });
  }

  function seedInitialCapability(name, status, details = {}) {
    const current = typeof capabilityHealth.get === 'function' ? capabilityHealth.get(name) : null;
    if (
      current &&
      (current.status !== 'unavailable' ||
        (Number(current.consecutiveFailures) || 0) > 0 ||
        (Number(current.circuitOpenUntil) || 0) > 0)
    ) {
      return;
    }
    if (status === 'ready') {
      capabilityHealth.markReady(name, details);
    } else if (status === 'degraded') {
      capabilityHealth.markDegraded(name, { ...details, countFailure: false });
    }
  }

  for (const name of ['Transport', 'Auth', 'WorkspacePolicy', 'Health', 'ReadonlyIO', 'Session', 'Exec']) {
    seedInitialCapability(name, 'ready');
  }
  if (codexDriver || agyDriver) {
    seedInitialCapability('Drivers', 'ready');
  } else {
    seedInitialCapability('Drivers', 'degraded', { error: 'no peer drivers attached' });
  }
  // Zero-I/O native check only at boot to avoid blocking startup on slow/unreachable PATH mounts.
  let nativeZstdAvailable = false;
  let nativeZstdReason = 'zstd decoder unavailable';
  try {
    const zstdCap = detectZstdCapability({ disableCli: true });
    if (zstdCap && zstdCap.available) {
      nativeZstdAvailable = true;
      seedInitialCapability('Zstd', 'ready');
    } else {
      nativeZstdReason = (zstdCap && zstdCap.reasonCode) || nativeZstdReason;
      seedInitialCapability('Zstd', 'degraded', { error: nativeZstdReason });
    }
  } catch (error) {
    nativeZstdReason = error instanceof Error ? error.message : String(error);
    seedInitialCapability('Zstd', 'degraded', { error: nativeZstdReason });
  }
  if (dialogueLibrary) {
    if (nativeZstdAvailable && typeof dialogueLibrary.getHealthSnapshot === 'function') {
      try {
        const dlHealth = dialogueLibrary.getHealthSnapshot();
        if (dlHealth && (dlHealth.degraded === true || dlHealth.status !== 'ready')) {
          seedInitialCapability('DialogueLibrary', 'degraded', {
            error: dlHealth.reasonCode || dlHealth.code || 'dialogue library degraded',
          });
        } else {
          seedInitialCapability('DialogueLibrary', 'ready');
        }
      } catch (error) {
        seedInitialCapability('DialogueLibrary', 'degraded', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (!nativeZstdAvailable) {
      seedInitialCapability('DialogueLibrary', 'degraded', { error: nativeZstdReason });
    } else {
      seedInitialCapability('DialogueLibrary', 'ready');
    }
  } else {
    seedInitialCapability('DialogueLibrary', 'degraded', { error: 'dialogue library unavailable' });
  }
  if (deltaLedger) {
    const sqlHealth =
      typeof deltaLedger.getHealthSnapshot === 'function' ? deltaLedger.getHealthSnapshot() : null;
    const isSqlDegraded = sqlHealth
      ? sqlHealth.degraded === true || sqlHealth.ready === false || sqlHealth.status !== 'ready'
      : Boolean(deltaLedger._degraded);
    if (isSqlDegraded) {
      seedInitialCapability('SQLite', 'degraded', {
        error:
          (sqlHealth && (sqlHealth.lastError || sqlHealth.code)) ||
          (deltaLedger._degraded && deltaLedger._degraded.message) ||
          'sqlite ledger degraded',
      });
    } else {
      seedInitialCapability('SQLite', 'ready');
    }
  } else {
    seedInitialCapability('SQLite', 'degraded', { error: 'sqlite ledger unavailable' });
  }
  if (ledger) {
    seedInitialCapability('Ledger', 'ready');
  } else {
    seedInitialCapability('Ledger', 'degraded', { error: 'ledger unavailable' });
  }
  seedInitialCapability('Economy', 'ready');
  seedInitialCapability('ProgressUI', 'ready');

  const healthFile =
    asText(opts.healthFile).trim() !== ''
      ? path.resolve(asText(opts.healthFile).trim())
      : asText(process.env[HEALTH_FILE_ENV]).trim() !== ''
        ? path.resolve(asText(process.env[HEALTH_FILE_ENV]).trim())
        : discoveryDir !== ''
          ? path.join(discoveryDir, 'bridge-health.json')
          : '';
  let healthFileWritten = false;
  let healthOwnershipLost = false;
  let healthRefreshTimer = null;
  let serverClosed = false;
  /** @type {Record<string, string>} */
  const discoveryFiles = {};
  function fileOwnedByThisBoot(file) {
    const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
    return existing?.bootId === bootId;
  }
  function writeHealthSnapshot(extra = {}, { initial = false } = {}) {
    if (serverClosed || healthOwnershipLost || healthFile === '') return null;
    if (discoveryDir && !CLIENT_IDS.every((id) => discoveryFiles[id])) return null;
    // Non-initial refreshes must only proceed if this instance has already established ownership.
    if (!initial && !healthFileWritten) return null;
    const snapshot = getBridgeHealth({ ...(extra && typeof extra === 'object' ? extra : {}) });
    try {
      const healthDir = path.dirname(healthFile);
      withDiscoveryOwnershipLock(healthDir, () => {
        if (serverClosed || healthOwnershipLost) return;
        // Another process may have replaced discovery between publication and
        // this lock, even on the first write. A read error skips just this cycle.
        if (!Object.values(discoveryFiles).every(fileOwnedByThisBoot) ||
            (!initial && !fileOwnedByThisBoot(healthFile))) {
          healthOwnershipLost = true;
          if (healthRefreshTimer) {
            clearInterval(healthRefreshTimer);
            healthRefreshTimer = null;
          }
          return;
        }
        writeJsonAtomic(healthFile, snapshot);
        healthFileWritten = true;
      });
    } catch {
      /* health snapshot failure must never take the bridge down */
    }
    return snapshot;
  }

  /** Resolve the caller's credential to an exact `{ clientId, scope }`. */
  function resolveCredential(token) {
    if (token === '') return null;
    const digest = sha256Digest(token);
    let matched = null;
    for (const entry of secretIndex) {
      if (safeEqualDigest(digest, entry.digest)) {
        matched = { clientId: entry.clientId, scope: entry.scope };
      }
    }
    return matched;
  }

  /** Rank-based scope gate: `exec ⊃ consult ⊃ read`. */
  function scopeSatisfies(granted, required) {
    const left = SCOPE_RANK[granted];
    const right = SCOPE_RANK[required];
    if (left === undefined || right === undefined) return false;
    return left >= right;
  }

  // ---- single-use quote grant tokens (cross-workspace confirmation) ----
  const QUOTE_GRANT_TTL_MS = 5 * 60 * 1000;
  const QUOTE_GRANT_MAX_ENTRIES = 64;
  const QUOTE_GRANT_HINT =
    'Pop up a confirmation dialog in the host where the user pasted the Session ID (AGY: ask_question; DSH: ask_user_question; Codex: user confirmation). Never pass grantToken without explicit user approval.';
  /** @type {Map<string, {sessionId: string, workspaceRoot: string, expiresAt: number}>} */
  const quoteGrantTokens = new Map();

  /** Prune expired grants before writing and keep the map bounded. */
  function issueQuoteGrantToken(sessionId, workspaceRoot) {
    const now = Date.now();
    for (const [token, entry] of quoteGrantTokens) {
      if (!entry || entry.expiresAt <= now) quoteGrantTokens.delete(token);
    }
    while (quoteGrantTokens.size >= QUOTE_GRANT_MAX_ENTRIES) {
      const oldest = quoteGrantTokens.keys().next().value;
      if (oldest === undefined) break;
      quoteGrantTokens.delete(oldest);
    }
    const token = crypto.randomBytes(16).toString('hex');
    quoteGrantTokens.set(token, { sessionId, workspaceRoot, expiresAt: now + QUOTE_GRANT_TTL_MS });
    return token;
  }

  function workspaceDedupKey(value) {
    const resolved = resolveCanonicalPath(value);
    const effective = resolved.ok ? resolved.canonicalPath : value;
    return process.platform === 'win32' ? effective.toLowerCase() : effective;
  }

  function currentWorkspaceRoots() {
    const roots = [];
    const seen = new Set();
    const push = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = workspaceDedupKey(value);
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(value);
    };
    for (const root of configuredWorkspaces) push(root);
    try {
      for (const root of store.listWorkspaces()) push(root);
    } catch {
      /* a disposed store simply contributes no roots */
    }
    try {
      for (const root of workspacePolicy.listExecRoots()) push(root);
    } catch {
      /* policy roots degrade to configured/store roots */
    }
    return roots;
  }

  /**
   * Roots authorized for `/bridge/readonly/*` only: the exec-boundary roots
   * plus persisted read-only grants. This list is NEVER fed back into
   * `currentWorkspaceRoots()` or any exec/write route.
   *
   * @returns {string[]}
   */
  function currentReadonlyWorkspaceRoots() {
    const roots = [];
    const seen = new Set();
    const push = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = workspaceDedupKey(value);
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(value);
    };
    for (const root of currentWorkspaceRoots()) push(root);
    let persisted = [];
    try {
      persisted = loadReadonlyWorkspaceRoots();
    } catch {
      persisted = [];
    }
    for (const root of persisted) push(root);
    try {
      for (const root of workspacePolicy.listReadonlyRoots()) push(root);
    } catch {
      /* ignore */
    }
    return roots;
  }

  /**
   * Shared workspace auto-accept helpers.
   *
   * A cold or not-yet-loaded bridge can be asked to run in a real local project
   * directory the host has not registered yet. Adoption is deliberately narrow:
   * an absolute, non-UNC, non-credential, existing directory that is neither a
   * drive/filesystem root, the home directory nor the temp directory, and that
   * either matches a configured allow root or carries a project root marker.
   * Everything else stays denied by ExecEngine.
   */
  const PROJECT_MARKER_NAMES = Object.freeze([
    '.git',
    'agents.md',
    'package.json',
    'pyproject.toml',
    'cargo.toml',
    'go.mod',
    'cmakelists.txt',
    'makefile',
    'readme.md',
    'setup.py',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
  ]);

  const ALLOWED_WORKSPACES_ENV = 'DSH_BRIDGE_ALLOWED_WORKSPACES';

  function sameFsPath(left, right) {
    const a = asText(left).trim();
    const b = asText(right).trim();
    if (a === '' || b === '') return false;
    let resolvedA;
    let resolvedB;
    try {
      resolvedA = path.resolve(a);
      resolvedB = path.resolve(b);
    } catch {
      return false;
    }
    return process.platform === 'win32'
      ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
      : resolvedA === resolvedB;
  }

  function sameWorkspaceKey(left, right) {
    if (typeof store.normalizeWorkspaceKey === 'function') {
      try {
        return store.normalizeWorkspaceKey(left) === store.normalizeWorkspaceKey(right);
      } catch {
        return false;
      }
    }
    return sameFsPath(left, right);
  }

  function configuredAllowRoots() {
    const roots = [];
    for (const root of configuredWorkspaces) roots.push(root);
    for (const root of parseAllowRoots(process.env[ALLOW_ROOTS_ENV])) roots.push(root);
    for (const root of parseAllowRoots(process.env[ALLOWED_WORKSPACES_ENV])) roots.push(root);
    return roots;
  }

  function matchesConfiguredAllowRoot(resolved) {
    if (resolved === '') return false;
    for (const root of configuredAllowRoots()) {
      try {
        if (isPathWithinRoot(resolved, root)) return true;
      } catch {
        /* ignore malformed configured roots */
      }
    }
    return false;
  }

  function hasProjectMarker(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    const names = new Set();
    for (const entry of entries) {
      const name = asText(entry && entry.name).toLowerCase();
      if (name === '') continue;
      names.add(name);
      if (name.endsWith('.sln')) return true;
    }
    for (const marker of PROJECT_MARKER_NAMES) {
      if (names.has(marker)) return true;
    }
    return false;
  }

  /**
   * Resolve `candidate` to a safe local directory we may auto-accept, or `''`.
   * Rejects relative/UNC/credential paths, filesystem roots, home and temp dir,
   * and anything that is not an existing directory.
   */
  function resolveLocalProjectCandidate(candidate) {
    const raw = asText(candidate).trim();
    if (raw === '' || !path.isAbsolute(raw)) return '';
    if (isUncPath(raw) || isSensitiveCredentialPath(raw)) return '';
    let resolved;
    try {
      resolved = path.resolve(raw);
    } catch {
      return '';
    }
    if (isUncPath(resolved) || isSensitiveCredentialPath(resolved)) return '';
    let root;
    try {
      root = path.parse(resolved).root;
    } catch {
      return '';
    }
    if (root === resolved) return '';
    if (sameFsPath(resolved, os.homedir()) || sameFsPath(resolved, os.tmpdir())) return '';
    try {
      if (!fs.statSync(resolved).isDirectory()) return '';
    } catch {
      return '';
    }
    return resolved;
  }

  function registerAdoptedWorkspace(root) {
    const value = asText(root).trim();
    if (value === '' || typeof store.registerWorkspace !== 'function') return '';
    try {
      const registered = store.registerWorkspace(value);
      const finalRoot = asText(registered).trim() || value;
      syncWorkspacePolicyRoots();
      return finalRoot;
    } catch {
      return '';
    }
  }

  // Only an authoritative registry hit can populate the shared exec roots.
  // Codex negotiates trust over a private channel, separate from tool arguments.
  function trustedRegistrationClient(ctx) {
    const provided = asText(ctx.headers['x-bridge-registration-secret']).trim();
    return ctx.clientId === 'codex' && !!registrationSecret && !!provided &&
      safeEqualDigest(sha256Digest(provided), sha256Digest(registrationSecret));
  }

  async function prepareWorkspaceRegistration(ctx) {
    if (!trustedRegistrationClient(ctx)) {
      return { status: 403, body: { ok: false, code: 'REGISTRATION_CHANNEL_REQUIRED' } };
    }
    const identity = requireCallerSession(ctx, ctx.body);
    if (!identity.ok) return identity.outcome;
    const cwd = asText(ctx.body.cwd).trim();
    const workspaceRoot = asText(ctx.body.workspaceRoot).trim();
    const file = asText(ctx.body.file).trim();
    const targetPath = file ? path.resolve(cwd || workspaceRoot || '.', file) : cwd || workspaceRoot;
    const result = await authorizeWorkspaceOnFirstUse({
      cwd: cwd || undefined, workspaceRoot: workspaceRoot || undefined, targetPath, caller: identity.caller,
    }, ctx, true);
    return { status: 200, body: { ok: true, offer: result.offer ?? null } };
  }

  async function authorizeWorkspaceOnFirstUse(input, ctx, preview = false) {
    const initial = authorizeWorkspacePolicy('exec', input);
    const requested = input.workspaceRoot || input.cwd;
    if (initial.ok || !requested || !path.isAbsolute(requested) ||
        ![WORKSPACE_POLICY_CODES.WORKSPACE_UNREGISTERED, WORKSPACE_POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
          WORKSPACE_POLICY_CODES.CROSS_DRIVE_DENIED].includes(initial.code) ||
        typeof hostAdapter?.ensureWorkspace !== 'function') return initial;

    const resolved = resolveCanonicalPath(requested);
    if (!resolved.ok) return initial;
    const root = resolved.canonicalPath;
    // Validate the proposed scope before showing any UI, even with no existing roots.
    const deniedRoots = workspacePolicy.listDeniedRoots();
    const within = (target) => matchWorkspaceRoot(target, [root], { deniedRoots, permission: 'exec' }).ok;
    if (![requested, input.cwd, input.targetPath].filter(Boolean).every(within)) return initial;
    const lookup = () => hostAdapter.ensureWorkspace(root, { autoRegister: false, awaitRegistry: true });
    try {
      let hit = await lookup();
      // Do not suggest registering an already ambiguous or unreadable DSH workspace.
      if (hit?.ok === false && ['WORKSPACE_AMBIGUOUS', 'WORKSPACE_LOOKUP_FAILED'].includes(hit.code)) {
        return { ok: false, code: hit.code, error: hit.error };
      }
      if (hit?.source !== 'host' && hit?.needsHostCreate === true && trustedRegistrationClient(ctx)) {
        const owner = JSON.stringify([ctx.clientId, input.caller.callerSessionId]);
        if (preview) return { offer: opts.workspaceRegistration.offer(root, owner) };
        const id = asText(ctx.headers['x-bridge-registration-id']).trim();
        if (!id || !(await opts.workspaceRegistration.accept(id, root, owner))) return initial;
        hit = await lookup();
        // Consent covered this exact directory, never an ancestor.
        if (workspaceDedupKey(hit?.workspaceRoot || '') !== workspaceDedupKey(root)) return initial;
      }
      if (preview || hit?.source !== 'host' || !asText(hit.workspaceRoot).trim() ||
          !matchWorkspaceRoot(root, [hit.workspaceRoot], { deniedRoots }).ok) return initial;
      if (!registerAdoptedWorkspace(hit.workspaceRoot)) return initial;
      return authorizeWorkspacePolicy('exec', input);
    } catch {
      return initial;
    }
  }

  /**
   * Roots the deployment registered: what the store holds plus the explicitly
   * allowed workspaces. This is the service side of the dialogue workspace
   * policy — an HTTP caller can narrow it with `callerRoots`, never widen it.
   *
   * @returns {string[]}
   */
  function registeredWorkspaceRoots() {
    return currentWorkspaceRoots();
  }

  // A cold bridge has no store entry for a project already known to DSH.
  // Recover only the requested directory, only for this dialogue request.
  // A read must never promote a workspace to an exec root or create a registry row.
  async function includeHostDialogueRoot(requested, roots) {
    const raw = asText(requested).trim();
    if (roots.some((root) => isPathWithinRoot(raw, root))) return true;
    if (typeof hostAdapter?.ensureWorkspace !== 'function') return false;
    try {
      const target = resolveLocalProjectCandidate(raw);
      if (!target) return false;
      const resolved = resolveCanonicalPath(target);
      if (!resolved.ok || !resolveLocalProjectCandidate(resolved.canonicalPath)) return false;
      const options = { permission: 'dialogue', deniedRoots: workspacePolicy.listDeniedRoots() };
      if (!matchWorkspaceRoot(target, [resolved.canonicalPath], options).ok) return false;
      const hit = await hostAdapter.ensureWorkspace(resolved.canonicalPath, {
        autoRegister: false, awaitRegistry: true,
      });
      if (hit?.ok !== true || hit.source !== 'host' || !resolveLocalProjectCandidate(hit.workspaceRoot) ||
          !matchWorkspaceRoot(target, [hit.workspaceRoot], options).ok) return false;
      // The policy compares lexical paths. Keep a verified Windows short
      // name in the same spelling as the request and indexed entries.
      const shortName = process.platform === 'win32' && /~\d+(?:[.\\/]|$)/.test(raw);
      roots.push(shortName ? raw : resolved.canonicalPath);
      return true;
    } catch {
      return false;
    }
  }

  const DIALOGUE_REGISTRATION_HINT =
    'For an unregistered project, register it in DSH or request user confirmation in Codex with dsh_create_session({ workspaceRoot, registerWorkspaceOnly: true }). This grants workspace trust without starting a session.';

  async function probeDriver(driver, provider) {
    if (!driver || typeof driver.probe !== 'function') {
      return { available: false, provider, reason: 'PEER_UNAVAILABLE' };
    }
    const timeoutMsRaw = Number(opts.driverProbeTimeoutMs);
    const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? Math.floor(timeoutMsRaw) : 1500;
    const probed = await withTimeoutProbe(() => driver.probe(), timeoutMs);
    if (!probed.ok) {
      return {
        available: false,
        provider,
        reason:
          probed.code === 'PROBE_TIMEOUT'
            ? 'PROBE_TIMEOUT'
            : `PROBE_FAILED: ${probed.error && probed.error.message ? probed.error.message : String(probed.error)}`,
      };
    }
    const result = probed.value;
    const normalized = result && typeof result === 'object' ? result : {};
    return {
      available: normalized.available === true,
      provider,
      binPath: asText(normalized.binPath),
      version: asText(normalized.version),
      ...(normalized.reason ? { reason: asText(normalized.reason) } : {}),
    };
  }

  // ---- route handlers ----------------------------------------------------
  // Every handler returns `{ status, body }`; the dispatcher owns transport.

  async function handleStatus(ctx) {
    try {
      writeHealthSnapshot({});
    } catch {
      /* health snapshot refresh is non-fatal */
    }
    const live = checkPluginCodeFreshness({ pluginRoot });
    const [agy, codex] = await Promise.all([
      probeDriver(agyDriver, 'agy'),
      probeDriver(codexDriver, 'codex'),
    ]);
    let deltaLedgerInfo = null;
    if (deltaLedger) {
      try {
        if (typeof deltaLedger.summarize === 'function') {
          const summary = deltaLedger.summarize({});
          deltaLedgerInfo = {
            available: true,
            totalRequests: summary && summary.totalRequests ? summary.totalRequests : 0,
            totalTurns: summary && summary.totalTurns ? summary.totalTurns : 0,
            cacheHitRate:
              summary && summary.totals && typeof summary.totals.cacheHitRate === 'number'
                ? summary.totals.cacheHitRate
                : 0,
          };
        } else {
          deltaLedgerInfo = { available: false };
        }
      } catch {
        deltaLedgerInfo = { available: false };
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        service: SERVICE_NAME,
        bootId,
        buildId: asText(live.buildId) || buildId,
        stale: live.stale === true,
        freshness: live,
        requireServerTicket,
        clientId: ctx.clientId,
        drivers: { agy, codex },
        workspaces: safeCall(() => store.listWorkspaces(), []),
        counts: safeCall(() => store.getCounts(), {}),
        pilots: pilotCoordinator.resolvePilots(),
        pilotCapability: pilotCoordinator.buildDiscoveryPilots(),
        ...(deltaLedgerInfo ? { deltaLedger: deltaLedgerInfo } : {}),
      },
    };
  }

  /** Ledger report routes read their filter/payload from the query (GET) or body (POST). */
  function ledgerRequestSource(ctx) {
    const source = ctx && ctx.method === 'GET' ? ctx.query : ctx.body;
    return source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  }

  const LEDGER_DELTA_FILTER_KEYS = Object.freeze([
    'provider',
    'sessionId',
    'threadId',
    'turnId',
    'taskId',
    'workspaceRoot',
    'mode',
    'cohort',
    'experimentTag',
    'sourceLayer',
    'sinceMs',
    'untilMs',
  ]);

  function buildLedgerDeltaFilter(source) {
    const filter = {};
    for (const key of LEDGER_DELTA_FILTER_KEYS) {
      const value = source[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      filter[key] = typeof value === 'string' ? value.trim() : value;
    }
    const rawLimit = source.limit;
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== '') {
      const numeric = Number(rawLimit);
      if (Number.isFinite(numeric) && numeric > 0) {
        limit = Math.min(500, Math.trunc(numeric));
      }
    }
    filter.limit = limit;
    return filter;
  }

  async function handleLedgerDeltas(ctx) {
    if (!deltaLedger || typeof deltaLedger.queryDeltas !== 'function') {
      return { status: 200, body: { ok: true, available: false, deltas: [] } };
    }
    const filter = buildLedgerDeltaFilter(ledgerRequestSource(ctx));
    const deltas = deltaLedger.queryDeltas(filter);
    const summary =
      typeof deltaLedger.summarize === 'function' ? deltaLedger.summarize(filter) : null;
    return {
      status: 200,
      body: {
        ok: true,
        available: true,
        count: Array.isArray(deltas) ? deltas.length : 0,
        summary,
        deltas: Array.isArray(deltas) ? deltas : [],
      },
    };
  }

  const LEDGER_AB_KEYS = Object.freeze([
    'experimentTag',
    'provider',
    'mode',
    'sinceMs',
    'splitAtMs',
    'readGuardMetricsPath',
  ]);

  function buildLedgerAbOptions(source) {
    const options = {};
    for (const key of LEDGER_AB_KEYS) {
      const value = source[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      options[key] = typeof value === 'string' ? value.trim() : value;
    }
    return options;
  }

  async function handleLedgerAB(ctx) {
    if (!deltaLedger || typeof deltaLedger.compareAB !== 'function') {
      return { status: 200, body: { ok: true, available: false, comparison: null } };
    }
    const options = buildLedgerAbOptions(ledgerRequestSource(ctx));
    const comparison = deltaLedger.compareAB(options);
    return { status: 200, body: { ok: true, available: true, comparison } };
  }

  /** Default the tenant to the authenticated client so sessions never bleed. */
  function withCallerClient(payload, clientId) {
    const source = payload && typeof payload === 'object' ? { ...payload } : {};
    if (asText(source.clientId).trim() === '' && clientId !== '') source.clientId = clientId;
    return source;
  }

  /** 单条 `user` 消息回显上限：AGY 自己发出去的长 prompt 不该原样灌回上下文。 */
  const CONTEXT_USER_TEXT_LIMIT = 120;
  const CONTEXT_TRUNCATED_SUFFIX = '…[truncated]';

  /**
   * 收窄 `compact` + `sessionId` 的 `/bridge/context` 回包。
   *
   * `sessionId` 已经足以定位会话，再带一份内容相同的 `sessions` 数组、全量
   * `counts` 统计块和三个空的待办数组，只是把 AGY 的上下文预算浪费在冗余字段上；
   * 而 `role === 'user'` 的消息本身是 AGY 自己写出去的长 prompt，原样回显属于
   * 自问自答式噪声，超过 120 字截断（`assistant` 正文保持完整）。
   *
   * `compact` 的语义与 `BridgeStore.getContext` 一致：缺省即视为紧凑，只有显式
   * `compact: false` 才返回全量结构。
   *
   * P1-2 additions:
   *   - `unchanged: true` from the store's cursor dedupe is already a minimal packet;
   *     it is returned verbatim so the `unchanged` / `hint` contract survives.
   *   - an explicit positive `maxMessageChars` caps each oversized `assistant` body
   *     (head + `truncated: true` + `originalChars`). Without it assistant text stays
   *     byte-for-byte intact, so existing machine JSON and callers are untouched.
   *
   * @param {any} result `store.getContext(payload)` 的结果
   * @param {Record<string, unknown>} payload 已注入调用方租户的请求体/查询
   */
  function slimCompactContext(result, payload) {
    // The dedupe packet is the smallest possible answer; never re-shape it.
    if (result && result.unchanged === true) return result;
    const opts = payload && typeof payload === 'object' ? payload : {};
    const compact = opts.compact !== false;
    const maxMessageChars =
      Number.isInteger(opts.maxMessageChars) && opts.maxMessageChars > 0 ? opts.maxMessageChars : 0;
    const sessionId = asText(result && result.sessionId).trim();
    if (!result || result.ok !== true || !compact || sessionId === '') return result;

    const slim = { ...result };
    delete slim.sessions;
    delete slim.counts;
    // Keep one copy of potentially long workspace paths.
    if (slim.session) {
      slim.session = { ...slim.session };
      for (const key of ['workspaceKey', 'workspaceRoot', 'threadOrConvId']) {
        if (slim.session[key] === slim[key]) delete slim.session[key];
      }
    }
    for (const key of ['pendingAsks', 'pendingApprovals', 'inbox']) {
      if (Array.isArray(slim[key]) && slim[key].length === 0) delete slim[key];
    }
    if (Array.isArray(slim.messages)) {
      slim.messages = slim.messages.map((message) => {
        if (!message || typeof message !== 'object') return message;
        const text = typeof message.text === 'string' ? message.text : '';
        if (message.role === 'user') {
          if (text.length <= CONTEXT_USER_TEXT_LIMIT) return message;
          return {
            ...message,
            text: `${text.slice(0, CONTEXT_USER_TEXT_LIMIT)}${CONTEXT_TRUNCATED_SUFFIX}`,
            truncated: true,
          };
        }
        // Opt-in assistant cap only: no `maxMessageChars` keeps the full reply.
        if (message.role === 'assistant' && maxMessageChars > 0 && text.length > maxMessageChars) {
          return {
            ...message,
            text: `${text.slice(0, maxMessageChars)}${CONTEXT_TRUNCATED_SUFFIX}`,
            truncated: true,
            originalChars: text.length,
          };
        }
        return message;
      });
    }
    return slim;
  }

  function handleContext(ctx) {
    const payload = withCallerClient(ctx.method === 'GET' ? ctx.query : ctx.body, ctx.clientId);
    // A client's implicit cap is replaceable. Explicit limits, full reads and paging always win.
    if (payload.sessionId && payload.full !== true && payload.compact !== false &&
        payload.messageSeq == null && payload.messageOffset == null && payload.offset == null &&
        payload.maxTextChars == null && (payload.maxMessageChars == null || payload.clientDefaultPreview === true) &&
        (ctx.clientId === 'agy' || (ctx.clientId === 'codex' && payload.clientDefaultPreview === true))) {
      const limit = historyPreviewLimit(readSharedSettings(settingsRequestOptions()), ctx.clientId, payload.maxMessageChars);
      if (limit > 0) payload.maxMessageChars = limit;
      else delete payload.maxMessageChars;
    }
    const result = store.getContext(payload);
    const denied =
      result && result.ok === false && asText(result.code) === 'SESSION_CLIENT_MISMATCH';
    return {
      status: denied ? 403 : result && result.ok === false ? 400 : 200,
      body: slimCompactContext(result, payload),
    };
  }

  /** @param {unknown} value @param {number} fallback */
  function toPositiveInt(value, fallback) {
    const numeric = Number(value);
    return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
  }

  /**
   * Detect a V2 dialogue quote request.
   *
   * Backward compatibility is absolute: a body carrying only the v0.2 fields
   * (`sessionId` / `workspaceRoot` / `maxMessages` / `maxBytes` / `sinceSeq`)
   * returns `null`, so `store.quoteSession` keeps answering with its exact
   * historical envelope. Any V2 marker (`view`, `provider`, turn slice,
   * `maxChars`) switches to the provider-agnostic resolver.
   *
   * @param {Record<string, any>} payload
   * @returns {Record<string, any> | null}
   */
  function buildDialogueQuoteRequest(payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const view = asText(body.view).trim().toLowerCase();
    if (view === 'legacy') return null;
    const wantsDialogue =
      view === 'dialogue' ||
      view === 'evidence' ||
      asText(body.provider).trim() !== '' ||
      body.fromTurn !== undefined ||
      body.lastTurns !== undefined ||
      body.toTurn !== undefined ||
      body.turn !== undefined ||
      body.charOffset !== undefined ||
      body.maxChars !== undefined;
    if (!wantsDialogue) return null;

    return {
      provider: asText(body.provider).trim() || 'auto',
      view: view === 'dialogue' || view === 'evidence' ? view : 'dialogue',
      sessionId: asText(body.sessionId).trim(),
      fromTurn: toPositiveInt(body.fromTurn, undefined),
      lastTurns: toPositiveInt(body.lastTurns, undefined),
      toTurn: toPositiveInt(body.toTurn, undefined),
      turn: toPositiveInt(body.turn, undefined),
      charOffset: body.charOffset,
      maxChars: toPositiveInt(body.maxChars, undefined),
      force: body.force === true,
      workspaceRoot: asText(body.workspaceRoot).trim(),
    };
  }

  /** @param {Record<string, any>} result */
  function quoteStatus(result) {
    if (!result || result.ok !== false) return 200;
    switch (result.code) {
      case 'WORKSPACE_SCOPE_DENIED':
        return 403;
      case 'SESSION_NOT_FOUND':
        return 404;
      case 'AMBIGUOUS_SESSION_ID':
        return 409;
      default:
        return 400;
    }
  }

  const QUOTE_CHALLENGE_HINT =
    'Confirm this session workspace access in the host UI. Never pass grantToken, challengeId or confirmationId from the model; only the trusted host channel may confirm.';

  async function handleQuote(ctx) {
    const payload = withCallerClient(ctx.body, ctx.clientId);
    const dialogueRequest = dialogueResolver ? buildDialogueQuoteRequest(payload) : null;

    if (dialogueRequest !== null) {
      // 客户端/模型提交的任何兑换字段都无效：确认只能发生在可信宿主通道。
      for (const field of ['grantToken', 'challengeId', 'confirmationId']) {
        if (asText(payload[field]).trim() !== '') {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'QUOTE_GRANT_INVALID',
              error: `${field} can only be redeemed by the trusted host UI, never by the client`,
              recoverable: false,
            },
          };
        }
      }

      const callerSessionId = callerFromRequest(ctx, payload).callerSessionId;
      // F0-A: AGY D1 may only use the identity restored from a valid ticket.
      // Self-reported body/header fields remain valid for non-AGY clients only.
      const d1CallerSessionId = ctx.clientId === 'agy'
        ? asText(ctx.verifiedCallerSessionId).trim()
        : callerSessionId;
      const providerRaw = asText(payload.provider).trim().toLowerCase();
      let dialogueGrant = null;
      if (d1CallerSessionId !== '' && dialogueRequest.sessionId !== '') {
        const grant = workspacePolicy.authorizeUserIntentSession({
          caller: { bootId, clientId: ctx.clientId, callerSessionId: d1CallerSessionId },
          targetSessionId: dialogueRequest.sessionId,
          view: dialogueRequest.view,
          provider: providerRaw,
        });
        if (grant.ok === true) dialogueGrant = grant;
      }

      syncWorkspacePolicyRoots();
      const allowedWorkspaces = [];
      const seenRoots = new Set();
      const pushAllowed = (root) => {
        const value = asText(root).trim();
        if (value === '') return;
        if (seenRoots.has(value.toLowerCase())) return;
        seenRoots.add(value.toLowerCase());
        allowedWorkspaces.push(value);
      };
      for (const root of currentWorkspaceRoots()) pushAllowed(root);
      for (const root of workspacePolicy.listDialogueRoots()) pushAllowed(root);
      if (!dialogueGrant && agySelfWorkspaceAuthEnabled()) {
        for (const root of await verifiedAgyCallerWorkspaceRoots(ctx)) pushAllowed(root);
      }

      // An empty legacy allowedWorkspaces list means unrestricted. The explicit
      // allowed scope also enforces Every-Root and incomplete-metadata denial
      // when a freshly started bridge has no registered roots yet.
      const requestForResolver = dialogueGrant
        ? { ...dialogueRequest, workspaceRoot: '' }
        : { ...dialogueRequest, allowedWorkspaces, registeredRoots: allowedWorkspaces, scope: 'allowed' };
      if (dialogueGrant) delete requestForResolver.allowedWorkspaces;

      let result = await dialogueResolver.quoteSessionDialogue(requestForResolver);
      if (!dialogueGrant && result?.code === 'WORKSPACE_SCOPE_DENIED' &&
          typeof hostAdapter?.ensureWorkspace === 'function') {
        // Discover all roots from the session descriptor, not caller arguments.
        // Never return this internal descriptor or export before reauthorization.
        const descriptor = await dialogueResolver.resolveSession(dialogueRequest);
        // Old DSH/Codex single-root descriptors have no completeness bit.
        // Never infer authorization solely from a cwd found in transcript text.
        const explicitLegacyRoot = descriptor.metadataComplete === undefined &&
          (descriptor.provider === 'dsh' || descriptor.provider === 'codex') &&
          descriptor.workspaceRoots?.length === 1 && path.isAbsolute(dialogueRequest.workspaceRoot) &&
          sameFsPath(descriptor.workspaceRoots[0], dialogueRequest.workspaceRoot);
        if (descriptor.ok && (descriptor.metadataComplete === true || explicitLegacyRoot)) {
          const roots = descriptor.workspaceRoots?.length ? descriptor.workspaceRoots : [descriptor.workspaceRoot];
          const previous = allowedWorkspaces.length;
          let covered = true;
          for (const root of roots) {
            if (!await includeHostDialogueRoot(root, allowedWorkspaces)) {
              covered = false;
              break;
            }
          }
          if (covered && allowedWorkspaces.length > previous) {
            result = await dialogueResolver.quoteSessionDialogue(requestForResolver);
          }
        }
      }
      if (result && result.ok === true && dialogueGrant) {
        return {
          status: 200,
          body: {
            ...result,
            accessMode: 'user-intent-session-grant',
            dialogueGrant: {
              grantId: dialogueGrant.grantId,
              scope: dialogueGrant.scope,
              view: dialogueGrant.view,
              readonlyView: true,
              canReadFiles: false,
              canExec: false,
            },
          },
        };
      }
      if (
        result?.ok === false &&
        result?.code === 'WORKSPACE_SCOPE_DENIED' &&
        typeof result.sessionWorkspaceRoot === 'string' &&
        result.sessionWorkspaceRoot.trim() !== ''
      ) {
        const sessionWorkspaceRoot = result.sessionWorkspaceRoot.trim();
        const challenge = workspacePolicy.issueChallenge({
          bootId,
          clientId: ctx.clientId,
          callerSessionId: callerSessionId || 'anonymous',
          permission: 'dialogue',
          scope: WORKSPACE_POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
          meta: {
            surface: 'quote',
            sessionId: dialogueRequest.sessionId,
            workspaceRoot: sessionWorkspaceRoot,
            view: dialogueRequest.view,
            provider: providerRaw || 'auto',
          },
        });
        const base = {
          ...result,
          ...(challenge.ok === true ? { challengeId: challenge.challengeId } : {}),
        };
        if (!hasTrustedConfirmationChannel) {
          // No DSH host UI / trusted channel is attached: never hand out a
          // dead-end CONFIRM_IN_HOST_UI prompt for a window that cannot answer.
          return {
            status: 403,
            body: {
              ...base,
              confirmationChannel: 'none',
              confirmationCode: 'NO_TRUSTED_CONFIRMATION_CHANNEL',
              actionRequired: 'REGISTER_WORKSPACE',
              grantModes: [],
              hint:
                'No trusted DSH host UI confirmation channel is connected. Register this workspace root in DSH or use a registered workspace root; host-window confirmation is unavailable in this deployment. ' +
                DIALOGUE_REGISTRATION_HINT,
            },
          };
        }
        return {
          status: 403,
          body: {
            ...base,
            confirmationChannel: trustedConfirmationChannel,
            actionRequired: 'CONFIRM_IN_HOST_UI',
            grantModes: ['once', 'workspace'],
            hint: QUOTE_CHALLENGE_HINT + ' ' + DIALOGUE_REGISTRATION_HINT,
          },
        };
      }
      return { status: quoteStatus(result), body: result };
    }

    const result = store.quoteSession(payload);
    let status = 200;
    if (result && result.ok === false) {
      if (result.code === 'SESSION_WORKSPACE_MISMATCH') status = 403;
      else if (result.code === 'SESSION_NOT_FOUND') status = 404;
      else status = 400;
    }
    return { status, body: result };
  }

  /** 收集所有启用 provider 的会话候选 ID（目录名与文件 basename），用于 >=8 位前缀解析。 */
  function collectSessionCandidates() {
    const roots = [];
    for (const value of [
      opts.agyBrainRoot,
      opts.dshSessionsRoot,
      opts.codexSessionsRoot,
      process.env.DSH_BRIDGE_DSH_HOME,
    ]) {
      const text = asText(value).trim();
      if (text !== '') roots.push(path.resolve(text));
    }
    const candidates = [];
    const seen = new Set();
    const add = (raw) => {
      let name = asText(raw).trim();
      if (name === '') return;
      name = name.replace(/\.(?:jsonl|json|zst|zstd|md)$/i, '');
      if (name.length < 8 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return;
      const key = name.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(name);
    };
    const walk = (dir, depth) => {
      if (depth > 7) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry) continue;
        const name = asText(entry.name);
        if (name === '' || name === '.' || name === '..') continue;
        if (entry.isDirectory()) {
          add(name);
          if (name === '.system_generated' || name === 'node_modules' || name === '.git') continue;
          walk(path.join(dir, name), depth + 1);
        } else if (entry.isFile()) {
          add(name);
        }
      }
    };
    for (const root of roots) walk(root, 0);
    return candidates;
  }

  const HOOK_SOURCE_BY_CLIENT = Object.freeze({
    agy: 'agy-pre-invocation',
    codex: 'codex-user-prompt',
  });

  function verifyHookChannel(ctx) {
    const provided = asText(ctx.headers['x-bridge-hook-secret']).trim();
    const digestEqual =
      provided !== '' && safeEqualDigest(sha256Digest(provided), sha256Digest(hookSecret));
    if (!digestEqual) {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: {
            ok: false,
            code: 'HOOK_CHANNEL_UNTRUSTED',
            error: 'intent-grant requires the local trusted hook credential',
            recoverable: false,
            httpStatus: 403,
          },
        },
      };
    }
    const source = asText(ctx.headers['x-bridge-hook-source']).trim();
    const expectedSource = HOOK_SOURCE_BY_CLIENT[ctx.clientId] || '';
    const desktop = ctx.clientId === 'agy' && source === 'agy-handoff';
    if (!desktop && (source === '' || expectedSource === '' || source !== expectedSource)) {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: {
            ok: false,
            code: 'HOOK_SOURCE_INVALID',
            error: `hook source must be ${expectedSource || 'a known local hook'}`,
            recoverable: false,
            httpStatus: 403,
          },
        },
      };
    }
    return { ok: true };
  }

  async function handleIntentGrant(ctx) {
    const hook = verifyHookChannel(ctx);
    if (!hook.ok) return hook.outcome;
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const callerSessionId =
      asText(body.callerSessionId).trim() ||
      asText(body.caller_session_id).trim() ||
      asText(body.conversationId).trim();
    if (callerSessionId === '') {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'SESSION_ID_PREFIX_INVALID',
          error: 'callerSessionId is required',
          recoverable: true,
          httpStatus: 403,
        },
      };
    }
    const rawTargets = Array.isArray(body.targetSessionIds)
      ? body.targetSessionIds
      : Array.isArray(body.targetSessionIdsOrPrefixes)
        ? body.targetSessionIdsOrPrefixes
        : body.targetSessionId
          ? [body.targetSessionId]
          : [];
    const targets = rawTargets.map((item) => asText(item).trim()).filter((item) => item !== '');
    if (targets.length === 0) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'SESSION_ID_PREFIX_INVALID',
          error: 'targetSessionIds must contain at least one session id or prefix',
          recoverable: true,
          httpStatus: 403,
        },
      };
    }
    const agyHandoff = ctx.clientId === 'agy' &&
      (ctx.headers['x-bridge-hook-source'] === 'agy-handoff' || body.source === 'agy-handoff');
    if (agyHandoff) {
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
      if (targets.length !== 1 || !uuid.test(targets[0]) || !uuid.test(callerSessionId) ||
          targets[0].toLowerCase() === callerSessionId.toLowerCase()) {
        return { status: 403, body: { ok: false, code: 'GRANT_SCOPE_DENIED', error: 'Expected one distinct source conversation' } };
      }
    }
    const candidates = agyHandoff ? [] : collectSessionCandidates();
    if (Array.isArray(body.candidates)) {
      for (const item of body.candidates) {
        const value = asText(item).trim();
        if (value !== '' && !candidates.some((c) => c.toLowerCase() === value.toLowerCase())) {
          candidates.push(value);
        }
      }
    }
    const granted = [];
    const rejected = [];
    for (const target of targets) {
      const grant = workspacePolicy.issueUserIntentSessionGrant({
        bootId,
        clientId: ctx.clientId,
        callerSessionId,
        requestedTarget: target,
        candidates,
        scope: WORKSPACE_POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
        agyHandoff,
      });
      if (grant.ok === true) {
        granted.push({
          targetSessionId: grant.grant.targetSessionId,
          grantId: grant.grant.grantId,
          scope: grant.grant.scope,
          expiresAt: grant.grant.expiresAt,
        });
      } else {
        rejected.push({
          target,
          code: grant.code,
          error: grant.error,
          ...(grant.candidates ? { candidates: grant.candidates } : {}),
        });
      }
    }
    if (rejected.length > 0) {
      return {
        status: 403,
        body: {
          ok: false,
          code: rejected[0].code,
          error: rejected[0].error,
          granted,
          rejected,
          httpStatus: 403,
        },
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        scope: WORKSPACE_POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
        granted,
        grantIds: granted.map((item) => item.grantId),
        source: asText(ctx.headers['x-bridge-hook-source']).trim(),
        bootId,
      },
    };
  }

  function verifyHostConfirmationSecret(ctx) {
    const provided = asText(ctx.headers['x-bridge-host-secret']).trim();
    if (hostConfirmationSecret === '' || provided === '') return false;
    return safeEqualDigest(sha256Digest(provided), sha256Digest(hostConfirmationSecret));
  }

  async function handleChallengeConfirm(ctx) {
    if (!verifyHostConfirmationSecret(ctx)) {
      return {
        status: 403,
        body: {
          ok: false,
          code: WORKSPACE_POLICY_CODES.CHALLENGE_UNTRUSTED_CHANNEL,
          error: 'only the trusted host channel may confirm a workspace challenge',
          recoverable: false,
          httpStatus: 403,
        },
      };
    }
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const challengeId = asText(body.challengeId).trim();
    const pending = challengeId === '' ? null : workspacePolicy.challenges.get(challengeId) || null;
    const decision = asText(body.decision).trim().toLowerCase();
    if (decision !== 'allow' && decision !== 'deny') {
      return {
        status: 403,
        body: {
          ok: false,
          code: WORKSPACE_POLICY_CODES.CHALLENGE_INVALID_DECISION,
          error: 'decision must be allow or deny',
          recoverable: false,
          httpStatus: 403,
        },
      };
    }
    const confirmed = workspacePolicy.confirmChallenge(challengeId, {
      channel: workspacePolicy.trustedHostChannel,
      verified: true,
      decision,
      actor: 'host-ui',
    });
    if (confirmed.ok !== true) {
      return {
        status: 403,
        body: {
          ok: false,
          code: confirmed.code || WORKSPACE_POLICY_CODES.CHALLENGE_NOT_FOUND,
          error: confirmed.error || confirmed.reason || 'challenge confirmation failed',
          recoverable: confirmed.recoverable === true,
          httpStatus: 403,
        },
      };
    }
    if (decision === 'deny') {
      return { status: 200, body: { ok: true, decision: 'deny', consumed: true, challengeId } };
    }
    const permission = asText(pending?.permission || confirmed.permission || 'dialogue');
    if (permission === 'exec') {
      const lease = workspacePolicy.issueSessionExecLease({
        bootId,
        clientId: pending?.clientId || '',
        callerSessionId: pending?.callerSessionId || '',
        confirmationId: confirmed.confirmationId,
      });
      if (lease.ok !== true) {
        return {
          status: 403,
          body: {
            ok: false,
            code: lease.code || WORKSPACE_POLICY_CODES.LEASE_SCOPE_DENIED,
            error: lease.error || 'exec lease issuance failed',
            recoverable: lease.recoverable === true,
            httpStatus: 403,
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          decision: 'allow',
          permission: 'exec',
          scope: lease.lease.scope,
          leaseId: lease.lease.leaseId,
          workspaceRoot: lease.lease.workspaceRoot,
          expiresAt: lease.lease.expiresAt,
        },
      };
    }

    const grantMode = asText(body.grantMode).trim().toLowerCase();
    if (grantMode !== 'once' && grantMode !== 'workspace') {
      return {
        status: 403,
        body: {
          ok: false,
          code: WORKSPACE_POLICY_CODES.CHALLENGE_INVALID_DECISION,
          error: 'grantMode must be once or workspace',
          recoverable: false,
          httpStatus: 403,
        },
      };
    }
    const meta = pending?.meta && typeof pending.meta === 'object' ? pending.meta : {};
    const sessionId = asText(meta.sessionId).trim();
    const workspaceRoot = asText(meta.workspaceRoot).trim();
    if (grantMode === 'once') {
      if (sessionId === '') {
        return {
          status: 403,
          body: {
            ok: false,
            code: WORKSPACE_POLICY_CODES.SESSION_ID_PREFIX_INVALID,
            error: 'challenge has no target session id',
            recoverable: false,
            httpStatus: 403,
          },
        };
      }
      const grant = workspacePolicy.issueUserIntentSessionGrant({
        bootId,
        clientId: pending?.clientId || '',
        callerSessionId: pending?.callerSessionId || '',
        targetSessionId: sessionId,
        candidates: [...collectSessionCandidates(), sessionId],
        scope: WORKSPACE_POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
      });
      if (grant.ok !== true) {
        return {
          status: 403,
          body: {
            ok: false,
            code: grant.code || WORKSPACE_POLICY_CODES.GRANT_SCOPE_DENIED,
            error: grant.error || 'session grant issuance failed',
            recoverable: grant.recoverable === true,
            httpStatus: 403,
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          decision: 'allow',
          permission: 'dialogue',
          grantMode: 'once',
          grantId: grant.grant.grantId,
          targetSessionId: grant.grant.targetSessionId,
          scope: grant.grant.scope,
          expiresAt: grant.grant.expiresAt,
        },
      };
    }
    if (workspaceRoot === '') {
      return {
        status: 403,
        body: {
          ok: false,
          code: WORKSPACE_POLICY_CODES.CHALLENGE_NOT_FOUND,
          error: 'challenge has no workspace root',
          recoverable: false,
          httpStatus: 403,
        },
      };
    }
    addDialogueWorkspaceRoot(workspaceRoot);
    return {
      status: 200,
      body: {
        ok: true,
        decision: 'allow',
        permission: 'dialogue',
        grantMode: 'workspace',
        dialogueRoot: true,
        workspaceRoot,
        scope: WORKSPACE_POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
      },
    };
  }

  /** Coerce a millisecond value to a non-negative integer, or `null`. */
  function toNonNegativeMs(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return Math.max(0, Math.floor(numeric));
  }

  /** Parse an absolute epoch-millisecond deadline; anything else is ignored. */
  function parseDeadlineAtMs(value) {
    if (value === undefined || value === null || value === '') return null;
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric)) return null;
    return Math.floor(numeric);
  }

  /**
   * F4: resolve the ONE wait budget before any blocking store call.
   *
   * - `timeoutMs` wins over `timeoutSec`; caller caps / the host-deadline margin
   *   still apply exactly as `computeEffectiveWaitBudget` defines them.
   * - `deadlineAtMs` is an absolute epoch-ms bound and can only TIGHTEN the
   *   budget. A past deadline yields `grantedTimeoutMs === 0` and is never
   *   raised back to the 1s minimum-wait floor.
   * - The returned `grantedTimeoutMs` is the exact value handed to
   *   `BridgeStore` and echoed by the receipt.
   *
   * @param {object} body request body
   * @param {{clientId?: string}} ctx request context
   * @param {number} [nowMs]
   * @returns {object}
   */
  function resolveWaitRequestBudget(body, ctx, nowMs = Date.now()) {
    const source = body && typeof body === 'object' ? body : {};
    const caller = asText(source.caller).trim() || ctx.clientId || 'dsh';
    const explicitTimeoutMs = toNonNegativeMs(source.timeoutMs);
    const timeoutSecNumeric = Number(source.timeoutSec);
    const hasTimeoutSec =
      source.timeoutSec !== undefined &&
      source.timeoutSec !== null &&
      Number.isFinite(timeoutSecNumeric) &&
      timeoutSecNumeric >= 0;
    const explicitZeroWait =
      explicitTimeoutMs === 0 ||
      (explicitTimeoutMs === null && hasTimeoutSec && timeoutSecNumeric === 0);
    const targets = Array.isArray(source.targets) ? source.targets : [];
    const sessionTargeted =
      asText(source.sessionId).trim() !== '' ||
      targets.some(
        (target) => target && typeof target === 'object' && asText(target.sessionId).trim() !== '',
      );
    const computed = computeEffectiveWaitBudget({
      caller,
      // Session/event waits honor the exact granted budget (F4); polling
      // asks/approvals keep the legacy 1s floor, except an explicit zero.
      ...(explicitZeroWait || sessionTargeted ? { minWaitMs: 0 } : {}),
      ...(explicitTimeoutMs !== null
        ? { requestedWaitMs: explicitTimeoutMs }
        : hasTimeoutSec
          ? { requestedWaitSec: timeoutSecNumeric }
          : {}),
    });
    const requestedTimeoutMs = toNonNegativeMs(computed.requestedWaitMs) ?? 0;
    let grantedTimeoutMs = toNonNegativeMs(computed.effectiveWaitMs) ?? 0;
    let clamped = computed.clamped === true;
    let clampReason = asText(computed.clampReason);

    // Mirror the store's own MAX_WAIT_MS ceiling so the receipt and the actual
    // blocking budget can never diverge for an unknown caller.
    if (grantedTimeoutMs > MAX_WAIT_MS) {
      grantedTimeoutMs = MAX_WAIT_MS;
      clamped = true;
      clampReason = 'server_wait_cap';
    }

    let deadlineAtMs = nowMs + grantedTimeoutMs;
    const explicitDeadlineAtMs = parseDeadlineAtMs(source.deadlineAtMs);
    if (explicitDeadlineAtMs !== null && explicitDeadlineAtMs < deadlineAtMs) {
      deadlineAtMs = explicitDeadlineAtMs;
      clamped = true;
      clampReason = deadlineAtMs <= nowMs ? 'deadline_expired' : 'deadline_at_ms';
    }
    grantedTimeoutMs = Math.max(0, Math.floor(deadlineAtMs - nowMs));

    return {
      caller,
      requestedTimeoutMs,
      grantedTimeoutMs,
      effectiveTimeoutMs: grantedTimeoutMs,
      deadlineAtMs,
      // Legacy P0-D field names stay identical.
      requestedWaitMs: requestedTimeoutMs,
      effectiveWaitMs: grantedTimeoutMs,
      clamped: clamped || grantedTimeoutMs !== requestedTimeoutMs,
      clampReason:
        clampReason || (grantedTimeoutMs !== requestedTimeoutMs ? 'deadline_at_ms' : ''),
      callerWaitCapMs: computed.callerWaitCapMs,
      remainingHostDeadlineMs: computed.remainingHostDeadlineMs,
      transportMarginMs: computed.transportMarginMs,
    };
  }

  /**
   * P0-D: attach the unified dual-status + wait-budget view to a store wait
   * envelope **without touching any existing field**.
   *
   * `status` / `running` / `timedOut` / `stalled` / `replyReceived` stay exactly
   * as the store produced them; `waitStatus` (how the wait call ended) and
   * `taskStatus` (what the task is really doing) are added beside them.
   *
   * @param {object} result store envelope (single target)
   * @param {object} ctx request context
   * @param {object} [extra] response fields merged last
   * @param {object} [budgetOverride] budget pre-computed before the blocking call
   * @returns {object}
   */
  function withWaitContract(result, ctx, extra = {}, budgetOverride = null) {
    const source = result && typeof result === 'object' ? result : {};
    const budget =
      budgetOverride && Number.isFinite(budgetOverride.grantedTimeoutMs)
        ? budgetOverride
        : resolveWaitRequestBudget(ctx.body, ctx);
    // `waiting_for_user` is not a finished wait: it is still running, blocked on
    // a human. Keep it out of the completed/timeout/stalled buckets and expose
    // the true task state (`waiting_input`) without touching legacy fields.
    const waitingInput = source.blockedOnUserQuestion === true || source.status === 'waiting_for_user';
    const outcome = waitingInput
      ? { waitStatus: 'waiting_for_user', taskStatus: 'waiting_input', isNormalTimeout: false }
      : normalizeWaitOutcome({
          running: source.running === true,
          hasReply: source.replyReceived === true,
          stalled: source.stalled === true,
          timedOut: source.timedOut === true,
          ...(typeof source.taskStatus === 'string' ? { taskStatus: source.taskStatus } : {}),
        });
    return {
      ...source,
      waitStatus: outcome.waitStatus,
      taskStatus: outcome.taskStatus,
      requestedTimeoutMs: budget.requestedTimeoutMs,
      grantedTimeoutMs: budget.grantedTimeoutMs,
      effectiveTimeoutMs: budget.effectiveTimeoutMs,
      deadlineAtMs: budget.deadlineAtMs,
      backgroundRunning:
        source.running === true || ACTIVE_TASK_STATUSES.includes(outcome.taskStatus),
      requestedWaitMs: budget.requestedWaitMs,
      effectiveWaitMs: budget.effectiveWaitMs,
      clamped: budget.clamped,
      clampReason: budget.clampReason,
      isNormalTimeout: outcome.isNormalTimeout,
      ...extra,
    };
  }

  // ---- W1a: wait receipts + per-target cursors + create-session idempotency ----
  const fallbackWaitReceipts = new WaitReceiptStore();
  const waitReceipts =
    store.waitReceipts && typeof store.waitReceipts.record === 'function'
      ? store.waitReceipts
      : fallbackWaitReceipts;
  const fallbackSessionCreateIdempotency = new Map();
  const pendingSessionCreates = new Map();

  /** Session facts for receipt/cursor building; degrades gracefully for custom stores. */
  function resolveSessionWaitInfo(sessionId) {
    const id = asText(sessionId).trim();
    if (typeof store.sessionWaitInfo === 'function') return store.sessionWaitInfo(id);
    const session = typeof store.getSession === 'function' ? store.getSession(id) : null;
    const pendingApprovalsCount =
      typeof store.listPendingApprovals === 'function'
        ? store.listPendingApprovals({ sessionId: id }).length
        : 0;
    const pendingAsksCount =
      typeof store.listPendingAsks === 'function'
        ? store.listPendingAsks({ sessionId: id }).length
        : 0;
    return {
      sessionId: id,
      found: Boolean(session),
      lastSeq: session ? Number(session.lastSeq) || 0 : 0,
      cancelReason: session ? asText(session.cancelReason) : '',
      modelTurns: session ? countAssistantTurns(session.messages) : 0,
      pendingApprovalsCount,
      pendingAsksCount,
    };
  }

  /**
   * Record one Wait Receipt (strictly keyed by waitId) and decorate the HTTP
   * response with the minimal observability envelope. Never guesses a receipt
   * from sessionId+sinceSeq or "the latest one".
   *
   * @param {{ waitId?: string, toolCallId?: string, kind?: string, response: object,
   *           durationMs: number, targets?: any[], sessionId?: string }} input
   * @returns {object} stored receipt
   */
  function recordWaitReceipt(input) {
    return waitReceipts.record({
      ...input,
      resolveSession: resolveSessionWaitInfo,
    });
  }

  /** @param {object} body @param {object} receipt */
  function decorateWaitResponse(body, receipt) {
    const base = body && typeof body === 'object' ? body : {};
    return {
      ...base,
      waitId: receipt.waitId,
      receiptStatus: receipt.receiptStatus,
      exitReason: receipt.exitReason,
      targetCursors: receipt.targetCursors,
      observability: receipt.observability,
    };
  }

  /** Map a store wait result onto the unified dual-status contract. */
  function deriveWaitOutcome(result) {
    const source = result && typeof result === 'object' ? result : {};
    const waitingInput =
      source.blockedOnUserQuestion === true || source.status === 'waiting_for_user';
    if (waitingInput) {
      return { waitStatus: 'waiting_for_user', taskStatus: 'waiting_input', isNormalTimeout: false };
    }
    return normalizeWaitOutcome({
      running: source.running === true,
      hasReply: source.replyReceived === true,
      stalled: source.stalled === true,
      timedOut: source.timedOut === true,
      ...(typeof source.taskStatus === 'string' ? { taskStatus: source.taskStatus } : {}),
    });
  }

  function handleWaitReceipt(ctx) {
    const params =
      ctx.method === 'GET'
        ? ctx.query && typeof ctx.query === 'object'
          ? ctx.query
          : {}
        : ctx.body && typeof ctx.body === 'object'
          ? ctx.body
          : {};
    const waitId = asText(params.waitId).trim();
    const receipt = waitId === '' ? null : waitReceipts.get(waitId);
    if (!receipt) {
      return {
        status: 404,
        body: { ok: false, found: false, code: 'WAIT_RECEIPT_NOT_FOUND', waitId },
      };
    }
    return {
      status: 200,
      body: { ok: true, found: true, waitId, receipt },
    };
  }

  /**
   * Abort a blocking wait as soon as the HTTP client goes away. Listen on
   * `res.close` (NOT `req.close`: Node 16+ emits that as soon as a normal POST
   * body has been read) and only treat it as a disconnect when the response
   * has not finished writing. A normal close after `res.end()` must not abort.
   *
   * @param {object} ctx request context (needs `ctx.res`)
   */
  function createClientDisconnectGuard(ctx) {
    const res = ctx && ctx.res;
    const controller = new AbortController();
    let disconnected = false;
    const abortForDisconnect = () => {
      if (disconnected) return;
      disconnected = true;
      try {
        controller.abort('client_disconnected');
      } catch {
        /* abort with a reason never fails in supported Node versions */
      }
    };
    const onClose = () => {
      if (res && res.writableFinished === true) return;
      abortForDisconnect();
    };
    if (res) {
      try {
        if (res.destroyed === true) abortForDisconnect();
        else if (typeof res.once === 'function') res.once('close', onClose);
      } catch {
        /* a transport without close events still gets the deadline behavior */
      }
    }
    return {
      controller,
      get disconnected() {
        return disconnected;
      },
      detach() {
        if (res && typeof res.off === 'function') {
          try {
            res.off('close', onClose);
          } catch {
            /* best-effort listener cleanup */
          }
        }
      },
    };
  }

  async function handleWait(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const startedAt = Date.now();
    // F4: resolve the budget BEFORE entering the blocking wait. The same
    // granted deadline is passed to the store and reported in the receipt, so
    // the store can never wait 540s while the receipt claims a 270s cap (or
    // wait 100ms while the receipt claims the old 1000ms floor).
    const budget = resolveWaitRequestBudget(body, ctx, startedAt);
    // P1-1: forward the two refinement knobs explicitly. The store owns their
    // defaults (`waitMode` -> legacy, `compactUnsettled` -> true), so passing
    // `undefined` keeps every existing caller on the legacy envelope.
    const connection = createClientDisconnectGuard(ctx);
    let result;
    try {
      result = await store.waitForActivity({
        ...body,
        clientId: ctx.clientId,
        waitMode: body.waitMode,
        compactUnsettled: body.compactUnsettled,
        timeoutMs: budget.grantedTimeoutMs,
        deadlineAtMs: budget.deadlineAtMs,
        // Only stops this waiter; the DSH session keeps running in the background.
        signal: connection.controller.signal,
      });
    } finally {
      connection.detach();
    }
    const elapsedMs = Date.now() - startedAt;
    const contractBody = withWaitContract(result, ctx, { elapsedMs }, budget);
    const waitId = resolveWaitId(body.waitId);
    const toolCallId = asText(body.toolCallId).trim();
    const receipt = recordWaitReceipt({
      waitId,
      toolCallId,
      kind: 'wait',
      response: contractBody,
      durationMs: elapsedMs,
      sessionId: asText(body.sessionId).trim(),
    });
    return {
      status: result && result.ok === false ? 400 : 200,
      body: decorateWaitResponse(contractBody, receipt),
    };
  }

  async function handleWaitBatch(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const startedAt = Date.now();
    // F4: one server-side budget (and one absolute deadline) for the whole
    // batch; per-target `timeoutMs` inside `targets[i]` can only tighten it in
    // the store because the shared deadline is already fixed.
    const budget = resolveWaitRequestBudget(body, ctx, startedAt);
    // P1-1: same passthrough for the shared-deadline batch route; per-target
    // overrides inside `targets[i]` keep precedence in the store.
    // V2.1: `returnWhen` is a server-side wake policy -- forward it verbatim so
    // the store can validate it (400 UNSUPPORTED_RETURN_WHEN) and echo
    // `returnWhen` / `wakeReason` straight back through the `...source` spread.
    const connection = createClientDisconnectGuard(ctx);
    let result;
    try {
      result = await store.waitBatch({
        ...body,
        clientId: ctx.clientId,
        waitMode: body.waitMode,
        compactUnsettled: body.compactUnsettled,
        returnWhen: body.returnWhen,
        timeoutMs: budget.grantedTimeoutMs,
        deadlineAtMs: budget.deadlineAtMs,
        // Aborts only the waiters; every target session continues running.
        signal: connection.controller.signal,
      });
    } finally {
      connection.detach();
    }

    // Aggregate view: one shared deadline, so the budget is computed once and
    // every target carries the same requested/effective pair.
    const source = result && typeof result === 'object' ? result : {};
    const summary = source.summary && typeof source.summary === 'object' ? source.summary : null;
    const results = Array.isArray(source.results) ? source.results : [];
    const waitingForUserCount = Number(summary?.waitingForUser) || 0;
    const blockedResults = results.some(
      (item) => item && (item.blockedOnUserQuestion === true || item.status === 'waiting_for_user'),
    );
    const aggregate = summary
      ? {
          // A blocked target is still running (and still needs the human), so a
          // batch made only of waiting targets must not look like a timeout.
          running: Number(summary.stillRunning) > 0 || waitingForUserCount > 0,
          replyReceived: Number(summary.replyReceived) > 0,
          stalled: Number(summary.stalled) > 0,
            timedOut: Number(summary.timeout) > 0 && Number(summary.stillRunning) === 0 && waitingForUserCount === 0,
          ...(waitingForUserCount > 0 ? { blockedOnUserQuestion: true } : {}),
        }
      : {
          running: results.some((item) => item && item.running === true),
          replyReceived: results.some((item) => item && item.replyReceived === true),
          stalled: results.some((item) => item && item.stalled === true),
          timedOut: results.some((item) => item && item.timedOut === true),
          ...(blockedResults ? { blockedOnUserQuestion: true } : {}),
        };
    if (source.ok === false) aggregate.timedOut = false;

    const elapsedMs = Date.now() - startedAt;
    const decorated = withWaitContract(aggregate, ctx, { ok: source.ok, elapsedMs }, budget);
    const decoratedResults = results.map((item) => withWaitContract(item, ctx, {}, budget));
    const responseBody = {
      ...source,
      ...decorated,
      ...(Array.isArray(source.results) ? { results: decoratedResults } : {}),
      // Aggregate-level flag: a batch that contains a blocked target is not a
      // timeout just because every other target finished.
      ...(waitingForUserCount > 0 ? { blockedOnUserQuestion: true } : {}),
      // The receipt echoes the exact budget granted to the store, never the
      // store's own re-clamped copy.
      timeoutMs: budget.grantedTimeoutMs,
    };
    const waitId = resolveWaitId(body.waitId);
    const toolCallId = asText(body.toolCallId).trim();
    const receipt = recordWaitReceipt({
      waitId,
      toolCallId,
      kind: 'wait-batch',
      response: responseBody,
      durationMs: elapsedMs,
      targets: Array.isArray(body.targets) ? body.targets : undefined,
    });
    return {
      status: source.ok === false ? 400 : 200,
      body: decorateWaitResponse(responseBody, receipt),
    };
  }

  function handleNotify(ctx) {
    return { status: 200, body: store.addNotification(ctx.body) };
  }

  function handleAsk(ctx) {
    const body = ctx.body;
    const askId = asText(body.askId).trim();
    const reply = body.reply !== undefined ? body.reply : body.answer;
    if (askId !== '' && reply !== undefined) {
      const result = store.replyAsk(askId, reply);
      return { status: result && result.ok === false ? 400 : 200, body: result };
    }
    return { status: 200, body: store.createAsk(body) };
  }

  function handleApprove(ctx) {
    const body = ctx.body;
    const approvalId = asText(body.approvalId).trim();
    if (approvalId === '') {
      return { status: 400, body: { ok: false, code: 'APPROVAL_ID_REQUIRED', error: 'approvalId is required' } };
    }
    const result = store.resolveApproval(approvalId, body.decision, body.meta);
    return { status: result && result.ok === false ? 400 : 200, body: result };
  }

  function handleUsage(ctx) {
    if (!ledger || typeof ledger.summarize !== 'function') {
      return { status: 200, body: { ok: true, available: false, reason: 'no ledger attached to this bridge' } };
    }
    const filter = ctx.method === 'GET' ? ctx.query : ctx.body;
    return { status: 200, body: { ok: true, available: true, summary: ledger.summarize(filter) } };
  }

  function handlePlanChunks(ctx) {
    const body = ctx.body;
    const result = planChunks({
      chunks: body.chunks,
      contract: body.contract,
      maxConcurrency: body.maxConcurrency,
    });
    return { status: 200, body: result };
  }

  /**
   * Validate a chunk contract, then create sessions and dispatch Wave 0 only.
   * Plan/validation failures are zero-side-effect: no session is created until
   * every Wave 0 chunk has a non-empty prompt.
   */
  async function handleDispatchChunks(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const contract =
      body.contract && typeof body.contract === 'object' && !Array.isArray(body.contract)
        ? body.contract
        : null;
    const rawChunks = Array.isArray(body.chunks)
      ? body.chunks
      : contract && Array.isArray(contract.chunks)
        ? contract.chunks
        : [];
    const plan = planChunks({
      chunks: body.chunks,
      contract: body.contract,
      maxConcurrency: body.maxConcurrency,
    });
    if (!plan.ok) {
      return { status: 400, body: { ...plan, dispatched: [], targets: [] } };
    }

    const rawById = new Map();
    for (const raw of rawChunks) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const id = asText(raw.chunkId).trim();
      if (id !== '' && !rawById.has(id)) rawById.set(id, raw);
    }

    // Every chunk directory is authorized before any session is created.
    syncWorkspacePolicyRoots();
    for (const raw of rawChunks) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const chunkCwd = asText(raw.cwd ?? body.cwd).trim();
      const chunkRoot = asText(raw.workspaceRoot ?? body.workspaceRoot).trim();
      const target = chunkCwd || chunkRoot;
      if (target === '') continue;
      const verdict = authorizeWorkspacePolicy('exec', {
        cwd: chunkCwd || undefined,
        workspaceRoot: chunkRoot || undefined,
        targetPath: target,
        caller: identity.caller,
      });
      if (verdict.ok !== true) {
        return {
          status: 403,
          body: {
            ...verdict,
            ok: false,
            code: asText(verdict.code) || 'PATH_OUTSIDE_WORKSPACE',
            recoverable: true,
            error: asText(verdict.error || verdict.reason) || 'chunk directory is outside the workspace',
            dispatched: [],
            targets: [],
            ...(Array.isArray(verdict.field) ? {} : {}),
          },
        };
      }
    }

    const wave0 = Array.isArray(plan.waves[0]) ? plan.waves[0] : [];
    const missingChunkIds = wave0.filter((chunkId) => {
      const raw = rawById.get(chunkId);
      return !raw || asText(raw.prompt).trim() === '';
    });
    if (missingChunkIds.length > 0) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'CHUNK_PROMPT_REQUIRED',
          error: `Wave 0 chunks require a non-empty prompt: ${missingChunkIds.join(', ')}`,
          missingChunkIds,
          waves: plan.waves,
          dispatched: [],
          targets: [],
        },
      };
    }

    const batchId = crypto.randomUUID();
    const dispatched = await Promise.all(
      wave0.map(async (chunkId) => {
        const rawChunk = rawById.get(chunkId) || {};
        const payload = {
          cwd: rawChunk.cwd ?? body.cwd,
          workspaceRoot: rawChunk.workspaceRoot ?? body.workspaceRoot,
          clientId: ctx.clientId,
          threadOrConvId: rawChunk.threadOrConvId ?? body.threadOrConvId,
          sourceConversationId: body.threadOrConvId || identity.caller.callerSessionId,
          batchId, taskTitle: body.titlePrefix,
          bindThread: rawChunk.threadOrConvId != null,
          sessionId: rawChunk.sessionId,
          title: rawChunk.title || (body.titlePrefix ? `${body.titlePrefix}:${chunkId}` : chunkId),
          prompt: rawChunk.prompt,
        };
        // Baseline cursor BEFORE the prompt is dispatched: a fresh empty
        // session starts at 0, a reused session at its real lastSeq. Without
        // this the caller can only guess and a fast chunk's reply receipt is
        // missed (a false timeout).
        const requestedSessionId = asText(rawChunk.sessionId).trim();
        let baselineSinceSeq = 0;
        if (requestedSessionId !== '') {
          const baselineInfo = resolveSessionWaitInfo(requestedSessionId);
          baselineSinceSeq = Math.max(0, Math.floor(Number(baselineInfo && baselineInfo.lastSeq) || 0));
        }
        try {
          const baseResult =
            hostAdapter && typeof hostAdapter.createSession === 'function'
              ? await hostAdapter.createSession(payload)
              : await store.createSession(payload);
          const result = baseResult && typeof baseResult === 'object' ? baseResult : {};
          const sessionId = asText(result.sessionId).trim();
          if (result.ok !== true || result.promptSent === false || !sessionId) {
            return {
              chunkId,
              ok: false,
              sessionId,
              promptSent: false,
              sinceSeq: baselineSinceSeq,
              code: asText(result.code) || 'SESSION_CREATE_FAILED',
              error: asText(result.error) || 'session creation failed',
            };
          }
          return {
            chunkId,
            ok: true,
            sessionId,
            promptSent: true,
            sinceSeq: result.baselineSinceSeq ?? baselineSinceSeq,
            ...(result.reused === true ? { reused: true } : {}),
          };
        } catch (error) {
          return {
            chunkId,
            ok: false,
            sessionId: '',
            promptSent: false,
            sinceSeq: baselineSinceSeq,
            code: asText(error && error.code) || 'DISPATCH_FAILED',
            error: error && error.message ? String(error.message) : String(error),
          };
        }
      }),
    );

    const targets = dispatched
      .filter((item) => item.ok === true && typeof item.sessionId === 'string' && item.sessionId !== '')
      .map((item) => ({ chunkId: item.chunkId, sessionId: item.sessionId, sinceSeq: item.sinceSeq }));
    const successCount = dispatched.filter((item) => item.ok === true).length;
    const allOk = dispatched.length > 0 && successCount === dispatched.length;
    const partialFailure = successCount > 0 && successCount < dispatched.length;
    return {
      status: successCount > 0 ? 200 : 400,
      body: {
        ok: allOk,
        waves: plan.waves,
        layers: plan.layers,
        dispatchedWave: 0,
        remainingWaves: plan.waves.slice(1),
        dispatched,
        targets,
        warnings: plan.warnings,
        ...(partialFailure ? { partialFailure: true } : {}),
      },
    };
  }

  /**
   * Latest dual-vendor quota snapshot: AGY 5h/7d + Codex 5h/7d.
   *
   * `UnifiedLedger.summarize()` keeps only the newest quota observation per
   * provider, which is exactly the snapshot shape a control surface wants. A
   * bridge without a ledger degrades to an explicit `available: false` instead of
   * pretending zero usage.
   *
   * @returns {{ available: boolean, agy: object|null, codex: object|null, latestRateLimits: object|null }}
   */
  function readQuotaSnapshot() {
    const empty = { available: false, agy: null, codex: null, latestRateLimits: null };
    if (!ledger || typeof ledger.summarize !== 'function') return empty;
    try {
      const summary = ledger.summarize({});
      const latest = summary && typeof summary.latestQuotas === 'object' && summary.latestQuotas
        ? summary.latestQuotas
        : {};
      const pick = (provider) => {
        const entry = latest[provider];
        if (!entry || typeof entry !== 'object') return null;
        return {
          provider,
          timestamp: asText(entry.timestamp),
          planType: asText(entry.planType),
          source: asText(entry.source),
          window5h: entry.window5h && typeof entry.window5h === 'object' ? entry.window5h : null,
          window7d: entry.window7d && typeof entry.window7d === 'object' ? entry.window7d : null,
        };
      };
      return {
        available: true,
        agy: pick('agy'),
        codex: pick('codex'),
        latestRateLimits: summary.latestRateLimits && typeof summary.latestRateLimits === 'object'
          ? summary.latestRateLimits
          : null,
      };
    } catch {
      return empty;
    }
  }

  /**
   * DSH session list, optional message-slice replay, dual-vendor quota snapshot and
   * per-driver online state. Read scope: it never mutates a session.
   */
  async function handleCliSessions(ctx) {
    const raw = ctx.method === 'GET' ? ctx.query : ctx.body;
    const source = raw && typeof raw === 'object' ? raw : {};
    const sessionId = asText(source.sessionId).trim();
    const workspaceRoot = asText(source.workspaceRoot).trim();
    const clientId = asText(source.clientId).trim() || ctx.clientId;
    const sinceRaw = Number(source.sinceSeq);
    const sinceSeq = Number.isFinite(sinceRaw) ? Math.max(0, Math.floor(sinceRaw)) : 0;
    const limitRaw = Number(source.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 20;

    let listed = { sessions: [], totalSessions: 0 };
    try {
      const value = store.listSessions({ workspaceRoot, clientId, limit, compact: true });
      if (Array.isArray(value)) listed = { sessions: value, totalSessions: value.length };
      else if (value && typeof value === 'object') {
        listed = {
          sessions: Array.isArray(value.sessions) ? value.sessions : [],
          totalSessions: Number.isFinite(Number(value.totalSessions))
            ? Number(value.totalSessions)
            : Array.isArray(value.sessions)
              ? value.sessions.length
              : 0,
        };
      }
    } catch {
      listed = { sessions: [], totalSessions: 0 };
    }

    let replay = null;
    if (sessionId !== '') {
      const replayOptions = { sessionId, workspaceRoot, sinceSeq, clientId, compact: false };
      try {
        replay =
          hostAdapter && typeof hostAdapter.getContext === 'function'
            ? await hostAdapter.getContext(replayOptions)
            : store.getContext(replayOptions);
      } catch (error) {
        replay = {
          ok: false,
          code: 'SESSION_REPLAY_FAILED',
          error: error && error.message ? String(error.message) : String(error),
        };
      }
    }

    // Wave 3: a light, authorization-filtered dialogue summary. This is index-only
    // (`getHostSessionsSummary` never syncs, exports or probes a decoder), so the
    // route stays a pure read and cannot trigger background work.
    let hostSessionsSummary = null;
    if (dialogueLibrary && typeof dialogueLibrary.getHostSessionsSummary === 'function') {
      const registeredRoots = registeredWorkspaceRoots();
      const summaryParams = {
        scope: asOptionalText(source.scope) || 'current',
        registeredRoots,
        env: process.env,
      };
      const summaryWorkspace =
        asOptionalText(source.currentWorkspace) || workspaceRoot || registeredRoots[0] || '';
      if (summaryWorkspace !== '') summaryParams.currentWorkspace = summaryWorkspace;
      try {
        hostSessionsSummary = await dialogueLibrary.getHostSessionsSummary(summaryParams);
      } catch (error) {
        hostSessionsSummary = {
          ok: false,
          code: 'LIBRARY_SUMMARY_FAILED',
          error: error && error.message ? String(error.message) : String(error),
        };
      }
    }

    const [agy, codex] = await Promise.all([
      probeDriver(agyDriver, 'agy'),
      probeDriver(codexDriver, 'codex'),
    ]);

    return {
      status: replay && replay.ok === false ? 400 : 200,
      body: {
        ok: replay ? replay.ok !== false : true,
        sessions: listed.sessions,
        totalSessions: listed.totalSessions,
        replay,
        hostSessions: replay && Array.isArray(replay.hostSessions) ? replay.hostSessions : null,
        hostSessionsSummary,
        quotas: readQuotaSnapshot(),
        ignoreAgyQuota: ignoresQuota(readSharedSettings(settingsRequestOptions()), 'agy'),
        drivers: { agy, codex },
      },
    };
  }

  /* ---------------- Wave 3: dialogue library HTTP surface ---------------- */

  /**
   * A missing library/scheduler is a deployment fact, not a client error: say so
   * explicitly instead of fabricating an empty success.
   *
   * @param {'list'|'search'|'status'|'sync'} surface
   * @returns {{status: number, body: object}}
   */
  function dialogueUnavailable(surface) {
    const sync = surface === 'sync';
    return {
      status: 503,
      body: {
        ok: false,
        code: sync ? 'SCHEDULER_UNAVAILABLE' : 'LIBRARY_UNAVAILABLE',
        error: sync ? 'dialogue sync scheduler is not available' : 'dialogue library is not available',
      },
    };
  }

  /** @param {string} surface @param {unknown} error */
  function dialogueFailure(surface, error) {
    return {
      status: 500,
      body: {
        ok: false,
        code: `LIBRARY_${surface.toUpperCase()}_FAILED`,
        error: error && error.message ? String(error.message) : String(error),
      },
    };
  }

  /** A refused cursor is the caller's fault; every other `ok:false` is ours. */
  function libraryFailureStatus(payload) {
    const record = payload && typeof payload === 'object' ? payload : {};
    return asText(record.code) === 'INVALID_CURSOR' ? 400 : 500;
  }

  /**
   * Route params: the query string for a `GET`, the JSON body for a `POST`, with
   * the body winning when a `POST` carries both.
   *
   * @param {object} ctx
   * @returns {Record<string, unknown>}
   */
  function dialogueParams(ctx) {
    const query = ctx && ctx.query && typeof ctx.query === 'object' ? ctx.query : {};
    const body = ctx && ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    return { ...query, ...body };
  }

  /** Copy one already-normalized optional filter into the request bag. */
  function putFilter(target, key, value) {
    if (value !== undefined) target[key] = value;
  }

  /**
   * Workspace-policy inputs shared by every library call.
   *
   * `registeredRoots` is always the server's own list and `env` is the process
   * environment, so an HTTP caller can only narrow its own view.
   *
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function dialoguePolicyOptions(params, ctx = null, { status = false } = {}) {
    /** @type {Record<string, unknown>} */
    const options = { registeredRoots: registeredWorkspaceRoots(), env: process.env };
    const scope = asOptionalText(params.scope);
    const currentWorkspace = asOptionalText(params.currentWorkspace);
    const callerRoots = params.callerRoots === undefined ? undefined : parseAllowRoots(params.callerRoots);
    options.scope = scope ?? (status && currentWorkspace === undefined ? 'allowed' : 'current');
    if (currentWorkspace !== undefined) {
      options.currentWorkspace = currentWorkspace;
      if (!scope || scope === 'current' || scope === 'allowed') {
        await includeHostDialogueRoot(currentWorkspace, options.registeredRoots);
      }
    }
    if (callerRoots !== undefined) options.callerRoots = callerRoots;

    // F0-B opt-in AGY self-proof: add the verified main-control session's own
    // system roots to this call's registered view only. Do not persist them.
    const effectiveScope = (asText(options.scope).trim().toLowerCase() || 'current');
    if (ctx && agySelfWorkspaceAuthEnabled() &&
        (effectiveScope === 'current' || effectiveScope === 'allowed')) {
      const selfRoots = await verifiedAgyCallerWorkspaceRoots(ctx);
      const roots = Array.isArray(options.registeredRoots) ? options.registeredRoots : [];
      for (const root of selfRoots) {
        if (!roots.some((value) => asText(value).trim().toLowerCase() === root.toLowerCase())) {
          roots.push(root);
        }
      }
      options.registeredRoots = roots;
    }
    return options;
  }

  /**
   * Sparse by default (六向回传稀疏模式); `verbose: true` — or
   * `DSH_BRIDGE_VERBOSE_RESPONSE=1` — returns the untouched payload.
   *
   * @param {unknown} body
   * @param {Record<string, unknown>} params
   * @returns {unknown}
   */
  function shapeLibraryBody(body, params) {
    const verbose = isVerboseResponse({ verbose: asOptionalBoolean(params.verbose) === true, env: process.env });
    if (body?.policy?.denied === true && body.policy.code === 'WORKSPACE_SCOPE_DENIED' &&
        asOptionalText(params.currentWorkspace) && params.callerRoots === undefined) {
      body = {
        ...body,
        actionRequired: 'REGISTER_WORKSPACE',
        hint: DIALOGUE_REGISTRATION_HINT,
        ...(hasTrustedConfirmationChannel
          ? { confirmationChannel: trustedConfirmationChannel }
          : {
              confirmationChannel: 'none',
              confirmationCode: 'NO_TRUSTED_CONFIRMATION_CHANNEL',
            }),
      };
    }
    return compactResponse(body, { verbose });
  }

  /** `GET` / `POST /bridge/dialogue-library/list` */
  function missingDialogueWorkspace(request) {
    if (request.scope !== 'current' || request.currentWorkspace) return null;
    return {
      ok: false, code: 'WORKSPACE_UNKNOWN',
      error: 'Provide currentWorkspace for this project or explicitly select scope="allowed" to search authorized workspaces.',
    };
  }

  async function handleDialogueList(ctx) {
    if (!dialogueLibrary) return dialogueUnavailable('list');
    const params = dialogueParams(ctx);
    const request = await dialoguePolicyOptions(params, ctx);
    const missing = missingDialogueWorkspace(request);
    if (missing) return { status: 400, body: missing };
    putFilter(request, 'providers', asOptionalList(params.providers));
    putFilter(request, 'status', asOptionalList(params.status));
    putFilter(request, 'searchableOnly', asOptionalBoolean(params.searchableOnly));
    putFilter(request, 'sinceMs', asOptionalNumber(params.sinceMs));
    putFilter(request, 'untilMs', asOptionalNumber(params.untilMs));
    putFilter(request, 'limit', asOptionalNumber(params.limit));
    putFilter(request, 'cursor', asOptionalText(params.cursor));

    let result;
    try {
      result = await dialogueLibrary.list(request);
    } catch (error) {
      return dialogueFailure('list', error);
    }
    const payload = result && typeof result === 'object' ? result : {};
    return {
      status: payload.ok === false ? libraryFailureStatus(payload) : 200,
      body: shapeLibraryBody(payload, params),
    };
  }

  /** `GET` / `POST /bridge/dialogue-library/search` */
  async function handleDialogueSearch(ctx) {
    if (!dialogueLibrary) return dialogueUnavailable('search');
    const params = dialogueParams(ctx);
    const request = await dialoguePolicyOptions(params, ctx);
    const missing = missingDialogueWorkspace(request);
    if (missing) return { status: 400, body: missing };
    putFilter(request, 'query', asOptionalText(params.query));
    putFilter(request, 'providers', asOptionalList(params.providers));
    putFilter(request, 'sessionIds', asOptionalList(params.sessionIds));
    putFilter(request, 'role', asOptionalText(params.role));
    putFilter(request, 'sinceMs', asOptionalNumber(params.sinceMs));
    putFilter(request, 'untilMs', asOptionalNumber(params.untilMs));
    putFilter(request, 'limit', asOptionalNumber(params.limit));
    putFilter(request, 'cursor', asOptionalText(params.cursor));
    putFilter(request, 'maxMatchesPerSession', asOptionalNumber(params.maxMatchesPerSession));
    putFilter(request, 'caseSensitive', asOptionalBoolean(params.caseSensitive));

    let result;
    try {
      result = await dialogueLibrary.search(request);
    } catch (error) {
      return dialogueFailure('search', error);
    }
    const payload = result && typeof result === 'object' ? result : {};
    return {
      status: payload.ok === false ? libraryFailureStatus(payload) : 200,
      body: shapeLibraryBody(payload, params),
    };
  }

  /** `GET /bridge/dialogue-library/status` */
  async function handleDialogueStatus(ctx) {
    if (!dialogueLibrary) return dialogueUnavailable('status');
    const params = dialogueParams(ctx);
    const jobId = asOptionalText(params.jobId);

    let libraryStatus;
    try {
      libraryStatus = await dialogueLibrary.status(await dialoguePolicyOptions(params, ctx, { status: true }));
    } catch (error) {
      return dialogueFailure('status', error);
    }

    const schedulerStatus =
      dialogueSyncScheduler && typeof dialogueSyncScheduler.getStatus === 'function'
        ? dialogueSyncScheduler.getStatus()
        : null;
    const job =
      jobId !== undefined && dialogueSyncScheduler && typeof dialogueSyncScheduler.getJob === 'function'
        ? dialogueSyncScheduler.getJob(jobId)
        : null;

    const payload = {
      ...(libraryStatus && typeof libraryStatus === 'object' ? libraryStatus : {}),
      scheduler: schedulerStatus,
      ...(jobId === undefined ? {} : { job }),
    };
    return { status: 200, body: shapeLibraryBody(payload, params) };
  }

  /**
   * `POST /bridge/dialogue-library/sync` — `exec` scope only.
   *
   * A sync writes the archive, so it is gated behind `exec` and re-checked here
   * rather than trusted to the route table alone.
   */
  function handleDialogueSync(ctx) {
    if (!scopeSatisfies(ctx.scope, 'exec')) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'INSUFFICIENT_SCOPE',
          error: `POST /bridge/dialogue-library/sync needs the "exec" scope, caller holds "${ctx.scope}"`,
          required: 'exec',
          granted: ctx.scope,
        },
      };
    }
    if (!dialogueSyncScheduler) return dialogueUnavailable('sync');

    const params = dialogueParams(ctx);
    // `force` is recorded, never honoured: it is normalized to a strict boolean
    // and the scheduler drops it for every `api` trigger, so an HTTP caller can
    // never widen a run. Every other field is an explicit opt-in.
    const envelope = dialogueSyncScheduler.triggerSync({
      providers: asOptionalList(params.providers),
      sinceMs: asOptionalNumber(params.sinceMs),
      limit: asOptionalNumber(params.limit),
      concurrency: asOptionalNumber(params.concurrency),
      force: asOptionalBoolean(params.force) === true,
      trigger: 'api',
    });

    const record = envelope && typeof envelope === 'object' ? envelope : {};
    const statusCode = asOptionalNumber(record.statusCode);
    return {
      status: statusCode !== undefined ? statusCode : 202,
      body: shapeLibraryBody(
        { ...record, ok: record.ok !== false, accepted: record.accepted === true },
        params,
      ),
    };
  }

  /** Zero-hop guard: any non-zero depth, including a malformed value, is refused. */
  function hasNonZeroHopDepth(headers, body) {
    const raw = [headers['x-bridge-hop-depth'], body && body.hopDepth];
    for (const candidate of raw) {
      if (candidate === undefined || candidate === null) continue;
      const text = asText(candidate).trim();
      if (text === '') continue;
      const numeric = Number(text);
      if (!(Number.isFinite(numeric) && numeric === 0)) return true;
    }
    return false;
  }

  /* ---------------- P0-E / P0-F: async peer job lifecycle ---------------- */

  /**
   * Unified wait vocabulary for a *task* status. A submitted job is not a
   * finished wait, so `still_running` (the pre-P0-D marker both clients already
   * understand) means "keep polling"; terminal states map onto the P0-D set.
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

  /** The workspace a peer Job is anchored to (never invented by the caller). */
  function peerJobWorkspaceRoot(forwarded) {
    const payload = forwarded && typeof forwarded === 'object' ? forwarded : {};
    const explicit = asText(payload.workspaceRoot).trim() || asText(payload.cwd).trim();
    if (explicit !== '') return explicit;
    const roots = currentWorkspaceRoots();
    return roots.length > 0 ? roots[0] : '';
  }

  /**
   * Peer Job 响应的顶层兼容视图。
   *
   * 不再 `{ ...found }` 盲展开：`found` 是 `{ ok, job, ...job }`，盲展开会把
   * `job` 里的重字段（`statusHistory`、`metadata`、`budgets` …）在顶层与 `job`
   * 内各放一份。这里只保留调用方与现有测试依赖的兼容字段；`job` 由调用方
   * 单独挂在响应上（其中已剥离完整 `prompt`，只留 `promptPreview`）。
   *
   * @param {object} found `jobRuntime.getJob` / `waitJob` 的返回值
   * @returns {object}
   */
  function peerJobTopLevel(found) {
    const job = found && typeof found.job === 'object' && found.job ? found.job : {};
    const pick = (key, fallback = null) => (job[key] === undefined ? fallback : job[key]);
    return {
      ok: true,
      jobId: pick('jobId'),
      requestId: pick('requestId'),
      status: pick('status', 'queued'),
      settled: pick('settled', false),
      // 摘要字段随顶层一起保留，方便调用方不解析 `job` 也能识别是哪一个 prompt；
      // 完整 `prompt` 一律不回传。
      promptPreview: pick('promptPreview'),
      promptSha256: pick('promptSha256'),
      createdAt: pick('createdAt'),
      taskPath: pick('taskPath'),
      resultPath: pick('resultPath'),
      resultBytes: pick('resultBytes'),
      durationMs: pick('durationMs'),
      error: pick('error'),
      notification: pick('notification'),
    };
  }

  /** Idempotency / concurrency violations are 409, everything else 400. */
  function submitFailureStatus(code) {
    if (code === 'IDEMPOTENCY_CONFLICT' || code === 'SESSION_BUSY' || code === 'THREAD_BUSY') return 409;
    return 400;
  }

  /**
   * `{ async: true }` peer request: hand the provider turn to the shared
   * JobRuntime and return a handle immediately. The driver call itself is
   * identical to the synchronous path — only the lifetime moved.
   *
   * @param {object} ctx
   * @param {'agy'|'codex'} provider
   * @param {'consult'|'review'} action
   * @param {object} driver
   * @param {object} forwarded sandbox-locked payload
   * @returns {{status: number, body: object}}
   */
  function submitPeerJob(ctx, provider, action, driver, forwarded) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const workspaceRoot = peerJobWorkspaceRoot(forwarded);
    if (workspaceRoot === '') {
      return { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_ALLOWED', provider } };
    }

    const executionTimeoutSec = Number(forwarded.executionTimeoutSec);
    const rawStall = forwarded.stallTimeoutSec;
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
    } else if (provider === 'codex' || provider === 'agy') {
      budgets.stallTimeoutSec = 240;
    }

    // 异步 Job 的执行预算必须与同步默认值解耦：`codex consult` 的同步默认超时
    // 只有 120s，若原样透传给异步跑，深度思考会被强行掐断。调用方没显式给
    // `timeoutSec` / `timeoutMs` 时，改用 JobRuntime 的执行预算（默认 900s）。
    const effectiveExecutionTimeoutSec =
      budgets.executionTimeoutSec ?? DEFAULT_JOB_BUDGETS.executionTimeoutSec;
    const hasExplicitTimeout = (value) =>
      value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value)) && Number(value) > 0;
    const submitted = jobRuntime.submitJob({
      provider,
      action,
      workspaceRoot,
      sessionKey: asText(forwarded.sessionKey).trim() || asText(body.sessionKey).trim() || undefined,
      threadId: asText(forwarded.threadId).trim() || undefined,
      model: asText(forwarded.model).trim(),
      conversationId: asText(forwarded.conversationId).trim(),
      files: forwarded.files,
      addDirs: forwarded.addDirs,
      requestId: asText(forwarded.requestId).trim() || undefined,
      prompt: asText(forwarded.prompt !== undefined ? forwarded.prompt : forwarded.question),
      metadata: {
        source: 'bridge_peer_async',
        clientId: ctx.clientId,
        callerSessionId: callerFromRequest(ctx, body).callerSessionId,
        action,
        sandboxMode: 'read-only',
        approvalPolicy: 'never',
      },
      // 回包只带 promptPreview / promptSha256；落盘 task.md / meta.json 仍保留原文。
      includePrompt: false,
      ...(Object.keys(budgets).length > 0 ? { budgets } : {}),
      run: async (jobCtx) => {
        let lastEventCount = 0;
        const payload = {
          ...forwarded,
          signal: jobCtx.signal,
          jobId: jobCtx.jobId,
          registerPid: jobCtx.registerPid,
          onProgress: (ev) => {
            if (!ev || typeof ev !== 'object') return;
            // App-server progress reports carry the active turn handle; keep it
            // on the job record so codex_steer can target this exact turn.
            if (typeof jobCtx.registerHandle === 'function') {
              const handle = {};
              const evThreadId = asText(ev.threadId).trim();
              const evTurnId = asText(ev.turnId).trim();
              if (evThreadId !== '') handle.threadId = evThreadId;
              if (evTurnId !== '') handle.turnId = evTurnId;
              if (Object.keys(handle).length > 0) jobCtx.registerHandle(handle);
            }
            const count = Number(ev.eventCount);
            if (Number.isFinite(count) && count > lastEventCount) {
              lastEventCount = count;
              jobCtx.touchActivity(`events:${count}`);
            } else if (typeof ev.stderr === 'string' && ev.stderr.trim() !== '') {
              jobCtx.touchActivity(ev.stderr.trim().slice(0, 120));
            } else if (typeof ev.progress === 'string' && ev.progress.trim() !== '') {
              jobCtx.touchActivity(ev.progress.trim().slice(0, 120));
            }
          },
        };
        delete payload.async;
        if (!hasExplicitTimeout(payload.timeoutSec) && !hasExplicitTimeout(payload.timeoutMs)) {
          payload.timeoutSec = effectiveExecutionTimeoutSec;
        }
        return driver[action](payload);
      },
    });

    if (!submitted || submitted.ok !== true) {
      const code = asText(submitted && submitted.code) || 'SUBMIT_FAILED';
      return {
        status: submitFailureStatus(code),
        body: {
          ...(submitted && typeof submitted === 'object' ? submitted : {}),
          ok: false,
          provider,
          code,
          requestId: asText(submitted && submitted.requestId) || asText(forwarded.requestId) || null,
          error: asText(submitted && submitted.detail) || asText(submitted && submitted.error) || 'async submit failed',
        },
      };
    }

    const taskStatus = asText(submitted.status) || 'queued';
    return {
      status: 200,
      body: {
        ok: true,
        async: true,
        provider,
        action,
        jobId: submitted.jobId,
        requestId: asText(submitted.requestId) || null,
        reused: submitted.reused === true,
        taskStatus,
        waitStatus: waitStatusForTask(taskStatus),
        job: submitted.job,
        resultPath: asText(submitted.resultPath) || null,
      },
    };
  }

  /**
   * `POST /bridge/peer/<provider>/status` — JobRuntime first (async peer jobs),
   * then the pre-P0-E in-driver consult jobs so old handles keep resolving.
   *
   * @param {{body: Record<string, unknown>}} ctx
   * @param {'agy'|'codex'} provider
   * @returns {{status: number, body: object}}
   */
  function peerJobOwnershipDenied(ctx, jobId, provider, caller) {
    let found = null;
    try {
      found = jobRuntime.getJob(jobId, { includePrompt: false });
    } catch {
      found = null;
    }
    if (!found || found.ok !== true) return null;
    const record = found.job && typeof found.job === 'object' ? found.job : found;
    const metadata =
      record.metadata && typeof record.metadata === 'object'
        ? record.metadata
        : found.metadata && typeof found.metadata === 'object'
          ? found.metadata
          : {};
    const ownerClient = asText(metadata.clientId).trim();
    const ownerSession = asText(metadata.callerSessionId).trim();
    const clientMismatch =
      ownerClient !== '' && ownerClient.toLowerCase() !== asText(caller.clientId).trim().toLowerCase();
    const sessionMismatch =
      ownerSession !== '' && ownerSession !== asText(caller.callerSessionId).trim();
    if (!clientMismatch && !sessionMismatch) return null;
    return {
      status: 403,
      body: {
        ok: false,
        code: 'JOB_OWNERSHIP_DENIED',
        provider,
        jobId,
        ...(ownerClient !== '' ? { owner: ownerClient } : {}),
        recoverable: false,
        httpStatus: 403,
        error: `job ${jobId} belongs to another client or session`,
      },
    };
  }

  function handlePeerJobStatus(ctx, provider) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const jobId = asText(body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'JOB_ID_REQUIRED', provider, error: 'jobId is required' },
      };
    }
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const ownerDenied = peerJobOwnershipDenied(ctx, jobId, provider, identity.caller);
    if (ownerDenied) return ownerDenied;

    const found = jobRuntime.getJob(jobId, { includePrompt: false });
    if (found && found.ok === true) {
      const taskStatus = asText(found.status) || 'queued';
      return {
        status: 200,
        body: {
          ...peerJobTopLevel(found),
          provider,
          jobId,
          taskStatus,
          waitStatus: waitStatusForTask(taskStatus),
          job: found.job ?? null,
        },
      };
    }

    const driver = provider === 'codex' ? codexDriver : agyDriver;
    if (driver && typeof driver.getConsultJob === 'function') {
      let job;
      try {
        job = driver.getConsultJob(jobId);
      } catch (error) {
        return {
          status: 500,
          body: {
            ok: false,
            code: asText(error && error.code) || 'CONSULT_JOB_FAILED',
            provider,
            jobId,
            error: error && error.message ? String(error.message) : String(error),
          },
        };
      }
      if (job && job.ok !== false) return { status: 200, body: job };
      if (job && asText(job.code) && asText(job.code) !== 'JOB_NOT_FOUND') {
        return { status: 400, body: job };
      }
    }

    return {
      status: 404,
      body: { ok: false, code: 'JOB_NOT_FOUND', provider, jobId, error: `unknown job: ${jobId}` },
    };
  }

  /**
   * `POST /bridge/peer/<provider>/wait` — one bounded block on a Job, with the
   * P0-D budget surfaced. A timeout here never cancels the job.
   *
   * @param {{body: Record<string, unknown>, clientId?: string}} ctx
   * @param {'agy'|'codex'} provider
   * @returns {Promise<{status: number, body: object}>}
   */
  async function handlePeerJobWait(ctx, provider) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const jobId = asText(body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'JOB_ID_REQUIRED', provider, error: 'jobId is required' },
      };
    }
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const ownerDenied = peerJobOwnershipDenied(ctx, jobId, provider, identity.caller);
    if (ownerDenied) return ownerDenied;

    const caller = asText(body.caller).trim() || ctx.clientId || 'dsh';
    const requestedWaitMs =
      body.timeoutMs !== undefined ? body.timeoutMs : body.waitTimeoutMs;
    // An explicit 0ms budget is "do not park" — never let the default 1s
    // minimum-wait floor turn `codex_wait(timeoutSec: 0)` into a hard 1s wait.
    const requestedWaitNumeric = Number(requestedWaitMs);
    const explicitZeroWaitMs =
      requestedWaitMs !== undefined &&
      requestedWaitMs !== null &&
      requestedWaitMs !== '' &&
      Number.isFinite(requestedWaitNumeric) &&
      requestedWaitNumeric === 0;
    const explicitZeroWaitSec =
      (requestedWaitMs === undefined || requestedWaitMs === null) &&
      body.timeoutSec !== undefined &&
      body.timeoutSec !== null &&
      body.timeoutSec !== '' &&
      Number.isFinite(Number(body.timeoutSec)) &&
      Number(body.timeoutSec) === 0;
    const budget = computeEffectiveWaitBudget({
      caller,
      ...(explicitZeroWaitMs || explicitZeroWaitSec ? { minWaitMs: 0 } : {}),
      ...(requestedWaitMs !== undefined && requestedWaitMs !== null
        ? { requestedWaitMs }
        : body.timeoutSec !== undefined
          ? { requestedWaitSec: body.timeoutSec }
          : {}),
    });

    let waited;
    try {
      waited = await jobRuntime.waitJob(jobId, {
        timeoutMs: budget.effectiveWaitMs,
        includePrompt: false,
      });
    } catch (error) {
      return {
        status: 500,
        body: {
          ok: false,
          code: asText(error && error.code) || 'JOB_WAIT_FAILED',
          provider,
          jobId,
          error: error && error.message ? String(error.message) : String(error),
        },
      };
    }

    if (!waited || waited.ok !== true) {
      const code = asText(waited && waited.code) || 'JOB_WAIT_FAILED';
      return {
        status: code === 'JOB_NOT_FOUND' ? 404 : 400,
        body: { ...(waited && typeof waited === 'object' ? waited : {}), ok: false, provider, jobId, code },
      };
    }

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

    return {
      status: 200,
      body: {
        ...peerJobTopLevel(waited),
        provider,
        jobId,
        job: waited.job ?? null,
        waitStatus: outcome.waitStatus,
        taskStatus: outcome.taskStatus,
        requestedWaitMs: budget.requestedWaitMs,
        effectiveWaitMs: budget.effectiveWaitMs,
        clamped: budget.clamped,
        clampReason: budget.clampReason,
        isNormalTimeout: outcome.isNormalTimeout,
      },
    };
  }

  /**
   * `POST /bridge/peer/codex/steer` — steer the active turn of a running codex
   * consult/review job. The request body is strictly `{ jobId, text }`: any
   * sandbox / approval / model / threadId override is a 400, never forwarded.
   * The active-job table decides existence, ownership and status; the driver
   * call receives a handle hard-locked to read-only + approval=never.
   *
   * @param {{body: Record<string, unknown>, clientId?: string}} ctx
   * @param {'codex'} provider
   * @returns {Promise<{status: number, body: object}>}
   */
  async function handlePeerJobSteer(ctx, provider) {
    const body =
      ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body)
        ? /** @type {Record<string, unknown>} */ (ctx.body)
        : {};

    for (const key of Object.keys(body)) {
      if (STEER_ALLOWED_KEYS.includes(key)) continue;
      const forbidden = STEER_FORBIDDEN_OVERRIDE_KEYS.includes(key);
      return {
        status: 400,
        body: {
          ok: false,
          code: forbidden ? 'STEER_OVERRIDE_FORBIDDEN' : 'UNEXPECTED_PARAMETER',
          provider,
          parameter: key,
          error: forbidden
            ? `steer cannot override ${key}; the active turn keeps its read-only/never policy`
            : `codex_steer only accepts jobId and text (got: ${key})`,
        },
      };
    }

    const jobId = asText(body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'JOB_ID_REQUIRED', provider, error: 'jobId is required' },
      };
    }
    const text = asText(body.text);
    if (text.trim() === '') {
      return {
        status: 400,
        body: { ok: false, code: 'TEXT_REQUIRED', provider, jobId, error: 'text is required' },
      };
    }
    const steerIdentity = requireCallerSession(ctx, body);
    if (!steerIdentity.ok) return steerIdentity.outcome;

    // Active-job table: existence, provider/action, ownership and status.
    let active = null;
    if (jobRuntime && typeof jobRuntime.getActiveJob === 'function') {
      active = jobRuntime.getActiveJob(jobId);
    } else if (jobRuntime && typeof jobRuntime.getJob === 'function') {
      const found = jobRuntime.getJob(jobId, { includePrompt: false });
      if (found && found.ok === true && !TERMINAL_JOB_STATUSES.includes(asText(found.status))) {
        const metadata = found.metadata && typeof found.metadata === 'object' ? found.metadata : {};
        active = {
          ok: true,
          jobId,
          provider: found.provider,
          action: found.action,
          status: found.status,
          clientId: metadata.clientId ?? null,
          metadata,
          threadId: found.threadId ?? null,
          handle: null,
        };
      }
    }
    if (!active || active.ok !== true) {
      return {
        status: 404,
        body: {
          ok: false,
          code: 'NO_ACTIVE_TURN',
          provider,
          jobId,
          error: `no active job to steer: ${jobId}`,
        },
      };
    }
    if (asText(active.provider).trim().toLowerCase() !== provider) {
      return {
        status: 404,
        body: {
          ok: false,
          code: 'NO_ACTIVE_TURN',
          provider,
          jobId,
          error: `active job ${jobId} does not belong to ${provider}`,
        },
      };
    }
    const action = asText(active.action).trim().toLowerCase();
    if (action !== 'consult' && action !== 'review') {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'NO_ACTIVE_TURN',
          provider,
          jobId,
          error: `active job ${jobId} is not a steerable consult/review turn`,
        },
      };
    }
    const activeMeta =
      active.metadata && typeof active.metadata === 'object' ? active.metadata : {};
    const owner = asText(
      active.clientId || active.owner || active.ownerClientId || activeMeta.clientId,
    ).trim();
    const ownerSession = asText(activeMeta.callerSessionId).trim();
    const stealByClient =
      owner !== '' && asText(ctx.clientId).trim() !== '' && owner !== asText(ctx.clientId).trim();
    const stealBySession =
      ownerSession !== '' && ownerSession !== asText(steerIdentity.caller.callerSessionId).trim();
    if (stealByClient || stealBySession) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'JOB_OWNERSHIP_DENIED',
          provider,
          jobId,
          owner,
          error: `job ${jobId} belongs to another client or session`,
        },
      };
    }

    const driver = codexDriver;
    if (!driver || typeof driver.steer !== 'function') {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'PEER_UNAVAILABLE',
          provider,
          error: `${provider} driver is not attached to this bridge`,
        },
      };
    }

    const rawHandle =
      active.handle && typeof active.handle === 'object' && !Array.isArray(active.handle) ? active.handle : {};
    const threadId = asText(rawHandle.threadId).trim() || asText(active.threadId).trim();
    const turnId = asText(rawHandle.turnId).trim();
    // Caller input is never spread into the driver call. The handle carries the
    // hard-locked posture so even an extensible driver sees read-only/never.
    const handle = {
      jobId,
      status: 'running',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      headlessDenyOnAsk: true,
    };
    if (threadId !== '') handle.threadId = threadId;
    if (turnId !== '') handle.turnId = turnId;

    let result;
    try {
      result = await driver.steer(handle, text);
    } catch (error) {
      return {
        status: 500,
        body: {
          ok: false,
          code: asText(error && error.code) || 'STEER_FAILED',
          provider,
          jobId,
          error: error && error.message ? String(error.message) : String(error),
        },
      };
    }

    if (!result || typeof result !== 'object') {
      return {
        status: 500,
        body: { ok: false, code: 'STEER_FAILED', provider, jobId, error: 'driver returned no steer result' },
      };
    }
    if (result.ok !== true) {
      const code = asText(result.code) || 'STEER_FAILED';
      const status =
        code === 'NO_ACTIVE_TURN'
          ? 409
          : code === 'TRANSPORT_UNSUPPORTED'
            ? 501
            : code === 'STEER_OVERRIDE_FORBIDDEN' || code === 'TEXT_REQUIRED'
              ? 400
              : 400;
      return {
        status,
        body: { ...result, ok: false, provider, jobId, code },
      };
    }
    return {
      status: 200,
      body: {
        ...result,
        ok: true,
        provider,
        jobId,
        sandboxMode: 'read-only',
        approvalPolicy: 'never',
      },
    };
  }

  /**
   * `POST /bridge/peer/<provider>/cancel` — abort the job, kill only the PIDs it
   * registered, persist `cancelled` and release the session/thread locks.
   *
   * @param {{body: Record<string, unknown>}} ctx
   * @param {'agy'|'codex'} provider
   * @returns {{status: number, body: object}}
   */
  function handlePeerJobCancel(ctx, provider) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const jobId = asText(body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'JOB_ID_REQUIRED', provider, error: 'jobId is required' },
      };
    }
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const ownerDenied = peerJobOwnershipDenied(ctx, jobId, provider, identity.caller);
    if (ownerDenied) return ownerDenied;

    const result = jobRuntime.cancelJob(jobId, {
      reason: asText(body.reason).trim() || `${provider}_peer_cancel`,
    });

    if (!result || result.ok !== true) {
      const code = asText(result && result.code) || 'CANCEL_FAILED';
      return {
        status: code === 'JOB_NOT_FOUND' ? 404 : 400,
        body: { ...(result && typeof result === 'object' ? result : {}), ok: false, provider, jobId, code },
      };
    }

    const taskStatus = asText(result.status) || 'cancelled';
    return {
      status: 200,
      body: {
        ...result,
        provider,
        jobId,
        taskStatus,
        waitStatus: waitStatusForTask(taskStatus),
      },
    };
  }

  async function handlePeer(ctx, provider, action) {
    if (hasNonZeroHopDepth(ctx.headers, ctx.body)) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'RECURSIVE_CONSULT_DENIED',
          provider,
          error: 'recursive peer consult denied: hopDepth must be 0',
        },
      };
    }

    const identity = requireCallerSession(ctx, ctx.body);
    if (!identity.ok) return identity.outcome;
    const peerCaller = identity.caller;

    const driver = provider === 'codex' ? codexDriver : agyDriver;
    if (!driver || typeof driver[action] !== 'function') {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'PEER_UNAVAILABLE',
          provider,
          error: `${provider} driver is not attached to this bridge`,
        },
      };
    }

    // P2: a consult `jobId` is a read-only handle lookup, not a new provider turn.
    // Short-circuiting here keeps the async consult contract on the existing
    // `/bridge/peer/codex/consult` route (no new tool name, no hook whitelist churn).
    if (provider === 'codex' && action === 'consult') {
      const jobId = asText(ctx.body && ctx.body.jobId).trim();
      if (jobId !== '') {
        if (typeof driver.getConsultJob !== 'function') {
          return {
            status: 501,
            body: {
              ok: false,
              code: 'CONSULT_JOB_UNAVAILABLE',
              provider,
              error: `${provider} driver cannot report consult jobs`,
            },
          };
        }
        let job;
        try {
          job = driver.getConsultJob(jobId);
        } catch (error) {
          return {
            status: 500,
            body: {
              ok: false,
              code: asText(error && error.code) || 'CONSULT_JOB_FAILED',
              provider,
              error: error && error.message ? String(error.message) : String(error),
            },
          };
        }
        if (!job || job.ok === false) {
          const notFound = !job || job.code === 'JOB_NOT_FOUND';
          return {
            status: notFound ? 404 : 400,
            body: job || {
              ok: false,
              code: 'CONSULT_JOB_NOT_FOUND',
              provider,
              jobId,
              error: `unknown consult job: ${jobId}`,
            },
          };
        }
        return { status: 200, body: job };
      }
    }

    // Server-side hard lock: the caller cannot widen the sandbox, cannot approve,
    // and cannot forward a hop counter into the driver.
    const forwarded = { ...ctx.body, sandboxMode: 'read-only', approvalPolicy: 'never', headlessDenyOnAsk: true };
    if (
      action === 'consult' &&
      (forwarded.prompt === undefined || forwarded.prompt === null) &&
      typeof forwarded.question === 'string'
    ) {
      forwarded.prompt = forwarded.question;
    }
    delete forwarded.hopDepth;
    delete forwarded.execTicket;
    delete forwarded.extraArgs;
    delete forwarded.addDirs;
    delete forwarded.ignoreUserConfig;
    delete forwarded.engine;

    const requestedCwd = asText(forwarded.cwd).trim();
    const requestedWorkspace = asText(forwarded.workspaceRoot).trim();
    const requestedTarget = requestedCwd || requestedWorkspace;
    const sameRootKey = (a, b) =>
      store.normalizeWorkspaceKey(a) === store.normalizeWorkspaceKey(b);
    if (requestedCwd !== '' && requestedWorkspace !== '' && !sameRootKey(requestedCwd, requestedWorkspace)) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'WORKSPACE_NOT_ALLOWED',
          provider,
          error: 'cwd and workspaceRoot must point to the same workspace',
        },
      };
    }

    syncWorkspacePolicyRoots();
    let policyReadOk = false;
    let hostReadRoot = '';
    if (requestedTarget !== '') {
      const verdict = authorizeWorkspacePolicy('read', {
        cwd: requestedCwd || undefined,
        workspaceRoot: requestedWorkspace || undefined,
        targetPath: requestedTarget,
        caller: peerCaller,
      });
      policyReadOk = verdict.ok === true;
      if (!policyReadOk) {
        if (
          path.isAbsolute(requestedTarget) &&
          !isSensitiveCredentialPath(requestedTarget) &&
          !isUncPath(requestedTarget) &&
          hostAdapter &&
          typeof hostAdapter.ensureWorkspace === 'function'
        ) {
          let hit = null;
          try {
            hit = await hostAdapter.ensureWorkspace(requestedTarget, { autoRegister: false, awaitRegistry: true });
          } catch {
            hit = null;
          }
          if (
            hit &&
            hit.source === 'host' &&
            asText(hit.workspaceRoot).trim() !== '' &&
            sameRootKey(hit.workspaceRoot, requestedTarget)
          ) {
            hostReadRoot = asText(hit.workspaceRoot).trim();
          }
        }
        if (hostReadRoot === '') {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'WORKSPACE_NOT_ALLOWED',
              provider,
              error:
                'Use a registered workspace root or omit cwd for a text-only consultation.',
            },
          };
        }
      }
    }

    if (provider === 'codex') {
      // Never trust forged internal flags from the request body.
      delete forwarded._isolatedTextConsult;
      delete forwarded._trustedNonGitConsult;
      const hasFiles = Array.isArray(forwarded.files)
        ? forwarded.files.length > 0
        : forwarded.files !== undefined && forwarded.files !== null;
      const hasThreadId = asText(forwarded.threadId).trim() !== '';
      if (requestedTarget !== '') {
        forwarded.cwd = policyReadOk ? requestedTarget : hostReadRoot;
        if (hostReadRoot !== '') forwarded.workspaceRoot = hostReadRoot;
        if (hostReadRoot !== '' || !policyReadOk) forwarded._trustedNonGitConsult = true;
      } else if (!hasFiles && !hasThreadId) {
        // Text-only consults run in an isolated empty dir with --skip-git-repo-check.
        isolatedCodexRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), 'tri-codex-'));
        forwarded.cwd = isolatedCodexRoot;
        forwarded._isolatedTextConsult = true;
      } else {
        const roots = currentWorkspaceRoots();
        let fallback = roots[0] || '';
        if (fallback === '' && hostAdapter && typeof hostAdapter.ensureWorkspace === 'function' && discoveryDir !== '') {
          try {
            const hit = await hostAdapter.ensureWorkspace(discoveryDir, { autoRegister: false, awaitRegistry: true });
            if (hit?.source === 'host' && asText(hit.workspaceRoot).trim() !== '') {
              fallback = asText(hit.workspaceRoot).trim();
            }
          } catch {
            /* fall through */
          }
        }
        if (fallback === '') {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'WORKSPACE_NOT_ALLOWED',
              provider,
              error: 'no read-authorized workspace is available for this consult',
            },
          };
        }
        forwarded.cwd = fallback;
        forwarded._trustedNonGitConsult = true;
      }
    }

    if (action === 'review' && (forwarded.requirementText || forwarded.diffText)) {
      forwarded.prompt = [
        asText(forwarded.prompt).trim() || 'Review the supplied material for concrete defects.',
        forwarded.requirementText && 'Requirements:\n' + asText(forwarded.requirementText),
        forwarded.diffText && 'Diff:\n' + asText(forwarded.diffText),
      ].filter(Boolean).join('\n\n');
    }

    if (provider === 'agy') {
      let root = '';
      if (requestedTarget !== '') {
        root = policyReadOk ? requestedTarget : hostReadRoot;
      } else {
        const roots = currentWorkspaceRoots();
        const hasReadInputs =
          (Array.isArray(forwarded.files) && forwarded.files.length > 0) ||
          (forwarded.files !== undefined && forwarded.files !== null && !Array.isArray(forwarded.files)) ||
          asText(forwarded.conversationId).trim() !== '';
        if (!hasReadInputs && (action === 'consult' || asText(forwarded.prompt).trim() || action === 'review')) {
          isolatedAgyRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), 'tri-agy-'));
          root = isolatedAgyRoot;
        } else if (roots.length > 0) {
          root = roots[0];
        } else if (hostAdapter && typeof hostAdapter.ensureWorkspace === 'function' && discoveryDir !== '') {
          try {
            const hit = await hostAdapter.ensureWorkspace(discoveryDir, { autoRegister: false, awaitRegistry: true });
            if (hit?.source === 'host' && asText(hit.workspaceRoot).trim() !== '') {
              root = asText(hit.workspaceRoot).trim();
            }
          } catch {
            root = '';
          }
        }
      }
      if (root === '') {
        return {
          status: 403,
          body: {
            ok: false,
            code: 'WORKSPACE_NOT_ALLOWED',
            provider,
            error: 'Use a registered workspace root or omit cwd for a text-only consultation.',
          },
        };
      }
      forwarded.cwd = root;
      forwarded.workspaceRoot = root;
    }

    // P0-E/P0-F: an explicit `async: true` moves this exact turn onto the shared
    // Job runtime. Omitting the flag keeps the synchronous path byte-for-byte.
    if (ctx.body && ctx.body.async === true) {
      return submitPeerJob(ctx, provider, action, driver, forwarded);
    }

    try {
      const result = await driver[action](forwarded);
      if (result && result.ok === false && result.code === 'PEER_UNAVAILABLE') {
        return {
          status: 503,
          body: { ok: false, code: 'PEER_UNAVAILABLE', provider, error: asText(result.error) },
        };
      }
      return { status: 200, body: result === undefined ? { ok: true, provider } : result };
    } catch (error) {
      const code = asText(error && error.code) || 'PEER_FAILURE';
      if (code === 'PEER_UNAVAILABLE') {
        return { status: 503, body: { ok: false, code: 'PEER_UNAVAILABLE', provider } };
      }
      return {
        status: 500,
        body: {
          ok: false,
          code,
          provider,
          error: error && error.message ? String(error.message) : String(error),
        },
      };
    }
  }

  /**
   * `POST /bridge/peer/codex/status` — kept as the codex-facing entry point.
   *
   * Consult-scope only (the route table enforces it): the payload is a job view,
   * never a provider turn, so no zero-hop/sandbox lock is needed here.
   *
   * @param {{body: Record<string, unknown>}} ctx
   * @returns {{status: number, body: object}}
   */
  function handlePeerStatus(ctx) {
    return handlePeerJobStatus(ctx, 'codex');
  }

  function readExecTicket(ctx) {
    const headerTicket = asText(ctx.headers['x-exec-ticket']).trim();
    if (headerTicket !== '') return headerTicket;
    return asText(ctx.body.execTicket).trim();
  }

  /** Exec job ownership: clientId + callerSessionId, recorded at async submit. */
  const execJobOwners = new Map();

  function rememberExecJobOwner(jobId, caller) {
    const id = asText(jobId).trim();
    if (id === '') return;
    execJobOwners.set(id, {
      clientId: asText(caller?.clientId).trim(),
      callerSessionId: asText(caller?.callerSessionId).trim(),
    });
    while (execJobOwners.size > 4096) {
      const first = execJobOwners.keys().next().value;
      if (first === undefined) break;
      execJobOwners.delete(first);
    }
  }

  function checkExecJobOwner(jobId, caller, provider = 'dsh') {
    const owner = execJobOwners.get(asText(jobId).trim());
    if (!owner) return null;
    const clientMismatch =
      asText(owner.clientId).trim() !== '' &&
      asText(owner.clientId).trim().toLowerCase() !== asText(caller?.clientId).trim().toLowerCase();
    const sessionMismatch =
      asText(owner.callerSessionId).trim() !== '' &&
      asText(owner.callerSessionId).trim() !== asText(caller?.callerSessionId).trim();
    if (!clientMismatch && !sessionMismatch) return null;
    return {
      status: 403,
      body: {
        ok: false,
        code: 'JOB_OWNERSHIP_DENIED',
        provider,
        jobId: asText(jobId).trim(),
        owner: owner.clientId,
        recoverable: false,
        httpStatus: 403,
        error: `job ${jobId} belongs to another client or session`,
      },
    };
  }

  function execPolicyFailure(verdict, requestedRoot) {
    const originalCode = asText(verdict && verdict.code) || 'WORKSPACE_NOT_ALLOWED';
    const credential = originalCode === 'CREDENTIAL_PATH_DENIED';
    const workspaceDenied =
      originalCode === 'WORKSPACE_UNREGISTERED' ||
      originalCode === 'PATH_OUTSIDE_WORKSPACE' ||
      originalCode === 'CROSS_DRIVE_DENIED' ||
      originalCode === 'WORKSPACE_SCOPE_MISMATCH' ||
      originalCode === 'INVALID_PATH';
    const code = workspaceDenied ? 'WORKSPACE_NOT_ALLOWED' : originalCode;
    const body = {
      ...(verdict && typeof verdict === 'object' ? verdict : {}),
      ok: false,
      code,
      policyCode: originalCode,
      recoverable: credential ? false : true,
      httpStatus: 403,
      error:
        code === 'WORKSPACE_NOT_ALLOWED'
          ? hasTrustedConfirmationChannel
            ? 'workspace is not registered/authorized; use a registered workspace root or confirm in the host UI'
            : 'workspace is not registered/authorized; register it in DSH or use a registered workspace root (no trusted host confirmation channel is connected)'
          : asText(verdict && (verdict.error || verdict.reason)) || code,
    };
    if (code === 'WORKSPACE_NOT_ALLOWED') {
      body.confirmationChannel = hasTrustedConfirmationChannel ? trustedConfirmationChannel : 'none';
      if (!hasTrustedConfirmationChannel) {
        body.confirmationCode = 'NO_TRUSTED_CONFIRMATION_CHANNEL';
        body.hint =
          'No trusted DSH host UI confirmation channel is connected. Register this workspace root in DSH or use a registered workspace root instead of waiting for a host-window prompt.';
      } else {
        const candidateRoot = asText(requestedRoot).trim();
        if (candidateRoot !== '' && path.isAbsolute(candidateRoot)) {
          const challengeInput = {
            bootId,
            clientId: ctxClientIdHolder.value,
            callerSessionId: ctxCallerHolder.value,
            permission: 'exec',
            scope: WORKSPACE_POLICY_SCOPES.SESSION_EXEC,
            workspaceRoot: path.resolve(candidateRoot),
            meta: { surface: 'exec', workspaceRoot: path.resolve(candidateRoot) },
          };
          const challenge = workspacePolicy.issueChallenge(challengeInput);
          if (challenge.ok === true) {
            body.challengeId = challenge.challengeId;
            body.actionRequired = 'CONFIRM_IN_HOST_UI';
            body.permission = 'exec';
            body.workspaceRoot = challenge.workspaceRoot;
            body.grantModes = [];
            body.hint = 'Confirm this session exec access in the host UI.';
          }
        }
      }
    }
    return { status: 403, body };
  }

  // Small per-request holders let execPolicyFailure attach challenge identity
  // without threading ctx/caller through every call site.
  const ctxClientIdHolder = { value: '' };
  const ctxCallerHolder = { value: '' };

  async function handleExecStatus(ctx) {
    const identity = requireCallerSession(ctx);
    if (!identity.ok) return identity.outcome;
    const caller = identity.caller;
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const jobId = asText(body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'EXEC_JOB_ID_REQUIRED', jobId: null, error: 'jobId is required' },
      };
    }
    const denied = checkExecJobOwner(jobId, caller, 'dsh');
    if (denied) return denied;
    const result = await engine.exec({
      jobId,
      ...(body.waitTimeoutMs !== undefined && body.waitTimeoutMs !== null
        ? { waitTimeoutMs: body.waitTimeoutMs }
        : {}),
      ...(asText(body.action).trim() !== '' ? { action: asText(body.action).trim() } : {}),
    });
    if (result && result.ok === false && result.code === 'EXEC_JOB_NOT_FOUND') {
      return { status: 404, body: result };
    }
    if (!result || result.ok !== true) {
      const code = asText(result && result.code) || 'EXEC_STATUS_FAILED';
      return {
        status: 400,
        body: { ...(result && typeof result === 'object' ? result : {}), ok: false, code, jobId },
      };
    }
    return { status: 200, body: { ...result, ok: true, jobId } };
  }

  async function handleExec(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const caller = identity.caller;

    // Read-only status lookup: never consumes a ticket and never needs exec policy.
    if (asText(body.jobId).trim() !== '') {
      return handleExecStatus(ctx);
    }

    if (requireServerTicket) {
      const verdict = ticketManager.verifyAndConsume(readExecTicket(ctx), { scope: 'exec' });
      if (!verdict || verdict.ok !== true) {
        return {
          status: 403,
          body: {
            ok: false,
            code: 'EXEC_TICKET_REQUIRED',
            error: asText(verdict && verdict.reason) || 'a valid one-shot exec ticket is required',
            recoverable: true,
            httpStatus: 403,
          },
        };
      }
    }

    const requestedCwd = asText(body.cwd).trim();
    const requestedWorkspaceRoot = asText(body.workspaceRoot).trim();
    const requestedRoot = requestedWorkspaceRoot || requestedCwd;
    const targetPath = body.file
      ? path.isAbsolute(asText(body.file).trim())
        ? asText(body.file).trim()
        : path.resolve(requestedCwd || requestedWorkspaceRoot || '.', asText(body.file).trim())
      : requestedCwd || requestedWorkspaceRoot;
    const policyVerdict = await authorizeWorkspaceOnFirstUse({
      cwd: requestedCwd || undefined,
      workspaceRoot: requestedWorkspaceRoot || undefined,
      targetPath: targetPath || undefined,
      caller,
    }, ctx);
    if (policyVerdict.ok !== true) {
      ctxClientIdHolder.value = ctx.clientId;
      ctxCallerHolder.value = caller.callerSessionId;
      return execPolicyFailure(policyVerdict, requestedRoot || targetPath);
    }

    const roots = [];
    const seenRoots = new Set();
    const pushRoot = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = typeof store.normalizeWorkspaceKey === 'function'
        ? store.normalizeWorkspaceKey(value)
        : value.toLowerCase();
      if (seenRoots.has(key)) return;
      seenRoots.add(key);
      roots.push(value);
    };
    for (const root of currentWorkspaceRoots()) pushRoot(root);
    for (const lease of workspacePolicy.leases.values()) {
      if (!lease || lease.type !== 'exec' || lease.bootId !== bootId) continue;
      if (lease.expiresAt <= Date.now()) continue;
      if (lease.clientId !== caller.clientId || lease.callerSessionId !== caller.callerSessionId) continue;
      pushRoot(lease.workspaceRoot);
    }

    if (typeof engine.setAllowedWorkspaces === 'function') {
      try {
        engine.setAllowedWorkspaces(roots);
      } catch {
        /* keep the engine's existing roots if the setter rejects a malformed list */
      }
    }

    const request = {
      file: body.file,
      command: body.command,
      args: body.args,
      cwd: body.cwd,
      workspaceRoot: body.workspaceRoot,
      interpreter: body.interpreter,
      timeoutMs: body.timeoutMs,
      timeoutSec: body.timeoutSec,
      maxOutputChars: body.maxOutputChars,
      env: body.env,
      taskId: body.taskId,
      ...(body.async === true ? { async: true } : {}),
      ...(body.waitTimeoutMs !== undefined && body.waitTimeoutMs !== null
        ? { waitTimeoutMs: body.waitTimeoutMs }
        : {}),
      ...(asText(body.action).trim() !== '' ? { action: asText(body.action).trim() } : {}),
      allowedWorkspaces: roots,
    };

    const result = await engine.exec(request);
    if (body.async === true && result && result.ok === true && asText(result.jobId).trim() !== '') {
      rememberExecJobOwner(result.jobId, caller);
    }
    if (result && result.ok === false && result.code === 'EXEC_JOB_NOT_FOUND') {
      return { status: 404, body: result };
    }
    if (
      result &&
      result.ok === false &&
      result.code === 'EXEC_FAILED' &&
      typeof result.exitCode === 'number' &&
      result.timedOut !== true
    ) {
      return { status: 200, body: { ...result, commandFailed: true } };
    }
    if (result && result.ok === false) {
      const code = asText(result.code);
      if (
        code === 'CREDENTIAL_PATH_DENIED' ||
        code === 'WORKSPACE_NOT_ALLOWED' ||
        code === 'PATH_OUTSIDE_WORKSPACE' ||
        code === 'UNC_PATH_DENIED' ||
        code === 'CROSS_DRIVE_DENIED' ||
        code === 'DEVICE_PATH_DENIED' ||
        code === 'SENSITIVE_PATH_DENIED'
      ) {
        const credential = code === 'CREDENTIAL_PATH_DENIED';
        return {
          status: 403,
          body: {
            ...result,
            ok: false,
            code: credential ? 'CREDENTIAL_PATH_DENIED' : 'WORKSPACE_NOT_ALLOWED',
            ...(code !== 'CREDENTIAL_PATH_DENIED' ? { policyCode: code } : {}),
            recoverable: !credential,
            httpStatus: 403,
          },
        };
      }
    }
    return { status: result && result.ok === true ? 200 : 400, body: result };
  }

  /** SHA-256 fingerprint of every create-session parameter that changes identity. */
  function sessionCreateFingerprint(clientId, body) {
    const rawRoot = asText(body.workspaceRoot).trim() || asText(body.cwd).trim();
    const workspaceKey =
      typeof store.normalizeWorkspaceKey === 'function'
        ? store.normalizeWorkspaceKey(rawRoot)
        : rawRoot.replace(/\\/g, '/').toLowerCase();
    const material = {
      clientId: asText(clientId).trim().toLowerCase(),
      workspaceRoot: workspaceKey,
      title: asText(body.title),
      prompt: asText(body.prompt),
      threadOrConvId: asText(body.threadOrConvId).trim(),
      sessionId: asText(body.sessionId).trim(),
    };
    return crypto.createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex');
  }

  function readSessionCreateIdempotency(requestId) {
    if (typeof store.getSessionCreateIdempotency === 'function') {
      return store.getSessionCreateIdempotency(requestId);
    }
    return fallbackSessionCreateIdempotency.get(requestId) || null;
  }

  function writeSessionCreateIdempotency(requestId, record) {
    if (typeof store.setSessionCreateIdempotency === 'function') {
      return store.setSessionCreateIdempotency(requestId, record);
    }
    fallbackSessionCreateIdempotency.set(requestId, record);
    return record;
  }

  async function recoverDshSession(ctx, id, caller) {
    return hostAdapter?.recoverManagedSession?.(id, ctx.clientId, root =>
      authorizeWorkspacePolicy('exec', { workspaceRoot: root, targetPath: root, caller }).ok === true);
  }

  async function handleSessionCreate(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const requestedCwd = asText(body.cwd).trim();
    const requestedWorkspaceRoot = asText(body.workspaceRoot).trim();
    const requestedRoot = requestedWorkspaceRoot || requestedCwd;
    const registerOnly = ctx.pathname === '/bridge/workspace/register' || body.registerWorkspaceOnly === true;
    if (registerOnly && (!requestedRoot || !path.isAbsolute(requestedRoot))) {
      return { status: 400, body: { ok: false, code: 'WORKSPACE_REQUIRED', error: 'An absolute workspaceRoot is required' } };
    }
    if (requestedRoot !== '') {
      const verdict = await authorizeWorkspaceOnFirstUse({
        cwd: requestedCwd || undefined,
        workspaceRoot: requestedWorkspaceRoot || undefined,
        targetPath: requestedRoot,
        caller: identity.caller,
      }, ctx);
      if (verdict.ok !== true) {
        if (verdict.code === 'WORKSPACE_AMBIGUOUS' || verdict.code === 'WORKSPACE_LOOKUP_FAILED') {
          return { status: 403, body: { ...verdict, recoverable: true, httpStatus: 403 } };
        }
        return {
          status: 403,
          body: {
            ok: false,
            code: 'WORKSPACE_NOT_ALLOWED',
            policyCode: asText(verdict.code),
            recoverable: true,
            httpStatus: 403,
            error: 'workspace is not registered/authorized; register it explicitly before creating a session',
          },
        };
      }
    }
    if (registerOnly) {
      return { status: 200, body: { ok: true, registered: true, workspaceRoot: requestedRoot, sessionCreated: false } };
    }
    const payload = {
      cwd: body.cwd,
      workspaceRoot: body.workspaceRoot,
      clientId: ctx.clientId,
      threadOrConvId: body.threadOrConvId,
      sourceConversationId: identity.caller.callerSessionId,
      sessionId: body.sessionId,
      title: body.title,
      prompt: body.prompt,
    };
    const requestId = asText(body.requestId).trim();
    const fingerprint = sessionCreateFingerprint(ctx.clientId, body);
    const rawWaitTimeoutSec = Number(body.waitTimeoutSec);
    const requestedWaitSec =
      Number.isFinite(rawWaitTimeoutSec) && rawWaitTimeoutSec > 0 ? rawWaitTimeoutSec : 0;
    const effectiveWaitSec = Math.min(150, requestedWaitSec);
    const waitClamped = requestedWaitSec > 150;

    // Share only creation and prompt delivery. Each caller owns its wait budget and receipt.
    const create = async () => {
      if (payload.sessionId) {
        const denied = await recoverDshSession(ctx, payload.sessionId, identity.caller);
        if (denied) return denied;
      }
      return hostAdapter && typeof hostAdapter.createSession === 'function'
        ? hostAdapter.createSession(payload)
        : store.createSession(payload);
    };
    const existing = requestId && (pendingSessionCreates.get(requestId) || readSessionCreateIdempotency(requestId));
    let baseResult;
    let idempotentHit = false;
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          status: 409,
          body: {
            ok: false,
            code: 'IDEMPOTENCY_CONFLICT',
            error: `requestId ${requestId} was already used with different parameters`,
            requestId,
          },
        };
      }
      baseResult = existing.pending
        ? await existing.pending
        : { ...existing.baseResult, ok: true, sessionId: existing.sessionId };
      idempotentHit = baseResult?.ok === true;
    } else if (requestId) {
      const pending = Promise.resolve().then(create);
      pendingSessionCreates.set(requestId, { fingerprint, pending });
      try {
        baseResult = await pending;
        const sessionId = asText(baseResult?.sessionId).trim();
        if (baseResult?.ok === true && sessionId) {
          writeSessionCreateIdempotency(requestId, { fingerprint, sessionId, baseResult, createdAt: Date.now() });
        }
      } finally {
        pendingSessionCreates.delete(requestId);
      }
    } else {
      baseResult = await create();
    }

    const sessionId = asText(baseResult && baseResult.sessionId).trim();
    const promptText = asText(body.prompt);
    const shouldWait =
      effectiveWaitSec > 0 &&
      promptText.trim() !== '' &&
      baseResult &&
      baseResult.ok === true &&
      baseResult.promptSent !== false &&
      sessionId !== '';

    if (!shouldWait) {
      const response = idempotentHit
        ? { ...baseResult, reused: true, idempotentHit: true, sessionId }
        : baseResult;
      return { status: baseResult && baseResult.ok === false ? 400 : 200, body: response };
    }

    // 3) Optional synchronous wait on the created (or reused) session.
    const waitStartedAt = Date.now();
    const waitResult = await store.waitForActivity({
      sessionId,
      sinceSeq: baseResult.baselineSinceSeq ?? 0,
      timeoutMs: effectiveWaitSec * 1000,
      waitMode: body.waitMode,
      messagesMode: body.messagesMode,
      clientId: ctx.clientId,
    });
    const outcome = deriveWaitOutcome(waitResult);
    const waitBody = {
      ...waitResult,
      waitStatus: outcome.waitStatus,
      taskStatus: outcome.taskStatus,
      isNormalTimeout: outcome.isNormalTimeout,
    };
    const waitId = resolveWaitId(body.waitId);
    const toolCallId = asText(body.toolCallId).trim();
    const receipt = recordWaitReceipt({
      waitId,
      toolCallId,
      kind: 'session-create',
      response: waitBody,
      durationMs: Date.now() - waitStartedAt,
      sessionId,
    });
    const nextSeq = receipt.targetCursors[0]?.nextSeq ?? 0;
    const responseBody = {
      ...baseResult,
      ok: true,
      sessionId,
      ...(idempotentHit ? { reused: true, idempotentHit: true } : {}),
      ...(requestId !== '' ? { requestId } : {}),
      waitCompleted: receipt.receiptStatus === 'completed',
      waitId,
      receiptStatus: receipt.receiptStatus,
      waitStatus: outcome.waitStatus,
      nextSeq,
      observability: receipt.observability,
      waitResult: waitBody,
      ...(waitClamped ? { waitClamped: true } : {}),
    };
    return { status: 200, body: responseBody };
  }

  async function handleSessionSend(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const denied = await recoverDshSession(ctx, body.sessionId, identity.caller);
    if (denied) return { status: denied.status || 403, body: denied };
    const target = store.getSession(body.sessionId);
    if (target && target.clientId !== ctx.clientId) {
      return {
        status: 403,
        body: { ok: false, code: 'SESSION_CLIENT_MISMATCH', error: 'session belongs to another client' },
      };
    }
    // P0-1 alias ladder, strictly text > message > prompt: `prompt` is the
    // deprecated spelling kept for older AGY prompts, never the preferred one.
    const text = body.text ?? body.message ?? body.prompt;
    const payload = { sessionId: body.sessionId, text, mode: body.mode, clientId: ctx.clientId };
    let result;
    if (hostAdapter && typeof hostAdapter.sendMessage === 'function') {
      result = await hostAdapter.sendMessage(payload);
    } else if (asText(body.sessionId).trim() === '') {
      result = { ok: false, code: 'SESSION_NOT_FOUND', error: 'sessionId is required' };
    } else {
      result = store.appendMessage(payload.sessionId, { role: 'user', text: payload.text });
    }
    return { status: result && result.ok === false ? 400 : 200, body: result };
  }

  async function handleSessionCancel(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    const payload = { sessionId: body.sessionId, reason: body.reason, turnId: body.turnId };
    const target = store.getSession(body.sessionId);
    if (target && target.clientId !== ctx.clientId) {
      return {
        status: 403,
        body: { ok: false, code: 'SESSION_CLIENT_MISMATCH', error: 'session belongs to another client' },
      };
    }
    let result;
    if (hostAdapter && typeof hostAdapter.cancelTurn === 'function') {
      result = await hostAdapter.cancelTurn(payload);
    } else if (asText(body.sessionId).trim() === '') {
      result = { ok: false, code: 'SESSION_NOT_FOUND', error: 'sessionId is required' };
    } else {
      result = store.cancelSessionTurn(payload.sessionId, asText(payload.reason));
    }
    return { status: result && result.ok === false ? 400 : 200, body: result };
  }

  // Chunk A: read-scope hard-locked read-only file I/O (never exec, never writes).
  function readonlyOptions(ctx, body, allowedRoots) {
    const optsOut = { allowedRoots };
    const explicit = asText(body.workspaceRoot).trim() || asText(body.cwd).trim();
    if (explicit !== '') {
      syncWorkspacePolicyRoots();
      const verdict = workspacePolicy.authorizePath({
        permission: 'read',
        targetPath: explicit,
        cwd: asText(body.cwd).trim() || undefined,
        workspaceRoot: asText(body.workspaceRoot).trim() || undefined,
        caller: callerFromRequest(ctx, body),
      });
      if (verdict.ok === true) optsOut.defaultCwd = explicit;
    }
    return optsOut;
  }

  async function handleReadonlyReadBatch(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    syncWorkspacePolicyRoots();
    const roots = [];
    const seen = new Set();
    const push = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = typeof store.normalizeWorkspaceKey === 'function'
        ? store.normalizeWorkspaceKey(value)
        : value.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(value);
    };
    for (const root of currentReadonlyWorkspaceRoots()) push(root);
    for (const root of currentReadLeaseRoots(identity.caller)) push(root);
    return readonlyReadBatch(body, readonlyOptions(ctx, body, roots));
  }

  async function handleReadonlySearch(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const identity = requireCallerSession(ctx, body);
    if (!identity.ok) return identity.outcome;
    syncWorkspacePolicyRoots();
    const roots = [];
    const seen = new Set();
    const push = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = typeof store.normalizeWorkspaceKey === 'function'
        ? store.normalizeWorkspaceKey(value)
        : value.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(value);
    };
    for (const root of currentReadonlyWorkspaceRoots()) push(root);
    for (const root of currentReadLeaseRoots(identity.caller)) push(root);
    return readonlySearch(body, readonlyOptions(ctx, body, roots));
  }

  /* ---------------- Batch C: shared settings ---------------- */

  const SETTINGS_ACTION_SET = new Set(['patch', 'pin', 'restore', 'switchPreset']);
  const SETTINGS_PRESET_SET = new Set(['economy', 'balanced', 'turbo']);
  const SETTINGS_RESERVED_KEYS = new Set(['schemaVersion', 'revision', 'updatedAt', 'presetVersion']);
  const SETTINGS_GROUP_CONTAINERS = new Set(['modeBudget', 'collabWait', 'modelScene', 'securityPerms']);

  function settingsRequestOptions() {
    return explicitSettingsPath !== '' ? { settingsPath: explicitSettingsPath } : {};
  }

  function currentEndpointStates(settings) {
    const stored = settings && typeof settings === 'object' ? settings.endpointStates : null;
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      const states = normalizeEndpointStates(Object.fromEntries(['dsh', 'agy', 'codex']
        .map((name) => [name, stored[name] ?? stored.endpoints?.[name] ?? stored.states?.[name]])));
      return normalizeEndpointStates({ dsh: states.dsh.status, agy: states.agy.status, codex: states.codex.status });
    }
    return normalizeEndpointStates({
      dsh: true,
      agy: { installed: Boolean(agyDriver) },
      codex: { installed: Boolean(codexDriver) },
    });
  }

  function settingsSnapshotPayload() {
    const document = readSharedSettings(settingsRequestOptions());
    const settings = publicSettingsDocument(document);
    const endpointStates = currentEndpointStates(document);
    const view = resolveSettingsView(settings, process.env, endpointStates, null, {
      productScope: 'dsh-agy-codex',
      runtimeDir: pilotRuntimeDir,
    });
    const pilots = pilotCoordinator.resolvePilots();
    return {
      revision: Number.isInteger(settings.revision) ? settings.revision : 0,
      settings,
      view,
      // Top-level convenience view: `/bridge/settings` readers no longer need
      // to dig into `view.pilots`, and discovery clients get the compact bools.
      pilots,
      pilotCapability: buildPilotCapabilityView(pilots),
      endpointStates,
    };
  }

  function settingsConflict(expectedRevision, actualRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      expectedRevision,
      actualRevision,
      revision: actualRevision,
      error: `settings revision conflict: expected ${expectedRevision}, found ${actualRevision}`,
    };
  }

  function settingsUpdateFailure(result) {
    const payload = result && typeof result === 'object' ? result : { ok: false, code: 'SETTINGS_UPDATE_FAILED' };
    const code = asText(payload.code) || 'SETTINGS_UPDATE_FAILED';
    if (code === 'REVISION_CONFLICT') return { status: 409, body: { ...payload, ok: false, code } };
    if (code === 'INVALID_PATCH' || code === 'INVALID_VALUE' || code === 'INVALID_REVISION') {
      return { status: 400, body: { ...payload, ok: false, code } };
    }
    return { status: 500, body: { ...payload, ok: false, code } };
  }

  function derivedSettingsPatch(current, derived) {
    const patch = {};
    for (const key of Object.keys(derived)) {
      if (SETTINGS_RESERVED_KEYS.has(key)) continue;
      const unchanged =
        Object.prototype.hasOwnProperty.call(current, key)
        && JSON.stringify(current[key]) === JSON.stringify(derived[key]);
      if (!unchanged) patch[key] = derived[key];
    }
    for (const key of Object.keys(current)) {
      if (SETTINGS_RESERVED_KEYS.has(key) || Object.prototype.hasOwnProperty.call(derived, key)) continue;
      if (!SETTINGS_GROUP_CONTAINERS.has(key)) continue;
      const value = current[key];
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
        patch[key] = {};
      }
    }
    return patch;
  }

  /**
   * P1-D `GET /bridge/models/catalog` — read-only, on-demand dispatch model
   * probe. No adapter is invoked at import time and no paid inference or
   * subprocess is started here; a missing adapter degrades to the fixed
   * inherit/auto head instead of failing the route.
   */
  async function handleModelsCatalog(ctx) {
    const query =
      ctx && ctx.query && typeof ctx.query === 'object' && !Array.isArray(ctx.query) ? ctx.query : {};
    const targetRaw = typeof query.target === 'string' ? query.target.trim().toLowerCase() : '';
    const target = targetRaw || 'agy';
    if (target !== 'agy' && target !== 'codex') {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_TARGET', error: `unsupported models target: ${target}` },
      };
    }
    const refreshRaw = query.refresh;
    const refresh =
      refreshRaw === true || refreshRaw === 1 || refreshRaw === '1' || refreshRaw === 'true';
    let result;
    try {
      result = await probeDispatchModelCatalog({ target, refresh, adapters: modelAdapters, cache: modelCache });
    } catch {
      result = {
        target,
        models: [],
        degraded: true,
        fallbackReason: 'probe-failed',
        cacheHit: false,
      };
    }
    const seen = new Set();
    const models = [];
    for (const value of [
      'inherit',
      'auto',
      ...(Array.isArray(result && result.models) ? result.models : []),
    ]) {
      const id = typeof value === 'string' ? value.trim() : '';
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      models.push(id);
    }
    const degraded = !result || result.degraded === true;
    const reasonCode =
      result && typeof result.fallbackReason === 'string' && result.fallbackReason !== ''
        ? result.fallbackReason
        : degraded
          ? 'probe-failed'
          : '';
    return {
      status: 200,
      body: {
        ok: true,
        action: 'models',
        ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
        target,
        models,
        cached: Boolean(result && result.cacheHit === true),
        degraded,
        reasonCode,
        message: degraded ? `dispatch model probe degraded (${reasonCode}); inherit/auto remain available` : '',
      },
    };
  }

  async function handleSettingsGet(ctx) {
    return { status: 200, body: { ok: true, ...settingsSnapshotPayload() } };
  }

  async function handleSettingsPost(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const action = asText(body.action).trim() || 'patch';
    if (!SETTINGS_ACTION_SET.has(action)) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_ACTION', error: `unsupported settings action: ${action}` },
      };
    }
    const hasExpected =
      body.expectedRevision !== undefined
      && body.expectedRevision !== null
      && body.expectedRevision !== '';
    if (hasExpected) {
      const expected = Number(body.expectedRevision);
      if (!Number.isInteger(expected) || expected < 0) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_REVISION', error: 'expectedRevision must be a non-negative integer' },
        };
      }
    }

    if (action === 'patch') {
      const patch = {};
      if (body.patch !== undefined) {
        if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
          return { status: 400, body: { ok: false, code: 'INVALID_PATCH', error: 'patch must be a JSON object' } };
        }
        Object.assign(patch, body.patch);
      }
      for (const field of ['basePreset', 'preset', 'overrides', 'unsetKeys', 'pinnedKeys', 'fieldActions']) {
        if (Object.prototype.hasOwnProperty.call(body, field)) patch[field] = body[field];
      }
      if (Object.keys(patch).length === 0) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_PATCH', error: 'patch, preset, or batch fields are required' },
        };
      }
      const options = { ...settingsRequestOptions() };
      if (hasExpected) options.expectedRevision = body.expectedRevision;
      const result = patchSharedSettings(patch, options);
      if (result.ok !== true) return settingsUpdateFailure(result);
      publishDiscoveryFiles();
      return { status: 200, body: { ok: true, ...settingsSnapshotPayload(), changed: true } };
    }

    const current = readSharedSettings(settingsRequestOptions());
    if (current.valid === false && current.source === 'settings') {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_SETTINGS', error: current.error || 'settings file is invalid' },
      };
    }
    const currentRevision = Number.isInteger(current.revision) ? current.revision : 0;
    if (hasExpected) {
      const expected = Number(body.expectedRevision);
      if (expected !== currentRevision) return { status: 409, body: settingsConflict(expected, currentRevision) };
    }

    let derived;
    let batchPatch;
    if (action === 'pin') {
      const key = asText(body.key).trim();
      if (key === '') return { status: 400, body: { ok: false, code: 'KEY_REQUIRED', error: 'key is required' } };
      derived = pinSettingValue(current, key, body.value);
      batchPatch = {
        fieldActions: [{
          type: 'pin',
          key,
          ...(body.value !== undefined ? { value: body.value } : {}),
        }],
      };
    } else if (action === 'restore') {
      const key = asText(body.key).trim();
      if (key === '') return { status: 400, body: { ok: false, code: 'KEY_REQUIRED', error: 'key is required' } };
      derived = restoreSettingsInheritance(current, key);
      batchPatch = { fieldActions: [{ type: 'inherit', key }] };
    } else {
      const preset = (
        asText(body.basePreset).trim()
        || asText(body.preset).trim()
        || asText(body.nextPreset).trim()
      ).toLowerCase();
      if (!SETTINGS_PRESET_SET.has(preset)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_VALUE',
            field: 'preset',
            error: 'preset must be one of economy / balanced / turbo',
          },
        };
      }
      derived = applyPresetSwitch(current, preset);
      batchPatch = { basePreset: preset };
    }

    const changed = derivedSettingsPatch(current, derived);
    if (Object.keys(changed).length === 0) {
      publishDiscoveryFiles();
      return { status: 200, body: { ok: true, ...settingsSnapshotPayload(), changed: false } };
    }
    const result = patchSharedSettings(batchPatch, {
      ...settingsRequestOptions(),
      expectedRevision: currentRevision,
    });
    if (result.ok !== true) return settingsUpdateFailure(result);
    publishDiscoveryFiles();
    return { status: 200, body: { ok: true, ...settingsSnapshotPayload(), changed: true } };
  }

  async function handleSettingsPreview(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const nextPreset = (asText(body.nextPreset).trim() || asText(body.preset).trim()).toLowerCase();
    if (!SETTINGS_PRESET_SET.has(nextPreset)) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'nextPreset',
          error: 'nextPreset must be one of economy / balanced / turbo',
        },
      };
    }
    const current = readSharedSettings(settingsRequestOptions());
    return {
      status: 200,
      body: { ok: true, preview: previewPresetSwitch(publicSettingsDocument(current), nextPreset, process.env) },
    };
  }

  /* ---------------- Batch C: bridge session management ---------------- */

  function requestSource(ctx) {
    const query = ctx.query && typeof ctx.query === 'object' ? ctx.query : {};
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    return { ...query, ...body };
  }

  function syncSessionManagerState(authorizedRoots) {
    for (const root of authorizedRoots) sessionManager.registerWorkspaceRoot(root);

    let listed = [];
    try {
      const value = store.listSessions({ compact: false, limit: 1_000_000 });
      listed = Array.isArray(value) ? value : Array.isArray(value?.sessions) ? value.sessions : [];
    } catch {
      listed = [];
    }
    for (const entry of listed) {
      if (!isSessionAuthorized(entry, authorizedRoots)) continue;
      const sessionId = asText(entry.sessionId).trim();
      if (sessionId === '') continue;
      try {
        sessionManager.upsertSession({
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
        const snapshot = sessionManager.getSession(sessionId);
        const sameStatus = snapshot && snapshot.lastStatus === status;
        const sameProgress = snapshot && JSON.stringify(snapshot.progress) === JSON.stringify(progress);
        const sameActivity = snapshot && snapshot.lastActivityAt === entry.updatedAt;
        if (!sameStatus || !sameProgress || !sameActivity) {
          sessionManager.recordMachineActivity(sessionId, {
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
  }

  function sessionAuthorizedRoots(ctx, requestedWorkspace) {
    const roots = [];
    const seen = new Set();
    const push = (root) => {
      const value = asText(root).trim();
      if (value === '') return;
      const key = process.platform === 'win32' ? value.toLowerCase() : value;
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(value);
    };
    const caller = callerFromRequest(ctx);
    if (requestedWorkspace !== '') {
      const verdict = authorizeWorkspacePolicy('read', {
        targetPath: requestedWorkspace,
        workspaceRoot: requestedWorkspace,
        caller,
      });
      if (verdict.ok !== true) return null;
      push(requestedWorkspace);
      return roots;
    }
    for (const root of currentReadonlyWorkspaceRoots()) push(root);
    try {
      for (const lease of workspacePolicy.leases.values()) {
        if (!lease || lease.bootId !== bootId) continue;
        if (lease.policyVersion !== workspacePolicy.policyVersion) continue;
        if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= Date.now()) continue;
        if (lease.type !== 'read' && lease.type !== 'exec') continue;
        if (lease.clientId !== caller.clientId || lease.callerSessionId !== caller.callerSessionId) continue;
        push(lease.workspaceRoot);
      }
    } catch {
      /* session leases are best-effort */
    }
    return roots;
  }

  async function manageDsh(ctx, action, input = {}) {
    const caller = callerFromRequest(ctx);
    const clientId = ctx.clientId;
    const scope = ['dshList', 'dshSettings'].includes(action) ? 'read' : 'exec';
    const result = await dshSessions.request({
      action, sessionId: input.sessionId, input, clientId, owner: caller.callerSessionId,
      roots: sessionAuthorizedRoots(ctx, '') || [],
      allowed: (root, record) => !!root && (!record || record.clientId === clientId) &&
        authorizeWorkspacePolicy(scope, { targetPath: root, workspaceRoot: root, caller }).ok === true,
    });
    return { status: result.status || 200, body: result };
  }

  async function handleSessionsManageGet(ctx) {
    const source = requestSource(ctx);
    if (['dshList', 'dshSettings'].includes(source.action)) return manageDsh(ctx, source.action);
    const workspaceRoot = asText(source.workspaceRoot).trim() || asText(source.cwd).trim();
    const status = asText(source.status).trim().toLowerCase();
    const provider = asText(source.provider).trim().toLowerCase();
    const authorizedRoots = sessionAuthorizedRoots(ctx, workspaceRoot);
    if (authorizedRoots === null) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'WORKSPACE_NOT_ALLOWED',
          error: 'workspace is not authorized for this caller',
        },
      };
    }
    syncSessionManagerState(authorizedRoots);
    let sessions = sessionManager.listSessions({
      authorizedRoots,
      ...(workspaceRoot !== '' ? { workspaceRoot } : {}),
      ...(provider !== '' ? { provider } : {}),
    });
    if (status !== '' && status !== 'all') {
      sessions = sessions.filter((item) => {
        if (status === 'active') return item.lastStatus === 'running' || item.attentionState?.running === true;
        if (status === 'terminal') return item.lastStatus !== 'running';
        return item.lastStatus === status;
      });
    }
    const dispatchHistory = sessionManager.listDispatchHistory({
      authorizedRoots,
      source: jobRuntime,
      ...(workspaceRoot !== '' ? { workspaceRoot } : {}),
      ...(provider !== '' ? { provider } : {}),
      ...(status !== '' && status !== 'all' ? { status } : {}),
    });
    const ids = new Set(sessions.map((item) => item.sessionId));
    const groups = sessionManager.listWorkspaceGroups({ authorizedRoots })
      .map((group) => ({
        ...group,
        sessionIds: group.sessionIds.filter((id) => ids.has(id)),
        sessions: group.sessions.filter((item) => ids.has(item.sessionId)),
      }))
      .filter((group) => group.sessionIds.length > 0);
    return {
      status: 200,
      body: {
        ok: true,
        groups,
        sessions,
        dispatchHistory,
        attentionAlerts: sessionManager.buildAttentionAlerts(authorizedRoots)
          .filter((alert) => ids.has(alert.sessionId)),
      },
    };
  }

  async function handleSessionsManagePost(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const sessionId = asText(body.sessionId).trim();
    const action = asText(body.action).trim();
    if (['dshSetAuto', 'dshPreview', 'dshTidy', 'dshAssignTask'].includes(action)) return manageDsh(ctx, action, body);
    if (sessionId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'SESSION_ID_REQUIRED', error: 'sessionId is required' },
      };
    }
    if (['dshArchive', 'dshRestore', 'dshKeep', 'dshRelease'].includes(action)) return manageDsh(ctx, action, body);
    if (!['pin', 'unpin', 'autoFold', 'hostArchive', 'manualTakeover'].includes(action)) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_ACTION', error: `unsupported session action: ${action}` },
      };
    }
    const caller = callerFromRequest(ctx);
    const authorizedRoots = currentWorkspaceRoots().filter((root) =>
      authorizeWorkspacePolicy('exec', { targetPath: root, workspaceRoot: root, caller }).ok === true);
    syncSessionManagerState(authorizedRoots);
    if (!isSessionAuthorized(sessionManager.getSession(sessionId), authorizedRoots)) {
      return { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_ALLOWED', error: 'unauthorized session' } };
    }
    const value = body.value === false ? false : true;
    let displayPreference;
    try {
      if (action === 'pin') displayPreference = sessionManager.pin(sessionId, value);
      else if (action === 'unpin') displayPreference = sessionManager.pin(sessionId, false);
      else if (action === 'autoFold') displayPreference = sessionManager.setAutoFold(sessionId, value);
      else if (action === 'hostArchive') displayPreference = sessionManager.setHostArchived(sessionId, value);
      else displayPreference = sessionManager.markManualTakeover(sessionId, value);
    } catch (error) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'SESSION_PREFERENCE_FAILED',
          error: error && error.message ? String(error.message) : String(error),
        },
      };
    }
    return { status: 200, body: { ok: true, sessionId, displayPreference } };
  }

  /* ---------------- Batch C: manual handoff draft ---------------- */

  const HANDOFF_ACTION_METHODS = Object.freeze({
    prepare: 'prepareDraft',
    continue: 'continueHandoff',
    send: 'sendHandoff',
    reassign: 'reassignInFlightJob',
  });

  function buildHandoffSourceSession(body, sourceSessionId) {
    const source =
      body.sourceSession && typeof body.sourceSession === 'object' && !Array.isArray(body.sourceSession)
        ? { ...body.sourceSession }
        : {};
    if (!Array.isArray(source.workspaceRoots)) {
      if (Array.isArray(body.workspaceRoots)) source.workspaceRoots = body.workspaceRoots;
      else if (asText(body.workspaceRoot).trim() !== '') source.workspaceRoots = [body.workspaceRoot];
    }
    if (source.workspaceMetadata === undefined && body.workspaceMetadata !== undefined) {
      source.workspaceMetadata = body.workspaceMetadata;
    }
    const completion = body.workspaceRootsComplete ?? body.workspaceMetadataComplete;
    if (source.workspaceRootsComplete === undefined && completion !== undefined) {
      source.workspaceRootsComplete = completion;
    }
    if (source.id === undefined && source.sessionId === undefined && sourceSessionId !== '') {
      source.id = sourceSessionId;
    }
    return source;
  }

  async function resolveHandoffSourceSession(body, sourceSessionId) {
    const source = buildHandoffSourceSession(body, sourceSessionId);
    if (Array.isArray(source.workspaceRoots) && source.workspaceRoots.length > 0) return source;
    if (dialogueResolver && typeof dialogueResolver.resolveSession === 'function' && sourceSessionId !== '') {
      try {
        const descriptor = await dialogueResolver.resolveSession({
          sessionId: sourceSessionId,
          provider: 'dsh',
        });
        if (descriptor && descriptor.ok === true) {
          const roots = Array.isArray(descriptor.workspaceRoots)
            ? descriptor.workspaceRoots
            : asText(descriptor.workspaceRoot).trim() !== ''
              ? [descriptor.workspaceRoot]
              : [];
          if (roots.length > 0) {
            source.workspaceRoots = roots;
            if (descriptor.metadataComplete === false) {
              source.workspaceRootsComplete = false;
            } else if (descriptor.metadataComplete === true && source.workspaceMetadata === undefined) {
              source.workspaceMetadata = { complete: true, roots };
            }
          }
        }
      } catch {
        /* unresolved metadata keeps the draft local-only */
      }
    }
    return source;
  }

  async function handleHandoffDraft(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const action = asText(body.action).trim() || 'prepare';
    const method = HANDOFF_ACTION_METHODS[action];
    if (method === undefined) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_ACTION', error: `unsupported handoff action: ${action}` },
      };
    }
    if (!handoffDraftManager || typeof handoffDraftManager[method] !== 'function') {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'HANDOFF_MANAGER_UNAVAILABLE',
          error: 'handoff draft manager is not available',
        },
      };
    }
    const sourceSessionId = asText(body.sourceSessionId ?? body.sourceId).trim();
    const handoffKey = asText(body.handoffKey ?? body.key).trim() || 'default';
    const sourceSession = await resolveHandoffSourceSession(body, sourceSessionId);
    const input = { ...body, handoffKey, sourceSessionId, sourceSession };
    delete input.action;
    try {
      const outcome = await handoffDraftManager[method](input);
      if (
        outcome
        && typeof outcome === 'object'
        && outcome.ok === false
        && (asText(outcome.code) === 'SOURCE_SESSION_ID_REQUIRED'
          || asText(outcome.code) === 'HANDOFF_KEY_REQUIRED')
      ) {
        return { status: 400, body: { ok: false, ...outcome } };
      }
      // Two shapes for two generations of callers: `handoff` carries the full
      // manager outcome, while `brief` stays at the top level for clients that
      // read `response.brief` directly. Both read the same object.
      return {
        status: 200,
        body: {
          ok: true,
          brief: outcome && typeof outcome === 'object' ? outcome.brief ?? null : null,
          handoff: outcome,
        },
      };
    } catch (error) {
      const code = asText(error && error.code) || 'HANDOFF_FAILED';
      return {
        status: 500,
        body: {
          ok: false,
          code,
          error: error && error.message ? String(error.message) : String(error),
        },
      };
    }
  }

  /* ---------------- Batch D: pilots capability view + evidence ---------------- */

  function pilotRouteParams(ctx) {
    if (ctx && ctx.method === 'GET') {
      return ctx.query && typeof ctx.query === 'object' ? ctx.query : {};
    }
    return ctx && ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
  }

  const PILOT_GET_QUERY_KEYS = new Set(['action', 'pilotId', 'key', 'pilot']);

  /**
   * `GET /bridge/pilots` — strictly read-only. Any write action or unknown
   * write parameter is rejected before the status view is produced.
   */
  async function handlePilotsGet(ctx) {
    const query = ctx && ctx.query && typeof ctx.query === 'object' ? ctx.query : {};
    for (const key of Object.keys(query)) {
      if (PILOT_GET_QUERY_KEYS.has(key)) continue;
      return {
        status: 403,
        body: {
          ok: false,
          code: 'FORBIDDEN_GET_PARAM',
          field: key,
          error: `GET /bridge/pilots does not accept write or unknown parameter "${key}"`,
        },
      };
    }
    const action = asText(query.action).trim().toLowerCase() || 'status';
    if (action !== 'status') {
      return {
        status: 405,
        body: {
          ok: false,
          code: 'READ_ONLY_ROUTE',
          field: 'action',
          error: `GET /bridge/pilots only supports action=status (got "${action}"); use POST for writes`,
        },
      };
    }
    return handlePilotsPost({
      ...ctx,
      method: 'POST',
      body: { ...query, action: 'status' },
    });
  }

  /**
   * `POST /bridge/pilots` — query the resolved pilots view or record/invalidate
   * verified capability evidence. Writes require the exec-scoped route.
   */
  async function handlePilotsPost(ctx) {
    const params = pilotRouteParams(ctx);
    const action = asText(params.action).trim().toLowerCase() || 'status';
    if (action === 'status') {
      const requestedPilot = asText(params.pilotId ?? params.key ?? params.pilot);
      const state = pilotCoordinator.status();
      const evidenceResult = pilotCoordinator.evidence(
        requestedPilot === '' ? undefined : requestedPilot,
      );
      return {
        status: 200,
        body: {
          ...state,
          action: 'status',
          ...(evidenceResult.ok === true
            ? { evidence: evidenceResult.evidence }
            : { evidence: null, evidenceError: evidenceResult }),
        },
      };
    }
    if (action === 'record' || action === 'record_evidence') {
      const recorded = pilotCoordinator.recordEvidence(params);
      if (recorded.ok !== true) {
        return { status: 400, body: { ...recorded, ok: false, action: 'record' } };
      }
      publishDiscoveryFiles();
      return {
        status: 200,
        body: {
          ...pilotCoordinator.status(),
          action: 'record',
          pilotId: recorded.pilotId,
          pilot: recorded.pilot,
          evidence: recorded.evidence,
          evidencePath: recorded.path,
        },
      };
    }
    if (action === 'invalidate') {
      const invalidated = pilotCoordinator.invalidateEvidence(params);
      if (invalidated.ok !== true) {
        return { status: 400, body: { ...invalidated, ok: false, action: 'invalidate' } };
      }
      publishDiscoveryFiles();
      return {
        status: 200,
        body: {
          ...pilotCoordinator.status(),
          action: 'invalidate',
          pilotId: invalidated.pilotId,
          pilot: invalidated.pilot,
          evidence: invalidated.evidence,
          evidencePath: invalidated.path,
        },
      };
    }
    return {
      status: 400,
      body: {
        ok: false,
        code: 'INVALID_ACTION',
        error: `unsupported pilots action: ${action}`,
      },
    };
  }

  /** @param {unknown} fn @param {unknown} fallback */
  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  // ---- route table: method + path -> { scope, handler } ----
  /** @type {Map<string, { scope: string, handler: Function }>} */
  const routes = new Map();
  const define = (method, routePath, scope, handler) => {
    routes.set(`${method} ${routePath}`, { scope, handler });
  };

  define('GET', '/bridge/status', 'read', handleStatus);
  define('GET', '/bridge/context', 'read', handleContext);
  define('POST', '/bridge/context', 'read', handleContext);
  define('POST', '/bridge/quote', 'read', handleQuote);
  define('POST', '/bridge/wait', 'read', handleWait);
  define('POST', '/bridge/wait-turn', 'read', handleWait); // v0.2.6 route, same scoped authentication
  define('POST', '/bridge/wait-batch', 'read', handleWaitBatch);
  define('GET', '/bridge/wait/receipt', 'read', handleWaitReceipt);
  define('POST', '/bridge/wait/receipt', 'read', handleWaitReceipt);
  define('POST', '/bridge/notify', 'read', handleNotify);
  define('POST', '/bridge/ask', 'read', handleAsk);
  define('POST', '/bridge/approve', 'read', handleApprove);
  define('GET', '/bridge/usage', 'read', handleUsage);
  define('GET', '/bridge/cli-sessions', 'read', handleCliSessions);
  define('POST', '/bridge/cli-sessions', 'read', handleCliSessions);

  // W3-C: read-only delta ledger report routes.
  define('GET', '/bridge/ledger/deltas', 'read', handleLedgerDeltas);
  define('POST', '/bridge/ledger/deltas', 'read', handleLedgerDeltas);
  define('GET', '/bridge/ledger/ab', 'read', handleLedgerAB);
  define('POST', '/bridge/ledger/ab', 'read', handleLedgerAB);

  // Wave 3: dialogue library. Reads are `read`; a sync mutates the archive, so it
  // is `exec` (and the handler re-checks the scope itself).
  define('GET', '/bridge/dialogue-library/list', 'read', handleDialogueList);
  define('POST', '/bridge/dialogue-library/list', 'read', handleDialogueList);
  define('GET', '/bridge/dialogue-library/search', 'read', handleDialogueSearch);
  define('POST', '/bridge/dialogue-library/search', 'read', handleDialogueSearch);
  define('GET', '/bridge/dialogue-library/status', 'read', handleDialogueStatus);
  define('POST', '/bridge/dialogue-library/sync', 'exec', handleDialogueSync);

  // Batch C: shared settings, managed sessions and manual handoff drafts.
  define('GET', '/bridge/models/catalog', 'read', handleModelsCatalog);
  define('GET', '/bridge/settings', 'read', handleSettingsGet);
  define('POST', '/bridge/settings', 'exec', handleSettingsPost);
  define('POST', '/bridge/settings/preview', 'read', handleSettingsPreview);
  define('POST', '/bridge/pilots', 'exec', handlePilotsPost);
  define('GET', '/bridge/pilots', 'read', handlePilotsGet);
  define('GET', '/bridge/sessions/manage', 'read', handleSessionsManageGet);
  define('POST', '/bridge/sessions/manage', 'exec', handleSessionsManagePost);
  define('POST', '/bridge/handoff/draft', 'exec', handleHandoffDraft);

  // Chunk A: read-scope read-only file I/O (hard-locked, deterministic, no writes).
  define('POST', '/bridge/readonly/read-batch', 'read', handleReadonlyReadBatch);
  define('POST', '/bridge/readonly/search', 'read', handleReadonlySearch);

  define('POST', '/bridge/plan-chunks', 'consult', handlePlanChunks);
  define('POST', '/bridge/chunks/dispatch', 'exec', handleDispatchChunks);

  define('POST', '/bridge/workspace/prepare', 'exec', prepareWorkspaceRegistration);
  define('POST', '/bridge/workspace/register', 'exec', handleSessionCreate);
  define('POST', '/bridge/exec', 'exec', handleExec);
  define('POST', EXEC_STATUS_PATH, 'read', handleExecStatus);
  define('POST', '/v1/dialogue/intent-grant', 'read', handleIntentGrant);
  define('POST', '/bridge/session/create', 'exec', handleSessionCreate);
  define('POST', '/bridge/session/send', 'exec', handleSessionSend);
  define('POST', '/bridge/session/cancel', 'exec', handleSessionCancel);

  const PEER_ROUTE_RE = /^\/bridge\/peer\/(agy|codex)\/(consult|review)$/;

  // P2 async consult handles live on their own consult-scope route, so the
  // existing peer pattern (and every tool name riding on it) stays untouched.
  define('POST', '/bridge/peer/codex/status', 'consult', handlePeerStatus);

  // P0-E/P0-F: one consult-scope lifecycle trio per provider: status / wait /
  // cancel. They are exact routes, so the `(consult|review)` peer pattern and its
  // zero-hop lock stay exactly as before.
  define('POST', '/bridge/peer/codex/wait', 'consult', (ctx) => handlePeerJobWait(ctx, 'codex'));
  define('POST', '/bridge/peer/codex/cancel', 'consult', (ctx) => handlePeerJobCancel(ctx, 'codex'));
  // Wave 2: mid-turn control surface for a running codex consult/review job.
  define('POST', '/bridge/peer/codex/steer', 'consult', (ctx) => handlePeerJobSteer(ctx, 'codex'));
  define('POST', '/bridge/peer/agy/status', 'consult', (ctx) => handlePeerJobStatus(ctx, 'agy'));
  define('POST', '/bridge/peer/agy/wait', 'consult', (ctx) => handlePeerJobWait(ctx, 'agy'));
  define('POST', '/bridge/peer/agy/cancel', 'consult', (ctx) => handlePeerJobCancel(ctx, 'agy'));

  async function dispatch(ctx) {
    // 1) Loopback-only: a DNS-rebound page arrives with a foreign Host/Origin.
    const hostname = normalizeHostname(ctx.headers.host);
    if (!isLoopbackHostname(hostname)) {
      return { status: 403, body: { ok: false, code: 'INVALID_HOST', error: `non-loopback Host: ${hostname}` } };
    }
    const originRaw = asText(ctx.headers.origin).trim();
    if (originRaw !== '') {
      let originHostname = '';
      try {
        if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/i.test(originRaw)) {
          originHostname = normalizeHostname(new URL(originRaw).hostname);
        }
      } catch {
        originHostname = '';
      }
      if (!isLoopbackHostname(originHostname)) {
        return {
          status: 403,
          body: { ok: false, code: 'FORBIDDEN_ORIGIN', error: `non-loopback Origin: ${originRaw}` },
        };
      }
    }

    // 1b) Credential-free health snapshot and host-only challenge confirmation.
    if (ctx.method === 'GET' && ctx.pathname === '/v1/health') {
      const headerCwd = asText(ctx.headers['x-dsh-current-workspace']).trim();
      const cwd =
        asText(ctx.query.cwd).trim() ||
        asText(ctx.query.currentWorkspace).trim() ||
        asText(ctx.query.workspaceRoot).trim() ||
        headerCwd;
      const credentialProbe = resolveCredential(ctx.token);
      return {
        status: 200,
        body: getBridgeHealth({
          cwd,
          authenticated: credentialProbe !== null,
        }),
      };
    }
    if (ctx.method === 'POST' && ctx.pathname === '/v1/workspace/challenge/confirm') {
      return handleChallengeConfirm(ctx);
    }

    // 2) Credential -> exact (clientId, scope). No key means no route at all.
    const credential = resolveCredential(ctx.token);
    if (credential === null) {
      return { status: 401, body: { ok: false, code: 'UNAUTHORIZED', error: 'missing or unknown bridge secret' } };
    }
    ctx.clientId = credential.clientId;
    ctx.scope = credential.scope;

    // 3) Resolve the route (peer routes are patterned, the rest are exact).
    let required = '';
    let handler = null;
    const exact = routes.get(`${ctx.method} ${ctx.pathname}`);
    if (exact) {
      required = exact.scope;
      handler = exact.handler;
    } else {
      const peer = PEER_ROUTE_RE.exec(ctx.pathname);
      if (peer && ctx.method === 'POST') {
        required = 'consult';
        handler = (inner) => handlePeer(inner, peer[1], peer[2]);
      }
    }
    if (!handler) {
      return { status: 404, body: { ok: false, code: 'NOT_FOUND', error: `no route for ${ctx.method} ${ctx.pathname}` } };
    }

    // 4) Scope gate. A read secret reaching a consult/exec route is a hard 403.
    if (!scopeSatisfies(ctx.scope, required)) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'INSUFFICIENT_SCOPE',
          error: `client "${ctx.clientId}" holds the "${ctx.scope}" scope but ${ctx.method} ${ctx.pathname} needs "${required}"`,
          required,
          granted: ctx.scope,
        },
      };
    }

    if (typeof handler !== 'function') {
      return { status: 404, body: { ok: false, code: 'NOT_FOUND', error: `no route for ${ctx.pathname}` } };
    }

    // F0: only a signature that verifies against this boot's hookSecret may
    // promote a callerSessionId to the authoritative "verified" identity.
    const ticket = verifyCallerTicketForRequest(ctx);
    if (ticket.ok !== true) return ticket.outcome;

    return handler(ctx);
  }

  // ---- HTTP transport ----------------------------------------------------

  const requestedHost = asText(opts.host).trim().toLowerCase() || DEFAULT_BRIDGE_HOST;
  if (!isLoopbackHostname(requestedHost)) {
    throw new TypeError(`refusing to bind a non-loopback host: ${requestedHost}`);
  }
  const requestedPort = Number(opts.port);
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
    ? requestedPort
    : DEFAULT_BRIDGE_PORT;

  const sockets = new Set();
  let closed = false;

  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    const rawUrl = asText(req.url) || '/';
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'malformed request URL' });
      return;
    }

    /** @type {Record<string, string>} */
    const query = {};
    for (const [key, value] of parsedUrl.searchParams.entries()) query[key] = value;

    const token =
      extractBearerToken(req.headers.authorization) || asText(req.headers['x-bridge-secret']).trim();

    const method = String(req.method || 'GET').toUpperCase();

    const run = async () => {
      let body = {};
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          body = await readJsonBody(req);
        } catch (error) {
          const code = asText(error && error.code) || 'INVALID_JSON';
          sendJson(res, code === 'BODY_TOO_LARGE' ? 413 : 400, {
            ok: false,
            code,
            error: error && error.message ? String(error.message) : 'invalid request body',
          });
          return;
        }
      }

      const ctx = {
        req,
        res,
        method,
        pathname: parsedUrl.pathname,
        query,
        headers: req.headers,
        token,
        body,
        clientId: '',
        scope: '',
        verifiedCallerSessionId: '',
        verifiedCallerTicket: null,
        startedAt,
      };

      let outcome;
      try {
        outcome = await dispatch(ctx);
      } catch (error) {
        outcome = {
          status: 500,
          body: {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: error && error.message ? String(error.message) : String(error),
          },
        };
      }
      if (!res.headersSent && res.destroyed !== true && res.writableEnded !== true) {
        sendJson(res, outcome.status, outcome.body);
      }
    };

    run().catch((error) => {
      if (!res.headersSent && res.destroyed !== true && res.writableEnded !== true) {
        sendJson(res, 500, {
          ok: false,
          code: 'INTERNAL_ERROR',
          error: error && error.message ? String(error.message) : String(error),
        });
      }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  // Disable Node.js default 300s requestTimeout so long wait/exec/consult
  // routes are governed by their own explicit per-route timeout budgets.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: requestedHost === '[::1]' ? '::1' : requestedHost, port });
  });

  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  const boundHost = requestedHost === '::1' ? '[::1]' : requestedHost;
  const url = `http://${boundHost}:${boundPort}`;
  const startedAt = Date.now();
  const pid = process.pid;

  // ---- discovery files: one per client, 0600, atomically replaced ----
  // `pilots` is the compact boolean capability view existing clients already
  // read (`discovery.pilots.codexLongWait === true`); `pilotDetails` carries
  // the full resolved view for diagnostics.
  function publishDiscoveryFiles() {
    if (discoveryDir === '' || serverClosed) return;
    const pilots = pilotCoordinator.resolvePilots();
    const capabilityView = buildPilotCapabilityView(pilots);
    withDiscoveryOwnershipLock(discoveryDir, () => {
      for (const clientId of CLIENT_IDS) {
        const target = path.join(discoveryDir, DISCOVERY_FILENAMES[clientId]);
        const record = clients[clientId];
        writeJsonAtomic(target, {
          clientId,
          bootId,
          buildId,
          host: boundHost,
          port: boundPort,
          url,
          pid,
          startedAt,
          requireServerTicket,
          pilots: capabilityView,
          pilotDetails: pilots,
          readSecret: record.readSecret,
          consultSecret: record.consultSecret,
          execSecret: record.execSecret,
          ...(clientId === 'codex' && registrationSecret ? { registrationSecret } : {}),
          hookSecret,
        });
        discoveryFiles[clientId] = target;
      }
    });
  }

  if (discoveryDir !== '') publishDiscoveryFiles();

  // Startup health snapshot is credential-free and written atomically.
  try {
    writeHealthSnapshot({}, { initial: true });
  } catch {
    /* health snapshot failure is non-fatal */
  }
  const rawRefreshInterval = Number(opts.healthRefreshIntervalMs);
  const healthRefreshIntervalMs =
    Number.isInteger(rawRefreshInterval) && rawRefreshInterval >= 1_000 && rawRefreshInterval <= 14_000
      ? rawRefreshInterval
      : 10_000;
  if (healthFileWritten) {
    healthRefreshTimer = setInterval(() => {
      try {
        writeHealthSnapshot({});
      } catch {
        /* health snapshot refresh is non-fatal */
      }
    }, healthRefreshIntervalMs);
    healthRefreshTimer.unref?.();
  }

  dshSessions.start(hostAdapter?.ctx);
  const handle = {
    ok: true,
    service: SERVICE_NAME,
    bootId,
    buildId,
    stale,
    freshness,
    host: boundHost,
    port: boundPort,
    url,
    pid,
    startedAt,
    requireServerTicket,
    pluginRoot,
    discoveryDir,
    discoveryFiles,
    /** Callers may read these in-process; HTTP clients only ever get a 401. */
    clients,
    /** @param {{scope?: string, ttlMs?: number, nonce?: string}} [ticketOptions] */
    issueExecTicket(ticketOptions = {}) {
      return ticketManager.issueTicket(ticketOptions);
    },
    verifyExecTicket(ticket, verifyOptions = {}) {
      return ticketManager.verifyAndConsume(ticket, verifyOptions);
    },
    ticketManager,
    store,
    ledger,
    deltaLedger,
    workspacePolicy,
    capabilityHealth,
    healthFile,
    getBridgeHealth,
    /** P0-E/P0-F shared async Job kernel; `dsh-tools.mjs` reuses this instance. */
    jobRuntime,
    jobReconcile,
    dialogueLibrary,
    dialogueSyncScheduler,
    sessionManager,
    dshSessions,
    handoffDraftManager,
    settingsPath: explicitSettingsPath || resolveSettingsPaths(process.env).settingsPath,
    bridgeStateDir: stateDir,
    engine,
    hostAdapter,
    codexDriver,
    agyDriver,
    get closed() {
      return closed;
    },
    address() {
      return server.address();
    },
    async close() {
      if (closed) return { ok: true, alreadyClosed: true };
      closed = true;
      dshSessions.dispose();
      serverClosed = true;
      if (healthRefreshTimer) {
        clearInterval(healthRefreshTimer);
        healthRefreshTimer = null;
      }

      // Every non-terminal Job belongs to this process; cancel it and release
      // the session/thread locks before the transport goes away.
      let jobShutdown = null;
      try {
        jobShutdown = jobRuntime.shutdownAll({ reason: 'bridge_shutdown' });
      } catch (error) {
        jobShutdown = {
          ok: false,
          code: 'JOB_SHUTDOWN_FAILED',
          error: error && error.message ? String(error.message) : String(error),
        };
      }
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* socket teardown is best-effort */
        }
      }
      sockets.clear();
      if (isolatedAgyRoot) {
        try { fs.rmdirSync(isolatedAgyRoot); } catch { /* leave non-empty or busy directories alone */ }
      }
      if (isolatedCodexRoot) {
        try { fs.rmdirSync(isolatedCodexRoot); } catch { /* leave non-empty or busy directories alone */ }
      }
      const unlinkIfOwned = (file) => {
        withDiscoveryOwnershipLock(path.dirname(file), () => {
          try {
            if (fileOwnedByThisBoot(file)) {
              fs.unlinkSync(file);
            }
          } catch {
            /* the file may already be gone, invalid, or owned by a newer instance */
          }
        });
      };
      for (const file of Object.values(discoveryFiles)) {
        unlinkIfOwned(file);
      }
      if (healthFileWritten && healthFile !== '') {
        unlinkIfOwned(healthFile);
      }
      // Wave 3: release the dialogue sweep timer and let an in-flight sync round
      // settle. `dispose()` stops the timer synchronously, so the leak is closed
      // even if the bounded grace below elapses first.
      let dialogueShutdown = null;
      try {
        const disposal = dialogueSyncScheduler
          ? Promise.resolve(dialogueSyncScheduler.dispose())
          : Promise.resolve(true);
        dialogueShutdown = await Promise.race([
          disposal,
          new Promise((resolve) => {
            setTimeout(() => resolve('timeout'), 5000).unref?.();
          }),
        ]);
      } catch (error) {
        dialogueShutdown = {
          ok: false,
          code: 'DIALOGUE_SHUTDOWN_FAILED',
          error: error && error.message ? String(error.message) : String(error),
        };
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        // close() waits for in-flight sockets that we just destroyed; a short
        // grace timer guarantees the promise settles even if one lingers.
        setTimeout(resolve, 1000).unref?.();
      });
      return { ok: true, closed: true, jobs: jobShutdown, dialogue: dialogueShutdown };
    },
  };

  return handle;
}

/** Backwards/alternate name kept for callers that prefer the short form. */
export const startBridgeServer = startUnifiedBridgeServer;

export default { startUnifiedBridgeServer, startBridgeServer };
