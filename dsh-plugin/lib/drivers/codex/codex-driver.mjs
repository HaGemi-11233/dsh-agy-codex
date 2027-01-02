/**
 * `codex-driver.mjs` — fused Codex peer driver (P1-C).
 *
 * This module owns three fused contracts:
 *
 *   A. `handoff/v2` envelopes. A `HandoffCasPool` commits one envelope per
 *      session under a compare-and-swap version guard; the serialized JSON is
 *      hard-capped at 4096 UTF-8 BYTES (not characters), so multi-byte CJK
 *      payloads are truncated on code-point boundaries until the envelope fits
 *      and still parses as complete JSON. A truncated envelope carries the
 *      SHA-256 of the pre-truncation payload.
 *
 *   B. Non-git umbrella workspaces. Codex refuses to cold-start outside a git
 *      repository unless `--skip-git-repo-check` is passed. That flag is only
 *      safe for a read-only turn inside an explicitly registered
 *      workspace root; write modes / native review on a non-git root
 *      are rejected BEFORE any child process is spawned.
 *
 *   C. Zero-hop hardening. Peer consult/review hard-lock `read-only` +
 *      `approval-onAsk=never`, strip both vendors' credentials and every
 *      `*BRIDGE*` variable from the child environment, isolate user MCP config
 *      with `--ignore-user-config`, stream JSONL through a `StringDecoder`,
 *      emit a sparse heartbeat and attribute usage to the UnifiedLedger with
 *      `provider: 'codex'`.
 *
 * Zero external dependencies; Node.js >= 22 built-in ESM only.
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { detectGitWorktree, isSensitiveCredentialPath } from '../../core/security-policy.mjs';
import { normaliseUsage, normaliseRateLimits } from '../../core/unified-ledger.mjs';

import { resolveCodexBinary, probeCodexCli, clearCodexBinaryCache } from './codex-bin.mjs';
import { CodexTransport, ExecTransport } from './exec-transport.mjs';
import { AppServerTransport, APP_SERVER_ERROR_CODES } from './app-server-transport.mjs';
import { APP_SERVER_ACCEPTANCE_STATES } from './app-server-transport.mjs';
import {
  RATE_LIMITED,
  UPSTREAM_ERROR,
  classifyCodexUpstreamError,
  shouldRetryCodexTurn,
} from './upstream-errors.mjs';

export { CodexTransport, ExecTransport, AppServerTransport, APP_SERVER_ERROR_CODES, APP_SERVER_ACCEPTANCE_STATES };

const HANDOFF_SCHEMA = 'handoff/v2';
const DEFAULT_HANDOFF_MAX_BYTES = 4096;
const PEER_READONLY_GATE = Symbol('codexPeerReadOnlyGate');
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_TIMEOUT_SEC = 240;
const MAX_ATTEMPTS = 2;
const PROBE_CACHE_MS = 30_000;
const DEFAULT_MAX_CONSULT_JOBS = 128;
const MAX_CONSULT_PROGRESS_ENTRIES = 200;

const HANDOFF_PROVIDERS = new Set(['agy', 'codex', 'dsh']);
const SENSITIVE_SEGMENTS = new Set(['.dsh', '.codex', '.ssh', '.aws', '.gnupg']);
const TRANSPORT_MODES = new Set(['exec', 'app-server', 'auto', 'app-server-strict']);
const STEER_FORBIDDEN_KEYS = Object.freeze([
  'sandbox',
  'sandboxMode',
  'sandboxPolicy',
  'approvalPolicy',
  'model',
  'reasoningEffort',
  'effort',
]);

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/**
 * @param {string} text
 * @returns {number}
 */
function utf8ByteLength(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

/**
 * Truncate a string on a UTF-8 code-point boundary.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8Bytes(text, maxBytes) {
  const source = String(text ?? '');
  const budget = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : 0;
  if (budget === 0) return '';
  if (utf8ByteLength(source) <= budget) return source;

  let out = '';
  let used = 0;
  for (const char of source) {
    const bytes = utf8ByteLength(char);
    if (used + bytes > budget) break;
    out += char;
    used += bytes;
  }
  return out;
}

/**
 * @param {string} text
 * @returns {string} 64 lowercase hex characters
 */
function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function toStringArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (item === null || item === undefined) continue;
    out.push(String(item));
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {'agy'|'codex'|'dsh'}
 */
function normalizeProvider(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return HANDOFF_PROVIDERS.has(text) ? /** @type {'agy'|'codex'|'dsh'} */ (text) : 'codex';
}

/**
 * @param {unknown} value
 * @returns {'exec'|'app-server'|'auto'|'app-server-strict'}
 */
function normalizeTransportMode(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return TRANSPORT_MODES.has(text) ? /** @type {'exec'|'app-server'|'auto'|'app-server-strict'} */ (text) : 'auto';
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
 * Normalise a raw Codex usage object through the frozen core contract, with a
 * defensive local fallback so a driver never crashes on an unexpected shape.
 *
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
      /* fall through to the local normaliser */
    }
  }

  const record = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  const inputTokens = numberOrZero(record.input_tokens ?? record.inputTokens ?? record.prompt_tokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    numberOrZero(record.cached_input_tokens ?? record.cachedInputTokens ?? record.cache_read_input_tokens),
  );
  const outputTokens = numberOrZero(record.output_tokens ?? record.outputTokens ?? record.completion_tokens);
  const reasoningOutputTokens = numberOrZero(record.reasoning_output_tokens ?? record.reasoningOutputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens,
    outputTokens,
  };
}

/**
 * @param {unknown} raw
 * @returns {object|null}
 */
function normalizeRateLimitsSafe(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const normalized = normaliseRateLimits(raw);
    if (normalized && typeof normalized === 'object') return normalized;
  } catch {
    /* fall through to the raw snapshot */
  }
  return /** @type {object} */ (raw);
}

/* ------------------------------------------------------------------ *
 * Usage accounting helpers (P1 [402])
 * ------------------------------------------------------------------ */

function zeroUsage() {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    reasoningOutputTokens: 0,
    outputTokens: 0,
  };
}

function isZeroUsage(usage) {
  return (
    !usage ||
    ((Number(usage.inputTokens) || 0) === 0 &&
      (Number(usage.cachedInputTokens) || 0) === 0 &&
      (Number(usage.outputTokens) || 0) === 0 &&
      (Number(usage.reasoningOutputTokens) || 0) === 0)
  );
}

