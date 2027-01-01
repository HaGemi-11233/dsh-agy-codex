import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { callBridge } from './bridge-client.mjs';

const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

/**
 * 计费口径保护（与 dsh-plugin/lib/permission-policy.mjs 的同名实现刻意同源复制）：
 * agy-plugin 允许被单独部署，不能 import dsh-plugin 的模块，因此这里保留一份
 * 等价实现，并由 tests/t26 断言两边的剥离集合完全一致。
 */
export const AGY_BILLING_ENV_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AGY_ADC_AUTH',
  'DSH_AGY_LOCAL_KEY',
]);

/** 大小写不敏感地剥离计费相关环境变量，返回新的 env 对象。 */
export function sanitizeAgySpawnEnv(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const blocked = new Set(AGY_BILLING_ENV_KEYS.map((key) => key.toUpperCase()));
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (blocked.has(String(key).toUpperCase())) continue;
    out[key] = value;
  }
  return out;
}

/** 权威模型选项（与 agy-driver.mjs 的 MODEL_CATALOG.cli 保持一致；MCP App 直接用）。 */
export const CLI_MODEL_OPTIONS = [
  { value: '', label: '默认: inherit (不传 --model，沿用 AGY 当前配置)' },
  { value: 'cheap', label: 'cheap (Hydrogen-Low · 极简快答)' },
  { value: 'light', label: 'light (Hydrogen-Medium · 常规执行)' },
  { value: 'daily', label: 'daily (Neon-Medium · 复杂任务)' },
  { value: 'audit', label: 'audit (Carbon-Medium · 规划与审计)' },
  { value: 'flagship', label: 'flagship (Neon-High · 重型旗舰)' },
];

/**
 * Local fallback model aliases (kept in sync with agy-driver MODEL_CATALOG.cli).
 * `auto` keeps the legacy deterministic auto routing; `inherit` / empty values
 * never resolve to a concrete model so the target CLI resolves its own config.
 */
export const LOCAL_CLI_MODEL_TIER_MAP = Object.freeze({
  auto: 'gemini-4-hydrogen-medium',
  orchestrator: 'gemini-4-hydrogen-medium',
  cheap: 'gemini-4-hydrogen-low',
  light: 'gemini-4-hydrogen-medium',
  daily: 'gemini-4-neon-medium',
  audit: 'gemini-4-carbon-medium',
  planner: 'gemini-4-carbon-medium',
  flagship: 'gemini-4-neon-high',
});

/**
 * Resolve the model semantics for one CLI dispatch.
 * - inherit / '' / null / undefined -> `mode: 'inherit'`: no --model parameter
 * - auto -> `mode: 'auto'`: legacy automatic routing
 * - any concrete value -> `mode: 'explicit'`: passed through verbatim
 *
 * @param {unknown} model
 * @returns {{ mode: 'inherit' | 'auto' | 'explicit', requested: string, bridgeModel: string | undefined, localModel: string, passModelArg: boolean }}
 */
export function resolveCliModelSelection(model) {
  const requested = model === undefined || model === null ? '' : String(model).trim();
  const normalized = requested.toLowerCase();
  if (requested === '' || normalized === 'inherit') {
    return {
      mode: 'inherit',
      requested,
      bridgeModel: undefined,
      localModel: '',
      passModelArg: false,
    };
  }
  if (normalized === 'auto') {
    return {
      mode: 'auto',
      requested,
      bridgeModel: requested,
      localModel: LOCAL_CLI_MODEL_TIER_MAP.auto,
      passModelArg: true,
    };
  }
  const localModel = Object.prototype.hasOwnProperty.call(
    LOCAL_CLI_MODEL_TIER_MAP,
    normalized,
  )
    ? LOCAL_CLI_MODEL_TIER_MAP[normalized]
    : requested;
  return {
    mode: 'explicit',
    requested,
    bridgeModel: requested,
    localModel,
    passModelArg: true,
  };
}

/** Build the local agy.exe argv for a one-shot stream-json turn. */
export function buildLocalAgyCliArgs({
  conversationId = '',
  prompt = '',
  model = '',
  effort = '',
  settingsJson = '',
} = {}) {
  const selection = resolveCliModelSelection(model);
  const args = [];
  if (settingsJson) args.push('--settings', settingsJson);
  args.push('--output-format', 'stream-json');
  if (conversationId) args.push('--conversation', conversationId);
  if (selection.passModelArg) args.push('--model', selection.localModel);
  if (effort && !model) args.push('--effort', String(effort).trim());
  args.push('-p', prompt);
  return args;
}

/**
 * 独立安装时也只预授权本桥查询。
 */
const COLLAB_PERMISSION_ALLOW = ['dsh-agy-bridge_dsh', 'dsh-bridge_dsh'].flatMap(server =>
  ['dsh_context', 'dsh_wait', 'dsh_cli_sessions'].map(tool => 'mcp(' + server + '/' + tool + ')'));

export function toAgyPermissionPath(targetPath) {
  return resolve(String(targetPath || ''))
    .replace(/^[A-Za-z]:/, '')
    .replace(/\\/g, '/');
}

export function buildLocalPermissionDeny(home = homedir()) {
  const base = String(home || homedir());
  const readWrite = [
    join(base, '.ssh'),
    join(base, '.aws'),
    join(base, '.gnupg'),
    join(base, '.dsh', '.credentials.yaml'),
    join(base, '.dsh', 'dsh-agy-bridge.json'),
    join(base, '.dsh', 'agy-token.json'),
    join(base, '.dsh', 'gemini-keys.txt'),
  ].map(toAgyPermissionPath);
  const writeOnly = [
    join(base, '.gemini', 'antigravity', 'mcp_config.json'),
    join(base, '.gemini', 'antigravity-cli', 'settings.json'),
    join(base, '.gemini', 'config', 'plugins'),
    join(base, '.dsh', 'profiles'),
  ].map(toAgyPermissionPath);
  const deny = [];
  for (const p of readWrite) deny.push(`read_file(${p})`, `write_file(${p})`);
  for (const p of writeOnly) deny.push(`write_file(${p})`);
  return deny;
}

