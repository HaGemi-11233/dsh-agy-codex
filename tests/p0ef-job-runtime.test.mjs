/**
 * P0-E / P0-F：Provider-agnostic 异步 Job 生命周期内核（`dsh-plugin/lib/core/job-runtime.mjs`）。
 *
 * 门禁覆盖（V2 议题五 / #16–#20）：
 *   1. 正常提交 → queued → starting → running → finalizing → completed，
 *      task.md / result.md / meta.json 原子落盘且无 `.tmp` 残留；
 *   2. 请求幂等：同 requestId + 同输入复用，同 requestId + 不同输入 IDEMPOTENCY_CONFLICT（含跨 boot）；
 *   3. 三层并发锁：SESSION_BUSY / THREAD_BUSY，终态后自动释放；
 *   4. waitJob 超时返回 waitStatus='timeout'，不取消任务，任务继续跑到 completed；
 *   5. cancelJob：signal.aborted + 注入 killPid + 幂等 + 锁释放；
 *   6. reconcileOrphanedJobs：旧 bootId 非终态 → orphaned，终态不受影响；
 *   7. 终态事件 eventId / eventSeq / acknowledgedAt 幂等消费，且源码不引用 lib/drivers。
 *
 * 纪律：本测试**不 spawn 任何真实子进程**——取消路径全程使用注入的 `killPid` 桩函数；
 * 每个用例在 `fs.mkdtempSync` 的独立临时目录里跑，`after` 统一清理。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_JOB_BUDGETS,
  JobRuntime,
  TERMINAL_JOB_STATUSES,
  ackEvent,
  cancelJob,
  computeRequestHash,
  createJobRuntime,
  formatJobNotification,
  getJob,
  getPendingEvents,
  getSharedRuntime,
  isTerminalStatus,
  listJobs,
  mergeBudgets,
  normalizeWorkspaceRoot,
  reconcileOrphanedJobs,
  resetSharedRuntimes,
  resolveJobsRoot,
  safeJobId,
  shutdownAll,
  submitJob,
  waitJob,
} from '../dsh-plugin/lib/core/job-runtime.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(ROOT, 'dsh-plugin');
const MODULE_PATH = path.join(ROOT, 'dsh-plugin', 'lib', 'core', 'job-runtime.mjs');
const MODULE_SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

/* ------------------------------------------------------------------ *
 * 沙箱与工具
 * ------------------------------------------------------------------ */

/** @type {string[]} */
const sandboxes = [];

/** 建一个独立沙箱，返回其中的 jobsRoot（目录本身不预创建，交给运行时）。 */
function tempJobsRoot(label) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `p0ef-${label}-`));
  sandboxes.push(sandbox);
  return { sandbox, jobsRoot: path.join(sandbox, 'jobs'), workspaceRoot: path.join(sandbox, 'workspace') };
}

after(() => {
  for (const sandbox of sandboxes) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  sandboxes.length = 0;
  resetSharedRuntimes();
});

function readMeta(jobsRoot, jobId) {
  return JSON.parse(fs.readFileSync(path.join(jobsRoot, jobId, 'meta.json'), 'utf8'));
}

function jobDirEntries(jobsRoot, jobId) {
  return fs.readdirSync(path.join(jobsRoot, jobId)).sort();
}

function tempResidue(directory) {
  return fs.readdirSync(directory).filter((name) => name.endsWith('.tmp'));
}

function makeGate() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** 生成一个「永不自然结束」的 run：只由 gate 决定何时收口。 */
function gatedRun(gate) {
  return () => gate.promise;
}

/* ------------------------------------------------------------------ *
 * 1. 目录解析与预算常量
 * ------------------------------------------------------------------ */

test('resolveJobsRoot 优先级：overrideDir > DSH_BRIDGE_JOBS_DIR > ~/.dsh/bridge-jobs', () => {
  const explicit = path.join(os.tmpdir(), 'p0ef-explicit-root');
  assert.equal(resolveJobsRoot(explicit), path.resolve(explicit));

  const previous = process.env.DSH_BRIDGE_JOBS_DIR;
  const envRoot = path.join(os.tmpdir(), 'p0ef-env-root');
  try {
    process.env.DSH_BRIDGE_JOBS_DIR = envRoot;
    assert.equal(resolveJobsRoot(), path.resolve(envRoot));
    assert.equal(resolveJobsRoot(''), path.resolve(envRoot)); // 空 override 不算 override
    assert.equal(resolveJobsRoot('   '), path.resolve(envRoot));
    assert.equal(resolveJobsRoot(explicit), path.resolve(explicit)); // override 仍然优先
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_JOBS_DIR;
    else process.env.DSH_BRIDGE_JOBS_DIR = previous;
  }

  assert.equal(resolveJobsRoot(), path.resolve(path.join(os.homedir(), '.dsh', 'bridge-jobs')));
});

test('DEFAULT_JOB_BUDGETS 冻结为四类预算，且预算合并只接受非负数值', () => {
  assert.deepEqual(DEFAULT_JOB_BUDGETS, {
    submitTimeoutSec: 10,
    waitTimeoutSec: 210,
    stallTimeoutSec: 120,
    executionTimeoutSec: 900,
  });
  assert.equal(Object.isFrozen(DEFAULT_JOB_BUDGETS), true);
  const merged = mergeBudgets({ executionTimeoutSec: 30, waitTimeoutSec: -1, stallTimeoutSec: 'x' });
  assert.equal(merged.executionTimeoutSec, 30);
  assert.equal(merged.waitTimeoutSec, DEFAULT_JOB_BUDGETS.waitTimeoutSec); // 非法值回落默认
  assert.equal(merged.stallTimeoutSec, DEFAULT_JOB_BUDGETS.stallTimeoutSec);
  assert.equal(mergeBudgets({ submitTimeoutSec: 0 }).submitTimeoutSec, 0); // 0 表示关闭该计时器
});

