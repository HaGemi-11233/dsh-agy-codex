/**
 * Panel-local preferences and the independent daily-UI visibility map.
 *
 * This module intentionally has no dependency on the session console, quota
 * readers or host-tool dispatch. The standalone settings page imports only
 * these pure helpers so opening it never pulls in session code.
 */

/** localStorage key shared with the legacy settings dialog. */
export const PANEL_PREFERENCES_KEY = 'dsh-agy-bridge.panel.v1';

/** modelScene.* fields hidden from the daily settings UI (5 fields). */
export const HIDDEN_DAILY_MODEL_SCENE_KEYS = Object.freeze([
  'modelScene.defaultModel',
  'modelScene.agyModel',
  'modelScene.codexModel',
  'modelScene.sceneRouting',
  'modelScene.fallbackToOtherEndpoint',
]);

/**
 * Compatibility/advanced fields that stay in the underlying document but are
 * not rendered by the daily settings UI. Saving must never clear their
 * historical overrides or pins.
 */
export const HIDDEN_DAILY_FIELD_KEYS = Object.freeze([
  'modeBudget.repoSwitchNudgeAfterTokens',
  ...HIDDEN_DAILY_MODEL_SCENE_KEYS,
]);

/** Repo-switch controls that remain visible in the daily settings UI. */
export const REPO_SWITCH_DAILY_FIELD_KEYS = Object.freeze([
  'modeBudget.softWarnTokens',
  'modeBudget.maxContextTokens',
]);

/** The only repo-switch pilot exposed by the daily settings UI. */
export const REPO_SWITCH_DAILY_PILOT_KEYS = Object.freeze(['pilots.autoArchiveOldSession']);

/** Fields owned by browser localStorage rather than the shared document. */
export const PANEL_LOCAL_FIELD_KEYS = Object.freeze(['metrics']);

/** Daily labels for the compact repo-switch section. */
export const REPO_SWITCH_LABELS = Object.freeze({
  'modeBudget.softWarnTokens': '预警阈值',
  'modeBudget.maxContextTokens': '交接阈值',
  'pilots.autoArchiveOldSession': '旧会话自动归档',
});

export const DEFAULT_PANEL_PREFERENCES = Object.freeze({
  automatic: true,
  metrics: true,
  groupBy: 'time',
});

/**
 * Machine-readable visibility policy for the standalone page. Keeping this as
 * data (instead of scattering key checks through the renderer) lets callers
 * distinguish "hidden compatibility field" from "shown daily control".
 */
export const PANEL_UI_VISIBILITY = Object.freeze({
  hiddenFields: HIDDEN_DAILY_FIELD_KEYS,
  repoSwitch: Object.freeze({
    fields: REPO_SWITCH_DAILY_FIELD_KEYS,
    pilots: REPO_SWITCH_DAILY_PILOT_KEYS,
  }),
  panelLocalFields: PANEL_LOCAL_FIELD_KEYS,
});

