/**
 * Batch D（方案 A）Wave 1 - Chunk L acceptance tests.
 *
 * Covers:
 *  1. passive context claim vs active wake CAS mutual exclusion (zero double delivery);
 *  2. leased_wake expiry recoverable, while submitting / uncertain never auto-resend;
 *  3. restart recovers state from the atomic JSON ledger;
 *  4. causal chain hop 0 -> 1 -> 2 eligibility, hop >= 2 / missing-causal blocking,
 *     and forged causal parameters rejected;
 *  5. 60s per-session rate limit (max 1 wake), 1500ms coalescing (max 6 events,
 *     <= 2KiB summary, overflow stays pending);
 *  6. BridgeStore.wait / waitBatch AbortSignal cancellation releases waiters
 *     within tens of milliseconds and never cancels the underlying session turn.
 *
 * All state lives under os.tmpdir(); no $HOME access, no child processes, and
 * every one-shot timer is disposed by the test teardown.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CallbackDeliveryLedger,
  CallbackDeliveryCoordinator,
  MAX_AUTO_WAKE_HOPS,
  RATE_LIMIT_WINDOW_MS,
  COALESCE_WINDOW_MS,
  MAX_COALESCE_EVENTS,
  MAX_SUMMARY_BYTES,
  evaluateCausalWakeEligibility,
  deliveryIdForJob,
} from '../dsh-plugin/lib/core/callback-delivery.mjs';
import { createJobRuntime } from '../dsh-plugin/lib/core/job-runtime.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';

const sandboxes = [];

after(() => {
  for (const sandbox of sandboxes) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  sandboxes.length = 0;
});

function tempRoot(label) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `d-l-${label}-`));
  sandboxes.push(sandbox);
  return {
    sandbox,
    jobsRoot: path.join(sandbox, 'jobs'),
    workspaceRoot: path.join(sandbox, 'workspace'),
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventInput(overrides = {}) {
  const { jobsRoot, workspaceRoot } = overrides;
  const jobId = overrides.jobId || `job-${Math.random().toString(36).slice(2)}`;
  return {
    deliveryId: overrides.deliveryId || deliveryIdForJob(jobId),
    jobId,
    callerSessionId: overrides.callerSessionId || 'session-a',
    workspaceRoot: overrides.workspaceRoot || (workspaceRoot || path.join(jobsRoot || os.tmpdir(), 'ws')),
    causalChainId: overrides.causalChainId !== undefined ? overrides.causalChainId : 'chain-1',
    causalHopCount: overrides.causalHopCount !== undefined ? overrides.causalHopCount : 0,
    parentJobId: overrides.parentJobId ?? null,
    originSessionId: overrides.originSessionId ?? null,
    originTurnId: overrides.originTurnId ?? null,
    summaryText: overrides.summaryText !== undefined ? overrides.summaryText : `done ${jobId}`,
    createdAt: overrides.createdAt,
  };
}

/* ------------------------------------------------------------------ *
 * 1. CAS mutual exclusion
 * ------------------------------------------------------------------ */

