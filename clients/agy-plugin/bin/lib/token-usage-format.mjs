/**
 * Token usage formatting & extraction helpers for AGY native sessions
 * (Backlog-1 route 1: PostInvocation token usage visualization).
 *
 * Pure ESM, zero external dependencies. Consumed by
 * `agy-plugin/bin/hook-post-invocation.mjs` and its tests.
 */

const TOKEN_MODES = new Set(['both', 'step', 'turn', 'off']);
const OFF_ALIASES = new Set(['off', '0', 'false', 'no', 'disabled']);
const DEFAULT_LABEL = '模型调用';

/**
 * Normalize the token usage display mode.
 * Accepted: `both` (default) | `turn` | `step` | `off`.
 * Off aliases: `0` | `false` | `no` | `disabled`.
 * Unknown values fall back to `both`.
 *
 * @param {unknown} raw
 * @returns {'both' | 'step' | 'turn' | 'off'}
 */
export function normalizeTokenMode(raw) {
  if (raw === undefined || raw === null) return 'both';
  const text = String(raw).trim().toLowerCase();
  if (text === '') return 'both';
  if (TOKEN_MODES.has(text)) return text;
  if (OFF_ALIASES.has(text)) return 'off';
  return 'both';
}

/**
 * Coerce an arbitrary value into a non-negative finite number (else 0).
 *
 * @param {unknown} value
 * @returns {number}
 */
