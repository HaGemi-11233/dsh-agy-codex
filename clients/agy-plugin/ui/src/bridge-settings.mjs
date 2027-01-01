import { DAILY_COPY, USAGE_LABELS as UNIFIED_PRESET_LABELS, usageDraft, renderUsageDiff, usageChoices, usageHelp, isUsageMode, appPreference, SETTINGS_GROUPS, VALUE_LABELS, followsDefault, settingsAdvanced, splitSettingsFields } from './settings-groups.mjs';
const key = 'dsh-agy-bridge.panel.v1';


const UNIFIED_DEFAULT_PRESET_OPTIONS = Object.freeze([
  Object.freeze({ id: 'economy', label: '尽量省', description: '先读较短的历史回复，AGY 更早提醒交接。' }),
  Object.freeze({ id: 'balanced', label: '正常用', description: '保持常规阅读篇幅和提醒时间。' }),
  Object.freeze({ id: 'turbo', label: '少做限制', description: '少截短历史回复，AGY 更晚提醒交接，可能多用一些额度。' }),
]);

const UNIFIED_GROUP_ORDER = Object.keys(SETTINGS_GROUPS);

const UNIFIED_SOURCE_LABELS = Object.freeze({
  env: '环境变量',
  override: '用户覆盖',
  preset: '预设',
  default: '默认',
});

const UNIFIED_APPLIES_LABELS = Object.freeze({
  immediate: '立即生效',
  next_turn: '下一轮生效',
  restart: '重启生效',
});

const UNIFIED_ENDPOINT_LABELS = Object.freeze({
  dsh: 'DSH',
  agy: 'AGY',
  codex: 'Codex',
});

const UNIFIED_STATUS_LABELS = Object.freeze({
  installed: '已安装',
  not_installed: '未安装',
  offline: '离线',
  unauthorized: '未授权',
  unsupported: '不受支持',
});

export function normalizeSettings(value) {
  return {
    automatic: value?.automatic !== false,
    metrics: value?.metrics !== false,
    groupBy: ['workspace', 'task'].includes(value?.groupBy) ? value.groupBy : 'time',
  };
}

export function loadSettings(host) {
  try {
    return normalizeSettings(JSON.parse(host.localStorage.getItem(key)));
  } catch {
    return normalizeSettings();
  }
}

export function saveSettings(host, value) {
  try {
    host.localStorage.setItem(key, JSON.stringify(normalizeSettings(value)));
    return true;
  } catch {
    return false;
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatUnifiedValue(value) {
  if (value === undefined) return '—';
  if (value === null) return 'null';
  if (typeof value === 'string') return value === '' ? '""' : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function unwrapUnifiedInput(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.unified && typeof input.unified === 'object' && !Array.isArray(input.unified)) {
    return input.unified;
  }
  return input;
}

function normalizeGroupsFromView(input) {
  if (!input || typeof input !== 'object') return [];
  const direct = Array.isArray(input.groups)
    ? input.groups
    : Array.isArray(input)
      ? input
      : null;
  if (direct) return direct.filter((group) => group && typeof group === 'object');
  if (!Array.isArray(input.fields)) return [];
  const byGroup = new Map();
  for (const field of input.fields) {
    if (!field || typeof field !== 'object') continue;
    const id = typeof field.group === 'string' ? field.group : 'mode_budget';
    if (!byGroup.has(id)) {
      byGroup.set(id, {
        id,
        label: SETTINGS_GROUPS[id]?.title || id,
        advanced: id === 'diagnostics',
        fields: [],
      });
    }
    byGroup.get(id).fields.push(field);
  }
  return [...byGroup.values()];
}

function sortGroups(groups) {
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const aId = typeof a.group.id === 'string' ? a.group.id : '';
      const bId = typeof b.group.id === 'string' ? b.group.id : '';
      const aRank = UNIFIED_GROUP_ORDER.indexOf(aId);
      const bRank = UNIFIED_GROUP_ORDER.indexOf(bId);
      const rankA = aRank < 0 ? UNIFIED_GROUP_ORDER.length : aRank;
      const rankB = bRank < 0 ? UNIFIED_GROUP_ORDER.length : bRank;
      return rankA - rankB || a.index - b.index;
    })
    .map((entry) => entry.group);
}

