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
 *                      dsh_ask, dsh_approve, dsh_dialogue_library, tri_status
 *   - consultSecret -> agy_consult, agy_review, bridge_plan_chunks (zero hop)
 *   - execSecret    -> dsh_exec, dsh_create_session, dsh_send_message,
 *                      dsh_cancel_turn, dsh_dialogue_sync, dsh_dispatch_chunks
 *
 * Secrets never reach stdout, stderr or any tool result: only HTTP status codes
 * and the bridge's JSON body are surfaced. The exec tools are additionally
 * marked `"approval_mode": "prompt"` in .mcp.json, so the user sees a prompt on
 * the Codex side before any of them runs.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { clampWaitSegmentMs, isWaitRoute, waitOptions } from './lib/wait-timeout.mjs';
import { compactResponse, isVerboseResponse } from './lib/sparse-response.mjs';
import {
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
  shouldAutoContinueBatchWait,
  shouldAutoContinueWait,
} from './lib/economy-guard.mjs';

const SERVER_NAME = 'tri-codex-bridge';
const SERVER_VERSION = '0.6.0';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

const BRIDGE_CLIENT_HEADER = `${SERVER_NAME}/${SERVER_VERSION}`;
const DISCOVERY_FILENAME = 'dsh-codex-client.json';

