/**
 * W2 read_file guard（零依赖 ESM）。
 *
 * 拦截 AGY 原生 read_file 对 >30KB 非多媒体文件的「无范围整读」，引导改用
 * quick_outline / batch_search 定位后带 StartLine/EndLine（单次 ≤200 行）分段读；
 * 有界范围读放宽至宿主单次上限 46KB。所有判定 fail-open：路径为空、stat 失败或非普通文件一律放行。
 * 误拦率观测写入 JSONL（默认 tmpdir/dsh-bridge/read-guard-metrics.jsonl），
 * 只记录 pathHash（sha256 前 12 位）绝不落绝对路径。
 *
 * 也可作为 PreToolUse 钩子直接运行（`node ./bin/read-guard.mjs`，matcher `^read_file$`）：
 * 严格 protojson 顶层只输出 decision/reason，放行必须 `{"decision":"allow"}`（绝不 ask 或 {}），
 * 任何异常 fail-open 为 allow。
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync as readFileSyncFs,
  readdirSync,
  renameSync,
  statSync as fsStatSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { AGY_THRESHOLDS, usageMode, contextLocks, usageValues } from './lib/usage-policy.mjs';
import { pathToFileURL } from 'node:url';

const DISABLED_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);

const MEDIA_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.svg',
  '.pdf',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.flac',
  '.mp4',
  '.webm',
  '.mov',
  '.avi',
  '.mkv',
]);

const DEFAULT_MAX_BYTES = 30720;
const DEFAULT_RANGED_MAX_BYTES = 47104;
const HOST_SINGLE_READ_MAX_BYTES = 47104;
const MAX_BOUNDED_RANGE_LINES = 800;
const DEFAULT_WINDOW_MS = 120_000;
const METRIC_FIELDS = ['ts', 'cid', 'action', 'ext', 'bytes', 'pathHash', 'rangedSpan'];
const READ_GUARD_RANGE_TTL_MS = 300_000;
const READ_GUARD_RETRY_MIN_MS = 3_000;
const READ_GUARD_RETRY_MAX_MS = 60_000;
const READ_GUARD_ESCAPE_SESSION_MAX = 3;
const READ_GUARD_ESCAPE_SESSION_WINDOW_MS = 600_000;
const READ_GUARD_ESCAPE_SNAPSHOT_MAX = 1;
const READ_GUARD_ESCAPE_SNAPSHOT_WINDOW_MS = 300_000;
const READ_GUARD_MAX_SESSION_FILES = 50;
const READ_GUARD_STATE_SCHEMA_VERSION = 2;

/** 运行时阈值/TTL/恢复窗常量（导出便于测试与下游观测）。 */
export const READ_GUARD_LIMITS = Object.freeze({
  wholeReadMaxBytes: DEFAULT_MAX_BYTES,
  rangedReadMaxBytes: DEFAULT_RANGED_MAX_BYTES,
  hostSingleReadMaxBytes: HOST_SINGLE_READ_MAX_BYTES,
  boundedRangeMaxLines: MAX_BOUNDED_RANGE_LINES,
  rangeTtlMs: READ_GUARD_RANGE_TTL_MS,
  retryMinMs: READ_GUARD_RETRY_MIN_MS,
  retryMaxMs: READ_GUARD_RETRY_MAX_MS,
  escapeSessionMax: READ_GUARD_ESCAPE_SESSION_MAX,
  escapeSessionWindowMs: READ_GUARD_ESCAPE_SESSION_WINDOW_MS,
  escapeSnapshotMax: READ_GUARD_ESCAPE_SNAPSHOT_MAX,
  escapeSnapshotWindowMs: READ_GUARD_ESCAPE_SNAPSHOT_WINDOW_MS,
  maxSessionStateFiles: READ_GUARD_MAX_SESSION_FILES,
});

export const READ_GUARD_DEFAULT_MAX_BYTES = DEFAULT_MAX_BYTES;
export const READ_GUARD_DEFAULT_RANGED_MAX_BYTES = DEFAULT_RANGED_MAX_BYTES;
export const READ_GUARD_HOST_SINGLE_MAX_BYTES = HOST_SINGLE_READ_MAX_BYTES;
export const READ_GUARD_RANGE_TTL_MS_VALUE = READ_GUARD_RANGE_TTL_MS;
export const READ_GUARD_RETRY_WINDOW_MS = Object.freeze({
  minMs: READ_GUARD_RETRY_MIN_MS,
  maxMs: READ_GUARD_RETRY_MAX_MS,
});

function normalizeFlag(value) {
  return value == null ? '' : String(value).trim().toLowerCase();
}

/** 一键退回开关：默认开启；off/0/false/no/disabled（去空白大小写不敏感）时关闭。 */
export function isReadGuardEnabled(env = process.env) {
  const raw = normalizeFlag(env && env.DSH_BRIDGE_HOOK_READ_GUARD);
  return !DISABLED_VALUES.has(raw);
}

/** 无范围整读阈值默认 30720 字节（<30KB 放行）；非有限数回退默认；<= 0 返回 0（视为关闭）。 */
export function getReadGuardMaxBytes(env = process.env) {
  const raw = env && env.DSH_BRIDGE_READ_GUARD_MAX_BYTES;
  if (raw == null || String(raw).trim() === '') return DEFAULT_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_BYTES;
  return parsed <= 0 ? 0 : parsed;
}

/**
 * 有界范围读取字节上限：默认 47104 字节（宿主单次上限 46KB）；
 * 非有限数回退默认；<= 0 表示关闭范围字节上限。
 */
export function getReadGuardRangedMaxBytes(env = process.env) {
  const raw = env && env.DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES;
  if (raw == null || String(raw).trim() === '') return DEFAULT_RANGED_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_RANGED_MAX_BYTES;
  return parsed <= 0 ? 0 : parsed;
}

