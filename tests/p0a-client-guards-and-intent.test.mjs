/**
 * Wave P0-A3 acceptance tests:
 *   - BridgeHealth fail-open for Codex pre-tool-guard (offline, readonly=false,
 *     WORKSPACE_UNREGISTERED) without weakening security denials;
 *   - trusted startup-doc exemption (SKILL.md / AGENTS.md) vs business dirs;
 *   - no-turn fallback isolation / automatic expiry;
 *   - CircuitBreaker corrupt-state degrade to observe + BridgeHealth fail-open
 *     preserving security denials;
 *   - UserPromptSubmit + AGY PreInvocation explicit user Session ID extraction
 *     (excluding tool/system content) and fail-open intent-grant POSTs.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_READ_BYTES,
  NO_TURN_WINDOW_MS,
  evaluatePreToolGuard as evaluatePreToolGuardRaw,
  probeBridgeHealth,
  resolveBridgeHealth,
} from '../clients/codex-economy-plugin/bin/pre-tool-guard.mjs';
import {
  buildIntentGrantRequest,
  extractSessionIdsFromUserPrompt,
  processUserPromptIntent,
} from '../clients/codex-economy-plugin/bin/user-prompt-intent.mjs';
import {
  clearCircuitBreakerHealthCache,
  observeCircuitBreaker as observeCircuitBreakerRaw,
} from '../clients/agy-plugin/bin/lib/circuit-breaker.mjs';
import {
  buildIntentGrantBody,
  extractSessionIdsFromUserText,
  runPreInvocationHook,
  submitIntentGrant,
} from '../clients/agy-plugin/bin/hook-pre-invocation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows.
    }
  }
});

function makeTempDir(prefix = 'dsh-p0a-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Tests must stay isolated from the real ~/.dsh health/discovery state.
const ISOLATED_DISCOVERY_DIR = makeTempDir('dsh-p0a-discovery-');
const HEALTH_ISOLATION = Object.freeze({
  skipDefaultHealthFile: true,
  discoveryDir: ISOLATED_DISCOVERY_DIR,
});

function isolateOptions(options = {}) {
  return { ...HEALTH_ISOLATION, ...(options || {}) };
}

function evaluatePreToolGuard(payload, options = {}) {
  return evaluatePreToolGuardRaw(payload, isolateOptions(options));
}

function observeCircuitBreaker(context, env, deps = {}) {
  return observeCircuitBreakerRaw(context, env, isolateOptions(deps));
}

function makeBigFile(filePath, extra = 256) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'x'.repeat(DEFAULT_MAX_READ_BYTES + extra));
  return filePath;
}

function startBridgeServer() {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          body = null;
        }
        const entry = { method: req.method, url: req.url, headers: req.headers, body, raw };
        requests.push(entry);
        if (!res.headersSent) {
          res.writeHead(200, { 'content-type': 'application/json' });
          if (req.url.startsWith('/bridge/steer/poll')) {
            res.end(JSON.stringify({ ok: true, items: [] }));
          } else {
            res.end(JSON.stringify({ ok: true }));
          }
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: address.port,
        requests,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function writeDiscovery(dshHome, filename, port, clientId) {
  fs.mkdirSync(dshHome, { recursive: true });
  const file = path.join(dshHome, filename);
  fs.writeFileSync(
    file,
    JSON.stringify({
      clientId,
      bootId: `boot-${clientId}`,
      host: '127.0.0.1',
      port,
      url: `http://127.0.0.1:${port}`,
      readSecret: 'r'.repeat(64),
      consultSecret: 'c'.repeat(64),
      execSecret: 'e'.repeat(64),
    }),
  );
  return file;
}

async function withHealthServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/* ------------------------------------------------------------------ *
 * 1. Codex pre-tool-guard: BridgeHealth fail-open + security + docs
 * ------------------------------------------------------------------ */

