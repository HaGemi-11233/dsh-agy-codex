#!/usr/bin/env node
/**
 * AGY PreInvocation hook（dsh-bridge 薄客户端）。
 *
 * 每轮开始前：
 *   1. D1 用户意图 Session ID 登记：从 hook payload 或当前会话最新一条真实
 *      `role === "user"` 原文（严格排除工具返回、system 注入与被读文件内容）
 *      提取用户亲手输入的 Session ID，短超时 POST `/v1/dialogue/intent-grant`
 *      登记 `UserIntentSessionGrant`；任何失败一律 fail-open，绝不阻断本轮。
 *   2. 向统一桥拉一次转向/协作指令队列，命中就注入 AGY 的 `injectSteps`。
 * 严格 fail-open：桥离线、发现文件缺失、路由未挂载或超时，一律输出 `{}` 让本轮
 * 正常继续——转向通道绝不允许成为 AGY 的启动单点故障。
 *
 * 鉴权：只用 readSecret（`/bridge/steer/poll` 与 `/v1/dialogue/intent-grant`
 * 均为只读登记/轮询）。发现文件解析与密钥注入全部复用
 * `./lib/bridge-client.mjs`，因此同样支持
 * `DSH_AGY_CLIENT_FILE` / `DSH_BRIDGE_DSH_HOME`。
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { callBridge } from './lib/bridge-client.mjs';
import { handoffBrief } from './lib/handoff-brief.mjs';
import { prepareSceneIntentForTurn } from './lib/scene-intent.mjs';

/** 轮询预算：宁可漏一轮指令，也不能拖住 AGY 的启动。 */
const POLL_TIMEOUT_MS = 800;
/** 意图登记必须短超时；失败绝不阻断调用。 */
export const INTENT_GRANT_TIMEOUT_MS = 400;
export const INTENT_GRANT_PATH = '/v1/dialogue/intent-grant';
export const INTENT_GRANT_SOURCE = 'agy-pre-invocation';
const CONTEXT_RADIUS = 48;
const CONTEXT_KEYWORDS = /(?:session|会话|quote|引用)/i;
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const HEX_TOKEN_RE = /[0-9a-fA-F]{8,}/g;
const TAIL_MAX_BYTES = 512 * 1024;

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function outputPayload(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

async function failOpen() {
  outputPayload({});
}

/* ------------------------------------------------------------------ *
 * D1: user-intent Session ID extraction (user-authored text only)
 * ------------------------------------------------------------------ */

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
 * Extract explicitly named session IDs from user-authored text.
 * Full UUID anywhere; >=8-hex prefix only near session/会话/quote/引用.
 */
export function extractSessionIdsFromUserText(userText) {
  if (typeof userText !== 'string' || userText.trim() === '') return [];
  const text = stripInjectedBlocks(userText);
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
    const overlapsUuid = fullUuids.some(
      (uuid) => (start >= uuid.start && end <= uuid.end) || (start < uuid.end && end > uuid.start),
    );
    if (
      !overlapsUuid &&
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

function extractTextFromContent(value) {
  if (typeof value === 'string') return stripInjectedBlocks(value).trim();
  if (Array.isArray(value)) {
    const parts = [];
    for (const part of value) {
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      const type = firstString(part.type).toLowerCase();
      if (
        type.includes('tool') ||
        type === 'tool_result' ||
        type === 'tool_use' ||
        type === 'image' ||
        type === 'image_url' ||
        type === 'thinking'
      ) {
        continue;
      }
      if (typeof part.text === 'string') parts.push(part.text);
      else if (typeof part.content === 'string') parts.push(part.content);
      else if (Array.isArray(part.content)) parts.push(extractTextFromContent(part.content));
    }
    return stripInjectedBlocks(parts.join('\n')).trim();
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return stripInjectedBlocks(value.text).trim();
    if (typeof value.content === 'string') return stripInjectedBlocks(value.content).trim();
    if (Array.isArray(value.content)) return extractTextFromContent(value.content);
  }
  return '';
}

function extractRealUserRecordText(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return '';
  if (record.injected === true || record.synthetic === true) return '';
  const role = firstString(record.role, record.author).toLowerCase();
  const source = firstString(record.source).toUpperCase();
  const type = firstString(record.type).toUpperCase();
  const kind = firstString(record.kind).toLowerCase();
  if (['assistant', 'model', 'system', 'developer', 'tool', 'function', 'tool_result'].includes(role)) {
    return '';
  }
  if (
    source &&
    ['MODEL', 'SYSTEM', 'TOOL', 'TOOL_RESULT', 'TOOL_CALL', 'ENVIRONMENT', 'CONTEXT'].includes(source)
  ) {
    return '';
  }
  if (
    [
      'PLANNER_RESPONSE',
      'THINKING',
      'TOOL_CALL',
      'TOOL_RESULT',
      'TOOL_USE',
      'SYSTEM_MESSAGE',
      'ENVIRONMENT_CONTEXT',
      'TOOL_OUTPUT',
      'TOOL_RESPONSE',
      'FUNCTION_CALL',
      'FUNCTION_CALL_OUTPUT',
      'EXEC_COMMAND_BEGIN',
      'EXEC_COMMAND_END',
    ].includes(type)
  ) {
    return '';
  }

  let candidate = null;
  if (record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)) {
    const payload = record.payload;
    const payloadType = firstString(payload.type).toUpperCase();
    const payloadRole = firstString(payload.role).toLowerCase();
    if (type === 'RESPONSE_ITEM' || type === 'EVENT_MSG' || type === 'MESSAGE') {
      if (payloadRole && payloadRole !== 'user') return '';
      if (
        [
          'AGENT_MESSAGE',
          'TOOL_RESULT',
          'TOOL_CALL',
          'EXEC_COMMAND_BEGIN',
          'EXEC_COMMAND_END',
          'THINKING',
          'REASONING',
        ].includes(payloadType)
      ) {
        return '';
      }
      if (payloadRole === 'user' || payloadType === 'USER_MESSAGE' || payloadType === 'USER_INPUT') {
        candidate = payload.message ?? payload.content ?? payload.text ?? payload.prompt;
      }
    }
  }
  if (candidate === null) {
    const explicitUserSource = !source || ['USER_EXPLICIT', 'USER', 'HUMAN'].includes(source);
    const isUserRecord =
      role === 'user' ||
      kind === 'user' ||
      (explicitUserSource && (type === 'USER_INPUT' || type === 'USER_MESSAGE'));
    if (!isUserRecord) return '';
    if (!explicitUserSource) return '';
    candidate = record.content ?? record.text ?? record.message ?? record.prompt;
  }
  return extractTextFromContent(candidate);
}

function parseJsonlRecords(text) {
  const records = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed[0] !== '{') continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed);
    } catch {
      // Skip malformed / partial JSONL lines.
    }
  }
  return records;
}

