#!/usr/bin/env node
/**
 * Unified bridge doctor.
 *
 * Runs every gate that can be verified without a human, using throwaway temp
 * directories and `port: 0` for isolation tests. Read-only production checks
 * inspect the real user roots when present:
 *   - live production bridge: when `~/.dsh/dsh-agy-client.json` or
 *     `~/.dsh/dsh-codex-client.json` exists and its port answers, probe
 *     `/bridge/status` (buildId/stale) and `/bridge/readonly/read-batch`;
 *     offline or isolated-env runs skip cleanly rather than fail the gate;
 *   - Codex hooks mount: verify `~/.codex/hooks.json` carries the managed
 *     PreToolUse entry that points at `<dshHome>/hooks/codex-pre-tool-guard.mjs`.
 * The installed-client drift gate hashes the thin clients the user actually
 * installed (when they exist) and only fails on real content drift, never on
 * absence.
 *
 * Usage:
 *   node scripts/doctor.mjs            # human summary
 *   node scripts/doctor.mjs --json     # machine-readable JSON only
 *
 * Zero external dependencies; Node >= 22.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { checkPluginCodeFreshness, computePluginBuildId } from '../dsh-plugin/lib/core/code-freshness.mjs';
import {
  sanitizeHostExecEnv,
  sanitizePeerSpawnEnv,
  isSensitiveCredentialPath,
  assertWorkspaceScopedPath,
  ExecTicketManager,
} from '../dsh-plugin/lib/core/security-policy.mjs';
import { probeCodexCli } from '../dsh-plugin/lib/drivers/codex/codex-bin.mjs';
import { probeAgyCli } from '../dsh-plugin/lib/drivers/agy/usage-probe.mjs';
import {
  BRIDGE_VERSION,
  CODEX_PRE_TOOL_MATCHER,
  CODEX_USER_HOOKS_MANAGED_ID,
  agyClientDir,
  checkInstalledClientDrift as compareInstalledClientDrift,
  codexClientCacheDir,
  codexUserHooksPath,
  dshHome,
  managedPreToolGuardCommand,
  managedPreToolGuardPath,
  toPosix,
} from './lib/tri-install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'dsh-plugin');
const CONTRACTS_DIR = path.join(REPO_ROOT, 'contracts');
const CLIENTS_DIR = path.join(REPO_ROOT, 'clients');
const AGY_CLIENT_DIR = path.join(CLIENTS_DIR, 'agy-plugin');
const CODEX_CLIENT_DIR = path.join(CLIENTS_DIR, 'codex-plugin');
const CODEX_ECONOMY_CLIENT_DIR = path.join(CLIENTS_DIR, 'codex-economy-plugin');
const BUILTIN_FAST_VENDOR_REL = 'clients/agy-plugin/bin/vendor/agy-fast';
const BUILTIN_FAST_REQUIRED_FILES = Object.freeze([
  'clients/agy-plugin/bin/fast-mcp-entry.mjs',
  'clients/agy-plugin/bin/fast-session-start.mjs',
  'clients/agy-plugin/bin/lib/external-agy-fast.mjs',
  'clients/agy-plugin/bin/vendor/agy-fast/LICENSE',
  'clients/agy-plugin/bin/vendor/agy-fast/mcp-server.mjs',
  'clients/agy-plugin/bin/vendor/agy-fast/session-start.mjs',
]);
const DOCTOR_VERSION = BRIDGE_VERSION;
const SECRET_RE = /^[0-9a-f]{64}$/;
const BRIDGE_DISCOVERY_FILES = Object.freeze(['dsh-agy-client.json', 'dsh-codex-client.json']);
const ISOLATED_ENV_KEYS = Object.freeze([
  'DSH_BRIDGE_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'CODEX_HOME',
]);

/** Name of the first environment variable that marks an isolated test/sandbox root. */
function isolationEnvKey() {
  for (const key of ISOLATED_ENV_KEYS) {
    if (String(process.env[key] || '').trim() !== '') return key;
  }
  return '';
}

/** @param {string} hostname */
function isLoopbackHostname(hostname) {
  return /^(?:localhost|\[?::1\]?|127(?:\.\d{1,3}){3})$/i.test(String(hostname || '').trim());
}

/* ------------------------------------------------------------------ *
 * Tiny HTTP client (no fetch, no dependencies, no keep-alive leftovers)
 * ------------------------------------------------------------------ */

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown, timeoutMs?: number}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const timeoutMs = Number(opts.timeoutMs);
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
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
    req.setTimeout(effectiveTimeout, () => req.destroy(new Error('request timed out')));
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
    detail: `both manifests are dependency-free at ${rootPkg.version}`,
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

/**
 * 5b. Live production bridge probe (eliminates the offline-only false green).
 *
 * Reads the user discovery files (`<dshHome>/dsh-agy-client.json` and
 * `dsh-codex-client.json`). When a discovery file's loopback port answers, the
 * running bridge is checked for the current source buildId, `stale !== true`,
 * and a live `/bridge/readonly/read-batch` route. Missing discovery files or a
 * dead port (offline machine) and isolated test envs skip cleanly so the
 * offline gate stays green; a reachable but stale/old bridge is a hard failure.
 */