test('pre-tool-guard fails open when bridge is offline / readonly unavailable / workspace unregistered', () => {
  const dir = makeTempDir();
  const bigFile = makeBigFile(path.join(dir, 'big.txt'));
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-health',
    turn_id: 'turn-health',
    cwd: dir,
    tool_name: 'Bash',
    tool_input: { command: `Get-Content "${bigFile}"` },
  };
  const stateDir = makeTempDir();

  const baseline = evaluatePreToolGuard(payload, { env: {}, stateDir });
  assert.equal(baseline.decision, 'deny');
  assert.equal(baseline.code, 'big-file-read');

  const offline = evaluatePreToolGuard(payload, {
    env: {},
    stateDir,
    bridgeHealth: { reachable: false, bootId: 'offline-boot' },
  });
  assert.equal(offline.decision, 'allow');
  assert.equal(offline.code, 'bridge-offline-fail-open');

  const readonlyOff = evaluatePreToolGuard(payload, {
    env: {},
    stateDir,
    bridgeHealth: { reachable: true, readonlyAvailable: false, bootId: 'ro-boot' },
  });
  assert.equal(readonlyOff.decision, 'allow');
  assert.equal(readonlyOff.code, 'bridge-readonly-unavailable-fail-open');

  const unregistered = evaluatePreToolGuard(payload, {
    env: {},
    stateDir,
    bridgeHealth: {
      reachable: true,
      readonlyAvailable: true,
      bootId: 'ws-boot',
      workspaces: { [dir]: { code: 'WORKSPACE_UNREGISTERED' } },
    },
  });
  assert.equal(unregistered.decision, 'allow');
  assert.equal(unregistered.code, 'bridge-workspace-unregistered-fail-open');

  // Snapshot file path (no injected object) honors the same fail-open.
  const healthFile = path.join(makeTempDir(), 'bridge-health.json');
  fs.writeFileSync(
    healthFile,
    JSON.stringify({
      reachable: false,
      bootId: 'file-boot',
      clientId: 'codex',
      expiresAt: Date.now() + 60_000,
    }),
  );
  const fromFile = evaluatePreToolGuard(payload, {
    env: { DSH_BRIDGE_HEALTH_FILE: healthFile },
    stateDir,
    bypassBridgeHealthCache: true,
  });
  assert.equal(fromFile.decision, 'allow');
  assert.equal(fromFile.code, 'bridge-offline-fail-open');

  // Security denials are never lifted by BridgeHealth fail-open.
  const credPath = path.join(makeTempDir(), '.ssh', 'id_rsa');
  const cred = evaluatePreToolGuard(
    {
      ...payload,
      tool_input: { command: `Get-Content "${credPath}"` },
    },
    { env: {}, stateDir, bridgeHealth: { reachable: false, bootId: 'sec-boot' } },
  );
  assert.equal(cred.decision, 'deny');
  assert.equal(cred.code, 'security-credential-read');

  const uncPath = String.raw`\\server\share\secret.txt`;
  const unc = evaluatePreToolGuard(
    {
      ...payload,
      tool_input: { command: `type "${uncPath}"` },
    },
    { env: {}, stateDir, bridgeHealth: { reachable: false, bootId: 'sec-boot-2' } },
  );
  assert.equal(unc.decision, 'deny');
  assert.equal(unc.code, 'security-unc-path');
});

test('stale offline snapshot becomes stale/unknown and never fail-opens', () => {
  const dir = makeTempDir();
  const bigFile = makeBigFile(path.join(dir, 'big.txt'));
  const healthFile = path.join(makeTempDir('dsh-p0a-stale-'), 'bridge-health.json');
  fs.writeFileSync(
    healthFile,
    JSON.stringify({
      reachable: false,
      bootId: 'stale-boot',
      clientId: 'codex',
      expiresAt: Date.now() - 1000,
    }),
  );
  const resolved = resolveBridgeHealth({
    env: {},
    client: 'codex',
    workspace: dir,
    healthFile,
    skipDefaultHealthFile: true,
    discoveryDir: ISOLATED_DISCOVERY_DIR,
    bypassHealthCache: true,
  });
  assert.equal(resolved.reason, 'stale');
  assert.equal(resolved.stale, true);
  assert.equal(resolved.expired, true);
  assert.equal(resolved.failOpen, false);
  assert.equal(resolved.ok, true);

  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-stale',
    turn_id: 'turn-stale',
    cwd: dir,
    tool_name: 'Bash',
    tool_input: { command: `Get-Content "${bigFile}"` },
  };
  const denied = evaluatePreToolGuard(payload, {
    env: {},
    stateDir: makeTempDir(),
    healthFile,
    bypassBridgeHealthCache: true,
  });
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.code, 'big-file-read');

  const safe = evaluatePreToolGuard(
    { ...payload, tool_input: { command: 'git status' } },
    { env: {}, stateDir: makeTempDir(), healthFile, bypassBridgeHealthCache: true },
  );
  assert.equal(safe.decision, 'allow');
  assert.equal(safe.bridgeHealth.reason, 'stale');
  assert.equal(safe.bridgeHealth.failOpen, false);

  const cred = evaluatePreToolGuard(
    {
      ...payload,
      tool_input: { command: `Get-Content "${path.join(dir, '.ssh', 'id_rsa')}"` },
    },
    { env: {}, stateDir: makeTempDir(), healthFile, bypassBridgeHealthCache: true },
  );
  assert.equal(cred.decision, 'deny');
  assert.equal(cred.code, 'security-credential-read');
});

