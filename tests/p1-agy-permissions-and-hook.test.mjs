/**
 * P1-B: AGY hook 白名单与 D2 全局权限精确同步单测。
 *
 * 全部使用独立临时目录（fs.mkdtempSync）严格隔离真实 $HOME。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as catalog from '../dsh-plugin/lib/core/tool-catalog.mjs';
import { ALLOWED_DSH_TOOLS, matchDshTool } from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import {
  applyGlobalPermissions,
  revertGlobalPermissions,
  runCli,
} from '../scripts/apply-global-permissions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const HOOK_FILE = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'hook-pre-tool-use.mjs');
const SERVER = 'dsh-bridge_dsh';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('hook-pre-tool-use 白名单与 listAgyAutoAllowTools() 100% 对齐（含 dsh_exec_status，不含 dsh_exec）', () => {
  const autoAllow = catalog.listAgyAutoAllowTools();
  assert.deepEqual([...ALLOWED_DSH_TOOLS].sort(), [...autoAllow].sort());
  assert.ok(ALLOWED_DSH_TOOLS.has('dsh_exec_status'));
  assert.ok(!ALLOWED_DSH_TOOLS.has('dsh_exec'));
  assert.ok(!ALLOWED_DSH_TOOLS.has('dsh_dispatch_chunks'));
  assert.equal(catalog.getToolSpec('dsh_exec').agyAutoAllow, false);
  assert.equal(catalog.getToolSpec('dsh_exec_status').agyAutoAllow, true);

  for (const tool of catalog.listAllToolNames()) {
    const matched = matchDshTool({
      name: 'call_mcp_tool',
      args: { ServerName: SERVER, ToolName: tool },
    });
    if (autoAllow.includes(tool)) {
      assert.equal(matched?.tool, tool, `${tool} 应自动免审放行`);
    } else if (tool === 'dsh_dispatch_chunks') {
      // 已知 exec 工具走显式宿主审批分支（decision:"ask"），不在自动放行集内。
      assert.equal(matched?.tool, tool);
    } else {
      assert.equal(matched, null, `${tool} 必须保持宿主审批`);
    }
  }

  assert.equal(matchDshTool({
    name: 'call_mcp_tool',
    args: { ServerName: SERVER, ToolName: 'dsh_exec' },
  }), null);
  assert.equal(matchDshTool({ name: `mcp_${SERVER}_dsh_exec` }), null);
  assert.equal(matchDshTool({ name: `mcp_${SERVER}_dsh_exec_status` })?.tool, 'dsh_exec_status');

  const hookSource = fs.readFileSync(HOOK_FILE, 'utf8');
  assert.ok(hookSource.includes('./lib/tool-catalog.mjs'), 'hook 必须引用 ./lib/tool-catalog.mjs');
  assert.ok(!hookSource.includes('dsh-plugin/'), '薄客户端 hook 绝不可引用 dsh-plugin/');
  assert.ok(!hookSource.includes("'dsh_exec',\n  'dsh_create_session'"), '不可退回手工白名单');
});

test('applyGlobalPermissions 精确更新双端、清理宽泛遗留、保留自定义、写备份/账本、skip 零写入、revert 无损', () => {
  const root = makeTempDir('p1-agy-codex-perms-');
  const agyHome = path.join(root, 'agy');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const desktopFile = path.join(agyHome, 'config', 'config.json');
  const cliFile = path.join(agyHome, 'antigravity-cli', 'settings.json');
  const ledgerFile = path.join(agyHome, 'dsh-agy-bridge', 'permissions-ledger.json');

  try {
    const desktopOriginal = {
      userSettings: {
        globalPermissionGrants: {
          allow: [
            'command(*)',
            'read_file(*)',
            'read_url(*)',
            'mcp(*)',
            `mcp(${SERVER}/*)`,
            'mcp(third-party-tool/*)',
            'command(git status)',
          ],
          deny: ['read_file(/legacy/custom-deny)'],
        },
        theme: 'dark',
      },
      otherRoot: { keep: true },
    };
    const cliOriginal = {
      permissions: {
        allow: [
          'read_file(*)',
          'mcp(*)',
          'mcp(dsh-bridge_fast/*)',
          'mcp(agy-fast_fast/*)',
          'my_custom_rule',
        ],
        deny: [],
      },
      theme: 'dark',
    };
    const desktopBefore = `${JSON.stringify(desktopOriginal, null, 2)}\n`;
    const cliBefore = `${JSON.stringify(cliOriginal, null, 2)}\n`;
    fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
    fs.mkdirSync(path.dirname(cliFile), { recursive: true });
    fs.writeFileSync(desktopFile, desktopBefore, 'utf8');
    fs.writeFileSync(cliFile, cliBefore, 'utf8');

    const expectedAllow = catalog.buildExactAgyPermissionAllowList();
    const expectedDeny = catalog.buildSensitiveDenyRules(homeDir);

    const result = applyGlobalPermissions({ agyHome, homeDir, env: {}, quiet: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.changed, true);

    const desktop = readJson(desktopFile);
    const desktopGrants = desktop.userSettings.globalPermissionGrants;
    for (const rule of ['command(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)', `mcp(${SERVER}/*)`]) {
      assert.ok(!desktopGrants.allow.includes(rule), `遗留宽泛规则必须剔除：${rule}`);
    }
    assert.ok(desktopGrants.allow.includes('mcp(third-party-tool/*)'), '用户自定义 mcp 规则需保留');
    assert.ok(desktopGrants.allow.includes('command(git status)'), '用户自定义命令规则需保留');
    for (const rule of expectedAllow) {
      assert.ok(desktopGrants.allow.includes(rule), `Desktop allow 缺少 ${rule}`);
    }
    assert.ok(desktopGrants.allow.includes(`mcp(${SERVER}/dsh_exec_status)`));
    assert.ok(!desktopGrants.allow.includes(`mcp(${SERVER}/dsh_exec)`));
    assert.ok(desktopGrants.deny.includes('read_file(/legacy/custom-deny)'), '自定义 deny 需保留');
    for (const rule of expectedDeny) {
      assert.ok(desktopGrants.deny.includes(rule), `Desktop deny 缺少 ${rule}`);
    }
    assert.equal(desktop.userSettings.nonWorkspaceFileAccessPolicy, 'AGENT_SETTING_POLICY_ALLOW');
    assert.deepEqual(desktop.otherRoot, { keep: true });

    const cli = readJson(cliFile);
    for (const rule of ['read_file(*)', 'mcp(*)', 'mcp(dsh-bridge_fast/*)', 'mcp(agy-fast_fast/*)']) {
      assert.ok(!cli.permissions.allow.includes(rule), `CLI 遗留宽泛规则必须剔除：${rule}`);
    }
    assert.ok(cli.permissions.allow.includes('my_custom_rule'), 'CLI 用户自定义规则需保留');
    for (const rule of expectedAllow) {
      assert.ok(cli.permissions.allow.includes(rule), `CLI allow 缺少 ${rule}`);
    }
    for (const rule of expectedDeny) {
      assert.ok(cli.permissions.deny.includes(rule), `CLI deny 缺少 ${rule}`);
    }

    const desktopBackup = fs.readdirSync(path.dirname(desktopFile)).find((name) => name.startsWith('config.json.bak-'));
    assert.ok(desktopBackup, 'Desktop 写前必须备份');
    assert.equal(fs.readFileSync(path.join(path.dirname(desktopFile), desktopBackup), 'utf8'), desktopBefore);
    const cliBackup = fs.readdirSync(path.dirname(cliFile)).find((name) => name.startsWith('settings.json.bak-'));
    assert.ok(cliBackup, 'CLI 写前必须备份');
    assert.equal(fs.readFileSync(path.join(path.dirname(cliFile), cliBackup), 'utf8'), cliBefore);

    assert.ok(fs.existsSync(ledgerFile), '必须写入 permissions-ledger.json');
    const ledger = readJson(ledgerFile);
    assert.equal(ledger.schema, 1);
    assert.equal(ledger.entries.length, 2);
    assert.deepEqual(
      new Set(ledger.entries.map((entry) => entry.file)),
      new Set([desktopFile, cliFile]),
    );
    for (const entry of ledger.entries) {
      assert.ok(entry.allowAdded.length >= expectedAllow.length);
      assert.ok(entry.allowRemoved.length >= 1);
      assert.ok(entry.denyAdded.length >= expectedDeny.length);
    }

    const desktopAfterFirst = fs.readFileSync(desktopFile, 'utf8');
    const cliAfterFirst = fs.readFileSync(cliFile, 'utf8');
    const configDirCount = fs.readdirSync(path.dirname(desktopFile)).length;
    const second = applyGlobalPermissions({ agyHome, homeDir, env: {}, quiet: true });
    assert.equal(second.ok, true);
    assert.equal(second.changed, false, '重复同步必须幂等');
    assert.equal(fs.readFileSync(desktopFile, 'utf8'), desktopAfterFirst);
    assert.equal(fs.readFileSync(cliFile, 'utf8'), cliAfterFirst);
    assert.equal(fs.readdirSync(path.dirname(desktopFile)).length, configDirCount, '幂等时不得新增备份');

    const skipAgy = path.join(root, 'skip-agy');
    const skipConfig = path.join(skipAgy, 'config', 'config.json');
    const skipBefore = '{"userSettings":{"globalPermissionGrants":{"allow":["read_file(*)"]}}}\n';
    fs.mkdirSync(path.dirname(skipConfig), { recursive: true });
    fs.writeFileSync(skipConfig, skipBefore, 'utf8');
    const skipCode = runCli(['--skip-permissions'], {
      agyHome: skipAgy,
      homeDir: path.join(root, 'skip-home'),
      env: {},
      quiet: true,
    });
    assert.equal(skipCode, 0);
    assert.equal(fs.readFileSync(skipConfig, 'utf8'), skipBefore);
    assert.deepEqual(fs.readdirSync(path.dirname(skipConfig)), ['config.json'], '--skip-permissions 不得产生备份');
    assert.ok(!fs.existsSync(path.join(skipAgy, 'dsh-agy-bridge')), '--skip-permissions 不得创建账本目录');

    const revertCode = runCli(['--revert'], { agyHome, homeDir, env: {}, quiet: true });
    assert.equal(revertCode, 0);
    assert.deepEqual(readJson(desktopFile), desktopOriginal, 'Desktop 必须无损恢复原状');
    assert.deepEqual(readJson(cliFile), cliOriginal, 'CLI 必须无损恢复原状');
    assert.ok(!fs.existsSync(ledgerFile), '回滚完成后账本清空');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('apply/revert 对空配置创建容器并可完整清理（函数式调用）', () => {
  const root = makeTempDir('p1-agy-codex-empty-');
  const agyHome = path.join(root, 'agy');
  const homeDir = path.join(root, 'home');
  const desktopFile = path.join(agyHome, 'config', 'config.json');
  const cliFile = path.join(agyHome, 'antigravity-cli', 'settings.json');
  const ledgerFile = path.join(agyHome, 'dsh-agy-bridge', 'permissions-ledger.json');

  try {
    writeJson(desktopFile, {});
    writeJson(cliFile, {});
    const applied = applyGlobalPermissions({ agyHome, homeDir, env: {}, quiet: true });
    assert.equal(applied.ok, true, applied.error);
    assert.ok(readJson(desktopFile).userSettings.globalPermissionGrants.allow.includes(
      `mcp(${SERVER}/dsh_exec_status)`,
    ));
    assert.ok(readJson(cliFile).permissions.deny.length > 0);
    assert.ok(fs.existsSync(ledgerFile));

    const reverted = revertGlobalPermissions({ agyHome, homeDir, env: {}, quiet: true });
    assert.equal(reverted.ok, true, reverted.error);
    assert.deepEqual(readJson(desktopFile), {});
    assert.deepEqual(readJson(cliFile), {});
    assert.ok(!fs.existsSync(ledgerFile));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HOME / USERPROFILE / DSH_BRIDGE_AGY_HOME 与显式 agyHome 严格隔离解析', () => {
  const root = makeTempDir('p1-agy-codex-envhome-');
  const envHome = path.join(root, 'env-home');
  const envAgy = path.join(root, 'env-agy');
  const explicitAgy = path.join(root, 'explicit-agy');
  const envDesktop = path.join(envAgy, 'config', 'config.json');
  const envCli = path.join(envAgy, 'antigravity-cli', 'settings.json');
  const explicitDesktop = path.join(explicitAgy, 'config', 'config.json');

  try {
    fs.mkdirSync(envHome, { recursive: true });
    writeJson(envDesktop, {});
    writeJson(envCli, {});
    writeJson(explicitDesktop, {});
    const env = { HOME: envHome, USERPROFILE: envHome, DSH_BRIDGE_AGY_HOME: envAgy };

    const first = applyGlobalPermissions({ env, quiet: true });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.agyHome, path.resolve(envAgy));
    assert.equal(first.homeDir, path.resolve(envHome));
    const envConfig = readJson(envDesktop);
    for (const rule of catalog.buildSensitiveDenyRules(envHome)) {
      assert.ok(envConfig.userSettings.globalPermissionGrants.deny.includes(rule));
    }
    const envSnapshot = fs.readFileSync(envDesktop, 'utf8');

    const second = applyGlobalPermissions({
      agyHome: explicitAgy,
      env,
      quiet: true,
    });
    assert.equal(second.ok, true, second.error);
    assert.equal(second.agyHome, path.resolve(explicitAgy));
    assert.ok(readJson(explicitDesktop).userSettings.globalPermissionGrants.allow.includes(
      `mcp(${SERVER}/dsh_exec_status)`,
    ));
    assert.equal(fs.readFileSync(envDesktop, 'utf8'), envSnapshot, '显式 agyHome 不得回写到环境变量目录');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
