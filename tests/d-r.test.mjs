/**
 * Batch D（方案 A）Wave 2 - Chunk R acceptance tests.
 *
 * Covers:
 *   1. D-3 scene-intent persistence path isolation, priority, and the
 *      pending -> reserved -> consumed state machine (Pre/Post invocation).
 *   2. Unified wait-budget classification for dsh_wait / dsh_create_session /
 *      codex_wait across Direct / Lazy / Arguments / arguments forms.
 *   3. Zero-second hard guards: Pre writes no waitId/control/deadline state;
 *      Post intercepts before the Codex branch with zero bridge calls.
 *   4. cacheDeadlineAt / callDeadlineAtMs / sliceDeadlineAtMs separation, F5
 *      eviction behavior and the no-1s-tail-fragment rule.
 *   5. Metadata-only Steer signal contract, session/generation isolation,
 *      legacy compatibility, consumption ledger, and watcher abort behavior.
 *   6. PostToolUse Steer fixes: Pre-recorded whole-wait startedAt baseline,
 *      first receipt / shard HTTP / post-shard receipt re-read interrupts,
 *      unified interrupt payload (batch cursors/results and Codex jobId),
 *      and no resume when MCP already returned steer_interrupted.
 *
 * All state lives under os.tmpdir(); the default $HOME is never touched and
 * no child process is spawned.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SCENE_INTENT_DIRNAME,
  bindTurnIntent,
  consumeSceneIntentAfterTurn,
  consumeTurnIntent,
  getEffectiveSceneIntent,
  prepareSceneIntentForTurn,
  readSceneIntentState,
  reserveTurnIntent,
  resolveSceneIntentPaths,
  setSessionScene,
} from '../clients/agy-plugin/bin/lib/scene-intent.mjs';
import {
  WAIT_POLICY_DEFAULTS,
  classifyWaitToolBudget,
  deriveWaitGeneration,
  parseBudgetValue,
  resolveCacheDeadlineInfo,
  resolveCallDeadlineAt,
  resolvePostEffectiveDeadlineAt,
  resolveSliceBudget,
  resolveWaitStartedAt,
  shouldContinueWait,
} from '../clients/agy-plugin/bin/lib/wait-policy.mjs';
import {
  SteerInterruptError,
  clearSteerSignal,
  consumeSteerInterruptSignal,
  createSteerWatcher,
  isSteerInterruptError,
  readSteerInterruptSignal,
  readSteerSignalEntries,
  resolveSteerSignalPath,
  sanitizeSteerSignal,
  writeSteerSignal,
} from '../clients/agy-plugin/bin/lib/steer-signal.mjs';
import {
  handlePreToolUse,
  recordWaitDeadlineState,
} from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import {
  resolveSharedCacheDeadlineInfo,
  runPostToolUse,
} from '../clients/agy-plugin/bin/hook-post-tool-use.mjs';
import { runPreInvocationHook } from '../clients/agy-plugin/bin/hook-pre-invocation.mjs';
import { processPostInvocation } from '../clients/agy-plugin/bin/hook-post-invocation.mjs';

const sandboxes = [];

after(() => {
  for (const sandbox of sandboxes) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
  sandboxes.length = 0;
});

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `d-r-${label}-`));
  sandboxes.push(dir);
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitToolCall(tool, args, key = 'Arguments') {
  return {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: tool,
      [key]: { ...args },
    },
  };
}

function directWaitCall(tool, args) {
  return { name: `mcp_dsh-bridge_dsh_${tool}`, args: { ...args } };
}

/**
 * Isolated environment for every test. DSH_BRIDGE_RUNTIME_DIR and all state
 * paths point inside the sandbox; HOME/USERPROFILE point at a sandbox path so
 * even a fallback can never reach the real home directory.
 */
function makeEnv(dir, extra = {}) {
  const home = path.join(dir, 'fake-home');
  return {
    HOME: home,
    USERPROFILE: home,
    DSH_BRIDGE_SETTINGS_FILE: path.join(dir, 'dsh-bridge-settings.json'),
    DSH_BRIDGE_RUNTIME_DIR: path.join(dir, 'runtime'),
    DSH_BRIDGE_PRODUCT_SCOPE: 'dsh-agy-codex',
    DSH_BRIDGE_WORKSPACE_ROOT: path.join(dir, 'workspace'),
    DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: path.join(dir, 'wait-deadline-state.json'),
    DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer-interrupt.json'),
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    ANTIGRAVITY_CONVERSATION_ID: '',
    ...extra,
  };
}

function sceneOptions(dir, env, conversationId) {
  return {
    env,
    runtimeRoot: env.DSH_BRIDGE_RUNTIME_DIR,
    workspaceRoot: env.DSH_BRIDGE_WORKSPACE_ROOT,
    productScope: env.DSH_BRIDGE_PRODUCT_SCOPE,
    conversationId,
  };
}

/* ------------------------------------------------------------------ *
 * 1. D-3 scene-intent persistence / priority / state machine
 * ------------------------------------------------------------------ */

