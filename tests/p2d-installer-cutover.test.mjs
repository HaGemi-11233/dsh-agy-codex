/**
 * P2-D installer cutover contract.
 *
 * Every fixture lives inside `os.tmpdir()`: the simulated DSH home, the
 * simulated AGY home, both legacy repositories and the legacy plugin tree.
 * Nothing here ever reads or writes a real `~/.dsh` / `~/.gemini`.
 *
 * Coverage:
 *   1. `--dry-run`: zero disk writes and an accurate change plan;
 *   2. `--switch`: legacy deps and links removed, one `@local/dsh-agy-codex`
 *      junction/symlink mounted, AGY client synced, snapshot complete;
 *   3. re-run `--switch`: state unchanged, the initial snapshot is never
 *      overwritten;
 *   4. `--rollback-legacy`: profile bytes, legacy links and the old AGY tree
 *      restored exactly, unified link removed;
 *   5. the five `version` fields all read `0.101.2`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanupInstallerFixture } from './helpers/cleanup-installer-fixture.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install.mjs');
const AGY_SOURCE = path.join(REPO_ROOT, 'clients', 'agy-plugin');
const PLUGIN_SOURCE = path.join(REPO_ROOT, 'dsh-plugin');

const NEW_DEP = '@local/dsh-agy-codex';
const LEGACY_DEPS = ['@local/dsh-agy-bridge', '@local/dsh-codex-bridge'];

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

function pathKey(value) {
  const posix = toPosix(value);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
}

function makeDirLink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Map of relative path → file bytes (base64), for exact tree comparisons. */
function readTree(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else if (entry.isFile()) out.set(childRel, fs.readFileSync(childAbs).toString('base64'));
    }
  };
  walk(dir, '');
  return out;
}

