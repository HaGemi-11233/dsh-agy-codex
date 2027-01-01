#!/usr/bin/env node
/**
 * tri-codex-mcp.mjs -- zero-dependency stdio MCP client for @local/dsh-agy-codex.
 *
 * This file is the Codex-side thin client. It deliberately imports nothing from
 * the DSH plugin tree: only Node.js built-ins plus the single local helper
 * `./lib/wait-timeout.mjs`, so the client keeps working after it is copied out
 * of this repo (copy that helper along with this file).
 *
 * Transport:
 *   - Bridge talks: plain HTTP on loopback, authenticated with `x-bridge-secret`.
 *   - Codex talks: JSON-RPC 2.0 over stdio. BOTH `Content-Length: N\r\n\r\n<body>`
 *     frames and newline-delimited JSON (NDJSON) are accepted, and every response
 *     is written back in the framing its request arrived in.
 *
 * Scope routing (read < consult < exec):
 *   - readSecret    -> dsh_context, dsh_quote_session, dsh_wait, dsh_notify,
 *                      dsh_ask, dsh_approve, dsh_dialogue_library, tri_status,
 *                      dsh_read_batch, dsh_search
 *   - consultSecret -> agy_consult, agy_review, bridge_plan_chunks (zero hop)
 *   - execSecret    -> dsh_exec, dsh_create_session, dsh_send_message,
 *                      dsh_cancel_turn, dsh_dialogue_sync, dsh_dispatch_chunks
 *
 * Secrets never reach stdout, stderr or any tool result: only HTTP status codes
 * and the bridge's JSON body are surfaced. The exec tools are additionally
 * marked `"approval_mode": "prompt"` in .mcp.json, so the user sees a prompt on
 * the Codex side before any of them runs.
 */

import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyWaitFragmentBudget,
  clampWaitSegmentMs,
  isWaitRoute,
  resolveWaitDeadlineAt,
  resolveWaitFragmentBudget,
  waitOptions,
  WAIT_SEGMENT_MAX_MS,
  D2_WAIT_HTTP_FRAGMENT_MAX_MS,
  D2_WAIT_MAX_TOTAL_MS,
  D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS,
  resolveD2WaitBudget,
  resolveD2WaitFragmentBudget,
} from './lib/wait-timeout.mjs';
import {
  CALIBRATION_TIERS_SEC,
  beginBudgetCalibrationProbe,
  computeCodexD2WaitBudget,
  confirmBudgetCalibrationReceipt,
  hostBudgetProofPath,
  invalidateHostBudgetProof,
  loadHostBudgetProof,
} from './lib/host-budget.mjs';
import { compactResponse, isVerboseResponse } from './lib/sparse-response.mjs';
import { getMcpAnnotations } from './lib/tool-catalog.mjs';
import {
  AUTO_CONTINUE_TOTAL_BUDGET_CAP_MS,
  CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
  CLIENT_WAIT_TOTAL_BUDGET_MS,
  advanceBatchWaitCursors,
  createEconomyState,
  isAutoContinueEnabled,
  mergeWaitPayloads,
  paginateMessagePayload,
  prepareContextArgs,
  prepareWaitArgs,
  recordBatchDeliveredCursors,
  recordDeliveredCursor,
  shapeWaitResponse,
  shouldAutoContinueAgyWait,
  shouldAutoContinueBatchWait,
  shouldAutoContinueSessionWait,
  shouldAutoContinueWait,
} from './lib/economy-guard.mjs';

const SERVER_NAME = 'tri-codex-bridge';

/** Read the thin client version from its shipped Codex plugin manifest. */
function readServerVersion() {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'),
    );
    const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
    if (version) return version;
  } catch {
    /* fall through to the neutral default */
  }
  return '0.0.0';
}
const SERVER_VERSION = readServerVersion();
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

const BRIDGE_CLIENT_HEADER = `${SERVER_NAME}/${SERVER_VERSION}`;
const DISCOVERY_FILENAME = 'dsh-codex-client.json';

const READ_TIMEOUT_MS = 30_000;
const EXEC_TIMEOUT_MS = 300_000;
/**
 * 三层递增超时预算：业务最长等待 600s < Bridge HTTP 625s < MCP tool_timeout_sec 660s。
 * HTTP 层必须比业务等待晚放手，并留出 25s 传输余量，避免长等待被提前截断。
 */
const BRIDGE_HTTP_TIMEOUT_CAP_MS = 625_000;
const BRIDGE_HTTP_TIMEOUT_MARGIN_MS = 25_000;
const MAX_RESULT_CHARS = 24_000;

/** 进程级省流护栏状态：跨工具调用记住已交付游标与上次 liveTextPreview。 */
const economyState = createEconomyState();

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1']);

/* ------------------------------------------------------------------ *
 * Tool catalogue
 *
 * `scope` selects the discovery secret and is the only routing input.
 * `route` may be a fixed string or a function of the arguments (dsh_wait
 * switches to /bridge/wait-batch when `targets` is a non-empty array).
 * ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: 'dsh_context',
    scope: 'read',
    method: 'POST',
    route: '/bridge/context',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'DSH workspace context',
    description: 'Read workspace roots, sessions, health, optional transcript; read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace root.' },
        includeTranscript: { type: 'boolean', description: 'Include transcript.' },
        sessionId: { type: 'string', description: 'Session id.' },
        sinceSeq: { type: 'number', description: 'After seq.' },
        limit: { type: 'number', description: 'Max messages.' },
        maxMessageChars: { type: 'number', description: 'Override preview cap.' },
        messageSeq: { type: 'number', description: 'Message seq.' },
        messageOffset: { type: 'number', description: 'Offset.' },
        offset: { type: 'number', description: 'Alias.' },
        full: { type: 'boolean', description: 'Skip cursor and default cap.' },
      },
    },
  },
  {
    name: 'dsh_quote_session',
    scope: 'read',
    method: 'POST',
    route: '/bridge/quote',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Read a session by Session ID (DSH / AGY / Codex)',
    description: 'Read session dialogue or evidence by ID.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Session ID.' },
        provider: {
          type: 'string',
          enum: ['auto', 'dsh', 'agy', 'codex'],
          description: 'auto|dsh|agy|codex.',
        },
        view: {
          type: 'string',
          enum: ['dialogue', 'evidence', 'legacy'],
          description: 'dialogue|evidence|legacy.',
        },
        fromTurn: { type: 'integer', description: 'First turn (1+).' },
        toTurn: { type: 'integer', description: 'Last turn.' },
        turn: { type: 'integer', description: 'Single turn.' },
        maxChars: { type: 'integer', description: 'Text char budget.' },
        charOffset: { type: 'integer', minimum: 0, description: 'Pass nextCharOffset for the same range.' },
        workspaceRoot: { type: 'string', description: 'Owning workspace.' },
        grantToken: {
          type: 'string',
          description: 'One-shot cross-workspace grant token (user-confirmed only).',
        },
        grantMode: {
          type: 'string',
          enum: ['once', 'workspace'],
          description: 'once|workspace.',
        },
        startSeq: { type: 'number', description: 'Legacy first seq.' },
        endSeq: { type: 'number', description: 'Legacy last seq.' },
        maxBytes: { type: 'number', description: 'Legacy byte budget (<=16384).' },
      },
    },
  },
  {
    name: 'dsh_wait',
    scope: 'read',
    method: 'POST',
    route: (args) => (Array.isArray(args.targets) && args.targets.length > 0 ? '/bridge/wait-batch' : '/bridge/wait'),
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Wait for DSH turn end or inbox activity',
    description:
      'Wait for turn_end/inbox; do not poll dsh_context/tri_status; batch all_or_urgent uses /bridge/wait-batch.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Session id.' },
        askId: { type: 'string', description: 'Question id.' },
        approvalId: { type: 'string', description: 'Approval id.' },
        completionMarker: { type: 'string', description: 'Final line.' },
        sinceSeq: { type: 'number', description: 'After seq.' },
        messageSeq: { type: 'number', description: 'Message seq.' },
        messageOffset: { type: 'number', description: 'Offset.' },
        offset: { type: 'number', description: 'Alias.' },
        runId: { type: 'string' },
        chunkId: { type: 'string' },
        traceId: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Seconds (cap 270).' },
        timeoutMs: { type: 'number', description: 'Milliseconds.' },
        stallTimeoutMs: { type: 'number', description: 'Stall (ms).' },
        stallTimeoutSec: { type: 'number', description: 'Stall (s).' },
        returnWhen: {
          type: 'string',
          enum: ['all', 'any', 'all_or_urgent'],
          description: 'all|any|all_or_urgent.',
        },
        messagesMode: {
          type: 'string',
          enum: ['final_only', 'all'],
          description: 'final_only|all.',
        },
        waitId: { type: 'string', description: 'Waiter id.' },
        mode: { type: 'string', enum: ['all', 'any'], description: 'Legacy all|any.' },
        waitMode: {
          type: 'string',
          enum: ['legacy', 'turn_end'],
          description: 'turn_end (default) | legacy: while the turn runs, only a frozen stream counts as stalled.',
        },
        compactUnsettled: {
          type: 'boolean',
          description: 'Drop empty placeholders.',
        },
        targets: {
          type: 'array',
          items: { type: 'object' },
          description: 'Batch targets.',
        },
        maxConcurrency: { type: 'number', description: 'Concurrency cap.' },
      },
    },
  },
  {
    name: 'dsh_notify',
    scope: 'read',
    method: 'POST',
    route: '/bridge/notify',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Notify the DSH user',
    description: 'Post a notification to the DSH inbox; read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'Notification body.' },
        title: { type: 'string', description: 'Short title.' },
        level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'info|warn|error.' },
        taskId: { type: 'string', description: 'Bridge task id.' },
      },
    },
  },
  {
    name: 'dsh_ask',
    scope: 'read',
    method: 'POST',
    route: '/bridge/ask',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Ask the DSH user a question',
    description: 'Ask the DSH user, or answer an existing askId with reply.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string', description: 'Question text.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Answer choices.' },
        askId: { type: 'string', description: 'Existing question id.' },
        reply: { type: 'string', description: 'Answer text.' },
        taskId: { type: 'string', description: 'Bridge task id.' },
      },
    },
  },
  {
    name: 'dsh_approve',
    scope: 'read',
    method: 'POST',
    route: '/bridge/approve',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Answer a DSH approval request',
    description: 'Record allow/deny for approvalId.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['approvalId', 'decision'],
      properties: {
        approvalId: { type: 'string', description: 'Approval id (apr_*).' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'allow|deny.' },
        reason: { type: 'string', description: 'Reason shown to user.' },
      },
    },
  },
  {
    name: 'tri_status',
    scope: 'read',
    method: 'GET',
    route: '/bridge/status',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Unified bridge status',
    description: 'Bridge status and clientId.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'dsh_read_batch',
    scope: 'read',
    method: 'POST',
    route: '/bridge/readonly/read-batch',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Read workspace file slices',
    description: 'Read-only file slices/head/outline; rejects traversal/secrets; cap 4096 B.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        cwd: { type: 'string', description: 'Base dir inside workspace.' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              startLine: { type: 'number' },
              endLine: { type: 'number' },
              headLines: { type: 'number' },
              outlineOnly: { type: 'boolean' },
            },
          },
          description: 'Files: { path, startLine?, endLine?, headLines?, outlineOnly? }.',
        },
        maxTotalBytes: { type: 'number', description: 'Output cap (<=4096 B).' },
      },
    },
  },
  {
    name: 'dsh_search',
    scope: 'read',
    method: 'POST',
    route: '/bridge/readonly/search',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Search workspace text',
    description: 'Read-only multi-query text/regex search; compact hits; cap 4096 B.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['queries'],
      properties: {
        cwd: { type: 'string', description: 'Base dir inside workspace.' },
        queries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              pattern: { type: 'string' },
              regex: { type: 'boolean' },
              path: { type: 'string' },
              glob: { type: 'string' },
              maxHits: { type: 'number' },
            },
          },
          description: 'Queries: { pattern, regex?, path?, glob?, maxHits? }.',
        },
        maxTotalBytes: { type: 'number', description: 'Output cap (<=4096 B).' },
      },
    },
  },
  {
    name: 'agy_consult',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/peer/agy/consult',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Zero-hop consult with Antigravity',
    description: 'Zero-hop read-only AGY consult; async jobId default, collect via agy_wait; hopDepth must be 0.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        cwd: { type: 'string', description: 'Registered workspace.' },
        prompt: { type: 'string', description: 'Task for AGY.' },
        title: { type: 'string', description: 'AGY conversation title.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files to attach.' },
        async: { type: 'boolean', description: 'Default true; false for sync.' },
        requestId: { type: 'string', description: 'Idempotency key.' },
        jobId: { type: 'string', description: 'Poll existing job.' },
        hopDepth: { type: 'number', description: 'Must be 0.' },
        timeoutSec: { type: 'number', description: 'Sync turn budget (s).' },
        executionTimeoutSec: { type: 'number', description: 'Async wall budget (s, 900).' },
        stallTimeoutSec: { type: 'number', description: 'Async stall budget (s, 240).' },
      },
    },
  },
  {
    name: 'agy_review',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/peer/agy/review',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Zero-hop adversarial review with Antigravity',
    description: 'Zero-hop adversarial AGY review; async jobId default, collect via agy_wait; hopDepth 0.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        cwd: { type: 'string', description: 'Registered workspace.' },
        diffText: { type: 'string', description: 'Unified diff.' },
        requirementText: { type: 'string', description: 'Requirement.' },
        prompt: { type: 'string', description: 'Extra instruction.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files under review.' },
        async: { type: 'boolean', description: 'Default true; false for sync.' },
        requestId: { type: 'string', description: 'Idempotency key.' },
        jobId: { type: 'string', description: 'Poll existing job.' },
        hopDepth: { type: 'number', description: 'Must be 0.' },
        timeoutSec: { type: 'number', description: 'Turn budget (s).' },
        executionTimeoutSec: { type: 'number', description: 'Async wall budget (s, 900).' },
        stallTimeoutSec: { type: 'number', description: 'Async stall budget (s, 240).' },
      },
    },
  },
  {
    name: 'agy_status',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/peer/agy/status',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Report one async AGY job',
    description: 'Report async AGY job status without spending a turn.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Async job id.' },
      },
    },
  },
  {
    name: 'agy_wait',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/peer/agy/wait',
    timeoutMs: EXEC_TIMEOUT_MS,
    jobWait: true,
    title: 'Block on one async AGY job',
    description: 'Block on an async AGY job; timeout never cancels.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Async job id.' },
        timeoutMs: { type: 'number', description: 'Wait budget (ms).' },
        timeoutSec: { type: 'number', description: 'Wait budget (s).' },
      },
    },
  },
  {
    name: 'agy_cancel',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/peer/agy/cancel',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Cancel one async AGY job',
    description: 'Cancel an async AGY job and its registered PIDs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Async job id.' },
        reason: { type: 'string', description: 'Cancel reason.' },
      },
    },
  },
  {
    name: 'bridge_plan_chunks',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/plan-chunks',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Validate a multi-file chunk contract',
    description: 'Validate a chunk contract and return parallel waves.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chunks: {
          type: 'array',
          description: 'Chunks: { chunkId, ownedFiles[], readOnlyRefs[], verifyCmd, dependsOn[] }.',
          items: { type: 'object' },
        },
        contract: {
          type: 'object',
          description: 'Wrapper: { chunks, maxConcurrency }.',
          properties: {
            chunks: { type: 'array', items: { type: 'object' } },
            maxConcurrency: { type: 'number' },
          },
        },
        maxConcurrency: { type: 'number', description: 'Chunks per wave (3).' },
      },
    },
  },
  {
    name: 'dsh_exec',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/exec',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Run a workspace-scoped command in DSH',
    description:
      'Run workspace command (single approval; chain build/test + git diff --stat); async returns jobId+logPath.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', description: 'Workspace script.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Argv array, no shell.' },
        cwd: { type: 'string', description: 'Workspace dir.' },
        command: { type: 'string', description: 'Command instead of file.' },
        interpreter: { type: 'string', description: 'auto|node|powershell|python.' },
        timeoutSec: { type: 'number', description: 'Hard timeout (s, 60).' },
        maxOutputChars: { type: 'number', description: 'Capture cap (20000).' },
        async: { type: 'boolean', description: 'Run background; returns jobId + logPath.' },
        jobId: { type: 'string', description: 'Claim async job; with waitTimeoutMs blocks.' },
        waitTimeoutMs: { type: 'number', description: 'Claim wait (ms).' },
        taskId: { type: 'string', description: 'Bridge task id.' },
        execTicket: { type: 'string', description: 'Tier-B one-shot ticket.' },
      },
    },
  },
  {
    name: 'dsh_exec_status',
    scope: 'read',
    method: 'POST',
    route: '/v1/exec/status',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Read async exec job status',
    description:
      'Read-only exec job status/claim; pass jobId; optional waitTimeoutMs or action="wait".',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Async exec job id.' },
        waitTimeoutMs: { type: 'number', description: 'Optional bounded wait (ms).' },
        action: { type: 'string', description: 'Optional: status (default) | wait.' },
      },
    },
  },
  {
    name: 'dsh_create_session',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/session/create',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Create a DSH session',
    description: 'Create workspace-bound DSH session; cwd/workspaceRoot optional; waitTimeoutSec waits.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Working dir; pairs with workspaceRoot.' },
        workspaceRoot: { type: 'string', description: 'Workspace root; pairs with cwd.' },
        registerWorkspaceOnly: { type: 'boolean', description: 'Trust workspace without starting a session.' },
        sessionId: { type: 'string', description: 'Existing session to bind.' },
        threadOrConvId: { type: 'string', description: 'Host thread id.' },
        requestId: { type: 'string', description: 'Idempotency key.' },
        waitTimeoutSec: { type: 'number', description: 'Sync wait (0-150s).' },
        waitId: { type: 'string', description: 'Waiter id.' },
        title: { type: 'string', description: 'Session title.' },
        preset: { type: 'string', description: 'Agent preset.' },
        prompt: { type: 'string', description: 'First prompt.' },
      },
    },
  },
  {
    name: 'dsh_dispatch_chunks',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/chunks/dispatch',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Validate and dispatch chunks (Wave 0)',
    description: 'Validate and dispatch Wave 0 chunks under one approval; targets feed dsh_wait.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['chunks'],
      properties: {
        cwd: { type: 'string', description: 'Working dir.' },
        workspaceRoot: { type: 'string', description: 'Workspace root.' },
        threadOrConvId: { type: 'string', description: 'Host thread id.' },
        titlePrefix: { type: 'string', description: 'Title prefix.' },
        maxConcurrency: { type: 'number', description: 'Wave 0 concurrency (3).' },
        chunks: {
          type: 'array',
          description: 'Chunks; each { chunkId, ownedFiles[], prompt, ... }.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['chunkId', 'ownedFiles', 'prompt'],
            properties: {
              chunkId: { type: 'string' },
              ownedFiles: { type: 'array', items: { type: 'string' } },
              readOnlyRefs: { type: 'array', items: { type: 'string' } },
              verifyCmd: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              prompt: { type: 'string' },
              title: { type: 'string' },
              sessionId: { type: 'string' },
              cwd: { type: 'string' },
              workspaceRoot: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'dsh_send_message',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/session/send',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Send a message to a DSH session',
    description: 'Send text to a DSH session (exec secret + approval).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Target session id.' },
        text: { type: 'string', description: 'Message body.' },
        message: { type: 'string', description: 'Alias of text.' },
        prompt: { type: 'string', description: 'Deprecated alias of text.' },
        mode: { type: 'string', enum: ['auto', 'steer', 'queue'], description: 'auto|steer|queue.' },
      },
    },
  },
  {
    name: 'dsh_cancel_turn',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/session/cancel',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Cancel a DSH turn',
    description: 'Cancel an in-flight bridge-owned turn (exec secret + approval).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Session id.' },
        turnId: { type: 'string', description: 'Turn id.' },
        reason: { type: 'string', description: 'Cancel reason.' },
      },
    },
  },
  {
    name: 'dsh_dialogue_library',
    scope: 'read',
    method: (args) => (dialogueLibraryAction(args) === 'status' ? 'GET' : 'POST'),
    route: (args, options) => dialogueLibraryRoute(args, options),
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Dialogue library (list / search / status)',
    description: 'Dialogue library list/search/status; entries feed dsh_quote_session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'status'], description: 'list|search|status.' },
        query: { type: 'string', description: 'Search text.' },
        providers: { type: 'array', items: { type: 'string' }, description: 'Provider ids.' },
        scope: {
          type: 'string',
          enum: ['current', 'allowed', 'all'],
          description: 'Current workspace by default.',
        },
        status: { type: 'string', description: 'Library status filter.' },
        searchableOnly: { type: 'boolean', description: 'Searchable only.' },
        role: { type: 'string', enum: ['user', 'assistant'], description: 'user|assistant.' },
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Session ids.' },
        sinceMs: { type: 'number', description: 'Lower epoch ms.' },
        untilMs: { type: 'number', description: 'Upper epoch ms.' },
        limit: { type: 'number', description: 'Page size (20, max 100).' },
        cursor: { type: 'string', description: 'Pagination cursor.' },
        jobId: { type: 'string', description: 'Sync job id.' },
        currentWorkspace: { type: 'string', description: 'Scope=current root.' },
        verbose: { type: 'boolean', default: false, description: 'Full payload.' },
      },
    },
  },
  {
    name: 'dsh_dialogue_sync',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/dialogue-library/sync',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Sync the dialogue library',
    description: 'Start dialogue-library sync (exec secret + approval); returns 202 + jobId.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        providers: { type: 'array', items: { type: 'string' }, description: 'Provider ids.' },
        sinceMs: { type: 'number', description: 'Lower epoch ms.' },
        limit: { type: 'number', description: 'Max sessions/provider.' },
        concurrency: { type: 'number', description: 'Workers (2).' },
        verbose: { type: 'boolean', default: false, description: 'Full payload.' },
      },
    },
  },
  {
    // Host-budget calibration (D-2) is a local action: no bridge route and no
    // business side effects.  It is still scoped `exec` so the host asks the
    // user before a real calibration wait starts.
    name: 'dsh_pilots',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/pilots',
    timeoutMs: READ_TIMEOUT_MS,
    title: 'Host budget pilot (D-2)',
    description: 'Host-budget status/calibration for long dsh_wait.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'calibrate_host_budget', 'confirm_host_budget', 'invalidate_host_budget'],
          description: 'status or host-budget action.',
        },
        tierSec: { type: 'number', enum: [75, 180, 300, 600], description: 'Tier (s).' },
        probeId: { type: 'string', description: 'Probe id.' },
        challenge: { type: 'string', description: 'One-time challenge.' },
      },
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
      description: 'Full payload.',
    };
  }
}

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/* ------------------------------------------------------------------ *
 * Dialogue-library routing
 *
 * One tool, three endpoints: `action` decides where the call goes and is
 * never forwarded as a business field. `status` is a GET, so its filters
 * ride the query string instead of a body.
 * ------------------------------------------------------------------ */

