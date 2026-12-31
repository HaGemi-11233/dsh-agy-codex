/**
 * W1a acceptance tests: Wait Receipt exact addressing + per-target cursors +
 * `dsh_create_session` requestId idempotency / optional waitTimeoutSec +
 * minimal observability fields.
 *
 * Everything is in-process (real HTTP loopback server + in-memory BridgeStore);
 * no external dependencies and no subprocesses, safe for the sandbox.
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
import { WaitReceiptStore, mergeMessages } from '../dsh-plugin/lib/core/wait-receipt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'dsh-plugin');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-w1a-'));
const wsA = path.join(sandbox, 'alpha');
const wsB = path.join(sandbox, 'beta');
fs.mkdirSync(wsA, { recursive: true });
fs.mkdirSync(wsB, { recursive: true });
after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

let serverCounter = 0;

/** @param {string} url @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options] */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    'x-bridge-caller-session': 'w1a-test-session',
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

async function startFixture(t, { store, hostAdapter } = {}) {
  const activeStore = store || new BridgeStore();
  const discoveryDir = path.join(sandbox, `discovery-${serverCounter++}`);
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir,
    allowedWorkspaces: [wsA, wsB],
    store: activeStore,
    ...(hostAdapter ? { hostAdapter } : {}),
  });
  t.after(async () => {
    await server.close();
    activeStore.dispose();
  });
  const discovery = JSON.parse(fs.readFileSync(path.join(discoveryDir, 'dsh-agy-client.json'), 'utf8'));
  return {
    server,
    store: activeStore,
    headers: { authorization: `Bearer ${discovery.readSecret}` },
    execHeaders: { authorization: `Bearer ${discovery.execSecret}` },
  };
}

function makeSession(store, { workspaceRoot = wsA, clientId = 'agy', conv = 'w1a' } = {}) {
  const created = store.createSession({ workspaceRoot, clientId, threadOrConvId: conv });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.sessionId;
}

function runningSession(store, options = {}) {
  const sessionId = makeSession(store, options);
  store.noteSessionActivity(sessionId, true);
  return sessionId;
}

function assertObservability(observability, waitId) {
  assert.ok(observability && typeof observability === 'object', 'observability must be an object');
  for (const key of [
    'waitId',
    'receiptStatus',
    'continueCount',
    'durationMs',
    'totalDurationMs',
    'exitReason',
    'modelTurns',
  ]) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(observability, key),
      `observability.${key} is required`,
    );
  }
  assert.equal(observability.waitId, waitId);
  assert.equal(typeof observability.receiptStatus, 'string');
  assert.equal(typeof observability.continueCount, 'number');
  assert.equal(typeof observability.durationMs, 'number');
  assert.equal(typeof observability.totalDurationMs, 'number');
  assert.equal(typeof observability.exitReason, 'string');
  assert.ok(observability.exitReason.length > 0, 'exitReason must be non-empty');
  assert.equal(typeof observability.modelTurns, 'number');
}

async function readReceipt(fixture, waitId, method = 'GET') {
  if (method === 'POST') {
    return requestJson(`${fixture.server.url}/bridge/wait/receipt`, {
      method: 'POST',
      headers: fixture.headers,
      body: { waitId },
    });
  }
  return requestJson(
    `${fixture.server.url}/bridge/wait/receipt?waitId=${encodeURIComponent(waitId)}`,
    { headers: fixture.headers },
  );
}

function makeTestHostAdapter(store) {
  let createCalls = 0;
  let promptCalls = 0;
  const timers = new Set();
  return {
    createCalls: () => createCalls,
    promptCalls: () => promptCalls,
    async createSession(options = {}) {
      createCalls += 1;
      const created = store.createSession({
        workspaceRoot: options.workspaceRoot || options.cwd,
        cwd: options.cwd || options.workspaceRoot,
        clientId: options.clientId,
        threadOrConvId: options.threadOrConvId,
        title: options.title,
        sessionId: options.sessionId,
      });
      if (!created.ok) return created;
      const result = {
        ok: true,
        sessionId: created.sessionId,
        workspaceRoot: created.workspaceRoot,
        clientId: created.clientId,
        threadOrConvId: created.threadOrConvId,
        source: 'test-host',
        reused: created.reused === true,
        notes: [],
        promptSent: false,
      };
      const prompt = typeof options.prompt === 'string' ? options.prompt : '';
      if (prompt.trim() !== '') {
        promptCalls += 1;
        store.appendMessage(created.sessionId, { role: 'user', text: prompt });
        store.noteSessionActivity(created.sessionId, true);
        result.promptSent = true;
        // `[no-finish]` keeps the turn running so the budget-timeout branch can be tested.
        if (!prompt.includes('[no-finish]')) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            store.appendMessage(created.sessionId, {
              role: 'assistant',
              text: `done:${prompt}`,
              meta: { final: true },
            });
            store.noteSessionActivity(created.sessionId, false);
          }, 20);
          timer.unref?.();
          timers.add(timer);
        }
      }
      return result;
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

