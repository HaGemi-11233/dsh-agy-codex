/**
 * Chunk 1 tri-merge acceptance tests: AGY client hooks hardening, circuit
 * breaker, Backlog-1 token usage visualization, and read-guard double bypass.
 *
 * Pure in-process tests (no child_process / spawn) so they can run in the
 * workspace-write sandbox with:
 *   node --test --test-isolation=none tests/tri-merge-hooks-token.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildPostInvocationMarkdown,
  computeTokenMetrics,
  extractInvocationUsage,
  formatCompactTokens,
  formatUsageMarkdown,
  normalizeTokenMode,
  renderHitIndicator,
  renderMiniBar,
} from '../clients/agy-plugin/bin/lib/token-usage-format.mjs';
import { processPostInvocation } from '../clients/agy-plugin/bin/hook-post-invocation.mjs';
import {
  evaluateForwardCircuitBreaker,
  evaluateReverseCircuitBreaker,
  observeCircuitBreaker,
  readCircuitBreakerConfig,
} from '../clients/agy-plugin/bin/lib/circuit-breaker.mjs';
import {
  evaluateReadFileGuard,
  getReadGuardMaxBytes,
  getReadGuardRangedMaxBytes,
  handleReadGuardCli,
  hashFilePath,
  isReadGuardDedupEnabled,
  isReadGuardEnabled,
  summarizeReadGuardMetrics,
} from '../clients/agy-plugin/bin/read-guard.mjs';
import {
  buildWaitIdOverwrite,
  handlePreToolUse,
  matchCreateSessionWaitTool,
} from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CLIENT_ROOT = path.join(REPO_ROOT, 'clients', 'agy-plugin');

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Never consult the real ~/.dsh health/discovery files during circuit tests. */
const ISOLATED_CIRCUIT_DEPS = Object.freeze({
  healthFile: false,
  bridgeHealthFile: false,
  skipDefaultHealthFile: true,
  skipDefaultDiscovery: true,
});

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tri-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMemoryStateStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value);
    },
  };
}

function planner(overrides = {}) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: 1,
    cache_read_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    tool_calls: [],
    ...overrides,
  };
}

function userInput(content = 'hi') {
  return { type: 'USER_INPUT', content };
}

function transcriptText(events) {
  return events.map((event) => (
    typeof event === 'string' ? event : JSON.stringify(event)
  )).join('\n');
}

