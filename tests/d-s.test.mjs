/**
 * Batch D / Chunk S — server-side closeout for the main bridge.
 *
 * Covers:
 *   - pilots capability view in discovery / status / settings and `/bridge/pilots`
 *   - HTTP early-disconnect cleanup on `/bridge/wait` and `/bridge/wait-batch`
 *     (normal POST must NOT be treated as a disconnect; background session survives)
 *   - explicit 0ms budget on `/bridge/peer/<provider>/wait`
 *   - `/bridge/chunks/dispatch` returns targets[].sinceSeq (0 for new, real lastSeq for reuse)
 *   - `/bridge/handoff/draft` exposes both top-level `brief` and `handoff`
 *
 * Everything runs in-process against a loopback HTTP bridge and an isolated
 * `os.tmpdir()` tree. Nothing reads or writes the default home directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startHarness(t, extra = {}) {
  const tmpDir = tempRoot('dsh-d-s-');
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const server = await startUnifiedBridgeServer({
    host: '127.0.0.1',
    port: 0,
    discoveryDir: tmpDir,
    allowedWorkspaces: [workspace],
    settingsPath: path.join(tmpDir, 'dsh-bridge-settings.json'),
    stateDir: path.join(tmpDir, 'bridge-state'),
    pilotRuntimeDir: path.join(tmpDir, 'pilot-runtime'),
    jobsRoot: path.join(tmpDir, 'jobs'),
    ...extra,
  });
  t.after(async () => {
    try {
      await server.close();
    } catch {
      /* best effort */
    }
    try {
      server.store?.dispose?.();
    } catch {
      /* best effort */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const agyDiscovery = JSON.parse(fs.readFileSync(server.discoveryFiles.agy, 'utf8'));
  const codexDiscovery = JSON.parse(fs.readFileSync(server.discoveryFiles.codex, 'utf8'));
  return { server, workspace, tmpDir, agyDiscovery, codexDiscovery };
}

async function httpJson(server, method, pathname, secret, body, extraHeaders = {}) {
  const headers = {};
  if (secret) headers.authorization = `Bearer ${secret}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, extraHeaders);
  const response = await fetch(`${server.url}${pathname}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
}

async function pollReceipt(server, secret, waitId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const response = await httpJson(
      server,
      'GET',
      `/bridge/wait/receipt?waitId=${encodeURIComponent(waitId)}`,
      secret,
    );
    last = response;
    if (response.status === 200 && response.body?.found === true) return response.body.receipt;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`receipt ${waitId} was not recorded (last: ${JSON.stringify(last)})`);
}

function contractChunk(chunkId, overrides = {}) {
  return {
    chunkId,
    ownedFiles: [`${chunkId}.mjs`],
    verifyCmd: `node --check ${chunkId}.mjs`,
    prompt: `implement ${chunkId}`,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. Normal POST on /bridge/wait is not misclassified as a disconnect
 * ------------------------------------------------------------------ */

test('normal POST /bridge/wait completes on a live reply instead of being aborted', async (t) => {
  const { server, workspace, agyDiscovery } = await startHarness(t);
  const created = server.store.createSession({ workspaceRoot: workspace, clientId: 'agy' });
  assert.equal(created.ok, true);
  const sessionId = created.sessionId;
  server.store.noteSessionActivity(sessionId, true);

  const pending = fetch(`${server.url}/bridge/wait`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agyDiscovery.readSecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId,
      sinceSeq: 0,
      timeoutMs: 5000,
      waitId: 'ds-normal-wait',
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 80));
  server.store.appendMessage(sessionId, { role: 'assistant', text: 'done' });
  server.store.noteSessionActivity(sessionId, false);
  server.store.wakeWaiters?.();

  const response = await pending;
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.cancelled === true, false, 'a normal POST must not abort the wait');
  assert.equal(body.replyReceived, true, 'the live reply must be collected');
  assert.equal(body.clientDisconnected === true, false);
});

/* ------------------------------------------------------------------ *
 * 2. Client disconnect aborts only the waiter; the session keeps running
 * ------------------------------------------------------------------ */

