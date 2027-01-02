/**
 * Anti-Codex-update drift regression matrix.
 *
 * Every fixture lives inside a fresh `os.tmpdir()` directory and is isolated
 * through `DSH_BRIDGE_DSH_HOME`, `DSH_BRIDGE_AGY_HOME` and `CODEX_HOME` (plus a
 * temporary HOME/USERPROFILE fallback for the deleted-hooks default-home
 * path). The real user home (`~/.codex`, `~/.dsh`, `~/.gemini`) is never read
 * or written. `after` + `finally` clean every temp root and restore
 * `process.env`.
 *
 * Scenarios:
 *   1. Tampered installed client key file + stale cache residue + duplicate
 *      managed hooks -> `checkInstalledClientDrift` rejects -> upgrade heals.
 *   2. `~/.codex/hooks.json` emptied/deleted, third-party hooks + tampered or
 *      missing managed entry, and invalid JSON -> doctor rejects -> upgrade
 *      repairs, preserves third-party hooks, backs up bad bytes and is
 *      idempotent.
 *   3. Live production bridge probe: stale=true, buildId mismatch, old bridge
 *      without `/bridge/readonly/read-batch` (404) and fresh 200/400 responses.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupInstallerFixture } from './helpers/cleanup-installer-fixture.mjs';

import {
  checkCodexEconomyPreToolGuard,
  checkInstalledClientDrift,
  checkProductionBridgeLive,
} from '../scripts/doctor.mjs';
import {
  CODEX_PRE_TOOL_MATCHER,
  CODEX_USER_HOOKS_MANAGED_ID,
  codexClientCacheDir,
  codexUserHooksPath,
  managedPreToolGuardPath,
  runCutover,
  toPosix,
} from '../scripts/lib/tri-install.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const UPGRADE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'upgrade.mjs');
const CODEX_SOURCE = path.join(REPO_ROOT, 'clients', 'codex-plugin');
const SOURCE_BUILD_ID = 'a1'.repeat(32);
const ISOLATION_KEYS = [
  'DSH_BRIDGE_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'CODEX_HOME',
];
const ENV_KEYS = [
  ...ISOLATION_KEYS,
  'DSH_BRIDGE_CODEX_CLIENT_DIR',
  'DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
];
const activeRoots = new Set();

function captureEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function setEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function restoreEnv(snapshot) {
  for (const key of ENV_KEYS) setEnv(key, snapshot ? snapshot[key] : undefined);
}

const ORIGINAL_ENV = captureEnv();

after(() => {
  for (const root of activeRoots) {
    try {
      cleanupInstallerFixture(root);
    } catch {
      /* best-effort cleanup of an already removed temp root */
    }
  }
  activeRoots.clear();
  restoreEnv(ORIGINAL_ENV);
});

function applyIsolatedEnv(sandbox) {
  setEnv('DSH_BRIDGE_HOME', undefined);
  setEnv('DSH_BRIDGE_DSH_HOME', sandbox.dshHome);
  setEnv('DSH_BRIDGE_AGY_HOME', sandbox.agyHome);
  setEnv('DSH_BRIDGE_CODEX_HOME', undefined);
  setEnv('DSH_BRIDGE_CODEX_CLIENT_DIR', undefined);
  setEnv('DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR', undefined);
  setEnv('CODEX_HOME', sandbox.codexHome);
  setEnv('HOME', sandbox.root);
  setEnv('USERPROFILE', sandbox.root);
  setEnv('HOMEDRIVE', undefined);
  setEnv('HOMEPATH', undefined);
}

async function withSandbox(fn) {
  const snapshot = captureEnv();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-drift-matrix-'));
  activeRoots.add(root);
  const sandbox = {
    root,
    dshHome: path.join(root, '.dsh'),
    agyHome: path.join(root, '.gemini'),
    codexHome: path.join(root, '.codex'),
    discoveryDir: path.join(root, 'discovery'),
  };
  try {
    fs.mkdirSync(sandbox.dshHome, { recursive: true });
    fs.mkdirSync(sandbox.agyHome, { recursive: true });
    fs.mkdirSync(sandbox.codexHome, { recursive: true });
    fs.mkdirSync(sandbox.discoveryDir, { recursive: true });
    applyIsolatedEnv(sandbox);
    return await fn(sandbox);
  } finally {
    restoreEnv(snapshot);
    activeRoots.delete(root);
    cleanupInstallerFixture(root);
  }
}