test('probe null / 404 / incompatible protocol / auth rejection classify as unknown (no fail-open)', async () => {
  const baseOptions = {
    env: {},
    client: 'codex',
    healthFile: false,
    skipDefaultHealthFile: true,
    discoveryDir: ISOLATED_DISCOVERY_DIR,
  };
  const nullProbe = resolveBridgeHealth({
    ...baseOptions,
    workspace: makeTempDir(),
    probe: () => null,
  });
  assert.equal(nullProbe.reason, 'unknown');
  assert.equal(nullProbe.failOpen, false);
  assert.equal(nullProbe.ok, true);

  const incompatibleProbe = resolveBridgeHealth({
    ...baseOptions,
    workspace: makeTempDir(),
    probe: () => ({ ok: true, protocol: 'v99' }),
  });
  assert.equal(incompatibleProbe.reason, 'unknown');
  assert.equal(incompatibleProbe.failOpen, false);

  // HTTP 404 across candidates → null probe result → unknown, never offline.
  await withHealthServer(
    (req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    },
    async (port) => {
      const discoveryDir = makeTempDir('dsh-p0a-404-');
      writeDiscovery(discoveryDir, 'dsh-codex-client.json', port, 'codex');
      const probed = await probeBridgeHealth({
        env: { DSH_BRIDGE_DISCOVERY_DIR: discoveryDir },
        client: 'codex',
        workspace: makeTempDir(),
      });
      assert.equal(probed, null);
      const resolved = resolveBridgeHealth({
        ...baseOptions,
        workspace: makeTempDir(),
        probe: () => probed,
      });
      assert.equal(resolved.reason, 'unknown');
      assert.equal(resolved.failOpen, false);
    },
  );

  // HTTP 200 with incompatible protocol shape → null / unknown.
  await withHealthServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    async (port) => {
      const discoveryDir = makeTempDir('dsh-p0a-proto-');
      writeDiscovery(discoveryDir, 'dsh-codex-client.json', port, 'codex');
      const probed = await probeBridgeHealth({
        env: { DSH_BRIDGE_DISCOVERY_DIR: discoveryDir },
        client: 'codex',
        workspace: makeTempDir(),
      });
      assert.equal(probed, null);
    },
  );

  // 401/403 auth rejection is distinct from transport failure: unknown, no fail-open.
  await withHealthServer(
    (req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
    },
    async (port) => {
      const discoveryDir = makeTempDir('dsh-p0a-auth-');
      writeDiscovery(discoveryDir, 'dsh-codex-client.json', port, 'codex');
      const probed = await probeBridgeHealth({
        env: { DSH_BRIDGE_DISCOVERY_DIR: discoveryDir },
        client: 'codex',
        workspace: makeTempDir(),
      });
      assert.equal(probed.unknown, true);
      assert.equal(probed.authRejected, true);
      const resolved = resolveBridgeHealth({
        ...baseOptions,
        workspace: makeTempDir(),
        bridgeHealth: probed,
      });
      assert.equal(resolved.reason, 'auth-rejected');
      assert.equal(resolved.failOpen, false);

      const dir = makeTempDir();
      const bigFile = makeBigFile(path.join(dir, 'big.txt'));
      const guarded = evaluatePreToolGuard(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'sess-auth',
          turn_id: 'turn-auth',
          cwd: dir,
          tool_name: 'Bash',
          tool_input: { command: `Get-Content "${bigFile}"` },
        },
        { env: {}, stateDir: makeTempDir(), bridgeHealth: probed },
      );
      assert.equal(guarded.decision, 'deny');
    },
  );
});

test('refused probe transport fails open only for economy, never security', async () => {
  const closedPort = await withHealthServer(
    (req, res) => {
      res.writeHead(200);
      res.end('{}');
    },
    async (port) => port,
  );
  const discoveryDir = makeTempDir('dsh-p0a-refused-');
  writeDiscovery(discoveryDir, 'dsh-codex-client.json', closedPort, 'codex');
  const probed = await probeBridgeHealth({
    env: { DSH_BRIDGE_DISCOVERY_DIR: discoveryDir },
    client: 'codex',
    workspace: makeTempDir(),
    timeoutMs: 350,
  });
  assert.ok(probed && typeof probed === 'object');
  assert.equal(probed.reachable, false);

  const dir = makeTempDir();
  const bigFile = makeBigFile(path.join(dir, 'big.txt'));
  const stateDir = makeTempDir();
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-refused',
    turn_id: 'turn-refused',
    cwd: dir,
    tool_name: 'Bash',
    tool_input: { command: `Get-Content "${bigFile}"` },
  };
  const economy = evaluatePreToolGuard(payload, {
    env: {},
    stateDir,
    bridgeHealth: probed,
  });
  assert.equal(economy.decision, 'allow');
  assert.equal(economy.code, 'bridge-offline-fail-open');

  const security = evaluatePreToolGuard(
    {
      ...payload,
      tool_input: { command: `Get-Content "${path.join(dir, '.ssh', 'id_rsa')}"` },
    },
    { env: {}, stateDir, bridgeHealth: probed },
  );
  assert.equal(security.decision, 'deny');
  assert.equal(security.code, 'security-credential-read');
});

