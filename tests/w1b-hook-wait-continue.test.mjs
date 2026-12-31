/**
 * W1b acceptance tests: PreToolUse unique waitId injection + PostToolUse
 * still_running_budget no-thinking continuation + rollback switch + hooks.json
 * contract.
 *
 * Everything is in-process: a real HTTP loopback mock bridge + in-memory
 * WaitReceiptStore, no subprocesses, safe for the sandbox.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WaitReceiptStore } from '../dsh-plugin/lib/core/wait-receipt.mjs';
import {
  buildWaitIdOverwrite,
  handlePreToolUse,
  isWaitContinueHookEnabled,
  matchCodexWaitTool,
  matchDshTool,
} from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import {
  isWaitContinueEnabled,
  matchWaitTool,
  readWaitContinueConfig,
  runPostToolUse,
} from '../clients/agy-plugin/bin/hook-post-tool-use.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CLIENT_ROOT = path.join(REPO_ROOT, 'clients', 'agy-plugin');

/* ------------------------------------------------------------------ *
 * In-memory mock bridge (HTTP loopback + WaitReceiptStore)
 * ------------------------------------------------------------------ */

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve(json);
    });
    req.on('error', reject);
  });
}

async function createMockBridge(t) {
  const store = new WaitReceiptStore();
  const requests = [];
  const scripts = new Map();
  const codexWaitScripts = new Map();
  let receiptHandler = null;
  let codexStatusView = null;

  const server = http.createServer(async (req, res) => {
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(text)),
      });
      res.end(text);
    };
    try {
      const body = req.method === 'POST' ? await readRequestBody(req) : null;
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      requests.push({ path: pathname, method: req.method, body, headers: req.headers });

      if (pathname === '/bridge/wait/receipt') {
        if (typeof receiptHandler === 'function') {
          const custom = await receiptHandler(body || {});
          if (custom) {
            send(custom.status || 200, custom.body);
            return;
          }
        }
        const waitId = String(body?.waitId || '').trim();
        const receipt = waitId ? store.get(waitId) : null;
        if (!receipt) {
          send(404, { ok: false, found: false, code: 'WAIT_RECEIPT_NOT_FOUND', waitId });
          return;
        }
        send(200, { ok: true, found: true, waitId, receipt });
        return;
      }

      if (pathname === '/bridge/wait' || pathname === '/bridge/wait-batch') {
        const isBatch = pathname === '/bridge/wait-batch';
        const waitId = String(body?.waitId || '').trim();
        const script = scripts.get(waitId);
        if (!script || script.length === 0) {
          send(500, { ok: false, code: 'NO_SCRIPT', error: 'no scripted wait response' });
          return;
        }
        const next = script.length > 1 ? script.shift() : script[0];
        const responseBody = typeof next === 'function' ? next(body) : next;
        if (!responseBody || responseBody.ok === false) {
          send(400, responseBody || { ok: false, code: 'BAD_SCRIPT' });
          return;
        }
        const receipt = store.record({
          waitId,
          kind: isBatch ? 'wait-batch' : 'wait',
          response: responseBody,
          durationMs: 5,
          ...(isBatch && Array.isArray(body?.targets) ? { targets: body.targets } : {}),
          ...(!isBatch && body?.sessionId ? { sessionId: body.sessionId } : {}),
        });
        send(200, {
          ...responseBody,
          waitId: receipt.waitId,
          receiptStatus: receipt.receiptStatus,
          exitReason: receipt.exitReason,
          targetCursors: receipt.targetCursors,
          observability: receipt.observability,
        });
        return;
      }

      if (pathname === '/bridge/peer/codex/status') {
        const jobId = String(body?.jobId || '').trim();
        const custom = typeof codexStatusView === 'function' ? await codexStatusView(body || {}) : codexStatusView;
        send(200, {
          ok: true,
          provider: 'codex',
          jobId,
          waitStatus: 'still_running',
          taskStatus: 'running',
          ...(custom && typeof custom === 'object' ? custom : {}),
        });
        return;
      }

      if (pathname === '/bridge/peer/codex/wait') {
        const jobId = String(body?.jobId || '').trim();
        const script = codexWaitScripts.get(jobId);
        if (!script || script.length === 0) {
          send(500, { ok: false, code: 'NO_CODEX_WAIT_SCRIPT', error: 'no scripted codex wait response' });
          return;
        }
        const next = script.length > 1 ? script.shift() : script[0];
        const responseBody = typeof next === 'function' ? await next(body) : next;
        if (!responseBody || responseBody.ok === false) {
          send(400, responseBody || { ok: false, code: 'BAD_SCRIPT' });
          return;
        }
        send(200, { provider: 'codex', jobId, ...responseBody });
        return;
      }

      if (pathname === '/bridge/peer/codex/cancel') {
        send(200, { ok: true, provider: 'codex', jobId: body?.jobId || null, taskStatus: 'cancelled' });
        return;
      }

      send(404, { ok: false, code: 'NOT_FOUND' });
    } catch (error) {
      send(500, { ok: false, code: 'MOCK_ERROR', error: String(error?.message || error) });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const discoveryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-w1b-hook-'));
  const discoveryFile = path.join(discoveryDir, 'dsh-agy-client.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      clientId: 'agy',
      host: '127.0.0.1',
      port,
      readSecret: 'r'.repeat(64),
      consultSecret: 'c'.repeat(64),
      execSecret: 'e'.repeat(64),
    }),
  );

  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => {
          fs.rmSync(discoveryDir, { recursive: true, force: true });
          resolve();
        });
      }),
  );

  const signalFile = path.join(discoveryDir, 'steer-interrupt.json');
  const deadlineStateFile = path.join(discoveryDir, 'wait-deadline-state.json');

  return {
    store,
    requests,
    discoveryFile,
    signalFile,
    deadlineStateFile,
    baseEnv: {
      DSH_AGY_CLIENT_FILE: discoveryFile,
      DSH_BRIDGE_STEER_SIGNAL_FILE: signalFile,
      DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: deadlineStateFile,
    },
    record(waitId, kind, response, targets) {
      return store.record({
        waitId,
        kind,
        response,
        durationMs: 5,
        ...(targets ? { targets } : {}),
        ...(kind === 'wait' && response?.sessionId ? { sessionId: response.sessionId } : {}),
      });
    },
    scriptWait(waitId, ...responses) {
      scripts.set(waitId, responses);
    },
    scriptCodexWait(jobId, ...responses) {
      codexWaitScripts.set(jobId, responses);
    },
    setCodexStatus(view) {
      codexStatusView = view;
    },
    codexWaitRequests() {
      return requests.filter((item) => item.path === '/bridge/peer/codex/wait');
    },
    codexStatusRequests() {
      return requests.filter((item) => item.path === '/bridge/peer/codex/status');
    },
    codexCancelRequests() {
      return requests.filter((item) => item.path === '/bridge/peer/codex/cancel');
    },
    setReceiptHandler(handler) {
      receiptHandler = handler;
    },
    waitRequests() {
      return requests.filter((item) => item.path === '/bridge/wait' || item.path === '/bridge/wait-batch');
    },
    receiptRequests() {
      return requests.filter((item) => item.path === '/bridge/wait/receipt');
    },
    clearRequests() {
      requests.length = 0;
    },
  };
}

