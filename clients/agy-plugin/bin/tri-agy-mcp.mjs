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
 *             dsh_quote_session / dsh_cli_sessions / dsh_dialogue_library / tri_status
 *   consult → codex_consult / codex_review / bridge_plan_chunks   （零 DSH LLM 跳数直连）
 *   exec    → dsh_exec / dsh_create_session / dsh_dispatch_chunks / dsh_send_message /
 *             dsh_cancel_turn / dsh_dialogue_sync / dsh_settings / dsh_session_manage /
 *             dsh_handoff_draft
 *
 * 模型永远看不到密钥，也选不了域：域由工具名决定，密钥由发现文件提供。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  callBridge as callBridgeRaw,
  readClientDiscovery,
  resolveCallerSessionId,
  waitOptions,
} from './lib/bridge-client.mjs';
import { startMcpStdioServer } from './lib/mcp-stdio.mjs';
import { compactResponse, isVerboseResponse } from './lib/sparse-response.mjs';
import { getMcpAnnotations } from './lib/tool-catalog.mjs';
import { CALLER_TICKET_FIELD } from './lib/caller-ticket.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** MCP App 资源 URI：面板 HTML 由本插件自带，不依赖宿主静态服务。 */
const APP_URI = 'ui://dsh-bridge/cli-sessions.html';
const APP_HTML_PATH = resolve(__dirname, '..', 'ui', 'cli-sessions.html');

/** Read the thin client version from its shipped plugin.json manifest. */
function readClientVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
    const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
    if (version) return version;
  } catch {
    /* fall through to the neutral default */
  }
  return '0.0.0';
}
const CLIENT_VERSION = readClientVersion();

/**
 * 本 MCP 进程生命周期内稳定的 caller session id：宿主 env 优先，缺失时在
 * 启动阶段生成一次；R4 服务端严格校验，客户端绝不发空值。
 */
const MCP_CALLER_SESSION_ID = resolveCallerSessionId(process.env, 'agy');

/** 统一把进程级 callerSessionId 附到每条桥接请求上。 */
function callBridge(routePath, options = {}) {
  return callBridgeRaw(routePath, { callerSessionId: MCP_CALLER_SESSION_ID, ...options });
}

/** 单条工具回包的正文上限，避免把整段大 payload 塞回 AGY 上下文。 */
const MAX_TEXT_CHARS = 12_000;

