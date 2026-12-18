/**
 * W4: Codex thin-client economy guard (P0-1).
 *
 * Covers:
 *   - safe delivered-cursor memory (still_running never advances without new
 *     messages; completed/replyReceived uses Math.max(deliveredMaxSeq, nextSeq);
 *     payload.lastSeq is never read);
 *   - dsh_context default maxMessageChars injection + env overrides/off;
 *   - dsh_wait default waitMode, liveTextPreview dedupe/truncation, verbose bypass;
 *   - active still_running auto-continue (attempt + budget convergence) and
 *     DSH_BRIDGE_CLIENT_AUTO_CONTINUE=off;
 *   - real stdio MCP process against a tiny local HTTP bridge.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
  CLIENT_WAIT_TOTAL_BUDGET_MS,
  DEFAULT_CONTEXT_MAX_CHARS,
  LIVE_PREVIEW_MAX_CHARS,
  createEconomyState,
  isAutoContinueEnabled,
  isAutoCursorEnabled,
  prepareContextArgs,
  prepareWaitArgs,
  recordDeliveredCursor,
  resolveContextDefaultMaxChars,
  shapeWaitResponse,
  shouldAutoContinueWait,
} from '../clients/codex-plugin/bin/lib/economy-guard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_BIN = path.join(ROOT, 'clients', 'codex-plugin', 'bin', 'tri-codex-mcp.mjs');

const temporaryDirs = [];
after(() => {
  for (const dir of temporaryDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * Pure module tests
 * ------------------------------------------------------------------ */

test('economy-guard constants and environment switches', () => {
  assert.equal(CLIENT_WAIT_TOTAL_BUDGET_MS, 240_000);
  assert.equal(CLIENT_WAIT_MAX_EXTRA_ATTEMPTS, 2);
  assert.equal(LIVE_PREVIEW_MAX_CHARS, 240);
  assert.equal(DEFAULT_CONTEXT_MAX_CHARS, 3000);

  assert.equal(isAutoCursorEnabled({}), true);
  assert.equal(isAutoCursorEnabled({ DSH_BRIDGE_CLIENT_AUTO_CURSOR: 'on' }), true);
  for (const value of ['off', '0', 'false', 'no', 'disabled', 'OFF', ' False ']) {
    assert.equal(
      isAutoCursorEnabled({ DSH_BRIDGE_CLIENT_AUTO_CURSOR: value }),
      false,
      `auto cursor must be off for ${JSON.stringify(value)}`,
    );
  }

  assert.equal(isAutoContinueEnabled({}), true);
  for (const value of ['off', '0', 'false', 'no', 'disabled', 'DISABLED']) {
    assert.equal(
      isAutoContinueEnabled({ DSH_BRIDGE_CLIENT_AUTO_CONTINUE: value }),
      false,
      `auto continue must be off for ${JSON.stringify(value)}`,
    );
  }

  assert.equal(resolveContextDefaultMaxChars({}), 3000);
  assert.equal(resolveContextDefaultMaxChars({ DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: '512' }), 512);
  for (const value of ['0', 'off', 'false', 'none', 'OFF', 'None']) {
    assert.equal(
      resolveContextDefaultMaxChars({ DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: value }),
      0,
      `maxMessageChars must be disabled for ${JSON.stringify(value)}`,
    );
  }
  for (const value of ['', 'abc', '-5', '3.5', '0x10']) {
    assert.equal(
      resolveContextDefaultMaxChars({ DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: value }),
      3000,
      `invalid value ${JSON.stringify(value)} falls back to the default`,
    );
  }
});

