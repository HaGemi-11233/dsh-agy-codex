#!/usr/bin/env node
/**
 * Evidence Pack v1 离线验算器。
 * 零外部依赖，仅使用 node:fs / node:path / node:crypto / node:url。
 * 可编程调用：import { verifyEvidence } from './evidence/verify.mjs';
 * CLI：node evidence/verify.mjs [--json]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_EVIDENCE_DIR = dirname(fileURLToPath(import.meta.url));
const ALLOWED_GRADES = new Set(['A', 'B', 'C', 'D', 'E']);
const ALLOWED_VERIFICATION_LEVELS = new Set([
  'event_verified',
  'aggregate_verified',
  'scenario_estimate',
  'synthetic_demo',
  'seeded_pending_runs',
  'seed_runs_completed',
]);
const REQUIRED_CLAIM_IDS = [
  'cycle-103h-window-metrics',
  'cycle-171h-conservation',
  'cycle-171h-dsh-token-share',
  'funnel-37-char-ratio',
  'handoff-433b-deterministic',
  'acp-cold-warm-microbenchmark',
  'incident-window-duration-and-tokens',
  'incident-cost-loss-estimate',
  'incident-blind-test-failure',
  'endurance-scenarios',
  'legacy-demo-baseline',
  'paired-ab-seeded',
];
const REDACTION_PATTERNS = [
  { code: 'WINDOWS_DRIVE_ABSOLUTE_PATH', re: /[A-Za-z]:\\/ },
  { code: 'USERS_HOME_PATH', re: /\/Users\//i },
  {
    code: 'FULL_UUID',
    re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  },
];

function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n');
}

function sha256Lf(absPath) {
  const text = normalizeLf(readFileSync(absPath, 'utf8'));
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function toPosix(pathValue) {
  return pathValue.split(sep).join('/');
}

function listJsonFiles(dir) {
  const out = [];
  const walk = (current) => {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) {
        out.push(abs);
      }
    }
  };
  walk(dir);
  out.sort((a, b) => {
    const ra = toPosix(relative(dir, a));
    const rb = toPosix(relative(dir, b));
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  return out;
}

function readJsonFrom(evidenceDir, relPath) {
  const abs = join(evidenceDir, relPath);
  if (!existsSync(abs)) {
    throw new Error(`缺少证据文件: ${relPath}`);
  }
  const raw = normalizeLf(readFileSync(abs, 'utf8'));
  return JSON.parse(raw);
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function closeTo(actual, expected, tolerance = 0.011) {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function hasKeyDeep(value, key) {
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(value, key)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasKeyDeep(item, key));
  }
  return Object.values(value).some((item) => hasKeyDeep(item, key));
}

function nearestRank(sortedValues, percentile) {
  if (sortedValues.length === 0) {
    return null;
  }
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedValues.length) - 1),
  );
  return sortedValues[index];
}

/**
 * 运行 Evidence Pack v1 全量离线核验。
 * @param {{ evidenceDir?: string, repoRoot?: string }} [options]
 * @returns {{ ok: boolean, checks: Array<{id:string,title:string,ok:boolean,detail:string}>, failures: Array<{code:string,message:string}>, warnings: Array<{code:string,message:string}>, summary: {checks:number,passed:number,failed:number,warnings:number} }}
 */