/** Temporarily drop isolation overrides while temp HOME stays staged. */
async function withoutIsolationEnv(fn) {
  const saved = Object.fromEntries(ISOLATION_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ISOLATION_KEYS) delete process.env[key];
  try {
    return await fn();
  } finally {
    for (const key of ISOLATION_KEYS) setEnv(key, saved[key]);
  }
}

function upgradeEnv(sandbox, extra = {}) {
  const env = { ...process.env };
  for (const key of ENV_KEYS) delete env[key];
  env.HOME = sandbox.root;
  env.USERPROFILE = sandbox.root;
  env.DSH_BRIDGE_DSH_HOME = sandbox.dshHome;
  env.DSH_BRIDGE_AGY_HOME = sandbox.agyHome;
  env.CODEX_HOME = sandbox.codexHome;
  return { ...env, ...extra };
}

function parseLastJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    /* fall through to bounded extraction */
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {
      /* fall through to per-line parsing */
    }
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      /* keep scanning backwards */
    }
  }
  return null;
}

function runUpgrade(sandbox, args = []) {
  const result = spawnSync(process.execPath, [UPGRADE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: upgradeEnv(sandbox),
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
    json: parseLastJson(result.stdout),
  };
}

function assertUpgradeOk(run, label) {
  assert.equal(run.error, undefined, `${label}: spawn error: ${run.error && run.error.message}`);
  assert.equal(
    run.status,
    0,
    `${label}: expected exit 0, got ${run.status}; stderr=${run.stderr.slice(0, 500)} stdout=${run.stdout.slice(0, 500)}`,
  );
  assert.ok(
    run.json && typeof run.json === 'object',
    `${label}: upgrade did not emit JSON: ${run.stdout.slice(0, 500)}`,
  );
  if (Object.hasOwn(run.json, 'ok')) {
    assert.equal(run.json.ok, true, `${label}: upgrade reported failure: ${JSON.stringify(run.json).slice(0, 500)}`);
  }
  assert.equal(run.json.verified, true, `${label}: upgrade did not verify installed files`);
  return run.json;
}

function installBaseline(sandbox) {
  const profileDir = path.join(sandbox.dshHome, 'profiles', 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify({ name: 'dsh-drift-matrix-profile', private: true, dependencies: {} }, null, 2)}\n`,
  );
  const result = runCutover({ profile: 'desktop', agyMode: 'copy' });
  assert.equal(
    result.ok,
    true,
    `baseline cutover failed: ${result.error || JSON.stringify(result).slice(0, 500)}`,
  );
  assert.equal(result.stateAfter, 'switched', 'baseline must finish in the switched state');
  assert.equal(result.codexSync && result.codexSync.ok, true, 'baseline must sync both Codex plugins');
  return { profileDir };
}

function managedEntriesOf(hooksDoc) {
  const pre = hooksDoc && hooksDoc.hooks && Array.isArray(hooksDoc.hooks.PreToolUse)
    ? hooksDoc.hooks.PreToolUse
    : [];
  return pre.filter(
    (entry) =>
      entry &&
      (entry.id === CODEX_USER_HOOKS_MANAGED_ID || JSON.stringify(entry).includes('codex-pre-tool-guard.mjs')),
  );
}

function assertHealthyManagedHooks(sandbox) {
  const hooksPath = codexUserHooksPath();
  assert.equal(hooksPath, path.join(sandbox.codexHome, 'hooks.json'), 'hooks path must stay inside the temp CODEX_HOME');
  const doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  const managed = managedEntriesOf(doc);
  assert.equal(managed.length, 1, `expected exactly one managed PreToolUse entry, got ${managed.length}`);
  const entry = managed[0];
  assert.equal(entry.id, CODEX_USER_HOOKS_MANAGED_ID);
  assert.equal(entry.matcher, CODEX_PRE_TOOL_MATCHER);
  const guardPath = managedPreToolGuardPath();
  assert.equal(fs.existsSync(guardPath), true, 'managed guard script must exist under temp dsh home');
  const commands = Array.isArray(entry.hooks)
    ? entry.hooks.map((hook) => (hook && typeof hook.command === 'string' ? hook.command : '')).filter(Boolean)
    : [];
  const expected = `node "${toPosix(guardPath)}"`;
  assert.equal(
    commands.includes(expected),
    true,
    `managed entry must run ${expected}; got ${JSON.stringify(commands)}`,
  );
  return doc;
}

function collectFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) collectFiles(abs, out);
    else if (stat.isFile()) out.push(abs);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Scenario 1: cache version drift, stale residue, hooks double-mount
 * ------------------------------------------------------------------ */

test('scenario 1: installed client drift catches tampered cache + residue, upgrade self-heals and dedupes hooks', async () => {
  await withSandbox(async (sandbox) => {
    installBaseline(sandbox);
    await assert.doesNotReject(() => checkInstalledClientDrift(), 'fresh baseline must pass drift check');

    const cache = codexClientCacheDir();
    assert.equal(
      cache,
      path.join(sandbox.codexHome, 'plugins', 'cache', 'dsh-agy-codex-local', 'dsh-agy-codex', '0.101.2'),
    );
    const keyFile = path.join(cache, 'bin', 'tri-codex-mcp.mjs');
    assert.equal(fs.existsSync(keyFile), true, 'baseline must install the key client file');
    fs.writeFileSync(keyFile, '// tampered by a simulated Codex plugin update\n');
    const staleFile = path.join(cache, 'legacy-v0.5', 'old-handler.mjs');
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, 'old cached module residue\n');

    const hooksPath = codexUserHooksPath();
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const managed = hooks.hooks.PreToolUse.find(
      (entry) => entry && entry.id === CODEX_USER_HOOKS_MANAGED_ID,
    );
    assert.ok(managed, 'baseline hooks.json must contain the managed PreToolUse entry');
    hooks.hooks.PreToolUse.push(JSON.parse(JSON.stringify(managed)));
    fs.writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`);

    await assert.rejects(
      () => checkInstalledClientDrift(),
      (error) => {
        assert.match(error.message, /installed thin client drift/i);
        assert.match(error.message, /tri-codex-mcp\.mjs/);
        return true;
      },
    );

    const upgrade = runUpgrade(sandbox);
    const summary = assertUpgradeOk(upgrade, 'scenario 1 upgrade');
    assert.equal(summary.action, 'refresh');

    await assert.doesNotReject(() => checkInstalledClientDrift(), 'upgrade must restore installed clients');
    assert.equal(fs.existsSync(staleFile), false, 'stale cache residue must be removed');
    assert.equal(
      fs.readFileSync(keyFile).equals(fs.readFileSync(path.join(CODEX_SOURCE, 'bin', 'tri-codex-mcp.mjs'))),
      true,
      'tampered key file must be restored byte-for-byte from the repo source',
    );
    const healedHooks = assertHealthyManagedHooks(sandbox);
    assert.equal(healedHooks.hooks.PreToolUse.length, 1, 'duplicate managed hook entries must collapse to one');
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());
  });
});