test('single /bridge/wait cleans up on res.close and leaves the session running', async (t) => {
  const { server, workspace, agyDiscovery } = await startHarness(t);
  const created = server.store.createSession({ workspaceRoot: workspace, clientId: 'agy' });
  const sessionId = created.sessionId;
  server.store.noteSessionActivity(sessionId, true);

  const controller = new AbortController();
  const pending = fetch(`${server.url}/bridge/wait`, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      authorization: `Bearer ${agyDiscovery.readSecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId,
      sinceSeq: 0,
      timeoutMs: 6000,
      waitId: 'ds-single-disconnect',
    }),
  });
  pending.catch(() => {});
  setTimeout(() => controller.abort(), 100);
  try {
    await pending;
  } catch {
    /* expected: the client side was aborted */
  }

  const receipt = await pollReceipt(server, agyDiscovery.readSecret, 'ds-single-disconnect');
  assert.equal(receipt.latestSnapshot?.cancelled, true, 'the waiter must end as cancelled');
  assert.equal(receipt.latestSnapshot?.code, 'WAIT_CANCELLED');
  assert.ok(receipt.durationMs < 2000, `waiter returned late: ${receipt.durationMs}ms`);
  assert.equal(
    server.store.getSession(sessionId)?.running,
    true,
    'the background DSH session must keep running after the HTTP client disconnects',
  );
});

test('batch /bridge/wait-batch cleans up on res.close and leaves the session running', async (t) => {
  const { server, workspace, agyDiscovery } = await startHarness(t);
  const created = server.store.createSession({ workspaceRoot: workspace, clientId: 'agy' });
  const sessionId = created.sessionId;
  server.store.noteSessionActivity(sessionId, true);

  const controller = new AbortController();
  const pending = fetch(`${server.url}/bridge/wait-batch`, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      authorization: `Bearer ${agyDiscovery.readSecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      mode: 'all',
      targets: [{ sessionId }],
      timeoutSec: 6,
      waitId: 'ds-batch-disconnect',
    }),
  });
  pending.catch(() => {});
  setTimeout(() => controller.abort(), 100);
  try {
    await pending;
  } catch {
    /* expected */
  }

  const receipt = await pollReceipt(server, agyDiscovery.readSecret, 'ds-batch-disconnect');
  assert.equal(receipt.latestSnapshot?.cancelled, true, 'the batch waiter must end as cancelled');
  assert.equal(receipt.latestSnapshot?.code, 'WAIT_CANCELLED');
  assert.ok(receipt.durationMs < 2000, `batch waiter returned late: ${receipt.durationMs}ms`);
  assert.equal(
    server.store.getSession(sessionId)?.running,
    true,
    'the background DSH session must survive a batch client disconnect',
  );
});

/* ------------------------------------------------------------------ *
 * 3. Peer wait obeys an explicit zero budget
 * ------------------------------------------------------------------ */