/** The three `dsh_dialogue_library` actions; anything else means `list`. */
const DIALOGUE_ACTIONS = Object.freeze(['list', 'search', 'status']);

/** @param {Record<string, unknown>} args */
function dialogueLibraryAction(args) {
  const raw = args && typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  return DIALOGUE_ACTIONS.includes(raw) ? raw : 'list';
}

/**
 * Build `dsh_dialogue_library`'s route, including the status query string.
 *
 * @param {Record<string, unknown>} args
 * @param {{ verbose?: boolean }} [options]
 * @returns {string}
 */
function dialogueLibraryRoute(args, options = {}) {
  const action = dialogueLibraryAction(args);
  if (action === 'search') return '/bridge/dialogue-library/search';
  if (action !== 'status') return '/bridge/dialogue-library/list';

  const pairs = [];
  const add = (key, value) => {
    if (value === undefined || value === null || value === '') return;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  add('scope', args.scope);
  add('currentWorkspace', args.currentWorkspace);
  add('jobId', args.jobId);
  if (options.verbose === true) pairs.push('verbose=true');
  return `/bridge/dialogue-library/status${pairs.length === 0 ? '' : `?${pairs.join('&')}`}`;
}

/* ------------------------------------------------------------------ *
 * Discovery file
 * ------------------------------------------------------------------ */

/**
 * Resolution order (highest first):
 *   1. DSH_CODEX_CLIENT_FILE
 *   2. $DSH_BRIDGE_DSH_HOME/dsh-codex-client.json
 *   3. ~/.dsh/dsh-codex-client.json
 */
function discoveryFilePath() {
  const explicit = process.env.DSH_CODEX_CLIENT_FILE;
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim());

  const homeOverride = process.env.DSH_BRIDGE_DSH_HOME;
  if (typeof homeOverride === 'string' && homeOverride.trim() !== '') {
    return path.join(path.resolve(homeOverride.trim()), DISCOVERY_FILENAME);
  }

  return path.join(os.homedir(), '.dsh', DISCOVERY_FILENAME);
}

/** @param {unknown} host */
function normalizeLoopback(host) {
  const normalized = String(host ?? '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(normalized)) {
    throw new Error(`NON_LOOPBACK_DISCOVERY: refusing to talk to ${normalized || String(host)}`);
  }
  return normalized;
}

let discoveryCache = new Map();
const requestInflight = new Map();
const requestCompleted = new Map();
const HOT_RESTART_DEDUPE_TTL_MS = 30_000;
const HOT_RESTART_DEDUPE_MAX = 200;
let lastBootId = '';
let lastReconnect = null;

function statSignature(stat) {
  return `${stat.mtimeMs}:${stat.size}`;
}

function discoveryTopologyKey(discovery) {
  if (!discovery) return '';
  return [
    discovery.baseUrl || '',
    discovery.bootId || '',
    discovery.readSecret || '',
    discovery.consultSecret || '',
    discovery.execSecret || '',
  ].join('|');
}

function hotRestartTopologyChanged(previous, current) {
  return Boolean(previous && current && discoveryTopologyKey(previous) !== discoveryTopologyKey(current));
}

function clearBootScopedState() {
  // In-flight promises stay registered so duplicate requests at the restart
  // instant coalesce with the request already performing self-healing.
  requestCompleted.clear();
}

function noteHotRestart(previous, current) {
  lastReconnect = {
    reconnected: true,
    previousBootId: previous?.bootId || '',
    currentBootId: current?.bootId || '',
    at: Date.now(),
  };
  return lastReconnect;
}

function observeDiscoveryChange(previous, current) {
  if (!hotRestartTopologyChanged(previous, current)) return null;
  clearBootScopedState();
  return noteHotRestart(previous, current);
}

function readDiscoveryFresh() {
  const file = discoveryFilePath();
  let raw;
  let stat = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
  } catch (error) {
    throw new Error(`BRIDGE_DISCOVERY_MISSING: ${file} (${error && error.code ? error.code : 'read error'})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`BRIDGE_DISCOVERY_INVALID: ${file} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('BRIDGE_DISCOVERY_INVALID: discovery payload is not an object');
  }

  let baseUrl;
  if (typeof parsed.url === 'string' && parsed.url.trim() !== '') {
    let parsedUrl;
    try {
      parsedUrl = new URL(parsed.url.trim());
    } catch {
      throw new Error('BRIDGE_DISCOVERY_INVALID: discovery.url is not a URL');
    }
    if (parsedUrl.protocol !== 'http:') throw new Error('BRIDGE_DISCOVERY_INVALID: discovery.url must be http://');
    const host = normalizeLoopback(parsedUrl.hostname);
    baseUrl = `http://${host}:${parsedUrl.port || 80}`;
  } else {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('BRIDGE_DISCOVERY_INVALID: discovery.port must be an integer 1..65535');
    }
    const host = normalizeLoopback(parsed.host || '127.0.0.1');
    baseUrl = `http://${host}:${port}`;
  }

  const readSecret = typeof parsed.readSecret === 'string' ? parsed.readSecret : '';
  const consultSecret = typeof parsed.consultSecret === 'string' ? parsed.consultSecret : '';
  const execSecret = typeof parsed.execSecret === 'string' ? parsed.execSecret : '';
  const bootId =
    typeof parsed.bootId === 'string' && parsed.bootId.trim() !== ''
      ? parsed.bootId.trim()
      : typeof parsed.instanceId === 'string'
        ? parsed.instanceId.trim()
        : '';

  const rawPilots =
    parsed.pilots && typeof parsed.pilots === 'object' && !Array.isArray(parsed.pilots)
      ? parsed.pilots
      : {};

  return {
    file,
    baseUrl,
    bootId,
    mtimeMs: stat ? stat.mtimeMs : 0,
    signature: stat ? statSignature(stat) : '',
    clientId: typeof parsed.clientId === 'string' ? parsed.clientId : '',
    requireServerTicket: parsed.requireServerTicket === true,
    registrationSecret: typeof parsed.registrationSecret === 'string' ? parsed.registrationSecret : '',
    readSecret,
    consultSecret,
    execSecret,
    // Bridge-side pilot switches are consulted only by the D-2 dsh_wait path.
    pilots: {
      codexLongWait: rawPilots.codexLongWait === true,
    },
  };
}

/**
 * Return the cached discovery; `{ force: true }` discards it and re-reads the
 * file. Normal requests never pay a stat+read until a failure proves the
 * bridge restarted or the credential went stale.
 */