test('safeJobId 拒绝路径穿越与 Windows 保留名', () => {
  assert.equal(safeJobId('cxj_001'), 'cxj_001');
  assert.equal(safeJobId(' cxj_001 '), 'cxj_001');
  for (const unsafe of ['', '  ', '../escape', 'a/b', 'a\\b', '..', '.', '_events', '.hidden', 'con', 'LPT1', 'trailing.']) {
    assert.throws(() => safeJobId(unsafe), /jobId/, `应当拒绝：${JSON.stringify(unsafe)}`);
  }
  assert.throws(() => safeJobId('x'.repeat(200)), /jobId/);
});

/* ------------------------------------------------------------------ *
 * 2. 正常生命周期 + 终态屏障 + 原子落盘
 * ------------------------------------------------------------------ */

test('正常提交：queued→starting→running→finalizing→completed，三文件原子落盘无 .tmp 残留', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('happy');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-happy' });
  const prompt = '把 job 跑起来\n第二行：保留原始文本 ✓';
  /** @type {any} */
  let seenContext = null;

  const submitted = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-happy',
    requestId: 'req-happy',
    prompt,
    metadata: { label: 'happy', nested: { ok: true } },
    budgets: { executionTimeoutSec: 60 },
    run: async (ctx) => {
      seenContext = ctx;
      ctx.touchActivity('working');
      return { ok: true, text: 'all done' };
    },
  });

  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.reused, false);
  const jobId = submitted.jobId;
  assert.match(jobId, /^cxj_/);
  assert.equal(seenContext.jobId, jobId);
  assert.equal(typeof seenContext.registerPid, 'function');
  assert.equal(typeof seenContext.bindThreadId, 'function');
  assert.equal(typeof seenContext.setStatus, 'function');
  assert.equal(typeof seenContext.touchActivity, 'function');
  assert.equal(seenContext.signal instanceof AbortSignal, true);

  const waited = await runtime.waitJob(jobId, { timeoutMs: 2000 });
  assert.equal(waited.ok, true);
  assert.equal(waited.waitStatus, 'completed');
  assert.equal(waited.taskStatus, 'completed');
  assert.equal(waited.job.status, 'completed');
  assert.equal(waited.status, 'completed'); // 顶层直读也成立

  // 目录里恰好三个文件，且没有 .tmp 残留
  const jobDirectory = path.join(jobsRoot, jobId);
  assert.deepEqual(jobDirEntries(jobsRoot, jobId), ['meta.json', 'result.md', 'task.md']);
  assert.deepEqual(tempResidue(jobDirectory), []);
  assert.deepEqual(tempResidue(jobsRoot), []);

  // task.md 保留原始 prompt 逐字节内容；result.md 是终态屏障产物
  assert.equal(fs.readFileSync(path.join(jobDirectory, 'task.md'), 'utf8'), prompt);
  assert.equal(fs.readFileSync(path.join(jobDirectory, 'result.md'), 'utf8'), 'all done');

  const meta = readMeta(jobsRoot, jobId);
  assert.equal(meta.status, 'completed');
  assert.equal(meta.jobId, jobId);
  assert.equal(meta.provider, 'codex');
  assert.equal(meta.action, 'exec');
  assert.equal(meta.requestId, 'req-happy');
  assert.equal(meta.threadId, null);
  assert.equal(meta.sessionKey, 'sess-happy');
  assert.equal(meta.prompt, prompt);
  assert.equal(meta.promptSha256.length, 64);
  assert.deepEqual(meta.metadata, { label: 'happy', nested: { ok: true } });
  assert.equal(meta.resultPath, path.join(jobDirectory, 'result.md'));
  assert.equal(meta.resultBytes, Buffer.byteLength('all done', 'utf8'));
  assert.equal(Number.isInteger(meta.finishedAt), true);
  assert.equal(meta.durationMs >= 0, true);
  assert.equal(meta.error, null);
  assert.equal(typeof meta.notification, 'string');
  assert.deepEqual(
    meta.statusHistory.map((entry) => entry.status),
    ['queued', 'starting', 'running', 'finalizing', 'completed'],
  );

  // requestHash 可外部复算（含 F2 冻结策略与 budgets）
  assert.equal(
    meta.requestHash,
    computeRequestHash({
      provider: 'codex',
      action: 'exec',
      workspaceRoot,
      prompt,
      sessionKey: 'sess-happy',
      budgets: meta.budgets,
    }),
  );

  // 通知摘要格式：[Codex 完成] <jobId> | <n.ns> | <resultPath>
  const notification = formatJobNotification(meta);
  assert.match(notification, /^\[Codex 完成\] /);
  assert.equal(notification.includes(jobId), true);
  assert.equal(notification.includes(path.join(jobDirectory, 'result.md')), true);
  assert.equal(notification, meta.notification);

  // listJobs / getJob 的内存优先读法
  const listed = runtime.listJobs({ provider: 'codex' });
  assert.equal(Array.isArray(listed), true);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].jobId, jobId);
  assert.equal(listed[0].prompt, undefined); // 列表不带全量 prompt
  assert.equal(listed[0].promptPreview, prompt.slice(0, 200));
  assert.equal(runtime.listJobs({ status: 'terminal' }).length, 1);
  assert.equal(runtime.listJobs({ status: 'active' }).length, 0);
  assert.equal(runtime.listJobs({ status: 'running' }).length, 0);
  assert.equal(runtime.listJobs({ provider: 'agy' }).length, 0);
  assert.equal(runtime.getJob(jobId).status, 'completed');
  assert.equal(runtime.getJob('job_missing').code, 'JOB_NOT_FOUND');
  assert.equal(runtime.getJob('../escape').code, 'INVALID_JOB_ID');
});

/* ------------------------------------------------------------------ *
 * 3. 请求幂等
 * ------------------------------------------------------------------ */

