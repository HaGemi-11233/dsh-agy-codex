/**
 * P0-D / P0-E / P0-F 全链路接线回归（Wave 2 / C6）。
 *
 * 门禁覆盖：
 *   1. `/bridge/wait` 透出 `waitStatus / taskStatus / requestedWaitMs /
 *      effectiveWaitMs / clamped / clampReason`，且旧字段（`status`、`running`、
 *      `timedOut`、`stalled`、`replyReceived`）一个不少；
 *   2. `peer/consult {async:true}` → `status` → 短 `wait`（timeout + still running，
 *      **不取消**）→ 收口 `completed` + `result.md`；
 *   3. 请求幂等复用、409 `IDEMPOTENCY_CONFLICT`、409 `SESSION_BUSY`；
 *   4. `peer/<p>/cancel` 取消任务并释放会话锁；
 *   5. `dsh-tools` 的 `agy_run({async:true})` → `agy_status` → `agy_wait` →
 *      `agy_cancel` 全链路；
 *   6. 双端 MCP 工具表与路由域（`consult`，不落 `read`/`exec`）；
 *   7. #2 `waiting_for_user` 经 `/bridge/wait` 原样透出、批量 urgent 早醒且
 *      `taskStatus=waiting_input`（不误判 completed/timeout/stalled）。
 *
 * 纪律：**不 spawn 任何真实子进程**；每个用例在 `fs.mkdtempSync` 的独立目录里
 * 启动自己的桥（独立 `jobsRoot`），`after` 统一 close + 清理。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import {
  ACTIVE_TASK_STATUSES,
  TASK_STATUSES,
  WAIT_STATUSES,
} from '../dsh-plugin/lib/core/wait-contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(ROOT, 'dsh-plugin');
const AGY_CLIENT = path.join(ROOT, 'clients', 'agy-plugin', 'bin', 'tri-agy-mcp.mjs');
const CODEX_CLIENT = path.join(ROOT, 'clients', 'codex-plugin', 'bin', 'tri-codex-mcp.mjs');

const MIN_WAIT_MS = 1_000;
const DEFAULT_CALLER_SESSION_ID = 'p0ef-async-lifecycle-caller';

/* ------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------ */

/** @type {object[]} */
const harnesses = [];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * A controllable peer driver: every turn stays pending until the test settles it,
 * which is what makes "wait times out without cancelling" observable.
 */
