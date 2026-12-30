/**
 * Batch B Wave 1 server-wiring acceptance tests.
 *
 * Covers:
 *  - B1: bridge-server injects ONE JobRuntime into ExecEngine and the peer job
 *        path; interleaved completions keep both terminal events.
 *  - B3: BridgeStore job callbacks are decoupled from ordinary notifications,
 *        claimable/rendered once and never dropped across consecutive renders.
 *  - B4: /bridge/wait and /bridge/wait-batch compute one granted budget before
 *        blocking; 100ms stays 100ms, 540s is capped to 270s for codex, and an
 *        expired deadlineAtMs stays at 0ms (never raised to the 1000ms floor).
 *  - B-0: cross-workspace refusals without a trusted DSH host UI carry
 *        confirmationChannel=none + NO_TRUSTED_CONFIRMATION_CHANNEL instead of
 *        a dead-end CONFIRM_IN_HOST_UI; a connected host adapter keeps the peer
 *        confirmation channel.
 *
 * Isolated temporary directories only. No child process is spawned and no real
 * bridge wait is allowed to block: the B4 store records the budget and returns
 * immediately.
 */

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { createJobRuntime } from '../dsh-plugin/lib/core/job-runtime.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');

const OWNED_ENV_KEYS = [
  'DSH_BRIDGE_HOST_SECRET',
  'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS',
  'DSH_BRIDGE_ALLOWED_WORKSPACES',
  'DSH_BRIDGE_READONLY_WORKSPACES_FILE',
  'DSH_BRIDGE_AGY_SELF_WORKSPACE_AUTH',
];
/** @type {Record<string, string|undefined>} */
const savedEnv = {};

