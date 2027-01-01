import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchSharedSettings, resolveSettingsView, resolveSharedProgressRules, previewPresetSwitch, applyPresetSwitch, historyPreviewLimit } from '../dsh-plugin/lib/core/plugin-settings.mjs';
import { buildSettingsPatch, createSettingsClient, normalizeSettingsSnapshot } from '../clients/agy-plugin/ui/src/settings-client.mjs';
import { processPostInvocation } from '../clients/agy-plugin/bin/hook-post-invocation.mjs';
import { handlePreToolUse } from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import { handleReadGuardCli } from '../clients/agy-plugin/bin/read-guard.mjs';
import { usageChanges } from '../clients/agy-plugin/bin/lib/usage-policy.mjs';
import { usageDraft } from '../clients/agy-plugin/ui/src/settings-groups.mjs';
import { readGlobalPreset } from '../clients/agy-plugin/bin/lib/scene-intent.mjs';

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'settings-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'dsh-bridge-settings.json');
  const env = {
    DSH_BRIDGE_DSH_HOME: root, DSH_BRIDGE_AGY_HOME: root, CODEX_HOME: root,
    DSH_BRIDGE_SETTINGS_FILE: file, DSH_BRIDGE_HOOK_STATE: join(root, 'state.json'),
    DSH_BRIDGE_HANDOFF_DIR: join(root, 'handoff'), DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off', DSH_BRIDGE_READ_GUARD_STATE_DIR: join(root, 'guard'),
    DSH_BRIDGE_TOKEN_CURSOR_DIR: join(root, 'cursor'),
  };
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const snapshot = () => read(join(root, 'dsh-bridge-settings.snapshot.json'));
  const ui = (settings = {}) => normalizeSettingsSnapshot({
    ok: true, view: resolveSettingsView(settings, {}, {}), settings, revision: settings.revision ?? 0,
  });
  return { env, file, root, read, snapshot, ui };
}

test('preview enumerates exactly the changed runtime defaults and preserves explicit choices', (t) => {
  const { env, read, file, snapshot } = isolate(t);
  assert.equal(readFileSync(new URL('../dsh-plugin/lib/core/usage-policy.mjs', import.meta.url), 'utf8'),
    readFileSync(new URL('../clients/agy-plugin/bin/lib/usage-policy.mjs', import.meta.url), 'utf8'));
  const manual = {
    'modeBudget.readDedupe': false, 'collabWait.maxWaitMs': 180000, 'modeBudget.softWarnTokens': 71000,
    'modeBudget.maxToolCallsPerTurn': 23, 'modelScene.defaultModel': 'chosen', 'securityPerms.sandboxMode': 'workspace-write',
    'modeBudget.maxRounds': 20, 'modeBudget.rateLimitNudgeAfterCalls': 4, 'tokenUsageMode': 'off',
  };
  const save = patch => assert.equal(patchSharedSettings(patch, { env }).ok, true);
  save({ basePreset: 'balanced', overrides: manual });
  const before = read(file);
  const preview = previewPresetSwitch(before, 'economy', env);
  assert.deepEqual(preview.willChange, ['endpointQuota.agy.historyPreviewChars', 'endpointQuota.codex.historyPreviewChars', 'modeBudget.maxContextTokens']);
  save({ basePreset: 'economy' });
  assert.deepEqual(read(file).overrides, manual);
  assert.equal(snapshot().values.softWarnTokens, 71000);
  assert.equal(snapshot().values.roundLimit, 20);
  assert.equal(snapshot().values.readGuardDedup, false);
  save({ overrides: { 'endpointQuota.agy.mode': 'balanced', 'endpointQuota.codex.mode': 'economy' } });
  const after = read(file);
  assert.deepEqual(previewPresetSwitch(after, 'turbo', env).changes, []);
  assert.equal(historyPreviewLimit(applyPresetSwitch(after, 'turbo'), 'agy', 0, env), 0);
  assert.deepEqual(previewPresetSwitch(after, 'economy', env).willChange, []);
  save({ basePreset: 'turbo', overrides: { 'endpointQuota.agy.mode': 'inherit' }, unsetKeys: ['modeBudget.maxRounds'] });
  assert.equal(snapshot().values.roundLimit, 32);
  assert.equal(snapshot().values.advisoryHeavyIoStreak, 4);
  assert.equal(historyPreviewLimit(read(file), 'codex', 3000, env), 1200);
  assert.equal(readGlobalPreset({}, env), null);
  save({ overrides: { 'modelScene.sceneRouting': 'balanced' } });
  assert.equal(readGlobalPreset({}, env), 'balanced');
});