/* ------------------------------------------------------------------ *
 * a) Single-target Wait Receipt statuses + exact / non-destructive reads
 * ------------------------------------------------------------------ */

test('a) single /bridge/wait writes exact receipts and GET/POST reads are non-destructive', async (t) => {
  const fixture = await startFixture(t);
  const { store, server, headers } = fixture;

  // completed
  const completedSession = makeSession(store, { conv: 'a-completed' });
  store.appendMessage(completedSession, { role: 'user', text: 'question' });
  store.appendMessage(completedSession, { role: 'assistant', text: 'answer', meta: { final: true } });
  const completedRes = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: {
      sessionId: completedSession,
      sinceSeq: 0,
      timeoutMs: 0,
      roles: ['user', 'assistant'],
      messagesMode: 'all',
      waitId: 'wrc_a_completed',
    },
  });
  assert.equal(completedRes.status, 200);
  assert.equal(completedRes.json.ok, true);
  assert.equal(completedRes.json.waitId, 'wrc_a_completed');
  assert.equal(completedRes.json.receiptStatus, 'completed');
  assert.equal(completedRes.json.exitReason, 'completed');
  assertObservability(completedRes.json.observability, 'wrc_a_completed');
  assert.equal(completedRes.json.targetCursors.length, 1);
  assert.equal(completedRes.json.targetCursors[0].receiptStatus, 'completed');
  assert.equal(completedRes.json.targetCursors[0].nextSeq, 2);

  // non-destructive repeated reads (GET x2 + POST)
  const get1 = await readReceipt(fixture, 'wrc_a_completed', 'GET');
  assert.equal(get1.status, 200);
  assert.equal(get1.json.ok, true);
  assert.equal(get1.json.found, true);
  assert.equal(get1.json.waitId, 'wrc_a_completed');
  const receipt = get1.json.receipt;
  assert.equal(receipt.waitId, 'wrc_a_completed');
  assert.equal(receipt.receiptStatus, 'completed');
  assert.equal(receipt.continueCount, 0);
  assert.equal(receipt.durationMs, receipt.totalDurationMs);
  assertObservability(receipt.observability, 'wrc_a_completed');
  assert.ok(receipt.initialSnapshot && receipt.latestSnapshot);
  assert.equal(receipt.targets.length, 1);
  assert.deepEqual(receipt.targets, receipt.targetCursors);
  assert.deepEqual(
    receipt.mergedTargets[0].messages.map((message) => message.seq),
    [1, 2],
  );
  const get2 = await readReceipt(fixture, 'wrc_a_completed', 'GET');
  const post = await readReceipt(fixture, 'wrc_a_completed', 'POST');
  assert.equal(get2.status, 200);
  assert.equal(post.status, 200);
  assert.deepEqual(get2.json.receipt, receipt, 'second GET must not mutate the receipt');
  assert.deepEqual(post.json.receipt, receipt, 'POST read must not mutate the receipt');
  assert.equal(get2.json.receipt.continueCount, 0);

  // still_running_budget
  const running = runningSession(store, { conv: 'a-running' });
  const runningRes = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: { sessionId: running, sinceSeq: 0, timeoutMs: 25, waitId: 'wrc_a_running' },
  });
  assert.equal(runningRes.status, 200);
  assert.equal(runningRes.json.receiptStatus, 'still_running_budget');
  assert.equal(runningRes.json.targetCursors[0].nextSeq, 0);
  assert.equal(runningRes.json.targetCursors[0].sinceSeq, 0);
  assert.equal(runningRes.json.targetCursors[0].running, true);
  assert.equal(runningRes.json.observability.receiptStatus, 'still_running_budget');

  // urgent (pending ask)
  const urgent = runningSession(store, { conv: 'a-urgent' });
  assert.equal(store.createAsk({ sessionId: urgent, question: 'Apply now?' }).ok, true);
  const urgentRes = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: { sessionId: urgent, sinceSeq: 0, timeoutMs: 0, waitId: 'wrc_a_urgent' },
  });
  assert.equal(urgentRes.status, 200);
  assert.equal(urgentRes.json.receiptStatus, 'urgent');
  assert.equal(urgentRes.json.targetCursors[0].urgent, true);
  assert.equal(urgentRes.json.targetCursors[0].urgentReason, 'urgent_ask');
  assert.equal(urgentRes.json.exitReason, 'urgent_ask');

  // cancelled (session cancelReason)
  const cancelled = runningSession(store, { conv: 'a-cancelled' });
  assert.equal(store.cancelSessionTurn(cancelled, 'user stopped it').ok, true);
  const cancelledRes = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: { sessionId: cancelled, sinceSeq: 0, timeoutMs: 0, waitId: 'wrc_a_cancelled' },
  });
  assert.equal(cancelledRes.status, 200);
  assert.equal(cancelledRes.json.receiptStatus, 'cancelled');
  assert.equal(cancelledRes.json.exitReason, 'cancelled');
  assert.equal(cancelledRes.json.targetCursors[0].receiptStatus, 'cancelled');

  // missing waitId / unknown waitId / "guess the latest" all return 404.
  const missing = await readReceipt(fixture, 'wrc_does_not_exist', 'GET');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.found, false);
  assert.equal(missing.json.code, 'WAIT_RECEIPT_NOT_FOUND');
  assert.equal(missing.json.waitId, 'wrc_does_not_exist');
  const blank = await requestJson(`${server.url}/bridge/wait/receipt`, { headers });
  assert.equal(blank.status, 404);
  assert.equal(blank.json.code, 'WAIT_RECEIPT_NOT_FOUND');
  const onlySession = await requestJson(
    `${server.url}/bridge/wait/receipt?sessionId=${encodeURIComponent(completedSession)}`,
    { headers },
  );
  assert.equal(onlySession.status, 404, 'must never guess a receipt from a sessionId');
  const missingPost = await requestJson(`${server.url}/bridge/wait/receipt`, {
    method: 'POST',
    headers,
    body: { waitId: 'wrc_missing_post' },
  });
  assert.equal(missingPost.status, 404);
  assert.equal(missingPost.json.code, 'WAIT_RECEIPT_NOT_FOUND');
});