/* ------------------------------------------------------------------ *
 * Scenario 2: hooks.json emptied/deleted, third-party preservation, bad JSON
 * ------------------------------------------------------------------ */

test('scenario 2a: emptied or deleted hooks.json is rejected by doctor and repaired by upgrade', async () => {
  await withSandbox(async (sandbox) => {
    installBaseline(sandbox);
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());
    const hooksPath = codexUserHooksPath();

    fs.writeFileSync(hooksPath, '{}\n');
    await assert.rejects(
      () => checkCodexEconomyPreToolGuard(),
      /PreToolUse|managed|hooks\.json/i,
    );

    let upgrade = runUpgrade(sandbox);
    assertUpgradeOk(upgrade, 'scenario 2a emptied hooks upgrade');
    assertHealthyManagedHooks(sandbox);
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());

    fs.rmSync(hooksPath, { force: true });
    await withoutIsolationEnv(async () => {
      await assert.rejects(
        () => checkCodexEconomyPreToolGuard(),
        /hooks\.json|managed PreToolUse|missing/i,
      );
    });

    upgrade = runUpgrade(sandbox);
    assertUpgradeOk(upgrade, 'scenario 2a deleted hooks upgrade');
    assertHealthyManagedHooks(sandbox);
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());
  });
});

test('scenario 2b: third-party hooks survive repair; repeated upgrade is idempotent', async () => {
  await withSandbox(async (sandbox) => {
    installBaseline(sandbox);
    const hooksPath = codexUserHooksPath();
    const thirdPre = {
      matcher: '^Bash$',
      hooks: [{ type: 'command', command: 'echo third-party-pre' }],
    };
    const thirdPost = {
      matcher: '^Write$',
      hooks: [{ type: 'command', command: 'echo third-party-post' }],
    };
    const tamperedManaged = {
      id: CODEX_USER_HOOKS_MANAGED_ID,
      matcher: 'tampered-matcher',
      hooks: [{ type: 'command', command: 'node "C:/old/legacy-guard.mjs"' }],
    };
    const legacyPathManaged = {
      matcher: 'legacy-matcher',
      hooks: [{ type: 'command', command: 'node "C:/old/codex-pre-tool-guard.mjs"' }],
    };
    const seeded = {
      customKey: { keep: true, items: [1, 2, 3] },
      hooks: {
        PreToolUse: [thirdPre, tamperedManaged, legacyPathManaged],
        PostToolUse: [thirdPost],
      },
    };
    fs.writeFileSync(hooksPath, `${JSON.stringify(seeded, null, 2)}\n`);

    let upgrade = runUpgrade(sandbox);
    assertUpgradeOk(upgrade, 'scenario 2b tampered managed entry upgrade');
    let doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.deepEqual(doc.customKey, seeded.customKey);
    assert.deepEqual(doc.hooks.PostToolUse, seeded.hooks.PostToolUse);
    assert.equal(
      doc.hooks.PreToolUse.some((entry) => JSON.stringify(entry) === JSON.stringify(thirdPre)),
      true,
      'third-party PreToolUse hook must be preserved verbatim',
    );
    assertHealthyManagedHooks(sandbox);
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());

    doc.hooks.PreToolUse = doc.hooks.PreToolUse.filter(
      (entry) =>
        !(
          entry &&
          (entry.id === CODEX_USER_HOOKS_MANAGED_ID ||
            JSON.stringify(entry).includes('codex-pre-tool-guard.mjs'))
        ),
    );
    const extraPre = {
      matcher: '^Read$',
      hooks: [{ type: 'command', command: 'echo another-third-party' }],
    };
    doc.hooks.PreToolUse.push(extraPre);
    fs.writeFileSync(hooksPath, `${JSON.stringify(doc, null, 2)}\n`);

    upgrade = runUpgrade(sandbox);
    assertUpgradeOk(upgrade, 'scenario 2b missing managed entry upgrade');
    doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(
      doc.hooks.PreToolUse.some((entry) => JSON.stringify(entry) === JSON.stringify(thirdPre)),
      true,
    );
    assert.equal(
      doc.hooks.PreToolUse.some((entry) => JSON.stringify(entry) === JSON.stringify(extraPre)),
      true,
    );
    assert.deepEqual(doc.hooks.PostToolUse, seeded.hooks.PostToolUse);
    assertHealthyManagedHooks(sandbox);
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());

    const stableBytes = fs.readFileSync(hooksPath);
    upgrade = runUpgrade(sandbox);
    assertUpgradeOk(upgrade, 'scenario 2b repeated idempotent upgrade');
    assert.equal(
      fs.readFileSync(hooksPath).equals(stableBytes),
      true,
      'repeated upgrade must not rewrite hooks.json',
    );
    const finalDoc = assertHealthyManagedHooks(sandbox);
    assert.equal(finalDoc.hooks.PreToolUse.length, 3, 'two third-party + one managed, no duplicates');
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());
  });
});

