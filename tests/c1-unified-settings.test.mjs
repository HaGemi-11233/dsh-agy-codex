/**
 * C1 unified settings acceptance:
 * presets + sparse overrides + pinned keys + field views + preset preview +
 * endpoint state normalization + unified settings UI (pure render + dialog).
 *
 * Every filesystem test uses an isolated temp tree and explicit env map; the
 * real HOME / DSH_HOME are never read or written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SETTINGS_PRESETS,
  applyPresetSwitch,
  normalizeEndpointStates,
  patchSharedSettings,
  pinSettingValue,
  previewPresetSwitch,
  readSharedSettings,
  resolveSettingsPaths,
  resolveSettingsView,
  restoreSettingsInheritance,
} from '../dsh-plugin/lib/core/plugin-settings.mjs';
import {
  normalizeSettings,
  openBridgeSettings,
  renderPresetSwitchPreview,
  renderUnifiedSettingsView,
} from '../clients/agy-plugin/ui/src/bridge-settings.mjs';

const GROUP_IDS = [
  'mode_budget',
  'collab_wait',
  'model_scene',
  'security_perms',
  'diagnostics',
];
const REQUIRED_FIELD_KEYS = [
  'appliesWhen',
  'effectiveValue',
  'group',
  'key',
  'pinned',
  'savedValue',
  'source',
];
const SOURCES = ['env', 'override', 'preset', 'default'];
const APPLIES = ['immediate', 'next_turn', 'restart'];

function isolate(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c1-codex-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort cleanup */
    }
  });
  const env = {
    DSH_BRIDGE_DSH_HOME: path.join(root, 'dsh-home'),
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
  };
  return { root, env, paths: resolveSettingsPaths(env) };
}

/* ------------------------------------------------------------------ *
 * 1. presets
 * ------------------------------------------------------------------ */

test('C1 presets: economy/balanced/turbo, forced cost basics, relaxed high preset', () => {
  assert.deepEqual(Object.keys(SETTINGS_PRESETS), ['economy', 'balanced', 'turbo']);
  assert.equal(SETTINGS_PRESETS.economy.label, '尽量省');
  assert.equal(SETTINGS_PRESETS.balanced.label, '正常用');
  assert.equal(SETTINGS_PRESETS.turbo.label, '少做限制');

  for (const presetId of ['economy', 'balanced', 'turbo']) {
    const values = SETTINGS_PRESETS[presetId].values;
    assert.equal(values['modeBudget.readDedupe'], true, `${presetId}: read dedupe must stay on`);
    assert.equal(values['modeBudget.toolPacking'], true, `${presetId}: tool packing must stay on`);
    assert.equal(
      values['modeBudget.reduceThinkingRounds'],
      true,
      `${presetId}: thinking rounds must stay reduced`,
    );
    assert.equal(values['securityPerms.approvalPolicy'], 'never');
    assert.equal(values['securityPerms.sandboxMode'], 'read-only');
    assert.equal(values['securityPerms.allowWriteOutsideWorkspace'], false);
    assert.equal(
      Object.prototype.hasOwnProperty.call(values, 'endpointQuota.agy.tokenBudget'),
      false,
      'endpoint quota is an independent endpoint-level field, not a preset value',
    );
  }

  const economy = SETTINGS_PRESETS.economy.values;
  const turbo = SETTINGS_PRESETS.turbo.values;
  assert.ok(
    turbo['modeBudget.rateLimitNudgeAfterCalls'] > economy['modeBudget.rateLimitNudgeAfterCalls'],
    'turbo must relax the rate-limit nudge threshold',
  );
  assert.ok(
    turbo['modeBudget.repoSwitchNudgeAfterTokens'] > economy['modeBudget.repoSwitchNudgeAfterTokens'],
    'turbo must relax the repo-switch nudge threshold',
  );
  assert.ok(turbo['modeBudget.maxRounds'] > economy['modeBudget.maxRounds']);
});

/* ------------------------------------------------------------------ *
 * 2. writer + view shape
 * ------------------------------------------------------------------ */

