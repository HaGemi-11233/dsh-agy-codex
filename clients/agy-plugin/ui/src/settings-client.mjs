/**
 * Protocol client for the independent Bridge Settings page.
 *
 * Scope is deliberately narrow: parse the `dsh_settings_panel` first packet,
 * fall back to `dsh_settings(get)` / `dsh_pilots(status)` only when the first
 * packet is incomplete, build incremental save patches, and surface revision
 * conflicts. Nothing in this module touches the session list, quota readers or
 * dispatch history.
 */

export const SETTINGS_TOOL_NAMES = Object.freeze({
  settings: 'dsh_settings',
  panel: 'dsh_settings_panel',
  pilots: 'dsh_pilots',
});

export const SETTINGS_TOOLS = SETTINGS_TOOL_NAMES;
export const REVISION_CONFLICT = 'REVISION_CONFLICT';
export const REVISION_CONFLICT_CODE = REVISION_CONFLICT;
export const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
export const FIRST_PACKET_GRACE_MS = 1_200;

const PRESET_IDS = Object.freeze(['economy', 'balanced', 'turbo']);
const CAPABILITY_STATES = Object.freeze(['verified', 'unverified', 'unsupported', 'degraded']);
const RESERVED_PILOT_KEYS = new Set([
  'ok',
  'action',
  'revision',
  'product',
  'bridgeAvailable',
  'status',
  'waitSteerProbe',
  'evidence',
  'evidencePath',
  'bridgeError',
  'pilot',
  'pilots',
]);

const INJECTED_SETTINGS_GLOBALS = Object.freeze([
  '__DSH_SETTINGS_SNAPSHOT__',
  '__DSH_SETTINGS_PANEL__',
  '__DSH_SETTINGS_RESULT__',
  '__DSH_SETTINGS_DATA__',
  '__DSH_INITIAL_SETTINGS__',
  '__DSH_INITIAL_SETTINGS_SNAPSHOT__',
  '__DSH_INITIAL_TOOL_RESULT__',
  '__DSH_INITIAL_RESULT__',
  '__DSH_TOOL_RESULT__',
  '__DSH_TOOL_RESULT',
  '__DSH_APP_DATA__',
]);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isPlainRecord(value) {
  return isRecord(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function firstRecord(...values) {
  for (const value of values) {
    if (isRecord(value)) return value;
  }
  return null;
}

function firstInteger(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  return null;
}

function integerOf(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : null;
}

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
}

function cloneRecord(value) {
  if (!isRecord(value)) return null;
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = value[key];
  }
  return out;
}

function uniqueStrings(values) {
  const out = [];
  for (const value of asArray(values)) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (text === '' || out.includes(text)) continue;
    out.push(text);
  }
  return out;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function createClientError(code, message) {
  const error = new Error(message || code);
  error.name = 'SettingsToolError';
  error.code = code;
  error.status = null;
  error.conflict = code === REVISION_CONFLICT;
  error.expectedRevision = null;
  error.currentRevision = null;
  return error;
}

/** Extract the structuredContent payload (or return the direct object). */
export function toolStructuredContent(result) {
  if (!isRecord(result)) return null;
  if (isRecord(result.structuredContent)) return result.structuredContent;
  return result;
}

function isSettingsViewObject(value) {
  return isRecord(value) && (Array.isArray(value.groups) || Array.isArray(value.fields));
}

/** Normalize one pilot entry from the settings view / dsh_pilots payload. */
export function normalizePilotEntry(pilotId, value) {
  const id = String(pilotId ?? '').replace(/^pilots\./, '').trim();
  if (id === '') return null;
  if (typeof value === 'boolean') {
    return {
      pilotId: id,
      key: `pilots.${id}`,
      enabled: value,
      effectiveEnabled: value,
      source: 'default',
      capabilityState: 'unverified',
      effectiveActive: false,
      reasonCode: '',
    };
  }
  if (!isRecord(value)) return null;
  const resolvedId = typeof value.pilotId === 'string' && value.pilotId.trim() !== ''
    ? value.pilotId.trim()
    : id;
  const rawState = String(value.capabilityState ?? value.state ?? 'unverified');
  const capabilityState = CAPABILITY_STATES.includes(rawState) ? rawState : 'unverified';
  const enabled = value.enabled === true;
  return {
    ...value,
    pilotId: resolvedId,
    key: typeof value.key === 'string' && value.key !== '' ? value.key : `pilots.${resolvedId}`,
    enabled,
    effectiveEnabled: typeof value.effectiveEnabled === 'boolean' ? value.effectiveEnabled : enabled,
    capabilityState,
    effectiveActive: value.effectiveActive === true,
    source: typeof value.source === 'string' && value.source !== '' ? value.source : 'default',
    reasonCode: typeof value.reasonCode === 'string' ? value.reasonCode : '',
    envVar: typeof value.envVar === 'string' ? value.envVar : '',
    label: typeof value.label === 'string' ? value.label : resolvedId,
  };
}

