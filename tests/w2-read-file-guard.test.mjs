/**
 * W2 acceptance tests: AGY read_file guard + false-positive metrics + PreToolUse
 * strict protojson contract. Everything is in-process (in-memory or temp files),
 * no child_process / spawn, safe for the sandbox.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateReadFileGuard,
  getReadGuardMaxBytes,
  hashFilePath,
  isReadGuardEnabled,
  recordReadGuardMetric,
  resolveReadGuardMetricsPath,
  summarizeReadGuardMetrics,
} from '../clients/agy-plugin/bin/read-guard.mjs';
import { handlePreToolUse } from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const HOOKS_JSON = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'hooks.json');
const ALLOWED_TOP_LEVEL = new Set(['decision', 'reason', 'permissionOverrides', 'overwrite']);

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-w2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertStrictProtojson(payload) {
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload));
  for (const key of Object.keys(payload)) {
    assert.ok(ALLOWED_TOP_LEVEL.has(key), `unexpected PreToolUse top-level field: ${key}`);
  }
}

const OFF_BUDGET_METRICS = {
  DSH_BRIDGE_HOOK_BUDGET: 'off',
  DSH_BRIDGE_READ_GUARD_METRICS: 'off',
};

/* ------------------------------------------------------------------ *
 * 开关与阈值
 * ------------------------------------------------------------------ */

test('isReadGuardEnabled / getReadGuardMaxBytes 开关与阈值', () => {
  for (const value of ['off', '0', 'false', 'no', 'disabled', ' OFF ', 'False']) {
    assert.equal(isReadGuardEnabled({ DSH_BRIDGE_HOOK_READ_GUARD: value }), false, `expected off: ${value}`);
  }
  assert.equal(isReadGuardEnabled({}), true);
  assert.equal(isReadGuardEnabled({ DSH_BRIDGE_HOOK_READ_GUARD: 'on' }), true);

  assert.equal(getReadGuardMaxBytes({}), 16384);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: 'not-a-number' }), 16384);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: 'Infinity' }), 16384);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: '0' }), 0);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: '-10' }), 0);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: '4096' }), 4096);
});

test('仅匹配 read_file（大小写/空白无关），其他工具返回 null', () => {
  assert.equal(evaluateReadFileGuard({ name: 'write_file', args: {} }, {}), null);
  assert.equal(evaluateReadFileGuard({ name: 'call_mcp_tool', args: {} }, {}), null);
  assert.equal(evaluateReadFileGuard(null, {}), null);
  assert.equal(
    evaluateReadFileGuard({ name: '  READ_FILE  ', args: {} }, { DSH_BRIDGE_HOOK_READ_GUARD: 'off' }).action,
    'allow_bypass',
  );
});

/* ------------------------------------------------------------------ *
 * 文件大小 / 分段 / 多媒体 / fail-open
 * ------------------------------------------------------------------ */

test('小文件放行 allow_small', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'small.txt');
  fs.writeFileSync(file, 'hello');
  const result = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, {});
  assert.deepEqual(result, {
    decision: 'allow',
    action: 'allow_small',
    ext: '.txt',
    bytes: 5,
    maxBytes: 16384,
  });
});

test('>16KB 文本无范围整读 deny，reason 包含关键指引', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'big-file.txt');
  fs.writeFileSync(file, 'x'.repeat(20 * 1024));
  const result = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, {});
  assert.equal(result.decision, 'deny');
  assert.equal(result.action, 'deny');
  assert.equal(result.ext, '.txt');
  assert.equal(result.bytes, 20480);
  assert.equal(result.maxBytes, 16384);
  assert.match(result.reason, /\[dsh-bridge read-guard\]/);
  assert.ok(result.reason.includes('big-file.txt'));
  assert.match(result.reason, /20(?:\.0)?KB/);
  assert.match(result.reason, /16(?:\.0)?KB/);
  assert.ok(result.reason.includes('quick_outline'));
  assert.ok(result.reason.includes('batch_search'));
  assert.ok(result.reason.includes('StartLine'));
  assert.ok(result.reason.includes('EndLine'));
  assert.ok(result.reason.includes('200'));
  assert.ok(result.reason.includes('DSH_BRIDGE_HOOK_READ_GUARD=off'));
});

