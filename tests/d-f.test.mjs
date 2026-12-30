/**
 * D-F (Batch D / Wave 0 / Chunk F) acceptance for the tri bridge:
 * unified gray-release switches (`pilots.*`) + tri-state capability policy.
 *
 * Every filesystem test uses an isolated temp tree; the real HOME / DSH_HOME
 * are never read or written, and no child processes are spawned.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CAPABILITY_STATES,
  PILOT_DEFINITIONS,
  PILOT_IDS,
  PILOT_KEYS,
  SETTINGS_PRESETS,
  applyPresetSwitch,
  invalidatePilotEvidence,
  isPilotEffectiveActive,
  parsePilotEnvBoolean,
  patchSharedSettings,
  previewPresetSwitch,
  readPilotEvidence,
  readSharedSettings,
  resolvePilotEvidencePath,
  resolveSettingsView,
  resolvePilotsState,
  restoreSettingsInheritance,
  writePilotEvidence,
} from '../dsh-plugin/lib/core/plugin-settings.mjs';

const PILOT_KEYS_EXPECTED = [
  'pilots.asyncEventWake',
  'pilots.codexLongWait',
  'pilots.bridgeCapsule',
  'pilots.autoArchiveOldSession',
];
const PILOT_IDS_EXPECTED = [
  'asyncEventWake',
  'codexLongWait',
  'bridgeCapsule',
  'autoArchiveOldSession',
];
const GROUP_IDS = [
  'mode_budget',
  'collab_wait',
  'model_scene',
  'security_perms',
  'diagnostics',
];
const GROUP_LABELS = ['工作模式与预算', '协作与等待', '模型与场景', '安全与权限', '连接与诊断'];
const VIEW_FIELD_KEYS = [
  'appliesWhen',
  'effectiveValue',
  'group',
  'key',
  'pinned',
  'savedValue',
  'source',
];
const PILOT_VIEW_KEYS = [
  'capabilityState',
  'effectiveActive',
  'effectiveEnabled',
  'enabled',
  'envVar',
  'expiresAt',
  'key',
  'label',
  'pilotId',
  'reasonCode',
  'source',
  'verifiedAt',
];

function isolate(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-df-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort cleanup */
    }
  });
  const homeDir = path.join(root, 'home');
  const env = {
    DSH_BRIDGE_DSH_HOME: path.join(root, 'dsh-home'),
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
  const settingsFile = path.join(root, 'settings', 'dsh-bridge-settings.json');
  const runtimeDir = path.join(root, 'runtime');
  const opts = { env, homeDir, settingsFile };
  return { root, homeDir, env, settingsFile, runtimeDir, opts };
}

const STATES = { dsh: true, agy: true, codex: true };

/* ------------------------------------------------------------------ *
 * 1. defaults + unified schema shape
 * ------------------------------------------------------------------ */

