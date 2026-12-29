/**
 * l2-worker-supervisor.mjs — L2 故障隔离监督器（Wave P2-A）。
 *
 * L2 极端故障（解码器挂起/崩溃、账本锁死、重任务失控）必须止步于 L2，
 * 绝不能拖垮 L0/L1 主进程。本模块提供：
 *
 *   - 隔离执行：默认真实 `node:worker_threads` Worker；单测可注入
 *     `workerFactory`（模拟崩溃/异常退出）或 `executor`（受控超时任务执行器）。
 *   - 任务超时：超时立即 abort 并终止失控 Worker，返回结构化降级结果
 *     `{ ok: false, degraded: true, code: 'L2_WORKER_TIMEOUT', retryable: true }`。
 *   - 崩溃捕获与退避重建：Worker 异常退出/报错自动计数并按指数退避重建；
 *     连续崩溃超过 `maxRestarts` 进入 `degraded` 冷却态，冷却期后自动探活恢复。
 *   - 健康快照：`getHealthSnapshot()` 可直接汇入 L2 能力健康矩阵。
 *
 * 零外部依赖（仅 Node 内置），所有定时器在空闲时 unref，不阻塞进程退出。
 */
import { Worker } from 'node:worker_threads';
import path from 'node:path';

export const L2_WORKER_CODES = Object.freeze({
  TIMEOUT: 'L2_WORKER_TIMEOUT',
  CRASHED: 'L2_WORKER_CRASHED',
  DEGRADED: 'L2_WORKER_DEGRADED',
  DISPOSED: 'L2_WORKER_DISPOSED',
  INVALID_TASK: 'L2_WORKER_INVALID_TASK',
  TASK_FAILED: 'L2_WORKER_TASK_FAILED',
});

const DEFAULTS = Object.freeze({
  timeoutMs: 30_000,
  maxRestarts: 3,
  backoffMs: 250,
  maxBackoffMs: 30_000,
});

const INLINE_WORKER_SOURCE = `
'use strict';
const { parentPort } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');

async function executeTask(task) {
  if (!task || typeof task !== 'object') throw new Error('Invalid worker task descriptor');
  if (task.kind === 'function') {
    const factory = new Function('return (' + String(task.source) + ');');
    const fn = factory();
    if (typeof fn !== 'function') throw new TypeError('L2 worker task is not a function');
    const args = Array.isArray(task.args) ? task.args : [];
    return await fn(...args);
  }
  if (task.kind === 'module') {
    const mod = await import(pathToFileURL(String(task.modulePath)).href);
    const exportName = typeof task.exportName === 'string' && task.exportName !== '' ? task.exportName : 'default';
    let fn = mod[exportName];
    if (typeof fn !== 'function' && exportName === 'default') {
      for (const key of Object.keys(mod)) {
        if (typeof mod[key] === 'function') { fn = mod[key]; break; }
      }
    }
    if (typeof fn !== 'function') throw new TypeError('L2 worker module export is not a function: ' + exportName);
    const args = Array.isArray(task.args) ? task.args : [];
    return await fn(...args);
  }
  throw new Error('Unsupported worker task kind: ' + String(task.kind));
}

if (parentPort) {
  parentPort.on('message', async (message) => {
    if (!message || message.type !== 'task') return;
    try {
      const value = await executeTask(message.task);
      parentPort.postMessage({ type: 'result', id: message.id, ok: true, value });
    } catch (error) {
      parentPort.postMessage({
        type: 'result',
        id: message.id,
        ok: false,
        error: {
          name: error && error.name ? String(error.name) : 'Error',
          message: error && error.message ? String(error.message) : String(error),
          code: error && typeof error.code === 'string' ? error.code : undefined,
        },
      });
    }
  });
  parentPort.postMessage({ type: 'ready' });
}
`;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

function nonNegativeNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.trunc(numeric);
}

function nonNegativeInt(value, fallback) {
  const numeric = nonNegativeNumber(value, fallback);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name || 'Error';
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return asText(error) || 'Unknown error';
}

function failure(code, message, extra = {}) {
  return {
    ok: false,
    degraded: true,
    code,
    retryable: true,
    message,
    ...extra,
  };
}