export function normalizePilotsMap(raw) {
  if (!isRecord(raw)) return {};
  const source = isRecord(raw.pilots) ? raw.pilots : raw;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (RESERVED_PILOT_KEYS.has(key)) continue;
    const entry = normalizePilotEntry(key, value);
    if (!entry) continue;
    out[entry.pilotId] = entry;
  }
  return out;
}

/** Normalize `pilotCapability` / `capabilityView` maps into id -> boolean. */
export function normalizePilotCapability(raw) {
  if (!isRecord(raw)) return {};
  const source = isRecord(raw.capabilityView)
    ? raw.capabilityView
    : isRecord(raw.pilotCapability)
      ? raw.pilotCapability
      : isRecord(raw.capability)
        ? raw.capability
        : raw;
  if (isRecord(source) && typeof source.pilotId === 'string' && ('enabled' in source || 'effectiveActive' in source)) {
    return { [source.pilotId]: source.effectiveActive === true };
  }
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (RESERVED_PILOT_KEYS.has(key)) continue;
    const id = String(key).replace(/^pilots\./, '').trim();
    if (id === '') continue;
    if (typeof value === 'boolean') {
      out[id] = value;
    } else if (isRecord(value)) {
      if (typeof value.effectiveActive === 'boolean') out[id] = value.effectiveActive;
      else if (typeof value.capabilityState === 'string') out[id] = value.capabilityState === 'verified';
    }
  }
  return out;
}

function emptySnapshot(source = '') {
  return {
    ok: false,
    view: null,
    revision: null,
    pilots: {},
    pilotCapability: {},
    settings: null,
    overrides: null,
    pinnedKeys: [],
    endpointStates: null,
    hasView: false,
    hasPilots: false,
    hasCapability: false,
    complete: false,
    source,
    raw: null,
  };
}

function normalizePinnedKeys(source) {
  if (isRecord(source)) {
    if (Array.isArray(source.pinnedKeys)) return uniqueStrings(source.pinnedKeys);
    if (Array.isArray(source.pins)) return uniqueStrings(source.pins);
  }
  return [];
}

/**
 * Parse a tool result, a `structuredContent` payload, a settings view or an
 * already-normalized snapshot into one canonical snapshot shape.
 */
export function normalizeSettingsSnapshot(input, options = {}) {
  const structured = toolStructuredContent(input);
  if (!isRecord(structured)) return emptySnapshot(options.source || '');
  const sc = structured;
  const data = isRecord(sc.data) ? sc.data : null;
  const result = isRecord(sc.result) ? sc.result : null;

  const viewCandidates = [
    sc.view,
    sc.unified,
    sc.settingsView,
    sc.unifiedView,
    data && data.view,
    result && result.view,
    isRecord(sc.settings) ? sc.settings.view : null,
    isRecord(sc.document) ? sc.document.view : null,
  ];
  let view = viewCandidates.find(isSettingsViewObject) || null;
  if (!view) {
    for (const candidate of [sc, data, result]) {
      if (isSettingsViewObject(candidate)) {
        view = candidate;
        break;
      }
    }
  }

  const settingsDoc = firstRecord(
    sc.settings,
    sc.document,
    sc.settingsDocument,
    data && data.settings,
    result && result.settings,
  );
  const pilotsRaw = firstRecord(
    sc.pilots,
    view && view.pilots,
    settingsDoc && settingsDoc.pilots,
    data && data.pilots,
    result && result.pilots,
  );
  const pilots = normalizePilotsMap(pilotsRaw);
  const capabilityRaw = firstRecord(
    sc.pilotCapability,
    sc.capabilityView,
    sc.pilotCapabilityView,
    view && view.pilotCapability,
    view && view.capabilityView,
    data && data.pilotCapability,
    result && result.pilotCapability,
    sc.pilot,
  );
  const pilotCapability = normalizePilotCapability(capabilityRaw);
  for (const [id, entry] of Object.entries(pilots)) {
    if (!Object.prototype.hasOwnProperty.call(pilotCapability, id)) {
      pilotCapability[id] = entry.effectiveActive === true;
    }
  }

  const revision = firstInteger(
    sc.revision,
    view && view.revision,
    settingsDoc && settingsDoc.revision,
    data && data.revision,
    result && result.revision,
  );
  const overrides = firstRecord(
    settingsDoc && settingsDoc.overrides,
    sc.overrides,
    sc.presetOverrides,
    view && view.overrides,
    data && data.overrides,
  );
  const pinnedKeys = normalizePinnedKeys(
    view && view.pinnedKeys ? view : settingsDoc && settingsDoc.pinnedKeys ? settingsDoc : sc,
  );
  const endpointStates = firstRecord(
    sc.endpointStates,
    view && view.endpointStates,
    view && view.endpoints,
    data && data.endpointStates,
  );

  let normalizedView = null;
  if (view) {
    normalizedView = { ...view };
    if (normalizedView.revision === undefined && revision !== null) normalizedView.revision = revision;
    if (!isRecord(normalizedView.overrides) && isRecord(overrides)) normalizedView.overrides = cloneRecord(overrides);
    if (!Array.isArray(normalizedView.pinnedKeys)) normalizedView.pinnedKeys = pinnedKeys.slice();
    if (!isRecord(normalizedView.pilots) && Object.keys(pilots).length > 0) normalizedView.pilots = pilots;
    if (!isRecord(normalizedView.pilotCapability) && Object.keys(pilotCapability).length > 0) {
      normalizedView.pilotCapability = pilotCapability;
    }
    if (!isRecord(normalizedView.meta) && isRecord(view.definitions)) normalizedView.meta = view.definitions;
  }

  const hasView = Boolean(normalizedView);
  const hasPilots = Object.keys(pilots).length > 0;
  return {
    ok: sc.ok !== false,
    view: normalizedView,
    revision,
    pilots,
    pilotCapability,
    settings: settingsDoc,
    overrides: isRecord(overrides) ? cloneRecord(overrides) : null,
    pinnedKeys,
    endpointStates,
    hasView,
    hasPilots,
    hasCapability: Object.keys(pilotCapability).length > 0,
    complete: hasView && hasPilots,
    source: options.source || '',
    raw: sc,
  };
}

