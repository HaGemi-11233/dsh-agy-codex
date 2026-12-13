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
import { ExecTicketManager } from './security-policy.mjs';
import { ExecEngine } from './exec-engine.mjs';
import { BridgeStore } from './bridge-store.mjs';
import { planChunks } from '../orchestration/chunk-planner.mjs';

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
 *   execTicketManager?: object,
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
  const hostAdapter = opts.hostAdapter && typeof opts.hostAdapter === 'object' ? opts.hostAdapter : null;
  const codexDriver = opts.codexDriver && typeof opts.codexDriver === 'object' ? opts.codexDriver : null;
  const agyDriver = opts.agyDriver && typeof opts.agyDriver === 'object' ? opts.agyDriver : null;

  const configuredWorkspaces = Array.isArray(opts.allowedWorkspaces)
    ? opts.allowedWorkspaces.map((root) => asText(root).trim()).filter(Boolean)
    : [];

  const engine =
    opts.engine && typeof opts.engine === 'object'
      ? opts.engine
      : new ExecEngine({ allowedWorkspaces: configuredWorkspaces });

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
    return roots;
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
      },
    };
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

  function handleQuote(ctx) {
    const result = store.quoteSession(withCallerClient(ctx.body, ctx.clientId));
    return { status: result && result.ok === false ? 400 : 200, body: result };
  }

  async function handleWait(ctx) {
    const body = ctx.body;
    // P1-1: forward the two refinement knobs explicitly. The store owns their
    // defaults (`waitMode` -> legacy, `compactUnsettled` -> true), so passing
    // `undefined` keeps every existing caller on the legacy envelope.
    const result = await store.waitForActivity({
      ...body,
      clientId: ctx.clientId,
      waitMode: body.waitMode,
      compactUnsettled: body.compactUnsettled,
    });
    return { status: result && result.ok === false ? 400 : 200, body: result };
  }

  async function handleWaitBatch(ctx) {
    const body = ctx.body;
    // P1-1: same passthrough for the shared-deadline batch route; per-target
    // overrides inside `targets[i]` keep precedence in the store.
    const result = await store.waitBatch({
      ...body,
      clientId: ctx.clientId,
      waitMode: body.waitMode,
      compactUnsettled: body.compactUnsettled,
    });
    return { status: result && result.ok === false ? 400 : 200, body: result };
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
        quotas: readQuotaSnapshot(),
        drivers: { agy, codex },
      },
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
    if (provider === 'agy') {
      const roots = currentWorkspaceRoots();
      forwarded.cwd = asText(forwarded.cwd).trim() || roots[0];
      if (!forwarded.cwd || !roots.some(root => store.normalizeWorkspaceKey(root) === store.normalizeWorkspaceKey(forwarded.cwd))) {
        return { status: 403, body: {ok:false, code:'WORKSPACE_NOT_ALLOWED', provider} };
      }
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
   * `POST /bridge/peer/codex/status` — poll one async consult job.
   *
   * Consult-scope only (the route table enforces it): the payload is a job view,
   * never a provider turn, so no zero-hop/sandbox lock is needed here.
   *
   * @param {{body: Record<string, unknown>}} ctx
   * @returns {{status: number, body: object}}
   */
  function handlePeerStatus(ctx) {
    const provider = 'codex';
    const driver = codexDriver;
    if (!driver || typeof driver.getConsultJob !== 'function') {
      return {
        status: 501,
        body: {
          ok: false,
          code: 'CONSULT_JOB_UNAVAILABLE',
          provider,
          error: 'codex driver cannot report consult jobs',
        },
      };
    }
    const jobId = asText(ctx.body && ctx.body.jobId).trim();
    if (jobId === '') {
      return {
        status: 400,
        body: { ok: false, code: 'JOB_ID_REQUIRED', provider, error: 'jobId is required' },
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

    const roots = currentWorkspaceRoots();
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

    const body = ctx.body;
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
      // The caller can never widen the boundary: roots come from the server.
      allowedWorkspaces: roots,
    };

    const result = await engine.exec(request);
    return { status: result && result.ok === true ? 200 : 400, body: result };
  }

  async function handleSessionCreate(ctx) {
    const body = ctx.body;
    const payload = {
      cwd: body.cwd,
      workspaceRoot: body.workspaceRoot,
      clientId: ctx.clientId,
      threadOrConvId: body.threadOrConvId,
      title: body.title,
      prompt: body.prompt,
    };
    const result =
      hostAdapter && typeof hostAdapter.createSession === 'function'
        ? await hostAdapter.createSession(payload)
        : store.createSession(payload);
    return { status: result && result.ok === false ? 400 : 200, body: result };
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
  define('POST', '/bridge/notify', 'read', handleNotify);
  define('POST', '/bridge/ask', 'read', handleAsk);
  define('POST', '/bridge/approve', 'read', handleApprove);
  define('GET', '/bridge/usage', 'read', handleUsage);
  define('GET', '/bridge/cli-sessions', 'read', handleCliSessions);
  define('POST', '/bridge/cli-sessions', 'read', handleCliSessions);

  define('POST', '/bridge/plan-chunks', 'consult', handlePlanChunks);

  define('POST', '/bridge/exec', 'exec', handleExec);
  define('POST', '/bridge/session/create', 'exec', handleSessionCreate);
  define('POST', '/bridge/session/send', 'exec', handleSessionSend);
  define('POST', '/bridge/session/cancel', 'exec', handleSessionCancel);

  const PEER_ROUTE_RE = /^\/bridge\/peer\/(agy|codex)\/(consult|review)$/;

  // P2 async consult handles live on their own consult-scope route, so the
  // existing peer pattern (and every tool name riding on it) stays untouched.
  define('POST', '/bridge/peer/codex/status', 'consult', handlePeerStatus);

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
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* socket teardown is best-effort */
        }
      }
      sockets.clear();
      for (const file of Object.values(discoveryFiles)) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* the file may already be gone */
        }
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        // close() waits for in-flight sockets that we just destroyed; a short
        // grace timer guarantees the promise settles even if one lingers.
        setTimeout(resolve, 1000).unref?.();
      });
      return { ok: true, closed: true };
    },
  };

  return handle;
}

/** Backwards/alternate name kept for callers that prefer the short form. */
export const startBridgeServer = startUnifiedBridgeServer;

export default { startUnifiedBridgeServer, startBridgeServer };
