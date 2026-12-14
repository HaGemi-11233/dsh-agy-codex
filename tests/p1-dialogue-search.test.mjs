/**
 * Wave 1 / Chunk 1C 验收测试：对话库检索（literal-only + 有界流式扫描）。
 *
 * 只使用 Node 内置模块（node:test + node:assert/strict + node:fs），
 * 每个用例在临时目录里构造真实的 `dialogue.md` + `manifest.json`，
 * 或注入假 reader 来精确控制字节数与超时。
 *
 * 运行方式（宿主主控统一执行）：
 *   node --test --test-isolation=none tests/p1-dialogue-search.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  QUERY_MAX_CHARS,
  QUERY_MIN_CHARS,
  SEARCH_BACKEND_KIND,
  SEARCH_BACKEND_VERSION,
  SEARCH_BACKENDS,
  SEARCH_ERROR_CODES,
  SEARCH_LIMITS,
  SEARCH_STOP_REASONS,
  assertSearchQuery,
  createAllowAllPolicyContext,
  createFileScanBackend,
  createSearchBackend,
  decodeSearchCursor,
  encodeSearchCursor,
  normalizeSearchEntries,
  normalizeSearchQuery,
  resolveSearchLimits,
  searchDialogueLibrary,
} from '../dsh-plugin/lib/core/dialogue-search.mjs';

const MODULE_URL = new URL('../dsh-plugin/lib/core/dialogue-search.mjs', import.meta.url);
const MODULE_SOURCE = fs.readFileSync(MODULE_URL, 'utf8');

const ALLOW_ALL = createAllowAllPolicyContext();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dialogue-search-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

let idCounter = 0;
/** Unique, path-safe session id. */
function nextId(prefix = 's') {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

/** Deterministic ISO timestamp. */
function at(day, hour = 12) {
  return new Date(Date.UTC(2026, 0, day, hour, 0, 0)).toISOString();
}

/** One normalized `IndexEntry`-shaped row. */
function entry(overrides = {}) {
  return {
    provider: 'dsh',
    sessionId: nextId('session'),
    title: 'Alpha session',
    workspaceRoot: 'E:/ws',
    turnCount: 2,
    firstTurnAt: at(1),
    lastTurnAt: at(10),
    status: 'ok',
    searchable: true,
    indexedAt: at(10),
    ...overrides,
  };
}

/**
 * Write an archive under `<tmpRoot>/<provider>/<sessionId>/`.
 * `manifest === undefined` means "no manifest file at all".
 */
function writeArchive(options) {
  const { provider = 'dsh', sessionId, text, offsets, title = '', manifest } = options;
  const dir = path.join(tmpRoot, provider, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'dialogue.md'), text, 'utf8');
  if (manifest !== undefined) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), manifest, 'utf8');
  } else if (offsets !== undefined) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ title, turnOffsets: offsets }), 'utf8');
  }
  return dir;
}

/**
 * Build markdown with one heading + one body line per turn, plus matching
 * `turnOffsets`.
 */
function turnsText(turnCount, options = {}) {
  const { matchTurns = [], term = 'needle', padding = 8, role = null } = options;
  const lines = [];
  const offsets = [];
  for (let turn = 1; turn <= turnCount; turn += 1) {
    const startLine = lines.length + 1;
    const turnRole = role || (turn % 2 === 0 ? 'assistant' : 'user');
    lines.push(`## ${turnRole} \u00b7 ${turn}`);
    const filler = `turn ${turn} body`.padEnd(padding, '.');
    lines.push(matchTurns.includes(turn) ? `${filler} ${term} inside` : `${filler} plain text`);
    offsets.push({
      turn,
      role: turnRole,
      startLine,
      endLine: lines.length,
      startByte: 0,
      endByte: 0,
    });
  }
  return { text: `${lines.join('\n')}\n`, offsets };
}

/** Query helper: the default, fully authorized search request. */
function search(request) {
  return searchDialogueLibrary({
    archiveRoot: tmpRoot,
    policyContext: ALLOW_ALL,
    query: 'needle',
    ...request,
  });
}

// ---------------------------------------------------------------------------
// 常量与边界
// ---------------------------------------------------------------------------

