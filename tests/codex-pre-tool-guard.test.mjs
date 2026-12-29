/**
 * Handoff Chunk B: Codex native PreToolUse economy guard.
 *
 * Covers:
 *   - unbounded full read of a >16KB file is denied (Get-Content/gc/cat/type, -Raw);
 *   - multi-file foreach / semicolon / comma reads are denied;
 *   - unbounded Get-ChildItem -Recurse is denied, bounded depth/first is allowed;
 *   - the 5th local read/scan command in the same session+turn is denied;
 *   - small files, bounded slices, git status/diff, builds and single scripts pass;
 *   - DSH_ECONOMY_GUARD=off bypasses everything;
 *   - malformed JSON / unexpected payloads fail open with {};
 *   - 0.180 shell aliases (Bash/exec_command/shell/shell_command/exec, case-insensitive)
 *     and code_mode_host exec JS payloads are handled without eval/new Function;
 *   - slice bounds are validated per statement segment so concatenation bypasses fail;
 *   - rg / grep -r / dir /s count toward the turn budget; unbounded dir /s is denied;
 *   - commands without max_output_tokens are not flagged unless they actually break a rule;
 *   - W1-B contract: plugin.json has no hooks mount and hooks.json PreToolUse is empty.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_MAX_READS_PER_TURN,
  GUARD_REASON,
  evaluatePreToolGuard as evaluatePreToolGuardRaw,
  handleRawInput as handleRawInputRaw,
  isGuardDisabled,
} from '../clients/codex-economy-plugin/bin/pre-tool-guard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];
let fixtureDir;
let bigFile;
let smallFile;

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-economy-guard-test-'));
  tempDirs.push(dir);
  return dir;
}

// Tests must never read, mutate or delete the real ~/.dsh/bridge-health.json.
const ISOLATED_DISCOVERY_DIR = makeTempDir();
const HEALTH_ISOLATION = Object.freeze({
  skipDefaultHealthFile: true,
  healthFile: false,
  discoveryDir: ISOLATED_DISCOVERY_DIR,
});

function evaluatePreToolGuard(payload, options = {}) {
  return evaluatePreToolGuardRaw(payload, { ...HEALTH_ISOLATION, ...(options || {}) });
}

function handleRawInput(rawInput, options = {}) {
  return handleRawInputRaw(rawInput, { ...HEALTH_ISOLATION, ...(options || {}) });
}

before(() => {
  fixtureDir = makeTempDir();
  bigFile = path.join(fixtureDir, 'big.txt');
  smallFile = path.join(fixtureDir, 'small.txt');
  fs.writeFileSync(bigFile, 'x'.repeat(DEFAULT_MAX_READ_BYTES + 1024));
  fs.writeFileSync(smallFile, 'hello');
});

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function evaluate(command, options = {}) {
  const {
    stateDir = makeTempDir(),
    env = {},
    session_id = 'sess-default',
    turn_id = 'turn-default',
    cwd = fixtureDir,
    tool_name = 'Bash',
    inputKey = 'command',
  } = options;
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id,
    turn_id,
    cwd,
    tool_name,
    tool_input: { [inputKey]: command },
  };
  return evaluatePreToolGuard(payload, { env, stateDir, cwd });
}

function runGuardWorker(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

test('unbounded full read of a big file is denied with Codex PreToolUse JSON', () => {
  assert.equal(DEFAULT_MAX_READ_BYTES, 16384);
  const commands = [
    `Get-Content "${bigFile}"`,
    `Get-Content -Raw "${bigFile}"`,
    `cat "${bigFile}"`,
    `type "${bigFile}"`,
  ];
  for (const command of commands) {
    const result = evaluate(command);
    assert.equal(result.decision, 'deny', command);
    assert.equal(result.code, 'big-file-read', command);
    const hook = result.hookOutput.hookSpecificOutput;
    assert.equal(hook.hookEventName, 'PreToolUse');
    assert.equal(hook.permissionDecision, 'deny');
    assert.ok(hook.permissionDecisionReason.includes(GUARD_REASON), 'reason keeps the standard guidance');
    assert.ok(hook.permissionDecisionReason.includes('tri_bridge.dsh_search'));
    assert.ok(hook.permissionDecisionReason.includes('tri_bridge.dsh_read_batch'));
    assert.ok(hook.permissionDecisionReason.includes('tri_bridge.dsh_exec'));
  }
});

test('DSH_ECONOMY_MAX_READ_BYTES overrides the big-file threshold', () => {
  const result = evaluate(`Get-Content "${bigFile}"`, {
    env: { DSH_ECONOMY_MAX_READ_BYTES: String(DEFAULT_MAX_READ_BYTES * 10) },
  });
  assert.equal(result.decision, 'allow');
});

test('multi-file loop / semicolon / comma reads are denied', () => {
  const commands = [
    `foreach ($f in @('a.txt','b.txt','c.txt')) { Get-Content $f -Raw }`,
    'Get-Content a.txt; Get-Content b.txt; Get-Content c.txt',
    'cat a.txt b.txt c.txt',
    'Get-Content a.txt, b.txt, c.txt',
  ];
  for (const command of commands) {
    const result = evaluate(command);
    assert.equal(result.decision, 'deny', command);
    assert.equal(result.code, 'multi-file-read', command);
  }
  const twoFiles = evaluate('Get-Content a.txt; Get-Content b.txt');
  assert.equal(twoFiles.decision, 'allow');
});

test('unbounded Get-ChildItem -Recurse is denied; bounded variants are allowed', () => {
  for (const command of [
    'Get-ChildItem -Recurse',
    'Get-ChildItem -Path . -Recurse -Filter *.mjs',
    'Get-ChildItem -Recurse -Depth 5',
    'dir -Recurse',
  ]) {
    const result = evaluate(command);
    assert.equal(result.decision, 'deny', command);
    assert.equal(result.code, 'recursive-scan', command);
  }
  for (const command of [
    'Get-ChildItem -Recurse -Depth 1',
    'Get-ChildItem -Recurse -Depth 2',
    'Get-ChildItem -Recurse | Select-Object -First 20',
  ]) {
    const result = evaluate(command);
    assert.equal(result.decision, 'allow', command);
  }
});

test('the 5th local read/scan command in the same turn is denied', () => {
  assert.equal(DEFAULT_MAX_READS_PER_TURN, 4);
  const stateDir = makeTempDir();
  const options = { stateDir, session_id: 'sess-budget', turn_id: 'turn-1' };
  for (let index = 1; index <= 4; index += 1) {
    const result = evaluate(`Get-Content "${smallFile}" -TotalCount 1`, options);
    assert.equal(result.decision, 'allow', `read #${index}`);
    assert.equal(result.readCount, index);
  }
  const fifth = evaluate(`Get-Content "${smallFile}" -TotalCount 1`, options);
  assert.equal(fifth.decision, 'deny');
  assert.equal(fifth.code, 'turn-read-limit');
  assert.ok(fifth.reason.includes(GUARD_REASON));

  const otherTurn = evaluate(`Get-Content "${smallFile}" -TotalCount 1`, {
    ...options,
    turn_id: 'turn-2',
  });
  assert.equal(otherTurn.decision, 'allow');
  assert.equal(otherTurn.readCount, 1);

  const otherSession = evaluate(`Get-Content "${smallFile}" -TotalCount 1`, {
    ...options,
    session_id: 'sess-other',
  });
  assert.equal(otherSession.decision, 'allow');
  assert.equal(otherSession.readCount, 1);
});

test('missing session_id isolates by cwd hash and skips aggregation when cwd is also missing', () => {
  const stateFile = path.join(makeTempDir(), 'turn-reads.json');
  const basePayload = {
    hook_event_name: 'PreToolUse',
    turn_id: 'turn-shared',
    tool_name: 'Bash',
    tool_input: { command: 'rg TODO src' },
  };
  const options = { env: {}, stateFile, maxReadsPerTurn: 1 };
  const cwdA = path.join(fixtureDir, 'isolated-a');
  const cwdB = path.join(fixtureDir, 'isolated-b');

  const firstA = evaluatePreToolGuard({ ...basePayload, cwd: cwdA }, options);
  assert.equal(firstA.decision, 'allow');
  assert.equal(firstA.readCount, 1);
  const secondA = evaluatePreToolGuard({ ...basePayload, cwd: cwdA }, options);
  assert.equal(secondA.decision, 'deny');
  assert.equal(secondA.code, 'turn-read-limit');
  const firstB = evaluatePreToolGuard({ ...basePayload, cwd: cwdB }, options);
  assert.equal(firstB.decision, 'allow');
  assert.equal(firstB.readCount, 1);
  const otherTurnA = evaluatePreToolGuard(
    { ...basePayload, cwd: cwdA, turn_id: 'turn-other' },
    options,
  );
  assert.equal(otherTurnA.decision, 'allow');
  assert.equal(otherTurnA.readCount, 1);

  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const keys = Object.keys(state.turns);
  assert.equal(keys.length, 3);
  assert.ok(keys.every((key) => /^cwd:[0-9a-f]{12}::turn-/.test(key)), keys.join(', '));
  assert.equal(keys.some((key) => key.includes('no-session')), false);
  assert.equal(new Set(keys.map((key) => key.split('::')[0])).size, 2);

  const noCwdStateFile = path.join(makeTempDir(), 'no-cwd.json');
  const noCwdOptions = { env: {}, stateFile: noCwdStateFile, maxReadsPerTurn: 0 };
  for (let index = 0; index < 3; index += 1) {
    const result = evaluatePreToolGuard(basePayload, noCwdOptions);
    assert.equal(result.decision, 'allow');
    assert.equal(result.readCount, undefined);
  }
  assert.equal(
    fs.existsSync(noCwdStateFile),
    false,
    'missing session_id and cwd must not write a shared no-session bucket',
  );
});

test('DSH_ECONOMY_MAX_READS_PER_TURN overrides the per-turn budget', () => {
  const stateDir = makeTempDir();
  const options = {
    stateDir,
    session_id: 'sess-env',
    turn_id: 'turn-env',
    env: { DSH_ECONOMY_MAX_READS_PER_TURN: '2' },
  };
  assert.equal(evaluate(`Get-Content "${smallFile}" -TotalCount 1`, options).decision, 'allow');
  assert.equal(evaluate(`Get-Content "${smallFile}" -TotalCount 1`, options).decision, 'allow');
  const third = evaluate(`Get-Content "${smallFile}" -TotalCount 1`, options);
  assert.equal(third.decision, 'deny');
  assert.equal(third.code, 'turn-read-limit');
});

test('concurrent writers to the same state file keep every count with an atomic lock', async () => {
  const stateFile = path.join(makeTempDir(), 'turn-reads.json');
  const guardUrl = pathToFileURL(
    path.join(ROOT, 'clients', 'codex-economy-plugin', 'bin', 'pre-tool-guard.mjs'),
  ).href;
  const sessionId = 'sess-concurrent';
  const turnId = 'turn-concurrent';
  const workers = 5;
  const iterations = 4;
  const script = `
import { evaluatePreToolGuard } from ${JSON.stringify(guardUrl)};
const options = {
  env: { DSH_ECONOMY_MAX_READS_PER_TURN: '100000' },
  stateFile: ${JSON.stringify(stateFile)},
  skipDefaultHealthFile: true,
  healthFile: false,
  discoveryDir: ${JSON.stringify(ISOLATED_DISCOVERY_DIR)},
};
for (let i = 0; i < ${iterations}; i += 1) {
  evaluatePreToolGuard(
    {
      hook_event_name: 'PreToolUse',
      session_id: ${JSON.stringify(sessionId)},
      turn_id: ${JSON.stringify(turnId)},
      cwd: ${JSON.stringify(fixtureDir)},
      tool_name: 'Bash',
      tool_input: { command: 'rg TODO src' },
    },
    options,
  );
}
`;
  const results = await Promise.all(
    Array.from({ length: workers }, () => runGuardWorker(script)),
  );
  for (const { code, stderr } of results) {
    assert.equal(code, 0, stderr);
  }
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.turns[`${sessionId}::${turnId}`].count, workers * iterations);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false, 'lock file must be released');
  assert.deepEqual(
    fs.readdirSync(path.dirname(stateFile)).filter((name) => name.endsWith('.tmp')),
    [],
    'no temp files may remain',
  );
});

test('stale state locks are reclaimed and lock timeout fails open', () => {
  const stateFile = path.join(makeTempDir(), 'turn-reads.json');
  const lockFile = `${stateFile}.lock`;
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-lock',
    turn_id: 'turn-lock',
    cwd: fixtureDir,
    tool_name: 'Bash',
    tool_input: { command: 'rg TODO src' },
  };

  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, createdAt: Date.now() - 60_000 }));
  const first = evaluatePreToolGuard(payload, { env: {}, stateFile });
  assert.equal(first.decision, 'allow');
  assert.equal(first.readCount, 1);
  assert.equal(fs.existsSync(lockFile), false);

  fs.writeFileSync(lockFile, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, old, old);
  const second = evaluatePreToolGuard(payload, { env: {}, stateFile });
  assert.equal(second.decision, 'allow');
  assert.equal(second.readCount, 2);

  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
  const blocked = evaluatePreToolGuard(payload, { env: {}, stateFile, lockTimeoutMs: 30 });
  assert.equal(blocked.decision, 'allow');
  assert.equal(blocked.readCount, undefined);
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(persisted.turns['sess-lock::turn-lock'].count, 2);
  fs.rmSync(lockFile, { force: true });
});

test('small files and bounded slices are allowed', () => {
  for (const command of [
    `Get-Content "${smallFile}"`,
    `Get-Content "${bigFile}" -TotalCount 20`,
    `Get-Content "${bigFile}" -Tail 5`,
    `Get-Content "${bigFile}" | Select-Object -First 5`,
    `Get-Content "${bigFile}" | Select-Object -Skip 10`,
    `head -n 5 "${bigFile}"`,
    `cat "${smallFile}"`,
  ]) {
    const result = evaluate(command);
    assert.equal(result.decision, 'allow', command);
  }
});

test('git status/diff, builds and single scripts are allowed and not counted', () => {
  const stateDir = makeTempDir();
  const options = { stateDir, session_id: 'sess-git', turn_id: 'turn-git' };
  for (let index = 0; index < 6; index += 1) {
    const result = evaluate('git status', options);
    assert.equal(result.decision, 'allow');
  }
  assert.equal(evaluate('git diff --stat', options).decision, 'allow');
  assert.equal(evaluate('python -c "print(1)"', options).decision, 'allow');
  assert.equal(evaluate('node scripts/build.mjs', options).decision, 'allow');

  const read = evaluate(`Get-Content "${smallFile}" -TotalCount 1`, options);
  assert.equal(read.decision, 'allow');
  assert.equal(read.readCount, 1, 'non-read commands must not consume the turn read budget');
});

test('payload field aliases (toolName/input/cmd/script, sessionId/turnId) are accepted', () => {
  const fromAlias = evaluatePreToolGuard(
    {
      toolName: 'exec_command',
      input: { cmd: `Get-Content "${bigFile}"` },
      sessionId: 'sess-alias',
      turnId: 'turn-alias',
      cwd: fixtureDir,
    },
    { env: {}, stateDir: makeTempDir() },
  );
  assert.equal(fromAlias.decision, 'deny');
  assert.equal(fromAlias.code, 'big-file-read');

  const fromScript = evaluatePreToolGuard(
    {
      tool_name: 'shell_command',
      tool_input: { script: `Get-Content "${bigFile}" -Raw` },
      cwd: fixtureDir,
    },
    { env: {}, stateDir: makeTempDir() },
  );
  assert.equal(fromScript.decision, 'deny');
  assert.equal(fromScript.code, 'big-file-read');
});

test('DSH_ECONOMY_GUARD=off bypasses the guard', () => {
  for (const value of ['off', '0', 'false', 'no', 'disabled', 'OFF', ' False ']) {
    assert.equal(isGuardDisabled({ DSH_ECONOMY_GUARD: value }), true, value);
  }
  for (const value of [undefined, '', 'on', 'true', '1']) {
    assert.equal(isGuardDisabled({ DSH_ECONOMY_GUARD: value }), false, String(value));
  }

  const raw = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: `Get-Content "${bigFile}" -Raw` },
    session_id: 'sess-off',
    turn_id: 'turn-off',
    cwd: fixtureDir,
  });
  const bypassed = handleRawInput(raw, {
    env: { DSH_ECONOMY_GUARD: 'off' },
    stateDir: makeTempDir(),
  });
  assert.deepEqual(bypassed.output, {});
  assert.equal(bypassed.result.decision, 'allow');
  assert.equal(bypassed.result.code, 'bypass');

  const evaluated = evaluatePreToolGuard(JSON.parse(raw), {
    env: { DSH_ECONOMY_GUARD: '0' },
    stateDir: makeTempDir(),
  });
  assert.equal(evaluated.decision, 'allow');
  assert.equal(evaluated.code, 'bypass');
});

test('invalid JSON and unexpected input fail open with {}', () => {
  const env = {};
  const inputs = [
    '',
    '   ',
    '{not-json',
    'null',
    '[]',
    '42',
    '"text"',
    '{}',
    JSON.stringify({ tool_name: 'Bash', tool_input: {} }),
  ];
  for (const raw of inputs) {
    const result = handleRawInput(raw, { env, stateDir: makeTempDir() });
    assert.deepEqual(result.output, {}, `raw=${JSON.stringify(raw)}`);
    assert.equal(result.result.decision, 'allow', `raw=${JSON.stringify(raw)}`);
  }

  const denied = handleRawInput(
    JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: `Get-Content "${bigFile}"` },
      cwd: fixtureDir,
    }),
    { env, stateDir: makeTempDir() },
  );
  assert.equal(denied.result.decision, 'deny');
  assert.equal(denied.output.hookSpecificOutput.permissionDecision, 'deny');
});

test('per-segment slice validation blocks concatenated unbounded read bypasses', () => {
  const bypassCommands = [
    `gc "${bigFile}"; gc "${smallFile}" -Head 1`,
    `Get-Content "${bigFile}" && Get-Content "${smallFile}" -TotalCount 1`,
    `Get-Content "${bigFile}" || Get-Content "${smallFile}" -TotalCount 1`,
    `Get-Content "${bigFile}"\nGet-Content "${smallFile}" -TotalCount 1`,
    `type "${bigFile}"; type "${smallFile}" -TotalCount 1`,
  ];
  for (const command of bypassCommands) {
    const result = evaluate(command);
    assert.equal(result.decision, 'deny', command);
    assert.equal(result.code, 'big-file-read', command);
  }
  for (const command of [
    `Get-Content "${bigFile}" | Select-Object -First 20`,
    `cat "${bigFile}" | head -n 5`,
    `type "${bigFile}" | tail -n 5`,
  ]) {
    const result = evaluate(command);
    assert.equal(result.decision, 'allow', command);
  }
});

test('0.180 exec / code_mode_host payloads extract inner shell commands statically', () => {
  const payloads = [
    {
      tool_name: 'exec',
      tool_input: { code: 'await tools.exec_command({ cmd: "Get-Content big.txt" })' },
    },
    {
      tool_name: 'exec',
      tool_input: { input: 'const r = await exec_command({ command: "Get-Content big.txt" })' },
    },
    {
      tool_name: 'exec',
      tool_input: {
        code:
          'await tools.exec_command({ cmd: "git status" }); await tools.exec_command({ cmd: "Get-Content big.txt" })',
      },
    },
  ];
  for (const payload of payloads) {
    const result = evaluatePreToolGuard(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-code-mode',
        turn_id: 'turn-code-mode',
        cwd: fixtureDir,
        ...payload,
      },
      { env: {}, stateDir: makeTempDir() },
    );
    assert.equal(result.decision, 'deny', JSON.stringify(payload));
    assert.equal(result.code, 'big-file-read', JSON.stringify(payload));
  }
});

test('code_mode_host JS extraction handles templates, multiline args and array args', () => {
  const winPath = bigFile.replace(/\\/g, '\\\\');
  const cases = [
    'await tools.exec_command({\n  cmd: `\n    Get-Content "' + winPath + '" -Raw\n  `,\n});',
    'await tools.exec_command({ cmd: `Get-Content "${"big.txt"}" -Raw` });',
    'await tools.exec_command(\n  {\n    cmd:\n      "Get-Content ' + winPath + '",\n  },\n);',
    'await tools.exec_command({ command: ["cat", "' + winPath + '"] });',
    'execFileSync(\n  "cat",\n  [\n    "' + winPath + '",\n  ],\n  { encoding: "utf8" },\n);',
    'await tools.spawnSync(`cat`, [`' + winPath + '`]);',
  ];
  for (const code of cases) {
    const result = evaluatePreToolGuard(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-exec-extract',
        turn_id: 'turn-exec-extract',
        cwd: fixtureDir,
        tool_name: 'exec',
        tool_input: { code },
      },
      { env: {}, stateDir: makeTempDir(), maxReadsPerTurn: 100 },
    );
    assert.equal(result.decision, 'deny', code);
    assert.equal(result.code, 'big-file-read', code);
  }
});

test('shell tool names are accepted case-insensitively and unknown tools fail open', () => {
  for (const tool_name of [
    'Bash',
    'bash',
    'exec_command',
    'EXEC_COMMAND',
    'shell',
    'SHELL',
    'shell_command',
    'Shell_Command',
    'exec',
  ]) {
    const result = evaluatePreToolGuard(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-tool-name',
        turn_id: 'turn-tool-name',
        cwd: fixtureDir,
        tool_name,
        tool_input: { command: `Get-Content "${bigFile}"` },
      },
      { env: {}, stateDir: makeTempDir() },
    );
    assert.equal(result.decision, 'deny', tool_name);
  }
  const unknown = evaluatePreToolGuard(
    {
      tool_name: 'apply_patch',
      tool_input: { command: `Get-Content "${bigFile}"` },
      cwd: fixtureDir,
    },
    { env: {}, stateDir: makeTempDir() },
  );
  assert.equal(unknown.decision, 'allow');
  assert.deepEqual(unknown.hookOutput, {});
});

test('safe commands without max_output_tokens are not flagged', () => {
  const payloads = [
    { tool_name: 'exec_command', tool_input: { cmd: 'git status' } },
    { tool_name: 'shell', tool_input: { command: `Get-Content "${smallFile}" -TotalCount 1` } },
    { tool_name: 'exec', tool_input: { code: 'await tools.exec_command({ cmd: "git status" })' } },
  ];
  for (const payload of payloads) {
    const result = evaluatePreToolGuard(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-no-max-tokens',
        turn_id: 'turn-no-max-tokens',
        cwd: fixtureDir,
        ...payload,
      },
      { env: {}, stateDir: makeTempDir() },
    );
    assert.equal(result.decision, 'allow', JSON.stringify(payload));
    assert.ok(
      result.code === 'allowed' || result.code === 'read-scan-allowed',
      `${JSON.stringify(payload)} -> ${result.code}`,
    );
  }
});

test('dir /s is denied when unbounded and counted when bounded', () => {
  for (const command of ['dir /s', 'dir /s /b', 'dir -Recurse']) {
    const result = evaluate(command);
    assert.equal(result.decision, 'deny', command);
    assert.equal(result.code, 'recursive-scan', command);
  }
  const bounded = evaluate('dir /s /b | Select-Object -First 20');
  assert.equal(bounded.decision, 'allow');
  assert.equal(bounded.readCount, 1);
});

test('rg / grep -r / dir /s count toward the per-turn read/scan budget', () => {
  assert.equal(DEFAULT_MAX_READS_PER_TURN, 4);
  const stateDir = makeTempDir();
  const options = {
    stateDir,
    session_id: 'sess-scan-budget',
    turn_id: 'turn-scan-budget',
  };
  const commands = [
    'rg TODO src',
    'grep -r TODO src',
    'grep -rn TODO src',
    'dir /s /b | Select-Object -First 20',
  ];
  for (let index = 0; index < commands.length; index += 1) {
    const result = evaluate(commands[index], options);
    assert.equal(result.decision, 'allow', commands[index]);
    assert.equal(result.readCount, index + 1, commands[index]);
  }
  const fifth = evaluate('grep -R TODO src', options);
  assert.equal(fifth.decision, 'deny');
  assert.equal(fifth.code, 'turn-read-limit');
});

test('W1-B contract: the plugin package does not auto-mount PreToolUse hooks', () => {
  const pluginDir = path.join(ROOT, 'clients', 'codex-economy-plugin');
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  assert.ok(hooks && hooks.hooks && Array.isArray(hooks.hooks.PreToolUse));
  assert.equal(
    hooks.hooks.PreToolUse.length,
    0,
    'hooks.json PreToolUse must stay empty to avoid double accounting with user-level hooks',
  );

  const plugin = JSON.parse(
    fs.readFileSync(path.join(pluginDir, '.codex-plugin', 'plugin.json'), 'utf8'),
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(plugin, 'hooks'),
    false,
    'plugin.json must not auto-mount hooks',
  );
  assert.equal(Object.prototype.hasOwnProperty.call(plugin, 'mcpServers'), false);
  assert.equal(fs.existsSync(path.join(pluginDir, 'bin', 'audit-rollout.mjs')), true);
  assert.equal(fs.existsSync(path.join(pluginDir, 'bin', 'pre-tool-guard.mjs')), true);
});