test('D-F 1: four pilots are registered default-off with seven-key fields and five groups', (t) => {
  const { env, settingsFile, runtimeDir } = isolate(t);

  assert.deepEqual(PILOT_KEYS, PILOT_KEYS_EXPECTED);
  assert.deepEqual(PILOT_IDS, PILOT_IDS_EXPECTED);
  assert.deepEqual(CAPABILITY_STATES, ['verified', 'unverified', 'unsupported', 'degraded']);
  assert.equal(PILOT_DEFINITIONS.length, 4);
  for (const definition of PILOT_DEFINITIONS) {
    assert.equal(definition.group, 'diagnostics');
    assert.equal(definition.default, false);
    assert.equal(definition.type, 'boolean');
    assert.ok(definition.env.includes(definition.envVar));
    assert.match(definition.envVar, /^DSH_BRIDGE_PILOT_/);
    assert.equal(typeof definition.label, 'string');
    assert.ok(definition.label.length > 0);
  }

  for (const raw of ['1', 'true', 'TRUE', 'yes', 'on']) {
    const parsed = parsePilotEnvBoolean(raw);
    assert.equal(parsed.value, true, `expected true for ${raw}`);
    assert.equal(parsed.invalidEnv, false);
  }
  for (const raw of ['0', 'false', 'FALSE', 'no', 'off']) {
    const parsed = parsePilotEnvBoolean(raw);
    assert.equal(parsed.value, false, `expected false for ${raw}`);
    assert.equal(parsed.invalidEnv, false);
  }
  for (const raw of ['enabled', 'disabled', 'maybe', '2']) {
    const parsed = parsePilotEnvBoolean(raw);
    assert.equal(parsed.value, false, `invalid ${raw} must fail closed`);
    assert.equal(parsed.invalidEnv, true, `invalid ${raw} must be flagged`);
  }

  const view = resolveSettingsView(
    { basePreset: 'balanced', overrides: {} },
    env,
    STATES,
    null,
    { runtimeDir },
  );

  assert.deepEqual(view.groups.map((group) => group.id), GROUP_IDS);
  assert.deepEqual(view.groups.map((group) => group.label), GROUP_LABELS);
  assert.equal(view.groups[4].advanced, true);
  for (const group of view.groups.slice(0, 4)) assert.equal(group.advanced, false);

  const byKey = Object.fromEntries(view.fields.map((field) => [field.key, field]));
  for (const field of view.fields) {
    assert.deepEqual(Object.keys(field).sort(), VIEW_FIELD_KEYS);
  }
  for (const key of PILOT_KEYS_EXPECTED) {
    const field = byKey[key];
    assert.ok(field, `missing field ${key}`);
    assert.equal(field.group, 'diagnostics');
    assert.equal(field.savedValue, false);
    assert.equal(field.effectiveValue, false);
    assert.equal(field.source, 'default');
    assert.equal(field.pinned, false);
    assert.equal(field.appliesWhen, 'restart');
  }

  assert.equal(typeof view.pilots, 'object');
  assert.deepEqual(Object.keys(view.pilots).sort(), PILOT_IDS_EXPECTED.slice().sort());
  const expectedReasons = {
    asyncEventWake: 'COMPOSER_PROBE_MISSING',
    codexLongWait: 'HOST_BUDGET_UNPROVEN',
    bridgeCapsule: 'CONVERSATION_SERVICE_UNVERIFIED',
    autoArchiveOldSession: 'SENT_EVIDENCE_REQUIRED',
  };
  for (const id of PILOT_IDS_EXPECTED) {
    const pilot = view.pilots[id];
    assert.deepEqual(Object.keys(pilot).sort(), PILOT_VIEW_KEYS);
    assert.equal(pilot.key, `pilots.${id}`);
    assert.equal(pilot.pilotId, id);
    assert.equal(pilot.enabled, false);
    assert.equal(pilot.effectiveEnabled, false);
    assert.equal(pilot.source, 'default');
    assert.equal(pilot.capabilityState, 'unverified');
    assert.equal(pilot.effectiveActive, false);
    assert.equal(pilot.reasonCode, expectedReasons[id]);
    assert.equal(pilot.verifiedAt, null);
    assert.equal(pilot.expiresAt, null);
    assert.equal(isPilotEffectiveActive(view, `pilots.${id}`), false);
    assert.equal(isPilotEffectiveActive(view.pilots, id), false);
  }
  assert.equal(view.pilots.asyncEventWake.envVar, 'DSH_BRIDGE_PILOT_ASYNC_EVENT_WAKE');
  assert.equal(view.pilots.codexLongWait.envVar, 'DSH_BRIDGE_PILOT_CODEX_LONG_WAIT');
  assert.equal(view.pilots.bridgeCapsule.envVar, 'DSH_BRIDGE_PILOT_BRIDGE_CAPSULE');
  assert.equal(
    view.pilots.autoArchiveOldSession.envVar,
    'DSH_BRIDGE_PILOT_AUTO_ARCHIVE_OLD_SESSION',
  );
  assert.equal(fs.existsSync(settingsFile), false, 'read-only resolve must not create files');
});

