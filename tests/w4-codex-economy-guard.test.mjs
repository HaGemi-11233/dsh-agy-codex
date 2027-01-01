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
  advanceBatchWaitCursors,
  createEconomyState,
  isAutoContinueEnabled,
  isAutoCursorEnabled,
  mergeWaitPayloads,
  prepareContextArgs,
  prepareWaitArgs,
  recordBatchDeliveredCursors,
  recordDeliveredCursor,
  resolveContextDefaultMaxChars,
  shapeWaitResponse,
  shouldAutoContinueBatchWait,
  shouldAutoContinueWait,
  waitTargetKey,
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

test('waitTargetKey and batch prepareWaitArgs inject independent per-target cursors', () => {
  assert.equal(waitTargetKey({ sessionId: ' sess-1 ' }), 'sess-1');
  assert.equal(waitTargetKey({ chunkId: 'chunk-a' }), 'chunk:chunk-a');
  assert.equal(waitTargetKey({ runId: 'run-1', chunkId: 'chunk-a' }), 'chunk:run-1:chunk-a');
  assert.equal(waitTargetKey({ askId: 'ask-1' }), 'ask:ask-1');
  assert.equal(waitTargetKey({ approvalId: 'apr-1' }), 'approval:apr-1');
  assert.equal(waitTargetKey({}), '');

  const state = createEconomyState();
  state.cursors.set('sess-a', 12);
  state.cursors.set('chunk:run-1:chunk-b', 4);
  state.cursors.set('sess-c', 9);

  const targets = [
    { sessionId: 'sess-a' },
    { runId: 'run-1', chunkId: 'chunk-b' },
    { sessionId: 'sess-c', sinceSeq: 1 },
    { sessionId: 'sess-new' },
  ];
  const input = { targets };
  const prepared = prepareWaitArgs(input, state, {});
  assert.equal(prepared.waitMode, 'turn_end');
  assert.equal(prepared.sinceSeq, undefined, 'batch keeps cursors per target only');
  assert.equal(prepared.targets[0].sinceSeq, 12);
  assert.equal(prepared.targets[1].sinceSeq, 4);
  assert.equal(prepared.targets[2].sinceSeq, 1, 'explicit target sinceSeq wins');
  assert.equal(prepared.targets[3].sinceSeq, undefined, 'unknown target gets no cursor');
  assert.equal(targets[0].sinceSeq, undefined, 'input targets must not be mutated');
  assert.equal(targets[1].sinceSeq, undefined);

  const off = prepareWaitArgs({ targets }, state, { DSH_BRIDGE_CLIENT_AUTO_CURSOR: 'off' });
  assert.equal(off.targets[0].sinceSeq, undefined);
  assert.equal(off.targets[1].sinceSeq, undefined);
});

test('recordBatchDeliveredCursors advances each target independently from delivered messages only', () => {
  const state = createEconomyState();
  recordBatchDeliveredCursors(state, {
    ok: true,
    results: [
      { sessionId: 'sess-a', status: 'still_running', lastSeq: 999, nextSeq: 999, messages: [{ seq: 2 }, { seq: 5 }] },
      { sessionId: 'sess-b', status: 'still_running', lastSeq: 777, nextSeq: 777, messages: [] },
      { runId: 'run-1', chunkId: 'chunk-c', status: 'still_running', messages: [{ seq: 3 }] },
      { sessionId: 'sess-done', status: 'completed', replyReceived: true, nextSeq: 20, messages: [{ seq: 7 }] },
    ],
  });
  assert.equal(state.cursors.get('sess-a'), 5);
  assert.equal(state.cursors.has('sess-b'), false, 'lastSeq/nextSeq alone never move a batch cursor');
  assert.equal(state.cursors.get('chunk:run-1:chunk-c'), 3);
  assert.equal(state.cursors.get('sess-done'), 20);

  // Failed payloads are ignored entirely.
  recordBatchDeliveredCursors(state, {
    ok: false,
    results: [{ sessionId: 'sess-a', status: 'completed', nextSeq: 99, messages: [{ seq: 99 }] }],
  });
  assert.equal(state.cursors.get('sess-a'), 5);

  // advanceBatchWaitCursors rewrites only the target whose cursor moved.
  const nextPayload = advanceBatchWaitCursors(
    state,
    { targets: [{ sessionId: 'sess-a' }, { sessionId: 'sess-b' }, { runId: 'run-1', chunkId: 'chunk-c' }] },
    { ok: true, results: [{ sessionId: 'sess-a', status: 'still_running', messages: [{ seq: 8 }] }] },
  );
  assert.equal(nextPayload.targets[0].sinceSeq, 8);
  assert.equal(nextPayload.targets[1].sinceSeq, undefined);
  assert.equal(nextPayload.targets[2].sinceSeq, undefined);
});