function singleWaitToolCall(waitId, args = {}) {
  return {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 'session-1', sinceSeq: 0, ...args, ...(waitId ? { waitId } : {}) },
    },
  };
}

function codexWaitToolCall(jobId, args = {}) {
  return {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'codex_wait',
      Arguments: { jobId, ...args },
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. PreToolUse waitId injection
 * ------------------------------------------------------------------ */

test('PreToolUse: Lazy/Direct waitId injection, preserve args, keep existing waitId, switch off', () => {
  const lazyCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 's1', timeoutSec: 30, waitMode: 'turn_end' },
    },
  };
  const lazyMatched = matchDshTool(lazyCall);
  assert.equal(lazyMatched?.tool, 'dsh_wait');
  const lazyOverwrite = buildWaitIdOverwrite(lazyCall, lazyMatched, {});
  assert.ok(lazyOverwrite && typeof lazyOverwrite === 'object');
  assert.deepEqual(Object.keys(lazyOverwrite), ['Arguments']);
  assert.match(lazyOverwrite.Arguments.waitId, /^wrc_[0-9a-f-]+$/i);
  assert.equal(lazyOverwrite.Arguments.sessionId, 's1');
  assert.equal(lazyOverwrite.Arguments.timeoutSec, 30);
  assert.equal(lazyOverwrite.Arguments.waitMode, 'turn_end');
  assert.equal(lazyOverwrite.waitId, undefined, 'lazy overwrite must not add a top-level waitId');

  // lowercase `arguments` key is preserved as-is
  const lowerCall = {
    name: 'mcp_tool',
    args: {
      serverName: 'dsh',
      toolName: 'dsh_wait',
      arguments: { sessionId: 's2' },
    },
  };
  const lowerMatched = matchDshTool(lowerCall);
  assert.equal(lowerMatched?.form, 'lazy');
  const lowerOverwrite = buildWaitIdOverwrite(lowerCall, lowerMatched, {});
  assert.deepEqual(Object.keys(lowerOverwrite), ['arguments']);
  assert.match(lowerOverwrite.arguments.waitId, /^wrc_/);
  assert.equal(lowerOverwrite.arguments.sessionId, 's2');

  // direct / namespaced tool name injects top-level waitId
  const directCall = {
    name: 'mcp_dsh-bridge_dsh_dsh_wait',
    args: { sessionId: 's3', timeoutSec: 10 },
  };
  const directMatched = matchDshTool(directCall);
  assert.equal(directMatched?.form, 'direct');
  const directOverwrite = buildWaitIdOverwrite(directCall, directMatched, {});
  assert.deepEqual(Object.keys(directOverwrite), ['waitId']);
  assert.match(directOverwrite.waitId, /^wrc_/);

  // unique ids per call
  const directOverwrite2 = buildWaitIdOverwrite(directCall, directMatched, {});
  assert.notEqual(directOverwrite.waitId, directOverwrite2.waitId);

  // existing waitId is never overwritten
  const lazyExisting = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 's4', waitId: 'wrc_keep_lazy' },
    },
  };
  assert.equal(buildWaitIdOverwrite(lazyExisting, matchDshTool(lazyExisting), {}), null);
  const directExisting = {
    name: 'mcp_dsh-bridge_dsh_dsh_wait',
    args: { sessionId: 's5', waitId: 'wrc_keep_direct' },
  };
  assert.equal(buildWaitIdOverwrite(directExisting, matchDshTool(directExisting), {}), null);

  // non-dsh_wait tools are never injected
  const contextCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_context',
      Arguments: { sessionId: 's6' },
    },
  };
  assert.equal(buildWaitIdOverwrite(contextCall, matchDshTool(contextCall), {}), null);
  const foreignCall = { name: 'mcp_other_dsh_wait', args: { sessionId: 's7' } };
  assert.equal(matchDshTool(foreignCall), null);
  assert.equal(buildWaitIdOverwrite(foreignCall, matchDshTool(foreignCall), {}), null);

  // rollback switch off (case-insensitive) disables injection
  for (const value of ['off', 'OFF', '0', 'false', 'no', 'disabled']) {
    assert.equal(isWaitContinueHookEnabled({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: value }), false);
    assert.equal(
      buildWaitIdOverwrite(lazyCall, lazyMatched, { DSH_BRIDGE_HOOK_WAIT_CONTINUE: value }),
      null,
    );
  }
  assert.equal(isWaitContinueHookEnabled({}), true);
  assert.equal(isWaitContinueHookEnabled({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'on' }), true);
});