test('probe cache honors 15s/45s TTL, snapshot expiry cap, and bootId/signature invalidation', () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  let probeCalls = 0;
  const options = (overrides = {}) => ({
    env: {},
    client: 'codex',
    healthFile: false,
    skipDefaultHealthFile: true,
    discoveryDir: ISOLATED_DISCOVERY_DIR,
    now: t0,
    probe: () => {
      probeCalls += 1;
      return { reachable: true, bootId: 'cache-boot', expiresAt: t0 + 5000 };
    },
    ...overrides,
  });
  const workspace = makeTempDir();
  const first = resolveBridgeHealth(options({ workspace }));
  assert.equal(first.reason, 'healthy');
  assert.equal(first.failOpen, false);
  assert.equal(probeCalls, 1);
  const cached = resolveBridgeHealth(options({ workspace, now: t0 + 4000 }));
  assert.equal(cached.cached, true);
  assert.equal(probeCalls, 1);
  // Snapshot expiry caps the probe cache TTL at 5s, even though positive TTL is 15s.
  const afterExpiry = resolveBridgeHealth(options({ workspace, now: t0 + 5001 }));
  assert.equal(probeCalls, 2);
  assert.equal(afterExpiry.reason, 'stale');
  assert.equal(afterExpiry.failOpen, false);

  let positiveCalls = 0;
  const posWorkspace = makeTempDir();
  const positiveOptions = (overrides = {}) => ({
    env: {},
    client: 'codex',
    healthFile: false,
    skipDefaultHealthFile: true,
    discoveryDir: ISOLATED_DISCOVERY_DIR,
    now: t0,
    probe: () => {
      positiveCalls += 1;
      return { reachable: true, bootId: 'positive-boot' };
    },
    ...overrides,
  });
  resolveBridgeHealth(positiveOptions({ workspace: posWorkspace }));
  const posCached = resolveBridgeHealth(positiveOptions({ workspace: posWorkspace, now: t0 + 14_999 }));
  assert.equal(posCached.cached, true);
  assert.equal(positiveCalls, 1);
  resolveBridgeHealth(positiveOptions({ workspace: posWorkspace, now: t0 + 15_001 }));
  assert.equal(positiveCalls, 2);

  let negativeCalls = 0;
  const negWorkspace = makeTempDir();
  const negativeOptions = (overrides = {}) => ({
    env: {},
    client: 'codex',
    healthFile: false,
    skipDefaultHealthFile: true,
    discoveryDir: ISOLATED_DISCOVERY_DIR,
    now: t0,
    probe: () => {
      negativeCalls += 1;
      return { reachable: false, bootId: 'negative-boot' };
    },
    ...overrides,
  });
  const negFirst = resolveBridgeHealth(negativeOptions({ workspace: negWorkspace }));
  assert.equal(negFirst.failOpen, true);
  assert.equal(negFirst.reason, 'offline');
  const negCached = resolveBridgeHealth(negativeOptions({ workspace: negWorkspace, now: t0 + 44_999 }));
  assert.equal(negCached.cached, true);
  assert.equal(negativeCalls, 1);
  resolveBridgeHealth(negativeOptions({ workspace: negWorkspace, now: t0 + 45_001 }));
  assert.equal(negativeCalls, 2);

  const snapDir = makeTempDir('dsh-p0a-boot-');
  const snapWorkspace = makeTempDir();
  const healthFile = path.join(snapDir, 'bridge-health.json');
  const writeSnap = (bootId) =>
    fs.writeFileSync(
      healthFile,
      JSON.stringify({ reachable: true, bootId, expiresAt: t0 + 60_000 }),
    );
  const snapOptions = (now) => ({
    env: {},
    client: 'codex',
    workspace: snapWorkspace,
    healthFile,
    skipDefaultHealthFile: true,
    discoveryDir: ISOLATED_DISCOVERY_DIR,
    now,
  });
  writeSnap('boot-a');
  const bootA = resolveBridgeHealth(snapOptions(t0));
  assert.equal(bootA.bootId, 'boot-a');
  assert.equal(bootA.reason, 'healthy');
  writeSnap('boot-b');
  const bootB = resolveBridgeHealth(snapOptions(t0 + 1));
  assert.equal(bootB.bootId, 'boot-b');
  assert.equal(bootB.cached, false);
  assert.equal(bootB.reason, 'healthy');
});