function normalizeFailureInput(input) {
  if (input instanceof Error) {
    return {
      code: typeof input.code === 'string' && input.code !== '' ? input.code : 'L2_EXTERNAL_FAILURE',
      message: errorMessage(input),
    };
  }
  if (input && typeof input === 'object') {
    return {
      code: asText(input.code) || 'L2_EXTERNAL_FAILURE',
      message: asText(input.message) || asText(input.code) || 'L2 external failure',
    };
  }
  const text = asText(input) || 'L2 external failure';
  return { code: text, message: text };
}

function normalizeArgs(value) {
  if (Array.isArray(value)) return value.slice();
  if (value && typeof value === 'object' && Array.isArray(value.args)) return value.args.slice();
  return [];
}

function buildTaskDescriptor(task, args) {
  if (typeof task === 'function') {
    return { ok: true, task: { kind: 'function', source: task.toString(), args } };
  }
  if (typeof task === 'string' && task.trim() !== '') {
    const trimmed = task.trim();
    if (
      /^file:/i.test(trimmed) ||
      /\.(?:mjs|cjs|js)$/i.test(trimmed) ||
      /^[A-Za-z]:[\\/]/.test(trimmed) ||
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\\\')
    ) {
      const modulePath = /^file:/i.test(trimmed) ? trimmed : path.resolve(trimmed);
      return { ok: true, task: { kind: 'module', modulePath, exportName: 'default', args } };
    }
    return { ok: true, task: { kind: 'function', source: trimmed, args } };
  }
  if (task && typeof task === 'object') {
    const taskArgs = Array.isArray(task.args) ? task.args.slice() : args;
    if (typeof task.source === 'string' && task.source.trim() !== '') {
      return { ok: true, task: { kind: 'function', source: task.source, args: taskArgs } };
    }
    if (typeof task.modulePath === 'string' && task.modulePath.trim() !== '') {
      const raw = task.modulePath.trim();
      const modulePath = /^file:/i.test(raw) ? raw : path.resolve(raw);
      return {
        ok: true,
        task: {
          kind: 'module',
          modulePath,
          exportName: asText(task.exportName) || asText(task.export) || 'default',
          args: taskArgs,
        },
      };
    }
    if (typeof task.fn === 'function') {
      return { ok: true, task: { kind: 'function', source: task.fn.toString(), args: taskArgs } };
    }
    if (typeof task.task === 'function') {
      return { ok: true, task: { kind: 'function', source: task.task.toString(), args: taskArgs } };
    }
  }
  return { ok: false, message: 'Unsupported L2 worker task descriptor.' };
}

function attachEvent(target, eventName, handler) {
  if (!target || typeof target !== 'object') return;
  if (typeof target.on === 'function') {
    target.on(eventName, handler);
    return;
  }
  if (typeof target.addEventListener === 'function') {
    target.addEventListener(eventName, handler);
    return;
  }
  if (typeof target.once === 'function') target.once(eventName, handler);
}

/**
 * Create one L2 worker supervisor.
 *
 * @param {{
 *   name?: string,
 *   timeoutMs?: number,
 *   maxRestarts?: number,
 *   backoffMs?: number,
 *   cooldownMs?: number,
 *   maxBackoffMs?: number,
 *   autoProbe?: boolean,
 *   executor?: Function | { execute: Function },
 *   taskExecutor?: Function | { execute: Function },
 *   workerFactory?: Function | { createWorker: Function },
 *   workerScriptPath?: string,
 *   workerScript?: string,
 *   workerOptions?: Record<string, unknown>,
 *   now?: () => number,
 *   onDegraded?: (info: Record<string, any>) => void,
 *   onRecovered?: (info: Record<string, any>) => void,
 * }} [options]
 */