test('StartLine/EndLine/ByteOffset（含 camelCase）放行 allow_ranged，不触发 stat', () => {
  const failingStat = () => {
    throw new Error('statSync must not be called for ranged reads');
  };
  const filePath = '/virtual/very-big-file.log';
  const cases = [
    { args: { Path: filePath, StartLine: 10, EndLine: 19 }, span: 10 },
    { args: { path: filePath, startLine: 1, endLine: 5 }, span: 5 },
    { args: { Path: filePath, StartLine: 1, EndLine: 1 }, span: 1 },
    { args: { Path: filePath, EndLine: 42 }, span: undefined },
    { args: { Path: filePath, StartLine: 7 }, span: undefined },
    { args: { Path: filePath, ByteOffset: 0 }, span: undefined },
    { args: { path: filePath, byteOffset: 128 }, span: undefined },
  ];
  for (const item of cases) {
    const result = evaluateReadFileGuard(
      { name: 'read_file', args: item.args },
      {},
      { statSync: failingStat },
    );
    assert.equal(result.decision, 'allow');
    assert.equal(result.action, 'allow_ranged');
    assert.equal(result.ext, '.log');
    if (item.span !== undefined) {
      assert.equal(result.rangedSpan, item.span);
    } else {
      assert.equal('rangedSpan' in result, false);
    }
  }

  // EndLine < StartLine 仍视为有范围，但不产生 rangedSpan。
  const reversed = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 10, EndLine: 2 } },
    {},
    { statSync: failingStat },
  );
  assert.equal(reversed.action, 'allow_ranged');
  assert.equal('rangedSpan' in reversed, false);

  // 0 / 负数不算有效分段参数。
  const zeroStart = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 0 } },
    {},
    { statSync: () => ({ isFile: () => true, size: 10 }) },
  );
  assert.equal(zeroStart.action, 'allow_small');
  const negativeOffset = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, ByteOffset: -1 } },
    {},
    { statSync: () => ({ isFile: () => true, size: 10 }) },
  );
  assert.equal(negativeOffset.action, 'allow_small');
});

test('多媒体扩展名大文件 allow_media（大小写不敏感）', () => {
  const bigFileStat = () => ({ isFile: () => true, size: 5 * 1024 * 1024 });
  for (const ext of ['.png', '.pdf', '.mp4', '.PNG', '.JpEg', '.Mp4']) {
    const result = evaluateReadFileGuard(
      { name: 'read_file', args: { path: `/data/asset${ext}` } },
      {},
      { statSync: bigFileStat },
    );
    assert.equal(result.decision, 'allow');
    assert.equal(result.action, 'allow_media');
    assert.equal(result.ext, ext.toLowerCase());
  }
});

test('不存在路径、目录、空路径均 fail-open allow_stat_error', (t) => {
  const dir = makeTempDir(t);
  const missing = path.join(dir, 'nope', 'missing.txt');
  const notFound = evaluateReadFileGuard({ name: 'read_file', args: { Path: missing } }, {});
  assert.equal(notFound.decision, 'allow');
  assert.equal(notFound.action, 'allow_stat_error');
  assert.equal(notFound.ext, '.txt');

  const directory = evaluateReadFileGuard({ name: 'read_file', args: { Path: dir } }, {});
  assert.equal(directory.decision, 'allow');
  assert.equal(directory.action, 'allow_stat_error');

  const emptyPath = evaluateReadFileGuard({ name: 'read_file', args: {} }, {});
  assert.equal(emptyPath.decision, 'allow');
  assert.equal(emptyPath.action, 'allow_stat_error');
  assert.equal(emptyPath.ext, '');
});

test('DSH_BRIDGE_HOOK_READ_GUARD=off 关闭拦截并返回 allow_bypass', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'big.txt');
  fs.writeFileSync(file, 'x'.repeat(20 * 1024));
  const result = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    { DSH_BRIDGE_HOOK_READ_GUARD: ' off ' },
  );
  assert.deepEqual(result, {
    decision: 'allow',
    action: 'allow_bypass',
    ext: '.txt',
    maxBytes: 16384,
  });
});

