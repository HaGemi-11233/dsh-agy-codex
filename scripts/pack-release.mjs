#!/usr/bin/env node
/**
 * 三端主仓标准化发布打包器（零依赖：只用 node: 内置模块与系统自带 tar）。
 *
 * 流水线：
 *   1) 交叉校验 5 处版本锁完全一致（vendor/agy-fast 保持独立上游 0.3.4，不纳入锁）；
 *   2) 校验 zero-dependencies（根 package.json 与 dsh-plugin/package.json 无依赖声明，且无 package-lock.json）；
 *   3) 运行 tests/**\/*.test.mjs（可用 --skip-tests 跳过）；
 *   4) 按白名单收集文件并归档，生成 SHA256SUMS.txt；
 *      输出到 build/release/v<version>/：
 *        dsh-agy-codex-v<version>.tar.gz
 *        dsh-plugin-dsh-agy-codex-v<version>.tar.gz
 *        agy-plugin-dsh-agy-codex-v<version>.tar.gz
 *        codex-plugin-dsh-agy-codex-v<version>.tar.gz
 *        codex-economy-plugin-dsh-economy-v<version>.tar.gz
 *        SHA256SUMS.txt
 *
 * 白名单：只收录发布必需源码/文档/测试与配置；目录遍历同时拒绝 node_modules、.git、
 * 构建/临时产物与敏感配置（.env*、凭据、私钥、*.local.json 等），确保不会误打包。
 *
 * 用法：
 *   node scripts/pack-release.mjs [--dry-run] [--skip-tests] [--json]
 *                                  [--repo=<仓库根>] [--out-dir=<输出目录>]
 *
 * 退出码：0 = 成功；1 = 打包/测试执行失败；2 = 前置校验失败。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 5 处版本锁；vendor/agy-fast 保持独立上游版本 0.3.4，刻意不在此列表。 */
const VERSION_LOCK_FILES = Object.freeze([
  'package.json',
  'dsh-plugin/package.json',
  'clients/agy-plugin/plugin.json',
  'clients/codex-plugin/.codex-plugin/plugin.json',
  'clients/codex-economy-plugin/.codex-plugin/plugin.json',
]);

const ZERO_DEP_MANIFESTS = Object.freeze(['package.json', 'dsh-plugin/package.json']);

const HELP = `用法: node scripts/pack-release.mjs [选项]

选项:
  --dry-run              只做版本锁 / 零依赖 / 白名单校验并列出计划，不写入、不打包
  --skip-tests           跳过全量单测（--dry-run 排障时常用；正式发版不要跳）
  --json                 以 JSON 输出结果（进度仍走 stderr）
  --repo=<路径>          指定仓库根目录（默认脚本所在仓库）
  --out-dir=<路径>       指定输出根目录（默认 <repo>/build/release）
  --help, -h             显示本帮助

版本锁（5 处必须完全一致）:
  package.json
  dsh-plugin/package.json
  clients/agy-plugin/plugin.json
  clients/codex-plugin/.codex-plugin/plugin.json
  clients/codex-economy-plugin/.codex-plugin/plugin.json
  （clients/agy-plugin/bin/vendor/agy-fast 为独立上游 0.3.4，不参与版本锁）

退出码: 0 成功 · 1 打包/测试失败 · 2 前置校验失败
`;

const EXCLUDED_ARCHIVE_DIRS = new Set([
  'node_modules',
  '.git',
  'build',
  'dist',
  'tmp',
  '.dsh-context',
  '.dsh-ops',
  '.gate-logs',
  'coverage',
  '.cache',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
]);

const SENSITIVE_NAMES = new Set([
  '.npmrc',
  '.netrc',
  'config.toml',
  'credentials.json',
  'auth.json',
  'id_rsa',
  'id_ed25519',
  'known_hosts',
]);

const REQUIRED_FILES = Object.freeze([
  'package.json',
  'README.md',
  'LICENSE',
  '.gitignore',
  '.agents/plugins/marketplace.json',
  'dsh-plugin/package.json',
  'dsh-plugin/index.js',
  'dsh-plugin/cordis.patch.yml',
  'clients/agy-plugin/plugin.json',
  'clients/agy-plugin/hooks.json',
  'clients/agy-plugin/mcp_config.json',
  'clients/agy-plugin/ui/cli-sessions.html',
  'clients/agy-plugin/ui/settings.html',
  'clients/codex-plugin/.codex-plugin/plugin.json',
  'clients/codex-plugin/.mcp.json',
  'clients/codex-economy-plugin/.codex-plugin/plugin.json',
  'clients/codex-economy-plugin/hooks.json',
  'scripts/pack-release.mjs',
  'scripts/sync-bridge-core.mjs',
  'scripts/bridge-sync-manifest.json',
  'tests/t24-opensource-hygiene.test.mjs',
  'tests/helpers/isolated-home.mjs',
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
]);