test('manual handoff and warning thresholds survive conflicting inherited defaults in the preview and hook', (t) => {
  const { env, read, file, snapshot } = isolate(t);
  const hard = 'modeBudget.maxContextTokens';
  const soft = 'modeBudget.softWarnTokens';
  for (const pinnedKeys of [[], [hard]]) {
    const doc = { basePreset: 'balanced', modeBudget: { maxContextTokens: 70000 }, pinnedKeys };
    const preview = previewPresetSwitch(doc, 'turbo', env);
    assert.ok(!preview.willChange.includes(hard));
    assert.deepEqual(preview.changes.find(item => item.key === soft), { key: soft, before: 65000, after: 69999 });
    assert.ok(preview.pinnedKept.every(key => !preview.willChange.includes(key)));
  }
  const save = patch => assert.equal(patchSharedSettings(patch, { env }).ok, true);
  save({ basePreset: 'balanced', overrides: { [hard]: 70000 } });
  save({ basePreset: 'turbo' });
  assert.equal(snapshot().values.hardStopTokens, 70000);
  assert.equal(snapshot().values.softWarnTokens, 69999);
  const check = (limit, extra = {}) => {
    const config = { ...env, ...extra };
    const view = resolveSettingsView(read(file), config, {});
    const field = key => view.fields.find(item => item.key === key);
    assert.equal(field(hard).effectiveValue, limit);
    assert.equal(field(soft).effectiveValue, limit - 1);
    assert.equal(field(soft).savedValue, 69999);
    const out = handlePreToolUse({
      conversationId: 'threshold-' + limit, contextTokens: limit,
      toolCall: { name: 'mcp__dsh-bridge_dsh__dsh_context', args: {} },
    }, config, { bridgeHealth: { reachable: true, readonlyAvailable: true, bootId: 'test' } });
    assert.match(out.reason, /context_hard/);
    assert.equal(out.decision, 'allow');
  };
  check(70000);
  check(60000, { DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS: '60000' });
  save({ overrides: { [soft]: 90000 }, unsetKeys: [hard] });
  save({ basePreset: 'economy' });
  assert.equal(snapshot().values.softWarnTokens, 90000);
  assert.equal(snapshot().values.hardStopTokens, 90001);
});

test('combined draft, explicit app preferences, env and actual saved runtime values agree', (t) => {
  const { env } = isolate(t);
  const settings = { basePreset: 'balanced', overrides: { 'modeBudget.softWarnTokens': 72000 } };
  const locked = { ...env, DSH_BRIDGE_ROUND_LIMIT: '16' };
  const fields = doc => Object.fromEntries(resolveSettingsView(doc, locked, {}).fields.map(f => [f.key, f.effectiveValue]));
  const input = resolveSettingsView(settings, locked, {}).presets.usage;
  const edits = { 'endpointQuota.agy.mode': 'economy' };
  const restore = ['modeBudget.softWarnTokens'];
  const changes = usageChanges(input, 'turbo', edits, restore);
  const preview = usageDraft(input, 'turbo', edits, restore);
  const actual = fields({ basePreset: 'turbo', overrides: edits });
  assert.equal(preview.hidden, false);
  for (const {key, before, after} of changes) {
    assert.ok(preview.html.includes(key));
    if (key.startsWith('modeBudget.')) {
      assert.equal(before, fields(settings)[key]);
      assert.equal(after, actual[key]);
    }
  }
  assert.equal(actual['modeBudget.maxRounds'], 16);
  assert.equal(actual['modeBudget.softWarnTokens'], 40000);
  assert.ok(!preview.html.includes('modeBudget.maxRounds'));
  assert.match(preview.html, /72,000 Token → 40,000 Token/);
  assert.deepEqual(previewPresetSwitch(settings, 'economy', { ...env, DSH_BRIDGE_PRESET: 'turbo' }).changes, []);
});