test('请求幂等：同 requestId 同输入复用，异输入 IDEMPOTENCY_CONFLICT（终态与跨 boot 同样成立）', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('idempotent');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-a' });
  const base = {
    provider: 'agy',
    action: 'consult',
    workspaceRoot,
    sessionKey: 'sess-idem',
    requestId: 'req-A',
    prompt: '同一个问题',
    run: async () => 'answer',
  };

  const first = runtime.submitJob(base);
  assert.equal(first.ok, true);
  await runtime.waitJob(first.jobId, { timeoutMs: 2000 });

  const replay = runtime.submitJob({ ...base });
  assert.equal(replay.ok, true);
  assert.equal(replay.reused, true);
  assert.equal(replay.jobId, first.jobId);
  assert.equal(replay.status, 'completed');

  const conflict = runtime.submitJob({ ...base, prompt: '换一个问题' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(conflict.existingJobId, first.jobId);

  // trailing 空白差异不算不同输入（规范 requestHash）
  const trailing = runtime.submitJob({ ...base, prompt: '同一个问题\n\n  ' });
  assert.equal(trailing.reused, true);
  assert.equal(trailing.jobId, first.jobId);

  // 终态后 requestId 幂等记录仍然保留在 meta.json
  assert.equal(readMeta(jobsRoot, first.jobId).requestId, 'req-A');

  // 跨 boot：新运行时扫描磁盘索引后仍复用同一 Job
  const otherBoot = createJobRuntime({ jobsRoot, bootId: 'boot-b' });
  const crossBoot = otherBoot.submitJob({ ...base });
  assert.equal(crossBoot.ok, true);
  assert.equal(crossBoot.reused, true);
  assert.equal(crossBoot.jobId, first.jobId);
  assert.equal(crossBoot.status, 'completed');

  // 不同 requestId 但同 sessionKey 的并发请求 → 由下一组用例覆盖
  const differentRequest = otherBoot.submitJob({ ...base, requestId: 'req-B', prompt: '不一样的问题' });
  assert.equal(differentRequest.ok, true);
  assert.notEqual(differentRequest.jobId, first.jobId);
  await otherBoot.waitJob(differentRequest.jobId, { timeoutMs: 2000 });

  const scoped = { ...base, requestId: 'owner-only', metadata: { clientId: 'codex', callerSessionId: 'alpha' } };
  const owned = otherBoot.submitJob(scoped);
  assert.equal(owned.ok, true);
  await otherBoot.waitJob(owned.jobId, { timeoutMs: 2000 });
  for (const rt of [otherBoot, createJobRuntime({ jobsRoot, bootId: 'boot-c' })]) {
    assert.equal(rt.submitJob(scoped).jobId, owned.jobId);
    for (const metadata of [{}, { clientId: 'codex', callerSessionId: 'beta' }, { clientId: 'agy', callerSessionId: 'alpha' }]) {
      const rejected = rt.submitJob({ ...scoped, metadata });
      assert.equal(rejected.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal(rejected.httpStatus, 409);
      assert.equal(JSON.stringify(rejected).includes(owned.jobId), false);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 4. 三层并发锁
 * ------------------------------------------------------------------ */

test('并发锁：SESSION_BUSY / THREAD_BUSY，终态后自动释放且 requestId 记录保留', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('locks');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-locks' });
  const gate = makeGate();

  const running = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-lock',
    requestId: 'req-lock',
    threadId: 'thread-1',
    prompt: '长任务',
    budgets: { executionTimeoutSec: 60 },
    run: gatedRun(gate),
  });
  assert.equal(running.ok, true, JSON.stringify(running));
  assert.equal(runtime.getJob(running.jobId).status, 'running');

  // 不同请求 + 同逻辑会话 → SESSION_BUSY（绝不合并回答）
  const sessionBusy = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-lock',
    requestId: 'req-other',
    prompt: '另一个请求',
    run: async () => 'nope',
  });
  assert.equal(sessionBusy.ok, false);
  assert.equal(sessionBusy.code, 'SESSION_BUSY');
  assert.equal(sessionBusy.busyJobId, running.jobId);

  // 同物理线程（线程锁键只含 provider + threadId）→ THREAD_BUSY
  const threadBusy = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    threadId: 'thread-1',
    requestId: 'req-thread',
    prompt: '再一个请求',
    run: async () => 'nope',
  });
  assert.equal(threadBusy.ok, false);
  assert.equal(threadBusy.code, 'THREAD_BUSY');
  assert.equal(threadBusy.busyJobId, running.jobId);

  // 运行中绑定线程：ctx.bindThreadId 与 rt.bindThreadId 两条路径都要生效
  const secondGate = makeGate();
  /** @type {any} */
  let lateContext = null;
  const late = runtime.submitJob({
    provider: 'agy',
    action: 'consult',
    workspaceRoot,
    requestId: 'req-late',
    prompt: '运行中绑定线程',
    budgets: { executionTimeoutSec: 60 },
    run: async (ctx) => {
      lateContext = ctx;
      await secondGate.promise;
    },
  });
  const boundFromContext = lateContext.bindThreadId('thread-2');
  assert.equal(boundFromContext.ok, true);
  const rebound = runtime.bindThreadId(late.jobId, 'thread-3');
  assert.equal(rebound.ok, true);
  assert.equal(rebound.threadId, 'thread-3');
  assert.equal(runtime.getJob(late.jobId).threadId, 'thread-3');

  const threadBusyLate = runtime.submitJob({
    provider: 'agy',
    action: 'consult',
    workspaceRoot,
    threadId: 'thread-3',
    requestId: 'req-thread-late',
    prompt: '抢同一个线程',
    run: async () => 'nope',
  });
  assert.equal(threadBusyLate.code, 'THREAD_BUSY');
  assert.equal(threadBusyLate.busyJobId, late.jobId);

  // 不同 provider 的同名 threadId 不算冲突（线程锁键含 provider）
  const otherProvider = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    threadId: 'thread-3',
    requestId: 'req-thread-other-provider',
    prompt: '不同 provider',
    run: async () => 'ok',
  });
  assert.equal(otherProvider.ok, true, JSON.stringify(otherProvider));
  await runtime.waitJob(otherProvider.jobId, { timeoutMs: 2000 });

  // 收口两个长任务 → 锁自动释放
  gate.resolve('first done');
  secondGate.resolve('second done');
  assert.equal((await runtime.waitJob(running.jobId, { timeoutMs: 2000 })).taskStatus, 'completed');
  assert.equal((await runtime.waitJob(late.jobId, { timeoutMs: 2000 })).taskStatus, 'completed');
  assert.equal(lateContext.bindThreadId('thread-after-completion').code, 'JOB_TERMINAL');

  const afterRelease = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-lock',
    requestId: 'req-after',
    threadId: 'thread-1',
    prompt: '锁已释放',
    run: async () => 'released',
  });
  assert.equal(afterRelease.ok, true, JSON.stringify(afterRelease));
  await runtime.waitJob(afterRelease.jobId, { timeoutMs: 2000 });

  // requestId 幂等记录保留，但锁不残留
  assert.equal(runtime.sessionLocks.size, 0);
  assert.equal(runtime.threadLocks.size, 0);
  assert.equal(runtime.requestIndex.get('req-lock'), running.jobId);
});