function readSettingsObject(file) {
  try {
    const parsed = JSON.parse(readFileSyncFs(file, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Hooks run outside the DSH plugin. Read only the matching derived snapshot;
// use explicit saved values during the gap between the two atomic renames.
export function readHookSettings(env = process.env) {
  const explicit = String(env?.DSH_BRIDGE_SETTINGS_FILE || '').trim();
  const root = String(env?.DSH_BRIDGE_DSH_HOME || '').trim();
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const file = explicit || join(root || join(home, '.dsh'), 'dsh-bridge-settings.json');
  const dir = dirname(file);
  const source = readSettingsObject(file) || readSettingsObject(join(dir, 'dsh-agy-bridge-settings.json'));
  const snapshot = readSettingsObject(join(dir, 'dsh-bridge-settings.snapshot.json'));
  const envPreset = usageMode(String(env.DSH_BRIDGE_PRESET || env.DSH_BRIDGE_BASE_PRESET || '').trim().toLowerCase(), null);
  const locked = contextLocks(env);
  if (!envPreset && !Object.keys(locked).length && snapshot?.scope === SETTINGS_SCOPE && snapshot.schemaVersion === 1
    && Number.isInteger(snapshot.revision) && snapshot.revision >= 0
    && (!source || (source.revision === snapshot.revision
      && (source.presetVersion ?? 1) === snapshot.presetVersion))
    && typeof snapshot.values?.readGuardDedup === 'boolean'
    && ['softWarnTokens', 'hardStopTokens', 'roundLimit', 'advisoryHeavyIoStreak']
      .every(key => Number.isFinite(snapshot.values[key]))) {
    return snapshot.values;
  }
  // Older snapshots lack the two tool thresholds. Resolve them from the
  // authoritative document without writing to the user's settings.
  const overrides = {};
  for (const bag of [source, source?.presetOverrides, source?.overrides]) {
    for (const key of [...AGY_THRESHOLDS, 'endpointQuota.agy.mode', 'modeBudget.readDedupe']) {
      const value = bag?.[key] ?? key.split('.').reduce((obj, part) => obj?.[part], bag);
      if (value !== undefined) overrides[key] = value;
    }
  }
  const basePreset = envPreset ?? source?.basePreset ?? source?.preset ?? source?.presets?.basePreset;
  const values = usageValues({ basePreset, overrides, locked });
  return {
    softWarnTokens: values['modeBudget.softWarnTokens'],
    hardStopTokens: values['modeBudget.maxContextTokens'],
    roundLimit: values['modeBudget.maxRounds'],
    advisoryHeavyIoStreak: values['modeBudget.rateLimitNudgeAfterCalls'],
    readGuardDedup: overrides['modeBudget.readDedupe'] !== false,
  };
}

/** 同会话重复读取未修改文件去重：默认开启；off/0/false/no/disabled 关闭。 */
export function isReadGuardDedupEnabled(env = process.env) {
  const raw = normalizeFlag(env && env.DSH_BRIDGE_READ_GUARD_DEDUP);
  return raw ? !DISABLED_VALUES.has(raw) : readHookSettings(env).readGuardDedup;
}

function readArgs(toolCall) {
  return toolCall && typeof toolCall === 'object' && toolCall.args && typeof toolCall.args === 'object'
    ? toolCall.args
    : {};
}

function readStringArg(args, primary, secondary) {
  const raw = args[primary] ?? args[secondary];
  if (raw == null) return '';
  return String(raw).trim();
}

function toInteger(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Number.isInteger(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) && Number.isInteger(parsed) ? parsed : null;
  }
  return null;
}

function readIntegerArg(args, primary, secondary) {
  const hasPrimary = Object.prototype.hasOwnProperty.call(args, primary);
  const hasSecondary = Object.prototype.hasOwnProperty.call(args, secondary);
  if (!hasPrimary && !hasSecondary) return null;
  const raw = hasPrimary ? args[primary] : args[secondary];
  if (raw == null) return null;
  return toInteger(raw);
}

function formatKb(bytes) {
  const kb = bytes / 1024;
  if (!Number.isFinite(kb)) return '?';
  return Number.isInteger(kb) ? String(kb) : kb.toFixed(1);
}

function normalizeSessionKeyCandidate(value) {
  if (value == null) return '';
  const text = String(value).trim();
  if (!text) return '';
  // 彻底废除跨会话共享的 'default' 桶：占位值一律视为缺失。
  if (text.toLowerCase() === 'default') return '';
  return text;
}

/**
 * 解析可靠会话 ID：显式 input.conversationId 优先，其次兼容既有环境变量回退。
 * 返回 null 表示缺失可靠会话 ID（调用方必须跳过 dedup，fail-open allow）。
 */
export function resolveReadGuardSessionKey(env = process.env, explicitConversationId) {
  const explicit = normalizeSessionKeyCandidate(explicitConversationId);
  if (explicit) return explicit;
  const source = env && typeof env === 'object' ? env : {};
  for (const raw of [
    source.DSH_BRIDGE_SESSION_ID,
    source.ANTIGRAVITY_CONVERSATION_ID,
    source.DSH_BRIDGE_CONVERSATION_ID,
  ]) {
    const candidate = normalizeSessionKeyCandidate(raw);
    if (candidate) return candidate;
  }
  return null;
}

function resolveReadGuardStateDir(env = process.env, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  if (d.stateDir != null && String(d.stateDir).trim() !== '') return String(d.stateDir).trim();
  const rawEnv = env && env.DSH_BRIDGE_READ_GUARD_STATE_DIR;
  if (rawEnv != null && String(rawEnv).trim() !== '') return String(rawEnv).trim();
  return join(homedir(), '.dsh', 'read-guard-state');
}

/** 会话状态文件：~/.dsh/read-guard-state/<shortHash(sessionKey)>.json（绝不落原始 sessionKey）。 */
export function resolveReadGuardStatePath(sessionKey, env = process.env, deps = {}) {
  const short = hashFilePath(sessionKey);
  return join(resolveReadGuardStateDir(env, deps), `${short}.json`);
}

function toStateObject(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return {};
}

function resolveNowMs(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  let raw = Date.now();
  if (typeof d.now === 'function') raw = Number(d.now());
  else if (typeof d.now === 'number') raw = d.now;
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : Date.now();
}

function normalizeRangeEnd(value) {
  if (value === Infinity || value === 'Infinity' || value == null) return Infinity;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function normalizeLineRanges(rawRanges) {
  if (!Array.isArray(rawRanges)) return [];
  const ranges = [];
  for (const item of rawRanges) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const start = Number(item[0]);
    const end = normalizeRangeEnd(item[1]);
    if (!Number.isFinite(start) || start < 1 || end === null) continue;
    if (end !== Infinity && end < start) continue;
    ranges.push([start, end]);
  }
  return ranges;
}

function mergeLineRanges(rawRanges) {
  const ranges = normalizeLineRanges(rawRanges).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push([start, end]);
      continue;
    }
    const touches = last[1] === Infinity || start <= last[1] + 1;
    if (!touches) {
      merged.push([start, end]);
      continue;
    }
    if (last[1] === Infinity || end === Infinity) last[1] = Infinity;
    else last[1] = Math.max(last[1], end);
  }
  return merged;
}

function isRangeFullyCovered(range, mergedRanges) {
  const [requestStart, requestEnd] = range;
  return mergedRanges.some(
    ([start, end]) =>
      start <= requestStart &&
      (end === Infinity || (requestEnd !== Infinity && end >= requestEnd)),
  );
}

function normalizeRangeEntry(item, fallbackTs) {
  if (Array.isArray(item)) {
    if (item.length < 2) return null;
    return normalizeRangeEntryObject({ start: item[0], end: item[1], ts: fallbackTs });
  }
  if (item && typeof item === 'object') return normalizeRangeEntryObject(item, fallbackTs);
  return null;
}

function normalizeRangeEntryObject(item, fallbackTs) {
  if (!item || typeof item !== 'object') return null;
  const start = Number(item.start ?? item.startLine);
  const end = normalizeRangeEnd(item.end ?? item.endLine);
  const rawTs = Number(item.ts ?? item.timestamp ?? item.updatedAt);
  const ts = Number.isFinite(rawTs) ? rawTs : fallbackTs;
  if (!Number.isFinite(start) || start < 1 || end === null || !Number.isFinite(ts)) return null;
  if (end !== Infinity && end < start) return null;
  return { start, end, ts };
}

function normalizeRangeEntries(rawRanges, fallbackTs, now) {
  if (!Array.isArray(rawRanges)) return [];
  const entries = [];
  for (const item of rawRanges) {
    const entry = normalizeRangeEntry(item, fallbackTs);
    if (!entry) continue;
    if (now - entry.ts >= READ_GUARD_RANGE_TTL_MS) continue;
    entries.push(entry);
  }
  return entries;
}

function activeRangeEntries(fileEntry, now) {
  if (!fileEntry || !Array.isArray(fileEntry.ranges)) return [];
  return fileEntry.ranges
    .map((item) => normalizeRangeEntry(item, now))
    .filter((entry) => entry && now - entry.ts < READ_GUARD_RANGE_TTL_MS);
}

function rangeCoveredByEntries(requestRange, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  const merged = mergeLineRanges(entries.map((entry) => [entry.start, entry.end]));
  return isRangeFullyCovered(requestRange, merged);
}

function capRangeEntries(entries, now) {
  const active = entries.filter((entry) => entry && now - entry.ts < READ_GUARD_RANGE_TTL_MS);
  if (active.length <= 128) return active;
  return active.sort((left, right) => left.ts - right.ts).slice(-128);
}

function sanitizePendingFullRead(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const mtimeMs = Number(value.mtimeMs);
    const size = Number(value.size);
    const deniedAt = Number(value.deniedAt);
    if (!Number.isFinite(mtimeMs) || !Number.isFinite(size) || !Number.isFinite(deniedAt)) continue;
    out[key] = { mtimeMs, size, deniedAt };
  }
  return out;
}