/* ------------------------------------------------------------------ *
 * 2. PostToolUse exact association & fail-open
 * ------------------------------------------------------------------ */

test('PostToolUse: fail-open without waitId / 404 / mismatched waitId / input.error / switch off', async (t) => {
  const bridge = await createMockBridge(t);

  // missing waitId: zero requests
  const noWaitIdResult = await runPostToolUse(
    { toolCall: singleWaitToolCall(null) },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(noWaitIdResult, {});
  assert.equal(bridge.requests.length, 0, 'missing waitId must not hit the bridge');

  // 404 WAIT_RECEIPT_NOT_FOUND
  const notFoundResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_unknown_id') },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(notFoundResult, {});
  assert.equal(bridge.receiptRequests().length, 1);
  assert.equal(bridge.waitRequests().length, 0);
  bridge.clearRequests();

  // receipt.waitId mismatch
  bridge.setReceiptHandler(async () => ({
    status: 200,
    body: {
      ok: true,
      found: true,
      waitId: 'wrc_other',
      receipt: {
        waitId: 'wrc_other',
        receiptStatus: 'still_running_budget',
        targetCursors: [{ sessionId: 'session-1', running: true, replyReceived: false, nextSeq: 0 }],
        mergedTargets: [{ sessionId: 'session-1', messages: [] }],
      },
    },
  }));
  const mismatchResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_mismatch') },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(mismatchResult, {});
  assert.equal(bridge.waitRequests().length, 0);
  bridge.setReceiptHandler(null);
  bridge.clearRequests();

  // input.error non-empty → immediate fail-open (zero requests)
  const errorResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_error_case'), error: 'tool call failed' },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(errorResult, {});
  assert.equal(bridge.requests.length, 0);

  // rollback switch off → zero HTTP requests
  const offResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_switch_off') },
    { env: { ...bridge.baseEnv, DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off' } },
  );
  assert.deepEqual(offResult, {});
  assert.equal(bridge.requests.length, 0);
  assert.equal(isWaitContinueEnabled({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'OFF' }), false);

  // non-bridge dsh_wait tool → fail-open without requests
  const foreign = await runPostToolUse(
    { toolCall: { name: 'mcp_other_dsh_wait', args: { waitId: 'wrc_x' } } },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(foreign, {});
  assert.equal(bridge.requests.length, 0);
  assert.equal(matchWaitTool({ name: 'mcp_other_dsh_wait', args: {} }), null);
});

/* ------------------------------------------------------------------ *
 * 3. PostToolUse status gate
 * ------------------------------------------------------------------ */

test('PostToolUse: completed/urgent/failed/cancelled/timeout pass through without continuation', async (t) => {
  const bridge = await createMockBridge(t);
  const cases = [
    ['completed', {
      ok: true,
      sessionId: 'session-1',
      status: 'completed',
      running: false,
      replyReceived: true,
      timedOut: false,
      stalled: false,
      messages: [{ seq: 1, role: 'assistant', text: 'done' }],
      lastSeq: 1,
    }],
    ['urgent', {
      ok: true,
      sessionId: 'session-1',
      status: 'waiting_for_user',
      blockedOnUserQuestion: true,
      running: true,
      replyReceived: false,
      timedOut: false,
      stalled: false,
      messages: [],
      lastSeq: 0,
    }],
    ['failed', {
      ok: false,
      code: 'MOCK_FAILED',
      error: 'failed',
      sessionId: 'session-1',
    }],
    ['cancelled', {
      ok: true,
      sessionId: 'session-1',
      status: 'cancelled',
      cancelReason: 'user stopped',
      running: false,
      replyReceived: false,
      timedOut: false,
      stalled: false,
      messages: [],
      lastSeq: 0,
    }],
    ['timeout', {
      ok: true,
      sessionId: 'session-1',
      status: 'timeout',
      running: false,
      replyReceived: false,
      timedOut: true,
      stalled: false,
      messages: [],
      lastSeq: 0,
    }],
  ];

  for (const [label, response] of cases) {
    bridge.clearRequests();
    const waitId = `wrc_gate_${label}`;
    bridge.record(waitId, 'wait', response);
    const result = await runPostToolUse(
      { toolCall: singleWaitToolCall(waitId) },
      { env: bridge.baseEnv },
    );
    assert.deepEqual(result, {}, `${label} must pass through as {}`);
    assert.equal(bridge.receiptRequests().length, 1, `${label} should only read the receipt`);
    assert.equal(bridge.waitRequests().length, 0, `${label} must never continue`);
  }
});

/* ------------------------------------------------------------------ *
 * 4. Single-target still_running_budget continuation
 * ------------------------------------------------------------------ */

test('PostToolUse: single still_running_budget continues with same waitId and merges zero-loss', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_single_continue';
  const sessionId = 'session-single';

  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
    sinceSeqUsed: 0,
  });
  bridge.scriptWait(waitId, {
    ok: true,
    sessionId,
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'part 2', meta: { final: true } }],
    lastSeq: 2,
  });

  const toolCall = singleWaitToolCall(waitId, {
    sessionId,
    sinceSeq: 0,
    timeoutSec: 120,
    waitMode: 'turn_end',
    compactUnsettled: true,
    stallTimeoutSec: 90,
    verbose: false,
  });
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '3',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '7',
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '150',
    DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '10',
  };

  const result = await runPostToolUse({ toolCall }, { env });
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);

  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'completed');
  assert.equal(payload.exitReason, 'completed');
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
  assert.equal(payload.messages[0].text, 'part 1');
  assert.equal(payload.messages[1].text, 'part 2');
  assert.equal(payload.messages.length, 2, 'no duplicated messages across rounds');
  assert.equal(payload.observability.waitId, waitId);
  assert.equal(payload.observability.receiptStatus, 'completed');
  assert.equal(payload.observability.continueCount, 1);
  assert.equal(payload.observability.hookContinued, true);
  assert.ok(Array.isArray(payload.targetCursors));

  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].path, '/bridge/wait');
  assert.equal(waits[0].body.waitId, waitId, 'continuation must reuse the same waitId');
  assert.equal(waits[0].body.sinceSeq, 0);
  assert.equal(waits[0].body.timeoutSec, 7);
  assert.equal(waits[0].body.timeoutMs, 7000);
  assert.equal(waits[0].body.sessionId, sessionId);
  assert.equal(waits[0].body.waitMode, 'turn_end');
  assert.equal(waits[0].body.compactUnsettled, true);
  assert.equal(waits[0].body.stallTimeoutSec, 90);
  assert.equal(waits[0].body.verbose, false);
  assert.ok(bridge.receiptRequests().length >= 2, 'must re-read the authoritative receipt');
});