/* ------------------------------------------------------------------ *
 * 5. waitJob 超时
 * ------------------------------------------------------------------ */

test('waitJob 超时返回 waitStatus=timeout 且不取消任务，任务继续跑到 completed', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('wait');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-wait' });
  const gate = makeGate();

  const job = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    requestId: 'req-wait',
    prompt: '慢任务',
    budgets: { executionTimeoutSec: 60 },
    run: async () => {
      await gate.promise;
      return 'finished later';
    },
  });

  const timedOut = await runtime.waitJob(job.jobId, { timeoutMs: 25 });
  assert.equal(timedOut.ok, true); // 等待超时不是调用失败
  assert.equal(timedOut.waitStatus, 'timeout');
  assert.equal(timedOut.taskStatus, 'running');
  assert.equal(timedOut.job.status, 'running');
  assert.equal(runtime.getJob(job.jobId).status, 'running'); // 超时绝不取消 Job

  gate.resolve();
  const finished = await runtime.waitJob(job.jobId, { timeoutMs: 2000 });
  assert.equal(finished.ok, true);
  assert.equal(finished.waitStatus, 'completed');
  assert.equal(finished.taskStatus, 'completed');
  // 屏障保证：等到 completed 时 result.md 已经落盘
  assert.equal(fs.readFileSync(path.join(jobsRoot, job.jobId, 'result.md'), 'utf8'), 'finished later');
  assert.equal(readMeta(jobsRoot, job.jobId).status, 'completed');

  // 未知 jobId 与非法 jobId
  assert.equal((await runtime.waitJob('job_missing', { timeoutMs: 10 })).code, 'JOB_NOT_FOUND');
  assert.equal((await runtime.waitJob('../nope', { timeoutMs: 10 })).code, 'INVALID_JOB_ID');

  // 等待自身可被 abort（不影响 Job）
  const secondGate = makeGate();
  const second = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    requestId: 'req-wait-aborted',
    prompt: '等待可中断',
    budgets: { executionTimeoutSec: 60 },
    run: async () => {
      await secondGate.promise;
      return 'done';
    },
  });
  const controller = new AbortController();
  const pending = runtime.waitJob(second.jobId, { timeoutMs: 5000, signal: controller.signal });
  controller.abort('caller_gone');
  const abortedWait = await pending;
  assert.equal(abortedWait.ok, false);
  assert.equal(abortedWait.code, 'WAIT_ABORTED');
  assert.equal(abortedWait.taskStatus, 'running');
  secondGate.resolve();
  assert.equal((await runtime.waitJob(second.jobId, { timeoutMs: 2000 })).taskStatus, 'completed');
});

/* ------------------------------------------------------------------ *
 * 6. cancelJob
 * ------------------------------------------------------------------ */

test('cancelJob：abort + 注入 killPid + 原子落盘 cancelled + 释放锁 + 幂等', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('cancel');
  const killCalls = [];
  const runtime = createJobRuntime({
    jobsRoot,
    bootId: 'boot-cancel',
    killPid: (pid) => {
      killCalls.push(pid);
      return { ok: true, pid, method: 'stub' };
    },
  });

  let aborted = false;
  const job = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-cancel',
    requestId: 'req-cancel',
    prompt: '取消我',
    budgets: { executionTimeoutSec: 60 },
    run: (ctx) => {
      ctx.registerPid(4242);
      return new Promise((resolve) => {
        ctx.signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            resolve({ ok: false, code: 'RUN_ABORTED' });
          },
          { once: true },
        );
      });
    },
  });

  const cancelled = runtime.cancelJob(job.jobId, { reason: 'user_cancel' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.alreadyTerminal, false);
  assert.equal(cancelled.job.status, 'cancelled');
  assert.equal(aborted, true);
  assert.deepEqual(killCalls, [4242]); // 只杀自己登记过的 PID，且走注入桩，不 spawn

  const meta = readMeta(jobsRoot, job.jobId);
  assert.equal(meta.status, 'cancelled');
  assert.equal(meta.cancelReason, 'user_cancel');
  assert.equal(meta.error.code, 'CANCELLED');
  assert.equal(meta.pids.includes(4242), true);
  assert.deepEqual(fs.readdirSync(path.join(jobsRoot, job.jobId)).sort(), ['meta.json', 'result.md', 'task.md']);
  assert.match(fs.readFileSync(path.join(jobsRoot, job.jobId, 'result.md'), 'utf8'), /cancelled/i);

  // 已终态：幂等返回，不再 kill
  const again = runtime.cancelJob(job.jobId, { reason: 'second_try' });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyTerminal, true);
  assert.equal(again.job.status, 'cancelled');
  assert.deepEqual(killCalls, [4242]);

  // 锁已释放：同 sessionKey 可继续提交
  const next = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-cancel',
    requestId: 'req-after-cancel',
    prompt: '继续',
    run: async () => 'next done',
  });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal((await runtime.waitJob(next.jobId, { timeoutMs: 2000 })).taskStatus, 'completed');

  // 未知 jobId / 非法 jobId
  assert.equal(runtime.cancelJob('job_missing').code, 'JOB_NOT_FOUND');
  assert.equal(runtime.cancelJob('../escape').code, 'INVALID_JOB_ID');
});

