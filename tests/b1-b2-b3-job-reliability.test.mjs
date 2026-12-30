/**
 * B-1 / B-2 / B-3 job reliability acceptance tests.
 *
 * Covers:
 *  B1: shared JobRuntime injection, holder-liveness aware orphan reconciliation,
 *      interleaved completions without losing terminal events.
 *  B2: intent fingerprint (model / taskId / policy), provider + ownership gates
 *      in dsh-tools status/cancel, trusted native callerSessionId persistence.
 *  B3: five-state separation, unreadable result blocks auto-resume, callback
 *      events start with deliveredAt=null, accepted===true is the only delivery
 *      receipt, terminal backfill never reruns a job, segmented event storage.
 *  D-1: missing host probe / ComposerActivitySnapshot / trusted causal context
 *      fails closed as inbox-only; only a valid probe plus trusted causal
 *      context may wake, and non-accepted submissions are never auto-resent.
 *
 * No child process is spawned: cancellation/exec paths are not exercised here.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createJobRuntime,
  resetSharedRuntimes,
} from '../dsh-plugin/lib/core/job-runtime.mjs';
import { ExecEngine } from '../dsh-plugin/lib/core/exec-engine.mjs';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import { createHostAdapter } from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';

/** @type {string[]} */
const sandboxes = [];

after(() => {
  for (const sandbox of sandboxes) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  sandboxes.length = 0;
  resetSharedRuntimes();
});

function tempRoot(label) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `b123-${label}-`));
  sandboxes.push(sandbox);
  return {
    sandbox,
    jobsRoot: path.join(sandbox, 'jobs'),
    workspaceRoot: path.join(sandbox, 'workspace'),
  };
}

function readMeta(jobsRoot, jobId) {
  return JSON.parse(fs.readFileSync(path.join(jobsRoot, jobId, 'meta.json'), 'utf8'));
}

function makeGate() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function makeDriver(onTurn) {
  return {
    calls: [],
    async runTurn(payload) {
      this.calls.push(payload);
      return onTurn(payload);
    },
  };
}

async function mountTools({ runtime, workspaceRoot, codexDriver, agyDriver }) {
  /** @type {Map<string, object>} */
  const definitions = new Map();
  const store = { listWorkspaces: () => [workspaceRoot] };
  const ctx = {
    tools: {
      register(definition) {
        definitions.set(definition.name, definition);
      },
    },
  };
  const mount = await registerUnifiedDshTools(ctx, {
    jobRuntime: runtime,
    serverHandle: { jobRuntime: runtime, store },
    store,
    codexDriver: codexDriver || makeDriver(async () => 'codex'),
    agyDriver: agyDriver || makeDriver(async () => 'agy'),
    probes: {
      agy: { available: true, provider: 'agy', binPath: '/fake/agy', version: 'test' },
      codex: { available: true, provider: 'codex', binPath: '/fake/codex', version: 'test' },
    },
  });
  assert.equal(mount.ok, true);
  return definitions;
}

function trustedCausalContextFor(sessionId) {
  return {
    causalChainId: `chain-${sessionId}`,
    causalHopCount: 0,
    parentJobId: null,
    originSessionId: sessionId,
    originTurnId: null,
  };
}

/** Host probe that passes D-1 gates for a session; `composer: false` drops the snapshot. */
function wakeEvidence(sessionId, { composer = true } = {}) {
  const now = Date.now();
  const evidence = {
    activeSessionId: sessionId,
    runState: 'idle',
    turnEndedAt: now - 4_000,
    pendingApprovals: 0,
    pendingQuestions: 0,
    expectedActivityRevision: 7,
  };
  if (composer) {
    evidence.composerActivity = {
      composerDirty: false,
      isComposing: false,
      lastKeystrokeAt: now - 6_000,
      sampledAt: now - 100,
      windowFocused: true,
      userPresent: true,
      activityRevision: 7,
    };
  }
  return evidence;
}

/* ------------------------------------------------------------------ *
 * B1 — shared runtime + holder liveness
 * ------------------------------------------------------------------ */

