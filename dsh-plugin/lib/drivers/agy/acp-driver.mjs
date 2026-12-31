/**
 * `acp-driver.mjs` — hardened AGY ACP (stdio JSON-RPC) client (P1-C).
 *
 * Fused hardening over the legacy bridge client:
 *   - the child environment passes through `buildAgySpawnEnv`: by default it
 *     strips both vendors' billing keys and every `*BRIDGE*` variable, and only
 *     an explicit `DSH_BRIDGE_ALLOW_AGY_BYOK=1` opt-in forwards
 *     `GEMINI_API_KEY` (+ optional `GOOGLE_GEMINI_BASE_URL`) to the AGY child;
 *   - AGY ACP runs with terminal sandboxing and no supplied MCP servers;
 *   - `session/request_permission` is answered synchronously through
 *     `evaluateAgyPermissionRequest`: in read-only / headless mode a write,
 *     command or unknown request is denied immediately and the turn never
 *     blocks waiting for a human.
 *
 * Zero external dependencies; Node.js >= 22 built-in ESM only.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killProcessTree } from '../../core/exec-engine.mjs';
import { resolveDispatchModelSelection } from '../../core/model-catalog.mjs';

import { sanitizePeerSpawnEnv, sanitizeSpawnEnv } from '../../core/security-policy.mjs';

import { evaluateAgyPermissionRequest } from './permission-policy.mjs';

/* AGY plug-ins can write startup logs into the process working directory.
 * Use a private launch directory. The project is supplied explicitly to AGY. */
export function spawnAgyChild(binary, args, options) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-launch-'));
  const cleanup = () => {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* a closing plug-in may still hold its log */ }
  };
  try {
    const child = spawn(binary, args, { ...options, cwd, windowsHide: true, detached: process.platform !== 'win32' });
    child.once('close', cleanup);
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function stopAgyChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  killProcessTree(child.pid);
}

const PROTOCOL_VERSION = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_LINE_CHARS = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 16 * 1024;

/** @type {Set<AcpClient>} */
const activeClients = new Set();

/**
 * @param {string} message
 * @param {string} [code]
 * @param {unknown} [data]
 * @returns {Error & { code?: string, data?: unknown }}
 */
function rpcError(message, code = 'ACP_RPC_ERROR', data) {
  const error = new Error(message);
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

/**
 * Pick the ACP permission option id that matches a decision.
 *
 * @param {Array<Record<string, any>>} options
 * @param {'allow'|'deny'} decision
 * @returns {string}
 */
function pickPermissionOption(options, decision) {
  if (!Array.isArray(options)) return '';
  const allowKinds = ['allow_always', 'allow_once', 'allow'];
  const denyKinds = ['reject_always', 'reject_once', 'deny'];
  const wanted = decision === 'allow' ? allowKinds : denyKinds;

  for (const kind of wanted) {
    for (const option of options) {
      if (!option || typeof option !== 'object') continue;
      const optionId = String(option.optionId || option.id || '').trim();
      if (optionId === '') continue;
      const optionKind = String(option.kind || option.name || '').toLowerCase();
      const optionName = String(option.name || '').toLowerCase();
      if (optionKind === kind || optionName.includes(kind.replace(/_/g, ' '))) return optionId;
    }
  }
  return '';
}

/**
 * @param {unknown} update
 * @returns {string}
 */
function updateText(update) {
  if (!update || typeof update !== 'object') return '';
  const record = /** @type {Record<string, any>} */ (update);
  const content = record.content;
  if (typeof record.text === 'string') return record.text;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
        .join('');
    }
  }
  if (Array.isArray(record.content)) {
    return record.content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function defaultEnv() {
  return process.env;
}

const AGY_BYOK_ENV_FLAG = 'DSH_BRIDGE_ALLOW_AGY_BYOK';
const AGY_BYOK_TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/**
 * Case-insensitive lookup that ignores missing and blank values.
 *
 * @param {Record<string, string|undefined>|null|undefined} env
 * @param {string} targetKey
 * @returns {string|undefined}
 */
function lookupEnvNonEmpty(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  const wanted = String(targetKey).toUpperCase();
  let found;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== wanted) continue;
    const value = env[key];
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.trim() === '') continue;
    found = text;
  }
  return found;
}

