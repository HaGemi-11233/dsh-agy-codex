/**
 * AGY local ConversationService Connect-RPC client (loopback only).
 *
 * Zero external dependencies: only node:http, node:https and node:url are
 * imported. The CSRF token is kept in a private closure and is only ever sent
 * as the loopback `x-codeium-csrf-token` request header. Every value returned
 * to a caller (raw RPC payloads, protocol status objects, errors) is scanned
 * and any occurrence of the token is replaced with `[REDACTED_CSRF]`.
 *
 * The zero-billing handoff path deliberately never sends a first-turn message
 * field. `CreateConversation` is hard-restricted to the
 * `{ projectId, environmentId, title, tags }` whitelist at both the public
 * builder and the lowest RPC layer.
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

const LS_ADDRESS_ENV = 'ANTIGRAVITY_LS_ADDRESS';
const LS_CSRF_ENV = 'ANTIGRAVITY_CSRF_TOKEN';
const CSRF_HEADER = 'x-codeium-csrf-token';
const SERVICE_PATH = '/product.v1.ConversationService/';
const REDACTED_CSRF = '[REDACTED_CSRF]';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const CLOCK_SKEW_MS = 5_000;
const DEFAULT_RECONCILE_WINDOW_MS = 60_000;

const ALLOWED_METHODS = new Set([
  'GetConversation',
  'CreateConversation',
  'ListConversations',
  'UpdateConversation',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const CREATE_FIELD_WHITELIST = new Set([
  'projectId',
  'environmentId',
  'title',
  'tags',
]);

const IDLE_RUN_STATES = new Set([
  'RUN_STATE_IDLE',
  'IDLE',
  'CONVERSATION_RUN_STATE_IDLE',
]);

const HARD_BILLING_FIELDS = ['prompt', 'initialPrompt', 'messages', 'draft', 'brief'];

const FORBIDDEN_CREATE_FIELD_NORMALIZED = new Set([
  'prompt',
  'prompts',
  'initialprompt',
  'messages',
  'message',
  'draft',
  'brief',
  'firstmessage',
  'initialmessage',
  'userprompt',
  'systemprompt',
  'input',
  'inputs',
  'content',
  'contents',
  'text',
  'parts',
  'turns',
  'history',
  'attachments',
  'attachment',
  'body',
  'payload',
  'query',
  'question',
  'instruction',
  'instructions',
  'conversation',
]);

const UNCERTAIN_NETWORK_CODES = new Set([
  'RPC_TIMEOUT',
  'RPC_ABORTED',
  'RPC_NETWORK_ERROR',
  'RPC_RESPONSE_ERROR',
  'RPC_RESPONSE_ABORTED',
  'RPC_INVALID_JSON',
  'RPC_RESPONSE_TOO_LARGE',
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

/* -------------------------------------------------------------------------- *
 * tiny helpers
 * -------------------------------------------------------------------------- */

function readNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return null;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string') {
      if (value.trim().length > 0) return value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeTimeoutMs(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return fallback;
}

function normalizeFieldName(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isForbiddenCreateField(key) {
  const normalized = normalizeFieldName(key);
  return (
    FORBIDDEN_CREATE_FIELD_NORMALIZED.has(normalized) ||
    normalized.includes('prompt') ||
    normalized.includes('message')
  );
}

function createCodedError(code, message, extra = {}) {
  const error = new Error(message);
  error.name = 'ConversationServiceError';
  error.code = code;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

function createBillingGuardError() {
  const error = new Error(
    'Refusing to create a conversation with a first-turn message field (zero-billing handoff only)',
  );
  error.name = 'BillingGuardError';
  error.code = 'BILLING_GUARD_VIOLATION';
  return error;
}

/* -------------------------------------------------------------------------- *
 * CSRF token redaction (closure-private for a client)
 * -------------------------------------------------------------------------- */

function addSecret(secrets, value) {
  if (typeof value !== 'string' || value.length === 0) return;
  secrets.add(value);
  const trimmed = value.trim();
  if (trimmed.length > 0) secrets.add(trimmed);
}

function collectSecrets(source) {
  const secrets = new Set();
  if (typeof source === 'string') {
    addSecret(secrets, source);
  } else if (isPlainObject(source)) {
    addSecret(secrets, source.csrfToken);
    addSecret(secrets, source.token);
    addSecret(secrets, source.ANTIGRAVITY_CSRF_TOKEN);
    if (isPlainObject(source.env)) addSecret(secrets, source.env[LS_CSRF_ENV]);
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

function redactString(value, secrets) {
  let text;
  if (typeof value === 'string') text = value;
  else if (value === undefined || value === null) text = '';
  else text = String(value);
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join(REDACTED_CSRF);
  }
  return text;
}

/**
 * Replace every occurrence of the CSRF token with `[REDACTED_CSRF]`.
 *
 * The token may be supplied as the second argument (string, `{ csrfToken }`,
 * `{ env }`, or a full client options object). When omitted, the current
 * `ANTIGRAVITY_CSRF_TOKEN` environment value is used.
 */
export function redactCsrf(value, tokenOrOptions) {
  let secrets = collectSecrets(tokenOrOptions);
  if (tokenOrOptions === undefined && typeof process !== 'undefined' && process.env) {
    const envToken = process.env[LS_CSRF_ENV];
    if (typeof envToken === 'string' && envToken.length > 0) {
      const merged = new Set(secrets);
      addSecret(merged, envToken);
      secrets = [...merged].sort((left, right) => right.length - left.length);
    }
  }
  return redactString(value, secrets);
}

function sanitizeValue(value, secrets, seen) {
  if (typeof value === 'string') return redactString(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  const seenNodes = seen || new Map();
  if (seenNodes.has(value)) return '[Circular]';
  seenNodes.set(value, true);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, secrets, seenNodes));
    }
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[redactString(key, secrets)] = sanitizeValue(item, secrets, seenNodes);
    }
    return output;
  } finally {
    seenNodes.delete(value);
  }
}