test('DSH_BRIDGE_READ_GUARD_MAX_BYTES 自定义阈值与 <=0 关闭', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'mid.txt');
  fs.writeFileSync(file, 'y'.repeat(5000));

  const denied = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    { DSH_BRIDGE_READ_GUARD_MAX_BYTES: '1024' },
  );
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.maxBytes, 1024);
  assert.equal(denied.bytes, 5000);

  const allowed = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    { DSH_BRIDGE_READ_GUARD_MAX_BYTES: '8192' },
  );
  assert.equal(allowed.action, 'allow_small');
  assert.equal(allowed.maxBytes, 8192);

  const bypassed = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    { DSH_BRIDGE_READ_GUARD_MAX_BYTES: '0' },
  );
  assert.equal(bypassed.decision, 'allow');
  assert.equal(bypassed.action, 'allow_bypass');
  assert.equal(bypassed.maxBytes, 0);
});

/* ------------------------------------------------------------------ *
 * handlePreToolUse / 严格 protojson
 * ------------------------------------------------------------------ */

test('handlePreToolUse: read_file deny/allow 均符合严格 protojson（绝不为 ask）', () => {
  const bigStat = () => ({ isFile: () => true, size: 20480 });
  const smallStat = () => ({ isFile: () => true, size: 100 });
  const nonFileStat = () => ({ isFile: () => true, size: 20480 });

  const denied = handlePreToolUse(
    {
      conversationId: 'cid-deny',
      toolCall: { name: 'read_file', args: { Path: '/virtual/big.txt' } },
    },
    OFF_BUDGET_METRICS,
    { statSync: bigStat },
  );
  assert.equal(denied.decision, 'deny');
  assertStrictProtojson(denied);
  assert.ok(denied.reason.includes('[dsh-bridge read-guard]'));
  assert.equal('permissionOverrides' in denied, false);

  const small = handlePreToolUse(
    {
      conversationId: 'cid-small',
      toolCall: { name: 'read_file', args: { Path: '/virtual/small.txt' } },
    },
    OFF_BUDGET_METRICS,
    { statSync: smallStat },
  );
  assert.equal(small.decision, 'allow');
  assert.notEqual(small.decision, 'ask');
  assertStrictProtojson(small);
  assert.deepEqual(small, { decision: 'allow' });

  const ranged = handlePreToolUse(
    {
      conversationId: 'cid-ranged',
      toolCall: { name: 'read_file', args: { Path: '/virtual/big.txt', StartLine: 1, EndLine: 20 } },
    },
    OFF_BUDGET_METRICS,
    { statSync: nonFileStat },
  );
  assert.equal(ranged.decision, 'allow');
  assert.notEqual(ranged.decision, 'ask');
  assertStrictProtojson(ranged);

  const media = handlePreToolUse(
    {
      conversationId: 'cid-media',
      toolCall: { name: 'read_file', args: { Path: '/virtual/photo.png' } },
    },
    OFF_BUDGET_METRICS,
    { statSync: bigStat },
  );
  assert.equal(media.decision, 'allow');
  assertStrictProtojson(media);

  const bypass = handlePreToolUse(
    {
      conversationId: 'cid-bypass',
      toolCall: { name: 'read_file', args: { Path: '/virtual/big.txt' } },
    },
    { ...OFF_BUDGET_METRICS, DSH_BRIDGE_HOOK_READ_GUARD: 'off' },
    { statSync: bigStat },
  );
  assert.equal(bypass.decision, 'allow');
  assert.notEqual(bypass.decision, 'ask');
  assertStrictProtojson(bypass);
});