test('D-1: 上下文领取与主动唤醒共享 CAS，同一事件零双投递', async (t) => {
  const { sandbox, jobsRoot, workspaceRoot } = tempRoot('cas-mutex');
  const ledgerPath = path.join(jobsRoot, 'callback-deliveries.json');
  const ledger = new CallbackDeliveryLedger({ jobsRoot, leaseOwner: 'test-cas' });
  t.after(() => ledger.dispose());

  const input = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-cas-1' });
  assert.equal(ledger.ingestJobEvent(input).ok, true);

  // Two simultaneous claims for the same event: exactly one acquires the lease.
  const [contextClaim, wakeClaim] = await Promise.all([
    Promise.resolve().then(() => ledger.claimForContext({ deliveryId: input.deliveryId })),
    Promise.resolve().then(() => ledger.leaseForWake({ deliveryId: input.deliveryId, callerSessionId: input.callerSessionId })),
  ]);
  const successes = [contextClaim, wakeClaim].filter((result) => result && result.ok === true);
  assert.equal(successes.length, 1, 'exactly one of context/wake may win the CAS');
  assert.equal(ledger.get(input.deliveryId).deliveryState, contextClaim.ok ? 'leased_context' : 'leased_wake');
  const loser = contextClaim.ok ? wakeClaim : contextClaim;
  assert.equal(loser.ok, false);

  // The context winner finalizes to context_claimed; wake then stays blocked forever.
  assert.equal(ledger.markContextClaimed({ deliveryId: input.deliveryId, leaseToken: contextClaim.leaseToken }).ok, true);
  assert.equal(ledger.get(input.deliveryId).deliveryState, 'context_claimed');
  const wakeAfterContext = ledger.leaseForWake({ deliveryId: input.deliveryId, callerSessionId: input.callerSessionId });
  assert.equal(wakeAfterContext.ok, false);
  assert.equal(wakeAfterContext.deliveryState, 'context_claimed');
  assert.equal(fs.existsSync(ledgerPath), true);

  // End-to-end: a wake bucket created before a passive context render must not
  // deliver after the render claims the same event through the shared ledger.
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-cas', callbackDelivery: ledger });
  const job = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'cas event',
    callerSessionId: 'session-cas',
    autoWakeAllowed: true,
    trustedCausalContext: { causalChainId: 'chain-cas', causalHopCount: 0 },
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'cas result',
  });
  await runtime.waitJob(job.jobId, { timeoutMs: 2000 });
  const [event] = runtime.getPendingEvents();
  assert.ok(event);
  assert.equal(event.deliveryId, deliveryIdForJob(job.jobId));

  const store = new BridgeStore({ callbackDelivery: ledger });
  t.after(() => store.dispose());
  store.createSession({ sessionId: 'session-cas', workspaceRoot, clientId: 'codex', threadOrConvId: 'thread-cas' });
  store.addJobCallback({
    sessionId: 'session-cas',
    workspaceRoot,
    jobId: job.jobId,
    deliveryId: event.deliveryId,
    callerSessionId: 'session-cas',
    causalChainId: 'chain-cas',
    causalHopCount: 0,
    title: 'CAS job done',
    summaryText: 'CAS job done',
  });

  const calls = [];
  const coordinator = new CallbackDeliveryCoordinator({
    ledger,
    leaseOwner: 'test-cas-coordinator',
    submitWake: async (request) => {
      calls.push(request);
      return { accepted: true };
    },
  });
  t.after(() => coordinator.dispose());
  const offered = coordinator.offer(
    {
      deliveryId: event.deliveryId,
      jobId: job.jobId,
      callerSessionId: 'session-cas',
      workspaceRoot,
      causalChainId: 'chain-cas',
      causalHopCount: 0,
      summaryText: 'CAS job done',
    },
    { now: Date.now() },
  );
  assert.equal(offered.ok, true, JSON.stringify(offered));

  const rendered = store.renderPromptContext('session-cas');
  assert.match(rendered, /CAS job done/);
  assert.equal(ledger.get(event.deliveryId).deliveryState, 'context_claimed');

  const flushed = await coordinator.flushAll(Date.now() + COALESCE_WINDOW_MS);
  assert.equal(flushed.results[0].ok, false);
  assert.equal(flushed.results[0].code, 'NO_ELIGIBLE_EVENTS');
  assert.equal(calls.length, 0, 'passive context claim must block any active wake');
  assert.equal(ledger.get(event.deliveryId).deliveryState, 'context_claimed');
  assert.equal(runtime.getPendingEvents().length, 0, 'context_claimed events leave the pending set');
});

/* ------------------------------------------------------------------ *
 * 2. lease expiry vs submitting/uncertain
 * ------------------------------------------------------------------ */

