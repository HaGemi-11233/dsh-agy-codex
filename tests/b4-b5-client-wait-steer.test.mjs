/**
 * Batch B-4 / B-5 acceptance:
 *   - Codex fragment payload budget is strictly below its HTTP transport budget.
 *   - AGY codex_wait locks one absolute deadline, never extends on empty balance.
 *   - hook-post stops continuation (keeping jobId/waitId) when the 200-entry
 *     shared state evicted its deadline and no pass-through deadline exists.
 *   - Session-scoped Steer interrupts conversation A while conversation B keeps
 *     waiting; a consumed signal is not replayed after a restart/repeated read.
 *
 * Isolated temporary directories only; no child_process.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyWaitFragmentBudget,
  resolveWaitDeadlineAt,
  resolveWaitFragmentBudget,
  WAIT_TOTAL_BUDGET_MS,
  WAIT_TRANSPORT_MARGIN_MS,
} from '../clients/codex-plugin/bin/lib/wait-timeout.mjs';
import {
  consumeSteerInterruptSignal,
  readSteerInterruptSignal,
  runPostToolUse,
} from '../clients/agy-plugin/bin/hook-post-tool-use.mjs';
import {
  recordWaitDeadlineState,
} from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import { dispatchTool } from '../clients/agy-plugin/bin/tri-agy-mcp.mjs';
import { resetBridgeClientStateForTests } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Loopback bridge for the AGY thin client. Returns recorded requests and a
 * throwaway discovery file; restores every env var it touches.
 */