/* ------------------------------------------------------------------ *
 * 2. preset isolation + inheritance restore
 * ------------------------------------------------------------------ */

test('D-F 2: presets never contain pilots and preset switches preserve pilot overrides', (t) => {
  const { env, runtimeDir, opts } = isolate(t);

  for (const presetId of ['economy', 'balanced', 'turbo']) {
    const values = SETTINGS_PRESETS[presetId].values;
    for (const key of Object.keys(values)) {
      assert.equal(
        key.startsWith('pilots.'),
        false,
        `${presetId} must not include pilot key ${key}`,
      );
    }
  }

  const doc = {
    basePreset: 'economy',
    overrides: {
      'pilots.asyncEventWake': true,
      'pilots.codexLongWait': false,
      'pilots.bridgeCapsule': true,
      'pilots.autoArchiveOldSession': true,
      'modeBudget.maxRounds': 4,
    },
    pinnedKeys: [],
    tokenUsageMode: 'both',
  };

  for (const target of ['turbo', 'balanced', 'economy']) {
    const preview = previewPresetSwitch(doc, target, env);
    for (const key of PILOT_KEYS_EXPECTED) {
      assert.equal(
        preview.willChange.includes(key),
        false,
        `${target}: willChange must exclude ${key}`,
      );
    }
    if (target !== 'economy') {
      assert.ok(
        preview.willChange.includes('modeBudget.maxRounds'),
        'unpinned preset override still previews as changing',
      );
    }

    const switched = applyPresetSwitch(doc, target);
    assert.equal(switched.basePreset, target);
    for (const key of PILOT_KEYS_EXPECTED) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(switched.overrides, key),
        true,
        `${target}: must preserve ${key}`,
      );
      assert.equal(switched.overrides[key], doc.overrides[key]);
    }
    assert.equal(
      Object.prototype.hasOwnProperty.call(switched.overrides, 'modeBudget.maxRounds'),
      false,
      `${target}: unpinned preset override is dropped`,
    );
  }

  const turbo = applyPresetSwitch(doc, 'turbo');
  const conservative = applyPresetSwitch(turbo, 'economy');
  const turboAgain = applyPresetSwitch(conservative, 'turbo');
  for (const key of PILOT_KEYS_EXPECTED) {
    assert.equal(turboAgain.overrides[key], doc.overrides[key]);
  }

  const restored = restoreSettingsInheritance(turboAgain, 'pilots.asyncEventWake');
  assert.equal(
    Object.prototype.hasOwnProperty.call(restored.overrides, 'pilots.asyncEventWake'),
    false,
  );
  assert.equal(restored.overrides['pilots.bridgeCapsule'], true);
  assert.equal(restored.overrides['pilots.autoArchiveOldSession'], true);
  assert.equal(restored.basePreset, 'turbo');

  const restoredView = resolveSettingsView(restored, env, STATES, null, { runtimeDir });
  const restoredField = restoredView.fields.find(
    (field) => field.key === 'pilots.asyncEventWake',
  );
  assert.equal(restoredField.savedValue, false);
  assert.equal(restoredField.effectiveValue, false);
  assert.equal(restoredField.source, 'default');
  assert.equal(restoredView.pilots.asyncEventWake.enabled, false);
  assert.equal(restoredView.pilots.asyncEventWake.source, 'default');
  assert.equal(restoredView.pilots.asyncEventWake.effectiveActive, false);

  const created = patchSharedSettings(
    { basePreset: 'balanced', overrides: { 'pilots.asyncEventWake': true } },
    { ...opts, expectedRevision: 0 },
  );
  assert.equal(created.ok, true, JSON.stringify(created));
  const stored = readSharedSettings(opts);
  assert.equal(stored.overrides['pilots.asyncEventWake'], true);
  const switchedStored = applyPresetSwitch(stored, 'turbo');
  const patched = patchSharedSettings(
    { basePreset: switchedStored.basePreset, overrides: switchedStored.overrides },
    { ...opts, expectedRevision: stored.revision },
  );
  assert.equal(patched.ok, true, JSON.stringify(patched));
  assert.equal(readSharedSettings(opts).overrides['pilots.asyncEventWake'], true);
});

