#!/usr/bin/env node
/**
 * AGY 全局权限精确同步（D2）：按 tool-catalog.mjs 单一真源幂等合并精确规则。
 *
 * 数据来源（唯一真源）：
 *   - allow：buildExactAgyPermissionAllowList() 逐工具精确规则 mcp(<server>/<tool>)
 *   - deny ：buildSensitiveDenyRules(<home>) 逐路径凭据/宿主配置规则
 * 绝不生成 command(*) / read_file(*) / read_url(*) / mcp(*) 等宽泛规则；
 * 幂等合并时会主动清理本桥历史遗留的宽泛 allow 规则，但保留用户自定义的无关规则。
 *
 * 目标文件（同时覆盖）：
 *   1) <agyHome>/config/config.json（AGY Desktop）
 *        userSettings.globalPermissionGrants.allow / deny
 *        userSettings.nonWorkspaceFileAccessPolicy（缺失时补默认值）
 *   2) <agyHome>/antigravity-cli/settings.json（AGY CLI，存在才处理）
 *        permissions.allow / deny
 *
 * 安装记录：<agyHome>/dsh-agy-bridge/permissions-ledger.json
 *   - 记录本次新增/移除的 allow/deny、补写字段与新建容器；
 *   - --revert 只回滚记录里的改动，保留用户后来编辑的无关条目。
 *
 * 用法：
 *   node scripts/apply-global-permissions.mjs --acknowledge
 *   node scripts/apply-global-permissions.mjs --dry-run
 *   node scripts/apply-global-permissions.mjs --skip-permissions
 *   node scripts/apply-global-permissions.mjs --revert
 *
 * 路径隔离：显式 agyHome 参数 > DSH_BRIDGE_AGY_HOME > HOME / USERPROFILE 下的 .gemini；
 * 绝不绕过隔离写入真实用户目录。
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildExactAgyPermissionAllowList,
  buildSensitiveDenyRules,
} from '../dsh-plugin/lib/core/tool-catalog.mjs';

const LEDGER_SCHEMA = 1;
const POLICY_ALLOW = 'AGENT_SETTING_POLICY_ALLOW';
const LEDGER_DIR = 'dsh-agy-bridge';

/** 本桥历史版本写入过的宽泛 allow 规则：幂等合并时主动剔除。 */
const LEGACY_WIDE_ALLOW_RULES = new Set([
  'command(*)',
  'read_file(*)',
  'read_url(*)',
  'mcp(*)',
  'mcp(dsh-agy-bridge_dsh/*)',
  'mcp(dsh-bridge_dsh/*)',
  'mcp(dsh-agy-bridge_fast/*)',
  'mcp(dsh-bridge_fast/*)',
  'mcp(agy-fast_fast/*)',
]);

const DESKTOP_CONTAINERS = new Set([
  'userSettings',
  'userSettings.globalPermissionGrants',
  'userSettings.globalPermissionGrants.allow',
  'userSettings.globalPermissionGrants.deny',
]);
const CLI_CONTAINERS = new Set(['permissions', 'permissions.allow', 'permissions.deny']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function pathKey(value) {
  const posix = String(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function makeLogger(quiet) {
  const noop = () => {};
  return {
    log: quiet ? noop : (...args) => console.log(...args),
    warn: quiet ? noop : (...args) => console.warn(...args),
    error: quiet ? noop : (...args) => console.error(...args),
  };
}

/* ------------------------------------------------------------ 路径解析 */

export function resolvePermissionPaths(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  const explicitHome = nonEmptyString(opts.homeDir) ? resolve(opts.homeDir) : '';
  const envHome = nonEmptyString(env.HOME) ? resolve(env.HOME) : '';
  const envProfile = nonEmptyString(env.USERPROFILE) ? resolve(env.USERPROFILE) : '';
  const homeDir = explicitHome || envHome || envProfile || homedir();

  const explicitAgy = nonEmptyString(opts.agyHome) ? resolve(opts.agyHome) : '';
  const envAgy = nonEmptyString(env.DSH_BRIDGE_AGY_HOME) ? resolve(env.DSH_BRIDGE_AGY_HOME) : '';
  const agyHome = explicitAgy || envAgy || join(homeDir, '.gemini');

  return {
    env,
    homeDir,
    agyHome,
    desktopFile: join(agyHome, 'config', 'config.json'),
    cliSettingsFile: join(agyHome, 'antigravity-cli', 'settings.json'),
    ledgerFile: join(agyHome, LEDGER_DIR, 'permissions-ledger.json'),
  };
}

function buildTargets(paths) {
  return [
    {
      key: 'desktop',
      label: '桌面端 config.json',
      file: paths.desktopFile,
      allowPath: 'userSettings.globalPermissionGrants.allow',
      denyPath: 'userSettings.globalPermissionGrants.deny',
      grantsPath: 'userSettings.globalPermissionGrants',
    },
    {
      key: 'cli',
      label: 'CLI settings.json',
      file: paths.cliSettingsFile,
      allowPath: 'permissions.allow',
      denyPath: 'permissions.deny',
      grantsPath: 'permissions',
    },
  ];
}

function findTarget(targets, file) {
  const key = pathKey(file);
  return targets.find((target) => pathKey(target.file) === key) || null;
}

/* ------------------------------------------------------------ 路径读写 */

function getPath(root, dottedPath) {
  return String(dottedPath)
    .split('.')
    .reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), root);
}

function parentAt(root, dottedPath) {
  const keys = String(dottedPath).split('.');
  const parent = keys.slice(0, -1).reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), root);
  return { parent, key: keys[keys.length - 1] };
}

