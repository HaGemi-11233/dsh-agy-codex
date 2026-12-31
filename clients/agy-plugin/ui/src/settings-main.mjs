/**
 * Standalone Bridge Settings entry.
 *
 * This page is intentionally independent from the session console: it imports
 * no session code and never calls session/quota/dispatch-history tools. It
 * renders a full-page editable form (not a dialog) and consumes the
 * `dsh_settings_panel` first packet before ever falling back to
 * `dsh_settings(get)` / `dsh_pilots(status)`.
 */

import { createHostAdapter } from './host-adapter.mjs';
import {
  FIRST_PACKET_GRACE_MS,
  REVISION_CONFLICT,
  buildSettingsPatch,
  createSettingsClient,
  mergeSettingsSnapshots,
  normalizePilotEntry,
  normalizeSettingsSnapshot,
  pilotFieldKey,
  readInjectedSettingsPayload,
} from './settings-client.mjs';
import {
  REPO_SWITCH_DAILY_FIELD_KEYS,
  REPO_SWITCH_LABELS,
  collectPilotIds,
  collectViewFields,
  fieldLabelForPanel,
  fieldMetaFor,
  fieldTypeOf,
  filterViewForPanel,
  isEndpointAvailable,
  isHiddenFieldKey,
  isPanelLocalFieldKey,
  isRepoSwitchFieldKey,
  isRepoSwitchPilotKey,
  loadPanelPreferences,
  normalizePanelPreferences,
  savePanelPreferences,
} from './panel-preferences.mjs';

const PAGE_VERSION = '0.3.0';
const PRESET_IDS = Object.freeze(['economy', 'balanced', 'turbo']);
const PRESET_LABELS = Object.freeze({ economy: '省流', balanced: '均衡', turbo: '全速' });
const GROUP_LABELS = Object.freeze({
  mode_budget: '工作模式与预算',
  collab_wait: '协作与等待',
  model_scene: '模型与场景',
  security_perms: '安全与权限',
  diagnostics: '连接与诊断',
});
const SOURCE_LABELS = Object.freeze({
  env: '环境变量',
  override: '用户覆盖',
  preset: '预设',
  default: '默认',
});
const APPLIES_LABELS = Object.freeze({
  immediate: '立即生效',
  next_turn: '下一轮生效',
  restart: '重启生效',
});
const PILOT_LABELS = Object.freeze({
  asyncEventWake: '异步事件唤醒',
  codexLongWait: 'Codex 长等待',
  bridgeCapsule: '桥接胶囊',
  autoArchiveOldSession: '旧会话自动归档',
});
const PILOT_STATE_LABELS = Object.freeze({
  verified: '已验证',
  unverified: '未验证',
  unsupported: '不支持',
  degraded: '降级',
});
const PILOT_REASON_LABELS = Object.freeze({
  OK: '能力已验证',
  DUAL_REPO_PILOT_DEFERRED: '双仓产品暂缓该试点',
  PRODUCT_NO_CODEX: '双仓产品不含 Codex 长等待',
  INVALID_SETTING_VALUE: '配置值无效，按关闭处理',
  INVALID_ENV_VALUE: '环境变量值无效，按关闭处理',
});
const VALUE_LABELS = Object.freeze({
  tokenUsageMode: Object.freeze({
    both: 'both · 轮次与步骤都注入',
    turn: 'turn · 仅每轮注入',
    step: 'step · 仅每步注入',
    off: 'off · 关闭注入',
  }),
  approvalPolicy: Object.freeze({ never: 'never', 'on-request': 'on-request', untrusted: 'untrusted' }),
  sandboxMode: Object.freeze({
    'read-only': 'read-only',
    'workspace-write': 'workspace-write',
    'danger-full-access': 'danger-full-access',
  }),
  allowedWorkspacesMode: Object.freeze({ registered_only: 'registered_only · 仅已登记', all: 'all · 全部' }),
  readOnlyRootsMode: Object.freeze({ strict: 'strict · 严格', allowlist: 'allowlist · 白名单' }),
  basePreset: PRESET_LABELS,
});
const ENDPOINT_LABELS = Object.freeze({ dsh: 'DSH', agy: 'AGY', codex: 'Codex' });
const ENDPOINT_STATUS_LABELS = Object.freeze({
  installed: '已安装可用',
  not_installed: '未安装',
  offline: '离线',
  unauthorized: '未授权',
  unsupported: '不受支持',
});
const JSON_INVALID = Symbol('settings-json-invalid');

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeId(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '_');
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

