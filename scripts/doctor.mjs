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
import {
  TOOL_CATALOG,
  listAgyAutoAllowTools,
  listCodexAutoAllowTools,
} from '../dsh-plugin/lib/core/tool-catalog.mjs';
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
  inspectCodexPermissions,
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

/** @param {string} secret @param {string} [callerSessionId] */
function authHeaders(secret, callerSessionId = 'doctor-self-check') {
  return {
    authorization: `Bearer ${secret}`,
    'x-bridge-caller-session': callerSessionId,
  };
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
    assert.equal(escaped.status, 403, 'a ~/.dsh cwd must be refused');
    assert.equal(escaped.json.ok, false, 'a ~/.dsh cwd must not execute');
    assert.equal(escaped.json.code, 'CREDENTIAL_PATH_DENIED', 'a ~/.dsh cwd must report CREDENTIAL_PATH_DENIED');

    const outside = await requestJson(`${tierA.url}/bridge/exec`, {
      method: 'POST',
      headers: authHeaders(agyFile.execSecret),
      body: { command: process.execPath, args: ['--version'], cwd: os.tmpdir() === workspace ? path.dirname(workspace) : os.tmpdir() },
    });
    assert.equal(outside.status, 403, 'a cwd outside every registered workspace must be refused');
    assert.equal(outside.json.ok, false, 'a cwd outside every registered workspace must not execute');
    assert.equal(outside.json.code, 'WORKSPACE_NOT_ALLOWED', 'an outside cwd must report WORKSPACE_NOT_ALLOWED');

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

  const uiDir = path.join(AGY_CLIENT_DIR, 'ui');
  const htmlFile = path.join(uiDir, 'cli-sessions.html');
  const html = fs.readFileSync(htmlFile, 'utf8');
  assert.ok(html.length > 1000, 'ui/cli-sessions.html must not be a stub');
  assert.match(html, /<html/i, 'ui/cli-sessions.html must be an HTML document');

  const settingsFile = path.join(uiDir, 'settings.html');
  const settingsHtml = fs.readFileSync(settingsFile, 'utf8');
  assert.ok(settingsHtml.length > 1000, 'ui/settings.html must not be a stub');
  assert.match(settingsHtml, /<html/i, 'ui/settings.html must be an HTML document');
  assert.match(
    settingsHtml,
    /<div id="settings-app"><\/div>/,
    'ui/settings.html must expose the settings-app mount point',
  );
  assert.match(
    settingsHtml,
    /<meta name="dsh-app" content="settings"/,
    'ui/settings.html must declare the settings app',
  );
  assert.doesNotMatch(
    settingsHtml,
    /data-manager-action|data-attention-session|data-dispatch-history|data-handoff-action/,
    'ui/settings.html must not carry session-view code',
  );

  const binFile = path.join(AGY_CLIENT_DIR, 'bin', 'tri-agy-mcp.mjs');
  assert.equal(fs.statSync(binFile).isFile(), true, 'bin/tri-agy-mcp.mjs must exist');

  return {
    detail: `plugin.json (dsh-bridge ${BRIDGE_VERSION}), mcp_config, hooks (PreToolUse + PreInvocation) and both UI artifacts (cli-sessions + settings) validate`,
    evidence: `${path.join(AGY_CLIENT_DIR, 'plugin.json')}; ${path.join(AGY_CLIENT_DIR, 'hooks.json')}; ${path.join(AGY_CLIENT_DIR, 'ui', 'cli-sessions.html')}; ${path.join(AGY_CLIENT_DIR, 'ui', 'settings.html')}`,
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
  assert.equal(server.default_tools_approval_mode, 'prompt', 'default_tools_approval_mode must be prompt (exact allow list)');

  const execTools = [
    'dsh_exec',
    'dsh_create_session',
    'dsh_send_message',
    'dsh_cancel_turn',
    'dsh_dialogue_sync',
    'dsh_dispatch_chunks',
  ];
  const tools = server.tools && typeof server.tools === 'object' ? server.tools : {};
  const autoAllow = new Set(listCodexAutoAllowTools());
  for (const spec of TOOL_CATALOG) {
    assert.ok(tools[spec.name], `.mcp.json must declare ${spec.name}`);
    assert.equal(
      tools[spec.name].approval_mode,
      autoAllow.has(spec.name) ? 'approve' : 'prompt',
      `${spec.name} must follow the exact catalog allow list`,
    );
  }
  assert.equal(tools.dsh_exec_status.approval_mode, 'approve', 'dsh_exec_status must be auto-approved');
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
    detail: `marketplace → ./clients/codex-plugin + ./clients/codex-economy-plugin; both ${BRIDGE_VERSION}; exact approval list (${autoAllow.size} approve / ${TOOL_CATALOG.length - autoAllow.size} prompt); dsh-economy zero-MCP`,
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
 * Wave P2-C: permission-conflict one-click diagnosis + health matrix
 * ------------------------------------------------------------------ */

const AGY_PERMISSION_FIX_COMMAND = 'node scripts/apply-global-permissions.mjs --acknowledge';
const CODEX_PERMISSION_FIX_COMMAND = 'node scripts/upgrade.mjs';
const AGY_BROAD_ALLOW_RULES = Object.freeze([
  'command(*)',
  'read_file(*)',
  'read_url(*)',
  'mcp(*)',
]);
const CAPABILITY_MATRIX_TIERS = Object.freeze({
  L0: Object.freeze(['Transport', 'Auth', 'WorkspacePolicy', 'Health']),
  L1: Object.freeze(['ReadonlyIO', 'Session', 'Exec', 'Drivers']),
  L2: Object.freeze(['Dialogue', 'SQLite', 'Zstd', 'Ledger', 'UI']),
});
const CAPABILITY_NAME_ALIASES = Object.freeze({
  Dialogue: Object.freeze(['Dialogue', 'DialogueLibrary']),
  UI: Object.freeze(['UI', 'ProgressUI']),
});
const CAPABILITY_STATUS_RANK = Object.freeze({ ok: 1, degraded: 2, unknown: 3, offline: 4, stale: 5 });
const HEALTH_FILE_ENV_NAME = 'DSH_BRIDGE_HEALTH_FILE';

function doctorText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function doctorResolveHomeRoots(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const explicitHome = [
    opts.homeDir,
    env.DSH_BRIDGE_HOME,
    env.HOME,
    env.USERPROFILE,
  ].map(doctorText).find(Boolean) || '';
  const homeDir = explicitHome ? path.resolve(explicitHome) : os.homedir();
  const explicitAgy = doctorText(opts.agyHome);
  const envAgy = doctorText(env.DSH_BRIDGE_AGY_HOME);
  const agyHome = explicitAgy
    ? path.resolve(explicitAgy)
    : envAgy
      ? path.resolve(envAgy)
      : path.join(homeDir, '.gemini');
  return { homeDir, agyHome, env };
}

function doctorReadJsonObject(file) {
  if (!fs.existsSync(file)) return { exists: false, ok: true, value: null, error: '' };
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { exists: true, ok: false, value: null, error: '顶层 JSON 必须是对象' };
    }
    return { exists: true, ok: true, value, error: '' };
  } catch (error) {
    return {
      exists: true,
      ok: false,
      value: null,
      error: error && error.message ? String(error.message) : String(error),
    };
  }
}