function setPath(root, dottedPath, value) {
  const { parent, key } = parentAt(root, dottedPath);
  if (isPlainObject(parent)) parent[key] = value;
}

function deletePath(root, dottedPath) {
  const { parent, key } = parentAt(root, dottedPath);
  if (isPlainObject(parent)) delete parent[key];
}

/* ------------------------------------------------------------ 配置校验 */

function validateConfigShape(target, data) {
  if (!isPlainObject(data)) throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
  if (target.key === 'desktop') {
    const userSettings = data.userSettings;
    if (userSettings !== undefined && !isPlainObject(userSettings)) {
      throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
    }
    const grants = userSettings ? userSettings.globalPermissionGrants : undefined;
    if (grants !== undefined && !isPlainObject(grants)) {
      throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
    }
    for (const key of ['allow', 'deny']) {
      const value = grants ? grants[key] : undefined;
      if (value !== undefined && (!Array.isArray(value) || value.some((rule) => typeof rule !== 'string'))) {
        throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
      }
    }
    return;
  }
  const permissions = data.permissions;
  if (permissions !== undefined && !isPlainObject(permissions)) {
    throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
  }
  for (const key of ['allow', 'deny']) {
    const value = permissions ? permissions[key] : undefined;
    if (value !== undefined && (!Array.isArray(value) || value.some((rule) => typeof rule !== 'string'))) {
      throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
    }
  }
}

function isLegacyWideAllowRule(rule) {
  return LEGACY_WIDE_ALLOW_RULES.has(String(rule));
}

function isDshExecAutoAllowRule(rule) {
  const text = String(rule ?? '').trim();
  if (text === 'mcp(dsh_exec)') return true;
  return /^mcp\([^()]+\/dsh_exec\)$/.test(text);
}

/* ------------------------------------------------------------ 合并计划 */

function ensureObjectAt(root, dottedPath, createdContainers) {
  const keys = String(dottedPath).split('.');
  let node = root;
  let prefix = '';
  for (const key of keys) {
    prefix = prefix ? `${prefix}.${key}` : key;
    if (node[key] === undefined) {
      node[key] = {};
      createdContainers.push(prefix);
    } else if (!isPlainObject(node[key])) {
      throw new Error(`配置结构冲突，拒绝改写：${dottedPath}`);
    }
    node = node[key];
  }
  return node;
}

function ensureArrayAt(grants, key, fullPath, createdContainers) {
  if (grants[key] === undefined) {
    grants[key] = [];
    createdContainers.push(fullPath);
  }
  if (!Array.isArray(grants[key])) {
    throw new Error(`配置结构冲突，拒绝改写：${fullPath}`);
  }
  return grants[key];
}

