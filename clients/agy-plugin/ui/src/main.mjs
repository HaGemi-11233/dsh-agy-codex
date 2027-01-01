import {
  loadSettings,
  saveSettings,
  openBridgeSettings,
  renderPresetSwitchPreview,
} from './bridge-settings.mjs';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { createHostAdapter, connectPanel, applySessionInput } from './host-adapter.mjs';
import { openArchiveSettings, openTaskPicker, taskGroups } from './session-controls.mjs';
import { handoffBrief } from '../../bin/lib/handoff-brief.mjs';

// P0 Wave 0: 本面板只承载 Bridge 会话首屏。设置入口由侧栏按钮打开独立设置对话框，
// 启动时不再把会话页包装成设置页。
const APP_TITLE = 'Bridge 会话';
const app = createHostAdapter({
  name: APP_TITLE,
  version: '0.3.0',
  AppClass: App,
});

// Keep in sync with agy-plugin/bin/lib/cli-sessions.mjs CLI_MODEL_OPTIONS.
// Inlined on purpose: the MCP App bundle must not import server-side files.
const DEFAULT_MODEL_OPTIONS = [
  { value: '', label: '默认: auto (按复杂度自动选单模型并锁定)' },
  { value: 'cheap', label: 'cheap (Hydrogen-Low · 极简快答)' },
  { value: 'light', label: 'light (Hydrogen-Medium · 常规执行)' },
  { value: 'daily', label: 'daily (Neon-Medium · 复杂任务)' },
  { value: 'audit', label: 'audit (Carbon-Medium · 规划与审计)' },
  { value: 'flagship', label: 'flagship (Neon-High · 重型旗舰)' },
];

let settings = loadSettings(window);
const state = {
  sessions: [],
  selectedSession: null,
  selectedId: '',
  query: '',
  queryEdited: false,
  bridgeOnline: null,
  warmSessionIds: [],
  loadingList: false,
  // 首次 cli_app_list 是否已返回：空态必须等它变 true，绝不用 sessions.length 猜空列表。
  listLoaded: false,
  loadingDetail: false,
  sending: false,
  lastRoute: null,
  creatingNew: false,
  narrowView: 'list', // 'list' | 'detail'
  quotes: [], // [{ id, label, markdown, resourceUri, resourceName, description }]
  caps: {},
  toastText: '',
  draftPrompt: '',
  selectedModel: '',
  modelOptions: DEFAULT_MODEL_OPTIONS,
  quota: null, // { fiveHourPct, fiveHourResetAt, sevenDayPct, sevenDayResetAt, stale }
  stats: null, // 近 24h 经济性摘要：{ summary, stats: { agyRun, tokens, delegation } }
  // IDE 伴生扩展推送的常驻预警快照：{ severity: 'ok'|'warn'|'crit', title, message, detail, at }
  radar: null,
  // 侧边栏视图偏好：只影响渲染，不影响取数。
  sourceFilter: 'all', // 'all' | 'desktop' | 'cli' | 'ide'
  groupBy: settings.groupBy, // 'time' | 'workspace' | 'task'
  taskNames: [],
  collapsedGroups: new Set(), // 用户手动切换过的分组键（与 groupToggleState 同步维护）
  // groupKey -> boolean（true=展开）；只记录用户真正点过的分组，未记录的走默认规则。
  groupToggleState: new Map(),
  // Batch C Wave 1：统一设置视图 / 双向桥会话管理器 / 手动续接草稿。
  settingsView: null,
  settingsUnifiedSupported: null,
  settingsLoading: false,
  managerSessions: [],
  workspaceGroups: [],
  attentionAlerts: [],
  dispatchHistory: [],
  // 外派历史按页展示：首屏只渲染最近一页，点「加载更多」再增加可见条数。
  dispatchHistoryVisible: 20,
  managerSupported: null, // null=未探测 | true=可用 | false=已降级为现有列表
  managerLoaded: false,
  managerPending: false,
  showArchivedBridge: false,
  handoffBusy: false,
};

let toastTimer = null;
let skeletonMounted = false;
let composerSignature = '';
let detailSessionKey = '';
let detailLive = false;
let detailScrollTop = 0;
let detailExpanded = [];

// DOM 签名缓存：内容没变就绝不重写 innerHTML（避免轮询把列表/详情刷成白屏闪烁）。
let lastTopbarTitleHtml = '';
let lastTopbarMetaHtml = '';
let lastSidebarHtml = '';
let lastRadarHtml = '';
let lastQuoteTrayHtml = '';
let lastDetailHeaderHtml = '';
let lastDetailScrollHtml = '';

// Show a transient message by touching ONLY #toast-slot.
// Never call render() here: a whole-page repaint would wipe the draft / scroll.
function showToast(msg) {
  state.toastText = msg;
  renderToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toastText = '';
    renderToast();
  }, 2600);
}

const QUOTA_WARN_FIVE_PCT = 35;
const QUOTA_WARN_WEEK_PCT = 20;
/** 危急档：低于该值无论 5h/7d 都用红色，提示「随时可能被限流」。 */
const QUOTA_CRITICAL_PCT = 15;

/**
 * 把配额重置时间压成简洁倒计时（`2h15m` / `3d4h`）。
 *
 * 上游 `resetText` 有两种形态：ISO 时间戳（真实 `agy -p /usage` 输出）与
 * 已人读的短文本（`3h` / `4d`，旧快照/测试夹具）。两种都要能吃：
 * ISO 才计算差值；解析不了且不像 `Nh/Nd/NhNm` 的一律返回空串——
 * 宁可少显一个倒计时，也不要把 `2026-12-08T09:57:51Z` 这种长串硬塞进顶栏。
 */
function fmtQuotaCountdown(resetAt, now = Date.now()) {
  const text = String(resetAt || '').trim();
  if (!text) return '';
  const ms = Date.parse(text);
  if (Number.isFinite(ms)) {
    const remain = ms - now;
    if (remain <= 0) return ''; // 已过期：不显示负数倒计时
    const totalMin = Math.floor(remain / 60_000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const minutes = totalMin % 60;
    if (days > 0) return `${days}d${hours}h`;
    if (hours > 0) return `${hours}h${minutes}m`;
    return `${Math.max(1, minutes)}m`;
  }
  // 上游已经是 `3h` / `4d` / `2h15m` 这种短文本时原样复用；长文本视为不可读，不乱显。
  return /^[0-9]{1,3}[dhm]([0-9]{1,3}[hm])?$/i.test(text) ? text.toLowerCase() : '';
}

/** 三档水位：ok（主题绿）→ warn（琥珀）→ crit（红）。阈值与降档判定同源。 */
function quotaLevelOf(pct, warnPct) {
  if (!Number.isFinite(Number(pct))) return 'unknown';
  const value = Number(pct);
  if (value < QUOTA_CRITICAL_PCT) return 'crit';
  if (value < warnPct) return 'warn';
  return 'ok';
}

/** 单池进度条：标签 + 平滑条 + 百分比 + 紧凑重置倒计时。 */
function quotaBarHtml({ label, pct, warnPct, resetAt, title }) {
  const available = Number.isFinite(Number(pct));
  const value = available ? Math.max(0, Math.min(100, Number(pct))) : 0;
  const level = quotaLevelOf(pct, warnPct);
  const countdown = fmtQuotaCountdown(resetAt);
  return `<span class="quota" title="${escHtml(title)}">
        <span class="quota-label">${label}</span>
        <span class="quota-track"><span class="quota-fill ${level}" style="width:${value}%"></span></span>
        <span class="quota-pct ${level}">${available ? `${Math.round(value)}%` : '—'}</span>${
          countdown ? `<span class="quota-reset">${escHtml(countdown)}</span>` : ''
        }
      </span>`;
}

let pollTimer = null;
let pollMode = ''; // '' | 'active' | 'idle'：只有模式变化时才重建定时器
// 双速静默轮询：有会话在跑就快刷，全空闲就慢刷，页面隐藏则完全停表。
const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 10000;
const FOCUS_REFRESH_COOLDOWN_MS = 3000;
let lastResumeRefreshAt = 0;
let metricsGeneration = 0;
let pendingQuota = null;
let pendingStats = null;
let statsFetchedAt = 0;
let quotaAttemptedAt = 0;
const STATS_TTL_MS = 60_000;
const QUOTA_TTL_MS = 30_000;
let deferredBootStarted = false;
const DEFERRED_BOOT_DELAY_MS = 120;

function clearMetrics() {
  metricsGeneration++;
  pendingQuota = pendingStats = null;
  state.quota = state.stats = null;
  statsFetchedAt = 0;
  quotaAttemptedAt = 0;
}

async function readMetric(name, args, field, generation) {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    const sc = res?.structuredContent;
    if (generation !== metricsGeneration || !settings.metrics || res?.isError ||
        !sc || typeof sc !== 'object' || sc.ok === false) return;
    state[field] = sc;
    if (field === 'stats') statsFetchedAt = Date.now();
    renderTopbar();
  } catch {
    // 查询失败不影响面板，也不缓存失败结果。
  }
}

function refreshQuota(opts = {}) {
  if (!settings.metrics || !state.caps?.serverTools) return;
  const force = opts?.force === true;
  // A slow usage probe must not suppress statistics retries (or vice versa).
  const generation = metricsGeneration;
  if (!pendingStats && Date.now() - statsFetchedAt >= STATS_TTL_MS) {
    pendingStats = readMetric('cli_app_stats', { window: '24h' }, 'stats', generation)
      .finally(() => { if (generation === metricsGeneration) pendingStats = null; });
  }
  if (pendingQuota) return pendingQuota;
  if (!force && quotaAttemptedAt && Date.now() - quotaAttemptedAt < QUOTA_TTL_MS) return;
  quotaAttemptedAt = Date.now();
  pendingQuota = readMetric('cli_app_usage', {}, 'quota', generation)
    .finally(() => { if (generation === metricsGeneration) pendingQuota = null; });
  return pendingQuota;
}

/**
 * 阶段 3：首屏会话列表落盘后再按需加载配额、桥会话管理器和外派历史。
 * 只在首次调度时执行；页面不可见时复位，等切回后的静默刷新再触发。
 */
function scheduleDeferredBoot() {
  if (deferredBootStarted) return;
  deferredBootStarted = true;
  const run = () => {
    if (document.hidden) {
      deferredBootStarted = false;
      return;
    }
    void refreshQuota();
    maybeRefreshSessionManager();
  };
  const schedule = () => {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, DEFERRED_BOOT_DELAY_MS);
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(schedule);
  } else {
    setTimeout(schedule, 0);
  }
}

function hasRunningSession() {
  if (state.selectedSession?.running) return true;
  if (!Array.isArray(state.sessions)) return false;
  // hasLock 也算活跃：CLI 会话持有 presence 锁时正在跑，列表里的 running 标记可能还没跟上。
  return state.sessions.some((item) => item && (item.running || Boolean(item.hasLock)));
}

// 双速轮询：有会话在跑走 2s，全空闲走 10s，页面隐藏则完全停表（后台空转没有收益）。
function updatePolling() {
  if (!settings.automatic || document.hidden) {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollMode = '';
    return;
  }
  const nextMode = hasRunningSession() ? 'active' : 'idle';
  // 间隔没变就不重建：重建会把计时清零，长间隔下反而永远等不到下一跳。
  if (pollTimer && pollMode === nextMode) return;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  pollMode = nextMode;
  pollTimer = setInterval(
    () => {
      void pollTick();
    },
    nextMode === 'active' ? POLL_ACTIVE_MS : POLL_IDLE_MS,
  );
}

let polling = false;
async function pollTick() {
  if (polling) return;
  polling = true;
  try {
    if (!settings.automatic || document.hidden) return;
    const selected = state.selectedId;
    // 额度授权可能迟迟不返回，列表不应被阻塞。
    void refreshQuota();
    await refreshList({ silent: true });
    if (settings.automatic && !document.hidden && selected && selected === state.selectedId &&
        !state.creatingNew && hasRunningSession()) {
      await openSession(state.selectedId, { silent: true });
    }
  } finally {
    polling = false;
    updatePolling();
  }
}

/**
 * 切回窗口/标签页时立即补一次静默刷新。
 *
 * 空闲态间隔长达 10s，不补这一次用户会看到「切回来还是旧数据」；外部新开的会话
 * 也正是在这个时机才被发现。3s 冷却避免 focus 与 visibilitychange 连发双请求。
 */
function refreshOnResume() {
  if (!settings.automatic || document.hidden) return;
  const now = Date.now();
  if (now - lastResumeRefreshAt < FOCUS_REFRESH_COOLDOWN_MS) return;
  lastResumeRefreshAt = now;
  void refreshQuota();
  void refreshList({ silent: true });
}

function modelOptionsSignature(options) {
  return (Array.isArray(options) ? options : [])
    .map((o) => `${o?.value ?? ''}\u0001${o?.label ?? ''}`)
    .join('\u0002');
}

