/**
 * Batch C Wave 1 — 前端面板接线验收测试。
 *
 * 覆盖：
 *   1. `main.mjs` / `styles.css` 的 Batch C 接线契约与双仓 LF 归一化镜像；
 *   2. 统一设置页：`dsh_settings` get 失败静默降级、preview 调用、patch 回写，
 *      且 automatic / metrics / groupBy 三开关绝不进入共享配置补丁；
 *   3. 双向桥会话管理器：`dsh_session_manage` list 降级、同工作区多目录归组、
 *      待处理注意提醒条、Pin / Fold / Archived 操作与已归档筛选；
 *   4. 手动续接草稿：稳定 handoffKey、≤4KB 截断、计费提示、仅本地草稿与
 *      创建并注入（不发送）按钮的纯逻辑 / DOM 渲染。
 *
 * 测试只读 UI 源码并用 `node:vm` 执行 Batch C 函数块，不启动浏览器，也不发起
 * 真实 MCP 调用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { renderPresetSwitchPreview } from '../clients/agy-plugin/ui/src/bridge-settings.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_SRC = path.join(ROOT, 'clients', 'agy-plugin', 'ui', 'src');
const MAIN_PATH = path.join(UI_SRC, 'main.mjs');
const CSS_PATH = path.join(UI_SRC, 'styles.css');
const HTML_PATH = path.join(ROOT, 'clients', 'agy-plugin', 'ui', 'cli-sessions.html');
const PEER_UI_SRC = path.resolve(ROOT, '..', 'dsh-agy-bridge', 'agy-plugin', 'ui', 'src');
const PEER_HTML = path.resolve(ROOT, '..', 'dsh-agy-bridge', 'agy-plugin', 'ui', 'cli-sessions.html');

const BLOCK_START = '/* ===================== Batch C Wave 1 front-end wiring ===================== */';
const BLOCK_END = '/* =================== end Batch C Wave 1 front-end wiring ================== */';

const UI_SOURCE_FILES = ['bridge-settings.mjs', 'host-adapter.mjs', 'main.mjs', 'styles.css'];
const API_NAMES = [
  'safeArray',
  'sessionKeyOf',
  'directoryLabel',
  'normalizeManagerPayload',
  'applyManagerPayload',
  'refreshSessionManager',
  'maybeRefreshSessionManager',
  'manualRefreshSessionManager',
  'managerDisplayOf',
  'managerSessionVisible',
  'managerGroupForSession',
  'buildSessionManagerAction',
  'updateSessionManagerPreference',
  'renderAttentionAlertsHtml',
  'formatDispatchResultRef',
  'dispatchHistoryHtml',
  'sessionManagerActionsHtml',
  'renderManagerSlotHtml',
  'renderSessionManagerSlot',
  'settingsViewFromPayload',
  'previewFromSettingsPayload',
  'fetchUnifiedSettingsPreview',
  'buildUnifiedSettingsPatch',
  'attachUnifiedSettingsPreview',
  'openSettingsDialog',
  'callSettingsTool',
  'utf8ByteLength',
  'truncateUtf8',
  'deriveHandoffKey',
  'handoffPrepareArgs',
  'handoffContinueArgs',
  'handoffViewFromResult',
  'renderHandoffDialogHtml',
  'continueHandoffDraft',
  'openHandoffDraft',
];

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function batchBlock(source) {
  const start = source.indexOf(BLOCK_START);
  assert.ok(start >= 0, 'main.mjs must keep the Batch C wiring block start marker');
  const end = source.indexOf(BLOCK_END, start);
  assert.ok(end > start, 'main.mjs must keep the Batch C wiring block end marker');
  return source.slice(start, end + BLOCK_END.length);
}

function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Normalize vm-realm objects/arrays before deepStrictEqual. */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function baseState(overrides = {}) {
  return {
    caps: { serverTools: true },
    sessions: [],
    selectedSession: null,
    selectedId: '',
    query: '',
    sourceFilter: 'all',
    groupBy: 'time',
    settingsLoading: false,
    settingsView: null,
    settingsUnifiedSupported: null,
    managerSessions: [],
    workspaceGroups: [],
    attentionAlerts: [],
    dispatchHistory: [],
    managerSupported: null,
    managerLoaded: false,
    managerPending: false,
    showArchivedBridge: false,
    handoffBusy: false,
    ...overrides,
  };
}