test('C1 view: 4 daily groups + collapsible diagnostics, exact field shape, unknown data preserved', (t) => {
  const { env } = isolate(t);
  const progressRules = { enabled: true, thresholds: { warn: 2, nested: { keep: true } } };
  const otherEnd = { values: [1, 2], nested: { tokenUsageMode: 'off' } };
  const created = patchSharedSettings(
    {
      basePreset: 'balanced',
      overrides: { 'endpointQuota.agy.tokenBudget': 111 },
      pinnedKeys: ['endpointQuota.agy.tokenBudget'],
      tokenUsageMode: 'step',
      ledgerEnabled: false,
      progressRules,
      otherEnd,
    },
    { expectedRevision: 0, env },
  );
  assert.equal(created.ok, true, JSON.stringify(created));

  const doc = readSharedSettings({ env });
  assert.equal(doc.basePreset, 'balanced');
  assert.equal(doc.overrides['endpointQuota.agy.tokenBudget'], 111);
  assert.deepEqual(doc.pinnedKeys, ['endpointQuota.agy.tokenBudget']);
  assert.deepEqual(doc.progressRules, progressRules);
  assert.deepEqual(doc.otherEnd, otherEnd);

  // A1 snapshot shape stays backward compatible (no flattened C1 fields).
  const snapshot = JSON.parse(fs.readFileSync(created.snapshotPath, 'utf8'));
  assert.deepEqual(snapshot.values, { tokenUsageMode: 'step', progressRules, softWarnTokens: 65000, hardStopTokens: 120000, readGuardDedup: true });

  const view = resolveSettingsView(doc, env, { dsh: true, agy: true, codex: true });
  assert.deepEqual(view.groups.map((group) => group.id), GROUP_IDS);
  assert.deepEqual(
    view.groups.map((group) => group.label),
    ['工作模式与预算', '协作与等待', '模型与场景', '安全与权限', '连接与诊断'],
  );
  assert.equal(view.groups[4].advanced, true);
  for (const group of view.groups.slice(0, 4)) assert.equal(group.advanced, false);
  assert.ok(view.fields.length >= 30);

  for (const field of view.fields) {
    assert.deepEqual(Object.keys(field).sort(), REQUIRED_FIELD_KEYS);
    assert.ok(SOURCES.includes(field.source), `unexpected source: ${field.source}`);
    assert.ok(APPLIES.includes(field.appliesWhen), `unexpected appliesWhen: ${field.appliesWhen}`);
    assert.ok(GROUP_IDS.includes(field.group));
    assert.equal(typeof field.pinned, 'boolean');
  }

  const byKey = Object.fromEntries(view.fields.map((field) => [field.key, field]));
  assert.deepEqual(byKey.progressRules.savedValue, progressRules);
  assert.deepEqual(byKey.progressRules.effectiveValue, progressRules);
  assert.equal(byKey.progressRules.source, 'override');
  assert.equal(byKey.progressRules.appliesWhen, 'restart');
  assert.equal(byKey['endpointQuota.agy.tokenBudget'].savedValue, 111);
  assert.equal(byKey['endpointQuota.agy.tokenBudget'].pinned, true);
  assert.equal(byKey['endpointQuota.agy.tokenBudget'].appliesWhen, 'immediate');
  assert.equal(byKey['endpointQuota.codex.tokenBudget'].savedValue, 0);
  assert.equal(byKey['modeBudget.maxRounds'].savedValue, 6);
  assert.equal(byKey['modeBudget.maxRounds'].source, 'preset');
  assert.equal(byKey.tokenUsageMode.savedValue, 'step');
  assert.equal(byKey.tokenUsageMode.source, 'override');
  assert.equal(byKey.ledgerEnabled.savedValue, false);
  assert.equal(byKey.metrics.savedValue, true);
  assert.equal(byKey.metrics.source, 'default');
  // unknown data was only read through the view; the document is untouched
  assert.deepEqual(doc.progressRules, progressRules);
  assert.deepEqual(doc.otherEnd, otherEnd);
});

/* ------------------------------------------------------------------ *
 * 3. pin / restore inheritance / preset switch
 * ------------------------------------------------------------------ */