test('D-3: scene-intent path isolation, priority and pending->reserved->consumed', () => {
  const dir = tempDir('scene');
  const env = makeEnv(dir);
  const settingsFile = env.DSH_BRIDGE_SETTINGS_FILE;
  writeJson(settingsFile, {
    schemaVersion: 1,
    modelScene: { sceneRouting: 'economy' },
    sentinel: 'must-not-be-touched',
  });
  const settingsBefore = fs.readFileSync(settingsFile, 'utf8');
  const options = sceneOptions(dir, env, 'conv-scene-1');

  const resolved = resolveSceneIntentPaths(options);
  assert.equal(resolved.conversationId, 'conv-scene-1');
  assert.match(resolved.workspaceFingerprint, /^[0-9a-f]{16}$/);
  assert.equal(
    resolved.path,
    path.join(
      env.DSH_BRIDGE_RUNTIME_DIR,
      'dsh-agy-codex',
      SCENE_INTENT_DIRNAME,
      resolved.workspaceFingerprint,
      'conv-scene-1.json',
    ),
  );

  // Invalid conversation ids never escape the directory.
  assert.equal(
    resolveSceneIntentPaths({ ...options, conversationId: '../escape' }).path,
    '',
  );

  // Priority: no intent/session scene -> global preset from shared settings.
  const globalOnly = getEffectiveSceneIntent({}, options);
  assert.equal(globalOnly.source, 'global_preset');
  assert.equal(globalOnly.scene, 'economy');

  // Session scene beats the global preset.
  assert.equal(setSessionScene('balanced', options).ok, true);
  assert.equal(getEffectiveSceneIntent({}, options).source, 'session_scene');
  assert.equal(getEffectiveSceneIntent({}, options).scene, 'balanced');

  // A bound turn intent beats the session scene only for its own turnId.
  const bound = bindTurnIntent({ turnId: 'turn-1', scene: 'turbo' }, options);
  assert.equal(bound.ok, true);
  assert.equal(bound.intent.status, 'pending');
  const forTurn1 = getEffectiveSceneIntent({ turnId: 'turn-1' }, options);
  assert.equal(forTurn1.source, 'turn_intent');
  assert.equal(forTurn1.scene, 'turbo');
  assert.equal(forTurn1.status, 'pending');
  const forOtherTurn = getEffectiveSceneIntent({ turnId: 'turn-2' }, options);
  assert.equal(forOtherTurn.source, 'session_scene');

  // PreInvocation reserves the pending intent (pending -> reserved).
  const beforeReserve = readSceneIntentState(options).document.intents[0];
  assert.equal(beforeReserve.status, 'pending');
  const prepared = prepareSceneIntentForTurn(
    { conversationId: 'conv-scene-1', turnId: 'turn-1', workspaceRoot: env.DSH_BRIDGE_WORKSPACE_ROOT },
    env,
    { runtimeRoot: env.DSH_BRIDGE_RUNTIME_DIR },
  );
  assert.equal(prepared.ok, true);
  assert.equal(prepared.source, 'turn_intent');
  assert.equal(prepared.status, 'reserved');
  assert.equal(prepared.reserved.changed, true);
  assert.equal(readSceneIntentState(options).document.intents[0].status, 'reserved');
  // A second reserve is idempotent.
  assert.equal(reserveTurnIntent({ turnId: 'turn-1' }, options).changed, false);

  // PostInvocation consumes the reserved intent (reserved -> consumed).
  const consumed = consumeSceneIntentAfterTurn(
    { conversationId: 'conv-scene-1', turnId: 'turn-1' },
    env,
    { runtimeRoot: env.DSH_BRIDGE_RUNTIME_DIR },
  );
  assert.equal(consumed.ok, true);
  assert.equal(consumed.consumed, true);
  assert.equal(readSceneIntentState(options).document.intents[0].status, 'consumed');

  // Consumed intents no longer override the session scene.
  assert.equal(getEffectiveSceneIntent({ turnId: 'turn-1' }, options).source, 'session_scene');
  assert.equal(getEffectiveSceneIntent({ turnId: 'turn-1' }, options).scene, 'balanced');
  // Consumed cannot replay; pending cannot skip the reserved step.
  assert.equal(consumeTurnIntent({ turnId: 'turn-1' }, options).changed, false);
  bindTurnIntent({ turnId: 'turn-pending', scene: 'custom' }, options);
  const skipped = consumeTurnIntent({ turnId: 'turn-pending' }, options);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.code, 'TURN_INTENT_NOT_RESERVED');

  // Global settings stayed byte-identical and contains no scene-intents state.
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), settingsBefore);

  // Corrupt state is reported but never throws.
  fs.writeFileSync(resolved.path, '{not-json', 'utf8');
  const corrupt = readSceneIntentState(options);
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.code, 'INVALID_JSON');
  const fallback = prepareSceneIntentForTurn(
    { conversationId: 'conv-scene-1', turnId: 'turn-1' },
    env,
    { runtimeRoot: env.DSH_BRIDGE_RUNTIME_DIR },
  );
  assert.equal(fallback.ok, true);
});

test('D-3: PreInvocation/PostInvocation reserve and consume through the real hooks', async () => {
  const dir = tempDir('scene-hooks');
  const env = makeEnv(dir, { ANTIGRAVITY_CONVERSATION_ID: 'conv-hook-1' });
  const options = sceneOptions(dir, env, 'conv-hook-1');
  const bind = bindTurnIntent({ turnId: 'turn-hook-1', scene: 'turbo' }, options);
  assert.equal(bind.ok, true);

  let pollCalls = 0;
  const preOutput = await runPreInvocationHook(
    {
      conversationId: 'conv-hook-1',
      turnId: 'turn-hook-1',
      workspaceRoot: env.DSH_BRIDGE_WORKSPACE_ROOT,
    },
    env,
    {
      runtimeRoot: env.DSH_BRIDGE_RUNTIME_DIR,
      callBridge: async () => {
        pollCalls += 1;
        return { items: [] };
      },
    },
  );
  assert.deepEqual(preOutput, {});
  assert.equal(pollCalls, 1);
  assert.equal(readSceneIntentState(options).document.intents[0].status, 'reserved');

  const postOutput = processPostInvocation(
    {
      conversationId: 'conv-hook-1',
      turnId: 'turn-hook-1',
      transcriptPath: path.join(dir, 'missing-transcript.jsonl'),
    },
    env,
    { runtimeRoot: env.DSH_BRIDGE_RUNTIME_DIR },
  );
  assert.deepEqual(postOutput, {});
  assert.equal(readSceneIntentState(options).document.intents[0].status, 'consumed');
});

/* ------------------------------------------------------------------ *
 * 2. Unified wait-budget classification
 * ------------------------------------------------------------------ */

