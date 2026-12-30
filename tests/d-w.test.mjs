/**
 * Batch D（方案 A）Wave 2 - Chunk W acceptance tests.
 *
 * Covers:
 *  1. resolveDshPeerCallMode three-mode matrix, legacy async compatibility,
 *     pilot-gated async_event downgrade and CALL_MODE_CONFLICT;
 *  2. all five D-1 hard gates passing together;
 *  3. gate 1 (true idleness), gate 2 (composer probe / promptIfIdle /
 *     expectedActivityRevision), gate 3 (lease exclusivity), gate 4 (causal
 *     hop ceiling) and gate 5 (60s rate limit + 6-event / 2KiB coalescing)
 *     each blocking on its own;
 *  4. missing host probe / missing ComposerActivitySnapshot fail-closed as
 *     unverified and inbox-only;
 *  5. real JobRuntime callback delivery: lease + wakeRequestId, no resend of
 *     uncertain deliveries, coalescing overflow left in the inbox, 60s rate
 *     limit, and the causal hop 0 -> 1 progression.
 *
 * Every filesystem write stays under os.tmpdir(); the real $HOME is never
 * read or written and no child process is spawned.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AUTO_WAKE_GATE_LIMITS,
  DshHostAdapter,
  createHostAdapter,
} from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';
import { resolveDshPeerCallMode } from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import { createJobRuntime } from '../dsh-plugin/lib/core/job-runtime.mjs';
import { CallbackDeliveryLedger } from '../dsh-plugin/lib/core/callback-delivery.mjs';

const BASE_NOW = 1_800_000_000_000;

const sandboxes = [];

after(() => {
  for (const sandbox of sandboxes) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  sandboxes.length = 0;
});

function tempRoot(label) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-dw-${label}-`));
  sandboxes.push(sandbox);
  return {
    sandbox,
    jobsRoot: path.join(sandbox, 'jobs'),
    workspaceRoot: path.join(sandbox, 'workspace'),
  };
}

function makeEvent(overrides = {}) {
  const jobId = overrides.jobId || 'job-dw-1';
  return {
    type: 'job_callback',
    deliveryId: overrides.deliveryId || `job_callback:${jobId}`,
    jobId,
    callerSessionId: 'session-a',
    workspaceRoot: 'E:\\work\\dw-workspace',
    causalChainId: 'chain-a',
    causalHopCount: 0,
    parentJobId: null,
    originSessionId: 'session-a',
    originTurnId: null,
    autoWakeAllowed: true,
    title: `done ${jobId}`,
    summaryText: `done ${jobId}`,
    ...overrides,
  };
}

function makeEvidence(now, overrides = {}) {
  const baseComposer = {
    composerDirty: false,
    isComposing: false,
    lastKeystrokeAt: now - 6_000,
    sampledAt: now - 100,
    windowFocused: true,
    userPresent: true,
    activityRevision: 7,
  };
  const { composerActivity: composerOverride, ...rest } = overrides;
  let composerActivity;
  if (composerOverride === undefined) composerActivity = baseComposer;
  else if (composerOverride === null) composerActivity = null;
  else composerActivity = { ...baseComposer, ...composerOverride };
  return {
    activeSessionId: 'session-a',
    runState: 'idle',
    turnEndedAt: now - 4_000,
    pendingApprovals: 0,
    pendingQuestions: 0,
    composerActivity,
    expectedActivityRevision: 7,
    ...rest,
  };
}

function gateOf(adapter, event, evidence, extra = {}) {
  return adapter.evaluateAutoWakeGates({ event, evidence, now: BASE_NOW, ...extra });
}

function evidenceProbe(sessionId = 'session-a') {
  return () => {
    const now = Date.now();
    return {
      activeSessionId: sessionId,
      runState: 'idle',
      turnEndedAt: now - 4_000,
      pendingApprovals: 0,
      pendingQuestions: 0,
      composerActivity: {
        composerDirty: false,
        isComposing: false,
        lastKeystrokeAt: now - 6_000,
        sampledAt: now - 100,
        windowFocused: true,
        userPresent: true,
        activityRevision: 7,
      },
      expectedActivityRevision: 7,
    };
  };
}

/* ------------------------------------------------------------------ *
 * 1. Peer call modes
 * ------------------------------------------------------------------ */