function groupLabel(group) {
  if (group && typeof group.label === 'string' && group.label.trim() !== '') {
    return group.label.trim();
  }
  const id = group && typeof group.id === 'string' ? group.id : '';
  return SETTINGS_GROUPS[id]?.title || id || '设置';
}

function endpointStatesFromInput(input) {
  if (!input || typeof input !== 'object') return null;
  const raw = input.endpoints || input.endpointStates || input.states || null;
  return raw && typeof raw === 'object' ? raw : null;
}

function endpointStatus(states, id) {
  if (!states || typeof states !== 'object') return null;
  let raw = states[id];
  if (raw === undefined && states.endpoints && typeof states.endpoints === 'object') {
    raw = states.endpoints[id];
  }
  if (raw === undefined && states.states && typeof states.states === 'object') {
    raw = states.states[id];
  }
  if (raw === undefined) return null;
  if (raw === true) return 'installed';
  if (raw === false) return 'not_installed';
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof raw.status === 'string') return raw.status;
  return 'not_installed';
}

function endpointVisible(states, id) {
  if (!states) return true;
  const status = endpointStatus(states, id);
  if (status === null) return true;
  return status !== 'not_installed';
}

function fieldMeta(input, meta, fieldKey) {
  if (meta && typeof meta === 'object' && meta[fieldKey] && typeof meta[fieldKey] === 'object') {
    return meta[fieldKey];
  }
  if (input && input.meta && typeof input.meta === 'object' && input.meta[fieldKey]) {
    return input.meta[fieldKey];
  }
  if (input && input.definitions && typeof input.definitions === 'object' && input.definitions[fieldKey]) {
    return input.definitions[fieldKey];
  }
  return null;
}

function fieldEndpoint(field, input, meta) {
  if (field && typeof field.endpoint === 'string' && field.endpoint !== '') return field.endpoint;
  const definition = fieldMeta(input, meta, field && field.key);
  if (definition && typeof definition.endpoint === 'string' && definition.endpoint !== '') {
    return definition.endpoint;
  }
  const fieldKey = field && typeof field.key === 'string' ? field.key : '';
  const match =
    /^endpointQuota\.(agy|codex)\./.exec(fieldKey) ||
    /^modelScene\.(agy|codex)(?:Model)?$/.exec(fieldKey);
  return match ? match[1] : null;
}

function fieldLabel(field, input, meta) {
  if (field && typeof field.label === 'string' && field.label.trim() !== '') return field.label.trim();
  const definition = fieldMeta(input, meta, field && field.key);
  if (definition && typeof definition.label === 'string' && definition.label.trim() !== '') {
    return definition.label.trim();
  }
  return field && typeof field.key === 'string' ? field.key : '';
}

function previewKey(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object' && typeof item.key === 'string') return item.key;
  return String(item ?? '');
}

function renderPreviewList(items, attribute) {
  const list = Array.isArray(items) ? items : [];
  const rows = list.length > 0
    ? list.map((item) => `<li>${escapeHtml(previewKey(item))}</li>`).join('')
    : '<li>无</li>';
  return `<ul data-${attribute} data-count="${list.length}">${rows}</ul>`;
}

/**
 * Render the preset-switch preview (pure string function).
 *
 * Lists the keys that will change, the env-controlled keys that keep their
 * env value, and the pinned keys preserved across the switch.
 */
