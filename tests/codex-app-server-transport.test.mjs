/**
 * Unit tests for the persistent `codex app-server --listen stdio://`
 * transport (`AppServerTransport`).
 *
 * Every child process is an in-memory mock; no real `codex` binary is ever
 * spawned, and no OS process / network resource is touched.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AppServerTransport,
  APP_SERVER_ERROR_CODES,
} from '../dsh-plugin/lib/drivers/codex/app-server-transport.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'app-server-transport-'));
const cwdA = path.join(tmpRoot, 'workspace-a');
const cwdB = path.join(tmpRoot, 'workspace-b');
fs.mkdirSync(cwdA, { recursive: true });
fs.mkdirSync(cwdB, { recursive: true });

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

class Deferred {
  constructor() {
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

class MockChild extends EventEmitter {
  constructor(server, pid) {
    super();
    this.server = server;
    this.pid = pid;
    this.exitCode = null;
    this.exitEmitted = false;
    this.killSignals = [];
    this.stdinEnded = false;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.stdin = {
      on() {},
      write: (chunk) => {
        this.server._onClientData(this, chunk);
        return true;
      },
      end: () => {
        this.stdinEnded = true;
      },
    };
  }

  kill(signal = 'SIGTERM') {
    this.killSignals.push(String(signal));
    this.exit(0, String(signal));
    return true;
  }

  exit(code = 0, signal = null) {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.exitCode = code;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }

  pushStdout(text) {
    this.stdout.emit('data', text);
  }
}

/**
 * In-memory fake of `codex app-server --listen stdio://`.
 *
 * @param {{
 *   mode?: 'normal'|'spawn-throw-enoent'|'initialize-error'|'initialize-hang'|'initialize-close'|'turn-start-error'|'turn-start-hang'|'accepted-close',
 *   holdTurn?: boolean,
 *   replies?: string[][],
 *   completeOnInterrupt?: boolean,
 * }} [behavior]
 */