test('a2) expired wait receipt returns 404 WAIT_RECEIPT_NOT_FOUND', async (t) => {
  const clock = { now: 1_000 };
  const store = new BridgeStore({
    waitReceiptTtlMs: 40,
    waitReceiptNow: () => clock.now,
  });
  const fixture = await startFixture(t, { store });
  const sessionId = makeSession(store, { conv: 'a-expired' });
  store.appendMessage(sessionId, { role: 'assistant', text: 'done', meta: { final: true } });

  const write = await requestJson(`${fixture.server.url}/bridge/wait`, {
    method: 'POST',
    headers: fixture.headers,
    body: { sessionId, sinceSeq: 0, timeoutMs: 0, waitId: 'wrc_a_expire' },
  });
  assert.equal(write.status, 200);
  assert.equal(write.json.receiptStatus, 'completed');

  const fresh = await readReceipt(fixture, 'wrc_a_expire');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.found, true);

  clock.now = 1_100;
  const expired = await readReceipt(fixture, 'wrc_a_expire');
  assert.equal(expired.status, 404);
  assert.equal(expired.json.code, 'WAIT_RECEIPT_NOT_FOUND');
  assert.equal(expired.json.waitId, 'wrc_a_expire');
  assert.equal(store.waitReceipts.size, 0, 'expired receipt is evicted on read');
});

/* ------------------------------------------------------------------ *
 * b) Same-waitId continuation merges without losing events
 * ------------------------------------------------------------------ */

