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
  getReadGuardRangedMaxBytes,
  handleReadGuardCli,
  hashFilePath,
  isReadGuardDedupEnabled,
  isReadGuardEnabled,
  recordReadGuardMetric,
  resolveReadGuardMetricsPath,
  resolveReadGuardStatePath,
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

function createMemoryStateStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value);
    },
  };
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

  assert.equal(getReadGuardMaxBytes({}), 30720);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: 'not-a-number' }), 30720);
  assert.equal(getReadGuardMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: 'Infinity' }), 30720);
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
    maxBytes: 30720,
  });
});

test('20KB 文本（<30KB 新阈值）放行 allow_small', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'medium-20k.txt');
  fs.writeFileSync(file, 'x'.repeat(20 * 1024));
  const result = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, {});
  assert.equal(result.decision, 'allow');
  assert.equal(result.action, 'allow_small');
  assert.equal(result.bytes, 20480);
  assert.equal(result.maxBytes, 30720);
});

test('30KB–46KB 文本首次无范围整读 deny，reason 包含关键指引与重试窗', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'big-file.txt');
  fs.writeFileSync(file, 'x'.repeat(40 * 1024));
  const result = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    { DSH_BRIDGE_SESSION_ID: 'sess-big-file-deny' },
    { stateStore: createMemoryStateStore(), now: () => 3_000_000 },
  );
  assert.equal(result.decision, 'deny');
  assert.equal(result.action, 'deny');
  assert.equal(result.ext, '.txt');
  assert.equal(result.bytes, 40960);
  assert.equal(result.maxBytes, 30720);
  assert.match(result.reason, /\[dsh-bridge read-guard\]/);
  assert.ok(result.reason.includes('big-file.txt'));
  assert.match(result.reason, /40(?:\.0)?KB/);
  assert.match(result.reason, /30(?:\.0)?KB/);
  assert.ok(result.reason.includes('quick_outline'));
  assert.ok(result.reason.includes('batch_search'));
  assert.ok(result.reason.includes('StartLine'));
  assert.ok(result.reason.includes('EndLine'));
  assert.ok(result.reason.includes('200'));
  assert.ok(result.reason.includes('3–60 秒'));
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

  // 仅传 StartLine 无 EndLine 仍按整读计算（不进 allow_ranged）。
  const startOnly = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 7 } },
    {},
    { statSync: () => ({ isFile: () => true, size: 500, mtimeMs: 1000 }) },
  );
  assert.equal(startOnly.decision, 'allow');
  assert.equal(startOnly.action, 'allow_small');
  assert.equal(startOnly.bytes, 500);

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
    maxBytes: 30720,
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