function latestUserTextFromRecords(records) {
  let latest = '';
  for (const record of records) {
    const text = extractRealUserRecordText(record);
    if (text !== '') latest = text;
  }
  return latest;
}

function readFileTail(filePath, maxBytes = TAIL_MAX_BYTES) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return '';
  }
  if (!stat.isFile() || stat.size <= 0) return '';
  const readSize = Math.min(stat.size, maxBytes);
  const start = stat.size - readSize;
  const buffer = Buffer.alloc(readSize);
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const bytes = readSync(fd, buffer, 0, readSize, start);
    return buffer.subarray(0, bytes).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

function agyBrainRoots(env, deps) {
  const roots = [];
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    try {
      const resolved = resolve(value.trim());
      if (!roots.includes(resolved)) roots.push(resolved);
    } catch {
      // Ignore invalid root.
    }
  };
  const agyHome = firstString(deps?.agyHome, env?.DSH_BRIDGE_AGY_HOME);
  if (agyHome !== '') {
    push(join(agyHome, 'brain'));
    push(join(agyHome, 'antigravity', 'brain'));
  }
  const geminiHome = firstString(env?.GEMINI_HOME, env?.DSH_BRIDGE_GEMINI_HOME);
  if (geminiHome !== '') {
    push(join(geminiHome, 'antigravity', 'brain'));
    push(join(geminiHome, 'brain'));
  }
  const home = firstString(env?.HOME, env?.USERPROFILE, homedir());
  if (home !== '') {
    push(join(home, '.gemini', 'antigravity', 'brain'));
    push(join(home, '.gemini', 'brain'));
  }
  return roots;
}