test('B1: 双实例交叉启动不误判存活持有者的任务为孤儿，持有者退出后才接管收口', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b1-cross-boot');
  const holderPid = 424242;
  let holderAlive = true;
  const isPidAlive = (pid) => pid === holderPid && holderAlive;

  const holder = createJobRuntime({
    jobsRoot,
    bootId: 'boot-holder',
    pid: holderPid,
    isPidAlive,
  });
  const gate = makeGate();
  const running = holder.submitJob({
    provider: 'agy',
    action: 'agy_run',
    workspaceRoot,
    requestId: 'b1-holder-job',
    prompt: 'hold the lease',
    budgets: { submitTimeoutSec: 600, stallTimeoutSec: 600, executionTimeoutSec: 600 },
    run: () => gate.promise,
  });
  assert.equal(running.ok, true, JSON.stringify(running));

  const meta = readMeta(jobsRoot, running.jobId);
  assert.equal(meta.bootId, 'boot-holder');
  assert.equal(meta.pid, holderPid);
  assert.equal(Number.isFinite(meta.heartbeatAt), true);
  assert.equal(meta.status, 'running');

  // A second boot starts while the holder is still alive: it must not orphan it.
  const newcomer = createJobRuntime({
    jobsRoot,
    bootId: 'boot-newcomer',
    pid: 555555,
    isPidAlive: (pid) => pid === holderPid && holderAlive,
  });
  const firstPass = newcomer.reconcileOrphanedJobs({ bootId: 'boot-newcomer' });
  assert.equal(firstPass.orphanedIds.includes(running.jobId), false);
  assert.equal(
    firstPass.skipped.some((entry) => entry.jobId === running.jobId && entry.reason === 'holder_alive'),
    true,
  );
  assert.equal(firstPass.holdersAlive.some((entry) => entry.jobId === running.jobId), true);
  assert.notEqual(readMeta(jobsRoot, running.jobId).status, 'orphaned');
  assert.equal(fs.existsSync(path.join(jobsRoot, running.jobId, 'result.md')), false);

  // The holder really exits: a later boot may now take over and finalize it.
  holderAlive = false;
  const successor = createJobRuntime({
    jobsRoot,
    bootId: 'boot-successor',
    pid: 666666,
    isPidAlive: (pid) => pid === holderPid && holderAlive,
  });
  const secondPass = successor.reconcileOrphanedJobs({ bootId: 'boot-successor' });
  assert.deepEqual(secondPass.orphanedIds, [running.jobId]);

  const orphaned = readMeta(jobsRoot, running.jobId);
  assert.equal(orphaned.status, 'orphaned');
  assert.equal(orphaned.executionStatus, 'orphaned');
  assert.equal(orphaned.resultAvailability, 'available');
  assert.equal(orphaned.error.code, 'ORPHANED_AFTER_RESTART');
  assert.equal(fs.statSync(path.join(jobsRoot, running.jobId, 'result.md')).isFile(), true);
  const orphanEvent = successor.getPendingEvents().find((event) => event.jobId === running.jobId);
  assert.ok(orphanEvent);
  assert.equal(orphanEvent.type, 'job_callback');
  assert.equal(orphanEvent.deliveredAt, null);
});