test('b) same waitId continuation increments counters and merges messages by seq', async (t) => {
  const fixture = await startFixture(t);
  const { store, server, headers } = fixture;
  const sessionId = runningSession(store, { conv: 'b-continue' });
  store.appendMessage(sessionId, { role: 'assistant', text: 'part 1' });
  const waitId = 'wrc_b_continue';

  const first = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: { sessionId, sinceSeq: 0, timeoutMs: 25, waitId },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.receiptStatus, 'still_running_budget');
  assert.equal(first.json.messages.length, 1);
  const receipt1 = (await readReceipt(fixture, waitId)).json.receipt;
  assert.equal(receipt1.continueCount, 0);
  assert.equal(receipt1.totalDurationMs, receipt1.durationMs);
  assert.equal(receipt1.initialSnapshot.messages.length, 1);

  store.appendMessage(sessionId, { role: 'assistant', text: 'part 2', meta: { final: true } });
  store.noteSessionActivity(sessionId, false);
  const second = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: { sessionId, sinceSeq: 0, timeoutMs: 500, messagesMode: 'all', waitId },
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.waitId, waitId);
  assert.equal(second.json.receiptStatus, 'completed');
  assert.equal(second.json.messages.length, 2);

  const receipt2 = (await readReceipt(fixture, waitId)).json.receipt;
  assert.equal(receipt2.continueCount, 1);
  assert.equal(receipt2.totalDurationMs, receipt1.durationMs + receipt2.durationMs);
  assert.ok(receipt2.totalDurationMs >= receipt1.totalDurationMs);
  assert.equal(receipt2.observability.continueCount, 1);
  assert.equal(receipt2.observability.totalDurationMs, receipt2.totalDurationMs);
  assert.equal(receipt2.initialSnapshot.messages.length, 1, 'initial snapshot stays the first round');
  assert.equal(receipt2.latestSnapshot.messages.length, 2, 'latest snapshot is the second round');
  const merged = receipt2.mergedTargets[0].messages;
  assert.deepEqual(
    merged.map((message) => message.seq),
    [1, 2],
    'merged messages are deduped by seq and sorted',
  );
  assert.deepEqual(
    merged.map((message) => message.text),
    ['part 1', 'part 2'],
  );
  assert.equal(merged.length, 2, 'no duplicated message across rounds');
  assert.equal(receipt2.targetCursors[0].nextSeq, 2);
});

/* ------------------------------------------------------------------ *
 * c) Batch per-target cursors + urgent priority
 * ------------------------------------------------------------------ */

