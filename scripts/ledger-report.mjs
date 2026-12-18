#!/usr/bin/env node
/**
 * Local delta-ledger report CLI (zero external dependencies, Node >= 22).
 *
 * Reads the SQLite delta ledger written by `SqliteDeltaLedger` and prints:
 *   - a summary (requests, turns, avg requests/turn, 5 token dimensions, cache hit rate),
 *   - the most recent N request rows,
 *   - optionally an A/B baseline vs treatment comparison table (`--ab`).
 *
 * Pure helpers `parseLedgerReportArgs` / `runLedgerReport` are exported so tests
 * can import and drive them directly without spawning a child process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ASTRA_INPUT_COST_FORMULA,
  DEFAULT_SQLITE_LEDGER_FILENAME,
  SqliteDeltaLedger,
} from '../dsh-plugin/lib/core/sqlite-ledger.mjs';

const PROVIDERS = new Set(['codex', 'agy', 'dsh']);
const TOKEN_DIMENSIONS = Object.freeze([
  ['inputTokens', 'input'],
  ['cachedInputTokens', 'cached'],
  ['uncachedInputTokens', 'uncached'],
  ['reasoningOutputTokens', 'reasoningOutput'],
  ['outputTokens', 'output'],
]);

/** @param {unknown} value @returns {string} */
function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * Parse CLI arguments.
 *
 * @param {string[]} [argv]
 * @returns {{
 *   dbPath: string, provider: string, limit: number, ab: boolean,
 *   splitAtMs: number|null, experimentTag: string, readGuardMetricsPath: string,
 *   taskId: string, json: boolean,
 * }}
 */