/* ------------------------------------------------------------------ *
 * 3. ENV precedence and fail-closed invalid inputs
 * ------------------------------------------------------------------ */

test('D-F 3: ENV overrides saved pilots without polluting disk; invalid values fail closed', (t) => {
  const { env, runtimeDir, settingsFile, opts } = isolate(t);
  const doc = {
    basePreset: 'balanced',
    overrides: {
      'pilots.asyncEventWake': true,
      'pilots.codexLongWait': true,
      'pilots.bridgeCapsule': true,
      'pilots.autoArchiveOldSession': true,
    },
    pinnedKeys: [],
  };
  const pilotEnv = {
    ...env,
    DSH_BRIDGE_PILOT_ASYNC_EVENT_WAKE: '1',
    DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: 'off',
    DSH_BRIDGE_PILOT_BRIDGE_CAPSULE: 'maybe',
  };
  const verified = {
    asyncEventWake: 'verified',
    codexLongWait: 'verified',
    bridgeCapsule: 'verified',
    autoArchiveOldSession: 'verified',
  };

  const view = resolveSettingsView(doc, pilotEnv, STATES, null, {
    runtimeDir,
    capabilityOverrides: verified,
  });
  assert.equal(view.pilots.asyncEventWake.enabled, true);
  assert.equal(view.pilots.asyncEventWake.effectiveEnabled, true);
  assert.equal(view.pilots.asyncEventWake.source, 'env');
  assert.equal(view.pilots.asyncEventWake.capabilityState, 'verified');
  assert.equal(view.pilots.asyncEventWake.effectiveActive, true);
  assert.equal(isPilotEffectiveActive(view, 'pilots.asyncEventWake'), true);

  assert.equal(view.pilots.codexLongWait.effectiveEnabled, false);
  assert.equal(view.pilots.codexLongWait.source, 'env');
  assert.equal(view.pilots.codexLongWait.effectiveActive, false);

  assert.equal(view.pilots.bridgeCapsule.effectiveEnabled, false);
  assert.equal(view.pilots.bridgeCapsule.source, 'env');
  assert.equal(view.pilots.bridgeCapsule.effectiveActive, false);
  assert.equal(view.pilots.bridgeCapsule.reasonCode, 'INVALID_ENV_VALUE');

  assert.equal(view.pilots.autoArchiveOldSession.effectiveEnabled, true);
  assert.equal(view.pilots.autoArchiveOldSession.source, 'override');
  assert.equal(view.pilots.autoArchiveOldSession.effectiveActive, true);

  const byKey = Object.fromEntries(view.fields.map((field) => [field.key, field]));
  assert.equal(byKey['pilots.asyncEventWake'].savedValue, true);
  assert.equal(byKey['pilots.asyncEventWake'].effectiveValue, true);
  assert.equal(byKey['pilots.asyncEventWake'].source, 'env');
  assert.equal(byKey['pilots.codexLongWait'].effectiveValue, false);
  assert.equal(byKey['pilots.codexLongWait'].source, 'env');
  assert.equal(byKey['pilots.bridgeCapsule'].effectiveValue, false);
  assert.equal(byKey['pilots.bridgeCapsule'].source, 'env');
  assert.equal(byKey['pilots.autoArchiveOldSession'].source, 'override');

  assert.equal(fs.existsSync(settingsFile), false, 'resolve must not persist ENV');

  const created = patchSharedSettings(
    { basePreset: 'balanced', overrides: { ...doc.overrides } },
    { ...opts, expectedRevision: 0 },
  );
  assert.equal(created.ok, true, JSON.stringify(created));
  const before = fs.readFileSync(settingsFile, 'utf8');
  const snapshotPath = created.snapshotPath;
  const snapshotBefore = fs.readFileSync(snapshotPath, 'utf8');

  resolveSettingsView(readSharedSettings(opts), pilotEnv, STATES, null, {
    runtimeDir,
    capabilityOverrides: verified,
  });

  assert.equal(fs.readFileSync(settingsFile, 'utf8'), before, 'ENV must not modify settings JSON');
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), snapshotBefore, 'ENV must not modify snapshot');
  assert.equal(before.includes('DSH_BRIDGE_PILOT_'), false);
  const snapshotJson = JSON.parse(snapshotBefore);
  for (const key of PILOT_KEYS_EXPECTED) {
    const leaf = key.slice('pilots.'.length);
    assert.equal(Object.prototype.hasOwnProperty.call(snapshotJson.values, key), false);
    assert.equal(Object.prototype.hasOwnProperty.call(snapshotJson.values, leaf), false);
  }

  const stored = readSharedSettings(opts);
  stored.overrides['pilots.asyncEventWake'] = 'yes';
  const invalidView = resolveSettingsView(stored, env, STATES, null, {
    runtimeDir,
    capabilityOverrides: verified,
  });
  assert.equal(invalidView.pilots.asyncEventWake.enabled, false);
  assert.equal(invalidView.pilots.asyncEventWake.effectiveEnabled, false);
  assert.equal(invalidView.pilots.asyncEventWake.source, 'override');
  assert.equal(invalidView.pilots.asyncEventWake.reasonCode, 'INVALID_SETTING_VALUE');
  assert.equal(invalidView.pilots.asyncEventWake.effectiveActive, false);
  assert.equal(isPilotEffectiveActive(invalidView, 'asyncEventWake'), false);

  fs.writeFileSync(settingsFile, '{not valid json', 'utf8');
  const corrupt = readSharedSettings(opts);
  assert.equal(corrupt.valid, false);
  const corruptView = resolveSettingsView(
    corrupt,
    { ...env, DSH_BRIDGE_PILOT_ASYNC_EVENT_WAKE: '1' },
    STATES,
    null,
    { runtimeDir },
  );
  for (const id of PILOT_IDS_EXPECTED) {
    assert.equal(corruptView.pilots[id].effectiveActive, false);
  }
});

