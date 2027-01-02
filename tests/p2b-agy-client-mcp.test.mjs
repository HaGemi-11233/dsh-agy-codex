/**
 * P2-B: AGY 侧薄客户端（clients/agy-plugin）端到端契约测试。
 *
 * 覆盖契约 §1–§6：
 *   1. 0 运行时外部依赖：客户端所有 import 只能是 `node:` 内置或客户端目录内的相对路径。
 *   2. 无缝接管命名：plugin.json name=dsh-bridge / version=0.101.2，mcp_config 指向 tri-agy-mcp.mjs。
 *   3. 三域密钥自动路由：read / consult / exec 各自命中正确路由，越域 403。
 *   4. stdio JSON-RPC：initialize + tools/list（33 个工具）+ NDJSON / Content-Length 双帧兼容。
 *   5. zero-hop：codex_consult 正常往返；hopDepth:1 被服务端 403 RECURSIVE_CONSULT_DENIED。
 *   6. MCP App：resources/list 与 resources/read 能读出 ui/cli-sessions.html 与 ui://dsh-bridge/settings.html。
 *
 * 测试全程在 `os.tmpdir()` 下建临时发现目录与工作区，绝不触碰真实 `~/.dsh`。
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { resolveWaitTimeoutMs, waitOptions } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CLIENT_ROOT = path.join(REPO_ROOT, 'clients', 'agy-plugin');
const CLIENT_BIN = path.join(CLIENT_ROOT, 'bin', 'tri-agy-mcp.mjs');
const APP_URI = 'ui://dsh-bridge/cli-sessions.html';
const SETTINGS_APP_URI = 'ui://dsh-bridge/settings.html';

/** 契约枚举：33 个工具（Batch C 新增 settings / session_manage / handoff_draft，另新增 dsh_pilots、dsh_settings_panel 与 5 个面板专用 cli_app_*）。 */
const EXPECTED_TOOLS = [
  // read
  'tri_status',
  'dsh_context',
  'dsh_wait',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_quote_session',
  'dsh_cli_sessions',
  'dsh_settings_panel',
  'dsh_exec_status',
  // read（对话库：列表 / 检索 / 状态）
  'dsh_dialogue_library',
  // consult（零 DSH LLM 跳数）
  'codex_consult',
  'codex_review',
  'codex_status',
  'codex_wait',
  'codex_cancel',
  'codex_steer',
  'bridge_plan_chunks',
  // exec
  'dsh_exec',
  'dsh_create_session',
  'dsh_dispatch_chunks',
  'dsh_send_message',
  'dsh_cancel_turn',
  // exec（对话库同步：只 202 + jobId，永不暴露 force）
  'dsh_dialogue_sync',
  // Batch C（设置 / 会话管理 / 手动续接草稿）
  'dsh_settings',
  'dsh_session_manage',
  'dsh_handoff_draft',
  // Batch D（主机预算校准/状态）
  'dsh_pilots',
  // MCP App 面板专用（_meta.ui.visibility = ['app']）
  'cli_app_usage',
  'cli_app_stats',
  'cli_app_list',
  'cli_app_get',
  'cli_app_continue',
];

/* ------------------------------------------------------------------ *
 * MCP stdio 测试客户端（同时支持 NDJSON 与 Content-Length 两种帧）
 * ------------------------------------------------------------------ */

class McpStdioClient {
  constructor(child) {
    this.child = child;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.exited = null;

    child.stdout.on('data', (chunk) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });
    child.on('exit', (code, signal) => {
      this.exited = { code, signal };
      for (const [id, slot] of this.pending) {
        clearTimeout(slot.timer);
        slot.reject(new Error(`client exited (code=${code}) before answering request ${id}: ${this.stderr.trim()}`));
        this.pending.delete(id);
      }
    });
  }

  /** 按字节切帧：Content-Length 的语义就是字节，不能按字符数算。 */
  drain() {
    for (;;) {
      let start = 0;
      while (
        start < this.buffer.length &&
        (this.buffer[start] === 0x0a || this.buffer[start] === 0x0d || this.buffer[start] === 0x20 || this.buffer[start] === 0x09)
      ) {
        start += 1;
      }
      if (start > 0) this.buffer = this.buffer.subarray(start);
      if (this.buffer.length === 0) return;

      const head = this.buffer.subarray(0, 15).toString('latin1');
      if (/^content-length\s*:/i.test(head)) {
        const crlf = this.buffer.indexOf(Buffer.from('\r\n\r\n', 'latin1'));
        const lf = crlf === -1 ? this.buffer.indexOf(Buffer.from('\n\n', 'latin1')) : -1;
        const headerEnd = crlf !== -1 ? crlf : lf;
        if (headerEnd === -1) return;
        const separator = crlf !== -1 ? 4 : 2;
        const headerText = this.buffer.subarray(0, headerEnd).toString('latin1');
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!match) {
          this.buffer = this.buffer.subarray(headerEnd + separator);
          continue;
        }
        const bodyStart = headerEnd + separator;
        const length = Number(match[1]);
        if (this.buffer.length < bodyStart + length) return;
        this.onFrame(this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8'));
        this.buffer = this.buffer.subarray(bodyStart + length);
        continue;
      }

      const newline = this.buffer.indexOf(0x0a);
      if (newline === -1) return;
      const line = this.buffer.subarray(0, newline).toString('utf8').trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (line !== '') this.onFrame(line);
    }
  }

  onFrame(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || message.id === undefined || message.id === null) return;
    const slot = this.pending.get(message.id);
    if (!slot) return;
    this.pending.delete(message.id);
    clearTimeout(slot.timer);
    slot.resolve(message);
  }

  write(payload, framing) {
    const json = JSON.stringify(payload);
    if (framing === 'content-length') {
      const body = Buffer.from(json, 'utf8');
      this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      this.child.stdin.write(body);
      return;
    }
    this.child.stdin.write(`${json}\n`);
  }

  request(method, params, options = {}) {
    const framing = options.framing === 'content-length' ? 'content-length' : 'ndjson';
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 20_000;
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for ${method} (id=${id}); stderr=${this.stderr.trim()}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write(payload, framing);
    });
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }, 'ndjson');
  }

  /** tools/call → 直接返回 MCP result 对象（含 content / structuredContent / isError）。 */
  async callTool(name, args, options = {}) {
    const response = await this.request('tools/call', { name, arguments: args || {} }, options);
    assert.ok(response.result, `${name} must return a JSON-RPC result, got: ${JSON.stringify(response)}`);
    return response.result;
  }

  close() {
    try {
      this.child.stdin.end();
    } catch {
      /* already closed */
    }
    try {
      this.child.kill();
    } catch {
      /* already gone */
    }
  }
}

/* ------------------------------------------------------------------ *
 * 共享夹具
 * ------------------------------------------------------------------ */

/** @type {{server: any, client: McpStdioClient, tmpDir: string, workspace: string, codexCalls: any[]}} */
const fixture = {};

before(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2b-agy-'));
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  // 隔离的本地 CLI 会话根，供 cli_app_list / cli_app_get 读取（绝不触碰真实 ~/.gemini）。
  const agyCliHome = path.join(tmpDir, 'agy-cli-home');
  const cliSessionId = 'conv-p2b-cli-01';
  const cliLogsDir = path.join(agyCliHome, 'brain', cliSessionId, '.system_generated', 'logs');
  fs.mkdirSync(cliLogsDir, { recursive: true });
  fs.writeFileSync(
    path.join(cliLogsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-01T00:00:00Z',
        content: '<USER_REQUEST>Inspect bridge status</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T00:00:02Z',
        model: 'gemini-4-hydrogen-low',
        content: 'All good.',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const codexCalls = [];
  const codexDriver = {
    async probe() {
      return { available: true, binPath: 'codex', version: 'test-mock' };
    },
    async consult(request) {
      codexCalls.push({ action: 'consult', request });
      return {
        ok: true,
        provider: 'codex',
        action: 'consult',
        question: request?.question ?? null,
        sandboxMode: request?.sandboxMode ?? null,
      };
    },
    async review(request) {
      codexCalls.push({ action: 'review', request });
      return {
        ok: true,
        provider: 'codex',
        action: 'review',
        findings: [],
        sandboxMode: request?.sandboxMode ?? null,
      };
    },
  };

  const server = await startUnifiedBridgeServer({
    host: '127.0.0.1',
    port: 0,
    discoveryDir: tmpDir,
    allowedWorkspaces: [workspace],
    codexDriver,
  });
  // Align with the host: the workspace is also registered in the store.
  server.store.registerWorkspace(workspace);

  const discoveryFile = server.discoveryFiles.agy;
  assert.ok(discoveryFile, 'the bridge must publish the agy discovery file when discoveryDir is set');
  assert.equal(path.basename(discoveryFile), 'dsh-agy-client.json');

  const child = spawn(process.execPath, [CLIENT_BIN], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      // 最高优先级：显式发现文件（测试隔离，绝不读真实 ~/.dsh）。
      DSH_AGY_CLIENT_FILE: discoveryFile,
      DSH_BRIDGE_DSH_HOME: '',
      AGY_CLI_HOME: agyCliHome,
      // Force the client to exercise its process-stable callerSessionId fallback.
      ANTIGRAVITY_CONVERSATION_ID: '',
      DSH_CALLER_SESSION_ID: '',
      DSH_BRIDGE_CALLER_SESSION_ID: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const client = new McpStdioClient(child);

  fixture.tmpDir = tmpDir;
  fixture.workspace = workspace;
  fixture.server = server;
  fixture.client = client;
  fixture.codexCalls = codexCalls;
  fixture.agyCliHome = agyCliHome;
  fixture.cliSessionId = cliSessionId;

  const init = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'p2b-test-harness', version: '1.0.0' },
  });
  assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
  fixture.initResult = init.result;
  client.notify('notifications/initialized');
});

