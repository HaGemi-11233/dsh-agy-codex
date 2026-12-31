/**
 * P0-5 Chunk G: unified context watermark config chain + real model inherit.
 *
 * Pure in-process tests (no child_process, no HOME writes):
 *   node --test --test-isolation=none tests/p0-5-watermark-and-inherit.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as core from '../dsh-plugin/lib/core/economy-core.mjs';
import {
  CLI_MODEL_OPTIONS,
  buildLocalAgyCliArgs,
  resolveCliModelSelection,
} from '../clients/agy-plugin/bin/lib/cli-sessions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** New numeric signature, always with an explicit empty env (host independent). */
function evaluateTokens(tokens, options = {}) {
  return core.evaluateContextWatermark(tokens, { env: {}, ...options });
}

/** Legacy object signature. */
function evaluateLegacy(tokens, options = {}) {
  return core.evaluateContextWatermark({ contextTokens: tokens, env: {}, ...options });
}

test('economy-core: default watermark boundaries and legacy object signature stay intact', () => {
  assert.deepEqual(core.readContextWatermarkConfig({}), {
    softWarnTokens: 65_000,
    softWarnMaxTokens: 80_000,
    hardStopTokens: 120_000,
    hardStopMaxTokens: 150_000,
    slimHandoffMaxBytes: 4_096,
  });

  assert.equal(evaluateTokens(64_999).level, 'ok');
  assert.equal(evaluateTokens(65_000).level, 'soft_warn');
  assert.equal(evaluateTokens(65_000).reason, 'soft_warn_threshold_reached');
  assert.equal(evaluateTokens(79_999).reason, 'soft_warn_threshold_reached');
  assert.equal(evaluateTokens(80_000).reason, 'soft_warn_high');
  assert.equal(evaluateTokens(119_999).level, 'soft_warn');
  assert.equal(evaluateTokens(120_000).level, 'hard_stop');
  assert.equal(evaluateTokens(120_000).reason, 'hard_stop_threshold_reached');
  assert.equal(evaluateTokens(149_999).level, 'hard_stop');
  assert.equal(evaluateTokens(150_000).reason, 'hard_stop_limit_reached');
  assert.equal(evaluateTokens(150_000).atHardLimit, true);

  const soft = evaluateLegacy(65_000);
  assert.equal(soft.level, 'soft_warn');
  assert.equal(soft.softWarnMin, 65_000);
  assert.equal(soft.hardStopMin, 120_000);
  assert.equal(soft.shouldCompact, true);
  assert.equal(soft.interruptAllowed, false);

  const inFlight = evaluateLegacy(120_000, { inFlightStep: true });
  assert.equal(inFlight.level, 'hard_stop');
  assert.equal(inFlight.interruptAllowed, false);
  assert.equal(inFlight.requiresSafeCheckpoint, true);
  assert.equal(inFlight.deferUntilSafeCheckpoint, true);

  const expired = evaluateLegacy(0, { ttlExpired: true });
  assert.equal(expired.level, 'hard_stop');
  assert.equal(expired.reason, 'ttl_expired');
  assert.equal(expired.atHardLimit, true);
});

test('economy-core: env layer overrides defaults, supports aliases and clamps hard > soft', () => {
  const env = {
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '1000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '2500',
  };
  const cfg = core.readContextWatermarkConfig(env);
  assert.equal(cfg.softWarnTokens, 1_000);
  assert.equal(cfg.hardStopTokens, 2_500);
  assert.equal(cfg.sources.softWarn, 'env');
  assert.equal(cfg.sources.hardStop, 'env');

  assert.equal(evaluateTokens(999, { env }).level, 'ok');
  assert.equal(evaluateTokens(1_000, { env }).level, 'soft_warn');
  assert.equal(evaluateTokens(2_499, { env }).level, 'soft_warn');
  assert.equal(evaluateTokens(2_500, { env }).level, 'hard_stop');

  const aliases = core.readContextWatermarkConfig({
    DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS: '600',
    DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS: '900',
  });
  assert.equal(aliases.softWarnTokens, 600);
  assert.equal(aliases.hardStopTokens, 900);

  const clamped = core.readContextWatermarkConfig({
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '5000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '5000',
  });
  assert.equal(clamped.softWarnTokens, 5_000);
  assert.equal(clamped.hardStopTokens, 5_001);
});