function formatValue(value) {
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

function currentPresetOf(view) {
  if (!isRecord(view)) return 'balanced';
  const value = view.currentPreset || (view.presets && view.presets.current) || 'balanced';
  return PRESET_IDS.includes(value) ? value : 'balanced';
}

function normalizePreferences(value) {
  return normalizePanelPreferences(value);
}

function createDraft(snapshot, preferences) {
  return {
    values: new Map(),
    pins: new Set(),
    restores: new Set(),
    basePreset: currentPresetOf(snapshot && snapshot.view),
    preferences: normalizePreferences(preferences),
  };
}

function eventElement(event) {
  const raw = event && event.target;
  if (!raw) return null;
  if (raw.nodeType === 1) return raw;
  return raw.parentElement || null;
}

function closestElement(element, selector) {
  if (!element || typeof element.closest !== 'function') return null;
  try {
    return element.closest(selector);
  } catch {
    return null;
  }
}

function attributeValue(element, name) {
  if (!element) return '';
  if (typeof element.getAttribute === 'function') {
    const value = element.getAttribute(name);
    if (value !== null && value !== undefined) return String(value);
  }
  if (name.startsWith('data-') && element.dataset) {
    const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const value = element.dataset[key];
    if (value !== undefined && value !== null) return String(value);
  }
  return '';
}

function optionValue(option) {
  if (typeof option === 'string') return option;
  if (isRecord(option)) {
    if (typeof option.id === 'string') return option.id;
    if (typeof option.value === 'string') return option.value;
  }
  return '';
}

function optionLabel(key, option) {
  const value = optionValue(option);
  if (isRecord(option)) {
    if (typeof option.label === 'string' && option.label.trim() !== '') return option.label.trim();
    if (typeof option.name === 'string' && option.name.trim() !== '') return option.name.trim();
  }
  const map = VALUE_LABELS[key] || {};
  return map[value] || value;
}

function pilotReasonText(entry, capabilityState, effectiveActive) {
  const code = entry && typeof entry.reasonCode === 'string' ? entry.reasonCode.trim() : '';
  if (code && PILOT_REASON_LABELS[code]) return PILOT_REASON_LABELS[code];
  if (code !== '') return code;
  if (capabilityState === 'verified') {
    return effectiveActive ? '能力已验证并生效' : '能力已验证但当前未生效（检查证据有效期与熔断）';
  }
  return '尚无能力证据';
}

function shellHtml() {
  return `<div class="settings-page" data-settings-page>
    <div class="settings-progress" data-settings-progress data-active="true" role="progressbar" aria-label="正在加载设置"><span></span></div>
    <header class="settings-header">
      <div class="settings-brand">
        <p class="settings-kicker">DSH-AGY-BRIDGE</p>
        <h1 class="settings-title" id="settings-title">Bridge 设置</h1>
        <p class="settings-subtitle" data-settings-subtitle>正在读取独立设置快照…</p>
      </div>
      <div class="settings-header-actions">
        <span class="settings-revision" data-settings-revision>revision —</span>
        <span class="settings-dirty" data-settings-dirty hidden>有未保存修改</span>
        <button type="button" class="settings-button" data-settings-action="reload">重新加载</button>
        <button type="button" class="settings-button settings-button-primary" data-settings-action="save" data-settings-save disabled>保存</button>
      </div>
    </header>
    <div class="settings-alerts" data-settings-alerts></div>
    <main class="settings-content" data-settings-content>${skeletonHtml()}</main>
    <footer class="settings-footer">
      <span>独立设置页 · 仅使用 dsh_settings / dsh_pilots 协议</span>
      <span>保存始终携带 expectedRevision 与增量补丁</span>
    </footer>
  </div>`;
}

function skeletonHtml() {
  const cards = Array.from({ length: 5 }, (_, index) => `<div class="settings-skeleton-card">
      <span class="settings-skeleton-line settings-skeleton-line-short"></span>
      <span class="settings-skeleton-line settings-skeleton-line-title"></span>
      <span class="settings-skeleton-line settings-skeleton-line-input"></span>
      <span class="settings-skeleton-line settings-skeleton-line-meta"></span>
    </div>`).join('');
  return `<div class="settings-skeleton" data-settings-skeleton aria-busy="true">
    <div class="settings-skeleton-head">
      <span class="settings-skeleton-line settings-skeleton-line-title"></span>
      <span class="settings-skeleton-line settings-skeleton-line-meta"></span>
    </div>
    <div class="settings-skeleton-grid">${cards}</div>
  </div>`;
}

function renderPresetPreview(preview) {
  if (!isRecord(preview)) {
    return '<p class="settings-hint" data-preset-preview-empty>预览暂不可用，保存后将按所选预设生效。</p>';
  }
  const from = typeof preview.fromPreset === 'string' ? preview.fromPreset : '';
  const to = typeof preview.toPreset === 'string' ? preview.toPreset : '';
  const listHtml = (items) => {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return '<span class="settings-hint">无</span>';
    return list.map((item) => {
      const key = typeof item === 'string' ? item : isRecord(item) && typeof item.key === 'string' ? item.key : String(item);
      return `<code class="settings-preview-key">${esc(key)}</code>`;
    }).join(' ');
  };
  return `<div class="settings-preset-preview" data-preset-preview data-from-preset="${esc(from)}" data-to-preset="${esc(to)}">
    <p class="settings-preview-summary" data-preview-summary>${esc(PRESET_LABELS[from] || from || '—')} → ${esc(PRESET_LABELS[to] || to || '—')}</p>
    <div class="settings-preview-row"><span>将变化</span><div data-preview-will-change>${listHtml(preview.willChange)}</div></div>
    <div class="settings-preview-row"><span>环境覆盖</span><div data-preview-env-controlled>${listHtml(preview.envControlled)}</div></div>
    <div class="settings-preview-row"><span>固定保留</span><div data-preview-pinned-kept>${listHtml(preview.pinnedKept)}</div></div>
  </div>`;
}

/**
 * Create and mount the independent settings page. The constructor path only
 * draws the static shell + skeleton; `boot()` starts protocol work.
 */
export function createSettingsPage(options = {}) {
  const opts = isRecord(options) ? options : {};
  const win = opts.window || (typeof window !== 'undefined' ? window : null);
  const doc = opts.document || (win && win.document) || (typeof document !== 'undefined' ? document : null);
  if (!doc) throw new Error('settings page requires a document');
  const root =
    opts.root ||
    (typeof doc.getElementById === 'function' ? doc.getElementById('settings-app') || doc.getElementById('app') : null) ||
    doc.body;
  if (!root) throw new Error('settings page root not found');

  const initialSnapshot = normalizeSettingsSnapshot(opts.initial ?? null, { source: 'initial' });
  const initialPreferences = loadPanelPreferences(win);
  const state = {
    root,
    win,
    doc,
    app: null,
    host: null,
    client: null,
    snapshot: initialSnapshot,
    preferences: initialPreferences,
    initialPreferences: { ...initialPreferences },
    draft: createDraft(initialSnapshot, initialPreferences),
    busy: 'boot',
    error: null,
    notice: null,
    conflict: null,
    fallbackErrors: [],
    injected: initialSnapshot.hasView || initialSnapshot.hasPilots || initialSnapshot.hasCapability,
    mounted: false,
    booted: false,
    disposed: false,
    toolResultSeen: false,
    themeFns: null,
  };

  function q(selector) {
    return typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
  }

  function mount() {
    root.innerHTML = shellHtml();
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('click', handleClick);
      root.addEventListener('change', handleChange);
      root.addEventListener('input', handleInput);
    }
    state.mounted = true;
    syncChrome();
  }

  function render() {
    if (state.disposed) return;
    syncChrome();
    renderAlerts();
    renderContent();
  }

  function currentField(key) {
    const view = state.snapshot.view;
    if (!isRecord(view)) return null;
    for (const field of collectViewFields(view)) {
      if (field && field.key === key) return field;
    }
    return null;
  }

  function controlValue(field) {
    const key = field.key;
    if (key === 'basePreset') return state.draft.basePreset;
    if (state.draft.values.has(key)) return state.draft.values.get(key);
    return field.savedValue !== undefined ? field.savedValue : field.effectiveValue;
  }

  function draftIsDirty() {
    const view = state.snapshot.view;
    if (!isRecord(view)) return false;
    if (state.draft.values.size > 0) return true;
    if (state.draft.pins.size > 0 || state.draft.restores.size > 0) return true;
    if (state.draft.basePreset !== currentPresetOf(view)) return true;
    return !deepEqual(normalizePreferences(state.draft.preferences), state.initialPreferences);
  }

  function syncChrome() {
    const view = state.snapshot.view;
    const revision = Number.isInteger(state.snapshot.revision)
      ? state.snapshot.revision
      : isRecord(view) && Number.isInteger(view.revision)
        ? view.revision
        : null;
    const progress = q('[data-settings-progress]');
    if (progress) progress.setAttribute('data-active', state.busy !== null ? 'true' : 'false');
    const revisionNode = q('[data-settings-revision]');
    if (revisionNode) revisionNode.textContent = revision === null ? 'revision —' : `revision ${revision}`;
    const subtitle = q('[data-settings-subtitle]');
    if (subtitle) {
      if (isRecord(view)) {
        const pilotCount = isRecord(view.pilots)
          ? Object.keys(view.pilots).length
          : Object.keys(state.snapshot.pilots || {}).length;
        subtitle.textContent = `统一共享设置 · revision ${revision === null ? '—' : revision} · 试点 ${pilotCount} 项`;
      } else if (state.error) {
        subtitle.textContent = '读取失败';
      } else {
        subtitle.textContent = '正在读取独立设置快照…';
      }
    }
    const dirty = draftIsDirty();
    const dirtyNode = q('[data-settings-dirty]');
    if (dirtyNode) dirtyNode.hidden = !dirty;
    const saveButton = q('[data-settings-save]');
    if (saveButton) saveButton.disabled = !dirty || state.busy !== null || !isRecord(view);
    const reloadButton = q('[data-settings-action="reload"]');
    if (reloadButton) reloadButton.disabled = state.busy !== null;
  }

  function renderAlerts() {
    const slot = q('[data-settings-alerts]');
    if (!slot) return;
    const parts = [];
    if (state.conflict) {
      const expected = state.conflict.expectedRevision;
      const current = state.conflict.currentRevision;
      parts.push(`<div class="settings-alert settings-alert-warning" role="alert" data-settings-conflict>
        <div class="settings-alert-body">
          <strong>保存冲突（${esc(state.conflict.code || REVISION_CONFLICT)}）</strong>
          <p>共享设置已被其他操作更新。期望 revision ${expected === null || expected === undefined ? '—' : esc(expected)}，当前 revision ${current === null || current === undefined ? '—' : esc(current)}。你的编辑草稿已保留。</p>
          <p class="settings-alert-detail">${esc(state.conflict.message || '')}</p>
        </div>
        <div class="settings-alert-actions">
          <button type="button" class="settings-button settings-button-small" data-settings-action="reload">重新加载最新设置（放弃草稿）</button>
          <button type="button" class="settings-button settings-button-small settings-button-ghost" data-settings-action="dismiss-conflict">保留草稿继续编辑</button>
        </div>
      </div>`);
    }
    if (state.notice && state.notice.text) {
      const kind = ['success', 'error', 'warning', 'info'].includes(state.notice.kind) ? state.notice.kind : 'info';
      parts.push(`<div class="settings-alert settings-alert-${kind}" role="${kind === 'error' ? 'alert' : 'status'}" data-settings-notice>
        <span>${esc(state.notice.text)}</span>
        <button type="button" class="settings-alert-close" data-settings-action="dismiss-notice" aria-label="关闭提示">×</button>
      </div>`);
    }
    slot.innerHTML = parts.join('');
  }

  function renderContent() {
    const slot = q('[data-settings-content]');
    if (!slot) return;
    if (!isRecord(state.snapshot.view)) {
      if (state.error) {
        slot.innerHTML = `<div class="settings-empty" data-settings-error>
          <h2>无法读取设置</h2>
          <p> ${esc(state.error.message || String(state.error))}</p>
          <p class="settings-hint">首包快照缺失时才会补发 dsh_settings(get) / dsh_pilots(status)。</p>
          <button type="button" class="settings-button settings-button-primary" data-settings-action="retry">重试</button>
        </div>`;
      } else {
        slot.innerHTML = skeletonHtml();
      }
      return;
    }
    slot.innerHTML = renderSettingsForm();
  }

  function renderSettingsForm() {
    const view = state.snapshot.view;
    const fieldByKey = new Map();
    for (const field of collectViewFields(view)) {
      if (field && typeof field.key === 'string' && !fieldByKey.has(field.key)) fieldByKey.set(field.key, field);
    }
    const display = filterViewForPanel(view, { excludeKeys: ['basePreset'] });
    const groups = Array.isArray(display.groups) && display.groups.length > 0
      ? display.groups
      : fallbackGroups(Array.isArray(display.fields) ? display.fields : []);
    const normalGroups = [];
    const advancedGroups = [];
    for (const group of groups) {
      if (!isRecord(group)) continue;
      const id = typeof group.id === 'string' ? group.id : '';
      if (group.advanced === true || id === 'diagnostics') advancedGroups.push(group);
      else normalGroups.push(group);
    }
    const normalHtml = normalGroups.map((group) => renderGroup(view, group, false)).join('');
    const advancedHtml = advancedGroups.map((group) => renderGroup(view, group, true)).join('');
    const pilotsWarning = !state.snapshot.hasPilots
      ? '<div class="settings-alert settings-alert-warning" data-settings-pilots-warning>试点状态暂不可用：dsh_pilots 未返回能力数据。</div>'
      : '';
    return `<div class="settings-layout">
      <div class="settings-main-column">
        ${renderPresetSection(view, fieldByKey.get('basePreset'))}
        ${renderRepoSection(view, fieldByKey)}
        ${pilotsWarning}
        ${normalHtml}
        ${advancedHtml}
        ${renderPilotsSection(view, fieldByKey)}
      </div>
      <aside class="settings-side-column">
        ${renderPanelPreferences(view, fieldByKey.get('metrics'))}
        ${renderEndpointCard(view, fieldByKey)}
        ${renderHiddenPolicyCard()}
      </aside>
    </div>`;
  }

  function fallbackGroups(fields) {
    const map = new Map();
    for (const field of fields) {
      if (!isRecord(field)) continue;
      const id = typeof field.group === 'string' && field.group !== '' ? field.group : 'mode_budget';
      if (!map.has(id)) {
        map.set(id, {
          id,
          label: GROUP_LABELS[id] || id,
          description: '',
          advanced: id === 'diagnostics',
          fields: [],
        });
      }
      map.get(id).fields.push(field);
    }
    return [...map.values()];
  }

  function renderGroup(view, group, advanced) {
    const id = typeof group.id === 'string' ? group.id : '';
    const label = typeof group.label === 'string' && group.label.trim() !== ''
      ? group.label.trim()
      : GROUP_LABELS[id] || id || '设置';
    const fields = Array.isArray(group.fields) ? group.fields : [];
    const fieldsHtml = fields.map((field) => renderField(view, field)).join('');
    const description = typeof group.description === 'string' && group.description.trim() !== ''
      ? `<p class="settings-section-desc">${esc(group.description)}</p>`
      : '';
    if (advanced) {
      return `<details class="settings-section settings-section-advanced" data-settings-group="${esc(id)}" data-advanced-section="true">
        <summary><span>${esc(label)}</span><span class="settings-section-count">${fields.length}</span></summary>
        ${description}
        <div class="settings-fields">${fieldsHtml || '<p class="settings-hint">暂无字段</p>'}</div>
      </details>`;
    }
    return `<section class="settings-section" data-settings-group="${esc(id)}" data-advanced-section="false">
      <header class="settings-section-head"><h2>${esc(label)}</h2><span class="settings-section-count">${fields.length}</span></header>
      ${description}
      <div class="settings-fields">${fieldsHtml || '<p class="settings-hint">暂无字段</p>'}</div>
    </section>`;
  }

  function renderControl(key, type, value, meta, disabled) {
    const disabledAttr = disabled ? ' disabled' : '';
    const common = `data-settings-field data-field-key="${esc(key)}" data-field-type="${esc(type)}"${disabledAttr}`;
    const id = `settings-field-${safeId(key)}`;
    if (type === 'boolean') {
      const checked = value === true || value === 'true' ? ' checked' : '';
      return `<label class="settings-switch" for="${id}">
        <input id="${id}" type="checkbox" ${common}${checked}>
        <span class="settings-switch-ui" aria-hidden="true"></span>
        <span class="settings-switch-state" data-switch-state>${checked ? '开' : '关'}</span>
      </label>`;
    }
    if (type === 'number') {
      const text = value === undefined || value === null ? '' : String(value);
      return `<input id="${id}" class="settings-input" type="number" inputmode="decimal" step="any" ${common} value="${esc(text)}">`;
    }
    if (type === 'select') {
      const options = Array.isArray(meta && meta.options) ? meta.options : [];
      if (options.length === 0) {
        return `<input id="${id}" class="settings-input" type="text" ${common} value="${esc(value === undefined || value === null ? '' : String(value))}">`;
      }
      const values = options.map(optionValue).filter((item) => item !== '');
      const current = value === undefined || value === null ? '' : String(value);
      if (current !== '' && !values.includes(current)) values.push(current);
      const optionsHtml = values.map((item) => `<option value="${esc(item)}"${item === current ? ' selected' : ''}>${esc(optionLabel(key, item))}</option>`).join('');
      return `<select id="${id}" class="settings-select" ${common}>${optionsHtml}</select>`;
    }
    if (type === 'json' || type === 'object') {
      let text = '';
      if (typeof value === 'string') text = value;
      else if (value !== undefined && value !== null) {
        try {
          text = JSON.stringify(value, null, 2);
        } catch {
          text = String(value);
        }
      }
      return `<textarea id="${id}" class="settings-textarea" rows="4" spellcheck="false" ${common}>${esc(text)}</textarea>`;
    }
    return `<input id="${id}" class="settings-input" type="text" ${common} value="${esc(value === undefined || value === null ? '' : String(value))}">`;
  }

  function renderField(view, field, options = {}) {
    if (!isRecord(field) || typeof field.key !== 'string') return '';
    const key = field.key;
    if (key === '') return '';
    if (!options.allowHidden && isHiddenFieldKey(key)) return '';
    if (!options.allowRepoSwitch && isRepoSwitchFieldKey(key)) return '';
    if (!options.allowPanelLocal && isPanelLocalFieldKey(key)) return '';
    if (isRepoSwitchPilotKey(key)) return '';
    if (key === 'basePreset' && options.allowBasePreset !== true) return '';
    if (key !== 'basePreset' && key.startsWith('pilots.')) return '';
    const meta = fieldMetaFor(view, key) || {};
    const endpoint = (typeof meta.endpoint === 'string' && meta.endpoint) || (typeof field.endpoint === 'string' ? field.endpoint : '');
    if (endpoint && !options.allowUnavailableEndpoint && !isEndpointAvailable(view, endpoint)) return '';
    const runtime = (typeof meta.runtime === 'string' && meta.runtime) || (typeof field.runtime === 'string' ? field.runtime : '');
    const storage = (typeof meta.storage === 'string' && meta.storage) || (typeof field.storage === 'string' ? field.storage : 'shared');
    const envLocked = field.source === 'env';
    const editable = storage === 'shared' && runtime === '' && !envLocked;
    const type = fieldTypeOf(view, field);
    const value = controlValue(field);
    const label = options.label || fieldLabelForPanel(view, field) || key;
    const description = typeof meta.description === 'string' ? meta.description : '';
    const source = typeof field.source === 'string' ? field.source : 'default';
    const appliesWhen = typeof field.appliesWhen === 'string'
      ? field.appliesWhen
      : typeof meta.appliesWhen === 'string'
        ? meta.appliesWhen
        : '';
    const sourceLabel = SOURCE_LABELS[source] || source;
    const appliesLabel = APPLIES_LABELS[appliesWhen] || appliesWhen;
    const pinned = field.pinned === true || state.draft.pins.has(key);
    const restoreSelected = state.draft.restores.has(key);
    const modified = state.draft.values.has(key) && !deepEqual(value, field.savedValue);
    const canRestore = editable && (field.pinned === true || source === 'override' || state.draft.pins.has(key) || restoreSelected);
    const restoreDisabled = !canRestore || restoreSelected;
    const pinDisabled = !editable;
    const envHint = envLocked
      ? `<span class="settings-hint-inline">环境变量 ${esc(Array.isArray(meta.env) ? meta.env.join(' / ') : '')} 优先，页面内不可覆盖</span>`
      : '';
    const runtimeHint = runtime !== ''
      ? `<span class="settings-hint-inline">实时状态（只读）</span>`
      : '';
    const restoreBadge = `<span class="settings-badge settings-badge-warning" data-field-restore-badge${restoreSelected ? '' : ' hidden'}>保存后恢复继承</span>`;
    const modifiedBadge = `<span class="settings-badge settings-badge-info" data-field-modified${modified ? '' : ' hidden'}>已修改</span>`;
    const pinnedBadge = pinned && !restoreSelected
      ? `<span class="settings-badge settings-badge-pinned" data-pinned-badge="true">已固定</span>`
      : '';
    return `<div class="settings-field${options.compact ? ' settings-field-compact' : ''}" data-field-card data-field-key="${esc(key)}" data-field-type="${esc(type)}" data-field-source="${esc(source)}" data-field-pinned="${pinned && !restoreSelected ? 'true' : 'false'}">
      <div class="settings-field-head">
        <label class="settings-field-title" for="settings-field-${safeId(key)}">${esc(label)}</label>
        <code class="settings-field-key">${esc(key)}</code>
        <span class="settings-badges">
          ${pinnedBadge}
          ${modifiedBadge}
          ${restoreBadge}
          <span class="settings-badge" data-field-source-badge>${esc(sourceLabel)}</span>
          <span class="settings-badge" data-field-applies-badge>${esc(appliesLabel)}</span>
        </span>
      </div>
      ${description ? `<p class="settings-field-desc">${esc(description)}</p>` : ''}
      <div class="settings-field-control">${renderControl(key, type, value, meta, !editable)}</div>
      <p class="settings-field-error" data-field-error hidden></p>
      <div class="settings-field-meta">
        <span>保存值 <code>${esc(formatValue(field.savedValue))}</code></span>
        <span>有效值 <code>${esc(formatValue(field.effectiveValue))}</code></span>
        ${envHint}
        ${runtimeHint}
      </div>
      <div class="settings-field-actions">
        <button type="button" class="settings-button settings-button-small" data-field-action="restore" data-key="${esc(key)}"${restoreDisabled ? ' disabled' : ''}>${restoreSelected ? '已选择恢复继承' : '恢复继承'}</button>
        <button type="button" class="settings-button settings-button-small" data-field-action="pin" data-key="${esc(key)}"${pinDisabled ? ' disabled' : ''}>${pinned ? '更新固定值' : '固定当前值'}</button>
      </div>
    </div>`;
  }

  function renderPresetSection(view, basePresetField) {
    const meta = fieldMetaFor(view, 'basePreset') || {};
    const rawOptions = Array.isArray(view.presets && view.presets.options)
      ? view.presets.options
      : Array.isArray(meta.options)
        ? meta.options
        : PRESET_IDS;
    const options = [];
    for (const option of rawOptions) {
      const value = optionValue(option);
      if (value === '') continue;
      if (!options.some((item) => item.value === value)) {
        options.push({ value, label: optionLabel('basePreset', option) });
      }
    }
    if (options.length === 0) {
      for (const value of PRESET_IDS) options.push({ value, label: PRESET_LABELS[value] });
    }
    const current = PRESET_IDS.includes(state.draft.basePreset)
      ? state.draft.basePreset
      : currentPresetOf(view);
    const envLocked = basePresetField && basePresetField.source === 'env';
    const optionsHtml = options
      .map((option) => `<option value="${esc(option.value)}"${option.value === current ? ' selected' : ''}>${esc(option.label)}</option>`)
      .join('');
    const preview = view.presets && view.presets.previews && view.presets.previews[current]
      ? view.presets.previews[current]
      : null;
    const label = typeof meta.label === 'string' && meta.label.trim() !== '' ? meta.label.trim() : '行为预设';
    const description = typeof meta.description === 'string' && meta.description.trim() !== ''
      ? meta.description.trim()
      : '基础预设。单字段覆盖写入 overrides，跨预设固定值写入 pinnedKeys。';
    return `<section class="settings-section settings-preset-section" data-settings-section="preset">
      <header class="settings-section-head">
        <h2>${esc(label)}</h2>
        <span class="settings-badge settings-badge-accent" data-preset-current>${esc(PRESET_LABELS[current] || current)}</span>
      </header>
      <p class="settings-section-desc">${esc(description)}</p>
      <div class="settings-preset-control">
        <label class="settings-control-label" for="settings-preset-select">预设档位</label>
        <select id="settings-preset-select" class="settings-select" data-preset-select data-field-key="basePreset"${envLocked ? ' disabled' : ''}>${optionsHtml}</select>
      </div>
      ${envLocked ? '<p class="settings-hint" data-preset-env-note>基础预设由环境变量控制，页面内不可修改。</p>' : ''}
      <div data-preset-preview-host>${renderPresetPreview(preview)}</div>
      <p class="settings-hint">切换预设会移除未固定字段的覆盖；保存时携带 basePreset 与 expectedRevision。</p>
    </section>`;
  }

  function renderRepoSection(view, fieldByKey) {
    const fieldHtml = REPO_SWITCH_DAILY_FIELD_KEYS.map((key) => {
      const field = fieldByKey.get(key);
      if (!field) return '';
      return renderField(view, field, {
        label: REPO_SWITCH_LABELS[key],
        allowRepoSwitch: true,
        allowUnavailableEndpoint: true,
        compact: true,
      });
    }).join('');
    const autoField = fieldByKey.get('pilots.autoArchiveOldSession') || null;
    const autoExists = Boolean(
      autoField ||
      (state.snapshot.pilots && state.snapshot.pilots.autoArchiveOldSession) ||
      (view.pilots && view.pilots.autoArchiveOldSession),
    );
    const autoHtml = autoExists
      ? renderPilotRow('autoArchiveOldSession', autoField, {
          compact: true,
          label: REPO_SWITCH_LABELS['pilots.autoArchiveOldSession'],
        })
      : '';
    return `<section class="settings-section settings-repo-section" data-settings-section="repo-switch">
      <header class="settings-section-head"><h2>换仓与归档</h2><span class="settings-section-count">3</span></header>
      <p class="settings-section-desc">日常只保留预警阈值、交接阈值与旧会话自动归档；其他兼容换仓/模型字段不在此页展示，保存不会清除其历史覆盖与固定项。</p>
      <div class="settings-repo-grid">
        ${fieldHtml || '<p class="settings-hint">当前快照未提供换仓阈值字段。</p>'}
        ${autoHtml}
      </div>
    </section>`;
  }

  function resolvePilotEntry(pilotId, field) {
    const snapshot = state.snapshot;
    const raw =
      (snapshot.pilots && snapshot.pilots[pilotId]) ||
      (snapshot.view && snapshot.view.pilots && snapshot.view.pilots[pilotId]) ||
      null;
    if (raw) {
      const normalized = normalizePilotEntry(pilotId, raw);
      if (normalized) return normalized;
    }
    const meta = fieldMetaFor(snapshot.view, `pilots.${pilotId}`);
    return {
      pilotId,
      key: `pilots.${pilotId}`,
      enabled: field ? field.savedValue === true : false,
      effectiveEnabled: field ? field.effectiveValue === true : false,
      source: field ? field.source || 'default' : 'default',
      capabilityState: 'unverified',
      effectiveActive: Boolean(snapshot.pilotCapability && snapshot.pilotCapability[pilotId] === true),
      reasonCode: '',
      label: (meta && typeof meta.label === 'string' && meta.label) || PILOT_LABELS[pilotId] || pilotId,
    };
  }

  function renderPilotRow(pilotId, field, options = {}) {
    const entry = resolvePilotEntry(pilotId, field);
    const key = entry.key || pilotFieldKey(pilotId);
    const label = options.label || PILOT_LABELS[pilotId] || entry.label || pilotId;
    const capabilityState = PILOT_STATE_LABELS[entry.capabilityState] ? entry.capabilityState : 'unverified';
    const effectiveActive = entry.effectiveActive === true ||
      Boolean(state.snapshot.pilotCapability && state.snapshot.pilotCapability[pilotId] === true);
    const enabled = entry.enabled === true;
    const envLocked = entry.source === 'env' || (field && field.source === 'env');
    const stateLabel = PILOT_STATE_LABELS[capabilityState];
    const reason = pilotReasonText(entry, capabilityState, effectiveActive);
    const meta = fieldMetaFor(state.snapshot.view, `pilots.${pilotId}`) || {};
    const description = typeof meta.description === 'string' && meta.description.trim() !== ''
      ? meta.description.trim()
      : '';
    const note = enabled
      ? effectiveActive
        ? '配置已开且能力已验证，当前实际生效。'
        : '配置已开，但尚未实际生效（需能力已验证、证据有效且未熔断）。'
      : '配置关闭，不会实际生效。';
    return `<div class="settings-pilot${options.compact ? ' settings-pilot-compact' : ''}" data-pilot-row data-pilot-id="${esc(pilotId)}" data-pilot-key="${esc(key)}" data-pilot-enabled="${enabled ? 'true' : 'false'}" data-pilot-capability="${esc(capabilityState)}" data-pilot-effective-active="${effectiveActive ? 'true' : 'false'}">
      <div class="settings-pilot-head">
        <label class="settings-pilot-title" for="settings-pilot-${safeId(pilotId)}">
          <input id="settings-pilot-${safeId(pilotId)}" type="checkbox" class="settings-pilot-checkbox" data-pilot-switch="${esc(pilotId)}" data-pilot-id="${esc(pilotId)}" data-pilot-key="${esc(key)}"${enabled ? ' checked' : ''}${envLocked ? ' disabled' : ''}>
          <span>${esc(label)}</span>
        </label>
        <span class="settings-badge pilot-badge-${esc(capabilityState)}" data-pilot-badge="${esc(capabilityState)}">${esc(stateLabel)} · ${esc(capabilityState)}</span>
        <code class="settings-field-key">${esc(key)}</code>
      </div>
      ${description ? `<p class="settings-pilot-desc">${esc(description)}</p>` : ''}
      <dl class="settings-pilot-states">
        <div><dt>配置开关</dt><dd data-pilot-enabled-label>${enabled ? '开' : '关'}</dd></div>
        <div><dt>能力探测</dt><dd data-pilot-state-label>${esc(stateLabel)}（${esc(capabilityState)}）</dd></div>
        <div><dt>实际生效</dt><dd data-pilot-effective-label>${effectiveActive ? '已生效' : '未生效'}</dd></div>
      </dl>
      <p class="settings-pilot-reason" data-pilot-reason="${esc(entry.reasonCode || '')}">原因：${esc(reason)}</p>
      <p class="settings-pilot-note">${note}${envLocked ? ' 该试点由环境变量控制。' : ''}</p>
    </div>`;
  }

  function renderPilotsSection(view, fieldByKey) {
    const ids = [];
    const push = (value) => {
      const id = String(value || '').replace(/^pilots\./, '').trim();
      if (id !== '' && id !== 'autoArchiveOldSession' && !ids.includes(id)) ids.push(id);
    };
    for (const id of collectPilotIds(view)) push(id);
    for (const id of Object.keys(state.snapshot.pilots || {})) push(id);
    ids.sort();
    const rows = ids
      .map((pilotId) => renderPilotRow(pilotId, fieldByKey.get(`pilots.${pilotId}`) || null))
      .join('');
    const autoShown = Boolean(
      fieldByKey.get('pilots.autoArchiveOldSession') ||
      (state.snapshot.pilots && state.snapshot.pilots.autoArchiveOldSession) ||
      (view.pilots && view.pilots.autoArchiveOldSession),
    );
    return `<section class="settings-section settings-pilots-section" data-pilots-section>
      <header class="settings-section-head"><h2>试点开关</h2><span class="settings-section-count">${ids.length + (autoShown ? 1 : 0)}</span></header>
      <p class="settings-section-desc">每个试点同时展示三态：enabled 配置开关、capabilityState 能力探测状态、effectiveActive 实际生效状态与原因。开关更新会立即保存为 override，不自动 pin。</p>
      ${autoShown ? '<p class="settings-hint">旧会话自动归档在「换仓与归档」中展示。</p>' : ''}
      ${rows || '<p class="settings-hint">暂无其他试点数据。</p>'}
    </section>`;
  }

  function renderPanelPreferences(view, metricsField) {
    const meta = fieldMetaFor(view, 'metrics') || (isRecord(metricsField) ? metricsField : {});
    const metricsLabel = typeof meta.label === 'string' && meta.label.trim() !== ''
      ? meta.label.trim()
      : '面板查询额度与用量';
    const metricsDescription = typeof meta.description === 'string' && meta.description.trim() !== ''
      ? meta.description.trim()
      : '面板本地偏好；不写入共享设置。';
    const prefs = state.draft.preferences;
    return `<section class="settings-section settings-panel-prefs" data-settings-section="panel-preferences">
      <header class="settings-section-head"><h2>面板本地偏好</h2></header>
      <p class="settings-section-desc">仅保存在本机 localStorage，不进入共享设置，也不会触发额外工具请求。</p>
      <label class="settings-pref-row" for="settings-pref-automatic">
        <span><strong>自动刷新</strong><small>关闭后打开面板仍加载一次；需要更新时手动刷新。</small></span>
        <input id="settings-pref-automatic" type="checkbox" data-panel-pref="automatic"${prefs.automatic ? ' checked' : ''}>
      </label>
      <label class="settings-pref-row" for="settings-pref-metrics">
        <span><strong>${esc(metricsLabel)}</strong><small>${esc(metricsDescription)}</small></span>
        <input id="settings-pref-metrics" type="checkbox" data-panel-pref="metrics"${prefs.metrics ? ' checked' : ''}>
      </label>
      <label class="settings-pref-row" for="settings-pref-group">
        <span><strong>默认分组</strong><small>按时间或按项目展示面板分组。</small></span>
        <select id="settings-pref-group" class="settings-select" data-panel-pref="groupBy">
          <option value="time"${prefs.groupBy === 'time' ? ' selected' : ''}>按时间</option>
          <option value="workspace"${prefs.groupBy === 'workspace' ? ' selected' : ''}>按项目</option>
        </select>
      </label>
    </section>`;
  }

  function renderEndpointCard(view) {
    const states = view.endpointStates || view.endpoints;
    if (!isRecord(states)) return '';
    const ids = ['dsh', 'agy', 'codex'];
    for (const id of Object.keys(states)) {
      if (id === 'endpoints' || id === 'states' || id === 'labels' || id === 'visible' || id === 'mode') continue;
      if (!ids.includes(id)) ids.push(id);
    }
    const rows = [];
    for (const id of ids) {
      let raw = states[id];
      if (raw === undefined && isRecord(states.endpoints)) raw = states.endpoints[id];
      if (raw === undefined) continue;
      let status = '';
      if (raw === true) status = 'installed';
      else if (raw === false || raw === null) status = 'not_installed';
      else if (typeof raw === 'string') status = raw;
      else if (isRecord(raw)) status = raw.status || raw.state || '';
      if (status === '') continue;
      rows.push(`<li data-endpoint="${esc(id)}" data-endpoint-status="${esc(status)}"><span>${esc(ENDPOINT_LABELS[id] || id)}</span><span class="settings-badge">${esc(ENDPOINT_STATUS_LABELS[status] || status)}</span></li>`);
    }
    if (rows.length === 0) return '';
    return `<section class="settings-section settings-endpoints-card" data-settings-section="endpoints">
      <header class="settings-section-head"><h2>端点状态</h2></header>
      <ul class="settings-endpoint-list">${rows.join('')}</ul>
    </section>`;
  }

  function renderHiddenPolicyCard() {
    return `<section class="settings-section settings-policy-card" data-settings-section="hidden-policy">
      <header class="settings-section-head"><h2>兼容字段</h2></header>
      <p class="settings-section-desc">部分换仓与模型兼容字段不在本页展示；保存只提交增量，不会清除它们的历史覆盖与固定项。</p>
    </section>`;
  }

  function applyHostContext(context) {
    const ctx = isRecord(context)
      ? context
      : state.host && typeof state.host.getHostContext === 'function'
        ? state.host.getHostContext()
        : null;
    if (!isRecord(ctx)) return;
    const theme = typeof ctx.theme === 'string' ? ctx.theme : '';
    const fns = state.themeFns;
    if (theme && fns && typeof fns.applyDocumentTheme === 'function') {
      try {
        fns.applyDocumentTheme(theme);
      } catch {
        /* theme application is best-effort */
      }
    } else if (theme && state.doc && state.doc.documentElement) {
      try {
        state.doc.documentElement.setAttribute('data-theme', theme);
      } catch {
        /* ignore */
      }
    }
    if (
      isRecord(ctx.styles) &&
      isRecord(ctx.styles.variables) &&
      fns &&
      typeof fns.applyHostStyleVariables === 'function'
    ) {
      try {
        fns.applyHostStyleVariables(ctx.styles.variables);
      } catch {
        /* ignore */
      }
    }
  }

  async function loadHostAdapter() {
    let AppClass = typeof opts.AppClass === 'function' ? opts.AppClass : null;
    let themeFns = isRecord(opts.themeFns) ? opts.themeFns : null;
    if (!AppClass) {
      try {
        const ext = await import('@modelcontextprotocol/ext-apps');
        AppClass = typeof ext.App === 'function' ? ext.App : null;
        themeFns = {
          applyDocumentTheme: ext.applyDocumentTheme,
          applyHostStyleVariables: ext.applyHostStyleVariables,
        };
      } catch {
        AppClass = null;
        themeFns = null;
      }
    }
    state.themeFns = themeFns;
    const host = createHostAdapter({
      name: 'Bridge 设置',
      version: PAGE_VERSION,
      AppClass: AppClass || undefined,
    });
    return host;
  }

  function resetDraftFromSnapshot() {
    state.draft = createDraft(state.snapshot, state.preferences);
  }

  function handleClientSnapshot(snapshot, event) {
    if (state.disposed) return;
    const hadView = state.snapshot.hasView;
    state.snapshot = snapshot;
    if (!hadView && snapshot.hasView) {
      state.error = null;
      resetDraftFromSnapshot();
    } else if (event === 'first-packet' || event === 'settings' || event === 'reload') {
      resetDraftFromSnapshot();
    }
    if (event === 'reload') state.conflict = null;
    render();
  }

  async function boot() {
    if (state.booted) return api;
    state.booted = true;
    const injectedRaw = opts.initial ?? readInjectedSettingsPayload(win);
    if (injectedRaw) {
      const injected = normalizeSettingsSnapshot(injectedRaw, { source: 'injected' });
      if (injected.hasView || injected.hasPilots || injected.hasCapability) {
        state.snapshot = mergeSettingsSnapshots(state.snapshot, injected);
        state.draft = createDraft(state.snapshot, state.preferences);
        state.injected = true;
      }
    }
    const host = await loadHostAdapter();
    state.host = host;
    state.app = host;
    const hasInitialData = state.snapshot.hasView || state.snapshot.hasPilots || state.snapshot.hasCapability;
    state.client = createSettingsClient({
      app: host,
      initial: hasInitialData ? state.snapshot : null,
      firstPacketSeen: state.injected || hasInitialData,
    });
    state.client.subscribe((snapshot, event) => handleClientSnapshot(snapshot, event));
    host.ontoolresult = (result) => {
      state.toolResultSeen = true;
      state.client.consumeInitial(result);
    };
    host.ontoolinput = () => {};
    host.onhostcontextchanged = (context) => applyHostContext(context);
    if (state.snapshot.hasView) render();
    let connectError = null;
    try {
      await host.connect();
    } catch (error) {
      connectError = error;
    }
    applyHostContext(host.getHostContext ? host.getHostContext() : null);
    if (!state.snapshot.hasView) {
      await state.client.waitForFirstPacket(FIRST_PACKET_GRACE_MS);
      state.snapshot = state.client.getSnapshot();
      if (state.snapshot.hasView) resetDraftFromSnapshot();
    }
    if (!state.snapshot.hasView || !state.snapshot.hasPilots) {
      try {
        state.snapshot = await state.client.ensureInitial();
        state.fallbackErrors = state.client.getLastErrors ? state.client.getLastErrors() : [];
        resetDraftFromSnapshot();
      } catch (error) {
        state.fallbackErrors = state.client.getLastErrors ? state.client.getLastErrors() : [error];
        if (!state.snapshot.hasView) state.error = error;
      }
    }
    if (!state.snapshot.hasView && !state.error) {
      state.error = connectError || new Error('settings snapshot did not include a view');
    }
    if (state.snapshot.hasView) {
      state.error = null;
      if (connectError) {
        state.notice = { kind: 'warning', text: '宿主连接失败：设置可查看，但保存与重试可能不可用。' };
      }
    }
    state.busy = null;
    render();
    return api;
  }

  function buildChanges(view) {
    const fields = new Map();
    for (const field of collectViewFields(view)) {
      if (field && typeof field.key === 'string') fields.set(field.key, field);
    }
    const values = {};
    for (const [key, value] of state.draft.values.entries()) {
      if (key === 'basePreset' || key === 'metrics') continue;
      values[key] = value;
    }
    const pinKeys = [...state.draft.pins].map((key) => {
      const field = fields.get(key);
      const fallback = field ? (field.savedValue !== undefined ? field.savedValue : field.effectiveValue) : undefined;
      return { key, value: state.draft.values.has(key) ? state.draft.values.get(key) : fallback };
    });
    return {
      values,
      pinKeys,
      restoreKeys: [...state.draft.restores],
      basePreset: state.draft.basePreset,
    };
  }

  function setBusy(kind) {
    state.busy = kind || null;
    syncChrome();
  }

  function setConflictFromResult(result) {
    if (!isRecord(result)) return;
    state.conflict = {
      code: result.code || REVISION_CONFLICT,
      expectedRevision: result.expectedRevision ?? null,
      currentRevision: result.currentRevision ?? state.snapshot.revision ?? null,
      message: result.message || result.error || '',
    };
  }

  async function saveSettings() {
    if (state.busy !== null || !state.client) return;
    const view = state.snapshot.view;
    if (!isRecord(view)) return;
    const preferences = normalizePreferences(state.draft.preferences);
    const prefChanged = !deepEqual(preferences, state.initialPreferences);
    const changes = buildChanges(view);
    const patch = buildSettingsPatch(state.snapshot, changes);
    if (!patch) {
      if (prefChanged) {
        const saved = savePanelPreferences(win, preferences);
        if (saved) state.initialPreferences = { ...preferences };
        state.notice = {
          kind: saved ? 'success' : 'error',
          text: saved ? '面板本地偏好已保存' : '面板本地偏好保存失败（宿主存储不可用）',
        };
      } else {
        state.notice = { kind: 'info', text: '没有需要保存的修改' };
      }
      render();
      return;
    }
    state.busy = 'save';
    state.notice = null;
    syncChrome();
    if (prefChanged) {
      const saved = savePanelPreferences(win, preferences);
      if (saved) state.initialPreferences = { ...preferences };
    }
    try {
      const result = await state.client.save(patch);
      if (result.ok) {
        state.snapshot = result.snapshot || state.client.getSnapshot();
        state.draft = createDraft(state.snapshot, preferences);
        state.preferences = preferences;
        state.conflict = null;
        const revision = Number.isInteger(state.snapshot.revision) ? state.snapshot.revision : '—';
        state.notice = { kind: 'success', text: `设置已保存（revision ${revision}）` };
      } else if (result.conflict) {
        setConflictFromResult(result);
        state.notice = { kind: 'warning', text: '保存冲突：编辑草稿已保留，可重新加载最新设置。' };
      } else {
        state.notice = { kind: 'error', text: `保存失败：${result.message || result.code || '未知错误'}` };
      }
    } catch (error) {
      state.notice = { kind: 'error', text: `保存失败：${error.message || String(error)}` };
    } finally {
      state.busy = null;
      render();
    }
  }

  async function reloadSettings() {
    if (state.busy !== null || !state.client) return;
    state.busy = 'reload';
    state.notice = null;
    syncChrome();
    try {
      const snapshot = await state.client.reload();
      state.snapshot = snapshot;
      state.preferences = loadPanelPreferences(win);
      state.initialPreferences = { ...state.preferences };
      state.draft = createDraft(snapshot, state.preferences);
      state.fallbackErrors = state.client.getLastErrors ? state.client.getLastErrors() : [];
      state.conflict = null;
      if (state.fallbackErrors.length > 0 && !snapshot.hasView) state.error = state.fallbackErrors[0];
      else if (snapshot.hasView) state.error = null;
      state.notice = { kind: 'success', text: '已重新加载最新设置' };
    } catch (error) {
      state.notice = { kind: 'error', text: `重新加载失败：${error.message || String(error)}` };
    } finally {
      state.busy = null;
      render();
    }
  }

  async function retryInitial() {
    if (state.busy !== null || !state.client) return;
    state.busy = 'boot';
    state.error = null;
    state.notice = null;
    syncChrome();
    try {
      state.snapshot = await state.client.ensureInitial();
      state.fallbackErrors = state.client.getLastErrors ? state.client.getLastErrors() : [];
      state.draft = createDraft(state.snapshot, state.preferences);
      state.notice = { kind: 'success', text: '设置已加载' };
    } catch (error) {
      state.fallbackErrors = state.client.getLastErrors ? state.client.getLastErrors() : [error];
      state.error = error;
    } finally {
      state.busy = null;
      render();
    }
  }

  function markFieldError(target, message) {
    const card = closestElement(target, '[data-field-card]');
    const node = card && typeof card.querySelector === 'function' ? card.querySelector('[data-field-error]') : null;
    if (node) {
      node.textContent = message;
      node.hidden = false;
    }
    if (target && typeof target.setAttribute === 'function') target.setAttribute('aria-invalid', 'true');
  }

  function clearFieldError(target) {
    const card = closestElement(target, '[data-field-card]');
    const node = card && typeof card.querySelector === 'function' ? card.querySelector('[data-field-error]') : null;
    if (node) {
      node.hidden = true;
      node.textContent = '';
    }
    if (target && typeof target.removeAttribute === 'function') target.removeAttribute('aria-invalid');
  }

  function readControlValue(target) {
    const type = attributeValue(target, 'data-field-type');
    const tag = String(target.tagName || '').toLowerCase();
    const inputType = String(target.type || '').toLowerCase();
    if (type === 'boolean' || inputType === 'checkbox') return target.checked === true;
    if (type === 'number') {
      const text = String(target.value ?? '').trim();
      if (text === '') return undefined;
      const numeric = Number(text);
      return Number.isFinite(numeric) ? numeric : undefined;
    }
    if (type === 'json' || type === 'object') {
      const text = String(target.value ?? '').trim();
      if (text === '') return undefined;
      try {
        return JSON.parse(text);
      } catch {
        return JSON_INVALID;
      }
    }
    if (tag === 'select') return target.value;
    return target.value;
  }

  function handleFieldControl(target) {
    const key = attributeValue(target, 'data-field-key');
    if (key === '' || key === 'basePreset') return;
    const value = readControlValue(target);
    if (value === JSON_INVALID) {
      markFieldError(target, 'JSON 格式无效');
      return;
    }
    if (value === undefined) {
      markFieldError(target, '请输入有效值');
      return;
    }
    clearFieldError(target);
    const field = currentField(key);
    const saved = field ? field.savedValue : undefined;
    if (field && deepEqual(value, saved)) state.draft.values.delete(key);
    else state.draft.values.set(key, value);
    state.draft.restores.delete(key);
    const card = closestElement(target, '[data-field-card]');
    const badge = card && typeof card.querySelector === 'function' ? card.querySelector('[data-field-modified]') : null;
    if (badge) badge.hidden = !state.draft.values.has(key);
    const restoreBadge = card && typeof card.querySelector === 'function' ? card.querySelector('[data-field-restore-badge]') : null;
    if (restoreBadge) restoreBadge.hidden = true;
    if (target.type === 'checkbox') {
      const switchHost = closestElement(target, '.settings-switch');
      const switchState = switchHost && typeof switchHost.querySelector === 'function'
        ? switchHost.querySelector('[data-switch-state]')
        : null;
      if (switchState) switchState.textContent = target.checked ? '开' : '关';
    }
    syncChrome();
  }

  function handlePresetControl(target) {
    const value = PRESET_IDS.includes(target.value) ? target.value : currentPresetOf(state.snapshot.view);
    state.draft.basePreset = value;
    const view = state.snapshot.view;
    const current = q('[data-preset-current]');
    if (current) current.textContent = PRESET_LABELS[value] || value;
    const previewHost = q('[data-preset-preview-host]');
    if (previewHost && isRecord(view)) {
      const preview = view.presets && view.presets.previews && view.presets.previews[value]
        ? view.presets.previews[value]
        : null;
      previewHost.innerHTML = renderPresetPreview(preview);
    }
    syncChrome();
  }

  function handlePreferenceControl(target) {
    const pref = attributeValue(target, 'data-panel-pref');
    if (pref === '') return;
    const next = { ...state.draft.preferences };
    if (pref === 'automatic' || pref === 'metrics') next[pref] = target.checked === true;
    else if (pref === 'groupBy') next.groupBy = target.value === 'workspace' ? 'workspace' : 'time';
    state.draft.preferences = normalizePreferences(next);
    syncChrome();
  }

  async function handlePilotToggle(target) {
    if (!state.client || state.busy !== null) {
      target.checked = !target.checked;
      return;
    }
    const pilotId = attributeValue(target, 'data-pilot-id') || attributeValue(target, 'data-pilot-switch');
    const key = attributeValue(target, 'data-pilot-key') || pilotFieldKey(pilotId);
    const enabled = target.checked === true;
    state.busy = 'pilot';
    state.notice = null;
    syncChrome();
    try {
      const result = await state.client.setPilotEnabled({ pilotId, key, enabled });
      if (result.ok) {
        state.snapshot = result.snapshot || state.client.getSnapshot();
        state.draft.values.delete(key);
        state.draft.restores.delete(key);
        state.draft.pins.delete(key);
        state.notice = {
          kind: 'success',
          text: result.via === 'dsh_pilots'
            ? '试点开关已更新'
            : result.via === 'noop'
              ? '试点开关未变化'
              : '试点开关已写入共享设置',
        };
      } else if (result.conflict) {
        target.checked = !enabled;
        setConflictFromResult(result);
        state.notice = { kind: 'warning', text: '试点开关更新冲突：草稿已保留，可重新加载。' };
      } else {
        target.checked = !enabled;
        state.notice = { kind: 'error', text: `试点开关更新失败：${result.message || result.code || '未知错误'}` };
      }
    } catch (error) {
      target.checked = !enabled;
      state.notice = { kind: 'error', text: `试点开关更新失败：${error.message || String(error)}` };
    } finally {
      state.busy = null;
      render();
    }
  }

  function handleAction(action) {
    if (action === 'save') void saveSettings();
    else if (action === 'reload') void reloadSettings();
    else if (action === 'retry') void retryInitial();
    else if (action === 'dismiss-conflict') {
      state.conflict = null;
      renderAlerts();
    } else if (action === 'dismiss-notice') {
      state.notice = null;
      renderAlerts();
    }
  }

  function handleFieldAction(action, key) {
    const view = state.snapshot.view;
    if (!isRecord(view) || action === '' || key === '') return;
    const field = currentField(key);
    if (!field) return;
    if (action === 'pin') {
      const value = state.draft.values.has(key)
        ? state.draft.values.get(key)
        : field.savedValue !== undefined
          ? field.savedValue
          : field.effectiveValue;
      state.draft.restores.delete(key);
      state.draft.pins.add(key);
      if (value !== undefined && !deepEqual(value, field.savedValue)) state.draft.values.set(key, value);
      else state.draft.values.delete(key);
      state.notice = {
        kind: 'info',
        text: `已选择固定「${fieldLabelForPanel(view, field)}」为当前值，保存后生效且不会自动取消。`,
      };
    } else if (action === 'restore') {
      state.draft.pins.delete(key);
      state.draft.values.delete(key);
      state.draft.restores.add(key);
      state.notice = {
        kind: 'info',
        text: `已选择恢复「${fieldLabelForPanel(view, field)}」的继承值，保存后生效。`,
      };
    } else {
      return;
    }
    render();
  }

  function handleClick(event) {
    const target = eventElement(event);
    if (!target) return;
    const actionElement = closestElement(target, '[data-settings-action]');
    if (actionElement) {
      handleAction(attributeValue(actionElement, 'data-settings-action'));
      return;
    }
    const fieldAction = closestElement(target, '[data-field-action]');
    if (fieldAction) {
      handleFieldAction(
        attributeValue(fieldAction, 'data-field-action'),
        attributeValue(fieldAction, 'data-key'),
      );
    }
  }

  function handleChange(event) {
    const target = eventElement(event);
    if (!target) return;
    if (closestElement(target, '[data-panel-pref]') === target) {
      handlePreferenceControl(target);
      return;
    }
    if (closestElement(target, '[data-pilot-switch]') === target) {
      void handlePilotToggle(target);
      return;
    }
    if (closestElement(target, '[data-preset-select]') === target) {
      handlePresetControl(target);
      return;
    }
    if (closestElement(target, '[data-settings-field]') === target) {
      handleFieldControl(target);
    }
  }

  function handleInput(event) {
    const target = eventElement(event);
    if (!target) return;
    const tag = String(target.tagName || '').toLowerCase();
    const type = String(target.type || '').toLowerCase();
    const textLike = tag === 'textarea' || (tag === 'input' && (type === 'text' || type === 'number' || type === 'search'));
    if (!textLike) return;
    if (closestElement(target, '[data-settings-field]') === target) handleFieldControl(target);
  }

  const api = {
    boot,
    render,
    reload: reloadSettings,
    save: saveSettings,
    retry: retryInitial,
    handleClientSnapshot,
    getState: () => state,
    dispose: () => {
      state.disposed = true;
      if (state.client && typeof state.client.dispose === 'function') state.client.dispose();
      if (state.host && typeof state.host.dispose === 'function') state.host.dispose();
    },
  };

  mount();
  return api;
}

let activePage = null;

export function bootSettingsPage(options = {}) {
  const page = createSettingsPage(options);
  activePage = page;
  void page.boot();
  return page;
}

export function getActiveSettingsPage() {
  return activePage;
}

export default bootSettingsPage;

if (
  typeof document !== 'undefined' &&
  typeof window !== 'undefined' &&
  !globalThis.__DSH_SETTINGS_DISABLE_AUTOBOOT__
) {
  bootSettingsPage();
}