/**
 * `DSH_BRIDGE_ALLOW_AGY_BYOK` opt-in gate: default off; only
 * `1` / `true` / `yes` / `on` (trimmed, case-insensitive) enables BYOK.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isAgyByokEnabled(env = process.env) {
  const raw = lookupEnvNonEmpty(env, AGY_BYOK_ENV_FLAG);
  if (raw === undefined) return false;
  return AGY_BYOK_TRUTHY.has(raw.trim().toLowerCase());
}

/**
 * Build the AGY child-process environment.
 *
 * Default (off): identical to `sanitizePeerSpawnEnv` (all vendor keys and every
 * `*BRIDGE*` variable stripped). Explicit opt-in (`DSH_BRIDGE_ALLOW_AGY_BYOK`
 * truthy): forwards only non-empty `GEMINI_API_KEY` and optional
 * `GOOGLE_GEMINI_BASE_URL`; everything else remains stripped, including the
 * opt-in flag itself.
 *
 * Design note & deliberate security trade-off:
 * Antigravity Desktop App stores its BYOK key in the OS credential manager
 * (`antigravity.byok`), whereas upstream `agy` CLI currently does not share
 * that credential store and only reads `GEMINI_API_KEY` from the environment.
 * This bridge DELIBERATELY refuses to read `antigravity.byok` from the OS
 * credential store on the user's behalf: touching another application's
 * keychain breaks least privilege and auditability. Instead, CLI BYOK remains
 * off by default and strictly opt-in via host environment variables until
 * upstream `agy` CLI natively shares the Desktop App's BYOK store.
 *
 * @param {Record<string, string|undefined>} [baseEnv]
 * @returns {Record<string, string>}
 */
export function buildAgySpawnEnv(baseEnv = process.env) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  if (!isAgyByokEnabled(source)) return sanitizePeerSpawnEnv(source);

  /** @type {Record<string, string>} */
  const extraAllowed = {};
  const geminiApiKey = lookupEnvNonEmpty(source, 'GEMINI_API_KEY');
  if (geminiApiKey !== undefined) extraAllowed.GEMINI_API_KEY = geminiApiKey;
  const geminiBaseUrl = lookupEnvNonEmpty(source, 'GOOGLE_GEMINI_BASE_URL');
  if (geminiBaseUrl !== undefined) extraAllowed.GOOGLE_GEMINI_BASE_URL = geminiBaseUrl;

  return sanitizeSpawnEnv(source, { stripBridgeVars: true, extraAllowed });
}

/**
 * ACP client speaking newline-delimited JSON-RPC over the `agy acp` stdio
 * transport. Instances are tracked so `closeAllAcpSessions()` can reap them.
 */
export class AcpClient {
  /**
   * @param {{
   *   agyBin?: string,
   *   extraArgs?: string[],
   *   cwd?: string,
   *   env?: Record<string,string|undefined>|Function,
   *   sandboxMode?: string,
   *   headlessDenyOnAsk?: boolean,
   *   allowedWorkspaces?: string[],
   *   ignoreUserConfig?: boolean,
   *   requestTimeoutMs?: number,
   *   connectTimeoutMs?: number,
   *   idleTimeoutMs?: number,
   *   logger?: object|null,
   * }} [options]
   */
  constructor({
    agyBin,
    extraArgs = [],
    cwd = process.cwd(),
    env,
    sandboxMode = 'read-only',
    headlessDenyOnAsk = true,
    allowedWorkspaces = [],
    ignoreUserConfig = true,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    idleTimeoutMs = 300_000,
    logger = null,
  } = {}) {
    this.agyBin = String(agyBin || process.env.AGY_BIN || 'agy');
    this.extraArgs = Array.isArray(extraArgs)
      ? extraArgs.filter((arg) => typeof arg === 'string' && arg !== '')
      : [];
    this.baseCwd = String(cwd || process.cwd());
    this.env = env;
    this.sandboxMode = String(sandboxMode || 'read-only');
    this.headlessDenyOnAsk = headlessDenyOnAsk !== false;
    this.allowedWorkspaces = Array.isArray(allowedWorkspaces)
      ? allowedWorkspaces.map((root) => String(root || '').trim()).filter(Boolean)
      : [];
    this.ignoreUserConfig = ignoreUserConfig !== false;
    this.requestTimeoutMs =
      Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
        ? Number(requestTimeoutMs)
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.connectTimeoutMs =
      Number.isFinite(Number(connectTimeoutMs)) && Number(connectTimeoutMs) > 0
        ? Number(connectTimeoutMs)
        : DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) >= 0 ? Number(idleTimeoutMs) : 0;
    this.logger = logger;

    this.child = null;
    this.connected = false;
    this.connectPromise = null;
    this.disposed = false;
    this.nextId = 0;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    this.pending = new Map();
    /** @type {Map<string, Record<string, any>>} keyed by ACP sessionId */
    this.sessions = new Map();
    this.buffer = '';
    this.stderrText = '';
    this.idleTimer = null;