describe('常量与硬边界契约', () => {
  test('backend 常量冻结且首期只有 file-scan', () => {
    assert.equal(SEARCH_BACKEND_KIND, 'file-scan');
    assert.deepEqual([...SEARCH_BACKENDS], ['file-scan']);
    assert.ok(Object.isFrozen(SEARCH_BACKENDS));
    assert.equal(SEARCH_BACKEND_VERSION, 1);
  });

  test('stopReason 枚举冻结且只含契约值', () => {
    assert.deepEqual([...SEARCH_STOP_REASONS], [
      'LIMIT_REACHED',
      'CANDIDATE_BUDGET',
      'TOTAL_BYTES_BUDGET',
      'TIMEOUT',
      'RESPONSE_BYTES_BUDGET',
    ]);
    assert.ok(Object.isFrozen(SEARCH_STOP_REASONS));
  });

  test('SEARCH_LIMITS 默认值/上限/最小值逐项冻结', () => {
    assert.equal(QUERY_MIN_CHARS, 2);
    assert.equal(QUERY_MAX_CHARS, 256);
    assert.deepEqual({ ...SEARCH_LIMITS.query }, { minChars: 2, maxChars: 256 });
    assert.deepEqual({ ...SEARCH_LIMITS.limit }, { defaultValue: 10, min: 1, max: 30 });
    assert.deepEqual({ ...SEARCH_LIMITS.maxHitsPerSession }, { defaultValue: 2, min: 1, max: 3 });
    assert.deepEqual({ ...SEARCH_LIMITS.snippetChars }, { defaultValue: 240, min: 40, max: 400 });
    assert.deepEqual({ ...SEARCH_LIMITS.maxCandidates }, { defaultValue: 100, min: 1, max: 200 });
    assert.deepEqual({ ...SEARCH_LIMITS.maxBytesPerFile }, { defaultValue: 1_048_576, min: 512, max: 2_097_152 });
    assert.deepEqual({ ...SEARCH_LIMITS.maxTotalBytes }, { defaultValue: 16_777_216, min: 1_024, max: 33_554_432 });
    assert.deepEqual({ ...SEARCH_LIMITS.timeoutMs }, { defaultValue: 1_500, min: 1, max: 3_000 });
    assert.deepEqual({ ...SEARCH_LIMITS.maxResponseBytes }, { defaultValue: 8_192, min: 512, max: 16_384 });
    assert.deepEqual({ ...SEARCH_LIMITS.concurrency }, { defaultValue: 2, min: 1, max: 4 });
    assert.ok(Object.isFrozen(SEARCH_LIMITS));
    assert.ok(Object.isFrozen(SEARCH_LIMITS.limit));
  });

  test('错误码冻结且含 INVALID_QUERY', () => {
    assert.equal(SEARCH_ERROR_CODES.INVALID_QUERY, 'INVALID_QUERY');
    assert.ok(Object.isFrozen(SEARCH_ERROR_CODES));
  });
});

// ---------------------------------------------------------------------------
// 查询校验
// ---------------------------------------------------------------------------