function loadDiscovery(options = {}) {
  const force = options && options.force === true;
  const file = discoveryFilePath();
  const existing = discoveryCache.get(file);
  if (!force && existing) return existing.discovery;

  const fresh = readDiscoveryFresh();
  if (existing) observeDiscoveryChange(existing.discovery, fresh);
  discoveryCache.set(file, {
    discovery: fresh,
    mtimeMs: fresh.mtimeMs,
    signature: fresh.signature,
    bootId: fresh.bootId,
  });
  if (fresh.bootId) lastBootId = fresh.bootId;
  return fresh;
}

/** Test/diagnostic view: no secrets are exposed. */
export function getBridgeHotRestartState() {
  const file = discoveryFilePath();
  const cached = discoveryCache.get(file);
  return {
    file,
    cached: Boolean(cached),
    bootId: cached?.bootId || '',
    lastBootId,
    mtimeMs: cached?.mtimeMs ?? null,
    signature: cached?.signature || '',
    lastReconnect: lastReconnect ? { ...lastReconnect } : null,
    inflight: requestInflight.size,
    completed: requestCompleted.size,
  };
}

/** Test isolation helper: clear cached discovery and dedupe windows. */
export function resetBridgeHotRestartState() {
  discoveryCache = new Map();
  requestInflight.clear();
  requestCompleted.clear();
  lastBootId = '';
  lastReconnect = null;
}

/* ------------------------------------------------------------------ *
 * D-2 host budget identity
 *
 * `connectionEpoch` is minted per MCP connection (re-initialize mints a new
 * one), so a proof can never survive a new host connection.  The host
 * fingerprint covers the declared host timeout plus the host/platform
 * identity: a declaration is shown to the user but never trusted as proof.
 * ------------------------------------------------------------------ */

function readDeclaredHostBudgetMs() {
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL('../.mcp.json', import.meta.url), 'utf8'));
    const seconds = Number(manifest?.mcpServers?.tri_bridge?.tool_timeout_sec);
    if (Number.isFinite(seconds) && seconds > 0) return Math.floor(seconds * 1000);
  } catch {
    /* fall through to the shipped ladder's declared value */
  }
  return 660_000;
}

const DECLARED_HOST_BUDGET_MS = readDeclaredHostBudgetMs();
let connectionEpoch = '';
let hostFingerprint = '';

function computeHostFingerprint(initializeParams = {}) {
  const params =
    initializeParams && typeof initializeParams === 'object' ? initializeParams : {};
  const clientInfo =
    params.clientInfo && typeof params.clientInfo === 'object' ? params.clientInfo : {};
  const material = JSON.stringify({
    host: 'codex',
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    clientName: typeof clientInfo.name === 'string' ? clientInfo.name : '',
    clientVersion: typeof clientInfo.version === 'string' ? clientInfo.version : '',
    protocolVersion:
      typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
    declaredBudgetMs: DECLARED_HOST_BUDGET_MS,
  });
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

function ensureConnectionIdentity() {
  if (connectionEpoch === '' || hostFingerprint === '') {
    connectionEpoch = `epoch_${randomUUID()}`;
    hostFingerprint = computeHostFingerprint({});
  }
  return { connectionEpoch, hostFingerprint };
}

function beginNewConnection(initializeParams) {
  connectionEpoch = `epoch_${randomUUID()}`;
  hostFingerprint = computeHostFingerprint(initializeParams);
  try {
    invalidateHostBudgetProof({
      runtimeDir: clientRuntimeDir(),
      now: Date.now(),
      reason: 'mcp_initialize',
    });
  } catch {
    /* a stale proof must never block initialize */
  }
  return { connectionEpoch, hostFingerprint };
}

function clientRuntimeDir() {
  const override = process.env.DSH_CODEX_RUNTIME_DIR;
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim());
  return path.dirname(path.resolve(discoveryFilePath()));
}

function codexLongWaitPilotFromEnv(env = process.env) {
  const raw = env ? env.DSH_BRIDGE_PILOT_CODEX_LONG_WAIT : undefined;
  if (raw === undefined || raw === null) return false;
  return new Set(['1', 'true', 'on', 'yes', 'enabled']).has(String(raw).trim().toLowerCase());
}

function isD2LongWaitActive(discovery, env = process.env) {
  return codexLongWaitPilotFromEnv(env) || discovery?.pilots?.codexLongWait === true;
}

function invalidateClientHostBudget(reason) {
  try {
    invalidateHostBudgetProof({ runtimeDir: clientRuntimeDir(), now: Date.now(), reason });
  } catch {
    /* invalidation is best-effort */
  }
}

/**
 * Exact scope -> secret. There is deliberately NO cross-scope fallback: a
 * discovery file missing `consultSecret` must fail closed instead of silently
 * borrowing the read key (which the server then rejects with 403).
 *
 * @param {ReturnType<typeof loadDiscovery>} discovery
 * @param {'read'|'consult'|'exec'} scope
 */
function secretForScope(discovery, scope) {
  const key = scope === 'exec' ? 'execSecret' : scope === 'consult' ? 'consultSecret' : 'readSecret';
  const secret = discovery[key];
  if (typeof secret !== 'string' || secret.trim() === '') {
    throw new Error(`BRIDGE_SECRET_MISSING: discovery file has no ${key}`);
  }
  return secret;
}

/* ------------------------------------------------------------------ *
 * Loopback HTTP transport
 * ------------------------------------------------------------------ */

/**
 * Stable per-process fallback identity: generated once when the MCP process
 * starts and reused for its lifetime so R4 caller checks and job ownership
 * stay coherent even when the host provides no session env.
 */
const PROCESS_CALLER_SESSION_ID = `mcp-codex-${process.pid}-${randomUUID().slice(0, 8)}`;

/**
 * Trusted caller session identity from the Codex host environment. Never read
 * from tool arguments; when no host identity exists, fall back to this MCP
 * process's stable session id instead of sending an empty value.
 *
 * @param {Record<string, string | undefined>} [env]
 */
function callerSessionId(env = process.env) {
  for (const key of [
    'CODEX_THREAD_ID',
    'CODEX_SESSION_ID',
    'CODEX_CONVERSATION_ID',
    'DSH_CALLER_SESSION_ID',
    'DSH_BRIDGE_CALLER_SESSION_ID',
  ]) {
    const value = typeof env?.[key] === 'string' ? env[key].trim() : '';
    if (value !== '') return value;
  }
  return PROCESS_CALLER_SESSION_ID;
}

/**
 * @param {ReturnType<typeof loadDiscovery>} discovery
 * @param {'GET'|'POST'} method
 * @param {string} routePath
 * @param {string} secret
 * @param {Record<string, unknown>} payload
 * @param {number} timeoutMs
 * @returns {Promise<{status: number, text: string}>}
 */
/* Correlate each server-to-client MCP question with the invoking tool call.
 * Neither the offer nor the registration credential is part of the tool schema. */
const toolContext = new AsyncLocalStorage();
const activeCalls = new Map();
const questions = new Map();
const pendingTrust = new Map();
let supportsForms = false;

function askWorkspaceTrust(root, context) {
  if (context.signal.aborted) return Promise.resolve(false);
  const id = 'workspace-' + randomUUID();
  return new Promise((resolve) => {
    const cancel = () => finish(false);
    function finish(accepted) {
      if (!questions.delete(id)) return;
      clearTimeout(timer);
      context.signal.removeEventListener('abort', cancel);
      resolve(accepted);
    }
    const timer = setTimeout(cancel, 90_000);
    questions.set(id, finish);
    context.signal.addEventListener('abort', cancel, { once: true });
    writeFrame({
      jsonrpc: '2.0', id, method: 'elicitation/create',
      params: {
        mode: 'form',
        message: [
          '是否信任这个 DSH 工作区？',
          root,
          'DSH 会记住这个目录。已获执行权限的桥接客户端可在此目录及其子目录运行命令，后续执行仍需审批。',
        ].join(String.fromCharCode(10, 10)),
        requestedSchema: {
          type: 'object',
          properties: { trust: { type: 'boolean', title: '信任并登记此目录', default: false } },
          required: ['trust'],
        },
      },
    }, context.framing);
  });
}

function createBridgeAbortError() {
  const error = new Error('BRIDGE_REQUEST_CANCELLED: request aborted by host');
  error.name = 'AbortError';
  error.code = 'BRIDGE_REQUEST_CANCELLED';
  error.aborted = true;
  return error;
}

/** Wait-shaped routes must never share one cancellation domain. */
function isWaitLikeRoute(routePath) {
  const pathname = String(routePath ?? '').split('?')[0];
  return isWaitRoute(pathname) || /\/wait$/.test(pathname);
}

async function sendDiscoveryRequest(discovery, method, routePath, secret, payload, timeoutMs, signal) {
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  const ui = toolContext.getStore();
  const eligible = discovery.registrationSecret && method === 'POST' && !payload?.jobId &&
    (routePath === '/bridge/exec' || routePath === '/bridge/session/create' || routePath === '/bridge/workspace/register') &&
    (payload?.cwd || payload?.workspaceRoot);
  if (!eligible) return sendRawRequest(discovery, method, routePath, secret, payload, timeoutMs, {}, signal);
  const auth = { 'x-bridge-registration-secret': discovery.registrationSecret };
  const { cwd, workspaceRoot, file, callerSessionId } = payload;
  const check = await sendRawRequest(discovery, 'POST', '/bridge/workspace/prepare', secret,
    { cwd, workspaceRoot, file, callerSessionId }, 25_000, auth, signal);
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  if (check.status !== 200) return check;
  const offer = JSON.parse(check.text).offer;
  const denied = (code, error) => ({ status: 403, text: JSON.stringify({ ok: false, code, error }) });
  if (ui?.signal.aborted) return denied('WORKSPACE_CANCELLED', '已取消本次操作。');
  if (!offer) return sendRawRequest(discovery, method, routePath, secret, payload, timeoutMs, {}, signal);
  if (!supportsForms || !ui || typeof offer.root !== 'string' || typeof offer.id !== 'string') {
    return denied('WORKSPACE_CONFIRMATION_REQUIRED', '当前客户端不支持对话内确认。请在支持提问的 Codex 中重试，或在 DSH 中登记工作区。');
  }
  const key = JSON.stringify([discovery.bootId, callerSessionId, offer.root]);
  let decision = pendingTrust.get(key);
  if (!decision) {
    decision = askWorkspaceTrust(offer.root, ui).finally(() => pendingTrust.delete(key));
    pendingTrust.set(key, decision);
  }
  if (!await decision || ui.signal.aborted) {
    return denied('WORKSPACE_TRUST_DECLINED', '未登记工作区，本次操作已取消。');
  }
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  return sendRawRequest(discovery, method, routePath, secret, payload, timeoutMs,
    { ...auth, 'x-bridge-registration-id': offer.id }, signal);
}

function sendRawRequest(discovery, method, routePath, secret, payload, timeoutMs, extraHeaders = {}, signal) {
  if (signal && signal.aborted === true) return Promise.reject(createBridgeAbortError());
  const baseUrl = discovery.baseUrl;
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(routePath, baseUrl);
    } catch {
      reject(new Error(`BRIDGE_URL_INVALID: ${routePath} against ${baseUrl}`));
      return;
    }

    const body = method === 'GET' ? null : Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
    let request = null;
    let timer = null;
    let settled = false;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      const error = createBridgeAbortError();
      settleReject(error);
      try {
        request?.destroy(error);
      } catch {
        /* the socket may already be gone */
      }
    };

    request = http.request(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method,
        agent: false,
        headers: {
          accept: 'application/json',
          ...extraHeaders,
          'x-bridge-secret': secret,
          'x-dsh-bridge-client': BRIDGE_CLIENT_HEADER,
          'x-bridge-caller-session': callerSessionId(process.env),
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          settleResolve({ status: response.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') });
        });
        response.on('error', (error) => settleReject(error));
      },
    );

    timer = setTimeout(() => {
      const error = new Error('BRIDGE_TIMEOUT: bridge did not answer in time');
      settleReject(error);
      request.destroy(error);
    }, Math.max(1000, Number(timeoutMs) || READ_TIMEOUT_MS));
    timer.unref?.();

    request.on('error', (error) => {
      settleReject(signal && signal.aborted === true ? createBridgeAbortError() : error);
    });
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted === true) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    request.end(body ?? undefined);
  });
}

function isReconnectNetworkFailure(error) {
  const codes = [error?.code, error?.cause?.code].filter(Boolean);
  if (codes.some((code) => ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code))) {
    return true;
  }
  return /socket hang up/i.test(String(error?.message || ''));
}

function isSafeBridgeRequest(scope, method, routePath) {
  if (method === 'GET' || method === 'HEAD') return true;
  if (scope === 'read') return true;
  const pathname = String(routePath).split('?')[0];
  if (scope === 'consult' && /^\/bridge\/peer\/[^/]+\/(?:status|wait)$/.test(pathname)) return true;
  if (pathname === '/v1/exec/status') return true;
  return false;
}

function requestIdOfPayload(payload) {
  return payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.requestId === 'string'
    ? payload.requestId.trim()
    : '';
}

function hotRestartBodyDigest(method, payload) {
  if (method === 'GET' || method === 'HEAD' || payload === undefined) return '';
  let text;
  try {
    text = JSON.stringify(payload);
  } catch {
    text = String(payload);
  }
  return createHash('sha1').update(String(text)).digest('hex');
}

