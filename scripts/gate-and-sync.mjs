#!/usr/bin/env node
/**
 * Single-entry mothership gate for the unified bridge.
 *
 * One invocation, four stages, fail-fast:
 *
 *   1. unit tests      — every `tests/*.test.mjs` (p1a … p2d) via `node --test`;
 *   2. static scan     — zero host-absolute paths, zero credential literals,
 *                        zero external runtime imports, four-way version alignment;
 *   3. doctor          — `node scripts/doctor.mjs --json` must be fully green;
 *   4. live AGY sync   — only when the host already has
 *                        `<agyHome>/config/plugins/dsh-bridge` and
 *                        `--skip-live-sync` was not passed.
 *
 * `--skip-live-sync` performs zero writes outside the repository, which is what
 * CI and sandboxed agents should use.
 *
 * Usage:
 *   node scripts/gate-and-sync.mjs                 # human summary
 *   node scripts/gate-and-sync.mjs --json          # machine-readable only
 *   node scripts/gate-and-sync.mjs --skip-live-sync
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BRIDGE_VERSION,
  agyClientDir,
  detectState,
  listProfiles,
  readBridgeVersions,
  readJsonSafe,
  resolveProfile,
  toPosix,
} from './lib/tri-install.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCAN_DIRS = ['dsh-plugin', 'clients', 'scripts', 'tests', 'contracts', '.agents'];
const TEST_TIMEOUT_MS = 900_000;
const DOCTOR_TIMEOUT_MS = 600_000;
const INSTALL_TIMEOUT_MS = 300_000;

/* ------------------------------------------------------------------ *
 * Argument parsing
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = { json: false, skipLiveSync: false, help: false };
  const errors = [];
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--skip-live-sync') opts.skipLiveSync = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else errors.push(`未知参数：${arg}`);
  }
  return { opts, errors };
}

const HELP = `用法:
  node scripts/gate-and-sync.mjs [--skip-live-sync] [--json]

阶段:
  1. 全量单测（node --test tests/*.test.mjs，含 p1a…p2d）
  2. 风控静态扫描（本机绝对路径 / 凭据字面量 / 外部运行时依赖 / 版本对齐 ${BRIDGE_VERSION}）
  3. node scripts/doctor.mjs --json 全绿
  4. AGY 客户端同步（仅当本机 <agyHome>/config/plugins/dsh-bridge 已存在）

选项:
  --skip-live-sync  跳过第 4 步，零真机写入
  --json            只输出结构化 JSON
  --help, -h        显示本帮助
`;

/* ------------------------------------------------------------------ *
 * Process helpers
 * ------------------------------------------------------------------ */

function runNode(args, timeoutMs) {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    signal: result.signal || null,
    error: result.error ? String(result.error.message || result.error) : '',
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    tail: output.split(/\r?\n/).slice(-24).join('\n'),
    elapsedMs: Date.now() - startedAt,
  };
}

function discoverTests() {
  try {
    return readdirSync(join(REPO_ROOT, 'tests'))
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join('tests', name));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * Static scan
 *
 * Patterns that detect host paths / keys are assembled from fragments so this
 * scanner never flags its own source (contract §1: no self-inflicted hits).
 * ------------------------------------------------------------------ */

const HOST_HOME_RE = new RegExp('[A-Za-z]:[\\\\/]' + 'Us' + 'ers[\\\\/]');
const HOST_MARK_RE = new RegExp(['AGY', 'Box'].join('_'));
const CREDENTIAL_RES = [
  new RegExp('s' + 'k-[A-Za-z0-9]{24,}'),
  new RegExp('g' + 'hp_[A-Za-z0-9]{30,}'),
  new RegExp('A' + 'KIA[0-9A-Z]{16}'),
  new RegExp('-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}'),
  new RegExp('x' + 'ox[bp]-[A-Za-z0-9-]{10,}'),
];
const IMPORT_FROM_RE = /(?:^|\n)\s*(?:import|export)\s[^;\n]*?\sfrom\s+['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function walkText(dirAbs, out) {
  let entries = [];
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const abs = join(dirAbs, entry.name);
    if (entry.isDirectory()) walkText(abs, out);
    else if (entry.isFile() && /\.(mjs|js|json|cjs)$/i.test(entry.name)) out.push(abs);
  }
  return out;
}

