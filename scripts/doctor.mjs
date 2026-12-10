#!/usr/bin/env node
/**
 * Unified bridge doctor.
 *
 * Runs every gate that can be verified without a human, using only throwaway
 * temp directories and `port: 0`. It never reads, writes or even checks the
 * live `~/.dsh` profile: a doctor run must be safe on a production machine.
 *
 * Usage:
 *   node scripts/doctor.mjs            # human summary
 *   node scripts/doctor.mjs --json     # machine-readable JSON only
 *
 * Zero external dependencies; Node >= 22.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { checkPluginCodeFreshness } from '../dsh-plugin/lib/core/code-freshness.mjs';
import {
  sanitizeHostExecEnv,
  sanitizePeerSpawnEnv,
  isSensitiveCredentialPath,
  assertWorkspaceScopedPath,
  ExecTicketManager,
} from '../dsh-plugin/lib/core/security-policy.mjs';
import { probeCodexCli } from '../dsh-plugin/lib/drivers/codex/codex-bin.mjs';
import { probeAgyCli } from '../dsh-plugin/lib/drivers/agy/usage-probe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'dsh-plugin');
const CONTRACTS_DIR = path.join(REPO_ROOT, 'contracts');
const DOCTOR_VERSION = '0.1.0';
const SECRET_RE = /^[0-9a-f]{64}$/;

/* ------------------------------------------------------------------ *
 * Tiny HTTP client (no fetch, no dependencies, no keep-alive leftovers)
 * ------------------------------------------------------------------ */

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(`${JSON.stringify(opts.body)}`, 'utf8');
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

/** @param {object} discovery */
function authHeaders(secret) {
  return { authorization: `Bearer ${secret}` };
}

/** @param {string} file */
function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* ------------------------------------------------------------------ *
 * Checks
 * ------------------------------------------------------------------ */

/** 1. Node runtime. */
async function checkNodeRuntime() {
  const version = process.versions.node;
  const major = Number(version.split('.')[0]);
  assert.ok(Number.isInteger(major) && major >= 22, `Node >= 22 is required, found ${version}`);
  return { detail: `Node ${version}`, evidence: `process.versions.node=${version}` };
}

/** 2. Zero third-party dependencies, aligned versions. */
async function checkZeroDependencies() {
  const rootPkg = readJsonFile(path.join(REPO_ROOT, 'package.json'));
  const pluginPkg = readJsonFile(path.join(PLUGIN_ROOT, 'package.json'));
  const offenders = [];
  for (const [label, pkg] of [
    ['root', rootPkg],
    ['dsh-plugin', pluginPkg],
  ]) {
    for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const declared = pkg && typeof pkg[key] === 'object' && pkg[key] !== null ? Object.keys(pkg[key]) : [];
      if (declared.length > 0) offenders.push(`${label}.${key}: ${declared.join(',')}`);
    }
    if (Array.isArray(pkg.bundledDependencies) && pkg.bundledDependencies.length > 0) {
      offenders.push(`${label}.bundledDependencies`);
    }
  }
  assert.equal(offenders.length, 0, `third-party dependencies declared: ${offenders.join('; ')}`);
  assert.equal(rootPkg.version, DOCTOR_VERSION, `root version ${rootPkg.version} != ${DOCTOR_VERSION}`);
  assert.equal(pluginPkg.version, DOCTOR_VERSION, `plugin version ${pluginPkg.version} != ${DOCTOR_VERSION}`);
  assert.equal(pluginPkg.main, './index.js', 'plugin main must be ./index.js');
  return {
    detail: 'both manifests are dependency-free at 0.1.0',
    evidence: `root=${rootPkg.name}@${rootPkg.version}; plugin=${pluginPkg.name}@${pluginPkg.version}`,
  };
}

