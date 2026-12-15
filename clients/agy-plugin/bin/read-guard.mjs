/**
 * W2 read_file guard（零依赖 ESM）。
 *
 * 拦截 AGY 原生 read_file 对 >16KB 非多媒体文件的「无范围整读」，引导改用
 * quick_outline / batch_search 定位后带 StartLine/EndLine（单次 ≤200 行）分段读。
 * 所有判定 fail-open：路径为空、stat 失败或非普通文件一律放行。
 * 误拦率观测写入 JSONL（默认 tmpdir/dsh-bridge/read-guard-metrics.jsonl），
 * 只记录 pathHash（sha256 前 12 位）绝不落绝对路径。
 */
import { appendFileSync, mkdirSync, statSync as fsStatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';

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

const DEFAULT_MAX_BYTES = 16384;
const DEFAULT_WINDOW_MS = 120_000;
const METRIC_FIELDS = ['ts', 'cid', 'action', 'ext', 'bytes', 'pathHash', 'rangedSpan'];

function normalizeFlag(value) {
  return value == null ? '' : String(value).trim().toLowerCase();
}

/** 一键退回开关：默认开启；off/0/false/no/disabled（去空白大小写不敏感）时关闭。 */
export function isReadGuardEnabled(env = process.env) {
  const raw = normalizeFlag(env && env.DSH_BRIDGE_HOOK_READ_GUARD);
  return !DISABLED_VALUES.has(raw);
}

/** 阈值默认 16384 字节；非有限数回退默认；<= 0 返回 0（视为关闭）。 */
export function getReadGuardMaxBytes(env = process.env) {
  const raw = env && env.DSH_BRIDGE_READ_GUARD_MAX_BYTES;
  if (raw == null || String(raw).trim() === '') return DEFAULT_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_BYTES;
  return parsed <= 0 ? 0 : parsed;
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

/**
 * @param {{name?: string, args?: Record<string, unknown>} | null | undefined} toolCall
 * @param {Record<string, string | undefined>} [env]
 * @param {{statSync?: (path: string) => {isFile?: () => boolean, size?: number}}} [deps]
 * @returns {null | {decision: 'allow' | 'deny', action: string, ext: string, [key: string]: unknown}}
 */
export function evaluateReadFileGuard(toolCall, env = process.env, deps = {}) {
  const name = String(toolCall && toolCall.name != null ? toolCall.name : '').trim().toLowerCase();
  if (name !== 'read_file') return null;

  const args = readArgs(toolCall);
  const filePath = readStringArg(args, 'Path', 'path');
  const ext = filePath ? extname(filePath).toLowerCase() : '';
  const maxBytes = getReadGuardMaxBytes(env);

  if (!isReadGuardEnabled(env) || maxBytes <= 0) {
    return { decision: 'allow', action: 'allow_bypass', ext, maxBytes };
  }

  const startLine = readIntegerArg(args, 'StartLine', 'startLine');
  const endLine = readIntegerArg(args, 'EndLine', 'endLine');
  const byteOffset = readIntegerArg(args, 'ByteOffset', 'byteOffset');
  const validStart = startLine !== null && startLine >= 1;
  const validEnd = endLine !== null && endLine >= 1;
  const validByteOffset = byteOffset !== null && byteOffset >= 0;
  if (validStart || validEnd || validByteOffset) {
    const result = { decision: 'allow', action: 'allow_ranged', ext };
    if (validStart && validEnd && endLine >= startLine) {
      result.rangedSpan = endLine - startLine + 1;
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
  if (bytes <= maxBytes) {
    return { decision: 'allow', action: 'allow_small', ext, bytes, maxBytes };
  }

  const fileName = basename(filePath);
  const reason =
    `[dsh-bridge read-guard] 拒绝无范围整读大文件 ${fileName}（当前 ${formatKb(bytes)}KB，阈值 ${formatKb(maxBytes)}KB）。` +
    '请先用 quick_outline 或 batch_search 定位目标片段，再用带 StartLine/EndLine 的 read_file 分段读取（单次 ≤200 行）；' +
    '如需关闭本拦截，设置 DSH_BRIDGE_HOOK_READ_GUARD=off。';
  return { decision: 'deny', action: 'deny', ext, bytes, maxBytes, reason };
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
  let allowSmallCount = 0;
  let allowRangedCount = 0;
  let allowMediaCount = 0;
  let allowBypassCount = 0;
  let allowStatErrorCount = 0;

  for (const record of rows) {
    switch (record.action) {
      case 'deny':
        deniedCount += 1;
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
    allowSmallCount,
    allowRangedCount,
    allowMediaCount,
    allowBypassCount,
    allowStatErrorCount,
    denyRate: totalCalls > 0 ? deniedCount / totalCalls : 0,
    recoveredByRangeCount,
    potentialFalsePositiveCount,
    estimatedFalsePositiveRate: deniedCount > 0 ? potentialFalsePositiveCount / deniedCount : 0,
    savedBytesEstimate,
  };
}
