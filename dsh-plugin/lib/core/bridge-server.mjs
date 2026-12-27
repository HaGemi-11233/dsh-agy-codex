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
import { BridgeStore } from './bridge-store.mjs';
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

export const SERVICE_NAME = '@local/dsh-agy-codex';
export const DEFAULT_BRIDGE_PORT = 47821;
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_DISCOVERY_DIR_NAME = 'dsh-agy-codex-discovery';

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
  new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1', '[::1]']),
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
  let value = asText(raw).trim().toLowerCase();
  if (value === '') return '';
  if (value.startsWith('[') && value.includes(']')) value = value.slice(1, value.indexOf(']'));
  const colon = value.lastIndexOf(':');
  // Strip a port only when this is not a bare IPv6 literal.
  if (colon !== -1 && value.indexOf(':') === colon) value = value.slice(0, colon);
  return value;
}

/** @param {string} hostname */
function isLoopbackHostname(hostname) {
  if (hostname === '') return false;
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true;
  return /^127(?:\.\d{1,3}){3}$/.test(hostname);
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
function writeJsonAtomic(target, data) {
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const text = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* chmod is best-effort on filesystems without POSIX modes */
  }
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    /* same */
  }
}

/** @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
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

  const engine =
    opts.engine && typeof opts.engine === 'object'
      ? opts.engine
      : new ExecEngine({
          allowedWorkspaces: configuredWorkspaces,
          ...(asText(opts.jobsRoot).trim() !== '' ? { jobsRoot: path.resolve(asText(opts.jobsRoot).trim()) } : {}),
        });

  // ---- P0-E/P0-F: one shared async Job runtime per bridge ----
  // `options.jobRuntime` lets the host (and `dsh-tools.mjs`) share a single
  // lifecycle kernel; `options.jobsRoot` keeps tests isolated on a temp dir.
  const jobRuntime =
    opts.jobRuntime && typeof opts.jobRuntime === 'object' && typeof opts.jobRuntime.submitJob === 'function'
      ? opts.jobRuntime
      : new JobRuntime({
          ...(asText(opts.jobsRoot).trim() !== '' ? { jobsRoot: path.resolve(asText(opts.jobsRoot).trim()) } : {}),
          bootId,
        });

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

  function currentWorkspaceRoots() {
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
    for (const root of configuredWorkspaces) push(root);
    try {
      for (const root of store.listWorkspaces()) push(root);
    } catch {
      /* a disposed store simply contributes no roots */
    }
    for (const root of parseAllowRoots(process.env[ALLOW_ROOTS_ENV])) push(root);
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
      const key = process.platform === 'win32' ? value.toLowerCase() : value;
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
      return asText(registered).trim() || value;
    } catch {
      return '';
    }
  }

  async function adoptWorkspaceForExec(requested) {
    if (hostAdapter && typeof hostAdapter.ensureWorkspace === 'function') {
      let hostHit = null;
      try {
        hostHit = await hostAdapter.ensureWorkspace(requested, { autoRegister: false });
      } catch {
        hostHit = null;
      }
      if (hostHit && hostHit.source === 'host' && asText(hostHit.workspaceRoot).trim() !== '') {
        const registered = registerAdoptedWorkspace(hostHit.workspaceRoot);
        if (registered !== '') return registered;
      }
    }
    const resolved = resolveLocalProjectCandidate(requested);
    if (resolved === '') return '';
    if (matchesConfiguredAllowRoot(resolved) || hasProjectMarker(resolved)) {
      return registerAdoptedWorkspace(resolved);
    }
    return '';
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

  async function probeDriver(driver, provider) {
    if (!driver || typeof driver.probe !== 'function') {
      return { available: false, provider, reason: 'PEER_UNAVAILABLE' };
    }
    try {
      const result = await driver.probe();
      const normalized = result && typeof result === 'object' ? result : {};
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

  // ---- route handlers ----------------------------------------------------
  // Every handler returns `{ status, body }`; the dispatcher owns transport.

  async function handleStatus(ctx) {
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
    const result = store.getContext(payload);
    return {
      status: result && result.ok === false ? 400 : 200,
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
      body.toTurn !== undefined ||
      body.turn !== undefined ||
      body.maxChars !== undefined;
    if (!wantsDialogue) return null;

    return {
      provider: asText(body.provider).trim() || 'auto',
      view: view === 'dialogue' || view === 'evidence' ? view : 'dialogue',
      sessionId: asText(body.sessionId).trim(),
      fromTurn: toPositiveInt(body.fromTurn, undefined),
      toTurn: toPositiveInt(body.toTurn, undefined),
      turn: toPositiveInt(body.turn, undefined),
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

  async function handleQuote(ctx) {
    const payload = withCallerClient(ctx.body, ctx.clientId);
    const dialogueRequest = dialogueResolver ? buildDialogueQuoteRequest(payload) : null;

    if (dialogueRequest !== null) {
      // The server's own workspace registry is authoritative: a caller can
      // never widen the scope by inventing a `workspaceRoot`.
      const grantToken = asText(payload.grantToken).trim();
      const grantMode = asText(payload.grantMode).trim().toLowerCase();

      if (grantToken !== '') {
        const entry = quoteGrantTokens.get(grantToken);
        const now = Date.now();
        const validMode = grantMode === 'once' || grantMode === 'workspace';
        const validEntry =
          entry !== undefined &&
          entry.expiresAt > now &&
          entry.sessionId === dialogueRequest.sessionId;
        if (!validMode || !validEntry) {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'QUOTE_GRANT_INVALID',
              error: 'quote grant token is invalid, expired, or does not match sessionId',
            },
          };
        }
        // Single use: consume before doing any work.
        quoteGrantTokens.delete(grantToken);
        if (grantMode === 'workspace') {
          store.registerWorkspace(entry.workspaceRoot);
        }
        const allowedWorkspaces =
          grantMode === 'workspace'
            ? currentWorkspaceRoots()
            : [...currentWorkspaceRoots(), entry.workspaceRoot];
        const result = await dialogueResolver.quoteSessionDialogue({
          ...dialogueRequest,
          allowedWorkspaces,
        });
        return { status: quoteStatus(result), body: result };
      }

      const result = await dialogueResolver.quoteSessionDialogue({
        ...dialogueRequest,
        allowedWorkspaces: currentWorkspaceRoots(),
      });
      if (
        result?.ok === false &&
        result?.code === 'WORKSPACE_SCOPE_DENIED' &&
        typeof result.sessionWorkspaceRoot === 'string' &&
        result.sessionWorkspaceRoot.trim() !== ''
      ) {
        const token = issueQuoteGrantToken(
          dialogueRequest.sessionId,
          result.sessionWorkspaceRoot.trim(),
        );
        return {
          status: quoteStatus(result),
          body: {
            ...result,
            grantToken: token,
            grantExpiresInSec: 300,
            actionRequired: 'CONFIRM_IN_HOST_UI',
            grantModes: ['once', 'workspace'],
            hint: QUOTE_GRANT_HINT,
          },
        };
      }
      return { status: quoteStatus(result), body: result };
    }

    const result = store.quoteSession(payload);
    return { status: result && result.ok === false ? 400 : 200, body: result };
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
   * @returns {object}
   */
  function withWaitContract(result, ctx, extra = {}) {
    const source = result && typeof result === 'object' ? result : {};
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const caller = asText(body.caller).trim() || ctx.clientId || 'dsh';
    const budget = computeEffectiveWaitBudget({
      caller,
      ...(body.timeoutMs !== undefined ? { requestedWaitMs: body.timeoutMs } : {}),
      ...(body.timeoutMs === undefined && body.timeoutSec !== undefined
        ? { requestedWaitSec: body.timeoutSec }
        : {}),
    });
    // `waiting_for_user` is not a finished wait: it is still running, blocked on
    // a human. Keep it out of the completed/timeout/stalled buckets and expose
    // the true task state (`waiting_input`) without touching legacy fields.
    const waitingInput = source.blockedOnUserQuestion === true || source.status === 'waiting_for_user';
    const outcome = waitingInput
      ? { waitStatus: 'timeout', taskStatus: 'waiting_input', isNormalTimeout: false }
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
      return { waitStatus: 'timeout', taskStatus: 'waiting_input', isNormalTimeout: false };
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

  async function handleWait(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const startedAt = Date.now();
    // P1-1: forward the two refinement knobs explicitly. The store owns their
    // defaults (`waitMode` -> legacy, `compactUnsettled` -> true), so passing
    // `undefined` keeps every existing caller on the legacy envelope.
    const result = await store.waitForActivity({
      ...body,
      clientId: ctx.clientId,
      waitMode: body.waitMode,
      compactUnsettled: body.compactUnsettled,
    });
    const contractBody = withWaitContract(result, ctx);
    const waitId = resolveWaitId(body.waitId);
    const toolCallId = asText(body.toolCallId).trim();
    const receipt = recordWaitReceipt({
      waitId,
      toolCallId,
      kind: 'wait',
      response: contractBody,
      durationMs: Date.now() - startedAt,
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
    // P1-1: same passthrough for the shared-deadline batch route; per-target
    // overrides inside `targets[i]` keep precedence in the store.
    // V2.1: `returnWhen` is a server-side wake policy -- forward it verbatim so
    // the store can validate it (400 UNSUPPORTED_RETURN_WHEN) and echo
    // `returnWhen` / `wakeReason` straight back through the `...source` spread.
    const result = await store.waitBatch({
      ...body,
      clientId: ctx.clientId,
      waitMode: body.waitMode,
      compactUnsettled: body.compactUnsettled,
      returnWhen: body.returnWhen,
    });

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
          timedOut:
            Number(summary.stillRunning) === 0 &&
            waitingForUserCount === 0 &&
            results.length > 0,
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

    const decorated = withWaitContract(aggregate, ctx, { ok: source.ok });
    const decoratedResults = results.map((item) => withWaitContract(item, ctx));
    const responseBody = {
      ...source,
      ...(Array.isArray(source.results) ? { results: decoratedResults } : {}),
      // Aggregate-level flag: a batch that contains a blocked target is not a
      // timeout just because every other target finished.
      ...(waitingForUserCount > 0 ? { blockedOnUserQuestion: true } : {}),
      waitStatus: decorated.waitStatus,
      taskStatus: decorated.taskStatus,
      requestedWaitMs: decorated.requestedWaitMs,
      effectiveWaitMs: decorated.effectiveWaitMs,
      clamped: decorated.clamped,
      clampReason: decorated.clampReason,
      isNormalTimeout: decorated.isNormalTimeout,
    };
    const waitId = resolveWaitId(body.waitId);
    const toolCallId = asText(body.toolCallId).trim();
    const receipt = recordWaitReceipt({
      waitId,
      toolCallId,
      kind: 'wait-batch',
      response: responseBody,
      durationMs: Date.now() - startedAt,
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

    const dispatched = await Promise.all(
      wave0.map(async (chunkId) => {
        const rawChunk = rawById.get(chunkId) || {};
        const payload = {
          cwd: rawChunk.cwd ?? body.cwd,
          workspaceRoot: rawChunk.workspaceRoot ?? body.workspaceRoot,
          clientId: ctx.clientId,
          threadOrConvId: rawChunk.threadOrConvId ?? body.threadOrConvId,
          sessionId: rawChunk.sessionId,
          title: rawChunk.title || (body.titlePrefix ? `${body.titlePrefix}:${chunkId}` : chunkId),
          prompt: rawChunk.prompt,
        };
        try {
          const baseResult =
            hostAdapter && typeof hostAdapter.createSession === 'function'
              ? await hostAdapter.createSession(payload)
              : await store.createSession(payload);
          const result = baseResult && typeof baseResult === 'object' ? baseResult : {};
          const ok = result.ok !== false;
          const sessionId = asText(result.sessionId).trim();
          if (!ok) {
            return {
              chunkId,
              ok: false,
              sessionId,
              promptSent: false,
              code: asText(result.code) || 'SESSION_CREATE_FAILED',
              error: asText(result.error) || 'session creation failed',
            };
          }
          return {
            chunkId,
            ok: true,
            sessionId,
            promptSent: result.promptSent !== false,
            ...(result.reused === true ? { reused: true } : {}),
          };
        } catch (error) {
          return {
            chunkId,
            ok: false,
            sessionId: '',
            promptSent: false,
            code: asText(error && error.code) || 'DISPATCH_FAILED',
            error: error && error.message ? String(error.message) : String(error),
          };
        }
      }),
    );

    const targets = dispatched
      .filter((item) => item.ok === true && typeof item.sessionId === 'string' && item.sessionId !== '')
      .map((item) => ({ chunkId: item.chunkId, sessionId: item.sessionId }));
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
   * @returns {Record<string, unknown>}
   */
  function dialoguePolicyOptions(params) {
    /** @type {Record<string, unknown>} */
    const options = { registeredRoots: registeredWorkspaceRoots(), env: process.env };
    const scope = asOptionalText(params.scope);
    const currentWorkspace = asOptionalText(params.currentWorkspace);
    const callerRoots = asOptionalList(params.callerRoots);
    if (scope !== undefined) options.scope = scope;
    else if (currentWorkspace === undefined) options.scope = 'allowed';
    if (currentWorkspace !== undefined) options.currentWorkspace = currentWorkspace;
    if (callerRoots !== undefined) options.callerRoots = callerRoots;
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
    return compactResponse(body, { verbose });
  }

  /** `GET` / `POST /bridge/dialogue-library/list` */
  async function handleDialogueList(ctx) {
    if (!dialogueLibrary) return dialogueUnavailable('list');
    const params = dialogueParams(ctx);
    const request = dialoguePolicyOptions(params);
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
    const request = dialoguePolicyOptions(params);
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
      libraryStatus = await dialogueLibrary.status(dialoguePolicyOptions(params));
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
      requestId: asText(forwarded.requestId).trim() || undefined,
      prompt: asText(forwarded.prompt !== undefined ? forwarded.prompt : forwarded.question),
      metadata: {
        source: 'bridge_peer_async',
        clientId: ctx.clientId,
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
  function handlePeerJobStatus(ctx, provider) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const jobId = asText(body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'JOB_ID_REQUIRED', provider, error: 'jobId is required' },
      };
    }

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

    const caller = asText(body.caller).trim() || ctx.clientId || 'dsh';
    const requestedWaitMs =
      body.timeoutMs !== undefined ? body.timeoutMs : body.waitTimeoutMs;
    const budget = computeEffectiveWaitBudget({
      caller,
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
    const owner = asText(active.clientId || active.owner || active.ownerClientId).trim();
    if (owner !== '' && asText(ctx.clientId).trim() !== '' && owner !== asText(ctx.clientId).trim()) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'JOB_OWNERSHIP_DENIED',
          provider,
          jobId,
          owner,
          error: `job ${jobId} belongs to client ${owner}`,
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
    if (provider === 'codex' && action === 'consult') {
      // Never trust forged internal flags from the request body.
      delete forwarded._isolatedTextConsult;
      delete forwarded._trustedNonGitConsult;
      const cwd = asText(forwarded.cwd).trim();
      const hasFiles = Array.isArray(forwarded.files)
        ? forwarded.files.length > 0
        : forwarded.files !== undefined && forwarded.files !== null;
      const hasThreadId = asText(forwarded.threadId).trim() !== '';
      if (cwd === '' && !hasFiles && !hasThreadId) {
        // Text-only consults run in an isolated empty dir with --skip-git-repo-check.
        isolatedCodexRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), 'tri-codex-'));
        forwarded.cwd = isolatedCodexRoot;
        forwarded._isolatedTextConsult = true;
      } else if (cwd !== '' && path.isAbsolute(cwd) && !hasThreadId &&
          !isSensitiveCredentialPath(cwd) && !isUncPath(cwd)) {
        // A real local project root (host-registered, configured allow root, or
        // carrying project markers) may be used for this read-only consult
        // without registering it or widening the exec boundary.
        const resolved = resolveLocalProjectCandidate(cwd);
        const roots = currentWorkspaceRoots();
        const registered = roots.some(root => sameWorkspaceKey(root, cwd) ||
          (resolved !== '' && sameWorkspaceKey(root, resolved)));
        let isGitRepo = false;
        try {
          isGitRepo = detectGitWorktree(resolved !== '' ? resolved : cwd)?.isGitRepo === true;
        } catch {
          isGitRepo = false;
        }
        if (!registered && !isGitRepo) {
          let hostHit = false;
          if (hostAdapter && typeof hostAdapter.ensureWorkspace === 'function') {
            try {
              const hit = await hostAdapter.ensureWorkspace(cwd, { autoRegister: false });
              hostHit = hit?.source === 'host' &&
                asText(hit.workspaceRoot).trim() !== '' &&
                sameWorkspaceKey(hit.workspaceRoot, cwd);
            } catch {
              hostHit = false;
            }
          }
          const localHit = resolved !== '' &&
            (matchesConfiguredAllowRoot(resolved) || hasProjectMarker(resolved));
          if (hostHit || localHit) forwarded._trustedNonGitConsult = true;
        }
      }
    }
    if (provider === 'agy') {
      if (action === 'review' && (forwarded.requirementText || forwarded.diffText)) {
        forwarded.prompt = [
          asText(forwarded.prompt).trim() || 'Review the supplied material for concrete defects.',
          forwarded.requirementText && 'Requirements:\n' + asText(forwarded.requirementText),
          forwarded.diffText && 'Diff:\n' + asText(forwarded.diffText),
        ].filter(Boolean).join('\n\n');
      }
      const cwd = asText(forwarded.cwd).trim();
      const alias = asText(forwarded.workspaceRoot).trim();
      const requested = cwd || alias;
      const roots = currentWorkspaceRoots();
      const sameRoot = (a, b) => store.normalizeWorkspaceKey(a) === store.normalizeWorkspaceKey(b);
      let root = requested ? roots.find(candidate => sameRoot(candidate, requested)) : roots[0];
      if (!root && requested && path.isAbsolute(requested)) {
        // A cold or partially warm store may not yet have seen lifecycle events for another DSH project.
        // Only an exact host registry match counts. Never register a consult as an exec root.
        const hit = await hostAdapter?.ensureWorkspace?.(requested, { autoRegister: false });
        if (hit?.source === 'host' && hit.workspaceRoot && sameRoot(hit.workspaceRoot, requested)) {
          root = hit.workspaceRoot;
        }
        // A real local project directory may be used as the read-only root for
        // this one consult even when the store has not registered it yet. This
        // must NEVER call store.registerWorkspace(): a consult may not widen the
        // exec boundary.
        if (!root && (!cwd || !alias || sameRoot(cwd, alias))) {
          const resolved = resolveLocalProjectCandidate(requested);
          if (resolved !== '' && (matchesConfiguredAllowRoot(resolved) || hasProjectMarker(resolved))) {
            root = resolved;
          }
        }
      }
      if (!roots.length && !requested && !forwarded.files?.length && !forwarded.conversationId &&
          (action === 'consult' || asText(forwarded.prompt).trim())) {
        // Text-only peer turns need a cwd even before DSH opens its first session.
        isolatedAgyRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), 'tri-agy-'));
        root = isolatedAgyRoot;
      }
      if (!root || (cwd && alias && !sameRoot(cwd, alias))) {
        return { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_ALLOWED', provider,
          error: 'Use a registered workspace root or omit cwd for a text-only consultation.' } };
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

  async function handleExec(ctx) {
    if (requireServerTicket) {
      const verdict = ticketManager.verifyAndConsume(readExecTicket(ctx), { scope: 'exec' });
      if (!verdict || verdict.ok !== true) {
        return {
          status: 403,
          body: {
            ok: false,
            code: 'EXEC_TICKET_REQUIRED',
            error: asText(verdict && verdict.reason) || 'a valid one-shot exec ticket is required',
          },
        };
      }
    }

    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const roots = currentWorkspaceRoots();
    const requestedWorkspace = asText(body.workspaceRoot).trim() || asText(body.cwd).trim();
    if (
      requestedWorkspace !== '' &&
      path.isAbsolute(requestedWorkspace) &&
      !isUncPath(requestedWorkspace) &&
      !isSensitiveCredentialPath(requestedWorkspace) &&
      !roots.some((root) => sameWorkspaceKey(root, requestedWorkspace))
    ) {
      const adopted = await adoptWorkspaceForExec(requestedWorkspace);
      if (adopted !== '' && !roots.some((root) => sameWorkspaceKey(root, adopted))) {
        roots.push(adopted);
      }
    }
    if (roots.length === 0) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'WORKSPACE_NOT_ALLOWED',
          error: 'no workspace is registered or configured on this bridge',
        },
      };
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
      // Async exec: submit returns a jobId immediately; jobId claims status/result
      // (optionally waiting waitTimeoutMs). Sync callers leave both unset.
      ...(body.async === true ? { async: true } : {}),
      ...(asText(body.jobId).trim() !== '' ? { jobId: asText(body.jobId).trim() } : {}),
      ...(body.waitTimeoutMs !== undefined && body.waitTimeoutMs !== null
        ? { waitTimeoutMs: body.waitTimeoutMs }
        : {}),
      ...(asText(body.action).trim() !== '' ? { action: asText(body.action).trim() } : {}),
      // The caller can never widen the boundary: roots come from the server.
      allowedWorkspaces: roots,
    };

    const result = await engine.exec(request);
    // Async exec claim: an unknown jobId is 404, while a valid job handle is 200
    // (including still-running or a command that exited non-zero).
    if (result && result.ok === false && result.code === 'EXEC_JOB_NOT_FOUND') {
      return { status: 404, body: result };
    }
    // A child that actually started and exited non-zero is a command result,
    // not a bridge/executor failure: return HTTP 200 with commandFailed: true so
    // callers can tell "the command ran and failed" from "the bridge refused".
    if (
      result &&
      result.ok === false &&
      result.code === 'EXEC_FAILED' &&
      typeof result.exitCode === 'number' &&
      result.timedOut !== true
    ) {
      return { status: 200, body: { ...result, commandFailed: true } };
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

  async function handleSessionCreate(ctx) {
    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const payload = {
      cwd: body.cwd,
      workspaceRoot: body.workspaceRoot,
      clientId: ctx.clientId,
      threadOrConvId: body.threadOrConvId,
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

    let baseResult = null;
    let idempotentHit = false;

    // 1) requestId idempotency is checked BEFORE creating or prompting anything.
    if (requestId !== '') {
      const existing = readSessionCreateIdempotency(requestId);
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
        idempotentHit = true;
        baseResult = {
          ...(existing.baseResult && typeof existing.baseResult === 'object' ? existing.baseResult : {}),
          ok: true,
          sessionId: existing.sessionId,
        };
      }
    }

    // 2) First creation: never pass `wait: true` to the adapter; the unified
    //    wait/receipt path below must remain the only wait implementation.
    if (!idempotentHit) {
      baseResult =
        hostAdapter && typeof hostAdapter.createSession === 'function'
          ? await hostAdapter.createSession(payload)
          : store.createSession(payload);
      if (
        requestId !== '' &&
        baseResult &&
        baseResult.ok === true &&
        asText(baseResult.sessionId).trim() !== ''
      ) {
        // Persist BEFORE any wait so a retry (or concurrent retry) reuses the
        // same session and never sends the prompt twice.
        writeSessionCreateIdempotency(requestId, {
          fingerprint,
          sessionId: asText(baseResult.sessionId).trim(),
          baseResult,
          createdAt: Date.now(),
        });
      }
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
      sinceSeq: 0,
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
    const body = ctx.body;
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
    const body = ctx.body;
    const payload = { sessionId: body.sessionId, reason: body.reason, turnId: body.turnId };
    const target = store.getSession(body.sessionId);
    if (target && target.clientId !== ctx.clientId) {
      return {status:403, body:{ok:false, code:'SESSION_CLIENT_MISMATCH'}};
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
  function handleReadonlyReadBatch(ctx) {
    return readonlyReadBatch(ctx.body, { allowedRoots: currentReadonlyWorkspaceRoots() });
  }

  function handleReadonlySearch(ctx) {
    return readonlySearch(ctx.body, { allowedRoots: currentReadonlyWorkspaceRoots() });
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

  // Chunk A: read-scope read-only file I/O (hard-locked, deterministic, no writes).
  define('POST', '/bridge/readonly/read-batch', 'read', handleReadonlyReadBatch);
  define('POST', '/bridge/readonly/search', 'read', handleReadonlySearch);

  define('POST', '/bridge/plan-chunks', 'consult', handlePlanChunks);
  define('POST', '/bridge/chunks/dispatch', 'exec', handleDispatchChunks);

  define('POST', '/bridge/exec', 'exec', handleExec);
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
        originHostname = normalizeHostname(new URL(originRaw).hostname);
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
    return handler(ctx);
  }

  // ---- HTTP transport ----------------------------------------------------

  const requestedHost = asText(opts.host).trim() || DEFAULT_BRIDGE_HOST;
  if (!isLoopbackHostname(normalizeHostname(requestedHost)) && opts.allowNonLoopback !== true) {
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
      if (!res.headersSent) sendJson(res, outcome.status, outcome.body);
    };

    run().catch((error) => {
      if (!res.headersSent) {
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
    server.listen({ host: requestedHost, port });
  });

  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  const boundHost = requestedHost;
  const url = `http://${boundHost}:${boundPort}`;
  const startedAt = Date.now();
  const pid = process.pid;

  // ---- discovery files: one per client, 0600, atomically replaced ----
  /** @type {Record<string, string>} */
  const discoveryFiles = {};
  if (discoveryDir !== '') {
    fs.mkdirSync(discoveryDir, { recursive: true });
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
        readSecret: record.readSecret,
        consultSecret: record.consultSecret,
        execSecret: record.execSecret,
      });
      discoveryFiles[clientId] = target;
    }
  }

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
    /** P0-E/P0-F shared async Job kernel; `dsh-tools.mjs` reuses this instance. */
    jobRuntime,
    jobReconcile,
    dialogueLibrary,
    dialogueSyncScheduler,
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
      for (const file of Object.values(discoveryFiles)) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* the file may already be gone */
        }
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