after(async () => {
  try {
    fixture.client?.close();
  } catch {
    /* best effort */
  }
  try {
    await fixture.server?.close();
  } catch {
    /* best effort */
  }
  try {
    if (fixture.tmpDir) fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/* ------------------------------------------------------------------ *
 * 1. 握手
 * ------------------------------------------------------------------ */

test('initialize handshake identifies the thin client and echoes the protocol version', () => {
  assert.equal(fixture.initResult.protocolVersion, '2025-06-18');
  assert.equal(fixture.initResult.serverInfo.name, 'dsh-bridge-tri-agy-mcp');
  assert.equal(fixture.initResult.serverInfo.version, '0.101.2');
  assert.equal(fixture.initResult.capabilities.tools?.listChanged, false);
  // 面板资源存在 ⇒ 必须声明 resources 能力。
  assert.ok(fixture.initResult.capabilities.resources, 'resources capability must be declared');
});

/* ------------------------------------------------------------------ *
 * 2. 工具表
 * ------------------------------------------------------------------ */

test('tools/list exposes exactly the 33 contract tools with object schemas', async () => {
  const response = await fixture.client.request('tools/list', {});
  const tools = response.result?.tools;
  assert.ok(Array.isArray(tools), 'tools/list must return an array');

  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [...EXPECTED_TOOLS].sort(), 'tools/list must match the contract tool set');

  for (const tool of tools) {
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} needs an object inputSchema`);
    assert.equal(typeof tool.description, 'string', `${tool.name} needs a description`);
    assert.ok(tool.description.length > 0, `${tool.name} description must not be empty`);
  }

  // 会话面板必须挂上 MCP App 资源，否则 AGY 不会渲染 aux_pane。
  const panel = tools.find((tool) => tool.name === 'dsh_cli_sessions');
  assert.equal(panel._meta?.ui?.resourceUri, APP_URI);
  assert.equal(panel.title, 'Bridge 会话');
  const panelEntrypoints = panel._meta?.['com.google.antigravity/ui']?.entrypoints || [];
  assert.deepEqual(panelEntrypoints.map((entry) => entry.type), ['aux_pane', 'global']);
  assert.deepEqual(panelEntrypoints.map((entry) => entry.title), ['Bridge 会话', 'Bridge 会话']);
});

test('cli_app_* tools are app-only and return complete structuredContent', async () => {
  const response = await fixture.client.request('tools/list', {});
  const tools = response.result?.tools || [];
  for (const name of [
    'cli_app_usage',
    'cli_app_stats',
    'cli_app_list',
    'cli_app_get',
    'cli_app_continue',
  ]) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `${name} must be advertised`);
    assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${name} must be app-only`);
  }

  const listed = await fixture.client.callTool('cli_app_list', { query: '', limit: 10 });
  assert.notEqual(listed.isError, true, `cli_app_list failed: ${JSON.stringify(listed)}`);
  const listSc = listed.structuredContent;
  assert.equal(listSc.ok, true);
  assert.ok(Array.isArray(listSc.sessions), 'sessions must be a complete array');
  assert.ok(
    listSc.sessions.some((session) => session.conversationId === fixture.cliSessionId),
    'cli_app_list must expose the isolated CLI session',
  );
  assert.ok(Array.isArray(listSc.modelOptions) && listSc.modelOptions.length > 0);
  assert.equal(typeof listSc.bridgeOnline, 'boolean');
  assert.ok(Array.isArray(listSc.warmSessionIds));

  const detail = await fixture.client.callTool('cli_app_get', {
    conversationId: fixture.cliSessionId,
  });
  assert.notEqual(detail.isError, true, `cli_app_get failed: ${JSON.stringify(detail)}`);
  assert.equal(detail.structuredContent.ok, true);
  assert.equal(detail.structuredContent.selectedSession?.conversationId, fixture.cliSessionId);
  assert.ok(Array.isArray(detail.structuredContent.selectedSession?.turns));
  assert.equal(typeof detail.structuredContent.bridgeOnline, 'boolean');

  const usage = await fixture.client.callTool('cli_app_usage', {});
  assert.notEqual(usage.isError, true, `cli_app_usage failed: ${JSON.stringify(usage)}`);
  assert.equal(usage.structuredContent.ok, true);
  assert.equal(usage.structuredContent._route, '/bridge/cli-sessions');
  assert.equal(typeof usage.structuredContent.available, 'boolean');
  for (const key of [
    'fiveHourPct',
    'sevenDayPct',
    'fiveHourResetAt',
    'sevenDayResetAt',
    'stale',
    'downgradeActive',
  ]) {
    assert.ok(key in usage.structuredContent, `cli_app_usage.${key} must be mapped`);
  }

  const stats = await fixture.client.callTool('cli_app_stats', { window: '24h' });
  assert.notEqual(stats.isError, true, `cli_app_stats failed: ${JSON.stringify(stats)}`);
  assert.equal(stats.structuredContent.ok, true);
  assert.equal(stats.structuredContent._route, '/bridge/status');
  assert.equal(stats.structuredContent.window, '24h');
  assert.equal(typeof stats.structuredContent.stats?.agyRun?.resumeRate, 'number');
  assert.equal(typeof stats.structuredContent.stats?.agyRun?.failureRate, 'number');
  assert.equal(typeof stats.structuredContent.stats?.tokens?.cacheHitRate, 'number');

  // 空 prompt 在本地即被拒绝，不会真的拉起 agy CLI 进程。
  const continued = await fixture.client.callTool('cli_app_continue', {
    conversationId: fixture.cliSessionId,
    prompt: '',
  });
  assert.equal(continued.isError, true);
  assert.equal(continued.structuredContent.ok, false);
  assert.equal(continued.structuredContent.code, 'EMPTY_PROMPT');
  assert.ok(Array.isArray(continued.structuredContent.modelOptions));
});

/* ------------------------------------------------------------------ *
 * 3. read 域
 * ------------------------------------------------------------------ */

test('read scope: tri_status reaches /bridge/status with the agy identity', async () => {
  const result = await fixture.client.callTool('tri_status', {});
  assert.notEqual(result.isError, true, `tri_status failed: ${JSON.stringify(result)}`);

  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body.clientId, 'agy');
  assert.equal(body._scope, 'read');
  assert.equal(body._route, '/bridge/status');
  assert.equal(typeof body.service, 'string');
  // mock 驱动必须被探活成 available。
  assert.equal(body.drivers.codex.available, true);
  assert.equal(body.drivers.agy.available, false); // 未注入 agyDriver
});

test('read scope: dsh_context returns the workspace discovery payload', async () => {
  const result = await fixture.client.callTool('dsh_context', {});
  assert.notEqual(result.isError, true, `dsh_context failed: ${JSON.stringify(result)}`);

  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body._scope, 'read');
  assert.equal(body._route, '/bridge/context');
  assert.equal(typeof body.totalSessions, 'number');
});

