/**
 * tests/v21-watch-return-when.test.mjs -- V2.1 Bridge Watch 验收。
 *
 * 覆盖范围（零外部子进程，纯内存 `BridgeStore` + 真实 HTTP server）：
 *   1. `returnWhen: 'all_or_urgent'`：A 路正常完成继续等 B 路，两路都完成后
 *      `wakeReason: 'all_completed'`；`maxConcurrency: 1` 也不得把目标串行排队。
 *   2. `returnWhen: 'all_or_urgent'`：B 路在运行中产生 pendingApproval / pendingAsk /
 *      stalled，立刻秒醒（耗时远小于 timeoutMs），带回两路完整快照与精确的
 *      `wakeReason: 'urgent_approval' / 'urgent_ask' / 'urgent_stalled'`。
 *   3. `returnWhen: 'any'`：A 路先完成立刻唤醒，B 路返回最新 running 快照，且
 *      `store.waiters.size === 0`（abort 后不留悬挂 waiter）。
 *   4. 非法 `returnWhen` 经 `/bridge/wait-batch` 返回 400 `UNSUPPORTED_RETURN_WHEN`；
 *      合法值经服务端原样透出 `returnWhen` / `wakeReason`，`withWaitContract` 字段不丢。
 *   5. `waitOptions({ timeoutSec: 210, returnWhen: 'all_or_urgent' })` 正确放行
 *      `timeoutSec: 210` / `httpMs: 225000` / `returnWhen`；超过 240 夹紧到 240。
 *
 * 只用内置模块（`node:test`、`node:assert/strict`、`node:fs`、`node:http`、
 * `node:os`、`node:path`），工作区全部落在 `os.tmpdir()` 下。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { waitOptions } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-v21-watch-'));
const wsA = path.join(sandbox, 'alpha');
const wsB = path.join(sandbox, 'beta');
fs.mkdirSync(wsA, { recursive: true });
fs.mkdirSync(wsB, { recursive: true });

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** 每个用例自带 store，退出时释放，避免跨用例串味。 */
function freshStore(t) {
  const store = new BridgeStore();
  t.after(() => store.dispose());
  return store;
}

/** 建一个会话并把它标成运行中，返回 sessionId。 */
function runningSession(store, { workspaceRoot = wsA, clientId = 'agy', conv = 'conv' } = {}) {
  const created = store.createSession({ workspaceRoot, clientId, threadOrConvId: conv });
  assert.equal(created.ok, true);
  store.noteSessionActivity(created.sessionId, true);
  assert.equal(store.getSession(created.sessionId).running, true);
  return created.sessionId;
}

/** 追一条终态回复并结束回合。 */
function finishTurn(store, sessionId, text) {
  store.appendMessage(sessionId, { role: 'assistant', text, meta: { final: true } });
  store.noteSessionActivity(sessionId, false);
}

/** @param {string} url @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options] */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 1. all_or_urgent：正常完成合并收口
// ---------------------------------------------------------------------------