function approx(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

const P1 = planner({
  step_index: 1,
  cache_read_tokens: 1000,
  input_tokens: 100,
  output_tokens: 20,
  tool_calls: [{ name: 'read_file' }],
});
const P2 = planner({
  step_index: 2,
  cache_read_tokens: 3000,
  input_tokens: 200,
  output_tokens: 80,
  tool_calls: [],
});

const MULTI_STEP_FINAL_TEXT = transcriptText([
  userInput(),
  P1,
  { type: 'TOOL_RESULT', result: 'ok' },
  'not-json-line{{{',
  P2,
]);
const NON_FINAL_TEXT = transcriptText([userInput(), P1]);
const SINGLE_FINAL_TEXT = transcriptText([userInput(), P2]);

const P1_TEXT = { ...P1, content: '我先读取文件。' };
const P2_TEXT = { ...P2, content: '这是最终答复正文。' };
const NON_FINAL_TEXT_WITH_CONTENT = transcriptText([userInput(), P1_TEXT]);
const SINGLE_FINAL_TEXT_WITH_CONTENT = transcriptText([userInput(), P2_TEXT]);
const MULTI_FINAL_TEXT_WITH_CONTENT = transcriptText([userInput(), P1_TEXT, P2_TEXT]);

const P1_STEP_LINE = '🟢 模型调用 · 缓存 `1.0k` · 新输入 `100` · 输出 `20` · 命中 `90.9%`';
const P2_STEP_LINE = '🟢 模型调用 · 缓存 `3.0k` · 新输入 `200` · 输出 `80` · 命中 `93.8%`';
const SINGLE_TURN_LINE = '🟢 本轮模型调用 · 缓存 `3.0k` · 新输入 `200` · 输出 `80` · 命中 `93.8%`';
const MULTI_TURN_LINE = '🟢 本轮汇总（2步） · 缓存 `4.0k` · 新输入 `300` · 输出 `100` · 命中 `93.0%`';

/* ------------------------------------------------------------------ *
 * 1. token-usage-format
 * ------------------------------------------------------------------ */

test('token-usage-format: normalizeTokenMode, compact tokens, metrics and indicators', () => {
  assert.equal(normalizeTokenMode(undefined), 'both');
  assert.equal(normalizeTokenMode(' BOTH '), 'both');
  assert.equal(normalizeTokenMode('step'), 'step');
  assert.equal(normalizeTokenMode('off'), 'off');
  for (const alias of ['0', 'false', 'no', 'disabled']) {
    assert.equal(normalizeTokenMode(alias), 'off');
  }
  assert.equal(normalizeTokenMode('unknown'), 'both');

  assert.equal(formatCompactTokens(856), '856');
  assert.equal(formatCompactTokens(1200), '1.2k');
  assert.equal(formatCompactTokens(1250000), '1.25M');
  assert.equal(formatCompactTokens(-42), '0');
  assert.equal(formatCompactTokens(Number.NaN), '0');

  const metrics = computeTokenMetrics({
    inputTokens: 1200,
    cacheReadTokens: 42100,
    outputTokens: 856,
  });
  assert.equal(metrics.cacheReadTokens, 42100);
  assert.equal(metrics.newInputTokens, 1200);
  assert.equal(metrics.outputTokens, 856);
  assert.equal(metrics.totalInputTokens, 43300);
  approx(metrics.hitRatePct, (42100 / 43300) * 100);

  const cold = computeTokenMetrics({ inputTokens: 5000, cacheReadTokens: 0, outputTokens: 100 });
  assert.equal(cold.hitRatePct, 0);

  assert.equal(renderHitIndicator(97.2, 43300), '🟢');
  assert.equal(renderHitIndicator(79.9, 100), '🟡');
  assert.equal(renderHitIndicator(49.9, 100), '🔴');
  assert.equal(renderHitIndicator(0, 0), '⚪');
  assert.equal(renderMiniBar(50), '█████░░░░░');
  assert.equal(renderMiniBar(50, 4), '██░░');
});

test('token-usage-format: markdown lines and low cache-hit warning', () => {
  const single = formatUsageMarkdown({
    label: '模型调用',
    metrics: computeTokenMetrics({ inputTokens: 1200, cacheReadTokens: 42100, outputTokens: 856 }),
  });
  assert.equal(
    single,
    '🟢 模型调用 · 缓存 `42.1k` · 新输入 `1.2k` · 输出 `856` · 命中 `97.2%`',
  );

  const turn = formatUsageMarkdown({
    label: '本轮汇总',
    metrics: computeTokenMetrics({ inputTokens: 18200, cacheReadTokens: 152400, outputTokens: 4500 }),
    stepCount: 4,
  });
  assert.equal(
    turn,
    '🟢 本轮汇总（4步） · 缓存 `152.4k` · 新输入 `18.2k` · 输出 `4.5k` · 命中 `89.3%`',
  );

  const low = formatUsageMarkdown({
    label: '模型调用',
    metrics: computeTokenMetrics({ inputTokens: 9000, cacheReadTokens: 1000, outputTokens: 200 }),
  });
  assert.equal(
    low,
    '🔴 模型调用 · 缓存 `1.0k` · 新输入 `9.0k` · 输出 `200` · 命中 `10.0%` · ⚠ 缓存低命中',
  );

  const zero = formatUsageMarkdown({ label: '模型调用', metrics: computeTokenMetrics({}) });
  assert.equal(zero.includes('⚠'), false);
});

test('token-usage-format: extractInvocationUsage and buildPostInvocationMarkdown modes', () => {
  const usage = extractInvocationUsage(MULTI_STEP_FINAL_TEXT, 2);
  assert.equal(usage.hasNewStep, true);
  assert.equal(usage.isFinalStep, true);
  assert.equal(usage.turnStepCount, 2);
  assert.equal(usage.stepMetrics.totalInputTokens, 3200);
  assert.equal(usage.turnMetrics.totalInputTokens, 4300);

  const nonFinal = extractInvocationUsage(NON_FINAL_TEXT, 1);
  assert.equal(nonFinal.hasNewStep, true);
  assert.equal(nonFinal.isFinalStep, false);
  assert.equal(usage.hasTextOutput, false);
  assert.equal(nonFinal.hasTextOutput, false);

  const noNewStep = extractInvocationUsage(MULTI_STEP_FINAL_TEXT, 3);
  assert.equal(noNewStep.hasNewStep, false);
  assert.equal(noNewStep.stepPlanner, null);
  assert.equal(noNewStep.hasTextOutput, false);

  // Pure thinking/tool steps without visible text: no injection or separator.
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: NON_FINAL_TEXT, initialNumSteps: 1, mode: 'both' }),
    '',
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: NON_FINAL_TEXT, initialNumSteps: 1 }),
    '',
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: SINGLE_FINAL_TEXT, initialNumSteps: 2, mode: 'both' }),
    SINGLE_TURN_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: MULTI_STEP_FINAL_TEXT, initialNumSteps: 2, mode: 'both' }),
    `${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: MULTI_STEP_FINAL_TEXT, initialNumSteps: 2 }),
    `${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: NON_FINAL_TEXT, initialNumSteps: 1, mode: 'turn' }),
    '',
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: MULTI_STEP_FINAL_TEXT, initialNumSteps: 2, mode: 'turn' }),
    MULTI_TURN_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: NON_FINAL_TEXT, initialNumSteps: 1, mode: 'step' }),
    P1_STEP_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: MULTI_STEP_FINAL_TEXT, initialNumSteps: 2, mode: 'step' }),
    P2_STEP_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: MULTI_STEP_FINAL_TEXT, initialNumSteps: 2, mode: 'off' }),
    '',
  );
});