test('PostToolUse: post-continuation receipt read failure falls back to the wait response', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_single_fallback';
  const sessionId = 'session-fallback';
  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
  });
  bridge.scriptWait(waitId, {
    ok: true,
    sessionId,
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'part 2' }],
    lastSeq: 2,
  });

  let queries = 0;
  bridge.setReceiptHandler(async () => {
    queries += 1;
    if (queries === 1) return null;
    return { status: 500, body: { ok: false, code: 'MOCK_RECEIPT_DOWN' } };
  });

  const result = await runPostToolUse(
    { toolCall: singleWaitToolCall(waitId, { sessionId }) },
    { env: bridge.baseEnv },
  );
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'completed');
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
  assert.equal(payload.messages[0].text, 'part 1');
  assert.equal(payload.messages[1].text, 'part 2');
});

/* ------------------------------------------------------------------ *
 * 5. Batch targets: per-target cursor + urgent early stop
 * ------------------------------------------------------------------ */

test('PostToolUse: batch advances only running target cursor and stops early on urgent', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_batch_continue';
  const doneSession = 'session-A';
  const runningSession = 'session-B';
  const targets = [
    { sessionId: doneSession, sinceSeq: 0, chunkId: 'chunkA' },
    { sessionId: runningSession, sinceSeq: 0, chunkId: 'chunkB' },
  ];

  bridge.record(
    waitId,
    'wait-batch',
    {
      ok: true,
      results: [
        {
          sessionId: doneSession,
          ok: true,
          status: 'completed',
          replyReceived: true,
          running: false,
          stalled: false,
          timedOut: false,
          messages: [{ seq: 1, role: 'assistant', text: 'A done' }],
          lastSeq: 1,
          sinceSeqUsed: 0,
        },
        {
          sessionId: runningSession,
          ok: true,
          status: 'running',
          replyReceived: false,
          running: true,
          stalled: false,
          timedOut: true,
          messages: [{ seq: 1, role: 'assistant', text: 'B early' }],
          lastSeq: 1,
          sinceSeqUsed: 0,
        },
      ],
      summary: {
        total: 2,
        replyReceived: 1,
        stillRunning: 1,
        stalled: 0,
        timeout: 0,
        failed: 0,
        waitingForUser: 0,
      },
      wakeReason: 'deadline',
      returnWhen: 'all_or_urgent',
    },
    targets,
  );

  bridge.scriptWait(waitId, {
    ok: true,
    results: [
      {
        sessionId: runningSession,
        ok: true,
        status: 'waiting_for_user',
        pendingApprovalsCount: 1,
        pendingAsksCount: 0,
        blockedOnUserQuestion: false,
        replyReceived: false,
        running: true,
        stalled: false,
        timedOut: false,
        messages: [{ seq: 2, role: 'assistant', text: 'B needs approval' }],
        lastSeq: 2,
        sinceSeqUsed: 0,
      },
    ],
    summary: {
      total: 1,
      replyReceived: 0,
      stillRunning: 1,
      stalled: 0,
      timeout: 0,
      failed: 0,
      waitingForUser: 0,
    },
    wakeReason: 'urgent_approval',
    returnWhen: 'all_or_urgent',
  });

  const toolCall = {
    name: 'mcp_dsh-bridge_dsh_dsh_wait',
    args: {
      targets,
      timeoutSec: 120,
      returnWhen: 'all_or_urgent',
      waitId,
    },
  };
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '3',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '5',
  };

  const result = await runPostToolUse({ toolCall }, { env });
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);

  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1, 'urgent must stop the continuation loop immediately');
  assert.equal(waits[0].path, '/bridge/wait-batch');
  assert.equal(waits[0].body.waitId, waitId);
  assert.equal(waits[0].body.timeoutSec, 5);
  assert.equal(waits[0].body.timeoutMs, 5000);
  assert.equal(waits[0].body.returnWhen, 'all_or_urgent');
  assert.equal(waits[0].body.targets.length, 1, 'only the unfinished target is continued');
  assert.equal(waits[0].body.targets[0].sessionId, runningSession);
  assert.equal(waits[0].body.targets[0].sinceSeq, 0);
  assert.equal(waits[0].body.targets[0].chunkId, 'chunkB');

  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'urgent');
  assert.equal(payload.exitReason, 'urgent_approval');
  assert.equal(payload.observability.continueCount, 1);
  assert.equal(payload.observability.hookContinued, true);
  assert.equal(payload.results.length, 2, 'both targets must be restored');

  const resultA = payload.results.find((item) => item.sessionId === doneSession);
  assert.ok(resultA, 'completed target A must not be lost');
  assert.equal(resultA.replyReceived, true);
  assert.equal(resultA.receiptStatus, 'completed');
  assert.deepEqual(resultA.messages.map((message) => message.seq), [1]);
  assert.equal(resultA.messages[0].text, 'A done');

  const resultB = payload.results.find((item) => item.sessionId === runningSession);
  assert.ok(resultB, 'urgent target B must be present');
  assert.equal(resultB.urgent, true);
  assert.equal(resultB.receiptStatus, 'urgent');
  assert.equal(resultB.pendingApprovalsCount, 1);
  assert.deepEqual(resultB.messages.map((message) => message.seq), [1, 2]);
  assert.equal(resultB.messages[0].text, 'B early');
  assert.equal(resultB.messages[1].text, 'B needs approval');

  assert.equal(payload.summary.total, 2);
  assert.equal(payload.summary.completed, 1);
  assert.equal(payload.summary.waitingForUser, 1);
  assert.equal(payload.summary.stillRunning, 0);
  assert.equal(payload.summary.failed, 0);
  assert.equal(payload.summary.stalled, 0);
});