test('recordDeliveredCursor never advances on still_running without delivered messages', () => {
  const state = createEconomyState();

  recordDeliveredCursor(state, 'sess-1', {
    ok: true,
    status: 'still_running',
    lastSeq: 99,
    nextSeq: 120,
    messages: [],
  });
  assert.equal(state.cursors.has('sess-1'), false, 'no delivered messages => no cursor');

  recordDeliveredCursor(state, 'sess-1', {
    ok: true,
    status: 'still_running',
    lastSeq: 500,
    nextSeq: 900,
  });
  assert.equal(state.cursors.has('sess-1'), false, 'lastSeq/nextSeq alone never move the cursor');

  recordDeliveredCursor(state, 'sess-1', {
    ok: true,
    status: 'still_running',
    lastSeq: 500,
    messages: [{ seq: 2 }, { seq: 7 }, { seq: 'not-a-number' }, { text: 'no seq' }],
  });
  assert.equal(state.cursors.get('sess-1'), 7, 'cursor advances to the max delivered seq');

  // transcript.messages is accepted too, but the cursor stays monotonic.
  recordDeliveredCursor(state, 'sess-1', {
    ok: true,
    status: 'still_running',
    transcript: { messages: [{ seq: 4 }, { seq: 9 }] },
  });
  assert.equal(state.cursors.get('sess-1'), 9);
  recordDeliveredCursor(state, 'sess-1', {
    ok: true,
    status: 'still_running',
    messages: [{ seq: 3 }],
  });
  assert.equal(state.cursors.get('sess-1'), 9, 'cursor updates are monotonic');

  // Invalid / error payloads are ignored.
  recordDeliveredCursor(state, '', { ok: true, status: 'completed', nextSeq: 50 });
  assert.equal(state.cursors.has(''), false);
  recordDeliveredCursor(state, 'sess-bad', null);
  assert.equal(state.cursors.has('sess-bad'), false);
  recordDeliveredCursor(state, 'sess-bad', { ok: false, status: 'completed', nextSeq: 50 });
  assert.equal(state.cursors.has('sess-bad'), false);
});

test('recordDeliveredCursor uses max(deliveredMaxSeq, nextSeq) on completion/replyReceived', () => {
  const state = createEconomyState();

  recordDeliveredCursor(state, 'sess-a', {
    ok: true,
    status: 'completed',
    lastSeq: 999,
    nextSeq: 12,
    messages: [{ seq: 5 }],
  });
  assert.equal(state.cursors.get('sess-a'), 12);

  recordDeliveredCursor(state, 'sess-b', {
    ok: true,
    status: 'completed',
    lastSeq: 999,
    nextSeq: 12,
    messages: [{ seq: 5 }, { seq: 15 }],
  });
  assert.equal(state.cursors.get('sess-b'), 15, 'delivered seq wins when larger than nextSeq');

  recordDeliveredCursor(state, 'sess-c', {
    ok: true,
    replyReceived: true,
    nextSeq: 20,
  });
  assert.equal(state.cursors.get('sess-c'), 20);

  recordDeliveredCursor(state, 'sess-d', {
    ok: true,
    replyReceived: true,
    nextSeq: 20,
    messages: [{ seq: 4 }],
  });
  assert.equal(state.cursors.get('sess-d'), 20);

  // lastSeq is never a cursor source: no messages, no nextSeq => no move.
  recordDeliveredCursor(state, 'sess-e', {
    ok: true,
    status: 'completed',
    lastSeq: 777,
  });
  assert.equal(state.cursors.has('sess-e'), false);

  // A completed payload with only messages advances to delivered max.
  recordDeliveredCursor(state, 'sess-f', {
    ok: true,
    status: 'completed',
    messages: [{ seq: 3 }, { seq: 6 }],
  });
  assert.equal(state.cursors.get('sess-f'), 6);
});

test('prepareContextArgs injects cursor/maxMessageChars and respects explicit opt-outs', () => {
  const state = createEconomyState();
  state.cursors.set('sess-1', 42);

  const args = { sessionId: 'sess-1' };
  const prepared = prepareContextArgs(args, state, {});
  assert.deepEqual(prepared, { sessionId: 'sess-1', sinceSeq: 42, maxMessageChars: 3000 });
  assert.equal(args.sinceSeq, undefined, 'input args must not be mutated');
  assert.equal(args.maxMessageChars, undefined);

  assert.equal(prepareContextArgs({ sessionId: 'sess-1', sinceSeq: 0 }, state, {}).sinceSeq, 0);
  assert.deepEqual(prepareContextArgs({ sessionId: 'sess-1', full: true }, state, {}), {
    sessionId: 'sess-1',
    full: true,
  });

  assert.equal(
    prepareContextArgs({ includeTranscript: true }, state, {}).maxMessageChars,
    3000,
  );
  assert.deepEqual(prepareContextArgs({ workspaceRoot: 'w' }, state, {}), { workspaceRoot: 'w' });
  assert.equal(
    prepareContextArgs({ sessionId: 'sess-1', maxMessageChars: 100 }, state, {}).maxMessageChars,
    100,
  );

  assert.equal(
    prepareContextArgs({ sessionId: 'sess-1' }, state, { DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: '800' })
      .maxMessageChars,
    800,
  );

  const offEnv = prepareContextArgs(
    { sessionId: 'sess-1' },
    state,
    { DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: '0', DSH_BRIDGE_CLIENT_AUTO_CURSOR: 'off' },
  );
  assert.deepEqual(offEnv, { sessionId: 'sess-1' });

  const noCursor = prepareContextArgs(
    { sessionId: 'sess-1' },
    state,
    { DSH_BRIDGE_CLIENT_AUTO_CURSOR: 'off' },
  );
  assert.equal(noCursor.sinceSeq, undefined);
  assert.equal(noCursor.maxMessageChars, 3000, 'cursor switch must not disable char caps');

  assert.equal(
    prepareContextArgs(
      { sessionId: 'sess-1' },
      state,
      { DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: 'off' },
    ).maxMessageChars,
    undefined,
  );
});