describe('query 校验（2~256 字符，纯字面量）', () => {
  test('合法 query 大小写折叠成 needleLower', () => {
    const ok = normalizeSearchQuery('Needle');
    assert.equal(ok.ok, true);
    assert.equal(ok.query, 'Needle');
    assert.equal(ok.needleLower, 'needle');
    assert.equal(normalizeSearchQuery('ab').ok, true);
    assert.equal(normalizeSearchQuery('x'.repeat(QUERY_MAX_CHARS)).ok, true);
  });

  test('过短/过长 query 返回 INVALID_QUERY', () => {
    for (const bad of ['', ' ', 'a', '  a  ', null, undefined]) {
      const result = normalizeSearchQuery(bad);
      assert.equal(result.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
      assert.equal(result.code, 'INVALID_QUERY');
    }
    const tooLong = normalizeSearchQuery(`ab${'x'.repeat(QUERY_MAX_CHARS)}`);
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.code, 'INVALID_QUERY');
    assert.match(tooLong.error, /at most 256/);
  });

  test('assertSearchQuery 抛 RangeError 且带 code', () => {
    assert.throws(
      () => assertSearchQuery('a'),
      (error) => error instanceof RangeError && error.code === 'INVALID_QUERY',
    );
    assert.equal(assertSearchQuery('ok').needleLower, 'ok');
  });

  test('检索入口对非法 query 返回 { ok:false, code } 而不抛', async () => {
    const result = await search({ query: 'a', entries: [entry()] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_QUERY');
    assert.ok(result.error.length > 0);
  });
});

// ---------------------------------------------------------------------------
// 边界 clamp
// ---------------------------------------------------------------------------

describe('resolveSearchLimits 只接受 clamp 后的值', () => {
  test('缺省值', () => {
    const limits = resolveSearchLimits({});
    assert.equal(limits.limit, 10);
    assert.equal(limits.maxHitsPerSession, 2);
    assert.equal(limits.snippetChars, 240);
    assert.equal(limits.maxCandidates, 100);
    assert.equal(limits.maxBytesPerFile, 1_048_576);
    assert.equal(limits.maxTotalBytes, 16_777_216);
    assert.equal(limits.timeoutMs, 1_500);
    assert.equal(limits.maxResponseBytes, 8_192);
    assert.equal(limits.concurrency, 2);
  });

  test('超上限被压回，低于下限被抬到下限', () => {
    const limits = resolveSearchLimits({
      limit: 999,
      maxHitsPerSession: 99,
      snippetChars: 10_000,
      maxCandidates: 99_999,
      maxBytesPerFile: 999_999_999,
      maxTotalBytes: 999_999_999,
      timeoutMs: 999_999,
      maxResponseBytes: 999_999,
      concurrency: 64,
    });
    assert.equal(limits.limit, 30);
    assert.equal(limits.maxHitsPerSession, 3);
    assert.equal(limits.snippetChars, 400);
    assert.equal(limits.maxCandidates, 200);
    assert.equal(limits.maxBytesPerFile, 2_097_152);
    assert.equal(limits.maxTotalBytes, 33_554_432);
    assert.equal(limits.timeoutMs, 3_000);
    assert.equal(limits.maxResponseBytes, 16_384);
    assert.equal(limits.concurrency, 4);

    const low = resolveSearchLimits({ limit: -5, maxHitsPerSession: 0, snippetChars: 1, concurrency: 0 });
    assert.equal(low.limit, 1);
    assert.equal(low.maxHitsPerSession, 1);
    assert.equal(low.snippetChars, 40);
    assert.equal(low.concurrency, 1);
  });

  test('数值字符串也会被解析/clamp', () => {
    const limits = resolveSearchLimits({ limit: '7', maxHitsPerSession: '3', concurrency: '4' });
    assert.equal(limits.limit, 7);
    assert.equal(limits.maxHitsPerSession, 3);
    assert.equal(limits.concurrency, 4);
  });
});

// ---------------------------------------------------------------------------
// Backend 抽象
// ---------------------------------------------------------------------------

describe('SearchBackend 抽象与工厂', () => {
  test('createFileScanBackend 暴露 kind/version/capabilities/search', () => {
    const backend = createFileScanBackend({});
    assert.equal(backend.kind, 'file-scan');
    assert.equal(backend.version, 1);
    assert.equal(typeof backend.search, 'function');
    assert.equal(backend.capabilities.literalOnly, true);
    assert.equal(backend.capabilities.regex, false);
    assert.equal(backend.capabilities.readsNativeSource, false);
    assert.equal(backend.capabilities.pagination, 'cursor');
    assert.ok(Object.isFrozen(backend.capabilities));
  });

  test('createSearchBackend 默认 file-scan，未知 kind 明确拒绝', () => {
    assert.equal(createSearchBackend().kind, 'file-scan');
    const unknown = createSearchBackend({ kind: 'sqlite-fts5' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'BACKEND_UNAVAILABLE');
  });

  test('backend.search 与 searchDialogueLibrary 结果一致', async () => {
    const sessionId = nextId('session');
    const { text, offsets } = turnsText(3, { matchTurns: [2] });
    writeArchive({ sessionId, text, offsets });
    const entries = [entry({ sessionId })];
    const backend = createFileScanBackend({});

    const viaBackend = await backend.search({
      query: 'needle',
      entries,
      archiveRoot: tmpRoot,
      policyContext: ALLOW_ALL,
    });
    const viaHelper = await search({ entries });
    assert.deepEqual(viaBackend.hits, viaHelper.hits);
    assert.equal(viaBackend.matchedTotal, viaHelper.matchedTotal);
  });
});

// ---------------------------------------------------------------------------
// 字面量匹配
// ---------------------------------------------------------------------------

describe('字面量匹配（大小写不敏感，零正则）', () => {
  test('命中对话正文，字段与 dsh_quote_session 对齐', async () => {
    const sessionId = nextId('session');
    const { text, offsets } = turnsText(3, { matchTurns: [2] });
    const lastTurnAt = at(7);
    writeArchive({ sessionId, title: 'Beta conversation', text, offsets });
    const result = await search({ entries: [entry({ sessionId, title: 'Beta conversation', lastTurnAt })] });

    assert.equal(result.ok, true);
    assert.equal(result.hits.length, 1);
    const hit = result.hits[0];
    assert.deepEqual(Object.keys(hit).sort(), [
      'lastTurnAt',
      'matchedIn',
      'provider',
      'sessionId',
      'snippet',
      'title',
      'turnEnd',
      'turnStart',
    ]);
    assert.equal(hit.provider, 'dsh');
    assert.equal(hit.sessionId, sessionId);
    assert.equal(hit.title, 'Beta conversation');
    assert.equal(hit.matchedIn, 'dialogue');
    assert.ok(hit.snippet.includes('needle'));
    assert.ok(hit.snippet.length <= 240);
    assert.equal(hit.lastTurnAt, lastTurnAt);
    assert.equal(hit.turnStart, 2);
    assert.equal(hit.turnEnd, 2);
    assert.equal(result.partial, false);
    assert.equal(result.truncated, false);
    assert.equal(result.stopReason, null);
    assert.equal(result.nextCursor, null);
    assert.equal(result.scannedSessions, 1);
    assert.ok(result.scannedBytes > 0);
    assert.equal(result.matchedTotal, 1);
  });

  test('大小写不敏感命中，snippet 受 snippetChars clamp', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: `## user \u00b7 1\nNEEDLE in caps here\n` });
    const result = await search({
      query: 'needle',
      entries: [entry({ sessionId })],
      snippetChars: 20,
    });
    assert.equal(result.hits.length, 1);
    assert.ok(result.hits[0].snippet.length <= 40, 'snippetChars 下限是 40');
    assert.equal(result.limits.snippetChars, 40);
  });

  test('长行 snippet 不超过 240 字符且以省略号收边', async () => {
    const sessionId = nextId('session');
    const longLine = `${'a'.repeat(300)} needle ${'b'.repeat(300)}`;
    writeArchive({ sessionId, text: `${longLine}\n` });
    const result = await search({ entries: [entry({ sessionId })] });
    const snippet = result.hits[0].snippet;
    assert.ok(snippet.length <= 240);
    assert.ok(snippet.includes('needle'));
    assert.ok(snippet.startsWith('\u2026'));
    assert.ok(snippet.endsWith('\u2026'));
  });

  test('ReDoS 字符 (a+)+$ 被当作字面量，且大文本扫描不超时', async () => {
    const bombId = nextId('session');
    writeArchive({ sessionId: bombId, text: `${'a'.repeat(200_000)}\n` });
    const started = Date.now();
    const bombResult = await search({ query: '(a+)+$', entries: [entry({ sessionId: bombId })], timeoutMs: 1500 });
    const elapsed = Date.now() - started;
    assert.deepEqual(bombResult.hits, [], '正则元字符不得被解释为模式');
    assert.ok(elapsed < 1_500, `字面量扫描不应回溯（实测 ${elapsed}ms）`);

    const literalId = nextId('session');
    writeArchive({ sessionId: literalId, text: 'header\nliteral (a+)+$ marker\n' });
    const literalResult = await search({ query: '(a+)+$', entries: [entry({ sessionId: literalId })] });
    assert.equal(literalResult.hits.length, 1, '字面量本身必须可被命中');
    assert.ok(literalResult.hits[0].snippet.includes('(a+)+$'));
  });

  test('标题命中标记 matchedIn: title', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: '## user \u00b7 1\nnothing relevant here\n' });
    const result = await search({
      entries: [entry({ sessionId, title: 'Quarterly Needle Report' })],
    });
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].matchedIn, 'title');
    assert.equal(result.hits[0].turnStart, 1);
    assert.equal(result.hits[0].turnEnd, 1);
    assert.ok(result.hits[0].snippet.includes('Needle'));
  });

  test('标题命中排在对话命中之前', async () => {
    const sessionId = nextId('session');
    const { text, offsets } = turnsText(3, { matchTurns: [1] });
    writeArchive({ sessionId, text, offsets });
    const result = await search({ entries: [entry({ sessionId, title: 'Needle title' })] });
    assert.equal(result.hits.length, 2);
    assert.equal(result.hits[0].matchedIn, 'title');
    assert.equal(result.hits[1].matchedIn, 'dialogue');
  });
});