function attachHotRestartMetadata(value, info) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  for (const [key, fieldValue] of Object.entries(info)) {
    try {
      Object.defineProperty(value, key, {
        value: fieldValue,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      /* state still records the reconnect */
    }
  }
  return value;
}

function buildUnsafeHotRestartError(previous, current, routePath, original) {
  const previousBootId = previous?.bootId || '';
  const currentBootId = current?.bootId || '';
  const message =
    `Bridge restarted (boot ${previousBootId || 'unknown'} -> ${currentBootId || 'unknown'}); ` +
    `refusing to resend non-idempotent request ${routePath} without a requestId`;
  const error = new Error(message);
  error.code = 'BRIDGE_RECONNECTED_UNSAFE_RETRY';
  error.reconnected = true;
  error.retryable = true;
  error.previousBootId = previousBootId;
  error.currentBootId = currentBootId;
  error.route = routePath;
  error.status = original?.status;
  error.body = {
    ok: false,
    code: 'BRIDGE_RECONNECTED_UNSAFE_RETRY',
    error: message,
    reconnected: true,
    retryable: true,
    previousBootId,
    currentBootId,
    route: routePath,
    ...(original?.status ? { status: original.status } : {}),
  };
  return error;
}

async function performBridgeRequest(scope, method, routePath, payload, timeoutMs, requestId, signal) {
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  const idempotent = requestId !== '' || isSafeBridgeRequest(scope, method, routePath);
  const discovery = loadDiscovery();
  const secret = secretForScope(discovery, scope);

  let response;
  try {
    response = await sendDiscoveryRequest(discovery, method, routePath, secret, payload, timeoutMs, signal);
  } catch (error) {
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    if (!isReconnectNetworkFailure(error)) throw error;
    return retryAfterHotRestart(
      discovery,
      scope,
      method,
      routePath,
      payload,
      timeoutMs,
      requestId,
      idempotent,
      error,
      null,
      signal,
    );
  }

  if (response.status !== 401) return response;
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  return retryAfterHotRestart(
    discovery,
    scope,
    method,
    routePath,
    payload,
    timeoutMs,
    requestId,
    idempotent,
    { status: 401 },
    response,
    signal,
  );
}

async function retryAfterHotRestart(
  discovery,
  scope,
  method,
  routePath,
  payload,
  timeoutMs,
  requestId,
  idempotent,
  originalError,
  originalResponse = null,
  signal,
) {
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  let fresh;
  try {
    fresh = loadDiscovery({ force: true });
  } catch {
    if (originalResponse) return originalResponse;
    throw originalError;
  }
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  if (!hotRestartTopologyChanged(discovery, fresh)) {
    if (originalResponse) return originalResponse;
    throw originalError;
  }

  const info = {
    reconnected: true,
    previousBootId: discovery.bootId || '',
    currentBootId: fresh.bootId || '',
  };
  if (!idempotent) {
    throw buildUnsafeHotRestartError(discovery, fresh, routePath, originalError);
  }
  if (signal && signal.aborted === true) throw createBridgeAbortError();

  try {
    const retried = await sendDiscoveryRequest(
      fresh,
      method,
      routePath,
      secretForScope(fresh, scope),
      payload,
      timeoutMs,
      signal,
    );
    return attachHotRestartMetadata(retried, info);
  } catch (retryError) {
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    if (retryError && typeof retryError === 'object') {
      retryError.reconnected = true;
      retryError.previousBootId = info.previousBootId;
      retryError.currentBootId = info.currentBootId;
    }
    throw retryError;
  }
}

async function requestBridge(scope, method, routePath, payload, timeoutMs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const signal = opts.signal;
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  const requestId = requestIdOfPayload(payload);
  const idempotent = requestId !== '' || isSafeBridgeRequest(scope, method, routePath);
  const file = discoveryFilePath();
  const digest = hotRestartBodyDigest(method, payload);
  const dedupeAllowed = opts.dedupe !== false && !isWaitLikeRoute(routePath);
  let dedupeKey = '';
  if (dedupeAllowed) {
    const caller = callerSessionId();
    if (requestId !== '') {
      dedupeKey = `rid|${file}|${caller}|${requestId}|${method}|${routePath}|${digest}`;
    } else if (idempotent) {
      dedupeKey = `safe|${file}|${caller}|${method}|${routePath}|${digest}`;
    }
  }

  if (dedupeKey !== '') {
    const active = requestInflight.get(dedupeKey);
    if (active) return active;
    if (requestId !== '') {
      const cached = requestCompleted.get(dedupeKey);
      if (cached) {
        if (Date.now() - cached.at <= HOT_RESTART_DEDUPE_TTL_MS) return cached.value;
        requestCompleted.delete(dedupeKey);
      }
    }
  }

  const task = performBridgeRequest(scope, method, routePath, payload, timeoutMs, requestId, signal);
  if (dedupeKey !== '') {
    requestInflight.set(dedupeKey, task);
    const cleanup = () => {
      if (requestInflight.get(dedupeKey) === task) requestInflight.delete(dedupeKey);
    };
    task.then(cleanup, cleanup);
    // Async submissions are already idempotent at the server. A fresh retry
    // must see the current job state, including released session locks.
    if (requestId !== '' && !(payload?.async === true && routePath.startsWith('/bridge/peer/'))) {
      task.then(
        (value) => {
          if (value.status < 200 || value.status >= 300 || parseBridgeJsonResponse(value)?.ok === false) return;
          requestCompleted.set(dedupeKey, { at: Date.now(), value });
          while (requestCompleted.size > HOT_RESTART_DEDUPE_MAX) {
            const oldest = requestCompleted.keys().next().value;
            if (oldest === undefined) break;
            requestCompleted.delete(oldest);
          }
        },
        () => {},
      );
    }
  }
  return task;
}

// The server receipt describes the complete HTTP reply. The MCP page may
// contain less, so expose only cursors the recipient can safely resume from.
function pageWaitReply(reply, options) {
  let page = paginateMessagePayload(reply, options);
  if (!page.truncated) return page;
  const batch = Array.isArray(reply.results);
  const count = batch ? reply.results.length : 1;
  // Leave space for the continuation instructions and per-target flags.
  page = paginateMessagePayload(reply, { ...options, maxChars: Math.max(1, options.maxChars - 200 - count * 72) });
  const output = page.payload;
  output.truncated = true;
  output.resumeHint = 'Retry dsh_wait for the truncated sessionId with sinceSeq=nextSeq. For a split message use messageSeq and messageOffset=nextOffset.';
  const rows = batch ? output.results : [output];
  for (const [index, row] of rows.entries()) {
    const original = batch ? reply.results[index] : reply;
    const delivered = batch ? page.delivered.results[index] : page.delivered;
    if (!Array.isArray(original?.messages) || original.messages.length === delivered?.messages?.length) continue;
    const cursor = output.targetCursors?.[index];
    const sinceSeq = cursor?.sinceSeq ?? row.sinceSeqUsed ?? row.sinceSeq ?? 0;
    const nextSeq = row.running ? sinceSeq : Math.max(sinceSeq, ...delivered.messages.map((m) => Number(m?.seq) || 0));
    row.nextSeq = nextSeq;
    row.messagesTruncated = true;
    if (cursor) cursor.nextSeq = nextSeq;
  }
  return page;
}

/** @param {unknown} text */
function truncateForOutput(text) {
  const source = String(text ?? '');
  if (source.length <= MAX_RESULT_CHARS) return source;
  return `${source.slice(0, MAX_RESULT_CHARS)}\n[...truncated: ${source.length - MAX_RESULT_CHARS} more chars]`;
}

/** @param {unknown} text @param {boolean} [isError] */
function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: truncateForOutput(text) }], isError };
}

/**
 * `dsh_quote_session` 的 dialogue 成功回包：默认摘掉 `turns` 数组。
 *
 * `turns` 是逐轮偏移元数据，正文（`text`）里已经有同样的对话内容，默认再带一份
 * 纯属重复 token。这里只做一件事：从**已稀疏化**的 payload 里删掉 `turns`，
 * `text` 与其余字段（含 `nextLine` / `nextTurn`）全部保留。
 *
 * 硬约束：`HTTP <status>\n<JSON>` 的序列化形态完全不变——本函数只返回新的
 * payload 对象，绝不把回包降级成纯文本。
 *
 * `verbose: true` 或 `DSH_BRIDGE_VERBOSE_RESPONSE=1` 时原样返回，保留 `turns`。
 *
 * @param {unknown} payload 已稀疏化的桥回包
 * @param {{ tool?: string, verbose?: boolean }} [options]
 * @returns {unknown}
 */
function compactQuotePayload(payload, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.tool !== 'dsh_quote_session') return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (payload.ok === false) return payload;
  if (payload.view !== 'dialogue') return payload;
  const page = { ...payload };
  const verbose = isVerboseResponse({ verbose: opts.verbose === true });
  if (!verbose) delete page.turns;
  if (typeof page.text !== 'string') return page;

  // Budget the serialized MCP envelope, including JSON escaping. A raw string cut
  // would destroy both the JSON and the continuation coordinates.
  const fits = () => JSON.stringify(page).length <= opts.maxChars;
  if (fits()) return page;
  if (page.turns) {
    delete page.turns;
    page.turnsOmitted = true;
    if (fits()) return page;
  }
  const text = page.text;
  const start = page.charOffset ?? 0;
  page.truncated = true;
  // The server's turn/line coordinates refer to the end of its longer slice.
  delete page.nextLine;
  delete page.nextTurn;
  const setEnd = (end) => {
    page.text = text.slice(0, end);
    page.nextCharOffset = start + end;
  };
  let lo = 0;
  let hi = Math.min(text.length, opts.maxChars);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    setEnd(mid);
    if (fits()) lo = mid;
    else hi = mid - 1;
  }
  if (text.codePointAt(lo - 1) > 0xffff) lo--;
  if (lo === 0) return { ok: false, code: 'QUOTE_TOO_LARGE', error: 'Select a smaller turn range.' };
  setEnd(lo);
  return page;
}

/**
 * `/bridge/wait` 与 `/bridge/wait-batch` 请求的省流自动续等（P0-1 / Wave 1）。
 *
 * 服务端回 `still_running` 且仍在产出（streamedChars/phase/lastActivityAt/
 * nextSeq/messages 有进展）时，在单次 MCP 总预算 240s 内最多再等 2 次；
 * 每轮都受分段上限（270s）约束，不把单次 HTTP 超时拉长到 1800s。
 *
 * 单会话按 sessionId、批量按每个 target（sessionId / runId+chunkId）独立推进
 * `sinceSeq`；只在本次真的交付了 `messages[]` 时推进，绝不读 `lastSeq`。
 * 批量遇到 waiting_for_user / 审批 / 提问 / 终态 / 错误立即返回；多轮的
 * 新消息与中间预览合并后一次性交还模型，绝不丢消息。
 *
 * @param {string} baseUrl
 * @param {'GET'|'POST'} method
 * @param {string} routePath
 * @param {string} secret
 * @param {Record<string, unknown>} initialPayload
 * @param {number} initialTimeoutMs
 * @returns {Promise<{status: number, text: string}>}
 */
async function requestWaitWithAutoContinue(
  scope,
  method,
  routePath,
  initialPayload,
  initialTimeoutMs,
  incomingDeadlineAtMs,
  signal,
) {
  const isBatch = routePath === '/bridge/wait-batch' || Array.isArray(initialPayload?.targets);
  // 中间轮次只推进本次续等用的临时游标；全局游标等最终分页结果确定后再提交，
  // 避免中间消息在最终输出里被截断时已被提前跳过。
  const cursorState = {
    cursors: new Map(economyState.cursors),
    lastPreviews: economyState.lastPreviews,
  };
  const safeInitialPayload =
    initialPayload && typeof initialPayload === 'object' && !Array.isArray(initialPayload)
      ? initialPayload
      : {};
  // B4: control fields are consumed locally and never reach the bridge schema.
  const {
    deadlineAtMs: payloadDeadlineAtMs,
    conversationId: _payloadConversationId,
    ...cleanInitialPayload
  } = safeInitialPayload;
  const lockedDeadline = resolveWaitDeadlineAt({
    deadlineAtMs:
      incomingDeadlineAtMs !== undefined ? incomingDeadlineAtMs : payloadDeadlineAtMs,
    nowMs: Date.now(),
    totalBudgetMs: CLIENT_WAIT_TOTAL_BUDGET_MS,
  });
  const deadline = lockedDeadline.deadlineAtMs;
  let payload = cleanInitialPayload;
  let timeoutMs = initialTimeoutMs;
  let requestedPayloadMs = Number(payload.timeoutMs);
  if (!Number.isFinite(requestedPayloadMs) || requestedPayloadMs <= 0) {
    requestedPayloadMs = 180_000;
  }
  let prevPayload = null;
  let attempt = 0;
  let lastResponse = null;
  let stoppedByDeadline = false;
  const rounds = [];

  for (;;) {
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    const remainingBefore = deadline - Date.now();
    const fragment = resolveWaitFragmentBudget({
      remainingMs: remainingBefore,
      requestedPayloadMs,
      maxTransportMs: WAIT_SEGMENT_MAX_MS,
    });
    if (!fragment.feasible) {
      stoppedByDeadline = rounds.length > 0;
      break;
    }
    const applied = applyWaitFragmentBudget(payload, fragment);
    payload = applied.payload;
    timeoutMs = initialTimeoutMs;
    const requestTimeoutMs = applied.httpMs;
    let response;
    try {
      response = await requestBridge(scope, method, routePath, payload, requestTimeoutMs, { signal });
    } catch (error) {
      if (signal && signal.aborted === true) throw createBridgeAbortError();
      // 首轮失败按原样抛给调用方；续等轮失败则保留已经拿到的消息，绝不丢。
      if (rounds.length === 0) throw error;
      break;
    }
    lastResponse = response;

    let parsed;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      break;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) break;
    rounds.push(parsed);

    const remainingBudgetMs = deadline - Date.now();
    const shouldContinue = isBatch
      ? shouldAutoContinueBatchWait(prevPayload, parsed, {
          attempt,
          maxExtraAttempts: CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
          remainingBudgetMs,
        })
      : shouldAutoContinueWait(prevPayload, parsed, {
          attempt,
          maxExtraAttempts: CLIENT_WAIT_MAX_EXTRA_ATTEMPTS,
          remainingBudgetMs,
        });
    if (!shouldContinue) break;

    // 只根据本次真实交付的 messages[] 推进游标；无新消息时沿用原 sinceSeq。
    let nextPayload;
    if (isBatch) {
      nextPayload = advanceBatchWaitCursors(cursorState, payload, parsed);
    } else {
      const sid = payload?.sessionId || parsed.sessionId || parsed.transcript?.sessionId;
      const beforeCursor = sid ? cursorState.cursors.get(sid) : undefined;
      if (sid) recordDeliveredCursor(cursorState, sid, parsed);
      const afterCursor = sid ? cursorState.cursors.get(sid) : undefined;
      nextPayload = { ...payload };
      if (sid && afterCursor !== undefined && afterCursor !== beforeCursor) {
        nextPayload.sinceSeq = afterCursor;
      }
    }

    const nextRemaining = deadline - Date.now();
    if (nextRemaining <= 0) {
      stoppedByDeadline = true;
      break;
    }
    // Keep the caller's desired payload budget; the next round recomputes the
    // legal cap from the same absolute deadline (never from a fresh timer).
    nextPayload.timeoutMs = requestedPayloadMs;
    nextPayload.timeoutSec = Math.max(1, Math.round(requestedPayloadMs / 1000));
    if (Number.isFinite(Number(nextPayload.stallTimeoutMs))) {
      nextPayload.stallTimeoutMs = Math.min(Number(nextPayload.stallTimeoutMs), requestedPayloadMs);
    }
    if (isBatch && Array.isArray(nextPayload.targets)) {
      nextPayload.targets = nextPayload.targets.map((target) => {
        if (!target || typeof target !== 'object' || Array.isArray(target)) return target;
        const copy = { ...target };
        if (Number.isFinite(Number(copy.stallTimeoutMs))) {
          copy.stallTimeoutMs = Math.min(Number(copy.stallTimeoutMs), requestedPayloadMs);
        }
        return copy;
      });
    }

    prevPayload = parsed;
    payload = nextPayload;
    timeoutMs = nextRemaining;
    attempt += 1;
  }

  let finalResponse = lastResponse;
  if (!finalResponse) {
    finalResponse = {
      status: 200,
      text: JSON.stringify({
        ok: true,
        waitStatus: 'timeout',
        taskStatus: 'running',
        running: true,
        isNormalTimeout: true,
        backgroundRunning: true,
        deadlineAtMs: deadline,
      }),
    };
  }
  if (rounds.length > 1) {
    const merged = mergeWaitPayloads(rounds);
    if (merged && lastResponse) {
      finalResponse = {
        status: lastResponse.status,
        text: JSON.stringify(
          stoppedByDeadline ? markWaitPayloadTimedOut(merged, deadline) : merged,
        ),
      };
    }
  } else if (stoppedByDeadline && lastResponse) {
    finalResponse = markWaitResponseTimedOut(lastResponse, deadline);
  }
  return finalResponse;
}