async function checkProductionBridgeLive(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const isolatedBy = isolationEnvKey();
  const discoveryDir =
    typeof opts.discoveryDir === 'string' && opts.discoveryDir.trim() !== ''
      ? path.resolve(opts.discoveryDir.trim())
      : dshHome();
  const sourceBuildId =
    typeof opts.sourceBuildId === 'string' && opts.sourceBuildId.trim() !== ''
      ? opts.sourceBuildId.trim()
      : computePluginBuildId(PLUGIN_ROOT);
  const allowIsolated = opts.allowIsolated === true;
  if (isolatedBy !== '' && !allowIsolated) {
    return {
      detail: `skipped: isolated environment (${isolatedBy} set); live production bridge probe not applicable`,
      evidence: `discoveryDir=${toPosix(discoveryDir)}; sourceBuildId=${sourceBuildId.slice(0, 12)}…`,
    };
  }

  const present = [];
  for (const name of BRIDGE_DISCOVERY_FILES) {
    const file = path.join(discoveryDir, name);
    if (!fs.existsSync(file)) continue;
    let record;
    try {
      record = readJsonFile(file);
    } catch (error) {
      throw new Error(`production bridge discovery file is not valid JSON: ${toPosix(file)} (${error.message})`);
    }
    assert.ok(
      record && typeof record === 'object' && !Array.isArray(record),
      `production bridge discovery file must be a JSON object: ${toPosix(file)}`,
    );
    present.push({ file, name, record });
  }
  if (present.length === 0) {
    return {
      detail: `skipped: no production bridge discovery files under ${toPosix(discoveryDir)}; offline or bridge not running`,
      evidence: `looked for ${BRIDGE_DISCOVERY_FILES.join(', ')}; sourceBuildId=${sourceBuildId.slice(0, 12)}…`,
    };
  }

  const verified = [];
  const unreachable = [];
  for (const { file, name, record } of present) {
    const host = typeof record.host === 'string' ? record.host.trim() : '';
    const port = Number(record.port);
    let baseUrl = typeof record.url === 'string' ? record.url.trim() : '';
    if (baseUrl === '') {
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`production bridge discovery file has no valid port: ${toPosix(file)}`);
      }
      baseUrl = `http://${host || '127.0.0.1'}:${port}`;
    }
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error(`production bridge discovery file has an invalid url: ${toPosix(file)}`);
    }
    if (parsed.protocol !== 'http:' || !isLoopbackHostname(parsed.hostname)) {
      throw new Error(`production bridge discovery file must point at a loopback http endpoint: ${toPosix(file)}`);
    }
    const secret = typeof record.readSecret === 'string' ? record.readSecret.trim() : '';
    assert.match(secret, SECRET_RE, `production bridge discovery file ${name} must carry a 64-hex readSecret`);

    let statusResponse;
    try {
      statusResponse = await requestJson(`${parsed.origin}/bridge/status`, {
        headers: authHeaders(secret),
        timeoutMs: 4000,
      });
    } catch (error) {
      // Nobody is listening on the advertised loopback port: the discovery
      // file is stale, so offline runs stay green instead of false-failing.
      unreachable.push(`${name} (${error && error.code ? error.code : 'unreachable'})`);
      continue;
    }

    assert.equal(
      statusResponse.status,
      200,
      `live production bridge /bridge/status must be 200, got ${statusResponse.status}: ${statusResponse.text.slice(0, 160)}`,
    );
    const status = statusResponse.json;
    assert.ok(status && typeof status === 'object', 'live production bridge /bridge/status must return a JSON object');
    assert.equal(status.ok, true, 'live production bridge /bridge/status must report ok:true');
    assert.equal(
      status.buildId,
      sourceBuildId,
      `live production bridge buildId ${status.buildId} != current source buildId ${sourceBuildId}; restart DSH to load the current plugin code`,
    );
    assert.notEqual(
      status.stale,
      true,
      `live production bridge reports stale=true (code loaded before ${sourceBuildId}); restart DSH to load the current plugin code`,
    );
    const recordBuildId = typeof record.buildId === 'string' ? record.buildId : '';
    if (recordBuildId !== '' && status.buildId !== recordBuildId) {
      throw new Error(
        `live production bridge buildId ${status.buildId} != discovery startup buildId ${recordBuildId}; restart DSH to load the current plugin code`,
      );
    }
    if (record.clientId) {
      assert.equal(
        status.clientId,
        record.clientId,
        `live production bridge authenticated as clientId=${status.clientId}, expected ${record.clientId}`,
      );
    }
    if (record.bootId) {
      assert.equal(status.bootId, record.bootId, 'live production bridge bootId differs from the discovery file (stale discovery?)');
    }

    const readonly = await requestJson(`${parsed.origin}/bridge/readonly/read-batch`, {
      method: 'POST',
      headers: authHeaders(secret),
      body: {},
      timeoutMs: 5000,
    });
    assert.notEqual(
      readonly.status,
      404,
      'live production bridge /bridge/readonly/read-batch returned 404 (old bridge without readonly routes); restart/upgrade the running bridge',
    );
    assert.ok(
      readonly.status === 200 || readonly.status === 400 || readonly.status === 403,
      `live production bridge /bridge/readonly/read-batch must answer 200/400/403, got ${readonly.status}`,
    );
    verified.push(`${name}: ${status.clientId || record.clientId || '?'}@${parsed.host} readonly=${readonly.status}`);
  }

  if (verified.length === 0) {
    return {
      detail: `skipped: discovery file(s) present but no running production bridge answered (${unreachable.join('; ')})`,
      evidence: `discoveryDir=${toPosix(discoveryDir)}; sourceBuildId=${sourceBuildId.slice(0, 12)}…; ${unreachable.join('; ')}`,
    };
  }
  return {
    detail: `live production bridge verified: buildId=${sourceBuildId.slice(0, 12)}…, stale=false, /bridge/readonly/read-batch reachable`,
    evidence: `${verified.join('; ')}${unreachable.length ? `; ignored unreachable: ${unreachable.join('; ')}` : ''}`,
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
    allowedWorkspaces: [base],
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
 * Phase 2 checks: client manifests, lifecycle contract, stdio end-to-end
 * ------------------------------------------------------------------ */

/** 8. The AGY thin client ships a complete, parseable manifest set at the root package version. */
async function checkAgyClientManifest() {
  const pluginFile = path.join(AGY_CLIENT_DIR, 'plugin.json');
  const plugin = readJsonFile(pluginFile);
  assert.equal(plugin.name, 'dsh-bridge', 'AGY plugin.json name must be dsh-bridge');
  assert.equal(plugin.version, BRIDGE_VERSION, `AGY plugin.json version must be ${BRIDGE_VERSION}`);

  const mcpFile = path.join(AGY_CLIENT_DIR, 'mcp_config.json');
  const mcp = readJsonFile(mcpFile);
  const server = mcp && mcp.mcpServers ? mcp.mcpServers.dsh : null;
  assert.ok(server, 'mcp_config.json must declare mcpServers.dsh');
  assert.equal(server.command, 'node', 'the dsh MCP server must run on node');
  assert.ok(
    Array.isArray(server.args) && server.args.some((arg) => typeof arg === 'string' && arg.endsWith('tri-agy-mcp.mjs')),
    'mcp_config.json must invoke bin/tri-agy-mcp.mjs',
  );

  const hooksFile = path.join(AGY_CLIENT_DIR, 'hooks.json');
  const hooks = readJsonFile(hooksFile);
  const groups = Object.values(hooks || {}).filter((group) => group && typeof group === 'object');
  assert.ok(
    groups.some((group) => Array.isArray(group.PreToolUse) && group.PreToolUse.length > 0),
    'hooks.json must register PreToolUse',
  );
  assert.ok(
    groups.some((group) => Array.isArray(group.PreInvocation) && group.PreInvocation.length > 0),
    'hooks.json must register PreInvocation',
  );

  const htmlFile = path.join(AGY_CLIENT_DIR, 'ui', 'cli-sessions.html');
  const html = fs.readFileSync(htmlFile, 'utf8');
  assert.ok(html.length > 1000, 'ui/cli-sessions.html must not be a stub');
  assert.match(html, /<html/i, 'ui/cli-sessions.html must be an HTML document');

  const binFile = path.join(AGY_CLIENT_DIR, 'bin', 'tri-agy-mcp.mjs');
  assert.equal(fs.statSync(binFile).isFile(), true, 'bin/tri-agy-mcp.mjs must exist');

  return {
    detail: `plugin.json (dsh-bridge ${BRIDGE_VERSION}), mcp_config, hooks (PreToolUse + PreInvocation) and the CLI sessions UI all validate`,
    evidence: `${path.join(AGY_CLIENT_DIR, 'plugin.json')}; ${path.join(AGY_CLIENT_DIR, 'hooks.json')}; ${path.join(AGY_CLIENT_DIR, 'ui', 'cli-sessions.html')}`,
  };
}

/**
 * 8b. Built-in agy-fast thin-shell health probe.
 *
 * Verifies the bundled vendor directory, the MCP / SessionStart thin entries,
 * the external agy-fast probe module, relative imports, entry exports and
 * `node --check` syntax health. It is a pure read-only probe.
 *
 * @param {{repoRoot?: string}} [options]
 */
export function checkBuiltinFastProbe(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const repoRoot =
    typeof opts.repoRoot === 'string' && opts.repoRoot.trim() !== ''
      ? path.resolve(opts.repoRoot.trim())
      : REPO_ROOT;
  const missing = [];
  const sizes = {};
  for (const rel of BUILTIN_FAST_REQUIRED_FILES) {
    const abs = path.join(repoRoot, rel);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) {
      missing.push(rel);
      continue;
    }
    assert.ok(!st.isSymbolicLink(), `builtin fast file must not be a symlink: ${rel}`);
    assert.ok(st.isFile(), `builtin fast path must be a regular file: ${rel}`);
    sizes[rel] = st.size;
  }
  assert.equal(missing.length, 0, `builtin fast files missing: ${missing.join(', ')}`);
  assert.ok(
    sizes[`clients/agy-plugin/bin/vendor/agy-fast/mcp-server.mjs`] > 1024,
    'vendor/agy-fast/mcp-server.mjs must not be a stub',
  );
  assert.ok(
    sizes[`clients/agy-plugin/bin/vendor/agy-fast/session-start.mjs`] > 1024,
    'vendor/agy-fast/session-start.mjs must not be a stub',
  );

  const tryNodeSyntax = (abs) => {
    try {
      const res = spawnSync(process.execPath, ['--check', abs], {
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
      });
      if (res.error) return { checked: false, reason: res.error.code || res.error.message || String(res.error) };
      if (res.status !== 0) {
        return {
          checked: true,
          ok: false,
          detail: String(res.stderr || res.stdout || '').trim().split('\n').slice(0, 3).join(' | '),
        };
      }
      return { checked: true, ok: true };
    } catch (error) {
      return { checked: false, reason: error && error.code ? error.code : String(error) };
    }
  };

  const staticEsmSyntaxCheck = (source) => {
    let body = source.replace(/^#![^\n]*\n/, '');
    body = body.replace(/^import\s+[\s\S]*?from\s*['"][^'"]+['"]\s*;?/gm, '');
    body = body.replace(/^import\s*['"][^'"]+['"]\s*;?/gm, '');
    body = body.replace(/^\s*export\s+(?=(?:default|async|function|class|const|let|var)\b)/gm, '');
    body = body.replace(/^\s*export\s*\{[^}]*\}\s*(?:from\s*['"][^'"]+['"])?\s*;?/gm, '');
    body = body.replace(/^\s*export\s*\*\s*from\s*['"][^'"]+['"]\s*;?/gm, '');
    body = body.replace(/\bimport\.meta\.url\b/g, "'file:///dsh-fast-probe.mjs'");
    try {
      // Parse as an async function body so top-level await is accepted too.
      new Function(`return (async () => {\n${body}\n});`);
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error && error.message ? error.message : String(error) };
    }
  };

  const syntaxEvidence = [];
  const verifySyntax = (rel) => {
    const abs = path.join(repoRoot, rel);
    const nodeCheck = tryNodeSyntax(abs);
    if (nodeCheck.checked) {
      assert.equal(nodeCheck.ok, true, `node --check failed for ${rel}: ${nodeCheck.detail}`);
      syntaxEvidence.push(`${rel.split('/').pop()}:node-check`);
      return;
    }
    const source = fs.readFileSync(abs, 'utf8');
    const fallback = staticEsmSyntaxCheck(source);
    assert.equal(fallback.ok, true, `static syntax check failed for ${rel}: ${fallback.detail}`);
    syntaxEvidence.push(`${rel.split('/').pop()}:static(${nodeCheck.reason})`);
  };

  const entryFiles = [
    'clients/agy-plugin/bin/lib/external-agy-fast.mjs',
    'clients/agy-plugin/bin/fast-mcp-entry.mjs',
    'clients/agy-plugin/bin/fast-session-start.mjs',
  ];
  const importSpecifiers = [];
  for (const rel of entryFiles) {
    const abs = path.join(repoRoot, rel);
    const source = fs.readFileSync(abs, 'utf8');
    const specifiers = [];
    const importRe = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]/g;
    for (const match of source.matchAll(importRe)) {
      const specifier = match[1] || match[2] || match[3] || '';
      if (specifier) specifiers.push(specifier);
    }
    for (const specifier of specifiers) {
      assert.ok(
        specifier.startsWith('node:') || specifier.startsWith('.'),
        `${rel} must only import node: built-ins or local files, got ${specifier}`,
      );
      if (specifier.startsWith('.')) {
        const resolved = path.resolve(path.dirname(abs), specifier);
        const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
        assert.ok(st && st.isFile(), `${rel} imports missing local file: ${specifier}`);
        importSpecifiers.push(`${rel} -> ${specifier}`);
      }
    }
    verifySyntax(rel);
  }

  const externalFast = fs.readFileSync(path.join(repoRoot, entryFiles[0]), 'utf8');
  const versionMatch = externalFast.match(/export\s+const\s+BUILTIN_AGY_FAST_VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert.ok(versionMatch, 'external-agy-fast.mjs must export BUILTIN_AGY_FAST_VERSION');
  assert.match(versionMatch[1], /^\d+\.\d+\.\d+/, 'BUILTIN_AGY_FAST_VERSION must be semver');
  assert.match(externalFast, /export\s+async\s+function\s+probeExternalAgyFast\s*\(/, 'external-agy-fast.mjs must export probeExternalAgyFast');

  const mcpEntry = fs.readFileSync(path.join(repoRoot, entryFiles[1]), 'utf8');
  assert.match(mcpEntry, /export\s+function\s+minimalMcpReply\s*\(/, 'fast-mcp-entry.mjs must export minimalMcpReply');
  assert.match(mcpEntry, /export\s+async\s+function\s+runMinimalMcpStdio\s*\(/, 'fast-mcp-entry.mjs must export runMinimalMcpStdio');
  assert.ok(
    mcpEntry.includes('./lib/external-agy-fast.mjs') && mcpEntry.includes('./vendor/agy-fast/mcp-server.mjs'),
    'fast-mcp-entry.mjs must wire external-agy-fast.mjs and vendor/agy-fast/mcp-server.mjs',
  );

  const sessionEntry = fs.readFileSync(path.join(repoRoot, entryFiles[2]), 'utf8');
  assert.match(sessionEntry, /export\s+async\s+function\s+runFastSessionStart\s*\(/, 'fast-session-start.mjs must export runFastSessionStart');
  assert.match(sessionEntry, /export\s+function\s+sessionStartOutputForState\s*\(/, 'fast-session-start.mjs must export sessionStartOutputForState');
  assert.ok(
    sessionEntry.includes('./lib/external-agy-fast.mjs') && sessionEntry.includes('./vendor/agy-fast/session-start.mjs'),
    'fast-session-start.mjs must wire external-agy-fast.mjs and vendor/agy-fast/session-start.mjs',
  );

  for (const vendorRel of [
    'clients/agy-plugin/bin/vendor/agy-fast/mcp-server.mjs',
    'clients/agy-plugin/bin/vendor/agy-fast/session-start.mjs',
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, vendorRel), 'utf8');
    assert.match(source, /agy-fast (?:MCP Stdio Server|SessionStart Hook)/, `${vendorRel} must be the bundled agy-fast vendor build`);
    verifySyntax(vendorRel);
  }

  const mcpConfigFile = path.join(repoRoot, 'clients/agy-plugin/mcp_config.json');
  const mcpConfig = readJsonFile(mcpConfigFile);
  const fastServer = mcpConfig && mcpConfig.mcpServers ? mcpConfig.mcpServers.fast : null;
  assert.ok(fastServer, 'mcp_config.json must declare mcpServers.fast');
  assert.ok(
    Array.isArray(fastServer.args) &&
      fastServer.args.some((arg) => typeof arg === 'string' && arg.endsWith('bin/fast-mcp-entry.mjs')),
    'mcp_config.fast must launch bin/fast-mcp-entry.mjs',
  );

  return {
    detail: `builtin agy-fast v${versionMatch[1]} shell healthy: vendor + MCP/SessionStart entries syntax-valid, imports resolved, mcp_config wired`,
    evidence: `${BUILTIN_FAST_VENDOR_REL}; ${BUILTIN_FAST_REQUIRED_FILES.length} files; ${importSpecifiers.length} local imports resolved; syntax=${syntaxEvidence.join(', ')}; ${mcpConfigFile}`,
  };
}

/** 9. The Codex client manifest, marketplace entry and exec approval prompts. */
async function checkCodexClientManifest() {
  const marketplaceFile = path.join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json');
  const marketplace = readJsonFile(marketplaceFile);
  const entries = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
  const entry = entries.find((item) => item && item.name === 'dsh-agy-codex');
  assert.ok(entry, 'marketplace.json must list dsh-agy-codex');
  const sourcePath = entry.source && typeof entry.source.path === 'string' ? entry.source.path.replace(/\\/g, '/') : '';
  assert.equal(sourcePath, './clients/codex-plugin', 'marketplace source.path must be ./clients/codex-plugin');

  const pluginFile = path.join(CODEX_CLIENT_DIR, '.codex-plugin', 'plugin.json');
  const plugin = readJsonFile(pluginFile);
  assert.equal(plugin.version, BRIDGE_VERSION, `Codex plugin.json version must be ${BRIDGE_VERSION}`);

  const mcpFile = path.join(CODEX_CLIENT_DIR, '.mcp.json');
  const mcp = readJsonFile(mcpFile);
  const server = mcp && mcp.mcpServers ? mcp.mcpServers.tri_bridge : null;
  assert.ok(server, '.mcp.json must declare mcpServers.tri_bridge');
  assert.equal(server.default_tools_approval_mode, 'approve', 'default_tools_approval_mode must be approve');

  const execTools = [
    'dsh_exec',
    'dsh_create_session',
    'dsh_send_message',
    'dsh_cancel_turn',
    'dsh_dialogue_sync',
    'dsh_dispatch_chunks',
  ];
  const tools = server.tools && typeof server.tools === 'object' ? server.tools : {};
  for (const name of execTools) {
    assert.ok(tools[name], `.mcp.json must declare ${name}`);
    assert.equal(tools[name].approval_mode, 'prompt', `${name} must keep approval_mode=prompt`);
  }

  const economyEntry = entries.find((item) => item && item.name === 'dsh-economy');
  assert.ok(economyEntry, 'marketplace.json must list dsh-economy');
  const economySourcePath =
    economyEntry.source && typeof economyEntry.source.path === 'string'
      ? economyEntry.source.path.replace(/\\/g, '/')
      : '';
  assert.equal(
    economySourcePath,
    './clients/codex-economy-plugin',
    'marketplace dsh-economy source.path must be ./clients/codex-economy-plugin',
  );

  const economyPluginFile = path.join(CODEX_ECONOMY_CLIENT_DIR, '.codex-plugin', 'plugin.json');
  const economyPlugin = readJsonFile(economyPluginFile);
  assert.equal(
    economyPlugin.version,
    BRIDGE_VERSION,
    `dsh-economy plugin.json version must be ${BRIDGE_VERSION}`,
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(economyPlugin, 'mcpServers'),
    false,
    'dsh-economy plugin.json must not declare mcpServers',
  );

  const economyMcpFile = path.join(CODEX_ECONOMY_CLIENT_DIR, '.mcp.json');
  assert.equal(fs.existsSync(economyMcpFile), false, 'dsh-economy must not ship .mcp.json');

  const economySkillFile = path.join(
    CODEX_ECONOMY_CLIENT_DIR,
    'skills',
    'dsh-economy',
    'SKILL.md',
  );
  const economyAuditFile = path.join(CODEX_ECONOMY_CLIENT_DIR, 'bin', 'audit-rollout.mjs');
  assert.equal(
    fs.statSync(economySkillFile).isFile(),
    true,
    'dsh-economy skills/dsh-economy/SKILL.md must exist',
  );
  assert.equal(
    fs.statSync(economyAuditFile).isFile(),
    true,
    'dsh-economy bin/audit-rollout.mjs must exist',
  );

  return {
    detail: `marketplace → ./clients/codex-plugin + ./clients/codex-economy-plugin; both ${BRIDGE_VERSION}; 6 exec prompts intact; dsh-economy zero-MCP`,
    evidence: `${marketplaceFile}; ${mcpFile}; ${economyPluginFile}`,
  };
}

/**
 * 9c. dsh-economy PreToolUse guard: guard source + package anti-double-mount +
 * the single user-level `~/.codex/hooks.json` managed entry.
 */
async function checkCodexEconomyPreToolGuard() {
  const guardFile = path.join(CODEX_ECONOMY_CLIENT_DIR, 'bin', 'pre-tool-guard.mjs');
  const hooksFile = path.join(CODEX_ECONOMY_CLIENT_DIR, 'hooks.json');
  const pluginFile = path.join(CODEX_ECONOMY_CLIENT_DIR, '.codex-plugin', 'plugin.json');
  const trustHint =
    'if ~/.codex/hooks.json was just modified, confirm Trust (确认信任) in Codex /hooks';

  assert.equal(fs.statSync(guardFile).isFile(), true, 'dsh-economy bin/pre-tool-guard.mjs must exist');

  const syntax = spawnSync(process.execPath, ['--check', guardFile], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(
    syntax.status,
    0,
    `dsh-economy pre-tool-guard.mjs must pass node --check: ${String(syntax.stderr || syntax.error || '').trim()}`,
  );

  // W1-B: the package must not mount its own PreToolUse hook (that would run
  // the guard twice together with the user-level ~/.codex/hooks.json entry).
  const plugin = readJsonFile(pluginFile);
  assert.equal(
    Object.prototype.hasOwnProperty.call(plugin, 'hooks'),
    false,
    'dsh-economy plugin.json must not declare package-level hooks (the user-level ~/.codex/hooks.json is the single mount)',
  );
  if (fs.existsSync(hooksFile)) {
    const packageHooks = readJsonFile(hooksFile);
    const packagePreTool = packageHooks && packageHooks.hooks && Array.isArray(packageHooks.hooks.PreToolUse)
      ? packageHooks.hooks.PreToolUse
      : [];
    assert.equal(
      packagePreTool.length,
      0,
      'dsh-economy package hooks.json must not register duplicate PreToolUse entries',
    );
    assert.equal(
      JSON.stringify(packageHooks).includes('pre-tool-guard.mjs'),
      false,
      'dsh-economy package hooks.json must not reference pre-tool-guard.mjs (anti double-count)',
    );
  }

  const userHooksFile = codexUserHooksPath();
  const managedGuardFile = managedPreToolGuardPath();
  const isolatedBy = isolationEnvKey();

  if (!fs.existsSync(userHooksFile)) {
    if (isolatedBy !== '') {
      return {
        detail: `skipped user-level hooks check: isolated environment (${isolatedBy} set) and ${toPosix(userHooksFile)} not installed; package anti-double-mount verified; ${trustHint}`,
        evidence: `${guardFile}; ${pluginFile}; managedGuard=${toPosix(managedGuardFile)}; isolatedBy=${isolatedBy}`,
      };
    }
    throw new Error(
      `user-level Codex hooks file missing: ${toPosix(userHooksFile)} — run "node scripts/upgrade.mjs" (or reinstall) to mount the managed PreToolUse guard; ${trustHint}`,
    );
  }

  assert.equal(
    fs.existsSync(managedGuardFile) && fs.statSync(managedGuardFile).isFile(),
    true,
    `managed PreToolUse guard script missing: ${toPosix(managedGuardFile)} — re-sync with "node scripts/upgrade.mjs"`,
  );

  const userHooks = readJsonFile(userHooksFile);
  const preToolUse =
    userHooks && userHooks.hooks && Array.isArray(userHooks.hooks.PreToolUse) ? userHooks.hooks.PreToolUse : null;
  assert.ok(Array.isArray(preToolUse), 'user-level ~/.codex/hooks.json must declare hooks.PreToolUse');

  const expectedCommand = managedPreToolGuardCommand();
  const managedEntries = preToolUse.filter(
    (entry) =>
      entry &&
      (entry.id === CODEX_USER_HOOKS_MANAGED_ID ||
        JSON.stringify(entry).includes('codex-pre-tool-guard.mjs')),
  );
  assert.equal(
    managedEntries.length,
    1,
    `user-level ~/.codex/hooks.json must contain exactly one managed PreToolUse entry (id=${CODEX_USER_HOOKS_MANAGED_ID}), found ${managedEntries.length}`,
  );
  const managed = managedEntries[0];
  assert.equal(
    managed.id,
    CODEX_USER_HOOKS_MANAGED_ID,
    `managed PreToolUse entry must keep id=${CODEX_USER_HOOKS_MANAGED_ID}`,
  );
  assert.equal(
    managed.matcher,
    CODEX_PRE_TOOL_MATCHER,
    `managed PreToolUse entry must keep matcher=${CODEX_PRE_TOOL_MATCHER}`,
  );
  const guardHooks = Array.isArray(managed.hooks) ? managed.hooks : [];
  const commandHook = guardHooks.find(
    (entry) =>
      entry &&
      entry.type === 'command' &&
      typeof entry.command === 'string' &&
      entry.command.replace(/\\/g, '/') === expectedCommand,
  );
  assert.ok(
    commandHook,
    `managed PreToolUse entry must run the existing guard script via ${expectedCommand}`,
  );

  return {
    detail: `pre-tool-guard.mjs passes node --check; package hooks are not double-mounted; user-level ${toPosix(userHooksFile)} carries the managed PreToolUse entry → ${toPosix(managedGuardFile)}; ${trustHint}`,
    evidence: `${guardFile}; ${pluginFile}; ${toPosix(userHooksFile)}; ${toPosix(managedGuardFile)}`,
  };
}

/**
 * 9b. Installed thin clients must match this repo (P0-2 drift gate).
 *
 * An uninstalled side is skipped, so CI and temporary machines stay green.
 * A side that exists but whose key files changed or vanished is real drift:
 * the installed client would keep talking an old contract, so name every
 * drifted file and the exact command that re-syncs it.
 */
async function checkInstalledClientDrift() {
  const report = compareInstalledClientDrift({
    repoRoot: REPO_ROOT,
    agyTargetDir: agyClientDir(),
    codexTargetDir: codexClientCacheDir(),
  });

  const shortSha = (value) => (typeof value === 'string' && value.length > 0 ? `${value.slice(0, 12)}…` : '<missing>');

  if (report.ok) {
    if (report.checkedCount === 0) {
      return {
        detail: 'no installed thin client on this machine; drift check skipped (nothing to compare)',
        evidence: `checked 0 files; skipped ${report.skipped.map((entry) => `${entry.side} (${entry.reason})`).join(', ')}`,
      };
    }
    return {
      detail: `installed thin clients match the repo sources (${report.checkedCount} key files)`,
      evidence: `${report.targets.agy}; ${report.targets.codex}`,
    };
  }

  const lines = report.drifted.map(
    (entry) =>
      `${entry.side}:${entry.relPath} repo ${shortSha(entry.repoSha)} ≠ installed ${shortSha(entry.installedSha)} (${entry.reason})`,
  );
  throw new Error(
    `installed thin client drift (${report.drifted.length}/${report.checkedCount} key files): ${lines.join('; ')} — ` +
      're-sync with "node scripts/upgrade.mjs" (or reinstall the AGY / Codex plugin) so the installed copies match this repo',
  );
}

/** 10. Cordis lifecycle: double-arrow static shape plus a live apply/dispose cycle. */
async function checkCordisLifecycleContract() {
  const indexFile = path.join(PLUGIN_ROOT, 'index.js');
  const rawSource = fs.readFileSync(indexFile, 'utf8');
  const source = rawSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.equal(
    source.includes('ctx.effect(() => () =>'),
    true,
    'index.js must register the lifecycle with the double-arrow ctx.effect(() => () => teardown())',
  );
  assert.equal(
    /ctx\.effect\(\s*(?:async\s*)?\(\s*\)\s*=>\s*teardown\s*\(/.test(source),
    false,
    'ctx.effect(() => teardown()) would run teardown as soon as boot resolves',
  );
  assert.equal(/ctx\.effect\(\s*teardown\b/.test(source), false, 'ctx.effect(teardown) would dispose immediately');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-doctor-lifecycle-'));
  const workspace = path.join(base, 'workspace');
  const discovery = path.join(base, 'discovery');
  fs.mkdirSync(workspace, { recursive: true });

  const effectState = { label: '', returned: null, disposer: null };
  const mockCtx = {
    cwd: workspace,
    tools: { register() {} },
    on() {
      return () => {};
    },
    provide() {},
    effect(setup, label) {
      effectState.label = typeof label === 'string' ? label : '';
      const returned = setup();
      effectState.returned = returned;
      effectState.disposer = typeof returned === 'function' ? returned : null;
      return returned;
    },
  };

  const mod = await import(pathToFileURL(indexFile).href);
  let service = null;
  try {
    service = await mod.apply(mockCtx, {
      port: 0,
      discoveryDir: discovery,
      allowedWorkspaces: [workspace],
      peerTools: false,
      injectPromptContext: false,
    });
    assert.equal(effectState.label, 'dsh-agy-codex:lifecycle', 'the lifecycle effect must keep its label');
    assert.equal(typeof effectState.returned, 'function', 'the effect setup must return a disposer function');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(service.disposed, false, 'the bridge must stay alive after apply resolves');
    assert.equal(fs.existsSync(path.join(discovery, 'dsh-agy-client.json')), true, 'discovery file must exist while alive');
    await effectState.disposer();
    const deadline = Date.now() + 5000;
    while (service.disposed !== true && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(service.disposed, true, 'the disposer must tear the bridge down exactly on host shutdown');
  } finally {
    if (service && !service.disposed) {
      try {
        await service.dispose();
      } catch {
        /* already gone */
      }
    }
    fs.rmSync(base, { recursive: true, force: true });
  }

  return {
    detail: 'static double-arrow shape + live apply keeps the bridge alive and the disposer closes it',
    evidence: 'ctx.effect(() => () => teardown()) at dsh-plugin/index.js; port 0; tmp discovery',
  };
}

/** Minimal NDJSON JSON-RPC client used to exercise a thin client over stdio. */
function startMcpChild({ binPath, env }) {
  const child = spawn(process.execPath, [binPath], {
    cwd: REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const raw = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!raw) continue;
      let message = null;
      try {
        message = JSON.parse(raw);
      } catch {
        continue;
      }
      if (message && Object.prototype.hasOwnProperty.call(message, 'id') && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out; stderr=${stderr.slice(-400)}`));
      }, 30000);
      timer.unref?.();
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        resolve();
      }, 3000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { request, notify, close, stderr: () => stderr };
}

/** Pull the `clientId` payload out of either thin client's tri_status result. */
function extractStatusPayload(result) {
  if (result && result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = Array.isArray(result && result.content)
    ? result.content.map((entry) => (entry && typeof entry.text === 'string' ? entry.text : '')).join('\n')
    : '';
  const body = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : text;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** 11. Both thin clients complete initialize + tri_status over real stdio. */
async function checkStdioE2EHandshake() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-doctor-stdio-'));
  const workspace = path.join(base, 'workspace');
  const discovery = path.join(base, 'discovery');
  fs.mkdirSync(workspace, { recursive: true });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir: discovery,
    allowedWorkspaces: [workspace],
  });

  const evidence = [];
  try {
    const clients = [
      {
        id: 'agy',
        bin: path.join(AGY_CLIENT_DIR, 'bin', 'tri-agy-mcp.mjs'),
        envKey: 'DSH_AGY_CLIENT_FILE',
        discoveryFile: path.join(discovery, 'dsh-agy-client.json'),
      },
      {
        id: 'codex',
        bin: path.join(CODEX_CLIENT_DIR, 'bin', 'tri-codex-mcp.mjs'),
        envKey: 'DSH_CODEX_CLIENT_FILE',
        discoveryFile: path.join(discovery, 'dsh-codex-client.json'),
      },
    ];

    for (const client of clients) {
      const child = startMcpChild({
        binPath: client.bin,
        env: { ...process.env, DSH_BRIDGE_DSH_HOME: base, [client.envKey]: client.discoveryFile },
      });
      try {
        const init = await child.request('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: `doctor-${client.id}`, version: BRIDGE_VERSION },
        });
        assert.ok(init.result, `${client.id} initialize must return a result: ${JSON.stringify(init).slice(0, 400)}`);
        assert.ok(
          init.result.serverInfo && typeof init.result.serverInfo.name === 'string',
          `${client.id} initialize must identify its server`,
        );
        child.notify('notifications/initialized');
        const status = await child.request('tools/call', { name: 'tri_status', arguments: {} });
        assert.ok(status.result, `${client.id} tri_status must return a result: ${JSON.stringify(status).slice(0, 400)}`);
        const payload = extractStatusPayload(status.result);
        assert.ok(payload && typeof payload === 'object', `${client.id} tri_status must return JSON`);
        assert.equal(payload.clientId, client.id, `${client.id} tri_status must authenticate as clientId=${client.id}`);
        assert.equal(typeof payload.bootId, 'string', `${client.id} tri_status must echo the server bootId`);
        evidence.push(`${client.id}=clientId ok (boot ${String(payload.bootId).slice(0, 8)}…)`);
      } finally {
        await child.close();
      }
    }
  } finally {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }

  return {
    detail: 'both thin clients initialize and authenticate tri_status end-to-end over stdio',
    evidence: evidence.join('; '),
  };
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
  ['production-bridge-live', 'Running production bridge is live, current and readonly-capable', checkProductionBridgeLive],
  ['drivers-degradation', 'Single-subscription graceful degradation', checkDriversDegradation],
  ['loopback-3scope-zerohop', 'Loopback gateway: 3 scopes, 6 secrets, zero hop, tier A/B', checkLoopbackZeroHop],
  ['agy-client-manifest', `AGY thin client manifest (${BRIDGE_VERSION}, MCP config, hooks, UI)`, checkAgyClientManifest],
  ['builtin-agy-fast', 'Built-in agy-fast thin shell (vendor, entries, syntax, mcp_config)', checkBuiltinFastProbe],
  ['codex-client-manifest', `Codex thin client manifest (marketplace, ${BRIDGE_VERSION}, exec prompts)`, checkCodexClientManifest],
  ['codex-pre-tool-guard', 'dsh-economy PreToolUse guard + user-level Codex hooks mount', checkCodexEconomyPreToolGuard],
  ['installed-client-drift', 'Installed thin clients match the repo sources (drift check)', checkInstalledClientDrift],
  ['cordis-lifecycle-contract', 'Cordis ctx.effect double-arrow lifecycle contract', checkCordisLifecycleContract],
  ['stdio-e2e-handshake', 'stdio end-to-end handshake for both thin clients', checkStdioE2EHandshake],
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
export { checkProductionBridgeLive, checkCodexEconomyPreToolGuard, checkInstalledClientDrift };
