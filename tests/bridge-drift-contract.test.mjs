/**
 * Dual-repo drift contract tests (manifest + sync-bridge-core + doctor fast probe).
 *
 * Pure `node:test` + `node:assert/strict`; no `child_process` import and no
 * network. Every filesystem case runs inside throwaway temp repositories.
 *
 * Run with:
 *   node --test --test-isolation=none tests/bridge-drift-contract.test.mjs
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  REQUIRED_IDS,
  checkBridgeSync,
  loadManifest,
  normalizeLf,
  parseCliArgs,
  sha256Lf,
  validateCanonicalCoverage,
  validateManifest,
  writeBridgeSync,
} from '../scripts/sync-bridge-core.mjs';
import { checkBuiltinFastProbe } from '../scripts/doctor.mjs';

const sandboxes = [];

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

function writeText(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
  return abs;
}

function writeJson(root, rel, value) {
  return writeText(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function makeFixtureRepos(prefix = 'dsh-bridge-sync-') {
  const root = makeDir(`${prefix}src-`);
  const peer = makeDir(`${prefix}peer-`);
  writeJson(root, 'package.json', { name: 'dsh-agy-codex', type: 'module' });
  writeJson(peer, 'package.json', { name: 'dsh-agy-bridge-workspace', type: 'module' });
  return { root, peer };
}

function fixtureManifest({ exact = [], projection = [], contract = [], forbidden = [] } = {}) {
  return {
    schemaVersion: 1,
    name: 'fixture-bridge-sync-manifest',
    sourceRepo: { packageName: 'dsh-agy-codex', root: '.' },
    peerRepo: { packageName: 'dsh-agy-bridge-workspace', defaultPath: '../dsh-agy-bridge' },
    exact,
    projection,
    contract,
    forbidden,
  };
}

after(() => {
  for (const dir of sandboxes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  }
});

test('bridge-sync-manifest.json declares all four modes and canonical entries', () => {
  const manifest = loadManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.sourceRepo.packageName, 'dsh-agy-codex');
  assert.equal(manifest.peerRepo.packageName, 'dsh-agy-bridge-workspace');
  assert.equal(manifest.peerRepo.defaultPath, '../dsh-agy-bridge');
  assert.equal(validateManifest(manifest).ok, true);
  assert.deepEqual(validateCanonicalCoverage(manifest), { ok: true, errors: [] });

  for (const mode of ['exact', 'projection', 'contract', 'forbidden']) {
    const ids = new Set(manifest[mode].map((entry) => entry.id));
    for (const requiredId of REQUIRED_IDS[mode]) {
      assert.ok(ids.has(requiredId), `${mode} is missing ${requiredId}`);
    }
    assert.equal(new Set(manifest[mode].map((entry) => entry.id)).size, manifest[mode].length);
  }

  const hooks = manifest.projection.find((entry) => entry.id === 'hooks-json');
  assert.deepEqual(hooks.options.stripTools, ['codex_wait']);
  assert.deepEqual(hooks.options.narrowPostToolUse, ['dsh_wait', 'dsh_create_session']);

  const readGuard = manifest.projection.find((entry) => entry.id === 'read-guard');
  assert.deepEqual(readGuard.options.sourceDiscoveryFiles, ['dsh-agy-client.json', 'dsh-agy-bridge.json']);
  assert.deepEqual(readGuard.options.peerDiscoveryFiles, ['dsh-agy-bridge.json']);

  const route = manifest.forbidden.find((entry) => entry.id === 'peer-forbidden-peer-codex-route');
  assert.ok(route.patterns.some((pattern) => pattern.regex === '/bridge/peer/codex'));

  const broken = JSON.parse(JSON.stringify(manifest));
  broken.projection[0].projection = 'not-a-known-projection';
  assert.equal(validateManifest(broken).ok, false);
  assert.equal(validateManifest(null).ok, false);
});

test('exact mode compares LF-normalized bytes for files and globs', () => {
  const { root, peer } = makeFixtureRepos();
  writeText(root, 'lib/a.mjs', 'export const a = 1;\r\nexport const b = 2;\r\n');
  writeText(peer, 'lib/a.mjs', 'export const a = 1;\nexport const b = 2;\n');
  writeText(root, 'rules/index.mjs', 'export const rule = 1;\r\n');
  writeText(peer, 'rules/index.mjs', 'export const rule = 1;\n');
  writeText(root, 'rules/state.mjs', 'export const state = 2;\n');
  writeText(peer, 'rules/state.mjs', 'export const state = 2;\n');

  const manifest = fixtureManifest({
    exact: [
      { id: 'a', source: 'lib/a.mjs', peer: 'lib/a.mjs' },
      {
        id: 'rules',
        kind: 'glob',
        sourceDir: 'rules',
        peerDir: 'rules',
        pattern: '*',
      },
    ],
  });
  const ok = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  assert.equal(ok.counts.exact.failed, 0);
  assert.equal(
    ok.modes.exact[0].sourceSha256,
    sha256Lf('export const a = 1;\nexport const b = 2;\n'),
  );
  assert.equal(ok.modes.exact[1].files.length, 2);
  assert.equal(normalizeLf('a\r\nb\rc'), 'a\nb\nc');

  writeText(peer, 'lib/a.mjs', 'export const a = 2;\n');
  const drift = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(drift.ok, false);
  assert.equal(drift.modes.exact[0].status, 'DIFF');
  assert.equal(drift.failures[0].mode, 'exact');

  fs.rmSync(path.join(peer, 'rules', 'state.mjs'));
  const missing = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(missing.ok, false);
  assert.equal(missing.modes.exact[1].ok, false);
});

test('projection mode handles hooks, read-guard, UI html and UI sources', () => {
  const { root, peer } = makeFixtureRepos();
  const hooksSource = {
    'dsh-bridge-permissions': {
      PreToolUse: [
        {
          matcher: 'call_mcp_tool|mcp_+(?:(?:dsh-bridge|dsh-agy-bridge)_(?:dsh|fast)|dsh)[_:].*',
          hooks: [{ type: 'command', command: 'node ./bin/hook-pre-tool-use.mjs', timeout: 5 }],
        },
      ],
    },
    'dsh-bridge-wait-continue': {
      PostToolUse: [
        {
          matcher: '^(?:call_mcp_tool|(?:mcp_+(?:(?:dsh-bridge|dsh-agy-bridge)_dsh|dsh)[_:/]+)?(?:dsh_wait|dsh_create_session|codex_wait))$',
          hooks: [{ type: 'command', command: 'node ./bin/hook-post-tool-use.mjs', timeout: 180 }],
        },
      ],
    },
  };
  const hooksPeer = {
    'dsh-agy-bridge-permissions': {
      PreToolUse: [
        {
          matcher: 'call_mcp_tool|mcp_+(?:(?:dsh-agy-bridge|dsh-bridge)_(?:dsh|fast)|dsh)[_:].*',
          hooks: [{ type: 'command', command: 'node ./bin/hook-pre-tool-use.mjs', timeout: 5 }],
        },
      ],
    },
    'dsh-agy-bridge-wait-continue': {
      PostToolUse: [
        {
          matcher: 'call_mcp_tool|mcp_+(?:(?:dsh-agy-bridge|dsh-bridge)_dsh|dsh)[_:].*',
          hooks: [{ type: 'command', command: 'node ./bin/hook-post-tool-use.mjs', timeout: 180 }],
        },
      ],
    },
  };
  writeJson(root, 'hooks.json', hooksSource);
  writeJson(peer, 'hooks.json', hooksPeer);

  const readGuardHead = 'const HEAD = 1;\nexport function ok() { return true; }\n';
  const readGuardTail = "function buildWholeReadReason() { return 'same'; }\n";
  writeText(
    root,
    'read-guard.mjs',
    `${readGuardHead}function resolveBridgeConfigPaths(env = process.env) {\n  return ['dsh-agy-client.json', 'dsh-agy-bridge.json'];\n}\n` +
      `export function isBridgeConfigOnline() { return true; }\n${readGuardTail}`,
  );
  writeText(
    peer,
    'read-guard.mjs',
    `${readGuardHead}function resolveBridgeConfigPath(env = process.env) {\n  return 'dsh-agy-bridge.json';\n}\n` +
      `export function isBridgeConfigOnline() { return true; }\n${readGuardTail}`,
  );

  const htmlSource =
    '<!doctype html><html lang="zh-CN"><head><title>CLI 会话 (DSH)</title></head>' +
    '<body><script>postMessage; tools/call; cli-sessions;</script></body></html>';
  const htmlPeer =
    '<!doctype html>\n<html lang="zh-CN">\n<head><title>CLI 会话 (DSH)</title></head>\n' +
    '<body><script>postMessage; tools/call; cli-sessions;</script></body>\n</html>\n';
  writeText(root, 'ui/cli-sessions.html', htmlSource);
  writeText(peer, 'ui/cli-sessions.html', htmlPeer);

  for (const file of ['bridge-settings.mjs', 'host-adapter.mjs', 'main.mjs', 'styles.css']) {
    writeText(peer, `ui/src/${file}`, `// ${file}\nexport const name = '${file}';\n`);
  }

  const manifest = fixtureManifest({
    projection: [
      {
        id: 'hooks-json',
        source: 'hooks.json',
        peer: 'hooks.json',
        projection: 'hooks-post-tool-narrow',
        options: {
          canonicalPrefix: 'dsh-bridge-',
          tokenReplacements: [['dsh-agy-bridge', 'dsh-bridge']],
          stripTools: ['codex_wait'],
          narrowPostToolUse: ['dsh_wait', 'dsh_create_session'],
        },
      },
      {
        id: 'read-guard',
        source: 'read-guard.mjs',
        peer: 'read-guard.mjs',
        projection: 'read-guard-dual-discovery',
        options: {
          sourceDiscoveryFiles: ['dsh-agy-client.json', 'dsh-agy-bridge.json'],
          peerDiscoveryFiles: ['dsh-agy-bridge.json'],
        },
      },
      {
        id: 'ui-cli-sessions',
        source: 'ui/cli-sessions.html',
        peer: 'ui/cli-sessions.html',
        projection: 'ui-product-markers',
        options: {
          required: [
            { id: 'doctype', pattern: '<!doctype html', flags: 'i' },
            { id: 'lang-zh-cn', pattern: '<html[^>]*\\blang=["\']zh-CN["\']', flags: 'i' },
            { id: 'title-cli-sessions', pattern: '<title>[^<]*CLI 会话', flags: 'i' },
            { id: 'mcp-postmessage', pattern: 'postMessage' },
            { id: 'mcp-tools-call', pattern: 'tools/call' },
            { id: 'cli-sessions', pattern: 'cli-sessions', flags: 'i' },
          ],
          forbidden: [{ id: 'external-cdn-asset', pattern: '(?:src|href)\\s*=\\s*["\']https?://', flags: 'i' }],
        },
      },
      {
        id: 'ui-src',
        kind: 'glob',
        sourceDir: 'ui/src',
        peerDir: 'ui/src',
        pattern: '*',
        projection: 'ui-source-product',
        options: {
          optionalSource: true,
          requiredPeerFiles: ['bridge-settings.mjs', 'host-adapter.mjs', 'main.mjs', 'styles.css'],
          forbidden: [{ id: 'codex-tool-string', pattern: '["\']codex_[A-Za-z0-9_]+["\']' }],
        },
      },
    ],
  });

  const ok = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  assert.equal(ok.modes.projection.length, 4);
  assert.equal(ok.modes.projection.find((entry) => entry.id === 'ui-src').ok, true);

  writeJson(peer, 'hooks.json', { ...hooksPeer, 'dsh-agy-bridge-extra': { SessionStart: [] } });
  writeText(peer, 'ui/src/main.mjs', "const tool = 'codex_wait';\n");
  const broken = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(broken.ok, false);
  assert.equal(broken.modes.projection.find((entry) => entry.id === 'hooks-json').ok, false);
  assert.equal(broken.modes.projection.find((entry) => entry.id === 'ui-src').ok, false);
});

test('contract mode verifies doctor production-live + builtin fast markers', () => {
  const { root, peer } = makeFixtureRepos();
  const realManifest = loadManifest();
  const doctorContract = realManifest.contract.find((entry) => entry.id === 'doctor');
  assert.ok(doctorContract, 'manifest must declare the doctor contract');

  const markerText = [
    "const id = 'production-bridge-live';",
    'function checkProductionBridgeLive() {}',
    'status.buildId;',
    'status.stale;',
    'function checkBuiltinFastProbe() {}',
    "const vendor = 'vendor/agy-fast';",
    "const mcp = 'fast-mcp-entry.mjs';",
    "const ext = 'external-agy-fast.mjs';",
    "const session = 'fast-session-start.mjs';",
  ].join('\n');
  writeText(root, 'scripts/doctor.mjs', markerText);
  writeText(peer, 'scripts/doctor.mjs', markerText);

  const manifest = fixtureManifest({
    contract: [{ ...doctorContract, source: 'scripts/doctor.mjs', peer: 'scripts/doctor.mjs' }],
  });
  const ok = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  assert.equal(ok.modes.contract[0].id, 'doctor');

  writeText(peer, 'scripts/doctor.mjs', markerText.replace('function checkBuiltinFastProbe() {}', ''));
  const drifted = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.modes.contract[0].status, 'DRIFT');
  assert.match(drifted.modes.contract[0].detail, /builtin-fast-probe/);
});

test('forbidden mode scans the peer repo for codex tools, routes and drivers', () => {
  const { root, peer } = makeFixtureRepos();
  const realManifest = loadManifest();
  const forbidden = realManifest.forbidden;
  writeText(peer, 'agy-plugin/bin/clean.mjs', "export const name = 'agy_wait';\n");
  writeText(peer, 'dsh-plugin/lib/clean.mjs', "export const route = '/bridge/status';\n");

  const manifest = fixtureManifest({ forbidden });
  const clean = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(clean.ok, true, JSON.stringify(clean.failures));
  assert.equal(clean.modes.forbidden.length, 3);

  writeText(peer, 'agy-plugin/bin/bad-tool.mjs', "export const tool = { name: 'codex_wait' };\n");
  writeText(peer, 'dsh-plugin/lib/bad-route.mjs', "const r = '/bridge/peer/codex';\n");
  writeText(peer, 'dsh-plugin/lib/bad-driver.mjs', "import '../drivers/codex/codex-driver.mjs';\n");

  const bad = checkBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.equal(bad.ok, false);
  assert.equal(bad.modes.forbidden.length, 3);
  for (const entry of bad.modes.forbidden) {
    assert.equal(entry.ok, false, `${entry.id} should detect its forbidden pattern`);
    assert.ok(entry.findings.length >= 1);
  }
});

test('write mode validates repo identity and rejects symlink escapes', () => {
  const { root, peer } = makeFixtureRepos('dsh-bridge-sync-write-');
  writeText(root, 'lib/core/a.mjs', 'export const a = 1;\r\n');
  const manifest = fixtureManifest({
    exact: [{ id: 'a', source: 'lib/core/a.mjs', peer: 'dsh-plugin/lib/a.mjs' }],
  });

  const wrongPeer = makeDir('dsh-bridge-sync-wrong-');
  writeJson(wrongPeer, 'package.json', { name: 'not-the-peer' });
  assert.throws(
    () => writeBridgeSync({ repoRoot: root, peerRepo: wrongPeer, manifest }),
    (error) => error.code === 'REPO_IDENTITY_MISMATCH',
  );

  const outside = makeDir('dsh-bridge-sync-outside-');
  writeText(outside, 'lib/a.mjs', 'OUTSIDE\n');
  fs.mkdirSync(path.join(peer, 'dsh-plugin'), { recursive: true });
  const linkPath = path.join(peer, 'dsh-plugin', 'lib');
  let realSymlink = false;
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    const st = fs.lstatSync(linkPath);
    // Some Windows sandboxes silently downgrade a junction to a plain directory.
    realSymlink =
      st.isSymbolicLink() &&
      fs.realpathSync(linkPath) === fs.realpathSync(outside);
  } catch {
    realSymlink = false;
  }
  try {
    let fsOps;
    if (!realSymlink) {
      // Fall back to an injected lstat that presents the path component as a
      // symlink; the write path must still refuse it with SYMLINK_ESCAPE.
      try {
        fs.rmSync(linkPath, { recursive: true, force: true });
      } catch {
        /* ignore cleanup of downgraded junction directory */
      }
      const linkResolved = path.resolve(linkPath);
      fsOps = {
        lstatSync(candidate, options) {
          if (path.resolve(String(candidate)) === linkResolved) {
            return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
          }
          return fs.lstatSync(candidate, options);
        },
      };
    }
    assert.throws(
      () => writeBridgeSync({ repoRoot: root, peerRepo: peer, manifest, fsOps }),
      (error) => error.code === 'SYMLINK_ESCAPE',
    );
    assert.equal(fs.readFileSync(path.join(outside, 'lib', 'a.mjs'), 'utf8'), 'OUTSIDE\n');
  } finally {
    if (fs.existsSync(linkPath)) {
      try {
        fs.unlinkSync(linkPath);
      } catch {
        try {
          fs.rmdirSync(linkPath);
        } catch {
          fs.rmSync(linkPath, { recursive: true, force: true });
        }
      }
    }
  }

  const written = writeBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.deepEqual(written.written, ['dsh-plugin/lib/a.mjs']);
  assert.deepEqual(written.unchanged, []);
  assert.equal(fs.readFileSync(path.join(peer, 'dsh-plugin/lib/a.mjs'), 'utf8'), 'export const a = 1;\n');
  const second = writeBridgeSync({ repoRoot: root, peerRepo: peer, manifest });
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.unchanged, ['dsh-plugin/lib/a.mjs']);

  writeText(root, 'package.json', JSON.stringify({ name: 'wrong-source' }));
  assert.throws(
    () => writeBridgeSync({ repoRoot: root, peerRepo: peer, manifest }),
    (error) => error.code === 'REPO_IDENTITY_MISMATCH',
  );
});