test('token-usage-format: visible text steps get heart-guard injection and separator', () => {
  assert.equal(extractInvocationUsage(NON_FINAL_TEXT_WITH_CONTENT, 1).hasTextOutput, true);
  assert.equal(extractInvocationUsage(MULTI_FINAL_TEXT_WITH_CONTENT, 2).hasTextOutput, true);
  assert.equal(extractInvocationUsage(SINGLE_FINAL_TEXT_WITH_CONTENT, 2).hasTextOutput, true);

  // both (heart-guard flow): non-final injected only with visible text;
  // final summary always injected, with `---\n` only when final has text.
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 1,
      mode: 'both',
    }),
    `---\n${P1_STEP_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: SINGLE_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 2,
      mode: 'both',
    }),
    `---\n${SINGLE_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 2,
      mode: 'both',
    }),
    `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: MULTI_FINAL_TEXT_WITH_CONTENT, initialNumSteps: 2 }),
    `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );

  // step / turn modes follow the same separator rule.
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 2,
      mode: 'step',
    }),
    `---\n${P2_STEP_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 1,
      mode: 'step',
    }),
    `---\n${P1_STEP_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    `---\n${MULTI_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT_WITH_CONTENT,
      initialNumSteps: 1,
      mode: 'turn',
    }),
    '',
  );

  // Whitespace-only strings and array items are not visible output.
  const blankContent = transcriptText([
    userInput(),
    planner({ step_index: 1, content: '   ', tool_calls: [{ name: 'read_file' }] }),
  ]);
  assert.equal(extractInvocationUsage(blankContent, 1).hasTextOutput, false);
  assert.equal(
    buildPostInvocationMarkdown({ transcriptText: blankContent, initialNumSteps: 1, mode: 'both' }),
    '',
  );
  const arrayItems = transcriptText([
    userInput(),
    planner({ step_index: 1, content: ['  ', { text: '正文' }], tool_calls: [{ name: 'run_command' }] }),
  ]);
  assert.equal(extractInvocationUsage(arrayItems, 1).hasTextOutput, true);
  const arrayContentField = transcriptText([
    userInput(),
    planner({ step_index: 1, content: [{ content: '数组正文' }], tool_calls: [{ name: 'run_command' }] }),
  ]);
  assert.equal(extractInvocationUsage(arrayContentField, 1).hasTextOutput, true);
  const blankArrayItem = transcriptText([
    userInput(),
    planner({ step_index: 1, content: ['   ', { text: '  ', content: '' }] }),
  ]);
  assert.equal(extractInvocationUsage(blankArrayItem, 1).hasTextOutput, false);
  const messageFallback = transcriptText([
    userInput(),
    planner({ step_index: 1, message: 'message 正文' }),
  ]);
  assert.equal(extractInvocationUsage(messageFallback, 1).hasTextOutput, true);
});

/* ------------------------------------------------------------------ *
 * 2. hook-post-invocation
 * ------------------------------------------------------------------ */

test('hook-post-invocation: strict payload, env modes, off aliases and fail-open', (t) => {
  const dir = makeTempDir(t);
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, MULTI_STEP_FINAL_TEXT, 'utf8');

  assert.deepEqual(
    processPostInvocation(
      { transcriptPath, initialNumSteps: 2 },
      { DSH_BRIDGE_TOKEN_USAGE_MODE: 'both' },
    ),
    {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: `${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
            },
          },
        },
      ],
      terminationBehavior: '',
    },
  );

  assert.deepEqual(
    processPostInvocation({ transcriptPath, initialNumSteps: 2 }, {}),
    {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: `${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
            },
          },
        },
      ],
      terminationBehavior: '',
    },
  );

  for (const mode of ['off', '0', 'false', 'no', 'disabled']) {
    assert.deepEqual(
      processPostInvocation(
        { transcriptPath, initialNumSteps: 2 },
        { DSH_BRIDGE_TOKEN_USAGE_MODE: mode },
      ),
      {},
    );
  }

  assert.deepEqual(
    processPostInvocation({ transcriptPath, initialNumSteps: 3 }, {}),
    {},
  );
  assert.deepEqual(
    processPostInvocation({ transcriptPath: path.join(dir, 'missing.jsonl'), initialNumSteps: 2 }, {}),
    {},
  );
  assert.deepEqual(processPostInvocation(null, {}), {});
});

/* ------------------------------------------------------------------ *
 * 3. circuit-breaker + pre-tool-use integration
 * ------------------------------------------------------------------ */

test('circuit-breaker: forward 5-level progression, enforce deny, delegation reset', () => {
  const cfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' });
  assert.equal(cfg.mode, 'observe');
  const state = { heavyIoStreak: 0 };
  const heavy = { name: 'read_file', args: { Path: '/virtual/a.txt' } };
  const expectedLevels = [
    'normal',
    'normal',
    'normal',
    'advisory',
    'advisory',
    'throttle',
    'throttle',
    'recommend_delegate',
    'recommend_delegate',
    'recommend_delegate',
    'recommend_delegate',
    'trip_budget',
  ];
  for (let i = 0; i < expectedLevels.length; i += 1) {
    const result = evaluateForwardCircuitBreaker(state, heavy, cfg);
    assert.equal(result.level, expectedLevels[i], `call ${i + 1}`);
    assert.equal(result.triggered, expectedLevels[i] !== 'normal');
    assert.equal(result.action, expectedLevels[i] === 'normal' ? 'allow' : 'warn');
  }
  assert.equal(state.heavyIoStreak, 12);

  const delegated = evaluateForwardCircuitBreaker(
    state,
    {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-bridge_dsh',
        ToolName: 'dsh_exec',
        Arguments: {},
      },
    },
    cfg,
  );
  assert.equal(delegated.level, 'normal');
  assert.equal(state.heavyIoStreak, 0);

  const enforceCfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' });
  const enforceState = {};
  let last;
  for (let i = 0; i < 12; i += 1) {
    last = evaluateForwardCircuitBreaker(
      enforceState,
      { name: 'run_command', args: { Command: 'ls' } },
      enforceCfg,
    );
    if (i < 11) assert.notEqual(last.action, 'deny');
  }
  assert.equal(last.level, 'trip_budget');
  assert.equal(last.action, 'deny');
});

test('circuit-breaker: reverse tiny-edit detection, forceDelegate and persistent observe', (t) => {
  const dir = makeTempDir(t);
  const observeCfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' });
  const enforceCfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' });
  const tinyCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_create_session',
      Arguments: {
        cwd: '/virtual/repo',
        title: 'tiny fix',
        prompt: '把配置里的默认常量改成 42（单行改动）',
      },
    },
  };

  const observe = evaluateReverseCircuitBreaker(tinyCall, observeCfg);
  assert.equal(observe.overDelegation, true);
  assert.equal(observe.action, 'warn');
  assert.ok(observe.signals.includes('prompt_tiny_edit'));

  const enforce = evaluateReverseCircuitBreaker(tinyCall, enforceCfg);
  assert.equal(enforce.overDelegation, true);
  assert.equal(enforce.action, 'deny');

  const forced = evaluateReverseCircuitBreaker(
    {
      name: 'dsh_create_session',
      args: { prompt: '单行常量改动', forceDelegate: true },
    },
    enforceCfg,
  );
  assert.equal(forced.overDelegation, false);
  assert.equal(forced.action, 'allow');

  const statePath = path.join(dir, 'circuit-state.json');
  const env = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
  };
  let wrapped;
  for (let i = 0; i < 12; i += 1) {
    wrapped = observeCircuitBreaker(
      { conversationId: 'conv-enforce', toolCall: { name: 'read_file', args: { Path: '/virtual/x' } } },
      env,
      ISOLATED_CIRCUIT_DEPS,
    );
  }
  assert.equal(wrapped.level, 'trip_budget');
  assert.equal(wrapped.action, 'deny');
  assert.equal(fs.existsSync(statePath), true);

  const off = observeCircuitBreaker(
    { conversationId: 'conv-off', toolCall: { name: 'read_file', args: {} } },
    { DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off' },
    ISOLATED_CIRCUIT_DEPS,
  );
  assert.equal(off.action, 'allow');
  assert.equal(off.triggered, false);
});

test('hook-pre-tool-use: circuit reverse enforce + strict protojson, waitId and cacheDeadlineAt', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'circuit.json');
  const deadlinePath = path.join(dir, 'wait-deadline-state.json');
  const baseEnv = {
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
  };
  const allowedKeys = new Set(['decision', 'reason', 'permissionOverrides', 'overwrite']);
  const assertProtojson = (payload) => {
    for (const key of Object.keys(payload)) {
      assert.ok(allowedKeys.has(key), `unexpected PreToolUse key: ${key}`);
    }
  };

  const tinyCreate = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_create_session',
      Arguments: { prompt: '把这一行常量改成 42（单行）' },
    },
  };
  const denied = handlePreToolUse(
    { conversationId: 'conv-reverse-deny', toolCall: tinyCreate },
    baseEnv,
    ISOLATED_CIRCUIT_DEPS,
  );
  assertProtojson(denied);
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason || '', /circuit-breaker/);

  const lazyWait = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 'session-1' },
    },
  };
  const waitEnv = {
    ...baseEnv,
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_CACHE_TTL_SEC: '40',
  };
  const start = 1_700_000_000_000;
  const allowed = handlePreToolUse(
    { conversationId: 'conv-wait', toolCall: lazyWait },
    waitEnv,
    { waitDeadlineStatePath: deadlinePath, now: () => start, makeWaitId: () => 'wrc_test_id' },
  );
  assertProtojson(allowed);
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.overwrite.Arguments.waitId, 'wrc_test_id');
  assert.equal(allowed.permissionOverrides[0], 'mcp(dsh-bridge_dsh/dsh_wait)');

  const state = JSON.parse(fs.readFileSync(deadlinePath, 'utf8'));
  assert.equal(state.wrc_test_id.toolName, 'dsh_wait');
  assert.equal(state.wrc_test_id.startedAt, start);
  assert.equal(state.wrc_test_id.cacheDeadlineAt, start + 40_000);

  const createWait = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_create_session',
      Arguments: { cwd: '/virtual/repo', waitTimeoutSec: 30 },
    },
  };
  const createMatched = matchCreateSessionWaitTool(createWait);
  assert.equal(createMatched?.tool, 'dsh_create_session');
  const createOverwrite = buildWaitIdOverwrite(createWait, createMatched, {}, () => 'wrc_create');
  assert.equal(createOverwrite.Arguments.waitId, 'wrc_create');
  assert.equal(
    buildWaitIdOverwrite(
      {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'dsh-bridge_dsh',
          ToolName: 'dsh_create_session',
          Arguments: { cwd: '/virtual/repo' },
        },
      },
      matchCreateSessionWaitTool({
        name: 'call_mcp_tool',
        args: {
          ServerName: 'dsh-bridge_dsh',
          ToolName: 'dsh_create_session',
          Arguments: { cwd: '/virtual/repo' },
        },
      }),
      {},
      () => 'wrc_should_not_inject',
    ),
    null,
  );
});

test('hook-pre-tool-use: two-tier context watermark gate (soft warn vs hard slim handoff)', (t) => {
  const dir = makeTempDir(t);
  const allowCall = { name: 'dsh-bridge_dsh__tri_status', args: {} };
  const baseEnv = {
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off',
  };

  // < 65k: no context reminder and no handoff escalation.
  const below = handlePreToolUse(
    { conversationId: 'cid-ctx-below', toolCall: allowCall, contextTokens: 64000 },
    { ...baseEnv, DSH_BRIDGE_HOOK_STATE: path.join(dir, 'below.json') },
  );
  assert.equal(below.decision, 'allow');
  assert.equal(String(below.reason || '').includes('上下文水位'), false);
  assert.equal(String(below.reason || '').includes('handoff-required'), false);

  // 70k (65k-80k): gentle soft warning only; in-flight tool call stays allowed.
  const soft = handlePreToolUse(
    { conversationId: 'cid-ctx-soft', toolCall: allowCall, contextTokens: 70000 },
    { ...baseEnv, DSH_BRIDGE_HOOK_STATE: path.join(dir, 'soft.json') },
  );
  assert.equal(soft.decision, 'allow');
  assert.equal(soft.permissionOverrides[0], 'mcp(dsh-bridge_dsh/tri_status)');
  assert.match(soft.reason || '', /\[上下文水位 · 软预警/);
  assert.equal(String(soft.reason || '').includes('handoff-required'), false);

  // Environment fallback DSH_BRIDGE_CONTEXT_TOKENS also enters soft warning.
  const softFromEnv = handlePreToolUse(
    { conversationId: 'cid-ctx-soft-env', toolCall: allowCall },
    {
      ...baseEnv,
      DSH_BRIDGE_CONTEXT_TOKENS: '70000',
      DSH_BRIDGE_HOOK_STATE: path.join(dir, 'soft-env.json'),
    },
  );
  assert.equal(softFromEnv.decision, 'allow');
  assert.match(softFromEnv.reason || '', /\[上下文水位 · 软预警/);

  // 125k (120k-150k): hard stop -> handoff-required + <=4k slim handoff file.
  const runId = 'run-ctx-hard';
  const hardEnv = {
    ...baseEnv,
    DSH_BRIDGE_HOOK_STATE: path.join(dir, 'hard-state.json'),
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_RUN_ID: runId,
    DSH_BRIDGE_HANDOFF_GOAL: '完成 Wave 2-B 水位门禁',
    DSH_BRIDGE_HANDOFF_ANCHORS: 'clients/agy-plugin/bin/hook-pre-tool-use.mjs:L1-L20',
    DSH_BRIDGE_HANDOFF_EVIDENCE: 'node --check passed',
    DSH_BRIDGE_HANDOFF_OPEN_ITEMS: '等待主控统一验收',
    DSH_BRIDGE_HANDOFF_VERIFY_CMDS: 'node --check hook && node --test',
  };
  const hard = handlePreToolUse(
    { conversationId: 'cid-ctx-hard', toolCall: allowCall, contextTokens: 125000 },
    hardEnv,
  );
  assert.equal(hard.decision, 'allow');
  assert.match(hard.reason || '', /handoff-required/);
  assert.match(hard.reason || '', /瘦交接包/);
  const handoffPath = path.join(dir, `${runId}.handoff.md`);
  assert.equal(fs.existsSync(handoffPath), true);
  const slim = fs.readFileSync(handoffPath, 'utf8');
  assert.ok(Buffer.byteLength(slim, 'utf8') <= 4096);
  for (const section of ['## 目标', '## file:L1-L2 锚点', '## 证据', '## 未决项', '## 验收命令']) {
    assert.ok(slim.includes(section), `missing section ${section}`);
  }
  const state = JSON.parse(fs.readFileSync(hardEnv.DSH_BRIDGE_HOOK_STATE, 'utf8'));
  assert.equal(state.lastHandoff.trigger, 'context_hard');
  assert.equal(state.lastHandoff.slimHandoff.persisted, true);

  // DSH_BRIDGE_HOOK_BUDGET=off still disables the whole gate (backward compatible).
  const off = handlePreToolUse(
    { conversationId: 'cid-ctx-off', toolCall: allowCall, contextTokens: 125000 },
    {
      ...baseEnv,
      DSH_BRIDGE_HOOK_BUDGET: 'off',
      DSH_BRIDGE_HOOK_STATE: path.join(dir, 'off.json'),
    },
  );
  assert.equal(off.decision, 'allow');
  assert.equal(String(off.reason || '').includes('handoff-required'), false);
});

/* ------------------------------------------------------------------ *
 * 4. read-guard double bypass + CLI contract
 * ------------------------------------------------------------------ */

test('read-guard: switches, small/big/media/stat-error and strict CLI payload', () => {
  for (const value of ['off', '0', 'false', 'no', 'disabled', ' OFF ']) {
    assert.equal(isReadGuardEnabled({ DSH_BRIDGE_HOOK_READ_GUARD: value }), false);
  }
  assert.equal(isReadGuardEnabled({}), true);
  assert.equal(getReadGuardMaxBytes({}), 30720);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: '0' }), 0);
  assert.equal(getReadGuardRangedMaxBytes({}), 47104);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: '4096' }), 47104);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '2048' }), 2048);
  assert.equal(isReadGuardDedupEnabled({ DSH_BRIDGE_READ_GUARD_DEDUP: 'off' }), false);
  assert.equal(isReadGuardDedupEnabled({}), true);

  const smallStat = () => ({ isFile: () => true, size: 5, mtimeMs: 100 });
  const small = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/small.txt' } },
    { DSH_BRIDGE_SESSION_ID: 'guard-small', DSH_BRIDGE_READ_GUARD_DEDUP: 'off' },
    { statSync: smallStat },
  );
  assert.deepEqual(small, {
    decision: 'allow',
    action: 'allow_small',
    ext: '.txt',
    bytes: 5,
    maxBytes: 30720,
  });

  const big = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/big.txt' } },
    {},
    { statSync: () => ({ isFile: () => true, size: 40960 }) },
  );
  assert.equal(big.decision, 'deny');
  assert.equal(big.action, 'deny');
  assert.match(big.reason, /\[dsh-bridge read-guard\]/);

  const media = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/photo.PNG' } },
    {},
    { statSync: () => ({ isFile: () => true, size: 5 * 1024 * 1024 }) },
  );
  assert.equal(media.action, 'allow_media');

  const statError = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/missing.txt' } },
    {},
    { statSync: () => { throw new Error('ENOENT'); } },
  );
  assert.equal(statError.action, 'allow_stat_error');

  const cliDenied = handleReadGuardCli(
    { conversationId: 'cid-cli', toolCall: { name: 'read_file', args: { Path: '/virtual/big.txt' } } },
    { DSH_BRIDGE_READ_GUARD_METRICS: 'off' },
    { statSync: () => ({ isFile: () => true, size: 40960 }) },
  );
  assert.deepEqual(Object.keys(cliDenied).sort(), ['decision', 'reason']);
  const cliAllowed = handleReadGuardCli(
    { conversationId: 'cid-cli', toolCall: { name: 'write_file', args: {} } },
    { DSH_BRIDGE_READ_GUARD_METRICS: 'off' },
  );
  assert.deepEqual(cliAllowed, { decision: 'allow' });
});

test('read-guard: ranged byte cap and same-session duplicate read dedup', () => {
  const content = `${'a'.repeat(10)}\n${'b'.repeat(20)}\n${'c'.repeat(30)}\n`;
  const rangedEnv = {
    DSH_BRIDGE_SESSION_ID: 'sess-ranged',
    DSH_BRIDGE_READ_GUARD_DEDUP: 'off',
    DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '40',
  };
  const rangedDeps = {
    readFileSync: () => content,
    statSync: () => ({ isFile: () => true, size: content.length, mtimeMs: 1000 }),
  };

  const oversize = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/ranged.txt', StartLine: 2, EndLine: 3 } },
    rangedEnv,
    rangedDeps,
  );
  assert.equal(oversize.decision, 'deny');
  assert.equal(oversize.action, 'deny_ranged_oversize');
  assert.equal(oversize.bytes, 52);
  assert.equal(oversize.maxBytes, 40);
  assert.equal(oversize.rangedSpan, 2);

  const allowed = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/ranged.txt', StartLine: 2, EndLine: 2 } },
    rangedEnv,
    rangedDeps,
  );
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.action, 'allow_ranged');
  assert.equal(allowed.rangedSpan, 1);

  const stateStore = createMemoryStateStore();
  let mtimeMs = 1000;
  const dedupEnv = { DSH_BRIDGE_SESSION_ID: 'sess-dedup' };
  const dedupDeps = {
    readFileSync: () => content,
    statSync: () => ({ isFile: () => true, size: content.length, mtimeMs }),
    stateStore,
  };

  const first = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/dup.txt', StartLine: 1, EndLine: 2 } },
    dedupEnv,
    dedupDeps,
  );
  assert.equal(first.action, 'allow_ranged');
  const duplicate = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/dup.txt', StartLine: 1, EndLine: 2 } },
    dedupEnv,
    dedupDeps,
  );
  assert.equal(duplicate.decision, 'deny');
  assert.equal(duplicate.action, 'deny_duplicate_read');
  assert.match(duplicate.reason, /请勿重复读取/);

  const otherSession = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/dup.txt', StartLine: 1, EndLine: 2 } },
    { DSH_BRIDGE_SESSION_ID: 'sess-other' },
    dedupDeps,
  );
  assert.equal(otherSession.action, 'allow_ranged');

  // mtime 变化后视为编辑后重读，放行。
  mtimeMs = 2000;
  const afterEdit = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: '/virtual/dup.txt', StartLine: 1, EndLine: 2 } },
    dedupEnv,
    dedupDeps,
  );
  assert.equal(afterEdit.decision, 'allow');
  assert.equal(afterEdit.action, 'allow_ranged');

  const summary = summarizeReadGuardMetrics([
    { ts: 1000, cid: 'c1', pathHash: hashFilePath('/virtual/dup.txt'), action: 'deny', bytes: 20480 },
    { ts: 1100, cid: 'c1', pathHash: hashFilePath('/virtual/dup.txt'), action: 'deny_ranged_oversize', bytes: 50000 },
    { ts: 1200, cid: 'c1', pathHash: hashFilePath('/virtual/dup.txt'), action: 'deny_duplicate_read' },
    { ts: 1300, cid: 'c1', pathHash: hashFilePath('/virtual/dup.txt'), action: 'allow_ranged', rangedSpan: 10 },
  ]);
  assert.equal(summary.totalCalls, 4);
  assert.equal(summary.deniedCount, 1);
  assert.equal(summary.denyRangedOversizeCount, 1);
  assert.equal(summary.denyDuplicateReadCount, 1);
  assert.equal(summary.recoveredByRangeCount, 1);
  assert.equal(summary.savedBytesEstimate, 20480);
});

test('circuit-breaker: readGuardDenyCount 仅保留兼容统计，不再升级档位或阻断派发/委派', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'read-guard-decouple.json');
  const enforceEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
  };
  const cfgEnforce = readCircuitBreakerConfig(enforceEnv);
  // 配置字段保留兼容。
  assert.equal(cfgEnforce.readDenyRecommendThreshold, 2);

  // 高 readGuardDenyCount 单独存在时：正向仍为 normal/allow，不触发 trip/recommend。
  const highDenyOnly = evaluateForwardCircuitBreaker(
    { heavyIoStreak: 0, readGuardDenyCount: 100 },
    { name: 'read_file', args: { Path: '/virtual/a.txt' } },
    cfgEnforce,
  );
  assert.equal(highDenyOnly.level, 'normal');
  assert.equal(highDenyOnly.triggered, false);
  assert.equal(highDenyOnly.action, 'allow');
  assert.equal(highDenyOnly.signals.includes('read_guard_deny_threshold'), false);

  // 与无 readGuardDenyCount 的正常状态在同样 streak 下档位完全一致。
  const withDenies = evaluateForwardCircuitBreaker(
    { heavyIoStreak: 3, readGuardDenyCount: 50 },
    { name: 'read_file', args: { Path: '/virtual/a.txt' } },
    cfgEnforce,
  );
  const withoutDenies = evaluateForwardCircuitBreaker(
    { heavyIoStreak: 3 },
    { name: 'read_file', args: { Path: '/virtual/a.txt' } },
    cfgEnforce,
  );
  assert.equal(withDenies.level, 'advisory');
  assert.equal(withDenies.action, 'warn');
  assert.equal(withoutDenies.level, withDenies.level);
  assert.equal(withoutDenies.action, withDenies.action);
  assert.equal(withDenies.signals.includes('read_guard_deny_threshold'), false);

  // 委派身份不受高 readGuardDenyCount 影响，保持 allow 并清零 streak。
  const delegateState = { heavyIoStreak: 9, readGuardDenyCount: 99 };
  const delegated = evaluateForwardCircuitBreaker(
    delegateState,
    {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-bridge_dsh',
        ToolName: 'dsh_send_message',
        Arguments: { text: '继续' },
      },
    },
    cfgEnforce,
  );
  assert.equal(delegated.level, 'normal');
  assert.equal(delegated.action, 'allow');
  assert.equal(delegateState.heavyIoStreak, 0);

  // observeCircuitBreaker 仍累计并持久化 readGuardDenyCount，但返回 allow。
  for (let i = 0; i < 10; i += 1) {
    const observed = observeCircuitBreaker(
      {
        conversationId: 'conv-read-guard-stats',
        toolCall: { name: 'bridge_status_check', args: {} },
        readGuardAction: i % 2 === 0 ? 'deny_duplicate_read' : 'deny_ranged_oversize',
      },
      enforceEnv,
      ISOLATED_CIRCUIT_DEPS,
    );
    assert.equal(observed.action, 'allow');
    assert.equal(observed.level, 'normal');
    assert.equal(observed.triggered, false);
  }
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.conversations['conv-read-guard-stats'].readGuardDenyCount, 10);

  // enforce 下正常委派（非极小改动）在已有高 readGuardDenyCount 的会话仍 allow。
  const reverseDelegation = observeCircuitBreaker(
    {
      conversationId: 'conv-read-guard-stats',
      toolCall: {
        name: 'dsh_create_session',
        args: { prompt: '实现一个新功能模块并补充完整测试覆盖，跨文件整合验证。' },
      },
    },
    enforceEnv,
    ISOLATED_CIRCUIT_DEPS,
  );
  assert.equal(reverseDelegation.direction, 'reverse');
  assert.equal(reverseDelegation.action, 'allow');
  assert.equal(reverseDelegation.triggered, false);
  const persistedAfter = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persistedAfter.conversations['conv-read-guard-stats'].readGuardDenyCount, 10);
});

/* ------------------------------------------------------------------ *
 * 5. hooks.json contract
 * ------------------------------------------------------------------ */

test('hooks.json keeps tri names, updates wait matcher/read-guard, adds token usage', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'hooks.json'), 'utf8'));
  for (const key of [
    'dsh-bridge-permissions',
    'dsh-bridge-steer',
    'dsh-bridge-wait-continue',
    'dsh-bridge-read-guard',
    'dsh-bridge-token-usage',
  ]) {
    assert.ok(hooks[key] && typeof hooks[key] === 'object', `missing hook group ${key}`);
  }

  const waitEntry = hooks['dsh-bridge-wait-continue'].PostToolUse[0];
  const waitMatcher = new RegExp(waitEntry.matcher);
  assert.equal(waitMatcher.test('call_mcp_tool'), true);
  assert.equal(waitMatcher.test('mcp_dsh-bridge_dsh_dsh_wait'), true);
  assert.equal(waitMatcher.test('mcp_dsh-agy-bridge_dsh_dsh_create_session'), true);
  assert.equal(waitMatcher.test('mcp_dsh_dsh_wait'), true);
  assert.equal(waitMatcher.test('mcp_dsh_dsh_create_session'), true);
  assert.equal(waitMatcher.test('mcp_dsh-bridge_dsh_dsh_context'), false);
  assert.equal(waitEntry.hooks[0].command, 'node ./bin/hook-post-tool-use.mjs');
  assert.equal(waitEntry.hooks[0].timeout, 180);

  const readGuardEntry = hooks['dsh-bridge-read-guard'].PreToolUse.find(
    (item) => item && item.matcher === '^read_file$',
  );
  assert.ok(readGuardEntry);
  assert.equal(readGuardEntry.hooks[0].command, 'node ./bin/read-guard.mjs');
  assert.equal(readGuardEntry.hooks[0].timeout, 5);

  assert.deepEqual(hooks['dsh-bridge-token-usage'].PostInvocation, [
    {
      type: 'command',
      command: 'node ./bin/hook-post-invocation.mjs',
      timeout: 3,
    },
  ]);
});