test('peer wait with timeoutMs:0 uses a zero effective budget (no 1s floor)', async (t) => {
  const { server, workspace, codexDiscovery } = await startHarness(t);
  const submitted = server.jobRuntime.submitJob({
    provider: 'codex',
    action: 'consult',
    workspaceRoot: workspace,
    prompt: 'hold this job open',
    metadata: { clientId: 'codex', callerSessionId: 'peer-caller' },
    run: async (jobContext) => {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        timer.unref?.();
        jobContext.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    },
  });
  assert.equal(submitted.ok, true, `job submit failed: ${submitted.code || ''}`);
  const jobId = submitted.jobId;
  assert.ok(jobId);
  try {
    const startedAt = Date.now();
    const response = await httpJson(
      server,
      'POST',
      '/bridge/peer/codex/wait',
      codexDiscovery.consultSecret,
      { jobId, timeoutMs: 0, callerSessionId: 'peer-caller' },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(response.status, 200);
    assert.equal(response.body.requestedWaitMs, 0);
    assert.equal(response.body.effectiveWaitMs, 0, '0ms must not be inflated to the 1s floor');
    assert.ok(elapsedMs < 900, `zero-budget wait parked too long: ${elapsedMs}ms`);
  } finally {
    try {
      await Promise.resolve(server.jobRuntime.cancelJob(jobId, { reason: 'test_complete' }));
    } catch {
      /* best effort */
    }
  }
});

/* ------------------------------------------------------------------ *
 * 4. Chunk dispatch returns pre-dispatch sinceSeq per target
 * ------------------------------------------------------------------ */

test('dispatch returns sinceSeq (reused baseline = real lastSeq, new = 0)', async (t) => {
  let reusedBaseline = null;
  const hostAdapter = {
    async createSession(payload) {
      if (payload.sessionId === reusedBaseline) {
        return { ok: true, sessionId: payload.sessionId, reused: true, promptSent: true };
      }
      return { ok: true, sessionId: 'fresh-dispatch-session', promptSent: true };
    },
  };
  const { server, workspace, agyDiscovery } = await startHarness(t, { hostAdapter });
  const created = server.store.createSession({ workspaceRoot: workspace, clientId: 'agy' });
  assert.equal(created.ok, true);
  reusedBaseline = created.sessionId;
  for (let index = 0; index < 3; index += 1) {
    server.store.appendMessage(created.sessionId, { role: 'assistant', text: `history ${index}` });
  }
  assert.equal(server.store.getSession(created.sessionId).lastSeq, 3);

  const response = await httpJson(
    server,
    'POST',
    '/bridge/chunks/dispatch',
    agyDiscovery.execSecret,
    {
      cwd: workspace,
      chunks: [
        contractChunk('reused', { sessionId: created.sessionId }),
        contractChunk('fresh'),
      ],
    },
    { 'x-bridge-caller-session': 'ds-dispatch-session' },
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(response.body.targets.length, 2);
  const reusedTarget = response.body.targets.find((item) => item.chunkId === 'reused');
  const freshTarget = response.body.targets.find((item) => item.chunkId === 'fresh');
  assert.equal(reusedTarget.sinceSeq, 3, 'a reused session must carry its real pre-dispatch lastSeq');
  assert.equal(freshTarget.sinceSeq, 0, 'a brand-new empty session starts at 0');
  const reusedDispatch = response.body.dispatched.find((item) => item.chunkId === 'reused');
  assert.equal(reusedDispatch.sinceSeq, 3);
  assert.equal(reusedDispatch.reused, true);
});

/* ------------------------------------------------------------------ *
 * 5. Handoff response has both top-level brief and handoff
 * ------------------------------------------------------------------ */

test('handoff draft response exposes top-level brief and the handoff object', async (t) => {
  const { server, workspace, agyDiscovery } = await startHarness(t);
  const response = await httpJson(
    server,
    'POST',
    '/bridge/handoff/draft',
    agyDiscovery.execSecret,
    {
      action: 'prepare',
      sourceSessionId: 'ds-handoff-source',
      handoffKey: 'ds-handoff-key',
      sourceSession: {
        workspaceRoots: [workspace],
        workspaceRootsComplete: true,
      },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(typeof response.body.brief, 'string', 'top-level brief must be a string');
  assert.ok(response.body.brief.length > 0);
  assert.ok(response.body.handoff && typeof response.body.handoff === 'object');
  assert.equal(response.body.handoff.brief, response.body.brief);
  assert.equal(response.body.handoff.sourceSessionId, 'ds-handoff-source');
});

/* ------------------------------------------------------------------ *
 * 6. Pilots capability view + /bridge/pilots evidence recording
 * ------------------------------------------------------------------ */

test('pilots view reaches discovery/status/settings and /bridge/pilots records evidence', async (t) => {
  const { server, agyDiscovery } = await startHarness(t);
  const readSecret = agyDiscovery.readSecret;
  const execSecret = agyDiscovery.execSecret;

  const initial = await httpJson(server, 'GET', '/bridge/pilots', readSecret);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.ok, true);
  assert.equal(initial.body.productScope, 'dsh-agy-codex');
  assert.equal(initial.body.pilots.codexLongWait.capabilityState, 'unverified');
  assert.equal(initial.body.capabilityView.codexLongWait, false);

  const settingsBefore = await httpJson(server, 'GET', '/bridge/settings', readSecret);
  assert.equal(settingsBefore.status, 200);
  assert.equal(settingsBefore.body.pilots.codexLongWait.capabilityState, 'unverified');
  assert.equal(settingsBefore.body.pilotCapability.codexLongWait, false);

  // Enable the switch, then record verified evidence through the new route.
  const patched = await httpJson(server, 'POST', '/bridge/settings', execSecret, {
    action: 'patch',
    patch: { overrides: { 'pilots.codexLongWait': true } },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.pilots.codexLongWait.effectiveEnabled, true);
  assert.equal(patched.body.pilots.codexLongWait.effectiveActive, false);

  const recorded = await httpJson(server, 'POST', '/bridge/pilots', execSecret, {
    action: 'record',
    pilotId: 'codexLongWait',
    capabilityState: 'verified',
    evidenceType: 'host-budget-probe',
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.body.ok, true);
  assert.equal(recorded.body.pilots.codexLongWait.capabilityState, 'verified');
  assert.equal(recorded.body.pilots.codexLongWait.effectiveActive, true);

  const status = await httpJson(server, 'GET', '/bridge/status', readSecret);
  assert.equal(status.status, 200);
  assert.equal(status.body.pilots.codexLongWait.effectiveActive, true);
  assert.equal(status.body.pilotCapability.codexLongWait, true);

  const settingsAfter = await httpJson(server, 'GET', '/bridge/settings', readSecret);
  assert.equal(settingsAfter.body.pilots.codexLongWait.effectiveActive, true);
  assert.equal(settingsAfter.body.pilotCapability.codexLongWait, true);

  const discovery = JSON.parse(fs.readFileSync(server.discoveryFiles.agy, 'utf8'));
  assert.equal(discovery.pilots.codexLongWait, true, 'discovery keeps the compact boolean view');
  assert.equal(discovery.pilotDetails.codexLongWait.capabilityState, 'verified');
  assert.equal(discovery.pilotDetails.codexLongWait.effectiveActive, true);

  const evidenceQuery = await httpJson(
    server,
    'GET',
    '/bridge/pilots?pilotId=codexLongWait',
    readSecret,
  );
  assert.equal(evidenceQuery.status, 200);
  assert.equal(evidenceQuery.body.evidence.codexLongWait.read.capabilityState, 'verified');
});