/* ------------------------------------------------------------------ *
 * 工具表（26 个：含 Batch C 的设置 / 会话管理 / 手动续接草稿）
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
        waitId: {
          type: 'string',
          description: 'Wait receipt id (opt): echoed/continued; read it back via GET/POST /bridge/wait/receipt.',
        },
        deadlineAtMs: {
          type: 'number',
          description: 'Absolute total deadline (epoch ms) from the hook; can only shorten the wait.',
        },
        conversationId: {
          type: 'string',
          description: 'AGY conversation id for session-scoped Steer matching.',
        },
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
      'Legacy v0.2 calls (sessionId + maxMessages/maxBytes/sinceSeq only) keep returning the DSH transcript lines. ' +
      'Successful dialogue reads return the full text once in the content block plus slim metadata in structuredContent; ' +
      'set verbose: true to restore the complete structuredContent including text and turns.',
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
        grantMode: {
          type: 'string',
          enum: ['once', 'workspace'],
          description:
            'Host-confirmed grant mode requested after a WORKSPACE_SCOPE_DENIED challenge; confirmed only through the host UI.',
        },
        verbose: {
          type: 'boolean',
          description: 'Return the full unsimplified structuredContent (incl. text/turns) for a dialogue read (def false).',
        },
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
    name: 'dsh_dialogue_library',
    description:
      'Archive-first dialogue library: list indexed sessions, search archived dialogue, or read index/sync status. ' +
      'Entries carry provider / sessionId / turnCount, so a hit feeds dsh_quote_session with zero field renaming. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'status'], description: 'list (def) | search | status.' },
        query: { type: 'string', description: 'Search text (required for action="search").' },
        providers: { type: 'array', items: { type: 'string' }, description: 'Restrict to these provider ids.' },
        scope: {
          type: 'string',
          enum: ['current', 'allowed', 'all'],
          description: 'Workspace policy scope: current (def) | allowed | all.',
        },
        status: { type: 'string', description: 'Filter entries by library status.' },
        searchableOnly: { type: 'boolean', description: 'Keep only entries that can be searched.' },
        role: { type: 'string', enum: ['user', 'assistant'], description: 'Restrict hits to one dialogue role.' },
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Restrict to these session ids.' },
        sinceMs: { type: 'number', description: 'Lower time bound (epoch ms).' },
        untilMs: { type: 'number', description: 'Upper time bound (epoch ms).' },
        limit: { type: 'number', description: 'Page size (def 20, max 100).' },
        cursor: { type: 'string', description: 'Opaque pagination cursor returned by the previous page.' },
        jobId: { type: 'string', description: 'action="status": report one sync job id.' },
        currentWorkspace: { type: 'string', description: 'Workspace root used by scope="current".' },
        verbose: { type: 'boolean', default: false, description: 'Return the full unsimplified payload (def false: sparse).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_dialogue_sync',
    description:
      'Start one dialogue-library archive sync and get 202 + jobId back for polling. Exec scope. ' +
      'There is deliberately no force knob: a model cannot escalate a sync into a rebuild.',
    inputSchema: {
      type: 'object',
      properties: {
        providers: { type: 'array', items: { type: 'string' }, description: 'Providers to sync (def: every enabled one).' },
        sinceMs: { type: 'number', description: 'Only sync turns at/after this epoch ms.' },
        limit: { type: 'number', description: 'Max sessions per provider.' },
        concurrency: { type: 'number', description: 'Provider workers (def 2).' },
        verbose: { type: 'boolean', default: false, description: 'Return the full unsimplified payload (def false: sparse).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_consult',
    description:
      'Consult Codex directly (zero DSH LLM hops, server-locked read-only). Defaults to async: true and returns a jobId immediately; pass async: false for the legacy synchronous call, then collect with codex_wait. Complex analysis should always use async + requestId + codex_wait. Optional hopDepth is forwarded for the server recursion guard.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question / problem statement.' },
        prompt: { type: 'string', description: 'Alias of question.' },
        sessionKey: { type: 'string', description: 'Reuse a consult session in this workspace.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files Codex may read (read-only).' },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Sync only: seconds (def 120). Ignored for async so the job keeps the server 900s budget.' },
        async: { type: 'boolean', description: 'Defaults to true (returns jobId immediately); explicit false keeps the legacy synchronous call.' },
        requestId: {
          type: 'string',
          description: 'Idempotency key: same id + same input reuses one async job; a different payload yields 409 IDEMPOTENCY_CONFLICT. Auto-filled for async calls when omitted.',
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
    description:
      'Blind read-only adversarial review by Codex (zero DSH LLM hops). Defaults to async: true and returns a jobId immediately; pass async: false for the legacy synchronous call. Complex reviews should always use async + requestId + codex_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        requirementText: { type: 'string' },
        diffText: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Sync only: seconds (def 180). Ignored for async so the job keeps the server 900s budget.' },
        async: { type: 'boolean', description: 'Defaults to true (returns jobId immediately); explicit false keeps the legacy synchronous call.' },
        requestId: { type: 'string', description: 'Idempotency key for the async review job (auto-filled when omitted).' },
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
      'Block up to timeoutMs / timeoutSec on one async Codex job (default 210s, recommended 210-240s, capped at 600s; 210-240s leaves a top reasoning model enough single-thought time without crossing the AGY 5-minute KV cache window). A timeout returns waitStatus="timeout" with the job still running and never cancels it; a local user Steer interrupt returns waitStatus="steer_interrupted" within ~2s while keeping jobId (the background job is never cancelled). Never resend codex_consult after a timeout: wait on the same jobId again.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job id returned by codex_consult / codex_review with async: true.' },
        timeoutMs: { type: 'number', description: 'Blocking budget in milliseconds (default 210000, recommended 210000-240000, capped at 600000).' },
        timeoutSec: { type: 'number', description: 'Same budget expressed in seconds (default 210, recommended 210-240, capped at 600).' },
        deadlineAtMs: {
          type: 'number',
          description: 'Absolute total deadline (epoch ms) from the hook; fragments only consume the remainder.',
        },
        conversationId: {
          type: 'string',
          description: 'AGY conversation id for session-scoped Steer matching.',
        },
        waitId: {
          type: 'string',
          description: 'Stable wait handle (codex_wait:<jobId>) used by PostToolUse Steer matching.',
        },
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
    name: 'codex_steer',
    description:
      'Steer the active turn of one running async Codex consult/review job (hard-locked read-only/never). Accepts only jobId and text; override fields are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job id returned by codex_consult / codex_review with async: true.' },
        text: { type: 'string', description: 'Steer instruction for the active turn.' },
      },
      required: ['jobId', 'text'],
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
      'Run a shell command / script on the DSH host (no AGY Stage 2/3 tax). Prefer {file, args, cwd}; judge by exitCode. For polling an existing job prefer the read-only dsh_exec_status tool (no approval / ticket).',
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
        async: { type: 'boolean', description: 'Run in background; returns jobId.' },
        jobId: { type: 'string', description: 'Read-only status lookup for an async job; prefer dsh_exec_status.' },
        waitTimeoutMs: { type: 'number', description: 'Optional wait budget (ms) for a jobId lookup.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_exec_status',
    description:
      'Read-only exec job status/claim (read scope, zero ticket/approval): pass jobId; optional waitTimeoutMs or action="wait". Prefer this for polling; no approval prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Async exec job id returned by dsh_exec(async:true).' },
        waitTimeoutMs: { type: 'number', description: 'Optional bounded wait (ms) for the job to settle.' },
        action: { type: 'string', description: 'Optional action: status (default) | wait.' },
      },
      required: ['jobId'],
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
        requestId: {
          type: 'string',
          description: 'Idempotency key: the same requestId + parameters reuses the created session/prompt; different parameters return 409 IDEMPOTENCY_CONFLICT.',
        },
        waitTimeoutSec: {
          type: 'number',
          description: 'Optional synchronous wait budget in seconds (0-150, clamped). Requires prompt; returns receiptStatus waitCompleted/nextSeq/waitResult.',
        },
        waitId: {
          type: 'string',
          description: 'Optional wait receipt id for the synchronous wait (generated when omitted).',
        },
        deadlineAtMs: {
          type: 'number',
          description: 'Absolute total deadline (epoch ms) from the hook; can only shorten the wait.',
        },
        conversationId: {
          type: 'string',
          description: 'AGY conversation id for session-scoped Steer matching.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_dispatch_chunks',
    description:
      'Validate a multi-file chunk contract, then create sessions and dispatch Wave 0 concurrently (max 3). Exec scope. Returns targets ready for dsh_wait({ targets }).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Default workspace root for dispatched chunks.' },
        workspaceRoot: { type: 'string', description: 'Default workspace root alternative to cwd.' },
        threadOrConvId: { type: 'string', description: 'AGY conversation id bound to created sessions (opt).' },
        titlePrefix: { type: 'string', description: 'Prefix for per-chunk session titles.' },
        maxConcurrency: { type: 'number', description: 'Max chunks per wave (def 3).' },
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
              prompt: { type: 'string', description: 'Required for Wave 0 chunks.' },
              title: { type: 'string' },
              sessionId: { type: 'string' },
            },
            required: ['chunkId', 'ownedFiles', 'prompt'],
            additionalProperties: false,
          },
        },
      },
      required: ['chunks'],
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
  {
    name: 'dsh_settings',
    description:
      'Read, preview, or update shared bridge settings (presets, sparse overrides, pinned keys). get/preview use read scope; patch uses exec. Pinning or restoring a preset-controlled value is atomic and revision-checked.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'preview', 'patch'], description: 'get / preview / patch.' },
        expectedRevision: { type: 'number', description: 'Optimistic concurrency revision for writes.' },
        patch: { type: 'object', description: 'Leaf patch for action=patch (e.g. { overrides, pinnedKeys, basePreset }).' },
        preset: {
          type: 'string',
          enum: ['economy', 'balanced', 'turbo'],
          description: 'For action=patch: switch the base preset atomically.',
        },
        key: {
          type: 'string',
          description: 'For action=patch: pin key with value, or restore inheritance when value is omitted.',
        },
        value: { description: 'For action=patch with key: value to pin (omit to restore inheritance).' },
        nextPreset: {
          type: 'string',
          enum: ['economy', 'balanced', 'turbo'],
          description: 'For action=preview: preset to preview.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_session_manage',
    description:
      'List bridge workspace groups, sessions and DSH -> AGY/Codex dispatch history, or set a session display preference (pin/unpin/autoFold/hostArchive/manualTakeover).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'pin', 'unpin', 'autoFold', 'hostArchive', 'manualTakeover'],
        },
        sessionId: { type: 'string', description: 'Bridge-derived session id for preference actions.' },
        value: {
          type: 'boolean',
          description: 'For autoFold/hostArchive/manualTakeover: false undoes the action (default true).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_handoff_draft',
    description:
      'Prepare, continue, send, or reassign a manual new-session handoff draft. Workspace metadata stays local-only when it cannot be verified or no host conversation service is available.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['prepare', 'continue', 'send', 'reassign'] },
        sourceSessionId: { type: 'string', description: 'Old session id to continue from.' },
        handoffKey: { type: 'string', description: 'Stable idempotency key for this handoff.' },
        sourceSession: { type: 'object', description: 'Optional source-session snapshot (workspaceRoots, decisions, ...).' },
        workspaceRoot: { type: 'string' },
        workspaceRoots: { type: 'array', items: { type: 'string' } },
        workspaceMetadata: { type: 'object' },
        workspaceRootsComplete: { type: 'boolean' },
        decisions: { type: 'array' },
        openItems: { type: 'array' },
        fileAnchors: { type: 'array' },
        inFlightJobRefs: { type: 'array' },
        inFlightJobs: { type: 'array' },
        jobId: { type: 'string', description: 'For action=reassign: in-flight job id.' },
        targetSessionId: { type: 'string' },
        reason: { type: 'string' },
        archiveOldSession: { type: 'boolean' },
      },
      required: ['action', 'sourceSessionId'],
      additionalProperties: false,
    },
  },
];

/*
 * 每个工具都接受同一个可选开关 `verbose`：`true` 时回包保持完整、不做稀疏裁剪。
 * 它只在客户端被消费，下发 HTTP 桥之前一定会被剥掉，所以不需要后端 schema 认识它。
 */