// Only these try/catch imports are supplied by the host or a build tool.
// Static imports, other files and other packages still require zero dependencies.
const OPTIONAL_IMPORTS = new Map([
  ['dsh-plugin/index.js', '@deepseek-ai/schemastery'],
  ['clients/agy-plugin/ui/src/settings-main.mjs', '@modelcontextprotocol/ext-apps'],
  ['scripts/build-mcp-app.mjs', 'esbuild'],
]);

export function isOptionalImport(file, spec, text, index) {
  return OPTIONAL_IMPORTS.get(file) === spec &&
    /\btry\s*\{\s*const\s+\w+\s*=\s*await\s*$/.test(text.slice(0, index)) &&
    /^import\s*\(/.test(text.slice(index)) &&
    /\}\s*catch\b/.test(text.slice(index, index + 600));
}

function scanStatic() {
  const violations = [];
  const files = [];
  for (const dir of SCAN_DIRS) {
    if (!existsSync(join(REPO_ROOT, dir))) continue;
    walkText(join(REPO_ROOT, dir), files);
  }
  files.sort();

  const push = (file, rule, detail, lineNo) => {
    violations.push({ file: toPosix(file), rule, detail, line: lineNo || 0 });
  };

  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index];
      if (HOST_HOME_RE.test(raw)) push(file, 'host-absolute-path', raw.trim().slice(0, 160), index + 1);
      if (HOST_MARK_RE.test(raw)) push(file, 'host-workspace-literal', raw.trim().slice(0, 160), index + 1);
      for (const pattern of CREDENTIAL_RES) {
        if (pattern.test(raw)) {
          push(file, 'credential-literal', raw.trim().slice(0, 160), index + 1);
          break;
        }
      }
    }

    if (!/\.(mjs|js|cjs)$/i.test(file)) continue;
    const specifiers = [];
    for (const match of text.matchAll(IMPORT_FROM_RE)) specifiers.push({ spec: match[1], index: match.index || 0 });
    for (const match of text.matchAll(DYNAMIC_IMPORT_RE)) {
      if (!isOptionalImport(toPosix(relative(REPO_ROOT, file)), match[1], text, match.index)) {
        specifiers.push({ spec: match[1], index: match.index });
      }
    }
    for (const { spec, index } of specifiers) {
      const local = spec.startsWith('node:') || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#');
      if (local) continue;
      const lineNo = text.slice(0, index).split(/\r?\n/).length;
      push(file, 'external-runtime-dependency', spec, lineNo);
    }
  }

  return { ok: violations.length === 0, filesScanned: files.length, violations };
}

function scanManifests() {
  const violations = [];
  const versions = readBridgeVersions();
  if (!versions.aligned) {
    violations.push({
      file: 'package.json',
      rule: 'version-mismatch',
      detail: `root=${versions.root} plugin=${versions.plugin} agy=${versions.agyClient} codex=${versions.codexClient}（期望 ${versions.expected}）`,
      line: 0,
    });
  }
  for (const [label, file] of [
    ['root', join(REPO_ROOT, 'package.json')],
    ['dsh-plugin', join(REPO_ROOT, 'dsh-plugin', 'package.json')],
  ]) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      violations.push({ file: toPosix(file), rule: 'manifest-unreadable', detail: error.message, line: 0 });
      continue;
    }
    for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const declared = pkg && typeof pkg[key] === 'object' && pkg[key] !== null ? Object.keys(pkg[key]) : [];
      if (declared.length > 0) {
        violations.push({ file: toPosix(file), rule: 'external-runtime-dependency', detail: `${label}.${key}: ${declared.join(',')}`, line: 0 });
      }
    }
    if (Array.isArray(pkg.bundledDependencies) && pkg.bundledDependencies.length > 0) {
      violations.push({ file: toPosix(file), rule: 'external-runtime-dependency', detail: `${label}.bundledDependencies`, line: 0 });
    }
  }
  return { ok: violations.length === 0, versions, violations };
}