test('handlePreToolUse: 预算交接仅合入 reason，不新增顶层字段', (t) => {
  const dir = makeTempDir(t);
  const env = {
    DSH_BRIDGE_HOOK_STATE: path.join(dir, 'budget-state.json'),
    DSH_BRIDGE_ROUND_LIMIT: '1',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
  };
  const bigStat = () => ({ isFile: () => true, size: 20480 });

  const denied = handlePreToolUse(
    {
      conversationId: 'cid-handoff-deny',
      toolCall: { name: 'read_file', args: { Path: '/virtual/big.txt' } },
    },
    env,
    { statSync: bigStat },
  );
  assert.equal(denied.decision, 'deny');
  assertStrictProtojson(denied);
  assert.deepEqual(Object.keys(denied).sort(), ['decision', 'reason']);
  assert.ok(denied.reason.includes('[dsh-bridge read-guard]'));
  assert.ok(denied.reason.includes('[预算前置交接'));

  const allowed = handlePreToolUse(
    {
      conversationId: 'cid-handoff-allow',
      toolCall: { name: 'read_file', args: { Path: '/virtual/big.txt', StartLine: 1, EndLine: 5 } },
    },
    env,
    { statSync: bigStat },
  );
  assert.equal(allowed.decision, 'allow');
  assertStrictProtojson(allowed);
  assert.deepEqual(Object.keys(allowed).sort(), ['decision', 'reason']);
  assert.ok(allowed.reason.includes('[预算前置交接'));
});

test('handlePreToolUse: 既有 DSH 放行与非桥工具 ask 保持兼容', () => {
  const env = {
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
  };
  const ask = handlePreToolUse(
    { conversationId: 'cid-other', toolCall: { name: 'other_tool', args: {} } },
    env,
  );
  assert.deepEqual(ask, { decision: 'ask' });

  const allowed = handlePreToolUse(
    {
      conversationId: 'cid-dsh',
      toolCall: { name: 'dsh-bridge_dsh__tri_status', args: {} },
    },
    env,
  );
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.permissionOverrides[0], 'mcp(dsh-bridge_dsh/tri_status)');
  assertStrictProtojson(allowed);
});

/* ------------------------------------------------------------------ *
 * 误拦率观测：JSONL + summarize
 * ------------------------------------------------------------------ */

test('metrics 路径解析与 JSONL 落盘：仅含 pathHash，不含绝对路径', (t) => {
  assert.equal(resolveReadGuardMetricsPath({ DSH_BRIDGE_READ_GUARD_METRICS: 'off' }), null);
  assert.equal(resolveReadGuardMetricsPath({ DSH_BRIDGE_READ_GUARD_METRICS: 'disabled' }), null);
  assert.equal(
    resolveReadGuardMetricsPath({}),
    path.join(os.tmpdir(), 'dsh-bridge', 'read-guard-metrics.jsonl'),
  );

  const dir = makeTempDir(t);
  const metricsFile = path.join(dir, 'nested', 'read-guard-metrics.jsonl');
  const env = { DSH_BRIDGE_READ_GUARD_METRICS: metricsFile };
  const absoluteFile = path.join(dir, 'secret-dir', 'abs-file.txt');
  const hash = hashFilePath(absoluteFile);
  assert.match(hash, /^[0-9a-f]{12}$/);

  assert.equal(
    recordReadGuardMetric(
      {
        cid: 'cid-1',
        action: 'deny',
        ext: '.txt',
        bytes: 20480,
        pathHash: hash,
        rangedSpan: undefined,
        ignoredField: 'must-not-leak',
      },
      env,
    ),
    true,
  );
  assert.equal(
    recordReadGuardMetric(
      {
        ts: 123456,
        cid: 'cid-2',
        action: 'allow_ranged',
        ext: '.js',
        pathHash: hash,
        rangedSpan: 20,
      },
      env,
    ),
    true,
  );

  const raw = fs.readFileSync(metricsFile, 'utf8');
  const lines = raw.trim().split('\n');
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.equal(first.cid, 'cid-1');
  assert.equal(first.action, 'deny');
  assert.equal(first.ext, '.txt');
  assert.equal(first.bytes, 20480);
  assert.equal(first.pathHash, hash);
  assert.equal(typeof first.ts, 'number');
  assert.equal('rangedSpan' in first, false);
  assert.equal('ignoredField' in first, false);

  const second = JSON.parse(lines[1]);
  assert.equal(second.ts, 123456);
  assert.equal(second.action, 'allow_ranged');
  assert.equal(second.rangedSpan, 20);
  assert.ok(!raw.includes(dir));
  assert.ok(!raw.includes('secret-dir'));
  assert.ok(!raw.includes('abs-file.txt'));

  // I/O 异常静默吞掉，绝不抛错。
  assert.equal(recordReadGuardMetric({ action: 'deny' }, { DSH_BRIDGE_READ_GUARD_METRICS: 'off' }), false);
  assert.equal(recordReadGuardMetric({ action: 'deny' }, { DSH_BRIDGE_READ_GUARD_METRICS: dir }), false);
});

