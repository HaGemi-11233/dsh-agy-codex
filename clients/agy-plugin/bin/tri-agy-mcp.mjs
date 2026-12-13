#!/usr/bin/env node
/**
 * AGY 侧薄客户端 MCP 服务器（tri-agy-mcp）。
 *
 * 定位：本文件只做「协议翻译 + 按域鉴权」，不含任何业务逻辑，也不 import
 * `dsh-plugin/` 内部实现。所有路由、状态与执行都发生在宿主统一桥
 * （`dsh-plugin/lib/core/bridge-server.mjs`）里；本薄客户端可以被整体复制到
 * `~/.gemini/config/plugins/dsh-bridge` 后独立运行。
 *
 * 三域自动路由（契约 §3）：
 *   read    → dsh_context / dsh_wait / dsh_notify / dsh_ask / dsh_approve /
 *             dsh_quote_session / dsh_cli_sessions / tri_status
 *   consult → codex_consult / codex_review / bridge_plan_chunks   （零 DSH LLM 跳数直连）
 *   exec    → dsh_exec / dsh_create_session / dsh_send_message / dsh_cancel_turn
 *
 * 模型永远看不到密钥，也选不了域：域由工具名决定，密钥由发现文件提供。
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { callBridge, readClientDiscovery, waitOptions } from './lib/bridge-client.mjs';
import { startMcpStdioServer } from './lib/mcp-stdio.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** MCP App 资源 URI：面板 HTML 由本插件自带，不依赖宿主静态服务。 */
const APP_URI = 'ui://dsh-bridge/cli-sessions.html';
const APP_HTML_PATH = resolve(__dirname, '..', 'ui', 'cli-sessions.html');

/** 单条工具回包的正文上限，避免把整段大 payload 塞回 AGY 上下文。 */
const MAX_TEXT_CHARS = 12_000;