function sanitizeError(error, methodName, secrets) {
  const source = error && typeof error === 'object' ? error : {};
  const rawCode = typeof source.code === 'string' && source.code.length > 0
    ? source.code
    : 'CONVERSATION_SERVICE_ERROR';
  const code = redactString(rawCode, secrets);
  const rawMessage = typeof source.message === 'string' && source.message.length > 0
    ? source.message
    : 'ConversationService request failed';
  const message = redactString(rawMessage, secrets);
  const method = typeof source.method === 'string'
    ? redactString(source.method, secrets)
    : (typeof methodName === 'string' ? methodName : undefined);
  const extra = {
    method,
    dispatched: typeof source.dispatched === 'boolean' ? source.dispatched : undefined,
    uncertain: typeof source.uncertain === 'boolean' ? source.uncertain : undefined,
    httpStatus: typeof source.httpStatus === 'number' ? source.httpStatus : undefined,
    networkCode: typeof source.networkCode === 'string'
      ? redactString(source.networkCode, secrets)
      : undefined,
    reasonCode: typeof source.reasonCode === 'string'
      ? redactString(source.reasonCode, secrets)
      : undefined,
  };
  const safe = createCodedError(code, message, extra);
  if (code === 'BILLING_GUARD_VIOLATION') safe.name = 'BillingGuardError';
  if (source.cause !== undefined) {
    const causeText = source.cause instanceof Error
      ? source.cause.message
      : String(source.cause);
    safe.cause = new Error(redactString(causeText, secrets));
    safe.cause.name = 'ConversationServiceErrorCause';
  }
  return safe;
}

/* -------------------------------------------------------------------------- *
 * address parsing (strict loopback allowlist, SSRF guard)
 * -------------------------------------------------------------------------- */

function parseLsAddress(rawAddress) {
  if (typeof rawAddress !== 'string' || rawAddress.trim() === '') {
    return { ok: false, reasonCode: 'MISSING_LS_ADDRESS' };
  }
  let text = rawAddress.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    text = `http://${text}`;
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reasonCode: 'INVALID_LS_ADDRESS' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reasonCode: 'UNSUPPORTED_LS_PROTOCOL' };
  }
  if (url.username || url.password) {
    return { ok: false, reasonCode: 'INVALID_LS_ADDRESS' };
  }
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    return { ok: false, reasonCode: 'NON_LOOPBACK_ADDRESS' };
  }
  if (!url.port) {
    return { ok: false, reasonCode: 'MISSING_LS_PORT' };
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    return { ok: false, reasonCode: 'INVALID_LS_ADDRESS' };
  }
  return {
    ok: true,
    protocol: url.protocol,
    hostname,
    port: url.port,
    origin: `${url.protocol}//${url.host}`,
  };
}

async function computeEndpointFingerprint(origin) {
  const seed = `${origin}|${SERVICE_PATH}`;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function' && typeof TextEncoder === 'function') {
    const bytes = new TextEncoder().encode(seed);
    const digest = await subtle.digest('SHA-256', bytes);
    return Buffer.from(digest).toString('hex').slice(0, 16);
  }
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(16, '0').slice(0, 16);
}

/* -------------------------------------------------------------------------- *
 * billing guard + request whitelist
 * -------------------------------------------------------------------------- */

function assertNoBillingFieldsRecursive(value, seen, depth) {
  if (depth > 12 || value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        assertNoBillingFieldsRecursive(item, seen, depth + 1);
      }
      return;
    }
    for (const key of Object.keys(value)) {
      if (isForbiddenCreateField(key)) throw createBillingGuardError();
      assertNoBillingFieldsRecursive(value[key], seen, depth + 1);
    }
  } finally {
    seen.delete(value);
  }
}

function assertNoBillingFields(value) {
  if (!value || typeof value !== 'object') return;
  for (const field of HARD_BILLING_FIELDS) {
    if (Object.hasOwn(value, field)) throw createBillingGuardError();
  }
  assertNoBillingFieldsRecursive(value, new Set(), 0);
}

/**
 * Build the only legal `CreateConversation` payload for a zero-billing empty
 * handoff session. Any first-turn message field (even present with an
 * `undefined`, empty-string, or empty-array value) throws an Error with
 * `code === 'BILLING_GUARD_VIOLATION'` before any network call can happen.
 */
export function buildSafeCreateConversationRequest(rawInput) {
  return checkedCreateRequest(rawInput, false);
}

// Only the inherited-project path can mark an exact object after reading
// the source from AGY. Direct RPC calls still require both identifiers.
const inheritedProjects = new WeakSet();
function checkedCreateRequest(rawInput, projectOnly) {
  if (!isPlainObject(rawInput)) {
    throw createCodedError('INVALID_CREATE_REQUEST', 'CreateConversation input must be an object');
  }
  assertNoBillingFields(rawInput);

  const request = {};
  if (rawInput.projectId !== undefined) {
    if (typeof rawInput.projectId !== 'string' || rawInput.projectId.trim() === '') {
      throw createCodedError('INVALID_CREATE_REQUEST', 'projectId must be a non-empty string');
    }
    request.projectId = rawInput.projectId;
  }
  if (rawInput.environmentId !== undefined) {
    if (typeof rawInput.environmentId !== 'string' || rawInput.environmentId.trim() === '') {
      throw createCodedError('INVALID_CREATE_REQUEST', 'environmentId must be a non-empty string');
    }
    request.environmentId = rawInput.environmentId;
  }
  if (request.projectId === undefined || (!projectOnly && request.environmentId === undefined)) {
    throw createCodedError(
      'INVALID_CREATE_REQUEST',
      'projectId and environmentId are required for a project-inherited handoff',
    );
  }
  if (rawInput.title !== undefined) {
    if (typeof rawInput.title !== 'string') {
      throw createCodedError('INVALID_CREATE_REQUEST', 'title must be a string');
    }
    request.title = rawInput.title;
  }
  if (rawInput.tags !== undefined) {
    if (!Array.isArray(rawInput.tags) || rawInput.tags.some((tag) => typeof tag !== 'string')) {
      throw createCodedError('INVALID_CREATE_REQUEST', 'tags must be an array of strings');
    }
    request.tags = [...rawInput.tags];
  }

  // Hard assertion demanded by the contract: no first-turn message key may
  // ever appear on the constructed request, regardless of its value.
  if (Object.hasOwn(rawInput, 'prompt') || Object.hasOwn(request, 'prompt')) {
    throw createBillingGuardError();
  }
  assertNoBillingFields(request);
  for (const key of Object.keys(request)) {
    if (!CREATE_FIELD_WHITELIST.has(key)) throw createBillingGuardError();
  }
  return Object.freeze(request);
}