test('D-1: leased_wake 超时可回收，但 submitting / uncertain 绝不自动重发', () => {
  const { jobsRoot, workspaceRoot } = tempRoot('lease-recovery');
  let now = 1_000_000_000;
  const nowFn = () => now;
  const ledger = new CallbackDeliveryLedger({ jobsRoot, now: nowFn, leaseMs: 100, leaseOwner: 'test-lease' });

  const expired = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-expired' });
  ledger.ingestJobEvent(expired);
  const firstLease = ledger.leaseForWake({ deliveryId: expired.deliveryId, callerSessionId: expired.callerSessionId });
  assert.equal(firstLease.ok, true);
  assert.equal(ledger.get(expired.deliveryId).deliveryState, 'leased_wake');
  now += 101;
  const recovered = ledger.recoverExpiredLeases(now);
  assert.equal(recovered.recovered.includes(expired.deliveryId), true);
  assert.equal(ledger.get(expired.deliveryId).deliveryState, 'pending');
  const secondLease = ledger.leaseForWake({ deliveryId: expired.deliveryId, callerSessionId: expired.callerSessionId });
  assert.equal(secondLease.ok, true);
  assert.equal(ledger.beginWakeSubmission({
    deliveryId: expired.deliveryId,
    leaseToken: secondLease.leaseToken,
    wakeRequestId: secondLease.wakeRequestId,
  }).ok, true);
  assert.equal(ledger.get(expired.deliveryId).deliveryState, 'submitting');

  // Lease expiry must never pull a submitting event back to pending.
  now += 101;
  const afterSubmitExpiry = ledger.recoverExpiredLeases(now);
  assert.equal(afterSubmitExpiry.recovered.includes(expired.deliveryId), false);
  assert.equal(ledger.get(expired.deliveryId).deliveryState, 'submitting');
  assert.equal(ledger.leaseForWake({ deliveryId: expired.deliveryId, callerSessionId: expired.callerSessionId }).ok, false);
  assert.equal(ledger.beginWakeSubmission({
    deliveryId: expired.deliveryId,
    leaseToken: secondLease.leaseToken,
    wakeRequestId: secondLease.wakeRequestId,
  }).code, 'WAKE_ALREADY_SUBMITTING');
  assert.equal(ledger.markWakeDelivered({
    deliveryId: expired.deliveryId,
    leaseToken: secondLease.leaseToken,
    wakeRequestId: secondLease.wakeRequestId,
  }).ok, true);
  assert.equal(ledger.get(expired.deliveryId).deliveryState, 'delivered');

  const uncertain = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-uncertain' });
  ledger.ingestJobEvent(uncertain);
  const lease = ledger.leaseForWake({ deliveryId: uncertain.deliveryId, callerSessionId: uncertain.callerSessionId });
  assert.equal(lease.ok, true);
  assert.equal(ledger.beginWakeSubmission({
    deliveryId: uncertain.deliveryId,
    leaseToken: lease.leaseToken,
    wakeRequestId: lease.wakeRequestId,
  }).ok, true);
  assert.equal(ledger.markWakeUncertain({
    deliveryId: uncertain.deliveryId,
    leaseToken: lease.leaseToken,
    wakeRequestId: lease.wakeRequestId,
    reason: 'HOST_TIMEOUT',
  }).ok, true);
  const state = ledger.get(uncertain.deliveryId);
  assert.equal(state.deliveryState, 'uncertain');
  assert.equal(state.failureReason, 'HOST_TIMEOUT');

  now += 1000;
  const afterUncertainExpiry = ledger.recoverExpiredLeases(now);
  assert.equal(afterUncertainExpiry.recovered.includes(uncertain.deliveryId), false);
  assert.equal(ledger.get(uncertain.deliveryId).deliveryState, 'uncertain');
  const retry = ledger.leaseForWake({ deliveryId: uncertain.deliveryId, callerSessionId: uncertain.callerSessionId });
  assert.equal(retry.ok, false);
  assert.equal(retry.code, 'DELIVERY_UNCERTAIN');
  assert.equal(ledger.markWakeDelivered({
    deliveryId: uncertain.deliveryId,
    leaseToken: lease.leaseToken,
    wakeRequestId: lease.wakeRequestId,
  }).ok, false);
});

/* ------------------------------------------------------------------ *
 * 3. restart recovery
 * ------------------------------------------------------------------ */

