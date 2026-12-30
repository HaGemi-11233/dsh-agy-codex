/**
 * Batch D（方案 A）Wave 3 - Chunk M acceptance.
 *
 * Covers the AGY thin client entry:
 *   - bridge-client AbortSignal propagation and cancellation-domain isolation;
 *   - mcp-stdio requests cancellation (notifications/cancelled);
 *   - dsh_wait/codex_wait three-level deadlines and negative timeoutSec refusal;
 *   - long-wait Steer quick break + read-only timing probe (unverified/fail-closed);
 *   - dsh_dispatch_chunks optional merged first wait without re-dispatch;
 *   - ConversationService track-A empty create/reconcile/archive/undo.
 *
 * All files live under os.tmpdir(); no child process is spawned and the default
 * $HOME is never read or written.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  callBridge,
  createBridgeAbortError,
  resetBridgeClientStateForTests,
} from '../clients/agy-plugin/bin/lib/bridge-client.mjs';
import { startMcpStdioServer } from '../clients/agy-plugin/bin/lib/mcp-stdio.mjs';
import { writeSteerSignal } from '../clients/agy-plugin/bin/lib/steer-signal.mjs';
import {
  dispatchTool,
  readWaitTimingProbe,
} from '../clients/agy-plugin/bin/tri-agy-mcp.mjs';

const temporaryDirs = [];
after(() => {
  for (const dir of temporaryDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `d-m-main-${label}-`));
  temporaryDirs.push(dir);
  return dir;
}

const ENV_KEYS = [
  'DSH_AGY_CLIENT_FILE',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_STEER_SIGNAL_FILE',
  'DSH_BRIDGE_HOOK_STEER_POLL_MS',
  'DSH_BRIDGE_HOOK_STEER_CHECK',
  'DSH_BRIDGE_CACHE_DEADLINE_AT',
  'DSH_BRIDGE_VERBOSE_RESPONSE',
  'DSH_BRIDGE_CLIENT_ID',
];

async function withEnv(overrides, fn) {
  const previous = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = String(value);
    }
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function sendJson(res, payload, status = 200) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function startServer(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let body = null;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const record = {
        method: req.method,
        pathname: new URL(req.url || '/', 'http://127.0.0.1').pathname,
        headers: req.headers,
        body,
        aborted: false,
        res,
      };
      res.on('close', () => {
        if (!res.writableEnded) record.aborted = true;
      });
      requests.push(record);
      try {
        const result = await handler(record, requests);
        if (!result) return;
        if (res.writableEnded) return;
        sendJson(res, result.body !== undefined ? result.body : result, result.status || 200);
      } catch {
        if (!res.writableEnded) sendJson(res, { ok: false, code: 'MOCK_FAILED' }, 500);
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function writeDiscovery(dir, port, extra = {}) {
  const file = path.join(dir, 'dsh-agy-client.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: 1,
        clientId: 'agy',
        host: '127.0.0.1',
        port,
        bootId: 'boot-dm',
        readSecret: 'r'.repeat(32),
        consultSecret: 'c'.repeat(32),
        execSecret: 'e'.repeat(32),
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
  return file;
}

function waitFor(predicate, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const STEER_FUTURE_MS = 60_000;

/* ------------------------------------------------------------------ *
 * 1. bridge-client cancellation + dedupe isolation
 * ------------------------------------------------------------------ */