test('wait-policy: strict absent/empty/zero/negative classification across all forms', () => {
  assert.deepEqual(parseBudgetValue(undefined), { state: 'absent', value: null, raw: undefined });
  assert.equal(parseBudgetValue('').state, 'empty');
  assert.equal(parseBudgetValue('   ').state, 'empty');
  assert.equal(parseBudgetValue(0).state, 'zero');
  assert.equal(parseBudgetValue(-1).state, 'negative');
  assert.equal(parseBudgetValue(30).state, 'positive');
  assert.equal(parseBudgetValue('abc').state, 'invalid');

  // dsh_wait: absent / empty default to 120s and allow continuation.
  for (const call of [
    directWaitCall('dsh_wait', {}),
    waitToolCall('dsh_wait', {}),
    waitToolCall('dsh_wait', {}, 'arguments'),
    waitToolCall('dsh_wait', { timeoutSec: '' }),
    waitToolCall('dsh_wait', { timeoutSec: null }),
    waitToolCall('dsh_wait', { timeoutSec: 'not-a-number' }),
    waitToolCall('dsh_wait', { timeoutSec: 30 }),
    waitToolCall('dsh_wait', { targets: [{ sessionId: 'a' }] }),
  ]) {
    const budget = classifyWaitToolBudget(call);
    assert.equal(budget.shouldContinue, true, JSON.stringify(call));
    assert.equal(budget.tool, 'dsh_wait');
  }
  assert.equal(
    classifyWaitToolBudget(waitToolCall('dsh_wait', {})).effectiveTimeoutSec,
    120,
  );
  assert.equal(
    classifyWaitToolBudget(waitToolCall('dsh_wait', { targets: [{ sessionId: 'a' }] })).kind,
    'batch',
  );

  // dsh_wait: explicit zero / negative forbids continuation.
  for (const value of [0, -1, '-5', '0']) {
    for (const key of ['Arguments', 'arguments']) {
      const budget = classifyWaitToolBudget(waitToolCall('dsh_wait', { timeoutSec: value }, key));
      assert.equal(budget.shouldContinue, false, `${key} timeoutSec=${value}`);
      assert.equal(budget.timeoutState, value < 0 ? 'negative' : 'zero');
      assert.equal(budget.reason, 'explicit_zero_or_negative_timeout');
    }
  }
  assert.equal(
    classifyWaitToolBudget(
      waitToolCall('dsh_wait', { targets: [{ sessionId: 'a' }], timeoutSec: 0 }),
    ).shouldContinue,
    false,
  );

  // dsh_create_session: only waitTimeoutSec > 0 allows continuation.
  for (const value of [undefined, null, '', 0, -1, '0', -0.5]) {
    const budget = classifyWaitToolBudget(
      waitToolCall('dsh_create_session', value === undefined ? {} : { waitTimeoutSec: value }),
    );
    assert.equal(budget.shouldContinue, false, `create waitTimeoutSec=${value}`);
  }
  for (const value of [1, 30, 0.5, '30']) {
    const budget = classifyWaitToolBudget(
      waitToolCall('dsh_create_session', { waitTimeoutSec: value }, 'arguments'),
    );
    assert.equal(budget.shouldContinue, true, `create waitTimeoutSec=${value}`);
    assert.equal(budget.tool, 'dsh_create_session');
  }

  // codex_wait: timeoutMs takes precedence whenever it is an explicit number.
  const codexCases = [
    [{}, true],
    [{ timeoutSec: 210 }, true],
    [{ timeoutMs: 210000 }, true],
    [{ timeoutMs: '' }, true],
    [{ timeoutMs: null, timeoutSec: 210 }, true],
    [{ timeoutMs: '', timeoutSec: 210 }, true],
    [{ timeoutMs: 1000, timeoutSec: 0 }, true],
    [{ timeoutMs: 0, timeoutSec: 210 }, false],
    [{ timeoutMs: 0, timeoutSec: '' }, false],
    [{ timeoutMs: -1, timeoutSec: 210 }, false],
    [{ timeoutMs: '0', timeoutSec: 210 }, false],
    [{ timeoutSec: 0 }, false],
    [{ timeoutSec: -1 }, false],
    [{ timeoutMs: '', timeoutSec: 0 }, false],
    [{ timeoutMs: null, timeoutSec: 0 }, false],
  ];
  for (const [args, expected] of codexCases) {
    for (const key of ['Arguments', 'arguments']) {
      const budget = classifyWaitToolBudget(waitToolCall('codex_wait', args, key));
      assert.equal(budget.shouldContinue, expected, `codex ${JSON.stringify(args)} (${key})`);
    }
  }
  const msWins = classifyWaitToolBudget(
    { args: { timeoutSec: 210, timeoutMs: 1000 } },
    { tool: 'codex_wait', form: 'direct' },
  );
  assert.equal(msWins.tool, 'codex_wait');
  assert.equal(msWins.timeoutSource, 'timeoutMs');
  assert.equal(msWins.shouldContinue, true);

  // Direct + lazy forms are both recognized without an external matcher.
  assert.equal(shouldContinueWait(directWaitCall('dsh_wait', { timeoutSec: 0 })), false);
  assert.equal(shouldContinueWait(waitToolCall('codex_wait', { timeoutMs: 0 })), false);
  assert.equal(shouldContinueWait({ name: 'unrelated', args: {} }), false);
});