test('c) batch targetCursors advance delivered targets, hold running targets, and urgent wins', async (t) => {
  const fixture = await startFixture(t);
  const { store, server, headers } = fixture;

  const done = makeSession(store, { conv: 'c-done' });
  store.appendMessage(done, { role: 'assistant', text: 'finished', meta: { final: true } });
  const stillRunning = runningSession(store, { workspaceRoot: wsB, clientId: 'codex', conv: 'c-run' });
  const waitId = 'wrc_c_batch_mix';
  const batch = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [
        { sessionId: done, sinceSeq: 0 },
        { sessionId: stillRunning, sinceSeq: 0 },
      ],
      timeoutMs: 30,
      waitId,
    },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.ok, true);
  assert.equal(batch.json.waitId, waitId);
  assert.equal(batch.json.receiptStatus, 'still_running_budget');
  assertObservability(batch.json.observability, waitId);
  const cursors = batch.json.targetCursors;
  assert.equal(cursors.length, 2);
  assert.equal(cursors[0].sessionId, done);
  assert.equal(cursors[0].replyReceived, true);
  assert.equal(cursors[0].receiptStatus, 'completed');
  assert.equal(cursors[0].nextSeq, 1, 'completed target advances nextSeq');
  assert.equal(cursors[1].sessionId, stillRunning);
  assert.equal(cursors[1].replyReceived, false);
  assert.equal(cursors[1].running, true);
  assert.equal(cursors[1].sinceSeq, 0);
  assert.equal(cursors[1].nextSeq, 0, 'running target with no messages keeps sinceSeq');
  const receipt = (await readReceipt(fixture, waitId)).json.receipt;
  assert.deepEqual(receipt.targets, batch.json.targetCursors);
  assert.deepEqual(receipt.targetCursors, batch.json.targetCursors);
  assert.equal(receipt.observability.receiptStatus, 'still_running_budget');

  // urgent approval must outrank the completed target and the still-running one
  const completedTarget = makeSession(store, { conv: 'c-urgent-done' });
  store.appendMessage(completedTarget, { role: 'assistant', text: 'ready', meta: { final: true } });
  const waitingTarget = runningSession(store, { conv: 'c-urgent-approval' });
  const urgentWaitId = 'wrc_c_batch_urgent';
  const pending = requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [
        { sessionId: completedTarget, sinceSeq: 0 },
        { sessionId: waitingTarget, sinceSeq: 0 },
      ],
      timeoutMs: 1500,
      returnWhen: 'all_or_urgent',
      waitId: urgentWaitId,
    },
  });
  const timer = setTimeout(() => {
    store.createApproval({ sessionId: waitingTarget, action: 'rm -rf build', risk: 'high' });
  }, 30);
  let urgentRes;
  try {
    urgentRes = await pending;
  } finally {
    clearTimeout(timer);
  }
  assert.equal(urgentRes.status, 200);
  assert.equal(urgentRes.json.receiptStatus, 'urgent');
  assert.equal(urgentRes.json.exitReason, 'urgent_approval');
  assert.equal(urgentRes.json.wakeReason, 'urgent_approval');
  assert.equal(urgentRes.json.targetCursors[0].receiptStatus, 'completed');
  assert.equal(urgentRes.json.targetCursors[1].receiptStatus, 'urgent');
  assert.equal(urgentRes.json.targetCursors[1].urgent, true);
  assert.equal(urgentRes.json.targetCursors[1].urgentReason, 'urgent_approval');
  assert.equal(urgentRes.json.targetCursors[1].nextSeq, 0);
  assertObservability(urgentRes.json.observability, urgentWaitId);
  const urgentReceipt = (await readReceipt(fixture, urgentWaitId)).json.receipt;
  assert.equal(urgentReceipt.receiptStatus, 'urgent');
  assert.deepEqual(urgentReceipt.targets, urgentRes.json.targetCursors);

  // stalled target also classifies as urgent (summary.stalled > 0)
  const stallA = runningSession(store, { conv: 'c-stall-a' });
  const stallB = runningSession(store, { conv: 'c-stall-b' });
  const stallRes = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [stallA, stallB],
      timeoutMs: 400,
      stallTimeoutMs: 40,
      returnWhen: 'all_or_urgent',
      waitId: 'wrc_c_batch_stall',
    },
  });
  assert.equal(stallRes.status, 200);
  assert.equal(stallRes.json.receiptStatus, 'urgent');
  assert.ok(String(stallRes.json.wakeReason).startsWith('urgent_'));
  assert.ok(stallRes.json.summary.stalled > 0);

  // waiting_for_user target also classifies as urgent
  const questionTarget = runningSession(store, { conv: 'c-question' });
  store.noteProgress(questionTarget, 'running_tool', 'ask_user_question');
  const questionDone = makeSession(store, { conv: 'c-question-done' });
  store.appendMessage(questionDone, { role: 'assistant', text: 'ok', meta: { final: true } });
  const questionRes = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [
        { sessionId: questionDone, sinceSeq: 0 },
        { sessionId: questionTarget, sinceSeq: 0 },
      ],
      timeoutMs: 1000,
      returnWhen: 'all_or_urgent',
      waitId: 'wrc_c_batch_question',
    },
  });
  assert.equal(questionRes.status, 200);
  assert.equal(questionRes.json.receiptStatus, 'urgent');
  assert.equal(questionRes.json.wakeReason, 'urgent_user_question');
  assert.equal(questionRes.json.targetCursors[1].urgent, true);
  assert.equal(questionRes.json.targetCursors[1].urgentReason, 'urgent_user_question');
  assert.equal(questionRes.json.targetCursors[1].nextSeq, 0);
});

/* ------------------------------------------------------------------ *
 * d) /bridge/session/create idempotency + optional short wait
 * ------------------------------------------------------------------ */

test('turn_end continuation observes completion without a new message', async (t) => {
  const fixture = await startFixture(t);
  const { store, server, headers } = fixture;
  const sessionId = runningSession(store, { conv: 'streaming' });
  store.appendMessage(sessionId, { role: 'assistant', text: 'final text' });
  const wait = (sinceSeq) => requestJson(`${server.url}/bridge/wait`, {
    method: 'POST', headers, body: { sessionId, sinceSeq, timeoutMs: 0, waitMode: 'turn_end' },
  });
  const { json: partial } = await wait(0);
  assert.equal(partial.messages[0].text, 'final text');
  const cursor = partial.targetCursors[0];
  assert.equal(cursor.running, true);
  assert.equal(cursor.nextSeq, 0);
  assert.equal(partial.nextSeq, cursor.nextSeq);
  store.noteSessionActivity(sessionId, false);
  const { json: complete } = await wait(cursor.nextSeq);
  assert.equal(complete.receiptStatus, 'completed');
  assert.equal(complete.targetCursors[0].nextSeq, 1);
  assert.equal(complete.nextSeq, complete.targetCursors[0].nextSeq);
  assert.equal(complete.messages[0].text, 'final text');
});

