/**
 * P1-A 验收测试：安全策略 / 执行引擎 / 代码新鲜度 / 统一账本。
 *
 * 只使用 Node 内置模块 + `os.tmpdir()` 隔离目录；不含任何本机绝对路径。
 * 运行方式（由宿主主控统一执行）：node --test tests/p1a-policy-exec-ledger.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  ExecTicketManager,
  assertWorkspaceScopedPath,
  detectGitWorktree,
  isCrossDrivePath,
  isSensitiveCredentialPath,
  isUncPath,
  sanitizeAgySpawnEnv,
  sanitizeCodexSpawnEnv,
  sanitizeHostExecEnv,
  sanitizePeerSpawnEnv,
  sanitizeSpawnEnv,
  scanArgsForDeniedPaths,
  windowsDriveLetter,
} from '../dsh-plugin/lib/core/security-policy.mjs';

import {
  ExecEngine,
  decodeProcessOutput,
  killProcessTree,
  runScopedExec,
} from '../dsh-plugin/lib/core/exec-engine.mjs';

import {
  MODULE_LOADED_AT_MS,
  checkPluginCodeFreshness,
  computePluginBuildId,
} from '../dsh-plugin/lib/core/code-freshness.mjs';

import {
  UnifiedLedger,
  UsageLedger,
  createCodexEventState,
  ingestCodexJsonlLine,
  normaliseRateLimits,
  normaliseUsage,
  parseCodexJsonlEvents,
  readRolloutTokenSnapshot,
} from '../dsh-plugin/lib/core/unified-ledger.mjs';

/** 整个文件共用的隔离沙箱（OS 临时区，不写工作区）。 */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'p1a-'));

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

let dirCounter = 0;
/**
 * @param {string} label
 * @returns {string}
 */