test('CLI defaults to read-only check and accepts --peer / rejects conflicting flags', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.mode, 'check');
  assert.equal(defaults.peerRepo, undefined);
  assert.equal(parseCliArgs(['--check']).mode, 'check');
  assert.equal(parseCliArgs(['--peer', '../elsewhere']).peerRepo, '../elsewhere');
  assert.equal(parseCliArgs(['--peer=../elsewhere']).peerRepo, '../elsewhere');
  assert.equal(parseCliArgs(['--write']).mode, 'write');
  assert.equal(parseCliArgs(['--json', '--peer', '../x']).json, true);
  assert.throws(
    () => parseCliArgs(['--check', '--write']),
    (error) => error.code === 'INVALID_ARGS',
  );
  assert.throws(
    () => parseCliArgs(['--symlink-bypass']),
    (error) => error.code === 'INVALID_ARGS',
  );
  assert.throws(
    () => parseCliArgs(['--peer']),
    (error) => error.code === 'INVALID_ARGS',
  );
});

test('doctor builtin fast probe is healthy on this repo and fails closed on an empty root', () => {
  const healthy = checkBuiltinFastProbe();
  assert.equal(typeof healthy.detail, 'string');
  assert.match(healthy.detail, /builtin agy-fast v\d+\.\d+\.\d+ shell healthy/);
  assert.match(healthy.evidence, /vendor\/agy-fast/);
  assert.equal(REQUIRED_IDS.exact.includes('fast-mcp-entry'), true);

  const empty = makeDir('dsh-doctor-fast-empty-');
  assert.throws(
    () => checkBuiltinFastProbe({ repoRoot: empty }),
    /builtin fast files missing/,
  );
});