test('startup docs are exempt only under trusted plugin/skill install dirs', () => {
  const home = makeTempDir('dsh-p0a-home-');
  const stateDir = makeTempDir();
  const env = { HOME: home, USERPROFILE: home };
  const trustedSkill = makeBigFile(
    path.join(home, '.codex', 'plugins', 'cache', 'vendor', 'pkg', 'SKILL.md'),
  );
  const trustedAgents = makeBigFile(
    path.join(home, '.gemini', 'config', 'plugins', 'pkg', 'AGENTS.md'),
  );
  const trustedAgentSkill = makeBigFile(
    path.join(home, '.agents', 'skills', 'demo', 'SKILL.md'),
  );
  const options = {
    env,
    stateDir,
    homeDir: home,
    maxReadsPerTurn: 1,
  };

  for (const file of [trustedSkill, trustedAgents, trustedAgentSkill]) {
    for (let index = 0; index < 2; index += 1) {
      const result = evaluatePreToolGuard(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'sess-docs',
          turn_id: 'turn-docs',
          cwd: home,
          tool_name: 'Bash',
          tool_input: { command: `Get-Content "${file}"` },
        },
        options,
      );
      assert.equal(result.decision, 'allow', file);
      assert.equal(result.code, 'read-scan-allowed');
      assert.equal(result.startupDocExempt, true);
      assert.equal(result.readCount, undefined, 'startup docs must not consume the turn budget');
    }
  }

  const businessDir = makeTempDir('dsh-p0a-business-');
  const businessBigSkill = makeBigFile(path.join(businessDir, 'SKILL.md'));
  const businessBig = evaluatePreToolGuard(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-docs',
      turn_id: 'turn-docs-big',
      cwd: businessDir,
      tool_name: 'Bash',
      tool_input: { command: `Get-Content "${businessBigSkill}"` },
    },
    options,
  );
  assert.equal(businessBig.decision, 'deny');
  assert.equal(businessBig.code, 'big-file-read');

  const businessSmallAgents = path.join(businessDir, 'AGENTS.md');
  fs.writeFileSync(businessSmallAgents, 'small business agents');
  const businessOptions = { ...options, stateDir: makeTempDir() };
  const first = evaluatePreToolGuard(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-business',
      turn_id: 'turn-business',
      cwd: businessDir,
      tool_name: 'Bash',
      tool_input: { command: `Get-Content "${businessSmallAgents}" -TotalCount 1` },
    },
    businessOptions,
  );
  assert.equal(first.decision, 'allow');
  assert.equal(first.readCount, 1);
  const second = evaluatePreToolGuard(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-business',
      turn_id: 'turn-business',
      cwd: businessDir,
      tool_name: 'Bash',
      tool_input: { command: `Get-Content "${businessSmallAgents}" -TotalCount 1` },
    },
    businessOptions,
  );
  assert.equal(second.decision, 'deny');
  assert.equal(second.code, 'turn-read-limit');
});

test('missing turn_id does not share a permanent no-turn bucket across windows', () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, 'turn-reads.json');
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-no-turn',
    cwd: dir,
    tool_name: 'Bash',
    tool_input: { command: 'rg TODO src' },
  };
  const t0 = 1_700_000_000_000;
  const options = (now) => ({ env: {}, stateFile, maxReadsPerTurn: 1, now });

  const first = evaluatePreToolGuard(payload, options(t0));
  assert.equal(first.decision, 'allow');
  assert.equal(first.readCount, 1);

  const stateAfterFirst = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const firstKeys = Object.keys(stateAfterFirst.turns);
  assert.equal(firstKeys.length, 1);
  assert.doesNotMatch(firstKeys[0], /::no-turn$/);
  assert.match(firstKeys[0], new RegExp(`::no-turn@\\d+:p${process.pid}$`));
  assert.equal(typeof stateAfterFirst.turns[firstKeys[0]].expiresAt, 'number');

  const nextWindow = t0 + NO_TURN_WINDOW_MS;
  const second = evaluatePreToolGuard(payload, options(nextWindow));
  assert.equal(second.decision, 'allow');
  assert.equal(second.readCount, 1, 'new time window starts from zero instead of cross-turn deny');
  const stateAfterSecond = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const secondKeys = Object.keys(stateAfterSecond.turns);
  assert.equal(secondKeys.length, 1, 'expired no-turn entries are pruned automatically');
  assert.notEqual(secondKeys[0], firstKeys[0]);
});

/* ------------------------------------------------------------------ *
 * 2. Circuit breaker: corrupt state + BridgeHealth awareness
 * ------------------------------------------------------------------ */

test('CircuitBreaker degrades a corrupt state file to observe (never denies)', () => {
  const dir = makeTempDir();
  const statePath = path.join(dir, 'circuit-breaker-state.json');
  const corruptText = '{"schemaVersion":1,"conversations":{';
  fs.writeFileSync(statePath, corruptText);
  clearCircuitBreakerHealthCache();
  const env = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
  };
  let result;
  for (let index = 0; index < 12; index += 1) {
    result = observeCircuitBreaker(
      { conversationId: 'conv-corrupt', toolCall: { name: 'read_file', args: {} } },
      env,
    );
    assert.notEqual(result.action, 'deny', `call ${index + 1} must not be blocked`);
    assert.equal(result.mode, 'observe');
  }
  assert.equal(result.degraded, true);
  assert.equal(result.degradedReason, 'corrupt-state-file');
  assert.equal(fs.readFileSync(statePath, 'utf8'), corruptText, 'corrupt file is preserved for diagnosis');
});

