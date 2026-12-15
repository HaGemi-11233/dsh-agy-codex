#!/usr/bin/env node
/**
 * AGY PostToolUse hook（dsh-bridge 薄客户端，W1b）。
 *
 * 只处理本桥 `dsh_wait` 且 `receipt.receiptStatus === 'still_running_budget'`
 * 的调用：用 PreToolUse 注入的唯一 `waitId` 非破坏性读取回执，必要时在同一
 * waitId 上无思考续等并输出 `overwriteResult`（合并后的完整结果）。
 *
 * 红线：
 *   1. 只看精确 waitId 回执；缺失 / 404 / waitId 不匹配 / 桥异常一律 `{}` fail-open，
 *      绝不按 sessionId + sinceSeq 或「最近回执」猜测。
 *   2. 已完成 / urgent / cancelled / failed / timeout 一律 `{}` 透传原结果。
 *   3. 续等只在 `still_running_budget` 下进行；批量目标逐目标推进游标，
 *      合并消息按 seq 去重升序，绝不丢消息；已有续等成果后发生异常仍输出合并结果。
 *
 * 本文件仅使用 Node.js >= 22 内置模块与 `./lib/bridge-client.mjs`；可整体复制到
 * `~/.gemini/config/plugins/dsh-bridge` 独立运行，不含任何本机绝对路径。
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { callBridge } from './lib/bridge-client.mjs';

const WAIT_CONTINUE_DISABLED = new Set(['off', '0', 'false', 'no', 'disabled']);
const ALLOWED_SERVERS = new Set(['dsh-bridge_dsh', 'dsh-agy-bridge_dsh', 'dsh']);

export const WAIT_CONTINUE_DEFAULTS = Object.freeze({
  maxContinues: 3,
  sliceSec: 45,
  deadlineSec: 150,
  marginSec: 10,
  receiptTimeoutMs: 3000,
});

/* ------------------------------------------------------------------ *
 * Config / pure helpers
 * ------------------------------------------------------------------ */

/** 一键退回开关：默认开启；off/0/false/no/disabled（大小写不敏感）时关闭。 */
export function isWaitContinueEnabled(env = process.env) {
  const raw = env && env.DSH_BRIDGE_HOOK_WAIT_CONTINUE != null
    ? String(env.DSH_BRIDGE_HOOK_WAIT_CONTINUE).trim().toLowerCase()
    : '';
  return !WAIT_CONTINUE_DISABLED.has(raw);
}

function clampEnvNumber(raw, fallback, min, max, integer = false) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (text === '') return fallback;
  let numeric = Number(text);
  if (!Number.isFinite(numeric)) return fallback;
  if (integer) numeric = Math.floor(numeric);
  return Math.min(max, Math.max(min, numeric));
}

/** 读取带安全边界的续等配置。 */
export function readWaitContinueConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  return {
    enabled: isWaitContinueEnabled(source),
    maxContinues: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES,
      WAIT_CONTINUE_DEFAULTS.maxContinues,
      1,
      10,
      true,
    ),
    sliceSec: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_SLICE_SEC,
      WAIT_CONTINUE_DEFAULTS.sliceSec,
      1,
      120,
    ),
    deadlineSec: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC,
      WAIT_CONTINUE_DEFAULTS.deadlineSec,
      5,
      170,
    ),
    marginSec: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC,
      WAIT_CONTINUE_DEFAULTS.marginSec,
      0,
      600,
    ),
    receiptTimeoutMs: clampEnvNumber(
      source.DSH_BRIDGE_HOOK_WAIT_RECEIPT_TIMEOUT_MS,
      WAIT_CONTINUE_DEFAULTS.receiptTimeoutMs,
      10,
      60000,
      true,
    ),
  };
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function normalizeWaitId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isNonEmptyError(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'object') {
    try {
      return Object.keys(value).length > 0;
    } catch {
      return true;
    }
  }
  return Boolean(value);
}

/**
 * 命中本桥 dsh_wait 工具（Lazy 分发器或直接/命名空间工具名）。
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @returns {{server: string, tool: string, form: 'lazy' | 'direct'} | null}
 */
export function matchWaitTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = asObject(toolCall.args) || {};

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (ALLOWED_SERVERS.has(serverArg) && toolArg === 'dsh_wait') {
    return { server: serverArg, tool: 'dsh_wait', form: 'lazy' };
  }

  const match = /^(?:mcp_+)?(dsh-bridge_dsh|dsh-agy-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (match && match[2].toLowerCase() === 'dsh_wait') {
    return { server: match[1], tool: 'dsh_wait', form: 'direct' };
  }

  return null;
}

