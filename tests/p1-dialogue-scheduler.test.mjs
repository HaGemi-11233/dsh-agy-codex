/**
 * Wave 2 / Chunk 2B 验收测试：对话库进程内异步同步调度器。
 *
 * 只使用 Node 内置模块（node:test + node:assert/strict）。
 * `syncFn` 由测试注入，用 deferred "门控" 精确控制每一轮的开始与结束，
 * 因此 single-flight / 合并排队 / 失败收口 都能被确定性断言。
 *
 * 运行方式（宿主主控统一执行）：
 *   node --test --test-isolation=none tests/p1-dialogue-scheduler.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  DEFAULT_SYNC_PROVIDERS,
  SYNC_STAT_KEYS,
  createDialogueSyncScheduler,
} from '../dsh-plugin/lib/core/dialogue-sync-scheduler.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A promise plus its settle functions (holds a ref while pending so Node 22 does not exit early on unrefed waitForIdle timers). */
function deferred() {
  let resolve;
  let reject;
  const hold = setTimeout(() => {}, 10_000);
  const promise = new Promise((res, rej) => {
    resolve = (value) => {
      clearTimeout(hold);
      res(value);
    };
    reject = (err) => {
      clearTimeout(hold);
      rej(err);
    };
  });
  return { promise, resolve, reject };
}