export function getDailyUiVisibilityMap() {
  return {
    hiddenFields: [...HIDDEN_DAILY_FIELD_KEYS],
    repoSwitch: {
      fields: [...REPO_SWITCH_DAILY_FIELD_KEYS],
      pilots: [...REPO_SWITCH_DAILY_PILOT_KEYS],
    },
    panelLocalFields: [...PANEL_LOCAL_FIELD_KEYS],
  };
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Normalize the panel-local preferences with the legacy dialog defaults. */
export function normalizePanelPreferences(value) {
  const source = isRecord(value) ? value : {};
  return {
    automatic: source.automatic !== false,
    metrics: source.metrics !== false,
    groupBy: ['workspace', 'task'].includes(source.groupBy) ? source.groupBy : 'time',
  };
}

export function loadPanelPreferences(host = globalThis) {
  try {
    const storage = host && host.localStorage;
    if (!storage || typeof storage.getItem !== 'function') {
      return normalizePanelPreferences();
    }
    const raw = storage.getItem(PANEL_PREFERENCES_KEY);
    return normalizePanelPreferences(raw ? JSON.parse(raw) : undefined);
  } catch {
    return normalizePanelPreferences();
  }
}

export function savePanelPreferences(host, value) {
  try {
    const storage = host && host.localStorage;
    if (!storage || typeof storage.setItem !== 'function') return false;
    storage.setItem(PANEL_PREFERENCES_KEY, JSON.stringify(normalizePanelPreferences(value)));
    return true;
  } catch {
    return false;
  }
}

export function fieldMetaFor(view, key) {
  if (!view || typeof key !== 'string') return null;
  const meta = isRecord(view.meta) ? view.meta : null;
  if (meta && isRecord(meta[key])) return meta[key];
  if (isRecord(view.definitions) && isRecord(view.definitions[key])) {
    return view.definitions[key];
  }
  return null;
}

/** Flatten `view.fields` and every `view.groups[].fields` without duplicates. */
export function collectViewFields(view) {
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
  if (isRecord(view)) {
    pushList(view.fields);
    if (Array.isArray(view.groups)) {
      for (const group of view.groups) {
        if (isRecord(group)) pushList(group.fields);
      }
    }
  }
  return out;
}

export function isHiddenFieldKey(key) {
  return HIDDEN_DAILY_FIELD_KEYS.includes(key);
}

export function isHiddenSettingsField(key) {
  return isHiddenFieldKey(key);
}

export function isModelSceneFieldKey(key) {
  return HIDDEN_DAILY_MODEL_SCENE_KEYS.includes(key);
}

export function isRepoSwitchFieldKey(key) {
  return REPO_SWITCH_DAILY_FIELD_KEYS.includes(key);
}

export function isRepoSwitchPilotKey(key) {
  return REPO_SWITCH_DAILY_PILOT_KEYS.includes(key);
}

export function isPanelLocalFieldKey(key) {
  return PANEL_LOCAL_FIELD_KEYS.includes(key);
}

/** Normalize one endpoint state from the several shapes the bridge accepts. */
export function endpointStatusOf(view, endpoint) {
  if (!view || typeof endpoint !== 'string' || endpoint === '') return '';
  const states = isRecord(view.endpoints)
    ? view.endpoints
    : isRecord(view.endpointStates)
      ? view.endpointStates
      : null;
  if (!states) return '';
  let raw = states[endpoint];
  if (raw === undefined && isRecord(states.endpoints)) raw = states.endpoints[endpoint];
  if (raw === undefined && isRecord(states.states)) raw = states.states[endpoint];
  if (raw === true) return 'installed';
  if (raw === false || raw === undefined || raw === null) return 'not_installed';
  if (typeof raw === 'string') return raw;
  if (isRecord(raw)) {
    if (typeof raw.status === 'string') return raw.status;
    if (typeof raw.state === 'string') return raw.state;
    if (raw.status === true) return 'installed';
    if (raw.status === false) return 'not_installed';
  }
  return '';
}

export function isEndpointAvailable(view, endpoint) {
  const status = endpointStatusOf(view, endpoint);
  return status === '' || status !== 'not_installed';
}

export function fieldTypeOf(view, field) {
  const key = field && typeof field.key === 'string' ? field.key : '';
  const meta = fieldMetaFor(view, key);
  const type = (meta && typeof meta.type === 'string' && meta.type) || (field && typeof field.type === 'string' && field.type) || '';
  if (type !== '') return type;
  const sample = field ? (field.savedValue !== undefined ? field.savedValue : field.effectiveValue) : undefined;
  if (typeof sample === 'boolean') return 'boolean';
  if (typeof sample === 'number') return 'number';
  if (sample !== null && typeof sample === 'object') return 'json';
  return 'text';
}

export function fieldLabelForPanel(view, field) {
  if (field && typeof field.label === 'string' && field.label.trim() !== '') return field.label.trim();
  const key = field && typeof field.key === 'string' ? field.key : '';
  const meta = fieldMetaFor(view, key);
  if (meta && typeof meta.label === 'string' && meta.label.trim() !== '') return meta.label.trim();
  return key;
}

/**
 * Return a shallow view copy whose groups/fields exclude the hidden daily UI
 * keys. Pass `includeHidden` to inspect everything, or `includeRepoSwitch` /
 * `includePilotControls` when a dedicated section renders those controls.
 */
export function filterViewForPanel(view, options = {}) {
  if (!isRecord(view)) return view;
  const opts = isRecord(options) ? options : {};
  const excluded = new Set();
  if (opts.includeHidden !== true) {
    for (const key of HIDDEN_DAILY_FIELD_KEYS) excluded.add(key);
  }
  if (opts.includeRepoSwitch !== true) {
    for (const key of REPO_SWITCH_DAILY_FIELD_KEYS) excluded.add(key);
  }
  if (opts.includePilotControls !== true) {
    for (const key of REPO_SWITCH_DAILY_PILOT_KEYS) excluded.add(key);
  }
  if (opts.includePanelLocal !== true) {
    for (const key of PANEL_LOCAL_FIELD_KEYS) excluded.add(key);
  }
  if (Array.isArray(opts.excludeKeys)) {
    for (const key of opts.excludeKeys) {
      if (typeof key === 'string' && key !== '') excluded.add(key);
    }
  }
  const keep = (field) => {
    if (!isRecord(field) || typeof field.key !== 'string' || field.key === '') return false;
    if (excluded.has(field.key)) return false;
    if (opts.hideUnavailableEndpoints !== false) {
      const meta = fieldMetaFor(view, field.key) || field;
      const endpoint =
        (meta && typeof meta.endpoint === 'string' && meta.endpoint) ||
        (typeof field.endpoint === 'string' ? field.endpoint : '');
      if (endpoint && !isEndpointAvailable(view, endpoint)) return false;
    }
    return true;
  };
  const groups = Array.isArray(view.groups)
    ? view.groups
        .filter((group) => isRecord(group))
        .map((group) => ({
          ...group,
          fields: Array.isArray(group.fields) ? group.fields.filter(keep) : [],
        }))
        .filter((group) => group.fields.length > 0)
    : [];
  const sourceFields = Array.isArray(view.fields) ? view.fields : collectViewFields(view);
  return {
    ...view,
    groups,
    fields: sourceFields.filter(keep),
  };
}

/** All pilot ids mentioned by the view's pilots map or `pilots.*` fields. */
export function collectPilotIds(view) {
  const ids = [];
  const push = (value) => {
    const id = String(value || '').replace(/^pilots\./, '').trim();
    if (id !== '' && !ids.includes(id)) ids.push(id);
  };
  if (isRecord(view)) {
    if (isRecord(view.pilots)) {
      for (const key of Object.keys(view.pilots)) push(key);
    }
    for (const field of collectViewFields(view)) {
      if (field.key.startsWith('pilots.')) push(field.key);
    }
  }
  return ids;
}