const READ_TIMEOUT_MS = 30_000;
const EXEC_TIMEOUT_MS = 300_000;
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
    description:
      'Read the registered DSH workspace context: roots, sessions, bridge health and optionally a transcript excerpt. Read-only, no approval prompt.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace root to describe. Defaults to the registered root.' },
        includeTranscript: { type: 'boolean', description: 'Include the newest transcript excerpt.' },
        sessionId: { type: 'string', description: 'Read this specific host session transcript instead of the newest one.' },
        sinceSeq: { type: 'number', description: 'Only include transcript messages with a sequence number greater than this.' },
        limit: { type: 'number', description: 'Maximum transcript messages to return (default 20).' },
        maxMessageChars: {
          type: 'number',
          description: 'Explicit positive cap on one assistant body (adds truncated/originalChars). Omit for full text.',
        },
        messageSeq: {
          type: 'number',
          description: 'Sequence number of the oversized message to continue (from a truncated page metadata).',
        },
        messageOffset: {
          type: 'number',
          description: 'Character offset inside that message to continue reading (value of nextOffset).',
        },
        offset: { type: 'number', description: 'Alias of messageOffset.' },
        full: { type: 'boolean', description: 'Bypass the incremental cursor dedupe and return the full payload.' },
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
    description:
      'Read one session by Session ID across DSH / AGY / Codex: pure human-AI dialogue (view="dialogue", optional turn slice) or per-turn tool evidence (view="evidence"). ' +
      'Use provider="auto" unless you know the host; ambiguous ids are refused instead of guessed. ' +
      'Legacy v0.2 calls (sessionId + startSeq/endSeq/maxBytes only) keep returning the DSH transcript lines.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Session id to read (any of the three hosts).' },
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
        maxChars: { type: 'integer', description: 'Character budget for the returned text.' },
        workspaceRoot: { type: 'string', description: 'Workspace that owns the session (cross-workspace reads are refused).' },
        grantToken: {
          type: 'string',
          description:
            'Single-use grant token from a prior WORKSPACE_SCOPE_DENIED 403 response; ONLY pass after explicit user confirmation in the host UI.',
        },
        grantMode: {
          type: 'string',
          enum: ['once', 'workspace'],
          description:
            'once = read this session once without widening whitelist; workspace = hot-register sessionWorkspaceRoot without restarting DSH.',
        },
        startSeq: { type: 'number', description: 'Legacy: first sequence number to include (1-based).' },
        endSeq: { type: 'number', description: 'Legacy: last sequence number to include.' },
        maxBytes: { type: 'number', description: 'Legacy byte budget for the quoted text (server caps at 16384).' },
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
      'Preferred blocking wait for a DSH session turn to end (`turn_end`) or for inbox activity (answers, approvals, notifications). ' +
      'Use this instead of polling `dsh_context` / `tri_status`. Single target via `sessionId` / `askId` / `approvalId`; ' +
      'batch via a non-empty `targets` array, typically with `returnWhen: "all_or_urgent"`, which auto-routes to /bridge/wait-batch.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Wait on this session.' },
        askId: { type: 'string', description: 'Wait for a reply to this question id.' },
        approvalId: { type: 'string', description: 'Wait for this approval id to be decided.' },
        completionMarker: { type: 'string', description: 'Require this exact last line in the final assistant reply.' },
        sinceSeq: { type: 'number', description: 'Return only items after this sequence number.' },
        messageSeq: {
          type: 'number',
          description: 'Sequence number of the oversized message to continue (from a truncated page metadata).',
        },
        messageOffset: {
          type: 'number',
          description: 'Character offset inside that message to continue reading (value of nextOffset).',
        },
        offset: { type: 'number', description: 'Alias of messageOffset.' },
        runId: {type:'string'},
        chunkId: {type:'string'},
        traceId: {type:'string'},
        timeoutSec: {
          type: 'number',
          description: 'Wait in seconds (default 180, capped at 270 to fit the MCP deadline). Takes precedence over timeoutMs.',
        },
        timeoutMs: { type: 'number', description: 'Wait in ms (default 180000, capped at 270000 to fit MCP deadline).' },
        stallTimeoutMs: { type: 'number', description: 'Treat the wait as stalled after this many milliseconds.' },
        stallTimeoutSec: { type: 'number', description: 'Treat the wait as stalled after this many seconds.' },
        returnWhen: {
          type: 'string',
          enum: ['all', 'any', 'all_or_urgent'],
          description: 'Batch completion rule: all (default) | any | all_or_urgent (return once all targets finish or an urgent target needs attention).',
        },
        messagesMode: {
          type: 'string',
          enum: ['final_only', 'all'],
          description: 'Which transcript messages to return: final_only | all.',
        },
        waitId: { type: 'string', description: 'Optional waiter id echoed back by the bridge.' },
        mode: { type: 'string', enum: ['all', 'any'], description: 'Legacy per-target completion rule.' },
        waitMode: {
          type: 'string',
          enum: ['legacy', 'turn_end'],
          description: 'turn_end (default) | legacy: while the turn runs, only a frozen stream counts as stalled.',
        },
        compactUnsettled: {
          type: 'boolean',
          description: 'Drop empty answer placeholders while a turn is unsettled (default true).',
        },
        targets: {
          type: 'array',
          items: { type: 'object' },
          description: 'Batch targets ({ sessionId, askId, approvalId, sinceSeq }). Non-empty switches to /bridge/wait-batch.',
        },
        maxConcurrency: { type: 'number', description: 'Batch concurrency cap.' },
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
    description: 'Post a short notification into the DSH inbox. Read-scope: it never changes workspace files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'Notification body.' },
        title: { type: 'string', description: 'Optional short title.' },
        level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'Severity (default info).' },
        taskId: { type: 'string', description: 'Bridge task id this notification belongs to.' },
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
    description:
      'Post a question to the DSH inbox and receive a question id; poll it with dsh_wait. Passing askId + reply answers an existing question instead.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string', description: 'Question text (creates a new question).' },
        options: { type: 'array', items: { type: 'string' }, description: 'Optional answer choices.' },
        askId: { type: 'string', description: 'Existing question id to answer.' },
        reply: { type: 'string', description: 'Answer text for an existing question id.' },
        taskId: { type: 'string', description: 'Bridge task id this question belongs to.' },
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
    description: 'Record an allow/deny decision for a pending bridge approval request id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['approvalId', 'decision'],
      properties: {
        approvalId: { type: 'string', description: 'Approval request id (apr_*).' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'Decision to record.' },
        reason: { type: 'string', description: 'Optional reason shown to the DSH user.' },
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
    description:
      'Handshake with the unified bridge: service id, boot/build ids, code freshness, driver availability and the authenticated clientId. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'agy_consult',
    scope: 'consult',
    method: 'POST',
    route: '/bridge/peer/agy/consult',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Zero-hop consult with Antigravity',
    description:
      'Ask the local Antigravity (AGY) peer directly through the bridge. The server forces a read-only sandbox and never forwards a hop counter; `hopDepth` must stay 0, and any other value is refused with 403 RECURSIVE_CONSULT_DENIED. No approval prompt.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        cwd: { type: 'string', description: 'Registered workspace for this peer turn.' },
        prompt: { type: 'string', description: 'Task or question handed to AGY.' },
        title: { type: 'string', description: 'Optional AGY conversation title.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files to attach for AGY.' },
        async: { type: 'boolean', description: 'Launch this consult as a background job and return a jobId immediately.' },
        requestId: {
          type: 'string',
          description: 'Idempotency key: same id + same input reuses one async job; a different payload yields 409 IDEMPOTENCY_CONFLICT.',
        },
        jobId: { type: 'string', description: 'Return one async consult job view instead of starting a new consult.' },
        hopDepth: { type: 'number', description: 'Hop counter, passed through verbatim. Only 0 is accepted.' },
        timeoutSec: {
          type: 'number',
          description: 'Turn budget in seconds forwarded to the AGY driver (defaults to the async job execution budget).',
        },
        executionTimeoutSec: {
          type: 'number',
          description: 'Async job wall-clock budget in seconds (default 900); the job is terminated when it elapses.',
        },
        stallTimeoutSec: {
          type: 'number',
          description:
            'Async stall budget in seconds (default 240 for agy, same as codex). Activity resets it; 0 disables stall detection.',
        },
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
    description:
      'Run an adversarial review on the AGY peer through the bridge. Same zero-hop rule as agy_consult: a non-zero hopDepth is refused with 403 RECURSIVE_CONSULT_DENIED.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        cwd: { type: 'string', description: 'Registered workspace for this peer turn.' },
        diffText: { type: 'string', description: 'Unified diff under review.' },
        requirementText: { type: 'string', description: 'Requirement the diff must satisfy.' },
        prompt: { type: 'string', description: 'Extra reviewer instruction.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files under review.' },
        async: { type: 'boolean', description: 'Launch this review as a background job and return a jobId immediately.' },
        requestId: { type: 'string', description: 'Idempotency key for the async review job.' },
        jobId: { type: 'string', description: 'Return one async review job view instead of starting a new review.' },
        hopDepth: { type: 'number', description: 'Hop counter, passed through verbatim. Only 0 is accepted.' },
        timeoutSec: {
          type: 'number',
          description: 'Turn budget in seconds forwarded to the AGY driver (defaults to the async job execution budget).',
        },
        executionTimeoutSec: {
          type: 'number',
          description: 'Async job wall-clock budget in seconds (default 900); the job is terminated when it elapses.',
        },
        stallTimeoutSec: {
          type: 'number',
          description:
            'Async stall budget in seconds (default 240 for agy, same as codex). Activity resets it; 0 disables stall detection.',
        },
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
    description:
      'Report one async AGY consult/review job: the true task status plus waitStatus. A pure handle lookup — it never spends a provider turn and never prompts for approval.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job id returned by agy_consult / agy_review with async: true.' },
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
    description:
      'Block up to timeoutMs on one async AGY job. A timeout returns waitStatus="timeout" with the job still running and never cancels it; the budget comes back as requestedWaitMs / effectiveWaitMs / clamped / clampReason.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job id returned by agy_consult / agy_review with async: true.' },
        timeoutMs: { type: 'number', description: 'Blocking budget in milliseconds (default 120000, floored at 1000).' },
        timeoutSec: { type: 'number', description: 'Same budget expressed in seconds.' },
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
    description:
      'Cancel one async AGY job: abort it, kill only the PIDs it registered and release its session/thread lock. Consult-scope, no approval prompt.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job id returned by agy_consult / agy_review with async: true.' },
        reason: { type: 'string', description: 'Optional cancel reason recorded in meta.json.' },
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
    description:
      'Validate a parallel chunk contract (owned files, read-only refs, dependencies, cycles) and return the dependency-ordered waves. Consult-scope, no writes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chunks: {
          type: 'array',
          description: 'Chunk list: { chunkId, ownedFiles[], readOnlyRefs[], verifyCmd, dependsOn[] }.',
          items: { type: 'object' },
        },
        contract: {
          type: 'object',
          description: 'Alternative wrapper: { chunks, maxConcurrency }.',
          properties: {
            chunks: { type: 'array', items: { type: 'object' } },
            maxConcurrency: { type: 'number' },
          },
        },
        maxConcurrency: { type: 'number', description: 'Maximum chunks per wave (default 3).' },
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
      'Execute one file or command inside the registered workspace with the host environment sanitized. Requires the exec secret and an explicit user approval prompt on the Codex side. ' +
      'Merge `build + test + git diff --stat` into one exec script so a single approval covers all of them. ' +
      'For long builds pass `async: true` to get `execJobId`/`jobId` immediately, then claim with `jobId` (+ `waitTimeoutMs`); the default result returns only exitCode, a short failure summary and logPath to keep tokens low.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', description: 'Workspace-relative script to run (.mjs/.js/.cjs/.ps1/.py or a binary).' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed as argv, never a shell string.' },
        cwd: { type: 'string', description: 'Working directory inside the workspace (defaults to the workspace root).' },
        command: { type: 'string', description: 'Shell/binary command to run instead of `file`.' },
        interpreter: { type: 'string', description: 'auto | node | powershell | python (default auto).' },
        timeoutSec: { type: 'number', description: 'Hard timeout in seconds (default 60).' },
        maxOutputChars: { type: 'number', description: 'stdout/stderr capture cap (default 20000).' },
        async: {
          type: 'boolean',
          description: 'Run as a background job and return {execJobId, jobId, status, logPath} immediately; claim later with jobId + waitTimeoutMs.',
        },
        jobId: {
          type: 'string',
          description: 'Async exec job id from a previous async:true call: return current status, and once terminal, exitCode + failure summary + logPath reference.',
        },
        waitTimeoutMs: {
          type: 'number',
          description: 'With jobId: block up to this many milliseconds for completion before returning the current status (default 0 = status only).',
        },
        taskId: { type: 'string', description: 'Bridge task id this execution belongs to.' },
        execTicket: { type: 'string', description: 'One-shot exec ticket for tier-B bridges (requireServerTicket).' },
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
    description:
      'Create a new DSH session bound to a workspace so bulk re-encoding or scripted delegation can run there. ' +
      'Provide `cwd` or `workspaceRoot` (optional pair); with `waitTimeoutSec` (0-150s) the call synchronously waits for a short task to settle. ' +
      'Requires the exec secret and user approval.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Working directory for the new session; optional alternative to workspaceRoot.' },
        workspaceRoot: { type: 'string', description: 'Workspace the new session must be scoped to; optional alternative to cwd.' },
        sessionId: { type: 'string', description: 'Optional existing session id to bind/reuse.' },
        threadOrConvId: { type: 'string', description: 'Optional host thread/conversation id for session creation.' },
        requestId: { type: 'string', description: 'Idempotency key: retries with the same requestId reuse the created session/turn.' },
        waitTimeoutSec: {
          type: 'number',
          description: 'Synchronously wait up to this many seconds (0-150) for a short task to finish before returning.',
        },
        waitId: { type: 'string', description: 'Optional waiter id echoed back by the bridge.' },
        title: { type: 'string', description: 'Optional session title.' },
        preset: { type: 'string', description: 'Optional agent preset id.' },
        prompt: { type: 'string', description: 'Optional first prompt for the new session.' },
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
    description:
      'Validate a multi-file chunk contract and dispatch every ready chunk in Wave 0 concurrently in one call. ' +
      'One approval covers the whole batch; a contract violation is refused with zero side effects. ' +
      'The response `targets` feed straight into dsh_wait. Requires the exec secret and user approval.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['chunks'],
      properties: {
        cwd: { type: 'string', description: 'Working directory for dispatched chunks (defaults to the workspace root).' },
        workspaceRoot: {
          type: 'string',
          description: 'Workspace the dispatched chunks must be scoped to; optional alternative to cwd.',
        },
        threadOrConvId: { type: 'string', description: 'Optional host thread/conversation id for the dispatched sessions.' },
        titlePrefix: { type: 'string', description: 'Optional prefix applied to every dispatched chunk title.' },
        maxConcurrency: { type: 'number', description: 'Maximum chunks dispatched concurrently in Wave 0 (default 3).' },
        chunks: {
          type: 'array',
          description: 'Chunk list; each item: { chunkId, ownedFiles[], readOnlyRefs?, verifyCmd?, dependsOn?, prompt, title?, sessionId?, cwd?, workspaceRoot? }.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['chunkId', 'ownedFiles', 'prompt'],
            properties: {
              chunkId: { type: 'string', description: 'Unique chunk id within the contract.' },
              ownedFiles: {
                type: 'array',
                items: { type: 'string' },
                description: 'Files exclusively owned by this chunk (no overlap across chunks).',
              },
              readOnlyRefs: {
                type: 'array',
                items: { type: 'string' },
                description: 'Files this chunk may read but never writes.',
              },
              verifyCmd: { type: 'string', description: 'Verification command the chunk must run before reporting done.' },
              dependsOn: {
                type: 'array',
                items: { type: 'string' },
                description: 'Chunk ids that must finish before this chunk may start.',
              },
              prompt: { type: 'string', description: 'Task prompt delivered to the chunk session.' },
              title: { type: 'string', description: 'Optional session title for this chunk.' },
              sessionId: { type: 'string', description: 'Optional existing session id to bind/reuse for this chunk.' },
              cwd: { type: 'string', description: 'Optional per-chunk working directory.' },
              workspaceRoot: { type: 'string', description: 'Optional per-chunk workspace root.' },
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
    description:
      'Deliver a task message to an existing DSH session and get a turn handle back. Requires the exec secret and user approval.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Target DSH session id.' },
        text: { type: 'string', description: 'Message body to deliver.' },
        message: { type: 'string', description: 'Alias of text.' },
        prompt: { type: 'string', description: 'Deprecated alias of text.' },
        mode: { type: 'string', enum: ['auto', 'steer', 'queue'], description: 'Default auto uses host steer for a running session, queue for idle.' },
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
    description:
      'Cancel an in-flight DSH turn owned by this bridge. Requires the exec secret and user approval; never cancels unrelated sessions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'DSH session id owning the turn.' },
        turnId: { type: 'string', description: 'Optional specific turn id.' },
        reason: { type: 'string', description: 'Optional cancellation reason.' },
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
    description:
      'Archive-first dialogue library: list indexed sessions, search archived dialogue, or read index/sync status. ' +
      'Entries carry provider / sessionId / turnCount, so a hit feeds dsh_quote_session with zero field renaming. Read-only, no approval prompt.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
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
    },
  },
  {
    name: 'dsh_dialogue_sync',
    scope: 'exec',
    method: 'POST',
    route: '/bridge/dialogue-library/sync',
    timeoutMs: EXEC_TIMEOUT_MS,
    title: 'Sync the dialogue library',
    description:
      'Start one dialogue-library archive sync and get 202 + jobId back for polling. Requires the exec secret and user approval. ' +
      'There is deliberately no force knob: a model cannot escalate a sync into a rebuild.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        providers: { type: 'array', items: { type: 'string' }, description: 'Providers to sync (def: every enabled one).' },
        sinceMs: { type: 'number', description: 'Only sync turns at/after this epoch ms.' },
        limit: { type: 'number', description: 'Max sessions per provider.' },
        concurrency: { type: 'number', description: 'Provider workers (def 2).' },
        verbose: { type: 'boolean', default: false, description: 'Return the full unsimplified payload (def false: sparse).' },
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
      description: 'Return the full unsimplified bridge payload (def false: sparse).',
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

function loadDiscovery() {
  const file = discoveryFilePath();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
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

  return {
    file,
    baseUrl,
    clientId: typeof parsed.clientId === 'string' ? parsed.clientId : '',
    requireServerTicket: parsed.requireServerTicket === true,
    readSecret,
    consultSecret,
    execSecret,
  };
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
 * @param {string} baseUrl
 * @param {'GET'|'POST'} method
 * @param {string} routePath
 * @param {string} secret
 * @param {Record<string, unknown>} payload
 * @param {number} timeoutMs
 * @returns {Promise<{status: number, text: string}>}
 */
function requestBridge(baseUrl, method, routePath, secret, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(routePath, baseUrl);
    } catch {
      reject(new Error(`BRIDGE_URL_INVALID: ${routePath} against ${baseUrl}`));
      return;
    }

    const body = method === 'GET' ? null : Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
    const request = http.request(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method,
        agent: false,
        headers: {
          accept: 'application/json',
          'x-bridge-secret': secret,
          'x-dsh-bridge-client': BRIDGE_CLIENT_HEADER,
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') });
        });
        response.on('error', reject);
      },
    );

    const timer = setTimeout(() => {
      request.destroy(new Error('BRIDGE_TIMEOUT: bridge did not answer in time'));
    }, Math.max(1000, Number(timeoutMs) || READ_TIMEOUT_MS));
    timer.unref?.();

    request.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    request.on('close', () => clearTimeout(timer));
    request.end(body ?? undefined);
  });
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
  if (isVerboseResponse({ verbose: opts.verbose === true })) return payload;
  if (!Object.prototype.hasOwnProperty.call(payload, 'turns')) return payload;

  const { turns: _turns, ...rest } = payload;
  return rest;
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
  baseUrl,
  method,
  routePath,
  secret,
  initialPayload,
  initialTimeoutMs,
) {
  const isBatch = routePath === '/bridge/wait-batch' || Array.isArray(initialPayload?.targets);
  // 中间轮次只推进本次续等用的临时游标；全局游标等最终分页结果确定后再提交，
  // 避免中间消息在最终输出里被截断时已被提前跳过。
  const cursorState = {
    cursors: new Map(economyState.cursors),
    lastPreviews: economyState.lastPreviews,
  };
  const deadline = Date.now() + CLIENT_WAIT_TOTAL_BUDGET_MS;
  let payload = initialPayload;
  let timeoutMs = initialTimeoutMs;
  let prevPayload = null;
  let attempt = 0;
  let lastResponse = null;
  const rounds = [];

  for (;;) {
    const remainingBefore = deadline - Date.now();
    const requestTimeoutMs = clampWaitSegmentMs(
      Math.min(timeoutMs, remainingBefore > 0 ? remainingBefore : 1000),
    );
    let response;
    try {
      response = await requestBridge(baseUrl, method, routePath, secret, payload, requestTimeoutMs);
    } catch (error) {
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
    if (nextRemaining <= 0) break;
    const requestedMs = Number(payload.timeoutMs);
    const baseRequestedMs = Number.isFinite(requestedMs) && requestedMs > 0 ? requestedMs : 180_000;
    nextPayload.timeoutMs = clampWaitSegmentMs(Math.min(baseRequestedMs, nextRemaining));
    nextPayload.timeoutSec = Math.max(1, Math.round(nextPayload.timeoutMs / 1000));
    if (Number.isFinite(Number(nextPayload.stallTimeoutMs))) {
      nextPayload.stallTimeoutMs = Math.min(Number(nextPayload.stallTimeoutMs), nextPayload.timeoutMs);
    }
    if (isBatch && Array.isArray(nextPayload.targets)) {
      nextPayload.targets = nextPayload.targets.map((target) => {
        if (!target || typeof target !== 'object' || Array.isArray(target)) return target;
        const copy = { ...target };
        if (Number.isFinite(Number(copy.stallTimeoutMs))) {
          copy.stallTimeoutMs = Math.min(Number(copy.stallTimeoutMs), nextPayload.timeoutMs);
        }
        return copy;
      });
    }

    prevPayload = parsed;
    payload = nextPayload;
    timeoutMs = clampWaitSegmentMs(Math.min(timeoutMs, nextRemaining));
    attempt += 1;
  }

  if (rounds.length > 1) {
    const merged = mergeWaitPayloads(rounds);
    if (merged && lastResponse) {
      return { status: lastResponse.status, text: JSON.stringify(merged) };
    }
  }
  return lastResponse;
}

/**
 * Run one bridge tool call. Every failure is converted into an MCP tool result
 * with `isError: true`; secrets are never echoed into that text.
 *
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function callTool(name, args) {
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

  let secret;
  try {
    secret = secretForScope(discovery, spec.scope);
  } catch (error) {
    return textResult(error && error.message ? error.message : String(error), true);
  }

  // `verbose` 是纯客户端开关：摘掉之后再下发，桥端 schema 不认识它。
  let callArgs = args && typeof args === 'object' ? { ...args } : {};
  const verbose = callArgs.verbose === true;
  delete callArgs.verbose;

  // P0-1 省流护栏：请求前注入默认上限/默认等待模式/安全游标。
  if (name === 'dsh_context') callArgs = prepareContextArgs(callArgs, economyState);
  if (name === 'dsh_wait') callArgs = prepareWaitArgs(callArgs, economyState);

  // P0 [201] 单条超限消息的 offset 续读：显式带 messageSeq / messageOffset
  // （offset 为别名）时，目标消息必须拿全文；否则服务端 maxMessageChars 会把
  // 续读请求再次截成摘要，后半段永远读不到。
  const pagingMessageSeq = callArgs.messageSeq;
  const pagingOffsetRaw = callArgs.messageOffset !== undefined ? callArgs.messageOffset : callArgs.offset;
  const pagingActive =
    pagingMessageSeq !== undefined ||
    (Number.isFinite(Number(pagingOffsetRaw)) && Number(pagingOffsetRaw) > 0);
  if (name === 'dsh_context' && pagingActive) delete callArgs.maxMessageChars;

  const routePath = typeof spec.route === 'function' ? spec.route(callArgs, { verbose }) : spec.route;
  const method = typeof spec.method === 'function' ? spec.method(callArgs) : spec.method;

  // `action` 只是路由判别符，桥端三个端点都不认识它；契约外字段一律不下发。
  if (name === 'dsh_dialogue_library') {
    if (dialogueLibraryAction(callArgs) === 'search' && !(typeof callArgs.query === 'string' && callArgs.query.trim() !== '')) {
      return textResult('QUERY_REQUIRED: action="search" requires a non-empty query', true);
    }
    delete callArgs.action;
  }
  // 纵深防御：即使有人在 schema 之外硬塞 `force`，也不允许它抵达 sync 端点。
  if (name === 'dsh_dialogue_sync') delete callArgs.force;

  // `/bridge/wait*` 在服务端阻塞到 `turn/end`，固定 READ_TIMEOUT_MS 会误报 BRIDGE_TIMEOUT。
  // `/bridge/peer/<p>/wait` 同理：HTTP 预算必须比服务端的等待预算更长。
  let payload = callArgs;
  let timeoutMs = spec.timeoutMs;
  if (isWaitRoute(routePath)) {
    const resolved = waitOptions(callArgs);
    payload = resolved.payload;
    timeoutMs = resolved.httpMs;
  } else if (name === 'dsh_create_session' && Number.isFinite(Number(callArgs.waitTimeoutSec)) && Number(callArgs.waitTimeoutSec) > 0) {
    // 同步等待短任务收口：服务端最多等 150s，客户端预算给足余量并封顶 180s。
    timeoutMs = Math.min(180_000, Math.ceil(Math.min(150, Number(callArgs.waitTimeoutSec))) * 1000 + 25_000);
  } else if (name === 'dsh_exec') {
    // 长命令 / 异步领取等待：服务端最多等 600s，客户端预算必须比服务端晚放手，封顶 615s。
    if (Number.isFinite(Number(callArgs.timeoutSec)) && Number(callArgs.timeoutSec) > 0) {
      timeoutMs = Math.min(615_000, Math.max(1, Math.min(600, Number(callArgs.timeoutSec))) * 1000 + 15_000);
    }
    if (Number.isFinite(Number(callArgs.waitTimeoutMs)) && Number(callArgs.waitTimeoutMs) > 0) {
      const waitBudget = Math.min(615_000, Math.min(600_000, Math.floor(Number(callArgs.waitTimeoutMs))) + 15_000);
      timeoutMs = Math.max(timeoutMs, waitBudget);
    }
  } else if (spec.jobWait === true) {
    const requested = Number(callArgs.timeoutMs);
    const waitMs =
      Number.isFinite(requested) && requested >= 0 ? Math.min(600_000, Math.floor(requested)) : 120_000;
    payload = { ...callArgs, timeoutMs: waitMs };
    timeoutMs = Math.min(615_000, Math.max(waitMs + 20_000, 20_000));
  }

  let response;
  try {
    response =
      (routePath === '/bridge/wait' || routePath === '/bridge/wait-batch') && isAutoContinueEnabled()
        ? await requestWaitWithAutoContinue(discovery.baseUrl, method, routePath, secret, payload, timeoutMs)
        : await requestBridge(discovery.baseUrl, method, routePath, secret, payload, timeoutMs);
  } catch (error) {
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
    const quoted = compactQuotePayload(shaped, { tool: name, verbose });
    let finalPayload = quoted;
    let pagination = null;
    if (
      (name === 'dsh_context' || name === 'dsh_wait') &&
      finalPayload &&
      typeof finalPayload === 'object' &&
      !Array.isArray(finalPayload)
    ) {
      const envelopeLength = `HTTP ${response.status}\\n`.length;
      pagination = paginateMessagePayload(finalPayload, {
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
    if (parsed && typeof parsed === 'object' && parsed.ok === false) bodyOk = false;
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

function rpcError(id, code, message, framing, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeFrame({ jsonrpc: '2.0', id: id === undefined ? null : id, error }, framing);
}

function rpcResult(id, result, framing) {
  writeFrame({ jsonrpc: '2.0', id, result }, framing);
}

/** @param {object} tool */
function publicTool(tool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

function handleInitialize(params) {
  const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
  return {
    protocolVersion: requested || DEFAULT_PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: false }, logging: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions:
      'Unified DSH x Antigravity x Codex bridge client. Read tools (dsh_context, dsh_quote_session, dsh_wait, dsh_notify, dsh_ask, dsh_approve, tri_status) use the read secret and never prompt. ' +
      'agy_consult, agy_review and bridge_plan_chunks use the consult secret and are zero-hop: hopDepth must be 0. ' +
      'dsh_exec, dsh_create_session, dsh_send_message, dsh_cancel_turn, dsh_dialogue_sync and dsh_dispatch_chunks use the exec secret and prompt for approval on every call.',
  };
}

async function dispatch(message, framing) {
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== null && message.id !== undefined;
  const id = hasId ? message.id : null;
  const method = typeof message.method === 'string' ? message.method : '';

  if (!method) {
    if (hasId) rpcError(id, -32600, 'Invalid Request: missing method', framing);
    return;
  }

  if (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') {
    if (hasId) rpcError(id, -32600, 'Invalid Request: jsonrpc must be "2.0"', framing);
    return;
  }

  // Notifications are never answered.
  if (!hasId) return;

  try {
    switch (method) {
      case 'initialize':
        rpcResult(id, handleInitialize(message.params), framing);
        return;
      case 'ping':
        rpcResult(id, {}, framing);
        return;
      case 'tools/list':
        rpcResult(id, { tools: TOOLS.map(publicTool) }, framing);
        return;
      case 'tools/call': {
        const params = message.params && typeof message.params === 'object' ? message.params : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (!name) {
          rpcError(id, -32602, 'Invalid params: tools/call requires a tool name', framing);
          return;
        }
        rpcResult(id, await callTool(name, args), framing);
        return;
      }
      case 'shutdown':
        rpcResult(id, {}, framing);
        return;
      case 'resources/list':
        rpcResult(id, { resources: [] }, framing);
        return;
      case 'prompts/list':
        rpcResult(id, { prompts: [] }, framing);
        return;
      default:
        rpcError(id, -32601, `Method not found: ${method}`, framing);
    }
  } catch (error) {
    if (hasId) {
      const messageText = error && error.message ? error.message : String(error);
      rpcError(id, -32603, `Internal error: ${messageText}`, framing);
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

start();