test('a completed batch consumes only the replies in each result', async (t) => {
  const { store, server, headers } = await startFixture(t);
  const a = makeSession(store, { conv: 'a' });
  const b = makeSession(store, { conv: 'b' });
  store.appendMessage(a, { role: 'assistant', text: 'a1' });
  store.appendMessage(b, { role: 'assistant', text: 'b1' });
  const wait = store.waitForActivity.bind(store);
  store.waitForActivity = async (options) => {
    const result = await wait(options);
    if (options.sessionId === a) store.appendMessage(a, { role: 'assistant', text: 'a2' });
    return result;
  };
  const { json } = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST', headers,
    body: { targets: [a, b].map((sessionId) => ({ sessionId, sinceSeq: 0 })), waitMode: 'turn_end', timeoutMs: 100 },
  });
  assert.equal(json.results[0].messages[0].text, 'a1');
  assert.equal(json.timedOut, false);
  assert.equal(json.targetCursors[0].nextSeq, 1);
  assert.equal(json.results[0].nextSeq, json.targetCursors[0].nextSeq);
  const next = await wait({ sessionId: a, sinceSeq: json.targetCursors[0].nextSeq, timeoutMs: 0 });
  assert.equal(next.messages[0].text, 'a2');
});

test('concurrent retries share creation, reject conflicts and keep separate wait budgets', async (t) => {
  const store = new BridgeStore();
  const adapter = makeTestHostAdapter(store);
  t.after(() => adapter.dispose());
  const { server, execHeaders: headers } = await startFixture(t, { store, hostAdapter: adapter });
  const base = server.url;
  const create = adapter.createSession.bind(adapter);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  adapter.createSession = async (...args) => {
    entered.resolve();
    await release.promise;
    return create(...args);
  };
  const post = (params = {}) => requestJson(`${base}/bridge/session/create`, {
    method: 'POST', headers,
    body: { cwd: wsA, requestId: 'race', prompt: 'once', ...params },
  });
  const first = post();
  await entered.promise;
  const second = post({ waitTimeoutSec: 2 });
  try {
    const conflict = await post({ prompt: 'different' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  } finally {
    release.resolve();
  }
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.json.ok, true);
  assert.equal(b.json.sessionId, a.json.sessionId);
  assert.equal(b.json.idempotentHit, true);
  assert.equal(b.json.waitCompleted, true);
  assert.equal(adapter.createCalls(), 1);
  assert.equal(adapter.promptCalls(), 1);
});

test('d) create-session requestId idempotency, waitTimeoutSec completion/timeout/clamp', async (t) => {
  const store = new BridgeStore();
  const adapter = makeTestHostAdapter(store);
  const fixture = await startFixture(t, { store, hostAdapter: adapter });
  t.after(() => adapter.dispose());
  const { server, execHeaders } = fixture;

  const createBody = {
    cwd: wsA,
    workspaceRoot: wsA,
    title: 'w1a create',
    prompt: 'do the thing',
    threadOrConvId: 'conv-w1a-d',
    requestId: 'req-w1a-d-1',
    waitTimeoutSec: 2,
    waitId: 'wrc_d_complete',
  };
  const created = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: execHeaders,
    body: createBody,
  });
  assert.equal(created.status, 200);
  const first = created.json;
  assert.equal(first.ok, true);
  assert.equal(typeof first.sessionId, 'string');
  assert.equal(first.waitCompleted, true);
  assert.equal(first.waitId, 'wrc_d_complete');
  assert.equal(first.receiptStatus, 'completed');
  assert.equal(first.waitStatus, 'completed');
  assert.equal(typeof first.nextSeq, 'number');
  assert.ok(first.nextSeq >= 1);
  assertObservability(first.observability, 'wrc_d_complete');
  assert.equal(first.observability.receiptStatus, 'completed');
  assert.equal(first.observability.modelTurns, 1);
  assert.ok(first.waitResult && Array.isArray(first.waitResult.messages));
  assert.ok(first.waitResult.messages.length >= 1);
  assert.equal(adapter.createCalls(), 1);
  assert.equal(adapter.promptCalls(), 1);

  // identical requestId + identical params: no second create / prompt
  const reused = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: execHeaders,
    body: createBody,
  });
  assert.equal(reused.status, 200);
  const second = reused.json;
  assert.equal(second.ok, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.reused, true);
  assert.equal(second.idempotentHit, true);
  assert.equal(second.waitCompleted, true);
  assert.equal(adapter.createCalls(), 1, 'idempotent reuse must not create again');
  assert.equal(adapter.promptCalls(), 1, 'idempotent reuse must not prompt again');

  // same requestId + different params: 409 conflict
  const conflict = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: execHeaders,
    body: { ...createBody, title: 'different title' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(conflict.json.requestId, 'req-w1a-d-1');
  assert.equal(adapter.createCalls(), 1);
  assert.equal(adapter.promptCalls(), 1);

  // waitTimeoutSec budget expiry: still HTTP 200 + required fields
  const timeoutBody = {
    cwd: wsA,
    workspaceRoot: wsA,
    title: 'w1a timeout',
    prompt: 'never finishes [no-finish]',
    requestId: 'req-w1a-d-timeout',
    waitTimeoutSec: 0.05,
    waitId: 'wrc_d_timeout',
  };
  const timedOut = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: execHeaders,
    body: timeoutBody,
  });
  assert.equal(timedOut.status, 200);
  const timeoutBodyRes = timedOut.json;
  assert.equal(timeoutBodyRes.ok, true);
  assert.equal(typeof timeoutBodyRes.sessionId, 'string');
  assert.equal(timeoutBodyRes.waitId, 'wrc_d_timeout');
  assert.equal(timeoutBodyRes.receiptStatus, 'still_running_budget');
  assert.equal(timeoutBodyRes.waitCompleted, false);
  assert.equal(timeoutBodyRes.waitStatus, 'timeout');
  assert.equal(timeoutBodyRes.nextSeq, 0);
  assertObservability(timeoutBodyRes.observability, 'wrc_d_timeout');
  assert.equal(timeoutBodyRes.observability.receiptStatus, 'still_running_budget');
  assert.ok(timeoutBodyRes.waitResult && Array.isArray(timeoutBodyRes.waitResult.messages));
  const timeoutReceipt = (await readReceipt(fixture, 'wrc_d_timeout')).json.receipt;
  assert.equal(timeoutReceipt.receiptStatus, 'still_running_budget');
  assert.equal(timeoutReceipt.targetCursors[0].nextSeq, 0);

  // waitTimeoutSec > 150 is clamped (fast completion still returns promptly)
  const clampBody = {
    cwd: wsA,
    workspaceRoot: wsA,
    title: 'w1a clamp',
    prompt: 'clamp finishes fast',
    requestId: 'req-w1a-d-clamp',
    waitTimeoutSec: 999,
    waitId: 'wrc_d_clamp',
  };
  const clamped = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: execHeaders,
    body: clampBody,
  });
  assert.equal(clamped.status, 200);
  assert.equal(clamped.json.waitClamped, true);
  assert.equal(clamped.json.receiptStatus, 'completed');
  assert.equal(clamped.json.waitCompleted, true);
  assert.equal(clamped.json.waitId, 'wrc_d_clamp');
  assert.equal(adapter.createCalls(), 3);
  assert.equal(adapter.promptCalls(), 3);
});

