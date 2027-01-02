/**
 * P1-D: unified bridge server — zero-hop, three-scope, tiered-ticket security gates.
 *
 * Handoff §4.1 coverage:
 *   1. Two discovery files, six independent 64-hex secrets, no cross-client bleed.
 *   2. Three-scope ladder: read ⊄ consult ⊄ exec, plus loopback-only Host/Origin.
 *   3. Tier A direct exec (still workspace-scoped) vs tier B one-shot tickets.
 *   4. Zero-hop hard denial and the server-side read-only hard lock.
 *   5. Status handshake, cross-workspace quote refusal, chunk wave planning.
 *   6. Single-subscription graceful degradation in both directions.
 *   7. Cordis plugin `apply` / idempotent `dispose` closed loop.
 *
 * Every server binds `port: 0` under `os.tmpdir()`; nothing touches `~/.dsh`.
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
import { createHostAdapter } from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createWorkspaceRegistration } from '../dsh-plugin/lib/workspace-registration.mjs';
import { ExecTicketManager } from '../dsh-plugin/lib/core/security-policy.mjs';
import { apply } from '../dsh-plugin/index.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');
const SECRET_RE = /^[0-9a-f]{64}$/;

/** Every session/exec/peer route requires a caller session identity (Wave P0-R2/R4). */
const DEFAULT_CALLER_SESSION = 'p1d-caller-session';

/** Environment keys this suite owns, restored in `after`. */
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
  'DSH_BRIDGE_ALLOWED_WORKSPACES',
  'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS',
  'DSH_BRIDGE_READONLY_WORKSPACES_FILE',
  'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'DSH_BRIDGE_DSH_HOME',
];
/** @type {Record<string, string|undefined>} */
const savedEnv = {};
const envSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-env-'));

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  // Never read a real ~/.dsh / ~/.codex / HOME during the suite.
  const isolatedHome = path.join(envSandbox, 'home');
  fs.mkdirSync(path.join(isolatedHome, '.dsh'), { recursive: true });
  fs.mkdirSync(path.join(isolatedHome, '.codex'), { recursive: true });
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.CODEX_HOME = path.join(isolatedHome, '.codex');
  delete process.env.DSH_BRIDGE_ALLOWED_WORKSPACES;
  delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  delete process.env.DSH_BRIDGE_READONLY_WORKSPACES_FILE;
  delete process.env.DSH_BRIDGE_IMPORT_CODEX_TRUSTED;
  delete process.env.DSH_BRIDGE_AGY_HOME;
  delete process.env.DSH_BRIDGE_CODEX_HOME;
  delete process.env.DSH_BRIDGE_DSH_HOME;
});

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  let body = opts.body;
  if (
    method !== 'GET' &&
    body &&
    typeof body === 'object' &&
    !Array.isArray(body)
  ) {
    // Wave P0-R2/R4: exec/peer/session routes fail closed without a caller
    // session identity; tests may still override it explicitly in the body.
    body = { callerSessionId: DEFAULT_CALLER_SESSION, ...body };
  }
  const target = new URL(url);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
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

/** @param {string} secret */
function auth(secret) {
  return { authorization: `Bearer ${secret}` };
}

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Peer driver stub that records exactly what the server forwarded.
 *
 * @param {'codex'|'agy'} provider
 * @param {object[]} sink
 */
function recordingDriver(provider, sink) {
  return {
    async probe() {
      return { available: true, provider, binPath: `/fake/${provider}`, version: '9.9.9' };
    },
    async consult(options) {
      sink.push({ action: 'consult', provider, options });
      return { ok: true, provider, action: 'consult', text: `${provider} consulted` };
    },
    async review(options) {
      sink.push({ action: 'review', provider, options });
      return { ok: true, provider, action: 'review', text: `${provider} reviewed` };
    },
  };
}

/** A driver that always degrades to PEER_UNAVAILABLE. */
function unavailableDriver(provider) {
  return {
    async probe() {
      return { available: false, provider, binPath: '', version: '', reason: 'SIMULATED_MISSING' };
    },
    async consult() {
      return { ok: false, code: 'PEER_UNAVAILABLE', provider, error: 'simulated missing CLI' };
    },
    async review() {
      return { ok: false, code: 'PEER_UNAVAILABLE', provider, error: 'simulated missing CLI' };
    },
  };
}

/** Minimal Cordis stand-in: tool registry, service registry, effect stack. */
function createMockCordis(cwd) {
  const registered = [];
  const provided = new Map();
  const effects = [];
  const services = {
    sessionController: {
      async create() {
        return { sessionId: 'host-session-1' };
      },
      async prompt() {
        return { accepted: true };
      },
      async cancelTurn() {
        return { ok: true };
      },
      inject() {
        throw new Error('agent.inject must never be called');
      },
    },
    workspaceRegistry: {
      resolveByPath(target) {
        return { workspaceId: 'ws-1', path: target };
      },
      list() {
        return [{ workspaceId: 'ws-1', path: cwd }];
      },
      async create() {
        return { workspaceId: 'ws-1' };
      },
    },
    sessionQuery: {
      async listSessions() {
        return [];
      },
      async readSession(args) {
        return { sessionId: args.sessionId, cwd, messages: [] };
      },
    },
    agents: { get: () => null },
  };

  const ctx = {
    cwd,
    services,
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
    provide(serviceName, service) {
      provided.set(serviceName, service);
      return service;
    },
    effect(fn) {
      effects.push(fn);
      return () => {};
    },
  };
  return { ctx, registered, provided, effects };
}

/* ------------------------------------------------------------------ *
 * Shared harness: two servers (tier A / tier B) under one temp sandbox
 * ------------------------------------------------------------------ */

/** @type {null | object} */
let H = null;

async function harness() {
  if (H) return H;

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-'));
  const wsA = path.join(sandbox, 'alpha');
  const wsB = path.join(sandbox, 'beta');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const store = new BridgeStore({ allowedWorkspaces: [wsA, wsB] });
  const captured = { codex: [], agy: [] };
  const codexDriver = recordingDriver('codex', captured.codex);
  const agyDriver = recordingDriver('agy', captured.agy);

  const tierA = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery-a'),
    allowedWorkspaces: [wsA, wsB],
    store,
    codexDriver,
    agyDriver,
  });

  const tierB = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery-b'),
    allowedWorkspaces: [wsA, wsB],
    requireServerTicket: true,
  });

  const agyFile = readJson(path.join(sandbox, 'discovery-a', 'dsh-agy-client.json'));
  const codexFile = readJson(path.join(sandbox, 'discovery-a', 'dsh-codex-client.json'));
  const tierAgyFile = readJson(path.join(sandbox, 'discovery-b', 'dsh-agy-client.json'));
  const tierCodexFile = readJson(path.join(sandbox, 'discovery-b', 'dsh-codex-client.json'));

  H = {
    sandbox,
    wsA,
    wsB,
    store,
    captured,
    tierA,
    tierB,
    agyFile,
    codexFile,
    tierAgyFile,
    tierCodexFile,
  };
  return H;
}