/* ------------------------------------------------------------------ *
 * Stages
 * ------------------------------------------------------------------ */

function stageTests() {
  const files = discoverTests();
  if (files.length === 0) return { id: 'unit-tests', ok: false, detail: 'tests/ 下没有 *.test.mjs', tail: '' };
  const run = runNode(['--test', ...files], TEST_TIMEOUT_MS);
  const counts = (() => {
    const pick = (label) => {
      const prefix = `ℹ ${label} `;
      const hit = run.stdout.split('\n').map((entry) => entry.trim()).find((entry) => entry.startsWith(prefix));
      if (!hit) return null;
      const digits = hit.match(/[0-9]+/g);
      return digits && digits.length ? Number(digits[0]) : null;
    };
    return { pass: pick('pass'), fail: pick('fail') };
  })();
  return {
    id: 'unit-tests',
    ok: run.ok,
    detail: `${files.length} 个测试文件${counts.pass == null ? '' : `；pass=${counts.pass}`}${counts.fail ? ` fail=${counts.fail}` : ''}`,
    files,
    tail: run.ok ? '' : run.tail,
    status: run.status,
    elapsedMs: run.elapsedMs,
  };
}

function stageStatic() {
  const scan = scanStatic();
  const manifests = scanManifests();
  const violations = [...scan.violations, ...manifests.violations];
  return {
    id: 'static-scan',
    ok: violations.length === 0,
    detail: `${scan.filesScanned} 个文件已扫描；${violations.length} 处违规`,
    filesScanned: scan.filesScanned,
    versions: manifests.versions,
    violations,
  };
}

function stageDoctor() {
  const run = runNode(['scripts/doctor.mjs', '--json'], DOCTOR_TIMEOUT_MS);
  let report = null;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    report = null;
  }
  const checks = report && Array.isArray(report.checks) ? report.checks : [];
  const passed = checks.filter((entry) => entry.status === 'ok').length;
  const ok = run.ok && Boolean(report && report.ok === true);
  return {
    id: 'doctor',
    ok,
    detail: report ? `${passed}/${checks.length} 项通过` : `doctor 输出无法解析（退出码 ${run.status}）`,
    report,
    tail: ok ? '' : run.tail,
    status: run.status,
    elapsedMs: run.elapsedMs,
  };
}

/**
 * Pick the profile the live sync has to refresh.
 *
 * `install.mjs` refuses to guess between several profiles (`ambiguous`, exit 2).
 * That is right for the first cutover, but wrong for a daily sync: an already
 * cut-over host nearly always carries more than one profile (desktop + web +
 * leftovers), so passing no `--profile` made this stage report a failure that
 * needed no action at all. Mirror `upgrade.mjs`: when exactly one profile is
 * already cut over, that one is the target. Anything else stays unresolved
 * instead of being guessed, because the cutover edits a real package.json.
 */
function resolveLiveSyncProfile() {
  const resolved = resolveProfile({ name: '' });
  if (resolved.ok) return { ok: true, name: resolved.profile.name, reason: '' };

  const candidates = Array.isArray(resolved.candidates) ? resolved.candidates.join(', ') : '';
  if (resolved.reason !== 'ambiguous') {
    const why = resolved.reason === 'no-profiles-dir'
      ? `未找到 DSH profile 目录：${toPosix(resolved.profilesDir || '')}`
      : `无法解析 DSH profile（${resolved.reason}）；候选：${candidates || '（无）'}`;
    return { ok: false, name: '', reason: why };
  }

  const switched = listProfiles().profiles.filter((entry) => {
    if (!entry.hasPackage) return false;
    return detectState(entry.dir, readJsonSafe(entry.packageFile).value) !== 'clean';
  });
  if (switched.length === 1) return { ok: true, name: switched[0].name, reason: '' };

  const names = switched.map((entry) => entry.name).join(', ');
  return {
    ok: false,
    name: '',
    reason: switched.length === 0
      ? `多个 profile 均未切桥（${candidates || '（无）'}），无法确定同步目标；请手动执行 node scripts/install.mjs --switch --profile=<名称>`
      : `多个 profile 均已切桥（${names}），无法确定同步目标；请手动执行 node scripts/install.mjs --switch --profile=<名称>`,
  };
}

