/**
 * T24：三端主仓开源发布隐私与版本卫生零泄漏门禁。
 *
 * 纯 `node:test` + `node:assert/strict`，不依赖任何外部命令。
 * 扫描仓库内源码与配置文件（排除 .git / node_modules / build / tmp 等运行产物），
 * 并跳过本测试文件自身——它必须把被禁特征写成拼接后的正则字面量才能断言它们不出现。
 *
 * 断言范围：
 *   1. 零本机绝对路径（例如盘符 Users 路径、工作区硬编码、本机账号路径）；
 *   2. 零明文密钥 / token 泄露（常见供应商 key、GitHub token、私钥块等）；
 *   3. 仓库内不存在 package-lock.json；
 *   4. LICENSE 存在且为 MIT 协议；
 *   5. 5 处版本锁完全一致（vendor/agy-fast 独立上游 0.3.4 不纳入）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isOptionalImport } from '../scripts/gate-and-sync.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const SELF_KEY = process.platform === 'win32' ? resolve(SELF).toLowerCase() : resolve(SELF);

const VERSION_LOCK_FILES = Object.freeze([
  'package.json',
  'dsh-plugin/package.json',
  'clients/agy-plugin/plugin.json',
  'clients/codex-plugin/.codex-plugin/plugin.json',
  'clients/codex-economy-plugin/.codex-plugin/plugin.json',
]);

const SKIP_SCAN_DIRS = new Set([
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

const SKIP_SCAN_FILE_RE = /(?:\.log|\.tmp|\.temp|\.swp|\.swo|\.bak|\.orig)$/i;

/**
 * 被禁特征：全部由字符串片段拼接，避免本文件自身命中（同时 collectTargets 也会显式跳过 SELF）。
 * 只拦截具体的本机路径形态与高置信度密钥形态，不误伤通用占位符、公开 GitHub 账号或普通示例路径。
 */
const FORBIDDEN = [
  {
    id: 'host-absolute-path',
    re: new RegExp('[A-Za-z]:[\\\\/]+' + 'Us' + 'ers[\\\\/]+(?![<$%])[^\\\\/\\s"\'<>]+', 'i'),
  },
  {
    id: 'host-account-path',
    re: new RegExp(
      '(?:[A-Za-z]:[\\\\/]+|/)' + '(?:Users|users|home)' + '[\\\\/]+' + '11' + '233',
      'i',
    ),
  },
  {
    id: 'host-workspace-literal',
    re: new RegExp('(?:A' + 'GY|DSH)' + '_' + 'Box'),
  },
  {
    id: 'private-credential-file',
    re: new RegExp('ustc' + '-oidc', 'i'),
  },
  {
    id: 'secret-openai-key',
    re: new RegExp('s' + 'k-' + '[A-Za-z0-9_-]{24,}'),
  },
  {
    id: 'secret-github-token',
    re: new RegExp(
      '(?:g' + 'hp_|g' + 'ho_|g' + 'hu_|g' + 'hs_|g' + 'hr_)[A-Za-z0-9]{30,}',
    ),
  },
  {
    id: 'secret-github-fine-grained-token',
    re: new RegExp('github' + '_pat_' + '[A-Za-z0-9_]{40,}'),
  },
  {
    id: 'secret-aws-access-key',
    re: new RegExp('A' + 'KIA' + '[0-9A-Z]{16}'),
  },
  {
    id: 'secret-slack-token',
    re: new RegExp('x' + 'ox[baprs]-[A-Za-z0-9-]{10,}'),
  },
  {
    id: 'secret-private-key-block',
    re: new RegExp('-{5}BEGIN ' + '[A-Z ]*PRIVATE KEY' + '-{5}'),
  },
  {
    id: 'secret-google-api-key',
    re: new RegExp('A' + 'Iza' + '[0-9A-Za-z_-]{35}'),
  },
];

function walkAllFiles(dirAbs, out = []) {
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      walkAllFiles(abs, out);
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

function collectScanTargets() {
  return walkAllFiles(REPO).filter((abs) => {
    const key = process.platform === 'win32' ? resolve(abs).toLowerCase() : resolve(abs);
    if (key === SELF_KEY) return false;
    if (SKIP_SCAN_FILE_RE.test(basename(abs))) return false; // 运行期日志 / 临时文件
    if (basename(abs) === 'package-lock.json') return false; // 由 t24-3 单独断言不存在
    try {
      if (statSync(abs).size > 4 * 1024 * 1024) return false;
    } catch {
      return false;
    }
    return true;
  });
}

function matchesForbidden(text) {
  return FORBIDDEN.filter(({ re }) => re.test(text));
}

function scan() {
  const hits = [];
  const targets = collectScanTargets();
  for (const abs of targets) {
    const rel = relative(REPO, abs).split(sep).join('/');
    let buffer;
    try {
      buffer = readFileSync(abs);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue; // 跳过二进制文件
    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const found = matchesForbidden(lines[index]);
      if (found.length > 0) {
        hits.push(`${rel}:${index + 1} 命中 ${found.map((item) => item.id).join(',')}`);
      }
    }
  }
  return { hits, scanned: targets.length };
}

function collectPackageLockFiles(dirAbs, out = []) {
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'build' || entry.name === 'tmp') {
        continue;
      }
      collectPackageLockFiles(join(dirAbs, entry.name), out);
    } else if (entry.isFile() && entry.name === 'package-lock.json') {
      out.push(relative(REPO, join(dirAbs, entry.name)).split(sep).join('/'));
    }
  }
  return out;
}

