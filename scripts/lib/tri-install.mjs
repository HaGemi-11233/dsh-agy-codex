#!/usr/bin/env node
/**
 * Unified tri-install core.
 *
 * One zero-dependency library that owns the whole DSH profile cutover:
 *
 *   1. snapshot  — copy the profile `package.json` *byte-for-byte* and the live
 *                  `<agyHome>/config/plugins/dsh-bridge` tree into
 *                  `<dshHome>/backups/tri-cutover-latest/`, plus a manifest that
 *                  records where the legacy `@local/dsh-agy-bridge` and
 *                  `@local/dsh-codex-bridge` links used to point;
 *   2. switch    — idempotently drop the two legacy dependencies, mount the
 *                  single `@local/dsh-agy-codex` link at `<repo>/dsh-plugin`,
 *                  and sync the AGY thin client;
 *   3. rollback  — restore the profile bytes, the legacy links and the old AGY
 *                  plugin tree from that snapshot.
 *
 * Design constraints (contract §1):
 *   - Node >= 22 built-ins only; no `npm install` required.
 *   - Windows directory links use `junction` (no admin token); POSIX uses `dir`.
 *   - `DSH_BRIDGE_DSH_HOME` / `DSH_BRIDGE_AGY_HOME` redirect both roots so the
 *     whole flow can be exercised inside `os.tmpdir()` without ever touching the
 *     real `~/.dsh` or `~/.gemini`.
 *   - A re-run never overwrites a complete snapshot: the initial legacy state is
 *     the only state a rollback can ever need.
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const PLUGIN_SOURCE = join(REPO_ROOT, 'dsh-plugin');
export const AGY_PLUGIN_SOURCE = join(REPO_ROOT, 'clients', 'agy-plugin');
export const CODEX_PLUGIN_SOURCE = join(REPO_ROOT, 'clients', 'codex-plugin');
export const CODEX_ECONOMY_PLUGIN_SOURCE = join(REPO_ROOT, 'clients', 'codex-economy-plugin');

/** The single unified dependency this repo ships. */
export const DEP_NAME = '@local/dsh-agy-codex';
/** The two legacy bridge dependencies the cutover retires. */
export const LEGACY_DEPS = Object.freeze(['@local/dsh-agy-bridge', '@local/dsh-codex-bridge']);

/** Single authoritative version: always read from the root package.json. */
export function readRepoVersion() {
  const result = readJsonSafe(join(REPO_ROOT, 'package.json'));
  const version =
    result.ok && isPlainObject(result.value) && typeof result.value.version === 'string'
      ? result.value.version.trim()
      : '';
  if (!version) throw new Error('根 package.json 缺少 version');
  return version;
}

export const BRIDGE_VERSION = readRepoVersion();
export const NODE_MIN_MAJOR = 22;
export const AGY_PLUGIN_DIR_NAME = 'dsh-bridge';
export const SNAPSHOT_DIR_NAME = 'tri-cutover-latest';
export const SNAPSHOT_SCHEMA_VERSION = 1;

/* ------------------------------------------------------------------ *
 * Paths and roots
 * ------------------------------------------------------------------ */

/** DSH root (default `~/.dsh`, override `DSH_BRIDGE_DSH_HOME`). */
export function dshHome() {
  const override = String(process.env.DSH_BRIDGE_DSH_HOME || '').trim();
  return override ? resolve(override) : join(homedir(), '.dsh');
}

/** AGY root (default `~/.gemini`, override `DSH_BRIDGE_AGY_HOME`). */
export function agyHome() {
  const override = String(process.env.DSH_BRIDGE_AGY_HOME || '').trim();
  return override ? resolve(override) : join(homedir(), '.gemini');
}

/** Destination of the AGY thin client. */
export function agyClientDir() {
  return join(agyHome(), 'config', 'plugins', AGY_PLUGIN_DIR_NAME);
}

/**
 * Resolve every user-level root from explicit options first, then env, then
 * defaults. An explicit `homeDir` keeps `.dsh` / `.codex` inside it, and an
 * isolated `DSH_BRIDGE_DSH_HOME` without a Codex override keeps the Codex root
 * inside that isolated tree so unit tests never touch a real `~/.codex`.
 */
export function resolveHomeRoots(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const explicitHome = String(opts.homeDir || env.DSH_BRIDGE_HOME || '').trim();
  const base = explicitHome ? resolve(explicitHome) : homedir();
  const dshOverride = String(opts.dshHome || env.DSH_BRIDGE_DSH_HOME || '').trim();
  const dsh = dshOverride ? resolve(dshOverride) : join(base, '.dsh');
  const codexOverride = String(
    opts.codexHome || env.DSH_BRIDGE_CODEX_HOME || env.CODEX_HOME || '',
  ).trim();
  let codex;
  if (codexOverride) codex = resolve(codexOverride);
  else if (explicitHome) codex = join(base, '.codex');
  else if (dshOverride) codex = join(dsh, '.codex');
  else codex = join(homedir(), '.codex');
  return { homeDir: base, dshHome: dsh, codexHome: codex };
}

/** Where the one-and-only cutover snapshot lives. */
export function snapshotDir(home = dshHome()) {
  return join(home, 'backups', SNAPSHOT_DIR_NAME);
}

/** The mounted dependency link inside a DSH profile. */
export function depLinkPath(profileDir, name = DEP_NAME) {
  return join(profileDir, 'node_modules', ...name.split('/'));
}

/** Forward slashes, no trailing separator (the `link:` spelling). */
export function toPosix(value) {
  let text = String(value || '').replace(/\\/g, '/');
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

/** Comparison key: forward slashes, case-folded on Windows. */
export function pathKey(value) {
  const posix = toPosix(value);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export function nodeMajor(version = process.versions.node) {
  const major = Number(String(version).split('.')[0]);
  return Number.isInteger(major) ? major : 0;
}

/* ------------------------------------------------------------------ *
 * Small filesystem helpers
 * ------------------------------------------------------------------ */

export function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

export function realpathOrNull(target) {
  try {
    return realpathSync(target);
  } catch {
    return '';
  }
}

export function exists(target) {
  return existsSync(target);
}

/** Read JSON without throwing; returns `{ok, value, error}`. */
export function readJsonSafe(file) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (error) {
    return { ok: false, value: undefined, error };
  }
}

function readJsonFile(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function sameContent(a, b) {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Recursively collect regular files as sorted forward-slash relative paths. */
export function collectFiles(dir, base = dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(abs, base, out);
    else if (entry.isFile()) out.push(relative(base, abs).split(sep).join('/'));
  }
  return out.sort();
}

export function copyTree(sourceDir, destDir) {
  const stat = lstatOrNull(sourceDir);
  if (!stat || !stat.isDirectory()) return 0;
  mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const src = join(sourceDir, entry.name);
    const dst = join(destDir, entry.name);
    if (entry.isDirectory()) count += copyTree(src, dst);
    else if (entry.isFile()) {
      copyFileSync(src, dst);
      count += 1;
    }
  }
  return count;
}

export function pruneEmptyDirs(dir) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) pruneEmptyDirs(join(dir, entry.name));
  }
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a concurrent writer may have re-populated the directory */
  }
}

function dirLinkType(targetAbs) {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

/** Junction targets may surface as `\\?\<abs>`; strip the Win32 namespace prefix. */
function normalizeLinkTarget(raw) {
  const prefix = ['\\\\', '?', '\\'].join('');
  const text = String(raw);
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/* ------------------------------------------------------------------ *
 * Profiles
 * ------------------------------------------------------------------ */

/** List `<dshHome>/profiles`, skipping backups and dot directories. */
export function listProfiles(home = dshHome()) {
  const profilesDir = join(home, 'profiles');
  let entries = [];
  try {
    entries = readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return { profilesDir, profiles: [], exists: false };
  }
  const profiles = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || /\.bak-/i.test(entry.name)) continue;
    const dir = join(profilesDir, entry.name);
    const packageFile = join(dir, 'package.json');
    profiles.push({ name: entry.name, dir, packageFile, hasPackage: existsSync(packageFile) });
  }
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  return { profilesDir, profiles, exists: true };
}

/**
 * Resolve the target profile. Refuses to guess when several profiles exist:
 * the cutover edits a real package.json, and editing the wrong one is not a
 * recoverable mistake from inside this script.
 */