test('scenario 2c: invalid JSON hooks.json is preserved without clobbering and recovers cleanly once backed aside', async () => {
  await withSandbox(async (sandbox) => {
    installBaseline(sandbox);
    const hooksPath = codexUserHooksPath();
    const badText = '{ "hooks": { "PreToolUse": [ { "id": "broken" ';
    fs.writeFileSync(hooksPath, badText);

    await assert.rejects(
      () => checkCodexEconomyPreToolGuard(),
      /invalid JSON|hooks\.json|JSON/i,
      'doctor must reject malformed hooks.json',
    );

    const failedUpgrade = runUpgrade(sandbox);
    assert.notEqual(failedUpgrade.status, 0, 'upgrade must refuse to silently overwrite invalid hooks.json');
    assert.match(
      `${failedUpgrade.stderr}\n${failedUpgrade.stdout}`,
      /hooks\.json|JSON/i,
      'failed upgrade must report hooks.json parse error clearly',
    );
    assert.equal(
      fs.readFileSync(hooksPath, 'utf8'),
      badText,
      'upgrade must preserve the original malformed hooks.json verbatim',
    );

    const backupPath = `${hooksPath}.corrupt.bak`;
    fs.renameSync(hooksPath, backupPath);
    assert.equal(fs.readFileSync(backupPath, 'utf8'), badText);

    const recovered = runUpgrade(sandbox);
    assertUpgradeOk(recovered, 'scenario 2c recovery upgrade after moving corrupt hooks.json aside');
    assertHealthyManagedHooks(sandbox);
    await assert.doesNotReject(() => checkCodexEconomyPreToolGuard());
  });
});