for (const tool of TOOLS) {
  const properties = tool.inputSchema?.properties;
  if (properties && !properties.verbose) {
    properties.verbose = {
      type: 'boolean',
      description: 'Return the full unsimplified bridge payload (def false: sparse).',
    };
  }
  const annotations = getMcpAnnotations(tool.name);
  if (annotations) tool.annotations = annotations;
}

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
  // `dsh_dialogue_library` 的真实 method/path 依 `action` 而定，dispatchTool 里单独分支；
  // 这里登记 list 作为默认，同时保留 `_route` 溯源。
  dsh_dialogue_library: { scope: 'read', method: 'POST', path: '/bridge/dialogue-library/list' },
  dsh_dialogue_sync: { scope: 'exec', method: 'POST', path: '/bridge/dialogue-library/sync' },
  codex_consult: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/consult' },
  codex_review: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/review' },
  codex_status: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/status' },
  codex_wait: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/wait' },
  codex_cancel: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/cancel' },
  codex_steer: { scope: 'consult', method: 'POST', path: '/bridge/peer/codex/steer' },
  bridge_plan_chunks: { scope: 'consult', method: 'POST', path: '/bridge/plan-chunks' },
  dsh_exec: { scope: 'exec', method: 'POST', path: '/bridge/exec' },
  dsh_exec_status: { scope: 'read', method: 'POST', path: '/v1/exec/status' },
  dsh_create_session: { scope: 'exec', method: 'POST', path: '/bridge/session/create' },
  dsh_dispatch_chunks: { scope: 'exec', method: 'POST', path: '/bridge/chunks/dispatch' },
  dsh_send_message: { scope: 'exec', method: 'POST', path: '/bridge/session/send' },
  dsh_cancel_turn: { scope: 'exec', method: 'POST', path: '/bridge/session/cancel' },
  // Batch C: action-dependent routes are dispatched below; these entries keep
  // the default (read) route discoverable without changing existing tools.
  dsh_settings: { scope: 'read', method: 'GET', path: '/bridge/settings' },
  dsh_session_manage: { scope: 'read', method: 'GET', path: '/bridge/sessions/manage' },
  dsh_handoff_draft: { scope: 'exec', method: 'POST', path: '/bridge/handoff/draft' },
});

/* ------------------------------------------------------------------ *
 * 结果整形
 * ------------------------------------------------------------------ */