test('D-1: 重启从 JSON 投递账本恢复，in-flight submitting 收口 uncertain', () => {
  const { jobsRoot, workspaceRoot } = tempRoot('restart');
  let now = 2_000_000_000;
  const nowFn = () => now;
  const ledgerFile = path.join(jobsRoot, 'callback-deliveries.json');
  const first = new CallbackDeliveryLedger({ jobsRoot, now: nowFn, leaseMs: 1000, leaseOwner: 'boot-a' });

  const delivered = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-delivered' });
  first.ingestJobEvent(delivered);
  const deliveredLease = first.leaseForWake({ deliveryId: delivered.deliveryId, callerSessionId: delivered.callerSessionId });
  assert.equal(first.beginWakeSubmission({
    deliveryId: delivered.deliveryId,
    leaseToken: deliveredLease.leaseToken,
    wakeRequestId: deliveredLease.wakeRequestId,
  }).ok, true);
  assert.equal(first.markWakeDelivered({
    deliveryId: delivered.deliveryId,
    leaseToken: deliveredLease.leaseToken,
    wakeRequestId: deliveredLease.wakeRequestId,
  }).ok, true);

  const leased = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-leased' });
  first.ingestJobEvent(leased);
  assert.equal(first.leaseForWake({ deliveryId: leased.deliveryId, callerSessionId: leased.callerSessionId }).ok, true);

  const inFlight = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-inflight' });
  first.ingestJobEvent(inFlight);
  const inFlightLease = first.leaseForWake({ deliveryId: inFlight.deliveryId, callerSessionId: inFlight.callerSessionId });
  assert.equal(first.beginWakeSubmission({
    deliveryId: inFlight.deliveryId,
    leaseToken: inFlightLease.leaseToken,
    wakeRequestId: inFlightLease.wakeRequestId,
  }).ok, true);

  assert.equal(fs.existsSync(ledgerFile), true);
  const document = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.records.length, 3);
  const requiredKeys = [
    'deliveryId',
    'jobId',
    'callerSessionId',
    'workspaceRoot',
    'deliveryState',
    'leaseOwner',
    'leaseToken',
    'leaseExpiresAt',
    'wakeRequestId',
    'batchId',
    'hostAccepted',
    'causalChainId',
    'causalHopCount',
    'parentJobId',
    'originSessionId',
    'originTurnId',
    'summaryText',
    'createdAt',
    'updatedAt',
    'acknowledgedAt',
  ];
  for (const key of requiredKeys) {
    assert.equal(Object.prototype.hasOwnProperty.call(document.records[0], key), true, `ledger record missing ${key}`);
  }

  // Advance past both the leased lease and the in-flight lease, then restart.
  now += 2000;
  const second = new CallbackDeliveryLedger({ jobsRoot, now: nowFn, leaseMs: 1000, leaseOwner: 'boot-b' });
  assert.equal(second.get(delivered.deliveryId).deliveryState, 'delivered');
  assert.equal(second.get(delivered.deliveryId).hostAccepted, true);
  assert.equal(second.get(leased.deliveryId).deliveryState, 'pending', 'expired leased_wake is recovered on load');
  const recoveredInFlight = second.get(inFlight.deliveryId);
  assert.equal(recoveredInFlight.deliveryState, 'uncertain', 'in-flight submitting must not auto-resend after restart');
  assert.equal(recoveredInFlight.failureReason, 'RECOVERED_AFTER_RESTART');
  assert.equal(second.leaseForWake({ deliveryId: inFlight.deliveryId, callerSessionId: inFlight.callerSessionId }).ok, false);

  // The recovered event may be leased again, proving persistence of the reset.
  const reLeased = second.leaseForWake({ deliveryId: leased.deliveryId, callerSessionId: leased.callerSessionId });
  assert.equal(reLeased.ok, true);
  assert.equal(second.get(leased.deliveryId).deliveryState, 'leased_wake');

  // No temp residue beside the ledger.
  const leftovers = fs
    .readdirSync(jobsRoot)
    .filter((name) => name.startsWith('.callback-deliveries.json.') && name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

/* ------------------------------------------------------------------ *
 * 4. causal chain + forged overrides
 * ------------------------------------------------------------------ */

test('D-1: 因果链 hop 0/1 可唤醒，hop>=2 或缺省因果信息阻断唤醒但允许被动领取', () => {
  const { jobsRoot, workspaceRoot } = tempRoot('causal-ledger');
  const ledger = new CallbackDeliveryLedger({ jobsRoot, leaseOwner: 'test-causal' });
  assert.equal(MAX_AUTO_WAKE_HOPS, 2);

  const hopZero = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-hop0', causalHopCount: 0 });
  const hopOne = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-hop1', causalHopCount: 1 });
  const hopTwo = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-hop2', causalHopCount: 2 });
  const missingChain = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-nochain', causalChainId: null, causalHopCount: 0 });
  const missingHop = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-nohop', causalChainId: 'chain-x', causalHopCount: null });
  for (const input of [hopZero, hopOne, hopTwo, missingChain, missingHop]) ledger.ingestJobEvent(input);

  assert.equal(ledger.leaseForWake({ deliveryId: hopZero.deliveryId, callerSessionId: hopZero.callerSessionId }).ok, true);
  assert.equal(ledger.leaseForWake({ deliveryId: hopOne.deliveryId, callerSessionId: hopOne.callerSessionId }).ok, true);
  const blocked = ledger.leaseForWake({ deliveryId: hopTwo.deliveryId, callerSessionId: hopTwo.callerSessionId });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reasonCode, 'CAUSAL_HOP_LIMIT_REACHED');
  assert.equal(ledger.get(hopTwo.deliveryId).deliveryState, 'pending', 'blocked wake stays in inbox');
  assert.equal(ledger.claimForContext({ deliveryId: hopTwo.deliveryId }).ok, true, 'hop>=2 still allows passive claim');

  const noChainWake = ledger.leaseForWake({ deliveryId: missingChain.deliveryId, callerSessionId: missingChain.callerSessionId });
  assert.equal(noChainWake.ok, false);
  assert.equal(noChainWake.reasonCode, 'CAUSAL_INFO_MISSING');
  assert.equal(ledger.claimForContext({ deliveryId: missingChain.deliveryId }).ok, true, 'legacy events allow passive claim');

  const noHopWake = ledger.leaseForWake({ deliveryId: missingHop.deliveryId, callerSessionId: missingHop.callerSessionId });
  assert.equal(noHopWake.ok, false);
  assert.equal(noHopWake.reasonCode, 'CAUSAL_INFO_MISSING');
  assert.equal(ledger.claimForContext({ deliveryId: missingHop.deliveryId }).ok, true);

  assert.deepEqual(evaluateCausalWakeEligibility({ causalChainId: 'c', causalHopCount: 2 }), {
    ok: false,
    reasonCode: 'CAUSAL_HOP_LIMIT_REACHED',
  });
  assert.deepEqual(evaluateCausalWakeEligibility({ causalChainId: 'c', causalHopCount: 1 }), { ok: true, reasonCode: 'OK' });
});

test('D-1: JobRuntime 只接纳 trustedCausalContext，拒绝伪造因果并纳入 requestId 幂等', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('causal-runtime');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-causal' });

  const trusted = await runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    requestId: 'causal-request-1',
    prompt: 'trusted causal job',
    callerSessionId: 'caller-causal',
    autoWakeAllowed: true,
    // Forged top-level/metadata values must be ignored.
    causalChainId: 'forged-chain',
    causalHopCount: 0,
    metadata: { callerSessionId: 'caller-causal', causalChainId: 'forged-chain', causalHopCount: 0 },
    trustedCausalContext: {
      causalChainId: 'trusted-chain',
      causalHopCount: 2,
      parentJobId: 'parent-job-1',
      originSessionId: 'origin-session-1',
      originTurnId: 'origin-turn-1',
    },
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'trusted result',
  });
  assert.equal(trusted.ok, true, JSON.stringify(trusted));
  await runtime.waitJob(trusted.jobId, { timeoutMs: 2000 });

  const job = runtime.getJob(trusted.jobId).job;
  assert.equal(job.causalChainId, 'trusted-chain');
  assert.equal(job.causalHopCount, 2);
  assert.equal(job.parentJobId, 'parent-job-1');
  assert.equal(job.originSessionId, 'origin-session-1');
  assert.equal(job.originTurnId, 'origin-turn-1');
  const meta = JSON.parse(fs.readFileSync(path.join(jobsRoot, trusted.jobId, 'meta.json'), 'utf8'));
  assert.equal(meta.causalChainId, 'trusted-chain');
  assert.equal(meta.causalHopCount, 2);

  const [event] = runtime.getPendingEvents();
  assert.equal(event.causalChainId, 'trusted-chain');
  assert.equal(event.causalHopCount, 2);
  const ledgerRecord = runtime.callbackDelivery.get(event.deliveryId);
  assert.equal(ledgerRecord.causalChainId, 'trusted-chain');
  assert.equal(ledgerRecord.causalHopCount, 2);
  const wakeBlocked = runtime.callbackDelivery.leaseForWake({
    deliveryId: event.deliveryId,
    callerSessionId: 'caller-causal',
  });
  assert.equal(wakeBlocked.ok, false);
  assert.equal(wakeBlocked.reasonCode, 'CAUSAL_HOP_LIMIT_REACHED');
  assert.equal(runtime.callbackDelivery.claimForContext({ deliveryId: event.deliveryId }).ok, true);

  // Same requestId + same trusted causal context is reusable.
  const replay = await runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    requestId: 'causal-request-1',
    prompt: 'trusted causal job',
    callerSessionId: 'caller-causal',
    autoWakeAllowed: true,
    trustedCausalContext: {
      causalChainId: 'trusted-chain',
      causalHopCount: 2,
      parentJobId: 'parent-job-1',
      originSessionId: 'origin-session-1',
      originTurnId: 'origin-turn-1',
    },
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'must not run',
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.reused, true);
  assert.equal(replay.jobId, trusted.jobId);

  // A different causal chain under the same requestId must conflict.
  const conflict = await runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    requestId: 'causal-request-1',
    prompt: 'trusted causal job',
    callerSessionId: 'caller-causal',
    autoWakeAllowed: true,
    trustedCausalContext: {
      causalChainId: 'forged-chain',
      causalHopCount: 0,
    },
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'must not run',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');

  // Without trustedCausalContext, forged parameters never populate causal fields.
  const missing = await runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    requestId: 'causal-request-2',
    prompt: 'missing causal job',
    callerSessionId: 'caller-causal',
    autoWakeAllowed: true,
    causalChainId: 'forged-chain',
    causalHopCount: 0,
    metadata: { causalChainId: 'forged-chain', causalHopCount: 0 },
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'missing result',
  });
  assert.equal(missing.ok, true);
  await runtime.waitJob(missing.jobId, { timeoutMs: 2000 });
  const missingJob = runtime.getJob(missing.jobId).job;
  assert.equal(missingJob.causalChainId, null);
  assert.equal(missingJob.causalHopCount, null);
  const missingEvent = runtime.getPendingEvents().find((candidate) => candidate.jobId === missing.jobId);
  assert.ok(missingEvent);
  assert.equal(runtime.callbackDelivery.leaseForWake({
    deliveryId: missingEvent.deliveryId,
    callerSessionId: 'caller-causal',
  }).reasonCode, 'CAUSAL_INFO_MISSING');
});