function doctorExtractAgyAllowRules(data, targetKey) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { rules: null, shapeError: '顶层必须是 JSON 对象' };
  }
  let allow;
  let scopeLabel;
  if (targetKey === 'desktop') {
    const userSettings = data.userSettings;
    if (userSettings !== undefined && (!userSettings || typeof userSettings !== 'object' || Array.isArray(userSettings))) {
      return { rules: null, shapeError: 'userSettings 必须是对象' };
    }
    const grants = userSettings ? userSettings.globalPermissionGrants : undefined;
    if (grants !== undefined && (!grants || typeof grants !== 'object' || Array.isArray(grants))) {
      return { rules: null, shapeError: 'userSettings.globalPermissionGrants 必须是对象' };
    }
    allow = grants ? grants.allow : undefined;
    scopeLabel = 'userSettings.globalPermissionGrants.allow';
  } else {
    const permissions = data.permissions;
    if (permissions !== undefined && (!permissions || typeof permissions !== 'object' || Array.isArray(permissions))) {
      return { rules: null, shapeError: 'permissions 必须是对象' };
    }
    allow = permissions ? permissions.allow : undefined;
    scopeLabel = 'permissions.allow';
  }
  if (allow === undefined) return { rules: [], shapeError: '' };
  if (!Array.isArray(allow) || allow.some((rule) => typeof rule !== 'string')) {
    return { rules: null, shapeError: `${scopeLabel} 必须是字符串数组` };
  }
  return { rules: allow, shapeError: '' };
}