function sanitizePendingDuplicate(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const pathHash = typeof item.pathHash === 'string' ? item.pathHash : '';
    const mtimeMs = Number(item.mtimeMs);
    const size = Number(item.size);
    const start = Number(item.start);
    const end = normalizeRangeEnd(item.end);
    const deniedAt = Number(item.deniedAt);
    if (!pathHash || !Number.isFinite(mtimeMs) || !Number.isFinite(size)) continue;
    if (!Number.isFinite(start) || start < 1 || end === null || !Number.isFinite(deniedAt)) continue;
    if (end !== Infinity && end < start) continue;
    out.push({ pathHash, mtimeMs, size, start, end, deniedAt });
  }
  return out.slice(-50);
}

function sanitizeEscapeEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const pathHash = typeof item.pathHash === 'string' ? item.pathHash : '';
    const mtimeMs = Number(item.mtimeMs);
    const size = Number(item.size);
    const ts = Number(item.ts);
    if (!pathHash || !Number.isFinite(mtimeMs) || !Number.isFinite(size) || !Number.isFinite(ts)) continue;
    out.push({ ts, pathHash, mtimeMs, size });
  }
  return out.slice(-100);
}

/** 兼容旧版扁平状态文件，并统一迁移为带 TTL 范围条目与恢复元数据的 schema v2。 */
function normalizeSessionState(raw, now) {
  const source = toStateObject(raw);
  const normalized = {
    __meta: { schemaVersion: READ_GUARD_STATE_SCHEMA_VERSION, updatedAt: now },
    __pendingFullRead: sanitizePendingFullRead(source.__pendingFullRead),
    __pendingDuplicate: sanitizePendingDuplicate(source.__pendingDuplicate),
    __fullReadEscapes: sanitizeEscapeEvents(source.__fullReadEscapes),
  };
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('__')) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const mtimeMs = Number(value.mtimeMs);
    const size = Number(value.size);
    if (!Number.isFinite(mtimeMs) || !Number.isFinite(size)) continue;
    const updatedAtRaw = Number(value.updatedAt);
    const updatedAt = Number.isFinite(updatedAtRaw) ? updatedAtRaw : now;
    normalized[key] = {
      mtimeMs,
      size,
      ranges: normalizeRangeEntries(value.ranges, updatedAt, now),
      updatedAt,
    };
  }
  return normalized;
}

function loadSessionState(store, sessionKey, env, deps, now) {
  try {
    let raw;
    if (!store) {
      raw = readFileSyncFs(resolveReadGuardStatePath(sessionKey, env, deps), 'utf8');
    } else if (typeof store.get === 'function') {
      raw = store.get(sessionKey);
    } else if (typeof store.read === 'function') {
      raw = store.read(sessionKey);
    } else if (typeof store.load === 'function') {
      raw = store.load(sessionKey);
    } else {
      raw = store[sessionKey];
    }
    return normalizeSessionState(raw, now);
  } catch {
    return normalizeSessionState({}, now);
  }
}

function writeSessionStateAtomic(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, statePath);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* tmp may not exist */
    }
    return false;
  }
}

function pruneSessionStateDir(stateDir, currentPath, maxFiles) {
  try {
    const names = readdirSync(stateDir).filter((name) => name.endsWith('.json'));
    if (names.length <= maxFiles) return;
    const entries = names.map((name) => {
      const file = join(stateDir, name);
      let mtimeMs = 0;
      try {
        mtimeMs = Number(fsStatSync(file).mtimeMs) || 0;
      } catch {
        mtimeMs = 0;
      }
      return { file, mtimeMs };
    });
    entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const keep = new Set([currentPath]);
    for (const entry of entries) {
      if (keep.size >= maxFiles) break;
      keep.add(entry.file);
    }
    for (const entry of entries) {
      if (!keep.has(entry.file)) {
        try {
          unlinkSync(entry.file);
        } catch {
          /* best-effort LRU pruning */
        }
      }
    }
  } catch {
    /* directory read failures never block guard */
  }
}

function saveSessionState(store, sessionKey, state, ctx = {}) {
  try {
    const env = ctx.env || process.env;
    const deps = ctx.deps || {};
    const now = Number.isFinite(ctx.now) ? ctx.now : resolveNowMs(deps);
    if (state && typeof state === 'object' && !Array.isArray(state)) {
      state.__meta = { schemaVersion: READ_GUARD_STATE_SCHEMA_VERSION, updatedAt: now };
    }
    if (!store) {
      const statePath = resolveReadGuardStatePath(sessionKey, env, deps);
      const saved = writeSessionStateAtomic(statePath, state);
      if (saved) pruneSessionStateDir(dirname(statePath), statePath, READ_GUARD_MAX_SESSION_FILES);
      return saved;
    }
    if (typeof store.set === 'function') {
      store.set(sessionKey, state);
      return true;
    }
    if (typeof store.write === 'function') {
      store.write(sessionKey, state);
      return true;
    }
    if (typeof store.save === 'function') {
      store.save(sessionKey, state);
      return true;
    }
    store[sessionKey] = state;
    return true;
  } catch {
    return false;
  }
}