    activeClients.add(this);
  }

  /**
   * Synchronous permission decision used by the JSON-RPC callback.
   *
   * @param {unknown} request
   * @returns {{ decision: 'allow'|'deny'|'ask', code: string, reason: string }}
   */
  evaluatePermission(request) {
    return evaluateAgyPermissionRequest(request, {
      sandboxMode: this.sandboxMode,
      headlessDenyOnAsk: this.headlessDenyOnAsk,
      allowedWorkspaces: this.allowedWorkspaces,
      cwd: this.baseCwd,
    });
  }

  /**
   * @returns {string[]}
   */
  buildSpawnArgs() {
    const args = [];

    args.push(...this.extraArgs);
    args.push('acp', '--sandbox', '--process-per-session', '--add-dir', this.baseCwd);
    return args;
  }

  /**
   * Spawn and initialize once. Concurrent callers share the same promise.
   *
   * @returns {Promise<void>}
   */
  async ensureConnected() {
    if (this.disposed) throw rpcError('ACP client has been disposed', 'PRE_STREAM_ERROR');
    if (this.connected && this.child) return;
    if (this.connectPromise) return this.connectPromise;
    const promise = this.#connect().finally(() => {
      if (this.connectPromise === promise) this.connectPromise = null;
    });
    this.connectPromise = promise;
    return promise;
  }

  async #connect() {
    const args = this.buildSpawnArgs();
    const envSource = typeof this.env === 'function' ? this.env() : this.env;
    const env = buildAgySpawnEnv(
      envSource && typeof envSource === 'object' ? { ...process.env, ...envSource } : defaultEnv(),
    );

    let child;
    try {
      child = spawnAgyChild(this.agyBin, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
    } catch (error) {
      throw rpcError(`spawn ${this.agyBin} failed: ${error && error.message ? error.message : String(error)}`, 'PRE_STREAM_ERROR');
    }

    this.child = child;
    this.connected = false;
    this.buffer = '';
    this.stderrText = '';
    this.#attachHandlers(child);

    try {
      await this.#request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        { timeoutMs: this.connectTimeoutMs },
      );
      if (this.child !== child) throw rpcError('ACP process exited during initialize', 'PRE_STREAM_ERROR');
      this.connected = true;
    } catch (error) {
      this.#teardownChild(child);
      const detail = this.stderrText.trim();
      throw rpcError(
        `ACP initialize failed: ${error && error.message ? error.message : String(error)}${detail ? ` | stderr: ${detail.slice(-500)}` : ''}`,
        'PRE_STREAM_ERROR',
        error && error.data,
      );
    }
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   */
  #attachHandlers(child) {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => this.#onStdout(String(chunk)));
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      if (this.stderrText.length >= MAX_STDERR_CHARS) return;
      this.stderrText += text.slice(0, MAX_STDERR_CHARS - this.stderrText.length);
    });
    child.stdin?.on('error', () => {});
    child.on('error', (error) => this.#onProcessGone(child, error));
    child.on('close', () => this.#onProcessGone(child, null));
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   * @param {Error|null} error
   */
  #onProcessGone(child, error) {
    if (this.child === child) {
      this.child = null;
      this.connected = false;
    }
    const reason = error ? error.message : 'ACP process exited';
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(rpcError(reason, 'ACP_PROCESS_EXIT'));
      this.pending.delete(id);
    }
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   */
  #teardownChild(child) {
    if (this.child === child) {
      this.child = null;
      this.connected = false;
    }
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      stopAgyChild(child);
    } catch {
      /* ignore */
    }
  }

  /**
   * @param {string} chunk
   */
  #onStdout(chunk) {
    const text = String(chunk || '');
    if (text === '') return;
    this.buffer += text;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line !== '') this.#onLine(line);
      index = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_LINE_CHARS) this.buffer = '';
  }

  /**
   * @param {string} line
   */
  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(message.id));
      if (message.error) {
        pending.reject(
          rpcError(
            String((message.error && message.error.message) || 'ACP request failed'),
            'ACP_RPC_ERROR',
            message.error,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === 'string') {
      this.#handleServerRequest(message).catch((error) => {
        this.logger?.warn?.(`[acp] server request failed: ${error && error.message ? error.message : String(error)}`);
      });
    }
  }

  /**
   * @param {Record<string, any>} message
   */
  async #handleServerRequest(message) {
    const method = String(message.method || '');
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    if (method === 'session/request_permission') {
      // Synchronous decision: never await a human in a headless turn.
      const decision = this.evaluatePermission(params);
      let outcome = { outcome: 'cancelled' };
      if (decision.decision === 'allow' || decision.decision === 'deny') {
        const optionId = pickPermissionOption(params.options, decision.decision);
        if (optionId !== '') outcome = { outcome: 'selected', optionId };
      }
      this.#write({ jsonrpc: '2.0', id: message.id, result: { outcome } });
      return;
    }

    if (method === 'session/update') {
      const session = this.sessions.get(String(params.sessionId || ''));
      const turn = session && session.turn;
      if (turn && typeof turn.onUpdate === 'function') {
        try {
          turn.onUpdate(params.update || params);
        } catch {
          /* progress listeners must never break the RPC loop */
        }
      }
      return;
    }

    this.#write({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  /**
   * @param {Record<string, unknown>} payload
   */
  #write(payload) {
    const child = this.child;
    if (!child || !child.stdin || typeof child.stdin.write !== 'function') return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      /* the close handler settles pending requests */
    }
  }

  /**
   * @param {string} method
   * @param {object} params
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  #request(method, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(rpcError(`ACP request timed out: ${method}`, 'ACP_TIMEOUT'));
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  /**
   * @param {{ cwd?: string, addDirs?: string[] }} [options]
   * @returns {Promise<{ sessionId: string }>}
   */
  async startSession({ cwd = '', addDirs = [] } = {}) {
    const params = {
      cwd: String(cwd || this.baseCwd),
      mcpServers: [],
    };
    const extraDirs = Array.isArray(addDirs) ? addDirs.filter((dir) => typeof dir === 'string' && dir.trim() !== '') : [];
    if (extraDirs.length > 0) params.additionalDirectories = extraDirs;

    const result = await this.#request('session/new', params, { timeoutMs: this.connectTimeoutMs });
    const sessionId = String((result && result.sessionId) || '').trim();
    if (sessionId === '') throw rpcError('session/new returned no sessionId', 'ACP_RPC_ERROR');
    const session = {
      sessionId, cwd: params.cwd, turn: null,
      currentModelId: String(result?.models?.currentModelId || '').trim(),
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  /** A JSON-RPC success acknowledges the switch. Never infer success from the prompt alone. */
  async setModel({ sessionId, modelId, timeoutMs = this.requestTimeoutMs }) {
    const response = await this.#request('session/set_model', { sessionId, modelId }, { timeoutMs });
    if (!response || response.ok === false || response.success === false) return '';
    return String(response.currentModelId || response.modelId || response.models?.currentModelId || modelId).trim();
  }

  /**
   * @param {{ sessionId: string, prompt: string, timeoutMs?: number, onUpdate?: Function }} input
   * @returns {Promise<{ text: string, usage: object|null, elapsedMs: number }>}
   */
  async prompt({ sessionId, prompt, timeoutMs = this.requestTimeoutMs, onUpdate = null } = {}) {
    const session = this.sessions.get(String(sessionId || ''));
    if (!session) throw rpcError(`unknown ACP session: ${sessionId}`, 'ACP_RPC_ERROR');
    if (session.turn) throw rpcError(`ACP session ${sessionId} is busy`, 'ACP_RPC_ERROR');

    const startedAt = Date.now();
    const turn = { text: '', usage: null, startedAt, onUpdate: typeof onUpdate === 'function' ? onUpdate : null };
    session.turn = turn;

    const collect = (update) => {
      if (!update || typeof update !== 'object') return;
      const text = updateText(update);
      if (text !== '') turn.text += text;
      const usage = update.usage || update.tokenCount || update.token_count;
      if (usage && typeof usage === 'object') turn.usage = usage;
    };
    const previous = turn.onUpdate;
    turn.onUpdate = (update) => {
      collect(update);
      if (previous) previous(update);
    };

    try {
      const result = await this.#request(
        'session/prompt',
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: String(prompt || '') }],
        },
        { timeoutMs },
      );
      const resultText = result && typeof result.text === 'string' ? result.text : updateText(result);
      return {
        text: turn.text || resultText || '',
        usage: turn.usage,
        elapsedMs: Date.now() - startedAt,
        result,
      };
    } finally {
      session.turn = null;
    }
  }

  /**
   * Gracefully close the transport. Safe to call multiple times.
   *
   * @returns {Promise<void>}
   */
  async close() {
    this.disposed = true;
    activeClients.delete(this);
    const child = this.child;
    this.child = null;
    this.connected = false;
    this.connectPromise = null;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(rpcError('ACP client closed', 'ACP_CLOSED'));
      this.pending.delete(id);
    }
    if (!child) return;

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          stopAgyChild(child);
        } catch {
          /* ignore */
        }
        finish();
      }, CLOSE_TIMEOUT_MS);
      timer.unref?.();
      child.once('close', () => {
        clearTimeout(timer);
        finish();
      });
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        stopAgyChild(child);
      } catch {
        /* ignore */
      }
    });
  }
}