export function renderPresetSwitchPreview(preview) {
  if (!preview || typeof preview !== 'object') return '';
  if (Array.isArray(preview.changes)) return renderUsageDiff(preview.changes);
  const fromPreset = typeof preview.fromPreset === 'string' ? preview.fromPreset : '';
  const toPreset = typeof preview.toPreset === 'string' ? preview.toPreset : '';
  const fromLabel = UNIFIED_PRESET_LABELS[fromPreset] || fromPreset || '—';
  const toLabel = UNIFIED_PRESET_LABELS[toPreset] || toPreset || '—';
  const willChange = Array.isArray(preview.willChange) ? preview.willChange : [];
  const envControlled = Array.isArray(preview.envControlled) ? preview.envControlled : [];
  const pinnedKept = Array.isArray(preview.pinnedKept) ? preview.pinnedKept : [];
  const empty = willChange.length === 0 && envControlled.length === 0 && pinnedKept.length === 0;
  return `<div class="preset-switch-preview" data-preset-preview data-from-preset="${escapeHtml(fromPreset)}" data-to-preset="${escapeHtml(toPreset)}">
    <p data-preview-summary>预设切换预览：${escapeHtml(fromLabel)} → ${escapeHtml(toLabel)}</p>
    <details><summary>查看具体变化</summary>
    <div class="preset-preview-section" data-preview-category="will-change">
      <strong>将变化（${willChange.length}）</strong>
      ${renderPreviewList(willChange, 'will-change')}
    </div>
    <div class="preset-preview-section" data-preview-category="env-controlled">
      <strong>环境覆盖（${envControlled.length}）</strong>
      ${renderPreviewList(envControlled, 'env-controlled')}
    </div>
    <div class="preset-preview-section" data-preview-category="pinned-kept">
      <strong>固定保留（${pinnedKept.length}）</strong>
      ${renderPreviewList(pinnedKept, 'pinned-kept')}
    </div>
    ${empty ? '<p data-preview-empty>切换预设不会改变当前有效值。</p>' : ''}
    </details>
  </div>`;
}

function previewForPreset(input, target) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.previewPreset === 'function') {
    try {
      const computed = input.previewPreset(target);
      if (computed && typeof computed === 'object') return computed;
    } catch {
      /* fall back to precomputed previews */
    }
  }
  const presets = input.presets && typeof input.presets === 'object'
    ? input.presets
    : input.preset && typeof input.preset === 'object'
      ? input.preset
      : null;
  if (presets && presets.previews && typeof presets.previews === 'object' && presets.previews[target]) {
    return presets.previews[target];
  }
  if (input.previews && typeof input.previews === 'object' && input.previews[target]) {
    return input.previews[target];
  }
  if (
    input.preview &&
    typeof input.preview === 'object' &&
    (!input.preview.toPreset || input.preview.toPreset === target)
  ) {
    return input.preview;
  }
  if (
    input.presetPreview &&
    typeof input.presetPreview === 'object' &&
    (!input.presetPreview.toPreset || input.presetPreview.toPreset === target)
  ) {
    return input.presetPreview;
  }
  return null;
}

function presetDataFromInput(input) {
  const presets = input && input.presets && typeof input.presets === 'object'
    ? input.presets
    : input && input.preset && typeof input.preset === 'object'
      ? input.preset
      : {};
  const rawOptions = Array.isArray(presets.options) && presets.options.length > 0
    ? presets.options
    : UNIFIED_DEFAULT_PRESET_OPTIONS;
  const options = [];
  for (const option of rawOptions) {
    if (typeof option === 'string') {
      options.push({ id: option, label: UNIFIED_PRESET_LABELS[option] || option, description: '' });
      continue;
    }
    if (!option || typeof option !== 'object') continue;
    const id = typeof option.id === 'string'
      ? option.id
      : typeof option.value === 'string'
        ? option.value
        : '';
    if (id === '') continue;
    const label = typeof option.label === 'string' && option.label.trim() !== ''
      ? option.label.trim()
      : typeof option.name === 'string' && option.name.trim() !== ''
        ? option.name.trim()
        : UNIFIED_PRESET_LABELS[id] || id;
    options.push({
      id,
      label,
      description: typeof option.description === 'string' ? option.description : '',
    });
  }
  if (options.length === 0) {
    for (const option of UNIFIED_DEFAULT_PRESET_OPTIONS) {
      options.push({ id: option.id, label: option.label, description: option.description });
    }
  }
  const current =
    typeof presets.current === 'string' && presets.current !== ''
      ? presets.current
      : typeof input?.currentPreset === 'string' && input.currentPreset !== ''
        ? input.currentPreset
        : options[0].id;
  return { options, current };
}