export const parseSettingsSnapshot = normalizeSettingsSnapshot;
export const parseSettingsResult = normalizeSettingsSnapshot;
export const normalizeSettingsPayload = normalizeSettingsSnapshot;
export const snapshotFromHostResult = normalizeSettingsSnapshot;
export const extractSettingsView = (input) => normalizeSettingsSnapshot(input).view;

/** Merge a newer snapshot over an older one without dropping still-useful data. */
export function mergeSettingsSnapshots(previous, next) {
  const prev = isRecord(previous) ? previous : emptySnapshot('empty');
  const incoming = isRecord(next) ? next : emptySnapshot('empty');
  const view = incoming.view || prev.view || null;
  const revision = Number.isInteger(incoming.revision)
    ? incoming.revision
    : Number.isInteger(prev.revision)
      ? prev.revision
      : null;
  const pilots = Object.keys(incoming.pilots || {}).length > 0 ? incoming.pilots : prev.pilots || {};
  const pilotCapability = Object.keys(incoming.pilotCapability || {}).length > 0
    ? incoming.pilotCapability
    : prev.pilotCapability || {};
  const settings = incoming.settings || prev.settings || null;
  const overrides = isRecord(incoming.overrides) ? incoming.overrides : isRecord(prev.overrides) ? prev.overrides : null;
  const pinnedKeys = asArray(incoming.pinnedKeys).length > 0
    ? incoming.pinnedKeys
    : asArray(prev.pinnedKeys).length > 0
      ? prev.pinnedKeys
      : [];
  const endpointStates = incoming.endpointStates || prev.endpointStates || null;
  let mergedView = view ? { ...view } : null;
  if (mergedView) {
    if (mergedView.revision === undefined && revision !== null) mergedView.revision = revision;
    if (!isRecord(mergedView.overrides) && isRecord(overrides)) mergedView.overrides = cloneRecord(overrides);
    if (!Array.isArray(mergedView.pinnedKeys)) mergedView.pinnedKeys = [...pinnedKeys];
    if (!isRecord(mergedView.pilots) && Object.keys(pilots).length > 0) mergedView.pilots = pilots;
    if (!isRecord(mergedView.pilotCapability) && Object.keys(pilotCapability).length > 0) {
      mergedView.pilotCapability = pilotCapability;
    }
  }
  return {
    ok: incoming.ok === true || prev.ok === true,
    view: mergedView,
    revision,
    pilots,
    pilotCapability,
    settings,
    overrides: isRecord(overrides) ? cloneRecord(overrides) : null,
    pinnedKeys: [...pinnedKeys],
    endpointStates,
    hasView: Boolean(mergedView),
    hasPilots: Object.keys(pilots).length > 0,
    hasCapability: Object.keys(pilotCapability).length > 0,
    complete: Boolean(mergedView) && Object.keys(pilots).length > 0,
    source: incoming.source || prev.source || '',
    raw: incoming.raw || prev.raw || null,
  };
}

export const mergeSnapshots = mergeSettingsSnapshots;