test('B1: 共享 JobRuntime 交错完成不丢事件，ExecEngine 注入实例直接复用', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b1-shared-runtime');
  const shared = createJobRuntime({ jobsRoot, bootId: 'boot-shared' });
  const engineA = new ExecEngine({ allowedWorkspaces: [workspaceRoot], jobsRoot, jobRuntime: shared });
  const engineB = new ExecEngine({ allowedWorkspaces: [workspaceRoot], jobsRoot, jobRuntime: shared });
  assert.equal(engineA._runtime(), shared);
  assert.equal(engineB._runtime(), shared);
  assert.equal(engineA._runtime(), engineB._runtime());

  const gateA = makeGate();
  const gateB = makeGate();
  const jobA = shared.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'A completes last',
    budgets: { executionTimeoutSec: 60 },
    run: () => gateA.promise,
  });
  const jobB = shared.submitJob({
    provider: 'agy',
    action: 'agy_run',
    workspaceRoot,
    prompt: 'B completes first',
    budgets: { executionTimeoutSec: 60 },
    run: () => gateB.promise,
  });
  assert.equal(jobA.ok, true, JSON.stringify(jobA));
  assert.equal(jobB.ok, true, JSON.stringify(jobB));

  gateB.resolve('B result');
  const waitedB = await shared.waitJob(jobB.jobId, { timeoutMs: 2000 });
  assert.equal(waitedB.taskStatus, 'completed');
  gateA.resolve('A result');
  const waitedA = await shared.waitJob(jobA.jobId, { timeoutMs: 2000 });
  assert.equal(waitedA.taskStatus, 'completed');

  const events = shared.getPendingEvents({ includeAcknowledged: true });
  const mine = events.filter((event) => event.jobId === jobA.jobId || event.jobId === jobB.jobId);
  assert.equal(mine.length, 2, 'both interleaved completions must keep their event');

  // A fresh reader sees both events on disk: one shared writer never clobbered the other.
  const reader = createJobRuntime({ jobsRoot, bootId: 'boot-reader' });
  const persisted = reader
    .getPendingEvents({ includeAcknowledged: true })
    .filter((event) => event.jobId === jobA.jobId || event.jobId === jobB.jobId);
  assert.equal(persisted.length, 2);
  assert.deepEqual(
    persisted.map((event) => event.eventSeq).sort((a, b) => a - b),
    [1, 2],
  );
});

/* ------------------------------------------------------------------ *
 * B2 — intent fingerprint + target ownership + trusted caller identity
 * ------------------------------------------------------------------ */

test('B2: 同 requestId 改 model/taskId/策略返回 IDEMPOTENCY_CONFLICT，且复用旧 jobId 被禁止', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b2-idempotency');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-idempotency' });
  let runs = 0;
  const submit = (overrides = {}) =>
    runtime.submitJob({
      provider: 'codex',
      action: 'codex_run',
      workspaceRoot,
      requestId: 'intent-1',
      prompt: 'same prompt',
      model: 'model-a',
      taskId: 'task-a',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      budgets: { executionTimeoutSec: 60 },
      run: async () => {
        runs += 1;
        return 'done';
      },
      ...overrides,
    });

  const first = submit();
  assert.equal(first.ok, true, JSON.stringify(first));
  await runtime.waitJob(first.jobId, { timeoutMs: 2000 });

  const replay = submit();
  assert.equal(replay.ok, true);
  assert.equal(replay.reused, true);
  assert.equal(replay.jobId, first.jobId);

  for (const conflict of [
    submit({ model: 'model-b' }),
    submit({ taskId: 'task-b' }),
    submit({ sandboxMode: 'workspace-write' }),
    submit({ approvalPolicy: 'ask' }),
  ]) {
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(conflict.httpStatus, 409);
    assert.equal(conflict.existingJobId, first.jobId);
    assert.equal(conflict.requestId, 'intent-1');
  }
  assert.equal(runs, 1, 'a conflicting idempotent request must never run a second job');
  assert.equal(readMeta(jobsRoot, first.jobId).model, 'model-a');
  assert.equal(readMeta(jobsRoot, first.jobId).taskId, 'task-a');

  // A different requestId may legitimately change the execution intent.
  const separate = submit({ requestId: 'intent-2', model: 'model-b', taskId: 'task-b' });
  assert.equal(separate.ok, true, JSON.stringify(separate));
  assert.notEqual(separate.jobId, first.jobId);
  await runtime.waitJob(separate.jobId, { timeoutMs: 2000 });
  assert.equal(runs, 2);
});

