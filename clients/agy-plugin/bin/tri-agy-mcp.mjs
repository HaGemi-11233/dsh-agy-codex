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
 *             dsh_quote_session / dsh_cli_sessions / dsh_settings_panel / dsh_dialogue_library / tri_status
 *   consult → codex_consult / codex_review / bridge_plan_chunks   （零 DSH LLM 跳数直连）
 *   exec    → dsh_exec / dsh_create_session / dsh_dispatch_chunks / dsh_send_message /
 *             dsh_cancel_turn / dsh_dialogue_sync / dsh_settings / dsh_session_manage /
 *             dsh_handoff_draft
 *
 * 模型永远看不到密钥，也选不了域：域由工具名决定，密钥由发现文件提供。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
import {
  SteerInterruptError,
  createSteerWatcher,
  resolveSteerSignalPath as resolveSteerSignalFilePath,
} from './lib/steer-signal.mjs';
import { WAIT_POLICY_DEFAULTS, resolveCallDeadlineAt } from './lib/wait-policy.mjs';
import {
  createConversationServiceClient,
  archiveConversation,
  createEmptyHandoffConversation,
  reconcileUncertainConversation,
  unarchiveConversation,
} from './lib/conversation-service.mjs';
import {
  CLI_MODEL_OPTIONS,
  continueCliSession,
  discoverDefaultRoots,
  getCliSessionDetail,
  assignCliTask,
  linkCliHandoff,
  withParentTasks,
  listCliSessions,
  openPanel,
  panelEntry,
} from './lib/cli-sessions.mjs';
import { createComposerWaitRegistry } from './lib/bridge-capsule.mjs';
import {
  COMPOSER_WORLD_NAME, createComposerSubmissionMonitor,
  evaluateCapabilitiesThroughClient, probeBridgeCapsuleCapability,
} from './lib/capsule-injector.mjs';
import {
  discoverCdpTarget,
  getCdpLaunchGuide,
  toPublicCdpDiagnostics,
} from './lib/cdp-discovery.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** MCP App 资源 URI：面板 HTML 由本插件自带，不依赖宿主静态服务。 */
const APP_URI = 'ui://dsh-bridge/cli-sessions.html';
const SETTINGS_APP_URI = 'ui://dsh-bridge/settings.html';
const APP_HTML_PATH = resolve(__dirname, '..', 'ui', 'cli-sessions.html');
const SETTINGS_APP_HTML_PATH = resolve(__dirname, '..', 'ui', 'settings.html');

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
          description: 'Explicit assistant preview length, overriding the usage preference. Check truncated/originalChars. To expand, use full:true without a length cap.',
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
        cacheDeadlineAt: {
          type: 'number',
          description: 'Original shared cache deadline (epoch ms); returned intact, never rewritten to the 240s call cap.',
        },
        callDeadlineAtMs: {
          type: 'number',
          description: 'Current call deadline (epoch ms), capped at 240s.',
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
        charOffset: { type: 'integer', minimum: 0, description: 'Resume dialogue at nextCharOffset with the same turn range.' },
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
    title: 'Bridge 会话',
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
          { type: 'aux_pane', title: 'Bridge 会话' },
          { type: 'global', title: 'Bridge 会话' },
        ],
      },
    },
  },
  {
    name: 'dsh_settings_panel',
    title: 'Bridge 设置',
    description:
      'Open the Bridge Settings panel: unified shared settings, preset switching, and gray-release pilot switches.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: SETTINGS_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Bridge 设置' },
          { type: 'global', title: 'Bridge 设置' },
        ],
      },
    },
  },
  {
    name: 'cli_app_usage',
    description:
      'App-only tool to read the AGY 5h/7d quota snapshot cached by the DSH bridge (no cost estimate, no token conversion).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'cli_app_stats',
    description:
      'App-only tool to read bridge economics for the panel capsule (resume rate / cache hit rate / failure rate). Aggregated numbers only, never transcript text.',
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', description: '1h | 24h | 7d | all' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'cli_app_list',
    description: 'App-only tool to list and filter local Antigravity CLI conversations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
        quick: { type: 'boolean' },
        byTask: { type: 'boolean', description: 'Keep related conversations together.' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'cli_app_get',
    description: 'App-only tool to fetch full parsed transcript and turns for one CLI conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'cli_app_continue',
    description:
      'App-only tool to continue an existing CLI conversation or start a new background CLI task.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        prompt: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        cwd: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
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
        cacheDeadlineAt: {
          type: 'number',
          description: 'Original shared cache deadline (epoch ms); returned intact, never rewritten to the 240s call cap.',
        },
        callDeadlineAtMs: {
          type: 'number',
          description: 'Current call deadline (epoch ms), capped at 240s.',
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
        waitTimeoutSec: {
          type: 'number',
          description:
            'Optional merged first wait after dispatch (0 disables, capped at 240). Exec-first; any wait failure keeps handles.',
        },
        returnWhen: {
          type: 'string',
          enum: ['all', 'any', 'all_or_urgent'],
          description: 'First-wait batch wake policy (default all_or_urgent).',
        },
        waitMode: {
          type: 'string',
          enum: ['legacy', 'turn_end'],
          description: 'First-wait turn mode (default turn_end).',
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
        action: {
          type: 'string',
          enum: ['get', 'preview', 'patch', 'cdp_status', 'models'],
          description:
            'get / preview / patch (settings writes) / cdp_status (read-only sanitized CDP capability probe) / models (read-only on-demand dispatch model catalog).',
        },
        expectedRevision: { type: 'number', description: 'Optimistic concurrency revision for writes.' },
        basePreset: {
          type: 'string',
          enum: ['economy', 'balanced', 'turbo'],
          description: 'For action=patch: switch the base preset atomically (preset is accepted as an alias).',
        },
        preset: {
          type: 'string',
          enum: ['economy', 'balanced', 'turbo'],
          description: 'For action=patch: switch the base preset atomically.',
        },
        overrides: {
          type: 'object',
          description: 'For action=patch: sparse override map merged server-side.',
        },
        unsetKeys: {
          type: 'array',
          items: { type: 'string' },
          description: 'For action=patch: field keys to restore to preset inheritance.',
        },
        pinnedKeys: {
          type: 'array',
          items: { type: 'string' },
          description: 'For action=patch: complete pinned-key list.',
        },
        fieldActions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['override', 'pin', 'unpin', 'inherit', 'restore'],
              },
              key: { type: 'string' },
              value: {},
            },
            required: ['type', 'key'],
          },
          description: 'For action=patch: per-field override/pin/unpin/inherit actions.',
        },
        patch: { type: 'object', description: 'Leaf patch for action=patch (e.g. { overrides, pinnedKeys, basePreset }).' },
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
        force: {
          type: 'boolean',
          description: 'For action=cdp_status: bypass the short CDP cache and re-probe (default false).',
        },
        target: {
          type: 'string',
          description: 'For action=models: dispatch target (agy or codex; default agy).',
        },
        refresh: {
          type: 'boolean',
          description: 'For action=models: force a fresh on-demand model probe (default false).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_session_manage',
    description:
      'List bridge workspace groups, sessions and DSH -> AGY/Codex dispatch history, or set a session display preference (pin/unpin/autoFold/hostArchive/manualTakeover). Use dshList/dshArchive/dshRestore/dshKeep/dshRelease for native DSH sessions. dshSettings lists workspaces. dshSetAuto needs workspaceRoot + boolean value. dshPreview checks a workspaceRoot without archiving. Use dshTidy with its previewId and selected sessionIds only when asked. dshAssignTask/agyAssignTask: sessionIds + taskName (empty to ungroup).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'pin',
            'unpin',
            'autoFold',
            'hostArchive',
            'manualTakeover',
            'dshList', 'dshArchive', 'dshRestore', 'dshKeep', 'dshRelease',
            'dshSettings', 'dshSetAuto', 'dshPreview', 'dshTidy', 'dshAssignTask', 'agyAssignTask',
            'createEmpty',
            'reconcile',
            'archive',
            'unarchive',
            'undo',
          ],
        },
        sessionIds: { type: 'array', items: { type: 'string' }, maxItems: 100 },
        taskName: { type: 'string', maxLength: 80 },
        previewId: { type: 'string' },
        workspaceRoot: { type: 'string', description: 'Choose a workspace returned by dshSettings.' },
        sessionId: { type: 'string', description: 'Bridge-derived session id for preference actions.' },
        value: {
          type: 'boolean',
          description: 'For autoFold/hostArchive/manualTakeover: false undoes the action (default true).',
        },
        sourceConversationId: { type: 'string', description: 'Track A: AGY source conversation to hand off.' },
        conversationId: { type: 'string', description: 'Track A: AGY conversation id to archive/unarchive.' },
        projectId: { type: 'string', description: 'Track A reconcile: project id.' },
        environmentId: { type: 'string', description: 'Track A reconcile: environment id.' },
        title: { type: 'string', description: 'Track A: new/reconciled conversation title.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Track A empty-create tags.' },
        expectedProjectId: { type: 'string', description: 'Track A empty-create project guard.' },
        startedAt: { type: 'number', description: 'Track A reconcile: create start epoch ms.' },
        windowMs: { type: 'number', description: 'Track A reconcile: search window.' },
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
        decisions: { type: 'array', items: { type: 'string' } },
        openItems: { type: 'array', items: { type: 'string' } },
        fileAnchors: { type: 'array', items: { type: 'string' } },
        inFlightJobRefs: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { jobId: { type: 'string' } } }] } },
        inFlightJobs: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { jobId: { type: 'string' } } }] } },
        jobId: { type: 'string', description: 'For action=reassign: in-flight job id.' },
        targetSessionId: { type: 'string' },
        reason: { type: 'string' },
        archiveOldSession: { type: 'boolean' },
      },
      required: ['action', 'sourceSessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_pilots',
    description:
      'Report gray-release pilot switches and verify the local long-wait capability. Status is read-only; calibration actions fail closed when no host budget prover is available.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'calibrate_host_budget', 'confirm_host_budget', 'invalidate_host_budget'],
          description: 'status (def) | calibrate_host_budget | confirm_host_budget | invalidate_host_budget.',
        },
        tierSec: { type: 'number', description: 'Calibration tier (s).' },
        probeId: { type: 'string', description: 'Calibration probe id.' },
        challenge: { type: 'string', description: 'One-time calibration challenge.' },
      },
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
  dsh_settings_panel: { scope: 'read', method: 'GET', path: '/bridge/settings' },
  dsh_session_manage: { scope: 'read', method: 'GET', path: '/bridge/sessions/manage' },
  dsh_handoff_draft: { scope: 'exec', method: 'POST', path: '/bridge/handoff/draft' },
  dsh_pilots: { scope: 'read', method: 'GET', path: '/bridge/settings' },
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
  if (Number.isSafeInteger(result.nextCharOffset) && result.returnedRange) {
    const { fromTurn, toTurn } = result.returnedRange;
    const resume = { provider, sessionId, fromTurn, toTurn, charOffset: result.nextCharOffset };
    return `…（正文已截断）\n续读请保持轮次范围，调用 dsh_quote_session(${JSON.stringify(resume)})`;
  }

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
function failResult({ tool, code, status, error, body, revision, field, message, reconnected, retryable, previousBootId, currentBootId }) {
  // A quote grant 403 must reach the model with its grant fields intact.
  const failureBody = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  const bodyCode =
    failureBody && typeof failureBody.code === 'string' && failureBody.code ? failureBody.code : '';
  const label = code || bodyCode || (status ? `HTTP_${status}` : 'BRIDGE_ERROR');
  const resolvedRevision =
    revision !== undefined
      ? revision
      : failureBody && failureBody.revision !== undefined
        ? failureBody.revision
        : failureBody && failureBody.actualRevision !== undefined
          ? failureBody.actualRevision
          : failureBody && failureBody.currentRevision !== undefined
            ? failureBody.currentRevision
            : undefined;
  const resolvedField =
    field !== undefined
      ? field
      : failureBody && typeof failureBody.field === 'string' && failureBody.field
        ? failureBody.field
        : undefined;
  const resolvedMessage =
    message !== undefined
      ? message
      : failureBody && typeof failureBody.message === 'string' && failureBody.message
        ? failureBody.message
        : failureBody && typeof failureBody.error === 'string' && failureBody.error
          ? failureBody.error
          : undefined;
  const grantFields = {};
  if (failureBody) {
    for (const key of ['grantToken', 'sessionWorkspaceRoot', 'actionRequired', 'hint', 'grantExpiresInSec', 'grantModes']) {
      if (failureBody[key] !== undefined) grantFields[key] = failureBody[key];
    }
  }
  const grantText = Object.keys(grantFields).length > 0 ? `\n${JSON.stringify(grantFields)}` : '';
  const detailParts = [];
  if (typeof resolvedField === 'string' && resolvedField) detailParts.push(`field=${resolvedField}`);
  if (resolvedRevision !== undefined && resolvedRevision !== null) detailParts.push(`revision=${resolvedRevision}`);
  const detailText = detailParts.length > 0 ? ` [${detailParts.join(', ')}]` : '';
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
        text: `❌ ${tool} → ${label}${status ? ` (HTTP ${status})` : ''}: ${error || 'request failed'}${grantText}${detailText}`,
      },
    ],
    structuredContent: {
      ok: false,
      tool,
      status: status ?? null,
      code: label,
      error: error || 'request failed',
      ...(typeof resolvedMessage === 'string' && resolvedMessage ? { message: resolvedMessage } : {}),
      ...(resolvedRevision !== undefined && resolvedRevision !== null ? { revision: resolvedRevision } : {}),
      ...(typeof resolvedField === 'string' && resolvedField ? { field: resolvedField } : {}),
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
/** Last conversation archived by track A: makes `undo` a true one-click restore. */
let lastArchivedTrackAConversationId = '';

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

/* ------------------------------------------------------------------ *
 * Long-wait Steer quick-break + no-CDP read-only timing probe
 *
 * The probe records T0 (wait started) .. T5 (receipt returned) locally.
 * It never enables an unverified capability: until a real host run proves
 * the timings, the reported state stays `unverified` and fail-closed.
 * ------------------------------------------------------------------ */

const WAIT_TIMING_POINTS = Object.freeze(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']);
let lastWaitTimingProbe = null;
let composerWaitMonitor = null;
let composerWaitMonitorBridge = null;
let composerWaitMonitorUsers = 0;
let waitContextSequence = 0;

/**
 * P1-D: one concurrent-safe registry replaces the old single-slot callback.
 * Every dsh_wait subscribes with its own waitContextId; the legacy
 * setComposerWaitMonitor() monitor is bridged into that registry while at
 * least one wait is active, so overlapping waits never overwrite each other.
 */
const composerWaitRegistry = createComposerWaitRegistry();
const pageWaitScopes = new Set();

// Only a unique page on a port verified against the app's DevToolsActivePort
// may receive CDP commands. Route through the same pinned loopback as discovery.
async function connectComposerPage(discovery) {
  if (!discovery?.matched || !discovery.verified || typeof WebSocket !== 'function') return null;
  const url = new URL(discovery.target.webSocketDebuggerUrl);
  url.hostname = '127.0.0.1';
  const socket = new WebSocket(url);
  const client = new EventEmitter();
  client.targetId = discovery.target.id;
  const pending = new Map();
  let seq = 0;
  const close = () => {
    for (const request of pending.values()) request.reject(new Error('CDP_DISCONNECTED'));
    pending.clear();
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  };
  client.close = close;
  socket.addEventListener('close', close);
  socket.addEventListener('error', close);
  socket.addEventListener('message', ({ data }) => {
    let packet;
    try { packet = JSON.parse(data); } catch { return; }
    if (!packet || typeof packet !== 'object') return;
    if (typeof packet.method === 'string' && packet.method.startsWith('Runtime.')) {
      client.emit(packet.method, packet.params);
      return;
    }
    const request = pending.get(packet.id);
    if (!request) return;
    if (packet.error) request.reject(new Error('CDP_COMMAND_FAILED'));
    else request.resolve(packet.result);
  });
  const invoke = async (id, start) => {
    const timer = setTimeout(close, 800);
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        start(resolve);
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
  await invoke(0, (resolve) => socket.addEventListener('open', () => resolve(), { once: true }));
  client.send = (method, params) => {
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP_DISCONNECTED'));
    const id = ++seq;
    return invoke(id, () => socket.send(JSON.stringify({ id, method, params })));
  };
  return client;
}

async function probeComposerPage(discovery) {
  const client = await connectComposerPage(discovery);
  if (!client) return null;
  try {
    const tree = await client.send('Page.getFrameTree', {});
    const frameId = tree?.frameTree?.frame?.id;
    client.composerContextId = null;
    client.on('Runtime.executionContextCreated', ({ context } = {}) => {
      if (frameId && context?.name === COMPOSER_WORLD_NAME && context.auxData?.frameId === frameId) {
        client.composerContextId = context.id;
      }
    });
    await client.send('Runtime.enable', {});
    return await evaluateCapabilitiesThroughClient(client);
  } finally {
    client.close();
  }
}

// A page submission contains no DSH id. Bind it to one active wait only,
// and never guess which wait a shared page belongs to during overlap.
let activePageMonitor = null;
function refreshPageMonitor() {
  const ids = composerWaitRegistry.getActiveWaitContextIds();
  const scope = !composerWaitMonitor && ids.length === 1 && pageWaitScopes.has(ids[0]) ? ids[0] : '';
  if (scope && activePageMonitor?.scope === scope) return;
  const prior = activePageMonitor;
  prior?.monitor?.stop();
  const owner = { scope };
  activePageMonitor = owner;
  owner.ready = (async () => {
    await prior?.ready;
    if (prior?.monitor) await prior.monitor.stop();
    prior?.client?.close();
    if (activePageMonitor !== owner || !scope) return;
    const discovery = await discoverCdpTarget();
    if (activePageMonitor !== owner || !discovery.matched) return;
    const client = await connectComposerPage(discovery);
    if (!client) return;
    if (activePageMonitor !== owner) return client.close();
    owner.client = client;
    owner.monitor = createComposerSubmissionMonitor({
      cdp: client,
      waitContextId: scope,
      onComposerSubmitted(event) {
        if (activePageMonitor === owner) composerWaitRegistry.notifyComposerSubmit(event);
      },
    });
    const result = await owner.monitor.start();
    if (!result.ok) client.close();
  })().catch(() => {
    // CDP discovery is optional. The signal watcher remains authoritative.
    owner.client?.close();
  });
}


function attachComposerWaitMonitorBridge() {
  if (!composerWaitMonitor || composerWaitMonitorBridge) return;
  const monitor = composerWaitMonitor;
  let previous = null;
  try {
    previous = monitor.onComposerSubmitted;
  } catch {
    previous = null;
  }
  const wrapped = (event) => {
    try {
      composerWaitRegistry.notifyComposerSubmit(event && typeof event === 'object' ? event : {});
    } catch {
      /* the registry must never be broken by a malformed host event */
    }
    if (typeof previous === 'function') {
      try {
        previous(event);
      } catch {
        /* the host callback must never break the wait abort */
      }
    }
  };
  try {
    monitor.onComposerSubmitted = wrapped;
    composerWaitMonitorBridge = { monitor, previous, wrapped };
  } catch {
    composerWaitMonitorBridge = null;
  }
}

function detachComposerWaitMonitorBridge() {
  const bridge = composerWaitMonitorBridge;
  composerWaitMonitorBridge = null;
  if (!bridge) return;
  try {
    if (bridge.monitor.onComposerSubmitted === bridge.wrapped) {
      bridge.monitor.onComposerSubmitted = typeof bridge.previous === 'function' ? bridge.previous : null;
    }
  } catch {
    /* the monitor may already be disposed */
  }
}

/** Optional capsule-injector monitor (or compatible object) used while waiting. */
export function setComposerWaitMonitor(monitor) {
  detachComposerWaitMonitorBridge();
  composerWaitMonitor = monitor && typeof monitor === 'object' ? monitor : null;
  refreshPageMonitor();
  if (!composerWaitMonitor) return null;
  // Mirror the historical per-wait attach: install only while a wait is active.
  if (composerWaitMonitorUsers > 0) attachComposerWaitMonitorBridge();
  return composerWaitMonitor;
}

function createWaitTimingProbe() {
  const startedAt = Date.now();
  const points = Object.fromEntries(WAIT_TIMING_POINTS.map((label) => [label, null]));
  const api = {
    points,
    mark(label, at = Date.now()) {
      if (WAIT_TIMING_POINTS.includes(label) && points[label] === null) {
        const value = Number(at);
        points[label] = Number.isFinite(value) ? value : Date.now();
      }
      return api;
    },
    snapshot() {
      return {
        capabilityState: 'unverified',
        verification: 'unverified',
        verified: false,
        effectiveActive: false,
        failClosed: true,
        startedAt,
        points: { ...points },
      };
    },
  };
  return api;
}

function publishWaitTimingProbe(probe) {
  if (!probe || typeof probe.snapshot !== 'function') return null;
  lastWaitTimingProbe = probe.snapshot();
  return lastWaitTimingProbe;
}

/** Read-only diagnostic view; never claims verification without real evidence. */
export function readWaitTimingProbe() {
  if (!lastWaitTimingProbe) {
    const points = Object.fromEntries(WAIT_TIMING_POINTS.map((label) => [label, null]));
    return {
      capabilityState: 'unverified',
      verification: 'unverified',
      verified: false,
      effectiveActive: false,
      failClosed: true,
      startedAt: null,
      points,
    };
  }
  return { ...lastWaitTimingProbe, points: { ...lastWaitTimingProbe.points } };
}

function attachComposerAbort(monitor, onSubmitted, probe, controller) {
  if (!monitor || typeof monitor !== 'object' || typeof onSubmitted !== 'function') return () => {};
  let previous = null;
  try {
    previous = monitor.onComposerSubmitted;
  } catch {
    previous = null;
  }
  const wrapped = (event) => {
    onSubmitted(event);
    if (typeof previous === 'function') {
      try {
        previous(event);
      } catch {
        /* the host callback must never break the wait abort */
      }
    }
  };
  try {
    monitor.onComposerSubmitted = wrapped;
  } catch {
    return () => {};
  }
  return () => {
    try {
      if (monitor.onComposerSubmitted === wrapped) {
        monitor.onComposerSubmitted = typeof previous === 'function' ? previous : null;
      }
    } catch {
      /* monitor was disposed */
    }
  };
}

/**
 * Combine one local AbortController with the optional host signal, the
 * steer-signal watcher and an optional composer-submission monitor.
 * A host cancel stays a host cancel; a Steer/composer event is reported as
 * `steer_interrupted` after the HTTP request is destroyed immediately.
 */
function createWaitSteerBridge({ env = process.env, hostSignal, startedAt, context = {}, options = {} } = {}) {
  const probe = createWaitTimingProbe();
  probe.mark('T0');
  const controller = new AbortController();
  const cleanups = [];
  let composerInterrupted = false;
  let interruptedSessionId = '';
  let disposed = false;
  const steerEnabled = isSteerCheckEnabled(env);
  const watcher = steerEnabled
    ? createSteerWatcher({
        env,
        signalPath: resolveSteerSignalFilePath(env),
        startedAt,
        context,
        ...(Number.isFinite(Number(options.steerPollMs)) ? { pollMs: Number(options.steerPollMs) } : {}),
      })
    : null;

  const abortController = (reason) => {
    if (controller.signal.aborted) return;
    try {
      controller.abort(reason);
    } catch {
      /* already aborted */
    }
  };

  // P1-D: every wait subscribes with an independent context id. A composer
  // submit event aborts only registry-matched waits, and the subscription is
  // always released in dispose() (reachable from every finally block).
  let unsubscribeComposerWait = null;
  let registrySubscribed = false;
  let waitContextId;
  if (steerEnabled) {
    waitContextSequence += 1;
    waitContextId = context.waitId || `dsh-wait-${process.pid}-${waitContextSequence}-${randomUUID()}`;
    const subscription = composerWaitRegistry.subscribe(waitContextId, {
      abortController: {
        abort(reason) {
          composerInterrupted = true;
          probe.mark('T2');
          abortController(reason);
        },
      },
      dshSessionId: context.sessionId,
      dshSessionIds: context.targets?.map((target) => target?.sessionId),
      onSubmit: (event) => { interruptedSessionId = event.dshSessionId; },
    });
    if (subscription && subscription.ok === true && typeof subscription.unsubscribe === 'function') {
      registrySubscribed = true;
      unsubscribeComposerWait = subscription.unsubscribe;
    }
  }

  const explicitComposerMonitor =
    options.composerMonitor ||
    options.capsuleMonitor ||
    options.composerSubmissionMonitor ||
    (options.onComposerSubmitted && typeof options.onComposerSubmitted === 'object'
      ? options.onComposerSubmitted
      : null);


  if (hostSignal && typeof hostSignal === 'object' && typeof hostSignal.aborted === 'boolean') {
    const onHostAbort = () => abortController(hostSignal.reason);
    if (hostSignal.aborted) onHostAbort();
    else if (typeof hostSignal.addEventListener === 'function') {
      hostSignal.addEventListener('abort', onHostAbort, { once: true });
      cleanups.push(() => hostSignal.removeEventListener?.('abort', onHostAbort));
    }
  }

  if (watcher) {
    const onSteerAbort = () => {
      probe.mark('T2');
      abortController(watcher.signal.reason || new SteerInterruptError());
    };
    if (watcher.signal.aborted) onSteerAbort();
    else {
      watcher.signal.addEventListener('abort', onSteerAbort, { once: true });
      cleanups.push(() => watcher.signal.removeEventListener('abort', onSteerAbort));
    }
    watcher.start();
  }

  let restoreComposer = () => {};
  let usesGlobalComposerMonitor = false;
  if (steerEnabled) {
    // Explicit per-wait monitors keep the legacy temporary wrap (and are fully
    // restored on dispose). The process-level monitor set through
    // setComposerWaitMonitor() is bridged into the registry for the duration
    // of the active waits instead.
    if (registrySubscribed) {
      if (!explicitComposerMonitor && context.sessionId) pageWaitScopes.add(waitContextId);
      refreshPageMonitor();
    }
    if (!explicitComposerMonitor && registrySubscribed && composerWaitMonitor) {
      usesGlobalComposerMonitor = true;
      composerWaitMonitorUsers += 1;
      attachComposerWaitMonitorBridge();
    }
    const monitor = explicitComposerMonitor;
    restoreComposer = attachComposerAbort(
      monitor,
      (event) => {
        const scope = signalText(event?.waitContextId);
        const dshId = signalText(event?.dshSessionId ?? (event?.cdpSessionId ? '' : event?.sessionId));
        if (scope && scope !== waitContextId) return;
        if (!scope && dshId && dshId !== context.sessionId
          && !context.targets?.some((target) => target.sessionId === dshId)) return;
        interruptedSessionId = dshId;
        composerInterrupted = true;
        probe.mark('T2');
        abortController(new SteerInterruptError());
      },
      probe,
      controller,
    );
    cleanups.push(restoreComposer);
  }

  const isSteerInterrupted = () => Boolean(composerInterrupted || (watcher && watcher.isInterrupted()));

  return {
    signal: controller.signal,
    get interruptedSessionId() { return interruptedSessionId; },
    controller,
    probe,
    watcher,
    mark: (label) => probe.mark(label),
    markCallStarted: () => probe.mark('T1'),
    markHttpSettled: () => probe.mark('T3'),
    async check() {
      if (!watcher) return isSteerInterrupted();
      let hit = false;
      try {
        hit = await watcher.check();
      } catch {
        hit = false;
      }
      if (hit) probe.mark('T2');
      return isSteerInterrupted();
    },
    isSteerInterrupted,
    finalize() {
      probe.mark('T4');
      probe.mark('T5');
      publishWaitTimingProbe(probe);
      const snapshot = probe.snapshot();
      this.lastProbe = snapshot;
      return snapshot;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          /* best effort */
        }
      }
      if (typeof unsubscribeComposerWait === 'function') {
        try {
          unsubscribeComposerWait();
        } catch {
          /* best effort */
        }
        unsubscribeComposerWait = null;
        pageWaitScopes.delete(waitContextId);
        refreshPageMonitor();
      }
      if (usesGlobalComposerMonitor) {
        usesGlobalComposerMonitor = false;
        composerWaitMonitorUsers = Math.max(0, composerWaitMonitorUsers - 1);
        if (composerWaitMonitorUsers === 0) detachComposerWaitMonitorBridge();
      }
      try {
        watcher?.dispose();
      } catch {
        /* best effort */
      }
    },
  };
}

function steerInterruptedPayload({ sessionId = null, nextSeq = 0, jobId = '', extra = null } = {}) {
  const seq = Number(nextSeq);
  return {
    ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}),
    ok: true,
    waitStatus: 'steer_interrupted',
    reason: 'user_input_steer',
    steerInterrupted: true,
    backgroundRunning: true,
    sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
    nextSeq: Number.isFinite(seq) ? seq : 0,
    ...(jobId ? { jobId } : {}),
  };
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