/* ------------------------------------------------------------------ *
 * D-2 long wait (Batch D): up to 540s business wait, HTTP shards <= 240s,
 * business slices <= 225s.  The absolute deadline is locked once and every
 * shard recomputes its remaining time from that same deadline.
 * ------------------------------------------------------------------ */

function requestedD2WaitMs(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (
    typeof source.timeoutSec === 'number' &&
    Number.isFinite(source.timeoutSec) &&
    source.timeoutSec >= 0
  ) {
    return Math.min(D2_WAIT_MAX_TOTAL_MS, Math.max(0, Math.floor(source.timeoutSec * 1000)));
  }
  if (
    typeof source.timeoutMs === 'number' &&
    Number.isFinite(source.timeoutMs) &&
    source.timeoutMs >= 0
  ) {
    return Math.min(D2_WAIT_MAX_TOTAL_MS, Math.max(0, Math.floor(source.timeoutMs)));
  }
  return 180_000;
}

function createD2InitialPayload(input, requestedWaitMs) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  delete source.deadlineAtMs;
  delete source.conversationId;
  source.timeoutMs = requestedWaitMs;
  source.timeoutSec = Math.max(0, Math.round(requestedWaitMs / 1000));
  if (
    typeof source.stallTimeoutMs === 'number' &&
    Number.isFinite(source.stallTimeoutMs) &&
    source.stallTimeoutMs >= 0
  ) {
    source.stallTimeoutMs = Math.floor(source.stallTimeoutMs);
  } else if (
    typeof source.stallTimeoutSec === 'number' &&
    Number.isFinite(source.stallTimeoutSec) &&
    source.stallTimeoutSec >= 0
  ) {
    source.stallTimeoutMs = Math.floor(source.stallTimeoutSec * 1000);
  } else {
    source.stallTimeoutMs = Math.max(90_000, requestedWaitMs);
  }
  return source;
}

function sleepWithAbortSignal(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  if (signal && signal.aborted === true) return Promise.reject(createBridgeAbortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      fn(value);
    };
    const onAbort = () => finish(reject, createBridgeAbortError());
    const timer = setTimeout(() => finish(resolve), Math.floor(ms));
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted === true) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function invalidateHostBudgetForAnomaly(runtimeDir, reason) {
  if (!runtimeDir) return;
  try {
    invalidateHostBudgetProof({ runtimeDir, now: Date.now(), reason });
  } catch {
    /* best-effort: a failed cleanup must not mask the wait error */
  }
}

const D2_TERMINAL_WAIT_STATES = new Set([
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'error',
  'stalled',
  'interrupted',
  'steer_interrupted',
  'waiting_for_user',
  'incomplete',
]);

function isD2WaitPayloadTerminal(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.replyReceived === true || payload.waitCompleted === true) return true;
  for (const key of ['waitStatus', 'status', 'taskStatus']) {
    if (D2_TERMINAL_WAIT_STATES.has(trimmedString(payload[key]).toLowerCase())) return true;
  }
  return false;
}

async function requestWaitD2WithFragments(scope, method, routePath, initialPayload, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const signal = opts.signal;
  const isBatch = routePath === '/bridge/wait-batch' || Array.isArray(initialPayload?.targets);
  const cursorState = {
    cursors: new Map(economyState.cursors),
    lastPreviews: economyState.lastPreviews,
  };
  const startedAt = Date.now();
  const plan = resolveD2WaitBudget({
    requestedWaitMs: opts.requestedWaitMs,
    provenHostBudgetMs: opts.provenHostBudgetMs,
    inheritedDeadline: opts.incomingDeadlineAtMs,
    startedAt,
    now: startedAt,
  });
  const deadline = plan.businessDeadlineAtMs;
  let payload =
    initialPayload && typeof initialPayload === 'object' && !Array.isArray(initialPayload)
      ? { ...initialPayload }
      : {};
  delete payload.deadlineAtMs;
  delete payload.conversationId;

  let prevPayload = null;
  let attempt = 0;
  let lastResponse = null;
  let stoppedByDeadline = false;
  const rounds = [];

  for (;;) {
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    const remainingBefore = deadline - Date.now();
    const fragment = resolveD2WaitFragmentBudget({
      remainingMs: remainingBefore,
      requestedPayloadMs: D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS,
    });
    if (!fragment.feasible) {
      stoppedByDeadline = rounds.length > 0;
      break;
    }
    const applied = applyWaitFragmentBudget(payload, fragment);
    payload = applied.payload;
    const requestTimeoutMs = Math.min(D2_WAIT_HTTP_FRAGMENT_MAX_MS, applied.httpMs);
    let response;
    try {
      response = await requestBridge(scope, method, routePath, payload, requestTimeoutMs, {
        signal,
        dedupe: false,
      });
    } catch (error) {
      if (signal && signal.aborted === true) throw createBridgeAbortError();
      // A host-side timeout/disconnect invalidates the budget proof at once.
      invalidateHostBudgetForAnomaly(
        opts.runtimeDir,
        `d2_wait_error:${error && (error.code || error.message) ? error.code || error.message : 'unknown'}`,
      );
      if (rounds.length === 0) throw error;
      break;
    }
    lastResponse = response;

    let parsed;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      break;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) break;
    rounds.push(parsed);
    if (signal && signal.aborted === true) throw createBridgeAbortError();

    const remainingAfter = deadline - Date.now();
    const guardOptions = {
      attempt,
      d2LongWaitActive: true,
      effectiveWaitMs: plan.effectiveWaitMs,
      totalDeadline: plan.totalDeadline,
      remainingBudgetMs: remainingAfter,
      signalAborted: Boolean(signal && signal.aborted === true),
    };
    const shouldContinue = isBatch
      ? shouldAutoContinueBatchWait(prevPayload, parsed, guardOptions)
      : shouldAutoContinueWait(prevPayload, parsed, guardOptions);
    if (!shouldContinue) {
      if (remainingAfter <= 0 && !isD2WaitPayloadTerminal(parsed)) {
        stoppedByDeadline = true;
      }
      break;
    }

    // sinceSeq only advances by messages actually delivered to the model.
    let nextPayload;
    if (isBatch) {
      nextPayload = advanceBatchWaitCursors(cursorState, payload, parsed);
    } else {
      const sid = payload?.sessionId || parsed.sessionId || parsed.transcript?.sessionId;
      const beforeCursor = sid ? cursorState.cursors.get(sid) : undefined;
      if (sid) recordDeliveredCursor(cursorState, sid, parsed);
      const afterCursor = sid ? cursorState.cursors.get(sid) : undefined;
      nextPayload = { ...payload };
      if (sid && afterCursor !== undefined && afterCursor !== beforeCursor) {
        nextPayload.sinceSeq = afterCursor;
      }
    }
    delete nextPayload.deadlineAtMs;
    delete nextPayload.conversationId;

    const nextRemaining = deadline - Date.now();
    if (nextRemaining <= 0) {
      stoppedByDeadline = true;
      break;
    }
    prevPayload = parsed;
    payload = nextPayload;
    attempt += 1;
    await sleepWithAbortSignal(AUTO_CONTINUE_RETRY_DELAY_MS, signal);
  }

  let finalResponse = lastResponse;
  if (!finalResponse) {
    finalResponse = {
      status: 200,
      text: JSON.stringify({
        ok: true,
        waitStatus: 'timeout',
        taskStatus: 'running',
        running: true,
        isNormalTimeout: true,
        backgroundRunning: true,
        deadlineAtMs: deadline,
      }),
    };
  }
  if (rounds.length > 1) {
    const merged = mergeWaitPayloads(rounds);
    if (merged && lastResponse) {
      finalResponse = {
        status: lastResponse.status,
        text: JSON.stringify(stoppedByDeadline ? markWaitPayloadTimedOut(merged, deadline) : merged),
      };
    }
  } else if (stoppedByDeadline && lastResponse) {
    finalResponse = markWaitResponseTimedOut(lastResponse, deadline);
  }
  return finalResponse;
}

/**
 * Run one bridge tool call. Every failure is converted into an MCP tool result
 * with `isError: true`; secrets are never echoed into that text.
 *
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
/** 自动续等轮次之间的短暂间隔，避免服务端立即返回时热循环。 */
const AUTO_CONTINUE_RETRY_DELAY_MS = 10;

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sleepBetweenContinueRounds(ms) {
  const wait = Math.floor(Number(ms));
  if (!Number.isFinite(wait) || wait <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, wait);
  });
}

function parseBridgeJsonResponse(response) {
  try {
    const parsed = JSON.parse(response && response.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

const WAIT_TERMINAL_WAIT_STATUSES = new Set([
  'completed',
  'error',
  'stalled',
  'interrupted',
  'cancelled',
  'failed',
  'steer_interrupted',
  'waiting_for_user',
]);

/**
 * B4: a wait that stopped only because the absolute deadline ran out must
 * still tell the caller where the background task lives.
 */
function markWaitPayloadTimedOut(payload, deadlineAtMs) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const waitStatus = trimmedString(payload.waitStatus).toLowerCase();
  if (WAIT_TERMINAL_WAIT_STATUSES.has(waitStatus)) return { ...payload, deadlineAtMs };
  const running =
    payload.running === true ||
    trimmedString(payload.status).toLowerCase() === 'still_running' ||
    payload.replyReceived !== true;
  return {
    ...payload,
    waitStatus: 'timeout',
    taskStatus:
      trimmedString(payload.taskStatus) ||
      trimmedString(payload.status) ||
      (running ? 'running' : 'completed'),
    isNormalTimeout: running,
    backgroundRunning: running,
    deadlineAtMs,
  };
}

function markWaitResponseTimedOut(response, deadlineAtMs) {
  const parsed = parseBridgeJsonResponse(response);
  if (!parsed) return response;
  return {
    status: response.status,
    text: JSON.stringify(markWaitPayloadTimedOut(parsed, deadlineAtMs)),
  };
}

function maxSeqFromWaitPayload(payload) {
  let max = null;
  const lists = [];
  if (Array.isArray(payload?.messages)) lists.push(payload.messages);
  if (payload?.transcript && Array.isArray(payload.transcript.messages)) {
    lists.push(payload.transcript.messages);
  }
  if (payload?.waitResult && typeof payload.waitResult === 'object') {
    if (Array.isArray(payload.waitResult.messages)) lists.push(payload.waitResult.messages);
    if (payload.waitResult.transcript && Array.isArray(payload.waitResult.transcript.messages)) {
      lists.push(payload.waitResult.transcript.messages);
    }
  }
  for (const list of lists) {
    for (const message of list) {
      const seq = Number(message && message.seq);
      if (!Number.isFinite(seq) || seq < 0) continue;
      const floored = Math.floor(seq);
      if (max === null || floored > max) max = floored;
    }
  }
  return max;
}

function resolveContinueSinceSeq(payload, fallback) {
  const baseNumber = Number(fallback);
  const base = Number.isFinite(baseNumber) && baseNumber > 0 ? Math.floor(baseNumber) : 0;
  const cursors = payload && Array.isArray(payload.targetCursors) ? payload.targetCursors : [];
  const cursorNext = Number(cursors[0] && cursors[0].nextSeq);
  if (Number.isFinite(cursorNext)) return Math.max(base, Math.floor(cursorNext));
  const deliveredMax = maxSeqFromWaitPayload(payload);
  if (deliveredMax !== null) return Math.max(base, deliveredMax);
  const next = Number(payload && payload.nextSeq);
  if (Number.isFinite(next)) return Math.max(base, Math.floor(next));
  return base;
}

function sessionWaitCompleted(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.waitCompleted === true || payload.replyReceived === true) return true;
  const waitStatus = trimmedString(payload.waitStatus).toLowerCase();
  if (waitStatus === 'completed') return true;
  const status = trimmedString(payload.status).toLowerCase();
  if (status === 'completed') return true;
  const receiptStatus = trimmedString(payload.receiptStatus).toLowerCase();
  return receiptStatus === 'completed';
}

function normalizeAgyDeadlinePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (payload.ok === false) return payload;
  const waitStatus = trimmedString(payload.waitStatus).toLowerCase();
  if (
    waitStatus === 'completed' ||
    waitStatus === 'error' ||
    waitStatus === 'stalled' ||
    waitStatus === 'interrupted' ||
    waitStatus === 'cancelled' ||
    waitStatus === 'failed' ||
    waitStatus === 'steer_interrupted'
  ) {
    return payload;
  }
  if (waitStatus === 'timeout') return payload;
  return {
    ...payload,
    waitStatus: 'timeout',
    taskStatus: trimmedString(payload.taskStatus) || trimmedString(payload.status) || 'running',
    isNormalTimeout: true,
  };
}

function normalizeCreateSessionDeadlinePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (payload.ok === false) return payload;
  const waitStatus = trimmedString(payload.waitStatus).toLowerCase();
  if (
    waitStatus === 'completed' ||
    waitStatus === 'error' ||
    waitStatus === 'stalled' ||
    waitStatus === 'interrupted' ||
    waitStatus === 'steer_interrupted'
  ) {
    return payload;
  }
  if (waitStatus === 'timeout' && payload.waitCompleted !== true) return payload;
  return {
    ...payload,
    waitCompleted: false,
    waitStatus: 'timeout',
    taskStatus: trimmedString(payload.taskStatus) || trimmedString(payload.status) || 'running',
    isNormalTimeout: true,
  };
}