test('prepareWaitArgs defaults waitMode and only injects cursor for single targets', () => {
  const state = createEconomyState();
  state.cursors.set('sess-1', 42);

  const args = { sessionId: 'sess-1' };
  const prepared = prepareWaitArgs(args, state, {});
  assert.deepEqual(prepared, { sessionId: 'sess-1', waitMode: 'turn_end', sinceSeq: 42 });
  assert.equal(args.waitMode, undefined, 'input args must not be mutated');

  assert.equal(prepareWaitArgs({ sessionId: 'sess-1', waitMode: 'legacy' }, state, {}).waitMode, 'legacy');
  assert.equal(prepareWaitArgs({ sessionId: 'sess-1', sinceSeq: 0 }, state, {}).sinceSeq, 0);

  const batch = prepareWaitArgs(
    { sessionId: 'sess-1', targets: [{ sessionId: 'sess-1' }, { sessionId: 'sess-2' }] },
    state,
    {},
  );
  assert.equal(batch.waitMode, 'turn_end');
  assert.equal(batch.sinceSeq, undefined, 'batch waits keep their per-target cursors');

  assert.equal(
    prepareWaitArgs({ sessionId: 'sess-1' }, state, { DSH_BRIDGE_CLIENT_AUTO_CURSOR: 'off' }).sinceSeq,
    undefined,
  );
  assert.equal(
    prepareWaitArgs({ sessionId: 'sess-1', full: true }, state, {}).sinceSeq,
    undefined,
  );
});

test('shapeWaitResponse dedupes/truncates liveTextPreview and clears on completion', () => {
  const state = createEconomyState();

  const first = shapeWaitResponse(
    { ok: true, status: 'still_running', sessionId: 'sess-1', liveTextPreview: 'abc' },
    state,
    { sessionId: 'sess-1' },
  );
  assert.equal(first.liveTextPreview, 'abc');
  assert.equal(state.lastPreviews.get('sess-1'), 'abc');

  const second = shapeWaitResponse(
    { ok: true, status: 'still_running', sessionId: 'sess-1', liveTextPreview: 'abc' },
    state,
    { sessionId: 'sess-1' },
  );
  assert.equal('liveTextPreview' in second, false, 'identical preview is omitted');
  assert.equal(second.status, 'still_running');

  const changed = shapeWaitResponse(
    { ok: true, status: 'still_running', sessionId: 'sess-1', liveTextPreview: 'def' },
    state,
    { sessionId: 'sess-1' },
  );
  assert.equal(changed.liveTextPreview, 'def', 'a changed preview is kept');
  assert.equal(state.lastPreviews.get('sess-1'), 'def');

  const longPreview = `${'x'.repeat(300)}TAIL`;
  const truncated = shapeWaitResponse(
    { ok: true, status: 'still_running', sessionId: 'sess-2', liveTextPreview: longPreview },
    state,
    { sessionId: 'sess-2' },
  );
  assert.equal(truncated.liveTextPreview.length, 240);
  assert.equal(truncated.liveTextPreview.slice(0, 1), '…');
  assert.equal(truncated.liveTextPreview.slice(-239), longPreview.slice(-239));
  assert.equal(state.lastPreviews.get('sess-2'), longPreview, 'dedupe key keeps the full preview');

  const duplicateLong = shapeWaitResponse(
    { ok: true, status: 'still_running', sessionId: 'sess-2', liveTextPreview: longPreview },
    state,
    { sessionId: 'sess-2' },
  );
  assert.equal('liveTextPreview' in duplicateLong, false);

  // verbose bypasses shaping entirely (both option and env var).
  const verbosePayload = { ok: true, status: 'still_running', sessionId: 'sess-1', liveTextPreview: 'def' };
  assert.equal(
    shapeWaitResponse(verbosePayload, state, { sessionId: 'sess-1', verbose: true }),
    verbosePayload,
  );

  const previousVerboseEnv = process.env.DSH_BRIDGE_VERBOSE_RESPONSE;
  process.env.DSH_BRIDGE_VERBOSE_RESPONSE = '1';
  try {
    assert.equal(shapeWaitResponse(verbosePayload, state, { sessionId: 'sess-1' }), verbosePayload);
  } finally {
    if (previousVerboseEnv === undefined) delete process.env.DSH_BRIDGE_VERBOSE_RESPONSE;
    else process.env.DSH_BRIDGE_VERBOSE_RESPONSE = previousVerboseEnv;
  }

  // Error/non-object payloads pass through untouched.
  const failed = { ok: false, status: 'still_running', liveTextPreview: 'abc' };
  assert.equal(shapeWaitResponse(failed, state, { sessionId: 'sess-1' }), failed);
  assert.equal(shapeWaitResponse('raw', state, {}), 'raw');
  assert.equal(shapeWaitResponse(null, state, {}), null);

  // Completion clears the remembered preview for that session.
  state.lastPreviews.set('sess-3', 'old');
  const completed = { ok: true, status: 'completed', sessionId: 'sess-3' };
  assert.equal(shapeWaitResponse(completed, state, { sessionId: 'sess-3' }), completed);
  assert.equal(state.lastPreviews.has('sess-3'), false);
});