function collectErrorRecords(input) {
  const out = [];
  const queue = [{ value: input, depth: 0 }];
  const seen = new Set();
  while (queue.length > 0 && out.length < 32) {
    const current = queue.shift();
    const value = current.value;
    if (!value || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (current.depth >= 4) continue;
    for (const key of [
      'error',
      'details',
      'body',
      'data',
      'raw',
      'response',
      'structuredContent',
      'cause',
      'result',
      'payload',
    ]) {
      if (key in value && value[key] && typeof value[key] === 'object') {
        queue.push({ value: value[key], depth: current.depth + 1 });
      }
    }
  }
  return out;
}

/** Normalize any thrown tool/HTTP error into a stable diagnostic shape. */
export function parseToolError(input) {
  const records = collectErrorRecords(input);
  let code = '';
  let status = null;
  let message = typeof input === 'string' ? input.trim() : '';
  let expectedRevision = null;
  let currentRevision = null;
  for (const record of records) {
    if (!code && typeof record.code === 'string' && record.code.trim() !== '') code = record.code.trim();
    if (!code && typeof record.errorCode === 'string' && record.errorCode.trim() !== '') {
      code = record.errorCode.trim();
    }
    if (status === null) status = integerOf(record.status ?? record.httpStatus ?? record.statusCode);
    if (!message) {
      if (typeof record.message === 'string' && record.message.trim() !== '') message = record.message.trim();
      else if (typeof record.error === 'string' && record.error.trim() !== '') message = record.error.trim();
      else if (typeof record.detail === 'string' && record.detail.trim() !== '') message = record.detail.trim();
    }
    if (expectedRevision === null) {
      expectedRevision = firstInteger(record.expectedRevision, record.expected_revision);
    }
    if (currentRevision === null) {
      currentRevision = firstInteger(
        record.currentRevision,
        record.actualRevision,
        record.revision,
        record.current_revision,
      );
    }
  }
  const conflict =
    code === REVISION_CONFLICT ||
    status === 409 ||
    /REVISION_CONFLICT|revision conflict|版本冲突/i.test(message);
  if (!code) code = conflict ? REVISION_CONFLICT : status !== null ? `HTTP_${status}` : 'TOOL_ERROR';
  return {
    code,
    status,
    message: message || code,
    expectedRevision,
    currentRevision,
    conflict,
    records,
  };
}

export function isRevisionConflict(input) {
  return parseToolError(input).conflict === true;
}

function createToolFailure(input) {
  const info = parseToolError(input);
  const error = new Error(info.message || info.code);
  error.name = 'SettingsToolError';
  error.code = info.code;
  error.status = info.status;
  error.conflict = info.conflict;
  error.expectedRevision = info.expectedRevision;
  error.currentRevision = info.currentRevision;
  error.details = input;
  return error;
}

function fieldsFromView(view) {
  const out = [];
  const seen = new Set();
  const pushList = (list) => {
    if (!Array.isArray(list)) return;
    for (const field of list) {
      if (!isRecord(field) || typeof field.key !== 'string' || field.key === '') continue;
      if (seen.has(field.key)) continue;
      seen.add(field.key);
      out.push(field);
    }
  };
  pushList(view && view.fields);
  if (Array.isArray(view && view.groups)) {
    for (const group of view.groups) pushList(group && group.fields);
  }
  return out;
}

function metaForView(view, key) {
  if (!isRecord(view)) return null;
  if (isRecord(view.meta) && isRecord(view.meta[key])) return view.meta[key];
  if (isRecord(view.definitions) && isRecord(view.definitions[key])) return view.definitions[key];
  return null;
}

function fieldValueForSave(meta, field, value) {
  const type = (meta && typeof meta.type === 'string' && meta.type) ||
    (field && typeof field.type === 'string' && field.type) ||
    '';
  if (type === 'boolean') return value === true || value === 'true' || value === 1 || value === '1';
  if (type === 'number') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  if (type === 'json' || type === 'object') {
    if (typeof value !== 'string') return value;
    const text = value.trim();
    if (text === '') return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (type === 'select' && Array.isArray(meta && meta.options) && meta.options.length > 0) {
    return meta.options.includes(value) ? value : undefined;
  }
  if (type === 'text' && typeof value === 'string') return value;
  return value;
}

function defaultFieldValue(field) {
  if (!isRecord(field)) return undefined;
  return field.savedValue !== undefined ? field.savedValue : field.effectiveValue;
}

function normalizePinEntries(input) {
  const out = [];
  for (const item of asArray(input)) {
    if (typeof item === 'string') {
      const key = item.trim();
      if (key !== '') out.push({ key });
      continue;
    }
    if (!isRecord(item)) continue;
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    if (key === '') continue;
    out.push(Object.prototype.hasOwnProperty.call(item, 'value') ? { key, value: item.value } : { key });
  }
  return out;
}

function isPatchableKey(key) {
  return typeof key === 'string' && key !== '' && key !== 'basePreset' && key !== 'metrics';
}

function isRuntimeField(meta, field) {
  const storage = (meta && typeof meta.storage === 'string' && meta.storage) ||
    (field && typeof field.storage === 'string' && field.storage) ||
    '';
  if (storage === 'runtime' || storage === 'localStorage') return true;
  const runtime = (meta && typeof meta.runtime === 'string' && meta.runtime) ||
    (field && typeof field.runtime === 'string' && field.runtime) ||
    '';
  return runtime !== '';
}

/**
 * Build the `dsh_settings(action="patch")` payload.
 *
 * `changes` accepts:
 *   values:       { [fieldKey]: newValue }   (incremental overrides; no pin)
 *   pinKeys:      [{ key, value? }]          (explicit pin + override)
 *   restoreKeys:  [fieldKey]                 (clear override + pin)
 *   basePreset:   'economy' | 'balanced' | 'turbo'
 *
 * The patch carries the known override map (so historical hidden pins survive),
 * the full pinned key list, `unsetKeys`, `fieldActions` and `expectedRevision`.
 * Ordinary edits only add overrides — they never add a pin.
 */
export function buildSettingsPatch(snapshotOrView, changes = {}, options = {}) {
  const normalized = isRecord(snapshotOrView) && isRecord(snapshotOrView.view)
    ? snapshotOrView
    : normalizeSettingsSnapshot(snapshotOrView);
  const view = normalized.view;
  if (!isRecord(view)) return null;
  const changeSet = isRecord(changes) ? changes : {};
  const opts = isRecord(options) ? options : {};
  const fieldList = fieldsFromView(view);
  const fieldByKey = new Map();
  for (const field of fieldList) {
    if (!fieldByKey.has(field.key)) fieldByKey.set(field.key, field);
  }
  const settingsDoc = isRecord(normalized.settings) ? normalized.settings : null;
  const baseOverrides = firstRecord(
    normalized.overrides,
    settingsDoc && settingsDoc.overrides,
    view.overrides,
  );
  const baseOverridesKnown = isRecord(baseOverrides);
  const overrides = baseOverridesKnown ? cloneRecord(baseOverrides) : {};
  const pinned = new Set(
    normalized.pinnedKeys.length > 0
      ? normalized.pinnedKeys
      : Array.isArray(view.pinnedKeys)
        ? uniqueStrings(view.pinnedKeys)
        : [],
  );
  const values = isRecord(changeSet.values)
    ? changeSet.values
    : isRecord(changeSet.overrides)
      ? changeSet.overrides
      : {};
  const explicitSetKeys = new Set(asArray(changeSet.setKeys).map((key) => String(key)));
  const pinEntries = normalizePinEntries(changeSet.pinKeys || changeSet.pins);
  const restoreKeys = uniqueStrings(changeSet.restoreKeys || changeSet.restores || changeSet.unsetKeys);
  const touch = new Set();
  const pinOrRestoreActions = new Map();
  const unsetKeys = [];

  for (const [key, rawValue] of Object.entries(values)) {
    if (!isPatchableKey(key)) continue;
    const field = fieldByKey.get(key) || null;
    const meta = metaForView(view, key);
    if (isRuntimeField(meta, field)) continue;
    const value = fieldValueForSave(meta, field, rawValue);
    if (value === undefined) continue;
    const current = defaultFieldValue(field);
    if (!explicitSetKeys.has(key) && current !== undefined && deepEqual(value, current)) continue;
    overrides[key] = value;
    touch.add(key);
  }

  for (const entry of pinEntries) {
    if (!isPatchableKey(entry.key)) continue;
    const field = fieldByKey.get(entry.key) || null;
    const meta = metaForView(view, entry.key);
    if (isRuntimeField(meta, field)) continue;
    let value = entry.value;
    if (value === undefined && Object.prototype.hasOwnProperty.call(values, entry.key)) {
      value = values[entry.key];
    }
    if (value === undefined) value = defaultFieldValue(field);
    const normalizedValue = fieldValueForSave(meta, field, value);
    if (normalizedValue === undefined) continue;
    overrides[entry.key] = normalizedValue;
    pinned.add(entry.key);
    touch.add(entry.key);
    pinOrRestoreActions.set(entry.key, { type: 'pin', key: entry.key, value: normalizedValue });
  }

  for (const key of restoreKeys) {
    if (!isPatchableKey(key)) continue;
    delete overrides[key];
    pinned.delete(key);
    touch.add(key);
    if (!unsetKeys.includes(key)) unsetKeys.push(key);
    pinOrRestoreActions.set(key, { type: 'restore', key });
  }

  const requestedPreset = typeof changeSet.basePreset === 'string'
    ? changeSet.basePreset.trim().toLowerCase()
    : typeof changeSet.preset === 'string'
      ? changeSet.preset.trim().toLowerCase()
      : '';
  const currentPreset = String(view.currentPreset || view.presets?.current || '').trim().toLowerCase();
  const presetChanged = PRESET_IDS.includes(requestedPreset) && requestedPreset !== currentPreset;
  if (touch.size === 0 && !presetChanged) return null;

  const payload = { action: 'patch' };
  if (presetChanged) payload.basePreset = requestedPreset;
  if (touch.size > 0) {
    if (baseOverridesKnown || Object.keys(overrides).length > 0) {
      payload.overrides = overrides;
    }
    payload.pinnedKeys = [...pinned];
    if (unsetKeys.length > 0) payload.unsetKeys = unsetKeys;
    if (pinOrRestoreActions.size > 0) {
      payload.fieldActions = [...pinOrRestoreActions.values()];
    }
  }
  const revision = firstInteger(
    opts.expectedRevision,
    changeSet.expectedRevision,
    normalized.revision,
    view.revision,
  );
  if (revision !== null) payload.expectedRevision = revision;
  return payload;
}

export const createSettingsPatch = buildSettingsPatch;
export const buildSettingsSavePayload = buildSettingsPatch;

/** bulk `pilots.<id>` helpers */
export function pilotFieldKey(pilotIdOrKey) {
  const text = String(pilotIdOrKey ?? '').trim();
  if (text === '') return '';
  return text.startsWith('pilots.') ? text : `pilots.${text}`;
}

export function pilotIdFromKey(pilotIdOrKey) {
  return String(pilotIdOrKey ?? '').replace(/^pilots\./, '').trim();
}

export function buildPilotPatch(snapshotOrView, pilotIdOrKey, enabled, options = {}) {
  const key = pilotFieldKey(pilotIdOrKey);
  if (key === '') return null;
  return buildSettingsPatch(snapshotOrView, { values: { [key]: enabled === true } }, options);
}

/** Read a host-injected first packet / snapshot from common globals or a JSON script. */
export function readInjectedSettingsPayload(win = globalThis) {
  if (!win || typeof win !== 'object') return null;
  for (const name of INJECTED_SETTINGS_GLOBALS) {
    const value = win[name];
    if (!value || typeof value !== 'object') continue;
    const snapshot = normalizeSettingsSnapshot(value, { source: 'injected' });
    if (snapshot.hasView || snapshot.hasPilots) return value;
  }
  const boot = win.__DSH_BOOT__;
  if (isRecord(boot)) {
    for (const name of ['initialToolResult', 'toolResult', 'settingsSnapshot', 'settingsResult', 'initialResult']) {
      const value = boot[name];
      if (!value || typeof value !== 'object') continue;
      const snapshot = normalizeSettingsSnapshot(value, { source: 'injected' });
      if (snapshot.hasView || snapshot.hasPilots) return value;
    }
  }
  const doc = win.document;
  if (!doc) return null;
  const elements = [];
  if (typeof doc.getElementById === 'function') {
    for (const id of ['dsh-settings-snapshot', 'dsh-settings-boot']) {
      const element = doc.getElementById(id);
      if (element) elements.push(element);
    }
  }
  if (typeof doc.querySelectorAll === 'function') {
    try {
      for (const element of Array.from(
        doc.querySelectorAll('script[type="application/json"][data-dsh-settings], script[data-dsh-settings-snapshot]'),
      )) {
        elements.push(element);
      }
    } catch {
      /* detached / non-DOM documents */
    }
  }
  for (const element of elements) {
    const text = element && typeof element.textContent === 'string' ? element.textContent.trim() : '';
    if (text === '') continue;
    try {
      const parsed = JSON.parse(text);
      const snapshot = normalizeSettingsSnapshot(parsed, { source: 'injected' });
      if (snapshot.hasView || snapshot.hasPilots) return parsed;
    } catch {
      /* ignore malformed injected JSON */
    }
  }
  return null;
}

/**
 * Create the settings RPC client.
 *
 * The first packet is consumed by `consumeInitial` and never causes an extra
 * round-trip. `ensureInitial` only runs when the first packet was missing the
 * view or the pilot detail.
 */
export function createSettingsClient(options = {}) {
  const opts = isRecord(options) ? options : {};
  const host = opts.app || opts.host || null;
  const callTool = typeof opts.callTool === 'function' ? opts.callTool : null;
  const timeoutMs = positiveInteger(opts.timeoutMs, DEFAULT_TOOL_TIMEOUT_MS);
  const firstPacketTimeoutMs = positiveInteger(opts.firstPacketTimeoutMs, FIRST_PACKET_GRACE_MS);
  let snapshot = normalizeSettingsSnapshot(opts.initial ?? opts.snapshot ?? null, { source: 'injected' });
  let firstPacketSeen = Boolean(opts.initial ?? opts.snapshot ?? null) || opts.firstPacketSeen === true;
  let firstPacketTimedOut = false;
  let settingsInflight = null;
  let pilotsInflight = null;
  let disposed = false;
  let lastErrors = [];
  const listeners = new Set();
  const firstPacketWaiters = new Set();

  function notify(event) {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener(snapshot, event);
      } catch {
        /* subscriber failures must not break the client */
      }
    }
  }

  function settleFirstPacketWaiters() {
    for (const finish of [...firstPacketWaiters]) finish();
  }

  async function invokeTool(name, args, callOptions = {}) {
    if (disposed) throw createClientError('CLIENT_DISPOSED', 'settings client disposed');
    const timeout = positiveInteger(callOptions.timeoutMs, timeoutMs);
    const requestPromise = callTool
      ? Promise.resolve().then(() => callTool({ name, arguments: args }))
      : host && typeof host.callServerTool === 'function'
        ? Promise.resolve().then(() => host.callServerTool({ name, arguments: args }))
        : Promise.reject(createClientError('HOST_UNAVAILABLE', 'host tool channel is unavailable'));
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = createClientError('TOOL_TIMEOUT', `${name} timed out after ${timeout}ms`);
        reject(error);
      }, timeout);
    });
    let result;
    try {
      result = await Promise.race([requestPromise, timeoutPromise]);
    } catch (error) {
      throw createToolFailure(error);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    if (result && typeof result === 'object' && result.isError === true) throw createToolFailure(result);
    const structured = toolStructuredContent(result);
    if (!structured) throw createClientError('INVALID_TOOL_RESULT', `${name} returned no structured content`);
    if (structured.ok === false) throw createToolFailure(structured);
    return structured;
  }

  function consumeInitial(result) {
    if (result === undefined || result === null) return snapshot;
    const incoming = normalizeSettingsSnapshot(result, { source: 'first-packet' });
    snapshot = mergeSettingsSnapshots(snapshot, incoming);
    firstPacketSeen = true;
    settleFirstPacketWaiters();
    notify('first-packet');
    return snapshot;
  }

  function waitForFirstPacket(waitMs = firstPacketTimeoutMs) {
    if (firstPacketSeen) return Promise.resolve(snapshot);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        firstPacketWaiters.delete(finish);
        resolve(snapshot);
      };
      timer = setTimeout(() => {
        firstPacketTimedOut = true;
        finish();
      }, positiveInteger(waitMs, firstPacketTimeoutMs));
      firstPacketWaiters.add(finish);
    });
  }

  function loadSettings(reason = 'settings') {
    if (settingsInflight) return settingsInflight;
    let run;
    run = invokeTool(SETTINGS_TOOL_NAMES.settings, { action: 'get' })
      .then((sc) => {
        const incoming = normalizeSettingsSnapshot(sc, { source: reason || 'dsh_settings' });
        snapshot = mergeSettingsSnapshots(snapshot, incoming);
        notify('settings');
        return snapshot;
      })
      .finally(() => {
        if (settingsInflight === run) settingsInflight = null;
      });
    settingsInflight = run;
    return run;
  }

  function loadPilots() {
    if (pilotsInflight) return pilotsInflight;
    let run;
    run = invokeTool(SETTINGS_TOOL_NAMES.pilots, { action: 'status' })
      .then((sc) => {
        const incoming = normalizeSettingsSnapshot(sc, { source: 'dsh_pilots:status' });
        snapshot = mergeSettingsSnapshots(snapshot, incoming);
        notify('pilots');
        return snapshot;
      })
      .finally(() => {
        if (pilotsInflight === run) pilotsInflight = null;
      });
    pilotsInflight = run;
    return run;
  }

  async function ensureInitial() {
    const errors = [];
    if (!snapshot.hasView) {
      try {
        await loadSettings('fallback');
      } catch (error) {
        errors.push(error);
      }
    }
    if (!snapshot.hasPilots) {
      try {
        await loadPilots();
      } catch (error) {
        errors.push(error);
      }
    }
    lastErrors = errors;
    if (!snapshot.hasView) {
      if (errors.length > 0) throw errors[0];
      throw createClientError('SETTINGS_VIEW_MISSING', 'settings snapshot did not include a view');
    }
    return snapshot;
  }

  async function reload() {
    const errors = [];
    try {
      const sc = await invokeTool(SETTINGS_TOOL_NAMES.settings, { action: 'get' });
      const incoming = normalizeSettingsSnapshot(sc, { source: 'reload' });
      snapshot = mergeSettingsSnapshots(snapshot, incoming);
      notify('reload');
    } catch (error) {
      errors.push(error);
    }
    if (!snapshot.hasPilots) {
      try {
        await loadPilots();
      } catch (error) {
        errors.push(error);
      }
    }
    lastErrors = errors;
    if (!snapshot.hasView && errors.length > 0) throw errors[0];
    return snapshot;
  }

  async function save(patch) {
    if (!isRecord(patch)) {
      return {
        ok: false,
        code: 'INVALID_PATCH',
        status: null,
        message: 'settings patch must be an object',
        error: 'settings patch must be an object',
        conflict: false,
        expectedRevision: null,
        currentRevision: null,
      };
    }
    try {
      const sc = await invokeTool(SETTINGS_TOOL_NAMES.settings, { action: 'patch', ...patch });
      const incoming = normalizeSettingsSnapshot(sc, { source: 'save' });
      snapshot = mergeSettingsSnapshots(snapshot, incoming);
      notify('save');
      return { ok: true, snapshot, raw: sc };
    } catch (error) {
      const info = parseToolError(error);
      return {
        ok: false,
        code: info.code,
        status: info.status,
        message: info.message,
        error: info.message,
        conflict: info.conflict === true || info.code === REVISION_CONFLICT,
        expectedRevision: info.expectedRevision,
        currentRevision: info.currentRevision,
        raw: error,
      };
    }
  }

  async function setPilotEnabled(input, enabled, options = {}) {
    const opts2 = isRecord(options) ? options : {};
    const recordInput = isRecord(input) ? input : null;
    const rawKey = recordInput
      ? recordInput.key || recordInput.pilotKey || recordInput.pilotId || ''
      : input;
    const key = pilotFieldKey(rawKey);
    const pilotId = recordInput && typeof recordInput.pilotId === 'string' && recordInput.pilotId !== ''
      ? recordInput.pilotId
      : pilotIdFromKey(rawKey);
    const nextEnabled = recordInput ? recordInput.enabled === true : enabled === true;
    if (key === '') {
      return {
        ok: false,
        code: 'INVALID_PILOT',
        message: 'pilot key is required',
        error: 'pilot key is required',
        conflict: false,
      };
    }
    let nativeError = null;
    if (opts2.usePilotTool !== false) {
      try {
        const action = typeof opts2.pilotAction === 'string' && opts2.pilotAction !== ''
          ? opts2.pilotAction
          : 'set';
        const sc = await invokeTool(SETTINGS_TOOL_NAMES.pilots, {
          action,
          pilotId,
          key,
          enabled: nextEnabled,
          value: nextEnabled,
        });
        const incoming = normalizeSettingsSnapshot(sc, { source: 'dsh_pilots:set' });
        const responseAction = typeof sc.action === 'string' ? sc.action : '';
        const accepted =
          incoming.hasView ||
          incoming.hasPilots ||
          (responseAction !== '' && responseAction !== 'status') ||
          (responseAction === '' && Boolean(sc.pilot || sc.pilots));
        if (accepted) {
          if (!incoming.hasView && !incoming.hasPilots) {
            const nextPilots = { ...snapshot.pilots };
            const existing = nextPilots[pilotId] || { pilotId, key };
            nextPilots[pilotId] = normalizePilotEntry(pilotId, {
              ...existing,
              pilotId,
              key,
              enabled: nextEnabled,
              effectiveEnabled: nextEnabled,
            });
            const nextView = snapshot.view ? { ...snapshot.view, pilots: nextPilots } : snapshot.view;
            snapshot = {
              ...snapshot,
              pilots: nextPilots,
              view: nextView,
              hasPilots: true,
              hasCapability: snapshot.hasCapability,
            };
          } else {
            snapshot = mergeSettingsSnapshots(snapshot, incoming);
          }
          notify('pilot');
          return { ok: true, via: 'dsh_pilots', snapshot, raw: sc };
        }
      } catch (error) {
        nativeError = error;
      }
    }
    const patch = buildSettingsPatch(snapshot, { values: { [key]: nextEnabled } }, opts2);
    if (!patch) {
      return { ok: true, via: 'noop', snapshot, changed: false };
    }
    const result = await save(patch);
    if (result.ok) return { ...result, via: 'dsh_settings' };
    return {
      ...result,
      via: 'dsh_settings',
      nativeError: nativeError ? parseToolError(nativeError) : null,
    };
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function dispose() {
    disposed = true;
    for (const finish of [...firstPacketWaiters]) finish();
    listeners.clear();
  }

  return {
    consumeInitial,
    waitForFirstPacket,
    ensureInitial,
    loadSettings,
    loadPilots,
    refreshPilots: loadPilots,
    reload,
    save,
    setPilotEnabled,
    togglePilot: setPilotEnabled,
    subscribe,
    getSnapshot: () => snapshot,
    getRevision: () => (Number.isInteger(snapshot.revision) ? snapshot.revision : null),
    hasFirstPacket: () => firstPacketSeen,
    firstPacketTimedOut: () => firstPacketTimedOut,
    getLastErrors: () => lastErrors,
    dispose,
  };
}

export default createSettingsClient;