function renderEndpointSummary(states) {
  if (!states || typeof states !== 'object') return '';
  const ids = ['dsh', 'agy', 'codex'];
  const extras = [];
  for (const id of Object.keys(states)) {
    if (ids.includes(id) || ['endpoints', 'states', 'dualModeCopy', 'mode', 'copy', 'labels', 'list', 'visible'].includes(id)) {
      continue;
    }
    extras.push(id);
  }
  const allIds = [...ids, ...extras];
  const rows = [];
  for (const id of allIds) {
    const status = endpointStatus(states, id);
    if (status === null) continue;
    const label = UNIFIED_ENDPOINT_LABELS[id] || id;
    const statusLabel = UNIFIED_STATUS_LABELS[status] || status;
    rows.push(
      `<li data-endpoint="${escapeHtml(id)}" data-endpoint-status="${escapeHtml(status)}">${escapeHtml(label)} · ${escapeHtml(statusLabel)}</li>`,
    );
  }
  if (rows.length === 0) return '';
  return `<ul class="settings-endpoint-states" data-endpoint-states>${rows.join('')}</ul>`;
}

const PILOT_SWITCH_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: 'asyncEventWake',
    key: 'pilots.asyncEventWake',
    label: '异步事件唤醒（试点）',
  }),
  Object.freeze({
    id: 'codexLongWait',
    key: 'pilots.codexLongWait',
    label: 'Codex 长等待（试点）',
  }),
  Object.freeze({
    id: 'bridgeCapsule',
    key: 'pilots.bridgeCapsule',
    label: '桥接胶囊（试点）',
  }),
  Object.freeze({
    id: 'autoArchiveOldSession',
    key: 'pilots.autoArchiveOldSession',
    label: '旧会话自动归档（试点）',
  }),
]);

const PILOT_STATE_LABELS = Object.freeze({
  verified: '已验证',
  unverified: '未验证',
  unsupported: '不支持',
  degraded: '降级',
});

function pilotEntryFromView(view, definition) {
  if (!view || typeof view !== 'object') return null;
  const containers = [
    view.pilots,
    view.view && view.view.pilots,
    view.settings && view.settings.pilots,
    view.unified && view.unified.pilots,
    view.data && view.data.pilots,
  ];
  for (const container of containers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const raw = container[definition.id] ?? container[definition.key];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  }
  return null;
}

function renderPilotRow(view, definition) {
  const entry = pilotEntryFromView(view, definition) || {};
  const forcedUnsupported = definition.id === 'codexLongWait';
  const rawState = String(entry.capabilityState ?? entry.state ?? 'unverified');
  const capabilityState = forcedUnsupported
    ? 'unsupported'
    : Object.prototype.hasOwnProperty.call(PILOT_STATE_LABELS, rawState)
      ? rawState
      : 'unverified';
  const stateLabel = PILOT_STATE_LABELS[capabilityState];
  const enabled = entry.enabled === true;
  const effectiveEnabled = typeof entry.effectiveEnabled === 'boolean'
    ? entry.effectiveEnabled
    : enabled;
  const effectiveActive = !forcedUnsupported
    && entry.effectiveActive === true
    && capabilityState === 'verified';
  const source = typeof entry.source === 'string' ? entry.source : 'default';
  const reason = typeof entry.reasonCode === 'string' && entry.reasonCode.trim() !== ''
    ? entry.reasonCode.trim()
    : '';
  return `<li class="pilot-row" data-pilot-key="${escapeHtml(definition.key)}" data-pilot-id="${escapeHtml(definition.id)}" data-pilot-capability="${escapeHtml(capabilityState)}" data-pilot-enabled="${enabled ? 'true' : 'false'}" data-pilot-effective-active="${effectiveActive ? 'true' : 'false'}" data-pilot-effective-enabled="${effectiveEnabled ? 'true' : 'false'}" data-pilot-source="${escapeHtml(source)}">
    <div class="pilot-row-head">
      <label class="pilot-switch" title="实验性开关：由统一设置的 fields[] 值控制">
        <input type="checkbox" data-pilot-switch="${escapeHtml(definition.key)}"${enabled ? ' checked' : ''} disabled />
        <span>${escapeHtml(definition.label)}</span>
      </label>
      <code>${escapeHtml(definition.key)}</code>
      <span class="pilot-badge pilot-badge-${escapeHtml(capabilityState)}" data-pilot-badge="${escapeHtml(capabilityState)}">${escapeHtml(stateLabel)} · ${escapeHtml(capabilityState)}</span>
    </div>
    <div class="pilot-meta">
      <span data-pilot-enabled-label>开关：${enabled ? '开' : '关'}（有效：${effectiveEnabled ? '开' : '关'}）</span>
      <span data-pilot-effective-label>生效状态：${effectiveActive ? '已生效' : '未生效'}</span>
      <span data-pilot-state-label>能力状态：${escapeHtml(stateLabel)}</span>
      ${reason ? `<span data-pilot-reason>原因：${escapeHtml(reason)}</span>` : ''}
    </div>
  </li>`;
}

