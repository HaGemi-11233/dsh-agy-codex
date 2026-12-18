import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  estimateTokens,
  estimateMessagesTokens,
  attributeRequestTokens,
} from '../dsh-plugin/lib/core/token-estimator.mjs';
import {
  ASTRA_INPUT_COST_FORMULA,
  computeAstraInputCost,
  DEFAULT_SQLITE_LEDGER_FILENAME,
  isSqliteAvailable,
  SqliteDeltaLedger,
} from '../dsh-plugin/lib/core/sqlite-ledger.mjs';
import { parseLedgerReportArgs, runLedgerReport } from '../scripts/ledger-report.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('token estimator: empty values, English, code, CJK and whitespace', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);

  const english = estimateTokens('Hello world, this is a deterministic token estimator.');
  assert.ok(Number.isInteger(english));
  assert.ok(english > 5, `expected english estimate > 5, got ${english}`);

  const code = estimateTokens('const x = foo(bar, 42);\n  if (x > 0) {\n    return x;\n  }');
  assert.ok(code > 10, `expected code estimate > 10, got ${code}`);
  assert.equal(
    estimateTokens('    const x = 1;') > estimateTokens('const x = 1;'),
    true,
    'leading indentation should add tokens',
  );

  assert.equal(estimateTokens('中文'), 2);
  const cjk = estimateTokens('三端统一账本与配对对比视图');
  assert.ok(cjk >= 10, `expected CJK estimate >= 10, got ${cjk}`);

  const unicode = estimateTokens('café 🚀');
  assert.ok(unicode > 0);
});

test('token estimator: messages framing and tool calls', () => {
  assert.equal(estimateMessagesTokens([]), 0);
  assert.equal(estimateMessagesTokens(null), 0);

  const one = estimateMessagesTokens([{ role: 'user', content: 'hello' }]);
  const two = estimateMessagesTokens([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
  ]);
  assert.ok(one > 0);
  assert.ok(two > one);

  const withoutTools = estimateMessagesTokens([{ role: 'assistant', content: 'x' }]);
  const withTools = estimateMessagesTokens([
    {
      role: 'assistant',
      content: 'x',
      toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }],
    },
  ]);
  assert.ok(withTools > withoutTools);

  const withArrayContent = estimateMessagesTokens([
    { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] },
  ]);
  assert.ok(withArrayContent > 0);
});

test('token attribution: L1 usage wins and keeps L2 reference ratio', () => {
  const l1 = attributeRequestTokens({
    usage: {
      prompt_tokens: 1000,
      cached_tokens: 400,
      completion_tokens: 200,
      reasoning_tokens: 50,
    },
    promptText: 'Hello world',
    completionText: 'Done.',
    model: 'gpt-test',
  });
  assert.equal(l1.sourceLayer, 'L1_usage');
  assert.equal(l1.inputTokens, 1000);
  assert.equal(l1.cachedInputTokens, 400);
  assert.equal(l1.uncachedInputTokens, 600);
  assert.equal(l1.reasoningOutputTokens, 50);
  assert.equal(l1.outputTokens, 200);
  assert.ok(l1.estimatedInputTokens > 0);
  assert.ok(l1.estimatedOutputTokens > 0);
  assert.equal(typeof l1.estimationErrorRatio, 'number');
  assert.ok(l1.estimationErrorRatio > 0);
  assert.equal(l1.model, 'gpt-test');
});

test('token attribution: falls back to L2 when usage is missing or zero', () => {
  const l2 = attributeRequestTokens({
    usage: null,
    messages: [{ role: 'user', content: '请估算这段中文请求的 token' }],
    completionText: '好的，我来回答。',
    model: 'local-model',
  });
  assert.equal(l2.sourceLayer, 'L2_estimate');
  assert.ok(l2.inputTokens > 0);
  assert.equal(l2.inputTokens, l2.estimatedInputTokens);
  assert.equal(l2.uncachedInputTokens, l2.inputTokens);
  assert.equal(l2.cachedInputTokens, 0);
  assert.equal(l2.reasoningOutputTokens, 0);
  assert.ok(l2.outputTokens > 0);
  assert.equal(l2.outputTokens, l2.estimatedOutputTokens);
  assert.equal(l2.estimationErrorRatio, null);

  const zeroUsage = attributeRequestTokens({
    usage: { inputTokens: 0, outputTokens: 0 },
    promptText: 'fallback prompt',
  });
  assert.equal(zeroUsage.sourceLayer, 'L2_estimate');
  assert.ok(zeroUsage.inputTokens > 0);
});

test('delta-ledger contract schema is closed and path-free', () => {
  const schemaPath = path.join(REPO_ROOT, 'contracts', 'delta-ledger-event.schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  const event = schema.definitions.requestDeltaEvent;
  assert.equal(event.type, 'object');
  assert.equal(event.additionalProperties, false);
  assert.equal(event.properties.eventType.const, 'request_delta');
  assert.deepEqual(event.properties.provider.enum, ['agy', 'codex', 'dsh']);
  assert.deepEqual(event.properties.sourceLayer.enum, ['L1_usage', 'L2_estimate']);
  assert.deepEqual(event.properties.cohort.enum, ['baseline', 'treatment', null]);

  const expectedRequired = [
    'eventType',
    'provider',
    'timestamp',
    'sessionId',
    'threadId',
    'turnId',
    'taskId',
    'workspaceRoot',
    'mode',
    'phase',
    'model',
    'requestedModel',
    'reasoningEffort',
    'requestSeq',
    'sourceLayer',
    'cohort',
    'experimentTag',
    'inputTokens',
    'cachedInputTokens',
    'uncachedInputTokens',
    'reasoningOutputTokens',
    'outputTokens',
    'estimatedInputTokens',
    'estimatedOutputTokens',
    'elapsedMs',
    'toolCallsCount',
    'meta',
  ];
  assert.deepEqual([...event.required].sort(), [...expectedRequired].sort());
  const expectedOptional = [
    'dedupeKey',
    'usageQuality',
    'usageSource',
    'outputCost',
    'emptyPollCount',
    'emptyPollRatio',
    'duplicateReadCount',
    'duplicateReadRatio',
    'offloadedExecCount',
    'totalExecCount',
  ];
  assert.deepEqual(
    Object.keys(event.properties).sort(),
    [...expectedRequired, ...expectedOptional].sort(),
  );
  assert.deepEqual(event.properties.usageQuality.enum, ['measured', 'estimated', null]);
  assert.equal(event.properties.outputCost.minimum, 0);
  assert.equal(event.properties.emptyPollRatio.maximum, 1);
  assert.equal(event.properties.duplicateReadRatio.maximum, 1);
  assert.ok(event.properties.dedupeKey.type.includes('null'));
  assert.ok(event.properties.usageSource.type.includes('null'));

  // 零本机绝对路径硬编码（排除 URL 的 // 形态）
  const absPathPattern = new RegExp(
    String.raw`(?:^|[^A-Za-z0-9])(?:[A-Za-z]:\\|/(?:Users|home|root|tmp|var|opt|usr)/)`,
  );
  const filesToCheck = [
    schemaPath,
    path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'token-estimator.mjs'),
    path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'sqlite-ledger.mjs'),
  ];
  for (const file of filesToCheck) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(absPathPattern.test(text), false, `absolute path found in ${path.basename(file)}`);
  }
  assert.equal(DEFAULT_SQLITE_LEDGER_FILENAME.includes('/'), false);
  assert.equal(DEFAULT_SQLITE_LEDGER_FILENAME.includes('\\'), false);
});