/* ------------------------------------------------------------------ *
 * 6. Deadline / margin protection + config bounds
 * ------------------------------------------------------------------ */

test('PostToolUse: deadline margin stops new requests and slices stay within remaining budget', async (t) => {
  const bridge = await createMockBridge(t);

  // remaining (≈5s) <= margin (10s): no continuation at all, prompt return
  const guardId = 'wrc_deadline_guard';
  bridge.record(guardId, 'wait', {
    ok: true,
    sessionId: 'session-guard',
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [],
    lastSeq: 0,
  });
  const startedGuard = Date.now();
  const guarded = await runPostToolUse(
    { toolCall: singleWaitToolCall(guardId, { sessionId: 'session-guard' }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '5',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '10',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '45',
      },
    },
  );
  const guardElapsed = Date.now() - startedGuard;
  assert.deepEqual(guarded, {});
  assert.equal(bridge.waitRequests().length, 0);
  assert.ok(guardElapsed < 2_000, `margin guard must return promptly, took ${guardElapsed}ms`);
  bridge.clearRequests();

  // tiny remaining budget forces sliceSec down to 1 second
  const sliceId = 'wrc_deadline_slice';
  bridge.record(sliceId, 'wait', {
    ok: true,
    sessionId: 'session-slice',
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
  });
  bridge.scriptWait(sliceId, {
    ok: true,
    sessionId: 'session-slice',
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'part 2' }],
    lastSeq: 2,
  });
  const sliced = await runPostToolUse(
    { toolCall: singleWaitToolCall(sliceId, { sessionId: 'session-slice' }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '10',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '8',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '120',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1',
      },
    },
  );
  assert.equal(typeof sliced.overwriteResult, 'string');
  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].body.timeoutSec, 1);
  assert.equal(waits[0].body.timeoutMs, 1000);
});