test('C1 pin keeps value equal to preset; restore deletes override and pin; switch preserves unknown fields', (t) => {
  const { env } = isolate(t);
  const baseDoc = {
    basePreset: 'economy',
    overrides: {},
    pinnedKeys: [],
    tokenUsageMode: 'both',
    progressRules: { enforce: true, nested: { a: 1 } },
    otherEnd: { keep: 'me' },
  };

  const pinned = pinSettingValue(baseDoc, 'modeBudget.maxRounds');
  assert.equal(pinned.overrides['modeBudget.maxRounds'], 3, 'pin writes the value even when it equals the preset');
  assert.deepEqual(pinned.pinnedKeys, ['modeBudget.maxRounds']);
  assert.equal(
    Object.prototype.hasOwnProperty.call(baseDoc.overrides, 'modeBudget.maxRounds'),
    false,
    'pinSettingValue must not mutate the input',
  );
  assert.deepEqual(baseDoc.pinnedKeys, []);

  const view = resolveSettingsView(pinned, env, { dsh: true, agy: true, codex: true });
  const field = view.fields.find((item) => item.key === 'modeBudget.maxRounds');
  assert.equal(field.savedValue, 3);
  assert.equal(field.effectiveValue, 3);
  assert.equal(field.source, 'override');
  assert.equal(field.pinned, true);

  const preview = previewPresetSwitch(pinned, 'turbo', env);
  assert.equal(preview.fromPreset, 'economy');
  assert.equal(preview.toPreset, 'turbo');
  assert.ok(preview.pinnedKept.includes('modeBudget.maxRounds'));
  assert.equal(preview.willChange.includes('modeBudget.maxRounds'), false);

  const switched = applyPresetSwitch(pinned, 'turbo');
  assert.equal(switched.basePreset, 'turbo');
  assert.equal(switched.overrides['modeBudget.maxRounds'], 3);
  assert.deepEqual(switched.progressRules, { enforce: true, nested: { a: 1 } });
  assert.deepEqual(switched.otherEnd, { keep: 'me' });
  assert.equal(switched.tokenUsageMode, 'both');

  const switchedView = resolveSettingsView(switched, env, { dsh: true, agy: true, codex: true });
  assert.equal(
    switchedView.fields.find((item) => item.key === 'modeBudget.maxRounds').savedValue,
    3,
  );

  const restored = restoreSettingsInheritance(switched, 'modeBudget.maxRounds');
  assert.equal(
    Object.prototype.hasOwnProperty.call(restored.overrides, 'modeBudget.maxRounds'),
    false,
  );
  assert.deepEqual(restored.pinnedKeys, []);
  assert.equal(restored.basePreset, 'turbo');
  assert.deepEqual(restored.progressRules, { enforce: true, nested: { a: 1 } });
  assert.deepEqual(restored.otherEnd, { keep: 'me' });

  const restoredView = resolveSettingsView(restored, env, { dsh: true, agy: true, codex: true });
  const restoredField = restoredView.fields.find((item) => item.key === 'modeBudget.maxRounds');
  assert.equal(restoredField.savedValue, 10);
  assert.equal(restoredField.source, 'preset');
  assert.equal(restoredField.pinned, false);

  // Unpinned overrides are dropped by a preset switch and show up as willChange.
  const unpinnedDoc = {
    basePreset: 'economy',
    overrides: { 'collabWait.maxWaitMs': 12345 },
    pinnedKeys: [],
  };
  const unpinnedPreview = previewPresetSwitch(unpinnedDoc, 'balanced', env);
  assert.ok(unpinnedPreview.willChange.includes('collabWait.maxWaitMs'));
  const switchedUnpinned = applyPresetSwitch(unpinnedDoc, 'balanced');
  assert.equal(
    Object.prototype.hasOwnProperty.call(switchedUnpinned.overrides, 'collabWait.maxWaitMs'),
    false,
  );
});

/* ------------------------------------------------------------------ *
 * 4. preset switch preview
 * ------------------------------------------------------------------ */