test(
  'SqliteDeltaLedger in-memory: append-only rows, fields, queries, summarize, quota',
  { skip: !isSqliteAvailable() },
  () => {
    const ledger = new SqliteDeltaLedger({ inMemory: true });
    assert.equal(ledger.dbPath, ':memory:');

    const r1 = ledger.recordRequestDelta({
      provider: 'agy',
      timestamp: '2026-03-01T00:00:00.000Z',
      sessionId: 's1',
      threadId: 'th1',
      turnId: 't1',
      taskId: 'task1',
      workspaceRoot: '/runtime/workspace',
      mode: 'codex_run',
      phase: 'build',
      model: 'gemini-x',
      requestedModel: 'gemini-x',
      reasoningEffort: 'high',
      requestSeq: 0,
      cohort: 'baseline',
      experimentTag: 'exp-1',
      usage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200, reasoningOutputTokens: 50 },
      promptText: 'hello world',
      completionText: 'done',
      elapsedMs: 1200,
      toolCallsCount: 2,
      meta: { note: 'ok', nested: { a: 1 } },
      extraField: 'must be clipped',
    });
    assert.equal(typeof r1.id, 'number');
    assert.equal(r1.writeError, undefined);
    assert.equal(r1.sourceLayer, 'L1_usage');
    assert.equal(r1.inputTokens, 1000);
    assert.equal(r1.cachedInputTokens, 400);
    assert.equal(r1.uncachedInputTokens, 600);
    assert.equal(r1.reasoningOutputTokens, 50);
    assert.equal(r1.outputTokens, 200);
    assert.equal('extraField' in r1, false);

    const r2 = ledger.recordRequestDelta({
      provider: 'codex',
      timestamp: '2026-03-01T00:00:05.000Z',
      sessionId: 's1',
      turnId: 't1',
      requestSeq: 1,
      model: 'codex-mini',
      promptText: 'Implement a sqlite ledger with append only triggers.',
      completionText: 'Here is the code: const ledger = new SqliteDeltaLedger();',
      elapsedMs: 800,
      toolCallsCount: 1,
    });
    assert.equal(r2.sourceLayer, 'L2_estimate');
    assert.ok(r2.inputTokens > 0);
    assert.equal(r2.inputTokens, r2.estimatedInputTokens);
    assert.equal(r2.uncachedInputTokens, r2.inputTokens);
    assert.equal(r2.cachedInputTokens, 0);
    assert.equal(r2.reasoningOutputTokens, 0);
    assert.ok(r2.outputTokens > 0);
    assert.equal(r2.outputTokens, r2.estimatedOutputTokens);

    const r3 = ledger.recordRequestDelta({
      provider: 'dsh',
      timestamp: '2026-03-01T00:00:10.000Z',
      sessionId: 's2',
      turnId: 't2',
      requestSeq: 0,
      model: 'deepseek',
      inputTokens: 500,
      cachedInputTokens: 100,
      outputTokens: 100,
      elapsedMs: 500,
      toolCallsCount: 0,
    });
    assert.equal(r3.sourceLayer, 'L1_usage');
    assert.equal(r3.uncachedInputTokens, 400);

    const all = ledger.queryDeltas();
    assert.equal(all.length, 3);
    assert.ok(all[0].id < all[1].id);
    assert.ok(all[1].id < all[2].id);

    const expectedKeys = [
      'id',
      'eventType',
      'provider',
      'timestamp',
      'sessionId',
      'threadId',
      'turnId',
      'taskId',
      'workspaceRoot',
      'mode',
      'phase',
      'model',
      'requestedModel',
      'reasoningEffort',
      'requestSeq',
      'sourceLayer',
      'cohort',
      'experimentTag',
      'inputTokens',
      'cachedInputTokens',
      'uncachedInputTokens',
      'reasoningOutputTokens',
      'outputTokens',
      'estimatedInputTokens',
      'estimatedOutputTokens',
      'elapsedMs',
      'toolCallsCount',
      'meta',
    ];
    for (const key of expectedKeys) assert.ok(key in all[0], `missing field ${key}`);
    assert.equal(all[0].eventType, 'request_delta');
    assert.equal(all[0].threadId, 'th1');
    assert.equal(all[0].taskId, 'task1');
    assert.equal(all[0].workspaceRoot, '/runtime/workspace');
    assert.equal(all[0].mode, 'codex_run');
    assert.equal(all[0].phase, 'build');
    assert.equal(all[0].requestedModel, 'gemini-x');
    assert.equal(all[0].reasoningEffort, 'high');
    assert.deepEqual(all[0].meta, { note: 'ok', nested: { a: 1 } });

    assert.equal(ledger.queryDeltas({ provider: 'agy' }).length, 1);
    assert.equal(ledger.queryDeltas({ sessionId: 's1' }).length, 2);
    assert.equal(ledger.queryDeltas({ threadId: 'th1' }).length, 1);
    assert.equal(ledger.queryDeltas({ turnId: 't2' }).length, 1);
    assert.equal(ledger.queryDeltas({ taskId: 'task1' }).length, 1);
    assert.equal(ledger.queryDeltas({ workspaceRoot: '/runtime/workspace' }).length, 1);
    assert.equal(ledger.queryDeltas({ mode: 'codex_run' }).length, 1);
    assert.equal(ledger.queryDeltas({ cohort: 'baseline' }).length, 1);
    assert.equal(ledger.queryDeltas({ experimentTag: 'exp-1' }).length, 1);
    assert.equal(ledger.queryDeltas({ sourceLayer: 'L2_estimate' }).length, 1);
    assert.equal(ledger.queryDeltas({ limit: 1 }).length, 1);
    assert.equal(
      ledger.queryDeltas({
        sinceMs: Date.parse('2026-03-01T00:00:05.000Z'),
        untilMs: Date.parse('2026-03-01T00:00:10.000Z'),
      }).length,
      2,
    );

    const summary = ledger.summarize();
    assert.equal(summary.totalRequests, 3);
    assert.equal(summary.totalTurns, 2);
    assert.equal(summary.avgRequestsPerTurn, 1.5);
    assert.equal(summary.byProvider.agy.requests, 1);
    assert.equal(summary.byProvider.codex.requests, 1);
    assert.equal(summary.byProvider.dsh.requests, 1);
    assert.equal(summary.byModel['gemini-x'].requests, 1);
    assert.equal(summary.byModel['codex-mini'].requests, 1);
    assert.equal(summary.byModel.deepseek.requests, 1);
    assert.equal(summary.bySourceLayer.L1_usage.requests, 2);
    assert.equal(summary.bySourceLayer.L2_estimate.requests, 1);
    assert.equal(summary.bySourceLayer.L1_usage.ratio, 0.6667);
    assert.equal(summary.bySourceLayer.L2_estimate.ratio, 0.3333);
    assert.equal(summary.totals.inputTokens, 1000 + r2.inputTokens + 500);
    assert.equal(summary.totals.cachedInputTokens, 500);
    assert.equal(summary.totals.elapsedMs, 2500);
    assert.equal(summary.totals.toolCallsCount, 3);
    assert.ok(summary.totals.cacheHitRate > 0 && summary.totals.cacheHitRate < 1);

    const quota = ledger.recordQuota({
      provider: 'agy',
      timestamp: '2026-03-01T00:00:00.000Z',
      planType: 'pro',
      source: 'test',
      window5h: {
        usedPercent: 10,
        remainingPercent: 90,
        resetsAt: '2026-03-01T05:00:00.000Z',
      },
      window7d: null,
    });
    assert.equal(typeof quota.id, 'number');
    assert.equal(quota.writeError, undefined);
    assert.equal(quota.window7d, null);
    const quotaRows = ledger.db
      .prepare('SELECT provider, plan_type, window5h_json, window7d_json FROM quota_snapshots')
      .all();
    assert.equal(quotaRows.length, 1);
    assert.equal(quotaRows[0].provider, 'agy');
    assert.equal(quotaRows[0].plan_type, 'pro');
    assert.ok(String(quotaRows[0].window5h_json).includes('usedPercent'));
    assert.equal(quotaRows[0].window7d_json, null);

    assert.throws(() => ledger.db.exec('DELETE FROM request_deltas'), /append-only/);
    assert.throws(
      () => ledger.db.exec("UPDATE request_deltas SET provider = 'codex'"),
      /append-only/,
    );

    ledger.close();
    ledger.close();
    const afterClose = ledger.recordRequestDelta({ provider: 'agy', inputTokens: 10, outputTokens: 5 });
    assert.equal(afterClose.eventType, 'request_delta');
    assert.equal(typeof afterClose.writeError, 'string');
    assert.ok(afterClose.writeError.length > 0);

    // 循环 meta 序列化失败也不得抛出
    const ledger2 = new SqliteDeltaLedger({ inMemory: true });
    const circularMeta = {};
    circularMeta.self = circularMeta;
    const badMeta = ledger2.recordRequestDelta({
      provider: 'agy',
      inputTokens: 10,
      outputTokens: 5,
      meta: circularMeta,
    });
    assert.equal(typeof badMeta.writeError, 'string');
    assert.equal(ledger2.queryDeltas().length, 0);
    ledger2.close();
  },
);