async function startMockBridge(t, handler, extraEnv = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const route = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const body = req.method === 'POST' ? await readRequestBody(req) : null;
    const recorded = { route, method: req.method, body };
    requests.push(recorded);
    let result;
    try {
      result = await handler(recorded);
    } catch (error) {
      result = { ok: false, error: error && error.message ? error.message : String(error) };
    }
    const status = result && typeof result.status === 'number' ? result.status : 200;
    const payload = result && result.body !== undefined ? result.body : result;
    const text = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text)),
    });
    res.end(text);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const dir = tempDir(t, 'dsh-b4-bridge-');
  const discoveryFile = path.join(dir, 'dsh-agy-client.json');
  writeJson(discoveryFile, {
    clientId: 'agy',
    bootId: 'b4-test-boot',
    hookSecret: 'h'.repeat(64),
    host: '127.0.0.1',
    port: server.address().port,
    readSecret: 'r'.repeat(64),
    consultSecret: 'c'.repeat(64),
    execSecret: 'e'.repeat(64),
  });
  const signalFile = path.join(dir, 'steer-interrupt.json');
  const previous = {
    DSH_AGY_CLIENT_FILE: process.env.DSH_AGY_CLIENT_FILE,
    DSH_BRIDGE_STEER_SIGNAL_FILE: process.env.DSH_BRIDGE_STEER_SIGNAL_FILE,
    DSH_BRIDGE_STEER_CHECK: process.env.DSH_BRIDGE_STEER_CHECK,
    DSH_BRIDGE_HOOK_STEER_CHECK: process.env.DSH_BRIDGE_HOOK_STEER_CHECK,
  };
  process.env.DSH_AGY_CLIENT_FILE = discoveryFile;
  process.env.DSH_BRIDGE_STEER_SIGNAL_FILE = signalFile;
  delete process.env.DSH_BRIDGE_STEER_CHECK;
  delete process.env.DSH_BRIDGE_HOOK_STEER_CHECK;
  for (const [key, value] of Object.entries(extraEnv)) process.env[key] = value;
  resetBridgeClientStateForTests();
  t.after(() => {
    resetBridgeClientStateForTests();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { requests, signalFile, dir, discoveryFile };
}

function lazyWaitCall(args = {}, toolName = 'dsh_wait') {
  return {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: toolName,
      Arguments: { ...args },
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. Codex fragment budget < HTTP transport budget
 * ------------------------------------------------------------------ */

test('Codex fragment planner keeps payload strictly under the HTTP transport budget', () => {
  assert.equal(WAIT_TOTAL_BUDGET_MS, 240_000);
  assert.equal(WAIT_TRANSPORT_MARGIN_MS, 15_000);

  const startingNow = 1_000_000;
  const locked = resolveWaitDeadlineAt({
    nowMs: startingNow,
    totalBudgetMs: WAIT_TOTAL_BUDGET_MS,
    deadlineAtMs: startingNow + 900_000,
  });
  assert.equal(locked.deadlineAtMs, startingNow + WAIT_TOTAL_BUDGET_MS, 'an incoming deadline can only shorten');

  const tight = resolveWaitDeadlineAt({
    nowMs: startingNow,
    totalBudgetMs: WAIT_TOTAL_BUDGET_MS,
    deadlineAtMs: startingNow + 90_000,
  });
  assert.equal(tight.deadlineAtMs, startingNow + 90_000, 'an earlier deadline must be adopted');

  // A 270s server payload request with 240s left must be cut to 225s: the
  // remaining 15s is reserved for HTTP delivery, never borrowed.
  const first = resolveWaitFragmentBudget({
    remainingMs: 240_000,
    requestedPayloadMs: 270_000,
  });
  assert.equal(first.feasible, true);
  assert.equal(first.transportMs, 240_000);
  assert.equal(first.payloadMs, 225_000, '240s - 15s margin');
  assert.ok(first.payloadMs < first.transportMs);
  assert.ok(first.transportMs - first.payloadMs >= WAIT_TRANSPORT_MARGIN_MS);

  const applied = applyWaitFragmentBudget(
    { timeoutMs: 270_000, timeoutSec: 270, stallTimeoutMs: 270_000 },
    first,
  );
  assert.equal(applied.payload.timeoutMs, 225_000);
  assert.equal(applied.payload.timeoutSec, 225);
  assert.ok(applied.payload.stallTimeoutMs <= applied.payload.timeoutMs);
  assert.equal(applied.httpMs, 240_000, 'HTTP transport remains the fragment ceiling');

  // Simulate fragment consumption without ever extending the locked deadline.
  let cursor = startingNow;
  let rounds = 0;
  for (;;) {
    const fragment = resolveWaitFragmentBudget({
      remainingMs: locked.deadlineAtMs - cursor,
      requestedPayloadMs: 270_000,
    });
    if (!fragment.feasible) break;
    assert.ok(fragment.payloadMs > 0);
    assert.ok(fragment.transportMs - fragment.payloadMs >= WAIT_TRANSPORT_MARGIN_MS);
    cursor += fragment.transportMs;
    rounds += 1;
    assert.ok(rounds < 10, 'must converge');
  }
  assert.ok(rounds >= 1);
  assert.equal(cursor, locked.deadlineAtMs, 'fragment transport budget sums exactly to the locked deadline');

  // Empty balance: no fragment is feasible and the deadline is not re-raised.
  const empty = resolveWaitFragmentBudget({ remainingMs: 0, requestedPayloadMs: 180_000 });
  assert.equal(empty.feasible, false);
  assert.equal(empty.payloadMs, 0);
  assert.equal(empty.transportMs, 0);
  const nearlyEmpty = resolveWaitFragmentBudget({
    remainingMs: WAIT_TRANSPORT_MARGIN_MS - 1,
    requestedPayloadMs: 180_000,
  });
  assert.equal(nearlyEmpty.feasible, false);

  // The Codex continuation loop must actually consume the shared planner.
  const source = fs.readFileSync(
    path.join(REPO_ROOT, 'clients/codex-plugin/bin/tri-codex-mcp.mjs'),
    'utf8',
  );
  assert.match(source, /resolveWaitFragmentBudget/);
  assert.match(source, /resolveWaitDeadlineAt/);
  assert.doesNotMatch(
    source,
    /const deadline = Date\.now\(\) \+ CLIENT_WAIT_TOTAL_BUDGET_MS/,
    'a fresh per-call deadline would widen the total budget',
  );
});

/* ------------------------------------------------------------------ *
 * 2. AGY codex_wait locks the absolute total deadline
 * ------------------------------------------------------------------ */

test('AGY codex_wait locks deadlineAtMs, sums fragments within it, and never raises an empty balance', async (t) => {
  const bridge = await startMockBridge(t, async ({ route, body }) => {
    // A small delay prevents a zero-cost tight loop while still returning well
    // before the caller's deadline.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (route !== '/bridge/peer/codex/wait') {
      return { ok: false, error: `unexpected route ${route}` };
    }
    return {
      ok: true,
      provider: 'codex',
      jobId: body && body.jobId,
      waitStatus: 'timeout',
      taskStatus: 'running',
    };
  });

  const startedAt = Date.now();
  const deadlineAtMs = startedAt + 400;
  const result = await dispatchTool('codex_wait', {
    jobId: 'job-b4-deadline',
    timeoutMs: 210_000,
    deadlineAtMs,
    conversationId: 'conv-b4',
  });

  assert.notEqual(result.isError, true);
  const out = result.structuredContent;
  assert.equal(out.waitStatus, 'timeout');
  assert.equal(out.deadlineAtMs, deadlineAtMs, 'the response reports the locked absolute deadline');
  assert.equal(out.backgroundRunning, true, 'a timeout names the still-running background task');
  assert.equal(out.jobId, 'job-b4-deadline');

  assert.ok(bridge.requests.length >= 1, 'at least one wait fragment was issued');
  for (const request of bridge.requests) {
    assert.equal(request.route, '/bridge/peer/codex/wait');
    assert.equal(Object.hasOwn(request.body, 'deadlineAtMs'), false, 'control field must not leak');
    assert.equal(Object.hasOwn(request.body, 'conversationId'), false, 'control field must not leak');
    assert.ok(
      Number(request.body.timeoutMs) <= deadlineAtMs - startedAt,
      `fragment ${request.body.timeoutMs}ms must fit the locked budget`,
    );
    assert.ok(Number(request.body.timeoutMs) < 240_000);
  }
  assert.ok(Date.now() - startedAt < 2_500, 'no fragment may outlive the locked deadline by a fresh 240s window');

  // Balance already zero: return immediately with the passed absolute deadline
  // instead of starting a new wait or bumping the deadline to now + 240s.
  const callsBefore = bridge.requests.length;
  const expiredDeadline = Date.now() - 5;
  const expired = await dispatchTool('codex_wait', {
    jobId: 'job-b4-expired',
    timeoutMs: 210_000,
    deadlineAtMs: expiredDeadline,
  });
  assert.equal(expired.structuredContent.waitStatus, 'timeout');
  assert.equal(expired.structuredContent.deadlineAtMs, expiredDeadline, 'empty balance must not be raised');
  assert.equal(expired.structuredContent.backgroundRunning, true);
  assert.equal(bridge.requests.length, callsBefore, 'no HTTP call when the balance is already zero');

  // dsh_wait also respects the passed absolute deadline and strips control fields.
  const dshDeadline = Date.now() + 5_000;
  await dispatchTool('dsh_wait', {
    sessionId: 'session-b4',
    timeoutSec: 240,
    deadlineAtMs: dshDeadline,
    conversationId: 'conv-b4',
  });
  const waitRequest = bridge.requests
    .slice(callsBefore)
    .find((request) => request.route === '/bridge/wait');
  assert.ok(waitRequest, 'dsh_wait reached the bridge');
  assert.ok(Number(waitRequest.body.timeoutMs) <= 5_000, 'dsh_wait is clamped to the remaining deadline');
  assert.equal(Object.hasOwn(waitRequest.body, 'deadlineAtMs'), false);
  assert.equal(Object.hasOwn(waitRequest.body, 'conversationId'), false);
});

/* ------------------------------------------------------------------ *
 * 3. 201-entry eviction: stop continuation, keep the handle, no widening
 * ------------------------------------------------------------------ */

function seedWaitState(statePath, { count = 201, base, toolName, prefix }) {
  const env = { DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: statePath };
  for (let index = 0; index < count; index += 1) {
    const startedAt = base + index * 1_000;
    recordWaitDeadlineState(
      `${prefix}${String(index).padStart(3, '0')}`,
      {
        cacheDeadlineAt: startedAt + 270_000,
        deadlineAtMs: startedAt + 270_000,
        startedAt,
        toolName,
        conversationId: 'conv-evict',
      },
      env,
      { now: () => startedAt },
    );
  }
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

test('hook-post stops continuing after the 201-entry state eviction and preserves waitId/jobId', async (t) => {
  const dir = tempDir(t, 'dsh-b4-evict-');
  const base = 1_750_000_000_000;

  // dsh_wait: the oldest of 201 entries is evicted.
  const dshStatePath = path.join(dir, 'wait-deadline-dsh.json');
  const dshState = seedWaitState(dshStatePath, {
    base,
    count: 201,
    toolName: 'dsh_wait',
    prefix: 'wrc_evict_',
  });
  assert.equal(dshState['wrc_evict_000'], undefined, 'oldest entry must be evicted');
  assert.ok(dshState['wrc_evict_200'], 'newest entry must remain');
  assert.equal(Object.keys(dshState).length, 200);

  let dshBridgeCalls = 0;
  const dshResult = await runPostToolUse(
    {
      toolCall: lazyWaitCall({
        waitId: 'wrc_evict_000',
        sessionId: 'session-evicted',
        // Deliberately no deadlineAtMs: this models a request without the
        // pass-through deadline, where the state entry was the only source.
      }),
    },
    {
      env: {
        DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: dshStatePath,
        DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer-dsh.json'),
      },
      now: () => base + 500_000,
      callBridge: async () => {
        dshBridgeCalls += 1;
        return { ok: true };
      },
    },
  );
  assert.equal(dshBridgeCalls, 0, 'no receipt/wait request after the deadline source was lost');
  const dshPayload = JSON.parse(dshResult.overwriteResult);
  assert.equal(dshPayload.waitId, 'wrc_evict_000', 'waitId handle is preserved');
  assert.equal(dshPayload.waitStatus, 'timeout');
  assert.equal(dshPayload.deadlineMissing, true);
  assert.equal(dshPayload._hookContinue.stoppedReason, 'deadline_missing');
  assert.equal(dshPayload._hookContinue.hookContinued, false);
  assert.equal(dshPayload.deadlineAtMs, undefined, 'no new future deadline may be synthesized');

  // codex_wait: same eviction rule, but the preserved handle is jobId.
  const codexStatePath = path.join(dir, 'wait-deadline-codex.json');
  const codexState = seedWaitState(codexStatePath, {
    base,
    count: 201,
    toolName: 'codex_wait',
    prefix: 'codex_wait:job-evict_',
  });
  assert.equal(codexState['codex_wait:job-evict_000'], undefined);

  let codexBridgeCalls = 0;
  const codexResult = await runPostToolUse(
    {
      toolCall: lazyWaitCall({ jobId: 'job-evict_000' }, 'codex_wait'),
      result: {
        structuredContent: {
          ok: true,
          waitStatus: 'timeout',
          taskStatus: 'running',
          jobId: 'job-evict_000',
        },
      },
    },
    {
      env: {
        DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: codexStatePath,
        DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer-codex.json'),
      },
      now: () => base + 500_000,
      callBridge: async () => {
        codexBridgeCalls += 1;
        return { ok: true };
      },
    },
  );
  assert.equal(codexBridgeCalls, 0, 'no status/wait request after the deadline source was lost');
  const codexPayload = JSON.parse(codexResult.overwriteResult);
  assert.equal(codexPayload.jobId, 'job-evict_000', 'jobId handle is preserved');
  assert.equal(codexPayload.waitStatus, 'timeout');
  assert.equal(codexPayload.deadlineMissing, true);
  assert.equal(codexPayload._hookContinue.stoppedReason, 'deadline_missing');
  assert.equal(codexPayload._hookContinue.hookContinued, false);
  assert.equal(codexPayload.deadlineAtMs, undefined, 'no re-computed future deadline');
});

/* ------------------------------------------------------------------ *
 * 4. Session-scoped Steer + no replay after restart
 * ------------------------------------------------------------------ */

function makeLoopBridge() {
  const calls = [];
  const callBridge = async (route, options) => {
    calls.push({ route, body: options && options.body });
    if (route === '/bridge/wait/receipt') {
      const waitId = options.body.waitId;
      return {
        ok: true,
        receipt: {
          waitId,
          receiptStatus: 'still_running_budget',
          kind: 'wait',
          targetCursors: [{ waitId, running: true, nextSeq: 0, sessionId: 'session' }],
          observability: {},
          latestSnapshot: {
            waitId,
            status: 'still_running',
            running: true,
            messages: [],
          },
        },
      };
    }
    if (route === '/bridge/wait' || route === '/bridge/wait-batch') {
      return {
        ok: true,
        waitId: options.body.waitId,
        status: 'still_running',
        running: true,
        receiptStatus: 'still_running_budget',
        messages: [],
        targetCursors: [{ waitId: options.body.waitId, running: true, nextSeq: 0 }],
      };
    }
    throw new Error(`unexpected route ${route}`);
  };
  return { calls, callBridge };
}

test('session-scoped Steer interrupts only conversation A, and a consumed signal is never replayed', async (t) => {
  const dir = tempDir(t, 'dsh-b5-steer-');
  const signalFile = path.join(dir, 'steer-interrupt.json');
  const stateFile = path.join(dir, 'wait-deadline-state.json');
  const nowMs = 1_760_000_000_000;
  const env = {
    DSH_BRIDGE_STEER_SIGNAL_FILE: signalFile,
    DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: stateFile,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '2',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '1',
  };
  writeJson(signalFile, {
    timestamp: nowMs + 1,
    scope: 'session',
    conversationId: 'conv-A',
    reason: 'user steered conversation A',
  });

  const callA = lazyWaitCall({
    waitId: 'wrc_A',
    sessionId: 'session-A',
    conversationId: 'conv-A',
    deadlineAtMs: nowMs + 60_000,
  });
  const callB = lazyWaitCall({
    waitId: 'wrc_B',
    sessionId: 'session-B',
    conversationId: 'conv-B',
    deadlineAtMs: nowMs + 60_000,
  });

  const bridgeA1 = makeLoopBridge();
  const bridgeB = makeLoopBridge();
  const [resultA1, resultB] = await Promise.all([
    runPostToolUse(
      { toolCall: callA },
      { env, now: () => nowMs, callBridge: bridgeA1.callBridge },
    ),
    runPostToolUse(
      { toolCall: callB },
      { env, now: () => nowMs, callBridge: bridgeB.callBridge },
    ),
  ]);

  const payloadA1 = JSON.parse(resultA1.overwriteResult);
  assert.equal(payloadA1.waitStatus, 'steer_interrupted');
  assert.equal(payloadA1.steerInterrupted, true);
  assert.equal(payloadA1.waitId, 'wrc_A', 'A keeps its wait handle');
  assert.equal(payloadA1._hookContinue.stoppedReason, 'user_steer_interrupt');

  const payloadB = JSON.parse(resultB.overwriteResult);
  assert.notEqual(payloadB.waitStatus, 'steer_interrupted', 'B must not be interrupted');
  assert.notEqual(payloadB.steerInterrupted, true);
  assert.equal(payloadB.hookContinued, true, 'B continues its own wait');
  assert.ok(
    bridgeB.calls.some((call) => call.route === '/bridge/wait'),
    'B performed its wait fragments',
  );

  // Repeated read / simulated restart of the same wait: the signal was already
  // consumed and must not interrupt again.
  const bridgeA2 = makeLoopBridge();
  const resultA2 = await runPostToolUse(
    { toolCall: callA },
    { env, now: () => nowMs, callBridge: bridgeA2.callBridge },
  );
  const payloadA2 = JSON.parse(resultA2.overwriteResult);
  assert.notEqual(payloadA2.waitStatus, 'steer_interrupted', 'a consumed signal must not replay');
  assert.notEqual(payloadA2.steerInterrupted, true);
  assert.ok(
    bridgeA2.calls.some((call) => call.route === '/bridge/wait'),
    'after replay prevention A resumes waiting',
  );

  // Direct scope matching: session signal ignores B, explicit global stops B.
  writeJson(signalFile, {
    timestamp: nowMs + 2,
    scope: 'session',
    conversationId: 'conv-A',
  });
  assert.equal(
    readSteerInterruptSignal(signalFile, nowMs, { conversationId: 'conv-A', waitId: 'wrc_X' }),
    true,
  );
  assert.equal(
    readSteerInterruptSignal(signalFile, nowMs, { conversationId: 'conv-B', waitId: 'wrc_Y' }),
    false,
  );
  writeJson(signalFile, { timestamp: nowMs + 2, scope: 'global' });
  assert.equal(
    readSteerInterruptSignal(signalFile, nowMs, { conversationId: 'conv-B', waitId: 'wrc_Y' }),
    true,
    'an explicit global marker stops every conversation',
  );

  // Boot-scoped and timestamp replay protection.
  writeJson(signalFile, {
    timestamp: nowMs + 3,
    scope: 'session',
    conversationId: 'conv-A',
    bootId: 'previous-boot',
  });
  assert.equal(
    readSteerInterruptSignal(signalFile, nowMs, {
      conversationId: 'conv-A',
      waitId: 'wrc_Z',
      bootId: 'restarted-boot',
    }),
    false,
    'a signal from a previous bridge boot is ignored',
  );
  writeJson(signalFile, { timestamp: nowMs - 10, scope: 'global' });
  assert.equal(
    readSteerInterruptSignal(signalFile, nowMs, { conversationId: 'conv-A', waitId: 'wrc_Z' }),
    false,
    'a signal older than the wait start is ignored',
  );

  // Consumption records include the bootId and prevent a second read.
  writeJson(signalFile, {
    timestamp: nowMs + 4,
    scope: 'session',
    conversationId: 'conv-A',
  });
  const consumeContext = {
    conversationId: 'conv-A',
    waitId: 'wrc_consume',
    bootId: 'boot-consume',
  };
  assert.equal(consumeSteerInterruptSignal(signalFile, nowMs, consumeContext), true);
  assert.equal(consumeSteerInterruptSignal(signalFile, nowMs, consumeContext), false);
  const ledger = JSON.parse(fs.readFileSync(`${signalFile}.consumed.json`, 'utf8'));
  const record = Object.values(ledger).find((entry) => entry && entry.waitId === 'wrc_consume');
  assert.ok(record, 'consumed ledger must record the wait');
  assert.equal(record.bootId, 'boot-consume');
  assert.equal(record.consumed, true);
  assert.equal(typeof record.consumedAt, 'number');
});