/* ------------------------------------------------------------------ *
 * 4. capability evidence persistence + freshness
 * ------------------------------------------------------------------ */

test('D-F 4: evidence is atomic, context/expiry scoped, and gates effectiveActive', (t) => {
  const { env, runtimeDir, settingsFile } = isolate(t);
  const now = 1_800_000_000_000;
  const productScope = 'dsh-agy-codex';
  const evidencePath = resolvePilotEvidencePath({ runtimeDir, productScope });
  assert.equal(evidencePath, path.join(runtimeDir, productScope, 'pilot-capabilities.json'));

  const written = writePilotEvidence({
    runtimeDir,
    productScope,
    pilotId: 'asyncEventWake',
    now,
    evidence: {
      capabilityState: 'verified',
      hostBuild: 'host-build-1',
      bootId: 'boot-1',
      endpointFingerprint: 'endpoint-1',
      evidenceType: 'composer-probe',
      reasonCode: 'OK',
      verifiedAt: now,
      expiresAt: now + 60_000,
      circuitOpen: false,
    },
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.equal(fs.existsSync(evidencePath), true);
  const persisted = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.equal(persisted.schemaVersion, 1);
  const record = persisted.pilots.asyncEventWake;
  assert.deepEqual(
    Object.keys(record).sort(),
    [
      'bootId',
      'capabilityState',
      'circuitOpen',
      'endpointFingerprint',
      'evidenceType',
      'expiresAt',
      'hostBuild',
      'reasonCode',
      'verifiedAt',
    ].sort(),
  );
  assert.equal(record.capabilityState, 'verified');

  const context = {
    hostBuild: 'host-build-1',
    bootId: 'boot-1',
    endpointFingerprint: 'endpoint-1',
  };
  const fresh = readPilotEvidence({
    runtimeDir,
    productScope,
    pilotId: 'asyncEventWake',
    currentContext: context,
    now: now + 1_000,
  });
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.capabilityState, 'verified');
  assert.equal(fresh.reasonCode, 'OK');
  assert.equal(fresh.stale, false);

  const stale = readPilotEvidence({
    runtimeDir,
    productScope,
    pilotId: 'asyncEventWake',
    currentContext: context,
    now: now + 60_000,
  });
  assert.equal(stale.capabilityState, 'unverified');
  assert.equal(stale.reasonCode, 'EVIDENCE_STALE');
  assert.equal(stale.fresh, false);

  const mismatches = [
    ['hostBuild', 'host-build-2'],
    ['bootId', 'boot-2'],
    ['endpointFingerprint', 'endpoint-2'],
  ];
  for (const [key, value] of mismatches) {
    const mismatch = readPilotEvidence({
      runtimeDir,
      productScope,
      pilotId: 'asyncEventWake',
      currentContext: { ...context, [key]: value },
      now: now + 1_000,
    });
    assert.equal(mismatch.capabilityState, 'unverified', key);
    assert.equal(mismatch.reasonCode, 'CONTEXT_MISMATCH', key);
    assert.equal(mismatch.fresh, false, key);
  }

  const doc = {
    basePreset: 'balanced',
    overrides: { 'pilots.asyncEventWake': true },
    pinnedKeys: [],
  };
  const active = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    currentContext: context,
    now: now + 1_000,
  });
  assert.equal(active.pilots.asyncEventWake.effectiveActive, true);
  assert.equal(active.pilots.asyncEventWake.verifiedAt, now);
  assert.equal(active.pilots.asyncEventWake.expiresAt, now + 60_000);
  assert.equal(isPilotEffectiveActive(active, 'pilots.asyncEventWake'), true);

  const staleView = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    currentContext: context,
    now: now + 60_000,
  });
  assert.equal(staleView.pilots.asyncEventWake.effectiveActive, false);
  assert.equal(staleView.pilots.asyncEventWake.capabilityState, 'unverified');
  assert.equal(staleView.pilots.asyncEventWake.reasonCode, 'EVIDENCE_STALE');

  const mismatchView = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    currentContext: { ...context, bootId: 'boot-2' },
    now: now + 1_000,
  });
  assert.equal(mismatchView.pilots.asyncEventWake.effectiveActive, false);
  assert.equal(mismatchView.pilots.asyncEventWake.reasonCode, 'CONTEXT_MISMATCH');

  assert.equal(fs.existsSync(settingsFile), false, 'evidence must not write the settings file');

  const second = writePilotEvidence({
    runtimeDir,
    productScope,
    pilotId: 'bridgeCapsule',
    now,
    evidence: {
      capabilityState: 'verified',
      verifiedAt: now,
      expiresAt: now + 60_000,
      reasonCode: 'OK',
    },
  });
  assert.equal(second.ok, true);
  const both = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.equal(both.pilots.asyncEventWake.capabilityState, 'verified');
  assert.equal(both.pilots.bridgeCapsule.capabilityState, 'verified');

  const invalidated = invalidatePilotEvidence({
    runtimeDir,
    productScope,
    pilotId: 'asyncEventWake',
    reasonCode: 'PROBE_FAILED',
    now,
  });
  assert.equal(invalidated.ok, true);
  const afterInvalidate = readPilotEvidence({
    runtimeDir,
    productScope,
    pilotId: 'asyncEventWake',
    currentContext: context,
    now: now + 1_000,
  });
  assert.equal(afterInvalidate.capabilityState, 'unverified');
  assert.equal(afterInvalidate.reasonCode, 'PROBE_FAILED');
  const inactive = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    currentContext: context,
    now: now + 1_000,
  });
  assert.equal(inactive.pilots.asyncEventWake.effectiveActive, false);
});