test('dsh_wait client budget always outlives the server wait window', () => {
  // 服务端阻塞到 turn/end；客户端必须是 (timeoutSec + 15) * 1000，且不低于默认预算。
  assert.equal(resolveWaitTimeoutMs(undefined), 45_000, 'missing timeoutSec falls back to 30s + 15s margin');
  assert.equal(resolveWaitTimeoutMs(0), 45_000, '0 must not produce a 15s budget that aborts a live wait');
  assert.equal(resolveWaitTimeoutMs('not-a-number'), 45_000);
  assert.equal(resolveWaitTimeoutMs(-5), 45_000);
  assert.equal(resolveWaitTimeoutMs(1), 30_000);
  assert.equal(resolveWaitTimeoutMs(240), 255_000);
  assert.equal(resolveWaitTimeoutMs(300), 315_000);
  assert.equal(resolveWaitTimeoutMs(600), 315_000, 'the cap keeps the abort signal below the HTTP layer limits');
  assert.equal(resolveWaitTimeoutMs(5, { defaultMs: 30_000 }), 30_000, 'never go below the caller default');
  // 关键回归：任何入参下都必须晚于服务端的 300s 上限或自身等待窗口。
  for (const seconds of [1, 30, 60, 240, 300]) {
    assert.ok(
      resolveWaitTimeoutMs(seconds) > seconds * 1000,
      `timeoutSec=${seconds} would abort before the server finishes waiting`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 4. consult 域（零跳 + 防递归）
 * ------------------------------------------------------------------ */

test('consult scope: explicit async:false codex_consult round-trips with zero DSH LLM hops', async () => {
  const before = fixture.codexCalls.length;
  const result = await fixture.client.callTool('codex_consult', { question: 'is 2+2=4?', async: false });

  assert.notEqual(result.isError, true, `codex_consult failed: ${JSON.stringify(result)}`);
  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body.provider, 'codex');
  assert.equal(body.question, 'is 2+2=4?');
  assert.equal(body._scope, 'consult');
  assert.equal(body._route, '/bridge/peer/codex/consult');

  // 服务端硬锁：调用方无法抬高沙箱，也不该把 hopDepth 透给驱动。
  assert.equal(body.sandboxMode, 'read-only');
  assert.equal(fixture.codexCalls.length, before + 1, 'the mock driver must receive exactly one consult');
  const forwarded = fixture.codexCalls.at(-1).request;
  assert.equal(forwarded.timeoutSec, 120);
  assert.equal(forwarded.hopDepth, undefined, 'hopDepth must be stripped before reaching the driver');
});

test('async consult: the client must not backfill the sync 120s timeoutSec into the job body', async () => {
  const before = fixture.codexCalls.length;
  const result = await fixture.client.callTool('codex_consult', {
    cwd: fixture.workspace,
    question: 'async budget probe?',
    async: true,
  });

  assert.notEqual(result.isError, true, `async codex_consult failed: ${JSON.stringify(result)}`);
  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body.async, true);
  assert.ok(typeof body.jobId === 'string' && body.jobId !== '', 'async submit must return a jobId');

  // 异步任务在后台跑 driver：轮询到这次 job 的请求后再断言预算。
  const deadline = Date.now() + 10_000;
  let forwarded = null;
  while (Date.now() < deadline) {
    forwarded = fixture.codexCalls
      .slice(before)
      .map((call) => call.request)
      .find((request) => request && typeof request.jobId === 'string' && request.jobId !== '');
    if (forwarded) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(forwarded, 'the async job must reach the mock driver');

  // 关键契约：没显式给 timeoutSec 时，客端不得把同步默认 120 塞进 body，否则服务端
  // `submitPeerJob` 会认为调用方显式指定预算而放弃 JobRuntime 的默认 900s。
  assert.notEqual(forwarded.timeoutSec, 120, 'async must not inherit the sync 120s default');
  assert.ok(
    Number(forwarded.timeoutSec) > 120,
    `async execution budget must exceed the sync default, got ${forwarded.timeoutSec}`,
  );

  // 显式 async:false 的同步调用未传 timeoutSec 时保持原有默认：review=180。
  const syncBefore = fixture.codexCalls.length;
  const syncResult = await fixture.client.callTool('codex_review', {
    cwd: fixture.workspace,
    requirementText: 'sync budget probe?',
    async: false,
  });
  assert.notEqual(syncResult.isError, true, `sync codex_review failed: ${JSON.stringify(syncResult)}`);
  assert.equal(fixture.codexCalls.length, syncBefore + 1, 'the sync review must reach the driver exactly once');
  assert.equal(fixture.codexCalls.at(-1).request.timeoutSec, 180, 'sync review keeps the 180s default');
});

test('async consult: omitted async defaults to async:true with an auto requestId; env can opt out', async () => {
  const before = fixture.codexCalls.length;
  const result = await fixture.client.callTool('codex_consult', {
    cwd: fixture.workspace,
    question: 'default async probe?',
  });
  assert.notEqual(result.isError, true, `default async consult failed: ${JSON.stringify(result)}`);
  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body.async, true);
  assert.ok(typeof body.jobId === 'string' && body.jobId !== '', 'omitted async must still return a jobId');
  assert.match(String(body.requestId || ''), /^cxs_/, 'async calls auto-fill a requestId idempotency key');

  const deadline = Date.now() + 10_000;
  let forwarded = null;
  while (Date.now() < deadline) {
    forwarded = fixture.codexCalls
      .slice(before)
      .map((call) => call.request)
      .find((request) => request && typeof request.jobId === 'string' && request.jobId !== '');
    if (forwarded) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(forwarded, 'the default async job must reach the mock driver');
  assert.notEqual(forwarded.timeoutSec, 120, 'default async must not inherit the sync 120s default');
});

test('codex_wait: timeoutSec (including >=200) and timeoutMs are honoured, clamped and never cancel', async () => {
  await withCodexMockFixture(
    async ({ client, calls }) => {
      const first = await client.callTool('codex_wait', { jobId: 'job-t1', timeoutSec: 200 });
      assert.notEqual(first.isError, true, `codex_wait timeoutSec=200 failed: ${JSON.stringify(first)}`);
      assert.equal(first.structuredContent.waitStatus, 'timeout');
      assert.equal(first.structuredContent.jobId, 'job-t1');
      assert.equal(calls.at(-1).body.timeoutMs, 200_000, 'timeoutSec=200 must reach the bridge as 200000ms');

      const clamped = await client.callTool('codex_wait', { jobId: 'job-t2', timeoutSec: 1000 });
      assert.equal(clamped.structuredContent.waitStatus, 'timeout');
      assert.equal(calls.at(-1).body.timeoutMs, 600_000, 'timeoutSec is capped at 600s');

      const byMs = await client.callTool('codex_wait', { jobId: 'job-t3', timeoutMs: 500 });
      assert.equal(byMs.structuredContent.waitStatus, 'timeout');
      assert.equal(calls.at(-1).body.timeoutMs, 500, 'timeoutMs keeps precedence');

      assert.equal(
        calls.filter((call) => call.pathname === '/bridge/peer/codex/cancel').length,
        0,
        'a timeout must never cancel the background Codex job',
      );
      assert.equal(
        calls.filter((call) => call.pathname === '/bridge/peer/codex/consult').length,
        0,
        'codex_wait must never resend codex_consult',
      );
    },
    { DSH_BRIDGE_HOOK_STEER_CHECK: 'off' },
  );
});

test('codex_wait: default budget is 210s (210000ms)', async () => {
  await withCodexMockFixture(
    async ({ client, calls }) => {
      const result = await client.callTool('codex_wait', { jobId: 'job-default' });
      assert.notEqual(result.isError, true, `codex_wait default failed: ${JSON.stringify(result)}`);
      assert.equal(result.structuredContent.waitStatus, 'timeout');
      assert.equal(calls.at(-1).body.timeoutMs, 210_000, 'codex_wait default must be 210000ms');
      assert.equal(calls.at(-1).body.timeoutSec, undefined, 'default must not backfill timeoutSec');
    },
    { DSH_BRIDGE_HOOK_STEER_CHECK: 'off' },
  );
});

test('codex_wait: Steer interrupt returns waitStatus=steer_interrupted promptly and keeps jobId', async () => {
  await withCodexMockFixture(async ({ client, calls, signalFile }) => {
    const startedAt = Date.now();
    const pending = client.callTool('codex_wait', { jobId: 'job-steer', timeoutSec: 5 });
    setTimeout(() => {
      fs.writeFileSync(
        signalFile,
        JSON.stringify({ timestamp: Date.now(), consumed: false, reason: 'user steer' }),
        'utf8',
      );
    }, 150);
    const result = await pending;
    const elapsed = Date.now() - startedAt;
    assert.notEqual(result.isError, true, `steer-interrupted codex_wait failed: ${JSON.stringify(result)}`);
    assert.ok(elapsed < 4_000, `Steer interrupt must stop the wait within ~2s, took ${elapsed}ms`);
    assert.equal(result.structuredContent.waitStatus, 'steer_interrupted');
    assert.equal(result.structuredContent.jobId, 'job-steer', 'steer interrupt must preserve the jobId');
    assert.equal(result.structuredContent.steerInterrupted, true);
    assert.equal(
      calls.filter((call) => call.pathname === '/bridge/peer/codex/cancel').length,
      0,
      'Steer interrupt must never cancel the background Codex job',
    );
    assert.equal(
      calls.filter((call) => call.pathname === '/bridge/peer/codex/consult').length,
      0,
      'Steer interrupt must never resend codex_consult',
    );
  });
});

test('consult scope: hopDepth != 0 is refused by the server with 403 RECURSIVE_CONSULT_DENIED', async () => {
  const before = fixture.codexCalls.length;
  const result = await fixture.client.callTool('codex_consult', { question: 'recurse?', hopDepth: 1 });

  assert.equal(result.isError, true, 'a denied recursive consult must surface as a tool error');
  const body = result.structuredContent;
  assert.equal(body.ok, false);
  assert.equal(body.status, 403);
  assert.equal(body.code, 'RECURSIVE_CONSULT_DENIED');
  assert.equal(fixture.codexCalls.length, before, 'a denied consult must never reach the driver');
});

test('consult scope: bridge_plan_chunks validates the chunk contract and orders waves', async () => {
  const result = await fixture.client.callTool('bridge_plan_chunks', {
    chunks: [
      { chunkId: 'alpha', ownedFiles: ['src/alpha.mjs'], verifyCmd: 'node --check src/alpha.mjs', dependsOn: [] },
      { chunkId: 'beta', ownedFiles: ['src/beta.mjs'], verifyCmd: 'node --check src/beta.mjs', dependsOn: ['alpha'] },
    ],
    maxConcurrency: 2,
  });

  assert.notEqual(result.isError, true, `bridge_plan_chunks failed: ${JSON.stringify(result)}`);
  const body = result.structuredContent;
  assert.equal(body._scope, 'consult');
  assert.equal(body._route, '/bridge/plan-chunks');
  assert.notEqual(body.ok, false, `plan rejected: ${JSON.stringify(body)}`);
  assert.ok(Array.isArray(body.waves), 'the planner must return ordered waves');
  // beta 依赖 alpha ⇒ 至少两波，且 alpha 在前。
  assert.ok(body.waves.length >= 2, `expected >=2 waves, got ${JSON.stringify(body.waves)}`);
  assert.deepEqual(body.waves[0], ['alpha']);
});

/* ------------------------------------------------------------------ *
 * 5. exec 域
 * ------------------------------------------------------------------ */

test('exec scope: dsh_create_session dispatches through /bridge/session/create', async () => {
  const result = await fixture.client.callTool('dsh_create_session', {
    cwd: fixture.workspace,
    title: 'p2b thin client session',
  });

  assert.notEqual(result.isError, true, `dsh_create_session failed: ${JSON.stringify(result)}`);
  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body._scope, 'exec');
  assert.equal(body._route, '/bridge/session/create');
  assert.match(String(body.sessionId || ''), /^session-/, 'the created session needs an id');
  // 客户端不能替调用方伪造 clientId：服务端按密钥把归属钉成 agy。
  assert.equal(body.clientId, 'agy');
});

/* ------------------------------------------------------------------ *
 * 6. 三域隔离（服务端权威）
 * ------------------------------------------------------------------ */

test('scope ladder: the read secret cannot reach a consult route', async () => {
  const discovery = JSON.parse(fs.readFileSync(fixture.server.discoveryFiles.agy, 'utf8'));
  const response = await fetch(`${fixture.server.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: { authorization: `Bearer ${discovery.readSecret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'escalate?' }),
  });
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.code, 'INSUFFICIENT_SCOPE');
  assert.equal(body.required, 'consult');
  assert.equal(body.granted, 'read');
});

