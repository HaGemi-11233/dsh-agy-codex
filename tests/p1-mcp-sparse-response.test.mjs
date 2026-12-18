#!/usr/bin/env node
/**
 * p1：薄客户端回包稀疏化（`clients/*-plugin/bin/lib/sparse-response.mjs`）。
 *
 * 覆盖五个契约面：
 *   1. 插件核心与 AGY / Codex 三份模块是**字节级同构**且行为一致（复制部署不许漂移）；
 *   2. 正常态大幅瘦身：默认否定布尔、零计、null/空串/空数组、内部诊断与预算字段；
 *   3. 超时/Stall 态保留 `timedOut: true`、`running: true` 与预算字段；
 *   4. 错误态保守但更干净：排障字段保留，同时裁掉默认值噪声、空占位与内部元数据；
 *   5. `verbose: true` 与 `DSH_BRIDGE_VERBOSE_RESPONSE=1` 都还原完整回包。
 *
 * 纯函数模块，本测试只 import + 读源码，不 spawn 任何进程。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  VERBOSE_RESPONSE_ENV as AGY_ENV_NAME,
  compactResponse as agyCompact,
  isVerboseResponse as agyIsVerbose,
} from '../clients/agy-plugin/bin/lib/sparse-response.mjs';
import * as codexSparse from '../clients/codex-plugin/bin/lib/sparse-response.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const AGY_MODULE = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'lib', 'sparse-response.mjs');
const CODEX_MODULE = path.join(REPO_ROOT, 'clients', 'codex-plugin', 'bin', 'lib', 'sparse-response.mjs');
const CORE_MODULE = path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'sparse-response.mjs');

const codexCompact = codexSparse.compactResponse;
const codexIsVerbose = codexSparse.isVerboseResponse;

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

/**
 * 一个「正常成功回包」的极端样本：塞满所有可裁剪噪声，同时保留可观测业务字段。
 * @returns {Record<string, any>}
 */
function normalPayload() {
  return {
    ok: true,
    service: '@local/dsh-agy-codex',
    bootId: 'boot-1',
    status: 'completed',
    waitStatus: 'completed',
    taskStatus: 'completed',
    // 默认否定布尔：全 false ⇒ 全裁
    stalled: false,
    timedOut: false,
    degraded: false,
    reused: false,
    clamped: false,
    truncated: false,
    compacted: false,
    isNormalTimeout: false,
    duplicate: false,
    queued: false,
    running: false,
    replyReceived: false,
    promptSent: false,
    accepted: false,
    // 零值计数 ⇒ 全裁
    pendingApprovalsCount: 0,
    pendingAsksCount: 0,
    omittedIntermediateCount: 0,
    omittedCount: 0,
    // null / 空串 / 空数组噪声
    ask: null,
    approval: null,
    activeToolName: null,
    error: null,
    reason: null,
    clampReason: '',
    wakeReason: null,
    code: '',
    workspaceId: '',
    threadOrConvId: '',
    taskId: '',
    stderr: '',
    notes: [],
    promptNotes: [],
    warnings: [],
    errors: [],
    // 内部诊断元数据
    _timing: { totalMs: 12, queueMs: 1 },
    _route: '/bridge/wait',
    _scope: 'read',
    traceId: 'trace-1',
    sinceSeqUsed: 3,
    sinceSeqSource: 'cursor',
    messagesMode: 'final_only',
    roles: ['user'],
    hostMethod: 'turn_end',
    promptTransport: 'stdin',
    transport: 'http',
    method: 'POST',
    source: 'wait',
    waitMode: 'legacy',
    // 预算/耗时冗余（未 clamped/timedOut ⇒ 裁）
    requestedWaitMs: 30_000,
    effectiveWaitMs: 1_200,
    stallTimeoutMs: 90_000,
    timeoutMs: 30_000,
    maxConcurrency: 2,
    elapsedMs: 1_200,
    // 永不按零裁剪的数值
    exitCode: 0,
    nextSeq: 12,
    lastSeq: 9,
    messageCount: 2,
    total: 5,
    // 业务正文
    stdout: '',
    messages: [
      { seq: 1, role: 'assistant', text: 'hello', meta: { source: 'final', final: true } },
      { seq: 2, role: 'user', text: 'hi', meta: { source: 'user', model: 'x', tokens: 3 } },
    ],
    results: [
      {
        chunkId: 'alpha',
        ok: true,
        _timing: { ms: 3 },
        stalled: false,
        pendingAsksCount: 0,
        ask: null,
        session: { ok: true, sessionId: 'session-1', reused: false, _route: '/x', ask: null, pendingAsksCount: 0 },
      },
    ],
  };
}