test('execution and stall deadlines abort work and terminate owned PIDs before unlocking', async () => {
  for (const budget of ['executionTimeoutSec', 'stallTimeoutSec']) {
    const { jobsRoot, workspaceRoot } = tempJobsRoot(budget);
    const steps = [];
    const sameTarget = { provider: 'agy', action: 'run', workspaceRoot, prompt: 'test', sessionKey: 'one', threadId: 'two' };
    const submitAgain = () => runtime.submitJob({ ...sameTarget, run: () => 'next' });
    const runtime = createJobRuntime({ jobsRoot, killPid(pid) {
      steps.push(pid, submitAgain().code);
    } });
    const late = makeGate();
    const job = runtime.submitJob({
      ...sameTarget,
      budgets: { [budget]: 0.05 },
      run(ctx) {
        ctx.signal.addEventListener('abort', () => steps.push('abort'), { once: true });
        ctx.registerPid(12345);
        ctx.registerSharedPid(12346);
        return late.promise;
      },
    });
    const waited = await runtime.waitJob(job.jobId, { timeoutMs: 3000 });
    assert.equal(waited.taskStatus, 'timed_out');
    assert.deepEqual(steps, ['abort', 12345, 'SESSION_BUSY']);
    late.resolve('too late');
    const next = submitAgain();
    assert.equal(next.ok, true);
    assert.equal((await runtime.waitJob(next.jobId, { timeoutMs: 3000 })).taskStatus, 'completed');
    assert.equal(runtime.getJob(job.jobId).status, 'timed_out');
  }
});

test('executionTimeoutSec 到期：终态屏障写 timed_out 并释放锁', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('timeout');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-timeout' });
  const never = makeGate();

  const job = runtime.submitJob({
    provider: 'agy',
    action: 'run',
    workspaceRoot,
    sessionKey: 'sess-timeout',
    requestId: 'req-timeout',
    prompt: '永远不结束',
    budgets: { executionTimeoutSec: 0.05, stallTimeoutSec: 600, submitTimeoutSec: 600 },
    run: gatedRun(never),
  });

  const waited = await runtime.waitJob(job.jobId, { timeoutMs: 3000 });
  assert.equal(waited.ok, true);
  assert.equal(waited.waitStatus, 'timed_out');
  assert.equal(waited.taskStatus, 'timed_out');

  const meta = readMeta(jobsRoot, job.jobId);
  assert.equal(meta.status, 'timed_out');
  assert.equal(meta.error.code, 'EXECUTION_TIMEOUT');
  assert.equal(meta.durationMs >= 0, true);
  assert.equal(fs.statSync(path.join(jobsRoot, job.jobId, 'result.md')).isFile(), true);
  // 终态释放会话锁
  const afterTimeout = runtime.submitJob({
    provider: 'agy',
    action: 'run',
    workspaceRoot,
    sessionKey: 'sess-timeout',
    requestId: 'req-after-timeout',
    prompt: '超时之后还能跑',
    run: async () => 'ok',
  });
  assert.equal(afterTimeout.ok, true, JSON.stringify(afterTimeout));
  await runtime.waitJob(afterTimeout.jobId, { timeoutMs: 2000 });
  never.resolve();
});

/* ------------------------------------------------------------------ *
 * 7. 重启对账
 * ------------------------------------------------------------------ */

test('reconcileOrphanedJobs：旧 bootId 的非终态 Job 对账为 orphaned，终态不动', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('reconcile');
  const oldRuntime = createJobRuntime({ jobsRoot, bootId: 'boot-old' });
  const never = makeGate();

  const orphanCandidate = oldRuntime.submitJob({
    provider: 'agy',
    action: 'run',
    workspaceRoot,
    sessionKey: 'sess-orphan',
    requestId: 'req-orphan',
    prompt: '上一代进程没跑完',
    budgets: { executionTimeoutSec: 600, stallTimeoutSec: 600, submitTimeoutSec: 600 },
    run: gatedRun(never),
  });
  const finished = oldRuntime.submitJob({
    provider: 'agy',
    action: 'run',
    workspaceRoot,
    requestId: 'req-finished',
    prompt: '上一代已收口',
    run: async () => 'old done',
  });
  await oldRuntime.waitJob(finished.jobId, { timeoutMs: 2000 });
  assert.equal(readMeta(jobsRoot, finished.jobId).status, 'completed');
  assert.equal(readMeta(jobsRoot, orphanCandidate.jobId).status, 'running');

  // 新 boot 对账：先验证旧持有者仍存活时不被判孤儿，再模拟旧持有者真实退出后收口为 orphaned
  const aliveCheck = createJobRuntime({ jobsRoot, bootId: 'boot-new' });
  const aliveRes = aliveCheck.reconcileOrphanedJobs({ bootId: 'boot-new' });
  assert.deepEqual(aliveRes.orphanedIds, []);

  // 模拟 boot-old 真实退出（PID 不存活且心跳过期）
  const oldMetaPath = path.join(jobsRoot, orphanCandidate.jobId, 'meta.json');
  const oldMeta = JSON.parse(fs.readFileSync(oldMetaPath, 'utf8'));
  oldMeta.heartbeatAt = Date.now() - 600_000;
  fs.writeFileSync(oldMetaPath, JSON.stringify(oldMeta), 'utf8');

  const newRuntime = createJobRuntime({ jobsRoot, bootId: 'boot-new', isPidAlive: () => false });
  const reconciled = newRuntime.reconcileOrphanedJobs({ bootId: 'boot-new' });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.orphanedIds, [orphanCandidate.jobId]);
  assert.equal(reconciled.scannedCount, 2);
  assert.equal(reconciled.skipped.some((entry) => entry.jobId === finished.jobId && entry.reason === 'terminal'), true);

  const orphanMeta = readMeta(jobsRoot, orphanCandidate.jobId);
  assert.equal(orphanMeta.status, 'orphaned');
  assert.equal(orphanMeta.error.code, 'ORPHANED_AFTER_RESTART');
  assert.equal(Number.isInteger(orphanMeta.finishedAt), true);
  assert.equal(fs.statSync(path.join(jobsRoot, orphanCandidate.jobId, 'result.md')).isFile(), true);
  // 终态 Job 完全不受影响
  assert.equal(readMeta(jobsRoot, finished.jobId).status, 'completed');

  // 再跑一次是对账幂等的：没有新的 orphaned
  const second = newRuntime.reconcileOrphanedJobs({ bootId: 'boot-new' });
  assert.deepEqual(second.orphanedIds, []);

  // 跨重启查询历史终态 / 孤儿 Job
  const fromDisk = newRuntime.getJob(orphanCandidate.jobId);
  assert.equal(fromDisk.ok, true);
  assert.equal(fromDisk.job.status, 'orphaned');
  assert.equal(fromDisk.job.jobId, orphanCandidate.jobId);
  assert.equal(newRuntime.getJob(finished.jobId).status, 'completed');

  // 列表过滤：provider / status 聚合
  assert.equal(newRuntime.listJobs({ provider: 'agy' }).length, 2);
  assert.equal(newRuntime.listJobs({ status: 'terminal' }).length, 2);
  assert.equal(newRuntime.listJobs({ status: 'active' }).length, 0);
  assert.equal(newRuntime.listJobs({ status: 'orphaned' }).length, 1);
  assert.equal(newRuntime.listJobs({ workspaceRoot }).length, 2);

  // 对账后锁表必须是干净的
  assert.equal(newRuntime.sessionLocks.size, 0);
  never.resolve(); // 让上一代运行时的挂起 promise 不再被引用
});

