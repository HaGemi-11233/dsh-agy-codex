import { AGY_THRESHOLDS, usageChanges } from '../../bin/lib/usage-policy.mjs';

// Common navigation for the full editor and the smaller session dialog.
// Keep the server's group IDs, including groups whose controls use custom renderers.
export const SETTINGS_GROUPS = {
  mode_budget: {
    title: '工作模式与预算',
    hint: '省着用、按应用调整、查看用量提示',
    icon: 'M4 7h5m4 0h7M4 17h9m4 0h3M9 4v6h4V4zM13 14v6h4v-6z',
    common: ['tokenUsageMode'],
  },
  collab_wait: {
    title: '协作与等待',
    hint: '自动归档、会话分组、刷新与进度提醒',
    icon: 'M20 11a8 8 0 0 1-8 8H9l-5 2 1.5-5A8 8 0 1 1 20 11ZM12 7v4l3 2',
    common: ['progressRules'],
  },
  model_scene: {
    title: '模型与场景',
    hint: '默认模型与各端的单独选择',
    icon: 'm12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
    common: ['modelScene.defaultModel'],
  },
  security_perms: {
    title: '安全与权限',
    hint: '文件写入、操作审批与历史访问授权',
    icon: 'M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6l-8-3ZM9 12l2 2 4-4',
    common: ['securityPerms.approvalPolicy', 'securityPerms.sandboxMode'],
  },
  diagnostics: {
    title: '连接与诊断',
    hint: '查看安装状态、排查连接与试用新功能',
    icon: 'M3 12h4l3-8 4 16 3-8h4',
    common: [],
  },
};

export const VALUE_LABELS = {
  tokenUsageMode: { both: '每轮和每步', turn: '仅每轮', step: '仅每步', off: '关闭' },
  'securityPerms.approvalPolicy': { never: '从不请求审批', 'on-request': '按需请求审批', untrusted: '仅自动允许可信操作' },
  'securityPerms.sandboxMode': {
    'read-only': '只读',
    'workspace-write': '可写入工作区',
    'danger-full-access': '完全访问（高风险）',
  },
  'securityPerms.allowedWorkspacesMode': { registered_only: '仅已登记的工作区', all: '全部工作区' },
  'securityPerms.readOnlyRootsMode': { strict: '严格限制', allowlist: '仅限允许的目录' },
};
export const DAILY_COPY = {
  tokenUsageMode: ['对话中的用量提示', '选择在对话里提示 Token 用量的频率。'],
  ledgerEnabled: ['记录用量', '在本机记录用量，方便日后查看。'],
  'collabWait.autoContinue': ['等待超时后自动续等', '子任务仍在运行时，继续等待它的结果。'],
  progressRules: ['通报任务进度', '重启 DSH 后生效。如果 DSH 单独指定了通报规则，以它为准。'],
  'securityPerms.approvalPolicy': ['操作审批', '选择执行操作时需要向你请求确认的情况。'],
  'securityPerms.sandboxMode': ['沙箱模式', '限制任务可以读取和修改的范围。'],
};

export function isTargetModel(key) {
  return key !== 'modelScene.defaultModel' && /^modelScene\.[a-z0-9_]+Model$/i.test(key);
}

export function followsDefault(field) {
  return isTargetModel(field.key) && !field.pinned && ['preset', 'default'].includes(field.source);
}

export const USAGE_LABELS = Object.freeze({ economy: '尽量省', balanced: '正常用', turbo: '少做限制' });
const PER_APP = { inherit: '跟随默认', ...USAGE_LABELS };

export function usageChoices(current, perApp = false) {
  return Object.entries(perApp ? PER_APP : USAGE_LABELS).map(([id, label]) =>
    `<option value="${id}"${current === id ? ' selected' : ''}>${label}</option>`).join('');
}

export function usageHelp() {
  return `<div class="settings-usage-guide">
    <p><strong>尽量省</strong> 先读较短的历史回复，AGY 更早提醒你精简读写或交接任务。</p>
    <p><strong>正常用</strong> 保持常规阅读篇幅和提醒时间。拿不准就选这个。</p>
    <p><strong>少做限制</strong> 少截短长回复，AGY 更晚提醒，可能多用一些额度。</p>
    <p>保留单独设置的应用和手动调整的数值。不会改变订阅、模型、等待时间或权限，也不会中断任务。</p>
  </div>`;
}

const EFFECT_LABELS = {
  'modeBudget.softWarnTokens': ['AGY 长会话预警', 'Token'],
  'modeBudget.maxContextTokens': ['AGY 上下文交接提醒', 'Token'],
  'modeBudget.maxRounds': ['AGY 工具调用交接提醒', '轮'],
  'modeBudget.rateLimitNudgeAfterCalls': ['AGY 连续大量读写提醒', '次'],
};