test('handleReadGuardCli: read_file 路径 deny/allow 均符合严格 protojson（绝不为 ask）', () => {
  const bigStat = () => ({ isFile: () => true, size: 40960 });
  const smallStat = () => ({ isFile: () => true, size: 100 });
  const nonFileStat = () => ({ isFile: () => true, size: 40960 });

  const denied = handleReadGuardCli(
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

  const small = handleReadGuardCli(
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

  const ranged = handleReadGuardCli(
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

  const media = handleReadGuardCli(
    {
      conversationId: 'cid-media',
      toolCall: { name: 'read_file', args: { Path: '/virtual/photo.png' } },
    },
    OFF_BUDGET_METRICS,
    { statSync: bigStat },
  );
  assert.equal(media.decision, 'allow');
  assertStrictProtojson(media);

  const bypass = handleReadGuardCli(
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

test('handlePreToolUse: 预算交接仅合入 reason，不新增顶层字段，且内置 fast 区分只读 allow 与写/命令 ask', (t) => {
  const dir = makeTempDir(t);
  const env = {
    DSH_BRIDGE_HOOK_STATE: path.join(dir, 'budget-state.json'),
    DSH_BRIDGE_ROUND_LIMIT: '1',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
  };

  const allowed = handlePreToolUse(
    {
      conversationId: 'cid-handoff-allow',
      toolCall: { name: 'dsh-bridge_dsh__dsh_context', args: {} },
    },
    env,
  );
  assert.equal(allowed.decision, 'allow');
  assertStrictProtojson(allowed);
  assert.ok(Object.keys(allowed).every((k) => ['decision', 'reason', 'permissionOverrides'].includes(k)));
  assert.ok(allowed.reason.includes('[预算前置交接'));

  const fastRead = handlePreToolUse(
    {
      conversationId: 'cid-fast-read',
      toolCall: { name: 'mcp_dsh-bridge_fast_batch_search', args: {} },
    },
    OFF_BUDGET_METRICS,
  );
  assert.equal(fastRead.decision, 'allow');
  assertStrictProtojson(fastRead);

  const fastWrite = handlePreToolUse(
    {
      conversationId: 'cid-fast-write',
      toolCall: { name: 'mcp_dsh-bridge_fast_apply_edits', args: {} },
    },
    OFF_BUDGET_METRICS,
  );
  assert.deepEqual(fastWrite, { decision: 'ask' });

  const fastExec = handlePreToolUse(
    {
      conversationId: 'cid-fast-exec',
      toolCall: { name: 'mcp_dsh-bridge_fast_run_checks', args: {} },
    },
    OFF_BUDGET_METRICS,
  );
  assert.deepEqual(fastExec, { decision: 'ask' });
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

test('handleReadGuardCli 落盘指标带 cid 与 pathHash，不含绝对路径', (t) => {
  const dir = makeTempDir(t);
  const metricsFile = path.join(dir, 'metrics.jsonl');
  const file = path.join(dir, 'big-secret.txt');
  fs.writeFileSync(file, 'z'.repeat(40 * 1024));
  const env = {
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: metricsFile,
  };
  const result = handleReadGuardCli(
    { conversationId: 'cid-integration', toolCall: { name: 'read_file', args: { Path: file } } },
    env,
  );
  assert.equal(result.decision, 'deny');
  const line = fs.readFileSync(metricsFile, 'utf8').trim();
  const record = JSON.parse(line);
  assert.equal(record.cid, 'cid-integration');
  assert.equal(record.action, 'deny');
  assert.equal(record.ext, '.txt');
  assert.equal(record.bytes, 40960);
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
 * Chunk A: conversationId 落传 / 阈值 / TTL / 逃生阀 / 原子写 + LRU
 * ------------------------------------------------------------------ */

test('getReadGuardRangedMaxBytes / isReadGuardDedupEnabled 开关与阈值', () => {
  assert.equal(getReadGuardRangedMaxBytes({}), 47104);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_MAX_BYTES: '4096' }), 47104);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '2048' }), 2048);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '0' }), 0);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '-5' }), 0);
  assert.equal(getReadGuardRangedMaxBytes({ DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: 'not-a-number' }), 47104);

  for (const value of ['off', '0', 'false', 'no', 'disabled', ' OFF ', 'False']) {
    assert.equal(isReadGuardDedupEnabled({ DSH_BRIDGE_READ_GUARD_DEDUP: value }), false, `expected off: ${value}`);
  }
  assert.equal(isReadGuardDedupEnabled({}), true);
  assert.equal(isReadGuardDedupEnabled({ DSH_BRIDGE_READ_GUARD_DEDUP: 'on' }), true);
});