function resolveWaitCacheDeadline(payload = {}, nowMs = Date.now()) {
  const rawCache = positiveDeadlineValue(payload.cacheDeadlineAt);
  const envCache = positiveDeadlineValue(process.env.DSH_BRIDGE_CACHE_DEADLINE_AT);
  const legacy = positiveDeadlineValue(payload.deadlineAtMs);
  if (rawCache !== null) return rawCache;
  if (envCache !== null) return envCache;
  if (legacy !== null) return legacy;
  return Math.floor(nowMs + WAIT_POLICY_DEFAULTS.cacheTtlSec * 1000);
}

async function dispatchCodexWait(toolName, route, payload, verbose, callerTicket = '', context = {}) {
  const requestedWaitMs = resolveCodexWaitMs(payload);
  const jobId = typeof payload.jobId === 'string' ? payload.jobId.trim() : '';
  // B4/F5: control fields are local only and never reach the bridge body.
  const {
    deadlineAtMs: rawDeadlineAtMs,
    cacheDeadlineAt: rawCacheDeadlineAt,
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
  const cacheDeadlineAt = resolveWaitCacheDeadline(payload, startedAt);
  const explicitCacheDeadline =
    positiveDeadlineValue(rawCacheDeadlineAt) !== null ||
    positiveDeadlineValue(process.env.DSH_BRIDGE_CACHE_DEADLINE_AT) !== null ||
    incomingDeadlineAtMs !== null;
  // Legacy compatibility: without Steer and without an explicit deadline the
  // pre-wave-3 caller may still use the full 600s Codex budget. Steer-aware and
  // deadline-bearing calls use the 240s AGY call cap; the cache deadline is
  // always returned intact (never rewritten to the call cap).
  const legacyUncapped = !steerEnabled && !explicitCacheDeadline;
  const callCapMs = legacyUncapped ? requestedWaitMs : AGY_WAIT_CALLER_CAP_MS;
  const callDeadlineAtMs = legacyUncapped
    ? Math.floor(startedAt + requestedWaitMs)
    : resolveCallDeadlineAt(startedAt, cacheDeadlineAt, AGY_WAIT_CALLER_CAP_MS);
  const requestedDeadlineAtMs = startedAt + Math.min(requestedWaitMs, callCapMs);
  const deadlineAtMs = Math.min(
    requestedDeadlineAtMs,
    callDeadlineAtMs,
    incomingDeadlineAtMs === null ? Number.POSITIVE_INFINITY : incomingDeadlineAtMs,
  );
  const requests = { jobId, requestedWaitMs, startedAt, deadlineAtMs };
  const body = { ...cleanPayload, timeoutMs: Math.min(requestedWaitMs, callCapMs) };
  if (payload.timeoutMs === undefined && payload.timeoutSec !== undefined) {
    body.timeoutSec = body.timeoutMs / 1000;
  }
  const bridge = createWaitSteerBridge({
    env: process.env,
    hostSignal: context.signal,
    startedAt,
    context: { conversationId, waitId: controlWaitId, jobId, bootId },
    options: context,
  });

  const withDeadlines = (payloadOut) => ({
    ...payloadOut,
    cacheDeadlineAt,
    callDeadlineAtMs,
    deadlineAtMs,
  });

  const timeoutOutput = (base) => {
    bridge.finalize();
    const payloadOut = {
      ...codexWaitOutputPayload(base, requests),
      waitStatus: 'timeout',
      taskStatus: (base && base.taskStatus) || 'running',
      backgroundRunning: true,
      running: true,
    };
    const sparse = compactResponse(withDeadlines(payloadOut), { verbose });
    return okResult({ ...sparse, _route: route.path, _scope: route.scope });
  };

  const finishSteer = (last) => {
    bridge.finalize();
    const payloadOut = steerInterruptedPayload({
      sessionId: (last && last.sessionId) || payload.sessionId || null,
      nextSeq: (last && last.nextSeq) || 0,
      jobId,
    });
    const sparse = compactResponse(payloadOut, { verbose });
    return okResult({ ...sparse, _route: route.path, _scope: route.scope });
  };

  try {
    if (requestedWaitMs > 0 && deadlineAtMs <= Date.now()) {
      return timeoutOutput(null);
    }

    // 关闭 Steer 感知或 0 预算：单次请求，保持原语义（宿主取消仍会秒断）。
    if (!steerEnabled || requestedWaitMs === 0) {
      // Without an explicit deadline the requested budget is the authority;
      // subtracting Date.now() here would shave the default 210s by 1ms.
      const remainingMs = explicitCacheDeadline
        ? Math.max(0, deadlineAtMs - Date.now())
        : requestedWaitMs;
      const effectiveWaitMs = Math.min(requestedWaitMs, remainingMs);
      if (requestedWaitMs > 0 && effectiveWaitMs <= 0) return timeoutOutput(null);
      bridge.markCallStarted();
      let result;
      try {
        result = await callBridge(route.path, {
          scope: route.scope,
          method: route.method,
          body: { ...body, timeoutMs: effectiveWaitMs },
          timeoutMs: Math.min(615_000, Math.max(effectiveWaitMs + 20_000, 20_000)),
          signal: bridge.signal,
          ...(callerTicket !== '' ? { callerTicket } : {}),
        });
      } catch (error) {
        bridge.markHttpSettled();
        if (bridge.isSteerInterrupted()) return finishSteer(null);
        throw error;
      }
      bridge.markHttpSettled();
      if (bridge.isSteerInterrupted()) return finishSteer(result);
      bridge.finalize();
      const sparse = compactResponse(withDeadlines(result), { verbose });
      return okResult({ ...sparse, _route: route.path, _scope: route.scope });
    }

    let last = null;
    for (;;) {
      const remaining = deadlineAtMs - Date.now();
      if (remaining <= 0) return timeoutOutput(last);
      if (await bridge.check()) return finishSteer(last);
      const sliceMs = Math.max(1, Math.min(CODEX_WAIT_STEER_SLICE_MS, remaining));
      bridge.markCallStarted();
      let response;
      try {
        response = await callBridge(route.path, {
          scope: route.scope,
          method: route.method,
          body: {
            ...body,
            timeoutMs: sliceMs,
            ...(body.timeoutSec !== undefined ? { timeoutSec: sliceMs / 1000 } : {}),
          },
          timeoutMs: Math.max(5_000, sliceMs + 15_000),
          signal: bridge.signal,
          ...(callerTicket !== '' ? { callerTicket } : {}),
        });
      } catch (error) {
        bridge.markHttpSettled();
        if (bridge.isSteerInterrupted()) return finishSteer(last);
        throw error;
      }
      bridge.markHttpSettled();
      last = response && typeof response === 'object' ? response : null;
      if (bridge.isSteerInterrupted()) return finishSteer(last);
      const waitStatus = last && typeof last.waitStatus === 'string' ? last.waitStatus : '';
      if (waitStatus !== 'timeout') {
        bridge.finalize();
        const sparse = compactResponse(withDeadlines(last || response), { verbose });
        return okResult({ ...sparse, _route: route.path, _scope: route.scope });
      }
      if (Date.now() >= deadlineAtMs) return timeoutOutput(last);
    }
  } finally {
    bridge.dispose();
  }
}

/* ------------------------------------------------------------------ *
 * MCP App 面板专用工具（cli_app_*）
 *
 * 面板工具直接驱动本地 CLI transcript 或只读桥路由；其 structuredContent
 * 属于 UI 契约，刻意不做稀疏裁剪。
 * ------------------------------------------------------------------ */

const CLI_APP_QUOTA_WARN_FIVE_PCT = 35;
const CLI_APP_QUOTA_WARN_WEEK_PCT = 20;

/** 从配额桶提取剩余百分比：优先 remainingPct，兼容仅上报 usedPct 的旧快照。 */
function cliQuotaBucketPct(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const remaining = Number(bucket.remainingPct);
  if (
    bucket.remainingPct !== undefined &&
    bucket.remainingPct !== null &&
    Number.isFinite(remaining)
  ) {
    return Math.max(0, Math.min(100, remaining));
  }
  const used = Number(bucket.usedPct);
  if (bucket.usedPct !== undefined && bucket.usedPct !== null && Number.isFinite(used)) {
    return Math.max(0, Math.min(100, 100 - used));
  }
  return null;
}

/** 重置时间统一转成 UI 可直接解析的文本（ISO 或上游短文本）。 */
function cliQuotaBucketReset(bucket) {
  if (!bucket || typeof bucket !== 'object') return '';
  for (const key of ['resetText', 'resetAt', 'resetsAt', 'reset_at', 'resetTime', 'windowResetAt']) {
    const value = bucket[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      const ms = value < 1e12 ? value * 1000 : value;
      try {
        return new Date(ms).toISOString();
      } catch {
        return '';
      }
    }
  }
  return '';
}

/** `/bridge/cli-sessions` 的 quotas 快照 → `ui/src/main.mjs` 期望的配额视图。 */
function buildCliAppUsagePayload(envelope, error) {
  const quotas =
    envelope && typeof envelope === 'object' && envelope.quotas && typeof envelope.quotas === 'object'
      ? envelope.quotas
      : null;
  const agy = quotas && quotas.agy && typeof quotas.agy === 'object' ? quotas.agy : null;
  const fiveBucket = agy ? agy.window5h : null;
  const weekBucket = agy ? agy.window7d : null;
  const fiveHourPct = cliQuotaBucketPct(fiveBucket);
  const sevenDayPct = cliQuotaBucketPct(weekBucket);
  const available = Boolean(quotas && quotas.available && agy);
  const finite = [fiveHourPct, sevenDayPct].filter((value) => value !== null);
  const lowByFive = fiveHourPct !== null && fiveHourPct < CLI_APP_QUOTA_WARN_FIVE_PCT;
  const lowByWeek = sevenDayPct !== null && sevenDayPct < CLI_APP_QUOTA_WARN_WEEK_PCT;
  const downgradeActive = available && (lowByFive || lowByWeek);
  const failure = error && typeof error === 'object' ? error : null;
  return {
    ok: true,
    available,
    bridgeOnline: !failure,
    fiveHourPct,
    fiveHourResetAt: cliQuotaBucketReset(fiveBucket),
    sevenDayPct,
    sevenDayResetAt: cliQuotaBucketReset(weekBucket),
    lowestRemainingPct: finite.length > 0 ? Math.min(...finite) : null,
    downgradeActive,
    downgradeReason: downgradeActive ? (lowByFive ? 'five-hour' : 'weekly') : '',
    stale: !available,
    sampledAt: Date.now(),
    ...(failure
      ? {
          degraded: true,
          code: failure.code || 'BRIDGE_ERROR',
          error: failure.message || String(failure),
        }
      : {}),
  };
}

/** `/bridge/status` 的只读统计 → `ui/src/main.mjs` 期望的 stats 顶栏摘要。 */
function buildCliAppStatsPayload(status, windowLabel, error) {
  const failure = error && typeof error === 'object' ? error : null;
  const delta =
    status && typeof status === 'object' && status.deltaLedger && typeof status.deltaLedger === 'object'
      ? status.deltaLedger
      : null;
  const numeric = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const cacheHitRate = delta && delta.cacheHitRate !== undefined ? numeric(delta.cacheHitRate) : 0;
  const available = Boolean(delta && delta.available !== false);
  return {
    ok: true,
    window: windowLabel,
    available,
    bridgeOnline: !failure,
    summary: failure
      ? 'bridge stats unavailable'
      : `bridge stats: cache hit ${Math.round(cacheHitRate * 100)}%`,
    // 桥离线/失败时保持 stats=null，UI 不展示兜底 0% 误导数据。
    stats: failure
      ? null
      : {
          agyRun: {
            resumeRate: 0,
            failureRate: 0,
            totalTurns: delta ? numeric(delta.totalTurns) : 0,
            totalRequests: delta ? numeric(delta.totalRequests) : 0,
          },
          tokens: {
            cacheHitRate,
          },
        },
    freshness: status && typeof status === 'object' ? status.freshness ?? null : null,
    counts:
      status && typeof status === 'object' && status.counts && typeof status.counts === 'object'
        ? status.counts
        : {},
    sampledAt: Date.now(),
    ...(failure
      ? {
          degraded: true,
          code: failure.code || 'BRIDGE_ERROR',
          error: failure.message || String(failure),
        }
      : {}),
  };
}

/* ------------------------------------------------------------------ *
 * P1-D: read-only CDP status (sanitized) + on-demand model catalog
 * ------------------------------------------------------------------ */

const CDP_SECRET_URL_PATTERN = /wss?:\/\/[^\s"'`<>]+/gi;

/** Defense in depth: never let a debugger endpoint escape any response. */
function sanitizeCdpValue(value, depth = 0) {
  if (depth > 12) return null;
  if (typeof value === 'string') return value.replace(CDP_SECRET_URL_PATTERN, '[redacted]');
  if (Array.isArray(value)) return value.map((item) => sanitizeCdpValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/webSocket.*Url/i.test(key)) continue;
      out[key] = sanitizeCdpValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function cdpStateItem(status, reasonCode = '') {
  const normalized = typeof status === 'string' && status !== '' ? status : 'unavailable';
  return reasonCode ? { status: normalized, reasonCode } : { status: normalized };
}

function deriveCdpOverall(cdp) {
  const statusOf = (item) => (item && typeof item === 'object' ? item.status : item);
  const cdpService = statusOf(cdp.cdpService);
  const targetInstance = statusOf(cdp.targetInstance);
  const bridgeCapsule = statusOf(cdp.bridgeCapsule);
  const composerDetector = statusOf(cdp.composerDetector);
  if (cdpService !== 'ready' || targetInstance !== 'matched') return 'unavailable';
  if (bridgeCapsule === 'mounted' && composerDetector === 'active') return 'ready';
  return 'degraded';
}

async function readCodexCdpStatus(force = false) {
  let discoveryCached = false;
  let discovery;
  let probe = null;
  try {
    probe = await probeBridgeCapsuleCapability({
      force,
      discoveryOptions: { force },
      probeTarget: () => probeComposerPage(discovery),
      cdpDiscoveryModule: {
        discoverCdpTarget: async (options = {}) => {
          const result = await discoverCdpTarget(options);
          discovery = result;
          discoveryCached = Boolean(result && result.cached === true);
          return result;
        },
        toPublicCdpDiagnostics,
        getCdpLaunchGuide,
      },
    });
  } catch {
    probe = {
      cdpService: 'error',
      targetInstance: 'missing',
      bridgeCapsule: 'unavailable',
      composerDetector: 'unavailable',
      reasonCode: 'CDP_PROBE_FAILED',
      checkedAt: new Date().toISOString(),
      launchGuide: '',
    };
  }
  const safeProbe = probe && typeof probe === 'object' ? probe : {};
  const cdp = {
    cdpService: cdpStateItem(safeProbe.cdpService, safeProbe.cdpService === 'ready' ? '' : safeProbe.reasonCode),
    targetInstance: cdpStateItem(safeProbe.targetInstance, safeProbe.targetInstance === 'matched' ? '' : safeProbe.reasonCode),
    bridgeCapsule: cdpStateItem(safeProbe.bridgeCapsule),
    composerDetector: cdpStateItem(safeProbe.composerDetector),
  };
  const payload = {
    ok: true,
    action: 'cdp_status',
    discovered: discovery?.discovered === true,
    verified: discovery?.verified === true,
    matched: safeProbe.targetInstance === 'matched',
    cached: discoveryCached === true,
    checkedAt: safeProbe.checkedAt || new Date().toISOString(),
    overall: deriveCdpOverall(cdp),
    cdp,
    launchGuide: getCdpLaunchGuide(),
    reasonCode: typeof safeProbe.reasonCode === 'string' ? safeProbe.reasonCode : '',
    cdpService: safeProbe.cdpService,
    targetInstance: safeProbe.targetInstance,
    bridgeCapsule: safeProbe.bridgeCapsule,
    composerDetector: safeProbe.composerDetector,
    probeLaunchGuide: typeof safeProbe.launchGuide === 'string' ? safeProbe.launchGuide : '',
  };
  return sanitizeCdpValue(payload);
}

// Accept pre-upgrade hosts that encode an interrupted user prompt as a timeout.
function normalizePromptWait(result) {
  if (!result || typeof result !== 'object') return result;
  const waiting = (row) => row?.blockedOnUserQuestion === true
    || row?.status === 'waiting_for_user' || row?.taskStatus === 'waiting_input';
  const fix = (row) => ({ ...row, waitStatus: 'waiting_for_user', timedOut: false, isNormalTimeout: false });
  let out = result;
  for (const key of ['results', 'items']) {
    if (Array.isArray(result[key]) && result[key].some(waiting)) {
      out = { ...out, [key]: result[key].map((row) => waiting(row) ? fix(row) : row) };
    }
  }
  return waiting(result) || (out !== result && result.waitStatus === 'timeout') ? fix(out) : out;
}

const DISPATCH_MODEL_HEAD = Object.freeze(['inherit', 'auto']);

function normalizeDispatchModelsResult(source, requestedTarget = 'agy') {
  const input = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  const targetRaw =
    typeof input.target === 'string' && input.target.trim() !== ''
      ? input.target.trim().toLowerCase()
      : requestedTarget;
  const target = targetRaw === 'codex' ? 'codex' : 'agy';
  const degraded = input.ok === false || input.degraded === true;
  const models = [];
  const seen = new Set();
  const push = (value) => {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!/^[a-z0-9][a-z0-9._:+-]*(?:\/[a-z0-9][a-z0-9._+-]*)?$/i.test(id) || seen.has(id)) return;
    seen.add(id);
    models.push(id);
  };
  for (const id of DISPATCH_MODEL_HEAD) push(id);
  if (Array.isArray(input.models)) {
    for (const item of input.models) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        if (typeof item.value === 'string') push(item.value);
        else if (typeof item.id === 'string') push(item.id);
      }
    }
  }
  // Never forward transport exceptions, raw HTTP bodies or nested diagnostics to the UI.
  const reasonCode = [input.reasonCode, input.fallbackReason, input.code].find(
    (value) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value),
  ) || (degraded ? 'MODELS_CATALOG_UNAVAILABLE' : '');
  const message = degraded ? `模型目录暂不可用（${reasonCode}），仍可使用 inherit 或 auto。` : '';
  return {
    ok: true,
    action: 'models',
    target,
    cached: input.cached === true || input.cacheHit === true,
    ...(Number.isFinite(input.expiresAt) ? { expiresAt: input.expiresAt } : {}),
    degraded,
    reasonCode,
    message,
    models,
  };
}