export function renderUsageDiff(changes) {
  const rows = changes.map(({ key, before, after }) => {
    const match = /^endpointQuota\.([a-z]+)\.(historyPreviewChars|ignoreQuota)$/.exec(key);
    const app = match?.[1];
    if (!app && !Object.hasOwn(EFFECT_LABELS, key)) return '';
    const name = app && (app === 'agy' ? 'AGY' : app[0].toUpperCase() + app.slice(1));
    const [label, unit] = match?.[2] === 'ignoreQuota' ? [name + ' 外派额度', 'quota']
      : app ? [name + ' 历史预览', '字符'] : EFFECT_LABELS[key];
    const format = value => unit === 'quota' ? (value ? '不考虑' : '参考剩余额度')
      : value === 0 && unit === '字符' ? '不额外截短'
      : Number.isFinite(value) ? Number(value).toLocaleString('zh-CN') + ' ' + unit : '—';
    return `<div class="usage-change" data-usage-change="${key}"><span>${label}</span><span>${format(before)} → ${format(after)}</span></div>`;
  }).join('');
  return `<div class="usage-diff" data-preset-preview aria-live="polite">
    <strong data-preview-summary>保存后会改变什么</strong>
    <div data-preview-will-change>${rows || '<p>只更新偏好，当前实际用量规则不变。</p>'}</div>
  </div>`;
}

export function usageDraft(input, next, edits, restore = []) {
  const changed = next !== input.basePreset || [...Object.keys(edits), ...restore].some(key =>
    AGY_THRESHOLDS.includes(key) || isUsageMode(key) || key.endsWith('.ignoreQuota'));
  return {
    hidden: !changed,
    html: changed ? renderUsageDiff(usageChanges(input, next, edits, restore)) : '',
  };
}

export function isUsageMode(key) {
  return /^endpointQuota\.[a-z]+\.mode$/.test(key);
}

export function appPreference(field, value, label) {
  if (/^endpointQuota\.[a-z]+\.ignoreQuota$/.test(field.key)) {
    return `<label class="settings-usage-row">${label}
      <input type="checkbox" data-settings-field data-field-key="${field.key}" data-field-type="boolean"
        data-app-mode="${field.key}"${value === true ? ' checked' : ''}></label>`;
  }
  // The caller supplies an escaped label and only server-defined mode fields.
  return `<label class="settings-usage-row">${label}
    <select class="settings-select" data-settings-field data-field-key="${field.key}" data-field-type="select"
      data-app-mode="${field.key}"${field.source === 'env' ? ' disabled' : ''}>${usageChoices(value, true)}</select>
  </label>`;
}

export function usageExceptions(rows) {
  if (!rows) return '';
  return `<section class="settings-usage-apps">
    <strong>按应用单独设置</strong>
    <p>单独选择后，切换默认偏好不会改变该应用。选「跟随默认」可恢复。忽略额度只影响外派时的取舍，仍保留预览、交接提醒和服务本身的限制。</p>
    ${rows}
  </section>`;
}

export function groupHelp(id) {
  if (id === 'security_perms') return `<div class="settings-usage-guide">
    <p><strong>希望改文件前先问你？</strong> 创建 DSH 会话时告诉助手「只在当前项目工作，需要写文件时先问我」。需要强制限制写入时，在宿主中设置只读并核对实际授权。</p>
    <p>访问历史会话的授权与执行操作的审批分开管理。这里保存的偏好不能替代宿主授权，也不会改变已有会话的权限。</p>
  </div>`;
  if (id === 'diagnostics') return '<p class="settings-section-desc">安装状态只说明 Bridge 找到了对应应用。账号和剩余额度请到应用内查看。</p>';
  return '';
}

// Older versions accepted numeric quotas without enforcing them. Keep them on disk only.
export function splitSettingsFields(id, fields, render) {
  const common = SETTINGS_GROUPS[id]?.common || [];
  let basic = '';
  let advanced = '';
  let perApp = '';
  let legacy = '';
  for (const field of fields) {
    const key = field?.key;
    if (!key || /^endpointQuota\..+\.(tokenBudget|requestSoftLimit)$/.test(key)) continue;
    if (isUsageMode(key) || key.endsWith('.ignoreQuota')) perApp += render(field);
    else if (key === 'ledgerEnabled' || key.startsWith('collabWait.') ||
      (key.startsWith('modeBudget.') && key !== 'modeBudget.readDedupe' && !AGY_THRESHOLDS.includes(key))) {
      legacy += render(field);
    } else if (common.includes(key) && (key !== 'progressRules' || typeof field.savedValue === 'boolean')) basic += render(field);
    else advanced += render(field);
  }
  if (legacy) advanced += `<details class="settings-legacy" data-fold="legacy-${id}">
    <summary>旧版偏好（仅保存）</summary>
    <p>这些值供旧版配置兼容，当前 Bridge 不会按它们限制或执行任务。</p>
    ${legacy}
  </details>`;
  return { basic: groupHelp(id) + usageExceptions(perApp) + basic, advanced };
}

export function settingsAdvanced(id, body) {
  if (!body.trim()) return '';
  return `<details class="settings-more" data-fold="advanced-${id}" data-settings-advanced="${id}">
    <summary>高级设置</summary>
    <div class="settings-more-content">${body}</div>
  </details>`;
}