function createMockServer(behavior = {}) {
  const cfg = {
    mode: 'normal',
    holdTurn: false,
    replies: null,
    completeOnInterrupt: false,
    ...behavior,
  };
  const server = {
    cfg,
    spawnCalls: [],
    requests: [],
    incoming: [],
    children: [],
    initializeCount: 0,
    initializedCount: 0,
    threadStartCount: 0,
    threadResumeCount: 0,
    turnStartCount: 0,
    currentTurn: null,
    lastChild: null,
    turnReady: new Deferred(),
    spawnFn: null,
  };

  server.spawnFn = (command, args, options) => {
    server.spawnCalls.push({ command, args, options });
    if (cfg.mode === 'spawn-throw-enoent') {
      const error = Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' });
      throw error;
    }
    const child = new MockChild(server, 50_000 + server.children.length + 1);
    server.children.push(child);
    server.lastChild = child;
    return child;
  };

  server.notify = (method, params, child = server.lastChild) => {
    if (!child || child.exitEmitted) return;
    child.pushStdout(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  server.respond = (child, id, result) => {
    if (!child || child.exitEmitted) return;
    child.pushStdout(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };

  server.respondError = (child, id, error) => {
    if (!child || child.exitEmitted) return;
    child.pushStdout(`${JSON.stringify({ jsonrpc: '2.0', id, error })}\n`);
  };

  server.completeTurn = (text = ' Part 2', status = 'completed') => {
    const turn = server.currentTurn;
    if (!turn) return;
    if (text) {
      server.notify(
        'item/agentMessage/delta',
        { threadId: turn.threadId, turnId: turn.turnId, itemId: 'item_1', delta: text },
        turn.child,
      );
    }
    server.notify(
      'turn/completed',
      { threadId: turn.threadId, turn: { id: turn.turnId, status } },
      turn.child,
    );
  };

  server._onClientData = (child, chunk) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (line === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      server.incoming.push(message);
      if (message.method) server.requests.push(message);
      server._handleMessage(child, message);
    }
  };

  server._handleMessage = (child, msg) => {
    if (!msg || typeof msg.method !== 'string') return;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    switch (msg.method) {
      case 'initialize': {
        server.initializeCount += 1;
        if (cfg.mode === 'initialize-hang') return;
        if (cfg.mode === 'initialize-error') {
          server.respondError(child, msg.id, { code: -32603, message: 'initialize exploded' });
          return;
        }
        if (cfg.mode === 'initialize-close') {
          setImmediate(() => child.exit(1, null));
          return;
        }
        server.respond(child, msg.id, { userAgent: 'mock-codex', capabilities: {} });
        return;
      }
      case 'initialized': {
        server.initializedCount += 1;
        return;
      }
      case 'thread/start': {
        server.threadStartCount += 1;
        const threadId = `thr_${server.children.length}_${server.threadStartCount}`;
        server.respond(child, msg.id, { thread: { id: threadId } });
        return;
      }
      case 'thread/resume': {
        server.threadResumeCount += 1;
        server.respond(child, msg.id, { thread: { id: params.threadId } });
        return;
      }
      case 'turn/start': {
        server.turnStartCount += 1;
        const threadId = typeof params.threadId === 'string' ? params.threadId : '';
        const turnId = `turn_${server.turnStartCount}`;
        const prompt = Array.isArray(params.input)
          ? params.input
              .map((item) => (item && typeof item.text === 'string' ? item.text : ''))
              .filter(Boolean)
              .join('')
          : '';
        server.currentTurn = { child, threadId, turnId, prompt, replyId: msg.id };
        if (cfg.mode === 'turn-start-hang') return;
        if (cfg.mode === 'turn-start-error') {
          server.respondError(child, msg.id, { code: -32001, message: 'turn start rejected' });
          return;
        }
        server.respond(child, msg.id, { turn: { id: turnId, threadId } });
        if (cfg.mode === 'accepted-close') {
          setImmediate(() => {
            server.notify(
              'item/agentMessage/delta',
              { threadId, turnId, itemId: 'item_1', delta: 'Partial' },
              child,
            );
            setTimeout(() => child.exit(9, null), 5);
          });
          return;
        }
        if (cfg.holdTurn) {
          setImmediate(() => {
            server.notify(
              'item/agentMessage/delta',
              { threadId, turnId, itemId: 'item_1', delta: 'Part 1' },
              child,
            );
            server.turnReady.resolve({ threadId, turnId, child });
          });
          return;
        }
        const reply = Array.isArray(cfg.replies)
          ? cfg.replies[server.turnStartCount - 1] ?? ['Hello, world!']
          : Array.isArray(cfg.reply)
            ? cfg.reply
            : ['Hello, world!'];
        setImmediate(() => {
          server.notify(
            'thread/tokenUsage/updated',
            {
              threadId,
              turnId,
              tokenUsage: {
                total_token_usage: {
                  input_tokens: 120,
                  cached_input_tokens: 20,
                  output_tokens: 30,
                  reasoning_output_tokens: 5,
                },
                last_token_usage: {
                  input_tokens: 120,
                  cached_input_tokens: 20,
                  output_tokens: 30,
                  reasoning_output_tokens: 5,
                },
              },
            },
            child,
          );
          for (const delta of reply) {
            server.notify(
              'item/agentMessage/delta',
              { threadId, turnId, itemId: 'item_1', delta },
              child,
            );
          }
          server.notify(
            'turn/completed',
            { threadId, turn: { id: turnId, status: 'completed' } },
            child,
          );
        });
        return;
      }
      case 'turn/steer': {
        server.respond(child, msg.id, { accepted: true });
        return;
      }
      case 'turn/interrupt': {
        server.respond(child, msg.id, { ok: true });
        if (cfg.completeOnInterrupt) {
          const turn = server.currentTurn;
          if (turn) {
            server.notify(
              'turn/completed',
              { threadId: turn.threadId, turn: { id: turn.turnId, status: 'interrupted' } },
              turn.child,
            );
          }
        }
        return;
      }
      default: {
        if (msg.id !== undefined) {
          server.respondError(child, msg.id, { code: -32601, message: `unsupported ${msg.method}` });
        }
      }
    }
  };

  return server;
}

function createTransport(server, options = {}) {
  return new AppServerTransport({
    binPath: '/fake/codex',
    spawnFn: server.spawnFn,
    baseEnv: {
      PATH: 'C:\\Windows\\System32',
      OPENAI_API_KEY: 'sk-secret-value',
      DSH_BRIDGE_SECRET: 'bridge-secret-value',
      DSH_KEEP: 'kept',
    },
    ...options,
  });
}

test('persistent connection lifecycle reuses the connection and resumes the thread', async (t) => {
  const server = createMockServer({ replies: [['Hello', ', ', 'world!'], ['Second.']] });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const events = [];
  const progress = [];
  const outcome = await transport.executeTurn({
    binPath: '/fake/codex',
    opts: {
      prompt: 'Say hi',
      cwd: cwdA,
      model: 'gpt-codex',
      reasoningEffort: 'high',
      sandboxMode: 'read-only',
      timeoutSec: 5,
    },
    attempt: 0,
    ingestEvent: (event) => events.push(event),
    onProgress: (entry) => progress.push(entry),
  });

  assert.equal(outcome.transportKind, 'app-server');
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.fallbackEligible, false);
  assert.equal(outcome.acceptanceState, 'accepted');
  assert.equal(outcome.submitted, true);
  assert.equal(outcome.spawnError, null);
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.threadId, 'thr_1_1');
  assert.equal(outcome.turnId, 'turn_1');
  assert.equal(outcome.state.text, 'Hello, world!');
  assert.deepEqual(outcome.state.messages, ['Hello, world!']);
  assert.equal(outcome.state.threadId, 'thr_1_1');
  assert.equal(outcome.state.turnId, 'turn_1');
  assert.equal(outcome.state.eventCount, 5);
  assert.equal(outcome.state.tokenCountEventCount, 1);
  assert.deepEqual(outcome.state.usage, {
    inputTokens: 120,
    cachedInputTokens: 20,
    uncachedInputTokens: 100,
    reasoningOutputTokens: 5,
    outputTokens: 30,
    totalTokens: 150,
  });
  assert.equal(events.length, 5);
  assert.deepEqual(
    events.map((event) => event.method),
    [
      'thread/tokenUsage/updated',
      'item/agentMessage/delta',
      'item/agentMessage/delta',
      'item/agentMessage/delta',
      'turn/completed',
    ],
  );
  assert.ok(progress.some((entry) => entry.stage === 'notification'));
  assert.ok(progress.some((entry) => entry.stage === 'accepted'));

  // Spawn arguments, sanitized env and handshake ordering.
  assert.equal(server.spawnCalls.length, 1);
  const spawnCall = server.spawnCalls[0];
  assert.equal(spawnCall.command, '/fake/codex');
  assert.deepEqual(spawnCall.args, ['app-server', '--listen', 'stdio://']);
  assert.equal(spawnCall.options.shell, false);
  assert.equal(spawnCall.options.windowsHide, true);
  assert.equal(spawnCall.options.cwd, path.resolve(cwdA));
  assert.equal(spawnCall.options.env.OPENAI_API_KEY, undefined);
  assert.equal(spawnCall.options.env.DSH_BRIDGE_SECRET, undefined);
  assert.equal(spawnCall.options.env.DSH_KEEP, 'kept');

  assert.equal(server.incoming[0].method, 'initialize');
  assert.equal(server.incoming[1].method, 'initialized');
  assert.deepEqual(server.incoming[0].params, {
    clientInfo: { name: 'dsh-agy-codex', version: '0.101.1' },
  });
  assert.equal(server.threadStartCount, 1);
  const turnStart = server.requests.find((msg) => msg.method === 'turn/start');
  assert.ok(turnStart);
  assert.equal(turnStart.params.threadId, 'thr_1_1');
  assert.equal(turnStart.params.model, 'gpt-codex');
  assert.equal(turnStart.params.effort, 'high');
  assert.equal(turnStart.params.sandbox, 'read-only');
  assert.deepEqual(turnStart.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal(turnStart.params.approvalPolicy, 'never');
  assert.deepEqual(turnStart.params.input, [{ type: 'text', text: 'Say hi' }]);

  assert.deepEqual(transport.getStats(), {
    kind: 'app-server',
    activeConnections: 1,
    inFlightTurns: 0,
    totalTurns: 1,
    totalFallbacksEligible: 0,
  });

  // Second turn on the same cwd: same connection via thread/resume.
  const outcome2 = await transport.executeTurn({
    binPath: '/fake/codex',
    opts: {
      prompt: 'Again',
      cwd: cwdA,
      threadId: outcome.state.threadId,
      timeoutSec: 5,
    },
    attempt: 1,
  });
  assert.equal(outcome2.accepted, true);
  assert.equal(outcome2.fallbackEligible, false);
  assert.equal(outcome2.threadId, 'thr_1_1');
  assert.equal(outcome2.turnId, 'turn_2');
  assert.equal(outcome2.state.text, 'Second.');
  assert.equal(server.spawnCalls.length, 1);
  assert.equal(server.initializeCount, 1);
  assert.equal(server.initializedCount, 1);
  assert.equal(server.threadStartCount, 1);
  assert.equal(server.threadResumeCount, 1);
  assert.equal(server.turnStartCount, 2);
  const resumeRequest = server.requests.find((msg) => msg.method === 'thread/resume');
  assert.ok(resumeRequest);
  assert.equal(resumeRequest.params.threadId, 'thr_1_1');
  assert.equal(resumeRequest.params.sandbox, 'read-only');
  assert.deepEqual(resumeRequest.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal(resumeRequest.params.approvalPolicy, 'never');

  const stats = transport.getStats();
  assert.equal(stats.activeConnections, 1);
  assert.equal(stats.inFlightTurns, 0);
  assert.equal(stats.totalTurns, 2);
  assert.equal(stats.totalFallbacksEligible, 0);
});

test('thread/start, thread/resume and turn/start hard-lock read-only + approvalPolicy=never', async (t) => {
  const server = createMockServer({ replies: [['One.'], ['Two.']] });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const first = await transport.executeTurn({
    opts: {
      prompt: 'one',
      cwd: cwdA,
      timeoutSec: 5,
      sandboxMode: 'danger-full-access',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'on-request',
    },
  });
  assert.equal(first.accepted, true);
  const second = await transport.executeTurn({
    opts: {
      prompt: 'two',
      cwd: cwdA,
      threadId: first.threadId,
      timeoutSec: 5,
      sandboxMode: 'workspace-write',
      approvalPolicy: 'untrusted',
    },
  });
  assert.equal(second.accepted, true);

  const threadStart = server.requests.find((msg) => msg.method === 'thread/start');
  const threadResume = server.requests.find((msg) => msg.method === 'thread/resume');
  assert.ok(threadStart);
  assert.ok(threadResume);
  assert.equal(threadStart.params.sandbox, 'read-only');
  assert.deepEqual(threadStart.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal(threadStart.params.approvalPolicy, 'never');
  assert.equal(threadStart.params.sandboxMode, undefined);
  assert.equal(threadResume.params.sandbox, 'read-only');
  assert.deepEqual(threadResume.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal(threadResume.params.approvalPolicy, 'never');
  assert.equal(threadResume.params.sandboxMode, undefined);
  const turnStarts = server.requests.filter((msg) => msg.method === 'turn/start');
  assert.equal(turnStarts.length, 2);
  for (const request of turnStarts) {
    assert.equal(request.params.sandbox, 'read-only');
    assert.deepEqual(request.params.sandboxPolicy, { type: 'readOnly' });
    assert.equal(request.params.approvalPolicy, 'never');
    assert.equal(request.params.sandboxMode, undefined);
  }
});

test('steer() and interrupt() hit the active connection; idle calls return NO_ACTIVE_TURN', async (t) => {
  const server = createMockServer({ holdTurn: true });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const turnPromise = transport.executeTurn({
    opts: { prompt: 'Hold on', cwd: cwdA, timeoutSec: 5 },
  });
  const turnInfo = await server.turnReady.promise;
  await new Promise((resolve) => setImmediate(resolve));

  const steerResult = await transport.steer({
    cwd: cwdA,
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
    text: 'focus on tests',
  });
  assert.equal(steerResult.ok, true);
  assert.equal(steerResult.supported, true);
  assert.deepEqual(steerResult.result, { accepted: true });
  const steerRequest = server.requests.find((msg) => msg.method === 'turn/steer');
  assert.ok(steerRequest);
  assert.equal(steerRequest.params.threadId, turnInfo.threadId);
  assert.equal(steerRequest.params.turnId, turnInfo.turnId);
  assert.equal(steerRequest.params.expectedTurnId, turnInfo.turnId);
  assert.deepEqual(steerRequest.params.input, [{ type: 'text', text: 'focus on tests' }]);

  // steerTurn() is the same lower-layer entry; override attempts are rejected.
  const steerTurnResult = await transport.steerTurn({
    cwd: cwdA,
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
    text: 'prefer unit tests',
  });
  assert.equal(steerTurnResult.ok, true);
  assert.equal(steerTurnResult.supported, true);
  const steerTurnRequest = server.requests.filter((msg) => msg.method === 'turn/steer').at(-1);
  assert.deepEqual(steerTurnRequest.params.input, [{ type: 'text', text: 'prefer unit tests' }]);
  const steerRequestCount = server.requests.filter((msg) => msg.method === 'turn/steer').length;
  for (const forbidden of [
    { sandbox: 'danger-full-access' },
    { sandboxMode: 'workspace-write' },
    { sandboxPolicy: { type: 'dangerFullAccess' } },
    { approvalPolicy: 'on-request' },
    { model: 'gpt-other' },
  ]) {
    const rejected = await transport.steerTurn({
      cwd: cwdA,
      threadId: turnInfo.threadId,
      turnId: turnInfo.turnId,
      text: 'try override',
      ...forbidden,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'STEER_OVERRIDE_FORBIDDEN');
  }
  assert.equal(
    server.requests.filter((msg) => msg.method === 'turn/steer').length,
    steerRequestCount,
    'rejected overrides must not reach the wire',
  );
  const wrongThread = await transport.steerTurn({
    cwd: cwdA,
    threadId: 'thr_wrong',
    turnId: turnInfo.turnId,
    text: 'wrong thread',
  });
  assert.equal(wrongThread.ok, false);
  assert.equal(wrongThread.code, APP_SERVER_ERROR_CODES.NO_ACTIVE_TURN);

  const interruptResult = await transport.interrupt({
    cwd: cwdA,
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
  });
  assert.equal(interruptResult.ok, true);
  assert.equal(interruptResult.supported, true);
  assert.deepEqual(interruptResult.result, { ok: true });
  const interruptRequest = server.requests.find((msg) => msg.method === 'turn/interrupt');
  assert.ok(interruptRequest);
  assert.deepEqual(interruptRequest.params, {
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
  });

  server.completeTurn(' Part 2');
  const outcome = await turnPromise;
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.fallbackEligible, false);
  assert.equal(outcome.state.text, 'Part 1 Part 2');
  assert.equal(outcome.state.turnId, turnInfo.turnId);

  // Turn is finished: steer/interrupt report NO_ACTIVE_TURN.
  const idleSteer = await transport.steer({
    cwd: cwdA,
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
    text: 'late steer',
  });
  assert.equal(idleSteer.ok, false);
  assert.equal(idleSteer.supported, true);
  assert.equal(idleSteer.code, 'NO_ACTIVE_TURN');
  assert.equal(typeof idleSteer.message, 'string');
  assert.ok(idleSteer.message.length > 0);
  const idleSteerTurn = await transport.steerTurn({
    cwd: cwdA,
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
    text: 'late steerTurn',
  });
  assert.equal(idleSteerTurn.ok, false);
  assert.equal(idleSteerTurn.code, APP_SERVER_ERROR_CODES.NO_ACTIVE_TURN);

  const idleInterrupt = await transport.interrupt({
    cwd: cwdA,
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
  });
  assert.equal(idleInterrupt.ok, false);
  assert.equal(idleInterrupt.supported, true);
  assert.equal(idleInterrupt.code, APP_SERVER_ERROR_CODES.NO_ACTIVE_TURN);

  const missingIds = await transport.steer({ cwd: cwdA });
  assert.equal(missingIds.ok, false);
  assert.equal(missingIds.code, 'NO_ACTIVE_TURN');
});

test('AbortSignal during a turn sends turn/interrupt and confirms cancel only on terminal notification', async (t) => {
  const server = createMockServer({ holdTurn: true, completeOnInterrupt: true });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const controller = new AbortController();
  const turnPromise = transport.executeTurn({
    opts: { prompt: 'Hold on', cwd: cwdA, timeoutSec: 5, signal: controller.signal },
  });
  const turnInfo = await server.turnReady.promise;
  await new Promise((resolve) => setImmediate(resolve));

  controller.abort('user cancelled');
  const outcome = await turnPromise;
  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.cancelReason, 'user cancelled');
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.fallbackEligible, false);
  assert.equal(outcome.acceptanceState, 'accepted');
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.state.cancelled, true);
  assert.equal(outcome.state.cancelReason, 'user cancelled');
  assert.equal(outcome.state.cancelConfirmed, true);
  assert.equal(outcome.termination.confirmed, true);
  const interruptRequest = server.requests.find((msg) => msg.method === 'turn/interrupt');
  assert.ok(interruptRequest);
  assert.deepEqual(interruptRequest.params, {
    threadId: turnInfo.threadId,
    turnId: turnInfo.turnId,
  });
  assert.equal(server.lastChild.exitEmitted, false, 'graceful turn/interrupt must not kill the shared pid');
});

test('turn/interrupt ack alone does not confirm cancel or kill the pooled connection', async (t) => {
  const server = createMockServer({ holdTurn: true });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const controller = new AbortController();
  let settled = false;
  const turnPromise = transport
    .executeTurn({
      opts: { prompt: 'Hold on', cwd: cwdA, timeoutSec: 5, signal: controller.signal },
    })
    .then((outcome) => {
      settled = true;
      return outcome;
    });
  const turnInfo = await server.turnReady.promise;
  await new Promise((resolve) => setImmediate(resolve));

  controller.abort('user cancelled');
  const waitUntil = Date.now() + 1000;
  while (!server.requests.some((msg) => msg.method === 'turn/interrupt') && Date.now() < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const interruptRequest = server.requests.find((msg) => msg.method === 'turn/interrupt');
  assert.ok(interruptRequest);
  // RPC ack has been sent by the mock, but no turn/completed terminal yet.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, 'ack must not settle or confirm cancellation');
  assert.equal(server.children[0].killSignals.length, 0, 'ack must not kill the shared pid');

  server.notify('turn/completed', {
    threadId: turnInfo.threadId,
    turn: { id: turnInfo.turnId, status: 'interrupted' },
  });
  const outcome = await turnPromise;
  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.cancelConfirmed, true);
  assert.equal(outcome.state.cancelConfirmed, true);
  assert.equal(outcome.termination.confirmed, true);
  assert.equal(server.children[0].killSignals.length, 0);
});

test('spawn ENOENT is pre-accept: accepted false, fallbackEligible true', async (t) => {
  const server = createMockServer({ mode: 'spawn-throw-enoent' });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, true);
  assert.ok(outcome.spawnError);
  assert.equal(outcome.spawnError.code, 'ENOENT');
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.turnId, '');
  assert.equal(outcome.state.accepted, false);
  assert.equal(outcome.state.fallbackEligible, true);
  assert.equal(outcome.exitCode, null);
  assert.equal(server.requests.length, 0);
  const stats = transport.getStats();
  assert.equal(stats.activeConnections, 0);
  assert.equal(stats.totalTurns, 1);
  assert.equal(stats.totalFallbacksEligible, 1);
});