test('C1 preview: willChange / envControlled / pinnedKept stay distinct', (t) => {
  const { env } = isolate(t);
  const doc = {
    basePreset: 'economy',
    overrides: { 'collabWait.maxWaitMs': 12345 },
    pinnedKeys: ['collabWait.maxWaitMs'],
  };
  const previewEnv = {
    ...env,
    DSH_BRIDGE_TOKEN_USAGE_MODE: 'off',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '90000',
  };
  const preview = previewPresetSwitch(doc, 'turbo', previewEnv);
  assert.deepEqual(
    Object.keys(preview).sort(),
    ['envControlled', 'fromPreset', 'pinnedKept', 'toPreset', 'willChange'],
  );
  assert.equal(preview.fromPreset, 'economy');
  assert.equal(preview.toPreset, 'turbo');
  assert.ok(preview.envControlled.includes('tokenUsageMode'));
  assert.ok(preview.envControlled.includes('modeBudget.maxContextTokens'));
  assert.equal(preview.willChange.includes('modeBudget.maxContextTokens'), false);
  assert.ok(preview.willChange.includes('modeBudget.maxRounds'));
  assert.ok(preview.pinnedKept.includes('collabWait.maxWaitMs'));
  assert.equal(preview.willChange.includes('collabWait.maxWaitMs'), false);

  const same = previewPresetSwitch(doc, 'economy', previewEnv);
  assert.deepEqual(same.willChange, []);
  assert.equal(same.fromPreset, 'economy');
  assert.equal(same.toPreset, 'economy');
});

/* ------------------------------------------------------------------ *
 * 5. resolve env precedence + three independent switches
 * ------------------------------------------------------------------ */

test('C1 view resolves env precedence, appliesWhen, panel-local metrics, and independent switches', (t) => {
  const { env } = isolate(t);
  const doc = {
    basePreset: 'balanced',
    tokenUsageMode: 'step',
    progressRules: { text: 'keep', nested: { a: 1 } },
    otherEnd: { untouched: true },
  };
  const envWithOverrides = {
    ...env,
    DSH_BRIDGE_TOKEN_USAGE_MODE: 'off',
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '41000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '99000',
    DSH_BRIDGE_LEDGER_ENABLED: 'false',
  };
  const view = resolveSettingsView(
    doc,
    envWithOverrides,
    { dsh: false, agy: true, codex: { installed: true, authorized: false } },
    { metrics: false },
  );
  const byKey = Object.fromEntries(view.fields.map((field) => [field.key, field]));

  assert.equal(byKey.tokenUsageMode.savedValue, 'step');
  assert.equal(byKey.tokenUsageMode.effectiveValue, 'off');
  assert.equal(byKey.tokenUsageMode.source, 'env');
  assert.equal(byKey.tokenUsageMode.appliesWhen, 'next_turn');

  assert.equal(byKey['modeBudget.softWarnTokens'].source, 'env');
  assert.equal(byKey['modeBudget.softWarnTokens'].effectiveValue, 41000);
  assert.equal(byKey['modeBudget.maxContextTokens'].source, 'env');
  assert.equal(byKey['modeBudget.maxContextTokens'].effectiveValue, 99000);

  assert.equal(byKey.ledgerEnabled.source, 'env');
  assert.equal(byKey.ledgerEnabled.effectiveValue, false);
  assert.equal(byKey.ledgerEnabled.appliesWhen, 'restart');

  assert.equal(byKey.metrics.savedValue, false);
  assert.equal(byKey.metrics.effectiveValue, false);
  assert.equal(byKey.metrics.source, 'override');
  assert.equal(byKey.metrics.appliesWhen, 'immediate');
  assert.equal(byKey.metrics.storage, 'localStorage');

  assert.equal(byKey['modeBudget.maxRounds'].source, 'preset');
  assert.equal(byKey['modeBudget.maxRounds'].savedValue, 6);
  assert.equal(byKey['endpointQuota.agy.tokenBudget'].source, 'default');
  assert.equal(byKey['endpointQuota.agy.tokenBudget'].appliesWhen, 'immediate');

  assert.equal(byKey['diagnostics.dshStatus'].effectiveValue, 'not_installed');
  assert.equal(byKey['diagnostics.agyStatus'].effectiveValue, 'installed');
  assert.equal(byKey['diagnostics.codexStatus'].effectiveValue, 'unauthorized');
  assert.equal(byKey['diagnostics.dualModeCopy'].effectiveValue, true);
  assert.equal(view.dualModeCopy, true);
  assert.equal(view.endpoints.codex.status, 'unauthorized');

  // progressRules object structure and unknown end fields are not flattened.
  assert.deepEqual(byKey.progressRules.savedValue, { text: 'keep', nested: { a: 1 } });
  assert.deepEqual(doc.progressRules, { text: 'keep', nested: { a: 1 } });
  assert.deepEqual(doc.otherEnd, { untouched: true });

  // The three switches are independent: changing one never moves the others.
  assert.equal(byKey.metrics.savedValue, false);
  assert.equal(byKey.tokenUsageMode.savedValue, 'step');
  assert.equal(byKey.ledgerEnabled.savedValue, true);
});