function toNonNegativeFinite(value) {
  let numeric;
  if (typeof value === 'number') {
    numeric = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    numeric = Number(value);
  } else {
    return 0;
  }
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

/**
 * Token counts are non-negative finite integers.
 *
 * @param {unknown} value
 * @returns {number}
 */
function sanitizeTokenCount(value) {
  return Math.round(toNonNegativeFinite(value));
}

/**
 * Compact human token count:
 *   < 1000        -> integer as-is (`856`)
 *   1_000..999_999 -> one decimal + `k` (`42.1k`, `1.2k`)
 *   >= 1_000_000   -> two decimals + `M` (`1.25M`)
 *
 * @param {unknown} n
 * @returns {string}
 */
export function formatCompactTokens(n) {
  const value = sanitizeTokenCount(n);
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

/**
 * Compute the token usage metrics using the agreed accounting:
 *   totalInput = cacheReadTokens + newInputTokens
 *   hitRate    = cacheReadTokens / totalInput (percentage; 0 when no input)
 * Cold start / fully invalidated cache (cacheRead 0, new input > 0) yields 0%.
 *
 * @param {{ inputTokens?: unknown, cacheReadTokens?: unknown, outputTokens?: unknown }} [usage]
 * @returns {{ cacheReadTokens: number, newInputTokens: number, outputTokens: number, totalInputTokens: number, hitRatePct: number }}
 */
export function computeTokenMetrics(usage = {}) {
  const src = usage && typeof usage === 'object' ? usage : {};
  const cacheReadTokens = sanitizeTokenCount(src.cacheReadTokens ?? src.cache_read_tokens);
  const newInputTokens = sanitizeTokenCount(src.inputTokens ?? src.input_tokens);
  const outputTokens = sanitizeTokenCount(src.outputTokens ?? src.output_tokens);
  const totalInputTokens = cacheReadTokens + newInputTokens;
  const hitRatePct = totalInputTokens > 0
    ? (cacheReadTokens / totalInputTokens) * 100
    : 0;
  return { cacheReadTokens, newInputTokens, outputTokens, totalInputTokens, hitRatePct };
}

/**
 * Colored cache-hit indicator dot.
 *   totalInputTokens <= 0 -> ⚪
 *   hitRatePct >= 80      -> 🟢
 *   hitRatePct >= 50      -> 🟡
 *   otherwise             -> 🔴
 *
 * @param {unknown} hitRatePct
 * @param {unknown} totalInputTokens
 * @returns {'⚪' | '🟢' | '🟡' | '🔴'}
 */
export function renderHitIndicator(hitRatePct, totalInputTokens) {
  if (toNonNegativeFinite(totalInputTokens) <= 0) return '⚪';
  const hitRate = toNonNegativeFinite(hitRatePct);
  if (hitRate >= 80) return '🟢';
  if (hitRate >= 50) return '🟡';
  return '🔴';
}

/**
 * 10-cell mini progress bar for the cache-hit rate.
 *
 * @param {unknown} hitRatePct
 * @param {number} [width=10]
 * @returns {string}
 */
export function renderMiniBar(hitRatePct, width = 10) {
  const numericWidth = width === undefined || width === null ? 10 : Number(width);
  const cells = Number.isFinite(numericWidth) && numericWidth >= 0
    ? Math.floor(numericWidth)
    : 10;
  const hitRate = toNonNegativeFinite(hitRatePct);
  const filled = Math.max(0, Math.min(cells, Math.round((hitRate / 100) * cells)));
  return '█'.repeat(filled) + '░'.repeat(cells - filled);
}

/**
 * Render the subtle footer-style usage line, e.g.
 *   🟢 模型调用 · 缓存 `42.1k` · 新输入 `1.2k` · 输出 `856` · 命中 `97.2%`
 *   🟢 本轮汇总（4步） · 缓存 `152.4k` · 新输入 `18.2k` · 输出 `4.5k` · 命中 `89.3%`
 * When total input > 0 and hit rate < 50%, appends ` · ⚠ 缓存低命中`.
 *
 * @param {{ label?: string, metrics?: Record<string, unknown>, stepCount?: number }} [input]
 * @returns {string}
 */
export function formatUsageMarkdown({ label, metrics, stepCount } = {}) {
  const src = metrics && typeof metrics === 'object' ? metrics : {};
  const cacheReadTokens = sanitizeTokenCount(src.cacheReadTokens);
  const newInputTokens = sanitizeTokenCount(src.newInputTokens);
  const outputTokens = sanitizeTokenCount(src.outputTokens);
  const derivedTotal = cacheReadTokens + newInputTokens;
  const providedTotal = src.totalInputTokens === undefined || src.totalInputTokens === null
    ? Number.NaN
    : sanitizeTokenCount(src.totalInputTokens);
  const totalInputTokens = derivedTotal > 0
    ? derivedTotal
    : (Number.isFinite(providedTotal) ? providedTotal : 0);

  let hitRatePct = 0;
  if (totalInputTokens > 0) {
    const rawHit = src.hitRatePct;
    const hasHit = rawHit !== undefined
      && rawHit !== null
      && rawHit !== ''
      && Number.isFinite(Number(rawHit));
    hitRatePct = hasHit
      ? Math.min(100, toNonNegativeFinite(Number(rawHit)))
      : (cacheReadTokens / totalInputTokens) * 100;
  }

  const rawLabel = typeof label === 'string' ? label.trim() : '';
  const baseLabel = rawLabel || DEFAULT_LABEL;
  const numericSteps = typeof stepCount === 'number' ? stepCount : Number(stepCount);
  const steps = Number.isFinite(numericSteps) ? Math.floor(numericSteps) : 0;
  const heading = steps > 1 ? `${baseLabel}（${steps}步）` : baseLabel;

  const indicator = renderHitIndicator(hitRatePct, totalInputTokens);
  const line = `${indicator} ${heading} · 缓存 \`${formatCompactTokens(cacheReadTokens)}\` · 新输入 \`${formatCompactTokens(newInputTokens)}\` · 输出 \`${formatCompactTokens(outputTokens)}\` · 命中 \`${hitRatePct.toFixed(1)}%\``;
  if (totalInputTokens > 0 && hitRatePct < 50) return `${line} · ⚠ 缓存低命中`;
  return line;
}

/**
 * Tolerantly parse transcript.jsonl into JSON objects, skipping bad lines.
 *
 * @param {unknown} transcriptText
 * @returns {Record<string, unknown>[]}
 */
function parseTranscriptEvents(transcriptText) {
  const text = typeof transcriptText === 'string'
    ? transcriptText.replace(/^\uFEFF/, '')
    : '';
  const events = [];
  if (text === '') return events;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed);
      }
    } catch {
      // Tolerate truncated / corrupt transcript lines.
    }
  }
  return events;
}