test('initialize RPC error fails pre-accept and never sends initialized', async (t) => {
  const server = createMockServer({ mode: 'initialize-error' });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, true);
  assert.ok(outcome.spawnError);
  assert.equal(outcome.spawnError.code, APP_SERVER_ERROR_CODES.RPC_ERROR);
  assert.match(outcome.spawnError.message, /initialize exploded/);
  assert.equal(server.initializedCount, 0);
  assert.equal(server.threadStartCount, 0);
  assert.equal(server.turnStartCount, 0);
  assert.equal(transport.getStats().activeConnections, 0);
  assert.equal(transport.getStats().totalFallbacksEligible, 1);
});

test('disconnect during initialize is pre-accept fallbackEligible', async (t) => {
  const server = createMockServer({ mode: 'initialize-close' });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, true);
  assert.ok(outcome.spawnError);
  assert.equal(outcome.spawnError.code, APP_SERVER_ERROR_CODES.CONNECTION_CLOSED);
  assert.equal(outcome.turnId, '');
  assert.equal(server.initializedCount, 0);
  assert.equal(transport.getStats().activeConnections, 0);
  assert.equal(transport.getStats().totalFallbacksEligible, 1);
});

test('initialize timeout is pre-accept with timedOut true and fallbackEligible true', async (t) => {
  const server = createMockServer({ mode: 'initialize-hang' });
  const transport = createTransport(server, { initializeTimeoutMs: 40 });
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, true);
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.spawnError, null);
  assert.equal(outcome.errorCode, APP_SERVER_ERROR_CODES.INITIALIZE_TIMEOUT);
  assert.ok(outcome.elapsedMs < 3000);
  assert.equal(server.initializedCount, 0);
  assert.equal(transport.getStats().activeConnections, 0);
  assert.equal(transport.getStats().totalFallbacksEligible, 1);
});