/**
 * Render the diagnostics "experimental automation" subsection: four pilots.*
 * switches, their capability badges (verified / unverified / unsupported /
 * degraded), effectiveActive and the preset isolation note. The dual-product
 * UI always pins `codexLongWait` to unsupported.
 */
export function renderExperimentalAutomationSection(view) {
  const source = unwrapUnifiedInput(view) || {};
  const rows = PILOT_SWITCH_DEFINITIONS.map((definition) => renderPilotRow(source, definition)).join('');
  return `<section class="settings-pilot-section" data-experimental-automation data-pilots-section>
    <h4>实验性自动化</h4>
    <p class="settings-pilot-intro">4 个独立实验开关默认关闭。只有标为「已生效」的功能才会运行。</p>
    <p class="settings-pilot-preset-note" data-pilot-preset-isolation>切换用量偏好不会改变这些开关。</p>
    <ul class="pilot-list" data-pilot-list>${rows}</ul>
  </section>`;
}

function renderUnifiedField(field, input, meta, states) {
  if (!field || typeof field !== 'object') return '';
  const fieldKey = typeof field.key === 'string' ? field.key : '';
  const endpoint = fieldEndpoint(field, input, meta);
  if (endpoint && !endpointVisible(states, endpoint)) return '';
  const label = DAILY_COPY[fieldKey]?.[0] || fieldLabel(field, input, meta);
  if (isUsageMode(fieldKey) || fieldKey.endsWith('.ignoreQuota')) return appPreference(field, field.savedValue, escapeHtml(label));
  const source = typeof field.source === 'string' ? field.source : 'default';
  const appliesWhen = typeof field.appliesWhen === 'string' ? field.appliesWhen : 'immediate';
  const pinned = field.pinned === true;
  const saved = formatUnifiedValue(field.savedValue);
  const effective = formatUnifiedValue(field.effectiveValue);
  const display = followsDefault(field) ? '使用默认模型'
    : typeof field.effectiveValue === 'boolean' ? (field.effectiveValue ? '开' : '关')
    : VALUE_LABELS[fieldKey]?.[effective] || effective;
  const sourceLabel = UNIFIED_SOURCE_LABELS[source] || source;
  const appliesLabel = UNIFIED_APPLIES_LABELS[appliesWhen] || appliesWhen;
  return `<div class="settings-field" data-field-key="${escapeHtml(fieldKey)}" data-key="${escapeHtml(fieldKey)}" data-field-source="${escapeHtml(source)}" data-source="${escapeHtml(source)}" data-field-applies-when="${escapeHtml(appliesWhen)}" data-applies-when="${escapeHtml(appliesWhen)}" data-field-pinned="${pinned ? 'true' : 'false'}">
    <div class="settings-field-head">
      <strong>${escapeHtml(label)}</strong>
      <span>${escapeHtml(display)}</span>
      ${pinned ? '<span data-pinned-badge="true">已固定</span>' : ''}
    </div>
    <details class="settings-origin">
      <summary>来源与生效方式</summary>
      <code>${escapeHtml(fieldKey)}</code>
      <dl class="settings-field-values">
        <div><dt>保存值</dt><dd data-field-saved>${escapeHtml(saved)}</dd></div>
        <div><dt>有效值</dt><dd data-field-effective>${escapeHtml(effective)}</dd></div>
        <div><dt>来源</dt><dd data-field-source-label="${escapeHtml(source)}">${escapeHtml(sourceLabel)}</dd></div>
        <div><dt>生效时机</dt><dd data-field-applies-label="${escapeHtml(appliesWhen)}">${escapeHtml(appliesLabel)}</dd></div>
      </dl>
      <div class="settings-field-actions">
        <button type="button" class="btn btn-sm" data-field-action="restore" data-key="${escapeHtml(fieldKey)}">恢复继承</button>
        <button type="button" class="btn btn-sm" data-field-action="pin" data-key="${escapeHtml(fieldKey)}">固定当前值</button>
      </div>
    </details>
  </div>`;
}