/**
 * 提取 waitId 与「有效参数」（Lazy 内层 Arguments/arguments，Direct 顶层）。
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @param {{form?: string} | null} matched
 * @returns {{waitId: string, effectiveArgs: Record<string, unknown>, argKey: string | null}}
 */
export function extractWaitContext(toolCall, matched) {
  const args = asObject(toolCall && toolCall.args) || {};
  if (matched && matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const inner = asObject(args[argKey]) || {};
    return { waitId: normalizeWaitId(inner.waitId), effectiveArgs: inner, argKey };
  }
  return { waitId: normalizeWaitId(args.waitId), effectiveArgs: args, argKey: null };
}

/** 按 seq 去重、升序合并消息（无 seq 的按到达顺序追加；incoming 覆盖同 seq）。 */
export function mergeMessages(previous = [], incoming = []) {
  const bySeq = new Map();
  const extras = [];
  const add = (message, preferNew) => {
    if (!message || typeof message !== 'object') return;
    const seq = Number(message.seq);
    if (!Number.isFinite(seq)) {
      extras.push(message);
      return;
    }
    const key = Math.floor(seq);
    if (!bySeq.has(key) || preferNew) bySeq.set(key, message);
  };
  if (Array.isArray(previous)) for (const message of previous) add(message, false);
  if (Array.isArray(incoming)) for (const message of incoming) add(message, true);
  const ordered = [...bySeq.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1]);
  return [...ordered, ...extras];
}

function targetIdentity(target) {
  if (!target || typeof target !== 'object') return '';
  const sessionId = asText(target.sessionId);
  if (sessionId !== '') return `session:${sessionId}`;
  const chunkId = asText(target.chunkId);
  if (chunkId !== '') return `chunk:${chunkId}`;
  return '';
}

function mergeTargetLists(previousTargets = [], incomingTargets = []) {
  const list = [];
  const byIdentity = new Map();
  const put = (target) => {
    if (!target || typeof target !== 'object') return;
    const identity = targetIdentity(target);
    if (identity === '') {
      list.push({ ...target, messages: Array.isArray(target.messages) ? [...target.messages] : [] });
      return;
    }
    const existing = byIdentity.get(identity);
    if (!existing) {
      const copy = { ...target, messages: Array.isArray(target.messages) ? [...target.messages] : [] };
      byIdentity.set(identity, copy);
      list.push(copy);
      return;
    }
    const combined = {
      ...existing,
      ...target,
      messages: mergeMessages(existing.messages, Array.isArray(target.messages) ? target.messages : []),
    };
    const index = list.indexOf(existing);
    if (index >= 0) list[index] = combined;
    byIdentity.set(identity, combined);
  };
  if (Array.isArray(previousTargets)) for (const target of previousTargets) put(target);
  if (Array.isArray(incomingTargets)) for (const target of incomingTargets) put(target);
  return list;
}

function receiptCursors(receipt) {
  if (receipt && Array.isArray(receipt.targetCursors)) return receipt.targetCursors;
  if (receipt && Array.isArray(receipt.targets)) return receipt.targets;
  return [];
}

function pickOriginalTarget(originalTargets, cursor) {
  const list = Array.isArray(originalTargets) ? originalTargets : [];
  const sessionId = asText(cursor && cursor.sessionId);
  if (sessionId !== '') {
    const matched = list.find((item) => asText(item && item.sessionId) === sessionId);
    if (matched) return matched;
  }
  const chunkId = asText(cursor && cursor.chunkId);
  if (chunkId !== '') {
    const matched = list.find((item) => asText(item && item.chunkId) === chunkId);
    if (matched) return matched;
  }
  return {};
}

function nextSeqFor(cursor, fallback) {
  const fromCursor = Number(cursor && cursor.nextSeq);
  if (Number.isFinite(fromCursor)) return Math.max(0, Math.floor(fromCursor));
  const fromFallback = Number(fallback);
  if (Number.isFinite(fromFallback)) return Math.max(0, Math.floor(fromFallback));
  return 0;
}

/* ------------------------------------------------------------------ *
 * Bridge calls
 * ------------------------------------------------------------------ */

