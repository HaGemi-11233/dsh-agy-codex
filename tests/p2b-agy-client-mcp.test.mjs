/**
 * P2-B: AGY 侧薄客户端（clients/agy-plugin）端到端契约测试。
 *
 * 覆盖契约 §1–§6：
 *   1. 0 运行时外部依赖：客户端所有 import 只能是 `node:` 内置或客户端目录内的相对路径。
 *   2. 无缝接管命名：plugin.json name=dsh-bridge / version=0.4.0，mcp_config 指向 tri-agy-mcp.mjs。
 *   3. 三域密钥自动路由：read / consult / exec 各自命中正确路由，越域 403。
 *   4. stdio JSON-RPC：initialize + tools/list（15 个工具）+ NDJSON / Content-Length 双帧兼容。
 *   5. zero-hop：codex_consult 正常往返；hopDepth:1 被服务端 403 RECURSIVE_CONSULT_DENIED。
 *   6. MCP App：resources/list 与 resources/read 能读出 ui/cli-sessions.html。
 *
 * 测试全程在 `os.tmpdir()` 下建临时发现目录与工作区，绝不触碰真实 `~/.dsh`。
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

/** 契约枚举：8 read + 6 consult + 4 exec = 18 个工具。 */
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
  // consult（零 DSH LLM 跳数）
  'codex_consult',
  'codex_review',
  'codex_status',
  'codex_wait',
  'codex_cancel',
  'bridge_plan_chunks',
  // exec
  'dsh_exec',
  'dsh_create_session',
  'dsh_send_message',
  'dsh_cancel_turn',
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
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const client = new McpStdioClient(child);

  fixture.tmpDir = tmpDir;
  fixture.workspace = workspace;
  fixture.server = server;
  fixture.client = client;
  fixture.codexCalls = codexCalls;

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
  assert.equal(fixture.initResult.serverInfo.version, '0.4.0');
  assert.equal(fixture.initResult.capabilities.tools?.listChanged, false);
  // 面板资源存在 ⇒ 必须声明 resources 能力。
  assert.ok(fixture.initResult.capabilities.resources, 'resources capability must be declared');
});

/* ------------------------------------------------------------------ *
 * 2. 工具表
 * ------------------------------------------------------------------ */

test('tools/list exposes exactly the 18 contract tools with object schemas', async () => {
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

test('consult scope: codex_consult round-trips with zero DSH LLM hops', async () => {
  const before = fixture.codexCalls.length;
  const result = await fixture.client.callTool('codex_consult', { question: 'is 2+2=4?' });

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
  assert.match(html, /<script>/);
  assert.match(html, /dsh_cli_sessions/);
  assert.match(html, /dsh_quote_session/);
  assert.match(html, /postMessage/);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:\/\//i, 'the panel must not load remote assets');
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
  const files = walkFiles(CLIENT_ROOT).filter((file) => file.endsWith('.mjs'));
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
  assert.equal(plugin.version, '0.4.0');

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['dsh']);
  const server = mcpConfig.mcpServers.dsh;
  assert.equal(server.command, 'node');
  assert.ok(
    server.args.some((arg) => arg.includes('${PLUGIN_ROOT}') && arg.endsWith('bin/tri-agy-mcp.mjs')),
    `mcp_config must launch ${'${PLUGIN_ROOT}'}/bin/tri-agy-mcp.mjs via PLUGIN_ROOT`,
  );

  const hooks = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooks['dsh-bridge-permissions']?.PreToolUse?.length, 'PreToolUse hook must be registered');
  assert.ok(hooks['dsh-bridge-steer']?.PreInvocation?.length, 'PreInvocation hook must be registered');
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
    const {structuredContent: batch} = await fixture.client.callTool('dsh_wait',{targets,timeoutSec,stallTimeoutSec:0});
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