test('AGY hook uses the selected tool handoff and read advisory thresholds, with no new denial', (t) => {
  const { env, root, file } = isolate(t);
  const run = (id, name, extra = {}) => handlePreToolUse(
    { conversationId: id, toolCall: { name, args: {} } },
    { ...env, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: join(root, 'io.json'), ...extra },
    { bridgeHealth: { reachable: true, readonlyAvailable: true, bootId: 'test' } });
  for (const [mode, rounds, advisory] of [['economy', 12, 2], ['balanced', 20, 4], ['turbo', 32, 5]]) {
    assert.equal(patchSharedSettings({ basePreset: mode }, { env }).ok, true);
    for (let i = 1; i <= advisory; i++) {
      const out = run('io-' + mode, 'read_file');
      assert.notEqual(out.decision, 'deny');
      assert.equal(/level=advisory/.test(out.reason || ''), i === advisory, mode + ' at ' + i);
    }
    const tool = 'mcp__dsh-bridge_dsh__dsh_context';
    const out = run('round-' + mode, tool, { DSH_BRIDGE_TOOL_ROUNDS: String(rounds) });
    assert.match(out.reason, /rounds_hard/);
    assert.equal(out.decision, 'allow');
    assert.doesNotMatch(run('manual-' + mode, tool, {
      DSH_BRIDGE_ROUND_LIMIT: '100', DSH_BRIDGE_TOOL_ROUNDS: String(rounds),
    }).reason, /rounds_hard/);
  }
  writeFileSync(file, JSON.stringify({ revision: 100, basePreset: 'turbo',
    overrides: { 'endpointQuota.agy.mode': 'economy', 'modeBudget.maxRounds': 7 } }));
  assert.match(run('stale', 'mcp__dsh-bridge_dsh__dsh_context', { DSH_BRIDGE_TOOL_ROUNDS: '7' }).reason, /rounds_hard/);
});

test('a panel change sends only edited settings and the host reads the saved progress switch', (t) => {
  const { env, file, read, ui } = isolate(t);
  assert.equal(resolveSharedProgressRules({}), undefined);
  assert.equal(resolveSharedProgressRules({ progressRules: null }), null);
  const previous = { 'modelScene.defaultModel': 'auto', 'endpointQuota.agy.tokenBudget': 1 };
  assert.equal(patchSharedSettings({ progressRules: true, overrides: previous }, { env }).ok, true);
  const apply = (values) => {
    const { action, ...patch } = buildSettingsPatch(ui(read(file)), { values });
    assert.equal(action, 'patch');
    assert.deepEqual(patch.overrides, values);
    assert.equal(patch.pinnedKeys, undefined);
    assert.equal(patchSharedSettings(patch, { env }).ok, true);
  };
  apply({ progressRules: false });
  apply({ 'endpointQuota.agy.mode': 'economy' });
  const doc = read(file);
  assert.equal(resolveSharedProgressRules(doc), false);
  assert.deepEqual(doc.overrides, { ...previous, progressRules: false, 'endpointQuota.agy.mode': 'economy' });
});

test('soft reminders fire once per conversation until context drops, without muting a handoff', (t) => {
  const { env } = isolate(t);
  assert.equal(patchSharedSettings({ overrides: { 'endpointQuota.agy.mode': 'economy' } }, { env }).ok, true);
  const run = (contextTokens, conversationId = 'one', name = 'dsh-bridge_dsh__tri_status') =>
    handlePreToolUse({ conversationId, contextTokens, toolCall: { name, args: {} } }, env);
  // Fast write approvals cannot show advice, so they must not consume a warning.
  assert.deepEqual(run(50000, 'one', 'dsh-bridge_fast__apply_edits'), { decision: 'ask' });
  assert.match(run(50000).reason, /软预警/);
  run(undefined);
  assert.doesNotMatch(run(51000).reason, /软预警/);
  assert.match(run(51000, 'two').reason, /软预警/);
  assert.match(run(81000).reason, /context_hard/);
  assert.doesNotMatch(run(35000).reason, /软预警/);
  assert.match(run(42000).reason, /软预警/);
  assert.doesNotMatch(run(51000, 'two').reason, /软预警/);
  assert.equal(patchSharedSettings({ overrides: { 'endpointQuota.agy.mode': 'balanced' } }, { env }).ok, true);
  assert.match(run(70000).reason, /软预警.*soft>=65000/);
});