test('D-1: autoWakeAllowed 仅由可信 async_event 模式/显式服务端开关授予', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('auto-wake');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-auto-wake' });
  const submit = (overrides = {}) =>
    runtime.submitJob({
      provider: 'codex',
      action: 'codex_run',
      workspaceRoot,
      prompt: 'auto wake mode',
      budgets: { executionTimeoutSec: 60 },
      run: async () => 'ok',
      ...overrides,
    });

  const defaultDerived = submit({ requestId: 'aw-1', callerSessionId: 'session-aw' });
  const asyncEvent = submit({
    requestId: 'aw-2',
    callerSessionId: 'session-aw',
    dshPeerCallMode: 'async_event',
    autoWakeAuthorized: true,
  });
  const asyncEventUno = submit({ requestId: 'aw-3', callerSessionId: 'session-aw', dshPeerCallMode: 'async_event' });
  const asyncPoll = submit({ requestId: 'aw-4', callerSessionId: 'session-aw', dshPeerCallMode: 'async_poll', autoWakeAuthorized: true });
  const legacyExplicit = submit({ requestId: 'aw-5', callerSessionId: 'session-aw', autoWakeAllowed: true });
  const noCaller = submit({ requestId: 'aw-6', dshPeerCallMode: 'async_event', autoWakeAuthorized: true });
  const jobs = await Promise.all([defaultDerived, asyncEvent, asyncEventUno, asyncPoll, legacyExplicit, noCaller]);
  for (const result of jobs) assert.equal(result.ok, true, JSON.stringify(result));
  await Promise.all(jobs.map((result) => runtime.waitJob(result.jobId, { timeoutMs: 2000 })));

  assert.equal(defaultDerived.autoWakeAllowed, false, 'callerSessionId alone no longer grants auto wake');
  assert.equal(asyncEvent.autoWakeAllowed, true);
  assert.equal(asyncEventUno.autoWakeAllowed, true);
  assert.equal(asyncPoll.autoWakeAllowed, false);
  assert.equal(legacyExplicit.autoWakeAllowed, true, 'explicit trusted flag stays backward compatible');
  assert.equal(noCaller.autoWakeAllowed, false);
});