/* ------------------------------------------------------------------ *
 * e) Minimal observability fields
 * ------------------------------------------------------------------ */

test('e) observability fields are complete and modelTurns counts assistant messages', async (t) => {
  const fixture = await startFixture(t);
  const { store, server, headers } = fixture;
  const sessionId = makeSession(store, { conv: 'e-obs' });
  store.appendMessage(sessionId, { role: 'user', text: 'q' });
  store.appendMessage(sessionId, { role: 'assistant', text: 'a1' });
  store.appendMessage(sessionId, { role: 'assistant', text: 'a2', meta: { final: true } });

  const waitId = 'wrc_e_wait';
  const waitRes = await requestJson(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers,
    body: { sessionId, sinceSeq: 0, timeoutMs: 0, waitId },
  });
  assert.equal(waitRes.status, 200);
  assert.equal(waitRes.json.receiptStatus, 'completed');
  assertObservability(waitRes.json.observability, waitId);
  assert.equal(waitRes.json.observability.receiptStatus, 'completed');
  assert.equal(waitRes.json.observability.exitReason, 'completed');
  assert.equal(waitRes.json.observability.modelTurns, 2);
  assert.equal(waitRes.json.observability.continueCount, 0);
  assert.equal(waitRes.json.observability.durationMs, waitRes.json.observability.totalDurationMs);
  assert.equal(waitRes.json.targetCursors[0].modelTurns, 2);
  const receipt = (await readReceipt(fixture, waitId)).json.receipt;
  assertObservability(receipt.observability, waitId);
  assert.equal(receipt.observability.modelTurns, 2);

  const secondSession = makeSession(store, { conv: 'e-obs-2' });
  store.appendMessage(secondSession, { role: 'assistant', text: 'b1' });
  const batch = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [
        { sessionId, sinceSeq: 0 },
        { sessionId: secondSession, sinceSeq: 0 },
      ],
      timeoutMs: 0,
      waitId: 'wrc_e_batch',
    },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.receiptStatus, 'completed');
  assertObservability(batch.json.observability, 'wrc_e_batch');
  assert.equal(batch.json.observability.modelTurns, 3, 'batch modelTurns is the per-target sum');
  assert.equal(batch.json.targetCursors[0].modelTurns, 2);
  assert.equal(batch.json.targetCursors[1].modelTurns, 1);
});