// Retain the exported name for older callers.
export function buildCollabSettingsJson() {
  const allow = [...COLLAB_PERMISSION_ALLOW];
  return JSON.stringify({
    allowNonWorkspaceAccess: false,
    permissions: { allow, deny: buildLocalPermissionDeny() },
  });
}
const BRIDGE_TOOLS = [
  'dsh_context',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_send_message',
  'dsh_cli_sessions',
];

// 命中这些工具名说明该轮把重活丢给了 DSH 后台执行（不消耗 Gemini 额度）。
// 只用于侧栏打标与摘要，不参与任何路由/计费判定。
const DSH_OFFLOAD_TOOL_HINTS = ['dsh_create_session', 'dsh_exec', 'dsh_wait', 'dsh_send_message'];

export function resolveCliHome(customHome) {
  if (typeof customHome === 'string' && customHome.trim()) return customHome.trim();
  if (typeof process.env.AGY_CLI_HOME === 'string' && process.env.AGY_CLI_HOME.trim()) {
    return process.env.AGY_CLI_HOME.trim();
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
}

export function isValidConversationId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id.trim());
}

// 系统/框架注入的信封标签。CLI transcript 会把它们和真正的用户请求混在一起写进
// USER_INPUT.content，侧栏只该看到人写的那句话，否则一轮里冒出大段系统提示。
const ENVELOPE_BLOCK_PATTERNS = [
  // 引导句必须排在整块删除之前：先删标签会让这句失去可匹配的锚点。
  // 形如 The following is a <SYSTEM_MESSAGE> ... pay attention to.（末尾常缺闭合标签）
  /The following is a\s*<SYSTEM_MESSAGE>[\s\S]*?pay attention to\./gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
  /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi,
  /<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi,
];

// 残留标签壳（未闭合、孤立开标签/闭标签）：整块正则删不掉时兜底。
const ENVELOPE_TAG_SHELL_RE =
  /<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|EPHEMERAL_MESSAGE)>/gi;

function stripEnvelopeBlocks(text) {
  let out = typeof text === 'string' ? text : '';
  for (const re of ENVELOPE_BLOCK_PATTERNS) out = out.replace(re, '');
  return out
    .replace(ENVELOPE_TAG_SHELL_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function stripPromptEnvelope(raw) {
  if (typeof raw !== 'string') return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  // 命中 USER_REQUEST 时也要再剥一次系统信封：系统提示常常被塞进 USER_REQUEST 内部。
  if (m) return stripEnvelopeBlocks(m[1]);
  return stripEnvelopeBlocks(raw);
}

export function cleanWorkspaceUri(rawJson) {
  if (!rawJson) return { workspace: '', workspaceName: '' };
  let first = '';
  try {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    if (Array.isArray(parsed) && parsed.length > 0) {
      first = String(parsed[0] || '');
    } else if (typeof parsed === 'string') {
      first = parsed;
    }
  } catch {
    first = String(rawJson);
  }
  if (!first) return { workspace: '', workspaceName: '' };
  let decoded = first.trim();
  if (/^file:\/\//i.test(decoded)) {
    try {
      decoded = decodeURIComponent(decoded.replace(/^file:\/\/\/?/i, ''));
    } catch {
      decoded = decoded.replace(/^file:\/\/\/?/i, '');
    }
  }
  decoded = decoded.replace(/\\/g, '/').replace(/\/+$/, '');
  return {
    workspace: decoded,
    workspaceName: decoded ? basename(decoded) : '',
  };
}

function cleanStepOutput(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/^(?:Created At: [^\n]+\nCompleted At: [^\n]+\n)+/, '').trim();
}

function tryJsonParse(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if (!t) return val;
  try {
    return JSON.parse(t);
  } catch {
    return val;
  }
}

export function normalizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map((tc) => {
    const name = String(tc?.name || 'unknown');
    const rawArgs = tc?.args && typeof tc.args === 'object' ? tc.args : {};
    if (name === 'call_mcp_tool' || name === 'mcp_tool') {
      const serverName = String(tryJsonParse(rawArgs.ServerName ?? rawArgs.serverName ?? '') || '');
      const toolName = String(tryJsonParse(rawArgs.ToolName ?? rawArgs.toolName ?? '') || '');
      const parsedArgs = tryJsonParse(rawArgs.Arguments ?? rawArgs.arguments ?? {});
      return {
        name,
        displayName: serverName && toolName ? `${serverName}/${toolName}` : name,
        serverName,
        toolName,
        args: parsedArgs,
      };
    }
    const cleanedArgs = Object.fromEntries(
      Object.entries(rawArgs).map(([k, v]) => [k, tryJsonParse(v)]),
    );
    return {
      name,
      displayName: name,
      args: cleanedArgs,
    };
  });
}

async function readSummariesMap(cliHome, id) {
  const map = new Map();
  const dbPath = join(cliHome, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return map;
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    // 不按 app_data_dir 过滤：IDE / CLI / 桌面共用同一张摘要表，列本身可能不存在于旧库，
    // 因此只挑选与来源无关的公共列，并在 SQL 层完全不引用 app_data_dir。
    const query = db.prepare(
      `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status
       FROM conversation_summaries` + (id ? ' WHERE conversation_id = ? LIMIT 1' : ''),
    );
    const rows = id ? query.all(id) : query.all();
    for (const r of rows) {
      if (r?.conversation_id) {
        map.set(String(r.conversation_id), r);
      }
    }
  } catch {
    /* ignore locked or missing sqlite */
  } finally {
    try {
      db?.close?.();
    } catch {
      /* ignore */
    }
  }
  return map;
}