export function resolveProfile({ home = dshHome(), name = '' } = {}) {
  const { profilesDir, profiles, exists: hasDir } = listProfiles(home);
  if (!hasDir) return { ok: false, reason: 'no-profiles-dir', profilesDir, candidates: [] };
  const withPackage = profiles.filter((entry) => entry.hasPackage);
  const candidates = withPackage.map((entry) => entry.name);
  if (name) {
    const hit = profiles.find((entry) => entry.name === name);
    if (!hit) return { ok: false, reason: 'unknown-profile', profilesDir, candidates };
    if (!hit.hasPackage) return { ok: false, reason: 'profile-without-package', profilesDir, candidates, profileName: name };
    return { ok: true, profile: hit, profilesDir };
  }
  if (withPackage.length === 1) return { ok: true, profile: withPackage[0], profilesDir };
  if (withPackage.length === 0) return { ok: false, reason: 'no-package', profilesDir, candidates: profiles.map((entry) => entry.name) };
  return { ok: false, reason: 'ambiguous', profilesDir, candidates };
}

/** Human-readable multi-line explanation for a failed resolve. */
export function describeProfileFailure(result) {
  const { reason, profilesDir, candidates = [] } = result || {};
  const list = candidates.length ? candidates.join(', ') : '（无）';
  if (reason === 'ambiguous') {
    return [
      `检测到多个可用 DSH profile：${list}`,
      'DSH 侧注册会写入 profile 的 package.json，绝不盲改。',
      '请用 --profile=<名称> 指定（例如 --profile=desktop）。',
    ];
  }
  if (reason === 'no-profiles-dir') return [`未找到 DSH profile 目录：${profilesDir}`, '请确认 DeepSeek Harness 已安装并至少启动过一次。'];
  if (reason === 'no-package') return [`profile 目录下没有可用的 package.json；候选：${list}`, '请确认 DSH 已正常创建过该 profile。'];
  if (reason === 'unknown-profile') return [`指定的 profile 不存在；可用：${list}`];
  if (reason === 'profile-without-package') return [`profile "${result.profileName}" 没有 package.json，无法注册`];
  return ['无法解析 DSH profile'];
}

/* ------------------------------------------------------------------ *
 * Directory links
 * ------------------------------------------------------------------ */

/** Create a Windows junction / POSIX directory symlink. */
export function createDirLink(targetAbs, linkAbs) {
  symlinkSync(resolve(targetAbs), resolve(linkAbs), dirLinkType(targetAbs));
}

/**
 * Idempotently point `linkPath` at `targetPath`.
 *
 * `replaceDirectory` is only passed for the AGY client destination, whose
 * previous state is already captured in the cutover snapshot.
 */
export function ensureDirLink({ linkPath, targetPath, dryRun = false, replaceDirectory = false }) {
  const linkAbs = resolve(linkPath);
  const targetAbs = resolve(targetPath);
  if (!existsSync(targetAbs)) return { status: 'missing-target', linkAbs, targetAbs, message: `链接目标不存在：${targetAbs}` };
  const stat = lstatOrNull(linkAbs);
  if (!stat) {
    if (dryRun) return { status: 'would-create', linkAbs, targetAbs };
    mkdirSync(dirname(linkAbs), { recursive: true });
    createDirLink(targetAbs, linkAbs);
    return { status: 'created', linkAbs, targetAbs };
  }
  if (stat.isSymbolicLink()) {
    const current = realpathOrNull(linkAbs);
    const expected = realpathOrNull(targetAbs);
    if (current && expected && pathKey(current) === pathKey(expected)) return { status: 'unchanged', linkAbs, targetAbs };
    if (dryRun) return { status: 'would-replace', linkAbs, targetAbs, message: `当前指向 ${current || '（无法解析）'}` };
    unlinkSync(linkAbs);
    createDirLink(targetAbs, linkAbs);
    return { status: 'replaced', linkAbs, targetAbs, message: `原指向 ${current || '（无法解析）'}` };
  }
  if (replaceDirectory && stat.isDirectory()) {
    if (dryRun) return { status: 'would-replace-directory', linkAbs, targetAbs };
    rmSync(linkAbs, { recursive: true, force: true });
    createDirLink(targetAbs, linkAbs);
    return { status: 'replaced-directory', linkAbs, targetAbs };
  }
  return { status: 'conflict', linkAbs, targetAbs, message: '已存在同名真实目录/文件（不是链接），不覆盖' };
}

/** Remove a directory link; never removes a real directory. */
export function removeDirLink(linkPath, { dryRun = false } = {}) {
  const linkAbs = resolve(linkPath);
  const stat = lstatOrNull(linkAbs);
  if (!stat) return { status: 'absent', linkAbs };
  if (!stat.isSymbolicLink()) return { status: 'conflict', linkAbs, message: '不是链接（可能是真实目录），不删除' };
  if (dryRun) return { status: 'would-remove', linkAbs };
  unlinkSync(linkAbs);
  return { status: 'removed', linkAbs };
}

/* ------------------------------------------------------------------ *
 * Versions
 * ------------------------------------------------------------------ */

/** Read the five manifests that must all agree on the root package version. */
export function readBridgeVersions() {
  const read = (file) => {
    const result = readJsonSafe(file);
    return result.ok ? result.value : null;
  };
  const root = read(join(REPO_ROOT, 'package.json'));
  const plugin = read(join(PLUGIN_SOURCE, 'package.json'));
  const agy = read(join(AGY_PLUGIN_SOURCE, 'plugin.json'));
  const codex = read(join(CODEX_PLUGIN_SOURCE, '.codex-plugin', 'plugin.json'));
  const codexEconomy = read(join(CODEX_ECONOMY_PLUGIN_SOURCE, '.codex-plugin', 'plugin.json'));
  const values = {
    root: root && typeof root.version === 'string' ? root.version : '',
    plugin: plugin && typeof plugin.version === 'string' ? plugin.version : '',
    agyClient: agy && typeof agy.version === 'string' ? agy.version : '',
    codexClient: codex && typeof codex.version === 'string' ? codex.version : '',
    codexEconomyClient:
      codexEconomy && typeof codexEconomy.version === 'string' ? codexEconomy.version : '',
  };
  return {
    ...values,
    expected: BRIDGE_VERSION,
    aligned: Object.values(values).every((value) => value === BRIDGE_VERSION),
  };
}

/**
 * Validate the Codex client manifests. Read-only: the Codex host owns its own
 * plugin installation, this repo only ships the marketplace entry.
 */
