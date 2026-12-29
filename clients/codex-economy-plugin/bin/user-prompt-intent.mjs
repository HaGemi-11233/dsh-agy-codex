#!/usr/bin/env node
/**
 * user-prompt-intent.mjs — Codex UserPromptSubmit intent grant hook.
 *
 * Extracts explicitly named Session IDs ONLY from the user's submitted prompt
 * text (never from tool results, system injections or files read by tools),
 * then asynchronously registers a `UserIntentSessionGrant` with the bridge at
 * `/v1/dialogue/intent-grant`.
 *
 * Strictly fail-open: missing discovery, bridge offline, timeouts, malformed
 * input or any internal error always print `{}` and exit 0 so a broken bridge
 * can never block the user's prompt submission.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INTENT_GRANT_PATH = '/v1/dialogue/intent-grant';
export const INTENT_GRANT_SOURCE = 'codex-user-prompt';
export const INTENT_GRANT_TIMEOUT_MS = 400;
const CONTEXT_RADIUS = 48;
const CONTEXT_KEYWORDS = /(?:session|会话|quote|引用)/i;
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const HEX_TOKEN_RE = /[0-9a-fA-F]{8,}/g;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function stripInjectedBlocks(text) {
  return String(text)
    .replace(
      /<(environment_context|user_instructions|system|tool_result|tool_response|tool_output)[^>]*>[\s\S]*?<\/\1>/gi,
      ' ',
    )
    .replace(
      /<\/?(?:environment_context|user_instructions|system|tool_result|tool_response|tool_output)[^>]*>/gi,
      ' ',
    );
}

function boundaryCharIsWord(text, index) {
  if (index < 0 || index >= text.length) return false;
  return /[0-9A-Za-z_-]/.test(text[index]);
}

function hasSessionContext(text, start, end) {
  const before = text.slice(Math.max(0, start - CONTEXT_RADIUS), start);
  const after = text.slice(end, Math.min(text.length, end + CONTEXT_RADIUS));
  return CONTEXT_KEYWORDS.test(before) || CONTEXT_KEYWORDS.test(after);
}

/**
 * Extract explicitly referenced session IDs from a user-authored prompt.
 * Accepts a full UUID anywhere, or an >=8-hex prefix only when near a
 * session/会话/quote/引用 context keyword.
 *
 * @param {unknown} promptText
 * @returns {string[]}
 */
export function extractSessionIdsFromUserPrompt(promptText) {
  if (typeof promptText !== 'string' || promptText.trim() === '') return [];
  const text = stripInjectedBlocks(promptText);
  const out = [];
  const seen = new Set();
  const add = (value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(value);
  };

  UUID_RE.lastIndex = 0;
  const fullUuids = [];
  let match = UUID_RE.exec(text);
  while (match !== null) {
    fullUuids.push({ value: match[0], start: match.index, end: match.index + match[0].length });
    add(match[0]);
    if (match.index === UUID_RE.lastIndex) UUID_RE.lastIndex += 1;
    match = UUID_RE.exec(text);
  }

  HEX_TOKEN_RE.lastIndex = 0;
  match = HEX_TOKEN_RE.exec(text);
  while (match !== null) {
    const value = match[0];
    const start = match.index;
    const end = start + value.length;
    if (addedUuidBoundary(value, start, end, fullUuids)) {
      match = HEX_TOKEN_RE.exec(text);
      continue;
    }
    if (
      !boundaryCharIsWord(text, start - 1) &&
      !boundaryCharIsWord(text, end) &&
      hasSessionContext(text, start, end)
    ) {
      add(value);
    }
    if (match.index === HEX_TOKEN_RE.lastIndex) HEX_TOKEN_RE.lastIndex += 1;
    match = HEX_TOKEN_RE.exec(text);
  }
  return out;
}

function addedUuidBoundary(value, start, end, fullUuids) {
  for (const uuid of fullUuids) {
    if (start >= uuid.start && end <= uuid.end) return true;
    if (start < uuid.end && end > uuid.start) return true;
  }
  return false;
}

/**
 * Return only the prompt text that the user explicitly submitted. Tool
 * results, transcript messages and arbitrary context fields are ignored.
 *
 * @param {unknown} payload
 * @returns {string}
 */
export function extractUserPromptText(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const keys = [
    'prompt',
    'user_prompt',
    'userPrompt',
    'submitted_prompt',
    'submittedPrompt',
    'latest_user_message',
    'latestUserMessage',
  ];
  const textFromValue = (value) => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value
        .map((part) => {
          if (typeof part === 'string') return part;
          if (!part || typeof part !== 'object') return '';
          if (Array.isArray(part.content)) return textFromValue(part.content);
          return typeof part.text === 'string' ? part.text : '';
        })
        .filter((part) => part !== '')
        .join('\n');
    }
    if (value && typeof value === 'object' && typeof value.text === 'string') return value.text;
    return '';
  };
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      const text = textFromValue(payload[key]);
      if (text.trim() !== '') return text;
    }
  }
  if (typeof payload.input === 'string' && payload.input.trim() !== '') return payload.input;
  return '';
}

/**
 * Build the UserIntentSessionGrant body for a UserPromptSubmit payload.
 * Returns null when the user prompt names no target session.
 *
 * @param {any} payload
 * @param {Record<string, string | undefined>} [env]
 */