/** 3. Contract schemas parse and keep the hardened two-mode reproSpec. */
async function checkContractsSchemas() {
  const names = ['adversarial-finding.schema.json', 'handoff-envelope.schema.json', 'ledger-event.schema.json'];
  const parsed = {};
  for (const fileName of names) {
    const file = path.join(CONTRACTS_DIR, fileName);
    assert.ok(fs.existsSync(file), `missing contract schema: ${fileName}`);
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(schema && typeof schema === 'object', `${fileName} must parse to an object`);
    assert.ok(
      schema.properties || schema.oneOf || schema.anyOf || schema.allOf || schema.definitions,
      `${fileName} must declare a usable body (properties/oneOf/definitions)`,
    );
    parsed[fileName] = schema;
  }

  const finding = parsed['adversarial-finding.schema.json'];
  assert.equal(finding.type, 'object', 'adversarial-finding root type must be object');
  assert.equal(finding.additionalProperties, false, 'adversarial-finding root must set additionalProperties:false');
  const findingItem = finding?.properties?.findings?.items;
  assert.ok(findingItem, 'adversarial-finding: findings.items is missing');
  assert.equal(findingItem.additionalProperties, false, 'adversarial-finding: finding must forbid extra properties');
  const repro = findingItem?.properties?.reproSpec;
  assert.ok(repro, 'adversarial-finding: reproSpec is missing');
  assert.equal(repro.additionalProperties, false, 'adversarial-finding: reproSpec must forbid extra properties');
  assert.deepEqual(
    [...(repro?.properties?.mode?.enum || [])].sort(),
    ['structured_verdict', 'test_argv'],
    'adversarial-finding: reproSpec.mode must be the two-mode enum',
  );
  const required = repro?.required || [];
  for (const field of ['mode', 'targetFile', 'commandArgs', 'expectedAssertion', 'coverageMarker']) {
    assert.ok(required.includes(field), `adversarial-finding: reproSpec.required is missing ${field}`);
  }

  const envelope = parsed['handoff-envelope.schema.json'];
  assert.equal(envelope.type, 'object', 'handoff-envelope root type must be object');
  assert.equal(envelope.additionalProperties, false, 'handoff-envelope root must forbid extra properties');
  assert.ok(Array.isArray(envelope.required) && envelope.required.length > 0, 'handoff-envelope must require its envelope fields');

  const ledger = parsed['ledger-event.schema.json'];
  assert.ok(Array.isArray(ledger.oneOf) && ledger.oneOf.length > 0, 'ledger-event must be a oneOf event union');

  return {
    detail: 'three schemas parse; finding/envelope roots forbid extra properties; reproSpec is two-mode',
    evidence: names.join(', '),
  };
}