test('turn/start explicit RPC rejection is pre_submit_or_rejected with no turnId', async (t) => {
  const server = createMockServer({ mode: 'turn-start-error' });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, true);
  assert.equal(outcome.acceptanceState, 'pre_submit_or_rejected');
  assert.equal(outcome.submitted, false);
  assert.equal(outcome.turnId, '');
  assert.equal(outcome.state.accepted, false);
  assert.equal(outcome.threadId, 'thr_1_1');
  assert.ok(outcome.spawnError);
  assert.equal(outcome.spawnError.code, APP_SERVER_ERROR_CODES.RPC_ERROR);
  assert.match(outcome.spawnError.message, /turn start rejected/);
  assert.equal(transport.getStats().totalFallbacksEligible, 1);
});

test('lost turn/start response is submitted_unknown and never fallback-eligible', async (t) => {
  const server = createMockServer({ mode: 'turn-start-hang' });
  const transport = createTransport(server, { requestTimeoutMs: 40 });
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, false);
  assert.equal(outcome.acceptanceState, 'submitted_unknown');
  assert.equal(outcome.submitted, true);
  assert.equal(outcome.state.acceptanceState, 'submitted_unknown');
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.spawnError, null);
  assert.equal(outcome.errorCode, APP_SERVER_ERROR_CODES.REQUEST_TIMEOUT);
  assert.match(outcome.state.lastError, /outcome is unknown/i);
  assert.equal(server.turnStartCount, 1);
  assert.equal(transport.getStats().totalFallbacksEligible, 0);
  assert.equal(transport.getStats().activeConnections, 0);
});