/* -------------------------------------------------------------------------- *
 * payload extraction
 * -------------------------------------------------------------------------- */

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return toEpochMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (isPlainObject(value)) {
    const seconds = Number(value.seconds ?? value.secondsSinceEpoch);
    if (Number.isFinite(seconds)) {
      const nanos = Number(value.nanos ?? value.nanoseconds ?? 0);
      return seconds * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1_000_000);
    }
  }
  return null;
}

function stripResourceName(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  const slash = trimmed.lastIndexOf('/');
  if (slash === -1) return trimmed;
  const tail = trimmed.slice(slash + 1);
  return tail.length > 0 ? tail : null;
}

function normalizeRunState(value) {
  if (typeof value !== 'string') return null;
  return value.trim().toUpperCase();
}

function isIdleRunState(value) {
  const normalized = normalizeRunState(value);
  return normalized !== null && IDLE_RUN_STATES.has(normalized);
}

function extractConversationView(payload) {
  const root = isPlainObject(payload) ? payload : {};
  const conversation = isPlainObject(root.conversation) ? root.conversation : root;

  const metadataCandidates = [];
  const pushMetadata = (value) => {
    if (isPlainObject(value)) metadataCandidates.push(value);
  };
  pushMetadata(conversation.metadata);
  pushMetadata(root.metadata);
  pushMetadata(conversation.meta);
  pushMetadata(root.meta);

  const pickMetadata = (...keys) => {
    for (const metadata of metadataCandidates) {
      for (const key of keys) {
        const value = metadata[key];
        if (value !== undefined && value !== null) return value;
      }
    }
    return undefined;
  };

  const nestedProjects = [];
  const nestedEnvironments = [];
  for (const metadata of metadataCandidates) {
    nestedProjects.push(
      metadata.projectId,
      metadata.project_id,
      metadata.project && metadata.project.id,
      metadata.project && metadata.project.projectId,
      metadata.project && metadata.project.project_id,
      metadata.workspace && metadata.workspace.projectId,
      metadata.workspace && metadata.workspace.project_id,
    );
    nestedEnvironments.push(
      metadata.environmentId,
      metadata.environment_id,
      metadata.environment && metadata.environment.id,
      metadata.environment && metadata.environment.environmentId,
      metadata.workspace && metadata.workspace.environmentId,
      metadata.workspace && metadata.workspace.environment_id,
    );
  }

  const projectId = firstNonEmptyString(
    pickMetadata('projectId', 'project_id'),
    conversation.projectId,
    conversation.project_id,
    root.projectId,
    root.project_id,
    ...nestedProjects,
  );
  const environmentId = firstNonEmptyString(
    pickMetadata('environmentId', 'environment_id'),
    conversation.environmentId,
    conversation.environment_id,
    root.environmentId,
    root.environment_id,
    ...nestedEnvironments,
  );
  const title = firstString(
    conversation.title,
    root.title,
    pickMetadata('title'),
  );
  const runState = firstString(
    conversation.state && conversation.state.runState,
    conversation.runState,
    root.state && root.state.runState,
    root.runState,
    pickMetadata('runState', 'run_state'),
  );
  const createdAtRaw = firstDefined(
    conversation.createdAt,
    conversation.created_at,
    conversation.createTime,
    conversation.create_time,
    root.createdAt,
    root.created_at,
    root.createTime,
    root.create_time,
    pickMetadata('createdAt', 'created_at', 'createTime', 'create_time', 'timestamp'),
  );
  const createdAtMs = toEpochMs(createdAtRaw);

  const annotations = {};
  let hasAnnotations = false;
  const annotationSources = [
    pickMetadata('annotations'),
    root.annotations,
    conversation.annotations,
  ];
  for (const source of annotationSources) {
    if (isPlainObject(source)) {
      Object.assign(annotations, source);
      hasAnnotations = true;
    }
  }

  const conversationId = firstNonEmptyString(
    conversation.conversationId,
    conversation.conversation_id,
    conversation.id,
    root.conversationId,
    root.conversation_id,
    root.id,
    stripResourceName(conversation.name),
    stripResourceName(root.name),
  );

  return {
    conversationId,
    projectId,
    environmentId,
    title,
    runState,
    createdAtMs,
    annotations: hasAnnotations ? annotations : null,
  };
}

function extractConversationId(payload) {
  return extractConversationView(payload).conversationId;
}

function extractConversationList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!isPlainObject(payload)) return [];
  const candidates = [
    payload.conversations,
    payload.conversationList,
    payload.conversation_list,
    payload.items,
    payload.results,
    payload.data,
    payload.list,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (isPlainObject(candidate)) {
      const nested = [
        candidate.conversations,
        candidate.conversationList,
        candidate.conversation_list,
        candidate.items,
        candidate.results,
      ];
      for (const value of nested) {
        if (Array.isArray(value)) return value;
      }
    }
  }
  return [];
}