test('resolveDshPeerCallMode: sync / async_poll / async_event 三模式与 pilot 降级', () => {
  const activePilots = { asyncEventWake: { effectiveActive: true } };
  const inactivePilots = { asyncEventWake: { effectiveActive: false } };

  assert.deepEqual(
    { ok: true, requestedMode: 'sync', mode: 'sync', fallback: null, inboxReminder: false },
    resolveDshPeerCallMode(),
  );
  assert.equal(resolveDshPeerCallMode({ async: false }).mode, 'sync');
  assert.equal(resolveDshPeerCallMode({ async: true }).mode, 'async_poll');
  assert.equal(resolveDshPeerCallMode({ dshPeerCallMode: 'sync' }).mode, 'sync');
  assert.equal(resolveDshPeerCallMode({ dshPeerCallMode: 'async_poll' }).mode, 'async_poll');
  assert.equal(resolveDshPeerCallMode({ dshPeerCallMode: 'async_poll' }).inboxReminder, true);

  const downgraded = resolveDshPeerCallMode({ dshPeerCallMode: 'async_event' });
  assert.equal(downgraded.ok, true);
  assert.equal(downgraded.requestedMode, 'async_event');
  assert.equal(downgraded.mode, 'async_poll');
  assert.equal(downgraded.inboxReminder, true);
  assert.equal(downgraded.fallback.code, 'PILOTS_ASYNC_EVENT_WAKE_INACTIVE');
  assert.equal(downgraded.fallback.inboxReminder, true);

  assert.equal(
    resolveDshPeerCallMode({ dshPeerCallMode: 'async_event' }, { pilots: inactivePilots }).mode,
    'async_poll',
  );
  assert.equal(resolveDshPeerCallMode({ dshPeerCallMode: 'async_event' }, { pilots: activePilots }).mode, 'async_event');
  assert.equal(
    resolveDshPeerCallMode({ dshPeerCallMode: 'async_event' }, { isAsyncEventWakeActive: () => true }).mode,
    'async_event',
  );
  assert.equal(
    resolveDshPeerCallMode({ async: true, dshPeerCallMode: 'async_event' }, { pilots: activePilots }).mode,
    'async_event',
  );
  assert.equal(
    resolveDshPeerCallMode({ async: true, dshPeerCallMode: 'async_event' }, { pilots: inactivePilots }).mode,
    'async_poll',
  );

  const conflict = resolveDshPeerCallMode({ async: false, dshPeerCallMode: 'async_event' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, 'CALL_MODE_CONFLICT');
  assert.equal(typeof conflict.message, 'string');
  assert.equal(Object.prototype.hasOwnProperty.call(conflict, 'mode'), false);
  assert.equal(resolveDshPeerCallMode({ async: true, dshPeerCallMode: 'sync' }).errorCode, 'CALL_MODE_CONFLICT');
  assert.equal(resolveDshPeerCallMode({ dshPeerCallMode: 'bogus' }).errorCode, 'CALL_MODE_CONFLICT');

  // Model-supplied causal fields are never copied into the mode decision.
  const withForgery = resolveDshPeerCallMode(
    { dshPeerCallMode: 'async_event', causalChainId: 'forged', causalHopCount: 0 },
    { pilots: activePilots },
  );
  assert.equal(withForgery.mode, 'async_event');
  assert.equal(Object.prototype.hasOwnProperty.call(withForgery, 'causalChainId'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(withForgery, 'causalHopCount'), false);
});

/* ------------------------------------------------------------------ *
 * 2. Five gates pass and per-gate blocking
 * ------------------------------------------------------------------ */

test('D-1 五道门禁全部满足时放行，常量上限保持 3000/5000/500/2/60s/1500ms/6/2KiB', () => {
  assert.deepEqual(AUTO_WAKE_GATE_LIMITS, {
    turnSettleMs: 3000,
    keystrokeQuietMs: 5000,
    composerSampleMaxAgeMs: 500,
    maxAutoWakeHops: 2,
    rateLimitWindowMs: 60_000,
    coalesceWindowMs: 1500,
    maxCoalesceEvents: 6,
    maxSummaryBytes: 2048,
  });

  const adapter = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const result = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW));
  assert.equal(result.allowed, true);
  assert.equal(result.code, 'AUTO_WAKE_ALLOWED');
  assert.equal(result.failedGate, null);
  assert.equal(result.verification, 'verified');
  assert.equal(result.checks.idle, true);
  assert.equal(result.checks.composer, true);
  assert.equal(result.checks.lease, true);
  assert.equal(result.checks.causal, true);
  assert.equal(result.checks.rateLimit, true);
});