/** 所有正常态必须消失的键。 */
const NORMAL_TRIMMED_KEYS = [
  'stalled',
  'timedOut',
  'degraded',
  'reused',
  'clamped',
  'truncated',
  'compacted',
  'isNormalTimeout',
  'duplicate',
  'queued',
  'running',
  'replyReceived',
  'promptSent',
  'accepted',
  'pendingApprovalsCount',
  'pendingAsksCount',
  'omittedIntermediateCount',
  'omittedCount',
  'ask',
  'approval',
  'activeToolName',
  'error',
  'reason',
  'clampReason',
  'wakeReason',
  'code',
  'workspaceId',
  'threadOrConvId',
  'taskId',
  'stderr',
  'notes',
  'promptNotes',
  'warnings',
  'errors',
  '_timing',
  '_route',
  '_scope',
  'traceId',
  'sinceSeqUsed',
  'sinceSeqSource',
  'messagesMode',
  'roles',
  'hostMethod',
  'promptTransport',
  'transport',
  'method',
  'source',
  'waitMode',
  'requestedWaitMs',
  'effectiveWaitMs',
  'stallTimeoutMs',
  'timeoutMs',
  'maxConcurrency',
  'elapsedMs',
  'waitStatus',
  'taskStatus',
];

/** 递归冻结，用来证明「纯函数不修改入参」。 */
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * 1. 核心与两个薄客户端同名模块必须完全同构
 * ------------------------------------------------------------------ */

test('all sparse modules ship byte-identical copies', () => {
  const agy = readFileSync(AGY_MODULE, 'utf8');
  const codex = readFileSync(CODEX_MODULE, 'utf8');
  assert.equal(agy, codex, 'the two thin clients must be copy-deployable copies of the same module');
  if (existsSync(CORE_MODULE)) {
    const core = readFileSync(CORE_MODULE, 'utf8');
    assert.equal(core, agy, 'the plugin core module and the thin clients must be byte-identical too');
  }
});

test('both modules expose the same surface', () => {
  assert.equal(AGY_ENV_NAME, 'DSH_BRIDGE_VERBOSE_RESPONSE');
  assert.equal(codexSparse.VERBOSE_RESPONSE_ENV, AGY_ENV_NAME);
  assert.equal(typeof agyIsVerbose, 'function');
  assert.equal(typeof codexIsVerbose, 'function');
  assert.equal(typeof agyCompact, 'function');
  assert.equal(typeof codexCompact, 'function');
});

test('the two modules agree on every fixture and every mode', () => {
  const fixtures = [
    normalPayload(),
    { ok: true, timedOut: true, running: true, requestedWaitMs: 1_000, elapsedMs: 1_002, messages: [] },
    { ok: false, code: 'X', status: 500, error: 'boom', stderr: 'trace', body: { nested: { ok: false, ask: null } } },
    { ok: true, results: [{ ok: false, code: 'BAD' }, { ok: true, stalled: false }] },
    {},
    [],
    'plain',
    42,
    null,
  ];
  const modes = [
    undefined,
    { verbose: false },
    { verbose: true },
    { env: { [AGY_ENV_NAME]: '1' } },
    { env: { [AGY_ENV_NAME]: 'true' } },
    { env: { [AGY_ENV_NAME]: '0' } },
    { env: {} },
  ];

  for (const fixture of fixtures) {
    for (const mode of modes) {
      const agy = agyCompact(fixture, mode);
      const codex = codexCompact(fixture, mode);
      assert.deepEqual(codex, agy, `modules disagree for mode ${JSON.stringify(mode)}`);
      assert.equal(JSON.stringify(codex), JSON.stringify(agy), 'key order must also match');
    }
  }
});