function planTarget(target, data, allowRules, denyRules) {
  const changes = [];
  const notes = [];
  const createdFields = [];
  const createdContainers = [];

  const origAllow = getPath(data, target.allowPath);
  const origDeny = getPath(data, target.denyPath);
  const allowBefore = Array.isArray(origAllow) ? origAllow.map(String) : null;
  const denyBefore = Array.isArray(origDeny) ? origDeny.map(String) : null;

  if (target.key === 'desktop') {
    const userSettings = ensureObjectAt(data, 'userSettings', createdContainers);
    if (!Object.prototype.hasOwnProperty.call(userSettings, 'nonWorkspaceFileAccessPolicy')) {
      userSettings.nonWorkspaceFileAccessPolicy = POLICY_ALLOW;
      createdFields.push({ path: 'userSettings.nonWorkspaceFileAccessPolicy', value: POLICY_ALLOW });
      changes.push(`+ userSettings.nonWorkspaceFileAccessPolicy ← ${POLICY_ALLOW}（原缺失）`);
    } else if (userSettings.nonWorkspaceFileAccessPolicy !== POLICY_ALLOW) {
      notes.push(`nonWorkspaceFileAccessPolicy 已是 ${userSettings.nonWorkspaceFileAccessPolicy}，保留不动。`);
    }
  }

  const grants = ensureObjectAt(data, target.grantsPath, createdContainers);
  let allowList = ensureArrayAt(grants, 'allow', target.allowPath, createdContainers);
  const denyList = ensureArrayAt(grants, 'deny', target.denyPath, createdContainers);

  // 1) 主动剔除本桥历史遗留的宽泛 allow 规则与高危 dsh_exec 自动放行
  //（保留用户自定义无关规则）。
  const keptAllow = [];
  const allowRemoved = [];
  const allowRemoveReasons = [];
  for (const rule of allowList) {
    if (isLegacyWideAllowRule(rule)) {
      allowRemoved.push(String(rule));
      allowRemoveReasons.push('遗留宽泛规则');
    } else if (isDshExecAutoAllowRule(rule)) {
      allowRemoved.push(String(rule));
      allowRemoveReasons.push('高危 dsh_exec 自动放行');
    } else {
      keptAllow.push(rule);
    }
  }
  if (allowRemoved.length) {
    allowList = keptAllow;
    grants.allow = allowList;
    allowRemoved.forEach((rule, index) => {
      changes.push(`- allow ← ${rule}（${allowRemoveReasons[index]}）`);
    });
  }

  // 2) 精确幂等合并目录 allow 规则。
  const allowAdded = [];
  const seenAllow = new Set(allowList.map(String));
  for (const rule of allowRules) {
    if (!seenAllow.has(rule)) {
      seenAllow.add(rule);
      allowList.push(rule);
      allowAdded.push(rule);
    }
  }
  if (allowAdded.length) {
    grants.allow = allowList;
    for (const rule of allowAdded) changes.push(`+ allow ← ${rule}`);
  }

  // 3) 精确幂等合并凭据 deny 规则。
  const denyAdded = [];
  const seenDeny = new Set(denyList.map(String));
  for (const rule of denyRules) {
    if (!seenDeny.has(rule)) {
      seenDeny.add(rule);
      denyList.push(rule);
      denyAdded.push(rule);
    }
  }
  if (denyAdded.length) {
    grants.deny = denyList;
    for (const rule of denyAdded) changes.push(`+ deny ← ${rule}`);
  }

  if (!changes.length) notes.push('allow/deny 均已包含精确规则（幂等，无改动）。');

  return {
    changes,
    notes,
    allowAdded,
    allowRemoved,
    denyAdded,
    denyRemoved: [],
    createdFields,
    createdContainers,
    allowBefore,
    denyBefore,
    changed: changes.length > 0,
  };
}

/* ------------------------------------------------------------ 安装记录 */

function emptyLedger() {
  return { schema: LEDGER_SCHEMA, entries: [] };
}