/* ------------------------------------------------------------------ *
 * 7. codex_wait continuation + Steer stop (W1b+)
 * ------------------------------------------------------------------ */

test('PreToolUse: codex_wait records shared cache deadline state and auto-allows', () => {
  const call = codexWaitToolCall('job-pre-1');
  assert.equal(matchCodexWaitTool(call)?.tool, 'codex_wait');
  assert.equal(matchDshTool(call)?.tool, 'codex_wait', 'codex_wait is in the read-only auto-approve allowlist');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-w1b-pre-'));
  const statePath = path.join(dir, 'wait-deadline-state.json');
  try {
    const env = {
      DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: statePath,
      DSH_BRIDGE_HOOK_BUDGET: 'off',
      DSH_BRIDGE_CACHE_TTL_SEC: '270',
    };
    const payload = handlePreToolUse({ toolCall: call }, env, { now: () => 1_000_000 });
    assert.equal(payload.decision, 'allow');
    assert.equal(payload.overwrite, undefined, 'codex_wait must not be rewritten with a waitId');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.ok(state['codex_wait:job-pre-1'], 'state must be keyed by codex_wait:<jobId>');
    assert.equal(state['codex_wait:job-pre-1'].cacheDeadlineAt, 1_000_000 + 270_000);
    assert.equal(state['codex_wait:job-pre-1'].toolName, 'codex_wait');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostToolUse: codex_wait timeout + running continues with consult secret and merges result', async (t) => {
  const bridge = await createMockBridge(t);
  bridge.scriptCodexWait(
    'job-1',
    { ok: true, waitStatus: 'timeout', taskStatus: 'running', job: { jobId: 'job-1', status: 'running' } },
    {
      ok: true,
      waitStatus: 'completed',
      taskStatus: 'completed',
      job: { jobId: 'job-1', status: 'completed', resultPath: '.dsh/jobs/job-1/result.md' },
    },
  );
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '2',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '1',
  };
  const result = await runPostToolUse(
    {
      toolCall: codexWaitToolCall('job-1', { timeoutSec: 30 }),
      result: {
        structuredContent: { ok: true, waitStatus: 'timeout', taskStatus: 'running', jobId: 'job-1' },
      },
    },
    { env },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitStatus, 'completed');
  assert.equal(payload.jobId, 'job-1');
  assert.equal(payload.hookContinued, true);
  assert.equal(bridge.codexWaitRequests().length, 2, 'two continuation calls for timeout then scripted completion');
  const sent = bridge.codexWaitRequests()[0];
  assert.equal(sent.body.jobId, 'job-1');
  assert.equal(sent.body.timeoutMs, 1_000, 'continuation uses the configured slice budget');
  assert.equal(sent.headers.authorization, `Bearer ${'c'.repeat(64)}`, 'codex_wait must ride the consult secret');
  assert.equal(bridge.codexCancelRequests().length, 0, 'continuation must never cancel the job');
  assert.equal(
    bridge.requests.filter((item) => item.path.includes('/consult')).length,
    0,
    'continuation must never resend codex_consult',
  );
});