// ---------------------------------------------------------------------------
// 鉴权前置
// ---------------------------------------------------------------------------

describe('鉴权必先于计数/标题/扫描', () => {
  test('越权会话的命中、标题、计数全部零泄露', async () => {
    const allowedId = nextId('session');
    const deniedId = nextId('session');
    writeArchive({ sessionId: allowedId, text: 'needle visible\n' });
    writeArchive({ sessionId: deniedId, title: 'TOPSECRET Needle Title', text: 'needle forbidden\n' });

    const entries = [
      entry({ sessionId: deniedId, title: 'TOPSECRET Needle Title', workspaceRoot: 'E:/secret' }),
      entry({ sessionId: allowedId, title: 'Allowed title', workspaceRoot: 'E:/ws/project' }),
    ];

    const result = await search({
      entries,
      query: 'needle',
      policyContext: { denied: false, allowAll: false, effectiveRoots: ['e:/ws'] },
    });

    assert.equal(result.ok, true);
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].sessionId, allowedId);
    assert.equal(result.scannedSessions, 1, '越权会话不得被扫描');
    assert.equal(result.matchedTotal, 1, '越权会话不得贡献任何计数');

    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(deniedId), '越权 sessionId 不得出现');
    assert.ok(!serialized.includes('TOPSECRET'), '越权标题不得出现');
    assert.ok(!serialized.includes('e:/secret'));
  });

  test('缺少授权上下文时失败关闭（零命中、零扫描）', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: 'needle present\n' });
    const result = await searchDialogueLibrary({
      archiveRoot: tmpRoot,
      query: 'needle',
      entries: [entry({ sessionId })],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.hits, []);
    assert.equal(result.scannedSessions, 0);
    assert.equal(result.matchedTotal, 0);
    assert.equal(result.nextCursor, null);
  });

  test('policyContext.denied 时整库不可见', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: 'needle present\n' });
    const result = await search({
      entries: [entry({ sessionId })],
      policyContext: { denied: true, code: 'WORKSPACE_SCOPE_DENIED' },
    });
    assert.deepEqual(result.hits, []);
    assert.equal(result.scannedSessions, 0);
  });
});

// ---------------------------------------------------------------------------
// turnOffsets 反查
// ---------------------------------------------------------------------------

