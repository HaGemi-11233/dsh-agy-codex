/**
 * `agy-driver.mjs` — fused AGY peer driver (P1-C).
 *
 * Symmetric counterpart of `CodexDriver`: a peer consult/review driver that
 *   1. probes the AGY binary first and degrades gracefully to
 *      `PEER_UNAVAILABLE` when the AGY subscription is missing;
 *   2. rejects credential workspaces (`.dsh`, `.codex`, ...) before spawning;
 *   3. hard-locks `sandboxMode = 'read-only'` + `headlessDenyOnAsk = true`,
 *      strips both vendors' credentials and every `*BRIDGE*` variable from the
 *      child environment and applies session-only permission denials;
 *   4. runs either the default ACP transport / CLI subprocess or an injected
 *      `runnerFn` (unit tests), attributes usage to the UnifiedLedger with
 *      `provider: 'agy'`, and commits the `handoff/v2` envelope through the
 *      shared `HandoffCasPool`.
 *
 * Zero external dependencies; Node.js >= 22 built-in ESM only.
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { resolveDispatchModelSelection } from '../../core/model-catalog.mjs';
import { createHash } from 'node:crypto';

import { isSensitiveCredentialPath } from '../../core/security-policy.mjs';
import { normaliseUsage } from '../../core/unified-ledger.mjs';

import { buildAgySpawnEnv, closeAllAcpSessions, runViaAcp, spawnAgyChild, stopAgyChild } from './acp-driver.mjs';
import { probeAgyCli, resolveAgyBinary } from './usage-probe.mjs';

/** Read-only CLI metadata, using the same restricted environment as peer turns. */
export async function listAgyModels({ agyBin, env = process.env, timeoutMs = 3000, signal } = {}) {
  const binary = resolveAgyBinary({ binPath: agyBin, env });
  if (!binary.ok) return { ok: false, reason: 'unsupported' };
  return new Promise((resolve, reject) => {
    execFile(binary.binaryPath, ['models'], {
      encoding: 'utf8', timeout: timeoutMs, signal, windowsHide: true, env: buildAgySpawnEnv(env),
    }, (error, stdout, stderr) => {
      const models = stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0])
        .filter((id) => /^(gemini|claude|gpt|o\d)[a-z0-9._-]*$/i.test(id));
      if (error || !models.length) {
        reject({ code: error?.killed ? 'timeout' : error?.code || 'unsupported', message: stderr || stdout });
        return;
      }
      resolve(models);
    });
  });
}

const DEFAULT_TIMEOUT_SEC = 240;
const PROBE_CACHE_MS = 30_000;
const SENSITIVE_SEGMENTS = new Set(['.dsh', '.codex', '.ssh', '.aws', '.gnupg', '.gemini']);

/**
 * @param {string} text
 * @returns {string}
 */
function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * Stable per-session handoff key.
 *
 * @param {{ mode?: string, cwd?: string, taskId?: string, conversationId?: string }} input
 * @returns {string}
 */