export function parseLedgerReportArgs(argv = []) {
  const args = Array.isArray(argv) ? argv.map((item) => String(item)) : [];
  const options = {
    dbPath: '',
    provider: '',
    limit: 20,
    ab: false,
    splitAtMs: null,
    experimentTag: '',
    readGuardMetricsPath: '',
    taskId: '',
    json: false,
  };

  const nextValue = (index, flag) => {
    if (index + 1 >= args.length || args[index + 1].startsWith('--')) {
      throw new Error(`missing value for ${flag}`);
    }
    return args[index + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    switch (arg) {
      case '--db':
        options.dbPath = nextValue(i, arg).trim();
        i += 1;
        break;
      case '--provider': {
        const value = nextValue(i, arg).trim().toLowerCase();
        if (!PROVIDERS.has(value)) {
          throw new Error(`invalid --provider: ${value} (expected codex|agy|dsh)`);
        }
        options.provider = value;
        i += 1;
        break;
      }
      case '--limit': {
        const value = nextValue(i, arg).trim();
        const numeric = Number(value);
        if (!Number.isInteger(numeric) || numeric <= 0) {
          throw new Error(`invalid --limit: ${value}`);
        }
        options.limit = numeric;
        i += 1;
        break;
      }
      case '--ab':
        options.ab = true;
        break;
      case '--split-at': {
        const value = nextValue(i, arg).trim();
        const numeric = Number(value);
        const ms = /^\d+$/.test(value) ? numeric : Date.parse(value);
        if (!Number.isFinite(ms) || ms <= 0) {
          throw new Error(`invalid --split-at: ${value}`);
        }
        options.splitAtMs = Math.trunc(ms);
        i += 1;
        break;
      }
      case '--experiment':
        options.experimentTag = nextValue(i, arg).trim();
        i += 1;
        break;
      case '--read-guard':
        options.readGuardMetricsPath = nextValue(i, arg).trim();
        i += 1;
        break;
      case '--task-id': {
        const value = nextValue(i, arg).trim();
        if (value === '') throw new Error('invalid --task-id: empty');
        options.taskId = value;
        i += 1;
        break;
      }
      case '--json':
        options.json = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

/** @param {unknown} raw @returns {number|null} */
function normalizeSplitAt(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  if (text === '') return null;
  const numeric = Number(text);
  const ms = /^\d+$/.test(text) ? numeric : Date.parse(text);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.trunc(ms);
}

/** @param {unknown} value @param {number} [digits] @returns {string} */
function formatPercent(value, digits = 1) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 'n/a';
  return `${(numeric * 100).toFixed(digits)}%`;
}

/** @param {unknown} value @returns {string} */
function formatDeltaPct(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 'n/a';
  const sign = numeric > 0 ? '+' : '';
  return `${sign}${numeric.toFixed(1)}%`;
}

/** @param {unknown} value @returns {string} */
function cell(value, fallback = '-') {
  const text = asText(value);
  return text === '' ? fallback : text;
}

/**
 * @param {any} summary
 * @param {any[]} deltas
 * @param {string} provider
 * @param {number} limit
 * @param {string} dbPath
 * @param {string} [taskId]
 * @returns {string}
 */
function formatHumanReport({ summary, deltas, provider, limit, dbPath, taskId = '' }) {
  const lines = [];
  const totals = (summary && summary.totals) || {};
  lines.push('=== Delta Ledger Report ===');
  lines.push(`db: ${dbPath}`);
  lines.push(`provider filter: ${provider || 'all'}`);
  if (taskId !== '') lines.push(`taskId: ${taskId}`);
  lines.push(`总请求数: ${summary ? summary.totalRequests : 0}`);
  lines.push(`总 turn: ${summary ? summary.totalTurns : 0}`);
  lines.push(`平均请求/turn: ${summary ? summary.avgRequestsPerTurn : 0}`);
  lines.push('5 维 token:');
  for (const [key, label] of TOKEN_DIMENSIONS) {
    lines.push(`  ${label}: ${Number(totals[key]) || 0}`);
  }
  lines.push(`缓存命中率: ${formatPercent(totals.cacheHitRate)}`);
  lines.push(`成本口径: ${ASTRA_INPUT_COST_FORMULA}`);
  lines.push(`加权输入成本: ${Number(totals.weightedInputCost) || 0}`);
  lines.push(`未命中输入成本: ${Number(totals.uncachedInputCost) || 0}`);
  lines.push(`缓存读取成本: ${Number(totals.cachedInputCost) || 0}`);
  lines.push(`缓存读取成本占比: ${formatPercent(totals.cachedCostShare)}`);
  lines.push(`输出成本: ${Number(totals.outputCost) || 0}`);
  lines.push(`三端总成本: ${Number(totals.totalCost) || 0}`);
  lines.push(`实测/估算请求: ${Number(totals.measuredRequests) || 0} / ${Number(totals.estimatedRequests) || 0}`);
  lines.push(`空轮询占比: ${formatPercent(totals.emptyPollRatio)}`);
  lines.push(`重复读率: ${formatPercent(totals.duplicateReadRatio)}`);
  lines.push(`卸载率: ${formatPercent(totals.offloadRate)}`);
  lines.push(
    `任务耗时 P50/P95: ${Number(totals.p50DurationMs) || 0} ms / ${Number(totals.p95DurationMs) || 0} ms`,
  );

  if (taskId !== '') {
    const byProvider = (summary && summary.byProvider) || {};
    lines.push('');
    lines.push(`=== 三端汇总 (taskId=${taskId}) ===`);
    for (const providerKey of ['agy', 'codex', 'dsh']) {
      const bucket = byProvider[providerKey] || {};
      const quality = bucket.byUsageQuality || {};
      const measured = quality.measured || {};
      const estimated = quality.estimated || {};
      lines.push(
        `${providerKey}: requests=${Number(bucket.requests) || 0} input=${Number(bucket.inputTokens) || 0} cached=${Number(bucket.cachedInputTokens) || 0} output=${Number(bucket.outputTokens) || 0} weightedInputCost=${Number(bucket.weightedInputCost) || 0} 输出成本=${Number(bucket.outputCost) || 0} 实测=${Number(measured.requests) || 0} 估算=${Number(estimated.requests) || 0} 空轮询占比=${formatPercent(bucket.emptyPollRatio)} 重复读率=${formatPercent(bucket.duplicateReadRatio)} 卸载率=${formatPercent(bucket.offloadRate)} P50=${Number(bucket.p50DurationMs) || 0}ms P95=${Number(bucket.p95DurationMs) || 0}ms`,
      );
    }
    const coverage = (summary && summary.coverage) || {};
    if (coverage.complete === false) {
      const missing = Array.isArray(coverage.missingProviders)
        ? coverage.missingProviders.join(', ')
        : '';
      lines.push(`覆盖缺口: 未计量 provider=[${missing}] ${coverage.warning || ''}`.trim());
    } else {
      lines.push('覆盖缺口: 无（agy/codex/dsh 均已计量）');
    }
  }

  lines.push('');
  lines.push(`最近 ${Math.min(limit, deltas.length)} 条请求明细:`);
  if (deltas.length === 0) {
    lines.push('  (无请求明细)');
    return lines.join('\n');
  }
  lines.push('time | provider | model | input | cached | output | toolCalls | elapsedMs');
  for (const row of deltas) {
    lines.push(
      [
        cell(row.timestamp),
        cell(row.provider),
        cell(row.model),
        Number(row.inputTokens) || 0,
        Number(row.cachedInputTokens) || 0,
        Number(row.outputTokens) || 0,
        Number(row.toolCallsCount) || 0,
        Number(row.elapsedMs) || 0,
      ].join(' | '),
    );
  }
  return lines.join('\n');
}

/**
 * @param {any} comparison
 * @returns {string}
 */
function formatAbReport(comparison) {
  if (!comparison) return '';
  const baseline = comparison.baseline || {};
  const treatment = comparison.treatment || {};
  const delta = comparison.delta || {};
  const rows = [
    ['requests', baseline.totalRequests ?? 0, treatment.totalRequests ?? 0, '-'],
    ['turns', baseline.totalTurns ?? 0, treatment.totalTurns ?? 0, '-'],
    [
      'inputTokensPerTurn',
      baseline.inputTokensPerTurn ?? 0,
      treatment.inputTokensPerTurn ?? 0,
      formatDeltaPct(delta.inputTokensPerTurnPct),
    ],
    [
      'uncachedInputPerTurn',
      baseline.uncachedInputPerTurn ?? 0,
      treatment.uncachedInputPerTurn ?? 0,
      formatDeltaPct(delta.uncachedInputPerTurnPct),
    ],
    [
      'requestsPerTurn',
      baseline.requestsPerTurn ?? 0,
      treatment.requestsPerTurn ?? 0,
      formatDeltaPct(delta.requestsPerTurnPct),
    ],
    [
      'cacheHitRate',
      formatPercent(baseline.cacheHitRate),
      formatPercent(treatment.cacheHitRate),
      formatDeltaPct(
        Number.isFinite(Number(delta.cacheHitRateDiff)) ? Number(delta.cacheHitRateDiff) * 100 : NaN,
      ),
    ],
    [
      'weightedInputCost',
      baseline.totals ? baseline.totals.weightedInputCost ?? 0 : 0,
      treatment.totals ? treatment.totals.weightedInputCost ?? 0 : 0,
      formatDeltaPct(delta.weightedInputCostPct),
    ],
    [
      'cachedInputCost',
      baseline.totals ? baseline.totals.cachedInputCost ?? 0 : 0,
      treatment.totals ? treatment.totals.cachedInputCost ?? 0 : 0,
      '-',
    ],
    [
      'cachedCostShare',
      formatPercent(baseline.cachedCostShare),
      formatPercent(treatment.cachedCostShare),
      formatDeltaPct(
        Number.isFinite(Number(delta.cachedCostShareDiff))
          ? Number(delta.cachedCostShareDiff) * 100
          : NaN,
      ),
    ],
    [
      'elapsedMsPerTurn',
      baseline.elapsedMsPerTurn ?? 0,
      treatment.elapsedMsPerTurn ?? 0,
      formatDeltaPct(delta.elapsedMsPerTurnPct),
    ],
    [
      'totalCost',
      baseline.totals ? baseline.totals.totalCost ?? 0 : 0,
      treatment.totals ? treatment.totals.totalCost ?? 0 : 0,
      formatDeltaPct(delta.totalCostPct),
    ],
    [
      'outputCost',
      baseline.totals ? baseline.totals.outputCost ?? 0 : 0,
      treatment.totals ? treatment.totals.outputCost ?? 0 : 0,
      formatDeltaPct(delta.outputCostPct),
    ],
    [
      'successRate',
      formatPercent(baseline.successRate),
      formatPercent(treatment.successRate),
      delta.successRateDelta === null || delta.successRateDelta === undefined
        ? 'n/a'
        : String(delta.successRateDelta),
    ],
    [
      'p95DurationMs',
      baseline.p95DurationMs ?? 0,
      treatment.p95DurationMs ?? 0,
      formatDeltaPct(delta.p95DurationPct),
    ],
  ];
  const lines = ['', '=== A/B 对比 (baseline vs treatment) ==='];
  lines.push(`成本口径: ${ASTRA_INPUT_COST_FORMULA}`);
  lines.push('指标 | baseline | treatment | delta');
  for (const row of rows) lines.push(row.join(' | '));
  const readGuard = comparison.externalMetrics && comparison.externalMetrics.readGuard;
  if (readGuard) {
    lines.push(
      `readGuard: total=${readGuard.total ?? 0} denied=${readGuard.denied ?? 0} denyRate=${formatPercent(readGuard.denyRate)} recoveredByRange=${readGuard.recoveredByRangeCount ?? 0}`,
    );
  }
  const gate = comparison.regressionGate;
  if (gate) {
    const checks = gate.checks || {};
    const costCheck = checks.costReduction || {};
    const successCheck = checks.successRate || {};
    const durationCheck = checks.p95Duration || {};
    const numeric = (value) =>
      value === null || value === undefined || !Number.isFinite(Number(value))
        ? null
        : Number(value);
    const costActual = numeric(costCheck.actual ?? gate.costReductionPct);
    const successActual = numeric(successCheck.actual ?? gate.successRateDelta);
    const durationActual = numeric(durationCheck.actual ?? gate.p95DurationIncreasePct);
    lines.push('');
    lines.push('=== A/B 回归门禁 (regressionGate) ===');
    lines.push(`regressionGate: ${gate.passed ? 'PASS' : 'FAIL'}`);
    lines.push(
      `costReductionPct: ${costActual === null ? 'n/a' : `${costActual.toFixed(2)}%`} (阈值 >= 25%) ${costCheck.passed ? 'PASS' : 'FAIL'}`,
    );
    lines.push(
      `successRateDelta: ${successActual === null ? 'n/a' : successActual.toFixed(4)} (阈值 >= 0) ${successCheck.passed ? 'PASS' : 'FAIL'}`,
    );
    lines.push(
      `p95DurationIncreasePct: ${durationActual === null ? 'n/a' : `${durationActual.toFixed(2)}%`} (阈值 <= 10%) ${durationCheck.passed ? 'PASS' : 'FAIL'}`,
    );
  }
  return lines.join('\n');
}

/**
 * Open the ledger, build the report, and return both structured data and rendered text.
 *
 * @param {Record<string, any>} [options]
 * @returns {{
 *   ok: boolean, dbPath: string, provider: string, limit: number, ab: boolean,
 *   splitAtMs: number|null, experimentTag: string, readGuardMetricsPath: string,
 *   taskId: string, summary: any, deltas: any[], comparison: any, output: string,
 * }}
 */
export function runLedgerReport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawDbPath = asText(opts.dbPath ?? opts.db).trim();
  const dbPath =
    rawDbPath !== ''
      ? rawDbPath
      : path.join(os.tmpdir(), DEFAULT_SQLITE_LEDGER_FILENAME);
  const provider = asText(opts.provider).trim().toLowerCase();
  if (provider !== '' && !PROVIDERS.has(provider)) {
    throw new Error(`invalid provider: ${provider} (expected codex|agy|dsh)`);
  }
  const limitRaw = Number(opts.limit ?? 20);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 20;
  const ab = opts.ab === true;
  const splitAtMs = normalizeSplitAt(opts.splitAtMs ?? opts.splitAt);
  const experimentTag = asText(opts.experimentTag ?? opts.experiment).trim();
  const readGuardMetricsPath = asText(opts.readGuardMetricsPath ?? opts.readGuard).trim();
  const taskId = asText(opts.taskId ?? opts.task_id).trim();
  const json = opts.json === true;

  if (dbPath !== ':memory:' && !fs.existsSync(dbPath)) {
    throw new Error(`ledger database not found: ${dbPath}`);
  }

  const ledger = new SqliteDeltaLedger(dbPath !== ':memory:' ? { dbPath } : { inMemory: true });
  try {
    const filter = {};
    if (provider !== '') filter.provider = provider;
    if (taskId !== '') filter.taskId = taskId;
    const summary =
      taskId !== ''
        ? ledger.summarizeTask(taskId, provider !== '' ? { provider } : {})
        : ledger.summarize(filter);
    const allDeltas = ledger.queryDeltas(filter);
    const deltas = Array.isArray(allDeltas) ? allDeltas.slice(-limit) : [];

    let comparison = null;
    if (ab) {
      comparison = ledger.compareAB({
        ...(provider !== '' ? { provider } : {}),
        ...(taskId !== '' ? { taskId } : {}),
        ...(experimentTag !== '' ? { experimentTag } : {}),
        ...(splitAtMs !== null ? { splitAtMs } : {}),
        ...(readGuardMetricsPath !== '' ? { readGuardMetricsPath } : {}),
      });
    }

    const resolved = {
      dbPath,
      provider,
      limit,
      ab,
      splitAtMs,
      experimentTag,
      readGuardMetricsPath,
      taskId,
    };

    let output;
    if (json) {
      output = JSON.stringify(
        {
          ok: true,
          ...resolved,
          costFormula: ASTRA_INPUT_COST_FORMULA,
          summary,
          deltas,
          ...(ab ? { comparison } : {}),
          ...(ab && comparison ? { regressionGate: comparison.regressionGate } : {}),
        },
        null,
        2,
      );
    } else {
      output = formatHumanReport({ summary, deltas, provider, limit, dbPath, taskId });
      if (ab && comparison) output += `\n${formatAbReport(comparison)}`;
    }

    return {
      ok: true,
      ...resolved,
      costFormula: ASTRA_INPUT_COST_FORMULA,
      summary,
      deltas,
      comparison,
      output,
    };
  } finally {
    ledger.close();
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const left = fs.realpathSync(path.resolve(entry));
    const right = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const options = parseLedgerReportArgs(process.argv.slice(2));
    const result = runLedgerReport(options);
    process.stdout.write(`${result.output}\n`);
  } catch (error) {
    process.stderr.write(`ledger-report: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