/* ------------------------------------------------------------------ *
 * 8. 终态事件与不可越过 Shared Core 边界
 * ------------------------------------------------------------------ */

test('终态事件：eventId/eventSeq/deliveredAt/acknowledgedAt 幂等消费且跨重启可读', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('events');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-events' });

  const job = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-events',
    requestId: 'req-events',
    prompt: '发个终态事件',
    run: async () => 'eventful',
  });
  await runtime.waitJob(job.jobId, { timeoutMs: 2000 });

  const pending = runtime.getPendingEvents();
  assert.equal(Array.isArray(pending), true); // 数组读法
  assert.equal(pending.length, 1);
  assert.equal(pending.events.length, 1); // 结构化读法
  assert.equal(pending.pendingCount, 1);
  const event = pending[0];
  assert.equal(event.jobId, job.jobId);
  assert.equal(event.provider, 'codex');
  assert.equal(event.status, 'completed');
  assert.equal(event.eventSeq, 1);
  assert.match(event.eventId, /^evt_[0-9a-f-]{36}$/);
  assert.equal(event.deliveredAt, null);
  assert.equal(event.hostAccepted, false);
  const delivered = runtime.markEventDelivered(event.deliveryId || event.eventId);
  assert.equal(delivered.ok, true);
  assert.equal(Number.isFinite(Date.parse(delivered.event.deliveredAt)), true);
  assert.equal(event.acknowledgedAt, null);
  assert.equal(event.acknowledgedAtMs, null);
  assert.equal(event.resultPath, path.join(jobsRoot, job.jobId, 'result.md'));
  assert.match(event.title, /^\[Codex 完成\] /);
  assert.equal(event.title.includes(job.jobId), true);
  assert.ok(event.eventId !== `${event.eventId}x`); // 每个事件都有独立 id

  // 首次确认
  const firstAck = runtime.ackEvent(event.eventId);
  assert.equal(firstAck.ok, true);
  assert.equal(firstAck.alreadyAcknowledged, false);
  assert.equal(Number.isFinite(Date.parse(firstAck.event.acknowledgedAt)), true);
  assert.equal(Number.isInteger(firstAck.event.acknowledgedAtMs), true);
  assert.equal(runtime.getPendingEvents().length, 0);

  // 重复确认：不报错、不改变首次 acknowledgedAt
  const secondAck = runtime.ackEvent(event.eventId);
  assert.equal(secondAck.ok, true);
  assert.equal(secondAck.alreadyAcknowledged, true);
  assert.equal(secondAck.event.acknowledgedAt, firstAck.event.acknowledgedAt);
  assert.equal(runtime.getPendingEvents().length, 0);
  assert.equal(runtime.getPendingEvents({ includeAcknowledged: true }).length, 1);

  // 跨重启：acknowledged 状态随磁盘持久化
  const nextBoot = createJobRuntime({ jobsRoot, bootId: 'boot-events-2' });
  assert.equal(nextBoot.getPendingEvents().length, 0);
  const all = nextBoot.getPendingEvents({ includeAcknowledged: true });
  assert.equal(all.length, 1);
  assert.equal(all[0].acknowledgedAt, firstAck.event.acknowledgedAt);
  assert.equal(nextBoot.ackEvent('evt_missing').code, 'EVENT_NOT_FOUND');

  // 第二个 Job 的 eventSeq 单调递增
  const secondJob = nextBoot.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    requestId: 'req-events-2',
    prompt: '再发一个',
    run: async () => 'again',
  });
  await nextBoot.waitJob(secondJob.jobId, { timeoutMs: 2000 });
  const secondPending = nextBoot.getPendingEvents();
  assert.equal(secondPending.length, 1);
  assert.equal(secondPending[0].eventSeq > event.eventSeq, true);
});