test('verbose detection is shared and tolerant', () => {
  for (const raw of ['1', 'true', 'TRUE', ' true ']) {
    assert.equal(agyIsVerbose({ env: { [AGY_ENV_NAME]: raw } }), true, `${raw} must enable verbose`);
    assert.equal(codexIsVerbose({ env: { [AGY_ENV_NAME]: raw } }), true, `${raw} must enable verbose (codex)`);
  }
  for (const raw of ['', '0', 'false', 'yes', undefined]) {
    assert.equal(agyIsVerbose({ env: { [AGY_ENV_NAME]: raw } }), false, `${String(raw)} must not enable verbose`);
    assert.equal(codexIsVerbose({ env: { [AGY_ENV_NAME]: raw } }), false);
  }
  assert.equal(agyIsVerbose({ verbose: true, env: {} }), true);
  assert.equal(agyIsVerbose({ verbose: 'true' }), false, 'only the literal boolean true is an opt-in');
});

/* ------------------------------------------------------------------ *
 * 2. 正常态：大幅瘦身但业务语义无损
 * ------------------------------------------------------------------ */

test('normal payload is heavily slimmed', () => {
  const source = normalPayload();
  const compacted = agyCompact(source);

  for (const key of NORMAL_TRIMMED_KEYS) {
    assert.equal(key in compacted, false, `${key} must be trimmed from a normal payload`);
  }

  // 业务字段与「永不按零裁剪」的数值必须原样保留。
  assert.equal(compacted.ok, true, 'ok is never trimmed');
  assert.equal(compacted.service, '@local/dsh-agy-codex');
  assert.equal(compacted.bootId, 'boot-1');
  assert.equal(compacted.status, 'completed');
  assert.equal(compacted.exitCode, 0);
  assert.equal(compacted.nextSeq, 12);
  assert.equal(compacted.lastSeq, 9);
  assert.equal(compacted.messageCount, 2);
  assert.equal(compacted.total, 5);
  assert.equal(compacted.stdout, '', 'empty stdout is not on the noise list and stays');

  const before = JSON.stringify(source).length;
  const after = JSON.stringify(compacted).length;
  assert.ok(after * 3 < before, `expected at least a 3x reduction, got ${before} -> ${after} chars`);
});

test('non-default values always survive', () => {
  const compacted = agyCompact({
    ok: true,
    timedOut: false, // 只有 false 才裁
    running: true,
    stalled: true,
    pendingAsksCount: 3,
    omittedCount: 7,
    reason: 'kept because it is meaningful',
    code: 'STILL_HERE',
    notes: ['keep me'],
    warnings: ['warn'],
    session: { ok: true, reused: true, threadOrConvId: 'thread-9', pendingApprovalsCount: 1 },
  });

  assert.equal(compacted.running, true);
  assert.equal(compacted.stalled, true);
  assert.equal(compacted.timedOut, undefined);
  assert.equal(compacted.pendingAsksCount, 3);
  assert.equal(compacted.omittedCount, 7);
  assert.equal(compacted.reason, 'kept because it is meaningful');
  assert.equal(compacted.code, 'STILL_HERE');
  assert.deepEqual(compacted.notes, ['keep me']);
  assert.deepEqual(compacted.warnings, ['warn']);
  assert.deepEqual(compacted.session, { ok: true, reused: true, threadOrConvId: 'thread-9', pendingApprovalsCount: 1 });
});

test('nested results/session never leak internal metadata', () => {
  const compacted = agyCompact(normalPayload());

  assert.equal(Array.isArray(compacted.results), true);
  const [first] = compacted.results;
  assert.equal(first.chunkId, 'alpha');
  assert.equal(first.ok, true);
  assert.equal('_timing' in first, false, 'nested results[] must be slimmed too');
  assert.equal('stalled' in first, false);
  assert.equal('pendingAsksCount' in first, false);
  assert.equal('ask' in first, false);
  assert.deepEqual(first.session, { ok: true, sessionId: 'session-1' }, 'nested session keeps only real data');
});

test('messages[] drop routine meta but keep meaningful meta', () => {
  const compacted = agyCompact(normalPayload());

  assert.equal(compacted.messages.length, 2);
  assert.equal('meta' in compacted.messages[0], false, 'meta with only source/final is noise');
  assert.deepEqual(compacted.messages[1].meta, { model: 'x', tokens: 3 }, 'non-routine meta survives');
  assert.equal(compacted.messages[0].text, 'hello');
});

/* ------------------------------------------------------------------ *
 * 3. 超时 / 停滞态：这是排障信息，预算字段必须留下
 * ------------------------------------------------------------------ */