test('门禁1：严格匹配活动会话、三值 runState 必须 idle、turn_end>=3000ms、无待审批/提问', () => {
  const adapter = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const cases = [
    ['callerSessionId 缺失', makeEvent({ callerSessionId: '' }), makeEvidence(BASE_NOW), 'CALLER_SESSION_MISSING'],
    ['非活动会话', makeEvent(), makeEvidence(BASE_NOW, { activeSessionId: 'other-session' }), 'SESSION_NOT_ACTIVE'],
    ['running 状态', makeEvent(), makeEvidence(BASE_NOW, { runState: 'RUN_STATE_RUNNING' }), 'RUN_STATE_NOT_IDLE'],
    ['未知状态', makeEvent(), makeEvidence(BASE_NOW, { runState: 'unknown' }), 'RUN_STATE_NOT_IDLE'],
    ['缺 runState', makeEvent(), makeEvidence(BASE_NOW, { runState: undefined }), 'RUN_STATE_NOT_IDLE'],
    ['turn_end 仅过 2999ms', makeEvent(), makeEvidence(BASE_NOW, { turnEndedAt: BASE_NOW - 2999 }), 'TURN_NOT_SETTLED'],
    ['缺可信 turn_end', makeEvent(), makeEvidence(BASE_NOW, { turnEndedAt: undefined }), 'TURN_END_MISSING'],
    ['有待审批', makeEvent(), makeEvidence(BASE_NOW, { pendingApprovals: 1 }), 'PENDING_INTERACTIONS'],
    ['有待提问', makeEvent(), makeEvidence(BASE_NOW, { pendingQuestions: 1 }), 'PENDING_INTERACTIONS'],
    ['待审批计数未知', makeEvent(), makeEvidence(BASE_NOW, { pendingApprovals: undefined }), 'PENDING_INTERACTIONS'],
  ];
  for (const [label, event, evidence, code] of cases) {
    const result = gateOf(adapter, event, evidence);
    assert.equal(result.allowed, false, label);
    assert.equal(result.failedGate, 1, label);
    assert.equal(result.code, code, label);
    assert.equal(result.verification, 'unverified', label);
  }
  const settled = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW, { turnEndedAt: BASE_NOW - 3000 }));
  assert.equal(settled.allowed, true, '3000ms edge must be allowed');
});

