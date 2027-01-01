/**
 * Batch A acceptance tests: shared settings single-writer alignment, AGY hook
 * consumption, native `agy_run` model passthrough, and true model receipts.
 *
 * Pure in-process tests (no child_process / spawn) using isolated temp dirs so
 * the real `$HOME` and `$DSH_HOME` are never touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_TOKEN_USAGE_MODE,
  SETTINGS_FILENAME,
  SETTINGS_SCOPE,
  SNAPSHOT_FILENAME,
  TOKEN_USAGE_MODES,
  ensureSharedSettingsSnapshot,
  patchSharedSettings,
  readSharedSettings,
  readSharedSettingsSnapshot,
  rebuildSharedSettingsSnapshot,
  resolveSettingsPaths,
  writeJsonAtomic,
} from '../dsh-plugin/lib/core/plugin-settings.mjs';
import { processPostInvocation } from '../clients/agy-plugin/bin/hook-post-invocation.mjs';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import { AgyDriver } from '../dsh-plugin/lib/drivers/agy/agy-driver.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'dsh-plugin', 'index.js')).href;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a1-a2-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort cleanup */
    }
  });
  return dir;
}

function isolatedEnv(root) {
  const dshHome = path.join(root, 'dsh-home');
  return {
    DSH_BRIDGE_DSH_HOME: dshHome,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: path.join(root, 'cursors'),
  };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function transcriptFile(root, name, events) {
  const file = path.join(root, name);
  fs.writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
  return file;
}

function nonFinalTranscript(root) {
  return transcriptFile(root, 'non-final.jsonl', [
    { type: 'USER_INPUT', content: 'hi' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      cache_read_tokens: 100,
      input_tokens: 10,
      output_tokens: 5,
      tool_calls: [{ name: 'run_command' }],
    },
  ]);
}

function finalTranscript(root) {
  return transcriptFile(root, 'final.jsonl', [
    { type: 'USER_INPUT', content: 'hi' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      cache_read_tokens: 100,
      input_tokens: 10,
      output_tokens: 5,
      content: 'done',
      tool_calls: [],
    },
  ]);
}

/* ------------------------------------------------------------------ *
 * A-1: shared settings document + snapshot
 * ------------------------------------------------------------------ */

test('A1: four tokenUsageMode values persist and read back through the shared document', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);
  assert.equal(paths.settingsPath, path.join(env.DSH_BRIDGE_DSH_HOME, SETTINGS_FILENAME));
  assert.equal(paths.snapshotPath, path.join(env.DSH_BRIDGE_DSH_HOME, SNAPSHOT_FILENAME));

  let revision = 0;
  for (const mode of TOKEN_USAGE_MODES) {
    const result = patchSharedSettings({ tokenUsageMode: mode }, { expectedRevision: revision, env });
    assert.equal(result.ok, true, `mode ${mode} must be accepted`);
    assert.equal(result.code, 'OK');
    revision = result.revision;
    const document = readSharedSettings({ env });
    assert.equal(document.tokenUsageMode, mode);
    assert.equal(document.revision, revision);
    assert.equal(document.source, 'settings');
    assert.equal(document.valid, true);
  }
  assert.deepEqual([...TOKEN_USAGE_MODES], ['both', 'turn', 'step', 'off']);
  assert.equal(DEFAULT_TOKEN_USAGE_MODE, 'both');
});

test('A1: readSharedSettings is read-only and preserves unknown end fields and progressRules objects', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);
  const rich = {
    schemaVersion: 1,
    revision: 41,
    presetVersion: 3,
    updatedAt: '2026-12-30T00:00:00.000Z',
    tokenUsageMode: 'step',
    progressRules: {
      enabled: true,
      thresholds: { warn: 2, hard: 5 },
      nested: { keep: 'yes' },
    },
    otherEnd: { tokenUsageMode: 'off', values: [1, 2, 3] },
    futureField: 'keep-me',
  };
  writeJson(paths.settingsPath, rich);
  const before = fs.readFileSync(paths.settingsPath, 'utf8');

  const document = readSharedSettings({ env });
  assert.equal(fs.readFileSync(paths.settingsPath, 'utf8'), before, 'read must not write');
  assert.equal(document.revision, 41);
  assert.equal(document.presetVersion, 3);
  assert.equal(document.source, 'settings');
  assert.equal(document.valid, true);
  assert.deepEqual(document.progressRules, rich.progressRules);
  assert.deepEqual(document.otherEnd, rich.otherEnd);
  assert.equal(document.futureField, 'keep-me');
  assert.equal(document.snapshotPath, paths.snapshotPath);

  const patched = patchSharedSettings(
    {
      tokenUsageMode: 'turn',
      progressRules: { thresholds: { warn: 3 } },
      otherEnd: { added: true },
    },
    { expectedRevision: 41, env },
  );
  assert.equal(patched.ok, true, patched.error);
  assert.equal(patched.revision, 42);
  const after = readJson(paths.settingsPath);
  assert.equal(after.revision, 42);
  assert.equal(after.tokenUsageMode, 'turn');
  assert.deepEqual(after.progressRules, {
    enabled: true,
    thresholds: { warn: 3, hard: 5 },
    nested: { keep: 'yes' },
  });
  assert.deepEqual(after.otherEnd, { tokenUsageMode: 'off', values: [1, 2, 3], added: true });
  assert.equal(after.futureField, 'keep-me');
  assert.equal(after.presetVersion, 3);
  assert.equal(readSharedSettings({ env }).tokenUsageMode, 'turn');
});