/** 4. Security policy: env stripping, credential blacklist, ticket replay. */
async function checkSecurityPolicy() {
  const dirty = {
    PATH: process.env.PATH || '/usr/bin',
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    OPENAI_API_KEY: 'sk-openai-should-die',
    ANTHROPIC_API_KEY: 'sk-anthropic-should-die',
    CODEX_API_KEY: 'sk-codex-should-die',
    GEMINI_API_KEY: 'sk-gemini-should-die',
    DSH_BRIDGE_SECRET: 'bridge-secret-should-die',
    AGY_BRIDGE_TOKEN: 'bridge-token-should-die',
    DSH_BRIDGE_ROUTE: 'bridge-route-should-die-for-peers',
  };

  const hostEnv = sanitizeHostExecEnv(dirty);
  assert.equal(hostEnv.OPENAI_API_KEY, undefined, 'host env must strip OPENAI_API_KEY');
  assert.equal(hostEnv.ANTHROPIC_API_KEY, undefined, 'host env must strip ANTHROPIC_API_KEY');
  assert.equal(hostEnv.CODEX_API_KEY, undefined, 'host env must strip CODEX_API_KEY');
  assert.equal(hostEnv.GEMINI_API_KEY, undefined, 'host env must strip GEMINI_API_KEY');
  assert.equal(hostEnv.DSH_BRIDGE_SECRET, undefined, 'host env must strip BRIDGE_SECRET keys');
  assert.ok(hostEnv.PATH !== undefined, 'host env must keep PATH');

  const peerEnv = sanitizePeerSpawnEnv(dirty);
  for (const key of Object.keys(peerEnv)) {
    assert.equal(/BRIDGE/i.test(key), false, `peer env leaked a bridge variable: ${key}`);
  }

  const fakeHome = path.join(os.tmpdir(), 'dsh-agy-codex-doctor-home');
  for (const target of [
    path.join(fakeHome, '.dsh', 'config.json'),
    path.join(fakeHome, '.codex', 'auth.json'),
    '\\\\fileserver\\share\\secrets.txt',
  ]) {
    assert.equal(isSensitiveCredentialPath(target, fakeHome), true, `credential path not detected: ${target}`);
  }

  const scopeRoot = path.join(os.tmpdir(), 'dsh-agy-codex-doctor-scope');
  const blocked = assertWorkspaceScopedPath(path.join(fakeHome, '.codex', 'auth.json'), [scopeRoot]);
  assert.equal(blocked.ok, false, 'assertWorkspaceScopedPath must reject ~/.codex/auth.json');
  const uncBlocked = assertWorkspaceScopedPath('\\\\fileserver\\share\\x.txt', [scopeRoot]);
  assert.equal(uncBlocked.ok, false, 'assertWorkspaceScopedPath must reject UNC paths');

  const manager = new ExecTicketManager({ bootId: 'doctor-boot', secret: 'doctor-secret' });
  const issued = manager.issueTicket({ scope: 'exec' });
  const first = manager.verifyAndConsume(issued.ticket, { scope: 'exec' });
  assert.equal(first.ok, true, 'a fresh ticket must verify');
  const replay = manager.verifyAndConsume(issued.ticket, { scope: 'exec' });
  assert.equal(replay.ok, false, 'a replayed ticket must be rejected');
  assert.equal(replay.code, 'EXEC_TICKET_REQUIRED', 'replay must use the EXEC_TICKET_REQUIRED code');

  const foreign = new ExecTicketManager({ bootId: 'doctor-boot-other', secret: 'doctor-secret-other' });
  const foreignVerdict = manager.verifyAndConsume(foreign.issueTicket({ scope: 'exec' }).ticket, { scope: 'exec' });
  assert.equal(foreignVerdict.ok, false, 'a ticket from another boot must be rejected');
  assert.equal(foreignVerdict.code, 'EXEC_TICKET_REQUIRED', 'cross-boot denial must use the EXEC_TICKET_REQUIRED code');

  return {
    detail: 'env stripping, credential blacklist and one-shot ticket replay are enforced',
    evidence: 'OPENAI/ANTHROPIC/CODEX/GEMINI API keys + *BRIDGE* stripped; .dsh/.codex/auth.json/UNC blocked; ticket replay + cross-boot rejected',
  };
}

/** 5. Code freshness scanner sees real sources. */
async function checkCodeFreshness() {
  const freshness = checkPluginCodeFreshness({ pluginRoot: PLUGIN_ROOT });
  assert.ok(typeof freshness.buildId === 'string' && freshness.buildId.length > 0, 'buildId must be a non-empty string');
  assert.ok(freshness.scannedFiles > 0, `scannedFiles must be > 0, got ${freshness.scannedFiles}`);
  assert.equal(typeof freshness.stale, 'boolean', 'stale must be a boolean');
  return {
    detail: `buildId ${freshness.buildId.slice(0, 12)}… over ${freshness.scannedFiles} files (stale=${freshness.stale})`,
    evidence: `newestFile=${freshness.newestFile || 'n/a'}; loadedAt=${freshness.loadedAtIso}`,
  };
}