test('handleReadGuardCli: read_file deny/allow 均符合严格 protojson（绝不为 ask）', () => {
  const bigStat = () => ({ isFile: () => true, size: 40960 });
  const smallStat = () => ({ isFile: () => true, size: 100 });
  const nonFileStat = () => ({ isFile: () => true, size: 40960 });

  const denied = handleReadGuardCli(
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

  const small = handleReadGuardCli(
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

  const ranged = handleReadGuardCli(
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

  const media = handleReadGuardCli(
    {
      conversationId: 'cid-media',
      toolCall: { name: 'read_file', args: { Path: '/virtual/photo.png' } },
    },
    OFF_BUDGET_METRICS,
    { statSync: bigStat },
  );
  assert.equal(media.decision, 'allow');
  assertStrictProtojson(media);

  const bypass = handleReadGuardCli(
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

test('handleReadGuardCli: read_file 放行返回 {"decision":"allow"}，拦截返回 deny+reason，严格 protojson', (t) => {
  const dir = makeTempDir(t);
  const big = path.join(dir, 'big.txt');
  // 多行大文件：整文件 40KB 落在 30–46KB 整读拦截带，但 1-10 行仍小于范围阈值。
  fs.writeFileSync(big, `${'x'.repeat(1024)}\n`.repeat(40));
  const env = { DSH_BRIDGE_HOOK_BUDGET: 'off', DSH_BRIDGE_READ_GUARD_METRICS: 'off' };

  const allowed = handleReadGuardCli(
    {
      conversationId: 'cid-cli-allow',
      toolCall: { name: 'read_file', args: { Path: big, StartLine: 1, EndLine: 10 } },
    },
    env,
  );
  assert.deepEqual(allowed, { decision: 'allow' });
  assertStrictProtojson(allowed);

  const denied = handleReadGuardCli(
    { conversationId: 'cid-cli-deny', toolCall: { name: 'read_file', args: { Path: big } } },
    env,
  );
  assert.equal(denied.decision, 'deny');
  assertStrictProtojson(denied);
  assert.deepEqual(Object.keys(denied).sort(), ['decision', 'reason']);
  assert.ok(denied.reason.includes('[dsh-bridge read-guard]'));

  const ignored = handleReadGuardCli(
    { conversationId: 'cid-cli-other', toolCall: { name: 'write_file', args: {} } },
    env,
  );
  assert.deepEqual(ignored, { decision: 'allow' });
});

test('conversationId 优先取 stdin input；缺失跳过 dedup 且绝不落 default 桶', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'cid.txt');
  fs.writeFileSync(file, 'hello');
  const stateDir = path.join(dir, 'state');
  const env = {
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_READ_GUARD_STATE_DIR: stateDir,
  };

  // 无 conversationId 且无环境变量：跳过 dedup，两次都放行且不写状态文件。
  const noId1 = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env);
  const noId2 = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env);
  assert.equal(noId1.action, 'allow_small');
  assert.equal(noId2.action, 'allow_small');
  assert.equal(fs.existsSync(stateDir), false);

  // stdin input.conversationId 优先于环境变量 DSH_BRIDGE_SESSION_ID。
  const envWithSession = { ...env, DSH_BRIDGE_SESSION_ID: 'env-session' };
  const cliFirst = handleReadGuardCli(
    { conversationId: 'stdin-c1', toolCall: { name: 'read_file', args: { Path: file } } },
    envWithSession,
  );
  assert.deepEqual(cliFirst, { decision: 'allow' });
  const cliDup = handleReadGuardCli(
    { conversationId: 'stdin-c1', toolCall: { name: 'read_file', args: { Path: file } } },
    envWithSession,
  );
  assert.equal(cliDup.decision, 'deny');
  assert.ok(cliDup.reason.includes('请勿重复读取'));

  // 不同 stdin conversationId 不受同一环境变量影响。
  const otherCid = handleReadGuardCli(
    { conversationId: 'stdin-c2', toolCall: { name: 'read_file', args: { Path: file } } },
    envWithSession,
  );
  assert.deepEqual(otherCid, { decision: 'allow' });

  // 缺失 stdin conversationId 时回退环境变量会话桶。
  const envFallback1 = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    envWithSession,
  );
  const envFallback2 = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    envWithSession,
  );
  assert.equal(envFallback1.action, 'allow_small');
  assert.equal(envFallback2.action, 'deny_duplicate_read');

  // ANTIGRAVITY_CONVERSATION_ID 旧回退仍兼容。
  const antiEnv = { ...env, ANTIGRAVITY_CONVERSATION_ID: 'anti-conv-1' };
  const anti1 = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, antiEnv);
  const anti2 = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, antiEnv);
  assert.equal(anti1.action, 'allow_small');
  assert.equal(anti2.action, 'deny_duplicate_read');

  // 'default' 占位不再构成共享桶：两次都放行。
  const defaultEnv = { ...env, DSH_BRIDGE_SESSION_ID: 'default' };
  assert.equal(
    evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, defaultEnv).action,
    'allow_small',
  );
  assert.equal(
    evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, defaultEnv).action,
    'allow_small',
  );
  assert.equal(fs.existsSync(resolveReadGuardStatePath('default', env)), false);
});