function treeEntries(tree) {
  return [...tree.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function assertTreeEqual(actualDir, expectedMap, label) {
  assert.deepEqual(treeEntries(readTree(actualDir)), treeEntries(expectedMap), label);
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.DSH_BRIDGE_DSH_HOME;
  delete env.DSH_BRIDGE_AGY_HOME;
  delete env.DSH_BRIDGE_CODEX_HOME;
  delete env.DSH_BRIDGE_CODEX_CLIENT_DIR;
  delete env.DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR;
  env.CODEX_HOME = path.join(extra.DSH_BRIDGE_DSH_HOME, '.codex');
  return { ...env, ...extra };
}

function runCli(args, env) {
  const result = spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: cleanEnv(env),
    timeout: 180_000,
    windowsHide: true,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return {
    status: result.status,
    signal: result.signal,
    json,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

/* ------------------------------------------------------------------ *
 * Legacy fixture: two mounted bridges + an old AGY plugin tree
 * ------------------------------------------------------------------ */

function buildLegacyFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-cutover-p2d-'));
  const dsh = path.join(root, 'dsh');
  const agy = path.join(root, 'gemini');
  const profileDir = path.join(dsh, 'profiles', 'desktop');
  const profileFile = path.join(profileDir, 'package.json');

  const legacyAgyRepo = path.join(root, 'legacy', 'agy-bridge-plugin');
  const legacyCodexRepo = path.join(root, 'legacy', 'codex-bridge-plugin');
  writeFile(path.join(legacyAgyRepo, 'index.js'), 'export const legacy = "agy";\n');
  writeFile(path.join(legacyCodexRepo, 'index.js'), 'export const legacy = "codex";\n');

  const initialPackage = {
    name: 'desktop-profile',
    private: true,
    dependencies: {
      'left-pad': '^1.0.0',
      '@local/dsh-agy-bridge': `link:${toPosix(legacyAgyRepo)}`,
      '@local/dsh-codex-bridge': `link:${toPosix(legacyCodexRepo)}`,
    },
    dsh: {
      profile: {
        bundles: ['@local/dsh-agy-bridge', '@local/dsh-codex-bridge'],
      },
    },
    cordis: {
      plugins: ['@local/dsh-agy-bridge', '@local/dsh-codex-bridge'],
    },
  };
  const initialPackageBytes = Buffer.from(`${JSON.stringify(initialPackage, null, 2)}\n`, 'utf8');
  writeFile(profileFile, initialPackageBytes);

  const localNodeModules = path.join(profileDir, 'node_modules', '@local');
  makeDirLink(legacyAgyRepo, path.join(localNodeModules, 'dsh-agy-bridge'));
  makeDirLink(legacyCodexRepo, path.join(localNodeModules, 'dsh-codex-bridge'));

  const agyDest = path.join(agy, 'config', 'plugins', 'dsh-bridge');
  writeFile(
    path.join(agyDest, 'plugin.json'),
    `${JSON.stringify({ name: 'dsh-bridge', displayName: 'legacy dsh-bridge', version: '0.1.0' }, null, 2)}\n`,
  );
  writeFile(path.join(agyDest, 'mcp_config.json'), `${JSON.stringify({ mcpServers: { dsh: { command: 'node', args: ['legacy'] } } }, null, 2)}\n`);
  writeFile(path.join(agyDest, 'hooks.json'), `${JSON.stringify({ legacy: { PreToolUse: [] } }, null, 2)}\n`);
  writeFile(path.join(agyDest, 'ui', 'cli-sessions.html'), '<html><body>legacy panel</body></html>\n');
  writeFile(path.join(agyDest, 'rules', 'legacy-only.md'), 'legacy rules that only 0.1.0 shipped\n');
  writeFile(path.join(agyDest, 'bin', 'legacy.mjs'), 'process.exit(0);\n');
  const agyInitial = readTree(agyDest);

  return {
    root,
    dsh,
    agy,
    profileDir,
    profileFile,
    initialPackage,
    initialPackageBytes,
    legacyAgyRepo,
    legacyCodexRepo,
    agyDest,
    agyInitial,
  };
}

const fixture = buildLegacyFixture();
const env = { DSH_BRIDGE_DSH_HOME: fixture.dsh, DSH_BRIDGE_AGY_HOME: fixture.agy };
const unifiedLink = path.join(fixture.profileDir, 'node_modules', '@local', 'dsh-agy-codex');
const snapshotDir = path.join(fixture.dsh, 'backups', 'tri-cutover-latest');
const snapshotPackage = path.join(snapshotDir, 'profile-package.json');
const snapshotManifest = path.join(snapshotDir, 'manifest.json');

after(() => {
  cleanupInstallerFixture(fixture.root);
});

test('installer cleanup only unlinks the mounted plugin and rejects unrelated directories', () => {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-source-'));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-cutover-p2d-'));
  const marker = path.join(source, 'index.js');
  try {
    fs.writeFileSync(marker, 'untouched');
    makeDirLink(source, path.join(dest, 'node_modules', '@local', 'dsh-agy-codex'));
    assert.throws(() => cleanupInstallerFixture(source), /Unexpected/);
    cleanupInstallerFixture(dest);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'untouched');
  } finally {
    cleanupInstallerFixture(dest);
    fs.unlinkSync(marker);
    fs.rmdirSync(source);
  }
});

/* ------------------------------------------------------------------ *
 * 1. --dry-run writes nothing
 * ------------------------------------------------------------------ */