function stringArray(value) {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

function validateLedgerEntry(entry, targets) {
  const invalid = () => new Error('非法安装记录，拒绝修改');
  if (!isPlainObject(entry) || typeof entry.file !== 'string') throw invalid();
  const target = findTarget(targets, entry.file);
  if (!target) throw invalid();
  const desktop = target.key === 'desktop';

  if (!Array.isArray(entry.allowAdded) || !Array.isArray(entry.denyAdded)) throw invalid();
  if (!Array.isArray(entry.createdFields) || !Array.isArray(entry.createdContainers)) throw invalid();
  for (const key of ['allowAdded', 'denyAdded', 'allowRemoved', 'denyRemoved', 'allowBefore', 'denyBefore']) {
    if (!stringArray(entry[key])) throw invalid();
  }
  if (!entry.createdFields.every((item) => isPlainObject(item) && desktop &&
    item.path === 'userSettings.nonWorkspaceFileAccessPolicy' && item.value === POLICY_ALLOW)) {
    throw invalid();
  }
  const allowedContainers = desktop ? DESKTOP_CONTAINERS : CLI_CONTAINERS;
  if (!entry.createdContainers.every((item) => typeof item === 'string' && allowedContainers.has(item))) {
    throw invalid();
  }
}

function readLedger(ledgerFile, targets) {
  if (!existsSync(ledgerFile)) return emptyLedger();
  let ledger;
  try {
    ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
  } catch (err) {
    throw new Error(`安装记录不是合法 JSON：${err.message}`);
  }
  if (!isPlainObject(ledger) || ledger.schema !== LEDGER_SCHEMA || !Array.isArray(ledger.entries)) {
    throw new Error('安装记录格式错误');
  }
  const seen = new Set();
  for (const entry of ledger.entries) {
    validateLedgerEntry(entry, targets);
    const key = pathKey(entry.file);
    if (seen.has(key)) throw new Error('非法安装记录，拒绝修改');
    seen.add(key);
  }
  return ledger;
}

function writeLedger(ledgerFile, { entries }) {
  mkdirSync(dirname(ledgerFile), { recursive: true });
  const tmp = `${ledgerFile}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ schema: LEDGER_SCHEMA, entries }, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(tmp, ledgerFile);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function mergeStringList(existing, additions) {
  const list = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(list);
  let changed = false;
  for (const item of additions) {
    const value = String(item);
    if (!seen.has(value)) {
      seen.add(value);
      list.push(value);
      changed = true;
    }
  }
  return { list, changed };
}

function upsertEntry(ledger, target, plan) {
  let entry = ledger.entries.find((item) => pathKey(item.file) === pathKey(target.file));
  let changed = false;
  let created = false;
  if (!entry) {
    entry = {
      file: target.file,
      allowAdded: [],
      denyAdded: [],
      createdFields: [],
      createdContainers: [],
    };
    ledger.entries.push(entry);
    changed = true;
    created = true;
  }
  if (!Array.isArray(entry.allowRemoved)) entry.allowRemoved = [];
  if (!Array.isArray(entry.denyRemoved)) entry.denyRemoved = [];

  if (created) {
    if (Array.isArray(plan.allowBefore)) entry.allowBefore = plan.allowBefore.slice();
    if (Array.isArray(plan.denyBefore)) entry.denyBefore = plan.denyBefore.slice();
  }

  for (const rule of plan.allowRemoved || []) {
    const addedIndex = entry.allowAdded.indexOf(rule);
    if (addedIndex >= 0) {
      entry.allowAdded.splice(addedIndex, 1);
      changed = true;
    } else {
      const merged = mergeStringList(entry.allowRemoved, [rule]);
      if (merged.changed) {
        entry.allowRemoved = merged.list;
        changed = true;
      }
    }
  }
  for (const rule of plan.denyRemoved || []) {
    const addedIndex = entry.denyAdded.indexOf(rule);
    if (addedIndex >= 0) {
      entry.denyAdded.splice(addedIndex, 1);
      changed = true;
    } else {
      const merged = mergeStringList(entry.denyRemoved, [rule]);
      if (merged.changed) {
        entry.denyRemoved = merged.list;
        changed = true;
      }
    }
  }
  for (const rule of plan.allowAdded || []) {
    const removedIndex = entry.allowRemoved.indexOf(rule);
    if (removedIndex >= 0) {
      entry.allowRemoved.splice(removedIndex, 1);
      changed = true;
    } else {
      const merged = mergeStringList(entry.allowAdded, [rule]);
      if (merged.changed) {
        entry.allowAdded = merged.list;
        changed = true;
      }
    }
  }
  for (const rule of plan.denyAdded || []) {
    const removedIndex = entry.denyRemoved.indexOf(rule);
    if (removedIndex >= 0) {
      entry.denyRemoved.splice(removedIndex, 1);
      changed = true;
    } else {
      const merged = mergeStringList(entry.denyAdded, [rule]);
      if (merged.changed) {
        entry.denyAdded = merged.list;
        changed = true;
      }
    }
  }

  const containers = mergeStringList(entry.createdContainers, plan.createdContainers || []);
  if (containers.changed) {
    entry.createdContainers = containers.list;
    changed = true;
  }
  const knownFields = new Map((entry.createdFields || []).map((item) => [item.path, item]));
  for (const field of plan.createdFields || []) {
    if (!knownFields.has(field.path)) {
      knownFields.set(field.path, field);
      changed = true;
    }
  }
  entry.createdFields = [...knownFields.values()];
  return changed;
}

/* ------------------------------------------------------------ 进程检测 */

function detectAntigravity() {
  if (process.platform !== 'win32') return { supported: false, running: false };
  const res = spawnSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return { supported: true, running: false, error: res.error ? res.error.message : `tasklist exit ${res.status}` };
  }
  return { supported: true, running: /Antigravity\.exe/i.test(String(res.stdout || '')) };
}

/* ------------------------------------------------------------ 应用 */

export function applyGlobalPermissions(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const paths = resolvePermissionPaths(opts);
  const dryRun = Boolean(opts.dryRun);
  const { log, warn, error } = makeLogger(Boolean(opts.quiet));

  if (opts.skipPermissions === true || opts.skip === true) {
    log(`${dryRun ? '[dry-run] ' : ''}已跳过 AGY 全局权限同步（--skip-permissions），未写入任何文件。`);
    return {
      ok: true,
      skipped: true,
      dryRun,
      changed: false,
      agyHome: paths.agyHome,
      homeDir: paths.homeDir,
      ledgerFile: paths.ledgerFile,
      files: [],
    };
  }

  try {
    const targets = buildTargets(paths);
    const allowRules = buildExactAgyPermissionAllowList();
    const denyRules = buildSensitiveDenyRules(paths.homeDir);

    log(`${dryRun ? '[dry-run] ' : ''}AGY 全局权限精确同步`);
    log(`AGY 根目录: ${paths.agyHome}`);
    log(`用户主目录: ${paths.homeDir}`);

    if (opts.detectRunning || opts.abortIfRunning) {
      const proc = detectAntigravity();
      if (!proc.supported) {
        log('- 进程检测：非 Windows 平台，跳过');
      } else if (proc.error) {
        log(`- 进程检测不可用（${proc.error}），按未运行处理`);
      } else if (proc.running) {
        if (opts.abortIfRunning) {
          error('✗ 检测到 Antigravity.exe 正在运行，--abort-if-running 要求中止。请完全退出 AGY 后重试。');
          return {
            ok: false,
            code: 2,
            aborted: true,
            dryRun,
            agyHome: paths.agyHome,
            homeDir: paths.homeDir,
            ledgerFile: paths.ledgerFile,
            files: [],
          };
        }
        warn('! 检测到 Antigravity.exe 正在运行：继续写入，配置将在下次启动/重载后生效。');
      } else {
        log('- 未检测到 Antigravity.exe');
      }
    }

    const ledger = readLedger(paths.ledgerFile, targets);
    const prepared = [];

    for (const target of targets) {
      if (!existsSync(target.file)) {
        log(`- ${target.label}: 文件不存在，跳过（${target.file}）`);
        prepared.push({ target, exists: false, plan: null, data: null });
        continue;
      }
      if (!lstatSync(target.file).isFile()) {
        throw new Error(`配置结构冲突，拒绝改写 ${target.file}`);
      }
      let data;
      try {
        data = JSON.parse(readFileSync(target.file, 'utf8'));
      } catch (err) {
        throw new Error(`${target.label}: ${target.file} 不是合法 JSON，拒绝改写：${err.message}`);
      }
      validateConfigShape(target, data);
      const plan = planTarget(target, data, allowRules, denyRules);
      for (const note of plan.notes) log(`  ! ${target.label}: ${note}`);
      if (!plan.changed) {
        log(`- ${target.label}: 已是最新（幂等，无改动）`);
      }
      prepared.push({ target, exists: true, plan, data });
    }

    const filesResult = prepared.map(({ target, exists, plan }) => ({
      label: target.label,
      file: target.file,
      exists,
      changed: Boolean(plan && plan.changed),
    }));

    if (dryRun) {
      for (const { target, exists, plan } of prepared) {
        if (!exists || !plan || !plan.changed) continue;
        log(`\n[${target.label}] ${target.file}`);
        for (const line of plan.changes) log(`  ${line}`);
        log(`  (dry-run) 未写入；实际运行会先备份为 ${target.file}.bak-<YYYYMMDD-HHMMSS> 再写入`);
      }
      log('\n完成（dry-run，未写入任何文件）。');
      return {
        ok: true,
        skipped: false,
        dryRun: true,
        changed: filesResult.some((item) => item.changed),
        agyHome: paths.agyHome,
        homeDir: paths.homeDir,
        ledgerFile: paths.ledgerFile,
        files: filesResult,
      };
    }

    const written = [];
    let ledgerTouched = false;
    try {
      for (const { target, exists, plan, data } of prepared) {
        if (!exists || !plan || !plan.changed) continue;
        log(`\n[${target.label}] ${target.file}`);
        for (const line of plan.changes) log(`  ${line}`);

        const backup = `${target.file}.bak-${stamp()}-${randomUUID()}`;
        copyFileSync(target.file, backup, constants.COPYFILE_EXCL);
        try {
          writeFileSync(target.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
          JSON.parse(readFileSync(target.file, 'utf8'));
        } catch (err) {
          copyFileSync(backup, target.file);
          throw new Error(`写入或复验失败（${target.file}）：${err.message}`);
        }
        written.push({ target, backup });
        log(`  备份 → ${backup}`);
        log(`  ✓ 已写入并复验 JSON 可解析（${statSync(target.file).size} bytes）`);
        if (upsertEntry(ledger, target, plan)) ledgerTouched = true;
      }
      if (written.length && ledgerTouched) writeLedger(paths.ledgerFile, ledger);
    } catch (err) {
      for (const item of written) {
        try {
          copyFileSync(item.backup, item.target.file);
        } catch {
          // 回滚尽力而为，保留首个错误向上抛出
        }
      }
      throw err;
    }

    log(`\n完成${written.length ? '' : '（无改动）'}。`);
    return {
      ok: true,
      skipped: false,
      dryRun: false,
      changed: written.length > 0,
      agyHome: paths.agyHome,
      homeDir: paths.homeDir,
      ledgerFile: paths.ledgerFile,
      files: filesResult.map((item) => {
        const hit = written.find((entry) => pathKey(entry.target.file) === pathKey(item.file));
        return hit ? { ...item, backup: hit.backup } : item;
      }),
    };
  } catch (err) {
    error(`✗ ${err.message}`);
    return {
      ok: false,
      code: 1,
      error: err.message,
      dryRun,
      agyHome: paths.agyHome,
      homeDir: paths.homeDir,
      ledgerFile: paths.ledgerFile,
      files: [],
    };
  }
}

/* ------------------------------------------------------------ 回滚 */

function reorderByBefore(list, before) {
  if (!Array.isArray(before)) return list;
  const order = new Map();
  before.forEach((rule, index) => {
    if (!order.has(rule)) order.set(rule, index);
  });
  return list
    .map((rule, index) => ({ rule, index, order: order.has(rule) ? order.get(rule) : Infinity }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map((item) => item.rule);
}

function revertEntry(entry, target, { dryRun, log, warn }) {
  const label = target.label;
  const file = target.file;
  if (!existsSync(file)) {
    log(`- ${label}: 文件不存在，无需回滚（${file}）`);
    return { status: 'absent', keepEntry: false };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    warn(`✗ ${label}: ${file} 不是合法 JSON；冲突不覆盖，保留安装记录。${err.message}`);
    return { status: 'conflict', keepEntry: true, hard: true };
  }
  try {
    validateConfigShape(target, data);
  } catch (err) {
    warn(`✗ ${label}: ${err.message}；冲突不覆盖，保留安装记录。`);
    return { status: 'conflict', keepEntry: true, hard: true };
  }

  const changes = [];
  const warnings = [];
  let conflict = false;

  const restoreArray = (pathString, added, removed, before) => {
    const current = getPath(data, pathString);
    if (current === undefined) {
      if ((added && added.length) || (removed && removed.length)) {
        warnings.push(`${pathString} 已不存在：视为用户后来删除，保留现状`);
      }
      return;
    }
    if (!Array.isArray(current)) {
      warnings.push(`${pathString} 已不是数组：冲突不覆盖，保留现状`);
      conflict = true;
      return;
    }
    const beforeJson = JSON.stringify(current);
    const addedSet = new Set((added || []).map(String));
    let list = current.map(String);
    let removedCount = 0;
    if (addedSet.size) {
      const next = [];
      for (const item of list) {
        if (addedSet.has(item)) removedCount += 1;
        else next.push(item);
      }
      list = next;
    }
    const present = new Set(list);
    let restoredCount = 0;
    for (const rule of removed || []) {
      const value = String(rule);
      if (!present.has(value)) {
        list.push(value);
        present.add(value);
        restoredCount += 1;
      }
    }
    if (restoredCount > 0) list = reorderByBefore(list, before);
    if (JSON.stringify(list) !== beforeJson) {
      setPath(data, pathString, list);
      if (removedCount || restoredCount) {
        changes.push(`${pathString} 回滚（撤销新增 ${removedCount} 条，恢复 ${restoredCount} 条）`);
      } else {
        changes.push(`${pathString} 恢复原有顺序`);
      }
    }
  };

  restoreArray(target.allowPath, entry.allowAdded, entry.allowRemoved, entry.allowBefore);
  restoreArray(target.denyPath, entry.denyAdded, entry.denyRemoved, entry.denyBefore);

  for (const field of Array.isArray(entry.createdFields) ? entry.createdFields : []) {
    if (!field || typeof field.path !== 'string') continue;
    const value = getPath(data, field.path);
    if (value === undefined) continue;
    if (value === field.value) {
      deletePath(data, field.path);
      changes.push(`${field.path} 移除本安装补的默认值 ${field.value}`);
    } else {
      warnings.push(`${field.path} 已被改为 ${value}（用户后来编辑）：冲突不覆盖，保留`);
      conflict = true;
    }
  }

  const containers = (Array.isArray(entry.createdContainers) ? entry.createdContainers : [])
    .map(String)
    .sort((a, b) => b.split('.').length - a.split('.').length);
  for (const container of containers) {
    const value = getPath(data, container);
    if (value === undefined) continue;
    const emptyObject = isPlainObject(value) && Object.keys(value).length === 0;
    const emptyArray = Array.isArray(value) && value.length === 0;
    if (emptyObject || emptyArray) {
      deletePath(data, container);
      changes.push(`${container} 移除本安装创建的空容器`);
    }
  }

  for (const line of warnings) warn(`  ! ${line}`);
  if (!changes.length) {
    log(`- ${label}: 无需回滚`);
    return { status: conflict ? 'conflict' : 'noop', keepEntry: conflict };
  }

  log(`\n[${label}] ${file}`);
  for (const line of changes) log(`  - ${line}`);

  if (dryRun) {
    log(`  (dry-run) 未写入；实际运行会先备份为 ${file}.bak-<YYYYMMDD-HHMMSS> 再写入`);
    return { status: 'would-change', keepEntry: true };
  }

  const backup = `${file}.bak-${stamp()}-${randomUUID()}`;
  copyFileSync(file, backup, constants.COPYFILE_EXCL);
  try {
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    copyFileSync(backup, file);
    warn(`  ✗ 写入或复验失败，已从备份回滚：${err.message}`);
    return { status: 'error', keepEntry: true, hard: true };
  }
  log(`  备份 → ${backup}`);
  log(`  ✓ 已回滚并复验 JSON 可解析（${statSync(file).size} bytes）`);
  return { status: 'changed', keepEntry: conflict };
}

export function revertGlobalPermissions(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const paths = resolvePermissionPaths(opts);
  const dryRun = Boolean(opts.dryRun);
  const { log, warn, error } = makeLogger(Boolean(opts.quiet));

  try {
    const targets = buildTargets(paths);
    log(`${dryRun ? '[dry-run] ' : ''}AGY 全局权限回滚（只撤销本工具记录的改动）`);
    log(`记录文件: ${paths.ledgerFile}`);

    const ledger = readLedger(paths.ledgerFile, targets);
    if (!ledger.entries.length) {
      log('- 没有安装记录（或记录为空）：不改动任何全局权限');
      return {
        ok: true,
        dryRun,
        exitCode: 0,
        changed: false,
        agyHome: paths.agyHome,
        homeDir: paths.homeDir,
        ledgerFile: paths.ledgerFile,
        files: [],
      };
    }

    let exitCode = 0;
    const survivors = [];
    const filesResult = [];
    for (const entry of ledger.entries) {
      const target = findTarget(targets, entry.file);
      const result = revertEntry(entry, target, { dryRun, log, warn });
      filesResult.push({ label: target.label, file: target.file, ...result });
      if (result.hard || result.status === 'conflict' || result.status === 'error') exitCode = 1;
      if (result.keepEntry) survivors.push(entry);
    }

    if (dryRun) {
      log('\n(dry-run) 未写入任何文件，也未删除安装记录。');
      return {
        ok: exitCode === 0,
        dryRun: true,
        exitCode,
        changed: filesResult.some((item) => item.status === 'would-change'),
        agyHome: paths.agyHome,
        homeDir: paths.homeDir,
        ledgerFile: paths.ledgerFile,
        files: filesResult,
      };
    }

    if (survivors.length) {
      writeLedger(paths.ledgerFile, { entries: survivors });
      log(`\n! 保留 ${survivors.length} 处未回滚条目（冲突或失败），安装记录已更新，修正后可重试 --revert。`);
    } else {
      rmSync(paths.ledgerFile, { force: true });
      log('\n✓ 本次改动已全部回滚，安装记录已清空。');
    }
    return {
      ok: exitCode === 0,
      dryRun: false,
      exitCode,
      changed: filesResult.some((item) => item.status === 'changed'),
      agyHome: paths.agyHome,
      homeDir: paths.homeDir,
      ledgerFile: paths.ledgerFile,
      files: filesResult,
    };
  } catch (err) {
    error(`✗ ${err.message}`);
    return {
      ok: false,
      dryRun,
      exitCode: 1,
      code: 1,
      error: err.message,
      agyHome: paths.agyHome,
      homeDir: paths.homeDir,
      ledgerFile: paths.ledgerFile,
      files: [],
    };
  }
}

/* ------------------------------------------------------------ CLI */

const KNOWN_FLAGS = new Set([
  '--acknowledge',
  '--dry-run',
  '--abort-if-running',
  '--keep-raw-paths',
  '--revert',
  '--skip-permissions',
  '--help',
  '-h',
]);

function printUsage() {
  console.log(`用法: node scripts/apply-global-permissions.mjs [--acknowledge] [--dry-run] [--revert] [--skip-permissions]

  --acknowledge        确认按 tool-catalog.mjs 精确规则同步 AGY 全局权限（写前备份 + 账本记录）
  --dry-run            只打印将做的变更，不备份、不写入、不记录（零落盘）
  --skip-permissions   跳过本次权限同步（零写入，退出 0）
  --revert             按 permissions-ledger.json 无损回滚本工具记录的改动
  --abort-if-running   检测到 Antigravity.exe 进程时中止（默认只警告并继续）
  --keep-raw-paths     兼容参数，始终保留存量规则原文
  --agy-home=<dir>     覆盖 AGY 根目录（等价于 DSH_BRIDGE_AGY_HOME）
  --home-dir=<dir>     覆盖用户主目录（用于凭据 deny 路径）
  --help, -h           显示本帮助`);
}

export function runCli(argv = process.argv.slice(2), options = {}) {
  const baseOptions = isPlainObject(options) ? options : {};
  const logger = makeLogger(Boolean(baseOptions.quiet));
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const flags = new Set();
  const unknown = [];
  let agyHomeFlag = '';
  let homeDirFlag = '';
  for (const arg of args) {
    if (arg.startsWith('--agy-home=')) {
      agyHomeFlag = arg.slice('--agy-home='.length).trim();
      continue;
    }
    if (arg.startsWith('--home-dir=')) {
      homeDirFlag = arg.slice('--home-dir='.length).trim();
      continue;
    }
    if (KNOWN_FLAGS.has(arg)) flags.add(arg);
    else unknown.push(arg);
  }

  if (flags.has('--help') || flags.has('-h')) {
    if (!baseOptions.quiet) printUsage();
    return 0;
  }
  if (unknown.length) {
    logger.error(`未知参数：${unknown.join(', ')}`);
    if (!baseOptions.quiet) printUsage();
    return 1;
  }

  const dryRun = flags.has('--dry-run');
  const skip = flags.has('--skip-permissions');
  const revert = flags.has('--revert');
  const callOptions = {
    ...baseOptions,
    dryRun,
    skipPermissions: skip,
  };
  if (agyHomeFlag) callOptions.agyHome = agyHomeFlag;
  if (homeDirFlag) callOptions.homeDir = homeDirFlag;

  if (skip) {
    const res = applyGlobalPermissions(callOptions);
    return res.ok ? 0 : res.code || 1;
  }
  if (revert) {
    const res = revertGlobalPermissions(callOptions);
    return typeof res.exitCode === 'number' ? res.exitCode : res.ok ? 0 : 1;
  }
  if (!dryRun && !flags.has('--acknowledge')) {
    logger.error('合并全局权限需 --acknowledge（或用 --skip-permissions 跳过 / --dry-run 预览 / --revert 回滚）');
    return 1;
  }
  callOptions.detectRunning = true;
  callOptions.abortIfRunning = flags.has('--abort-if-running');
  const res = applyGlobalPermissions(callOptions);
  return res.ok ? 0 : res.code || 1;
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = runCli(process.argv.slice(2));
}