test('门禁2：ComposerActivitySnapshot 与条件投递逐项拦截', () => {
  const adapter = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const cases = [
    ['缺 ComposerActivitySnapshot', makeEvidence(BASE_NOW, { composerActivity: null }), 'COMPOSER_PROBE_MISSING'],
    ['采样年龄 501ms', makeEvidence(BASE_NOW, { composerActivity: { sampledAt: BASE_NOW - 501 } }), 'COMPOSER_SNAPSHOT_STALE'],
    ['输入框脏', makeEvidence(BASE_NOW, { composerActivity: { composerDirty: true } }), 'COMPOSER_DIRTY'],
    ['正在输入法组合', makeEvidence(BASE_NOW, { composerActivity: { isComposing: true } }), 'COMPOSER_COMPOSING'],
    [
      '距上次键入仅 4999ms',
      makeEvidence(BASE_NOW, { composerActivity: { lastKeystrokeAt: BASE_NOW - 4999 } }),
      'COMPOSER_KEYSTROKE_TOO_RECENT',
    ],
    ['窗口未聚焦', makeEvidence(BASE_NOW, { composerActivity: { windowFocused: false } }), 'WINDOW_NOT_FOCUSED'],
    ['用户不在场', makeEvidence(BASE_NOW, { composerActivity: { userPresent: false } }), 'USER_NOT_PRESENT'],
    [
      '无 promptIfIdle 且无 expectedActivityRevision',
      (() => {
        const evidence = makeEvidence(BASE_NOW);
        delete evidence.expectedActivityRevision;
        return evidence;
      })(),
      'PROMPT_IF_IDLE_UNAVAILABLE',
    ],
    [
      'activityRevision 不匹配',
      makeEvidence(BASE_NOW, { expectedActivityRevision: 8 }),
      'ACTIVITY_REVISION_MISMATCH',
    ],
  ];
  for (const [label, evidence, code] of cases) {
    const result = gateOf(adapter, makeEvent(), evidence);
    assert.equal(result.allowed, false, label);
    assert.equal(result.failedGate, 2, label);
    assert.equal(result.code, code, label);
    assert.equal(result.verification, 'unverified', label);
  }

  const withPromptIfIdle = makeEvidence(BASE_NOW);
  delete withPromptIfIdle.expectedActivityRevision;
  withPromptIfIdle.promptIfIdle = async () => ({ accepted: true });
  const promptResult = gateOf(adapter, makeEvent(), withPromptIfIdle);
  assert.equal(promptResult.allowed, true, 'promptIfIdle alone must satisfy conditional delivery');
  assert.equal(typeof promptResult.promptIfIdle, 'function');

  const edge = gateOf(
    adapter,
    makeEvent(),
    makeEvidence(BASE_NOW, {
      composerActivity: { sampledAt: BASE_NOW - 500, lastKeystrokeAt: BASE_NOW - 5000 },
    }),
  );
  assert.equal(edge.allowed, true, '500ms sample and 5000ms keystroke edges must pass');
});

test('门禁3：租约互斥，uncertain 严禁自动重发', () => {
  const adapter = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const cases = [
    ['uncertain', 'DELIVERY_UNCERTAIN'],
    ['submitting', 'DELIVERY_LEASE_HELD'],
    ['leased_wake', 'DELIVERY_LEASE_HELD'],
    ['leased_context', 'DELIVERY_LEASE_HELD'],
    ['delivered', 'DELIVERY_NOT_PENDING'],
    ['acknowledged', 'DELIVERY_NOT_PENDING'],
  ];
  for (const [deliveryState, code] of cases) {
    const result = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), { deliveryState });
    assert.equal(result.allowed, false, deliveryState);
    assert.equal(result.failedGate, 3, deliveryState);
    assert.equal(result.code, code, deliveryState);
  }
  const pending = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), { deliveryState: 'pending' });
  assert.equal(pending.allowed, true);
});

test('门禁4：服务端可信因果链存在且 hopCount < 2', () => {
  const adapter = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const missingChain = gateOf(adapter, makeEvent({ causalChainId: '' }), makeEvidence(BASE_NOW));
  assert.equal(missingChain.allowed, false);
  assert.equal(missingChain.failedGate, 4);
  assert.equal(missingChain.code, 'CAUSAL_INFO_MISSING');

  const missingHop = gateOf(adapter, makeEvent({ causalHopCount: undefined }), makeEvidence(BASE_NOW));
  assert.equal(missingHop.code, 'CAUSAL_INFO_MISSING');

  const hopTwo = gateOf(adapter, makeEvent({ causalHopCount: 2 }), makeEvidence(BASE_NOW));
  assert.equal(hopTwo.allowed, false);
  assert.equal(hopTwo.failedGate, 4);
  assert.equal(hopTwo.code, 'CAUSAL_HOP_LIMIT_REACHED');

  const hopOne = gateOf(adapter, makeEvent({ causalHopCount: 1 }), makeEvidence(BASE_NOW));
  assert.equal(hopOne.allowed, true, 'hop 1 still has one wake hop left');
});

