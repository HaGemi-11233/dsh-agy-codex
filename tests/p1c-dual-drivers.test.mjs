/**
 * P1-C dual-driver test suite (Wave 2 / P1-C-drivers).
 *
 * Covers the fused contracts that are unique to this chunk:
 *   - non-git umbrella workspace gating (`--skip-git-repo-check` only for a
 *     read-only cold start in a registered root, hard rejection otherwise);
 *   - `handoff/v2` UTF-8 byte truncation and CAS conflicts;
 *   - `headlessDenyOnAsk` permission callbacks (AGY policy + ACP callback);
 *   - child-process environment isolation (`*BRIDGE*`, both vendor keys);
 *   - single-subscription graceful degradation (Codex vs AGY).
 *
 * Fake CLI processes are plain Node scripts under os.tmpdir(); no real codex or
 * agy binary and no network access is required.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CodexDriver,
  HandoffCasPool,
  buildHandoffV2Envelope,
} from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { probeCodexCli, resolveCodexBinary, clearCodexBinaryCache } from '../dsh-plugin/lib/drivers/codex/codex-bin.mjs';
import { classifyCodexUpstreamError, shouldRetryCodexTurn } from '../dsh-plugin/lib/drivers/codex/upstream-errors.mjs';
import { evaluateAgyPermissionRequest } from '../dsh-plugin/lib/drivers/agy/permission-policy.mjs';
import { probeAgyCli, normalizeAgyQuotaSnapshot } from '../dsh-plugin/lib/drivers/agy/usage-probe.mjs';
import { AcpClient, buildAgySpawnEnv, isAgyByokEnabled } from '../dsh-plugin/lib/drivers/agy/acp-driver.mjs';
import { AgyDriver, closeAllAgySessions } from '../dsh-plugin/lib/drivers/agy/agy-driver.mjs';
import { sanitizeCodexSpawnEnv, sanitizePeerSpawnEnv } from '../dsh-plugin/lib/core/security-policy.mjs';
import { WorkspacePolicy } from '../dsh-plugin/lib/core/workspace-policy.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p1c-drivers-'));
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');

/** Environment keys this suite owns, restored in `after`. */
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
  'DSH_BRIDGE_ALLOWED_WORKSPACES',
  'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS',
  'DSH_BRIDGE_READONLY_WORKSPACES_FILE',
  'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'DSH_BRIDGE_DSH_HOME',
];
/** @type {Record<string, string|undefined>} */
const savedEnv = {};

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  // Never consult a real ~/.dsh / ~/.codex / HOME while testing drivers.
  const isolatedHome = path.join(sandboxRoot, 'home');
  fs.mkdirSync(isolatedHome, { recursive: true });
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.CODEX_HOME = path.join(isolatedHome, '.codex');
  delete process.env.DSH_BRIDGE_ALLOWED_WORKSPACES;
  delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  delete process.env.DSH_BRIDGE_READONLY_WORKSPACES_FILE;
  delete process.env.DSH_BRIDGE_IMPORT_CODEX_TRUSTED;
  delete process.env.DSH_BRIDGE_AGY_HOME;
  delete process.env.DSH_BRIDGE_CODEX_HOME;
  delete process.env.DSH_BRIDGE_DSH_HOME;
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try {
    await closeAllAgySessions();
  } catch {
    /* best effort */
  }
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

/** Non-git umbrella directory. */
const nonGitRoot = path.join(sandboxRoot, 'umbrella');
fs.mkdirSync(nonGitRoot, { recursive: true });

