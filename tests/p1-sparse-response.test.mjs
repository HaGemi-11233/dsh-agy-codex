/**
 * P1 插队任务验收测试：六向回传默认稀疏模式（Chunk S1）。
 *
 * 覆盖：
 *   1. `dsh_wait` 正常完成态：否定布尔值 / `_timing` / `traceId` / 冗余状态 /
 *      零值计数 / `ask: null` / `messages[].meta` 全部省略，业务字段保留。
 *   2. 运行中超时态：`timedOut: true`、`running: true`、`phase`、`streamedChars`
 *      与预算字段全部保留（`true` 有意义，只有 `false` 才是噪声）。
 *   3. 错误态：保守裁剪，排障字段（`code` / `error` / `stderr` / `stdout` /
 *      `body` / `reason` / `candidates` / `exitCode` …）一律保留。
 *   4. `verbose: true` 与 `DSH_BRIDGE_VERBOSE_RESPONSE=1` 原样还原完整回包。
 *   5. 纯函数：输入对象不被原地修改（含深冻结输入）。
 *   6. `dsh-tools.mjs` 的 `execute()` 默认稀疏输出、`verbose: true` 还原，
 *      且 `handler()` 原样返回原始结果对象（旧单测契约不变）。
 *
 * 只使用 Node 内置模块，零外部依赖，不写任何临时文件。
 *
 * 运行方式（宿主主控统一执行）：
 *   node --test --test-isolation=none tests/p1-sparse-response.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  VERBOSE_RESPONSE_ENV,
  compactResponse,
  isVerboseResponse,
} from '../dsh-plugin/lib/core/sparse-response.mjs';
import {
  TOOL_NAMES,
  registerUnifiedDshTools,
} from '../dsh-plugin/lib/tools/dsh-tools.mjs';

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

/** @returns {Record<string, any>} */
function waitCompletedPayload() {
  return {
    // ---- 保留：业务主体 ------------------------------------------------
    ok: true,
    provider: 'agy',
    sessionId: 'sess-1',
    status: 'completed',
    phase: 'done',
    streamedChars: 1234,
    nextSeq: 12,
    lastSeq: 11,
    messageCount: 3,
    total: 3,
    exitCode: 0,
    stdout: '',
    // 语义为 true 的布尔值必须保留
    accepted: true,
    duplicate: false,
    // ---- 省略：否定布尔值 ----------------------------------------------
    stalled: false,
    timedOut: false,
    degraded: false,
    reused: false,
    clamped: false,
    truncated: false,
    compacted: false,
    isNormalTimeout: false,
    queued: false,
    running: false,
    replyReceived: false,
    promptSent: false,
    // ---- 省略：零值计数 ------------------------------------------------
    pendingApprovalsCount: 0,
    pendingAsksCount: 0,
    omittedIntermediateCount: 0,
    omittedCount: 0,
    // ---- 省略：null / 空串 / 空数组噪声 --------------------------------
    ask: null,
    approval: null,
    activeToolName: null,
    error: null,
    reason: null,
    clampReason: null,
    wakeReason: '',
    code: '',
    workspaceId: '',
    threadOrConvId: '',
    taskId: '',
    notes: [],
    promptNotes: [],
    warnings: [],
    errors: [],
    stderr: '',
    // ---- 省略：内部诊断 / 路由 -----------------------------------------
    _timing: { totalMs: 812 },
    _route: 'bridge',
    _scope: 'workspace',
    traceId: 'trace-1',
    sinceSeqUsed: 12,
    sinceSeqSource: 'cursor',
    messagesMode: 'delta',
    roles: ['assistant'],
    hostMethod: 'wait',
    promptTransport: 'stdin',
    transport: 'stdio',
    method: 'wait',
    source: 'bridge',
    waitMode: 'long',
    // ---- 省略：冗余状态去重（status === 'completed'）-------------------
    waitStatus: 'completed',
    taskStatus: 'completed',
    // ---- 省略：预算/耗时冗余 -------------------------------------------
    requestedWaitMs: 60000,
    effectiveWaitMs: 30000,
    stallTimeoutMs: 120000,
    timeoutMs: 60000,
    maxConcurrency: 3,
    elapsedMs: 812,
    // ---- 保留：消息正文（meta 被瘦身）----------------------------------
    messages: [
      { role: 'assistant', text: 'hello', seq: 12, meta: { source: 'bridge', final: true } },
      { role: 'user', text: 'hi', seq: 11, meta: { source: 'host', final: true } },
    ],
    // ---- 递归：嵌套 result 与 session ----------------------------------
    results: [
      {
        ok: true,
        status: 'completed',
        taskId: 'task-42',
        nextSeq: 12,
        stalled: false,
        waitStatus: 'completed',
        traceId: 'trace-nested',
        messages: [{ role: 'assistant', text: 'nested', meta: { source: 'bridge', final: true } }],
      },
    ],
    session: {
      id: 'sess-1',
      status: 'completed',
      waitStatus: 'completed',
      threadOrConvId: '',
      _timing: { totalMs: 1 },
    },
  };
}

