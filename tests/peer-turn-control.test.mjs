/**
 * Wave 2 / tri-codex-steer-wiring: mid-turn control surface (`codex_steer`)
 * and shared persistent-pool PID protection in the job kernel.
 *
 * Coverage:
 *   1. `POST /bridge/peer/codex/steer` rides the consult scope (read -> 403).
 *   2. Active-job table enforces existence / ownership / terminal state.
 *   3. sandbox / approval / approvalPolicy / model / threadId overrides -> 400.
 *   4. ExecTransport surfaces TRANSPORT_UNSUPPORTED through the route.
 *   5. Ended jobs return NO_ACTIVE_TURN.
 *   6. Cancelling one job never force-kills shared app-server pool PIDs and
 *      aborts (graceful turn/interrupt) before any one-shot PID cleanup.
 *   7. AGY MCP route table + DSH host tool are wired to the consult secret.
 *
 * Discipline: no child_process; every test uses an isolated tmp jobsRoot and
 * an injected fake/real driver that never spawns an external process.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { createJobRuntime } from '../dsh-plugin/lib/core/job-runtime.mjs';
import { CodexDriver } from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(ROOT, 'dsh-plugin');
const AGY_CLIENT = path.join(ROOT, 'clients', 'agy-plugin', 'bin', 'tri-agy-mcp.mjs');
const DEFAULT_CALLER_SESSION_ID = 'peer-turn-control-caller';

/** @type {string[]} */
const sandboxes = [];

after(() => {
  for (const sandbox of sandboxes) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  sandboxes.length = 0;
});

function makeGate() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function readMeta(jobsRoot, jobId) {
  return JSON.parse(fs.readFileSync(path.join(jobsRoot, jobId, 'meta.json'), 'utf8'));
}

function makeFakeCodexDriver() {
  const calls = [];
  return {
    calls,
    async probe() {
      return { available: true, provider: 'codex', binPath: '/mock/codex', version: 'test' };
    },
    async consult() {
      return { ok: true, provider: 'codex', text: 'consulted' };
    },
    async review() {
      return { ok: true, provider: 'codex', text: 'reviewed' };
    },
    getConsultJob() {
      return { ok: false, code: 'JOB_NOT_FOUND' };
    },
    async steer(jobHandle, text, options) {
      calls.push({ jobHandle, text, options });
      return { ok: true, supported: true, result: { steered: true } };
    },
  };
}

function makeFakeAgyDriver() {
  return {
    async probe() {
      return { available: true, provider: 'agy', binPath: '/mock/agy', version: 'test' };
    },
    async consult() {
      return { ok: true, provider: 'agy', text: 'consulted' };
    },
    async review() {
      return { ok: true, provider: 'agy', text: 'reviewed' };
    },
    getConsultJob() {
      return { ok: false, code: 'JOB_NOT_FOUND' };
    },
  };
}