export async function fetchWarmStatusSafe(signal) {
  try {
    const res = await callBridge('/bridge/cli/warm', { method: 'GET', timeoutMs: 900, signal });
    const sessions = Array.isArray(res?.warmPool?.sessions) ? res.warmPool.sessions : [];
    const warmIds = sessions.map((s) => s.conversationId).filter(Boolean);
    // P-07：桥端在同一个探测响应里带回「会话 -> 通道来源」映射（conversationId -> meta）。
    const channels = res?.channels && typeof res.channels === 'object' ? res.channels : {};
    return { bridgeOnline: true, warmIds: new Set(warmIds), warmPool: res.warmPool, channels };
  } catch {
    return { bridgeOnline: false, warmIds: new Set(), warmPool: null, channels: {} };
  }
}

/**
 * P-07：把桥端会话元数据折算成面板可直读的通道标签。
 * - `acp`        = DSH 工具调用走 ACP 后台
 * - `cli-bridge` = DSH 工具调用回落 CLI 短进程（无跨回合续接）
 * - `cli`        = AGY 面板自己发起的 CLI 会话
 */
export function channelLabelOf(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const source = String(meta.source || '').toLowerCase();
  if (source.startsWith('cli_sessions')) return 'cli';
  const engine = String(meta.engine || '').toLowerCase();
  if (engine === 'acp') return 'acp';
  if (engine === 'cli') return 'cli-bridge';
  return '';
}

function summarizeTranscriptLines(raw) {
  const lines = String(raw || '').split('\n');
  let firstUser = '';
  let lastAssistant = '';
  let model = '';
  let turnCount = 0;
  let stepCount = 0;
  let errorCount = 0;
  let lastCreatedAt = '';
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let ev;
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    stepCount += 1;
    if (ev.created_at) lastCreatedAt = ev.created_at;
    if (ev.model) model = ev.model;
    if (typeof ev.input_tokens === 'number') usage.inputTokens += ev.input_tokens;
    if (typeof ev.output_tokens === 'number') usage.outputTokens += ev.output_tokens;
    if (typeof ev.cache_read_tokens === 'number') usage.cacheReadTokens += ev.cache_read_tokens;

    if (ev.type === 'USER_INPUT') {
      turnCount += 1;
      const cleaned = stripPromptEnvelope(ev.content || '');
      if (!firstUser && cleaned) firstUser = cleaned;
    } else if (ev.type === 'PLANNER_RESPONSE') {
      if (typeof ev.content === 'string' && ev.content.trim()) {
        lastAssistant = ev.content.trim();
      }
    } else if (ev.status === 'ERROR' || ev.type === 'ERROR_MESSAGE') {
      errorCount += 1;
    }
  }

  return {
    firstUser,
    lastAssistant,
    model,
    turnCount,
    stepCount,
    errorCount,
    lastCreatedAt,
    usage,
  };
}

/** 根目录后缀 -> 来源应用：antigravity-ide => ide，antigravity-cli => cli，antigravity => desktop。 */
export function inferSourceApp(rootPath) {
  const norm = String(rootPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
  const leaf = norm.slice(norm.lastIndexOf('/') + 1);
  if (leaf === 'antigravity-ide') return 'ide';
  if (leaf === 'antigravity-cli') return 'cli';
  if (leaf === 'antigravity') return 'desktop';
  return 'cli';
}

const SOURCE_APPS = new Set(['ide', 'cli', 'desktop']);

/** 显式 sourceApp 只接受白名单值，否则留空交给路径推断兜底。 */
function normalizeSourceApp(value) {
  const s = String(value || '')
    .trim()
    .toLowerCase();
  return SOURCE_APPS.has(s) ? s : '';
}

/**
 * 把 `roots` 归一成 `[{ path, sourceApp }]`：支持字符串数组、
 * `{ path, sourceApp }` 数组以及两者混排；空数组回退到单根 `cliHome`（旧行为）。
 * 同一真实目录只保留第一次出现的规格（Windows 下按大小写不敏感去重）。
 */
function normalizeRootSpecs(roots, fallbackRoot) {
  const specs = [];
  const seen = new Set();
  const add = (rawPath, rawSourceApp) => {
    const path = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!path) return;
    const key = process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ path, sourceApp: normalizeSourceApp(rawSourceApp) || inferSourceApp(path) });
  };
  for (const item of Array.isArray(roots) ? roots : []) {
    if (typeof item === 'string') add(item, '');
    else if (item && typeof item === 'object') add(item.path, item.sourceApp);
  }
  if (!specs.length) add(fallbackRoot, '');
  return specs;
}

/**
 * 默认数据根发现：AGY 的 Desktop / IDE / CLI 三个产品各自把会话放在
 * `~/.gemini/antigravity{,-ide,-cli}` 下。只扫 CLI 根会漏掉桌面与 IDE 会话，
 * 因此默认三根全扫；显式 `customHome` 或 `AGY_CLI_HOME` 存在时仍只返回单根，
 * 保持单测与自定义环境完全隔离（不改变任何旧调用方的语义）。
 */
export function discoverDefaultRoots(customHome) {
  const explicitCustom = typeof customHome === 'string' ? customHome.trim() : '';
  const explicitEnv =
    typeof process.env.AGY_CLI_HOME === 'string' ? process.env.AGY_CLI_HOME.trim() : '';
  if (explicitCustom || explicitEnv) {
    const path = resolveCliHome(customHome);
    return [{ path, sourceApp: inferSourceApp(path) }];
  }
  return [
    { path: join(homedir(), '.gemini', 'antigravity'), sourceApp: 'desktop' },
    { path: join(homedir(), '.gemini', 'antigravity-ide'), sourceApp: 'ide' },
    { path: join(homedir(), '.gemini', 'antigravity-cli'), sourceApp: 'cli' },
  ];
}

// Keep small previews only. No transcript text or live bridge state enters this cache.
const previews = new Map();
const MAX_PREVIEWS = 512;