const WHITELIST_TREES = Object.freeze([
  'dsh-plugin',
  'clients',
  'contracts',
  'docs',
  'evidence',
  'examples',
  'scripts',
  'tests',
]);

let jsonMode = false;

function info(message) {
  if (jsonMode) process.stderr.write(`${message}\n`);
  else console.log(message);
}

function fail(message) {
  process.stderr.write(`✗ ${message}\n`);
}

function tail(text, maxLines = 40) {
  const lines = String(text || '').trimEnd().split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

function toPosix(value) {
  return String(value || '').replace(/\\/g, '/');
}

function parseArgs(argv) {
  const opts = { dryRun: false, skipTests: false, json: false, help: false, repo: '', outDir: '' };
  const errors = [];
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length).trim();
    else if (arg.startsWith('--out-dir=')) opts.outDir = arg.slice('--out-dir='.length).trim();
    else errors.push(`未知参数：${arg}`);
  }
  return { opts, errors };
}

function readJsonSafe(abs) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(abs, 'utf8')) };
  } catch (error) {
    return { ok: false, value: undefined, error };
  }
}

/** 读取并交叉校验 5 处版本锁；任一处缺失/非法/漂移都返回问题清单。 */
function readVersions(repoRoot) {
  const versions = [];
  const problems = [];
  for (const rel of VERSION_LOCK_FILES) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) {
      problems.push(`缺少版本锁文件：${rel}`);
      continue;
    }
    const read = readJsonSafe(abs);
    if (!read.ok) {
      problems.push(`${rel} 不是合法 JSON：${read.error.message}`);
      continue;
    }
    const raw = read.value && read.value.version;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      problems.push(`${rel} 缺少 version`);
      continue;
    }
    versions.push({ label: rel, version: String(raw).trim() });
  }
  if (problems.length) return { ok: false, problems };
  if (versions.length !== VERSION_LOCK_FILES.length) {
    return { ok: false, problems: [`版本锁文件数异常：期望 ${VERSION_LOCK_FILES.length} 处，实际 ${versions.length} 处`] };
  }

  const distinct = [...new Set(versions.map((item) => item.version))];
  if (distinct.length > 1) {
    return {
      ok: false,
      problems: [
        `5 处版本锁不一致：${versions.map((item) => `${item.label}=${item.version}`).join(' · ')}`,
        '请先同步上述 5 处版本号（vendor/agy-fast 为独立上游 0.3.4，不参与同步）再打包。',
      ],
    };
  }
  const version = distinct[0];
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) {
    return { ok: false, problems: [`版本号含不安全字符（无法用于文件名）：${version}`] };
  }
  return { ok: true, version, versions };
}

const IGNORED_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'build',
  'dist',
  'tmp',
  '.dsh-context',
  '.dsh-ops',
  '.gate-logs',
  'coverage',
  '.cache',
]);

function walkRepoFiles(dirAbs, out = []) {
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_WALK_DIRS.has(entry.name)) continue;
      walkRepoFiles(abs, out);
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

/** 校验根 package.json / dsh-plugin/package.json 无依赖声明，且仓库内没有 package-lock.json。 */
function checkZeroDependencies(repoRoot) {
  const problems = [];
  const manifests = [];
  for (const rel of ZERO_DEP_MANIFESTS) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) {
      problems.push(`缺少依赖清单：${rel}`);
      continue;
    }
    const read = readJsonSafe(abs);
    if (!read.ok) {
      problems.push(`${rel} 不是合法 JSON：${read.error.message}`);
      continue;
    }
    const pkg = read.value && typeof read.value === 'object' ? read.value : {};
    const declared = [];
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      if (Object.prototype.hasOwnProperty.call(pkg, field)) {
        const value = pkg[field];
        const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
        declared.push(`${field}${keys.length ? `(${keys.join(', ')})` : ''}`);
      }
    }
    for (const field of ['bundledDependencies', 'bundleDependencies']) {
      if (Array.isArray(pkg[field]) && pkg[field].length > 0) {
        declared.push(`${field}(${pkg[field].join(', ')})`);
      }
    }
    if (declared.length > 0) {
      problems.push(`${rel} 必须保持零依赖，但声明了：${declared.join('、')}`);
    }
    manifests.push(rel);
  }

  const lockFiles = walkRepoFiles(repoRoot)
    .filter((abs) => basename(abs) === 'package-lock.json')
    .map((abs) => relative(repoRoot, abs).split(sep).join('/'))
    .sort();
  for (const rel of lockFiles) {
    problems.push(`仓库不得包含 ${rel}（零依赖仓库不应生成 npm lockfile）`);
  }
  return { ok: problems.length === 0, problems, manifests, lockFiles };
}

