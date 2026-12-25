import { loadSettings, saveSettings, openBridgeSettings } from './bridge-settings.mjs';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { createHostAdapter } from './host-adapter.mjs';

const app = createHostAdapter({ name: 'CLI 会话 (DSH)', version: '0.3.0', AppClass: App });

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
  bridgeOnline: false,
  warmSessionIds: [],
  loadingList: false,
  loadingDetail: false,
  sending: false,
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
  groupBy: settings.groupBy, // 'time' | 'workspace'
  collapsedGroups: new Set(), // 用户手动切换过的分组键（与 groupToggleState 同步维护）
  // groupKey -> boolean（true=展开）；只记录用户真正点过的分组，未记录的走默认规则。
  groupToggleState: new Map(),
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
const STATS_TTL_MS = 60_000;

function clearMetrics() {
  metricsGeneration++;
  pendingQuota = pendingStats = null;
  state.quota = state.stats = null;
  statsFetchedAt = 0;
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

function refreshQuota() {
  if (!settings.metrics || !state.caps?.serverTools) return;
  const generation = metricsGeneration;
  if (!pendingStats && Date.now() - statsFetchedAt >= STATS_TTL_MS) {
    pendingStats = readMetric('cli_app_stats', { window: '24h' }, 'stats', generation)
      .finally(() => { if (generation === metricsGeneration) pendingStats = null; });
  }
  pendingQuota ??= readMetric('cli_app_usage', {}, 'quota', generation)
    .finally(() => { if (generation === metricsGeneration) pendingQuota = null; });
  return pendingQuota;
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
async function refreshList(opts = {}) {
  if (!state.caps?.serverTools) return;
  const silent = Boolean(opts?.silent);
  const request = ++listRequest;
  if (!silent) {
    state.loadingList = true;
    render();
  }
  try {
    const res = await app.callServerTool({
      name: 'cli_app_list',
      arguments: { query: state.query, limit: 40 },
    });
    const sc = res?.structuredContent;
    if (request === listRequest && sc) {
      state.sessions = sc.sessions || [];
      state.bridgeOnline = Boolean(sc.bridgeOnline);
      state.warmSessionIds = sc.warmSessionIds || [];
      adoptModelOptions(sc.modelOptions);
    }
  } catch (e) {
    if (request === listRequest) showToast(`刷新列表失败: ${e?.message || e}`);
  } finally {
    if (request === listRequest) {
      state.loadingList = false;
      render();
      updatePolling();
    }
  }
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
      showToast('CLI 执行完成');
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
  if (state.sourceFilter === 'all') return list;
  return list.filter((s) => sourceAppOf(s) === state.sourceFilter);
}

function sourceBadgeHtml(s) {
  const app = sourceAppOf(s);
  if (!app) return '';
  const label = SOURCE_APP_LABELS[app];
  return `<span class="badge source-${app}" title="来源应用: ${label}">${label}</span>`;
}

function sessionCardHtml(s) {
  const active = s.conversationId === state.selectedId ? 'active' : '';
  // 紧凑卡片不再单开 preview 行：完整标题、短 id、最后回复都收进 tooltip。
  const tip = [s.title, s.shortId, s.lastReplyPreview ? `最后回复: ${s.lastReplyPreview}` : '']
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' · ');
  const showSource = state.sourceFilter === 'all' && Boolean(sourceAppOf(s));
  const showWorkspace = state.groupBy !== 'workspace' && Boolean(s.workspaceName);
  return `
        <div class="session-card ${active}" data-open-id="${escHtml(s.conversationId)}">
          <div class="session-card-head">
            <div class="session-card-title" title="${escHtml(tip)}">${escHtml(s.title)}</div>
            <button type="button" class="btn btn-sm btn-quote" data-quote-card="${escHtml(s.conversationId)}" title="引用此 CLI 会话">@Quote</button>
          </div>
          <div class="session-card-meta">
            ${showSource ? sourceBadgeHtml(s) : ''}
            ${showWorkspace ? `<span class="badge">${escHtml(s.workspaceName)}</span>` : ''}
            ${channelBadgeHtml(s)}
            ${downgradedBadgeHtml(s)}
            <span>${s.turnCount || 0} 轮</span>
            <span>${compactTimeLabel(s)}</span>
          </div>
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
    const name = String(s?.workspaceName || '').trim() || '未归类';
    if (!buckets.has(name)) buckets.set(name, []);
    buckets.get(name).push(s);
  }
  return [...buckets.entries()]
    .map(([name, list]) => ({
      key: `ws:${name}`,
      label: name,
      sessions: list.slice().sort((a, b) => sessionTimeMs(b) - sessionTimeMs(a)),
      latest: Math.max(0, ...list.map(sessionTimeMs)),
    }))
    // 组内按时间倒序、组间按组内最新会话倒序：最该被看的那组永远在最上面。
    .sort((a, b) => b.latest - a.latest)
    .map((group, index) => finalizeGroup(group, searching || index < WORKSPACE_DEFAULT_OPEN));
}

function buildSessionGroups() {
  const rows = visibleSessions();
  if (rows.length === 0) return [];
  const searching = Boolean(state.query.trim());
  const nowMs = Date.now();
  return state.groupBy === 'workspace'
    ? buildWorkspaceGroups(rows, searching)
    : buildTimeGroups(rows, searching, nowMs);
}

function sessionGroupHtml(group) {
  return `
        <div class="session-group${group.collapsed ? ' collapsed' : ''}">
          <button type="button" class="session-group-header" data-toggle-group="${escHtml(group.key)}">
            <span class="session-group-chevron">${group.collapsed ? '▸' : '▾'}</span>
            <span class="session-group-label">${escHtml(group.label)}</span>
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

function renderSidebar() {
  const slot = document.getElementById('sidebar-slot');
  if (!slot) return;
  if (!slot.querySelector('.session-list')) {
    slot.innerHTML = `
      <div class="search-bar">
        <input id="search-input" class="search-input" type="search" placeholder="搜索 CLI 会话 / 目录 / 模型..." />
        <button type="button" class="btn btn-sm" id="btn-refresh">刷新</button>
        <button type="button" class="btn btn-sm" id="btn-bridge-settings">插件设置</button>
      </div>
      <div class="sidebar-controls">
        <div class="filter-pills"></div>
        <div class="group-switch">
          <button type="button" class="group-btn" data-group-by="time" title="按本机日历日分组">按时间</button>
          <button type="button" class="group-btn" data-group-by="workspace" title="按项目目录分组">按项目</button>
        </div>
      </div>
      <div class="session-list"></div>
    `;
    lastSidebarHtml = ''; // 外层骨架刚重建过，列表必须重新落盘
    lastFilterPillsHtml = '';
    bindSidebarEvents();
  }

  const search = document.getElementById('search-input');
  if (search && search.value !== state.query) search.value = state.query;
  const refresh = document.getElementById('btn-refresh');
  if (refresh) refresh.disabled = state.loadingList;

  renderSidebarControls();

  const list = slot.querySelector('.session-list');
  if (!list) return;
  const groups = buildSessionGroups();
  const listHtml =
    groups.length > 0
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
      state.query = e.target.value;
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void refreshList();
    });
  }
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    void refreshQuota();
    void refreshList();
    if (state.selectedId && !state.creatingNew) void openSession(state.selectedId, { silent: true });
  });
  document.getElementById('btn-bridge-settings')?.addEventListener('click', () => {
    openBridgeSettings(document, settings, (next) => {
      const enableMetrics = !settings.metrics && next.metrics;
      if (settings.groupBy !== next.groupBy) state.groupBy = next.groupBy;
      settings = next;
      if (!settings.metrics) clearMetrics();
      const saved = saveSettings(window, settings);
      updatePolling();
      render();
      if (enableMetrics) void refreshQuota();
      showToast(saved ? '插件设置已保存' : '宿主限制存储，仅本次面板生效');
    });
  });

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
        const next = groupBtn.getAttribute('data-group-by') === 'workspace' ? 'workspace' : 'time';
        if (next !== state.groupBy) {
          state.groupBy = next;
          renderSidebar();
        }
      }
    });
  }

  const list = document.querySelector('#sidebar-slot .session-list');
  if (!list) return;
  // Delegated once on the stable list container; cards are rebuilt freely.
  list.addEventListener('click', (e) => {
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
        <div style="display:flex;gap:6px;">
          ${
            app.isVsCode
              ? `<button type="button" class="btn btn-sm" id="btn-ide-open-diff">打开 Diff</button>
                 <button type="button" class="btn btn-sm" id="btn-ide-export-ledger">导出 Token 账单</button>`
              : ''
          }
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
  // P-02：桥端 `buildQuotaView` 已给出同源判定；保留本地阈值兜底（旧版桥没有 downgradeActive 字段）。
  const downgrade = Boolean(q && (q.downgradeActive || fiveWarn || weekWarn));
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
        downgrade
          ? ' <span class="badge warn" title="5h < 35% 或 7d < 20% 时，Complex/Audit 自动降档至 Medium 保额度">⚠ 配额保护降档已启用</span>'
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
      state.bridgeOnline ? 'DSH 桥在线（ACP 后台 + 按需 CLI）' : '独立本地模式（DSH 未运行）'
    }"></span>
    <span class="topbar-brand">CLI 会话 (DSH)</span>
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

// Whole-page entry point kept for compatibility: mount the static skeleton once,
// then repaint the slots individually. No node inside the Composer / scroll area
// is destroyed unless its own slot decides so.
function render() {
  if (!mountSkeleton()) return;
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
  if (args?.conversationId) {
    state.selectedId = String(args.conversationId);
    state.narrowView = 'detail';
  }
  if (typeof args?.query === 'string') {
    state.query = args.query;
  }
  render();
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;
  if (Array.isArray(sc.sessions)) state.sessions = sc.sessions;
  state.bridgeOnline = Boolean(sc.bridgeOnline);
  if (Array.isArray(sc.warmSessionIds)) state.warmSessionIds = sc.warmSessionIds;
  adoptModelOptions(sc.modelOptions);
  if (sc.selectedSession) {
    state.selectedSession = sc.selectedSession;
    state.selectedId = sc.selectedSession.conversationId || state.selectedId;
  } else if (!state.selectedId && state.sessions[0]) {
    state.selectedId = state.sessions[0].conversationId;
  }
  render();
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

await app.connect();
state.caps = app.getHostCapabilities() || {};
const hostCtx = app.getHostContext();
if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
render();
void refreshQuota();
updatePolling();
// 首屏列表可能还空着（render() 只画骨架）：不靠轮询等 10s，立即拉一次。
if (state.sessions.length === 0) void refreshList({ silent: true });
