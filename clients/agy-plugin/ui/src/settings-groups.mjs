// Common navigation for the full editor and the smaller session dialog.
// Keep the server's group IDs, including groups whose controls use custom renderers.
export const SETTINGS_GROUPS = {
  mode_budget: {
    title: '工作模式与预算',
    hint: '行为预设、用量显示与预算上限',
    icon: 'M4 7h5m4 0h7M4 17h9m4 0h3M9 4v6h4V4zM13 14v6h4v-6z',
    common: ['tokenUsageMode', 'ledgerEnabled'],
  },
  collab_wait: {
    title: '协作与等待',
    hint: '会话整理、自动归档与任务等待',
    icon: 'M20 11a8 8 0 0 1-8 8H9l-5 2 1.5-5A8 8 0 1 1 20 11ZM12 7v4l3 2',
    common: ['collabWait.autoContinue', 'progressRules'],
  },
  model_scene: {
    title: '模型与场景',
    hint: '默认模型与各端的单独选择',
    icon: 'm12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
    common: ['modelScene.defaultModel'],
  },
  security_perms: {
    title: '安全与权限',
    hint: '操作审批、沙箱与工作区访问',
    icon: 'M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6l-8-3ZM9 12l2 2 4-4',
    common: ['securityPerms.approvalPolicy', 'securityPerms.sandboxMode'],
  },
  diagnostics: {
    title: '连接与诊断',
    hint: '检查连接、排查问题与试用新功能',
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
  progressRules: ['通报任务进度', '在对话中报告任务进展。'],
  'securityPerms.approvalPolicy': ['操作审批', '选择执行操作时需要向你请求确认的情况。'],
  'securityPerms.sandboxMode': ['沙箱模式', '限制任务可以读取和修改的范围。'],
};

export function isTargetModel(key) {
  return key !== 'modelScene.defaultModel' && /^modelScene\.[a-z0-9_]+Model$/i.test(key);
}

export function followsDefault(field) {
  return isTargetModel(field.key) && !field.pinned && ['preset', 'default'].includes(field.source);
}

// Unknown fields stay accessible under Advanced without crowding everyday tasks.
export function splitSettingsFields(id, fields, render) {
  const common = SETTINGS_GROUPS[id]?.common || [];
  let basic = '';
  let advanced = '';
  for (const field of fields) {
    const customProgress = field?.key === 'progressRules' && typeof field.savedValue !== 'boolean';
    if (common.includes(field?.key) && !customProgress) basic += render(field);
    else advanced += render(field);
  }
  return { basic, advanced };
}

export function settingsAdvanced(id, body) {
  if (!body.trim()) return '';
  return `<details class="settings-more" data-fold="advanced-${id}" data-settings-advanced="${id}">
    <summary>高级设置</summary>
    <div class="settings-more-content">${body}</div>
  </details>`;
}