describe('turnOffsets 精确定位 turnStart/turnEnd', () => {
  test('命中第 3 轮正文时 turnStart=turnEnd=3', async () => {
    const sessionId = nextId('session');
    const { text, offsets } = turnsText(5, { matchTurns: [3] });
    writeArchive({ sessionId, text, offsets });
    const result = await search({ entries: [entry({ sessionId })] });
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].turnStart, 3);
    assert.equal(result.hits[0].turnEnd, 3);
  });

  test('同时兼容 startByte/endByte 与 byteStart/byteEnd 两种写法', async () => {
    const sessionIdA = nextId('session');
    const sessionIdB = nextId('session');

    const build = (sessionId, keyStyle) => {
      const lines = [
        '## user \u00b7 1', 'plain',
        '## assistant \u00b7 2', 'plain',
        '## user \u00b7 3', 'needle here',
        '## assistant \u00b7 4', 'plain',
      ];
      const offsets = [
        { turn: 1, role: 'user', startLine: 1, endLine: 2 },
        { turn: 2, role: 'assistant', startLine: 3, endLine: 4 },
        { turn: 3, role: 'user', startLine: 5, endLine: 6 },
        { turn: 4, role: 'assistant', startLine: 7, endLine: 8 },
      ].map((offset) => ({
        ...offset,
        ...(keyStyle === 'exporter'
          ? { startByte: 0, endByte: 10 }
          : { byteStart: 0, byteEnd: 10 }),
      }));
      writeArchive({ sessionId, text: `${lines.join('\n')}\n`, offsets });
    };

    build(sessionIdA, 'exporter');
    build(sessionIdB, 'documented');

    for (const sessionId of [sessionIdA, sessionIdB]) {
      const result = await search({
        entries: [entry({ sessionId })],
        sinceMs: null,
        untilMs: null,
      });
      assert.equal(result.hits.length, 1, sessionId);
      assert.equal(result.hits[0].turnStart, 3, sessionId);
      assert.equal(result.hits[0].turnEnd, 3, sessionId);
    }
  });

  test('缺少 turnOffsets 时退化 turnStart=1/turnEnd=1 且不崩溃', async () => {
    const manifestId = nextId('session');
    writeArchive({ sessionId: manifestId, text: '## user \u00b7 1\nneedle here\n', manifest: '{}' });
    const noManifestId = nextId('session');
    writeArchive({ sessionId: noManifestId, text: 'needle here without manifest\n' });

    for (const sessionId of [manifestId, noManifestId]) {
      const result = await search({ entries: [entry({ sessionId })] });
      assert.equal(result.ok, true);
      assert.equal(result.hits.length, 1);
      assert.equal(result.hits[0].turnStart, 1);
      assert.equal(result.hits[0].turnEnd, 1);
    }
  });
});

// ---------------------------------------------------------------------------
// 单会话命中上限
// ---------------------------------------------------------------------------

describe('单会话命中上限（默认 2 / 上限 3）', () => {
  test('默认最多 2 条', async () => {
    const sessionId = nextId('session');
    const { text, offsets } = turnsText(8, { matchTurns: [1, 2, 3, 4, 5, 6] });
    writeArchive({ sessionId, text, offsets });
    const result = await search({ entries: [entry({ sessionId })] });
    assert.equal(result.hits.length, 2);
    assert.equal(result.matchedTotal, 2);
    assert.equal(result.limits.maxHitsPerSession, 2);
  });

  test('入参 99 被 clamp 到 3', async () => {
    const sessionId = nextId('session');
    const { text, offsets } = turnsText(8, { matchTurns: [1, 2, 3, 4, 5, 6] });
    writeArchive({ sessionId, text, offsets });
    const result = await search({ entries: [entry({ sessionId })], maxHitsPerSession: 99 });
    assert.equal(result.hits.length, 3);
    assert.equal(result.limits.maxHitsPerSession, 3);
  });
});

// ---------------------------------------------------------------------------
// 总结果上限 / cursor 分页
// ---------------------------------------------------------------------------

