/**
 * P0-D unified wait contract test suite (Wave 1 / C4).
 *
 * Covers the gates that keep "did this wait call end?" separate from "what is
 * the task doing?":
 *   - `runOrdered` / `waitStatus` still behave exactly as the pre-P0-D
 *     protocol (both bridges import them by name);
 *   - `computeEffectiveWaitBudget` clamps per caller cap and host deadline,
 *     and never returns less than the min-wait floor;
 *   - `normalizeWaitOutcome` reports `timeout` + `running` as a normal
 *     timeout, not as an error;
 *   - `waitForTarget` finishes fast, times out without cancelling, honours
 *     AbortSignal, and surfaces poll failures.
 *
 * Everything is in-process: `node:test` + `node:assert/strict`, no child
 * process, no network, no sandbox writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  ACTIVE_TASK_STATUSES,
  CALLER_WAIT_CAPS,
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  WAIT_STATUSES,
  computeEffectiveWaitBudget,
  isTerminalTaskStatus,
  normalizeWaitOutcome,
  runOrdered,
  waitForTarget,
  waitStatus,
} from '../dsh-plugin/lib/core/wait-contract.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Legacy exports: 100% backward compatible ------------------------------

test('legacy waitStatus keeps the pre-P0-D protocol values', () => {
  assert.equal(waitStatus.length, 2, 'default `stalled` must stay the third param');

  const cases = [
    [true, false, false, 'still_running'],
    [true, true, false, 'still_running'],
    [false, true, false, 'completed'],
    [false, false, false, 'timeout'],
    [true, false, true, 'stalled'],
    [true, true, true, 'stalled'],
    [false, false, true, 'stalled'],
  ];
  for (const [running, hasReply, stalled, expected] of cases) {
    assert.equal(waitStatus(running, hasReply, stalled), expected);
  }

  // Omitted `stalled` defaults to false.
  assert.equal(waitStatus(false, true), 'completed');
  assert.equal(waitStatus(true, false), 'still_running');
});

test('legacy runOrdered keeps order, isolates throwers, and caps concurrency', async () => {
  assert.equal(runOrdered.length, 3);

  let inFlight = 0;
  let peak = 0;
  const started = [];
  const results = await runOrdered([1, 2, 3, 4, 5], 2, async (value) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    started.push(value);
    await sleep(5);
    inFlight -= 1;
    if (value === 3) throw new Error('target 3 blew up');
    return value * 10;
  });

  assert.deepEqual(results, [10, 20, null, 40, 50]);
  assert.deepEqual(started, [1, 2, 3, 4, 5], 'targets are dispatched in order');
  assert.ok(peak >= 1 && peak <= 2, `peak concurrency was ${peak}`);

  assert.deepEqual(await runOrdered([], 4, async () => 'never'), []);
  const single = await runOrdered(['only'], 8, async (value) => value.toUpperCase());
  assert.deepEqual(single, ['ONLY']);
});

// --- Status enums ----------------------------------------------------------

test('exports frozen wait and task status enums', () => {
  assert.ok(Object.isFrozen(WAIT_STATUSES));
  assert.ok(Object.isFrozen(TASK_STATUSES));
  assert.ok(Object.isFrozen(TERMINAL_TASK_STATUSES));
  assert.ok(TERMINAL_TASK_STATUSES instanceof Set);

  assert.deepEqual([...WAIT_STATUSES], ['completed', 'timeout', 'stalled', 'interrupted', 'error']);
  assert.deepEqual([...TASK_STATUSES], [
    'queued',
    'starting',
    'running',
    'waiting_input',
    'finalizing',
    'completed',
    'failed',
    'cancelled',
    'timed_out',
    'orphaned',
  ]);
  assert.deepEqual(
    [...TERMINAL_TASK_STATUSES].sort(),
    ['cancelled', 'completed', 'failed', 'orphaned', 'timed_out'].sort(),
  );

  for (const status of TERMINAL_TASK_STATUSES) {
    assert.equal(isTerminalTaskStatus(status), true, status);
  }
  for (const status of ACTIVE_TASK_STATUSES) {
    assert.equal(isTerminalTaskStatus(status), false, status);
  }
  assert.equal(isTerminalTaskStatus('bogus'), false);
  assert.equal(isTerminalTaskStatus(undefined), false);

  assert.equal(CALLER_WAIT_CAPS.agy.capMs, 240_000);
  assert.equal(CALLER_WAIT_CAPS.codex.capMs, 270_000);
  assert.equal(CALLER_WAIT_CAPS.dsh.capMs, 600_000);
});

// --- Layered time budget ---------------------------------------------------

test('computeEffectiveWaitBudget clamps AGY to its caller cap', () => {
  // The V2.1 AGY MCP client allows `dsh_wait` up to 240s, so a 210s request
  // must pass through untouched: the caller cap only bites above 240s.
  const withinCap = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 210_000 });

  assert.equal(withinCap.requestedWaitMs, 210_000);
  assert.equal(withinCap.effectiveWaitMs, 210_000);
  assert.equal(withinCap.clamped, false);
  assert.equal(withinCap.clampReason, '');
  assert.equal(withinCap.caller, 'agy');
  assert.equal(withinCap.callerWaitCapMs, 240_000);
  assert.equal(withinCap.remainingHostDeadlineMs, 360_000);
  assert.equal(withinCap.transportMarginMs, 15_000);

  const atCap = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 240_000 });
  assert.equal(atCap.effectiveWaitMs, 240_000);
  assert.equal(atCap.clamped, false);

  const budget = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 300_000 });

  assert.equal(budget.requestedWaitMs, 300_000);
  assert.equal(budget.effectiveWaitMs, 240_000);
  assert.equal(budget.clamped, true);
  assert.equal(budget.clampReason, 'caller_wait_cap');
  assert.equal(budget.caller, 'agy');
  assert.equal(budget.callerWaitCapMs, 240_000);
  assert.equal(budget.remainingHostDeadlineMs, 360_000);
  assert.equal(budget.transportMarginMs, 15_000);

  const secondsForm = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitSec: 300 });
  assert.equal(secondsForm.requestedWaitMs, 300_000);
  assert.equal(secondsForm.effectiveWaitMs, 240_000);
  assert.equal(secondsForm.clampReason, 'caller_wait_cap');
});

test('computeEffectiveWaitBudget honours the host deadline margin', () => {
  const budget = computeEffectiveWaitBudget({
    caller: 'agy',
    requestedWaitMs: 200_000,
    remainingHostDeadlineMs: 100_000,
  });

  assert.equal(budget.effectiveWaitMs, 85_000);
  assert.equal(budget.clamped, true);
  assert.equal(budget.clampReason, 'host_deadline_margin');

  const customMargin = computeEffectiveWaitBudget({
    caller: 'codex',
    requestedWaitMs: 295_000,
    remainingHostDeadlineMs: 300_000,
    transportMarginMs: 40_000,
  });
  assert.equal(customMargin.effectiveWaitMs, 260_000);
  assert.equal(customMargin.clampReason, 'host_deadline_margin');

  // DSH's own host deadline is tighter than its declared caller cap.
  const dsh = computeEffectiveWaitBudget({ caller: 'dsh', requestedWaitMs: 700_000 });
  assert.equal(dsh.callerWaitCapMs, 600_000);
  assert.equal(dsh.effectiveWaitMs, 585_000);
  assert.equal(dsh.clampReason, 'host_deadline_margin');
});

test('computeEffectiveWaitBudget leaves safe waits untouched', () => {
  const codex = computeEffectiveWaitBudget({ caller: 'codex', requestedWaitMs: 120_000 });
  assert.equal(codex.effectiveWaitMs, 120_000);
  assert.equal(codex.clamped, false);
  assert.equal(codex.clampReason, '');

  const agyDefault = computeEffectiveWaitBudget({ caller: 'agy' });
  assert.equal(agyDefault.requestedWaitMs, 120_000);
  assert.equal(agyDefault.effectiveWaitMs, 120_000);
  assert.equal(agyDefault.clamped, false);
  assert.equal(agyDefault.clampReason, '');

  const noCaller = computeEffectiveWaitBudget({ requestedWaitMs: 5_000 });
  assert.equal(noCaller.caller, null);
  assert.equal(noCaller.effectiveWaitMs, 5_000);
  assert.equal(noCaller.clamped, false);
});

test('computeEffectiveWaitBudget applies the min wait floor', () => {
  const floored = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 10 });
  assert.equal(floored.requestedWaitMs, 10);
  assert.equal(floored.effectiveWaitMs, 1_000);
  assert.equal(floored.clamped, true);
  assert.equal(floored.clampReason, 'min_wait_floor');

  const customFloor = computeEffectiveWaitBudget({ requestedWaitMs: 10, minWaitMs: 250 });
  assert.equal(customFloor.effectiveWaitMs, 250);
  assert.equal(customFloor.clampReason, 'min_wait_floor');

  const expiringHost = computeEffectiveWaitBudget({
    caller: 'agy',
    requestedWaitMs: 30_000,
    remainingHostDeadlineMs: 5_000,
  });
  assert.equal(expiringHost.effectiveWaitMs, 1_000);
  assert.equal(expiringHost.clampReason, 'min_wait_floor');
});

// --- Dual status mapping ---------------------------------------------------

test('normalizeWaitOutcome separates wait outcome from task lifecycle', () => {
  const stillRunning = normalizeWaitOutcome({ running: true, hasReply: false, taskStatus: 'running' });
  assert.deepEqual(stillRunning, {
    waitStatus: 'timeout',
    taskStatus: 'running',
    legacyStatus: 'still_running',
    isNormalTimeout: true,
  });

  const queued = normalizeWaitOutcome({ running: true, timedOut: true, taskStatus: 'queued' });
  assert.equal(queued.waitStatus, 'timeout');
  assert.equal(queued.taskStatus, 'queued');
  assert.equal(queued.isNormalTimeout, true);

  const finalizing = normalizeWaitOutcome({ timedOut: true, taskStatus: 'finalizing' });
  assert.equal(finalizing.isNormalTimeout, true);

  const finished = normalizeWaitOutcome({ running: false, hasReply: true });
  assert.deepEqual(finished, {
    waitStatus: 'completed',
    taskStatus: 'completed',
    legacyStatus: 'completed',
    isNormalTimeout: false,
  });

  const died = normalizeWaitOutcome({ running: false, hasReply: false, timedOut: true });
  assert.equal(died.waitStatus, 'timeout');
  assert.equal(died.taskStatus, 'timed_out');
  assert.equal(died.isNormalTimeout, false, 'a dead task is not a normal wait timeout');

  const stalled = normalizeWaitOutcome({ running: true, stalled: true });
  assert.equal(stalled.waitStatus, 'stalled');
  assert.equal(stalled.taskStatus, 'running');
  assert.equal(stalled.legacyStatus, 'stalled');
  assert.equal(stalled.isNormalTimeout, false);

  const interrupted = normalizeWaitOutcome({ interrupted: true });
  assert.equal(interrupted.waitStatus, 'interrupted');
  assert.equal(interrupted.taskStatus, 'cancelled');
  assert.equal(interrupted.isNormalTimeout, false);

  const failed = normalizeWaitOutcome({ error: new Error('poll exploded'), running: true });
  assert.equal(failed.waitStatus, 'error');
  assert.equal(failed.taskStatus, 'failed');
  assert.equal(failed.isNormalTimeout, false);

  const unknownStatus = normalizeWaitOutcome({ hasReply: true, taskStatus: 'not_a_status' });
  assert.equal(unknownStatus.taskStatus, 'completed');

  assert.equal(normalizeWaitOutcome().waitStatus, 'timeout');
});

// --- Shared wait engine ----------------------------------------------------

test('waitForTarget returns completed as soon as a terminal snapshot appears', async () => {
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => {
      calls += 1;
      return calls < 3 ? { taskStatus: 'running' } : { taskStatus: 'completed' };
    },
    budget: { requestedWaitMs: 4_000 },
    pollIntervalMs: 5,
  });

  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'completed');
  assert.equal(result.taskStatus, 'completed');
  assert.equal(result.isNormalTimeout, false);
  assert.equal(result.polls, 3);
  assert.equal(result.snapshot.taskStatus, 'completed');
  assert.ok(result.elapsedMs < 2_000);
});

test('waitForTarget accepts a pre-computed budget and custom isDone', async () => {
  const budget = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 3_000 });
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => ({ taskStatus: 'running', reply: ++calls >= 2 }),
    isDone: (snapshot) => snapshot.reply === true,
    budget,
    pollIntervalMs: 5,
  });

  assert.equal(result.waitStatus, 'completed');
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.effectiveWaitMs, 3_000);
  assert.equal(result.caller, 'agy');
  assert.equal(result.requestedWaitMs, 3_000);
});

test('waitForTarget defaults to snapshot.done when isDone is omitted', async () => {
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => ({ taskStatus: 'running', done: ++calls >= 2 }),
    budget: { requestedWaitMs: 2_000 },
    pollIntervalMs: 5,
  });

  assert.equal(result.waitStatus, 'completed');
  assert.equal(result.taskStatus, 'running');
});

test('waitForTarget reports timeout + running without cancelling', async () => {
  let polls = 0;
  const startedAt = Date.now();
  const result = await waitForTarget({
    poll: async () => {
      polls += 1;
      return { taskStatus: 'running' };
    },
    budget: { requestedWaitMs: 45, minWaitMs: 10 },
    pollIntervalMs: 10,
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'timeout');
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.isNormalTimeout, true);
  assert.equal(result.effectiveWaitMs, 45);
  assert.ok(result.elapsedMs >= 40, `elapsedMs was ${result.elapsedMs}`);
  assert.ok(elapsed < 1_500, `run took ${elapsed}ms`);
  assert.equal(result.snapshot.taskStatus, 'running');
  assert.equal(result.snapshot.cancelled, undefined);
  assert.equal(polls, result.polls);
});

test('waitForTarget stops with interrupted on AbortSignal', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);

  const startedAt = Date.now();
  const result = await waitForTarget({
    poll: async () => ({ taskStatus: 'running' }),
    budget: { requestedWaitMs: 5_000 },
    pollIntervalMs: 10,
    signal: controller.signal,
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'interrupted');
  // Only our wait was interrupted; the task itself is still running and the
  // engine reports its real state instead of pretending it was cancelled.
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.isNormalTimeout, false);
  assert.ok(elapsed < 1_000, `run took ${elapsed}ms`);
});

test('waitForTarget surfaces poll errors as waitStatus error', async () => {
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => {
      calls += 1;
      if (calls === 3) throw new Error('transport closed');
      return { taskStatus: 'running' };
    },
    budget: { requestedWaitMs: 4_000 },
    pollIntervalMs: 2,
  });

  assert.equal(result.ok, false);
  assert.equal(result.waitStatus, 'error');
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.isNormalTimeout, false);
  assert.equal(result.error.message, 'transport closed');
  assert.equal(result.polls, 2);
});

test('waitForTarget rejects a missing poll function', async () => {
  await assert.rejects(() => waitForTarget({}), /`poll` must be a function/);
});

// --- Shared-core boundary --------------------------------------------------

test('wait contract is dependency-free and imports no driver', () => {
  const source = fs.readFileSync(
    new URL('../dsh-plugin/lib/core/wait-contract.mjs', import.meta.url),
    'utf8',
  );

  assert.equal(/^\s*import\s/m.test(source), false, 'must not import anything');
  assert.equal(/require\s*\(/.test(source), false, 'must not require() anything');
  assert.equal(/from\s+['"][^'"]*drivers/.test(source), false, 'must not import lib/drivers');
  assert.equal(source.includes('child_process'), false);
});