test(
  'SqliteDeltaLedger temp file: WAL mode, persistence and idempotent close',
  { skip: !isSqliteAvailable() },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3a-delta-ledger-'));
    try {
      const dbPath = path.join(dir, 'ledger.sqlite');
      const ledger = new SqliteDeltaLedger({ dbPath });
      assert.equal(ledger.inMemory, false);
      const modeRow = ledger.db.prepare('PRAGMA journal_mode').get();
      assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal');
      const timeoutRow = ledger.db.prepare('PRAGMA busy_timeout').get();
      assert.ok(Number(Object.values(timeoutRow)[0]) >= 5000);

      const row = ledger.recordRequestDelta({
        provider: 'codex',
        timestamp: '2026-04-01T00:00:00.000Z',
        sessionId: 's',
        turnId: 't',
        requestSeq: 0,
        inputTokens: 100,
        cachedInputTokens: 50,
        outputTokens: 20,
      });
      assert.equal(row.writeError, undefined);
      assert.equal(ledger.queryDeltas({ provider: 'codex' }).length, 1);

      ledger.close();
      ledger.close();
      assert.ok(fs.existsSync(dbPath));

      const reopened = new SqliteDeltaLedger({ dbPath });
      assert.equal(reopened.queryDeltas().length, 1);
      reopened.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'SqliteDeltaLedger compareAB: cohort mode, splitAtMs mode and external metrics',
  { skip: !isSqliteAvailable() },
  () => {
    const ledger = new SqliteDeltaLedger({ inMemory: true });

    // 干扰项：不同 experimentTag
    ledger.recordRequestDelta({
      provider: 'agy',
      experimentTag: 'exp-other',
      cohort: 'baseline',
      timestamp: '2026-05-01T00:00:00.000Z',
      sessionId: 'noise',
      turnId: 'nt',
      inputTokens: 5000,
      cachedInputTokens: 0,
      outputTokens: 100,
      elapsedMs: 9000,
    });

    // baseline：1 turn / 2 requests
    ledger.recordRequestDelta({
      provider: 'agy',
      mode: 'codex_run',
      experimentTag: 'exp-ab',
      cohort: 'baseline',
      timestamp: '2026-05-01T00:00:00.000Z',
      sessionId: 'b1',
      turnId: 'bt1',
      requestSeq: 0,
      inputTokens: 1000,
      cachedInputTokens: 500,
      uncachedInputTokens: 500,
      outputTokens: 100,
      elapsedMs: 1000,
      toolCallsCount: 1,
    });
    ledger.recordRequestDelta({
      provider: 'agy',
      mode: 'codex_run',
      experimentTag: 'exp-ab',
      cohort: 'baseline',
      timestamp: '2026-05-01T00:00:01.000Z',
      sessionId: 'b1',
      turnId: 'bt1',
      requestSeq: 1,
      inputTokens: 1000,
      cachedInputTokens: 500,
      uncachedInputTokens: 500,
      outputTokens: 100,
      elapsedMs: 1000,
      toolCallsCount: 1,
    });
    // treatment：1 turn / 1 request
    ledger.recordRequestDelta({
      provider: 'agy',
      mode: 'codex_run',
      experimentTag: 'exp-ab',
      cohort: 'treatment',
      timestamp: '2026-05-02T00:00:00.000Z',
      sessionId: 't1',
      turnId: 'tt1',
      requestSeq: 0,
      inputTokens: 800,
      cachedInputTokens: 600,
      uncachedInputTokens: 200,
      outputTokens: 100,
      elapsedMs: 500,
      toolCallsCount: 0,
    });

    const ab = ledger.compareAB({ experimentTag: 'exp-ab', provider: 'agy', mode: 'codex_run' });
    assert.equal(ab.baseline.totalRequests, 2);
    assert.equal(ab.baseline.totalTurns, 1);
    assert.equal(ab.baseline.inputTokensPerTurn, 2000);
    assert.equal(ab.treatment.totalRequests, 1);
    assert.equal(ab.treatment.totalTurns, 1);
    assert.equal(ab.treatment.inputTokensPerTurn, 800);
    assert.equal(ab.delta.inputTokensPerTurnPct, -60);
    assert.equal(ab.delta.uncachedInputPerTurnPct, -80);
    assert.equal(ab.delta.requestsPerTurnPct, -50);
    assert.equal(ab.delta.cacheHitRateDiff, 0.25);
    assert.equal(ab.delta.elapsedMsPerTurnPct, -75);
    assert.deepEqual(ab.externalMetrics.waitContinue, {
      waitCount: 0,
      totalContinueCount: 0,
      savedModelTurns: 0,
      totalDurationMs: 0,
    });

    // splitAtMs 模式（cohort 为 null）
    ledger.recordRequestDelta({
      provider: 'codex',
      experimentTag: 'exp-split',
      timestamp: '2026-06-01T00:00:00.000Z',
      sessionId: 'pre',
      turnId: 'pre-turn',
      inputTokens: 600,
      cachedInputTokens: 300,
      uncachedInputTokens: 300,
      outputTokens: 50,
      elapsedMs: 600,
    });
    ledger.recordRequestDelta({
      provider: 'codex',
      experimentTag: 'exp-split',
      timestamp: '2026-06-02T00:00:00.000Z',
      sessionId: 'post',
      turnId: 'post-turn',
      inputTokens: 300,
      cachedInputTokens: 300,
      uncachedInputTokens: 0,
      outputTokens: 50,
      elapsedMs: 300,
    });
    const split = ledger.compareAB({
      experimentTag: 'exp-split',
      splitAtMs: Date.parse('2026-06-01T12:00:00.000Z'),
    });
    assert.equal(split.baseline.totalRequests, 1);
    assert.equal(split.treatment.totalRequests, 1);
    assert.equal(split.delta.inputTokensPerTurnPct, -50);
    assert.equal(split.delta.uncachedInputPerTurnPct, -100);
    assert.equal(split.delta.cacheHitRateDiff, 0.5);
    assert.equal(split.delta.elapsedMsPerTurnPct, -50);

    // 联合 read-guard JSONL 与 W1b waitObservability
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3a-delta-external-'));
    try {
      const readGuardPath = path.join(dir, 'read-guard-metrics.jsonl');
      const records = [
        { ts: '2026-01-01T00:00:00.000Z', cid: 'c1', action: 'deny', bytes: 5000, pathHash: 'p1' },
        {
          ts: '2026-01-01T00:00:30.000Z',
          cid: 'c1',
          action: 'allow_ranged',
          rangedSpan: 100,
          pathHash: 'p1',
        },
        { ts: '2026-01-01T00:01:00.000Z', cid: 'c2', action: 'allow_small', bytes: 100, pathHash: 'p2' },
      ];
      fs.writeFileSync(
        readGuardPath,
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
        'utf8',
      );

      const withExternal = ledger.compareAB({
        experimentTag: 'exp-ab',
        provider: 'agy',
        readGuardMetricsPath: readGuardPath,
        waitObservability: [
          { waitCount: 2, totalContinueCount: 1, savedModelTurns: 1, totalDurationMs: 1500 },
          { waitCount: 1, totalContinueCount: 2, savedModelTurns: 1, totalDurationMs: 500 },
        ],
      });
      assert.deepEqual(withExternal.externalMetrics.readGuard, {
        total: 3,
        denied: 1,
        denyRate: 0.3333,
        recoveredByRangeCount: 1,
        savedBytesEstimate: 5000,
      });
      assert.deepEqual(withExternal.externalMetrics.waitContinue, {
        waitCount: 3,
        totalContinueCount: 3,
        savedModelTurns: 2,
        totalDurationMs: 2000,
      });

      const missing = ledger.compareAB({
        experimentTag: 'exp-ab',
        readGuardMetricsPath: path.join(dir, 'does-not-exist.jsonl'),
      });
      assert.deepEqual(missing.externalMetrics.readGuard, {
        total: 0,
        denied: 0,
        denyRate: 0,
        recoveredByRangeCount: 0,
        savedBytesEstimate: 0,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    ledger.close();
  },
);

test('Astra input cost formula: weights and three-session baseline 72.9% share', () => {
  assert.equal(ASTRA_INPUT_COST_FORMULA, '1.25 * uncached + 0.05 * cached');
  const cost = computeAstraInputCost(277300, 18640000);
  assert.equal(cost.uncachedInputCost, 346625);
  assert.equal(cost.cachedInputCost, 932000);
  assert.equal(cost.weightedInputCost, 1278625);
  assert.equal(cost.cachedCostShare, 0.7289);
  assert.equal(`${(Math.round(cost.cachedCostShare * 1000) / 10).toFixed(1)}%`, '72.9%');
  assert.deepEqual(computeAstraInputCost(0, 0), {
    uncachedInputCost: 0,
    cachedInputCost: 0,
    weightedInputCost: 0,
    cachedCostShare: 0,
  });
});

test(
  'SqliteDeltaLedger summarize/compareAB and ledger-report expose weighted input cost fields',
  { skip: !isSqliteAvailable() },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3a-astra-cost-'));
    try {
      const dbPath = path.join(dir, 'ledger.sqlite');
      const ledger = new SqliteDeltaLedger({ dbPath });
      const delta = ledger.recordRequestDelta({
        provider: 'codex',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 's-astra',
        turnId: 't-astra',
        cohort: 'baseline',
        model: 'gpt-6.3-astra',
        usage: {
          inputTokens: 18917300,
          cachedInputTokens: 18640000,
          uncachedInputTokens: 277300,
          outputTokens: 1000,
        },
      });
      assert.equal(delta.writeError, undefined);

      const summary = ledger.summarize();
      assert.equal(summary.totals.uncachedInputTokens, 277300);
      assert.equal(summary.totals.cachedInputTokens, 18640000);
      assert.equal(summary.totals.uncachedInputCost, 346625);
      assert.equal(summary.totals.cachedInputCost, 932000);
      assert.equal(summary.totals.weightedInputCost, 1278625);
      assert.equal(summary.totals.cachedCostShare, 0.7289);
      assert.equal(summary.costFormula, ASTRA_INPUT_COST_FORMULA);
      // 既有字段向后兼容：cacheHitRate 仍按 cached / input 原口径计算
      assert.equal(summary.totals.cacheHitRate, 0.9853);

      const ab = ledger.compareAB();
      assert.equal(ab.baseline.totals.weightedInputCost, 1278625);
      assert.equal(ab.baseline.totals.cachedInputCost, 932000);
      assert.equal(ab.baseline.cachedCostShare, 0.7289);
      assert.equal(ab.baseline.weightedInputCostPerTurn, 1278625);
      assert.equal(ab.costFormula, ASTRA_INPUT_COST_FORMULA);
      ledger.close();

      const human = runLedgerReport({ dbPath, limit: 1 });
      assert.equal(human.ok, true);
      assert.ok(human.output.includes(ASTRA_INPUT_COST_FORMULA));
      assert.ok(human.output.includes('加权输入成本: 1278625'));
      assert.ok(human.output.includes('缓存读取成本: 932000'));
      assert.ok(human.output.includes('缓存读取成本占比: 72.9%'));

      const abReport = runLedgerReport({ dbPath, limit: 1, ab: true });
      assert.ok(abReport.output.includes('A/B 对比'));
      assert.ok(abReport.output.includes('weightedInputCost'));
      assert.ok(abReport.output.includes('cachedCostShare'));
      assert.ok(abReport.output.includes('72.9%'));

      const jsonReport = runLedgerReport({ dbPath, limit: 1, json: true });
      const parsed = JSON.parse(jsonReport.output);
      assert.equal(parsed.costFormula, ASTRA_INPUT_COST_FORMULA);
      assert.equal(parsed.summary.totals.weightedInputCost, 1278625);
      assert.equal(parsed.summary.totals.cachedInputCost, 932000);
      assert.equal(parsed.summary.totals.cachedCostShare, 0.7289);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'SqliteDeltaLedger summarizeTask: taskId spans agy/codex/dsh with measured/estimated split',
  { skip: !isSqliteAvailable() },
  () => {
    const ledger = new SqliteDeltaLedger({ inMemory: true });

    const agyRow = ledger.recordRequestDelta({
      provider: 'agy',
      timestamp: '2026-08-01T00:00:00.000Z',
      sessionId: 's-agy',
      turnId: 't-agy',
      taskId: 'task-tri',
      model: 'gemini-x',
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 100,
      elapsedMs: 100,
      taskSuccess: true,
    });
    assert.equal(agyRow.writeError, undefined);
    assert.equal(agyRow.usageQuality, 'measured');
    assert.equal(agyRow.usageSource, 'provider_reported');
    assert.equal(agyRow.outputCost, 100);

    const codexRow = ledger.recordRequestDelta({
      provider: 'codex',
      timestamp: '2026-08-01T00:00:01.000Z',
      sessionId: 's-codex',
      turnId: 't-codex',
      taskId: 'task-tri',
      model: 'codex-mini',
      promptText: 'Implement a task ledger across three providers.',
      completionText: 'Done with implementation and verification.',
      elapsedMs: 300,
      taskSuccess: true,
    });
    assert.equal(codexRow.writeError, undefined);
    assert.equal(codexRow.sourceLayer, 'L2_estimate');
    assert.equal(codexRow.usageQuality, 'estimated');
    assert.equal(codexRow.usageSource, 'local_estimate');
    assert.equal(codexRow.outputCost, codexRow.outputTokens);

    const dshRow = ledger.recordRequestDelta({
      provider: 'dsh',
      timestamp: '2026-08-01T00:00:02.000Z',
      sessionId: 's-dsh',
      turnId: 't-dsh',
      taskId: 'task-tri',
      model: 'deepseek',
      inputTokens: 500,
      cachedInputTokens: 100,
      outputTokens: 50,
      elapsedMs: 200,
      taskSuccess: true,
    });
    assert.equal(dshRow.usageQuality, 'measured');

    ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'task-other',
      sessionId: 's-other',
      turnId: 't-other',
      inputTokens: 9999,
      cachedInputTokens: 0,
      outputTokens: 999,
      elapsedMs: 10,
    });

    const task = ledger.summarizeTask('task-tri');
    assert.equal(task.taskId, 'task-tri');
    assert.equal(task.totalRequests, 3);
    assert.equal(task.byProvider.agy.requests, 1);
    assert.equal(task.byProvider.codex.requests, 1);
    assert.equal(task.byProvider.dsh.requests, 1);
    assert.equal(task.byProvider.agy.inputTokens, 1000);
    assert.equal(task.byProvider.agy.weightedInputCost, 1010);
    assert.equal(task.byProvider.agy.outputCost, 100);
    assert.equal(task.byProvider.codex.inputTokens, codexRow.inputTokens);
    assert.equal(task.byProvider.dsh.weightedInputCost, 505);
    assert.equal(task.byProvider.dsh.outputCost, 50);
    assert.equal(task.totals.inputTokens, 1000 + codexRow.inputTokens + 500);
    assert.equal(task.totals.cachedInputTokens, 300);
    assert.equal(task.totals.weightedInputCost, 1010 + codexRow.uncachedInputTokens * 1.25 + 505);
    assert.equal(
      task.totals.outputCost,
      100 + codexRow.outputTokens + 50,
    );
    assert.equal(
      task.totals.totalCost,
      task.totals.weightedInputCost + task.totals.outputCost,
    );
    assert.equal(task.totals.inputTokens, 1000 + codexRow.inputTokens + 500);

    assert.equal(task.byUsageQuality.measured.requests, 2);
    assert.equal(task.byUsageQuality.estimated.requests, 1);
    assert.equal(task.byUsageQuality.measured.ratio, 0.6667);
    assert.equal(task.byUsageQuality.estimated.ratio, 0.3333);
    assert.equal(task.byUsageQuality.measured.weightedInputCost, 1515);
    assert.equal(task.byUsageQuality.measured.outputCost, 150);
    assert.equal(task.byUsageQuality.estimated.outputCost, codexRow.outputTokens);
    assert.equal(task.byProvider.agy.byUsageQuality.measured.requests, 1);
    assert.equal(task.byProvider.codex.byUsageQuality.estimated.requests, 1);
    assert.equal(task.byProvider.dsh.byUsageQuality.measured.requests, 1);

    assert.equal(task.coverage.complete, true);
    assert.deepEqual(task.coverage.missingProviders, []);
    assert.equal(task.coverage.dshTracked, true);
    assert.equal(task.coverage.dshMeasuredRequests, 1);
    assert.equal(task.coverage.estimatedShare, 0.3333);

    const summarized = ledger.summarize({ taskId: 'task-tri' });
    assert.equal(summarized.taskId, 'task-tri');
    assert.equal(summarized.totalRequests, 3);
    assert.equal(summarized.totals.offloadRate, 0);
    assert.equal(summarized.totals.p50DurationMs, task.totals.p50DurationMs);
    assert.equal(summarized.totals.p95DurationMs, task.totals.p95DurationMs);

    ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'task-no-dsh',
      sessionId: 's-nd',
      turnId: 't-nd',
      inputTokens: 100,
      outputTokens: 10,
      elapsedMs: 50,
    });
    ledger.recordRequestDelta({
      provider: 'codex',
      taskId: 'task-no-dsh',
      sessionId: 's-nd2',
      turnId: 't-nd2',
      promptText: 'Estimate this task without a DSH entry.',
      completionText: 'Estimated.',
      elapsedMs: 60,
    });
    const noDsh = ledger.summarizeTask('task-no-dsh');
    assert.equal(noDsh.byProvider.dsh.requests, 0);
    assert.equal(noDsh.coverage.complete, false);
    assert.deepEqual(noDsh.coverage.missingProviders, ['dsh']);
    assert.equal(noDsh.coverage.dshTracked, false);
    assert.equal(typeof noDsh.coverage.warning, 'string');
    assert.ok(noDsh.coverage.warning.includes('DSH'));
    assert.equal(noDsh.byProvider.agy.byUsageQuality.measured.requests, 1);
    assert.equal(noDsh.byProvider.codex.byUsageQuality.estimated.requests, 1);
    assert.equal(noDsh.totals.measuredRequests, 1);
    assert.equal(noDsh.totals.estimatedRequests, 1);

    assert.throws(() => ledger.summarizeTask(''), /non-empty taskId/);
    ledger.close();
  },
);

test(
  'SqliteDeltaLedger dedupeKey: idempotent billing, requestId fallback and legacy append-only',
  { skip: !isSqliteAvailable() },
  () => {
    const ledger = new SqliteDeltaLedger({ inMemory: true });

    const first = ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'task-d',
      sessionId: 's-d1',
      turnId: 't-d1',
      dedupeKey: 'task-d:req-1',
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 100,
      elapsedMs: 100,
    });
    assert.equal(first.writeError, undefined);
    assert.equal(first.dedupeKey, 'task-d:req-1');
    assert.equal(first.deduplicated, undefined);

    const duplicate = ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'task-d',
      sessionId: 's-d1',
      turnId: 't-d1',
      dedupeKey: 'task-d:req-1',
      inputTokens: 5000,
      cachedInputTokens: 0,
      outputTokens: 500,
      elapsedMs: 999,
    });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.inputTokens, 1000);
    assert.equal(duplicate.outputTokens, 100);
    assert.equal(ledger.queryDeltas({ taskId: 'task-d' }).length, 1);
    assert.equal(ledger.queryDeltas({ dedupeKey: 'task-d:req-1' }).length, 1);
    assert.equal(ledger.summarizeTask('task-d').totals.inputTokens, 1000);

    const byRequestId = ledger.recordRequestDelta({
      provider: 'codex',
      taskId: 'task-d',
      requestId: 'rid-1',
      turnId: 'turn-1',
      inputTokens: 200,
      outputTokens: 20,
    });
    assert.equal(byRequestId.dedupeKey, 'codex:rid-1:turn-1');
    const byRequestIdDuplicate = ledger.recordRequestDelta({
      provider: 'codex',
      taskId: 'task-d',
      requestId: 'rid-1',
      turnId: 'turn-1',
      inputTokens: 777,
      outputTokens: 77,
    });
    assert.equal(byRequestIdDuplicate.deduplicated, true);
    assert.equal(byRequestIdDuplicate.id, byRequestId.id);

    const otherProvider = ledger.recordRequestDelta({
      provider: 'dsh',
      taskId: 'task-d',
      requestId: 'rid-1',
      turnId: 'turn-1',
      inputTokens: 200,
      outputTokens: 20,
    });
    assert.equal(otherProvider.deduplicated, undefined);
    assert.notEqual(otherProvider.id, byRequestId.id);
    assert.equal(otherProvider.dedupeKey, 'dsh:rid-1:turn-1');

    const otherTurn = ledger.recordRequestDelta({
      provider: 'codex',
      taskId: 'task-d',
      requestId: 'rid-1',
      turnId: 'turn-2',
      inputTokens: 200,
      outputTokens: 20,
    });
    assert.equal(otherTurn.deduplicated, undefined);
    assert.equal(otherTurn.dedupeKey, 'codex:rid-1:turn-2');
    assert.equal(ledger.queryDeltas({ taskId: 'task-d' }).length, 4);

    const legacyA = ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'task-legacy',
      inputTokens: 10,
      outputTokens: 1,
    });
    const legacyB = ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'task-legacy',
      inputTokens: 10,
      outputTokens: 1,
    });
    assert.equal(legacyA.dedupeKey, null);
    assert.equal(legacyB.dedupeKey, null);
    assert.equal(legacyA.deduplicated, undefined);
    assert.equal(legacyB.deduplicated, undefined);
    assert.notEqual(legacyA.id, legacyB.id);
    assert.equal(ledger.queryDeltas({ taskId: 'task-legacy' }).length, 2);

    ledger.close();
  },
);