test('wait-policy: deadline layers separate cache/call/post/slice and guard the 1s tail', () => {
  const base = 2_000_000;
  const stateEntry = {
    cacheDeadlineAt: base + 270_000,
    callDeadlineAtMs: base + 240_000,
    deadlineAtMs: base + 240_000,
  };
  const info = resolveCacheDeadlineInfo({
    effectiveArgs: { deadlineAtMs: base + 240_000, callDeadlineAtMs: base + 240_000 },
    outerArgs: {},
    stateEntry,
    stateDocumentHasEntries: true,
    opts: {},
    env: {},
    startedAtMs: base,
  });
  assert.equal(info.deadlineAtMs, base + 270_000, 'shared cache deadline wins over the MCP call cap');
  assert.equal(info.callDeadlineAtMs, base + 240_000);
  assert.equal(info.source, 'cache');
  assert.equal(info.fromState, true);

  // No shared cache field: the legacy deadline is still usable.
  const legacy = resolveCacheDeadlineInfo({
    effectiveArgs: { deadlineAtMs: base + 240_000 },
    stateEntry: null,
    stateDocumentHasEntries: false,
    opts: {},
    env: {},
    startedAtMs: base,
  });
  assert.equal(legacy.deadlineAtMs, base + 240_000);
  assert.equal(legacy.source, 'explicit');

  // F5: an existing state document without this waitId never reacquires 270s.
  const evicted = resolveCacheDeadlineInfo({
    effectiveArgs: {},
    stateEntry: null,
    stateDocumentHasEntries: true,
    opts: {},
    env: {},
    startedAtMs: base,
  });
  assert.equal(evicted.deadlineAtMs, null);
  assert.equal(evicted.source, 'missing');

  // Post execution budget = min(cache deadline, Post start + its own budget).
  assert.equal(
    resolvePostEffectiveDeadlineAt({
      cacheDeadlineAt: base + 270_000,
      postStartedAtMs: base,
      deadlineSec: 150,
    }),
    base + 150_000,
  );
  assert.equal(
    resolvePostEffectiveDeadlineAt({
      cacheDeadlineAt: base + 270_000,
      postStartedAtMs: base,
      deadlineSec: 300,
    }),
    base + 270_000,
  );

  // Whole-wait start is read from Pre state, never from the Post launch time.
  assert.equal(resolveWaitStartedAt({ stateEntry: { startedAt: base }, fallbackMs: base + 200_000 }), base);
  assert.equal(
    resolveWaitStartedAt({ effectiveArgs: { startedAt: base + 1 }, fallbackMs: base + 200_000 }),
    base + 1,
  );

  // Slice budget recomputes every HTTP and refuses a sub-1s tail.
  const tail = resolveSliceBudget({
    effectiveDeadlineMs: base + 500,
    nowMs: base,
    marginMs: 0,
    sliceSec: 20,
  });
  assert.equal(tail.feasible, false);
  const ragged = resolveSliceBudget({
    effectiveDeadlineMs: base + 1_500,
    nowMs: base,
    marginMs: 0,
    sliceSec: 20,
  });
  assert.equal(ragged.feasible, true);
  assert.equal(ragged.sliceSec, 1);
  const marginGuard = resolveSliceBudget({
    effectiveDeadlineMs: base + 1_500,
    nowMs: base,
    marginMs: 1_000,
    sliceSec: 20,
  });
  assert.equal(marginGuard.feasible, false, 'usable < 1s must not eat the margin');

  // Helper exports are deterministic.
  assert.equal(resolveCallDeadlineAt(base, base + 270_000, 240_000), base + 240_000);
  assert.equal(
    resolveCallDeadlineAt(base, base + 100_000, 240_000),
    base + 100_000,
  );
  assert.equal(WAIT_POLICY_DEFAULTS.dshWaitDefaultTimeoutSec, 120);
  assert.match(deriveWaitGeneration({ waitId: 'w1', startedAtMs: base }), /^w1#/);
});

/* ------------------------------------------------------------------ *
 * 3. PreToolUse zero-second guards and deadline state
 * ------------------------------------------------------------------ */

test('PreToolUse: zero/negative waits get normal permissions but no waitId/control/deadline state', () => {
  const dir = tempDir('pre-zero');
  const env = makeEnv(dir, {
    DSH_BRIDGE_CACHE_TTL_SEC: '270',
    DSH_BRIDGE_STEER_SIGNAL_FILE: path.join(dir, 'steer-interrupt.json'),
  });
  const statePath = env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE;
  const base = 1_700_000_000_000;
  const deps = {
    now: () => base,
    makeWaitId: () => 'wrc_should_not_exist',
    waitDeadlineStatePath: statePath,
  };

  const zeroWait = handlePreToolUse(
    { toolCall: waitToolCall('dsh_wait', { timeoutSec: 0 }) },
    env,
    deps,
  );
  assert.equal(zeroWait.decision, 'allow');
  assert.equal(zeroWait.overwrite, undefined);
  assert.equal(fs.existsSync(statePath), false, 'zero-second dsh_wait must not write deadline state');

  const negativeBatch = handlePreToolUse(
    { toolCall: waitToolCall('dsh_wait', { timeoutSec: -3, targets: [{ sessionId: 'a' }] }) },
    env,
    deps,
  );
  assert.equal(negativeBatch.decision, 'allow');
  assert.equal(negativeBatch.overwrite, undefined);
  assert.equal(fs.existsSync(statePath), false);

  const zeroCreate = handlePreToolUse(
    { toolCall: waitToolCall('dsh_create_session', { waitTimeoutSec: 0, waitId: 'manual' }) },
    env,
    deps,
  );
  assert.equal(zeroCreate.decision, 'ask');
  assert.equal(zeroCreate.overwrite, undefined);
  assert.equal(fs.existsSync(statePath), false);

  const zeroCodex = handlePreToolUse(
    { conversationId: 'conv-z', toolCall: waitToolCall('codex_wait', { jobId: 'job-z', timeoutMs: 0, timeoutSec: 210 }) },
    env,
    deps,
  );
  assert.equal(zeroCodex.decision, 'allow');
  assert.equal(zeroCodex.overwrite, undefined);
  assert.equal(fs.existsSync(statePath), false);

  // Positive/default budgets still inject waitId + all three deadline layers.
  const positiveWait = handlePreToolUse(
    { conversationId: 'conv-pos', toolCall: waitToolCall('dsh_wait', {}) },
    env,
    deps,
  );
  assert.equal(positiveWait.decision, 'allow');
  assert.equal(positiveWait.overwrite.Arguments.waitId, 'wrc_should_not_exist');
  assert.equal(positiveWait.overwrite.Arguments.deadlineAtMs, base + 240_000);
  const state = readJson(statePath);
  const entry = state.wrc_should_not_exist;
  assert.ok(entry);
  assert.equal(entry.startedAt, base);
  assert.equal(entry.cacheDeadlineAt, base + 270_000);
  assert.equal(entry.callDeadlineAtMs, base + 240_000);
  assert.equal(entry.sliceDeadlineAtMs, base + 240_000);
  assert.equal(entry.deadlineAtMs, base + 240_000);
  assert.equal(entry.generation, `wrc_should_not_exist#${base}`);

  // Positive create_session keeps its host-approval shape while recording state.
  const positiveCreate = handlePreToolUse(
    {
      conversationId: 'conv-create',
      toolCall: waitToolCall('dsh_create_session', { waitTimeoutSec: 30 }),
    },
    env,
    { ...deps, makeWaitId: () => 'wrc_create_ok' },
  );
  assert.equal(positiveCreate.decision, 'ask');
  assert.equal(positiveCreate.overwrite.Arguments.waitId, 'wrc_create_ok');
  assert.ok(readJson(statePath).wrc_create_ok);

  // Positive codex_wait records the codex_wait:<jobId> key and forwards deadline.
  const positiveCodex = handlePreToolUse(
    {
      conversationId: 'conv-codex',
      toolCall: waitToolCall('codex_wait', { jobId: 'job-ok', timeoutSec: 210 }),
    },
    env,
    deps,
  );
  assert.equal(positiveCodex.decision, 'allow');
  assert.ok(readJson(statePath)['codex_wait:job-ok']);
  assert.equal(positiveCodex.overwrite.Arguments.waitId, 'codex_wait:job-ok');
});

/* ------------------------------------------------------------------ *
 * 4. PostToolUse zero-second hard guard (before Codex branch)
 * ------------------------------------------------------------------ */

test('PostToolUse: zero/negative budgets return {} with zero bridge calls even with manual waitId', async () => {
  const dir = tempDir('post-zero');
  const env = makeEnv(dir);
  let calls = 0;
  const callBridge = async () => {
    calls += 1;
    return { ok: true };
  };
  const opts = { env, callBridge, now: () => 1_700_000_000_000 };

  assert.deepEqual(
    await runPostToolUse(
      { toolCall: waitToolCall('dsh_wait', { waitId: 'manual', timeoutSec: 0 }) },
      opts,
    ),
    {},
  );
  assert.equal(calls, 0);

  assert.deepEqual(
    await runPostToolUse(
      {
        toolCall: waitToolCall('dsh_wait', {
          waitId: 'manual',
          timeoutSec: -1,
          targets: [{ sessionId: 'a' }],
        }),
      },
      opts,
    ),
    {},
  );
  assert.equal(calls, 0);

  assert.deepEqual(
    await runPostToolUse(
      { toolCall: waitToolCall('dsh_create_session', { waitId: 'manual', waitTimeoutSec: 0 }) },
      opts,
    ),
    {},
  );
  assert.equal(calls, 0);

  // timeoutMs:0 wins over a positive timeoutSec and is intercepted before Codex.
  assert.deepEqual(
    await runPostToolUse(
      {
        toolCall: waitToolCall('codex_wait', {
          jobId: 'job-zero',
          waitId: 'manual',
          timeoutMs: 0,
          timeoutSec: 210,
        }),
      },
      opts,
    ),
    {},
  );
  assert.equal(calls, 0);

  assert.deepEqual(
    await runPostToolUse(
      { toolCall: waitToolCall('codex_wait', { jobId: 'job-zero-2', timeoutSec: 0 }) },
      opts,
    ),
    {},
  );
  assert.equal(calls, 0);

  // timeoutMs:1000 beats timeoutSec:0, so the Codex path still runs.
  let statusCalls = 0;
  let waitCalls = 0;
  const positiveCalls = [];
  const positiveBridge = async (route) => {
    positiveCalls.push(route);
    if (route === '/bridge/peer/codex/status') {
      statusCalls += 1;
      return { ok: true, waitStatus: 'still_running', taskStatus: 'running' };
    }
    if (route === '/bridge/peer/codex/wait') {
      waitCalls += 1;
      return { ok: true, waitStatus: 'completed', taskStatus: 'completed' };
    }
    throw new Error(`unexpected route ${route}`);
  };
  const positive = await runPostToolUse(
    {
      toolCall: waitToolCall('codex_wait', {
        jobId: 'job-ms-wins',
        timeoutMs: 1000,
        timeoutSec: 0,
      }),
    },
    { env: { ...env, DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1' }, callBridge: positiveBridge, now: () => 1_700_000_000_000 },
  );
  assert.equal(typeof positive.overwriteResult, 'string');
  assert.equal(JSON.parse(positive.overwriteResult).waitStatus, 'completed');
  assert.equal(statusCalls, 1);
  assert.equal(waitCalls, 1);
  assert.ok(positiveCalls.includes('/bridge/peer/codex/wait'));
});

/* ------------------------------------------------------------------ *
 * 5. PostToolUse no-resume on an MCP steer_interrupted result
 * ------------------------------------------------------------------ */

test('PostToolUse: MCP already-returned steer_interrupted never resumes', async () => {
  const dir = tempDir('post-already-steer');
  const env = makeEnv(dir);
  let calls = 0;
  const opts = {
    env,
    now: () => 1_700_000_000_000,
    callBridge: async () => {
      calls += 1;
      return { ok: true };
    },
  };
  const dshResult = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId: 'wrc_already',
        timeoutSec: 120,
        conversationId: 'conv-steer',
      }),
      result: {
        structuredContent: {
          ok: true,
          waitStatus: 'steer_interrupted',
          steerInterrupted: true,
          waitId: 'wrc_already',
        },
      },
    },
    opts,
  );
  assert.deepEqual(dshResult, {});
  assert.equal(calls, 0);

  const codexResult = await runPostToolUse(
    {
      toolCall: waitToolCall('codex_wait', { jobId: 'job-already', timeoutSec: 60 }),
      result: {
        structuredContent: {
          ok: true,
          waitStatus: 'steer_interrupted',
          jobId: 'job-already',
        },
      },
    },
    opts,
  );
  assert.deepEqual(codexResult, {});
  assert.equal(calls, 0);
});

