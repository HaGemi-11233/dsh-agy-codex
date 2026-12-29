/**
 * Wave P2-D: unified 12-class fault injection matrix.
 *
 * Every scenario uses in-process APIs, real loopback sockets and throwaway
 * temp directories only. No child_process usage; no host absolute paths.
 *
 *   1. snapshot missing / corrupt / stale (unknown/stale never fail-open)
 *   2. connection refused / timeout (economy fail-open, security never lifted)
 *   3. bridge hot restart (new port + secret + bootId rediscovery/state reset)
 *   4. stale credentials (401 rediscovery retry; unchanged keeps 401)
 *   5. policy denial / lease invalidation (403, bootId/policyVersion, isolation)
 *   6. host permission recovery (retryable/degraded-readonly -> confirmed)
 *   7. hanging driver probe bounded by withTimeoutProbe
 *   8. SQLite lock -> LEDGER_LOCKED degrade without crashing
 *   9. Zstd missing -> ZSTD_DECODER_UNAVAILABLE retryable
 *  10. corrupt ledger -> quarantine rename + rebuild empty
 *  11. worker crash -> supervise, backoff rebuild, cooldown probe recovery
 *  12. config conflict -> doctor detect -> apply exact -> --revert lossless
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import {
  buildCapabilityHealthMatrix,
  inspectPermissionConflicts,
} from '../scripts/doctor.mjs';
import {
  applyGlobalPermissions,
  runCli,
} from '../scripts/apply-global-permissions.mjs';
import { listAgyAutoAllowTools } from '../dsh-plugin/lib/core/tool-catalog.mjs';
import {
  evaluatePreToolGuard,
  probeBridgeHealth,
  resolveBridgeHealth,
} from '../clients/codex-economy-plugin/bin/pre-tool-guard.mjs';
import {
  callBridge,
  getBridgeClientState,
  resetBridgeClientStateForTests,
} from '../clients/agy-plugin/bin/lib/bridge-client.mjs';
import { createL2WorkerSupervisor } from '../dsh-plugin/lib/core/l2-worker-supervisor.mjs';
import {
  SqliteDeltaLedger,
  isSqliteAvailable,
} from '../dsh-plugin/lib/core/sqlite-ledger.mjs';
import { decodeZstdSourceResult } from '../dsh-plugin/lib/core/zstd-decoder.mjs';
import {
  POLICY_CODES,
  WorkspacePolicy,
} from '../dsh-plugin/lib/core/workspace-policy.mjs';
import { createHostAdapter } from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { withTimeoutProbe } from '../dsh-plugin/lib/core/capability-health.mjs';

const tempRoots = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failures */
    }
  }
});

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeDiscovery(dir, filename, port, clientId) {
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, filename), {
    clientId,
    bootId: `boot-${clientId}`,
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    readSecret: 'r'.repeat(64),
    consultSecret: 'c'.repeat(64),
    execSecret: 'e'.repeat(64),
  });
}

const ENV_KEYS = [
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_HEALTH_FILE',
  'DSH_BRIDGE_HOME',
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
  'DSH_BRIDGE_CODEX_CLIENT_DIR',
  'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
  'DSH_BRIDGE_DISCOVERY_DIR',
  'DSH_AGY_CLIENT_FILE',
  'DSH_CODEX_CLIENT_FILE',
  'DSH_BRIDGE_HEALTH_JSON',
];