function collectTestFiles(repoRoot) {
  const out = [];
  const walk = (dirAbs) => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const abs = join(dirAbs, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
        out.push(relative(repoRoot, abs).split(sep).join('/'));
      }
    }
  };
  walk(join(repoRoot, 'tests'));
  return out.sort();
}

function runTests(repoRoot) {
  const rels = collectTestFiles(repoRoot);
  if (!rels.length) {
    return { ok: false, detail: 'tests/ 下没有 *.test.mjs', stdout: '', stderr: '' };
  }
  // 剥掉 NODE_TEST_CONTEXT：避免父级 node --test 环境把子测试进程切成 v8 序列化协议。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--test', ...rels], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    maxBuffer: 256 * 1024 * 1024,
    timeout: 900000,
    windowsHide: true,
  });
  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  if (res.error) return { ok: false, detail: `spawn 错误：${res.error.message}`, stdout, stderr };
  if (res.status !== 0) return { ok: false, detail: `node --test 退出码 ${res.status}`, stdout, stderr };
  const match = /(?:ℹ|#)\s+pass\s+(\d+)/.exec(stdout);
  return { ok: true, pass: match ? Number(match[1]) : null, files: rels.length, stdout, stderr };
}

function isForbiddenArchivePath(rel) {
  const parts = String(rel).split('/').filter(Boolean);
  if (parts.some((part) => EXCLUDED_ARCHIVE_DIRS.has(part))) return true;
  const base = parts[parts.length - 1] || '';
  const lower = base.toLowerCase();
  if (lower === '.ds_store' || lower === 'thumbs.db') return true;
  if (/\.(?:log|tmp|temp|swp|swo|bak|orig|rej)$/i.test(base)) return true;
  if (base.startsWith('~$') || base.endsWith('~')) return true;
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (SENSITIVE_NAMES.has(lower)) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(base)) return true;
  if (/(?:secret|credential|token)s?\.(?:json|txt|ya?ml|ini|env)$/i.test(base)) return true;
  if (/^dsh-(?:agy|codex|bridge)-client\.json$/i.test(base)) return true;
  if (lower.endsWith('.local.json')) return true;
  return false;
}

function collectTree(repoRoot, dirRel) {
  const rootAbs = join(repoRoot, dirRel);
  if (!existsSync(rootAbs)) return [];
  const out = [];
  const walk = (dirAbs) => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_ARCHIVE_DIRS.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(repoRoot, abs).split(sep).join('/');
        if (!isForbiddenArchivePath(rel)) out.push(rel);
      }
    }
  };
  walk(rootAbs);
  return out.sort();
}

/** 严格白名单：返回 {files, missing}，任何缺失或敏感文件命中都视为校验失败。 */
function buildWhitelist(repoRoot) {
  const files = new Set();
  const missing = [];

  const addRequired = (rel) => {
    const abs = join(repoRoot, rel);
    let ok = false;
    try {
      ok = statSync(abs).isFile();
    } catch {
      ok = false;
    }
    if (!ok) {
      missing.push(rel);
      return;
    }
    if (isForbiddenArchivePath(rel)) {
      missing.push(`${rel}（命中敏感/临时文件规则，拒绝打包）`);
      return;
    }
    files.add(rel);
  };

  for (const rel of REQUIRED_FILES) addRequired(rel);
  for (const dirRel of WHITELIST_TREES) {
    if (!existsSync(join(repoRoot, dirRel))) {
      missing.push(`${dirRel}/`);
      continue;
    }
    for (const rel of collectTree(repoRoot, dirRel)) files.add(rel);
  }

  return { files: [...files].sort(), missing: [...new Set(missing)].sort() };
}

