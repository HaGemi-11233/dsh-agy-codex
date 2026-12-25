/**
 * W3-B Codex prefix / parameter compensation / request-delta telemetry tests.
 *
 * Zero external dependencies; no child_process, no real Codex CLI, no network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CodexDriver,
  buildOptimizedPeerPrompt,
  normalizeReasoningEffort,
  readCodexConfigDefaults,
} from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3b-codex-'));
const workspaceRoot = path.join(sandboxRoot, 'workspace');
fs.mkdirSync(workspaceRoot, { recursive: true });

const gitRoot = path.join(sandboxRoot, 'git-workspace');
fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true });
fs.writeFileSync(path.join(gitRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

function makeCodexHome(name, content) {
  const home = path.join(sandboxRoot, name);
  fs.mkdirSync(home, { recursive: true });
  if (content !== undefined) fs.writeFileSync(path.join(home, 'config.toml'), content, 'utf8');
  return home;
}

function makeDriver(options = {}) {
  const { env = {}, ...rest } = options;
  const driver = new CodexDriver({
    allowedWorkspaces: [workspaceRoot],
    transportMode: 'exec',
    probeFn: () => ({ available: true, provider: 'codex', binPath: process.execPath, version: 'test' }),
    env: {
      DSH_CODEX_DEFAULT_MODEL: '',
      DSH_CODEX_REASONING_EFFORT: '',
      DSH_CODEX_COMPENSATE_CONFIG: '',
      ...env,
    },
    ...rest,
  });
  const calls = [];
  driver._spawnOnce = async (binPath, args, opts, attempt) => {
    calls.push({ binPath, args: [...args], opts });
    return {
      spawnError: null,
      timedOut: false,
      exitCode: 0,
      signal: null,
      stderr: '',
      rawStdout: '',
      state: {
        text: 'answer',
        messages: ['answer'],
        threadId: '',
        turnId: '',
        model: '',
        usage: {
          input_tokens: 5,
          cached_input_tokens: 0,
          output_tokens: 1,
          reasoning_output_tokens: 0,
        },
        tokenCountEventCount: 0,
        rateLimits: null,
        eventCount: 0,
        requestDeltas: [],
        toolCallsCount: 0,
        _lastCumulativeUsage: null,
      },
      elapsedMs: 1,
    };
  };
  return { driver, calls };
}

function argValue(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

// ---------------------------------------------------------------------------
// config.toml defaults + reasoning effort normalisation
// ---------------------------------------------------------------------------

test('normalizeReasoningEffort accepts only the whitelist and lowercases', () => {
  for (const value of ['minimal', 'LOW', 'Medium', 'high', 'xhigh', ' XHIGH ']) {
    assert.ok(['minimal', 'low', 'medium', 'high', 'xhigh'].includes(normalizeReasoningEffort(value)));
  }
  for (const value of ['', '   ', 'ultra', 'none', null, undefined, 42]) {
    assert.equal(normalizeReasoningEffort(value), '');
  }
});

test('readCodexConfigDefaults extracts top-level model/effort and ignores comments/sections', () => {
  const home = makeCodexHome(
    'codex-home-top',
    [
      '# top-level comment',
      'model = "gpt-5-codex" # trailing comment',
      'model_reasoning_effort = "HIGH"',
      '',
      '[profiles.review]',
      'model = "section-model"',
      'model_reasoning_effort = "low"',
    ].join('\n'),
  );

  assert.deepEqual(readCodexConfigDefaults({ codexHome: home }), {
    model: 'gpt-5-codex',
    reasoningEffort: 'high',
  });

  const explicit = readCodexConfigDefaults({ configPath: path.join(home, 'config.toml') });
  assert.equal(explicit.model, 'gpt-5-codex');
  assert.equal(explicit.reasoningEffort, 'high');
});

test('readCodexConfigDefaults filters invalid efforts, ignores section-only keys, and misses safely', () => {
  const invalid = makeCodexHome('codex-home-invalid', 'model = "m1"\nmodel_reasoning_effort = "turbo"\n');
  assert.deepEqual(readCodexConfigDefaults({ codexHome: invalid }), {
    model: 'm1',
    reasoningEffort: '',
  });

  const sectionOnly = makeCodexHome(
    'codex-home-section',
    '[profiles.x]\nmodel = "hidden"\nmodel_reasoning_effort = "high"\n',
  );
  assert.deepEqual(readCodexConfigDefaults({ codexHome: sectionOnly }), {
    model: '',
    reasoningEffort: '',
  });

  assert.deepEqual(readCodexConfigDefaults({ codexHome: makeCodexHome('codex-home-missing') }), {
    model: '',
    reasoningEffort: '',
  });
  assert.deepEqual(readCodexConfigDefaults(), { model: '', reasoningEffort: '' });
});

// ---------------------------------------------------------------------------
// parameter compensation priority + arg builders
// ---------------------------------------------------------------------------

test('runTurn model/effort priority: explicit > constructor default > env > config.toml', async () => {
  const home = makeCodexHome('codex-home-priority', 'model = "cfg-model"\nmodel_reasoning_effort = "high"\n');

  {
    const { driver, calls } = makeDriver({
      defaultModel: 'ctor-model',
      defaultReasoningEffort: 'medium',
      compensateUserConfig: true,
      codexHome: home,
      env: { DSH_CODEX_DEFAULT_MODEL: 'env-model', DSH_CODEX_REASONING_EFFORT: 'low' },
    });
    const result = await driver.runTurn({
      cwd: workspaceRoot,
      sandboxMode: 'read-only',
      prompt: 'explicit',
      model: 'explicit-model',
      reasoningEffort: 'xhigh',
    });
    assert.equal(result.ok, true);
    assert.equal(result.reasoningEffort, 'xhigh');
    assert.equal(argValue(calls[0].args, '--model'), 'explicit-model');
    assert.ok(calls[0].args.includes('model_reasoning_effort=xhigh'));
  }

  {
    const { driver, calls } = makeDriver({
      defaultModel: 'ctor-model',
      defaultReasoningEffort: 'medium',
      compensateUserConfig: true,
      codexHome: home,
      env: { DSH_CODEX_DEFAULT_MODEL: 'env-model', DSH_CODEX_REASONING_EFFORT: 'low' },
    });
    const result = await driver.runTurn({ cwd: workspaceRoot, prompt: 'ctor' });
    assert.equal(result.reasoningEffort, 'medium');
    assert.equal(argValue(calls[0].args, '--model'), 'ctor-model');
    assert.ok(calls[0].args.includes('model_reasoning_effort=medium'));
  }

  {
    const { driver, calls } = makeDriver({
      compensateUserConfig: true,
      codexHome: home,
      env: { DSH_CODEX_DEFAULT_MODEL: 'env-model', DSH_CODEX_REASONING_EFFORT: 'low' },
    });
    const result = await driver.runTurn({ cwd: workspaceRoot, prompt: 'env' });
    assert.equal(result.reasoningEffort, 'low');
    assert.equal(argValue(calls[0].args, '--model'), 'env-model');
    assert.ok(calls[0].args.includes('model_reasoning_effort=low'));
  }

  {
    const { driver, calls } = makeDriver({ compensateUserConfig: true, codexHome: home });
    const result = await driver.runTurn({ cwd: workspaceRoot, prompt: 'config' });
    assert.equal(result.reasoningEffort, 'high');
    assert.equal(argValue(calls[0].args, '--model'), 'cfg-model');
    assert.ok(calls[0].args.includes('model_reasoning_effort=high'));
  }

  {
    // Compensate via env flag; config still ignored when disabled or when
    // user config isolation is turned off explicitly.
    const { driver: off, calls: offCalls } = makeDriver({ codexHome: home });
    const offResult = await off.runTurn({ cwd: workspaceRoot, prompt: 'off' });
    assert.equal(offResult.reasoningEffort, undefined);
    assert.equal(offResult.model, '');
    assert.equal(offCalls[0].args.includes('--model'), false);
    assert.equal(offCalls[0].args.some((arg) => arg.startsWith('model_reasoning_effort=')), false);

    const { driver: envFlag, calls: envCalls } = makeDriver({
      codexHome: home,
      env: { DSH_CODEX_COMPENSATE_CONFIG: 'true' },
    });
    const envResult = await envFlag.runTurn({ cwd: workspaceRoot, prompt: 'env-flag' });
    assert.equal(envResult.reasoningEffort, 'high');
    assert.equal(argValue(envCalls[0].args, '--model'), 'cfg-model');

    const { driver: isolationOff, calls: isolationCalls } = makeDriver({
      compensateUserConfig: true,
      codexHome: home,
    });
    const isolationResult = await isolationOff.runTurn({
      cwd: workspaceRoot,
      prompt: 'no-isolation',
      ignoreUserConfig: false,
    });
    assert.equal(isolationResult.reasoningEffort, undefined);
    assert.equal(argValue(isolationCalls[0].args, '--model'), undefined);
  }
});

test('_buildColdArgs / _buildResumeArgs / _buildReviewArgs inject -c model_reasoning_effort', () => {
  const { driver } = makeDriver({ allowedWorkspaces: [workspaceRoot, gitRoot] });

  const cold = driver._buildColdArgs({
    cwd: workspaceRoot,
    sandboxMode: 'read-only',
    model: 'm',
    reasoningEffort: 'HIGH',
  });
  assert.equal(argValue(cold, '--model'), 'm');
  assert.ok(cold.includes('model_reasoning_effort=high'));
  assert.ok(cold.indexOf('model_reasoning_effort=high') > cold.indexOf('--model'));

  const resume = driver._buildResumeArgs(
    { cwd: workspaceRoot, sandboxMode: 'read-only', model: 'm2', reasoningEffort: 'low' },
    'thr_1',
  );
  assert.deepEqual(resume.slice(0, 5), ['exec', '-s', 'read-only', 'resume', 'thr_1']);
  assert.equal(argValue(resume, '--model'), 'm2');
  assert.ok(resume.includes('model_reasoning_effort=low'));
  assert.ok(resume.indexOf('model_reasoning_effort=low') > resume.indexOf('--model'));

  const review = driver._buildReviewArgs({ cwd: gitRoot, model: 'm3', reasoningEffort: 'minimal' });
  assert.equal(argValue(review, '--model'), 'm3');
  assert.ok(review.includes('model_reasoning_effort=minimal'));
  assert.ok(review.indexOf('model_reasoning_effort=minimal') > review.indexOf('--model'));
  assert.equal(review.at(-1), '-');

  const invalid = driver._buildColdArgs({
    cwd: workspaceRoot,
    sandboxMode: 'read-only',
    reasoningEffort: 'ultra',
  });
  assert.equal(invalid.some((arg) => arg.startsWith('model_reasoning_effort=')), false);
});

// ---------------------------------------------------------------------------
// stable-prefix peer prompt optimisation
// ---------------------------------------------------------------------------

test('buildOptimizedPeerPrompt shares an identical static prefix across different questions', () => {
  const first = buildOptimizedPeerPrompt({ kind: 'consult', prompt: 'first question about A' });
  const second = buildOptimizedPeerPrompt({ kind: 'consult', prompt: 'second question about entirely different B' });
  const header = first.slice(0, first.length - 'first question about A'.length);

  assert.ok(header.length > 100);
  assert.ok(first.startsWith(header));
  assert.ok(second.startsWith(header), 'different questions must reuse the exact same static prefix');
  assert.match(header, /read-only/i);
  assert.match(header, /inline context/i);
  assert.match(header, /blind searches/i);
});

test('buildOptimizedPeerPrompt assembles exploration budget, inlineContext and prompt in order', () => {
  const prompt = buildOptimizedPeerPrompt({
    kind: 'review',
    prompt: 'do the task',
    inlineContext: 'CTX-DATA',
    maxExploreSteps: 3,
  });
  assert.ok(prompt.includes('Exploration budget: at most 3 read/search tool calls before answering.'));
  assert.ok(prompt.includes('--- BEGIN INLINE CONTEXT ---\nCTX-DATA\n--- END INLINE CONTEXT ---'));

  const budgetIndex = prompt.indexOf('Exploration budget:');
  const contextIndex = prompt.indexOf('CTX-DATA');
  const taskIndex = prompt.indexOf('do the task');
  assert.ok(budgetIndex >= 0 && contextIndex > budgetIndex && taskIndex > contextIndex);
  assert.ok(prompt.trimEnd().endsWith('do the task'));

  const noBudget = buildOptimizedPeerPrompt({ prompt: 'plain', maxExploreSteps: 0 });
  assert.equal(noBudget.includes('Exploration budget:'), false);
});

test('_runPeerTurn applies stable-prefix optimisation only when requested', async () => {
  const { driver, calls } = makeDriver();

  await driver.consult({ cwd: workspaceRoot, prompt: 'legacy-prompt', taskId: 'legacy' });
  assert.equal(calls[0].opts.prompt, 'legacy-prompt', 'legacy stdin prompt must stay unchanged');

  await driver.consult({
    cwd: workspaceRoot,
    prompt: 'optimised-prompt',
    taskId: 'optimised-inline',
    inlineContext: 'INLINE-CTX',
  });
  const optimized = calls[1].opts.prompt;
  assert.ok(optimized.startsWith(buildOptimizedPeerPrompt({ prompt: '' }).slice(0, 40)));
  assert.ok(optimized.includes('INLINE-CTX'));
  assert.ok(optimized.endsWith('optimised-prompt'));

  await driver.consult({
    cwd: workspaceRoot,
    prompt: 'budget-prompt',
    taskId: 'optimised-budget',
    maxExploreSteps: 2,
  });
  assert.ok(calls[2].opts.prompt.includes('Exploration budget: at most 2 read/search tool calls before answering.'));

  await driver.consult({
    cwd: workspaceRoot,
    prompt: 'prefix-only',
    taskId: 'optimised-flag',
    optimizePrefix: true,
  });
  assert.ok(calls[3].opts.prompt.startsWith('You are a read-only peer collaborator.'));
  assert.ok(calls[3].opts.prompt.endsWith('prefix-only'));
});

// ---------------------------------------------------------------------------
// request-granularity delta telemetry
// ---------------------------------------------------------------------------

function emptyStreamState() {
  return {
    text: '',
    messages: [],
    threadId: '',
    turnId: '',
    model: '',
    usage: null,
    tokenCountEventCount: 0,
    rateLimits: null,
    eventCount: 0,
    requestDeltas: [],
    toolCallsCount: 0,
    _lastCumulativeUsage: null,
  };
}

test('_ingestEvent counts tool calls and derives requestDeltas from token_count events', () => {
  const driver = new CodexDriver();
  const state = emptyStreamState();

  driver._ingestEvent(state, { type: 'item.completed', item: { type: 'command_execution', command: 'ls' } });
  driver._ingestEvent(state, { type: 'item.completed', item: { type: 'tool_call' } });
  driver._ingestEvent(state, { type: 'item.completed', item: { type: 'mcp_tool_call' } });
  driver._ingestEvent(state, { type: 'tool_call', name: 'search' });
  assert.equal(state.toolCallsCount, 4);

  // 1) explicit per-request last_token_usage wins.
  driver._ingestEvent(state, {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 100,
          cached_input_tokens: 40,
          output_tokens: 10,
          reasoning_output_tokens: 2,
        },
        last_token_usage: {
          input_tokens: 100,
          cached_input_tokens: 40,
          output_tokens: 10,
          reasoning_output_tokens: 2,
        },
      },
    },
  });

  // 2) cumulative-only total_token_usage -> non-negative diff from previous total.
  driver._ingestEvent(state, {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 160,
          cached_input_tokens: 80,
          output_tokens: 25,
          reasoning_output_tokens: 5,
        },
      },
    },
  });

  // 3) another cumulative-only event.
  driver._ingestEvent(state, {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 180,
          cached_input_tokens: 90,
          output_tokens: 31,
          reasoning_output_tokens: 6,
        },
      },
    },
  });

  assert.equal(state.requestDeltas.length, 3);
  assert.deepEqual(
    state.requestDeltas.map((delta) => delta.requestSeq),
    [1, 2, 3],
  );
  for (const delta of state.requestDeltas) {
    assert.equal(typeof delta.timestamp, 'string');
    assert.ok(delta.timestamp.length > 0);
  }
  assert.deepEqual(
    { ...state.requestDeltas[0], timestamp: 'T' },
    {
      requestSeq: 1,
      timestamp: 'T',
      inputTokens: 100,
      cachedInputTokens: 40,
      uncachedInputTokens: 60,
      reasoningOutputTokens: 2,
      outputTokens: 10,
    },
  );
  assert.deepEqual(
    { ...state.requestDeltas[1], timestamp: 'T' },
    {
      requestSeq: 2,
      timestamp: 'T',
      inputTokens: 60,
      cachedInputTokens: 40,
      uncachedInputTokens: 20,
      reasoningOutputTokens: 3,
      outputTokens: 15,
    },
  );
  assert.deepEqual(
    { ...state.requestDeltas[2], timestamp: 'T' },
    {
      requestSeq: 3,
      timestamp: 'T',
      inputTokens: 20,
      cachedInputTokens: 10,
      uncachedInputTokens: 10,
      reasoningOutputTokens: 1,
      outputTokens: 6,
    },
  );
});

test('_recordLedger preserves usage/quota recording and pushes requestDeltas to deltaLedger', async () => {
  const events = [];
  const quotas = [];
  const deltas = [];
  const ledger = {
    record(event) {
      events.push(event);
    },
    recordQuota(quota) {
      quotas.push(quota);
    },
  };
  const deltaLedger = {
    recordRequestDelta(delta) {
      deltas.push(delta);
    },
  };
  const { driver } = makeDriver({ ledger, deltaLedger });

  const state = emptyStreamState();
  state.requestDeltas = [
    {
      requestSeq: 1,
      timestamp: '2026-12-15T00:00:00.000Z',
      inputTokens: 10,
      cachedInputTokens: 4,
      uncachedInputTokens: 6,
      reasoningOutputTokens: 1,
      outputTokens: 3,
    },
    {
      requestSeq: 2,
      timestamp: '2026-12-15T00:00:01.000Z',
      inputTokens: 20,
      cachedInputTokens: 12,
      uncachedInputTokens: 8,
      reasoningOutputTokens: 2,
      outputTokens: 5,
    },
  ];

  driver._recordLedger(
    { taskId: 'task-ledger', cwd: workspaceRoot, mode: 'codex_consult' },
    {
      threadId: 'thr_1',
      turnId: 'turn_1',
      phase: 'cold',
      model: 'cfg-model',
      reasoningEffort: 'high',
      usage: {
        inputTokens: 30,
        cachedInputTokens: 16,
        uncachedInputTokens: 14,
        reasoningOutputTokens: 3,
        outputTokens: 8,
      },
      requestDeltas: state.requestDeltas,
      elapsedMs: 12,
      tokenCountEventCount: 2,
      rateLimits: { primary: { usedPercent: 10 } },
    },
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].provider, 'codex');
  assert.equal(events[0].inputTokens, 30);
  assert.equal(events[0].outputTokens, 8);
  assert.equal(events[0].taskId, 'task-ledger');
  assert.equal(quotas.length, 1);
  assert.equal(quotas[0].provider, 'codex');

  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].provider, 'codex');
  assert.equal(deltas[0].taskId, 'task-ledger');
  assert.equal(deltas[0].model, 'cfg-model');
  assert.equal(deltas[0].reasoningEffort, 'high');
  assert.equal(deltas[0].requestSeq, 1);
  assert.equal(deltas[0].inputTokens, 10);
  assert.equal(deltas[0].uncachedInputTokens, 6);
  assert.equal(deltas[1].requestSeq, 2);
  assert.equal(deltas[1].outputTokens, 5);

  // Fallback: no per-request deltas but positive usage -> one aggregate delta.
  const fallbackDeltas = [];
  const { driver: fallbackDriver } = makeDriver({
    deltaLedger: {
      recordRequestDelta(delta) {
        fallbackDeltas.push(delta);
      },
    },
  });
  fallbackDriver._recordLedger(
    { cwd: workspaceRoot },
    {
      usage: {
        inputTokens: 7,
        cachedInputTokens: 2,
        uncachedInputTokens: 5,
        reasoningOutputTokens: 1,
        outputTokens: 3,
      },
    },
  );
  assert.equal(fallbackDeltas.length, 1);
  assert.equal(fallbackDeltas[0].provider, 'codex');
  assert.equal(fallbackDeltas[0].inputTokens, 7);
  assert.equal(fallbackDeltas[0].uncachedInputTokens, 5);
  assert.equal(fallbackDeltas[0].outputTokens, 3);

  // Delta sink failures are swallowed and never break the turn.
  const { driver: throwingDriver } = makeDriver({
    deltaLedger: {
      recordRequestDelta() {
        throw new Error('delta sink failed');
      },
    },
  });
  assert.doesNotThrow(() =>
    throwingDriver._recordLedger(
      { cwd: workspaceRoot },
      {
        usage: {
          inputTokens: 1,
          cachedInputTokens: 0,
          uncachedInputTokens: 1,
          reasoningOutputTokens: 0,
          outputTokens: 1,
        },
      },
    ),
  );
});

test('runTurn surfaces reasoningEffort and requestDeltas on the result', async () => {
  const { driver } = makeDriver({ defaultReasoningEffort: 'medium' });
  const delta = {
    requestSeq: 1,
    timestamp: '2026-12-15T00:00:00.000Z',
    inputTokens: 5,
    cachedInputTokens: 1,
    uncachedInputTokens: 4,
    reasoningOutputTokens: 0,
    outputTokens: 1,
  };
  driver._spawnOnce = async () => ({
    spawnError: null,
    timedOut: false,
    exitCode: 0,
    signal: null,
    stderr: '',
    rawStdout: '',
    state: {
      ...emptyStreamState(),
      text: 'ok',
      messages: ['ok'],
      usage: {
        input_tokens: 5,
        cached_input_tokens: 1,
        output_tokens: 1,
        reasoning_output_tokens: 0,
      },
      requestDeltas: [delta],
    },
    elapsedMs: 1,
  });

  const result = await driver.runTurn({ cwd: workspaceRoot, prompt: 'result' });
  assert.equal(result.ok, true);
  assert.equal(result.reasoningEffort, 'medium');
  assert.deepEqual(result.requestDeltas, [delta]);
});