function transcriptFileCandidates(input, env, deps, conversationId) {
  const explicitValues = [
    input?.transcriptPath,
    input?.transcript_path,
    input?.transcriptFile,
    input?.transcript_file,
    input?.logPath,
    input?.log_path,
  ].filter((value) => typeof value === 'string' && value.trim() !== '');
  const candidates = [];
  for (const explicit of explicitValues) {
    try {
      const resolved = resolve(explicit.trim());
      let stat;
      try {
        stat = statSync(resolved);
      } catch {
        stat = null;
      }
      if (stat && stat.isDirectory()) {
        candidates.push(join(resolved, 'transcript_full.jsonl'));
        candidates.push(join(resolved, 'transcript.jsonl'));
        candidates.push(join(resolved, '.system_generated', 'logs', 'transcript_full.jsonl'));
        candidates.push(join(resolved, '.system_generated', 'logs', 'transcript.jsonl'));
      } else {
        candidates.push(resolved);
      }
    } catch {
      // Ignore invalid explicit path.
    }
  }
  if (conversationId !== '') {
    for (const root of agyBrainRoots(env, deps)) {
      const dir = join(root, conversationId);
      candidates.push(join(dir, 'transcript_full.jsonl'));
      candidates.push(join(dir, 'transcript.jsonl'));
      candidates.push(join(dir, '.system_generated', 'logs', 'transcript_full.jsonl'));
      candidates.push(join(dir, '.system_generated', 'logs', 'transcript.jsonl'));
    }
  }
  const scored = [];
  for (const file of candidates) {
    if (scored.some((item) => item.file === file)) continue;
    try {
      const stat = statSync(file);
      if (stat.isFile()) scored.push({ file, mtimeMs: stat.mtimeMs || 0 });
    } catch {
      // Missing candidate.
    }
  }
  scored.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return scored.map((item) => item.file);
}

function latestUserTextFromHookPayload(input, env, deps) {
  if (!input || typeof input !== 'object') return '';
  const promptKeys = [
    'lastUserInput',
    'last_user_input',
    'prompt',
    'message',
    'text',
    'userPrompt',
    'user_prompt',
    'latestUserMessage',
    'latest_user_message',
    'userMessage',
    'user_message',
    'userInput',
    'user_input',
  ];
  for (const key of promptKeys) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    const text = typeof value === 'string' ? stripInjectedBlocks(value).trim() : extractTextFromContent(value);
    if (text !== '') return text;
  }

  for (const key of ['messages', 'history', 'turns', 'conversation', 'transcript']) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    if (Array.isArray(value)) {
      const latest = latestUserTextFromRecords(value);
      if (latest !== '') return latest;
    } else if (typeof value === 'string' && value.trim() !== '') {
      if (value.includes('\n') || value.trim().startsWith('{')) {
        const latest = latestUserTextFromRecords(parseJsonlRecords(value));
        if (latest !== '') return latest;
      }
    }
  }

  const conversationId = firstString(
    input.conversationId,
    input.conversation_id,
    env?.ANTIGRAVITY_CONVERSATION_ID,
    deps?.conversationId,
  );
  for (const file of transcriptFileCandidates(input, env, deps, conversationId)) {
    const text = readFileTail(file);
    if (text === '') continue;
    const latest = latestUserTextFromRecords(parseJsonlRecords(text));
    if (latest !== '') return latest;
  }
  return '';
}

/**
 * Build the UserIntentSessionGrant body from the latest real user message.
 * Tool results, assistant/system records and injected wrapper blocks are
 * excluded; returns null when no explicit session ID is present.
 */