function mergeCreateSessionContinueResult(createPayload, waitRounds) {
  if (
    !createPayload ||
    typeof createPayload !== 'object' ||
    Array.isArray(createPayload) ||
    !Array.isArray(waitRounds) ||
    waitRounds.length === 0
  ) {
    return null;
  }
  const waitInputs = [];
  if (
    createPayload.waitResult &&
    typeof createPayload.waitResult === 'object' &&
    !Array.isArray(createPayload.waitResult)
  ) {
    waitInputs.push(createPayload.waitResult);
  }
  for (const round of waitRounds) {
    if (round && typeof round === 'object' && !Array.isArray(round)) waitInputs.push(round);
  }
  const lastWait = waitRounds[waitRounds.length - 1];
  const mergedWaitRaw = mergeWaitPayloads(waitInputs);
  const mergedWait =
    mergedWaitRaw && typeof mergedWaitRaw === 'object' && !Array.isArray(mergedWaitRaw)
      ? mergedWaitRaw
      : lastWait;
  if (!mergedWait || typeof mergedWait !== 'object' || Array.isArray(mergedWait)) return null;
  const fallbackSince = resolveContinueSinceSeq(createPayload, 0);
  const nextSeq = resolveContinueSinceSeq(
    lastWait,
    resolveContinueSinceSeq(mergedWait, fallbackSince),
  );
  const merged = {
    ...createPayload,
    ...mergedWait,
    ok: createPayload.ok !== false && mergedWait.ok !== false && lastWait.ok !== false,
    sessionId: createPayload.sessionId,
    waitResult: mergedWait,
    waitCompleted: sessionWaitCompleted(lastWait) || sessionWaitCompleted(mergedWait),
    nextSeq,
  };
  if (lastWait && lastWait.waitId !== undefined) merged.waitId = lastWait.waitId;
  if (lastWait && lastWait.receiptStatus !== undefined) {
    merged.receiptStatus = lastWait.receiptStatus;
  }
  if (lastWait && lastWait.waitStatus !== undefined) merged.waitStatus = lastWait.waitStatus;
  if (lastWait && lastWait.taskStatus !== undefined) merged.taskStatus = lastWait.taskStatus;
  if (lastWait && lastWait.status !== undefined) merged.status = lastWait.status;
  return merged;
}

/**
 * `agy_wait`（/bridge/peer/agy/wait）的客户端无思考自动续等循环。
 *
 * 共享同一个原始绝对 deadline（`startedAt + totalBudgetMs`，上限 600s）：
 * 服务端返回预算内超时且 job 仍 running 时复用同一 `jobId` 继续等待；
 * 命中终态立刻停止；超过原始 deadline 以 `timeout` 结束；多轮回包合并返回。
 *
 * @param {string} baseUrl
 * @param {'GET'|'POST'} method
 * @param {string} routePath
 * @param {string} secret
 * @param {Record<string, unknown>} initialPayload
 * @param {number} totalBudgetMs
 * @param {number} initialTimeoutMs
 * @returns {Promise<{status: number, text: string}>}
 */
async function requestJobWaitWithAutoContinue(
  scope,
  method,
  routePath,
  initialPayload,
  totalBudgetMs,
  initialTimeoutMs,
  signal,
) {
  const startedAt = Date.now();
  const budgetMs = Math.max(
    1,
    Math.min(AUTO_CONTINUE_TOTAL_BUDGET_CAP_MS, Math.floor(Number(totalBudgetMs) || 1)),
  );
  const originalDeadlineAt = startedAt + budgetMs;
  const rounds = [];
  let payload = initialPayload;
  let lastResponse = null;
  let stoppedByDeadline = false;
  let roundIndex = 0;

  for (;;) {
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    const remainingBefore = originalDeadlineAt - Date.now();
    if (roundIndex > 0 && remainingBefore <= 0) {
      stoppedByDeadline = true;
      break;
    }
    const requestTimeoutMs =
      roundIndex === 0
        ? initialTimeoutMs
        : Math.min(
            BRIDGE_HTTP_TIMEOUT_CAP_MS,
            Math.max(1000, remainingBefore + BRIDGE_HTTP_TIMEOUT_MARGIN_MS),
          );
    let response;
    try {
      response = await requestBridge(scope, method, routePath, payload, requestTimeoutMs, { signal });
    } catch (error) {
      if (signal && signal.aborted === true) throw createBridgeAbortError();
      if (rounds.length === 0) throw error;
      break;
    }
    lastResponse = response;
    const parsed = parseBridgeJsonResponse(response);
    if (!parsed) break;
    rounds.push(parsed);

    const remainingAfter = originalDeadlineAt - Date.now();
    if (!shouldAutoContinueAgyWait(parsed, { remainingBudgetMs: remainingAfter })) break;
    if (remainingAfter <= 0) {
      stoppedByDeadline = true;
      break;
    }
    await sleepBetweenContinueRounds(Math.min(AUTO_CONTINUE_RETRY_DELAY_MS, remainingAfter));
    const nextRemaining = originalDeadlineAt - Date.now();
    if (nextRemaining <= 0) {
      stoppedByDeadline = true;
      break;
    }
    const nextWaitMs = Math.max(1, Math.min(Math.floor(nextRemaining), WAIT_SEGMENT_MAX_MS));
    payload = {
      ...payload,
      jobId: trimmedString(parsed.jobId) || payload.jobId,
      timeoutMs: nextWaitMs,
      timeoutSec: Math.max(0.001, Math.round(nextWaitMs) / 1000),
    };
    roundIndex += 1;
  }

  if (rounds.length === 0) return lastResponse;
  if (rounds.length === 1) {
    if (stoppedByDeadline) {
      const only = normalizeAgyDeadlinePayload(rounds[0]);
      if (only !== rounds[0] && lastResponse) {
        return { status: lastResponse.status, text: JSON.stringify(only) };
      }
    }
    return lastResponse;
  }
  const mergedRaw = mergeWaitPayloads(rounds);
  let merged = mergedRaw ? { ...rounds[0], ...mergedRaw } : null;
  if (merged) {
    const last = rounds[rounds.length - 1];
    merged.ok = last.ok !== undefined ? last.ok : merged.ok !== undefined ? merged.ok : true;
    merged.jobId = trimmedString(last.jobId) || trimmedString(rounds[0].jobId) || merged.jobId || null;
    if (stoppedByDeadline) merged = normalizeAgyDeadlinePayload(merged);
  }
  if (merged && lastResponse) return { status: lastResponse.status, text: JSON.stringify(merged) };
  return lastResponse;
}

/**
 * `dsh_create_session(waitTimeoutSec)` 的客户端无思考自动续等循环。
 *
 * 首轮只调用一次 `/bridge/session/create`；拿到 `sessionId` 但未完成时，
 * 后续一律轮询已创建会话的 `/bridge/wait`（同一 sessionId + 合适 sinceSeq +
 * 剩余 timeoutSec），绝不重复调用创建接口；共享原始绝对 deadline（上限 600s），
 * 合并最终结果返回。
 *
 * @param {string} baseUrl
 * @param {'GET'|'POST'} method
 * @param {string} routePath
 * @param {string} secret
 * @param {Record<string, unknown>} initialPayload
 * @param {number} totalBudgetMs
 * @param {number} initialTimeoutMs
 * @returns {Promise<{status: number, text: string}>}
 */
async function requestCreateSessionWithAutoContinue(
  scope,
  method,
  routePath,
  initialPayload,
  totalBudgetMs,
  initialTimeoutMs,
  signal,
) {
  if (signal && signal.aborted === true) throw createBridgeAbortError();
  const startedAt = Date.now();
  const budgetMs = Math.max(
    1,
    Math.min(AUTO_CONTINUE_TOTAL_BUDGET_CAP_MS, Math.floor(Number(totalBudgetMs) || 1)),
  );
  const originalDeadlineAt = startedAt + budgetMs;
  const firstResponse = await requestBridge(
    scope,
    method,
    routePath,
    initialPayload,
    initialTimeoutMs,
    { signal },
  );
  const firstParsed = parseBridgeJsonResponse(firstResponse);
  if (!firstParsed) return firstResponse;
  if (firstParsed.ok === false) return firstResponse;
  const sessionId = trimmedString(firstParsed.sessionId);
  if (sessionId === '') return firstResponse;
  if (
    !shouldAutoContinueSessionWait(firstParsed, {
      remainingBudgetMs: originalDeadlineAt - Date.now(),
      requireSessionId: true,
    })
  ) {
    return firstResponse;
  }

  const waitRounds = [];
  let lastResponse = firstResponse;
  let sinceSeq = resolveContinueSinceSeq(firstParsed, 0);
  let stoppedByDeadline = false;

  for (;;) {
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    const remainingBefore = originalDeadlineAt - Date.now();
    if (remainingBefore <= 0) {
      stoppedByDeadline = true;
      break;
    }
    await sleepBetweenContinueRounds(Math.min(AUTO_CONTINUE_RETRY_DELAY_MS, remainingBefore));
    if (signal && signal.aborted === true) throw createBridgeAbortError();
    const remaining = originalDeadlineAt - Date.now();
    if (remaining <= 0) {
      stoppedByDeadline = true;
      break;
    }
    const waitTimeoutMs = Math.max(1, Math.min(Math.floor(remaining), WAIT_SEGMENT_MAX_MS));
    const waitPayload = {
      sessionId,
      sinceSeq,
      timeoutMs: waitTimeoutMs,
      timeoutSec: Math.max(0.001, Math.round(waitTimeoutMs) / 1000),
    };
    const waitMode = trimmedString(initialPayload.waitMode);
    if (waitMode !== '') waitPayload.waitMode = waitMode;
    const messagesMode = trimmedString(initialPayload.messagesMode);
    if (messagesMode !== '') waitPayload.messagesMode = messagesMode;
    const requestTimeoutMs = Math.min(
      BRIDGE_HTTP_TIMEOUT_CAP_MS,
      Math.max(1000, remaining + BRIDGE_HTTP_TIMEOUT_MARGIN_MS),
    );
    let response;
    try {
      response = await requestBridge(
        scope,
        'POST',
        '/bridge/wait',
        waitPayload,
        requestTimeoutMs,
        { signal },
      );
    } catch {
      if (signal && signal.aborted === true) throw createBridgeAbortError();
      break;
    }
    lastResponse = response;
    const parsed = parseBridgeJsonResponse(response);
    if (!parsed) break;
    waitRounds.push(parsed);
    sinceSeq = resolveContinueSinceSeq(parsed, sinceSeq);
    const current = {
      ...parsed,
      ok: firstParsed.ok !== false && parsed.ok !== false,
      sessionId,
      waitResult: parsed,
      waitCompleted: sessionWaitCompleted(parsed),
    };
    const remainingAfter = originalDeadlineAt - Date.now();
    if (
      !shouldAutoContinueSessionWait(current, {
        remainingBudgetMs: remainingAfter,
        requireSessionId: true,
      })
    ) {
      break;
    }
    if (remainingAfter <= 0) {
      stoppedByDeadline = true;
      break;
    }
  }

  if (waitRounds.length === 0) {
    if (lastResponse !== firstResponse) return lastResponse;
    if (stoppedByDeadline) {
      const normalized = normalizeCreateSessionDeadlinePayload(firstParsed);
      if (normalized !== firstParsed) {
        return { status: firstResponse.status, text: JSON.stringify(normalized) };
      }
    }
    return firstResponse;
  }
  const merged = mergeCreateSessionContinueResult(firstParsed, waitRounds);
  if (!merged) return lastResponse;
  const finalPayload = stoppedByDeadline ? normalizeCreateSessionDeadlinePayload(merged) : merged;
  return { status: lastResponse.status, text: JSON.stringify(finalPayload) };
}

function isAgyAsyncDefaultEnabled(env = process.env) {
  const raw =
    env && env.DSH_BRIDGE_CODEX_AGY_ASYNC_DEFAULT !== undefined
      ? String(env.DSH_BRIDGE_CODEX_AGY_ASYNC_DEFAULT).trim().toLowerCase()
      : '';
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no' || raw === 'disabled');
}

function localBridgeResult(payload, isError = false) {
  return textResult(`HTTP ${isError ? 400 : 200}\n${JSON.stringify(payload)}`, isError);
}

async function handlePilotsTool(args, options = {}) {
  const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const rawAction = typeof source.action === 'string' ? source.action.trim().toLowerCase() : '';
  const action = rawAction === '' ? 'status' : rawAction;
  const identity = ensureConnectionIdentity();
  const runtimeDir = clientRuntimeDir();
  const now = Date.now();

  if (action === 'status') {
    let discovery = null;
    try {
      discovery = loadDiscovery();
    } catch {
      /* status must still answer when the bridge discovery is missing */
    }
    const proof = loadHostBudgetProof({
      runtimeDir,
      now,
      hostFingerprint: identity.hostFingerprint,
      connectionEpoch: identity.connectionEpoch,
    });
    const provenHostBudgetMs = proof ? proof.provenHostBudgetMs : 0;
    const budget = computeCodexD2WaitBudget({
      requestedWaitMs: D2_WAIT_MAX_TOTAL_MS,
      provenHostBudgetMs,
      startedAt: now,
      now,
    });
    return localBridgeResult({
      ok: true,
      action,
      pilot: { codexLongWait: isD2LongWaitActive(discovery) },
      connectionEpoch: identity.connectionEpoch,
      hostFingerprint: identity.hostFingerprint,
      runtimeDir,
      proofFile: hostBudgetProofPath(runtimeDir),
      declaredBudgetMs: DECLARED_HOST_BUDGET_MS,
      provenHostBudgetMs,
      proof: proof || null,
      budget: {
        effectiveWaitMs: budget.effectiveWaitMs,
        totalDeadline: budget.totalDeadline,
        hostBudgetMs: budget.hostBudgetMs,
        maxTotalWaitMs: D2_WAIT_MAX_TOTAL_MS,
      },
    });
  }

  if (action === 'calibrate_host_budget') {
    const tierRaw = source.tierSec === undefined ? 75 : Number(source.tierSec);
    const tierSec = Number.isInteger(tierRaw) ? tierRaw : -1;
    if (!CALIBRATION_TIERS_SEC.includes(tierSec)) {
      return localBridgeResult(
        {
          ok: false,
          code: 'INVALID_CALIBRATION_TIER',
          error: `tierSec must be one of ${CALIBRATION_TIERS_SEC.join(', ')}`,
        },
        true,
      );
    }
    try {
      const result = await beginBudgetCalibrationProbe({
        tierSec,
        connectionEpoch: identity.connectionEpoch,
        hostFingerprint: identity.hostFingerprint,
        runtimeDir,
        declaredBudgetMs: DECLARED_HOST_BUDGET_MS,
        now: () => Date.now(),
        signal: options && options.signal ? options.signal : undefined,
      });
      return localBridgeResult({
        ...result,
        next: {
          action: 'confirm_host_budget',
          probeId: result.probeId,
          challenge: result.challenge,
        },
      });
    } catch (error) {
      return localBridgeResult(
        {
          ok: false,
          code: error && error.code ? error.code : 'CALIBRATION_FAILED',
          error: error && error.message ? error.message : String(error),
        },
        true,
      );
    }
  }

  if (action === 'confirm_host_budget') {
    const probeId = trimmedString(source.probeId);
    const challenge = trimmedString(source.challenge);
    if (probeId === '' || challenge === '') {
      return localBridgeResult(
        {
          ok: false,
          code: 'PROBE_ID_AND_CHALLENGE_REQUIRED',
          error: 'probeId and challenge are required',
        },
        true,
      );
    }
    const result = confirmBudgetCalibrationReceipt({
      probeId,
      challenge,
      connectionEpoch: identity.connectionEpoch,
      hostFingerprint: identity.hostFingerprint,
      runtimeDir,
      now: Date.now(),
    });
    return localBridgeResult(result, result.ok !== true);
  }

  if (action === 'invalidate_host_budget') {
    const result = invalidateHostBudgetProof({
      runtimeDir,
      now: Date.now(),
      reason: 'dsh_pilots',
    });
    return localBridgeResult(result, result.ok !== true);
  }

  return localBridgeResult(
    {
      ok: false,
      code: 'UNKNOWN_PILOT_ACTION',
      error:
        'action must be one of status|calibrate_host_budget|confirm_host_budget|invalidate_host_budget',
    },
    true,
  );
}

