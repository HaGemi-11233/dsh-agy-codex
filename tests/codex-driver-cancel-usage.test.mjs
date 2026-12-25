/**
 * P0 [401] / P1 [402] regression tests for the Codex driver:
 *   - AbortSignal / cancel propagation from JobRuntime to the driver;
 *   - child PID registration, process-tree termination and exit confirmation;
 *   - per-attempt token usage accounting with cumulative/repeated event dedupe.
 *
 * Uses only injected fake child processes and injected process-tree kill /
 * liveness probes. No real codex binary or OS process is touched.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { CodexDriver } from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';
import { createJobRuntime } from '../dsh-plugin/lib/core/job-runtime.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cancel-usage-'));
const workspaceRoot = path.join(sandboxRoot, 'repo');
fs.mkdirSync(path.join(workspaceRoot, '.git'), { recursive: true });

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.stdin = {
      on() {},
      write() {
        return true;
      },
      end() {},
    };
  }

  kill() {
    this.killed = true;
  }
}

function emitLine(child, event) {
  child.stdout.emit('data', `${JSON.stringify(event)}\n`);
}

function emitStderr(child, text) {
  child.stderr.emit('data', text);
}

function tokenCountPayload(info) {
  return { type: 'event_msg', payload: { type: 'token_count', info } };
}

function usageSnapshot(input, cached, output, reasoning) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
  };
}

function makeDriver({ spawnFn, killTree, isProcessAlive, ledger, deltaLedger, transport, transportMode = 'exec' } = {}) {
  return new CodexDriver({
    allowedWorkspaces: [workspaceRoot],
    probeFn: () => ({
      available: true,
      provider: 'codex',
      binPath: '/fake/codex',
      version: 'test',
    }),
    spawnFn,
    ...(killTree ? { killTree } : {}),
    isProcessAlive: isProcessAlive || (() => false),
    ledger,
    deltaLedger,
    ...(transport ? { transport } : {}),
    ...(transportMode ? { transportMode } : {}),
    heartbeatIntervalMs: 0,
    timeoutSec: 10,
    terminationGraceMs: 10,
    terminationConfirmTimeoutMs: 200,
  });
}

function emptyState() {
  return {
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
    _lastCumulativeUsage: null,
    _lastDeltaSignature: null,
  };
}

test('cancel：signal 传透、启动即登记 PID、杀进程树并确认退出', async () => {
  const child = new FakeChild(43210);
  const registered = [];
  const killCalls = [];
  let spawnCount = 0;
  const driver = makeDriver({
    spawnFn: () => {
      spawnCount += 1;
      return child;
    },
    killTree: (pid, options) => {
      killCalls.push({ pid, ...options });
      if (options.force !== true) {
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      }
      return { ok: true, pid, method: options.force ? 'SIGKILL' : 'taskkill' };
    },
  });

  const controller = new AbortController();
  const running = driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'cancel me',
    sandboxMode: 'read-only',
    signal: controller.signal,
    registerPid: (pid) => {
      registered.push(pid);
      return { ok: true, pid };
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(registered, [43210], 'child PID must be registered right after spawn');
  controller.abort('user_cancel');

  const result = await running;
  assert.equal(spawnCount, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANCELLED');
  assert.equal(result.cancelled, true);
  assert.equal(result.cancelReason, 'user_cancel');
  assert.equal(result.attempts, 1, 'cancelled turns must not be retried');
  assert.match(String(result.error), /cancelled/i);
  assert.ok(killCalls.length >= 1, 'cancel must request process-tree termination');
  assert.equal(killCalls[0].pid, 43210);
  assert.equal(killCalls[0].force, false);
  assert.equal(result.termination.pid, 43210);
  assert.equal(result.termination.registered, true);
  assert.equal(result.termination.registeredOk, true);
  assert.equal(result.termination.requested, true);
  assert.equal(result.termination.killRequested, true);
  assert.equal(result.termination.killAttempts, 1);
  assert.equal(result.termination.treeKilled, true);
  assert.equal(result.termination.exited, true);
  assert.equal(result.termination.confirmed, true);
  assert.equal(result.cancelConfirmed, true);
});

test('cancel：已 abort 的 signal 不启动子进程，直接返回 CANCELLED', async () => {
  let spawnCount = 0;
  const driver = makeDriver({
    spawnFn: () => {
      spawnCount += 1;
      return new FakeChild(43211);
    },
  });
  const controller = new AbortController();
  controller.abort('pre_aborted');

  const result = await driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'never spawn',
    sandboxMode: 'read-only',
    signal: controller.signal,
  });

  assert.equal(spawnCount, 0);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANCELLED');
  assert.equal(result.cancelled, true);
  assert.equal(result.attempts, 0);
  assert.equal(result.termination.confirmed, true);
});

test('JobRuntime cancel 将 ctx.signal/registerPid 传到 CodexDriver 并清理进程树', async () => {
  const jobsRoot = path.join(sandboxRoot, 'jobs');
  const killPidCalls = [];
  const killTreeCalls = [];
  const runtime = createJobRuntime({
    jobsRoot,
    bootId: 'boot-cancel-driver',
    killPid: (pid) => {
      killPidCalls.push(pid);
      return { ok: true, pid, method: 'stub' };
    },
  });

  const child = new FakeChild(43212);
  let turnResult = null;
  let resolveTurn = null;
  const turnDone = new Promise((resolve) => {
    resolveTurn = resolve;
  });
  let resolveSpawned = null;
  const spawned = new Promise((resolve) => {
    resolveSpawned = resolve;
  });

  const driver = makeDriver({
    spawnFn: () => {
      resolveSpawned(child);
      return child;
    },
    killTree: (pid, options) => {
      killTreeCalls.push({ pid, ...options });
      if (options.force !== true) {
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      }
      return { ok: true, pid, method: options.force ? 'SIGKILL' : 'taskkill' };
    },
  });

  const job = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    sessionKey: 'sess-cancel-driver',
    requestId: 'req-cancel-driver',
    prompt: 'cancel via runtime',
    budgets: { executionTimeoutSec: 60, stallTimeoutSec: 0 },
    run: (jobCtx) =>
      driver
        .runTurn({
          cwd: workspaceRoot,
          prompt: 'cancel via runtime',
          sandboxMode: 'read-only',
          signal: jobCtx.signal,
          registerPid: jobCtx.registerPid,
        })
        .then((result) => {
          turnResult = result;
          resolveTurn(result);
          return result;
        }),
  });
  assert.equal(job.ok, true, JSON.stringify(job));

  await spawned;
  await new Promise((resolve) => setImmediate(resolve));

  const cancelled = runtime.cancelJob(job.jobId, { reason: 'user_cancel' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.job.status, 'cancelled');
  assert.deepEqual(killPidCalls, [43212], 'registered PID is terminated through the runtime killPid');
  assert.ok(killTreeCalls.length >= 1);
  assert.equal(killTreeCalls[0].pid, 43212);
  assert.equal(killTreeCalls[0].reason, 'user_cancel');

  const result = await turnDone;
  assert.equal(turnResult, result);
  assert.equal(result.code, 'CANCELLED');
  assert.equal(result.cancelled, true);
  assert.equal(result.cancelReason, 'user_cancel');
  assert.equal(result.termination.pid, 43212);
  assert.equal(result.termination.registered, true);
  assert.equal(result.termination.confirmed, true);
});

test('app-server 取消：未收到终态或进程退出确认时 driver 不伪造 cancelConfirmed', async () => {
  const seenSignals = [];
  const termination = {
    pid: 7777,
    registered: true,
    registeredOk: true,
    requested: true,
    killRequested: false,
    killAttempts: 1,
    treeKilled: false,
    exited: false,
    confirmed: false,
    escalated: false,
    method: 'turn/interrupt',
    error: null,
  };
  const transport = {
    kind: 'app-server',
    async executeTurn(request) {
      const signal = request.opts && request.opts.signal;
      seenSignals.push(signal);
      return await new Promise((resolve) => {
        const finish = () =>
          resolve({
            spawnError: null,
            timedOut: false,
            cancelled: true,
            cancelReason: 'user_cancel',
            termination,
            exitCode: null,
            signal: null,
            stderr: '',
            rawStdout: '',
            elapsedMs: 1,
            transportKind: 'app-server',
            accepted: true,
            fallbackEligible: false,
            acceptanceState: 'accepted',
            submitted: true,
            threadId: 'thr_cancel_1',
            turnId: 'turn_cancel_1',
            state: {
              text: '',
              messages: [],
              threadId: 'thr_cancel_1',
              turnId: 'turn_cancel_1',
              model: '',
              usage: null,
              tokenCountEventCount: 0,
              rateLimits: null,
              eventCount: 0,
              requestDeltas: [],
              toolCallsCount: 0,
              cancelled: true,
              cancelReason: 'user_cancel',
              cancelConfirmed: false,
              timedOut: false,
              lastError: '',
              accepted: true,
              fallbackEligible: false,
              acceptanceState: 'accepted',
              submitted: true,
              termination,
              _lastCumulativeUsage: null,
            },
          });
        if (!signal) return finish();
        if (signal.aborted) return finish();
        signal.addEventListener('abort', finish, { once: true });
      });
    },
    async steer() {
      return { ok: false, supported: true, code: 'NO_ACTIVE_TURN' };
    },
    async interrupt() {
      return { ok: true, supported: true, result: { ok: true } };
    },
    async close() {},
  };

  let driver;
  try {
    driver = makeDriver({ transport, transportMode: 'app-server' });
    const controller = new AbortController();
    const running = driver.runTurn({
      cwd: workspaceRoot,
      prompt: 'cancel without terminal notification',
      sandboxMode: 'read-only',
      signal: controller.signal,
    });
    const waitUntil = Date.now() + 1000;
    while (seenSignals.length === 0 && Date.now() < waitUntil) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(seenSignals.length, 1, 'transport must receive the cancel signal');
    controller.abort('user_cancel');
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CANCELLED');
    assert.equal(result.cancelled, true);
    assert.equal(result.cancelReason, 'user_cancel');
    assert.equal(result.cancelConfirmed, false, 'RPC ack without terminal/exit must not confirm cancel');
    assert.equal(result.termination.confirmed, false);
    assert.equal(result.termination.exited, false);
    assert.equal(seenSignals[0].aborted, true);
  } finally {
    if (driver) await driver.close();
  }
});

test('usage：累计型事件做差分，重复累计事件不重复记账', () => {
  const driver = new CodexDriver();
  const state = emptyState();

  const cumulative = (input, cached, output, reasoning) => ({
    total_token_usage: usageSnapshot(input, cached, output, reasoning),
    last_token_usage: usageSnapshot(input, cached, output, reasoning),
  });

  driver._ingestEvent(state, tokenCountPayload(cumulative(100, 40, 10, 2)));
  driver._ingestEvent(state, tokenCountPayload(cumulative(100, 40, 10, 2))); // duplicate
  driver._ingestEvent(
    state,
    tokenCountPayload({
      total_token_usage: usageSnapshot(160, 80, 25, 5),
    }),
  );
  driver._ingestEvent(
    state,
    tokenCountPayload({
      total_token_usage: usageSnapshot(160, 80, 25, 5), // duplicate cumulative
    }),
  );
  driver._ingestEvent(
    state,
    tokenCountPayload({
      total_token_usage: usageSnapshot(180, 90, 31, 6),
    }),
  );

  assert.equal(state.requestDeltas.length, 3);
  assert.deepEqual(
    state.requestDeltas.map((delta) => delta.requestSeq),
    [1, 2, 3],
  );
  assert.deepEqual(
    { ...state.requestDeltas[0], timestamp: 'T' },
    {
      requestSeq: 1,
      timestamp: 'T',
      inputTokens: 100,
      cachedInputTokens: 40,
      uncachedInputTokens: 60,
      reasoningOutputTokens: 2,
      outputTokens: 10,
    },
  );
  assert.deepEqual(
    { ...state.requestDeltas[1], timestamp: 'T' },
    {
      requestSeq: 2,
      timestamp: 'T',
      inputTokens: 60,
      cachedInputTokens: 40,
      uncachedInputTokens: 20,
      reasoningOutputTokens: 3,
      outputTokens: 15,
    },
  );
  assert.deepEqual(
    { ...state.requestDeltas[2], timestamp: 'T' },
    {
      requestSeq: 3,
      timestamp: 'T',
      inputTokens: 20,
      cachedInputTokens: 10,
      uncachedInputTokens: 10,
      reasoningOutputTokens: 1,
      outputTokens: 6,
    },
  );
  assert.deepEqual(state.usage, {
    inputTokens: 180,
    cachedInputTokens: 90,
    uncachedInputTokens: 90,
    reasoningOutputTokens: 6,
    outputTokens: 31,
  });

  // Repeated non-cumulative payloads must also be deduped.
  const repeated = emptyState();
  const completion = { type: 'turn.completed', usage: usageSnapshot(5, 1, 1, 0) };
  driver._ingestEvent(repeated, completion);
  driver._ingestEvent(repeated, completion);
  assert.equal(repeated.requestDeltas.length, 1);
  assert.equal(repeated.usage.inputTokens, 5);
  assert.equal(repeated.usage.outputTokens, 1);
});

test('usage：多 attempt 独立记账并按 attempt 区分账本事件', async () => {
  const ledgerEvents = [];
  const deltaRecords = [];
  let spawnCount = 0;
  const driver = makeDriver({
    ledger: {
      record(event) {
        ledgerEvents.push(event);
      },
      recordQuota() {},
    },
    deltaLedger: {
      recordRequestDelta(delta) {
        deltaRecords.push(delta);
      },
    },
    spawnFn: () => {
      spawnCount += 1;
      const attemptNumber = spawnCount;
      const child = new FakeChild(45000 + attemptNumber);
      setImmediate(() => {
        if (attemptNumber === 1) {
          const first = usageSnapshot(100, 40, 10, 2);
          emitLine(child, tokenCountPayload({ total_token_usage: first, last_token_usage: first }));
          emitLine(child, tokenCountPayload({ total_token_usage: first, last_token_usage: first }));
          emitLine(
            child,
            tokenCountPayload({
              total_token_usage: usageSnapshot(150, 60, 20, 4),
            }),
          );
          emitStderr(child, 'HTTP 502 Bad Gateway');
          child.emit('close', 1, null);
        } else {
          const usage = usageSnapshot(80, 20, 8, 1);
          emitLine(child, tokenCountPayload({ total_token_usage: usage }));
          emitLine(child, tokenCountPayload({ total_token_usage: usage }));
          emitLine(child, {
            type: 'item.completed',
            item: { type: 'agent_message', text: 'OK after retry' },
          });
          child.emit('close', 0, null);
        }
      });
      return child;
    },
  });

  const result = await driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'retry usage accounting',
    sandboxMode: 'read-only',
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.attempts, 2);
  assert.equal(result.text, 'OK after retry');
  assert.deepEqual(result.usage, {
    inputTokens: 230,
    cachedInputTokens: 80,
    uncachedInputTokens: 150,
    reasoningOutputTokens: 5,
    outputTokens: 28,
  });

  assert.equal(Array.isArray(result.attemptsUsage), true);
  assert.equal(result.attemptsUsage.length, 2);
  assert.deepEqual(result.attemptsUsage[0].usage, {
    inputTokens: 150,
    cachedInputTokens: 60,
    uncachedInputTokens: 90,
    reasoningOutputTokens: 4,
    outputTokens: 20,
  });
  assert.equal(result.attemptsUsage[0].requestDeltas.length, 2);
  assert.deepEqual(result.attemptsUsage[1].usage, {
    inputTokens: 80,
    cachedInputTokens: 20,
    uncachedInputTokens: 60,
    reasoningOutputTokens: 1,
    outputTokens: 8,
  });
  assert.equal(result.attemptsUsage[1].requestDeltas.length, 1);

  assert.equal(result.requestDeltas.length, 3);
  assert.deepEqual(
    result.requestDeltas.map((delta) => delta.requestSeq),
    [1, 2, 3],
  );
  assert.deepEqual(
    result.requestDeltas.map((delta) => delta.inputTokens),
    [100, 50, 80],
  );

  assert.equal(deltaRecords.length, 3);
  assert.deepEqual(
    deltaRecords.map((delta) => delta.requestSeq),
    [1, 2, 3],
  );
  assert.equal(
    deltaRecords.reduce((sum, delta) => sum + delta.inputTokens, 0),
    230,
  );

  assert.equal(ledgerEvents.length, 2, 'each attempt is recorded independently');
  assert.equal(ledgerEvents[0].provider, 'codex');
  assert.equal(ledgerEvents[0].attempt, 1);
  assert.equal(ledgerEvents[0].inputTokens, 150);
  assert.equal(ledgerEvents[0].outputTokens, 20);
  assert.equal(ledgerEvents[1].provider, 'codex');
  assert.equal(ledgerEvents[1].attempt, 2);
  assert.equal(ledgerEvents[1].inputTokens, 80);
  assert.equal(ledgerEvents[1].outputTokens, 8);
});