test('all_or_urgent merges completions: A finishes, B keeps waiting, then all_completed', async (t) => {
  const store = freshStore(t);
  const a = runningSession(store, { conv: 'merge-a' });
  const b = runningSession(store, { workspaceRoot: wsB, clientId: 'codex', conv: 'merge-b' });

  const timers = [
    setTimeout(() => finishTurn(store, a, 'alpha done'), 40),
    setTimeout(() => finishTurn(store, b, 'beta done'), 160),
  ];
  t.after(() => timers.forEach((timer) => clearTimeout(timer)));

  const startedAt = Date.now();
  const batch = await store.waitBatch({
    targets: [a, b],
    timeoutMs: 1500,
    returnWhen: 'all_or_urgent',
    // A queued target cannot watch anything; early-wake modes must fan out.
    maxConcurrency: 1,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(batch.ok, true);
  assert.equal(batch.returnWhen, 'all_or_urgent');
  assert.equal(batch.wakeReason, 'all_completed');
  assert.equal(batch.results.length, 2);
  // 保序：results[i] 对应 targets[i]
  assert.equal(batch.results[0].sessionId, a);
  assert.equal(batch.results[1].sessionId, b);
  assert.equal(batch.results[0].replyReceived, true);
  assert.equal(batch.results[1].replyReceived, true);
  assert.equal(batch.results[0].messages.at(-1).text, 'alpha done');
  assert.equal(batch.results[1].messages.at(-1).text, 'beta done');
  assert.equal(batch.results[0].timedOut, false);
  assert.equal(batch.results[1].timedOut, false);
  assert.equal(batch.summary.replyReceived, 2);
  assert.equal(batch.summary.stillRunning, 0);
  assert.equal(batch.maxConcurrency, 2, 'targets must listen simultaneously, not queue');
  assert.ok(elapsedMs < 1200, `batch took ${elapsedMs}ms, expected the 160ms completion`);
  assert.equal(store.waiters.size, 0);
});

// ---------------------------------------------------------------------------
// 2. all_or_urgent：审批 / 提问 / 冻结 秒醒
// ---------------------------------------------------------------------------

test('all_or_urgent wakes on a pending approval and still returns both snapshots', async (t) => {
  const store = freshStore(t);
  const a = runningSession(store, { conv: 'apr-a' });
  const b = runningSession(store, { workspaceRoot: wsB, clientId: 'codex', conv: 'apr-b' });

  const timer = setTimeout(() => {
    const created = store.createApproval({ sessionId: b, action: 'rm -rf build', risk: 'high' });
    assert.equal(created.ok, true);
  }, 50);
  t.after(() => clearTimeout(timer));

  const startedAt = Date.now();
  const batch = await store.waitBatch({
    targets: [a, b],
    timeoutMs: 1500,
    returnWhen: 'all_or_urgent',
    maxConcurrency: 2,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(batch.wakeReason, 'urgent_approval');
  assert.ok(elapsedMs < 900, `urgent wake took ${elapsedMs}ms, expected ~50ms`);
  assert.equal(batch.results.length, 2);
  assert.equal(batch.results[0].sessionId, a);
  assert.equal(batch.results[1].sessionId, b);
  // Both snapshots are live: the asking side plus the frozen sibling.
  assert.equal(batch.results[1].running, true);
  assert.equal(batch.results[1].replyReceived, false);
  assert.equal(batch.results[1].pendingApprovalsCount, 1);
  assert.equal(batch.results[1].pendingAsksCount, 0);
  assert.equal(batch.results[0].running, true);
  assert.equal(typeof batch.results[0].status, 'string');
  assert.equal(store.waiters.size, 0);
});

test('all_or_urgent wakes on a pending ask', async (t) => {
  const store = freshStore(t);
  const a = runningSession(store, { conv: 'ask-a' });
  const b = runningSession(store, { workspaceRoot: wsB, clientId: 'codex', conv: 'ask-b' });

  const timer = setTimeout(() => {
    const created = store.createAsk({ sessionId: b, question: 'Apply the migration now?' });
    assert.equal(created.ok, true);
  }, 50);
  t.after(() => clearTimeout(timer));

  const startedAt = Date.now();
  const batch = await store.waitBatch({ targets: [a, b], timeoutMs: 1500, returnWhen: 'all_or_urgent' });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(batch.wakeReason, 'urgent_ask');
  assert.ok(elapsedMs < 900, `urgent wake took ${elapsedMs}ms, expected ~50ms`);
  assert.equal(batch.results[1].sessionId, b);
  assert.equal(batch.results[1].pendingAsksCount, 1);
  assert.equal(batch.results[1].pendingApprovalsCount, 0);
  assert.equal(batch.results[0].sessionId, a);
  assert.equal(store.waiters.size, 0);
});

test('all_or_urgent wakes as urgent_stalled when a turn freezes', async (t) => {
  const store = freshStore(t);
  const a = runningSession(store, { conv: 'stall-a' });
  const b = runningSession(store, { workspaceRoot: wsB, clientId: 'codex', conv: 'stall-b' });

  // A keeps producing activity; B never does, so only B freezes.
  const poke = setInterval(() => store.noteSessionActivity(a, true), 30);
  t.after(() => clearInterval(poke));

  const startedAt = Date.now();
  const batch = await store.waitBatch({
    targets: [a, b],
    timeoutMs: 1500,
    stallTimeoutMs: 120,
    returnWhen: 'all_or_urgent',
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(batch.wakeReason, 'urgent_stalled');
  assert.ok(elapsedMs < 900, `stall wake took ${elapsedMs}ms, expected ~120ms`);
  assert.equal(batch.results[1].sessionId, b);
  assert.equal(batch.results[1].stalled, true);
  assert.equal(batch.results[1].running, true);
  // The still-active sibling comes back with its current snapshot, not a deadline.
  assert.equal(batch.results[0].sessionId, a);
  assert.equal(batch.results[0].stalled, false);
  assert.equal(batch.results[0].running, true);
  assert.equal(store.waiters.size, 0);
});

// ---------------------------------------------------------------------------
// 3. any：首个完成即收口，兄弟无悬挂 waiter
// ---------------------------------------------------------------------------

test('any wakes on the first compliant reply and leaves no parked waiter', async (t) => {
  const store = freshStore(t);
  const a = runningSession(store, { conv: 'any-a' });
  const b = runningSession(store, { workspaceRoot: wsB, clientId: 'codex', conv: 'any-b' });

  const timer = setTimeout(() => finishTurn(store, a, 'alpha first'), 40);
  t.after(() => clearTimeout(timer));

  const startedAt = Date.now();
  const batch = await store.waitBatch({ targets: [a, b], timeoutMs: 1500, returnWhen: 'any' });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(batch.returnWhen, 'any');
  assert.equal(batch.wakeReason, 'any_completed');
  assert.ok(elapsedMs < 900, `any wake took ${elapsedMs}ms, expected ~40ms`);
  assert.equal(batch.results[0].replyReceived, true);
  assert.equal(batch.results[0].messages.at(-1).text, 'alpha first');
  // B was aborted mid-flight: still-running snapshot, nothing consumed.
  assert.equal(batch.results[1].replyReceived, false);
  assert.equal(batch.results[1].running, true);
  assert.equal(batch.results[1].timedOut, false);
  assert.equal(batch.summary.replyReceived, 1);
  assert.equal(batch.summary.stillRunning, 1);
  assert.equal(store.waiters.size, 0, 'aborted targets must not leave a parked waiter');
});

// ---------------------------------------------------------------------------
// 4. 服务端：非法 returnWhen -> 400；合法值原样透出
// ---------------------------------------------------------------------------

test('the wait-batch route rejects an unknown returnWhen and echoes a valid one', async () => {
  const discoveryDir = path.join(sandbox, 'discovery');
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir,
    allowedWorkspaces: [wsA, wsB],
  });
  try {
    const discovery = JSON.parse(fs.readFileSync(path.join(discoveryDir, 'dsh-agy-client.json'), 'utf8'));
    const headers = { authorization: `Bearer ${discovery.readSecret}` };

    const invalid = await requestJson(`${server.url}/bridge/wait-batch`, {
      method: 'POST',
      headers,
      body: { targets: [], returnWhen: 'sometimes', caller: 'agy' },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.ok, false);
    assert.equal(invalid.json.code, 'UNSUPPORTED_RETURN_WHEN');
    assert.match(String(invalid.json.error), /all_or_urgent/);

    const valid = await requestJson(`${server.url}/bridge/wait-batch`, {
      method: 'POST',
      headers,
      body: { targets: [], returnWhen: 'all_or_urgent', timeoutMs: 0, caller: 'agy' },
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.json.ok, true);
    assert.equal(valid.json.returnWhen, 'all_or_urgent');
    assert.equal(valid.json.wakeReason, 'deadline');
    // withWaitContract still decorates the envelope.
    assert.equal(typeof valid.json.waitStatus, 'string');
    assert.equal(typeof valid.json.effectiveWaitMs, 'number');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 5. 客户端预算：210s 放行、240s 夹紧
// ---------------------------------------------------------------------------

test('waitOptions raises the cap to 240s and forwards returnWhen verbatim', () => {
  const raised = waitOptions({ sessionId: 'session-x', timeoutSec: 210, returnWhen: 'all_or_urgent' });
  assert.equal(raised.payload.timeoutSec, 210);
  assert.equal(raised.payload.timeoutMs, 210_000);
  assert.equal(raised.payload.returnWhen, 'all_or_urgent');
  assert.equal(raised.httpMs, 225_000);

  const clamped = waitOptions({ timeoutSec: 600, returnWhen: 'any' });
  assert.equal(clamped.payload.timeoutSec, 240);
  assert.equal(clamped.payload.timeoutMs, 240_000);
  assert.equal(clamped.httpMs, 255_000);
  assert.equal(clamped.payload.returnWhen, 'any');

  // Legacy default must not move: 120s request / 135s transport.
  const legacy = waitOptions({});
  assert.equal(legacy.payload.timeoutSec, 120);
  assert.equal(legacy.payload.timeoutMs, 120_000);
  assert.equal(legacy.httpMs, 135_000);
  assert.equal('returnWhen' in legacy.payload, false);

  // A blank policy is not a policy and must not be forwarded.
  const blank = waitOptions({ returnWhen: '   ' });
  assert.equal('returnWhen' in blank.payload, false);
});
