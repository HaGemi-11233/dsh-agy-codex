/**
 * Standalone Bridge Settings entry.
 *
 * This page is intentionally independent from the session console: it imports
 * no session code and never calls session/quota/dispatch-history tools. It
 * renders a full-page editable form (not a dialog) and consumes the
 * `dsh_settings_panel` first packet before ever falling back to
 * `dsh_settings(get)` / `dsh_pilots(status)`.
 */

import { openArchiveSettings } from './session-controls.mjs';
import { createHostAdapter, connectPanel } from './host-adapter.mjs';
import {
  DEFAULT_DISPATCH_MODEL_TARGET,
  FIRST_PACKET_GRACE_MS,
  MODEL_AUTO_ID,
  MODEL_AUTO_LABEL,
  MODEL_INHERIT_ID,
  MODEL_INHERIT_LABEL,
  REVISION_CONFLICT,
  buildSettingsPatch,
  createSettingsClient,
  degradeCdpStatusResult,
  degradeDispatchModelsResult,
  mergeSettingsSnapshots,
  normalizeCdpLaunchGuide,
  normalizeDispatchTarget,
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
const ENDPOINT_LABELS = Object.freeze({ dsh: 'DSH', agy: 'AGY' });
const CDP_ITEM_DEFS = Object.freeze([
  Object.freeze({ key: 'cdpService', label: 'CDP 服务' }),
  Object.freeze({ key: 'targetInstance', label: '目标实例' }),
  Object.freeze({ key: 'bridgeCapsule', label: '桥接胶囊' }),
  Object.freeze({ key: 'composerDetector', label: '输入提交检测' }),
]);
const CDP_STATUS_LABELS = Object.freeze({
  ready: '就绪',
  verified: '已验证',
  unavailable: '不可用',
  degraded: '降级',
  ambiguous: '不明确',
  unsupported: '不支持',
  error: '错误',
  matched: '已匹配',
  missing: '未发现',
  active: '运行中',
  inactive: '未运行',
  installed: '已安装',
  unknown: '未检测',
});
const CDP_STATUS_FALLBACK = Object.freeze({
  ready: '服务可用',
  verified: '能力已验证',
  unavailable: '未检测到可用通道',
  degraded: '能力受限',
  ambiguous: '检测到多个候选，无法唯一确定',
  unsupported: '当前平台或版本不支持',
  error: '检测失败',
  matched: '目标实例已匹配',
  missing: '未发现目标实例',
  active: '输入提交检测已激活',
  inactive: '输入提交检测未激活',
  unknown: '尚未检测',
});
const CDP_LAZY_PROBE_DELAY_MS = 1_200;
const FALLBACK_MODEL_OPTIONS = Object.freeze([
  Object.freeze({ id: MODEL_INHERIT_ID, label: MODEL_INHERIT_LABEL, source: 'builtin' }),
  Object.freeze({ id: MODEL_AUTO_ID, label: MODEL_AUTO_LABEL, source: 'builtin' }),
]);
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
    cdp: {
      result: null,
      loading: false,
      attempted: false,
      guideOpen: false,
      error: null,
      timer: null,
      idleHandle: null,
    },
    models: {
      results: {},
      loading: {},
      expiresAt: {},
    },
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
      root.addEventListener('focusin', handleFocusIn);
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
        ${renderDispatchModelsSection(view, fieldByKey)}
        ${pilotsWarning}
        ${normalHtml}
        ${advancedHtml}
        ${renderPilotsSection(view, fieldByKey)}
      </div>
      <aside class="settings-side-column">
        <section class="settings-section" data-settings-section="session-archive">
          <header class="settings-section-head"><h2>DSH 会话整理</h2></header>
          <p class="settings-section-desc">按工作区自动收起已完成的会话，或先预览，再选择要归档的旧会话。</p>
          <button type="button" class="settings-button" data-settings-action="archive-settings">设置自动归档与整理</button>
        </section>
        ${renderPanelPreferences(view, fieldByKey.get('metrics'))}
        <div data-cdp-card-host>${renderCdpCard()}</div>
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
      <p class="settings-section-desc">这里设置 AGY 会话的接续提醒和交接后的归档方式。要整理 DSH 中的任务，请使用“DSH 会话整理”。</p>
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
    const meta = fieldMetaFor(state.snapshot.view, `pilots.${pilotId}`) || {};
    const metaLabel = typeof meta.label === 'string' && meta.label.trim() !== '' ? meta.label.trim() : '';
    const label = options.label || metaLabel || PILOT_LABELS[pilotId] || entry.label || pilotId;
    const capabilityState = PILOT_STATE_LABELS[entry.capabilityState] ? entry.capabilityState : 'unverified';
    const effectiveActive = entry.effectiveActive === true ||
      Boolean(state.snapshot.pilotCapability && state.snapshot.pilotCapability[pilotId] === true);
    const enabled = entry.enabled === true;
    const envLocked = entry.source === 'env' || (field && field.source === 'env');
    const stateLabel = PILOT_STATE_LABELS[capabilityState];
    const reason = pilotReasonText(entry, capabilityState, effectiveActive);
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
      <p class="settings-section-desc">这些偏好只保存在当前面板，不影响其他客户端。</p>
      <label class="settings-pref-row" for="settings-pref-automatic">
        <span><strong>自动刷新</strong><small>关闭后打开面板仍加载一次；需要更新时手动刷新。</small></span>
        <input id="settings-pref-automatic" type="checkbox" data-panel-pref="automatic"${prefs.automatic ? ' checked' : ''}>
      </label>
      <label class="settings-pref-row" for="settings-pref-metrics">
        <span><strong>${esc(metricsLabel)}</strong><small>${esc(metricsDescription)}</small></span>
        <input id="settings-pref-metrics" type="checkbox" data-panel-pref="metrics"${prefs.metrics ? ' checked' : ''}>
      </label>
      <label class="settings-pref-row" for="settings-pref-group">
        <span><strong>默认分组</strong><small>按时间、项目或任务展示会话。</small></span>
        <select id="settings-pref-group" class="settings-select" data-panel-pref="groupBy">
          <option value="time"${prefs.groupBy === 'time' ? ' selected' : ''}>按时间</option>
          <option value="workspace"${prefs.groupBy === 'workspace' ? ' selected' : ''}>按项目</option>
          <option value="task"${prefs.groupBy === 'task' ? ' selected' : ''}>按任务</option>
        </select>
      </label>
    </section>`;
  }

  function renderEndpointCard(view) {
    const states = view.endpointStates || view.endpoints;
    if (!isRecord(states)) return '';
    const ids = ['dsh', 'agy'];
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
      const label = isRecord(raw) && typeof raw.label === 'string' && raw.label.trim() !== ''
        ? raw.label.trim()
        : ENDPOINT_LABELS[id] || id;
      rows.push(`<li data-endpoint="${esc(id)}" data-endpoint-status="${esc(status)}"><span>${esc(label)}</span><span class="settings-badge">${esc(ENDPOINT_STATUS_LABELS[status] || status)}</span></li>`);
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

  function cdpStatusLabel(status) {
    const key = String(status ?? '').trim();
    if (key === '') return CDP_STATUS_LABELS.unknown;
    return CDP_STATUS_LABELS[key] || CDP_STATUS_LABELS[key.toLowerCase()] || key;
  }

  function cdpTone(status) {
    const key = String(status ?? '').trim().toLowerCase();
    if (['ready', 'verified', 'matched', 'active', 'installed', 'ok'].includes(key)) return 'ok';
    if (['degraded', 'ambiguous', 'inactive', 'unsupported'].includes(key)) return 'warn';
    if (['unavailable', 'missing', 'error', 'failed'].includes(key)) return 'bad';
    return 'idle';
  }

  function cdpReasonText(item, fallback) {
    if (!isRecord(item)) return fallback || '';
    const message = typeof item.message === 'string' ? item.message.trim() : '';
    const code = typeof item.reasonCode === 'string' ? item.reasonCode.trim() : '';
    if (message !== '' && code !== '' && message !== code) return `${message}（${code}）`;
    if (message !== '') return message;
    if (code !== '') return code;
    return fallback || '';
  }

  function renderCdpGuide(guide) {
    const flags = Array.isArray(guide.flags) && guide.flags.length > 0
      ? guide.flags.join(' ')
      : '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1';
    const steps = Array.isArray(guide.steps) ? guide.steps : [];
    const disableSteps = Array.isArray(guide.disableSteps) ? guide.disableSteps : [];
    const listHtml = (items) => items.map((item) => `<li>${esc(item)}</li>`).join('');
    return `<div class="settings-cdp-guide" data-cdp-guide>
      <h3>开启 CDP 调试（用于状态检测）</h3>
      ${guide.platform ? `<p class="settings-cdp-platform">平台：<code>${esc(guide.platform)}</code></p>` : ''}
      <div class="settings-cdp-flag-row">
        <span>启动参数</span>
        <code class="settings-cdp-flags" data-cdp-flags>${esc(flags)}</code>
      </div>
      ${guide.command ? `<div class="settings-cdp-flag-row"><span>启动命令</span><code class="settings-cdp-command">${esc(guide.command)}</code></div>` : ''}
      ${steps.length > 0 ? `<ol class="settings-cdp-steps" data-cdp-steps>${listHtml(steps)}</ol>` : ''}
      <div class="settings-cdp-note settings-cdp-security">
        <strong>安全风险</strong>
        <p>${esc(guide.securityNote)}</p>
      </div>
      ${disableSteps.length > 0 ? `<div class="settings-cdp-note settings-cdp-disable">
        <strong>关闭方式</strong>
        <ol class="settings-cdp-steps" data-cdp-disable-steps>${listHtml(disableSteps)}</ol>
      </div>` : ''}
    </div>`;
  }

  function renderCdpCard() {
    const result = state.cdp.result;
    const loading = state.cdp.loading === true;
    const guideOpen = state.cdp.guideOpen === true;
    const attempted = state.cdp.attempted === true;
    const overallDetail = result && isRecord(result.overallDetail)
      ? result.overallDetail
      : result && isRecord(result.overall)
        ? result.overall
        : null;
    const overallStatus = result
      ? String(
          result.overallStatus ||
            (typeof result.overall === 'string' ? result.overall : '') ||
            (overallDetail ? overallDetail.status : '') ||
            'unknown',
        )
      : 'unknown';
    const overallLabel = loading && !result
      ? '检测中'
      : attempted && !result && !loading
        ? '未获取'
        : cdpStatusLabel(overallStatus);
    const overallTone = loading && !result ? 'idle' : result ? cdpTone(overallStatus) : 'idle';
    const overallMessage = overallDetail && typeof overallDetail.message === 'string'
      ? overallDetail.message
      : '';
    const items = CDP_ITEM_DEFS.map((def) => {
      const raw = result && isRecord(result.cdp) ? result.cdp[def.key] : null;
      const status = raw && typeof raw.status === 'string' && raw.status.trim() !== ''
        ? raw.status.trim()
        : 'unknown';
      let fallback = CDP_STATUS_FALLBACK[status] || CDP_STATUS_FALLBACK[status.toLowerCase()] || '';
      if (!result) fallback = loading ? '正在检测…' : '尚未检测，点击「重新检测」读取。';
      const reason = cdpReasonText(raw, fallback);
      const guidance = status.toLowerCase() === 'ambiguous'
        ? '检测到多个 Antigravity 实例。请仅保留目标窗口，或为目标实例指定独立调试端口，然后重新检测。'
        : '';
      return { def, status, tone: cdpTone(status), reason: [reason, guidance].filter(Boolean).join(' ') };
    });
    const rows = items.map(({ def, status, tone, reason }) => `<li class="settings-cdp-item" data-cdp-item="${esc(def.key)}" data-cdp-status="${esc(status)}" data-cdp-tone="${tone}">
      <span class="settings-cdp-light" data-cdp-light="${tone}" aria-hidden="true"></span>
      <div class="settings-cdp-item-body">
        <div class="settings-cdp-item-head">
          <strong>${esc(def.label)}</strong>
          <code class="settings-field-key">${esc(def.key)}</code>
          <span class="settings-cdp-state" data-cdp-status-label>${esc(cdpStatusLabel(status))}</span>
        </div>
        <p class="settings-cdp-reason" data-cdp-reason>${esc(reason)}</p>
      </div>
    </li>`).join('');
    const metaParts = [];
    if (result && result.checkedAt) metaParts.push(`检测时间 ${result.checkedAt}`);
    if (result && result.cached === true) metaParts.push('缓存结果');
    if (!result && attempted && !loading) metaParts.push('尚未取得结果');
    const metaHtml = metaParts.length > 0
      ? `<p class="settings-cdp-meta" data-cdp-meta>${esc(metaParts.join(' · '))}</p>`
      : '';
    const errorHtml = state.cdp.error
      ? `<p class="settings-cdp-error" role="status" data-cdp-error>${esc(state.cdp.error)}</p>`
      : '';
    const guideSource = result && result.launchGuide
      ? result.launchGuide
      : state.snapshot && state.snapshot.raw && state.snapshot.raw.launchGuide
        ? state.snapshot.raw.launchGuide
        : null;
    const guide = normalizeCdpLaunchGuide(guideSource);
    return `<section class="settings-section settings-cdp-card" data-cdp-card data-settings-section="cdp-status">
      <header class="settings-section-head">
        <h2>CDP 连接状态</h2>
        <span class="settings-badge settings-cdp-overall" data-cdp-overall="${esc(overallStatus)}" data-cdp-tone="${overallTone}"${overallMessage ? ` title="${esc(overallMessage)}"` : ''}>${esc(overallLabel)}</span>
      </header>
      <p class="settings-section-desc">四项状态相互独立；探测只读，不阻塞页面其他操作。</p>
      <div class="settings-cdp-actions">
        <button type="button" class="settings-button settings-button-small" data-settings-action="cdp-refresh"${loading ? ' disabled' : ''}>${loading ? '检测中…' : '重新检测'}</button>
        <button type="button" class="settings-button settings-button-small settings-button-ghost" data-settings-action="cdp-guide" aria-expanded="${guideOpen ? 'true' : 'false'}">${guideOpen ? '收起开启说明' : '查看开启说明'}</button>
      </div>
      ${metaHtml}
      <ul class="settings-cdp-list">${rows}</ul>
      ${errorHtml}
      ${guideOpen ? renderCdpGuide(guide) : ''}
    </section>`;
  }

  function updateCdpCardDom() {
    if (state.disposed) return;
    const host = q('[data-cdp-card-host]');
    if (host) host.innerHTML = renderCdpCard();
  }

  function modelFieldValue(field) {
    if (!isRecord(field)) return '';
    if (state.draft.values.has(field.key)) return state.draft.values.get(field.key);
    if (field.savedValue !== undefined && field.savedValue !== null) return field.savedValue;
    if (field.effectiveValue !== undefined && field.effectiveValue !== null) return field.effectiveValue;
    return MODEL_INHERIT_ID;
  }

  function viewIsDualProduct(view) {
    const pilots = isRecord(view && view.pilots)
      ? view.pilots
      : isRecord(state.snapshot.pilots)
        ? state.snapshot.pilots
        : null;
    if (!isRecord(pilots)) return false;
    for (const entry of Object.values(pilots)) {
      if (!isRecord(entry)) continue;
      const reason = typeof entry.reasonCode === 'string' ? entry.reasonCode.trim().toUpperCase() : '';
      if (reason.startsWith('DUAL_REPO_') || reason.startsWith('PRODUCT_NO_') || reason.startsWith('PRODUCT_DEFERRED')) {
        return true;
      }
    }
    return false;
  }

  function isModelEndpointVisible(view, field, target) {
    const meta = fieldMetaFor(view, field.key) || {};
    const endpoint = (typeof meta.endpoint === 'string' && meta.endpoint.trim() !== ''
      ? meta.endpoint.trim()
      : typeof field.endpoint === 'string' && field.endpoint.trim() !== ''
        ? field.endpoint.trim()
        : target);
    const states = isRecord(view.endpointStates)
      ? view.endpointStates
      : isRecord(view.endpoints)
        ? view.endpoints
        : null;
    if (!states) return true;
    let raw = states[endpoint];
    if (raw === undefined && isRecord(states.endpoints)) raw = states.endpoints[endpoint];
    if (raw === undefined) return false;
    let status = '';
    if (raw === true) status = 'installed';
    else if (raw === false || raw === null) status = 'not_installed';
    else if (typeof raw === 'string') status = raw;
    else if (isRecord(raw)) {
      status = typeof raw.status === 'string'
        ? raw.status
        : typeof raw.state === 'string'
          ? raw.state
          : '';
    }
    if (status === '') return false;
    return status !== 'not_installed' && status !== 'unsupported' && status !== 'missing';
  }

  function dispatchModelRows(view) {
    const fields = collectViewFields(view);
    const rows = [];
    const seen = new Set();
    const push = (field, target) => {
      if (!isRecord(field) || typeof field.key !== 'string' || field.key === '') return;
      if (seen.has(field.key)) return;
      seen.add(field.key);
      rows.push({
        field,
        key: field.key,
        target: normalizeDispatchTarget(target, DEFAULT_DISPATCH_MODEL_TARGET),
      });
    };
    const defaultField = fields.find((field) => field && field.key === 'modelScene.defaultModel');
    if (defaultField) push(defaultField, DEFAULT_DISPATCH_MODEL_TARGET);
    const dual = viewIsDualProduct(view);
    for (const field of fields) {
      if (!isRecord(field) || typeof field.key !== 'string') continue;
      const match = /^modelScene\.([A-Za-z0-9_]+)Model$/.exec(field.key);
      if (!match) continue;
      const target = match[1].toLowerCase();
      if (target === 'default') continue;
      if (dual && target !== DEFAULT_DISPATCH_MODEL_TARGET) continue;
      if (!dual && !isModelEndpointVisible(view, field, target)) continue;
      push(field, target);
    }
    return rows;
  }

  function dispatchModelOptions(field, target) {
    const rawValue = modelFieldValue(field);
    const current = typeof rawValue === 'string' || typeof rawValue === 'number'
      ? String(rawValue).trim()
      : '';
    const result = state.models.results[target];
    const source = result && Array.isArray(result.models) && result.models.length > 0
      ? result.models
      : FALLBACK_MODEL_OPTIONS;
    const options = [];
    const seen = new Set();
    for (const item of source) {
      const id = typeof item === 'string'
        ? item.trim()
        : isRecord(item) && typeof item.id === 'string'
          ? item.id.trim()
          : '';
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      const label = typeof item === 'string'
        ? item
        : isRecord(item) && typeof item.label === 'string' && item.label.trim() !== ''
          ? item.label.trim()
          : id;
      options.push({ id, label });
    }
    if (options.length === 0) {
      for (const option of FALLBACK_MODEL_OPTIONS) options.push({ id: option.id, label: option.label });
    }
    let selected = current;
    if (selected === '') selected = options[0] ? options[0].id : '';
    else if (!options.some((option) => option.id === selected)) {
      options.push({ id: selected, label: `${selected}（当前值）` });
    }
    return { options, selected };
  }

  function dispatchModelStatus(target) {
    if (state.models.loading[target] === true) {
      return { tone: 'idle', text: '正在按需加载模型列表…' };
    }
    const result = state.models.results[target];
    if (!isRecord(result)) {
      return {
        tone: 'idle',
        text: '尚未加载模型列表；聚焦下拉或点击「刷新模型」时按需读取，页面启动时不探测。',
      };
    }
    if (result.degraded === true || result.ok === false) {
      const message = typeof result.message === 'string' && result.message.trim() !== ''
        ? `：${result.message.trim()}`
        : '';
      return {
        tone: 'warn',
        text: `模型列表已降级${message}。已保留 inherit / auto 选项，可稍后点「刷新模型」重试。`,
      };
    }
    const count = Array.isArray(result.models) ? result.models.length : 0;
    const cached = result.cached === true ? '（使用缓存）' : '';
    return {
      tone: 'ok',
      text: `已按需加载 ${count} 个选项${cached}；选择后通过现有增量保存写入。`,
    };
  }

  function modelRowModified(field) {
    if (!isRecord(field)) return false;
    if (!state.draft.values.has(field.key)) return false;
    return !deepEqual(state.draft.values.get(field.key), field.savedValue);
  }

  function renderModelOptionsHtml(options, selected) {
    return options
      .map((option) => `<option value="${esc(option.id)}"${option.id === selected ? ' selected' : ''}>${esc(option.label)}</option>`)
      .join('');
  }

  function renderDispatchModelRow(view, row) {
    const field = row.field;
    const key = row.key;
    const target = row.target;
    const label = fieldLabelForPanel(view, field) || key;
    const meta = fieldMetaFor(view, key) || {};
    const envLocked = field.source === 'env';
    const loading = state.models.loading[target] === true;
    const status = dispatchModelStatus(target);
    const options = dispatchModelOptions(field, target);
    const modified = modelRowModified(field);
    const description = typeof meta.description === 'string' && meta.description.trim() !== ''
      ? meta.description.trim()
      : '选择 inherit 跟随目标端默认，auto 沿用现有自动路由，或指定具体型号。';
    return `<div class="settings-model-row" data-model-row data-model-key="${esc(key)}" data-model-target="${esc(target)}">
      <div class="settings-model-head">
        <strong class="settings-model-title">${esc(label)}</strong>
        <code class="settings-field-key">${esc(key)}</code>
        <span class="settings-badge settings-badge-info" data-model-modified${modified ? '' : ' hidden'}>已修改</span>
      </div>
      <p class="settings-model-desc">${esc(description)}</p>
      <div class="settings-model-control">
        <select class="settings-select" data-model-select data-model-key="${esc(key)}" data-model-target="${esc(target)}"${envLocked ? ' disabled' : ''}>${renderModelOptionsHtml(options.options, options.selected)}</select>
        <button type="button" class="settings-button settings-button-small" data-model-refresh="${esc(key)}"${loading ? ' disabled' : ''}>${loading ? '加载中…' : '刷新模型'}</button>
      </div>
      <p class="settings-model-status" data-model-status="${esc(key)}" data-model-tone="${status.tone}" role="status">${esc(status.text)}</p>
      ${envLocked ? '<p class="settings-hint">该字段由环境变量控制，页面内不可修改。</p>' : ''}
    </div>`;
  }

  function renderDispatchModelsSection(view) {
    const rows = dispatchModelRows(view);
    if (rows.length === 0) return '';
    const rowsHtml = rows.map((row) => renderDispatchModelRow(view, row)).join('');
    return `<section class="settings-section settings-models-section" data-models-section data-settings-section="dispatch-models">
      <header class="settings-section-head"><h2>外派模型</h2><span class="settings-section-count">${rows.length}</span></header>
      <p class="settings-section-desc">模型列表按需加载：页面启动时不探测；首次聚焦下拉或点击「刷新模型」时读取。默认始终保留 inherit 与 auto，选择后随现有增量保存提交。</p>
      <div class="settings-model-list">${rowsHtml}</div>
    </section>`;
  }

  function syncModelRowDom(key) {
    const view = state.snapshot.view;
    if (!isRecord(view)) return;
    const row = dispatchModelRows(view).find((item) => item.key === key);
    if (!row) return;
    const options = dispatchModelOptions(row.field, row.target);
    const select = q(`[data-model-select][data-model-key="${key}"]`);
    if (select) select.innerHTML = renderModelOptionsHtml(options.options, options.selected);
    const status = dispatchModelStatus(row.target);
    const statusNode = q(`[data-model-status="${key}"]`);
    if (statusNode) {
      statusNode.textContent = status.text;
      if (typeof statusNode.setAttribute === 'function') statusNode.setAttribute('data-model-tone', status.tone);
    }
    const button = q(`[data-model-refresh="${key}"]`);
    if (button) {
      const loading = state.models.loading[row.target] === true;
      button.disabled = loading;
      button.textContent = loading ? '加载中…' : '刷新模型';
    }
    const badge = q(`[data-model-row][data-model-key="${key}"] [data-model-modified]`);
    if (badge) badge.hidden = !modelRowModified(row.field);
    syncChrome();
  }

  function syncModelRowsForTarget(target) {
    const view = state.snapshot.view;
    if (!isRecord(view)) return;
    for (const row of dispatchModelRows(view)) {
      if (row.target === target) syncModelRowDom(row.key);
    }
  }

  async function refreshCdpStatus(options = {}) {
    const opts = isRecord(options) ? options : options === true ? { force: true } : {};
    if (state.disposed || !state.client || state.cdp.loading === true) return;
    const force = opts.force === true;
    state.cdp.loading = true;
    state.cdp.attempted = true;
    state.cdp.error = null;
    updateCdpCardDom();
    let result;
    try {
      result = await state.client.fetchCdpStatus({ force });
    } catch (error) {
      result = degradeCdpStatusResult(error);
    }
    if (state.disposed) return;
    state.cdp.loading = false;
    if (result) state.cdp.result = result;
    if (result && (result.ok === false || result.degraded === true)) {
      const message = typeof result.message === 'string' && result.message.trim() !== ''
        ? `：${result.message.trim()}`
        : '';
      state.cdp.error = `CDP 状态探测暂不可用${message}。不影响其他设置。`;
    } else if (!result) {
      state.cdp.error = 'CDP 状态探测暂不可用。不影响其他设置。';
    } else {
      state.cdp.error = null;
    }
    updateCdpCardDom();
  }

  function scheduleCdpLazyProbe() {
    if (!state.client || state.cdp.attempted === true || state.cdp.timer !== null || state.cdp.idleHandle !== null) {
      return;
    }
    const run = () => {
      state.cdp.timer = null;
      state.cdp.idleHandle = null;
      if (state.disposed || state.cdp.attempted === true) return;
      void refreshCdpStatus({ force: false });
    };
    if (state.win && typeof state.win.requestIdleCallback === 'function') {
      state.cdp.idleHandle = state.win.requestIdleCallback(run, { timeout: 1_500 });
    } else {
      state.cdp.timer = setTimeout(run, CDP_LAZY_PROBE_DELAY_MS);
    }
  }

  async function ensureDispatchModels(target, options = {}) {
    const opts = isRecord(options) ? options : {};
    const key = normalizeDispatchTarget(target, DEFAULT_DISPATCH_MODEL_TARGET);
    if (!state.client || state.models.loading[key] === true) return;
    const refresh = opts.refresh === true;
    if (!refresh && state.models.expiresAt[key] > Date.now()) return;
    state.models.loading[key] = true;
    syncModelRowsForTarget(key);
    let result;
    try {
      result = await state.client.fetchDispatchModels({ target: key, refresh });
    } catch (error) {
      result = degradeDispatchModelsResult(error, { target: key });
    }
    if (state.disposed) return;
    state.models.loading[key] = false;
    if (result) {
      state.models.results[key] = result;
      const expires = result.expiresAt ?? result.raw?.expiresAt;
      const deadline = typeof expires === 'number' ? expires : Date.parse(expires);
      state.models.expiresAt[key] = Number.isFinite(deadline)
        ? deadline
        : Date.now() + (result.degraded || result.ok === false ? 5000 : 60000);
    }
    syncModelRowsForTarget(key);
  }

  function handleModelSelection(select) {
    const key = attributeValue(select, 'data-model-key');
    if (key === '') return;
    const field = currentField(key);
    if (!field) return;
    const value = typeof select.value === 'string' ? select.value : '';
    if (deepEqual(value, field.savedValue)) state.draft.values.delete(key);
    else state.draft.values.set(key, value);
    state.draft.restores.delete(key);
    syncModelRowsForTarget(normalizeDispatchTarget(attributeValue(select, 'data-model-target'), DEFAULT_DISPATCH_MODEL_TARGET));
  }

  function handleFocusIn(event) {
    const target = eventElement(event);
    if (!target) return;
    const select = closestElement(target, '[data-model-select]');
    if (select !== target) return;
    const targetName = attributeValue(select, 'data-model-target');
    if (targetName === '') return;
    void ensureDispatchModels(targetName, { refresh: false });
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
      // A late launch packet must not overwrite a draft after fallback reads.
      if (state.toolResultSeen || (state.busy !== 'boot' && state.snapshot.hasView)) return;
      state.toolResultSeen = true;
      state.client.consumeInitial(result);
    };
    host.ontoolinput = () => {};
    host.onhostcontextchanged = (context) => applyHostContext(context);
    if (state.snapshot.hasView) render();
    let connectError = null;
    try {
      await connectPanel(host, doc);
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
    if (state.snapshot.hasView) scheduleCdpLazyProbe();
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
    else if (pref === 'groupBy') next.groupBy = ['workspace', 'task'].includes(target.value) ? target.value : 'time';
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
    else if (action === 'archive-settings') openArchiveSettings(doc, state.app);
    else if (action === 'reload') void reloadSettings();
    else if (action === 'retry') void retryInitial();
    else if (action === 'cdp-refresh') void refreshCdpStatus({ force: true });
    else if (action === 'cdp-guide') {
      state.cdp.guideOpen = !state.cdp.guideOpen;
      updateCdpCardDom();
    } else if (action === 'dismiss-conflict') {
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
    const modelRefresh = closestElement(target, '[data-model-refresh]');
    if (modelRefresh) {
      const row = closestElement(modelRefresh, '[data-model-row]');
      const targetName = row ? attributeValue(row, 'data-model-target') : '';
      void ensureDispatchModels(targetName, { refresh: true });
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
    if (closestElement(target, '[data-model-select]') === target) {
      handleModelSelection(target);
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
    refreshCdpStatus: (options = {}) => refreshCdpStatus({ ...(isRecord(options) ? options : {}), force: true }),
    loadDispatchModels: ensureDispatchModels,
    getState: () => state,
    dispose: () => {
      state.disposed = true;
      if (state.cdp.timer !== null) {
        clearTimeout(state.cdp.timer);
        state.cdp.timer = null;
      }
      if (state.cdp.idleHandle !== null && state.win && typeof state.win.cancelIdleCallback === 'function') {
        try {
          state.win.cancelIdleCallback(state.cdp.idleHandle);
        } catch {
          /* ignore cancellation failures */
        }
        state.cdp.idleHandle = null;
      }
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