async function readWaitReceipt(waitId, { env, timeoutMs, callBridgeImpl }) {
  try {
    const response = await callBridgeImpl('/bridge/wait/receipt', {
      scope: 'read',
      method: 'POST',
      body: { waitId },
      timeoutMs,
      env,
    });
    if (!response || typeof response !== 'object' || response.ok === false) return null;
    const receipt = response.receipt;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
    if (normalizeWaitId(receipt.waitId) !== waitId) return null;
    return receipt;
  } catch {
    return null;
  }
}

function buildSingleContinuationBody(effectiveArgs, receipt, waitId, sliceSec) {
  const cursor = receiptCursors(receipt)[0] || {};
  const sinceSeq = nextSeqFor(cursor, effectiveArgs.sinceSeq);
  return {
    ...effectiveArgs,
    waitId,
    sinceSeq,
    timeoutSec: sliceSec,
    timeoutMs: sliceSec * 1000,
  };
}

function buildBatchContinuationBody(effectiveArgs, receipt, waitId, sliceSec) {
  const cursors = receiptCursors(receipt);
  const originalTargets = Array.isArray(effectiveArgs.targets)
    ? effectiveArgs.targets.filter((target) => target && typeof target === 'object' && !Array.isArray(target))
    : [];
  const targets = [];
  for (const cursor of cursors) {
    if (!cursor || cursor.running !== true || cursor.replyReceived === true) continue;
    const original = pickOriginalTarget(originalTargets, cursor);
    const base = original && typeof original === 'object' ? original : {};
    const sessionId = asText(cursor.sessionId) || asText(base.sessionId);
    const chunkId = asText(cursor.chunkId) || asText(base.chunkId);
    const sinceSeq = nextSeqFor(cursor, base.sinceSeq);
    targets.push({
      ...base,
      ...(sessionId !== '' ? { sessionId } : {}),
      ...(chunkId !== '' ? { chunkId } : {}),
      sinceSeq,
    });
  }
  const returnWhen = typeof effectiveArgs.returnWhen === 'string' && effectiveArgs.returnWhen.trim() !== ''
    ? effectiveArgs.returnWhen
    : 'all_or_urgent';
  return {
    targets,
    body: {
      ...effectiveArgs,
      waitId,
      targets,
      timeoutSec: sliceSec,
      timeoutMs: sliceSec * 1000,
      returnWhen,
    },
  };
}

function synthesizeReceipt(previousReceipt, response, isBatch, waitId) {
  const prev = asObject(previousReceipt) || {};
  const resp = asObject(response) || {};
  const respCursors = Array.isArray(resp.targetCursors) ? resp.targetCursors : [];
  const prevMerged = Array.isArray(prev.mergedTargets) ? prev.mergedTargets : [];
  let incoming;
  if (isBatch) {
    const results = Array.isArray(resp.results) ? resp.results : [];
    incoming = results.map((item, index) => {
      const cursor = asObject(respCursors[index]) || {};
      const sessionId = asText(item && item.sessionId) || asText(cursor.sessionId);
      return {
        ...cursor,
        ...(sessionId !== '' ? { sessionId } : {}),
        messages: Array.isArray(item && item.messages) ? item.messages : [],
      };
    });
  } else {
    const cursor = asObject(respCursors[0]) || {};
    const sessionId = asText(resp.sessionId) || asText(cursor.sessionId);
    incoming = [
      {
        ...cursor,
        ...(sessionId !== '' ? { sessionId } : {}),
        messages: Array.isArray(resp.messages) ? resp.messages : [],
      },
    ];
  }
  return {
    ...prev,
    waitId,
    kind: isBatch ? 'wait-batch' : 'wait',
    receiptStatus: asText(resp.receiptStatus) || prev.receiptStatus,
    exitReason: typeof resp.exitReason === 'string' ? resp.exitReason : prev.exitReason,
    targetCursors: respCursors.length > 0 ? respCursors : (Array.isArray(prev.targetCursors) ? prev.targetCursors : []),
    observability: asObject(resp.observability) || prev.observability,
    mergedTargets: mergeTargetLists(prevMerged, incoming),
    latestSnapshot: resp,
  };
}

/* ------------------------------------------------------------------ *
 * Merged payload construction
 * ------------------------------------------------------------------ */