test('shouldAutoContinueBatchWait continues only when every target is active with progress', () => {
  const active = {
    ok: true,
    results: [
      { sessionId: 'sess-a', status: 'still_running', streamedChars: 10, phase: 'thinking' },
      { sessionId: 'sess-b', status: 'still_running', streamedChars: 4, lastActivityAt: 100 },
    ],
  };
  const options = { attempt: 0, maxExtraAttempts: 2, remainingBudgetMs: 60_000 };
  assert.equal(shouldAutoContinueBatchWait(null, active, options), true);
  assert.equal(
    shouldAutoContinueBatchWait(null, { ok: true, results: [{ sessionId: 'sess-a', status: 'still_running' }] }, options),
    false,
    'still_running with no progress signal must not continue (no empty wakeups)',
  );
  assert.equal(shouldAutoContinueBatchWait(null, active, { ...options, attempt: 2 }), false);
  assert.equal(shouldAutoContinueBatchWait(null, active, { ...options, remainingBudgetMs: 14_999 }), false);
  assert.equal(shouldAutoContinueBatchWait(null, { ...active, ok: false }, options), false);

  // Immediate return on human-blocking / approval / ask / terminal / error states.
  const immediateCases = [
    [{ sessionId: 'sess-a', status: 'waiting_for_user', running: true }],
    [{ sessionId: 'sess-a', status: 'still_running', blockedOnUserQuestion: true }],
    [{ sessionId: 'sess-a', status: 'still_running', pendingApprovalsCount: 1 }],
    [{ sessionId: 'sess-a', status: 'still_running', pendingAsksCount: 1 }],
    [{ sessionId: 'sess-a', status: 'completed', replyReceived: true }],
    [{ sessionId: 'sess-a', status: 'still_running', failed: true }],
    [{ sessionId: 'sess-a', status: 'still_running', ok: false }],
    [{ sessionId: 'sess-a', status: 'still_running', stalled: true }],
    [{ sessionId: 'sess-a', status: 'incomplete' }],
    [{ sessionId: 'sess-a', status: 'still_running', timedOut: true }],
  ];
  for (const results of immediateCases) {
    assert.equal(
      shouldAutoContinueBatchWait(null, { ok: true, results: [active.results[0], ...results] }, options),
      false,
      `must return immediately for ${JSON.stringify(results[0])}`,
    );
  }

  // Frozen progress across rounds must not continue.
  assert.equal(shouldAutoContinueBatchWait(active, JSON.parse(JSON.stringify(active)), options), false);
  assert.equal(
    shouldAutoContinueBatchWait(
      active,
      {
        ok: true,
        results: [
          { sessionId: 'sess-a', status: 'still_running', streamedChars: 11, phase: 'thinking' },
          { sessionId: 'sess-b', status: 'still_running', streamedChars: 4, lastActivityAt: 100 },
        ],
      },
      options,
    ),
    true,
  );
});

