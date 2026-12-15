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
  DEFAULT_SQLITE_LEDGER_FILENAME,
  isSqliteAvailable,
  SqliteDeltaLedger,
} from '../dsh-plugin/lib/core/sqlite-ledger.mjs';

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
  assert.deepEqual(Object.keys(event.properties).sort(), [...expectedRequired].sort());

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