/** 正文限长：稀疏后的 payload 已经很小，仍保留硬上限防止个别回包撑爆上下文。 */
function renderText(payload) {
  let text;
  try {
    // 紧凑 JSON：`null, 2` 的缩进在模型上下文里是纯 token 成本。
    text = JSON.stringify(payload);
  } catch {
    text = String(payload);
  }
  if (text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n…（正文已截断，完整数据见 structuredContent）`;
}

/**
 * 成功回包：`payload` 必须**已经稀疏化**（`compactResponse`），structuredContent
 * 与 content 共用同一份稀疏结果，text 用紧凑 JSON 省 token。
 *
 * 注意 `_route`/`_scope` 是客户端自己的路由溯源，稀疏规则把这类内部元数据当噪声
 * 省略，所以调用方要在压缩之后再把它们挂回去，避免被裁掉（p2b 有回归断言）。
 */
function okResult(payload, text) {
  return {
    content: [{ type: 'text', text: typeof text === 'string' ? text : renderText(payload) }],
    structuredContent: payload && typeof payload === 'object' ? payload : { value: payload },
  };
}

/**
 * 把「可能是 undefined / 非数字」的元信息收敛成可安全拼接的数值。
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function asFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** @param {unknown} value @returns {string|null} */
function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * `dsh_quote_session` dialogue 回包的极简头：`[provider] sessionId · dialogue · turns a–b of N`。
 * 缺字段时逐段省略，绝不把 `undefined` 拼进正文。
 *
 * @param {Record<string, unknown>} result
 * @returns {string}
 */
function quoteHeaderLine(result) {
  const provider = nonEmptyString(result.provider) ?? 'unknown';
  const sessionId = nonEmptyString(result.sessionId);
  const label = sessionId === null ? `[${provider}] · dialogue` : `[${provider}] ${sessionId} · dialogue`;
  const range = result.returnedRange && typeof result.returnedRange === 'object' ? result.returnedRange : null;
  const fromTurn = range ? asFiniteNumber(range.fromTurn) : null;
  const toTurn = range ? asFiniteNumber(range.toTurn) : null;
  const singleTurn = asFiniteNumber(result.turn);
  const totalTurns = asFiniteNumber(result.totalTurns);
  const ofTotal = totalTurns === null ? '' : ` of ${totalTurns}`;

  if (fromTurn !== null && toTurn !== null) return `${label} · turns ${fromTurn}–${toTurn}${ofTotal}`;
  if (singleTurn !== null) return `${label} · turn ${singleTurn}${ofTotal}`;
  if (fromTurn !== null) return `${label} · from turn ${fromTurn}${ofTotal}`;
  return label;
}

/**
 * 截断续读提示。只用桥回包给的 `nextLine` / `nextTurn`，绝不按 `returnedRange.toTurn + 1` 猜。
 *
 * @param {Record<string, unknown>} result
 * @returns {string}
 */
function quoteContinueHint(result) {
  const dialoguePath = nonEmptyString(result.dialoguePath);
  const nextLine = asFiniteNumber(result.nextLine);
  const nextTurn = asFiniteNumber(result.nextTurn);
  const provider = nonEmptyString(result.provider);
  const sessionId = nonEmptyString(result.sessionId);

  /** @type {string[]} */
  const hints = [];
  if (dialoguePath !== null && nextLine !== null) {
    hints.push(`read_file(${JSON.stringify(dialoguePath)}, StartLine=${nextLine})`);
  }
  if (nextTurn !== null) {
    const fields = [];
    if (provider !== null) fields.push(`provider: ${JSON.stringify(provider)}`);
    if (sessionId !== null) fields.push(`sessionId: ${JSON.stringify(sessionId)}`);
    fields.push(`fromTurn: ${nextTurn}`);
    hints.push(`dsh_quote_session({ ${fields.join(', ')} })`);
  }

  if (hints.length === 0) return '…（正文已截断）';
  if (hints.length === 1) return `…（正文已截断）\n续读：${hints[0]}`;
  return `…（正文已截断）\n续读：${hints[0]}\n或：${hints[1]}`;
}

/**
 * `dsh_quote_session` 的 dialogue 成功回包：正文只发一份。
 *
 * 只接管「`ok !== false` + `view === 'dialogue'` + `text` 是字符串」这一形态：
 *   - `content[0].text` 是极简头 + 原样正文，不走 `renderText()` 的
 *     `MAX_TEXT_CHARS` 二次截断，也不 `JSON.stringify`、不 `trim`；
 *   - `structuredContent` 默认按黑名单剔掉 `text` / `turns`（正文已在 content 里），
 *     其余业务字段与 `_route` / `_scope` 全部保留；
 *   - `verbose`（含 `DSH_BRIDGE_VERBOSE_RESPONSE=1`）恢复完整 `structuredContent`，
 *     正文仍走本函数的极简形态。
 *
 * 其它形态（evidence / legacy / 错误 / 无 `text` 的旧版回包）一律返回 `null`，
 * 由调用方回落到原有的 `okResult()` 行为。
 *
 * @param {Record<string, unknown>} result 已稀疏化并挂回 `_route`/`_scope` 的回包
 * @param {{ verbose?: boolean }} [options]
 * @returns {{content: Array<{type: string, text: string}>, structuredContent: Record<string, unknown>}|null}
 */
function renderQuoteResult(result, options = {}) {
  if (!result || typeof result !== 'object') return null;
  if (result.ok === false) return null;
  if (result.view !== 'dialogue') return null;
  if (typeof result.text !== 'string') return null;

  const head = [quoteHeaderLine(result)];
  const dialoguePath = nonEmptyString(result.dialoguePath);
  if (dialoguePath !== null) head.push(dialoguePath);

  const body = `${head.join('\n')}\n\n${result.text}`;
  const text = result.truncated === true ? `${body}\n\n${quoteContinueHint(result)}` : body;

  const full = options && options.verbose === true;
  if (full) {
    return { content: [{ type: 'text', text }], structuredContent: result };
  }
  // 黑名单：只摘 `text` / `turns`，其余业务字段（含 verbose 判定之外的 nextLine/nextTurn）全留。
  const { text: _text, turns: _turns, ...metadata } = result;
  return { content: [{ type: 'text', text }], structuredContent: metadata };
}

/**
 * 失败回包：4xx/5xx 的结构化 body 必须一并带出（code/status/body），
 * 否则模型只能看到「Tool error: ...」而无法判断是越权、缺票还是路由缺失。
 */
function failResult({ tool, code, status, error, body, reconnected, retryable, previousBootId, currentBootId }) {
  const label = code || (status ? `HTTP_${status}` : 'BRIDGE_ERROR');
  // A quote grant 403 must reach the model with its grant fields intact.
  const failureBody = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  const grantFields = {};
  if (failureBody) {
    for (const key of ['grantToken', 'sessionWorkspaceRoot', 'actionRequired', 'hint', 'grantExpiresInSec', 'grantModes']) {
      if (failureBody[key] !== undefined) grantFields[key] = failureBody[key];
    }
  }
  const grantText = Object.keys(grantFields).length > 0 ? `\n${JSON.stringify(grantFields)}` : '';
  const reconnectFields = {
    ...(reconnected === true ? { reconnected: true } : {}),
    ...(retryable === true ? { retryable: true } : {}),
    ...(typeof previousBootId === 'string' && previousBootId ? { previousBootId } : {}),
    ...(typeof currentBootId === 'string' && currentBootId ? { currentBootId } : {}),
  };
  return {
    content: [
      {
        type: 'text',
        text: `❌ ${tool} → ${label}${status ? ` (HTTP ${status})` : ''}: ${error || 'request failed'}${grantText}`,
      },
    ],
    structuredContent: {
      ok: false,
      tool,
      status: status ?? null,
      code: label,
      error: error || 'request failed',
      ...reconnectFields,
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

/** `dsh_dialogue_library` 的三个动作；未知/缺省一律按 `list`（与契约「list 或未传」一致）。 */
const DIALOGUE_ACTIONS = Object.freeze(['list', 'search', 'status']);

/** @param {Record<string, unknown>} payload */
function dialogueLibraryAction(payload) {
  const raw = typeof payload.action === 'string' ? payload.action.trim().toLowerCase() : '';
  return DIALOGUE_ACTIONS.includes(raw) ? raw : 'list';
}

/**
 * `GET /bridge/dialogue-library/status` 的 query：只有 `scope` / `currentWorkspace` /
 * `jobId` / `verbose` 上路径，其余字段对 status 无意义，不下发。
 *
 * `verbose` 已在 dispatchTool 开头从 payload 剥掉（它决定稀疏化），这里用原始布尔单独带上，
 * 让桥端也能看到调用方明确要求了完整回包。
 *
 * @param {Record<string, unknown>} payload
 * @param {boolean} verbose
 * @returns {string} 不含前导 `?` 的 query；无参数时为空串。
 */
function dialogueLibraryStatusQuery(payload, verbose) {
  const pairs = [];
  const add = (key, value) => {
    if (value === undefined || value === null || value === '') return;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  add('scope', payload.scope);
  add('currentWorkspace', payload.currentWorkspace);
  add('jobId', payload.jobId);
  if (verbose === true) pairs.push('verbose=true');
  return pairs.join('&');
}

/* ------------------------------------------------------------------ *
 * Codex async defaults + codex_wait budget / Steer competition
 * ------------------------------------------------------------------ */

const DISABLED_SWITCH = new Set(['off', '0', 'false', 'no', 'disabled']);
const CODEX_WAIT_DEFAULT_MS = 210_000;
const CODEX_WAIT_MAX_MS = 600_000;
const CODEX_WAIT_STEER_SLICE_MS = 1_500;
/** B4/F5: AGY caller cap; incoming deadlineAtMs can only reduce this. */
const AGY_WAIT_CALLER_CAP_MS = 240_000;
const STEER_SIGNAL_FILE = 'steer-interrupt.json';

function isDisabledSwitch(value) {
  return DISABLED_SWITCH.has(String(value ?? '').trim().toLowerCase());
}

/** codex_consult / codex_review 默认异步；off/0/false/no/disabled 退回同步默认。 */
export function isCodexAsyncDefaultEnabled(env = process.env) {
  const raw =
    env && env.DSH_BRIDGE_AGY_CODEX_ASYNC_DEFAULT !== undefined
      ? env.DSH_BRIDGE_AGY_CODEX_ASYNC_DEFAULT
      : env && env.DSH_BRIDGE_CODEX_ASYNC_DEFAULT;
  return !isDisabledSwitch(raw);
}

/** Steer 中断感知开关：默认开启；与 hook-post-tool-use 的 DSH_BRIDGE_HOOK_STEER_CHECK 对齐。 */
export function isSteerCheckEnabled(env = process.env) {
  return !isDisabledSwitch(env && env.DSH_BRIDGE_HOOK_STEER_CHECK);
}

export function resolveSteerSignalPath(env = process.env) {
  const explicit =
    env && typeof env.DSH_BRIDGE_STEER_SIGNAL_FILE === 'string'
      ? env.DSH_BRIDGE_STEER_SIGNAL_FILE.trim()
      : '';
  return explicit !== '' ? explicit : join(homedir(), '.dsh', STEER_SIGNAL_FILE);
}

function signalText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseSignalTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const numeric = Number(text);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['timestamp', 'ts', 'at', 'time', 'createdAt', 'steerAt', 'epochMs', 'signalAt', 'interruptedAt']) {
      if (value[key] !== undefined && value[key] !== null && value[key] !== '') {
        const ts = parseSignalTimestamp(value[key]);
        if (ts !== null) return ts;
      }
    }
  }
  return null;
}

/** Resolve the explicit scope (session | wait | global), inferring legacy shapes. */
function resolveSignalScope(entry) {
  const raw = signalText(entry && entry.scope).toLowerCase();
  if (raw === 'session' || raw === 'wait' || raw === 'global') return raw;
  const hasWait = signalText(entry && entry.waitId) !== '';
  const hasConversation =
    signalText(entry && (entry.conversationId || entry.conversation_id)) !== '';
  if (hasWait) return 'wait';
  if (hasConversation) return 'session';
  return 'global';
}

function signalEntryMatches(entry, context = {}) {
  const scope = resolveSignalScope(entry);
  if (scope === 'global') return true;
  const conversationId = signalText(context.conversationId || context.conversation_id);
  if (scope === 'session') {
    const target = signalText(entry.conversationId || entry.conversation_id);
    return conversationId !== '' && target === conversationId;
  }
  const targetWait = signalText(context.waitId);
  const entryWait = signalText(entry.waitId);
  if (scope === 'wait') {
    if (targetWait === '' || entryWait !== targetWait) return false;
    const targetConversation = signalText(entry.conversationId || entry.conversation_id);
    return targetConversation === '' || targetConversation === conversationId;
  }
  return false;
}

function signalEntryBootMatches(entry, context = {}) {
  const entryBoot = signalText(entry && entry.bootId);
  const contextBoot = signalText(context.bootId);
  return entryBoot === '' || contextBoot === '' || entryBoot === contextBoot;
}

function isUnconsumedSignal(entry, context = {}) {
  if (entry.consumed === true || entry.acknowledged === true || entry.handled === true || entry.dismissed === true) {
    return false;
  }
  const consumedBy = Array.isArray(entry.consumedBy) ? entry.consumedBy : [];
  if (consumedBy.length > 0) {
    const waitId = signalText(context.waitId);
    const conversationId = signalText(context.conversationId);
    if (waitId !== '' && consumedBy.some((item) => item && signalText(item.waitId) === waitId)) {
      return false;
    }
    if (
      conversationId !== '' &&
      consumedBy.some((item) => item && signalText(item.conversationId) === conversationId)
    ) {
      return false;
    }
    return true;
  }
  for (const key of ['consumedAt', 'acknowledgedAt', 'handledAt']) {
    if (entry[key] !== undefined && entry[key] !== null && entry[key] !== '') return false;
  }
  return true;
}

function steerConsumedPath(signalPath) {
  return `${String(signalPath).trim()}.consumed.json`;
}

function readSteerConsumedLedger(signalPath) {
  try {
    const parsed = JSON.parse(readFileSync(steerConsumedPath(signalPath), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function steerConsumptionKey(entry, context = {}) {
  const scope = resolveSignalScope(entry);
  const ts = parseSignalTimestamp(entry);
  const entryConversation = signalText(entry.conversationId || entry.conversation_id);
  const entryWait = signalText(entry.waitId);
  const target = signalText(context.waitId) || signalText(context.conversationId);
  return [scope, ts === null ? '' : String(ts), entryConversation, entryWait, target].join('|');
}

function findSteerSignal(signalPath, startedAt, context = {}) {
  if (typeof signalPath !== 'string' || signalPath.trim() === '') return null;
  const raw = readFileSync(signalPath.trim(), 'utf8');
  if (raw.trim() === '') return null;
  const parsed = JSON.parse(raw);
  const threshold = Number(startedAt);
  if (!Number.isFinite(threshold)) return null;
  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed && parsed.signals)
      ? parsed.signals
      : [parsed];
  const ledger = readSteerConsumedLedger(signalPath.trim());
  for (const rawEntry of entries) {
    const entry =
      rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)
        ? rawEntry
        : { timestamp: rawEntry, scope: 'global' };
    if (!isUnconsumedSignal(entry, context)) continue;
    if (!signalEntryBootMatches(entry, context)) continue;
    if (!signalEntryMatches(entry, context)) continue;
    const ts = parseSignalTimestamp(entry);
    if (ts === null || ts < threshold) continue;
    if (Object.prototype.hasOwnProperty.call(ledger, steerConsumptionKey(entry, context))) {
      continue;
    }
    return entry;
  }
  return null;
}

/** 读取轻量 Steer 中断标志文件；不存在/解析失败/已消费一律视为无中断。 */
export function readSteerInterruptSignal(signalPath, startedAt, context = {}) {
  try {
    return findSteerSignal(signalPath, startedAt, context) !== null;
  } catch {
    return false;
  }
}

/**
 * Read + record the consumed marker so a restarted / repeated read cannot
 * replay the same steer signal. Markers are keyed by scope, timestamp, target
 * conversation and target waitId, and include the bridge bootId.
 */
export function consumeSteerInterruptSignal(signalPath, startedAt, context = {}) {
  try {
    const path = signalPath.trim();
    const entry = findSteerSignal(path, startedAt, context);
    if (!entry) return false;
    const ledgerPath = steerConsumedPath(path);
    const ledger = readSteerConsumedLedger(path);
    const key = steerConsumptionKey(entry, context);
    const now = Date.now();
    ledger[key] = {
      consumed: true,
      consumedAt: now,
      bootId: signalText(context.bootId),
      waitId: signalText(context.waitId),
      conversationId: signalText(context.conversationId || context.conversation_id),
      scope: resolveSignalScope(entry),
      signalTimestamp: parseSignalTimestamp(entry),
    };
    const entries = Object.entries(ledger)
      .filter(([, item]) => {
        const at = Number(item && item.consumedAt);
        return !Number.isFinite(at) || now - at < 3_600_000;
      })
      .sort((left, right) => Number(left[1]?.consumedAt || 0) - Number(right[1]?.consumedAt || 0));
    const kept = entries.slice(-500);
    const nextLedger = {};
    for (const [ledgerKey, item] of kept) nextLedger[ledgerKey] = item;
    nextLedger[key] = ledger[key];
    mkdirSync(dirname(ledgerPath), { recursive: true });
    const temporary = `${ledgerPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(nextLedger, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, ledgerPath);
    return true;
  } catch {
    return false;
  }
}

function clampCodexWaitMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return CODEX_WAIT_DEFAULT_MS;
  return Math.min(CODEX_WAIT_MAX_MS, Math.floor(ms));
}