before(() => {
  for (const key of OWNED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

after(() => {
  for (const key of OWNED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-b-wave1-${label}-`));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  });
  return dir;
}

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
    req.setTimeout(20_000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

const bearer = (secret) => ({ authorization: `Bearer ${secret}` });

async function startBridge(t, options = {}) {
  const root = tempDir(t, 'bridge');
  const jobsRoot = options.jobsRoot ?? path.join(root, 'jobs');
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(root, 'discovery'),
    healthFile: path.join(root, 'bridge-health.json'),
    ...options,
    jobsRoot,
  });
  t.after(async () => {
    try {
      await server.close();
    } catch {
      /* best-effort shutdown */
    }
  });
  return { server, root, jobsRoot };
}

function makeGate() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function writeAgySession(root, sessionId, prompt, reply, cwd) {
  const logs = path.join(root, 'agy-brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const records = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>${prompt}</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":${JSON.stringify(cwd)}}</ADDITIONAL_METADATA>`,
    },
    { step_index: 1, source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', content: 'host noise', cwd },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: reply, thinking: 'internal' },
  ];
  fs.writeFileSync(
    path.join(logs, 'transcript_full.jsonl'),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

function b0Layout(t, label) {
  const root = tempDir(t, label);
  const wsMain = path.join(root, 'ws-main');
  const wsOther = path.join(root, 'ws-other');
  fs.mkdirSync(wsMain, { recursive: true });
  fs.mkdirSync(wsOther, { recursive: true });
  const agyBrainRoot = path.join(root, 'agy-brain');
  const sessionId = 'b0000000-0000-4000-8000-000000000001';
  writeAgySession(root, sessionId, 'B0 跨区问题', 'B0 跨区回答', wsOther);
  return {
    root,
    wsMain,
    wsOther,
    agyBrainRoot,
    sessionId,
    dialogue: {
      agyBrainRoot,
      dialogueArchiveRoot: path.join(root, 'archive'),
      codexSessionsRoot: path.join(root, 'codex-sessions'),
      dshSessionsRoot: path.join(root, 'dsh-sessions'),
      dialogueProviders: ['agy'],
    },
  };
}

/* ------------------------------------------------------------------ *
 * B1: shared JobRuntime wiring
 * ------------------------------------------------------------------ */

test('B1: bridge-server gives ExecEngine and peer jobs the same JobRuntime', async (t) => {
  const { server, root, jobsRoot } = await startBridge(t);
  const shared = server.jobRuntime;

  assert.ok(shared, 'server must expose its shared JobRuntime');
  assert.equal(server.engine.jobRuntime, shared, 'ExecEngine must receive the bridge JobRuntime');
  assert.equal(server.engine._runtime(), shared, 'ExecEngine._runtime must reuse the injected instance');

  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const gateA = makeGate();
  const gateB = makeGate();

  // One job submitted through the engine's runtime accessor, one through the
  // bridge's peer-job runtime; they must serialize into one event log.
  const jobA = server.engine._runtime().submitJob({
    provider: 'codex',
    action: 'codex_run',
    workspaceRoot,
    prompt: 'A completes last',
    budgets: { executionTimeoutSec: 60 },
    run: () => gateA.promise,
  });
  const jobB = server.jobRuntime.submitJob({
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

  const events = shared
    .getPendingEvents({ includeAcknowledged: true })
    .filter((event) => event.jobId === jobA.jobId || event.jobId === jobB.jobId);
  assert.equal(events.length, 2, 'both interleaved completions must keep their terminal event');
  assert.ok(events.every((event) => event.type === 'job_callback'));

  // A fresh reader proves the shared writer persisted both events on disk.
  const reader = createJobRuntime({ jobsRoot, bootId: 'boot-b0-b1-reader' });
  const persisted = reader
    .getPendingEvents({ includeAcknowledged: true })
    .filter((event) => event.jobId === jobA.jobId || event.jobId === jobB.jobId);
  assert.equal(persisted.length, 2);
  assert.deepEqual(
    persisted.map((event) => event.eventSeq).sort((left, right) => left - right),
    [1, 2],
  );
});

/* ------------------------------------------------------------------ *
 * B3: store-level decoupled job callbacks
 * ------------------------------------------------------------------ */

test('B3: job callbacks render once, never leak into ordinary notifications', () => {
  const store = new BridgeStore();
  const sessionId = 'session-b3';
  store.createSession({ workspaceRoot: path.join(os.tmpdir(), 'b3-ws'), clientId: 'codex' });
  store.addNotification({
    sessionId,
    title: 'ordinary notice',
    text: 'ordinary notification body',
    level: 'info',
  });
  const firstCallback = store.addJobCallback({
    sessionId,
    jobId: 'job-b3-a',
    deliveryId: 'job_callback:job-b3-a',
    status: 'completed',
    title: 'Job A completed',
    text: 'result ready',
    resultPath: '/tmp/result-a.txt',
  });
  assert.equal(firstCallback.ok, true);

  // Default render presents the callback, not the ordinary notification.
  const first = store.renderPromptContext(sessionId);
  assert.match(first, /job_callback/);
  assert.match(first, /Job A completed/);
  assert.match(first, /must not be rerun/);
  assert.doesNotMatch(first, /ordinary notice/);
  assert.doesNotMatch(first, /ordinary notification body/);

  // Consecutive render: the claimed callback is gone, the notification still
  // stays opt-in and is not rendered.
  const second = store.renderPromptContext(sessionId);
  assert.equal(second, '');

  // A new callback is not missed by the already-claimed stream.
  store.addJobCallback({
    sessionId,
    jobId: 'job-b3-b',
    deliveryId: 'job_callback:job-b3-b',
    status: 'failed',
    title: 'Job B failed',
    text: 'see stderr',
  });
  const third = store.renderPromptContext(sessionId);
  assert.match(third, /Job B failed/);
  assert.doesNotMatch(third, /Job A completed/);
  assert.equal(store.renderPromptContext(sessionId), '');

  // Re-adding the same deliveryId is idempotent and never resurrects a render.
  const duplicate = store.addJobCallback({
    sessionId,
    jobId: 'job-b3-a',
    deliveryId: 'job_callback:job-b3-a',
    status: 'completed',
    title: 'Job A completed again',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(store.renderPromptContext(sessionId), '');

  // Even an explicit notification render never mixes callback kind with it.
  const withNotifications = store.renderPromptContext(sessionId, { includeNotifications: true });
  assert.match(withNotifications, /ordinary notice/);
  assert.doesNotMatch(withNotifications, /job_callback/);

  // Independent claim path: add -> renderJobCallbacks -> empty on re-render.
  store.addJobCallback({
    sessionId,
    jobId: 'job-b3-c',
    eventId: 'event-b3-c',
    status: 'completed',
    title: 'Job C completed',
  });
  const independent = store.renderJobCallbacks(sessionId);
  assert.match(independent, /Job C completed/);
  assert.equal(store.renderJobCallbacks(sessionId), '');

  // `kind: 'job_callback'` through addNotification is routed to the same
  // independent stream rather than becoming an ordinary notification.
  const routed = store.addNotification({
    kind: 'job_callback',
    sessionId,
    jobId: 'job-b3-d',
    deliveryId: 'job_callback:job-b3-d',
    status: 'completed',
    title: 'Job D completed',
  });
  assert.equal(routed.ok, true);
  assert.equal(routed.item.kind, 'job_callback');
  const routedRender = store.renderPromptContext(sessionId);
  assert.match(routedRender, /Job D completed/);
});
/* ------------------------------------------------------------------ *
 * B4: /bridge/wait + /bridge/wait-batch budget and receipt consistency
 * ------------------------------------------------------------------ */

function recordingStore() {
  const store = new BridgeStore();
  const calls = { wait: [], batch: [] };
  store.waitForActivity = async (options = {}) => {
    calls.wait.push({ ...options, at: Date.now() });
    return {
      ok: true,
      sessionId: options.sessionId || '',
      status: 'still_running',
      messages: [],
      replyReceived: false,
      timedOut: true,
      stalled: false,
      running: true,
      lastSeq: 0,
      elapsedMs: Number(options.timeoutMs) || 0,
    };
  };
  store.waitBatch = async (options = {}) => {
    calls.batch.push({ ...options, at: Date.now() });
    const targets = Array.isArray(options.targets) ? options.targets : [];
    const results = targets.map((target) => ({
      ok: true,
      sessionId: typeof target === 'string' ? target : target && target.sessionId,
      status: 'still_running',
      messages: [],
      replyReceived: false,
      timedOut: true,
      stalled: false,
      running: true,
      lastSeq: 0,
      elapsedMs: Number(options.timeoutMs) || 0,
    }));
    return {
      ok: true,
      results,
      summary: {
        total: results.length,
        replyReceived: 0,
        stillRunning: results.length,
        stalled: 0,
        timeout: 0,
        failed: 0,
        waitingForUser: 0,
      },
      timeoutMs: Number(options.timeoutMs) || 0,
      stallTimeoutMs: 90_000,
      elapsedMs: Number(options.timeoutMs) || 0,
    };
  };
  return { store, calls };
}

test('B4: /bridge/wait passes the exact granted budget to BridgeStore', async (t) => {
  const { store, calls } = recordingStore();
  const { server } = await startBridge(t, { store });
  const headers = bearer(server.clients.agy.readSecret);
  const wait = (body) => requestJson(`${server.url}/bridge/wait`, { method: 'POST', headers, body });

  // 100ms stays 100ms (the P0-D receipt floor used to claim 1000ms).
  const before100 = Date.now();
  const r100 = await wait({ sessionId: 'b4-s100', timeoutMs: 100, caller: 'codex', waitId: 'b4-100' });
  const call100 = calls.wait.at(-1);
  assert.equal(r100.status, 200, r100.text);
  assert.equal(r100.json.requestedTimeoutMs, 100);
  assert.equal(r100.json.grantedTimeoutMs, 100);
  assert.equal(r100.json.effectiveTimeoutMs, 100);
  assert.equal(r100.json.effectiveWaitMs, 100);
  assert.equal(r100.json.requestedWaitMs, 100);
  assert.equal(call100.timeoutMs, 100, 'BridgeStore must receive the 100ms budget');
  assert.equal(call100.deadlineAtMs, r100.json.deadlineAtMs);
  assert.ok(call100.deadlineAtMs >= before100 && call100.deadlineAtMs <= Date.now() + 100);
  assert.equal(r100.json.backgroundRunning, true);
  assert.equal(typeof r100.json.elapsedMs, 'number');
  assert.ok(r100.json.elapsedMs < 1000);

  // 540s requested from codex is capped to the 270s caller cap, and the store
  // receives that same 270s (the old receipt said 270s while the store waited
  // 540s).
  const before540 = Date.now();
  const r540 = await wait({ sessionId: 'b4-s540', timeoutSec: 540, caller: 'codex', waitId: 'b4-540' });
  const call540 = calls.wait.at(-1);
  assert.equal(r540.status, 200, r540.text);
  assert.equal(r540.json.requestedTimeoutMs, 540_000);
  assert.equal(r540.json.grantedTimeoutMs, 270_000);
  assert.equal(r540.json.effectiveWaitMs, 270_000);
  assert.equal(call540.timeoutMs, 270_000, 'BridgeStore must receive the capped 270s budget');
  assert.equal(call540.timeoutSec, 540, 'the original request stays visible');
  assert.equal(r540.json.deadlineAtMs, call540.deadlineAtMs);
  assert.ok(call540.deadlineAtMs >= before540 + 270_000 - 50);
  assert.ok(call540.deadlineAtMs <= Date.now() + 270_000 + 50);

  // timeoutMs=0: the store gets 0 (never the old 1000ms minimum) and the
  // receipt reports the zero balance instead of a fake duration.
  const r0 = await wait({ sessionId: 'b4-s0', timeoutMs: 0, caller: 'codex', waitId: 'b4-0' });
  const call0 = calls.wait.at(-1);
  assert.equal(r0.status, 200, r0.text);
  assert.equal(r0.json.requestedTimeoutMs, 0);
  assert.equal(r0.json.grantedTimeoutMs, 0);
  assert.equal(r0.json.effectiveTimeoutMs, 0);
  assert.equal(call0.timeoutMs, 0, 'a zero balance must not be raised to 1000ms');
  assert.notEqual(r0.json.grantedTimeoutMs, 1000);
  assert.ok(r0.json.deadlineAtMs <= Date.now());
  assert.ok(r0.json.elapsedMs < 1000);
  assert.equal(r0.json.backgroundRunning, true);

  // An already-expired deadlineAtMs clamps to 0 even with a large timeoutMs,
  // and the absolute deadline that was passed is echoed unchanged.
  const expiredDeadline = Date.now() - 5;
  const rExpired = await wait({
    sessionId: 'b4-expired',
    timeoutMs: 600_000,
    deadlineAtMs: expiredDeadline,
    caller: 'codex',
    waitId: 'b4-expired',
  });
  const callExpired = calls.wait.at(-1);
  assert.equal(rExpired.status, 200, rExpired.text);
  assert.equal(rExpired.json.requestedTimeoutMs, 600_000);
  assert.equal(rExpired.json.grantedTimeoutMs, 0);
  assert.equal(rExpired.json.deadlineAtMs, expiredDeadline);
  assert.equal(rExpired.json.effectiveTimeoutMs, 0);
  assert.equal(rExpired.json.clampReason, 'deadline_expired');
  assert.equal(callExpired.timeoutMs, 0, 'an expired deadline must reach the store as 0ms');
  assert.equal(callExpired.deadlineAtMs, expiredDeadline);
  assert.ok(rExpired.json.elapsedMs < 1000);

  // deadlineAtMs can only tighten: a near deadline shortens the wait, while a
  // far deadline never extends the timeoutMs budget.
  const tightDeadline = Date.now() + 50_000;
  const rTight = await wait({
    sessionId: 'b4-tight',
    timeoutMs: 600_000,
    deadlineAtMs: tightDeadline,
    caller: 'codex',
    waitId: 'b4-tight',
  });
  const callTight = calls.wait.at(-1);
  assert.equal(rTight.json.deadlineAtMs, tightDeadline);
  assert.ok(rTight.json.grantedTimeoutMs > 0 && rTight.json.grantedTimeoutMs <= 50_000);
  assert.equal(callTight.timeoutMs, rTight.json.grantedTimeoutMs);
  assert.equal(callTight.deadlineAtMs, tightDeadline);

  const looseDeadline = Date.now() + 900_000;
  const beforeLoose = Date.now();
  const rLoose = await wait({
    sessionId: 'b4-loose',
    timeoutMs: 1000,
    deadlineAtMs: looseDeadline,
    caller: 'codex',
    waitId: 'b4-loose',
  });
  assert.equal(rLoose.json.grantedTimeoutMs, 1000);
  assert.ok(rLoose.json.deadlineAtMs <= beforeLoose + 1000 + 50);
  assert.ok(rLoose.json.deadlineAtMs < looseDeadline, 'a later deadline must never widen the budget');
});

test('B4: /bridge/wait-batch shares one granted budget and deadline', async (t) => {
  const { store, calls } = recordingStore();
  const { server } = await startBridge(t, { store });
  const headers = bearer(server.clients.agy.readSecret);
  const batchDeadline = Date.now() + 200;

  const response = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [{ sessionId: 'b4-batch-1' }, { sessionId: 'b4-batch-2' }],
      timeoutMs: 600,
      deadlineAtMs: batchDeadline,
      caller: 'codex',
      waitId: 'b4-batch',
    },
  });
  const call = calls.batch.at(-1);
  assert.equal(response.status, 200, response.text);
  assert.equal(call.deadlineAtMs, batchDeadline);
  assert.equal(call.timeoutMs, response.json.grantedTimeoutMs);
  assert.ok(response.json.requestedTimeoutMs >= 600);
  assert.ok(response.json.grantedTimeoutMs > 0 && response.json.grantedTimeoutMs <= 200);
  assert.equal(response.json.deadlineAtMs, batchDeadline);
  assert.equal(response.json.effectiveTimeoutMs, response.json.grantedTimeoutMs);
  assert.equal(response.json.timeoutMs, response.json.grantedTimeoutMs);
  assert.equal(typeof response.json.elapsedMs, 'number');
  assert.equal(response.json.backgroundRunning, true);
  assert.equal(response.json.results.length, 2);
  for (const result of response.json.results) {
    assert.equal(result.grantedTimeoutMs, response.json.grantedTimeoutMs);
    assert.equal(result.deadlineAtMs, batchDeadline);
  }

  const zero = await requestJson(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    headers,
    body: {
      targets: [{ sessionId: 'b4-batch-zero' }],
      timeoutMs: 0,
      caller: 'codex',
      waitId: 'b4-batch-zero',
    },
  });
  const zeroCall = calls.batch.at(-1);
  assert.equal(zero.status, 200, zero.text);
  assert.equal(zero.json.grantedTimeoutMs, 0);
  assert.equal(zeroCall.timeoutMs, 0, 'a batch zero balance must not be raised to 1000ms');
  assert.notEqual(zero.json.grantedTimeoutMs, 1000);
});

/* ------------------------------------------------------------------ *
 * B-0: trusted confirmation channel detection
 * ------------------------------------------------------------------ */

test('B-0: no trusted host UI reports NO_TRUSTED_CONFIRMATION_CHANNEL instead of CONFIRM_IN_HOST_UI', async (t) => {
  const layout = b0Layout(t, 'b0-none');
  const { server } = await startBridge(t, {
    allowedWorkspaces: [layout.wsMain],
    ...layout.dialogue,
  });
  const readAuth = bearer(server.clients.agy.readSecret);

  const quote = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: readAuth,
    body: { sessionId: layout.sessionId, provider: 'agy', view: 'dialogue' },
  });
  assert.equal(quote.status, 403, quote.text);
  assert.equal(quote.json.confirmationChannel, 'none');
  assert.equal(quote.json.confirmationCode, 'NO_TRUSTED_CONFIRMATION_CHANNEL');
  assert.equal(quote.json.actionRequired, 'REGISTER_WORKSPACE');
  assert.notEqual(quote.json.actionRequired, 'CONFIRM_IN_HOST_UI');
  assert.match(String(quote.json.hint), /No trusted DSH host UI confirmation channel/i);
  assert.doesNotMatch(String(quote.json.hint), /^Confirm this session workspace access in the host UI/);

  // Exec holds a different legacy code (WORKSPACE_NOT_ALLOWED) for old clients
  // but must carry the same explicit no-channel signal and no host-UI prompt.
  const exec = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: bearer(server.clients.agy.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: layout.wsOther,
      callerSessionId: 'b0-caller-none',
    },
  });
  assert.equal(exec.status, 403, exec.text);
  assert.equal(exec.json.code, 'WORKSPACE_NOT_ALLOWED');
  assert.equal(exec.json.confirmationChannel, 'none');
  assert.equal(exec.json.confirmationCode, 'NO_TRUSTED_CONFIRMATION_CHANNEL');
  assert.equal(exec.json.actionRequired, undefined);
  assert.match(String(exec.json.hint), /No trusted DSH host UI confirmation channel/i);
});

test('B-0: a connected trusted host adapter keeps CONFIRM_IN_HOST_UI', async (t) => {
  const layout = b0Layout(t, 'b0-host');
  const { server } = await startBridge(t, {
    allowedWorkspaces: [layout.wsMain],
    hostAdapter: {
      hasHostSessionApi() {
        return true;
      },
    },
    ...layout.dialogue,
  });

  const quote = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: bearer(server.clients.agy.readSecret),
    body: { sessionId: layout.sessionId, provider: 'agy', view: 'dialogue' },
  });
  assert.equal(quote.status, 403, quote.text);
  assert.equal(quote.json.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(quote.json.actionRequired, 'CONFIRM_IN_HOST_UI');
  assert.equal(quote.json.confirmationChannel, 'dsh-host-adapter');
  assert.equal(typeof quote.json.challengeId, 'string');
  assert.ok(quote.json.challengeId.length > 8);
});
