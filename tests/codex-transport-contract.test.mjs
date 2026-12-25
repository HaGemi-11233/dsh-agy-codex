/**
 * Contract tests for the Codex transport boundary:
 *   - CodexTransport base defaults;
 *   - ExecTransport standalone execution with mock children;
 *   - CodexDriver default construction + injected transport delegation.
 *
 * Uses only in-process fakes; no real codex binary or OS process is touched.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  AppServerTransport,
  CodexDriver,
  CodexTransport,
  ExecTransport,
} from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-transport-contract-'));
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
      text: '',
      ended: false,
      on() {},
      write(chunk) {
        this.text += String(chunk);
        return true;
      },
      end() {
        this.ended = true;
      },
    };
  }

  kill() {
    this.killed = true;
  }
}

test('CodexTransport base defaults expose the full transport contract', async () => {
  const transport = new CodexTransport();
  assert.equal(transport.kind, 'unknown');
  await assert.rejects(
    () => transport.executeTurn({}),
    /CodexTransport\.executeTurn\(\) must be implemented/,
  );
  assert.deepEqual(await transport.steer({ prompt: 'x' }), {
    ok: false,
    supported: false,
    code: 'TRANSPORT_UNSUPPORTED',
    message: 'transport does not support mid-turn steer',
  });
  assert.deepEqual(await transport.interrupt({ prompt: 'x' }), {
    ok: false,
    supported: false,
    code: 'TRANSPORT_UNSUPPORTED',
    message: 'transport does not support mid-turn interrupt',
  });
  assert.equal(await transport.close(), undefined);
  assert.deepEqual(transport.getStats(), { kind: 'unknown' });

  const custom = new CodexTransport({ kind: 'custom-test' });
  assert.equal(custom.kind, 'custom-test');
  assert.deepEqual(custom.getStats(), { kind: 'custom-test' });
});

test('ExecTransport streams JSONL events through StringDecoder and assembles the outcome', async () => {
  const child = new FakeChild(41001);
  const spawnCalls = [];
  let seenEnv = null;
  const transport = new ExecTransport({
    spawnFn: (binPath, args, spawnOptions) => {
      spawnCalls.push({ binPath, args, spawnOptions });
      seenEnv = spawnOptions.env;
      const events = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec_1' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '你好，Codex' } }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: 1 },
        }),
      ];
      const payload = Buffer.from(`${events.join('\n')}\n`, 'utf8');
      const marker = Buffer.from('你好', 'utf8');
      const markerIndex = payload.indexOf(marker);
      // Split inside a multi-byte UTF-8 character to exercise StringDecoder buffering.
      const firstChunk = payload.subarray(0, markerIndex + 1);
      const secondChunk = payload.subarray(markerIndex + 1);
      setImmediate(() => {
        child.stdout.emit('data', firstChunk);
        child.stdout.emit('data', secondChunk);
        child.emit('close', 0, null);
      });
      return child;
    },
  });

  const result = await transport.executeTurn({
    binPath: '/fake/codex',
    args: ['exec', '--json', '-'],
    opts: { cwd: workspaceRoot, prompt: 'ping', timeoutSec: 5 },
    attempt: 0,
    baseEnv: { ...process.env, OPENAI_API_KEY: 'fake-key', DSH_CODEX_DEFAULT_MODEL: 'x', SAFE_VAR: 'keep-me' },
  });

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].binPath, '/fake/codex');
  assert.deepEqual(spawnCalls[0].args, ['exec', '--json', '-']);
  assert.equal(spawnCalls[0].spawnOptions.cwd, workspaceRoot);
  assert.equal(spawnCalls[0].spawnOptions.windowsHide, true);
  assert.equal(spawnCalls[0].spawnOptions.shell, false);
  assert.deepEqual(spawnCalls[0].spawnOptions.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(seenEnv.OPENAI_API_KEY, undefined, 'peer credentials must be stripped');
  assert.equal(seenEnv.DSH_CODEX_DEFAULT_MODEL, undefined, 'codex bridge vars must be stripped');
  assert.equal(seenEnv.SAFE_VAR, 'keep-me');
  assert.equal(child.stdin.text, 'ping');
  assert.equal(child.stdin.ended, true);
  assert.equal(child.killed, undefined);

  assert.equal(result.spawnError, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.equal(result.stdoutTruncated, false);
  assert.equal(result.state.threadId, 'thr_exec_1');
  assert.equal(result.state.text, '你好，Codex');
  assert.deepEqual(result.state.messages, ['你好，Codex']);
  assert.equal(result.state.eventCount, 3);
  assert.equal(result.state.tokenCountEventCount, 1);
  assert.deepEqual(result.state.usage, {
    inputTokens: 12,
    cachedInputTokens: 2,
    uncachedInputTokens: 10,
    reasoningOutputTokens: 1,
    outputTokens: 3,
  });
  assert.equal(result.state.requestDeltas.length, 1);
  assert.match(result.rawStdout, /thread\.started/);
  assert.equal(typeof result.elapsedMs, 'number');
  assert.deepEqual(result.termination, {
    pid: 41001,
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
  });
});

test('ExecTransport reports synchronous spawn ENOENT as a spawnError outcome', async () => {
  const spawnError = Object.assign(new Error('spawn /missing/codex ENOENT'), { code: 'ENOENT' });
  let spawnCalls = 0;
  const transport = new ExecTransport({
    spawnFn: () => {
      spawnCalls += 1;
      throw spawnError;
    },
  });

  const result = await transport.executeTurn({
    binPath: '/missing/codex',
    args: ['exec', '--json', '-'],
    opts: { cwd: workspaceRoot, prompt: 'ping', timeoutSec: 5 },
    attempt: 0,
  });

  assert.equal(spawnCalls, 1);
  assert.equal(result.spawnError, spawnError);
  assert.equal(result.spawnError.code, 'ENOENT');
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.equal(result.rawStdout, '');
  assert.equal(result.elapsedMs, 0);
  assert.equal(result.state.text, '');
  assert.equal(result.termination.pid, null);
  assert.equal(result.termination.requested, false);
});

test('ExecTransport cancellation triggers killTree and records termination confirmation', async () => {
  const child = new FakeChild(43210);
  const killCalls = [];
  const transport = new ExecTransport({
    spawnFn: () => child,
    killTree: (pid, options) => {
      killCalls.push({ pid, ...options });
      if (options.force !== true) {
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      }
      return { ok: true, pid, method: options.force ? 'SIGKILL' : 'taskkill' };
    },
    isProcessAlive: () => false,
    terminationGraceMs: 10,
    terminationConfirmTimeoutMs: 200,
    heartbeatIntervalMs: 0,
  });

  const controller = new AbortController();
  const running = transport.executeTurn({
    binPath: '/fake/codex',
    args: ['exec', '--json', '-'],
    opts: { cwd: workspaceRoot, prompt: 'cancel me', signal: controller.signal, timeoutSec: 5 },
    attempt: 0,
  });

  await new Promise((resolve) => setImmediate(resolve));
  controller.abort('user_cancel');
  const result = await running;

  assert.equal(result.cancelled, true);
  assert.equal(result.cancelReason, 'user_cancel');
  assert.ok(result.exitCode === null || result.exitCode === 0);
  assert.equal(result.signal, 'SIGTERM');
  assert.ok(killCalls.length >= 1);
  assert.equal(killCalls[0].pid, 43210);
  assert.equal(killCalls[0].force, false);
  assert.equal(killCalls[0].reason, 'user_cancel');
  assert.equal(result.termination.pid, 43210);
  assert.equal(result.termination.requested, true);
  assert.equal(result.termination.killRequested, true);
  assert.equal(result.termination.killAttempts, 1);
  assert.equal(result.termination.treeKilled, true);
  assert.equal(result.termination.method, 'taskkill');
  assert.equal(result.termination.exited, true);
  assert.equal(result.termination.confirmed, true);
  assert.equal(result.state.cancelConfirmed, true);
  assert.equal(result.termination.registered, false);
  assert.equal(result.termination.registeredOk, null);
});

class RecordingTransport extends CodexTransport {
  constructor() {
    super({ kind: 'recording-mock' });
    this.requests = [];
  }

  async executeTurn(request) {
    this.requests.push(request);
    const timestamp = new Date().toISOString();
    const termination = {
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
    return {
      spawnError: null,
      timedOut: false,
      cancelled: false,
      cancelReason: null,
      termination,
      exitCode: 0,
      signal: null,
      stderr: '',
      rawStdout: '',
      elapsedMs: 7,
      state: {
        text: 'mock answer',
        messages: ['mock answer'],
        threadId: 'thr_mock_1',
        turnId: 'turn_mock_1',
        model: 'gpt-5-codex',
        usage: {
          inputTokens: 12,
          cachedInputTokens: 2,
          uncachedInputTokens: 10,
          reasoningOutputTokens: 1,
          outputTokens: 4,
        },
        tokenCountEventCount: 1,
        rateLimits: null,
        eventCount: 3,
        requestDeltas: [
          {
            requestSeq: 1,
            timestamp,
            inputTokens: 12,
            cachedInputTokens: 2,
            uncachedInputTokens: 10,
            reasoningOutputTokens: 1,
            outputTokens: 4,
          },
        ],
        toolCallsCount: 0,
        cancelled: false,
        cancelReason: '',
        cancelConfirmed: false,
        termination,
        _lastCumulativeUsage: null,
        _lastDeltaSignature: null,
      },
    };
  }
}

test('CodexDriver defaults to auto transport and env=exec opts back to ExecTransport', async () => {
  const previous = process.env.DSH_BRIDGE_CODEX_TRANSPORT;
  try {
    delete process.env.DSH_BRIDGE_CODEX_TRANSPORT;
    const driver = new CodexDriver();
    assert.equal(driver.transportMode, 'auto');
    assert.ok(driver.transport instanceof AppServerTransport);
    assert.equal(driver.getTransportKind(), 'app-server');
    await driver.close();

    const invalid = new CodexDriver({ transport: { executeTurn: 'not-a-function' } });
    assert.ok(invalid.transport instanceof AppServerTransport);
    assert.equal(invalid.getTransportKind(), 'app-server');
    await invalid.close();

    process.env.DSH_BRIDGE_CODEX_TRANSPORT = 'exec';
    const execDriver = new CodexDriver();
    assert.equal(execDriver.transportMode, 'exec');
    assert.ok(execDriver.transport instanceof ExecTransport);
    assert.ok(execDriver.transport instanceof CodexTransport);
    assert.deepEqual(execDriver.transport.getStats(), { kind: 'exec' });
    await execDriver.close();
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_CODEX_TRANSPORT;
    else process.env.DSH_BRIDGE_CODEX_TRANSPORT = previous;
  }
});

test('CodexDriver.runTurn delegates to an injected CodexTransport after the workspace gate', async () => {
  const transport = new RecordingTransport();
  let realSpawnCalls = 0;
  const driver = new CodexDriver({
    transport,
    allowedWorkspaces: [workspaceRoot],
    heartbeatIntervalMs: 0,
    probeFn: () => ({ available: true, provider: 'codex', binPath: '/mock/codex', version: 'test' }),
    spawnFn: () => {
      realSpawnCalls += 1;
      throw new Error('real spawn must not run when a custom transport is injected');
    },
  });

  const result = await driver.runTurn({
    cwd: workspaceRoot,
    prompt: 'hello mock',
    sandboxMode: 'read-only',
    taskId: 'task-transport-contract',
  });

  assert.equal(driver.getTransportKind(), 'recording-mock');
  assert.equal(transport.requests.length, 1);
  const request = transport.requests[0];
  assert.equal(request.binPath, '/mock/codex');
  assert.ok(Array.isArray(request.args));
  assert.ok(request.args.includes('exec'));
  assert.ok(request.args.includes('--json'));
  assert.equal(request.attempt, 0);
  assert.ok(request.opts && typeof request.opts === 'object');
  assert.equal(request.opts.cwd, workspaceRoot);
  assert.equal(request.opts.prompt, 'hello mock');
  assert.equal(request.opts.sandboxMode, 'read-only');
  assert.equal(request.opts.mode, 'codex_run');

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.provider, 'codex');
  assert.equal(result.text, 'mock answer');
  assert.equal(result.threadId, 'thr_mock_1');
  assert.equal(result.turnId, 'turn_mock_1');
  assert.deepEqual(result.usage, {
    inputTokens: 12,
    cachedInputTokens: 2,
    uncachedInputTokens: 10,
    reasoningOutputTokens: 1,
    outputTokens: 4,
  });
  assert.equal(result.elapsedMs >= 0, true);
  assert.equal(realSpawnCalls, 0, 'the injected transport must be the only execution path');

  const denied = await driver.runTurn({
    cwd: path.join(sandboxRoot, 'outside-workspace'),
    prompt: 'denied before transport',
    sandboxMode: 'read-only',
  });
  assert.equal(denied.ok, false);
  assert.equal(transport.requests.length, 1, 'gate denials must not reach transport.executeTurn');
});