test('shapeWaitResponse shapes batch results[] per item (truncate, dedupe, messages, completed, verbose)', () => {
  const state = createEconomyState();
  state.lastPreviews.set('sess-done', 'stale');

  const longPreview = `${'y'.repeat(300)}TAIL`;
  const batch = {
    ok: true,
    results: [
      { sessionId: 'sess-a', status: 'still_running', liveTextPreview: 'abc' },
      { sessionId: 'sess-b', status: 'still_running', liveTextPreview: longPreview },
      {
        sessionId: 'sess-c',
        status: 'still_running',
        liveTextPreview: 'dup',
        messages: [{ text: 'prefix dup suffix' }],
      },
      { sessionId: 'sess-done', status: 'completed', nextSeq: 5 },
      { sessionId: 'sess-other', status: 'waiting' },
    ],
  };
  const snapshot = JSON.parse(JSON.stringify(batch));

  const shaped = shapeWaitResponse(batch, state, {});
  assert.deepEqual(batch, snapshot, 'the input payload must not be mutated');
  assert.equal(shaped.results[0].liveTextPreview, 'abc');
  assert.equal(state.lastPreviews.get('sess-a'), 'abc');

  // still_running preview longer than 240 chars is truncated with a leading ellipsis.
  assert.equal(shaped.results[1].liveTextPreview.length, 240);
  assert.equal(shaped.results[1].liveTextPreview.slice(0, 1), '…');
  assert.equal(shaped.results[1].liveTextPreview.slice(-239), longPreview.slice(-239));
  assert.equal(state.lastPreviews.get('sess-b'), longPreview, 'dedupe key keeps the full preview');

  // messages[].text already contains the live preview => omit the duplicate field.
  assert.equal('liveTextPreview' in shaped.results[2], false);
  assert.equal(state.lastPreviews.has('sess-c'), false);

  // completed clears the cached preview and passes the item through as-is.
  assert.equal(state.lastPreviews.has('sess-done'), false);
  assert.equal(shaped.results[3], batch.results[3]);
  assert.equal(shaped.results[4], batch.results[4], 'other statuses pass through unchanged');

  // Cross-call dedupe is keyed per item sessionId.
  const again = shapeWaitResponse(
    {
      ok: true,
      results: [
        { sessionId: 'sess-a', status: 'still_running', liveTextPreview: 'abc' },
        { sessionId: 'sess-b', status: 'still_running', liveTextPreview: longPreview },
      ],
    },
    state,
    {},
  );
  assert.equal('liveTextPreview' in again.results[0], false, 'identical batch preview is omitted next call');
  assert.equal('liveTextPreview' in again.results[1], false, 'duplicate long batch preview is omitted');

  // verbose: true skips shaping entirely and returns the exact input object.
  const verboseBatch = {
    ok: true,
    results: [{ sessionId: 'sess-a', status: 'still_running', liveTextPreview: 'abc' }],
  };
  assert.equal(shapeWaitResponse(verboseBatch, state, { verbose: true }), verboseBatch);

  // Single-path messages[].text duplicate elimination.
  const single = shapeWaitResponse(
    {
      ok: true,
      status: 'still_running',
      sessionId: 'sess-single',
      liveTextPreview: 'stream',
      messages: [{ text: '  stream  ' }],
    },
    state,
    { sessionId: 'sess-single' },
  );
  assert.equal('liveTextPreview' in single, false);
  assert.equal(single.status, 'still_running');
});