test('A1: legacy settings are read-only migrated only while the new file is missing', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);
  const legacy = {
    revision: 2,
    presetVersion: 2,
    tokenUsageMode: 'turn',
    progressRules: { legacy: true },
    legacyOnly: 'keep',
  };
  writeJson(paths.legacyPath, legacy);
  const legacyBefore = fs.readFileSync(paths.legacyPath, 'utf8');

  const document = readSharedSettings({ env });
  assert.equal(document.tokenUsageMode, 'turn');
  assert.equal(document.revision, 2);
  assert.equal(document.source, 'legacy');
  assert.equal(document.legacy, true);
  assert.equal(document.migrated, true);
  assert.equal(fs.existsSync(paths.settingsPath), false, 'read must not create the new file');
  assert.equal(fs.existsSync(paths.snapshotPath), false, 'read must not create a snapshot');

  const ensured = ensureSharedSettingsSnapshot({ env });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.rebuilt, true);
  assert.equal(fs.existsSync(paths.settingsPath), false, 'snapshot rebuild must not migrate truth');
  const snapshot = readJson(paths.snapshotPath);
  assert.deepEqual(snapshot.values, {
    tokenUsageMode: 'turn',
    softWarnTokens: 65000, hardStopTokens: 120000, roundLimit: 20, advisoryHeavyIoStreak: 4, readGuardDedup: true,
    progressRules: { legacy: true },
  });

  const migrated = patchSharedSettings({ tokenUsageMode: 'step' }, { expectedRevision: 2, env });
  assert.equal(migrated.ok, true);
  assert.equal(migrated.legacyMigrated, true);
  assert.equal(migrated.revision, 3);
  assert.equal(readSharedSettings({ env }).source, 'settings');
  assert.equal(readSharedSettings({ env }).tokenUsageMode, 'step');
  assert.equal(fs.readFileSync(paths.legacyPath, 'utf8'), legacyBefore, 'legacy file is never modified');
});

test('A1: stale revision conflicts without writing and a fresh revision succeeds', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);

  const first = patchSharedSettings({ tokenUsageMode: 'both' }, { expectedRevision: 0, env });
  assert.equal(first.ok, true);
  assert.equal(first.revision, 1);
  const before = fs.readFileSync(paths.settingsPath, 'utf8');

  const stale = patchSharedSettings({ tokenUsageMode: 'off' }, { expectedRevision: 0, env });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'REVISION_CONFLICT');
  assert.equal(stale.expectedRevision, 0);
  assert.equal(stale.actualRevision, 1);
  assert.equal(fs.readFileSync(paths.settingsPath, 'utf8'), before, 'conflict must not write');
  assert.equal(readSharedSettings({ env }).tokenUsageMode, 'both');

  const next = patchSharedSettings({ tokenUsageMode: 'off' }, { expectedRevision: 1, env });
  assert.equal(next.ok, true);
  assert.equal(next.revision, 2);
  assert.equal(readSharedSettings({ env }).tokenUsageMode, 'off');
});