export function buildIntentGrantBody(input, env = process.env, deps = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const userText = latestUserTextFromHookPayload(safeInput, env, deps);
  if (userText === '') return null;
  const ids = extractSessionIdsFromUserText(userText);
  if (ids.length === 0) return null;
  // Refresh only the original read grant, even if a carried draft mentions other IDs.
  const handoff = userText.startsWith(handoffBrief(ids[0])) || userText.startsWith(handoffBrief(ids[0], true));
  const targetSessionIds = handoff ? [ids[0]] : ids;
  const callerSessionId = firstString(
    safeInput.conversationId,
    safeInput.conversation_id,
    env?.ANTIGRAVITY_CONVERSATION_ID,
    deps?.conversationId,
  );
  return {
    callerSessionId,
    targetSessionIds,
    source: handoff ? 'agy-handoff' : INTENT_GRANT_SOURCE,
  };
}

/**
 * Submit the grant with a short timeout. Never throws and never blocks the
 * invocation on bridge failure.
 */
export async function submitIntentGrant(body, env = process.env, deps = {}) {
  if (!body || !Array.isArray(body.targetSessionIds) || body.targetSessionIds.length === 0) {
    return false;
  }
  const invoke = deps && typeof deps.callBridge === 'function' ? deps.callBridge : callBridge;
  try {
    await invoke(INTENT_GRANT_PATH, {
      scope: 'read',
      method: 'POST',
      body,
      timeoutMs: INTENT_GRANT_TIMEOUT_MS,
      env,
      hookChannel: true,
      hookSource: INTENT_GRANT_SOURCE,
      callerSessionId: typeof body.callerSessionId === 'string' ? body.callerSessionId : '',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Process one PreInvocation input object and return the hook output payload.
 * Strictly fail-open: bridge/steer/poll or intent failures yield `{}` without
 * throwing.
 */
export async function runPreInvocationHook(input, env = process.env, deps = {}) {
  const safeInput = input && typeof input === 'object' && !Array.isArray(input) ? input : {};

  // D-3: read the session scene and reserve a pending single-turn intent bound
  // to this turnId. Isolated under the runtime root; never touches the shared
  // settings file, and any failure is fail-open.
  try {
    prepareSceneIntentForTurn(safeInput, env, deps);
  } catch {
    // Strictly fail-open: scene/intent state must never block an invocation.
  }

  // Start D1 intent registration first (bounded timeout, never rejects) so it
  // overlaps with the steer poll instead of adding sequential latency.
  const intentTask = (async () => {
    try {
      const body = buildIntentGrantBody(safeInput, env, deps);
      if (body) await submitIntentGrant(body, env, deps);
    } catch {
      // Strictly fail-open: never block invocation on intent registration.
    }
  })();

  const conversationId =
    typeof safeInput.conversationId === 'string' && safeInput.conversationId
      ? safeInput.conversationId
      : String(env?.ANTIGRAVITY_CONVERSATION_ID || '');
  const invoke = deps && typeof deps.callBridge === 'function' ? deps.callBridge : callBridge;

  let response;
  try {
    response = await invoke('/bridge/steer/poll', {
      scope: 'read',
      method: 'POST',
      body: { conversationId },
      timeoutMs: POLL_TIMEOUT_MS,
      env,
    });
  } catch {
    await intentTask;
    return {};
  }

  const items = Array.isArray(response?.items) ? response.items : [];
  if (items.length === 0) {
    await intentTask;
    return {};
  }

  // 中止指令优先级最高，且一次只处理一条。
  const terminateItem = items.find((item) => item?.mode === 'terminate');
  if (terminateItem) {
    await intentTask;
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: `[DSH 中止指令] ${terminateItem.message}`,
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  const injectSteps = items.map((item) => {
    if (item?.mode === 'system') {
      return {
        systemMessage: {
          systemMessage: `[DSH 协作指令] ${item.message}`,
        },
      };
    }
    return {
      userMessage: `[DSH 转向指令] ${item.message}`,
    };
  });

  await intentTask;
  return {
    injectSteps,
    terminationBehavior: '',
  };
}

async function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return failOpen();
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    return failOpen();
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};

  const payload = await runPreInvocationHook(input, process.env);
  outputPayload(payload);
  return undefined;
}

const isEntryPoint = (() => {
  try {
    if (!process.argv[1]) return false;
    const entry = resolve(process.argv[1]);
    const self = fileURLToPath(import.meta.url);
    return entry.toLowerCase() === self.toLowerCase();
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  void main().catch(failOpen);
}