async function readCodexDispatchModels(options = {}) {
  const target =
    typeof options.target === 'string' && options.target.trim() !== ''
      ? options.target.trim().toLowerCase()
      : 'agy';
  const refresh = options.refresh === true || options.refresh === '1' || options.refresh === 1;
  let source = null;
  try {
    source = await callBridge(
      `/bridge/models/catalog?target=${encodeURIComponent(target)}&refresh=${refresh ? '1' : '0'}`,
      {
        scope: 'read',
        method: 'GET',
        timeoutMs: 15_000,
        ...(typeof options.callerTicket === 'string' && options.callerTicket !== ''
          ? { callerTicket: options.callerTicket }
          : {}),
      },
    );
  } catch (error) {
    source = {
      ok: false,
      code: error && typeof error.code === 'string' && error.code ? error.code : 'MODELS_CATALOG_UNAVAILABLE',
    };
  }
  return normalizeDispatchModelsResult(source, target);
}

export async function dispatchTool(toolName, args, context = {}) {
  const view = panelEntry(toolName, args);
  if (!view) return dispatchToolImpl(toolName, args, context);
  return openPanel(view, signal => dispatchToolImpl(toolName, args, {
    ...context,
    signal: context?.signal ? AbortSignal.any([context.signal, signal]) : signal,
  }));
}