// Adopt the authoritative model list coming from server structuredContent.
function adoptModelOptions(options) {
  if (!Array.isArray(options) || options.length === 0) return false;
  const clean = options
    .filter((o) => o && typeof o === 'object')
    .map((o) => ({ value: String(o.value ?? ''), label: String(o.label ?? o.value ?? '') }));
  if (clean.length === 0) return false;
  if (modelOptionsSignature(clean) === modelOptionsSignature(state.modelOptions)) return false;
  state.modelOptions = clean;
  if (!clean.some((o) => o.value === state.selectedModel)) state.selectedModel = '';
  composerSignature = ''; // force Composer rebuild on next render
  return true;
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 二次轻量标签清理：旧缓存里的 userText 可能还带着系统信封，直出前再剥一遍。
function stripUiEnvelopeText(raw) {
  return String(raw ?? '')
    .replace(/The following is a\s*<SYSTEM_MESSAGE>[\s\S]*?pay attention to\./gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, '')
    .replace(
      /<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|EPHEMERAL_MESSAGE)>/gi,
      '',
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 行内 markdown：先整体转义，再插入我们自己的标签，因此不会把正文里的 HTML 当结构渲染。
function inlineMarkdown(s) {
  return escHtml(s)
    .replace(/`([^`]+)`/g, '<code class="md-inline">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function renderMarkdownProse(prose) {
  const lines = String(prose ?? '').split('\n');
  const blocks = [];
  let para = [];
  let list = null;
  const flushPara = () => {
    if (para.length) {
      blocks.push(`<p>${para.map(inlineMarkdown).join('<br>')}</p>`);
      para = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push(`<${list.tag}>${list.items.map((t) => `<li>${inlineMarkdown(t)}</li>`).join('')}</${list.tag}>`);
      list = null;
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      // 页面标题已占 h1/h2，正文标题整体下沉两级，避免层级倒挂。
      const lvl = Math.min(6, heading[1].length + 2);
      blocks.push(`<h${lvl}>${inlineMarkdown(heading[2])}</h${lvl}>`);
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      flushPara();
      if (!list || list.tag !== 'ul') {
        flushList();
        list = { tag: 'ul', items: [] };
      }
      list.items.push(ul[1]);
      continue;
    }
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ol) {
      flushPara();
      if (!list || list.tag !== 'ol') {
        flushList();
        list = { tag: 'ol', items: [] };
      }
      list.items.push(ol[1]);
      continue;
    }
    if (list) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks.join('');
}

// 轻量安全 markdown：只支持围栏代码块 / 行内代码 / 加粗 / 标题 / 列表 / 段落换行。
function renderSimpleMarkdown(raw) {
  const src = String(raw ?? '').replace(/\r\n/g, '\n');
  if (!src.trim()) return '';
  const fenceRe = /```([^\n`]*)\n?([\s\S]*?)```/g;
  let html = '';
  let last = 0;
  let m;
  while ((m = fenceRe.exec(src)) !== null) {
    html += renderMarkdownProse(src.slice(last, m.index));
    html += `<pre class="md-code"><code>${escHtml(m[2].replace(/\n$/, ''))}</code></pre>`;
    last = m.index + m[0].length;
  }
  const tail = src.slice(last);
  const openFence = tail.indexOf('```');
  if (openFence >= 0) {
    // 未闭合围栏：剩下的整段当代码，避免正文里漏出反引号。
    html += renderMarkdownProse(tail.slice(0, openFence));
    html += `<pre class="md-code"><code>${escHtml(tail.slice(openFence + 3).replace(/^[^\n]*\n/, ''))}</code></pre>`;
  } else {
    html += renderMarkdownProse(tail);
  }
  return html;
}

const DSH_OFFLOAD_HINT_RE = /dsh_create_session|dsh_exec|dsh_wait|dsh_send_message/;

function shortToolName(name) {
  const raw = String(name || 'tool');
  const tail = raw.split('/').pop();
  return tail || raw;
}

function formatToolBreakdown(toolCalls) {
  const order = [];
  const counts = new Map();
  for (const tc of Array.isArray(toolCalls) ? toolCalls : []) {
    const name = shortToolName((tc && (tc.displayName || tc.name)) || 'tool');
    if (!counts.has(name)) {
      counts.set(name, 0);
      order.push(name);
    }
    counts.set(name, counts.get(name) + 1);
  }
  return order.map((n) => `${escHtml(n)} ×${counts.get(n)}`).join(', ');
}

function shortText(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return String(iso);
  }
}

function canQuoteContext() {
  return Boolean(state.caps?.updateModelContext);
}

function canSendHostMessage() {
  return Boolean(state.caps?.message);
}

async function syncHostQuotes() {
  if (!canQuoteContext()) return;
  if (state.quotes.length === 0) {
    await app.updateModelContext({ content: [] });
    return;
  }
  const combinedText = state.quotes.map((q) => q.markdown).join('\n\n---\n\n');
  const seen = new Set();
  const resourceLinks = [];
  for (const q of state.quotes) {
    if (q.resourceUri && !seen.has(q.resourceUri)) {
      seen.add(q.resourceUri);
      resourceLinks.push({
        type: 'resource_link',
        uri: q.resourceUri,
        name: q.resourceName || q.resourceUri,
        mimeType: 'text/markdown',
        description: q.description || 'Antigravity CLI 会话完整记录',
      });
    }
  }
  await app.updateModelContext({
    content: [{ type: 'text', text: combinedText }, ...resourceLinks],
  });
}

async function addQuote(quoteItem) {
  const idx = state.quotes.findIndex((q) => q.id === quoteItem.id);
  if (idx >= 0) {
    state.quotes[idx] = quoteItem;
  } else {
    state.quotes.push(quoteItem);
  }

  if (canQuoteContext()) {
    try {
      await syncHostQuotes();
      showToast('已挂载 @[Quote] 到当前对话上下文（下次发消息自动携带）');
    } catch (e) {
      showToast(`挂载失败: ${e?.message || e}`);
    }
  } else {
    try {
      await navigator.clipboard.writeText(quoteItem.markdown);
      showToast('当前为全局独立视图，已复制 @[Quote] 引用文本到剪贴板');
    } catch {
      showToast('已加入下方引用槽，可点击“引用并新建桌面对话”');
    }
  }
  render();
}

async function removeQuote(id) {
  state.quotes = state.quotes.filter((q) => q.id !== id);
  if (canQuoteContext()) {
    await syncHostQuotes().catch(() => {});
  }
  render();
}

async function clearQuotes() {
  state.quotes = [];
  if (canQuoteContext()) {
    await syncHostQuotes().catch(() => {});
    showToast('已清空挂载的 CLI 引用');
  }
  render();
}

async function sendQuotedMessage(newConversation = false) {
  if (!canSendHostMessage() || state.quotes.length === 0) return;
  const combined = state.quotes.map((q) => q.markdown).join('\n\n---\n\n');
  const promptText = newConversation
    ? `请结合以下引用的 Antigravity CLI 会话内容继续处理：\n\n${combined}`
    : canQuoteContext()
      ? '请结合我刚引用的 @[Quote] CLI 会话上下文回答或继续处理。'
      : `请结合以下引用的 Antigravity CLI 会话内容继续处理：\n\n${combined}`;
  try {
    const req = {
      role: 'user',
      content: [{ type: 'text', text: promptText }],
      ...(newConversation
        ? { _meta: { 'com.google.antigravity/message': { target: 'new' } } }
        : {}),
    };
    const res = await app.sendMessage(req);
    if (res?.isError) {
      showToast('宿主拒绝发送消息');
    } else {
      showToast(newConversation ? '已携带引用新建桌面 GUI 对话' : '已将引用发送到当前对话');
    }
  } catch (e) {
    showToast(`发送失败: ${e?.message || e}`);
  }
}

let listRequest = 0;
let detailRequest = 0;
const listInFlight = new Map();
function refreshList(opts = {}) {
  if (!state.caps?.serverTools) {
    // 宿主未提供工具能力时无法发起列表请求：直接结束 loading，按已知会话渲染。
    if (!state.listLoaded) {
      state.listLoaded = true;
      render();
    }
    return Promise.resolve();
  }
  if (opts.invalidate) listInFlight.clear();
  const args = {
    query: String(state.query || '').trim(),
    ...(state.groupBy === 'task' ? { limit: 100, byTask: true } : { limit: 40 }),
    ...(!state.listLoaded || opts.quick ? { quick: true } : {}),
  };
  const key = JSON.stringify(args);
  const existing = listInFlight.get(key);
  if (existing) {
    // A → B → A should display the first A response if it is still pending.
    existing.request = ++listRequest;
    return existing.promise;
  }
  const silent = Boolean(opts?.silent);
  const pending = { request: ++listRequest };
  if (!silent) {
    state.loadingList = true;
    render();
  }
  const run = async () => {
    try {
      const res = await app.callServerTool({
        name: 'cli_app_list',
        arguments: args,
      });
      const sc = res?.structuredContent;
      if (pending.request === listRequest && sc) {
        state.sessions = sc.sessions || [];
        state.taskNames = sc.taskNames || [];
        if (sc.warmPending) {
          // The visible list is ready. Rejoin the in-flight warm lookup silently.
          queueMicrotask(() => {
            if (pending.request === listRequest && !document.hidden) void refreshList({ silent: true });
          });
        } else {
          state.bridgeOnline = Boolean(sc.bridgeOnline);
          state.warmSessionIds = sc.warmSessionIds || [];
        }
        adoptModelOptions(sc.modelOptions);
      }
    } catch (e) {
      if (pending.request === listRequest) showToast(`刷新列表失败: ${e?.message || e}`);
    } finally {
      if (pending.request === listRequest) {
        state.loadingList = false;
        // 请求结束才允许空态：首屏 loading 与“真的没有会话”严格分开。
        state.listLoaded = true;
        render();
        updatePolling();
        scheduleDeferredBoot();
      }
    }
  };
  pending.promise = Promise.resolve().then(run).finally(() => {
    if (listInFlight.get(key) === pending) listInFlight.delete(key);
  });
  listInFlight.set(key, pending);
  return pending.promise;
}

async function openSession(conversationId, opts = {}) {
  if (!conversationId) return;
  const silent = Boolean(opts?.silent);
  const request = ++detailRequest;
  state.selectedId = conversationId;
  state.creatingNew = false;
  state.narrowView = 'detail';
  if (state.selectedSession?.conversationId === conversationId && !state.caps?.serverTools) {
    render();
    return;
  }
  if (!state.caps?.serverTools) {
    render();
    return;
  }
  // 已经在展示同一会话时，不要闪白成「正在刷新会话...」：直接等新数据覆盖。
  const alreadyShown = Boolean(
    state.selectedSession?.conversationId === conversationId && state.selectedSession?.ok,
  );
  if (!silent && !alreadyShown) {
    state.loadingDetail = true;
    render();
  }
  try {
    const res = await app.callServerTool({
      name: 'cli_app_get',
      arguments: { conversationId },
    });
    if (request === detailRequest && state.selectedId === conversationId && !state.creatingNew &&
        res?.structuredContent?.selectedSession) {
      state.selectedSession = res.structuredContent.selectedSession;
      state.bridgeOnline = Boolean(res.structuredContent.bridgeOnline);
    }
  } catch (e) {
    if (request === detailRequest) showToast(`读取会话失败: ${e?.message || e}`);
  } finally {
    if (request === detailRequest) {
      state.loadingDetail = false;
      render();
      updatePolling();
    }
  }
}

function formatRouteReceipt(result, selected) {
  const receipt = result.routingReceipt || result.routeReceipt || result.modelReceipt || result;
  const requested = receipt.requestedModel || receipt.requested || selected || 'inherit';
  const actual = receipt.confirmedModel || receipt.actualModel || receipt.effectiveModel || receipt.model || result.model;
  const unconfirmed = receipt.modelConfirmationStatus === 'unconfirmed'
    || receipt.confirmation === 'unconfirmed' || receipt.status === 'unconfirmed'
    || receipt.modelConfirmed === false || !actual || ['inherit', 'auto'].includes(actual);
  const parts = [`请求模型 ${requested}`, unconfirmed ? '实际模型未确认' : `实际模型 ${actual}`];
  if (receipt.fallbackFrom) parts.push(`回退自 ${receipt.fallbackFrom}`);
  if (result.via) parts.push(`通道 ${result.via}`);
  return parts.join(' · ');
}

async function submitContinue(prompt, model) {
  const clean = String(prompt || '').trim();
  if (!clean) return;
  state.sending = true;
  render();
  try {
    const targetId = state.creatingNew ? '' : state.selectedId;
    const res = await app.callServerTool({
      name: 'cli_app_continue',
      arguments: {
        ...(targetId ? { conversationId: targetId } : {}),
        prompt: clean,
        ...(model ? { model } : {}),
      },
    });
    const sc = res?.structuredContent || {};
    if (sc.ok) {
      state.lastRoute = { conversationId: sc.conversationId || targetId, text: formatRouteReceipt(sc, model) };
      showToast(`CLI 执行完成 · ${state.lastRoute.text}`);
      state.creatingNew = false;
      // Only a successful submit clears the draft; failures must keep the user's text.
      state.draftPrompt = '';
      const liveInput = document.getElementById('continue-input');
      if (liveInput) liveInput.value = '';
      adoptModelOptions(sc.modelOptions);
      const cid = sc.conversationId || targetId;
      await refreshList();
      if (cid) await openSession(cid);
    } else {
      showToast(`执行失败: ${sc.error || '未知错误'}`);
    }
  } catch (e) {
    showToast(`调用失败: ${e?.message || e}`);
  } finally {
    state.sending = false;
    render();
  }
}

/* ===================== Batch C Wave 1 front-end wiring ===================== */

const HANDOFF_FALLBACK_BILLING_NOTICE =
  '本地零费用整理草稿：仅整理与预览草稿，不自动发送消息；向新会话发送首条消息将开始模型计费。仅传引用不等于自动获得旧会话读取权。';
const HANDOFF_MAX_BRIEF_BYTES = 4096;
const HANDOFF_LOCAL_ONLY_CODE = 'WORKSPACE_METADATA_UNVERIFIED';
const PANEL_LOCAL_SETTING_KEYS = new Set(['automatic', 'metrics', 'groupBy']);
const SETTINGS_TOOL_TIMEOUT_MS = 1200;
let lastManagerSlotHtml = '';

function safeArray(value) {
  return Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined) : [];
}

function sessionKeyOf(session) {
  return String(session?.conversationId || session?.sessionId || session?.id || '').trim();
}

function directoryLabel(pathValue) {
  const text = String(pathValue || '').trim();
  if (text === '') return '';
  const parts = text.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : text;
}

function formatManagerValue(value) {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/* ------------------------- 双向桥会话管理器 ------------------------- */

function deriveWorkspaceGroupsFromSessions(sessions) {
  const buckets = new Map();
  for (const session of safeArray(sessions)) {
    const id = sessionKeyOf(session);
    if (!id) continue;
    const key = String(session.workspaceKey || session.workspaceRoot || session.cwd || `unknown:${id}`);
    if (!buckets.has(key)) {
      buckets.set(key, {
        workspaceRoot: String(session.workspaceRoot || session.cwd || ''),
        workspaceKey: String(session.workspaceKey || key),
        registered: session.registeredWorkspace === true,
        sessionIds: [],
        sessions: [],
      });
    }
    const group = buckets.get(key);
    group.sessionIds.push(id);
    group.sessions.push(session);
  }
  return [...buckets.values()];
}

function normalizeManagerSession(session) {
  if (!session || typeof session !== 'object') return null;
  const id = sessionKeyOf(session);
  if (!id) return null;
  const pref = session.displayPreference && typeof session.displayPreference === 'object'
    ? session.displayPreference
    : {};
  const attention = session.attentionState && typeof session.attentionState === 'object'
    ? session.attentionState
    : {};
  const pinned = pref.pinned === true || session.pinned === true;
  const manualTakeover = pref.manualTakeover === true || session.manualTakeover === true;
  const autoFold = (pref.autoFold === true || session.autoFold === true) && !pinned && !manualTakeover;
  const pendingAsk = attention.pendingAsk === true || session.pendingAsk === true;
  const pendingApproval = attention.pendingApproval === true || session.pendingApproval === true;
  const hiddenByAutoFold = session.hiddenByAutoFold === true
    || (autoFold && !pendingAsk && !pendingApproval);
  return {
    ...session,
    sessionId: id,
    displayPreference: {
      autoFold,
      pinned,
      hostArchived: pref.hostArchived === true || session.hostArchived === true,
      manualTakeover,
    },
    hiddenByAutoFold,
  };
}

function deriveAttentionAlertsFromSessions(sessions) {
  const alerts = [];
  for (const session of safeArray(sessions)) {
    const id = sessionKeyOf(session);
    if (!id) continue;
    const attention = session.attentionState && typeof session.attentionState === 'object'
      ? session.attentionState
      : {};
    if (attention.pendingAsk === true || session.pendingAsk === true) {
      alerts.push({
        sessionId: id,
        actionType: 'ask',
        workspaceRoot: String(session.workspaceRoot || ''),
        pendingId: '',
        targetAnchor: '',
      });
    }
    if (attention.pendingApproval === true || session.pendingApproval === true) {
      alerts.push({
        sessionId: id,
        actionType: 'approval',
        workspaceRoot: String(session.workspaceRoot || ''),
        pendingId: '',
        targetAnchor: '',
      });
    }
  }
  return alerts;
}

function normalizeManagerPayload(payload) {
  if (!payload || typeof payload !== 'object' || payload.isError === true) return null;
  const sc = payload.structuredContent && typeof payload.structuredContent === 'object'
    ? payload.structuredContent
    : payload;
  if (!sc || typeof sc !== 'object' || sc.ok === false) return null;
  const root = sc.manager && typeof sc.manager === 'object'
    ? sc.manager
    : sc.data && typeof sc.data === 'object'
      ? sc.data
      : sc;
  const rawSessions = safeArray(root.sessions || sc.sessions);
  const rawGroups = safeArray(root.workspaceGroups || root.groups || sc.workspaceGroups);
  const rawAlerts = safeArray(root.attentionAlerts || root.alerts || sc.attentionAlerts);
  const rawHistory = safeArray(
    root.dispatchHistory || root.dispatches || sc.dispatchHistory || sc.dispatches,
  );
  const recognized = Array.isArray(root.sessions)
    || Array.isArray(root.workspaceGroups)
    || Array.isArray(root.attentionAlerts)
    || Array.isArray(root.dispatchHistory)
    || Array.isArray(sc.sessions)
    || Array.isArray(sc.workspaceGroups)
    || Array.isArray(sc.attentionAlerts)
    || Array.isArray(sc.dispatchHistory);
  if (!recognized) return null;
  const sessions = rawSessions.map(normalizeManagerSession).filter(Boolean);
  const sourceGroups = rawGroups.length > 0 ? rawGroups : deriveWorkspaceGroupsFromSessions(sessions);
  const workspaceGroups = sourceGroups
    .filter((group) => group && typeof group === 'object')
    .map((group) => {
      const groupSessions = safeArray(group.sessions).map(normalizeManagerSession).filter(Boolean);
      const sessionIds = safeArray(group.sessionIds).map(String);
      return {
        ...group,
        sessionIds: sessionIds.length > 0 ? sessionIds : groupSessions.map((item) => item.sessionId),
        sessions: groupSessions,
      };
    });
  return {
    sessions,
    workspaceGroups,
    attentionAlerts: rawAlerts.length > 0 ? rawAlerts : deriveAttentionAlertsFromSessions(sessions),
    dispatchHistory: rawHistory,
  };
}

function applyManagerPayload(data) {
  if (!data || typeof data !== 'object') return false;
  state.managerSessions = safeArray(data.sessions);
  state.workspaceGroups = safeArray(data.workspaceGroups);
  state.attentionAlerts = safeArray(data.attentionAlerts);
  state.dispatchHistory = safeArray(data.dispatchHistory);
  return true;
}

async function refreshSessionManager(opts = {}) {
  if (!state.caps?.serverTools) return false;
  if (state.managerPending) return false;
  if (!opts.force && state.managerSupported === false) return false;
  state.managerPending = true;
  try {
    const args = { action: 'list' };
    if (state.showArchivedBridge) args.includeArchived = true;
    const res = await app.callServerTool({ name: 'dsh_session_manage', arguments: args });
    const data = normalizeManagerPayload(res);
    if (!data) {
      state.managerSupported = false;
      state.managerLoaded = true;
      return false;
    }
    state.managerSupported = true;
    state.managerLoaded = true;
    applyManagerPayload(data);
    return true;
  } catch {
    state.managerSupported = false;
    state.managerLoaded = true;
    return false;
  } finally {
    state.managerPending = false;
    if (state.caps?.serverTools) renderSidebar();
  }
}

function maybeRefreshSessionManager() {
  if (!state.caps?.serverTools) return;
  if (state.managerSupported === false || state.managerLoaded || state.managerPending) return;
  void refreshSessionManager();
}

async function manualRefreshSessionManager() {
  state.managerSupported = null;
  state.managerLoaded = false;
  const ok = await refreshSessionManager({ force: true });
  showToast(ok ? '桥会话管理数据已刷新' : '会话管理器不可用，继续使用基础会话列表');
  return ok;
}

function managerDisplayOf(sessionId) {
  const id = String(sessionId || '');
  const entry = id
    ? safeArray(state.managerSessions).find(
        (item) => item && String(item.sessionId || item.conversationId || item.id || '') === id,
      )
    : null;
  const pref = entry && entry.displayPreference && typeof entry.displayPreference === 'object'
    ? entry.displayPreference
    : {};
  const attention = entry && entry.attentionState && typeof entry.attentionState === 'object'
    ? entry.attentionState
    : {};
  const pinned = pref.pinned === true || entry?.pinned === true;
  const manualTakeover = pref.manualTakeover === true || entry?.manualTakeover === true;
  const pendingAsk = attention.pendingAsk === true || entry?.pendingAsk === true;
  const pendingApproval = attention.pendingApproval === true || entry?.pendingApproval === true;
  const rawFolded = pref.autoFold === true || entry?.autoFold === true;
  return {
    known: Boolean(entry),
    entry,
    pinned,
    manualTakeover,
    folded: !pinned && !manualTakeover && (rawFolded || entry?.hiddenByAutoFold === true)
      && !pendingAsk && !pendingApproval,
    archived: pref.hostArchived === true || entry?.hostArchived === true,
    pendingAsk,
    pendingApproval,
    cwd: String(entry?.cwd || ''),
    workspaceRoot: String(entry?.workspaceRoot || ''),
    workspaceKey: String(entry?.workspaceKey || ''),
  };
}

function managerSessionVisible(sessionId) {
  if (state.showArchivedBridge) return true;
  return !managerDisplayOf(sessionId).archived;
}

function managerGroupForSession(sessionId) {
  const id = String(sessionId || '');
  if (!id) return null;
  for (const group of safeArray(state.workspaceGroups)) {
    if (!group || typeof group !== 'object') continue;
    const ids = [
      ...safeArray(group.sessionIds).map(String),
      ...safeArray(group.sessions).map(sessionKeyOf),
    ];
    if (ids.includes(id)) return group;
  }
  return null;
}

function sessionTitleOf(sessionId) {
  const id = String(sessionId || '');
  if (!id) return '';
  const found = safeArray(state.sessions).find((session) => sessionKeyOf(session) === id);
  return String(found?.title || found?.shortId || id);
}

function applyManagerPreferenceLocally(sessionId, action, next) {
  const entry = safeArray(state.managerSessions).find((item) => item && item.sessionId === sessionId);
  if (!entry) return;
  const pref = { ...(entry.displayPreference || {}) };
  if (action === 'pin') {
    pref.pinned = Boolean(next);
    if (next) pref.autoFold = false;
  } else if (action === 'fold') {
    pref.autoFold = Boolean(next) && pref.pinned !== true && pref.manualTakeover !== true;
  } else if (action === 'archive') {
    pref.hostArchived = Boolean(next);
  }
  entry.displayPreference = pref;
  const attention = entry.attentionState || {};
  entry.hiddenByAutoFold = pref.autoFold === true
    && pref.pinned !== true
    && pref.manualTakeover !== true
    && attention.pendingAsk !== true
    && attention.pendingApproval !== true;
}

function buildSessionManagerAction(action, sessionId, next) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  if (action === 'pin') return { action: 'pin', sessionId: id, pinned: Boolean(next) };
  if (action === 'fold') return { action: 'fold', sessionId: id, folded: Boolean(next) };
  if (action === 'archive') return { action: 'archive', sessionId: id, archived: Boolean(next) };
  return null;
}

async function updateSessionManagerPreference(action, sessionId, next) {
  if (state.managerSupported !== true) return false;
  const args = buildSessionManagerAction(action, sessionId, next);
  if (!args) return false;
  try {
    const res = await app.callServerTool({ name: 'dsh_session_manage', arguments: args });
    if (res?.isError === true) throw new Error('会话管理接口不可用');
    const sc = res?.structuredContent;
    if (sc && typeof sc === 'object' && sc.ok === false) {
      throw new Error(sc.error || sc.code || '服务端拒绝该操作');
    }
    applyManagerPreferenceLocally(String(sessionId), action, next);
    const data = normalizeManagerPayload(sc);
    if (data) applyManagerPayload(data);
    const label = action === 'pin'
      ? (next ? '已固定会话（Pin）' : '已取消固定')
      : action === 'fold'
        ? (next ? '已从桥列表折叠（Fold）' : '已取消折叠')
        : (next ? '已宿主归档（Archived）' : '已取消归档');
    showToast(label);
    return true;
  } catch (e) {
    showToast(`会话操作失败: ${e?.message || e}`);
    return false;
  } finally {
    renderSidebar();
  }
}

function renderAttentionAlertsHtml() {
  const alerts = safeArray(state.attentionAlerts);
  if (alerts.length === 0) return '';
  const rows = alerts.map((alert) => {
    const sessionId = String(alert?.sessionId || alert?.session?.sessionId || '');
    const actionType = String(alert?.actionType || alert?.type || '').toLowerCase();
    const kind = actionType === 'approval' ? '待审批' : actionType === 'ask' ? '待回答' : '待处理';
    const title = sessionTitleOf(sessionId) || sessionId || '未知会话';
    const workspace = String(alert?.workspaceRoot || '').trim();
    return `<button type="button" class="attention-alert ${escHtml(actionType || 'unknown')}" data-attention-session="${escHtml(sessionId)}" data-attention-type="${escHtml(actionType)}" title="点击直达对应会话">
      <span class="attention-kind">${escHtml(kind)}</span>
      <span class="attention-title">${escHtml(title)}</span>
      ${workspace ? `<span class="attention-workspace">${escHtml(workspace)}</span>` : ''}
    </button>`;
  }).join('');
  return `<div class="attention-alerts" data-attention-alerts role="region" aria-label="待处理注意提醒">
    <div class="attention-alerts-head"><strong>待处理注意</strong><span class="attention-count">${alerts.length}</span></div>
    <div class="attention-alerts-list">${rows}</div>
  </div>`;
}

function formatDispatchResultRef(job) {
  const ref = job?.resultRef;
  if (typeof ref === 'string' && ref.trim() !== '') return ref.trim();
  if (ref && typeof ref === 'object') {
    const value = ref.resultPath || ref.path || ref.resultId || ref.jobId || ref.id;
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  if (typeof job?.resultPath === 'string' && job.resultPath.trim() !== '') return job.resultPath.trim();
  return '—';
}

const DISPATCH_HISTORY_PAGE_SIZE = 20;

function dispatchHistoryPageSize() {
  return DISPATCH_HISTORY_PAGE_SIZE;
}

function dispatchHistoryHtml() {
  const jobs = safeArray(state.dispatchHistory);
  const pageSize = dispatchHistoryPageSize();
  const visible = Math.max(
    pageSize,
    Number.isFinite(Number(state.dispatchHistoryVisible))
      ? Math.trunc(Number(state.dispatchHistoryVisible))
      : pageSize,
  );
  const shown = jobs.slice(0, visible);
  const rows = shown.map((job) => {
    const taskId = String(job?.taskId || job?.jobId || job?.id || '—');
    const status = String(job?.status || 'unknown');
    const progress = formatManagerValue(job?.progress);
    const resultRef = formatDispatchResultRef(job);
    const source = String(
      job?.callerSessionId || job?.sourceSessionId || job?.originSessionId || job?.ownerSessionId || '—',
    );
    return `<li class="dispatch-item" data-dispatch-job="${escHtml(taskId)}">
      <div class="dispatch-row">
        <span class="dispatch-id" data-dispatch-task-id>${escHtml(taskId)}</span>
        <span class="badge dispatch-status" data-dispatch-status>${escHtml(status)}</span>
        <span class="dispatch-progress" data-dispatch-progress>${escHtml(progress)}</span>
      </div>
      <div class="dispatch-meta">
        <span>结果引用: <code data-dispatch-result>${escHtml(resultRef)}</code></span>
        <span>原会话: <code data-dispatch-source>${escHtml(source)}</code></span>
      </div>
    </li>`;
  }).join('');
  const remaining = jobs.length - shown.length;
  const more = remaining > 0
    ? `<button type="button" class="btn btn-sm dispatch-load-more" data-dispatch-more>加载更多（剩余 ${remaining} 条）</button>`
    : '';
  const body = jobs.length > 0
    ? `<ul class="dispatch-list">${rows}</ul>${more}`
    : '<p class="dispatch-empty">暂无外派任务历史</p>';
  return `<details class="dispatch-history" data-dispatch-history>
    <summary>外派任务历史 <span data-dispatch-count="${jobs.length}">${jobs.length}</span></summary>
    ${body}
  </details>`;
}

function sessionManagerActionsHtml(session) {
  if (state.managerSupported !== true) return '';
  const sessionId = sessionKeyOf(session);
  if (!sessionId) return '';
  const display = managerDisplayOf(sessionId);
  const foldDisabled = display.pinned ? ' disabled title="已固定，先取消固定再折叠（Fold）"' : '';
  return `<div class="session-card-actions" data-manager-actions="${escHtml(sessionId)}">
    <button type="button" class="btn btn-sm${display.pinned ? ' active' : ''}" data-manager-action="pin" data-manager-session="${escHtml(sessionId)}" data-manager-next="${display.pinned ? 'false' : 'true'}" title="${display.pinned ? '取消固定（Unpin）' : '固定（Pin）'}">${display.pinned ? '取消固定' : '固定'}</button>
    <button type="button" class="btn btn-sm${display.folded ? ' active' : ''}" data-manager-action="fold" data-manager-session="${escHtml(sessionId)}" data-manager-next="${display.folded ? 'false' : 'true'}" title="${display.folded ? '取消折叠（Unfold）' : '从桥列表折叠（Fold）'}"${foldDisabled}>${display.folded ? '取消折叠' : '折叠'}</button>
    <button type="button" class="btn btn-sm${display.archived ? ' active' : ''}" data-manager-action="archive" data-manager-session="${escHtml(sessionId)}" data-manager-next="${display.archived ? 'false' : 'true'}" title="${display.archived ? '取消归档（Unarchive）' : '宿主归档（Archived）'}">${display.archived ? '取消归档' : '归档'}</button>
  </div>`;
}

function renderManagerSlotHtml() {
  const supported = state.managerSupported === true;
  const alerts = renderAttentionAlertsHtml();
  const toolbar = supported
    ? `<div class="manager-toolbar" data-manager-toolbar>
        <label class="manager-archived-toggle" title="显示/隐藏已归档桥会话">
          <input type="checkbox" data-toggle-archived${state.showArchivedBridge ? ' checked' : ''}/> 显示已归档桥会话
        </label>
        <button type="button" class="btn btn-sm" data-manager-refresh title="重新拉取双向桥会话管理数据">刷新桥管理</button>
        <span class="manager-summary" data-manager-summary>工作区 ${safeArray(state.workspaceGroups).length} · 会话 ${safeArray(state.managerSessions).length}</span>
      </div>`
    : '';
  return `${alerts}${toolbar}${supported ? dispatchHistoryHtml() : ''}`;
}

// Fetch native DSH state only when requested. The CLI startup path is independent.
function openDshSessions() {
  if (document.getElementById('dsh-session-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'dsh-sessions';
  dialog.id = 'dsh-session-dialog';
  dialog.setAttribute('aria-labelledby', 'dsh-session-title');
  dialog.innerHTML = `<header><h2 id="dsh-session-title">DSH 会话</h2>
      <button class="btn btn-sm" data-archive-settings>整理设置</button>
      <button class="btn btn-sm" data-refresh>刷新</button><button class="btn btn-sm" data-close>关闭</button></header>
    <div class="dsh-tools">
      <input type="search" class="search-input" aria-label="查找 DSH 会话" placeholder="搜索任务、标题、工作区或会话 ID" />
      <div class="dsh-tabs" role="group" aria-label="会话分类"></div>
    </div>
    <div class="dsh-notice" role="status" aria-live="polite"></div>
    <div class="dsh-results"></div>
    <footer>归档只收起会话，仍可按 ID 查阅。切到“按任务”可以一起查看已归档的接续记录。</footer>`;
  document.body.append(dialog);
  const query = dialog.querySelector('input');
  const notice = dialog.querySelector('.dsh-notice');
  const results = dialog.querySelector('.dsh-results');
  const tabs = dialog.querySelector('.dsh-tabs');
  const refresh = dialog.querySelector('[data-refresh]');
  let rows = [];
  let available = false;
  let active = 'current';
  let pending = false;
  const collapsed = new Set();
  const groups = [
    ['current', '当前', row => !row.archived && row.status !== 'kept'],
    ['kept', '已保留', row => !row.archived && row.status === 'kept'],
    ['archived', '已归档', row => row.archived],
    ['task', '按任务', () => true],
  ];

  function draw() {
    const needle = query.value.trim().toLowerCase();
    const series = taskGroups(rows, { native: true, parents: state.sessions });
    const filtered = series.flatMap(group => group.sessions.filter(row =>
      [row.title, row.workspaceRoot, row.sessionId, row.label, group.label]
        .some(value => String(value || '').toLowerCase().includes(needle))));
    tabs.innerHTML = groups.map(([id, label, matches]) =>
      `<button data-tab="${id}" aria-pressed="${id === active}">${label} <span>${filtered.filter(matches).length}</span></button>`
    ).join('');
    const matches = groups.find(([id]) => id === active)[2];
    const visible = new Set(filtered.filter(matches));
    const card = row => {
      const id = escHtml(row.sessionId);
      const at = row.updatedAt ? new Date(row.updatedAt).toLocaleDateString() : '';
      const button = (action, title) => `<button class="btn btn-sm" data-action="${action}"${pending ? ' disabled' : ''}>${title}</button>`;
      return `<article data-id="${id}">
        <div class="dsh-row-top"><strong>${escHtml(row.title || row.sessionId)}</strong>
          <span class="dsh-state" data-state="${escHtml(row.status)}">${escHtml(row.label)}</span></div>
        <div class="dsh-path" title="${escHtml(row.workspaceRoot)}">${escHtml(row.workspaceRoot)}</div>
        <div class="dsh-row-bottom"><span>${escHtml(at)} · 自动归档${row.automatic ? '开' : '关'}</span>
          ${row.historical ? '' : button('task', '归组')}
          ${button('copy', '复制 ID')}
          ${!available || row.archived || row.pinned ? '' : row.keep ? button('dshRelease', '取消保留') :
            row.status === 'kept' ? '' : button('dshKeep', '保留')}
          ${available && row.canArchive ? button('dshArchive', '归档') : ''}
          ${available && row.canRestore ? button('dshRestore', '恢复') : ''}
        </div>
      </article>`;
    };
    const items = series.map(group => {
      const shown = group.sessions.filter(row => visible.has(row));
      if (!shown.length) return '';
      const cards = shown.map(card).join('');
      if (group.key === 'task:other' && active !== 'task') return cards;
      const running = shown.filter(row => row.status === 'running').length;
      const waiting = shown.filter(row => row.status === 'waiting').length;
      const status = [running && running + ' 进行中', waiting && waiting + ' 待回复'].filter(Boolean).join(' · ');
      return `<details class="dsh-task" data-key="${escHtml(group.key)}"${collapsed.has(group.key) && !needle ? '' : ' open'}>
        <summary>${escHtml(group.label)} <small>${shown.length} 条${status ? ' · ' + status : ''}</small></summary>${cards}</details>`;
    }).join('');
    results.innerHTML = items || (pending ? '' :
      `<p class="empty-state">${needle ? '没有匹配的会话' : '此分类暂无会话'}</p>`);
  }

  async function call(action, sessionId) {
    const response = await app.callServerTool({
      name: 'dsh_session_manage', arguments: { action, ...(sessionId ? { sessionId } : {}) },
    });
    const data = response?.structuredContent;
    if (!data || response?.isError || data.ok === false) {
      throw new Error(data?.error || data?.message || '无法管理 DSH 会话，请检查桥连接和权限。');
    }
    return data;
  }
  async function load(action, id) {
    if (pending) return;
    pending = true;
    refresh.disabled = true;
    notice.textContent = action ? '正在更新会话…' : '正在读取 DSH 会话…';
    draw();
    try {
      const result = action ? await call(action, id) : null;
      if (!dialog.open) return;
      const data = await call('dshList');
      if (!Array.isArray(data.sessions) || typeof data.available !== 'boolean') throw new Error('请同步更新 DSH 桥插件。');
      if (!dialog.open) return;
      available = data.available;
      rows = data.sessions;
      const messages = { dshArchive: '已归档，可在已归档分类恢复。', dshRestore: '已恢复，默认保留。', dshKeep: '已保留。', dshRelease: '已取消保留。' };
      notice.textContent = !available ? '宿主未提供可验证的归档能力，当前只读。' :
        result?.persisted === false ? '宿主状态已更新，本地记录保存失败。' : messages[action] || '';
    } catch (error) {
      notice.textContent = String(error?.message || error);
    } finally {
      pending = false;
      refresh.disabled = false;
      if (dialog.open) draw();
    }
  }

  query.addEventListener('input', draw);
  results.addEventListener('toggle', event => {
    const key = event.target.dataset.key;
    if (!key || query.value.trim() || !results.contains(event.target)) return;
    if (event.target.open) collapsed.delete(key);
    else collapsed.add(key);
  }, true);
  dialog.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-close')) return dialog.close();
    if (button.hasAttribute('data-refresh')) return load();
    if (button.hasAttribute('data-archive-settings')) {
      const roots = new Set(rows.map(row => row.workspaceRoot));
      return openArchiveSettings(document, app, {
        preferred: roots.size === 1 ? rows[0].workspaceRoot : '',
        onChange: () => { if (dialog.open) void load(); },
      });
    }
    if (button.dataset.tab) {
      active = button.dataset.tab;
      results.scrollTop = 0;
      return draw();
    }
    const id = button.closest('article')?.dataset.id;
    if (!id) return;
    if (button.dataset.action === 'task') {
      const item = rows.find(row => row.sessionId === id);
      return openTaskPicker(document, app, {
        native: true, item,
        rows: rows.filter(row => !row.historical && row.workspaceRoot === item?.workspaceRoot),
        onChange: () => { if (dialog.open) { active = 'task'; void load(); } },
      });
    }
    if (button.dataset.action === 'copy') {
      try { await navigator.clipboard.writeText(id); notice.textContent = '已复制会话 ID。'; }
      catch { notice.textContent = id; }
    } else await load(button.dataset.action, id);
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.showModal();
  void load();
}

function renderSessionManagerSlot() {
  const slot = document.getElementById('session-manager-slot');
  if (!slot) return;
  const html = renderManagerSlotHtml();
  if (html === lastManagerSlotHtml) return;
  lastManagerSlotHtml = html;
  slot.innerHTML = html;
}

/* --------------------------- 统一设置页接线 --------------------------- */

async function callSettingsTool(args, timeoutMs = SETTINGS_TOOL_TIMEOUT_MS) {
  if (!state.caps?.serverTools && state.connecting) await state.connecting;
  if (!state.caps?.serverTools) return null;
  let timer = null;
  try {
    const request = Promise.resolve(app.callServerTool({ name: 'dsh_settings', arguments: args }));
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const res = await Promise.race([request, timeout]);
    if (!res || res.isError === true) return null;
    const sc = res.structuredContent && typeof res.structuredContent === 'object'
      ? res.structuredContent
      : res;
    if (!sc || typeof sc !== 'object' || sc.ok === false) return null;
    return sc;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function settingsViewFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const sc = payload.structuredContent && typeof payload.structuredContent === 'object'
    ? payload.structuredContent
    : payload;
  if (!sc || typeof sc !== 'object' || sc.ok === false) return null;
  const candidates = [sc.view, sc.unified, sc.settingsView, sc.data?.view, sc.data, sc];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (!Array.isArray(candidate.groups) && !Array.isArray(candidate.fields)) continue;
    if (!Number.isInteger(candidate.revision) && Number.isInteger(sc.revision)) {
      candidate.revision = sc.revision;
    }
    if (!candidate.overrides && sc.overrides && typeof sc.overrides === 'object') {
      candidate.overrides = sc.overrides;
    }
    if (!candidate.overrides && sc.document && typeof sc.document.overrides === 'object') {
      candidate.overrides = sc.document.overrides;
    }
    return candidate;
  }
  return null;
}

function previewFromSettingsPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const sc = payload.structuredContent && typeof payload.structuredContent === 'object'
    ? payload.structuredContent
    : payload;
  if (!sc || typeof sc !== 'object' || sc.ok === false) return null;
  const candidates = [sc.preview, sc.result, sc.previewView, sc.view?.preview, sc];
  for (const preview of candidates) {
    if (!preview || typeof preview !== 'object') continue;
    if (preview.fromPreset || preview.toPreset || Array.isArray(preview.willChange)) return preview;
  }
  return null;
}

async function fetchUnifiedSettingsPreview(view, nextPreset) {
  const sc = await callSettingsTool({ action: 'preview', nextPreset });
  const fromServer = previewFromSettingsPayload(sc);
  if (fromServer) return fromServer;
  return view?.presets?.previews?.[nextPreset] || null;
}

function findUnifiedField(view, fieldKey) {
  const key = String(fieldKey || '');
  if (!key || !view) return null;
  for (const field of safeArray(view.fields)) {
    if (field && field.key === key) return field;
  }
  for (const group of safeArray(view.groups)) {
    for (const field of safeArray(group?.fields)) {
      if (field && field.key === key) return field;
    }
  }
  return null;
}

function buildUnifiedSettingsPatch(view, meta) {
  if (!view || typeof view !== 'object') return null;
  const unifiedMeta = meta && typeof meta === 'object' && meta.unified ? meta.unified : {};
  const actions = Array.isArray(unifiedMeta.actions) ? unifiedMeta.actions : [];
  const currentPreset = String(view.currentPreset || view.presets?.current || 'balanced');
  const preset = typeof unifiedMeta.preset === 'string' && unifiedMeta.preset !== ''
    ? unifiedMeta.preset
    : currentPreset;
  const currentPinned = safeArray(view.pinnedKeys).map(String);
  let pinnedKeys = currentPinned.slice();
  const fieldActions = [];
  for (const action of actions) {
    const type = action?.type === 'pin' || action?.type === 'restore' ? action.type : '';
    const key = String(action?.key || '').trim();
    if (!type || !key || PANEL_LOCAL_SETTING_KEYS.has(key)) continue;
    if (type === 'pin') {
      const field = findUnifiedField(view, key);
      const value = field && field.savedValue !== undefined ? field.savedValue : field?.effectiveValue;
      fieldActions.push(value === undefined ? { type, key } : { type, key, value });
      if (!pinnedKeys.includes(key)) pinnedKeys.push(key);
    } else {
      fieldActions.push({ type, key });
      pinnedKeys = pinnedKeys.filter((item) => item !== key);
    }
  }
  const presetChanged = preset !== currentPreset;
  const usage = {};
  for (const [key, value] of Object.entries(unifiedMeta.usage || {})) {
    if (!/^endpointQuota\.[a-z]+\.(mode|ignoreQuota)$/.test(key)) continue;
    const field = findUnifiedField(view, key);
    if (field && field.source !== 'env' && field.savedValue !== value) usage[key] = value;
  }
  if (!presetChanged && fieldActions.length === 0 && !Object.keys(usage).length) return null;
  const payload = { action: 'patch' };
  if (presetChanged) payload.basePreset = preset;
  if (fieldActions.length > 0) {
    payload.pinnedKeys = pinnedKeys;
    payload.fieldActions = fieldActions;
  }
  if (Object.keys(usage).length) payload.overrides = usage;
  if (Number.isInteger(view.revision)) payload.expectedRevision = view.revision;
  return payload;
}

async function saveUnifiedSettings(payload) {
  if (!payload) return false;
  const sc = await callSettingsTool(payload);
  if (!sc) {
    showToast('共享设置保存失败：服务端暂不支持或写入未成功（本地面板偏好已保存）');
    return false;
  }
  showToast('共享设置已保存');
  state.settingsView = null;
  return true;
}

function attachUnifiedSettingsPreview(dialog, view) {
  if (view?.presets?.usage) return; // The dialog previews combined edits locally.
  if (!dialog || typeof dialog.querySelector !== 'function') return;
  const select = dialog.querySelector('[data-preset-select]');
  const host = dialog.querySelector('[data-preset-preview-host]');
  if (!select || !host) return;
  const original = select.value;
  let sequence = 0;
  select.onchange = async () => {
    const nextPreset = String(select.value || '');
    if (!nextPreset) return;
    const request = ++sequence;
    host.hidden = nextPreset === original;
    host.innerHTML = '<p class="settings-preview-loading" data-preset-preview-loading>正在预览预设变更...</p>';
    const preview = await fetchUnifiedSettingsPreview(view, nextPreset);
    if (request !== sequence || select.value !== nextPreset) return;
    if (preview) {
      host.innerHTML = renderPresetSwitchPreview(preview);
    } else {
      const fallback = view?.presets?.previews?.[nextPreset];
      host.innerHTML = fallback
        ? renderPresetSwitchPreview(fallback)
        : '<p class="settings-preview-unavailable" data-preset-preview-unavailable>预览暂不可用，保存后将按所选预设生效。</p>';
    }
  };
}

async function attachPilotsToSettingsView(view) {
  if (!view || typeof view !== 'object') return view;
  if (view.pilots && typeof view.pilots === 'object' && !Array.isArray(view.pilots)) return view;
  try {
    const res = await app.callServerTool({ name: 'dsh_pilots', arguments: { action: 'status' } });
    if (res?.isError === true) return view;
    const sc = res?.structuredContent;
    if (!sc || typeof sc !== 'object' || sc.ok === false) return view;
    if (sc.pilots && typeof sc.pilots === 'object' && !Array.isArray(sc.pilots)) {
      view.pilots = sc.pilots;
    }
    return view;
  } catch {
    return view;
  }
}

async function openSettingsDialog() {
  if (state.settingsLoading && document.querySelector?.('dialog.bridge-settings[open]')) return;
  state.settingsLoading = true;
  let view = null;
  const apply = (next, meta) => {
    const enableMetrics = !settings.metrics && next.metrics;
    const changeTaskView = (settings.groupBy === 'task') !== (next.groupBy === 'task');
    if (settings.groupBy !== next.groupBy) state.groupBy = next.groupBy;
    settings = next;
    if (!settings.metrics) clearMetrics();
    const saved = saveSettings(window, settings);
    updatePolling();
    render();
    if (changeTaskView) void refreshList({ silent: true, quick: true });
    if (enableMetrics) void refreshQuota();
    if (view && meta && meta.unified) {
      const payload = buildUnifiedSettingsPatch(view, meta);
      if (payload) void saveUnifiedSettings(payload);
    }
    showToast(saved ? '插件设置已保存' : '宿主限制存储，仅本次面板生效');
  };
  // Paint the local controls before either remote request, and only hydrate
  // the shared section. Edits and focus survive a slow or unavailable bridge.
  const panel = openBridgeSettings(document, settings, apply, {
    loading: true, onArchive: () => openArchiveSettings(document, app),
  });
  try {
    const sc = await callSettingsTool({ action: 'get' });
    view = settingsViewFromPayload(sc);
    if (view) view = await attachPilotsToSettingsView(view);
  } catch {
    view = null;
  } finally {
    state.settingsLoading = false;
  }
  state.settingsView = view;
  state.settingsUnifiedSupported = Boolean(view);
  const dialog = panel?.showShared(view);
  if (view && dialog) attachUnifiedSettingsPreview(dialog, view);
}

/* ------------------------- 手动新会话续接草稿 ------------------------- */

function utf8ByteLength(text) {
  const value = String(text ?? '');
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function truncateUtf8(text, maxBytes) {
  const value = String(text ?? '');
  const limit = Math.max(0, Number(maxBytes) || 0);
  if (utf8ByteLength(value) <= limit) return value;
  let bytes = 0;
  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    let char = value[index];
    let size = 3;
    if (code < 0x80) {
      size = 1;
    } else if (code < 0x800) {
      size = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        char = value.slice(index, index + 2);
        size = 4;
      }
    }
    if (bytes + size > limit) break;
    output += char;
    bytes += size;
    if (size === 4) index += 1;
  }
  return output;
}

function deriveHandoffKey(sourceSessionId) {
  const text = String(sourceSessionId || '').trim();
  if (text === '') return '';
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index + 0x85ebca6b), 0xc2b2ae35);
  }
  const a = (first >>> 0).toString(16).padStart(8, '0');
  const b = (second >>> 0).toString(16).padStart(8, '0');
  return `ui-handoff-${a}${b}`;
}

