/**
 * `token-estimator.mjs` — L1/L2 Token 估算与归因。
 *
 * 零外部依赖确定性估算器（o200k_base 风格启发式）：
 * 分别统计 ASCII 英文单词/数字、代码符号与标点、空白/缩进、CJK 汉字/全角字符、
 * 其他多字节 Unicode，再汇总为整数 token 估算值。
 *
 * L1/L2 归因口径：
 * - L1_usage：调用方给了上游真实 `usage` 且 `inputTokens + outputTokens > 0`，
 *   5 维 token 使用 `normaliseUsage(usage)`，同时保留 L2 估算作为参考字段与误差率；
 * - L2_estimate：没有可用 usage（缺失或全为 0）时自动回退，全部用 L2 估算填充。
 *
 * 本文件不含任何本机绝对路径。
 */
import { normaliseUsage } from './unified-ledger.mjs';

/** 每条消息的固定 framing 开销（role/content 分隔 token）。 */
export const MESSAGE_FRAMING_TOKENS = 4;
/** 整段对话的固定 priming 开销。 */
export const CONVERSATION_PRIMING_TOKENS = 3;

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function toNonNegativeInt(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.trunc(numeric);
}

/**
 * @param {number} cp
 * @returns {boolean}
 */
function isAsciiAlnum(cp) {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
}

/**
 * @param {number} cp
 * @returns {boolean}
 */
function isAsciiWhitespace(cp) {
  return cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0b || cp === 0x0c;
}

/**
 * @param {number} cp
 * @returns {boolean}
 */
function isAsciiPunct(cp) {
  return cp >= 0x21 && cp <= 0x7e && !isAsciiAlnum(cp);
}

/**
 * CJK 汉字、假名、谚文、全角符号与标点。
 *
 * @param {number} cp
 * @returns {boolean}
 */
function isCjkOrFullWidth(cp) {
  return (
    (cp >= 0x2e80 && cp <= 0x303f) || // CJK radicals, symbols & punctuation (含全角空格)
    (cp >= 0x3040 && cp <= 0x30ff) || // hiragana / katakana
    (cp >= 0x3100 && cp <= 0x31ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified ideographs
    (cp >= 0xac00 && cp <= 0xd7af) || // hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xff00 && cp <= 0xffef) // fullwidth forms
  );
}

/**
 * 确定性估算一段文本的 token 数（o200k_base 风格启发式）。
 *
 * 空值（null / undefined / ''）返回 0；其余按字符类别累计权重后向上取整。
 *
 * @param {unknown} text
 * @param {Record<string, unknown>} [options] 预留选项（当前不改变默认权重）
 * @returns {number}
 */
export function estimateTokens(text, options = {}) {
  if (text === null || text === undefined) return 0;
  const source = typeof text === 'string' ? text : String(text);
  if (source === '') return 0;
  void options;

  let tokens = 0;
  let i = 0;
  while (i < source.length) {
    const cp = source.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;

    // 1) ASCII 英文单词 / 数字（下划线并入单词）
    if (isAsciiAlnum(cp) || cp === 0x5f) {
      const start = i;
      while (i < source.length) {
        const current = source.codePointAt(i);
        if (isAsciiAlnum(current) || current === 0x5f) i += 1;
        else break;
      }
      const length = i - start;
      if (/^[0-9]+$/.test(source.slice(start, i))) {
        tokens += Math.max(1, Math.ceil(length / 3));
      } else {
        tokens += Math.max(1, Math.ceil(length / 4));
      }
      continue;
    }

    // 2) 空白 / 缩进：换行约 1 token，非换行空白每 4 字符约 1 token
    if (isAsciiWhitespace(cp)) {
      const start = i;
      while (i < source.length && isAsciiWhitespace(source.codePointAt(i))) i += 1;
      const run = source.slice(start, i);
      const newlines = (run.match(/\r\n|\r|\n/g) ?? []).length;
      const nonNewline = run.replace(/[\r\n]/g, '').length;
      tokens += newlines + nonNewline / 4;
      continue;
    }

    // 3) 代码符号与标点：连续符号按 2 个约 1 token
    if (isAsciiPunct(cp)) {
      let count = 0;
      while (i < source.length) {
        const current = source.codePointAt(i);
        if (isAsciiPunct(current) && !isAsciiAlnum(current)) {
          count += 1;
          i += 1;
        } else {
          break;
        }
      }
      tokens += count / 2;
      continue;
    }

    // 4) CJK 汉字 / 全角字符：约 1 字 1 token
    if (isCjkOrFullWidth(cp)) {
      tokens += 1;
      i += width;
      continue;
    }

    // 5) 其他多字节 Unicode：BMP 约 1 token，补充平面（emoji 等）约 2 token
    tokens += width === 2 ? 2 : 1;
    i += width;
  }

  const rounded = Math.ceil(tokens);
  return rounded > 0 ? rounded : 0;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeJsonStringify(value) {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : '';
  } catch {
    return '';
  }
}

/**
 * 计算消息数组（`{ role, content, toolCalls? }`）的估算 token，含固定 framing 开销。
 *
 * @param {unknown} messages
 * @param {{ framingTokens?: number, primingTokens?: number }} [options]
 * @returns {number}
 */
export function estimateMessagesTokens(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  const opts = options && typeof options === 'object' ? options : {};
  const framingTokens = toNonNegativeInt(opts.framingTokens, MESSAGE_FRAMING_TOKENS);
  const primingTokens = toNonNegativeInt(opts.primingTokens, CONVERSATION_PRIMING_TOKENS);

  let total = primingTokens;
  for (const message of messages) {
    total += framingTokens;
    if (!message || typeof message !== 'object') continue;
    total += estimateTokens(message.role);
    const content = message.content;
    if (typeof content === 'string') {
      total += estimateTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === 'string') {
          total += estimateTokens(part);
        } else if (part && typeof part === 'object') {
          if (typeof part.text === 'string') total += estimateTokens(part.text);
          else if (typeof part.content === 'string') total += estimateTokens(part.content);
          else total += estimateTokens(safeJsonStringify(part));
        }
      }
    } else if (content !== null && content !== undefined) {
      total += estimateTokens(typeof content === 'string' ? content : safeJsonStringify(content));
    }
    const toolCalls = message.toolCalls ?? message.tool_calls;
    if (toolCalls !== null && toolCalls !== undefined) {
      total += estimateTokens(typeof toolCalls === 'string' ? toolCalls : safeJsonStringify(toolCalls));
    }
  }
  return Math.max(0, Math.trunc(total));
}