function buildDuplicateReadReason(filePath, requestRange) {
  const fileName = basename(filePath);
  const [start, end] = requestRange;
  const label = end === Infinity ? `第 ${start} 行至文件尾` : `第 ${start}-${end} 行`;
  return (
    `[dsh-bridge read-guard] 本会话已读取过未修改文件 ${fileName} 的该片段（${label}），请勿重复读取；` +
    '如需读取其它片段请调整 StartLine/EndLine，如需关闭去重设置 DSH_BRIDGE_READ_GUARD_DEDUP=off；' +
    '若确需重读（例如上下文压缩后），可在 3–60 秒内重试同范围自动恢复 1 次。'
  );
}

function prunePendingDuplicates(state, now) {
  const list = Array.isArray(state.__pendingDuplicate) ? state.__pendingDuplicate : [];
  state.__pendingDuplicate = list
    .filter((entry) => entry && Number.isFinite(entry.deniedAt) && now - entry.deniedAt <= 600_000)
    .slice(-50);
}

function findPendingDuplicate(state, pathHash, mtimeMs, size, requestRange) {
  const list = Array.isArray(state.__pendingDuplicate) ? state.__pendingDuplicate : [];
  return list.find(
    (entry) =>
      entry &&
      entry.pathHash === pathHash &&
      entry.mtimeMs === mtimeMs &&
      entry.size === size &&
      entry.start === requestRange[0] &&
      entry.end === requestRange[1],
  );
}

function removePendingDuplicate(state, target) {
  const list = Array.isArray(state.__pendingDuplicate) ? state.__pendingDuplicate : [];
  state.__pendingDuplicate = list.filter((entry) => entry !== target);
}

/**
 * 同会话同文件同一快照去重：
 * - 仅 100% 完全覆盖才判定重复（取消重叠率阈值）；
 * - 每条范围带 5min TTL，过期自动失效；
 * - 重复拒绝不续期；3–60s 内重试同范围自动放行 1 次并刷新时间戳；
 * - 缺失可靠 sessionKey 时直接 fail-open 跳过去重（绝不使用共享 'default' 桶）。
 */
function checkAndUpdateReadGuardDedup({ filePath, env, deps, stat, requestRange, sessionKey, now }) {
  if (!isReadGuardDedupEnabled(env)) return { duplicate: false };
  if (!filePath || !requestRange) return { duplicate: false };
  if (!stat) return { duplicate: false };
  const mtimeMs = Number(stat.mtimeMs);
  const size = Number(stat.size);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(size)) return { duplicate: false };
  if (!sessionKey) return { duplicate: false };

  const store =
    deps && deps.stateStore && (typeof deps.stateStore === 'object' || typeof deps.stateStore === 'function')
      ? deps.stateStore
      : null;
  const state = loadSessionState(store, sessionKey, env, deps, now);
  const pathHash = hashFilePath(filePath);
  const existing =
    state[pathHash] && typeof state[pathHash] === 'object' && !Array.isArray(state[pathHash])
      ? state[pathHash]
      : null;
  prunePendingDuplicates(state, now);

  const sameSnapshot =
    existing &&
    Number(existing.mtimeMs) === mtimeMs &&
    Number(existing.size) === size;
  if (!sameSnapshot) {
    state[pathHash] = {
      mtimeMs,
      size,
      ranges: [{ start: requestRange[0], end: requestRange[1], ts: now }],
      updatedAt: now,
    };
    state.__pendingDuplicate = state.__pendingDuplicate.filter((entry) => entry.pathHash !== pathHash);
    saveSessionState(store, sessionKey, state, { env, deps, now });
    return { duplicate: false };
  }

  const active = activeRangeEntries(existing, now);
  if (rangeCoveredByEntries(requestRange, active)) {
    const pending = findPendingDuplicate(state, pathHash, mtimeMs, size, requestRange);
    if (pending) {
      const delta = now - Number(pending.deniedAt);
      if (delta >= READ_GUARD_RETRY_MIN_MS && delta <= READ_GUARD_RETRY_MAX_MS) {
        removePendingDuplicate(state, pending);
        const nextRanges = capRangeEntries(
          [...active, { start: requestRange[0], end: requestRange[1], ts: now }],
          now,
        );
        state[pathHash] = { mtimeMs, size, ranges: nextRanges, updatedAt: now };
        saveSessionState(store, sessionKey, state, { env, deps, now });
        return { duplicate: false, recovered: true };
      }
      if (delta > READ_GUARD_RETRY_MAX_MS) {
        pending.deniedAt = now;
        state[pathHash] = { mtimeMs, size, ranges: active, updatedAt: existing.updatedAt ?? now };
        saveSessionState(store, sessionKey, state, { env, deps, now });
        return { duplicate: true, reason: buildDuplicateReadReason(filePath, requestRange) };
      }
      return { duplicate: true, reason: buildDuplicateReadReason(filePath, requestRange) };
    }
    state[pathHash] = { mtimeMs, size, ranges: active, updatedAt: existing.updatedAt ?? now };
    state.__pendingDuplicate.push({
      pathHash,
      mtimeMs,
      size,
      start: requestRange[0],
      end: requestRange[1],
      deniedAt: now,
    });
    saveSessionState(store, sessionKey, state, { env, deps, now });
    return { duplicate: true, reason: buildDuplicateReadReason(filePath, requestRange) };
  }

  // 部分重叠/新范围：允许并追加该范围（仅本范围拿新 TTL，旧范围不续期）。
  const nextRanges = capRangeEntries(
    [...active, { start: requestRange[0], end: requestRange[1], ts: now }],
    now,
  );
  state[pathHash] = { mtimeMs, size, ranges: nextRanges, updatedAt: now };
  state.__pendingDuplicate = state.__pendingDuplicate.filter(
    (entry) => !(entry.pathHash === pathHash && entry.mtimeMs === mtimeMs && entry.size === size),
  );
  saveSessionState(store, sessionKey, state, { env, deps, now });
  return { duplicate: false };
}

function findPendingFullReadDeny(state, pathHash, mtimeMs, size) {
  const pending = state.__pendingFullRead && typeof state.__pendingFullRead === 'object'
    ? state.__pendingFullRead[pathHash]
    : null;
  if (!pending) return null;
  if (Number(pending.mtimeMs) !== mtimeMs || Number(pending.size) !== size) return null;
  return pending;
}

function pruneEscapeEvents(state, now) {
  const list = Array.isArray(state.__fullReadEscapes) ? state.__fullReadEscapes : [];
  const window = Math.max(READ_GUARD_ESCAPE_SESSION_WINDOW_MS, READ_GUARD_ESCAPE_SNAPSHOT_WINDOW_MS);
  state.__fullReadEscapes = list.filter(
    (entry) => entry && Number.isFinite(entry.ts) && now - entry.ts < window,
  );
  return state.__fullReadEscapes;
}