test('阈值边界：30KB 整读放行 / 30KB+ 拦截 / 有界范围 46KB 上限', (t) => {
  const dir = makeTempDir(t);

  const at30k = path.join(dir, 'at-30k.txt');
  fs.writeFileSync(at30k, 'a'.repeat(30720));
  const allowed30k = evaluateReadFileGuard({ name: 'read_file', args: { Path: at30k } }, {});
  assert.equal(allowed30k.decision, 'allow');
  assert.equal(allowed30k.action, 'allow_small');
  assert.equal(allowed30k.bytes, 30720);
  assert.equal(allowed30k.maxBytes, 30720);

  const over30k = path.join(dir, 'over-30k.txt');
  fs.writeFileSync(over30k, 'a'.repeat(30721));
  const denied30k = evaluateReadFileGuard({ name: 'read_file', args: { Path: over30k } }, {});
  assert.equal(denied30k.decision, 'deny');
  assert.equal(denied30k.action, 'deny');
  assert.equal(denied30k.bytes, 30721);
  assert.equal(denied30k.maxBytes, 30720);

  // 有界范围（StartLine + EndLine，跨度 <=800）上限 47104：46000 放行。
  const okRangeFile = path.join(dir, 'range-ok.txt');
  fs.writeFileSync(okRangeFile, `${'a'.repeat(229)}\n`.repeat(201)); // 每行 230 字节
  const okRange = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: okRangeFile, StartLine: 1, EndLine: 200 } },
    { DSH_BRIDGE_READ_GUARD_DEDUP: 'off' },
  );
  assert.equal(okRange.decision, 'allow');
  assert.equal(okRange.action, 'allow_ranged');
  assert.equal(okRange.rangedSpan, 200);

  // 200 行 * 236 字节 = 47200 > 47104 -> deny_ranged_oversize。
  const badRangeFile = path.join(dir, 'range-bad.txt');
  fs.writeFileSync(badRangeFile, `${'b'.repeat(235)}\n`.repeat(201));
  const badRange = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: badRangeFile, StartLine: 1, EndLine: 200 } },
    { DSH_BRIDGE_READ_GUARD_DEDUP: 'off' },
  );
  assert.equal(badRange.decision, 'deny');
  assert.equal(badRange.action, 'deny_ranged_oversize');
  assert.equal(badRange.bytes, 47200);
  assert.equal(badRange.maxBytes, 47104);

  // 仅 StartLine:1 无 EndLine 按整读：40KB 文件走整读拦截（非 deny_ranged_oversize）。
  const bigFile = path.join(dir, 'start-only-whole.txt');
  fs.writeFileSync(bigFile, `${'c'.repeat(1023)}\n`.repeat(40)); // 40960 字节
  const startOnly = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: bigFile, StartLine: 1 } },
    {},
  );
  assert.equal(startOnly.decision, 'deny');
  assert.equal(startOnly.action, 'deny');
  assert.equal(startOnly.bytes, 40960);
  assert.equal(startOnly.maxBytes, 30720);
});

test('同会话重复读取仅 100% 完全覆盖拦截；部分重叠/相邻范围放行', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'big-ranged-dup.txt');
  fs.writeFileSync(file, `${'x'.repeat(200)}\n`.repeat(100)); // 20100 字节
  const stateStore = createMemoryStateStore();
  const deps = { stateStore };
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-dup-ranged' };

  const first = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 1, EndLine: 10 } },
    env,
    deps,
  );
  assert.equal(first.decision, 'allow');
  assert.equal(first.action, 'allow_ranged');
  assert.equal(first.rangedSpan, 10);

  const sameRange = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 1, EndLine: 10 } },
    env,
    deps,
  );
  assert.equal(sameRange.decision, 'deny');
  assert.equal(sameRange.action, 'deny_duplicate_read');

  // [3, 11] 与 [1, 10] 重叠 8/9 行（<100%），不再硬拒绝，允许并追加范围。
  const overlapping = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 3, EndLine: 11 } },
    env,
    deps,
  );
  assert.equal(overlapping.decision, 'allow');
  assert.equal(overlapping.action, 'allow_ranged');
  assert.equal(overlapping.rangedSpan, 9);

  // 此时已读覆盖并集 [1, 11]，再读 [1, 10] 属于 100% 覆盖 -> 去重拒绝。
  const coveredUnion = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 1, EndLine: 10 } },
    env,
    deps,
  );
  assert.equal(coveredUnion.decision, 'deny');
  assert.equal(coveredUnion.action, 'deny_duplicate_read');

  const newRange = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 20, EndLine: 25 } },
    env,
    deps,
  );
  assert.equal(newRange.decision, 'allow');
  assert.equal(newRange.action, 'allow_ranged');
  assert.equal(newRange.rangedSpan, 6);

  // 相邻两段并集 [50, 70] 一旦读全，再读完整并集范围属 100% 覆盖。
  const leftHalf = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 50, EndLine: 60 } },
    env,
    deps,
  );
  const rightHalf = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 61, EndLine: 70 } },
    env,
    deps,
  );
  assert.equal(leftHalf.decision, 'allow');
  assert.equal(rightHalf.decision, 'allow');
  const mergedCovered = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 50, EndLine: 70 } },
    env,
    deps,
  );
  assert.equal(mergedCovered.decision, 'deny');
  assert.equal(mergedCovered.action, 'deny_duplicate_read');
});

