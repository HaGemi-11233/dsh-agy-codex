/**
 * Short-lived local caller tickets for the AGY thin client.
 *
 * The PreToolUse hook knows the real AGY conversation id and signs it with the
 * local bridge's `hookSecret`. The bridge only trusts that signed identity when
 * the boot id, client id, tool name and expiry all match. The ticket is not a
 * credential: it never carries a bridge secret and is only valid for the
 * current bridge boot for a few seconds.
 *
 * Wire format:
 *   v1.<base64url(payload JSON)>.<base64url(HMAC-SHA256)>
 *
 * Pure Node built-ins; kept byte-identical in the server core and the AGY
 * client plugin so both ends can be shipped independently.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const CALLER_TICKET_VERSION = 1;
export const CALLER_TICKET_TTL_MS = 60_000;
export const CALLER_TICKET_HEADER = 'x-bridge-caller-ticket';
export const CALLER_TICKET_FIELD = '_bridgeCallerTicket';
export const CALLER_TICKET_CLIENT_ID = 'agy';

const PREFIX = 'v1';
const MAX_TICKET_LENGTH = 4096;
const MAX_CLOCK_SKEW_MS = 5_000;
const MAX_TTL_MS = 65_000;

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asFiniteMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function signPayload(payloadSegment, hookSecret) {
  return createHmac('sha256', hookSecret).update(`${PREFIX}.${payloadSegment}`).digest();
}

function fail(code, reason) {
  return { ok: false, code, reason };
}

/**
 * Sign one short-lived caller ticket.
 *
 * @param {{
 *   hookSecret?: unknown,
 *   bootId?: unknown,
 *   clientId?: unknown,
 *   callerSessionId?: unknown,
 *   toolName?: unknown,
 *   ttlMs?: unknown,
 *   iatMs?: unknown,
 *   expMs?: unknown,
 *   nowMs?: unknown,
 * }} [input]
 * @returns {string|null}
 */
export function issueCallerTicket(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const hookSecret = asText(opts.hookSecret);
  const bootId = asText(opts.bootId);
  const clientId = asText(opts.clientId) || CALLER_TICKET_CLIENT_ID;
  const callerSessionId = asText(opts.callerSessionId);
  const toolName = asText(opts.toolName);
  if (hookSecret === '' || bootId === '' || callerSessionId === '' || toolName === '') return null;

  const nowMs = asFiniteMs(opts.nowMs) || Date.now();
  const requestedIat = asFiniteMs(opts.iatMs);
  const iatMs = requestedIat > 0 ? requestedIat : nowMs;
  const requestedTtl = Number(opts.ttlMs);
  const ttlMs = Number.isFinite(requestedTtl) && requestedTtl > 0
    ? Math.trunc(requestedTtl)
    : CALLER_TICKET_TTL_MS;
  const requestedExp = asFiniteMs(opts.expMs);
  const expMs = requestedExp > 0 ? requestedExp : iatMs + ttlMs;
  if (expMs <= nowMs) return null;

  const payload = {
    v: CALLER_TICKET_VERSION,
    bootId,
    clientId,
    callerSessionId,
    toolName,
    iatMs,
    expMs,
    jti: randomBytes(12).toString('hex'),
  };
  const payloadSegment = base64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = base64url(signPayload(payloadSegment, hookSecret));
  return `${PREFIX}.${payloadSegment}.${signature}`;
}

/** Alias kept for callers that prefer an explicit sign/verify pair. */
export const signCallerTicket = issueCallerTicket;

/**
 * Verify a caller ticket without throwing.
 *
 * @param {unknown} ticket
 * @param {{
 *   hookSecret?: unknown,
 *   bootId?: unknown,
 *   clientId?: unknown,
 *   expectedToolName?: unknown,
 *   allowedTools?: unknown,
 *   nowMs?: unknown,
 * }} [options]
 * @returns {{ok: true, payload: Record<string, any>} | {ok: false, code: string, reason: string}}
 */