async function callTool(name, args, options = {}) {
  const toolOptions = options && typeof options === 'object' ? options : {};
  const context = toolContext.getStore();
  const signal = toolOptions.signal || (context && context.signal) || undefined;
  const spec = TOOL_BY_NAME.get(name);
  if (!spec) {
    return textResult(`UNKNOWN_TOOL: ${name}. Available: ${TOOLS.map((tool) => tool.name).join(', ')}`, true);
  }

  let discovery;
  try {
    discovery = loadDiscovery();
  } catch (error) {
    return textResult(error && error.message ? error.message : String(error), true);
  }

  let scope = spec.scope;
  try {
    secretForScope(discovery, scope);
  } catch (error) {
    return textResult(error && error.message ? error.message : String(error), true);
  }

  // `verbose` 是纯客户端开关：摘掉之后再下发，桥端 schema 不认识它。
  let callArgs = args && typeof args === 'object' ? { ...args } : {};
  const verbose = callArgs.verbose === true;
  delete callArgs.verbose;

  // D-2 host-budget pilot: fully local, no bridge route and no business side
  // effects.  The calibration wait only runs on this explicit tool call.
  if (name === 'dsh_pilots') {
    return handlePilotsTool(callArgs, { signal });
  }

  // P0-1 省流护栏：请求前注入默认上限/默认等待模式/安全游标。
  if (name === 'dsh_context') {
    const useDefault = callArgs.maxMessageChars === undefined &&
      !process.env.DSH_BRIDGE_CONTEXT_DEFAULT_MAX_CHARS?.trim();
    callArgs = prepareContextArgs(callArgs, economyState);
    if (useDefault && callArgs.maxMessageChars !== undefined) callArgs.clientDefaultPreview = true;
  }
  if (name === 'dsh_wait') callArgs = prepareWaitArgs(callArgs, economyState);

  // P0 [201] 单条超限消息的 offset 续读：显式带 messageSeq / messageOffset
  // （offset 为别名）时，目标消息必须拿全文；否则服务端 maxMessageChars 会把
  // 续读请求再次截成摘要，后半段永远读不到。
  const pagingMessageSeq = callArgs.messageSeq;
  const pagingOffsetRaw = callArgs.messageOffset !== undefined ? callArgs.messageOffset : callArgs.offset;
  const pagingActive =
    pagingMessageSeq !== undefined ||
    (Number.isFinite(Number(pagingOffsetRaw)) && Number(pagingOffsetRaw) > 0);
  if (name === 'dsh_context' && pagingActive) {
    delete callArgs.maxMessageChars;
    delete callArgs.clientDefaultPreview;
  }

  let routePath = typeof spec.route === 'function' ? spec.route(callArgs, { verbose }) : spec.route;
  let method = typeof spec.method === 'function' ? spec.method(callArgs) : spec.method;

  // Use a dedicated route so an older bridge cannot mistake registration for
  // an ordinary session creation. This stays under the exec approval boundary.
  if (name === 'dsh_create_session' && callArgs.registerWorkspaceOnly === true) {
    routePath = '/bridge/workspace/register';
    callArgs = { workspaceRoot: callArgs.workspaceRoot, cwd: callArgs.cwd };
  }

  // `action` 只是路由判别符，桥端三个端点都不认识它；契约外字段一律不下发。
  if (name === 'dsh_dialogue_library') {
    if (dialogueLibraryAction(callArgs) === 'search' && !(typeof callArgs.query === 'string' && callArgs.query.trim() !== '')) {
      return textResult('QUERY_REQUIRED: action="search" requires a non-empty query', true);
    }
    if (dialogueLibraryAction(callArgs) !== 'status') {
      if ((!callArgs.scope || callArgs.scope === 'current') && !callArgs.currentWorkspace?.trim()) {
        callArgs.currentWorkspace = process.cwd();
      }
    }
    delete callArgs.action;
  }
  // 纵深防御：即使有人在 schema 之外硬塞 `force`，也不允许它抵达 sync 端点。
  if (name === 'dsh_dialogue_sync') delete callArgs.force;

  const isPeerConsultTool = name === 'agy_consult' || name === 'agy_review';
  const hasJobHandle = typeof callArgs.jobId === 'string' && callArgs.jobId.trim() !== '';
  const isPureExecJobLookup =
    name === 'dsh_exec' &&
    hasJobHandle &&
    !callArgs.command &&
    !callArgs.file;
  if (isPureExecJobLookup) {
    // 向后兼容：dsh_exec({ jobId }) 是纯只读查询，改走 read 域 status 端点，
    // 不消耗票据/审批（新调用应优先使用 dsh_exec_status）。
    routePath = '/v1/exec/status';
    method = 'POST';
    const lookup = { jobId: callArgs.jobId.trim() };
    if (callArgs.waitTimeoutMs !== undefined) lookup.waitTimeoutMs = callArgs.waitTimeoutMs;
    if (typeof callArgs.action === 'string' && callArgs.action.trim() !== '') lookup.action = callArgs.action.trim();
    callArgs = lookup;
    scope = 'read';
  }
  const hasNewTurnInput = [
    callArgs.prompt,
    callArgs.question,
    callArgs.diffText,
    callArgs.requirementText,
  ].some((val) => typeof val === 'string' && val.trim() !== '');
  let isPureJobLookup = false;
  let isAsyncPeerCall = false;
  if (isPeerConsultTool && hasJobHandle && !hasNewTurnInput) {
    // 纯 jobId 句柄查询（含 `{ async: true, jobId }` 误调）：转入只读 status 端点，
    // 绝不落入 `/bridge/peer/agy/consult` 触发 PROMPT_REQUIRED 或派生无效子 Job。
    isPureJobLookup = true;
    routePath = '/bridge/peer/agy/status';
    method = 'POST';
    callArgs = { jobId: callArgs.jobId.trim() };
  } else if (isPeerConsultTool && !hasJobHandle) {
    if (callArgs.async === false) {
      isAsyncPeerCall = false;
    } else if (callArgs.async === true || isAgyAsyncDefaultEnabled(process.env)) {
      callArgs.async = true;
      isAsyncPeerCall = true;
      const existingRequestId = typeof callArgs.requestId === 'string' ? callArgs.requestId.trim() : '';
      callArgs.requestId =
        existingRequestId !== ''
          ? existingRequestId
          : `${name === 'agy_consult' ? 'ags' : 'ars'}_${randomUUID()}`;
    } else {
      isAsyncPeerCall = false;
    }
    const explicitTimeout = Number.isFinite(Number(callArgs.timeoutSec)) && Number(callArgs.timeoutSec) > 0;
    if (explicitTimeout) {
      callArgs.timeoutSec = Math.ceil(Math.min(600, Number(callArgs.timeoutSec)));
    } else if (isAsyncPeerCall) {
      delete callArgs.timeoutSec;
    }
  }

  // `/bridge/wait*` 在服务端阻塞到 `turn/end`，固定 READ_TIMEOUT_MS 会误报 BRIDGE_TIMEOUT。
  // `/bridge/peer/<p>/wait` 同理：HTTP 预算必须比服务端的等待预算更长。
  let payload = callArgs;
  // B4: an explicit absolute deadline from the caller can only shorten the
  // client wait budget; it is stripped before the HTTP payload leaves.
  const waitDeadlineAtMs =
    callArgs && typeof callArgs === 'object' && callArgs.deadlineAtMs !== undefined
      ? callArgs.deadlineAtMs
      : undefined;
  let timeoutMs = spec.timeoutMs;
  let autoContinueWaitBudgetMs = 0;
  let autoContinueKind = '';
  let d2LongWaitActive = false;
  let d2RequestedWaitMs = 0;
  if (name === 'dsh_exec_status' || isPureExecJobLookup) {
    const waitMs = Number(callArgs.waitTimeoutMs);
    timeoutMs =
      Number.isFinite(waitMs) && waitMs > 0
        ? Math.min(BRIDGE_HTTP_TIMEOUT_CAP_MS, Math.floor(waitMs) + BRIDGE_HTTP_TIMEOUT_MARGIN_MS)
        : READ_TIMEOUT_MS;
  } else if (isPureJobLookup || isAsyncPeerCall) {
    timeoutMs = READ_TIMEOUT_MS;
  } else if (isPeerConsultTool && Number.isFinite(Number(callArgs.timeoutSec)) && Number(callArgs.timeoutSec) > 0) {
    timeoutMs = Math.min(
      BRIDGE_HTTP_TIMEOUT_CAP_MS,
      Math.ceil(Math.min(600, Number(callArgs.timeoutSec))) * 1000 + BRIDGE_HTTP_TIMEOUT_MARGIN_MS,
    );
  } else if (isWaitRoute(routePath)) {
    const resolved = waitOptions(callArgs);
    if (resolved.payload.timeoutMs >= 1000 && isD2LongWaitActive(discovery) && isAutoContinueEnabled()) {
      // D-2 bypasses waitOptions so `timeoutSec: 540` is not truncated to 270.
      d2LongWaitActive = true;
      d2RequestedWaitMs = requestedD2WaitMs(callArgs);
      payload = createD2InitialPayload(callArgs, d2RequestedWaitMs);
      timeoutMs = D2_WAIT_HTTP_FRAGMENT_MAX_MS;
    } else {
      payload = resolved.payload;
      timeoutMs = resolved.httpMs;
    }
  } else if (name === 'dsh_create_session' && Number.isFinite(Number(callArgs.waitTimeoutSec)) && Number(callArgs.waitTimeoutSec) > 0) {
    // 同步等待短任务收口：服务端单轮最多等 150s，客户端总预算按 waitTimeoutSec
    // 计并封顶 600s；未完成时后续只走 /bridge/wait 等待已创建的会话。
    const requestedWaitSec = Number(callArgs.waitTimeoutSec);
    autoContinueWaitBudgetMs = Math.max(
      1,
      Math.min(AUTO_CONTINUE_TOTAL_BUDGET_CAP_MS, Math.floor(requestedWaitSec * 1000)),
    );
    autoContinueKind = 'dsh_create_session';
    timeoutMs = Math.min(
      BRIDGE_HTTP_TIMEOUT_CAP_MS,
      Math.min(
        180_000,
        Math.ceil(Math.min(150, requestedWaitSec)) * 1000 + BRIDGE_HTTP_TIMEOUT_MARGIN_MS,
      ),
      autoContinueWaitBudgetMs + BRIDGE_HTTP_TIMEOUT_MARGIN_MS,
    );
  } else if (name === 'dsh_exec') {
    // 长命令 / 异步领取等待：服务端最多等 600s，客户端预算必须比服务端晚放手，封顶 625s。
    if (Number.isFinite(Number(callArgs.timeoutSec)) && Number(callArgs.timeoutSec) > 0) {
      timeoutMs = Math.min(
        BRIDGE_HTTP_TIMEOUT_CAP_MS,
        Math.max(1, Math.min(600, Number(callArgs.timeoutSec))) * 1000 + BRIDGE_HTTP_TIMEOUT_MARGIN_MS,
      );
    }
    if (Number.isFinite(Number(callArgs.waitTimeoutMs)) && Number(callArgs.waitTimeoutMs) > 0) {
      const waitBudget = Math.min(
        BRIDGE_HTTP_TIMEOUT_CAP_MS,
        Math.min(600_000, Math.floor(Number(callArgs.waitTimeoutMs))) + BRIDGE_HTTP_TIMEOUT_MARGIN_MS,
      );
      timeoutMs = Math.max(timeoutMs, waitBudget);
    }
  } else if (spec.jobWait === true) {
    // `agy_wait`：毫秒优先；缺省时把秒换算为毫秒；两者皆无效时回落默认 120s，并钳位至 600s。
    const requestedMs = Number(callArgs.timeoutMs);
    const requestedSec = Number(callArgs.timeoutSec);
    let waitMs = 120_000;
    if (Number.isFinite(requestedMs) && requestedMs > 0) {
      waitMs = Math.floor(requestedMs);
    } else if (Number.isFinite(requestedSec) && requestedSec > 0) {
      waitMs = Math.round(requestedSec * 1000);
    }
    waitMs = Math.max(1, Math.min(600_000, waitMs));
    payload = { ...callArgs, timeoutMs: waitMs };
    timeoutMs = Math.min(
      BRIDGE_HTTP_TIMEOUT_CAP_MS,
      Math.max(waitMs + BRIDGE_HTTP_TIMEOUT_MARGIN_MS, 20_000),
    );
    autoContinueWaitBudgetMs = waitMs;
    autoContinueKind = 'agy_wait';
  }

  let response;
  try {
    const autoContinue = isAutoContinueEnabled();
    if (d2LongWaitActive) {
      const identity = ensureConnectionIdentity();
      const runtimeDir = clientRuntimeDir();
      const proof = loadHostBudgetProof({
        runtimeDir,
        now: Date.now(),
        hostFingerprint: identity.hostFingerprint,
        connectionEpoch: identity.connectionEpoch,
      });
      response = await requestWaitD2WithFragments(scope, method, routePath, payload, {
        requestedWaitMs: d2RequestedWaitMs,
        incomingDeadlineAtMs: waitDeadlineAtMs,
        signal,
        runtimeDir,
        provenHostBudgetMs: proof ? proof.provenHostBudgetMs : 0,
      });
    } else if (isWaitRoute(routePath) && autoContinue && payload.timeoutMs >= 1000) {
      response = await requestWaitWithAutoContinue(
        scope,
        method,
        routePath,
        payload,
        timeoutMs,
        waitDeadlineAtMs,
        signal,
      );
    } else if (autoContinueKind === 'agy_wait' && autoContinueWaitBudgetMs > 0 && autoContinue) {
      response = await requestJobWaitWithAutoContinue(
        scope,
        method,
        routePath,
        payload,
        autoContinueWaitBudgetMs,
        timeoutMs,
        signal,
      );
    } else if (
      autoContinueKind === 'dsh_create_session' &&
      autoContinueWaitBudgetMs > 0 &&
      autoContinue
    ) {
      response = await requestCreateSessionWithAutoContinue(
        scope,
        method,
        routePath,
        payload,
        autoContinueWaitBudgetMs,
        timeoutMs,
        signal,
      );
    } else {
      response = await requestBridge(scope, method, routePath, payload, timeoutMs, { signal });
    }
  } catch (error) {
    if (
      (error && error.code === 'BRIDGE_REQUEST_CANCELLED') ||
      (signal && signal.aborted === true)
    ) {
      return textResult(
        JSON.stringify({
          ok: false,
          code: 'BRIDGE_REQUEST_CANCELLED',
          error: 'request cancelled by host; the background task was not cancelled',
        }),
        true,
      );
    }
    if (error && error.code === 'BRIDGE_RECONNECTED_UNSAFE_RETRY') {
      const structured = {
        ok: false,
        code: 'BRIDGE_RECONNECTED_UNSAFE_RETRY',
        error: error.message || String(error),
        reconnected: true,
        retryable: true,
        previousBootId: error.previousBootId || '',
        currentBootId: error.currentBootId || '',
        route: error.route || routePath,
      };
      return textResult(`BRIDGE_RECONNECTED_UNSAFE_RETRY\n${JSON.stringify(structured)}`, true);
    }
    return textResult(`BRIDGE_UNREACHABLE: ${error && error.message ? error.message : String(error)}`, true);
  }

  let pretty = response.text;
  let bodyOk = true;
  let execCompletedFailure = false;
  try {
    const parsed = JSON.parse(response.text);
    // 2xx 响应才记录「已交付游标」；sid 优先取请求参数，再退回回包字段。
    const deliveredSid =
      (payload && typeof payload === 'object' && typeof payload.sessionId === 'string' && payload.sessionId.trim() !== ''
        ? payload.sessionId
        : '') ||
      (parsed && typeof parsed === 'object' && typeof parsed.sessionId === 'string' ? parsed.sessionId : '') ||
      (parsed &&
      typeof parsed === 'object' &&
      parsed.transcript &&
      typeof parsed.transcript.sessionId === 'string'
        ? parsed.transcript.sessionId
        : '');
    const successStatus = response.status >= 200 && response.status < 300;
    // 稀疏化只影响「回给模型的那份」：状态码与 ok 判定仍按原始 body 计算。
    const sparse = compactResponse(parsed, { verbose });
    // A 403 WORKSPACE_SCOPE_DENIED must keep its host-confirmation grant fields
    // intact even if sparse shaping changes; never let them be trimmed away.
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.ok === false &&
      parsed.code === 'WORKSPACE_SCOPE_DENIED' &&
      sparse &&
      typeof sparse === 'object' &&
      !Array.isArray(sparse)
    ) {
      for (const key of ['grantToken', 'sessionWorkspaceRoot', 'actionRequired', 'hint', 'grantExpiresInSec', 'grantModes']) {
        if (Object.prototype.hasOwnProperty.call(parsed, key)) sparse[key] = parsed[key];
      }
    }
    const shaped =
      name === 'dsh_wait'
        ? shapeWaitResponse(sparse, economyState, { sessionId: deliveredSid, verbose })
        : sparse;
    const quoted = compactQuotePayload(shaped, {
      tool: name, verbose, maxChars: MAX_RESULT_CHARS - `HTTP ${response.status}\n`.length,
    });
    let finalPayload = quoted;
    let pagination = null;
    if (
      (name === 'dsh_context' || name === 'dsh_wait') &&
      finalPayload &&
      typeof finalPayload === 'object' &&
      !Array.isArray(finalPayload)
    ) {
      const envelopeLength = `HTTP ${response.status}\\n`.length;
      const paginate = name === 'dsh_wait' ? pageWaitReply : paginateMessagePayload;
      pagination = paginate(finalPayload, {
        maxChars: Math.max(1, MAX_RESULT_CHARS - envelopeLength),
        messageSeq: pagingMessageSeq,
        offset: pagingOffsetRaw,
      });
      finalPayload = pagination.payload;
    }
    // 只有「完整交给模型」的消息才能推进游标。分页发生截断/续读时改用
    // delivered 副本（只含完整消息且不带 completed/nextSeq 跳变）；未截断
    // 时保持原有 parsed 语义（含 completed nextSeq）。
    const useDelivered =
      pagination !== null &&
      (pagination.truncated || pagination.missingTarget || pagination.needsFullText);
    const cursorPayload = useDelivered ? pagination.delivered : parsed;
    if (name === 'dsh_context' && successStatus) {
      recordDeliveredCursor(economyState, deliveredSid, cursorPayload);
    }
    if (name === 'dsh_wait') {
      recordDeliveredCursor(economyState, deliveredSid, cursorPayload);
      recordBatchDeliveredCursors(economyState, cursorPayload);
    }
    pretty = JSON.stringify(finalPayload);
    if (finalPayload?.ok === false) bodyOk = false;
    // 正常跑完但退出码非零的命令仍是「工具调用成功」：桥回
    // { ok:false, code:'EXEC_FAILED', exitCode:N, timedOut:false }。
    // spawn 失败、超时、越权与 HTTP 4xx/5xx 依然按工具错误上报。
    if (
      name === 'dsh_exec' &&
      response.status >= 200 &&
      response.status < 300 &&
      parsed &&
      typeof parsed === 'object' &&
      parsed.code === 'EXEC_FAILED' &&
      typeof parsed.exitCode === 'number' &&
      parsed.timedOut !== true
    ) {
      execCompletedFailure = true;
    }
  } catch {
    /* non-JSON body: surface the raw text */
  }

  // 2xx is success: the dialogue-library sync answers 202 + jobId by contract.
  const isError =
    response.status < 200 || response.status >= 300 || (!bodyOk && !execCompletedFailure);
  return textResult(`HTTP ${response.status}\n${pretty}`, isError);
}