/* ------------------------------------------------------------------ *
 * 5. rate limit + coalescing
 * ------------------------------------------------------------------ */

test('D-1: 60s 限频每会话最多 1 次唤醒，1500ms 合并最多 6 条且摘要 <=2KiB', async (t) => {
  const { jobsRoot, workspaceRoot } = tempRoot('rate-coalesce');
  let now = 3_000_000_000;
  const nowFn = () => now;
  const ledger = new CallbackDeliveryLedger({ jobsRoot, now: nowFn, leaseOwner: 'test-coord', leaseMs: 60_000 });
  const calls = [];
  const coordinator = new CallbackDeliveryCoordinator({
    ledger,
    now: nowFn,
    leaseOwner: 'test-coord',
    submitWake: async (request) => {
      calls.push(request);
      return { accepted: true };
    },
  });
  t.after(() => coordinator.dispose());

  assert.equal(RATE_LIMIT_WINDOW_MS, 60_000);
  assert.equal(COALESCE_WINDOW_MS, 1500);
  assert.equal(MAX_COALESCE_EVENTS, 6);
  assert.equal(MAX_SUMMARY_BYTES, 2048);

  // First wake for session-a.
  const first = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-rate-1', callerSessionId: 'session-rate-a' });
  const offerFirst = coordinator.offer(first, { now });
  assert.equal(offerFirst.ok, true);
  assert.equal(offerFirst.scheduled, true);
  now += COALESCE_WINDOW_MS;
  const flushedFirst = await coordinator.flushAll(now);
  assert.equal(flushedFirst.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(flushedFirst.results[0].eventCount, 1);

  // A second event in the same rolling window must be rejected (no second wake).
  const second = eventInput({ jobsRoot, workspaceRoot, jobId: 'job-rate-2', callerSessionId: 'session-rate-a' });
  const limited = coordinator.offer(second, { now });
  assert.equal(limited.ok, false);
  assert.equal(limited.reasonCode, 'RATE_LIMITED');
  assert.equal(limited.retryAtMs, now + RATE_LIMIT_WINDOW_MS);
  assert.equal(ledger.get(second.deliveryId).deliveryState, 'pending');
  assert.equal((await coordinator.flushAll(now)).results.length, 0);
  assert.equal(calls.length, 1);

  // After the rolling window expires the same event may wake.
  now += RATE_LIMIT_WINDOW_MS;
  const offeredAgain = coordinator.offer(second, { now });
  assert.equal(offeredAgain.ok, true);
  const flushedSecond = await coordinator.flushAll(now);
  assert.equal(flushedSecond.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].events.length, 1);

  // Coalescing: 8 short events in one 1500ms window -> one wake carrying max 6;
  // the remaining 2 stay pending in the inbox.
  const coalesceSession = 'session-coalesce';
  for (let index = 0; index < 8; index += 1) {
    const input = eventInput({
      jobsRoot,
      workspaceRoot,
      jobId: `job-coalesce-${index}`,
      callerSessionId: coalesceSession,
      summaryText: `event-${index}`,
    });
    const result = coordinator.offer(input, { now });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  const coalesced = await coordinator.flushAll(now);
  assert.equal(coalesced.ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].events.length, 6, 'max 6 events per coalesced wake');
  assert.equal(ledger.list({ callerSessionId: coalesceSession, state: 'pending' }).length, 2);
  assert.equal(ledger.list({ callerSessionId: coalesceSession, state: 'delivered' }).length, 6);
  assert.equal(new Set(calls[2].deliveryIds).size, 6);
  assert.equal(calls[2].callerSessionId, coalesceSession);

  // Byte cap: 6 * 500-byte summary lines cannot all fit in 2048 bytes.
  now += RATE_LIMIT_WINDOW_MS;
  const byteSession = 'session-bytes';
  const bigEvents = [];
  for (let index = 0; index < 6; index += 1) {
    const input = eventInput({
      jobsRoot,
      workspaceRoot,
      jobId: `job-bytes-${index}`,
      callerSessionId: byteSession,
      summaryText: `b${index}-${'x'.repeat(497)}`,
    });
    bigEvents.push(input);
    assert.equal(coordinator.offer(input, { now }).ok, true);
  }
  const byteFlushed = await coordinator.flushAll(now);
  assert.equal(byteFlushed.ok, true);
  assert.equal(calls.length, 4);
  const byteCall = calls[3];
  assert.ok(Buffer.byteLength(byteCall.summaryText, 'utf8') <= MAX_SUMMARY_BYTES);
  assert.ok(byteCall.events.length < 6, 'overflow events must not be squeezed into the wake');
  assert.ok(byteCall.events.length > 0);
  const pendingBytes = ledger.list({ callerSessionId: byteSession, state: 'pending' });
  assert.equal(pendingBytes.length, 6 - byteCall.events.length, 'overflow stays in the inbox');
  for (const record of pendingBytes) assert.equal(record.deliveryState, 'pending');

  // No one-shot timers remain after explicit flushing.
  assert.equal(coordinator.getStats().scheduledTimers, 0);
  assert.equal(coordinator.getStats().pendingBuckets, 0);

  // Never coalesce across callerSessionId or workspaceRoot.
  now += RATE_LIMIT_WINDOW_MS;
  const crossA = eventInput({
    jobsRoot,
    workspaceRoot,
    jobId: 'job-cross-a',
    callerSessionId: 'session-cross-a',
    summaryText: 'cross-a',
  });
  const crossB = eventInput({
    jobsRoot,
    workspaceRoot,
    jobId: 'job-cross-b',
    callerSessionId: 'session-cross-b',
    summaryText: 'cross-b',
  });
  assert.equal(coordinator.offer(crossA, { now }).ok, true);
  assert.equal(coordinator.offer(crossB, { now }).ok, true);
  const crossFlush = await coordinator.flushAll(now);
  assert.equal(crossFlush.results.length, 2);
  assert.equal(crossFlush.results.every((result) => result.ok === true), true);
  assert.equal(crossFlush.results[0].callerSessionId === crossFlush.results[1].callerSessionId, false);
  assert.equal(calls.length, 6);
  assert.equal(coordinator.getStats().scheduledTimers, 0);
});