test('mergeWaitPayloads merges per-target messages/previews across auto-continue rounds', () => {
  const rounds = [
    {
      ok: true,
      results: [
        { sessionId: 'sess-a', status: 'still_running', streamedChars: 10, liveTextPreview: 'preview-1', messages: [{ seq: 1, text: 'a1' }] },
        { sessionId: 'sess-b', status: 'still_running', streamedChars: 2, liveTextPreview: 'b-preview-1' },
      ],
    },
    {
      ok: true,
      results: [
        { sessionId: 'sess-a', status: 'still_running', streamedChars: 20, liveTextPreview: 'preview-2', messages: [{ seq: 1, text: 'a1' }, { seq: 2, text: 'a2' }] },
        { sessionId: 'sess-b', status: 'still_running', streamedChars: 5, liveTextPreview: 'b-preview-2', messages: [{ seq: 3, text: 'b1' }] },
      ],
    },
    {
      ok: true,
      results: [
        { sessionId: 'sess-a', status: 'completed', replyReceived: true, nextSeq: 4, messages: [{ seq: 2, text: 'a2' }, { seq: 4, text: 'a3' }] },
        { sessionId: 'sess-b', status: 'completed', replyReceived: true, nextSeq: 5, messages: [{ seq: 5, text: 'b2' }] },
      ],
    },
  ];
  const merged = mergeWaitPayloads(rounds);
  assert.equal(merged.results.length, 2);
  const a = merged.results[0];
  assert.deepEqual(a.messages.map((m) => m.seq), [1, 2, 4], 'all delivered messages kept, seq deduped');
  assert.equal(a.status, 'completed');
  assert.deepEqual(a.liveTextPreviews, ['preview-1', 'preview-2']);
  assert.equal(a.liveTextPreview, 'preview-2');
  const b = merged.results[1];
  assert.deepEqual(b.messages.map((m) => m.seq), [3, 5]);
  assert.deepEqual(b.liveTextPreviews, ['b-preview-1', 'b-preview-2']);

  // Single-target continuation merges messages and previews too.
  const single = mergeWaitPayloads([
    { ok: true, status: 'still_running', sessionId: 's', liveTextPreview: 'p1', messages: [{ seq: 1, text: 'm1' }] },
    { ok: true, status: 'completed', sessionId: 's', replyReceived: true, nextSeq: 3, messages: [{ seq: 2, text: 'm2' }] },
  ]);
  assert.deepEqual(single.messages.map((m) => m.seq), [1, 2]);
  assert.deepEqual(single.liveTextPreviews, ['p1']);
  assert.equal(single.status, 'completed');

  // All-failed / empty input yields null, single valid round passes through.
  assert.equal(mergeWaitPayloads([]), null);
  assert.equal(mergeWaitPayloads([{ ok: false }]), null);
  assert.equal(mergeWaitPayloads([rounds[0]]), rounds[0]);
});

/* ------------------------------------------------------------------ *
 * Real stdio MCP integration tests against a tiny local bridge
 * ------------------------------------------------------------------ */