test('已读范围 5min TTL：过期自动失效，重复拒绝不续期', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'ttl.txt');
  fs.writeFileSync(file, 'hello');
  const stateStore = createMemoryStateStore();
  let now = 1_000_000;
  const deps = { stateStore, now: () => now };
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-ttl' };

  assert.equal(
    evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps).action,
    'allow_small',
  );

  // 290s 时重复读被拒，但不刷新原范围时间戳。
  now = 1_290_000;
  const denied = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(denied.action, 'deny_duplicate_read');

  // 300.001s：原 300000ms TTL 已过期 -> 放行；若刚才的 deny 续期则会继续命中重复。
  now = 1_300_001;
  const afterExpiry = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(afterExpiry.decision, 'allow');
  assert.equal(afterExpiry.action, 'allow_small');

  // 新时间戳在 299999ms 后仍有效（拒绝），到 300001ms 后失效（放行）。
  now = 1_300_001 + 299_999;
  const stillActive = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(stillActive.action, 'deny_duplicate_read');
  now = 1_300_001 + 300_001;
  const expiredAgain = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(expiredAgain.action, 'allow_small');
});

test('deny_duplicate_read 3s–60s 恢复窗：重试放行 1 次并刷新时间戳', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'dup-retry.txt');
  fs.writeFileSync(file, 'hello');
  const stateStore = createMemoryStateStore();
  let now = 2_000_000;
  const deps = { stateStore, now: () => now };
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-dup-retry' };
  const read = () => evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);

  assert.equal(read().action, 'allow_small');

  now = 2_000_500;
  const firstDeny = read();
  assert.equal(firstDeny.action, 'deny_duplicate_read');

  // 过早重试（<3s）仍拒绝。
  now = 2_000_500 + 2_999;
  assert.equal(read().action, 'deny_duplicate_read');

  // 恰好 3s 恢复放行并刷新范围时间戳到当前。
  now = 2_000_500 + 3_000;
  const recovered = read();
  assert.equal(recovered.decision, 'allow');
  assert.equal(recovered.action, 'allow_small');
  const refreshedAt = now;

  // 超过 60s 恢复窗：不恢复，并把待恢复窗口重置到当前（仍在范围 TTL 内）。
  now = refreshedAt + 6_500;
  const stillDup = read();
  assert.equal(stillDup.action, 'deny_duplicate_read');
  const pendingAt = now;

  now = pendingAt + 61_000;
  assert.ok(now - refreshedAt < 300_000);
  const tooLate = read();
  assert.equal(tooLate.decision, 'deny');
  assert.equal(tooLate.action, 'deny_duplicate_read');
  const refreshedPendingAt = now;

  // 重置后的 4s 内重试 -> 恢复放行并刷新时间戳。
  now = refreshedPendingAt + 4_000;
  const recoveredAfterReset = read();
  assert.equal(recoveredAfterReset.decision, 'allow');
  assert.equal(recoveredAfterReset.action, 'allow_small');
  const finalRefreshAt = now;

  // 原首次时间戳（2_000_000）早已过期，但刷新后的时间戳仍有效：拒绝而非放行。
  now = 2_301_000;
  assert.ok(now - 2_000_000 > 300_000);
  assert.ok(now - finalRefreshAt < 300_000);
  const refreshedActive = read();
  assert.equal(refreshedActive.action, 'deny_duplicate_read');
});