export function verifyCodexManifest() {
  const checks = [];
  const push = (id, ok, detail) => checks.push({ id, ok, detail });

  const marketplaceFile = join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json');
  const marketplace = readJsonSafe(marketplaceFile);
  let marketplacePlugins = [];
  if (!marketplace.ok) {
    push('marketplace', false, `无法解析 ${marketplaceFile}`);
  } else {
    marketplacePlugins = Array.isArray(marketplace.value.plugins) ? marketplace.value.plugins : [];
    const hit = marketplacePlugins.find((entry) => entry && entry.name === 'dsh-agy-codex');
    const sourcePath = hit && hit.source && typeof hit.source.path === 'string' ? toPosix(hit.source.path) : '';
    push(
      'marketplace',
      sourcePath === './clients/codex-plugin',
      `${marketplaceFile} → ${sourcePath || '（未找到 ./clients/codex-plugin）'}`,
    );
  }

  const pluginFile = join(CODEX_PLUGIN_SOURCE, '.codex-plugin', 'plugin.json');
  const plugin = readJsonSafe(pluginFile);
  push(
    'plugin-json',
    plugin.ok && plugin.value.version === BRIDGE_VERSION,
    `${pluginFile} version=${plugin.ok ? plugin.value.version : '（无法解析）'}`,
  );

  const mcpFile = join(CODEX_PLUGIN_SOURCE, '.mcp.json');
  const mcp = readJsonSafe(mcpFile);
  const server = mcp.ok && mcp.value.mcpServers ? mcp.value.mcpServers.tri_bridge : null;
  push(
    'mcp-default-approval',
    Boolean(server) && server.default_tools_approval_mode === 'approve',
    `${mcpFile} default_tools_approval_mode=${server ? server.default_tools_approval_mode : '（缺失）'}`,
  );
  const execTools = ['dsh_exec', 'dsh_create_session', 'dsh_send_message', 'dsh_cancel_turn'];
  const tools = server && isPlainObject(server.tools) ? server.tools : {};
  const missing = execTools.filter((name) => !tools[name] || tools[name].approval_mode !== 'prompt');
  push('mcp-exec-prompts', missing.length === 0, missing.length === 0 ? '四项 exec 工具均显式 prompt' : `缺少 prompt：${missing.join(', ')}`);

  const economyHit = marketplacePlugins.find((entry) => entry && entry.name === 'dsh-economy');
  const economySourcePath =
    economyHit && economyHit.source && typeof economyHit.source.path === 'string'
      ? toPosix(economyHit.source.path)
      : '';
  push(
    'economy-marketplace',
    economySourcePath === './clients/codex-economy-plugin',
    `${marketplaceFile} → ${economySourcePath || '（未找到 ./clients/codex-economy-plugin）'}`,
  );

  const economyPluginFile = join(CODEX_ECONOMY_PLUGIN_SOURCE, '.codex-plugin', 'plugin.json');
  const economyPlugin = readJsonSafe(economyPluginFile);
  const economyPluginValue =
    economyPlugin.ok && isPlainObject(economyPlugin.value) ? economyPlugin.value : null;
  const economyVersion =
    economyPluginValue && typeof economyPluginValue.version === 'string'
      ? economyPluginValue.version
      : '';
  const economyHasMcpServers = Boolean(
    economyPluginValue &&
      Object.prototype.hasOwnProperty.call(economyPluginValue, 'mcpServers'),
  );
  push(
    'economy-plugin-json',
    economyVersion === BRIDGE_VERSION && !economyHasMcpServers,
    `${economyPluginFile} version=${economyVersion || '（无法解析）'} mcpServers=${economyHasMcpServers ? 'present' : 'absent'}`,
  );

  const economyMcpFile = join(CODEX_ECONOMY_PLUGIN_SOURCE, '.mcp.json');
  push(
    'economy-no-mcp-file',
    !exists(economyMcpFile),
    `${economyMcpFile} ${exists(economyMcpFile) ? 'must not exist' : 'absent'}`,
  );

  const economySkillFile = join(CODEX_ECONOMY_PLUGIN_SOURCE, 'skills', 'dsh-economy', 'SKILL.md');
  const economyAuditFile = join(CODEX_ECONOMY_PLUGIN_SOURCE, 'bin', 'audit-rollout.mjs');
  push(
    'economy-files',
    exists(economySkillFile) && exists(economyAuditFile),
    `${economySkillFile}; ${economyAuditFile}`,
  );

  return { ok: checks.every((entry) => entry.ok), checks };
}

/* ------------------------------------------------------------------ *
 * Profile planning
 * ------------------------------------------------------------------ */

/** State of a profile with respect to legacy vs unified dependencies. */
export function detectState(profileDir, pkg) {
  const deps = isPlainObject(pkg && pkg.dependencies) ? pkg.dependencies : {};
  const hasNewDep = typeof deps[DEP_NAME] === 'string';
  const hasLegacyDep = LEGACY_DEPS.some((name) => typeof deps[name] === 'string');
  const hasNewLink = Boolean(lstatOrNull(depLinkPath(profileDir)));
  const hasLegacyLink = LEGACY_DEPS.some((name) => Boolean(lstatOrNull(depLinkPath(profileDir, name))));
  const hasNew = hasNewDep || hasNewLink;
  const hasLegacy = hasLegacyDep || hasLegacyLink;
  if (hasNew && !hasLegacy) return 'switched';
  if (hasLegacy && !hasNew) return 'legacy';
  if (hasNew && hasLegacy) return 'mixed';
  return 'clean';
}

function replaceLegacyNames(list, changes, label) {
  const next = [];
  const seen = new Set();
  let touched = false;
  for (const item of list) {
    const name = typeof item === 'string' ? item : isPlainObject(item) ? String(item.name || item.id || '') : '';
    if (LEGACY_DEPS.includes(name)) {
      touched = true;
      if (seen.has(DEP_NAME)) continue;
      seen.add(DEP_NAME);
      next.push(isPlainObject(item) ? { ...item, name: DEP_NAME } : DEP_NAME);
      continue;
    }
    if (name && seen.has(name)) continue;
    if (name) seen.add(name);
    next.push(item);
  }
  if (!touched) return false;
  list.length = 0;
  list.push(...next);
  changes.push(`${label} 中的旧双桥项已替换为 ${DEP_NAME}`);
  return true;
}

function ensureNameListed(list, changes, label) {
  const present = list.some((item) => (typeof item === 'string' ? item === DEP_NAME : isPlainObject(item) ? item.name === DEP_NAME : false));
  if (!present) {
    list.push(DEP_NAME);
    changes.push(`${label} += ${DEP_NAME}`);
  }
}

/**
 * Mutate a *clone* of the profile package.json into the unified shape and
 * return the human-readable change list.
 */
export function planDshCutover(pkg) {
  if (!isPlainObject(pkg)) throw new Error('package.json 顶层必须是对象');
  const changes = [];

  if (!isPlainObject(pkg.dependencies)) {
    if (pkg.dependencies !== undefined && pkg.dependencies !== null) throw new Error('dependencies 结构异常（应为对象）');
    pkg.dependencies = {};
  }
  for (const name of LEGACY_DEPS) {
    if (Object.prototype.hasOwnProperty.call(pkg.dependencies, name)) {
      delete pkg.dependencies[name];
      changes.push(`dependencies 移除 ${name}`);
    }
  }
  const desired = `link:${toPosix(PLUGIN_SOURCE)}`;
  if (pkg.dependencies[DEP_NAME] !== desired) {
    pkg.dependencies[DEP_NAME] = desired;
    changes.push(`dependencies["${DEP_NAME}"] ← ${desired}`);
  }

  if (!isPlainObject(pkg.dsh)) {
    if (pkg.dsh !== undefined && pkg.dsh !== null) throw new Error('dsh 字段结构异常（应为对象）');
    pkg.dsh = {};
  }
  if (!isPlainObject(pkg.dsh.profile)) {
    if (pkg.dsh.profile !== undefined && pkg.dsh.profile !== null) throw new Error('dsh.profile 字段结构异常（应为对象）');
    pkg.dsh.profile = {};
  }
  const profile = pkg.dsh.profile;
  const bundles = Array.isArray(profile.bundles) ? profile.bundles : null;
  const append = Array.isArray(profile.bundles_append) ? profile.bundles_append : null;
  if (bundles) {
    replaceLegacyNames(bundles, changes, 'dsh.profile.bundles');
    ensureNameListed(bundles, changes, 'dsh.profile.bundles');
  } else if (append) {
    replaceLegacyNames(append, changes, 'dsh.profile.bundles_append');
    ensureNameListed(append, changes, 'dsh.profile.bundles_append');
  } else {
    profile.bundles_append = [DEP_NAME];
    changes.push(`dsh.profile.bundles_append ← [${DEP_NAME}]`);
  }

  if (isPlainObject(pkg.cordis) && Array.isArray(pkg.cordis.plugins)) {
    replaceLegacyNames(pkg.cordis.plugins, changes, 'cordis.plugins');
    ensureNameListed(pkg.cordis.plugins, changes, 'cordis.plugins');
  }
  if (Array.isArray(pkg.plugins)) {
    replaceLegacyNames(pkg.plugins, changes, 'plugins');
    ensureNameListed(pkg.plugins, changes, 'plugins');
  }

  return changes;
}

/** Capture the current state of both legacy links before anything is removed. */
export function captureLegacyLinks(profileDir) {
  return LEGACY_DEPS.map((name) => {
    const linkPath = depLinkPath(profileDir, name);
    const stat = lstatOrNull(linkPath);
    if (!stat) return { name, linkPath, kind: 'absent' };
    if (stat.isSymbolicLink()) {
      return { name, linkPath, kind: 'symlink', target: normalizeLinkTarget(readlinkSync(linkPath)), realpath: realpathOrNull(linkPath) };
    }
    return { name, linkPath, kind: stat.isDirectory() ? 'directory' : 'file' };
  });
}

/* ------------------------------------------------------------------ *
 * Snapshot
 * ------------------------------------------------------------------ */

function captureAgyPlugin(snapshotPath, dest) {
  const stat = lstatOrNull(dest);
  if (!stat) return { kind: 'absent', dir: dest };
  if (stat.isSymbolicLink()) return { kind: 'symlink', dir: dest, target: normalizeLinkTarget(readlinkSync(dest)), realpath: realpathOrNull(dest) };
  if (stat.isDirectory()) {
    const backupRel = 'agy-plugins-dsh-bridge';
    const files = copyTree(dest, join(snapshotPath, backupRel));
    return { kind: 'directory', dir: dest, backupPath: backupRel, files };
  }
  const backupRel = 'agy-plugins-dsh-bridge.file';
  copyFileSync(dest, join(snapshotPath, backupRel));
  return { kind: 'file', dir: dest, backupPath: backupRel };
}