async function dispatchToolImpl(toolName, args, context) {
  const contextOptions = context && typeof context === 'object' ? context : {};
  const hostSignal = contextOptions.signal;
  const payload = args && typeof args === 'object' ? { ...args } : {};
  // `verbose` 是纯客户端开关：先摘掉，绝不下发给 HTTP 桥（后端 schema 会拒绝多余字段）。
  const verbose = payload.verbose === true;
  delete payload.verbose;
  // F0：私有票据只走 HTTP 头，绝不进入后端严格 schema 的 body。
  const callerTicket = typeof payload[CALLER_TICKET_FIELD] === 'string'
    ? payload[CALLER_TICKET_FIELD].trim()
    : '';
  delete payload[CALLER_TICKET_FIELD];
  // 显式负值预算不是「没给」：直接拒绝，绝不静默回退默认秒数。
  if (
    (toolName === 'dsh_wait' || toolName === 'codex_wait') &&
    Object.prototype.hasOwnProperty.call(payload, 'timeoutSec') &&
    Number.isFinite(Number(payload.timeoutSec)) &&
    Number(payload.timeoutSec) < 0
  ) {
    return failResult({
      tool: toolName,
      code: 'INVALID_TIMEOUT_SEC',
      error: 'timeoutSec must be >= 0 (negative values are rejected, not defaulted)',
    });
  }
  if (
    toolName === 'codex_wait' &&
    Object.prototype.hasOwnProperty.call(payload, 'timeoutMs') &&
    Number.isFinite(Number(payload.timeoutMs)) &&
    Number(payload.timeoutMs) < 0
  ) {
    return failResult({
      tool: toolName,
      code: 'INVALID_TIMEOUT_SEC',
      error: 'timeoutMs must be >= 0 (negative values are rejected, not defaulted)',
    });
  }
  // F5: wait-control fields are consumed by the dedicated wait branches only;
  // every other strict bridge body must never see them.
  if (toolName !== 'dsh_wait' && toolName !== 'codex_wait') {
    delete payload.deadlineAtMs;
    delete payload.cacheDeadlineAt;
    delete payload.callDeadlineAtMs;
    // dsh_session_manage 轨道 A 与 cli_app_get / cli_app_continue 需要 conversationId；
    // 其余工具仍剥离该控制字段，避免进入严格的后端 schema。
    if (
      toolName !== 'dsh_session_manage' &&
      toolName !== 'cli_app_get' &&
      toolName !== 'cli_app_continue'
    ) {
      delete payload.conversationId;
    }
    delete payload.bootId;
  }
  // 回包姿态：显式 `verbose: true` 或 `DSH_BRIDGE_VERBOSE_RESPONSE=1`（与稀疏模块同一判定）。
  const fullResponse = isVerboseResponse({ verbose });
  const callToolBridge = (routePath, options = {}) =>
    callBridge(routePath, { ...(hostSignal ? { signal: hostSignal } : {}), ...options });

  // `dsh_dialogue_sync` 严禁携带 force：schema 根本不暴露它，客户端再剥一次（纵深防御）。
  if (toolName === 'dsh_dialogue_sync') delete payload.force;

  if (toolName === 'dsh_wait') {
    const targets = Array.isArray(payload.targets)
      ? payload.targets.filter((target) => target && typeof target === 'object' && !Array.isArray(target))
      : [];
    const isBatch = targets.length > 0;
    const rawDeadlineAtMs = payload.deadlineAtMs;
    const rawCacheDeadlineAt = payload.cacheDeadlineAt;
    const rawConversationId = payload.conversationId;
    const rawBootId = payload.bootId;
    delete payload.deadlineAtMs;
    delete payload.cacheDeadlineAt;
    delete payload.callDeadlineAtMs;
    delete payload.conversationId;
    delete payload.bootId;
    const nowMs = Date.now();
    const cacheDeadlineAt = resolveWaitCacheDeadline(
      { cacheDeadlineAt: rawCacheDeadlineAt, deadlineAtMs: rawDeadlineAtMs },
      nowMs,
    );
    // Only the current call is capped at 240s; the shared cache deadline is
    // returned untouched so PostToolUse can continue in the same cache window.
    const callDeadlineAtMs = resolveCallDeadlineAt(nowMs, cacheDeadlineAt, AGY_WAIT_CALLER_CAP_MS);
    const remainingMs = callDeadlineAtMs - nowMs;
    const routePath = isBatch ? '/bridge/wait-batch' : '/bridge/wait';
    const primarySessionId =
      (typeof payload.sessionId === 'string' && payload.sessionId.trim()) ||
      (isBatch && typeof targets[0]?.sessionId === 'string' ? targets[0].sessionId.trim() : '') ||
      '';
    const waitId = typeof payload.waitId === 'string' ? payload.waitId.trim() : '';
    const bridge = createWaitSteerBridge({
      env: process.env,
      hostSignal,
      startedAt: nowMs,
      context: {
        sessionId: primarySessionId,
        targets: isBatch ? targets : [],
        conversationId: typeof rawConversationId === 'string' ? rawConversationId.trim() : '',
        waitId,
        bootId: typeof rawBootId === 'string' ? rawBootId.trim() : '',
      },
      options: contextOptions,
    });

    const finishSteer = (last) => {
      bridge.finalize();
      const sessionId =
        bridge.interruptedSessionId ||
        (last && last.sessionId) ||
        primarySessionId ||
        null;
      const lastSeq =
        last && last.nextSeq !== undefined && last.nextSeq !== null ? Number(last.nextSeq) : Number.NaN;
      const targetSeq = Number(isBatch ? targets.find((t) => t.sessionId === sessionId)?.sinceSeq : payload.sinceSeq);
      const nextSeq = Number.isFinite(lastSeq)
        ? lastSeq
        : Number.isFinite(targetSeq)
          ? targetSeq
          : 0;
      const payloadOut = steerInterruptedPayload({ sessionId, nextSeq });
      const sparse = compactResponse(payloadOut, { verbose });
      return okResult({ ...sparse, _route: routePath });
    };

    try {
      if (remainingMs <= 0) {
        bridge.finalize();
        const timeoutPayload = {
          ok: true,
          waitStatus: 'timeout',
          taskStatus: 'running',
          running: true,
          timedOut: true,
          isNormalTimeout: true,
          backgroundRunning: true,
          cacheDeadlineAt,
          callDeadlineAtMs,
          deadlineAtMs: callDeadlineAtMs,
          ...(waitId !== '' ? { waitId } : {}),
          ...(typeof rawConversationId === 'string' && rawConversationId.trim() !== ''
            ? { conversationId: rawConversationId.trim() }
            : {}),
        };
        const sparse = compactResponse(timeoutPayload, { verbose });
        return okResult({ ...sparse, _route: routePath });
      }
      const requestedSecRaw = Number(payload.timeoutSec);
      const requestedSec = Number.isFinite(requestedSecRaw) && requestedSecRaw >= 0 ? requestedSecRaw : 120;
      const deadlineCapSec = Math.max(0, (callDeadlineAtMs - nowMs) / 1000);
      const boundedSec = Math.max(0, Math.min(requestedSec, deadlineCapSec));
      const body = {
        ...payload,
        timeoutSec: boundedSec,
        ...(isBatch
          ? { targets, mode: typeof payload.mode === 'string' && payload.mode.trim() ? payload.mode : 'all' }
          : { messagesMode: payload.messagesMode || 'final_only' }),
      };
      const wait = waitOptions(body);
      bridge.markCallStarted();
      if (await bridge.check()) return finishSteer(null);
      let result;
      try {
        result = await callBridge(routePath, {
          scope: 'read',
          method: 'POST',
          body: wait.payload,
          timeoutMs: wait.httpMs,
          signal: bridge.signal,
          ...(callerTicket !== '' ? { callerTicket } : {}),
        });
      } catch (error) {
        bridge.markHttpSettled();
        if (bridge.isSteerInterrupted()) return finishSteer(null);
        throw error;
      }
      bridge.markHttpSettled();
      if (bridge.isSteerInterrupted()) return finishSteer(result);
      bridge.finalize();
      const sparse = compactResponse(
        { ...result, cacheDeadlineAt, callDeadlineAtMs, deadlineAtMs: callDeadlineAtMs },
        { verbose },
      );
      return okResult({ ...normalizePromptWait(sparse), _route: routePath });
    } finally {
      bridge.dispose();
    }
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
      const result = await callToolBridge(routePath, {
        scope: 'read',
        method: 'GET',
        timeoutMs: 10_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(result, { verbose });
      return okResult({ ...sparse, _route: '/bridge/dialogue-library/status', _scope: 'read' });
    }

      if ((!payload.scope || payload.scope === 'current') && !payload.currentWorkspace?.trim()) {
        payload.currentWorkspace = process.cwd();
      }
    const routePath =
      action === 'search' ? '/bridge/dialogue-library/search' : '/bridge/dialogue-library/list';
    const result = await callToolBridge(routePath, {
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
    if (action === 'cdp_status') {
      const status = await readCodexCdpStatus(payload.force === true);
      return okResult(status);
    }
    if (action === 'models') {
      const result = await readCodexDispatchModels({
        target: payload.target,
        refresh: payload.refresh,
        callerTicket,
      });
      return okResult(result);
    }
    if (action === 'get') {
      const result = await callToolBridge('/bridge/settings', {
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
      const result = await callToolBridge('/bridge/settings/preview', {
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
      const batchFields = ['basePreset', 'preset', 'overrides', 'unsetKeys', 'pinnedKeys', 'fieldActions'];
      const batch = {};
      for (const field of batchFields) {
        if (payload[field] !== undefined) batch[field] = payload[field];
      }
      const hasKey = payload.key !== undefined;
      const key = hasKey && typeof payload.key === 'string' ? payload.key.trim() : '';
      if (hasKey && key === '') {
        return failResult({
          tool: toolName,
          code: 'KEY_REQUIRED',
          error: 'key must be a non-empty string',
        });
      }
      const hasPatch = payload.patch !== undefined;
      if (hasPatch && (!payload.patch || typeof payload.patch !== 'object' || Array.isArray(payload.patch))) {
        return failResult({
          tool: toolName,
          code: 'PATCH_REQUIRED',
          error: 'patch must be a JSON object',
        });
      }
      if (Object.keys(batch).length === 0 && !hasKey && !hasPatch) {
        return failResult({
          tool: toolName,
          code: 'PATCH_REQUIRED',
          error: 'action="patch" requires patch, preset, key, or batch fields',
        });
      }
      let backendAction = 'patch';
      let body;
      if (hasKey && Object.keys(batch).length === 0 && !hasPatch) {
        // Backward-compatible single-key route: action=pin / restore.
        if (payload.value !== undefined) {
          backendAction = 'pin';
          body = { ...revision, key, value: payload.value };
        } else {
          backendAction = 'restore';
          body = { ...revision, key };
        }
      } else {
        if (hasKey) {
          const actions = Array.isArray(batch.fieldActions) ? [...batch.fieldActions] : [];
          actions.push(
            payload.value !== undefined
              ? { type: 'pin', key, value: payload.value }
              : { type: 'inherit', key },
          );
          batch.fieldActions = actions;
        }
        body = {
          ...revision,
          ...(hasPatch ? { patch: payload.patch } : {}),
          ...batch,
        };
      }
      body.action = backendAction;
      const result = await callToolBridge('/bridge/settings', {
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

  // --- Bridge Settings MCP App entry: current settings summary + initial view ---
  if (toolName === 'dsh_settings_panel') {
    const result = await callToolBridge('/bridge/settings', {
      scope: 'read',
      method: 'GET',
      timeoutMs: 15_000,
      ...(hostSignal ? { signal: hostSignal } : {}),
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    const source = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
    const view = source.view && typeof source.view === 'object' && !Array.isArray(source.view) ? source.view : null;
    const pilots =
      source.pilots && typeof source.pilots === 'object'
        ? source.pilots
        : view && view.pilots && typeof view.pilots === 'object'
          ? view.pilots
          : {};
    const pilotCapability =
      source.pilotCapability && typeof source.pilotCapability === 'object'
        ? source.pilotCapability
        : source.capabilityView && typeof source.capabilityView === 'object'
          ? source.capabilityView
          : view && view.pilotCapability && typeof view.pilotCapability === 'object'
            ? view.pilotCapability
            : {};
    const revision = Number.isInteger(source.revision)
      ? source.revision
      : view && Number.isInteger(view.revision)
        ? view.revision
        : 0;
    // 首包必须完整：字段 source/env 元信息与 view.meta 都要留给可编辑表单，
    // 因此这里刻意不做 compactResponse 稀疏化，也不查询会话/配额/外派历史。
    return okResult({
      ...source,
      view,
      revision,
      pilots,
      pilotCapability,
      // P1-D: first paint only carries the static guide; no live CDP probe here.
      launchGuide: getCdpLaunchGuide(),
      initialView: 'settings',
      _route: '/bridge/settings',
      _scope: 'read',
    }, `Bridge 设置 · 版本 ${revision}`);
  }

  // --- Wave 3: optional merged first wait after chunk dispatch ------------
  if (toolName === 'dsh_dispatch_chunks') {
    const rawWaitTimeout = payload.waitTimeoutSec;
    const waitTimeoutRaw =
      rawWaitTimeout === undefined || rawWaitTimeout === null || rawWaitTimeout === ''
        ? 0
        : Number(rawWaitTimeout);
    if (rawWaitTimeout !== undefined && rawWaitTimeout !== null && rawWaitTimeout !== '' &&
        (!Number.isFinite(waitTimeoutRaw) || waitTimeoutRaw < 0)) {
      return failResult({
        tool: toolName,
        code: 'INVALID_WAIT_TIMEOUT_SEC',
        error: 'waitTimeoutSec must be a non-negative number',
      });
    }
    const waitTimeoutSec =
      Number.isFinite(waitTimeoutRaw) && waitTimeoutRaw > 0
        ? Math.min(AGY_WAIT_CALLER_CAP_MS / 1000, waitTimeoutRaw)
        : 0;
    const returnWhenRaw = typeof payload.returnWhen === 'string' ? payload.returnWhen.trim() : '';
    const returnWhen = ['all', 'any', 'all_or_urgent'].includes(returnWhenRaw)
      ? returnWhenRaw
      : 'all_or_urgent';
    const waitModeRaw = typeof payload.waitMode === 'string' ? payload.waitMode.trim() : '';
    const waitMode = ['legacy', 'turn_end'].includes(waitModeRaw) ? waitModeRaw : 'turn_end';
    delete payload.waitTimeoutSec;
    delete payload.returnWhen;
    delete payload.waitMode;

    let dispatchData;
    try {
      dispatchData = await callBridge('/bridge/chunks/dispatch', {
        scope: 'exec',
        method: 'POST',
        body: payload,
        timeoutMs: 60_000,
        ...(hostSignal ? { signal: hostSignal } : {}),
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
    } catch (error) {
      const body = error && typeof error === 'object' ? error.body : null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw error;
      dispatchData = body;
    }
    if (!dispatchData || typeof dispatchData !== 'object' || Array.isArray(dispatchData)) {
      dispatchData = { ok: false, code: 'INVALID_DISPATCH_RESPONSE', error: 'dispatch returned no object' };
    }
    const dispatchTargets = (Array.isArray(dispatchData.targets) ? dispatchData.targets : [])
      .filter(
        (target) =>
          target &&
          typeof target === 'object' &&
          !Array.isArray(target) &&
          typeof target.sessionId === 'string' &&
          target.sessionId.trim() !== '',
      );
    const dispatchBase = { ...dispatchData, targets: dispatchTargets };
    if (waitTimeoutSec <= 0 || dispatchTargets.length === 0) {
      const sparse = compactResponse(dispatchBase, { verbose });
      const result = okResult({ ...sparse, _route: '/bridge/chunks/dispatch', _scope: 'exec' });
      return dispatchBase.ok === false ? { ...result, isError: true } : result;
    }

    const waitTargets = dispatchTargets.map((target) => {
      const seq = Number(target.sinceSeq);
      return {
        ...(typeof target.chunkId === 'string' && target.chunkId !== '' ? { chunkId: target.chunkId } : {}),
        sessionId: target.sessionId.trim(),
        sinceSeq: Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0,
        ...(typeof target.completionMarker === 'string' && target.completionMarker !== ''
          ? { completionMarker: target.completionMarker }
          : {}),
      };
    });
    const startedAt = Date.now();
    const cacheDeadlineAt = resolveWaitCacheDeadline({}, startedAt);
    const callDeadlineAtMs = resolveCallDeadlineAt(startedAt, cacheDeadlineAt, AGY_WAIT_CALLER_CAP_MS);
    const waitDeadlineAt = Math.min(startedAt + waitTimeoutSec * 1000, callDeadlineAtMs);
    const waitMs = Math.max(0, waitDeadlineAt - startedAt);
    const waitBody = {
      targets: waitTargets,
      mode: 'all',
      returnWhen,
      waitMode,
      timeoutSec: waitMs / 1000,
      messagesMode: 'final_only',
    };
    const wait = waitOptions(waitBody);
    const firstWaitMeta = { waitTimeoutSec, returnWhen, waitMode, merged: true };
    const baseWithWait = () => ({
      ...dispatchBase,
      targets: dispatchTargets,
      ...(Array.isArray(dispatchData.dispatched) ? { dispatched: dispatchData.dispatched } : {}),
    });
    const bridge = createWaitSteerBridge({
      env: process.env,
      hostSignal,
      startedAt,
      context: {
        sessionId: waitTargets[0]?.sessionId || '',
        targets: waitTargets,
        conversationId:
          typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '',
        bootId: '',
      },
      options: contextOptions,
    });
    const steerMerged = (last) => {
      bridge.finalize();
      const target = waitTargets.find((item) => item.sessionId === bridge.interruptedSessionId) || waitTargets[0];
      const lastSeq =
        last && last.nextSeq !== undefined && last.nextSeq !== null ? Number(last.nextSeq) : Number.NaN;
      const payloadOut = steerInterruptedPayload({
        sessionId:
          (last && last.sessionId) ||
          target?.sessionId ||
          null,
        nextSeq: Number.isFinite(lastSeq) ? lastSeq : (target?.sinceSeq ?? 0),
        extra: {
          ...baseWithWait(),
          firstWait: { ...firstWaitMeta, status: 'steer_interrupted' },
        },
      });
      const sparse = compactResponse(payloadOut, { verbose });
      return okResult({ ...sparse, _route: '/bridge/wait-batch', _scope: 'read' });
    };

    try {
      bridge.markCallStarted();
      if (await bridge.check()) return steerMerged(null);
      let waitResult;
      try {
        waitResult = await callBridge('/bridge/wait-batch', {
          scope: 'read',
          method: 'POST',
          body: wait.payload,
          timeoutMs: wait.httpMs,
          signal: bridge.signal,
          ...(callerTicket !== '' ? { callerTicket } : {}),
        });
      } catch (error) {
        bridge.markHttpSettled();
        if (bridge.isSteerInterrupted()) return steerMerged(null);
        if (hostSignal && hostSignal.aborted) throw error;
        bridge.finalize();
        const merged = {
          ...baseWithWait(),
          firstWait: { ...firstWaitMeta, status: 'failed' },
          waitStatus: 'wait_failed',
          waitErrorCode: error?.code || 'WAIT_FAILED',
          waitError: error?.message || String(error),
        };
        const sparse = compactResponse(merged, { verbose });
        return okResult({ ...sparse, _route: '/bridge/wait-batch', _scope: 'read' });
      }
      bridge.markHttpSettled();
      if (bridge.isSteerInterrupted()) return steerMerged(waitResult);
      bridge.finalize();
      waitResult = normalizePromptWait(waitResult);
      const merged = {
        ...baseWithWait(),
        ...(waitResult && typeof waitResult === 'object' && !Array.isArray(waitResult) ? waitResult : {}),
        targets: dispatchTargets,
        firstWait: {
          ...firstWaitMeta,
          status:
            waitResult && typeof waitResult.waitStatus === 'string' && waitResult.waitStatus !== ''
              ? waitResult.waitStatus
              : 'ok',
        },
      };
      const sparse = compactResponse(merged, { verbose });
      return okResult({ ...sparse, _route: '/bridge/wait-batch', _scope: 'read' });
    } finally {
      bridge.dispose();
    }
  }

  // --- Batch C: bridge session management --------------------------------
  if (toolName === 'dsh_session_manage') {
    const action =
      typeof payload.action === 'string' && payload.action.trim() !== ''
        ? payload.action.trim()
        : 'list';
    const TRACK_A_ACTIONS = Object.freeze({
      createEmpty: 'createEmpty',
      emptyCreate: 'createEmpty',
      create_empty: 'createEmpty',
      reconcile: 'reconcile',
      reconcileUncertain: 'reconcile',
      reconcile_uncertain: 'reconcile',
      archive: 'archive',
      archiveConversation: 'archive',
      archive_conversation: 'archive',
      unarchive: 'unarchive',
      unarchiveConversation: 'unarchive',
      unarchive_conversation: 'unarchive',
      undo: 'unarchive',
      undoArchive: 'unarchive',
      restore: 'unarchive',
    });
    const trackAAction = TRACK_A_ACTIONS[action] || TRACK_A_ACTIONS[action.toLowerCase()] || '';
    if (
      trackAAction === '' &&
      !['list', 'pin', 'unpin', 'autoFold', 'hostArchive', 'manualTakeover', 'dshList', 'dshArchive', 'dshRestore', 'dshKeep', 'dshRelease', 'dshSettings', 'dshSetAuto', 'dshPreview', 'dshTidy', 'dshAssignTask', 'agyAssignTask'].includes(action)
    ) {
      return failResult({
        tool: toolName,
        code: 'INVALID_ACTION',
        error: `unsupported dsh_session_manage action: ${action}`,
      });
    }
    if (trackAAction !== '') {
      const serviceOptions = contextOptions.conversationServiceClient
        ? { client: contextOptions.conversationServiceClient }
        : contextOptions.env
          ? { env: contextOptions.env }
          : {};
      const text = (value) => (typeof value === 'string' ? value.trim() : '');
      const isUndoAction = action.toLowerCase() === 'undo' || action.toLowerCase() === 'undoarchive';
      let operatedConversationId = '';
      let result;
      if (trackAAction === 'createEmpty') {
        const sourceConversationId =
          text(payload.sourceConversationId) || text(payload.sourceSessionId);
        if (sourceConversationId === '') {
          return failResult({
            tool: toolName,
            code: 'SOURCE_CONVERSATION_ID_REQUIRED',
            error: 'action="createEmpty" requires sourceConversationId',
          });
        }
        const input = { sourceConversationId };
        if (payload.expectedProjectId !== undefined) input.expectedProjectId = payload.expectedProjectId;
        if (payload.title !== undefined) input.title = payload.title;
        if (payload.tags !== undefined) input.tags = payload.tags;
        result = await createEmptyHandoffConversation(input, serviceOptions);
        if (result?.ok && result.verified) await linkCliHandoff(sourceConversationId, result.targetConversationId);
      } else if (trackAAction === 'reconcile') {
        result = await reconcileUncertainConversation(
          {
            projectId: payload.projectId,
            environmentId: payload.environmentId,
            title: payload.title !== undefined ? payload.title : '',
            startedAt: payload.startedAt,
            windowMs: payload.windowMs,
          },
          serviceOptions,
        );
      } else {
        const conversationId =
          text(payload.conversationId) ||
          text(payload.sessionId) ||
          (isUndoAction ? lastArchivedTrackAConversationId : '');
        if (conversationId === '') {
          return failResult({
            tool: toolName,
            code: 'CONVERSATION_ID_REQUIRED',
            error: `action="${action}" requires conversationId`,
          });
        }
        operatedConversationId = conversationId;
        result =
          trackAAction === 'archive'
            ? await archiveConversation({ conversationId }, serviceOptions)
            : await unarchiveConversation({ conversationId }, serviceOptions);
      }
      const payloadOut = {
        ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { ok: false, value: result }),
        trackA: 'conversation_service',
        action,
      };
      if (payloadOut.ok !== false) {
        if (trackAAction === 'archive' && operatedConversationId !== '') {
          lastArchivedTrackAConversationId = operatedConversationId;
        } else if (
          trackAAction === 'unarchive' &&
          operatedConversationId !== '' &&
          operatedConversationId === lastArchivedTrackAConversationId
        ) {
          lastArchivedTrackAConversationId = '';
        }
      }
      const sparse = compactResponse(payloadOut, { verbose });
      const out = okResult({
        ...sparse,
        _route: `conversation-service://track-a/${trackAAction}`,
        _scope: 'exec',
      });
      if (payloadOut.ok === false) out.isError = true;
      return out;
    }
    if (action === 'agyAssignTask') {
      const result = await assignCliTask({ sessionIds: payload.sessionIds, taskName: payload.taskName });
      return result.ok ? okResult(result) : failResult({ tool: toolName, ...result });
    }
    if (['dshSetAuto', 'dshPreview', 'dshTidy', 'dshAssignTask'].includes(action)) {
      const { workspaceRoot, value, sessionIds, taskName, previewId } = payload;
      const body = { action, workspaceRoot, value, sessionIds, taskName, previewId };
      const result = await callToolBridge('/bridge/sessions/manage', {
        scope: 'exec', method: 'POST', body, timeoutMs: 60_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      return okResult(result);
    }
    if (['list', 'dshList', 'dshSettings'].includes(action)) {
      const path = action === 'list' ? '/bridge/sessions/manage' : '/bridge/sessions/manage?action=' + action;
      const result = await callToolBridge(path, {
        scope: 'read',
        method: 'GET',
        timeoutMs: 30_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
      const sparse = compactResponse(action === 'dshList' ? await withParentTasks(result) : result, { verbose });
      return okResult({ ...sparse, _route: path, _scope: 'read' });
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
    const result = await callToolBridge('/bridge/sessions/manage', {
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
    const result = await callToolBridge('/bridge/handoff/draft', {
      scope: 'exec',
      method: 'POST',
      body,
      timeoutMs: 30_000,
      ...(callerTicket !== '' ? { callerTicket } : {}),
    });
    if (action === 'continue' && result?.ok) await linkCliHandoff(sourceSessionId, result.targetSessionId);
    const sparse = compactResponse(result, { verbose });
    return okResult({ ...sparse, _route: '/bridge/handoff/draft', _scope: 'exec' });
  }

  // --- Wave 3: gray-release pilots --------------------------------
  if (toolName === 'dsh_pilots') {
    const action =
      typeof payload.action === 'string' && payload.action.trim() !== ''
        ? payload.action.trim().toLowerCase()
        : 'status';
    const probe = readWaitTimingProbe();
    if (action !== 'status') {
      return failResult({
        tool: toolName,
        code: 'HOST_BUDGET_PROVE_UNAVAILABLE',
        error:
          'host budget calibration is fail-closed on this AGY client; no verified no-CDP prover is available',
      });
    }
    let bridgeSettings = null;
    let bridgeError = null;
    try {
      bridgeSettings = await callToolBridge('/bridge/settings', {
        scope: 'read',
        method: 'GET',
        timeoutMs: 15_000,
        ...(hostSignal ? { signal: hostSignal } : {}),
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
    } catch (error) {
      bridgeError = { code: error?.code || 'BRIDGE_ERROR', error: error?.message || String(error) };
    }
    const view =
      bridgeSettings && bridgeSettings.view && typeof bridgeSettings.view === 'object'
        ? bridgeSettings.view
        : {};
    const pilots =
      view.pilots && typeof view.pilots === 'object'
        ? view.pilots
        : bridgeSettings && bridgeSettings.settings && bridgeSettings.settings.pilots &&
            typeof bridgeSettings.settings.pilots === 'object'
          ? bridgeSettings.settings.pilots
          : {};
    const pilot = {};
    for (const [key, value] of Object.entries(pilots)) {
      pilot[key] =
        value === true ||
        (value && typeof value === 'object' && (value.effectiveActive === true || value.effectiveEnabled === true));
    }
    const payloadOut = {
      ok: true,
      action: 'status',
      product: 'tri',
      bridgeAvailable: Boolean(bridgeSettings),
      revision: Number.isInteger(bridgeSettings?.revision) ? bridgeSettings.revision : 0,
      pilots,
      pilot,
      waitSteerProbe: {
        ...probe,
        capabilityState: 'unverified',
        verified: false,
        effectiveActive: false,
        failClosed: true,
        reasonCode: 'STEER_PROBE_UNVERIFIED',
      },
      ...(bridgeError ? { bridgeError } : {}),
    };
    const sparse = compactResponse(payloadOut, { verbose });
    return okResult({ ...sparse, _route: '/bridge/settings', _scope: 'read' });
  }

  // --- MCP App 面板专用工具（app-only；完整 structuredContent，不稀疏裁剪） ---
  if (toolName === 'cli_app_list') {
    const listRes = await listCliSessions({
      query: typeof payload.query === 'string' ? payload.query : '',
      limit: payload.limit ?? 40,
      quick: payload.quick === true,
      byTask: payload.byTask === true,
      roots: discoverDefaultRoots(),
    });
    return {
      content: [
        {
          type: 'text',
          text: `Listed ${Array.isArray(listRes.sessions) ? listRes.sessions.length : 0} CLI sessions.`,
        },
      ],
      structuredContent: {
        ...listRes,
        modelOptions: CLI_MODEL_OPTIONS,
      },
    };
  }

  if (toolName === 'cli_app_get') {
    const detail = await getCliSessionDetail({
      conversationId: payload.conversationId,
      roots: discoverDefaultRoots(),
    });
    const ok = Boolean(detail && detail.ok === true);
    return {
      content: [
        {
          type: 'text',
          text: ok
            ? `Loaded ${detail.conversationId}`
            : (detail && detail.error) || 'Failed to load session',
        },
      ],
      structuredContent: {
        ok,
        selectedSession: ok ? detail : null,
        bridgeOnline: Boolean(detail && detail.bridgeOnline),
        ...(ok
          ? {}
          : {
              code: (detail && detail.code) || 'GET_FAILED',
              error: (detail && detail.error) || 'Failed to load session',
            }),
      },
      ...(ok ? {} : { isError: true }),
    };
  }

  if (toolName === 'cli_app_continue') {
    const res = await continueCliSession({
      conversationId: payload.conversationId,
      prompt: payload.prompt,
      model: payload.model,
      effort: payload.effort,
      cwd: payload.cwd,
    });
    const ok = Boolean(res && res.ok === true);
    return {
      content: [
        {
          type: 'text',
          text: ok
            ? res.text || `Done (${res.conversationId || 'cli session'})`
            : (res && res.error) || 'Failed to continue CLI session',
        },
      ],
      structuredContent: {
        ...(res && typeof res === 'object' ? res : { ok: false, error: 'invalid continue result' }),
        modelOptions: CLI_MODEL_OPTIONS,
      },
      ...(ok ? {} : { isError: true }),
    };
  }

  if (toolName === 'cli_app_usage') {
    let envelope = null;
    let failure = null;
    try {
      envelope = await callToolBridge('/bridge/cli-sessions', {
        scope: 'read',
        method: 'GET',
        timeoutMs: 10_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
    } catch (error) {
      failure = error;
    }
    const payloadOut = buildCliAppUsagePayload(envelope, failure);
    return {
      content: [
        {
          type: 'text',
          text: payloadOut.available
            ? `Quota 5h=${payloadOut.fiveHourPct ?? '—'}% 7d=${payloadOut.sevenDayPct ?? '—'}%`
            : `Quota unavailable${payloadOut.error ? `: ${payloadOut.error}` : ''}`,
        },
      ],
      structuredContent: { ...payloadOut, _route: '/bridge/cli-sessions', _scope: 'read' },
    };
  }

  if (toolName === 'cli_app_stats') {
    const windowLabel =
      typeof payload.window === 'string' && payload.window.trim() !== ''
        ? payload.window.trim()
        : '24h';
    let statusRes = null;
    let failure = null;
    try {
      statusRes = await callToolBridge('/bridge/status', {
        scope: 'read',
        method: 'GET',
        timeoutMs: 10_000,
        ...(callerTicket !== '' ? { callerTicket } : {}),
      });
    } catch (error) {
      failure = error;
    }
    const payloadOut = buildCliAppStatsPayload(statusRes, windowLabel, failure);
    return {
      content: [
        {
          type: 'text',
          text: payloadOut.stats
            ? `Bridge stats: cache ${Math.round(
                Number(payloadOut.stats.tokens?.cacheHitRate || 0) * 100,
              )}%`
            : `Bridge stats unavailable${payloadOut.error ? `: ${payloadOut.error}` : ''}`,
        },
      ],
      structuredContent: { ...payloadOut, _route: '/bridge/status', _scope: 'read' },
    };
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
    return dispatchCodexWait(toolName, route, payload, verbose, callerTicket, contextOptions);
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

  const result = await callToolBridge(route.path, {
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
  const body = error?.body && typeof error.body === 'object' && !Array.isArray(error.body) ? error.body : null;
  const revision =
    error?.revision ?? body?.revision ?? body?.actualRevision ?? body?.currentRevision;
  const field = error?.field ?? body?.field;
  const message = body?.message ?? body?.error ?? error?.message;
  return failResult({
    tool: toolName,
    code: error?.code ?? body?.code,
    status: error?.status,
    error: error?.message || String(error),
    body: error?.body,
    revision,
    field,
    message,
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

/** Bridge 设置入口：读取 Chunk B 产出的独立 settings.html，不再复用 cli-sessions.html。 */
function readSettingsAppHtml() {
  const target = process.env.DSH_SETTINGS_APP_HTML || SETTINGS_APP_HTML_PATH;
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
        name: 'Bridge 会话',
        description: 'DSH 会话流 + AGY/Codex 双 5h-7d 配额水位 + @[Quote] 引用面板',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { prefersBorder: false, csp: { connectDomains: [] } } },
      },
      {
        uri: SETTINGS_APP_URI,
        name: 'Bridge 设置',
        description: 'Bridge 统一设置面板：共享设置、预设切换与灰度开关',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { prefersBorder: false, csp: { connectDomains: [] } } },
      },
    ];
    // 桥离线时资源列表仍然可用：面板自带离线骨架，不因 401 而不显示。
    for (const resource of resources) {
      resource._meta = {
        ...resource._meta,
        'dsh-bridge/offline': !discovery.ok,
        ...(discovery.ok ? {} : { 'dsh-bridge/offlineCode': discovery.code }),
      };
    }
    return resources;
  },
  async onReadResource(uri) {
    if (uri !== APP_URI && uri !== SETTINGS_APP_URI) return null;
    return {
      contents: [
        {
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: uri === SETTINGS_APP_URI ? readSettingsAppHtml() : readAppHtml(),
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