test('handlePreToolUse 落盘指标带 cid 与 pathHash，不含绝对路径', (t) => {
  const dir = makeTempDir(t);
  const metricsFile = path.join(dir, 'metrics.jsonl');
  const file = path.join(dir, 'big-secret.txt');
  fs.writeFileSync(file, 'z'.repeat(20 * 1024));
  const env = {
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: metricsFile,
  };
  const result = handlePreToolUse(
    { conversationId: 'cid-integration', toolCall: { name: 'read_file', args: { Path: file } } },
    env,
  );
  assert.equal(result.decision, 'deny');
  const line = fs.readFileSync(metricsFile, 'utf8').trim();
  const record = JSON.parse(line);
  assert.equal(record.cid, 'cid-integration');
  assert.equal(record.action, 'deny');
  assert.equal(record.ext, '.txt');
  assert.equal(record.bytes, 20480);
  assert.equal(record.pathHash, hashFilePath(file));
  assert.ok(!line.includes(file));
  assert.ok(!line.includes('big-secret.txt'));
});

test('summarizeReadGuardMetrics 统计 denyRate / 恢复 / 潜在误拦 / 节省字节 / 窗口', () => {
  const records = [
    { ts: 1000, cid: 'c1', pathHash: 'h1', action: 'deny', bytes: 20480 },
    { ts: 1100, cid: 'c1', pathHash: 'h1', action: 'allow_ranged', rangedSpan: 20 },
    { ts: 2000, cid: 'c2', pathHash: 'h2', action: 'deny', bytes: 40960 },
    { ts: 2100, cid: 'c2', pathHash: 'h2', action: 'allow_ranged', rangedSpan: 600 },
    { ts: 3000, cid: 'c3', pathHash: 'h3', action: 'deny', bytes: 81920 },
    { ts: 500000, cid: 'c3', pathHash: 'h3', action: 'allow_ranged', rangedSpan: 10 },
    { ts: 600000, cid: 'c4', pathHash: 'h4', action: 'allow_small', bytes: 100 },
    { ts: 600001, cid: 'c4', pathHash: 'h4', action: 'allow_media', ext: '.png' },
    { ts: 600002, cid: 'c4', pathHash: 'h4', action: 'allow_bypass' },
    { ts: 600003, cid: 'c4', pathHash: 'h4', action: 'allow_stat_error' },
  ];
  const summary = summarizeReadGuardMetrics(records);
  assert.equal(summary.totalCalls, 10);
  assert.equal(summary.deniedCount, 3);
  assert.equal(summary.allowSmallCount, 1);
  assert.equal(summary.allowRangedCount, 3);
  assert.equal(summary.allowMediaCount, 1);
  assert.equal(summary.allowBypassCount, 1);
  assert.equal(summary.allowStatErrorCount, 1);
  assert.equal(summary.denyRate, 3 / 10);
  assert.equal(summary.recoveredByRangeCount, 2);
  assert.equal(summary.potentialFalsePositiveCount, 1);
  assert.equal(summary.estimatedFalsePositiveRate, 1 / 3);
  assert.equal(summary.savedBytesEstimate, 20480 + 40960);

  const empty = summarizeReadGuardMetrics([]);
  assert.equal(empty.totalCalls, 0);
  assert.equal(empty.denyRate, 0);
  assert.equal(empty.estimatedFalsePositiveRate, 0);
  assert.equal(empty.savedBytesEstimate, 0);

  const shortWindow = summarizeReadGuardMetrics(records, { windowMs: 50 });
  assert.equal(shortWindow.recoveredByRangeCount, 0);
  assert.equal(shortWindow.potentialFalsePositiveCount, 0);
  assert.equal(shortWindow.savedBytesEstimate, 0);
});