test('B2: agy_status/agy_cancel 拒绝 Codex 任务，归属不符拒绝且原任务不受影响', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b2-ownership');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-ownership' });
  const gate = makeGate();
  const codexJob = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'owned codex job',
    callerSessionId: 'owner-session',
    autoWakeAllowed: true,
    metadata: { callerSessionId: 'owner-session' },
    budgets: { executionTimeoutSec: 60 },
    run: () => gate.promise,
  });
  assert.equal(codexJob.ok, true, JSON.stringify(codexJob));

  const tools = await mountTools({
    runtime,
    workspaceRoot,
    codexDriver: makeDriver(async () => 'codex'),
  });
  const owner = { agent: { id: 'owner-session' } };
  const intruder = { agent: { id: 'other-session' } };

  const agyStatus = await tools.get('agy_status').handler({ jobId: codexJob.jobId }, owner);
  assert.equal(agyStatus.ok, false);
  assert.equal(agyStatus.code, 'PROVIDER_MISMATCH');
  assert.equal(agyStatus.actualProvider, 'codex');
  assert.equal(agyStatus.job, undefined);
  assert.equal(runtime.getJob(codexJob.jobId).status, 'running');

  const agyCancel = await tools.get('agy_cancel').handler({ jobId: codexJob.jobId, reason: 'nope' }, owner);
  assert.equal(agyCancel.ok, false);
  assert.equal(agyCancel.code, 'PROVIDER_MISMATCH');
  assert.equal(runtime.getJob(codexJob.jobId).status, 'running');

  const wrongOwnerStatus = await tools.get('codex_status').handler({ jobId: codexJob.jobId }, intruder);
  assert.equal(wrongOwnerStatus.ok, false);
  assert.equal(wrongOwnerStatus.code, 'JOB_OWNERSHIP_MISMATCH');

  const noCallerStatus = await tools.get('codex_status').handler({ jobId: codexJob.jobId });
  assert.equal(noCallerStatus.ok, false);
  assert.equal(noCallerStatus.code, 'JOB_OWNERSHIP_MISMATCH');

  const wrongOwnerCancel = await tools.get('codex_cancel').handler({ jobId: codexJob.jobId }, intruder);
  assert.equal(wrongOwnerCancel.ok, false);
  assert.equal(wrongOwnerCancel.code, 'JOB_OWNERSHIP_MISMATCH');
  assert.equal(runtime.getJob(codexJob.jobId).status, 'running');

  const ownerStatus = await tools.get('codex_status').handler({ jobId: codexJob.jobId }, owner);
  assert.equal(ownerStatus.ok, true);
  assert.equal(ownerStatus.taskStatus, 'running');

  const ownerCancel = await tools.get('codex_cancel').handler(
    { jobId: codexJob.jobId, reason: 'owner stops it' },
    owner,
  );
  assert.equal(ownerCancel.ok, true);
  assert.equal(ownerCancel.taskStatus, 'cancelled');
  assert.equal(runtime.getJob(codexJob.jobId).status, 'cancelled');
});

test('B2: DSH 原生 legacy async 提交写入可信 callerSessionId；D-1 下 autoWakeAllowed=false 仅入箱', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b2-native-caller');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-native-caller' });
  const gate = makeGate();
  const agyDriver = makeDriver(() => gate.promise);
  const tools = await mountTools({ runtime, workspaceRoot, agyDriver });
  const runTool = tools.get('agy_run');

  const withContext = await runTool.execute(
    { async: true, prompt: 'native async with context', cwd: workspaceRoot, requestId: 'native-1' },
    { agent: { id: 'dsh-session-77' } },
  );
  assert.equal(withContext.data.ok, true, JSON.stringify(withContext.data));
  const withJob = runtime.getJob(withContext.data.jobId).job;
  assert.equal(withJob.callerSessionId, 'dsh-session-77');
  assert.equal(withJob.metadata.callerSessionId, 'dsh-session-77');
  // legacy async=true is async_poll, not async_event: trusted identity and the
  // derived causal chain are kept, but D-1 active wake stays disabled (inbox only).
  assert.equal(withJob.autoWakeAllowed, false);
  assert.equal(withJob.metadata.autoWakeAllowed, false);
  assert.equal(withJob.causalChainId, 'chain:dsh-session-77');

  // cwd/args are untrusted: without exec.agent.id nothing may be guessed.
  const withoutContext = await runTool.execute(
    { async: true, prompt: 'native async without context', cwd: workspaceRoot, requestId: 'native-2' },
    null,
  );
  assert.equal(withoutContext.data.ok, true, JSON.stringify(withoutContext.data));
  const noJob = runtime.getJob(withoutContext.data.jobId).job;
  assert.equal(noJob.callerSessionId, null);
  assert.equal(noJob.metadata.callerSessionId, undefined);
  assert.equal(noJob.autoWakeAllowed, false);
  assert.equal(noJob.metadata.autoWakeAllowed, false);

  gate.resolve('released');
  await runtime.waitJob(withContext.data.jobId, { timeoutMs: 2000 });
  await runtime.waitJob(withoutContext.data.jobId, { timeoutMs: 2000 });
});