function currentHandoffSourceId() {
  return String(state.selectedSession?.conversationId || state.selectedId || '').trim();
}

function handoffPrepareArgs(sourceSessionId, handoffKey) {
  return { action: 'prepare', sourceSessionId, handoffKey };
}

function handoffContinueArgs(view) {
  const args = {
    action: 'continue',
    sourceSessionId: String(view?.sourceSessionId || ''),
    handoffKey: String(view?.handoffKey || ''),
  };
  if (view?.handoffId) args.handoffId = String(view.handoffId);
  return args;
}

function handoffViewFromResult(result) {
  const sc = result?.structuredContent && typeof result.structuredContent === 'object'
    ? result.structuredContent
    : result;
  if (!sc || typeof sc !== 'object' || sc.isError === true) return null;
  const nested = sc.handoff && typeof sc.handoff === 'object' && !Array.isArray(sc.handoff)
    ? sc.handoff
    : null;
  const detail = nested ? { ...sc, ...nested } : sc;
  /* 顶层兼容旧桥回包；嵌套兼容 { ok, handoff: {...} } 新桥回包。 */
  const briefRaw = sc.handoff?.brief ?? sc.brief ?? sc.draft ?? sc.brief?.brief ?? nested?.draft ?? '';
  if (typeof briefRaw !== 'string' || briefRaw === '') return null;
  const meta = detail.briefMeta && typeof detail.briefMeta === 'object' ? detail.briefMeta : {};
  const serverTruncated = detail.truncated === true || meta.truncated === true;
  const rawOriginal = Number(meta.originalBytes ?? detail.originalBytes);
  const rawFinal = Number(meta.finalBytes ?? detail.finalBytes);
  const originalBytes = Number.isFinite(rawOriginal) && rawOriginal > 0
    ? rawOriginal
    : utf8ByteLength(briefRaw);
  const serverFinalBytes = Number.isFinite(rawFinal) && rawFinal > 0
    ? rawFinal
    : utf8ByteLength(briefRaw);
  let brief = briefRaw;
  let localTruncated = false;
  if (utf8ByteLength(brief) > HANDOFF_MAX_BRIEF_BYTES) {
    brief = truncateUtf8(brief, HANDOFF_MAX_BRIEF_BYTES);
    localTruncated = true;
  }
  const finalBytes = utf8ByteLength(brief);
  const truncated = serverTruncated || localTruncated;
  const code = typeof detail.code === 'string' ? detail.code : '';
  const step = typeof detail.step === 'string' ? detail.step : '';
  const status = typeof detail.status === 'string' ? detail.status : '';
  const localOnly = step === 'draft_local_only'
    || code === HANDOFF_LOCAL_ONLY_CODE
    || detail.workspaceVerification?.ok === false
    || detail.record?.status === 'draft_local_only';
  const truncationNotice = typeof detail.truncationNotice === 'string' && detail.truncationNotice.trim() !== ''
    ? detail.truncationNotice.trim()
    : typeof meta.truncationNotice === 'string' && meta.truncationNotice.trim() !== ''
      ? meta.truncationNotice.trim()
      : truncated
        ? `简报已截断：原始 ${originalBytes} 字节，超过 4KB（${HANDOFF_MAX_BRIEF_BYTES} 字节）上限，当前 ${finalBytes} 字节。未展示内容请回旧会话重新核实。`
        : '';
  const billingNotice = typeof detail.billingNotice === 'string' && detail.billingNotice.trim() !== ''
    ? detail.billingNotice.trim()
    : typeof meta.billingNotice === 'string' && meta.billingNotice.trim() !== ''
      ? meta.billingNotice.trim()
      : HANDOFF_FALLBACK_BILLING_NOTICE;
  const deliveryState = typeof detail.deliveryState === 'string' && detail.deliveryState !== ''
    ? detail.deliveryState
    : 'not_delivered';
  const archiveState = typeof detail.archiveState === 'string' && detail.archiveState !== ''
    ? detail.archiveState
    : 'not_requested';
  return {
    ok: detail.ok !== false,
    code,
    step,
    status,
    handoffId: typeof detail.handoffId === 'string' ? detail.handoffId : '',
    sourceSessionId: String(detail.sourceSessionId || state.selectedId || ''),
    handoffKey: String(detail.handoffKey || ''),
    targetSessionId: typeof detail.targetSessionId === 'string' ? detail.targetSessionId : '',
    brief,
    originalBytes,
    serverFinalBytes,
    finalBytes,
    maxBytes: HANDOFF_MAX_BRIEF_BYTES,
    truncated,
    truncationNotice,
    billingNotice,
    localOnly,
    createAllowed: !localOnly && detail.ok !== false,
    workspaceVerification: detail.workspaceVerification || null,
    unsentDraftPreserved: detail.unsentDraftPreserved === true,
    deliveryMethod: typeof detail.deliveryMethod === 'string' ? detail.deliveryMethod : '',
    deliveryState,
    archiveOldSession: detail.archiveOldSession === true || archiveState === 'pending',
    archiveState,
    oldSessionArchived: detail.oldSessionArchived === true || archiveState === 'archived',
    restoredByUser: detail.restoredByUser === true,
  };
}