test('Shared Core 边界：源码不引用 lib/drivers，且只 import Node 内置模块', () => {
  assert.equal(/lib[\\/]drivers/.test(MODULE_SOURCE), false, '不得引用 lib/drivers');
  assert.equal(/drivers[\\/]/.test(MODULE_SOURCE), false, '不得以相对路径引用 drivers 目录');
  assert.equal(/\brequire\(/.test(MODULE_SOURCE), false, '纯 ESM，不得使用 require');

  const specifiers = [...MODULE_SOURCE.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
  assert.equal(specifiers.length > 0, true);
  const allowed = new Set(['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:child_process', 'node:events']);
  for (const specifier of specifiers) {
    assert.equal(allowed.has(specifier), true, `非白名单导入：${specifier}`);
  }

  // 属性抽查：规格要求的导出面全部可用
  assert.equal(typeof submitJob, 'function');
  assert.equal(typeof getJob, 'function');
  assert.equal(typeof listJobs, 'function');
  assert.equal(typeof waitJob, 'function');
  assert.equal(typeof cancelJob, 'function');
  assert.equal(typeof reconcileOrphanedJobs, 'function');
  assert.equal(typeof ackEvent, 'function');
  assert.equal(typeof getPendingEvents, 'function');
  assert.equal(typeof shutdownAll, 'function');
  assert.equal(typeof resolveJobsRoot, 'function');
  assert.equal(typeof formatJobNotification, 'function');
  assert.equal(typeof createJobRuntime, 'function');
  assert.equal(new JobRuntime({ jobsRoot: os.tmpdir() }).jobsRoot, path.resolve(os.tmpdir()));

  // 终态枚举与判定
  assert.deepEqual([...TERMINAL_JOB_STATUSES], ['completed', 'failed', 'cancelled', 'timed_out', 'orphaned']);
  assert.equal(isTerminalStatus('completed'), true);
  assert.equal(isTerminalStatus('running'), false);
  // 规范化工作区键：大小写折叠只在 Windows 生效
  const normalized = normalizeWorkspaceRoot(path.join(ROOT, 'dsh-plugin'));
  assert.equal(normalized.includes('\\'), false);
  assert.equal(normalized.endsWith('/'), false);
  if (process.platform === 'win32') assert.equal(normalized, normalized.toLowerCase());
});

/* ------------------------------------------------------------------ *
 * 9. 共享运行时与 shutdownAll
 * ------------------------------------------------------------------ */

test('shutdownAll 取消全部活跃 Job；共享运行时按 jobsRoot 缓存', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('shutdown');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-shutdown' });
  const gate = makeGate();
  const killCalls = [];
  const killingRuntime = createJobRuntime({
    jobsRoot: path.join(path.dirname(jobsRoot), 'jobs-kill'),
    bootId: 'boot-shutdown-kill',
    killPid: (pid) => {
      killCalls.push(pid);
      return { ok: true, pid };
    },
  });

  const first = runtime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-shutdown-1',
    requestId: 'req-shutdown-1',
    prompt: '第一个长任务',
    budgets: { executionTimeoutSec: 120 },
    run: gatedRun(gate),
  });
  const second = runtime.submitJob({
    provider: 'agy',
    action: 'run',
    workspaceRoot,
    sessionKey: 'sess-shutdown-2',
    requestId: 'req-shutdown-2',
    prompt: '第二个长任务',
    budgets: { executionTimeoutSec: 120 },
    run: gatedRun(gate),
  });

  const result = runtime.shutdownAll({ reason: 'bridge_shutdown' });
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.deepEqual([...result.cancelledIds].sort(), [first.jobId, second.jobId].sort());
  assert.equal(runtime.getJob(first.jobId).status, 'cancelled');
  assert.equal(runtime.getJob(second.jobId).status, 'cancelled');
  assert.equal(readMeta(jobsRoot, first.jobId).cancelReason, 'bridge_shutdown');
  assert.equal(runtime.listJobs({ status: 'active' }).length, 0);
  assert.equal(runtime.sessionLocks.size, 0);

  // 已登记的 PID 会被注入的 killPid 收掉（仍然不 spawn）
  const third = killingRuntime.submitJob({
    provider: 'codex',
    action: 'exec',
    workspaceRoot,
    prompt: '带进程的长任务',
    budgets: { executionTimeoutSec: 120 },
    run: (ctx) => {
      ctx.registerPid(777);
      return new Promise(() => {});
    },
  });
  const killing = killingRuntime.shutdownAll({ reason: 'exit' });
  assert.equal(killing.ok, true);
  assert.deepEqual(killing.cancelledIds, [third.jobId]);
  assert.deepEqual(killCalls, [777]);
  assert.equal(killingRuntime.getJob(third.jobId).status, 'cancelled');

  // 共享运行时：同 jobsRoot 返回同一实例，不同 jobsRoot 隔离
  resetSharedRuntimes();
  const previousEnv = process.env.DSH_BRIDGE_JOBS_DIR;
  try {
    process.env.DSH_BRIDGE_JOBS_DIR = jobsRoot;
    const sharedA = getSharedRuntime();
    const sharedB = getSharedRuntime({ jobsRoot });
    assert.equal(sharedA, sharedB);
    assert.equal(sharedA.jobsRoot, resolveJobsRoot(jobsRoot));
    assert.equal(getSharedRuntime({ jobsRoot: path.join(jobsRoot, 'other') }) === sharedA, false);
    // 模块级便捷入口走共享运行时且能读到磁盘上的历史 Job
    assert.equal(getPendingEvents({ jobsRoot }).length >= 1, true);
    assert.equal(listJobs({ jobsRoot, status: 'cancelled' }).length, 2);
    assert.equal(ackEvent('evt_missing', { jobsRoot }).code, 'EVENT_NOT_FOUND');
    await waitJob(first.jobId, { timeoutMs: 50, jobsRoot });
    assert.equal(typeof reconcileOrphanedJobs({ jobsRoot, bootId: 'boot-x' }).orphanedIds, 'object');
  } finally {
    if (previousEnv === undefined) delete process.env.DSH_BRIDGE_JOBS_DIR;
    else process.env.DSH_BRIDGE_JOBS_DIR = previousEnv;
    resetSharedRuntimes();
  }

  gate.resolve('done');
});

/* ------------------------------------------------------------------ *
 * 9. 回包瘦身：默认不再把完整 prompt 复制进响应
 * ------------------------------------------------------------------ */