test('--dry-run reports the full plan without touching disk', () => {
  const run = runCli(['--dry-run', '--json'], env);
  assert.equal(run.status, 0, `dry-run must exit 0: ${run.stderr}`);
  assert.ok(run.json, `dry-run must emit JSON: ${run.stdout.slice(0, 500)}`);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.dryRun, true);
  assert.equal(run.json.writes, false);
  assert.equal(run.json.stateBefore, 'legacy');

  // Plan content: both legacy deps, the new mount and the AGY target.
  assert.deepEqual([...run.json.legacy.dependencies].sort(), [...LEGACY_DEPS].sort());
  assert.equal(run.json.plan.mount.name, NEW_DEP);
  assert.equal(samePath(run.json.plan.mount.target, PLUGIN_SOURCE), true);
  assert.equal(samePath(run.json.plan.agyPluginDir, fixture.agyDest), true);
  assert.equal(run.json.snapshot.wouldCreate, true);
  assert.ok(run.json.changes.length >= 2, `plan must list the changes: ${JSON.stringify(run.json.changes)}`);

  // Zero writes: profile bytes, AGY tree, snapshot dir, unified link.
  assert.deepEqual(fs.readFileSync(fixture.profileFile), fixture.initialPackageBytes);
  assert.equal(fs.existsSync(snapshotDir), false, 'dry-run must not create the snapshot');
  assert.equal(fs.existsSync(unifiedLink), false, 'dry-run must not create the unified link');
  assertTreeEqual(fixture.agyDest, fixture.agyInitial, 'dry-run must not touch the AGY plugin tree');
});

/* ------------------------------------------------------------------ *
 * 2. --switch performs the cutover
 * ------------------------------------------------------------------ */

test('--switch removes both legacy bridges, mounts the unified plugin and syncs AGY', () => {
  const run = runCli(['--switch', '--json', '--agy-mode=copy', '--profile=desktop'], env);
  assert.equal(run.status, 0, `switch must exit 0: ${run.stderr}`);
  assert.ok(run.json, `switch must emit JSON: ${run.stdout.slice(0, 500)}`);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.stateBefore, 'legacy');
  assert.equal(run.json.stateAfter, 'switched');
  assert.equal(run.json.profile.name, 'desktop');

  // Profile dependency table: legacy gone, unified present, unrelated kept.
  const pkg = JSON.parse(fs.readFileSync(fixture.profileFile, 'utf8'));
  for (const legacy of LEGACY_DEPS) assert.equal(pkg.dependencies[legacy], undefined, `${legacy} must be removed`);
  assert.match(pkg.dependencies[NEW_DEP], /^link:/, 'the unified dependency must be a link: spec');
  assert.equal(samePath(pkg.dependencies[NEW_DEP].slice('link:'.length), PLUGIN_SOURCE), true);
  assert.equal(pkg.dependencies['left-pad'], '^1.0.0', 'unrelated dependencies must survive');
  assert.deepEqual(pkg.dsh.profile.bundles, [NEW_DEP], 'profile bundles must collapse to the unified dep');
  assert.deepEqual(pkg.cordis.plugins, [NEW_DEP], 'cordis plugins must collapse to the unified dep');

  // The mounted link resolves to this repository's dsh-plugin.
  assert.equal(fs.existsSync(unifiedLink), true, 'unified link must exist');
  assert.equal(fs.lstatSync(unifiedLink).isSymbolicLink(), true, 'unified mount must be a junction/symlink');
  assert.equal(samePath(fs.realpathSync(unifiedLink), fs.realpathSync(PLUGIN_SOURCE)), true);
  for (const legacy of LEGACY_DEPS) {
    assert.equal(fs.existsSync(path.join(fixture.profileDir, 'node_modules', '@local', legacy.split('/')[1])), false);
  }

  // AGY client tree now mirrors clients/agy-plugin byte-for-byte.
  assertTreeEqual(fixture.agyDest, readTree(AGY_SOURCE), 'AGY plugin tree must equal clients/agy-plugin');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.agyDest, 'plugin.json'), 'utf8')).version, '0.101.2');
  assert.equal(fs.existsSync(path.join(fixture.agyDest, 'rules', 'legacy-only.md')), false, 'stale 0.1.0 files must be pruned');

  // Snapshot: profile bytes + manifest + legacy AGY tree + legacy link targets.
  assert.equal(fs.existsSync(snapshotManifest), true, 'snapshot manifest must exist');
  assert.deepEqual(fs.readFileSync(snapshotPackage), fixture.initialPackageBytes, 'snapshot must preserve the original bytes');
  assertTreeEqual(path.join(snapshotDir, 'agy-plugins-dsh-bridge'), fixture.agyInitial, 'snapshot must preserve the legacy AGY tree');

  const manifest = JSON.parse(fs.readFileSync(snapshotManifest, 'utf8'));
  assert.equal(manifest.complete, true);
  assert.equal(manifest.profile.name, 'desktop');
  assert.equal(samePath(manifest.profile.packageFile, fixture.profileFile), true);
  assert.equal(manifest.agy.kind, 'directory');
  for (const [name, target] of [
    ['@local/dsh-agy-bridge', fixture.legacyAgyRepo],
    ['@local/dsh-codex-bridge', fixture.legacyCodexRepo],
  ]) {
    const recorded = manifest.legacyDeps.find((entry) => entry.name === name);
    assert.ok(recorded, `manifest must record ${name}`);
    assert.equal(recorded.kind, 'symlink');
    assert.equal(recorded.target, target);
    assert.equal(samePath(recorded.realpath, fs.realpathSync(target)), true);
  }

  // Legacy link paths recorded exactly where they lived.
  assert.equal(samePath(manifest.legacyDeps[0].linkPath, path.join(fixture.profileDir, 'node_modules', '@local', 'dsh-agy-bridge')), true);
});