/* ------------------------------------------------------------------ *
 * f) Client schema advertisement (static source check, no subprocess)
 * ------------------------------------------------------------------ */

test('f) AGY client schemas advertise waitId / requestId / waitTimeoutSec', () => {
  const clientPath = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'tri-agy-mcp.mjs');
  const source = fs.readFileSync(clientPath, 'utf8');
  const schemaSlice = (name) => {
    const marker = `name: '${name}'`;
    const start = source.indexOf(marker);
    assert.ok(start >= 0, `${name} tool must exist`);
    const next = source.indexOf("\n  {\n    name: '", start + marker.length);
    return source.slice(start, next === -1 ? source.length : next);
  };

  const waitSchema = schemaSlice('dsh_wait');
  assert.match(waitSchema, /waitId:\s*\{\s*type:\s*'string'/, 'dsh_wait must accept waitId');

  const createSchema = schemaSlice('dsh_create_session');
  assert.match(createSchema, /requestId:\s*\{\s*type:\s*'string'/, 'create session must accept requestId');
  assert.match(
    createSchema,
    /waitTimeoutSec:\s*\{\s*type:\s*'number'/,
    'create session must accept waitTimeoutSec',
  );
  assert.match(createSchema, /waitId:\s*\{\s*type:\s*'string'/, 'create session must accept waitId');

  assert.match(
    source,
    /Math\.min\(180_000,\s*Math\.ceil\(Math\.min\(150,\s*createWaitTimeoutSec\)\)\s*\*\s*1000\s*\+\s*25_000\)/,
    'create-session HTTP timeout must grow with waitTimeoutSec',
  );
});

/* ------------------------------------------------------------------ *
 * Module-level sanity: WaitReceiptStore LRU + merge helper
 * ------------------------------------------------------------------ */

test('WaitReceiptStore enforces LRU cap and TTL with injectable clock', () => {
  const clock = { now: 0 };
  const receipts = new WaitReceiptStore({ maxEntries: 2, ttlMs: 100, now: () => clock.now });
  const record = (waitId) =>
    receipts.record({
      waitId,
      kind: 'wait',
      durationMs: 1,
      response: {
        ok: true,
        sessionId: `s-${waitId}`,
        replyReceived: true,
        messages: [{ seq: 1, role: 'assistant', text: waitId }],
        lastSeq: 1,
      },
    });

  record('wrc_lru_a');
  record('wrc_lru_b');
  assert.equal(receipts.size, 2);
  record('wrc_lru_c');
  assert.equal(receipts.size, 2);
  assert.equal(receipts.get('wrc_lru_a'), null, 'least-recently-used receipt is evicted');
  assert.ok(receipts.get('wrc_lru_b'));
  // reading b made it recent; adding d evicts c instead of b
  record('wrc_lru_d');
  assert.ok(receipts.get('wrc_lru_b'));
  assert.equal(receipts.get('wrc_lru_c'), null);

  clock.now = 250;
  assert.equal(receipts.get('wrc_lru_b'), null, 'expired receipt is not returned');
  assert.equal(receipts.peek('wrc_lru_d'), null);

  assert.deepEqual(
    mergeMessages(
      [
        { seq: 2, role: 'assistant', text: 'two' },
        { seq: 1, role: 'assistant', text: 'one' },
      ],
      [
        { seq: 2, role: 'assistant', text: 'two-updated' },
        { seq: 3, role: 'assistant', text: 'three' },
      ],
    ),
    [
      { seq: 1, role: 'assistant', text: 'one' },
      { seq: 2, role: 'assistant', text: 'two-updated' },
      { seq: 3, role: 'assistant', text: 'three' },
    ],
  );
});