describe('总结果上限与 cursor 分页', () => {
  test('limit 被 clamp 到 30，且单页不超过 limit', async () => {
    const entries = [];
    for (let index = 0; index < 3; index += 1) {
      const sessionId = nextId('session');
      writeArchive({ sessionId, text: 'needle once\n' });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }
    const result = await search({ entries, limit: 999 });
    assert.equal(result.limits.limit, 30);
    assert.equal(result.hits.length, 3);
    assert.equal(result.truncated, false);
    assert.equal(result.nextCursor, null);
  });

  test('命中数超过 limit 时 truncated=true 且 matchedTotal 保留池大小', async () => {
    const entries = [];
    for (let index = 0; index < 2; index += 1) {
      const sessionId = nextId('session');
      const { text, offsets } = turnsText(4, { matchTurns: [1, 2] });
      writeArchive({ sessionId, text, offsets });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }
    const result = await search({ entries, limit: 1, concurrency: 1 });
    assert.equal(result.hits.length, 1);
    assert.equal(result.matchedTotal, 2);
    assert.equal(result.truncated, true);
    assert.equal(result.partial, false);
    assert.equal(result.stopReason, 'LIMIT_REACHED');
    assert.ok(result.nextCursor !== null);
  });

  test('cursor 续扫不重不漏，末页 nextCursor=null', async () => {
    const entries = [];
    for (let index = 0; index < 5; index += 1) {
      const sessionId = nextId('session');
      writeArchive({ sessionId, text: `needle once ${sessionId}\n` });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }

    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const page = await search({ entries, limit: 2, cursor });
      assert.equal(page.ok, true);
      pages += 1;
      for (const hit of page.hits) seen.push(hit.sessionId);
      if (page.nextCursor !== null) {
        const decoded = decodeSearchCursor(page.nextCursor);
        assert.equal(decoded.ok, true);
        assert.equal(decoded.offset, seen.length);
        assert.equal(page.partial, false);
        assert.equal(page.truncated, false);
      }
      cursor = page.nextCursor;
      if (pages > 10) break;
    } while (cursor !== null);

    assert.equal(pages, 3);
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5, '分页不得重复');
  });

  test('非法 cursor 与跨查询 cursor 被拒绝', async () => {
    const bad = await search({ entries: [entry()], cursor: 'not-a-cursor' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'INVALID_CURSOR');

    // 两个候选 + concurrency 1：首轮只消费 1 个候选，因此必然留下 nextCursor。
    const sessionA = nextId('session');
    const sessionB = nextId('session');
    writeArchive({ sessionId: sessionA, text: 'needle\n' });
    writeArchive({ sessionId: sessionB, text: 'needle\n' });
    const entries = [
      entry({ sessionId: sessionA, lastTurnAt: at(20) }),
      entry({ sessionId: sessionB, lastTurnAt: at(19) }),
    ];
    const first = await search({ entries, limit: 1, concurrency: 1 });
    const cursor = first.nextCursor;
    assert.ok(cursor !== null);
    const otherQuery = await search({ entries, query: 'other', cursor });
    assert.equal(otherQuery.ok, false);
    assert.equal(otherQuery.code, 'INVALID_CURSOR');
  });
});

// ---------------------------------------------------------------------------
// partial vs truncated
// ---------------------------------------------------------------------------

describe('partial 与 truncated 语义分离', () => {
  test('候选上限触发 partial 但不 truncated', async () => {
    const entries = [];
    for (let index = 0; index < 2; index += 1) {
      const sessionId = nextId('session');
      writeArchive({ sessionId, text: 'needle here\n' });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }
    const result = await search({ entries, maxCandidates: 1 });
    assert.equal(result.partial, true);
    assert.equal(result.truncated, false);
    assert.equal(result.stopReason, 'CANDIDATE_BUDGET');
    assert.equal(result.hits.length, 1);
    assert.ok(result.nextCursor !== null);
  });

  test('结果上限触发 truncated 但不 partial', async () => {
    const entries = [];
    for (let index = 0; index < 2; index += 1) {
      const sessionId = nextId('session');
      writeArchive({ sessionId, text: 'needle here\n' });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }
    const result = await search({ entries, limit: 1, concurrency: 2 });
    assert.equal(result.truncated, true);
    assert.equal(result.partial, false);
    assert.equal(result.stopReason, 'LIMIT_REACHED');
  });
});

// ---------------------------------------------------------------------------
// 字节上限
// ---------------------------------------------------------------------------

describe('单文件与单请求读盘上限', () => {
  test('maxBytesPerFile 截断文件：partial=true 且不越过上限', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: `${'x'.repeat(1_500)} needle beyond cap\n` });
    const result = await search({ entries: [entry({ sessionId })], maxBytesPerFile: 1_024, concurrency: 1 });
    assert.equal(result.hits.length, 0, '超出单文件上限的部分不得命中');
    assert.equal(result.partial, true);
    assert.ok(result.scannedBytes <= 1_024, `扫盘 ${result.scannedBytes} 超过上限`);
    assert.ok(result.scannedBytes > 0);
  });

  test('maxTotalBytes 精确封顶，剩余候选标记 TOTAL_BYTES_BUDGET', async () => {
    const entries = [];
    for (let index = 0; index < 3; index += 1) {
      const sessionId = nextId('session');
      writeArchive({ sessionId, text: `needle head\n${'x'.repeat(700)}\n` });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }
    const result = await search({ entries, maxTotalBytes: 1_024, concurrency: 1 });
    assert.ok(result.scannedBytes <= 1_024, `总读盘 ${result.scannedBytes} 超过上限`);
    assert.equal(result.partial, true);
    assert.equal(result.stopReason, 'TOTAL_BYTES_BUDGET');
    assert.ok(result.scannedSessions <= 2, '第三个会话不应被扫描');
    assert.ok(result.hits.length >= 1);
  });

  test('并发 2 时也不会突破 maxTotalBytes', async () => {
    const entries = [];
    for (let index = 0; index < 4; index += 1) {
      const sessionId = nextId('session');
      writeArchive({ sessionId, text: `needle\n${'y'.repeat(900)}\n` });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }
    const result = await search({ entries, maxTotalBytes: 2_048, concurrency: 2 });
    assert.ok(result.scannedBytes <= 2_048, `总读盘 ${result.scannedBytes} 超过上限`);
  });
});