async function startHarness(t, { codexDriver, makeCodexDriver } = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-turn-control-'));
  sandboxes.push(sandbox);
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const driver = typeof makeCodexDriver === 'function' ? makeCodexDriver(workspace) : codexDriver || null;
  const agyDriver = makeFakeAgyDriver();
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver,
    codexDriver: driver,
  });
  server.store.registerWorkspace(workspace);

  const post = async (route, secret, body) => {
    const payload = body && typeof body === 'object' ? body : {};
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${secret}` };
    // R4 requires a non-empty caller identity on peer routes; default it in the
    // trusted header so steer keeps rejecting stray body keys as designed.
    if (!Object.prototype.hasOwnProperty.call(payload, 'callerSessionId')) {
      headers['x-bridge-caller-session'] = DEFAULT_CALLER_SESSION_ID;
    }
    const response = await fetch(`${server.url}${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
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

  const harness = {
    sandbox,
    workspace,
    jobsRoot: path.join(sandbox, 'jobs'),
    server,
    agyDriver,
    codexDriver: driver,
    post,
  };
  t.after(async () => {
    try {
      await server.close();
    } catch {
      /* a closed bridge is not a failure */
    }
  });
  return harness;
}

function submitActiveJob(server, workspace, { clientId = 'codex', action = 'consult', handle, register } = {}) {
  const gate = makeGate();
  const submitted = server.jobRuntime.submitJob({
    provider: 'codex',
    action,
    workspaceRoot: workspace,
    prompt: 'steerable consult',
    metadata: {
      source: 'bridge_peer_async',
      clientId,
      callerSessionId: DEFAULT_CALLER_SESSION_ID,
      action,
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
    },
    run: (jobCtx) => {
      if (handle) jobCtx.registerHandle(handle);
      if (typeof register === 'function') register(jobCtx);
      return gate.promise;
    },
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  return { jobId: submitted.jobId, gate };
}

/* ------------------------------------------------------------------ *
 * 1. consult scope
 * ------------------------------------------------------------------ */

test('POST /bridge/peer/codex/steer belongs to the consult scope (read -> 403 INSUFFICIENT_SCOPE)', async (t) => {
  const codexDriver = makeFakeCodexDriver();
  const h = await startHarness(t, { codexDriver });
  const { jobId, gate } = submitActiveJob(h.server, h.workspace, {
    handle: { threadId: 'thr_scope', turnId: 'turn_scope' },
  });

  const readAttempt = await h.post('/bridge/peer/codex/steer', h.server.clients.codex.readSecret, {
    jobId,
    text: 'change course',
  });
  assert.equal(readAttempt.status, 403, readAttempt.text);
  assert.equal(readAttempt.json.ok, false);
  assert.equal(readAttempt.json.code, 'INSUFFICIENT_SCOPE');
  assert.equal(codexDriver.calls.length, 0, 'read scope must never reach the driver');

  const consultAttempt = await h.post('/bridge/peer/codex/steer', h.server.clients.codex.consultSecret, {
    jobId,
    text: 'change course',
  });
  assert.equal(consultAttempt.status, 200, consultAttempt.text);
  assert.equal(consultAttempt.json.ok, true);
  assert.equal(consultAttempt.json.codexDriver, undefined);
  assert.equal(codexDriver.calls.length, 1);
  assert.equal(codexDriver.calls[0].text, 'change course');
  assert.equal(codexDriver.calls[0].jobHandle.sandboxMode, 'read-only');
  assert.equal(codexDriver.calls[0].jobHandle.approvalPolicy, 'never');
  assert.equal(codexDriver.calls[0].jobHandle.threadId, 'thr_scope');
  assert.equal(codexDriver.calls[0].jobHandle.turnId, 'turn_scope');
  gate.resolve({ ok: true });
});

/* ------------------------------------------------------------------ *
 * 2. active-job ownership / existence
 * ------------------------------------------------------------------ */

test('active-job table enforces existence and caller ownership', async (t) => {
  const codexDriver = makeFakeCodexDriver();
  const h = await startHarness(t, { codexDriver });

  const missing = await h.post('/bridge/peer/codex/steer', h.server.clients.codex.consultSecret, {
    jobId: 'cxj_missing_job_0001',
    text: 'hello',
  });
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.code, 'NO_ACTIVE_TURN');

  const foreign = submitActiveJob(h.server, h.workspace, {
    clientId: 'agy',
    handle: { threadId: 'thr_foreign', turnId: 'turn_foreign' },
  });
  const denied = await h.post('/bridge/peer/codex/steer', h.server.clients.codex.consultSecret, {
    jobId: foreign.jobId,
    text: 'hijack',
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.code, 'JOB_OWNERSHIP_DENIED');
  assert.equal(codexDriver.calls.length, 0, 'foreign caller must not reach the driver');

  const owned = await h.post('/bridge/peer/codex/steer', h.server.clients.agy.consultSecret, {
    jobId: foreign.jobId,
    text: 'owner steer',
  });
  assert.equal(owned.status, 200, owned.text);
  assert.equal(owned.json.ok, true);
  assert.equal(codexDriver.calls.length, 1, 'the owning client reaches the driver');
  foreign.gate.resolve({ ok: true });
});

/* ------------------------------------------------------------------ *
 * 3. override rejection
 * ------------------------------------------------------------------ */

test('steer rejects sandbox / approval / model / threadId overrides and forwards only jobId + text', async (t) => {
  const codexDriver = makeFakeCodexDriver();
  const h = await startHarness(t, { codexDriver });
  const { jobId, gate } = submitActiveJob(h.server, h.workspace, {
    handle: { threadId: 'thr_job', turnId: 'turn_job' },
  });
  const secret = h.server.clients.codex.consultSecret;

  const forbiddenCases = [
    ['sandbox', 'danger-full-access'],
    ['sandboxMode', 'workspace-write'],
    ['approval', 'on-request'],
    ['approvalPolicy', 'on-request'],
    ['model', 'gpt-other'],
    ['threadId', 'thr_other'],
    ['turnId', 'turn_other'],
  ];
  for (const [key, value] of forbiddenCases) {
    const response = await h.post('/bridge/peer/codex/steer', secret, { jobId, text: 'override', [key]: value });
    assert.equal(response.status, 400, `${key}: ${response.text}`);
    assert.equal(response.json.ok, false, key);
    assert.equal(response.json.code, 'STEER_OVERRIDE_FORBIDDEN', key);
    assert.equal(response.json.parameter, key, key);
  }
  assert.equal(codexDriver.calls.length, 0, 'rejected overrides must never reach the driver');

  const unknown = await h.post('/bridge/peer/codex/steer', secret, { jobId, text: 'x', extra: true });
  assert.equal(unknown.status, 400, unknown.text);
  assert.equal(unknown.json.code, 'UNEXPECTED_PARAMETER');

  const ok = await h.post('/bridge/peer/codex/steer', secret, { jobId, text: 'focus on tests' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.equal(codexDriver.calls.length, 1);
  const call = codexDriver.calls[0];
  assert.equal(call.text, 'focus on tests');
  assert.equal(call.jobHandle.jobId, jobId);
  assert.equal(call.jobHandle.sandboxMode, 'read-only');
  assert.equal(call.jobHandle.approvalPolicy, 'never');
  assert.equal(call.jobHandle.threadId, 'thr_job');
  assert.equal(call.jobHandle.turnId, 'turn_job');
  gate.resolve({ ok: true });
});

/* ------------------------------------------------------------------ *
 * 4. ExecTransport -> TRANSPORT_UNSUPPORTED
 * ------------------------------------------------------------------ */

test('ExecTransport surfaces TRANSPORT_UNSUPPORTED through /bridge/peer/codex/steer', async (t) => {
  let execDriver = null;
  const h = await startHarness(t, {
    makeCodexDriver: (workspace) => {
      execDriver = new CodexDriver({
        transportMode: 'exec',
        allowedWorkspaces: [workspace],
        probeFn: () => ({ available: true, provider: 'codex', binPath: '/mock/codex', version: 'test' }),
        spawnFn: () => {
          throw new Error('real spawn must not run in peer-turn-control tests');
        },
      });
      return execDriver;
    },
  });
  t.after(async () => {
    if (execDriver && typeof execDriver.close === 'function') {
      try {
        await execDriver.close();
      } catch {
        /* best effort */
      }
    }
  });

  const { jobId, gate } = submitActiveJob(h.server, h.workspace, {
    handle: { threadId: 'thr_exec', turnId: 'turn_exec' },
  });
  const response = await h.post('/bridge/peer/codex/steer', h.server.clients.codex.consultSecret, {
    jobId,
    text: 'change course',
  });
  assert.equal(response.status, 501, response.text);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, 'TRANSPORT_UNSUPPORTED');
  assert.equal(response.json.supported, false);
  gate.resolve({ ok: true });
});

/* ------------------------------------------------------------------ *
 * 5. terminal job -> NO_ACTIVE_TURN (codex_cancel unchanged)
 * ------------------------------------------------------------------ */

test('ended jobs return NO_ACTIVE_TURN and codex_cancel keeps its existing contract', async (t) => {
  const codexDriver = makeFakeCodexDriver();
  const h = await startHarness(t, { codexDriver });
  const { jobId, gate } = submitActiveJob(h.server, h.workspace, {
    handle: { threadId: 'thr_end', turnId: 'turn_end' },
  });

  const cancelled = await h.post('/bridge/peer/codex/cancel', h.server.clients.codex.consultSecret, { jobId });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.ok, true);
  assert.equal(cancelled.json.taskStatus, 'cancelled');

  const ended = await h.post('/bridge/peer/codex/steer', h.server.clients.codex.consultSecret, {
    jobId,
    text: 'too late',
  });
  assert.equal(ended.status, 404, ended.text);
  assert.equal(ended.json.ok, false);
  assert.equal(ended.json.code, 'NO_ACTIVE_TURN');
  assert.equal(codexDriver.calls.length, 0);
  gate.resolve({ ok: true });
});

/* ------------------------------------------------------------------ *
 * 6. job-runtime shared pool PID protection
 * ------------------------------------------------------------------ */

test('job-runtime cancels one job via abort first and never kills shared app-server pool PIDs', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-turn-runtime-'));
  sandboxes.push(sandbox);
  const jobsRoot = path.join(sandbox, 'jobs');
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const events = [];
  const killed = [];
  const runtime = createJobRuntime({
    jobsRoot,
    bootId: 'boot-peer-turn-control',
    killPid: (pid) => {
      killed.push(pid);
      events.push(`kill:${pid}`);
      return { ok: true, pid };
    },
  });

  const gate = makeGate();
  const submitted = runtime.submitJob({
    provider: 'codex',
    action: 'consult',
    workspaceRoot: workspace,
    prompt: 'shared pool protection',
    metadata: { source: 'bridge_peer_async', clientId: 'codex', action: 'consult' },
    run: (jobCtx) => {
      jobCtx.signal.addEventListener('abort', () => events.push('abort'), { once: true });
      jobCtx.registerPid(101);
      jobCtx.registerPid(404, { shared: true });
      jobCtx.registerSharedPid(202, { connectionId: 'pool-1', kind: 'app-server' });
      jobCtx.registerPoolHandle({ pid: 303, connectionId: 'pool-2', kind: 'app-server' });
      jobCtx.registerHandle({ threadId: 'thr_runtime', turnId: 'turn_runtime' });
      return gate.promise;
    },
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));

  const active = runtime.getActiveJob(submitted.jobId);
  assert.equal(active.ok, true);
  assert.equal(active.clientId, 'codex');
  assert.equal(active.provider, 'codex');
  assert.equal(active.action, 'consult');
  assert.equal(active.handle.threadId, 'thr_runtime');
  assert.equal(active.handle.turnId, 'turn_runtime');
  assert.deepEqual(active.pids, [101]);
  assert.deepEqual([...active.sharedPids].sort((a, b) => a - b), [202, 303, 404]);
  assert.equal(active.sharedHandles.length, 2);

  const result = runtime.cancelJob(submitted.jobId, { reason: 'user_cancel' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'cancelled');
  assert.equal(events[0], 'abort', 'abort signal must fire before any PID cleanup');
  assert.deepEqual(killed, [101], 'only one-shot child PIDs may be force-killed');
  assert.deepEqual(events.filter((entry) => entry.startsWith('kill:')), ['kill:101']);

  const meta = readMeta(jobsRoot, submitted.jobId);
  assert.deepEqual(meta.pids, [101]);
  assert.deepEqual([...meta.sharedPids].sort((a, b) => a - b), [202, 303, 404]);
  assert.equal(meta.sharedHandles.length, 2);
  assert.equal(meta.handle.threadId, 'thr_runtime');
  assert.equal(meta.status, 'cancelled');

  const ended = runtime.getActiveJob(submitted.jobId);
  assert.equal(ended.ok, false);
  assert.equal(ended.code, 'NO_ACTIVE_TURN');
  gate.resolve({ ok: true });
});

/* ------------------------------------------------------------------ *
 * 7. tool surfaces: AGY MCP route + DSH host tool
 * ------------------------------------------------------------------ */

test('AGY MCP and DSH host expose a minimal codex_steer wired to the consult route', async (t) => {
  const source = fs.readFileSync(AGY_CLIENT, 'utf8');
  assert.match(source, /name: 'codex_steer'/);
  assert.match(
    source,
    /codex_steer:\s*\{\s*scope:\s*'consult',\s*method:\s*'POST',\s*path:\s*'\/bridge\/peer\/codex\/steer'\s*\}/,
  );

  const codexDriver = makeFakeCodexDriver();
  const h = await startHarness(t, { codexDriver });
  const { jobId, gate } = submitActiveJob(h.server, h.workspace, {
    handle: { threadId: 'thr_tool', turnId: 'turn_tool' },
  });

  const mounted = new Map();
  const ctx = {
    tools: {
      register(definition) {
        mounted.set(definition.name, definition);
      },
    },
  };
  const registry = await registerUnifiedDshTools(ctx, {
    serverHandle: h.server,
    store: h.server.store,
    codexDriver,
    agyDriver: h.agyDriver,
    probes: {
      agy: { available: true, provider: 'agy' },
      codex: { available: true, provider: 'codex' },
    },
  });
  assert.equal(registry.registered.includes('codex_steer'), true);
  const steerTool = mounted.get('codex_steer');
  assert.ok(steerTool, 'codex_steer must be mounted');
  assert.deepEqual(Object.keys(steerTool.parameters.properties).sort(), ['jobId', 'text']);
  assert.equal(steerTool.parameters.additionalProperties, false);

  const rejected = await steerTool.handler({ jobId, text: 'x', sandbox: 'danger-full-access' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'STEER_OVERRIDE_FORBIDDEN');
  assert.equal(codexDriver.calls.length, 0);

  const steered = await steerTool.handler({ jobId, text: 'focus on tools' });
  assert.equal(steered.ok, true, JSON.stringify(steered));
  assert.equal(codexDriver.calls.length, 1);
  assert.equal(codexDriver.calls[0].text, 'focus on tools');
  assert.equal(codexDriver.calls[0].jobHandle.threadId, 'thr_tool');
  assert.equal(codexDriver.calls[0].jobHandle.turnId, 'turn_tool');
  gate.resolve({ ok: true });
});