function readPlannerUsage(ev) {
  return {
    cacheReadTokens: ev.cache_read_tokens ?? ev.cacheReadTokens,
    inputTokens: ev.input_tokens ?? ev.inputTokens,
    outputTokens: ev.output_tokens ?? ev.outputTokens,
  };
}

function readStepIndex(ev) {
  const raw = ev.step_index ?? ev.stepIndex;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Whether a PLANNER_RESPONSE carries visible model text output.
 * Inspects `ev.content ?? ev.text ?? ev.message`: a non-empty string returns
 * true; an array returns true when any item is a non-empty string or carries
 * a non-empty `text` / `content` string. Pure thinking / tool-call steps
 * without visible text yield false.
 *
 * @param {Record<string, unknown> | null | undefined} ev
 * @returns {boolean}
 */
function hasVisibleModelOutput(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const raw = ev.content ?? ev.text ?? ev.message;
  if (typeof raw === 'string') return raw.trim().length > 0;
  if (!Array.isArray(raw)) return false;
  return raw.some((item) => {
    if (typeof item === 'string') return item.trim().length > 0;
    if (!item || typeof item !== 'object') return false;
    if (typeof item.text === 'string' && item.text.trim().length > 0) return true;
    if (typeof item.content === 'string' && item.content.trim().length > 0) return true;
    return false;
  });
}

/**
 * Build a compact per-line summary for one parsed transcript event.
 * Stores only what invocation usage reconstruction needs (never raw content).
 *
 * @param {Record<string, unknown>} event
 * @param {number} index Event index among valid JSON object lines.
 * @returns {{ index: number, kind: 'planner' | 'user' | 'other', [key: string]: unknown }}
 */
function summarizeTranscriptEvent(event, index) {
  if (event.type === 'PLANNER_RESPONSE') {
    const metrics = computeTokenMetrics(readPlannerUsage(event));
    const toolCalls = event.tool_calls ?? event.toolCalls;
    return {
      index,
      kind: 'planner',
      stepIndex: readStepIndex(event),
      isFinal: Array.isArray(toolCalls) ? toolCalls.length === 0 : true,
      hasUsage: metrics.cacheReadTokens > 0
        || metrics.newInputTokens > 0
        || metrics.outputTokens > 0,
      hasVisibleText: hasVisibleModelOutput(event),
      usage: {
        cacheReadTokens: metrics.cacheReadTokens,
        newInputTokens: metrics.newInputTokens,
        outputTokens: metrics.outputTokens,
      },
    };
  }
  if (event.type === 'USER_INPUT') return { index, kind: 'user' };
  return { index, kind: 'other' };
}

/**
 * Parse one transcript.jsonl line into a compact summary entry.
 * Mirrors `parseTranscriptEvents` tolerance: blank / corrupt / non-object lines
 * yield `null` and must not consume an event index.
 *
 * @param {unknown} rawLine
 * @param {number} index Event index to assign when the line is a valid event.
 * @returns {{ index: number, kind: 'planner' | 'user' | 'other', [key: string]: unknown } | null}
 */
export function summarizeTranscriptLine(rawLine, index = 0) {
  if (typeof rawLine !== 'string') return null;
  const line = rawLine.trim();
  if (line === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return summarizeTranscriptEvent(parsed, index);
}

function metricsFromSummaryEntry(entry) {
  const usage = entry && entry.usage && typeof entry.usage === 'object' ? entry.usage : {};
  return computeTokenMetrics({
    cacheReadTokens: usage.cacheReadTokens,
    inputTokens: usage.newInputTokens,
    outputTokens: usage.outputTokens,
  });
}

/**
 * Extract invocation usage from compact entries produced by
 * `summarizeTranscriptLine`. Byte-for-byte equivalent to
 * `extractInvocationUsage` for the same transcript content.
 *
 * @param {unknown} entries
 * @param {unknown} initialNumSteps
 * @returns {ReturnType<typeof extractInvocationUsage>}
 */
export function extractInvocationUsageFromEntries(entries, initialNumSteps) {
  const list = Array.isArray(entries) ? entries : [];
  const plannerEntries = [];
  let lastUserInputIndex = -1;

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.kind === 'planner') plannerEntries.push(entry);
    if (entry.kind === 'user') lastUserInputIndex = entry.index;
  }

  let stepPlanner = null;
  if (plannerEntries.length > 0) {
    if (Number.isFinite(initialNumSteps)) {
      const matched = plannerEntries.filter((entry) => {
        const stepIndex = entry.stepIndex;
        return stepIndex !== null && stepIndex !== undefined && stepIndex >= initialNumSteps;
      });
      stepPlanner = matched.length > 0 ? matched[matched.length - 1] : null;
    } else {
      stepPlanner = plannerEntries[plannerEntries.length - 1];
    }
  }

  const stepMetrics = stepPlanner ? metricsFromSummaryEntry(stepPlanner) : null;

  const turnEntries = plannerEntries.filter((entry) => (
    lastUserInputIndex < 0 ? true : entry.index > lastUserInputIndex
  ));
  const turnTotals = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  for (const entry of turnEntries) {
    const metrics = metricsFromSummaryEntry(entry);
    turnTotals.inputTokens += metrics.newInputTokens;
    turnTotals.cacheReadTokens += metrics.cacheReadTokens;
    turnTotals.outputTokens += metrics.outputTokens;
  }
  const turnMetrics = computeTokenMetrics(turnTotals);

  const isFinalStep = stepPlanner ? stepPlanner.isFinal === true : false;

  return {
    stepPlanner,
    stepMetrics,
    turnMetrics,
    turnStepCount: turnEntries.length,
    isFinalStep,
    hasTextOutput: stepPlanner ? stepPlanner.hasVisibleText === true : false,
    hasNewStep: stepPlanner !== null,
  };
}