// ---------------------------------------------------------------------------
// 回包字节上限
// ---------------------------------------------------------------------------

describe('回包总字节预算', () => {
  test('超预算时裁剪命中并标记 RESPONSE_BYTES_BUDGET', async () => {
    const entries = [];
    for (let index = 0; index < 4; index += 1) {
      const sessionId = nextId('session');
      const line = `needle ${'z'.repeat(400)}`;
      const { text, offsets } = turnsText(3, { matchTurns: [1, 2], padding: 4 });
      writeArchive({ sessionId, text: `${text}${line}\n`, offsets });
      entries.push(entry({ sessionId, lastTurnAt: at(20 - index) }));
    }

    const result = await search({ entries, maxResponseBytes: 1_024 });
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    assert.ok(bytes <= 1_024, `回包 ${bytes} 超过预算`);
    assert.equal(result.truncated, true);
    assert.equal(result.stopReason, 'RESPONSE_BYTES_BUDGET');
    assert.ok(result.matchedTotal > result.hits.length);
    assert.ok(result.hits.length < 8);
  });
});

// ---------------------------------------------------------------------------
// 超时
// ---------------------------------------------------------------------------

describe('单请求超时', () => {
  test('慢 reader 触发 TIMEOUT（partial=true，不抛错）', async () => {
    const sessionId = nextId('session');
    const slowReader = () => new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true, text: 'needle', bytes: 6 }), 100);
    });
    const started = Date.now();
    const result = await searchDialogueLibrary({
      archiveRoot: tmpRoot,
      policyContext: ALLOW_ALL,
      query: 'needle',
      entries: [entry({ sessionId })],
      timeoutMs: 10,
      concurrency: 1,
      reader: slowReader,
    });
    const elapsed = Date.now() - started;

    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.stopReason, 'TIMEOUT');
    assert.deepEqual(result.hits, []);
    assert.equal(result.scannedSessions, 0);
    assert.ok(elapsed < 1_000, `超时应快速返回（实测 ${elapsed}ms）`);
  });
});

// ---------------------------------------------------------------------------
// 元数据过滤与排序
// ---------------------------------------------------------------------------

describe('元数据预过滤与活跃度排序', () => {
  test('providers / status / searchable / 时间窗过滤', async () => {
    const mk = async (overrides, text = 'needle\n') => {
      const sessionId = overrides.sessionId || nextId('session');
      writeArchive({ sessionId, provider: overrides.provider || 'dsh', text });
      return entry({ sessionId, ...overrides });
    };

    const wanted = await mk({ sessionId: nextId('session'), lastTurnAt: at(10) }, 'needle\n');
    const otherProvider = await mk({ provider: 'agy', lastTurnAt: at(10) });
    const errored = await mk({ status: 'error', searchable: false, lastTurnAt: at(10) });
    const tooOld = await mk({ lastTurnAt: at(2) });
    const tooNew = await mk({ lastTurnAt: at(25) });

    const result = await search({
      query: 'needle',
      entries: [wanted, otherProvider, errored, tooOld, tooNew],
      providers: ['dsh'],
      statuses: ['ok'],
      sinceMs: at(5),
      untilMs: at(20),
    });

    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].sessionId, wanted.sessionId);
    assert.equal(result.scannedSessions, 1);
  });

  test('lastTurnAt 缺失时回退 indexedAt 参与时间窗', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: 'needle\n' });
    const result = await search({
      entries: [entry({ sessionId, lastTurnAt: null, indexedAt: at(8) })],
      sinceMs: at(5),
      untilMs: at(9),
    });
    assert.equal(result.hits.length, 1);
  });

  test('按 lastTurnAt 降序、indexedAt 降序、provider:sessionId 升序稳定排序', async () => {
    const build = (sessionId, lastTurnAt, indexedAt) => {
      writeArchive({ sessionId, text: `needle ${sessionId}\n` });
      return entry({ sessionId, lastTurnAt, indexedAt });
    };
    const newest = build('session-bbb', at(9), at(9));
    const middle = build('session-aaa', at(7), at(7));
    const oldest = build('session-ccc', at(5), at(5));

    const result = await search({ entries: [middle, oldest, newest], limit: 5 });
    assert.deepEqual(
      result.hits.map((hit) => hit.sessionId),
      ['session-bbb', 'session-aaa', 'session-ccc'],
    );

    // 同一 lastTurnAt：indexedAt 新的在前；再相同则 key 升序。
    const tieA = build('session-zzz', at(3), at(3));
    const tieB = build('session-aaa', at(3), at(4));
    const tieC = build('session-mmm', at(3), at(3));
    const tieResult = await search({ entries: [tieA, tieB, tieC], limit: 5 });
    assert.deepEqual(
      tieResult.hits.map((hit) => hit.sessionId),
      ['session-aaa', 'session-mmm', 'session-zzz'],
    );
  });
});