/* ------------------------------------------------------------------ *
 * 3. Idempotent re-run
 * ------------------------------------------------------------------ */

test('a second --switch is a no-op and never overwrites the initial snapshot', () => {
  const profileBefore = fs.readFileSync(fixture.profileFile);
  const snapshotBefore = fs.readFileSync(snapshotPackage);
  const manifestBefore = fs.readFileSync(snapshotManifest);
  const manifestHash = sha256File(snapshotManifest);

  const run = runCli(['--switch', '--json', '--profile=desktop'], env);
  assert.equal(run.status, 0, `idempotent switch must exit 0: ${run.stderr}`);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.stateBefore, 'switched');
  assert.equal(run.json.stateAfter, 'switched');
  assert.equal(run.json.snapshot.preserved, true, 'the initial snapshot must be preserved');
  assert.equal(run.json.snapshot.created, false);
  assert.deepEqual(run.json.changes, [], 'a converged profile needs no changes');
  assert.equal(run.json.link.status, 'unchanged');
  assert.equal(run.json.writes, false, 'the re-run must report a pure no-op');

  assert.deepEqual(fs.readFileSync(fixture.profileFile), profileBefore, 'package.json must stay byte-identical');
  assert.deepEqual(fs.readFileSync(snapshotPackage), snapshotBefore, 'snapshot bytes must stay identical');
  assert.deepEqual(fs.readFileSync(snapshotManifest), manifestBefore, 'snapshot manifest must stay identical');
  assert.equal(sha256File(snapshotManifest), manifestHash, 'manifest must not be rewritten');
  assertTreeEqual(fixture.agyDest, readTree(AGY_SOURCE), 'AGY tree must stay in sync');
});

/* ------------------------------------------------------------------ *
 * 4. --rollback-legacy restores the legacy state exactly
 * ------------------------------------------------------------------ */