function addUsage(left, right) {
  const a = normalizeUsageSafe(left || {});
  const b = normalizeUsageSafe(right || {});
  const inputTokens = a.inputTokens + b.inputTokens;
  const cachedInputTokens = Math.min(inputTokens, a.cachedInputTokens + b.cachedInputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** Non-negative component-wise diff: next - previous. */
function diffUsage(next, previous) {
  const a = normalizeUsageSafe(next || {});
  const b = normalizeUsageSafe(previous || {});
  const inputTokens = Math.max(0, a.inputTokens - b.inputTokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  );
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens: Math.max(0, a.reasoningOutputTokens - b.reasoningOutputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  };
}

function maxUsage(left, right) {
  const a = normalizeUsageSafe(left || {});
  const b = normalizeUsageSafe(right || {});
  const inputTokens = Math.max(a.inputTokens, b.inputTokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(a.cachedInputTokens, b.cachedInputTokens),
  );
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    reasoningOutputTokens: Math.max(a.reasoningOutputTokens, b.reasoningOutputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
  };
}

function sumUsageList(list) {
  let total = zeroUsage();
  for (const item of Array.isArray(list) ? list : []) {
    const usage = item && typeof item === 'object' && item.usage && typeof item.usage === 'object'
      ? item.usage
      : item;
    total = addUsage(total, usage);
  }
  return total;
}

function mergeAttemptDeltas(attemptUsages) {
  const merged = [];
  for (const entry of Array.isArray(attemptUsages) ? attemptUsages : []) {
    const deltas = Array.isArray(entry && entry.requestDeltas) ? entry.requestDeltas : [];
    for (const delta of deltas) {
      if (!delta || typeof delta !== 'object') continue;
      const requestSeq = merged.length + 1;
      if ((!entry.attempt || entry.attempt === 1) && Number(delta.requestSeq) === requestSeq) {
        merged.push(delta);
        continue;
      }
      merged.push({ ...delta, requestSeq });
    }
  }
  return merged;
}

function normalizeCancelSignal(value) {
  if (
    value &&
    typeof value === 'object' &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function'
  ) {
    return value;
  }
  return null;
}

function cancelReasonText(signal, fallback = 'cancelled') {
  if (signal && 'reason' in signal) {
    const reason = signal.reason;
    if (typeof reason === 'string' && reason.trim() !== '') return reason;
    if (reason && typeof reason.message === 'string' && reason.message.trim() !== '') return reason.message;
  }
  return fallback;
}

/**
 * @param {unknown} value
 * @returns {string} the first forbidden override key present on a steer call
 */
function findSteerOverrideKey(value) {
  if (!value || typeof value !== 'object') return '';
  const args = /** @type {Record<string, any>} */ (value);
  for (const key of STEER_FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined && args[key] !== null) {
      return key;
    }
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * Process-tree termination helpers (P0 [401])
 * ------------------------------------------------------------------ */

function defaultKillProcessTree(pid, options = {}) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) {
    return { ok: false, pid: value, method: 'invalid', error: 'invalid pid' };
  }
  const force = options.force === true || options.signal === 'SIGKILL';
  if (process.platform === 'win32') {
    try {
      const result = nodeSpawnSync('taskkill', ['/PID', String(value), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      if (result.error) return { ok: false, pid: value, method: 'taskkill', error: result.error };
      return { ok: result.status === 0, pid: value, method: 'taskkill', status: result.status };
    } catch (error) {
      return { ok: false, pid: value, method: 'taskkill', error };
    }
  }
  const sig = force ? 'SIGKILL' : options.signal || 'SIGTERM';
  try {
    try {
      process.kill(-value, sig);
    } catch {
      process.kill(value, sig);
    }
    return { ok: true, pid: value, method: sig };
  } catch (error) {
    return { ok: false, pid: value, method: sig, error };
  }
}

function defaultIsProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

const REASONING_EFFORT_VALUES = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

/**
 * Normalise a Codex reasoning-effort token against the CLI whitelist.
 *
 * @param {unknown} value
 * @returns {string} lowercase effort, or '' when invalid/empty
 */
export function normalizeReasoningEffort(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return REASONING_EFFORT_VALUES.has(text) ? text : '';
}

/**
 * Parse a simple TOML string scalar (`"..."` or `'...'`); anything else is
 * treated as an empty string.
 *
 * @param {string} raw
 * @returns {string}
 */
function parseTomlScalarString(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return '';
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return '';
  let out = '';
  let escaped = false;
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index];
    if (quote === '"') {
      if (escaped) {
        if (char === 'n') out += '\n';
        else if (char === 't') out += '\t';
        else if (char === 'r') out += '\r';
        else out += char;
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') return out;
      out += char;
    } else {
      if (char === "'") return out;
      out += char;
    }
  }
  return '';
}

/**
 * Read only the top-level `model` and `model_reasoning_effort` scalar keys from
 * a Codex `config.toml`. When neither `codexHome` nor `configPath` is supplied
 * it returns empty defaults without touching the filesystem (never scans disk,
 * never reads `auth.json` or any credential file). Comments and keys inside
 * `[section]` tables are ignored.
 *
 * @param {{ codexHome?: string, configPath?: string }} [options]
 * @returns {{ model: string, reasoningEffort: string }}
 */
export function readCodexConfigDefaults({ codexHome = '', configPath = '' } = {}) {
  const empty = { model: '', reasoningEffort: '' };
  const explicitPath = typeof configPath === 'string' ? configPath.trim() : '';
  const home = typeof codexHome === 'string' ? codexHome.trim() : '';
  if (explicitPath === '' && home === '') return empty;
  const target = explicitPath !== '' ? explicitPath : path.join(home, 'config.toml');

  let content = '';
  try {
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return empty;
    content = fs.readFileSync(target, 'utf8');
  } catch {
    return empty;
  }

  let model = '';
  let reasoningEffort = '';
  let inSection = false;
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    if (key !== 'model' && key !== 'model_reasoning_effort') continue;
    const value = parseTomlScalarString(match[2]);
    if (value === '') continue;
    if (key === 'model') model = value.trim();
    else reasoningEffort = normalizeReasoningEffort(value);
  }
  return { model, reasoningEffort };
}

/**
 * Boundary-aware containment check for workspace roots.
 *
 * @param {string} target
 * @param {string} root
 * @returns {boolean}
 */
function isWithinPath(target, root) {
  const normalize = (value) => {
    const resolved = path.resolve(String(value ?? ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const targetKey = normalize(target);
  const rootKey = normalize(root);
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
  return targetKey.startsWith(prefix);
}

/**
 * @param {string} candidate
 * @returns {boolean}
 */
function isExistingFile(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return false;
  try {
    return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * @param {string} candidate
 * @returns {boolean}
 */
function isExistingDirectory(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return false;
  try {
    return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Stable per-session key (never a filesystem path).
 *
 * @param {{ mode?: string, taskId?: string, cwd?: string, model?: string, sandboxMode?: string, schemaPath?: string }} input
 * @returns {string}
 */
export function computeCodexSessionKey(input = {}) {
  const material = [
    input.mode || '',
    input.taskId || '',
    input.cwd || '',
    input.model || '',
    input.sandboxMode || '',
    input.schemaPath || '',
  ]
    .map((value) => String(value))
    .join('\u0000');
  return `cx_${sha256Hex(material).slice(0, 24)}`;
}

/**
 * @param {{ code: string, error: string }} gate
 * @returns {Error & { code: string, result: object }}
 */
function gateError(gate) {
  const error = new Error(`${gate.code}: ${gate.error}`);
  error.code = gate.code;
  error.result = gate;
  return /** @type {Error & { code: string, result: object }} */ (error);
}

/**
 * P0-2: carry a gate's actionable hint onto the denial object. The denial
 * itself (`ok: false`, original `code`) is preserved verbatim, so a hint can
 * never widen a permission boundary.
 *
 * @param {object} result
 * @param {{ hint?: string }} gate
 * @returns {object}
 */
function withGateHint(result, gate) {
  const hint = gate && typeof gate.hint === 'string' ? gate.hint.trim() : '';
  return hint === '' ? result : { ...result, hint };
}

/**
 * P2-1: split the assistant messages of one turn into the final answer and the
 * interim progress that preceded it.
 *
 * The last `agent_message` item is the final answer. Every earlier item is
 * progress, and is never concatenated into `text`. A state without a `messages`
 * array (for example an injected `_spawnOnce` stub) yields an empty final text
 * so the caller falls back to the legacy combined `state.text`.
 *
 * @param {{ messages?: unknown[], text?: string }} state
 * @returns {{ finalText: string, progressMessages: string[], progressText: string }}
 */
function splitProgressFromFinal(state) {
  const messages = Array.isArray(state && state.messages)
    ? state.messages.map((item) => String(item ?? '')).filter((item) => item.trim() !== '')
    : [];
  const progressMessages = messages.length > 1 ? messages.slice(0, -1) : [];
  const finalText = messages.length > 0 ? String(messages[messages.length - 1] || '').trim() : '';
  return { finalText, progressMessages, progressText: progressMessages.join('\n') };
}

// ---------------------------------------------------------------------------
// Consult / review stable-prefix prompt optimisation
// ---------------------------------------------------------------------------

/**
 * Fully static, cross-request read-only collaboration discipline. Kept byte-for
 * -byte identical so KV prefix caches hit across different prompts.
 */
const OPTIMIZED_PEER_PREFIX = [
  'You are a read-only peer collaborator. Never modify files, run write commands, or attempt any state change.',
  'Answer directly from the provided inline context first; read additional files only when the task strictly requires it.',
  'Never perform broad blind searches or redundant multi-step tool loops. Make each tool call count, then answer.',
  'Return a concise, structured result: concrete findings first, then supporting evidence, then remaining risks or open questions.',
].join('\n');

/**
 * Build a stable-prefix peer prompt: static read-only discipline first, then an
 * optional exploration budget, optional inline context, and the dynamic task.
 *
 * @param {{ kind?: 'consult'|'review'|string, prompt?: string, inlineContext?: string, maxExploreSteps?: number }} [input]
 * @returns {string}
 */
export function buildOptimizedPeerPrompt({
  kind = 'consult',
  prompt = '',
  inlineContext = '',
  maxExploreSteps = 0,
} = {}) {
  void kind;
  const sections = [OPTIMIZED_PEER_PREFIX];
  const numericSteps = Number(maxExploreSteps);
  const steps = Number.isInteger(numericSteps) && numericSteps > 0 ? Math.floor(numericSteps) : 0;
  if (steps > 0) {
    sections.push(`Exploration budget: at most ${steps} read/search tool calls before answering.`);
  }
  const inline = String(inlineContext ?? '').trim();
  if (inline !== '') {
    sections.push(`--- BEGIN INLINE CONTEXT ---\n${inline}\n--- END INLINE CONTEXT ---`);
  }
  sections.push(`--- TASK ---\n${String(prompt ?? '')}`);
  return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// handoff/v2 — strict UTF-8 byte budget with CAS
// ---------------------------------------------------------------------------

/**
 * @param {object} envelope
 * @returns {number}
 */
function serializedByteLength(envelope) {
  return utf8ByteLength(JSON.stringify(envelope));
}

/**
 * Give `summary` the largest UTF-8-safe prefix that still fits the budget with
 * every other field held constant. Leaves the summary empty when nothing fits.
 *
 * @param {Record<string, unknown>} envelope
 * @param {string} fullSummary
 * @param {number} budget
 */
function fitSummaryPrefix(envelope, fullSummary, budget) {
  envelope.summary = '';
  if (serializedByteLength(envelope) > budget) return;

  let low = 0;
  let high = utf8ByteLength(fullSummary);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    envelope.summary = truncateUtf8Bytes(fullSummary, mid);
    if (serializedByteLength(envelope) <= budget) low = mid;
    else high = mid - 1;
  }
  envelope.summary = truncateUtf8Bytes(fullSummary, low);
}

/**
 * Shrink the last array item on a UTF-8 boundary (then drop it) until the
 * envelope fits or the array is empty.
 *
 * @param {Record<string, unknown>} envelope
 * @param {'openItems'|'touchedFiles'} field
 * @param {number} budget
 */
function shrinkArrayTail(envelope, field, budget) {
  const items = envelope[field];
  if (!Array.isArray(items)) return;
  while (serializedByteLength(envelope) > budget && items.length > 0) {
    const last = items[items.length - 1];
    if (typeof last !== 'string' || last === '') {
      items.pop();
      continue;
    }
    const next = truncateUtf8Bytes(last, Math.max(0, Math.floor(utf8ByteLength(last) / 2)));
    if (next === '') items.pop();
    else items[items.length - 1] = next;
  }
}

/**
 * Build a schema-shaped `handoff/v2` envelope whose serialized JSON is at most
 * `maxBytes` UTF-8 bytes and always remains valid, complete JSON.
 *
 * Truncation order (frozen): `summary` first, then `touchedFiles`, then
 * `openItems`, then optional metadata. When anything is dropped the envelope
 * sets `truncated: true` and carries the lowercase hex SHA-256 of the original
 * `{ summary, openItems, touchedFiles }` payload.
 *
 * @param {{
 *   sessionKey?: string,
 *   version?: number,
 *   provider?: 'agy'|'codex'|'dsh',
 *   workspaceRoot?: string,
 *   threadOrConvId?: string,
 *   turnCount?: number,
 *   updatedAt?: string,
 *   summary?: string,
 *   openItems?: string[],
 *   touchedFiles?: string[],
 *   artifactId?: string,
 * }} [input]
 * @param {{ maxBytes?: number }} [options]
 * @returns {Record<string, unknown>}
 */
export function buildHandoffV2Envelope(input = {}, { maxBytes = DEFAULT_HANDOFF_MAX_BYTES } = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const budget =
    Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.floor(Number(maxBytes))
      : DEFAULT_HANDOFF_MAX_BYTES;

  const summary = String(source.summary ?? '');
  const openItems = toStringArray(source.openItems);
  const touchedFiles = toStringArray(source.touchedFiles).map((item) => item.replace(/\\/g, '/'));
  const version =
    Number.isInteger(Number(source.version)) && Number(source.version) >= 1 ? Number(source.version) : 1;
  const sessionKey = String(source.sessionKey ?? '').trim() || 'session';
  const workspaceRoot = String(source.workspaceRoot ?? '').trim() || '.';
  const updatedAt =
    typeof source.updatedAt === 'string' && source.updatedAt.trim() !== ''
      ? source.updatedAt
      : new Date().toISOString();

  const fullEnvelope = {
    schemaVersion: HANDOFF_SCHEMA,
    sessionKey,
    version,
    provider: normalizeProvider(source.provider),
    workspaceRoot,
    ...(source.threadOrConvId ? { threadOrConvId: String(source.threadOrConvId) } : {}),
    ...(Number.isFinite(Number(source.turnCount))
      ? { turnCount: Math.max(0, Math.trunc(Number(source.turnCount))) }
      : {}),
    updatedAt,
    summary,
    openItems,
    touchedFiles,
    ...(source.artifactId ? { artifactId: String(source.artifactId) } : {}),
  };

  if (serializedByteLength(fullEnvelope) <= budget) return fullEnvelope;

  const digest = sha256Hex(JSON.stringify({ summary, openItems, touchedFiles }));
  const envelope = {
    schemaVersion: HANDOFF_SCHEMA,
    sessionKey,
    version,
    provider: fullEnvelope.provider,
    workspaceRoot,
    ...(fullEnvelope.threadOrConvId ? { threadOrConvId: fullEnvelope.threadOrConvId } : {}),
    ...(fullEnvelope.turnCount !== undefined ? { turnCount: fullEnvelope.turnCount } : {}),
    updatedAt,
    summary: '',
    openItems: [...openItems],
    touchedFiles: [...touchedFiles],
    ...(fullEnvelope.artifactId ? { artifactId: fullEnvelope.artifactId } : {}),
    sha256: digest,
    truncated: true,
  };

  // 1) The summary yields first, while the arrays stay intact.
  fitSummaryPrefix(envelope, summary, budget);

  if (serializedByteLength(envelope) > budget) {
    // 2) Touched files are the least critical state; open items come next.
    shrinkArrayTail(envelope, 'touchedFiles', budget);
    shrinkArrayTail(envelope, 'openItems', budget);
    // Arrays may have freed room for a longer summary after all.
    fitSummaryPrefix(envelope, summary, budget);
  }

  // 3) Optional metadata yields before identifying fields.
  for (const key of ['artifactId', 'threadOrConvId', 'turnCount']) {
    if (serializedByteLength(envelope) <= budget) break;
    delete envelope[key];
  }

  // 4) Pathological budgets: shrink identifying strings at code-point boundaries.
  for (const key of ['workspaceRoot', 'sessionKey']) {
    while (
      serializedByteLength(envelope) > budget &&
      typeof envelope[key] === 'string' &&
      envelope[key].length > 1
    ) {
      const current = /** @type {string} */ (envelope[key]);
      envelope[key] = truncateUtf8Bytes(current, Math.max(1, Math.floor(utf8ByteLength(current) / 2)));
    }
  }

  // 5) Last resort: drop remaining textual metadata, never emit invalid JSON.
  if (serializedByteLength(envelope) > budget) {
    envelope.summary = '';
    if (serializedByteLength(envelope) > budget) envelope.updatedAt = '';
  }

  return envelope;
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * In-memory `handoff/v2` store with compare-and-swap version commits.
 *
 * `putCas(sessionKey, draft, expectedVersion)` creates a new entry only when
 * `expectedVersion === 0` (new entry gets `version = 1`) and advances an
 * existing entry only when `expectedVersion === current.version`. Any mismatch
 * fails closed with `HANDOFF_CAS_CONFLICT` and leaves the stored entry byte-for
 * -byte untouched.
 */
export class HandoffCasPool {
  /**
   * @param {{ maxBytes?: number }} [options]
   */
  constructor({ maxBytes = DEFAULT_HANDOFF_MAX_BYTES } = {}) {
    this.maxBytes =
      Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
        ? Math.floor(Number(maxBytes))
        : DEFAULT_HANDOFF_MAX_BYTES;
    /** @type {Map<string, Record<string, unknown>>} */
    this._entries = new Map();
  }

  /** @returns {number} */
  get size() {
    return this._entries.size;
  }

  /**
   * Read a defensive copy of the stored envelope.
   *
   * @param {string} sessionKey
   * @returns {Record<string, unknown>|null}
   */
  get(sessionKey) {
    const key = String(sessionKey ?? '').trim();
    if (key === '') return null;
    const entry = this._entries.get(key);
    return entry ? cloneJson(entry) : null;
  }

  /**
   * @param {string} sessionKey
   * @returns {boolean}
   */
  has(sessionKey) {
    return this._entries.has(String(sessionKey ?? '').trim());
  }

  /**
   * Commit a new envelope revision under the CAS guard.
   *
   * @param {string} sessionKey
   * @param {object} draft Handoff body (`summary`, `openItems`, `touchedFiles`, ...).
   * @param {number} expectedVersion 0 for the first write, else the current version.
   * @returns {{ ok: true, current: Record<string, unknown> } | { ok: false, code: string, current: Record<string, unknown>|null }}
   */
  putCas(sessionKey, draft = {}, expectedVersion = 0) {
    const key = String(sessionKey ?? '').trim();
    if (key === '') return { ok: false, code: 'HANDOFF_INVALID_SESSION_KEY', current: null };

    const expected = Number(expectedVersion);
    if (!Number.isInteger(expected) || expected < 0) {
      return { ok: false, code: 'HANDOFF_INVALID_VERSION', current: null };
    }

    const current = this._entries.get(key) || null;
    if (!current && expected !== 0) {
      return { ok: false, code: 'HANDOFF_CAS_CONFLICT', current: null };
    }
    if (current && expected !== current.version) {
      return { ok: false, code: 'HANDOFF_CAS_CONFLICT', current: cloneJson(current) };
    }

    const source = draft && typeof draft === 'object' ? draft : {};
    const envelope = buildHandoffV2Envelope(
      {
        ...source,
        sessionKey: key,
        version: current ? Number(current.version) + 1 : 1,
        provider: source.provider || 'codex',
        workspaceRoot: source.workspaceRoot || '.',
        updatedAt: source.updatedAt || new Date().toISOString(),
      },
      { maxBytes: this.maxBytes },
    );

    this._entries.set(key, envelope);
    return { ok: true, current: cloneJson(envelope) };
  }

  /**
   * @returns {Array<Record<string, unknown>>}
   */
  entries() {
    return [...this._entries.values()].map(cloneJson);
  }

  clear() {
    this._entries.clear();
  }
}

// ---------------------------------------------------------------------------
// CodexDriver
// ---------------------------------------------------------------------------

/**
 * Peer Codex driver.
 *
 * Constructor options:
 *   - `probeFn` / `binPath` / `binaryResolver`: binary availability injection
 *     for unit tests and single-subscription degradation.
 *   - `spawnFn(binPath, args, spawnOptions)`: child-process injection.
 *   - `transport`: optional `CodexTransport` instance (must expose
 *     `executeTurn`); when omitted a default `ExecTransport` is created.
 *   - `killTree(pid, { force, signal, reason })`: process-tree killer injection
 *     (default locks the tree via `taskkill /T /F` on Windows / process group
 *     signals on POSIX).
 *   - `isProcessAlive(pid)`: liveness probe injection for exit confirmation.
 *   - `ledger`: UnifiedLedger-compatible `{ record, recordQuota }`.
 *   - `deltaLedger`: optional request-delta sink exposing `recordRequestDelta`.
 *   - `defaultModel` / `defaultReasoningEffort`: fallback model parameters.
 *   - `compensateUserConfig` / `codexHome`: read top-level `config.toml`
 *     defaults when `--ignore-user-config` is active.
 *   - `handoffPool`: a `HandoffCasPool` (or any compatible `{ get, putCas }`).
 *   - `allowedWorkspaces` / `isRegisteredWorkspace`: explicit workspace registry.
 */
export class CodexDriver {
  /**
   * @param {{
   *   binPath?: string,
   *   probeFn?: Function,
   *   binaryResolver?: Function,
   *   spawnFn?: Function,
   *   transport?: object|null,
   *   transportMode?: 'exec'|'app-server'|'auto'|'app-server-strict',
   *   fallbackTransport?: object|null,
   *   ledger?: object,
   *   deltaLedger?: object|null,
   *   defaultModel?: string,
   *   defaultReasoningEffort?: string,
   *   compensateUserConfig?: boolean,
   *   codexHome?: string,
   *   handoffPool?: object,
   *   allowedWorkspaces?: string[],
   *   isRegisteredWorkspace?: boolean|Function,
   *   env?: Record<string,string|undefined>|Function,
   *   hotWindowSec?: number,
   *   maxTurnsPerThread?: number,
   *   handoffMaxBytes?: number,
   *   heartbeatIntervalMs?: number,
   *   onProgress?: Function|null,
   *   ignoreUserConfig?: boolean,
   *   timeoutSec?: number,
   *   maxConsultJobs?: number,
   * }} [options]
   */
  constructor({
    binPath = '',
    probeFn,
    binaryResolver,
    spawnFn,
    killTree,
    isProcessAlive,
    transport = null,
    transportMode,
    fallbackTransport = null,
    terminationGraceMs = 1500,
    terminationConfirmTimeoutMs = 3000,
    ledger,
    deltaLedger = null,
    defaultModel = '',
    defaultReasoningEffort = '',
    compensateUserConfig = false,
    codexHome = '',
    handoffPool,
    allowedWorkspaces = [],
    isRegisteredWorkspace,
    checkReadAccess,
    workspacePolicy,
    allowColdReadOnlyConsult = false,
    env,
    hotWindowSec = 300,
    maxTurnsPerThread = 4,
    handoffMaxBytes = DEFAULT_HANDOFF_MAX_BYTES,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
    onProgress = null,
    ignoreUserConfig = true,
    timeoutSec = DEFAULT_TIMEOUT_SEC,
    maxConsultJobs = DEFAULT_MAX_CONSULT_JOBS,
  } = {}) {
    this.binPath = typeof binPath === 'string' ? binPath.trim() : '';
    this.probeFn = typeof probeFn === 'function' ? probeFn : null;
    this.binaryResolver = typeof binaryResolver === 'function' ? binaryResolver : null;
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : null;
    this.killTree = typeof killTree === 'function' ? killTree : defaultKillProcessTree;
    this.isProcessAlive = typeof isProcessAlive === 'function' ? isProcessAlive : defaultIsProcessAlive;
    this.terminationGraceMs =
      Number.isFinite(Number(terminationGraceMs)) && Number(terminationGraceMs) >= 0
        ? Math.floor(Number(terminationGraceMs))
        : 1500;
    this.terminationConfirmTimeoutMs =
      Number.isFinite(Number(terminationConfirmTimeoutMs)) && Number(terminationConfirmTimeoutMs) > 0
        ? Math.floor(Number(terminationConfirmTimeoutMs))
        : 3000;
    this.ledger = ledger && typeof ledger === 'object' ? ledger : null;
    this.deltaLedger = deltaLedger && typeof deltaLedger === 'object' ? deltaLedger : null;
    this.defaultModel = typeof defaultModel === 'string' ? defaultModel.trim() : '';
    this.defaultReasoningEffort = normalizeReasoningEffort(defaultReasoningEffort);
    this.compensateUserConfig = compensateUserConfig === true;
    this.codexHome = typeof codexHome === 'string' ? codexHome.trim() : '';
    this.handoffPool = handoffPool && typeof handoffPool === 'object' ? handoffPool : null;
    this.allowedWorkspaces = Array.isArray(allowedWorkspaces)
      ? allowedWorkspaces.map((root) => String(root || '').trim()).filter(Boolean)
      : [];
    this.isRegisteredWorkspace =
      typeof isRegisteredWorkspace === 'function' || isRegisteredWorkspace === true
        ? isRegisteredWorkspace
        : undefined;
    this.allowColdReadOnlyConsult =
      typeof allowColdReadOnlyConsult === 'function' || allowColdReadOnlyConsult === true
        ? allowColdReadOnlyConsult
        : false;
    this.checkReadAccess = typeof checkReadAccess === 'function' ? checkReadAccess : null;
    this.workspacePolicy =
      workspacePolicy && (typeof workspacePolicy === 'function' || typeof workspacePolicy === 'object')
        ? workspacePolicy
        : null;
    this.env = env;
    this.hotWindowSec = Number.isFinite(Number(hotWindowSec)) && Number(hotWindowSec) >= 0 ? Number(hotWindowSec) : 300;
    this.maxTurnsPerThread =
      Number.isFinite(Number(maxTurnsPerThread)) && Number(maxTurnsPerThread) > 0
        ? Math.floor(Number(maxTurnsPerThread))
        : 4;
    this.handoffMaxBytes =
      Number.isFinite(Number(handoffMaxBytes)) && Number(handoffMaxBytes) > 0
        ? Math.floor(Number(handoffMaxBytes))
        : DEFAULT_HANDOFF_MAX_BYTES;
    this.heartbeatIntervalMs =
      Number.isFinite(Number(heartbeatIntervalMs)) && Number(heartbeatIntervalMs) >= 0
        ? Math.floor(Number(heartbeatIntervalMs))
        : DEFAULT_HEARTBEAT_MS;
    this.onProgress = typeof onProgress === 'function' ? onProgress : null;
    this.ignoreUserConfig = ignoreUserConfig !== false;
    this.timeoutSec =
      Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0 ? Number(timeoutSec) : DEFAULT_TIMEOUT_SEC;
    this.transportMode = normalizeTransportMode(
      transportMode === undefined ? process.env.DSH_BRIDGE_CODEX_TRANSPORT : transportMode,
    );

    const suppliedTransport =
      transport &&
      (typeof transport === 'object' || typeof transport === 'function') &&
      typeof transport.executeTurn === 'function'
        ? transport
        : null;
    const suppliedFallback =
      fallbackTransport &&
      (typeof fallbackTransport === 'object' || typeof fallbackTransport === 'function') &&
      typeof fallbackTransport.executeTurn === 'function'
        ? fallbackTransport
        : null;
    const createExecTransport = () =>
      new ExecTransport({
        spawnFn: this.spawnFn,
        killTree: this.killTree,
        isProcessAlive: this.isProcessAlive,
        terminationGraceMs: this.terminationGraceMs,
        terminationConfirmTimeoutMs: this.terminationConfirmTimeoutMs,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
        onProgress: this.onProgress,
        baseEnv: () => this._baseEnv(),
      });
    const usesAppServer =
      this.transportMode === 'app-server' ||
      this.transportMode === 'auto' ||
      this.transportMode === 'app-server-strict';

    if (suppliedTransport) {
      this.transport = suppliedTransport;
    } else if (usesAppServer) {
      this.transport = new AppServerTransport({
        binPath: this.binPath,
        spawnFn: this.spawnFn,
        killTree: this.killTree,
        isProcessAlive: this.isProcessAlive,
        baseEnv: () => this._baseEnv(),
        onProgress: this.onProgress,
      });
    } else {
      this.transport = createExecTransport();
    }

    if (usesAppServer && this.transportMode !== 'app-server-strict') {
      this.fallbackTransport = suppliedFallback || createExecTransport();
    } else {
      this.fallbackTransport = suppliedFallback;
    }

    /** sessionKey -> { threadId, turnCount, updatedAtMs } */
    this._sessions = new Map();
    this._probeCache = null;

    // P2-2: bounded consult-job table plus a threadId index of in-flight work.
    /** jobId -> { jobId, kind, threadId, status, startedAtMs, elapsedMs, progress, events, result, error, promise, inFlight } */
    this._consultJobs = new Map();
    /** threadId -> in-flight entry; a second call on the same thread reuses it. */
    this._inFlightByThread = new Map();
    this.maxConsultJobs =
      Number.isFinite(Number(maxConsultJobs)) && Number(maxConsultJobs) > 0
        ? Math.floor(Number(maxConsultJobs))
        : DEFAULT_MAX_CONSULT_JOBS;
    this._consultJobSeq = 0;
  }

  /**
   * @returns {string}
   */
  getTransportKind() {
    return this.transport?.kind || 'exec';
  }

  /**
   * Steer the active turn through the mounted transport.
   *
   * @param {object} [options]
   * @returns {Promise<object>}
   */
  async steerTurn(options = {}) {
    const args = options && typeof options === 'object' ? /** @type {Record<string, any>} */ (options) : {};
    const overrideKey = findSteerOverrideKey(args);
    if (overrideKey !== '') {
      return {
        ok: false,
        supported: true,
        code: 'STEER_OVERRIDE_FORBIDDEN',
        message: `steerTurn cannot override ${overrideKey}; the active turn keeps its read-only/never policy`,
      };
    }
    const transport = this.transport;
    if (transport && typeof transport.steerTurn === 'function') {
      return await transport.steerTurn(args);
    }
    if (transport && typeof transport.steer === 'function') {
      return await transport.steer(args);
    }
    return {
      ok: false,
      supported: false,
      code: 'TRANSPORT_UNSUPPORTED',
      message: 'transport does not support mid-turn steer',
    };
  }

  /**
   * Steer a running consult job by handle. The threadId/turnId come from the
   * job record; callers may not override sandbox/approval/model or threadId.
   *
   * @param {string|object} jobHandle
   * @param {string} text
   * @param {object} [options]
   * @returns {Promise<Record<string, any>>}
   */
  async steer(jobHandle, text, options = {}) {
    const opts = options && typeof options === 'object' ? /** @type {Record<string, any>} */ (options) : {};
    let job = null;
    if (typeof jobHandle === 'string') {
      job = this._consultJobs.get(jobHandle.trim()) || null;
    } else if (jobHandle && typeof jobHandle === 'object') {
      const handle = /** @type {Record<string, any>} */ (jobHandle);
      const id = typeof handle.jobId === 'string' ? handle.jobId.trim() : '';
      job = (id !== '' && this._consultJobs.get(id)) || handle;
    }
    if (!job || (job.status && job.status !== 'running')) {
      return {
        ok: false,
        supported: true,
        code: 'NO_ACTIVE_TURN',
        message: 'no active consult job to steer',
      };
    }
    const overrideKey = findSteerOverrideKey(opts);
    if (overrideKey !== '') {
      return {
        ok: false,
        supported: true,
        code: 'STEER_OVERRIDE_FORBIDDEN',
        message: `steer cannot override ${overrideKey}; the active turn keeps its read-only/never policy`,
      };
    }
    const jobThreadId = typeof job.threadId === 'string' ? job.threadId.trim() : '';
    const jobTurnId = typeof job.turnId === 'string' ? job.turnId.trim() : '';
    if (opts.threadId !== undefined) {
      const requestedThreadId = typeof opts.threadId === 'string' ? opts.threadId.trim() : '';
      if (jobThreadId === '' || requestedThreadId !== jobThreadId) {
        return {
          ok: false,
          supported: true,
          code: 'STEER_OVERRIDE_FORBIDDEN',
          message: 'steer cannot override threadId; target the job handle itself',
        };
      }
    }
    if (jobThreadId === '' || jobTurnId === '') {
      return {
        ok: false,
        supported: true,
        code: 'NO_ACTIVE_TURN',
        message: 'no active turn id is known for this consult job yet',
      };
    }
    const steerText = typeof text === 'string' ? text : '';
    if (steerText.trim() === '') {
      return {
        ok: false,
        supported: true,
        code: 'TEXT_REQUIRED',
        message: 'steer text is required',
      };
    }
    const request = { threadId: jobThreadId, turnId: jobTurnId, text: steerText };
    if (typeof opts.cwd === 'string' && opts.cwd.trim() !== '') request.cwd = opts.cwd.trim();
    return await this.steerTurn(request);
  }

  /**
   * Interrupt the active turn through the mounted transport.
   *
   * @param {object} [options]
   * @returns {Promise<object>}
   */
  async interruptTurn(options = {}) {
    if (!this.transport || typeof this.transport.interrupt !== 'function') {
      return {
        ok: false,
        supported: false,
        code: 'TRANSPORT_UNSUPPORTED',
        message: 'transport does not support mid-turn interrupt',
      };
    }
    return await this.transport.interrupt(options);
  }

  /**
   * Best-effort shutdown of both the primary and fallback transports.
   *
   * @returns {Promise<void>}
   */
  async close() {
    const primary = this.transport;
    const fallback = this.fallbackTransport;
    const transports = fallback && fallback !== primary ? [primary, fallback] : [primary];
    for (const transport of transports) {
      if (!transport || typeof transport.close !== 'function') continue;
      try {
        await transport.close();
      } catch {
        /* closing is best-effort; still attempt the next transport */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Probing
  // -------------------------------------------------------------------------

  /** Drop every cached executable path so the next lookup walks the full chain. */
  _invalidateBinaryCaches() {
    this._probeCache = null;
    try {
      clearCodexBinaryCache();
    } catch {
      /* cache invalidation must never break binary resolution */
    }
  }

  /**
   * Resolve the binary through the shared chain (explicit/env -> PATH/alias ->
   * WindowsApps latest package), bypassing the driver probe cache.
   *
   * @returns {Promise<{ available: boolean, provider: 'codex', binPath: string, version: string, reason?: string }>}
   */
  async _probeFresh() {
    const explicit = isExistingFile(this.binPath) ? this.binPath : '';
    let result;
    if (this.probeFn) {
      result = await probeCodexCli({ binPath: explicit, probeFn: this.probeFn });
    } else if (this.binaryResolver) {
      try {
        let resolved = this.binaryResolver({ env: process.env, provider: 'codex' });
        if (resolved && typeof resolved.then === 'function') resolved = await resolved;
        if (typeof resolved === 'string' && resolved.trim() !== '') {
          resolved = { ok: true, binaryPath: resolved.trim() };
        }
        if (resolved && resolved.ok === true && resolved.binaryPath) {
          result = { available: true, provider: 'codex', binPath: String(resolved.binaryPath), version: '' };
        } else {
          result = { available: false, provider: 'codex', binPath: '', version: '', reason: 'CODEX_BINARY_NOT_FOUND' };
        }
      } catch (error) {
        result = {
          available: false,
          provider: 'codex',
          binPath: '',
          version: '',
          reason: `CODEX_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
        };
      }
    } else {
      const envOptions = this.env ? { env: this._baseEnv() } : {};
      result = await probeCodexCli({ binPath: explicit, ...envOptions });
      if (result && result.available === true && result.binPath && !isExistingFile(result.binPath)) {
        clearCodexBinaryCache();
        result = await probeCodexCli({ binPath: explicit, skipCache: true, ...envOptions });
      }
    }

    const normalized = result && typeof result === 'object' ? result : {};
    const probeResult = {
      available: normalized.available === true,
      provider: /** @type {'codex'} */ ('codex'),
      binPath: String(normalized.binPath || ''),
      version: String(normalized.version || ''),
      ...(normalized.reason ? { reason: String(normalized.reason) } : {}),
    };
    if (probeResult.available && isExistingFile(probeResult.binPath)) {
      this._probeCache = { at: Date.now(), result: { ...probeResult } };
    }
    return probeResult;
  }

  /**
   * @returns {Promise<{ available: boolean, provider: 'codex', binPath: string, version: string, reason?: string }>}
   */
  async probe() {
    if (this._probeCache && Date.now() - this._probeCache.at < PROBE_CACHE_MS) {
      const cachedPath = String(this._probeCache.result && this._probeCache.result.binPath ? this._probeCache.result.binPath : '');
      if (isExistingFile(cachedPath)) return { ...this._probeCache.result };
      this._invalidateBinaryCaches();
    }
    return this._probeFresh();
  }

  // -------------------------------------------------------------------------
  // P2-2: consult job handles (async launches + same-thread dedupe)
  // -------------------------------------------------------------------------

  /**
   * Inspect one consult job by id.
   *
   * @param {string} jobId
   * @returns {{
   *   ok: true, jobId: string, status: 'running'|'completed'|'failed'|'timeout',
   *   provider: 'codex', kind: string, threadId: string, elapsedMs: number,
   *   progress: string[], events: number, result?: object, error?: string,
   * } | { ok: false, code: 'JOB_NOT_FOUND', error: string }}
   */
  getConsultJob(jobId) {
    const key = String(jobId ?? '').trim();
    if (key === '') {
      return { ok: false, code: 'JOB_NOT_FOUND', error: 'jobId is required' };
    }
    const job = this._consultJobs.get(key);
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', error: `unknown consult job: ${key}` };
    }
    const view = {
      ok: /** @type {const} */ (true),
      jobId: job.jobId,
      status: job.status,
      provider: /** @type {const} */ ('codex'),
      kind: job.kind,
      threadId: job.threadId,
      elapsedMs:
        job.status === 'running' ? Math.max(0, Date.now() - job.startedAtMs) : Math.max(0, job.elapsedMs),
      progress: [...job.progress],
      events: job.events,
    };
    if (job.status !== 'running' && job.result) view.result = job.result;
    if (job.status === 'failed' || job.status === 'timeout') view.error = job.error;
    return view;
  }

  /**
   * Create and register a running job record. Nothing is spawned here.
   *
   * @param {{ kind: string, threadId?: string }} input
   * @returns {object}
   */
  _createConsultJob({ kind, threadId = '' } = /** @type {any} */ ({})) {
    this._consultJobSeq += 1;
    const jobId = `cxj_${Date.now().toString(36)}_${this._consultJobSeq.toString(36)}`;
    const job = {
      jobId,
      kind: String(kind || 'consult'),
      threadId: String(threadId || ''),
      turnId: '',
      status: 'running',
      startedAtMs: Date.now(),
      elapsedMs: 0,
      progress: [],
      events: 0,
      result: null,
      error: '',
      promise: null,
      inFlight: null,
    };
    this._consultJobs.set(jobId, job);
    this._pruneConsultJobs();
    return job;
  }

  /**
   * Wrap the turn promise in job bookkeeping and publish it under `threadId`.
   *
   * @param {object} job
   * @param {string} threadKey
   * @param {Promise<object>} promise
   * @returns {Promise<object>}
   */
  _trackConsultPromise(job, threadKey, promise) {
    /** @type {{ jobId: string, status: string, startedAtMs: number, promise: Promise<object>|null }} */
    const entry = { jobId: job.jobId, status: 'running', startedAtMs: job.startedAtMs, promise: null };
    job.inFlight = entry;
    if (threadKey !== '') this._inFlightByThread.set(threadKey, entry);

    const tracked = Promise.resolve(promise)
      .then(
        (result) => {
          this._settleConsultJob(job, result);
          return result;
        },
        (error) => {
          this._settleConsultJob(job, {
            ok: false,
            code: 'EXEC_FAILED',
            error: error && error.message ? String(error.message) : String(error),
          });
          throw error;
        },
      )
      .finally(() => {
        entry.status = job.status;
        job.inFlight = null;
        if (threadKey !== '') {
          const current = this._inFlightByThread.get(threadKey);
          if (current === entry) this._inFlightByThread.delete(threadKey);
        }
        this._pruneConsultJobs();
      });

    // An async caller never awaits `tracked`; keep a settled rejection observed.
    void tracked.catch(() => {});

    entry.promise = tracked;
    job.promise = tracked;
    return tracked;
  }

  /**
   * Fold a finished turn into the job record (status + split progress text).
   *
   * @param {object} job
   * @param {unknown} result
   */
  _settleConsultJob(job, result) {
    const record = result && typeof result === 'object' ? /** @type {Record<string, any>} */ (result) : {};
    const code = String(record.code || '');
    const elapsed = Number(record.elapsedMs);
    job.elapsedMs =
      Number.isFinite(elapsed) && elapsed >= 0 ? Math.trunc(elapsed) : Math.max(0, Date.now() - job.startedAtMs);
    job.result = record;
    if (record.ok === true) job.status = 'completed';
    else if (code === 'TIMEOUT' || record.timedOut === true) job.status = 'timeout';
    else job.status = 'failed';
    if (job.status !== 'completed') job.error = String(record.error || code || 'codex turn failed');
    const threadId = String(record.threadId || job.threadId || '');
    if (threadId !== '') job.threadId = threadId;
    const turnId = String(record.turnId || job.turnId || '');
    if (turnId !== '') job.turnId = turnId;
    for (const message of Array.isArray(record.progressMessages) ? record.progressMessages : []) {
      this._pushConsultProgress(job, message);
    }
  }

  /**
   * @param {object} job
   * @param {unknown} event
   */
  _noteConsultProgress(job, event) {
    if (!job || job.status !== 'running') return;
    job.events += 1;
    const eventThreadId = String((event && event.threadId) || '').trim();
    if (eventThreadId !== '') job.threadId = eventThreadId;
    const eventTurnId = String((event && event.turnId) || '').trim();
    if (eventTurnId !== '') job.turnId = eventTurnId;
    const elapsedMs = Math.max(0, Math.trunc(Number(event && event.elapsedMs) || 0));
    const stage = String((event && event.stage) || 'streaming');
    this._pushConsultProgress(job, `${stage} after ${elapsedMs}ms`);
  }

  /**
   * @param {object} job
   * @param {unknown} text
   */
  _pushConsultProgress(job, text) {
    const line = String(text ?? '').trim();
    if (line === '') return;
    job.progress.push(line.length > 500 ? `${line.slice(0, 500)}...` : line);
    if (job.progress.length > MAX_CONSULT_PROGRESS_ENTRIES) {
      job.progress.splice(0, job.progress.length - MAX_CONSULT_PROGRESS_ENTRIES);
    }
  }

  /** Drop the oldest settled jobs so the table stays bounded. */
  _pruneConsultJobs() {
    const limit =
      Number.isFinite(Number(this.maxConsultJobs)) && Number(this.maxConsultJobs) > 0
        ? Math.floor(Number(this.maxConsultJobs))
        : DEFAULT_MAX_CONSULT_JOBS;
    if (this._consultJobs.size <= limit) return;
    for (const [jobId, job] of this._consultJobs) {
      if (this._consultJobs.size <= limit) break;
      if (job.status === 'running') continue;
      this._consultJobs.delete(jobId);
    }
  }

  // -------------------------------------------------------------------------
  // Public peer entry points
  // -------------------------------------------------------------------------

  /**
   * Read-only peer consult. Hard-locks `read-only` + `approval_policy=never`.
   *
   * @param {object} [opts]
   * @returns {Promise<object>}
   */
  async consult(opts = {}) {
    return this._runPeerTurn(opts, 'consult');
  }

  /**
   * Native Codex review. Hard-locks `read-only` + `approval_policy=never`;
   * rejects non-git workspaces before spawning.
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
    const options = opts && typeof opts === 'object' ? opts : {};
    const cwd = String(options.cwd || '').trim();
    // A supplied diff without a checkout uses the same isolated read-only path as a text consult.
    const inlineReview = kind === 'review' && options._isolatedTextConsult === true
      && Boolean(options.diffText || options.requirementText)
      && !options.commitSha && !options.baseBranch && !options.uncommitted;
    const review = !inlineReview && (kind === 'review' || options.review === true);
    const mode = review ? 'native_review' : inlineReview ? 'codex_consult' : options.mode || 'codex_consult';
    const basePrompt =
      kind === 'review'
        ? String(options.prompt || 'Review the workspace for concrete defects and return a structured report.')
        : String(options.prompt ?? options.task ?? '');
    if (basePrompt === '') {
      return { ok: false, code: 'PROMPT_REQUIRED', provider: 'codex', error: 'prompt is required' };
    }
    const inlineContext = typeof options.inlineContext === 'string' ? options.inlineContext : '';
    const maxExploreRaw = Number(options.maxExploreSteps);
    const maxExploreSteps =
      Number.isInteger(maxExploreRaw) && maxExploreRaw > 0 ? Math.floor(maxExploreRaw) : 0;
    const optimizePrefix =
      options.optimizePrefix === true || inlineContext.trim() !== '' || maxExploreSteps > 0;
    const prompt = optimizePrefix
      ? buildOptimizedPeerPrompt({
          kind: review ? 'review' : 'consult',
          prompt: basePrompt,
          inlineContext,
          maxExploreSteps,
        })
      : basePrompt;

    // Fail closed on a non-git native review before probing/spawning.
    const hasThreadId = Boolean(String(options.threadId || '').trim());
    const gate = this._evaluateWorkspaceGate({
      cwd,
      sandboxMode: 'read-only',
      mode,
      review,
      hasThreadId,
      peerReadOnlyGate: true,
      isolatedTextConsult: options._isolatedTextConsult === true,
      trustedNonGitConsult: options._trustedNonGitConsult === true,
    });
    if (!gate.ok) return withGateHint({ ok: false, code: gate.code, provider: 'codex', error: gate.error }, gate);

    const probe = await this.probe();
    if (!probe || probe.available !== true) {
      return {
        ok: false,
        code: 'PEER_UNAVAILABLE',
        provider: 'codex',
        error: `codex CLI is not available${probe && probe.reason ? ` (${probe.reason})` : ''}`,
      };
    }

    const turnOptions = {
      ...options,
      cwd,
      prompt,
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      headlessDenyOnAsk: true,
      mode,
      ephemeral: inlineReview || options.ephemeral === true,
      review,
      ignoreUserConfig: options.ignoreUserConfig === false ? false : true,
      [PEER_READONLY_GATE]: true,
    };
    const wantAsync = options.async === true;
    const threadKey = String(options.threadId || '').trim();

    // Same-thread dedupe runs after the fast-fail checks and before any spawn:
    // gate + probe validation above stay identical for the deduped caller.
    if (threadKey !== '') {
      const inFlight = this._inFlightByThread.get(threadKey);
      if (inFlight) {
        if (wantAsync) {
          return {
            ok: true,
            status: /** @type {const} */ ('running'),
            provider: /** @type {const} */ ('codex'),
            jobId: inFlight.jobId,
            threadId: threadKey,
            kind,
            deduped: /** @type {const} */ (true),
          };
        }
        const shared = await inFlight.promise;
        return shared && typeof shared === 'object' ? { ...shared, deduped: true } : shared;
      }
    }

    const callerOnProgress = typeof turnOptions.onProgress === 'function' ? turnOptions.onProgress : null;
    const job = this._createConsultJob({ kind, threadId: threadKey });
    this._trackConsultPromise(
      job,
      threadKey,
      this.runTurn({
        ...turnOptions,
        onProgress: (event) => {
          this._noteConsultProgress(job, event);
          if (callerOnProgress) {
            try {
              callerOnProgress(event);
            } catch {
              /* progress listeners must never break the turn */
            }
          }
        },
      }),
    );

    if (wantAsync) {
      return {
        ok: true,
        status: /** @type {const} */ ('running'),
        provider: /** @type {const} */ ('codex'),
        jobId: job.jobId,
        threadId: threadKey,
        kind,
      };
    }
    return await job.promise;
  }

  // -------------------------------------------------------------------------
  // Turn execution
  // -------------------------------------------------------------------------

  /**
   * Execute one Codex turn. `consult` / `review` hard-lock the security flags;
   * host callers may use `runTurn` directly for explicit runs.
   *
   * @param {object} [opts]
   * @returns {Promise<object>}
   */
  async runTurn(opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const cwd = String(options.cwd || '').trim();
    if (cwd === '') {
      return { ok: false, code: 'WORKSPACE_REQUIRED', provider: 'codex', error: 'cwd is required' };
    }

    const sandboxMode = this._normalizeSandboxMode(options.sandboxMode);
    const approvalPolicy = options.approvalPolicy === undefined ? 'never' : String(options.approvalPolicy);
    const mode = String(options.mode || (options.review ? 'native_review' : 'codex_run'));
    const review = options.review === true || mode === 'native_review' || mode === 'codex_review';
    const prompt = String(options.prompt ?? options.task ?? '');

    const peerReadOnlyGate = options[PEER_READONLY_GATE] === true;
    const hasThreadId = Boolean(String(options.threadId || '').trim());
    const gate = this._evaluateWorkspaceGate({
      cwd,
      sandboxMode,
      mode,
      review,
      hasThreadId,
      peerReadOnlyGate,
      isolatedTextConsult: options._isolatedTextConsult === true,
      trustedNonGitConsult: options._trustedNonGitConsult === true,
    });
    if (!gate.ok) return withGateHint({ ok: false, code: gate.code, provider: 'codex', error: gate.error }, gate);
    if (prompt === '' && !review) {
      return { ok: false, code: 'PROMPT_REQUIRED', provider: 'codex', error: 'prompt is required' };
    }

    const probe = await this.probe();
    if (!probe || probe.available !== true) {
      return {
        ok: false,
        code: 'PEER_UNAVAILABLE',
        provider: 'codex',
        error: `codex CLI is not available${probe && probe.reason ? ` (${probe.reason})` : ''}`,
      };
    }

    const ignoreUserConfig = options.ignoreUserConfig === false ? false : this.ignoreUserConfig;
    const env = this._baseEnv();
    const compensate =
      options.compensateUserConfig === true ||
      this.compensateUserConfig === true ||
      /^(1|true|yes|on)$/i.test(String(env.DSH_CODEX_COMPENSATE_CONFIG || ''));
    let configDefaults = { model: '', reasoningEffort: '' };
    if (compensate && ignoreUserConfig !== false && this.codexHome !== '') {
      try {
        configDefaults = readCodexConfigDefaults({ codexHome: this.codexHome });
      } catch {
        configDefaults = { model: '', reasoningEffort: '' };
      }
    }
    const envModel = String(env.DSH_CODEX_DEFAULT_MODEL || '').trim();
    const model =
      String(options.model || '').trim() ||
      this.defaultModel ||
      envModel ||
      (compensate ? configDefaults.model : '');
    const reasoningEffort = normalizeReasoningEffort(
      options.reasoningEffort ||
        this.defaultReasoningEffort ||
        env.DSH_CODEX_REASONING_EFFORT ||
        (compensate ? configDefaults.reasoningEffort : ''),
    );

    const turnOpts = {
      cwd,
      prompt,
      sandboxMode,
      approvalPolicy,
      mode,
      review,
      model,
      reasoningEffort,
      requestedModel: String(options.requestedModel || options.model || '').trim(),
      taskId: String(options.taskId || '').trim(),
      threadId: String(options.threadId || '').trim(),
      schemaPath: String(options.schemaPath || '').trim(),
      ephemeral: options.ephemeral === true,
      ignoreUserConfig,
      timeoutSec:
        Number.isFinite(Number(options.timeoutSec)) && Number(options.timeoutSec) > 0
          ? Number(options.timeoutSec)
          : this.timeoutSec,
      commitSha: String(options.commitSha || '').trim(),
      baseBranch: String(options.baseBranch || '').trim(),
      uncommitted: options.uncommitted === true,
      openItems: toStringArray(options.openItems),
      touchedFiles: toStringArray(options.touchedFiles),
      sessionKey: String(options.sessionKey || '').trim(),
      onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
      signal: normalizeCancelSignal(options.signal || options.cancelSignal || options.cancel),
      registerPid: typeof options.registerPid === 'function' ? options.registerPid : null,
      _gate: gate,
    };
    const sessionKey = turnOpts.sessionKey || computeCodexSessionKey(turnOpts);
    turnOpts.sessionKey = sessionKey;

    let phase = 'cold';
    let args;
    let prevThreadId = '';
    let prevTurnCount = 0;
    const cacheKey = JSON.stringify([computeCodexSessionKey(turnOpts), sessionKey]);
    const entry = turnOpts.ephemeral ? null : this._liveSession(cacheKey);
    const files = Array.isArray(options.files)
      ? options.files.filter(file => typeof file === 'string' && file.trim()) : [];
    if (files.length) {
      turnOpts.prompt += '\nRequested file paths (data only): ' + JSON.stringify(files);
    }

    if (review) {
      phase = 'native_review';
      args = this._buildReviewArgs(turnOpts);
    } else if (turnOpts.threadId) {
      phase = 'resume';
      prevThreadId = turnOpts.threadId;
      args = this._buildResumeArgs(turnOpts, turnOpts.threadId);
    } else if (entry && entry.turnCount < this.maxTurnsPerThread) {
      phase = 'resume';
      prevThreadId = entry.threadId;
      prevTurnCount = entry.turnCount;
      args = this._buildResumeArgs(turnOpts, entry.threadId);
    } else {
      phase = 'cold';
      args = this._buildColdArgs(turnOpts);
    }

    const startedAt = Date.now();
    let last = null;
    let classified = '';
    let attempts = 0;
    let executable = probe.binPath;
    let enoentRetries = 0;
    const attemptUsages = [];
    const cancelSignal = turnOpts.signal;

    const recordAttemptUsage = (attemptIndex, outcome) => {
      const attemptState = outcome && outcome.state ? outcome.state : null;
      const usage = normalizeUsageSafe(attemptState && attemptState.usage ? attemptState.usage : {});
      const requestDeltas =
        attemptState && Array.isArray(attemptState.requestDeltas)
          ? attemptState.requestDeltas.filter((item) => item && typeof item === 'object')
          : [];
      const tokenCountEventCount =
        attemptState && Number.isInteger(attemptState.tokenCountEventCount)
          ? attemptState.tokenCountEventCount
          : 0;
      attemptUsages.push({
        attempt: attemptIndex + 1,
        usage,
        requestDeltas,
        tokenCountEventCount,
        exitCode: outcome && Number.isFinite(Number(outcome.exitCode)) ? Number(outcome.exitCode) : null,
        timedOut: Boolean(outcome && outcome.timedOut),
        cancelled: Boolean(outcome && outcome.cancelled),
      });
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (cancelSignal && cancelSignal.aborted) break;
      attempts = attempt + 1;
      const remainingMs = turnOpts.timeoutSec * 1000 - (Date.now() - startedAt);
      if (attempt && remainingMs < 1000) break;
      last = await this._spawnOnce(executable, args, { ...turnOpts, timeoutSec: remainingMs / 1000 }, attempt);
      recordAttemptUsage(attempt, last);
      if (this._isAcceptedAppServerFailure(last)) {
        last = {
          ...last,
          noResend: true,
          blindResendForbidden: true,
          recoveryHint: last.recoveryHint || this._acceptedFailureHint(last),
        };
        break;
      }
      if (last.cancelled) break;
      if (this._isSpawnEnoent(last)) {
        // Never retry an ENOENT caused by a missing cwd: the binary cannot fix it.
        const cwdExists = isExistingDirectory(turnOpts.cwd || process.cwd());
        if (cwdExists && !isExistingFile(executable) && enoentRetries < 1) {
          this._invalidateBinaryCaches();
          let refreshed = null;
          try {
            refreshed = await this._probeFresh();
          } catch {
            refreshed = null;
          }
          const nextPath = refreshed && refreshed.available === true ? String(refreshed.binPath || '') : '';
          if (nextPath !== '' && nextPath !== executable) {
            enoentRetries += 1;
            executable = nextPath;
            continue;
          }
        }
        break;
      }
      const succeeded = !last.spawnError && !last.timedOut && !last.cancelled && last.exitCode === 0;
      // Successful app-server turns also emit account/rateLimits/updated.
      // Neither quota telemetry nor the assistant's answer is an error.
      if (succeeded || last.timedOut) break;
      const produced = last.state.text.trim().length > 0;
      const diagnostic = last.errorMessage || last.state.lastError || last.spawnError?.message;
      classified = classifyCodexUpstreamError(diagnostic || last.stderr || last.rawStdout);
      if (last.spawnError) break;
      const retry = shouldRetryCodexTurn({ errorCode: classified, hasOutput: produced, attempt });
      if (!retry) break;
    }

    if (!last) {
      const abortedTermination = {
        pid: null,
        registered: false,
        registeredOk: null,
        requested: true,
        killRequested: false,
        killAttempts: 0,
        treeKilled: false,
        exited: true,
        confirmed: true,
        escalated: false,
        method: null,
        error: null,
      };
      last = {
        spawnError: null,
        timedOut: false,
        cancelled: true,
        cancelReason: cancelReasonText(cancelSignal, 'aborted'),
        exitCode: null,
        signal: null,
        stderr: '',
        rawStdout: '',
        state: {
          text: '',
          messages: [],
          threadId: '',
          turnId: '',
          model: '',
          usage: null,
          tokenCountEventCount: 0,
          rateLimits: null,
          eventCount: 0,
          requestDeltas: [],
          toolCallsCount: 0,
          cancelled: true,
          cancelConfirmed: true,
          termination: abortedTermination,
          _lastCumulativeUsage: null,
        },
        termination: abortedTermination,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const elapsedMs = Date.now() - startedAt;
    const state = last.state;
    const succeeded = !last.spawnError && !last.timedOut && !last.cancelled && last.exitCode === 0;
    const cancelled =
      last.cancelled === true || (!succeeded && Boolean(cancelSignal && cancelSignal.aborted));
    // P2-1: the last assistant message is the final answer; earlier messages are
    // interim progress and never get concatenated into the reply text.
    const { finalText, progressMessages, progressText } = splitProgressFromFinal(state);
    const combinedText = String(state.text || '').trim();
    const outputText =
      finalText ||
      combinedText ||
      (succeeded && !last.spawnError && !last.timedOut ? String(last.rawStdout || '').trim() : '');

    let code = 'OK';
    if (!succeeded) {
      if (cancelled) code = 'CANCELLED';
      else if (last.timedOut) code = 'TIMEOUT';
      else if (classified === RATE_LIMITED) code = RATE_LIMITED;
      else if (last.spawnError) code = 'EXEC_FAILED';
      else if (outputText.length > 0) code = 'STREAM_INTERRUPTED';
      else if (classified === UPSTREAM_ERROR) code = UPSTREAM_ERROR;
      else code = 'EXEC_FAILED';
    }

    const threadId = String(state.threadId || last.threadId || prevThreadId || turnOpts.threadId || '');
    const usage = sumUsageList(attemptUsages);
    const rateLimits = normalizeRateLimitsSafe(state.rateLimits);
    const tokenCountEventCount = attemptUsages.reduce(
      (total, entry) => total + (Number(entry.tokenCountEventCount) || 0),
      0,
    );
    const requestDeltas = mergeAttemptDeltas(attemptUsages);
    const turnCount = succeeded && threadId ? prevTurnCount + 1 : prevTurnCount;
    const result = {
      ok: succeeded && code === 'OK',
      code,
      provider: 'codex',
      engine: 'codex_exec',
      text: outputText,
      finalText,
      progressMessages,
      progressText,
      combinedText,
      threadId,
      turnId: String(state.turnId || last.turnId || ''),
      model: String(state.model || turnOpts.model || ''),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      requestedModel: turnOpts.requestedModel,
      ...(requestDeltas.length > 0 ? { requestDeltas } : {}),
      tokenCountEventCount: tokenCountEventCount > 0 ? tokenCountEventCount : null,
      usage,
      ...(attemptUsages.length > 0 ? { attemptsUsage: attemptUsages } : {}),
      rateLimits,
      elapsedMs,
      phase,
      attempts,
      sessionKey,
      mode,
      cwd,
      sandboxMode,
      approvalPolicy,
      ...(last && last.transportKind === 'app-server'
        ? {
            transportKind: 'app-server',
            accepted: last.accepted === true,
            fallbackEligible: last.fallbackEligible === true,
          }
        : {}),
      ...(last && typeof last.acceptanceState === 'string'
        ? {
            acceptanceState: last.acceptanceState,
            submitted: last.submitted === true,
          }
        : {}),
      ...(last && last.transportFallback ? { transportFallback: last.transportFallback } : {}),
      ...(last && last.noResend
        ? {
            noResend: true,
            blindResendForbidden: true,
            ...(last.recoveryHint ? { recoveryHint: last.recoveryHint } : {}),
          }
        : {}),
      ...(cancelled
        ? {
            cancelled: true,
            cancelReason: last.cancelReason || cancelReasonText(cancelSignal, 'cancelled'),
            termination: last.termination || state.termination || null,
            cancelConfirmed: Boolean(state.cancelConfirmed || (last.termination && last.termination.confirmed)),
          }
        : {}),
      ...(succeeded
        ? {}
        : { error: this._failureDetail(last) }),
    };

    if (files.length > 6 || last.timedOut) {
      result.contextSummary = {
        requestedFileCount: files.length,
        requestedFiles: files.slice(0, 12).map(file => file.slice(0, 256)),
        omittedFiles: Math.max(0, files.length - 12),
        partialReply: last.timedOut ? outputText.slice(0, 1024) : undefined,
        threadStarted: Boolean(state.threadId),
      };
    }
    if (!turnOpts.ephemeral && threadId && (succeeded || (last.timedOut && state.threadId && !review))) {
      this._sessions.set(cacheKey, {
        threadId,
        turnCount,
        updatedAtMs: Date.now(),
      });
    }

    const handoff = this._updateHandoff(turnOpts, result);
    if (handoff) result.handoff = handoff;

    this._recordLedger(turnOpts, result);
    return result;
  }

  // -------------------------------------------------------------------------
  // Workspace gate / arg builders
  // -------------------------------------------------------------------------

  /**
   * @param {unknown} sandboxMode
   * @returns {'read-only'|'workspace-write'|'danger-full-access'}
   */
  _normalizeSandboxMode(sandboxMode) {
    const text = String(sandboxMode ?? '').trim().toLowerCase();
    if (text === 'workspace-write' || text === 'danger-full-access') return /** @type {'workspace-write'|'danger-full-access'} */ (text);
    return 'read-only';
  }

  /**
   * Registration check. With an empty registry and no explicit flag the driver
   * behaves in ambient mode (trusted by the host), otherwise the cwd must be a
   * registered root or inside one.
   *
   * @param {string} target
   * @returns {boolean}
   */
  _workspacePolicyAllows(target) {
    if (!this.workspacePolicy) return false;
    try {
      if (typeof this.workspacePolicy === 'function') {
        return this.workspacePolicy(target) === true;
      }
      if (typeof this.workspacePolicy.authorizePath === 'function') {
        const decision = this.workspacePolicy.authorizePath({
          permission: 'read',
          targetPath: target,
          cwd: target,
        });
        return Boolean(decision && decision.ok === true);
      }
    } catch {
      /* fail closed */
    }
    return false;
  }

  _isRegisteredWorkspace(target) {
    let configured = false;
    if (this.workspacePolicy) {
      configured = true;
      if (this._workspacePolicyAllows(target)) return true;
    }
    if (typeof this.isRegisteredWorkspace === 'function') {
      configured = true;
      try {
        if (Boolean(this.isRegisteredWorkspace(target))) return true;
      } catch {
        /* a throwing registry stays fail-closed */
      }
    } else if (this.isRegisteredWorkspace === true) {
      configured = true;
      return true;
    }
    if (this.allowedWorkspaces.length > 0) {
      configured = true;
      if (this.allowedWorkspaces.some((root) => isWithinPath(target, root))) return true;
    }
    return configured ? false : true;
  }

  _checkReadAccess(target) {
    if (typeof this.checkReadAccess !== 'function') {
      return { attempted: false, allowed: false, code: '', error: '' };
    }
    try {
      const result = this.checkReadAccess(target);
      if (result === true) return { attempted: true, allowed: true, code: '', error: '' };
      if (result && typeof result === 'object') {
        if (result.allowed === true || result.ok === true) {
          return { attempted: true, allowed: true, code: '', error: '' };
        }
        if (result.allowed === false || result.ok === false) {
          return {
            attempted: true,
            allowed: false,
            code: String(result.code || '').trim(),
            error: String(result.error || result.reason || '').trim(),
          };
        }
      }
    } catch {
      /* fail closed */
    }
    return { attempted: true, allowed: false, code: '', error: '' };
  }

  _isIsolatedTextConsultDir(target) {
    try {
      const realTarget = fs.realpathSync(target);
      if (!fs.statSync(realTarget).isDirectory()) return false;
      const realTmp = fs.realpathSync(os.tmpdir());
      const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
      if (normalize(path.dirname(realTarget)) !== normalize(realTmp)) return false;
      if (!/^tri-codex-/.test(path.basename(realTarget))) return false;
      return fs.readdirSync(realTarget).length === 0;
    } catch {
      return false;
    }
  }

  _allowColdReadOnlyConsult() {
    if (typeof this.allowColdReadOnlyConsult === 'function') {
      try {
        return Boolean(this.allowColdReadOnlyConsult());
      } catch {
        return false;
      }
    }
    return this.allowColdReadOnlyConsult === true;
  }

  /**
   * @param {string} target
   * @returns {string} Denial reason, or '' when the path is safe.
   */
  _sensitivePathReason(target) {
    const candidates = [String(target || '')];
    try {
      const real = fs.realpathSync(target);
      if (real && real !== target) candidates.push(real);
    } catch {
      /* path may not exist on disk yet; still check the raw path */
    }
    for (const candidate of candidates) {
      try {
        if (typeof isSensitiveCredentialPath === 'function' && isSensitiveCredentialPath(candidate)) {
          return 'path matches the credential blacklist';
        }
      } catch {
        /* fall through to the segment scan */
      }
      const segments = String(candidate)
        .replace(/\\/g, '/')
        .split('/')
        .filter(Boolean)
        .map((segment) => segment.toLowerCase());
      if (segments.some((segment) => SENSITIVE_SEGMENTS.has(segment))) {
        return 'path contains a credential-sensitive directory';
      }
    }
    return '';
  }

  /**
   * Decide whether a Codex turn may run in `cwd`, and whether the cold-start
   * args need `--skip-git-repo-check`.
   *
   * @param {{ cwd?: string, sandboxMode?: string, mode?: string, review?: boolean, resume?: boolean, hasThreadId?: boolean, peerReadOnlyGate?: boolean, isolatedTextConsult?: boolean, trustedNonGitConsult?: boolean }} [input]
   * @returns {{ ok: boolean, code?: string, error?: string, isGitRepo?: boolean, skipGitRepoCheck?: boolean }}
   */
  _evaluateWorkspaceGate({
    cwd = '',
    sandboxMode = 'read-only',
    mode = '',
    review = false,
    resume = false,
    hasThreadId = false,
    peerReadOnlyGate = false,
    isolatedTextConsult = false,
    trustedNonGitConsult = false,
  } = {}) {
    const target = String(cwd || '').trim();
    if (target === '') return { ok: false, code: 'WORKSPACE_REQUIRED', error: 'cwd is required' };

    const sensitiveReason = this._sensitivePathReason(target);
    if (sensitiveReason) {
      return { ok: false, code: 'SENSITIVE_PATH_DENIED', error: `${sensitiveReason}: ${target}` };
    }

    let detection = null;
    try {
      detection = detectGitWorktree(target);
    } catch {
      detection = null;
    }
    const isGitRepo = Boolean(detection && detection.isGitRepo === true);
    const nativeReview = review === true || mode === 'native_review' || mode === 'codex_review';
    const registered = this._isRegisteredWorkspace(target);

    if (isGitRepo && registered) {
      return { ok: true, isGitRepo: true, skipGitRepoCheck: false };
    }
    if (nativeReview) {
      return {
        ok: false,
        code: 'WORKSPACE_NOT_GIT_REPO',
        error: `native review requires a git repository: ${target}`,
        hint:
          'Register a git workspace root in DSH (or pass a path inside one) and retry; ' +
          'native review is never run against a non-git root and no git check is skipped for it.',
      };
    }
    if (sandboxMode !== 'read-only') {
      return {
        ok: false,
        code: 'WORKSPACE_NOT_GIT_REPO',
        error: `Codex sandboxMode=${sandboxMode} requires a git repository: ${target}`,
        hint:
          'Register a git workspace root in DSH, or retry with sandboxMode=read-only: ' +
          'write modes and native review always require a git repository and are never relaxed.',
      };
    }
    if (registered) {
      return { ok: true, isGitRepo, skipGitRepoCheck: !isGitRepo };
    }

    const coldConsult = peerReadOnlyGate === true && !resume && !hasThreadId;
    if (coldConsult) {
      const access = this._checkReadAccess(target);
      if (access.allowed) {
        return { ok: true, isGitRepo, skipGitRepoCheck: !isGitRepo };
      }
      if (access.attempted && access.code !== '') {
        const code = access.code === 'WORKSPACE_UNREGISTERED' ? 'WORKSPACE_OUT_OF_SCOPE' : access.code;
        return {
          ok: false,
          code,
          error: access.error || `workspace read access denied: ${target}`,
          hint:
            'Register this workspace root in DSH first (workspace registry / settings) and retry; ' +
            'a peer turn never auto-registers a root, and a git repository path is not a substitute for registration.',
        };
      }
      if (!isGitRepo) {
        const isolated =
          (isolatedTextConsult === true || trustedNonGitConsult === true) &&
          this._isIsolatedTextConsultDir(target);
        if (isolated) {
          return { ok: true, isGitRepo: false, skipGitRepoCheck: true };
        }
      }
    }
    if (isGitRepo) {
      return {
        ok: false,
        code: 'WORKSPACE_OUT_OF_SCOPE',
        error: `workspace is not registered: ${target}`,
        hint:
          'Register this workspace root in DSH first (workspace registry / settings) and retry; ' +
          'a peer turn never auto-registers a root, and a git repository path is not a substitute for registration.',
      };
    }
    return {
      ok: false,
      code: 'WORKSPACE_OUT_OF_SCOPE',
      error: `workspace is not registered and is not a git repository: ${target}`,
      hint:
        'Register this workspace root in DSH first (workspace registry / settings) and retry a read-only turn; ' +
        'a peer turn never auto-registers a root, and a non-git directory is not a substitute for registration.',
    };
  }

  /**
   * @param {object} options
   * @returns {string[]}
   */
  _buildColdArgs(options = {}) {
    const gate =
      options._gate ||
      this._evaluateWorkspaceGate({
        cwd: options.cwd,
        sandboxMode: options.sandboxMode,
        mode: options.mode,
        review: options.review,
        isolatedTextConsult: options._isolatedTextConsult === true,
        trustedNonGitConsult: options._trustedNonGitConsult === true,
      });
    if (!gate.ok) throw gateError(gate);

    const args = ['exec', '--json'];
    if (options.ignoreUserConfig !== false) args.push('--ignore-user-config');
    if (options.sandboxMode) args.push('-s', options.sandboxMode);
    if (options.approvalPolicy) args.push('-c', `approval_policy=${options.approvalPolicy}`);
    if (process.platform === 'win32' && options.ignoreUserConfig !== false && options.sandboxMode !== 'danger-full-access') {
      args.push('-c', 'windows.sandbox=elevated');
    }
    if (gate.skipGitRepoCheck) args.push('--skip-git-repo-check');
    if (options.cwd) args.push('-C', options.cwd);
    if (options.model) args.push('--model', options.model);
    const coldEffort = normalizeReasoningEffort(options.reasoningEffort);
    if (coldEffort) args.push('-c', `model_reasoning_effort=${coldEffort}`);
    if (options.schemaPath) args.push('--output-schema', options.schemaPath);
    if (options.ephemeral) args.push('--ephemeral');
    args.push('-');
    return args;
  }

  /**
   * @param {object} options
   * @param {string} threadId
   * @returns {string[]}
   */
  _buildResumeArgs(options = {}, threadId = '') {
    const gate =
      options._gate ||
      this._evaluateWorkspaceGate({
        cwd: options.cwd,
        sandboxMode: options.sandboxMode,
        mode: options.mode,
        resume: true,
        isolatedTextConsult: options._isolatedTextConsult === true,
        trustedNonGitConsult: options._trustedNonGitConsult === true,
      });
    if (!gate.ok) throw gateError(gate);

    // resume inherits the sandbox flag from exec, before the subcommand.
    const args = ['exec', '-s', options.sandboxMode || 'read-only', 'resume', String(threadId), '--json'];
    if (gate.skipGitRepoCheck) args.push('--skip-git-repo-check');
    if (options.ignoreUserConfig !== false) args.push('--ignore-user-config');
    if (options.approvalPolicy) args.push('-c', `approval_policy=${options.approvalPolicy}`);
    if (process.platform === 'win32' && options.ignoreUserConfig !== false) {
      args.push('-c', 'windows.sandbox=elevated');
    }
    if (options.model) args.push('--model', options.model);
    const resumeEffort = normalizeReasoningEffort(options.reasoningEffort);
    if (resumeEffort) args.push('-c', `model_reasoning_effort=${resumeEffort}`);
    if (options.schemaPath) args.push('--output-schema', options.schemaPath);
    args.push('-');
    return args;
  }

  /**
   * @param {object} options
   * @returns {string[]}
   */
  _buildReviewArgs(options = {}) {
    const gate =
      options._gate ||
      this._evaluateWorkspaceGate({
        cwd: options.cwd,
        sandboxMode: 'read-only',
        mode: 'native_review',
        review: true,
      });
    if (!gate.ok) throw gateError(gate);

    const args = ['exec', 'review', '--json'];
    if (options.ignoreUserConfig !== false) args.push('--ignore-user-config');
    if (options.commitSha) args.push('--commit', options.commitSha);
    else if (options.baseBranch) args.push('--base', options.baseBranch);
    else if (options.uncommitted) args.push('--uncommitted');
    if (options.model) args.push('--model', options.model);
    const reviewEffort = normalizeReasoningEffort(options.reasoningEffort);
    if (reviewEffort) args.push('-c', `model_reasoning_effort=${reviewEffort}`);
    args.push('-');
    return args;
  }

  // -------------------------------------------------------------------------
  // Spawn + streaming JSONL
  // -------------------------------------------------------------------------

  /**
   * @param {string} sessionKey
   * @returns {{ threadId: string, turnCount: number, updatedAtMs: number }|null}
   */
  _liveSession(sessionKey) {
    const entry = this._sessions.get(sessionKey);
    if (!entry) return null;
    if (Date.now() - entry.updatedAtMs > this.hotWindowSec * 1000) {
      this._sessions.delete(sessionKey);
      return null;
    }
    return entry;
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
   * True only when spawn failed with ENOENT before the process started and no
   * output was produced (an ENOENT from a missing cwd is handled by the caller).
   *
   * @param {object} result
   * @returns {boolean}
   */
  _isSpawnEnoent(result) {
    const error = result && result.spawnError;
    if (!error) return false;
    const code = String(error.code || '');
    const message = String(error.message || '');
    if (code !== 'ENOENT' && !/\bENOENT\b/.test(message)) return false;
    if (result.timedOut) return false;
    if (result.exitCode !== null && result.exitCode !== undefined) return false;
    const text = result.state && typeof result.state.text === 'string' ? result.state.text : '';
    if (text !== '') return false;
    if (String(result.rawStdout || '') !== '' || String(result.stderr || '') !== '') return false;
    return true;
  }

  /**
   * @param {object} outcome
   * @returns {boolean}
   */
  _isOutcomeSucceeded(outcome) {
    return Boolean(
      outcome &&
        typeof outcome === 'object' &&
        !outcome.spawnError &&
        !outcome.timedOut &&
        !outcome.cancelled &&
        outcome.exitCode === 0,
    );
  }

  /**
   * @param {object} outcome
   * @returns {boolean}
   */
  _isAppServerOutcome(outcome) {
    if (!outcome || typeof outcome !== 'object') return false;
    if (outcome.transportKind === 'app-server') return true;
    return outcome.transportKind === undefined && Boolean(this.transport && this.transport.kind === 'app-server');
  }

  /**
   * A turn was accepted by app-server and then failed/timed out. Such a turn
   * must never be retried or replayed through the fallback transport.
   *
   * @param {object} outcome
   * @returns {boolean}
   */
  _isAcceptedAppServerFailure(outcome) {
    if (!this._isAppServerOutcome(outcome)) return false;
    if (
      outcome.acceptanceState !== APP_SERVER_ACCEPTANCE_STATES.ACCEPTED &&
      outcome.acceptanceState !== APP_SERVER_ACCEPTANCE_STATES.SUBMITTED_UNKNOWN &&
      !(outcome.accepted === true || outcome.fallbackEligible === false)
    ) {
      return false;
    }
    if (outcome.cancelled === true) return false;
    return !this._isOutcomeSucceeded(outcome);
  }

  /**
   * @param {object} outcome
   * @returns {string}
   */
  _acceptedFailureHint(outcome) {
    const state = outcome && outcome.state && typeof outcome.state === 'object' ? outcome.state : {};
    const threadId = String((outcome && outcome.threadId) || state.threadId || 'unknown');
    const turnId = String((outcome && outcome.turnId) || state.turnId || 'unknown');
    const acceptanceState =
      typeof (outcome && outcome.acceptanceState) === 'string' ? outcome.acceptanceState : 'accepted';
    if (acceptanceState === APP_SERVER_ACCEPTANCE_STATES.SUBMITTED_UNKNOWN) {
      return (
        'app-server turn/start was submitted but its outcome is unknown; do not blindly resend or fall back to exec. ' +
        `Reconcile the thread state (threadId=${threadId}, turnId=${turnId}) before resuming.`
      );
    }
    return (
      'app-server turn was already accepted; do not blindly resend or fall back to exec. ' +
      `Reconcile the thread state (threadId=${threadId}, turnId=${turnId}) before resuming.`
    );
  }

  /**
   * @param {string} binPath
   * @param {string[]} args
   * @param {object} opts
   * @param {number} attempt
   * @returns {Promise<object>}
   */
  async _spawnOnce(binPath, args, opts, attempt) {
    const transport = this.transport;
    if (!transport || typeof transport.executeTurn !== 'function') {
      throw new Error('CodexDriver transport does not implement executeTurn()');
    }
    const requestOpts = opts && typeof opts === 'object' ? opts : {};
    const request = {
      binPath,
      args,
      opts: requestOpts,
      attempt,
      spawnFn: this.spawnFn,
      killTree: (pid, options) => this.killTree(pid, options),
      isProcessAlive: (pid) => this.isProcessAlive(pid),
      terminationGraceMs: this.terminationGraceMs,
      terminationConfirmTimeoutMs: this.terminationConfirmTimeoutMs,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      onProgress: this.onProgress,
      baseEnv: () => this._baseEnv(),
      ingestText: (state, chunk, callOpts, meta) => this._ingestText(state, chunk, callOpts, meta),
      ingestLine: (state, line, callOpts, meta) => this._ingestLine(state, line, callOpts, meta),
      ingestEvent: (state, event, callOpts, meta) => this._ingestEvent(state, event, callOpts, meta),
      appendAssistantMessage: (state, text, callOpts, meta) =>
        this._appendAssistantMessage(state, text, callOpts, meta),
      appendRequestDelta: (state, input, callOpts, meta) =>
        this._appendRequestDelta(state, input, callOpts, meta),
    };

    const outcome = await transport.executeTurn(request);
    if (!outcome || typeof outcome !== 'object') return outcome;

    if (outcome.state && typeof outcome.state === 'object') {
      if (!outcome.state.threadId && outcome.threadId) outcome.state.threadId = outcome.threadId;
      if (!outcome.state.turnId && outcome.turnId) outcome.state.turnId = outcome.turnId;
    }

    if (!this._isAppServerOutcome(outcome)) return outcome;

    if (outcome.acceptanceState === APP_SERVER_ACCEPTANCE_STATES.SUBMITTED_UNKNOWN) {
      return {
        ...outcome,
        accepted: outcome.accepted === true,
        fallbackEligible: false,
        noResend: true,
        blindResendForbidden: true,
        recoveryHint: outcome.recoveryHint || this._acceptedFailureHint(outcome),
      };
    }

    if (outcome.accepted === true || outcome.fallbackEligible === false) {
      if (this._isAcceptedAppServerFailure(outcome)) {
        return {
          ...outcome,
          noResend: true,
          blindResendForbidden: true,
          recoveryHint: outcome.recoveryHint || this._acceptedFailureHint(outcome),
        };
      }
      return outcome;
    }

    const fallback = this.fallbackTransport;
    const preAcceptFailure =
      (outcome.acceptanceState === undefined ||
        outcome.acceptanceState === APP_SERVER_ACCEPTANCE_STATES.PRE_SUBMIT_OR_REJECTED) &&
      outcome.accepted === false &&
      outcome.fallbackEligible === true &&
      outcome.cancelled !== true &&
      !this._isOutcomeSucceeded(outcome);
    if (
      !preAcceptFailure ||
      !fallback ||
      fallback === transport ||
      typeof fallback.executeTurn !== 'function' ||
      this.transportMode === 'app-server-strict'
    ) {
      return outcome;
    }

    const reason = String(
      (outcome.spawnError && outcome.spawnError.message) || outcome.stderr || 'pre_accept_failure',
    );
    try {
      const fallbackOutcome = await fallback.executeTurn(request);
      const normalized = fallbackOutcome && typeof fallbackOutcome === 'object' ? fallbackOutcome : {};
      return {
        ...normalized,
        transportFallback: {
          from: 'app-server',
          to: fallback.kind || 'exec',
          reason,
        },
      };
    } catch (error) {
      return {
        ...outcome,
        transportFallback: {
          from: 'app-server',
          to: fallback.kind || 'exec',
          reason,
          error: String((error && error.message) || error),
        },
      };
    }
  }





  /**
   * P2-1: record one assistant message. `messages` keeps every message in
   * arrival order (the last one is the final answer); `text` stays the legacy
   * joined transcript so existing consumers keep working.
   *
   * @param {object} state
   * @param {unknown} text
   */
  _appendAssistantMessage(state, text) {
    const value = String(text ?? '');
    if (value.trim() === '') return;
    state.text += `${state.text ? '\n' : ''}${value}`;
    if (!Array.isArray(state.messages)) state.messages = [];
    state.messages.push(value);
  }

  /**
   * @param {object} state
   * @param {string} text
   */
  _ingestText(state, text) {
    if (!text) return;
    for (const line of String(text).split(/\r?\n/)) {
      if (line.trim() !== '') this._ingestLine(state, line);
    }
  }

  /**
   * @param {object} state
   * @param {string} line
   */
  _ingestLine(state, line) {
    const trimmed = String(line || '').trim();
    if (trimmed === '') return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    this._ingestEvent(state, event);
  }

  /**
   * Append one request-granularity usage delta to `state.requestDeltas`.
   * Prefers an explicit per-request `last_token_usage`; otherwise derives a
   * non-negative diff from the cumulative `total_token_usage`.
   *
   * @param {object} state
   * @param {{ lastRaw?: unknown, totalRaw?: unknown }} [input]
   */
  _appendRequestDelta(state, { lastRaw = null, totalRaw = null } = {}) {
    if (!Array.isArray(state.requestDeltas)) state.requestDeltas = [];
    const previousUsage = normalizeUsageSafe(state.usage || {});
    const cumulative = totalRaw && typeof totalRaw === 'object' ? normalizeUsageSafe(totalRaw) : null;
    let delta = null;
    if (cumulative) {
      delta = diffUsage(cumulative, previousUsage);
      if (isZeroUsage(delta)) {
        // Duplicate or stale cumulative snapshot: never count the same tokens twice.
        const previousCumulative =
          state._lastCumulativeUsage && typeof state._lastCumulativeUsage === 'object'
            ? normalizeUsageSafe(state._lastCumulativeUsage)
            : previousUsage;
        state._lastCumulativeUsage = maxUsage(previousCumulative, cumulative);
        return null;
      }
      state._lastCumulativeUsage = maxUsage(previousUsage, cumulative);
      state._lastDeltaSignature = null;
      state.usage = addUsage(previousUsage, delta);
    } else if (lastRaw && typeof lastRaw === 'object') {
      const normalizedLast = normalizeUsageSafe(lastRaw);
      if (isZeroUsage(normalizedLast)) return null;
      const signature = JSON.stringify(normalizedLast);
      if (state._lastDeltaSignature === signature) return null;
      state._lastDeltaSignature = signature;
      delta = normalizedLast;
      state.usage = addUsage(previousUsage, delta);
    } else {
      return null;
    }
    state.requestDeltas.push({
      requestSeq: state.requestDeltas.length + 1,
      timestamp: new Date().toISOString(),
      inputTokens: delta.inputTokens,
      cachedInputTokens: delta.cachedInputTokens,
      uncachedInputTokens: delta.uncachedInputTokens,
      reasoningOutputTokens: delta.reasoningOutputTokens,
      outputTokens: delta.outputTokens,
    });
    return delta;
  }

  /**
   * Fold one Codex JSONL event into the streaming state.
   *
   * @param {object} state
   * @param {unknown} event
   */
  _ingestEvent(state, event) {
    if (!event || typeof event !== 'object') return;
    const record = /** @type {Record<string, any>} */ (event);
    state.eventCount += 1;

    const threadId = record.thread_id || record.threadId || record.session_id;
    if (!state.threadId && typeof threadId === 'string' && threadId !== '') state.threadId = threadId;
    if (record.type === 'thread.started' && typeof record.thread_id === 'string' && record.thread_id !== '') {
      state.threadId = record.thread_id;
    }
    if (typeof record.turn_id === 'string' && record.turn_id !== '') state.turnId = record.turn_id;
    if (typeof record.model === 'string' && record.model !== '') state.model = record.model;

    const item = record.item;
    if (item && item.type === 'agent_message' && typeof item.text === 'string') {
      this._appendAssistantMessage(state, item.text);
    }
    const itemType = item && typeof item.type === 'string' ? item.type : '';
    if (
      itemType === 'command_execution' ||
      itemType === 'tool_call' ||
      itemType === 'mcp_tool_call' ||
      record.type === 'tool_call'
    ) {
      state.toolCallsCount =
        (Number.isFinite(Number(state.toolCallsCount)) ? Number(state.toolCallsCount) : 0) + 1;
    }

    const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
    let capturedUsageEvent = false;
    if (payload) {
      if (typeof payload.model === 'string' && payload.model !== '') state.model = payload.model;
      if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        this._appendAssistantMessage(state, payload.message);
      }
      if (payload.type === 'token_count') {
        const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
        const totalRaw = info && info.total_token_usage && typeof info.total_token_usage === 'object'
          ? info.total_token_usage
          : null;
        const lastRaw = info && info.last_token_usage && typeof info.last_token_usage === 'object'
          ? info.last_token_usage
          : null;
        const fallbackRaw = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
        const rawUsage = totalRaw || lastRaw || fallbackRaw;
        if (rawUsage) {
          state.tokenCountEventCount += 1;
          this._appendRequestDelta(state, {
            lastRaw: lastRaw || (!totalRaw ? fallbackRaw : null),
            totalRaw,
          });
          capturedUsageEvent = true;
        }
      }
      if (payload.rate_limits && typeof payload.rate_limits === 'object') {
        state.rateLimits = payload.rate_limits;
      }
    }

    const usage = record.usage || record.info?.total_token_usage || (record.type === 'token_count' ? record.usage : null);
    if (!capturedUsageEvent && usage && typeof usage === 'object') {
      const info = record.info && typeof record.info === 'object' ? record.info : null;
      const totalRaw = info && info.total_token_usage && typeof info.total_token_usage === 'object'
        ? info.total_token_usage
        : null;
      const lastRaw = info && info.last_token_usage && typeof info.last_token_usage === 'object'
        ? info.last_token_usage
        : null;
      const recordUsage = record.usage && typeof record.usage === 'object' ? record.usage : null;
      state.tokenCountEventCount += 1;
      this._appendRequestDelta(state, {
        lastRaw: lastRaw || (!totalRaw ? recordUsage : null),
        totalRaw,
      });
    }

    const rateLimits = record.rate_limits || record.rateLimits || record.quota;
    if (rateLimits && typeof rateLimits === 'object') state.rateLimits = rateLimits;
  }

  /**
   * @param {object} last
   * @returns {string}
   */
  _failureDetail(last) {
    if (last && last.cancelled) {
      const reason = last.cancelReason || (last.state && last.state.cancelReason) || '';
      return reason ? `codex turn cancelled: ${reason}` : 'codex turn cancelled';
    }
    const stderr = String(last && last.stderr ? last.stderr : '').trim();
    let detail;
    if (stderr !== '') detail = stderr.slice(-1_000);
    else if (last && last.spawnError) detail = String(last.spawnError.message || last.spawnError);
    else if (last && last.timedOut) detail = 'codex turn timed out';
    else detail = `codex exited with code ${last && last.exitCode !== null ? last.exitCode : 'unknown'}`;
    const hint = last && typeof last.recoveryHint === 'string' ? last.recoveryHint.trim() : '';
    return hint !== '' ? `${detail} | ${hint}` : detail;
  }

  // -------------------------------------------------------------------------
  // Ledger + handoff commit
  // -------------------------------------------------------------------------

  /**
   * @param {object} opts
   * @param {object} result
   */
  _recordLedger(opts, result) {
    const ledger = this.ledger;
    const deltaLedgerHasSink = Boolean(
      this.deltaLedger && typeof this.deltaLedger.recordRequestDelta === 'function',
    );
    const ledgerHasDeltaSink = Boolean(ledger && typeof ledger.recordRequestDelta === 'function');
    if (!ledger && !deltaLedgerHasSink && !ledgerHasDeltaSink) return;

    const usage = result.usage || normalizeUsageSafe({});
    const attemptEntries =
      Array.isArray(result.attemptsUsage) && result.attemptsUsage.length > 1
        ? result.attemptsUsage.filter((entry) => entry && typeof entry === 'object')
        : null;
    if (ledger) {
      const timestamp = new Date().toISOString();
      const tokenFields = (value) => ({
        inputTokens: value.inputTokens,
        cachedInputTokens: value.cachedInputTokens,
        uncachedInputTokens: value.uncachedInputTokens,
        reasoningOutputTokens: value.reasoningOutputTokens,
        outputTokens: value.outputTokens,
      });
      const baseEvent = {
        eventType: 'usage',
        provider: 'codex',
        timestamp,
        threadId: result.threadId || null,
        turnId: result.turnId || null,
        taskId: opts.taskId || null,
        workspaceRoot: opts.cwd || null,
        mode: opts.mode || 'codex_run',
        phase: result.phase || null,
        model: result.model || null,
        requestedModel: result.requestedModel || null,
        elapsedMs: Math.max(0, Math.trunc(Number(result.elapsedMs) || 0)),
        rateLimits: result.rateLimits || null,
      };
      const events = attemptEntries
        ? attemptEntries.map((entry) => ({
            ...baseEvent,
            attempt: entry.attempt,
            tokenCountEventCount: Number.isInteger(entry.tokenCountEventCount)
              ? entry.tokenCountEventCount
              : null,
            ...tokenFields(normalizeUsageSafe(entry.usage || {})),
          }))
        : [
            {
              ...baseEvent,
              tokenCountEventCount: Number.isInteger(result.tokenCountEventCount)
                ? result.tokenCountEventCount
                : null,
              ...tokenFields(usage),
            },
          ];

      for (const event of events) {
        try {
          if (typeof ledger.record === 'function') {
            const pending = ledger.record(event);
            if (pending && typeof pending.then === 'function') pending.catch(() => {});
          }
        } catch {
          /* ledger failures must never break a turn */
        }
      }

      if (baseEvent.rateLimits && typeof ledger.recordQuota === 'function') {
        try {
          const pending = ledger.recordQuota({
            ...baseEvent.rateLimits,
            provider: 'codex',
            timestamp: baseEvent.timestamp,
          });
          if (pending && typeof pending.then === 'function') pending.catch(() => {});
        } catch {
          /* quota observation failures are non-fatal */
        }
      }
    }

    if (!deltaLedgerHasSink && !ledgerHasDeltaSink) return;

    const timestamp = new Date().toISOString();
    let deltas = Array.isArray(result.requestDeltas)
      ? result.requestDeltas.filter((item) => item && typeof item === 'object')
      : [];
    if (
      deltas.length === 0 &&
      (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0) > 0
    ) {
      deltas = [
        {
          requestSeq: 1,
          timestamp,
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          uncachedInputTokens: usage.uncachedInputTokens,
          reasoningOutputTokens: usage.reasoningOutputTokens,
          outputTokens: usage.outputTokens,
        },
      ];
    }
    if (deltas.length === 0) return;

    const sinks = [];
    if (deltaLedgerHasSink) sinks.push(this.deltaLedger);
    if (ledgerHasDeltaSink && !sinks.includes(ledger)) sinks.push(ledger);
    for (const sink of sinks) {
      for (const delta of deltas) {
        try {
          const pending = sink.recordRequestDelta({
            provider: 'codex',
            timestamp: delta.timestamp || timestamp,
            threadId: result.threadId || null,
            turnId: result.turnId || null,
            taskId: opts.taskId || null,
            workspaceRoot: opts.cwd || null,
            mode: opts.mode || 'codex_run',
            phase: result.phase || null,
            model: result.model || null,
            reasoningEffort: result.reasoningEffort || null,
            requestSeq: delta.requestSeq,
            inputTokens: delta.inputTokens,
            cachedInputTokens: delta.cachedInputTokens,
            uncachedInputTokens: delta.uncachedInputTokens,
            reasoningOutputTokens: delta.reasoningOutputTokens,
            outputTokens: delta.outputTokens,
          });
          if (pending && typeof pending.then === 'function') pending.catch(() => {});
        } catch {
          /* request-delta telemetry failures are non-fatal */
        }
      }
    }
  }

  /**
   * @param {object} opts
   * @param {object} result
   * @returns {object|null}
   */
  _updateHandoff(opts, result) {
    const pool = this.handoffPool;
    if (!pool || typeof pool.putCas !== 'function') return null;
    const sessionKey = String(result.sessionKey || opts.sessionKey || '').trim();
    if (sessionKey === '') return null;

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
          provider: 'codex',
          workspaceRoot: opts.cwd || '.',
          summary: String(result.text || ''),
          openItems: Array.isArray(opts.openItems) ? opts.openItems : [],
          touchedFiles: Array.isArray(opts.touchedFiles) ? opts.touchedFiles : [],
          ...(result.threadId ? { threadOrConvId: result.threadId } : {}),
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
}