/** 运行中 / 超时态：决策字段必须全部保留。 @returns {Record<string, any>} */
function waitRunningPayload() {
  return {
    ok: true,
    sessionId: 'sess-2',
    status: 'timeout',
    waitStatus: 'timeout',
    taskStatus: 'running',
    timedOut: true,
    running: true,
    clamped: true,
    stalled: false,
    degraded: false,
    phase: 'streaming',
    streamedChars: 42,
    requestedWaitMs: 30000,
    effectiveWaitMs: 30000,
    stallTimeoutMs: 30000,
    timeoutMs: 30000,
    maxConcurrency: 3,
    wakeReason: 'clamped',
    elapsedMs: 30000,
    pendingApprovalsCount: 0,
    ask: null,
    requestId: 'req-1',
  };
}

/** 错误态：排障字段一律保留，只丢明显 null 噪声与 `_timing`。 */
function failurePayload() {
  return {
    ok: false,
    code: 'TASK_NOT_FOUND',
    error: 'no task with id task-x',
    status: 'error',
    exitCode: 2,
    stderr: 'fatal: boom',
    stdout: 'partial output',
    body: '{"error":"boom"}',
    reason: 'missing task',
    candidates: [{ id: 'task-x' }, { id: 'task-y' }],
    taskId: '',
    traceId: 'trace-err',
    elapsedMs: 9,
    ask: null,
    approval: null,
    activeToolName: null,
    _timing: { totalMs: 9 },
  };
}

/** @param {unknown} value */
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/**
 * 在受控环境变量下执行，结束后恢复（即使断言失败）。
 *
 * @param {string|undefined} value
 * @param {() => unknown} run
 */
async function withVerboseEnv(value, run) {
  const saved = process.env[VERBOSE_RESPONSE_ENV];
  try {
    if (value === undefined) delete process.env[VERBOSE_RESPONSE_ENV];
    else process.env[VERBOSE_RESPONSE_ENV] = value;
    return await run();
  } finally {
    if (saved === undefined) delete process.env[VERBOSE_RESPONSE_ENV];
    else process.env[VERBOSE_RESPONSE_ENV] = saved;
  }
}

/**
 * 以 p2a 相同的方式挂载工具：假 ctx.tools.register 收集 definition。
 *
 * @param {object} [deps]
 */
async function mountTools(deps = {}) {
  /** @type {any[]} */
  const registered = [];
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return { ok: true, name: definition && definition.name };
      },
    },
  };
  const handle = await registerUnifiedDshTools(ctx, deps);
  return { registered, handle };
}

/** @param {any[]} registered @param {string} name */
function pick(registered, name) {
  const definition = registered.find((item) => item.name === name);
  assert.ok(definition, `${name} 必须被挂载`);
  return definition;
}

/* ------------------------------------------------------------------ *
 * 1. 开关与常量
 * ------------------------------------------------------------------ */

describe('稀疏开关契约', () => {
  test('VERBOSE_RESPONSE_ENV 与冻结环境变量名一致', () => {
    assert.equal(VERBOSE_RESPONSE_ENV, 'DSH_BRIDGE_VERBOSE_RESPONSE');
  });

  test('默认开启稀疏模式：无 verbose、无环境变量', async () => {
    await withVerboseEnv(undefined, () => {
      assert.equal(isVerboseResponse(), false);
      assert.equal(isVerboseResponse({}), false);
      assert.equal(isVerboseResponse({ verbose: false }), false);
    });
  });

  test('options.verbose === true 关闭稀疏', () => {
    assert.equal(isVerboseResponse({ verbose: true }), true);
    assert.equal(compactResponse({ ok: true, traceId: 't' }, { verbose: true }).traceId, 't');
  });

  test('环境变量 1 / true 关闭稀疏，0 不关闭', async () => {
    await withVerboseEnv('1', () => assert.equal(isVerboseResponse(), true));
    await withVerboseEnv('true', () => assert.equal(isVerboseResponse(), true));
    await withVerboseEnv('0', () => assert.equal(isVerboseResponse(), false));
  });
});