test(
  'SqliteDeltaLedger extended metrics: outputCost, poll/read ratios, offloadRate, p50/p95',
  { skip: !isSqliteAvailable() },
  () => {
    const ledger = new SqliteDeltaLedger({ inMemory: true });

    ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'eff-1',
      sessionId: 's-e1',
      turnId: 't-e1',
      inputTokens: 100,
      outputTokens: 10,
      elapsedMs: 100,
      emptyPollCount: 1,
      emptyPollRatio: 0.5,
      duplicateReadCount: 2,
      duplicateReadRatio: 0.5,
      offloadedExecCount: 1,
      totalExecCount: 2,
      taskSuccess: true,
    });
    ledger.recordRequestDelta({
      provider: 'codex',
      taskId: 'eff-2',
      sessionId: 's-e2',
      turnId: 't-e2',
      inputTokens: 100,
      outputTokens: 20,
      elapsedMs: 200,
      emptyPollCount: 1,
      emptyPollRatio: 0.25,
      duplicateReadCount: 1,
      duplicateReadRatio: 0.5,
      offloadedExecCount: 1,
      totalExecCount: 1,
      taskSuccess: true,
    });
    ledger.recordRequestDelta({
      provider: 'dsh',
      taskId: 'eff-3',
      sessionId: 's-e3',
      turnId: 't-e3',
      inputTokens: 100,
      outputTokens: 30,
      elapsedMs: 300,
      offloadedExecCount: 1,
      totalExecCount: 1,
      taskSuccess: true,
    });
    ledger.recordRequestDelta({
      provider: 'agy',
      taskId: 'eff-4',
      sessionId: 's-e4',
      turnId: 't-e4',
      inputTokens: 100,
      outputTokens: 40,
      elapsedMs: 400,
      taskSuccess: false,
    });

    const summary = ledger.summarize();
    assert.equal(summary.totalRequests, 4);
    assert.equal(summary.totals.weightedInputCost, 500);
    assert.equal(summary.totals.outputCost, 100);
    assert.equal(summary.totals.totalCost, 600);
    assert.equal(summary.totals.emptyPollCount, 2);
    assert.equal(summary.totals.emptyPollRatio, 0.3333);
    assert.equal(summary.totals.duplicateReadCount, 3);
    assert.equal(summary.totals.duplicateReadRatio, 0.5);
    assert.equal(summary.totals.offloadedExecCount, 3);
    assert.equal(summary.totals.totalExecCount, 4);
    assert.equal(summary.totals.offloadRate, 0.75);
    assert.equal(summary.totals.taskCount, 4);
    assert.equal(summary.totals.p50DurationMs, 200);
    assert.equal(summary.totals.p95DurationMs, 400);
    assert.equal(summary.totals.successRate, 0.75);
    assert.equal(summary.outputCost, 100);
    assert.equal(summary.totalCost, 600);
    assert.equal(summary.emptyPollRatio, 0.3333);
    assert.equal(summary.duplicateReadRatio, 0.5);
    assert.equal(summary.offloadRate, 0.75);
    assert.equal(summary.p50DurationMs, 200);
    assert.equal(summary.p95DurationMs, 400);
    assert.equal(summary.totals.measuredRequests, 4);
    assert.equal(summary.totals.estimatedRequests, 0);
    assert.equal(summary.byProvider.agy.emptyPollRatio, 0.5);
    assert.equal(summary.byProvider.codex.offloadRate, 1);
    assert.equal(summary.byProvider.dsh.offloadRate, 1);

    ledger.recordRequestDelta({
      provider: 'dsh',
      taskId: 'eff-explicit',
      inputTokens: 100,
      outputTokens: 10,
      outputCost: 7.5,
      elapsedMs: 50,
      taskSuccess: true,
    });
    const explicit = ledger.summarizeTask('eff-explicit');
    assert.equal(explicit.totals.outputTokens, 10);
    assert.equal(explicit.totals.outputCost, 7.5);
    assert.equal(explicit.totals.weightedInputCost, 125);
    assert.equal(explicit.totals.totalCost, 132.5);

    ledger.close();
  },
);