after(async () => {
  if (H) {
    await H.tierA.close();
    await H.tierB.close();
    H.store.dispose();
    fs.rmSync(H.sandbox, { recursive: true, force: true });
    H = null;
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(envSandbox, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * 1. Discovery: two files, six independent secrets, client isolation
 * ------------------------------------------------------------------ */

test('discovery files issue six independent 64-hex secrets per boot', async () => {
  const h = await harness();

  assert.equal(h.agyFile.clientId, 'agy');
  assert.equal(h.codexFile.clientId, 'codex');
  assert.equal(h.agyFile.bootId, h.tierA.bootId);
  assert.equal(h.codexFile.bootId, h.tierA.bootId);
  assert.equal(h.agyFile.port, h.tierA.port);
  assert.equal(h.agyFile.url, h.tierA.url);
  assert.equal(h.agyFile.requireServerTicket, false);
  assert.equal(h.tierAgyFile.requireServerTicket, true);

  const secrets = [
    h.agyFile.readSecret,
    h.agyFile.consultSecret,
    h.agyFile.execSecret,
    h.codexFile.readSecret,
    h.codexFile.consultSecret,
    h.codexFile.execSecret,
  ];
  for (const secret of secrets) {
    assert.match(secret, SECRET_RE, 'every secret must be 64 lowercase hex characters');
  }
  assert.equal(new Set(secrets).size, 6, 'no secret may be reused across client or scope');

  // Per-client keys resolve to their own tenant, never to the sibling's.
  const asAgy = await requestJson(`${h.tierA.url}/bridge/status`, { headers: auth(h.agyFile.readSecret) });
  assert.equal(asAgy.status, 200);
  assert.equal(asAgy.json.clientId, 'agy');

  const asCodex = await requestJson(`${h.tierA.url}/bridge/status`, { headers: auth(h.codexFile.readSecret) });
  assert.equal(asCodex.status, 200);
  assert.equal(asCodex.json.clientId, 'codex');

  const asAgyViaHeader = await requestJson(`${h.tierA.url}/bridge/status`, {
    headers: { 'x-bridge-secret': h.agyFile.execSecret },
  });
  assert.equal(asAgyViaHeader.status, 200, 'X-Bridge-Secret must be accepted as an alternate credential carrier');
  assert.equal(asAgyViaHeader.json.clientId, 'agy');
});

test('a session bound to one clientId never resolves for the other', async () => {
  const h = await harness();

  const session = h.store.createSession({
    workspaceRoot: h.wsA,
    clientId: 'agy',
    threadOrConvId: 'conc-1',
  });
  assert.equal(session.ok, true, 'session creation must succeed');
  const sessionId = session.sessionId;

  // Composite-key binding: the agy key resolves, the codex key does not exist.
  const agyBinding = h.store.resolveBoundSession({
    workspaceRoot: h.wsA,
    clientId: 'agy',
    threadOrConvId: 'conc-1',
  });
  assert.ok(agyBinding, 'the agy composite key must resolve');
  const codexBinding = h.store.resolveBoundSession({
    workspaceRoot: h.wsA,
    clientId: 'codex',
    threadOrConvId: 'conc-1',
  });
  assert.equal(codexBinding, null, 'the codex composite key must not inherit the agy session');

  // Same session id plus the wrong tenant is a hard mismatch over HTTP too.
  const mismatch = await requestJson(`${h.tierA.url}/bridge/context`, {
    method: 'POST',
    headers: auth(h.codexFile.readSecret),
    body: { sessionId, clientId: 'codex' },
  });
  assert.equal(mismatch.status, 403, mismatch.text);
  assert.equal(mismatch.json.ok, false);
  assert.equal(mismatch.json.code, 'SESSION_CLIENT_MISMATCH');

  const ownTenant = await requestJson(`${h.tierA.url}/bridge/context`, {
    method: 'POST',
    headers: auth(h.agyFile.readSecret),
    body: { sessionId },
  });
  assert.equal(ownTenant.status, 200);
  assert.equal(ownTenant.json.sessionId, sessionId);
  assert.equal(ownTenant.json.clientId, 'agy');

  const otherTenantDefaults = await requestJson(`${h.tierA.url}/bridge/context`, {
    method: 'POST',
    headers: auth(h.codexFile.readSecret),
    body: { sessionId },
  });
  assert.equal(otherTenantDefaults.status, 403, 'the caller tenant is applied when the body omits clientId');
  assert.equal(otherTenantDefaults.json.ok, false);
  assert.equal(otherTenantDefaults.json.code, 'SESSION_CLIENT_MISMATCH');
});

/* ------------------------------------------------------------------ *
 * 2. Three-scope ladder
 * ------------------------------------------------------------------ */

test('readSecret cannot reach peer, plan-chunks or exec routes', async () => {
  const h = await harness();
  const readSecret = h.agyFile.readSecret;

  const legacy = await requestJson(h.tierA.url+'/bridge/wait-turn',{
    method:'POST', body:{sessionId:'absent',timeoutSec:0},
  });
  assert.equal(legacy.status,401);
  const allowed = await requestJson(h.tierA.url+'/bridge/wait-turn',{
    method:'POST',headers:auth(readSecret),body:{sessionId:'absent',timeoutSec:0},
  });
  assert.equal(allowed.json.code,'SESSION_NOT_FOUND');

  for (const peerPath of [
    '/bridge/peer/codex/consult',
    '/bridge/peer/codex/review',
    '/bridge/peer/agy/consult',
    '/bridge/peer/agy/review',
  ]) {
    const response = await requestJson(`${h.tierA.url}${peerPath}`, {
      method: 'POST',
      headers: auth(readSecret),
      body: { cwd: h.wsA, prompt: 'read secret must not peer', hopDepth: 0 },
    });
    assert.equal(response.status, 403, `${peerPath} must reject readSecret`);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.code, 'INSUFFICIENT_SCOPE');
  }

  const plan = await requestJson(`${h.tierA.url}/bridge/plan-chunks`, {
    method: 'POST',
    headers: auth(readSecret),
    body: { chunks: [] },
  });
  assert.equal(plan.status, 403);
  assert.equal(plan.json.code, 'INSUFFICIENT_SCOPE');

  for (const execPath of ['/bridge/exec', '/bridge/session/create', '/bridge/session/send', '/bridge/session/cancel']) {
    const response = await requestJson(`${h.tierA.url}${execPath}`, {
      method: 'POST',
      headers: auth(readSecret),
      body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
    });
    assert.equal(response.status, 403, `${execPath} must reject readSecret`);
    assert.equal(response.json.code, 'INSUFFICIENT_SCOPE');
  }

  // The drivers were never touched by any of the denials above.
  assert.equal(h.captured.codex.length, 0, 'readSecret must not reach the codex driver');
  assert.equal(h.captured.agy.length, 0, 'readSecret must not reach the agy driver');
});

test('consultSecret can peer-consult but cannot execute', async () => {
  const h = await harness();

  const consult = await requestJson(`${h.tierA.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: auth(h.agyFile.consultSecret),
    body: { cwd: h.wsA, prompt: 'please consult', hopDepth: 0 },
  });
  assert.equal(consult.status, 200);
  assert.equal(consult.json.ok, true);

  for (const execPath of ['/bridge/exec', '/bridge/session/create']) {
    const response = await requestJson(`${h.tierA.url}${execPath}`, {
      method: 'POST',
      headers: auth(h.agyFile.consultSecret),
      body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
    });
    assert.equal(response.status, 403, `${execPath} must reject consultSecret`);
    assert.equal(response.json.code, 'INSUFFICIENT_SCOPE');
  }

  // execSecret covers every lower scope too.
  const execStatus = await requestJson(`${h.tierA.url}/bridge/status`, { headers: auth(h.agyFile.execSecret) });
  assert.equal(execStatus.status, 200);
});

test('non-loopback Host and Origin are refused before authentication', async () => {
  const h = await harness();

  const badHost = await requestJson(`${h.tierA.url}/bridge/status`, {
    headers: { ...auth(h.agyFile.readSecret), host: 'attacker.example.com' },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.code, 'INVALID_HOST');

  const badOrigin = await requestJson(`${h.tierA.url}/bridge/status`, {
    headers: { ...auth(h.agyFile.readSecret), origin: 'http://attacker.example.com' },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.code, 'FORBIDDEN_ORIGIN');

  const goodOrigin = await requestJson(`${h.tierA.url}/bridge/status`, {
    headers: { ...auth(h.agyFile.readSecret), origin: 'http://127.0.0.1' },
  });
  assert.equal(goodOrigin.status, 200, 'a loopback Origin must be accepted');

  const noAuth = await requestJson(`${h.tierA.url}/bridge/status`);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.code, 'UNAUTHORIZED');

  const unknownSecret = await requestJson(`${h.tierA.url}/bridge/status`, { headers: auth('f'.repeat(64)) });
  assert.equal(unknownSecret.status, 401, 'an unknown secret must not be upgraded to any scope');
});

/* ------------------------------------------------------------------ *
 * 3. Tier A direct exec vs tier B ticketed exec
 * ------------------------------------------------------------------ */

test('tier A runs an exec secret directly but keeps the workspace boundary', async () => {
  const h = await harness();

  const direct = await requestJson(`${h.tierA.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(h.agyFile.execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(direct.status, 200, JSON.stringify(direct.json));
  assert.equal(direct.json.ok, true);
  assert.equal(direct.json.exitCode, 0);

  // Credential directory: refused even though the binary is fine.
  const dartDir = await requestJson(`${h.tierA.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(h.agyFile.execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: path.join(os.homedir(), '.dsh') },
  });
  assert.equal(dartDir.status, 403, dartDir.text);
  assert.equal(dartDir.json.ok, false);
  assert.equal(dartDir.json.code, 'CREDENTIAL_PATH_DENIED');

  // Outside every registered root.
  const outside = await requestJson(`${h.tierA.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(h.agyFile.execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: path.dirname(h.sandbox) },
  });
  assert.equal(outside.status, 403, outside.text);
  assert.equal(outside.json.ok, false);
  assert.equal(outside.json.code, 'WORKSPACE_NOT_ALLOWED');
  assert.equal(outside.json.policyCode, 'PATH_OUTSIDE_WORKSPACE');
  assert.notEqual(outside.json.exitCode, 0, 'an out-of-workspace exec must never run');

  // Credential path smuggled through argv.
  const argvSmuggle = await requestJson(`${h.tierA.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(h.agyFile.execSecret),
    body: { command: process.execPath, args: ['--version', path.join(os.homedir(), '.codex', 'auth.json')], cwd: h.wsA },
  });
  assert.equal(argvSmuggle.status, 403, argvSmuggle.text);
  assert.equal(argvSmuggle.json.ok, false);
  assert.equal(argvSmuggle.json.code, 'CREDENTIAL_PATH_DENIED');
});

test('tier B requires a one-shot boot-bound ticket', async () => {
  const h = await harness();
  const execSecret = h.tierCodexFile.execSecret;

  // 1) No ticket at all.
  const missing = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(missing.status, 403);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.code, 'EXEC_TICKET_REQUIRED');

  // 2) A tampered signature.
  const genuine = h.tierB.issueExecTicket({ scope: 'exec' });
  const tampered = `${genuine.ticket.slice(0, -1)}${genuine.ticket.endsWith('A') ? 'B' : 'A'}`;
  const tamperedResponse = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(execSecret), 'x-exec-ticket': tampered },
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(tamperedResponse.status, 403);
  assert.equal(tamperedResponse.json.code, 'EXEC_TICKET_REQUIRED');

  // 3) A ticket signed by a foreign secret for this same boot.
  const foreignSecretManager = new ExecTicketManager({ bootId: h.tierB.bootId, secret: 'not-the-server-secret' });
  const foreignSecret = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(execSecret), 'x-exec-ticket': foreignSecretManager.issueTicket({ scope: 'exec' }).ticket },
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(foreignSecret.status, 403);
  assert.equal(foreignSecret.json.code, 'EXEC_TICKET_REQUIRED');

  // 4) A ticket from another boot.
  const crossBoot = new ExecTicketManager({ bootId: 'other-boot', secret: 'other-secret' });
  const crossBootResponse = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(execSecret), 'x-exec-ticket': crossBoot.issueTicket({ scope: 'exec' }).ticket },
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(crossBootResponse.status, 403);
  assert.equal(crossBootResponse.json.code, 'EXEC_TICKET_REQUIRED');

  // 5) A genuine ticket runs exactly once.
  assert.match(genuine.ticket, /^t1\./, 'tickets must use the t1 envelope');
  const accepted = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(execSecret), 'x-exec-ticket': genuine.ticket },
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.ok, true);

  // 6) The same ticket again is a replay.
  const replay = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(execSecret), 'x-exec-ticket': genuine.ticket },
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA },
  });
  assert.equal(replay.status, 403);
  assert.equal(replay.json.code, 'EXEC_TICKET_REQUIRED');

  // 7) The body carrier is equally supported, and equally single-use.
  const viaBody = h.tierB.issueExecTicket({ scope: 'exec' });
  const bodyTicket = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA, execTicket: viaBody.ticket },
  });
  assert.equal(bodyTicket.status, 200);
  const bodyReplay = await requestJson(`${h.tierB.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: h.wsA, execTicket: viaBody.ticket },
  });
  assert.equal(bodyReplay.status, 403);
  assert.equal(bodyReplay.json.code, 'EXEC_TICKET_REQUIRED');
});

/* ------------------------------------------------------------------ *
 * 4. Zero-hop hard denial + read-only hard lock
 * ------------------------------------------------------------------ */

test('hopDepth >= 1 is denied on both carriers without touching a driver', async () => {
  const h = await harness();
  const before = h.captured.codex.length + h.captured.agy.length;

  for (const peerPath of ['/bridge/peer/codex/consult', '/bridge/peer/codex/review', '/bridge/peer/agy/consult']) {
    const viaBody = await requestJson(`${h.tierA.url}${peerPath}`, {
      method: 'POST',
      headers: auth(h.agyFile.consultSecret),
      body: { cwd: h.wsA, prompt: 'recursive attempt', hopDepth: 1 },
    });
    assert.equal(viaBody.status, 403, `${peerPath} must deny body hopDepth=1`);
    assert.equal(viaBody.json.ok, false);
    assert.equal(viaBody.json.code, 'RECURSIVE_CONSULT_DENIED');
  }

  const viaHeader = await requestJson(`${h.tierA.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: { ...auth(h.agyFile.consultSecret), 'x-bridge-hop-depth': '2' },
    body: { cwd: h.wsA, prompt: 'recursive attempt via header', hopDepth: 0 },
  });
  assert.equal(viaHeader.status, 403);
  assert.equal(viaHeader.json.code, 'RECURSIVE_CONSULT_DENIED');

  const viaHeaderOnly = await requestJson(`${h.tierA.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: { ...auth(h.agyFile.consultSecret), 'x-bridge-hop-depth': '1' },
    body: { cwd: h.wsA, prompt: 'recursive attempt header only' },
  });
  assert.equal(viaHeaderOnly.status, 403);
  assert.equal(viaHeaderOnly.json.code, 'RECURSIVE_CONSULT_DENIED');

  const after = h.captured.codex.length + h.captured.agy.length;
  assert.equal(after, before, 'a denied recursive consult must never invoke a driver');
});

test('a hopDepth 0 peer request is hard-locked to read-only by the server', async () => {
  const h = await harness();
  const codexSink = h.captured.codex;
  const agySink = h.captured.agy;
  codexSink.length = 0;
  agySink.length = 0;

  const codexResponse = await requestJson(`${h.tierA.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: auth(h.agyFile.consultSecret),
    // The caller tries to widen the sandbox and to self-approve.
    body: {
      cwd: h.wsA,
      prompt: 'consult me',
      hopDepth: 0,
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      headlessDenyOnAsk: false,
    },
  });
  assert.equal(codexResponse.status, 200);
  assert.equal(codexSink.length, 1, 'exactly one driver call is expected');
  const forwarded = codexSink[0].options;
  assert.equal(forwarded.sandboxMode, 'read-only', 'the server must force read-only');
  assert.equal(forwarded.approvalPolicy, 'never', 'the server must force approvalPolicy=never');
  assert.equal(forwarded.headlessDenyOnAsk, true, 'the server must force headless deny-on-ask');
  assert.equal(forwarded.hopDepth, undefined, 'the hop counter must never reach the driver');
  assert.equal(forwarded.prompt, 'consult me');

  const agyReview = await requestJson(`${h.tierA.url}/bridge/peer/agy/review`, {
    method: 'POST',
    headers: auth(h.codexFile.consultSecret),
    body: { cwd: h.wsA, prompt: 'review me', hopDepth: 0, sandboxMode: 'danger-full-access' },
  });
  assert.equal(agyReview.status, 200);
  assert.equal(agySink.length, 1);
  assert.equal(agySink[0].action, 'review');
  assert.equal(agySink[0].options.sandboxMode, 'read-only');
  assert.equal(agySink[0].options.headlessDenyOnAsk, true);
});

/* ------------------------------------------------------------------ *
 * 5. Status, cross-workspace quote, chunk planning
 * ------------------------------------------------------------------ */

test('status reports freshness and both drivers', async () => {
  const h = await harness();
  const response = await requestJson(`${h.tierA.url}/bridge/status`, { headers: auth(h.agyFile.readSecret) });

  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.bootId, h.tierA.bootId);
  assert.equal(typeof response.json.buildId, 'string');
  assert.equal(typeof response.json.stale, 'boolean');
  assert.equal(response.json.requireServerTicket, false);

  assert.equal(typeof response.json.drivers, 'object');
  assert.equal(response.json.drivers.agy.available, true);
  assert.equal(response.json.drivers.codex.available, true);
  assert.equal(response.json.drivers.codex.provider, 'codex');

  assert.ok(Array.isArray(response.json.workspaces));
  assert.ok(response.json.workspaces.length >= 2, 'both registered workspaces must be reported');
  assert.equal(typeof response.json.counts, 'object');
});

test('compact /bridge/context with sessionId drops redundant fields and truncates user prompts', async () => {
  const h = await harness();
  const session = h.store.createSession({
    workspaceRoot: h.wsA,
    clientId: 'agy',
    threadOrConvId: 'compact-1',
  });
  assert.equal(session.ok, true);

  // 真实形状：AGY 自己发出去的长 prompt（5000 字）后面跟着一段短回复。
  const longPrompt = `长 prompt${'P'.repeat(5_000)}`;
  const shortReply = '回答完毕。';
  h.store.appendMessage(session.sessionId, { role: 'user', text: longPrompt });
  h.store.appendMessage(session.sessionId, { role: 'assistant', text: shortReply });

  const slim = await requestJson(`${h.tierA.url}/bridge/context`, {
    method: 'POST',
    headers: auth(h.agyFile.readSecret),
    body: { sessionId: session.sessionId, compact: true },
  });
  assert.equal(slim.status, 200);
  assert.equal(slim.json.ok, true);
  assert.equal(slim.json.compact, true);

  // sessionId 已在顶层给出，重复的 sessions 数组、全量 counts 块必须消失。
  assert.equal(slim.json.sessions, undefined, 'the duplicated sessions array must be dropped');
  assert.equal(slim.json.counts, undefined, 'the verbose counts block must be dropped');
  // 空数组省略，非空字段保留。
  assert.equal(slim.json.pendingAsks, undefined);
  assert.equal(slim.json.pendingApprovals, undefined);
  assert.equal(slim.json.inbox, undefined);
  assert.equal(slim.json.steerQueued, 0);
  assert.equal(slim.json.session.sessionId, session.sessionId, 'the single session object must survive');
  assert.equal(typeof slim.json.totalSessions, 'number', 'totalSessions stays for shape compatibility');

  // user 文本截断到 120 字 + 标记；assistant 正文完整。
  const user = slim.json.messages.find((m) => m.role === 'user');
  assert.equal(user.text, `${longPrompt.slice(0, 120)}…[truncated]`);
  assert.equal(user.text.length, 120 + '…[truncated]'.length);
  assert.equal(user.truncated, true);
  const assistant = slim.json.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.text, shortReply, 'assistant text must never be truncated');

  // 体积回归：紧凑回包必须比全量视角小 80% 以上。
  const full = await requestJson(`${h.tierA.url}/bridge/context`, {
    method: 'POST',
    headers: auth(h.agyFile.readSecret),
    body: { sessionId: session.sessionId, compact: false },
  });
  assert.equal(full.status, 200);
  assert.ok(Array.isArray(full.json.sessions), 'compact:false must keep the legacy full shape');
  assert.equal(typeof full.json.counts, 'object');
  assert.ok(Array.isArray(full.json.pendingAsks));
  const fullBytes = Buffer.byteLength(JSON.stringify(full.json), 'utf8');
  const slimBytes = Buffer.byteLength(JSON.stringify(slim.json), 'utf8');
  assert.ok(
    slimBytes * 5 < fullBytes,
    `compact response must shed 80%+ of the payload (full=${fullBytes}B, slim=${slimBytes}B)`,
  );

  // 没有 sessionId 的工作区视角维持旧结构：不触发紧凑裁剪。
  const overview = await requestJson(`${h.tierA.url}/bridge/context`, {
    method: 'POST',
    headers: auth(h.agyFile.readSecret),
    body: { workspaceRoot: h.wsA, compact: true },
  });
  assert.equal(overview.status, 200);
  assert.ok(Array.isArray(overview.json.sessions), 'workspace overview still lists sessions');
  assert.equal(typeof overview.json.counts, 'object');
});

test('quote refuses a cross-workspace session', async () => {
  const h = await harness();

  const session = h.store.createSession({ workspaceRoot: h.wsA, clientId: 'agy', threadOrConvId: 'quote-1' });
  assert.equal(session.ok, true);

  const crossWorkspace = await requestJson(`${h.tierA.url}/bridge/quote`, {
    method: 'POST',
    headers: auth(h.agyFile.readSecret),
    body: { sessionId: session.sessionId, workspaceRoot: h.wsB },
  });
  assert.equal(crossWorkspace.status, 403, crossWorkspace.text);
  assert.equal(crossWorkspace.json.ok, false);
  assert.equal(crossWorkspace.json.code, 'SESSION_WORKSPACE_MISMATCH');

  const sameWorkspace = await requestJson(`${h.tierA.url}/bridge/quote`, {
    method: 'POST',
    headers: auth(h.agyFile.readSecret),
    body: { sessionId: session.sessionId, workspaceRoot: h.wsA },
  });
  assert.equal(sameWorkspace.status, 200);
  assert.equal(sameWorkspace.json.ok, true);
});

test('plan-chunks lays a valid contract into parallel waves', async () => {
  const h = await harness();

  const response = await requestJson(`${h.tierA.url}/bridge/plan-chunks`, {
    method: 'POST',
    headers: auth(h.agyFile.consultSecret),
    body: {
      maxConcurrency: 3,
      chunks: [
        {
          chunkId: 'alpha',
          ownedFiles: ['dsh-plugin/lib/core/alpha.mjs'],
          readOnlyRefs: [],
          verifyCmd: 'node --check dsh-plugin/lib/core/alpha.mjs',
          dependsOn: [],
        },
        {
          chunkId: 'beta',
          ownedFiles: ['dsh-plugin/lib/core/beta.mjs'],
          readOnlyRefs: [],
          verifyCmd: 'node --check dsh-plugin/lib/core/beta.mjs',
          dependsOn: [],
        },
      ],
    },
  });

  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true, JSON.stringify(response.json.errors || []));
  assert.ok(Array.isArray(response.json.waves));
  assert.equal(response.json.waves.length, 1, 'two independent chunks fit one wave');
  assert.deepEqual([...response.json.waves[0]].sort(), ['alpha', 'beta']);

  // An exclusive-ownership conflict must be reported, not silently planned.
  const conflict = await requestJson(`${h.tierA.url}/bridge/plan-chunks`, {
    method: 'POST',
    headers: auth(h.agyFile.consultSecret),
    body: {
      chunks: [
        { chunkId: 'one', ownedFiles: ['shared.mjs'], readOnlyRefs: [], verifyCmd: 'node --check shared.mjs' },
        { chunkId: 'two', ownedFiles: ['shared.mjs'], readOnlyRefs: [], verifyCmd: 'node --check shared.mjs' },
      ],
    },
  });
  assert.equal(conflict.status, 200);
  assert.equal(conflict.json.ok, false, 'overlapping ownership must fail the contract');
  assert.ok(Array.isArray(conflict.json.errors) && conflict.json.errors.length > 0);
});

/* ------------------------------------------------------------------ *
 * 6. Single-subscription graceful degradation (both directions)
 * ------------------------------------------------------------------ */

test('a missing agy degrades alone; codex and status stay healthy', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-agy-'));
  const workspace = path.join(sandbox, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    codexDriver: recordingDriver('codex', []),
    agyDriver: unavailableDriver('agy'),
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-codex-client.json'));

    const status = await requestJson(`${server.url}/bridge/status`, { headers: auth(discovery.readSecret) });
    assert.equal(status.status, 200);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.drivers.agy.available, false);
    assert.equal(status.json.drivers.codex.available, true);

    const agyPeer = await requestJson(`${server.url}/bridge/peer/agy/consult`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, prompt: 'agy consult', hopDepth: 0 },
    });
    assert.equal(agyPeer.status, 503);
    assert.equal(agyPeer.json.ok, false);
    assert.equal(agyPeer.json.code, 'PEER_UNAVAILABLE');
    assert.equal(agyPeer.json.provider, 'agy');

    const codexPeer = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, prompt: 'codex consult', hopDepth: 0 },
    });
    assert.equal(codexPeer.status, 200, 'the healthy peer must keep working');
    assert.equal(codexPeer.json.ok, true);
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('a missing codex degrades alone; agy and status stay healthy', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-codex-'));
  const workspace = path.join(sandbox, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    codexDriver: unavailableDriver('codex'),
    agyDriver: recordingDriver('agy', []),
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));

    const codexPeer = await requestJson(`${server.url}/bridge/peer/codex/review`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, prompt: 'codex review', hopDepth: 0 },
    });
    assert.equal(codexPeer.status, 503);
    assert.equal(codexPeer.json.code, 'PEER_UNAVAILABLE');
    assert.equal(codexPeer.json.provider, 'codex');

    const agyPeer = await requestJson(`${server.url}/bridge/peer/agy/review`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, prompt: 'agy review', hopDepth: 0 },
    });
    assert.equal(agyPeer.status, 200);
    assert.equal(agyPeer.json.ok, true);

    const status = await requestJson(`${server.url}/bridge/status`, { headers: auth(discovery.readSecret) });
    assert.equal(status.status, 200);
    assert.equal(status.json.drivers.codex.available, false);
    assert.equal(status.json.drivers.agy.available, true);
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 7. Cordis plugin lifecycle
 * ------------------------------------------------------------------ */

test('apply mounts tools, exposes the service and disposes idempotently', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-plugin-'));
  const workspace = path.join(sandbox, 'ws');
  const discoveryDir = path.join(sandbox, 'discovery');
  fs.mkdirSync(workspace, { recursive: true });

  const { ctx, registered, provided, effects } = createMockCordis(workspace);

  let service = null;
  try {
    service = await apply(ctx, {
      port: 0,
      discoveryDir,
      allowedWorkspaces: [workspace],
      peerTools: false,
    });

    const names = registered.map((definition) => definition.name);
    for (const required of ['bridge_status', 'bridge_plan_chunks', 'bridge_usage_report', 'bridge_inbox_reply']) {
      assert.ok(names.includes(required), `tool ${required} must be registered`);
    }
    for (const definition of registered) {
      assert.equal(typeof definition.handler, 'function', `${definition.name} must expose a handler`);
    }

    assert.equal(provided.get('dshAgyCodexBridge'), service, 'the service must be provided under dshAgyCodexBridge');
    assert.equal(effects.length, 1, 'exactly one teardown effect must be registered');

    assert.ok(service.port > 0);
    assert.match(service.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-agy-client.json')), true);
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-codex-client.json')), true);

    // The plugin's own tools are live against the running bridge.
    const statusTool = registered.find((definition) => definition.name === 'bridge_status');
    const status = await statusTool.handler({});
    assert.equal(status.ok, true);
    assert.equal(status.bootId, service.bootId);

    const planTool = registered.find((definition) => definition.name === 'bridge_plan_chunks');
    const plan = await planTool.handler({
      chunks: [{ chunkId: 'solo', ownedFiles: ['solo.mjs'], readOnlyRefs: [], verifyCmd: 'node --check solo.mjs' }],
    });
    assert.equal(plan.ok, true);

    // The bridge answers HTTP while the plugin owns it.
    const discovery = readJson(path.join(discoveryDir, 'dsh-agy-client.json'));
    const httpStatus = await requestJson(`${service.url}/bridge/status`, { headers: auth(discovery.readSecret) });
    assert.equal(httpStatus.status, 200);
    assert.equal(httpStatus.json.bootId, service.bootId);

    const first = await service.dispose();
    assert.equal(first.ok, true, `dispose reported errors: ${(first.errors || []).join('; ')}`);
    assert.equal(service.disposed, true);
    assert.equal(fs.existsSync(path.join(discoveryDir, 'dsh-agy-client.json')), false, 'discovery files must be removed');

    const second = await service.dispose();
    assert.equal(second.alreadyDisposed, true, 'dispose must be idempotent');
  } finally {
    if (service && !service.disposed) await service.dispose();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('a failed ticket manager injection is refused at construction', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-boot-'));
  try {
    const foreignManager = new ExecTicketManager({ bootId: 'not-this-boot', secret: 'x' });
    await assert.rejects(
      () =>
        startUnifiedBridgeServer({
          pluginRoot: PLUGIN_ROOT,
          port: 0,
          discoveryDir: path.join(sandbox, 'discovery'),
          requireServerTicket: true,
          execTicketManager: foreignManager,
        }),
      /bootId must equal/,
      'a ticket manager bound to another boot must be rejected',
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('/bridge/peer/codex/consult normalizes question alias while preserving prompt priority', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-question-'));
  const workspace = path.join(sandbox, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const received = [];

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    codexDriver: {
      probe: async () => ({ available: true, provider: 'codex' }),
      consult: async (opts) => {
        received.push(opts);
        if (!opts.prompt) {
          return { ok: false, code: 'PROMPT_REQUIRED', provider: 'codex', error: 'prompt is required' };
        }
        return { ok: true, provider: 'codex', text: opts.prompt };
      },
      review: async () => ({ ok: true, provider: 'codex' }),
    },
    agyDriver: recordingDriver('agy', []),
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));

    const qOnly = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, question: 'from-question', hopDepth: 0 },
    });
    assert.equal(qOnly.status, 200);
    assert.equal(qOnly.json.ok, true);
    assert.equal(qOnly.json.text, 'from-question');

    const both = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, prompt: 'from-prompt', question: 'from-question', hopDepth: 0 },
    });
    assert.equal(both.status, 200);
    assert.equal(both.json.text, 'from-prompt');

    const emptyPrompt = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: auth(discovery.consultSecret),
      body: { cwd: workspace, prompt: '', question: 'fallback-ignored', hopDepth: 0 },
    });
    assert.equal(emptyPrompt.status, 200);
    assert.equal(emptyPrompt.json.ok, false);
    assert.equal(emptyPrompt.json.code, 'PROMPT_REQUIRED');
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 9. P0-1: dsh_send_message alias ladder, strict text > message > prompt
 * ------------------------------------------------------------------ */

test('dsh_send_message accepts the prompt alias with text > message > prompt precedence', async () => {
  const h = await harness();
  const session = h.store.createSession({ workspaceRoot: h.wsA, clientId: 'agy', threadOrConvId: 'send-alias-1' });
  assert.equal(session.ok, true);

  const send = (body) =>
    requestJson(`${h.tierA.url}/bridge/session/send`, {
      method: 'POST',
      headers: auth(h.agyFile.execSecret),
      body: { sessionId: session.sessionId, ...body },
    });

  const allThree = await send({ text: 'from-text', message: 'from-message', prompt: 'from-prompt' });
  assert.equal(allThree.status, 200);
  assert.equal(allThree.json.ok, true);

  const messageOverPrompt = await send({ message: 'from-message', prompt: 'from-prompt' });
  assert.equal(messageOverPrompt.status, 200);

  const promptOnly = await send({ prompt: 'from-prompt' });
  assert.equal(promptOnly.status, 200);

  const context = h.store.getContext({ sessionId: session.sessionId, clientId: 'agy' });
  const userTexts = context.messages.filter((message) => message.role === 'user').map((message) => message.text);
  assert.deepEqual(
    userTexts,
    ['from-text', 'from-message', 'from-prompt'],
    'text must win over message, and message over prompt',
  );
});

/* ------------------------------------------------------------------ *
 * 10. P2: async consult job handles on the existing peer routes
 * ------------------------------------------------------------------ */

test('codex_consult jobId polls a job and /bridge/peer/codex/status stays consult-scoped', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-jobs-'));
  const workspace = path.join(sandbox, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const calls = [];
  const jobs = new Map([
    [
      'cxj_demo_1',
      {
        ok: true,
        jobId: 'cxj_demo_1',
        status: 'running',
        provider: 'codex',
        kind: 'consult',
        threadId: 'thread-1',
        elapsedMs: 42,
        progress: ['spawned'],
        events: 2,
      },
    ],
  ]);
  const jobDriver = {
    async probe() {
      return { available: true, provider: 'codex', binPath: '/fake/codex', version: '9.9.9' };
    },
    async consult(options) {
      calls.push({ action: 'consult', options });
      return { ok: true, provider: 'codex', action: 'consult', jobId: 'cxj_new' };
    },
    async review() {
      return { ok: true, provider: 'codex', action: 'review' };
    },
    getConsultJob(jobId) {
      const job = jobs.get(String(jobId || '').trim());
      return job ? { ...job } : { ok: false, code: 'JOB_NOT_FOUND', error: 'unknown consult job' };
    },
  };

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    allowedWorkspaces: [workspace],
    codexDriver: jobDriver,
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));
    const post = (route, secret, body) =>
      requestJson(`${server.url}${route}`, { method: 'POST', headers: auth(secret), body });

    // A jobId on the consult route is a pure handle lookup: no provider turn.
    const viaConsult = await post('/bridge/peer/codex/consult', discovery.consultSecret, {
      cwd: workspace,
      jobId: 'cxj_demo_1',
      hopDepth: 0,
    });
    assert.equal(viaConsult.status, 200);
    assert.equal(viaConsult.json.jobId, 'cxj_demo_1');
    assert.equal(viaConsult.json.status, 'running');
    assert.equal(calls.length, 0, 'a jobId poll must never spend a consult turn');

    // Dedicated consult-scope status route resolves the same job view.
    const status = await post('/bridge/peer/codex/status', discovery.consultSecret, { jobId: 'cxj_demo_1' });
    assert.equal(status.status, 200);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.threadId, 'thread-1');

    const unknown = await post('/bridge/peer/codex/status', discovery.consultSecret, { jobId: 'cxj_nope' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code, 'JOB_NOT_FOUND');

    const empty = await post('/bridge/peer/codex/status', discovery.consultSecret, {});
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'JOB_ID_REQUIRED');

    // Read secret reaching the consult-scope status route is a hard 403.
    const denied = await post('/bridge/peer/codex/status', discovery.readSecret, { jobId: 'cxj_demo_1' });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');
    assert.equal(denied.json.required, 'consult');
    assert.equal(denied.json.granted, 'read');

    // P0-E: async:true is managed by JobRuntime and returns a runtime job handle while forwarding threadId.
    const asyncLaunch = await post('/bridge/peer/codex/consult', discovery.consultSecret, {
      cwd: workspace,
      prompt: 'launch async',
      async: true,
      threadId: 'thread-9',
      hopDepth: 0,
    });
    assert.equal(asyncLaunch.status, 200);
    assert.equal(asyncLaunch.json.ok, true);
    assert.equal(asyncLaunch.json.async, true);
    assert.ok(typeof asyncLaunch.json.jobId === 'string' && asyncLaunch.json.jobId.length > 0);
    const waited = await post('/bridge/peer/codex/wait', discovery.consultSecret, {
      jobId: asyncLaunch.json.jobId,
      timeoutSec: 5,
    });
    assert.equal(waited.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.threadId, 'thread-9');
    assert.equal(calls[0].options.prompt, 'launch async');
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 11. P1-2: `unchanged` passthrough and opt-in `maxMessageChars`
 * ------------------------------------------------------------------ */

test('context returns the unchanged dedupe packet verbatim and caps assistant text only on request', async () => {
  const h = await harness();
  const session = h.store.createSession({ workspaceRoot: h.wsA, clientId: 'agy', threadOrConvId: 'ctx-p1-2' });
  assert.equal(session.ok, true);

  const longReply = 'R'.repeat(900);
  h.store.appendMessage(session.sessionId, { role: 'assistant', text: longReply });
  const lastSeq = h.store.getSession(session.sessionId).lastSeq;
  assert.ok(Number.isInteger(lastSeq) && lastSeq > 0);

  const read = (body) =>
    requestJson(`${h.tierA.url}/bridge/context`, {
      method: 'POST',
      headers: auth(h.agyFile.readSecret),
      body: { sessionId: session.sessionId, ...body },
    });

  // No maxMessageChars: assistant text stays byte-for-byte intact (regression guard).
  const unlimited = await read({});
  assert.equal(unlimited.status, 200);
  const fullAssistant = unlimited.json.messages.find((message) => message.role === 'assistant');
  assert.equal(fullAssistant.text, longReply);
  assert.equal(fullAssistant.truncated, undefined);

  // Explicit positive cap: head + suffix + truncated/originalChars.
  const capped = await read({ maxMessageChars: 300 });
  assert.equal(capped.status, 200);
  const cappedAssistant = capped.json.messages.find((message) => message.role === 'assistant');
  assert.equal(cappedAssistant.text, `${'R'.repeat(300)}…[truncated]`);
  assert.equal(cappedAssistant.truncated, true);
  assert.equal(cappedAssistant.originalChars, longReply.length);

  // Same cursor, identical signature -> the store's minimal packet is returned as-is.
  const unchanged = await read({ sinceSeq: lastSeq });
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.json.ok, true);
  assert.equal(unchanged.json.unchanged, true);
  assert.equal(unchanged.json.sessionId, session.sessionId);
  assert.equal(unchanged.json.lastSeq, lastSeq);
  assert.match(String(unchanged.json.hint), /dsh_wait/);
  assert.deepEqual(unchanged.json.messages, []);
  assert.equal(unchanged.json.sessions, undefined, 'the dedupe packet must not be re-inflated');
  assert.equal(unchanged.json.counts, undefined);
});
test('Codex can consult AGY before DSH opens a session without granting exec roots', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-cold-test-'));
  const seen = [];
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT, port: 0, discoveryDir: sandbox, jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver: recordingDriver('agy', seen),
    hostAdapter: { ensureWorkspace(root, options) {
      assert.equal(options.autoRegister, false);
      return { source: root === sandbox ? 'host' : 'store', workspaceRoot: root };
    } },
  });
  const discovery = readJson(path.join(sandbox, 'dsh-codex-client.json'));
  const call = (body, action = 'consult') => requestJson(server.url + '/bridge/peer/agy/' + action, {
    method: 'POST', headers: auth(discovery.consultSecret), body: { prompt: 'hello', ...body },
  });
  let isolated;
  try {
    assert.equal((await call({})).status, 200);
    isolated = seen[0].options.cwd;
    assert.deepEqual(fs.readdirSync(isolated), []);
    assert.equal(seen[0].options.sandboxMode, 'read-only');
    assert.equal((await call({ prompt: '', diffText: '+ added' }, 'review')).status, 200);
    assert.match(seen[1].options.prompt, /[+] added/);
    assert.equal((await call({ workspaceRoot: sandbox })).status, 200);
    assert.equal(seen[2].options.cwd, sandbox);
    for (const body of [{ cwd: os.homedir() },
      { cwd: sandbox, workspaceRoot: os.homedir() }, { cwd: isolated, async: true }]) {
      assert.equal((await call(body)).json.code, 'WORKSPACE_NOT_ALLOWED');
    }
    // No-cwd calls with files/conversationId resolve against the Read-authorized
    // host root (never exec): they succeed without widening the exec boundary.
    for (const body of [{ files: ['a'] }, { conversationId: 'resume' }]) {
      const allowed = await call(body);
      assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
      assert.equal(allowed.json.ok, true);
    }
    assert.equal(seen.length, 5);
    assert.deepEqual(server.workspacePolicy.listExecRoots(), [], 'host read root must never enter execRoots');
    const status = await requestJson(server.url + '/bridge/status', { headers: auth(discovery.readSecret) });
    assert.deepEqual(status.json.workspaces, []);
    const job = await call({ async: true });
    assert.equal(job.status, 200, JSON.stringify(job.json));
    assert.ok(job.json.jobId);
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(isolated), false);
});

test('Partially warm store still resolves another host-registered workspace without registering exec root', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-warm-test-'));
  const wsA = path.join(sandbox, 'ws-a');
  const wsB = path.join(sandbox, 'ws-b');
  const wsUnreg = path.join(sandbox, 'ws-unreg');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(wsUnreg, { recursive: true });
  const seen = [];
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT, port: 0, discoveryDir: sandbox, jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver: recordingDriver('agy', seen),
    hostAdapter: { ensureWorkspace(root, options) {
      assert.equal(options.autoRegister, false);
      return { source: root === wsB ? 'host' : 'store', workspaceRoot: root };
    } },
  });
  server.store.registerWorkspace(wsA);
  const discovery = readJson(path.join(sandbox, 'dsh-codex-client.json'));
  const call = (body) => requestJson(server.url + '/bridge/peer/agy/consult', {
    method: 'POST', headers: auth(discovery.consultSecret), body: { prompt: 'hello', ...body },
  });
  try {
    assert.equal((await call({ cwd: wsB })).status, 200);
    assert.equal(seen[0].options.cwd, wsB);
    assert.equal((await call({ cwd: wsUnreg })).json.code, 'WORKSPACE_NOT_ALLOWED');
    assert.equal(seen.length, 1);
    const status = await requestJson(server.url + '/bridge/status', { headers: auth(discovery.readSecret) });
    assert.deepEqual(status.json.workspaces, [wsA]);
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 12. Chunk 2: exec failure semantics + first-round workspace adoption
 * ------------------------------------------------------------------ */

test('handleExec returns HTTP 200 with commandFailed for a child that exits non-zero', async () => {
  const h = await harness();

  const failed = await requestJson(`${h.tierA.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(h.agyFile.execSecret),
    body: {
      command: process.execPath,
      args: ['-e', "console.error('bad'); process.exit(2)"],
      cwd: h.wsA,
    },
  });
  assert.equal(failed.status, 200, JSON.stringify(failed.json));
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.code, 'EXEC_FAILED');
  assert.equal(failed.json.exitCode, 2);
  assert.equal(failed.json.commandFailed, true);
  assert.match(String(failed.json.stderr), /bad/);
});

test('handleExec and session creation refuse unregistered cold-start and marker project workspaces without registering them', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-adopt-'));
  const coldProject = path.join(sandbox, 'cold-project');
  const markedProject = path.join(sandbox, 'marked-project');
  fs.mkdirSync(coldProject, { recursive: true });
  fs.writeFileSync(path.join(coldProject, 'package.json'), '{"name":"cold-project"}\n', 'utf8');
  fs.writeFileSync(path.join(coldProject, 'README.md'), '# cold-project\n', 'utf8');
  fs.mkdirSync(markedProject, { recursive: true });
  fs.mkdirSync(path.join(markedProject, '.git'), { recursive: true });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));
    const exec = (cwd) =>
      requestJson(`${server.url}/bridge/exec`, {
        method: 'POST',
        headers: auth(discovery.execSecret),
        body: { command: process.execPath, args: ['--version'], cwd },
      });

    // Project markers (package.json / README.md / .git) are not authorization.
    for (const project of [coldProject, markedProject]) {
      const denied = await exec(project);
      assert.equal(denied.status, 403, JSON.stringify(denied.json));
      assert.equal(denied.json.ok, false);
      assert.equal(denied.json.code, 'WORKSPACE_NOT_ALLOWED');
      assert.equal(denied.json.recoverable, true);
      assert.equal(server.store.hasWorkspace(project), false, 'implicit registration must not happen');
    }

    // Session creation is equally gated before any session record is created.
    for (const project of [coldProject, markedProject]) {
      const created = await requestJson(`${server.url}/bridge/session/create`, {
        method: 'POST',
        headers: auth(discovery.execSecret),
        body: { cwd: project, workspaceRoot: project, title: 'unregistered' },
      });
      assert.equal(created.status, 403, JSON.stringify(created.json));
      assert.equal(created.json.ok, false);
      assert.equal(created.json.code, 'WORKSPACE_NOT_ALLOWED');
      assert.equal(server.store.hasWorkspace(project), false);
    }

    const status = await requestJson(`${server.url}/bridge/status`, {
      headers: auth(discovery.readSecret),
    });
    const listed = status.json.workspaces.map((root) => path.resolve(root).toLowerCase());
    assert.equal(listed.includes(path.resolve(coldProject).toLowerCase()), false);
    assert.equal(listed.includes(path.resolve(markedProject).toLowerCase()), false);
    assert.deepEqual(status.json.workspaces, []);
    assert.equal(server.store.getCounts().sessions, 0, 'no session may be created for an unregistered workspace');
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Codex asks inside MCP once before registering a workspace and resuming the original call', { timeout: 30_000 }, async (t) => {
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tri-register-')));
  const folder = (name) => {
    const root = path.join(sandbox, name);
    fs.mkdirSync(root);
    return root;
  };
  const known = folder('known');
  const fresh = folder('new 电子结构');
  const denied = folder('denied');
  const missing = folder('missing');
  const viaSession = folder('session');
  const registrationOnly = folder('registration only');
  const rows = [{ id: 'known', path: known }];
  const creates = [];
  const registry = {
    async resolveByPath(root) { return rows.find((row) => row.path === root); },
    async create(root, title) {
      creates.push(root);
      assert.equal(title, path.basename(root));
      if (root !== missing) rows.push({ id: title, path: root });
    },
  };
  const store = new BridgeStore();
  const adapter = createHostAdapter({ workspaceRegistry: registry }, store);
  let starts = 0;
  adapter.createSession = async () => ({ ok: true, sessionId: 'local-session-' + ++starts });
  const discoveryDir = path.join(sandbox, 'discovery');
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT, port: 0, store, hostAdapter: adapter,
    workspaceRegistration: createWorkspaceRegistration(adapter), discoveryDir, jobsRoot: path.join(sandbox, 'jobs'),
  });
  const file = path.join(discoveryDir, 'dsh-codex-client.json');
  const discovery = readJson(file);
  assert.equal(readJson(path.join(discoveryDir, 'dsh-agy-client.json')).registrationSecret, undefined);
  const client = spawn(process.execPath, [path.resolve(PLUGIN_ROOT, '../clients/codex-plugin/bin/tri-codex-mcp.mjs')], {
    env: { ...process.env, DSH_CODEX_CLIENT_FILE: file, CODEX_THREAD_ID: 'test-registration' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(async () => {
    client.stdin.end();
    if (client.exitCode === null) client.kill();
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
  const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  function write(body) {
    client.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + String.fromCharCode(10));
  }
  async function read() {
    const line = (await lines.next()).value;
    assert.ok(line && !line.includes(discovery.registrationSecret));
    return JSON.parse(line);
  }
  const invoke = async (method, params) => {
    write({ id: ++nextId, method, params });
    return read();
  };
  const run = (cwd, extra = {}) => invoke('tools/call', {
    name: 'dsh_exec', arguments: { command: process.execPath, args: ['--version'], cwd, ...extra },
  });
  const start = (cwd) => invoke('tools/call', { name: 'dsh_create_session', arguments: { cwd } });
  async function answer(question, root, result) {
    assert.equal(question.method, 'elicitation/create', JSON.stringify(question).slice(0, 300));
    assert.equal(question.params.mode, 'form');
    assert.ok(question.params.message.includes(root));
    assert.equal(question.params.requestedSchema.properties.trust.default, false);
    write({ id: question.id, result });
    const reply = await read();
    assert.equal(reply.id, nextId);
    return reply.result.content[0].text;
  }
  const yes = { action: 'accept', content: { trust: true } };
  const raw = (route, body) => requestJson(server.url + '/bridge/' + route, {
    method: 'POST', headers: auth(discovery.execSecret), body,
  });
  assert.equal((await raw('workspace/prepare', { cwd: fresh })).status, 403);
  assert.equal((await raw('exec', { cwd: fresh, confirmed: true, autoRegister: true })).status, 403);
  await invoke('initialize', { capabilities: {} });
  assert.match((await run(denied)).result.content[0].text, /WORKSPACE_CONFIRMATION_REQUIRED/);
  await invoke('initialize', { capabilities: { elicitation: { form: {} } } });
  assert.match((await start(known)).result.content[0].text, /local-session-/);
  assert.match((await run(fresh, { file: path.join(denied, 'outside.js') })).result.content[0].text, /403/);
  assert.match((await run(fresh, { workspaceRoot: denied })).result.content[0].text, /403/);
  for (const result of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { trust: false } }]) {
    assert.match(await answer(await run(denied), denied, result), /WORKSPACE_TRUST_DECLINED/);
  }
  const shared = await run(denied);
  assert.equal(shared.method, 'elicitation/create');
  const firstId = nextId;
  write({ id: ++nextId, method: 'tools/call', params: {
    name: 'dsh_exec', arguments: { command: process.execPath, args: ['--version'], cwd: denied },
  } });
  write({ id: ++nextId, method: 'ping' });
  assert.equal((await read()).id, nextId);
  await new Promise((resolve) => setTimeout(resolve, 150));
  write({ id: shared.id, result: { action: 'decline' } });
  const declines = [await read(), await read()];
  assert.deepEqual(declines.map((item) => item.id).sort(), [firstId, firstId + 1].sort());
  for (const item of declines) assert.match(item.result.content[0].text, /WORKSPACE_TRUST_DECLINED/);
  const waiting = await run(denied);
  assert.equal(waiting.method, 'elicitation/create');
  write({ method: 'notifications/cancelled', params: { requestId: nextId } });
  assert.match((await read()).result.content[0].text, /WORKSPACE_TRUST_DECLINED/);
  assert.equal(store.hasWorkspace(denied), false);
  assert.deepEqual(creates, []);
  assert.match(await answer(await run(missing), missing, yes), /403/);
  assert.equal(store.hasWorkspace(missing), false);
  assert.match(await answer(await run(fresh), fresh, yes), /HTTP 200/);
  assert.match((await start(fresh)).result.content[0].text, /local-session-/);
  assert.match(await answer(await start(viaSession), viaSession, yes), /local-session-/);
  assert.deepEqual(creates, [missing, fresh, viaSession]);
  const register = () => invoke('tools/call', {
    name: 'dsh_create_session', arguments: { workspaceRoot: registrationOnly, registerWorkspaceOnly: true },
  });
  assert.equal((await requestJson(server.url + '/bridge/workspace/register', {
    method: 'POST', headers: auth(discovery.readSecret), body: { workspaceRoot: registrationOnly },
  })).status, 403);
  assert.equal((await raw('workspace/register', { workspaceRoot: registrationOnly, confirmed: true })).status, 403);
  assert.match(await answer(await register(), registrationOnly, { action: 'decline' }), /WORKSPACE_TRUST_DECLINED/);
  assert.equal(store.hasWorkspace(registrationOnly), false);
  assert.match(await answer(await register(), registrationOnly, yes), /registered/);
  assert.match((await register()).result.content[0].text, /registered/);
  assert.deepEqual(creates, [missing, fresh, viaSession, registrationOnly]);
  assert.equal(starts, 3);
});

test('workspace offers bind the client, directory, registry and expiry across Cordis proxies', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tri-cordis-reg-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [];
  const service = {
    async resolveByPath(dir) { return rows.find((row) => row.path === dir); },
    async create(dir, title) { rows.push({ id: title, path: dir }); },
  };
  let active = service, clock = 1;
  const adapter = createHostAdapter({
    get(name) {
      if (name !== 'workspaceRegistry') return undefined;
      return new Proxy(active, {
        get(target, key) { return key === Symbol.for('cordis.original') ? target : target[key]; },
      });
    },
  });
  const registration = createWorkspaceRegistration(adapter, () => clock);
  const offer = () => registration.offer(root, 'owner').id;
  const accept = (id) => registration.accept(id, root, 'owner');
  assert.equal(registration.offer(os.homedir(), 'owner'), null);
  assert.equal(registration.offer(path.parse(root).root, 'owner'), null);
  const stale = offer();
  clock += 120_001;
  assert.equal(await accept(stale), false);
  const changed = offer();
  active = { ...service };
  assert.equal(await accept(changed), false);
  active = { ...service, async resolveByPath() { throw new Error('registry unavailable'); } };
  assert.equal(await accept(offer()), false);
  active = service;
  const id = offer();
  assert.equal(await registration.accept(id, root, 'other'), false);
  assert.equal(await registration.accept(id, path.dirname(root), 'owner'), false);
  assert.equal(rows.length, 0);
  assert.equal(await accept(id), true);
  assert.equal(await accept(id), false);
  assert.equal(await accept(offer()), true);
  assert.equal(rows.length, 1);
  assert.equal((await adapter.ensureWorkspace(root, { awaitRegistry: true })).source, 'host');
});