test('economy-core: user settings, effective snapshots, watermarks and presets resolve in order', () => {
  const nested = { modeBudget: { softWarnTokens: 10_000, maxContextTokens: 20_000 } };
  assert.equal(evaluateTokens(9_999, { settings: nested }).level, 'ok');
  assert.equal(evaluateTokens(10_000, { settings: nested }).level, 'soft_warn');
  assert.equal(evaluateTokens(20_000, { settings: nested }).level, 'hard_stop');

  const snapshot = {
    values: {
      'modeBudget.softWarnTokens': 10_000,
      'modeBudget.maxContextTokens': 20_000,
    },
  };
  assert.equal(evaluateTokens(10_000, { settings: snapshot }).level, 'soft_warn');
  assert.equal(evaluateTokens(20_000, { settings: snapshot }).level, 'hard_stop');

  // User overrides beat an effective values snapshot and the selected preset.
  const overridesWin = {
    basePreset: 'turbo',
    overrides: {
      'modeBudget.softWarnTokens': 1_000,
      'modeBudget.maxContextTokens': 2_000,
    },
    values: {
      'modeBudget.softWarnTokens': 70_000,
      'modeBudget.maxContextTokens': 140_000,
    },
  };
  assert.equal(evaluateTokens(999, { settings: overridesWin }).level, 'ok');
  assert.equal(evaluateTokens(1_000, { settings: overridesWin }).level, 'soft_warn');
  assert.equal(evaluateTokens(2_000, { settings: overridesWin }).level, 'hard_stop');

  // Preset-only settings fall back to the preset table (economy 40k / 80k).
  const economy = { values: { basePreset: 'economy' } };
  assert.equal(evaluateTokens(39_999, { settings: economy }).level, 'ok');
  assert.equal(evaluateTokens(40_000, { settings: economy }).level, 'soft_warn');
  assert.equal(evaluateTokens(80_000, { settings: economy }).level, 'hard_stop');

  const presetCfg = core.readContextWatermarkConfig({}, { settings: economy });
  assert.equal(presetCfg.softWarnTokens, 40_000);
  assert.equal(presetCfg.hardStopTokens, 80_000);
  assert.equal(presetCfg.sources.preset, 'economy');

  // options.watermarks is the direct user-override form and beats settings.
  const directWatermarks = { softWarnTokens: 5_000, maxContextTokens: 8_000 };
  assert.equal(
    evaluateTokens(5_000, { settings: nested, watermarks: directWatermarks }).level,
    'soft_warn',
  );
  assert.equal(
    evaluateTokens(8_000, { settings: nested, watermarks: directWatermarks }).level,
    'hard_stop',
  );

  // Explicit preset option works without a settings document.
  assert.equal(evaluateTokens(40_000, { preset: 'economy' }).level, 'soft_warn');
  assert.equal(evaluateTokens(80_000, { preset: 'economy' }).level, 'hard_stop');
});

test('economy-core: project > env > user > preset > default precedence chain', () => {
  const defaults = { env: {} };
  const userSettings = {
    basePreset: 'economy',
    overrides: {
      'modeBudget.softWarnTokens': 5_000,
      'modeBudget.maxContextTokens': 9_000,
    },
  };
  const presetOnly = { env: {}, settings: { values: { basePreset: 'economy' } } };
  const user = { env: {}, settings: userSettings };
  const envLayer = {
    env: {
      DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '3000',
      DSH_BRIDGE_CONTEXT_HARD_TOKENS: '7000',
    },
    settings: userSettings,
  };
  const projectLayer = {
    ...envLayer,
    projectConstraints: { softWarnTokens: 1_000, maxContextTokens: 2_000 },
  };

  assert.equal(evaluateTokens(64_999, defaults).level, 'ok');
  assert.equal(evaluateTokens(65_000, defaults).level, 'soft_warn');

  assert.equal(evaluateTokens(39_999, presetOnly).level, 'ok');
  assert.equal(evaluateTokens(40_000, presetOnly).level, 'soft_warn');
  assert.equal(evaluateTokens(80_000, presetOnly).level, 'hard_stop');

  assert.equal(evaluateTokens(4_999, user).level, 'ok');
  assert.equal(evaluateTokens(5_000, user).level, 'soft_warn');
  assert.equal(evaluateTokens(8_999, user).level, 'soft_warn');
  assert.equal(evaluateTokens(9_000, user).level, 'hard_stop');

  assert.equal(evaluateTokens(2_999, envLayer).level, 'ok');
  assert.equal(evaluateTokens(3_000, envLayer).level, 'soft_warn');
  assert.equal(evaluateTokens(6_999, envLayer).level, 'soft_warn');
  assert.equal(evaluateTokens(7_000, envLayer).level, 'hard_stop');

  assert.equal(evaluateTokens(999, projectLayer).level, 'ok');
  assert.equal(evaluateTokens(1_000, projectLayer).level, 'soft_warn');
  assert.equal(evaluateTokens(1_999, projectLayer).level, 'soft_warn');
  assert.equal(evaluateTokens(2_000, projectLayer).level, 'hard_stop');

  const cfg = core.readContextWatermarkConfig(envLayer.env, {
    settings: envLayer.settings,
    projectConstraints: projectLayer.projectConstraints,
  });
  assert.equal(cfg.softWarnTokens, 1_000);
  assert.equal(cfg.hardStopTokens, 2_000);
  assert.equal(cfg.sources.softWarn, 'project');
  assert.equal(cfg.sources.hardStop, 'project');

  // Single-object options form parses the same stack.
  const singleForm = core.readContextWatermarkConfig({
    env: envLayer.env,
    settings: envLayer.settings,
    projectConstraints: projectLayer.projectConstraints,
  });
  assert.equal(singleForm.softWarnTokens, 1_000);
  assert.equal(singleForm.hardStopTokens, 2_000);
});