/* ------------------------------------------------------------------ *
 * 7. MCP App 资源
 * ------------------------------------------------------------------ */

test('resources/list and resources/read expose the single-file CLI sessions panel', async () => {
  const list = await fixture.client.request('resources/list', {});
  const resources = list.result?.resources;
  assert.ok(Array.isArray(resources), 'resources/list must return an array');

  const panel = resources.find((resource) => resource.uri === APP_URI);
  assert.ok(panel, `resources/list must contain ${APP_URI}`);
  assert.equal(panel.name, 'Bridge 会话');
  assert.equal(panel.mimeType, 'text/html;profile=mcp-app');

  const read = await fixture.client.request('resources/read', { uri: APP_URI });
  const contents = read.result?.contents;
  assert.ok(Array.isArray(contents) && contents.length === 1, 'resources/read must return one content block');

  const html = contents[0].text;
  assert.equal(contents[0].uri, APP_URI);
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');

  // 单文件零构建依赖：自带标记、内联样式/脚本、引用两个面板工具、无任何外部 CDN。
  assert.match(html, /<meta name="dsh-app" content="cli-sessions"/);
  assert.match(html, /<style>/);
  assert.match(html, /<script(?:\s+[^>]*)?>/);
  assert.match(html, /dsh_settings/);
  assert.match(html, /dsh_handoff_draft/);
  assert.match(html, /postMessage/);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:\/\//i, 'the panel must not load remote assets');
});

test('dsh_settings_panel serves the standalone settings app without injecting an initial view marker', async () => {
  const list = await fixture.client.request('tools/list', {});
  const tools = list.result?.tools || [];
  const tool = tools.find((entry) => entry.name === 'dsh_settings_panel');
  assert.ok(tool, 'dsh_settings_panel must be advertised');
  assert.equal(tool.title, 'Bridge 设置');
  assert.equal(tool._meta?.ui?.resourceUri, SETTINGS_APP_URI);
  const entrypoints = tool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
  assert.deepEqual(entrypoints.map((entry) => entry.type), ['aux_pane', 'global']);
  assert.deepEqual(entrypoints.map((entry) => entry.title), ['Bridge 设置', 'Bridge 设置']);

  const resourceList = await fixture.client.request('resources/list', {});
  const resources = resourceList.result?.resources || [];
  const settingsResource = resources.find((resource) => resource.uri === SETTINGS_APP_URI);
  assert.ok(settingsResource, `resources/list must contain ${SETTINGS_APP_URI}`);
  assert.equal(settingsResource.name, 'Bridge 设置');
  assert.equal(settingsResource.mimeType, 'text/html;profile=mcp-app');

  const read = await fixture.client.request('resources/read', { uri: SETTINGS_APP_URI });
  const contents = read.result?.contents;
  assert.ok(Array.isArray(contents) && contents.length === 1, 'resources/read must return one content block');
  assert.equal(contents[0].uri, SETTINGS_APP_URI);
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  const html = contents[0].text;
  assert.match(html, /<div id="settings-app"><\/div>/, 'settings resource must serve the standalone settings.html');
  assert.equal(html.includes('__DSH_INITIAL_VIEW__'), false, 'standalone settings must not inject a session-style initial view marker');
  assert.match(html, /<meta name="dsh-app" content="settings" \/>/, 'standalone settings must declare its own app identity');
  const headClose = /<\/head>/i.exec(html);
  assert.ok(headClose, 'settings HTML must keep a closing head tag');

  const called = await fixture.client.callTool('dsh_settings_panel', {});
  assert.notEqual(called.isError, true, `dsh_settings_panel failed: ${JSON.stringify(called)}`);
  assert.equal(called.structuredContent?.ok, true);
  assert.equal(called.structuredContent?.initialView, 'settings');
});

/* ------------------------------------------------------------------ *
 * 8. 传输层双帧兼容
 * ------------------------------------------------------------------ */

test('the transport accepts Content-Length frames and keeps NDJSON working', async () => {
  const framed = await fixture.client.request('ping', undefined, { framing: 'content-length' });
  assert.deepEqual(framed.result, {});

  const ndjson = await fixture.client.request('ping');
  assert.deepEqual(ndjson.result, {});

  // 一次纯 Content-Length 往返：tools/list 也要能解析回来。
  const listed = await fixture.client.request('tools/list', {}, { framing: 'content-length' });
  assert.equal(listed.result.tools.length, EXPECTED_TOOLS.length);
});

/* ------------------------------------------------------------------ *
 * 9. 独立性与零硬编码路径
 * ------------------------------------------------------------------ */

function walkFiles(root) {
  const collected = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) collected.push(absolute);
    }
  }
  return collected;
}

test('the client is self-contained: node: builtins or in-tree relative imports only', () => {
  // Frontend build sources under ui/src/ are bundled into the single-file
  // cli-sessions.html artifact and are not Node runtime modules.
  const uiSourceRoot = path.join(CLIENT_ROOT, 'ui', 'src');
  const files = walkFiles(CLIENT_ROOT).filter((file) => {
    if (!file.endsWith('.mjs')) return false;
    const relative = path.relative(uiSourceRoot, file);
    return relative.startsWith('..') || path.isAbsolute(relative);
  });
  assert.ok(files.length >= 5, `expected the client sources, found ${files.length}`);

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const specifiers = [];
    // 静态 import ... from 'x'
    for (const match of source.matchAll(/(?:^|\n)\s*import\s+[\s\S]{0,400}?from\s+['"]([^'"]+)['"]/g)) {
      specifiers.push(match[1]);
    }
    // 动态导入表达式
    for (const match of source.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      specifiers.push(match[1]);
    }
    // CJS require('x') —— 薄客户端不允许有
    for (const match of source.matchAll(/require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      assert.fail(`${path.basename(file)} uses require(${match[1]})`);
    }

    for (const specifier of specifiers) {
      if (specifier.startsWith('node:')) continue;
      assert.ok(specifier.startsWith('.'), `${path.basename(file)} imports a bare package: ${specifier}`);

      const resolved = path.resolve(path.dirname(file), specifier);
      const relative = path.relative(CLIENT_ROOT, resolved);
      assert.ok(
        relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative),
        `${path.basename(file)} imports outside the client root: ${specifier}`,
      );
      assert.doesNotMatch(specifier, /dsh-plugin|dsh-codex(?!-)/, `${path.basename(file)} leaks a host path`);
    }
  }
});