function isCreateUncertainError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === 'BILLING_GUARD_VIOLATION') return false;
  if (error.uncertain === true) return true;
  if (typeof error.code === 'string' && UNCERTAIN_NETWORK_CODES.has(error.code)) return true;
  if (typeof error.networkCode === 'string' && UNCERTAIN_NETWORK_CODES.has(error.networkCode)) {
    return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- *
 * RPC transport
 * -------------------------------------------------------------------------- */

function buildHttpErrorText(methodName, statusCode, text, secrets) {
  let detail = '';
  if (typeof text === 'string' && text.length > 0) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    let rawDetail = text;
    if (isPlainObject(parsed)) {
      const candidate = parsed.message ?? parsed.error ?? parsed.detail ?? parsed.code;
      if (typeof candidate === 'string') rawDetail = candidate;
    }
    detail = redactString(rawDetail, secrets).replace(/\s+/g, ' ').trim().slice(0, 400);
  }
  return `${methodName} failed with HTTP ${statusCode}${detail ? `: ${detail}` : ''}`;
}

/* -------------------------------------------------------------------------- *
 * client factory
 * -------------------------------------------------------------------------- */

/**
 * Create a ConversationService client bound to a loopback AGY LS endpoint.
 *
 * @param {object} [options]
 * @param {object} [options.env] environment source (defaults to process.env)
 * @param {string} [options.lsAddress] explicit override for ANTIGRAVITY_LS_ADDRESS
 * @param {string} [options.csrfToken] explicit override for ANTIGRAVITY_CSRF_TOKEN
 * @param {number} [options.timeoutMs] default per-RPC timeout
 * @param {number} [options.probeTimeoutMs] timeout for probeAvailability()
 * @param {Function} [options.probe] injected probe callback
 */