/* ------------------------------------------------------------------ *
 * 2. 正常完成态：极简回包
 * ------------------------------------------------------------------ */

describe('dsh_wait 正常完成态：极简输出', () => {
  test('否定布尔值 / 诊断字段 / 冗余状态 / 零计数 / null / meta 全部省略', () => {
    const sparse = compactResponse(waitCompletedPayload());

    // —— 必须省略 ——
    for (const key of [
      'stalled',
      'timedOut',
      'degraded',
      'reused',
      'clamped',
      'truncated',
      'compacted',
      'isNormalTimeout',
      'queued',
      'running',
      'replyReceived',
      'promptSent',
      'duplicate',
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 应被省略`);
    }
    for (const key of ['_timing', '_route', '_scope', 'traceId', 'sinceSeqUsed', 'sinceSeqSource', 'messagesMode', 'roles', 'hostMethod', 'promptTransport', 'transport', 'method', 'source', 'waitMode']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 应被省略`);
    }
    for (const key of ['pendingApprovalsCount', 'pendingAsksCount', 'omittedIntermediateCount', 'omittedCount']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 应被省略`);
    }
    for (const key of ['ask', 'approval', 'activeToolName', 'error', 'reason', 'clampReason', 'wakeReason']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 应被省略`);
    }
    for (const key of ['code', 'workspaceId', 'threadOrConvId', 'taskId', 'stderr']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 为空串应被省略`);
    }
    for (const key of ['notes', 'promptNotes', 'warnings', 'errors']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 为空数组应被省略`);
    }
    for (const key of ['requestedWaitMs', 'effectiveWaitMs', 'stallTimeoutMs', 'timeoutMs', 'maxConcurrency', 'elapsedMs']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sparse, key), false, `${key} 在未 clamp/未超时时应被省略`);
    }
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'waitStatus'), false, 'waitStatus 与 status 相同时应省略');
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'taskStatus'), false, 'status=completed 时 taskStatus 应省略');

    // —— 必须保留 ——
    assert.equal(sparse.ok, true);
    assert.equal(sparse.status, 'completed');
    assert.equal(sparse.sessionId, 'sess-1');
    assert.equal(sparse.nextSeq, 12, 'nextSeq 是业务字段，必须保留');
    assert.equal(sparse.lastSeq, 11);
    assert.equal(sparse.messageCount, 3);
    assert.equal(sparse.total, 3);
    assert.equal(sparse.exitCode, 0, 'exitCode 是业务数值，即使是 0 也必须保留');
    assert.equal(sparse.stdout, '', '只有空 stderr 被省略，stdout 保留');
    assert.equal(sparse.phase, 'done');
    assert.equal(sparse.streamedChars, 1234);
    assert.equal(sparse.accepted, true, 'true 布尔值有信息量，必须保留');

    // —— messages[] 瘦身 ——
    assert.ok(Array.isArray(sparse.messages));
    assert.equal(sparse.messages.length, 2);
    assert.equal(sparse.messages[0].text, 'hello');
    assert.equal(sparse.messages[0].seq, 12);
    for (const message of sparse.messages) {
      assert.equal(Object.prototype.hasOwnProperty.call(message, 'meta'), false, '常规 meta 应被省略');
    }

    // —— 递归：results[] / session ——
    assert.ok(Array.isArray(sparse.results));
    const nested = sparse.results[0];
    assert.equal(nested.ok, true);
    assert.equal(nested.status, 'completed');
    assert.equal(nested.taskId, 'task-42', '非空 taskId 保留');
    assert.equal(nested.nextSeq, 12);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, 'stalled'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, 'waitStatus'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, 'traceId'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nested.messages[0], 'meta'), false);

    assert.equal(sparse.session.id, 'sess-1');
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.session, '_timing'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.session, 'waitStatus'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.session, 'threadOrConvId'), false);
  });

  test('ok 永不省略', () => {
    assert.equal(compactResponse({ ok: true }).ok, true);
    assert.equal(compactResponse({ ok: false }).ok, false);
  });
});

/* ------------------------------------------------------------------ *
 * 3. 运行中 / 超时态：决策字段保留
 * ------------------------------------------------------------------ */