function handoffCopyStatusLabel(value) {
  if (value === 'draft_copied') return 'draft_copied（已复制草稿，未发送、未计费）';
  if (value === 'draft_seeded') return 'draft_seeded（已写入目标输入框，未发送）';
  if (value === 'sent') return 'sent（已发送首条消息，开始计费）';
  return 'not_delivered（尚未交付）';
}

function handoffCopyFallbackHtml(view) {
  return `<p class="handoff-copy-fallback-note" data-handoff-copy-fallback-note>剪贴板不可用：已退回只读文本框并全选，请手动复制。</p>
    <textarea class="handoff-copy-fallback-text" data-handoff-fallback readonly rows="8">${escHtml(view.brief)}</textarea>`;
}

function renderHandoffDialogHtml(view) {
  if (!view) return '';
  const archived = view.oldSessionArchived === true || view.archiveState === 'archived';
  const deliveryState = typeof view.deliveryState === 'string' && view.deliveryState !== ''
    ? view.deliveryState
    : 'not_delivered';
  const metaRows = [
    ['来源会话', view.sourceSessionId || '—'],
    ['交接键', view.handoffKey || '—'],
    ['交接 ID', view.handoffId || '—'],
    ['当前状态', view.step || view.status || '—'],
    ['目标会话', view.targetSessionId || '—'],
    ['简报大小', `${view.finalBytes} / ${view.maxBytes} 字节`],
    ['工作区校验', view.localOnly ? '未验证（仅本地草稿）' : '已验证'],
    ['交付状态', deliveryState],
    ['归档状态', view.archiveState || (archived ? 'archived' : 'not_requested')],
  ].map(([label, value]) => `<div><dt>${escHtml(label)}</dt><dd>${escHtml(value)}</dd></div>`).join('');
  const truncationHtml = view.truncated
    ? `<p class="handoff-truncation" data-handoff-truncated="true">${escHtml(view.truncationNotice || '简报超过 4KB，已截断。')}</p>`
    : `<p class="handoff-truncation" data-handoff-truncated="false">简报未截断（${view.finalBytes} / ${view.maxBytes} 字节）。</p>`;
  const localOnlyHtml = view.localOnly
    ? '<p class="handoff-local-only" data-handoff-local-only>工作区元数据未通过验证，只能保留本地草稿，不能创建目标会话。</p>'
    : '';
  const archiveButton = archived
    ? '<button type="button" class="btn" data-handoff-action="unarchive">一键取消归档并返回</button>'
    : '<button type="button" class="btn" data-handoff-action="archive">一键归档</button>';
  return `<small data-handoff-track="a" data-handoff-no-cdp="true">轨道 A · 无 CDP 手动续接面板</small>
    <h2 id="handoff-dialog-title">续接草稿</h2>
    <p class="handoff-billing" data-handoff-billing>${escHtml(view.billingNotice)}</p>
    <p class="handoff-billing-strong" data-billing-notice><strong>本地零费用整理草稿</strong>：仅整理与预览，不自动发送消息；<strong>发送首条消息开始计费</strong>。</p>
    <p class="handoff-copy-status" data-handoff-copy-status="${escHtml(deliveryState)}" data-handoff-status="${escHtml(deliveryState)}">交付状态：${escHtml(handoffCopyStatusLabel(deliveryState))}</p>
    <dl class="handoff-meta">${metaRows}</dl>
    ${localOnlyHtml}
    ${truncationHtml}
    <div class="handoff-brief-wrap">
      <div class="handoff-brief-label">简报预览（≤4KB / ${view.maxBytes} 字节）</div>
      <pre class="handoff-brief" data-handoff-brief>${escHtml(view.brief)}</pre>
    </div>
    <div class="handoff-copy-fallback-host" data-handoff-copy-fallback-host></div>
    <footer class="handoff-actions">
      <button type="button" class="btn" data-handoff-action="copy">复制续接草稿</button>
      ${archiveButton}
      <button type="button" class="btn" data-handoff-action="local">仅保留本地草稿</button>
      <button type="button" class="btn btn-primary" data-handoff-action="create"${view.createAllowed ? '' : ' disabled'}>创建并注入草稿（不发送）</button>
    </footer>`;
}