function canUseFullReadEscape(state, pathHash, mtimeMs, size, now) {
  const events = pruneEscapeEvents(state, now);
  const sessionUses = events.filter((entry) => now - entry.ts < READ_GUARD_ESCAPE_SESSION_WINDOW_MS).length;
  const snapshotUses = events.filter(
    (entry) =>
      entry.pathHash === pathHash &&
      entry.mtimeMs === mtimeMs &&
      entry.size === size &&
      now - entry.ts < READ_GUARD_ESCAPE_SNAPSHOT_WINDOW_MS,
  ).length;
  return {
    allowed:
      sessionUses < READ_GUARD_ESCAPE_SESSION_MAX && snapshotUses < READ_GUARD_ESCAPE_SNAPSHOT_MAX,
    sessionUses,
    snapshotUses,
  };
}

function recordFullReadEscape(state, pathHash, mtimeMs, size, now) {
  const events = pruneEscapeEvents(state, now);
  events.push({ ts: now, pathHash, mtimeMs, size });
  state.__fullReadEscapes = events;
}

function hasAnyActiveFragment(state, pathHash, now) {
  const entry =
    state[pathHash] && typeof state[pathHash] === 'object' && !Array.isArray(state[pathHash])
      ? state[pathHash]
      : null;
  return activeRangeEntries(entry, now).length > 0;
}

function toContentBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  throw new Error('unsupported read_file content type');
}

/**
 * 精确计算 [startLine, endLine]（1-based，闭区间）在文件中的字节数：
 * 从 startLine 行首到 endLine 行尾（含该行结束符，若存在）；只给 start 则到文件尾。
 * 单遍线性扫描，仅追踪 startOffset/endOffset；有限 endLine 命中行尾后立即提前终止。
 */
export function measureLineRangeBytes(buffer, startLine, endLine) {
  if (endLine !== Infinity && endLine < startLine) return 0;

  let currentLine = 1;
  let startOffset = startLine === 1 ? 0 : -1;

  if (endLine !== Infinity) {
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      if (currentLine === endLine) {
        return startOffset < 0 ? 0 : index + 1 - startOffset;
      }
      currentLine += 1;
      if (currentLine === startLine) startOffset = index + 1;
    }
    if (startLine > currentLine || startOffset < 0) return 0;
    return buffer.length - startOffset;
  }

  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x0a) continue;
    currentLine += 1;
    if (currentLine === startLine) startOffset = index + 1;
  }
  if (startOffset < 0) return 0;
  return buffer.length - startOffset;
}

function measureRequestedRangeBytes(buffer, params) {
  const { validStart, startLine, validEnd, endLine, validByteOffset, byteOffset } = params;
  if (validStart || validEnd) {
    const start = validStart ? startLine : 1;
    const end = validEnd ? endLine : Infinity;
    if (end !== Infinity && end < start) return 0;
    return measureLineRangeBytes(buffer, start, end);
  }
  if (validByteOffset) {
    const offset = Math.max(0, Math.min(byteOffset, buffer.length));
    return buffer.length - offset;
  }
  return 0;
}

function resolveRequestedLineRange(params) {
  const { validStart, startLine, validEnd, endLine, validByteOffset, byteOffset, buffer } = params;
  if (validStart || validEnd) {
    const start = validStart ? startLine : 1;
    const end = validEnd ? endLine : Infinity;
    if (end !== Infinity && end < start) return null;
    return [start, end];
  }
  if (validByteOffset && buffer) {
    const offset = Math.max(0, Math.min(byteOffset, buffer.length));
    let line = 1;
    for (let index = 0; index < offset; index += 1) {
      if (buffer[index] === 0x0a) line += 1;
    }
    return [line, Infinity];
  }
  return null;
}

function resolveBridgeConfigPaths(env = process.env, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  for (const candidate of [d.bridgeConfigPath, d.configPath, env && env.DSH_BRIDGE_CONFIG_PATH]) {
    if (candidate != null && String(candidate).trim() !== '') return [String(candidate).trim()];
  }
  const paths = [];
  for (const candidate of [env && env.DSH_AGY_CLIENT_FILE, env && env.DSH_BRIDGE_CLIENT_FILE]) {
    if (candidate != null && String(candidate).trim() !== '') paths.push(String(candidate).trim());
  }
  const dshHome = env && env.DSH_BRIDGE_DSH_HOME;
  if (dshHome != null && String(dshHome).trim() !== '') {
    const homeDir = String(dshHome).trim();
    paths.push(join(homeDir, 'dsh-agy-client.json'));
    paths.push(join(homeDir, 'dsh-agy-bridge.json'));
  }
  paths.push(join(homedir(), '.dsh', 'dsh-agy-client.json'));
  paths.push(join(homedir(), '.dsh', 'dsh-agy-bridge.json'));
  return [...new Set(paths)];
}

const SETTINGS_SCOPE = 'dsh-agy-codex';

/**
 * 检测本地桥发现文件是否在线（存在且有效：JSON 对象含数值 port 与非空 secret）。
 * 默认依次探测 ~/.dsh/dsh-agy-client.json 与 ~/.dsh/dsh-agy-bridge.json。
 */
export function isBridgeConfigOnline(env = process.env, deps = {}) {
  const readImpl =
    deps && typeof deps.readBridgeConfigSync === 'function' ? deps.readBridgeConfigSync : readFileSyncFs;
  for (const configPath of resolveBridgeConfigPaths(env, deps)) {
    try {
      const raw = readImpl(configPath);
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const port = Number(parsed.port);
      const secret = parsed.secret;
      const hasSecret =
        (typeof secret === 'string' && secret.trim() !== '') ||
        (secret && typeof secret === 'object' && !Array.isArray(secret));
      if (Number.isFinite(port) && port > 0 && Boolean(hasSecret)) return true;
    } catch {
      /* try next discovery file */
    }
  }
  return false;
}

function buildWholeReadReason(filePath, bytes, maxBytes, options = {}) {
  const fileName = basename(filePath);
  const {
    retryAvailable = false,
    delegationAvailable = false,
    hostExceeded = false,
    limitReached = false,
  } = options;
  if (hostExceeded) {
    let reason =
      `[dsh-bridge read-guard] 拒绝无范围整读超大文件 ${fileName}（当前 ${formatKb(bytes)}KB / ${bytes} 字节，` +
      `超过宿主单次上限 46KB / ${HOST_SINGLE_READ_MAX_BYTES} 字节，整读阈值 ${formatKb(maxBytes)}KB / ${maxBytes} 字节）。` +
      '请先用 quick_outline / batch_search 定位目标片段，再用带 StartLine/EndLine 的 read_file 分段读取（单次 ≤200 行且 ≤46KB）；';
    if (delegationAvailable) reason += '跨文件/超大文件可委派 DSH 返回 2–4KB 摘要；';
    reason += '如需关闭本拦截，设置 DSH_BRIDGE_HOOK_READ_GUARD=off。';
    return reason;
  }
  let reason =
    `[dsh-bridge read-guard] 拒绝无范围整读大文件 ${fileName}（当前 ${formatKb(bytes)}KB / ${bytes} 字节，` +
    `整读阈值 ${formatKb(maxBytes)}KB / ${maxBytes} 字节）。` +
    '请先用 quick_outline / batch_search 定位目标片段，再用带 StartLine/EndLine 的 read_file 分段读取（单次 ≤200 行）；';
  if (retryAvailable) {
    reason +=
      '如属必要整读，可在 3–60 秒后重试同范围自动放行 1 次' +
      '（单会话 10 分钟最多 3 次，同文件快照 5 分钟最多 1 次）；';
  }
  if (limitReached) {
    reason += '30–46KB 整读逃生阀已达上限（单会话 10 分钟最多 3 次，同文件快照 5 分钟最多 1 次）；';
  }
  if (delegationAvailable) reason += '跨文件/超大文件可委派 DSH 返回 2–4KB 摘要；';
  reason += '如需关闭本拦截，设置 DSH_BRIDGE_HOOK_READ_GUARD=off。';
  return reason;
}