export function buildIntentGrantRequest(payload, env = process.env) {
  const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const promptText = extractUserPromptText(record);
  if (promptText === '') return null;
  const targetSessionIds = extractSessionIdsFromUserPrompt(promptText);
  if (targetSessionIds.length === 0) return null;
  const callerSessionId = firstString(
    record.session_id,
    record.sessionId,
    record.conversation_id,
    record.conversationId,
    record.thread_id,
    record.threadId,
    env.CODEX_THREAD_ID,
    env.CODEX_SESSION_ID,
  );
  return {
    callerSessionId,
    targetSessionIds,
    source: INTENT_GRANT_SOURCE,
  };
}

function resolveHomeDir(env) {
  return firstString(env?.HOME, env?.USERPROFILE, os.homedir());
}

/**
 * Resolve the Codex client discovery file (loopback only). Never returns
 * secrets to callers; only the single request needs the read secret.
 */
export function resolveIntentDiscovery(env = process.env) {
  const candidates = [];
  const explicit = firstString(env?.DSH_CODEX_CLIENT_FILE, env?.DSH_BRIDGE_CLIENT_FILE);
  if (explicit !== '') candidates.push(path.resolve(explicit));
  const dshHome = firstString(env?.DSH_BRIDGE_DSH_HOME, env?.DSH_HOME);
  if (dshHome !== '') {
    candidates.push(path.join(path.resolve(dshHome), 'dsh-codex-client.json'));
  }
  const home = resolveHomeDir(env);
  if (home !== '') candidates.push(path.join(home, '.dsh', 'dsh-codex-client.json'));
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const host = firstString(parsed.host, '127.0.0.1').replace(/^\[|\]$/g, '');
      if (!LOOPBACK_HOSTS.has(host.toLowerCase())) continue;
      const readSecret = firstString(parsed.readSecret);
      const hookSecret = firstString(parsed.hookSecret);
      const clientId = firstString(parsed.clientId, 'codex');
      return { file, host, port, readSecret, hookSecret, clientId };
    } catch {
      // Try the next discovery candidate.
    }
  }
  return null;
}

/**
 * Fire a bounded POST to `/v1/dialogue/intent-grant`. Never throws and never
 * waits longer than the short timeout budget.
 *
 * @param {any} body
 * @param {Record<string, string | undefined>} [env]
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, status?: number, code?: string }>}
 */
export function postIntentGrant(body, env = process.env, options = {}) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    try {
      const discovery = resolveIntentDiscovery(env);
      if (!discovery) {
        finish({ ok: false, code: 'BRIDGE_DISCOVERY_MISSING' });
        return;
      }
      const timeoutMsRaw = Number(options?.timeoutMs);
      const timeoutMs =
        Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 50
          ? Math.min(2000, timeoutMsRaw)
          : INTENT_GRANT_TIMEOUT_MS;
      const bodyText = JSON.stringify(body);
      const headers = {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(bodyText, 'utf8')),
        'x-bridge-client': discovery.clientId,
        'x-bridge-hook-source': INTENT_GRANT_SOURCE,
        connection: 'close',
      };
      if (discovery.readSecret !== '') {
        headers.authorization = `Bearer ${discovery.readSecret}`;
      }
      if (discovery.hookSecret !== '') {
        headers['x-bridge-hook-secret'] = discovery.hookSecret;
      }
      const callerSessionId = firstString(body && body.callerSessionId);
      if (callerSessionId !== '') {
        headers['x-bridge-caller-session'] = callerSessionId;
      }
      let req;
      try {
        req = http.request(
          {
            hostname: discovery.host,
            port: discovery.port,
            path: INTENT_GRANT_PATH,
            method: 'POST',
            headers,
            agent: false,
          },
          (res) => {
            res.on('data', () => {});
            res.on('end', () => {
              const status = Number(res.statusCode) || 0;
              finish({ ok: status >= 200 && status < 300, status });
            });
            res.on('error', () => finish({ ok: false, status: 0, code: 'BRIDGE_OFFLINE' }));
          },
        );
      } catch {
        finish({ ok: false, code: 'BRIDGE_OFFLINE' });
        return;
      }
      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {
          // Ignore destroy errors.
        }
        finish({ ok: false, code: 'BRIDGE_TIMEOUT' });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      req.on('error', () => {
        clearTimeout(timer);
        finish({ ok: false, code: 'BRIDGE_OFFLINE' });
      });
      req.on('close', () => clearTimeout(timer));
      req.write(bodyText);
      req.end();
    } catch {
      finish({ ok: false, code: 'INTERNAL_ERROR' });
    }
  });
}

/**
 * Process one raw UserPromptSubmit payload. Always resolves to `{}` (the hook
 * output) and never throws.
 */
export async function processUserPromptIntent(rawInput, env = process.env, deps = {}) {
  try {
    let payload = rawInput;
    if (typeof rawInput === 'string') {
      const text = rawInput.trim();
      if (text === '') return {};
      try {
        payload = JSON.parse(text);
      } catch {
        return {};
      }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const request = buildIntentGrantRequest(payload, env);
    if (!request || request.targetSessionIds.length === 0) return {};
    const poster =
      deps && typeof deps.postIntentGrant === 'function' ? deps.postIntentGrant : postIntentGrant;
    try {
      await poster(request, env, deps);
    } catch {
      // Registration failure is always fail-open.
    }
    return {};
  } catch {
    return {};
  }
}

async function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  try {
    await processUserPromptIntent(raw, process.env);
  } catch {
    // Fail-open.
  }
  try {
    process.stdout.write('{}\n');
  } catch {
    // Ignore stdout failures on closed pipes.
  }
}

const isEntryPoint = (() => {
  try {
    if (!process.argv[1]) return false;
    const entry = path.resolve(process.argv[1]);
    const self = fileURLToPath(import.meta.url);
    return entry.toLowerCase() === self.toLowerCase();
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  void main();
}