test('UI patch reaches all three live hooks and remains below environment overrides', (t) => {
  const { env, file, root, read, snapshot, ui } = isolate(t);
  const values = {
    tokenUsageMode: 'off', 'modeBudget.softWarnTokens': 71000,
    'modeBudget.maxContextTokens': 98000, 'modeBudget.readDedupe': false,
  };
  const { action, ...patch } = buildSettingsPatch(ui(), { values });
  assert.equal(action, 'patch');
  assert.deepEqual(patch.overrides, values);
  const saved = patchSharedSettings(patch, { env: { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'step' } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(snapshot().values, {
    tokenUsageMode: 'off', softWarnTokens: 71000, hardStopTokens: 98000, readGuardDedup: false,
    roundLimit: 20, advisoryHeavyIoStreak: 4,
  });
  const transcriptPath = join(root, 'transcript.jsonl');
  writeFileSync(transcriptPath, [
    { type: 'USER_INPUT', content: 'hello' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 100, output_tokens: 20, tool_calls: [] },
  ].map((event) => JSON.stringify(event)).join('\n'));
  const post = (extra) => processPostInvocation({ transcriptPath, initialNumSteps: 1 }, { ...env, ...extra });
  assert.deepEqual(post(), {});
  assert.ok(post({ DSH_BRIDGE_TOKEN_USAGE_MODE: 'both' }).injectSteps.length);
  const pre = (contextTokens, extra) => handlePreToolUse({
    conversationId: 'settings-watermark', contextTokens,
    toolCall: { name: 'dsh-bridge_dsh__tri_status', args: {} },
  }, { ...env, ...extra }).reason;
  assert.doesNotMatch(pre(70999), /软预警|context_hard/);
  assert.match(pre(71000), /软预警.*soft>=71000.*hard>=98000/);
  assert.match(pre(98000), /context_hard/);
  assert.doesNotMatch(pre(71000, { DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '75000' }), /软预警/);
  const guard = (extra) => handleReadGuardCli({
    conversationId: 'settings-guard', toolCall: { name: 'read_file', args: { Path: transcriptPath } },
  }, { ...env, ...extra }).decision;
  assert.equal(guard(), 'allow');
  assert.equal(guard(), 'allow');
  assert.equal(guard({ DSH_BRIDGE_READ_GUARD_DEDUP: 'on' }), 'allow');
  assert.equal(guard({ DSH_BRIDGE_READ_GUARD_DEDUP: 'on' }), 'deny');

  const { action: switchAction, ...change } = buildSettingsPatch(ui(read(file)), {
    basePreset: 'economy', values: { tokenUsageMode: 'turn' },
  });
  assert.equal(switchAction, 'patch');
  assert.deepEqual(change.overrides, { tokenUsageMode: 'turn' });
  assert.equal(patchSharedSettings(change, { env }).ok, true);
  assert.deepEqual(snapshot().values, {
    tokenUsageMode: 'turn', softWarnTokens: 71000, hardStopTokens: 98000, readGuardDedup: false,
    roundLimit: 12, advisoryHeavyIoStreak: 2,
  });
});

test('nested overrides use fully qualified keys for validation, persistence and deletion', (t) => {
  const { env, read, file, snapshot } = isolate(t);
  const save = (softWarnTokens) => patchSharedSettings({ overrides: { modeBudget: { softWarnTokens } } }, { env });
  assert.equal(save(-1).field, 'modeBudget.softWarnTokens');
  assert.equal(save(71000).ok, true);
  assert.deepEqual(read(file).overrides, { 'modeBudget.softWarnTokens': 71000 });
  assert.equal(snapshot().values.softWarnTokens, 71000);
  assert.equal(save(null).ok, true);
  assert.equal(snapshot().values.softWarnTokens, 65000);
});

test('a damaged, unreadable or incompatible settings file is never replaced', (t) => {
  const { file, env } = isolate(t);
  const write = () => patchSharedSettings({ tokenUsageMode: 'off' }, { env });
  for (const [text, code] of [['{broken', 'INVALID_JSON'], ['[]', 'INVALID_JSON'],
    ['{"schemaVersion":2}', 'UNSUPPORTED_SCHEMA']]) {
    writeFileSync(file, text);
    assert.equal(write().code, code);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  rmSync(file);
  mkdirSync(file);
  assert.equal(write().code, 'UNREADABLE');
});

test('transient lock-open denial retries before committing, permanent denial preserves the document', t => {
  const { env, file, read, snapshot } = isolate(t);
  const actualWrite = fs.writeFileSync;
  let attempts = 0;
  let denied = 2;
  const writer = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (target === file + '.lock') {
      attempts++;
      if (denied-- > 0) throw Object.assign(new Error('lock open denied'), { code: 'EPERM', syscall: 'open' });
    }
    return actualWrite(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const saved = patchSharedSettings({ tokenUsageMode: 'turn' }, { env });
    assert.equal(saved.ok, true, saved.error);
    assert.equal(attempts, 3);
    assert.equal(read(file).revision, 1);
    assert.equal(snapshot().revision, 1);
    denied = Infinity;
    const failed = patchSharedSettings({ tokenUsageMode: 'off' }, { env });
    assert.equal(failed.code, 'WRITE_FAILED');
    assert.equal(failed.preserved, true);
    assert.equal(read(file).tokenUsageMode, 'turn');
    assert.equal(snapshot().revision, 1);
  } finally {
    writer.mock.restore();
    syncBuiltinESMExports();
  }
});

function childPatch(env, patch) {
  const module = new URL('../dsh-plugin/lib/core/plugin-settings.mjs', import.meta.url).href;
  const source = `import { patchSharedSettings } from ${JSON.stringify(module)};
    const result = patchSharedSettings(${JSON.stringify(patch)});
    console.log(JSON.stringify({ ok: result.ok, code: result.code, error: result.error?.message ?? result.error }));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(errors));
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
  });
}

test('independent writer processes preserve updates and arbitrate the same revision', async (t) => {
  const { env, read, file, snapshot } = isolate(t);
  const writes = await Promise.all([1, 2, 3, 4].map((i) => childPatch(env, { ['writer' + i]: i })));
  assert.ok(writes.every((item) => item.ok), JSON.stringify(writes));
  const doc = read(file);
  assert.equal(doc.revision, 4);
  for (let i = 1; i <= 4; i++) assert.equal(doc['writer' + i], i);
  const race = await Promise.all(['turn', 'step'].map((tokenUsageMode) =>
    childPatch(env, { expectedRevision: 4, tokenUsageMode })));
  assert.equal(race.filter((item) => item.ok).length, 1);
  assert.equal(race.filter((item) => item.code === 'REVISION_CONFLICT').length, 1);
  assert.equal(snapshot().revision, 5);
  assert.equal(snapshot().values.tokenUsageMode, read(file).tokenUsageMode);
});

test('failed reload rejects despite a cached view and old MCP actions show recovery guidance', async (t) => {
  const { ui } = isolate(t);
  const client = createSettingsClient({
    initial: ui(),
    callTool: async ({ arguments: args }) => ({
      structuredContent: { ok: false, code: 'INVALID_ACTION', action: args.action },
    }),
  });
  assert.ok(client.getSnapshot().hasView);
  await assert.rejects(client.reload(), { code: 'INVALID_ACTION' });
  for (const result of [await client.fetchCdpStatus(), await client.fetchDispatchModels()]) {
    assert.equal(result.ok, false);
    assert.match(result.message, /旧版 MCP 进程，请重载插件或重启 Antigravity 后重试/);
  }
});