/* ------------------------------------------------------------------ *
 * 5. effectiveActive formula
 * ------------------------------------------------------------------ */

test('D-F 5: effectiveActive requires enabled + verified + fresh + closed circuit', (t) => {
  const { env, runtimeDir } = isolate(t);
  const productScope = 'dsh-agy-codex';
  const doc = {
    basePreset: 'balanced',
    overrides: { 'pilots.asyncEventWake': true },
    pinnedKeys: [],
  };
  const verified = {
    asyncEventWake: 'verified',
    codexLongWait: 'verified',
    bridgeCapsule: 'verified',
    autoArchiveOldSession: 'verified',
  };

  const base = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    capabilityOverrides: verified,
  });
  assert.equal(base.pilots.asyncEventWake.effectiveActive, true);
  assert.equal(isPilotEffectiveActive(base.pilots, 'asyncEventWake'), true);

  const envOff = resolveSettingsView(
    doc,
    { ...env, DSH_BRIDGE_PILOT_ASYNC_EVENT_WAKE: 'off' },
    STATES,
    null,
    { runtimeDir, productScope, capabilityOverrides: verified },
  );
  assert.equal(envOff.pilots.asyncEventWake.effectiveEnabled, false);
  assert.equal(envOff.pilots.asyncEventWake.effectiveActive, false);

  const circuitOpen = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    capabilityOverrides: verified,
    circuitStates: { asyncEventWake: true },
  });
  assert.equal(circuitOpen.pilots.asyncEventWake.effectiveActive, false);

  for (const state of ['unverified', 'degraded', 'unsupported']) {
    const view = resolveSettingsView(doc, env, STATES, null, {
      runtimeDir,
      productScope,
      capabilityOverrides: { asyncEventWake: state },
    });
    assert.equal(view.pilots.asyncEventWake.capabilityState, state);
    assert.equal(view.pilots.asyncEventWake.effectiveActive, false, state);
  }

  const savedOff = resolveSettingsView(
    { basePreset: 'balanced', overrides: { 'pilots.asyncEventWake': false }, pinnedKeys: [] },
    env,
    STATES,
    null,
    { runtimeDir, productScope, capabilityOverrides: verified },
  );
  assert.equal(savedOff.pilots.asyncEventWake.enabled, false);
  assert.equal(savedOff.pilots.asyncEventWake.effectiveActive, false);

  const expiredOverride = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope,
    now: 1_000,
    capabilityOverrides: {
      asyncEventWake: { capabilityState: 'verified', expiresAt: 500 },
    },
  });
  assert.equal(expiredOverride.pilots.asyncEventWake.capabilityState, 'unverified');
  assert.equal(expiredOverride.pilots.asyncEventWake.reasonCode, 'EVIDENCE_STALE');
  assert.equal(expiredOverride.pilots.asyncEventWake.effectiveActive, false);
});