test('t24-1 仓库源码与配置 0 处隐私 / 明文密钥命中', () => {
  const { hits, scanned } = scan();
  assert.ok(scanned > 100, `扫描文件数异常偏少（${scanned}），门禁可能没有真正工作`);
  assert.deepEqual(hits, [], `发现 ${hits.length} 处隐私或密钥命中：\n${hits.join('\n')}`);
});

test('only the guarded host import at its intended entry is optional', () => {
  const file = 'dsh-plugin/index.js';
  const spec = '@deepseek-ai/schemastery';
  const guarded = "try { const schema = await import('" + spec + "'); } catch {}";
  const index = guarded.indexOf('import');
  assert.equal(isOptionalImport(file, spec, guarded, index), true);
  assert.equal(isOptionalImport('dsh-plugin/lib/other.mjs', spec, guarded, index), false);
  assert.equal(isOptionalImport(file, 'other', guarded, index), false);
  assert.equal(isOptionalImport(file, spec, guarded.slice(index), 0), false);
  assert.equal(isOptionalImport(file, spec, guarded.slice(0, -8), index), false);
});

test('t24-2 门禁自身有效：正样本必须命中，通用占位路径与公开账号不得误伤', () => {
  const windowsUsers = ['C:', 'Users'].join('/');
  const probe = [
    windowsUsers + '/alice/.ssh/id_rsa',
    'E:/AGY' + '_Box/dsh-agy-codex',
    'D:/DSH' + '_Box/project',
    '/home/' + '11' + '233' + '/.ssh',
    's' + 'k-' + 'A'.repeat(32),
    'g' + 'hp_' + 'B'.repeat(36),
    'github' + '_pat_' + 'C'.repeat(48),
    'A' + 'KIA' + 'D'.repeat(16),
    'x' + 'oxb-' + '1'.repeat(24),
    '-----BEGIN ' + 'RSA PRIVATE ' + 'KEY-----',
    'A' + 'Iza' + 'E'.repeat(35),
  ];
  for (const sample of probe) {
    assert.ok(
      matchesForbidden(sample).length > 0,
      `正样本未被拦截：${sample}`,
    );
  }

  const safe = [
    'D:/workspace/demo',
    '/Users/alice/project',
    windowsUsers + '/<username>/.ssh',
    '~/.dsh/dsh-agy-client.json',
    'AGY_HOME',
    'HaGemi-' + '11' + '233',
    'https://github.com/HaGemi-' + '11' + '233',
    '/alpha/users/bob/profile?token=***&tab=1',
    'mcp(dsh-agy-codex_dsh/*)',
    'node scripts/pack-release.mjs --dry-run',
  ];
  for (const sample of safe) {
    assert.equal(
      matchesForbidden(sample).length,
      0,
      `负样本被误伤：${sample} → ${matchesForbidden(sample).map((item) => item.id).join(',')}`,
    );
  }
});

test('t24-3 仓库内不存在 package-lock.json', () => {
  const locks = collectPackageLockFiles(REPO).sort();
  assert.deepEqual(locks, [], `零依赖仓库不得提交 lockfile：${locks.join(', ')}`);
});

test('t24-4 LICENSE 存在且为 MIT 开源协议', () => {
  const licensePath = join(REPO, 'LICENSE');
  assert.ok(existsSync(licensePath), '仓库根目录必须存在 LICENSE');
  const text = readFileSync(licensePath, 'utf8');
  assert.match(text, /^MIT License\b/, 'LICENSE 必须以 MIT License 开头');
  assert.match(text, /Copyright \(c\) \d{4}\b/, 'LICENSE 必须包含版权行');
  assert.match(text, /Permission is hereby granted, free of charge/, 'LICENSE 必须包含 MIT 授权正文');
});

test('t24-5 五处版本锁完全一致（vendor/agy-fast 0.3.4 不纳入）', () => {
  assert.equal(VERSION_LOCK_FILES.length, 5, '版本锁必须恰好覆盖 5 处');
  const versions = VERSION_LOCK_FILES.map((rel) => {
    const abs = join(REPO, rel);
    assert.ok(existsSync(abs), `缺少版本锁文件：${rel}`);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(abs, 'utf8'));
    } catch (error) {
      assert.fail(`${rel} 不是合法 JSON：${error.message}`);
    }
    const version = parsed && typeof parsed.version === 'string' ? parsed.version.trim() : '';
    assert.ok(version, `${rel} 缺少非空 version`);
    return { rel, version };
  });
  const distinct = [...new Set(versions.map((item) => item.version))];
  assert.equal(
    distinct.length,
    1,
    `5 处版本锁不一致：\n${versions.map((item) => `${item.rel}=${item.version}`).join('\n')}`,
  );
  assert.match(distinct[0], /^[0-9A-Za-z][0-9A-Za-z.+-]*$/, `版本号含非法字符：${distinct[0]}`);
});