function archiveNames(version) {
  return {
    full: `dsh-agy-codex-v${version}.tar.gz`,
    dsh: `dsh-plugin-dsh-agy-codex-v${version}.tar.gz`,
    agy: `agy-plugin-dsh-agy-codex-v${version}.tar.gz`,
    codex: `codex-plugin-dsh-agy-codex-v${version}.tar.gz`,
    economy: `codex-economy-plugin-dsh-economy-v${version}.tar.gz`,
    sums: 'SHA256SUMS.txt',
  };
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function resolveTarBin() {
  if (process.platform === 'win32' && process.env.SystemRoot) {
    const sysTar = join(process.env.SystemRoot, 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function runTar(tarBin, args) {
  return spawnSync(tarBin, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 300000,
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return String(bytes);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function stageAndPack({ repoRoot, outRoot, version, files }) {
  const versionDir = join(outRoot, `v${version}`);
  const stageName = `dsh-agy-codex-v${version}`;
  const stageDir = join(versionDir, stageName);
  const names = archiveNames(version);
  const tarBin = resolveTarBin();

  // 安全边界：只清理输出根下本版本命名的目录。
  if (basename(versionDir) !== `v${version}` || basename(stageDir) !== stageName) {
    return { ok: false, problems: ['内部错误：输出目录名与版本不匹配'] };
  }
  rmSync(versionDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  for (const rel of files) {
    const dest = join(stageDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(repoRoot, rel), dest);
  }

  const archives = [
    {
      name: names.full,
      args: ['-czf', join(versionDir, names.full), '-C', versionDir, stageName],
    },
    {
      name: names.dsh,
      args: ['-czf', join(versionDir, names.dsh), '-C', join(stageDir, 'dsh-plugin'), '.'],
    },
    {
      name: names.agy,
      args: ['-czf', join(versionDir, names.agy), '-C', join(stageDir, 'clients', 'agy-plugin'), '.'],
    },
    {
      name: names.codex,
      args: ['-czf', join(versionDir, names.codex), '-C', join(stageDir, 'clients', 'codex-plugin'), '.'],
    },
    {
      name: names.economy,
      args: [
        '-czf',
        join(versionDir, names.economy),
        '-C',
        join(stageDir, 'clients', 'codex-economy-plugin'),
        '.',
      ],
    },
  ];

  const problems = [];
  for (const archive of archives) {
    const res = runTar(tarBin, archive.args);
    if (res.error || res.status !== 0) {
      const detail = res.error ? res.error.message : res.stderr || `退出码 ${res.status}`;
      problems.push(
        `tar 打包失败（${archive.name}）：${detail}\n` +
          '  需要系统自带 tar（Windows 10/11、macOS、Linux 均内置）。',
      );
    }
  }
  if (problems.length) return { ok: false, problems };

  const sumsPath = join(versionDir, names.sums);
  const sumLines = archives.map((archive) => {
    const abs = join(versionDir, archive.name);
    return `${sha256(abs)}  ${archive.name}`;
  });
  writeFileSync(sumsPath, `${sumLines.join('\n')}\n`, 'utf8');

  const outputs = archives.map((archive) => {
    const abs = join(versionDir, archive.name);
    return {
      name: archive.name,
      path: toPosix(abs),
      size: statSync(abs).size,
      sha256: sha256(abs),
    };
  });
  outputs.push({
    name: names.sums,
    path: toPosix(sumsPath),
    size: statSync(sumsPath).size,
  });

  rmSync(stageDir, { recursive: true, force: true });
  return { ok: true, outputs, versionDir: toPosix(versionDir) };
}

function printPlan(files, outRoot, version) {
  console.log(`[dry-run] 白名单 ${files.length} 个文件：`);
  for (const rel of files) console.log(`  + ${rel}`);
  const names = archiveNames(version);
  console.log('\n将产出（本次未写入）：');
  for (const name of [names.full, names.dsh, names.agy, names.codex, names.economy, names.sums]) {
    console.log(`  ${toPosix(join(outRoot, `v${version}`, name))}`);
  }
}

function main() {
  const { opts, errors } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  jsonMode = opts.json;
  if (errors.length) {
    for (const err of errors) fail(err);
    return 2;
  }

  const repoRoot = opts.repo ? resolve(opts.repo) : REPO_ROOT;
  if (
    !existsSync(join(repoRoot, 'package.json')) ||
    !existsSync(join(repoRoot, 'dsh-plugin')) ||
    !existsSync(join(repoRoot, 'clients'))
  ) {
    fail(`不是有效的三端仓根目录：${toPosix(repoRoot)}`);
    return 2;
  }

  const result = { ok: false, mode: opts.dryRun ? 'dry-run' : 'release', repo: toPosix(repoRoot) };
  info(`[pack-release] ${opts.dryRun ? 'dry-run（零写入）' : '正式打包'} · ${result.repo}`);

  // 1) 5 处版本锁
  const versionInfo = readVersions(repoRoot);
  if (!versionInfo.ok) {
    for (const problem of versionInfo.problems) fail(problem);
    return 2;
  }
  result.version = versionInfo.version;
  result.versions = versionInfo.versions;
  info(
    `[1/5] 版本锁通过：${versionInfo.version}（5 处声明一致；vendor/agy-fast 独立上游版本不纳入锁）`,
  );

  // 2) 零依赖
  const zeroDeps = checkZeroDependencies(repoRoot);
  result.zeroDependencies = {
    ok: zeroDeps.ok,
    manifests: zeroDeps.manifests,
    lockFiles: zeroDeps.lockFiles,
  };
  if (!zeroDeps.ok) {
    for (const problem of zeroDeps.problems) fail(problem);
    return 2;
  }
  info('[2/5] 零依赖校验通过：根 package.json / dsh-plugin/package.json 无依赖声明，且无 package-lock.json');

  // 3) 全量单测（含隐私门禁）
  if (opts.skipTests) {
    result.tests = { skipped: true };
    info('[3/5] 全量单测：--skip-tests 跳过');
  } else {
    info('[3/5] 运行全量单测与隐私门禁 …');
    const tests = runTests(repoRoot);
    result.tests = {
      skipped: false,
      ok: tests.ok,
      files: tests.files || 0,
      pass: tests.pass ?? null,
    };
    if (!tests.ok) {
      fail(`单测 / 隐私门禁失败：${tests.detail}`);
      const combined = `${tests.stdout}\n${tests.stderr}`;
      const failures = combined.split(/\r?\n/).filter((line) => /^\s*(?:not ok |✖ )/.test(line));
      if (failures.length) process.stderr.write(`${failures.slice(0, 20).join('\n')}\n`);
      if (combined.trim()) process.stderr.write(`${tail(combined, 60)}\n`);
      return 1;
    }
    info(`[3/5] 全量单测通过${tests.pass == null ? '' : `（${tests.pass} pass）`}`);
  }

  // 4) 白名单
  const whitelist = buildWhitelist(repoRoot);
  result.files = whitelist.files;
  result.missing = whitelist.missing;
  if (whitelist.missing.length) {
    fail(`白名单缺失或命中敏感规则（${whitelist.missing.length}）：${whitelist.missing.join(', ')}`);
    return 2;
  }
  info(
    `[4/5] 白名单 ${whitelist.files.length} 个文件（已排除 node_modules / .git / 临时文件 / 敏感配置）`,
  );

  // 5) 归档 / dry-run
  const outRoot = opts.outDir ? resolve(opts.outDir) : join(repoRoot, 'build', 'release');
  if (opts.dryRun) {
    const names = archiveNames(versionInfo.version);
    result.outputs = [names.full, names.dsh, names.agy, names.codex, names.economy, names.sums].map(
      (name) => ({
        name,
        path: toPosix(join(outRoot, `v${versionInfo.version}`, name)),
      }),
    );
    result.ok = true;
    if (jsonMode) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printPlan(whitelist.files, outRoot, versionInfo.version);
    return 0;
  }

  const pack = stageAndPack({
    repoRoot,
    outRoot,
    version: versionInfo.version,
    files: whitelist.files,
  });
  if (!pack.ok) {
    for (const problem of pack.problems) fail(problem);
    return 1;
  }
  result.outputs = pack.outputs;
  result.versionDir = pack.versionDir;
  result.ok = true;

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  info(`[5/5] 发布包完成 → ${pack.versionDir}`);
  for (const output of pack.outputs) {
    console.log(
      `  ✓ ${output.name}  ${formatBytes(output.size)}${output.sha256 ? `  sha256:${output.sha256.slice(0, 16)}…` : ''}`,
    );
  }
  return 0;
}

process.exitCode = main();