function isBroadAgyAllowRule(rule) {
  const text = String(rule ?? '').trim();
  if (AGY_BROAD_ALLOW_RULES.includes(text)) return true;
  return /^mcp\([^()]+\/\*\)$/.test(text);
}

function isDshExecAllowRule(rule) {
  const text = String(rule ?? '').trim();
  if (text === 'mcp(dsh_exec)') return true;
  return /^mcp\([^()]+\/dsh_exec\)$/.test(text);
}

function inspectAgyPermissionFile(target, expectedTools) {
  const conflicts = [];
  const read = doctorReadJsonObject(target.file);
  const summary = {
    key: target.key,
    file: target.file,
    exists: read.exists,
    ok: true,
    allowCount: 0,
    rules: [],
  };
  if (!read.exists) return { file: summary, conflicts };
  if (!read.ok) {
    conflicts.push({
      code: 'INVALID_CONFIG_JSON',
      severity: 'high',
      file: target.file,
      target: target.key,
      source: 'agy',
      detail: `AGY ${target.label} 不是合法 JSON 对象：${read.error}`,
      fixHint: `修复 ${target.file} 为合法 JSON 后执行 ${AGY_PERMISSION_FIX_COMMAND}`,
    });
    summary.ok = false;
    return { file: summary, conflicts };
  }
  const extracted = doctorExtractAgyAllowRules(read.value, target.key);
  if (extracted.shapeError) {
    conflicts.push({
      code: 'INVALID_CONFIG_SHAPE',
      severity: 'high',
      file: target.file,
      target: target.key,
      source: 'agy',
      detail: `AGY ${target.label} 结构异常：${extracted.shapeError}`,
      fixHint: `修正 ${target.file} 结构后执行 ${AGY_PERMISSION_FIX_COMMAND}`,
    });
    summary.ok = false;
    return { file: summary, conflicts };
  }
  const rules = extracted.rules;
  summary.allowCount = rules.length;
  summary.rules = rules.slice();
  const exactTools = new Set();
  for (const rawRule of rules) {
    const rule = String(rawRule).trim();
    if (isBroadAgyAllowRule(rule)) {
      conflicts.push({
        code: 'WIDE_ALLOW_RULE',
        severity: 'high',
        file: target.file,
        target: target.key,
        source: 'agy',
        rule,
        detail: `AGY ${target.label} 含遗留宽泛规则「${rule}」，会绕过精确免审白名单并掩盖缺失规则`,
        fixHint: `执行 ${AGY_PERMISSION_FIX_COMMAND} 自动移除宽泛规则并补齐精确规则`,
      });
    }
    if (isDshExecAllowRule(rule)) {
      conflicts.push({
        code: 'DSH_EXEC_AUTO_ALLOW',
        severity: 'critical',
        file: target.file,
        target: target.key,
        source: 'agy',
        rule,
        tool: 'dsh_exec',
        detail: `AGY ${target.label} 将高危 dsh_exec 加入自动放行（${rule}），任意命令不再弹窗确认`,
        fixHint: `立即执行 ${AGY_PERMISSION_FIX_COMMAND} 移除 dsh_exec 自动放行（仅保留 dsh_exec_status 等只读工具）`,
      });
    }
    const match = /^mcp\([^()]+\/([A-Za-z0-9_]+)\)$/.exec(rule);
    if (match) exactTools.add(match[1]);
  }
  for (const tool of expectedTools) {
    if (exactTools.has(tool)) continue;
    conflicts.push({
      code: 'MISSING_EXACT_AUTO_ALLOW',
      severity: 'medium',
      file: target.file,
      target: target.key,
      source: 'agy',
      tool,
      detail: `AGY ${target.label} 缺少精确免审规则 mcp(<server>/${tool})，调用该安全工具会重复弹窗`,
      fixHint: `执行 ${AGY_PERMISSION_FIX_COMMAND} 幂等补齐全部精确免审规则（含 ${tool}）`,
    });
  }
  summary.ok = conflicts.length === 0;
  return { file: summary, conflicts };
}