test('A1: write failure returns WRITE_FAILED and preserves the original document', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);

  const created = patchSharedSettings({ tokenUsageMode: 'step' }, { expectedRevision: 0, env });
  assert.equal(created.ok, true);
  const before = fs.readFileSync(paths.settingsPath, 'utf8');
  const snapshotBefore = fs.readFileSync(paths.snapshotPath, 'utf8');

  const failed = patchSharedSettings(
    { tokenUsageMode: 'off' },
    {
      expectedRevision: 1,
      env,
      atomicWriter: (_targetPath, _value, context) => {
        if (context && context.kind === 'settings') {
          return { ok: false, code: 'WRITE_FAILED', error: 'injected write failure' };
        }
        return { ok: true, code: 'OK' };
      },
    },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'WRITE_FAILED');
  assert.equal(failed.preserved, true);
  assert.equal(fs.readFileSync(paths.settingsPath, 'utf8'), before);
  assert.equal(fs.readFileSync(paths.snapshotPath, 'utf8'), snapshotBefore);
  const document = readSharedSettings({ env });
  assert.equal(document.tokenUsageMode, 'step');
  assert.equal(document.revision, 1);

  const directoryTarget = path.join(root, 'is-a-directory');
  fs.mkdirSync(directoryTarget);
  const direct = writeJsonAtomic(directoryTarget, { value: 1 });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'WRITE_FAILED');
  assert.equal(fs.statSync(directoryTarget).isDirectory(), true);

  const settingsDirectory = path.dirname(paths.settingsPath);
  assert.deepEqual(
    fs.readdirSync(settingsDirectory).filter((name) => name.endsWith('.tmp')),
    [],
    'failed writes must clean up temporary files',
  );
});

test('A1: effective snapshot is derived synchronously, validated and rebuilt from truth', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);
  const truth = {
    schemaVersion: 1,
    revision: 9,
    presetVersion: 4,
    updatedAt: '2026-12-30T01:02:03.000Z',
    tokenUsageMode: 'step',
    progressRules: { a: { b: 1 } },
    otherEnd: { ignore: true },
  };
  writeJson(paths.settingsPath, truth);
  const truthBefore = fs.readFileSync(paths.settingsPath, 'utf8');

  const ensured = ensureSharedSettingsSnapshot({ env });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.rebuilt, true);
  assert.equal(fs.readFileSync(paths.settingsPath, 'utf8'), truthBefore, 'truth must stay read-only');
  const snapshot = readJson(paths.snapshotPath);
  assert.deepEqual(snapshot, {
    schemaVersion: 1,
    revision: 9,
    presetVersion: 4,
    scope: SETTINGS_SCOPE,
    updatedAt: '2026-12-30T01:02:03.000Z',
    values: { tokenUsageMode: 'step', progressRules: { a: { b: 1 } }, softWarnTokens: 65000, hardStopTokens: 120000, roundLimit: 20, advisoryHeavyIoStreak: 4, readGuardDedup: true },
  });

  const current = ensureSharedSettingsSnapshot({ env });
  assert.equal(current.ok, true);
  assert.equal(current.rebuilt, false);
  assert.equal(current.reason, 'up-to-date');

  fs.rmSync(paths.snapshotPath);
  const rebuilt = ensureSharedSettingsSnapshot({ env });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.rebuilt, true);
  assert.equal(readSharedSettingsSnapshot({ env }).revision, 9);

  fs.writeFileSync(paths.snapshotPath, '{broken', 'utf8');
  assert.equal(ensureSharedSettingsSnapshot({ env }).rebuilt, true);

  const stale = { ...truth, revision: 10, tokenUsageMode: 'off', updatedAt: '2026-12-30T02:00:00.000Z' };
  writeJson(paths.settingsPath, stale);
  const refreshed = ensureSharedSettingsSnapshot({ env });
  assert.equal(refreshed.rebuilt, true);
  assert.equal(readSharedSettingsSnapshot({ env }).revision, 10);
  assert.equal(readSharedSettingsSnapshot({ env }).values.tokenUsageMode, 'off');

  fs.rmSync(paths.snapshotPath);
  const forced = rebuildSharedSettingsSnapshot({ env });
  assert.equal(forced.ok, true);
  assert.equal(forced.snapshot.revision, 10);
  assert.equal(forced.snapshot.values.tokenUsageMode, 'off');
});