function getStateStore(deps) {
  return deps && deps.stateStore && (typeof deps.stateStore === 'object' || typeof deps.stateStore === 'function')
    ? deps.stateStore
    : null;
}

/**
 * @param {{name?: string, args?: Record<string, unknown>} | null | undefined} toolCall
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   statSync?: (path: string) => {isFile?: () => boolean, size?: number, mtimeMs?: number},
 *   readFileSync?: (path: string) => string | Buffer | Uint8Array,
 *   stateStore?: Map<string, unknown> | Record<string, unknown> | { get?: Function, set?: Function },
 *   conversationId?: string,
 *   now?: number | (() => number),
 *   stateDir?: string,
 *   bridgeConfigPath?: string,
 * }} [deps]
 * @param {string} [conversationId] stdin input.conversationId（最高优先级）
 * @returns {null | {decision: 'allow' | 'deny', action: string, ext: string, [key: string]: unknown}}
 */
export function evaluateReadFileGuard(toolCall, env = process.env, deps = {}, conversationId = undefined) {
  const name = String(toolCall && toolCall.name != null ? toolCall.name : '').trim().toLowerCase();
  if (name !== 'read_file') return null;

  const args = readArgs(toolCall);
  const filePath = readStringArg(args, 'Path', 'path');
  const ext = filePath ? extname(filePath).toLowerCase() : '';
  const maxBytes = getReadGuardMaxBytes(env);

  if (!isReadGuardEnabled(env) || maxBytes <= 0) {
    return { decision: 'allow', action: 'allow_bypass', ext, maxBytes };
  }

  const explicitConversationId =
    conversationId !== undefined
      ? conversationId
      : (deps && deps.conversationId) ?? (toolCall && (toolCall.conversationId ?? toolCall.conversation_id));
  const sessionKey = resolveReadGuardSessionKey(env, explicitConversationId);
  const now = resolveNowMs(deps);

  const startLine = readIntegerArg(args, 'StartLine', 'startLine');
  const endLine = readIntegerArg(args, 'EndLine', 'endLine');
  const byteOffset = readIntegerArg(args, 'ByteOffset', 'byteOffset');
  const validStart = startLine !== null && startLine >= 1;
  const validEnd = endLine !== null && endLine >= 1;
  const validByteOffset = byteOffset !== null && byteOffset >= 0;

  // 仅传 StartLine（无 EndLine）仍按整读计算，不进入有界范围分支。
  if (validEnd || validByteOffset) {
    const result = { decision: 'allow', action: 'allow_ranged', ext };
    if (validStart && validEnd && endLine >= startLine) {
      result.rangedSpan = endLine - startLine + 1;
    }

    // 多媒体文件维持原有容错放行（不做范围体积统计，也不读取文件内容）。
    if (MEDIA_EXTENSIONS.has(ext)) return result;

    const rangedMaxBytes = getReadGuardRangedMaxBytes(env);
    const rangeParams = {
      validStart,
      startLine,
      validEnd,
      endLine,
      validByteOffset,
      byteOffset,
    };
    let contentBuffer = null;
    if (rangedMaxBytes > 0 || (validByteOffset && !validStart && !validEnd)) {
      try {
        const readFileSyncImpl = deps && typeof deps.readFileSync === 'function' ? deps.readFileSync : readFileSyncFs;
        contentBuffer = toContentBuffer(readFileSyncImpl(filePath));
      } catch {
        // 读取失败沿用原有容错：允许范围读取。
        return result;
      }
    }

    if (rangedMaxBytes > 0) {
      const rangedBytes = measureRequestedRangeBytes(contentBuffer, rangeParams);
      if (rangedBytes > rangedMaxBytes) {
        const fileName = basename(filePath);
        const spanLabel = result.rangedSpan !== undefined ? `，共 ${result.rangedSpan} 行` : '';
        const reason =
          `[dsh-bridge read-guard] 拒绝读取超大范围片段 ${fileName}（当前范围 ${formatKb(rangedBytes)}KB / ${rangedBytes} 字节${spanLabel}，` +
          `阈值 ${formatKb(rangedMaxBytes)}KB / ${rangedMaxBytes} 字节）。` +
          '请缩小 StartLine/EndLine 行范围（建议单次 ≤200 行且 ≤' +
          `${rangedMaxBytes} 字节），或改用 quick_outline / batch_search 定位目标片段；` +
          '如需关闭范围字节上限，设置 DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES=0。';
        const denied = {
          decision: 'deny',
          action: 'deny_ranged_oversize',
          ext,
          bytes: rangedBytes,
          maxBytes: rangedMaxBytes,
        };
        if (result.rangedSpan !== undefined) denied.rangedSpan = result.rangedSpan;
        denied.reason = reason;
        return denied;
      }
    }

    const requestedRange = resolveRequestedLineRange({ ...rangeParams, buffer: contentBuffer });
    if (requestedRange) {
      const statSyncImpl = deps && typeof deps.statSync === 'function' ? deps.statSync : fsStatSync;
      let stat = null;
      try {
        stat = statSyncImpl(filePath);
      } catch {
        stat = null;
      }
      const isFile = stat && typeof stat.isFile === 'function' ? stat.isFile() : Boolean(stat && stat.isFile);
      if (isFile) {
        const duplicate = checkAndUpdateReadGuardDedup({
          filePath,
          env,
          deps,
          stat,
          requestRange: requestedRange,
          sessionKey,
          now,
        });
        if (duplicate.duplicate) {
          return {
            decision: 'deny',
            action: 'deny_duplicate_read',
            ext,
            reason: duplicate.reason || buildDuplicateReadReason(filePath, requestedRange),
          };
        }
      }
    }
    return result;
  }

  if (MEDIA_EXTENSIONS.has(ext)) {
    return { decision: 'allow', action: 'allow_media', ext };
  }

  if (!filePath) {
    return { decision: 'allow', action: 'allow_stat_error', ext };
  }

  const statSyncImpl = deps && typeof deps.statSync === 'function' ? deps.statSync : fsStatSync;
  let stat;
  try {
    stat = statSyncImpl(filePath);
  } catch {
    return { decision: 'allow', action: 'allow_stat_error', ext };
  }
  const isFile = stat && typeof stat.isFile === 'function' ? stat.isFile() : Boolean(stat && stat.isFile);
  if (!stat || !isFile) {
    return { decision: 'allow', action: 'allow_stat_error', ext };
  }

  const bytes = Number(stat.size);
  if (!Number.isFinite(bytes)) {
    return { decision: 'allow', action: 'allow_stat_error', ext };
  }
  const mtimeMs = Number(stat.mtimeMs);
  const snapshotValid = Number.isFinite(mtimeMs);
  const requestRange = validStart ? [startLine, Infinity] : [1, Infinity];

  if (bytes <= maxBytes) {
    const duplicate = checkAndUpdateReadGuardDedup({
      filePath,
      env,
      deps,
      stat,
      requestRange,
      sessionKey,
      now,
    });
    if (duplicate.duplicate) {
      return {
        decision: 'deny',
        action: 'deny_duplicate_read',
        ext,
        reason: duplicate.reason || buildDuplicateReadReason(filePath, requestRange),
      };
    }
    return { decision: 'allow', action: 'allow_small', ext, bytes, maxBytes };
  }

  // >46KB：超过宿主单次上限，始终引导大纲/检索 + 分段读，在线时可追加委派 DSH 摘要。
  if (bytes > HOST_SINGLE_READ_MAX_BYTES) {
    const delegationAvailable = isBridgeConfigOnline(env, deps);
    return {
      decision: 'deny',
      action: 'deny',
      ext,
      bytes,
      maxBytes,
      reason: buildWholeReadReason(filePath, bytes, maxBytes, {
        hostExceeded: true,
        delegationAvailable,
      }),
    };
  }

  // 30KB–46KB：运行时必要整读 / 重读逃生阀。
  if (!sessionKey || !snapshotValid) {
    return {
      decision: 'deny',
      action: 'deny',
      ext,
      bytes,
      maxBytes,
      reason: buildWholeReadReason(filePath, bytes, maxBytes, { retryAvailable: false }),
    };
  }

  const store = getStateStore(deps);
  const state = loadSessionState(store, sessionKey, env, deps, now);
  const pathHash = hashFilePath(filePath);
  const size = Number(stat.size);
  const existing =
    state[pathHash] && typeof state[pathHash] === 'object' && !Array.isArray(state[pathHash])
      ? state[pathHash]
      : null;
  const sameSnapshot = existing && Number(existing.mtimeMs) === mtimeMs && Number(existing.size) === size;
  const active = sameSnapshot ? activeRangeEntries(existing, now) : [];

  // 已 100% 覆盖的同范围整读走普通去重/恢复路径（不重复消耗整读逃生阀）。
  if (rangeCoveredByEntries(requestRange, active)) {
    const duplicate = checkAndUpdateReadGuardDedup({
      filePath,
      env,
      deps,
      stat,
      requestRange,
      sessionKey,
      now,
    });
    if (duplicate.duplicate) {
      return {
        decision: 'deny',
        action: 'deny_duplicate_read',
        ext,
        reason: duplicate.reason || buildDuplicateReadReason(filePath, requestRange),
      };
    }
    return {
      decision: 'allow',
      action: 'allow_full_escape',
      ext,
      bytes,
      maxBytes,
      escape: 'duplicate_retry',
    };
  }

  const rate = canUseFullReadEscape(state, pathHash, mtimeMs, size, now);
  let escapeSource = null;
  if (hasAnyActiveFragment(state, pathHash, now)) {
    escapeSource = 'same_session_fragment';
  } else {
    const pending = findPendingFullReadDeny(state, pathHash, mtimeMs, size);
    if (pending) {
      const delta = now - Number(pending.deniedAt);
      if (delta >= READ_GUARD_RETRY_MIN_MS && delta <= READ_GUARD_RETRY_MAX_MS) {
        escapeSource = 'deny_retry';
      } else if (delta > READ_GUARD_RETRY_MAX_MS) {
        state.__pendingFullRead = state.__pendingFullRead || {};
        state.__pendingFullRead[pathHash] = { mtimeMs, size, deniedAt: now };
        saveSessionState(store, sessionKey, state, { env, deps, now });
        return {
          decision: 'deny',
          action: 'deny',
          ext,
          bytes,
          maxBytes,
          reason: buildWholeReadReason(filePath, bytes, maxBytes, { retryAvailable: true }),
        };
      } else {
        return {
          decision: 'deny',
          action: 'deny',
          ext,
          bytes,
          maxBytes,
          reason: buildWholeReadReason(filePath, bytes, maxBytes, { retryAvailable: true }),
        };
      }
    }
  }

  if (escapeSource) {
    if (!rate.allowed) {
      return {
        decision: 'deny',
        action: 'deny',
        ext,
        bytes,
        maxBytes,
        reason: buildWholeReadReason(filePath, bytes, maxBytes, { limitReached: true }),
      };
    }
    recordFullReadEscape(state, pathHash, mtimeMs, size, now);
    if (state.__pendingFullRead && typeof state.__pendingFullRead === 'object') {
      delete state.__pendingFullRead[pathHash];
    }
    const nextRanges = capRangeEntries(
      [...active, { start: requestRange[0], end: requestRange[1], ts: now }],
      now,
    );
    state[pathHash] = { mtimeMs, size, ranges: nextRanges, updatedAt: now };
    saveSessionState(store, sessionKey, state, { env, deps, now });
    return {
      decision: 'allow',
      action: 'allow_full_escape',
      ext,
      bytes,
      maxBytes,
      escape: escapeSource,
    };
  }

  // 首次超阈值整读：记下待恢复窗口并拒绝。
  state.__pendingFullRead = state.__pendingFullRead && typeof state.__pendingFullRead === 'object'
    ? state.__pendingFullRead
    : {};
  state.__pendingFullRead[pathHash] = { mtimeMs, size, deniedAt: now };
  saveSessionState(store, sessionKey, state, { env, deps, now });
  return {
    decision: 'deny',
    action: 'deny',
    ext,
    bytes,
    maxBytes,
    reason: buildWholeReadReason(filePath, bytes, maxBytes, { retryAvailable: true }),
  };
}