test('PostToolUse: codex_wait without explicit result checks status then continues only while running', async (t) => {
  const bridge = await createMockBridge(t);
  bridge.scriptCodexWait('job-2', {
    ok: true,
    waitStatus: 'completed',
    taskStatus: 'completed',
    job: { jobId: 'job-2', status: 'completed' },
  });
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '1',
  };
  const result = await runPostToolUse({ toolCall: codexWaitToolCall('job-2') }, { env });
  assert.equal(typeof result.overwriteResult, 'string');
  assert.equal(JSON.parse(result.overwriteResult).waitStatus, 'completed');
  assert.equal(bridge.codexStatusRequests().length, 1);
  assert.equal(bridge.codexWaitRequests().length, 1);

  // A completed/failed job status must fail open with zero wait requests.
  const completedBridge = await createMockBridge(t);
  completedBridge.setCodexStatus({ waitStatus: 'completed', taskStatus: 'completed' });
  const passthrough = await runPostToolUse(
    { toolCall: codexWaitToolCall('job-done') },
    { env: { ...completedBridge.baseEnv } },
  );
  assert.deepEqual(passthrough, {});
  assert.equal(completedBridge.codexWaitRequests().length, 0);
});

test('PostToolUse: codex_wait non-timeout result passes through untouched', async (t) => {
  const bridge = await createMockBridge(t);
  const result = await runPostToolUse(
    {
      toolCall: codexWaitToolCall('job-completed'),
      result: {
        structuredContent: { ok: true, waitStatus: 'completed', taskStatus: 'completed', jobId: 'job-completed' },
      },
    },
    { env: { ...bridge.baseEnv } },
  );
  assert.deepEqual(result, {});
  assert.equal(bridge.requests.length, 0, 'a completed wait must not trigger any continuation request');
});

test('PostToolUse: codex_wait Steer interrupt stops immediately, keeps jobId and never cancels', async (t) => {
  const bridge = await createMockBridge(t);
  bridge.scriptCodexWait(
    'job-steer',
    async () => {
      fs.writeFileSync(
        bridge.signalFile,
        JSON.stringify({ timestamp: Date.now(), consumed: false, reason: 'user steer' }),
        'utf8',
      );
      return { ok: true, waitStatus: 'timeout', taskStatus: 'running', job: { jobId: 'job-steer', status: 'running' } };
    },
    { ok: true, waitStatus: 'completed', taskStatus: 'completed', job: { jobId: 'job-steer', status: 'completed' } },
  );
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '3',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '1',
  };
  const result = await runPostToolUse(
    {
      toolCall: codexWaitToolCall('job-steer', { timeoutSec: 60 }),
      result: { structuredContent: { waitStatus: 'timeout', taskStatus: 'running', jobId: 'job-steer' } },
    },
    { env },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitStatus, 'steer_interrupted');
  assert.equal(payload.jobId, 'job-steer', 'steer stop must return the jobId untouched');
  assert.equal(payload.steerInterrupted, true);
  assert.equal(payload._hookContinue?.stoppedReason, 'user_steer_interrupt');
  assert.equal(bridge.codexWaitRequests().length, 1, 'no further wait call after the steer signal appears');
  assert.equal(bridge.codexCancelRequests().length, 0, 'steer must never cancel the background job');
});