function loadBatch(options = {}) {
  const {
    state: stateOverrides,
    settings: settingsOverrides,
    app: providedApp,
    document: providedDocument,
    ...rest
  } = options;
  const requests = [];
  const toasts = [];
  const saved = [];
  const storage = new Map();
  const defaultDocument = {
    getElementById: () => null,
    querySelector: () => null,
  };
  const app = {
    callServerTool: async (request) => {
      requests.push(request);
      if (providedApp && typeof providedApp.callServerTool === 'function') {
        return providedApp.callServerTool(request);
      }
      return { structuredContent: { ok: true } };
    },
  };
  const ctx = {
    state: baseState(stateOverrides),
    settings: { automatic: true, metrics: true, groupBy: 'time', ...settingsOverrides },
    window: {
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
      },
    },
    document: providedDocument || defaultDocument,
    app,
    saveSettings: (host, value) => {
      saved.push(value);
      return typeof rest.saveSettings === 'function' ? rest.saveSettings(host, value) : true;
    },
    showToast: (message) => {
      toasts.push(message);
    },
    updatePolling: () => {},
    clearMetrics: () => {},
    refreshQuota: () => {},
    render: () => {},
    renderSidebar: () => {},
    refreshList: async () => {},
    openSession: async () => {},
    openBridgeSettings: () => {},
    escHtml,
    renderPresetSwitchPreview,
    setTimeout,
    clearTimeout,
    console,
    ...rest,
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${batchBlock(readText(MAIN_PATH))}\n;globalThis.__cui = { ${API_NAMES.join(', ')} };`,
    ctx,
    { filename: 'main.mjs#batch-c' },
  );
  return { ctx, api: ctx.__cui, requests, toasts, saved, storage };
}

function makeUnifiedView() {
  return {
    groups: [
      { id: 'mode_budget', label: '工作模式与预算', advanced: false, fields: [] },
      { id: 'collab_wait', label: '协作与等待', advanced: false, fields: [] },
      { id: 'model_scene', label: '模型与场景', advanced: false, fields: [] },
      { id: 'security_perms', label: '安全与权限', advanced: false, fields: [] },
      { id: 'diagnostics', label: '连接与诊断', advanced: true, fields: [] },
    ],
    fields: [
      {
        key: 'modeBudget.maxRounds',
        group: 'mode_budget',
        label: '最大轮次',
        savedValue: 4,
        effectiveValue: 4,
        source: 'override',
        pinned: false,
        appliesWhen: 'immediate',
      },
    ],
    pinnedKeys: ['collabWait.maxWaitMs'],
    currentPreset: 'balanced',
    presets: {
      current: 'balanced',
      options: [
        { id: 'economy', label: '省流', description: '' },
        { id: 'balanced', label: '均衡', description: '' },
        { id: 'turbo', label: '全速', description: '' },
      ],
      previews: {
        turbo: {
          fromPreset: 'balanced',
          toPreset: 'turbo',
          willChange: ['modeBudget.maxRounds'],
          envControlled: [],
          pinnedKept: ['collabWait.maxWaitMs'],
        },
      },
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. 静态接线 + 双仓镜像
 * ------------------------------------------------------------------ */

test('Batch C UI contract: tool names, DOM hooks, CSS classes and dual-repo mirror', () => {
  const main = readText(MAIN_PATH);
  const css = readText(CSS_PATH);
  for (const needle of [
    "name: 'dsh_settings'",
    "name: 'dsh_session_manage'",
    "name: 'dsh_handoff_draft'",
    "action: 'get'",
    "action: 'preview'",
    "action: 'patch'",
    "action: 'list'",
    "action: 'pin'",
    "action: 'fold'",
    "action: 'archive'",
    "action: 'prepare'",
    "action: 'continue'",
    'data-attention-session',
    'data-manager-action',
    'data-toggle-archived',
    'data-dispatch-history',
    'data-handoff-action',
    'data-handoff-brief',
    'renderSessionManagerSlot',
    'openSettingsDialog',
    'openHandoffDraft',
  ]) {
    assert.ok(main.includes(needle), `main.mjs missing Batch C wiring: ${needle}`);
  }
  for (const selector of [
    '.attention-alerts',
    '.manager-toolbar',
    '.dispatch-history',
    '.session-card-actions',
    '.handoff-dialog',
    '.handoff-brief',
  ]) {
    assert.ok(css.includes(selector), `styles.css missing Batch C selector: ${selector}`);
  }

  const peerPresent = fs.existsSync(PEER_UI_SRC);
  for (const file of UI_SOURCE_FILES) {
    const local = readText(path.join(UI_SRC, file));
    assert.equal(
      /codex_[A-Za-z0-9_]+/.test(local),
      false,
      `UI source must not contain forbidden codex_* tool names: ${file}`,
    );
    if (!peerPresent) continue;
    const peer = readText(path.join(PEER_UI_SRC, file));
    if (file === 'bridge-settings.mjs') {
      assert.match(local, /pilots\.codexLongWait/);
      assert.doesNotMatch(peer, /codex|三端/i);
      for (const token of ['renderUnifiedSettingsView', 'renderPresetSwitchPreview', 'pilots.asyncEventWake']) {
        assert.ok(local.includes(token) && peer.includes(token), token);
      }
    } else {
      assert.equal(normalizeLf(local), normalizeLf(peer), `shared UI module differs: ${file}`);
    }
    assert.equal(
      /codex_[A-Za-z0-9_]+/.test(peer),
      false,
      `peer UI source must not contain forbidden codex_* tool names: ${file}`,
    );
  }

  for (const htmlPath of [HTML_PATH, PEER_HTML].filter((file) => fs.existsSync(file))) {
    const html = readText(htmlPath);
    for (const marker of [
      /<!doctype html/i,
      /<html[^>]*\blang=["']zh-CN["']/i,
      /<title>[^<]*CLI 会话/i,
      /postMessage/,
      /tools\/call/,
      /<\/html>\s*$/i,
    ]) {
      assert.match(html, marker, `cli-sessions.html missing product marker: ${marker}`);
    }
    for (const batchMarker of [
      'dsh_settings',
      'dsh_session_manage',
      'dsh_handoff_draft',
      'dsh_pilots',
      'data-preset-select',
      'data-manager-action',
      'data-attention-session',
      'data-handoff-action',
      'data-handoff-brief',
    ]) {
      assert.ok(
        html.includes(batchMarker),
        `cli-sessions.html missing Batch C/D emitted marker: ${batchMarker}`,
      );
    }
    assert.equal(/codex_[A-Za-z0-9_]+/.test(html), false, 'compiled cli-sessions.html must carry zero codex_ residue');
  }
});

/* ------------------------------------------------------------------ *
 * 2. 手动新会话续接草稿
 * ------------------------------------------------------------------ */

test('handoff draft: stable key, prepare/continue args, ≤4KB preview and billing wording', () => {
  const { api } = loadBatch({ state: { selectedId: 'src-session-1' } });

  const key = api.deriveHandoffKey('src-session-1');
  assert.equal(key, api.deriveHandoffKey('src-session-1'));
  assert.notEqual(key, api.deriveHandoffKey('src-session-2'));
  assert.match(key, /^ui-handoff-[0-9a-f]{16}$/);
  assert.deepEqual(plain(api.handoffPrepareArgs('src-session-1', key)), {
    action: 'prepare',
    sourceSessionId: 'src-session-1',
    handoffKey: key,
  });
  assert.deepEqual(
    plain(api.handoffContinueArgs({ sourceSessionId: 'src', handoffKey: 'k', handoffId: 'h-1' })),
    { action: 'continue', sourceSessionId: 'src', handoffKey: 'k', handoffId: 'h-1' },
  );

  const brief = '# 续接草稿\n- 保留手动边界';
  const prepared = api.handoffViewFromResult({
    structuredContent: {
      ok: true,
      step: 'draft_prepared',
      status: 'draft_prepared',
      handoffId: 'handoff-1',
      sourceSessionId: 'src-session-1',
      handoffKey: key,
      targetSessionId: null,
      brief,
      briefMeta: {
        originalBytes: Buffer.byteLength(brief, 'utf8'),
        finalBytes: Buffer.byteLength(brief, 'utf8'),
        truncated: false,
      },
      billingNotice: '本地零费用整理草稿：仅整理与预览草稿，不自动发送消息；向新会话发送首条消息将开始模型计费。',
      workspaceVerification: { ok: true },
    },
  });
  assert.ok(prepared);
  assert.equal(prepared.truncated, false);
  assert.equal(prepared.finalBytes, Buffer.byteLength(brief, 'utf8'));
  assert.equal(prepared.createAllowed, true);

  const html = api.renderHandoffDialogHtml(prepared);
  assert.ok(html.includes('data-handoff-brief'));
  assert.ok(html.includes('本地零费用整理草稿'));
  assert.ok(html.includes('发送首条消息开始计费'));
  assert.ok(html.includes('创建并注入草稿（不发送）'));
  assert.ok(html.includes('仅保留本地草稿'));
  assert.ok(html.includes('data-handoff-truncated="false"'));
  assert.equal(/data-handoff-action="create"[^>]*disabled/.test(html), false);

  const oversized = '中'.repeat(1600);
  const truncated = api.handoffViewFromResult({
    structuredContent: { ok: true, brief: oversized, briefMeta: { truncated: true } },
  });
  assert.ok(truncated);
  assert.equal(truncated.truncated, true);
  assert.ok(Buffer.byteLength(truncated.brief, 'utf8') <= 4096);
  assert.match(truncated.truncationNotice, /截断/);
  const truncatedHtml = api.renderHandoffDialogHtml(truncated);
  assert.ok(truncatedHtml.includes('data-handoff-truncated="true"'));
  assert.ok(truncatedHtml.includes('4KB'));

  const localOnly = api.handoffViewFromResult({
    structuredContent: {
      ok: false,
      code: 'WORKSPACE_METADATA_UNVERIFIED',
      step: 'draft_local_only',
      status: 'draft_local_only',
      sourceSessionId: 'src-session-1',
      handoffKey: key,
      brief: '仅本地草稿',
      briefMeta: { originalBytes: 15, finalBytes: 15, truncated: false },
      workspaceVerification: { ok: false },
    },
  });
  assert.ok(localOnly);
  assert.equal(localOnly.localOnly, true);
  assert.equal(localOnly.createAllowed, false);
  const localHtml = api.renderHandoffDialogHtml(localOnly);
  assert.match(localHtml, /data-handoff-action="create"[^>]*disabled/);
  assert.ok(localHtml.includes('仅保留本地草稿'));
  assert.ok(localHtml.includes('只能保留本地草稿'));
});

test('handoff draft: prepare opens dialog and continue creates/seeds without sending', async () => {
  const calls = [];
  let appended = null;
  const dialog = {
    className: '',
    innerHTML: '',
    onclose: null,
    open: false,
    removed: false,
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      this.onclose?.();
    },
    remove() {
      this.removed = true;
    },
    setAttribute() {},
    querySelector: () => null,
  };
  const document = {
    getElementById: () => null,
    querySelector: () => null,
    createElement: () => dialog,
    body: {
      append(element) {
        appended = element;
      },
    },
  };
  const app = {
    callServerTool: async (request) => {
      calls.push(request);
      if (request.arguments?.action === 'prepare') {
        return {
          structuredContent: {
            ok: true,
            step: 'draft_prepared',
            handoffId: 'handoff-ui',
            sourceSessionId: 'src',
            handoffKey: request.arguments.handoffKey,
            brief: 'brief',
            briefMeta: { originalBytes: 5, finalBytes: 5 },
            workspaceVerification: { ok: true },
          },
        };
      }
      if (request.arguments?.action === 'continue') {
        return {
          structuredContent: {
            ok: true,
            step: 'draft_seeded',
            targetSessionId: 'target-session',
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const setup = loadBatch({
    app,
    document,
    state: { selectedId: 'src', selectedSession: { conversationId: 'src' } },
  });

  await setup.api.openHandoffDraft();
  assert.ok(appended, 'prepare should open a handoff preview dialog');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'dsh_handoff_draft');
  assert.deepEqual(plain(calls[0].arguments), {
    action: 'prepare',
    sourceSessionId: 'src',
    handoffKey: setup.api.deriveHandoffKey('src'),
  });
  assert.ok(dialog.innerHTML.includes('data-handoff-brief'));
  assert.equal(setup.ctx.state.handoffBusy, false);

  const view = setup.api.handoffViewFromResult({
    structuredContent: {
      ok: true,
      sourceSessionId: 'src',
      handoffKey: setup.api.deriveHandoffKey('src'),
      handoffId: 'handoff-ui',
      brief: 'brief',
      briefMeta: { originalBytes: 5, finalBytes: 5 },
    },
  });
  const created = await setup.api.continueHandoffDraft(view, dialog);
  assert.equal(created, true);
  const continueCall = calls.find((request) => request.arguments?.action === 'continue');
  assert.ok(continueCall);
  assert.deepEqual(plain(continueCall.arguments), {
    action: 'continue',
    sourceSessionId: 'src',
    handoffKey: setup.api.deriveHandoffKey('src'),
    handoffId: 'handoff-ui',
  });
  assert.equal(calls.some((request) => request.arguments?.action === 'send'), false);
  assert.equal(setup.ctx.state.handoffBusy, false);
});

/* ------------------------------------------------------------------ *
 * 3. 统一设置页
 * ------------------------------------------------------------------ */

test('settings: opening during host startup paints local controls and waits for capabilities once', async () => {
  let connected;
  const connecting = new Promise((resolve) => { connected = resolve; });
  const shown = [];
  const setup = loadBatch({
    state: { caps: {}, connecting },
    app: { callServerTool: async () => ({ structuredContent: { ok: true, view: { groups: [] } } }) },
    openBridgeSettings() {
      shown.push('local');
      return { showShared: (view) => { shown.push(view?.groups ? 'shared' : 'unavailable'); } };
    },
  });
  const opened = setup.api.openSettingsDialog();
  await flush();
  assert.deepEqual(shown, ['local']);
  assert.equal(setup.requests.length, 0);
  setup.ctx.state.caps = { serverTools: true };
  connected();
  await opened;
  assert.deepEqual(shown, ['local', 'shared']);
  assert.equal(setup.requests.filter((req) => req.name === 'dsh_settings').length, 1);
});

test('settings: get failure silently falls back to the legacy local panel dialog', async () => {
  let opened = null;
  const setup = loadBatch({
    app: {
      callServerTool: async () => {
        throw new Error('unknown tool');
      },
    },
    openBridgeSettings: function (doc, current, apply, options) {
      opened = { doc, current, apply, options, argc: arguments.length };
      apply({ automatic: false, metrics: false, groupBy: 'workspace' });
      return { showShared: view => { opened.shared = view; } };
    },
  });

  await setup.api.openSettingsDialog();
  assert.ok(opened);
  assert.equal(opened.options.loading, true);
  assert.equal(typeof opened.options.onArchive, 'function');
  assert.equal(opened.shared, null);
  assert.equal(setup.ctx.state.settingsUnifiedSupported, false);
  assert.equal(setup.ctx.state.settingsLoading, false);
  assert.equal(setup.requests.length, 1);
  assert.equal(setup.requests[0].name, 'dsh_settings');
  assert.deepEqual(plain(setup.requests[0].arguments), { action: 'get' });
  assert.ok(!setup.requests.some((request) => request.arguments?.action === 'patch'));
  assert.deepEqual(plain(setup.saved[0]), { automatic: false, metrics: false, groupBy: 'workspace' });
  assert.equal(setup.ctx.settings.groupBy, 'workspace');
  assert.equal(setup.ctx.state.groupBy, 'workspace');
});

test('settings: unified view, preview call and shared patch keep three local switches independent', async () => {
  const view = makeUnifiedView();
  let dialogOptions = null;
  let apply = null;
  let currentSelect = null;
  let previewHost = null;
  const app = {
    callServerTool: async (request) => {
      if (request.name !== 'dsh_settings') return { structuredContent: { ok: true } };
      if (request.arguments?.action === 'get') {
        return { structuredContent: { ok: true, revision: 7, view } };
      }
      if (request.arguments?.action === 'preview') {
        return {
          structuredContent: {
            ok: true,
            fromPreset: 'balanced',
            toPreset: 'turbo',
            willChange: ['modeBudget.maxRounds'],
            envControlled: [],
            pinnedKept: ['collabWait.maxWaitMs'],
          },
        };
      }
      if (request.arguments?.action === 'patch') {
        return { structuredContent: { ok: true, revision: 8 } };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const dialog = {
    querySelector(selector) {
      if (selector === '[data-preset-select]') return currentSelect;
      if (selector === '[data-preset-preview-host]') return previewHost;
      return null;
    },
  };
  const setup = loadBatch({
    app,
    document: {
      getElementById: () => null,
      querySelector: (selector) => (selector === 'dialog.bridge-settings' ? dialog : null),
    },
    openBridgeSettings: function (doc, current, nextApply, options) {
      dialogOptions = options;
      apply = nextApply;
      return { showShared(view) { dialogOptions.unified = view; return dialog; } };
    },
  });
  currentSelect = { value: 'balanced', onchange: null };
  previewHost = { innerHTML: '' };
  // trigger the dialog query after the fake DOM selectors are ready
  dialog.querySelector = (selector) => {
    if (selector === '[data-preset-select]') return currentSelect;
    if (selector === '[data-preset-preview-host]') return previewHost;
    return null;
  };

  await setup.api.openSettingsDialog();
  assert.ok(dialogOptions?.unified, 'unified settings view must be passed to the dialog');
  assert.equal(setup.ctx.state.settingsUnifiedSupported, true);
  assert.equal(typeof currentSelect.onchange, 'function');

  currentSelect.value = 'turbo';
  await currentSelect.onchange();
  assert.ok(previewHost.innerHTML.includes('data-to-preset="turbo"'));
  assert.ok(previewHost.innerHTML.includes('将变化'));
  const previewCall = setup.requests.find((request) => request.arguments?.action === 'preview');
  assert.deepEqual(plain(previewCall.arguments), { action: 'preview', nextPreset: 'turbo' });

  apply(
    { automatic: true, metrics: false, groupBy: 'workspace' },
    {
      unified: {
        preset: 'turbo',
        actions: [{ type: 'pin', key: 'modeBudget.maxRounds' }],
      },
    },
  );
  await flush();
  await flush();
  const patchCall = setup.requests.find((request) => request.arguments?.action === 'patch');
  assert.ok(patchCall, 'saving must write shared settings through dsh_settings patch');
  const patch = patchCall.arguments;
  assert.equal(patch.action, 'patch');
  assert.equal(patch.basePreset, 'turbo');
  assert.deepEqual(plain(patch.pinnedKeys), ['collabWait.maxWaitMs', 'modeBudget.maxRounds']);
  assert.deepEqual(plain(patch.fieldActions), [
    { type: 'pin', key: 'modeBudget.maxRounds', value: 4 },
  ]);
  assert.equal(patch.expectedRevision, 7);
  for (const key of ['automatic', 'metrics', 'groupBy']) {
    assert.equal(Object.hasOwn(patch, key), false, `${key} must stay panel-local`);
  }
  assert.equal(Object.hasOwn(patch, 'overrides'), false);
  assert.deepEqual(plain(setup.saved.at(-1)), {
    automatic: true,
    metrics: false,
    groupBy: 'workspace',
  });
});

test('settings patch builder: pin/restore actions, panel-local filtering and no-op save', () => {
  const { api } = loadBatch();
  const view = {
    currentPreset: 'balanced',
    pinnedKeys: ['collabWait.maxWaitMs'],
    fields: [
      { key: 'modeBudget.maxRounds', savedValue: 4, effectiveValue: 4 },
      { key: 'collabWait.maxWaitMs', savedValue: 30000, effectiveValue: 30000 },
    ],
    presets: { current: 'balanced', previews: {} },
  };
  const payload = api.buildUnifiedSettingsPatch(view, {
    unified: {
      preset: 'turbo',
      actions: [
        { type: 'pin', key: 'modeBudget.maxRounds' },
        { type: 'pin', key: 'metrics' },
        { type: 'restore', key: 'collabWait.maxWaitMs' },
      ],
    },
  });
  assert.equal(payload.action, 'patch');
  assert.equal(payload.basePreset, 'turbo');
  assert.deepEqual(plain(payload.pinnedKeys), ['modeBudget.maxRounds']);
  assert.deepEqual(plain(payload.fieldActions), [
    { type: 'pin', key: 'modeBudget.maxRounds', value: 4 },
    { type: 'restore', key: 'collabWait.maxWaitMs' },
  ]);
  assert.equal(api.buildUnifiedSettingsPatch(view, {
    unified: { preset: 'balanced', actions: [] },
  }), null);
  assert.deepEqual(plain(api.buildUnifiedSettingsPatch(view, {
    unified: { preset: 'turbo', actions: [] },
  })), { action: 'patch', basePreset: 'turbo' });
});

/* ------------------------------------------------------------------ *
 * 4. 双向桥会话管理器
 * ------------------------------------------------------------------ */

test('session manager: unsupported list degrades silently and keeps the existing sessions', async () => {
  const setup = loadBatch({
    app: {
      callServerTool: async () => {
        throw new Error('unknown tool');
      },
    },
    state: {
      managerSessions: [{ sessionId: 'keep' }],
      managerGroups: [],
      managerSupported: null,
      managerLoaded: false,
    },
  });
  const refreshed = await setup.api.refreshSessionManager();
  assert.equal(refreshed, false);
  assert.equal(setup.ctx.state.managerSupported, false);
  assert.equal(setup.ctx.state.managerLoaded, true);
  assert.deepEqual(plain(setup.ctx.state.managerSessions), [{ sessionId: 'keep' }]);
  assert.equal(setup.requests.length, 1);
  assert.deepEqual(plain(setup.requests[0]), {
    name: 'dsh_session_manage',
    arguments: { action: 'list' },
  });
  setup.api.maybeRefreshSessionManager();
  assert.equal(setup.requests.length, 1, 'unsupported manager must not retry on every render');
});

test('session manager: groups same workspace, renders alerts/dispatch and distinct preference actions', async () => {
  const payload = {
    ok: true,
    sessions: [
      {
        sessionId: 's1',
        title: 'Alpha',
        cwd: 'E:\\Repo\\packages\\app',
        workspaceRoot: 'E:\\Repo',
        workspaceKey: 'e:/repo',
        displayPreference: { pinned: true },
        attentionState: { pendingApproval: true },
      },
      {
        sessionId: 's2',
        title: 'Beta',
        cwd: 'E:\\Repo\\packages\\lib',
        workspaceRoot: 'E:\\Repo',
        workspaceKey: 'e:/repo',
        displayPreference: { autoFold: true },
        attentionState: { pendingAsk: true },
      },
      {
        sessionId: 's3',
        title: 'Gamma',
        cwd: 'E:\\Repo\\packages\\lib',
        workspaceRoot: 'E:\\Repo',
        workspaceKey: 'e:/repo',
        displayPreference: { hostArchived: true },
      },
    ],
    dispatchHistory: [
      {
        taskId: 'job-1',
        status: 'running',
        progress: '50%',
        resultRef: { resultPath: 'E:\\out\\job-1.md' },
        callerSessionId: 'dsh-main',
      },
    ],
  };
  const setup = loadBatch({
    app: {
      callServerTool: async (request) => {
        if (request.name !== 'dsh_session_manage') return { structuredContent: { ok: true } };
        if (request.arguments?.action === 'list') return { structuredContent: payload };
        return { structuredContent: { ok: true } };
      },
    },
  });
  const listed = await setup.api.refreshSessionManager();
  assert.equal(listed, true);
  const state = setup.ctx.state;
  assert.equal(state.managerSupported, true);
  assert.equal(state.workspaceGroups.length, 1);
  assert.deepEqual(plain(state.workspaceGroups[0].sessionIds), ['s1', 's2', 's3']);
  assert.equal(state.attentionAlerts.length, 2);
  assert.equal(state.managerSessions.length, 3);

  assert.equal(setup.api.managerDisplayOf('s1').pinned, true);
  assert.equal(setup.api.managerDisplayOf('s1').folded, false);
  assert.equal(setup.api.managerDisplayOf('s2').folded, false, 'pending ask must prevent folding');
  assert.equal(setup.api.managerDisplayOf('s3').archived, true);
  assert.equal(setup.api.managerGroupForSession('s1').workspaceKey, 'e:/repo');
  assert.equal(setup.api.managerDisplayOf('s1').cwd, 'E:\\Repo\\packages\\app');
  assert.equal(setup.api.managerGroupForSession('s2').workspaceKey, 'e:/repo');

  assert.equal(setup.api.managerSessionVisible('s3'), false);
  state.showArchivedBridge = true;
  assert.equal(setup.api.managerSessionVisible('s3'), true);

  const actions = setup.api.sessionManagerActionsHtml({ sessionId: 's1' });
  assert.ok(actions.includes('data-manager-action="pin"'));
  assert.ok(actions.includes('data-manager-action="fold"'));
  assert.ok(actions.includes('data-manager-action="archive"'));
  assert.ok(actions.includes('固定'));
  assert.ok(actions.includes('折叠'));
  assert.ok(actions.includes('归档'));
  assert.match(actions, /data-manager-action="fold"[^>]*disabled/);

  const alerts = setup.api.renderAttentionAlertsHtml();
  assert.ok(alerts.includes('data-attention-session="s1"'));
  assert.ok(alerts.includes('待审批'));
  assert.ok(alerts.includes('data-attention-session="s2"'));
  assert.ok(alerts.includes('待回答'));

  const dispatch = setup.api.dispatchHistoryHtml();
  for (const text of ['job-1', 'running', '50%', 'E:\\out\\job-1.md', 'dsh-main']) {
    assert.ok(dispatch.includes(text), `dispatch history missing ${text}`);
  }
  const slot = setup.api.renderManagerSlotHtml();
  assert.ok(slot.includes('data-manager-toolbar'));
  assert.ok(slot.includes('显示已归档桥会话'));
  assert.ok(slot.includes('data-dispatch-history'));

  assert.deepEqual(plain(setup.api.buildSessionManagerAction('pin', 's1', true)), {
    action: 'pin',
    sessionId: 's1',
    pinned: true,
  });
  assert.deepEqual(plain(setup.api.buildSessionManagerAction('fold', 's1', false)), {
    action: 'fold',
    sessionId: 's1',
    folded: false,
  });
  assert.deepEqual(plain(setup.api.buildSessionManagerAction('archive', 's1', true)), {
    action: 'archive',
    sessionId: 's1',
    archived: true,
  });
  assert.equal(setup.api.buildSessionManagerAction('unknown', 's1', true), null);

  const updated = await setup.api.updateSessionManagerPreference('archive', 's3', false);
  assert.equal(updated, true);
  const archiveCall = setup.requests.find(
    (request) => request.arguments?.action === 'archive',
  );
  assert.deepEqual(plain(archiveCall.arguments), {
    action: 'archive',
    sessionId: 's3',
    archived: false,
  });
  assert.equal(setup.api.managerDisplayOf('s3').archived, false);
});