test('CircuitBreaker lifts economic circuit on BridgeHealth fail-open but keeps security denials', () => {
  const dir = makeTempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  clearCircuitBreakerHealthCache();

  const offlineEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'offline-state.json'),
  };
  let offlineResult;
  for (let index = 0; index < 12; index += 1) {
    offlineResult = observeCircuitBreaker(
      {
        conversationId: 'conv-offline',
        cwd: workspace,
        toolCall: { name: 'read_file', args: {} },
      },
      offlineEnv,
      { bridgeHealth: { reachable: false, bootId: 'circuit-off-1' } },
    );
    assert.equal(offlineResult.action, 'allow');
    assert.equal(offlineResult.suspended, true);
    assert.equal(offlineResult.suspendedReason, 'offline');
  }
  assert.equal(offlineResult.triggered, false);

  const unregistered = observeCircuitBreaker(
    {
      conversationId: 'conv-unregistered',
      cwd: workspace,
      toolCall: { name: 'run_command', args: {} },
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'ws-state.json'),
    },
    {
      bridgeHealth: {
        reachable: true,
        readonlyAvailable: true,
        bootId: 'circuit-ws-1',
        workspaces: { [workspace]: { code: 'WORKSPACE_UNREGISTERED' } },
      },
    },
  );
  assert.equal(unregistered.action, 'allow');
  assert.equal(unregistered.suspended, true);
  assert.equal(unregistered.suspendedReason, 'workspace-unregistered');

  const security = observeCircuitBreaker(
    {
      conversationId: 'conv-security',
      cwd: workspace,
      toolCall: { name: 'read_file', args: { Path: '~/.ssh/id_rsa' } },
      securityDenied: true,
      securityReason: 'credential path denied',
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'sec-state.json'),
    },
    { bridgeHealth: { reachable: false, bootId: 'circuit-sec-1' } },
  );
  assert.equal(security.action, 'deny');
  assert.equal(security.securityDenied, true);
  assert.deepEqual(security.signals, ['security_deny_preserved']);
});

test('CircuitBreaker stale snapshot / null probe never suspends; refused probe lifts only economy', () => {
  const dir = makeTempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  clearCircuitBreakerHealthCache();

  const staleEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'stale-state.json'),
  };
  let staleResult;
  for (let index = 0; index < 12; index += 1) {
    staleResult = observeCircuitBreaker(
      {
        conversationId: 'conv-stale-circuit',
        cwd: workspace,
        toolCall: { name: 'read_file', args: {} },
      },
      staleEnv,
      {
        bridgeHealth: {
          reachable: false,
          bootId: 'stale-circuit-boot',
          expiresAt: Date.now() - 1000,
        },
      },
    );
    assert.notEqual(staleResult.suspended, true);
  }
  assert.equal(staleResult.level, 'trip_budget');
  assert.equal(staleResult.action, 'deny');

  const probeNull = observeCircuitBreaker(
    {
      conversationId: 'conv-probe-null',
      cwd: workspace,
      toolCall: { name: 'run_command', args: {} },
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'probe-null-state.json'),
    },
    {
      bridgeHealth: {
        reachable: false,
        bootId: 'stale-probe-null-boot',
        expiresAt: Date.now() - 1000,
      },
      probe: () => null,
    },
  );
  assert.notEqual(probeNull.suspended, true);
  assert.notEqual(probeNull.action, 'deny');

  const refused = observeCircuitBreaker(
    {
      conversationId: 'conv-refused-circuit',
      cwd: workspace,
      toolCall: { name: 'read_file', args: {} },
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'refused-state.json'),
    },
    { probe: () => false },
  );
  assert.equal(refused.action, 'allow');
  assert.equal(refused.suspended, true);
  assert.equal(refused.suspendedReason, 'offline');

  const refusedSecurity = observeCircuitBreaker(
    {
      conversationId: 'conv-refused-security',
      cwd: workspace,
      toolCall: { name: 'read_file', args: { Path: '~/.ssh/id_rsa' } },
      securityDenied: true,
      securityReason: 'credential path denied',
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'refused-security-state.json'),
    },
    { probe: () => false },
  );
  assert.equal(refusedSecurity.action, 'deny');
  assert.equal(refusedSecurity.securityDenied, true);
  assert.deepEqual(refusedSecurity.signals, ['security_deny_preserved']);
});

