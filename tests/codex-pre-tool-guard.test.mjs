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
 *   - hooks.json + plugin.json wire the PreToolUse guard.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_MAX_READS_PER_TURN,
  GUARD_REASON,
  evaluatePreToolGuard,
  handleRawInput,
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

test('hooks.json and plugin.json wire the PreToolUse guard', () => {
  const pluginDir = path.join(ROOT, 'clients', 'codex-economy-plugin');
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  const groups = hooks && hooks.hooks && Array.isArray(hooks.hooks.PreToolUse)
    ? hooks.hooks.PreToolUse
    : [];
  const group = groups.find(
    (entry) =>
      entry &&
      typeof entry.matcher === 'string' &&
      ['Bash', 'exec_command', 'shell', 'shell_command'].every((name) =>
        entry.matcher.includes(name),
      ),
  );
  assert.ok(group, 'PreToolUse matcher must cover Bash|exec_command|shell|shell_command');
  const commandHook = (group.hooks || []).find(
    (entry) =>
      entry &&
      entry.type === 'command' &&
      typeof entry.command === 'string' &&
      entry.command.includes('./bin/pre-tool-guard.mjs'),
  );
  assert.ok(commandHook, 'hook command must point to ./bin/pre-tool-guard.mjs');

  const plugin = JSON.parse(
    fs.readFileSync(path.join(pluginDir, '.codex-plugin', 'plugin.json'), 'utf8'),
  );
  assert.equal(plugin.hooks, './hooks.json');
  assert.equal(Object.prototype.hasOwnProperty.call(plugin, 'mcpServers'), false);
  assert.equal(fs.existsSync(path.join(pluginDir, 'bin', 'audit-rollout.mjs')), true);
});