/** Real-timer sleep; keeps the event loop alive on purpose. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until `predicate()` is truthy, or fail the test with `label`. */
async function until(predicate, label, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for: ${label}`);
}

/** Fully shaped stats object. */
function statsOf(overrides = {}) {
  return {
    discovered: 0,
    decoded: 0,
    exported: 0,
    searchable: 0,
    degraded: 0,
    skipped: 0,
    removed: 0,
    errors: 0,
    ...overrides,
  };
}

/**
 * A gated sync function: every round blocks until its gate is resolved.
 *
 * @returns {{ syncFn: Function, calls: object[], gates: ReturnType<typeof deferred>[], setBlocking: (v: boolean) => void }}
 */
function gatedSync(resultFactory) {
  const calls = [];
  const gates = [];
  let blocking = true;
  const syncFn = async (runOpts) => {
    calls.push(runOpts);
    if (blocking) {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
    }
    return resultFactory(runOpts, calls.length);
  };
  return {
    syncFn,
    calls,
    gates,
    setBlocking: (value) => {
      blocking = value === true;
    },
  };
}

const DEFAULT_RESULT = (runOpts, index) => ({
  ok: true,
  stats: statsOf({ discovered: 3, decoded: 3, exported: 2, searchable: 2 }),
  byProvider: { dsh: { discovered: 3 } },
  errors: [],
  indexRevision: index,
});

// ---------------------------------------------------------------------------
// 首次触发：202 + 异步完成
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: 首次触发', () => {
  test('返回 202 信封并异步完成，jobId 可查询', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const envelope = scheduler.triggerSync({ providers: ['dsh'] });

      assert.equal(envelope.ok, true);
      assert.equal(envelope.accepted, true);
      assert.equal(envelope.statusCode, 202);
      assert.equal(envelope.status, 'running');
      assert.equal(envelope.reused, false);
      assert.equal(envelope.merged, false);
      assert.deepEqual(envelope.providers, ['dsh']);
      assert.equal(typeof envelope.jobId, 'string');
      assert.ok(envelope.jobId.length > 0);
      assert.equal(typeof envelope.createdAt, 'number');

      // 调用方立刻拿到 jobId，任务仍在运行中。
      const running = scheduler.getJob(envelope.jobId);
      assert.equal(running.status, 'running');
      assert.equal(running.trigger, 'api');
      assert.equal(running.finishedAt, null);
      assert.equal(harness.calls.length, 1);

      // 放行首轮。
      harness.gates[0].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);

      const done = scheduler.getJob(envelope.jobId);
      assert.equal(done.status, 'completed');
      assert.equal(typeof done.startedAt, 'number');
      assert.equal(typeof done.finishedAt, 'number');
      assert.ok(done.finishedAt >= done.startedAt);
      assert.equal(done.stats.discovered, 3);
      assert.equal(done.indexRevision, 1);

      // 未知 jobId 明确返回 null。
      assert.equal(scheduler.getJob('nope'), null);
      assert.equal(scheduler.getJob(''), null);
    } finally {
      await scheduler.dispose();
    }
  });

  test('未指定 providers 时使用默认 provider 集合', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      assert.deepEqual([...DEFAULT_SYNC_PROVIDERS], ['dsh', 'agy', 'codex']);

      const envelope = scheduler.triggerSync({});
      assert.deepEqual(envelope.providers, ['agy', 'codex', 'dsh']);
      harness.gates[0].resolve();
      await scheduler.waitForIdle(2_000);
      assert.deepEqual(harness.calls[0].providers, ['agy', 'codex', 'dsh']);
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// single-flight：同 provider 并发复用同一 jobId
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: single-flight', () => {
  test('同一 provider 的并发触发复用 jobId，syncFn 只调用一次', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const first = scheduler.triggerSync({ providers: ['dsh', 'agy'], trigger: 'api' });
      await until(() => harness.calls.length === 1, '真实首轮已进入 syncFn');

      const second = scheduler.triggerSync({ providers: ['dsh'], trigger: 'api' });
      const third = scheduler.triggerSync({ providers: ['agy', 'dsh'], trigger: 'manual' });

      assert.equal(second.jobId, first.jobId);
      assert.equal(second.reused, true);
      assert.equal(second.merged, false);
      assert.equal(second.statusCode, 202);
      assert.equal(second.status, 'running');

      assert.equal(third.jobId, first.jobId);
      assert.equal(third.reused, true);
      assert.equal(third.merged, false);

      harness.gates[0].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);

      // 关键断言：并发请求没有制造第二轮。
      assert.equal(harness.calls.length, 1);
      assert.equal(scheduler.getStatus().running, false);
      assert.equal(scheduler.getJob(first.jobId).status, 'completed');
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 合并排队：新 provider 自动排入下一轮，首轮结束后无缝拉起
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: 合并排队', () => {
  test('新 provider 合并进 pendingNext，首轮结束后自动执行且多次合并为同一轮', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const first = scheduler.triggerSync({ providers: ['dsh'] });
      await until(() => harness.calls.length === 1, '首轮已开始');

      // 运行中带来新 provider -> 进入 queued 下一轮。
      const mergedA = scheduler.triggerSync({ providers: ['agy'] });
      assert.equal(mergedA.merged, true);
      assert.equal(mergedA.reused, false);
      assert.equal(mergedA.status, 'queued');
      assert.equal(mergedA.statusCode, 202);
      assert.notEqual(mergedA.jobId, first.jobId);
      assert.deepEqual(mergedA.mergedProviders, ['agy']);
      assert.equal(scheduler.getStatus().queuedJobId, mergedA.jobId);
      assert.equal(harness.calls.length, 1);

      // 第二个新 provider 并入同一槽位，不新增队列。
      const mergedB = scheduler.triggerSync({ providers: ['codex'] });
      assert.equal(mergedB.jobId, mergedA.jobId);
      assert.equal(mergedB.merged, true);
      assert.deepEqual(mergedB.mergedProviders, ['codex']);
      assert.deepEqual(mergedB.providers, ['agy', 'codex']);

      // 已排队但尚未开始的 provider 再次请求也算被覆盖，不重复排队。
      const mergedC = scheduler.triggerSync({ providers: ['agy'] });
      assert.equal(mergedC.jobId, mergedA.jobId);
      assert.equal(mergedC.merged, true);

      // 放行首轮：第二轮应自动拉起（无需外部再触发）。
      harness.gates[0].resolve();
      await until(() => harness.calls.length === 2, '第二轮已自动开始');

      assert.deepEqual(harness.calls[1].providers, ['agy', 'codex']);
      assert.equal(scheduler.getStatus().queuedJobId, null);
      assert.equal(scheduler.getJob(first.jobId).status, 'completed');

      const queuedDetail = scheduler.getJob(mergedA.jobId);
      assert.equal(queuedDetail.status, 'running');
      assert.equal(queuedDetail.mergeCount, 2);

      // 结束第二轮。
      harness.gates[1].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);

      const second = scheduler.getJob(mergedA.jobId);
      assert.equal(second.status, 'completed');
      assert.deepEqual(second.providers, ['agy', 'codex']);

      // 总共两轮，没有因为多次新请求而堆出第三轮。
      assert.equal(harness.calls.length, 2);
      assert.equal(scheduler.getStatus().recentJobs.length, 2);
    } finally {
      for (const gate of harness.gates) gate.resolve();
      await scheduler.dispose();
    }
  });

  test('更宽的时间窗视为新工作，进入下一轮而不是复用', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const first = scheduler.triggerSync({ providers: ['dsh'], sinceMs: 1_000 });
      await until(() => harness.calls.length === 1, '首轮已开始');

      // 时间窗更窄：被当前轮覆盖 -> 复用。
      const narrower = scheduler.triggerSync({ providers: ['dsh'], sinceMs: 5_000 });
      assert.equal(narrower.jobId, first.jobId);
      assert.equal(narrower.reused, true);

      // 时间窗更宽：当前轮看不到，需要下一轮。
      const wider = scheduler.triggerSync({ providers: ['dsh'], sinceMs: 100 });
      assert.equal(wider.merged, true);
      assert.equal(wider.status, 'queued');
      assert.notEqual(wider.jobId, first.jobId);

      harness.gates[0].resolve();
      await until(() => harness.calls.length === 2, '第二轮已自动开始');
      assert.equal(harness.calls[1].sinceMs, 100);

      harness.gates[1].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);
    } finally {
      for (const gate of harness.gates) gate.resolve();
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 失败收口：syncFn 抛错不阻塞后续任务
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: 失败收口', () => {
  test('syncFn 抛错时任务标记 failed，后续新任务仍可正常执行', async () => {
    let mode = 'throw';
    const calls = [];
    const syncFn = async (runOpts) => {
      calls.push(runOpts);
      if (mode === 'throw') throw new Error('provider scan exploded');
      return { ok: true, stats: statsOf({ discovered: 1, exported: 1, searchable: 1 }) };
    };
    const scheduler = createDialogueSyncScheduler({ syncFn });
    try {
      const failedEnvelope = scheduler.triggerSync({ providers: ['dsh'] });
      assert.equal(await scheduler.waitForIdle(2_000), true);

      const failedJob = scheduler.getJob(failedEnvelope.jobId);
      assert.equal(failedJob.status, 'failed');
      assert.equal(failedJob.ok, null);
      assert.ok(failedJob.error instanceof Error || typeof failedJob.error === 'string');
      assert.equal(failedJob.errorMessage, 'provider scan exploded');
      assert.equal(typeof failedJob.finishedAt, 'number');
      // 失败任务仍带完整 stats 形状，不留给调用方 undefined。
      assert.deepEqual(Object.keys(failedJob.stats).sort(), [...SYNC_STAT_KEYS].sort());
      assert.deepEqual(failedJob.stats, statsOf());

      // 调度器没有被失败卡住。
      assert.equal(scheduler.getStatus().running, false);
      assert.equal(scheduler.getStatus().activeJobId, null);
      assert.equal(scheduler.getStatus().lastError, 'provider scan exploded');
      assert.equal(scheduler.getStatus().lastCompletedJob.jobId, failedEnvelope.jobId);

      // 后续新任务照常执行。
      mode = 'ok';
      const okEnvelope = scheduler.triggerSync({ providers: ['dsh'] });
      assert.notEqual(okEnvelope.jobId, failedEnvelope.jobId);
      assert.equal(await scheduler.waitForIdle(2_000), true);

      const okJob = scheduler.getJob(okEnvelope.jobId);
      assert.equal(okJob.status, 'completed');
      assert.equal(okJob.stats.discovered, 1);
      assert.equal(calls.length, 2);
    } finally {
      await scheduler.dispose();
    }
  });

  test('syncFn 返回 ok:false 时收敛为 failed 并保留错误明细', async () => {
    const syncFn = async () => ({
      ok: false,
      stats: statsOf({ discovered: 2, degraded: 1 }),
      errors: [{ provider: 'agy', message: 'decode failed' }],
      byProvider: { agy: { degraded: 1 } },
    });
    const scheduler = createDialogueSyncScheduler({ syncFn });
    try {
      const envelope = scheduler.triggerSync({ providers: ['agy'] });
      assert.equal(await scheduler.waitForIdle(2_000), true);

      const job = scheduler.getJob(envelope.jobId);
      assert.equal(job.status, 'failed');
      assert.equal(job.ok, false);
      assert.equal(job.stats.discovered, 2);
      assert.equal(job.stats.degraded, 1);
      assert.equal(job.stats.errors, 1);
      assert.equal(job.errors.length, 1);
      assert.deepEqual(job.byProvider, { agy: { degraded: 1 } });
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// stats 完整字段
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: stats 形状', () => {
  test('八个计数器全量透传，缺省字段补 0', async () => {
    const full = statsOf({
      discovered: 11,
      decoded: 10,
      exported: 9,
      searchable: 8,
      degraded: 2,
      skipped: 3,
      removed: 1,
      errors: 4,
    });
    let round = 0;
    const syncFn = async () => {
      round += 1;
      // 第二轮故意只给部分字段，验证归一化补 0。
      if (round === 1) return { ok: true, stats: full, indexRevision: 42 };
      return { ok: true, stats: { discovered: 5 } };
    };
    const scheduler = createDialogueSyncScheduler({ syncFn });
    try {
      const first = scheduler.triggerSync({ providers: ['dsh'] });
      assert.equal(await scheduler.waitForIdle(2_000), true);
      const firstJob = scheduler.getJob(first.jobId);

      assert.deepEqual(Object.keys(firstJob.stats).sort(), [...SYNC_STAT_KEYS].sort());
      assert.deepEqual(firstJob.stats, full);
      assert.equal(firstJob.indexRevision, 42);
      assert.equal(firstJob.degraded, false);

      const second = scheduler.triggerSync({ providers: ['dsh'] });
      assert.equal(await scheduler.waitForIdle(2_000), true);
      const secondJob = scheduler.getJob(second.jobId);
      assert.deepEqual(secondJob.stats, statsOf({ discovered: 5 }));
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 定时巡检：遇忙跳过、清理定时器
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: 定时巡检', () => {
  test('忙时跳过而不重入，stopPeriodic 后不再触发', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      // pollIntervalMs 默认 0：显式给 interval 才启动。
      assert.equal(scheduler.startPeriodic(), false);
      assert.equal(scheduler.startPeriodic(5), true);
      assert.equal(scheduler.getStatus().periodicActive, true);

      const envelope = scheduler.triggerSync({ providers: ['dsh'] });
      await until(() => harness.calls.length === 1, '手动触发已开始');

      // 巡检 tick 多次全部遇忙跳过，绝不叠加第二轮。
      await until(() => scheduler.getStatus().skippedBusyCount >= 2, '至少跳过 2 次巡检');
      assert.equal(harness.calls.length, 1);
      assert.equal(scheduler.getJob(envelope.jobId).status, 'running');

      // 收口首轮后停止巡检。
      harness.gates[0].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(scheduler.stopPeriodic(), true);
      assert.equal(scheduler.getStatus().periodicActive, false);

      const skippedAtStop = scheduler.getStatus().skippedBusyCount;
      await sleep(30);
      assert.equal(harness.calls.length, 1);
      assert.equal(scheduler.getStatus().skippedBusyCount, skippedAtStop);

      // 空闲时手工巡检可以正常开一轮。
      harness.setBlocking(false);
      const swept = scheduler.sweep();
      assert.equal(swept.statusCode, 202);
      assert.equal(swept.trigger, 'poll');
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(harness.calls.length, 2);
    } finally {
      await scheduler.dispose();
    }
  });

  test('dispose 清理定时器并丢弃未开始的排队轮次', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    assert.equal(scheduler.startPeriodic(1_000), true);

    const active = scheduler.triggerSync({ providers: ['dsh'] });
    await until(() => harness.calls.length === 1, '首轮已开始');

    const queued = scheduler.triggerSync({ providers: ['agy'] });
    assert.equal(queued.status, 'queued');
    assert.equal(scheduler.getStatus().queuedJobId, queued.jobId);

    const disposing = scheduler.dispose();
    // 排队轮次被立即丢弃，不会在关机过程中偷偷跑起来。
    assert.equal(scheduler.getStatus().queuedJobId, null);
    assert.equal(scheduler.getStatus().disposed, true);

    harness.gates[0].resolve();
    assert.equal(await disposing, true);

    assert.equal(scheduler.getStatus().periodicActive, false);
    assert.equal(scheduler.getJob(active.jobId).status, 'completed');
    assert.equal(scheduler.getJob(queued.jobId).status, 'failed');
    assert.equal(scheduler.getJob(queued.jobId).errorCode, 'DISPOSED');

    // 释放后拒绝新工作，也不再起定时器。
    const rejected = scheduler.triggerSync({ providers: ['dsh'] });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.statusCode, 503);
    assert.equal(scheduler.startPeriodic(10), false);

    // dispose 幂等。
    assert.equal(await scheduler.dispose(), true);
  });
});

// ---------------------------------------------------------------------------
// 外界 force：拦截 / 忽略
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: force 拦截', () => {
  test('外部 force 不被接受，也不会透传给 syncFn', async () => {
    const calls = [];
    const syncFn = async (runOpts) => {
      calls.push(runOpts);
      return { ok: true, stats: statsOf({ discovered: 1 }) };
    };
    const scheduler = createDialogueSyncScheduler({ syncFn });
    try {
      const envelope = scheduler.triggerSync({
        providers: ['dsh'],
        force: true,
        trusted: true, // 外部伪造：trigger 不是 poll/manual，必须被忽略
        trigger: 'api',
      });

      assert.equal(envelope.ok, true);
      assert.equal(envelope.statusCode, 202);
      assert.equal(envelope.forceIgnored, true);

      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(calls.length, 1);
      assert.equal('force' in calls[0], false);
      assert.equal(calls[0].trusted, undefined);
      assert.equal(calls[0].trigger, 'api');

      // 只有内部 poll 巡检才能带上受信任标记。
      const swept = scheduler.sweep();
      assert.equal(swept.statusCode, 202);
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(calls[1].trusted, true);
      assert.equal(calls[1].trigger, 'poll');
      assert.equal('force' in calls[1], false);
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 状态快照与生命周期
// ---------------------------------------------------------------------------

describe('createDialogueSyncScheduler: 状态与生命周期', () => {
  test('getStatus 暴露完整字段，waitForIdle 支持超时', async () => {
    const harness = gatedSync(DEFAULT_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn, maxJobHistory: 2 });
    try {
      const idleStatus = scheduler.getStatus();
      assert.equal(idleStatus.running, false);
      assert.equal(idleStatus.activeJobId, null);
      assert.equal(idleStatus.queuedJobId, null);
      assert.equal(idleStatus.lastCompletedJob, null);
      assert.equal(idleStatus.periodicActive, false);
      assert.equal(idleStatus.skippedBusyCount, 0);
      assert.ok(Array.isArray(idleStatus.recentJobs));
      assert.equal(idleStatus.disposed, false);

      const envelope = scheduler.triggerSync({ providers: ['dsh'] });
      assert.equal(scheduler.isBusy(), true);
      assert.equal(scheduler.getStatus().running, true);
      assert.equal(scheduler.getStatus().activeJobId, envelope.jobId);

      // 未结束时超时返回 false，且不会取消运行中的任务。
      assert.equal(await scheduler.waitForIdle(20), false);
      assert.equal(scheduler.getJob(envelope.jobId).status, 'running');

      harness.gates[0].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(scheduler.isIdle(), true);
      assert.equal(scheduler.getStatus().lastCompletedJob.jobId, envelope.jobId);

      // 历史裁剪只丢终态记录。
      harness.setBlocking(false);
      const ids = [];
      for (let i = 0; i < 3; i += 1) {
        ids.push(scheduler.triggerSync({ providers: ['dsh'] }).jobId);
        assert.equal(await scheduler.waitForIdle(2_000), true);
      }
      const status = scheduler.getStatus();
      assert.ok(status.recentJobs.length <= 2);
      assert.equal(status.jobCount, status.recentJobs.length);
      // 最新一条一定还在。
      assert.ok(status.recentJobs.some((job) => job.jobId === ids[ids.length - 1]));
    } finally {
      await scheduler.dispose();
    }
  });

  test('未注入 syncFn 时任务安全失败而不是抛出', async () => {
    const scheduler = createDialogueSyncScheduler({});
    try {
      const envelope = scheduler.triggerSync({ providers: ['dsh'] });
      assert.equal(envelope.statusCode, 202);
      assert.equal(await scheduler.waitForIdle(2_000), true);

      const job = scheduler.getJob(envelope.jobId);
      assert.equal(job.status, 'failed');
      assert.equal(job.errorCode, 'NO_SYNC_FN');
      assert.equal(job.stats.discovered, 0);
    } finally {
      await scheduler.dispose();
    }
  });
});