test('--rollback-legacy restores bytes, links and the legacy AGY tree', () => {
  const run = runCli(['--rollback-legacy', '--json'], env);
  assert.equal(run.status, 0, `rollback must exit 0: ${run.stderr}`);
  assert.ok(run.json, `rollback must emit JSON: ${run.stdout.slice(0, 500)}`);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.restored.packageFile.byteExact, true);

  // package.json restored byte-for-byte, including legacy deps and mount lists.
  assert.deepEqual(fs.readFileSync(fixture.profileFile), fixture.initialPackageBytes, 'profile bytes must be restored exactly');
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture.profileFile, 'utf8')), fixture.initialPackage);

  // Unified link removed; both legacy junctions/symlinks are back on their targets.
  assert.equal(fs.existsSync(unifiedLink), false, 'the unified link must be removed');
  for (const [name, target] of [
    ['dsh-agy-bridge', fixture.legacyAgyRepo],
    ['dsh-codex-bridge', fixture.legacyCodexRepo],
  ]) {
    const linkPath = path.join(fixture.profileDir, 'node_modules', '@local', name);
    assert.equal(fs.existsSync(linkPath), true, `${name} must be restored`);
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, `${name} must be restored as a link`);
    assert.equal(samePath(fs.realpathSync(linkPath), fs.realpathSync(target)), true, `${name} target mismatch`);
  }

  // AGY plugin tree restored byte-for-byte, including the 0.1.0-only files.
  assertTreeEqual(fixture.agyDest, fixture.agyInitial, 'legacy AGY tree must be restored exactly');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.agyDest, 'plugin.json'), 'utf8')).version, '0.1.0');
  assert.equal(fs.existsSync(path.join(fixture.agyDest, 'rules', 'legacy-only.md')), true);

  // The snapshot stays on disk for audit / repeated rollback.
  assert.equal(fs.existsSync(snapshotManifest), true, 'rollback must keep the snapshot');
});

/* ------------------------------------------------------------------ *
 * 5. Four-way version alignment
 * ------------------------------------------------------------------ */

test('Doctor reports the version it actually checked', async () => {
  const { CHECKS } = await import('../scripts/doctor.mjs');
  const [, , check] = CHECKS.find(([id]) => id === 'zero-dependencies');
  const { version } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok((await check()).detail.endsWith(` at ${version}`));
});

test('root, plugin, AGY client and Codex client all declare 0.101.2', () => {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  const manifests = {
    root: read('package.json'),
    plugin: read(path.join('dsh-plugin', 'package.json')),
    agyClient: read(path.join('clients', 'agy-plugin', 'plugin.json')),
    codexClient: read(path.join('clients', 'codex-plugin', '.codex-plugin', 'plugin.json')),
  };
  for (const [label, pkg] of Object.entries(manifests)) {
    assert.equal(pkg.version, '0.101.2', `${label} version must be 0.101.2`);
  }
  assert.equal(new Set(Object.values(manifests).map((pkg) => pkg.version)).size, 1, 'all four manifests must agree');

  const root = manifests.root;
  const testScript = root.scripts && root.scripts.test ? root.scripts.test : '';
  assert.match(testScript, /p2d-installer-cutover\.test\.mjs/, 'npm test must include the p2d suite');
  assert.equal(root.scripts.doctor, 'node scripts/doctor.mjs');
  assert.equal(root.scripts.gate, 'node scripts/gate-and-sync.mjs');
  assert.equal(root.scripts['install:dry-run'], 'node scripts/install.mjs --dry-run');
});

test('upgrade preview and apply reject the same mixed profile or occupied target before writing', (t) => {
  for (const kind of ['mixed', 'occupied']) {
    const f = buildLegacyFixture();
    t.after(() => cleanupInstallerFixture(f.root));
    const codex = path.join(f.root, 'codex');
    const env = cleanEnv({ DSH_BRIDGE_DSH_HOME: f.dsh, DSH_BRIDGE_AGY_HOME: f.agy, CODEX_HOME: codex });
    const target = path.join(f.profileDir, 'node_modules', '@local', 'dsh-agy-codex');
    if (kind === 'mixed') {
      f.initialPackage.dependencies['@local/dsh-agy-codex'] = 'link:./other';
      writeFile(f.profileFile, JSON.stringify(f.initialPackage));
    } else {
      // A legacy link alone makes detectState report mixed. Isolate the target conflict.
      for (const name of ['dsh-agy-bridge', 'dsh-codex-bridge']) {
        fs.unlinkSync(path.join(f.profileDir, 'node_modules', '@local', name));
      }
      writeFile(f.profileFile, '{}');
      writeFile(path.join(target, 'keep'), 'original');
    }
    const original = fs.readFileSync(f.profileFile);
    for (const flags of [['--dry-run'], []]) {
      const result = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'upgrade.mjs'), ...flags],
        { env, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, kind === 'mixed' ? /Mixed legacy/ : /target conflict/);
      assert.deepEqual(fs.readFileSync(f.profileFile), original);
      assert.equal(fs.existsSync(path.join(f.dsh, 'backups')), false);
      assert.equal(fs.existsSync(codex), false);
      if (kind === 'occupied') assert.equal(fs.readFileSync(path.join(target, 'keep'), 'utf8'), 'original');
    }
  }
});