describe('运行中超时态：保留决策字段', () => {
  test('timedOut/running/phase/streamedChars 与预算字段全部保留', () => {
    const sparse = compactResponse(waitRunningPayload());

    assert.equal(sparse.ok, true);
    assert.equal(sparse.status, 'timeout');
    assert.equal(sparse.timedOut, true, 'timedOut: true 必须保留');
    assert.equal(sparse.running, true, 'running: true 必须保留');
    assert.equal(sparse.clamped, true);
    assert.equal(sparse.phase, 'streaming');
    assert.equal(sparse.streamedChars, 42);
    assert.equal(sparse.sessionId, 'sess-2');
    assert.equal(sparse.requestId, 'req-1');

    // 超时/裁剪时预算字段是排障依据，必须保留。
    assert.equal(sparse.requestedWaitMs, 30000);
    assert.equal(sparse.effectiveWaitMs, 30000);
    assert.equal(sparse.stallTimeoutMs, 30000);
    assert.equal(sparse.timeoutMs, 30000);
    assert.equal(sparse.maxConcurrency, 3);
    assert.equal(sparse.wakeReason, 'clamped');
    assert.equal(sparse.elapsedMs, 30000);

    // 真正的噪声仍然省略。
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'stalled'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'degraded'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'pendingApprovalsCount'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'ask'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'waitStatus'), false, 'waitStatus === status');
    assert.equal(sparse.taskStatus, 'running', 'taskStatus 与 status 分歧，必须保留');
  });
});

/* ------------------------------------------------------------------ *
 * 3b. 正常态新增折叠规则
 * ------------------------------------------------------------------ */

describe('回执瘦身：正常姿态新规则', () => {
  test('异步 peer job 折叠嵌套 job 镜像', () => {
    const payload = {
      ok: true,
      async: true,
      provider: 'codex',
      action: 'consult',
      jobId: 'job-1',
      requestId: 'req-1',
      taskStatus: 'running',
      job: { jobId: 'job-1', status: 'running' },
    };
    const sparse = compactResponse(payload);
    assert.equal('job' in sparse, false);
    assert.equal(sparse.async, true);
    assert.equal(sparse.jobId, 'job-1');
    assert.equal(sparse.taskStatus, 'running');
    assert.equal(compactResponse(payload, { verbose: true }), payload);
  });

  test('isNormalTimeout 为 true 时不保留预算字段', () => {
    const sparse = compactResponse({
      ok: true,
      timedOut: true,
      isNormalTimeout: true,
      requestedWaitMs: 30_000,
      effectiveWaitMs: 30_000,
      elapsedMs: 30_002,
    });
    assert.equal(sparse.timedOut, true);
    assert.equal(sparse.isNormalTimeout, true);
    assert.equal('requestedWaitMs' in sparse, false);
    assert.equal('effectiveWaitMs' in sparse, false);
    assert.equal('elapsedMs' in sparse, false);

    const displaced = compactResponse({ ok: true, timedOut: true, requestedWaitMs: 10_000, elapsedMs: 10_001 });
    assert.equal(displaced.requestedWaitMs, 10_000);
    assert.equal(displaced.elapsedMs, 10_001);
  });

  test('wait-batch 折叠顶层重复元数据，但钩子续等回包保留 observability', () => {
    const payload = {
      ok: true,
      results: [{ sessionId: 's1', ok: true }],
      targetCursors: [{ sessionId: 's1', nextSeq: 2 }],
      observability: { waitId: 'wrc_1', hookContinued: true },
    };
    const sparse = compactResponse(payload);
    assert.equal('targetCursors' in sparse, false);
    assert.equal('observability' in sparse, false);
    assert.equal(sparse.results.length, 1);

    const hook = compactResponse({ ...payload, hookContinued: true });
    assert.equal('targetCursors' in hook, false);
    assert.equal(hook.observability.waitId, 'wrc_1');

    const stopped = compactResponse({ ...payload, _hookContinue: { stoppedReason: 'cache_deadline' } });
    assert.equal(stopped.observability.waitId, 'wrc_1');

    assert.equal(compactResponse(payload, { verbose: true }), payload);
  });

  test('liveTextPreview 与 messages[].text 重复时折叠', () => {
    const equal = compactResponse({
      ok: true,
      liveTextPreview: 'hello world',
      messages: [{ role: 'assistant', text: 'hello world' }],
    });
    assert.equal('liveTextPreview' in equal, false);

    const contained = compactResponse({
      ok: true,
      liveTextPreview: 'hello',
      messages: [{ role: 'assistant', text: 'say hello world' }],
    });
    assert.equal('liveTextPreview' in contained, false);

    const distinct = compactResponse({
      ok: true,
      liveTextPreview: 'other',
      messages: [{ role: 'assistant', text: 'hello world' }],
    });
    assert.equal(distinct.liveTextPreview, 'other');

    const payload = {
      ok: true,
      liveTextPreview: 'hello world',
      messages: [{ role: 'assistant', text: 'hello world' }],
    };
    assert.equal(compactResponse(payload, { verbose: true }), payload);
  });
});