test('summarizeReadGuardMetrics 潜在误拦：累计 >=500 与连续 >=3 次 allow_ranged', () => {
  const records = [
    // 累计 rangedSpan 300 + 200 = 500
    { ts: 1000, cid: 'cum', pathHash: 'hc', action: 'deny', bytes: 50000 },
    { ts: 1100, cid: 'cum', pathHash: 'hc', action: 'allow_ranged', rangedSpan: 300 },
    { ts: 1200, cid: 'cum', pathHash: 'hc', action: 'allow_ranged', rangedSpan: 200 },
    // 连续 3 次 allow_ranged（单次与累计均低）
    { ts: 1000, cid: 'consec', pathHash: 'hn', action: 'deny', bytes: 60000 },
    { ts: 1100, cid: 'consec', pathHash: 'hn', action: 'allow_ranged', rangedSpan: 10 },
    { ts: 1200, cid: 'consec', pathHash: 'hn', action: 'allow_ranged', rangedSpan: 10 },
    { ts: 1300, cid: 'consec', pathHash: 'hn', action: 'allow_ranged', rangedSpan: 10 },
    // 窄范围恢复，不属潜在误拦
    { ts: 1000, cid: 'narrow', pathHash: 'h0', action: 'deny', bytes: 70000 },
    { ts: 1100, cid: 'narrow', pathHash: 'h0', action: 'allow_ranged', rangedSpan: 10 },
  ];
  const summary = summarizeReadGuardMetrics(records);
  assert.equal(summary.totalCalls, 9);
  assert.equal(summary.deniedCount, 3);
  assert.equal(summary.allowRangedCount, 6);
  assert.equal(summary.recoveredByRangeCount, 3);
  assert.equal(summary.potentialFalsePositiveCount, 2);
  assert.equal(summary.estimatedFalsePositiveRate, 2 / 3);
  assert.equal(summary.savedBytesEstimate, 50000 + 60000 + 70000);
});

test('summarizeReadGuardMetrics 按 cid + pathHash 隔离', () => {
  const records = [
    { ts: 1000, cid: 'a', pathHash: 'h', action: 'deny', bytes: 100 },
    { ts: 1100, cid: 'b', pathHash: 'h', action: 'allow_ranged', rangedSpan: 600 },
    { ts: 1200, cid: 'a', pathHash: 'h2', action: 'allow_ranged', rangedSpan: 600 },
    { ts: 1300, cid: 'a', pathHash: 'h', action: 'allow_ranged', rangedSpan: 600 },
    { ts: 1400, cid: 'a', pathHash: 'h', action: 'deny', bytes: 200 },
    { ts: 1450, cid: 'a', pathHash: 'h', action: 'allow_ranged', rangedSpan: 5 },
  ];
  const summary = summarizeReadGuardMetrics(records);
  assert.equal(summary.deniedCount, 2);
  assert.equal(summary.recoveredByRangeCount, 2);
  assert.equal(summary.potentialFalsePositiveCount, 1);
  assert.equal(summary.estimatedFalsePositiveRate, 1 / 2);
  assert.equal(summary.savedBytesEstimate, 300);
});

/* ------------------------------------------------------------------ *
 * hooks.json 契约
 * ------------------------------------------------------------------ */

test('hooks.json 含独立 dsh-bridge-read-guard 组与 ^read_file$ matcher', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  assert.ok(hooks['dsh-bridge-permissions']);
  assert.ok(hooks['dsh-bridge-steer']);
  assert.ok(hooks['dsh-bridge-wait-continue']);

  const group = hooks['dsh-bridge-read-guard'];
  assert.ok(group && Array.isArray(group.PreToolUse));
  const entry = group.PreToolUse.find((item) => item && item.matcher === '^read_file$');
  assert.ok(entry, 'missing ^read_file$ matcher');
  assert.ok(Array.isArray(entry.hooks) && entry.hooks.length === 1);
  assert.equal(entry.hooks[0].type, 'command');
  assert.equal(entry.hooks[0].command, 'node ./bin/hook-pre-tool-use.mjs');
  assert.equal(entry.hooks[0].timeout, 5);
});