/**
 * One-shot ACP turn used by the AGY driver.
 *
 * @param {{
 *   task?: string,
 *   prompt?: string,
 *   cwd?: string,
 *   addDirs?: string[],
 *   agyBin?: string,
 *   extraArgs?: string[],
 *   env?: Record<string,string|undefined>|Function,
 *   model?: string,
 *   conversationId?: string,
 *   allowedWorkspaces?: string[],
 *   sandboxMode?: string,
 *   headlessDenyOnAsk?: boolean,
 *   timeoutSec?: number,
 *   client?: AcpClient,
 *   keepAlive?: boolean,
 *   onProgress?: Function,
 * }} [opts]
 * @returns {Promise<object>}
 */
export async function runViaAcp(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const startedAt = Date.now();
  const ownsClient = !(options.client instanceof AcpClient);
  const client =
    options.client instanceof AcpClient
      ? options.client
      : new AcpClient({
          agyBin: options.agyBin,
          extraArgs: options.extraArgs,
          cwd: options.cwd,
          env: options.env,
          sandboxMode: options.sandboxMode || 'read-only',
          headlessDenyOnAsk: options.headlessDenyOnAsk !== false,
          allowedWorkspaces: options.allowedWorkspaces || (options.cwd ? [String(options.cwd)] : []),
          ignoreUserConfig: options.ignoreUserConfig !== false,
        });

  try {
    await client.ensureConnected();
    const session = await client.startSession({
      cwd: options.cwd || client.baseCwd,
      addDirs: options.addDirs,
    });
    const prompt = String(options.task ?? options.prompt ?? '');
    const timeoutMs =
      Number.isFinite(Number(options.timeoutSec)) && Number(options.timeoutSec) > 0
        ? Number(options.timeoutSec) * 1000
        : client.requestTimeoutMs;
    const { model: requestedModel } = resolveDispatchModelSelection(options.model);
    let confirmedModel = session.currentModelId || '';
    let switchFailure = '';
    if (requestedModel && requestedModel !== confirmedModel) {
      try {
        confirmedModel = await client.setModel({ sessionId: session.sessionId, modelId: requestedModel, timeoutMs });
        if (!confirmedModel) switchFailure = 'unconfirmed';
      } catch (error) {
        // A failed switch never replays a prompt or claims the requested model.
        confirmedModel = '';
        switchFailure = error?.code === 'ACP_TIMEOUT' ? 'timeout' : 'rejected';
      }
    }
    const turned = await client.prompt({
      sessionId: session.sessionId,
      prompt,
      timeoutMs,
      onUpdate: options.onProgress,
    });
    confirmedModel = String(turned.result?.modelId || turned.result?.model || confirmedModel || '').trim();
    return {
      ok: true,
      provider: 'agy',
      engine: 'acp',
      text: turned.text,
      conversationId: session.sessionId,
      requestedModel,
      confirmedModel: confirmedModel || null,
      model: confirmedModel || null,
      modelConfirmationStatus: confirmedModel ? 'confirmed' : 'unconfirmed',
      ...(requestedModel && requestedModel !== confirmedModel ? { fallbackFrom: requestedModel } : {}),
      ...(switchFailure ? { modelSwitchFailureKind: switchFailure } : {}),
      usage: turned.usage,
      elapsedMs: Date.now() - startedAt,
      sandboxMode: 'read-only',
    };
  } catch (error) {
    return {
      ok: false,
      provider: 'agy',
      engine: 'acp',
      code: (error && error.code) || 'PRE_STREAM_ERROR',
      error: error && error.message ? error.message : String(error),
      text: '',
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (ownsClient && options.keepAlive !== true) {
      try {
        await client.close();
      } catch {
        /* close is best-effort */
      }
    }
  }
}

/**
 * Reap every live ACP client (session teardown on driver disposal).
 *
 * @returns {Promise<void>}
 */
export async function closeAllAcpSessions() {
  const clients = [...activeClients];
  activeClients.clear();
  await Promise.allSettled(clients.map((client) => client.close()));
}