/* ------------------------------------------------------------------ *
 * 6. product boundaries
 * ------------------------------------------------------------------ */

test('D-F 6: dual scopes fix long-wait as unsupported and defer dual pilots', (t) => {
  const { env, runtimeDir } = isolate(t);
  const doc = {
    basePreset: 'balanced',
    overrides: {
      'pilots.asyncEventWake': true,
      'pilots.codexLongWait': true,
      'pilots.bridgeCapsule': true,
      'pilots.autoArchiveOldSession': true,
    },
    pinnedKeys: [],
  };
  const dualStates = { dsh: false, agy: true, codex: true };
  const verified = {
    asyncEventWake: 'verified',
    codexLongWait: 'verified',
    bridgeCapsule: 'verified',
    autoArchiveOldSession: 'verified',
  };

  for (const scope of ['dsh-agy-bridge', 'dual']) {
    const deferred = resolveSettingsView(doc, env, dualStates, null, {
      runtimeDir,
      productScope: scope,
    });
    assert.equal(deferred.pilots.codexLongWait.capabilityState, 'unsupported');
    assert.equal(deferred.pilots.codexLongWait.reasonCode, 'PRODUCT_NO_CODEX');
    assert.equal(deferred.pilots.codexLongWait.effectiveActive, false);
    assert.equal(deferred.pilots.codexLongWait.enabled, true);
    for (const id of ['asyncEventWake', 'bridgeCapsule']) {
      assert.equal(deferred.pilots[id].capabilityState, 'unsupported');
      assert.equal(deferred.pilots[id].reasonCode, 'DUAL_REPO_PILOT_DEFERRED');
      assert.equal(deferred.pilots[id].effectiveActive, false);
    }
    assert.equal(deferred.pilots.autoArchiveOldSession.capabilityState, 'unverified');
    assert.equal(deferred.pilots.autoArchiveOldSession.reasonCode, 'SENT_EVIDENCE_REQUIRED');
    assert.equal(deferred.pilots.autoArchiveOldSession.effectiveActive, false);

    const lifted = resolveSettingsView(doc, env, dualStates, null, {
      runtimeDir,
      productScope: scope,
      capabilityOverrides: verified,
    });
    assert.equal(lifted.pilots.codexLongWait.capabilityState, 'unsupported');
    assert.equal(lifted.pilots.codexLongWait.reasonCode, 'PRODUCT_NO_CODEX');
    assert.equal(lifted.pilots.codexLongWait.effectiveActive, false);
    assert.equal(lifted.pilots.asyncEventWake.capabilityState, 'verified');
    assert.equal(lifted.pilots.asyncEventWake.effectiveActive, true);
    assert.equal(lifted.pilots.bridgeCapsule.capabilityState, 'verified');
    assert.equal(lifted.pilots.bridgeCapsule.effectiveActive, true);
    assert.equal(lifted.pilots.autoArchiveOldSession.effectiveActive, true);
  }

  const now = 1_800_000_000_000;
  const dualScope = 'dsh-agy-bridge';
  const written = writePilotEvidence({
    runtimeDir,
    productScope: dualScope,
    pilotId: 'asyncEventWake',
    now,
    evidence: {
      capabilityState: 'verified',
      hostBuild: 'host-build-1',
      bootId: 'boot-1',
      endpointFingerprint: 'endpoint-1',
      evidenceType: 'composer-probe',
      reasonCode: 'OK',
      verifiedAt: now,
      expiresAt: now + 60_000,
      circuitOpen: false,
    },
  });
  assert.equal(written.ok, true);
  const byEvidence = resolveSettingsView(doc, env, dualStates, null, {
    runtimeDir,
    productScope: dualScope,
    now: now + 1_000,
    currentContext: {
      hostBuild: 'host-build-1',
      bootId: 'boot-1',
      endpointFingerprint: 'endpoint-1',
    },
  });
  assert.equal(byEvidence.pilots.asyncEventWake.capabilityState, 'verified');
  assert.equal(byEvidence.pilots.asyncEventWake.effectiveActive, true);
  assert.equal(byEvidence.pilots.bridgeCapsule.capabilityState, 'unsupported');
  assert.equal(byEvidence.pilots.codexLongWait.capabilityState, 'unsupported');

  const triDefault = resolvePilotsState({
    productScope: 'dsh-agy-codex',
    env,
    overrides: doc.overrides,
  });
  for (const id of PILOT_IDS_EXPECTED) {
    assert.equal(triDefault[id].capabilityState, 'unverified');
    assert.equal(triDefault[id].effectiveActive, false);
  }
  assert.equal(triDefault.codexLongWait.reasonCode, 'HOST_BUDGET_UNPROVEN');

  const triVerified = resolveSettingsView(doc, env, STATES, null, {
    runtimeDir,
    productScope: 'dsh-agy-codex',
    capabilityOverrides: verified,
  });
  for (const id of PILOT_IDS_EXPECTED) {
    assert.equal(triVerified.pilots[id].capabilityState, 'verified');
    assert.equal(triVerified.pilots[id].effectiveActive, true);
  }
});