/* ------------------------------------------------------------------ *
 * 6. endpoint states
 * ------------------------------------------------------------------ */

test('C1 endpoint states: five strict states, endpoint adapters, dualModeCopy marker', () => {
  const cases = [
    [true, 'installed'],
    [false, 'not_installed'],
    [{ installed: true }, 'installed'],
    [{ installed: true, available: false }, 'offline'],
    [{ installed: true, online: false }, 'offline'],
    [{ installed: true, authorized: false }, 'unauthorized'],
    [{ installed: true, authenticated: false }, 'unauthorized'],
    [{ installed: true, supported: false }, 'unsupported'],
    ['installed', 'installed'],
    ['not_installed', 'not_installed'],
    ['offline', 'offline'],
    ['unauthorized', 'unauthorized'],
    ['unsupported', 'unsupported'],
  ];
  const labels = {
    installed: '已安装可用',
    not_installed: '未安装',
    offline: '离线',
    unauthorized: '未授权',
    unsupported: '不受支持',
  };
  for (const [raw, expected] of cases) {
    const states = normalizeEndpointStates({ dsh: false, agy: raw, codex: { installed: true } });
    assert.equal(states.agy.status, expected, JSON.stringify(raw));
    assert.equal(states.agy.statusLabel, labels[expected]);
    assert.equal(states.dualModeCopy, true);
  }

  const tri = normalizeEndpointStates({ dsh: true, agy: true, codex: false });
  assert.equal(tri.dualModeCopy, false);
  assert.equal(tri.mode, 'tri');
  assert.equal(tri.dsh.status, 'installed');
  assert.equal(tri.codex.status, 'not_installed');
  assert.equal(tri.endpoints.agy.status, 'installed');

  const dual = normalizeEndpointStates({ dsh: { status: 'offline' }, agy: true, codex: true });
  assert.equal(dual.dualModeCopy, true);
  assert.equal(dual.mode, 'dual');
  assert.match(dual.copy.description, /双端/);

  const empty = normalizeEndpointStates(undefined);
  assert.equal(empty.dsh.status, 'not_installed');
  assert.equal(empty.dualModeCopy, true);

  const wrapped = normalizeEndpointStates({ endpoints: { agy: true, codex: 'unsupported' } });
  assert.equal(wrapped.agy.status, 'installed');
  assert.equal(wrapped.codex.status, 'unsupported');
  assert.equal(wrapped.dsh.status, 'not_installed');
  assert.equal(wrapped.dualModeCopy, true);
});

/* ------------------------------------------------------------------ *
 * 7. writer protocol compatibility
 * ------------------------------------------------------------------ */

test('panel-only preferences cannot silently advance the shared settings revision', (t) => {
  const { env } = isolate(t);
  const options = { env, expectedRevision: 0 };
  for (const [key, value] of Object.entries({ groupBy: 'workspace', metrics: false, automatic: true })) {
    const result = patchSharedSettings({ overrides: { [key]: value } }, options);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_VALUE');
    assert.equal(result.field, key);
    assert.match(result.error, /panel settings/);
  }
  assert.equal(patchSharedSettings({ overrides: { 'modeBudget.maxRounds': 4 } }, options).ok, true);
});

