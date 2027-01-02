/**
 * v0.101.2 版本迁移与默认 auto transport 契约测试。
 *
 * 纯 `node:test` + `node:assert/strict`，不启动子进程。
 * 覆盖：
 *   1. 五处版本锁统一为 0.101.2，vendor/agy-fast 保持独立上游 0.3.4；
 *   2. tri-install / doctor / upgrade 不再硬编码旧版本号；
 *   3. 隔离临时 $HOME 下模拟 0.6.0 -> 0.101.2 双插件缓存激活并保留旧缓存；
 *   4. CodexDriver 默认 transport 为 auto，环境变量 exec 一键回退。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { withIsolatedHome } from './helpers/isolated-home.mjs';
import {
  BRIDGE_VERSION,
  CODEX_CLIENT_MARKET,
  CODEX_CLIENT_NAME,
  CODEX_ECONOMY_CLIENT_NAME,
  codexClientCacheDir,
  codexEconomyCacheDir,
  readBridgeVersions,
  readRepoVersion,
  syncCodexPlugins,
  verifyCodexPluginCaches,
} from '../scripts/lib/tri-install.mjs';
import {
  AppServerTransport,
  CodexDriver,
  ExecTransport,
} from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERSION = '0.101.2';
const LEGACY_VERSION = '0.6.0';
const VERSION_LOCK_FILES = Object.freeze([
  'package.json',
  'dsh-plugin/package.json',
  'clients/agy-plugin/plugin.json',
  'clients/codex-plugin/.codex-plugin/plugin.json',
  'clients/codex-economy-plugin/.codex-plugin/plugin.json',
]);

function readUtf8(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, ...rel.split('/')), 'utf8');
}

test('v0.101.2 五处版本锁统一，vendor/agy-fast 保持独立上游 0.3.4', () => {
  assert.equal(VERSION_LOCK_FILES.length, 5);
  for (const rel of VERSION_LOCK_FILES) {
    const parsed = JSON.parse(readUtf8(rel));
    assert.equal(parsed.version, VERSION, `${rel} 必须声明 ${VERSION}`);
  }

  const rootPkg = JSON.parse(readUtf8('package.json'));
  const pluginPkg = JSON.parse(readUtf8('dsh-plugin/package.json'));
  for (const [label, pkg] of [
    ['root', rootPkg],
    ['dsh-plugin', pluginPkg],
  ]) {
    for (const key of ['dependencies', 'devDependencies']) {
      assert.equal(pkg[key], undefined, `${label} 不得声明 ${key}`);
    }
  }

  assert.equal(readRepoVersion(), VERSION);
  assert.equal(BRIDGE_VERSION, VERSION);
  const versions = readBridgeVersions();
  assert.equal(versions.expected, VERSION);
  assert.equal(versions.aligned, true, JSON.stringify(versions));

  const vendor = readUtf8('clients/agy-plugin/bin/vendor/agy-fast/mcp-server.mjs');
  assert.match(vendor, /var SERVER_VERSION = "0\.3\.4";/);
  assert.equal(vendor.includes(`"${VERSION}"`), false, 'vendor/agy-fast 不得被主仓版本覆盖');
});

test('tri-install、doctor 与 upgrade 不再硬编码旧版本号', () => {
  const triInstall = readUtf8('scripts/lib/tri-install.mjs');
  assert.equal(triInstall.includes(LEGACY_VERSION), false, 'tri-install 仍含旧版本号');
  assert.match(triInstall, /export function readRepoVersion\(\)/);
  assert.match(triInstall, /export const BRIDGE_VERSION = readRepoVersion\(\);/);
  assert.match(triInstall, /verifyCodexPluginCaches/);

  const doctor = readUtf8('scripts/doctor.mjs');
  assert.equal(doctor.includes(LEGACY_VERSION), false, 'doctor 仍含旧版本号');
  assert.equal(
    /const\s+(?:DOCTOR_VERSION|BRIDGE_VERSION)\s*=\s*['"]/.test(doctor),
    false,
    'doctor 不得保留硬编码版本常量',
  );
  assert.match(doctor, /const DOCTOR_VERSION = BRIDGE_VERSION;/);

  const upgrade = readUtf8('scripts/upgrade.mjs');
  assert.equal(upgrade.includes(LEGACY_VERSION), false, 'upgrade 仍含旧版本号');
  assert.match(upgrade, /BRIDGE_VERSION/);

  const appServer = readUtf8('dsh-plugin/lib/drivers/codex/app-server-transport.mjs');
  assert.equal(appServer.includes(`'${LEGACY_VERSION}'`), false, 'app-server 仍硬编码旧版本');
  assert.match(appServer, /readClientVersion\(\)/);

  const agyMcp = readUtf8('clients/agy-plugin/bin/tri-agy-mcp.mjs');
  assert.equal(agyMcp.includes(`'${LEGACY_VERSION}'`), false, 'tri-agy-mcp 仍硬编码旧版本');
  assert.match(agyMcp, /readClientVersion\(\)/);

  const codexMcp = readUtf8('clients/codex-plugin/bin/tri-codex-mcp.mjs');
  assert.equal(codexMcp.includes(`'${LEGACY_VERSION}'`), false, 'tri-codex-mcp 仍硬编码旧版本');
  assert.match(codexMcp, /readServerVersion\(\)/);
});

test('隔离 HOME 下模拟 0.6.0 -> 0.101.2 双插件缓存激活并保留旧缓存', async () => {
  await withIsolatedHome(async (sandbox) => {
    const cacheRoot = path.join(sandbox.codexHome, 'plugins', 'cache', CODEX_CLIENT_MARKET);
    const oldClient = codexClientCacheDir({ version: LEGACY_VERSION });
    const oldEconomy = codexEconomyCacheDir({ version: LEGACY_VERSION });
    assert.equal(oldClient, path.join(cacheRoot, CODEX_CLIENT_NAME, LEGACY_VERSION));
    assert.equal(oldEconomy, path.join(cacheRoot, CODEX_ECONOMY_CLIENT_NAME, LEGACY_VERSION));

    for (const [dir, name] of [
      [oldClient, CODEX_CLIENT_NAME],
      [oldEconomy, CODEX_ECONOMY_CLIENT_NAME],
    ]) {
      fs.mkdirSync(path.join(dir, '.codex-plugin'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.codex-plugin', 'plugin.json'),
        `${JSON.stringify({ name, version: LEGACY_VERSION }, null, 2)}\n`,
      );
      fs.writeFileSync(path.join(dir, 'legacy-marker.txt'), `legacy ${LEGACY_VERSION}\n`);
    }

    const synced = syncCodexPlugins();
    assert.equal(synced.ok, true, synced.error);

    const newClient = codexClientCacheDir();
    const newEconomy = codexEconomyCacheDir();
    assert.equal(newClient, path.join(cacheRoot, CODEX_CLIENT_NAME, VERSION));
    assert.equal(newEconomy, path.join(cacheRoot, CODEX_ECONOMY_CLIENT_NAME, VERSION));
    assert.equal(fs.existsSync(path.join(newClient, '.codex-plugin', 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(newEconomy, '.codex-plugin', 'plugin.json')), true);

    const active = verifyCodexPluginCaches();
    assert.equal(active.ok, true, JSON.stringify(active.checks));
    assert.equal(active.version, VERSION);

    for (const [dir, name] of [
      [oldClient, CODEX_CLIENT_NAME],
      [oldEconomy, CODEX_ECONOMY_CLIENT_NAME],
    ]) {
      assert.equal(fs.existsSync(path.join(dir, 'legacy-marker.txt')), true, '旧缓存必须保留');
      assert.equal(
        fs.readFileSync(path.join(dir, 'legacy-marker.txt'), 'utf8'),
        `legacy ${LEGACY_VERSION}\n`,
      );
      const manifest = JSON.parse(
        fs.readFileSync(path.join(dir, '.codex-plugin', 'plugin.json'), 'utf8'),
      );
      assert.equal(manifest.name, name);
      assert.equal(manifest.version, LEGACY_VERSION);
    }

    const rollbackTargets = verifyCodexPluginCaches({ version: LEGACY_VERSION });
    assert.equal(rollbackTargets.ok, true, JSON.stringify(rollbackTargets.checks));
  });
});

test('CodexDriver 默认 transport 为 auto，环境变量 exec 一键回退', async () => {
  const previous = process.env.DSH_BRIDGE_CODEX_TRANSPORT;
  try {
    delete process.env.DSH_BRIDGE_CODEX_TRANSPORT;
    const autoDriver = new CodexDriver({
      allowedWorkspaces: [],
      probeFn: () => ({ available: false, provider: 'codex', reason: 'TEST' }),
    });
    assert.equal(autoDriver.transportMode, 'auto');
    assert.ok(autoDriver.transport instanceof AppServerTransport);
    assert.ok(autoDriver.fallbackTransport instanceof ExecTransport);
    await autoDriver.close();

    process.env.DSH_BRIDGE_CODEX_TRANSPORT = 'exec';
    const execDriver = new CodexDriver({
      allowedWorkspaces: [],
      probeFn: () => ({ available: false, provider: 'codex', reason: 'TEST' }),
    });
    assert.equal(execDriver.transportMode, 'exec');
    assert.ok(execDriver.transport instanceof ExecTransport);
    await execDriver.close();
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_CODEX_TRANSPORT;
    else process.env.DSH_BRIDGE_CODEX_TRANSPORT = previous;
  }
});
