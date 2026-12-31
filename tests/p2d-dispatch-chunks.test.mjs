/**
 * P2-D: POST /bridge/chunks/dispatch — contract validation + Wave 0 dispatch.
 *
 * Everything runs in-process against a real HTTP loopback bridge. The
 * controller is local to the test and never touches the installed host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { createHostAdapter } from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';

/* ------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------ */

async function startHarness(t, hostAdapter, store) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2d-dispatch-'));
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const server = await startUnifiedBridgeServer({
    host: '127.0.0.1',
    port: 0,
    discoveryDir: tmpDir,
    allowedWorkspaces: [workspace],
    ...(hostAdapter ? { hostAdapter } : {}),
    store,
  });
  t.after(async () => {
    try {
      await server.close();
    } catch {
      /* best effort */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const discovery = JSON.parse(fs.readFileSync(server.discoveryFiles.agy, 'utf8'));
  return { server, workspace, discovery };
}

async function postDispatch(server, secret, body, route = '/bridge/chunks/dispatch') {
  const response = await fetch(`${server.url}${route}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'x-bridge-caller-session': 'p2d-dispatch-test-session',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function chunk(chunkId, overrides = {}) {
  return {
    chunkId,
    ownedFiles: [`${chunkId}.mjs`],
    verifyCmd: `node --check ${chunkId}.mjs`,
    prompt: `implement ${chunkId}`,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. exec scope
 * ------------------------------------------------------------------ */

test('dispatch route is exec-scoped: read and consult secrets are rejected with 403', async (t) => {
  const calls = [];
  const hostAdapter = {
    async createSession(payload) {
      calls.push(payload);
      return { ok: true, sessionId: 'should-not-exist', promptSent: true };
    },
  };
  const { server, workspace, discovery } = await startHarness(t, hostAdapter);
  const body = { cwd: workspace, chunks: [chunk('alpha')] };

  for (const [label, secret] of [
    ['read', discovery.readSecret],
    ['consult', discovery.consultSecret],
  ]) {
    const result = await postDispatch(server, secret, body);
    assert.equal(result.status, 403, `${label} secret must not reach exec`);
    assert.equal(result.body.code, 'INSUFFICIENT_SCOPE');
    assert.equal(result.body.required, 'exec');
    assert.equal(result.body.granted, label);
  }
  assert.equal(calls.length, 0, 'rejected credentials must not create sessions');
});

/* ------------------------------------------------------------------ *
 * 2. zero-side-effect validation
 * ------------------------------------------------------------------ */

test('contract conflict is rejected with 400 before any session is created', async (t) => {
  const calls = [];
  const hostAdapter = {
    async createSession(payload) {
      calls.push(payload);
      return { ok: true, sessionId: 'should-not-exist', promptSent: true };
    },
  };
  const { server, workspace, discovery } = await startHarness(t, hostAdapter);

  const result = await postDispatch(server, discovery.execSecret, {
    cwd: workspace,
    chunks: [
      chunk('alpha', { ownedFiles: ['shared.mjs'] }),
      chunk('beta', { ownedFiles: ['shared.mjs'] }),
    ],
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, 'FILE_OVERLAP');
  assert.deepEqual(result.body.dispatched, []);
  assert.deepEqual(result.body.targets, []);
  assert.equal(calls.length, 0, 'contract conflicts must have zero side effects');
});

test('missing Wave 0 prompt is rejected with 400 and creates no session', async (t) => {
  const calls = [];
  const hostAdapter = {
    async createSession(payload) {
      calls.push(payload);
      return { ok: true, sessionId: 'should-not-exist', promptSent: true };
    },
  };
  const { server, workspace, discovery } = await startHarness(t, hostAdapter);
  const emptyPrompt = chunk('beta');
  delete emptyPrompt.prompt;

  const result = await postDispatch(server, discovery.execSecret, {
    cwd: workspace,
    chunks: [chunk('alpha'), emptyPrompt],
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, 'CHUNK_PROMPT_REQUIRED');
  assert.deepEqual(result.body.missingChunkIds, ['beta']);
  assert.deepEqual(result.body.dispatched, []);
  assert.deepEqual(result.body.targets, []);
  assert.ok(Array.isArray(result.body.waves));
  assert.equal(calls.length, 0, 'prompt validation must have zero side effects');
});

/* ------------------------------------------------------------------ *
 * 3. Wave 0 concurrent dispatch
 * ------------------------------------------------------------------ */

test('Wave 0 is dispatched concurrently and returns remainingWaves + wait-ready targets', async (t) => {
  let active = 0;
  let maxActive = 0;
  const calls = [];
  const hostAdapter = {
    async createSession(payload) {
      calls.push(payload);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return {
        ok: true,
        reused: false,
        sessionId: `session-${payload.title}`,
        promptSent: true,
      };
    },
  };
  const { server, workspace, discovery } = await startHarness(t, hostAdapter);

  const result = await postDispatch(server, discovery.execSecret, {
    cwd: workspace,
    threadOrConvId: 'conv-p2d',
    titlePrefix: 'tri',
    chunks: [
      chunk('alpha'),
      chunk('beta'),
      chunk('gamma'),
      chunk('delta', { dependsOn: ['alpha'] }),
    ],
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.body.dispatchedWave, 0);
  assert.deepEqual(result.body.waves, [['alpha', 'beta', 'gamma'], ['delta']]);
  assert.deepEqual(result.body.remainingWaves, [['delta']]);
  assert.deepEqual(result.body.layers, [['alpha', 'beta', 'gamma'], ['delta']]);
  assert.equal(result.body.partialFailure, undefined);

  assert.equal(result.body.dispatched.length, 3);
  assert.deepEqual(
    result.body.dispatched.map((item) => [item.chunkId, item.ok, item.sessionId, item.promptSent]),
    [
      ['alpha', true, 'session-tri:alpha', true],
      ['beta', true, 'session-tri:beta', true],
      ['gamma', true, 'session-tri:gamma', true],
    ],
  );
  assert.deepEqual(result.body.targets, [
    { chunkId: 'alpha', sessionId: 'session-tri:alpha', sinceSeq: 0 },
    { chunkId: 'beta', sessionId: 'session-tri:beta', sinceSeq: 0 },
    { chunkId: 'gamma', sessionId: 'session-tri:gamma', sinceSeq: 0 },
  ]);
  assert.equal(maxActive, 3, 'Wave 0 must fan out concurrently');
  assert.equal(calls.length, 3);

  for (const payload of calls) {
    assert.equal(payload.cwd, workspace);
    assert.equal(payload.workspaceRoot, undefined);
    assert.equal(payload.clientId, 'agy');
    assert.equal(payload.threadOrConvId, 'conv-p2d');
    assert.match(payload.prompt, /^implement /);
  }
  assert.deepEqual(
    calls.map((payload) => payload.title),
    ['tri:alpha', 'tri:beta', 'tri:gamma'],
  );
});
test('workers share a parent conversation without replacing its binding or waiting for rejected prompts', async (t) => {
  const store = new BridgeStore();
  const agents = new Map();
  const prompts = [];
  const services = {
    sessionController: {
      async create() {
        const id = 'host-' + (agents.size + 1);
        agents.set(id, { session: { id, header: { id } } });
        return { sessionId: id };
      },
      async prompt({ sessionId, content }) {
        prompts.push(sessionId);
        return { accepted: content[0].text !== 'reject' };
      },
    },
    agents,
    workspaceRegistry: { resolveByPath: (dir) => ({ workspaceId: 'ws', path: dir }) },
    permissionPresets: { set: () => true, current: () => 'workspace-write' },
    approval: { setPolicy: () => true, getPolicy: () => 'ask' },
  };
  const adapter = createHostAdapter({ get: (name) => services[name] }, store);
  t.after(() => { adapter.dispose(); store.dispose(); });
  const { server, workspace, discovery } = await startHarness(t, adapter, store);
  store.registerWorkspace(workspace, { source: 'host' });
  const scope = { workspaceRoot: workspace, clientId: 'agy', threadOrConvId: 'parent' };
  const primary = store.createSession(scope);
  const post = (chunks) => postDispatch(server, discovery.execSecret, {
    cwd: workspace, threadOrConvId: scope.threadOrConvId, chunks,
  });
  const accepted = await post([chunk('first'), chunk('second')]);
  assert.equal(accepted.body.ok, true, JSON.stringify(accepted.body));
  assert.equal(new Set(accepted.body.targets.map(x => x.sessionId)).size, 2);
  assert.equal(store.resolveBoundSession(scope).sessionId, primary.sessionId);
  const rejected = chunk('reject', { prompt: 'reject' });
  const partial = await post([chunk('ok'), rejected]);
  assert.equal(partial.body.ok, false);
  assert.equal(partial.body.partialFailure, true);
  assert.deepEqual(partial.body.targets.map(x => x.chunkId), ['ok']);
  assert.equal(partial.body.dispatched[1].code, 'HOST_CALL_FAILED');
  const none = await post([rejected]);
  assert.equal(none.status, 400);
  assert.equal(none.body.ok, false);
  assert.deepEqual(none.body.targets, []);
  const direct = await postDispatch(server, discovery.execSecret, {
    cwd: workspace, prompt: 'reject', requestId: 'refused', waitTimeoutSec: 5,
  }, '/bridge/session/create');
  assert.equal(direct.body.ok, false);
  assert.equal(direct.body.promptSent, false);
  assert.equal(direct.body.code, 'HOST_CALL_FAILED');
  assert.ok(direct.body.sessionId);
  assert.equal(direct.body.waitId, undefined);
  assert.equal(prompts.length, 6);
  assert.equal(store.resolveBoundSession(scope).sessionId, primary.sessionId);
});


test('a partial Wave 0 failure returns 200 + partialFailure and only successful targets', async (t) => {
  const hostAdapter = {
    async createSession(payload) {
      if (payload.title.endsWith(':beta')) {
        return { ok: false, code: 'SESSION_FAILED', error: 'boom' };
      }
      return { ok: true, sessionId: `session-${payload.title}`, promptSent: true };
    },
  };
  const { server, workspace, discovery } = await startHarness(t, hostAdapter);

  const result = await postDispatch(server, discovery.execSecret, {
    cwd: workspace,
    titlePrefix: 'tri',
    chunks: [chunk('alpha'), chunk('beta')],
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.partialFailure, true);
  assert.equal(result.body.dispatched.length, 2);
  assert.equal(result.body.dispatched[1].code, 'SESSION_FAILED');
  assert.deepEqual(result.body.targets, [
    { chunkId: 'alpha', sessionId: 'session-tri:alpha', sinceSeq: 0 },
  ]);
});