test('shouldAutoContinueWait requires active progress, budget and attempt headroom', () => {
  const active = { ok: true, status: 'still_running', streamedChars: 10, phase: 'p1', lastActivityAt: 100 };
  const options = { attempt: 0, maxExtraAttempts: 2, remainingBudgetMs: 60_000 };

  assert.equal(shouldAutoContinueWait(null, active, options), true);
  assert.equal(
    shouldAutoContinueWait(null, { ok: true, status: 'still_running' }, options),
    false,
    'first still_running with no progress signal must not continue',
  );
  assert.equal(shouldAutoContinueWait(null, { ...active, stalled: true }, options), false);
  assert.equal(shouldAutoContinueWait(null, { ...active, ok: false }, options), false);
  assert.equal(shouldAutoContinueWait(null, { ...active, status: 'completed' }, options), false);

  // Attempt cap: maxExtraAttempts = 2 allows attempts 0 and 1 only.
  assert.equal(shouldAutoContinueWait(null, active, { ...options, attempt: 1 }), true);
  assert.equal(shouldAutoContinueWait(null, active, { ...options, attempt: 2 }), false);
  assert.equal(
    shouldAutoContinueWait(null, active, { attempt: 1, maxExtraAttempts: 1, remainingBudgetMs: 60_000 }),
    false,
  );
  assert.equal(
    shouldAutoContinueWait(null, active, { ...options, maxExtraAttempts: undefined }),
    true,
  );

  // Budget floor: at least 15_000 ms must remain.
  assert.equal(shouldAutoContinueWait(null, active, { ...options, remainingBudgetMs: 15_000 }), true);
  assert.equal(shouldAutoContinueWait(null, active, { ...options, remainingBudgetMs: 14_999 }), false);

  const prev = { ok: true, status: 'still_running', streamedChars: 10, phase: 'p1', lastActivityAt: 100 };
  assert.equal(shouldAutoContinueWait(prev, { ...prev, streamedChars: 11 }, options), true);
  assert.equal(shouldAutoContinueWait(prev, { ...prev, phase: 'p2' }, options), true);
  assert.equal(shouldAutoContinueWait(prev, { ...prev, lastActivityAt: 101 }, options), true);
  assert.equal(shouldAutoContinueWait(prev, { ...prev }, options), false, 'frozen progress must not continue');
  assert.equal(shouldAutoContinueWait(prev, { ...prev, streamedChars: 9 }, options), false);
});

/* ------------------------------------------------------------------ *
 * Real stdio MCP integration tests against a tiny local bridge
 * ------------------------------------------------------------------ */

function startMcpClient(extraEnv = {}) {
  const child = spawn(process.execPath, [CLIENT_BIN], {
    cwd: ROOT,
    env: {
      ...process.env,
      DSH_BRIDGE_CLIENT_AUTO_CURSOR: 'on',
      DSH_BRIDGE_CLIENT_AUTO_CONTINUE: 'on',
      DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS: '',
      DSH_BRIDGE_VERBOSE_RESPONSE: '0',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buffer = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== '') {
        let message = null;
        try {
          message = JSON.parse(line);
        } catch {
          /* ignore malformed frame */
        }
        if (message && message.id !== undefined && pending.has(message.id)) {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve(message);
        }
      }
      newline = buffer.indexOf('\n');
    }
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, 20_000);
      timer.unref?.();
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const callTool = async (name, args) => {
    const message = await request('tools/call', { name, arguments: args });
    assert.ok(message.result, `tools/call ${name} must return a result: ${JSON.stringify(message)}`);
    return message.result;
  };

  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        resolve();
      }, 3000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { callTool, close };
}