/* ------------------------------------------------------------------ *
 * B3 — result barrier, five-state separation, callback delivery
 * ------------------------------------------------------------------ */

test('B3: result.md 不可写标记 unreadable/recoveryRequired/autoResumeBlocked 且禁止自动续跑', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b3-unreadable');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-unreadable' });
  const gate = makeGate();
  let runs = 0;
  const job = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'produce a result',
    callerSessionId: 'wake-session',
    autoWakeAllowed: true,
    budgets: { executionTimeoutSec: 60 },
    run: async () => {
      runs += 1;
      return gate.promise;
    },
  });
  assert.equal(job.ok, true, JSON.stringify(job));
  // Blocking rename over an existing directory makes result.md unwritable.
  fs.mkdirSync(path.join(jobsRoot, job.jobId, 'result.md'), { recursive: true });

  gate.resolve({ ok: true, text: 'unwritable result' });
  const waited = await runtime.waitJob(job.jobId, { timeoutMs: 2000 });
  assert.equal(waited.taskStatus, 'completed');

  const finalJob = runtime.getJob(job.jobId).job;
  assert.equal(finalJob.executionStatus, 'completed');
  assert.equal(finalJob.resultAvailability, 'unreadable');
  assert.equal(finalJob.recoveryRequired, true);
  assert.equal(finalJob.autoResumeBlocked, true);

  const event = runtime.getPendingEvents().find((candidate) => candidate.jobId === job.jobId);
  assert.ok(event, 'a callback event should still exist for controlled inspection');
  assert.equal(event.resultAvailability, 'unreadable');
  assert.equal(event.recoveryRequired, true);
  assert.equal(event.autoResumeBlocked, true);
  assert.equal(event.deliveredAt, null);

  let promptCalls = 0;
  const ctx = {
    sessionController: {
      async prompt() {
        promptCalls += 1;
        return { accepted: true };
      },
    },
  };
  const adapter = createHostAdapter(ctx, null, { jobRuntime: runtime });
  const delivery = await adapter.deliverJobCallbacks();
  assert.equal(promptCalls, 0, 'unreadable results must not trigger an automatic continuation');
  assert.equal(delivery.deliveredCount, 0);
  assert.equal(
    delivery.skipped.some((entry) => entry.reason === 'AUTO_RESUME_BLOCKED' && entry.jobId === job.jobId),
    true,
  );
  assert.equal(runtime.getPendingEvents().some((candidate) => candidate.jobId === job.jobId), true);
  assert.equal(runs, 1);
});

test('B3: 终态创建事件不预填 deliveredAt，hostAccepted/userRead 初始为 false', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b3-event-initial');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-event-initial' });
  const job = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'event initial state',
    callerSessionId: 'wake-session',
    autoWakeAllowed: true,
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'ready',
  });
  await runtime.waitJob(job.jobId, { timeoutMs: 2000 });

  const [event] = runtime.getPendingEvents();
  assert.equal(event.type, 'job_callback');
  assert.equal(event.deliveryId, `job_callback:${job.jobId}`);
  assert.equal(event.jobId, job.jobId);
  assert.equal(event.deliveredAt, null);
  assert.equal(event.deliveredAtMs, null);
  assert.equal(event.hostAccepted, false);
  assert.equal(event.userRead, false);
  assert.equal(event.acknowledgedAt, null);
  assert.equal(event.eventPersisted, true);

  const meta = readMeta(jobsRoot, job.jobId);
  assert.equal(meta.deliveredAt, null);
  assert.equal(meta.deliveredAtMs, null);
  assert.equal(meta.hostAccepted, false);
  assert.equal(meta.userRead, false);
  assert.equal(meta.eventPersisted, true);
  assert.equal(meta.executionStatus, 'completed');
  assert.equal(meta.resultAvailability, 'available');
});