test('DSH 0.4 cold start reports ambiguous or unreadable workspaces without adopting or creating them', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tri-ambiguous-')));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const rows = [{ id: 'one', defaultEnvironmentId: 'a' }, { id: 'two', defaultEnvironmentId: 'b' }];
  let writes = 0;
  const registry = {
    list: () => rows,
    async findByMainDirectory() { return rows; },
    async resolveByPath() { return rows[0]; },
    environments: { mainDirectory() { throw Error('environment unavailable'); } },
    create() { writes++; },
  };
  const store = new BridgeStore();
  const adapter = createHostAdapter({ workspaceRegistry: registry, sessionController: { create() { writes++; } } }, store);
  const discoveryDir = path.join(root, 'discovery');
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT, port: 0, discoveryDir, jobsRoot: path.join(root, 'jobs'), store, hostAdapter: adapter,
  });
  t.after(async () => {
    await server.close();
    adapter.dispose();
    store.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const discovery = readJson(path.join(discoveryDir, 'dsh-agy-client.json'));
  for (const code of ['WORKSPACE_AMBIGUOUS', 'WORKSPACE_LOOKUP_FAILED']) {
    for (const route of ['exec', 'session/create']) {
      const body = route === 'exec' ? { cwd: project, command: process.execPath, args: ['--version'] } : { cwd: project };
      const reply = await requestJson(server.url + '/bridge/' + route, {
        method: 'POST', headers: auth(discovery.execSecret), body,
      });
      assert.equal(reply.status, 403);
      assert.equal(reply.json.code, code);
      assert.equal(store.hasWorkspace(project), false);
      assert.equal(writes, 0);
    }
    rows.pop();
  }
});