/**
 * Diagnose AGY (Desktop config.json + CLI settings.json) and Codex
 * (config.toml + plugin .mcp.json + D3) permission conflicts in one pass.
 * Read-only: never writes, creates directories, or touches the real home when
 * an isolated root is supplied.
 *
 * @param {object} [options] explicit agyHome/codexHome/homeDir/env/importCodexTrusted
 */
export function inspectPermissionConflicts(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const roots = doctorResolveHomeRoots(opts);
  const expectedTools = listAgyAutoAllowTools();
  const targets = [
    { key: 'desktop', label: 'Desktop config.json', file: path.join(roots.agyHome, 'config', 'config.json') },
    { key: 'cli', label: 'CLI settings.json', file: path.join(roots.agyHome, 'antigravity-cli', 'settings.json') },
  ];
  const conflicts = [];
  const files = [];
  for (const target of targets) {
    const inspected = inspectAgyPermissionFile(target, expectedTools);
    files.push(inspected.file);
    conflicts.push(...inspected.conflicts);
  }
  const agyConflictCount = conflicts.length;

  let codexInfo = null;
  const codexConflicts = [];
  try {
    const codexOptions = { ...opts, env: roots.env };
    if (opts.codexHome !== undefined) codexOptions.codexHome = opts.codexHome;
    if (opts.homeDir !== undefined) codexOptions.homeDir = opts.homeDir;
    const inspected = inspectCodexPermissions(codexOptions);
    const normalized = (Array.isArray(inspected.conflicts) ? inspected.conflicts : []).map((entry) => {
      const tool = typeof entry.tool === 'string' ? entry.tool : '';
      let severity = 'high';
      if (
        (entry.code === 'UNSAFE_TOOL_AUTO_APPROVED' && tool === 'dsh_exec') ||
        entry.code === 'TRANSPORTLESS_MCP_SERVER_TABLE' ||
        entry.code === 'MALFORMED_MCP_SERVER_TRANSPORT'
      ) {
        severity = 'critical';
      } else if (
        entry.code === 'UNSAFE_TOOL_AUTO_APPROVED' ||
        entry.code === 'UNKNOWN_TOOL_AUTO_APPROVED' ||
        entry.code === 'COMPLEX_TOML_SYNTAX'
      ) {
        severity = 'high';
      }
      return {
        code: entry.code || 'CODEX_PERMISSION_CONFLICT',
        severity,
        file: entry.path || '',
        target: entry.target || '',
        source: 'codex',
        ...(tool ? { tool } : {}),
        detail: entry.message || `Codex 权限冲突：${entry.code || 'unknown'}`,
        fixHint: entry.fix
          ? `${entry.fix}；或执行 ${CODEX_PERMISSION_FIX_COMMAND} 自动收敛`
          : `执行 ${CODEX_PERMISSION_FIX_COMMAND} 收敛 Codex 精确审批配置`,
      };
    });
    codexConflicts.push(...normalized);
    if (inspected.ok === false) {
      const errorDetail = inspected.error || `Codex 权限检查失败：${inspected.code || 'CODEX_PERMISSION_INSPECT_FAILED'}`;
      codexConflicts.push({
        code: inspected.code || 'CODEX_PERMISSION_INSPECT_FAILED',
        severity: 'critical',
        file:
          inspected.paths && (inspected.paths.configToml || inspected.paths.configTomlPath)
            ? inspected.paths.configToml || inspected.paths.configTomlPath
            : '',
        target: 'configToml',
        source: 'codex',
        detail: errorDetail,
        fixHint: `修复配置文件语法后执行 ${CODEX_PERMISSION_FIX_COMMAND}`,
      });
    }
    codexInfo = {
      ok: inspected.ok !== false && codexConflicts.length === 0,
      server: inspected.server || '',
      roots: inspected.roots || {},
      paths: inspected.paths || {},
      autoAllowTools: Array.isArray(inspected.autoAllowTools) ? inspected.autoAllowTools : [],
      promptTools: Array.isArray(inspected.promptTools) ? inspected.promptTools : [],
      conflicts: codexConflicts.slice(),
      importCodexTrusted: inspected.importCodexTrusted || inspected.d3 || null,
      d3: inspected.d3 || inspected.importCodexTrusted || null,
      targets: inspected.targets || {},
      fixCommand: CODEX_PERMISSION_FIX_COMMAND,
      error: inspected.error || '',
    };
  } catch (error) {
    const detail = `Codex 权限检查失败：${error && error.message ? error.message : String(error)}`;
    codexConflicts.push({
      code: 'CODEX_PERMISSION_INSPECT_FAILED',
      severity: 'high',
      file: '',
      target: '',
      source: 'codex',
      detail,
      fixHint: `执行 ${CODEX_PERMISSION_FIX_COMMAND} 重新同步 Codex 权限配置`,
    });
    codexInfo = {
      ok: false,
      conflicts: codexConflicts,
      error: detail,
      fixCommand: CODEX_PERMISSION_FIX_COMMAND,
      importCodexTrusted: null,
      d3: null,
    };
  }
  conflicts.push(...codexConflicts);
  const codexConflictCount = codexConflicts.length;
  const summary = { critical: 0, high: 0, medium: 0, low: 0, total: conflicts.length };
  for (const conflict of conflicts) {
    if (summary[conflict.severity] !== undefined) summary[conflict.severity] += 1;
  }
  const fixCommands = [];
  if (agyConflictCount > 0) fixCommands.push(AGY_PERMISSION_FIX_COMMAND);
  if (codexConflictCount > 0) fixCommands.push(CODEX_PERMISSION_FIX_COMMAND);
  return {
    ok: conflicts.length === 0,
    agyHome: roots.agyHome,
    homeDir: roots.homeDir,
    expectedTools,
    files,
    conflicts,
    summary,
    agyConflictCount,
    codexConflictCount,
    fixCommand: agyConflictCount > 0
      ? AGY_PERMISSION_FIX_COMMAND
      : codexConflictCount > 0
        ? CODEX_PERMISSION_FIX_COMMAND
        : '',
    fixCommands,
    codex: codexInfo,
    importCodexTrusted: codexInfo ? codexInfo.importCodexTrusted : null,
  };
}