test('B3/D-1: 缺探针/缺 ComposerActivitySnapshot/缺可信因果上下文均 fail-closed 仅入箱，齐备时唤醒通过', async () => {
  async function attempt(label, { trustedCausal = true, wakeHostProbe, sessionId }) {
    const { jobsRoot, workspaceRoot } = tempRoot(`b3-d1-${label}`);
    const runtime = createJobRuntime({ jobsRoot, bootId: `boot-d1-${label}` });
    let runs = 0;
    const job = runtime.submitJob({
      provider: 'codex',
      action: 'codex_run',
      workspaceRoot,
      requestId: `d1-${label}`,
      prompt: 'gated callback',
      callerSessionId: sessionId,
      autoWakeAllowed: true,
      ...(trustedCausal ? { trustedCausalContext: trustedCausalContextFor(sessionId) } : {}),
      budgets: { executionTimeoutSec: 60 },
      run: async () => {
        runs += 1;
        return 'done';
      },
    });
    assert.equal(job.ok, true, JSON.stringify(job));
    await runtime.waitJob(job.jobId, { timeoutMs: 2000 });
    let promptCalls = 0;
    const adapter = createHostAdapter(
      {
        sessionController: {
          async prompt() {
            promptCalls += 1;
            return { accepted: true };
          },
        },
      },
      null,
      { jobRuntime: runtime, ...(wakeHostProbe ? { wakeHostProbe } : {}) },
    );
    const delivery = await adapter.deliverJobCallbacks();
    return { label, runtime, job, delivery, promptCalls, runs };
  }

  const cases = [
    [
      'no-causal',
      'session-no-causal',
      { trustedCausal: false, wakeHostProbe: () => wakeEvidence('session-no-causal') },
      'CAUSAL_INFO_MISSING',
    ],
    [
      'no-composer',
      'session-no-composer',
      { wakeHostProbe: () => wakeEvidence('session-no-composer', { composer: false }) },
      'COMPOSER_PROBE_MISSING',
    ],
    ['no-probe', 'session-no-probe', {}, 'HOST_PROBE_MISSING'],
  ];
  for (const [label, sessionId, options, code] of cases) {
    const result = await attempt(label, { ...options, sessionId });
    assert.equal(result.delivery.deliveredCount, 0, label);
    assert.equal(result.promptCalls, 0, `${label}: must not prompt`);
    assert.equal(result.delivery.inboxOnly, true, label);
    assert.equal(
      result.delivery.skipped.some((entry) => entry.reason === code),
      true,
      `${label}: expected ${code}, got ${JSON.stringify(result.delivery.skipped)}`,
    );
    const pending = result.runtime.getPendingEvents();
    assert.equal(pending.length, 1, `${label}: event must stay in the inbox`);
    assert.equal(pending[0].jobId, result.job.jobId);
    assert.equal(pending[0].deliveredAt, null);
    assert.equal(result.runs, 1, `${label}: the job itself already ran once`);
  }

  const positive = await attempt('valid', {
    sessionId: 'session-valid',
    wakeHostProbe: () => wakeEvidence('session-valid'),
  });
  assert.equal(positive.delivery.deliveredCount, 1);
  assert.equal(positive.promptCalls, 1);
  assert.equal(positive.delivery.inboxOnly, false);
  assert.equal(positive.runtime.getPendingEvents().length, 0);
  assert.equal(positive.runs, 1);
});