async function copyHandoffBrief(view, dialog = null) {
  if (!view || typeof view.brief !== 'string' || view.brief === '') {
    showToast('没有可复制的续接简报');
    return false;
  }
  let clipboardOk = false;
  try {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      await nav.clipboard.writeText(view.brief);
      clipboardOk = true;
    }
  } catch {
    clipboardOk = false;
  }
  let fallback = false;
  if (!clipboardOk) {
    fallback = true;
    const host = dialog && typeof dialog.querySelector === 'function'
      ? dialog.querySelector('[data-handoff-copy-fallback-host]')
      : null;
    if (host) host.innerHTML = handoffCopyFallbackHtml(view);
    let textarea = null;
    if (dialog && typeof dialog.querySelector === 'function') {
      textarea = dialog.querySelector('[data-handoff-fallback]');
    }
    if (!textarea && host && typeof host.querySelector === 'function') {
      textarea = host.querySelector('[data-handoff-fallback]');
    }
    if (textarea) {
      try {
        if (typeof textarea.focus === 'function') textarea.focus();
        if (typeof textarea.select === 'function') textarea.select();
        if (typeof textarea.setSelectionRange === 'function') {
          textarea.setSelectionRange(0, String(textarea.value ?? view.brief).length);
        }
      } catch {
        /* 只读文本框选择失败不阻止状态落到 draft_copied */
      }
    }
  }
  view.copyFallback = fallback;
  view.deliveryState = 'draft_copied';
  if (view.status !== 'draft_seeded' && view.status !== 'sent') view.status = 'draft_copied';
  const status = dialog && typeof dialog.querySelector === 'function'
    ? dialog.querySelector('[data-handoff-copy-status]')
    : null;
  if (status) {
    if (typeof status.setAttribute === 'function') {
      status.setAttribute('data-handoff-copy-status', 'draft_copied');
      status.setAttribute('data-handoff-status', 'draft_copied');
    }
    status.textContent = `交付状态：${handoffCopyStatusLabel('draft_copied')}`;
  }
  showToast(clipboardOk
    ? '续接草稿已复制（draft_copied）'
    : '剪贴板不可用，已退回只读文本框并全选（draft_copied）');
  return true;
}

function handoffArchiveArgs(view, archived = true) {
  return {
    action: 'hostArchive',
    sessionId: String(view?.sourceSessionId || '').trim(),
    value: archived !== false,
  };
}

function applyHandoffArchiveState(view, archived) {
  const next = archived === true;
  view.oldSessionArchived = next;
  view.archiveOldSession = next;
  view.archiveState = next ? 'archived' : 'restored';
}

async function updateHandoffArchive(view, dialog, archived = true, options = {}) {
  const args = handoffArchiveArgs(view, archived);
  if (!args.sessionId) {
    showToast('缺少来源会话，无法归档');
    return false;
  }
  if (state.handoffBusy) return false;
  state.handoffBusy = true;
  try {
    const res = await app.callServerTool({ name: 'dsh_session_manage', arguments: args });
    if (res?.isError === true) throw new Error('会话管理接口不可用');
    const sc = res?.structuredContent;
    if (sc && typeof sc === 'object' && sc.ok === false) {
      throw new Error(sc.error || sc.code || '服务端拒绝该操作');
    }
    const pref = sc && typeof sc === 'object' && sc.displayPreference && typeof sc.displayPreference === 'object'
      ? sc.displayPreference
      : null;
    const applied = pref && typeof pref.hostArchived === 'boolean'
      ? pref.hostArchived
      : archived === true;
    applyHandoffArchiveState(view, applied);
    if (dialog) {
      dialog.innerHTML = renderHandoffDialogHtml(view);
      bindHandoffDialogActions(dialog, view);
    }
    if (applied) {
      showToast('已一键归档旧会话（原会话记录保留）');
    } else {
      showToast('已取消归档并返回');
      if (options.closeOnUnarchive !== false && dialog && typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          /* 关闭失败时保留面板 */
        }
      }
      if (typeof render === 'function') render();
    }
    return true;
  } catch (e) {
    showToast(`归档操作失败: ${e?.message || e}`);
    return false;
  } finally {
    state.handoffBusy = false;
  }
}

function bindHandoffDialogActions(dialog, view) {
  if (!dialog || typeof dialog.querySelector !== 'function') return;
  const close = () => {
    try {
      if (typeof dialog.close === 'function') dialog.close();
      else if (typeof dialog.remove === 'function') dialog.remove();
    } catch {
      if (typeof dialog.remove === 'function') dialog.remove();
    }
  };
  const localButton = dialog.querySelector('[data-handoff-action="local"]');
  if (localButton) {
    localButton.addEventListener('click', () => {
      close();
      showToast('已仅保留本地草稿（未创建会话，未计费）');
    });
  }
  const createButton = dialog.querySelector('[data-handoff-action="create"]');
  if (createButton) {
    createButton.addEventListener('click', () => {
      void continueHandoffDraft(view, dialog);
    });
  }
  const copyButton = dialog.querySelector('[data-handoff-action="copy"]');
  if (copyButton) {
    copyButton.addEventListener('click', () => {
      void copyHandoffBrief(view, dialog);
    });
  }
  const archiveButton = dialog.querySelector('[data-handoff-action="archive"]');
  if (archiveButton) {
    archiveButton.addEventListener('click', () => {
      void updateHandoffArchive(view, dialog, true);
    });
  }
  const unarchiveButton = dialog.querySelector('[data-handoff-action="unarchive"]');
  if (unarchiveButton) {
    unarchiveButton.addEventListener('click', () => {
      void updateHandoffArchive(view, dialog, false);
    });
  }
}

function openHandoffPreviewDialog(view) {
  const dialog = document.createElement('dialog');
  dialog.className = 'handoff-dialog';
  dialog.setAttribute('aria-labelledby', 'handoff-dialog-title');
  dialog.onclose = () => dialog.remove();
  dialog.innerHTML = renderHandoffDialogHtml(view);
  bindHandoffDialogActions(dialog, view);
  document.body.append(dialog);
  try {
    dialog.showModal();
  } catch {
    /* 宿主不支持 showModal 时保留已插入的对话框 */
  }
  return dialog;
}

async function continueHandoffDraft(view, dialog) {
  if (!view || !view.createAllowed) {
    showToast('当前工作区未通过验证，只能保留本地草稿');
    return false;
  }
  if (state.handoffBusy) return false;
  state.handoffBusy = true;
  const createButton = typeof dialog?.querySelector === 'function'
    ? dialog.querySelector('[data-handoff-action="create"]')
    : null;
  const localButton = typeof dialog?.querySelector === 'function'
    ? dialog.querySelector('[data-handoff-action="local"]')
    : null;
  if (createButton) {
    createButton.disabled = true;
    createButton.textContent = '正在创建并注入...';
  }
  if (localButton) localButton.disabled = true;
  try {
    const res = await app.callServerTool({
      name: 'dsh_handoff_draft',
      arguments: handoffContinueArgs(view),
    });
    if (res?.isError === true) {
      showToast('创建失败：续接草稿接口不可用');
      return false;
    }
    const sc = res?.structuredContent;
    if (!sc || typeof sc !== 'object' || sc.ok === false) {
      showToast(`创建失败: ${sc?.error || sc?.code || '未知错误'}`);
      return false;
    }
    const targetSessionId = String(sc.targetSessionId || view.targetSessionId || '');
    if (dialog) {
      try {
        dialog.close();
      } catch {
        dialog.remove();
      }
    }
    showToast(targetSessionId ? '已创建目标会话并注入草稿（未发送，未计费）' : '草稿已注入（未发送，未计费）');
    await refreshList();
    if (targetSessionId) await openSession(targetSessionId);
    return true;
  } catch (e) {
    showToast(`创建失败: ${e?.message || e}`);
    return false;
  } finally {
    state.handoffBusy = false;
    if (createButton) {
      createButton.disabled = false;
      createButton.textContent = '创建并注入草稿（不发送）';
    }
    if (localButton) localButton.disabled = false;
  }
}

// A Webview cannot navigate the desktop editor. Offer the identical local
// draft and name the verified target, never claim to have filled its input.
async function newAgyConversation() {
  const source = state.selectedSession;
  const id = source?.conversationId;
  if (!id || state.handoffBusy) return;
  state.handoffBusy = true;
  const button = document.getElementById('btn-quick-handoff');
  if (button) { button.disabled = true; button.textContent = '准备中…'; }
  let result;
  try {
    const res = await app.callServerTool({ name: 'dsh_session_manage',
      arguments: { action: 'createEmpty', sourceConversationId: id, quickHandoff: true } });
    result = res?.structuredContent;
  } catch { /* keep the copy path available offline */ }
  finally {
    state.handoffBusy = false;
    if (button) { button.disabled = false; button.textContent = '换窗续接'; }
  }
  const ok = result?.ok && result.verified && result.targetConversationId && result.targetConversationId !== id;
  const hint = ok ? '同一工作区的新会话已建好。请复制草稿，打开「续接 · ' + id.slice(0, 8) +
    '」并粘贴。新会话 ID 为 ' + result.targetConversationId :
    (result?.error || '无法确认新会话。请先查看 AGY 会话列表，避免重复创建。');
  const dialog = document.createElement('dialog');
  dialog.className = 'handoff-dialog';
  dialog.onclose = () => dialog.remove();
  dialog.innerHTML = `<h2>换窗续接</h2><p>${escHtml(hint)}</p>
    <p>草稿未发送。原会话保留。</p>
    <textarea class="handoff-copy-fallback-text" readonly rows="8"></textarea>
    <footer><button class="btn btn-primary" type="button">复制草稿</button>
    <button class="btn" type="button" data-close>关闭</button></footer>`;
  const box = dialog.querySelector('textarea');
  box.value = handoffBrief(id, source.quoteSummaryMarkdown || source.lastReplyPreview || source.preview);
  const copy = dialog.querySelector('button');
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(box.value); copy.textContent = '已复制'; }
    catch { box.select(); copy.textContent = '已选中，请手动复制'; }
  };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  document.body.append(dialog);
  dialog.showModal();
}

async function openHandoffDraft() {
  if (state.handoffBusy) return;
  const sourceSessionId = currentHandoffSourceId();
  if (!sourceSessionId) {
    showToast('请先选择一个会话再准备续接草稿');
    return;
  }
  const handoffKey = deriveHandoffKey(sourceSessionId);
  if (!handoffKey) return;
  state.handoffBusy = true;
  const button = document.getElementById('btn-handoff-draft');
  if (button) {
    button.disabled = true;
    button.textContent = '准备草稿...';
  }
  try {
    const res = await app.callServerTool({
      name: 'dsh_handoff_draft',
      arguments: handoffPrepareArgs(sourceSessionId, handoffKey),
    });
    if (res?.isError === true) {
      showToast('续接草稿接口不可用或调用失败');
      return;
    }
    const view = handoffViewFromResult(res);
    if (!view) {
      const sc = res?.structuredContent;
      showToast(`续接草稿准备失败: ${sc?.error || sc?.code || '未知错误'}`);
      return;
    }
    if (!view.sourceSessionId) view.sourceSessionId = sourceSessionId;
    if (!view.handoffKey) view.handoffKey = handoffKey;
    openHandoffPreviewDialog(view);
  } catch (e) {
    showToast(`续接草稿准备失败: ${e?.message || e}`);
  } finally {
    state.handoffBusy = false;
    const liveButton = document.getElementById('btn-handoff-draft');
    if (liveButton) {
      liveButton.disabled = false;
      liveButton.textContent = '续接草稿';
    }
  }
}

/* =================== end Batch C Wave 1 front-end wiring ================== */