test('D-M 1: bridge-client aborts pre/in-flight requests without rediscovery and isolates dedupe', async (t) => {
  const dir = tempDir('bridge-cancel');
  const server = await startServer(() => undefined);
  t.after(() => server.close());
  resetBridgeClientStateForTests();
  const discovery = writeDiscovery(dir, server.port);
  const env = { DSH_AGY_CLIENT_FILE: discovery };

  const before = server.requests.length;
  await assert.rejects(
    () => callBridge('/bridge/status', { env, scope: 'read', method: 'GET', signal: AbortSignal.abort() }),
    (error) => {
      assert.equal(error.code, 'BRIDGE_REQUEST_CANCELLED');
      assert.equal(error.name, 'AbortError');
      assert.notEqual(error.code, 'DSH_BRIDGE_OFFLINE');
      return true;
    },
  );
  assert.equal(server.requests.length, before, 'pre-aborted request must never reach HTTP');

  const controller = new AbortController();
  const inFlight = callBridge('/bridge/wait', {
    env,
    scope: 'read',
    method: 'POST',
    body: { sessionId: 'sess-cancel' },
    timeoutMs: 60_000,
    signal: controller.signal,
  });
  await waitFor(() => server.requests.length === 1);
  controller.abort();
  await assert.rejects(inFlight, (error) => error.code === 'BRIDGE_REQUEST_CANCELLED');
  await waitFor(() => server.requests[0].aborted === true);
  await delay(50);
  assert.equal(server.requests.length, 1, 'abort must not trigger a hotspot rediscovery retry');
  assert.equal(server.requests[0].pathname, '/bridge/wait');

  const first = new AbortController();
  const second = new AbortController();
  const firstCall = callBridge('/bridge/status', {
    env,
    method: 'GET',
    signal: first.signal,
  });
  const secondCall = callBridge('/bridge/status', {
    env,
    method: 'GET',
    signal: second.signal,
  });
  await waitFor(() => server.requests.length === 3);
  assert.equal(
    server.requests.filter((request) => request.pathname === '/bridge/status').length,
    2,
    'requests with independent cancellation domains must not share one inflight call',
  );
  first.abort();
  second.abort();
  await Promise.allSettled([firstCall, secondCall]);
  resetBridgeClientStateForTests();
  assert.equal(typeof createBridgeAbortError, 'function');
});

/* ------------------------------------------------------------------ *
 * 2. mcp-stdio request-level cancellation
 * ------------------------------------------------------------------ */

test('D-M 2: notifications/cancelled aborts only the matching request and suppresses its reply', async () => {
  const originalStdinOn = process.stdin.on;
  const originalStdinResume = process.stdin.resume;
  const originalStdoutWrite = process.stdout.write;
  const uncaughtBefore = new Set(process.listeners('uncaughtException'));
  const rejectionBefore = new Set(process.listeners('unhandledRejection'));
  let dataHandler = null;
  const capturedLines = [];

  process.stdin.on = function on(event, handler) {
    if (event === 'data') dataHandler = handler;
    return this;
  };
  process.stdin.resume = () => process.stdin;
  process.stdout.write = function write(chunk, encoding, callback) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && trimmed.includes('"jsonrpc"')) {
        capturedLines.push(trimmed);
      }
    }
    if (text.includes('"jsonrpc"')) {
      const cb = typeof encoding === 'function' ? encoding : callback;
      if (typeof cb === 'function') cb();
      return true;
    }
    return originalStdoutWrite.call(process.stdout, chunk, encoding, callback);
  };

  let seenContext = null;
  let releaseStarted;
  const started = new Promise((resolve) => {
    releaseStarted = resolve;
  });
  const feed = (frame) => {
    assert.ok(dataHandler, 'stdio data handler must be installed');
    dataHandler(Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8'));
  };
  const frames = () => {
    const messages = [];
    for (const text of capturedLines) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.jsonrpc === '2.0') messages.push(parsed);
      } catch {
        /* not a protocol frame */
      }
    }
    return messages;
  };

  startMcpStdioServer({
    name: 'd-m-stdio',
    tools: [
      { name: 'slow_tool', inputSchema: { type: 'object', properties: {} } },
      { name: 'fast_tool', inputSchema: { type: 'object', properties: {} } },
    ],
    async onToolCall(name, args, context) {
      if (name === 'fast_tool') return { ok: true, value: 'fast' };
      seenContext = context;
      releaseStarted();
      return new Promise((_, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });

  try {
    feed({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'slow_tool', arguments: {} },
    });
    await started;
    assert.equal(seenContext.requestId, 41);
    assert.equal(typeof seenContext.signal.aborted, 'boolean');
    assert.equal(seenContext.signal.aborted, false);

    feed({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 41 },
    });
    await waitFor(() => seenContext.signal.aborted === true);
    await delay(50);
    assert.equal(
      frames().some((message) => message.id === 41),
      false,
      'a cancelled request must not emit a normal response',
    );

    feed({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'fast_tool', arguments: {} },
    });
    await waitFor(() => frames().some((message) => message.id === 42));
    const reply = frames().find((message) => message.id === 42);
    assert.equal(reply.result.structuredContent.ok, true);
  } finally {
    process.stdin.on = originalStdinOn;
    process.stdin.resume = originalStdinResume;
    process.stdout.write = originalStdoutWrite;
    for (const listener of process.listeners('uncaughtException')) {
      if (!uncaughtBefore.has(listener)) process.removeListener('uncaughtException', listener);
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!rejectionBefore.has(listener)) process.removeListener('unhandledRejection', listener);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 3. negative timeoutSec + deadlines
 * ------------------------------------------------------------------ */

test('D-M 3: negative timeoutSec is rejected before any HTTP or fallback', async () => {
  const dir = tempDir('negative-timeout');
  await withEnv(
    { DSH_AGY_CLIENT_FILE: path.join(dir, 'missing.json'), DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer.json') },
    async () => {
      for (const tool of ['dsh_wait', 'codex_wait']) {
        const result = await dispatchTool(tool, {
          sessionId: 'sess-negative',
          jobId: 'job-negative',
          timeoutSec: -1,
        });
        assert.equal(result.isError, true, tool);
        assert.equal(result.structuredContent.code, 'INVALID_TIMEOUT_SEC', tool);
        assert.match(result.content[0].text, /negative values are rejected/i);
      }
    },
  );
});

test('D-M 4: dsh_wait caps only the current call and returns the original cacheDeadlineAt', async (t) => {
  const dir = tempDir('deadlines');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/wait') {
      return { body: { ok: true, waitStatus: 'completed', sessionId: 'sess-deadline', nextSeq: 2 } };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  const now = Date.now();
  const cacheDeadlineAt = now + 270_000;
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer.json'),
      DSH_BRIDGE_CACHE_DEADLINE_AT: undefined,
    },
    async () => {
      const result = await dispatchTool('dsh_wait', {
        sessionId: 'sess-deadline',
        timeoutSec: 1,
        cacheDeadlineAt,
        deadlineAtMs: now + 240_000,
      });
      assert.notEqual(result.isError, true);
      const structured = result.structuredContent;
      assert.equal(structured.cacheDeadlineAt, cacheDeadlineAt);
      assert.equal(structured.callDeadlineAtMs, structured.deadlineAtMs);
      assert.ok(structured.callDeadlineAtMs <= now + 240_000 + 5_000);
      assert.ok(structured.callDeadlineAtMs >= now + 240_000);
      const sent = server.requests.find((request) => request.pathname === '/bridge/wait');
      assert.ok(sent);
      assert.equal(Object.hasOwn(sent.body, 'cacheDeadlineAt'), false);
      assert.equal(Object.hasOwn(sent.body, 'callDeadlineAtMs'), false);
      assert.equal(Object.hasOwn(sent.body, 'deadlineAtMs'), false);
    },
  );
});