/* ------------------------------------------------------------------ *
 * 6. Shared deadline separation + F5 (Post side)
 * ------------------------------------------------------------------ */

test('PostToolUse: cache deadline is not shortened to the 240s MCP call cap; F5 eviction still stops', () => {
  const dir = tempDir('deadline');
  const env = makeEnv(dir);
  const statePath = env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE;
  const base = 1_800_000_000_000;
  recordWaitDeadlineState(
    'wrc_deadline',
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-deadline',
    },
    env,
    { now: () => base },
  );
  const state = readJson(statePath);
  assert.equal(state.wrc_deadline.callDeadlineAtMs, base + 240_000);
  assert.equal(state.wrc_deadline.cacheDeadlineAt, base + 270_000);

  const config = { defaultCacheTtlSec: 270 };
  const info = resolveSharedCacheDeadlineInfo(
    { deadlineAtMs: base + 240_000, callDeadlineAtMs: base + 240_000 },
    {},
    'wrc_deadline',
    env,
    {},
    config,
    base,
    null,
  );
  assert.equal(info.deadlineAtMs, base + 270_000);
  assert.equal(info.callDeadlineAtMs, base + 240_000);
  assert.equal(info.fromState, true);

  // The state file exists but this waitId was evicted: no new 270s window.
  recordWaitDeadlineState(
    'wrc_other',
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-other',
    },
    env,
    { now: () => base },
  );
  const evicted = resolveSharedCacheDeadlineInfo(
    {},
    {},
    'wrc_missing',
    env,
    {},
    config,
    base,
    null,
  );
  assert.equal(evicted.deadlineAtMs, null);
  assert.equal(evicted.source, 'missing');
});

/* ------------------------------------------------------------------ *
 * 7. Steer signal metadata contract / isolation / watcher
 * ------------------------------------------------------------------ */