test('C1 writer: server-side merge, unsetKeys/null/fieldActions inherit, and ordinary edits never auto-pin', (t) => {
  const { env } = isolate(t);
  const first = patchSharedSettings(
    {
      basePreset: 'balanced',
      overrides: { 'modeBudget.maxRounds': 4, 'collabWait.maxWaitMs': 90000 },
      pinnedKeys: ['modeBudget.maxRounds'],
      progressRules: { nested: { a: 1 } },
    },
    { expectedRevision: 0, env },
  );
  assert.equal(first.ok, true, JSON.stringify(first));

  // Ordinary edit: the server merges one sparse key and never adds a pin.
  const second = patchSharedSettings(
    { overrides: { 'collabWait.maxWaitMs': 95000 } },
    { expectedRevision: 1, env },
  );
  assert.equal(second.ok, true, JSON.stringify(second));
  let doc = readSharedSettings({ env });
  assert.deepEqual(doc.overrides, {
    'modeBudget.maxRounds': 4,
    'collabWait.maxWaitMs': 95000,
  });
  assert.deepEqual(doc.pinnedKeys, ['modeBudget.maxRounds']);
  assert.deepEqual(doc.progressRules, { nested: { a: 1 } });
  assert.equal(doc.basePreset, 'balanced');

  // null deletes one sparse override; unsetKeys removes both override and pin.
  const third = patchSharedSettings(
    { overrides: { 'collabWait.maxWaitMs': null }, unsetKeys: ['modeBudget.maxRounds'] },
    { expectedRevision: 2, env },
  );
  assert.equal(third.ok, true, JSON.stringify(third));
  doc = readSharedSettings({ env });
  assert.deepEqual(doc.overrides, {});
  assert.deepEqual(doc.pinnedKeys, []);
  assert.equal(doc.basePreset, 'balanced');

  // Explicit fieldActions pin resolves the current saved value (balanced maxRounds = 6).
  const pinned = patchSharedSettings(
    { fieldActions: [{ type: 'pin', key: 'modeBudget.maxRounds' }] },
    { expectedRevision: 3, env },
  );
  assert.equal(pinned.ok, true, JSON.stringify(pinned));
  doc = readSharedSettings({ env });
  assert.equal(doc.overrides['modeBudget.maxRounds'], 6);
  assert.deepEqual(doc.pinnedKeys, ['modeBudget.maxRounds']);

  // fieldActions: inherit restores preset inheritance and drops the pin.
  const inherited = patchSharedSettings(
    { fieldActions: [{ type: 'inherit', key: 'modeBudget.maxRounds' }] },
    { expectedRevision: 4, env },
  );
  assert.equal(inherited.ok, true, JSON.stringify(inherited));
  doc = readSharedSettings({ env });
  assert.deepEqual(doc.overrides, {});
  assert.deepEqual(doc.pinnedKeys, []);
  assert.deepEqual(doc.progressRules, { nested: { a: 1 } });

  // Invalid patches never write and never bump the revision.
  const badPreset = patchSharedSettings({ basePreset: 'warp' }, { expectedRevision: 5, env });
  assert.equal(badPreset.ok, false);
  assert.equal(badPreset.code, 'INVALID_VALUE');
  assert.equal(badPreset.field, 'basePreset');

  const badOverrides = patchSharedSettings({ overrides: [] }, { expectedRevision: 5, env });
  assert.equal(badOverrides.ok, false);
  assert.equal(badOverrides.code, 'INVALID_VALUE');
  assert.equal(badOverrides.field, 'overrides');

  const badPins = patchSharedSettings({ pinnedKeys: ['ok', 3] }, { expectedRevision: 5, env });
  assert.equal(badPins.ok, false);
  assert.equal(badPins.code, 'INVALID_VALUE');
  assert.equal(badPins.field, 'pinnedKeys');

  const badActions = patchSharedSettings(
    { fieldActions: [{ type: 'inherit', key: '' }] },
    { expectedRevision: 5, env },
  );
  assert.equal(badActions.ok, false);
  assert.equal(badActions.code, 'INVALID_VALUE');
  assert.equal(badActions.field, 'fieldActions');
  assert.equal(readSharedSettings({ env }).revision, 5, 'invalid patches must not bump revision');

  const restored = restoreSettingsInheritance(readSharedSettings({ env }), 'modeBudget.maxRounds');
  assert.deepEqual(restored.overrides, {});
  assert.deepEqual(restored.pinnedKeys, []);
});

/* ------------------------------------------------------------------ *
 * 8. unified UI pure render + dialog
 * ------------------------------------------------------------------ */