// ---------------------------------------------------------------------------
// 无本机路径泄露
// ---------------------------------------------------------------------------

describe('回包不得暴露本机路径', () => {
  test('hits 与整个回包都不含路径/文件名', async () => {
    const sessionId = nextId('session');
    writeArchive({ sessionId, text: 'needle here\n' });
    const result = await search({ entries: [entry({ sessionId })] });
    const serialized = JSON.stringify(result);

    assert.ok(!serialized.includes(tmpRoot), '不得出现 archiveRoot');
    assert.ok(!serialized.includes('dialogue.md'), '不得出现 dialogue.md');
    assert.ok(!serialized.includes('manifest.json'), '不得出现 manifest.json');
    for (const hit of result.hits) {
      for (const key of ['sourcePath', 'dialoguePath', 'manifestPath', 'archiveRoot', 'localPath']) {
        assert.equal(key in hit, false, `hit 不得含 ${key}`);
      }
      for (const value of Object.values(hit)) {
        if (typeof value !== 'string') continue;
        assert.ok(!value.includes('dialogue.md'));
        assert.ok(!value.includes(tmpRoot));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 不触碰原生源
// ---------------------------------------------------------------------------

describe('不触发原生 JSONL / zstd / 懒导出', () => {
  const importLines = MODULE_SOURCE.split('\n').filter((line) => line.trimStart().startsWith('import '));

  test('不导入 exporter / source-reader / zstd-decoder / child_process', () => {
    for (const forbidden of [
      'dialogue-exporter',
      'dialogue-source-reader',
      'zstd-decoder',
      'child_process',
      'node:child_process',
    ]) {
      assert.equal(
        importLines.some((line) => line.includes(forbidden)),
        false,
        `不得导入 ${forbidden}`,
      );
    }
    assert.equal(/import\s*\(/.test(MODULE_SOURCE), false, '不得动态 import');
    assert.equal(MODULE_SOURCE.includes('require('), false, '零 CJS 依赖');
    assert.ok(MODULE_SOURCE.includes("from './dialogue-workspace-policy.mjs'"), '必须复用工作区策略');
  });

  test('只从 node: 内置与 policy 导入（零第三方依赖）', () => {
    assert.ok(importLines.length >= 3);
    for (const line of importLines) {
      assert.ok(
        line.includes("from 'node:") || line.includes("from './dialogue-workspace-policy.mjs'"),
        `非内置导入：${line}`,
      );
    }
  });

  test('不调用导出器的懒导出入口', () => {
    for (const call of ['exportDialogue(', 'ensureDialogue(', 'readDialogueSlice(']) {
      assert.equal(MODULE_SOURCE.includes(call), false, `不得调用 ${call}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 入口错误的其余分支
// ---------------------------------------------------------------------------

describe('入口参数错误', () => {
  test('缺 archiveRoot 返回 INVALID_ARCHIVE_ROOT', async () => {
    const result = await searchDialogueLibrary({ query: 'needle', entries: [entry()] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_ARCHIVE_ROOT');
  });

  test('sinceMs 晚于 untilMs 返回 INVALID_TIME_RANGE', async () => {
    const result = await search({ entries: [entry()], sinceMs: at(20), untilMs: at(2) });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_TIME_RANGE');
  });

  test('非法时间戳返回 INVALID_TIME_RANGE', async () => {
    const result = await search({ entries: [entry()], sinceMs: 'not-a-date' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_TIME_RANGE');
  });
});

// ---------------------------------------------------------------------------
// IndexEntry 归一化
// ---------------------------------------------------------------------------

describe('IndexEntry 归一化', () => {
  test('接受数组、索引文档与 keyed map，并去重', () => {
    const arrayForm = normalizeSearchEntries([{ provider: 'dsh', sessionId: 's1', title: 'T' }]);
    assert.equal(arrayForm.length, 1);
    assert.equal(arrayForm[0].key, 'dsh:s1');

    const docForm = normalizeSearchEntries({
      entries: {
        'dsh:s2': { title: 'From map', workspaceRoot: 'E:/ws', status: 'ok' },
      },
    });
    assert.equal(docForm.length, 1);
    assert.equal(docForm[0].provider, 'dsh');
    assert.equal(docForm[0].sessionId, 's2');
    assert.equal(docForm[0].searchable, true, 'status ok 默认 searchable');

    const errorEntry = normalizeSearchEntries([{ provider: 'dsh', sessionId: 's3', status: 'error' }]);
    assert.equal(errorEntry[0].searchable, false);

    const deduped = normalizeSearchEntries([
      { provider: 'dsh', sessionId: 's1', title: 'first' },
      { provider: 'dsh', sessionId: 's1', title: 'second' },
    ]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].title, 'first');
  });

  test('缺少 provider/sessionId 的行被丢弃', () => {
    assert.equal(normalizeSearchEntries([{ title: 'orphan' }, null, 42]).length, 0);
  });
});
