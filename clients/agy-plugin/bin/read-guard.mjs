/**
 * W2 read_file guard（零依赖 ESM）。
 *
 * 拦截 AGY 原生 read_file 对 >16KB 非多媒体文件的「无范围整读」，引导改用
 * quick_outline / batch_search 定位后带 StartLine/EndLine（单次 ≤200 行）分段读。
 * 所有判定 fail-open：路径为空、stat 失败或非普通文件一律放行。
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
  statSync as fsStatSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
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

/**
 * 范围读取字节上限：默认与 getReadGuardMaxBytes(env) 一致（16384）；
 * 非有限数回退默认；<= 0 表示关闭范围字节上限。
 */
export function getReadGuardRangedMaxBytes(env = process.env) {
  const raw = env && env.DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES;
  if (raw == null || String(raw).trim() === '') return getReadGuardMaxBytes(env);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return getReadGuardMaxBytes(env);
  return parsed <= 0 ? 0 : parsed;
}

/** 同会话重复读取未修改文件去重：默认开启；off/0/false/no/disabled 关闭。 */
export function isReadGuardDedupEnabled(env = process.env) {
  const raw = normalizeFlag(env && env.DSH_BRIDGE_READ_GUARD_DEDUP);
  return !DISABLED_VALUES.has(raw);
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

function resolveReadGuardSessionKey(env) {
  const primary = env && env.DSH_BRIDGE_SESSION_ID;
  const secondary = env && env.ANTIGRAVITY_CONVERSATION_ID;
  const primaryText = primary == null ? '' : String(primary).trim();
  const secondaryText = secondary == null ? '' : String(secondary).trim();
  return primaryText || secondaryText || 'default';
}

/** 会话状态文件：~/.dsh/read-guard-state/<shortHash(sessionKey)>.json（绝不落原始 sessionKey）。 */
export function resolveReadGuardStatePath(sessionKey) {
  const short = hashFilePath(sessionKey);
  return join(homedir(), '.dsh', 'read-guard-state', `${short}.json`);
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

function loadSessionState(store, sessionKey) {
  try {
    if (!store) {
      const raw = readFileSyncFs(resolveReadGuardStatePath(sessionKey), 'utf8');
      return toStateObject(raw);
    }
    if (typeof store.get === 'function') return toStateObject(store.get(sessionKey));
    if (typeof store.read === 'function') return toStateObject(store.read(sessionKey));
    if (typeof store.load === 'function') return toStateObject(store.load(sessionKey));
    return toStateObject(store[sessionKey]);
  } catch {
    return {};
  }
}

function saveSessionState(store, sessionKey, state) {
  try {
    if (!store) {
      const statePath = resolveReadGuardStatePath(sessionKey);
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, JSON.stringify(state), 'utf8');
      return true;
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

function rangeOverlapRatio(range, mergedRanges) {
  const [requestStart, requestEnd] = range;
  if (requestEnd === Infinity) return isRangeFullyCovered(range, mergedRanges) ? 1 : 0;
  const requestedLength = requestEnd - requestStart + 1;
  if (!(requestedLength > 0)) return 1;
  let covered = 0;
  for (const [start, end] of mergedRanges) {
    if (start > requestEnd || (end !== Infinity && end < requestStart)) continue;
    const overlapStart = Math.max(start, requestStart);
    const overlapEnd = end === Infinity ? requestEnd : Math.min(end, requestEnd);
    if (overlapEnd >= overlapStart) covered += overlapEnd - overlapStart + 1;
  }
  return covered / requestedLength;
}

function isDuplicateLineRange(range, existingRanges) {
  const merged = mergeLineRanges(existingRanges);
  if (merged.length === 0) return false;
  if (isRangeFullyCovered(range, merged)) return true;
  return rangeOverlapRatio(range, merged) >= 0.8;
}

function buildDuplicateReadReason(filePath, requestRange) {
  const fileName = basename(filePath);
  const [start, end] = requestRange;
  const label = end === Infinity ? `第 ${start} 行至文件尾` : `第 ${start}-${end} 行`;
  return (
    `[dsh-bridge read-guard] 本会话已读取过未修改文件 ${fileName} 的该片段（${label}），请勿重复读取；` +
    '如需读取其它片段请调整 StartLine/EndLine，如需关闭去重设置 DSH_BRIDGE_READ_GUARD_DEDUP=off。'
  );
}

/**
 * 读取同会话同文件的去重快照。返回 true 表示命中重复读取（调用方应 deny）。
 * 任何读写/解析失败都静默降级为放行，绝不阻塞工具调用。
 */
function checkAndUpdateReadGuardDedup({ filePath, env, deps, stat, requestRange }) {
  if (!isReadGuardDedupEnabled(env)) return false;
  if (!filePath || !requestRange) return false;
  if (!stat) return false;
  const mtimeMs = Number(stat.mtimeMs);
  const size = Number(stat.size);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(size)) return false;

  const sessionKey = resolveReadGuardSessionKey(env);
  const store = deps && deps.stateStore && (typeof deps.stateStore === 'object' || typeof deps.stateStore === 'function')
    ? deps.stateStore
    : null;
  const state = loadSessionState(store, sessionKey);
  const pathHash = hashFilePath(filePath);
  const existing =
    state[pathHash] && typeof state[pathHash] === 'object' && !Array.isArray(state[pathHash])
      ? state[pathHash]
      : null;

  const sameSnapshot =
    existing &&
    Number(existing.mtimeMs) === mtimeMs &&
    Number(existing.size) === size;
  if (sameSnapshot) {
    const ranges = normalizeLineRanges(existing.ranges);
    if (isDuplicateLineRange(requestRange, ranges)) return true;
    state[pathHash] = {
      mtimeMs,
      size,
      ranges: mergeLineRanges([...ranges, requestRange]),
    };
    saveSessionState(store, sessionKey, state);
    return false;
  }

  // 文件不存在旧记录，或 mtime/size 已变化（编辑后重读）：清空旧记录并记录本次读取。
  state[pathHash] = {
    mtimeMs,
    size,
    ranges: mergeLineRanges([requestRange]),
  };
  saveSessionState(store, sessionKey, state);
  return false;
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

/**
 * @param {{name?: string, args?: Record<string, unknown>} | null | undefined} toolCall
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   statSync?: (path: string) => {isFile?: () => boolean, size?: number, mtimeMs?: number},
 *   readFileSync?: (path: string) => string | Buffer | Uint8Array,
 *   stateStore?: Map<string, unknown> | Record<string, unknown> | { get?: Function, set?: Function },
 * }} [deps]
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
        });
        if (duplicate) {
          return {
            decision: 'deny',
            action: 'deny_duplicate_read',
            ext,
            reason: buildDuplicateReadReason(filePath, requestedRange),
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
  if (bytes <= maxBytes) {
    const duplicate = checkAndUpdateReadGuardDedup({
      filePath,
      env,
      deps,
      stat,
      requestRange: [1, Infinity],
    });
    if (duplicate) {
      return {
        decision: 'deny',
        action: 'deny_duplicate_read',
        ext,
        reason: buildDuplicateReadReason(filePath, [1, Infinity]),
      };
    }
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
  let denyRangedOversizeCount = 0;
  let denyDuplicateReadCount = 0;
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
  const guard = evaluateReadFileGuard(safeInput.toolCall, env, deps);
  if (!guard) return { decision: 'allow' };
  recordReadGuardMetric(
    {
      cid: safeInput.conversationId,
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
