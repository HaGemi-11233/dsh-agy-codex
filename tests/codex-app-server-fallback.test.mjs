/**
 * W3-C regression tests for CodexDriver app-server transport integration.
 *
 * Uses only in-process mock transports and a fake probe; no real `codex`
 * binary or OS process is ever spawned.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  APP_SERVER_ERROR_CODES,
  AppServerTransport,
  CodexDriver,
  ExecTransport,
} from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-server-fallback-'));
const workspaceRoot = path.join(sandboxRoot, 'repo');
fs.mkdirSync(path.join(workspaceRoot, '.git'), { recursive: true });

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

function emptyTermination() {
  return {
    pid: null,
    registered: false,
    registeredOk: null,
    requested: false,
    killRequested: false,
    killAttempts: 0,
    treeKilled: false,
    exited: false,
    confirmed: false,
    escalated: false,
    method: null,
    error: null,
  };
}

function makeState({ text = '', threadId = '', turnId = '' } = {}) {
  return {
    text,
    messages: text ? [text] : [],
    threadId,
    turnId,
    model: '',
    usage: null,
    tokenCountEventCount: 0,
    rateLimits: null,
    eventCount: 0,
    requestDeltas: [],
    toolCallsCount: 0,
    cancelled: false,
    cancelReason: '',
    cancelConfirmed: false,
    timedOut: false,
    lastError: '',
    accepted: false,
    fallbackEligible: true,
    termination: emptyTermination(),
    _lastCumulativeUsage: null,
  };
}

function makeOutcome({
  text = '',
  threadId = '',
  turnId = '',
  transportKind = 'app-server',
  accepted = true,
  fallbackEligible = false,
  spawnError = null,
  stderr = '',
  exitCode = 0,
  timedOut = false,
  cancelled = false,
} = {}) {
  const state = makeState({ text, threadId, turnId });
  state.accepted = accepted;
  state.fallbackEligible = fallbackEligible;
  return {
    spawnError,
    timedOut,
    cancelled,
    cancelReason: cancelled ? 'cancelled' : null,
    termination: state.termination,
    exitCode,
    signal: null,
    stderr,
    rawStdout: '',
    state,
    elapsedMs: 5,
    transportKind,
    accepted,
    fallbackEligible,
    threadId,
    turnId,
  };
}

function makeMockTransport(kind, outcomesOrFactory) {
  const transport = {
    kind,
    calls: [],
    steerCalls: [],
    interruptCalls: [],
    closeCalls: 0,
    async executeTurn(request) {
      const index = transport.calls.length;
      transport.calls.push(request);
      if (typeof outcomesOrFactory === 'function') return outcomesOrFactory(request, index);
      const list = Array.isArray(outcomesOrFactory) ? outcomesOrFactory : [outcomesOrFactory];
      const value = list[Math.min(index, list.length - 1)];
      return typeof value === 'function' ? value(request, index) : value;
    },
    async steer(options) {
      transport.steerCalls.push(options);
      return { ok: true, supported: true, result: { steered: true } };
    },
    async interrupt(options) {
      transport.interruptCalls.push(options);
      return { ok: true, supported: true, result: { interrupted: true } };
    },
    async close() {
      transport.closeCalls += 1;
    },
  };
  return transport;
}

function makeDriver({ transport, fallbackTransport, transportMode = 'auto' } = {}) {
  return new CodexDriver({
    allowedWorkspaces: [workspaceRoot],
    probeFn: () => ({ available: true, provider: 'codex', binPath: '/mock/codex', version: 'test' }),
    spawnFn: () => {
      throw new Error('real spawn must not run in app-server fallback tests');
    },
    heartbeatIntervalMs: 0,
    timeoutSec: 10,
    transportMode,
    ...(transport ? { transport } : {}),
    ...(fallbackTransport ? { fallbackTransport } : {}),
  });
}

test('transportMode: auto completes a normal app-server turn without invoking fallback', async () => {
  const constructed = new CodexDriver({
    transportMode: 'auto',
    binPath: '/mock/codex',
    allowedWorkspaces: [workspaceRoot],
    probeFn: () => ({ available: true, provider: 'codex', binPath: '/mock/codex', version: 'test' }),
  });
  assert.equal(constructed.transportMode, 'auto');
  assert.ok(constructed.transport instanceof AppServerTransport);
  assert.ok(constructed.fallbackTransport instanceof ExecTransport);
  assert.equal(constructed.getTransportKind(), 'app-server');
  assert.equal(typeof APP_SERVER_ERROR_CODES.SPAWN_FAILED, 'string');
  await constructed.close();

  const primary = makeMockTransport(
    'app-server',
    makeOutcome({
      text: 'app-server answer',
      threadId: 'thr_as_1',
      turnId: 'turn_as_1',
      transportKind: 'app-server',
      accepted: true,
      fallbackEligible: false,
      exitCode: 0,
    }),
  );
  const fallback = makeMockTransport('exec', []);
  const driver = makeDriver({ transport: primary, fallbackTransport: fallback, transportMode: 'auto' });

  const result = await driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'hello app-server',
    sandboxMode: 'read-only',
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.text, 'app-server answer');
  assert.equal(result.threadId, 'thr_as_1');
  assert.equal(result.turnId, 'turn_as_1');
  assert.equal(primary.calls.length, 1);
  assert.equal(fallback.calls.length, 0);
  assert.equal(result.transportFallback, undefined);
  await driver.close();
});

test('pre-accept app-server failure falls back to ExecTransport exactly once', async () => {
  const spawnError = Object.assign(new Error('app-server spawn failed'), {
    code: APP_SERVER_ERROR_CODES.SPAWN_FAILED,
  });
  const primary = makeMockTransport(
    'app-server',
    makeOutcome({
      transportKind: 'app-server',
      accepted: false,
      fallbackEligible: true,
      spawnError,
      exitCode: null,
    }),
  );
  const fallback = makeMockTransport(
    'exec',
    makeOutcome({
      text: 'exec fallback answer',
      threadId: 'thr_exec_1',
      turnId: 'turn_exec_1',
      transportKind: 'exec',
      accepted: true,
      fallbackEligible: false,
      exitCode: 0,
    }),
  );
  const driver = makeDriver({ transport: primary, fallbackTransport: fallback, transportMode: 'auto' });

  const result = await driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'hello fallback',
    sandboxMode: 'read-only',
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.text, 'exec fallback answer');
  assert.equal(result.error, undefined);
  assert.equal(primary.calls.length, 1);
  assert.equal(fallback.calls.length, 1);
  assert.deepEqual(result.transportFallback, {
    from: 'app-server',
    to: 'exec',
    reason: 'app-server spawn failed',
  });
  await driver.close();
});

test('accepted app-server disconnect never falls back and is never resent', async () => {
  const primary = makeMockTransport(
    'app-server',
    makeOutcome({
      text: '',
      threadId: 'thr_live_9',
      turnId: 'turn_live_9',
      transportKind: 'app-server',
      accepted: true,
      fallbackEligible: false,
      spawnError: null,
      stderr: 'connection reset ECONNRESET',
      exitCode: 1,
    }),
  );
  const fallback = makeMockTransport(
    'exec',
    makeOutcome({
      text: 'must never be used',
      threadId: 'thr_fallback_bad',
      transportKind: 'exec',
      exitCode: 0,
    }),
  );
  const driver = makeDriver({ transport: primary, fallbackTransport: fallback, transportMode: 'auto' });

  const result = await driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'hello disconnect',
    sandboxMode: 'read-only',
  });

  assert.equal(result.ok, false);
  assert.notEqual(result.code, 'OK');
  assert.equal(result.accepted, true);
  assert.equal(result.fallbackEligible, false);
  assert.equal(result.noResend, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.threadId, 'thr_live_9');
  assert.equal(result.turnId, 'turn_live_9');
  assert.match(result.error, /do not blindly resend/i);
  assert.match(result.error, /reconcile the thread state/i);
  assert.match(result.error, /threadId=thr_live_9/);
  assert.match(result.error, /turnId=turn_live_9/);
  assert.equal(primary.calls.length, 1, 'accepted app-server failure must not be resent');
  assert.equal(fallback.calls.length, 0, 'accepted app-server failure must never fall back');
  await driver.close();
});

test('steerTurn/interruptTurn delegate on app-server and report TRANSPORT_UNSUPPORTED on exec', async () => {
  const primary = makeMockTransport('app-server', []);
  const driver = makeDriver({ transport: primary, transportMode: 'app-server' });
  const steerOptions = { threadId: 'thr_1', turnId: 'turn_1', text: 'change course' };
  const interruptOptions = { threadId: 'thr_1', turnId: 'turn_1' };

  assert.deepEqual(await driver.steerTurn(steerOptions), {
    ok: true,
    supported: true,
    result: { steered: true },
  });
  assert.deepEqual(primary.steerCalls, [steerOptions]);

  assert.deepEqual(await driver.interruptTurn(interruptOptions), {
    ok: true,
    supported: true,
    result: { interrupted: true },
  });
  assert.deepEqual(primary.interruptCalls, [interruptOptions]);
  await driver.close();

  const execDriver = new CodexDriver({
    transportMode: 'exec',
    spawnFn: () => {
      throw new Error('real spawn must not run');
    },
    probeFn: () => ({ available: true, provider: 'codex', binPath: '/mock/codex', version: 'test' }),
    allowedWorkspaces: [workspaceRoot],
  });
  assert.ok(execDriver.transport instanceof ExecTransport);

  const unsupportedSteer = await execDriver.steerTurn(steerOptions);
  assert.equal(unsupportedSteer.ok, false);
  assert.equal(unsupportedSteer.supported, false);
  assert.equal(unsupportedSteer.code, 'TRANSPORT_UNSUPPORTED');
  assert.match(unsupportedSteer.message, /steer/i);

  const unsupportedInterrupt = await execDriver.interruptTurn(interruptOptions);
  assert.equal(unsupportedInterrupt.ok, false);
  assert.equal(unsupportedInterrupt.supported, false);
  assert.equal(unsupportedInterrupt.code, 'TRANSPORT_UNSUPPORTED');
  assert.match(unsupportedInterrupt.message, /interrupt/i);
  await execDriver.close();
});

test('driver.close() safely closes the primary and fallback transports', async () => {
  const primary = makeMockTransport('app-server', []);
  const fallback = makeMockTransport('exec', []);
  fallback.close = async () => {
    fallback.closeCalls += 1;
    throw new Error('fallback close failed');
  };
  const driver = makeDriver({ transport: primary, fallbackTransport: fallback, transportMode: 'auto' });

  await assert.doesNotReject(() => driver.close());
  assert.equal(primary.closeCalls, 1);
  assert.equal(fallback.closeCalls, 1);

  const onlyPrimary = makeMockTransport('exec', []);
  const execDriver = makeDriver({ transport: onlyPrimary, transportMode: 'exec' });
  await assert.doesNotReject(() => execDriver.close());
  assert.equal(onlyPrimary.closeCalls, 1);
});