/* ------------------------------------------------------------------ *
 * 3. UserPromptSubmit intent extraction / hook
 * ------------------------------------------------------------------ */

const UUID_A = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const UUID_B = '11111111-2222-3333-4444-555555555555';
const UUID_C = '99999999-8888-7777-6666-555555555555';

test('UserPromptSubmit extracts explicit user Session IDs and ignores tool output', () => {
  const extracted = extractSessionIdsFromUserPrompt(
    `请 quote session 1234abcd 并查看 ${UUID_A}`,
  );
  assert.ok(extracted.includes(UUID_A));
  assert.ok(extracted.includes('1234abcd'));
  assert.deepEqual(extractSessionIdsFromUserPrompt('please inspect 9999ffff'), []);
  assert.deepEqual(
    extractSessionIdsFromUserPrompt(
      `<environment_context>session ${UUID_C}</environment_context> 请引用会话 abcd1234`,
    ),
    ['abcd1234'],
  );

  const payload = {
    session_id: 'caller-codex',
    prompt: `请引用 session 1234abcd 查看 ${UUID_A}`,
    tool_output: `tool returned session ${UUID_B}`,
    transcript: [
      { role: 'tool', content: `tool output ${UUID_B}` },
      { role: 'user', content: `old prompt session ${UUID_C}` },
    ],
  };
  const request = buildIntentGrantRequest(payload, {});
  assert.deepEqual(request, {
    callerSessionId: 'caller-codex',
    targetSessionIds: [UUID_A, '1234abcd'],
    source: 'codex-user-prompt',
  });
  assert.equal(buildIntentGrantRequest({ prompt: `see ${UUID_A}` }, {}).source, 'codex-user-prompt');

  const noPrompt = buildIntentGrantRequest(
    { session_id: 'caller-codex', tool_output: `session ${UUID_B}`, transcript: [] },
    {},
  );
  assert.equal(noPrompt, null);
});

test('UserPromptSubmit hook posts UserIntentSessionGrant and fails open', async () => {
  const server = await startBridgeServer();
  try {
    const dshHome = makeTempDir();
    writeDiscovery(dshHome, 'dsh-codex-client.json', server.port, 'codex');
    const env = {
      DSH_BRIDGE_DSH_HOME: dshHome,
      DSH_CODEX_CLIENT_FILE: '',
    };
    const output = await processUserPromptIntent(
      JSON.stringify({
        session_id: 'caller-codex-hook',
        prompt: `请引用 session 1234abcd 查看 ${UUID_A}`,
        tool_output: `tool output ${UUID_B}`,
      }),
      env,
    );
    assert.deepEqual(output, {});
    const intentRequest = server.requests.find((entry) =>
      entry.url.startsWith('/v1/dialogue/intent-grant'),
    );
    assert.ok(intentRequest, 'hook must POST /v1/dialogue/intent-grant');
    assert.equal(intentRequest.method, 'POST');
    assert.match(intentRequest.headers.authorization || '', /^Bearer r{64}$/);
    assert.equal(intentRequest.body.callerSessionId, 'caller-codex-hook');
    assert.equal(intentRequest.body.source, 'codex-user-prompt');
    assert.ok(intentRequest.body.targetSessionIds.includes(UUID_A));
    assert.ok(intentRequest.body.targetSessionIds.includes('1234abcd'));
    assert.equal(intentRequest.body.targetSessionIds.includes(UUID_B), false);
  } finally {
    await server.close();
  }

  const emptyHome = makeTempDir();
  const offline = await processUserPromptIntent(
    JSON.stringify({ session_id: 'caller-offline', prompt: `quote session ${UUID_A}` }),
    {
      DSH_BRIDGE_DSH_HOME: emptyHome,
      DSH_CODEX_CLIENT_FILE: '',
    },
  );
  assert.deepEqual(offline, {});

  let posterCalled = false;
  const out = await processUserPromptIntent(
    JSON.stringify({ session_id: 's', prompt: `quote session ${UUID_A}` }),
    {},
    {
      postIntentGrant: async () => {
        posterCalled = true;
        throw new Error('bridge offline');
      },
    },
  );
  assert.deepEqual(out, {});
  assert.equal(posterCalled, true);
});

test('codex hooks.json registers UserPromptSubmit without re-mounting PreToolUse', () => {
  const hooks = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'clients', 'codex-economy-plugin', 'hooks.json'), 'utf8'),
  );
  assert.deepEqual(hooks.hooks.PreToolUse, []);
  assert.ok(Array.isArray(hooks.hooks.UserPromptSubmit));
  assert.equal(hooks.hooks.UserPromptSubmit.length, 1);
  assert.match(
    JSON.stringify(hooks.hooks.UserPromptSubmit),
    /user-prompt-intent\.mjs/,
  );
});

/* ------------------------------------------------------------------ *
 * 4. AGY PreInvocation D1 extraction / fail-open registration
 * ------------------------------------------------------------------ */