test('PostToolUse: codex_wait timeout keeps timeout+jobId without cancel; switches off work', async (t) => {
  const bridge = await createMockBridge(t);
  bridge.scriptCodexWait('job-timeout', {
    ok: true,
    waitStatus: 'timeout',
    taskStatus: 'running',
    job: { jobId: 'job-timeout', status: 'running' },
  });
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '1',
  };
  const result = await runPostToolUse(
    {
      toolCall: codexWaitToolCall('job-timeout'),
      result: { structuredContent: { waitStatus: 'timeout', taskStatus: 'running', jobId: 'job-timeout' } },
    },
    { env },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitStatus, 'timeout');
  assert.equal(payload.jobId, 'job-timeout');
  assert.equal(payload.hookContinued, true);
  assert.equal(bridge.codexWaitRequests().length, 1);
  assert.equal(bridge.codexCancelRequests().length, 0);

  // wait-continue switch off: zero requests.
  const offBridge = await createMockBridge(t);
  const offResult = await runPostToolUse(
    { toolCall: codexWaitToolCall('job-off') },
    { env: { ...offBridge.baseEnv, DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off' } },
  );
  assert.deepEqual(offResult, {});
  assert.equal(offBridge.requests.length, 0);

  // steer-check switch off: continuation proceeds despite a fresh steer signal.
  const noSteerBridge = await createMockBridge(t);
  fs.writeFileSync(
    noSteerBridge.signalFile,
    JSON.stringify({ timestamp: Date.now() + 60_000, consumed: false }),
    'utf8',
  );
  noSteerBridge.scriptCodexWait('job-nosteer', {
    ok: true,
    waitStatus: 'completed',
    taskStatus: 'completed',
    job: { jobId: 'job-nosteer', status: 'completed' },
  });
  const noSteer = await runPostToolUse(
    {
      toolCall: codexWaitToolCall('job-nosteer'),
      result: { structuredContent: { waitStatus: 'timeout', taskStatus: 'running', jobId: 'job-nosteer' } },
    },
    {
      env: {
        ...noSteerBridge.baseEnv,
        DSH_BRIDGE_HOOK_STEER_CHECK: 'off',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '1',
      },
    },
  );
  assert.equal(typeof noSteer.overwriteResult, 'string');
  assert.equal(JSON.parse(noSteer.overwriteResult).waitStatus, 'completed');
});

test('wait-continue config defaults and bounds are clamped', () => {
  const defaults = readWaitContinueConfig({});
  assert.deepEqual(defaults, {
    enabled: true,
    maxContinues: 3,
    sliceSec: 20,
    deadlineSec: 150,
    marginSec: 10,
    receiptTimeoutMs: 3000,
    defaultCacheTtlSec: 270,
    steerCheckEnabled: true,
  });
  const clampedHigh = readWaitContinueConfig({
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '999',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '999',
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '999',
    DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '999',
    DSH_BRIDGE_HOOK_WAIT_RECEIPT_TIMEOUT_MS: '999999',
  });
  assert.equal(clampedHigh.maxContinues, 10);
  assert.equal(clampedHigh.sliceSec, 120);
  assert.equal(clampedHigh.deadlineSec, 170);
  assert.equal(clampedHigh.marginSec, 600);
  assert.equal(clampedHigh.receiptTimeoutMs, 60000);
  const clampedLow = readWaitContinueConfig({
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '0',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '-5',
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '1',
    DSH_BRIDGE_HOOK_WAIT_RECEIPT_TIMEOUT_MS: '1',
  });
  assert.equal(clampedLow.maxContinues, 1);
  assert.equal(clampedLow.sliceSec, 1);
  assert.equal(clampedLow.deadlineSec, 5);
  assert.equal(clampedLow.marginSec, 10);
  assert.equal(clampedLow.receiptTimeoutMs, 10);
  assert.equal(readWaitContinueConfig({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off' }).enabled, false);
});

/* ------------------------------------------------------------------ *
 * 7. hooks.json contract
 * ------------------------------------------------------------------ */

test('hooks.json registers dsh-bridge-wait-continue PostToolUse with timeout 180', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooks['dsh-bridge-permissions']?.PreToolUse?.length, 'PreToolUse permissions hook must stay');
  assert.ok(hooks['dsh-bridge-steer']?.PreInvocation?.length, 'PreInvocation steer hook must stay');

  const group = hooks['dsh-bridge-wait-continue'];
  assert.ok(group && group.PostToolUse && Array.isArray(group.PostToolUse));
  assert.equal(group.PostToolUse.length, 1);
  const entry = group.PostToolUse[0];
  assert.equal(
    entry.matcher,
    '^(?:call_mcp_tool|(?:mcp_+(?:(?:dsh-bridge|dsh-agy-bridge)_dsh|dsh)[_:/]+)?(?:dsh_wait|dsh_create_session|codex_wait))$',
  );
  assert.ok(Array.isArray(entry.hooks) && entry.hooks.length === 1);
  assert.equal(entry.hooks[0].type, 'command');
  assert.equal(entry.hooks[0].command, 'node ./bin/hook-post-tool-use.mjs');
  assert.equal(entry.hooks[0].timeout, 180);

  const matcher = new RegExp(entry.matcher);
  assert.equal(matcher.test('call_mcp_tool'), true);
  assert.equal(matcher.test('mcp_dsh-bridge_dsh_dsh_wait'), true);
  assert.equal(matcher.test('mcp_dsh-agy-bridge_dsh_dsh_wait'), true);
  assert.equal(matcher.test('mcp_dsh_dsh_wait'), true);
  assert.equal(matcher.test('mcp_dsh-bridge_dsh_dsh_context'), false);
});