/* ------------------------------------------------------------------ *
 * 工具表（15 个：8 read + 3 consult + 4 exec）
 * ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: 'tri_status',
    description: 'Bridge status: service/build/staleness, AGY+Codex driver availability, workspaces and counts. Read scope.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dsh_context',
    description: 'Read DSH context. No sessionId: workspace discovery; with sessionId: incremental via sinceSeq.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target DSH session id.' },
        sinceSeq: { type: 'number', description: 'Incremental baseline seq.' },
        limit: { type: 'number', description: 'Max messages (def 8, max 50).' },
        roles: { type: 'array', items: { type: 'string', enum: ['user', 'assistant'] } },
        includeSystem: { type: 'boolean', description: 'Include system noise (def false).' },
        includeSubagents: { type: 'boolean', description: 'Include subagents (def false).' },
        maxTextChars: { type: 'number', description: 'Max chars per message (def 4000).' },
        maxMessageChars: {
          type: 'number',
          description: 'Explicit positive cap on one assistant body (adds truncated/originalChars). Omit for full text.',
        },
        full: { type: 'boolean', description: 'Bypass the incremental cursor dedupe and return the full payload.' },
        compact: { type: 'boolean', description: 'Compact discovery payload (def true without sessionId).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_wait',
    description:
      'Wait for a turn to finish, or collect a late ask_*/apr_* reply. Non-empty targets switch to one shared-deadline batch (max 8, concurrency 4).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session (def bound/latest).' },
        askId: { type: 'string', description: 'Fetch a late ask_* reply.' },
        approvalId: { type: 'string', description: 'Wait for an apr_* decision.' },
        completionMarker: { type: 'string', description: 'Require this exact last line in the final assistant reply.' },
        sinceSeq: { type: 'number', description: 'Baseline seq.' },
        timeoutSec: { type: 'number', description: 'Seconds (0-240, default 120; 0 checks now).' },
        stallTimeoutSec: { type: 'number', description: 'Report stalled after N idle seconds (def 90; 0 off).' },
        messagesMode: { type: 'string', enum: ['final_only', 'all'], description: 'final_only (def) | all.' },
        waitMode: {
          type: 'string',
          enum: ['legacy', 'turn_end'],
          description: 'legacy (def) | turn_end: a running turn only reports a stall once content freezes.',
        },
        compactUnsettled: {
          type: 'boolean',
          description: 'Drop empty answer placeholders while a turn is unsettled (def true).',
        },
        targets: {
          type: 'array',
          description: 'Batch: wait up to 8 sessions inside ONE shared deadline.',
          items: {
            type: 'object',
            properties: {
              chunkId: { type: 'string' },
              sessionId: { type: 'string' },
              completionMarker: { type: 'string' },
              sinceSeq: { type: 'number' },
            },
            required: ['sessionId'],
            additionalProperties: false,
          },
        },
        mode: { type: 'string', enum: ['all'], description: 'Batch mode (only "all").' },
        returnWhen: {
          type: 'string',
          enum: ['all', 'any', 'all_or_urgent'],
          description: 'Batch wake policy: all (def) | any | all_or_urgent (merge completions, wake immediately on stall/error/ask/approval).',
        },
        traceId: { type:'string' },
        runId: { type: 'string', description: 'Chunk run id binding the cursor (opt).' },
        chunkId: { type: 'string', description: 'Chunk id inside runId (opt).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_notify',
    description: 'Non-blocking progress / milestone / artifact notification to DSH.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        message: { type: 'string' },
        kind: { type: 'string', description: 'info | progress | done | error | artifact' },
        sessionId: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_ask',
    description: 'Ask DSH a blocking question; the human answers on the DSH side, reply arrives here or via dsh_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        context: { type: 'string' },
        sessionId: { type: 'string' },
        wait: { type: 'boolean', description: 'Block until answered (def true).' },
        timeoutSec: { type: 'number', description: 'Seconds (1-300, def 240).' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_approve',
    description: 'Request an allow/deny decision from DSH before a sensitive action.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        detail: { type: 'string' },
        risk: { type: 'string', description: 'low | medium | high' },
        sessionId: { type: 'string' },
        wait: { type: 'boolean', description: 'Block until decided (def true).' },
        timeoutSec: { type: 'number', description: 'Seconds (1-300, def 240).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_quote_session',
    description:
      'Read one session by Session ID across DSH / AGY / Codex: pure human-AI dialogue (view="dialogue", optional turn slice) or per-turn tool evidence (view="evidence"). ' +
      'Use provider="auto" unless you know the host; ambiguous ids are refused rather than guessed. ' +
      'Legacy v0.2 calls (sessionId + maxMessages/maxBytes/sinceSeq only) keep returning the DSH transcript lines.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to read (any of the three hosts).' },
        provider: {
          type: 'string',
          enum: ['auto', 'dsh', 'agy', 'codex'],
          description: 'Owning host; "auto" probes every host and refuses ambiguous ids.',
        },
        view: {
          type: 'string',
          enum: ['dialogue', 'evidence', 'legacy'],
          description: 'dialogue = visible input/output; evidence = raw tool log around one turn; legacy = v0.2 DSH quote.',
        },
        fromTurn: { type: 'integer', description: 'First dialogue turn to return (1-based).' },
        toTurn: { type: 'integer', description: 'Last dialogue turn to return (inclusive).' },
        turn: { type: 'integer', description: 'Single turn: a dialogue slice here, the evidence window in view="evidence".' },
        maxChars: { type: 'integer', description: 'Character budget for the returned text (int).' },
        maxMessages: { type: 'number' },
        maxBytes: { type: 'number' },
        sinceSeq: { type: 'number' },
        workspaceRoot: { type: 'string', description: 'Cross-workspace guard (opt).' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cli_sessions',
    title: 'CLI 会话 (DSH)',
    description:
      'Open the CLI Sessions & @[Quote] panel: DSH session feed, AGY/Codex 5h+7d quota bars, live driver status.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session id to pre-select.' },
        query: { type: 'string', description: 'Optional search filter.' },
        limit: { type: 'number', description: 'Max sessions to return (def 40).' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'CLI 会话 (DSH)' },
          { type: 'global', title: 'CLI 会话 (DSH)' },
        ],
      },
    },
  },
  {
    name: 'codex_consult',
    description:
      'Consult Codex directly (zero DSH LLM hops, server-locked read-only). Optional hopDepth is forwarded for the server recursion guard.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question / problem statement.' },
        prompt: { type: 'string', description: 'Alias of question.' },
        sessionKey: { type: 'string', description: 'Reuse a consult session in this workspace.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files Codex may read (read-only).' },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Seconds (def 120).' },
        async: { type: 'boolean', description: 'Launch and return a jobId immediately instead of blocking.' },
        requestId: {
          type: 'string',
          description: 'Idempotency key: same id + same input reuses one async job; a different payload yields 409 IDEMPOTENCY_CONFLICT.',
        },
        threadId: { type: 'string', description: 'Reuse one in-flight consult on this thread (same-thread dedupe).' },
        jobId: { type: 'string', description: 'Poll one async consult job; returns its view without spending a turn.' },
        hopDepth: { type: 'number', description: 'Recursion guard; any non-zero value is refused by the server.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_review',
    description: 'Blind read-only adversarial review by Codex (zero DSH LLM hops).',
    inputSchema: {
      type: 'object',
      properties: {
        requirementText: { type: 'string' },
        diffText: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Seconds (def 180).' },
        async: { type: 'boolean', description: 'Launch the review as a background job and return a jobId immediately.' },
        requestId: { type: 'string', description: 'Idempotency key for the async review job.' },
        jobId: { type: 'string', description: 'Return one async review job view instead of starting a new review.' },
        hopDepth: { type: 'number', description: 'Recursion guard; any non-zero value is refused by the server.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_status',
    description:
      'Report one async Codex consult/review job: the real task status plus waitStatus. A pure handle lookup — it never spends a provider turn.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job id returned by codex_consult / codex_review with async: true.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_wait',
    description:
      'Block up to timeoutMs on one async Codex job. A timeout returns waitStatus="timeout" with the job still running and never cancels it; the budget is reported as requestedWaitMs / effectiveWaitMs / clamped / clampReason.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job id returned by codex_consult / codex_review with async: true.' },
        timeoutMs: { type: 'number', description: 'Blocking budget in milliseconds (default 120000, floored at 1000).' },
        timeoutSec: { type: 'number', description: 'Same budget expressed in seconds.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_cancel',
    description: 'Cancel one async Codex job: abort it, kill only its registered PIDs and release its session/thread lock.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job id returned by codex_consult / codex_review with async: true.' },
        reason: { type: 'string', description: 'Optional cancel reason recorded in meta.json.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_plan_chunks',
    description:
      'Validate a multi-file parallel chunk contract and order the waves. Rejects file-ownership collisions, missing deps and cycles.',
    inputSchema: {
      type: 'object',
      properties: {
        chunks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              chunkId: { type: 'string' },
              ownedFiles: { type: 'array', items: { type: 'string' } },
              readOnlyRefs: { type: 'array', items: { type: 'string' } },
              verifyCmd: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
            },
            required: ['chunkId', 'ownedFiles'],
            additionalProperties: false,
          },
        },
        maxConcurrency: { type: 'number', description: 'Max chunks per wave (def 3).' },
      },
      required: ['chunks'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_exec',
    description:
      'Run a shell command / script on the DSH host (no AGY Stage 2/3 tax). Prefer {file, args, cwd}; judge by exitCode.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Exclusive with file.' },
        file: { type: 'string', description: 'Script path (absolute); exclusive with command.' },
        interpreter: {
          type: 'string',
          enum: ['auto', 'bash', 'pwsh', 'node', 'python', 'cmd'],
          description: 'auto (by extension) | bash | pwsh | node | python | cmd',
        },
        args: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Seconds (1-600, def 120).' },
        maxOutputChars: { type: 'number', description: 'Def 20000.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_create_session',
    description: 'Create (or reuse) a DSH session bound to this AGY conversation; optionally prompt and wait.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Workspace root; auto-registered when new.' },
        workspaceRoot: { type: 'string', description: 'Alternative to cwd.' },
        title: { type: 'string' },
        prompt: { type: 'string' },
        threadOrConvId: { type: 'string', description: 'AGY conversation id to bind (opt).' },
        sessionId: { type: 'string', description: 'Reuse this session id if the scope matches.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_send_message',
    description: 'Send a prompt into a DSH session (steer or queue).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        message: { type: 'string', description: 'Alias of text.' },
        prompt: { type: 'string', description: 'Deprecated alias of text.' },
        sessionId: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'steer', 'queue'] },
        interrupt: { type: 'boolean', description: 'Cancel the running turn first (def false).' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cancel_turn',
    description: 'Cancel/abort the currently running DSH turn for a session (idempotent when idle).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session (def bound/latest).' },
        reason: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
];