/* ------------------------------------------------------------------ *
 * 4. Steer quick break + no-CDP timing probe
 * ------------------------------------------------------------------ */

test('D-M 5: dsh_wait Steer aborts the in-flight HTTP in <2s and reports the unified shape', async (t) => {
  const dir = tempDir('steer-wait');
  const server = await startServer(() => undefined);
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  const signalPath = path.join(dir, 'steer-interrupt.json');
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: signalPath,
      DSH_BRIDGE_HOOK_STEER_POLL_MS: 250,
    },
    async () => {
      const started = performance.now();
      const pending = dispatchTool('dsh_wait', {
        sessionId: 'sess-steer',
        timeoutSec: 30,
        sinceSeq: 4,
      });
      await waitFor(() => server.requests.length === 1);
      const wrote = writeSteerSignal(signalPath, {
        scope: 'global',
        timestamp: Date.now() + STEER_FUTURE_MS,
        reason: 'user_input_steer',
      });
      assert.equal(wrote.ok, true);
      const result = await Promise.race([
        pending,
        delay(4000).then(() => {
          throw new Error('Steer wait did not settle');
        }),
      ]);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2000, `Steer quick break took ${elapsed}ms`);
      const structured = result.structuredContent;
      assert.equal(structured.ok, true);
      assert.equal(structured.waitStatus, 'steer_interrupted');
      assert.equal(structured.reason, 'user_input_steer');
      assert.equal(structured.steerInterrupted, true);
      assert.equal(structured.backgroundRunning, true);
      assert.equal(structured.sessionId, 'sess-steer');
      assert.equal(structured.nextSeq, 4);
      await waitFor(() => server.requests[0].aborted === true);
      await delay(50);
      assert.equal(server.requests.length, 1, 'Steer abort must not trigger a retry');

      const probe = readWaitTimingProbe();
      assert.equal(probe.capabilityState, 'unverified');
      assert.equal(probe.verified, false);
      assert.equal(probe.effectiveActive, false);
      assert.equal(probe.failClosed, true);
      for (const label of ['T0', 'T1', 'T2', 'T3', 'T4', 'T5']) {
        assert.equal(typeof probe.points[label], 'number', label);
      }
    },
  );
});