test('upgrade selects the only bridge profile, refreshes independently and restores physical legacy directories', t => {
  const f = buildLegacyFixture();
  t.after(() => cleanupInstallerFixture(f.root));
  const codex = path.join(f.root,'codex');
  const cache = path.join(codex,'plugins','cache','dsh-agy-codex-local','dsh-agy-codex','0.101.2');
  fs.cpSync(path.join(REPO_ROOT,'clients','codex-plugin'),cache,{recursive:true});
  const home = {DSH_BRIDGE_DSH_HOME:f.dsh,DSH_BRIDGE_AGY_HOME:f.agy,CODEX_HOME:codex};
  const upgrade = (...args) => {
    const r = spawnSync(process.execPath,[path.join(REPO_ROOT,'scripts','upgrade.mjs'),...args],
      {env:cleanEnv(home),encoding:'utf8',windowsHide:true});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const physical = path.join(f.profileDir,'node_modules','@local','dsh-agy-bridge');
  fs.unlinkSync(physical);
  writeFile(path.join(physical,'legacy.txt'),'original');
  writeFile(path.join(f.dsh,'profiles','web','package.json'),'{}');
  assert.equal(upgrade('--dry-run').action,'switch');
  assert.equal(fs.existsSync(path.join(f.dsh,'backups')),false);
  assert.equal(upgrade().verified,true);
  const file = path.join(f.agyDest,'bin','tri-agy-mcp.mjs');
  writeFile(file,'old');
  const cachedFile = path.join(cache,'bin','tri-codex-mcp.mjs');
  writeFile(cachedFile,'old codex');
  const update = upgrade();
  assert.equal(update.action,'refresh');
  assert.equal(fs.readFileSync(path.join(update.backup,'codex','bin','tri-codex-mcp.mjs'),'utf8'),'old codex');
  assert.equal(sha256File(cachedFile),sha256File(path.join(REPO_ROOT,'clients','codex-plugin','bin','tri-codex-mcp.mjs')));
  assert.equal(fs.readFileSync(path.join(update.backup,'agy','bin','tri-agy-mcp.mjs'),'utf8'),'old');
  assert.equal(upgrade().backup,undefined);
  assert.notEqual(runCli(['--rollback-legacy','--profile=web','--json'],home).status,0);
  assert.equal(runCli(['--rollback-legacy','--profile=desktop','--json'],home).status,0);
  assert.equal(fs.readFileSync(path.join(physical,'legacy.txt'),'utf8'),'original');
  assert.deepEqual(fs.readFileSync(f.profileFile),f.initialPackageBytes);
});

test('failed first switch restores legacy links and removes the new mount',t=>{
  const f = buildLegacyFixture();
  t.after(() => cleanupInstallerFixture(f.root));
  fs.renameSync(f.agyDest,f.agyDest+'-old');
  writeFile(f.agyDest,'occupied');
  const r = runCli(['--switch','--json','--profile=desktop'],{
    DSH_BRIDGE_DSH_HOME:f.dsh,DSH_BRIDGE_AGY_HOME:f.agy,
  });
  assert.equal(r.json.ok,false);
  assert.equal(r.json.recovered,true);
  assert.equal(fs.existsSync(path.join(f.profileDir,'node_modules','@local','dsh-agy-codex')),false);
  assert.deepEqual(fs.readFileSync(f.profileFile),f.initialPackageBytes);
  assert.equal(fs.readFileSync(f.agyDest,'utf8'),'occupied');
});

/* ------------------------------------------------------------------ *
 * 6. P0-2 installed-client drift detection
 * ------------------------------------------------------------------ */

test('installed thin-client drift compares key files byte-for-byte', async () => {
  const { checkInstalledClientDrift } = await import('../scripts/lib/tri-install.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-drift-'));
  const agyInstalled = path.join(root, 'agy-installed');
  const codexInstalled = path.join(root, 'codex-installed');
  fs.cpSync(path.join(REPO_ROOT, 'clients', 'agy-plugin'), agyInstalled, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'clients', 'codex-plugin'), codexInstalled, { recursive: true });

  try {
    // Identical bytes on both sides: 8 AGY + 7 Codex key files, nothing drifted.
    const clean = checkInstalledClientDrift({
      repoRoot: REPO_ROOT,
      agyTargetDir: agyInstalled,
      codexTargetDir: codexInstalled,
    });
    assert.equal(clean.ok, true, JSON.stringify(clean.drifted));
    assert.deepEqual(clean.drifted, []);
    assert.equal(clean.checkedCount, 15);
    assert.deepEqual(clean.skipped, []);

    // Flip exactly one byte inside one installed key file -> one precise drift entry.
    const target = path.join(agyInstalled, 'rules', 'AGENTS.md');
    const bytes = fs.readFileSync(target);
    assert.equal(bytes[0], 0x23, 'AGENTS.md starts with "#"'); // '#'
    bytes[0] = 0x21; // '!'
    fs.writeFileSync(target, bytes);

    const drifted = checkInstalledClientDrift({
      repoRoot: REPO_ROOT,
      agyTargetDir: agyInstalled,
      codexTargetDir: codexInstalled,
    });
    assert.equal(drifted.ok, false);
    assert.equal(drifted.drifted.length, 1);
    const [entry] = drifted.drifted;
    assert.equal(entry.side, 'agy');
    assert.equal(entry.relPath, 'rules/AGENTS.md');
    assert.equal(entry.installedPath, target);
    assert.equal(entry.reason, 'content-mismatch');
    assert.match(entry.repoSha, /^[0-9a-f]{64}$/);
    assert.match(entry.installedSha, /^[0-9a-f]{64}$/);
    assert.notEqual(entry.repoSha, entry.installedSha);

    // An absent install is skipped, never failed (CI / throwaway machines).
    const absent = checkInstalledClientDrift({
      repoRoot: REPO_ROOT,
      agyTargetDir: path.join(root, 'no-agy'),
      codexTargetDir: path.join(root, 'no-codex'),
    });
    assert.equal(absent.ok, true);
    assert.equal(absent.checkedCount, 0);
    assert.deepEqual(absent.drifted, []);
    assert.deepEqual(absent.skipped.map((item) => item.side).sort(), ['agy', 'codex']);

    // A key file missing from an existing install is drift, not a skip.
    fs.rmSync(path.join(codexInstalled, 'bin', 'lib', 'wait-timeout.mjs'));
    const missingFile = checkInstalledClientDrift({
      repoRoot: REPO_ROOT,
      agyTargetDir: path.join(root, 'no-agy'),
      codexTargetDir: codexInstalled,
    });
    assert.equal(missingFile.ok, false);
    assert.equal(missingFile.drifted.length, 1);
    assert.equal(missingFile.drifted[0].side, 'codex');
    assert.equal(missingFile.drifted[0].relPath, 'bin/lib/wait-timeout.mjs');
    assert.equal(missingFile.drifted[0].installedSha, null);
    assert.equal(missingFile.drifted[0].reason, 'installed-missing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