/**
 * Extract this invocation's step usage and the current turn's accumulated usage
 * from raw transcript.jsonl text.
 *
 * Step selection:
 *   - finite initialNumSteps: latest PLANNER_RESPONSE with step_index >= initialNumSteps;
 *     when none matches, stepPlanner is null (never re-broadcast the previous step).
 *   - absent / non-finite initialNumSteps: fall back to the last PLANNER_RESPONSE.
 *
 * Turn selection: all PLANNER_RESPONSE events after the last USER_INPUT event
 * (or all of them when there is no USER_INPUT).
 *
 * isFinalStep: the selected step's `tool_calls` is an empty array, or is not an
 * array at all (treated as a final response without tool calls).
 *
 * hasTextOutput: whether the selected step carries visible model text output
 * (`content` / `text` / `message` non-empty string, or an array containing a
 * non-empty string / `{ text | content }` entry). Pure thinking / tool-call
 * steps without visible text yield false.
 *
 * @param {unknown} transcriptText
 * @param {unknown} initialNumSteps
 * @returns {{
 *   stepPlanner: Record<string, unknown> | null,
 *   stepMetrics: ReturnType<typeof computeTokenMetrics> | null,
 *   turnMetrics: ReturnType<typeof computeTokenMetrics>,
 *   turnStepCount: number,
 *   isFinalStep: boolean,
 *   hasTextOutput: boolean,
 *   hasNewStep: boolean,
 * }}
 */
