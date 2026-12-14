/**
 * Wave 2 / Chunk 2A 验收测试：对话库（归档优先 + 增量索引 + 鉴权投影）。
 *
 * 只使用 Node 内置模块（node:test + node:assert/strict + node:fs），
 * 每个用例在临时目录里构造真实的源转录与归档，provider 发现层用注入的
 * stub registry 精确控制「完整枚举 / 截断 / 失败」三种情形。
 *
 * 运行方式（宿主主控统一执行）：
 *   node --test --test-isolation=none tests/p1-dialogue-library.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { after, describe, test } from 'node:test';

import {
  DEFAULT_PAGE_LIMIT,
  HOST_SESSIONS_RECENT_LIMIT,
  HOST_SUMMARY_FIELDS,
  LIBRARY_ERROR_CODES,
  MAX_PAGE_LIMIT,
  PRODUCT_DEFAULT_PROVIDERS,
  PUBLIC_ENTRY_FIELDS,
  createDialogueLibrary,
  normalizeLibraryProduct,
  normalizeLibraryProviders,
  shouldSkipIndexedSource,
} from '../dsh-plugin/lib/core/dialogue-library.mjs';
import { EXPORTER_VERSION, resolveSessionPaths } from '../dsh-plugin/lib/core/dialogue-exporter.mjs';
import { readIndex, resolveIndexPaths } from '../dsh-plugin/lib/core/dialogue-index-store.mjs';
import { computeSourceFingerprint } from '../dsh-plugin/lib/core/dialogue-source-reader.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-dialogue-library-'));
let caseCounter = 0;

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Fresh, isolated archive root for one test case. */
function newRoot() {
  caseCounter += 1;
  const dir = path.join(sandboxRoot, `case-${caseCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Monotonic injectable clock so `indexedAt` never collides inside one case. */
function clock(start = Date.UTC(2026, 5, 1, 0, 0, 0)) {
  let value = start;
  return () => {
    value += 1000;
    return value;
  };
}

/**
 * Native-tier zstd stand-in: the "decompressor" is a passthrough `Transform`,
 * so a fixture holding plain JSONL bytes exercises the whole `.jsonl.zstd`
 * pipeline without needing a real zstd binary on the host.
 */
function passthroughZlib() {
  return {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(null, chunk);
        },
      });
    },
  };
}

/** Reader seams that make `.jsonl.zstd` decoding impossible. */
const NO_DECODER = Object.freeze({ disableNative: true, disableCli: true });

/** The same seams plus a working decoder. */
function withDecoder() {
  return { zlibModule: passthroughZlib(), disableCli: true };
}

/** Join JSON records into a DSH-compatible JSONL transcript. */
function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

/**
 * Write one source transcript and return the descriptor the registry would
 * produce for it (real fingerprint, real mtime/size).
 */
function makeSource(root, sessionId, options = {}) {
  const directory = path.join(root, 'sources');
  fs.mkdirSync(directory, { recursive: true });
  const extension = options.compressed === true ? '.jsonl.zstd' : '.jsonl';
  const filePath = path.join(directory, `${sessionId}${extension}`);
  const text = jsonl([
    { role: 'user', content: `问题 ${sessionId}` },
    { role: 'assistant', content: `回答 ${sessionId} lighthouse` },
  ]);
  fs.writeFileSync(filePath, text, 'utf8');
  const stat = fs.statSync(filePath);
  return {
    provider: options.provider ?? 'dsh',
    sessionId,
    sourcePath: filePath,
    sourceFormat: options.compressed === true ? 'jsonl.zstd' : 'jsonl',
    sourceMtimeMs: stat.mtimeMs,
    sourceSize: stat.size,
    sourceFingerprint: computeSourceFingerprint([
      { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs },
    ]),
    workspaceRoot: options.workspaceRoot ?? null,
    ...(options.title === undefined ? {} : { title: options.title }),
  };
}

/**
 * A registry stub with full control over completeness, errors and whether the
 * requested-provider filter is applied (so the library's own product boundary
 * can be tested).
 *
 * `control` is read lazily on every call, so one case can flip a registry from
 * "complete" to "partial" without rebuilding it.
 *
 * @param {() => any[]} listSources
 * @param {{ complete?: boolean, errors?: any[], filter?: boolean }} [control]
 */
function stubRegistry(listSources, control = {}) {
  const calls = [];
  const registry = {
    calls,
    async discoverAll(options = {}) {
      calls.push({ ...options });
      const requested = Array.isArray(options.providers) ? options.providers : [];
      const all = listSources() ?? [];
      const descriptors =
        control.filter === false ? all : all.filter((entry) => requested.includes(entry.provider));
      const byProvider = {};
      for (const id of requested) byProvider[id] = 0;
      for (const descriptor of descriptors) {
        byProvider[descriptor.provider] = (byProvider[descriptor.provider] ?? 0) + 1;
      }
      return {
        descriptors,
        byProvider,
        errors: control.errors ?? [],
        complete: control.complete !== false,
      };
    },
  };
  return registry;
}

/** A policy context that authorizes every workspace root. */
const ALLOW_ALL = Object.freeze({ allowAll: true, denied: false, code: 'OK', effectiveRoots: [] });

/** Deny-by-default environment, so host env vars cannot widen a test. */
const NO_ENV = Object.freeze({});

/** Path-ish keys that must never appear in a public projection. */
const FORBIDDEN_KEYS = Object.freeze([
  'sourcePath',
  'sourcePaths',
  'dialoguePath',
  'manifestPath',
  'archiveRoot',
  'indexPath',
  'lockPath',
  'absolutePath',
  'localPath',
  'filePath',
  'dir',
]);

/** Lower-case, forward-slash form for path-leak substring checks. */
function flatten(value) {
  return String(value).replace(/\\/g, '/').toLowerCase();
}

/**
 * Assert one projected row carries no machine-local path.
 *
 * `workspaceRoot` is explicitly allowed by the frozen contract (it is the one
 * authorization-relevant path a caller already knows), so it is excluded from
 * the substring scan; every other key is checked against the forbidden list.
 */
function assertNoLocalPaths(row, roots, label) {
  for (const key of FORBIDDEN_KEYS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(row, key),
      false,
      `${label} leaked field ${key}`,
    );
  }
  const { workspaceRoot: _workspaceRoot, ...rest } = row;
  const text = flatten(JSON.stringify(rest));
  for (const root of roots) {
    assert.equal(text.includes(flatten(root)), false, `${label} leaked path ${root}`);
  }
  assert.equal(text.includes('/sources/'), false, `${label} leaked a source path`);
}

/** Archive presence for one session. */
function archiveExists(archiveRoot, provider, sessionId) {
  const paths = resolveSessionPaths({ archiveRoot, provider, sessionId });
  return {
    dialogue: fs.existsSync(paths.dialoguePath),
    manifest: fs.existsSync(paths.manifestPath),
    dir: fs.existsSync(paths.dir),
  };
}

/** One index entry, or undefined. */
async function readEntry(archiveRoot, product, provider, sessionId) {
  const index = await readIndex({ archiveRoot, product });
  return index.entries[`${provider}:${sessionId}`];
}

// ---------------------------------------------------------------------------
// 0. Pure helpers
// ---------------------------------------------------------------------------

describe('产品与 provider 边界', () => {
  test('normalizeLibraryProduct 只接受 tri/dual', () => {
    assert.equal(normalizeLibraryProduct('tri'), 'tri');
    assert.equal(normalizeLibraryProduct('DUAL'), 'dual');
    assert.equal(normalizeLibraryProduct(undefined), 'tri');
    assert.throws(() => normalizeLibraryProduct('quad'), /INVALID_PRODUCT/);
  });

  test('dual 的默认 provider 集不含 codex，且显式请求也会被剥离', () => {
    assert.deepEqual([...PRODUCT_DEFAULT_PROVIDERS.tri], ['dsh', 'agy', 'codex']);
    assert.deepEqual([...PRODUCT_DEFAULT_PROVIDERS.dual], ['dsh', 'agy']);
    assert.deepEqual(normalizeLibraryProviders(['DSH', 'agy'], 'dual'), ['dsh', 'agy']);
    assert.deepEqual(normalizeLibraryProviders(['dsh', 'agy', 'codex'], 'dual'), ['dsh', 'agy']);
    // tri 仍然保留 codex
    assert.deepEqual(normalizeLibraryProviders(['dsh', 'agy', 'codex'], 'tri'), ['dsh', 'agy', 'codex']);
  });

  test('shouldSkipIndexedSource: 只跳过健康条目，降级条目永不跳过', () => {
    const item = {
      provider: 'dsh',
      sessionId: 'skip-a',
      sourceFingerprint: 'fp-1',
      sourceMtimeMs: 100,
      sourceSize: 10,
    };
    const context = { archiveRoot: newRoot(), force: false };

    // degraded + retryable：即使 mtime/fingerprint 未变也必须重试
    assert.equal(
      shouldSkipIndexedSource(
        {
          provider: 'dsh',
          sessionId: 'skip-a',
          status: 'degraded',
          retryable: true,
          exporterVersion: String(EXPORTER_VERSION),
          sourceFingerprint: 'fp-1',
          sourceMtimeMs: 100,
          sourceSize: 10,
        },
        item,
        context,
      ),
      false,
    );

    // 指纹变了 -> 不跳过
    assert.equal(
      shouldSkipIndexedSource(
        {
          status: 'ok',
          exporterVersion: String(EXPORTER_VERSION),
          sourceFingerprint: 'fp-2',
          sourceMtimeMs: 100,
          sourceSize: 10,
        },
        item,
        context,
      ),
      false,
    );

    // force -> 不跳过
    assert.equal(
      shouldSkipIndexedSource(
        {
          status: 'empty',
          exporterVersion: String(EXPORTER_VERSION),
          sourceFingerprint: 'fp-1',
          sourceMtimeMs: 100,
          sourceSize: 10,
        },
        item,
        { ...context, force: true },
      ),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 1. First full backfill
// ---------------------------------------------------------------------------

describe('首次全量回填（明文 + .jsonl.zstd）', () => {
  test('两个源都被导出并写入 status: ok 的索引条目', async () => {
    const root = newRoot();
    const plain = makeSource(root, 'lib-plain');
    const compressed = makeSource(root, 'lib-zstd', { compressed: true });

    const library = createDialogueLibrary({
      archiveRoot: root,
      product: 'tri',
      providers: ['dsh'],
      registry: stubRegistry(() => [plain, compressed]),
      zstdOptions: withDecoder(),
      concurrency: 1,
      now: clock(),
    });

    const result = await library.sync();

    assert.equal(result.ok, true);
    assert.equal(result.product, 'tri');
    assert.equal(result.dryRun, false);
    assert.equal(result.complete, true);
    assert.equal(result.stats.discovered, 2);
    assert.equal(result.stats.decoded, 2);
    assert.equal(result.stats.exported, 2);
    assert.equal(result.stats.searchable, 2);
    assert.equal(result.stats.degraded, 0);
    assert.equal(result.stats.skipped, 0);
    assert.equal(result.stats.removed, 0);
    assert.equal(result.stats.errors, 0);
    assert.deepEqual(result.byProvider.dsh.discovered, 2);
    assert.deepEqual(result.errors, []);
    assert.ok(result.indexRevision >= 1);
    assert.ok(Number.isFinite(result.durationMs) && result.durationMs >= 0);

    for (const [sessionId, format] of [
      ['lib-plain', 'jsonl'],
      ['lib-zstd', 'jsonl.zstd'],
    ]) {
      const present = archiveExists(root, 'dsh', sessionId);
      assert.equal(present.dialogue, true, `${sessionId} dialogue.md`);
      assert.equal(present.manifest, true, `${sessionId} manifest.json`);

      const entry = await readEntry(root, 'tri', 'dsh', sessionId);
      assert.ok(entry, `${sessionId} index entry`);
      assert.equal(entry.status, 'ok');
      assert.equal(entry.searchable, true);
      assert.equal(entry.sourceFormat, format);
      assert.equal(String(entry.exporterVersion), String(EXPORTER_VERSION));
      assert.equal(entry.turnCount, 2);
      assert.ok(entry.sourceFingerprint.length > 0);
      assert.ok(entry.indexedAt);
      // 索引里不允许出现任何本机路径字段
      for (const key of FORBIDDEN_KEYS) {
        assert.equal(Object.prototype.hasOwnProperty.call(entry, key), false, `index leaked ${key}`);
      }
    }

    // 索引落在 indexes/tri/ 下
    const paths = resolveIndexPaths(root, 'tri');
    assert.equal(fs.existsSync(paths.indexPath), true);
    assert.equal(fs.existsSync(resolveIndexPaths(root, 'dual').indexPath), false);
  });
});

// ---------------------------------------------------------------------------
// 2. O(1) incremental skip
// ---------------------------------------------------------------------------

describe('O(1) 指纹增量跳过', () => {
  test('第二次 sync 一个字节都不读，连 zstd 源也直接跳过', async () => {
    const root = newRoot();
    const plain = makeSource(root, 'skip-plain');
    const compressed = makeSource(root, 'skip-zstd', { compressed: true });
    const sources = [plain, compressed];

    const first = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      zstdOptions: withDecoder(),
      concurrency: 1,
      now: clock(),
    });
    const firstResult = await first.sync();
    assert.equal(firstResult.stats.exported, 2);
    const revisionAfterFirst = firstResult.indexRevision;

    // 第二次故意抽掉解码器：若仍跳过，说明根本没有读源字节。
    const second = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      zstdOptions: NO_DECODER,
      concurrency: 1,
      now: clock(),
    });
    const secondResult = await second.sync();

    assert.equal(secondResult.stats.discovered, 2);
    assert.equal(secondResult.stats.skipped, 2);
    assert.equal(secondResult.stats.exported, 0);
    assert.equal(secondResult.stats.decoded, 0);
    assert.equal(secondResult.stats.degraded, 0);
    assert.equal(secondResult.stats.errors, 0);
    // 没有任何 delta -> 索引没有被重写
    assert.equal(secondResult.indexRevision, revisionAfterFirst);
    assert.equal(secondResult.complete, true);
  });

  test('ok 条目但归档文件缺失 -> 不跳过，重新导出', async () => {
    const root = newRoot();
    const source = makeSource(root, 'skip-missing');
    const sources = [source];

    const first = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      concurrency: 1,
      now: clock(),
    });
    await first.sync();

    // 人为破坏归档：只剩 manifest
    const paths = resolveSessionPaths({ archiveRoot: root, provider: 'dsh', sessionId: 'skip-missing' });
    fs.rmSync(paths.dialoguePath);

    const second = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      concurrency: 1,
      now: clock(),
    });
    const result = await second.sync();

    assert.equal(result.stats.skipped, 0);
    assert.equal(result.stats.exported, 1);
    assert.equal(fs.existsSync(paths.dialoguePath), true);
  });
});

// ---------------------------------------------------------------------------
// 3. force
// ---------------------------------------------------------------------------

describe('force: true 强制重建', () => {
  test('即使指纹/版本全部一致也重新导出', async () => {
    const root = newRoot();
    const source = makeSource(root, 'force-a');
    const sources = [source];

    const options = {
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      concurrency: 1,
      now: clock(),
    };

    const first = await createDialogueLibrary(options).sync();
    assert.equal(first.stats.exported, 1);
    assert.equal(first.stats.skipped, 0);

    const paths = resolveSessionPaths({ archiveRoot: root, provider: 'dsh', sessionId: 'force-a' });
    const before = fs.readFileSync(paths.dialoguePath, 'utf8');

    const forced = await createDialogueLibrary(options).sync({ force: true });
    assert.equal(forced.stats.skipped, 0);
    assert.equal(forced.stats.exported, 1);
    assert.equal(forced.stats.discovered, 1);

    const after = fs.readFileSync(paths.dialoguePath, 'utf8');
    assert.equal(after, before, '相同内容重建后归档正文保持一致');
    const entry = await readEntry(root, 'tri', 'dsh', 'force-a');
    assert.equal(entry.status, 'ok');
  });
});

// ---------------------------------------------------------------------------
// 4. Degraded -> recovery
// ---------------------------------------------------------------------------

describe('降级条目在能力恢复后自动重试', () => {
  test('ZSTD_DECODER_UNAVAILABLE / retryable: true 的条目不被指纹跳过', async () => {
    const root = newRoot();
    const source = makeSource(root, 'degraded-zstd', { compressed: true });
    assert.equal(source.sourceFormat, 'jsonl.zstd');
    const sources = [source];

    const withoutDecoder = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      zstdOptions: NO_DECODER,
      concurrency: 1,
      now: clock(),
    });
    const degradedRun = await withoutDecoder.sync();

    assert.equal(degradedRun.stats.discovered, 1);
    assert.equal(degradedRun.stats.degraded, 1);
    assert.equal(degradedRun.stats.exported, 0);
    assert.equal(degradedRun.stats.errors, 0);

    const degradedEntry = await readEntry(root, 'tri', 'dsh', 'degraded-zstd');
    assert.ok(degradedEntry, '降级条目已入索引');
    assert.equal(degradedEntry.status, 'degraded');
    assert.equal(degradedEntry.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
    assert.equal(degradedEntry.retryable, true);
    assert.equal(degradedEntry.searchable, false);
    // 解码失败绝不写半截归档
    assert.equal(archiveExists(root, 'dsh', 'degraded-zstd').dialogue, false);

    const fingerprintBefore = degradedEntry.sourceFingerprint;
    const mtimeBefore = degradedEntry.sourceMtimeMs;

    // 能力恢复：同一个文件、同一 mtime、同一指纹，必须重试成功。
    const withCapability = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      zstdOptions: withDecoder(),
      concurrency: 1,
      now: clock(),
    });
    const healedRun = await withCapability.sync();

    assert.equal(healedRun.stats.skipped, 0, '降级条目不得因指纹未变而跳过');
    assert.equal(healedRun.stats.decoded, 1);
    assert.equal(healedRun.stats.exported, 1);
    assert.equal(healedRun.stats.degraded, 0);

    const healedEntry = await readEntry(root, 'tri', 'dsh', 'degraded-zstd');
    assert.equal(healedEntry.status, 'ok');
    assert.equal(healedEntry.searchable, true);
    assert.equal(healedEntry.reasonCode, null);
    assert.equal(healedEntry.retryable, false);
    // 源根本没有变：指纹与 mtime 都保持原值
    assert.equal(healedEntry.sourceFingerprint, fingerprintBefore);
    assert.equal(healedEntry.sourceMtimeMs, mtimeBefore);
    assert.equal(archiveExists(root, 'dsh', 'degraded-zstd').dialogue, true);

    // 再同步一次：这时候才该被 O(1) 跳过
    const steadyRun = await createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      zstdOptions: NO_DECODER,
      concurrency: 1,
      now: clock(),
    }).sync();
    assert.equal(steadyRun.stats.skipped, 1);
    assert.equal(steadyRun.stats.exported, 0);
  });
});

// ---------------------------------------------------------------------------
// 5. Disappeared sources
// ---------------------------------------------------------------------------

describe('消失源清理只在完整枚举时进行', () => {
  test('complete:false / limit / sinceMs 都不误删，完整扫描才清理', async () => {
    const root = newRoot();
    const alpha = makeSource(root, 'gone-alpha');
    const beta = makeSource(root, 'gone-beta');
    const gamma = makeSource(root, 'gone-gamma');
    const live = [alpha, beta, gamma];

    const first = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => live),
      concurrency: 1,
      now: clock(),
    });
    const firstRun = await first.sync();
    assert.equal(firstRun.stats.exported, 3);
    assert.equal(Object.keys((await readIndex({ archiveRoot: root, product: 'tri' })).entries).length, 3);

    // beta 从磁盘消失
    fs.rmSync(beta.sourcePath);
    const remaining = [alpha, gamma];
    const control = { complete: true };

    // (a) 部分枚举 -> 绝不删除
    const partialRegistry = stubRegistry(() => remaining, control);
    control.complete = false;
    const partialRun = await createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: partialRegistry,
      concurrency: 1,
      now: clock(),
    }).sync();
    assert.equal(partialRun.complete, false);
    assert.equal(partialRun.stats.removed, 0);
    assert.equal(Object.keys((await readIndex({ archiveRoot: root, product: 'tri' })).entries).length, 3);

    // (b) limit 截断 -> 绝不删除
    control.complete = true;
    const limitedRun = await createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => remaining, control),
      concurrency: 1,
      now: clock(),
    }).sync({ limit: 1 });
    assert.equal(limitedRun.stats.removed, 0);
    assert.equal(limitedRun.stats.discovered, 1);
    assert.equal(Object.keys((await readIndex({ archiveRoot: root, product: 'tri' })).entries).length, 3);

    // (c) sinceMs 增量 -> 绝不删除
    const sinceRun = await createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => remaining, control),
      concurrency: 1,
      now: clock(),
    }).sync({ sinceMs: Date.now() - 3_600_000 });
    assert.equal(sinceRun.stats.removed, 0);
    assert.equal(Object.keys((await readIndex({ archiveRoot: root, product: 'tri' })).entries).length, 3);

    // (d) 完整、未收窄的扫描 -> 正常清理
    const fullRun = await createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => remaining, control),
      concurrency: 1,
      now: clock(),
    }).sync();
    assert.equal(fullRun.complete, true);
    assert.equal(fullRun.stats.removed, 1);
    assert.equal(fullRun.byProvider.dsh.removed, 1);

    const indexAfter = await readIndex({ archiveRoot: root, product: 'tri' });
    assert.equal(Object.keys(indexAfter.entries).length, 2);
    assert.equal(indexAfter.entries['dsh:gone-beta'], undefined);
    assert.ok(indexAfter.entries['dsh:gone-alpha']);
    assert.ok(indexAfter.entries['dsh:gone-gamma']);
  });
});

// ---------------------------------------------------------------------------
// 6. dryRun
// ---------------------------------------------------------------------------

describe('dryRun 零写盘', () => {
  test('只统计与返回计划，不写归档也不提交索引', async () => {
    const root = newRoot();
    const source = makeSource(root, 'dry-run-a');
    const sources = [source];

    const library = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      concurrency: 1,
      now: clock(),
    });
    const result = await library.sync({ dryRun: true });

    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.equal(result.stats.discovered, 1);
    assert.equal(result.stats.exported, 1, '计划中的导出台数');
    assert.equal(result.stats.skipped, 0);
    assert.equal(result.stats.removed, 0);
    assert.equal(result.indexRevision, 0);
    assert.deepEqual(result.planned, [{ provider: 'dsh', sessionId: 'dry-run-a', reason: 'pending-export' }]);

    // 零写盘：没有 indexes 目录、没有会话归档目录
    assert.equal(fs.existsSync(path.join(root, 'indexes')), false);
    assert.equal(fs.existsSync(path.join(root, 'dsh')), false);
    assert.equal(archiveExists(root, 'dsh', 'dry-run-a').dir, false);

    // dryRun 之后正常 sync 才真正落盘
    const realRun = await library.sync();
    assert.equal(realRun.stats.exported, 1);
    assert.equal(fs.existsSync(resolveIndexPaths(root, 'tri').indexPath), true);
  });
});

// ---------------------------------------------------------------------------
// 7. Read surfaces: authorization + zero local paths
// ---------------------------------------------------------------------------

describe('list / search / status / getHostSessionsSummary 鉴权与零路径', () => {
  /** Shared fixture: two sessions in two different workspaces. */
  async function buildLibrary() {
    const root = newRoot();
    // Workspaces live outside the archive root, exactly like a real machine.
    const workspaceA = fs.mkdtempSync(path.join(sandboxRoot, 'ws-a-'));
    const workspaceB = fs.mkdtempSync(path.join(sandboxRoot, 'ws-b-'));

    const sessionA = makeSource(root, 'read-a', { workspaceRoot: workspaceA, title: '会话 A' });
    const sessionB = makeSource(root, 'read-b', { workspaceRoot: workspaceB, title: '会话 B' });
    const sources = [sessionA, sessionB];

    const library = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      concurrency: 1,
      now: clock(),
    });
    const synced = await library.sync();
    assert.equal(synced.stats.exported, 2);
    return { root, library, workspaceA, workspaceB };
  }

  test('list: 鉴权在前、分页稳定、字段白名单', async () => {
    const { root, library, workspaceA } = await buildLibrary();

    const all = await library.list({ policyContext: ALLOW_ALL });
    assert.equal(all.ok, true);
    assert.equal(all.total, 2);
    assert.equal(all.items.length, 2);
    assert.equal(all.truncated, false);
    assert.equal(all.nextCursor, null);
    assert.deepEqual(all.byProvider, { dsh: 2 });
    assert.equal(all.policy.denied, false);
    assert.equal(all.policy.allowAll, true);
    for (const item of all.items) {
      const keys = Object.keys(item).sort();
      const allowed = keys.every((key) => PUBLIC_ENTRY_FIELDS.includes(key));
      assert.equal(allowed, true, `unexpected public field: ${keys.join(',')}`);
      assertNoLocalPaths(item, [root], 'list item');
    }

    // 作用域限定在 workspace-a
    const scoped = await library.list({
      scope: 'current',
      registeredRoots: [workspaceA],
      currentWorkspace: workspaceA,
      env: NO_ENV,
    });
    assert.equal(scoped.total, 1);
    assert.equal(scoped.items.length, 1);
    assert.equal(flatten(scoped.items[0].workspaceRoot), flatten(workspaceA));
    assert.equal(scoped.policy.code, 'OK');
    assert.equal(scoped.policy.rootCount, 1);

    // 什么都不给 -> 失败关闭
    const closed = await library.list({ env: NO_ENV });
    assert.equal(closed.ok, true);
    assert.equal(closed.total, 0);
    assert.deepEqual(closed.items, []);
    assert.equal(closed.policy.denied, true);
    assert.equal(closed.policy.code, 'WORKSPACE_UNKNOWN');

    // 分页
    const page1 = await library.list({ policyContext: ALLOW_ALL, limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.total, 2);
    assert.equal(page1.truncated, true);
    assert.ok(page1.nextCursor);
    const page2 = await library.list({ policyContext: ALLOW_ALL, limit: 1, cursor: page1.nextCursor });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.total, 2);
    assert.equal(page2.truncated, false);
    assert.equal(page2.nextCursor, null);
    assert.notEqual(page1.items[0].sessionId, page2.items[0].sessionId);

    // 游标与过滤集绑定
    const mismatched = await library.list({ policyContext: ALLOW_ALL, limit: 1, providers: ['agy'] });
    assert.equal(mismatched.items.length, 0);
    const badCursor = await library.list({ policyContext: ALLOW_ALL, cursor: page1.nextCursor, providers: ['agy'] });
    assert.equal(badCursor.ok, false);
    assert.equal(badCursor.code, LIBRARY_ERROR_CODES.INVALID_CURSOR);
    const malformed = await library.list({ policyContext: ALLOW_ALL, cursor: 'nope' });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, LIBRARY_ERROR_CODES.INVALID_CURSOR);

    // limit 上限被夹住
    const clamped = await library.list({ policyContext: ALLOW_ALL, limit: 10_000 });
    assert.ok(clamped.items.length <= MAX_PAGE_LIMIT);
    assert.ok(MAX_PAGE_LIMIT > DEFAULT_PAGE_LIMIT);
  });

  test('search: 委托检索、鉴权拒绝时零扫描、命中不含路径', async () => {
    const { root, library } = await buildLibrary();

    const hit = await library.search({ query: 'lighthouse', policyContext: ALLOW_ALL });
    assert.equal(hit.ok, true);
    assert.equal(hit.view, 'search');
    assert.ok(Array.isArray(hit.hits));
    assert.ok(hit.hits.length >= 1, 'archive text is searchable');
    for (const row of hit.hits) {
      assertNoLocalPaths(row, [root], 'search hit');
      assert.equal(row.provider, 'dsh');
      assert.ok(row.sessionId);
    }
    // 命中的 sessionId 属于索引里的会话
    const known = new Set(['read-a', 'read-b']);
    for (const row of hit.hits) assert.equal(known.has(row.sessionId), true, row.sessionId);

    const denied = await library.search({ query: 'lighthouse', env: NO_ENV });
    assert.equal(denied.ok, true);
    assert.equal(denied.denied, true);
    assert.deepEqual(denied.hits, []);
    assert.equal(denied.scannedSessions, 0);
    assert.equal(denied.policy.denied, true);

    // 注入 backend 时走注入实现，且仍是零路径
    const seen = [];
    const injected = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => []),
      searchBackend: {
        async search(request) {
          seen.push(request);
          return {
            ok: true,
            hits: [{ provider: 'dsh', sessionId: 'read-a', title: 'x', turnStart: 1, turnEnd: 1, snippet: 's', dialoguePath: '/secret/dialogue.md' }],
            nextCursor: null,
            truncated: false,
          };
        },
      },
      now: clock(),
    });
    const injectedResult = await injected.search({ query: 'abc', policyContext: ALLOW_ALL });
    assert.equal(seen.length, 1);
    assert.equal(Array.isArray(seen[0].entries), true, 'backend receives index entries');
    assert.equal(flatten(seen[0].archiveRoot).endsWith(flatten(root)), true);
    assertNoLocalPaths(injectedResult.hits[0], [root], 'injected hit');
    assert.equal(Object.prototype.hasOwnProperty.call(injectedResult.hits[0], 'dialoguePath'), false);
  });

  test('status: 只统计授权范围，capabilities 不泄露解码器路径', async () => {
    const { root, library, workspaceA } = await buildLibrary();

    const all = await library.status({ policyContext: ALLOW_ALL });
    assert.equal(all.ok, true);
    assert.equal(all.product, 'tri');
    assert.equal(all.total, 2);
    assert.equal(all.byProvider.dsh, 2);
    assert.equal(all.byStatus.ok, 2);
    assert.equal(all.byStatus.degraded, 0);
    assert.equal(all.searchableCount, 2);
    assert.equal(all.degradedCount, 0);
    assert.ok(Number.isFinite(all.revision));
    assert.equal(typeof all.capabilities.zstd.available, 'boolean');
    assert.equal(Object.prototype.hasOwnProperty.call(all.capabilities.zstd, 'bin'), false);
    assertNoLocalPaths({ ...all.capabilities.zstd, byProvider: all.byProvider }, [root], 'status');

    const scoped = await library.status({
      scope: 'current',
      registeredRoots: [workspaceA],
      currentWorkspace: workspaceA,
      env: NO_ENV,
    });
    assert.equal(scoped.total, 1, '越权会话的计数不得出现');

    const closed = await library.status({ env: NO_ENV });
    assert.equal(closed.total, 0);
    assert.equal(closed.byStatus.ok, 0);
    assert.equal(closed.policy.denied, true);
  });

  test('getHostSessionsSummary: 只读索引、最近 5 条、零路径', async () => {
    const { root, library } = await buildLibrary();

    // 绝不隐式触发同步：registry 一旦被调用就报错
    let discoveryCalls = 0;
    const passive = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: {
        async discoverAll() {
          discoveryCalls += 1;
          throw new Error('getHostSessionsSummary must not discover');
        },
      },
      now: clock(),
    });

    const summary = await passive.getHostSessionsSummary({ policyContext: ALLOW_ALL });
    assert.equal(discoveryCalls, 0, 'summary 不得触发 discoverAll');
    assert.equal(summary.total, 2);
    assert.deepEqual(summary.byProvider, { dsh: 2 });
    assert.ok(summary.recent.length <= HOST_SESSIONS_RECENT_LIMIT);
    assert.equal(summary.recent.length, 2);
    assert.equal(summary.truncated, false);
    assert.ok(summary.indexedAt);
    for (const row of summary.recent) {
      assert.deepEqual(Object.keys(row).sort(), [...HOST_SUMMARY_FIELDS].sort());
      assertNoLocalPaths(row, [root], 'recent row');
      assert.ok(row.sessionId);
      assert.equal(typeof row.turnCount, 'number');
    }

    const closed = await library.getHostSessionsSummary({ env: NO_ENV });
    assert.equal(closed.total, 0);
    assert.deepEqual(closed.recent, []);
    assert.equal(closed.policy.denied, true);
  });

  test('recent 最多 5 条：6 个会话时 truncated 为 true', async () => {
    const root = newRoot();
    const sources = [];
    for (let index = 1; index <= 6; index += 1) {
      sources.push(makeSource(root, `many-${index}`));
    }
    const library = createDialogueLibrary({
      archiveRoot: root,
      providers: ['dsh'],
      registry: stubRegistry(() => sources),
      concurrency: 1,
      now: clock(),
    });
    await library.sync();

    const summary = await library.getHostSessionsSummary({ policyContext: ALLOW_ALL });
    assert.equal(summary.total, 6);
    assert.equal(summary.recent.length, HOST_SESSIONS_RECENT_LIMIT);
    assert.equal(summary.truncated, true);
  });
});

// ---------------------------------------------------------------------------
// 8. Product isolation
// ---------------------------------------------------------------------------

describe("product: 'dual' 索引隔离且不触碰 Codex", () => {
  test('dual 只导出 dsh/agy，写 indexes/dual，且不创建 codex 产物', async () => {
    const root = newRoot();
    const dshSource = makeSource(root, 'dual-dsh');
    const codexSource = makeSource(root, 'dual-codex', { provider: 'codex' });
    const all = [dshSource, codexSource];

    // registry 不做 provider 过滤：codex 描述符必须由 library 自己挡住
    const registry = stubRegistry(() => all, { filter: false });
    const dual = createDialogueLibrary({
      archiveRoot: root,
      product: 'dual',
      providers: ['dsh', 'agy', 'codex'],
      registry,
      concurrency: 1,
      now: clock(),
    });

    assert.deepEqual(dual.providers, ['dsh', 'agy']);
    const result = await dual.sync();

    assert.equal(result.product, 'dual');
    assert.equal(result.stats.discovered, 1, 'codex 描述符被产品边界丢弃');
    assert.equal(result.stats.exported, 1);
    assert.deepEqual(registry.calls[0].providers, ['dsh', 'agy'], 'discoverAll 只请求双端 provider');
    assert.equal(registry.calls[0].providers.includes('codex'), false);

    const dualIndex = await readIndex({ archiveRoot: root, product: 'dual' });
    assert.equal(Object.keys(dualIndex.entries).length, 1);
    assert.ok(dualIndex.entries['dsh:dual-dsh']);
    assert.equal(dualIndex.entries['codex:dual-codex'], undefined);

    // 索引隔离：dual 写在 indexes/dual，tri 目录完全不存在
    assert.equal(fs.existsSync(resolveIndexPaths(root, 'dual').indexPath), true);
    assert.equal(fs.existsSync(resolveIndexPaths(root, 'tri').indexPath), false);

    // 二进制层面也不碰 Codex：没有 codex 归档目录
    assert.equal(fs.existsSync(path.join(root, 'codex')), false);
    assert.equal(archiveExists(root, 'dsh', 'dual-dsh').dialogue, true);

    // 读取面同样看不到 codex
    const list = await dual.list({ policyContext: ALLOW_ALL });
    assert.equal(list.total, 1);
    assert.deepEqual(list.byProvider, { dsh: 1 });
    const status = await dual.status({ policyContext: ALLOW_ALL });
    assert.equal(status.product, 'dual');
    assert.equal(status.total, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(status.byProvider, 'agy'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(status.byProvider, 'codex'), false);
  });

  test('tri 与 dual 在同一 archiveRoot 下互不覆盖', async () => {
    const root = newRoot();
    const triSource = makeSource(root, 'iso-tri');
    const dualSource = makeSource(root, 'iso-dual');

    const tri = createDialogueLibrary({
      archiveRoot: root,
      product: 'tri',
      providers: ['dsh'],
      registry: stubRegistry(() => [triSource]),
      concurrency: 1,
      now: clock(),
    });
    const triRun = await tri.sync();
    assert.equal(triRun.product, 'tri');
    assert.equal(triRun.stats.exported, 1);

    const dual = createDialogueLibrary({
      archiveRoot: root,
      product: 'dual',
      providers: ['dsh'],
      registry: stubRegistry(() => [dualSource]),
      concurrency: 1,
      now: clock(),
    });
    const dualRun = await dual.sync();
    assert.equal(dualRun.product, 'dual');
    assert.equal(dualRun.stats.exported, 1);

    const triIndex = await readIndex({ archiveRoot: root, product: 'tri' });
    const dualIndex = await readIndex({ archiveRoot: root, product: 'dual' });
    assert.deepEqual(Object.keys(triIndex.entries), ['dsh:iso-tri']);
    assert.deepEqual(Object.keys(dualIndex.entries), ['dsh:iso-dual']);
    assert.equal(triIndex.product, 'tri');
    assert.equal(dualIndex.product, 'dual');
    // 归档本身按 provider/session 布局，两个产品共用同一个归档根但键不同
    assert.equal(archiveExists(root, 'dsh', 'iso-tri').dialogue, true);
    assert.equal(archiveExists(root, 'dsh', 'iso-dual').dialogue, true);
  });
});