test('AGY PreInvocation extracts only latest real user message (excludes tools/system)', () => {
  const extracted = extractSessionIdsFromUserText(
    `请引用 session 1234abcd 并看 ${UUID_A}`,
  );
  assert.ok(extracted.includes(UUID_A));
  assert.ok(extracted.includes('1234abcd'));
  assert.deepEqual(extractSessionIdsFromUserText('just 9999ffff'), []);

  const payload = {
    conversationId: 'caller-agy',
    transcript: [
      { role: 'system', content: `system says session ${UUID_C}` },
      { role: 'user', content: '旧的用户消息' },
      { role: 'assistant', content: `assistant mentions session ${UUID_B}` },
      { role: 'tool', content: `tool output references ${UUID_B}` },
      { role: 'user', content: `请看 session 1234abcd 并引用 ${UUID_A}` },
      { role: 'tool', content: `latest tool output ${UUID_C}` },
    ],
  };
  const body = buildIntentGrantBody(payload, {});
  assert.deepEqual(body, {
    callerSessionId: 'caller-agy',
    targetSessionIds: [UUID_A, '1234abcd'],
    source: 'agy-pre-invocation',
  });

  const dir = makeTempDir();
  const transcriptPath = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ role: 'user', content: '旧问题' }),
      JSON.stringify({ role: 'assistant', content: `session ${UUID_B}` }),
      JSON.stringify({ role: 'tool', content: `tool result ${UUID_B}` }),
      JSON.stringify({
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '请引用会话 deadbeef',
      }),
      JSON.stringify({
        role: 'tool',
        content: `<tool_result>session ${UUID_C}</tool_result>`,
      }),
    ].join('\n'),
  );
  const fromFile = buildIntentGrantBody(
    { conversationId: 'caller-file', transcriptPath },
    {},
  );
  assert.deepEqual(fromFile, {
    callerSessionId: 'caller-file',
    targetSessionIds: ['deadbeef'],
    source: 'agy-pre-invocation',
  });

  const explicitPrompt = buildIntentGrantBody(
    {
      conversationId: 'caller-prompt',
      prompt: `quote session acde1234`,
      transcript: [{ role: 'user', content: `other ${UUID_A}` }],
    },
    {},
  );
  assert.deepEqual(explicitPrompt.targetSessionIds, ['acde1234']);
  assert.equal(
    buildIntentGrantBody(
      { conversationId: 'caller-none', transcript: [{ role: 'tool', content: `session ${UUID_A}` }] },
      {},
    ),
    null,
  );
});

test('AGY PreInvocation hook registers intent grant and fails open when bridge is offline', async () => {
  const server = await startBridgeServer();
  try {
    const dir = makeTempDir();
    const dshHome = path.join(dir, 'dsh');
    writeDiscovery(dshHome, 'dsh-agy-client.json', server.port, 'agy');
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ role: 'user', content: `请 quote session 1234abcd` }),
        JSON.stringify({ role: 'tool', content: `tool result ${UUID_A}` }),
      ].join('\n'),
    );
    const env = {
      DSH_BRIDGE_DSH_HOME: dshHome,
      DSH_AGY_CLIENT_FILE: '',
      ANTIGRAVITY_CONVERSATION_ID: '',
    };
    const output = await runPreInvocationHook(
      { conversationId: 'caller-agy-hook', transcriptPath },
      env,
    );
    assert.deepEqual(output, {});
    const intentRequest = server.requests.find((entry) =>
      entry.url.startsWith('/v1/dialogue/intent-grant'),
    );
    assert.ok(intentRequest, 'PreInvocation must POST /v1/dialogue/intent-grant');
    assert.equal(intentRequest.method, 'POST');
    assert.equal(intentRequest.body.callerSessionId, 'caller-agy-hook');
    assert.equal(intentRequest.body.source, 'agy-pre-invocation');
    assert.deepEqual(intentRequest.body.targetSessionIds, ['1234abcd']);
    assert.ok(
      server.requests.some((entry) => entry.url.startsWith('/bridge/steer/poll')),
      'steer poll must still run',
    );
  } finally {
    await server.close();
  }

  const emptyHome = makeTempDir();
  const offlineEnv = {
    DSH_BRIDGE_DSH_HOME: emptyHome,
    DSH_AGY_CLIENT_FILE: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
  };
  const offline = await runPreInvocationHook(
    { conversationId: 'caller-agy-offline', prompt: `quote session ${UUID_A}` },
    offlineEnv,
  );
  assert.deepEqual(offline, {});
  assert.equal(
    await submitIntentGrant(
      {
        callerSessionId: 'caller-agy-offline',
        targetSessionIds: [UUID_A],
        source: 'agy-pre-invocation',
      },
      offlineEnv,
    ),
    false,
  );
});