export function extractInvocationUsage(transcriptText, initialNumSteps) {
  const events = parseTranscriptEvents(transcriptText);
  const plannerEntries = [];
  let lastUserInputIndex = -1;

  events.forEach((event, index) => {
    if (event.type === 'PLANNER_RESPONSE') plannerEntries.push({ event, index });
    if (event.type === 'USER_INPUT') lastUserInputIndex = index;
  });

  let stepPlanner = null;
  if (plannerEntries.length > 0) {
    if (Number.isFinite(initialNumSteps)) {
      const matched = plannerEntries.filter(({ event }) => {
        const stepIndex = readStepIndex(event);
        return stepIndex !== null && stepIndex >= initialNumSteps;
      });
      stepPlanner = matched.length > 0 ? matched[matched.length - 1].event : null;
    } else {
      stepPlanner = plannerEntries[plannerEntries.length - 1].event;
    }
  }

  const stepMetrics = stepPlanner
    ? computeTokenMetrics(readPlannerUsage(stepPlanner))
    : null;

  const turnEntries = plannerEntries.filter(({ index }) => (
    lastUserInputIndex < 0 ? true : index > lastUserInputIndex
  ));
  const turnTotals = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  for (const { event } of turnEntries) {
    const metrics = computeTokenMetrics(readPlannerUsage(event));
    turnTotals.inputTokens += metrics.newInputTokens;
    turnTotals.cacheReadTokens += metrics.cacheReadTokens;
    turnTotals.outputTokens += metrics.outputTokens;
  }
  const turnMetrics = computeTokenMetrics(turnTotals);

  let isFinalStep = false;
  if (stepPlanner) {
    const toolCalls = stepPlanner.tool_calls ?? stepPlanner.toolCalls;
    isFinalStep = Array.isArray(toolCalls) ? toolCalls.length === 0 : true;
  }

  return {
    stepPlanner,
    stepMetrics,
    turnMetrics,
    turnStepCount: turnEntries.length,
    isFinalStep,
    hasTextOutput: hasVisibleModelOutput(stepPlanner),
    hasNewStep: stepPlanner !== null,
  };
}

function formatTurnLine(usage) {
  const label = usage.turnStepCount > 1 ? '本轮汇总' : '本轮模型调用';
  return formatUsageMarkdown({
    label,
    metrics: usage.turnMetrics,
    stepCount: usage.turnStepCount,
  });
}

/**
 * Build the markdown injected after one AGY invocation according to `mode`:
 *
 *   off  -> ''
 *   both -> (default, heart-guard / 护心流 mode)
 *           non-final: only when the selected step has visible model text
 *           output (`hasTextOutput`), pure thinking / tool-call steps return
 *           '' so AGY folding groups stay intact;
 *           final single-step turn: turn summary (`本轮模型调用`);
 *           final multi-step turn: step line + '\n' + turn summary
 *   turn -> final step only: turn summary (`本轮汇总` when >1 step, else
 *           `本轮模型调用`); non-final returns ''
 *   step -> every step: single-step line (`模型调用`)
 *
 * Separator (all modes): prepend `---\n` only when the selected step has
 * visible model text output; pure thinking / tool-call steps emit the body
 * (if any) without a separator.
 *
 * @param {{ transcriptText?: unknown, initialNumSteps?: unknown, mode?: unknown }} [input]
 * @returns {string}
 */
function renderPostInvocationMarkdown(usage, mode) {
  if (!usage.hasNewStep) return '';

  const stepLine = formatUsageMarkdown({
    label: '模型调用',
    metrics: usage.stepMetrics,
  });
  const turnLine = formatTurnLine(usage);

  let body = '';
  if (mode === 'step') {
    body = stepLine;
  } else if (mode === 'turn') {
    body = usage.isFinalStep ? turnLine : '';
  } else if (!usage.isFinalStep) {
    // mode === 'both': heart-guard flow — skip pure thinking/tool-call steps
    // without visible model text so AGY folding groups stay intact.
    body = usage.hasTextOutput === true ? stepLine : '';
  } else if (usage.turnStepCount <= 1) {
    body = turnLine;
  } else {
    body = `${stepLine}\n${turnLine}`;
  }

  return body ? (usage.hasTextOutput ? `---\n${body}` : body) : '';
}

export function buildPostInvocationMarkdown(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const mode = normalizeTokenMode(src.mode);
  if (mode === 'off') return '';

  const usage = extractInvocationUsage(src.transcriptText, src.initialNumSteps);
  return renderPostInvocationMarkdown(usage, mode);
}

/**
 * Same as `buildPostInvocationMarkdown`, but consumes compact entries produced
 * by `summarizeTranscriptLine` instead of raw transcript text.
 *
 * @param {{ entries?: unknown, initialNumSteps?: unknown, mode?: unknown }} [input]
 * @returns {string}
 */
export function buildPostInvocationMarkdownFromEntries(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const mode = normalizeTokenMode(src.mode);
  if (mode === 'off') return '';

  const usage = extractInvocationUsageFromEntries(src.entries, src.initialNumSteps);
  return renderPostInvocationMarkdown(usage, mode);
}