/* ------------------------------------------------------------------ *
 * Scenario 3: live production bridge probe
 * ------------------------------------------------------------------ */

function respondJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
  });
  res.end(text);
}

function startMockBridge(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const record = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        requests.push(record);
        try {
          handler(req, res, record);
        } catch (error) {
          try {
            respondJson(res, 500, { ok: false, error: error && error.message });
          } catch {
            /* ignore mock failure */
          }
        }
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          }),
      });
    });
  });
}

function writeDiscovery(sandbox, mock, readSecret = 'a'.repeat(64)) {
  const file = path.join(sandbox.discoveryDir, 'dsh-agy-client.json');
  fs.writeFileSync(
    file,
    `${JSON.stringify({ host: '127.0.0.1', port: mock.port, readSecret }, null, 2)}\n`,
  );
  return file;
}

test('scenario 3: default probe stays skipped in isolated env; only allowIsolated probes the given discovery dir', async () => {
  await withSandbox(async (sandbox) => {
    const skipped = await checkProductionBridgeLive();
    assert.match(skipped.detail, /^skipped: isolated environment/);
    assert.match(skipped.detail, /DSH_BRIDGE_DSH_HOME/);

    const explicitSkip = await checkProductionBridgeLive({
      discoveryDir: sandbox.discoveryDir,
      sourceBuildId: SOURCE_BUILD_ID,
      allowIsolated: false,
    });
    assert.match(explicitSkip.detail, /^skipped: isolated environment/);

    const empty = await checkProductionBridgeLive({
      discoveryDir: sandbox.discoveryDir,
      sourceBuildId: SOURCE_BUILD_ID,
      allowIsolated: true,
    });
    assert.match(empty.detail, /^skipped: no production bridge discovery files/);
    assert.match(empty.evidence, new RegExp(SOURCE_BUILD_ID.slice(0, 12)));
  });
});

test('scenario 3a: stale=true production bridge is rejected with stale=true', async () => {
  await withSandbox(async (sandbox) => {
    const mock = await startMockBridge((req, res) => {
      if (req.method === 'GET' && req.url === '/bridge/status') {
        return respondJson(res, 200, {
          ok: true,
          buildId: SOURCE_BUILD_ID,
          stale: true,
          clientId: 'agy',
        });
      }
      return respondJson(res, 404, { ok: false, error: 'unexpected route' });
    });
    try {
      writeDiscovery(sandbox, mock);
      await assert.rejects(
        () =>
          checkProductionBridgeLive({
            discoveryDir: sandbox.discoveryDir,
            sourceBuildId: SOURCE_BUILD_ID,
            allowIsolated: true,
          }),
        (error) => {
          assert.match(error.message, /stale=true/);
          return true;
        },
      );
      assert.equal(
        mock.requests.some((record) => record.method === 'POST' && record.url === '/bridge/readonly/read-batch'),
        false,
        'stale bridge must fail before probing readonly routes',
      );
    } finally {
      await mock.close();
    }
  });
});