function doctorResolveHealthFile(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.healthFile === false) return '';
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const explicit = doctorText(opts.healthFile);
  if (explicit) return path.resolve(explicit);
  const fromEnv = doctorText(env[HEALTH_FILE_ENV_NAME]);
  if (fromEnv) return path.resolve(fromEnv);
  const explicitDsh = doctorText(opts.dshHome) || doctorText(env.DSH_BRIDGE_DSH_HOME);
  if (explicitDsh) return path.join(path.resolve(explicitDsh), 'bridge-health.json');
  const homeRoots = doctorResolveHomeRoots(opts);
  return path.join(homeRoots.homeDir, '.dsh', 'bridge-health.json');
}

function doctorCollectHealthCapabilities(capabilities) {
  const map = new Map();
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return map;
  const add = (key, value) => {
    if (typeof key !== 'string' || key.trim() === '') return;
    const normalized = key.trim().toLowerCase();
    if (map.has(normalized)) return;
    if (typeof value === 'string') {
      map.set(normalized, { status: value, raw: {} });
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      map.set(normalized, {
        status: typeof value.status === 'string' ? value.status : '',
        raw: value,
      });
    }
  };
  for (const [key, value] of Object.entries(capabilities)) {
    if (/^L[012]$/i.test(key)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [name, entry] of Object.entries(value)) add(name, entry);
      }
      continue;
    }
    add(key, value);
  }
  return map;
}

function doctorMapSnapshotStatus(rawStatus) {
  const text = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (['ready', 'ok', 'up', 'healthy', 'online'].includes(text)) return 'ok';
  if (['degraded', 'warn', 'warning', 'partial', 'circuit_open', 'circuit-open', 'half_open'].includes(text)) {
    return 'degraded';
  }
  if (['unavailable', 'offline', 'down', 'error', 'failed'].includes(text)) return 'offline';
  if (text === 'stale') return 'stale';
  return 'unknown';
}