export function verifyEvidence(options = {}) {
  const evidenceDir = resolve(options.evidenceDir || DEFAULT_EVIDENCE_DIR);
  const repoRoot = resolve(options.repoRoot || dirname(evidenceDir));
  const checks = [];
  const failures = [];
  const warnings = [];

  const warn = (code, message) => {
    warnings.push({ code, message });
  };

  const run = (id, title, fn) => {
    try {
      const detail = fn();
      checks.push({ id, title, ok: true, detail: typeof detail === 'string' ? detail : '' });
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      checks.push({ id, title, ok: false, detail });
      failures.push({ code: id, message: detail });
    }
  };

  run('manifest-sha256', 'manifest.sha256 LF 规范化哈希校验', () => {
    const manifestAbs = join(evidenceDir, 'manifest.sha256');
    assert(existsSync(manifestAbs), 'manifest.sha256 不存在');
    const lines = normalizeLf(readFileSync(manifestAbs, 'utf8'))
      .split('\n')
      .filter((line) => line.trim().length > 0 && !line.startsWith('#'));
    const entries = [];
    const seen = new Set();
    for (const line of lines) {
      const match = line.match(/^([0-9a-f]{64})  (.+)$/);
      assert(match, `manifest 行格式非法: ${line.slice(0, 80)}`);
      const [, hash, rel] = match;
      assert(!isAbsolute(rel), `manifest 路径必须为相对路径: ${rel}`);
      assert(rel.endsWith('.json'), `manifest 只应列出 JSON 文件: ${rel}`);
      assert(!rel.split('/').includes('..'), `manifest 路径不得越界: ${rel}`);
      assert(!seen.has(rel), `manifest 存在重复路径: ${rel}`);
      seen.add(rel);
      entries.push({ hash, rel });
    }
    const rels = entries.map((entry) => entry.rel);
    const sorted = [...rels].sort();
    assert(
      JSON.stringify(rels) === JSON.stringify(sorted),
      'manifest 条目未按路径字典序排列',
    );
    const actualFiles = listJsonFiles(evidenceDir)
      .map((abs) => toPosix(relative(evidenceDir, abs)))
      .sort();
    assert(
      actualFiles.length === rels.length,
      `manifest 覆盖数与实际 JSON 文件数不一致: manifest=${rels.length}, actual=${actualFiles.length}`,
    );
    for (const rel of actualFiles) {
      assert(seen.has(rel), `JSON 文件未列入 manifest: ${rel}`);
    }
    for (const entry of entries) {
      const abs = join(evidenceDir, entry.rel);
      assert(existsSync(abs), `manifest 条目对应文件不存在: ${entry.rel}`);
      const actual = sha256Lf(abs);
      assert(
        actual === entry.hash,
        `哈希不匹配: ${entry.rel} expected=${entry.hash} actual=${actual}`,
      );
    }
    return `${entries.length} 个 JSON 文件，LF 规范化 SHA-256 全部一致`;
  });

  run('redaction', 'JSON 脱敏扫描（绝对路径与完整 UUID）', () => {
    const files = listJsonFiles(evidenceDir);
    const hits = [];
    for (const abs of files) {
      const rel = toPosix(relative(evidenceDir, abs));
      const text = readFileSync(abs, 'utf8');
      for (const { code, re } of REDACTION_PATTERNS) {
        if (re.test(text)) {
          hits.push(`${rel}:${code}`);
        }
      }
    }
    assert(hits.length === 0, `脱敏检查命中: ${hits.join(', ')}`);
    return `${files.length} 个 JSON 文件未发现本机绝对路径、用户目录路径或完整 UUID`;
  });

  run('cycle-171h', '171h 分桶守恒与 AGY 时间戳精度', () => {
    const data = readJsonFrom(evidenceDir, 'observed/cycle-171h/periods.json');
    assert(data.observed === true, 'cycle-171h 必须是 observed 数据');
    assert(
      data.verificationLevel === 'aggregate_verified',
      'cycle-171h verificationLevel 应为 aggregate_verified',
    );
    assert(Array.isArray(data.periods) && data.periods.length === 9, 'periods 应为 9 段');
    const sumPeriods = data.periods.reduce((sum, period) => sum + period.combined.totalTokens, 0);
    const fullTotal = data.fullCycle.combined.totalTokens;
    assert(fullTotal === 1281393984, `fullCycle totalTokens 应为 1281393984，实际 ${fullTotal}`);
    assert(sumPeriods === 1281393984, `sum(periods) 应为 1281393984，实际 ${sumPeriods}`);
    assert(sumPeriods === fullTotal, `sum(periods) 与 fullCycle 不一致: ${sumPeriods} != ${fullTotal}`);
    assert(
      data.fullCycle.agy.total + data.fullCycle.dsh.total === fullTotal,
      'AGY + DSH 全周期总计不等于 combined.totalTokens',
    );
    assert(data.fullCycle.agy.total === 139367334, 'fullCycle AGY total 应为 139367334');
    assert(data.fullCycle.dsh.total === 1142026650, 'fullCycle DSH total 应为 1142026650');
    assert(data.reconciliation && data.reconciliation.delta === 0, 'reconciliation.delta 应为 0');
    assert(
      data.reconciliation.sumPeriodsTotalTokens === sumPeriods &&
        data.reconciliation.fullCycleTotalTokens === fullTotal,
      'reconciliation 字段与 periods/fullCycle 不一致',
    );
    const computedOffloadPct = roundTo(
      (data.fullCycle.dsh.total /
        (data.fullCycle.agy.total + data.fullCycle.dsh.total)) *
        100,
      1,
    );
    assert(computedOffloadPct === 89.1, `DSH Token 占比复算应为 89.1，实际 ${computedOffloadPct}`);
    assert(
      data.fullCycle.combined.offloadRatePct === 89.1,
      'fullCycle.combined.offloadRatePct 应为 89.1',
    );
    assert(
      data.agyTimeSplit &&
        data.agyTimeSplit.perCallSessions === 0 &&
        data.agyTimeSplit.fallbackSessions === 167 &&
        data.agyTimeSplit.tsField === null,
      'agyTimeSplit 应保留 perCallSessions=0, fallbackSessions=167, tsField=null',
    );
    assert(data.window && data.window.bucketing === '[start, end)', '窗口冻结边界应声明为 [start, end)');
    assert(
      data.lateRecords &&
        data.lateRecords.count === 4 &&
        Array.isArray(data.lateRecords.records) &&
        data.lateRecords.records.length === 4,
      'lateRecords 应单列 4 条记录',
    );
    assert(
      data.lateRecords.perRecordTokenBreakdownAvailable === false,
      'lateRecords 应说明源文件无单条 Token 明细',
    );
    assert(
      data.lateRecords.records.every((record) => record.tokens === null),
      'lateRecords 记录不得伪造单条 Token',
    );
    assert(
      typeof data.lateRecords.handling === 'string' &&
        data.lateRecords.handling.includes('并入末段'),
      'lateRecords 应说明源聚合器已并入末段',
    );
    warn(
      'AGY_TEND_BUCKETING',
      'AGY 全部 167/167 个会话按 tEnd 单桶归桶（perCallSessions=0），不是逐调用时间戳归桶。',
    );
    warn(
      'LATE_RECORDS',
      '4 条迟到记录（2026-12-12 02:30:26~29+08:00）超出冻结窗口 [start, end)，源聚合器已并入末段；源文件无单条 Token 可拆，periods 与 fullCycle 保持 1,281,393,984 守恒。',
    );
    return `periods=9, sum=${sumPeriods}, delta=0, offloadRatePct=89.1, lateRecords=4`;
  });

  run('cycle-103h', '103h 总量、缓存命中率、占比与 ACP 微基准', () => {
    const data = readJsonFrom(evidenceDir, 'observed/cycle-103h/summary.json');
    assert(data.observed === true, 'cycle-103h 必须是 observed 数据');
    assert(
      data.verificationLevel === 'aggregate_verified',
      'cycle-103h verificationLevel 应为 aggregate_verified',
    );
    const agy = data.agy;
    const agyTotal = agy.uncachedInputTokens + agy.cacheReadTokens + agy.outputTokens;
    assert(agy.totalTokens === agyTotal, `AGY totalTokens 与三项之和不一致: ${agy.totalTokens} != ${agyTotal}`);
    assert(agyTotal === 102230590, `AGY totalTokens 应为 102230590，实际 ${agyTotal}`);
    assert(
      agy.totalInputTokens === agy.uncachedInputTokens + agy.cacheReadTokens,
      'AGY totalInputTokens 与 uncached+cacheRead 不一致',
    );
    const agyCacheHit = roundTo(
      (agy.cacheReadTokens / (agy.uncachedInputTokens + agy.cacheReadTokens)) * 100,
      1,
    );
    assert(agyCacheHit === 93.2 && agy.cacheHitRatePct === 93.2, `AGY 缓存命中率复算不一致: ${agyCacheHit}`);

    const dsh = data.dsh;
    assert(dsh.totalSessions === 77 && dsh.dispatchedSessions === 75, 'DSH 会话口径应为 75/77');
    assert(dsh.manualSessions === 2, 'DSH manualSessions 应为 2');
    const dshTotal =
      dsh.dispatchedUncachedInputTokens +
      dsh.dispatchedCacheReadTokens +
      dsh.dispatchedOutputTokens;
    assert(
      dsh.dispatchedTotalTokens === dshTotal,
      `DSH dispatchedTotalTokens 与三项之和不一致: ${dsh.dispatchedTotalTokens} != ${dshTotal}`,
    );
    assert(dshTotal === 529514731, `DSH dispatchedTotalTokens 应为 529514731，实际 ${dshTotal}`);
    const dshCacheHit = roundTo(
      (dsh.dispatchedCacheReadTokens /
        (dsh.dispatchedUncachedInputTokens + dsh.dispatchedCacheReadTokens)) *
        100,
      1,
    );
    assert(
      dshCacheHit === 93.3 && dsh.dispatchedCacheHitRatePct === 93.3,
      `DSH 缓存命中率复算不一致: ${dshCacheHit}`,
    );
    const combined = agyTotal + dshTotal;
    assert(data.shares.combinedDispatchedTotalTokens === combined, 'combinedDispatchedTotalTokens 不一致');
    const dshShare = roundTo((dshTotal / combined) * 100, 1);
    const agyShare = roundTo((agyTotal / combined) * 100, 1);
    const dshOutputShare = roundTo(
      (dsh.dispatchedOutputTokens / (dsh.dispatchedOutputTokens + agy.outputTokens)) * 100,
      1,
    );
    assert(dshShare === 83.8 && data.shares.dshTotalTokenPct === 83.8, `DSH 总 Token 占比复算不一致: ${dshShare}`);
    assert(agyShare === 16.2 && data.shares.agyTotalTokenPct === 16.2, `AGY 总 Token 占比复算不一致: ${agyShare}`);
    assert(
      dshOutputShare === 76.3 && data.shares.dshOutputTokenPct === 76.3,
      `DSH 输出 Token 占比复算不一致: ${dshOutputShare}`,
    );
    assert(
      data.samplingScope &&
        data.samplingScope.dshTokenScope === 'dispatchedTotalTokens',
      '103h 必须声明 DSH 为 dispatched 口径',
    );

    assert(
      data.windowOverlap &&
        data.windowOverlap.isSubsetOf === 'cycle-171h' &&
        data.windowOverlap.comparable === false,
      '103h 必须声明是 171h 的时间子集且不可相加',
    );
    const parent = readJsonFrom(evidenceDir, 'observed/cycle-171h/periods.json');
    const fromMs = Date.parse(data.window.from);
    const toMs = Date.parse(data.window.to);
    const parentFrom = Date.parse(parent.window.from);
    const parentTo = Date.parse(parent.window.to);
    assert(
      Number.isFinite(fromMs) &&
        Number.isFinite(toMs) &&
        Number.isFinite(parentFrom) &&
        Number.isFinite(parentTo),
      '窗口时间戳解析失败',
    );
    assert(
      fromMs >= parentFrom && toMs <= parentTo,
      '103h 窗口时间范围不在 171h 窗口内',
    );
    assert(
      parent.windowOverlap &&
        parent.windowOverlap.contains === 'cycle-103h' &&
        parent.windowOverlap.comparable === false,
      '171h 文件必须声明包含 103h 子集',
    );
    warn(
      'WINDOW_OVERLAP',
      '103h 窗口（2026-12-06T01:35:50.775Z → 2026-12-10T08:35:50.775Z）完整落在 171h 窗口（2026-12-04T15:30:47.000Z → 2026-12-11T18:30:21.037Z）内，是时间子集；不得相加，也不得视为独立复现。',
    );

    const acp = data.microbenchmarks && data.microbenchmarks.acpColdVsWarm;
    assert(Array.isArray(acp) && acp.length === 2, '应包含 2 条 ACP 冷暖启动微基准');
    const acpById = new Map(acp.map((entry) => [entry.id, entry]));
    const readme = acpById.get('readme-baseline');
    const live = acpById.get('live-blind-test');
    assert(
      readme &&
        readme.coldInputTokens === 24250 &&
        readme.warmInputTokens === 2162 &&
        readme.dropPct === 91 &&
        readme.coldSeconds === 25.7 &&
        readme.warmSeconds === 3.0,
      'ACP readme-baseline 微基准字段不一致',
    );
    assert(
      live &&
        live.coldInputTokens === 17688 &&
        live.warmInputTokens === 2356 &&
        live.dropPct === 86.7 &&
        live.coldSeconds === 8.0 &&
        live.warmSeconds === 3.2,
      'ACP live-blind-test 微基准字段不一致',
    );
    for (const entry of acp) {
      const computedDrop = (1 - entry.warmInputTokens / entry.coldInputTokens) * 100;
      assert(
        closeTo(entry.dropPct, computedDrop, 0.15),
        `ACP ${entry.id} 输入 Token 降幅复算不一致: reported=${entry.dropPct}, computed=${computedDrop}`,
      );
    }
    return `AGY=${agyTotal} (93.2%), DSH dispatched=${dshTotal} (93.3%), DSH share=${dshShare}%, ACP=91%/86.7%`;
  });

  run('funnel-37', '37 会话字符漏斗复算', () => {
    const data = readJsonFrom(evidenceDir, 'observed/funnel-37/summary.json');
    assert(data.unit === 'chars', 'funnel-37 单位必须为 chars');
    assert(data.matchedSessions === 37, 'matchedSessions 应为 37');
    assert(
      data.rawWorkChars === 11984839 && data.returnedChars === 75687,
      'funnel-37 rawWorkChars/returnedChars 应为 11984839/75687',
    );
    const ratio = roundTo(data.rawWorkChars / data.returnedChars, 2);
    assert(data.ratio === 158.35 && ratio === 158.35, `字符比复算不一致: ${ratio}`);
    assert(data.displayRatio === 158.3, 'displayRatio 应为 158.3');
    const reduction = roundTo((1 - data.returnedChars / data.rawWorkChars) * 100, 2);
    assert(data.reductionPct === 99.37 && reduction === 99.37, `字符减幅复算不一致: ${reduction}`);
    assert(
      data.sample &&
        data.sample.rawWorkChars === 422116 &&
        data.sample.returnedChars === 211,
      'funnel-37 sample 应为 Wave 3 C5 的 422116/211',
    );
    assert(
      closeTo(data.sample.ratio, data.sample.rawWorkChars / data.sample.returnedChars, 0.05),
      'sample.ratio 与 sample 的 rawWorkChars/returnedChars 不一致',
    );

    if (Array.isArray(data.sessions) && data.sessions.length > 0) {
      assert(
        data.sessions.length === data.matchedSessions,
        `sessions 条数应等于 matchedSessions: ${data.sessions.length}`,
      );
      let sumRaw = 0;
      let sumReturned = 0;
      const ratios = [];
      for (const session of data.sessions) {
        assert(
          Number.isFinite(session.rawWorkChars) && Number.isFinite(session.returnedChars),
          'sessions 中存在非法字符字段',
        );
        assert(session.returnedChars > 0, 'sessions.returnedChars 必须大于 0');
        sumRaw += session.rawWorkChars;
        sumReturned += session.returnedChars;
        const sessionRatio = session.rawWorkChars / session.returnedChars;
        assert(
          closeTo(session.ratio, sessionRatio, 0.05),
          `会话 ${session.id || session.shortId || '?'} 的 ratio 与字符数不一致`,
        );
        ratios.push(sessionRatio);
      }
      assert(sumRaw === data.rawWorkChars, `sessions rawWorkChars 求和 ${sumRaw} != ${data.rawWorkChars}`);
      assert(
        sumReturned === data.returnedChars,
        `sessions returnedChars 求和 ${sumReturned} != ${data.returnedChars}`,
      );
      ratios.sort((a, b) => a - b);
      const p50 = nearestRank(ratios, 50);
      const p90 = nearestRank(ratios, 90);
      const worstMinRatio = ratios[0];
      const dist = data.distribution || {};
      assert(closeTo(dist.p50, p50, 0.05), `distribution.p50 不一致: expected ${p50}, actual ${dist.p50}`);
      assert(closeTo(dist.p90, p90, 0.05), `distribution.p90 不一致: expected ${p90}, actual ${dist.p90}`);
      assert(
        closeTo(dist.worstMinRatio, worstMinRatio, 0.05),
        `distribution.worstMinRatio 不一致: expected ${worstMinRatio}, actual ${dist.worstMinRatio}`,
      );
      assert(data.verificationLevel === 'event_verified', '有逐会话明细时 verificationLevel 应为 event_verified');
      return `37 条逐会话明细复算通过: ratio=${ratio}, reduction=${reduction}%, P50=${roundTo(p50, 2)}, P90=${roundTo(p90, 2)}, worst=${roundTo(worstMinRatio, 2)}`;
    }

    assert(
      data.verificationLevel === 'aggregate_verified',
      '无逐会话明细时 verificationLevel 应为 aggregate_verified',
    );
    assert(
      data.distribution &&
        data.distribution.p50 === null &&
        data.distribution.p90 === null &&
        data.distribution.worstMinRatio === null,
      '无逐会话明细时不得伪造 P50/P90/最差值',
    );
    warn(
      'FUNNEL_AGGREGATE_ONLY',
      'funnel-37 仅有聚合字符数据，缺少 37 条逐会话 rawWorkChars/returnedChars 明细；无法计算 P50/P90/最差值，当前不伪造分布。',
    );
    return `aggregate only: ratio=${ratio} (display ${data.displayRatio}), reduction=${reduction}%, P50/P90/worst unavailable`;
  });

  run('handoff-433b', '433B 单位与确定性交接断言', () => {
    const data = readJsonFrom(evidenceDir, 'observed/handoff-433b/sample.json');
    assert(data.measuredBytes === 433, 'measuredBytes 必须为 433');
    assert(!hasKeyDeep(data, 'afterTokens'), 'handoff-433b 不得包含 afterTokens 字段');
    assert(data.maxChars === 2400, 'maxChars 必须为 2400');
    assert(data.generatedInMs === 1, 'generatedInMs 必须为 1');
    assert(data.modelRewrite === false, 'modelRewrite 必须为 false');
    assert(data.sections === 4, 'sections 必须为 4');
    assert(data.grade === 'A' && data.verificationLevel === 'event_verified', 'handoff-433b 分级应为 A / event_verified');
    return 'measuredBytes=433 (bytes, not tokens); maxChars=2400; generatedInMs=1; modelRewrite=false; no afterTokens';
  });

  run('incident-window', '事故 49m/55m、focus 求和与盲测失败', () => {
    const data = readJsonFrom(evidenceDir, 'observed/incident-window/summary.json');
    const win = data.window;
    assert(
      win &&
        win.windowMinutes === 55 &&
        win.activeMinutes === 49 &&
        win.statisticalStart === '2026-12-12 00:50:00' &&
        win.statisticalEnd === '2026-12-12 01:45:00' &&
        win.activeStart === '2026-12-12 00:55:00' &&
        win.activeEnd === '2026-12-12 01:44:00',
      '事故窗口必须同时保留 55 分钟统计窗与 49 分钟活跃窗双口径',
    );
    assert(
      Array.isArray(data.focusSessions) && data.focusSessions.length === 4,
      'incident focusSessions 应为 4 条',
    );
    let focusSum = 0;
    for (const session of data.focusSessions) {
      assert(/^[0-9a-f]{8}$/i.test(session.shortId || ''), 'focus 会话必须仅使用 8 位短 ID');
      assert(
        session.uncachedInput + session.cachedInput + session.output === session.total,
        `focus 会话 ${session.shortId} 的 token 三项之和不等于 total`,
      );
      focusSum += session.total;
    }
    assert(focusSum === 2000209, `4 个 focus 会话 total 求和应为 2000209，实际 ${focusSum}`);
    assert(data.actual.agyTotal === 2000209, 'actual.agyTotal 应为 2000209');
    assert(
      data.actual.agyUncachedInput === 361199 &&
        data.actual.agyCachedInput === 1578719 &&
        data.actual.agyOutput === 60291,
      '事故 AGY token 三项与源不一致',
    );
    assert(data.actual.dshTotal === 608998, 'actual.dshTotal 应为 608998');
    assert(data.actual.agyTotal + data.actual.dshTotal === 2609207, '事故合并 Token 应为 2609207');
    const cacheHit = roundTo(
      (data.actual.agyCachedInput / (data.actual.agyUncachedInput + data.actual.agyCachedInput)) * 100,
      1,
    );
    assert(
      cacheHit === 81.4 && data.actual.agyCacheHitRatePct === 81.4,
      `事故 AGY 缓存命中率复算不一致: ${cacheHit}`,
    );
    assert(
      data.reconciliation &&
        data.reconciliation.focusSessionsCount === 4 &&
        data.reconciliation.focusSessionsSumTotal === 2000209 &&
        data.reconciliation.delta === 0,
      '事故 reconciliation 字段不一致',
    );

    const blind = data.blindTestFailure;
    assert(blind && blind.charLimit === 120, 'blindTestFailure.charLimit 应为 120');
    assert(blind.deepseekNativeChars === 92, 'blindTestFailure.deepseekNativeChars 应为 92');
    assert(blind.agyRoutedChars === 152, 'blindTestFailure.agyRoutedChars 应为 152');
    assert(
      blind.agyRoutedChars - blind.charLimit === 32 && blind.agyOvershootChars === 32,
      '盲测超限字数复算应为 152 - 120 = 32',
    );
    assert(blind.agyElapsedSeconds === 8.0 && blind.passed === false, '盲测失败样本字段不一致');

    const costs = data.costLossScenarios;
    assert(
      costs &&
        costs.isExactAttributedLoss === false &&
        costs.publishedRangeUsd &&
        costs.publishedRangeUsd.min === 2.19 &&
        costs.publishedRangeUsd.max === 3.12,
      '费用损失情景区间应为 $2.19~$3.12 且明确非精确归因',
    );
    const tierValues = (costs.baselines || []).flatMap((baseline) =>
      (baseline.byTier || []).map((tier) => tier.unoffloadedTokenCostUsd),
    );
    assert(
      tierValues.includes(2.19) && tierValues.includes(3.12),
      '费用情景基线未包含 $2.19 与 $3.12 边界',
    );
    warn(
      'INCIDENT_COST_ESTIMATE',
      '断桥事故费用损失 $2.19~$3.12 仅为基于公开价目与反事实基线的情景估算，非精确归因损失。',
    );
    warn(
      'BLIND_TEST_FAILURE',
      '盲测限 120 字出现失败样本：DeepSeek 原生 92 字通过，AGY 路由 152 字、超限 32 字（8.0s）。',
    );
    return `window=55m, active=49m, focusSum=${focusSum}, cacheHit=${cacheHit}%, blind overshoot=${blind.agyOvershootChars}`;
  });

  run('endurance-scenarios', 'D 级续航公式 (A + D * k) / A 复算', () => {
    const data = readJsonFrom(evidenceDir, 'estimates/endurance-scenarios.json');
    assert(
      data.grade === 'D' && data.verificationLevel === 'scenario_estimate',
      'endurance-scenarios 必须为 D / scenario_estimate',
    );
    assert(data.doNotCiteAsMeasured === true, 'endurance-scenarios 应标记 doNotCiteAsMeasured=true');
    const A = data.inputs && data.inputs.A;
    const D = data.inputs && data.inputs.D;
    assert(A === 22.94 && D === 105.65, `A/D 输入应为 22.94/105.65，实际 ${A}/${D}`);
    assert(Array.isArray(data.scenarios) && data.scenarios.length === 3, '应发布 3 档主情景');
    const multipliers = [];
    for (const scenario of data.scenarios) {
      const computedMultiplier = (A + D * scenario.efficiencyFactor) / A;
      const computedNative = A + D * scenario.efficiencyFactor;
      assert(
        closeTo(scenario.enduranceMultiplier, computedMultiplier, 0.011),
        `k=${scenario.efficiencyFactor} 续航倍数复算不一致: reported=${scenario.enduranceMultiplier}, computed=${computedMultiplier}`,
      );
      assert(
        closeTo(scenario.nativeTotalEqM, computedNative, 0.011),
        `k=${scenario.efficiencyFactor} nativeTotalEqM 复算不一致: reported=${scenario.nativeTotalEqM}, computed=${computedNative}`,
      );
      const computedQuota = (scenario.nativeTotalEqM / data.inputs.impliedFullWeekEqM) * 100;
      assert(
        closeTo(scenario.quotaPctNeeded, computedQuota, 0.1),
        `k=${scenario.efficiencyFactor} quotaPctNeeded 复算不一致: reported=${scenario.quotaPctNeeded}, computed=${computedQuota}`,
      );
      multipliers.push(scenario.enduranceMultiplier);
    }
    assert(
      closeTo(Math.min(...multipliers), 3.3, 0.01) &&
        closeTo(Math.max(...multipliers), 4.68, 0.01),
      `续航区间应为 3.3x~4.7x，实际 ${Math.min(...multipliers)}~${Math.max(...multipliers)}`,
    );
    assert(
      typeof data.rangeLabel === 'string' &&
        data.rangeLabel.includes('3.3') &&
        data.rangeLabel.includes('4.7'),
      'rangeLabel 应覆盖 3.3x~4.7x',
    );
    return `A=${A}, D=${D}, multipliers=${multipliers.join('/')} => 3.3x~4.7x`;
  });

  run('synthetic-legacy-demo', 'E 级合成基线物理隔离与单位瑕疵', () => {
    const data = readJsonFrom(evidenceDir, 'synthetic/legacy-demo-baseline.json');
    assert(
      data.grade === 'E' &&
        data.verificationLevel === 'synthetic_demo' &&
        data.doNotCiteAsMeasured === true &&
        data.observed === false,
      'synthetic/legacy-demo-baseline.json 必须为 E / synthetic_demo / doNotCiteAsMeasured=true',
    );
    assert(
      data.comparison &&
        data.comparison.traditionalTotal === 95400 &&
        data.comparison.hybridTotal === 14800 &&
        data.comparison.savableTokens === 80600,
      '旧版模拟基线 comparison 应为 95400 -> 14800 / savable 80600',
    );
    const stale = (data.anatomyRows || []).find((row) => row.id === 'stale-history');
    assert(
      stale && stale.afterTokens === 433 && String(stale.cutAmount).includes('433B'),
      'stale-history 历史单位瑕疵（433B 误标 afterTokens: 433）应保留并标注',
    );
    assert(
      data.dataQualityNotes &&
        data.dataQualityNotes.legacyUnitBug &&
        data.dataQualityNotes.legacyUnitBug.field === 'afterTokens' &&
        data.dataQualityNotes.legacyUnitBug.value === 433 &&
        data.dataQualityNotes.legacyUnitBug.actualUnit === 'bytes',
      'dataQualityNotes.legacyUnitBug 必须显式标注 bytes 与 afterTokens 混淆',
    );
    const observedDir = join(evidenceDir, 'observed');
    const observedTexts = listJsonFiles(observedDir).map((abs) => readFileSync(abs, 'utf8'));
    for (const text of observedTexts) {
      assert(
        !text.includes('"traditionalTotal"') && !text.includes('"anatomyRows"'),
        'observed/ 下不得混入旧版模拟基线字段',
      );
    }
    return 'grade=E, verificationLevel=synthetic_demo, doNotCiteAsMeasured=true, stale-history afterTokens=433(bytes) flagged';
  });

  run('claims', 'CLAIMS.json 来源存在性与分级合法性', () => {
    const data = readJsonFrom(evidenceDir, 'CLAIMS.json');
    assert(Array.isArray(data.claims) && data.claims.length >= 12, 'CLAIMS.json 应至少包含 12 条主张');
    const ids = new Set();
    for (const claim of data.claims) {
      for (const field of ['id', 'grade', 'verificationLevel', 'sourceFile', 'claim', 'caveats']) {
        assert(
          Object.prototype.hasOwnProperty.call(claim, field),
          `claim 缺少字段 ${field}: ${claim.id || '?'}`,
        );
      }
      assert(typeof claim.id === 'string' && claim.id.length > 0, 'claim.id 必须为非空字符串');
      assert(!ids.has(claim.id), `claim.id 重复: ${claim.id}`);
      ids.add(claim.id);
      assert(ALLOWED_GRADES.has(claim.grade), `非法 grade: ${claim.id} -> ${claim.grade}`);
      assert(
        ALLOWED_VERIFICATION_LEVELS.has(claim.verificationLevel),
        `非法 verificationLevel: ${claim.id} -> ${claim.verificationLevel}`,
      );
      assert(typeof claim.claim === 'string' && claim.claim.length > 0, `claim 正文为空: ${claim.id}`);
      assert(
        Array.isArray(claim.caveats) &&
          claim.caveats.length > 0 &&
          claim.caveats.every((item) => typeof item === 'string'),
        `claim.caveats 必须为非空字符串数组: ${claim.id}`,
      );
      assert(
        typeof claim.sourceFile === 'string' && !isAbsolute(claim.sourceFile),
        `claim.sourceFile 必须为相对路径: ${claim.id}`,
      );
      assert(!claim.sourceFile.split('/').includes('..'), `claim.sourceFile 不得越界: ${claim.id}`);
      const abs = resolve(repoRoot, claim.sourceFile);
      assert(existsSync(abs), `claim.sourceFile 不存在: ${claim.id} -> ${claim.sourceFile}`);
      const rel = toPosix(relative(evidenceDir, abs));
      assert(
        rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel),
        `claim.sourceFile 必须位于 evidence 目录内: ${claim.id} -> ${claim.sourceFile}`,
      );
    }
    for (const id of REQUIRED_CLAIM_IDS) {
      assert(ids.has(id), `CLAIMS.json 缺少必需主张: ${id}`);
    }
    const byId = new Map(data.claims.map((claim) => [claim.id, claim]));
    assert(byId.get('legacy-demo-baseline').grade === 'E', 'legacy-demo-baseline 必须为 E 级');
    assert(
      byId.get('legacy-demo-baseline').verificationLevel === 'synthetic_demo',
      'legacy-demo-baseline 必须为 synthetic_demo',
    );
    assert(byId.get('endurance-scenarios').grade === 'D', 'endurance-scenarios 必须为 D 级');
    assert(
      byId.get('paired-ab-seeded').grade === 'C' &&
        byId.get('paired-ab-seeded').verificationLevel === 'seed_runs_completed',
      'paired-ab-seeded 必须为 C / seed_runs_completed',
    );
    assert(
      byId.get('funnel-37-char-ratio').verificationLevel === 'aggregate_verified',
      'funnel-37-char-ratio 当前应为 aggregate_verified',
    );
    return `${data.claims.length} 条 claims，sourceFile 全部存在，分级与 verificationLevel 合法`;
  });

  run('paired-ab-seeds', 'C 级配对 A/B 首批种子实跑复算', () => {
    const data = readJsonFrom(evidenceDir, 'paired-ab/results.json');
    assert(
      data.grade === 'C' &&
        data.observed === true &&
        data.verificationLevel === 'seed_runs_completed' &&
        data.status === 'seed_runs_completed' &&
        data.completedRuns === 8 &&
        data.repoCommit === '54dc978' &&
        data.executedAt === '2026-12-15T13:31:22Z' &&
        Number.isFinite(Date.parse(data.executedAt)),
      'paired-ab 应为 C / seed_runs_completed / observed=true / completedRuns=8 / repoCommit=54dc978',
    );
    assert(
      typeof data.costAccountingNote === 'string' &&
        data.costAccountingNote.includes('订阅制') &&
        data.costAccountingNote.includes('null'),
      'paired-ab 必须说明订阅制下 USD/Token 如实记为 null',
    );
    assert(Array.isArray(data.tasks) && data.tasks.length === 4, 'paired-ab 应定义 4 个种子任务');
    const kinds = new Set(data.tasks.map((task) => task.kind));
    for (const kind of [
      'single-file-bugfix',
      'three-file-refactor',
      'readonly-large-survey',
      'negative-tiny-edit',
    ]) {
      assert(kinds.has(kind), `paired-ab 缺少任务类型: ${kind}`);
    }
    const taskIds = new Set(data.tasks.map((task) => task.id));
    assert(taskIds.size === 4, 'paired-ab 任务 id 不得重复');

    const arms = ['native-controller', 'full-bridge'];
    const taskFileHashes = new Map();
    for (const task of data.tasks) {
      const promptAbs = join(evidenceDir, 'paired-ab', 'tasks', task.id, 'prompt.txt');
      const verifyAbs = join(evidenceDir, 'paired-ab', 'tasks', task.id, 'verify.mjs');
      assert(existsSync(promptAbs), `paired-ab 缺少 prompt.txt: ${task.id}`);
      assert(existsSync(verifyAbs), `paired-ab 缺少 verify.mjs: ${task.id}`);
      taskFileHashes.set(task.id, {
        promptSha256: sha256Lf(promptAbs),
        verifySha256: sha256Lf(verifyAbs),
      });
    }

    const runs = data.runs;
    assert(
      Array.isArray(runs) && runs.length === 8 && data.completedRuns === runs.length,
      'paired-ab 应有 8 条 runs 且 completedRuns 与之一致',
    );
    const runIds = new Set();
    const seenPairs = new Set();
    const totals = Object.fromEntries(
      arms.map((arm) => [
        arm,
        { totalRuns: 0, acceptedRuns: 0, totalControllerWakeups: 0, totalControllerToolCalls: 0 },
      ]),
    );
    let metadataFailureCount = 0;
    for (const item of runs) {
      assert(
        typeof item.runId === 'string' && item.runId.length > 0,
        'runId 必须为非空字符串',
      );
      assert(!runIds.has(item.runId), `runId 重复: ${item.runId}`);
      runIds.add(item.runId);
      assert(taskIds.has(item.taskId), `未知 taskId: ${item.taskId}`);
      assert(arms.includes(item.arm), `未知 arm: ${item.arm}`);
      const pairKey = `${item.taskId}::${item.arm}`;
      assert(!seenPairs.has(pairKey), `任务×臂出现重复运行: ${pairKey}`);
      seenPairs.add(pairKey);
      assert(item.repoCommit === data.repoCommit, `run repoCommit 不一致: ${item.runId}`);
      const expectedHashes = taskFileHashes.get(item.taskId);
      assert(
        item.promptSha256 === expectedHashes.promptSha256,
        `promptSha256 与任务文件不一致: ${item.runId}`,
      );
      assert(
        item.verifySha256 === expectedHashes.verifySha256,
        `verifySha256 与任务文件不一致: ${item.runId}`,
      );
      assert(
        typeof item.strictAcceptancePass === 'boolean',
        `strictAcceptancePass 必须为布尔: ${item.runId}`,
      );
      if (item.strictAcceptancePass) {
        assert(
          item.failureCode === null && item.failureReason === null,
          `通过运行不得带失败字段: ${item.runId}`,
        );
      } else {
        assert(
          typeof item.failureCode === 'string' && item.failureCode.length > 0,
          `失败运行缺少 failureCode: ${item.runId}`,
        );
        assert(
          typeof item.failureReason === 'string' && item.failureReason.length > 0,
          `失败运行缺少 failureReason: ${item.runId}`,
        );
      }
      if (item.failureCode === 'DSH_HOST_METADATA_SIDEEFFECT') {
        metadataFailureCount += 1;
      }
      for (const field of [
        'controllerWakeups',
        'controllerToolCalls',
        'dshModelTurns',
        'dshStreamedChars',
        'verifyMs',
      ]) {
        assert(
          Number.isInteger(item[field]) && item[field] >= 0,
          `${field} 必须为非负整数: ${item.runId}`,
        );
      }
      assert(
        item.elapsedMs === null ||
          (Number.isFinite(item.elapsedMs) && item.elapsedMs >= 0),
        `elapsedMs 非法: ${item.runId}`,
      );
      assert(item.costUsd === null, `订阅制未计量 USD，costUsd 应为 null: ${item.runId}`);
      const bucket = totals[item.arm];
      bucket.totalRuns += 1;
      if (item.strictAcceptancePass) {
        bucket.acceptedRuns += 1;
      }
      bucket.totalControllerWakeups += item.controllerWakeups;
      bucket.totalControllerToolCalls += item.controllerToolCalls;
    }
    assert(seenPairs.size === 8, `任务×臂组合应覆盖 8 格，实际 ${seenPairs.size}`);
    assert(
      metadataFailureCount === 2,
      `DSH_HOST_METADATA_SIDEEFFECT 失败应为 2 条，实际 ${metadataFailureCount}`,
    );

    const computedAggregate = {};
    for (const arm of arms) {
      const bucket = totals[arm];
      computedAggregate[arm] = {
        totalRuns: bucket.totalRuns,
        acceptedRuns: bucket.acceptedRuns,
        acceptancePassRate: bucket.acceptedRuns / bucket.totalRuns,
        totalControllerWakeups: bucket.totalControllerWakeups,
        controllerWakeupsPerAcceptedTask:
          bucket.totalControllerWakeups / bucket.acceptedRuns,
        totalControllerToolCalls: bucket.totalControllerToolCalls,
      };
    }
    assert(
      computedAggregate['native-controller'].totalRuns === 4 &&
        computedAggregate['native-controller'].acceptedRuns === 4 &&
        computedAggregate['native-controller'].acceptancePassRate === 1 &&
        computedAggregate['native-controller'].totalControllerWakeups === 8 &&
        computedAggregate['native-controller'].controllerWakeupsPerAcceptedTask === 2 &&
        computedAggregate['native-controller'].totalControllerToolCalls === 18,
      'native-controller 复算结果应为 4 runs / 4 accepted / rate=1.0 / wakeups=8 / wakeups-per-accepted=2.0 / toolCalls=18',
    );
    assert(
      computedAggregate['full-bridge'].totalRuns === 4 &&
        computedAggregate['full-bridge'].acceptedRuns === 2 &&
        computedAggregate['full-bridge'].acceptancePassRate === 0.5 &&
        computedAggregate['full-bridge'].totalControllerWakeups === 7 &&
        computedAggregate['full-bridge'].controllerWakeupsPerAcceptedTask === 3.5 &&
        computedAggregate['full-bridge'].totalControllerToolCalls === 8,
      'full-bridge 复算结果应为 4 runs / 2 accepted / rate=0.5 / wakeups=7 / wakeups-per-accepted=3.5 / toolCalls=8',
    );

    const aggregate = data.aggregate || {};
    for (const arm of arms) {
      assert(
        aggregate[arm] && typeof aggregate[arm] === 'object',
        `aggregate 缺少臂: ${arm}`,
      );
      for (const [field, value] of Object.entries(computedAggregate[arm])) {
        assert(
          closeTo(aggregate[arm][field], value, 1e-9),
          `aggregate.${arm}.${field} 复算不一致: reported=${aggregate[arm][field]}, computed=${value}`,
        );
      }
    }
    assert(
      aggregate['full-bridge'].batchWave3TasksWallMs === 100351 &&
        aggregate['full-bridge'].tinyEditElapsedMs === 36554,
      'full-bridge aggregate 应记录 batchWave3TasksWallMs=100351 与 tinyEditElapsedMs=36554',
    );
    const tinyRun = runs.find(
      (item) => item.taskId === 'ab-04-negative-tiny-edit' && item.arm === 'full-bridge',
    );
    assert(
      tinyRun && tinyRun.elapsedMs === aggregate['full-bridge'].tinyEditElapsedMs,
      'ab-04 full-bridge elapsedMs 应与 aggregate.tinyEditElapsedMs 一致',
    );

    const metricsById = new Map(
      (data.northStarMetrics || []).map((metric) => [metric.id, metric]),
    );
    for (const id of [
      'costPerAcceptedTask',
      'controllerEffectiveCostPerAcceptedTask',
    ]) {
      const metric = metricsById.get(id);
      assert(
        metric && metric.currentValue === null,
        `订阅制未计量 USD，${id}.currentValue 应为 null`,
      );
    }
    const wakeupsMetric = metricsById.get('controllerWakeupsPerAcceptedTask');
    assert(
      wakeupsMetric &&
        wakeupsMetric.currentValue &&
        wakeupsMetric.currentValue['native-controller'] === 2 &&
        wakeupsMetric.currentValue['full-bridge'] === 3.5,
      'controllerWakeupsPerAcceptedTask.currentValue 应为 {native-controller:2, full-bridge:3.5}',
    );
    const passMetric = metricsById.get('acceptancePassRate');
    assert(
      passMetric &&
        passMetric.currentValue &&
        passMetric.currentValue['native-controller'] === 1 &&
        passMetric.currentValue['full-bridge'] === 0.5,
      'acceptancePassRate.currentValue 应为 {native-controller:1, full-bridge:0.5}',
    );

    const waveB2 = data.waveB2Rerun;
    assert(
      waveB2 && typeof waveB2 === 'object' && !Array.isArray(waveB2),
      'paired-ab 缺少 waveB2Rerun 复测记录',
    );
    assert(
      waveB2.repoCommit === 'b9097f9' &&
        waveB2.executedAt === '2026-12-15T15:39:26Z' &&
        Number.isFinite(Date.parse(waveB2.executedAt)) &&
        waveB2.arm === 'full-bridge' &&
        typeof waveB2.purpose === 'string' &&
        waveB2.purpose.includes('Wave B2'),
      'waveB2Rerun 元数据应为 repoCommit=b9097f9 / executedAt=2026-12-15T15:39:26Z / arm=full-bridge / purpose 含 Wave B2',
    );
    const waveRuns = waveB2.runs;
    assert(
      Array.isArray(waveRuns) && waveRuns.length === 4,
      'waveB2Rerun 应包含 4 条 full-bridge 复测 runs',
    );
    const waveRunIds = new Set();
    const waveTaskIds = new Set();
    let waveAcceptedRuns = 0;
    let waveMetadataFailures = 0;
    let waveWorkerRegressions = 0;
    let waveWakeups = 0;
    let waveToolCalls = 0;
    for (const item of waveRuns) {
      assert(
        typeof item.runId === 'string' && item.runId.length > 0 && !waveRunIds.has(item.runId),
        `waveB2Rerun runId 非法或重复: ${item.runId}`,
      );
      waveRunIds.add(item.runId);
      assert(taskIds.has(item.taskId), `waveB2Rerun 未知 taskId: ${item.taskId}`);
      assert(!waveTaskIds.has(item.taskId), `waveB2Rerun taskId 重复: ${item.taskId}`);
      waveTaskIds.add(item.taskId);
      assert(
        item.arm === 'full-bridge' && item.repoCommit === 'b9097f9',
        `waveB2Rerun 每条 run 应为 full-bridge / b9097f9: ${item.runId}`,
      );
      assert(
        item.runId === `${item.taskId}:full-bridge:2`,
        `waveB2Rerun runId 不符合二轮复测命名: ${item.runId}`,
      );
      const expectedHashes = taskFileHashes.get(item.taskId);
      assert(
        item.promptSha256 === expectedHashes.promptSha256 &&
          item.verifySha256 === expectedHashes.verifySha256,
        `waveB2Rerun prompt/verify SHA-256 与冻结任务文件不一致: ${item.runId}`,
      );
      assert(
        typeof item.strictAcceptancePass === 'boolean',
        `waveB2Rerun strictAcceptancePass 必须为布尔: ${item.runId}`,
      );
      if (item.strictAcceptancePass) {
        waveAcceptedRuns += 1;
        assert(
          item.failureCode === null && item.failureReason === null,
          `waveB2Rerun 通过运行不得带失败字段: ${item.runId}`,
        );
      } else {
        assert(
          typeof item.failureCode === 'string' && item.failureCode.length > 0,
          `waveB2Rerun 失败运行缺少 failureCode: ${item.runId}`,
        );
        assert(
          typeof item.failureReason === 'string' && item.failureReason.length > 0,
          `waveB2Rerun 失败运行缺少 failureReason: ${item.runId}`,
        );
      }
      if (item.failureCode === 'DSH_HOST_METADATA_SIDEEFFECT') waveMetadataFailures += 1;
      if (item.failureCode === 'WORKER_REGRESSION') waveWorkerRegressions += 1;
      for (const field of [
        'controllerWakeups',
        'controllerToolCalls',
        'dshModelTurns',
        'dshStreamedChars',
        'verifyMs',
      ]) {
        assert(
          Number.isInteger(item[field]) && item[field] >= 0,
          `waveB2Rerun ${field} 必须为非负整数: ${item.runId}`,
        );
      }
      assert(
        item.elapsedMs === null || (Number.isFinite(item.elapsedMs) && item.elapsedMs >= 0),
        `waveB2Rerun elapsedMs 非法: ${item.runId}`,
      );
      assert(
        item.costUsd === null,
        `waveB2Rerun 订阅制未计量 USD，costUsd 应为 null: ${item.runId}`,
      );
      waveWakeups += item.controllerWakeups;
      waveToolCalls += item.controllerToolCalls;
    }
    assert(
      waveTaskIds.size === 4 && waveRunIds.size === 4,
      'waveB2Rerun 4 条 runs 必须覆盖全部 4 个任务且不重复',
    );
    assert(
      waveAcceptedRuns === 3 &&
        waveMetadataFailures === 0 &&
        waveWorkerRegressions === 1,
      `waveB2Rerun 复算应为 accepted=3 / metadataFailures=0 / workerRegressions=1，实际 ${waveAcceptedRuns}/${waveMetadataFailures}/${waveWorkerRegressions}`,
    );
    const waveAgg = waveB2.aggregate || {};
    assert(
      waveAgg.totalRuns === 4 &&
        waveAgg.acceptedRuns === 3 &&
        waveAgg.acceptancePassRate === 0.75 &&
        waveAgg.metadataSideEffectFailures === 0 &&
        waveAgg.workerRegressionFailures === 1,
      'waveB2Rerun.aggregate 应为 totalRuns=4 / acceptedRuns=3 / acceptancePassRate=0.75 / metadataSideEffectFailures=0 / workerRegressionFailures=1',
    );
    assert(
      waveAgg.totalControllerWakeups === 7 &&
        waveWakeups === waveAgg.totalControllerWakeups &&
        waveAgg.totalControllerToolCalls === 8 &&
        waveToolCalls === waveAgg.totalControllerToolCalls &&
        closeTo(waveAgg.controllerWakeupsPerAcceptedTask, 7 / 3, 1e-9),
      'waveB2Rerun.aggregate 复算应为 wakeups=7 / toolCalls=8 / wakeupsPerAccepted=7/3',
    );
    assert(
      waveAgg.batchWave3TasksWallMs === 54825 && waveAgg.tinyEditElapsedMs === 18522,
      'waveB2Rerun.aggregate 应记录 batchWave3TasksWallMs=54825 与 tinyEditElapsedMs=18522',
    );
    const waveTinyRun = waveRuns.find((item) => item.taskId === 'ab-04-negative-tiny-edit');
    assert(
      waveTinyRun &&
        waveTinyRun.elapsedMs === waveAgg.tinyEditElapsedMs &&
        waveTinyRun.strictAcceptancePass === true,
      'waveB2Rerun ab-04 elapsedMs 应与 aggregate.tinyEditElapsedMs 一致且严格通过',
    );
    const waveAb02 = waveRuns.find((item) => item.taskId === 'ab-02-three-file-refactor');
    assert(
      waveAb02 &&
        waveAb02.strictAcceptancePass === false &&
        waveAb02.failureCode === 'WORKER_REGRESSION',
      'waveB2Rerun ab-02 应如实保留 WORKER_REGRESSION 失败',
    );
    assert(
      typeof waveB2.notes === 'string' &&
        waveB2.notes.includes('2/4') &&
        waveB2.notes.includes('3/4') &&
        waveB2.notes.includes('WORKER_REGRESSION') &&
        waveB2.notes.includes('.dsh-ops'),
      'waveB2Rerun.notes 应披露 2/4 → 0/4、2/4 → 3/4、WORKER_REGRESSION 与 .dsh-ops 写盘竞态',
    );

    warn(
      'PAIRED_AB_SEED_CAVEATS',
      'C 级 paired-ab 首批 8 次种子实跑（n=1）中，full-bridge 有 2/4 因 DSH 宿主自动创建 .dsh-context/.dsh-ops 触发严格目录洁净度失败（DSH_HOST_METADATA_SIDEEFFECT）；AGY 订阅制未暴露单轮实时 USD/Token，costUsd 与加权 Token 记为 null；每任务每臂仅 n=1，不是统计显著结论。Wave B2 复测（b9097f9，full-bridge 4 项）：宿主元数据副作用失败 2/4 → 0/4、严格通过 3/4，但 ab-02 如实保留 1 例 WORKER_REGRESSION 与 Windows 回合末 .dsh-ops/panel 写盘竞态，4 条 costUsd 仍为 null。',
    );
    return `seed_runs_completed, completedRuns=8, native=4/4 (rate=1.0, wakeups=8, wakeups/accepted=2.0, tools=18), full-bridge=2/4 (rate=0.5, wakeups=7, wakeups/accepted=3.5, tools=8), metadataFailures=2, USD=null; waveB2(b9097f9 full-bridge)=3/4 (rate=0.75, wakeups=7, wakeups/accepted=2.3333, tools=8, metadataFailures=0, workerRegressionFailures=1, USD=null)`;
  });

  return {
    ok: failures.length === 0,
    checks,
    failures,
    warnings,
    summary: {
      checks: checks.length,
      passed: checks.filter((check) => check.ok).length,
      failed: failures.length,
      warnings: warnings.length,
    },
  };
}

function renderText(result) {
  const lines = ['Evidence Pack v1 verification'];
  for (const check of result.checks) {
    lines.push(`[${check.ok ? 'OK' : 'FAIL'}] ${check.id}: ${check.detail}`);
  }
  for (const warning of result.warnings) {
    lines.push(`[WARN] ${warning.code}: ${warning.message}`);
  }
  lines.push(
    `Result: ${result.ok ? 'PASS' : 'FAIL'} (${result.summary.checks} checks, ${result.summary.failed} failed, ${result.summary.warnings} warnings)`,
  );
  return lines.join('\n');
}

function isCliEntry() {
  if (!process.argv[1]) {
    return false;
  }
  return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
}

if (isCliEntry()) {
  const wantJson = process.argv.slice(2).includes('--json');
  const result = verifyEvidence();
  if (wantJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderText(result));
  }
  process.exitCode = result.ok ? 0 : 1;
}