/**
 * Render the unified settings view (pure string function).
 *
 * First screen: four daily groups (`mode_budget`, `collab_wait`, `model_scene`,
 * `security_perms`) followed by one collapsible `<details>` diagnostics area.
 * Fields show saved/effective values, source and effective timing, plus the
 * "恢复继承" and "固定当前值" actions. Endpoint-scoped fields are hidden when
 * the endpoint is not installed, and the copy switches to dual-end copy when
 * `dualModeCopy` is true / DSH is not installed.
 */
export function renderUnifiedSettingsView(view) {
  const source = unwrapUnifiedInput(view);
  if (!source || typeof source !== 'object') return '';
  const groups = sortGroups(normalizeGroupsFromView(source));
  const meta = source.meta && typeof source.meta === 'object'
    ? source.meta
    : source.definitions && typeof source.definitions === 'object'
      ? source.definitions
      : null;
  const states = endpointStatesFromInput(source);
  const dualModeCopy =
    typeof source.dualModeCopy === 'boolean'
      ? source.dualModeCopy
      : states
        ? endpointStatus(states, 'dsh') !== 'installed'
        : false;
  const copyText = dualModeCopy
    ? '未检测到 DSH，已切换为双端自适应文案（AGY / Codex）。'
    : '已检测到 DSH，显示三端完整文案（DSH / AGY / Codex）。';
  const { current } = presetDataFromInput(source);
  const initialPreview = source.preview || source.presetPreview || previewForPreset(source, current);
  const presetHtml = `<div class="settings-preset" data-preset-selector>
    <label>默认用量偏好
      <select name="preset" data-preset-select${source.presets?.usage?.locked?.basePreset ? ' disabled' : ''}>${usageChoices(current)}</select>
    </label>
    ${usageHelp()}
    <div class="settings-preset-preview" data-preset-preview-host hidden>${renderPresetSwitchPreview(initialPreview)}</div>
  </div>`;
  const groupHtml = groups
    .map((group) => {
      const id = typeof group.id === 'string' ? group.id : '';
      const advanced = group.advanced === true || id === 'diagnostics';
      const fields = Array.isArray(group.fields) ? group.fields : [];
      const visible = fields.filter((field) => field && !['basePreset', 'metrics',
        'modeBudget.repoSwitchNudgeAfterTokens', 'modelScene.sceneRouting',
        'modelScene.fallbackToOtherEndpoint'].includes(field.key) && !field.key?.startsWith('pilots.'));
      const parts = splitSettingsFields(id, visible, (field) => renderUnifiedField(field, source, meta, states));
      const key = escapeHtml(id);
      const diagnostics = id === 'diagnostics'
        ? `<p class="settings-mode-copy" data-dual-mode-copy="${dualModeCopy ? 'true' : 'false'}">${escapeHtml(copyText)}</p>${renderEndpointSummary(states)}`
        : '';
      const pilots = id === 'diagnostics' ? renderExperimentalAutomationSection(source) : '';
      return `<details class="settings-group${advanced ? ' settings-group-advanced' : ''}" name="bridge-dialog-category" data-settings-group="${key}" data-advanced-section="${advanced}">
        <summary>${escapeHtml(SETTINGS_GROUPS[id]?.title || groupLabel(group))}</summary>
        ${id === 'mode_budget' ? presetHtml : ''}
        ${id === 'collab_wait' ? '<div data-local-slot></div>' : ''}
        ${diagnostics}
        <div class="settings-group-fields">${parts.basic}</div>
        ${settingsAdvanced(key, parts.advanced + pilots)}
      </details>`;
    })
    .join('');
  return `<div class="unified-settings" data-unified-settings>
    ${groups.some((group) => group.id === 'mode_budget') ? '' : presetHtml}
    ${groupHtml}
  </div>`;
}