/* ------------------------------------------------------------------ *
 * 4. 错误态：保守裁剪
 * ------------------------------------------------------------------ */

describe('错误态：保守裁剪', () => {
  test('排障字段一律保留，只省略 null 噪声与 _timing', () => {
    const sparse = compactResponse(failurePayload());

    assert.equal(sparse.ok, false);
    assert.equal(sparse.code, 'TASK_NOT_FOUND');
    assert.equal(sparse.error, 'no task with id task-x');
    assert.equal(sparse.status, 'error');
    assert.equal(sparse.exitCode, 2);
    assert.equal(sparse.stderr, 'fatal: boom');
    assert.equal(sparse.stdout, 'partial output');
    assert.equal(sparse.body, '{"error":"boom"}');
    assert.equal(sparse.reason, 'missing task');
    assert.deepEqual(sparse.candidates, [{ id: 'task-x' }, { id: 'task-y' }]);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'taskId'), false, '错误态省略空串 taskId');
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'traceId'), false, '错误态省略内部诊断 traceId');
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'elapsedMs'), false, '未超时错误态省略预算字段 elapsedMs');

    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'ask'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'approval'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'activeToolName'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, '_timing'), false);
  });

  test('错误态不因嵌套而丢失排障字段', () => {
    const sparse = compactResponse({
      ok: false,
      code: 'WAIT_FAILED',
      results: [{ ok: false, error: 'inner', stderr: 'inner stderr', ask: null, _timing: { ms: 1 } }],
    });
    assert.equal(sparse.results[0].ok, false);
    assert.equal(sparse.results[0].error, 'inner');
    assert.equal(sparse.results[0].stderr, 'inner stderr');
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.results[0], 'ask'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.results[0], '_timing'), false);
  });
});

/* ------------------------------------------------------------------ *
 * 5. verbose 还原完整回包
 * ------------------------------------------------------------------ */

describe('verbose 还原完整回包', () => {
  test('options.verbose === true 原样返回同一引用', () => {
    const payload = waitCompletedPayload();
    const restored = compactResponse(payload, { verbose: true });
    assert.equal(restored, payload);
    assert.equal(restored.traceId, 'trace-1');
    assert.equal(restored.waitStatus, 'completed');
    assert.equal(restored.messages[0].meta.source, 'bridge');
    assert.equal(restored.pendingApprovalsCount, 0);
  });

  test('DSH_BRIDGE_VERBOSE_RESPONSE=1 原样返回完整载荷', async () => {
    const payload = waitCompletedPayload();
    await withVerboseEnv('1', () => {
      assert.equal(compactResponse(payload), payload);
      assert.equal(compactResponse(payload).stalled, false);
    });
    await withVerboseEnv('true', () => {
      assert.equal(compactResponse(payload), payload);
    });
  });
});

/* ------------------------------------------------------------------ *
 * 6. 纯函数：不修改输入
 * ------------------------------------------------------------------ */

describe('纯函数', () => {
  test('不原地修改输入对象', () => {
    const payload = waitCompletedPayload();
    const before = structuredClone(payload);
    const sparse = compactResponse(payload);

    assert.notEqual(sparse, payload, '稀疏结果必须是新对象');
    assert.deepEqual(payload, before, '输入对象不得被修改');
    assert.equal(payload.stalled, false);
    assert.equal(payload._timing.totalMs, 812);
    assert.equal(payload.messages[0].meta.source, 'bridge');
    assert.equal(payload.waitStatus, 'completed');
    assert.ok(Array.isArray(payload.notes));
  });

  test('深冻结输入不会抛错', () => {
    const frozen = deepFreeze(waitCompletedPayload());
    assert.doesNotThrow(() => compactResponse(frozen));
    const sparse = compactResponse(frozen);
    assert.equal(sparse.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse, 'stalled'), false);
  });

  test('原始值与数组按原样（新）返回', () => {
    assert.equal(compactResponse(42), 42);
    assert.equal(compactResponse('text'), 'text');
    assert.equal(compactResponse(null), null);
    const list = compactResponse([{ ok: true, stalled: false }]);
    assert.deepEqual(list, [{ ok: true }]);
  });
});