/** A real git repository (`.git` directory). */
const gitDirRoot = path.join(sandboxRoot, 'git-dir');
fs.mkdirSync(gitDirRoot, { recursive: true });
fs.mkdirSync(path.join(gitDirRoot, '.git'), { recursive: true });
fs.writeFileSync(path.join(gitDirRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

/** A linked worktree (`.git` file carrying `gitdir:`). */
const worktreeRoot = path.join(sandboxRoot, 'worktree');
const worktreeGitDir = path.join(gitDirRoot, '.git', 'worktrees', 'wt');
fs.mkdirSync(worktreeGitDir, { recursive: true });
fs.mkdirSync(worktreeRoot, { recursive: true });
fs.writeFileSync(path.join(worktreeRoot, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8');

/** Fake Codex CLI: emits one agent message plus a usage event. */
const fakeCodex = path.join(sandboxRoot, 'fake-codex.mjs');
fs.writeFileSync(
  fakeCodex,
  String.raw`
const payload = JSON.stringify({ argv: process.argv.slice(2), env: process.env });
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: payload } }) + '\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 5, output_tokens: 3, reasoning_output_tokens: 0 } }) + '\n');
`,
  'utf8',
);

/** Fake AGY CLI: echoes argv + environment as plain text. */
const fakeAgy = path.join(sandboxRoot, 'fake-agy.mjs');
fs.writeFileSync(
  fakeAgy,
  String.raw`
const payload = JSON.stringify({ argv: process.argv.slice(2), env: process.env });
process.stdout.write(payload + '\n');
`,
  'utf8',
);

function spawnFake(scriptPath, args, options) {
  return spawn(process.execPath, [scriptPath, ...args], options);
}

/**
 * Codex driver wired to the fake CLI.
 *
 * @param {{ allowedWorkspaces?: string[], onSpawn?: Function, probeFn?: Function }} [options]
 * @returns {CodexDriver}
 */
function makeCodexDriver({ allowedWorkspaces = [nonGitRoot], onSpawn = null, probeFn = null } = {}) {
  return new CodexDriver({
    allowedWorkspaces,
    transportMode: 'exec',
    probeFn:
      probeFn ||
      (() => ({
        available: true,
        provider: 'codex',
        binPath: fakeCodex,
        version: 'test',
      })),
    spawnFn: (binPath, args, spawnOptions) => {
      if (typeof onSpawn === 'function') onSpawn({ binPath, args, spawnOptions });
      return spawnFake(fakeCodex, args, spawnOptions);
    },
  });
}

/**
 * AGY runner that really spawns the fake CLI with the env/args it receives.
 *
 * @returns {Function}
 */
function makeFakeAgyRunner() {
  return ({ binPath, args, cwd, env }) =>
    new Promise((resolve) => {
      let child;
      try {
        child = spawn(process.execPath, [fakeAgy, ...args], {
          cwd,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        resolve({ stdout: '', stderr: String(error && error.message), exitCode: 1 });
        return;
      }
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', (error) => resolve({ stdout, stderr: `${stderr}${error && error.message}`, exitCode: 1 }));
      child.on('close', (code) => resolve({ stdout, stderr, exitCode: Number.isFinite(Number(code)) ? Number(code) : 0 }));
      void binPath;
    });
}

// ---------------------------------------------------------------------------
// Non-git umbrella workspace gating
// ---------------------------------------------------------------------------

test('non-git umbrella root: read-only cold start attaches --skip-git-repo-check', async () => {
  const spawns = [];
  const driver = makeCodexDriver({ onSpawn: (call) => spawns.push(call) });

  const result = await driver.consult({ cwd: nonGitRoot, prompt: 'ping', taskId: 'umbrella-cold' });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(spawns.length, 1);
  assert.ok(spawns[0].args.includes('--skip-git-repo-check'), 'cold start must opt out of the git check');
  assert.ok(spawns[0].args.includes('--ignore-user-config'), 'user MCP config must be isolated');
  assert.ok(spawns[0].args.includes('read-only'), 'peer consult must hard-lock read-only');
  assert.ok(
    spawns[0].args.some((arg) => arg === 'approval_policy=never'),
    'peer consult must hard-lock approval_policy=never',
  );
});

test('non-git umbrella root: workspace-write is rejected before any spawn', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriver({
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const result = await driver.runTurn({ cwd: nonGitRoot, sandboxMode: 'workspace-write', prompt: 'write' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'WORKSPACE_NOT_GIT_REPO');
  assert.equal(spawnCount, 0, 'no child process may be spawned for a rejected workspace');

  assert.throws(
    () => driver._buildColdArgs({ cwd: nonGitRoot, sandboxMode: 'workspace-write' }),
    /WORKSPACE_NOT_GIT_REPO/,
  );
});

test('non-git umbrella root: native review is rejected before any spawn', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriver({
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const result = await driver.review({ cwd: nonGitRoot, prompt: 'review' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'WORKSPACE_NOT_GIT_REPO');
  assert.equal(spawnCount, 0);
});

test('real git repository (.git directory) never receives --skip-git-repo-check', async () => {
  const spawns = [];
  const driver = makeCodexDriver({
    allowedWorkspaces: [gitDirRoot],
    onSpawn: (call) => spawns.push(call),
  });

  const result = await driver.consult({ cwd: gitDirRoot, prompt: 'ping', taskId: 'git-dir' });

  assert.equal(result.ok, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].args.includes('--skip-git-repo-check'), false);
});

test('linked worktree (.git file with gitdir:) is recognised as a real repo', async () => {
  const spawns = [];
  const driver = makeCodexDriver({
    allowedWorkspaces: [worktreeRoot],
    onSpawn: (call) => spawns.push(call),
  });

  const result = await driver.consult({ cwd: worktreeRoot, prompt: 'ping', taskId: 'worktree' });

  assert.equal(result.ok, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].args.includes('--skip-git-repo-check'), false);
});

// ---------------------------------------------------------------------------
// handoff/v2 — byte budget + CAS
// ---------------------------------------------------------------------------

test('handoff/v2 truncates multi-byte CJK payload to <= 4096 UTF-8 bytes with sha256', () => {
  const summary = '超长中文内容'.repeat(1_200); // 21 600 UTF-8 bytes
  const envelope = buildHandoffV2Envelope({
    sessionKey: 'session-中文-key',
    version: 2,
    provider: 'codex',
    workspaceRoot: 'workspaces/demo',
    threadOrConvId: 'thread-abc',
    turnCount: 3,
    summary,
    openItems: Array.from({ length: 40 }, (_, index) => `未完成事项 ${index} 中文内容`),
    touchedFiles: Array.from({ length: 40 }, (_, index) => `src/中文文件-${index}.mjs`),
  });

  const serialized = JSON.stringify(envelope);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  assert.ok(bytes <= 4096, `serialized envelope must be <= 4096 bytes, got ${bytes}`);

  const parsed = JSON.parse(serialized);
  assert.deepEqual(parsed, envelope);
  assert.equal(parsed.schemaVersion, 'handoff/v2');
  assert.equal(parsed.truncated, true);
  assert.match(parsed.sha256, /^[a-f0-9]{64}$/);
  assert.equal(parsed.provider, 'codex');
  assert.equal(parsed.sessionKey, 'session-中文-key');
  assert.ok(Array.isArray(parsed.openItems));
  assert.ok(Array.isArray(parsed.touchedFiles));
  assert.ok(parsed.summary.length < summary.length);
});

test('handoff/v2 keeps a small envelope untouched and untruncated', () => {
  const envelope = buildHandoffV2Envelope({
    sessionKey: 'small',
    version: 1,
    provider: 'agy',
    workspaceRoot: 'workspaces/small',
    summary: 'done',
    openItems: ['next'],
    touchedFiles: ['src/a.mjs'],
  });

  assert.equal(envelope.truncated, undefined);
  assert.equal(envelope.sha256, undefined);
  assert.equal(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= 4096, true);
});

test('HandoffCasPool rejects a stale expectedVersion and preserves the stored entry', () => {
  const pool = new HandoffCasPool();

  const first = pool.putCas('session-1', { provider: 'codex', workspaceRoot: 'ws', summary: 'v1' }, 0);
  assert.equal(first.ok, true);
  assert.equal(first.current.version, 1);

  const second = pool.putCas('session-1', { summary: 'v2' }, 1);
  assert.equal(second.ok, true);
  assert.equal(second.current.version, 2);
  assert.equal(second.current.summary, 'v2');

  const stale = pool.putCas('session-1', { summary: 'v3' }, 1);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'HANDOFF_CAS_CONFLICT');
  assert.equal(stale.current.version, 2);
  assert.equal(stale.current.summary, 'v2');

  const stored = pool.get('session-1');
  assert.equal(stored.version, 2);
  assert.equal(stored.summary, 'v2');
  assert.equal(pool.size, 1);

  const missing = pool.putCas('never-written', { summary: 'x' }, 3);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'HANDOFF_CAS_CONFLICT');
  assert.equal(missing.current, null);
});

// ---------------------------------------------------------------------------
// headless permission policy
// ---------------------------------------------------------------------------

test('AGY permission policy denies writes/commands instantly under headless mode', () => {
  const target = path.join(nonGitRoot, 'notes.txt');

  const write = evaluateAgyPermissionRequest(
    { toolName: 'write_file', targetPaths: [target] },
    { sandboxMode: 'read-only', headlessDenyOnAsk: true, allowedWorkspaces: [nonGitRoot] },
  );
  assert.equal(write.decision, 'deny');
  assert.equal(write.code, 'HEADLESS_DENY_ON_ASK');

  const command = evaluateAgyPermissionRequest(
    { toolName: 'run_command', command: 'npm test', targetPaths: [nonGitRoot] },
    { sandboxMode: 'read-only', headlessDenyOnAsk: true, allowedWorkspaces: [nonGitRoot] },
  );
  assert.equal(command.decision, 'deny');
  assert.equal(command.code, 'HEADLESS_DENY_ON_ASK');

  const outOfScopeRead = evaluateAgyPermissionRequest(
    { toolName: 'read_file', targetPaths: [path.join(sandboxRoot, 'elsewhere', 'x.mjs')] },
    { sandboxMode: 'read-only', headlessDenyOnAsk: true, allowedWorkspaces: [nonGitRoot] },
  );
  assert.equal(outOfScopeRead.decision, 'deny');
  assert.equal(outOfScopeRead.code, 'HEADLESS_DENY_ON_ASK');

  const inScopeRead = evaluateAgyPermissionRequest(
    { toolName: 'read_file', targetPaths: [path.join(nonGitRoot, 'src', 'a.mjs')] },
    { sandboxMode: 'read-only', headlessDenyOnAsk: true, allowedWorkspaces: [nonGitRoot] },
  );
  assert.equal(inScopeRead.decision, 'allow');
});

test('AGY permission policy classifies dsh-bridge_fast tools (3 reads allow, 2 write/command headless deny)', () => {
  const options = { sandboxMode: 'read-only', headlessDenyOnAsk: true, allowedWorkspaces: [nonGitRoot] };
  const target = path.join(nonGitRoot, 'src', 'a.mjs');

  for (const toolName of [
    'dsh-bridge_fast_batch_search',
    'dsh-bridge_fast_quick_outline',
    'dsh-bridge_fast_read_slices',
  ]) {
    const decision = evaluateAgyPermissionRequest({ toolName, targetPaths: [target] }, options);
    assert.equal(decision.decision, 'allow', `${toolName} must be read-only`);
    assert.equal(decision.code, 'READ_ALLOWED', `${toolName} must classify as read`);
  }

  for (const toolName of ['dsh-bridge_fast_apply_edits', 'dsh-bridge_fast_run_checks']) {
    const decision = evaluateAgyPermissionRequest({ toolName, targetPaths: [target] }, options);
    assert.equal(decision.decision, 'deny', `${toolName} must be denied in headless mode`);
    assert.equal(decision.code, 'HEADLESS_DENY_ON_ASK', `${toolName} must classify as write/command`);
  }
});

test('credential paths are fail-closed even in full mode', () => {
  const sensitive = evaluateAgyPermissionRequest(
    { toolName: 'read_file', targetPaths: [path.join(sandboxRoot, '.dsh', 'credentials.yaml')] },
    { sandboxMode: 'danger-full-access', headlessDenyOnAsk: false, allowedWorkspaces: [sandboxRoot] },
  );
  assert.equal(sensitive.decision, 'deny');
  assert.equal(sensitive.code, 'SENSITIVE_PATH_DENIED');
});

test('ACP permission callback denies synchronously without blocking', async () => {
  const client = new AcpClient({
    sandboxMode: 'read-only',
    headlessDenyOnAsk: true,
    allowedWorkspaces: [nonGitRoot],
  });

  const startedAt = Date.now();
  const writeDecision = client.evaluatePermission({
    toolCall: { title: 'Write file', rawInput: { path: path.join(nonGitRoot, 'x.txt') } },
  });
  const commandDecision = client.evaluatePermission({
    toolCall: { title: 'Run command', rawInput: { command: 'echo hi' } },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(writeDecision.decision, 'deny');
  assert.equal(writeDecision.code, 'HEADLESS_DENY_ON_ASK');
  assert.equal(commandDecision.decision, 'deny');
  assert.equal(commandDecision.code, 'HEADLESS_DENY_ON_ASK');
  assert.ok(elapsedMs < 1_000, `permission decisions must be immediate, took ${elapsedMs}ms`);

  await client.close();
});

// ---------------------------------------------------------------------------
// child-process environment isolation
// ---------------------------------------------------------------------------

const SENTINEL_ENV = {
  OPENAI_API_KEY: 'sk-test-openai-secret',
  GEMINI_API_KEY: 'test-gemini-secret',
  DSH_BRIDGE_SECRET: 'test-bridge-secret',
  AGY_BRIDGE_PORT: '43210',
};

function withSentinelEnv(fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(SENTINEL_ENV)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

/**
 * Apply process.env overrides (undefined deletes the key) and restore after.
 *
 * @param {Record<string, string|undefined>} overrides
 * @param {Function} fn
 * @returns {Promise<unknown>}
 */
function withEnvOverrides(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

test('Codex child process strips vendor keys and every *BRIDGE* variable', async () => {
  await withSentinelEnv(async () => {
    const driver = makeCodexDriver();
    const result = await driver.consult({ cwd: nonGitRoot, prompt: 'env', taskId: 'codex-env' });

    assert.equal(result.ok, true);
    const payload = JSON.parse(result.text);
    assert.ok(Array.isArray(payload.argv));
    assert.ok(payload.argv.includes('--ignore-user-config'));

    for (const key of Object.keys(SENTINEL_ENV)) {
      assert.equal(payload.env[key], undefined, `${key} must be stripped from the Codex child env`);
    }
    for (const key of Object.keys(payload.env)) {
      assert.equal(/BRIDGE/i.test(key), false, `${key} must be stripped from the Codex child env`);
    }
  });
});

test('AGY print keeps plan active and quotes multiline slash input as data', () => {
  const prompt = '/help\r\n/clear\n"quoted" 你好';
  const args = new AgyDriver()._buildArgs(prompt);
  assert.deepEqual(args.slice(0, 2), ['--mode', 'plan']);
  assert.ok(!args.includes('--disable-slash-commands'));
  const request = args[args.indexOf('-p') + 1];
  assert.doesNotMatch(request, /^\s*\/|[\r\n]/);
  assert.ok(request.endsWith(JSON.stringify(prompt)));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.allowNonWorkspaceAccess, false);
  for (const rule of ['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'unsandboxed(*)']) {
    assert.ok(settings.permissions.deny.includes(rule));
  }
});

test('AGY child process strips vendor keys and every *BRIDGE* variable', async () => {
  await withSentinelEnv(async () => {
    const driver = new AgyDriver({
      allowedWorkspaces: [nonGitRoot],
      probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
      runnerFn: makeFakeAgyRunner(),
    });

    const result = await driver.consult({ cwd: nonGitRoot, prompt: 'env', taskId: 'agy-env' });

    assert.equal(result.ok, true);
    const payload = JSON.parse(result.text);
    assert.ok(Array.isArray(payload.argv));
    assert.ok(!payload.argv.includes('--ignore-user-config'));
    assert.ok(payload.argv.includes('plan'));
    const settings = JSON.parse(payload.argv[payload.argv.indexOf('--settings') + 1]);
    assert.equal(settings.allowNonWorkspaceAccess, false);
    assert.ok(settings.permissions.deny.includes('command(*)'));
    assert.ok(settings.permissions.deny.includes('write_file(*)'));

    for (const key of Object.keys(SENTINEL_ENV)) {
      assert.equal(payload.env[key], undefined, `${key} must be stripped from the AGY child env`);
    }
    for (const key of Object.keys(payload.env)) {
      assert.equal(/BRIDGE/i.test(key), false, `${key} must be stripped from the AGY child env`);
    }
  });
});

test('AGY BYOK is off by default: buildAgySpawnEnv and AgyDriver strip GEMINI_API_KEY, OPENAI_API_KEY and *BRIDGE*', async () => {
  const baseEnv = {
    PATH: process.env.PATH || '',
    GEMINI_API_KEY: 'test-gemini-secret',
    OPENAI_API_KEY: 'sk-test-openai-secret',
    CODEX_API_KEY: 'codex-test-secret',
    DSH_BRIDGE_SECRET: 'test-bridge-secret',
    DSH_BRIDGE_ALLOW_AGY_BYOK: '0',
  };
  assert.equal(isAgyByokEnabled(baseEnv), false);
  const disabledEnv = buildAgySpawnEnv(baseEnv);
  assert.equal(disabledEnv.GEMINI_API_KEY, undefined);
  assert.equal(disabledEnv.OPENAI_API_KEY, undefined);
  assert.equal(disabledEnv.CODEX_API_KEY, undefined);
  assert.equal(disabledEnv.DSH_BRIDGE_SECRET, undefined);
  assert.equal(disabledEnv.DSH_BRIDGE_ALLOW_AGY_BYOK, undefined);
  for (const key of Object.keys(disabledEnv)) {
    assert.equal(/BRIDGE/i.test(key), false, `${key} must be stripped when BYOK is off`);
  }

  for (const flag of [undefined, '0', 'false', 'off', 'no', '']) {
    const candidate = { ...baseEnv };
    if (flag === undefined) delete candidate.DSH_BRIDGE_ALLOW_AGY_BYOK;
    else candidate.DSH_BRIDGE_ALLOW_AGY_BYOK = flag;
    assert.equal(isAgyByokEnabled(candidate), false, `flag ${String(flag)} must keep BYOK off`);
    const sanitized = buildAgySpawnEnv(candidate);
    assert.equal(sanitized.GEMINI_API_KEY, undefined);
  }

  for (const flag of [undefined, '0', 'false']) {
    await withEnvOverrides(
      {
        GEMINI_API_KEY: 'test-gemini-secret',
        OPENAI_API_KEY: 'sk-test-openai-secret',
        DSH_BRIDGE_SECRET: 'test-bridge-secret',
        DSH_BRIDGE_ALLOW_AGY_BYOK: flag,
      },
      async () => {
        let capturedEnv = null;
        const driver = new AgyDriver({
          allowedWorkspaces: [nonGitRoot],
          probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
          runnerFn: ({ env }) => {
            capturedEnv = env;
            return { text: 'ok' };
          },
        });
        const result = await driver.consult({ cwd: nonGitRoot, prompt: 'env' });
        assert.equal(result.ok, true);
        assert.ok(capturedEnv);
        assert.equal(capturedEnv.GEMINI_API_KEY, undefined);
        assert.equal(capturedEnv.OPENAI_API_KEY, undefined);
        assert.equal(capturedEnv.DSH_BRIDGE_SECRET, undefined);
        for (const key of Object.keys(capturedEnv)) {
          assert.equal(/BRIDGE/i.test(key), false, `${key} must be stripped from the AgyDriver runner env`);
        }
      },
    );
  }
});

test('AGY BYOK opt-in forwards only GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL', async () => {
  for (const flag of ['1', 'true', 'yes', 'on', ' TRUE ', 'Yes']) {
    const baseEnv = {
      PATH: process.env.PATH || '',
      GEMINI_API_KEY: 'test-gemini-byok-secret',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.invalid/v1beta',
      OPENAI_API_KEY: 'sk-test-openai-secret',
      CODEX_API_KEY: 'codex-test-secret',
      GOOGLE_API_KEY: 'google-test-secret',
      GEMINI_AUTH_TOKEN: 'auth-token-secret',
      DSH_BRIDGE_SECRET: 'test-bridge-secret',
      DSH_BRIDGE_ALLOW_AGY_BYOK: flag,
    };
    assert.equal(isAgyByokEnabled(baseEnv), true, `flag ${flag} must enable BYOK`);
    const env = buildAgySpawnEnv(baseEnv);
    assert.equal(env.GEMINI_API_KEY, 'test-gemini-byok-secret');
    assert.equal(env.GOOGLE_GEMINI_BASE_URL, 'https://gemini.example.invalid/v1beta');
    for (const key of [
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
      'GOOGLE_API_KEY',
      'GEMINI_AUTH_TOKEN',
      'DSH_BRIDGE_SECRET',
      'DSH_BRIDGE_ALLOW_AGY_BYOK',
    ]) {
      assert.equal(env[key], undefined, `${key} must stay stripped even with BYOK enabled`);
    }
    for (const key of Object.keys(env)) {
      assert.equal(/BRIDGE/i.test(key), false, `${key} must be stripped even with BYOK enabled`);
      assert.equal(/_AUTH_TOKEN$/i.test(key), false, `${key} must be stripped even with BYOK enabled`);
    }
  }

  // Case-insensitive source lookup normalizes the forwarded key names.
  const lowercaseEnv = buildAgySpawnEnv({
    PATH: process.env.PATH || '',
    gemini_api_key: 'test-gemini-byok-secret',
    google_gemini_base_url: 'https://gemini.example.invalid/v1beta',
    dsh_bridge_allow_agy_byok: '1',
  });
  assert.equal(lowercaseEnv.GEMINI_API_KEY, 'test-gemini-byok-secret');
  assert.equal(lowercaseEnv.GOOGLE_GEMINI_BASE_URL, 'https://gemini.example.invalid/v1beta');
  assert.equal(lowercaseEnv.gemini_api_key, undefined);
  assert.equal(lowercaseEnv.dsh_bridge_allow_agy_byok, undefined);

  await withEnvOverrides(
    {
      GEMINI_API_KEY: 'test-gemini-byok-secret',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.invalid/v1beta',
      OPENAI_API_KEY: 'sk-test-openai-secret',
      CODEX_API_KEY: 'codex-test-secret',
      GOOGLE_API_KEY: 'google-test-secret',
      DSH_BRIDGE_SECRET: 'test-bridge-secret',
      DSH_BRIDGE_ALLOW_AGY_BYOK: 'true',
    },
    async () => {
      let capturedEnv = null;
      const driver = new AgyDriver({
        allowedWorkspaces: [nonGitRoot],
        probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
        runnerFn: ({ env }) => {
          capturedEnv = env;
          return { text: 'ok' };
        },
      });
      const result = await driver.consult({ cwd: nonGitRoot, prompt: 'env' });
      assert.equal(result.ok, true);
      assert.ok(capturedEnv);
      assert.equal(capturedEnv.GEMINI_API_KEY, 'test-gemini-byok-secret');
      assert.equal(capturedEnv.GOOGLE_GEMINI_BASE_URL, 'https://gemini.example.invalid/v1beta');
      for (const key of [
        'OPENAI_API_KEY',
        'CODEX_API_KEY',
        'GOOGLE_API_KEY',
        'DSH_BRIDGE_SECRET',
        'DSH_BRIDGE_ALLOW_AGY_BYOK',
      ]) {
        assert.equal(capturedEnv[key], undefined, `${key} must be stripped from the AgyDriver runner env`);
      }
      for (const key of Object.keys(capturedEnv)) {
        assert.equal(/BRIDGE/i.test(key), false, `${key} must be stripped from the AgyDriver runner env`);
      }
    },
  );
});

test('BYOK opt-in never relaxes Codex / peer env sanitizers: GEMINI_API_KEY stays hard-denied', () => {
  const env = {
    PATH: process.env.PATH || '',
    GEMINI_API_KEY: 'test-gemini-byok-secret',
    GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.invalid/v1beta',
    OPENAI_API_KEY: 'sk-test-openai-secret',
    DSH_BRIDGE_ALLOW_AGY_BYOK: '1',
    DSH_BRIDGE_SECRET: 'test-bridge-secret',
  };

  for (const [name, sanitizer] of [
    ['sanitizeCodexSpawnEnv', sanitizeCodexSpawnEnv],
    ['sanitizePeerSpawnEnv', sanitizePeerSpawnEnv],
  ]) {
    const out = sanitizer(env);
    assert.equal(out.GEMINI_API_KEY, undefined, `${name} must still strip GEMINI_API_KEY`);
    assert.equal(out.OPENAI_API_KEY, undefined, `${name} must still strip OPENAI_API_KEY`);
  }
});

test('AgyDriver classifies 429 / RESOURCE_EXHAUSTED as RATE_LIMITED with BYOK hint and no secret leak', async () => {
  const secret = 'test-gemini-key-super-secret-value';
  await withEnvOverrides(
    {
      GEMINI_API_KEY: secret,
      DSH_BRIDGE_ALLOW_AGY_BYOK: '1',
    },
    async () => {
      const exitFailure = new AgyDriver({
        allowedWorkspaces: [nonGitRoot],
        probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
        runnerFn: () => ({
          stdout: '',
          stderr: 'API error: RESOURCE_EXHAUSTED: quota exceeded for model gemini-3-pro',
          exitCode: 1,
        }),
      });
      const failed = await exitFailure.consult({ cwd: nonGitRoot, prompt: 'rate limit' });
      assert.equal(failed.ok, false);
      assert.equal(failed.code, 'RATE_LIMITED');
      assert.match(String(failed.error), /antigravity-cli\/settings\.json/);
      assert.match(String(failed.error), /DSH_BRIDGE_ALLOW_AGY_BYOK=1/);
      assert.equal(String(failed.error).includes(secret), false, 'GEMINI_API_KEY value must not leak');

      const thrownFailure = new AgyDriver({
        allowedWorkspaces: [nonGitRoot],
        probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
        runnerFn: () => {
          const error = new Error('HTTP 429 Too Many Requests');
          error.code = 'AGY_EXEC_FAILED';
          throw error;
        },
      });
      const thrown = await thrownFailure.consult({ cwd: nonGitRoot, prompt: 'rate limit' });
      assert.equal(thrown.ok, false);
      assert.equal(thrown.code, 'RATE_LIMITED');
      assert.match(String(thrown.error), /antigravity-cli\/settings\.json/);
      assert.match(String(thrown.error), /DSH_BRIDGE_ALLOW_AGY_BYOK=1/);
      assert.equal(String(thrown.error).includes(secret), false, 'GEMINI_API_KEY value must not leak');
    },
  );
});

test('AgyDriver _spawnCli emits stdout/stderr onProgress events and honours AbortSignal', async () => {
  const driver = new AgyDriver({ allowedWorkspaces: [nonGitRoot] });

  const events = [];
  const spawned = await driver._spawnCli(
    process.execPath,
    ['-e', 'process.stdout.write("out line\\n"); process.stderr.write("err line\\n");'],
    {
      cwd: nonGitRoot,
      prompt: 'progress',
      timeoutSec: 10,
      onProgress: (event) => events.push(event),
    },
  );
  assert.equal(spawned.exitCode, 0);
  assert.equal(spawned.timedOut, false);
  assert.equal(spawned.aborted, false);
  assert.ok(
    events.some((event) => Number.isFinite(event.eventCount) && event.eventCount > 0 && /out line/.test(String(event.progress || ''))),
    'stdout data must emit eventCount + progress',
  );
  assert.ok(
    events.some((event) => /err line/.test(String(event.stderr || ''))),
    'stderr data must emit a stderr progress event',
  );

  const controller = new AbortController();
  const abortEvents = [];
  const aborted = await driver._spawnCli(
    process.execPath,
    ['-e', 'process.stdout.write("tick\\n"); setInterval(() => {}, 1000);'],
    {
      cwd: nonGitRoot,
      prompt: 'abort',
      timeoutSec: 10,
      signal: controller.signal,
      onProgress: (event) => {
        abortEvents.push(event);
        controller.abort();
      },
    },
  );
  assert.equal(aborted.aborted, true, 'an abort signal must stop the child process');
  assert.ok(abortEvents.length >= 1, 'onProgress fires before the abort takes effect');
});

test('AgyDriver ACP engine forwards session/update payloads as onProgress events through runViaAcp', async () => {
  const fakeAcp = path.join(sandboxRoot, 'fake-acp-server.cjs');
  fs.writeFileSync(
    fakeAcp,
    [
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');",
      "rl.on('line', (line) => {",
      "  let msg;",
      "  try { msg = JSON.parse(line); } catch { return; }",
      "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
      "  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-acp-1' } }); return; }",
      "  if (msg.method === 'session/prompt') {",
      "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } } });",
      "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'world' } } } });",
      "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
      "  }",
      "});",
    ].join('\n'),
    'utf8',
  );

  const driver = new AgyDriver({
    allowedWorkspaces: [nonGitRoot],
    engine: 'acp',
    timeoutSec: 30,
    probeFn: () => ({ available: true, provider: 'agy', binPath: process.execPath, version: 'test' }),
  });
  const events = [];
  const result = await driver.consult({
    cwd: nonGitRoot,
    prompt: 'acp progress',
    extraArgs: [fakeAcp],
    onProgress: (event) => events.push(event),
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.engine, 'acp');
  assert.equal(result.text, 'hello world');
  assert.equal(events.length, 2, 'each ACP session/update must surface as one progress event');
  assert.deepEqual(
    events.map((event) => event.eventCount),
    [1, 2],
  );
  assert.match(String(events[0].progress), /hello/);
  assert.match(String(events[1].progress), /world/);
});

// ---------------------------------------------------------------------------
// single-subscription graceful degradation
// ---------------------------------------------------------------------------

test('Codex missing: CodexDriver degrades while AgyDriver still works', async () => {
  const codexDown = new CodexDriver({
    probeFn: () => ({ available: false, provider: 'codex', reason: 'CODEX_BINARY_NOT_FOUND' }),
  });
  const codexResult = await codexDown.consult({ cwd: nonGitRoot, prompt: 'ping' });
  assert.equal(codexResult.ok, false);
  assert.equal(codexResult.code, 'PEER_UNAVAILABLE');
  assert.equal(codexResult.provider, 'codex');

  const agyUp = new AgyDriver({
    allowedWorkspaces: [nonGitRoot],
    probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
    runnerFn: makeFakeAgyRunner(),
  });
  const agyResult = await agyUp.consult({ cwd: nonGitRoot, prompt: 'ping', taskId: 'agy-up' });
  assert.equal(agyResult.ok, true);
  assert.equal(agyResult.provider, 'agy');
});

test('AGY missing: AgyDriver degrades while CodexDriver still works', async () => {
  const agyDown = new AgyDriver({
    probeFn: () => ({ available: false, provider: 'agy', reason: 'AGY_BINARY_NOT_FOUND' }),
  });
  const agyResult = await agyDown.consult({ cwd: nonGitRoot, prompt: 'ping' });
  assert.equal(agyResult.ok, false);
  assert.equal(agyResult.code, 'PEER_UNAVAILABLE');
  assert.equal(agyResult.provider, 'agy');

  const codexUp = makeCodexDriver();
  const codexResult = await codexUp.consult({ cwd: nonGitRoot, prompt: 'ping', taskId: 'codex-up' });
  assert.equal(codexResult.ok, true);
  assert.equal(codexResult.provider, 'codex');
});

test('probe helpers degrade gracefully for missing binaries', async () => {
  const codexProbe = await probeCodexCli({ probeFn: () => ({ available: false, reason: 'CODEX_BINARY_NOT_FOUND' }) });
  assert.equal(codexProbe.available, false);
  assert.equal(codexProbe.provider, 'codex');

  const agyProbe = await probeAgyCli({ probeFn: () => ({ available: false, reason: 'AGY_BINARY_NOT_FOUND' }) });
  assert.equal(agyProbe.available, false);
  assert.equal(agyProbe.provider, 'agy');
  assert.equal(agyProbe.reason, 'AGY_BINARY_NOT_FOUND');

  const missingPath = path.join(sandboxRoot, 'does-not-exist', 'agy');
  const missing = await probeAgyCli({ binPath: missingPath });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'AGY_BINARY_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// upstream classification + retry matrix
// ---------------------------------------------------------------------------

test('upstream error classification and retry policy follow the frozen matrix', () => {
  assert.equal(classifyCodexUpstreamError('HTTP 429: Too Many Requests'), 'RATE_LIMITED');
  assert.equal(classifyCodexUpstreamError({ statusCode: 503, message: 'Service Unavailable' }), 'UPSTREAM_ERROR');
  assert.equal(classifyCodexUpstreamError({ statusCode: 502, message: 'Bad Gateway' }), 'UPSTREAM_ERROR');
  assert.equal(classifyCodexUpstreamError({ statusCode: 401, message: 'Unauthorized' }), '');

  assert.equal(shouldRetryCodexTurn({ errorCode: 'UPSTREAM_ERROR', hasOutput: false, attempt: 0 }), true);
  assert.equal(shouldRetryCodexTurn({ errorCode: 'UPSTREAM_ERROR', hasOutput: true, attempt: 0 }), false);
  assert.equal(shouldRetryCodexTurn({ errorCode: 'UPSTREAM_ERROR', hasOutput: false, attempt: 1 }), false);
  assert.equal(shouldRetryCodexTurn({ errorCode: 'RATE_LIMITED', hasOutput: false, attempt: 0 }), false);
});

// ---------------------------------------------------------------------------
// AGY quota snapshot normalisation
// ---------------------------------------------------------------------------

test('normalizeAgyQuotaSnapshot parses TSV and never throws on empty input', () => {
  const snapshot = normalizeAgyQuotaSnapshot(
    ['Gemini Models\tWeekly Limit Remaining\t76%\t2026-12-08T09:57:51Z', 'Gemini Models\tFive Hour Limit Remaining\t41%\t'].join(
      '\n',
    ),
  );
  assert.equal(snapshot.provider, 'agy');
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.weeklyRemainingPct, 76);
  assert.equal(snapshot.fiveHourRemainingPct, 41);

  const empty = normalizeAgyQuotaSnapshot(null);
  assert.equal(empty.provider, 'agy');
  assert.equal(empty.ok, false);
  assert.equal(empty.lowestRemainingPct, null);
});

// ---------------------------------------------------------------------------
// handoff integration through the driver
// ---------------------------------------------------------------------------

test('AgyDriver commits a handoff/v2 envelope through HandoffCasPool', async () => {
  const pool = new HandoffCasPool();
  const driver = new AgyDriver({
    allowedWorkspaces: [nonGitRoot],
    handoffPool: pool,
    probeFn: () => ({ available: true, provider: 'agy', binPath: fakeAgy, version: 'test' }),
    runnerFn: makeFakeAgyRunner(),
  });

  const result = await driver.consult({ cwd: nonGitRoot, prompt: 'handoff', taskId: 'agy-handoff' });
  assert.equal(result.ok, true);
  assert.equal(pool.size, 1);

  const [envelope] = pool.entries();
  assert.equal(envelope.schemaVersion, 'handoff/v2');
  assert.equal(envelope.provider, 'agy');
  assert.equal(envelope.version, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= 4096);

  await driver.dispose();
});

// ---------------------------------------------------------------------------
// tightened cold-start read-only consult gate (Policy B)
// ---------------------------------------------------------------------------

test('CodexDriver cold read-only consult is decided by WorkspacePolicy Read domain, never an empty registry', async () => {
  const registeredRoots = new Set();
  const spawns = [];
  const spawnFn = (binPath, args, spawnOptions) => {
    spawns.push(args);
    return spawnFake(fakeCodex, args, spawnOptions);
  };
  const makeDriver = (readPolicy) =>
    new CodexDriver({
      allowedWorkspaces: [],
      transportMode: 'exec',
      isRegisteredWorkspace: (root) => registeredRoots.has(path.resolve(root)),
      ...(readPolicy
        ? {
            checkReadAccess: (target) =>
              readPolicy.authorizePath({ permission: 'read', targetPath: target, cwd: target }),
          }
        : {}),
      probeFn: () => ({ available: true, provider: 'codex', binPath: fakeCodex, version: 'test' }),
      spawnFn,
    });

  // 1. Empty allowlist & empty registry no longer grant a git repo consult.
  const noPolicy = makeDriver(null);
  const coldDenied = await noPolicy.consult({ cwd: gitDirRoot, prompt: 'cold consult' });
  assert.equal(coldDenied.ok, false);
  assert.equal(coldDenied.code, 'WORKSPACE_OUT_OF_SCOPE');
  assert.equal(spawns.length, 0, 'an unregistered git repo must never spawn without Read-domain consent');

  // 2. A Read-domain grant (readonlyRoots) admits the same read-only consult.
  const readPolicy = new WorkspacePolicy({ readonlyRoots: [gitDirRoot, nonGitRoot] });
  const policyDriver = makeDriver(readPolicy);
  const coldOk = await policyDriver.consult({ cwd: gitDirRoot, prompt: 'cold consult' });
  assert.equal(coldOk.ok, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].includes('--skip-git-repo-check'), false);
  assert.ok(spawns[0].includes('read-only'));
  assert.ok(spawns[0].includes('approval_policy=never'));

  // ...including a non-git root, still locked read-only with the git check skipped.
  const nonGitOk = await policyDriver.consult({ cwd: nonGitRoot, prompt: 'non git policy' });
  assert.equal(nonGitOk.ok, true);
  assert.equal(spawns.length, 2);
  assert.ok(spawns[1].includes('--skip-git-repo-check'));
  const nonGitWrite = await policyDriver.runTurn({ cwd: nonGitRoot, sandboxMode: 'workspace-write', prompt: 'write' });
  assert.equal(nonGitWrite.ok, false);
  assert.equal(nonGitWrite.code, 'WORKSPACE_NOT_GIT_REPO');

  // 3. Credential paths are still denied before the Read-domain policy.
  const sensitiveDir = path.join(sandboxRoot, '.ssh', 'repo');
  fs.mkdirSync(path.join(sensitiveDir, '.git'), { recursive: true });
  const sensitive = await policyDriver.consult({ cwd: sensitiveDir, prompt: 'secret' });
  assert.equal(sensitive.ok, false);
  assert.equal(sensitive.code, 'SENSITIVE_PATH_DENIED');

  // 4. Caller-supplied threadId does not get the peer cold-consult exception.
  const withThread = await policyDriver.consult({ cwd: gitDirRoot, prompt: 'resume', threadId: 'thr_external' });
  assert.equal(withThread.ok, false);
  assert.equal(withThread.code, 'WORKSPACE_OUT_OF_SCOPE');

  // 5. Direct runTurn does not get the cold-consult exception.
  const direct = await policyDriver.runTurn({ cwd: gitDirRoot, prompt: 'direct', sandboxMode: 'read-only' });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'WORKSPACE_OUT_OF_SCOPE');

  // 6. Registering workspace A never widens an unregistered git repo B outside
  // the Read domain; it stays rejected with the WorkspacePolicy denial code.
  const otherGitRoot = path.join(sandboxRoot, 'other-git-repo');
  fs.mkdirSync(path.join(otherGitRoot, '.git'), { recursive: true });
  fs.writeFileSync(path.join(otherGitRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  registeredRoots.add(path.resolve(worktreeRoot));
  const afterRegister = await policyDriver.consult({ cwd: otherGitRoot, prompt: 'other repo' });
  assert.equal(afterRegister.ok, false);
  assert.equal(afterRegister.code, 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(spawns.length, 2, 'a repo outside the Read domain must not spawn');
});

test('completed Codex turns stay successful despite quota events or rate-limit text in the answer', async () => {
  for (const [text, rawStdout] of [
    ['probe-713', '{"method":"account/rateLimits/updated","params":{"rateLimits":{}}}'],
    ['HTTP 429: Too Many Requests', '{"type":"turn.completed","rate_limits":{}}'],
  ]) {
    const driver = makeCodexDriver();
    driver._spawnOnce = async () => ({ state: { text }, rawStdout, exitCode: 0 });
    const result = await driver.consult({ cwd: nonGitRoot, prompt: 'probe' });
    assert.equal(result.code, 'OK');
    assert.equal(result.ok, true);
    assert.equal(result.text, text);
  }
});

test('real Codex quota failures remain non-retryable in both transports', async () => {
  for (const failure of [
    { exitCode: 1, stderr: 'HTTP 429: Too Many Requests' },
    { spawnError: new Error('usage limit reached'), errorMessage: 'usage limit reached' },
  ]) {
    const driver = makeCodexDriver();
    let calls = 0;
    driver._spawnOnce = async () => {
      calls++;
      return { state: { text: '' }, ...failure };
    };
    const result = await driver.consult({ cwd: nonGitRoot, prompt: 'probe' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RATE_LIMITED');
    assert.equal(calls, 1);
  }
});

test('registered read-only consult resumes a timed-out thread with bounded file context', async () => {
  const driver = makeCodexDriver();
  const files = Array.from({length:13}, (_,i) => 'spec-' + i);
  const calls = [];
  driver._spawnOnce = async (_, args, opts) => {
    calls.push({args,opts});
    return {state:{threadId:'thr_test',text:'partial'},timedOut:calls.length===1,exitCode:0};
  };
  const request = {cwd:nonGitRoot, prompt:'inspect', files};
  const first = await driver.consult(request);
  assert.equal(first.code,'TIMEOUT');
  assert.equal(first.contextSummary.omittedFiles,1);
  assert.equal(first.contextSummary.partialReply,'partial');
  assert.ok(calls[0].opts.prompt.includes('spec-12'));
  for (const extra of [{}, {threadId:'thr_test'}]) {
    const next = await driver.consult({...request,...extra});
    assert.equal(next.phase,'resume');
    for (const arg of ['resume','thr_test','--skip-git-repo-check','read-only','approval_policy=never']) {
      assert.ok(calls.at(-1).args.includes(arg), arg);
    }
  }
});

// ---------------------------------------------------------------------------
// P0-2 workspace hints / P2-1 progress-vs-final / P2-2 job handles
// ---------------------------------------------------------------------------

/** Non-registered, non-git directory: must be rejected with a hint. */
const unregisteredNonGitRoot = path.join(sandboxRoot, 'unregistered-non-git');
fs.mkdirSync(unregisteredNonGitRoot, { recursive: true });

/** Fake Codex CLI: two interim progress messages, then the final answer. */
const fakeCodexProgress = path.join(sandboxRoot, 'fake-codex-progress.mjs');
fs.writeFileSync(
  fakeCodexProgress,
  String.raw`
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'PROGRESS: scanning the workspace' } });
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'PROGRESS: drafting findings' } });
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'FINAL: no blocking defects found' } });
emit({ type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } });
`,
  'utf8',
);

/** Fake Codex CLI: slow single answer, so a second call overlaps the first. */
const fakeCodexSlow = path.join(sandboxRoot, 'fake-codex-slow.mjs');
fs.writeFileSync(
  fakeCodexSlow,
  String.raw`
await new Promise((resolve) => setTimeout(resolve, 80));
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'SLOW: done' } }) + '\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } }) + '\n');
`,
  'utf8',
);

/**
 * Driver wired to an arbitrary fake CLI (same injection shape as makeCodexDriver).
 *
 * @param {string} fakeBin
 * @param {{ allowedWorkspaces?: string[], onSpawn?: Function, heartbeatIntervalMs?: number }} [options]
 * @returns {CodexDriver}
 */
function makeCodexDriverWith(fakeBin, { allowedWorkspaces = [nonGitRoot], onSpawn = null, heartbeatIntervalMs = 0 } = {}) {
  return new CodexDriver({
    allowedWorkspaces,
    transportMode: 'exec',
    heartbeatIntervalMs,
    probeFn: () => ({ available: true, provider: 'codex', binPath: fakeBin, version: 'test' }),
    spawnFn: (binPath, args, spawnOptions) => {
      if (typeof onSpawn === 'function') onSpawn({ binPath, args, spawnOptions });
      return spawnFake(fakeBin, args, spawnOptions);
    },
  });
}

/**
 * Poll one consult job until it leaves `running`.
 *
 * @param {CodexDriver} driver
 * @param {string} jobId
 * @param {string} expected
 * @param {number} [timeoutMs]
 * @returns {Promise<object>}
 */
async function waitForJob(driver, jobId, expected, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let view = driver.getConsultJob(jobId);
  while (view.ok === true && view.status === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    view = driver.getConsultJob(jobId);
  }
  assert.equal(view.ok, true);
  assert.equal(view.status, expected);
  return view;
}

test('unregistered non-git denial carries an actionable hint and still fails closed', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriver({
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const result = await driver.consult({ cwd: unregisteredNonGitRoot, prompt: 'ping' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'WORKSPACE_OUT_OF_SCOPE');
  assert.equal(typeof result.hint, 'string');
  assert.ok(result.hint.length > 20, 'hint must say what to do, not just restate the failure');
  assert.match(result.hint, /regist/i);
  assert.match(result.hint, /git/i);
  assert.equal(spawnCount, 0, 'a hint must never relax the gate');
});

test('WORKSPACE_OUT_OF_SCOPE denial carries an actionable hint and still fails closed', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriver({
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const result = await driver.consult({ cwd: gitDirRoot, prompt: 'ping' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'WORKSPACE_OUT_OF_SCOPE');
  assert.equal(typeof result.hint, 'string');
  assert.match(result.hint, /DSH/i);
  assert.match(result.hint, /regist/i);
  assert.equal(spawnCount, 0);
});

test('write-mode and native-review denials on a non-git root carry hints without relaxing', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriver({
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const write = await driver.runTurn({ cwd: nonGitRoot, sandboxMode: 'workspace-write', prompt: 'write' });
  assert.equal(write.ok, false);
  assert.equal(write.code, 'WORKSPACE_NOT_GIT_REPO');
  assert.match(String(write.hint || ''), /git/i);

  const review = await driver.review({ cwd: nonGitRoot, prompt: 'review' });
  assert.equal(review.ok, false);
  assert.equal(review.code, 'WORKSPACE_NOT_GIT_REPO');
  assert.match(String(review.hint || ''), /git/i);

  assert.equal(spawnCount, 0);
});

test('progress text is separated from the final answer', async () => {
  const driver = makeCodexDriverWith(fakeCodexProgress);

  const result = await driver.consult({ cwd: nonGitRoot, prompt: 'audit', taskId: 'progress-split' });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.text, 'FINAL: no blocking defects found');
  assert.equal(result.text.includes('PROGRESS:'), false, 'text must carry only the final answer');
  assert.equal(result.finalText, 'FINAL: no blocking defects found');
  assert.deepEqual(result.progressMessages, ['PROGRESS: scanning the workspace', 'PROGRESS: drafting findings']);
  assert.match(result.progressText, /scanning the workspace/);
  assert.match(result.progressText, /drafting findings/);
  assert.match(result.combinedText, /FINAL: no blocking defects found/);
});

test('concurrent consults on one threadId spawn exactly once (in-flight dedupe)', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriverWith(fakeCodexSlow, {
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const request = { cwd: nonGitRoot, threadId: 'thread-dedupe', prompt: 'inspect' };
  const [first, second] = await Promise.all([driver.consult(request), driver.consult(request)]);

  assert.equal(spawnCount, 1, 'the second call must reuse the in-flight job');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.text, 'SLOW: done');
  assert.equal(second.text, 'SLOW: done');
  assert.equal(first.deduped, undefined, 'the owner of the job keeps the legacy result shape');
  assert.equal(second.deduped, true);
});

test('async consult returns a job handle that settles to the final result', async () => {
  let spawnCount = 0;
  const driver = makeCodexDriverWith(fakeCodexSlow, {
    onSpawn: () => {
      spawnCount += 1;
    },
  });

  const start = await driver.consult({ cwd: nonGitRoot, threadId: 'thread-async', prompt: 'work', async: true });

  assert.equal(start.ok, true);
  assert.equal(start.status, 'running');
  assert.equal(start.threadId, 'thread-async');
  assert.match(start.jobId, /^cxj_/);

  const deduped = await driver.consult({ cwd: nonGitRoot, threadId: 'thread-async', prompt: 'work-again', async: true });
  assert.equal(deduped.ok, true);
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.jobId, start.jobId);
  assert.equal(deduped.status, 'running');

  const running = driver.getConsultJob(start.jobId);
  assert.equal(running.ok, true);
  assert.equal(running.status, 'running');
  assert.equal(running.threadId, 'thread-async');
  assert.ok(Array.isArray(running.progress));
  assert.ok(running.elapsedMs >= 0);
  assert.equal(running.result, undefined, 'a running job exposes no result yet');

  const settled = await waitForJob(driver, start.jobId, 'completed');
  assert.equal(settled.result.ok, true);
  assert.equal(settled.result.text, 'SLOW: done');
  assert.equal(settled.threadId, 'thread-async');
  assert.equal(spawnCount, 1, 'the deduped async call must not spawn a second child');
});

// ---------------------------------------------------------------------------
// Dynamic binary resolution + ENOENT self-heal
// ---------------------------------------------------------------------------

test('cached codex executable path is re-resolved after the file disappears', async () => {
  const firstBin = path.join(sandboxRoot, 'heal-cached-first.mjs');
  const secondBin = path.join(sandboxRoot, 'heal-cached-second.mjs');
  fs.writeFileSync(firstBin, '// first\n', 'utf8');
  fs.writeFileSync(secondBin, '// second\n', 'utf8');
  let probeCalls = 0;

  const driver = new CodexDriver({
    allowedWorkspaces: [nonGitRoot],
    transportMode: 'exec',
    heartbeatIntervalMs: 0,
    probeFn: () => {
      probeCalls += 1;
      return {
        available: true,
        provider: 'codex',
        binPath: probeCalls === 1 ? firstBin : secondBin,
        version: 'test',
      };
    },
  });

  const first = await driver.probe();
  assert.equal(first.available, true);
  assert.equal(first.binPath, firstBin);
  assert.equal(probeCalls, 1);

  const cached = await driver.probe();
  assert.equal(cached.binPath, firstBin);
  assert.equal(probeCalls, 1, 'a still-existing cached path must stay cached');

  fs.rmSync(firstBin, { force: true });
  const healed = await driver.probe();
  assert.equal(healed.available, true);
  assert.equal(healed.binPath, secondBin);
  assert.equal(probeCalls, 2, 'a disappeared cached path must be cleared and re-resolved');
});

test('spawn ENOENT with a valid cwd clears cache, re-resolves and retries once', async () => {
  const staleBin = path.join(sandboxRoot, 'heal-spawn-stale.mjs');
  const freshBin = path.join(sandboxRoot, 'heal-spawn-fresh.mjs');
  fs.writeFileSync(staleBin, '// stale\n', 'utf8');
  fs.writeFileSync(freshBin, '// fresh\n', 'utf8');
  let probeCalls = 0;
  const spawnPaths = [];

  const driver = new CodexDriver({
    allowedWorkspaces: [nonGitRoot],
    transportMode: 'exec',
    heartbeatIntervalMs: 0,
    probeFn: () => {
      probeCalls += 1;
      return {
        available: true,
        provider: 'codex',
        binPath: probeCalls === 1 ? staleBin : freshBin,
        version: 'test',
      };
    },
    spawnFn: (binPath) => {
      spawnPaths.push(binPath);
      if (binPath === staleBin) {
        // Simulate the WindowsApps package upgrade removing the old version
        // after the probe cached it but before spawn runs.
        fs.rmSync(staleBin, { force: true });
        const error = new Error(`spawn ${staleBin} ENOENT`);
        error.code = 'ENOENT';
        throw error;
      }
      return {
        stdout: `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'HEALED' } })}\n`,
        exitCode: 0,
      };
    },
  });

  const result = await driver.consult({ cwd: nonGitRoot, prompt: 'ping' });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.text, 'HEALED');
  assert.equal(result.attempts, 2);
  assert.equal(probeCalls, 2, 'ENOENT must force a fresh resolution');
  assert.deepEqual(spawnPaths, [staleBin, freshBin], 'the retry must use the newly resolved binary');
});

test('spawn ENOENT with a missing cwd fails without re-probing or retrying', async () => {
  const bin = path.join(sandboxRoot, 'heal-cwd-missing-binary.mjs');
  const missingCwd = path.join(sandboxRoot, 'heal-missing-workspace');
  fs.rmSync(bin, { force: true });
  fs.rmSync(missingCwd, { recursive: true, force: true });
  let probeCalls = 0;
  let spawnCalls = 0;

  const driver = new CodexDriver({
    allowedWorkspaces: [missingCwd, nonGitRoot],
    transportMode: 'exec',
    heartbeatIntervalMs: 0,
    probeFn: () => {
      probeCalls += 1;
      return { available: true, provider: 'codex', binPath: bin, version: 'test' };
    },
    spawnFn: () => {
      spawnCalls += 1;
      const error = new Error(`spawn ${bin} ENOENT`);
      error.code = 'ENOENT';
      throw error;
    },
  });

  const result = await driver.runTurn({ cwd: missingCwd, prompt: 'ping' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXEC_FAILED');
  assert.match(String(result.error || ''), /ENOENT/);
  assert.equal(probeCalls, 1, 'a missing cwd must not trigger binary re-resolution');
  assert.equal(spawnCalls, 1, 'a missing cwd must not be retried blindly');
});

test('ENOENT self-heal retries at most once', async () => {
  const bins = ['heal-cap-1.mjs', 'heal-cap-2.mjs', 'heal-cap-3.mjs'].map((name) =>
    path.join(sandboxRoot, name),
  );
  for (const bin of bins) fs.writeFileSync(bin, '// binary\n', 'utf8');
  let probeCalls = 0;
  const spawnPaths = [];

  const driver = new CodexDriver({
    allowedWorkspaces: [nonGitRoot],
    transportMode: 'exec',
    heartbeatIntervalMs: 0,
    probeFn: () => {
      probeCalls += 1;
      return {
        available: true,
        provider: 'codex',
        binPath: bins[Math.min(probeCalls - 1, bins.length - 1)],
        version: 'test',
      };
    },
    spawnFn: (binPath) => {
      spawnPaths.push(binPath);
      // Each attempted path has just been removed by a newer package: every
      // spawn fails with ENOENT, so the retry cap is the only thing stopping us.
      fs.rmSync(binPath, { force: true });
      const error = new Error(`spawn ${binPath} ENOENT`);
      error.code = 'ENOENT';
      throw error;
    },
  });

  const result = await driver.consult({ cwd: nonGitRoot, prompt: 'ping' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXEC_FAILED');
  assert.equal(result.attempts, 2);
  assert.equal(probeCalls, 2);
  assert.deepEqual(spawnPaths, [bins[0], bins[1]], 'ENOENT retry is hard-locked to one attempt');
});

test('getConsultJob reports JOB_NOT_FOUND for an unknown or blank id', () => {
  const driver = makeCodexDriver();

  const missing = driver.getConsultJob('cxj_missing');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'JOB_NOT_FOUND');

  const blank = driver.getConsultJob('');
  assert.equal(blank.ok, false);
  assert.equal(blank.code, 'JOB_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// codex-bin.mjs: negative cache self-heal + WindowsApps EACCES config fallback
// ---------------------------------------------------------------------------

test('codex-bin negative resolution cache self-heals after the 15s TTL', () => {
  clearCodexBinaryCache();
  const root = fs.mkdtempSync(path.join(sandboxRoot, 'codex-bin-negcache-'));
  const realBinary = path.join(root, 'codex.exe');
  fs.writeFileSync(realBinary, '// fake codex\n', 'utf8');

  const savedEnv = {
    CODEX_BIN: process.env.CODEX_BIN,
    PATH: process.env.PATH,
    ProgramW6432: process.env.ProgramW6432,
    ProgramFiles: process.env.ProgramFiles,
  };
  const savedNow = Date.now;
  let fakeNow = savedNow();
  Date.now = () => fakeNow;

  try {
    process.env.CODEX_BIN = path.join(root, 'missing-codex.exe');
    process.env.PATH = path.join(root, 'empty-path');
    process.env.ProgramW6432 = '';
    process.env.ProgramFiles = '';

    const first = resolveCodexBinary();
    assert.equal(first.ok, false);

    // The binary appears, but the negative cache still answers within the TTL.
    process.env.CODEX_BIN = realBinary;
    const cached = resolveCodexBinary();
    assert.equal(cached.ok, false, 'negative cache must hold within 15s');

    fakeNow += 14_999;
    assert.equal(resolveCodexBinary().ok, false, 'still inside the 15s negative TTL');

    fakeNow += 2; // 15_001 ms since the failed resolution
    const healed = resolveCodexBinary();
    assert.equal(healed.ok, true);
    assert.equal(healed.binaryPath, realBinary);
    assert.equal(healed.source, 'env');
  } finally {
    Date.now = savedNow;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearCodexBinaryCache();
  }
});

test(
  'codex-bin WindowsApps EACCES/EPERM falls back to CODEX_CLI_PATH from config.toml',
  { skip: process.platform !== 'win32' },
  () => {
    const root = fs.mkdtempSync(path.join(sandboxRoot, 'codex-bin-eacces-'));
    const appsRoot = path.join(root, 'WindowsApps');
    const codexHome = path.join(root, 'codex-home');
    const packageDir = path.join(appsRoot, 'OpenAI.Codex_1.2.3.0', 'app', 'resources');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    const cliPath = path.join(packageDir, 'codex.exe');
    fs.writeFileSync(cliPath, '// fake codex\n', 'utf8');
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      `CODEX_CLI_PATH = ${JSON.stringify(cliPath)}\n`,
      'utf8',
    );
    const env = {
      CODEX_HOME: codexHome,
      PATH: path.join(root, 'empty-path'),
    };

    const originalReaddirSync = fs.readdirSync;
    try {
      for (const code of ['EACCES', 'EPERM']) {
        fs.readdirSync = (...args) => {
          if (String(args[0]) === appsRoot) {
            const error = new Error(`${code}: permission denied, scandir '${appsRoot}'`);
            error.code = code;
            throw error;
          }
          return originalReaddirSync(...args);
        };
        const result = resolveCodexBinary({ env, windowsAppsRoot: appsRoot });
        assert.equal(result.ok, true, `${code} must fall back to config.toml`);
        assert.equal(result.binaryPath, cliPath);
        assert.equal(result.source, 'windowsApps');
      }
    } finally {
      fs.readdirSync = originalReaddirSync;
    }
  },
);

// ---------------------------------------------------------------------------
// Bridge codex_consult: isolated text consult and trusted non-git project root
// ---------------------------------------------------------------------------

async function postBridgeJson(server, route, secret, body) {
  const response = await fetch(`${server.url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

test('codex_review delivers the actual inputs to sync and async turns and isolates text-only reviews', async (t) => {
  const dir = fs.mkdtempSync(path.join(sandboxRoot, 'review-input-'));
  const fake = path.join(dir, 'capture.mjs');
  const log = path.join(dir, 'inputs.jsonl');
  fs.writeFileSync(fake, `
    import { appendFileSync } from 'node:fs';
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ input, args: process.argv.slice(2) }) + '\\n');
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'reviewed' } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
  `);
  const driver = makeCodexDriverWith(fake, { allowedWorkspaces: [gitDirRoot] });
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT, host: '127.0.0.1', port: 0,
    discoveryDir: dir, jobsRoot: path.join(dir, 'jobs'),
    allowedWorkspaces: [gitDirRoot], codexDriver: driver,
  });
  t.after(async () => {
    await server.close();
    await driver.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { consultSecret } = JSON.parse(fs.readFileSync(path.join(dir, 'dsh-agy-client.json'), 'utf8'));
  const post = (action, body) => postBridgeJson(server, '/bridge/peer/codex/' + action, consultSecret,
    { ...body, callerSessionId: 'review-input-test' });
  const review = { cwd: gitDirRoot, requirementText: 'keep order', diffText: '+sort()', files: ['entry.js'] };
  const sync = await post('review', review);
  assert.equal(sync.json.ok, true, JSON.stringify(sync.json));
  const job = { ...review, async: true, requestId: 'review-input' };
  const submitted = await post('review', job);
  assert.ok(submitted.json.jobId, JSON.stringify(submitted.json));
  const waited = await post('wait', { jobId: submitted.json.jobId, timeoutSec: 5 });
  assert.equal(waited.json.status, 'completed', JSON.stringify(waited.json));
  for (const change of [{ diffText: '-sort()' }, { requirementText: 'sort' }, { files: ['other.js'] }]) {
    const conflict = await post('review', { ...job, ...change });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  }
  const inline = await post('review', { requirementText: 'inline only', diffText: '+foo()' });
  assert.equal(inline.json.ok, true, JSON.stringify(inline.json));
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(calls.length, 3);
  for (const { input, args } of calls.slice(0, 2)) {
    assert.ok(args.includes('review'));
    for (const part of [review.requirementText, review.diffText, ...review.files]) assert.ok(input.includes(part), input);
  }
  assert.ok(calls[2].args.includes('--skip-git-repo-check'));
  assert.ok(calls[2].args.includes('--ephemeral'));
  assert.ok(calls[2].input.includes('inline only') && calls[2].input.includes('+foo()'));
});

test('bridge codex_consult: omitted cwd runs in an isolated temp dir with --skip-git-repo-check', async () => {
  const bridgeDir = fs.mkdtempSync(path.join(sandboxRoot, 'bridge-isolated-'));
  const spawns = [];
  const driver = makeCodexDriver({ onSpawn: (call) => spawns.push(call) });
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(bridgeDir, 'discovery'),
    allowedWorkspaces: [nonGitRoot],
    codexDriver: driver,
  });
  try {
    const discovery = JSON.parse(
      fs.readFileSync(path.join(bridgeDir, 'discovery', 'dsh-agy-client.json'), 'utf8'),
    );
    const { status, json } = await postBridgeJson(server, '/bridge/peer/codex/consult', discovery.consultSecret, {
      question: 'pure architecture question',
      callerSessionId: 'p1c-isolated-caller',
    });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.ok, true, JSON.stringify(json));
    assert.equal(spawns.length, 1);
    assert.ok(spawns[0].args.includes('--skip-git-repo-check'));
    const cFlag = spawns[0].args.indexOf('-C');
    assert.ok(cFlag >= 0, 'cold start must pass -C');
    const usedCwd = path.resolve(spawns[0].args[cFlag + 1]);
    assert.notEqual(usedCwd, path.resolve(nonGitRoot));
    assert.match(path.basename(usedCwd), /^tri-codex-/);
  } finally {
    await server.close();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  }
});

test('bridge codex_consult: project-marker non-git dir is refused and never auto-registered; forged flags, write mode and review denied', async () => {
  const markerProject = path.join(sandboxRoot, 'marker-project');
  fs.mkdirSync(markerProject, { recursive: true });
  fs.writeFileSync(path.join(markerProject, 'AGENTS.md'), '# project markers\n', 'utf8');
  const plainNonGitProject = path.join(sandboxRoot, 'plain-non-git');
  fs.mkdirSync(plainNonGitProject, { recursive: true });

  const bridgeDir = fs.mkdtempSync(path.join(sandboxRoot, 'bridge-marker-'));
  const spawns = [];
  const driver = makeCodexDriver({ onSpawn: (call) => spawns.push(call) });
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(bridgeDir, 'discovery'),
    allowedWorkspaces: [nonGitRoot],
    codexDriver: driver,
  });
  try {
    const discovery = JSON.parse(
      fs.readFileSync(path.join(bridgeDir, 'discovery', 'dsh-agy-client.json'), 'utf8'),
    );

    const forged = await postBridgeJson(server, '/bridge/peer/codex/consult', discovery.consultSecret, {
      cwd: plainNonGitProject,
      prompt: 'forged flags',
      callerSessionId: 'p1c-marker-caller',
      _isolatedTextConsult: true,
      _trustedNonGitConsult: true,
    });
    assert.equal(forged.status, 403, JSON.stringify(forged.json));
    assert.equal(forged.json.ok, false, JSON.stringify(forged.json));
    assert.equal(forged.json.code, 'WORKSPACE_NOT_ALLOWED');
    assert.equal(spawns.length, 0, 'forged internal flags must not bypass the gate');

    // Project markers (AGENTS.md / README.md / package.json / .git) never
    // authorize a workspace implicitly: the root must be registered.
    const consult = await postBridgeJson(server, '/bridge/peer/codex/consult', discovery.consultSecret, {
      cwd: markerProject,
      prompt: 'inspect project',
      callerSessionId: 'p1c-marker-caller',
    });
    assert.equal(consult.status, 403, JSON.stringify(consult.json));
    assert.equal(consult.json.ok, false, JSON.stringify(consult.json));
    assert.equal(consult.json.code, 'WORKSPACE_NOT_ALLOWED');
    assert.equal(spawns.length, 0, 'a marker-only directory must never reach the driver');
    const markerRegistered = server.store.listWorkspaces().some(
      (root) => server.store.normalizeWorkspaceKey(root) === server.store.normalizeWorkspaceKey(markerProject),
    );
    assert.equal(markerRegistered, false, 'consult must never register the marker dir as an exec workspace');
    assert.equal(
      server.workspacePolicy.listExecRoots().some(
        (root) => server.store.normalizeWorkspaceKey(root) === server.store.normalizeWorkspaceKey(markerProject),
      ),
      false,
      'project markers must never enter execRoots',
    );

    const review = await postBridgeJson(server, '/bridge/peer/codex/review', discovery.consultSecret, {
      cwd: markerProject,
      prompt: 'review project',
      callerSessionId: 'p1c-marker-caller',
    });
    assert.equal(review.status, 403, JSON.stringify(review.json));
    assert.equal(review.json.ok, false, JSON.stringify(review.json));
    assert.equal(review.json.code, 'WORKSPACE_NOT_ALLOWED');
    assert.equal(spawns.length, 0);

    const writeDirect = await driver.runTurn({
      cwd: markerProject,
      sandboxMode: 'workspace-write',
      prompt: 'write mode',
      _isolatedTextConsult: true,
      _trustedNonGitConsult: true,
    });
    assert.equal(writeDirect.ok, false);
    assert.equal(writeDirect.code, 'WORKSPACE_NOT_GIT_REPO');

    const writeGate = driver._evaluateWorkspaceGate({
      cwd: markerProject,
      sandboxMode: 'workspace-write',
      mode: 'codex_consult',
      peerReadOnlyGate: true,
      isolatedTextConsult: true,
      trustedNonGitConsult: true,
    });
    assert.equal(writeGate.ok, false);
    assert.equal(writeGate.code, 'WORKSPACE_NOT_GIT_REPO');

    const reviewGate = driver._evaluateWorkspaceGate({
      cwd: markerProject,
      sandboxMode: 'read-only',
      mode: 'native_review',
      review: true,
      peerReadOnlyGate: true,
      isolatedTextConsult: true,
      trustedNonGitConsult: true,
    });
    assert.equal(reviewGate.ok, false);
    assert.equal(reviewGate.code, 'WORKSPACE_NOT_GIT_REPO');
  } finally {
    await server.close();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  }
});

test('AGY launch keeps plug-in logs outside the project while preserving the project file base', async () => {
  const driver = new AgyDriver({ allowedWorkspaces: [nonGitRoot] });
  const args = driver._buildArgs('inspect', { cwd: nonGitRoot, files: ['formal/example.md'] });
  assert.equal(args[args.indexOf('--add-dir') + 1], path.resolve(nonGitRoot));
  assert.ok(args[args.indexOf('-p') + 1].includes('formal/example.md'));
  const result = await driver._spawnCli(process.execPath, [
    '-e', "require('node:fs').mkdirSync('colab-mcp-logs-test'); process.stdout.write(process.cwd())",
  ], { cwd: nonGitRoot, prompt: 'test', timeoutSec: 8 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.notEqual(result.stdout, nonGitRoot);
  assert.match(path.basename(result.stdout), /^dsh-agy-launch-/);
  assert.equal(fs.existsSync(result.stdout), false);
  assert.equal(fs.existsSync(path.join(nonGitRoot, 'colab-mcp-logs-test')), false);
  await driver.dispose();
});
