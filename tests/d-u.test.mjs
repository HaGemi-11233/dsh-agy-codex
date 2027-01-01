/**
 * Batch D Wave 3 Chunk U：双仓 UI 源码、构建守卫与轨道 A 续接面板验收测试。
 *
 * 覆盖：
 *   - UI 源码双仓镜像一致、四份 owned UI 文件零对端工具前缀；
 *   - handoff 回包 `sc.handoff?.brief ?? sc.brief` 顶层/嵌套兼容与 ≤4096B 截断；
 *   - 轨道 A 面板计费/零费用提示、复制（剪贴板失败回退只读文本框全选，draft_copied）；
 *   - 一键归档 / 一键取消归档并返回；
 *   - 设置页 diagnostics 下「实验性自动化」子区、4 个 pilots.* 开关与能力徽章、
 *     codexLongWait 固定 unsupported、切换用量偏好不会改变这些开关、5 分组与七字段契约；
 *   - host-adapter 对 dsh_pilots / dsh_handoff_draft / dsh_session_manage 的动作与状态解析；
 *   - build-mcp-app.mjs 对双端零对端前缀的构建守卫（仅读源码，不执行 esbuild）。
 *
 * 纯 node:test + node 内置模块；不导入 esbuild，不启动子进程；临时文件只用 os.tmpdir()。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const REPO_LAYOUTS = Object.freeze([
  { ui: path.join('clients', 'agy-plugin', 'ui', 'src'), build: path.join('scripts', 'build-mcp-app.mjs') },
  { ui: path.join('agy-plugin', 'ui', 'src'), build: path.join('scripts', 'build-mcp-app.mjs') },
]);

function uiSrcFor(repoRoot) {
  for (const layout of REPO_LAYOUTS) {
    const candidate = path.join(repoRoot, layout.ui);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const UI_SRC = uiSrcFor(ROOT);
assert.ok(UI_SRC, 'cannot locate agy-plugin UI source directory');
const PEER_ROOTS = [
  path.resolve(ROOT, '..', 'dsh-agy-codex'),
  path.resolve(ROOT, '..', 'dsh-agy-bridge'),
].filter((candidate) => candidate !== ROOT);
const PEER_UI_SRC = PEER_ROOTS.map((repo) => uiSrcFor(repo)).find(Boolean) || null;

const hostAdapter = await import(pathToFileURL(path.join(UI_SRC, 'host-adapter.mjs')).href);
const bridgeSettings = await import(pathToFileURL(path.join(UI_SRC, 'bridge-settings.mjs')).href);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-d-u-'));
after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const PEER_TOOL_PREFIX = ['co', 'dex'].join('') + '_';
const PEER_TOOL_RE = new RegExp(`${PEER_TOOL_PREFIX}[A-Za-z0-9_]+`);

const UI_FILES = ['main.mjs', 'host-adapter.mjs', 'bridge-settings.mjs', 'styles.css'];
const BLOCK_START = '/* ===================== Batch C Wave 1 front-end wiring ===================== */';
const BLOCK_END = '/* =================== end Batch C Wave 1 front-end wiring ================== */';
const API_NAMES = [
  'deriveHandoffKey',
  'handoffPrepareArgs',
  'handoffContinueArgs',
  'handoffViewFromResult',
  'handoffCopyStatusLabel',
  'handoffCopyFallbackHtml',
  'renderHandoffDialogHtml',
  'copyHandoffBrief',
  'handoffArchiveArgs',
  'applyHandoffArchiveState',
  'updateHandoffArchive',
  'bindHandoffDialogActions',
  'openHandoffPreviewDialog',
  'continueHandoffDraft',
  'openHandoffDraft',
];

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function batchBlock(source) {
  const start = source.indexOf(BLOCK_START);
  assert.ok(start >= 0, 'main.mjs must keep the Batch C block start marker');
  const end = source.indexOf(BLOCK_END, start);
  assert.ok(end > start, 'main.mjs must keep the Batch C block end marker');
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

function makeButton(label) {
  return {
    label,
    disabled: false,
    textContent: label,
    listeners: {},
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
  };
}

function makeHandoffDialog({ textareaValue = '' } = {}) {
  const host = { innerHTML: '' };
  const textarea = {
    value: textareaValue,
    focused: false,
    selected: false,
    range: null,
    focus() {
      this.focused = true;
    },
    select() {
      this.selected = true;
    },
    setSelectionRange(start, end) {
      this.range = [start, end];
    },
  };
  const status = {
    attrs: {},
    textContent: '',
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
  };
  const dialog = {
    className: '',
    innerHTML: '',
    open: false,
    closed: false,
    removed: false,
    setAttribute() {},
    querySelector(selector) {
      if (selector === '[data-handoff-copy-fallback-host]') return host;
      if (selector === '[data-handoff-fallback]') {
        return host.innerHTML.includes('data-handoff-fallback') || this.innerHTML.includes('data-handoff-fallback')
          ? textarea
          : null;
      }
      if (selector === '[data-handoff-copy-status]') return status;
      if (selector === '[data-handoff-action="copy"]') return makeButton('copy');
      if (selector === '[data-handoff-action="archive"]') return makeButton('archive');
      if (selector === '[data-handoff-action="unarchive"]') return makeButton('unarchive');
      if (selector === '[data-handoff-action="local"]') return makeButton('local');
      if (selector === '[data-handoff-action="create"]') return makeButton('create');
      return null;
    },
    close() {
      this.closed = true;
      this.onclose?.();
    },
    remove() {
      this.removed = true;
    },
    showModal() {
      this.open = true;
    },
  };
  return { dialog, host, textarea, status };
}

function loadMain(options = {}) {
  const requests = [];
  const toasts = [];
  const saves = [];
  let renders = 0;
  const app = {
    callServerTool: async (request) => {
      requests.push(request);
      if (typeof options.callServerTool === 'function') return options.callServerTool(request);
      return { structuredContent: { ok: true } };
    },
  };
  const state = {
    caps: { serverTools: true },
    selectedId: '',
    selectedSession: null,
    handoffBusy: false,
    managerSessions: [],
    workspaceGroups: [],
    attentionAlerts: [],
    dispatchHistory: [],
    managerSupported: null,
    managerLoaded: false,
    managerPending: false,
    showArchivedBridge: false,
    settingsView: null,
    ...(options.state || {}),
  };
  const ctx = {
    state,
    settings: { automatic: true, metrics: true, groupBy: 'time', ...(options.settings || {}) },
    window: {
      localStorage: { getItem: () => null, setItem: () => {} },
    },
    document: options.document || {
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => makeHandoffDialog().dialog,
      body: { append() {} },
    },
    app,
    navigator: options.navigator || { clipboard: { writeText: async () => {} } },
    showToast: (message) => toasts.push(message),
    saveSettings: (host, value) => {
      saves.push(value);
      return true;
    },
    render: () => {
      renders += 1;
    },
    updatePolling: () => {},
    clearMetrics: () => {},
    refreshQuota: () => {},
    renderSidebar: () => {},
    renderPresetSwitchPreview: () => '',
    openBridgeSettings: () => {},
    refreshList: async () => {},
    openSession: async () => {},
    escHtml,
    setTimeout,
    clearTimeout,
    console,
    ...(options.globals || {}),
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${batchBlock(readText(path.join(UI_SRC, 'main.mjs')))}\n;globalThis.__du = { ${API_NAMES.join(', ')} };`,
    ctx,
    { filename: 'main.mjs#batch-d-u' },
  );
  return { ctx, api: ctx.__du, requests, toasts, saves, getRenders: () => renders };
}

function makeNestedHandoff(overrides = {}) {
  const brief = overrides.brief ?? '# 续接草稿\n- 保持零费用预览';
  return {
    structuredContent: {
      ok: true,
      handoff: {
        ok: true,
        step: 'draft_prepared',
        status: 'draft_prepared',
        handoffId: 'handoff-nested-1',
        sourceSessionId: 'src-1',
        handoffKey: 'ui-handoff-00000000deadbeef',
        targetSessionId: null,
        brief,
        briefMeta: {
          originalBytes: Buffer.byteLength(brief, 'utf8'),
          finalBytes: Buffer.byteLength(brief, 'utf8'),
          truncated: false,
        },
        billingNotice: '本地零费用整理草稿：仅整理与预览草稿，不自动发送消息；向新会话发送首条消息将开始模型计费。',
        workspaceVerification: { ok: true },
        deliveryState: 'not_delivered',
        archiveState: 'not_requested',
        oldSessionArchived: false,
        ...overrides.handoff,
      },
      ...overrides.top,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. 静态契约、双仓镜像与零对端前缀
 * ------------------------------------------------------------------ */

test('Chunk U static contract: mirror, zero peer tool prefix, Track A hooks and build guard', () => {
  const main = readText(path.join(UI_SRC, 'main.mjs'));
  const settings = readText(path.join(UI_SRC, 'bridge-settings.mjs'));
  const css = readText(path.join(UI_SRC, 'styles.css'));

  for (const needle of [
    'sc.handoff?.brief ?? sc.brief',
    'data-handoff-track="a"',
    'data-handoff-no-cdp="true"',
    '复制续接草稿',
    'data-handoff-action="copy"',
    'data-handoff-copy-status',
    'data-handoff-fallback',
    'data-handoff-action="archive"',
    '一键归档',
    'data-handoff-action="unarchive"',
    '一键取消归档并返回',
    'draft_copied',
    'dsh_pilots',
    'dsh_handoff_draft',
    'dsh_session_manage',
  ]) {
    assert.ok(main.includes(needle), `main.mjs missing Chunk U wiring: ${needle}`);
  }
  for (const needle of [
    'dsh_pilots',
    'dsh_handoff_draft',
    'dsh_session_manage',
    'sessionManageActionArgs',
    'normalizeHostToolCall',
    'parsePilotState',
    'parseHandoffDraftState',
    'parseSessionManageState',
    'callPilots',
    'callHandoffDraft',
    'callSessionManage',
  ]) {
    assert.ok(
      readText(path.join(UI_SRC, 'host-adapter.mjs')).includes(needle),
      `host-adapter.mjs missing Chunk U wiring: ${needle}`,
    );
  }
  for (const needle of [
    '实验性自动化',
    'data-experimental-automation',
    'PILOT_SWITCH_DEFINITIONS',
    'pilots.asyncEventWake',
    'pilots.codexLongWait',
    'pilots.bridgeCapsule',
    'pilots.autoArchiveOldSession',
    'data-pilot-capability',
    'data-pilot-effective-active',
    'data-pilot-preset-isolation',
    '切换用量偏好不会改变这些开关',
    'effectiveActive',
    'unsupported',
  ]) {
    assert.ok(settings.includes(needle), `bridge-settings.mjs missing Chunk U wiring: ${needle}`);
  }
  for (const selector of [
    '.handoff-copy-status',
    '.handoff-copy-fallback-host',
    '.handoff-copy-fallback-text',
    '.settings-pilot-section',
    '.pilot-list',
    '.pilot-badge-verified',
    '.pilot-badge-unverified',
    '.pilot-badge-unsupported',
    '.pilot-badge-degraded',
  ]) {
    assert.ok(css.includes(selector), `styles.css missing Chunk U selector: ${selector}`);
  }

  for (const file of UI_FILES) {
    const local = readText(path.join(UI_SRC, file));
    assert.equal(PEER_TOOL_RE.test(local), false, `UI source contains forbidden peer tool prefix: ${file}`);
    if (!PEER_UI_SRC) continue;
    const peerFile = path.join(PEER_UI_SRC, file);
    if (!fs.existsSync(peerFile)) continue;
    const peer = readText(peerFile);
    if (file === 'bridge-settings.mjs') {
      assert.match(local, /pilots\.codexLongWait/);
      assert.doesNotMatch(peer, /codex|三端/i);
      for (const id of ['asyncEventWake', 'bridgeCapsule', 'autoArchiveOldSession']) {
        assert.ok(local.includes('pilots.' + id) && peer.includes('pilots.' + id), id);
      }
    } else {
      assert.equal(normalizeLf(local), normalizeLf(peer), `shared UI module differs: ${file}`);
    }
  }

  const buildScript = [
    path.join(ROOT, 'scripts', 'build-mcp-app.mjs'),
    ...PEER_ROOTS.map((repo) => path.join(repo, 'scripts', 'build-mcp-app.mjs')),
  ].find((candidate) => fs.existsSync(candidate));
  if (buildScript) {
    const script = readText(buildScript);
    assert.ok(script.includes('cli-sessions.html'));
    assert.ok(script.includes('esbuild'));
    assert.equal(PEER_TOOL_RE.test(script), false, 'build script must not contain peer tool prefix');
    assert.ok(script.includes('forbiddenToolPrefix'), 'build script must keep the peer-prefix guard');
  }
});

/* ------------------------------------------------------------------ *
 * 2. handoff 读取、截断与面板渲染
 * ------------------------------------------------------------------ */

test('handoff: nested and top-level brief reads, 4096-byte cap, notices and Track A panel', () => {
  const { api } = loadMain();

  const top = api.handoffViewFromResult({
    structuredContent: {
      ok: true,
      brief: '顶层简报',
      briefMeta: { originalBytes: 12, finalBytes: 12, truncated: false },
      sourceSessionId: 'src-top',
      handoffKey: 'k-top',
    },
  });
  assert.ok(top);
  assert.equal(top.brief, '顶层简报');
  assert.equal(top.sourceSessionId, 'src-top');
  assert.equal(top.createAllowed, true);

  const nested = api.handoffViewFromResult(makeNestedHandoff({
    top: { brief: '顶层不应覆盖嵌套' },
    handoff: { brief: '嵌套简报优先' },
  }));
  assert.ok(nested);
  assert.equal(nested.brief, '嵌套简报优先');
  assert.equal(nested.handoffId, 'handoff-nested-1');
  assert.equal(nested.handoffKey, 'ui-handoff-00000000deadbeef');

  const oversized = '中'.repeat(2000);
  const truncatedView = api.handoffViewFromResult(makeNestedHandoff({
    brief: oversized,
    handoff: { brief: oversized, briefMeta: { truncated: true } },
  }));
  assert.ok(truncatedView);
  assert.equal(truncatedView.truncated, true);
  assert.ok(Buffer.byteLength(truncatedView.brief, 'utf8') <= 4096);
  assert.match(truncatedView.truncationNotice, /截断/);

  const rendered = api.renderHandoffDialogHtml(truncatedView);
  for (const needle of [
    'data-handoff-track="a"',
    'data-handoff-no-cdp="true"',
    '轨道 A',
    '无 CDP',
    'data-handoff-brief',
    '4KB',
    '4096',
    'data-handoff-truncated="true"',
    '本地零费用整理草稿',
    '发送首条消息开始计费',
    '复制续接草稿',
    'data-handoff-action="copy"',
    'data-handoff-action="archive"',
    '一键归档',
    '仅保留本地草稿',
    '创建并注入草稿（不发送）',
  ]) {
    assert.ok(rendered.includes(needle), `handoff panel missing: ${needle}`);
  }
  assert.equal(rendered.includes('一键取消归档并返回'), false, 'unarchived view keeps archive button');

  const localOnly = api.handoffViewFromResult({
    structuredContent: {
      ok: true,
      handoff: {
        ok: false,
        code: 'WORKSPACE_METADATA_UNVERIFIED',
        step: 'draft_local_only',
        sourceSessionId: 'src-1',
        handoffKey: 'k-local',
        brief: '仅本地草稿',
        briefMeta: { originalBytes: 15, finalBytes: 15, truncated: false },
        workspaceVerification: { ok: false },
      },
    },
  });
  assert.ok(localOnly);
  assert.equal(localOnly.localOnly, true);
  assert.equal(localOnly.createAllowed, false);
  assert.match(api.renderHandoffDialogHtml(localOnly), /data-handoff-action="create"[^>]*disabled/);
});

/* ------------------------------------------------------------------ *
 * 3. 复制续接草稿与降级
 * ------------------------------------------------------------------ */

test('copy draft: clipboard success marks draft_copied; failure falls back to readonly select-all textarea', async () => {
  const copiedTexts = [];
  const success = loadMain({
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
      },
    },
  });
  const successView = success.api.handoffViewFromResult(makeNestedHandoff());
  const successDom = makeHandoffDialog({ textareaValue: successView.brief });
  const copied = await success.api.copyHandoffBrief(successView, successDom.dialog);
  assert.equal(copied, true);
  assert.deepEqual(copiedTexts, [successView.brief]);
  assert.equal(successView.deliveryState, 'draft_copied');
  assert.equal(successView.status, 'draft_copied');
  assert.equal(successDom.status.attrs['data-handoff-copy-status'], 'draft_copied');
  assert.equal(successDom.host.innerHTML, '', 'success path does not show fallback textarea');

  const failure = loadMain({
    navigator: {
      clipboard: {
        writeText: async () => {
          throw new Error('clipboard denied');
        },
      },
    },
  });
  const failureView = failure.api.handoffViewFromResult(makeNestedHandoff());
  const failureDom = makeHandoffDialog({ textareaValue: failureView.brief });
  const fallback = await failure.api.copyHandoffBrief(failureView, failureDom.dialog);
  assert.equal(fallback, true);
  assert.equal(failureView.deliveryState, 'draft_copied');
  assert.equal(failureView.copyFallback, true);
  assert.match(failureDom.host.innerHTML, /data-handoff-copy-fallback-note/);
  assert.match(failureDom.host.innerHTML, /<textarea[^>]*data-handoff-fallback[^>]*readonly/);
  assert.match(failureDom.host.innerHTML, /只读文本框并全选/);
  assert.equal(failureDom.textarea.value, failureView.brief);
  assert.equal(failureDom.textarea.focused, true);
  assert.equal(failureDom.textarea.selected, true);
  assert.deepEqual(failureDom.textarea.range, [0, failureView.brief.length]);
  assert.equal(failureDom.status.attrs['data-handoff-copy-status'], 'draft_copied');
  assert.ok(failure.toasts.at(-1).includes('draft_copied'));
  assert.match(
    failure.api.renderHandoffDialogHtml(failureView),
    /data-handoff-copy-status="draft_copied"/,
  );
});

/* ------------------------------------------------------------------ *
 * 4. 一键归档 / 一键取消归档并返回
 * ------------------------------------------------------------------ */

test('one-click archive/unarchive uses hostArchive value and returns after unarchive', async () => {
  const calls = [];
  const setup = loadMain({
    callServerTool: async (request) => {
      calls.push(request);
      if (request.name === 'dsh_session_manage') {
        const archived = request.arguments.value !== false;
        return {
          structuredContent: {
            ok: true,
            sessionId: request.arguments.sessionId,
            displayPreference: { hostArchived: archived },
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  });
  const view = setup.api.handoffViewFromResult(makeNestedHandoff());
  const dom = makeHandoffDialog({ textareaValue: view.brief });

  assert.deepEqual(
    plain(setup.api.handoffArchiveArgs(view, true)),
    { action: 'hostArchive', sessionId: 'src-1', value: true },
  );
  assert.deepEqual(
    plain(setup.api.handoffArchiveArgs(view, false)),
    { action: 'hostArchive', sessionId: 'src-1', value: false },
  );

  const archived = await setup.api.updateHandoffArchive(view, dom.dialog, true);
  assert.equal(archived, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'dsh_session_manage');
  assert.deepEqual(plain(calls[0].arguments), {
    action: 'hostArchive',
    sessionId: 'src-1',
    value: true,
  });
  assert.equal(view.oldSessionArchived, true);
  assert.equal(view.archiveState, 'archived');
  assert.match(dom.dialog.innerHTML, /data-handoff-action="unarchive"/);
  assert.match(dom.dialog.innerHTML, /一键取消归档并返回/);
  assert.equal(dom.dialog.closed, false);

  const unarchived = await setup.api.updateHandoffArchive(view, dom.dialog, false);
  assert.equal(unarchived, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(plain(calls[1].arguments), {
    action: 'hostArchive',
    sessionId: 'src-1',
    value: false,
  });
  assert.equal(view.oldSessionArchived, false);
  assert.equal(view.archiveState, 'restored');
  assert.equal(dom.dialog.closed, true, 'unarchive closes the panel and returns');
  assert.equal(setup.getRenders(), 1, 'unarchive triggers a returning render');
  assert.ok(setup.toasts.at(-1).includes('取消归档并返回'));
});

/* ------------------------------------------------------------------ *
 * 5. 设置页实验性自动化子区
 * ------------------------------------------------------------------ */

test('settings: 5 groups and seven-field contract stay intact; experimental section shows 4 pilots', () => {
  const field = {
    key: 'diagnostics.verboseResponse',
    group: 'diagnostics',
    label: '冗长响应',
    savedValue: false,
    effectiveValue: true,
    source: 'env',
    pinned: true,
    appliesWhen: 'immediate',
  };
  const view = {
    groups: [
      { id: 'mode_budget', label: '工作模式与预算', advanced: false, fields: [] },
      { id: 'collab_wait', label: '协作与等待', advanced: false, fields: [] },
      { id: 'model_scene', label: '模型与场景', advanced: false, fields: [] },
      { id: 'security_perms', label: '安全与权限', advanced: false, fields: [] },
      { id: 'diagnostics', label: '连接与诊断', advanced: true, fields: [field] },
    ],
    fields: [field],
    pinnedKeys: ['collabWait.maxWaitMs'],
    currentPreset: 'balanced',
    dualModeCopy: false,
    presets: {
      current: 'balanced',
      options: [
        { id: 'economy', label: '省流', description: '' },
        { id: 'balanced', label: '均衡', description: '' },
        { id: 'turbo', label: '全速', description: '' },
      ],
      previews: {},
    },
    pilots: {
      asyncEventWake: {
        key: 'pilots.asyncEventWake',
        pilotId: 'asyncEventWake',
        label: '异步事件唤醒（试点）',
        enabled: true,
        effectiveEnabled: true,
        source: 'env',
        capabilityState: 'verified',
        effectiveActive: true,
        reasonCode: 'OK',
      },
      codexLongWait: {
        key: 'pilots.codexLongWait',
        pilotId: 'codexLongWait',
        label: 'Codex 长等待（试点）',
        enabled: true,
        effectiveEnabled: true,
        source: 'override',
        capabilityState: 'verified',
        effectiveActive: true,
        reasonCode: 'OK',
      },
      bridgeCapsule: {
        key: 'pilots.bridgeCapsule',
        pilotId: 'bridgeCapsule',
        label: '桥接胶囊（试点）',
        enabled: true,
        effectiveEnabled: true,
        source: 'override',
        capabilityState: 'degraded',
        effectiveActive: false,
        reasonCode: 'DEGRADED',
      },
      autoArchiveOldSession: {
        key: 'pilots.autoArchiveOldSession',
        pilotId: 'autoArchiveOldSession',
        label: '旧会话自动归档（试点）',
        enabled: false,
        effectiveEnabled: false,
        source: 'default',
        capabilityState: 'unverified',
        effectiveActive: false,
        reasonCode: 'SENT_EVIDENCE_REQUIRED',
      },
    },
  };

  const html = bridgeSettings.renderUnifiedSettingsView(view);
  assert.equal((html.match(/data-settings-group="/g) || []).length, 5, 'must keep exactly 5 groups');
  assert.ok(html.includes('data-settings-group="diagnostics"'));
  assert.ok(html.includes('data-advanced-section="true"'));

  for (const key of [
    'pilots.asyncEventWake',
    'pilots.codexLongWait',
    'pilots.bridgeCapsule',
    'pilots.autoArchiveOldSession',
  ]) {
    assert.ok(html.includes(`data-pilot-key="${key}"`), `missing pilot switch ${key}`);
  }
  assert.equal((html.match(/data-pilot-list/g) || []).length, 1, 'experimental subsection must not add a 6th group');
  assert.ok(html.includes('data-experimental-automation'));
  assert.ok(html.includes('实验性自动化'));
  assert.ok(html.includes('data-pilot-preset-isolation'));
  assert.ok(html.includes('切换用量偏好不会改变这些开关'));
  assert.ok(html.includes('data-pilot-effective-active'));

  const rowOf = (id) => {
    const match = html.match(new RegExp(`<li class="pilot-row" data-pilot-key="pilots\\.${id}"[\\s\\S]*?<\\/li>`));
    assert.ok(match, `missing pilot row ${id}`);
    return match[0];
  };
  const asyncRow = rowOf('asyncEventWake');
  assert.match(asyncRow, /data-pilot-capability="verified"/);
  assert.match(asyncRow, /data-pilot-effective-active="true"/);
  assert.match(asyncRow, /data-pilot-badge="verified"/);
  const codexRow = rowOf('codexLongWait');
  assert.match(codexRow, /data-pilot-capability="unsupported"/, 'dual-product UI pins this pilot to unsupported');
  assert.match(codexRow, /data-pilot-effective-active="false"/);
  assert.match(codexRow, /data-pilot-badge="unsupported"/);
  const capsuleRow = rowOf('bridgeCapsule');
  assert.match(capsuleRow, /data-pilot-capability="degraded"/);
  assert.match(capsuleRow, /data-pilot-effective-active="false"/);
  const archiveRow = rowOf('autoArchiveOldSession');
  assert.match(archiveRow, /data-pilot-capability="unverified"/);
  assert.match(archiveRow, /data-pilot-effective-active="false"/);
  assert.ok(html.includes('已验证'));
  assert.ok(html.includes('未验证'));
  assert.ok(html.includes('不支持'));
  assert.ok(html.includes('降级'));

  for (const marker of [
    'data-field-key="diagnostics.verboseResponse"',
    'data-field-source="env"',
    'data-field-applies-when="immediate"',
    'data-field-pinned="true"',
    'data-field-saved',
    'data-field-effective',
  ]) {
    assert.ok(html.includes(marker), `seven-field contract marker missing: ${marker}`);
  }
  assert.equal(view.fields.length, 1);
  assert.equal(view.groups.length, 5);

  const empty = bridgeSettings.renderExperimentalAutomationSection({});
  assert.equal((empty.match(/class="pilot-row"/g) || []).length, 4);
  assert.match(empty, /data-pilot-id="codexLongWait"[\s\S]*?data-pilot-capability="unsupported"/);
});

/* ------------------------------------------------------------------ *
 * 6. host-adapter 动作与状态解析
 * ------------------------------------------------------------------ */

test('host-adapter: legacy action mapping, tool defaults and state parsing', async () => {
  assert.deepEqual(plain(hostAdapter.HOST_TOOL_NAMES), {
    pilots: 'dsh_pilots',
    handoffDraft: 'dsh_handoff_draft',
    sessionManage: 'dsh_session_manage',
  });
  assert.deepEqual(
    plain(hostAdapter.sessionManageActionArgs('archive', 's1', false)),
    { action: 'hostArchive', sessionId: 's1', value: false },
  );
  assert.deepEqual(
    plain(hostAdapter.sessionManageActionArgs('fold', 's1', true)),
    { action: 'autoFold', sessionId: 's1', value: true },
  );
  assert.deepEqual(
    plain(hostAdapter.sessionManageActionArgs('pin', 's1', false)),
    { action: 'unpin', sessionId: 's1' },
  );
  assert.equal(hostAdapter.sessionManageActionArgs('unknown', 's1', true), null);
  assert.equal(hostAdapter.sessionManageActionArgs('archive', '', true), null);

  assert.deepEqual(
    plain(hostAdapter.normalizeHostToolCall({
      name: 'dsh_session_manage',
      arguments: { action: 'archive', sessionId: 's1', archived: true },
    }).arguments),
    { action: 'hostArchive', sessionId: 's1', value: true },
  );
  assert.deepEqual(
    plain(hostAdapter.normalizeHostToolCall({
      name: 'dsh_session_manage',
      arguments: { action: 'pin', sessionId: 's1', pinned: false },
    }).arguments),
    { action: 'unpin', sessionId: 's1' },
  );
  assert.deepEqual(
    plain(hostAdapter.normalizeHostToolCall({
      name: 'dsh_session_manage',
      arguments: { action: 'list', includeArchived: true },
    }).arguments),
    { action: 'list', includeArchived: true },
  );
  assert.deepEqual(
    plain(hostAdapter.normalizeHostToolCall({ name: 'dsh_pilots', arguments: {} }).arguments),
    { action: 'status' },
  );
  assert.deepEqual(
    plain(hostAdapter.normalizeHostToolCall({ name: 'dsh_handoff_draft', arguments: {} }).arguments),
    { action: 'prepare' },
  );
  const untouched = { name: 'cli_app_stats', arguments: { window: '24h' } };
  assert.equal(hostAdapter.normalizeHostToolCall(untouched), untouched);

  const handoffTop = hostAdapter.parseHandoffDraftState({
    structuredContent: { ok: true, brief: 'top', handoffKey: 'k' },
  });
  assert.equal(handoffTop.brief, 'top');
  const handoffNested = hostAdapter.parseHandoffDraftState({
    structuredContent: { ok: true, handoff: { ok: true, brief: 'nested', handoffKey: 'k2' } },
  });
  assert.equal(handoffNested.brief, 'nested');
  assert.equal(handoffNested.handoffKey, 'k2');

  const parsedPilots = hostAdapter.parsePilotState({
    structuredContent: {
      ok: true,
      pilots: {
        asyncEventWake: { capabilityState: 'verified', effectiveActive: true },
        bridgeCapsule: { capabilityState: 'unverified', effectiveActive: true },
      },
      pilot: { autoArchiveOldSession: true },
    },
  });
  assert.equal(parsedPilots.pilots.asyncEventWake.capabilityState, 'verified');
  assert.equal(parsedPilots.pilots.asyncEventWake.effectiveActive, true);
  assert.equal(parsedPilots.pilots.bridgeCapsule.effectiveActive, false);
  assert.equal(parsedPilots.pilots.autoArchiveOldSession.enabled, true);

  const parsedSessions = hostAdapter.parseSessionManageState({
    structuredContent: {
      ok: true,
      groups: [{ id: 'g1', sessionIds: ['s1'] }],
      sessions: [{ sessionId: 's1' }],
      dispatchHistory: [{ taskId: 'j1' }],
    },
  });
  assert.deepEqual(plain(parsedSessions.workspaceGroups), [{ id: 'g1', sessionIds: ['s1'] }]);
  assert.equal(parsedSessions.sessions.length, 1);
  assert.equal(parsedSessions.dispatchHistory.length, 1);

  const calls = [];
  class FakeApp {
    constructor() {
      this.ontoolinput = null;
      this.ontoolresult = null;
      this.onhostcontextchanged = null;
    }
    async connect() {
      return this;
    }
    getHostCapabilities() {
      return {};
    }
    getHostContext() {
      return {};
    }
    async callServerTool(input) {
      calls.push(input);
      if (input.name === 'dsh_handoff_draft') {
        return { structuredContent: { ok: true, handoff: { ok: true, brief: 'nested-brief' } } };
      }
      if (input.name === 'dsh_pilots') {
        return {
          structuredContent: {
            ok: true,
            pilots: { asyncEventWake: { capabilityState: 'verified', effectiveActive: true } },
          },
        };
      }
      if (input.name === 'dsh_session_manage') {
        return {
          structuredContent: {
            ok: true,
            groups: [{ id: 'g1' }],
            sessions: [],
            displayPreference: { hostArchived: input.arguments?.value !== false },
          },
        };
      }
      return { structuredContent: { ok: true } };
    }
  }
  const adapter = new hostAdapter.McpAppHostAdapter({ name: 'd-u', version: '0.0.1', AppClass: FakeApp });
  const legacy = await adapter.callServerTool({
    name: 'dsh_session_manage',
    arguments: { action: 'archive', sessionId: 's9', archived: false },
  });
  assert.deepEqual(plain(calls[0].arguments), { action: 'hostArchive', sessionId: 's9', value: false });
  assert.equal(legacy.structuredContent.ok, true);

  const handoff = await adapter.callHandoffDraft({
    action: 'prepare',
    sourceSessionId: 's9',
    handoffKey: 'k9',
  });
  assert.equal(calls[1].name, 'dsh_handoff_draft');
  assert.equal(calls[1].arguments.action, 'prepare');
  assert.equal(handoff.brief, 'nested-brief');

  const pilots = await adapter.callPilots({ action: 'status' });
  assert.equal(calls[2].name, 'dsh_pilots');
  assert.equal(pilots.pilots.asyncEventWake.capabilityState, 'verified');

  const sessions = await adapter.callSessionManage({ action: 'list' });
  assert.equal(calls[3].name, 'dsh_session_manage');
  assert.deepEqual(plain(sessions.workspaceGroups), [{ id: 'g1' }]);
});

/* ------------------------------------------------------------------ *
 * 7. 临时目录隔离
 * ------------------------------------------------------------------ */

test('temp artifacts stay under os.tmpdir()', () => {
  assert.ok(
    path.resolve(tempRoot).startsWith(path.resolve(os.tmpdir())),
    'test temp directory must stay under os.tmpdir()',
  );
  const target = path.join(tempRoot, 'd-u-render.html');
  fs.writeFileSync(target, '<!doctype html><title>d-u</title>', 'utf8');
  assert.match(fs.readFileSync(target, 'utf8'), /d-u/);
});