export function verifyCallerTicket(ticket, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const raw = typeof ticket === 'string' ? ticket.trim() : '';
  if (raw === '' || raw.length > MAX_TICKET_LENGTH) return fail('TICKET_MALFORMED', 'caller ticket is empty or too long');

  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    return fail('TICKET_MALFORMED', `caller ticket must use the ${PREFIX} payload.signature format`);
  }
  const hookSecret = asText(opts.hookSecret);
  if (hookSecret === '') return fail('TICKET_SECRET_UNAVAILABLE', 'hookSecret is unavailable');

  let provided;
  try {
    provided = Buffer.from(parts[2], 'base64url');
  } catch {
    return fail('TICKET_MALFORMED', 'caller ticket signature is not valid base64url');
  }
  const expected = signPayload(parts[1], hookSecret);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return fail('TICKET_BAD_SIGNATURE', 'caller ticket signature is invalid');
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return fail('TICKET_MALFORMED', 'caller ticket payload is not valid JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return fail('TICKET_MALFORMED', 'caller ticket payload must be an object');
  }
  if (payload.v !== CALLER_TICKET_VERSION) {
    return fail('TICKET_WRONG_VERSION', 'caller ticket version is not supported');
  }
  const bootId = asText(opts.bootId);
  const clientId = asText(opts.clientId) || CALLER_TICKET_CLIENT_ID;
  const callerSessionId = asText(payload.callerSessionId);
  const toolName = asText(payload.toolName);
  const jti = asText(payload.jti);
  const iatMs = Number(payload.iatMs);
  const expMs = Number(payload.expMs);
  if (
    asText(payload.bootId) === '' ||
    asText(payload.clientId) === '' ||
    callerSessionId === '' ||
    toolName === '' ||
    jti === '' ||
    !Number.isFinite(iatMs) ||
    !Number.isFinite(expMs)
  ) {
    return fail('TICKET_MALFORMED', 'caller ticket payload is missing required claims');
  }
  if (bootId === '' || asText(payload.bootId) !== bootId) {
    return fail('TICKET_BOOT_MISMATCH', 'caller ticket bootId does not match this bridge boot');
  }
  if (asText(payload.clientId).toLowerCase() !== clientId.toLowerCase()) {
    return fail('TICKET_CLIENT_MISMATCH', 'caller ticket clientId does not match the authenticated client');
  }
  const expectedToolName = asText(opts.expectedToolName);
  if (expectedToolName !== '' && toolName !== expectedToolName) {
    return fail('TICKET_TOOL_MISMATCH', `caller ticket was issued for ${toolName}, not ${expectedToolName}`);
  }
  if (Array.isArray(opts.allowedTools) && opts.allowedTools.length > 0) {
    const allowed = opts.allowedTools.map((value) => asText(value));
    if (!allowed.includes(toolName)) {
      return fail('TICKET_TOOL_MISMATCH', `caller ticket tool ${toolName} is not allowed on this route`);
    }
  }
  const nowMs = asFiniteMs(opts.nowMs) || Date.now();
  if (expMs <= nowMs) return fail('TICKET_EXPIRED', 'caller ticket has expired');
  if (iatMs > nowMs + MAX_CLOCK_SKEW_MS) {
    return fail('TICKET_IAT_FUTURE', 'caller ticket iatMs is too far in the future');
  }
  const ttlMs = expMs - iatMs;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
    return fail('TICKET_TTL_INVALID', 'caller ticket lifetime is outside the allowed window');
  }
  return { ok: true, payload: { ...payload } };
}

export default {
  CALLER_TICKET_VERSION,
  CALLER_TICKET_TTL_MS,
  CALLER_TICKET_HEADER,
  CALLER_TICKET_FIELD,
  CALLER_TICKET_CLIENT_ID,
  issueCallerTicket,
  signCallerTicket,
  verifyCallerTicket,
};