test('A1: plugin index loads fail-open and explicit updates require a revision', async (t) => {
  const mod = await import(INDEX_URL);
  assert.equal(typeof mod.apply, 'function');
  assert.equal(typeof mod.name, 'string');
  assert.ok(mod.Config === undefined || typeof mod.Config === 'function');

  if (mod.Config) {
    const value = mod.Config({
      tokenUsageMode: 'off',
      progressRules: { enabled: true, threshold: 2 },
      port: 47821,
    });
    assert.equal(value.tokenUsageMode, 'off');
    assert.deepEqual(value.progressRules, { enabled: true, threshold: 2 });
    assert.equal(value.port, 47821);
    assert.throws(() => mod.Config({ tokenUsageMode: 'bogus' }));
  }

  assert.equal(typeof mod.updateSharedSettings, 'function');
  const missingRevision = mod.updateSharedSettings({ tokenUsageMode: 'step' }, {});
  assert.equal(missingRevision.ok, false);
  assert.equal(missingRevision.code, 'REVISION_REQUIRED');

  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const updated = mod.updateSharedSettings({ tokenUsageMode: 'turn' }, { expectedRevision: 0, env });
  assert.equal(updated.ok, true);
  assert.equal(updated.revision, 1);
  assert.equal(readSharedSettings({ env }).tokenUsageMode, 'turn');

  const unsupported = mod.updateSharedSettings(
    { otherEnd: { nope: true } },
    { expectedRevision: 1, env },
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'UNSUPPORTED_SETTING');
  assert.equal(readSharedSettings({ env }).revision, 1);
});

/* ------------------------------------------------------------------ *
 * A-1: hook consumes env > shared snapshot/truth > both
 * ------------------------------------------------------------------ */

test('A1: hook-post-invocation resolves env override, shared settings, and fallback both', (t) => {
  const root = makeTempDir(t);
  const env = isolatedEnv(root);
  const paths = resolveSettingsPaths(env);
  const nonFinal = nonFinalTranscript(root);
  const final = finalTranscript(root);

  const created = patchSharedSettings({ tokenUsageMode: 'step' }, { expectedRevision: 0, env });
  assert.equal(created.ok, true);
  assert.equal(created.snapshotWritten, true);
  const settingsBefore = fs.readFileSync(paths.settingsPath, 'utf8');
  const snapshotBefore = fs.readFileSync(paths.snapshotPath, 'utf8');

  const nonFinalInput = { transcriptPath: nonFinal, initialNumSteps: 2 };
  const stepResult = processPostInvocation(nonFinalInput, env);
  assert.ok(
    stepResult.injectSteps &&
      stepResult.injectSteps[0].systemMessage.metadata.user_markdown.length > 0,
    'shared step mode must produce a step line',
  );
  assert.equal(fs.readFileSync(paths.settingsPath, 'utf8'), settingsBefore);
  assert.equal(fs.readFileSync(paths.snapshotPath, 'utf8'), snapshotBefore);

  assert.deepEqual(
    processPostInvocation(nonFinalInput, { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'off' }),
    {},
    'env off overrides shared step',
  );
  assert.deepEqual(
    processPostInvocation(nonFinalInput, { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'both' }),
    {},
    'env both hides non-final textless steps',
  );
  assert.deepEqual(
    processPostInvocation(nonFinalInput, { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'turn' }),
    {},
    'env turn hides non-final steps',
  );
  assert.ok(
    processPostInvocation(nonFinalInput, env).injectSteps,
    'removing the env override restores the saved shared step mode',
  );

  const tampered = readJson(paths.snapshotPath);
  tampered.values.tokenUsageMode = 'off';
  writeJson(paths.snapshotPath, tampered);
  assert.ok(
    processPostInvocation(nonFinalInput, env).injectSteps,
    'a snapshot that disagrees with truth is not trusted',
  );
  ensureSharedSettingsSnapshot({ env });
  assert.equal(readSharedSettingsSnapshot({ env }).values.tokenUsageMode, 'step');

  const toBoth = patchSharedSettings({ tokenUsageMode: 'both' }, { expectedRevision: 1, env });
  assert.equal(toBoth.ok, true);
  const finalInput = { transcriptPath: final, initialNumSteps: 2 };
  assert.ok(
    processPostInvocation(finalInput, env).injectSteps,
    'saved shared both mode surfaces the final turn summary',
  );
  assert.deepEqual(
    processPostInvocation(finalInput, { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'off' }),
    {},
  );

  const emptyRoot = makeTempDir(t);
  const emptyEnv = {
    DSH_BRIDGE_SETTINGS_FILE: path.join(emptyRoot, 'missing-settings.json'),
    DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: path.join(emptyRoot, 'cursors'),
  };
  assert.ok(
    processPostInvocation(finalInput, emptyEnv).injectSteps,
    'with no env or shared settings the default both mode applies',
  );
});

/* ------------------------------------------------------------------ *
 * A-2/A-3: agy_run model passthrough + true model receipts
 * ------------------------------------------------------------------ */