test('scenario 3b: production bridge buildId mismatch is rejected with buildId details', async () => {
  await withSandbox(async (sandbox) => {
    const oldBuildId = 'b2'.repeat(32);
    const mock = await startMockBridge((req, res) => {
      if (req.method === 'GET' && req.url === '/bridge/status') {
        return respondJson(res, 200, {
          ok: true,
          buildId: oldBuildId,
          stale: false,
          clientId: 'agy',
        });
      }
      return respondJson(res, 404, { ok: false, error: 'unexpected route' });
    });
    try {
      writeDiscovery(sandbox, mock);
      await assert.rejects(
        () =>
          checkProductionBridgeLive({
            discoveryDir: sandbox.discoveryDir,
            sourceBuildId: SOURCE_BUILD_ID,
            allowIsolated: true,
          }),
        (error) => {
          assert.match(error.message, /buildId/);
          assert.ok(error.message.includes(SOURCE_BUILD_ID));
          assert.ok(error.message.includes(oldBuildId));
          return true;
        },
      );
    } finally {
      await mock.close();
    }
  });
});

test('scenario 3c: old bridge with /bridge/readonly/read-batch returning 404 is rejected', async () => {
  await withSandbox(async (sandbox) => {
    const mock = await startMockBridge((req, res) => {
      if (req.method === 'GET' && req.url === '/bridge/status') {
        return respondJson(res, 200, {
          ok: true,
          buildId: SOURCE_BUILD_ID,
          stale: false,
          clientId: 'agy',
        });
      }
      if (req.method === 'POST' && req.url === '/bridge/readonly/read-batch') {
        return respondJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      }
      return respondJson(res, 404, { ok: false, error: 'unexpected route' });
    });
    try {
      writeDiscovery(sandbox, mock);
      await assert.rejects(
        () =>
          checkProductionBridgeLive({
            discoveryDir: sandbox.discoveryDir,
            sourceBuildId: SOURCE_BUILD_ID,
            allowIsolated: true,
          }),
        (error) => {
          assert.match(error.message, /404/);
          assert.match(error.message, /readonly/i);
          return true;
        },
      );
      const readonly = mock.requests.find((record) => record.url === '/bridge/readonly/read-batch');
      assert.ok(readonly, 'probe must call the readonly route');
      assert.equal(readonly.method, 'POST');
      assert.equal(readonly.headers.authorization, `Bearer ${'a'.repeat(64)}`);
    } finally {
      await mock.close();
    }
  });
});

test('scenario 3d: fresh readonly-capable bridge passes for 200 and 400 and reports verified', async () => {
  await withSandbox(async (sandbox) => {
    for (const readonlyStatus of [200, 400]) {
      const mock = await startMockBridge((req, res) => {
        if (req.method === 'GET' && req.url === '/bridge/status') {
          return respondJson(res, 200, {
            ok: true,
            buildId: SOURCE_BUILD_ID,
            stale: false,
            clientId: 'agy',
          });
        }
        if (req.method === 'POST' && req.url === '/bridge/readonly/read-batch') {
          return respondJson(
            res,
            readonlyStatus,
            readonlyStatus === 200 ? { ok: true, items: [] } : { ok: false, error: 'bad request' },
          );
        }
        return respondJson(res, 404, { ok: false, error: 'unexpected route' });
      });
      try {
        writeDiscovery(sandbox, mock);
        const outcome = await checkProductionBridgeLive({
          discoveryDir: sandbox.discoveryDir,
          sourceBuildId: SOURCE_BUILD_ID,
          allowIsolated: true,
        });
        assert.match(outcome.detail, /verified/);
        assert.match(outcome.detail, /stale=false/);
        assert.match(outcome.detail, new RegExp(SOURCE_BUILD_ID.slice(0, 12)));
        assert.match(outcome.evidence, /dsh-agy-client\.json/);
        assert.equal(outcome.evidence.includes(`readonly=${readonlyStatus}`), true);
        const readonly = mock.requests.find(
          (record) => record.method === 'POST' && record.url === '/bridge/readonly/read-batch',
        );
        assert.ok(readonly, 'probe must POST the readonly route');
        assert.equal(readonly.headers.authorization, `Bearer ${'a'.repeat(64)}`);
        assert.equal(readonly.body, '{}');
      } finally {
        await mock.close();
      }
    }
  });
});