function renderFixtureView(env, states = { dsh: false, agy: true, codex: true }) {
  const doc = {
    basePreset: 'balanced',
    overrides: { 'modeBudget.maxRounds': 4 },
    pinnedKeys: ['modeBudget.maxRounds'],
    progressRules: { nested: { a: 1 } },
  };
  return resolveSettingsView(doc, env, states);
}

test('C1 UI: four daily groups + collapsible diagnostics, field metadata, endpoint hiding, dual copy', (t) => {
  const { env } = isolate(t);
  const view = renderFixtureView(env, { dsh: false, agy: true, codex: { installed: true, authorized: false } });
  const html = renderUnifiedSettingsView(view);
  assert.match(html, /data-unified-settings/);
  for (const groupId of ['mode_budget', 'collab_wait', 'model_scene', 'security_perms']) {
    assert.ok(html.includes(`data-settings-group="${groupId}"`), `missing daily group ${groupId}`);
  }
  assert.ok(html.includes('data-settings-group="diagnostics"'));
  assert.ok(html.includes('<details class="settings-group settings-group-advanced"'));
  assert.ok(html.includes('data-advanced-section="true"'));
  assert.equal((html.match(/<details[^>]*name="bridge-dialog-category"/g) || []).length, 5);
  assert.doesNotMatch(html, /<details[^>]*name="bridge-dialog-category"[^>]* open/);
  assert.match(html, /data-settings-group="mode_budget"[\s\S]*data-preset-select[\s\S]*data-settings-advanced="mode_budget"[\s\S]*data-field-key="modeBudget.maxRounds"/);

  assert.ok(html.includes('data-dual-mode-copy="true"'));
  assert.ok(html.includes('双端自适应文案'));
  assert.ok(html.includes('data-field-key="modeBudget.maxRounds"'));
  assert.ok(html.includes('data-field-pinned="true"'));
  assert.ok(html.includes('data-field-saved'));
  assert.ok(html.includes('data-field-effective'));
  assert.ok(html.includes('data-field-source'));
  assert.ok(html.includes('data-field-applies-when'));
  assert.ok(html.includes('保存值'));
  assert.ok(html.includes('有效值'));
  assert.ok(html.includes('来源'));
  assert.ok(html.includes('生效时机'));
  assert.ok(html.includes('data-field-action="restore"'));
  assert.ok(html.includes('data-field-action="pin"'));
  assert.ok(html.includes('恢复继承'));
  assert.ok(html.includes('固定当前值'));
  assert.ok(html.includes('data-app-mode="endpointQuota.codex.mode"'));
  assert.doesNotMatch(html, /data-field-key="endpointQuota\.[^.]+\.(tokenBudget|requestSoftLimit)"/);
  assert.ok(html.includes('data-app-mode="endpointQuota.agy.mode"'));
  assert.match(html, /尽量省[\s\S]*正常用[\s\S]*少做限制/);

  const hiddenView = renderFixtureView(env, { dsh: true, agy: false, codex: true });
  const hiddenHtml = renderUnifiedSettingsView(hiddenView);
  assert.equal(hiddenHtml.includes('data-app-mode="endpointQuota.agy.mode"'), false);
  assert.ok(hiddenHtml.includes('data-app-mode="endpointQuota.codex.mode"'));
  assert.ok(hiddenHtml.includes('data-dual-mode-copy="false"'));
  assert.ok(hiddenHtml.includes('三端完整文案'));

  const preview = previewPresetSwitch(
    { basePreset: 'economy', overrides: { 'collabWait.maxWaitMs': 1 }, pinnedKeys: ['collabWait.maxWaitMs'] },
    'turbo',
    { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'off' },
  );
  const previewHtml = renderPresetSwitchPreview(preview);
  assert.ok(previewHtml.includes('data-preset-preview'));
  assert.ok(previewHtml.includes('data-will-change'));
  assert.ok(previewHtml.includes('data-env-controlled'));
  assert.ok(previewHtml.includes('data-pinned-kept'));
  assert.ok(previewHtml.includes('将变化'));
  assert.ok(previewHtml.includes('环境覆盖'));
  assert.ok(previewHtml.includes('固定保留'));
  assert.ok(previewHtml.includes('modeBudget.maxRounds'));
  assert.ok(previewHtml.includes('tokenUsageMode'));
  assert.ok(previewHtml.includes('collabWait.maxWaitMs'));
});