test('economy-core: evaluateHandoffRoute forwards the unified watermark chain', () => {
  const env = {
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '1000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '7000',
  };
  const routed = core.evaluateHandoffRoute({ contextTokens: 7_000, env });
  assert.equal(routed.route, 'switch');
  assert.equal(routed.reason, 'context_hard_stop');
  assert.equal(routed.watermark.hardStopMin, 7_000);

  const kept = core.evaluateHandoffRoute({ contextTokens: 999, env });
  assert.equal(kept.route, 'keep');
  assert.equal(kept.watermark.level, 'ok');
});

test('cli-sessions: inherit / empty model never passes a --model parameter', () => {
  for (const value of [undefined, null, '', '   ', 'inherit', 'INHERIT', ' Inherit ']) {
    const selection = resolveCliModelSelection(value);
    assert.equal(selection.mode, 'inherit', `model=${JSON.stringify(value)}`);
    assert.equal(selection.passModelArg, false);
    assert.equal(selection.localModel, '');
    assert.equal(selection.bridgeModel, undefined);

    const args = buildLocalAgyCliArgs({
      conversationId: 'conv-1234',
      prompt: 'hello',
      model: value,
      settingsJson: '{"settings":true}',
    });
    assert.equal(args.includes('--model'), false, `no --model for ${JSON.stringify(value)}`);
    assert.equal(args[args.indexOf('--conversation') + 1], 'conv-1234');
    assert.equal(args[args.indexOf('--settings') + 1], '{"settings":true}');
    assert.equal(args[args.length - 2], '-p');
    assert.equal(args[args.length - 1], 'hello');
  }
});

test('cli-sessions: auto keeps legacy routing and explicit models pass through verbatim', () => {
  const auto = resolveCliModelSelection('auto');
  assert.equal(auto.mode, 'auto');
  assert.equal(auto.bridgeModel, 'auto');
  assert.equal(auto.localModel, 'gemini-4-hydrogen-medium');
  assert.equal(auto.passModelArg, true);
  const autoArgs = buildLocalAgyCliArgs({ prompt: 'p', model: 'auto', settingsJson: '{}' });
  assert.equal(autoArgs[autoArgs.indexOf('--model') + 1], 'gemini-4-hydrogen-medium');

  const cheap = resolveCliModelSelection('cheap');
  assert.equal(cheap.mode, 'explicit');
  assert.equal(cheap.bridgeModel, 'cheap');
  assert.equal(cheap.localModel, 'gemini-4-hydrogen-low');

  const explicit = resolveCliModelSelection('Gemini-4-Neon-High');
  assert.equal(explicit.mode, 'explicit');
  assert.equal(explicit.bridgeModel, 'Gemini-4-Neon-High');
  assert.equal(explicit.localModel, 'Gemini-4-Neon-High');
  const explicitArgs = buildLocalAgyCliArgs({
    prompt: 'p',
    model: 'Gemini-4-Neon-High',
    settingsJson: '{}',
  });
  assert.equal(explicitArgs[explicitArgs.indexOf('--model') + 1], 'Gemini-4-Neon-High');

  assert.equal(CLI_MODEL_OPTIONS.length, 6);
  assert.deepEqual(
    CLI_MODEL_OPTIONS.map((option) => option.value),
    ['', 'cheap', 'light', 'daily', 'audit', 'flagship'],
  );
});

test('codex repo: the three economy-core copies are byte-identical', () => {
  const copies = [
    path.join(ROOT, 'dsh-plugin', 'lib', 'core', 'economy-core.mjs'),
    path.join(ROOT, 'clients', 'agy-plugin', 'bin', 'lib', 'economy-core.mjs'),
    path.join(ROOT, 'clients', 'codex-plugin', 'bin', 'lib', 'economy-core.mjs'),
  ];
  const first = fs.readFileSync(copies[0]);
  for (const copy of copies.slice(1)) {
    assert.equal(first.equals(fs.readFileSync(copy)), true, `${copy} must stay byte-identical`);
  }
});