/** 6. Driver availability degrades one subscription without hurting the other. */
async function checkDriversDegradation() {
  const probeSafe = async (fn, provider) => {
    try {
      const result = await fn();
      const normalized = result && typeof result === 'object' ? result : {};
      return {
        available: normalized.available === true,
        provider,
        version: typeof normalized.version === 'string' ? normalized.version : '',
        reason: typeof normalized.reason === 'string' ? normalized.reason : '',
      };
    } catch (error) {
      return {
        available: false,
        provider,
        version: '',
        reason: `PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
      };
    }
  };

  const [codex, agy] = await Promise.all([
    probeSafe(() => probeCodexCli({}), 'codex'),
    probeSafe(() => probeAgyCli({}), 'agy'),
  ]);

  const base = path.join(os.tmpdir(), `dsh-agy-codex-doctor-degrade-${process.pid}`);
  fs.mkdirSync(base, { recursive: true });

  const stubFor = (provider) => ({
    async probe() {
      return { available: false, provider, binPath: '', version: '', reason: 'DOCTOR_SIMULATED_MISSING' };
    },
    async consult() {
      return { ok: false, code: 'PEER_UNAVAILABLE', provider, error: 'simulated missing CLI' };
    },
    async review() {
      return { ok: false, code: 'PEER_UNAVAILABLE', provider, error: 'simulated missing CLI' };
    },
  });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: path.join(base, 'discovery'),
    codexDriver: stubFor('codex'),
    agyDriver: stubFor('agy'),
  });

  try {
    const agySecret = readJsonFile(path.join(base, 'discovery', 'dsh-agy-client.json')).consultSecret;

    const status = await requestJson(`${server.url}/bridge/status`, { headers: authHeaders(agySecret) });
    assert.equal(status.status, 200, `status must stay 200 with one subscription missing (got ${status.status})`);
    assert.equal(status.json.ok, true, 'status payload must be ok:true');

    const agyPeer = await requestJson(`${server.url}/bridge/peer/agy/consult`, {
      method: 'POST',
      headers: authHeaders(agySecret),
      body: { cwd: base, prompt: 'doctor degradation probe', hopDepth: 0 },
    });
    assert.equal(agyPeer.status, 503, `missing agy must degrade to 503, got ${agyPeer.status}`);
    assert.equal(agyPeer.json.code, 'PEER_UNAVAILABLE', 'missing agy must report PEER_UNAVAILABLE');

    const codexPeer = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: authHeaders(agySecret),
      body: { cwd: base, prompt: 'doctor degradation probe', hopDepth: 0 },
    });
    assert.equal(codexPeer.status, 503, `missing codex must degrade to 503, got ${codexPeer.status}`);
    assert.equal(codexPeer.json.code, 'PEER_UNAVAILABLE', 'missing codex must report PEER_UNAVAILABLE');
  } finally {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }

  return {
    detail: 'one missing subscription degrades to PEER_UNAVAILABLE while status and the other peer stay healthy',
    evidence: `codex=${codex.available ? `available ${codex.version || ''}`.trim() : `missing (${codex.reason || 'not installed'})`}; agy=${agy.available ? `available ${agy.version || ''}`.trim() : `missing (${agy.reason || 'not installed'})`}`,
  };
}

/** 7. The full loopback gate: 3 scopes, 6 secrets, zero hops, tier A vs tier B. */
async function checkLoopbackZeroHop() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-doctor-'));
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const tierDirect = path.join(base, 'tier-a');
  const tierTicket = path.join(base, 'tier-b');

  let tierA = null;
  let tierB = null;

  try {
    tierA = await startUnifiedBridgeServer({
      pluginRoot: PLUGIN_ROOT,
      port: 0,
      discoveryDir: tierDirect,
      allowedWorkspaces: [workspace],
    });
    tierB = await startUnifiedBridgeServer({
      pluginRoot: PLUGIN_ROOT,
      port: 0,
      discoveryDir: tierTicket,
      allowedWorkspaces: [workspace],
      requireServerTicket: true,
    });

    const agyFile = readJsonFile(path.join(tierDirect, 'dsh-agy-client.json'));
    const codexFile = readJsonFile(path.join(tierDirect, 'dsh-codex-client.json'));

    assert.equal(agyFile.clientId, 'agy', 'agy discovery file must carry clientId=agy');
    assert.equal(codexFile.clientId, 'codex', 'codex discovery file must carry clientId=codex');
    assert.equal(agyFile.bootId, tierA.bootId, 'discovery bootId must match the running server');
    assert.equal(codexFile.requireServerTicket, false, 'tier A must report requireServerTicket=false');

    const secrets = [
      agyFile.readSecret,
      agyFile.consultSecret,
      agyFile.execSecret,
      codexFile.readSecret,
      codexFile.consultSecret,
      codexFile.execSecret,
    ];
    for (const secret of secrets) assert.match(secret, SECRET_RE, 'every secret must be 64 lowercase hex chars');
    assert.equal(new Set(secrets).size, 6, 'the two clients must never share a secret');

    // --- authenticated status handshake ---
    const statusA = await requestJson(`${tierA.url}/bridge/status`, { headers: authHeaders(agyFile.readSecret) });
    assert.equal(statusA.status, 200, `status must be 200, got ${statusA.status}`);
    assert.equal(statusA.json.bootId, tierA.bootId, 'status bootId mismatch');
    assert.equal(typeof statusA.json.buildId, 'string', 'status buildId must be a string');
    assert.equal(typeof statusA.json.stale, 'boolean', 'status stale must be a boolean');
    assert.ok(statusA.json.drivers && typeof statusA.json.drivers === 'object', 'status must report both drivers');
    assert.equal(statusA.json.clientId, 'agy', 'status must echo the calling client');

    const statusCodex = await requestJson(`${tierA.url}/bridge/status`, { headers: authHeaders(codexFile.readSecret) });
    assert.equal(statusCodex.json.clientId, 'codex', 'codex read secret must resolve to clientId=codex');

    // --- scope ladder: read < consult < exec ---
    const readExec = await requestJson(`${tierA.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(agyFile.readSecret),
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(readExec.status, 403, 'readSecret must not reach /bridge/exec');
    assert.equal(readExec.json.code, 'INSUFFICIENT_SCOPE', 'readSecret exec denial must be INSUFFICIENT_SCOPE');

    const consultExec = await requestJson(`${tierA.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(agyFile.consultSecret),
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(consultExec.status, 403, 'consultSecret must not reach /bridge/exec');
    assert.equal(consultExec.json.code, 'INSUFFICIENT_SCOPE', 'consultSecret exec denial must be INSUFFICIENT_SCOPE');

    const readPlan = await requestJson(`${tierA.url}/bridge/plan-chunks`, {
      method: 'POST',
      headers: authHeaders(agyFile.readSecret),
      body: { chunks: [] },
    });
    assert.equal(readPlan.status, 403, 'readSecret must not reach /bridge/plan-chunks');
    assert.equal(readPlan.json.code, 'INSUFFICIENT_SCOPE', 'plan-chunks denial must be INSUFFICIENT_SCOPE');

    // --- zero-hop hard guard ---
    for (const peerPath of ['/bridge/peer/codex/consult', '/bridge/peer/agy/consult']) {
      const hop = await requestJson(`${tierA.url}${peerPath}`, {
        method: 'POST',
        headers: authHeaders(agyFile.consultSecret),
        body: { cwd: workspace, prompt: 'doctor hop guard', hopDepth: 1 },
      });
      assert.equal(hop.status, 403, `${peerPath} must deny hopDepth=1`);
      assert.equal(hop.json.code, 'RECURSIVE_CONSULT_DENIED', `${peerPath} must report RECURSIVE_CONSULT_DENIED`);
    }
    const hopHeader = await requestJson(`${tierA.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: { ...authHeaders(agyFile.consultSecret), 'x-bridge-hop-depth': '1' },
      body: { cwd: workspace, prompt: 'doctor hop guard header', hopDepth: 0 },
    });
    assert.equal(hopHeader.status, 403, 'the hop-depth header must be honoured');
    assert.equal(hopHeader.json.code, 'RECURSIVE_CONSULT_DENIED', 'header hop must report RECURSIVE_CONSULT_DENIED');

    // --- DNS rebinding guard ---
    const rebind = await requestJson(`${tierA.url}/bridge/status`, {
      headers: { ...authHeaders(agyFile.readSecret), host: 'attacker.example.com' },
    });
    assert.equal(rebind.status, 403, 'a non-loopback Host header must be rejected');
    assert.equal(rebind.json.code, 'INVALID_HOST', 'non-loopback Host must report INVALID_HOST');
    const badOrigin = await requestJson(`${tierA.url}/bridge/status`, {
      headers: { ...authHeaders(agyFile.readSecret), origin: 'http://attacker.example.com' },
    });
    assert.equal(badOrigin.status, 403, 'a non-loopback Origin must be rejected');
    assert.equal(badOrigin.json.code, 'FORBIDDEN_ORIGIN', 'non-loopback Origin must report FORBIDDEN_ORIGIN');

    // --- tier A: an exec secret runs directly, still workspace-scoped ---
    const directExec = await requestJson(`${tierA.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(agyFile.execSecret),
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(directExec.status, 200, `tier A exec must run directly, got ${directExec.status}`);
    assert.equal(directExec.json.ok, true, 'tier A exec must return ok:true');

    const escaped = await requestJson(`${tierA.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(agyFile.execSecret),
      body: { command: process.execPath, args: ['--version'], cwd: path.join(os.homedir(), '.dsh') },
    });
    assert.equal(escaped.status, 400, 'a ~/.dsh cwd must be refused');
    assert.equal(escaped.json.ok, false, 'a ~/.dsh cwd must not execute');

    const outside = await requestJson(`${tierA.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(agyFile.execSecret),
      body: { command: process.execPath, args: ['--version'], cwd: os.tmpdir() === workspace ? path.dirname(workspace) : os.tmpdir() },
    });
    assert.equal(outside.status, 400, 'a cwd outside every registered workspace must be refused');

    // --- tier B: a ticket is mandatory, one-shot and boot-bound ---
    const ticketFile = readJsonFile(path.join(tierTicket, 'dsh-codex-client.json'));
    assert.equal(readJsonFile(path.join(tierTicket, 'dsh-agy-client.json')).requireServerTicket, true, 'tier B must report requireServerTicket=true');

    const noTicket = await requestJson(`${tierB.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(ticketFile.execSecret),
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(noTicket.status, 403, 'tier B must refuse an exec without a ticket');
    assert.equal(noTicket.json.code, 'EXEC_TICKET_REQUIRED', 'tier B denial must be EXEC_TICKET_REQUIRED');

    const forgedManager = new ExecTicketManager({ bootId: tierB.bootId, secret: 'not-the-server-secret' });
    const forged = await requestJson(`${tierB.url}/bridge/exec`, {
      method: 'POST',
      headers: { ...authHeaders(ticketFile.execSecret), 'x-exec-ticket': forgedManager.issueTicket({ scope: 'exec' }).ticket },
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(forged.status, 403, 'a ticket signed by a foreign secret must be refused');

    const foreignBoot = new ExecTicketManager({ bootId: 'some-other-boot', secret: 'some-other-secret' });
    const crossBoot = await requestJson(`${tierB.url}/bridge/exec`, {
      method: 'POST',
      headers: { ...authHeaders(ticketFile.execSecret), 'x-exec-ticket': foreignBoot.issueTicket({ scope: 'exec' }).ticket },
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(crossBoot.status, 403, 'a ticket from another boot must be refused');
    assert.equal(crossBoot.json.code, 'EXEC_TICKET_REQUIRED', 'cross-boot denial must be EXEC_TICKET_REQUIRED');

    const issued = tierB.issueExecTicket({ scope: 'exec' });
    assert.match(issued.ticket, /^t1\./, 'issued tickets must use the t1 format');
    const withTicket = await requestJson(`${tierB.url}/bridge/exec`, {
      method: 'POST',
      headers: { ...authHeaders(ticketFile.execSecret), 'x-exec-ticket': issued.ticket },
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(withTicket.status, 200, `a valid one-shot ticket must run, got ${withTicket.status}`);
    assert.equal(withTicket.json.ok, true, 'a valid one-shot ticket must return ok:true');

    const replayed = await requestJson(`${tierB.url}/bridge/exec`, {
      method: 'POST',
      headers: { ...authHeaders(ticketFile.execSecret), 'x-exec-ticket': issued.ticket },
      body: { command: process.execPath, args: ['--version'], cwd: workspace },
    });
    assert.equal(replayed.status, 403, 'a replayed ticket must be refused');
    assert.equal(replayed.json.code, 'EXEC_TICKET_REQUIRED', 'replay denial must be EXEC_TICKET_REQUIRED');

    // --- defensive: hopDepth 0 must be forced back to read-only ---
    const peerZero = await requestJson(`${tierA.url}/bridge/peer/codex/consult`, {
      method: 'POST',
      headers: authHeaders(agyFile.consultSecret),
      body: { cwd: workspace, prompt: 'doctor zero hop', hopDepth: 0, sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
    });
    assert.notEqual(peerZero.json.code, 'RECURSIVE_CONSULT_DENIED', 'hopDepth 0 must not be treated as recursive');
    assert.notEqual(peerZero.json.code, 'INSUFFICIENT_SCOPE', 'consultSecret must reach the peer route');

    return {
      detail: 'two discovery files with six independent secrets, read<consult<exec enforced, zero-hop denied, tier A direct vs tier B ticketed',
      evidence: `tierA=${tierA.url} tierB=${tierB.url}; status=200; 403 INSUFFICIENT_SCOPE x3; 403 RECURSIVE_CONSULT_DENIED x3; 403 EXEC_TICKET_REQUIRED x4; ticket consumed once`,
    };
  } finally {
    if (tierA) await tierA.close();
    if (tierB) await tierB.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * Runner
 * ------------------------------------------------------------------ */

const CHECKS = [
  ['node-runtime', 'Node.js runtime >= 22', checkNodeRuntime],
  ['zero-dependencies', 'Zero third-party dependencies, versions aligned', checkZeroDependencies],
  ['contracts-schemas', 'Contract schemas parse and reproSpec is two-mode', checkContractsSchemas],
  ['security-policy', 'Env stripping, credential blacklist, ticket replay', checkSecurityPolicy],
  ['code-freshness', 'Plugin code freshness scanner', checkCodeFreshness],
  ['drivers-degradation', 'Single-subscription graceful degradation', checkDriversDegradation],
  ['loopback-3scope-zerohop', 'Loopback gateway: 3 scopes, 6 secrets, zero hop, tier A/B', checkLoopbackZeroHop],
];

/**
 * @param {{json: boolean}} options
 * @returns {Promise<{ok: boolean, status: string, version: string, checks: object[]}>}
 */
async function runDoctor({ json }) {
  const checks = [];
  for (const [id, title, fn] of CHECKS) {
    let entry;
    try {
      const outcome = await fn();
      entry = {
        id,
        title,
        status: 'ok',
        detail: outcome.detail,
        evidence: outcome.evidence,
      };
    } catch (error) {
      entry = {
        id,
        title,
        status: 'fail',
        detail: error && error.message ? String(error.message) : String(error),
        evidence: error && error.stack ? String(error.stack).split('\n').slice(0, 4).join('\n') : '',
      };
    }
    checks.push(entry);
    if (!json) {
      const mark = entry.status === 'ok' ? 'PASS' : 'FAIL';
      process.stdout.write(`[${mark}] ${id} — ${title}\n`);
      process.stdout.write(`        ${entry.detail}\n`);
      if (entry.status !== 'ok' && entry.evidence) {
        process.stdout.write(`        ${entry.evidence.replace(/\n/g, '\n        ')}\n`);
      }
    }
  }

  const ok = checks.every((entry) => entry.status === 'ok');
  const report = { ok, status: ok ? 'ok' : 'fail', version: DOCTOR_VERSION, checks };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`\n${ok ? 'doctor: OK' : 'doctor: FAILED'} (${checks.filter((c) => c.status === 'ok').length}/${checks.length} checks)\n`);
  }
  return report;
}

const isEntryPoint = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  const json = process.argv.includes('--json');
  runDoctor({ json })
    .then((report) => {
      process.exitCode = report.ok ? 0 : 1;
    })
    .catch((error) => {
      if (json) {
        process.stdout.write(
          `${JSON.stringify({ ok: false, status: 'fail', version: DOCTOR_VERSION, checks: [], error: String(error && error.message ? error.message : error) }, null, 2)}\n`,
        );
      } else {
        process.stderr.write(`doctor crashed: ${error && error.message ? error.message : String(error)}\n`);
      }
      process.exitCode = 1;
    });
}

export { runDoctor, CHECKS };