test('transport disconnect while awaiting turn/start response is submitted_unknown', async (t) => {
  const server = createMockServer({ mode: 'turn-start-hang' });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const turnPromise = transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  const waitUntil = Date.now() + 1000;
  while (server.turnStartCount === 0 && Date.now() < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(server.turnStartCount, 1);
  server.lastChild.exit(7, null);
  const outcome = await turnPromise;
  assert.equal(outcome.acceptanceState, 'submitted_unknown');
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.fallbackEligible, false);
  assert.equal(outcome.submitted, true);
  assert.ok(outcome.spawnError);
  assert.equal(outcome.spawnError.code, APP_SERVER_ERROR_CODES.CONNECTION_CLOSED);
  assert.equal(server.turnStartCount, 1);
  assert.equal(transport.getStats().totalFallbacksEligible, 0);
});

test('disconnect after turn/start acceptance keeps IDs and forbids blind fallback', async (t) => {
  const server = createMockServer({ mode: 'accepted-close' });
  const transport = createTransport(server);
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.fallbackEligible, false);
  assert.equal(outcome.state.accepted, true);
  assert.equal(outcome.state.fallbackEligible, false);
  assert.equal(outcome.threadId, 'thr_1_1');
  assert.equal(outcome.turnId, 'turn_1');
  assert.equal(outcome.state.threadId, 'thr_1_1');
  assert.equal(outcome.state.turnId, 'turn_1');
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.spawnError, null);
  assert.equal(outcome.exitCode, 9);
  assert.equal(outcome.state.text, 'Partial');
  assert.equal(transport.getStats().activeConnections, 0);
  assert.equal(transport.getStats().totalFallbacksEligible, 0);
  // No blind re-send: exactly one spawn and one turn/start.
  assert.equal(server.spawnCalls.length, 1);
  assert.equal(server.turnStartCount, 1);
});