test('门禁5：同会话滚动 60s 最多 1 次，1500ms 窗最多 6 条、摘要 <= 2KiB', () => {
  const adapter = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const lastWakeAt = BASE_NOW - 59_999;
  const limited = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), { lastWakeAt });
  assert.equal(limited.allowed, false);
  assert.equal(limited.failedGate, 5);
  assert.equal(limited.code, 'RATE_LIMITED');
  assert.equal(limited.retryAtMs, lastWakeAt + 60_000);

  const atWindowEdge = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), { lastWakeAt: BASE_NOW - 60_000 });
  assert.equal(atWindowEdge.allowed, true);

  const overflow = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), {
    lastWakeAt: null,
    batch: { eventCount: 7, byteLength: 100 },
  });
  assert.equal(overflow.allowed, false);
  assert.equal(overflow.failedGate, 5);
  assert.equal(overflow.code, 'COALESCE_OVERFLOW');

  const sixEvents = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), {
    lastWakeAt: null,
    batch: { eventCount: 6, byteLength: 100 },
  });
  assert.equal(sixEvents.allowed, true);

  const tooLarge = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), {
    lastWakeAt: null,
    batch: { eventCount: 1, byteLength: 2049 },
  });
  assert.equal(tooLarge.allowed, false);
  assert.equal(tooLarge.failedGate, 5);
  assert.equal(tooLarge.code, 'COALESCE_SUMMARY_TOO_LARGE');

  const exactBytes = gateOf(adapter, makeEvent(), makeEvidence(BASE_NOW), {
    lastWakeAt: null,
    batch: { eventCount: 1, byteLength: 2048 },
  });
  assert.equal(exactBytes.allowed, true);
});

test('缺宿主探针 / 缺 Composer 探针严格 fail-closed：unverified 且仅入箱', () => {
  const noProbe = new DshHostAdapter(null, null, { now: () => BASE_NOW });
  const missingHost = noProbe.evaluateAutoWakeGates({ event: makeEvent(), now: BASE_NOW });
  assert.equal(missingHost.allowed, false);
  assert.equal(missingHost.failedGate, 1);
  assert.equal(missingHost.code, 'HOST_PROBE_MISSING');
  assert.equal(missingHost.verification, 'unverified');

  const brokenProbe = createHostAdapter(null, null, {
    now: () => BASE_NOW,
    wakeHostProbe: () => undefined,
  });
  assert.equal(brokenProbe.evaluateAutoWakeGates({ event: makeEvent(), now: BASE_NOW }).allowed, false);
  assert.equal(brokenProbe.evaluateAutoWakeGates({ event: makeEvent(), now: BASE_NOW }).code, 'HOST_PROBE_MISSING');

  const idleOnly = createHostAdapter(null, null, {
    now: () => BASE_NOW,
    wakeHostProbe: () => ({
      activeSessionId: 'session-a',
      runState: 'idle',
      turnEndedAt: BASE_NOW - 4_000,
      pendingApprovals: 0,
      pendingQuestions: 0,
    }),
  });
  const missingComposer = idleOnly.evaluateAutoWakeGates({ event: makeEvent(), now: BASE_NOW });
  assert.equal(missingComposer.allowed, false);
  assert.equal(missingComposer.failedGate, 2);
  assert.equal(missingComposer.code, 'COMPOSER_PROBE_MISSING');
  assert.equal(missingComposer.verification, 'unverified');
});

/* ------------------------------------------------------------------ *
 * 3. Integration with real JobRuntime events
 * ------------------------------------------------------------------ */

function submitCallbackJob(runtime, { callerSessionId, chainId, hopCount, prompt }) {
  return runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot: runtime.jobsRoot,
    prompt,
    callerSessionId,
    autoWakeAllowed: true,
    trustedCausalContext: {
      causalChainId: chainId,
      causalHopCount: hopCount,
      parentJobId: null,
      originSessionId: callerSessionId,
      originTurnId: null,
    },
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'done',
  });
}