/* ------------------------------------------------------------------ *
 * 7. dsh-tools.mjs execute() 出口
 * ------------------------------------------------------------------ */

describe('dsh-tools execute() 出口', () => {
  const chunks = [
    { chunkId: 'solo', ownedFiles: ['solo.mjs'], readOnlyRefs: [], verifyCmd: 'node --check solo.mjs' },
  ];

  test('默认稀疏输出：省略空 code / 空 errors / maxConcurrency，text 为紧凑 JSON', async () => {
    const { registered } = await mountTools();
    const tool = pick(registered, TOOL_NAMES.planChunks);

    const sparse = await tool.execute({ chunks });
    assert.equal(sparse.data.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.data, 'code'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.data, 'errors'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.data, 'warnings'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.data, 'maxConcurrency'), false);
    assert.ok(Array.isArray(sparse.data.waves));

    assert.equal(typeof sparse.text, 'string');
    assert.equal(sparse.text, JSON.stringify(sparse.data), 'text 必须是无缩进的紧凑 JSON');
    assert.equal(sparse.text.includes('\n'), false);
  });

  test('verbose: true 还原完整回包（text 回到旧版缩进渲染）', async () => {
    const { registered } = await mountTools();
    const tool = pick(registered, TOOL_NAMES.planChunks);

    const raw = await tool.handler({ chunks });
    assert.equal(raw.code, '');
    assert.deepEqual(raw.errors, []);
    assert.deepEqual(raw.warnings, []);
    assert.equal(typeof raw.maxConcurrency, 'number');

    const full = await tool.execute({ chunks, verbose: true });
    assert.deepEqual(full.data, raw);
    assert.equal(full.text, JSON.stringify(raw, null, 2));
  });

  test('DSH_BRIDGE_VERBOSE_RESPONSE=1 时 execute() 也还原完整回包', async () => {
    const { registered } = await mountTools();
    const tool = pick(registered, TOOL_NAMES.planChunks);
    const raw = await tool.handler({ chunks });

    await withVerboseEnv('1', async () => {
      const viaEnv = await tool.execute({ chunks });
      assert.deepEqual(viaEnv.data, raw);
      assert.equal(viaEnv.text, JSON.stringify(raw, null, 2));
    });
  });

  test('verbose 不会传给 handler；handler 契约原样保留', async () => {
    const codexDriver = {
      async probe() {
        return { available: true, provider: 'codex' };
      },
      async run() {
        throw new Error('driver must not be reached without a prompt');
      },
      async runTurn() {
        throw new Error('driver must not be reached without a prompt');
      },
    };
    const { registered } = await mountTools({ codexDriver });
    const codexRun = pick(registered, TOOL_NAMES.codexRun);

    // execute(): verbose 被剥离，所以走到 PROMPT_REQUIRED 而不是 UNEXPECTED_PARAMETER。
    const viaExecute = await codexRun.execute({ verbose: true });
    assert.equal(viaExecute.data.ok, false);
    assert.equal(viaExecute.data.code, 'PROMPT_REQUIRED');
    assert.equal(viaExecute.data.error, 'prompt is required');

    // handler(): 完全未变，仍按旧契约拒绝未知参数。
    const viaHandler = await codexRun.handler({ verbose: true });
    assert.equal(viaHandler.ok, false);
    assert.equal(viaHandler.code, 'UNEXPECTED_PARAMETER');
  });

  test('每个已挂载工具的 execute() 仍返回 { text: string, data: object }', async () => {
    const codexDriver = {
      async probe() {
        return { available: true, provider: 'codex' };
      },
    };
    const { registered } = await mountTools({ codexDriver });
    assert.ok(registered.length > 0);

    for (const definition of registered) {
      const result = await definition.execute({});
      assert.equal(typeof result.text, 'string', `${definition.name} 必须返回 text`);
      assert.equal(
        result.data !== null && typeof result.data === 'object',
        true,
        `${definition.name} 必须返回对象 data`,
      );
    }
  });
});