/** Read a snapshot; `complete` is true only when bytes + manifest both exist. */
export function readSnapshot(home = dshHome()) {
  const dir = snapshotDir(home);
  const manifestPath = join(dir, 'manifest.json');
  const profilePackagePath = join(dir, 'profile-package.json');
  const manifestRead = readJsonSafe(manifestPath);
  const complete = Boolean(manifestRead.ok && existsSync(profilePackagePath) && manifestRead.value && manifestRead.value.complete === true);
  return { dir, manifestPath, profilePackagePath, complete, manifest: manifestRead.ok ? manifestRead.value : null };
}

function ensureSnapshot({ profile, legacyLinks }) {
  const existing = readSnapshot();
  if (existing.complete) return { dir: existing.dir, created: false, preserved: true, manifest: existing.manifest };

  const dir = existing.dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFileSync(profile.packageFile, join(dir, 'profile-package.json'));
  const agy = captureAgyPlugin(dir, agyClientDir());

  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    dshHome: dshHome(),
    agyHome: agyHome(),
    repo: { root: REPO_ROOT, pluginSource: PLUGIN_SOURCE },
    profile: { name: profile.name, dir: profile.dir, packageFile: profile.packageFile },
    legacyDeps: legacyLinks,
    agy,
    complete: true,
  };
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { dir, created: true, preserved: false, manifest };
}

/* ------------------------------------------------------------------ *
 * Legacy artifact removal
 * ------------------------------------------------------------------ */