test('B3: 仅 prompt accepted===true 才确认投递；非 accepted 记为 uncertain 且不再自动重发', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b3-accepted');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-accepted' });
  let runs = 0;
  const submit = (callerSessionId, requestId) =>
    runtime.submitJob({
      provider: 'codex',
      action: 'codex_run',
      workspaceRoot,
      requestId,
      prompt: 'deliver my callback',
      callerSessionId,
      autoWakeAllowed: true,
      trustedCausalContext: trustedCausalContextFor(callerSessionId),
      budgets: { executionTimeoutSec: 60 },
      run: async () => {
        runs += 1;
        return 'done';
      },
    });
  const refusedJob = submit('wake-refused', 'b3-refused');
  const acceptedJob = submit('wake-session', 'b3-accepted');
  assert.equal(refusedJob.ok, true, JSON.stringify(refusedJob));
  assert.equal(acceptedJob.ok, true, JSON.stringify(acceptedJob));
  await Promise.all([
    runtime.waitJob(refusedJob.jobId, { timeoutMs: 2000 }),
    runtime.waitJob(acceptedJob.jobId, { timeoutMs: 2000 }),
  ]);

  const calls = [];
  const ctx = {
    sessionController: {
      async prompt(request, signal) {
        calls.push({ request, hasSignal: signal instanceof AbortSignal });
        return request.sessionId === 'wake-session' ? { accepted: true } : { accepted: false };
      },
    },
  };
  const adapter = createHostAdapter(ctx, null, {
    jobRuntime: runtime,
    wakeHostProbe: ({ callerSessionId }) => wakeEvidence(callerSessionId),
  });

  const first = await adapter.deliverJobCallbacks();
  assert.equal(first.deliveredCount, 1);
  assert.equal(first.delivered[0].jobId, acceptedJob.jobId);
  assert.equal(first.failedCount, 1);
  assert.equal(first.failed[0].deliveryId, `job_callback:${refusedJob.jobId}`);
  assert.equal(first.failed[0].accepted, false);
  assert.equal(calls.length, 2, 'each session must receive at most one wake attempt');

  let pending = runtime.getPendingEvents();
  assert.equal(pending.length, 1, 'only the non-accepted event stays in the inbox');
  assert.equal(pending[0].jobId, refusedJob.jobId);
  assert.equal(pending[0].deliveredAt, null);
  assert.equal(pending[0].hostAccepted, false);
  assert.equal(runtime.callbackDelivery.get(first.failed[0].deliveryId).deliveryState, 'uncertain');
  assert.equal(readMeta(jobsRoot, refusedJob.jobId).hostAccepted, false);
  assert.equal(readMeta(jobsRoot, refusedJob.jobId).deliveredAt, null);

  const acceptedMeta = readMeta(jobsRoot, acceptedJob.jobId);
  assert.equal(acceptedMeta.hostAccepted, true);
  assert.equal(Number.isFinite(Date.parse(acceptedMeta.deliveredAt)), true);
  assert.equal(acceptedMeta.userRead, false);

  const deliveredEvent = runtime
    .getPendingEvents({ includeAcknowledged: true })
    .find((candidate) => candidate.jobId === acceptedJob.jobId);
  assert.equal(deliveredEvent.hostAccepted, true);
  assert.equal(Number.isFinite(Date.parse(deliveredEvent.deliveredAt)), true);

  // D-1: an unconfirmed submission is marked uncertain and must never be resent.
  const second = await adapter.deliverJobCallbacks();
  assert.equal(second.deliveredCount, 0);
  assert.equal(calls.length, 2, 'uncertain deliveries must never trigger a second prompt');
  assert.equal(
    second.skipped.some((entry) => entry.reason === 'DELIVERY_UNCERTAIN'),
    true,
    JSON.stringify(second.skipped),
  );
  pending = runtime.getPendingEvents();
  assert.equal(pending.length, 1);
  assert.equal(runs, 2, 'callback delivery must never re-run any job');
  assert.equal(calls[0].hasSignal, true);

  const deliveredPrompt = calls.find((entry) => entry.request.sessionId === 'wake-session');
  assert.ok(deliveredPrompt);
  assert.equal(deliveredPrompt.request.mode, 'queue');
  assert.equal(Array.isArray(deliveredPrompt.request.content), true);
  assert.match(deliveredPrompt.request.content[0].text, /completion callback/i);
});