function computeAgySessionKey(input = {}) {
  const material = [input.mode || '', input.cwd || '', input.taskId || '', input.conversationId || '']
    .map((value) => String(value))
    .join('\u0000');
  return `ag_${sha256Hex(material).slice(0, 24)}`;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function numberOrZero(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
}

/**
 * @param {unknown} raw
 * @returns {{ inputTokens: number, cachedInputTokens: number, uncachedInputTokens: number, reasoningOutputTokens: number, outputTokens: number }}
 */
function normalizeUsageSafe(raw) {
  if (raw && typeof raw === 'object') {
    try {
      const normalized = normaliseUsage(raw);
      if (normalized && typeof normalized === 'object' && Number.isFinite(Number(normalized.inputTokens))) {
        const inputTokens = numberOrZero(normalized.inputTokens);
        const cachedInputTokens = Math.min(inputTokens, numberOrZero(normalized.cachedInputTokens));
        return {
          inputTokens,
          cachedInputTokens,
          uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
          reasoningOutputTokens: numberOrZero(normalized.reasoningOutputTokens),
          outputTokens: numberOrZero(normalized.outputTokens),
        };
      }
    } catch {
      /* local normaliser below */
    }
  }
  return { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, reasoningOutputTokens: 0, outputTokens: 0 };
}

/**
 * Extract the visible text from one ACP `session/update` payload.
 *
 * @param {unknown} update
 * @returns {string}
 */
function acpUpdateText(update) {
  if (!update || typeof update !== 'object') return '';
  const record = /** @type {Record<string, any>} */ (update);
  if (typeof record.text === 'string') return record.text;
  const content = record.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

const AGY_RATE_LIMIT_PATTERNS = [
  /RESOURCE_EXHAUSTED/i,
  /HTTP\s+429/i,
  /\b429\b/,
  /too many requests/i,
  /rate limit/i,
  /quota exceeded/i,
  /quota exhausted/i,
  /exhausted your capacity/i,
];

const AGY_RATE_LIMIT_PROTECTED_CODES = new Set([
  'CANCELLED',
  'AGY_TIMEOUT',
  'SENSITIVE_PATH_DENIED',
  'PEER_UNAVAILABLE',
]);

export const AGY_RATE_LIMIT_HINT =
  'Hint: Antigravity CLI OAuth quota may be exhausted. For BYOK, configure ~/.gemini/antigravity-cli/settings.json ("modelProvider": "gemini") and set GEMINI_API_KEY + DSH_BRIDGE_ALLOW_AGY_BYOK=1 on the bridge host.';

/**
 * @param {unknown} text
 * @returns {boolean}
 */
export function isAgyRateLimitMessage(text) {
  if (text === undefined || text === null) return false;
  const value = String(text);
  if (value === '') return false;
  return AGY_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * @param {string} message
 * @returns {string}
 */
function withRateLimitHint(message) {
  const text = String(message ?? '');
  if (text.includes('antigravity-cli/settings.json')) return text;
  return text === '' ? AGY_RATE_LIMIT_HINT : `${text}\n${AGY_RATE_LIMIT_HINT}`;
}

/**
 * Re-classify an error as RATE_LIMITED when its message matches an AGY quota /
 * 429 signal, while preserving the hard-coded protected codes. The hint is a
 * constant and never interpolates environment values.
 *
 * @param {Error & { code?: string }} error
 * @returns {Error & { code?: string }}
 */
function classifyAgyError(error) {
  const message = error && typeof error === 'object' ? String(error.message ?? error) : String(error);
  const code = error && typeof error === 'object' && error.code ? String(error.code) : '';
  if (AGY_RATE_LIMIT_PROTECTED_CODES.has(code)) return error;
  if (!isAgyRateLimitMessage(message)) return error;
  const classified = error instanceof Error ? error : new Error(message);
  classified.code = 'RATE_LIMITED';
  classified.message = withRateLimitHint(message);
  return classified;
}

/**
 * @param {unknown} error
 * @param {string} fallbackCode
 * @returns {{ code: string, message: string }}
 */
function toFailure(error, fallbackCode) {
  let code = fallbackCode;
  let message;
  if (error && typeof error === 'object') {
    code = String(/** @type {any} */ (error).code || fallbackCode);
    message = String(/** @type {any} */ (error).message || error);
  } else {
    message = String(error);
  }
  if (!AGY_RATE_LIMIT_PROTECTED_CODES.has(code) && isAgyRateLimitMessage(message)) {
    code = 'RATE_LIMITED';
    message = withRateLimitHint(message);
  }
  return { code, message };
}

/** @param {unknown} value */
function modelText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Extract a model actually reported by the executor. `confirmedModel` wins
 * over the legacy `model` alias; anything absent yields `''`.
 *
 * @param {unknown} value
 * @returns {string}
 */
function reportedModelOf(value) {
  if (!value || typeof value !== 'object') return '';
  const record = /** @type {Record<string, any>} */ (value);
  return (
    modelText(record.confirmedModel) ||
    modelText(record.model) ||
    modelText(record.actualModel) ||
    modelText(record.modelId)
  );
}

/**
 * Distinguish the requested model from the model the executor actually
 * reported. An unreported model is never backfilled from the request.
 *
 * @param {unknown} requestedRaw
 * @param {unknown} turned
 * @returns {{
 *   requestedModel: string,
 *   confirmedModel: string|null,
 *   modelConfirmationStatus: 'confirmed'|'unconfirmed',
 *   substitutionReason: string|null,
 * }}
 */
function buildModelReceipt(requestedRaw, turned) {
  const requestedModel = modelText(requestedRaw);
  const reported = reportedModelOf(turned);
  const confirmedModel = reported === '' ? null : reported;
  const modelConfirmationStatus = confirmedModel === null ? 'unconfirmed' : 'confirmed';
  let substitutionReason = null;
  if (confirmedModel === null) {
    substitutionReason = requestedModel === ''
      ? 'executor did not report the model actually used'
      : `executor did not report the model actually used; requested model "${requestedModel}" is unconfirmed`;
  } else if (requestedModel !== '' && confirmedModel !== requestedModel) {
    substitutionReason = `executor reported model "${confirmedModel}" instead of requested model "${requestedModel}"`;
  }
  return { requestedModel, confirmedModel, modelConfirmationStatus, substitutionReason };
}

// Only trust the CLI init event for the actual model. Older binaries may
// still emit plain text, which has no model confirmation.
function readCliTurn(stdout) {
  const raw = String(stdout || '').trim();
  let text = '';
  let response = '';
  let confirmedModel = '';
  let usage = null;
  let conversationId = '';
  let structured = false;
  for (const line of raw.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.event === 'init') {
      structured = true;
      confirmedModel = modelText(event.init?.model);
      conversationId = modelText(event.conversation_id);
    } else if (event?.event === 'step_update' && event.step_update) {
      structured = true;
      text += event.step_update.text_delta || '';
      usage = event.step_update.usage || usage;
    } else if (event?.event === 'result' && event.result) {
      if (event.result.status && event.result.status !== 'SUCCESS') {
        throw Object.assign(new Error('AGY CLI reported a failed turn'), { code: 'AGY_EXEC_FAILED' });
      }
      structured = true;
      response = event.result.response || '';
      usage = event.result.usage || usage;
    }
  }
  return { text: structured ? response || text : raw, usage, conversationId, confirmedModel, engine: 'agy_cli' };
}

/**
 * AGY peer driver.
 *
 * Constructor options:
 *   - `binPath` / `probeFn`: binary availability injection.
 *   - `runnerFn(input)`: fully injected turn runner for unit tests. Receives
 *     `{ binPath, args, cwd, env, prompt, sandboxMode, headlessDenyOnAsk,
 *     timeoutSec, mode, conversationId, model }` and may return a string or
 *     `{ text, stdout, usage, conversationId, model, confirmedModel, exitCode,
 *     stderr }`. Only an actually reported model counts as confirmed.
 *   - `ledger`: UnifiedLedger-compatible `{ record, recordQuota }`.
 *   - `handoffPool`: a `HandoffCasPool` or compatible `{ get, putCas }`.
 *   - `allowedWorkspaces`: explicit workspace roots for permission scoping.
 *   - `engine`: `'cli'` (default) or `'acp'`.
 */
export class AgyDriver {
  /**
   * @param {{
   *   ledger?: object,
   *   handoffPool?: object,
   *   binPath?: string,
   *   probeFn?: Function,
   *   runnerFn?: Function,
   *   allowedWorkspaces?: string[],
   *   env?: Record<string,string|undefined>|Function,
   *   engine?: 'cli'|'acp',
   *   ignoreUserConfig?: boolean,
   *   timeoutSec?: number,
   * }} [options]
   */
  constructor({
    ledger,
    handoffPool,
    binPath = '',
    probeFn,
    runnerFn,
    allowedWorkspaces = [],
    env,
    engine = 'cli',
    ignoreUserConfig = true,
    timeoutSec = DEFAULT_TIMEOUT_SEC,
  } = {}) {
    this.ledger = ledger && typeof ledger === 'object' ? ledger : null;
    this.handoffPool = handoffPool && typeof handoffPool === 'object' ? handoffPool : null;
    this.binPath = typeof binPath === 'string' ? binPath.trim() : '';
    this.probeFn = typeof probeFn === 'function' ? probeFn : null;
    this.runnerFn = typeof runnerFn === 'function' ? runnerFn : null;
    this.allowedWorkspaces = Array.isArray(allowedWorkspaces)
      ? allowedWorkspaces.map((root) => String(root || '').trim()).filter(Boolean)
      : [];
    this.env = env;
    this.engine = String(engine || 'cli').toLowerCase() === 'acp' ? 'acp' : 'cli';
    this.ignoreUserConfig = ignoreUserConfig !== false;
    this.timeoutSec =
      Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0 ? Number(timeoutSec) : DEFAULT_TIMEOUT_SEC;

    this._probeCache = null;
    this._sessions = new Map();
    this._children = new Set();
    this.disposed = false;
  }

  listModels({ timeoutMs, signal } = {}) {
    return listAgyModels({ agyBin: this.binPath, env: this._baseEnv(), timeoutMs, signal });
  }

  /**
   * @returns {Promise<{ available: boolean, provider: 'agy', binPath: string, version: string, reason?: string }>}
   */
  async probe() {
    if (this._probeCache && Date.now() - this._probeCache.at < PROBE_CACHE_MS) {
      return { ...this._probeCache.result };
    }

    let raw;
    try {
      raw = await probeAgyCli({ binPath: this.binPath, probeFn: this.probeFn });
    } catch (error) {
      return {
        available: false,
        provider: /** @type {'agy'} */ ('agy'),
        binPath: '',
        version: '',
        reason: `AGY_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
      };
    }

    const result = {
      available: Boolean(raw && raw.available === true),
      provider: /** @type {'agy'} */ ('agy'),
      binPath: String((raw && raw.binPath) || ''),
      version: String((raw && raw.version) || ''),
      ...(raw && raw.reason ? { reason: String(raw.reason) } : {}),
    };
    if (result.available) this._probeCache = { at: Date.now(), result: { ...result } };
    return result;
  }

  /**
   * Read-only peer consult.
   *
   * @param {object} [opts]
   * @returns {Promise<object>}
   */
  async consult(opts = {}) {
    return this._runPeerTurn(opts, 'consult');
  }

  /**
   * Read-only peer review.
   *
   * @param {object} [opts]
   * @returns {Promise<object>}
   */
  async review(opts = {}) {
    return this._runPeerTurn(opts, 'review');
  }

  /**
   * @param {object} opts
   * @param {'consult'|'review'} kind
   * @returns {Promise<object>}
   */
  async _runPeerTurn(opts, kind) {
    if (this.disposed) {
      return { ok: false, code: 'DRIVER_DISPOSED', provider: 'agy', error: 'AGY driver has been disposed' };
    }

    const selection = resolveDispatchModelSelection(opts?.model);
    const options = { ...opts, model: selection.model };

    // 1) Binary availability first: a missing AGY subscription must degrade,
    //    never throw and never fall through to a zero-turn success.
    const probe = await this.probe();
    if (!probe || probe.available !== true) {
      return {
        ok: false,
        code: 'PEER_UNAVAILABLE',
        provider: 'agy',
        error: `agy CLI is not available${probe && probe.reason ? ` (${probe.reason})` : ''}`,
      };
    }

    // 2) Credential workspaces are fail-closed.
    const cwd = String(options.cwd || '').trim() || this.allowedWorkspaces[0] || process.cwd();
    const sensitiveReason = this._sensitivePathReason(cwd);
    if (sensitiveReason) {
      return {
        ok: false,
        code: 'SENSITIVE_PATH_DENIED',
        provider: 'agy',
        error: `${sensitiveReason}: ${cwd}`,
      };
    }

    const review = kind === 'review' || options.review === true;
    const prompt = review
      ? String(options.prompt || 'Review the workspace for concrete defects and return a structured report.')
      : String(options.prompt ?? options.task ?? '');
    if (prompt === '') {
      return { ok: false, code: 'PROMPT_REQUIRED', provider: 'agy', error: 'prompt is required' };
    }

    const mode = review ? 'agy_review' : 'agy_consult';
    const conversationId = String(options.conversationId || '').trim();
    const startedAt = Date.now();

    let turned;
    try {
      turned = await this._executeTurn({
        probe,
        cwd,
        prompt,
        mode,
        review,
        conversationId,
        options,
      });
    } catch (error) {
      const failure = toFailure(error, 'AGY_EXEC_FAILED');
      return {
        ok: false,
        code: failure.code,
        provider: 'agy',
        error: failure.message,
        elapsedMs: Date.now() - startedAt,
        mode,
        sandboxMode: 'read-only',
        headlessDenyOnAsk: true,
      };
    }

    const text = String(turned && turned.text ? turned.text : '');
    const usage = normalizeUsageSafe(turned && turned.usage);
    const modelReceipt = buildModelReceipt(options.model, turned);
    const result = {
      ok: true,
      code: 'OK',
      provider: 'agy',
      engine: (turned && turned.engine) || (this.runnerFn ? 'agy_runner' : this.engine === 'acp' ? 'acp' : 'agy_cli'),
      text,
      conversationId: String((turned && turned.conversationId) || conversationId),
      model: modelReceipt.confirmedModel,
      requestedModel: modelReceipt.requestedModel,
      confirmedModel: modelReceipt.confirmedModel,
      modelConfirmationStatus: modelReceipt.modelConfirmationStatus,
      ...(turned?.fallbackFrom ? { fallbackFrom: turned.fallbackFrom } : {}),
      substitutionReason: modelReceipt.substitutionReason,
      usage,
      tokenCountEventCount: null,
      rateLimits: null,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      mode,
      phase: kind,
      cwd,
      sandboxMode: 'read-only',
      headlessDenyOnAsk: true,
    };

    this._sessions.set(result.conversationId || computeAgySessionKey({ mode, cwd, conversationId }), {
      conversationId: result.conversationId,
      updatedAtMs: Date.now(),
    });

    const handoff = this._updateHandoff({ ...result, kind, options });
    if (handoff) result.handoff = handoff;

    this._recordLedger({ ...result, kind, options });
    return result;
  }

  /**
   * @param {{
   *   probe: object,
   *   cwd: string,
   *   prompt: string,
   *   mode: string,
   *   review: boolean,
   *   conversationId: string,
   *   options: Record<string, any>,
   * }} input
   * @returns {Promise<{ text: string, usage?: object|null, conversationId?: string, engine?: string }>}
   */
  async _executeTurn({ probe, cwd, prompt, mode, review, conversationId, options }) {
    const timeoutSec =
      Number.isFinite(Number(options.timeoutSec)) && Number(options.timeoutSec) > 0
        ? Number(options.timeoutSec)
        : this.timeoutSec;
    const args = this._buildArgs(prompt, { ...options, mode, review, cwd });
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    if (typeof options.runnerFn === 'function' || typeof this.runnerFn === 'function') {
      const runner = typeof options.runnerFn === 'function' ? options.runnerFn : this.runnerFn;
      const raw = await runner({
        binPath: probe.binPath,
        args,
        cwd,
        env: buildAgySpawnEnv(this._baseEnv()),
        prompt,
        sandboxMode: 'read-only',
        headlessDenyOnAsk: true,
        timeoutSec,
        mode,
        conversationId,
        model: modelText(options.model),
      });
      return this._normalizeRunnerResult(raw);
    }

    if (this.engine === 'acp' || options.engine === 'acp') {
      // `runViaAcp` forwards ACP `session/update` payloads to `onProgress`; wrap
      // them into the `{ eventCount, progress }` shape `submitPeerJob` accepts
      // so long ACP turns keep refreshing the stall budget.
      let acpEventCount = 0;
      const acpOnProgress = onProgress
        ? (update) => {
            acpEventCount += 1;
            let detail = '';
            try {
              detail = acpUpdateText(update).replace(/\s+/g, ' ').trim();
            } catch {
              detail = '';
            }
            if (detail === '' && update && typeof update === 'object' && typeof update.sessionUpdate === 'string') {
              detail = update.sessionUpdate;
            }
            try {
              onProgress({ eventCount: acpEventCount, progress: (detail || 'session_update').slice(0, 120) });
            } catch {
              /* progress listeners must never break the turn */
            }
          }
        : undefined;
      const acp = await runViaAcp({
        task: prompt,
        cwd,
        agyBin: probe.binPath,
        extraArgs: Array.isArray(options.extraArgs) ? options.extraArgs : [],
        env: this._baseEnv(),
        conversationId,
        model: modelText(options.model),
        allowedWorkspaces: this.allowedWorkspaces.length > 0 ? this.allowedWorkspaces : [cwd],
        sandboxMode: 'read-only',
        headlessDenyOnAsk: true,
        timeoutSec,
        ignoreUserConfig: this.ignoreUserConfig,
        onProgress: acpOnProgress,
      });
      if (!acp || acp.ok !== true) {
        const error = new Error((acp && acp.error) || 'ACP turn failed');
        if (acp && acp.code) error.code = acp.code;
        throw classifyAgyError(error);
      }
      const acpConfirmedModel = modelText(acp.confirmedModel);
      return {
        text: String(acp.text || ''),
        usage: acp.usage && typeof acp.usage === 'object' ? acp.usage : null,
        conversationId: String(acp.conversationId || conversationId || ''),
        engine: 'acp',
        ...(acp.fallbackFrom ? { fallbackFrom: acp.fallbackFrom } : {}),
        ...(acpConfirmedModel !== '' ? { confirmedModel: acpConfirmedModel } : {}),
      };
    }

    const spawned = await this._spawnCli(probe.binPath, args, {
      cwd,
      prompt,
      timeoutSec,
      onProgress,
      signal: options.signal,
    });
    if (spawned.aborted) {
      const error = new Error('agy turn cancelled');
      error.code = 'CANCELLED';
      throw error;
    }
    if (spawned.timedOut) {
      const error = new Error('agy turn timed out');
      error.code = 'AGY_TIMEOUT';
      throw error;
    }
    if (spawned.exitCode !== 0) {
      const error = new Error(
        String(spawned.stderr || '').trim().slice(-1_000) || `agy exited with code ${spawned.exitCode}`,
      );
      error.code = 'AGY_EXEC_FAILED';
      throw classifyAgyError(error);
    }
    return readCliTurn(spawned.stdout);
  }

  /**
   * @param {unknown} raw
   * @returns {{ text: string, usage?: object|null, conversationId?: string, engine?: string }}
   */
  _normalizeRunnerResult(raw) {
    if (raw === null || raw === undefined) return { text: '' };
    if (typeof raw === 'string') return { text: raw };
    if (typeof raw !== 'object') return { text: String(raw) };

    const record = /** @type {Record<string, any>} */ (raw);
    const exitCode = record.exitCode ?? record.code;
    if (Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0) {
      const error = new Error(String(record.stderr || record.error || `runner failed with code ${exitCode}`));
      error.code = String(record.errorCode || 'AGY_EXEC_FAILED');
      throw classifyAgyError(error);
    }
    const text = String(record.text ?? record.stdout ?? record.output ?? '');
    const reportedModel = reportedModelOf(record);
    return {
      text,
      usage: record.usage && typeof record.usage === 'object' ? record.usage : null,
      ...(record.conversationId ? { conversationId: String(record.conversationId) } : {}),
      ...(record.engine ? { engine: String(record.engine) } : {}),
      ...(reportedModel !== ''
        ? { model: reportedModel, confirmedModel: reportedModel }
        : {}),
    };
  }

  /**
   * @param {string} prompt
   * @param {Record<string, any>} options
   * @returns {string[]}
   */
  _buildArgs(prompt, options = {}) {
    // AGY print mode has no --ignore-user-config. Use session-scoped deny rules.
    const settings = { allowNonWorkspaceAccess: false, permissions: {
      deny: ['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'unsandboxed(*)'],
    }};
    // AGY 1.5.29 ignores plan with --disable-slash-commands. Keep user
    // input inside one quoted line so a leading slash cannot start a command.
    const workspace = options.cwd ? path.resolve(options.cwd) : '';
    const files = Array.isArray(options.files) ? options.files.filter((f) => typeof f === 'string') : [];
    const context = workspace ? 'Resolve relative files in this project: ' + JSON.stringify({ workspace, files }) + '. ' : '';
    const request = context + 'Read-only consultation. Answer the following JSON-encoded request without edits or commands: '
      + JSON.stringify(String(prompt));
    const args = ['--mode', 'plan', '--settings', JSON.stringify(settings),
      '-p', request, '--output-format', 'stream-json'];
    if (workspace) args.push('--add-dir', workspace);
    const selection = resolveDispatchModelSelection(options.model);
    if (selection.passModel) args.push('--model', selection.model);
    return args;
  }

  /**
   * @param {string} binPath
   * @param {string[]} args
   * @param {{
   *   cwd: string,
   *   prompt: string,
   *   timeoutSec: number,
   *   onProgress?: Function|null,
   *   signal?: AbortSignal|null,
   * }} options
   * @returns {Promise<{ stdout: string, stderr: string, exitCode: number|null, timedOut: boolean, aborted: boolean }>}
   */
  _spawnCli(binPath, args, { cwd, prompt, timeoutSec, onProgress = null, signal = null }) {
    return new Promise((resolve) => {
      const notify = (event) => {
        if (typeof onProgress !== 'function') return;
        try {
          onProgress(event);
        } catch {
          /* progress listeners must never break the turn */
        }
      };
      let child;
      try {
        child = spawnAgyChild(binPath, args, {
          env: buildAgySpawnEnv(this._baseEnv()),
          windowsHide: true,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        resolve({
          stdout: '',
          stderr: error && error.message ? error.message : String(error),
          exitCode: null,
          timedOut: false,
          aborted: false,
        });
        return;
      }

      this._children.add(child);
      child.once('close', () => this._children.delete(child));
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let eventCount = 0;
      const onAbort = () => {
        if (settled || aborted) return;
        aborted = true;
        try {
          stopAgyChild(child);
        } catch {
          /* ignore */
        }
      };
      const finish = (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve({ stdout, stderr, exitCode, timedOut, aborted });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          stopAgyChild(child);
        } catch {
          /* ignore */
        }
      }, Math.max(1, timeoutSec) * 1000);
      timer.unref?.();

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => {
        const text = String(chunk);
        stdout += text;
        eventCount += 1;
        const progress = text.replace(/\s+/g, ' ').trim().slice(0, 120);
        notify({ eventCount, progress: progress || 'stdout' });
      });
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk);
        if (stderr.length < 64_000) stderr += text.slice(0, 64_000 - stderr.length);
        const detail = text.replace(/\s+/g, ' ').trim().slice(0, 120);
        if (detail !== '') notify({ stderr: detail });
      });
      if (signal && typeof signal.addEventListener === 'function') {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      child.stdin?.on('error', () => {});
      child.on('error', (error) => {
        stderr += error && error.message ? error.message : String(error);
        finish(null);
      });
      child.on('close', (code) => finish(code));
      try {
        child.stdin?.end?.();
      } catch {
        /* ignore */
      }
    });
  }

  /**
   * @param {string} target
   * @returns {string} Denial reason, or '' when safe.
   */
  _sensitivePathReason(target) {
    try {
      if (typeof isSensitiveCredentialPath === 'function' && isSensitiveCredentialPath(target)) {
        return 'path matches the credential blacklist';
      }
    } catch {
      /* fall through */
    }
    const segments = String(target)
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .map((segment) => segment.toLowerCase());
    return segments.some((segment) => SENSITIVE_SEGMENTS.has(segment))
      ? 'path contains a credential-sensitive directory'
      : '';
  }

  /**
   * @returns {Record<string, string|undefined>}
   */
  _baseEnv() {
    const extra = typeof this.env === 'function' ? this.env() : this.env;
    if (extra && typeof extra === 'object') return { ...process.env, ...extra };
    return process.env;
  }

  /**
   * @param {object} result
   */
  _recordLedger(result) {
    const ledger = this.ledger;
    if (!ledger || typeof ledger.record !== 'function') return;

    const usage = result.usage || normalizeUsageSafe({});
    const event = {
      eventType: 'usage',
      provider: 'agy',
      timestamp: new Date().toISOString(),
      threadId: null,
      turnId: null,
      taskId: result.options.taskId ? String(result.options.taskId) : null,
      workspaceRoot: result.cwd || null,
      mode: result.mode || null,
      phase: result.phase || null,
      model: result.model || null,
      requestedModel: result.requestedModel || null,
      tokenCountEventCount: null,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      uncachedInputTokens: usage.uncachedInputTokens,
      reasoningOutputTokens: usage.reasoningOutputTokens,
      outputTokens: usage.outputTokens,
      elapsedMs: Math.max(0, Math.trunc(Number(result.elapsedMs) || 0)),
      rateLimits: null,
    };
    try {
      const pending = ledger.record(event);
      if (pending && typeof pending.then === 'function') pending.catch(() => {});
    } catch {
      /* ledger failures must never break a turn */
    }
  }

  /**
   * @param {object} result
   * @returns {object|null}
   */
  _updateHandoff(result) {
    const pool = this.handoffPool;
    if (!pool || typeof pool.putCas !== 'function') return null;
    const options = result.options || {};
    const sessionKey = computeAgySessionKey({
      mode: result.mode,
      cwd: result.cwd,
      taskId: options.taskId,
      conversationId: result.conversationId,
    });

    let current = null;
    try {
      current = typeof pool.get === 'function' ? pool.get(sessionKey) : null;
    } catch {
      current = null;
    }
    const expectedVersion = current && Number.isInteger(current.version) ? current.version : 0;

    try {
      const outcome = pool.putCas(
        sessionKey,
        {
          provider: 'agy',
          workspaceRoot: result.cwd || '.',
          summary: String(result.text || ''),
          openItems: Array.isArray(options.openItems) ? options.openItems : [],
          touchedFiles: Array.isArray(options.touchedFiles) ? options.touchedFiles : [],
          ...(result.conversationId ? { threadOrConvId: result.conversationId } : {}),
          turnCount:
            current && Number.isFinite(Number(current.turnCount)) ? Math.trunc(Number(current.turnCount)) + 1 : 1,
          updatedAt: new Date().toISOString(),
        },
        expectedVersion,
      );
      return outcome && outcome.ok ? outcome.current : null;
    } catch {
      return null;
    }
  }

  /**
   * Tear down session bookkeeping. ACP transports started by this driver are
   * closed through `closeAllAgySessions`.
   *
   * @returns {Promise<void>}
   */
  async dispose() {
    this.disposed = true;
    this._probeCache = null;
    this._sessions.clear();
    for (const child of this._children) stopAgyChild(child);
    if (this.engine === 'acp') {
      try {
        await closeAllAcpSessions();
      } catch {
        /* best-effort teardown */
      }
    }
  }
}

/**
 * Functional companion kept for callers that manage sessions outside a driver
 * instance.
 *
 * @returns {Promise<void>}
 */
export async function closeAllAgySessions() {
  await closeAllAcpSessions();
}