function stageLiveSync() {
  const target = agyClientDir();
  if (!existsSync(target)) {
    return { id: 'agy-client-sync', ok: true, skipped: true, detail: `本机未安装 AGY 现场（${toPosix(target)} 不存在），跳过真机同步` };
  }
  const profile = resolveLiveSyncProfile();
  if (!profile.ok) {
    return { id: 'agy-client-sync', ok: false, skipped: false, detail: profile.reason, profile: null, result: null, tail: '', status: null, elapsedMs: 0 };
  }
  const run = runNode([join('scripts', 'install.mjs'), '--switch', '--json', `--profile=${profile.name}`], INSTALL_TIMEOUT_MS);
  let result = null;
  try {
    result = JSON.parse(run.stdout);
  } catch {
    result = null;
  }
  return {
    id: 'agy-client-sync',
    ok: run.ok && Boolean(result && result.ok === true),
    skipped: false,
    detail: result && result.ok
      ? `已同步 ${toPosix(target)}（${(result.agyClient && result.agyClient.mode) || 'copy'} 模式，profile ${profile.name}）`
      : `同步失败（退出码 ${run.status}）`,
    profile: profile.name,
    result,
    tail: run.ok ? '' : run.tail,
    status: run.status,
    elapsedMs: run.elapsedMs,
  };
}

/* ------------------------------------------------------------------ *
 * Presentation
 * ------------------------------------------------------------------ */

function printHuman(stages, elapsedMs) {
  for (const stage of stages) {
    const mark = stage.skipped ? 'SKIP' : stage.ok ? 'PASS' : 'FAIL';
    process.stdout.write(`[${mark}] ${stage.id} — ${stage.detail}\n`);
    if (stage.id === 'static-scan' && !stage.ok) {
      for (const violation of stage.violations.slice(0, 30)) {
        process.stdout.write(`        ${violation.file}:${violation.line} [${violation.rule}] ${violation.detail}\n`);
      }
      if (stage.violations.length > 30) process.stdout.write(`        … 另有 ${stage.violations.length - 30} 处\n`);
    }
    if (!stage.ok && stage.tail) {
      process.stdout.write('        --- tail ---\n');
      process.stdout.write(`${stage.tail.replace(/\n/g, '\n        ')}\n`);
    }
  }
  const passed = stages.filter((stage) => stage.ok).length;
  process.stdout.write(`\n[gate] ${stages.some((stage) => !stage.ok) ? 'FAILED' : 'OK'} · ${passed}/${stages.length} 阶段 · ${(elapsedMs / 1000).toFixed(1)}s\n`);
}

async function main() {
  const { opts, errors } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (errors.length) {
    for (const error of errors) process.stderr.write(`✗ ${error}\n`);
    return 2;
  }

  const startedAt = Date.now();
  const stages = [];
  const runStage = (fn) => {
    const stage = fn();
    stages.push(stage);
    return stage.ok;
  };

  runStage(stageTests);
  if (stages[stages.length - 1].ok) runStage(stageStatic);
  if (stages.every((stage) => stage.ok)) runStage(stageDoctor);
  if (stages.every((stage) => stage.ok)) {
    if (opts.skipLiveSync) {
      stages.push({ id: 'agy-client-sync', ok: true, skipped: true, detail: '--skip-live-sync：跳过真机目录同步，零真机写入' });
    } else {
      runStage(stageLiveSync);
    }
  }

  const elapsedMs = Date.now() - startedAt;
  const ok = stages.every((stage) => stage.ok);
  const summary = {
    ok,
    stages,
    summary: {
      total: stages.length,
      pass: stages.filter((stage) => stage.ok).length,
      fail: stages.filter((stage) => !stage.ok).length,
      elapsedMs,
    },
    skippedLiveSync: opts.skipLiveSync,
    repo: { root: REPO_ROOT, agyClientDir: toPosix(agyClientDir()) },
  };

  if (opts.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else printHuman(stages, elapsedMs);

  return ok ? 0 : 1;
}

const isEntryPoint = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`[gate] crashed: ${error && error.message ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}

export { main, scanStatic, scanManifests };