async function withBridge(script, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      requests.push({ url: req.url, method: req.method, body });
      const payload = script(requests.length, req.url, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'w4-economy-guard-'));
  temporaryDirs.push(sandbox);
  const discoveryFile = path.join(sandbox, 'dsh-codex-client.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      url: `http://127.0.0.1:${port}`,
      readSecret: 'r'.repeat(32),
      consultSecret: 'c'.repeat(32),
      execSecret: 'e'.repeat(32),
    }),
    'utf8',
  );

  try {
    await fn({ requests, discoveryFile });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('MCP dsh_wait auto-continues active still_running and advances cursor only from delivered messages', async () => {
  let waitCalls = 0;
  const waitReplies = [
    { ok: true, status: 'still_running', sessionId: 'sess-auto', streamedChars: 10, liveTextPreview: 'hello' },
    {
      ok: true,
      status: 'still_running',
      sessionId: 'sess-auto',
      streamedChars: 20,
      liveTextPreview: 'hello',
      messages: [{ seq: 3, text: 'partial' }],
    },
    {
      ok: true,
      status: 'completed',
      sessionId: 'sess-auto',
      replyReceived: true,
      nextSeq: 8,
      messages: [{ seq: 5, text: 'final' }],
    },
  ];

  await withBridge(
    (count, url) => {
      if (url === '/bridge/wait') {
        waitCalls += 1;
        return waitReplies[Math.min(waitCalls - 1, waitReplies.length - 1)];
      }
      if (url === '/bridge/context') {
        return { ok: true, sessionId: 'sess-auto', messages: [] };
      }
      return { ok: false, error: 'unexpected route' };
    },
    async ({ requests, discoveryFile }) => {
      const client = startMcpClient({ DSH_CODEX_CLIENT_FILE: discoveryFile });
      try {
        const result = await client.callTool('dsh_wait', { sessionId: 'sess-auto', timeoutMs: 1000 });
        assert.equal(result.isError, false);
        const waitRequests = requests.filter((entry) => entry.url === '/bridge/wait');
        assert.equal(waitRequests.length, 3, 'one initial wait plus two auto-continue waits');
        assert.equal(waitRequests[0].body.waitMode, 'turn_end');
        assert.equal(waitRequests[0].body.sinceSeq, undefined);
        assert.equal(waitRequests[1].body.sinceSeq, undefined, 'no delivered messages in reply 1');
        assert.equal(waitRequests[2].body.sinceSeq, 3, 'delivered seq 3 from reply 2 advances sinceSeq');

        const contextResult = await client.callTool('dsh_context', { sessionId: 'sess-auto' });
        assert.equal(contextResult.isError, false);
        const contextRequest = requests.find((entry) => entry.url === '/bridge/context');
        assert.equal(contextRequest.body.maxMessageChars, 3000);
        assert.equal(contextRequest.body.sinceSeq, 8, 'completed nextSeq/max delivered cursor persists');
      } finally {
        await client.close();
      }
    },
  );
});

test('MCP dsh_wait auto-continue converges at the extra-attempt cap', async () => {
  await withBridge(
    (count, url) => {
      if (url === '/bridge/wait') {
        return {
          ok: true,
          status: 'still_running',
          sessionId: 'sess-max',
          streamedChars: count * 10,
          phase: `p${count}`,
          liveTextPreview: 'same-preview',
        };
      }
      return { ok: true };
    },
    async ({ requests, discoveryFile }) => {
      const client = startMcpClient({ DSH_CODEX_CLIENT_FILE: discoveryFile });
      try {
        const result = await client.callTool('dsh_wait', { sessionId: 'sess-max', timeoutMs: 1000 });
        const waitRequests = requests.filter((entry) => entry.url === '/bridge/wait');
        assert.equal(
          waitRequests.length,
          CLIENT_WAIT_MAX_EXTRA_ATTEMPTS + 1,
          'initial wait + at most two extra waits',
        );
        assert.match(result.content[0].text, /^HTTP 200\n/);
        for (const entry of waitRequests) {
          assert.equal(entry.body.waitMode, 'turn_end');
          assert.equal(entry.body.maxMessageChars, undefined);
        }
      } finally {
        await client.close();
      }
    },
  );
});

test('MCP dsh_wait auto-continue is disabled by DSH_BRIDGE_CLIENT_AUTO_CONTINUE=off', async () => {
  await withBridge(
    () => ({
      ok: true,
      status: 'still_running',
      sessionId: 'sess-off',
      streamedChars: 10,
      liveTextPreview: 'off-preview',
    }),
    async ({ requests, discoveryFile }) => {
      const client = startMcpClient({
        DSH_CODEX_CLIENT_FILE: discoveryFile,
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: 'off',
      });
      try {
        const result = await client.callTool('dsh_wait', { sessionId: 'sess-off', timeoutMs: 1000 });
        assert.equal(requests.filter((entry) => entry.url === '/bridge/wait').length, 1);
        assert.match(result.content[0].text, /still_running/);
      } finally {
        await client.close();
      }
    },
  );
});