test('steer-signal: metadata-only, permissioned, session/generation isolated, legacy compatible', async () => {
  const dir = tempDir('steer-signal');
  const signalFile = path.join(dir, 'steer-interrupt.json');

  const written = writeSteerSignal(
    signalFile,
    {
      sessionId: 'sess-A',
      conversationId: 'conv-A',
      waitId: 'wrc_A',
      generation: 'gen-A1',
      ts: 1_000,
      reason: 'user steered A',
      message: 'TOP-SECRET-USER-TEXT',
      prompt: 'also secret',
      text: 'more secret',
    },
    { now: 1_000 },
  );
  assert.equal(written.ok, true);
  const raw = fs.readFileSync(signalFile, 'utf8');
  assert.equal(raw.includes('TOP-SECRET-USER-TEXT'), false);
  assert.equal(raw.includes('also secret'), false);
  assert.equal(raw.includes('more secret'), false);
  const record = JSON.parse(raw);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.sessionId, 'sess-A');
  assert.equal(record.conversationId, 'conv-A');
  assert.equal(record.waitId, 'wrc_A');
  assert.equal(record.generation, 'gen-A1');
  assert.equal(record.ts, 1_000);
  assert.equal(record.reason, 'user steered A');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(signalFile).mode & 0o777, 0o600);
  }

  const context = { sessionId: 'sess-A', waitId: 'wrc_A', generation: 'gen-A1' };
  assert.equal(readSteerInterruptSignal(signalFile, 1_000, context), true);
  assert.equal(
    readSteerInterruptSignal(signalFile, 1_000, { ...context, sessionId: 'sess-B' }),
    false,
    'session A signal must not interrupt session B',
  );
  assert.equal(
    readSteerInterruptSignal(signalFile, 1_000, { ...context, generation: 'gen-A2' }),
    false,
    'an old wait generation must not be interrupted by a newer signal',
  );
  assert.equal(
    readSteerInterruptSignal(signalFile, 1_000, { ...context, generation: '' }),
    false,
    'a generation-bound signal requires a matching generation',
  );

  assert.equal(consumeSteerInterruptSignal(signalFile, 1_000, context), true);
  assert.equal(consumeSteerInterruptSignal(signalFile, 1_000, context), false);
  const ledger = readJson(`${signalFile}.consumed.json`);
  const ledgerEntry = Object.values(ledger).find((entry) => entry && entry.waitId === 'wrc_A');
  assert.ok(ledgerEntry);
  assert.equal(ledgerEntry.consumed, true);
  assert.equal(ledgerEntry.generation, 'gen-A1');
  assert.equal(ledgerEntry.reason, 'user steered A');

  // A second independent session is appended, not clobbered.
  writeSteerSignal(
    signalFile,
    { sessionId: 'sess-B', conversationId: 'conv-B', waitId: 'wrc_B', generation: 'gen-B1', ts: 2_000 },
    { now: 2_000 },
  );
  const entries = readSteerSignalEntries(signalFile);
  assert.equal(entries.length, 2);
  assert.equal(
    readSteerInterruptSignal(signalFile, 1_000, {
      sessionId: 'sess-B',
      waitId: 'wrc_B',
      generation: 'gen-B1',
    }),
    true,
  );

  // Legacy single-object format remains readable.
  const legacyFile = path.join(dir, 'legacy-steer.json');
  writeJson(legacyFile, {
    timestamp: 1_500,
    scope: 'session',
    conversationId: 'conv-legacy',
    reason: 'legacy',
  });
  assert.equal(
    readSteerInterruptSignal(legacyFile, 1_000, { conversationId: 'conv-legacy' }),
    true,
  );
  assert.equal(
    readSteerInterruptSignal(legacyFile, 1_000, { conversationId: 'conv-other' }),
    false,
  );

  // Sanitizer is an allowlist and drops every user-text field.
  const clean = sanitizeSteerSignal({
    sessionId: 's',
    message: 'secret',
    content: 'secret',
    input: 'secret',
    reason: 'ok',
  });
  assert.equal(clean.message, undefined);
  assert.equal(clean.content, undefined);
  assert.equal(clean.input, undefined);
  assert.equal(clean.reason, 'ok');

  // Independent AbortController watcher.
  const watcher = createSteerWatcher({
    signalPath: signalFile,
    startedAt: 1_000,
    context,
    checkSteerInterrupt: async () => true,
  });
  assert.equal(await watcher.check(), true);
  assert.equal(watcher.signal.aborted, true);
  await assert.rejects(
    watcher.race(new Promise(() => {})),
    (error) => isSteerInterruptError(error) && error instanceof SteerInterruptError,
  );
  watcher.dispose();
  assert.equal(clearSteerSignal(signalFile), true);
  assert.equal(fs.existsSync(signalFile), false);
  assert.equal(resolveSteerSignalPath({ DSH_BRIDGE_STEER_SIGNAL_FILE: signalFile }), signalFile);
});

/* ------------------------------------------------------------------ *
 * 8. PostToolUse Steer fixes
 * ------------------------------------------------------------------ */

test('PostToolUse: Pre-recorded startedAt catches a signal sent in the first 30s at t=210s', async () => {
  const dir = tempDir('steer-baseline');
  const env = makeEnv(dir, {});
  const base = Date.now();
  const waitId = 'wrc_baseline';
  const signalFile = env.DSH_BRIDGE_STEER_SIGNAL_FILE;
  recordWaitDeadlineState(
    waitId,
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-base',
    },
    env,
    { now: () => base },
  );
  writeJson(signalFile, {
    timestamp: base + 30_000,
    scope: 'wait',
    waitId,
    conversationId: 'conv-base',
    reason: 'early steer',
  });

  let calls = 0;
  const callBridge = async (route) => {
    calls += 1;
    if (route === '/bridge/wait/receipt') {
      return {
        ok: true,
        receipt: {
          waitId,
          receiptStatus: 'completed',
          kind: 'wait',
          targetCursors: [],
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  };
  const result = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId,
        sessionId: 'sess-base',
        conversationId: 'conv-base',
        sinceSeq: 7,
      }),
    },
    { env, now: () => base + 210_000, callBridge },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.ok, true);
  assert.equal(payload.waitStatus, 'steer_interrupted');
  assert.equal(payload.reason, 'user_input_steer');
  assert.equal(payload.steerInterrupted, true);
  assert.equal(payload.backgroundRunning, true);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.sessionId, 'sess-base');
  assert.equal(payload.nextSeq, 7, 'the last confirmed request cursor is safe; lastSeq is never guessed');
  assert.equal(payload._hookContinue.stoppedReason, 'user_steer_interrupt');
  assert.equal(calls, 0, 'steer must stop before the first receipt call');

  // The consumed marker prevents replay on the next PostToolUse.
  const replayed = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId,
        sessionId: 'sess-base',
        conversationId: 'conv-base',
        sinceSeq: 7,
      }),
    },
    { env, now: () => base + 210_000, callBridge },
  );
  const replayPayload = replayed.overwriteResult
    ? JSON.parse(replayed.overwriteResult)
    : {};
  assert.notEqual(replayPayload.waitStatus, 'steer_interrupted');
  assert.equal(calls, 1);
});