export function createConversationServiceClient(options = {}) {
  const clientOptions = isPlainObject(options) ? options : {};
  const env = clientOptions.env ?? process.env ?? {};
  const rawAddress = clientOptions.lsAddress !== undefined
    ? clientOptions.lsAddress
    : env[LS_ADDRESS_ENV];
  const rawTokenValue = clientOptions.csrfToken !== undefined
    ? clientOptions.csrfToken
    : env[LS_CSRF_ENV];
  const rawToken = rawTokenValue === undefined || rawTokenValue === null
    ? ''
    : String(rawTokenValue);
  const csrfToken = rawToken.trim();
  const secrets = collectSecrets({ csrfToken: rawToken });
  const safe = (value) => sanitizeValue(value, secrets);
  const defaultTimeoutMs = normalizeTimeoutMs(clientOptions.timeoutMs, DEFAULT_TIMEOUT_MS);
  const probeTimeoutMs = normalizeTimeoutMs(
    clientOptions.probeTimeoutMs,
    Math.min(defaultTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS),
  );

  let parsedAddress = null;
  let configIssue = null;
  if (rawAddress === undefined || rawAddress === null || String(rawAddress).trim() === '') {
    configIssue = { reasonCode: 'MISSING_LS_ADDRESS' };
  } else {
    const parsed = parseLsAddress(String(rawAddress));
    if (!parsed.ok) configIssue = { reasonCode: parsed.reasonCode };
    else parsedAddress = parsed;
  }
  if (!configIssue) {
    if (csrfToken.length === 0) {
      configIssue = { reasonCode: 'MISSING_CSRF_TOKEN' };
    } else if (/[\u0000-\u001f\u007f]/.test(csrfToken)) {
      configIssue = { reasonCode: 'INVALID_CSRF_TOKEN' };
    }
  }

  const injectedProbe = [
    clientOptions.probe,
    clientOptions.probeAvailability,
    clientOptions.probeFn,
    clientOptions.availabilityProbe,
  ].find((candidate) => typeof candidate === 'function');

  function normalizeCallOptions(callOptions) {
    if (typeof callOptions === 'number') return { timeoutMs: callOptions };
    if (isPlainObject(callOptions)) return callOptions;
    return {};
  }

  function performRpc(methodName, jsonBody, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let dispatched = false;
      let timer = null;
      let request = null;
      let onAbort = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
        }
        onAbort = null;
      };

      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (error, destroyRequest = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(sanitizeError(error, methodName, secrets));
        if (destroyRequest && request) {
          try {
            request.destroy();
          } catch {
            /* ignore */
          }
        }
      };

      const makeNetworkError = (message, code, networkCode, uncertain = true) => createCodedError(
        code,
        message,
        {
          method: methodName,
          dispatched: true,
          uncertain,
          networkCode,
        },
      );

      if (signal && signal.aborted) {
        finishReject(createCodedError(
          'RPC_ABORTED',
          `${methodName} aborted before dispatch`,
          { method: methodName, dispatched: false, uncertain: false, networkCode: 'ABORT_ERR' },
        ));
        return;
      }

      const hostname = parsedAddress.hostname.startsWith('[') && parsedAddress.hostname.endsWith(']')
        ? parsedAddress.hostname.slice(1, -1)
        : parsedAddress.hostname;
      const transport = parsedAddress.protocol === 'https:' ? https : http;
      const headers = {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(jsonBody, 'utf8'),
        'connect-protocol-version': '1',
        accept: 'application/json',
        connection: 'close',
        [CSRF_HEADER]: csrfToken,
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finishReject(createCodedError(
            'RPC_TIMEOUT',
            `${methodName} timed out after ${timeoutMs}ms`,
            { method: methodName, dispatched, uncertain: dispatched, timeoutMs },
          ), true);
        }, timeoutMs);
      }

      const onResponse = (response) => {
        if (settled) {
          try {
            response.resume();
          } catch {
            /* ignore */
          }
          return;
        }
        const chunks = [];
        let receivedBytes = 0;

        response.on('data', (chunk) => {
          if (settled) return;
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_RESPONSE_BYTES) {
            finishReject(createCodedError(
              'RPC_RESPONSE_TOO_LARGE',
              `${methodName} response exceeded ${MAX_RESPONSE_BYTES} bytes`,
              { method: methodName, dispatched: true, uncertain: methodName === 'CreateConversation' },
            ), true);
            return;
          }
          chunks.push(chunk);
        });

        response.on('end', () => {
          if (settled) return;
          const statusCode = Number(response.statusCode) || 0;
          const text = Buffer.concat(chunks).toString('utf8');
          if (statusCode < 200 || statusCode >= 300) {
            finishReject(createCodedError(
              'RPC_HTTP_ERROR',
              buildHttpErrorText(methodName, statusCode, text, secrets),
              {
                method: methodName,
                httpStatus: statusCode,
                dispatched: true,
                uncertain: false,
              },
            ));
            return;
          }
          if (text.trim() === '') {
            finishResolve({});
            return;
          }
          let parsedJson;
          try {
            parsedJson = JSON.parse(text);
          } catch {
            finishReject(createCodedError(
              'RPC_INVALID_JSON',
              `${methodName} returned invalid JSON (HTTP ${statusCode})`,
              {
                method: methodName,
                httpStatus: statusCode,
                dispatched: true,
                uncertain: methodName === 'CreateConversation',
              },
            ));
            return;
          }
          finishResolve(sanitizeValue(parsedJson, secrets));
        });

        response.on('error', (error) => {
          const networkCode = typeof error?.code === 'string'
            ? redactString(error.code, secrets)
            : undefined;
          finishReject(makeNetworkError(
            `${methodName} response stream failed${networkCode ? ` (${networkCode})` : ''}`,
            'RPC_RESPONSE_ERROR',
            networkCode,
          ));
        });

        response.on('aborted', () => {
          finishReject(makeNetworkError(
            `${methodName} response was aborted`,
            'RPC_RESPONSE_ABORTED',
            'ECONNRESET',
          ), true);
        });
      };

      try {
        request = transport.request({
          protocol: parsedAddress.protocol,
          hostname,
          port: parsedAddress.port,
          path: `${SERVICE_PATH}${methodName}`,
          method: 'POST',
          headers,
          agent: false,
        }, onResponse);
      } catch (error) {
        finishReject(createCodedError(
          'RPC_REQUEST_FAILED',
          `${methodName} request could not be created`,
          { method: methodName, dispatched: false, uncertain: false, cause: error },
        ));
        return;
      }

      request.on('error', (error) => {
        if (settled) return;
        const networkCode = typeof error?.code === 'string'
          ? redactString(error.code, secrets)
          : undefined;
        let code = 'RPC_NETWORK_ERROR';
        let message = `${methodName} network failure${networkCode ? ` (${networkCode})` : ''}`;
        if (networkCode === 'ABORT_ERR') {
          code = 'RPC_ABORTED';
          message = `${methodName} was aborted`;
        } else if (networkCode === 'ETIMEDOUT' || networkCode === 'ESOCKETTIMEDOUT') {
          code = 'RPC_TIMEOUT';
          message = `${methodName} timed out`;
        }
        finishReject(makeNetworkError(message, code, networkCode));
      });

      if (signal) {
        onAbort = () => {
          finishReject(createCodedError(
            'RPC_ABORTED',
            `${methodName} was aborted`,
            { method: methodName, dispatched, uncertain: dispatched, networkCode: 'ABORT_ERR' },
          ), true);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          onAbort = null;
        }
      }

      dispatched = true;
      try {
        request.end(jsonBody);
      } catch {
        finishReject(createCodedError(
          'RPC_NETWORK_ERROR',
          `${methodName} request failed to send`,
          { method: methodName, dispatched: true, uncertain: true },
        ));
      }
    });
  }

  async function rpc(method, body = {}, rpcOptions = {}) {
    const methodName = typeof method === 'string' ? method : String(method ?? '');
    if (!ALLOWED_METHODS.has(methodName)) {
      throw createCodedError(
        'INVALID_RPC_METHOD',
        `Unsupported ConversationService method: ${redactString(methodName, secrets)}`,
        { method: redactString(methodName, secrets) },
      );
    }

    let payload = body === undefined || body === null ? {} : body;
    if (methodName === 'CreateConversation') {
      try {
        payload = checkedCreateRequest(payload, inheritedProjects.has(payload));
      } catch (error) {
        throw sanitizeError(error, methodName, secrets);
      }
    }

    if (configIssue) {
      throw createCodedError(
        'CONVERSATION_SERVICE_UNAVAILABLE',
        `AGY ConversationService unavailable: ${configIssue.reasonCode}`,
        {
          reasonCode: configIssue.reasonCode,
          method: methodName,
          dispatched: false,
          uncertain: false,
        },
      );
    }

    const callOptions = normalizeCallOptions(rpcOptions);
    const signal = callOptions.signal;
    if (
      signal !== undefined &&
      signal !== null &&
      (
        typeof signal !== 'object' ||
        typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function' ||
        typeof signal.aborted !== 'boolean'
      )
    ) {
      throw createCodedError(
        'INVALID_ABORT_SIGNAL',
        `${methodName} received an invalid AbortSignal`,
        { method: methodName, dispatched: false, uncertain: false },
      );
    }
    if (signal && signal.aborted) {
      throw createCodedError(
        'RPC_ABORTED',
        `${methodName} aborted before dispatch`,
        { method: methodName, dispatched: false, uncertain: false, networkCode: 'ABORT_ERR' },
      );
    }

    let jsonBody;
    try {
      jsonBody = JSON.stringify(payload);
    } catch (error) {
      throw sanitizeError(createCodedError(
        'INVALID_REQUEST_BODY',
        `Failed to encode ${methodName} request`,
        { method: methodName, dispatched: false, uncertain: false, cause: error },
      ), methodName, secrets);
    }
    const timeoutMs = normalizeTimeoutMs(callOptions.timeoutMs, defaultTimeoutMs);
    return performRpc(methodName, jsonBody, timeoutMs, signal);
  }

  async function getConversation(input, callOptions = {}) {
    const source = typeof input === 'string' ? { conversationId: input } : (isPlainObject(input) ? input : {});
    const conversationId = readNonEmptyString(source.conversationId ?? source.id);
    if (!conversationId) {
      throw createCodedError('INVALID_CONVERSATION_ID', 'conversationId is required', {
        method: 'GetConversation',
        dispatched: false,
        uncertain: false,
      });
    }
    return rpc('GetConversation', { conversationId }, {
      ...normalizeCallOptions(callOptions),
      timeoutMs: callOptions?.timeoutMs ?? source.timeoutMs,
      signal: callOptions?.signal ?? source.signal,
    });
  }

  async function createConversation(input, callOptions = {}) {
    return rpc('CreateConversation', input, {
      ...normalizeCallOptions(callOptions),
      timeoutMs: callOptions?.timeoutMs ?? input?.timeoutMs,
      signal: callOptions?.signal ?? input?.signal,
    });
  }

  async function listConversations(input = {}, callOptions = {}) {
    const source = isPlainObject(input) ? input : {};
    const body = {};
    for (const [key, value] of Object.entries(source)) {
      if (key === 'timeoutMs' || key === 'signal' || key === 'body') continue;
      body[key] = value;
    }
    if (isPlainObject(source.body)) Object.assign(body, source.body);
    return rpc('ListConversations', body, {
      ...normalizeCallOptions(callOptions),
      timeoutMs: callOptions?.timeoutMs ?? source.timeoutMs,
      signal: callOptions?.signal ?? source.signal,
    });
  }

  async function updateConversation(input, callOptions = {}) {
    const source = typeof input === 'string' ? { conversationId: input } : (isPlainObject(input) ? input : {});
    const body = {};
    for (const [key, value] of Object.entries(source)) {
      if (key === 'timeoutMs' || key === 'signal' || key === 'body') continue;
      body[key] = value;
    }
    if (isPlainObject(source.body)) Object.assign(body, source.body);
    return rpc('UpdateConversation', body, {
      ...normalizeCallOptions(callOptions),
      timeoutMs: callOptions?.timeoutMs ?? source.timeoutMs,
      signal: callOptions?.signal ?? source.signal,
    });
  }

  async function probeAvailability() {
    if (configIssue) {
      return safe({
        available: false,
        capabilityState: 'unsupported',
        reasonCode: configIssue.reasonCode,
      });
    }

    let probeOk = true;
    let reasonCode = 'PROBE_FAILED';
    try {
      if (injectedProbe) {
        const result = await injectedProbe({
          origin: parsedAddress.origin,
          endpoint: parsedAddress.origin,
          timeoutMs: probeTimeoutMs,
          rpc: (method, body, rpcOptions) => rpc(method, body, {
            timeoutMs: probeTimeoutMs,
            ...(isPlainObject(rpcOptions) ? rpcOptions : {}),
          }),
        });
        if (result === false) {
          probeOk = false;
        } else if (isPlainObject(result)) {
          if (result.available === false || result.ok === false) {
            probeOk = false;
            if (typeof result.reasonCode === 'string' && /^[A-Za-z0-9_.-]{1,96}$/.test(result.reasonCode)) {
              reasonCode = result.reasonCode;
            }
          }
        }
      } else {
        await rpc('ListConversations', {}, { timeoutMs: probeTimeoutMs });
      }
    } catch {
      probeOk = false;
    }

    if (!probeOk) {
      return safe({
        available: false,
        capabilityState: 'unverified',
        reasonCode: redactString(reasonCode, secrets),
      });
    }
    const endpointFingerprint = await computeEndpointFingerprint(parsedAddress.origin);
    return safe({
      available: true,
      capabilityState: 'verified',
      endpointFingerprint,
    });
  }

  async function createEmptyHandoffConversation(input = {}) {
    const rawInput = isPlainObject(input) ? input : {};
    try {
      assertNoBillingFields(rawInput);
    } catch (error) {
      throw sanitizeError(error, 'CreateConversation', secrets);
    }

    const sourceConversationId = readNonEmptyString(rawInput.sourceConversationId);
    if (!sourceConversationId) {
      return safe({
        ok: false,
        status: 'invalid_input',
        errorCode: 'MISSING_SOURCE_CONVERSATION_ID',
      });
    }
    const expectedProjectId = readNonEmptyString(rawInput.expectedProjectId);
    const timeoutMs = rawInput.timeoutMs;
    const signal = rawInput.signal;

    let sourcePayload;
    try {
      sourcePayload = await rpc(
        'GetConversation',
        { conversationId: sourceConversationId },
        { timeoutMs, signal },
      );
    } catch (error) {
      return safe({
        ok: false,
        status: 'source_read_failed',
        errorCode: 'SOURCE_READ_FAILED',
        sourceConversationId,
        causeCode: error?.code || 'SOURCE_READ_FAILED',
        error: error?.message || 'Failed to read source conversation',
      });
    }

    const sourceView = extractConversationView(sourcePayload);
    // Current local AGY conversations can have projectId as the sole
    // workspace identity. Never fabricate an environment or drop one.
    const projectOnly = rawInput.requireIdleSource === true && !sourceView.environmentId &&
      sourceView.conversationId === sourceConversationId;
    if (!sourceView.projectId || (!sourceView.environmentId && !projectOnly) ||
        (sourceView.conversationId && sourceView.conversationId !== sourceConversationId)) {
      return safe({
        ok: false,
        status: 'source_metadata_missing',
        errorCode: 'SOURCE_METADATA_MISSING',
        sourceConversationId,
      });
    }
    if (expectedProjectId && sourceView.projectId !== expectedProjectId) {
      return safe({
        ok: false,
        status: 'workspace_project_mismatch',
        errorCode: 'WORKSPACE_PROJECT_MISMATCH',
        sourceConversationId,
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId,
        expectedProjectId,
      });
    }

    if (rawInput.requireIdleSource && !isIdleRunState(sourceView.runState)) {
      return safe({ ok: false, status: 'source_busy', errorCode: 'SOURCE_NOT_IDLE', sourceConversationId });
    }

    let safeRequest;
    try {
      safeRequest = checkedCreateRequest({
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId || undefined,
        title: rawInput.title,
        tags: rawInput.tags,
      }, projectOnly);
      if (projectOnly) inheritedProjects.add(safeRequest);
    } catch (error) {
      if (error?.code === 'BILLING_GUARD_VIOLATION') {
        throw sanitizeError(error, 'CreateConversation', secrets);
      }
      return safe({
        ok: false,
        status: 'invalid_create_request',
        errorCode: error?.code || 'INVALID_CREATE_REQUEST',
        sourceConversationId,
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId,
      });
    }

    const title = safeRequest.title;
    const startedAt = Date.now();
    let createPayload;
    try {
      createPayload = await rpc('CreateConversation', safeRequest, { timeoutMs, signal });
    } catch (error) {
      if (error?.code === 'BILLING_GUARD_VIOLATION') {
        throw sanitizeError(error, 'CreateConversation', secrets);
      }
      if (isCreateUncertainError(error)) {
        return safe({
          ok: false,
          status: 'create_uncertain',
          errorCode: 'CREATE_UNCERTAIN',
          projectId: sourceView.projectId,
          environmentId: sourceView.environmentId,
          title,
          startedAt,
        });
      }
      return safe({
        ok: false,
        status: 'create_failed',
        errorCode: error?.code || 'CREATE_FAILED',
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId,
        title,
        httpStatus: error?.httpStatus,
        error: error?.message || 'CreateConversation failed',
      });
    }

    const targetConversationId = extractConversationId(createPayload);
    if (!targetConversationId) {
      return safe({
        ok: false,
        status: 'create_uncertain',
        errorCode: 'CREATE_UNCERTAIN',
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId,
        title,
        startedAt,
      });
    }

    let targetPayload;
    try {
      targetPayload = await rpc(
        'GetConversation',
        { conversationId: targetConversationId },
        { timeoutMs, signal },
      );
    } catch (error) {
      return safe({
        ok: false,
        status: 'target_verification_failed',
        errorCode: 'TARGET_VERIFICATION_FAILED',
        targetConversationId,
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId,
        title,
        causeCode: error?.code || 'TARGET_VERIFICATION_FAILED',
        error: error?.message || 'Failed to verify the new conversation',
      });
    }

    const targetView = extractConversationView(targetPayload);
    if (
      targetConversationId === sourceConversationId ||
      (targetView.conversationId && targetView.conversationId !== targetConversationId) ||
      (projectOnly && !targetView.conversationId) ||
      targetView.projectId !== sourceView.projectId ||
      targetView.environmentId !== sourceView.environmentId
    ) {
      return safe({
        ok: false,
        status: 'target_metadata_mismatch',
        errorCode: 'TARGET_METADATA_MISMATCH',
        targetConversationId,
        projectId: targetView.projectId ?? null,
        environmentId: targetView.environmentId ?? null,
        expectedProjectId: sourceView.projectId,
        expectedEnvironmentId: sourceView.environmentId,
      });
    }
    if (!isIdleRunState(targetView.runState)) {
      return safe({
        ok: false,
        status: 'unexpected_non_idle_new_session',
        errorCode: 'UNEXPECTED_NON_IDLE_NEW_SESSION',
        targetConversationId,
        projectId: sourceView.projectId,
        environmentId: sourceView.environmentId,
        title,
        runState: targetView.runState ?? null,
      });
    }

    return safe({
      ok: true,
      status: 'session_created',
      sourceConversationId,
      targetConversationId,
      projectId: sourceView.projectId,
      environmentId: sourceView.environmentId,
      runState: 'RUN_STATE_IDLE',
      verified: true,
    });
  }

  async function reconcileUncertainConversation(input = {}) {
    const rawInput = isPlainObject(input) ? input : {};
    const projectId = readNonEmptyString(rawInput.projectId);
    const environmentId = readNonEmptyString(rawInput.environmentId);
    const title = typeof rawInput.title === 'string' ? rawInput.title : null;
    const startedAtMs = toEpochMs(rawInput.startedAt);
    if (!projectId || !environmentId || title === null || startedAtMs === null) {
      return safe({
        ok: false,
        found: false,
        status: 'invalid_input',
        errorCode: 'INVALID_RECONCILE_INPUT',
      });
    }
    const requestedWindow = Number(rawInput.windowMs);
    const windowMs = Number.isFinite(requestedWindow) && requestedWindow > 0
      ? Math.trunc(requestedWindow)
      : DEFAULT_RECONCILE_WINDOW_MS;
    const timeoutMs = rawInput.timeoutMs;
    const signal = rawInput.signal;

    let listPayload;
    try {
      listPayload = await rpc('ListConversations', {}, { timeoutMs, signal });
    } catch (error) {
      return safe({
        ok: false,
        found: false,
        status: 'reconcile_failed',
        errorCode: 'RECONCILE_FAILED',
        projectId,
        environmentId,
        title,
        causeCode: error?.code || 'RECONCILE_FAILED',
        error: error?.message || 'Failed to list conversations',
      });
    }

    const lowerBound = startedAtMs - CLOCK_SKEW_MS;
    const upperBound = startedAtMs + windowMs;
    const candidates = [];
    for (const item of extractConversationList(listPayload)) {
      const view = extractConversationView(item);
      if (!view.conversationId) continue;
      if (view.projectId !== projectId || view.environmentId !== environmentId) continue;
      if (view.title !== title) continue;
      if (view.createdAtMs === null || !Number.isFinite(view.createdAtMs)) continue;
      if (view.createdAtMs < lowerBound || view.createdAtMs > upperBound) continue;
      if (view.runState !== null && !isIdleRunState(view.runState)) continue;
      candidates.push(view);
    }
    candidates.sort((left, right) => left.createdAtMs - right.createdAtMs);

    for (const candidate of candidates) {
      let verifiedView = candidate;
      if (candidate.runState === null) {
        try {
          const targetPayload = await rpc(
            'GetConversation',
            { conversationId: candidate.conversationId },
            { timeoutMs, signal },
          );
          verifiedView = extractConversationView(targetPayload);
          if (
            verifiedView.projectId !== projectId ||
            verifiedView.environmentId !== environmentId ||
            verifiedView.title !== title ||
            !isIdleRunState(verifiedView.runState)
          ) {
            continue;
          }
        } catch {
          continue;
        }
      }
      return safe({
        ok: true,
        found: true,
        reused: true,
        status: 'reconciled',
        conversationId: candidate.conversationId,
        targetConversationId: candidate.conversationId,
        projectId,
        environmentId,
        title,
        runState: 'RUN_STATE_IDLE',
        verified: true,
      });
    }

    return safe({
      ok: false,
      found: false,
      status: 'not_found',
      errorCode: 'RECONCILE_NOT_FOUND',
      projectId,
      environmentId,
      title,
      startedAt: startedAtMs,
    });
  }

  async function setConversationArchived(input = {}) {
    const source = typeof input === 'string' ? { conversationId: input } : (isPlainObject(input) ? input : {});
    const conversationId = readNonEmptyString(source.conversationId);
    const archived = Boolean(source.archived);
    if (!conversationId) {
      return safe({
        ok: false,
        verified: false,
        errorCode: 'INVALID_CONVERSATION_ID',
      });
    }
    const timeoutMs = source.timeoutMs;
    const signal = source.signal;

    // Only the archived annotation is submitted. No title/tags/pinned/starred
    // or other user metadata is ever placed on this wire payload.
    const updatePayload = {
      conversationId,
      annotations: { archived },
    };

    try {
      await rpc('UpdateConversation', updatePayload, { timeoutMs, signal });
    } catch (error) {
      return safe({
        ok: false,
        verified: false,
        errorCode: 'ARCHIVE_UPDATE_FAILED',
        conversationId,
        archived,
        causeCode: error?.code || 'ARCHIVE_UPDATE_FAILED',
        error: error?.message || 'Failed to archive or unarchive conversation',
      });
    }

    let readbackPayload;
    try {
      readbackPayload = await rpc(
        'GetConversation',
        { conversationId },
        { timeoutMs, signal },
      );
    } catch (error) {
      return safe({
        ok: false,
        verified: false,
        errorCode: 'ARCHIVE_READBACK_FAILED',
        conversationId,
        archived,
        causeCode: error?.code || 'ARCHIVE_READBACK_FAILED',
        error: error?.message || 'Failed to read back conversation archive state',
      });
    }

    const view = extractConversationView(readbackPayload);
    const annotations = view.annotations;
    const observed = isPlainObject(annotations) && Object.hasOwn(annotations, 'archived')
      ? annotations.archived
      : undefined;
    if (observed !== archived) {
      return safe({
        ok: false,
        verified: false,
        errorCode: 'ARCHIVE_READBACK_MISMATCH',
        conversationId,
        archived,
        observed: typeof observed === 'boolean' ? observed : null,
      });
    }
    return safe({
      ok: true,
      verified: true,
      conversationId,
      archived,
      runState: view.runState ?? null,
    });
  }

  async function archiveConversation(input = {}, callOptions = {}) {
    const source = typeof input === 'string' ? { conversationId: input } : (isPlainObject(input) ? input : {});
    return setConversationArchived({
      conversationId: source.conversationId,
      archived: true,
      timeoutMs: callOptions?.timeoutMs ?? source.timeoutMs,
      signal: callOptions?.signal ?? source.signal,
    });
  }

  async function unarchiveConversation(input = {}, callOptions = {}) {
    const source = typeof input === 'string' ? { conversationId: input } : (isPlainObject(input) ? input : {});
    return setConversationArchived({
      conversationId: source.conversationId,
      archived: false,
      timeoutMs: callOptions?.timeoutMs ?? source.timeoutMs,
      signal: callOptions?.signal ?? source.signal,
    });
  }

  return Object.freeze({
    probeAvailability,
    rpc,
    call: rpc,
    getConversation,
    createConversation,
    listConversations,
    updateConversation,
    createEmptyHandoffConversation,
    reconcileUncertainConversation,
    setConversationArchived,
    archiveConversation,
    unarchiveConversation,
    redactCsrf: (value) => redactString(value, secrets),
  });
}