/* ------------------------------------------------------------------ *
 * JSON-RPC framing
 * ------------------------------------------------------------------ */

/** @param {Buffer} buffer */
function findHeaderTerminator(buffer) {
  const crlf = buffer.indexOf('\r\n\r\n');
  const lf = buffer.indexOf('\n\n');
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) return { index: crlf, separatorLength: 4 };
  if (lf !== -1) return { index: lf, separatorLength: 2 };
  return null;
}

/** @param {Buffer} buffer */
function looksLikeHeaders(buffer) {
  const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('latin1').toLowerCase();
  return preview.startsWith('content-length:') || preview.startsWith('content-type:');
}

/** @param {unknown} payload @param {'header'|'line'} framing */
function writeFrame(payload, framing) {
  const text = JSON.stringify(payload);
  if (framing === 'header') {
    const body = Buffer.from(text, 'utf8');
    process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'latin1'), body]));
  } else {
    process.stdout.write(Buffer.from(`${text}\n`, 'utf8'));
  }
}

function rpcError(id, code, message, framing, data, write = writeFrame) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  write({ jsonrpc: '2.0', id: id === undefined ? null : id, error }, framing);
}

function rpcResult(id, result, framing, write = writeFrame) {
  write({ jsonrpc: '2.0', id, result }, framing);
}

const DSH_PILOTS_FALLBACK_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

/** @param {object} tool */
function publicTool(tool) {
  const annotations =
    getMcpAnnotations(tool.name) ??
    (tool.name === 'dsh_pilots' ? DSH_PILOTS_FALLBACK_ANNOTATIONS : undefined);
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations,
  };
}

function handleInitialize(params) {
  const elicitation = params?.capabilities?.elicitation;
  supportsForms = !!elicitation && typeof elicitation === 'object' &&
    (Object.keys(elicitation).length === 0 || !!elicitation.form);
  // A re-initialize starts a new connection: any proof from the previous
  // epoch is invalidated immediately.
  beginNewConnection(params);
  const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
  return {
    protocolVersion: requested || DEFAULT_PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: false }, logging: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions:
      'Unified DSH x Antigravity x Codex bridge client. Read tools (dsh_context, dsh_quote_session, dsh_wait, dsh_notify, dsh_ask, dsh_approve, tri_status, dsh_read_batch, dsh_search, dsh_exec_status) use the read secret and never prompt. ' +
      'agy_consult, agy_review and bridge_plan_chunks use the consult secret and are zero-hop: hopDepth must be 0. ' +
      'dsh_exec, dsh_create_session, dsh_send_message, dsh_cancel_turn, dsh_dialogue_sync and dsh_dispatch_chunks use the exec secret and prompt for approval on every call.',
  };
}

async function dispatch(message, framing, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const emit = typeof opts.writeFrame === 'function' ? opts.writeFrame : writeFrame;
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== null && message.id !== undefined;
  const id = hasId ? message.id : null;
  const method = typeof message.method === 'string' ? message.method : '';

  if (!method && hasId && questions.has(id)) {
    const result = message.result;
    questions.get(id)(message.jsonrpc === '2.0' && !message.error &&
      result?.action === 'accept' && result.content?.trust === true);
    return;
  }
  if (!hasId && method === 'notifications/cancelled') {
    // Cancellation only aborts the current MCP wait connection.  It never
    // sends a cancel-turn request to the bridge or touches the task itself.
    activeCalls.get(message.params?.requestId)?.abort();
    return;
  }
  if (!method) {
    if (hasId) rpcError(id, -32600, 'Invalid Request: missing method', framing, undefined, emit);
    return;
  }

  if (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') {
    if (hasId) rpcError(id, -32600, 'Invalid Request: jsonrpc must be "2.0"', framing, undefined, emit);
    return;
  }

  // Notifications are never answered.
  if (!hasId) return;

  try {
    switch (method) {
      case 'initialize':
        rpcResult(id, handleInitialize(message.params), framing, emit);
        return;
      case 'ping':
        rpcResult(id, {}, framing, emit);
        return;
      case 'tools/list':
        rpcResult(id, { tools: TOOLS.map(publicTool) }, framing, emit);
        return;
      case 'tools/call': {
        const params = message.params && typeof message.params === 'object' ? message.params : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (!name) {
          rpcError(id, -32602, 'Invalid params: tools/call requires a tool name', framing, undefined, emit);
          return;
        }
        const controller = new AbortController();
        activeCalls.set(id, controller);
        try {
          const result = await toolContext.run(
            { framing, signal: controller.signal },
            () => callTool(name, args, { signal: controller.signal }),
          );
          rpcResult(id, result, framing, emit);
        } finally {
          activeCalls.delete(id);
        }
        return;
      }
      case 'shutdown':
        for (const call of activeCalls.values()) call.abort();
        invalidateClientHostBudget('shutdown');
        rpcResult(id, {}, framing, emit);
        return;
      case 'resources/list':
        rpcResult(id, { resources: [] }, framing, emit);
        return;
      case 'prompts/list':
        rpcResult(id, { prompts: [] }, framing, emit);
        return;
      default:
        rpcError(id, -32601, `Method not found: ${method}`, framing, undefined, emit);
    }
  } catch (error) {
    if (hasId) {
      const messageText = error && error.message ? error.message : String(error);
      rpcError(id, -32603, `Internal error: ${messageText}`, framing, undefined, emit);
    } else {
      process.stderr.write(
        `[${SERVER_NAME}] notification handler failed: ${error && error.message ? error.message : String(error)}\n`,
      );
    }
  }
}

/* ------------------------------------------------------------------ *
 * stdin parser: both framings, incremental
 * ------------------------------------------------------------------ */

function start() {
  let buffer = Buffer.alloc(0);

  const emit = (text, framing) => {
    if (!text.trim()) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      rpcError(null, -32700, 'Parse error: frame body is not valid JSON', framing);
      return;
    }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      rpcError(null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object', framing);
      return;
    }
    void dispatch(message, framing);
  };

  const pump = () => {
    for (;;) {
      let offset = 0;
      while (offset < buffer.length && (buffer[offset] === 0x0a || buffer[offset] === 0x0d)) offset += 1;
      if (offset > 0) buffer = buffer.subarray(offset);
      if (buffer.length === 0) return;

      if (looksLikeHeaders(buffer)) {
        const terminator = findHeaderTerminator(buffer);
        if (!terminator) return; // need more bytes
        const headerText = buffer.subarray(0, terminator.index).toString('latin1');
        const lengthMatch = /content-length:\s*(\d+)/i.exec(headerText);
        const bodyStart = terminator.index + terminator.separatorLength;
        if (!lengthMatch) {
          buffer = buffer.subarray(bodyStart);
          continue;
        }
        const bodyLength = Number(lengthMatch[1]);
        if (!Number.isFinite(bodyLength) || bodyLength < 0) {
          buffer = buffer.subarray(bodyStart);
          continue;
        }
        if (buffer.length < bodyStart + bodyLength) return; // need more bytes
        const body = buffer.subarray(bodyStart, bodyStart + bodyLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + bodyLength);
        emit(body, 'header');
        continue;
      }

      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      const line = buffer.subarray(0, newline).toString('utf8');
      buffer = buffer.subarray(newline + 1);
      emit(line, 'line');
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      pump();
    } catch (error) {
      process.stderr.write(
        `[${SERVER_NAME}] framing error: ${error && error.message ? error.message : String(error)}\n`,
      );
      buffer = Buffer.alloc(0);
    }
  });

  process.stdin.on('end', () => {
    for (const call of activeCalls.values()) call.abort();
    invalidateClientHostBudget('stdin_end');
    try {
      const tail = buffer.toString('utf8').trim();
      if (tail && !looksLikeHeaders(buffer)) emit(tail, 'line');
    } catch {
      /* ignore a malformed trailing frame */
    }
    buffer = Buffer.alloc(0);
  });

  process.stdin.on('error', () => {
    process.exitCode = 0;
  });

  process.stdout.on('error', () => {
    // The Codex side hung up: stop writing and let the process drain.
    process.exitCode = 0;
  });

  process.on('uncaughtException', (error) => {
    process.stderr.write(
      `[${SERVER_NAME}] uncaught: ${error && error.stack ? error.stack : String(error)}\n`,
    );
  });
  process.on('unhandledRejection', (error) => {
    process.stderr.write(
      `[${SERVER_NAME}] unhandled rejection: ${error && error.stack ? error.stack : String(error)}\n`,
    );
  });

  process.stderr.write(
    `[${SERVER_NAME}] v${SERVER_VERSION} ready (stdio, dual framing, ${TOOLS.length} tools)\n`,
  );
}

export { callTool, dispatch };

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule()) start();