/** timeoutMs 优先；缺省时读 timeoutSec（>=200 有效），统一封顶 600s。 */
export function resolveCodexWaitMs(payload = {}) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const rawMs = source.timeoutMs;
  if (rawMs !== undefined && rawMs !== null && rawMs !== '') {
    const ms = Number(rawMs);
    if (Number.isFinite(ms)) return clampCodexWaitMs(ms);
  }
  const rawSec = source.timeoutSec;
  if (rawSec !== undefined && rawSec !== null && rawSec !== '') {
    const sec = Number(rawSec);
    if (Number.isFinite(sec)) return clampCodexWaitMs(sec * 1000);
  }
  return CODEX_WAIT_DEFAULT_MS;
}

function codexWaitOutputPayload(base, requests) {
  return {
    ...(base && typeof base === 'object' ? base : {}),
    ok: true,
    provider: 'codex',
    jobId: (base && base.jobId) || requests.jobId || null,
    requestedWaitMs: requests.requestedWaitMs,
    effectiveWaitMs: requests.requestedWaitMs,
    clamped: false,
    clampReason: '',
    waitedMs: Math.max(0, Date.now() - requests.startedAt),
  };
}

function positiveDeadlineValue(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : null;
}

async function dispatchCodexWait(toolName, route, payload, verbose, callerTicket = '') {
  const requestedWaitMs = resolveCodexWaitMs(payload);
  const jobId = typeof payload.jobId === 'string' ? payload.jobId.trim() : '';
  // B4/F5: control fields are local only and never reach the bridge body.
  const {
    deadlineAtMs: rawDeadlineAtMs,
    conversationId: rawConversationId,
    waitId: rawWaitId,
    bootId: rawBootId,
    ...cleanPayload
  } = payload;
  const incomingDeadlineAtMs = positiveDeadlineValue(rawDeadlineAtMs);
  const conversationId = typeof rawConversationId === 'string' ? rawConversationId.trim() : '';
  const controlWaitId =
    (typeof rawWaitId === 'string' && rawWaitId.trim()) || `codex_wait:${jobId}`;
  const bootId = typeof rawBootId === 'string' ? rawBootId.trim() : '';
  const steerEnabled = isSteerCheckEnabled(process.env);
  const startedAt = Date.now();
  // The AGY caller cap is 240s. An incoming absolute deadline can only tighten it.
  const cappedWaitMs =
    incomingDeadlineAtMs !== null || steerEnabled
      ? Math.min(requestedWaitMs, AGY_WAIT_CALLER_CAP_MS)
      : requestedWaitMs;
  const requestedDeadlineAtMs = startedAt + cappedWaitMs;
  const deadlineAtMs =
    incomingDeadlineAtMs !== null
      ? Math.min(requestedDeadlineAtMs, incomingDeadlineAtMs)
      : requestedDeadlineAtMs;
  const requests = { jobId, requestedWaitMs, startedAt, deadlineAtMs };
  const body = { ...cleanPayload, timeoutMs: requestedWaitMs };
  if (payload.timeoutMs === undefined && payload.timeoutSec !== undefined) {
    body.timeoutSec = requestedWaitMs / 1000;
  }

  const timeoutOutput = (base) => {
    const payloadOut = {
      ...codexWaitOutputPayload(base, requests),
      waitStatus: 'timeout',
      taskStatus: (base && base.taskStatus) || 'running',
      deadlineAtMs,
      backgroundRunning: true,
      running: true,
    };
    const sparse = compactResponse(payloadOut, { verbose });
    return okResult({ ...sparse, _route: route.path, _scope: route.scope });
  };

  if (requestedWaitMs > 0 && deadlineAtMs <= Date.now()) {
    return timeoutOutput(null);
  }

  // 关闭 Steer 感知或 0 预算：单次请求，保持原语义。
  if (!steerEnabled || requestedWaitMs === 0) {
    const remainingMs = Math.max(0, deadlineAtMs - Date.now());
    const effectiveWaitMs = Math.min(requestedWaitMs, remainingMs);
    if (requestedWaitMs > 0 && effectiveWaitMs <= 0) return timeoutOutput(null);
    const result = await callBridge(route.path, {
      scope: route.scope,
      method: route.method,
      body: { ...body, timeoutMs: effectiveWaitMs },
      timeoutMs: Math.min(615_000, Math.max(effectiveWaitMs + 20_000, 20_000)),
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    const sparse = compactResponse(result, { verbose });
    return okResult({ ...sparse, deadlineAtMs, _route: route.path, _scope: route.scope });
  }

  const signalPath = resolveSteerSignalPath(process.env);
  const steerContext = { conversationId, waitId: controlWaitId, jobId, bootId };
  let last = null;
  for (;;) {
    const remaining = deadlineAtMs - Date.now();
    if (remaining <= 0) return timeoutOutput(last);
    if (consumeSteerInterruptSignal(signalPath, startedAt, steerContext)) {
      const payloadOut = {
        ...codexWaitOutputPayload(last, requests),
        waitStatus: 'steer_interrupted',
        taskStatus: (last && last.taskStatus) || 'running',
        steerInterrupted: true,
        deadlineAtMs,
      };
      const sparse = compactResponse(payloadOut, { verbose });
      return okResult({ ...sparse, _route: route.path, _scope: route.scope });
    }
    const sliceMs = Math.max(1, Math.min(CODEX_WAIT_STEER_SLICE_MS, remaining));
    const response = await callBridge(route.path, {
      scope: route.scope,
      method: route.method,
      body: {
        ...body,
        timeoutMs: sliceMs,
        ...(body.timeoutSec !== undefined ? { timeoutSec: sliceMs / 1000 } : {}),
      },
      timeoutMs: Math.max(5_000, sliceMs + 15_000),
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    last = response && typeof response === 'object' ? response : null;
    const waitStatus = last && typeof last.waitStatus === 'string' ? last.waitStatus : '';
    if (waitStatus !== 'timeout') {
      const sparse = compactResponse(last || response, { verbose });
      return okResult({ ...sparse, deadlineAtMs, _route: route.path, _scope: route.scope });
    }
    if (Date.now() >= deadlineAtMs) return timeoutOutput(last);
  }
}

export async function dispatchTool(toolName, args) {
  const payload = args && typeof args === 'object' ? { ...args } : {};
  // `verbose` 是纯客户端开关：先摘掉，绝不下发给 HTTP 桥（后端 schema 会拒绝多余字段）。
  const verbose = payload.verbose === true;
  delete payload.verbose;
  // F0：私有票据只走 HTTP 头，绝不进入后端严格 schema 的 body。
  const callerTicket = typeof payload[CALLER_TICKET_FIELD] === 'string'
    ? payload[CALLER_TICKET_FIELD].trim()
    : '';
  delete payload[CALLER_TICKET_FIELD];
  // F5: wait-control fields are consumed by the dedicated wait branches only;
  // every other strict bridge body must never see them.
  if (toolName !== 'dsh_wait' && toolName !== 'codex_wait') {
    delete payload.deadlineAtMs;
    delete payload.conversationId;
    delete payload.bootId;
  }
  // 回包姿态：显式 `verbose: true` 或 `DSH_BRIDGE_VERBOSE_RESPONSE=1`（与稀疏模块同一判定）。
  const fullResponse = isVerboseResponse({ verbose });

  // `dsh_dialogue_sync` 严禁携带 force：schema 根本不暴露它，客户端再剥一次（纵深防御）。
  if (toolName === 'dsh_dialogue_sync') delete payload.force;

  if (toolName === 'dsh_wait') {
    const targets = Array.isArray(payload.targets)
      ? payload.targets.filter((target) => target && typeof target === 'object' && !Array.isArray(target))
      : [];
    const isBatch = targets.length > 0;
    const rawDeadlineAtMs = payload.deadlineAtMs;
    const rawConversationId = payload.conversationId;
    delete payload.deadlineAtMs;
    delete payload.conversationId;
    delete payload.bootId;
    const incomingDeadlineAtMs = positiveDeadlineValue(rawDeadlineAtMs);
    const nowMs = Date.now();
    const callerDeadlineAtMs = nowMs + AGY_WAIT_CALLER_CAP_MS;
    const deadlineAtMs =
      incomingDeadlineAtMs !== null
        ? Math.min(incomingDeadlineAtMs, callerDeadlineAtMs)
        : callerDeadlineAtMs;
    const remainingMs = deadlineAtMs - nowMs;
    const routePath = isBatch ? '/bridge/wait-batch' : '/bridge/wait';
    if (remainingMs <= 0) {
      const timeoutPayload = {
        ok: true,
        waitStatus: 'timeout',
        taskStatus: 'running',
        running: true,
        timedOut: true,
        isNormalTimeout: true,
        backgroundRunning: true,
        deadlineAtMs,
        ...(typeof payload.waitId === 'string' && payload.waitId.trim() !== ''
          ? { waitId: payload.waitId.trim() }
          : {}),
        ...(typeof rawConversationId === 'string' && rawConversationId.trim() !== ''
          ? { conversationId: rawConversationId.trim() }
          : {}),
      };
      const sparse = compactResponse(timeoutPayload, { verbose });
      return okResult({ ...sparse, _route: routePath });
    }
    const requestedSecRaw = Number(payload.timeoutSec);
    const requestedSec = Number.isFinite(requestedSecRaw) && requestedSecRaw >= 0 ? requestedSecRaw : 120;
    const deadlineCapSec =
      incomingDeadlineAtMs !== null
        ? Math.max(0, (deadlineAtMs - nowMs) / 1000)
        : AGY_WAIT_CALLER_CAP_MS / 1000;
    const boundedSec = Math.max(0, Math.min(requestedSec, deadlineCapSec));
    const body = {
      ...payload,
      timeoutSec: boundedSec,
      ...(isBatch
        ? { targets, mode: typeof payload.mode === 'string' && payload.mode.trim() ? payload.mode : 'all' }
        : { messagesMode: payload.messagesMode || 'final_only' }),
    };
    const wait = waitOptions(body);
    const result = await callBridge(routePath, {
      scope: 'read',
      method: 'POST',
      body: wait.payload,
      timeoutMs: wait.httpMs,
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    const sparse = compactResponse(result, { verbose });
    return okResult({ ...sparse, deadlineAtMs, _route: routePath });
  }

  // `dsh_dialogue_library` 一个工具对应三个端点：`action` 是路由判别符，绝不下发。
  if (toolName === 'dsh_dialogue_library') {
    const action = dialogueLibraryAction(payload);
    delete payload.action;

    if (action === 'search' && !(typeof payload.query === 'string' && payload.query.trim() !== '')) {
      return failResult({
        tool: toolName,
        code: 'QUERY_REQUIRED',
        error: 'action="search" requires a non-empty query',
      });
    }

    if (action === 'status') {
      const query = dialogueLibraryStatusQuery(payload, verbose);
      const routePath = `/bridge/dialogue-library/status${query === '' ? '' : `?${query}`}`;
      const result = await callBridge(routePath, {
        scope: 'read',
        method: 'GET',
        timeoutMs: 10_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(result, { verbose });
      return okResult({ ...sparse, _route: '/bridge/dialogue-library/status', _scope: 'read' });
    }

    const routePath =
      action === 'search' ? '/bridge/dialogue-library/search' : '/bridge/dialogue-library/list';
    const result = await callBridge(routePath, {
      scope: 'read',
      method: 'POST',
      body: payload,
      timeoutMs: 25_000,
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    const sparse = compactResponse(result, { verbose });
    return okResult({ ...sparse, _route: routePath, _scope: 'read' });
  }

  // --- Batch C: shared settings (read for get/preview, exec for patch) ---
  if (toolName === 'dsh_settings') {
    const action =
      typeof payload.action === 'string' && payload.action.trim() !== ''
        ? payload.action.trim().toLowerCase()
        : 'get';
    delete payload.action;
    if (action === 'get') {
      const result = await callBridge('/bridge/settings', {
        scope: 'read',
        method: 'GET',
        timeoutMs: 15_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(result, { verbose });
      return okResult({ ...sparse, _route: '/bridge/settings', _scope: 'read' });
    }
    if (action === 'preview') {
      const nextPreset =
        typeof payload.nextPreset === 'string' && payload.nextPreset.trim() !== ''
          ? payload.nextPreset.trim()
          : typeof payload.preset === 'string' && payload.preset.trim() !== ''
            ? payload.preset.trim()
            : '';
      if (nextPreset === '') {
        return failResult({
          tool: toolName,
          code: 'NEXT_PRESET_REQUIRED',
          error: 'action="preview" requires nextPreset (economy / balanced / turbo)',
        });
      }
      const result = await callBridge('/bridge/settings/preview', {
        scope: 'read',
        method: 'POST',
        body: { nextPreset },
        timeoutMs: 15_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(result, { verbose });
      return okResult({ ...sparse, _route: '/bridge/settings/preview', _scope: 'read' });
    }
    if (action === 'patch') {
      const expected = payload.expectedRevision;
      const revision = expected === undefined ? {} : { expectedRevision: expected };
      let backendAction = 'patch';
      let body;
      if (payload.preset !== undefined) {
        backendAction = 'switchPreset';
        body = { ...revision, preset: payload.preset };
      } else if (payload.key !== undefined) {
        const key = typeof payload.key === 'string' ? payload.key.trim() : '';
        if (key === '') {
          return failResult({
            tool: toolName,
            code: 'KEY_REQUIRED',
            error: 'key must be a non-empty string',
          });
        }
        if (payload.value !== undefined) {
          backendAction = 'pin';
          body = { ...revision, key, value: payload.value };
        } else {
          backendAction = 'restore';
          body = { ...revision, key };
        }
      } else {
        if (!payload.patch || typeof payload.patch !== 'object' || Array.isArray(payload.patch)) {
          return failResult({
            tool: toolName,
            code: 'PATCH_REQUIRED',
            error: 'action="patch" requires patch, preset, or key',
          });
        }
        body = { ...revision, patch: payload.patch };
      }
      body.action = backendAction;
      const result = await callBridge('/bridge/settings', {
        scope: 'exec',
        method: 'POST',
        body,
        timeoutMs: 20_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(result, { verbose });
      return okResult({ ...sparse, _route: '/bridge/settings', _scope: 'exec' });
    }
    return failResult({
      tool: toolName,
      code: 'INVALID_ACTION',
      error: `unsupported dsh_settings action: ${action}`,
    });
  }

  // --- Batch C: bridge session management --------------------------------
  if (toolName === 'dsh_session_manage') {
    const action =
      typeof payload.action === 'string' && payload.action.trim() !== ''
        ? payload.action.trim()
        : 'list';
    if (!['list', 'pin', 'unpin', 'autoFold', 'hostArchive', 'manualTakeover'].includes(action)) {
      return failResult({
        tool: toolName,
        code: 'INVALID_ACTION',
        error: `unsupported dsh_session_manage action: ${action}`,
      });
    }
    if (action === 'list') {
      const result = await callBridge('/bridge/sessions/manage', {
        scope: 'read',
        method: 'GET',
        timeoutMs: 30_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(result, { verbose });
      return okResult({ ...sparse, _route: '/bridge/sessions/manage', _scope: 'read' });
    }
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (sessionId === '') {
      return failResult({
        tool: toolName,
        code: 'SESSION_ID_REQUIRED',
        error: `action="${action}" requires sessionId`,
      });
    }
    const body = { action, sessionId };
    if (payload.value !== undefined) body.value = payload.value;
    const result = await callBridge('/bridge/sessions/manage', {
      scope: 'exec',
      method: 'POST',
      body,
      timeoutMs: 20_000,
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    const sparse = compactResponse(result, { verbose });
    return okResult({ ...sparse, _route: '/bridge/sessions/manage', _scope: 'exec' });
  }

  // --- Batch C: manual handoff draft -------------------------------------
  if (toolName === 'dsh_handoff_draft') {
    const action =
      typeof payload.action === 'string' && payload.action.trim() !== ''
        ? payload.action.trim()
        : 'prepare';
    if (!['prepare', 'continue', 'send', 'reassign'].includes(action)) {
      return failResult({
        tool: toolName,
        code: 'INVALID_ACTION',
        error: `unsupported dsh_handoff_draft action: ${action}`,
      });
    }
    const sourceSessionId =
      typeof payload.sourceSessionId === 'string' ? payload.sourceSessionId.trim() : '';
    if (sourceSessionId === '') {
      return failResult({
        tool: toolName,
        code: 'SOURCE_SESSION_ID_REQUIRED',
        error: 'sourceSessionId is required',
      });
    }
    const body = { ...payload, action, sourceSessionId };
    const result = await callBridge('/bridge/handoff/draft', {
      scope: 'exec',
      method: 'POST',
      body,
      timeoutMs: 30_000,
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    const sparse = compactResponse(result, { verbose });
    return okResult({ ...sparse, _route: '/bridge/handoff/draft', _scope: 'exec' });
  }

  let route = ROUTES[toolName];
  if (!route) {
    return failResult({ tool: toolName, code: 'UNKNOWN_ROUTE', error: `no route is mapped for tool ${toolName}` });
  }
  // 向后兼容：dsh_exec({ jobId }) 是纯只读状态查询，改走 read 域 status 端点，
  // 不消耗票据、不触发审批（新调用应优先使用 dsh_exec_status）。
  const isPureExecJobLookup =
    toolName === 'dsh_exec' &&
    typeof payload.jobId === 'string' &&
    payload.jobId.trim() !== '' &&
    !payload.command &&
    !payload.file;
  if (isPureExecJobLookup) {
    route = ROUTES.dsh_exec_status;
    const lookup = { jobId: payload.jobId.trim() };
    if (payload.waitTimeoutMs !== undefined) lookup.waitTimeoutMs = payload.waitTimeoutMs;
    if (typeof payload.action === 'string' && payload.action.trim() !== '') lookup.action = payload.action.trim();
    for (const key of Object.keys(payload)) delete payload[key];
    Object.assign(payload, lookup);
  }

  // `/bridge/peer/codex/wait` blocks server-side; segmented + Steer-aware dispatch.
  if (toolName === 'codex_wait') {
    return dispatchCodexWait(toolName, route, payload, verbose, callerTicket);
  }

  // codex_steer is deliberately minimal: only jobId + text may cross the wire.
  if (toolName === 'codex_steer') {
    const unexpected = Object.keys(payload).filter((key) => key !== 'jobId' && key !== 'text');
    if (unexpected.length > 0) {
      return failResult({
        tool: toolName,
        code: 'UNEXPECTED_PARAMETER',
        error: `codex_steer only accepts jobId and text (got: ${unexpected.join(', ')})`,
      });
    }
  }

  // GET 路由不能带 body；其余一律 JSON body。
  //
  // `async: true` 时执行预算归服务端 JobRuntime 管：`submitPeerJob` 只有在调用方
  // 没给显式 `timeoutSec`/`timeoutMs` 时才使用 JobRuntime 默认预算（900s），所以
  // 客户端绝不能把同步默认的 120/180 回填进 body——那会把异步执行预算压回 120s。
  // codex_consult / codex_review 默认异步（可用环境变量退回同步），显式 async:false
  // 完整保留同步兼容；异步调用自动补齐 requestId 幂等键，绝不自动重发 consult。
  const isPeerConsultTool = toolName === 'codex_consult' || toolName === 'codex_review';
  const hasJobHandle = typeof payload.jobId === 'string' && payload.jobId.trim() !== '';
  let isAsyncPeerCall = false;
  if (isPeerConsultTool && !hasJobHandle) {
    if (payload.async === false) {
      isAsyncPeerCall = false;
    } else if (payload.async === true || isCodexAsyncDefaultEnabled(process.env)) {
      payload.async = true;
      isAsyncPeerCall = true;
      const existingRequestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      payload.requestId = existingRequestId !== ''
        ? existingRequestId
        : `${toolName === 'codex_consult' ? 'cxs' : 'crs'}_${randomUUID()}`;
    } else {
      isAsyncPeerCall = false;
    }
    const fallback = toolName === 'codex_consult' ? 120 : 180;
    const explicit = Number.isFinite(payload.timeoutSec) && payload.timeoutSec > 0;
    if (explicit) {
      payload.timeoutSec = Math.ceil(Math.min(600, payload.timeoutSec));
    } else if (isAsyncPeerCall) {
      // 交给服务端决定预算：不留下一个会被当成“显式值”的 timeoutSec。
      delete payload.timeoutSec;
    } else {
      payload.timeoutSec = fallback;
    }
  }
  const createWaitTimeoutSec = Number(payload.waitTimeoutSec);
  const execStatusWaitMs = Number(payload.waitTimeoutMs);
  const isExecStatusCall = toolName === 'dsh_exec_status' || isPureExecJobLookup;
  const timeoutMs =
    isExecStatusCall
      ? Number.isFinite(execStatusWaitMs) && execStatusWaitMs > 0
        ? Math.min(615_000, Math.floor(execStatusWaitMs) + 15_000)
        : 30_000
      : toolName === 'dsh_exec'
      ? Math.min(615_000, Math.max(1, Math.min(600, Number(payload.timeoutSec) || 120)) * 1000 + 15_000)
      : toolName === 'dsh_dispatch_chunks'
        ? 60_000
      : toolName === 'dsh_create_session' &&
          Number.isFinite(createWaitTimeoutSec) &&
          createWaitTimeoutSec > 0
        ? Math.min(180_000, Math.ceil(Math.min(150, createWaitTimeoutSec)) * 1000 + 25_000)
        : toolName === 'dsh_ask' || toolName === 'dsh_approve'
          ? askTimeoutMs(payload)
          : isPeerConsultTool
            ? isAsyncPeerCall || hasJobHandle
              // 异步提交/句柄查询秒级返回 jobId：HTTP 预算只需覆盖提交，不必按 120/900s 阻塞。
              ? 30_000
              : payload.timeoutSec * 1000 + 15_000
            : toolName === 'tri_status' || toolName === 'dsh_quote_session'
              ? 10_000
              : 25_000;

  const result = await callBridge(route.path, {
    scope: route.scope,
    method: route.method,
    body: route.method === 'GET' ? undefined : payload,
    timeoutMs,
    ...(callerTicket !== '' ? { callerTicket } : {}),
  });
  const sparse = compactResponse(result, { verbose });
  // `dsh_quote_session` 的 dialogue 成功回包只发一份正文（见 renderQuoteResult）；
  // evidence / legacy / 错误 / 无 text 回包返回 null，继续走 okResult()。
  const merged = { ...sparse, _route: route.path, _scope: route.scope };
  if (toolName === 'dsh_quote_session') {
    const quoted = renderQuoteResult(merged, { verbose: fullResponse });
    if (quoted !== null) return quoted;
  }
  return okResult(merged);
}

/** 把抛出的桥错误转成结构化失败回包。 */
function toFailure(toolName, error) {
  return failResult({
    tool: toolName,
    code: error?.code,
    status: error?.status,
    error: error?.message || String(error),
    body: error?.body,
    reconnected: error?.reconnected === true,
    retryable: error?.retryable === true,
    previousBootId: error?.previousBootId,
    currentBootId: error?.currentBootId,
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

function isEntryPoint() {
  try {
    if (!process.argv[1]) return false;
    return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
startMcpStdioServer({
  name: 'dsh-bridge-tri-agy-mcp',
  version: CLIENT_VERSION,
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
}