test('timeout state keeps timedOut/running and the budget fields', () => {
  const payload = {
    ok: true,
    timedOut: true,
    running: true,
    stalled: true,
    status: 'timeout',
    waitStatus: 'timeout',
    taskStatus: 'timeout',
    requestedWaitMs: 30_000,
    effectiveWaitMs: 30_000,
    stallTimeoutMs: 90_000,
    timeoutMs: 30_000,
    maxConcurrency: 2,
    elapsedMs: 30_005,
    wakeReason: 'timeout',
    clamped: true,
    clampReason: 'cap',
    messages: [],
    nextSeq: 7,
    messageCount: 0,
    exitCode: 0,
    _timing: { ms: 1 },
  };

  const compacted = agyCompact(payload);

  assert.equal(compacted.ok, true);
  assert.equal(compacted.timedOut, true, 'a real timeout must stay visible');
  assert.equal(compacted.running, true, 'a still-running turn must stay visible');
  assert.equal(compacted.stalled, true);
  assert.equal(compacted.clamped, true);
  assert.equal(compacted.clampReason, 'cap');
  assert.equal(compacted.wakeReason, 'timeout');
  assert.equal(compacted.requestedWaitMs, 30_000, 'budget fields survive a displaced wait');
  assert.equal(compacted.effectiveWaitMs, 30_000);
  assert.equal(compacted.stallTimeoutMs, 90_000);
  assert.equal(compacted.timeoutMs, 30_000);
  assert.equal(compacted.maxConcurrency, 2);
  assert.equal(compacted.elapsedMs, 30_005);
  // 零值仍只裁「噪声计数」，语义计数保留。
  assert.equal(compacted.messageCount, 0);
  assert.equal(compacted.exitCode, 0);
  assert.deepEqual(compacted.messages, [], 'an empty messages[] is semantics, not noise');
  // 内部元数据无论如何都不回传。
  assert.equal('_timing' in compacted, false);
  // waitStatus/taskStatus 与 status 相同 ⇒ 重复信息。
  assert.equal('waitStatus' in compacted, false);
  assert.equal('taskStatus' in compacted, false);
});

/* ------------------------------------------------------------------ *
 * 4. 错误态：保守裁剪，排障字段一个不丢
 * ------------------------------------------------------------------ */

test('error payload keeps every troubleshooting field and trims noise', () => {
  const payload = {
    ok: false,
    code: 'RECURSIVE_CONSULT_DENIED',
    status: 403,
    error: 'hopDepth != 0 is refused',
    reason: 'hopDepth',
    exitCode: 1,
    stdout: '',
    stderr: '',
    timedOut: false,
    truncated: false,
    body: { ok: false, code: 'RECURSIVE_CONSULT_DENIED', detail: 'nested', ask: null, _timing: { ms: 3 }, notes: [] },
    candidates: ['a', 'b'],
    ask: null,
    approval: null,
    activeToolName: null,
    _timing: { ms: 1 },
    _route: '/bridge/quote',
    traceId: 'trace-err',
    elapsedMs: 9,
    notes: [],
    warnings: [],
    errors: [],
  };

  const compacted = agyCompact(payload);

  assert.equal(compacted.ok, false);
  assert.equal(compacted.code, 'RECURSIVE_CONSULT_DENIED');
  assert.equal(compacted.status, 403);
  assert.equal(compacted.error, 'hopDepth != 0 is refused');
  assert.equal(compacted.reason, 'hopDepth');
  assert.equal(compacted.exitCode, 1);
  assert.deepEqual(compacted.candidates, ['a', 'b']);
  // 失败态下默认值噪声、空占位、空数组、内部元数据与未超时预算字段同样被裁掉。
  for (const key of [
    'stdout',
    'stderr',
    'timedOut',
    'truncated',
    'ask',
    'approval',
    'activeToolName',
    '_timing',
    '_route',
    'traceId',
    'elapsedMs',
    'notes',
    'warnings',
    'errors',
  ]) {
    assert.equal(key in compacted, false, `${key} must be trimmed from an error payload`);
  }
  assert.equal(compacted.body.detail, 'nested');
  // 错误姿态按每个对象自身的 `ok` 判定：`body` 也是 `ok: false` ⇒ 同样裁噪声。
  assert.equal('notes' in compacted.body, false, 'a nested error body is trimmed too');
  assert.equal('ask' in compacted.body, false);
  assert.equal('_timing' in compacted.body, false);
});