function findSnapshotResult(results, target) {
  if (!Array.isArray(results)) return null;
  const sessionId = asText(target && target.sessionId);
  if (sessionId !== '') {
    const bySession = results.find((item) => item && asText(item.sessionId) === sessionId);
    if (bySession) return bySession;
  }
  const chunkId = asText(target && target.chunkId);
  if (chunkId !== '') {
    const byChunk = results.find((item) => item && asText(item.chunkId) === chunkId);
    if (byChunk) return byChunk;
  }
  return null;
}

function buildObservability(receipt, waitId) {
  const base = asObject(receipt && receipt.observability) || {};
  const merged = { ...base, hookContinued: true };
  if (asText(merged.waitId) === '' && waitId !== '') merged.waitId = waitId;
  return merged;
}

function resolvePayloadWaitId(receipt, latest, waitId) {
  return waitId || normalizeWaitId(receipt && receipt.waitId) || normalizeWaitId(latest && latest.waitId);
}

function summarizeBatchResults(results) {
  const list = Array.isArray(results) ? results : [];
  const summary = {
    total: list.length,
    completed: 0,
    stillRunning: 0,
    failed: 0,
    stalled: 0,
    waitingForUser: 0,
  };
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.failed === true || item.ok === false) {
      summary.failed += 1;
      continue;
    }
    if (item.blockedOnUserQuestion === true || item.status === 'waiting_for_user') {
      summary.waitingForUser += 1;
      continue;
    }
    if (item.replyReceived === true) {
      summary.completed += 1;
      continue;
    }
    if (item.status === 'incomplete') {
      summary.failed += 1;
      continue;
    }
    if (item.stalled === true) {
      summary.stalled += 1;
      continue;
    }
    if (item.running === true) {
      summary.stillRunning += 1;
      continue;
    }
    summary.failed += 1;
  }
  return summary;
}

export function buildMergedSinglePayload(receipt, waitId) {
  const prev = asObject(receipt) || {};
  const latest = asObject(prev.latestSnapshot) || {};
  const initial = asObject(prev.initialSnapshot) || {};
  const mergedTarget = Array.isArray(prev.mergedTargets) ? prev.mergedTargets[0] : null;
  const messages = mergeMessages(
    mergeMessages(
      Array.isArray(initial.messages) ? initial.messages : [],
      mergedTarget && Array.isArray(mergedTarget.messages) ? mergedTarget.messages : [],
    ),
    Array.isArray(latest.messages) ? latest.messages : [],
  );
  return {
    ...latest,
    messages,
    waitId: resolvePayloadWaitId(prev, latest, waitId),
    receiptStatus: prev.receiptStatus ?? latest.receiptStatus,
    exitReason: prev.exitReason ?? latest.exitReason,
    targetCursors: Array.isArray(prev.targetCursors)
      ? prev.targetCursors
      : Array.isArray(latest.targetCursors)
        ? latest.targetCursors
        : [],
    observability: buildObservability(prev, waitId),
    hookContinued: true,
  };
}

export function buildMergedBatchPayload(receipt, waitId) {
  const prev = asObject(receipt) || {};
  const latest = asObject(prev.latestSnapshot) || {};
  const initial = asObject(prev.initialSnapshot) || {};
  const latestResults = Array.isArray(latest.results) ? latest.results : [];
  const initialResults = Array.isArray(initial.results) ? initial.results : [];
  const mergedTargets = Array.isArray(prev.mergedTargets) ? prev.mergedTargets : [];

  const results = mergedTargets.map((target) => {
    const safeTarget = asObject(target) || {};
    const fromInitial = findSnapshotResult(initialResults, safeTarget) || {};
    const fromLatest = findSnapshotResult(latestResults, safeTarget) || {};
    const messages = mergeMessages(
      mergeMessages(
        Array.isArray(fromInitial.messages) ? fromInitial.messages : [],
        Array.isArray(safeTarget.messages) ? safeTarget.messages : [],
      ),
      Array.isArray(fromLatest.messages) ? fromLatest.messages : [],
    );
    return {
      ...fromInitial,
      ...fromLatest,
      ...safeTarget,
      messages,
    };
  });
  const finalResults = results.length > 0 ? results : latestResults;
  return {
    ...latest,
    results: finalResults,
    summary: summarizeBatchResults(finalResults),
    waitId: resolvePayloadWaitId(prev, latest, waitId),
    receiptStatus: prev.receiptStatus ?? latest.receiptStatus,
    exitReason: prev.exitReason ?? latest.exitReason,
    targetCursors: Array.isArray(prev.targetCursors)
      ? prev.targetCursors
      : Array.isArray(latest.targetCursors)
        ? latest.targetCursors
        : [],
    observability: buildObservability(prev, waitId),
    hookContinued: true,
  };
}

