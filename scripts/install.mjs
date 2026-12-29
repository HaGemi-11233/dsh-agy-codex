#!/usr/bin/env node
/**
 * One-command cutover for the unified DSH x Antigravity x Codex bridge.
 *
 * What it does (all idempotent):
 *   1) snapshot  — profile `package.json` bytes + live AGY plugin tree +
 *                  a manifest of the legacy `@local/dsh-agy-bridge` /
 *                  `@local/dsh-codex-bridge` link targets;
 *   2) switch    — drop the two legacy dependencies, mount the single
 *                  `@local/dsh-agy-codex` junction/symlink, sync the AGY client;
 *   3) rollback  — restore the captured bytes, links and AGY tree exactly.
 *
 * Every root respects `DSH_BRIDGE_DSH_HOME` / `DSH_BRIDGE_AGY_HOME`, and
 * `--dsh-home` / `--agy-home` / `--profile` are equivalent explicit forms, so
 * the test suite runs entirely inside `os.tmpdir()`.
 *
 * Usage:
 *   node scripts/install.mjs --dry-run [--json]
 *   node scripts/install.mjs --switch [--agy-mode=copy|mount] [--json]
 *   node scripts/install.mjs --rollback-legacy [--json]
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLUGIN_SOURCE, agyClientDir, runCutover, runRollback, toPosix } from './lib/tri-install.mjs';

const HELP = `用法:
  node scripts/install.mjs [选项]

动作（默认 --switch）:
  --switch               写入模式：快照 → 摘除旧双桥 → 挂载 @local/dsh-agy-codex → 同步 AGY 客户端
                         同时同步 dsh-agy-codex + dsh-economy 双 Codex 插件与用户级 ~/.codex/hooks.json
  --dry-run              只输出变更计划，零磁盘写入
  --rollback-legacy      从 <dshHome>/backups/tri-cutover-latest/ 逐字节回滚旧双桥状态

选项:
  --profile=<name>       指定 DSH profile（默认自动探测；多个可用 profile 时拒绝盲改）
  --home-dir=<dir>       覆盖用户根目录（默认其下 .dsh / .gemini / .codex）
  --dsh-home=<dir>       覆盖 DSH 根目录（等价于 DSH_BRIDGE_DSH_HOME）
  --agy-home=<dir>       覆盖 AGY 根目录（等价于 DSH_BRIDGE_AGY_HOME）
  --codex-home=<dir>     覆盖 Codex 根目录（等价于 DSH_BRIDGE_CODEX_HOME）
  --agy-mode=copy|mount  AGY 客户端同步方式（默认 copy）
  --skip-permissions     跳过全部权限写入（AGY 全局精确权限 + Codex 精确审批）
  --skip-sync            同 --skip-permissions（跳过自动权限同步）
  --revert-permissions   按台账回滚本工具记录过的 AGY 全局权限改动
  --json                 只输出结构化 JSON（供门禁与自动化调用）
  --help, -h             显示本帮助
注意: 默认自动同步 AGY 全局精确权限（D2）与 Codex 精确审批（D3）；
      绝不写入 command(*) / read_file(*) / read_url(*) / mcp(*) 等宽泛规则。

环境变量:
  DSH_BRIDGE_DSH_HOME    覆盖 DSH 根目录（默认 ~/.dsh）
  DSH_BRIDGE_AGY_HOME    覆盖 AGY 根目录（默认 ~/.gemini）
  DSH_BRIDGE_CODEX_HOME  覆盖 Codex 根目录（默认 ~/.codex）
  CODEX_HOME             Codex 根目录的兼容覆盖（优先度低于 DSH_BRIDGE_CODEX_HOME）
  HOME / USERPROFILE     权限解析与主目录兜底（隔离测试时必须指向临时目录）

退出码:
  0  成功（含幂等空操作）
  1  写入 / 回滚过程中失败
  2  参数或前置条件不满足，未写入任何文件
`;

const EXIT_2_CODES = new Set([
  'NODE_TOO_OLD',
  'VERSION_MISMATCH',
  'INVALID_AGY_MODE',
  'INVALID_PROFILE_PACKAGE',
  'no-profiles-dir',
  'no-package',
  'unknown-profile',
  'profile-without-package',
  'ambiguous',
  'SNAPSHOT_MISSING',
  'PROFILE_MISSING',
]);

function parseArgs(argv) {
  const opts = {
    action: 'switch',
    dryRun: false,
    json: false,
    help: false,
    profile: '',
    homeDir: '',
    dshHome: '',
    agyHome: '',
    codexHome: '',
    agyMode: 'copy',
    skipPermissions: false,
    skipSync: false,
    revertPermissions: false,
  };
  const errors = [];
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--switch') opts.action = 'switch';
    else if (arg === '--rollback-legacy') opts.action = 'rollback';
    else if (arg === '--skip-permissions' || arg === '--skip-perms') opts.skipPermissions = true;
    else if (arg === '--skip-sync') opts.skipSync = true;
    else if (arg === '--revert-permissions' || arg === '--revert') opts.revertPermissions = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--profile=')) opts.profile = arg.slice('--profile='.length).trim();
    else if (arg.startsWith('--home-dir=')) opts.homeDir = arg.slice('--home-dir='.length).trim();
    else if (arg.startsWith('--dsh-home=')) opts.dshHome = arg.slice('--dsh-home='.length).trim();
    else if (arg.startsWith('--agy-home=')) opts.agyHome = arg.slice('--agy-home='.length).trim();
    else if (arg.startsWith('--codex-home=')) opts.codexHome = arg.slice('--codex-home='.length).trim();
    else if (arg.startsWith('--agy-mode=')) opts.agyMode = arg.slice('--agy-mode='.length).trim().toLowerCase();
    else errors.push(`未知参数：${arg}`);
  }
  if (!['copy', 'mount'].includes(opts.agyMode)) errors.push(`--agy-mode 只支持 copy 或 mount（收到 "${opts.agyMode}"）`);
  if ((opts.skipPermissions || opts.skipSync) && opts.revertPermissions) {
    errors.push('--skip-permissions / --skip-sync 与 --revert-permissions 互斥');
  }
  return { opts, errors };
}

function line(prefix, text) {
  process.stdout.write(`${prefix}${text}\n`);
}

function printSwitchHuman(result) {
  if (!result.ok) {
    process.stderr.write(`✗ [${result.code || 'FAILED'}] ${result.error}\n`);
    return;
  }
  const head = result.dryRun ? '[install] dry-run（零磁盘写入）' : '[install] 切换完成';
  line('', head);
  line('  ', `仓库    : ${toPosix(result.repo.root)}`);
  line('  ', `DSH     : ${toPosix(result.dshHome)}`);
  line('  ', `AGY     : ${toPosix(result.agyHome)}`);
  line('  ', `profile : ${result.profile.name}（${toPosix(result.profile.packageFile)}）`);
  line('  ', `状态    : ${result.stateBefore}${result.stateAfter ? ` → ${result.stateAfter}` : ''}`);

  const snapshot = result.snapshot || {};
  line('', '[1/3] 写前快照');
  if (result.dryRun) line('  ', `· ${snapshot.wouldCreate ? '将创建' : '已存在'} ${toPosix(snapshot.dir)}（dry-run 不落盘）`);
  else if (snapshot.created) line('  ', `✓ 已创建 ${toPosix(snapshot.dir)}`);
  else line('  ', `= 初始快照已存在，保留不覆盖：${toPosix(snapshot.dir)}`);

  line('', '[2/3] DSH profile 切换');
  if (result.legacy && result.legacy.dependencies.length) line('  ', `· 摘除依赖：${result.legacy.dependencies.join(', ')}`);
  for (const entry of (result.legacy && result.legacy.links) || []) {
    if (entry.kind === 'absent') continue;
    line('  ', `· 摘除链接：${toPosix(entry.linkPath)}（原 ${entry.kind}）`);
  }
  for (const change of result.changes || []) line('  ', `${result.dryRun ? '·' : '✓'} ${change}`);
  if (result.dryRun) {
    const link = result.link || {};
    line('  ', `· ${link.status === 'unchanged' ? '保持' : '将创建'}链接 ${toPosix(link.linkAbs || '')} → ${toPosix(link.targetAbs || PLUGIN_SOURCE)}`);
  } else if (result.link) {
    line('  ', `${result.link.status === 'unchanged' ? '=' : '✓'} 链接 ${toPosix(result.link.linkAbs)} → ${toPosix(result.link.targetAbs)}（${result.link.status}）`);
  }

  line('', '[3/3] AGY 客户端同步');
  const agy = result.agyClient || {};
  if (result.dryRun) line('  ', `· ${agy.mode} 模式，目标 ${toPosix(agy.dir || agyClientDir())}：将写入 ${(agy.copied || []).length} 个文件、移除 ${(agy.removed || []).length} 个残留`);
  else line('  ', `✓ ${agy.mode} 模式，${toPosix(agy.dir || agyClientDir())}：写入 ${(agy.copied || []).length}、移除 ${(agy.removed || []).length}、未变 ${(agy.unchanged || []).length}`);

  const permissions = result.agyPermissions;
  if (permissions) {
    line('', '[D2] AGY 全局权限精确同步');
    if (permissions.skipped) {
      line('  ', '= 已跳过（--skip-permissions / --skip-sync）');
    } else if (permissions.ok === false) {
      line('  ', `✗ ${permissions.error || permissions.code || '同步失败'}`);
    } else if (result.dryRun) {
      line('  ', `· 将更新 ${(permissions.files || []).filter((item) => item.changed).length} 个权限配置（dry-run 不落盘）`);
    } else {
      const changed = permissions.changed ? '已更新' : '已是最新';
      line('  ', `✓ ${changed}：${toPosix(permissions.agyHome || '')}（精确规则，无宽泛通配）`);
      if (permissions.ledgerFile) line('  ', `  · 台账：${toPosix(permissions.ledgerFile)}`);
    }
  }

  const codexSync = result.codexSync;
  if (codexSync) {
    line('', '[codex] 双插件同步与用户级 hooks');
    if (!codexSync.ok) {
      line('  ', `✗ ${codexSync.error || codexSync.code || '同步失败'}`);
    } else {
      for (const plugin of codexSync.plugins || []) {
        const copied = (plugin.copied || []).length;
        const removed = (plugin.removed || []).length;
        const unchanged = (plugin.unchanged || []).length;
        line(
          '  ',
          result.dryRun
            ? `· ${plugin.name} → ${toPosix(plugin.dest)}：将写入 ${copied} 个文件、移除 ${removed} 个残留`
            : `✓ ${plugin.name} → ${toPosix(plugin.dest)}：写入 ${copied}、移除 ${removed}、未变 ${unchanged}`,
        );
      }
      if (codexSync.guard) {
        line(
          '  ',
          `${result.dryRun ? '·' : '✓'} 托管脚本 ${toPosix(codexSync.guard.path)}（${codexSync.guard.status || ''}）`,
        );
      }
      if (codexSync.hooks && codexSync.hooks.ok) {
        const hooks = codexSync.hooks;
        const mark = result.dryRun ? '·' : hooks.changed ? '✓' : '=';
        line(
          '  ',
          `${mark} 用户级 ${toPosix(hooks.path)}：${hooks.changed ? '已合并唯一 PreToolUse 托管条目' : '已是最新，未重复写入'}`,
        );
        if (hooks.backupPath) line('  ', `  · 写前备份：${toPosix(hooks.backupPath)}`);
      }
    }
  }

  if (result.codex && result.codex.checks) {
    line('', '[codex] 清单校验');
    for (const check of result.codex.checks) line('  ', `${check.ok ? '✓' : '✗'} ${check.id} — ${check.detail}`);
  }

  line('', '生效动作：');
  for (const item of result.restart || []) line('    ', `- ${item}`);
  line('  ', '验证口令：');
  for (const item of result.verify || []) line('    ', `- ${item}`);
  if (result.dryRun) line('', '（本次为 dry-run，快照 / profile / AGY 目录均未写入）');
  if (result.writes === false && !result.dryRun) line('', '（幂等空操作：磁盘状态已是最新）');
}

function printRollbackHuman(result) {
  if (!result.ok) {
    process.stderr.write(`✗ [${result.code || 'FAILED'}] ${result.error}\n`);
    return;
  }
  line('', '[install] --rollback-legacy 完成');
  line('  ', `profile : ${toPosix(result.profile.packageFile)}`);
  const pkg = result.restored.packageFile;
  if (pkg) line('  ', `  ${pkg.byteExact ? '✓' : '✗'} package.json 逐字节还原（sha256 ${pkg.sha256.slice(0, 12)}…）`);
  if (result.restored.link) line('  ', `  ✓ @local/dsh-agy-codex 链接：${result.restored.link.status}`);
  for (const entry of result.restored.legacy.restored) line('  ', `  ✓ 旧链接已恢复：${toPosix(entry.linkPath)} → ${toPosix(entry.target)}`);
  for (const entry of result.restored.legacy.skipped) line('  ', `  · 跳过：${entry.name}（${entry.reason}）`);
  if (result.restored.agy) line('  ', `  ✓ AGY 插件目录：${result.restored.agy.status}（${toPosix(result.restored.agy.dir)}）`);
  line('  ', '  · 快照保留在 tri-cutover-latest/，可重复回滚或人工比对');

  line('', '生效动作：');
  for (const item of result.restart || []) line('    ', `- ${item}`);
}

function exitCodeFor(result) {
  if (result.ok) return 0;
  return EXIT_2_CODES.has(result.code) ? 2 : 1;
}

export function main(argv = process.argv.slice(2)) {
  const { opts, errors } = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (errors.length) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ ok: false, code: 'INVALID_ARGS', errors }, null, 2)}\n`);
    else {
      for (const error of errors) process.stderr.write(`✗ ${error}\n`);
      process.stderr.write('\n');
      process.stdout.write(HELP);
    }
    return 2;
  }

  if (opts.homeDir) {
    const base = resolve(opts.homeDir);
    process.env.DSH_BRIDGE_HOME = base;
    if (!opts.dshHome) process.env.DSH_BRIDGE_DSH_HOME = resolve(base, '.dsh');
    if (!opts.agyHome) process.env.DSH_BRIDGE_AGY_HOME = resolve(base, '.gemini');
    if (!opts.codexHome) process.env.DSH_BRIDGE_CODEX_HOME = resolve(base, '.codex');
  }
  if (opts.dshHome) process.env.DSH_BRIDGE_DSH_HOME = opts.dshHome;
  if (opts.agyHome) process.env.DSH_BRIDGE_AGY_HOME = opts.agyHome;
  if (opts.codexHome) process.env.DSH_BRIDGE_CODEX_HOME = opts.codexHome;

  const result =
    opts.action === 'rollback'
      ? runRollback({ dryRun: opts.dryRun, profile: opts.profile })
      : runCutover({
          dryRun: opts.dryRun,
          profile: opts.profile,
          agyMode: opts.agyMode,
          skipPermissions: opts.skipPermissions,
          skipSync: opts.skipSync,
          revertPermissions: opts.revertPermissions,
        });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (opts.action === 'rollback') {
    printRollbackHuman(result);
  } else {
    printSwitchHuman(result);
  }
  return exitCodeFor(result);
}

const isEntryPoint = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  process.exitCode = main();
}