test(
  'SqliteDeltaLedger compareAB regressionGate: PASS and FAIL per metric threshold',
  { skip: !isSqliteAvailable() },
  () => {
    const ledger = new SqliteDeltaLedger({ inMemory: true });
    const providers = ['agy', 'codex', 'dsh', 'agy'];
    const recordArm = (tag, cohort, spec) => {
      for (let i = 0; i < 4; i += 1) {
        ledger.recordRequestDelta({
          provider: providers[i],
          cohort,
          experimentTag: tag,
          taskId: `${tag}-${cohort}-${i + 1}`,
          sessionId: `${tag}-${cohort}-s${i + 1}`,
          turnId: `${tag}-${cohort}-t${i + 1}`,
          timestamp: `2026-10-0${i + 1}T00:00:00.000Z`,
          inputTokens: spec.inputTokens,
          cachedInputTokens: 0,
          outputTokens: spec.outputTokens,
          elapsedMs:
            typeof spec.elapsedMs === 'function' ? spec.elapsedMs(i) : spec.elapsedMs,
          taskSuccess:
            typeof spec.taskSuccess === 'function' ? spec.taskSuccess(i) : spec.taskSuccess,
        });
      }
    };

    // PASS: cost -50%, success delta 0, p95 +10% (at threshold boundary)
    recordArm('gate-pass', 'baseline', {
      inputTokens: 1000,
      outputTokens: 100,
      elapsedMs: 100,
      taskSuccess: true,
    });
    recordArm('gate-pass', 'treatment', {
      inputTokens: 500,
      outputTokens: 50,
      elapsedMs: 110,
      taskSuccess: true,
    });

    // FAIL cost: only 10% reduction
    recordArm('gate-fail-cost', 'baseline', {
      inputTokens: 1000,
      outputTokens: 0,
      elapsedMs: 100,
      taskSuccess: true,
    });
    recordArm('gate-fail-cost', 'treatment', {
      inputTokens: 900,
      outputTokens: 0,
      elapsedMs: 100,
      taskSuccess: true,
    });

    // FAIL success: treatment success rate drops to 3/4
    recordArm('gate-fail-success', 'baseline', {
      inputTokens: 1000,
      outputTokens: 0,
      elapsedMs: 100,
      taskSuccess: true,
    });
    recordArm('gate-fail-success', 'treatment', {
      inputTokens: 500,
      outputTokens: 0,
      elapsedMs: 100,
      taskSuccess: (i) => i !== 3,
    });

    // FAIL p95: duration increase 11% > 10%
    recordArm('gate-fail-p95', 'baseline', {
      inputTokens: 1000,
      outputTokens: 0,
      elapsedMs: 100,
      taskSuccess: true,
    });
    recordArm('gate-fail-p95', 'treatment', {
      inputTokens: 500,
      outputTokens: 0,
      elapsedMs: 111,
      taskSuccess: true,
    });

    const passAb = ledger.compareAB({ experimentTag: 'gate-pass' });
    assert.equal(passAb.baseline.totals.totalCost, 5400);
    assert.equal(passAb.treatment.totals.totalCost, 2700);
    assert.equal(passAb.baseline.p95DurationMs, 100);
    assert.equal(passAb.treatment.p95DurationMs, 110);
    assert.equal(passAb.regressionGate.passed, true);
    assert.equal(passAb.regressionGate.costReductionPct, 50);
    assert.equal(passAb.regressionGate.successRateDelta, 0);
    assert.equal(passAb.regressionGate.p95DurationIncreasePct, 10);
    assert.equal(passAb.regressionGate.checks.costReduction.passed, true);
    assert.equal(passAb.regressionGate.checks.successRate.passed, true);
    assert.equal(passAb.regressionGate.checks.p95Duration.passed, true);

    const failCost = ledger.compareAB({ experimentTag: 'gate-fail-cost' });
    assert.equal(failCost.regressionGate.passed, false);
    assert.equal(failCost.regressionGate.costReductionPct, 10);
    assert.equal(failCost.regressionGate.checks.costReduction.passed, false);
    assert.equal(failCost.regressionGate.checks.successRate.passed, true);
    assert.equal(failCost.regressionGate.checks.p95Duration.passed, true);

    const failSuccess = ledger.compareAB({ experimentTag: 'gate-fail-success' });
    assert.equal(failSuccess.regressionGate.passed, false);
    assert.equal(failSuccess.regressionGate.successRateDelta, -0.25);
    assert.equal(failSuccess.regressionGate.checks.costReduction.passed, true);
    assert.equal(failSuccess.regressionGate.checks.successRate.passed, false);
    assert.equal(failSuccess.regressionGate.checks.p95Duration.passed, true);

    const failDuration = ledger.compareAB({ experimentTag: 'gate-fail-p95' });
    assert.equal(failDuration.regressionGate.passed, false);
    assert.equal(failDuration.regressionGate.p95DurationIncreasePct, 11);
    assert.equal(failDuration.regressionGate.checks.costReduction.passed, true);
    assert.equal(failDuration.regressionGate.checks.successRate.passed, true);
    assert.equal(failDuration.regressionGate.checks.p95Duration.passed, false);

    ledger.close();
  },
);