/* -------------------------------------------------------------------------- *
 * convenience top-level entry points
 * -------------------------------------------------------------------------- */

function looksLikeClient(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.rpc === 'function' &&
    typeof value.probeAvailability === 'function' &&
    typeof value.createEmptyHandoffConversation === 'function' &&
    typeof value.reconcileUncertainConversation === 'function',
  );
}

function resolveClient(options, input) {
  if (looksLikeClient(options)) return options;
  if (isPlainObject(options)) {
    if (looksLikeClient(options.client)) return options.client;
    if (looksLikeClient(options.conversationServiceClient)) return options.conversationServiceClient;
  }
  if (isPlainObject(input) && looksLikeClient(input.client)) return input.client;

  const clientOptions = {};
  if (isPlainObject(options)) {
    for (const [key, value] of Object.entries(options)) {
      if (key === 'client' || key === 'conversationServiceClient') continue;
      clientOptions[key] = value;
    }
  }
  if (
    clientOptions.env === undefined &&
    isPlainObject(input) &&
    isPlainObject(input.env)
  ) {
    clientOptions.env = input.env;
  }
  return createConversationServiceClient(clientOptions);
}

export async function probeAvailability(options = {}) {
  return resolveClient(options, null).probeAvailability();
}

export async function createEmptyHandoffConversation(input = {}, options = {}) {
  return resolveClient(options, input).createEmptyHandoffConversation(input);
}

export async function reconcileUncertainConversation(input = {}, options = {}) {
  return resolveClient(options, input).reconcileUncertainConversation(input);
}

export async function setConversationArchived(input = {}, options = {}) {
  return resolveClient(options, input).setConversationArchived(input);
}

export async function archiveConversation(input = {}, options = {}) {
  return resolveClient(options, input).archiveConversation(input);
}

export async function unarchiveConversation(input = {}, options = {}) {
  return resolveClient(options, input).unarchiveConversation(input);
}