/**
 * 工具 → 路由表。`scope` 决定注入哪把密钥，是唯一的事实来源。
 * dsh_wait 因为要在 wait / wait-batch 之间二选一，单独分支处理。
 */
const ROUTES = Object.freeze({
  tri_status: { scope: 'read', method: 'GET', path: '/bridge/status' },
  dsh_context: { scope: 'read', method: 'POST', path: '/bridge/context' },
  dsh_notify: { scope: 'read', method: 'POST', path: '/bridge/notify' },
  dsh_ask: { scope: 'read', method: 'POST', path: '/bridge/ask' },
  dsh_approve: { scope: 'read', method: 'POST', path: '/bridge/approve' },
  dsh_quote_session: { scope: 'read', method: 'POST', path: '/bridge/quote' },
  dsh_cli_sessions: { scope: 'read', method: 'POST', path: '/bridge/cli-sessions' },
  codex_consult: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/consult' },
  codex_review: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/review' },
  codex_status: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/status' },
  codex_wait: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/wait' },
  codex_cancel: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/cancel' },
  bridge_plan_chunks: { scope: 'consult', method: 'POST', path: '/bridge/plan-chunks' },
  dsh_exec: { scope: 'exec', method: 'POST', path: '/bridge/exec' },
  dsh_create_session: { scope: 'exec', method: 'POST', path: '/bridge/session/create' },
  dsh_send_message: { scope: 'exec', method: 'POST', path: '/bridge/session/send' },
  dsh_cancel_turn: { scope: 'exec', method: 'POST', path: '/bridge/session/cancel' },
});