test('the manifests keep the seamless dsh-bridge takeover naming', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'dsh-bridge');
  assert.equal(plugin.version, '0.101.2');

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['dsh', 'fast']);
  const server = mcpConfig.mcpServers.dsh;
  assert.equal(server.command, 'node');
  assert.ok(
    server.args.some((arg) => arg.includes('${PLUGIN_ROOT}') && arg.endsWith('bin/tri-agy-mcp.mjs')),
    `mcp_config must launch ${'${PLUGIN_ROOT}'}/bin/tri-agy-mcp.mjs via PLUGIN_ROOT`,
  );

  const fastServer = mcpConfig.mcpServers.fast;
  assert.equal(fastServer.command, 'node');
  assert.ok(
    fastServer.args.some((arg) => arg.includes('${PLUGIN_ROOT}') && arg.endsWith('bin/fast-mcp-entry.mjs')),
    `mcp_config.fast must launch ${'${PLUGIN_ROOT}'}/bin/fast-mcp-entry.mjs via PLUGIN_ROOT`,
  );
  for (const name of ['batch_search', 'quick_outline', 'read_slices', 'apply_edits', 'run_checks']) {
    assert.equal(fastServer.tools?.[name]?.eager, true, `mcp_config.fast.tools.${name} must be eager`);
  }

  const hooks = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooks['dsh-bridge-permissions']?.PreToolUse?.length, 'PreToolUse hook must be registered');
  assert.ok(hooks['dsh-bridge-steer']?.PreInvocation?.length, 'PreInvocation hook must be registered');
  assert.ok(
    hooks['dsh-bridge-fast-session-start']?.SessionStart?.length,
    'fast SessionStart hook must be registered',
  );
});

test('no local absolute paths are hardcoded in the client sources or this test', () => {
  // 用片段拼接构造模式，避免测试文件自己命中自己。
  const forbidden = [
    new RegExp(['C:', '\\\\', 'Users'].join(''), 'i'),
    new RegExp(['AGY', '_Box'].join(''), 'i'),
  ];

  const targets = [...walkFiles(CLIENT_ROOT), fileURLToPath(import.meta.url)];
  assert.ok(targets.length > 5, 'expected both the client tree and this test file');

  for (const file of targets) {
    const source = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(source, pattern, `${path.basename(file)} contains a machine-specific absolute path`);
    }
  }
});

test('AGY stdio -> HTTP wait uses seconds, including immediate batch snapshots', async () => {
  const store = fixture.server.store;
  const {sessionId} = store.createSession({workspaceRoot:fixture.workspace, clientId:'agy'});
  store.noteSessionActivity(sessionId, true);
  const single = await fixture.client.callTool('dsh_wait',{sessionId,timeoutSec:0.025});
  assert.equal(single.structuredContent.timedOut, true);
  assert.equal(single.structuredContent.running, true);
  const targets = [{sessionId}];
  for (const [timeoutSec, ms] of [[0,0],[0.025,25],[300,240000],[undefined,120000]]) {
    if (ms > 1000) {
      store.noteSessionActivity(sessionId, false);
      store.appendMessage(sessionId, {role:'assistant', text:'done', meta:{final:true}});
      targets[0].sinceSeq = 0;
    }
    const {structuredContent: batch} = await fixture.client.callTool('dsh_wait',{targets,timeoutSec,stallTimeoutSec:0,verbose:true});
    assert.equal(batch.stallTimeoutMs, 0);
    assert.equal(batch.timeoutMs, ms);
    assert.equal(batch.results[0].running, ms <= 1000);
  }
});

test('reported wait durations keep 15 seconds of transport margin', () => {
  for (const sec of [0,45,90,150,210,240,300]) {
    const {payload,httpMs} = waitOptions({timeoutSec:sec});
    assert.equal(payload.timeoutMs, Math.min(240, sec)*1000);
    assert.equal(httpMs, payload.timeoutMs+15000);
  }
});

test('new bridge knobs are advertised without changing the tool set', async () => {
  const response = await fixture.client.request('tools/list', {});
  const tools = response.result.tools;
  assert.equal(tools.length, EXPECTED_TOOLS.length, 'schema additions must never add or drop a tool');

  const propertiesOf = (name) => {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `${name} must be advertised`);
    return tool.inputSchema.properties || {};
  };

  // P0-1: `text` stays the contract field, `prompt` is the deprecated alias.
  const sendProps = propertiesOf('dsh_send_message');
  for (const key of ['text', 'message', 'prompt', 'mode', 'interrupt']) {
    assert.ok(sendProps[key], `dsh_send_message.${key} must be advertised`);
  }
  assert.match(sendProps.prompt.description, /Deprecated alias of text/);

  // P1-2: incremental cursor + opt-in summary knobs.
  const contextProps = propertiesOf('dsh_context');
  assert.equal(contextProps.full.type, 'boolean');
  assert.equal(contextProps.maxMessageChars.type, 'number');

  // P1-1: wait refinement knobs with the exact server enum.
  const waitProps = propertiesOf('dsh_wait');
  assert.deepEqual(waitProps.waitMode.enum, ['legacy', 'turn_end']);
  assert.equal(waitProps.compactUnsettled.type, 'boolean');

  // P2: async consult handles ride the existing consult tool.
  const consultProps = propertiesOf('codex_consult');
  assert.equal(consultProps.async.type, 'boolean');
  assert.equal(consultProps.threadId.type, 'string');
  assert.equal(consultProps.jobId.type, 'string');
});

/* ------------------------------------------------------------------ *
 * 9. 对话库（Wave 3 / Chunk 3B）
 *
 * 宿主侧的 `/bridge/dialogue-library/*` 路由由另一个 chunk 挂载，所以这里不去
 * 依赖它，而是起一个最小假桥，把「客户端到底发了什么」钉成契约：方法、路径、
 * status 的 query、用哪把密钥、body 里有没有判别符与 force。
 * ------------------------------------------------------------------ */

/** 三把互不相通的测试密钥（形状与真实 discovery 一致：64 位十六进制）。 */
const DIALOGUE_SECRETS = Object.freeze({
  read: 'a'.repeat(64),
  consult: 'c'.repeat(64),
  exec: 'b'.repeat(64),
});

/**
 * 真实规模的 dialogue 正文夹具：11 轮 / 103 行 / 约 13KB。
 *
 * 目的：`text` 一旦被 `MAX_TEXT_CHARS`（12 000）二次截断，或正文在整包里出现
 * 第二份（`structuredContent.text` + JSON 正文），体积与出现次数断言就会失败。
 */
const DIALOGUE_TURN_COUNT = 11;
const DIALOGUE_LINE_COUNT = 103;
const DIALOGUE_TARGET_CHARS = 13_000;

function buildDialogueText() {
  /** @type {string[]} */
  const lines = [];
  for (let turn = 1; turn <= DIALOGUE_TURN_COUNT; turn += 1) {
    if (turn > 1) lines.push('');
    lines.push(`## Turn ${turn}`);
    lines.push(`**User** — 第 ${turn} 轮问题：请解释分块 tri-mcp 如何避免双份正文传输。`);
    lines.push(`**Assistant** — 第 ${turn} 轮回答：content 只发一份，structuredContent 走黑名单剔除 text/turns。`);
    lines.push(`- 细节 ${turn}.1：\`renderQuoteResult()\` 不走 \`renderText()\` 的硬截断。`);
    lines.push(`- 细节 ${turn}.2：续读提示只用桥回包的 nextLine / nextTurn，不按 toTurn + 1 猜。`);
    lines.push(`- 细节 ${turn}.3：verbose 时恢复完整 structuredContent（含 text 与 turns）。`);
    lines.push(`- 细节 ${turn}.4：原样空白与 Markdown 必须逐字保留，绝不做 trim。`);
    lines.push(`- 细节 ${turn}.5：末行用于把整体撑到 13KB 量级（padding）。`);
  }
  // 补到约定行数（103 行），保证体积落在真实 scale 上。
  while (lines.length < DIALOGUE_LINE_COUNT) lines.push(`- 补行 ${lines.length + 1}：保持行数规模。`);
  // 均匀补 ASCII 填充到 13KB 量级：字节≈字符，整包才能同时满足
  // 「正文不被 12 000 截断」与「整包 < 20KB」两条门禁。
  const shortfall = DIALOGUE_TARGET_CHARS - lines.join('\n').length;
  const gutter = shortfall > 0 ? Math.ceil(shortfall / lines.length) : 0;
  return lines.map((line) => (gutter > 0 ? `${line} ${'.'.repeat(gutter)}` : line)).join('\n');
}

const DIALOGUE_TEXT = buildDialogueText();

/**
 * 桥端的 dialogue 回包（`view="dialogue"` 成功形态）。
 *
 * @param {boolean} truncated
 */
function buildDialogueQuote(truncated) {
  const payload = {
    ok: true,
    provider: 'agy',
    sessionId: 'agy-session-1',
    view: 'dialogue',
    title: 'fixture dialogue',
    totalTurns: DIALOGUE_TURN_COUNT,
    returnedRange: { fromTurn: 1, toTurn: DIALOGUE_TURN_COUNT },
    turn: 2,
    maxChars: 40_000,
    dialoguePath: '.dsh/dialogue/agy/agy-session-1.md',
    manifestPath: '.dsh/dialogue/agy/agy-session-1.manifest.json',
    degraded: false,
    truncated,
    text: DIALOGUE_TEXT,
    turns: Array.from({ length: DIALOGUE_TURN_COUNT }, (_, index) => ({
      turn: index + 1,
      role: index % 2 === 0 ? 'user' : 'assistant',
      startLine: index * 9 + 1,
      endLine: index * 9 + 9,
      at: `2026-12-14T10:0${index % 10}:00Z`,
    })),
    traceId: 'trace-quote',
    _timing: { ms: 7 },
  };
  if (truncated) {
    payload.nextLine = 96;
    payload.nextTurn = 10;
  }
  return payload;
}