/**
 * 单次模型请求的 L1/L2 token 归因。
 *
 * 若 `usage` 存在且 `inputTokens + outputTokens > 0`，走 `L1_usage` 并使用
 * `normaliseUsage(usage)` 的 5 维真实口径；同时输出 L2 的 `estimatedInputTokens` /
 * `estimatedOutputTokens` 与 `estimationErrorRatio` 作为归因参考。
 * 否则自动回退 `L2_estimate`，用本地确定性估算填充 `inputTokens` /
 * `uncachedInputTokens` / `outputTokens`（`cachedInputTokens=0`、
 * `reasoningOutputTokens=0`），`estimationErrorRatio` 记 null（无真实基线可比）。
 *
 * @param {{
 *   usage?: unknown,
 *   promptText?: unknown,
 *   completionText?: unknown,
 *   messages?: unknown,
 *   model?: unknown
 * }} [input]
 * @returns {{
 *   sourceLayer: 'L1_usage'|'L2_estimate',
 *   inputTokens: number,
 *   cachedInputTokens: number,
 *   uncachedInputTokens: number,
 *   reasoningOutputTokens: number,
 *   outputTokens: number,
 *   estimatedInputTokens: number,
 *   estimatedOutputTokens: number,
 *   estimationErrorRatio: number|null,
 *   model: string|null
 * }}
 */
export function attributeRequestTokens(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const normalized = source.usage !== null && source.usage !== undefined ? normaliseUsage(source.usage) : null;

  const promptTokens =
    Array.isArray(source.messages) && source.messages.length > 0
      ? estimateMessagesTokens(source.messages)
      : estimateTokens(source.promptText);
  const completionTokens = estimateTokens(source.completionText);
  const model =
    typeof source.model === 'string' && source.model.trim() !== '' ? source.model.trim() : null;

  const hasL1 = normalized !== null && normalized.inputTokens + normalized.outputTokens > 0;
  if (hasL1) {
    const actualTotal = normalized.inputTokens + normalized.outputTokens;
    const estimatedTotal = promptTokens + completionTokens;
    const estimationErrorRatio =
      actualTotal > 0 ? Number((Math.abs(estimatedTotal - actualTotal) / actualTotal).toFixed(4)) : 0;
    return {
      sourceLayer: 'L1_usage',
      inputTokens: normalized.inputTokens,
      cachedInputTokens: normalized.cachedInputTokens,
      uncachedInputTokens: normalized.uncachedInputTokens,
      reasoningOutputTokens: normalized.reasoningOutputTokens,
      outputTokens: normalized.outputTokens,
      estimatedInputTokens: promptTokens,
      estimatedOutputTokens: completionTokens,
      estimationErrorRatio,
      model,
    };
  }

  return {
    sourceLayer: 'L2_estimate',
    inputTokens: promptTokens,
    cachedInputTokens: 0,
    uncachedInputTokens: promptTokens,
    reasoningOutputTokens: 0,
    outputTokens: completionTokens,
    estimatedInputTokens: promptTokens,
    estimatedOutputTokens: completionTokens,
    estimationErrorRatio: null,
    model,
  };
}