test('D-M 5b: an optional composer-submission monitor also cuts the wait immediately', async (t) => {
  const dir = tempDir('steer-composer');
  const server = await startServer(() => undefined);
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  let handler = null;
  const monitor = {
    get onComposerSubmitted() {
      return handler;
    },
    set onComposerSubmitted(value) {
      handler = value;
    },
  };
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer.json'),
      DSH_BRIDGE_HOOK_STEER_POLL_MS: 250,
    },
    async () => {
      const pending = dispatchTool(
        'dsh_wait',
        { sessionId: 'sess-composer', timeoutSec: 30, sinceSeq: 2 },
        { composerMonitor: monitor },
      );
      await waitFor(() => server.requests.length === 1);
      assert.equal(typeof monitor.onComposerSubmitted, 'function');
      monitor.onComposerSubmitted({ type: 'composer_submitted' });
      const result = await Promise.race([
        pending,
        delay(2000).then(() => {
          throw new Error('composer monitor did not interrupt the wait');
        }),
      ]);
      assert.equal(result.structuredContent.waitStatus, 'steer_interrupted');
      assert.equal(result.structuredContent.sessionId, 'sess-composer');
      assert.equal(result.structuredContent.nextSeq, 2);
      assert.equal(monitor.onComposerSubmitted, null);
      await waitFor(() => server.requests[0].aborted === true);
    },
  );
});

/* ------------------------------------------------------------------ *
 * 5. dsh_dispatch_chunks merged first wait
 * ------------------------------------------------------------------ */

function chunkRequest() {
  return {
    chunks: [
      {
        chunkId: 'M',
        ownedFiles: ['a.mjs'],
        prompt: 'do the thing',
      },
    ],
  };
}

test('D-M 6: dispatch executes first, then waits in the read domain with sinceSeq and safe defaults', async (t) => {
  const dir = tempDir('dispatch-merge');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/chunks/dispatch') {
      return {
        body: {
          ok: true,
          dispatched: [{ chunkId: 'M', ok: true, sessionId: 'sess-M', sinceSeq: 7 }],
          targets: [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 7 }],
        },
      };
    }
    if (record.pathname === '/bridge/wait-batch') {
      return {
        body: {
          ok: true,
          waitStatus: 'completed',
          results: [{ chunkId: 'M', sessionId: 'sess-M', status: 'completed' }],
        },
      };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer.json'),
    },
    async () => {
      const result = await dispatchTool('dsh_dispatch_chunks', {
        ...chunkRequest(),
        waitTimeoutSec: 5,
      });
      assert.notEqual(result.isError, true);
      const requests = server.requests;
      assert.deepEqual(
        requests.map((request) => request.pathname),
        ['/bridge/chunks/dispatch', '/bridge/wait-batch'],
      );
      assert.equal(requests[0].headers.authorization, `Bearer ${'e'.repeat(32)}`);
      assert.equal(requests[1].headers.authorization, `Bearer ${'r'.repeat(32)}`);
      assert.equal(requests[1].body.returnWhen, 'all_or_urgent');
      assert.equal(requests[1].body.waitMode, 'turn_end');
      assert.equal(requests[1].body.targets[0].sinceSeq, 7);
      assert.equal(requests[1].body.timeoutSec, 5);

      const structured = result.structuredContent;
      assert.deepEqual(structured.targets, [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 7 }]);
      assert.equal(structured.dispatched[0].sessionId, 'sess-M');
      assert.equal(structured.firstWait.merged, true);
      assert.equal(structured.firstWait.status, 'completed');
    },
  );
});