function quoteSessionSummary(sess) {
  if (!sess) return;
  const md =
    sess.quoteSummaryMarkdown ||
    `### @[Quote] CLI 会话: ${sess.title}\n- conversationId: \`${sess.conversationId}\`\n\n${sess.preview || ''}\n\n${sess.lastReplyPreview || ''}`;
  void addQuote({
    id: `sess:${sess.conversationId}`,
    label: `会话 ${sess.shortId || sess.conversationId.slice(0, 8)}`,
    markdown: md,
    resourceUri: sess.resourceUri || `cli-session://${sess.conversationId}`,
    resourceName: `CLI: ${sess.title || sess.conversationId.slice(0, 8)}`,
    description: `${sess.workspaceName || 'CLI'} · ${sess.model || ''}`.trim(),
  });
}

function quoteTurn(sess, turn) {
  const parts = [
    `### @[Quote] CLI 第 ${turn.index} 轮 (${sess.title || sess.shortId})`,
    `- **conversationId**: \`${sess.conversationId}\``,
    turn.userText ? `\n**提问**：\n${turn.userText.slice(0, 800)}` : null,
    turn.finalText ? `\n**AGY CLI 回复**：\n${turn.finalText.slice(0, 2000)}` : null,
  ].filter(Boolean);
  void addQuote({
    id: `turn:${sess.conversationId}:${turn.index}`,
    label: `${sess.shortId} · 第${turn.index}轮`,
    markdown: parts.join('\n'),
    resourceUri: sess.resourceUri || `cli-session://${sess.conversationId}`,
    resourceName: `CLI: ${sess.title || sess.shortId}`,
    description: `第 ${turn.index} 轮对话`,
  });
}

function renderQuoteTray() {
  if (state.quotes.length === 0) return '';
  const pills = state.quotes
    .map(
      (q) =>
        `<span class="quote-pill"><span>@${escHtml(q.label)}</span><button type="button" data-remove-quote="${escHtml(q.id)}" title="移除">×</button></span>`,
    )
    .join('');
  return `
    <div class="quote-tray">
      <div class="quote-tray-header">
        <span>${canQuoteContext() ? '📎 已挂载到当前对话上下文（下次发送自动携带）' : '📋 已选中的 CLI 引用'}</span>
        <div style="display:flex;gap:6px;">
          ${
            canSendHostMessage()
              ? `<button type="button" class="btn btn-sm btn-primary" id="btn-send-quote">${
                  canQuoteContext() ? '引用并提问' : '引用并新建桌面对话'
                }</button>`
              : ''
          }
          <button type="button" class="btn btn-sm" id="btn-clear-quotes">清空</button>
        </div>
      </div>
      <div class="quote-pills">${pills}</div>
    </div>
  `;
}

/**
 * P-07：会话通道来源徽章。桥端 `channels` 映射由 `agy_run` 审计折算而来（见 bridge-store），
 * 标签只表达「谁在跑、走哪个通道」，不带任何对话内容。
 */
function channelBadgeHtml(s) {
  const channel = s?.channel;
  const label = channel === 'acp' ? 'ACP' : channel === 'cli-bridge' ? 'CLI·桥' : channel === 'cli' ? 'CLI' : '';
  if (!label) return '';
  const title =
    channel === 'acp'
      ? 'DSH 工具调用走 ACP 后台（可跨回合续接）'
      : channel === 'cli-bridge'
        ? 'DSH 工具调用回落 CLI 短进程（无跨回合续接）'
        : 'AGY 面板自己发起的 CLI 会话';
  return `<span class="badge" title="${title}">${label}</span>`;
}

function downgradedBadgeHtml(s) {
  return s?.quotaDowngraded
    ? '<span class="badge warn" title="该会话运行时命中配额保护，Complex/Audit 已自动降档至 Medium">已降档</span>'
    : '';
}

const SOURCE_APP_LABELS = { desktop: 'Desktop', cli: 'CLI', ide: 'IDE' };
const SOURCE_FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'desktop', label: 'Desktop' },
  { value: 'cli', label: 'CLI' },
  { value: 'ide', label: 'IDE' },
];
const TIME_GROUP_ORDER = ['today', 'yesterday', 'week', 'older'];
const TIME_GROUP_LABELS = { today: '今天', yesterday: '昨天', week: '近 7 天', older: '更早' };
/** 按项目分组时默认展开的最近活跃组数：再往后就是「很久没碰」的项目，折叠起来更清爽。 */
const WORKSPACE_DEFAULT_OPEN = 3;

function sourceAppOf(s) {
  const app = String(s?.sourceApp || '');
  return SOURCE_APP_LABELS[app] ? app : '';
}