test('PostToolUse: Steer aborts an in-flight shard HTTP and returns the unified payload', async () => {
  const dir = tempDir('steer-mid-http');
  const env = makeEnv(dir, { DSH_BRIDGE_HOOK_STEER_POLL_MS: '250' });
  const base = Date.now();
  const waitId = 'wrc_mid_http';
  const signalFile = env.DSH_BRIDGE_STEER_SIGNAL_FILE;
  recordWaitDeadlineState(
    waitId,
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-mid',
    },
    env,
    { now: () => base },
  );
  const generation = readJson(env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE)[waitId].generation;

  let receiptCalls = 0;
  let waitCalls = 0;
  let observedSignal = null;
  const receipt = {
    waitId,
    receiptStatus: 'still_running_budget',
    kind: 'wait',
    targetCursors: [{ sessionId: 'sess-mid', running: true, nextSeq: 1 }],
    mergedTargets: [{ sessionId: 'sess-mid', messages: [{ seq: 1, text: 'part-1' }] }],
    latestSnapshot: {
      waitId,
      status: 'running',
      running: true,
      messages: [{ seq: 1, text: 'part-1' }],
    },
  };
  const callBridge = async (route, options) => {
    if (route === '/bridge/wait/receipt') {
      receiptCalls += 1;
      return { ok: true, receipt };
    }
    if (route === '/bridge/wait') {
      waitCalls += 1;
      observedSignal = options && options.signal;
      writeSteerSignal(
        signalFile,
        {
          sessionId: 'conv-mid',
          conversationId: 'conv-mid',
          waitId,
          generation,
          ts: Date.now(),
          reason: 'user_input_steer',
        },
        { now: Date.now() },
      );
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: true, status: 'completed' }), 2_000);
        if (options && options.signal) {
          options.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve({ ok: true, status: 'completed' });
            },
            { once: true },
          );
        }
      });
    }
    throw new Error(`unexpected route ${route}`);
  };

  const started = Date.now();
  const result = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId,
        sessionId: 'sess-mid',
        conversationId: 'conv-mid',
        sinceSeq: 1,
      }),
    },
    { env, now: () => base, callBridge },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `Steer abort must be prompt, took ${elapsed}ms`);
  assert.equal(receiptCalls, 1);
  assert.equal(waitCalls, 1);
  assert.ok(observedSignal, 'the abort signal must be forwarded to callBridge');
  assert.equal(observedSignal.aborted, true);

  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.ok, true);
  assert.equal(payload.waitStatus, 'steer_interrupted');
  assert.equal(payload.reason, 'user_input_steer');
  assert.equal(payload.steerInterrupted, true);
  assert.equal(payload.backgroundRunning, true);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.sessionId, 'sess-mid');
  assert.equal(payload.nextSeq, 1);
  assert.equal(payload._hookContinue.stoppedReason, 'user_steer_interrupt');
  assert.equal(payload._hookContinue.hookContinued, false);
});

test('PostToolUse: Steer stops during the post-shard receipt re-read and keeps received messages', async () => {
  const dir = tempDir('steer-receipt');
  const env = makeEnv(dir, { DSH_BRIDGE_HOOK_STEER_POLL_MS: '250' });
  const base = Date.now();
  const waitId = 'wrc_receipt_steer';
  const signalFile = env.DSH_BRIDGE_STEER_SIGNAL_FILE;
  recordWaitDeadlineState(
    waitId,
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-receipt',
    },
    env,
    { now: () => base },
  );
  const generation = readJson(env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE)[waitId].generation;

  let receiptCalls = 0;
  let waitCalls = 0;
  const callBridge = async (route, options) => {
    if (route === '/bridge/wait/receipt') {
      receiptCalls += 1;
      if (receiptCalls === 1) {
        return {
          ok: true,
          receipt: {
            waitId,
            receiptStatus: 'still_running_budget',
            kind: 'wait',
            targetCursors: [{ sessionId: 'sess-receipt', running: true, nextSeq: 1 }],
            mergedTargets: [
              { sessionId: 'sess-receipt', messages: [{ seq: 1, text: 'one' }] },
            ],
            latestSnapshot: {
              waitId,
              status: 'running',
              running: true,
              messages: [{ seq: 1, text: 'one' }],
            },
          },
        };
      }
      writeSteerSignal(
        signalFile,
        {
          sessionId: 'conv-receipt',
          conversationId: 'conv-receipt',
          waitId,
          generation,
          ts: Date.now(),
          reason: 'user_input_steer',
        },
        { now: Date.now() },
      );
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false }), 2_000);
        if (options && options.signal) {
          options.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve({ ok: false });
            },
            { once: true },
          );
        }
      });
    }
    if (route === '/bridge/wait') {
      waitCalls += 1;
      return {
        ok: true,
        status: 'still_running',
        running: true,
        receiptStatus: 'still_running_budget',
        targetCursors: [{ sessionId: 'sess-receipt', running: true, nextSeq: 2 }],
        messages: [{ seq: 2, text: 'two' }],
      };
    }
    throw new Error(`unexpected route ${route}`);
  };

  const started = Date.now();
  const result = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId,
        sessionId: 'sess-receipt',
        conversationId: 'conv-receipt',
        sinceSeq: 1,
      }),
    },
    { env, now: () => base, callBridge },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `receipt re-read abort must be prompt, took ${elapsed}ms`);
  assert.equal(waitCalls, 1);
  assert.equal(receiptCalls, 2);
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitStatus, 'steer_interrupted');
  assert.equal(payload.reason, 'user_input_steer');
  assert.equal(payload.steerInterrupted, true);
  assert.equal(payload.backgroundRunning, true);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.sessionId, 'sess-receipt');
  assert.equal(payload.nextSeq, 2, 'confirmed cursor from the last successful shard');
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
  assert.equal(payload._hookContinue.stoppedReason, 'user_steer_interrupt');
  assert.equal(payload._hookContinue.hookContinued, true);
});