/**
 * 最小假桥：只实现对话库四个端点 + `/bridge/quote`。
 *
 * @returns {Promise<{port: number, calls: any[], setQuoteMode: (mode: string) => void, close: () => Promise<void>}>}
 */
async function startDialogueMockBridge() {
  const calls = [];
  /** `/bridge/quote` 的回包形态：dialogue（默认）/ truncated / ambiguous / legacy / evidence。 */
  let quoteMode = 'dialogue';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = { __raw: raw };
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      calls.push({
        method: req.method,
        pathname: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        authorization: req.headers.authorization,
        body,
      });

      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (url.pathname === '/bridge/dialogue-library/list') {
        send(200, {
          ok: true,
          items: [
            {
              provider: 'agy',
              sessionId: 'agy-session-1',
              title: 'fixture dialogue',
              turnCount: 3,
              status: 'ok',
              searchable: true,
            },
          ],
          total: 1,
          byProvider: { agy: 1 },
          nextCursor: null,
          truncated: false,
          degraded: false,
          traceId: 'trace-library',
          _timing: { ms: 2 },
        });
        return;
      }
      if (url.pathname === '/bridge/dialogue-library/search') {
        send(200, {
          ok: true,
          query: body?.query ?? null,
          hits: [{ provider: 'agy', sessionId: 'agy-session-1', turn: 2, role: 'assistant' }],
          matchedTotal: 1,
          traceId: 'trace-search',
        });
        return;
      }
      if (url.pathname === '/bridge/dialogue-library/status') {
        send(200, { ok: true, total: 1, byProvider: { agy: 1 }, searchableCount: 1, traceId: 'trace-status' });
        return;
      }
      if (url.pathname === '/bridge/dialogue-library/sync') {
        send(202, { ok: true, jobId: 'job-dialogue-sync-1', status: 'queued' });
        return;
      }
      if (url.pathname === '/bridge/quote') {
        if (quoteMode === 'ambiguous') {
          send(409, {
            ok: false,
            code: 'AMBIGUOUS_SESSION_ID',
            error: 'session id exists on more than one host',
            candidates: [{ provider: 'agy' }, { provider: 'codex' }],
          });
          return;
        }
        if (quoteMode === 'legacy') {
          send(200, { ok: true, sessionId: 'agy-session-1', lines: ['user: hi', 'assistant: hello'], totalLines: 2 });
          return;
        }
        if (quoteMode === 'evidence') {
          send(200, {
            ok: true,
            provider: 'agy',
            sessionId: 'agy-session-1',
            view: 'evidence',
            turn: 2,
            turns: [{ turn: 2, tool: 'ops_bash', at: '2026-12-14T10:00:00Z' }],
          });
          return;
        }
        send(200, buildDialogueQuote(quoteMode === 'truncated'));
        return;
      }
      send(404, { ok: false, code: 'NOT_FOUND', error: `mock bridge has no route ${url.pathname}` });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    calls,
    setQuoteMode: (mode) => {
      quoteMode = mode;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * 用一份临时 discovery 启动真实 AGY 客户端，跑完再整体收摊。
 *
 * @param {(context: {client: McpStdioClient, calls: any[], setQuoteMode: (mode: string) => void}) => Promise<void>} fn
 * @param {Record<string, string>} [extraEnv]
 */
async function withDialogueFixture(fn, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2b-dialogue-'));
  const bridge = await startDialogueMockBridge();
  const discoveryFile = path.join(dir, 'dsh-agy-client.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      clientId: 'agy',
      host: '127.0.0.1',
      port: bridge.port,
      readSecret: DIALOGUE_SECRETS.read,
      consultSecret: DIALOGUE_SECRETS.consult,
      execSecret: DIALOGUE_SECRETS.exec,
    }),
    'utf8',
  );

  const child = spawn(process.execPath, [CLIENT_BIN], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      // 默认稀疏：外层环境若开着 verbose，会让「默认精简」的断言失去意义。
      DSH_BRIDGE_VERBOSE_RESPONSE: '',
      DSH_AGY_CLIENT_FILE: discoveryFile,
      DSH_BRIDGE_DSH_HOME: '',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new McpStdioClient(child);

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'p2b-dialogue-harness', version: '1.0.0' },
    });
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
    client.notify('notifications/initialized');
    await fn({ client, calls: bridge.calls, setQuoteMode: bridge.setQuoteMode });
  } finally {
    try {
      client.close();
    } catch {
      /* best effort */
    }
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 最小 Codex peer mock：wait 按请求预算延迟（上限 1.5s）返回 timeout/running，
 * consult/review 回显请求体，cancel 单独记录以便断言「绝不取消」。
 */
async function startCodexWaitMockBridge() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { __raw: raw };
      }
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      calls.push({ pathname, method: req.method, body, authorization: req.headers.authorization });
      const send = (status, payload) => {
        const text = JSON.stringify(payload);
        res.writeHead(status, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(text)),
        });
        res.end(text);
      };
      if (pathname === '/bridge/peer/codex/wait') {
        const jobId = body?.jobId || '';
        const requested = Number(body?.timeoutMs);
        const delay = Number.isFinite(requested) ? Math.min(1500, Math.max(0, requested)) : 0;
        const finish = () => {
          try {
            send(200, {
              ok: true,
              provider: 'codex',
              jobId,
              waitStatus: 'timeout',
              taskStatus: 'running',
              requestedWaitMs: requested,
              effectiveWaitMs: requested,
              clamped: false,
            });
          } catch {
            /* client may have already disconnected */
          }
        };
        if (delay > 0) setTimeout(finish, delay);
        else finish();
        return;
      }
      if (pathname === '/bridge/peer/codex/consult' || pathname === '/bridge/peer/codex/review') {
        const isAsync = body?.async === true;
        send(200, {
          ok: true,
          async: isAsync,
          provider: 'codex',
          action: pathname.endsWith('/review') ? 'review' : 'consult',
          ...(isAsync ? { jobId: 'job-mock-async' } : {}),
          requestId: body?.requestId ?? null,
          question: body?.question ?? null,
          requirementText: body?.requirementText ?? null,
          sandboxMode: 'read-only',
        });
        return;
      }
      if (pathname === '/bridge/peer/codex/status') {
        send(200, {
          ok: true,
          provider: 'codex',
          jobId: body?.jobId || null,
          waitStatus: 'still_running',
          taskStatus: 'running',
        });
        return;
      }
      if (pathname === '/bridge/peer/codex/cancel') {
        send(200, { ok: true, provider: 'codex', jobId: body?.jobId || null, taskStatus: 'cancelled' });
        return;
      }
      send(404, { ok: false, code: 'NOT_FOUND' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withCodexMockFixture(fn, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2b-codexwait-'));
  const bridge = await startCodexWaitMockBridge();
  const discoveryFile = path.join(dir, 'dsh-agy-client.json');
  const signalFile = path.join(dir, 'steer-interrupt.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      clientId: 'agy',
      host: '127.0.0.1',
      port: bridge.port,
      readSecret: DIALOGUE_SECRETS.read,
      consultSecret: DIALOGUE_SECRETS.consult,
      execSecret: DIALOGUE_SECRETS.exec,
    }),
    'utf8',
  );
  const child = spawn(process.execPath, [CLIENT_BIN], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DSH_BRIDGE_VERBOSE_RESPONSE: '',
      DSH_AGY_CLIENT_FILE: discoveryFile,
      DSH_BRIDGE_DSH_HOME: '',
      DSH_BRIDGE_STEER_SIGNAL_FILE: signalFile,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new McpStdioClient(child);
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'p2b-codexwait-harness', version: '1.0.0' },
    });
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
    client.notify('notifications/initialized');
    await fn({ client, calls: bridge.calls, signalFile });
  } finally {
    try {
      client.close();
    } catch {
      /* best effort */
    }
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('codex async default env opt-out keeps explicit sync fallback; explicit async:false stays sync', async () => {
  await withCodexMockFixture(
    async ({ client, calls }) => {
      const sync = await client.callTool('codex_consult', { question: 'env-off sync?' });
      assert.notEqual(sync.isError, true, `env-off sync consult failed: ${JSON.stringify(sync)}`);
      assert.equal(calls.at(-1).body.async, undefined, 'env opt-out must not force async:true');
      assert.equal(calls.at(-1).body.timeoutSec, 120, 'sync consult keeps the 120s default');
      assert.equal(calls.at(-1).body.requestId, undefined, 'sync calls do not auto-fill requestId');

      const review = await client.callTool('codex_review', { requirementText: 'env-off review?' });
      assert.equal(calls.at(-1).body.async, undefined);
      assert.equal(calls.at(-1).body.timeoutSec, 180, 'sync review keeps the 180s default');
      assert.notEqual(review.isError, true);
    },
    { DSH_BRIDGE_AGY_CODEX_ASYNC_DEFAULT: 'off' },
  );

  await withCodexMockFixture(async ({ client, calls }) => {
    const explicitSync = await client.callTool('codex_consult', { question: 'explicit sync?', async: false });
    assert.notEqual(explicitSync.isError, true, `explicit sync failed: ${JSON.stringify(explicitSync)}`);
    assert.equal(calls.at(-1).body.async, false);
    assert.equal(calls.at(-1).body.timeoutSec, 120);
    assert.equal(calls.at(-1).body.requestId, undefined);

    const auto = await client.callTool('codex_review', { requirementText: 'auto async review?' });
    assert.notEqual(auto.isError, true, `auto async review failed: ${JSON.stringify(auto)}`);
    assert.equal(calls.at(-1).body.async, true);
    assert.match(String(calls.at(-1).body.requestId || ''), /^crs_/, 'async review auto-fills requestId');
    assert.equal(calls.at(-1).body.timeoutSec, undefined, 'async never backfills the 180s sync budget');
  });
});

test('dialogue tools are advertised: read library, exec sync, and a force-free sync schema', async () => {
  const response = await fixture.client.request('tools/list', {});
  const tools = response.result.tools;

  const library = tools.find((tool) => tool.name === 'dsh_dialogue_library');
  const sync = tools.find((tool) => tool.name === 'dsh_dialogue_sync');
  assert.ok(library, 'dsh_dialogue_library must be advertised');
  assert.ok(sync, 'dsh_dialogue_sync must be advertised');

  const libraryProps = library.inputSchema.properties;
  assert.deepEqual(libraryProps.action.enum, ['list', 'search', 'status']);
  assert.deepEqual(libraryProps.scope.enum, ['current', 'allowed', 'all']);
  assert.deepEqual(libraryProps.role.enum, ['user', 'assistant']);
  for (const key of [
    'query',
    'providers',
    'status',
    'searchableOnly',
    'sessionIds',
    'sinceMs',
    'untilMs',
    'limit',
    'cursor',
    'jobId',
    'currentWorkspace',
    'verbose',
  ]) {
    assert.ok(libraryProps[key], `dsh_dialogue_library.${key} must be advertised`);
  }
  assert.equal(libraryProps.providers.type, 'array');
  assert.equal(libraryProps.providers.items.type, 'string');
  assert.equal(libraryProps.verbose.default, false, 'verbose must default to false (sparse)');

  const syncProps = sync.inputSchema.properties;
  for (const key of ['providers', 'sinceMs', 'limit', 'concurrency', 'verbose']) {
    assert.ok(syncProps[key], `dsh_dialogue_sync.${key} must be advertised`);
  }
  assert.equal(syncProps.force, undefined, 'dsh_dialogue_sync must never expose force');
  assert.ok(!JSON.stringify(sync.inputSchema).includes('force'), 'the sync schema must not mention force at all');
});

test('dsh_dialogue_library routes list/search/status under the read secret only', async () => {
  await withDialogueFixture(async ({ client, calls }) => {
    const listed = await client.callTool('dsh_dialogue_library', {});
    assert.notEqual(listed.isError, true, `default action must succeed: ${JSON.stringify(listed)}`);
    assert.equal(listed.structuredContent._route, '/bridge/dialogue-library/list');
    assert.equal(listed.structuredContent._scope, 'read');
    const listCall = calls.at(-1);
    assert.equal(listCall.method, 'POST');
    assert.equal(listCall.pathname, '/bridge/dialogue-library/list');
    assert.equal(listCall.body.currentWorkspace, REPO_ROOT);
    assert.equal(listCall.authorization, `Bearer ${DIALOGUE_SECRETS.read}`);
    assert.equal(listCall.body.action, undefined, 'action is a routing discriminator and must never be forwarded');

    const searched = await client.callTool('dsh_dialogue_library', {
      action: 'search',
      query: 'bridge contract',
      providers: ['agy'],
      limit: 5,
    });
    assert.notEqual(searched.isError, true, `search must succeed: ${JSON.stringify(searched)}`);
    assert.equal(searched.structuredContent._route, '/bridge/dialogue-library/search');
    const searchCall = calls.at(-1);
    assert.equal(searchCall.method, 'POST');
    assert.equal(searchCall.pathname, '/bridge/dialogue-library/search');
    assert.equal(searchCall.body.currentWorkspace, REPO_ROOT);
    assert.equal(searchCall.authorization, `Bearer ${DIALOGUE_SECRETS.read}`);
    assert.equal(searchCall.body.query, 'bridge contract');
    assert.deepEqual(searchCall.body.providers, ['agy']);
    assert.equal(searchCall.body.limit, 5);
    assert.equal(searchCall.body.action, undefined);

    const status = await client.callTool('dsh_dialogue_library', {
      action: 'status',
      scope: 'all',
      currentWorkspace: '/tmp/ws',
      jobId: 'job-dialogue-sync-1',
    });
    assert.notEqual(status.isError, true, `status must succeed: ${JSON.stringify(status)}`);
    assert.equal(status.structuredContent._route, '/bridge/dialogue-library/status');
    const statusCall = calls.at(-1);
    assert.equal(statusCall.method, 'GET');
    assert.equal(statusCall.pathname, '/bridge/dialogue-library/status');
    assert.equal(statusCall.authorization, `Bearer ${DIALOGUE_SECRETS.read}`);
    assert.deepEqual(statusCall.query, {
      scope: 'all',
      currentWorkspace: '/tmp/ws',
      jobId: 'job-dialogue-sync-1',
    });
    assert.equal(statusCall.body, null, 'a GET status call must never carry a body');
  });
});

test('dsh_dialogue_library rejects a search without a query before touching the bridge', async () => {
  await withDialogueFixture(async ({ client, calls }) => {
    const before = calls.length;
    const rejected = await client.callTool('dsh_dialogue_library', { action: 'search' });
    assert.equal(rejected.isError, true, 'a query-less search must fail closed');
    assert.equal(rejected.structuredContent.code, 'QUERY_REQUIRED');
    assert.equal(calls.length, before, 'a rejected search must not reach the bridge');
  });
});

test('dsh_dialogue_sync rides the exec secret, returns 202 + jobId and never forwards force', async () => {
  await withDialogueFixture(async ({ client, calls }) => {
    const synced = await client.callTool('dsh_dialogue_sync', {
      providers: ['agy'],
      limit: 10,
      concurrency: 2,
      force: true,
    });
    assert.notEqual(synced.isError, true, `a 202 submit must count as success: ${JSON.stringify(synced)}`);
    const syncCall = calls.at(-1);
    assert.equal(syncCall.method, 'POST');
    assert.equal(syncCall.pathname, '/bridge/dialogue-library/sync');
    assert.equal(syncCall.authorization, `Bearer ${DIALOGUE_SECRETS.exec}`, 'sync must use the exec secret');
    assert.equal(syncCall.body.force, undefined, 'force must never reach the bridge');
    assert.deepEqual(syncCall.body.providers, ['agy']);
    assert.equal(syncCall.body.limit, 10);
    assert.equal(syncCall.body.concurrency, 2);
    assert.equal(synced.structuredContent.jobId, 'job-dialogue-sync-1');
    assert.equal(synced.structuredContent._scope, 'exec');
  });
});

test('list -> search -> dsh_quote_session keeps provider/sessionId/turn aligned and sparse by default', async () => {
  await withDialogueFixture(async ({ client, calls }) => {
    const sparse = await client.callTool('dsh_dialogue_library', {});
    const entry = sparse.structuredContent.items[0];
    assert.equal(entry.provider, 'agy');
    assert.equal(entry.sessionId, 'agy-session-1');
    assert.equal(sparse.structuredContent.traceId, undefined, 'traceId is internal noise and must be dropped');
    assert.equal(sparse.structuredContent._timing, undefined, '_timing is internal noise and must be dropped');

    const verbose = await client.callTool('dsh_dialogue_library', { verbose: true });
    assert.equal(verbose.structuredContent.traceId, 'trace-library', 'verbose:true must return the full payload');
    assert.deepEqual(verbose.structuredContent._timing, { ms: 2 });

    const searched = await client.callTool('dsh_dialogue_library', { action: 'search', query: 'fixture' });
    const hit = searched.structuredContent.hits[0];
    assert.ok(hit, 'the search must return at least one hit');

    // 零转换：命中项的字段名与值原样喂给 dsh_quote_session。
    const quoted = await client.callTool('dsh_quote_session', {
      provider: hit.provider,
      sessionId: hit.sessionId,
      turn: hit.turn,
    });
    assert.notEqual(quoted.isError, true, `quote must succeed: ${JSON.stringify(quoted)}`);
    const quoteCall = calls.find((call) => call.pathname === '/bridge/quote');
    assert.ok(quoteCall, 'dsh_quote_session must reach /bridge/quote');
    assert.equal(quoteCall.body.provider, 'agy', 'provider must round-trip unchanged');
    assert.equal(quoteCall.body.sessionId, 'agy-session-1', 'sessionId must round-trip unchanged');
    assert.equal(quoteCall.body.turn, 2, 'turn must round-trip unchanged');
    assert.equal(quoted.structuredContent.provider, 'agy');
    assert.equal(quoted.structuredContent.sessionId, 'agy-session-1');
    assert.equal(quoted.structuredContent.turn, 2);
  });
});

/* ------------------------------------------------------------------ *
 * 10. dsh_quote_session dialogue 回包：正文只发一份
 *
 * 真实规模夹具（11 轮 / 103 行 / 约 13KB）钉死三件事：
 *   1. 正文原样、完整、只出现一次（不做 JSON.stringify、不 trim、不二次截断）；
 *   2. 默认 structuredContent 只留元信息（黑名单剔除 text / turns）；
 *   3. verbose 与截断续读提示按契约输出。
 * ------------------------------------------------------------------ */

/** 正文里只出现一次的可检索哨兵：整包里出现 2 次即说明正文被重复传输。 */
const DIALOGUE_SENTINEL = '第 1 轮问题：请解释分块 tri-mcp 如何避免双份正文传输。';

/** 旧版硬截断留下的提示，dialogue 回包里绝不应该再出现。 */
const LEGACY_TRUNCATION_MARK = '…（正文已截断，完整数据见 structuredContent）';

test('dialogue quote sends the full body once and stays under the volume gate', async () => {
  await withDialogueFixture(async ({ client }) => {
    const quoted = await client.callTool('dsh_quote_session', { provider: 'agy', sessionId: 'agy-session-1' });
    assert.notEqual(quoted.isError, true, `quote must succeed: ${JSON.stringify(quoted)}`);

    const text = quoted.content[0].text;
    assert.equal(typeof text, 'string');
    assert.ok(text.startsWith('[agy] agy-session-1 · dialogue'), `unexpected header: ${text.slice(0, 80)}`);
    assert.ok(text.includes('turns 1–11 of 11'), 'the header must carry the returned range and total turns');
    assert.ok(text.includes('.dsh/dialogue/agy/agy-session-1.md'), 'the header must carry the dialogue path');
    assert.ok(text.includes('\n\n'), 'header and body must be separated by a blank line');

    // 原样正文：逐字包含、完整无截断、空白未被 trim。
    assert.ok(text.includes(DIALOGUE_TEXT), 'the content block must carry the verbatim body');
    assert.equal(text.includes(LEGACY_TRUNCATION_MARK), false, 'the legacy MAX_TEXT_CHARS cut must not run on dialogue');
    assert.ok(DIALOGUE_TEXT.length > 12_000, 'fixture must exceed MAX_TEXT_CHARS to prove no second truncation');
    assert.ok(text.length > DIALOGUE_TEXT.length, 'the header must be prepended, not replace the body');

    // 正文在整包里仅出现 1 次（content 一份；structuredContent 不得再有 text）。
    const serialized = JSON.stringify(quoted);
    assert.equal(serialized.split(DIALOGUE_SENTINEL).length - 1, 1, 'the dialogue body must appear exactly once');

    // 体积回归门禁：整包（含结构化元信息）必须明显小于旧的「双份正文」形态。
    const bytes = Buffer.byteLength(serialized, 'utf8');
    assert.ok(bytes < 20 * 1024, `quote result must stay under 20KB, got ${bytes} bytes`);
  });
});

test('dialogue quote keeps slim metadata by default and restores everything on verbose', async () => {
  await withDialogueFixture(async ({ client }) => {
    const sparse = await client.callTool('dsh_quote_session', { provider: 'agy', sessionId: 'agy-session-1' });
    const slim = sparse.structuredContent;

    assert.equal(Object.prototype.hasOwnProperty.call(slim, 'text'), false, 'text must be dropped by blacklist');
    assert.equal(Object.prototype.hasOwnProperty.call(slim, 'turns'), false, 'turns must be dropped by blacklist');

    // 业务字段与路由溯源一个都不许丢。
    assert.equal(slim.provider, 'agy');
    assert.equal(slim.sessionId, 'agy-session-1');
    assert.equal(slim.view, 'dialogue');
    assert.deepEqual(slim.returnedRange, { fromTurn: 1, toTurn: DIALOGUE_TURN_COUNT });
    assert.equal(slim.dialoguePath, '.dsh/dialogue/agy/agy-session-1.md');
    assert.equal(slim.totalTurns, DIALOGUE_TURN_COUNT);
    assert.equal(slim.maxChars, 40_000);
    assert.equal(slim._route, '/bridge/quote');
    assert.equal(slim._scope, 'read');

    const verbose = await client.callTool('dsh_quote_session', {
      provider: 'agy',
      sessionId: 'agy-session-1',
      verbose: true,
    });
    assert.equal(verbose.structuredContent.text, DIALOGUE_TEXT, 'verbose:true must restore the full text');
    assert.equal(verbose.structuredContent.turns.length, DIALOGUE_TURN_COUNT, 'verbose:true must restore turns');
    // 正文形态不变：仍走 renderQuoteResult，不是 JSON。
    assert.ok(verbose.content[0].text.includes(DIALOGUE_TEXT));
    assert.ok(verbose.content[0].text.startsWith('[agy] agy-session-1 · dialogue'));
  });
});

test('DSH_BRIDGE_VERBOSE_RESPONSE=1 restores the full structuredContent', async () => {
  await withDialogueFixture(
    async ({ client }) => {
      const quoted = await client.callTool('dsh_quote_session', { provider: 'agy', sessionId: 'agy-session-1' });
      assert.equal(quoted.structuredContent.text, DIALOGUE_TEXT, 'the env switch must keep text');
      assert.equal(quoted.structuredContent.turns.length, DIALOGUE_TURN_COUNT, 'the env switch must keep turns');
      assert.ok(quoted.content[0].text.startsWith('[agy] agy-session-1 · dialogue'));
    },
    { DSH_BRIDGE_VERBOSE_RESPONSE: '1' },
  );
});

test('a truncated dialogue quote appends the nextLine/nextTurn continue hint', async () => {
  await withDialogueFixture(async ({ client, setQuoteMode }) => {
    setQuoteMode('truncated');
    const quoted = await client.callTool('dsh_quote_session', { provider: 'agy', sessionId: 'agy-session-1' });
    const text = quoted.content[0].text;

    assert.ok(text.includes('…（正文已截断）'), 'the truncated marker must be present');
    assert.ok(
      text.includes('续读：read_file(".dsh/dialogue/agy/agy-session-1.md", StartLine=96)'),
      `the nextLine hint must use the bridge value: ${text.slice(-220)}`,
    );
    assert.ok(
      text.includes('或：dsh_quote_session({ provider: "agy", sessionId: "agy-session-1", fromTurn: 10 })'),
      `the nextTurn hint must use the bridge value: ${text.slice(-220)}`,
    );
    // 严禁按 returnedRange.toTurn + 1 猜（toTurn = 11 -> 12）。
    assert.equal(text.includes('fromTurn: 12'), false, 'must never derive from returnedRange.toTurn + 1');
    // 正文仍完整（截断标记只追加提示，不切正文）。
    assert.ok(text.includes(DIALOGUE_TEXT));
  });
});

test('evidence, legacy, ambiguous and text-less quote replies keep their original shape', async () => {
  await withDialogueFixture(async ({ client, setQuoteMode }) => {
    setQuoteMode('evidence');
    const evidence = await client.callTool('dsh_quote_session', {
      provider: 'agy',
      sessionId: 'agy-session-1',
      view: 'evidence',
      turn: 2,
    });
    assert.notEqual(evidence.isError, true);
    // 非 dialogue：正文仍是紧凑 JSON（原行为），structuredContent 保留 turns。
    const evidenceBody = JSON.parse(evidence.content[0].text);
    assert.equal(evidenceBody.view, 'evidence');
    assert.equal(evidenceBody.turns.length, 1);
    assert.equal(evidence.structuredContent.turns.length, 1, 'non-dialogue replies must not lose turns');

    setQuoteMode('legacy');
    const legacy = await client.callTool('dsh_quote_session', { sessionId: 'agy-session-1' });
    assert.notEqual(legacy.isError, true);
    const legacyBody = JSON.parse(legacy.content[0].text);
    assert.deepEqual(legacyBody.lines, ['user: hi', 'assistant: hello']);
    assert.equal(legacyBody.ok, true);
    assert.equal(legacy.content[0].text.includes('[agy]'), false, 'legacy replies must not get the dialogue header');

    setQuoteMode('ambiguous');
    const ambiguous = await client.callTool('dsh_quote_session', { provider: 'auto', sessionId: 'agy-session-1' });
    assert.equal(ambiguous.isError, true);
    assert.equal(ambiguous.structuredContent.code, 'AMBIGUOUS_SESSION_ID');
    assert.equal(ambiguous.structuredContent.body.candidates.length, 2);
  });
});
