/**
 * P2-C: doctor permission-conflict one-click diagnosis + L0/L1/L2 capability
 * health matrix (three-client repo with Codex checks).
 *
 * Pure node:test + node:assert/strict, no child_process. Every fixture uses
 * fs.mkdtempSync() and isolates DSH_BRIDGE_AGY_HOME, DSH_BRIDGE_DSH_HOME,
 * CODEX_HOME and DSH_BRIDGE_HEALTH_FILE; the real user home is never used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  inspectPermissionConflicts,
  buildCapabilityHealthMatrix,
  runDoctor,
} from '../scripts/doctor.mjs';
import { listAgyAutoAllowTools } from '../dsh-plugin/lib/core/tool-catalog.mjs';
import { codexClientCacheDir } from '../scripts/lib/tri-install.mjs';

const ENV_KEYS = [
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_HEALTH_FILE',
  'CODEX_HOME',
  'DSH_BRIDGE_HOME',
  'HOME',
  'USERPROFILE',
  'DSH_BRIDGE_CODEX_CLIENT_DIR',
  'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
];

function createIsolatedEnv(t, prefix = 'p2c-doctor-codex-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = new Map();
  for (const key of ENV_KEYS) previous.set(key, process.env[key]);
  t.after(() => {
    for (const key of ENV_KEYS) {
      const old = previous.get(key);
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home');
  const agyHome = path.join(root, 'agy');
  const dshHome = path.join(root, 'dsh');
  const codexHome = path.join(root, 'codex');
  const healthFile = path.join(root, 'health', 'bridge-health.json');
  for (const dir of [home, agyHome, dshHome, codexHome, path.dirname(healthFile)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  process.env.DSH_BRIDGE_AGY_HOME = agyHome;
  process.env.DSH_BRIDGE_DSH_HOME = dshHome;
  process.env.CODEX_HOME = codexHome;
  process.env.DSH_BRIDGE_HEALTH_FILE = healthFile;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.DSH_BRIDGE_HOME;
  delete process.env.DSH_BRIDGE_CODEX_CLIENT_DIR;
  delete process.env.DSH_BRIDGE_IMPORT_CODEX_TRUSTED;
  return {
    root,
    home,
    agyHome,
    dshHome,
    codexHome,
    healthFile,
    paths: {
      desktop: path.join(agyHome, 'config', 'config.json'),
      cli: path.join(agyHome, 'antigravity-cli', 'settings.json'),
    },
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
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

test('inspectPermissionConflicts 检出宽泛规则、dsh_exec 误放行与缺失安全工具', (t) => {
  const env = createIsolatedEnv(t);
  const allAuto = listAgyAutoAllowTools();
  assert.ok(allAuto.includes('dsh_exec_status'), 'tool catalog must auto-allow dsh_exec_status');
  const missingOnly = allAuto.filter((name) => name !== 'dsh_exec_status');
  const exactWithoutStatus = missingOnly.map((name) => `mcp(dsh-bridge_dsh/${name})`);
  writeJson(env.paths.desktop, {
    userSettings: {
      globalPermissionGrants: {
        allow: [
          'command(*)',
          'read_file(*)',
          'read_url(*)',
          'mcp(*)',
          'mcp(dsh-bridge_dsh/*)',
          'mcp(dsh-bridge_dsh/dsh_exec)',
          ...exactWithoutStatus,
          'command(git status)',
        ],
        deny: [],
      },
    },
  });
  writeJson(env.paths.cli, {
    permissions: { allow: exactWithoutStatus.slice(), deny: [] },
  });

  const result = inspectPermissionConflicts();
  assert.equal(result.ok, false);
  assert.equal(result.agyHome, env.agyHome);
  assert.equal(result.files.length, 2);
  assert.ok(result.files.every((entry) => entry.exists));
  for (const conflict of result.conflicts) {
    assert.equal(typeof conflict.code, 'string');
    assert.equal(typeof conflict.severity, 'string');
    assert.equal(typeof conflict.file, 'string');
    assert.equal(typeof conflict.detail, 'string');
    assert.equal(typeof conflict.fixHint, 'string');
    assert.ok(conflict.detail.length > 0);
    assert.ok(conflict.fixHint.length > 0);
  }

  const desktopConflicts = result.conflicts.filter((conflict) => conflict.file === env.paths.desktop);
  for (const rule of ['command(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)', 'mcp(dsh-bridge_dsh/*)']) {
    assert.ok(
      desktopConflicts.some((conflict) => conflict.code === 'WIDE_ALLOW_RULE' && conflict.rule === rule),
      `应检出宽泛规则 ${rule}`,
    );
  }
  assert.ok(
    desktopConflicts.some(
      (conflict) => conflict.code === 'DSH_EXEC_AUTO_ALLOW'
        && conflict.severity === 'critical'
        && conflict.tool === 'dsh_exec',
    ),
    '应检出 dsh_exec 误放行（critical）',
  );
  assert.ok(
    desktopConflicts.some(
      (conflict) => conflict.code === 'MISSING_EXACT_AUTO_ALLOW' && conflict.tool === 'dsh_exec_status',
    ),
    '应检出缺失 dsh_exec_status 导致的重复弹窗',
  );
  assert.equal(
    desktopConflicts.some((conflict) => conflict.code === 'WIDE_ALLOW_RULE' && conflict.rule === 'mcp(dsh-bridge_dsh/dsh_exec)'),
    false,
  );

  const cliConflicts = result.conflicts.filter((conflict) => conflict.file === env.paths.cli);
  assert.ok(
    cliConflicts.some(
      (conflict) => conflict.code === 'MISSING_EXACT_AUTO_ALLOW' && conflict.tool === 'dsh_exec_status',
    ),
  );
  assert.equal(cliConflicts.some((conflict) => conflict.code === 'DSH_EXEC_AUTO_ALLOW'), false);
  assert.equal(cliConflicts.some((conflict) => conflict.code === 'WIDE_ALLOW_RULE'), false);
  assert.ok(result.summary.critical >= 1);
  assert.match(result.fixCommand, /apply-global-permissions\.mjs --acknowledge/);
  assert.ok(result.fixCommands.includes('node scripts/apply-global-permissions.mjs --acknowledge'));
});

test('inspectPermissionConflicts 对精确配置零冲突并保留干净的审批状态', (t) => {
  const env = createIsolatedEnv(t);
  assert.equal(typeof runDoctor, 'function');
  const exact = listAgyAutoAllowTools().map((name) => `mcp(dsh-bridge_dsh/${name})`);
  writeJson(env.paths.desktop, {
    userSettings: {
      globalPermissionGrants: { allow: [...exact, 'command(git status)'], deny: [] },
    },
  });
  writeJson(env.paths.cli, {
    permissions: {
      allow: exact.map((rule) => rule.replace('dsh-bridge_dsh', 'dsh-agy-bridge_dsh')),
      deny: [],
    },
  });

  const result = inspectPermissionConflicts();
  assert.equal(result.ok, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.summary.total, 0);
  assert.equal(result.fixCommand, '');
  assert.deepEqual(result.fixCommands, []);
  assert.equal(result.codex.ok, true);
  assert.deepEqual(result.codex.conflicts, []);
  assert.equal(result.codex.d3.enabled, true);
  assert.equal(result.importCodexTrusted.enabled, true);
  assert.ok(result.codex.autoAllowTools.includes('dsh_exec_status'));
});

test('buildCapabilityHealthMatrix 覆盖缺失/损坏/过期/新鲜降级/全就绪', (t) => {
  const env = createIsolatedEnv(t);
  const now = Date.parse('2026-12-29T04:00:00.000Z');

  // 1) 缺失快照 -> offline
  let matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'offline');
  assert.equal(matrix.exists, false);
  assert.equal(matrix.ok, false);
  assert.equal(matrix.fresh, false);
  assert.equal(matrix.tiers.L0.capabilities.Transport.status, 'offline');
  assert.equal(matrix.tiers.L1.status, 'offline');
  assert.equal(matrix.L2.SQLite.status, 'offline');
  assert.ok(matrix.reason.length > 0);
  assert.ok(matrix.fixHint.length > 0);
  assert.equal(matrix.summary.offline, 13);

  // 2) 损坏快照 -> unknown
  fs.writeFileSync(env.healthFile, '{not-json', 'utf8');
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'unknown');
  assert.equal(matrix.exists, true);
  assert.equal(matrix.valid, false);
  assert.equal(matrix.tiers.L0.capabilities.Auth.status, 'unknown');
  assert.equal(matrix.tiers.L1.status, 'unknown');
  assert.ok(matrix.reason.includes('损坏'));

  // 3) 过期快照 -> stale
  writeJson(env.healthFile, {
    reachable: true,
    authenticated: true,
    expiresAt: now - 1000,
    capabilities: readyCapabilities(),
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'stale');
  assert.equal(matrix.fresh, false);
  assert.equal(matrix.tiers.L0.status, 'stale');
  assert.equal(matrix.tiers.L2.capabilities.UI.status, 'stale');
  assert.ok(matrix.reason.includes('过期'));

  // 4) 新鲜但降级 -> L0 ok / L1 degraded / L2 ok（别名映射）
  const degraded = readyCapabilities();
  degraded.L1.Drivers = {
    status: 'degraded',
    consecutiveFailures: 2,
    lastError: 'upstream timeout',
  };
  writeJson(env.healthFile, {
    reachable: true,
    authenticated: true,
    bootId: 'boot-degraded',
    expiresAt: now + 30_000,
    capabilities: degraded,
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'degraded');
  assert.equal(matrix.fresh, true);
  assert.equal(matrix.valid, true);
  assert.equal(matrix.tiers.L0.status, 'ok');
  assert.equal(matrix.tiers.L1.status, 'degraded');
  assert.equal(matrix.tiers.L2.status, 'ok');
  assert.equal(matrix.tiers.L1.capabilities.Drivers.status, 'degraded');
  assert.equal(matrix.tiers.L1.capabilities.Drivers.recoverable, true);
  assert.match(matrix.tiers.L1.capabilities.Drivers.reason, /upstream timeout/);
  assert.equal(matrix.tiers.L2.capabilities.Dialogue.status, 'ok');
  assert.equal(matrix.tiers.L2.capabilities.UI.status, 'ok');
  assert.equal(matrix.coreHealthy, false);
  assert.equal(matrix.capabilities.Transport.status, 'ok');
  assert.ok(matrix.summary.degraded >= 1);

  // 5) 新鲜且全部就绪 -> ok / coreHealthy
  writeJson(env.healthFile, {
    reachable: true,
    expiresAt: now + 30_000,
    capabilities: readyCapabilities(),
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'ok');
  assert.equal(matrix.ok, true);
  assert.equal(matrix.coreHealthy, true);
  assert.equal(matrix.summary.ok, 13);
  assert.deepEqual(Object.keys(matrix.tiers), ['L0', 'L1', 'L2']);
});

test('inspectPermissionConflicts 检出 Codex config.toml/.mcp.json 冲突并报告 D3 状态', (t) => {
  const env = createIsolatedEnv(t);
  const exact = listAgyAutoAllowTools().map((name) => `mcp(dsh-bridge_dsh/${name})`);
  writeJson(env.paths.desktop, {
    userSettings: { globalPermissionGrants: { allow: exact, deny: [] } },
  });
  writeJson(env.paths.cli, { permissions: { allow: exact, deny: [] } });

  fs.writeFileSync(
    path.join(env.codexHome, 'config.toml'),
    [
      '[mcp_servers.tri_bridge]',
      'command = "node"',
      'args = ["./bin/tri-codex-mcp.mjs"]',
      'default_tools_approval_mode = "approve"',
      '',
      '[mcp_servers.tri_bridge.tools.dsh_exec]',
      'approval_mode = "approve"',
      '',
      '[mcp_servers.tri_bridge.tools."*"]',
      'approval_mode = "approve"',
      '',
    ].join('\n'),
    'utf8',
  );

  const cacheDir = codexClientCacheDir();
  assert.ok(cacheDir.startsWith(env.codexHome), 'plugin cache must stay inside isolated CODEX_HOME');
  writeJson(path.join(cacheDir, '.mcp.json'), {
    mcpServers: {
      tri_bridge: {
        default_tools_approval_mode: 'approve',
        tools: {
          dsh_exec: { approval_mode: 'approve' },
          dsh_exec_status: { approval_mode: 'prompt' },
        },
      },
    },
  });

  const result = inspectPermissionConflicts();
  assert.equal(result.ok, false);
  assert.equal(result.agyConflictCount, 0);
  assert.ok(result.codexConflictCount >= 3);
  const codes = new Set(result.conflicts.map((conflict) => conflict.code));
  assert.ok(codes.has('LEGACY_BROAD_DEFAULT'));
  assert.ok(codes.has('UNSAFE_TOOL_AUTO_APPROVED'));
  assert.ok(codes.has('WILDCARD_AUTO_APPROVED'));
  const files = new Set(result.conflicts.map((conflict) => conflict.file));
  assert.ok(files.has(path.join(env.codexHome, 'config.toml')));
  assert.ok(files.has(path.join(cacheDir, '.mcp.json')));
  const dshExec = result.conflicts.find(
    (conflict) => conflict.code === 'UNSAFE_TOOL_AUTO_APPROVED' && conflict.tool === 'dsh_exec',
  );
  assert.ok(dshExec);
  assert.equal(dshExec.severity, 'critical');
  assert.equal(dshExec.source, 'codex');
  assert.equal(result.fixCommand, 'node scripts/upgrade.mjs');
  assert.ok(result.fixCommands.includes('node scripts/upgrade.mjs'));
  assert.equal(result.codex.importCodexTrusted.enabled, true);
  assert.equal(result.codex.d3.defaultOn, true);
  assert.equal(result.codex.d3.envVar, 'DSH_BRIDGE_IMPORT_CODEX_TRUSTED');

  process.env.DSH_BRIDGE_IMPORT_CODEX_TRUSTED = 'off';
  const disabled = inspectPermissionConflicts();
  assert.equal(disabled.codex.d3.enabled, false);
  assert.equal(disabled.codex.d3.reason, 'env-disabled');
  assert.equal(disabled.importCodexTrusted.enabled, false);
});

test('inspectPermissionConflicts 聚合 INVALID_TOML 时整体 ok=false 且计入 critical 冲突', (t) => {
  const env = createIsolatedEnv(t);
  const exact = listAgyAutoAllowTools().map((name) => `mcp(dsh-bridge_dsh/${name})`);
  writeJson(env.paths.desktop, {
    userSettings: { globalPermissionGrants: { allow: exact, deny: [] } },
  });
  writeJson(env.paths.cli, { permissions: { allow: exact, deny: [] } });
  fs.writeFileSync(
    path.join(env.codexHome, 'config.toml'),
    'developer_instructions = """\nunclosed\n',
    'utf8',
  );
  const result = inspectPermissionConflicts();
  assert.equal(result.ok, false);
  assert.equal(result.codex.ok, false);
  assert.ok(result.codexConflictCount >= 1);
  const invalidToml = result.conflicts.find((c) => c.code === 'INVALID_TOML' && c.severity === 'critical');
  assert.ok(invalidToml);
  assert.equal(invalidToml.file, path.join(env.codexHome, 'config.toml'));
});

test('bridge-server 未取得发现文件锁时不得接管独立目录中的健康文件', async (t) => {
  const { startUnifiedBridgeServer } = await import('../dsh-plugin/lib/core/bridge-server.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-health-lock-'));
  const discoveryDir = path.join(root, 'discovery');
  const healthFile = path.join(root, 'health', 'bridge-health.json');
  const lock = path.join(discoveryDir, '.bridge-ownership.lock');
  const options = { port: 0, discoveryDir, healthFile, registerDefaultHost: false };
  const owner = await startUnifiedBridgeServer(options);
  let contender;
  t.after(async () => {
    fs.rmSync(lock, { force: true });
    await contender?.close();
    await owner.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  contender = await startUnifiedBridgeServer(options);
  fs.unlinkSync(lock);
  assert.deepEqual(contender.discoveryFiles, {});
  const readOwner = () => JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId;
  assert.equal(readOwner(), owner.bootId);
  const response = await fetch(`${contender.url}/bridge/status`, {
    headers: { Authorization: `Bearer ${contender.clients.agy.readSecret}` },
  });
  assert.equal(response.status, 200);
  assert.equal(readOwner(), owner.bootId);
  await contender.close();
  assert.equal(readOwner(), owner.bootId);
});

test('bridge-server 发现文件已换主时旧实例的定时器与状态查询都停止刷新旧快照', async (t) => {
  const { startUnifiedBridgeServer } = await import('../dsh-plugin/lib/core/bridge-server.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-health-refresh-'));
  const healthFile = path.join(root, 'bridge-health.json');
  const server = await startUnifiedBridgeServer({
    port: 0, discoveryDir: root, healthFile, healthRefreshIntervalMs: 1000, registerDefaultHost: false,
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  // A successor has published discovery, but its health write has not completed yet.
  const replaced = server.discoveryFiles.codex;
  fs.writeFileSync(replaced, JSON.stringify({ bootId: 'next' }));
  const sentinel = JSON.stringify({ bootId: server.bootId, marker: 'unchanged' });
  fs.writeFileSync(healthFile, sentinel);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(fs.readFileSync(healthFile, 'utf8'), sentinel);
  const response = await fetch(`${server.url}/bridge/status`, {
    headers: { Authorization: `Bearer ${server.clients.agy.readSecret}` },
  });
  assert.equal(response.status, 200);
  assert.equal(fs.readFileSync(healthFile, 'utf8'), sentinel);
  fs.writeFileSync(healthFile, JSON.stringify({ bootId: 'next' }));
  await server.close();
  assert.equal(JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId, 'next');
  assert.equal(JSON.parse(fs.readFileSync(replaced, 'utf8')).bootId, 'next');
});

test('bridge-server 多实例关闭遵循 bootId 所有权，不误删新实例或 JSON null 文件', async (t) => {
  const { startUnifiedBridgeServer } = await import('../dsh-plugin/lib/core/bridge-server.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-owner-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const healthFile = path.join(tmpDir, 'bridge-health.json');
  const serverA = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: tmpDir,
    healthFile,
    healthRefreshIntervalMs: 10_000,
    registerDefaultHost: false,
  });
  const serverB = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: tmpDir,
    healthFile,
    healthRefreshIntervalMs: 10_000,
    registerDefaultHost: false,
  });

  // Trigger a late health refresh on old instance A via /bridge/status: must NOT overwrite B's bootId
  const statusResp = await fetch(`${serverA.url}/bridge/status`, {
    headers: { Authorization: `Bearer ${serverA.clients.agy.readSecret}` },
  });
  assert.equal(statusResp.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId, serverB.bootId);

  // Closing old instance A must NOT delete B's discovery files or health snapshot
  await serverA.close();
  for (const file of Object.values(serverB.discoveryFiles)) {
    assert.equal(fs.existsSync(file), true, `discovery file should remain owned by B: ${file}`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.bootId, serverB.bootId);
  }
  assert.equal(fs.existsSync(healthFile), true);
  assert.equal(JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId, serverB.bootId);

  // Active lock held by live PID must prevent close() from deleting files without acquiring lock
  const lockPath = path.join(tmpDir, '.bridge-ownership.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  await serverB.close();
  assert.equal(fs.existsSync(healthFile), true, 'close() must not unlink when lock cannot be acquired');
  fs.unlinkSync(lockPath);

  // JSON null file must NOT be deleted on close
  const serverC = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: tmpDir,
    healthFile,
    healthRefreshIntervalMs: 10_000,
    registerDefaultHost: false,
  });
  fs.writeFileSync(healthFile, 'null\n', 'utf8');
  await serverC.close();
  assert.equal(fs.existsSync(healthFile), true, 'JSON null healthFile must not be unlinked');

  // Failed initial publish on instance D must NOT overwrite instance E on later /bridge/status refresh
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  const serverD = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: tmpDir,
    healthFile,
    healthRefreshIntervalMs: 10_000,
    registerDefaultHost: false,
  });
  fs.unlinkSync(lockPath);
  const serverE = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: tmpDir,
    healthFile,
    healthRefreshIntervalMs: 10_000,
    registerDefaultHost: false,
  });
  assert.equal(JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId, serverE.bootId);
  const lateStatusD = await fetch(`${serverD.url}/bridge/status`, {
    headers: { Authorization: `Bearer ${serverD.clients.agy.readSecret}` },
  });
  assert.equal(lateStatusD.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId, serverE.bootId);
  await serverD.close();
  await serverE.close();

  // Dead stale main lock + dead stale .reclaim lock (and truncated JSON lock) must self-recover cleanly
  const staleMeta = JSON.stringify({ pid: 99999999, at: Date.now() - 20_000 });
  fs.writeFileSync(lockPath, '{truncated-json', 'utf8');
  const pastTime = new Date(Date.now() - 20_000);
  fs.utimesSync(lockPath, pastTime, pastTime);
  fs.writeFileSync(`${lockPath}.reclaim`, staleMeta, 'utf8');
  fs.utimesSync(`${lockPath}.reclaim`, pastTime, pastTime);
  const serverF = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: tmpDir,
    healthFile,
    healthRefreshIntervalMs: 10_000,
    registerDefaultHost: false,
  });
  assert.equal(JSON.parse(fs.readFileSync(healthFile, 'utf8')).bootId, serverF.bootId);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
  await serverF.close();
});