test('B3: 终态缺失事件按任务补建，投递 id 固定且绝不重跑任务', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b3-backfill');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-backfill' });
  let runs = 0;
  const job = runtime.submitJob({
    provider: 'agy',
    action: 'agy_run',
    workspaceRoot,
    prompt: 'one shot task',
    callerSessionId: 'wake-session',
    autoWakeAllowed: true,
    budgets: { executionTimeoutSec: 60 },
    run: async () => {
      runs += 1;
      return 'persisted result';
    },
  });
  await runtime.waitJob(job.jobId, { timeoutMs: 2000 });
  assert.equal(runs, 1);

  // Simulate a crash between terminal meta persistence and event persistence.
  for (const entry of fs.readdirSync(jobsRoot)) {
    if (/^_events(?:_\d+)?\.json$/.test(entry)) fs.rmSync(path.join(jobsRoot, entry), { force: true });
  }
  const metaPath = path.join(jobsRoot, job.jobId, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  meta.eventPersisted = false;
  meta.eventId = null;
  meta.eventSeq = null;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

  const reader = createJobRuntime({ jobsRoot, bootId: 'boot-backfill-reader' });
  assert.equal(reader.getPendingEvents({ includeAcknowledged: true }).length, 0);

  const backfilled = reader.reconcileTerminalEvents();
  assert.equal(backfilled.ok, true);
  assert.deepEqual(backfilled.backfilledIds, [job.jobId]);
  const events = reader.getPendingEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].jobId, job.jobId);
  assert.equal(events[0].status, 'completed');
  assert.equal(events[0].deliveryId, `job_callback:${job.jobId}`);
  assert.equal(events[0].deliveredAt, null);
  assert.equal(runs, 1, 'event backfill must never invoke the original run');

  const afterMeta = readMeta(jobsRoot, job.jobId);
  assert.equal(afterMeta.eventPersisted, true);
  assert.equal(afterMeta.eventId, events[0].eventId);

  // Re-running reconciliation is idempotent: no duplicate callback event.
  const again = reader.ensureTerminalEvent(job.jobId);
  assert.equal(again.backfilled, false);
  assert.equal(again.event.eventId, events[0].eventId);
  assert.equal(reader.getPendingEvents().filter((event) => event.jobId === job.jobId).length, 1);
  assert.equal(runs, 1);
});

test('B3: 超过 1000 条未确认事件时分段落盘，主表有界且全部事件仍可读', async () => {
  const { jobsRoot, workspaceRoot } = tempRoot('b3-event-segments');
  fs.mkdirSync(jobsRoot, { recursive: true });
  const seeded = Array.from({ length: 1000 }, (_, index) => ({
    type: 'job_callback',
    eventId: `evt_seed_${String(index + 1).padStart(4, '0')}`,
    eventSeq: index + 1,
    deliveryId: `job_callback:seed-${index + 1}`,
    jobId: `seed-${index + 1}`,
    provider: 'codex',
    action: 'codex_run',
    status: 'completed',
    executionStatus: 'completed',
    resultAvailability: 'available',
    recoveryRequired: false,
    autoResumeBlocked: false,
    callerSessionId: null,
    autoWakeAllowed: false,
    title: `[Codex 完成] seed-${index + 1}`,
    resultPath: null,
    bootId: 'boot-seed',
    eventPersisted: true,
    hostAccepted: false,
    userRead: false,
    deliveredAt: null,
    deliveredAtMs: null,
    acknowledgedAt: null,
    acknowledgedAtMs: null,
  }));
  fs.writeFileSync(
    path.join(jobsRoot, '_events.json'),
    `${JSON.stringify({ version: 1, lastEventSeq: 1000, events: seeded }, null, 2)}\n`,
  );

  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-many' });
  const jobA = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'event 1001',
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'one',
  });
  await runtime.waitJob(jobA.jobId, { timeoutMs: 2000 });
  const jobB = runtime.submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'event 1002',
    budgets: { executionTimeoutSec: 60 },
    run: async () => 'two',
  });
  await runtime.waitJob(jobB.jobId, { timeoutMs: 2000 });

  const main = JSON.parse(fs.readFileSync(path.join(jobsRoot, '_events.json'), 'utf8'));
  assert.equal(main.events.length, 1000, 'the main event table stays bounded at one segment');
  const segment = JSON.parse(fs.readFileSync(path.join(jobsRoot, '_events_1.json'), 'utf8'));
  assert.equal(segment.events.length, 2);
  assert.deepEqual(
    segment.events.map((event) => event.eventSeq),
    [1001, 1002],
  );

  const pending = runtime.getPendingEvents();
  assert.equal(pending.length, 1002);
  assert.equal(pending.some((event) => event.jobId === jobA.jobId), true);
  assert.equal(pending.some((event) => event.jobId === jobB.jobId), true);

  const reader = createJobRuntime({ jobsRoot, bootId: 'boot-many-reader' });
  assert.equal(reader.getPendingEvents().length, 1002);
});