/* ------------------------------------------------------------------ *
 * 结果整形
 * ------------------------------------------------------------------ */

/** 正文限长：结构化 payload 原样返回，文本版只做摘要展示。 */
function renderText(payload) {
  let text;
  try {
    text = JSON.stringify(payload, null, 2);
  } catch {
    text = String(payload);
  }
  if (text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n…（正文已截断，完整数据见 structuredContent）`;
}

/** 成功回包：structuredContent 保留完整 JSON，content 给模型一行可读正文。 */
function okResult(payload, text) {
  return {
    content: [{ type: 'text', text: typeof text === 'string' ? text : renderText(payload) }],
    structuredContent: payload && typeof payload === 'object' ? payload : { value: payload },
  };
}

/**
 * 失败回包：4xx/5xx 的结构化 body 必须一并带出（code/status/body），
 * 否则模型只能看到「Tool error: ...」而无法判断是越权、缺票还是路由缺失。
 */
function failResult({ tool, code, status, error, body }) {
  const label = code || (status ? `HTTP_${status}` : 'BRIDGE_ERROR');
  return {
    content: [
      {
        type: 'text',
        text: `❌ ${tool} → ${label}${status ? ` (HTTP ${status})` : ''}: ${error || 'request failed'}`,
      },
    ],
    structuredContent: {
      ok: false,
      tool,
      status: status ?? null,
      code: label,
      error: error || 'request failed',
      ...(body !== undefined ? { body } : {}),
    },
    isError: true,
  };
}

/* ------------------------------------------------------------------ *
 * 工具分发
 * ------------------------------------------------------------------ */


/** 提问/审批：wait:false 只等投递，否则按 timeoutSec 放大。 */
function askTimeoutMs(payload) {
  if (payload.wait === false) return 15_000;
  const raw = Number(payload.timeoutSec);
  const seconds = Number.isFinite(raw) ? Math.min(300, Math.max(1, raw)) : 240;
  return Math.min(315_000, seconds * 1000 + 10_000);
}

async function dispatchTool(toolName, args) {
  const payload = args && typeof args === 'object' ? { ...args } : {};

  if (toolName === 'dsh_wait') {
    const targets = Array.isArray(payload.targets)
      ? payload.targets.filter((target) => target && typeof target === 'object' && !Array.isArray(target))
      : [];
    const isBatch = targets.length > 0;
    const body = isBatch
      ? { ...payload, targets, mode: typeof payload.mode === 'string' && payload.mode.trim() ? payload.mode : 'all' }
      : { ...payload, messagesMode: payload.messagesMode || 'final_only' };
    const wait = waitOptions(body);
    const result = await callBridge(isBatch ? '/bridge/wait-batch' : '/bridge/wait', {
      scope: 'read',
      method: 'POST',
      body: wait.payload,
      timeoutMs: wait.httpMs,
    });
    return okResult({ ...result, _route: isBatch ? '/bridge/wait-batch' : '/bridge/wait' });
  }

  const route = ROUTES[toolName];
  if (!route) {
    return failResult({ tool: toolName, code: 'UNKNOWN_ROUTE', error: `no route is mapped for tool ${toolName}` });
  }

  // `/bridge/peer/codex/wait` blocks server-side, so the HTTP budget must outlive
  // the request instead of using the fixed short default.
  if (toolName === 'codex_wait') {
    const requested = Number(payload.timeoutMs);
    const waitMs =
      Number.isFinite(requested) && requested >= 0 ? Math.min(600_000, Math.floor(requested)) : 120_000;
    const result = await callBridge(route.path, {
      scope: route.scope,
      method: route.method,
      body: { ...payload, timeoutMs: waitMs },
      timeoutMs: Math.min(615_000, Math.max(waitMs + 20_000, 20_000)),
    });
    return okResult({ ...result, _route: route.path, _scope: route.scope });
  }

  // GET 路由不能带 body；其余一律 JSON body。
  if (toolName === 'codex_consult' || toolName === 'codex_review') {
    const fallback = toolName === 'codex_consult' ? 120 : 180;
    payload.timeoutSec = Number.isFinite(payload.timeoutSec) && payload.timeoutSec > 0
      ? Math.ceil(Math.min(600, payload.timeoutSec)) : fallback;
  }
  const timeoutMs =
    toolName === 'dsh_exec'
      ? Math.min(615_000, Math.max(1, Math.min(600, Number(payload.timeoutSec) || 120)) * 1000 + 15_000)
      : toolName === 'dsh_ask' || toolName === 'dsh_approve'
        ? askTimeoutMs(payload)
        : toolName === 'codex_consult' || toolName === 'codex_review'
          ? payload.timeoutSec * 1000 + 15_000
          : toolName === 'tri_status' || toolName === 'dsh_quote_session'
            ? 10_000
            : 25_000;

  const result = await callBridge(route.path, {
    scope: route.scope,
    method: route.method,
    body: route.method === 'GET' ? undefined : payload,
    timeoutMs,
  });
  return okResult({ ...result, _route: route.path, _scope: route.scope });
}

/** 把抛出的桥错误转成结构化失败回包。 */
function toFailure(toolName, error) {
  return failResult({
    tool: toolName,
    code: error?.code,
    status: error?.status,
    error: error?.message || String(error),
    body: error?.body,
  });
}

/* ------------------------------------------------------------------ *
 * 面板资源
 * ------------------------------------------------------------------ */

function readAppHtml() {
  const target = process.env.DSH_CLI_APP_HTML || APP_HTML_PATH;
  return readFileSync(target, 'utf8');
}

/* ------------------------------------------------------------------ *
 * 启动
 * ------------------------------------------------------------------ */

startMcpStdioServer({
  name: 'dsh-bridge-tri-agy-mcp',
  version: '0.3.0',
  tools: TOOLS,
  async listResources() {
    const discovery = readClientDiscovery();
    const resources = [
      {
        uri: APP_URI,
        name: 'CLI 会话 (DSH)',
        description: 'DSH 会话流 + AGY/Codex 双 5h-7d 配额水位 + @[Quote] 引用面板',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { prefersBorder: false, csp: { connectDomains: [] } } },
      },
    ];
    // 桥离线时资源列表仍然可用：面板自带离线骨架，不因 401 而不显示。
    resources[0]._meta = {
      ...resources[0]._meta,
      'dsh-bridge/offline': !discovery.ok,
      ...(discovery.ok ? {} : { 'dsh-bridge/offlineCode': discovery.code }),
    };
    return resources;
  },
  async onReadResource(uri) {
    if (uri !== APP_URI) return null;
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: readAppHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  },
  async onToolCall(toolName, args) {
    try {
      return await dispatchTool(toolName, args);
    } catch (error) {
      // cli-sessions 路由可能尚未在宿主侧挂载（分级落地）：此时明确降级为
      // 「面板可开、数据不可用」，而不是把 404 伪装成成功。
      if (toolName === 'dsh_cli_sessions' && (error?.status === 404 || error?.code === 'NOT_FOUND')) {
        return {
          content: [
            {
              type: 'text',
              text: `⚠️ 面板已就绪，但宿主尚未挂载 /bridge/cli-sessions（HTTP 404）。请通过 MCP App 资源打开 ${APP_URI}，或等待宿主侧路由上线。`,
            },
          ],
          structuredContent: {
            ok: false,
            degraded: true,
            code: 'CLI_SESSIONS_ROUTE_UNAVAILABLE',
            status: 404,
            route: '/bridge/cli-sessions',
            appResourceUri: APP_URI,
            hint: 'the panel HTML itself is served locally by resources/read; only the live feed needs the host route',
          },
        };
      }
      return toFailure(toolName, error);
    }
  },
});
