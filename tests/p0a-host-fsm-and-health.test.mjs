/**
 * P0-A2 acceptance tests:
 *   - Host Adapter session-scoped permission FSM (retryable auto-recovery)
 *   - Single-session denial isolation (no cross-session leakage)
 *   - Canonical real-path exact-first + longest legal ancestor matching
 *   - CapabilityHealth L2 failure never blocks L0/L1 boot
 *   - Cold-start consult rejects unregistered directories (isolated text path stays legal)
 *
 * Run: node --test --test-isolation=none tests/p0a-host-fsm-and-health.test.mjs
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DshHostAdapter,
  createHostAdapter,
} from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import {
  CapabilityHealthRegistry,
  buildBridgeHealth,
  withTimeoutProbe,
} from '../dsh-plugin/lib/core/capability-health.mjs';
import { CodexDriver } from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';
import { apply } from '../dsh-plugin/index.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p0a-host-'));
const cleanupPaths = [];

after(() => {
  for (const target of cleanupPaths.splice(0)) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

function createFsPolicyMock({ failSetPolicyTimes = 0 } = {}) {
  const calls = [];
  const state = { permissionMode: '', approvalPolicy: '' };
  let setPolicyCalls = 0;
  const hostSession = { id: 'host-fsm-1' };
  const agent = { session: hostSession };
  const services = {
    sessionController: {
      async create() {
        return { sessionId: 'host-fsm-1' };
      },
      async prompt(request) {
        calls.push(['prompt', request]);
        return { accepted: true };
      },
      async cancelTurn() {
        return { ok: true };
      },
    },
    agents: {
      get(id) {
        return id === 'host-fsm-1' ? agent : undefined;
      },
    },
    permissionPresets: {
      set(session, value) {
        calls.push(['setPreset', value]);
        state.permissionMode = value;
        return true;
      },
      current() {
        return state.permissionMode;
      },
    },
    approval: {
      setPolicy(target, value) {
        calls.push(['setPolicy', value]);
        setPolicyCalls += 1;
        if (setPolicyCalls <= failSetPolicyTimes) throw new Error('host temporarily unavailable');
        state.approvalPolicy = value;
        return true;
      },
      getPolicy() {
        return state.approvalPolicy;
      },
    },
  };
  const ctx = {
    services,
    calls,
    get(name) {
      return services[name] || null;
    },
    on() {
      return () => {};
    },
  };
  return {
    ctx,
    calls,
    state,
    get setPolicyCalls() {
      return setPolicyCalls;
    },
  };
}

function createIsolationMock() {
  const sessions = new Map();
  const hostIds = ['host-denied', 'host-allowed'];
  let createIndex = 0;
  const services = {
    sessionController: {
      async create() {
        const id = hostIds[createIndex] || `host-extra-${createIndex}`;
        createIndex += 1;
        sessions.set(id, { id, approvalPolicy: '' });
        return { sessionId: id };
      },
      async prompt() {
        return { accepted: true };
      },
      async cancelTurn() {
        return { ok: true };
      },
    },
    agents: {
      get(id) {
        const session = sessions.get(id);
        return session ? { session } : undefined;
      },
    },
    permissionPresets: {
      set() {
        return true;
      },
      current() {
        return 'workspace-write';
      },
    },
    approval: {
      setPolicy(agent, value) {
        if (agent.session.id === 'host-denied') return { ok: false };
        const row = sessions.get(agent.session.id);
        if (!row) return { ok: false };
        row.approvalPolicy = value;
        return true;
      },
      getPolicy(agent) {
        return sessions.get(agent.session.id)?.approvalPolicy || '';
      },
    },
  };
  const ctx = {
    services,
    get(name) {
      return services[name] || null;
    },
    on() {
      return () => {};
    },
  };
  return { ctx, sessions };
}

function createBootCordis(cwd) {
  const registered = [];
  const services = {
    sessionController: {
      async create() {
        return { sessionId: 'host-boot-session' };
      },
      async prompt() {
        return { accepted: true };
      },
      async cancelTurn() {
        return { ok: true };
      },
    },
    agents: { get: () => null },
  };
  const ctx = {
    cwd,
    get(name) {
      return services[name] || null;
    },
    on() {
      return () => {};
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return true;
      },
    },
    provide() {
      return undefined;
    },
    effect(fn) {
      try {
        return fn();
      } catch {
        return () => {};
      }
    },
  };
  return { ctx, registered };
}

// ---------------------------------------------------------------------------
// 1. Permission FSM: retryable -> automatic recovery
// ---------------------------------------------------------------------------

test('Host Adapter permission FSM recovers automatically from retryable', async (t) => {
  const mock = createFsPolicyMock({ failSetPolicyTimes: 1 });
  const store = new BridgeStore();
  const adapter = createHostAdapter(mock.ctx, store, {
    retryBaseMs: 10,
    retryMaxMs: 40,
    maxRetries: 3,
  });
  t.after(() => {
    adapter.dispose();
    store.dispose();
  });

  const created = await adapter.createSession({
    cwd: path.join(sandbox, 'fsm-ws'),
    clientId: 'agy',
    prompt: 'should not be delivered yet',
  });
  assert.equal(created.ok, false);
  assert.equal(created.code, 'PERMISSION_NOT_CONFIRMED');
  assert.equal(created.permissionState, 'retryable');
  const firstState = adapter.getPermissionState(created.sessionId);
  assert.equal(firstState.status, 'retryable');
  assert.equal(firstState.reason, 'SETTER_ERROR');
  assert.equal(mock.calls.some(([name]) => name === 'prompt'), false);
  const record = store.getSession(created.sessionId);
  assert.equal(record.permissionBlocked, undefined, 'permanent permissionBlocked flag must be gone');
  assert.equal(record.permissionState, 'retryable');

  const recovered = await waitFor(
    () => adapter.getPermissionState(created.sessionId)?.status === 'confirmed',
  );
  assert.equal(recovered, true, 'background retry must confirm once the host recovers');
  assert.ok(mock.setPolicyCalls >= 2, 'policy setter must be retried');
  assert.equal(adapter.getPermissionState(created.sessionId).verification, 'readback');
  assert.equal(adapter.getPermissionState(created.sessionId).reason, '');

  const sent = await adapter.sendMessage({ sessionId: created.sessionId, text: 'after recovery' });
  assert.equal(sent.ok, true);
  assert.equal(sent.transport, 'host');
  assert.ok(mock.calls.some(([name]) => name === 'prompt'), 'confirmed session may now prompt');
});

// ---------------------------------------------------------------------------
// 2. Session isolation: denied session must not pollute another session
// ---------------------------------------------------------------------------

test('one session denied does not poison another session confirmation', async (t) => {
  const mock = createIsolationMock();
  const store = new BridgeStore();
  const adapter = createHostAdapter(mock.ctx, store, {
    retryBaseMs: 5,
    retryMaxMs: 20,
    maxRetries: 2,
  });
  t.after(() => {
    adapter.dispose();
    store.dispose();
  });

  const denied = await adapter.createSession({ cwd: path.join(sandbox, 'iso-ws'), clientId: 'agy' });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'PERMISSION_NOT_CONFIRMED');
  assert.equal(denied.permissionState, 'denied');
  assert.equal(adapter.getPermissionState(denied.sessionId).status, 'denied');
  assert.equal(adapter.getPermissionState(denied.sessionId).reason, 'SETTER_REJECTED');

  const allowed = await adapter.createSession({ cwd: path.join(sandbox, 'iso-ws'), clientId: 'codex' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.permissionConfirmed, true);
  assert.equal(adapter.getPermissionState(allowed.sessionId).status, 'confirmed');

  // The denied session stays denied; the confirmed session stays usable.
  assert.equal(adapter.getPermissionState(denied.sessionId).status, 'denied');
  const deniedSend = await adapter.sendMessage({ sessionId: denied.sessionId, text: 'blocked' });
  assert.equal(deniedSend.ok, false);
  assert.equal(deniedSend.accepted, false);
  assert.equal(deniedSend.code, 'PERMISSION_NOT_CONFIRMED');
  const allowedSend = await adapter.sendMessage({ sessionId: allowed.sessionId, text: 'allowed' });
  assert.equal(allowedSend.ok, true);
  assert.equal(allowedSend.transport, 'host');

  // Explicit revocation is also session-scoped.
  adapter.revokeSessionPermission(allowed.sessionId, 'user revoked');
  assert.equal(adapter.getPermissionState(allowed.sessionId).status, 'revoked');
  assert.equal((await adapter.sendMessage({ sessionId: allowed.sessionId, text: 'after revoke' })).ok, false);
});

// ---------------------------------------------------------------------------
// 3. Canonical real path: exact first, then longest legal ancestor
// ---------------------------------------------------------------------------

test('ensureWorkspace matches exact first then longest legal ancestor on canonical paths', (t) => {
  const root = path.join(sandbox, 'ancestor-root');
  const child = path.join(root, 'child');
  fs.mkdirSync(child, { recursive: true });

  const store = new BridgeStore();
  const ctx = {
    get(name) {
      if (name !== 'workspaceRegistry') return null;
      return {
        resolveByPath() {
          return null;
        },
        list() {
          return [
            { workspaceId: 'ws-parent', path: root },
            { workspaceId: 'ws-child', path: child },
          ];
        },
      };
    },
    on() {
      return () => {};
    },
  };
  const adapter = createHostAdapter(ctx, store);
  t.after(() => {
    adapter.dispose();
    store.dispose();
  });

  const exactParent = adapter.ensureWorkspace(root);
  assert.equal(exactParent.source, 'host');
  assert.equal(exactParent.workspaceId, 'ws-parent');
  assert.equal(exactParent.matchedBy, 'exact');

  const exactChild = adapter.ensureWorkspace(child);
  assert.equal(exactChild.workspaceId, 'ws-child');
  assert.equal(exactChild.matchedBy, 'exact');

  // Non-existent descendant resolves through its nearest existing real ancestor.
  const deep = path.join(child, 'not-created', 'deep');
  const childAncestor = adapter.ensureWorkspace(deep);
  assert.equal(childAncestor.workspaceId, 'ws-child');
  assert.equal(childAncestor.matchedBy, 'ancestor');
  assert.equal(path.resolve(childAncestor.workspaceRoot), path.resolve(child));

  const sibling = path.join(root, 'sibling', 'leaf');
  const parentAncestor = adapter.ensureWorkspace(sibling);
  assert.equal(parentAncestor.workspaceId, 'ws-parent');
  assert.equal(parentAncestor.matchedBy, 'ancestor');

  // autoRegister defaults to false: lookups never silently widen exec roots.
  assert.deepEqual(store.listWorkspaces(), []);
});

// ---------------------------------------------------------------------------
// 4. CapabilityHealth registry & L2 failure isolation
// ---------------------------------------------------------------------------

test('CapabilityHealthRegistry tracks rings and builds credential-free BridgeHealth', async () => {
  const registry = new CapabilityHealthRegistry({ now: () => 1000 });
  registry.markReady('Transport');
  registry.recordFailure('SQLite', new Error('token=SECRET_VALUE'));
  assert.equal(registry.get('SQLite').status, 'degraded');
  assert.equal(registry.get('SQLite').consecutiveFailures, 1);
  registry.recordFailure('SQLite', new Error('second failure'));
  registry.recordFailure('SQLite', new Error('third failure'));
  const sqlite = registry.get('SQLite');
  assert.equal(sqlite.status, 'circuit_open');
  assert.ok(sqlite.circuitOpenUntil > 1000);
  assert.equal(registry.get('Transport').status, 'ready');

  const health = registry.bridgeHealth({
    now: 1000,
    bootId: 'boot-1',
    reachable: true,
    authenticated: true,
    readonlyAvailable: true,
    execAvailable: true,
    workspaceAuthorized: true,
    supportedTools: ['b', 'a', 'a'],
    policyVersion: 'p0a-1',
  });
  assert.equal(health.bootId, 'boot-1');
  assert.equal(health.expiresAt, 1000 + 15000);
  assert.deepEqual(health.supportedTools, ['b', 'a']);
  assert.equal(health.capabilities.L0.Transport.status, 'ready');
  assert.equal(health.capabilities.L2.SQLite.status, 'circuit_open');
  assert.equal(JSON.stringify(health).includes('SECRET_VALUE'), false);
  assert.equal(JSON.stringify(health).includes('second failure'), false);

  const offline = buildBridgeHealth({ now: 1000, reachable: false });
  assert.equal(offline.expiresAt, 1000 + 45000);

  const timedOut = await withTimeoutProbe(() => new Promise(() => {}), 10);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.code, 'PROBE_TIMEOUT');
  const good = await withTimeoutProbe(async () => 42, 100);
  assert.equal(good.ok, true);
  assert.equal(good.value, 42);
});

test('L2 optional module failure degrades SQLite without blocking L0/L1 boot', async () => {
  const workspace = path.join(sandbox, 'boot-ws');
  fs.mkdirSync(workspace, { recursive: true });
  const discoveryDir = path.join(sandbox, 'boot-discovery');
  const brokenDeltaPath = path.join(sandbox, 'delta-as-directory');
  fs.mkdirSync(brokenDeltaPath, { recursive: true });

  const { ctx } = createBootCordis(workspace);
  let service = null;
  try {
    service = await apply(ctx, {
      port: 0,
      discoveryDir,
      allowedWorkspaces: [workspace],
      peerTools: false,
      progressRules: false,
      deltaLedgerPath: brokenDeltaPath,
    });

    const registry = service.capabilityHealth;
    assert.ok(registry instanceof CapabilityHealthRegistry);
    assert.equal(registry.get('SQLite').status, 'degraded');
    assert.equal(service.deltaLedger, null);
    for (const name of ['Transport', 'Auth', 'WorkspacePolicy', 'Health', 'Exec', 'ReadonlyIO', 'Session']) {
      assert.equal(registry.get(name).status, 'ready', `${name} must remain ready`);
    }

    const snapshot = service.getBridgeHealth();
    assert.equal(snapshot.reachable, true);
    assert.equal(snapshot.authenticated, true);
    assert.equal(snapshot.bootId, service.bootId);
    assert.ok(snapshot.supportedTools.length > 0);
    assert.equal(snapshot.capabilities.L2.SQLite.status, 'degraded');

    // Plugin wiring uses the unified read policy: unregistered cold consult is denied.
    const unregisteredGit = path.join(sandbox, 'boot-unregistered-git');
    fs.mkdirSync(path.join(unregisteredGit, '.git'), { recursive: true });
    const gate = service.codexDriver._evaluateWorkspaceGate({
      cwd: unregisteredGit,
      sandboxMode: 'read-only',
      mode: 'codex_consult',
      peerReadOnlyGate: true,
    });
    assert.equal(gate.ok, false);
  } finally {
    if (service && !service.disposed) await service.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Cold-start consult policy gate
// ---------------------------------------------------------------------------

test('cold-start consult rejects unregistered directories but keeps isolated text path', (t) => {
  const gitDir = path.join(sandbox, 'consult-unregistered-git');
  fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
  const plainDir = path.join(sandbox, 'consult-plain');
  fs.mkdirSync(plainDir, { recursive: true });

  const deniedDriver = new CodexDriver({
    allowedWorkspaces: [],
    isRegisteredWorkspace: () => false,
    checkReadAccess: () => ({ allowed: false, code: 'WORKSPACE_UNREGISTERED' }),
    // Legacy cold-consult escape hatch must no longer authorize unregistered dirs.
    allowColdReadOnlyConsult: () => true,
  });
  const deniedGit = deniedDriver._evaluateWorkspaceGate({
    cwd: gitDir,
    sandboxMode: 'read-only',
    mode: 'codex_consult',
    peerReadOnlyGate: true,
  });
  assert.equal(deniedGit.ok, false);
  assert.equal(deniedGit.code, 'WORKSPACE_OUT_OF_SCOPE');

  const allowedDriver = new CodexDriver({
    allowedWorkspaces: [],
    isRegisteredWorkspace: () => false,
    workspacePolicy: (target) => target === gitDir,
  });
  const allowedGit = allowedDriver._evaluateWorkspaceGate({
    cwd: gitDir,
    sandboxMode: 'read-only',
    mode: 'codex_consult',
    peerReadOnlyGate: true,
  });
  assert.equal(allowedGit.ok, true);

  const isolatedDriver = new CodexDriver({
    allowedWorkspaces: [],
    isRegisteredWorkspace: () => false,
  });
  const isolatedRoot = tempDir('tri-codex-');
  const isolated = isolatedDriver._evaluateWorkspaceGate({
    cwd: isolatedRoot,
    sandboxMode: 'read-only',
    mode: 'codex_consult',
    peerReadOnlyGate: true,
    isolatedTextConsult: true,
  });
  assert.equal(isolated.ok, true);
  assert.equal(isolated.skipGitRepoCheck, true);

  // Forged internal flag against a real directory is refused.
  const forged = isolatedDriver._evaluateWorkspaceGate({
    cwd: plainDir,
    sandboxMode: 'read-only',
    mode: 'codex_consult',
    peerReadOnlyGate: true,
    isolatedTextConsult: true,
  });
  assert.equal(forged.ok, false);
});