/** 会话时间戳：优先桥端算好的 updatedAtMs，回落到 ISO 字符串。 */
function sessionTimeMs(s) {
  const ms = Number(s?.updatedAtMs);
  if (Number.isFinite(ms) && ms > 0) return ms;
  const parsed = Date.parse(s?.updatedAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 侧栏紧凑时间：今天只给 HH:mm，非今天给 MM-DD（年份对最近的会话没有信息量）。 */
function compactTimeLabel(s, nowMs = Date.now()) {
  const ms = sessionTimeMs(s);
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  if (ms >= startOfLocalDay(nowMs)) return `${hh}:${mi}`;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function timeGroupKeyOf(ms, nowMs = Date.now()) {
  if (!ms) return 'older';
  const todayStart = startOfLocalDay(nowMs);
  const dayMs = 86_400_000;
  if (ms >= todayStart) return 'today';
  if (ms >= todayStart - dayMs) return 'yesterday';
  if (ms >= todayStart - 7 * dayMs) return 'week';
  return 'older';
}

/** 当前数据里真实存在的来源；决定工具条上要出现哪几个胶囊。 */
function availableSources() {
  const set = new Set();
  for (const s of Array.isArray(state.sessions) ? state.sessions : []) {
    const app = sourceAppOf(s);
    if (app) set.add(app);
  }
  return set;
}

function visibleSessions() {
  const list = Array.isArray(state.sessions) ? state.sessions : [];
  return list.filter((s) => {
    if (state.sourceFilter !== 'all' && sourceAppOf(s) !== state.sourceFilter) return false;
    return managerSessionVisible(sessionKeyOf(s));
  });
}

function sourceBadgeHtml(s) {
  const app = sourceAppOf(s);
  if (!app) return '';
  const label = SOURCE_APP_LABELS[app];
  return `<span class="badge source-${app}" title="来源应用: ${label}">${label}</span>`;
}

function sessionCardHtml(s) {
  const active = s.conversationId === state.selectedId ? 'active' : '';
  const sessionId = sessionKeyOf(s);
  const managed = managerDisplayOf(sessionId);
  // 紧凑卡片不再单开 preview 行：完整标题、短 id、最后回复都收进 tooltip。
  const tip = [s.title, s.shortId, s.lastReplyPreview ? `最后回复: ${s.lastReplyPreview}` : '']
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' · ');
  const showSource = state.sourceFilter === 'all' && Boolean(sourceAppOf(s));
  const showWorkspace = state.groupBy !== 'workspace' && Boolean(s.workspaceName);
  const showDirectory = state.managerSupported === true && Boolean(managed.cwd);
  return `
        <div class="session-card ${active}" data-open-id="${escHtml(s.conversationId)}">
          <div class="session-card-head">
            <div class="session-card-title" title="${escHtml(tip)}">${escHtml(s.title)}</div>
            <button type="button" class="btn btn-sm btn-quote" data-quote-card="${escHtml(s.conversationId)}" title="引用此 CLI 会话">@Quote</button>
          </div>
          <div class="session-card-meta">
            <button type="button" class="task-label" data-task-edit="${escHtml(s.conversationId)}" title="归入任务">${escHtml(s.taskName && state.groupBy !== 'task' ? s.taskName : '归组')}</button>
            ${showSource ? sourceBadgeHtml(s) : ''}
            ${showWorkspace ? `<span class="badge">${escHtml(s.workspaceName)}</span>` : ''}
            ${channelBadgeHtml(s)}
            ${downgradedBadgeHtml(s)}
            ${managed.pinned ? '<span class="badge manager-pinned-badge" title="已固定（Pin）">已固定</span>' : ''}
            ${managed.folded ? '<span class="badge manager-folded-badge" title="已从桥列表折叠（Fold）">已折叠</span>' : ''}
            ${managed.archived ? '<span class="badge manager-archived-badge" title="宿主已归档（Archived）">已归档</span>' : ''}
            ${showDirectory ? `<span class="badge directory-badge" title="执行目录: ${escHtml(managed.cwd)}（仅展示，不改变 cwd）">${escHtml(directoryLabel(managed.cwd))}</span>` : ''}
            <span>${s.turnCount || 0} 轮</span>
            <span>${compactTimeLabel(s)}</span>
          </div>
          ${sessionManagerActionsHtml(s)}
        </div>
      `;
}

function groupHasSelected(list) {
  if (!state.selectedId) return false;
  return list.some((s) => s && s.conversationId === state.selectedId);
}

/** 用户点过的分组以 groupToggleState 为准；没点过的按默认规则（搜索时一律展开）。 */
function finalizeGroup(group, defaultOpen) {
  const explicit = state.groupToggleState.get(group.key);
  const open = explicit === undefined ? Boolean(defaultOpen) || groupHasSelected(group.sessions) : explicit;
  return { ...group, collapsed: !open };
}

function defaultTimeGroupOpen(key, searching, todayCount, yesterdayCount) {
  if (searching) return true;
  if (key === 'today' || key === 'yesterday') return true;
  // 今天/昨天已经有会话时，「近 7 天」只是补充信息，默认收起。
  if (key === 'week') return todayCount + yesterdayCount === 0;
  return false; // older
}

function buildTimeGroups(rows, searching, nowMs) {
  const buckets = new Map(TIME_GROUP_ORDER.map((key) => [key, []]));
  for (const s of rows) buckets.get(timeGroupKeyOf(sessionTimeMs(s), nowMs)).push(s);
  const todayCount = buckets.get('today').length;
  const yesterdayCount = buckets.get('yesterday').length;
  return TIME_GROUP_ORDER.filter((key) => buckets.get(key).length > 0).map((key) => {
    const list = buckets
      .get(key)
      .slice()
      .sort((a, b) => sessionTimeMs(b) - sessionTimeMs(a));
    return finalizeGroup(
      { key: `time:${key}`, label: TIME_GROUP_LABELS[key], sessions: list },
      defaultTimeGroupOpen(key, searching, todayCount, yesterdayCount),
    );
  });
}

function buildWorkspaceGroups(rows, searching) {
  const buckets = new Map();
  for (const s of rows) {
    const sessionId = sessionKeyOf(s);
    const managerGroup = managerGroupForSession(sessionId);
    const managerKey = managerGroup
      ? String(managerGroup.workspaceKey || managerGroup.workspaceRoot || '')
      : '';
    const fallbackName = String(s?.workspaceName || '').trim() || '未归类';
    const name = managerGroup
      ? String(managerGroup.workspaceRoot || managerGroup.workspaceKey || fallbackName)
      : fallbackName;
    // 归组键只用于展示与折叠；会话对象的 cwd 永远原样保留。
    const key = managerGroup && managerKey ? `manager:${managerKey}` : `ws:${name}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        label: name,
        sessions: [],
        directories: new Set(),
        managerGrouped: Boolean(managerGroup),
      });
    }
    const bucket = buckets.get(key);
    bucket.sessions.push(s);
    const display = managerDisplayOf(sessionId);
    if (display.cwd) bucket.directories.add(display.cwd);
    if (managerGroup) {
      for (const member of safeArray(managerGroup.sessions)) {
        const cwd = String(member?.cwd || '').trim();
        if (cwd) bucket.directories.add(cwd);
      }
    }
  }
  return [...buckets.values()]
    .map((group) => {
      const list = group.sessions.slice().sort((a, b) => sessionTimeMs(b) - sessionTimeMs(a));
      return {
        ...group,
        sessions: list,
        directories: [...group.directories].sort(),
        latest: Math.max(0, ...list.map(sessionTimeMs)),
      };
    })
    // 组内按时间倒序、组间按组内最新会话倒序：最该被看的那组永远在最上面。
    .sort((a, b) => b.latest - a.latest)
    .map((group, index) => finalizeGroup(group, searching || index < WORKSPACE_DEFAULT_OPEN));
}

function buildSessionGroups() {
  const rows = visibleSessions();
  if (rows.length === 0) return [];
  const searching = Boolean(state.query.trim());
  const nowMs = Date.now();
  const active = [];
  const folded = [];
  for (const s of rows) {
    const display = managerDisplayOf(sessionKeyOf(s));
    if (state.managerSupported === true && display.folded) folded.push(s);
    else active.push(s);
  }
  const groups = state.groupBy === 'task'
    ? taskGroups(active).map((group, i) => finalizeGroup(group, searching || i < 3))
    : state.groupBy === 'workspace'
      ? buildWorkspaceGroups(active, searching)
      : buildTimeGroups(active, searching, nowMs);
  if (folded.length > 0) {
    const sorted = folded.slice().sort((a, b) => sessionTimeMs(b) - sessionTimeMs(a));
    groups.push(finalizeGroup(
      { key: 'manager:folded', label: '已从桥列表折叠', sessions: sorted, foldedGroup: true },
      searching,
    ));
  }
  return groups;
}

function sessionGroupHtml(group) {
  const directories = safeArray(group.directories);
  const dirsHint = directories.length > 1
    ? `<span class="session-group-dirs" title="${escHtml(directories.join('\n'))}">${directories.length} 个目录</span>`
    : '';
  return `
        <div class="session-group${group.collapsed ? ' collapsed' : ''}">
          <button type="button" class="session-group-header" data-toggle-group="${escHtml(group.key)}">
            <span class="session-group-chevron">${group.collapsed ? '▸' : '▾'}</span>
            <span class="session-group-label">${escHtml(group.label)}</span>
            ${dirsHint}
            <span class="session-group-count">${group.sessions.length}</span>
          </button>
          ${
            group.collapsed
              ? ''
              : `<div class="session-group-body">${group.sessions.map(sessionCardHtml).join('')}</div>`
          }
        </div>
      `;
}

let lastFilterPillsHtml = '';

/** 只重写真正变了的片段：胶囊集合偶尔才变，class 切换用 classList 就够了。 */
function renderSidebarControls() {
  const slot = document.getElementById('sidebar-slot');
  if (!slot) return;
  const present = availableSources();
  if (state.sourceFilter !== 'all' && !present.has(state.sourceFilter)) state.sourceFilter = 'all';
  const pills = slot.querySelector('.filter-pills');
  if (pills) {
    const html = SOURCE_FILTERS.filter((f) => f.value === 'all' || present.has(f.value))
      .map(
        (f) =>
          `<button type="button" class="filter-pill${state.sourceFilter === f.value ? ' active' : ''}" data-source-filter="${f.value}">${f.label}</button>`,
      )
      .join('');
    if (html !== lastFilterPillsHtml) {
      lastFilterPillsHtml = html;
      pills.innerHTML = html;
    }
  }
  slot.querySelectorAll('[data-group-by]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-group-by') === state.groupBy);
  });
}

/** 阶段 1/2：首屏会话列表骨架，明确区分“正在加载”与“真的为空”。 */
function sessionListLoadingHtml() {
  const cards = Array.from({ length: 5 }, () => `
    <div class="session-card skeleton-card" aria-hidden="true">
      <span class="skeleton-line w-70"></span>
      <span class="skeleton-line w-45"></span>
    </div>`).join('');
  return `<div class="list-loading" data-list-loading role="status" aria-live="polite" aria-label="正在加载会话列表">
    ${cards}
    <p class="list-loading-label">正在加载会话列表…</p>
  </div>`;
}

function renderSidebar() {
  const slot = document.getElementById('sidebar-slot');
  if (!slot) return;
  if (!slot.querySelector('.session-list')) {
    slot.innerHTML = `
      <div class="search-bar">
        <input id="search-input" class="search-input" type="search" placeholder="搜索会话…" title="搜索标题、目录或模型" />
        <button type="button" class="btn btn-sm" id="btn-refresh">刷新</button>
        <button type="button" class="btn btn-sm" id="btn-dsh-sessions">DSH 会话</button>
        <button type="button" class="btn btn-sm" id="btn-bridge-settings">插件设置</button>
      </div>
      <div class="sidebar-controls">
        <div class="filter-pills"></div>
        <div class="group-switch">
          <button type="button" class="group-btn" data-group-by="time" title="按本机日历日分组">按时间</button>
          <button type="button" class="group-btn" data-group-by="workspace" title="按项目目录分组">按项目</button>
          <button type="button" class="group-btn" data-group-by="task" title="把接续会话和同一任务放在一起">按任务</button>
        </div>
      </div>
      <div id="session-manager-slot"></div>
      <div class="session-list"></div>
    `;
    lastSidebarHtml = ''; // 外层骨架刚重建过，列表必须重新落盘
    lastFilterPillsHtml = '';
    lastManagerSlotHtml = '';
    bindSidebarEvents();
  }

  const search = document.getElementById('search-input');
  if (search && search.value !== state.query) search.value = state.query;
  const refresh = document.getElementById('btn-refresh');
  if (refresh) refresh.disabled = state.loadingList || !state.listLoaded;

  renderSidebarControls();
  // 管理器/外派历史不再随每次侧栏渲染即时拉取，交给首屏列表结束后的延迟调度。
  renderSessionManagerSlot();

  const list = slot.querySelector('.session-list');
  if (!list) return;
  const groups = buildSessionGroups();
  const listHtml = !state.listLoaded
    ? sessionListLoadingHtml()
    : groups.length > 0
      ? groups.map(sessionGroupHtml).join('')
      : state.sessions.length > 0
        ? '<div class="empty-state">当前筛选下没有会话<br/><small>点「全部」可显示所有来源</small></div>'
        : '<div class="empty-state">暂无 CLI 会话记录<br/><small>点击右上角“+ 新建 CLI”或在 DSH 运行 agy_run</small></div>';
  // 签名无变化就一个字都不重写：这是消除左侧栏闪烁的关键。
  if (listHtml !== lastSidebarHtml) {
    lastSidebarHtml = listHtml;
    list.innerHTML = listHtml;
  }
}

function bindSidebarEvents() {
  const search = document.getElementById('search-input');
  if (search) {
    search.addEventListener('input', (e) => {
      state.queryEdited = true;
      state.query = e.target.value;
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void refreshList();
    });
  }
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    void refreshQuota();
    void refreshList();
    state.managerLoaded = false;
    void refreshSessionManager({ force: true });
    if (state.selectedId && !state.creatingNew) void openSession(state.selectedId, { silent: true });
  });
  document.getElementById('btn-bridge-settings')?.addEventListener('click', () => {
    void openSettingsDialog();
  });
  document.getElementById('btn-dsh-sessions')?.addEventListener('click', openDshSessions);
  const managerSlot = document.getElementById('session-manager-slot');
  if (managerSlot) {
    managerSlot.addEventListener('change', (e) => {
      const toggle = e.target.closest('[data-toggle-archived]');
      if (!toggle) return;
      state.showArchivedBridge = Boolean(toggle.checked);
      renderSidebar();
      void refreshSessionManager({ force: true });
    });
    managerSlot.addEventListener('click', (e) => {
      const alertButton = e.target.closest('[data-attention-session]');
      if (alertButton) {
        const sessionId = alertButton.getAttribute('data-attention-session') || '';
        if (sessionId) {
          state.narrowView = 'detail';
          void openSession(sessionId);
        }
        return;
      }
      const dispatchMore = e.target.closest('[data-dispatch-more]');
      if (dispatchMore) {
        const step = dispatchHistoryPageSize();
        const total = safeArray(state.dispatchHistory).length;
        const current = Number(state.dispatchHistoryVisible) || step;
        state.dispatchHistoryVisible = Math.min(total, current + step);
        renderSessionManagerSlot();
        return;
      }
      const managerRefresh = e.target.closest('[data-manager-refresh]');
      if (managerRefresh) void manualRefreshSessionManager();
    });
  }

  // 工具条：来源筛选 / 分组切换。骨架重建时才会重新绑定，一次点击只改偏好再重绘。
  const controls = document.querySelector('#sidebar-slot .sidebar-controls');
  if (controls) {
    controls.addEventListener('click', (e) => {
      const pill = e.target.closest('[data-source-filter]');
      if (pill) {
        const next = pill.getAttribute('data-source-filter') || 'all';
        if (next !== state.sourceFilter) {
          state.sourceFilter = next;
          renderSidebar();
        }
        return;
      }
      const groupBtn = e.target.closest('[data-group-by]');
      if (groupBtn) {
        const next = groupBtn.getAttribute('data-group-by');
        if (next !== state.groupBy) {
          const changeTaskView = (state.groupBy === 'task') !== (next === 'task');
          state.groupBy = next;
          renderSidebar();
          if (changeTaskView) void refreshList({ silent: true, quick: true });
        }
      }
    });
  }

  const list = document.querySelector('#sidebar-slot .session-list');
  if (!list) return;
  // Delegated once on the stable list container; cards are rebuilt freely.
  list.addEventListener('click', (e) => {
    const task = e.target.closest('[data-task-edit]');
    if (task) {
      e.stopPropagation();
      return openTaskPicker(document, app, {
        rows: state.sessions, item: state.sessions.find(row => row.conversationId === task.dataset.taskEdit),
        names: state.taskNames,
        onChange: name => {
          if (name) {
            state.groupBy = 'task';
            state.groupToggleState.clear();
          }
          showToast(name ? '已归入“' + name + '”' : '已取消归组');
          void refreshList({ invalidate: true, quick: true });
        },
      });
    }
    // 分组折叠：折叠态不渲染子卡片，DOM 因此更轻。
    const groupHeader = e.target.closest('[data-toggle-group]');
    if (groupHeader) {
      e.stopPropagation();
      const key = groupHeader.getAttribute('data-toggle-group') || '';
      if (!key) return;
      const groupEl = groupHeader.closest('.session-group');
      const collapsedNow = Boolean(groupEl?.classList.contains('collapsed'));
      state.groupToggleState.set(key, collapsedNow); // 现在折叠 -> 展开
      if (collapsedNow) state.collapsedGroups.delete(key);
      else state.collapsedGroups.add(key);
      renderSidebar();
      return;
    }
    const managerAction = e.target.closest('[data-manager-action]');
    if (managerAction) {
      e.stopPropagation();
      const action = managerAction.getAttribute('data-manager-action') || '';
      const targetSessionId = managerAction.getAttribute('data-manager-session') || '';
      const next = managerAction.getAttribute('data-manager-next') === 'true';
      void updateSessionManagerPreference(action, targetSessionId, next);
      return;
    }
    const quoteBtn = e.target.closest('[data-quote-card]');
    if (quoteBtn) {
      e.stopPropagation();
      const cid = quoteBtn.getAttribute('data-quote-card');
      const sess = state.sessions.find((s) => s.conversationId === cid);
      if (sess) quoteSessionSummary(sess);
      return;
    }
    const openEl = e.target.closest('[data-open-id]');
    if (openEl) void openSession(openEl.getAttribute('data-open-id'));
  });
}

function captureDetailState() {
  const scroll = document.getElementById('detail-scroll');
  if (!scroll) return;
  detailScrollTop = scroll.scrollTop;
  const open = [];
  scroll.querySelectorAll('details').forEach((d, i) => {
    if (d.open) open.push(i);
  });
  detailExpanded = open;
}

function restoreDetailState() {
  const scroll = document.getElementById('detail-scroll');
  if (!scroll) return;
  const openSet = new Set(detailExpanded);
  scroll.querySelectorAll('details').forEach((d, i) => {
    d.open = openSet.has(i);
  });
  scroll.scrollTop = detailScrollTop;
}

function renderDetail() {
  const headerSlot = document.getElementById('detail-header-slot');
  const scroll = document.getElementById('detail-scroll');
  const composerSlot = document.getElementById('composer-slot');
  if (!headerSlot || !scroll || !composerSlot) return;

  const sess = state.selectedSession;
  const key = state.creatingNew
    ? '__new__'
    : sess && sess.ok
      ? `sess:${sess.conversationId || state.selectedId}`
      : '__empty__';
  const sameSession = key === detailSessionKey && key !== '__empty__';

  if (sameSession && detailLive) captureDetailState();
  if (!sameSession) {
    detailScrollTop = 0;
    detailExpanded = [];
  }
  detailSessionKey = key;

  let headerHtml = '';
  let bodyHtml = '';

  if (state.creatingNew) {
    headerHtml = `<div style="display:flex;align-items:center;gap:8px;">
            <button type="button" class="btn btn-sm back-btn" id="btn-back">← 列表</button>
            <strong>新建后台 CLI 会话</strong>
          </div>`;
    bodyHtml = `<div class="empty-state">在下方输入任务，将通过 ${
      state.bridgeOnline ? 'DSH 桥（ACP 后台）' : '本地 agy CLI'
    } 启动新会话。</div>`;
    composerSlot.hidden = false;
    renderComposer(true);
  } else if (!sess || !sess.ok) {
    headerHtml = `<button type="button" class="btn btn-sm back-btn" id="btn-back">← 列表</button>
          <span>请选择一个 CLI 会话</span>`;
    bodyHtml = `<div class="empty-state">${
      state.loadingDetail ? '正在加载会话轨迹...' : '从左侧选择一个 CLI 会话以查看详情并 @[Quote] 引用'
    }</div>`;
    composerSlot.hidden = true;
    composerSlot.innerHTML = '';
    composerSignature = '';
  } else {
    const u = sess.usage || {};
    const inp = Number(u.inputTokens || 0);
    const outp = Number(u.outputTokens || 0);
    const cr = Number(u.cacheReadTokens || 0);
    const hitPct = inp + cr > 0 ? `${((cr / (inp + cr)) * 100).toFixed(1)}%` : '—';
    const turns = Array.isArray(sess.turns) ? sess.turns : [];
    const lastElapsed = turns.length ? Number(turns[turns.length - 1]?.elapsedMs) : NaN;
    const usageLine = `<div class="session-card-meta" style="margin-top:2px;">
              <span>AGY 历史消耗: in ${inp} / out ${outp} / cache ${cr}</span>
              <span>缓存命中 ${hitPct}</span>
              ${Number.isFinite(lastElapsed) ? `<span>本轮 ${(lastElapsed / 1000).toFixed(1)}s</span>` : ''}
            </div>`;
    headerHtml = `<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
          <button type="button" class="btn btn-sm back-btn" id="btn-back">← 列表</button>
          <div style="min-width:0;">
            <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sess.title)}</div>
            <div class="session-card-meta">
              ${sess.model ? `<span class="badge accent">AGY 回放 · ${escHtml(sess.model)}</span>` : ''}
              <span class="badge readonly-badge" title="本地 transcript.jsonl 只读回放，打开与刷新不消耗任何模型额度">只读 · 不计费</span>
              ${channelBadgeHtml(sess)}
              ${downgradedBadgeHtml(sess)}
              ${sess.workspace ? `<span>${escHtml(sess.workspace)}</span>` : ''}
              <span>ID: ${escHtml(sess.shortId)}</span>
            </div>
            ${usageLine}
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${
            app.isVsCode
              ? `<button type="button" class="btn btn-sm" id="btn-ide-open-diff">打开 Diff</button>
                 <button type="button" class="btn btn-sm" id="btn-ide-export-ledger">导出 Token 账单</button>`
              : ''
          }
          <button type="button" class="btn btn-sm" id="btn-quick-handoff" title="同工作区新建 AGY 会话并准备草稿，不自动发送">换窗续接</button>
          <button type="button" class="btn btn-sm" id="btn-handoff-draft" title="准备手动新会话续接草稿（本地零费用）">续接草稿</button>
          <button type="button" class="btn btn-sm btn-primary" id="btn-quote-summary">
            ${canQuoteContext() ? '@[Quote] 引用摘要' : '复制 @[Quote]'}
          </button>
        </div>`;
    bodyHtml = state.loadingDetail
      ? '<div class="empty-state">正在刷新会话...</div>'
      : buildTurnBlocks(sess);
    composerSlot.hidden = false;
    renderComposer(false);
  }

  // 分别比对 header / body：只有真正变化的槽位才重写，滚动位置也只在 body 重写后恢复。
  const headerChanged = headerHtml !== lastDetailHeaderHtml;
  if (headerChanged) {
    lastDetailHeaderHtml = headerHtml;
    headerSlot.innerHTML = headerHtml;
  }
  const scrollChanged = bodyHtml !== lastDetailScrollHtml;
  if (scrollChanged) {
    lastDetailScrollHtml = bodyHtml;
    scroll.innerHTML = bodyHtml;
  }

  detailLive = !state.loadingDetail;
  if (headerChanged || !scroll.dataset.bound) bindDetailHeaderEvents();
  if (scrollChanged) {
    if (sameSession) restoreDetailState();
    else scroll.scrollTop = 0;
  }
}

function bindDetailHeaderEvents() {
  document.getElementById('btn-back')?.addEventListener('click', () => {
    state.narrowView = 'list';
    render();
  });
  document.getElementById('btn-quick-handoff')?.addEventListener('click', () => void newAgyConversation());
  document.getElementById('btn-handoff-draft')?.addEventListener('click', () => {
    void openHandoffDraft();
  });
  document.getElementById('btn-quote-summary')?.addEventListener('click', () => {
    quoteSessionSummary(state.selectedSession);
  });
  // IDE 宿主专属动作：只向扩展发单向通知，不改变本页渲染状态。
  document.getElementById('btn-ide-open-diff')?.addEventListener('click', () => {
    void app.postAction('ide_open_diff', {
      conversationId: state.selectedSession?.conversationId || state.selectedId || '',
    });
  });
  document.getElementById('btn-ide-export-ledger')?.addEventListener('click', () => {
    void app.postAction('ide_export_ledger', {
      conversationId: state.selectedSession?.conversationId || state.selectedId || '',
      usage: state.selectedSession?.usage || null,
    });
  });

  const scroll = document.getElementById('detail-scroll');
  if (scroll && !scroll.dataset.bound) {
    scroll.dataset.bound = '1';
    // Delegated once on the stable scroll container.
    scroll.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-quote-turn]');
      if (!btn) return;
      const idx = Number(btn.getAttribute('data-quote-turn'));
      const turn = state.selectedSession?.turns?.find((t) => t.index === idx);
      if (turn && state.selectedSession) quoteTurn(state.selectedSession, turn);
    });
  }
}

function buildTurnBlocks(sess) {
  const turns = Array.isArray(sess.turns) ? sess.turns : [];
  const items = Array.isArray(sess.items) ? sess.items : [];
  if (items.length === 0) {
    return '<div class="empty-state">该会话暂无可见步骤</div>';
  }

  // Group items into turn buckets for clean per-turn @[Quote] buttons
  const buckets = [];
  let cur = null;
  for (const item of items) {
    if (item.kind === 'user' || !cur) {
      const matchedTurn =
        turns.find((t) => t.stepIndex === item.stepIndex) ||
        turns[buckets.length] || {
          index: buckets.length + 1,
          userText: item.kind === 'user' ? item.text : '',
          finalText: '',
        };
      cur = { turn: matchedTurn, items: [] };
      buckets.push(cur);
    }
    cur.items.push(item);
  }

  return buckets
    .map((b) => {
      const turn = b.turn || {};
      const toolCallsFlat = [];
      for (const it of b.items) {
        if (it.kind === 'assistant' && Array.isArray(it.toolCalls)) toolCallsFlat.push(...it.toolCalls);
      }

      // 本轮最终回答 = 最后一条带正文的助手消息；更早的助手正文算过程说明。
      let finalIdx = -1;
      b.items.forEach((it, i) => {
        if (it.kind === 'assistant' && it.text) finalIdx = i;
      });

      const hitDshOffload =
        Boolean(turn.hasDshOffload) ||
        toolCallsFlat.some((tc) =>
          DSH_OFFLOAD_HINT_RE.test(String((tc && (tc.displayName || tc.name)) || '')),
        );

      const userParts = [];
      const errorParts = [];
      const finalParts = [];
      const processParts = [];
      let thinkingBlocks = 0;

      b.items.forEach((it, i) => {
        if (it.kind === 'user') {
          userParts.push(`<div class="msg-block msg-user">${escHtml(stripUiEnvelopeText(it.text))}</div>`);
          return;
        }
        if (it.kind === 'error') {
          errorParts.push(`<div class="msg-block msg-error">${escHtml(it.text)}</div>`);
          return;
        }
        if (it.kind === 'tool_output') {
          processParts.push(
            `<details class="fold"><summary>📄 工具输出 (step ${it.stepIndex})</summary><pre>${escHtml(shortText(it.text, 1200))}</pre></details>`,
          );
          return;
        }
        if (it.kind !== 'assistant') return;
        if (i === finalIdx) {
          finalParts.push(`<div class="msg-block msg-assistant md-body">${renderSimpleMarkdown(it.text)}</div>`);
          return;
        }
        if (it.thinking) {
          thinkingBlocks += 1;
          processParts.push(
            `<details class="fold"><summary>💭 思考过程 (step ${it.stepIndex})</summary><pre>${escHtml(it.thinking)}</pre></details>`,
          );
        }
        if (Array.isArray(it.toolCalls) && it.toolCalls.length > 0) {
          const summary = it.toolCalls.map((t) => shortToolName(t.displayName || t.name)).join(', ');
          processParts.push(
            `<details class="fold"><summary>🔧 调用工具: ${escHtml(summary)} (step ${it.stepIndex})</summary><pre>${escHtml(JSON.stringify(it.toolCalls, null, 2))}</pre></details>`,
          );
        }
        if (it.text) {
          processParts.push(
            `<div class="msg-block msg-assistant md-body process-note">${renderSimpleMarkdown(it.text)}</div>`,
          );
        }
      });

      const toolCount = toolCallsFlat.length;
      const tokenDelta = Number(turn.inputTokens || 0);
      const tokenSuffix =
        Number.isFinite(tokenDelta) && tokenDelta > 0
          ? ` · +${tokenDelta >= 1000 ? `${(tokenDelta / 1000).toFixed(1)}k` : String(tokenDelta)} tok`
          : '';
      let foldSummary;
      if (toolCount > 0) {
        foldSummary = `🔧 ${toolCount} 次工具调用（${formatToolBreakdown(toolCallsFlat)}）${tokenSuffix}`;
      } else if (thinkingBlocks > 0) {
        foldSummary = `💭 思考过程${tokenSuffix}`;
      } else {
        foldSummary = `⚙ 过程明细${tokenSuffix}`;
      }

      const processFold = processParts.length
        ? `<details class="fold process-fold"><summary>${foldSummary}</summary><div class="process-body">${processParts.join('')}</div></details>`
        : '';

      return `
        <div class="turn-card">
          <div class="turn-header">
            <span>第 ${turn.index} 轮 · ${formatTime(turn.createdAt)}</span>
            ${
              hitDshOffload
                ? '<span class="badge dsh-offload-badge" title="该轮把执行交给了 DSH 本机后台（dsh_exec / dsh_wait / dsh_create_session），不消耗 Gemini 额度">DSH 后台执行 · 免 Gemini 额度</span>'
                : ''
            }
            <button type="button" class="btn btn-sm" data-quote-turn="${turn.index}">+ @[Quote] 此轮</button>
          </div>
          ${userParts.join('')}
          ${processFold}
          ${errorParts.join('')}
          ${finalParts.join('')}
        </div>
      `;
    })
    .join('');
}

function renderModelOptionTags() {
  const opts =
    Array.isArray(state.modelOptions) && state.modelOptions.length > 0
      ? state.modelOptions
      : DEFAULT_MODEL_OPTIONS;
  return opts
    .map((o) => `<option value="${escHtml(o.value)}">${escHtml(o.label)}</option>`)
    .join('');
}

function updateComposerState(isNew) {
  const route = document.getElementById('last-route-receipt');
  if (route) {
    const visible = !isNew && state.selectedId && state.lastRoute?.conversationId === state.selectedId;
    route.hidden = !visible;
    route.textContent = visible ? state.lastRoute.text : '';
  }
  const input = document.getElementById('continue-input');
  if (input) input.disabled = state.sending;
  const sel = document.getElementById('model-select');
  if (sel) sel.disabled = state.sending;
  const btn = document.getElementById('btn-send-cli');
  if (btn) {
    btn.disabled = state.sending;
    btn.textContent = state.sending ? '执行中...' : isNew ? '启动新 CLI 会话' : '发送续接';
  }
}

function renderComposer(isNew) {
  const slot = document.getElementById('composer-slot');
  if (!slot) return;
  const signature = `${isNew ? 'new' : 'continue'}|${modelOptionsSignature(state.modelOptions)}`;

  // Rebuild ONLY when creatingNew flips, the model list changes, or on first mount.
  // Otherwise keep the live textarea so draft text / caret / selection survive.
  if (slot.querySelector('.composer') && composerSignature === signature) {
    updateComposerState(isNew);
    return;
  }

  slot.innerHTML = `
    <div id="last-route-receipt" class="session-card-meta" role="status" hidden></div>
    <div class="composer">
      <textarea id="continue-input" placeholder="${
        isNew ? '输入新 CLI 任务（Ctrl+Enter 发送）...' : '在此 CLI 会话内继续发消息（Ctrl+Enter 发送）...'
      }"></textarea>
      <div class="composer-actions">
        <select id="model-select">${renderModelOptionTags()}</select>
        <button type="button" class="btn btn-primary" id="btn-send-cli"></button>
      </div>
    </div>
  `;
  composerSignature = signature;

  const input = slot.querySelector('#continue-input');
  const modelSel = slot.querySelector('#model-select');

  if (input) {
    input.value = state.draftPrompt;
    input.addEventListener('input', () => {
      state.draftPrompt = input.value;
    });
    input.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void submitContinue(input.value, state.selectedModel);
      }
    });
  }

  if (modelSel) {
    const values = Array.from(modelSel.options).map((o) => o.value);
    if (!values.includes(state.selectedModel)) state.selectedModel = '';
    modelSel.value = state.selectedModel;
    modelSel.addEventListener('change', () => {
      state.selectedModel = modelSel.value;
    });
  }

  const sendBtn = slot.querySelector('#btn-send-cli');
  if (sendBtn) {
    sendBtn.addEventListener('click', () => {
      const liveInput = document.getElementById('continue-input');
      void submitContinue(liveInput?.value || state.draftPrompt, state.selectedModel);
    });
  }

  updateComposerState(isNew);
}

function mountSkeleton() {
  const root = document.getElementById('app');
  if (!root) return false;
  if (skeletonMounted && document.getElementById('sidebar-slot')) return true;

  root.innerHTML = `
    <div class="app-shell">
      <div class="top-progress" id="top-progress" role="progressbar" aria-label="正在加载" aria-hidden="true">
        <div class="top-progress-bar"></div>
      </div>
      <header class="topbar">
        <div class="topbar-title" id="topbar-title"></div>
        <div class="topbar-meta" id="topbar-meta"></div>
        <div class="topbar-actions">
          <button type="button" class="btn btn-sm" id="btn-new-cli">+ 新建 CLI</button>
        </div>
      </header>
      <div id="radar-banner-slot" hidden></div>
      <div id="quote-tray-slot"></div>
      <main class="main-split narrow-list" id="main-split">
        <aside class="sidebar-pane" id="sidebar-slot"></aside>
        <section class="detail-pane" id="detail-pane">
          <div class="detail-header" id="detail-header-slot"></div>
          <div class="detail-scroll" id="detail-scroll"></div>
          <div id="composer-slot" style="flex-shrink:0"></div>
        </section>
      </main>
    </div>
    <div id="toast-slot"></div>
  `;

  skeletonMounted = true;
  composerSignature = '';
  detailSessionKey = '';
  detailLive = false;
  // DOM 已被整体重建：签名全部作废，保证下一帧各槽位重新落盘。
  lastTopbarTitleHtml = '';
  lastTopbarMetaHtml = '';
  lastSidebarHtml = '';
  lastRadarHtml = '';
  lastQuoteTrayHtml = '';
  lastDetailHeaderHtml = '';
  lastDetailScrollHtml = '';
  bindShellEvents();
  return true;
}

function bindShellEvents() {
  document.getElementById('btn-new-cli')?.addEventListener('click', () => {
    state.creatingNew = true;
    state.narrowView = 'detail';
    render();
  });
}

function renderTopbar() {
  const el = document.getElementById('topbar-title');
  if (!el) return;
  const metaEl = document.getElementById('topbar-meta');
  const q = state.quota;
  const fiveWarn = q && Number.isFinite(q.fiveHourPct) && q.fiveHourPct < QUOTA_WARN_FIVE_PCT;
  const weekWarn = q && Number.isFinite(q.sevenDayPct) && q.sevenDayPct < QUOTA_WARN_WEEK_PCT;
  const low = Boolean(q && !q.ignoreQuota && !q.stale && (fiveWarn || weekWarn));
  const quotaBars = q
    ? `<span class="quota-pair">
        ${quotaBarHtml({
          label: '5h',
          pct: q.fiveHourPct,
          warnPct: QUOTA_WARN_FIVE_PCT,
          resetAt: q.fiveHourResetAt,
          title: '5 小时滚动窗口剩余额度',
        })}
        ${quotaBarHtml({
          label: '7d',
          pct: q.sevenDayPct,
          warnPct: QUOTA_WARN_WEEK_PCT,
          resetAt: q.sevenDayResetAt,
          title: '7 天周额度剩余',
        })}
      </span>${
        low
          ? ' <span class="badge warn" title="剩余额度较低，显式选择的模型会保留">剩余额度偏低</span>'
          : ''
      }${
        q.stale
          ? ' <span class="badge" title="最近一次配额探测未成功，顶栏显示的是缓存快照">配额快照过期</span>'
          : ''
      }`
    : '<span class="badge">配额 —</span>';
  const s = state.stats;
  const statsBadge = s && s.stats
    ? (() => {
        const run = s.stats.agyRun || {};
        const tok = s.stats.tokens || {};
        const pct = (value) => `${Math.round((Number(value) || 0) * 100)}%`;
        const failing = Number(run.failureRate) >= 0.3;
        return `<span class="badge badge-stats ${failing ? 'accent' : ''}" title="近 24h 桥接经济性（仅聚合数字，不含对话原文）">24h 续接 ${pct(
          run.resumeRate,
        )} · 缓存 ${pct(tok.cacheHitRate)} · 失败 ${pct(run.failureRate)}</span>`;
      })()
    : '';
  const titleHtml = `
    <span class="status-dot ${state.bridgeOnline ? 'online' : ''}" title="${
      state.bridgeOnline === null ? '正在连接 DSH' : state.bridgeOnline ? 'DSH 桥在线（ACP 后台 + 按需 CLI）' : '独立本地模式（DSH 未运行）'
    }"></span>
    <span class="topbar-brand">${APP_TITLE}</span>
    <span class="badge badge-sessions">${state.sessions.length} 个会话</span>
  `;
  if (titleHtml !== lastTopbarTitleHtml) {
    lastTopbarTitleHtml = titleHtml;
    el.innerHTML = titleHtml;
  }
  const metaHtml = `${quotaBars}${statsBadge}`;
  if (metaEl && metaHtml !== lastTopbarMetaHtml) {
    lastTopbarMetaHtml = metaHtml;
    metaEl.innerHTML = metaHtml;
  }
}

/**
 * 归一化 IDE 伴生扩展推来的预警快照。
 * 容忍 level/severity、detail/message/summary 等同义字段；无法识别时降级为 ok（不显示）。
 */
function normalizeRadarSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const level = String(raw.severity || raw.level || '').trim().toLowerCase();
  const severity =
    level === 'crit' || level === 'critical' || level === 'error'
      ? 'crit'
      : level === 'warn' || level === 'warning'
        ? 'warn'
        : 'ok';
  return {
    severity,
    title: String(raw.title || '').trim(),
    message: String(raw.message || raw.detail || raw.summary || '').trim(),
    at: Number(raw.at || raw.updatedAt || 0) || 0,
  };
}

/**
 * 安静常驻预警横幅：单行、不弹模态、不抢焦点；ok 或空快照时整块隐藏（不占高度）。
 * 两个动作都走 `app.postAction` 通知 IDE 宿主，UI 侧不等待、不阻塞。
 */
function renderRadarBanner() {
  const slot = document.getElementById('radar-banner-slot');
  if (!slot) return;
  const radar = state.radar;
  const hidden = !radar || radar.severity === 'ok' || !(radar.title || radar.message);
  slot.hidden = hidden;
  const html = hidden
    ? ''
    : `<div class="radar-banner ${radar.severity}" role="status" aria-live="polite">
      <span class="radar-tag">${radar.severity === 'crit' ? '严重' : '预警'}</span>
      <span class="radar-text" title="${escHtml([radar.title, radar.message].filter(Boolean).join(' · '))}">${escHtml([radar.title, radar.message].filter(Boolean).join(' · '))}</span>
      <span class="radar-actions">
        <button type="button" class="btn btn-sm" id="btn-radar-dispatch">派给 DSH 修复</button>
        <button type="button" class="btn btn-sm" id="btn-radar-snapshot">生成 433B 快照</button>
      </span>
    </div>`;
  if (html === lastRadarHtml) return;
  lastRadarHtml = html;
  slot.innerHTML = html;
  if (hidden) return;
  document.getElementById('btn-radar-dispatch')?.addEventListener('click', () => {
    void app.postAction('ide_dispatch_fix', { radar });
  });
  document.getElementById('btn-radar-snapshot')?.addEventListener('click', () => {
    void app.postAction('ide_snapshot_433b', { radar });
  });
}

function renderQuoteTraySlot() {
  const slot = document.getElementById('quote-tray-slot');
  if (!slot) return;
  const html = renderQuoteTray();
  if (html === lastQuoteTrayHtml) return;
  lastQuoteTrayHtml = html;
  slot.innerHTML = html;
  document.getElementById('btn-clear-quotes')?.addEventListener('click', () => void clearQuotes());
  document.getElementById('btn-send-quote')?.addEventListener('click', () => {
    void sendQuotedMessage(!canQuoteContext());
  });
  slot.querySelectorAll('[data-remove-quote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void removeQuote(btn.getAttribute('data-remove-quote'));
    });
  });
}

function renderMainSplitClass() {
  const el = document.getElementById('main-split');
  if (!el) return;
  el.classList.toggle('narrow-detail', state.narrowView === 'detail');
  el.classList.toggle('narrow-list', state.narrowView !== 'detail');
}

function renderToast() {
  const slot = document.getElementById('toast-slot');
  if (!slot) return;
  slot.innerHTML = state.toastText ? `<div class="toast">${escHtml(state.toastText)}</div>` : '';
}

/**
 * 阶段 1/2 的顶部不定进度条：首帧（listLoaded=false）即显示，
 * 首次列表请求、手动刷新和会话详情加载期间保持，静默轮询不触发、不闪烁。
 */
function renderTopProgress() {
  const bar = document.getElementById('top-progress');
  if (!bar) return;
  const active = Boolean(!state.listLoaded || state.loadingList || state.loadingDetail);
  bar.classList.toggle('active', active);
  bar.setAttribute('aria-hidden', active ? 'false' : 'true');
}

// Whole-page entry point kept for compatibility: mount the static skeleton once,
// then repaint the slots individually. No node inside the Composer / scroll area
// is destroyed unless its own slot decides so.
function render() {
  if (!mountSkeleton()) return;
  renderTopProgress();
  renderTopbar();
  renderRadarBanner();
  renderQuoteTraySlot();
  renderMainSplitClass();
  renderSidebar();
  renderDetail();
  renderToast();
}

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  const refresh = applySessionInput(state, args);
  render();
  loadFirstDetail();
  if (refresh) void refreshList();
  render();
};

function loadFirstDetail() {
  if (state.selectedId && !state.selectedSession && !state.creatingNew && !detailRequest && state.caps?.serverTools) {
    void openSession(state.selectedId);
  }
}

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  // A DSH feed from /bridge/cli-sessions is not a list of AGY conversations.
  if (!sc || sc.pending || !Array.isArray(sc.sessions) || !Array.isArray(sc.modelOptions)) return;
  if (state.listLoaded || listRequest || detailRequest || state.creatingNew) return;
  state.sessions = sc.sessions;
  state.taskNames = sc.taskNames || [];
  state.listLoaded = true;
  state.bridgeOnline = Boolean(sc.bridgeOnline);
  if (Array.isArray(sc.warmSessionIds)) state.warmSessionIds = sc.warmSessionIds;
  adoptModelOptions(sc.modelOptions);
  if (sc.selectedSession && (!state.selectedId || state.selectedId === sc.selectedSession.conversationId)) {
    state.selectedSession = sc.selectedSession;
    state.selectedId = sc.selectedSession.conversationId;
  } else if (!state.selectedId) {
    state.selectedId = sc.selectedConversationId || sc.sessions[0]?.conversationId || '';
  }
  render();
  loadFirstDetail();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

// IDE 伴生扩展的常驻预警：必须在 connect() 之前订阅，避免错过首帧推送。
// 原生 MCP App 宿主没有该事件，适配层保证这里是安全的空订阅。
app.onRadarUpdate?.((snapshot) => {
  state.radar = normalizeRadarSnapshot(snapshot);
  renderRadarBanner();
});

render();

// 隐藏即停表；切回标签页立刻补一次（不等长间隔跳完）。
document.addEventListener('visibilitychange', () => {
  updatePolling();
  if (!document.hidden) refreshOnResume();
});
// 窗口获得焦点也补一次：切回窗口时标签页可能一直可见，visibilitychange 不会触发。
window.addEventListener('focus', () => refreshOnResume());

// The local dialog is usable before the host handshake. Its shared controls join that same request.
state.connecting = connectPanel(app).then(() => {
  state.caps = app.getHostCapabilities() || {};
});
await state.connecting;
state.connecting = null;
const hostCtx = app.getHostContext();
if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
render();
updatePolling();
loadFirstDetail();
if (state.listLoaded) {
  if (state.groupBy === 'task') void refreshList({ silent: true, quick: true });
  scheduleDeferredBoot();
}
else void refreshList();