test('submitJob/getJob/waitJob 默认剥离完整 prompt，只保留 promptPreview + promptSha256', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('prompt-view');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-prompt-view' });
  const prompt = `深度思考任务 ${'payload-'.repeat(80)}`;
  const gate = makeGate();

  const submitted = runtime.submitJob({
    provider: 'codex',
    action: 'consult',
    workspaceRoot,
    prompt,
    budgets: { executionTimeoutSec: 60 },
    run: gatedRun(gate),
  });

  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  // 顶层与 job 内都不带完整 prompt；摘要字段两边都在。
  assert.equal(submitted.prompt, undefined);
  assert.equal(submitted.job.prompt, undefined);
  assert.equal(submitted.promptPreview, prompt.slice(0, 200));
  assert.equal(submitted.job.promptPreview, prompt.slice(0, 200));
  assert.equal(submitted.promptSha256.length, 64);
  assert.equal(submitted.promptSha256, submitted.job.promptSha256);

  // 瘦身只发生在外发视图：落盘的 task.md / meta.json 仍是逐字节原文。
  const jobDirectory = path.join(jobsRoot, submitted.jobId);
  assert.equal(fs.readFileSync(path.join(jobDirectory, 'task.md'), 'utf8'), prompt);
  assert.equal(readMeta(jobsRoot, submitted.jobId).prompt, prompt);

  // getJob：默认瘦身，显式 includePrompt: true 才附带全文。
  const got = runtime.getJob(submitted.jobId);
  assert.equal(got.prompt, undefined);
  assert.equal(got.job.prompt, undefined);
  assert.equal(got.promptPreview, prompt.slice(0, 200));

  const full = runtime.getJob(submitted.jobId, { includePrompt: true });
  assert.equal(full.prompt, prompt);
  assert.equal(full.job.prompt, prompt);
  assert.equal(full.promptPreview, undefined);

  // waitJob 的「等待中完成」路径（#wakeWaiters 收口）同样不复制完整 prompt。
  const pendingWait = runtime.waitJob(submitted.jobId, { timeoutMs: 5_000 });
  gate.resolve({ ok: true, text: 'all done' });
  const waited = await pendingWait;
  assert.equal(waited.ok, true, JSON.stringify(waited));
  assert.equal(waited.waitStatus, 'completed');
  assert.equal(waited.prompt, undefined);
  assert.equal(waited.job.prompt, undefined);
  assert.equal(waited.promptPreview, prompt.slice(0, 200));
  assert.equal(waited.promptSha256.length, 64);

  // 终态后再次 waitJob 走 terminalWaitResult 分支，行为一致。
  const reWaited = await runtime.waitJob(submitted.jobId, { timeoutMs: 100 });
  assert.equal(reWaited.waitStatus, 'completed');
  assert.equal(reWaited.prompt, undefined);
  assert.equal(reWaited.job.prompt, undefined);
});

/* ------------------------------------------------------------------ *
 * 10. async 执行预算与同步默认 120s 解耦
 * ------------------------------------------------------------------ */

/** @type {object[]} */
const bridgeHarnesses = [];

after(async () => {
  for (const harness of bridgeHarnesses.reverse()) {
    try {
      await harness.server.close();
    } catch {
      /* a closed bridge is not a failure */
    }
  }
  bridgeHarnesses.length = 0;
});

test('async peer Job 未传 timeoutSec 时 driver 收到执行预算 900s，而不是同步默认 120s', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'p0ef-slim-timeout-'));
  sandboxes.push(sandbox);
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  /** @type {Array<{action: string, options: any}>} */
  const calls = [];
  const codexDriver = {
    async consult(options) {
      calls.push({ action: 'consult', options });
      return { ok: true, provider: 'codex', text: 'consulted' };
    },
    getConsultJob() {
      return { ok: false, code: 'JOB_NOT_FOUND' };
    },
  };
  const agyDriver = { async consult() { return { ok: true, provider: 'agy', text: 'agy' }; } };

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver,
    codexDriver,
  });
  bridgeHarnesses.push({ server, sandbox });
  server.store.registerWorkspace(workspace);

  const discovery = JSON.parse(fs.readFileSync(path.join(sandbox, 'discovery', 'dsh-agy-client.json'), 'utf8'));
  const secret = discovery.consultSecret;

  const post = async (route, body) => {
    const payload = body && typeof body === 'object' ? body : {};
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${secret}` };
    // R4 requires a non-empty caller identity on peer routes; default it in the
    // trusted header and let an explicit body callerSessionId override it.
    if (!Object.prototype.hasOwnProperty.call(payload, 'callerSessionId')) {
      headers['x-bridge-caller-session'] = 'p0ef-job-runtime-caller';
    }
    const response = await fetch(`${server.url}${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  };

  const prompt = `异步深度思考 ${'think-'.repeat(120)}`;
  const submitted = await post('/bridge/peer/codex/consult', { async: true, cwd: workspace, prompt });
  assert.equal(submitted.status, 200, submitted.text);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].options.timeoutSec,
    DEFAULT_JOB_BUDGETS.executionTimeoutSec,
    'async 提交必须拿到执行预算，而不是 codex consult 的同步默认 120s',
  );
  assert.notEqual(calls[0].options.timeoutSec, 120);

  // 调用方显式给 timeoutSec 时，默认值不得覆盖它。
  const explicit = await post('/bridge/peer/codex/consult', {
    async: true,
    cwd: workspace,
    prompt: 'explicit budget',
    timeoutSec: 30,
  });
  assert.equal(explicit.status, 200, explicit.text);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.timeoutSec, 30);

  // 回包瘦身：提交 / status / wait 三个视图都不含完整 prompt。
  const jobId = submitted.json.jobId;
  assert.equal(submitted.json.prompt, undefined);
  assert.equal(submitted.json.job.prompt, undefined);
  assert.equal(submitted.json.job.promptPreview, prompt.slice(0, 200));
  assert.equal(submitted.json.job.promptSha256.length, 64);

  const status = await post('/bridge/peer/codex/status', { jobId });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.prompt, undefined);
  assert.equal(status.json.job.prompt, undefined);
  assert.equal(status.json.promptPreview, prompt.slice(0, 200));
  // 顶层不再盲展开 job 的重字段（statusHistory 只留在 job 内）。
  assert.equal(status.json.statusHistory, undefined);
  assert.equal(Array.isArray(status.json.job.statusHistory), true);

  const waited = await post('/bridge/peer/codex/wait', { jobId, timeoutMs: 5_000 });
  assert.equal(waited.status, 200, waited.text);
  assert.equal(waited.json.prompt, undefined);
  assert.equal(waited.json.job.prompt, undefined);
  assert.equal(waited.json.promptPreview, prompt.slice(0, 200));
  assert.equal(waited.json.taskStatus, 'completed');
  assert.equal(typeof waited.json.resultPath, 'string');

  // 落盘 meta.json 仍保留完整 prompt。
  assert.equal(readMeta(path.join(sandbox, 'jobs'), jobId).prompt, prompt);
});