test('pool respects maxConnections and evicts the least recently used idle connection', async (t) => {
  const server = createMockServer({ replies: [['A.'], ['B.']] });
  const transport = createTransport(server, { maxConnections: 1 });
  t.after(() => transport.close());

  const first = await transport.executeTurn({
    opts: { prompt: 'first', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(first.accepted, true);
  assert.equal(transport.getStats().activeConnections, 1);

  const second = await transport.executeTurn({
    opts: { prompt: 'second', cwd: cwdB, timeoutSec: 5 },
  });
  assert.equal(second.accepted, true);
  assert.equal(second.state.text, 'B.');
  assert.equal(transport.getStats().activeConnections, 1);
  assert.equal(server.spawnCalls.length, 2);
  assert.equal(server.children[0].exitEmitted, true);
  assert.equal(server.children[1].exitEmitted, false);
});

test('full pool with every connection busy throws POOL_BUSY and never evicts in-flight turns', async (t) => {
  const server = createMockServer({ holdTurn: true });
  const transport = createTransport(server, { maxConnections: 1 });
  t.after(() => transport.close());

  const runningTurn = transport.executeTurn({
    opts: { prompt: 'hold the only slot', cwd: cwdA, timeoutSec: 5 },
  });
  await server.turnReady.promise;
  await new Promise((resolve) => setImmediate(resolve));

  const blocked = await transport.executeTurn({
    opts: { prompt: 'needs another workspace', cwd: cwdB, timeoutSec: 5 },
  });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.fallbackEligible, true);
  assert.equal(blocked.acceptanceState, 'pre_submit_or_rejected');
  assert.ok(blocked.spawnError);
  assert.equal(blocked.spawnError.code, APP_SERVER_ERROR_CODES.POOL_BUSY);
  assert.equal(server.spawnCalls.length, 1, 'no additional connection may be spawned while the pool is full');
  assert.equal(server.children[0].exitEmitted, false, 'the busy connection must not be evicted or killed');

  server.completeTurn('');
  const outcome = await runningTurn;
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.state.text, 'Part 1');
  assert.equal(transport.getStats().activeConnections, 1);
});

test('idle connections are reclaimed after idleTtlMs', async (t) => {
  const server = createMockServer({ replies: [['Idle.']] });
  const transport = createTransport(server, { idleTtlMs: 30 });
  t.after(() => transport.close());

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.state.text, 'Idle.');
  assert.equal(transport.getStats().activeConnections, 1);

  const waitUntil = Date.now() + 2000;
  while (transport.getStats().activeConnections > 0 && Date.now() < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(transport.getStats().activeConnections, 0);
  assert.equal(server.children[0].exitEmitted, true);
  assert.equal(transport.getStats().totalTurns, 1);
});

test('close() cleans up every pooled connection and getStats() is accurate', async (t) => {
  const server = createMockServer({ replies: [['One.'], ['Two.']] });
  const transport = createTransport(server);

  const first = await transport.executeTurn({
    opts: { prompt: 'one', cwd: cwdA, timeoutSec: 5 },
  });
  const second = await transport.executeTurn({
    opts: { prompt: 'two', cwd: cwdB, timeoutSec: 5 },
  });
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.deepEqual(transport.getStats(), {
    kind: 'app-server',
    activeConnections: 2,
    inFlightTurns: 0,
    totalTurns: 2,
    totalFallbacksEligible: 0,
  });
  assert.equal(server.spawnCalls.length, 2);
  assert.equal(server.initializeCount, 2);

  await transport.close();
  assert.equal(transport.getStats().activeConnections, 0);
  assert.equal(transport.getStats().inFlightTurns, 0);
  assert.equal(transport.getStats().totalTurns, 2);
  assert.equal(transport.getStats().totalFallbacksEligible, 0);
  for (const child of server.children) {
    assert.equal(child.exitEmitted, true);
    assert.ok(child.killSignals.includes('SIGTERM'));
  }

  // close() is idempotent and no connection remains for steer/interrupt.
  await transport.close();
  const steer = await transport.steer({ cwd: cwdA, threadId: 'thr_1_1', turnId: 'turn_1' });
  assert.equal(steer.ok, false);
  assert.equal(steer.code, 'NO_ACTIVE_TURN');
});

test('killTree is used as the force-kill fallback when the child ignores SIGTERM', async () => {
  const server = createMockServer({ replies: [['Stubborn.']] });
  const killTreeCalls = [];
  // Child that never exits on SIGTERM; killTree(force) is the escalation path.
  const stubbornSpawn = (command, args, options) => {
    const child = server.spawnFn(command, args, options);
    child.kill = (signal = 'SIGTERM') => {
      const value = String(signal);
      child.killSignals.push(value);
      if (value === 'SIGKILL') child.exit(0, value);
      return true;
    };
    return child;
  };
  const transport = new AppServerTransport({
    binPath: '/fake/codex',
    spawnFn: stubbornSpawn,
    baseEnv: { PATH: 'C:\\Windows\\System32' },
    killTree: (pid, options) => {
      killTreeCalls.push({ pid, options });
      if (options && options.force === true) {
        const child = server.children.find((item) => item.pid === pid);
        if (child && !child.exitEmitted) child.exit(0, 'SIGKILL');
      }
      return { ok: true, method: 'mock-kill-tree' };
    },
  });

  const outcome = await transport.executeTurn({
    opts: { prompt: 'hi', cwd: cwdA, timeoutSec: 5 },
  });
  assert.equal(outcome.accepted, true);
  await transport.close();
  assert.equal(server.children[0].exitEmitted, true);
  assert.ok(killTreeCalls.some((call) => call.options && call.options.force === true));
  assert.equal(transport.getStats().activeConnections, 0);
});