test('JobRuntime 集成：lease + wakeRequestId 投递，成功后因果 hop 0 -> 1', async () => {
  const { jobsRoot } = tempRoot('lease');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-dw-lease' });
  const submitted = submitCallbackJob(runtime, {
    callerSessionId: 'session-a',
    chainId: 'chain-a',
    hopCount: 0,
    prompt: 'one callback',
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  await runtime.waitJob(submitted.jobId, { timeoutMs: 2000 });

  let promptCalls = 0;
  let lastWakeRequestId = '';
  const adapter = createHostAdapter(
    { sessionController: { async prompt() { promptCalls += 1; return { accepted: true }; } } },
    null,
    {
      jobRuntime: runtime,
      wakeHostProbe: () => {
        const now = Date.now();
        return {
          activeSessionId: 'session-a',
          runState: 'idle',
          turnEndedAt: now - 4_000,
          pendingApprovals: 0,
          pendingQuestions: 0,
          composerActivity: {
            composerDirty: false,
            isComposing: false,
            lastKeystrokeAt: now - 6_000,
            sampledAt: now - 100,
            windowFocused: true,
            userPresent: true,
            activityRevision: 7,
          },
          expectedActivityRevision: 7,
        };
      },
    },
  );

  const delivery = await adapter.deliverJobCallbacks();
  assert.equal(delivery.deliveredCount, 1);
  assert.equal(promptCalls, 1);
  const delivered = delivery.delivered[0];
  lastWakeRequestId = delivered.wakeRequestId;
  assert.ok(lastWakeRequestId.startsWith('wake_'), 'wakeRequestId must be persisted');
  const record = runtime.callbackDelivery.get(delivered.deliveryId);
  assert.equal(record.deliveryState, 'delivered');
  assert.equal(record.wakeRequestId, lastWakeRequestId);
  assert.equal(record.causalChainId, 'chain-a');
  assert.equal(record.causalHopCount, 0);
  assert.equal(runtime.getPendingEvents().length, 0);

  const next = adapter.getTrustedCausalContext('session-a');
  assert.equal(next.causalChainId, 'chain-a');
  assert.equal(next.causalHopCount, 1);
  assert.equal(next.parentJobId, submitted.jobId);
  assert.equal(adapter.getTrustedCausalContext('fresh-session').causalHopCount, 0);
});

test('JobRuntime 集成：uncertain 事件不重发且不会调用 prompt', async () => {
  const { sandbox, jobsRoot } = tempRoot('uncertain');
  const ledger = new CallbackDeliveryLedger({
    ledgerFile: path.join(sandbox, 'callback-deliveries.json'),
    now: () => BASE_NOW,
  });
  const event = makeEvent({
    deliveryId: 'job_callback:uncertain-job',
    jobId: 'uncertain-job',
    summaryText: 'must not resend',
  });
  assert.equal(ledger.ingestJobEvent(event).ok, true);
  const lease = ledger.leaseForWake({
    deliveryId: event.deliveryId,
    callerSessionId: event.callerSessionId,
    workspaceRoot: event.workspaceRoot,
    wakeRequestId: 'wake_uncertain',
    now: BASE_NOW,
  });
  assert.equal(lease.ok, true);
  const begun = ledger.beginWakeSubmission({
    deliveryId: event.deliveryId,
    leaseToken: lease.leaseToken,
    wakeRequestId: 'wake_uncertain',
    now: BASE_NOW,
  });
  assert.equal(begun.ok, true);
  assert.equal(
    ledger.markWakeUncertain({
      deliveryId: event.deliveryId,
      leaseToken: lease.leaseToken,
      wakeRequestId: 'wake_uncertain',
      reason: 'HOST_TIMEOUT',
      now: BASE_NOW,
    }).ok,
    true,
  );

  const runtime = {
    jobsRoot,
    getPendingEvents: () => [event],
    markEventDelivered: () => ({ ok: true }),
    callbackDelivery: ledger,
  };
  let promptCalls = 0;
  const adapter = createHostAdapter(
    { sessionController: { async prompt() { promptCalls += 1; return { accepted: true }; } } },
    null,
    {
      jobRuntime: runtime,
      now: () => BASE_NOW,
      wakeHostProbe: () => makeEvidence(BASE_NOW),
    },
  );
  const delivery = await adapter.deliverJobCallbacks();
  assert.equal(delivery.deliveredCount, 0);
  assert.equal(promptCalls, 0, 'uncertain deliveries must never be auto-resent');
  assert.equal(
    delivery.skipped.some((entry) => entry.reason === 'DELIVERY_UNCERTAIN'),
    true,
    JSON.stringify(delivery.skipped),
  );
  assert.equal(ledger.get(event.deliveryId).deliveryState, 'uncertain');
});

test('JobRuntime 集成：7 条事件合并上限 6 条，第 7 条留在收件箱；60s 内再次触发被限频', async () => {
  const { jobsRoot } = tempRoot('coalesce');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-dw-coalesce' });
  const jobs = [];
  for (let index = 0; index < 7; index += 1) {
    const submitted = submitCallbackJob(runtime, {
      callerSessionId: 'session-b',
      chainId: 'chain-b',
      hopCount: 0,
      prompt: `coalesce callback ${index}`,
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    jobs.push(submitted.jobId);
  }
  await Promise.all(jobs.map((jobId) => runtime.waitJob(jobId, { timeoutMs: 2000 })));

  let promptCalls = 0;
  let lastText = '';
  const adapter = createHostAdapter(
    { sessionController: { async prompt() { promptCalls += 1; return { accepted: true }; } } },
    null,
    {
      jobRuntime: runtime,
      wakeHostProbe: () => {
        const now = Date.now();
        return {
          activeSessionId: 'session-b',
          runState: 'idle',
          turnEndedAt: now - 4_000,
          pendingApprovals: 0,
          pendingQuestions: 0,
          composerActivity: {
            composerDirty: false,
            isComposing: false,
            lastKeystrokeAt: now - 6_000,
            sampledAt: now - 100,
            windowFocused: true,
            userPresent: true,
            activityRevision: 7,
          },
          promptIfIdle: async ({ text }) => {
            promptCalls += 1;
            lastText = text;
            return { accepted: true };
          },
        };
      },
    },
  );

  const offered = adapter.offerJobCallbacks();
  assert.equal(offered.ok, true);
  assert.equal(offered.scheduledCount, 7);
  const flushed = await adapter.flushAutoWakeBuckets();
  const result = flushed.results[0];
  assert.equal(result.deliveredCount, 6, 'at most six events per coalesced wake');
  assert.equal(result.eventCount, 6);
  assert.ok(result.summaryBytes <= 2048, `summary ${result.summaryBytes} must stay <= 2KiB`);
  assert.equal(
    result.skipped.some((entry) => entry.reason === 'COALESCE_OVERFLOW'),
    true,
    JSON.stringify(result.skipped),
  );
  assert.equal(promptCalls, 1, 'six events must produce exactly one promptIfIdle call');
  assert.match(lastText, /completion callback/i);
  assert.equal(runtime.getPendingEvents().length, 1, 'the seventh event stays in the inbox');

  const second = await adapter.deliverJobCallbacks();
  assert.equal(second.deliveredCount, 0);
  assert.equal(promptCalls, 1, 'rolling 60s limit allows only one active wake per session');
  assert.equal(
    second.skipped.some((entry) => entry.reason === 'RATE_LIMITED'),
    true,
    JSON.stringify(second.skipped),
  );
  assert.equal(runtime.getPendingEvents().length, 1);
  assert.equal((await adapter.flushAutoWakeBuckets()).flushedCount, 0, 'no polling timer remains');
});

test('JobRuntime 集成：因果 hop 达到 2 的旧事件不主动唤醒', async () => {
  const { jobsRoot } = tempRoot('hop-limit');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-dw-hop' });
  const submitted = submitCallbackJob(runtime, {
    callerSessionId: 'session-c',
    chainId: 'chain-c',
    hopCount: 2,
    prompt: 'hop limit callback',
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  await runtime.waitJob(submitted.jobId, { timeoutMs: 2000 });

  let promptCalls = 0;
  const adapter = createHostAdapter(
    { sessionController: { async prompt() { promptCalls += 1; return { accepted: true }; } } },
    null,
    {
      jobRuntime: runtime,
      wakeHostProbe: evidenceProbe('session-c'),
    },
  );
  const delivery = await adapter.deliverJobCallbacks();
  assert.equal(delivery.deliveredCount, 0);
  assert.equal(promptCalls, 0);
  assert.equal(
    delivery.skipped.some((entry) => entry.reason === 'CAUSAL_HOP_LIMIT_REACHED'),
    true,
    JSON.stringify(delivery.skipped),
  );
  assert.equal(runtime.getPendingEvents().length, 1);
});