test('A3: native agy_run accepts and forwards model without UNEXPECTED_PARAMETER', async (t) => {
  const root = makeTempDir(t);
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const calls = [];
  const agyDriver = {
    async probe() {
      return { available: true, provider: 'agy', binPath: 'fake-agy', version: '1.0.0' };
    },
    async consult(payload) {
      calls.push(payload);
      return { ok: true, provider: 'agy', text: 'done' };
    },
  };
  const ctx = {
    tools: {
      register(definition) {
        this.registered.push(definition);
      },
      registered: [],
    },
  };
  const handle = await registerUnifiedDshTools(ctx, {
    store: { listWorkspaces: () => [workspace] },
    agyDriver,
    codexDriver: null,
    peerTools: true,
    probes: {
      agy: { available: true, provider: 'agy' },
      codex: { available: false, provider: 'codex' },
    },
  });
  const agyRun = handle.tools.get('agy_run');
  assert.ok(agyRun, 'agy_run must be registered');
  assert.equal(agyRun.parameters.properties.model.type, 'string');
  assert.equal(agyRun.inputSchema.properties.model.type, 'string');

  const result = await agyRun.handler({
    prompt: 'hello',
    cwd: workspace,
    model: 'gemini-4-carbon-medium',
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'gemini-4-carbon-medium');
  assert.equal(calls[0].prompt, 'hello');
  assert.equal(calls[0].mode, 'agy_run');
  assert.equal(calls[0].sandboxMode, 'read-only');
  assert.equal(calls[0].approvalPolicy, 'never');

  const rejected = await agyRun.handler({
    prompt: 'hello',
    cwd: workspace,
    model: 'gemini-4-carbon-medium',
    bogus: true,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'UNEXPECTED_PARAMETER');
  assert.equal(calls.length, 1, 'rejected parameters must not reach the driver');
});

test('A3: agy-driver separates requestedModel from confirmedModel and explains substitutions', async (t) => {
  const root = makeTempDir(t);
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const calls = [];
  let runnerResult = { text: 'ok' };
  const driver = new AgyDriver({
    probeFn: () => ({ available: true, provider: 'agy', binPath: 'fake-agy', version: '1.0.0' }),
    runnerFn: async (input) => {
      calls.push(input);
      return runnerResult;
    },
    allowedWorkspaces: [workspace],
  });

  runnerResult = { text: 'unreported' };
  const unconfirmed = await driver.consult({ prompt: 'p', cwd: workspace, model: 'model-a' });
  assert.equal(unconfirmed.ok, true);
  assert.equal(calls[0].model, 'model-a');
  const modelFlag = calls[0].args.indexOf('--model');
  assert.ok(modelFlag >= 0);
  assert.equal(calls[0].args[modelFlag + 1], 'model-a');
  assert.equal(unconfirmed.requestedModel, 'model-a');
  assert.equal(unconfirmed.confirmedModel, null);
  assert.equal(unconfirmed.model, null);
  assert.equal(unconfirmed.modelConfirmationStatus, 'unconfirmed');
  assert.equal(typeof unconfirmed.substitutionReason, 'string');
  assert.match(unconfirmed.substitutionReason, /model-a/);

  runnerResult = { text: 'reported', model: 'model-a' };
  const confirmed = await driver.consult({ prompt: 'p', cwd: workspace, model: 'model-a' });
  assert.equal(confirmed.requestedModel, 'model-a');
  assert.equal(confirmed.confirmedModel, 'model-a');
  assert.equal(confirmed.model, 'model-a');
  assert.equal(confirmed.modelConfirmationStatus, 'confirmed');
  assert.equal(confirmed.substitutionReason, null);

  runnerResult = { text: 'substituted', model: 'model-b' };
  const substituted = await driver.consult({ prompt: 'p', cwd: workspace, model: 'model-a' });
  assert.equal(substituted.requestedModel, 'model-a');
  assert.equal(substituted.confirmedModel, 'model-b');
  assert.equal(substituted.model, 'model-b');
  assert.equal(substituted.modelConfirmationStatus, 'confirmed');
  assert.match(substituted.substitutionReason, /model-b/);
  assert.match(substituted.substitutionReason, /model-a/);

  runnerResult = { text: 'explicit', confirmedModel: 'model-c' };
  const explicit = await driver.consult({ prompt: 'p', cwd: workspace, model: 'model-a' });
  assert.equal(explicit.confirmedModel, 'model-c');
  assert.equal(explicit.modelConfirmationStatus, 'confirmed');
  assert.match(explicit.substitutionReason, /model-c/);
});