function openUnifiedFixture(view) {
  const form = {
    elements: {
      automatic: { checked: true },
      metrics: { checked: true },
      groupBy: { value: 'time' },
    },
  };
  const pinButton = {
    dataset: { fieldAction: 'pin', key: 'modeBudget.maxRounds' },
    disabled: false,
    onclick: null,
    addEventListener(type, handler) {
      if (type === 'click') this.onclick = handler;
    },
  };
  const restoreButton = {
    dataset: { fieldAction: 'restore', key: 'collabWait.maxWaitMs' },
    disabled: false,
    onclick: null,
    addEventListener(type, handler) {
      if (type === 'click') this.onclick = handler;
    },
  };
  const presetSelect = { value: 'balanced', onchange: null };
  const previewHost = { innerHTML: '' };
  const controls = {
    form,
    '[data-defaults]': {},
    '[data-cancel]': {},
    '[data-preset-select]': presetSelect,
    '[data-preset-preview-host]': previewHost,
  };
  const dialog = {
    setAttribute() {},
    querySelector(selector) {
      return controls[selector];
    },
    querySelectorAll(selector) {
      return selector === '[data-field-action]' ? [pinButton, restoreButton] : [];
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.onclose();
    },
    remove() {
      this.open = false;
    },
  };
  const changes = [];
  openBridgeSettings(
    { createElement: () => dialog, body: { append() {} } },
    { automatic: true, metrics: true, groupBy: 'time' },
    (next, meta) => changes.push({ next, meta }),
    view,
  );
  return { dialog, form, presetSelect, previewHost, pinButton, restoreButton, changes };
}

test('C1 UI dialog: preview switches before apply, field actions are collected, legacy panel result stays intact', (t) => {
  const { env } = isolate(t);
  const view = renderFixtureView(env, { dsh: true, agy: true, codex: false });
  const fixture = openUnifiedFixture(view);
  assert.equal(fixture.dialog.open, true);
  assert.ok(fixture.dialog.innerHTML.includes('data-unified-settings'));
  assert.ok(fixture.dialog.innerHTML.includes('data-settings-group="mode_budget"'));
  assert.ok(fixture.dialog.innerHTML.includes('data-settings-group="diagnostics"'));
  assert.equal(fixture.dialog.querySelectorAll('[data-field-action]').length, 2);

  fixture.presetSelect.value = 'turbo';
  fixture.presetSelect.onchange();
  assert.ok(fixture.previewHost.innerHTML.includes('data-preset-preview'));
  assert.ok(fixture.previewHost.innerHTML.includes('data-to-preset="turbo"'));
  assert.ok(fixture.previewHost.innerHTML.includes('将变化'));
  assert.ok(fixture.previewHost.innerHTML.includes('固定保留'));
  assert.ok(fixture.previewHost.innerHTML.includes('modeBudget.maxRounds'));

  fixture.pinButton.onclick();
  fixture.restoreButton.onclick();
  assert.equal(fixture.pinButton.disabled, true);
  assert.equal(fixture.restoreButton.disabled, true);

  fixture.form.elements.metrics.checked = false;
  fixture.form.onsubmit({ preventDefault() {} });
  assert.equal(fixture.dialog.open, false);
  assert.equal(fixture.changes.length, 1);
  const applied = fixture.changes[0];
  assert.deepEqual(applied.next, { automatic: true, metrics: false, groupBy: 'time' });
  assert.equal(applied.meta.unified.preset, 'turbo');
  assert.deepEqual(applied.meta.unified.actions, [
    { type: 'pin', key: 'modeBudget.maxRounds' },
    { type: 'restore', key: 'collabWait.maxWaitMs' },
  ]);
  assert.equal(applied.meta.unified.preview.toPreset, 'turbo');

  // Legacy path (no unified data) keeps the exact old normalizeSettings contract.
  assert.deepEqual(normalizeSettings({ automatic: 'false', groupBy: 'other', allow: true }), {
    automatic: true,
    metrics: true,
    groupBy: 'time',
  });
});