test('30–46KB 逃生阀：已读片段自动放行 1 次，随后重复读走普通去重/恢复', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'medium-escape.txt');
  fs.writeFileSync(file, `${'x'.repeat(1023)}\n`.repeat(40)); // 40960 字节
  const stateStore = createMemoryStateStore();
  let now = 3_000_000;
  const deps = { stateStore, now: () => now };
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-escape-fragment' };

  const fragment = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file, StartLine: 1, EndLine: 5 } },
    env,
    deps,
  );
  assert.equal(fragment.decision, 'allow');
  assert.equal(fragment.action, 'allow_ranged');

  now += 1_000;
  const fullEscape = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(fullEscape.decision, 'allow');
  assert.equal(fullEscape.action, 'allow_full_escape');
  assert.equal(fullEscape.escape, 'same_session_fragment');
  assert.equal(fullEscape.bytes, 40960);

  // 整读范围已记录 100% 覆盖，再整读走 deny_duplicate_read（不再消耗逃生阀）。
  now += 1_000;
  const duplicate = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(duplicate.decision, 'deny');
  assert.equal(duplicate.action, 'deny_duplicate_read');

  // 3–60s 恢复窗内重试同范围 -> 放行 1 次（duplicate_retry）。
  now += 4_000;
  const recovered = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(recovered.decision, 'allow');
  assert.equal(recovered.action, 'allow_full_escape');
  assert.equal(recovered.escape, 'duplicate_retry');
});

test('30–46KB 逃生阀：首次 deny 后 3–60s 重试放行，过早/超时仍拒绝', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'medium-retry.txt');
  fs.writeFileSync(file, 'x'.repeat(40 * 1024));
  const file2 = path.join(dir, 'medium-retry-2.txt');
  fs.writeFileSync(file2, 'y'.repeat(40 * 1024));
  const stateStore = createMemoryStateStore();
  let now = 4_000_000;
  const deps = { stateStore, now: () => now };
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-escape-retry' };

  const first = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(first.decision, 'deny');
  assert.equal(first.action, 'deny');
  assert.match(first.reason, /3–60 秒/);

  now += 1_000;
  const tooEarly = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(tooEarly.decision, 'deny');
  assert.equal(tooEarly.action, 'deny');

  now += 2_000; // 距首次 deny 恰好 3s
  const inWindow = evaluateReadFileGuard({ name: 'read_file', args: { Path: file } }, env, deps);
  assert.equal(inWindow.decision, 'allow');
  assert.equal(inWindow.action, 'allow_full_escape');
  assert.equal(inWindow.escape, 'deny_retry');

  // 第二个快照：首次 deny 后超过 60s 才重试被拒并重置窗口，随后 4s 放行。
  const secondFirst = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file2 } },
    env,
    deps,
  );
  assert.equal(secondFirst.action, 'deny');
  now += 61_000;
  const late = evaluateReadFileGuard({ name: 'read_file', args: { Path: file2 } }, env, deps);
  assert.equal(late.decision, 'deny');
  assert.equal(late.action, 'deny');
  now += 4_000;
  const recovered = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file2 } },
    env,
    deps,
  );
  assert.equal(recovered.decision, 'allow');
  assert.equal(recovered.action, 'allow_full_escape');
  assert.equal(recovered.escape, 'deny_retry');
});

test('30–46KB 逃生阀：单会话 10 分钟最多 3 次', (t) => {
  const dir = makeTempDir(t);
  const files = [];
  for (let i = 0; i < 4; i += 1) {
    const file = path.join(dir, `budget-${i}.txt`);
    fs.writeFileSync(file, `${'z'.repeat(1023)}\n`.repeat(40));
    files.push(file);
  }
  const stateStore = createMemoryStateStore();
  let now = 5_000_000;
  const deps = { stateStore, now: () => now };
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-escape-budget' };

  for (let i = 0; i < 3; i += 1) {
    const fragment = evaluateReadFileGuard(
      { name: 'read_file', args: { Path: files[i], StartLine: 1, EndLine: 2 } },
      env,
      deps,
    );
    assert.equal(fragment.decision, 'allow');
    now += 1_000;
    const full = evaluateReadFileGuard({ name: 'read_file', args: { Path: files[i] } }, env, deps);
    assert.equal(full.decision, 'allow', `escape ${i + 1} should be allowed`);
    assert.equal(full.action, 'allow_full_escape');
    now += 1_000;
  }

  // 第 4 个文件：虽然已读片段，但单会话 10 分钟 3 次额度已用完。
  const fourthFragment = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: files[3], StartLine: 1, EndLine: 2 } },
    env,
    deps,
  );
  assert.equal(fourthFragment.decision, 'allow');
  now += 1_000;
  const fourthFull = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: files[3] } },
    env,
    deps,
  );
  assert.equal(fourthFull.decision, 'deny');
  assert.equal(fourthFull.action, 'deny');
  assert.match(fourthFull.reason, /逃生阀已达上限/);
});