export function createL2WorkerSupervisor(options = {}) {
  const opts = asObject(options);
  const name = asText(opts.name).trim() || 'L2Worker';
  const timeoutMs = nonNegativeNumber(opts.timeoutMs, DEFAULTS.timeoutMs);
  const maxRestarts = nonNegativeInt(opts.maxRestarts, DEFAULTS.maxRestarts);
  const backoffMs = nonNegativeNumber(opts.backoffMs, DEFAULTS.backoffMs);
  const cooldownMs = nonNegativeNumber(
    opts.cooldownMs,
    backoffMs > 0 ? backoffMs : DEFAULTS.backoffMs,
  );
  const maxBackoffMs = nonNegativeNumber(
    opts.maxBackoffMs,
    Math.max(backoffMs * 8, DEFAULTS.maxBackoffMs),
  );
  const autoProbe = opts.autoProbe !== false;
  const nowInput = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const clock = () => {
    const value = Number(nowInput());
    return Number.isFinite(value) ? value : Date.now();
  };
  const workerOptions = asObject(opts.workerOptions);
  const workerScriptPath = asText(opts.workerScriptPath || opts.workerScript).trim();
  const onDegraded = typeof opts.onDegraded === 'function' ? opts.onDegraded : null;
  const onRecovered = typeof opts.onRecovered === 'function' ? opts.onRecovered : null;

  let executor = null;
  const executorInput = opts.executor !== undefined ? opts.executor : opts.taskExecutor;
  if (typeof executorInput === 'function') executor = executorInput;
  else if (executorInput && typeof executorInput.execute === 'function') {
    executor = executorInput.execute.bind(executorInput);
  }

  let workerFactory = null;
  const factoryInput = opts.workerFactory;
  if (typeof factoryInput === 'function') workerFactory = factoryInput;
  else if (factoryInput && typeof factoryInput.createWorker === 'function') {
    workerFactory = factoryInput.createWorker.bind(factoryInput);
  }

  const state = {
    phase: 'ready',
    worker: null,
    workerFlags: new WeakMap(),
    pending: new Map(),
    nextTaskId: 1,
    crashCount: 0,
    consecutiveCrashes: 0,
    restartCount: 0,
    timeoutCount: 0,
    consecutiveFailures: 0,
    recoveryCount: 0,
    lastError: '',
    lastErrorCode: '',
    degradedSince: 0,
    degradedUntil: 0,
    lastDegradedAt: 0,
    lastSuccessAt: 0,
    lastRecoveredAt: 0,
    createdAt: clock(),
    updatedAt: clock(),
    restartTimer: null,
    restartPromise: null,
    restartResolver: null,
    probeTimer: null,
    degradedNotified: false,
    disposed: false,
    runTail: Promise.resolve(),
  };
  let recoveryInFlight = null;

  function update(fields = {}) {
    Object.assign(state, fields);
    state.updatedAt = clock();
  }

  function clearRestartTimer() {
    if (state.restartTimer !== null) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
  }

  function clearProbeTimer() {
    if (state.probeTimer !== null) {
      clearTimeout(state.probeTimer);
      state.probeTimer = null;
    }
  }

  function scheduleTimer(fn, ms, unref = false) {
    const delay = Math.max(0, Math.trunc(Number(ms) || 0));
    const timer = setTimeout(() => {
      try {
        fn();
      } catch {
        /* a supervisor callback must never escape as an uncaught error */
      }
    }, delay);
    if (unref && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function finishRestartWaiters() {
    const resolve = state.restartResolver;
    state.restartResolver = null;
    state.restartPromise = null;
    if (typeof resolve === 'function') resolve();
  }

  function notify(callback, payload) {
    if (typeof callback !== 'function') return;
    try {
      callback(payload);
    } catch {
      /* observer failures never affect L2 supervision */
    }
  }

  function getHealthSnapshot() {
    const stamp = clock();
    const degraded = state.phase === 'degraded';
    const disposed = state.phase === 'disposed';
    return {
      name,
      tier: 'L2',
      status: disposed ? 'unavailable' : degraded ? 'degraded' : 'ready',
      state: state.phase,
      healthy: !degraded && !disposed,
      ready: state.phase === 'ready',
      degraded,
      disposing: false,
      disposed,
      mode: executor ? 'executor' : workerFactory ? 'worker-factory' : 'worker-thread',
      isolated: !executor,
      timeoutMs,
      maxRestarts,
      backoffMs,
      cooldownMs,
      consecutiveLimit: 1,
      concurrencyLimit: 1,
      crashCount: state.crashCount,
      consecutiveCrashes: state.consecutiveCrashes,
      restartCount: state.restartCount,
      timeoutCount: state.timeoutCount,
      consecutiveFailures: state.consecutiveFailures,
      recoveryCount: state.recoveryCount,
      lastError: state.lastError,
      lastErrorCode: state.lastErrorCode,
      degradedSince: degraded ? state.degradedSince : 0,
      degradedUntil: degraded ? state.degradedUntil : 0,
      circuitOpenUntil: degraded ? state.degradedUntil : 0,
      retryAfterMs: degraded ? Math.max(0, state.degradedUntil - stamp) : 0,
      lastDegradedAt: state.lastDegradedAt,
      lastSuccessAt: state.lastSuccessAt,
      lastRecoveredAt: state.lastRecoveredAt,
      workerActive: Boolean(state.worker),
      pendingTasks: state.pending.size,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  }

  function scheduleProbe() {
    clearProbeTimer();
    if (state.disposed || !autoProbe || state.phase !== 'degraded') return;
    const remaining = Math.max(0, state.degradedUntil - clock());
    state.probeTimer = scheduleTimer(
      () => {
        state.probeTimer = null;
        void attemptRecovery('probe');
      },
      remaining,
      true,
    );
  }

  function enterDegraded(code, message) {
    if (state.disposed) return;
    clearRestartTimer();
    clearProbeTimer();
    const stamp = clock();
    state.phase = 'degraded';
    state.lastError = message || state.lastError || code;
    state.lastErrorCode = code;
    state.degradedSince = stamp;
    state.lastDegradedAt = stamp;
    state.degradedUntil = stamp + cooldownMs;
    state.updatedAt = stamp;
    state.restartPromise = null;
    state.restartResolver = null;
    if (!state.degradedNotified) {
      state.degradedNotified = true;
      notify(onDegraded, { ...getHealthSnapshot(), code, reason: state.lastError });
    }
    scheduleProbe();
  }

  function scheduleRestart() {
    if (state.disposed || state.phase === 'degraded') return;
    clearRestartTimer();
    if (state.consecutiveCrashes > maxRestarts) {
      enterDegraded(L2_WORKER_CODES.CRASHED, state.lastError);
      return;
    }
    state.phase = 'restarting';
    state.restartCount += 1;
    state.updatedAt = clock();
    const attempt = Math.max(1, state.consecutiveCrashes);
    const delay = Math.min(
      maxBackoffMs > 0 ? maxBackoffMs : 0,
      Math.max(0, backoffMs) * 2 ** Math.min(30, attempt - 1),
    );
    if (state.restartPromise === null) {
      state.restartPromise = new Promise((resolve) => {
        state.restartResolver = resolve;
      });
    }
    state.restartTimer = scheduleTimer(() => {
      state.restartTimer = null;
      if (state.disposed) {
        state.phase = 'disposed';
        finishRestartWaiters();
        return;
      }
      if (state.phase !== 'restarting') {
        finishRestartWaiters();
        return;
      }
      state.phase = 'ready';
      state.updatedAt = clock();
      finishRestartWaiters();
    }, delay);
  }

  async function attemptRecovery(source = 'probe') {
    if (state.disposed) return false;
    if (state.phase !== 'degraded') return true;
    if (recoveryInFlight !== null) return recoveryInFlight;
    recoveryInFlight = (async () => {
      if (state.phase !== 'degraded') return true;
      try {
        if (!executor) await ensureWorker();
      } catch (error) {
        state.lastError = errorMessage(error);
        state.lastErrorCode = L2_WORKER_CODES.CRASHED;
        state.updatedAt = clock();
        state.degradedUntil = clock() + cooldownMs;
        scheduleProbe();
        return false;
      }
      if (state.disposed) return false;
      if (state.phase !== 'degraded') return true;
      clearProbeTimer();
      clearRestartTimer();
      const stamp = clock();
      state.phase = 'ready';
      state.consecutiveCrashes = 0;
      state.consecutiveFailures = 0;
      state.degradedUntil = 0;
      state.degradedSince = 0;
      state.lastError = '';
      state.lastErrorCode = '';
      state.lastRecoveredAt = stamp;
      state.recoveryCount += 1;
      state.degradedNotified = false;
      state.updatedAt = stamp;
      finishRestartWaiters();
      notify(onRecovered, { ...getHealthSnapshot(), recoveredBy: source });
      return true;
    })();
    try {
      return await recoveryInFlight;
    } finally {
      recoveryInFlight = null;
    }
  }

  function recordTimeout(message, usedTimeoutMs) {
    state.timeoutCount += 1;
    state.consecutiveFailures += 1;
    state.lastError = message;
    state.lastErrorCode = L2_WORKER_CODES.TIMEOUT;
    state.updatedAt = clock();
    if (state.phase !== 'degraded' && state.consecutiveFailures > maxRestarts) {
      enterDegraded(L2_WORKER_CODES.TIMEOUT, message);
    }
    void usedTimeoutMs;
  }

  function markSuccess() {
    const stamp = clock();
    state.consecutiveFailures = 0;
    state.consecutiveCrashes = 0;
    state.lastError = '';
    state.lastErrorCode = '';
    state.lastSuccessAt = stamp;
    state.updatedAt = stamp;
  }

  function terminateWorker(worker, { intentional = true } = {}) {
    if (!worker) return;
    const flags = state.workerFlags.get(worker);
    if (flags && intentional) flags.intentional = true;
    if (state.worker === worker) state.worker = null;
    try {
      if (typeof worker.terminate === 'function') {
        const result = worker.terminate();
        if (result && typeof result.then === 'function') result.catch(() => {});
      }
    } catch {
      /* already gone */
    }
  }

  function failPendingForWorker(worker, outcomeFactory) {
    for (const [id, entry] of Array.from(state.pending.entries())) {
      if (worker && entry.worker !== worker) continue;
      state.pending.delete(id);
      try {
        entry.finish(outcomeFactory(entry));
      } catch {
        /* entry already settled */
      }
    }
  }

  function handleWorkerCrash(worker, error, source, extra = {}) {
    if (state.disposed) return;
    const flags = worker ? state.workerFlags.get(worker) : null;
    if (flags) {
      if (flags.crashed || flags.intentional) {
        if (state.worker === worker) state.worker = null;
        return;
      }
      flags.crashed = true;
    }
    if (worker && state.worker !== worker) return;
    if (worker) state.worker = null;
    const message = errorMessage(error);
    state.crashCount += 1;
    state.consecutiveCrashes += 1;
    state.consecutiveFailures += 1;
    state.lastError = message;
    state.lastErrorCode = L2_WORKER_CODES.CRASHED;
    state.updatedAt = clock();
    const crashCount = state.crashCount;
    failPendingForWorker(worker, () =>
      failure(L2_WORKER_CODES.CRASHED, message, {
        supervisor: name,
        crashCount,
        source,
        ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      }),
    );
    if (worker) terminateWorker(worker, { intentional: true });
    if (state.consecutiveCrashes > maxRestarts) {
      enterDegraded(L2_WORKER_CODES.CRASHED, message);
    } else {
      scheduleRestart();
    }
  }

  function handleExecutorCrash(error, source) {
    if (state.disposed) {
      return failure(L2_WORKER_CODES.DISPOSED, 'L2 worker supervisor is disposed', {
        retryable: false,
        supervisor: name,
      });
    }
    const message = errorMessage(error);
    state.crashCount += 1;
    state.consecutiveCrashes += 1;
    state.consecutiveFailures += 1;
    state.lastError = message;
    state.lastErrorCode = L2_WORKER_CODES.CRASHED;
    state.updatedAt = clock();
    const crashCount = state.crashCount;
    if (state.consecutiveCrashes > maxRestarts) {
      enterDegraded(L2_WORKER_CODES.CRASHED, message);
    } else {
      scheduleRestart();
    }
    const causeCode =
      error && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined;
    return failure(L2_WORKER_CODES.CRASHED, message, {
      supervisor: name,
      crashCount,
      source,
      ...(causeCode !== undefined ? { causeCode } : {}),
    });
  }

  function attachWorker(worker) {
    state.workerFlags.set(worker, { intentional: false, crashed: false });
    attachEvent(worker, 'message', (payload) => {
      const data =
        payload && typeof payload === 'object' && payload.type === undefined && payload.data
          ? payload.data
          : payload;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ready') return;
      if (data.type !== 'result') return;
      const entry = state.pending.get(data.id);
      if (!entry || entry.worker !== worker) return;
      state.pending.delete(data.id);
      if (data.ok === true) {
        markSuccess();
        entry.finish({
          ok: true,
          result: data.value,
          value: data.value,
          supervisor: name,
          durationMs: Math.max(0, clock() - entry.startedAt),
        });
      } else {
        const detail = data.error && typeof data.error === 'object' ? data.error : {};
        const code = asText(detail.code) || L2_WORKER_CODES.TASK_FAILED;
        entry.finish({
          ok: false,
          degraded: false,
          code,
          retryable: false,
          message: asText(detail.message) || 'L2 worker task failed',
          supervisor: name,
          error: detail,
        });
      }
    });
    attachEvent(worker, 'error', (error) => {
      handleWorkerCrash(worker, error, 'worker-error');
    });
    attachEvent(worker, 'exit', (payload) => {
      const flags = state.workerFlags.get(worker);
      if (flags && (flags.intentional || flags.crashed)) {
        if (state.worker === worker) state.worker = null;
        return;
      }
      let code = 0;
      let signal = null;
      if (typeof payload === 'number') {
        code = payload;
      } else if (payload && typeof payload === 'object') {
        if (typeof payload.code === 'number') code = payload.code;
        else if (payload.code === null || payload.code === undefined) code = 0;
        else code = Number(payload.code);
        if (typeof payload.signal === 'string') signal = payload.signal;
      }
      if (!Number.isFinite(code)) code = -1;
      const hasPending = Array.from(state.pending.values()).some(
        (entry) => entry.worker === worker,
      );
      if (code !== 0 || hasPending) {
        handleWorkerCrash(
          worker,
          new Error(
            `L2 worker exited unexpectedly (code=${code}${signal ? `, signal=${signal}` : ''})`,
          ),
          'worker-exit',
          { exitCode: code },
        );
      } else if (state.worker === worker) {
        state.worker = null;
      }
    });
  }

  async function ensureWorker() {
    if (state.disposed) throw new Error('L2 worker supervisor is disposed');
    if (state.worker) return state.worker;
    let instance;
    if (workerFactory) {
      instance = workerFactory({ name, supervisor: api });
      if (instance && typeof instance.then === 'function') instance = await instance;
    } else if (workerScriptPath !== '') {
      instance = new Worker(path.resolve(workerScriptPath));
    } else {
      instance = new Worker(INLINE_WORKER_SOURCE, { eval: true, ...workerOptions });
    }
    if (instance === null || typeof instance !== 'object' || typeof instance.postMessage !== 'function') {
      throw new Error('L2 worker factory returned an invalid worker');
    }
    if (state.disposed) {
      try {
        if (typeof instance.terminate === 'function') {
          const result = instance.terminate();
          if (result && typeof result.then === 'function') result.catch(() => {});
        }
      } catch {
        /* ignore */
      }
      throw new Error('L2 worker supervisor is disposed');
    }
    state.worker = instance;
    state.updatedAt = clock();
    attachWorker(instance);
    return instance;
  }

  async function executeWithExecutor(task, context, effectiveTimeout, startedAt, controller) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(outcome);
      };
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (settled) return;
          const message = `L2 task exceeded the ${effectiveTimeout} ms timeout`;
          try {
            controller.abort(new Error(L2_WORKER_CODES.TIMEOUT));
          } catch {
            /* ignore */
          }
          recordTimeout(message, effectiveTimeout);
          finish(
            failure(L2_WORKER_CODES.TIMEOUT, message, {
              supervisor: name,
              timeoutMs: effectiveTimeout,
              durationMs: Math.max(0, clock() - startedAt),
            }),
          );
        }, effectiveTimeout);
      }
      let returned;
      try {
        returned = executor(task, context);
      } catch (error) {
        finish(handleExecutorCrash(error, 'executor-throw'));
        return;
      }
      Promise.resolve(returned).then(
        (value) => {
          if (settled) return;
          markSuccess();
          finish({
            ok: true,
            result: value,
            value,
            supervisor: name,
            durationMs: Math.max(0, clock() - startedAt),
          });
        },
        (error) => {
          if (settled) return;
          finish(handleExecutorCrash(error, 'executor-reject'));
        },
      );
    });
  }

  async function executeWithWorker(task, args, effectiveTimeout, startedAt, controller) {
    let worker;
    try {
      worker = await ensureWorker();
    } catch (error) {
      const message = errorMessage(error);
      state.crashCount += 1;
      state.consecutiveCrashes += 1;
      state.consecutiveFailures += 1;
      state.lastError = message;
      state.lastErrorCode = L2_WORKER_CODES.CRASHED;
      state.updatedAt = clock();
      const crashCount = state.crashCount;
      if (state.consecutiveCrashes > maxRestarts) {
        enterDegraded(L2_WORKER_CODES.CRASHED, message);
      } else {
        scheduleRestart();
      }
      return failure(L2_WORKER_CODES.CRASHED, message, {
        supervisor: name,
        crashCount,
        source: 'worker-create',
      });
    }
    const descriptor = buildTaskDescriptor(task, args);
    if (!descriptor.ok) {
      return {
        ok: false,
        degraded: false,
        code: L2_WORKER_CODES.INVALID_TASK,
        retryable: false,
        message: descriptor.message,
        supervisor: name,
      };
    }
    return new Promise((resolve) => {
      const id = state.nextTaskId;
      state.nextTaskId += 1;
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        state.pending.delete(id);
        resolve(outcome);
      };
      state.pending.set(id, { id, worker, startedAt, finish });
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (settled) return;
          const message = `L2 task exceeded the ${effectiveTimeout} ms timeout`;
          try {
            controller.abort(new Error(L2_WORKER_CODES.TIMEOUT));
          } catch {
            /* ignore */
          }
          recordTimeout(message, effectiveTimeout);
          if (state.worker === worker) terminateWorker(worker, { intentional: true });
          finish(
            failure(L2_WORKER_CODES.TIMEOUT, message, {
              supervisor: name,
              timeoutMs: effectiveTimeout,
              durationMs: Math.max(0, clock() - startedAt),
            }),
          );
        }, effectiveTimeout);
      }
      try {
        worker.postMessage({ type: 'task', id, task: descriptor.task });
      } catch (error) {
        handleWorkerCrash(worker, error, 'post-message');
        if (!settled) {
          finish(
            failure(L2_WORKER_CODES.CRASHED, errorMessage(error), {
              supervisor: name,
              crashCount: state.crashCount,
              source: 'post-message',
            }),
          );
        }
      }
    });
  }

  async function executeSerialized(task, optionsOrArgs) {
    const runOpts = Array.isArray(optionsOrArgs) ? { args: optionsOrArgs } : asObject(optionsOrArgs);
    const effectiveTimeout = nonNegativeNumber(runOpts.timeoutMs, timeoutMs);
    const args = normalizeArgs(runOpts.args);
    const controller = new AbortController();
    const context = {
      name,
      args,
      signal: controller.signal,
      timeoutMs: effectiveTimeout,
      supervisor: api,
    };
    const startedAt = clock();
    if (executor) return executeWithExecutor(task, context, effectiveTimeout, startedAt, controller);
    return executeWithWorker(task, args, effectiveTimeout, startedAt, controller);
  }

  async function run(task, optionsOrArgs = {}) {
    if (state.disposed) {
      return failure(L2_WORKER_CODES.DISPOSED, 'L2 worker supervisor is disposed', {
        retryable: false,
        supervisor: name,
      });
    }
    const previous = state.runTail;
    let release;
    state.runTail = new Promise((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      if (state.disposed) {
        return failure(L2_WORKER_CODES.DISPOSED, 'L2 worker supervisor is disposed', {
          retryable: false,
          supervisor: name,
        });
      }
      let guard = 0;
      while (guard < 100) {
        guard += 1;
        if (state.disposed) {
          return failure(L2_WORKER_CODES.DISPOSED, 'L2 worker supervisor is disposed', {
            retryable: false,
            supervisor: name,
          });
        }
        if (state.phase === 'ready') break;
        if (state.phase === 'restarting') {
          if (state.restartPromise !== null) await state.restartPromise;
          continue;
        }
        if (state.phase === 'degraded') {
          if (clock() < state.degradedUntil) {
            return failure(
              L2_WORKER_CODES.DEGRADED,
              state.lastError || 'L2 worker is in degraded cooldown',
              {
                supervisor: name,
                retryAfterMs: Math.max(0, state.degradedUntil - clock()),
                degradedUntil: state.degradedUntil,
                lastErrorCode: state.lastErrorCode || null,
              },
            );
          }
          const recovered = await attemptRecovery('run');
          if (!recovered) {
            return failure(
              L2_WORKER_CODES.DEGRADED,
              state.lastError || 'L2 worker recovery failed',
              {
                supervisor: name,
                retryAfterMs: Math.max(0, state.degradedUntil - clock()),
                degradedUntil: state.degradedUntil,
                lastErrorCode: state.lastErrorCode || null,
              },
            );
          }
          continue;
        }
        break;
      }
      if (state.phase !== 'ready') {
        return failure(L2_WORKER_CODES.DEGRADED, state.lastError || 'L2 worker is unavailable', {
          supervisor: name,
          retryAfterMs: Math.max(0, state.degradedUntil - clock()),
        });
      }
      return await executeSerialized(task, optionsOrArgs);
    } finally {
      release();
    }
  }

  function recordFailure(errorOrCode, options2 = {}) {
    if (state.disposed) return getHealthSnapshot();
    const extra = asObject(options2);
    const info = normalizeFailureInput(errorOrCode);
    const stamp = clock();
    state.consecutiveFailures += 1;
    state.lastError = info.message;
    state.lastErrorCode = info.code;
    state.updatedAt = stamp;
    if (state.phase === 'degraded') {
      if (stamp >= state.degradedUntil) {
        state.degradedUntil = stamp + cooldownMs;
        scheduleProbe();
      }
      return getHealthSnapshot();
    }
    if (extra.circuitOpen === true || state.consecutiveFailures > maxRestarts) {
      enterDegraded(info.code, info.message);
    }
    return getHealthSnapshot();
  }

  function recordSuccess() {
    if (state.disposed) return getHealthSnapshot();
    const wasDegraded = state.phase === 'degraded';
    const stamp = clock();
    state.consecutiveFailures = 0;
    state.consecutiveCrashes = 0;
    state.lastError = '';
    state.lastErrorCode = '';
    state.lastSuccessAt = stamp;
    state.updatedAt = stamp;
    if (wasDegraded) {
      clearProbeTimer();
      clearRestartTimer();
      state.phase = 'ready';
      state.degradedUntil = 0;
      state.degradedSince = 0;
      state.degradedNotified = false;
      state.lastRecoveredAt = stamp;
      state.recoveryCount += 1;
      finishRestartWaiters();
      notify(onRecovered, { ...getHealthSnapshot(), recoveredBy: 'external' });
    }
    return getHealthSnapshot();
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    state.phase = 'disposed';
    state.updatedAt = clock();
    clearRestartTimer();
    clearProbeTimer();
    finishRestartWaiters();
    const pending = Array.from(state.pending.values());
    state.pending.clear();
    for (const entry of pending) {
      try {
        entry.finish(
          failure(L2_WORKER_CODES.DISPOSED, 'L2 worker supervisor is disposed', {
            retryable: false,
            supervisor: name,
          }),
        );
      } catch {
        /* ignore */
      }
    }
    if (state.worker) terminateWorker(state.worker, { intentional: true });
    state.worker = null;
    state.updatedAt = clock();
  }

  const api = {
    name,
    run,
    execute: run,
    runTask: run,
    getHealthSnapshot,
    healthSnapshot: getHealthSnapshot,
    recordFailure,
    recordSuccess,
    recoverNow: () => attemptRecovery('manual'),
    dispose,
    close: dispose,
    shutdown: dispose,
  };

  return api;
}

/**
 * Module-level convenience accessor: read the health snapshot of any
 * supervisor instance (returns null for non-supervisor inputs).
 *
 * @param {{ getHealthSnapshot?: Function } | null | undefined} supervisor
 */
export function getHealthSnapshot(supervisor) {
  if (!supervisor || typeof supervisor.getHealthSnapshot !== 'function') return null;
  try {
    return supervisor.getHealthSnapshot();
  } catch {
    return null;
  }
}

export default {
  L2_WORKER_CODES,
  createL2WorkerSupervisor,
  getHealthSnapshot,
};