function removeLegacyArtifacts(profileDir, { snapshotPath, dryRun = false } = {}) {
  const removed = [];
  const moved = [];
  const kept = [];
  for (const name of LEGACY_DEPS) {
    const linkPath = depLinkPath(profileDir, name);
    const stat = lstatOrNull(linkPath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(linkPath);
      if (dryRun) {
        removed.push({ name, linkPath, status: 'would-remove', target });
        continue;
      }
      unlinkSync(linkPath);
      removed.push({ name, linkPath, status: 'removed', target });
      continue;
    }
    const dest = join(snapshotPath || '', 'legacy-node-modules', name.split('/').join('__'));
    if (dryRun || !snapshotPath) {
      moved.push({ name, from: linkPath, to: dest, status: dryRun ? 'would-move' : 'kept-no-snapshot' });
      if (!dryRun) kept.push({ name, path: linkPath, reason: '没有快照目录，保留实体目录' });
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    if (existsSync(dest)) throw new Error('Legacy backup already exists: ' + dest);
    try {
      renameSync(linkPath, dest);
    } catch {
      copyTree(linkPath, dest);
      rmSync(linkPath, { recursive: true, force: true });
    }
    moved.push({ name, from: linkPath, to: dest, status: 'moved' });
  }
  return { removed, moved, kept };
}

function inspectNewLink(profileDir) {
  const linkPath = depLinkPath(profileDir);
  const stat = lstatOrNull(linkPath);
  if (!stat) return { status: 'would-create', linkAbs: resolve(linkPath), targetAbs: resolve(PLUGIN_SOURCE) };
  return ensureDirLink({ linkPath, targetPath: PLUGIN_SOURCE, dryRun: true });
}

/* ------------------------------------------------------------------ *
 * AGY client sync
 * ------------------------------------------------------------------ */

/** Mirror `clients/agy-plugin` into the AGY plugin directory. */
export function mirrorTree(sourceDir, destDir, { dryRun = false } = {}) {
  const sourceFiles = collectFiles(sourceDir);
  const sourceSet = new Set(sourceFiles);
  const result = { copied: [], removed: [], unchanged: [], total: sourceFiles.length };

  const destStat = lstatOrNull(destDir);
  let treatAsEmpty = false;
  if (destStat && destStat.isSymbolicLink()) {
    result.removed.push('<directory-link>');
    if (!dryRun) unlinkSync(destDir);
    treatAsEmpty = true;
  } else if (destStat && !destStat.isDirectory()) {
    return { ...result, error: `目标不是目录：${destDir}` };
  }

  for (const rel of sourceFiles) {
    const segments = rel.split('/');
    const src = join(sourceDir, ...segments);
    const dst = join(destDir, ...segments);
    if (sameContent(src, dst)) {
      result.unchanged.push(rel);
      continue;
    }
    result.copied.push(rel);
    if (dryRun) continue;
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }

  if (!treatAsEmpty) {
    for (const rel of collectFiles(destDir)) {
      if (sourceSet.has(rel)) continue;
      result.removed.push(rel);
      if (!dryRun) unlinkSync(join(destDir, ...rel.split('/')));
    }
  }
  if (!dryRun) pruneEmptyDirs(destDir);
  return result;
}

/** Sync (or plan to sync) the AGY thin client. */
export function syncAgyClient({ mode = 'copy', dryRun = false } = {}) {
  const dest = agyClientDir();
  if (mode === 'mount') {
    const link = ensureDirLink({ linkPath: dest, targetPath: AGY_PLUGIN_SOURCE, dryRun, replaceDirectory: true });
    return { mode, dir: dest, link, copied: [], removed: [], unchanged: [], total: collectFiles(AGY_PLUGIN_SOURCE).length };
  }
  const mirror = mirrorTree(AGY_PLUGIN_SOURCE, dest, { dryRun });
  return { mode, dir: dest, ...mirror };
}

/* ------------------------------------------------------------------ *
 * Installed-client drift (P0-2)
 * ------------------------------------------------------------------ */

/** Repository market/plugin/version the Codex CLI caches this plugin under. */
export const CODEX_CLIENT_MARKET = 'dsh-agy-codex-local';
export const CODEX_CLIENT_NAME = 'dsh-agy-codex';
export const CODEX_ECONOMY_CLIENT_NAME = 'dsh-economy';
export const CODEX_USER_HOOKS_MANAGED_ID = 'dsh-economy-pre-tool-guard';
export const CODEX_PRE_TOOL_MATCHER = '^(exec|Bash|exec_command|shell|shell_command)$';
export const MANAGED_PRE_TOOL_GUARD_FILENAME = 'codex-pre-tool-guard.mjs';

/** Key AGY client files whose bytes must match `clients/agy-plugin`. */
export const AGY_CLIENT_KEY_FILES = Object.freeze([
  'rules/AGENTS.md',
  'bin/tri-agy-mcp.mjs',
  'bin/lib/bridge-client.mjs',
  'bin/lib/sparse-response.mjs',
  'bin/lib/economy-core.mjs',
  'mcp_config.json',
]);

/** Key Codex client files whose bytes must match `clients/codex-plugin`. */
export const CODEX_CLIENT_KEY_FILES = Object.freeze([
  'skills/tri-bridge/SKILL.md',
  'bin/tri-codex-mcp.mjs',
  'bin/lib/wait-timeout.mjs',
  'bin/lib/sparse-response.mjs',
  'bin/lib/economy-core.mjs',
  'bin/lib/economy-guard.mjs',
  '.mcp.json',
]);

/**
 * Where the Codex CLI caches one installed plugin.
 *
 * `DSH_BRIDGE_CODEX_CLIENT_DIR` / `DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR` override
 * the whole path when set; otherwise explicit `codexHome` / `homeDir` options,
 * then `DSH_BRIDGE_CODEX_HOME` / `CODEX_HOME` (default `~/.codex`) decide the
 * root. The two plugins share the local marketplace namespace.
 */
export function codexPluginCacheDir(pluginName, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const version = String(opts.version || BRIDGE_VERSION);
  if (pluginName === CODEX_CLIENT_NAME) {
    const override = String(env.DSH_BRIDGE_CODEX_CLIENT_DIR || '').trim();
    if (override !== '') return resolve(override);
  }
  if (pluginName === CODEX_ECONOMY_CLIENT_NAME) {
    const override = String(env.DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR || '').trim();
    if (override !== '') return resolve(override);
  }
  const roots = resolveHomeRoots(opts);
  const market = String(opts.market || CODEX_CLIENT_MARKET);
  return join(roots.codexHome, 'plugins', 'cache', market, pluginName, version);
}

/** Where the Codex CLI caches the installed `dsh-agy-codex` plugin. */
export function codexClientCacheDir(options = {}) {
  return codexPluginCacheDir(CODEX_CLIENT_NAME, options);
}

/** Where the Codex CLI caches the installed `dsh-economy` plugin. */
export function codexEconomyCacheDir(options = {}) {
  return codexPluginCacheDir(CODEX_ECONOMY_CLIENT_NAME, options);
}

/**
 * Verify both Codex plugins are activated in the versioned cache directory for
 * `version` (defaults to the single root package version). Sync and upgrade
 * never delete older versioned cache directories, so a rollback can reuse them.
 */
export function verifyCodexPluginCaches(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const version = String(opts.version || BRIDGE_VERSION);
  const specs = [
    {
      name: CODEX_CLIENT_NAME,
      dir: codexPluginCacheDir(CODEX_CLIENT_NAME, { ...opts, version }),
    },
    {
      name: CODEX_ECONOMY_CLIENT_NAME,
      dir: codexPluginCacheDir(CODEX_ECONOMY_CLIENT_NAME, { ...opts, version }),
    },
  ];
  const checks = specs.map((spec) => {
    const manifest = readJsonSafe(join(spec.dir, '.codex-plugin', 'plugin.json'));
    const manifestValue = manifest.ok && isPlainObject(manifest.value) ? manifest.value : null;
    const existsDir = Boolean(statOrNull(spec.dir)?.isDirectory());
    const manifestOk = Boolean(
      manifestValue && manifestValue.name === spec.name && manifestValue.version === version,
    );
    return {
      name: spec.name,
      dir: spec.dir,
      exists: existsDir,
      manifestOk,
      ok: existsDir && manifestOk,
    };
  });
  return { ok: checks.every((entry) => entry.ok), version, checks };
}

/** Fixed, version-independent managed location of the PreToolUse guard. */
export function managedPreToolGuardPath(options = {}) {
  const roots = resolveHomeRoots(options);
  return join(roots.dshHome, 'hooks', MANAGED_PRE_TOOL_GUARD_FILENAME);
}

/** User-level Codex hooks file (the single managed entry point). */
export function codexUserHooksPath(options = {}) {
  const roots = resolveHomeRoots(options);
  return join(roots.codexHome, 'hooks.json');
}

/** Automatic pre-write backup of the user-level Codex hooks file. */
export function codexUserHooksBackupPath(options = {}) {
  return `${codexUserHooksPath(options)}.bak`;
}

/** Command string stored in the managed PreToolUse entry. */
export function managedPreToolGuardCommand(options = {}) {
  return `node "${toPosix(managedPreToolGuardPath(options))}"`;
}

/** @param {string} file @returns {string|null} */
function sha256OrNull(file) {
  try {
    return sha256File(file);
  } catch {
    return null;
  }
}

/** @param {string} target @returns {import('node:fs').Stats|null} */
function statOrNull(target) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

/**
 * Compare the *installed* thin clients against the repo sources byte-for-byte.
 *
 * Only the key files that define each client's contract are hashed: menus,
 * hook wiring and the MCP launcher. A side whose target directory is absent is
 * skipped (never an error), so CI and throwaway machines stay green; an
 * installed side with changed or missing key files is real drift.
 *
 * @param {{ repoRoot?: string, agyTargetDir?: string, codexTargetDir?: string }} [options]
 * @returns {{ ok: boolean, drifted: object[], checkedCount: number,
 *             skipped: object[], targets: { agy: string, codex: string } }}
 */
export function checkInstalledClientDrift(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const repoRoot = String(opts.repoRoot || '').trim() !== '' ? resolve(String(opts.repoRoot)) : REPO_ROOT;
  const agyTargetDir =
    String(opts.agyTargetDir || '').trim() !== '' ? resolve(String(opts.agyTargetDir)) : agyClientDir();
  const codexTargetDir =
    String(opts.codexTargetDir || '').trim() !== '' ? resolve(String(opts.codexTargetDir)) : codexClientCacheDir();

  const sides = [
    {
      side: 'agy',
      sourceDir: join(repoRoot, 'clients', 'agy-plugin'),
      targetDir: agyTargetDir,
      files: AGY_CLIENT_KEY_FILES,
    },
    {
      side: 'codex',
      sourceDir: join(repoRoot, 'clients', 'codex-plugin'),
      targetDir: codexTargetDir,
      files: CODEX_CLIENT_KEY_FILES,
    },
  ];

  const drifted = [];
  const skipped = [];
  let checkedCount = 0;

  for (const entry of sides) {
    const stat = statOrNull(entry.targetDir);
    if (!stat) {
      skipped.push({ side: entry.side, dir: entry.targetDir, reason: 'not-installed' });
      continue;
    }
    if (!stat.isDirectory()) {
      skipped.push({ side: entry.side, dir: entry.targetDir, reason: 'not-a-directory' });
      continue;
    }
    for (const relPath of entry.files) {
      const installedPath = join(entry.targetDir, ...relPath.split('/'));
      const repoPath = join(entry.sourceDir, ...relPath.split('/'));
      const installedSha = sha256OrNull(installedPath);
      const repoSha = sha256OrNull(repoPath);
      checkedCount += 1;
      if (installedSha !== null && repoSha !== null && installedSha === repoSha) continue;
      drifted.push({
        side: entry.side,
        relPath,
        repoSha,
        installedSha,
        installedPath,
        repoPath,
        reason:
          repoSha === null ? 'repo-source-missing' : installedSha === null ? 'installed-missing' : 'content-mismatch',
      });
    }
  }

  return {
    ok: drifted.length === 0,
    drifted,
    checkedCount,
    skipped,
    targets: { agy: agyTargetDir, codex: codexTargetDir },
  };
}

/* ------------------------------------------------------------------ *
 * Codex dual-plugin sync, managed guard and user-level hooks.json
 * ------------------------------------------------------------------ */

/** Build the single managed PreToolUse group for the user hooks file. */
export function buildManagedPreToolGuardGroup(command) {
  return {
    id: CODEX_USER_HOOKS_MANAGED_ID,
    matcher: CODEX_PRE_TOOL_MATCHER,
    hooks: [{ type: 'command', command, timeout: 10 }],
  };
}

/** Identify managed entries by fixed id or managed script path feature. */
export function isManagedPreToolEntry(entry) {
  if (!isPlainObject(entry)) return false;
  if (entry.id === CODEX_USER_HOOKS_MANAGED_ID) return true;
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
  return hooks.some(
    (hook) =>
      isPlainObject(hook) &&
      typeof hook.command === 'string' &&
      hook.command.includes(MANAGED_PRE_TOOL_GUARD_FILENAME),
  );
}

/**
 * Pure idempotent merge: preserve every third-party hook entry and replace or
 * append exactly one managed PreToolUse group.
 */
export function mergeCodexUserHooks(existingInput, command) {
  const absent = existingInput === undefined || existingInput === null;
  const existing = absent ? {} : existingInput;
  if (!isPlainObject(existing)) throw new Error('hooks.json 顶层必须是 JSON 对象');
  const next = JSON.parse(JSON.stringify(existing));
  if (next.hooks === undefined) next.hooks = {};
  if (!isPlainObject(next.hooks)) throw new Error('hooks.json 的 hooks 字段必须是对象');
  if (next.hooks.PreToolUse === undefined) next.hooks.PreToolUse = [];
  if (!Array.isArray(next.hooks.PreToolUse)) {
    throw new Error('hooks.json 的 hooks.PreToolUse 必须是数组');
  }
  const desired = buildManagedPreToolGuardGroup(command);
  const merged = [];
  let placed = false;
  let removedDuplicates = 0;
  for (const entry of next.hooks.PreToolUse) {
    if (!isManagedPreToolEntry(entry)) {
      merged.push(entry);
      continue;
    }
    if (!placed) {
      merged.push(desired);
      placed = true;
    } else {
      removedDuplicates += 1;
    }
  }
  if (!placed) merged.push(desired);
  next.hooks.PreToolUse = merged;
  return {
    ok: true,
    value: next,
    changed: absent ? true : JSON.stringify(next) !== JSON.stringify(existing),
    managedEntryCount: 1,
    removedDuplicates,
  };
}

/** Copy the guard script to its fixed absolute managed location. */
export function syncManagedPreToolGuard(options = {}) {
  const dryRun = options.dryRun === true;
  const source = resolve(
    options.sourceFile || join(CODEX_ECONOMY_PLUGIN_SOURCE, 'bin', 'pre-tool-guard.mjs'),
  );
  const target = managedPreToolGuardPath(options);
  if (!existsSync(source)) {
    return {
      ok: false,
      changed: false,
      status: 'missing-source',
      source,
      path: target,
      error: `托管脚本源不存在：${source}`,
    };
  }
  if (sameContent(source, target)) {
    return { ok: true, changed: false, status: 'unchanged', source, path: target };
  }
  if (dryRun) return { ok: true, changed: true, status: 'would-write', source, path: target };
  let staged = '';
  try {
    mkdirSync(dirname(target), { recursive: true });
    staged = `${target}.${process.pid}.${Date.now()}.tmp`;
    copyFileSync(source, staged);
    renameSync(staged, target);
    if (!sameContent(source, target)) throw new Error('托管脚本写入后校验失败');
    return { ok: true, changed: true, status: 'written', source, path: target };
  } catch (error) {
    return {
      ok: false,
      changed: false,
      status: 'write-failed',
      source,
      path: target,
      error: error.message,
    };
  } finally {
    if (staged) {
      try {
        if (existsSync(staged)) unlinkSync(staged);
      } catch {
        /* best effort cleanup of the staged temp file */
      }
    }
  }
}

/**
 * Idempotently merge the managed PreToolUse entry into `<codexHome>/hooks.json`.
 * Existing third-party entries are preserved byte-for-byte in the parsed JSON;
 * the previous file is backed up to `hooks.json.bak` before any write, and any
 * parse/write failure leaves or restores the original file.
 */
export function syncCodexUserHooks(options = {}) {
  const dryRun = options.dryRun === true;
  const hooksPath = codexUserHooksPath(options);
  const backupPath = codexUserHooksBackupPath(options);
  const stat = lstatOrNull(hooksPath);
  if (stat && !stat.isFile()) {
    return {
      ok: false,
      code: 'HOOKS_NOT_FILE',
      error: `hooks.json 不是普通文件：${hooksPath}`,
      path: hooksPath,
      backupPath: null,
      changed: false,
      dryRun,
    };
  }
  const existed = Boolean(stat);
  let existingValue;
  let parseError = null;
  if (existed) {
    try {
      existingValue = JSON.parse(readFileSync(hooksPath, 'utf8'));
    } catch (error) {
      parseError = error;
    }
  }
  const backupExisting = () => {
    if (!existed || dryRun) return { backupPath: null, backupError: null };
    try {
      copyFileSync(hooksPath, backupPath);
      return { backupPath, backupError: null };
    } catch (error) {
      return { backupPath: null, backupError: error.message };
    }
  };
  if (parseError) {
    const backup = backupExisting();
    return {
      ok: false,
      code: 'INVALID_HOOKS_JSON',
      error: `无法解析已有 hooks.json（已保留原文件）：${parseError.message}`,
      path: hooksPath,
      backupPath: backup.backupPath,
      backupError: backup.backupError,
      rolledBack: true,
      preservedOriginal: true,
      changed: false,
      dryRun,
    };
  }
  const command = managedPreToolGuardCommand(options);
  let merged;
  try {
    merged = mergeCodexUserHooks(existed ? existingValue : undefined, command);
  } catch (error) {
    const backup = backupExisting();
    return {
      ok: false,
      code: 'INVALID_HOOKS_STRUCTURE',
      error: `已有 hooks.json 结构不符合预期（已保留原文件）：${error.message}`,
      path: hooksPath,
      backupPath: backup.backupPath,
      backupError: backup.backupError,
      rolledBack: true,
      preservedOriginal: true,
      changed: false,
      dryRun,
    };
  }
  const guard = syncManagedPreToolGuard({ ...options, dryRun });
  if (!guard.ok) {
    return {
      ok: false,
      code: 'GUARD_SYNC_FAILED',
      error: guard.error || '托管脚本同步失败',
      path: hooksPath,
      guardPath: guard.path,
      guard,
      changed: false,
      dryRun,
    };
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      changed: merged.changed || guard.changed,
      path: hooksPath,
      backupPath: null,
      guardPath: guard.path,
      command,
      guard,
      totalPreToolUse: merged.value.hooks.PreToolUse.length,
      managedEntryCount: 1,
      removedDuplicates: merged.removedDuplicates,
    };
  }
  if (!merged.changed) {
    return {
      ok: true,
      changed: false,
      dryRun: false,
      path: hooksPath,
      backupPath: null,
      guardPath: guard.path,
      command,
      guard,
      totalPreToolUse: merged.value.hooks.PreToolUse.length,
      managedEntryCount: 1,
      removedDuplicates: merged.removedDuplicates,
    };
  }
  let backupPathUsed = null;
  if (existed) {
    try {
      copyFileSync(hooksPath, backupPath);
      backupPathUsed = backupPath;
    } catch (error) {
      return {
        ok: false,
        code: 'BACKUP_FAILED',
        error: `创建 hooks.json 备份失败：${error.message}`,
        path: hooksPath,
        backupPath: null,
        guardPath: guard.path,
        guard,
        changed: false,
        dryRun: false,
      };
    }
  }
  const text = `${JSON.stringify(merged.value, null, 2)}\n`;
  const staged = `${hooksPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(hooksPath), { recursive: true });
    writeFileSync(staged, text, 'utf8');
    JSON.parse(readFileSync(staged, 'utf8'));
    renameSync(staged, hooksPath);
    const verified = JSON.parse(readFileSync(hooksPath, 'utf8'));
    if (
      !isPlainObject(verified) ||
      !isPlainObject(verified.hooks) ||
      !Array.isArray(verified.hooks.PreToolUse)
    ) {
      throw new Error('写入后 hooks.json 校验失败');
    }
  } catch (error) {
    let restoreError = null;
    let rolledBack = false;
    try {
      if (existsSync(staged)) unlinkSync(staged);
      if (backupPathUsed) {
        copyFileSync(backupPathUsed, hooksPath);
        rolledBack = true;
      } else if (!existed) {
        if (existsSync(hooksPath)) unlinkSync(hooksPath);
        rolledBack = true;
      }
    } catch (restoreFailure) {
      restoreError = restoreFailure.message;
    }
    return {
      ok: false,
      code: 'HOOKS_WRITE_FAILED',
      error: error.message,
      path: hooksPath,
      backupPath: backupPathUsed,
      guardPath: guard.path,
      guard,
      rolledBack,
      restoreError,
      changed: false,
      dryRun: false,
    };
  }
  return {
    ok: true,
    changed: true,
    dryRun: false,
    path: hooksPath,
    backupPath: backupPathUsed,
    guardPath: guard.path,
    command,
    guard,
    totalPreToolUse: merged.value.hooks.PreToolUse.length,
    managedEntryCount: 1,
    removedDuplicates: merged.removedDuplicates,
  };
}

/**
 * Sync both Codex plugins into the Codex cache, then the fixed managed guard
 * and the user-level hooks.json. Every write is confined to the resolved
 * `dshHome` / `codexHome` roots.
 */
export function syncCodexPlugins(options = {}) {
  const dryRun = options.dryRun === true;
  const roots = resolveHomeRoots(options);
  const scope = { ...options, dshHome: roots.dshHome, codexHome: roots.codexHome };
  const specs = [
    {
      name: CODEX_CLIENT_NAME,
      source: CODEX_PLUGIN_SOURCE,
      dest: codexPluginCacheDir(CODEX_CLIENT_NAME, scope),
    },
    {
      name: CODEX_ECONOMY_CLIENT_NAME,
      source: CODEX_ECONOMY_PLUGIN_SOURCE,
      dest: codexPluginCacheDir(CODEX_ECONOMY_CLIENT_NAME, scope),
    },
  ];
  const plugins = [];
  for (const spec of specs) {
    const mirror = mirrorTree(spec.source, spec.dest, { dryRun });
    const changed =
      (Array.isArray(mirror.copied) && mirror.copied.length > 0) ||
      (Array.isArray(mirror.removed) && mirror.removed.length > 0);
    plugins.push({
      name: spec.name,
      source: spec.source,
      dest: spec.dest,
      copied: mirror.copied,
      removed: mirror.removed,
      unchanged: mirror.unchanged,
      total: mirror.total,
      error: mirror.error,
      changed,
    });
    if (mirror.error) {
      return {
        ok: false,
        code: 'CODEX_PLUGIN_SYNC_FAILED',
        error: `${spec.name}: ${mirror.error}`,
        dryRun,
        roots: { dshHome: roots.dshHome, codexHome: roots.codexHome },
        plugins,
      };
    }
  }
  const guard = syncManagedPreToolGuard(scope);
  if (!guard.ok) {
    return {
      ok: false,
      code: 'CODEX_GUARD_SYNC_FAILED',
      error: guard.error || '托管脚本同步失败',
      dryRun,
      roots: { dshHome: roots.dshHome, codexHome: roots.codexHome },
      plugins,
      guard,
    };
  }
  const hooks = syncCodexUserHooks(scope);
  if (!hooks.ok) {
    return {
      ok: false,
      code: hooks.code || 'CODEX_HOOKS_SYNC_FAILED',
      error: hooks.error || 'hooks.json 同步失败',
      dryRun,
      roots: { dshHome: roots.dshHome, codexHome: roots.codexHome },
      plugins,
      guard,
      hooks,
    };
  }
  const changed =
    plugins.some((plugin) => plugin.changed) || guard.changed || hooks.changed;
  return {
    ok: true,
    dryRun,
    changed,
    roots: { dshHome: roots.dshHome, codexHome: roots.codexHome },
    plugins,
    guard,
    hooks,
  };
}

/* ------------------------------------------------------------------ *
 * Cutover
 * ------------------------------------------------------------------ */

function profileView(profile) {
  return { name: profile.name, dir: profile.dir, packageFile: profile.packageFile };
}

function baseResult(action, dryRun) {
  return {
    ok: false,
    action,
    dryRun,
    repo: {
      root: REPO_ROOT,
      pluginSource: PLUGIN_SOURCE,
      agyClientSource: AGY_PLUGIN_SOURCE,
      codexClientSource: CODEX_PLUGIN_SOURCE,
    },
    dshHome: dshHome(),
    agyHome: agyHome(),
    versions: readBridgeVersions(),
    changes: [],
    restart: [
      '重启 DeepSeek Harness（桌面端退出后重新打开），让 profile 依赖重新解析',
      '重载 Antigravity 窗口 / 新开一轮对话，让插件与 hooks 重新加载',
      'Codex 侧重新加载本地插件（marketplace 指向 ./clients/codex-plugin）',
    ],
    verify: [
      'node scripts/doctor.mjs --json  # 12 项自检全绿',
      'AGY 侧：tri_status 返回 clientId=agy 且 bootId 与发现文件一致',
      'Codex 侧：tri_status 返回 clientId=codex，四项 exec 工具仍需审批',
    ],
  };
}

function writeJsonVerified(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(file, text, 'utf8');
  JSON.parse(readFileSync(file, 'utf8'));
  return text;
}

/**
 * Run the cutover (or plan it when `dryRun`). Returns a structured result and
 * never prints: the CLI owns presentation.
 */
export function runCutover(options = {}) {
  const dryRun = options.dryRun === true;
  const mode = options.agyMode === 'mount' ? 'mount' : options.agyMode === 'copy' || !options.agyMode ? 'copy' : '';
  const result = baseResult('switch', dryRun);
  if (!mode) return { ...result, code: 'INVALID_AGY_MODE', error: `--agy-mode 只支持 copy 或 mount（收到 "${options.agyMode}"）` };
  result.agyMode = mode;
  const codexSyncOptions = (flag) => ({
    dryRun: flag,
    homeDir: options.homeDir,
    dshHome: options.dshHome,
    codexHome: options.codexHome,
    env: options.env,
  });

  if (nodeMajor() < NODE_MIN_MAJOR) {
    return { ...result, code: 'NODE_TOO_OLD', error: `Node.js 版本过低：${process.versions.node}（需要 >= ${NODE_MIN_MAJOR}）` };
  }
  if (!result.versions.aligned) {
    return {
      ...result,
      code: 'VERSION_MISMATCH',
      error: `版本未对齐 ${BRIDGE_VERSION}：${JSON.stringify(result.versions)}`,
    };
  }

  const resolved = resolveProfile({ name: options.profile || '' });
  if (!resolved.ok) {
    return { ...result, code: resolved.reason, error: describeProfileFailure(resolved).join('\n'), candidates: resolved.candidates };
  }
  const profile = resolved.profile;
  result.profile = profileView(profile);

  const pkgRead = readJsonSafe(profile.packageFile);
  if (!pkgRead.ok) return { ...result, code: 'INVALID_PROFILE_PACKAGE', error: `无法解析 ${profile.packageFile}：${pkgRead.error.message}` };
  const pkg = pkgRead.value;
  const stateBefore = detectState(profile.dir, pkg);
  result.stateBefore = stateBefore;

  const plannedPkg = JSON.parse(JSON.stringify(pkg));
  let changes;
  try {
    changes = planDshCutover(plannedPkg);
  } catch (error) {
    return { ...result, code: 'INVALID_PROFILE_PACKAGE', error: error.message };
  }
  result.changes = changes;

  const snapPath = snapshotDir();
  const previous = readSnapshot();
  const snapshotExisted = previous.complete;
  if (snapshotExisted && (previous.manifest.profile?.dir !== profile.dir || previous.manifest.agyHome !== agyHome())) {
    return { ...result, code: 'SNAPSHOT_SCOPE_MISMATCH', error: 'Snapshot belongs to another profile or AGY home' };
  }
  const legacyLinks = captureLegacyLinks(profile.dir);
  const legacyDependencies = LEGACY_DEPS.filter((name) => {
    const deps = isPlainObject(pkg.dependencies) ? pkg.dependencies : {};
    return Object.prototype.hasOwnProperty.call(deps, name);
  });
  result.legacy = { dependencies: legacyDependencies, links: legacyLinks };
  result.codex = verifyCodexManifest();

  if (dryRun) {
    const codexSync = options.syncCodex === false ? null : syncCodexPlugins(codexSyncOptions(true));
    if (codexSync && !codexSync.ok) {
      return {
        ...result,
        ok: false,
        code: codexSync.code || 'CODEX_SYNC_PLAN_FAILED',
        error: `Codex 双插件同步计划失败：${codexSync.error || ''}`,
        codexSync,
        writes: false,
      };
    }
    return {
      ...result,
      ok: true,
      snapshot: { dir: snapPath, created: false, preserved: snapshotExisted, wouldCreate: !snapshotExisted },
      link: inspectNewLink(profile.dir),
      agyClient: syncAgyClient({ mode, dryRun: true }),
      codexSync,
      writes: false,
      plan: {
        profile: profileView(profile),
        removeDependencies: legacyDependencies,
        removeLinks: legacyLinks.filter((entry) => entry.kind !== 'absent'),
        mount: { name: DEP_NAME, target: PLUGIN_SOURCE, type: process.platform === 'win32' ? 'junction' : 'symlink' },
        agyMode: mode,
        agyPluginDir: agyClientDir(),
        snapshotDir: snapPath,
      },
    };
  }

  let snapshot;
  try {
    snapshot = ensureSnapshot({ profile, legacyLinks });
  } catch (error) {
    return { ...result, code: 'SNAPSHOT_FAILED', error: `写前快照失败：${error.message}` };
  }

  try {
    const legacyRemoval = removeLegacyArtifacts(profile.dir, { snapshotPath: snapshot.dir });
    const packageWrites = changes.length > 0;
    if (packageWrites) writeJsonVerified(profile.packageFile, plannedPkg);
    const link = ensureDirLink({ linkPath: depLinkPath(profile.dir), targetPath: PLUGIN_SOURCE });
    if (link.status === 'conflict' || link.status === 'missing-target') {
      throw new Error(`链接创建失败（${link.status}）：${link.message || ''}`);
    }
    const agyClient = syncAgyClient({ mode });
    if (agyClient.error) throw new Error(agyClient.error);
    const codexSync = options.syncCodex === false ? null : syncCodexPlugins(codexSyncOptions(false));
    if (codexSync && !codexSync.ok) {
      throw new Error(`Codex 双插件同步失败：${codexSync.error || codexSync.code}`);
    }

    const writes =
      packageWrites ||
      legacyRemoval.removed.length > 0 ||
      legacyRemoval.moved.length > 0 ||
      ['created', 'replaced', 'replaced-directory'].includes(link.status) ||
      agyClient.copied.length > 0 ||
      agyClient.removed.length > 0 ||
      Boolean(codexSync && codexSync.changed);

    return {
      ...result,
      ok: true,
      stateAfter: detectState(profile.dir, plannedPkg),
      snapshot: {
        dir: snapshot.dir,
        created: snapshot.created,
        preserved: snapshot.preserved,
        manifestPath: join(snapshot.dir, 'manifest.json'),
        profilePackagePath: join(snapshot.dir, 'profile-package.json'),
      },
      legacyRemoval,
      package: { path: profile.packageFile, written: packageWrites, sha256: sha256File(profile.packageFile) },
      link,
      agyClient,
      codexSync,
      writes,
    };
  } catch (error) {
    if (!snapshot.created) return { ...result, ok:false, code:'WRITE_FAILED', error:error.message, recovered:false };
    let recovered = false;
    let recoveryError;
    try {
      const restore = runRollback({profile: profile.name});
      recovered = restore.ok === true;
      if (!recovered) recoveryError = restore.error || restore.errors;
    } catch (failure) {
      recoveryError = failure.message;
    }
    return { ...result, ok:false, code:'WRITE_FAILED', error:error.message, recovered, recoveryError };
  }
}

/* ------------------------------------------------------------------ *
 * Rollback
 * ------------------------------------------------------------------ */

function restoreLegacyLinks(manifest, { dryRun = false } = {}) {
  const restored = [];
  const skipped = [];
  const planned = [];
  for (const entry of Array.isArray(manifest.legacyDeps) ? manifest.legacyDeps : []) {
    if (entry.kind !== 'symlink') {
      if (['directory','file'].includes(entry.kind) && LEGACY_DEPS.includes(entry.name)) {
        const backup = join(snapshotDir(), 'legacy-node-modules', entry.name.split('/').join('__'));
        const target = depLinkPath(manifest.profile.dir, entry.name);
        if (!existsSync(backup) || lstatOrNull(target)) {
          skipped.push({name: entry.name, reason: 'missing backup or occupied destination'});
        } else if (!dryRun) {
          mkdirSync(dirname(target), {recursive:true});
          renameSync(backup, target);
          restored.push({name:entry.name, linkPath:target});
        }
      }
      continue;
    }
    const linkPath = entry.linkPath;
    const targetAbs = existsSync(entry.target) ? entry.target : resolve(dirname(linkPath), entry.target || '');
    if (!existsSync(targetAbs)) {
      skipped.push({ name: entry.name, reason: `原链接目标已不存在：${entry.target}` });
      continue;
    }
    const current = lstatOrNull(linkPath);
    if (current && !current.isSymbolicLink()) {
      skipped.push({ name: entry.name, reason: '同名真实目录占用，未覆盖' });
      continue;
    }
    if (dryRun) {
      planned.push({ name: entry.name, linkPath, target: entry.target });
      continue;
    }
    mkdirSync(dirname(linkPath), { recursive: true });
    if (current) unlinkSync(linkPath);
    createDirLink(targetAbs, linkPath);
    restored.push({ name: entry.name, linkPath, target: entry.target });
  }
  return { restored, skipped, planned };
}

function restoreAgyPlugin(manifest, { dryRun = false } = {}) {
  const agy = manifest.agy || {};
  const dest = agy.dir || agyClientDir();
  const stat = lstatOrNull(dest);

  if (agy.kind === 'absent' || !agy.kind) {
    if (stat) {
      if (dryRun) return { status: 'would-remove', dir: dest };
      rmSync(dest, { recursive: true, force: true });
    }
    return { status: 'restored-absent', dir: dest };
  }

  if (agy.kind === 'symlink') {
    if (dryRun) return { status: 'would-restore-link', dir: dest, target: agy.target };
    if (stat) rmSync(dest, { recursive: true, force: true });
    mkdirSync(dirname(dest), { recursive: true });
    createDirLink(agy.target, dest);
    return { status: 'restored-link', dir: dest, target: agy.target };
  }

  const backupAbs = join(snapshotDir(), agy.backupPath || '');
  if (!agy.backupPath || !existsSync(backupAbs)) return { status: 'missing-backup', dir: dest };
  if (dryRun) return { status: 'would-restore', dir: dest, from: backupAbs };

  if (stat) rmSync(dest, { recursive: true, force: true });
  if (agy.kind === 'file') copyFileSync(backupAbs, dest);
  else copyTree(backupAbs, dest);
  return { status: agy.kind === 'file' ? 'restored-file' : 'restored-directory', dir: dest, files: agy.files || 0 };
}

/** Roll the profile and the AGY tree back to the captured legacy state. */
export function runRollback(options = {}) {
  const dryRun = options.dryRun === true;
  const result = baseResult('rollback-legacy', dryRun);
  const snap = readSnapshot();
  result.snapshot = { dir: snap.dir, complete: snap.complete };

  if (!snap.complete) {
    return {
      ...result,
      code: 'SNAPSHOT_MISSING',
      error: `未找到可用的 cutover 快照：${join(snap.dir, 'manifest.json')}。请先执行 --switch 生成写前快照。`,
    };
  }
  const manifest = snap.manifest;
  if ((options.profile && options.profile !== manifest.profile?.name) ||
      !manifest.profile?.name || manifest.profile.dir !== join(dshHome(),'profiles',manifest.profile.name) ||
      manifest.profile.packageFile !== join(manifest.profile.dir,'package.json') ||
      manifest.agy?.dir !== agyClientDir()) {
    return { ...result, code:'SNAPSHOT_SCOPE_MISMATCH', error:'Refusing rollback outside selected profile' };
  }
  const packageFile = manifest.profile && typeof manifest.profile.packageFile === 'string' ? manifest.profile.packageFile : '';
  if (!packageFile || !existsSync(packageFile)) {
    return { ...result, code: 'PROFILE_MISSING', error: `快照记录的 profile package.json 不存在：${packageFile}` };
  }
  result.profile = {
    name: manifest.profile.name,
    dir: manifest.profile.dir,
    packageFile,
  };

  const newLinkPath = depLinkPath(manifest.profile.dir);
  const live = lstatOrNull(newLinkPath);
  if (live && (!live.isSymbolicLink() || pathKey(realpathOrNull(newLinkPath) || '') !== pathKey(realpathOrNull(PLUGIN_SOURCE) || PLUGIN_SOURCE))) {
    return { ...result, code:'LINK_CONFLICT', error:'Rollback would detach another installation' };
  }
  if (manifest.legacyDeps?.some(entry => !LEGACY_DEPS.includes(entry.name) ||
      entry.linkPath !== depLinkPath(manifest.profile.dir, entry.name))) {
    return { ...result, code:'SNAPSHOT_SCOPE_MISMATCH', error:'Unexpected legacy snapshot target' };
  }

  if (dryRun) {
    return {
      ...result,
      ok: true,
      would: {
        restorePackage: packageFile,
        removeLink: newLinkPath,
        restoreLegacyLinks: (manifest.legacyDeps || []).filter((entry) => entry.kind === 'symlink').map((entry) => entry.name),
        restoreAgy: manifest.agy ? { kind: manifest.agy.kind, dir: manifest.agy.dir } : null,
      },
      writes: false,
    };
  }

  const errors = [];
  const restored = { packageFile: null, link: null, legacy: null, agy: null };

  try {
    copyFileSync(snap.profilePackagePath, packageFile);
    const expected = sha256File(snap.profilePackagePath);
    const actual = sha256File(packageFile);
    restored.packageFile = { path: packageFile, sha256: actual, byteExact: actual === expected };
    if (actual !== expected) errors.push('profile package.json 逐字节校验失败');
  } catch (error) {
    errors.push(`还原 profile package.json 失败：${error.message}`);
  }

  if (newLinkPath) {
    const stat = lstatOrNull(newLinkPath);
    if (!stat) restored.link = { path: newLinkPath, status: 'absent' };
    else if (stat.isSymbolicLink()) {
      unlinkSync(newLinkPath);
      restored.link = { path: newLinkPath, status: 'removed' };
    } else {
      restored.link = { path: newLinkPath, status: 'kept-real-directory' };
    }
  }

  restored.legacy = restoreLegacyLinks(manifest, { dryRun: false });
  restored.agy = restoreAgyPlugin(manifest, { dryRun: false });

  if (restored.legacy.skipped.length) errors.push('Some legacy installations could not be restored');
  if (restored.agy.status === 'missing-backup') errors.push('Missing AGY backup');
  const ok = errors.length === 0 && restored.packageFile && restored.packageFile.byteExact === true;
  return {
    ...result,
    ok,
    code: ok ? undefined : 'ROLLBACK_INCOMPLETE',
    error: ok ? undefined : errors.join('; ') || '回滚未完全成功',
    restored,
    legacyRemoval: restored.legacy,
    agyClient: restored.agy,
    snapshotKept: true,
  };
}