export function openBridgeSettings(doc, current, apply, options) {
  const panel = current && typeof current === 'object' ? current : {};
  let unified = null;
  if (options && typeof options === 'object') {
    if (options.unified && typeof options.unified === 'object') unified = options.unified;
    else if (Array.isArray(options) || Array.isArray(options.groups) || Array.isArray(options.fields)) {
      unified = options;
    }
  }
  if (!unified && panel.unified && typeof panel.unified === 'object') unified = panel.unified;
  const unifiedMarkup = unified ? renderUnifiedSettingsView(unified) :
    options?.loading ? '<p role="status">正在读取共享设置…</p>' : '';
  const dialog = doc.createElement('dialog');
  dialog.className = 'bridge-settings';
  dialog.setAttribute('aria-labelledby', 'bridge-settings-title');
  dialog.innerHTML = `
    <form>
      <h2 id="bridge-settings-title">插件设置</h2>
      <details class="settings-group" data-local-settings>
        <summary>会话列表与自动归档</summary>
        <button type="button" class="btn" data-archive-settings>DSH 会话整理与自动归档</button>
        <label>默认分组
          <select name="groupBy">
            <option value="time">按时间</option>
            <option value="workspace">按项目</option>
            <option value="task">按任务</option>
          </select>
        </label>
        <label>自动刷新会话<input type="checkbox" name="automatic"></label>
        <p>关闭后，打开面板仍会加载一次。需要更新时点「刷新」。</p>
        <label>查询额度与用量统计<input type="checkbox" name="metrics"></label>
        <p>查询可能触发 AGY 授权。关闭后，面板停止请求这两项数据。</p>
        <details>
          <summary>哪些操作还会要求确认？</summary>
          <p>桥默认放行会话列表、进度和等待。派发任务、执行脚本、引用历史等由 AGY 根据已有授权决定。DSH 会话另有审批规则。</p>
          <p>这里只改面板偏好，不修改全局权限。要查看已有放行项，请到 AGY 的 Settings → General → Global Permissions。</p>
        </details>
      </details>
      <div data-shared-panel>${unifiedMarkup}</div>
      <footer>
        <button type="button" class="btn" data-defaults>恢复默认</button>
        <button type="button" class="btn" data-cancel>取消</button>
        <button type="submit" class="btn btn-primary">保存</button>
      </footer>
    </form>`;
  const form = dialog.querySelector('form');
  const { automatic, metrics, groupBy } = form.elements;
  function populate(value) {
    const nextValue = normalizeSettings(value);
    automatic.checked = nextValue.automatic;
    metrics.checked = nextValue.metrics;
    groupBy.value = nextValue.groupBy;
  }
  populate(panel);
  const archive = dialog.querySelector('[data-archive-settings]');
  if (archive) {
    archive.hidden = typeof options?.onArchive !== 'function';
    archive.onclick = options?.onArchive;
  }
  dialog.querySelector('[data-defaults]').onclick = () => populate(normalizeSettings());
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  const pendingActions = [];
  let presetSelect = null;
  function bindSharedControls() {
    // Reuse the live controls so that typing during a slow settings read survives hydration.
    const local = dialog.querySelector('[data-local-settings]');
    const slot = dialog.querySelector('[data-local-slot]');
    if (local && slot) {
      if (local.open) slot.closest('details').open = true;
      if (slot.moveBefore) slot.moveBefore(local, null);
      else slot.append(local);
    }
    presetSelect = typeof dialog.querySelector === 'function'
      ? dialog.querySelector('[data-preset-select]')
      : null;
    const previewHost = typeof dialog.querySelector === 'function'
      ? dialog.querySelector('[data-preset-preview-host]')
      : null;
    function refreshPreview() {
      if (!previewHost || !presetSelect) return;
      const input = unified?.presets?.usage;
      const next = presetSelect.value;
      if (!input) {
        previewHost.hidden = next === presetDataFromInput(unified).current;
        previewHost.innerHTML = renderPresetSwitchPreview(previewForPreset(unified, next));
        return;
      }
      const edits = {};
      const restore = new Set();
      for (const select of Array.from(dialog.querySelectorAll?.('[data-app-mode]') || [])) {
        const key = select.dataset?.appMode;
        const isFlag = select.type === 'checkbox';
        const value = isFlag ? select.checked : select.value;
        if (key && value !== (input.overrides[key] ?? (isFlag ? false : 'inherit'))) edits[key] = value;
      }
      for (const {type, key} of pendingActions) {
        if (type === 'restore') { restore.add(key); delete edits[key]; }
        if (type === 'pin') {
          restore.delete(key);
          const field = unified.fields?.find(f => f.key === key);
          if (field) edits[key] = field.savedValue;
        }
      }
      const preview = usageDraft(input, next, edits, [...restore]);
      previewHost.hidden = preview.hidden;
      previewHost.innerHTML = preview.html;
    }
    if (presetSelect) presetSelect.onchange = refreshPreview;
    for (const select of Array.from(dialog.querySelectorAll?.('[data-app-mode]') || [])) {
      select.onchange = refreshPreview;
    }
    if (typeof dialog.querySelectorAll === 'function') {
      const buttons = dialog.querySelectorAll('[data-field-action]');
      for (const button of Array.from(buttons || [])) {
        const handler = () => {
          const action =
            (button.dataset && typeof button.dataset.fieldAction === 'string' && button.dataset.fieldAction) ||
            (typeof button.getAttribute === 'function' ? button.getAttribute('data-field-action') : '') ||
            '';
          const fieldKey =
            (button.dataset && typeof button.dataset.key === 'string' && button.dataset.key) ||
            (typeof button.getAttribute === 'function' ? button.getAttribute('data-key') : '') ||
            '';
          if (action === '' || fieldKey === '') return;
          pendingActions.push({ type: action, key: fieldKey });
          refreshPreview();
          button.disabled = true;
          if (typeof unified.onFieldAction === 'function') {
            unified.onFieldAction({ type: action, key: fieldKey });
          }
        };
        if (typeof button.addEventListener === 'function') {
          button.addEventListener('click', handler);
        } else {
          button.onclick = handler;
        }
      }
    }
  }
  if (unified) bindSharedControls();
  form.onsubmit = (event) => {
    event.preventDefault();
    const next = normalizeSettings({
      automatic: automatic.checked,
      metrics: metrics.checked,
      groupBy: groupBy.value,
    });
    dialog.close();
    if (!unified) {
      apply(next);
      return;
    }
    const { current: fallbackPreset } = presetDataFromInput(unified);
    const preset =
      presetSelect && typeof presetSelect.value === 'string' && presetSelect.value !== ''
        ? presetSelect.value
        : fallbackPreset;
    apply(next, {
      unified: {
        preset,
        actions: pendingActions.slice(),
        usage: Object.fromEntries(Array.from(dialog.querySelectorAll?.('[data-app-mode]') || [])
          .filter((select) => select.dataset?.appMode)
          .map((select) => [select.dataset.appMode, select.type === 'checkbox' ? select.checked : select.value])),
        preview: previewForPreset(unified, preset),
        pinnedKeys: Array.isArray(unified.pinnedKeys) ? unified.pinnedKeys.slice() : undefined,
      },
    });
  };
  doc.body.append(dialog);
  dialog.showModal();
  return {
    showShared(view) {
      if (!dialog.open) return null;
      const slot = dialog.querySelector('[data-shared-panel]');
      unified = view;
      slot.innerHTML = view ? renderUnifiedSettingsView(view) :
        '<p role="status">共享设置暂不可用，仍可以保存面板偏好。</p>';
      if (unified) bindSharedControls();
      return dialog;
    },
  };
}