test('dsh_exec non-zero exit keeps failure diagnostics but drops noise', () => {
  const payload = {
    ok: false,
    code: 'EXEC_FAILED',
    exitCode: 1,
    commandFailed: true,
    timedOut: false,
    truncated: false,
    reason: '',
    taskId: '',
    elapsedMs: 42,
    stdout: '',
    stderr: 'AssertionError',
  };
  const expected = {
    ok: false,
    code: 'EXEC_FAILED',
    exitCode: 1,
    commandFailed: true,
    stderr: 'AssertionError',
  };

  for (const [label, compact] of [
    ['agy', agyCompact],
    ['codex', codexCompact],
  ]) {
    assert.deepEqual(
      compact(payload),
      expected,
      `${label}: a completed non-zero exit must keep code/exitCode/commandFailed/stderr only`,
    );
  }
});

test('WORKSPACE_SCOPE_DENIED keeps quote grant fields while trimming noise', () => {
  const payload = {
    ok: false,
    code: 'WORKSPACE_SCOPE_DENIED',
    status: 403,
    error: 'session belongs to another workspace',
    sessionWorkspaceRoot: 'E:/projects/other',
    grantToken: 'grant-abc',
    grantExpiresInSec: 300,
    actionRequired: 'CONFIRM_IN_HOST_UI',
    grantModes: ['once', 'workspace'],
    hint: 'Confirm in host UI',
    candidates: ['E:/projects/other'],
    token: 'tok-1',
    body: {
      ok: false,
      code: 'WORKSPACE_SCOPE_DENIED',
      sessionWorkspaceRoot: 'E:/projects/other',
      grantToken: 'grant-abc',
      ask: null,
      notes: [],
    },
    timedOut: false,
    reason: '',
    taskId: '',
    workspaceId: '',
    threadOrConvId: '',
    elapsedMs: 12,
    _timing: { ms: 12 },
    _route: '/bridge/quote',
    _scope: 'read',
    traceId: 'trace-1',
    source: 'quote',
    method: 'POST',
    notes: [],
    warnings: [],
    errors: [],
    ask: null,
    approval: null,
    activeToolName: null,
  };

  for (const [label, compact] of [
    ['agy', agyCompact],
    ['codex', codexCompact],
  ]) {
    const sparse = compact(payload);
    assert.equal(sparse.ok, false);
    assert.equal(sparse.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(sparse.status, 403);
    assert.equal(sparse.grantToken, 'grant-abc');
    assert.equal(sparse.sessionWorkspaceRoot, 'E:/projects/other');
    assert.equal(sparse.actionRequired, 'CONFIRM_IN_HOST_UI');
    assert.equal(sparse.hint, 'Confirm in host UI');
    assert.equal(sparse.grantExpiresInSec, 300);
    assert.deepEqual(sparse.grantModes, ['once', 'workspace']);
    assert.deepEqual(sparse.candidates, ['E:/projects/other']);
    assert.equal(sparse.token, 'tok-1');
    assert.equal(sparse.body.grantToken, 'grant-abc');
    assert.equal(sparse.body.sessionWorkspaceRoot, 'E:/projects/other');
    assert.equal('ask' in sparse.body, false);
    assert.equal('notes' in sparse.body, false);
    for (const key of [
      'timedOut',
      'reason',
      'taskId',
      'workspaceId',
      'threadOrConvId',
      'elapsedMs',
      '_timing',
      '_route',
      '_scope',
      'traceId',
      'source',
      'method',
      'notes',
      'warnings',
      'errors',
      'ask',
      'approval',
      'activeToolName',
    ]) {
      assert.equal(key in sparse, false, `${label}: ${key} must be trimmed`);
    }
  }
});

test('an errored child stays conservative even inside a successful batch', () => {
  const compacted = agyCompact({
    ok: true,
    stalled: false,
    results: [
      { chunkId: 'bad', ok: false, exitCode: 1, stderr: 'boom', reason: 'crash', notes: [], ask: null },
      { chunkId: 'good', ok: true, stalled: false, ask: null },
    ],
  });

  const [bad, good] = compacted.results;
  assert.equal(bad.ok, false);
  assert.equal(bad.stderr, 'boom', 'a failed chunk keeps its stderr');
  assert.equal(bad.reason, 'crash');
  assert.equal('notes' in bad, false, 'empty arrays are noise in the error posture too');
  assert.equal('ask' in bad, false);
  assert.deepEqual(good, { chunkId: 'good', ok: true }, 'the successful chunk stays sparse');
});

/* ------------------------------------------------------------------ *
 * 4b. 新增纯折叠规则：异步 job / 正常超时 / 批量等待 / liveTextPreview
 * ------------------------------------------------------------------ */

test('async peer job submission folds the redundant nested job mirror', () => {
  const payload = {
    ok: true,
    async: true,
    provider: 'codex',
    action: 'consult',
    jobId: 'job-1',
    requestId: 'req-1',
    taskStatus: 'running',
    waitStatus: 'running',
    job: { jobId: 'job-1', provider: 'codex', action: 'consult', taskStatus: 'running' },
  };

  for (const [label, compact] of [
    ['agy', agyCompact],
    ['codex', codexCompact],
  ]) {
    const sparse = compact(payload);
    assert.equal(sparse.async, true);
    assert.equal(sparse.jobId, 'job-1');
    assert.equal(sparse.taskStatus, 'running');
    assert.equal(sparse.job, undefined, `${label}: the nested job mirror must be folded`);
    assert.equal('job' in sparse, false);
    assert.equal(compact(payload, { verbose: true }).job.jobId, 'job-1', `${label}: verbose restores job`);
  }

  // Without the complete top-level receipt tuple, job is not silently discarded.
  assert.deepEqual(agyCompact({ ok: true, taskStatus: 'running', job: { jobId: 'job-2' } }).job, {
    jobId: 'job-2',
  });
});

test('isNormalTimeout true drops the budget fields while timedOut stays visible', () => {
  const payload = {
    ok: true,
    timedOut: true,
    isNormalTimeout: true,
    running: true,
    requestedWaitMs: 30_000,
    effectiveWaitMs: 30_000,
    stallTimeoutMs: 90_000,
    elapsedMs: 30_001,
    wakeReason: 'timeout',
  };

  for (const compact of [agyCompact, codexCompact]) {
    const sparse = compact(payload);
    assert.equal(sparse.timedOut, true);
    assert.equal(sparse.isNormalTimeout, true);
    for (const key of ['requestedWaitMs', 'effectiveWaitMs', 'stallTimeoutMs', 'elapsedMs', 'wakeReason']) {
      assert.equal(key in sparse, false, `${key} is redundant on a normal timeout`);
    }
  }

  // Existing behavior: timedOut true without isNormalTimeout:true still keeps budgets.
  const displaced = agyCompact({
    ok: true,
    timedOut: true,
    isNormalTimeout: false,
    requestedWaitMs: 10_000,
    elapsedMs: 10_005,
  });
  assert.equal(displaced.requestedWaitMs, 10_000);
  assert.equal(displaced.elapsedMs, 10_005);
});

test('wait-batch folds top-level targetCursors/observability but preserves hooked continuations', () => {
  const payload = {
    ok: true,
    results: [{ sessionId: 's1', ok: true, status: 'completed' }],
    targetCursors: [{ sessionId: 's1', nextSeq: 3 }],
    observability: { waitId: 'wrc_1', receiptStatus: 'completed' },
    summary: { total: 1 },
  };

  for (const compact of [agyCompact, codexCompact]) {
    const sparse = compact(payload);
    assert.equal('targetCursors' in sparse, false);
    assert.equal('observability' in sparse, false);
    assert.equal(sparse.results.length, 1);
    assert.equal(sparse.summary.total, 1);
    assert.deepEqual(compact(payload, { verbose: true }), payload);
  }

  // w1b hook continuations carry hookContinued/_hookContinue and must keep observability.
  const hooked = agyCompact({ ...payload, hookContinued: true });
  assert.equal('targetCursors' in hooked, false);
  assert.equal(hooked.observability.waitId, 'wrc_1');
  const stopped = agyCompact({ ...payload, _hookContinue: { stoppedReason: 'cache_deadline' } });
  assert.equal(stopped.observability.waitId, 'wrc_1');

  // An errored batch stays conservative: these diagnostics are not folded.
  const failed = agyCompact({ ...payload, ok: false });
  assert.ok(Array.isArray(failed.targetCursors));
  assert.equal(failed.observability.waitId, 'wrc_1');
});

test('liveTextPreview is folded only when messages already carries the same text', () => {
  const base = {
    ok: true,
    liveTextPreview: '  hello world  ',
    messages: [{ role: 'assistant', text: 'hello world', meta: { final: true } }],
  };

  for (const compact of [agyCompact, codexCompact]) {
    const equal = compact(base);
    assert.equal('liveTextPreview' in equal, false);
    assert.equal(equal.messages[0].text, 'hello world');
    assert.equal(compact(base, { verbose: true }).liveTextPreview, '  hello world  ');

    const contained = compact({
      ok: true,
      liveTextPreview: 'hello',
      messages: [{ role: 'assistant', text: 'say hello world' }],
    });
    assert.equal('liveTextPreview' in contained, false);

    const distinct = compact({
      ok: true,
      liveTextPreview: 'other text',
      messages: [{ role: 'assistant', text: 'hello world' }],
    });
    assert.equal(distinct.liveTextPreview, 'other text');

    const emptyMessages = compact({ ok: true, liveTextPreview: 'hello', messages: [] });
    assert.equal(emptyMessages.liveTextPreview, 'hello');
  }
});

/* ------------------------------------------------------------------ *
 * 5. verbose：两个开关都还原完整回包
 * ------------------------------------------------------------------ */

test('verbose:true returns the payload untouched', () => {
  const payload = normalPayload();
  assert.equal(agyCompact(payload, { verbose: true }), payload, 'verbose must return the same reference');
  assert.equal(codexCompact(payload, { verbose: true }), payload);
  assert.deepEqual(agyCompact(payload, { verbose: true }), payload);
});

test(`${'DSH_BRIDGE_VERBOSE_RESPONSE'}=1 restores the full payload`, () => {
  const payload = normalPayload();
  const previous = process.env[AGY_ENV_NAME];
  try {
    for (const raw of ['1', 'true']) {
      process.env[AGY_ENV_NAME] = raw;
      assert.equal(agyIsVerbose(), true, `env=${raw} must enable verbose`);
      assert.deepEqual(agyCompact(payload), payload, `env=${raw} must restore the full payload`);
      assert.deepEqual(codexCompact(payload), payload, `env=${raw} must restore the full payload (codex)`);
    }

    process.env[AGY_ENV_NAME] = '0';
    assert.equal(agyIsVerbose(), false);
    assert.ok(JSON.stringify(agyCompact(payload)).length < JSON.stringify(payload).length);

    delete process.env[AGY_ENV_NAME];
    assert.equal(agyIsVerbose(), false);
  } finally {
    if (previous === undefined) delete process.env[AGY_ENV_NAME];
    else process.env[AGY_ENV_NAME] = previous;
  }
});

/* ------------------------------------------------------------------ *
 * 6. 与宿主侧 S1（dsh-plugin/lib/core/sparse-response.mjs）规则一致
 * ------------------------------------------------------------------ */

test('the clients mirror the host S1 rule set when it is present', async (t) => {
  if (!existsSync(CORE_MODULE)) {
    t.skip('dsh-plugin/lib/core/sparse-response.mjs (S1) is absent from this checkout');
    return;
  }
  const core = await import(pathToFileURL(CORE_MODULE).href);

  const fixtures = [
    normalPayload(),
    {
      ok: true,
      timedOut: true,
      running: true,
      status: 'timeout',
      waitStatus: 'timeout',
      requestedWaitMs: 30_000,
      elapsedMs: 30_001,
      messages: [],
    },
    {
      ok: false,
      code: 'RECURSIVE_CONSULT_DENIED',
      status: 403,
      error: 'denied',
      stderr: '',
      body: { detail: 'nested', notes: [], ask: null, _timing: { ms: 1 } },
      ask: null,
      _timing: { ms: 2 },
    },
    // #2：等人回答的信封：稀疏可以裁掉否定布尔，但绝不能裁掉阻塞语义。
    {
      ok: true,
      status: 'waiting_for_user',
      blockedOnUserQuestion: true,
      running: true,
      timedOut: false,
      replyReceived: false,
      activeToolName: 'ask_user_question',
      warning: { code: 'DSH_WAITING_FOR_USER', message: 'waiting for the human' },
      waitStatus: 'timeout',
      taskStatus: 'waiting_input',
      isNormalTimeout: false,
      ask: null,
      approval: null,
      messages: [],
    },
    { ok: true, stalled: false, results: [{ ok: false, code: 'BAD', notes: [] }, { ok: true, ask: null }] },
  ];
  const modes = [undefined, { verbose: true }, { env: { [AGY_ENV_NAME]: '1' } }, { env: { [AGY_ENV_NAME]: '0' } }];

  assert.equal(core.VERBOSE_RESPONSE_ENV, AGY_ENV_NAME);

  for (const fixture of fixtures) {
    for (const mode of modes) {
      const expected = core.compactResponse(fixture, mode);
      assert.deepEqual(agyCompact(fixture, mode), expected, 'the agy module must mirror the S1 rule set');
      assert.deepEqual(codexCompact(fixture, mode), expected, 'the codex module must mirror the S1 rule set');
    }
  }
});

/* ------------------------------------------------------------------ *
 * 6b. #2：waiting_for_user 经 MCP 稀疏出口后阻塞语义必须存活
 * ------------------------------------------------------------------ */

test('waiting_for_user survives the MCP sparse exit in all three copies', async (t) => {
  if (!existsSync(CORE_MODULE)) {
    t.skip('dsh-plugin/lib/core/sparse-response.mjs (S1) is absent from this checkout');
    return;
  }
  const core = await import(pathToFileURL(CORE_MODULE).href);
  const payload = {
    ok: true,
    status: 'waiting_for_user',
    blockedOnUserQuestion: true,
    running: true,
    timedOut: false,
    replyReceived: false,
    activeToolName: 'ask_user_question',
    warning: { code: 'DSH_WAITING_FOR_USER', message: 'waiting for the human' },
    waitStatus: 'timeout',
    taskStatus: 'waiting_input',
    isNormalTimeout: false,
    ask: null,
    approval: null,
    messages: [],
    traceId: 'trace-1',
  };

  const variants = [
    ['agy', agyCompact],
    ['codex', codexCompact],
    ['core', core.compactResponse],
  ];
  for (const [label, compact] of variants) {
    const sparse = compact(payload);
    assert.equal(sparse.status, 'waiting_for_user', `${label}: status must survive`);
    assert.equal(sparse.blockedOnUserQuestion, true, `${label}: blocked flag must survive`);
    assert.equal(sparse.running, true, `${label}: running must survive`);
    assert.equal(sparse.activeToolName, 'ask_user_question', `${label}: active tool must survive`);
    assert.equal(sparse.warning.code, 'DSH_WAITING_FOR_USER', `${label}: warning code must survive`);
    assert.equal(typeof sparse.warning.message, 'string', `${label}: warning text must survive`);
    assert.equal(sparse.taskStatus, 'waiting_input', `${label}: taskStatus must distinguish the block`);
    assert.equal(sparse.waitStatus, 'timeout', `${label}: the diverging waitStatus is kept`);
    // 默认否定布尔按稀疏政策省略，但绝不能变成 true；verbose 恢复完整信封。
    assert.equal(sparse.timedOut, undefined, `${label}: false noise may be trimmed`);
    assert.equal(sparse.isNormalTimeout, undefined);
    assert.equal('ask' in sparse, false, `${label}: no ask placeholder`);
    assert.equal('askId' in sparse, false, `${label}: no fabricated askId`);

    const full = compact(payload, { verbose: true });
    assert.equal(full.timedOut, false, `${label}: verbose restores timedOut:false`);
    assert.equal(full.replyReceived, false, `${label}: verbose restores replyReceived:false`);
    assert.equal(full.blockedOnUserQuestion, true);
  }
});

/* ------------------------------------------------------------------ *
 * 7. 纯函数：不改入参
 * ------------------------------------------------------------------ */

test('compaction never mutates its input', () => {
  const source = normalPayload();
  const snapshot = JSON.stringify(source);
  deepFreeze(source); // 严格模式下任何写入都会抛错

  const compacted = agyCompact(source);
  assert.equal(JSON.stringify(source), snapshot, 'the input must be byte-identical after compaction');
  assert.notEqual(compacted, source, 'sparse mode must build a new tree');

  const errored = deepFreeze({ ok: false, code: 'X', body: { nested: [1, 2, 3] }, ask: null });
  const compactedError = codexCompact(errored);
  assert.deepEqual(compactedError, { ok: false, code: 'X', body: { nested: [1, 2, 3] } });
  assert.deepEqual(errored.body.nested, [1, 2, 3]);
});