function createIsolatedEnv(t, prefix = 'p2d-fault-env-') {
  const root = tempDir(prefix);
  const previous = new Map();
  for (const key of ENV_KEYS) previous.set(key, process.env[key]);
  t.after(() => {
    for (const key of ENV_KEYS) {
      const old = previous.get(key);
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  });
  const home = path.join(root, 'home');
  const agyHome = path.join(root, 'agy');
  const dshHome = path.join(root, 'dsh');
  const codexHome = path.join(root, 'codex');
  const healthFile = path.join(root, 'health', 'bridge-health.json');
  const discoveryDir = path.join(root, 'discovery');
  for (const dir of [home, agyHome, dshHome, codexHome, path.dirname(healthFile), discoveryDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  process.env.DSH_BRIDGE_AGY_HOME = agyHome;
  process.env.DSH_BRIDGE_DSH_HOME = dshHome;
  process.env.DSH_BRIDGE_HEALTH_FILE = healthFile;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = codexHome;
  process.env.DSH_BRIDGE_DISCOVERY_DIR = discoveryDir;
  for (const key of [
    'DSH_BRIDGE_HOME',
    'DSH_BRIDGE_CODEX_CLIENT_DIR',
    'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
    'DSH_AGY_CLIENT_FILE',
    'DSH_CODEX_CLIENT_FILE',
    'DSH_BRIDGE_HEALTH_JSON',
  ]) {
    delete process.env[key];
  }
  return {
    root,
    home,
    agyHome,
    dshHome,
    codexHome,
    healthFile,
    discoveryDir,
    paths: {
      desktop: path.join(agyHome, 'config', 'config.json'),
      cli: path.join(agyHome, 'antigravity-cli', 'settings.json'),
      ledger: path.join(agyHome, 'dsh-agy-bridge', 'permissions-ledger.json'),
    },
  };
}

function readyCapabilities() {
  return {
    L0: {
      Transport: { status: 'ready' },
      Auth: { status: 'ready' },
      WorkspacePolicy: { status: 'ready' },
      Health: { status: 'ready' },
    },
    L1: {
      ReadonlyIO: { status: 'ready' },
      Session: { status: 'ready' },
      Exec: { status: 'ready' },
      Drivers: { status: 'ready' },
    },
    L2: {
      DialogueLibrary: { status: 'ready' },
      SQLite: { status: 'ready' },
      Zstd: { status: 'ready' },
      Ledger: { status: 'ready' },
      ProgressUI: { status: 'ready' },
    },
  };
}

function agyDiscovery(port, bootId, prefix) {
  return {
    version: 1,
    clientId: 'agy',
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    bootId,
    readSecret: `${prefix}-read`,
    consultSecret: `${prefix}-consult`,
    execSecret: `${prefix}-exec`,
  };
}

async function startMockBridge({ bootId, prefix }) {
  const sockets = new Set();
  const hits = [];
  const state = { force401: false };
  let closed = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      hits.push({ method: req.method, pathname: url.pathname });
      if (state.force401) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'stale credentials' }));
        return;
      }
      const expected = url.pathname.startsWith('/bridge/exec') ? 'exec' : 'read';
      const auth = String(req.headers.authorization || '');
      const supplied = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : req.headers['x-bridge-secret'];
      if (supplied !== `${prefix}-${expected}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'stale credentials' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bootId, pathname: url.pathname, method: req.method }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    state,
    hits,
    count(pathname) {
      return hits.filter((hit) => hit.pathname === pathname).length;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createPermissionMock({ failSetPolicyTimes = 0 } = {}) {
  const calls = [];
  const state = { permissionMode: '', approvalPolicy: '' };
  let setPolicyCalls = 0;
  const hostSession = { id: 'host-fault-1' };
  const agent = { session: hostSession };
  const services = {
    sessionController: {
      async create() {
        return { sessionId: hostSession.id };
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
        return id === hostSession.id ? agent : undefined;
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
  return { ctx, calls };
}

beforeEach(() => {
  resetBridgeClientStateForTests();
});

// ---------------------------------------------------------------------------
// 1. Snapshot missing / corrupt / stale
// ---------------------------------------------------------------------------

test('1. snapshot missing / corrupt / stale never blindly fail-open', (t) => {
  const env = createIsolatedEnv(t);
  const now = Date.parse('2026-12-29T04:00:00.000Z');
  const workspace = path.join(env.root, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const readHealth = () =>
    resolveBridgeHealth({
      env: { DSH_BRIDGE_DISCOVERY_DIR: env.discoveryDir },
      client: 'codex',
      workspace,
      homeDir: env.home,
      healthFile: env.healthFile,
      skipDefaultHealthFile: true,
      bypassBridgeHealthCache: true,
    });

  // missing
  let matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'offline');
  assert.equal(matrix.exists, false);
  assert.equal(matrix.fresh, false);
  let resolved = readHealth();
  assert.equal(resolved.reason, 'unknown');
  assert.equal(resolved.failOpen, false);

  // corrupt
  fs.mkdirSync(path.dirname(env.healthFile), { recursive: true });
  fs.writeFileSync(env.healthFile, '{not-json', 'utf8');
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'unknown');
  assert.equal(matrix.valid, false);
  resolved = readHealth();
  assert.equal(resolved.reason, 'unknown');
  assert.equal(resolved.failOpen, false);

  // stale
  writeJson(env.healthFile, {
    reachable: true,
    authenticated: true,
    bootId: 'boot-stale',
    expiresAt: now - 1000,
    capabilities: readyCapabilities(),
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'stale');
  assert.equal(matrix.fresh, false);
  resolved = readHealth();
  assert.equal(resolved.reason, 'stale');
  assert.equal(resolved.stale, true);
  assert.equal(resolved.failOpen, false);
});

// ---------------------------------------------------------------------------
// 2. Connection refused / timeout: economy fail-open, security never lifted
// ---------------------------------------------------------------------------

test('2. connection refused / timeout: economy fail-open, security deny preserved', async (t) => {
  const root = tempDir('p2d-net-');
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const bigFile = path.join(workspace, 'big.txt');
  fs.writeFileSync(bigFile, 'x'.repeat(20_000), 'utf8');
  const credential = path.join(root, '.ssh', 'id_rsa');
  fs.mkdirSync(path.dirname(credential), { recursive: true });
  fs.writeFileSync(credential, 'fake-key\n', 'utf8');

  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-fault',
    turn_id: 'turn-fault',
    cwd: workspace,
    tool_name: 'Bash',
    tool_input: { command: `Get-Content "${bigFile}"` },
  };
  const credentialPayload = {
    ...payload,
    tool_input: { command: `Get-Content "${credential}"` },
  };

  // Connection refused: reserve then release a loopback port.
  const closedPort = await new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
  const refusedDiscovery = tempDir('p2d-refused-discovery-');
  writeDiscovery(refusedDiscovery, 'dsh-codex-client.json', closedPort, 'codex');
  const refused = await probeBridgeHealth({
    env: { DSH_BRIDGE_DISCOVERY_DIR: refusedDiscovery },
    client: 'codex',
    workspace,
    timeoutMs: 200,
  });
  assert.ok(refused && typeof refused === 'object');
  assert.equal(refused.reachable, false);

  const refusedEconomy = evaluatePreToolGuard(payload, {
    env: {},
    stateDir: tempDir('p2d-state-'),
    bridgeHealth: refused,
  });
  assert.equal(refusedEconomy.decision, 'allow');
  assert.equal(refusedEconomy.code, 'bridge-offline-fail-open');

  const refusedSecurity = evaluatePreToolGuard(credentialPayload, {
    env: {},
    stateDir: tempDir('p2d-state-'),
    bridgeHealth: refused,
  });
  assert.equal(refusedSecurity.decision, 'deny');
  assert.equal(refusedSecurity.code, 'security-credential-read');

  // Timeout: hanging loopback HTTP server never sends a response.
  const sockets = new Set();
  const hanging = http.createServer(() => {});
  hanging.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    hanging.on('error', reject);
    hanging.listen(0, '127.0.0.1', resolve);
  });
  const hangingPort = hanging.address().port;
  try {
    const timeoutDiscovery = tempDir('p2d-timeout-discovery-');
    writeDiscovery(timeoutDiscovery, 'dsh-codex-client.json', hangingPort, 'codex');
    const startedAt = Date.now();
    const timedOut = await probeBridgeHealth({
      env: { DSH_BRIDGE_DISCOVERY_DIR: timeoutDiscovery },
      client: 'codex',
      workspace,
      timeoutMs: 80,
    });
    assert.ok(Date.now() - startedAt < 2500, 'probe timeout must stay bounded');
    assert.ok(timedOut && typeof timedOut === 'object');
    assert.equal(timedOut.reachable, false);

    const timedEconomy = evaluatePreToolGuard(payload, {
      env: {},
      stateDir: tempDir('p2d-state-'),
      bridgeHealth: timedOut,
    });
    assert.equal(timedEconomy.decision, 'allow');
    assert.equal(timedEconomy.code, 'bridge-offline-fail-open');

    const timedSecurity = evaluatePreToolGuard(credentialPayload, {
      env: {},
      stateDir: tempDir('p2d-state-'),
      bridgeHealth: timedOut,
    });
    assert.equal(timedSecurity.decision, 'deny');
    assert.equal(timedSecurity.code, 'security-credential-read');
  } finally {
    for (const socket of sockets) socket.destroy();
    hanging.closeAllConnections?.();
    await new Promise((resolve) => hanging.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// 3. Bridge hot restart
// ---------------------------------------------------------------------------

test('3. bridge hot restart: rediscovery on new port + secret + bootId and state refresh', async (t) => {
  const dir = tempDir('p2d-hot-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2d-hot' };
  const serverA = await startMockBridge({ bootId: 'boot-hot-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'boot-hot-B', prefix: 'B' });
  try {
    writeJson(file, agyDiscovery(serverA.port, 'boot-hot-A', 'A'));
    const first = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(first.ok, true);
    assert.equal(first.bootId, 'boot-hot-A');
    assert.equal(getBridgeClientState(env).bootId, 'boot-hot-A');

    await serverA.close();
    writeJson(file, agyDiscovery(serverB.port, 'boot-hot-B', 'B'));

    const second = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(second.ok, true);
    assert.equal(second.bootId, 'boot-hot-B');
    assert.equal(second.reconnected, true);
    assert.equal(second.previousBootId, 'boot-hot-A');
    assert.equal(second.currentBootId, 'boot-hot-B');
    assert.equal(serverB.count('/bridge/status'), 1);
    const state = getBridgeClientState(env);
    assert.equal(state.bootId, 'boot-hot-B');
    assert.equal(state.lastReconnect.previousBootId, 'boot-hot-A');
    assert.equal(state.lastReconnect.currentBootId, 'boot-hot-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Stale credentials
// ---------------------------------------------------------------------------

test('4. stale credentials: 401 triggers rediscovery retry; unchanged discovery keeps 401', async (t) => {
  const dir = tempDir('p2d-401-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2d-401' };
  const serverA = await startMockBridge({ bootId: 'boot-401-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'boot-401-B', prefix: 'B' });
  try {
    writeJson(file, agyDiscovery(serverA.port, 'boot-401-A', 'A'));
    const warm = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(warm.ok, true);
    assert.equal(serverA.count('/bridge/status'), 1);

    // Unchanged discovery: 401 must be preserved rather than looped or hidden.
    serverA.state.force401 = true;
    await assert.rejects(
      () => callBridge('/bridge/status', { scope: 'read', method: 'GET', env }),
      (error) => {
        assert.equal(error.status, 401);
        return true;
      },
    );
    assert.equal(serverA.count('/bridge/status'), 2);
    assert.equal(serverB.count('/bridge/status'), 0);

    // Changed discovery: 401 on stale secret triggers one rediscovery and retry.
    writeJson(file, agyDiscovery(serverB.port, 'boot-401-B', 'B'));
    const recovered = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.bootId, 'boot-401-B');
    assert.equal(recovered.reconnected, true);
    assert.equal(recovered.previousBootId, 'boot-401-A');
    assert.equal(recovered.currentBootId, 'boot-401-B');
    assert.equal(serverA.count('/bridge/status'), 3);
    assert.equal(serverB.count('/bridge/status'), 1);
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Policy denial / lease invalidation
// ---------------------------------------------------------------------------

test('5. policy denial / lease invalidation: 403, bootId/policyVersion, cross-session isolation', () => {
  const root = tempDir('p2d-policy-');
  const home = path.join(root, 'home');
  const allowed = path.join(root, 'allowed');
  const outside = path.join(root, 'outside');
  const sessionsBase = path.join(root, 'sessions');
  const slugDir = path.join(sessionsBase, 'fault-slug');
  for (const dir of [home, allowed, outside, slugDir]) fs.mkdirSync(dir, { recursive: true });
  const noteFile = path.join(slugDir, 'note.txt');
  fs.writeFileSync(noteFile, 'lease-readable\n', 'utf8');

  const policy = new WorkspacePolicy({
    bootId: 'boot-policy-fault',
    home,
    execRoots: [allowed],
  });

  // Out-of-bounds denial is HTTP 403.
  const denied = policy.authorizePath({
    permission: 'exec',
    targetPath: outside,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, POLICY_CODES.PATH_OUTSIDE_WORKSPACE);
  assert.equal(denied.httpStatus, 403);

  // Issue a read lease scoped to one session.
  const hostContext = { channel: policy.trustedHostChannel, verified: true };
  const issued = policy.issueSessionReadLease({
    hostContext,
    clientId: 'agy',
    callerSessionId: 'sess-lease-a',
    workspaceRoot: slugDir,
    sessionsBase,
    slug: 'fault-slug',
    ttlMs: 60_000,
  });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const caller = {
    bootId: policy.bootId,
    clientId: 'agy',
    callerSessionId: 'sess-lease-a',
  };

  const leasedRead = policy.authorizePath({ permission: 'read', targetPath: noteFile, caller });
  assert.equal(leasedRead.ok, true, JSON.stringify(leasedRead));

  // Cross-session lease must never leak.
  const crossSession = policy.authorizePath({
    permission: 'read',
    targetPath: noteFile,
    caller: { ...caller, callerSessionId: 'sess-lease-b' },
  });
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.httpStatus, 403);

  // bootId drift invalidates the lease.
  const lease = policy.leases.get(issued.lease.leaseId);
  assert.ok(lease);
  lease.bootId = 'boot-old';
  const staleBoot = policy.authorizePath({ permission: 'read', targetPath: noteFile, caller });
  assert.equal(staleBoot.ok, false);
  assert.equal(staleBoot.httpStatus, 403);
  lease.bootId = policy.bootId;

  // policyVersion drift invalidates the lease.
  lease.policyVersion = 'p0a-0';
  const stalePolicy = policy.authorizePath({ permission: 'read', targetPath: noteFile, caller });
  assert.equal(stalePolicy.ok, false);
  assert.equal(stalePolicy.httpStatus, 403);
  lease.policyVersion = policy.policyVersion;

  // Expired lease invalidates as well.
  lease.expiresAt = Date.now() - 1;
  const expired = policy.authorizePath({ permission: 'read', targetPath: noteFile, caller });
  assert.equal(expired.ok, false);
  assert.equal(expired.httpStatus, 403);
});

// ---------------------------------------------------------------------------
// 6. Host permission recovery
// ---------------------------------------------------------------------------

test('6. host permission FSM recovers from retryable / degraded-readonly to confirmed', async (t) => {
  const root = tempDir('p2d-host-');
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const mock = createPermissionMock({ failSetPolicyTimes: 2 });
  const store = new BridgeStore();
  const adapter = createHostAdapter(mock.ctx, store, {
    retryBaseMs: 5,
    retryMaxMs: 10,
    maxRetries: 1,
    autoRetryTimers: false,
  });
  t.after(() => {
    adapter.dispose();
    store.dispose();
  });

  const created = await adapter.createSession({
    cwd: workspace,
    clientId: 'agy',
    permissionMode: 'workspace-write',
    approvalPolicy: 'ask',
  });
  assert.equal(created.ok, false);
  assert.equal(created.permissionState, 'retryable');
  assert.equal(adapter.getPermissionState(created.sessionId).status, 'retryable');

  const degraded = await adapter.recheckPermission(created.sessionId);
  assert.equal(degraded.status, 'degraded-readonly');

  const recovered = await adapter.recheckPermission(created.sessionId);
  assert.equal(recovered.status, 'confirmed');
  assert.equal(adapter.getPermissionState(created.sessionId).status, 'confirmed');
  assert.equal(adapter.getPermissionState(created.sessionId).verification, 'readback');
});

// ---------------------------------------------------------------------------
// 7. Hanging driver probe
// ---------------------------------------------------------------------------

test('7. hanging driver probe is bounded by withTimeoutProbe', async () => {
  const startedAt = Date.now();
  const outcome = await withTimeoutProbe(() => new Promise(() => {}), 30);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.code, 'PROBE_TIMEOUT');
  assert.ok(Date.now() - startedAt < 1500, 'probe must degrade instead of blocking');

  const healthy = await withTimeoutProbe(async () => 'ready', 200);
  assert.equal(healthy.ok, true);
  assert.equal(healthy.value, 'ready');
});

// ---------------------------------------------------------------------------
// 8. SQLite lock
// ---------------------------------------------------------------------------

test(
  '8. sqlite ledger: locked database degrades to LEDGER_LOCKED without crashing',
  { skip: !isSqliteAvailable() },
  () => {
    const dir = tempDir('p2d-ledger-lock-');
    const dbPath = path.join(dir, 'ledger.sqlite');
    const ledger = new SqliteDeltaLedger({ dbPath, busyTimeoutMs: 30 });
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const blocker = new DatabaseSync(dbPath);
    let blockerClosed = false;
    try {
      blocker.exec('PRAGMA journal_mode = WAL;');
      blocker.exec('BEGIN IMMEDIATE;');
      const locked = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 'sess-lock',
        inputTokens: 10,
        outputTokens: 5,
      });
      assert.equal(locked.ok, false);
      assert.equal(locked.degraded, true);
      assert.equal(locked.code, 'LEDGER_LOCKED');
      assert.equal(locked.retryable, true);
      assert.equal(ledger.getHealthSnapshot().code, 'LEDGER_LOCKED');
      assert.ok(Array.isArray(ledger.queryDeltas({ provider: 'agy' })));

      blocker.exec('ROLLBACK;');
      blocker.close();
      blockerClosed = true;

      const healed = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 'sess-lock',
        inputTokens: 10,
        outputTokens: 5,
      });
      assert.equal(healed.writeError, undefined);
      assert.equal(ledger.getHealthSnapshot().degraded, false);
    } finally {
      if (!blockerClosed) {
        try {
          blocker.close();
        } catch {
          /* ignore */
        }
      }
      ledger.close();
    }
  },
);

// ---------------------------------------------------------------------------
// 9. Zstd missing
// ---------------------------------------------------------------------------

test('9. zstd missing decoder returns ZSTD_DECODER_UNAVAILABLE retryable', async () => {
  const dir = tempDir('p2d-zstd-');
  const file = path.join(dir, 'sample.jsonl.zstd');
  fs.writeFileSync(file, '{"a":1}\n', 'utf8');
  const result = await decodeZstdSourceResult(file, { disableNative: true, disableCli: true });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, true);
  assert.equal(result.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(result.retryable, true);
});

// ---------------------------------------------------------------------------
// 10. Corrupt ledger
// ---------------------------------------------------------------------------

test(
  '10. corrupt ledger is quarantined and rebuilt as an empty working ledger',
  { skip: !isSqliteAvailable() },
  () => {
    const dir = tempDir('p2d-ledger-corrupt-');
    const dbPath = path.join(dir, 'ledger.sqlite');
    fs.writeFileSync(dbPath, 'this is definitely not a sqlite database file', 'utf8');
    const ledger = new SqliteDeltaLedger({ dbPath });
    try {
      const snapshot = ledger.getHealthSnapshot();
      assert.equal(snapshot.degraded, true);
      assert.equal(snapshot.code, 'LEDGER_CORRUPTED');
      assert.ok(Array.isArray(snapshot.quarantinedPaths) && snapshot.quarantinedPaths.length >= 1);

      const first = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 'sess-corrupt',
        inputTokens: 7,
        outputTokens: 3,
      });
      assert.equal(first.ok, false);
      assert.equal(first.code, 'LEDGER_CORRUPTED');
      assert.equal(first.recovered, true);
      assert.ok(fs.readdirSync(dir).some((name) => name.includes('corrupted')));

      const healed = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 'sess-corrupt',
        inputTokens: 7,
        outputTokens: 3,
      });
      assert.equal(healed.writeError, undefined);
      assert.equal(ledger.queryDeltas({ sessionId: 'sess-corrupt' }).length, 1);
      assert.equal(ledger.getHealthSnapshot().degraded, false);
    } finally {
      ledger.close();
    }
  },
);

// ---------------------------------------------------------------------------
// 11. Worker crash
// ---------------------------------------------------------------------------

test('11. worker crash is captured, rebuilt with backoff and recovered after cooldown probe', async () => {
  let mode = 'crash';
  let degradedInfo = null;
  let recoveredInfo = null;
  const supervisor = createL2WorkerSupervisor({
    name: 'fault-worker',
    timeoutMs: 200,
    maxRestarts: 2,
    backoffMs: 5,
    cooldownMs: 60,
    executor: async () => {
      if (mode === 'crash') throw new Error('simulated worker crash');
      return 'recovered';
    },
    onDegraded: (info) => {
      degradedInfo = info;
    },
    onRecovered: (info) => {
      recoveredInfo = info;
    },
  });
  try {
    for (let i = 0; i < 3; i += 1) {
      const crashed = await supervisor.run(() => 1);
      assert.equal(crashed.ok, false);
      assert.equal(crashed.code, 'L2_WORKER_CRASHED');
      assert.equal(crashed.retryable, true);
    }
    let snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.crashCount, 3);
    assert.ok(snapshot.restartCount >= 2);
    assert.equal(snapshot.degraded, true);
    assert.ok(snapshot.circuitOpenUntil > 0);
    assert.ok(degradedInfo && degradedInfo.degraded === true);

    const blocked = await supervisor.run(() => 1);
    assert.equal(blocked.code, 'L2_WORKER_DEGRADED');

    mode = 'ok';
    for (let i = 0; i < 120 && recoveredInfo === null; i += 1) {
      await delay(10);
    }
    assert.ok(recoveredInfo, 'cooldown probe must recover the supervisor');
    assert.equal(recoveredInfo.recoveredBy, 'probe');
    snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.degraded, false);
    assert.equal(snapshot.status, 'ready');

    const healed = await supervisor.run(() => 1);
    assert.equal(healed.ok, true);
    assert.equal(healed.result, 'recovered');
  } finally {
    supervisor.dispose();
  }
});

// ---------------------------------------------------------------------------
// 12. Config conflict and rollback
// ---------------------------------------------------------------------------

test('12. config conflict: doctor detects -> applyGlobalPermissions fixes -> --revert restores losslessly', (t) => {
  const env = createIsolatedEnv(t, 'p2d-perm-');
  const exactTool = 'dsh_exec_status';
  assert.ok(listAgyAutoAllowTools().includes(exactTool));

  const originalDesktop = {
    theme: 'system',
    userSettings: {
      globalPermissionGrants: {
        allow: [
          'command(*)',
          'read_file(*)',
          'read_url(*)',
          'mcp(*)',
          'mcp(dsh-bridge_dsh/*)',
          'mcp(dsh-bridge_dsh/dsh_exec)',
          `mcp(dsh-bridge_dsh/${exactTool})`,
          'command(git status)',
        ],
        deny: ['read_file(~/.ssh/id_rsa)'],
      },
      otherSetting: true,
    },
  };
  const originalCli = {
    display: 'compact',
    permissions: {
      allow: [
        'command(*)',
        `mcp(dsh-bridge_dsh/${exactTool})`,
        'command(git status)',
      ],
      deny: [],
    },
  };
  writeJson(env.paths.desktop, originalDesktop);
  writeJson(env.paths.cli, originalCli);
  const desktopBefore = fs.readFileSync(env.paths.desktop, 'utf8');
  const cliBefore = fs.readFileSync(env.paths.cli, 'utf8');

  const conflicts = inspectPermissionConflicts();
  assert.equal(conflicts.ok, false);
  const codes = new Set(conflicts.conflicts.map((item) => item.code));
  assert.ok(codes.has('WIDE_ALLOW_RULE'), 'doctor must detect wide allow rules');
  assert.ok(codes.has('DSH_EXEC_AUTO_ALLOW'), 'doctor must detect mis-allowed dsh_exec');
  assert.ok(
    conflicts.conflicts.some(
      (item) => item.code === 'DSH_EXEC_AUTO_ALLOW' && item.severity === 'critical',
    ),
  );
  assert.ok(codes.has('MISSING_EXACT_AUTO_ALLOW'));
  assert.match(conflicts.fixCommand, /apply-global-permissions\.mjs/);

  const applied = applyGlobalPermissions({
    env: process.env,
    agyHome: env.agyHome,
    homeDir: env.home,
    quiet: true,
  });
  assert.equal(applied.ok, true, applied.error || '');
  assert.equal(applied.skipped, false);
  assert.equal(applied.changed, true);
  assert.equal(fs.existsSync(env.paths.ledger), true);

  const fixedDesktop = JSON.parse(fs.readFileSync(env.paths.desktop, 'utf8'));
  const fixedCli = JSON.parse(fs.readFileSync(env.paths.cli, 'utf8'));
  for (const rules of [
    fixedDesktop.userSettings.globalPermissionGrants.allow,
    fixedCli.permissions.allow,
  ]) {
    assert.equal(rules.includes('command(*)'), false);
    assert.equal(rules.includes('mcp(*)'), false);
    assert.equal(rules.includes('mcp(dsh-bridge_dsh/*)'), false);
    assert.equal(rules.includes('mcp(dsh-bridge_dsh/dsh_exec)'), false);
    assert.equal(rules.includes(`mcp(dsh-bridge_dsh/${exactTool})`), true);
    assert.equal(rules.includes('command(git status)'), true);
  }
  assert.equal(fixedDesktop.theme, 'system');
  assert.equal(fixedDesktop.userSettings.otherSetting, true);
  assert.equal(fixedCli.display, 'compact');
  assert.equal(fixedDesktop.userSettings.nonWorkspaceFileAccessPolicy, 'AGENT_SETTING_POLICY_ALLOW');

  const fixedInspect = inspectPermissionConflicts();
  assert.equal(fixedInspect.ok, true, JSON.stringify(fixedInspect.conflicts));

  const exitCode = runCli(
    ['--revert', `--agy-home=${env.agyHome}`, `--home-dir=${env.home}`],
    { quiet: true, env: process.env },
  );
  assert.equal(exitCode, 0);
  assert.equal(fs.existsSync(env.paths.ledger), false);
  assert.equal(fs.readFileSync(env.paths.desktop, 'utf8'), desktopBefore);
  assert.equal(fs.readFileSync(env.paths.cli, 'utf8'), cliBefore);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.desktop, 'utf8')), originalDesktop);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.cli, 'utf8')), originalCli);

  const rolledBack = inspectPermissionConflicts();
  assert.equal(rolledBack.ok, false);
  const rolledCodes = new Set(rolledBack.conflicts.map((item) => item.code));
  assert.ok(rolledCodes.has('WIDE_ALLOW_RULE'));
  assert.ok(rolledCodes.has('DSH_EXEC_AUTO_ALLOW'));
});