test('D-M 7: dispatch first-wait failure keeps handles and never re-dispatches', async (t) => {
  const dir = tempDir('dispatch-fail');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/chunks/dispatch') {
      return {
        body: {
          ok: true,
          dispatched: [{ chunkId: 'M', ok: true, sessionId: 'sess-M', sinceSeq: 2 }],
          targets: [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 2 }],
        },
      };
    }
    if (record.pathname === '/bridge/wait-batch') {
      return { status: 500, body: { ok: false, code: 'WAIT_FAILED', error: 'mock wait down' } };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer.json'),
    },
    async () => {
      const result = await dispatchTool('dsh_dispatch_chunks', {
        ...chunkRequest(),
        waitTimeoutSec: 5,
      });
      assert.equal(server.requests.filter((r) => r.pathname === '/bridge/chunks/dispatch').length, 1);
      assert.equal(server.requests.filter((r) => r.pathname === '/bridge/wait-batch').length, 1);
      await delay(50);
      assert.equal(server.requests.filter((r) => r.pathname === '/bridge/chunks/dispatch').length, 1);
      const structured = result.structuredContent;
      assert.equal(structured.waitStatus, 'wait_failed');
      assert.equal(structured.targets[0].sessionId, 'sess-M');
      assert.equal(structured.firstWait.status, 'failed');
      assert.equal(structured.dispatched[0].sessionId, 'sess-M');
    },
  );
});

test('D-M 8: dispatch first-wait Steer interruption preserves dispatched handles and targets', async (t) => {
  const dir = tempDir('dispatch-steer');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/chunks/dispatch') {
      return {
        body: {
          ok: true,
          dispatched: [{ chunkId: 'M', ok: true, sessionId: 'sess-M', sinceSeq: 3 }],
          targets: [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 3 }],
        },
      };
    }
    return undefined;
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  const signalPath = path.join(dir, 'steer-interrupt.json');
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: signalPath,
      DSH_BRIDGE_HOOK_STEER_POLL_MS: 250,
    },
    async () => {
      const pending = dispatchTool('dsh_dispatch_chunks', {
        ...chunkRequest(),
        waitTimeoutSec: 10,
      });
      await waitFor(() => server.requests.length === 2);
      writeSteerSignal(signalPath, {
        scope: 'global',
        timestamp: Date.now() + STEER_FUTURE_MS,
        reason: 'user_input_steer',
      });
      const result = await Promise.race([
        pending,
        delay(4000).then(() => {
          throw new Error('dispatch first wait did not settle after Steer');
        }),
      ]);
      await delay(50);
      assert.equal(server.requests.filter((r) => r.pathname === '/bridge/chunks/dispatch').length, 1);
      const structured = result.structuredContent;
      assert.equal(structured.waitStatus, 'steer_interrupted');
      assert.equal(structured.steerInterrupted, true);
      assert.equal(structured.targets[0].sessionId, 'sess-M');
      assert.equal(structured.dispatched[0].sessionId, 'sess-M');
      assert.equal(structured.firstWait.status, 'steer_interrupted');
    },
  );
});

test('D-M 8b: dsh_pilots reports bridge pilots and keeps wait proof unverified/fail-closed', async (t) => {
  const dir = tempDir('pilots');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/settings') {
      return {
        body: {
          ok: true,
          revision: 5,
          view: {
            pilots: {
              asyncEventWake: { effectiveActive: true },
              bridgeCapsule: { effectiveActive: false },
            },
          },
        },
      };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  await withEnv(
    {
      DSH_AGY_CLIENT_FILE: discovery,
      DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer.json'),
    },
    async () => {
      const status = await dispatchTool('dsh_pilots', { action: 'status' });
      assert.notEqual(status.isError, true);
      const structured = status.structuredContent;
      assert.equal(structured.ok, true);
      assert.equal(structured.revision, 5);
      assert.equal(structured.pilot.asyncEventWake, true);
      assert.equal(structured.pilot.bridgeCapsule, false);
      assert.equal(structured.waitSteerProbe.capabilityState, 'unverified');
      assert.equal(structured.waitSteerProbe.verified, false);
      assert.equal(structured.waitSteerProbe.effectiveActive, false);
      assert.equal(structured.waitSteerProbe.failClosed, true);

      const calibrate = await dispatchTool('dsh_pilots', {
        action: 'calibrate_host_budget',
        tierSec: 75,
      });
      assert.equal(calibrate.isError, true);
      assert.equal(calibrate.structuredContent.code, 'HOST_BUDGET_PROVE_UNAVAILABLE');
    },
  );
});