function makePeerDriver(provider) {
  const calls = [];
  const pending = [];

  const startTurn = (action, options) => {
    calls.push({ action, options });
    return new Promise((resolve, reject) => {
      const entry = { action, options, resolve, reject };
      pending.push(entry);
      const signal = options && options.signal;
      if (!signal || typeof signal.addEventListener !== 'function') return;
      const onAbort = () => {
        const index = pending.indexOf(entry);
        if (index >= 0) pending.splice(index, 1);
        const error = new Error('aborted by cancel');
        error.code = 'CANCELLED';
        reject(error);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  return {
    calls,
    pending,
    async probe() {
      return { available: true, provider, binPath: `/fake/${provider}`, version: '9.9.9' };
    },
    consult(options) {
      return startTurn('consult', options);
    },
    review(options) {
      return startTurn('review', options);
    },
    getConsultJob(jobId) {
      return { ok: false, code: 'JOB_NOT_FOUND', error: `unknown consult job: ${jobId}` };
    },
    /** Settle the oldest pending turn as a success. */
    release(text) {
      const entry = pending.shift();
      if (!entry) throw new Error(`no pending ${provider} turn to release`);
      entry.resolve({ ok: true, provider, action: entry.action, text: `${text} (${provider})` });
      return entry;
    },
  };
}

/** One isolated bridge per test: own sandbox, own jobsRoot, own fake drivers. */
async function startHarness() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p0ef-lifecycle-'));
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const agy = makePeerDriver('agy');
  const codex = makePeerDriver('codex');
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver: agy,
    codexDriver: codex,
  });

  const discovery = {
    agy: readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json')),
    codex: readJson(path.join(sandbox, 'discovery', 'dsh-codex-client.json')),
  };

  // Run tools fail closed unless the workspace is registered on the store, so the
  // harness registers it exactly like a real host would.
  server.store.registerWorkspace(workspace);

  const post = async (route, secret, body) => {
    const payload = body && typeof body === 'object' ? body : {};
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${secret}` };
    // R4 requires a caller identity on exec/session/peer routes. Default it in
    // the trusted header so strict body schemas stay untouched; an explicit
    // body callerSessionId still wins for isolation/ownership tests.
    if (!Object.prototype.hasOwnProperty.call(payload, 'callerSessionId')) {
      headers['x-bridge-caller-session'] = DEFAULT_CALLER_SESSION_ID;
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

  const harness = { sandbox, workspace, agy, codex, server, discovery, post };
  harnesses.push(harness);
  return harness;
}

after(async () => {
  for (const harness of harnesses.reverse()) {
    try {
      await harness.server.close();
    } catch {
      /* a closed bridge is not a failure */
    }
    fs.rmSync(harness.sandbox, { recursive: true, force: true });
  }
  harnesses.length = 0;
});

/* ------------------------------------------------------------------ *
 * 1. P0-D：/bridge/wait 的统一状态与预算透出
 * ------------------------------------------------------------------ */

test('dialogue list and search require a workspace unless allowed is explicitly selected', async () => {
  const h = await startHarness();
  for (const action of ['list', 'search']) {
    const route = '/bridge/dialogue-library/' + action;
    const call = (params) => h.post(route, h.discovery.agy.readSecret, { query: 'test', ...params });
    const missing = await call({});
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.json.code, 'WORKSPACE_UNKNOWN');
    assert.equal((await call({ currentWorkspace: h.workspace })).status, 200);
    assert.equal((await call({ scope: 'allowed' })).status, 200);
  }
});

test('/bridge/wait 透出统一 waitStatus/taskStatus 与预算字段，旧字段全部保留', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.readSecret;

  // 未回答的提问：等待必然超时，但这不是错误。
  const ask = await h.post('/bridge/ask', secret, { question: 'still open?' });
  assert.equal(ask.status, 200);
  const askId = ask.json.askId;
  assert.equal(typeof askId, 'string');

  const timedOut = await h.post('/bridge/wait', secret, { askId, timeoutMs: 500 });
  assert.equal(timedOut.status, 200);
  const wait = timedOut.json;

  for (const field of ['status', 'running', 'timedOut', 'stalled', 'replyReceived']) {
    assert.ok(Object.prototype.hasOwnProperty.call(wait, field), `legacy field ${field} must stay`);
  }
  for (const field of ['waitStatus', 'taskStatus', 'requestedWaitMs', 'effectiveWaitMs', 'clamped', 'clampReason']) {
    assert.ok(Object.prototype.hasOwnProperty.call(wait, field), `P0-D field ${field} must be surfaced`);
  }

  assert.ok(WAIT_STATUSES.includes(wait.waitStatus), `unknown waitStatus: ${wait.waitStatus}`);
  assert.ok(TASK_STATUSES.includes(wait.taskStatus), `unknown taskStatus: ${wait.taskStatus}`);
  assert.equal(wait.waitStatus, 'timeout');
  assert.equal(wait.taskStatus, 'timed_out');
  assert.equal(wait.timedOut, true, 'legacy timedOut must keep its meaning');
  assert.equal(wait.replyReceived, false);

  // timeoutMs 500 被 min-wait 地板抬到 1000ms：预算字段必须如实反映这次抬升。
  assert.equal(wait.requestedWaitMs, 500);
  assert.equal(wait.effectiveWaitMs, MIN_WAIT_MS);
  assert.equal(wait.clamped, true);
  assert.equal(wait.clampReason, 'min_wait_floor');

  // 已答复的提问：立即收口为 completed，且预算不再被钳制。
  const second = await h.post('/bridge/ask', secret, { question: 'answered?' });
  const secondId = second.json.askId;
  const reply = await h.post('/bridge/ask', secret, { askId: secondId, reply: 'yes' });
  assert.equal(reply.status, 200);

  const settled = await h.post('/bridge/wait', secret, { askId: secondId, timeoutMs: 60_000 });
  assert.equal(settled.status, 200);
  assert.equal(settled.json.waitStatus, 'completed');
  assert.equal(settled.json.taskStatus, 'completed');
  assert.equal(settled.json.requestedWaitMs, 60_000);
  assert.equal(settled.json.effectiveWaitMs, 60_000);
  assert.equal(settled.json.clamped, false);
  assert.equal(settled.json.clampReason, '');

  // wait-batch 用同一套字段（聚合 + 逐目标）。只放已答复的目标：共享截止时间
  // 是"最多等多久"，未答复的 ask 会把整批拖满预算。
  const third = await h.post('/bridge/ask', secret, { question: 'third?' });
  const thirdId = third.json.askId;
  assert.equal((await h.post('/bridge/ask', secret, { askId: thirdId, reply: 'sure' })).status, 200);

  const batch = await h.post('/bridge/wait-batch', secret, {
    targets: [{ askId: secondId }, { askId: thirdId }],
    timeoutMs: 60_000,
  });
  assert.equal(batch.status, 200);
  assert.ok(WAIT_STATUSES.includes(batch.json.waitStatus));
  assert.ok(TASK_STATUSES.includes(batch.json.taskStatus));
  assert.equal(batch.json.waitStatus, 'completed');
  assert.equal(batch.json.requestedWaitMs, 60_000);
  assert.equal(batch.json.clamped, false);
  assert.ok(Array.isArray(batch.json.results));
  for (const item of batch.json.results) {
    assert.ok(WAIT_STATUSES.includes(item.waitStatus), 'per-target waitStatus must be surfaced');
    assert.ok(TASK_STATUSES.includes(item.taskStatus), 'per-target taskStatus must be surfaced');
  }
  // 旧字段仍在；`waitingForUser` 是 #2 新增的独立分桶（提问既不是完成也不是超时）。
  assert.deepEqual(
    Object.keys(batch.json.summary).sort(),
    ['failed', 'replyReceived', 'stalled', 'stillRunning', 'timeout', 'total', 'waitingForUser'],
  );
});

/* ------------------------------------------------------------------ *
 * 2. P0-E：codex 异步问诊全链路
 * ------------------------------------------------------------------ */

test('codex consult async → status → 短 wait(timeout, 不取消) → wait 收口 completed + result.md', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.consultSecret;

  const submitted = await h.post('/bridge/peer/codex/consult', secret, {
    async: true,
    requestId: 'codex-async-1',
    cwd: h.workspace,
    prompt: 'inspect the diff',
  });
  assert.equal(submitted.status, 200, submitted.text);
  const handle = submitted.json;
  assert.equal(handle.ok, true);
  assert.equal(handle.async, true);
  assert.equal(typeof handle.jobId, 'string');
  assert.ok(handle.jobId.length > 0);
  assert.equal(handle.requestId, 'codex-async-1');
  assert.equal(handle.reused, false);
  assert.ok(ACTIVE_TASK_STATUSES.includes(handle.taskStatus), `unexpected taskStatus ${handle.taskStatus}`);
  assert.ok(TASK_STATUSES.includes(handle.taskStatus));
  assert.ok(handle.job && handle.job.jobId === handle.jobId, 'the handle must carry the job snapshot');

  // 零跳数 / 只读锁必须照样生效，只是生命周期换了地方。
  assert.equal(h.codex.calls.length, 1);
  assert.equal(h.codex.calls[0].options.sandboxMode, 'read-only');
  assert.equal(h.codex.calls[0].options.approvalPolicy, 'never');
  assert.equal(h.codex.calls[0].options.hopDepth, undefined);

  const status = await h.post('/bridge/peer/codex/status', secret, { jobId: handle.jobId });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.jobId, handle.jobId);
  assert.equal(status.json.taskStatus, 'running');
  assert.equal(status.json.waitStatus, 'still_running');
  assert.ok(TASK_STATUSES.includes(status.json.taskStatus));

  // 短等待：waitStatus=timeout、taskStatus=running，且**绝不取消**任务。
  const shortWait = await h.post('/bridge/peer/codex/wait', secret, {
    jobId: handle.jobId,
    timeoutMs: 100,
  });
  assert.equal(shortWait.status, 200, shortWait.text);
  assert.equal(shortWait.json.waitStatus, 'timeout');
  assert.equal(shortWait.json.taskStatus, 'running');
  assert.equal(shortWait.json.isNormalTimeout, true);
  assert.equal(shortWait.json.requestedWaitMs, 100);
  assert.equal(shortWait.json.effectiveWaitMs, MIN_WAIT_MS);
  assert.equal(shortWait.json.clamped, true);
  assert.equal(shortWait.json.clampReason, 'min_wait_floor');

  const afterTimeout = await h.post('/bridge/peer/codex/status', secret, { jobId: handle.jobId });
  assert.equal(afterTimeout.json.taskStatus, 'running', 'a wait timeout must not cancel the job');

  // 放行 provider turn → 再 wait 必须收口 completed 并落 result.md。
  h.codex.release('answer body');
  const done = await h.post('/bridge/peer/codex/wait', secret, {
    jobId: handle.jobId,
    timeoutMs: 10_000,
  });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.waitStatus, 'completed');
  assert.equal(done.json.taskStatus, 'completed');
  assert.equal(done.json.clamped, false);

  const resultPath = done.json.resultPath;
  assert.equal(typeof resultPath, 'string');
  assert.ok(fs.existsSync(resultPath), `result.md must exist: ${resultPath}`);
  assert.match(fs.readFileSync(resultPath, 'utf8'), /answer body/);
  assert.ok(fs.existsSync(path.join(h.sandbox, 'jobs', handle.jobId, 'task.md')), 'task.md must be persisted');

  // 终态之后 status 也必须一致，且 wait 立即返回。
  const finished = await h.post('/bridge/peer/codex/status', secret, { jobId: handle.jobId });
  assert.equal(finished.json.taskStatus, 'completed');
  assert.equal(finished.json.waitStatus, 'completed');
});

/* ------------------------------------------------------------------ *
 * 3. P0-F：幂等复用与 409
 * ------------------------------------------------------------------ */

test('同一 requestId 复用同一 Job；不同请求 409 IDEMPOTENCY_CONFLICT；并发会话 409 SESSION_BUSY', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.consultSecret;
  const submit = (body) => h.post('/bridge/peer/codex/consult', secret, body);

  const first = await submit({ async: true, requestId: 'idem-1', cwd: h.workspace, prompt: 'same input' });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.reused, false);

  const again = await submit({ async: true, requestId: 'idem-1', cwd: h.workspace, prompt: 'same input' });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.reused, true);
  assert.equal(again.json.jobId, first.json.jobId);
  assert.equal(h.codex.calls.length, 1, 'a reused requestId must never spend a second turn');

  const conflict = await submit({ async: true, requestId: 'idem-1', cwd: h.workspace, prompt: 'different input' });
  assert.equal(conflict.status, 409, conflict.text);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(conflict.json.requestId, 'idem-1');
  assert.equal(h.codex.calls.length, 1);

  // 逻辑会话锁：同一 sessionKey 只允许一个非终态 Job。
  const locked = await submit({ async: true, requestId: 'lock-1', sessionKey: 'sk-1', cwd: h.workspace, prompt: 'first' });
  assert.equal(locked.status, 200, locked.text);

  const busy = await submit({ async: true, requestId: 'lock-2', sessionKey: 'sk-1', cwd: h.workspace, prompt: 'second' });
  assert.equal(busy.status, 409, busy.text);
  assert.equal(busy.json.ok, false);
  assert.equal(busy.json.code, 'SESSION_BUSY');
  assert.equal(busy.json.sessionKey, 'sk-1');
  assert.equal(busy.json.busyJobId, locked.json.jobId);
});

/* ------------------------------------------------------------------ *
 * 4. P0-F：取消并释放锁
 * ------------------------------------------------------------------ */

test('peer/<p>/cancel 取消任务、收口 cancelled 并释放会话锁', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.consultSecret;

  const agy = await h.post('/bridge/peer/agy/consult', secret, {
    async: true,
    requestId: 'cancel-agy-1',
    sessionKey: 'sk-agy',
    cwd: h.workspace,
    prompt: 'long running agy turn',
  });
  assert.equal(agy.status, 200, agy.text);
  assert.equal(h.agy.calls.length, 1);

  const cancelled = await h.post('/bridge/peer/agy/cancel', secret, {
    jobId: agy.json.jobId,
    reason: 'test cancel',
  });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.ok, true);
  assert.equal(cancelled.json.alreadyTerminal, false);
  assert.equal(cancelled.json.taskStatus, 'cancelled');
  assert.equal(cancelled.json.waitStatus, 'interrupted');

  const afterCancel = await h.post('/bridge/peer/agy/status', secret, { jobId: agy.json.jobId });
  assert.equal(afterCancel.json.taskStatus, 'cancelled');

  // 锁已释放：同一 sessionKey 可以立刻再提交。
  const reused = await h.post('/bridge/peer/agy/consult', secret, {
    async: true,
    requestId: 'cancel-agy-2',
    sessionKey: 'sk-agy',
    cwd: h.workspace,
    prompt: 'second agy turn',
  });
  assert.equal(reused.status, 200, `session lock must be released after cancel: ${reused.text}`);

  // codex 侧同构。
  const codex = await h.post('/bridge/peer/codex/consult', secret, { async: true, cwd: h.workspace, prompt: 'codex turn' });
  assert.equal(codex.status, 200, codex.text);
  const codexCancelled = await h.post('/bridge/peer/codex/cancel', secret, { jobId: codex.json.jobId });
  assert.equal(codexCancelled.status, 200, codexCancelled.text);
  assert.equal(codexCancelled.json.taskStatus, 'cancelled');

  const waitAfterCancel = await h.post('/bridge/peer/codex/wait', secret, { jobId: codex.json.jobId, timeoutMs: 5_000 });
  assert.equal(waitAfterCancel.status, 200, waitAfterCancel.text);
  assert.equal(waitAfterCancel.json.waitStatus, 'interrupted');
  assert.equal(waitAfterCancel.json.taskStatus, 'cancelled');

  // 未知 jobId：404，而不是伪造成功。
  const missing = await h.post('/bridge/peer/agy/cancel', secret, { jobId: 'agj_missing_0001' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.code, 'JOB_NOT_FOUND');
});

/* ------------------------------------------------------------------ *
 * 5. P0-E：dsh-tools 的 agy_run 异步全链路
 * ------------------------------------------------------------------ */

test('dsh-tools: agy_run({async}) → agy_status → agy_wait → agy_cancel', async () => {
  const h = await startHarness();

  /** @type {Map<string, object>} */
  const registered = new Map();
  const ctx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition);
      },
    },
  };

  const mount = await registerUnifiedDshTools(ctx, {
    serverHandle: h.server,
    probes: {
      agy: { available: true, provider: 'agy', binPath: '/fake/agy', version: '9.9.9' },
      codex: { available: true, provider: 'codex', binPath: '/fake/codex', version: '9.9.9' },
    },
  });
  assert.equal(mount.ok, true);
  for (const name of ['agy_run', 'agy_status', 'agy_wait', 'agy_cancel', 'codex_run', 'codex_status', 'codex_wait', 'codex_cancel']) {
    assert.ok(registered.has(name), `${name} must be mounted`);
    assert.ok(mount.registered.includes(name), `${name} must be reported as registered`);
  }

  const run = await registered.get('agy_run').handler({
    async: true,
    requestId: 'tools-agy-1',
    prompt: 'host controlled turn',
    cwd: h.workspace,
    timeoutSec: 30,
  });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.async, true);
  assert.equal(typeof run.jobId, 'string');
  assert.equal(run.requestId, 'tools-agy-1');
  assert.ok(TASK_STATUSES.includes(run.taskStatus), `unexpected taskStatus ${run.taskStatus}`);

  const status = await registered.get('agy_status').handler({ jobId: run.jobId });
  assert.equal(status.ok, true);
  assert.equal(status.jobId, run.jobId);
  assert.equal(status.taskStatus, 'running');
  assert.equal(status.waitStatus, 'still_running');

  const shortWait = await registered.get('agy_wait').handler({ jobId: run.jobId, timeoutMs: 50 });
  assert.equal(shortWait.ok, true);
  assert.equal(shortWait.waitStatus, 'timeout');
  assert.equal(shortWait.taskStatus, 'running');
  assert.equal(shortWait.requestedWaitMs, 50);
  assert.equal(shortWait.effectiveWaitMs, MIN_WAIT_MS);
  assert.equal(shortWait.clamped, true);
  assert.equal(shortWait.clampReason, 'min_wait_floor');

  const cancel = await registered.get('agy_cancel').handler({ jobId: run.jobId, reason: 'tools cancel' });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.taskStatus, 'cancelled');
  assert.equal(cancel.waitStatus, 'interrupted');

  const settledWait = await registered.get('agy_wait').handler({ jobId: run.jobId, timeoutMs: 5_000 });
  assert.equal(settledWait.ok, true);
  assert.equal(settledWait.waitStatus, 'interrupted');
  assert.equal(settledWait.taskStatus, 'cancelled');
  assert.equal(settledWait.clamped, false);

  // 同步路径零破坏：不传 async 仍然是阻塞式调用。
  const sync = await (async () => {
    const pendingCall = registered.get('agy_run').handler({ prompt: 'sync turn', cwd: h.workspace });
    h.agy.release('sync answer');
    return pendingCall;
  })();
  assert.equal(sync.ok, true);
  assert.match(String(sync.text), /sync answer/);
  assert.equal(sync.async, undefined, 'the sync path must not grow an async flag');

  // 未知 jobId 仍然是结构化失败。
  const missing = await registered.get('agy_status').handler({ jobId: 'agj_missing_0002' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'JOB_NOT_FOUND');
});

/* ------------------------------------------------------------------ *
 * 6. 双端 MCP 工具表与 consult 域映射
 * ------------------------------------------------------------------ */

test('AGY / Codex MCP 工具表新增 status/wait/cancel 且全部落在 consult 域', async () => {
  const agySource = fs.readFileSync(AGY_CLIENT, 'utf8');
  const codexSource = fs.readFileSync(CODEX_CLIENT, 'utf8');

  // --- AGY 侧（调用 codex 路由）：ROUTES 表是唯一事实来源 ---
  const agyRoutes = new Map();
  const routesStart = agySource.indexOf('const ROUTES = Object.freeze({');
  const routesEnd = agySource.indexOf('});', routesStart);
  assert.ok(routesStart > 0 && routesEnd > routesStart, 'the AGY client must keep an explicit ROUTES table');
  const routesBlock = agySource.slice(routesStart, routesEnd);
  for (const match of routesBlock.matchAll(/(\w+):\s*\{\s*scope:\s*'(\w+)',\s*method:\s*'(\w+)',\s*path:\s*'([^']+)'\s*\}/g)) {
    agyRoutes.set(match[1], { scope: match[2], method: match[3], path: match[4] });
  }

  assert.deepEqual(
    ['codex_status', 'codex_wait', 'codex_cancel'].map((name) => agyRoutes.get(name)?.path),
    ['/bridge/peer/codex/status', '/bridge/peer/codex/wait', '/bridge/peer/codex/cancel'],
  );
  for (const name of ['codex_status', 'codex_wait', 'codex_cancel']) {
    assert.equal(agyRoutes.get(name).scope, 'consult', `${name} must ride the consult secret`);
    assert.equal(agyRoutes.get(name).method, 'POST');
  }
  for (const name of ['codex_consult', 'codex_review', 'codex_status', 'codex_wait', 'codex_cancel']) {
    assert.match(agySource, new RegExp(`name: '${name}'`), `${name} must be advertised in tools/list`);
  }
  // async / requestId / jobId 三个新参数落在 consult/review 的 schema 上。
  for (const tool of ['codex_consult', 'codex_review']) {
    const start = agySource.indexOf(`name: '${tool}'`);
    assert.ok(start > 0);
    const block = agySource.slice(start, agySource.indexOf('additionalProperties: false', start));
    for (const field of ['async', 'requestId', 'jobId']) {
      assert.match(block, new RegExp(`\\b${field}:`), `${tool} schema must expose ${field}`);
    }
  }

  // --- Codex 侧（调用 agy 路由）：每个工具的 scope/route 写在定义里 ---
  const codexTools = new Map();
  for (const match of codexSource.matchAll(
    /name: '(\w+)',\s*\n\s*scope: '(\w+)',\s*\n\s*method: '(\w+)',\s*\n\s*route: '([^']+)'/g,
  )) {
    codexTools.set(match[1], { scope: match[2], method: match[3], route: match[4] });
  }

  assert.deepEqual(
    ['agy_status', 'agy_wait', 'agy_cancel'].map((name) => codexTools.get(name)?.route),
    ['/bridge/peer/agy/status', '/bridge/peer/agy/wait', '/bridge/peer/agy/cancel'],
  );
  for (const name of ['agy_status', 'agy_wait', 'agy_cancel']) {
    assert.equal(codexTools.get(name).scope, 'consult', `${name} must ride the consult secret`);
    assert.equal(codexTools.get(name).method, 'POST');
  }
  for (const tool of ['agy_consult', 'agy_review']) {
    const start = codexSource.indexOf(`name: '${tool}'`);
    assert.ok(start > 0);
    const nextTool = codexSource.indexOf("\n  {\n    name: '", start + 1);
    const block = codexSource.slice(start, nextTool > start ? nextTool : undefined);
    for (const field of ['async', 'requestId', 'jobId']) {
      assert.match(block, new RegExp(`\\b${field}:`), `${tool} schema must expose ${field}`);
    }
  }

  // --- 运行时域隔离：新路由是 consult，read 密钥必须被 403 ---
  const h = await startHarness();
  for (const [route, provider] of [
    ['/bridge/peer/codex/status', 'codex'],
    ['/bridge/peer/codex/wait', 'codex'],
    ['/bridge/peer/codex/cancel', 'codex'],
    ['/bridge/peer/agy/status', 'agy'],
    ['/bridge/peer/agy/wait', 'agy'],
    ['/bridge/peer/agy/cancel', 'agy'],
  ]) {
    const denied = await h.post(route, h.discovery.agy.readSecret, { jobId: 'x' });
    assert.equal(denied.status, 403, `${route} must be consult-scoped (provider ${provider})`);
    assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');
    assert.equal(denied.json.required, 'consult');

    const reachable = await h.post(route, h.discovery.agy.consultSecret, {});
    assert.equal(reachable.status, 400, `${route} must answer JOB_ID_REQUIRED for an empty body`);
    assert.equal(reachable.json.code, 'JOB_ID_REQUIRED');
  }
});

test('codex async consult 默认 stallTimeoutSec=240、支持显式覆盖并透传 onProgress', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.consultSecret;

  const def = await h.post('/bridge/peer/codex/consult', secret, {
    async: true,
    cwd: h.workspace,
    prompt: 'default stall check',
  });
  assert.equal(def.status, 200, def.text);
  assert.equal(def.json.job.budgets.stallTimeoutSec, 240);
  assert.equal(h.codex.calls.length, 1);
  const onProgress = h.codex.calls[0].options.onProgress;
  assert.equal(typeof onProgress, 'function');
  onProgress({ eventCount: 1, stage: 'streaming' });
  h.codex.release('deep thought done');

  const waited = await h.post('/bridge/peer/codex/wait', secret, { jobId: def.json.jobId, timeoutMs: 5_000 });
  assert.equal(waited.status, 200, waited.text);
  assert.equal(waited.json.taskStatus, 'completed');

  const custom = await h.post('/bridge/peer/codex/consult', secret, {
    async: true,
    cwd: h.workspace,
    prompt: 'custom stall check',
    stallTimeoutSec: 360,
  });
  assert.equal(custom.status, 200, custom.text);
  assert.equal(custom.json.job.budgets.stallTimeoutSec, 360);
  h.codex.release('custom stall done');
});

test('agy async consult/review 默认 stallTimeoutSec=240、支持显式覆盖并透传 onProgress', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.consultSecret;

  const consult = await h.post('/bridge/peer/agy/consult', secret, {
    async: true,
    cwd: h.workspace,
    prompt: 'default agy stall check',
  });
  assert.equal(consult.status, 200, consult.text);
  assert.equal(consult.json.job.budgets.stallTimeoutSec, 240, 'agy async must default to 240s like codex');
  assert.equal(h.agy.calls.length, 1);
  const onProgress = h.agy.calls[0].options.onProgress;
  assert.equal(typeof onProgress, 'function');
  onProgress({ eventCount: 1, stage: 'streaming' });
  onProgress({ stderr: 'agy stderr progress' });
  onProgress({ progress: 'agy still working' });
  h.agy.release('agy deep thought done');

  const waited = await h.post('/bridge/peer/agy/wait', secret, { jobId: consult.json.jobId, timeoutMs: 5_000 });
  assert.equal(waited.status, 200, waited.text);
  assert.equal(waited.json.taskStatus, 'completed');

  const custom = await h.post('/bridge/peer/agy/review', secret, {
    requestId: 'review-inputs',
    async: true,
    cwd: h.workspace,
    prompt: 'custom agy stall check',
    diffText: 'diff --git a/x b/x',
    requirementText: 'x',
    stallTimeoutSec: 360,
  });
  assert.equal(custom.status, 200, custom.text);
  assert.equal(custom.json.job.budgets.stallTimeoutSec, 360);
  assert.equal(h.agy.calls.length, 2);
  assert.equal(h.agy.calls[1].action, 'review');
  assert.equal(typeof h.agy.calls[1].options.onProgress, 'function');
  for (const changed of [{ files: ['another.md'] }, { model: 'another' }, { conversationId: 'another' }]) {
    const conflict = await h.post('/bridge/peer/agy/review', secret, {
      async: true, requestId: 'review-inputs', cwd: h.workspace, prompt: 'custom agy stall check',
      diffText: 'diff --git a/x b/x', requirementText: 'x', stallTimeoutSec: 360, ...changed,
    });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  }
  assert.equal(h.agy.calls.length, 2);
  h.agy.release('custom review done');

  const zero = await h.post('/bridge/peer/agy/consult', secret, {
    async: true,
    cwd: h.workspace,
    prompt: 'zero agy stall check',
    stallTimeoutSec: 0,
  });
  assert.equal(zero.status, 200, zero.text);
  assert.equal(zero.json.job.budgets.stallTimeoutSec, 0, 'explicit 0 must disable stall detection');
  h.agy.release('zero stall done');
});

/* ------------------------------------------------------------------ *
 * #2：/bridge/wait 与 /bridge/wait-batch 的 waiting_for_user 透传
 * ------------------------------------------------------------------ */

test('#2 /bridge/wait 返回 waiting_for_user，批量 urgent 早醒且保留稀疏契约', async () => {
  const h = await startHarness();
  const secret = h.discovery.agy.readSecret;
  const blocked = h.server.store.createSession({
    workspaceRoot: h.workspace,
    clientId: 'agy',
    threadOrConvId: 'waiting-conv',
  });
  assert.equal(blocked.ok, true);
  h.server.store.noteSessionActivity(blocked.sessionId, true);
  h.server.store.noteProgress(blocked.sessionId, 'running_tool', 'ask_user_question');

  const single = await h.post('/bridge/wait', secret, { sessionId: blocked.sessionId, timeoutMs: 5_000 });
  assert.equal(single.status, 200, single.text);
  const body = single.json;
  assert.equal(body.status, 'waiting_for_user');
  assert.equal(body.blockedOnUserQuestion, true);
  assert.equal(body.running, true);
  assert.equal(body.timedOut, false);
  assert.equal(body.replyReceived, false);
  assert.equal(body.activeToolName, 'ask_user_question');
  assert.equal(body.warning.code, 'DSH_WAITING_FOR_USER');
  assert.equal(typeof body.warning.message, 'string');
  // 不伪造 askId；派生契约把「等人回答」标成 waiting_input 而不是正常超时。
  assert.equal(body.ask ?? null, null);
  assert.equal('askId' in body, false);
  assert.equal(body.taskStatus, 'waiting_input');
  assert.equal(body.isNormalTimeout, false);
  assert.notEqual(body.waitStatus, 'completed');
  assert.notEqual(body.waitStatus, 'stalled');

  // 批量：另一路纯 running；all_or_urgent 必须因提问立即早醒。
  const worker = h.server.store.createSession({
    workspaceRoot: h.workspace,
    clientId: 'codex',
    threadOrConvId: 'waiting-worker',
  });
  assert.equal(worker.ok, true);
  h.server.store.noteSessionActivity(worker.sessionId, true);

  const startedAt = Date.now();
  const batch = await h.post('/bridge/wait-batch', secret, {
    targets: [{ sessionId: blocked.sessionId }, { sessionId: worker.sessionId }],
    timeoutMs: 5_000,
    returnWhen: 'all_or_urgent',
  });
  assert.equal(batch.status, 200, batch.text);
  assert.equal(batch.json.wakeReason, 'urgent_user_question');
  assert.equal(batch.json.summary.total, 2);
  assert.equal(batch.json.summary.waitingForUser, 1);
  assert.equal(batch.json.blockedOnUserQuestion, true);
  assert.equal(batch.json.taskStatus, 'waiting_input');
  assert.equal(batch.json.isNormalTimeout, false);
  assert.ok(Date.now() - startedAt < 1_500, 'urgent wake must not burn the shared deadline');

  const first = batch.json.results[0];
  assert.equal(first.status, 'waiting_for_user');
  assert.equal(first.blockedOnUserQuestion, true);
  assert.equal(first.running, true);
  assert.equal(first.timedOut, false);
  assert.equal(first.replyReceived, false);
  assert.equal(first.activeToolName, 'ask_user_question');
  assert.equal(first.warning.code, 'DSH_WAITING_FOR_USER');
  assert.equal(first.taskStatus, 'waiting_input');
  assert.equal(first.isNormalTimeout, false);
});