function freshDir(label) {
  dirCounter += 1;
  const dir = path.join(SANDBOX, `${label}-${dirCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * @param {string} filePath
 * @param {string} content
 */
function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

/* ================================================================== *
 * 1. 环境变量剥离
 * ================================================================== */

describe('security-policy: spawn environment', () => {
  const raw = Object.freeze({
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    OPENAI_API_KEY: 'sk-openai',
    openai_base_url: 'https://billing.invalid',
    Openai_Org_Id: 'org-1',
    OPENAI_PROJECT_ID: 'proj-1',
    CODEX_API_KEY: 'codex-key',
    GEMINI_API_KEY: 'gemini-key',
    google_api_key: 'google-key',
    AGY_ADC_AUTH: 'adc',
    DSH_AGY_LOCAL_KEY: 'local-key',
    DSH_TRI_TOKEN: 'tri',
    DSH_CODEX_MODE: 'mode',
    FOO_API_KEY: 'foo',
    BAR_AUTH_TOKEN: 'bar',
    BRIDGE_SECRET_X: 'secret',
    DSH_AGY_BRIDGE_URL: 'http://127.0.0.1:65111',
    DSH_BRIDGE_URL: 'http://127.0.0.1:65112',
    KEEP_ME: 'kept',
  });

  test('双厂计费变量与桥接密钥大小写不敏感全剥离', () => {
    const host = sanitizeHostExecEnv(raw);

    assert.equal(host.PATH, '/usr/bin');
    assert.equal(host.KEEP_ME, 'kept');

    for (const denied of [
      'OPENAI_API_KEY',
      'openai_base_url',
      'Openai_Org_Id',
      'OPENAI_PROJECT_ID',
      'CODEX_API_KEY',
      'GEMINI_API_KEY',
      'google_api_key',
      'AGY_ADC_AUTH',
      'DSH_AGY_LOCAL_KEY',
      'DSH_TRI_TOKEN',
      'DSH_CODEX_MODE',
      'FOO_API_KEY',
      'BAR_AUTH_TOKEN',
      'BRIDGE_SECRET_X',
      'DSH_AGY_BRIDGE_URL',
    ]) {
      assert.equal(host[denied], undefined, `expected ${denied} to be stripped`);
    }

    // host 执行模式不剥通用 `*BRIDGE*`（DSH 自身需要桥接地址）；
    // 带厂商归属前缀的 `DSH_AGY_*` / `DSH_CODEX_*` / `DSH_TRI_*` 属密钥面，一律剥离。
    assert.equal(host.DSH_BRIDGE_URL, 'http://127.0.0.1:65112');
  });

  test('对等子进程额外剥离一切 *BRIDGE*（大小写不敏感）', () => {
    const peer = sanitizePeerSpawnEnv(raw);
    assert.equal(peer.DSH_AGY_BRIDGE_URL, undefined);
    assert.equal(peer.DSH_BRIDGE_URL, undefined);
    for (const key of Object.keys(peer)) {
      assert.equal(/BRIDGE/i.test(key), false, `bridge var leaked: ${key}`);
    }

    const agy = sanitizeAgySpawnEnv(raw);
    assert.equal(agy.DSH_AGY_BRIDGE_URL, undefined);
    assert.equal(agy.DSH_BRIDGE_URL, undefined);
    assert.deepEqual(agy, peer);

    const codex = sanitizeCodexSpawnEnv(raw);
    assert.equal(codex.DSH_AGY_BRIDGE_URL, undefined);
    assert.equal(codex.DSH_BRIDGE_URL, 'http://127.0.0.1:65112');
    assert.equal(codex.OPENAI_API_KEY, undefined);
  });

  test('stripBridgeVars: true 与 extraAllowed 的语义', () => {
    const stripped = sanitizeSpawnEnv(raw, { stripBridgeVars: true });
    assert.equal(stripped.DSH_AGY_BRIDGE_URL, undefined);
    assert.equal(stripped.DSH_BRIDGE_URL, undefined);

    const merged = sanitizeSpawnEnv({ PATH: '/x' }, { extraAllowed: { SAFE_TOKEN: 'v' } });
    assert.equal(merged.SAFE_TOKEN, 'v');
    assert.equal(merged.PATH, '/x');

    // 环境里同名键不会被当成「显式允许」继承过去。
    const inherited = sanitizeSpawnEnv({ OPENAI_API_KEY: 'leak', PATH: '/x' }, { extraAllowed: { OPENAI_API_KEY: undefined } });
    assert.equal(inherited.OPENAI_API_KEY, undefined);
  });
});

/* ================================================================== *
 * 2. 凭据黑名单与工作区边界
 * ================================================================== */

describe('security-policy: credential paths and workspace boundary', () => {
  test('UNC 判定兼容三种写法，扩展长度本地路径放行', () => {
    assert.equal(isUncPath('\\\\server\\share\\file.txt'), true);
    assert.equal(isUncPath('//server/share/file.txt'), true);
    assert.equal(isUncPath('\\\\?\\UNC\\server\\share\\file.txt'), true);
    assert.equal(isUncPath('\\\\.\\pipe\\x'), true);
    assert.equal(isUncPath('\\\\?\\C:\\repo\\file.txt'), false);
    assert.equal(isUncPath('/tmp/file.txt'), false);
    assert.equal(isUncPath(''), false);
    assert.equal(isUncPath(null), false);
  });

  test('跨盘符判定与盘符提取', () => {
    assert.equal(windowsDriveLetter('D:/a/b'), 'D');
    assert.equal(windowsDriveLetter('c:\\x'), 'C');
    assert.equal(windowsDriveLetter('/tmp/x'), '');
    assert.equal(isCrossDrivePath('D:/a', 'C:/b'), true);
    assert.equal(isCrossDrivePath('D:/a', 'd:/b'), false);
    assert.equal(isCrossDrivePath('/tmp/a', '/tmp/b'), false);
  });

  test('凭据黑名单覆盖 .dsh / .codex 凭据文件 / .ssh / UNC', () => {
    for (const denied of [
      '.dsh/settings.json',
      'lib/../.dsh/state.json',
      '.codex/auth.json',
      '.codex\\.sandbox-secrets',
      '.codex/config.toml',
      '.ssh/id_rsa',
      '.aws/credentials',
      '.gnupg/private.key',
      '\\\\server\\share\\x',
    ]) {
      assert.equal(isSensitiveCredentialPath(denied), true, `expected denied: ${denied}`);
    }

    for (const allowed of ['lib/core/exec-engine.mjs', 'tests/p1a-policy-exec-ledger.test.mjs', '.codex/sessions/x.jsonl']) {
      assert.equal(isSensitiveCredentialPath(allowed), false, `expected allowed: ${allowed}`);
    }
  });

  test('assertWorkspaceScopedPath normalizes directory aliases before appending missing descendants', () => {
    const root = freshDir('canonical');
    const alias = path.join(SANDBOX, 'workspace-alias');
    fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalRoot = fs.realpathSync.native(root);
    const expected = path.join(canonicalRoot, 'lib', 'deep');

    for (const [targetRoot, allowedRoot] of [[alias, canonicalRoot], [canonicalRoot, alias]]) {
      const result = assertWorkspaceScopedPath(path.join(targetRoot, 'lib', 'deep'), [allowedRoot]);
      assert.equal(result.ok, true);
      assert.equal(result.resolvedPath, expected);
      assert.equal(result.workspaceRoot, canonicalRoot);
    }
  });

  test('assertWorkspaceScopedPath 逐级 fail-closed 且 code 可区分', () => {
    const root = freshDir('ws');

    const inside = assertWorkspaceScopedPath(path.join(root, 'lib', 'deep'), [root]);
    assert.equal(inside.ok, true);
    /* Windows TEMP may use an 8.3 alias. Only the existing root can be realpathed. */
    const canonicalRoot = fs.realpathSync.native(root);
    assert.equal(inside.resolvedPath, path.join(canonicalRoot, 'lib', 'deep'));
    assert.equal(inside.workspaceRoot, canonicalRoot);

    assert.equal(assertWorkspaceScopedPath(root, [root]).ok, true);
    assert.equal(assertWorkspaceScopedPath('', [root]).code, 'INVALID_PATH');

    const credential = assertWorkspaceScopedPath(path.join(root, '.dsh', 'settings.json'), [root]);
    assert.equal(credential.ok, false);
    assert.equal(credential.code, 'CREDENTIAL_PATH_DENIED');

    const codexAuth = assertWorkspaceScopedPath(path.join(root, '.codex', 'auth.json'), [root]);
    assert.equal(codexAuth.ok, false);
    assert.equal(codexAuth.code, 'CREDENTIAL_PATH_DENIED');

    const unc = assertWorkspaceScopedPath('\\\\server\\share\\repo', [root]);
    assert.equal(unc.ok, false);
    assert.equal(unc.code, 'UNC_PATH_DENIED');

    const outside = assertWorkspaceScopedPath(path.join(root, '..', 'elsewhere'), [root]);
    assert.equal(outside.ok, false);
    assert.equal(outside.code, 'PATH_OUTSIDE_WORKSPACE');

    const rootDrive = windowsDriveLetter(root);
    const otherDrive = ['Z', 'Y', 'Q', 'D', 'E'].find((letter) => letter !== rootDrive) ?? 'Z';
    const crossDrive = assertWorkspaceScopedPath(`${otherDrive}:/definitely-outside`, [root]);
    assert.equal(crossDrive.ok, false);
    if (rootDrive !== '') {
      assert.equal(crossDrive.code, 'CROSS_DRIVE_DENIED');
    } else {
      assert.equal(crossDrive.code, 'PATH_OUTSIDE_WORKSPACE');
    }
  });

  test('scanArgsForDeniedPaths 拦截凭据与 UNC 引用，放行普通参数', () => {
    const denied = scanArgsForDeniedPaths(['--out', '.dsh/settings.json']);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'CREDENTIAL_PATH_DENIED');

    const codexAuth = scanArgsForDeniedPaths(['--config=.codex/auth.json']);
    assert.equal(codexAuth.ok, false);
    assert.equal(codexAuth.code, 'CREDENTIAL_PATH_DENIED');

    const unc = scanArgsForDeniedPaths(['\\\\server\\share\\dump.bin']);
    assert.equal(unc.ok, false);
    assert.equal(unc.code, 'UNC_PATH_DENIED');

    const fine = scanArgsForDeniedPaths(['--name', 'ok.mjs', '--depth=3']);
    assert.equal(fine.ok, true);
    assert.equal(fine.code, 'OK');
  });
});

/* ================================================================== *
 * 3. Git worktree 检测
 * ================================================================== */

describe('security-policy: git worktree detection', () => {
  test('识别 .git 目录、worktree .git 文件、向上检测与无仓库', () => {
    const repo = freshDir('repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const repoResult = detectGitWorktree(repo);
    assert.equal(repoResult.isGitRepo, true);
    assert.equal(repoResult.kind, 'dir');
    assert.equal(path.basename(repoResult.gitPath), '.git');

    const deep = path.join(repo, 'a', 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    const deepResult = detectGitWorktree(deep);
    assert.equal(deepResult.isGitRepo, true);
    assert.equal(deepResult.kind, 'dir');
    assert.equal(deepResult.worktreeRoot, path.resolve(repo));

    const worktree = freshDir('worktree');
    writeFile(path.join(worktree, '.git'), 'gitdir: ../main/.git/worktrees/wt\n');
    const worktreeResult = detectGitWorktree(worktree);
    assert.equal(worktreeResult.isGitRepo, true);
    assert.equal(worktreeResult.kind, 'file');
    assert.equal(path.basename(worktreeResult.gitPath), '.git');
    assert.equal(String(worktreeResult.gitDirTarget).replace(/\\/g, '/').endsWith('worktrees/wt'), true);

    const plain = freshDir('plain');
    const plainResult = detectGitWorktree(plain);
    assert.equal(plainResult.isGitRepo, false);
    assert.equal(plainResult.kind, 'none');
    assert.equal(plainResult.gitPath, '');
    assert.equal(detectGitWorktree('').isGitRepo, false);
  });
});

/* ================================================================== *
 * 4. 档位 B：一次性 HMAC 票据
 * ================================================================== */

describe('security-policy: ExecTicketManager', () => {
  const bootId = 'boot-A';
  const secret = 'test-secret-material';

  test('签发后可消费一次，返回 nonce', () => {
    const manager = new ExecTicketManager({ bootId, secret });
    const issued = manager.issueTicket({ ttlMs: 60_000 });

    assert.equal(issued.bootId, bootId);
    assert.equal(typeof issued.ticket, 'string');
    assert.equal(issued.ticket.split('.').length, 6);
    assert.equal(issued.expiresAtMs > Date.now(), true);

    const verified = manager.verifyAndConsume(issued.ticket);
    assert.equal(verified.ok, true);
    assert.equal(verified.nonce, issued.nonce);
  });

  test('篡改签名一律拒绝', () => {
    const manager = new ExecTicketManager({ bootId, secret });
    const issued = manager.issueTicket();

    const parts = issued.ticket.split('.');
    const signature = parts[5];
    const tampered = `${parts.slice(0, 5).join('.')}.${signature.slice(0, -1)}${signature.slice(-1) === 'A' ? 'B' : 'A'}`;

    const result = manager.verifyAndConsume(tampered);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EXEC_TICKET_REQUIRED');

    const flippedPayload = `${parts[0]}.${parts[1]}.${parts[2]}.${Number(parts[3]) + 60_000}.${parts[4]}.${signature}`;
    const payloadResult = manager.verifyAndConsume(flippedPayload);
    assert.equal(payloadResult.ok, false);
    assert.equal(payloadResult.code, 'EXEC_TICKET_REQUIRED');
  });

  test('跨 bootId 拒绝（重启后旧票据自然失效）', () => {
    const issuer = new ExecTicketManager({ bootId, secret });
    const issued = issuer.issueTicket();

    const otherBoot = new ExecTicketManager({ bootId: 'boot-B', secret });
    const result = otherBoot.verifyAndConsume(issued.ticket);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EXEC_TICKET_REQUIRED');

    const otherSecret = new ExecTicketManager({ bootId, secret: 'different-secret' });
    const secretResult = otherSecret.verifyAndConsume(issued.ticket);
    assert.equal(secretResult.ok, false);
    assert.equal(secretResult.code, 'EXEC_TICKET_REQUIRED');
  });

  test('过期与二次重放都返回 EXEC_TICKET_REQUIRED', () => {
    const manager = new ExecTicketManager({ bootId, secret });

    const expired = manager.issueTicket({ ttlMs: 5 });
    const expiredResult = manager.verifyAndConsume(expired.ticket, { nowMs: expired.expiresAtMs + 1 });
    assert.equal(expiredResult.ok, false);
    assert.equal(expiredResult.code, 'EXEC_TICKET_REQUIRED');

    const replayed = manager.issueTicket();
    assert.equal(manager.verifyAndConsume(replayed.ticket).ok, true);
    const second = manager.verifyAndConsume(replayed.ticket);
    assert.equal(second.ok, false);
    assert.equal(second.code, 'EXEC_TICKET_REQUIRED');

    const scoped = manager.issueTicket({ scope: 'exec' });
    const wrongScope = manager.verifyAndConsume(scoped.ticket, { scope: 'review' });
    assert.equal(wrongScope.ok, false);
    assert.equal(wrongScope.code, 'EXEC_TICKET_REQUIRED');

    const bare = manager.verifyAndConsume('');
    assert.equal(bare.ok, false);
    assert.equal(bare.code, 'EXEC_TICKET_REQUIRED');
  });
});

/* ================================================================== *
 * 5. 执行引擎
 * ================================================================== */

describe('exec-engine', () => {
  test('decodeProcessOutput: UTF-8 严格优先，GBK 字节无损回退', () => {
    assert.equal(decodeProcessOutput(Buffer.from('中文 UTF-8', 'utf8')), '中文 UTF-8');
    // “中文” 的 CP936/GBK 字节，不是合法 UTF-8。
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
    assert.equal(decodeProcessOutput(gbk), '中文');
    assert.equal(decodeProcessOutput(Buffer.alloc(0)), '');
    assert.equal(decodeProcessOutput(null), '');
    assert.equal(decodeProcessOutput('already a string'), 'already a string');
  });

  test('killProcessTree 对非法 pid 拒绝动作', () => {
    assert.equal(killProcessTree(0).ok, false);
    assert.equal(killProcessTree(-1).ok, false);
    assert.equal(killProcessTree(null).ok, false);
  });

  test('正常执行 process.execPath 脚本并清洗子进程环境', async () => {
    const dir = freshDir('exec-ok');
    writeFile(
      path.join(dir, 'probe.mjs'),
      [
        "const keys = ['PATH', 'OPENAI_API_KEY', 'DSH_AGY_BRIDGE_URL', 'BRIDGE_SECRET_TEST'];",
        "const view = Object.fromEntries(keys.map((key) => [key, process.env[key] === undefined ? 'MISSING' : 'SET']));",
        "process.stdout.write(`probe:${JSON.stringify(view)}`);",
        'process.exit(0);',
      ].join('\n'),
    );

    const engine = new ExecEngine({ allowedWorkspaces: [dir], defaultTimeoutMs: 10_000 });
    const result = await engine.exec({
      file: 'probe.mjs',
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        OPENAI_API_KEY: 'sk-should-not-leak',
        DSH_AGY_BRIDGE_URL: 'http://127.0.0.1:1',
        BRIDGE_SECRET_TEST: 'secret',
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.code, 'OK');
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /probe:/);
    assert.match(result.stdout, /"OPENAI_API_KEY":"MISSING"/);
    assert.match(result.stdout, /"DSH_AGY_BRIDGE_URL":"MISSING"/);
    assert.match(result.stdout, /"BRIDGE_SECRET_TEST":"MISSING"/);
    assert.match(result.stdout, /"PATH":"SET"/);

    // 走受控 command 通路的烟雾测试。
    const direct = await engine.exec({
      command: process.execPath,
      args: ['-e', "process.stdout.write('direct')"],
      cwd: dir,
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.stdout, 'direct');
  });

  test('参数触碰 .dsh 与 UNC 在 spawn 前被拒', async () => {
    const dir = freshDir('exec-denied');
    const engine = new ExecEngine({ allowedWorkspaces: [dir] });

    const credential = await engine.exec({
      command: process.execPath,
      args: ['-e', '0', '.dsh/settings.json'],
      cwd: dir,
    });
    assert.equal(credential.ok, false);
    assert.equal(credential.code, 'CREDENTIAL_PATH_DENIED');
    assert.equal(credential.exitCode, null);

    const unc = await engine.exec({ command: process.execPath, args: ['\\\\server\\share\\x'], cwd: dir });
    assert.equal(unc.ok, false);
    assert.equal(unc.code, 'UNC_PATH_DENIED');
    assert.equal(unc.exitCode, null);

    const outside = await engine.exec({ file: path.join(dir, '..', 'nope.mjs'), cwd: dir });
    assert.equal(outside.ok, false);
    assert.equal(outside.code, 'PATH_OUTSIDE_WORKSPACE');
    assert.equal(outside.exitCode, null);

    const noInput = await engine.exec({ cwd: dir });
    assert.equal(noInput.ok, false);
    assert.equal(noInput.exitCode, null);
  });

  test('超时整树强杀，假退出码归一化为 exitCode: null', async () => {
    const dir = freshDir('exec-timeout');
    writeFile(path.join(dir, 'slow.mjs'), 'setInterval(() => {}, 1000);\n');

    const engine = new ExecEngine({ allowedWorkspaces: [dir] });
    const startedAt = Date.now();
    const result = await engine.exec({ file: 'slow.mjs', cwd: dir, timeoutMs: 400 });
    const elapsed = Date.now() - startedAt;

    assert.equal(result.ok, false);
    assert.equal(result.code, 'EXEC_TIMEOUT');
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null, 'Windows TerminateProcess 假退出码 1 必须归一化掉');
    assert.equal(elapsed < 15_000, true, `timeout should not hang, took ${elapsed}ms`);
  });

  test('runScopedExec 与 setAllowedWorkspaces 可用', async () => {
    const dir = freshDir('exec-scoped');
    writeFile(path.join(dir, 'hello.mjs'), "process.stdout.write('scoped-ok');\n");

    const result = await runScopedExec({ allowedWorkspaces: [dir], cwd: dir, file: 'hello.mjs' });
    assert.equal(result.ok, true);
    assert.equal(result.stdout, 'scoped-ok');

    const engine = new ExecEngine();
    const before = await engine.exec({ file: 'hello.mjs', cwd: dir });
    // 未配置根时会退到 cwd 自身作为根，因此仍能执行；这里只验证结果结构稳定。
    assert.equal(typeof before.ok, 'boolean');

    engine.setAllowedWorkspaces([dir]);
    const afterSet = await engine.exec({ file: 'hello.mjs', cwd: dir });
    assert.equal(afterSet.ok, true);
    assert.equal(afterSet.stdout, 'scoped-ok');
  });

  test('系统可执行文件（绝对路径/裸名）允许跨目录/跨盘执行，同时不误拦 -e 且仍拦截工作区外脚本', async () => {
    const dir = freshDir('exec-sys-bin');
    const engine = new ExecEngine({ allowedWorkspaces: [dir] });

    // 1. file 传 process.execPath（位于工作区外，Windows 上常在 C: 盘）+ args 含 -e
    const byAbs = await engine.exec({
      file: process.execPath,
      args: ['-e', "process.stdout.write('sys-abs-ok')"],
      cwd: dir,
    });
    assert.equal(byAbs.ok, true);
    assert.equal(byAbs.stdout, 'sys-abs-ok');

    // 2. file 传裸名 'node'
    const byBare = await engine.exec({
      file: 'node',
      args: ['-e', "process.stdout.write('sys-bare-ok')"],
      cwd: dir,
    });
    assert.equal(byBare.ok, true);
    assert.equal(byBare.stdout, 'sys-bare-ok');

    // 3. 当宿主 process.cwd() 位于 .dsh 目录内时，-e 等相对参数不得误触发 CREDENTIAL_PATH_DENIED
    const fakeDshCwd = path.join(SANDBOX, '.dsh', 'host-runtime');
    fs.mkdirSync(fakeDshCwd, { recursive: true });
    const prevCwd = process.cwd();
    try {
      process.chdir(fakeDshCwd);
      const scanOk = scanArgsForDeniedPaths(['-e', 'console.log(1)'], [dir], { baseDir: dir });
      assert.equal(scanOk.ok, true);
      const scanBlocked = scanArgsForDeniedPaths(['a/../.dsh/secret.json'], [dir], { baseDir: dir });
      assert.equal(scanBlocked.ok, false);
      assert.equal(scanBlocked.code, 'CREDENTIAL_PATH_DENIED');

      const underDshCwd = await engine.exec({
        file: process.execPath,
        args: ['-e', "process.stdout.write('no-false-cred')"],
        cwd: dir,
      });
      assert.equal(underDshCwd.ok, true);
      assert.equal(underDshCwd.stdout, 'no-false-cred');
    } finally {
      process.chdir(prevCwd);
    }

    // 4. 工作区外普通脚本仍被拒绝
    const outsideScript = writeFile(path.join(SANDBOX, 'outside-script.mjs'), "console.log('nope');\n");
    const blocked = await engine.exec({ file: outsideScript, cwd: dir });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'PATH_OUTSIDE_WORKSPACE');
  });

  test('异步 exec：提交返回 jobId、状态查询、等待领取与日志引用摘要', async () => {
    const dir = freshDir('exec-async');
    const jobsRoot = freshDir('exec-async-jobs');
    writeFile(
      path.join(dir, 'slow.mjs'),
      "setTimeout(() => { process.stdout.write('SLOW-DONE'); }, 300);\n",
    );
    writeFile(
      path.join(dir, 'fail.mjs'),
      "process.stderr.write('boom-line\\n'); process.exit(3);\n",
    );
    writeFile(
      path.join(dir, 'big.mjs'),
      "process.stdout.write('HEAD-' + 'x'.repeat(60000) + '-TAIL'); process.exit(0);\n",
    );

    const engine = new ExecEngine({ allowedWorkspaces: [dir], jobsRoot, defaultTimeoutMs: 10_000 });
    const submitted = await engine.exec({ file: 'slow.mjs', cwd: dir, async: true });
    assert.equal(submitted.ok, true);
    assert.equal(submitted.async, true);
    assert.equal(typeof submitted.jobId, 'string');
    assert.ok(submitted.jobId.length > 0);
    assert.equal(submitted.execJobId, submitted.jobId);
    assert.ok(typeof submitted.logPath === 'string' && submitted.logPath.startsWith(path.resolve(jobsRoot)));
    assert.ok(['queued', 'starting', 'running'].includes(submitted.status));

    // Immediate status query must not block and must report an active job.
    const status = await engine.exec({ jobId: submitted.jobId, action: 'status' });
    assert.equal(status.ok, true);
    assert.equal(status.async, true);
    assert.equal(status.settled, false);
    assert.ok(['queued', 'starting', 'running'].includes(status.status));

    // Claim with waitTimeoutMs blocks until terminal and returns exitCode + logPath.
    const claimed = await engine.exec({ jobId: submitted.jobId, waitTimeoutMs: 15_000 });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.settled, true);
    assert.equal(claimed.status, 'completed');
    assert.equal(claimed.exitCode, 0);
    assert.equal(claimed.failureSummary, '');
    assert.equal(claimed.stdout, undefined, 'default claim must not echo full stdout');
    assert.match(fs.readFileSync(claimed.logPath, 'utf8'), /SLOW-DONE/);

    // job-runtime disk layout alignment (meta.json + exec result snapshot).
    assert.equal(fs.existsSync(path.join(jobsRoot, submitted.jobId, 'meta.json')), true);
    assert.equal(fs.existsSync(path.join(jobsRoot, submitted.jobId, 'exec-result.json')), true);

    // Non-zero exit: failed job with exitCode + short failure summary + log reference.
    const failSubmitted = await engine.exec({ file: 'fail.mjs', cwd: dir, async: true });
    const failed = await engine.getExecJob(failSubmitted.jobId, { waitTimeoutMs: 15_000 });
    assert.equal(failed.ok, true);
    assert.equal(failed.settled, true);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.exitCode, 3);
    assert.equal(failed.failed, true);
    assert.match(failed.failureSummary, /boom-line/);
    assert.equal(failed.stdout, undefined);
    assert.match(fs.readFileSync(failed.logPath, 'utf8'), /boom-line/);

    // Long output goes to the log file; the default result stays compact.
    const bigSubmitted = await engine.exec({ file: 'big.mjs', cwd: dir, async: true });
    const big = await engine.getExecJob(bigSubmitted.jobId, { action: 'wait', waitTimeoutMs: 15_000 });
    assert.equal(big.ok, true);
    assert.equal(big.status, 'completed');
    assert.equal(big.exitCode, 0);
    assert.equal(big.stdout, undefined);
    const logText = fs.readFileSync(big.logPath, 'utf8');
    assert.equal(logText.includes('HEAD-'), true);
    assert.equal(logText.includes('-TAIL'), true);
    assert.ok(logText.length > 60_000, 'long output stays in the log file, not in the result payload');

    const missing = await engine.getExecJob('job_missing_123');
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'EXEC_JOB_NOT_FOUND');
  });
});

/* ================================================================== *
 * 6. 代码新鲜度
 * ================================================================== */

describe('code-freshness', () => {
  test('递归扫描子目录并给出确定性 buildId', () => {
    const root = freshDir('plugin');
    writeFile(path.join(root, 'index.mjs'), 'export const exportValue = 1;\n');
    writeFile(path.join(root, 'lib', 'a.mjs'), 'export const a = 1;\n');
    writeFile(path.join(root, 'lib', 'core', 'b.mjs'), 'export const b = 1;\n');

    assert.equal(Number.isFinite(MODULE_LOADED_AT_MS), true);

    const buildId = computePluginBuildId(root);
    assert.equal(typeof buildId, 'string');
    assert.equal(buildId.length, 16);
    assert.match(buildId, /^[0-9a-f]{16}$/);
    assert.equal(computePluginBuildId(root), buildId, 'buildId 必须确定性');

    const loadedAtMs = Date.now();
    const fresh = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs });
    assert.equal(fresh.scannedFiles, 3, '入口 + lib/** 全部子目录都要扫到');
    assert.equal(fresh.stale, false);
    assert.equal(fresh.codeStale, false);
    assert.equal(fresh.buildId, buildId);
    assert.equal(fresh.hint, '');
  });

  test('子目录文件更新后 stale: true 且 buildId 变化', () => {
    const root = freshDir('plugin-stale');
    writeFile(path.join(root, 'index.js'), 'module.exports = 1;\n');
    writeFile(path.join(root, 'lib', 'core', 'deep', 'worker.js'), 'module.exports = 1;\n');

    const loadedAtMs = Date.now();
    const before = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs });
    assert.equal(before.stale, false);
    assert.equal(before.scannedFiles, 2);

    const target = path.join(root, 'lib', 'core', 'deep', 'worker.js');
    writeFile(target, 'module.exports = 2;\n');
    const bumped = new Date(loadedAtMs + 10_000);
    fs.utimesSync(target, bumped, bumped);

    const afterUpdate = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs });
    assert.equal(afterUpdate.stale, true);
    assert.equal(afterUpdate.codeStale, afterUpdate.stale, 'stale 必须等于 codeStale');
    assert.notEqual(afterUpdate.buildId, before.buildId);
    assert.equal(afterUpdate.newestFile, 'lib/core/deep/worker.js');
    assert.equal(afterUpdate.deltaMs > 500, true);
    assert.notEqual(afterUpdate.hint, '');
  });

  test('缺失 pluginRoot 时安全退化', () => {
    const result = checkPluginCodeFreshness({ pluginRoot: '' });
    assert.equal(result.stale, false);
    assert.equal(result.buildId, '');
    assert.notEqual(result.hint, '');
    assert.equal(computePluginBuildId(''), '');
  });
});

/* ================================================================== *
 * 7. 统一账本
 * ================================================================== */

const USAGE_EVENT_KEYS = Object.freeze([
  'eventType',
  'provider',
  'timestamp',
  'threadId',
  'turnId',
  'taskId',
  'workspaceRoot',
  'mode',
  'phase',
  'model',
  'requestedModel',
  'tokenCountEventCount',
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'reasoningOutputTokens',
  'outputTokens',
  'elapsedMs',
  'rateLimits',
].sort());

const QUOTA_EVENT_KEYS = Object.freeze([
  'eventType',
  'provider',
  'timestamp',
  'planType',
  'source',
  'window5h',
  'window7d',
].sort());

describe('unified-ledger', () => {
  test('写入事件严格闭合到 schema 形状', () => {
    const ledger = new UnifiedLedger({ ledgerPath: path.join(freshDir('ledger-shape'), 'ledger.jsonl') });

    const usage = ledger.recordUsage({
      provider: 'codex',
      model: 'gpt-5-codex',
      inputTokens: 10,
      cachedInputTokens: 4,
      outputTokens: 2,
      reasoningOutputTokens: 1,
      tokenCountEventCount: 1,
      unexpectedField: 'must not be persisted',
    });
    assert.deepEqual(Object.keys(usage).sort(), USAGE_EVENT_KEYS);
    assert.equal(usage.eventType, 'usage');
    assert.equal(usage.uncachedInputTokens, 6);
    assert.equal(usage.unexpectedField, undefined);

    const quota = ledger.recordQuota({
      provider: 'agy',
      planType: 'ultra',
      source: 'usage-probe',
      unexpectedField: 'must not be persisted',
    });
    assert.deepEqual(Object.keys(quota).sort(), QUOTA_EVENT_KEYS);
    assert.equal(quota.eventType, 'quota');

    // record() 按 eventType 分派。
    const dispatched = ledger.record({ eventType: 'quota', provider: 'codex', source: 'cli-status' });
    assert.equal(dispatched.eventType, 'quota');
    assert.equal(dispatched.provider, 'codex');
  });

  test('三厂 5D 统计与双厂 5h/7d 配额独立聚合', () => {
    const dir = freshDir('ledger-summary');
    const ledgerPath = path.join(dir, 'unified.jsonl');
    const ledger = new UnifiedLedger({ ledgerPath });

    ledger.recordUsage({
      provider: 'codex',
      model: 'gpt-5-codex',
      mode: 'codex_run',
      phase: 'phase-1',
      taskId: 'task-1',
      threadId: 'thread-1',
      workspaceRoot: dir,
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 10,
      reasoningOutputTokens: 5,
      tokenCountEventCount: 2,
      elapsedMs: 1_000,
      rateLimits: { primary: { used_percent: 12, resets_at: 1_700_000_000 } },
    });

    ledger.recordUsage({
      provider: 'agy',
      model: 'gemini-4-carbon-medium',
      mode: 'agy_acp',
      phase: 'phase-1',
      taskId: 'task-2',
      workspaceRoot: dir,
      inputTokens: 50,
      cachedInputTokens: 0,
      outputTokens: 7,
      reasoningOutputTokens: 0,
      elapsedMs: 500,
    });

    ledger.recordUsage({
      provider: 'dsh',
      model: 'deepseek-v4.1-flash',
      mode: 'dsh_local',
      phase: 'phase-2',
      workspaceRoot: dir,
      usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 3 },
      tokenCountEventCount: 1,
    });

    ledger.recordQuota({
      provider: 'agy',
      planType: 'ultra',
      source: 'usage-probe',
      window5h: { usedPercent: 10, remainingPercent: 90, resetsAt: '2026-12-10T10:00:00.000Z' },
      window7d: { usedPercent: 20, remainingPercent: 80, resetsAt: '2026-12-15T10:00:00.000Z' },
    });

    ledger.recordQuota({
      provider: 'codex',
      planType: 'plus',
      source: 'rate_limit_event',
      window5h: { usedPercent: 30, remainingPercent: 70 },
      window7d: { usedPercent: 60, remainingPercent: 40 },
    });

    const all = ledger.readAll();
    assert.equal(all.length, 5);

    assert.equal(ledger.readAll({ eventType: 'usage' }).length, 3);
    assert.equal(ledger.readAll({ eventType: 'quota' }).length, 2);
    assert.equal(ledger.readAll({ provider: 'agy' }).length, 2);
    assert.equal(ledger.readAll({ mode: 'codex_run' }).length, 1);
    assert.equal(ledger.readAll({ taskId: 'task-2' }).length, 1);
    assert.equal(ledger.readAll({ threadId: 'thread-1' }).length, 1);
    assert.equal(ledger.readAll({ workspaceRoot: dir }).length, 3);
    assert.equal(ledger.readAll({ sinceMs: Date.now() + 60_000 }).length, 0);

    const summary = ledger.summarize({ eventType: 'usage' });
    assert.equal(summary.totalTurns, 3);
    assert.deepEqual(Object.keys(summary.latestQuotas).sort(), ['agy', 'codex']);
    assert.equal(summary.latestQuotas.agy.planType, 'ultra');
    assert.equal(summary.latestQuotas.codex.planType, 'plus');

    // 5D 合计：input 100+50+20，cached 40+0+5，uncached 60+50+15，reasoning 5，output 10+7+3。
    assert.equal(summary.totals.inputTokens, 170);
    assert.equal(summary.totals.cachedInputTokens, 45);
    assert.equal(summary.totals.uncachedInputTokens, 125);
    assert.equal(summary.totals.reasoningOutputTokens, 5);
    assert.equal(summary.totals.outputTokens, 20);
    assert.equal(summary.totals.cacheHitRate, Number((45 / 170).toFixed(4)));

    assert.equal(summary.byProvider.agy.totalTurns, 1);
    assert.equal(summary.byProvider.codex.inputTokens, 100);
    assert.equal(summary.byProvider.dsh.inputTokens, 20);
    assert.equal(summary.byProvider.codex.outputTokens, 10);
    assert.deepEqual(summary.byMode, { codex_run: 1, agy_acp: 1, dsh_local: 1 });
    assert.deepEqual(summary.byPhase, { 'phase-1': 2, 'phase-2': 1 });
    assert.equal(summary.byModel['gpt-5-codex'].totalTurns, 1);
    assert.equal(summary.byModel['gpt-5-codex'].uncachedInputTokens, 60);

    // tokenCountEventCount 缺失保持 null，不计入覆盖率。
    assert.equal(summary.tokenCountEventCoverage.recorded, 2);
    assert.equal(summary.tokenCountEventCoverage.missing, 1);
    assert.equal(summary.tokenCountEventCoverage.total, 3);
    assert.equal(summary.tokenCountEventCoverage.sum, 3);

    assert.equal(summary.latestRateLimits.primary.used_percent, 12);

    // 别名与旧调用方兼容。
    assert.equal(UsageLedger, UnifiedLedger);
    const aliasLedger = new UsageLedger({ ledgerPath });
    assert.equal(aliasLedger.readAll().length, 5);
  });
});

/* ================================================================== *
 * 8. Codex 事件流解析
 * ================================================================== */

describe('unified-ledger: codex jsonl parsers', () => {
  test('normaliseUsage / normaliseRateLimits 兼容 snake_case 与扁平形状', () => {
    const usage = normaliseUsage({
      input_tokens: 100,
      cached_input_tokens: 40,
      output_tokens: 10,
      reasoning_output_tokens: 5,
    });
    assert.equal(usage.inputTokens, 100);
    assert.equal(usage.cachedInputTokens, 40);
    assert.equal(usage.uncachedInputTokens, 60);
    assert.equal(usage.reasoningOutputTokens, 5);
    assert.equal(usage.outputTokens, 10);
    assert.equal(usage.totalTokens, 110);

    const rateLimits = normaliseRateLimits({
      primary: { used_percent: 42, resets_at: 1_700_000_000 },
      secondary: { used_percent: 7, resets_at: 1_700_003_600 },
    });
    assert.equal(rateLimits.primary5hPercent, 42);
    assert.equal(rateLimits.primaryResetsAt, 1_700_000_000_000);
    assert.equal(rateLimits.secondary7dPercent, 7);
    assert.equal(rateLimits.secondaryResetsAt, 1_700_003_600_000);

    const flat = normaliseRateLimits({ primary_used_percent: 1, secondary_used_percent: 2 });
    assert.equal(flat.primary5hPercent, 1);
    assert.equal(flat.secondary7dPercent, 2);
  });

  test('批量与流式共用一套语法，非 JSON 行不致命', () => {
    const raw = [
      JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3 } },
          rate_limits: { primary: { used_percent: 5, resets_at: 1_700_000_000 } },
        },
      }),
      'not json at all',
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }),
    ].join('\n');

    const state = parseCodexJsonlEvents(raw);
    assert.equal(state.threadId, 'th-1');
    assert.equal(state.usage.inputTokens, 12);
    assert.equal(state.usage.uncachedInputTokens, 10);
    assert.equal(state.rateLimits.primary5hPercent, 5);
    assert.equal(state.lastAgentMessage, 'done');
    assert.equal(state.rawEventCount, 4);
    assert.equal(state.eventCount, 3);

    const streamed = createCodexEventState();
    assert.equal(ingestCodexJsonlLine(streamed, 'garbage'), false);
    assert.equal(ingestCodexJsonlLine(streamed, JSON.stringify({ type: 'turn.started', turn_id: 'turn-9' })), true);
    assert.equal(streamed.turnId, 'turn-9');
    assert.equal(streamed.rawEventCount, 2);
    assert.equal(streamed.eventCount, 1);
  });

  test('readRolloutTokenSnapshot 读取最新 token_count 快照', () => {
    const codexHome = freshDir('codex-home');
    const threadId = 'thread-rollout-1';
    const rollout = path.join(codexHome, 'sessions', '2026', '12', '10', `rollout-2026-12-10-${threadId}.jsonl`);

    writeFile(
      rollout,
      [
        JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn-1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, reasoning_output_tokens: 5 },
            },
            rate_limits: { primary: { used_percent: 10, resets_at: 1_700_000_000 } },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 300, cached_input_tokens: 120, output_tokens: 30, reasoning_output_tokens: 15 },
            },
          },
        }),
      ].join('\n'),
    );

    const snapshot = readRolloutTokenSnapshot(threadId, { codexHome });
    assert.notEqual(snapshot, null);
    assert.equal(snapshot.tokenCountEventCount, 2);
    assert.equal(snapshot.usage.inputTokens, 300);
    assert.equal(snapshot.usage.uncachedInputTokens, 180);
    assert.equal(snapshot.rateLimits.primary5hPercent, 10);
    assert.deepEqual(snapshot.turnIds, ['turn-1']);
    assert.equal(String(snapshot.rolloutFile).replace(/\\/g, '/').endsWith('.jsonl'), true);

    assert.equal(readRolloutTokenSnapshot('missing-thread', { codexHome }), null);
    assert.equal(readRolloutTokenSnapshot('', { codexHome }), null);
  });
});