function startMcpClient(extraEnv = {}) {
  const child = spawn(process.execPath, [CLIENT_BIN], {
    cwd: ROOT,
    env: {
      ...process.env,
      // 子进程不得触达真实 ~/.dsh 健康文件/discovery。
      DSH_BRIDGE_HEALTH_FILE: path.join(os.tmpdir(), `w4-isolated-health-${process.pid}.json`),
      DSH_BRIDGE_DISCOVERY_DIR: path.join(os.tmpdir(), `w4-isolated-discovery-${process.pid}`),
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

test('short waits reach the host once, including zero-time snapshots, and keep the turn fence', async () => {
  await withBridge(
    (count, url, body) => ({
      ok: true, sessionId: body.sessionId, running: count === 1,
      status: count === 1 ? 'still_running' : 'completed',
      replyReceived: count !== 1, messages: [{ seq: 4, role: 'assistant', text: 'final' }],
    }),
    async ({ requests, discoveryFile }) => {
      const client = startMcpClient({ DSH_CODEX_CLIENT_FILE: discoveryFile });
      try {
        for (const options of [{ timeoutMs: 0, sinceSeq: 3 }, { timeoutMs: 300 }, { timeoutMs: 999 }, { timeoutSec: 0 }]) {
          const result = await client.callTool('dsh_wait', { sessionId: 'short', ...options });
          assert.equal(result.isError, false);
          assert.match(result.content[0].text, /final/);
        }
        assert.deepEqual(requests.map(({ body }) => body.timeoutMs), [0, 300, 999, 0]);
        assert.ok((requests[1].body.sinceSeq ?? 0) < 4, 'an unfinished turn remains visible');
        assert.equal(requests[2].body.sinceSeq, 4);
      } finally {
        await client.close();
      }
    },
  );
});

test('a batch exceeding the MCP output budget exposes a resumable cursor for each omitted reply', async () => {
  const rows = ['a', 'b'].map((sessionId) => ({
    sessionId, status: 'completed', replyReceived: true, sinceSeqUsed: 2, nextSeq: 3,
    messages: [{ seq: 3, role: 'assistant', text: sessionId.repeat(13000) + 'END' }],
  }));
  await withBridge(
    (count, url) => url === '/bridge/wait-batch'
      ? { ok: true, results: rows, targetCursors: rows.map(({ sessionId }) => ({ sessionId, sinceSeq: 2, nextSeq: 3 })) }
      : { ok: true, ...rows[1] },
    async ({ requests, discoveryFile }) => {
      const client = startMcpClient({ DSH_CODEX_CLIENT_FILE: discoveryFile });
      try {
        const result = await client.callTool('dsh_wait', {
          targets: rows.map(({ sessionId }) => ({ sessionId, sinceSeq: 2 })), timeoutMs: 1000, verbose: true,
        });
        const raw = result.content[0].text;
        assert.ok(raw.length <= 24000);
        const body = JSON.parse(raw.slice(raw.indexOf('\n') + 1));
        assert.equal(body.truncated, true);
        assert.match(body.resumeHint, /sinceSeq/);
        assert.equal(body.results[0].messages[0].text, rows[0].messages[0].text);
        assert.equal(body.results[1].messagesTruncated, true);
        assert.equal(body.results[1].nextSeq, 2);
        assert.deepEqual(body.targetCursors.map((cursor) => cursor.nextSeq), [3, 2]);
        const retry = await client.callTool('dsh_wait', { sessionId: 'b', sinceSeq: body.results[1].nextSeq, timeoutMs: 0 });
        assert.equal(requests.at(-1).body.sinceSeq, 2);
        assert.ok(retry.content[0].text.includes(rows[1].messages[0].text));
      } finally {
        await client.close();
      }
    },
  );
});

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
        assert.equal(contextRequest.body.clientDefaultPreview, true);
        await client.callTool('dsh_context', { sessionId: 'sess-auto', maxMessageChars: 3000 });
        const explicit = requests.filter((entry) => entry.url === '/bridge/context').at(-1);
        assert.equal(explicit.body.maxMessageChars, 3000);
        assert.equal(explicit.body.clientDefaultPreview, undefined);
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

test('MCP dsh_wait batch auto-continues with per-target cursors and merges messages/previews', async () => {
  let batchCalls = 0;
  const replies = [
    {
      ok: true,
      results: [
        {
          sessionId: 'sess-a',
          status: 'still_running',
          streamedChars: 10,
          liveTextPreview: 'pre-a-1',
          messages: [{ seq: 2, text: 'a-part-1' }],
        },
        { sessionId: 'sess-b', status: 'still_running', streamedChars: 5, liveTextPreview: 'pre-b-1' },
      ],
    },
    {
      ok: true,
      results: [
        {
          sessionId: 'sess-a',
          status: 'still_running',
          streamedChars: 20,
          liveTextPreview: 'pre-a-2',
          messages: [{ seq: 5, text: 'a-part-2' }],
        },
        {
          sessionId: 'sess-b',
          status: 'still_running',
          streamedChars: 9,
          liveTextPreview: 'pre-b-2',
          messages: [{ seq: 1, text: 'b-part-1' }],
        },
      ],
    },
    {
      ok: true,
      results: [
        {
          sessionId: 'sess-a',
          status: 'completed',
          replyReceived: true,
          nextSeq: 8,
          messages: [{ seq: 8, text: 'a-final' }],
        },
        {
          sessionId: 'sess-b',
          status: 'completed',
          replyReceived: true,
          nextSeq: 4,
          messages: [{ seq: 4, text: 'b-final' }],
        },
      ],
    },
  ];

  await withBridge(
    (count, url) => {
      if (url !== '/bridge/wait-batch') return { ok: false, error: `unexpected route ${url}` };
      batchCalls += 1;
      return replies[Math.min(batchCalls - 1, replies.length - 1)];
    },
    async ({ requests, discoveryFile }) => {
      const client = startMcpClient({ DSH_CODEX_CLIENT_FILE: discoveryFile });
      try {
        const result = await client.callTool('dsh_wait', {
          targets: [{ sessionId: 'sess-a' }, { sessionId: 'sess-b' }],
          timeoutMs: 1000,
        });
        assert.equal(result.isError, false);
        const batchRequests = requests.filter((entry) => entry.url === '/bridge/wait-batch');
        assert.equal(batchRequests.length, 3, 'initial wait plus two auto-continue rounds');
        assert.equal(batchRequests[0].body.targets[0].sinceSeq, undefined);
        assert.equal(batchRequests[0].body.targets[1].sinceSeq, undefined);
        assert.equal(batchRequests[1].body.targets[0].sinceSeq, 2, 'sess-a advances independently');
        assert.equal(batchRequests[1].body.targets[1].sinceSeq, undefined, 'sess-b had no delivered messages');
        assert.equal(batchRequests[2].body.targets[0].sinceSeq, 5);
        assert.equal(batchRequests[2].body.targets[1].sinceSeq, 1);

        const text = String(result.content[0].text);
        assert.match(text, /^HTTP 200\n/);
        const body = JSON.parse(text.slice(text.indexOf('\n') + 1));
        const itemA = body.results.find((item) => item.sessionId === 'sess-a');
        const itemB = body.results.find((item) => item.sessionId === 'sess-b');
        assert.deepEqual(
          itemA.messages.map((message) => message.seq).sort((left, right) => left - right),
          [2, 5, 8],
          'every message from every round survives',
        );
        assert.deepEqual(
          itemB.messages.map((message) => message.seq).sort((left, right) => left - right),
          [1, 4],
        );
        assert.deepEqual(itemA.liveTextPreviews, ['pre-a-1', 'pre-a-2']);
        assert.deepEqual(itemB.liveTextPreviews, ['pre-b-1', 'pre-b-2']);
      } finally {
        await client.close();
      }
    },
  );
});

test('MCP dsh_wait batch returns immediately on approval / waiting_for_user', async () => {
  const scenarios = [
    {
      label: 'approval',
      results: [
        { sessionId: 'sess-run', status: 'still_running', streamedChars: 10, phase: 'p1' },
        { sessionId: 'sess-block', status: 'still_running', pendingApprovalsCount: 1, liveTextPreview: 'need approval' },
      ],
      pattern: /pendingApprovalsCount/,
    },
    {
      label: 'waiting_for_user',
      results: [
        { sessionId: 'sess-run', status: 'still_running', streamedChars: 10, phase: 'p1' },
        { sessionId: 'sess-block', status: 'waiting_for_user', blockedOnUserQuestion: true },
      ],
      pattern: /waiting_for_user/,
    },
  ];

  for (const scenario of scenarios) {
    await withBridge(
      () => ({ ok: true, results: scenario.results }),
      async ({ requests, discoveryFile }) => {
        const client = startMcpClient({ DSH_CODEX_CLIENT_FILE: discoveryFile });
        try {
          const result = await client.callTool('dsh_wait', {
            targets: [{ sessionId: 'sess-run' }, { sessionId: 'sess-block' }],
            timeoutMs: 1000,
          });
          assert.equal(
            requests.filter((entry) => entry.url === '/bridge/wait-batch').length,
            1,
            `${scenario.label} must return immediately without auto-continue`,
          );
          assert.match(String(result.content[0].text), scenario.pattern);
        } finally {
          await client.close();
        }
      },
    );
  }
});