async function scanRoot(spec) {
  const brain = join(spec.path, 'brain');
  let dirs;
  try {
    dirs = await readdir(brain, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = await Promise.all(dirs.filter(d => d.isDirectory() && isValidConversationId(d.name)).map(async d => {
    const txPath = join(brain, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const info = await stat(txPath);
      if (!info.isFile()) return null;
      return { spec, cid: d.name, txPath, info };
    } catch {
      return null;
    }
  }));
  return rows.filter(Boolean);
}

async function previewOf({ txPath, info }) {
  const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/');
  const hit = previews.get(txPath);
  if (hit?.stamp === stamp) return hit.preview;
  const parsed = summarizeTranscriptLines(await readFile(txPath, 'utf8'));
  parsed.firstUser = parsed.firstUser.replace(/\s+/g, ' ').trim().slice(0, 180);
  parsed.lastAssistant = parsed.lastAssistant.replace(/\s+/g, ' ').trim().slice(0, 180);
  previews.delete(txPath);
  previews.set(txPath, { stamp, preview: parsed });
  if (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value);
  return parsed;
}

async function sessionCard(candidate, summariesMap) {
  const { spec, cid, info } = candidate;
  const presenceDir = join(spec.path, 'presence');
  const parsed = await previewOf(candidate);
  const mtimeMs = Math.round(info.mtimeMs);
  const row = summariesMap.get(cid);
  const { workspace, workspaceName } = cleanWorkspaceUri(row?.workspace_uris);

  const rawTitle = (row?.title && String(row.title).trim()) || '';
  const preview = parsed.firstUser || stripPromptEnvelope(String(row?.preview || ''));
  const oneLinePreview = preview.replace(/\s+/g, ' ').trim();
  const title = rawTitle || (oneLinePreview ? oneLinePreview.slice(0, 46) : `CLI ${cid.slice(0, 8)}`);

  const updatedAtMs = mtimeMs || (parsed.lastCreatedAt ? Date.parse(parsed.lastCreatedAt) : 0) || 0;
  const updatedAt = updatedAtMs ? new Date(updatedAtMs).toISOString() : parsed.lastCreatedAt || '';

  return {
    conversationId: cid,
    shortId: cid.slice(0, 8),
    title,
    preview: oneLinePreview.slice(0, 180),
    lastReplyPreview: parsed.lastAssistant.replace(/\s+/g, ' ').trim().slice(0, 180),
    turnCount: parsed.turnCount,
    stepCount: parsed.stepCount || row?.step_count || 0,
    errorCount: parsed.errorCount,
    model: parsed.model || '',
    usage: { ...parsed.usage },
    workspace,
    workspaceName,
    updatedAt,
    updatedAtMs,
    hasLock: existsSync(join(presenceDir, `${cid}.lock`)),
    sourceApp: spec.sourceApp,
    resourceUri: `cli-session://${cid}`,
  };
}

export function panelEntry(name, args) {
  if (name === 'dsh_settings_panel') return 'settings';
  if (name !== 'dsh_cli_sessions') return '';
  if (args?.conversationId || args?.sessionId || args?.query || args?.limit != null || args?.verbose === true) return '';
  return 'sessions';
}

// The host can wait for tools/call before mounting the HTML. Only panel entry
// points may yield a loading packet. Reads with explicit targets always finish.
export async function openPanel(initialView, load, budgetMs = 45) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      load(controller.signal),
      new Promise(resolve => {
        timer = setTimeout(() => {
          resolve({
            content: [{ type: 'text', text: initialView === 'sessions' ? '正在加载 Bridge 会话…' : '正在读取 Bridge 设置…' }],
            structuredContent: { ok: true, initialView, pending: true },
          });
          controller.abort();
        }, budgetMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function warmForList(fetchWarm, quick) {
  if (!quick) return fetchWarm();
  let timer;
  try {
    return await Promise.race([
      fetchWarm(),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ pending: true, warmIds: new Set() }), 32);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Display metadata lives outside the host's databases and transcripts. Only
// identities visible in the current roots can contribute to a list or a search.
function taskHome(roots) {
  return (roots.find(root => root.sourceApp === 'cli') || roots[0]).path;
}

// Task labels must be readable when the CLI and the panel run different
// Node versions. Only the original preview index needs node:sqlite.
async function loadTaskIndex(home) {
  const file = join(home, 'bridge-session-tasks.json');
  if (existsSync(file)) {
    const rows = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && row.length === 2
      && isValidConversationId(row[0]) && typeof row[1] === 'string')) throw new Error('Invalid task index');
    return new Map(rows);
  }
  const legacy = join(home, 'bridge-session-tasks.db');
  if (!existsSync(legacy)) return new Map();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(legacy, { readOnly: true });
  try {
    return new Map(db.prepare('SELECT id, label FROM tasks').all().map(row => [row.id, row.label]));
  } finally {
    db.close();
  }
}

async function readTaskLabels(roots) {
  try {
    return await loadTaskIndex(taskHome(roots));
  } catch {
    return new Map(); // A busy or unavailable index must not block the session list.
  }
}

// Look up only the returned parents, even when a parent is off the visible
// page or filtered out of the AGY sidebar. Avoid another transcript scan.
export async function withParentTasks(result, roots = discoverDefaultRoots()) {
  if (!result?.sessions?.some(row => !row.taskDetached && row.sourceConversationId)) return result;
  const labels = await readTaskLabels(normalizeRootSpecs(roots, resolveCliHome()));
  if (!labels.size) return result;
  return { ...result, sessions: result.sessions.map(row => {
    const sourceTaskName = !row.taskDetached && labels.get(row.sourceConversationId);
    return sourceTaskName ? { ...row, sourceTaskName } : row;
  }) };
}

async function saveTask(roots, ids, label, inherit = false) {
  const home = taskHome(roots);
  mkdirSync(home, { recursive: true });
  const file = join(home, 'bridge-session-tasks.json');
  // Serialize read-modify-write across CLI processes. A crash leaves the
  // previous index intact. Reclaim only an abandoned staging file.
  const temp = file + '.tmp';
  let fd;
  let committed = false;
  for (let retry = 0; ; retry++) {
    try {
      fd = openSync(temp, 'wx', 0o600);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' || retry >= 30) throw err;
      const lock = statSync(temp, { throwIfNoEntry: false });
      if (!lock) continue;
      if (Date.now() - lock.mtimeMs >= 60_000) unlinkSync(temp);
      else await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  try {
    const tasks = await loadTaskIndex(home);
    if (inherit) {
      if (tasks.has(ids[1])) return; // Keep a later manual assignment.
      label = tasks.get(ids[0]) || label;
    }
    for (const id of ids) label ? tasks.set(id, label) : tasks.delete(id);
    writeFileSync(fd, JSON.stringify([...tasks]));
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
    committed = true;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!committed) {
      try { unlinkSync(temp); } catch {}
    }
  }
}

export async function assignCliTask({ sessionIds, taskName, roots = discoverDefaultRoots() } = {}) {
  if (!Array.isArray(sessionIds) || !sessionIds.length || sessionIds.length > 100 || !sessionIds.every(isValidConversationId)
    || typeof taskName !== 'string' || taskName.trim().length > 80 || /[\x00-\x1f]/.test(taskName)) {
    return { ok: false, code: 'INVALID_TASK', error: '请选择 1 至 100 条会话，任务名最多 80 个字。' };
  }
  const specs = normalizeRootSpecs(roots, resolveCliHome());
  const ids = [...new Set(sessionIds.map(id => id.trim()))];
  const available = new Set((await Promise.all(specs.map(scanRoot))).flat().map(row => row.cid));
  if (!ids.every(id => available.has(id))) return { ok: false, code: 'SESSION_NOT_FOUND', error: '有会话已不可用，请刷新后重试。' };
  try {
    await saveTask(specs, ids, taskName.trim());
    return { ok: true, updated: ids.length, taskName: taskName.trim() };
  } catch {
    return { ok: false, code: 'TASK_SAVE_FAILED', error: '无法保存分组，请重试，或检查本地分组文件和目录权限。' };
  }
}

// A continuation already identifies the source. Avoid a catalog scan or a
// full transcript read just to choose the first quote and inherit its group.
async function handoffFile(id, specs) {
  for (const spec of specs) {
    const logs = join(spec.path, 'brain', id, '.system_generated', 'logs');
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const file = join(logs, name);
      try {
        const info = await stat(file);
        if (info.isFile() && info.size) return { spec, file };
      } catch { /* Try the next native layout. */ }
    }
  }
  return null;
}

async function handoffEdge(file, tail) {
  const fd = await open(file, 'r');
  try {
    const { size } = await fd.stat();
    const bytes = Buffer.alloc(Math.min(size, 32768));
    const start = tail ? size - bytes.length : 0;
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, start);
    if (bytesRead !== bytes.length) return '';
    const text = bytes.toString('utf8');
    if (bytes.length === size) return text;
    // Never parse a partial record at a chunk boundary.
    const cut = tail ? text.indexOf('\n') : text.lastIndexOf('\n');
    return cut < 0 ? '' : tail ? text.slice(cut + 1) : text.slice(0,cut);
  } finally { await fd.close(); }
}

// Inspect only the latest final reply on demand. No history leaves this
// function and elapsed time alone never implies that a user test is done.
export async function waitingForUserCheck(id, roots = discoverDefaultRoots()) {
  if (!isValidConversationId(id)) return false;
  try {
    const row = await handoffFile(id, normalizeRootSpecs(roots, resolveCliHome()));
    if (!row) return false;
    const tail = await handoffEdge(row.file, true);
    // The host can append a usage footer after a final reply. Never look
    // past a newer user message, unfinished tool step, or broken record.
    const lines = tail.trimEnd().split('\n');
    let step;
    do {
      if (!lines.length) return false;
      step = JSON.parse(lines.pop());
    } while (step?.type === 'SYSTEM_MESSAGE' && step.status !== 'ERROR');
    if (step?.source !== 'MODEL' || step.type !== 'PLANNER_RESPONSE' ||
        step.injected || step.synthetic || step.status === 'ERROR' || step.tool_calls?.length) return false;
    const text = typeof step.content === 'string' ? step.content.trim() : '';
    if (!text || text.length > 800 || /\x60{3}|^\s*>|[“「"]请/m.test(text)) return false;
    const closing = text.slice(-280).replace(/[*_]/g, '');
    const ask = /请[^。！？\n]{0,48}?(?:重启|重开|重新打开|试用|试一下|实测|测试|验证|复测|点击|点一下|确认|反馈|回复)/.exec(closing);
    if (!ask || /(?:不用|无需|不必|不要|不需要|勿)/.test(ask[0])) return false;
    if (!/(?:已完成|已经|已修|已改|已更新|已同步|已安装|已部署|已上线|已通过|测试通过|验证通过|待验证)/.test(text)) return false;
    const next = closing.slice(ask.index + ask[0].length);
    return /(?:我会|我将|我再|我来|将自动|再帮你)[^。！？\n]{0,65}(?:检查|核对|复查|排查|验证|复测|探针|继续|修复|定位|确认|比对|测试)/.test(next);
  } catch { return false; }
}

// A verified handoff can precede the first transcript of its new target.
export async function linkCliHandoff(source, target, roots = discoverDefaultRoots()) {
  if (!isValidConversationId(source) || !isValidConversationId(target) || source === target) return;
  try {
    const specs = normalizeRootSpecs(roots, resolveCliHome());
    const row = await handoffFile(source, specs);
    if (!row) return;
    const meta = (await readSummariesMap(row.spec.path, source)).get(source);
    const title = String(meta?.title || '').trim() ||
      summarizeTranscriptLines(await handoffEdge(row.file, false)).firstUser.slice(0,46) ||
      stripPromptEnvelope(String(meta?.preview || '')).slice(0,46);
    const label = title.replace(/\s+/g, ' ').trim().slice(0, 60) || '接续任务';
    await saveTask(specs, [source, target], label + ' · ' + source.slice(0, 8), true);
  } catch { /* Metadata failure does not invalidate a successful handoff. */ }
}

export async function listCliSessions({ query = '', limit = 40, cliHome, roots, warmProvider, quick = false, byTask = false } = {}) {
  const rootSpecs = normalizeRootSpecs(roots, resolveCliHome(cliHome));
  const q = String(query || '').trim().toLowerCase();
  const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 40)));
  const fetchWarm = typeof warmProvider === 'function' ? warmProvider : fetchWarmStatusSafe;
  const [listed, warm] = await Promise.all([listLocalCards(rootSpecs, q, cap, byTask), warmForList(fetchWarm, quick)]);
  return {
    ok: true,
    cliHome: rootSpecs[0]?.path || resolveCliHome(cliHome),
    ...(warm.pending ? { warmPending: true } : { bridgeOnline: warm.bridgeOnline, warmSessionIds: [...warm.warmIds] }),
    ...(listed.taskNames.length ? { taskNames: listed.taskNames } : {}),
    totalCount: listed.count,
    sessions: listed.cards.map(card => ({
      ...card,
      warm: warm.warmIds.has(card.conversationId),
      channel: channelLabelOf(warm.channels?.[card.conversationId]),
      quotaDowngraded: Boolean(warm.channels?.[card.conversationId]?.quotaDowngraded),
    })),
  };
}

async function listLocalCards(roots, query, limit, byTask) {
  const [candidates, maps, tasks] = await Promise.all([
    Promise.all(roots.map(scanRoot)),
    Promise.all(roots.map(spec => readSummariesMap(spec.path))),
    readTaskLabels(roots),
  ]);
  const summaries = new Map(roots.map((root, i) => [root, maps[i]]));
  const merged = new Map();
  for (const row of candidates.flat()) {
    const prior = merged.get(row.cid);
    if (!prior || row.info.mtimeMs > prior.info.mtimeMs) merged.set(row.cid, row);
  }
  const sorted = [...merged.values()].sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  const taskNames = new Set();
  const groups = new Map();
  for (const row of sorted) {
    const label = tasks.get(row.cid);
    if (label && taskNames.size < 100) taskNames.add(label);
    if (!byTask || !label) continue;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  // Keep recent conversations in view, even if a large backlog is already
  // grouped. Use the rest of the page for older members of the newest tasks.
  const ordered = byTask && groups.size
    ? [...new Set([...sorted.slice(0, Math.min(40, Math.ceil(limit / 2))),
        ...[...groups.values()].flat(), ...sorted])]
    : sorted;
  // Without a filter only the visible page needs parsing. Search still checks
  // every candidate, in small batches so a long history cannot flood the heap.
  const cards = [];
  let count = 0;
  let unreadable = 0;
  for (let i = 0; i < ordered.length;) {
    const size = query ? 12 : Math.min(12, limit - cards.length);
    if (!size) break;
    const chunk = ordered.slice(i, i + size);
    i += size;
    const batch = await Promise.all(chunk.map(row => sessionCard(row, summaries.get(row.spec)).catch(() => null)));
    for (const card of batch) {
      if (!card) { unreadable++; continue; }
      if (tasks.has(card.conversationId)) card.taskName = tasks.get(card.conversationId);
      if (query && ![card.conversationId, card.title, card.taskName, card.preview, card.lastReplyPreview, card.workspace, card.model]
        .some(value => String(value || '').toLowerCase().includes(query))) continue;
      count++;
      if (cards.length < limit) cards.push(card);
    }
  }
  return { cards, taskNames: [...taskNames], count: query ? count : sorted.length - unreadable };
}

export async function getCliSessionDetail({
  conversationId,
  cliHome,
  roots,
  maxSteps = 250,
  warmProvider,
} = {}) {
  const cid = String(conversationId || '').trim();
  if (!isValidConversationId(cid)) {
    return { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' };
  }

  // 多根查找：同一 cid 可能同时落在 Desktop / IDE / CLI 三个根里，
  // 取 `transcript.jsonl` 的 mtimeMs 最大的那个根作为详情来源（持平时先出现的根优先）。
  const rootSpecs = normalizeRootSpecs(roots, resolveCliHome(cliHome));
  let matchedSpec = null;
  let txPath = '';
  let mtimeMs = 0;
  for (const spec of rootSpecs) {
    const candidate = join(spec.path, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(candidate)) continue;
    let candidateMtime = 0;
    try {
      candidateMtime = statSync(candidate).mtimeMs || 0;
    } catch {
      continue;
    }
    if (!matchedSpec || candidateMtime > mtimeMs) {
      matchedSpec = spec;
      txPath = candidate;
      mtimeMs = candidateMtime;
    }
  }
  if (!matchedSpec) {
    return { ok: false, code: 'NOT_FOUND', error: `CLI transcript not found for ${cid}` };
  }

  const [summariesMap, warmState] = await Promise.all([
    readSummariesMap(matchedSpec.path),
    typeof warmProvider === 'function' ? warmProvider() : fetchWarmStatusSafe(),
  ]);

  let raw = '';
  try {
    raw = readFileSync(txPath, 'utf8');
  } catch (e) {
    return { ok: false, code: 'READ_ERROR', error: e?.message || String(e) };
  }

  const lines = raw.split('\n').filter((l) => l.trim());
  const slicedLines = lines.slice(-Math.max(10, Number(maxSteps) || 250));

  const items = [];
  const turns = [];
  let currentTurn = null;
  let model = '';
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  let errorCount = 0;

  for (const line of slicedLines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    if (ev.model) model = ev.model;
    if (typeof ev.input_tokens === 'number') usage.inputTokens += ev.input_tokens;
    if (typeof ev.output_tokens === 'number') usage.outputTokens += ev.output_tokens;
    if (typeof ev.cache_read_tokens === 'number') usage.cacheReadTokens += ev.cache_read_tokens;

    if (ev.type === 'USER_INPUT') {
      const text = stripPromptEnvelope(ev.content || '');
      items.push({
        kind: 'user',
        stepIndex: ev.step_index ?? items.length,
        createdAt: ev.created_at || '',
        text,
      });
      currentTurn = {
        index: turns.length + 1,
        stepIndex: ev.step_index ?? items.length,
        createdAt: ev.created_at || '',
        userText: text,
        assistantTexts: [],
        finalText: '',
        model: '',
        toolNames: [],
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        hasDshOffload: false,
      };
      turns.push(currentTurn);
    } else if (ev.type === 'PLANNER_RESPONSE') {
      const toolCalls = normalizeToolCalls(ev.tool_calls);
      const text = typeof ev.content === 'string' ? ev.content.trim() : '';
      const thinking = typeof ev.thinking === 'string' ? ev.thinking.trim() : '';
      items.push({
        kind: 'assistant',
        stepIndex: ev.step_index ?? items.length,
        createdAt: ev.created_at || '',
        model: ev.model || '',
        text,
        thinking,
        toolCalls,
        inputTokens: ev.input_tokens ?? 0,
        outputTokens: ev.output_tokens ?? 0,
        cacheReadTokens: ev.cache_read_tokens ?? 0,
      });
      if (!currentTurn) {
        currentTurn = {
          index: turns.length + 1,
          stepIndex: ev.step_index ?? 0,
          createdAt: ev.created_at || '',
          userText: '',
          assistantTexts: [],
          finalText: '',
          model: '',
          toolNames: [],
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          hasDshOffload: false,
        };
        turns.push(currentTurn);
      }
      if (ev.model) currentTurn.model = ev.model;
      // 轮次级 token 累加（只读统计，不影响顶层 usage 汇总）。
      currentTurn.inputTokens += Number(ev.input_tokens) || 0;
      currentTurn.outputTokens += Number(ev.output_tokens) || 0;
      currentTurn.cacheReadTokens += Number(ev.cache_read_tokens) || 0;
      for (const tc of toolCalls) {
        if (tc.displayName && !currentTurn.toolNames.includes(tc.displayName)) {
          currentTurn.toolNames.push(tc.displayName);
        }
      }
      if (text) {
        currentTurn.assistantTexts.push(text);
        currentTurn.finalText = text;
      }
    } else if (ev.type === 'ERROR_MESSAGE' || ev.status === 'ERROR') {
      errorCount += 1;
      items.push({
        kind: 'error',
        stepIndex: ev.step_index ?? items.length,
        createdAt: ev.created_at || '',
        text: cleanStepOutput(ev.error || ev.content || '').slice(0, 4000),
      });
    } else if (ev.type === 'GENERIC') {
      const text = cleanStepOutput(ev.content || '').slice(0, 4000);
      if (text) {
        items.push({
          kind: 'tool_output',
          stepIndex: ev.step_index ?? items.length,
          createdAt: ev.created_at || '',
          text,
        });
      }
    }
  }

  // 轮次收尾：统一按已归一化的 toolNames 打 DSH 后台执行标（含旧缓存里缺字段的轮次）。
  for (const t of turns) {
    const names = Array.isArray(t.toolNames) ? t.toolNames : [];
    t.hasDshOffload = names.some((n) =>
      DSH_OFFLOAD_TOOL_HINTS.some((hint) => String(n || '').includes(hint)),
    );
  }

  const row = summariesMap.get(cid);
  const { workspace, workspaceName } = cleanWorkspaceUri(row?.workspace_uris);
  const firstUser = turns.find((t) => t.userText)?.userText || '';
  const oneLine = firstUser.replace(/\s+/g, ' ').trim();
  const rawTitle = (row?.title && String(row.title).trim()) || '';
  const title = rawTitle || (oneLine ? oneLine.slice(0, 46) : `CLI ${cid.slice(0, 8)}`);
  const lastTurn = [...turns].reverse().find((t) => t.finalText);

  const quoteSummaryMarkdown = buildQuoteSummaryMarkdown({
    conversationId: cid,
    title,
    workspace,
    model,
    firstUser,
    lastReply: lastTurn?.finalText || '',
    turnCount: turns.length,
  });

  return {
    ok: true,
    conversationId: cid,
    shortId: cid.slice(0, 8),
    title,
    workspace,
    workspaceName,
    model,
    usage,
    turnCount: turns.length,
    stepCount: lines.length,
    errorCount,
    updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : '',
    warm: warmState.warmIds.has(cid),
    channel: channelLabelOf(warmState.channels?.[cid]),
    quotaDowngraded: Boolean(warmState.channels?.[cid]?.quotaDowngraded),
    bridgeOnline: warmState.bridgeOnline,
    sourceApp: matchedSpec.sourceApp,
    resourceUri: `cli-session://${cid}`,
    quoteSummaryMarkdown,
    turns,
    items,
  };
}

export function buildQuoteSummaryMarkdown({
  conversationId,
  title,
  workspace,
  model,
  firstUser,
  lastReply,
  turnCount,
}) {
  const lines = [
    `### @[Quote] CLI 会话引用: ${title || conversationId}`,
    `- **conversationId**: \`${conversationId}\``,
    workspace ? `- **workspace**: \`${workspace}\`` : null,
    model ? `- **model**: \`${model}\`` : null,
    turnCount ? `- **turns**: ${turnCount}` : null,
    firstUser ? `\n**初始任务**：\n${firstUser.slice(0, 600)}` : null,
    lastReply ? `\n**最新回复**：\n${lastReply.slice(0, 1500)}` : null,
  ].filter(Boolean);
  return lines.join('\n');
}

export function formatCliSessionMarkdown(detail) {
  if (!detail || !detail.ok) return '';
  const header = [
    `# CLI 会话记录: ${detail.title || detail.conversationId}`,
    '',
    `- **Conversation ID**: \`${detail.conversationId}\``,
    detail.workspace ? `- **Workspace**: \`${detail.workspace}\`` : null,
    detail.model ? `- **Model**: \`${detail.model}\`` : null,
    `- **Turns**: ${detail.turnCount} | **Steps**: ${detail.stepCount}`,
    detail.usage
      ? `- **Tokens**: in=${detail.usage.inputTokens}, out=${detail.usage.outputTokens}, cache=${detail.usage.cacheReadTokens}`
      : null,
    '',
    '---',
    '',
  ]
    .filter((x) => x !== null)
    .join('\n');

  const bodyParts = [];
  for (const item of detail.items || []) {
    if (item.kind === 'user') {
      bodyParts.push(`## [User · step ${item.stepIndex}]\n${item.text}\n`);
    } else if (item.kind === 'assistant') {
      const toolsStr =
        item.toolCalls?.length > 0
          ? `\n> Tools: ${item.toolCalls.map((t) => t.displayName).join(', ')}`
          : '';
      const textStr = item.text ? `\n${item.text}` : '';
      bodyParts.push(`### [AGY CLI${item.model ? ` · ${item.model}` : ''} · step ${item.stepIndex}]${toolsStr}${textStr}\n`);
    } else if (item.kind === 'error') {
      bodyParts.push(`> **[ERROR · step ${item.stepIndex}]** ${item.text}\n`);
    } else if (item.kind === 'tool_output' && item.text) {
      bodyParts.push(`<details><summary>Tool Output (step ${item.stepIndex})</summary>\n\n\`\`\`\n${item.text.slice(0, 1200)}\n\`\`\`\n</details>\n`);
    }
  }

  const full = `${header}${bodyParts.join('\n')}`;
  if (full.length <= 65536) return full;
  return `${full.slice(0, 65000)}\n\n...(truncated to 65KB)...`;
}

function resolveAgyBinaryLocal() {
  if (typeof process.env.AGY_BIN === 'string' && process.env.AGY_BIN.trim()) {
    return process.env.AGY_BIN.trim();
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const winBin = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(winBin)) return winBin;
  }
  return 'agy';
}

export async function continueCliSession({
  conversationId = '',
  prompt,
  model = '',
  effort = '',
  cwd = '',
  cliHome,
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    return { ok: false, code: 'EMPTY_PROMPT', error: 'prompt is required' };
  }

  const cid = String(conversationId || '').trim();
  if (cid && !isValidConversationId(cid)) {
    return { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' };
  }

  const modelSelection = resolveCliModelSelection(model);

  let resolvedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '';
  if (!resolvedCwd && cid) {
    const summariesMap = await readSummariesMap(resolveCliHome(cliHome));
    const row = summariesMap.get(cid);
    const { workspace } = cleanWorkspaceUri(row?.workspace_uris);
    if (workspace && existsSync(workspace)) {
      resolvedCwd = workspace;
    }
  }
  if (!resolvedCwd || !existsSync(resolvedCwd)) {
    resolvedCwd = process.cwd();
  }

  // 1. Prefer DSH Bridge CLI channel (v2: on-demand short process, warm pool removed)
  try {
    const res = await callBridge('/bridge/cli/run', {
      method: 'POST',
      body: {
        conversationId: cid || undefined,
        task: cleanPrompt,
        model: modelSelection.bridgeModel,
        effort: effort || undefined,
        cwd: resolvedCwd,
      },
      timeoutMs: 185_000,
    });
    return { ...res, via: 'dsh-bridge' };
  } catch (err) {
    // Fallback to local agy.exe only when bridge is offline or endpoint missing (404)
    const fallbackAllowed = err?.code === 'DSH_BRIDGE_OFFLINE' || err?.status === 404;
    if (!fallbackAllowed) {
      return { ok: false, code: err?.code || 'BRIDGE_RUN_FAILED', error: err?.message || String(err) };
    }
  }

  // 2. Local fallback via agy.exe one-shot stream-json
  const bin = resolveAgyBinaryLocal();
  const settingsJson = buildCollabSettingsJson({ cwd: resolvedCwd });
  const args = buildLocalAgyCliArgs({
    conversationId: cid,
    prompt: cleanPrompt,
    model,
    effort,
    settingsJson,
  });

  const started = Date.now();
  return await new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      cwd: resolvedCwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sanitizeAgySpawnEnv(),
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolvePromise({
        ok: false,
        code: 'TIMEOUT',
        via: 'local-agy-cli',
        error: 'agy CLI execution timed out (180s)',
      });
    }, 180_000);
    timer.unref?.();

    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      if (stderr.length < 8192) stderr += c.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        code: e?.code === 'ENOENT' ? 'AGY_CLI_NOT_FOUND' : 'CLI_SPAWN_ERROR',
        via: 'local-agy-cli',
        error: e?.message || String(e),
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let finalCid = cid;
      let finalModel = modelSelection.mode === 'inherit' ? '' : modelSelection.requested;
      let text = '';
      let resultStatus = '';
      let usage = null;
      const errors = [];

      for (const line of stdout.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        let ev;
        try {
          ev = JSON.parse(s);
        } catch {
          continue;
        }
        if (ev.event === 'init') {
          finalCid = ev.conversation_id || finalCid;
          finalModel = ev.init?.model || finalModel;
        } else if (ev.event === 'step_update' && ev.step_update) {
          finalCid = ev.step_update.conversation_id || finalCid;
          if (typeof ev.step_update.text_delta === 'string') {
            text += ev.step_update.text_delta;
          }
        } else if (ev.event === 'result' && ev.result) {
          finalCid = ev.result.conversation_id || finalCid;
          resultStatus = ev.result.status || resultStatus;
          if (typeof ev.result.response === 'string' && ev.result.response.length > 0) {
            text = ev.result.response;
          }
          if (ev.result.usage) usage = ev.result.usage;
        } else if (ev.event === 'error') {
          errors.push(String(ev.error?.message || ev.message || JSON.stringify(ev)));
        }
      }

      const ok = code === 0 && (!resultStatus || resultStatus === 'SUCCESS');
      resolvePromise({
        ok,
        code: ok ? 'OK' : `CLI_${resultStatus || code || 'FAILED'}`,
        via: 'local-agy-cli',
        warm: false,
        conversationId: finalCid,
        model: finalModel,
        text,
        usage,
        ...(ok ? {} : { error: errors.join('; ') || stderr.trim() || `agy exited with ${code}` }),
        elapsedMs: Date.now() - started,
      });
    });
  });
}