/* ------------------------------------------------------------------ *
 * 6. BridgeStore wait cancellation
 * ------------------------------------------------------------------ */

test('D-1: BridgeStore.wait 与 waitBatch 收到 abort 在数十毫秒内释放 waiter，底层回合继续运行', async (t) => {
  const { workspaceRoot } = tempRoot('wait-cancel');
  const store = new BridgeStore();
  t.after(() => store.dispose());
  store.createSession({ sessionId: 'session-wait-1', workspaceRoot, clientId: 'codex', threadOrConvId: 'thread-1' });
  store.createSession({ sessionId: 'session-wait-2', workspaceRoot, clientId: 'codex', threadOrConvId: 'thread-2' });
  store.noteSessionActivity('session-wait-1', true);
  store.noteSessionActivity('session-wait-2', true);

  const singleController = new AbortController();
  const singleStarted = Date.now();
  const singlePending = store.wait({
    sessionId: 'session-wait-1',
    timeoutMs: 5_000,
    stallTimeoutMs: 5_000,
    signal: singleController.signal,
  });
  await delay(30);
  singleController.abort();
  const singleResult = await singlePending;
  const singleElapsed = Date.now() - singleStarted;
  assert.equal(singleResult.ok, false);
  assert.equal(singleResult.cancelled, true);
  assert.equal(singleResult.waitStatus, 'cancelled');
  assert.equal(singleResult.exitReason, 'client_cancelled');
  assert.ok(singleElapsed < 500, `wait cancelled in ${singleElapsed}ms`);
  assert.equal(store.getCounts().waiters, 0, 'abort must deregister the parked waiter');
  assert.equal(store.getSession('session-wait-1').running, true, 'the underlying turn is never cancelled');

  // Direct waitForActivity callers get the same explicit cancellation shape.
  const directController = new AbortController();
  const directStarted = Date.now();
  const directPending = store.waitForActivity({
    sessionId: 'session-wait-1',
    timeoutMs: 5_000,
    stallTimeoutMs: 5_000,
    signal: directController.signal,
  });
  await delay(30);
  directController.abort();
  const directResult = await directPending;
  const directElapsed = Date.now() - directStarted;
  assert.equal(directResult.ok, false);
  assert.equal(directResult.cancelled, true);
  assert.equal(directResult.waitStatus, 'cancelled');
  assert.equal(directResult.exitReason, 'client_cancelled');
  assert.ok(directElapsed < 500, `waitForActivity cancelled in ${directElapsed}ms`);
  assert.equal(store.getCounts().waiters, 0);
  assert.equal(store.getSession('session-wait-1').running, true);

  // Pre-aborted signal returns immediately without registering a waiter.
  const preAborted = new AbortController();
  preAborted.abort();
  const immediate = await store.wait({
    sessionId: 'session-wait-1',
    timeoutMs: 5_000,
    signal: preAborted.signal,
  });
  assert.equal(immediate.cancelled, true);
  assert.equal(immediate.waitStatus, 'cancelled');
  assert.equal(store.getCounts().waiters, 0);

  const batchController = new AbortController();
  const batchStarted = Date.now();
  const batchPending = store.waitBatch({
    targets: ['session-wait-1', 'session-wait-2'],
    timeoutMs: 5_000,
    stallTimeoutMs: 5_000,
    maxConcurrency: 2,
    returnWhen: 'all',
    signal: batchController.signal,
  });
  await delay(30);
  batchController.abort();
  const batchResult = await batchPending;
  const batchElapsed = Date.now() - batchStarted;
  assert.equal(batchResult.ok, false);
  assert.equal(batchResult.cancelled, true);
  assert.equal(batchResult.waitStatus, 'cancelled');
  assert.equal(batchResult.exitReason, 'client_cancelled');
  assert.equal(batchResult.wakeReason, 'client_cancelled');
  assert.ok(batchElapsed < 500, `waitBatch cancelled in ${batchElapsed}ms`);
  assert.equal(store.getCounts().waiters, 0, 'abort must release every sibling waiter');
  assert.equal(store.getSession('session-wait-1').running, true);
  assert.equal(store.getSession('session-wait-2').running, true);
});