test('>46KB 整读始终拦截，仅桥配置在线时追加委派 DSH 摘要指引', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'huge.txt');
  fs.writeFileSync(file, 'x'.repeat(50 * 1024)); // 51200 字节
  const env = { DSH_BRIDGE_SESSION_ID: 'sess-huge' };
  const stateStore = createMemoryStateStore();
  const missingConfig = path.join(dir, 'missing-bridge.json');

  const offline = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    env,
    { stateStore, bridgeConfigPath: missingConfig },
  );
  assert.equal(offline.decision, 'deny');
  assert.equal(offline.action, 'deny');
  assert.equal(offline.bytes, 51200);
  assert.ok(offline.reason.includes('quick_outline'));
  assert.ok(offline.reason.includes('batch_search'));
  assert.ok(offline.reason.includes('StartLine'));
  assert.ok(offline.reason.includes('EndLine'));
  assert.ok(offline.reason.includes('分段读取'));
  assert.ok(offline.reason.includes('46KB'));
  assert.equal(offline.reason.includes('2–4KB 摘要'), false);
  assert.equal(offline.reason.includes('委派 DSH'), false);

  const validConfig = path.join(dir, 'dsh-agy-bridge.json');
  fs.writeFileSync(validConfig, JSON.stringify({ port: 4321, secret: 'local-token' }));
  const online = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    env,
    { stateStore, bridgeConfigPath: validConfig },
  );
  assert.equal(online.decision, 'deny');
  assert.equal(online.action, 'deny');
  assert.ok(online.reason.includes('跨文件/超大文件可委派 DSH 返回 2–4KB 摘要'));

  const clientConfig = path.join(dir, 'dsh-agy-client.json');
  fs.writeFileSync(clientConfig, JSON.stringify({ port: 4321, secret: 'local-token' }));
  const clientOnline = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    env,
    { stateStore, bridgeConfigPath: clientConfig },
  );
  assert.ok(clientOnline.reason.includes('跨文件/超大文件可委派 DSH 返回 2–4KB 摘要'));

  const invalidConfig = path.join(dir, 'invalid-bridge.json');
  fs.writeFileSync(invalidConfig, '{}');
  const invalid = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: file } },
    env,
    { stateStore, bridgeConfigPath: invalidConfig },
  );
  assert.equal(invalid.action, 'deny');
  assert.equal(invalid.reason.includes('委派 DSH'), false);
});

test('状态原子落盘（同目录 tmp + rename）且 50 会话 LRU 上限、无 tmp 残留', (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const file = path.join(dir, 'lru.txt');
  fs.writeFileSync(file, 'hello');
  const env = {
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_READ_GUARD_STATE_DIR: stateDir,
  };

  for (let i = 0; i < 55; i += 1) {
    const result = evaluateReadFileGuard(
      { name: 'read_file', args: { Path: file } },
      { ...env, DSH_BRIDGE_SESSION_ID: `sess-lru-${i}` },
    );
    assert.equal(result.decision, 'allow');
  }

  const names = fs.readdirSync(stateDir);
  const jsonFiles = names.filter((name) => name.endsWith('.json'));
  const tmpFiles = names.filter((name) => name.endsWith('.tmp'));
  assert.equal(jsonFiles.length, 50);
  assert.equal(tmpFiles.length, 0);
  for (const name of jsonFiles) {
    const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
    assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  }
  // 最新会话状态文件保留（当前写入永不因 LRU 被删）。
  assert.equal(fs.existsSync(resolveReadGuardStatePath('sess-lru-54', env)), true);
});

test('summarizeReadGuardMetrics 统计 allow_full_escape 新动作', () => {
  const summary = summarizeReadGuardMetrics([
    { ts: 1000, cid: 'c1', pathHash: 'h1', action: 'deny', bytes: 40960 },
    { ts: 4000, cid: 'c1', pathHash: 'h1', action: 'allow_full_escape', bytes: 40960 },
  ]);
  assert.equal(summary.totalCalls, 2);
  assert.equal(summary.allowFullEscapeCount, 1);
  assert.equal(summary.deniedCount, 1);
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
  assert.equal(entry.hooks[0].command, 'node ./bin/read-guard.mjs');
  assert.equal(entry.hooks[0].timeout, 5);
});