test('PostToolUse: batch Steer payload keeps targetCursors and completed results', async () => {
  const dir = tempDir('steer-batch');
  const env = makeEnv(dir);
  const base = Date.now();
  const waitId = 'wrc_batch';
  const signalFile = env.DSH_BRIDGE_STEER_SIGNAL_FILE;
  recordWaitDeadlineState(
    waitId,
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-batch',
    },
    env,
    { now: () => base },
  );
  writeJson(signalFile, {
    timestamp: base + 1,
    scope: 'wait',
    waitId,
    conversationId: 'conv-batch',
    reason: 'batch steer',
  });

  let calls = 0;
  const result = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId,
        conversationId: 'conv-batch',
        targets: [
          { sessionId: 'sess-a', sinceSeq: 1 },
          { sessionId: 'sess-b', sinceSeq: 2 },
        ],
      }),
      result: {
        structuredContent: {
          ok: true,
          sessionId: 'sess-a',
          results: [
            { sessionId: 'sess-a', status: 'completed', replyReceived: true, messages: [{ seq: 3, text: 'done-a' }] },
            { sessionId: 'sess-b', status: 'still_running', running: true },
          ],
          targetCursors: [
            { sessionId: 'sess-a', running: false, replyReceived: true, nextSeq: 3 },
            { sessionId: 'sess-b', running: true, nextSeq: 2 },
          ],
        },
      },
    },
    {
      env,
      now: () => base + 1_000,
      callBridge: async () => {
        calls += 1;
        return { ok: true };
      },
    },
  );
  assert.equal(calls, 0);
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitStatus, 'steer_interrupted');
  assert.equal(payload.reason, 'user_input_steer');
  assert.equal(payload.steerInterrupted, true);
  assert.equal(payload.backgroundRunning, true);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.sessionId, 'sess-a');
  assert.ok(Array.isArray(payload.targetCursors));
  assert.equal(payload.targetCursors.length, 2);
  assert.ok(Array.isArray(payload.results));
  assert.equal(payload.results.length, 2);
  assert.equal(payload.results[0].status, 'completed');
  assert.equal(payload._hookContinue.stoppedReason, 'user_steer_interrupt');
});

test('PostToolUse: codex_wait Steer uses Pre startedAt and keeps jobId in the unified payload', async () => {
  const dir = tempDir('steer-codex');
  const env = makeEnv(dir);
  const base = Date.now();
  const signalFile = env.DSH_BRIDGE_STEER_SIGNAL_FILE;
  recordWaitDeadlineState(
    'codex_wait:job-codex-r',
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'codex_wait',
      conversationId: 'conv-codex',
    },
    env,
    { now: () => base },
  );
  writeJson(signalFile, {
    timestamp: base + 30_000,
    scope: 'session',
    conversationId: 'conv-codex',
    reason: 'early codex steer',
  });

  let calls = 0;
  const result = await runPostToolUse(
    {
      toolCall: waitToolCall('codex_wait', {
        jobId: 'job-codex-r',
        timeoutSec: 210,
        conversationId: 'conv-codex',
      }),
      result: {
        structuredContent: {
          ok: true,
          waitStatus: 'timeout',
          taskStatus: 'running',
          jobId: 'job-codex-r',
        },
      },
    },
    {
      env,
      now: () => base + 210_000,
      callBridge: async () => {
        calls += 1;
        return { ok: true };
      },
    },
  );
  assert.equal(calls, 0, 'Steer must stop before the Codex status query');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitStatus, 'steer_interrupted');
  assert.equal(payload.reason, 'user_input_steer');
  assert.equal(payload.steerInterrupted, true);
  assert.equal(payload.backgroundRunning, true);
  assert.equal(payload.jobId, 'job-codex-r');
  assert.equal(payload.waitId, 'codex_wait:job-codex-r');
  assert.equal(payload.sessionId, 'conv-codex');
  assert.equal(payload._hookContinue.stoppedReason, 'user_steer_interrupt');
});

/* ------------------------------------------------------------------ *
 * 9. PostToolUse: no 1-second tail fragment eats the margin
 * ------------------------------------------------------------------ */

test('PostToolUse: a sub-1s remaining budget stops instead of issuing a 1s HTTP fragment', async () => {
  const dir = tempDir('tail-fragment');
  const env = makeEnv(dir, {
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '10',
    DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '0',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '20',
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1',
  });
  const base = Date.now();
  const waitId = 'wrc_tail';
  recordWaitDeadlineState(
    waitId,
    {
      cacheDeadlineAt: base + 270_000,
      startedAt: base,
      toolName: 'dsh_wait',
      conversationId: 'conv-tail',
    },
    env,
    { now: () => base },
  );
  let clock = base;
  let receiptCalls = 0;
  let waitCalls = 0;
  const result = await runPostToolUse(
    {
      toolCall: waitToolCall('dsh_wait', {
        waitId,
        sessionId: 'sess-tail',
        conversationId: 'conv-tail',
        sinceSeq: 1,
      }),
    },
    {
      env,
      now: () => clock,
      callBridge: async (route) => {
        if (route === '/bridge/wait/receipt') {
          receiptCalls += 1;
          // Advance to 9.5s after Post started: only 0.5s of the 10s own
          // budget remains, below the 1s minimum slice.
          clock = base + 9_500;
          return {
            ok: true,
            receipt: {
              waitId,
              receiptStatus: 'still_running_budget',
              kind: 'wait',
              targetCursors: [{ sessionId: 'sess-tail', running: true, nextSeq: 1 }],
              latestSnapshot: { waitId, status: 'running', running: true, messages: [] },
            },
          };
        }
        if (route === '/bridge/wait') {
          waitCalls += 1;
          return { ok: true, status: 'completed' };
        }
        throw new Error(`unexpected route ${route}`);
      },
    },
  );
  assert.deepEqual(result, {});
  assert.equal(receiptCalls, 1);
  assert.equal(waitCalls, 0, 'must not issue a 1s tail fragment that intrudes the margin');
});