/** 只把路径哈希（sha256 前 12 位 hex）写进指标，绝不落绝对路径。 */
export function hashFilePath(filePath) {
  return createHash('sha256').update(String(filePath ?? '')).digest('hex').slice(0, 12);
}

export function resolveReadGuardMetricsPath(env = process.env) {
  const raw = env && env.DSH_BRIDGE_READ_GUARD_METRICS;
  if (raw != null) {
    const trimmed = String(raw).trim();
    const lowered = trimmed.toLowerCase();
    if (DISABLED_VALUES.has(lowered)) return null;
    if (trimmed !== '') return trimmed;
  }
  return join(tmpdir(), 'dsh-bridge', 'read-guard-metrics.jsonl');
}

/** 追加一行紧凑 JSON；任何 I/O 异常静默吞掉，绝不抛错。 */
export function recordReadGuardMetric(entry, env = process.env) {
  try {
    const metricsPath = resolveReadGuardMetricsPath(env);
    if (!metricsPath) return false;
    const source = entry && typeof entry === 'object' ? entry : {};
    const rawRecord = {
      ts: source.ts !== undefined && source.ts !== null ? source.ts : Date.now(),
      cid: source.cid,
      action: source.action,
      ext: source.ext,
      bytes: source.bytes,
      pathHash: source.pathHash,
      rangedSpan: source.rangedSpan,
    };
    const record = {};
    for (const field of METRIC_FIELDS) {
      const value = rawRecord[field];
      if (value !== undefined && value !== null) record[field] = value;
    }
    mkdirSync(dirname(metricsPath), { recursive: true });
    appendFileSync(metricsPath, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 轻量统计误拦率。对每个 deny 记录，看同一 cid + pathHash 在 windowMs 内
 * （下一条同键 deny 之前）的 allow_ranged：
 * - 出现即计入 recoveredByRangeCount，并按该 deny 的原文件 bytes 估算节省；
 * - 单次 rangedSpan >= 500、累计 >= 500 或连续 >= 3 次 allow_ranged 视为潜在误拦。
 */
export function summarizeReadGuardMetrics(records, options = {}) {
  const rows = Array.isArray(records)
    ? records.filter((record) => record && typeof record === 'object' && !Array.isArray(record))
    : [];
  const requestedWindow = Number(options && options.windowMs);
  const windowMs = Number.isFinite(requestedWindow) && requestedWindow >= 0
    ? requestedWindow
    : DEFAULT_WINDOW_MS;

  let deniedCount = 0;
  let denyRangedOversizeCount = 0;
  let denyDuplicateReadCount = 0;
  let allowSmallCount = 0;
  let allowRangedCount = 0;
  let allowMediaCount = 0;
  let allowBypassCount = 0;
  let allowStatErrorCount = 0;
  let allowFullEscapeCount = 0;

  for (const record of rows) {
    switch (record.action) {
      case 'deny':
        deniedCount += 1;
        break;
      case 'deny_ranged_oversize':
        denyRangedOversizeCount += 1;
        break;
      case 'deny_duplicate_read':
        denyDuplicateReadCount += 1;
        break;
      case 'allow_small':
        allowSmallCount += 1;
        break;
      case 'allow_ranged':
        allowRangedCount += 1;
        break;
      case 'allow_media':
        allowMediaCount += 1;
        break;
      case 'allow_bypass':
        allowBypassCount += 1;
        break;
      case 'allow_stat_error':
        allowStatErrorCount += 1;
        break;
      case 'allow_full_escape':
        allowFullEscapeCount += 1;
        break;
      default:
        break;
    }
  }

  const indexed = rows.map((record, index) => ({
    record,
    index,
    time: toEpochMs(record.ts),
    key: `${record.cid ?? ''}\u0000${record.pathHash ?? ''}`,
  }));
  indexed.sort((a, b) => {
    if (a.time !== null && b.time !== null) return a.time - b.time || a.index - b.index;
    if (a.time !== null) return -1;
    if (b.time !== null) return 1;
    return a.index - b.index;
  });

  let recoveredByRangeCount = 0;
  let potentialFalsePositiveCount = 0;
  let savedBytesEstimate = 0;

  for (let i = 0; i < indexed.length; i += 1) {
    const current = indexed[i];
    if (current.record.action !== 'deny') continue;
    let recovered = false;
    let potentialFalsePositive = false;
    let cumulativeSpan = 0;
    let consecutiveRanges = 0;

    for (let j = i + 1; j < indexed.length; j += 1) {
      const next = indexed[j];
      if (next.key !== current.key) continue;
      if (next.record.action === 'deny') break;
      if (current.time !== null && next.time !== null && next.time - current.time > windowMs) break;
      if (next.record.action === 'allow_ranged') {
        recovered = true;
        const span = Number(next.record.rangedSpan);
        const validSpan = Number.isFinite(span) && span >= 0 ? span : 0;
        cumulativeSpan += validSpan;
        consecutiveRanges += 1;
        if (validSpan >= 500 || cumulativeSpan >= 500 || consecutiveRanges >= 3) {
          potentialFalsePositive = true;
        }
      } else {
        consecutiveRanges = 0;
      }
    }

    if (recovered) {
      recoveredByRangeCount += 1;
      const bytes = Number(current.record.bytes);
      if (Number.isFinite(bytes) && bytes > 0) savedBytesEstimate += bytes;
    }
    if (potentialFalsePositive) potentialFalsePositiveCount += 1;
  }

  const totalCalls = rows.length;
  return {
    totalCalls,
    deniedCount,
    denyRangedOversizeCount,
    denyDuplicateReadCount,
    allowSmallCount,
    allowRangedCount,
    allowMediaCount,
    allowBypassCount,
    allowStatErrorCount,
    allowFullEscapeCount,
    denyRate: totalCalls > 0 ? deniedCount / totalCalls : 0,
    recoveredByRangeCount,
    potentialFalsePositiveCount,
    estimatedFalsePositiveRate: deniedCount > 0 ? potentialFalsePositiveCount / deniedCount : 0,
    savedBytesEstimate,
  };
}

/* ------------------------------------------------------------------ *
 * PreToolUse 钩子入口（hooks.json: ^read_file$ → node ./bin/read-guard.mjs）
 * ------------------------------------------------------------------ */

function extractReadFilePath(toolCall) {
  const args = readArgs(toolCall);
  const raw = args.Path ?? args.path;
  if (raw == null) return '';
  return String(raw).trim();
}

/**
 * 严格 protojson：顶层只返回 decision/reason。
 * 放行（含开关关闭、无范围参数命中以外的所有 allow 分支）必须 `{"decision":"allow"}`；
 * 拦截返回 `{"decision":"deny","reason":...}`。非 read_file 工具 fail-open 为 allow。
 */
export function handleReadGuardCli(input = {}, env = process.env, deps = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const conversationId =
    safeInput.conversationId ??
    safeInput.conversation_id ??
    safeInput.sessionId ??
    safeInput.session_id;
  const guard = evaluateReadFileGuard(safeInput.toolCall, env, deps, conversationId);
  if (!guard) return { decision: 'allow' };
  recordReadGuardMetric(
    {
      cid: conversationId,
      action: guard.action,
      ext: guard.ext,
      bytes: guard.bytes,
      pathHash: hashFilePath(extractReadFilePath(safeInput.toolCall)),
      rangedSpan: guard.rangedSpan,
    },
    env,
  );
  if (guard.decision === 'deny') {
    return { decision: 'deny', reason: guard.reason };
  }
  return { decision: 'allow' };
}

function main() {
  let raw = '';
  try {
    raw = readFileSyncFs(0, 'utf8');
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
    return undefined;
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
    return undefined;
  }

  let payload;
  try {
    payload = handleReadGuardCli(input, process.env);
  } catch {
    payload = { decision: 'allow' };
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  return undefined;
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    main();
  } catch {
    try {
      process.stdout.write('{"decision":"allow"}\n');
    } catch {
      /* stdout already gone */
    }
  }
}