/* ------------------------------------------------------------------ *
 * Core entry (exported for tests)
 * ------------------------------------------------------------------ */

/**
 * @param {{toolCall?: {name?: string, args?: Record<string, unknown>}, error?: unknown}} input
 * @param {{env?: Record<string, string | undefined>, callBridge?: Function, now?: () => number}} [options]
 * @returns {Promise<Record<string, unknown>>} `{}` or `{overwriteResult: string}`
 */
export async function runPostToolUse(input, options = {}) {
  const opts = asObject(options) || {};
  const env = opts.env || process.env;
  const callBridgeImpl = typeof opts.callBridge === 'function' ? opts.callBridge : callBridge;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;

  const config = readWaitContinueConfig(env);
  if (!config.enabled) return {};

  const source = asObject(input) || {};
  if (isNonEmptyError(source.error)) return {};

  const matched = matchWaitTool(source.toolCall);
  if (!matched) return {};

  const context = extractWaitContext(source.toolCall, matched);
  const waitId = context.waitId;
  if (waitId === '') return {};

  const effectiveArgs = asObject(context.effectiveArgs) || {};
  const startedAt = now();
  const deadlineMs = startedAt + config.deadlineSec * 1000;

  let currentReceipt = await readWaitReceipt(waitId, {
    env,
    timeoutMs: config.receiptTimeoutMs,
    callBridgeImpl,
  });
  if (!currentReceipt || currentReceipt.receiptStatus !== 'still_running_budget') return {};

  let completedContinues = 0;

  for (let round = 0; round < config.maxContinues; round += 1) {
    if (!currentReceipt || currentReceipt.receiptStatus !== 'still_running_budget') break;
    const remainingSec = (deadlineMs - now()) / 1000;
    if (!(remainingSec > config.marginSec)) break;

    const sliceSec = Math.max(1, Math.min(config.sliceSec, Math.floor(remainingSec - config.marginSec)));
    const httpMs = Math.min(
      Math.max(5_000, (sliceSec + 15) * 1000),
      Math.max(2_000, deadlineMs - now()),
    );

    const isBatch =
      (Array.isArray(effectiveArgs.targets) && effectiveArgs.targets.length > 0) ||
      currentReceipt.kind === 'wait-batch';

    let route;
    let body;
    if (isBatch) {
      const built = buildBatchContinuationBody(effectiveArgs, currentReceipt, waitId, sliceSec);
      if (built.targets.length === 0) break;
      route = '/bridge/wait-batch';
      body = built.body;
    } else {
      route = '/bridge/wait';
      body = buildSingleContinuationBody(effectiveArgs, currentReceipt, waitId, sliceSec);
    }

    let response;
    try {
      response = await callBridgeImpl(route, {
        scope: 'read',
        method: 'POST',
        body,
        timeoutMs: httpMs,
        env,
      });
    } catch {
      break;
    }
    if (!response || typeof response !== 'object' || response.ok === false) break;

    completedContinues += 1;
    const refreshed = await readWaitReceipt(waitId, {
      env,
      timeoutMs: config.receiptTimeoutMs,
      callBridgeImpl,
    });
    if (refreshed) {
      currentReceipt = refreshed;
    } else {
      // 回执重读失败时用本次 wait 响应回退，保留已收到的消息。
      currentReceipt = synthesizeReceipt(currentReceipt, response, isBatch, waitId);
    }
  }

  if (completedContinues === 0) return {};

  const finalIsBatch =
    currentReceipt.kind === 'wait-batch' ||
    (Array.isArray(effectiveArgs.targets) && effectiveArgs.targets.length > 0);
  const mergedPayload = finalIsBatch
    ? buildMergedBatchPayload(currentReceipt, waitId)
    : buildMergedSinglePayload(currentReceipt, waitId);
  return { overwriteResult: JSON.stringify(mergedPayload) };
}

/* ------------------------------------------------------------------ *
 * CLI entry
 * ------------------------------------------------------------------ */

async function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let result = {};
  try {
    result = await runPostToolUse(input, { env: process.env });
  } catch {
    result = {};
  }
  process.stdout.write(`${JSON.stringify(result || {})}\n`);
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch(() => {
    try {
      process.stdout.write('{}\n');
    } catch {
      /* stdout already gone */
    }
  });
}