test(
  'ledger-report --task-id and A/B regressionGate output (human and JSON)',
  { skip: !isSqliteAvailable() },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3a-ledger-report-w3-'));
    try {
      const dbPath = path.join(dir, 'ledger.sqlite');
      const ledger = new SqliteDeltaLedger({ dbPath });

      ledger.recordRequestDelta({
        provider: 'agy',
        taskId: 'report-task',
        timestamp: '2026-09-01T00:00:00.000Z',
        sessionId: 'rs-agy',
        turnId: 'rt-agy',
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 100,
        elapsedMs: 120,
        emptyPollCount: 1,
        emptyPollRatio: 0.5,
        duplicateReadCount: 1,
        duplicateReadRatio: 0.25,
        offloadedExecCount: 2,
        totalExecCount: 4,
        taskSuccess: true,
      });
      ledger.recordRequestDelta({
        provider: 'codex',
        taskId: 'report-task',
        timestamp: '2026-09-01T00:00:01.000Z',
        sessionId: 'rs-codex',
        turnId: 'rt-codex',
        promptText: 'Report an estimated task across providers.',
        completionText: 'Estimated completion for report.',
        elapsedMs: 200,
        taskSuccess: true,
      });
      ledger.recordRequestDelta({
        provider: 'dsh',
        taskId: 'report-task',
        timestamp: '2026-09-01T00:00:02.000Z',
        sessionId: 'rs-dsh',
        turnId: 'rt-dsh',
        inputTokens: 400,
        cachedInputTokens: 100,
        outputTokens: 50,
        elapsedMs: 80,
        offloadedExecCount: 1,
        totalExecCount: 1,
        taskSuccess: true,
      });

      const providers = ['agy', 'codex', 'dsh', 'agy'];
      const recordArm = (tag, cohort, spec) => {
        for (let i = 0; i < 4; i += 1) {
          ledger.recordRequestDelta({
            provider: providers[i],
            cohort,
            experimentTag: tag,
            taskId: `${tag}-${cohort}-${i + 1}`,
            timestamp: `2026-11-0${i + 1}T00:00:00.000Z`,
            sessionId: `${tag}-${cohort}-s${i + 1}`,
            turnId: `${tag}-${cohort}-t${i + 1}`,
            inputTokens: spec.inputTokens,
            cachedInputTokens: 0,
            outputTokens: spec.outputTokens,
            elapsedMs: spec.elapsedMs,
            taskSuccess: true,
          });
        }
      };
      recordArm('report-ab', 'baseline', {
        inputTokens: 1000,
        outputTokens: 100,
        elapsedMs: 100,
      });
      recordArm('report-ab', 'treatment', {
        inputTokens: 500,
        outputTokens: 50,
        elapsedMs: 110,
      });
      recordArm('report-ab-fail', 'baseline', {
        inputTokens: 1000,
        outputTokens: 0,
        elapsedMs: 100,
      });
      recordArm('report-ab-fail', 'treatment', {
        inputTokens: 1000,
        outputTokens: 0,
        elapsedMs: 120,
      });
      ledger.close();

      const parsedArgs = parseLedgerReportArgs([
        '--db',
        dbPath,
        '--task-id',
        'report-task',
      ]);
      assert.equal(parsedArgs.taskId, 'report-task');
      assert.throws(() => parseLedgerReportArgs(['--task-id']), /missing value for --task-id/);

      const report = runLedgerReport({ dbPath, taskId: 'report-task' });
      assert.equal(report.ok, true);
      assert.equal(report.taskId, 'report-task');
      assert.equal(report.summary.taskId, 'report-task');
      assert.equal(report.summary.totalRequests, 3);
      assert.equal(report.summary.byProvider.agy.requests, 1);
      assert.equal(report.summary.byProvider.codex.requests, 1);
      assert.equal(report.summary.byProvider.dsh.requests, 1);
      assert.equal(report.summary.byUsageQuality.measured.requests, 2);
      assert.equal(report.summary.byUsageQuality.estimated.requests, 1);
      assert.equal(report.summary.coverage.complete, true);
      assert.ok(report.output.includes('taskId: report-task'));
      assert.ok(report.output.includes('=== 三端汇总 (taskId=report-task) ==='));
      assert.ok(report.output.includes('实测='));
      assert.ok(report.output.includes('估算='));
      assert.ok(report.output.includes('输出成本'));
      assert.ok(report.output.includes('空轮询占比'));
      assert.ok(report.output.includes('重复读率'));
      assert.ok(report.output.includes('卸载率'));
      assert.ok(report.output.includes('P50='));
      assert.ok(report.output.includes('P95='));
      assert.ok(report.output.includes('agy:'));
      assert.ok(report.output.includes('codex:'));
      assert.ok(report.output.includes('dsh:'));

      const jsonReport = runLedgerReport({ dbPath, taskId: 'report-task', json: true });
      const parsedReport = JSON.parse(jsonReport.output);
      assert.equal(parsedReport.taskId, 'report-task');
      assert.equal(parsedReport.summary.taskId, 'report-task');
      assert.equal(parsedReport.summary.byProvider.dsh.requests, 1);
      assert.equal(parsedReport.summary.byUsageQuality.measured.requests, 2);
      assert.equal(parsedReport.summary.byUsageQuality.estimated.requests, 1);

      const abHuman = runLedgerReport({ dbPath, ab: true, experimentTag: 'report-ab' });
      assert.ok(abHuman.output.includes('=== A/B 回归门禁 (regressionGate) ==='));
      assert.ok(abHuman.output.includes('regressionGate: PASS'));
      assert.ok(abHuman.output.includes('costReductionPct'));
      assert.ok(abHuman.output.includes('successRateDelta'));
      assert.ok(abHuman.output.includes('p95DurationIncreasePct'));

      const abJson = runLedgerReport({
        dbPath,
        ab: true,
        experimentTag: 'report-ab',
        json: true,
      });
      const parsedAb = JSON.parse(abJson.output);
      assert.equal(parsedAb.regressionGate.passed, true);
      assert.equal(parsedAb.comparison.regressionGate.passed, true);
      assert.equal(parsedAb.regressionGate.checks.costReduction.passed, true);
      assert.equal(parsedAb.regressionGate.checks.successRate.passed, true);
      assert.equal(parsedAb.regressionGate.checks.p95Duration.passed, true);

      const abFailHuman = runLedgerReport({
        dbPath,
        ab: true,
        experimentTag: 'report-ab-fail',
      });
      assert.ok(abFailHuman.output.includes('regressionGate: FAIL'));

      const abFailJson = JSON.parse(
        runLedgerReport({
          dbPath,
          ab: true,
          experimentTag: 'report-ab-fail',
          json: true,
        }).output,
      );
      assert.equal(abFailJson.regressionGate.passed, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
