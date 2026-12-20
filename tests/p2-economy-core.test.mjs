/**
 * Step 2 Chunk A ([306] + [204]): shared economy-core kernel, backward-compatible
 * economy-policy re-export, AGY PreToolUse hook wiring and conversation-bucket
 * state isolation.
 *
 * Pure in-process tests (no subprocesses) safe for the workspace-write sandbox:
 *   node --test --test-isolation=none tests/p2-economy-core.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import * as core from '../dsh-plugin/lib/core/economy-core.mjs';
import * as policy from '../dsh-plugin/lib/core/economy-policy.mjs';
import {
  CONTEXT_WATERMARK_DEFAULTS,
  WAIT_DEADLINE_DEFAULTS,
  handlePreToolUse,
  readContextWatermarkConfig as hookReadContextWatermarkConfig,
} from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CORE_PATH = path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'economy-core.mjs');
const CLIENT_COPY_PATH = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'lib', 'economy-core.mjs');

const ALLOW_CALL = { name: 'dsh-bridge_dsh__tri_status', args: {} };

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2-economy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function quietEnv(extra = {}) {
  return {
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off',
    ...extra,
  };
}

test('economy-core: host module and AGY thin-client copy are byte-identical', () => {
  const hostBytes = fs.readFileSync(CORE_PATH);
  const clientBytes = fs.readFileSync(CLIENT_COPY_PATH);
  assert.equal(hostBytes.equals(clientBytes), true, 'economy-core copies must be byte-identical');
});

test('economy-policy: backwards-compatible re-export of every economy-core export', () => {
  const expectedNames = [
    'PROVIDER_CACHE_TTL_SEC',
    'DEFAULT_PROVIDER_CACHE_TTL_SEC',
    'CONTEXT_WATERMARKS',
    'SLIM_HANDOFF_TOKEN_BUDGET',
    'SLIM_HANDOFF_MAX_BYTES',
    'CURSOR_MAP_MAX_ENTRIES',
    'PREVIEW_HISTORY_MAX_ITEMS',
    'LIVE_PREVIEW_MAX_CHARS',
    'resolveProviderCacheTtlSec',
    'evaluateContextWatermark',
    'computeSwitchBreakEvenSteps',
    'evaluateHandoffRoute',
    'readContextWatermarkConfig',
    'touchLruEntry',
  ];
  for (const name of expectedNames) {
    assert.equal(Object.prototype.hasOwnProperty.call(core, name), true, `core missing ${name}`);
    assert.equal(Object.prototype.hasOwnProperty.call(policy, name), true, `policy missing ${name}`);
    assert.equal(policy[name], core[name], `policy export ${name} must forward core binding`);
  }

  assert.equal(policy.SLIM_HANDOFF_MAX_BYTES, 4096);
  assert.equal(policy.CURSOR_MAP_MAX_ENTRIES, 512);
  assert.equal(policy.PREVIEW_HISTORY_MAX_ITEMS, 3);
  assert.equal(policy.LIVE_PREVIEW_MAX_CHARS, 240);
  assert.equal(policy.resolveProviderCacheTtlSec('agy'), 300);
  assert.equal(policy.resolveProviderCacheTtlSec('codex-astra'), 1800);
  assert.equal(policy.evaluateContextWatermark({ contextTokens: 65_000 }).level, 'soft_warn');
  assert.equal(policy.evaluateContextWatermark({ contextTokens: 120_000 }).level, 'hard_stop');
  assert.equal(
    policy.computeSwitchBreakEvenSteps({ rereadUncachedTokens: 30_000, droppedContextTokens: 20_000 }),
    36,
  );
  assert.equal(
    policy.evaluateHandoffRoute({
      rereadUncachedTokens: 30_000,
      droppedContextTokens: 20_000,
      expectedRemainingSteps: 40,
      slimHandoffTokens: 2_400,
      contextTokens: 70_000,
    }).route,
    'switch',
  );
});

test('economy-core: watermark env config and LRU helper', () => {
  assert.deepEqual(core.readContextWatermarkConfig({}), {
    softWarnTokens: 65_000,
    softWarnMaxTokens: 80_000,
    hardStopTokens: 120_000,
    hardStopMaxTokens: 150_000,
    slimHandoffMaxBytes: 4_096,
  });

  const aliases = core.readContextWatermarkConfig({
    DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS: '500',
    DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS: '900',
  });
  assert.equal(aliases.softWarnTokens, 500);
  assert.equal(aliases.hardStopTokens, 900);

  const clamped = core.readContextWatermarkConfig({
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '5000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '5000',
  });
  assert.equal(clamped.softWarnTokens, 5_000);
  assert.equal(clamped.hardStopTokens, 5_001);

  const map = new Map([
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ]);
  core.touchLruEntry(map, 'a', 10, 3);
  assert.deepEqual([...map.keys()], ['b', 'c', 'a']);
  assert.equal(map.get('a'), 10);
  core.touchLruEntry(map, 'd', 4, 3);
  assert.deepEqual([...map.keys()], ['c', 'a', 'd']);
  assert.equal(map.has('b'), false);
});

test('hook-pre-tool-use: uses economy-core defaults and honors env override', (t) => {
  const dir = makeTempDir(t);
  // The hook loads its self-contained client copy of economy-core, so compare
  // behavior rather than function reference identity.
  assert.deepEqual(hookReadContextWatermarkConfig({}), core.readContextWatermarkConfig({}));
  assert.deepEqual(CONTEXT_WATERMARK_DEFAULTS, {
    softWarnTokens: core.CONTEXT_WATERMARKS.softWarnMin,
    softWarnMaxTokens: core.CONTEXT_WATERMARKS.softWarnMax,
    hardStopTokens: core.CONTEXT_WATERMARKS.hardStopMin,
    hardStopMaxTokens: core.CONTEXT_WATERMARKS.hardStopMax,
    slimHandoffMaxBytes: core.SLIM_HANDOFF_MAX_BYTES,
  });
  assert.equal(WAIT_DEADLINE_DEFAULTS.defaultCacheTtlSec, core.PROVIDER_CACHE_TTL_SEC.agy - 30);
  assert.ok(WAIT_DEADLINE_DEFAULTS.defaultCacheTtlSec < core.resolveProviderCacheTtlSec('agy'));

  const baseEnv = quietEnv({
    DSH_BRIDGE_HOOK_STATE: path.join(dir, 'defaults.json'),
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_RUN_ID: 'run-core-defaults',
  });

  const below = handlePreToolUse(
    { conversationId: 'cid-core-below', toolCall: ALLOW_CALL, contextTokens: 64_999 },
    baseEnv,
  );
  assert.equal(below.decision, 'allow');
  assert.equal(String(below.reason || '').includes('上下文水位'), false);

  const soft = handlePreToolUse(
    { conversationId: 'cid-core-soft', toolCall: ALLOW_CALL, contextTokens: 65_000 },
    baseEnv,
  );
  assert.match(soft.reason || '', /\[上下文水位 · 软预警/);
  assert.equal(String(soft.reason || '').includes('handoff-required'), false);

  const hard = handlePreToolUse(
    { conversationId: 'cid-core-hard', toolCall: ALLOW_CALL, contextTokens: 120_000 },
    baseEnv,
  );
  assert.match(hard.reason || '', /handoff-required/);
  const handoffPath = path.join(dir, 'run-core-defaults.handoff.md');
  assert.equal(fs.existsSync(handoffPath), true);
  assert.ok(fs.statSync(handoffPath).size <= core.SLIM_HANDOFF_MAX_BYTES);

  const overrideEnv = quietEnv({
    DSH_BRIDGE_HOOK_STATE: path.join(dir, 'override.json'),
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_RUN_ID: 'run-core-override',
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '1000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '2000',
  });
  assert.equal(hookReadContextWatermarkConfig(overrideEnv).softWarnTokens, 1_000);
  assert.equal(hookReadContextWatermarkConfig(overrideEnv).hardStopTokens, 2_000);

  // 1500 tokens would be silent under the 65k default, but is soft under env.
  const softOverride = handlePreToolUse(
    { conversationId: 'cid-core-override-soft', toolCall: ALLOW_CALL, contextTokens: 1_500 },
    overrideEnv,
  );
  assert.match(softOverride.reason || '', /\[上下文水位 · 软预警/);

  // 2500 tokens is hard under env override and writes a ≤4096B slim handoff.
  const hardOverride = handlePreToolUse(
    { conversationId: 'cid-core-override-hard', toolCall: ALLOW_CALL, contextTokens: 2_500 },
    overrideEnv,
  );
  assert.match(hardOverride.reason || '', /handoff-required/);
  assert.ok(fs.statSync(path.join(dir, 'run-core-override.handoff.md')).size <= core.SLIM_HANDOFF_MAX_BYTES);
});

test('hook-pre-tool-use: alternating conversationIds keep independent round counters', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'shared-budget.json');
  const env = quietEnv({
    DSH_BRIDGE_HOOK_STATE: statePath,
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_RUN_ID: 'run-alternate',
    DSH_BRIDGE_ROUND_LIMIT: '3',
    DSH_BRIDGE_HANDOFF_EVERY: '1',
  });

  const call = (conversationId) =>
    handlePreToolUse({ conversationId, toolCall: ALLOW_CALL }, env);

  const alpha1 = call('conv-alpha');
  const beta1 = call('conv-beta');
  const alpha2 = call('conv-alpha');
  const beta2 = call('conv-beta');
  assert.equal(String(alpha1.reason || '').includes('[预算前置交接'), false);
  assert.equal(String(beta1.reason || '').includes('[预算前置交接'), false);
  assert.equal(String(alpha2.reason || '').includes('[预算前置交接'), false);
  assert.equal(String(beta2.reason || '').includes('[预算前置交接'), false);

  const alpha3 = call('conv-alpha');
  assert.equal(alpha3.decision, 'allow');
  assert.match(alpha3.reason || '', /\[预算前置交接/);
  assert.match(alpha3.reason || '', /rounds_hard/);

  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.conversations['conv-alpha'].toolRounds, 3);
  assert.equal(state.conversations['conv-beta'].toolRounds, 2);
  assert.equal(state.conversations['conv-alpha'].lastHandoffTrigger, 'rounds_hard');
  assert.equal(state.conversations['conv-alpha'].lastHandoffRounds, 3);
  assert.equal(state.conversations['conv-alpha'].handoffCount, 1);
  assert.equal(state.conversations['conv-beta'].handoffCount, 0);
  // Top-level fields mirror the latest (alpha) conversation for legacy readers.
  assert.equal(state.conversationId, 'conv-alpha');
  assert.equal(state.toolRounds, 3);
  assert.equal(state.lastHandoff.trigger, 'rounds_hard');
});

test('hook-pre-tool-use: default path isolates per-conversation state files', (t) => {
  const idA = `cid-default-a-${randomUUID()}`;
  const idB = `cid-default-b-${randomUUID()}`;
  const env = quietEnv({
    DSH_BRIDGE_ROUND_LIMIT: '10',
  });

  const call = (conversationId) =>
    handlePreToolUse({ conversationId, toolCall: ALLOW_CALL }, env);

  call(idA);
  call(idB);
  call(idA);
  call(idB);

  const stateDir = path.join(os.tmpdir(), 'dsh-bridge', 'hook-budget');
  const files = fs.existsSync(stateDir)
    ? fs.readdirSync(stateDir).filter((name) => name.endsWith('.json'))
    : [];
  const matched = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, file), 'utf8'));
      const ids = new Set([
        parsed.conversationId,
        ...Object.keys(parsed.conversations && typeof parsed.conversations === 'object' ? parsed.conversations : {}),
      ]);
      if (ids.has(idA) || ids.has(idB)) matched.push({ file, parsed });
    } catch {
      // Ignore unrelated/corrupt files in the shared temp directory.
    }
  }
  t.after(() => {
    for (const item of matched) {
      fs.rmSync(path.join(stateDir, item.file), { force: true });
    }
  });

  assert.equal(matched.length, 2, 'each conversation must own a separate default state file');
  const fileA = matched.find((item) => item.parsed.conversationId === idA);
  const fileB = matched.find((item) => item.parsed.conversationId === idB);
  assert.ok(fileA && fileB);
  assert.notEqual(fileA.file, fileB.file);
  assert.match(fileA.file, /^[0-9a-f]{16}\.json$/);
  assert.match(fileB.file, /^[0-9a-f]{16}\.json$/);
  assert.equal(fileA.parsed.toolRounds, 2);
  assert.equal(fileB.parsed.toolRounds, 2);
  assert.equal(fileA.parsed.conversations[idA].toolRounds, 2);
  assert.equal(fileB.parsed.conversations[idB].toolRounds, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(fileA.parsed.conversations, idB), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fileB.parsed.conversations, idA), false);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.endsWith('.tmp')), false);
});