function doctorAggregateHealthStatus(statuses) {
  let result = 'ok';
  let best = 0;
  for (const status of statuses) {
    const rank = CAPABILITY_STATUS_RANK[status] || 0;
    if (rank > best) {
      best = rank;
      result = status;
    }
  }
  return result;
}

/**
 * Build the L0/L1/L2 capability health matrix from bridge-health.json.
 * Never throws on missing/corrupt/expired snapshots; returns a deterministic
 * offline/unknown/stale matrix with recoverable reasons instead.
 *
 * @param {object} [options] healthFile/now/env/dshHome/healthFile:false
 */
export function buildCapabilityHealthMatrix(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const file = doctorResolveHealthFile(opts);
  let overallStatus = 'offline';
  let overallReason = '';
  let fixHint = '';
  let exists = false;
  let valid = false;
  let fresh = false;
  let expiresAt = 0;
  let reachable = null;
  let snapshot = null;
  /** @type {Record<string, object>} */
  const entries = {};

  if (file === '') {
    overallStatus = 'unknown';
    overallReason = 'bridge-health.json 路径被禁用，无法读取健康快照';
    fixHint = `移除 healthFile:false 或设置 ${HEALTH_FILE_ENV_NAME} 指向有效快照`;
  } else {
    exists = fs.existsSync(file);
    if (!exists) {
      overallStatus = 'offline';
      overallReason = `未找到 bridge-health.json（${file}），桥接服务可能未启动或尚未写入健康快照`;
      fixHint = `启动 DSH / 桥接服务以生成 ${file}，或设置 ${HEALTH_FILE_ENV_NAME} 指向有效快照`;
    } else {
      const read = doctorReadJsonObject(file);
      valid = read.ok;
      if (!valid) {
        overallStatus = 'unknown';
        overallReason = `bridge-health.json 损坏，无法解析（${read.error}）：${file}`;
        fixHint = `等待桥接服务刷新快照；必要时删除损坏文件后重启 DSH（${file}）`;
      } else {
        snapshot = read.value;
        reachable = snapshot.reachable === true;
        const rawExpires = Number(snapshot.expiresAt);
        if (Number.isFinite(rawExpires) && rawExpires > 0) {
          expiresAt = rawExpires;
        } else {
          try {
            expiresAt = fs.statSync(file).mtimeMs + (Number(opts.defaultTtlMs) > 0 ? Number(opts.defaultTtlMs) : 45_000);
          } catch {
            expiresAt = now + 45_000;
          }
        }
        const explicitlyStale = snapshot.stale === true || snapshot.fresh === false;
        if (explicitlyStale || now > expiresAt) {
          overallStatus = 'stale';
          const iso = expiresAt > 0 ? new Date(expiresAt).toISOString() : '未知';
          overallReason = `bridge-health.json 已过期（expiresAt=${iso}，当前=${new Date(now).toISOString()}），快照不再可信`;
          fixHint = '重启 DSH 或等待桥接服务刷新 bridge-health.json（确认刷新定时器运行）';
        } else {
          fresh = true;
          const capabilityMap = doctorCollectHealthCapabilities(
            snapshot.capabilities && typeof snapshot.capabilities === 'object'
              ? snapshot.capabilities
              : snapshot.health && snapshot.health.capabilities,
          );
          for (const [tier, names] of Object.entries(CAPABILITY_MATRIX_TIERS)) {
            for (const name of names) {
              const aliases = CAPABILITY_NAME_ALIASES[name] || [name];
              let found = null;
              for (const alias of aliases) {
                const hit = capabilityMap.get(alias.toLowerCase());
                if (hit) {
                  found = hit;
                  break;
                }
              }
              if (!found) {
                entries[name] = {
                  name,
                  tier,
                  status: reachable === false ? 'offline' : 'unknown',
                  recoverable: true,
                  snapshotStatus: '',
                  reason: `健康快照未报告 ${tier}.${name} 能力`,
                  fixHint: `重启桥接服务以重新汇总 ${name} 能力，并检查 ${file}`,
                };
                continue;
              }
              const mapped = doctorMapSnapshotStatus(found.status);
              if (mapped === 'ok') {
                entries[name] = {
                  name,
                  tier,
                  status: 'ok',
                  recoverable: false,
                  snapshotStatus: found.status,
                  reason: '',
                  fixHint: '',
                };
                continue;
              }
              const failureCount = Number(found.raw && found.raw.consecutiveFailures) || 0;
              const lastError = doctorText(found.raw && found.raw.lastError);
              const circuitOpenUntil = Number(found.raw && found.raw.circuitOpenUntil) || 0;
              let reason;
              if (lastError) reason = lastError;
              else if (mapped === 'degraded') reason = `能力状态 ${found.status || 'degraded'}（连续失败 ${failureCount} 次）`;
              else if (mapped === 'offline') reason = `能力不可用 ${found.status || 'unavailable'}（连续失败 ${failureCount} 次）`;
              else reason = `能力状态未知（原始状态 ${found.status || 'missing'}）`;
              if (circuitOpenUntil > now) reason += `；熔断至 ${new Date(circuitOpenUntil).toISOString()}`;
              entries[name] = {
                name,
                tier,
                status: mapped,
                recoverable: true,
                snapshotStatus: found.status,
                consecutiveFailures: failureCount,
                ...(circuitOpenUntil > 0 ? { circuitOpenUntil } : {}),
                reason,
                fixHint: mapped === 'offline'
                  ? `恢复 ${tier}.${name} 依赖后重启/重载桥接服务`
                  : mapped === 'degraded'
                    ? `重试 ${tier}.${name} 或重启桥接服务以重置降级/熔断`
                    : `检查桥接健康快照中 ${tier}.${name} 的上报`,
              };
            }
          }
          const nonOk = Object.values(entries).filter((entry) => entry.status !== 'ok');
          if (nonOk.length > 0) {
            overallStatus = doctorAggregateHealthStatus(nonOk.map((entry) => entry.status));
            overallReason = `能力未全部就绪：${nonOk
              .slice(0, 3)
              .map((entry) => `${entry.name}=${entry.status}${entry.reason ? `（${entry.reason}）` : ''}`)
              .join('；')}${nonOk.length > 3 ? ` 等 ${nonOk.length} 项` : ''}`;
          } else {
            overallStatus = 'ok';
            overallReason = '';
          }
        }
      }
    }
  }

  const uniform = !fresh;
  if (uniform) {
    for (const [tier, names] of Object.entries(CAPABILITY_MATRIX_TIERS)) {
      for (const name of names) {
        entries[name] = {
          name,
          tier,
          status: overallStatus,
          recoverable: true,
          snapshotStatus: snapshot && typeof snapshot === 'object' ? '' : '',
          reason: overallReason,
          fixHint,
        };
      }
    }
  }

  const tiers = {};
  const flatCapabilities = {};
  const summary = { ok: 0, degraded: 0, offline: 0, unknown: 0, stale: 0 };
  const hintSet = new Set();
  for (const [tier, names] of Object.entries(CAPABILITY_MATRIX_TIERS)) {
    const capabilities = {};
    for (const name of names) {
      const entry = entries[name];
      capabilities[name] = entry;
      flatCapabilities[name] = entry;
      if (summary[entry.status] !== undefined) summary[entry.status] += 1;
      if (entry.fixHint) hintSet.add(entry.fixHint);
    }
    const tierStatus = doctorAggregateHealthStatus(names.map((name) => capabilities[name].status));
    const tierObject = { tier, status: tierStatus, ok: tierStatus === 'ok', capabilities };
    for (const name of names) tierObject[name] = capabilities[name];
    tiers[tier] = tierObject;
  }
  const aggregateStatus = doctorAggregateHealthStatus(
    Object.keys(CAPABILITY_MATRIX_TIERS).map((tier) => tiers[tier].status),
  );
  const coreHealthy = ['L0', 'L1'].every((tier) =>
    CAPABILITY_MATRIX_TIERS[tier].every((name) => tiers[tier].capabilities[name].status === 'ok'),
  );
  if (fixHint) hintSet.add(fixHint);
  return {
    status: aggregateStatus,
    ok: aggregateStatus === 'ok',
    file,
    exists,
    valid,
    fresh,
    now,
    checkedAt: new Date(now).toISOString(),
    expiresAt,
    expiresAtIso: expiresAt > 0 ? new Date(expiresAt).toISOString() : '',
    reason: overallReason,
    fixHint: fixHint || [...hintSet].join('；'),
    hints: [...hintSet],
    reachable,
    coreHealthy,
    summary,
    tiers,
    L0: tiers.L0,
    L1: tiers.L1,
    L2: tiers.L2,
    capabilities: flatCapabilities,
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
 * @param {{json?: boolean, env?: object, agyHome?: string, codexHome?: string, healthFile?: string}} [options]
 * @returns {Promise<{ok: boolean, status: string, version: string, checks: object[], permissionConflicts: object, healthMatrix: object}>}
 */
async function runDoctor(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const json = opts.json === true;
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
      if (id === 'stdio-e2e-handshake') {
        process.stdout.write('? 当前已打开的 AGY 会话 MCP 进程版本需重载插件/重启 Antigravity 生效\n');
      }
      if (entry.status !== 'ok' && entry.evidence) {
        process.stdout.write(`        ${entry.evidence.replace(/\n/g, '\n        ')}\n`);
      }
    }
  }

  let permissionConflicts;
  try {
    permissionConflicts = inspectPermissionConflicts(opts);
  } catch (error) {
    const detail = error && error.message ? String(error.message) : String(error);
    permissionConflicts = {
      ok: false,
      conflicts: [],
      summary: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
      fixCommand: '',
      fixCommands: [],
      error: detail,
    };
  }
  let healthMatrix;
  try {
    healthMatrix = buildCapabilityHealthMatrix(opts);
  } catch (error) {
    const detail = error && error.message ? String(error.message) : String(error);
    healthMatrix = {
      status: 'unknown',
      ok: false,
      reason: detail,
      fixHint: '',
      tiers: {},
      capabilities: {},
      summary: { ok: 0, degraded: 0, offline: 0, unknown: 0, stale: 0 },
      error: detail,
    };
  }

  const ok = checks.every((entry) => entry.status === 'ok');
  const report = {
    ok,
    status: ok ? 'ok' : 'fail',
    version: DOCTOR_VERSION,
    checks,
    permissionConflicts,
    healthMatrix,
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const conflicts = Array.isArray(permissionConflicts.conflicts) ? permissionConflicts.conflicts : [];
    const conflictSummary = permissionConflicts.summary || {};
    process.stdout.write(
      `\n[diagnostics] 弹窗冲突: ${conflicts.length} 个（critical ${conflictSummary.critical || 0} / high ${conflictSummary.high || 0} / medium ${conflictSummary.medium || 0}）\n`,
    );
    for (const conflict of conflicts.slice(0, 20)) {
      process.stdout.write(
        `  - [${conflict.severity}] ${conflict.code}${conflict.file ? ` (${conflict.file})` : ''}: ${conflict.detail}\n`,
      );
      if (conflict.fixHint) process.stdout.write(`      → ${conflict.fixHint}\n`);
    }
    if (conflicts.length > 20) process.stdout.write(`  … 其余 ${conflicts.length - 20} 项见 --json\n`);
    if (Array.isArray(permissionConflicts.fixCommands) && permissionConflicts.fixCommands.length) {
      process.stdout.write(`  一键修复: ${permissionConflicts.fixCommands.join('  ·  ')}\n`);
    }
    if (permissionConflicts.error) process.stdout.write(`  ! ${permissionConflicts.error}\n`);
    process.stdout.write(
      `\n[diagnostics] 健康能力矩阵: ${healthMatrix.status}${healthMatrix.reason ? ` — ${healthMatrix.reason}` : ''}\n`,
    );
    for (const tier of ['L0', 'L1', 'L2']) {
      const tierObject = healthMatrix.tiers && healthMatrix.tiers[tier];
      if (!tierObject) continue;
      const bad = Object.values(tierObject.capabilities || {})
        .filter((entry) => entry.status !== 'ok')
        .map((entry) => `${entry.name}=${entry.status}`);
      process.stdout.write(`  ${tier}: ${tierObject.status}${bad.length ? ` (${bad.join(', ')})` : ''}\n`);
    }
    if (healthMatrix.error) process.stdout.write(`  ! ${healthMatrix.error}\n`);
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