test('handleExec adopts a host workspaceRegistry workspace not yet loaded in bridge memory', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-hostws-'));
  const hostProject = path.join(sandbox, 'host-project');
  fs.mkdirSync(hostProject, { recursive: true });
  const ensureCalls = [];

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
    hostAdapter: {
      ensureWorkspace(root, options) {
        ensureCalls.push({ root, options });
        return {
          source: path.resolve(root).toLowerCase() === fs.realpathSync.native(hostProject).toLowerCase() ? 'host' : 'store',
          workspaceRoot: root,
        };
      },
    },
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));
    const response = await requestJson(`${server.url}/bridge/exec`, {
      method: 'POST',
      headers: auth(discovery.execSecret),
      body: { command: process.execPath, args: ['--version'], cwd: hostProject },
    });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.ok, true);
    assert.ok(ensureCalls.length >= 1, 'the host registry must be consulted');
    assert.equal(ensureCalls[0].options.autoRegister, false, 'workspace lookup must never auto-register');

    const status = await requestJson(`${server.url}/bridge/status`, {
      headers: auth(discovery.readSecret),
    });
    const listed = status.json.workspaces.map((root) => path.resolve(root).toLowerCase());
    assert.ok(
      listed.includes(fs.realpathSync.native(hostProject).toLowerCase()),
      `host workspace must be registered: ${JSON.stringify(status.json.workspaces)}`,
    );
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('handleExec still refuses credential, missing, temp and markerless directories', async () => {
  const h = await harness();
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-deny-'));
  const emptyDir = path.join(sandbox, 'unmarked-empty');
  fs.mkdirSync(emptyDir, { recursive: true });

  try {
    for (const [label, body, expectedCode] of [
      ['credential directory', { cwd: path.join(os.homedir(), '.dsh') }, 'CREDENTIAL_PATH_DENIED'],
      ['missing directory', { cwd: path.join(sandbox, 'does-not-exist') }, 'WORKSPACE_NOT_ALLOWED'],
      ['temp directory', { cwd: os.tmpdir() }, 'WORKSPACE_NOT_ALLOWED'],
      ['unmarked directory (cwd)', { cwd: emptyDir }, 'WORKSPACE_NOT_ALLOWED'],
      ['unmarked directory (explicit workspaceRoot)', { cwd: emptyDir, workspaceRoot: emptyDir }, 'WORKSPACE_NOT_ALLOWED'],
    ]) {
      const response = await requestJson(`${h.tierA.url}/bridge/exec`, {
        method: 'POST',
        headers: auth(h.agyFile.execSecret),
        body: { command: process.execPath, args: ['--version'], ...body },
      });
      assert.equal(response.status, 403, `${label}: ${JSON.stringify(response.json)}`);
      assert.equal(response.json.ok, false, `${label}: must not run`);
      assert.equal(response.json.code, expectedCode, label);
      assert.equal(
        response.json.recoverable,
        expectedCode !== 'CREDENTIAL_PATH_DENIED',
        `${label}: recoverable must distinguish credential denials`,
      );
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('handlePeer agy consult refuses a marked new project until it is explicitly registered', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-peer-adopt-'));
  const projectDir = path.join(sandbox, 'peer-project');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"peer-project"}\n', 'utf8');
  fs.writeFileSync(path.join(projectDir, 'README.md'), '# peer-project\n', 'utf8');
  const seen = [];

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver: recordingDriver('agy', seen),
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));
    const consult = () =>
      requestJson(`${server.url}/bridge/peer/agy/consult`, {
        method: 'POST',
        headers: auth(discovery.consultSecret),
        body: { cwd: projectDir, prompt: 'hello', hopDepth: 0 },
      });

    // Project markers are not authorization; nothing is registered implicitly.
    const denied = await consult();
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.equal(denied.json.ok, false);
    assert.equal(denied.json.code, 'WORKSPACE_NOT_ALLOWED');
    assert.equal(seen.length, 0, 'a marker-only project must never reach the driver');
    assert.equal(server.store.hasWorkspace(projectDir), false);

    const beforeStatus = await requestJson(`${server.url}/bridge/status`, {
      headers: auth(discovery.readSecret),
    });
    assert.deepEqual(beforeStatus.json.workspaces, []);

    // Explicit registration is the only path that authorizes the root.
    server.store.registerWorkspace(projectDir, { source: 'user-explicit' });
    const allowed = await consult();
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
    assert.equal(allowed.json.ok, true);
    assert.equal(seen.length, 1, 'exactly one consult turn is expected');
    assert.equal(
      path.resolve(seen[0].options.cwd).toLowerCase(),
      path.resolve(projectDir).toLowerCase(),
      'the registered project directory must be used as this consult cwd',
    );
    assert.equal(seen[0].options.sandboxMode, 'read-only');

    const status = await requestJson(`${server.url}/bridge/status`, {
      headers: auth(discovery.readSecret),
    });
    assert.equal(
      status.json.workspaces.some(
        (root) => path.resolve(root).toLowerCase() === path.resolve(projectDir).toLowerCase(),
      ),
      true,
      'explicit registration must be visible to the policy snapshot',
    );
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('handlePeer agy consult refuses unmarked, credential, missing, temp and home paths', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p1d-peer-deny-'));
  const emptyDir = path.join(sandbox, 'ws-unreg');
  fs.mkdirSync(emptyDir, { recursive: true });
  const seen = [];

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
    agyDriver: recordingDriver('agy', seen),
  });

  try {
    const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-agy-client.json'));
    const call = (body) =>
      requestJson(`${server.url}/bridge/peer/agy/consult`, {
        method: 'POST',
        headers: auth(discovery.consultSecret),
        body: { prompt: 'hello', hopDepth: 0, ...body },
      });

    for (const [label, body] of [
      ['unmarked empty dir', { cwd: emptyDir }],
      ['credential dir', { cwd: path.join(os.homedir(), '.dsh') }],
      ['missing dir', { cwd: path.join(sandbox, 'missing-dir') }],
      ['temp dir', { cwd: os.tmpdir() }],
      ['home dir', { cwd: os.homedir() }],
    ]) {
      const response = await call(body);
      assert.equal(response.status, 403, `${label}: ${JSON.stringify(response.json)}`);
      assert.equal(response.json.code, 'WORKSPACE_NOT_ALLOWED', label);
    }
    assert.equal(seen.length, 0, 'no denied consult may reach the driver');

    const status = await requestJson(`${server.url}/bridge/status`, {
      headers: auth(discovery.readSecret),
    });
    assert.deepEqual(status.json.workspaces, []);
  } finally {
    await server.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