/* ------------------------------------------------------------------ *
 * 6. ConversationService track A
 * ------------------------------------------------------------------ */

test('D-M 9: track A uses local ConversationService, verifies readback, and never leaks the CSRF token', async (t) => {
  const dir = tempDir('track-a');
  const token = 'csrf-dm-secret-token';
  const conversations = new Map([
    [
      'src-1',
      {
        id: 'src-1',
        title: 'Source',
        metadata: { projectId: 'proj-A', environmentId: 'env-1' },
        state: { runState: 'RUN_STATE_IDLE' },
        createdAt: Date.now(),
      },
    ],
  ]);
  let nextId = 0;

  const serviceServer = await startServer((record, requests) => {
    const method = record.pathname.split('/').pop();
    if (method === 'GetConversation') {
      const conversation = conversations.get(record.body?.conversationId);
      return { body: conversation ? { conversation } : {} };
    }
    if (method === 'CreateConversation') {
      nextId += 1;
      const id = `new-${nextId}`;
      const conversation = {
        id,
        title: record.body?.title || '',
        metadata: {
          projectId: record.body?.projectId,
          environmentId: record.body?.environmentId,
        },
        state: { runState: 'RUN_STATE_IDLE' },
        createdAt: Date.now(),
      };
      conversations.set(id, conversation);
      return { body: { conversation } };
    }
    if (method === 'ListConversations') {
      return { body: { conversations: Array.from(conversations.values()) } };
    }
    if (method === 'UpdateConversation') {
      const conversation = conversations.get(record.body?.conversationId);
      if (conversation && record.body?.annotations && typeof record.body.annotations === 'object') {
        conversation.annotations = { ...(conversation.annotations || {}), ...record.body.annotations };
      }
      return { body: { ok: true } };
    }
    return { body: {} };
  });
  t.after(() => serviceServer.close());

  const bridgeServer = await startServer(() => ({ body: { ok: true } }));
  t.after(() => bridgeServer.close());
  const discovery = writeDiscovery(dir, bridgeServer.port);

  await withEnv({ DSH_AGY_CLIENT_FILE: discovery }, async () => {
    const serviceEnv = {
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${serviceServer.port}`,
      ANTIGRAVITY_CSRF_TOKEN: token,
    };
    const context = { env: serviceEnv };

    const created = await dispatchTool(
      'dsh_session_manage',
      { action: 'createEmpty', sourceConversationId: 'src-1', title: 'Handoff', expectedProjectId: 'proj-A' },
      context,
    );
    assert.notEqual(created.isError, true);
    assert.equal(created.structuredContent.ok, true);
    assert.equal(created.structuredContent.targetConversationId, 'new-1');
    assert.equal(created.structuredContent.trackA, 'conversation_service');
    assert.equal(JSON.stringify(created).includes(token), false);

    const target = conversations.get('new-1');
    const reconciled = await dispatchTool(
      'dsh_session_manage',
      {
        action: 'reconcile',
        projectId: target.metadata.projectId,
        environmentId: target.metadata.environmentId,
        title: target.title,
        startedAt: target.createdAt,
        windowMs: 60_000,
      },
      context,
    );
    assert.equal(reconciled.structuredContent.ok, true);
    assert.equal(reconciled.structuredContent.conversationId, 'new-1');
    assert.equal(JSON.stringify(reconciled).includes(token), false);

    const archived = await dispatchTool(
      'dsh_session_manage',
      { action: 'archive', conversationId: 'new-1' },
      context,
    );
    assert.equal(archived.structuredContent.archived, true, JSON.stringify(archived));
    assert.equal(conversations.get('new-1').annotations.archived, true);

    const undone = await dispatchTool(
      'dsh_session_manage',
      { action: 'undo' },
      context,
    );
    assert.equal(undone.structuredContent.archived, false);
    assert.equal(conversations.get('new-1').annotations.archived, false);
    assert.equal(JSON.stringify(undone).includes(token), false);

    assert.equal(bridgeServer.requests.length, 0, 'track A must not forward the CSRF token to the bridge');
    const csrfHeaders = serviceServer.requests.map((request) => request.headers['x-codeium-csrf-token']);
    assert.ok(csrfHeaders.length > 0);
    assert.ok(csrfHeaders.every((value) => value === token));
  });
});
