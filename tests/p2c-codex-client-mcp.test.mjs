/**
 * P2-C: thin Codex MCP client for the unified DSH x AGY x Codex bridge.
 *
 * Exercises the real stdio process against a real in-memory bridge server:
 *   1. initialize + tools/list advertise the full 24-tool catalogue (including
 *      dsh_pilots), over both NDJSON and Content-Length framing.
 *   2. tri_status authenticates with the read secret and reports clientId=codex.
 *   3. Zero-hop agy_consult round-trips; hopDepth=1 is refused server-side with
 *      403 RECURSIVE_CONSULT_DENIED before the driver is reached.
 *   4. A tampered consultSecret (read key) is refused with 403 INSUFFICIENT_SCOPE;
 *      a missing discovery file fails closed without leaking secrets.
 *   5. .mcp.json uses the exact approval list (default prompt, safe tools
 *      approve, exec/destructive tools prompt); marketplace.json points at
 *      ./clients/codex-plugin.
 *   6. The client ships no hardcoded local absolute paths, no dsh-plugin imports,
 *      and only Node.js built-in modules.
 *
 * The bridge binds port 0 under os.tmpdir(); nothing touches the real ~/.dsh.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { listAllToolNames, listCodexAutoAllowTools } from '../dsh-plugin/lib/core/tool-catalog.mjs';
import { CodexDriver } from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';
import { isWaitRoute, resolveWaitTimeoutMs, waitOptions, clampWaitSegmentMs, WAIT_SEGMENT_MAX_MS } from '../clients/codex-plugin/bin/lib/wait-timeout.mjs';
import { resolveWaitTimeoutMs as agyResolveWaitTimeoutMs } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_DIR = path.join(ROOT, 'clients', 'codex-plugin');
const CLIENT_BIN = path.join(CLIENT_DIR, 'bin', 'tri-codex-mcp.mjs');
const PLUGIN_ROOT = path.join(ROOT, 'dsh-plugin');

const REQUEST_TIMEOUT_MS = 30_000;

const EXEC_TOOLS = [
  'dsh_exec',
  'dsh_create_session',
  'dsh_send_message',
  'dsh_cancel_turn',
  'dsh_dialogue_sync',
  'dsh_dispatch_chunks',
];

const EXPECTED_TOOLS = [
  'agy_cancel',
  'agy_consult',
  'agy_review',
  'agy_status',
  'agy_wait',
  'bridge_plan_chunks',
  'dsh_approve',
  'dsh_ask',
  'dsh_cancel_turn',
  'dsh_context',
  'dsh_create_session',
  'dsh_dialogue_library',
  'dsh_dialogue_sync',
  'dsh_dispatch_chunks',
  'dsh_exec',
  'dsh_exec_status',
  'dsh_notify',
  'dsh_pilots',
  'dsh_quote_session',
  'dsh_read_batch',
  'dsh_search',
  'dsh_send_message',
  'dsh_wait',
  'tri_status',
];

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Peer driver stub that records exactly what the bridge forwarded.
 *
 * @param {'agy'} provider
 * @param {object[]} sink
 */
function recordingDriver(provider, sink) {
  return {
    async probe() {
      return { available: true, provider, binPath: `stub-${provider}`, version: '9.9.9' };
    },
    async consult(options) {
      sink.push({ action: 'consult', provider, options });
      return { ok: true, provider, action: 'consult', text: `${provider} consulted` };
    },
    async review(options) {
      sink.push({ action: 'review', provider, options });
      return { ok: true, provider, action: 'review', text: `${provider} reviewed` };
    },
  };
}

/* ------------------------------------------------------------------ *
 * Shared harness: one real server under a temp sandbox
 * ------------------------------------------------------------------ */

/** @type {null | object} */
let H = null;

async function harness() {
  if (H) return H;

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-p2c-'));
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const calls = [];
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
    allowedWorkspaces: [workspace],
    agyDriver: recordingDriver('agy', calls),
    codexDriver: recordingDriver('codex', []),
  });
  // Align with the host: the workspace is also registered in the store.
  server.store.registerWorkspace(workspace);

  const codexDiscoveryFile = path.join(sandbox, 'discovery', 'dsh-codex-client.json');
  const discovery = readJson(codexDiscoveryFile);

  H = { sandbox, workspace, server, calls, codexDiscoveryFile, discovery };
  return H;
}

after(async () => {
  if (!H) return;
  await H.server.close();
  fs.rmSync(H.sandbox, { recursive: true, force: true });
  H = null;
});

/* ------------------------------------------------------------------ *
 * Minimal MCP stdio client (dual framing)
 * ------------------------------------------------------------------ */

/**
 * Spawn the real MCP client process and talk JSON-RPC to it.
 *
 * @param {Record<string, string>} extraEnv
 */
function startClient(extraEnv = {}) {
  const child = spawn(process.execPath, [CLIENT_BIN], {
    cwd: ROOT,
    env: {
      ...process.env,
      // Force the client to exercise its process-stable callerSessionId fallback.
      ANTIGRAVITY_CONVERSATION_ID: '',
      DSH_CALLER_SESSION_ID: '',
      DSH_BRIDGE_CALLER_SESSION_ID: '',
      CODEX_THREAD_ID: '',
      CODEX_SESSION_ID: '',
      CODEX_CONVERSATION_ID: '',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const state = {
    child,
    buffer: Buffer.alloc(0),
    pending: new Map(),
    nextId: 1,
    stderr: '',
    lastFraming: /** @type {null | 'line' | 'header'} */ (null),
  };

  /** @param {any} message @param {'line'|'header'} framing */
  const deliver = (message, framing) => {
    state.lastFraming = framing;
    const id = message && typeof message === 'object' ? message.id : undefined;
    if (id === undefined || id === null) return;
    const entry = state.pending.get(id);
    if (!entry) return;
    state.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve({ message, framing });
  };

  const pump = () => {
    for (;;) {
      const buffer = state.buffer;
      if (buffer.length === 0) return;

      const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('latin1').toLowerCase();
      if (preview.startsWith('content-length:') || preview.startsWith('content-type:')) {
        const crlf = buffer.indexOf('\r\n\r\n');
        const lf = buffer.indexOf('\n\n');
        let headerEnd = -1;
        let separatorLength = 0;
        if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
          headerEnd = crlf;
          separatorLength = 4;
        } else if (lf !== -1) {
          headerEnd = lf;
          separatorLength = 2;
        }
        if (headerEnd === -1) return; // need more bytes
        const headerText = buffer.subarray(0, headerEnd).toString('latin1');
        const lengthMatch = /content-length:\s*(\d+)/i.exec(headerText);
        const bodyStart = headerEnd + separatorLength;
        if (!lengthMatch) {
          state.buffer = buffer.subarray(bodyStart);
          continue;
        }
        const bodyLength = Number(lengthMatch[1]);
        if (buffer.length < bodyStart + bodyLength) return; // need more bytes
        const body = buffer.subarray(bodyStart, bodyStart + bodyLength).toString('utf8');
        state.buffer = buffer.subarray(bodyStart + bodyLength);
        deliver(JSON.parse(body), 'header');
        continue;
      }

      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return; // need more bytes
      const line = buffer.subarray(0, newline).toString('utf8').trim();
      state.buffer = buffer.subarray(newline + 1);
      if (line === '') continue;
      deliver(JSON.parse(line), 'line');
    }
  };

  child.stdout.on('data', (chunk) => {
    state.buffer = Buffer.concat([state.buffer, chunk]);
    try {
      pump();
    } catch (error) {
      state.stderr += `[parse-error] ${error && error.message ? error.message : String(error)}\n`;
      state.buffer = Buffer.alloc(0);
    }
  });

  child.stderr.on('data', (chunk) => {
    state.stderr = `${state.stderr}${chunk.toString('utf8')}`.slice(-8000);
  });

  child.on('exit', () => {
    for (const [, entry] of state.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`client exited before replying; stderr: ${state.stderr}`));
    }
    state.pending.clear();
  });

  /**
   * @param {string} method
   * @param {any} [params]
   * @param {'line'|'header'} [framing]
   */
  const request = (method, params, framing = 'line') => {
    const id = state.nextId;
    state.nextId += 1;
    const text = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const frame =
      framing === 'header'
        ? `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`
        : `${text}\n`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}; stderr: ${state.stderr}`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      state.pending.set(id, { resolve, reject, timer });
      child.stdin.write(frame);
    });
  };

  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        resolve();
      }, 5000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { request, close, state, child };
}

/**
 * @param {{request: Function}} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function callTool(client, name, args) {
  const { message } = await client.request('tools/call', { name, arguments: args });
  assert.ok(message && message.result, `tools/call ${name} must return a result: ${JSON.stringify(message)}`);
  return message.result;
}

/**
 * Split `HTTP <status>\n<json>` into a typed shape.
 *
 * @param {any} result
 */
function parseBridgeResult(result) {
  assert.equal(result.isError === true, false, `expected success result, got: ${JSON.stringify(result)}`);
  assert.ok(Array.isArray(result.content) && result.content.length === 1, 'tool result must carry one text block');
  assert.equal(result.content[0].type, 'text');

  const text = String(result.content[0].text);
  const newline = text.indexOf('\n');
  assert.notEqual(newline, -1, 'bridge result must be "HTTP <status>\\n<json>"');

  const statusLine = text.slice(0, newline);
  const statusMatch = /^HTTP (\d{3})$/.exec(statusLine);
  assert.ok(statusMatch, `unexpected status line: ${statusLine}`);

  let body = null;
  try {
    body = JSON.parse(text.slice(newline + 1));
  } catch {
    body = null;
  }
  return { status: Number(statusMatch[1]), body, text };
}

/**
 * Same split for an expected error result.
 *
 * @param {any} result
 */
function parseErrorResult(result) {
  assert.equal(result.isError, true, `expected an error result, got: ${JSON.stringify(result)}`);
  const text = String(result.content[0].text);
  const newline = text.indexOf('\n');
  if (newline === -1) return { status: null, body: null, text };

  const statusMatch = /^HTTP (\d{3})$/.exec(text.slice(0, newline));
  let body = null;
  try {
    body = JSON.parse(text.slice(newline + 1));
  } catch {
    body = null;
  }
  return { status: statusMatch ? Number(statusMatch[1]) : null, body, text };
}

/* ------------------------------------------------------------------ *
 * 1. Handshake: 23 tools, both framings
 * ------------------------------------------------------------------ */

test('initialize and tools/list advertise all 24 tools over both framings', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'p2c-test', version: '0.0.0' },
    });
    assert.equal(init.message.jsonrpc, '2.0');
    assert.equal(init.message.result.serverInfo.name, 'tri-codex-bridge');
    assert.equal(init.message.result.protocolVersion, '2025-06-18');
    assert.equal(init.message.result.capabilities.tools.listChanged, false);

    const listed = await client.request('tools/list', {});
    const names = listed.message.result.tools.map((tool) => tool.name).sort();
    assert.equal(names.length, 24, `expected ${EXPECTED_TOOLS.length} tools, got ${names.length}: ${names.join(', ')}`);
    assert.deepEqual(names, [...EXPECTED_TOOLS].sort());

    for (const tool of listed.message.result.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.inputSchema.type, 'object');
    }

    // Chunk A: the tool catalogue stays on a strict token diet. The serialized
    // description contract (tool names + tool descriptions + field descriptions)
    // must stay within 6000 bytes; the old catalogue was ~14 KB.
    const descriptionContract = listed.message.result.tools.map((tool) => [
      tool.name,
      tool.description,
      ...Object.values(tool.inputSchema.properties || {}).map((prop) => String(prop.description || '')),
    ]);
    const descriptionBytes = Buffer.byteLength(JSON.stringify(descriptionContract), 'utf8');
    assert.ok(
      descriptionBytes <= 6000,
      `TOOLS serialized description contract must be <= 6000 bytes, got ${descriptionBytes}`,
    );

    // Every tool must be answered in the framing its request arrived in.
    const ping = await client.request('ping', {}, 'header');
    assert.equal(ping.framing, 'header', 'a Content-Length request must get a Content-Length response');
    assert.deepEqual(ping.message.result, {});

    const pingLine = await client.request('ping', {}, 'line');
    assert.equal(pingLine.framing, 'line', 'an NDJSON request must get an NDJSON response');
  } finally {
    await client.close();
  }
});

/* ------------------------------------------------------------------ *
 * 2. tri_status: read secret, codex tenant
 * ------------------------------------------------------------------ */

test('tri_status authenticates with the read secret and reports clientId=codex', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const { status, body, text } = parseBridgeResult(await callTool(client, 'tri_status', {}));

    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.clientId, 'codex');
    assert.equal(body.service, '@local/dsh-agy-codex');
    assert.equal(typeof body.bootId, 'string');
    assert.equal(body.drivers.agy.available, true);

    for (const secret of [h.discovery.readSecret, h.discovery.consultSecret, h.discovery.execSecret]) {
      assert.equal(text.includes(secret), false, 'no discovery secret may appear in a tool result');
    }
  } finally {
    await client.close();
  }
});

test('DSH_BRIDGE_DSH_HOME is honoured when DSH_CODEX_CLIENT_FILE is unset', async () => {
  const h = await harness();
  const homeDir = path.join(h.sandbox, 'fake-dsh-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const homeDiscovery = path.join(homeDir, 'dsh-codex-client.json');
  fs.writeFileSync(homeDiscovery, `${JSON.stringify(h.discovery, null, 2)}\n`, 'utf8');

  // Empty string means "unset" to the client, so this forces the home branch.
  const client = startClient({ DSH_CODEX_CLIENT_FILE: '', DSH_BRIDGE_DSH_HOME: homeDir });

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const { status, body } = parseBridgeResult(await callTool(client, 'tri_status', {}));
    assert.equal(status, 200);
    assert.equal(body.clientId, 'codex');
  } finally {
    await client.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3. Zero-hop AGY consult
 * ------------------------------------------------------------------ */

test('agy_consult round-trips zero-hop and hopDepth=1 is refused server-side', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });
  const before = h.calls.length;

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });

    const ok = parseBridgeResult(await callTool(client, 'agy_consult', { prompt: 'p2c zero-hop consult', async: false }));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.provider, 'agy');
    assert.equal(ok.body.text, 'agy consulted');

    const recorded = h.calls.slice(before);
    assert.equal(recorded.length, 1, 'the mock agy driver must be reached exactly once');
    assert.equal(recorded[0].action, 'consult');
    assert.equal(recorded[0].options.sandboxMode, 'read-only', 'the server hard-locks the peer sandbox');
    assert.equal(recorded[0].options.approvalPolicy, 'never');
    assert.equal(Object.prototype.hasOwnProperty.call(recorded[0].options, 'hopDepth'), false);

    const denied = parseErrorResult(
      await callTool(client, 'agy_consult', { prompt: 'recursive consult', hopDepth: 1 }),
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.body.ok, false);
    assert.equal(denied.body.code, 'RECURSIVE_CONSULT_DENIED');
    assert.equal(h.calls.length, before + 1, 'a denied hop must never reach the driver');

    const reviewed = parseBridgeResult(await callTool(client, 'agy_review', { diffText: 'diff --git a/x b/x', async: false }));
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.action, 'review');
  } finally {
    await client.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4. Fail-closed discovery / scope enforcement
 * ------------------------------------------------------------------ */

test('a tampered consultSecret is refused with INSUFFICIENT_SCOPE', async () => {
  const h = await harness();
  const tamperedPath = path.join(h.sandbox, 'tampered-codex-client.json');
  fs.writeFileSync(
    tamperedPath,
    `${JSON.stringify({ ...h.discovery, consultSecret: h.discovery.readSecret }, null, 2)}\n`,
    'utf8',
  );

  const client = startClient({ DSH_CODEX_CLIENT_FILE: tamperedPath });
  const before = h.calls.length;

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const denied = parseErrorResult(await callTool(client, 'agy_consult', { prompt: 'scope escalation' }));

    assert.equal(denied.status, 403);
    assert.equal(denied.body.ok, false);
    assert.equal(denied.body.code, 'INSUFFICIENT_SCOPE');
    assert.equal(denied.body.required, 'consult');
    assert.equal(denied.body.granted, 'read');
    assert.equal(h.calls.length, before, 'a scope-denied consult must never reach the driver');
  } finally {
    await client.close();
  }
});

test('a missing discovery file fails closed without leaking secrets', async () => {
  const h = await harness();
  const missingPath = path.join(h.sandbox, 'absent', 'dsh-codex-client.json');
  const client = startClient({ DSH_CODEX_CLIENT_FILE: missingPath });

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const failed = parseErrorResult(await callTool(client, 'agy_consult', { prompt: 'no discovery' }));

    assert.equal(failed.status, null, 'a missing discovery file never reaches HTTP');
    assert.match(failed.text, /BRIDGE_DISCOVERY_MISSING/);

    for (const secret of [h.discovery.readSecret, h.discovery.consultSecret, h.discovery.execSecret]) {
      assert.equal(failed.text.includes(secret), false, 'failures must not echo bridge secrets');
    }
  } finally {
    await client.close();
  }
});

/* ------------------------------------------------------------------ *
 * 5. Static manifests: approval ladder and marketplace wiring
 * ------------------------------------------------------------------ */

test('manifests keep the approval ladder and point at the client package', () => {
  const mcp = readJson(path.join(CLIENT_DIR, '.mcp.json'));
  assert.ok(mcp.mcpServers && typeof mcp.mcpServers === 'object');
  const entry = mcp.mcpServers.tri_bridge;
  assert.ok(entry, 'the server entry must be named tri_bridge');

  assert.equal(entry.default_tools_approval_mode, 'prompt');
  assert.equal(entry.command, 'node');
  assert.deepEqual(entry.args, ['./bin/tri-codex-mcp.mjs']);
  assert.equal(
    entry.tool_timeout_sec,
    660,
    'tool_timeout_sec must sit above the 625s bridge HTTP budget and the 600s business wait',
  );
  assert.ok(Array.isArray(entry.env_vars) && entry.env_vars.includes('DSH_CODEX_CLIENT_FILE'));
  assert.ok(entry.env_vars.includes('DSH_BRIDGE_DSH_HOME'));

  assert.deepEqual(Object.keys(entry.tools).sort(), [...listAllToolNames()].sort());
  const autoAllow = new Set(listCodexAutoAllowTools());
  for (const toolName of listAllToolNames()) {
    assert.equal(
      entry.tools[toolName].approval_mode,
      autoAllow.has(toolName) ? 'approve' : 'prompt',
      `${toolName} approval_mode must follow the exact catalog allow list`,
    );
  }
  assert.equal(entry.tools.dsh_exec_status.approval_mode, 'approve');
  assert.equal(entry.tools.dsh_exec.approval_mode, 'prompt');
  for (const toolName of EXEC_TOOLS) {
    assert.equal(entry.tools[toolName].approval_mode, 'prompt', `${toolName} must prompt on every call`);
  }

  const plugin = readJson(path.join(CLIENT_DIR, '.codex-plugin', 'plugin.json'));
  assert.equal(plugin.name, 'dsh-agy-codex');
  assert.equal(plugin.version, '0.100.0');
  assert.equal(plugin.mcpServers, './.mcp.json');
  assert.equal(plugin.skills, './skills/');

  const marketplace = readJson(path.join(ROOT, '.agents', 'plugins', 'marketplace.json'));
  assert.equal(marketplace.plugins.length, 2);
  const codexEntry = marketplace.plugins.find((entry) => entry && entry.name === 'dsh-agy-codex');
  assert.ok(codexEntry, 'marketplace must keep dsh-agy-codex');
  assert.equal(codexEntry.source.source, 'local');
  assert.equal(codexEntry.source.path, './clients/codex-plugin');
  const economyEntry = marketplace.plugins.find((entry) => entry && entry.name === 'dsh-economy');
  assert.ok(economyEntry, 'marketplace must also list dsh-economy');
  assert.equal(economyEntry.source.source, 'local');
  assert.equal(economyEntry.source.path, './clients/codex-economy-plugin');
});

/* ------------------------------------------------------------------ *
 * 6. Portability: built-in modules only, no hardcoded local paths
 * ------------------------------------------------------------------ */

test('MCP wait uses millisecond payload and keeps the HTTP deadline beyond the server', () => {
  for (const [args, ms, budget] of [[{},180000,195000],[{timeoutMs:240000},240000,255000],[{timeoutMs:600000},270000,285000]]) {
    const {payload,httpMs}=waitOptions(args);
    assert.equal(payload.timeoutMs,ms);
    assert.equal(payload.stallTimeoutMs,ms);
    assert.equal(httpMs,budget);
  }
  assert.equal(waitOptions({targets:[{}],stallTimeoutMs:41000}).payload.stallTimeoutMs,41000);
});

test('codex wait budget matches the agy formula, caps at 315s and only targets wait routes', () => {
  // 两个薄客户端会被分别复制部署，各留一份实现；这里锁死两边公式不许漂移。
  for (const value of [undefined, null, 0, 1, 30, 60, 240, 300, 600, 'oops']) {
    const codex = resolveWaitTimeoutMs(value);
    const agy = agyResolveWaitTimeoutMs(value);
    assert.equal(codex, agy, `wait budget drifted for timeoutSec=${JSON.stringify(value)}`);
    assert.ok(codex >= 30_000, `timeoutSec=${JSON.stringify(value)} must stay at or above the read default`);
    assert.ok(codex <= 315_000, `timeoutSec=${JSON.stringify(value)} must stay under the hard cap`);
  }

  assert.equal(resolveWaitTimeoutMs(undefined), 45_000, 'missing timeoutSec = server 30s default + 15s margin');
  assert.equal(resolveWaitTimeoutMs(240), 255_000);
  assert.equal(resolveWaitTimeoutMs(600), 315_000);
  // 关键回归：服务端仍在等 turn/end 时，客户端的地板值必须高于旧的固定 30s。
  assert.ok(resolveWaitTimeoutMs(999) > REQUEST_TIMEOUT_MS);

  assert.equal(isWaitRoute('/bridge/wait'), true);
  assert.equal(isWaitRoute('/bridge/wait-batch'), true);
  assert.equal(isWaitRoute('/bridge/context'), false, 'ordinary read routes must keep the short budget');

  // 单次分段预算必须有天花板，绝不允许把单次 HTTP 超时拉到 1800s。
  assert.equal(WAIT_SEGMENT_MAX_MS, 270_000);
  assert.equal(clampWaitSegmentMs(1_800_000), 270_000);
  assert.equal(clampWaitSegmentMs(60_000), 60_000);
  assert.equal(clampWaitSegmentMs(0), 180_000);
  assert.equal(clampWaitSegmentMs(-5), 180_000);
  assert.equal(clampWaitSegmentMs(10), 1000);
});

test('agy_wait honours timeoutMs/timeoutSec and the 600s < 625s HTTP < 660s MCP budget ladder', async () => {
  const source = fs.readFileSync(CLIENT_BIN, 'utf8');
  const capMatch = /const BRIDGE_HTTP_TIMEOUT_CAP_MS = (\d[\d_]*);/.exec(source);
  assert.ok(capMatch, 'the bridge HTTP timeout cap must be a named constant');
  const bridgeHttpCapMs = Number(capMatch[1].replace(/_/g, ''));
  assert.equal(bridgeHttpCapMs, 625_000, 'bridge HTTP budget must be 625s');
  assert.equal(source.includes('615_000'), false, 'the old 615s bridge HTTP cap must be gone');

  const marginMatch = /const BRIDGE_HTTP_TIMEOUT_MARGIN_MS = (\d[\d_]*);/.exec(source);
  assert.ok(marginMatch, 'the bridge HTTP margin must be a named constant');
  const marginMs = Number(marginMatch[1].replace(/_/g, ''));
  assert.equal(marginMs, 25_000, '600s business wait + 25s transport margin reaches the 625s HTTP cap');
  assert.equal(600_000 + marginMs, bridgeHttpCapMs);

  const entry = readJson(path.join(CLIENT_DIR, '.mcp.json')).mcpServers.tri_bridge;
  assert.equal(entry.tool_timeout_sec, 660);
  assert.ok(entry.tool_timeout_sec * 1000 > bridgeHttpCapMs, 'MCP tool timeout must outlast the bridge HTTP budget');
  assert.ok(
    (source.match(/BRIDGE_HTTP_TIMEOUT_CAP_MS/g) || []).length >= 4,
    'agy_consult, dsh_exec and agy_wait must all share the 625s HTTP cap',
  );
  assert.match(
    source,
    /waitMs \+ BRIDGE_HTTP_TIMEOUT_MARGIN_MS/,
    'agy_wait must add the transport margin on top of its requested wait budget',
  );

  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const submitted = parseBridgeResult(
      await callTool(client, 'agy_consult', { prompt: 'agy_wait timeout normalization', cwd: h.workspace }),
    );
    assert.equal(submitted.status, 200);
    const jobId = submitted.body.jobId;
    assert.match(String(jobId || ''), /^agj_/);

    const cases = [
      [{ timeoutSec: 180 }, 180_000],
      [{ timeoutMs: 45_000, timeoutSec: 180 }, 45_000],
      [{ timeoutSec: 0 }, 120_000],
      [{}, 120_000],
      [{ timeoutMs: 0, timeoutSec: 180 }, 180_000],
      [{ timeoutMs: 600_000 }, 600_000],
      [{ timeoutMs: 900_000 }, 600_000],
      [{ timeoutSec: 900 }, 600_000],
    ];
    for (const [args, expectedMs] of cases) {
      const waited = parseBridgeResult(
        await callTool(client, 'agy_wait', { jobId, verbose: true, ...args }),
      );
      assert.equal(waited.status, 200, `agy_wait ${JSON.stringify(args)} must succeed`);
      assert.equal(
        waited.body.requestedWaitMs,
        expectedMs,
        `agy_wait ${JSON.stringify(args)} must request ${expectedMs}ms from the bridge`,
      );
      assert.ok(
        waited.body.effectiveWaitMs <= expectedMs,
        `agy_wait ${JSON.stringify(args)} effective budget must not exceed the requested budget`,
      );
    }
  } finally {
    await client.close();
  }
});

test('client sources are self-contained and free of hardcoded local paths', () => {
  const source = fs.readFileSync(CLIENT_BIN, 'utf8');
  const scanned = [
    CLIENT_BIN,
    path.join(CLIENT_DIR, '.mcp.json'),
    path.join(CLIENT_DIR, '.codex-plugin', 'plugin.json'),
    path.join(ROOT, '.agents', 'plugins', 'marketplace.json'),
    path.join(CLIENT_DIR, 'skills', 'tri-bridge', 'SKILL.md'),
    fileURLToPath(import.meta.url),
  ];

  // Assembled fragments so this assertion does not match its own source.
  const forbidden = [['c:', '\\', 'users'].join(''), ['e:', '\\', 'agy_box'].join('')];
  for (const file of scanned) {
    const text = fs.readFileSync(file, 'utf8').toLowerCase();
    for (const needle of forbidden) {
      assert.equal(text.includes(needle), false, `${path.basename(file)} must not hardcode a local absolute path`);
    }
  }

  const specifiers = [...source.matchAll(/^\s*import\s+[^'"]*from\s+['"]([^'"]+)['"]/gm)].map((match) => match[1]);
  assert.ok(specifiers.length >= 4, 'the client should import fs/http/os/path');
  for (const specifier of specifiers) {
    // 允许两类：Node 内置模块，以及客户端目录内的相对路径（`./lib/wait-timeout.mjs`）。
    // 与 P2-B 的口径一致：客户端可以带自己的小工具文件，但不能 import 宿主 dsh-plugin。
    const isBuiltin = specifier.startsWith('node:');
    const isClientLocal = specifier.startsWith('./');
    assert.ok(
      isBuiltin || isClientLocal,
      `the client must import built-ins or its own ./lib helpers, found "${specifier}"`,
    );
    if (isClientLocal) {
      const resolved = path.resolve(path.dirname(CLIENT_BIN), specifier);
      assert.equal(
        resolved.startsWith(CLIENT_DIR + path.sep),
        true,
        `"${specifier}" must stay inside the client directory (copy-out portability)`,
      );
      assert.equal(fs.existsSync(resolved), true, `"${specifier}" must ship with the client`);
    }
  }

  // 新加的 helper 也必须通过硬编码绝对路径扫描。
  for (const file of [path.join(CLIENT_DIR, 'bin', 'lib', 'wait-timeout.mjs')]) {
    const text = fs.readFileSync(file, 'utf8').toLowerCase();
    for (const needle of forbidden) {
      assert.equal(text.includes(needle), false, `${path.basename(file)} must not hardcode a local absolute path`);
    }
  }

  assert.equal(/from\s+['"][^'"]*dsh-plugin/.test(source), false, 'no relative import of dsh-plugin internals');
  assert.equal(source.includes('require('), false, 'ESM only: no require()');
  assert.equal(source.includes('DSH_CODEX_CLIENT_FILE'), true);
  assert.equal(source.includes('DSH_BRIDGE_DSH_HOME'), true);

  assert.equal(fs.existsSync(path.join(CLIENT_DIR, 'node_modules')), false, 'the client must not ship dependencies');
});

/* ------------------------------------------------------------------ *
 * 7. P0-1 / P1 schema additions (no tool-count change)
 * ------------------------------------------------------------------ */

test('the codex client advertises the alias and refinement knobs on existing tools', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const listed = await client.request('tools/list', {});
    const tools = listed.message.result.tools;
    assert.equal(tools.length, EXPECTED_TOOLS.length, 'schema additions must never add or drop a tool');

    const propertiesOf = (name) => {
      const tool = tools.find((entry) => entry.name === name);
      assert.ok(tool, `${name} must be advertised`);
      return tool.inputSchema.properties || {};
    };

    // P0-1: text is still the contract field; message/prompt are aliases.
    const send = tools.find((entry) => entry.name === 'dsh_send_message');
    const sendProps = propertiesOf('dsh_send_message');
    for (const key of ['text', 'message', 'prompt']) {
      assert.ok(sendProps[key], `dsh_send_message.${key} must be advertised`);
    }
    assert.match(sendProps.prompt.description, /Deprecated alias of text/);
    assert.deepEqual(send.inputSchema.required, ['sessionId'], 'an alias must be usable without `text`');

    // P1-2: incremental cursor + opt-in summary.
    const contextProps = propertiesOf('dsh_context');
    assert.equal(contextProps.full.type, 'boolean');
    assert.equal(contextProps.maxMessageChars.type, 'number');

    // P1-1: wait refinement knobs.
    const waitProps = propertiesOf('dsh_wait');
    assert.deepEqual(waitProps.waitMode.enum, ['legacy', 'turn_end']);
    assert.equal(waitProps.compactUnsettled.type, 'boolean');
  } finally {
    await client.close();
  }
});

test('agy_consult and agy_review schemas expose stallTimeoutSec / executionTimeoutSec / timeoutSec', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const listed = await client.request('tools/list', {});
    const tools = listed.message.result.tools;
    for (const name of ['agy_consult', 'agy_review']) {
      const tool = tools.find((entry) => entry.name === name);
      assert.ok(tool, `${name} must be advertised`);
      const props = tool.inputSchema.properties || {};
      for (const field of ['stallTimeoutSec', 'executionTimeoutSec', 'timeoutSec']) {
        assert.ok(props[field], `${name}.${field} must be advertised`);
        assert.equal(props[field].type, 'number', `${name}.${field} must be a number`);
        assert.match(String(props[field].description || ''), /\S/, `${name}.${field} needs a description`);
      }
    }
  } finally {
    await client.close();
  }
});

/* ------------------------------------------------------------------ *
 * 8. Dialogue library + sync (Wave 3 / Chunk 3B)
 *
 * The host-side `/bridge/dialogue-library/*` routes ship in a different chunk,
 * so these tests pin the client contract against a tiny stand-in bridge:
 * method, path (including the status query), which secret header, and what the
 * body is allowed to contain.
 * ------------------------------------------------------------------ */

/** Three mutually exclusive test secrets shaped like a real discovery file. */
const DIALOGUE_SECRETS = Object.freeze({
  read: 'a'.repeat(64),
  consult: 'c'.repeat(64),
  exec: 'b'.repeat(64),
});

/**
 * Dialogue body used by the `/bridge/quote` stand-in.
 *
 * Kept well under `MAX_RESULT_CHARS` (24 000) so the `HTTP <status>\n<JSON>`
 * envelope is never truncated by the client's own output guard.
 */
const CODEX_DIALOGUE_TEXT = Array.from({ length: 6 }, (_, index) => {
  const turn = index + 1;
  return [
    `## Turn ${turn}`,
    `**User** — codex 第 ${turn} 轮问题：quote 回包为什么要摘掉 turns？`,
    `**Assistant** — codex 第 ${turn} 轮回答：turns 是逐轮偏移元数据，text 里已有同样内容。`,
    `- 细节 ${turn}.1：HTTP <status>\\n<JSON> 的序列化形态不能变。`,
    `- 细节 ${turn}.2：verbose:true 时 turns 必须原样回来。`,
  ].join('\n');
}).join('\n\n');

/**
 * The `view="dialogue"` success payload the real host bridge returns.
 *
 * @param {any} body
 */
function buildDialogueQuote(body) {
  return {
    ok: true,
    provider: body?.provider ?? 'codex',
    sessionId: body?.sessionId ?? 'codex-session-1',
    view: 'dialogue',
    title: 'fixture dialogue',
    totalTurns: 4,
    returnedRange: { fromTurn: 1, toTurn: 4 },
    turn: body?.turn ?? 3,
    maxChars: 40_000,
    dialoguePath: '.dsh/dialogue/codex/codex-session-1.md',
    manifestPath: '.dsh/dialogue/codex/codex-session-1.manifest.json',
    truncated: false,
    text: CODEX_DIALOGUE_TEXT,
    turns: [
      { turn: 1, role: 'user', startLine: 1, endLine: 7 },
      { turn: 2, role: 'assistant', startLine: 8, endLine: 14 },
      { turn: 3, role: 'user', startLine: 15, endLine: 21 },
      { turn: 4, role: 'assistant', startLine: 22, endLine: 28 },
    ],
    nextLine: 29,
    nextTurn: 5,
    traceId: 'trace-quote',
    _timing: { ms: 7 },
  };
}

/**
 * Minimal stand-in bridge for the dialogue-library routes.
 *
 * @returns {Promise<{port: number, calls: any[], close: () => Promise<void>}>}
 */
async function startDialogueMockBridge() {
  const calls = [];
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
        secret: req.headers['x-bridge-secret'],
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
              provider: 'codex',
              sessionId: 'codex-session-1',
              title: 'fixture dialogue',
              turnCount: 4,
              status: 'ok',
              searchable: true,
            },
          ],
          total: 1,
          byProvider: { codex: 1 },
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
          hits: [{ provider: 'codex', sessionId: 'codex-session-1', turn: 3, role: 'assistant' }],
          matchedTotal: 1,
          traceId: 'trace-search',
        });
        return;
      }
      if (url.pathname === '/bridge/dialogue-library/status') {
        send(200, { ok: true, total: 1, byProvider: { codex: 1 }, searchableCount: 1, traceId: 'trace-status' });
        return;
      }
      if (url.pathname === '/bridge/dialogue-library/sync') {
        send(202, { ok: true, jobId: 'job-dialogue-sync-1', status: 'queued' });
        return;
      }
      if (url.pathname === '/bridge/quote') {
        send(200, buildDialogueQuote(body));
        return;
      }
      if (url.pathname === '/v1/exec/status') {
        if (typeof body?.jobId === 'string' && body.jobId !== '') {
          send(200, {
            ok: true,
            async: true,
            jobId: body.jobId,
            execJobId: body.jobId,
            status: 'completed',
            taskStatus: 'completed',
            settled: true,
            exitCode: 0,
            failed: false,
            failureSummary: '',
            logPath: '.dsh/jobs/job-exec-1/exec.log',
            resultPath: '.dsh/jobs/job-exec-1/exec-result.json',
          });
          return;
        }
        send(400, { ok: false, code: 'JOB_ID_REQUIRED', error: 'jobId is required' });
        return;
      }
      if (url.pathname === '/bridge/exec') {
        if (typeof body?.jobId === 'string' && body.jobId !== '') {
          send(200, {
            ok: true,
            async: true,
            jobId: body.jobId,
            execJobId: body.jobId,
            status: 'completed',
            taskStatus: 'completed',
            settled: true,
            exitCode: 0,
            failed: false,
            failureSummary: '',
            logPath: '.dsh/jobs/job-exec-1/exec.log',
            resultPath: '.dsh/jobs/job-exec-1/exec-result.json',
          });
          return;
        }
        if (body?.async === true) {
          send(200, {
            ok: true,
            async: true,
            jobId: 'job-exec-1',
            execJobId: 'job-exec-1',
            status: 'running',
            taskStatus: 'running',
            settled: false,
            logPath: '.dsh/jobs/job-exec-1/exec.log',
          });
          return;
        }
        const command = String(body?.command ?? '');
        if (command === 'exit-1') {
          send(200, { ok: false, code: 'EXEC_FAILED', exitCode: 1, commandFailed: true });
          return;
        }
        if (command === 'timeout') {
          send(200, { ok: false, code: 'EXEC_TIMEOUT', exitCode: null, timedOut: true });
          return;
        }
        if (command === 'http-400') {
          send(400, { ok: false, code: 'BAD_REQUEST', error: 'bad request' });
          return;
        }
        send(200, { ok: true, code: 'EXEC_OK', exitCode: 0, stdout: 'ok' });
        return;
      }
      send(404, { ok: false, code: 'NOT_FOUND', error: `mock bridge has no route ${url.pathname}` });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Boot the real client against the stand-in bridge and tear everything down.
 *
 * @param {(context: {client: any, calls: any[]}) => Promise<void>} fn
 * @param {Record<string, string>} [extraEnv]
 */
async function withDialogueClient(fn, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2c-dialogue-'));
  const bridge = await startDialogueMockBridge();
  const discoveryFile = path.join(dir, 'dsh-codex-client.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      clientId: 'codex',
      host: '127.0.0.1',
      port: bridge.port,
      readSecret: DIALOGUE_SECRETS.read,
      consultSecret: DIALOGUE_SECRETS.consult,
      execSecret: DIALOGUE_SECRETS.exec,
    }),
    'utf8',
  );

  const client = startClient({
    DSH_CODEX_CLIENT_FILE: discoveryFile,
    // 默认稀疏：外层环境若开着 verbose，会让「默认摘 turns」的断言失去意义。
    DSH_BRIDGE_VERBOSE_RESPONSE: '',
    ...extraEnv,
  });
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'p2c-dialogue-harness', version: '1.0.0' },
    });
    assert.ok(init.message.result, `initialize failed: ${JSON.stringify(init.message)}`);
    await fn({ client, calls: bridge.calls });
  } finally {
    await client.close();
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('dialogue tools are advertised: read library, exec sync, and a force-free sync schema', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const listed = await client.request('tools/list', {});
    const tools = listed.message.result.tools;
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
    assert.equal(libraryProps.verbose.default, false, 'verbose must default to false (sparse)');

    const syncProps = sync.inputSchema.properties;
    for (const key of ['providers', 'sinceMs', 'limit', 'concurrency', 'verbose']) {
      assert.ok(syncProps[key], `dsh_dialogue_sync.${key} must be advertised`);
    }
    assert.equal(syncProps.force, undefined, 'dsh_dialogue_sync must never expose force');
    assert.ok(!JSON.stringify(sync.inputSchema).includes('force'), 'the sync schema must not mention force at all');
  } finally {
    await client.close();
  }
});

test('dsh_dialogue_library routes list/search/status under the read secret only', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const listed = parseBridgeResult(await callTool(client, 'dsh_dialogue_library', {}));
    assert.equal(listed.status, 200);
    const listCall = calls.at(-1);
    assert.equal(listCall.method, 'POST');
    assert.equal(listCall.pathname, '/bridge/dialogue-library/list');
    assert.equal(listCall.body.currentWorkspace, ROOT);
    assert.equal(listCall.secret, DIALOGUE_SECRETS.read, 'list must use the read secret');
    assert.equal(listCall.body.action, undefined, 'action is a routing discriminator and must never be forwarded');

    const searched = parseBridgeResult(
      await callTool(client, 'dsh_dialogue_library', {
        action: 'search',
        query: 'bridge contract',
        providers: ['codex'],
        limit: 5,
      }),
    );
    assert.equal(searched.status, 200);
    const searchCall = calls.at(-1);
    assert.equal(searchCall.method, 'POST');
    assert.equal(searchCall.pathname, '/bridge/dialogue-library/search');
    assert.equal(searchCall.body.currentWorkspace, ROOT);
    assert.equal(searchCall.secret, DIALOGUE_SECRETS.read);
    assert.equal(searchCall.body.query, 'bridge contract');
    assert.deepEqual(searchCall.body.providers, ['codex']);
    assert.equal(searchCall.body.limit, 5);
    assert.equal(searchCall.body.action, undefined);

    const status = parseBridgeResult(
      await callTool(client, 'dsh_dialogue_library', {
        action: 'status',
        scope: 'all',
        currentWorkspace: '/tmp/ws',
        jobId: 'job-dialogue-sync-1',
        verbose: true,
      }),
    );
    assert.equal(status.status, 200);
    const statusCall = calls.at(-1);
    assert.equal(statusCall.method, 'GET');
    assert.equal(statusCall.pathname, '/bridge/dialogue-library/status');
    assert.equal(statusCall.secret, DIALOGUE_SECRETS.read);
    assert.deepEqual(statusCall.query, {
      scope: 'all',
      currentWorkspace: '/tmp/ws',
      jobId: 'job-dialogue-sync-1',
      verbose: 'true',
    });
    assert.equal(statusCall.body, null, 'a GET status call must never carry a body');
    // verbose:true 的回包保持全量（内部噪声字段仍在）。
    assert.equal(status.body.traceId, 'trace-status');
  });
});

test('dsh_dialogue_library rejects a search without a query before touching the bridge', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const before = calls.length;
    const rejected = await callTool(client, 'dsh_dialogue_library', { action: 'search' });
    assert.equal(rejected.isError, true, 'a query-less search must fail closed');
    assert.match(String(rejected.content[0].text), /QUERY_REQUIRED/);
    assert.equal(calls.length, before, 'a rejected search must not reach the bridge');
  });
});

test('dsh_dialogue_sync rides the exec secret, answers 202 + jobId and never forwards force', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const synced = parseBridgeResult(
      await callTool(client, 'dsh_dialogue_sync', {
        providers: ['codex'],
        limit: 10,
        concurrency: 2,
        force: true,
      }),
    );
    assert.equal(synced.status, 202, 'the sync contract is 202 Accepted');
    const syncCall = calls.at(-1);
    assert.equal(syncCall.method, 'POST');
    assert.equal(syncCall.pathname, '/bridge/dialogue-library/sync');
    assert.equal(syncCall.secret, DIALOGUE_SECRETS.exec, 'sync must use the exec secret');
    assert.equal(syncCall.body.force, undefined, 'force must never reach the bridge');
    assert.deepEqual(syncCall.body.providers, ['codex']);
    assert.equal(syncCall.body.limit, 10);
    assert.equal(syncCall.body.concurrency, 2);
    assert.equal(synced.body.jobId, 'job-dialogue-sync-1');
  });
});

test('list -> search -> dsh_quote_session keeps provider/sessionId/turn aligned and sparse by default', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const sparse = parseBridgeResult(await callTool(client, 'dsh_dialogue_library', {}));
    const entry = sparse.body.items[0];
    assert.equal(entry.provider, 'codex');
    assert.equal(entry.sessionId, 'codex-session-1');
    assert.equal(sparse.body.traceId, undefined, 'traceId is internal noise and must be dropped');
    assert.equal(sparse.body._timing, undefined, '_timing is internal noise and must be dropped');

    const verbose = parseBridgeResult(await callTool(client, 'dsh_dialogue_library', { verbose: true }));
    assert.equal(verbose.body.traceId, 'trace-library', 'verbose:true must return the full payload');
    assert.deepEqual(verbose.body._timing, { ms: 2 });

    const searched = parseBridgeResult(
      await callTool(client, 'dsh_dialogue_library', { action: 'search', query: 'fixture' }),
    );
    const hit = searched.body.hits[0];
    assert.ok(hit, 'the search must return at least one hit');

    // 零转换：命中项的字段名与值原样喂给 dsh_quote_session。
    const quoted = parseBridgeResult(
      await callTool(client, 'dsh_quote_session', {
        provider: hit.provider,
        sessionId: hit.sessionId,
        turn: hit.turn,
      }),
    );
    const quoteCall = calls.find((call) => call.pathname === '/bridge/quote');
    assert.ok(quoteCall, 'dsh_quote_session must reach /bridge/quote');
    assert.equal(quoteCall.body.provider, 'codex', 'provider must round-trip unchanged');
    assert.equal(quoteCall.body.sessionId, 'codex-session-1', 'sessionId must round-trip unchanged');
    assert.equal(quoteCall.body.turn, 3, 'turn must round-trip unchanged');
    assert.equal(quoted.body.provider, 'codex');
    assert.equal(quoted.body.sessionId, 'codex-session-1');
    assert.equal(quoted.body.turn, 3);
  });
});

/* ------------------------------------------------------------------ *
 * 9. dsh_quote_session dialogue：保留 text，默认摘掉 turns
 *
 * 硬约束：`HTTP <status>\n<JSON>` 这个信封完全不变——所以下面的断言全部
 * 复用**未修改**的 `parseBridgeResult()`，它一通过就说明契约没被破坏。
 * ------------------------------------------------------------------ */

test('dialogue quote keeps text, drops turns, and keeps the HTTP <status>\\n<JSON> envelope', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const quoted = await callTool(client, 'dsh_quote_session', {
      provider: 'codex',
      sessionId: 'codex-session-1',
      turn: 3,
    });

    // 原解析器零改动通过：状态行 + 单行 JSON body。
    const { status, body, text } = parseBridgeResult(quoted);
    assert.equal(status, 200);
    assert.match(text, /^HTTP 200\n\{/, 'the envelope must stay HTTP <status>\\n<JSON>');
    assert.ok(body, 'the body after the newline must be parseable JSON');

    const quoteCall = calls.find((call) => call.pathname === '/bridge/quote');
    assert.ok(quoteCall, 'dsh_quote_session must reach /bridge/quote');
    assert.equal(quoteCall.body.view, undefined, 'view is never invented client-side');

    // 正文保留，逐字原样。
    assert.equal(body.text, CODEX_DIALOGUE_TEXT, 'the dialogue text must survive intact');
    assert.equal(body.view, 'dialogue');
    assert.equal(body.provider, 'codex');
    assert.equal(body.sessionId, 'codex-session-1');
    assert.equal(body.turn, 3);

    // turns 默认被摘掉，续读元信息保留。
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'turns'), false, 'turns must be dropped by default');
    assert.equal(body.nextLine, 29);
    assert.equal(body.nextTurn, 5);
    assert.equal(body.dialoguePath, '.dsh/dialogue/codex/codex-session-1.md');
    assert.equal(body.traceId, undefined, 'sparse compaction still drops internal noise');
  });
});

test('verbose: true restores the turns array on the same envelope', async () => {
  await withDialogueClient(async ({ client }) => {
    const quoted = await callTool(client, 'dsh_quote_session', {
      provider: 'codex',
      sessionId: 'codex-session-1',
      turn: 3,
      verbose: true,
    });

    const { status, body, text } = parseBridgeResult(quoted);
    assert.equal(status, 200);
    assert.match(text, /^HTTP 200\n\{/);
    assert.equal(body.turns.length, 4, 'verbose:true must restore the turns array');
    assert.equal(body.turns[0].turn, 1);
    assert.equal(body.text, CODEX_DIALOGUE_TEXT, 'verbose must still carry the text');
  });
});

test('DSH_BRIDGE_VERBOSE_RESPONSE=1 also restores turns without touching the envelope', async () => {
  await withDialogueClient(
    async ({ client }) => {
      const quoted = await callTool(client, 'dsh_quote_session', {
        provider: 'codex',
        sessionId: 'codex-session-1',
        turn: 3,
      });

      const { status, body, text } = parseBridgeResult(quoted);
      assert.equal(status, 200);
      assert.match(text, /^HTTP 200\n\{/);
      assert.equal(body.turns.length, 4, 'the env switch must restore turns');
      assert.equal(body.text, CODEX_DIALOGUE_TEXT);
    },
    { DSH_BRIDGE_VERBOSE_RESPONSE: '1' },
  );
});

/* ------------------------------------------------------------------ *
 * 10. Chunk 1 / codex-mcp-schema: wait / create_session / exec isError
 * ------------------------------------------------------------------ */

test('dsh_wait advertises the turn_end-first schema and waitOptions normalizes timeoutSec/returnWhen', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const listed = await client.request('tools/list', {});
    const wait = listed.message.result.tools.find((entry) => entry.name === 'dsh_wait');
    assert.ok(wait, 'dsh_wait must be advertised');
    assert.equal(wait.title, 'Wait for DSH turn end or inbox activity');
    assert.match(wait.description, /turn_end/);
    assert.match(wait.description, /dsh_context/);
    assert.match(wait.description, /tri_status/);
    assert.match(wait.description, /all_or_urgent/);
    assert.match(wait.description, /\/bridge\/wait-batch/);

    const props = wait.inputSchema.properties || {};
    for (const key of ['timeoutSec', 'stallTimeoutSec', 'returnWhen', 'messagesMode', 'waitId', 'mode', 'verbose']) {
      assert.ok(props[key], `dsh_wait.${key} must be advertised`);
    }
    assert.equal(props.timeoutSec.type, 'number');
    assert.deepEqual(props.returnWhen.enum, ['all', 'any', 'all_or_urgent']);
    assert.deepEqual(props.messagesMode.enum, ['final_only', 'all']);
    assert.deepEqual(props.waitMode.enum, ['legacy', 'turn_end']);
    assert.equal(
      props.waitMode.description,
      'turn_end (default) | legacy: while the turn runs, only a frozen stream counts as stalled.',
    );
  } finally {
    await client.close();
  }

  // timeoutSec wins over timeoutMs and both normalized units are written.
  const preferred = waitOptions({ timeoutSec: 30, timeoutMs: 999_999 });
  assert.equal(preferred.payload.timeoutMs, 30_000);
  assert.equal(preferred.payload.timeoutSec, 30);
  assert.equal(preferred.payload.stallTimeoutMs, 90_000);
  assert.equal(preferred.httpMs, 45_000);

  // timeoutSec is capped at 270s just like timeoutMs.
  const capped = waitOptions({ timeoutSec: 999 });
  assert.equal(capped.payload.timeoutMs, 270_000);
  assert.equal(capped.payload.timeoutSec, 270);
  assert.equal(capped.httpMs, 285_000);

  // timeoutMs still works alone and mirrors timeoutSec.
  const fallbackMs = waitOptions({ timeoutMs: 240_000 });
  assert.equal(fallbackMs.payload.timeoutMs, 240_000);
  assert.equal(fallbackMs.payload.timeoutSec, 240);

  // stallTimeoutSec maps to stallTimeoutMs only when stallTimeoutMs is absent.
  assert.equal(waitOptions({ timeoutSec: 60, stallTimeoutSec: 12 }).payload.stallTimeoutMs, 12_000);
  assert.equal(
    waitOptions({ timeoutSec: 60, stallTimeoutSec: 12, stallTimeoutMs: 34_000 }).payload.stallTimeoutMs,
    34_000,
  );

  // returnWhen: trimmed non-empty strings survive; empty/non-string are dropped.
  assert.equal(waitOptions({ timeoutSec: 60, returnWhen: '  all_or_urgent  ' }).payload.returnWhen, 'all_or_urgent');
  for (const returnWhen of ['   ', '', 7, null]) {
    const { payload } = waitOptions({ timeoutSec: 60, returnWhen });
    assert.equal(
      Object.prototype.hasOwnProperty.call(payload, 'returnWhen'),
      false,
      `returnWhen=${JSON.stringify(returnWhen)} must be dropped so the server default applies`,
    );
  }
});

test('dsh_create_session advertises cwd/waitTimeoutSec/requestId/waitId with no required workspaceRoot', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const listed = await client.request('tools/list', {});
    const tool = listed.message.result.tools.find((entry) => entry.name === 'dsh_create_session');
    assert.ok(tool, 'dsh_create_session must be advertised');

    const props = tool.inputSchema.properties || {};
    for (const key of [
      'cwd',
      'workspaceRoot',
      'sessionId',
      'threadOrConvId',
      'requestId',
      'waitTimeoutSec',
      'waitId',
      'title',
      'preset',
      'prompt',
      'verbose',
    ]) {
      assert.ok(props[key], `dsh_create_session.${key} must be advertised`);
    }
    assert.equal(props.cwd.type, 'string');
    assert.equal(props.workspaceRoot.type, 'string');
    assert.equal(props.waitTimeoutSec.type, 'number');
    assert.equal(props.requestId.type, 'string');
    assert.equal(props.waitId.type, 'string');

    const required = tool.inputSchema.required;
    assert.equal(
      Array.isArray(required) && required.includes('workspaceRoot'),
      false,
      'workspaceRoot must not be required: cwd and workspaceRoot are an optional pair',
    );
  } finally {
    await client.close();
  }
});

test('dsh_exec: completed non-zero exit is not a tool error; timeout and HTTP 4xx still are', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const failed = await callTool(client, 'dsh_exec', { command: 'exit-1' });
    assert.equal(
      failed.isError,
      false,
      'HTTP 200 EXEC_FAILED with a numeric exitCode is a completed tool call, not an MCP tool error',
    );
    const text = String(failed.content[0].text);
    assert.equal(text.split(String.fromCharCode(10))[0], 'HTTP 200');
    assert.match(text, /"exitCode":1/);
    const execCall = calls.find((call) => call.pathname === '/bridge/exec');
    assert.ok(execCall, 'dsh_exec must reach /bridge/exec');
    assert.equal(execCall.secret, DIALOGUE_SECRETS.exec);

    const timedOut = await callTool(client, 'dsh_exec', { command: 'timeout' });
    assert.equal(timedOut.isError, true, 'EXEC_TIMEOUT must stay a tool error');

    const badRequest = await callTool(client, 'dsh_exec', { command: 'http-400' });
    assert.equal(badRequest.isError, true, 'HTTP 400 must stay a tool error');
  });
});

test('dsh_exec advertises async / jobId / waitTimeoutMs and the batched-approval hint', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const listed = await client.request('tools/list', {});
    const tool = listed.message.result.tools.find((entry) => entry.name === 'dsh_exec');
    assert.ok(tool, 'dsh_exec must be advertised');
    const props = tool.inputSchema.properties || {};
    assert.equal(props.async.type, 'boolean');
    assert.equal(props.jobId.type, 'string');
    assert.equal(props.waitTimeoutMs.type, 'number');
    for (const field of ['async', 'jobId', 'waitTimeoutMs']) {
      assert.match(String(props[field].description || ''), /\S/, `dsh_exec.${field} needs a description`);
    }
    assert.match(tool.description, /async/);
    assert.match(tool.description, /jobId/);
    assert.match(tool.description, /git diff --stat/);
    assert.match(tool.description, /single approval/i);
    assert.match(tool.description, /logPath/);
  } finally {
    await client.close();
  }
});

test('dsh_exec async submit and jobId claim forward async/jobId/waitTimeoutMs and keep logPath', async () => {
  await withDialogueClient(async ({ client, calls }) => {
    const submitted = parseBridgeResult(
      await callTool(client, 'dsh_exec', { command: 'build', async: true, timeoutSec: 300 }),
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.async, true);
    assert.equal(submitted.body.jobId, 'job-exec-1');
    assert.equal(submitted.body.status, 'running');
    const submitCall = calls.at(-1);
    assert.equal(submitCall.pathname, '/bridge/exec');
    assert.equal(submitCall.secret, DIALOGUE_SECRETS.exec, 'async submit stays exec-scope');
    assert.equal(submitCall.body.async, true);
    assert.equal(submitCall.body.jobId, undefined);

    const claimed = parseBridgeResult(
      await callTool(client, 'dsh_exec', { jobId: 'job-exec-1', waitTimeoutMs: 1500 }),
    );
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.settled, true);
    assert.equal(claimed.body.exitCode, 0);
    assert.equal(claimed.body.logPath, '.dsh/jobs/job-exec-1/exec.log');
    assert.equal(claimed.body.failureSummary, '');
    const claimCall = calls.at(-1);
    assert.equal(claimCall.pathname, '/v1/exec/status');
    assert.equal(claimCall.secret, DIALOGUE_SECRETS.read);
    assert.equal(claimCall.body.jobId, 'job-exec-1');
    assert.equal(claimCall.body.waitTimeoutMs, 1500);
  });
});

test('dsh_exec async job through the real bridge returns execJobId and claims exitCode + logPath', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    const submitted = parseBridgeResult(
      await callTool(client, 'dsh_exec', {
        command: process.execPath,
        args: ['-e', "process.stdout.write('async-exec-ok')"],
        cwd: h.workspace,
        async: true,
      }),
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.ok, true);
    assert.equal(submitted.body.async, true);
    assert.equal(typeof submitted.body.jobId, 'string');
    assert.ok(submitted.body.jobId.length > 0);
    assert.equal(submitted.body.execJobId, submitted.body.jobId);
    assert.ok(typeof submitted.body.logPath === 'string' && submitted.body.logPath !== '');
    assert.equal(
      submitted.body.logPath.startsWith(path.resolve(path.join(h.sandbox, 'jobs'))),
      true,
      'logPath lives under the bridge jobsRoot',
    );

    const claimed = parseBridgeResult(
      await callTool(client, 'dsh_exec', { jobId: submitted.body.jobId, waitTimeoutMs: 15_000 }),
    );
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.settled, true);
    assert.equal(claimed.body.status, 'completed');
    assert.equal(claimed.body.exitCode, 0);
    assert.equal(claimed.body.logPath, submitted.body.logPath);
    assert.equal(claimed.body.stdout, undefined, 'default claim must not echo full stdout');
    const logText = fs.readFileSync(claimed.body.logPath, 'utf8');
    assert.match(logText, /async-exec-ok/);
  } finally {
    await client.close();
  }
});

test('agy_consult / agy_review default to async: true, route pure jobId lookups to status, and honour env opt-out', async () => {
  const h = await harness();
  const client = startClient({ DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile });

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });

    const submitted = parseBridgeResult(
      await callTool(client, 'agy_consult', { prompt: 'default async consult', cwd: h.workspace }),
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.ok, true);
    assert.equal(submitted.body.async, true);
    assert.match(String(submitted.body.jobId || ''), /^agj_/);
    assert.match(String(submitted.body.requestId || ''), /^ags_/);

    const waited = parseBridgeResult(
      await callTool(client, 'agy_wait', { jobId: submitted.body.jobId, timeoutSec: 15, verbose: true }),
    );
    assert.equal(waited.status, 200);
    assert.equal(waited.body.settled, true);
    assert.equal(waited.body.status, 'completed');
    assert.equal(waited.body.requestedWaitMs, 15_000, 'timeoutSec must reach the bridge as milliseconds');

    const callsBeforeLookup = h.calls.length;
    const statusViaConsult = parseBridgeResult(
      await callTool(client, 'agy_consult', { jobId: submitted.body.jobId }),
    );
    assert.equal(statusViaConsult.status, 200);
    assert.equal(statusViaConsult.body.ok, true);
    assert.equal(statusViaConsult.body.jobId, submitted.body.jobId);
    assert.equal(statusViaConsult.body.settled, true);

    const statusViaAsyncConsult = parseBridgeResult(
      await callTool(client, 'agy_consult', { async: true, jobId: submitted.body.jobId }),
    );
    assert.equal(statusViaAsyncConsult.status, 200);
    assert.equal(statusViaAsyncConsult.body.ok, true);
    assert.equal(statusViaAsyncConsult.body.jobId, submitted.body.jobId);
    assert.equal(h.calls.length, callsBeforeLookup, 'pure jobId lookups must never trigger a new driver turn');
  } finally {
    await client.close();
  }

  const syncClient = startClient({
    DSH_CODEX_CLIENT_FILE: h.codexDiscoveryFile,
    DSH_BRIDGE_CODEX_AGY_ASYNC_DEFAULT: 'off',
  });
  try {
    await syncClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const syncRes = parseBridgeResult(
      await callTool(syncClient, 'agy_consult', { prompt: 'env opt-out sync consult' }),
    );
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.ok, true);
    assert.equal(syncRes.body.text, 'agy consulted');
  } finally {
    await syncClient.close();
  }
});

test('CodexDriver.consult forwards heartbeat progress events to caller onProgress', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-driver-progress-'));
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  const forwardedEvents = [];
  const driver = new CodexDriver({
    allowedWorkspaces: [wsDir],
    transportMode: 'exec',
    probeFn: () => ({ available: true, provider: 'codex', binPath: '/fake/codex', version: 'test' }),
    heartbeatIntervalMs: 15,
    spawnFn: () => {
      const child = new EventEmitter();
      child.pid = 54321;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { on() {}, write() { return true; }, end() {} };
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: 'thr_hb' })}\n`);
      });
      setTimeout(() => {
        child.stdout.emit(
          'data',
          `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } })}\n`,
        );
        child.stdout.emit(
          'data',
          `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } })}\n`,
        );
        child.emit('close', 0, null);
      }, 50);
      return child;
    },
  });

  try {
    const res = await driver.consult({
      prompt: 'verify progress forwarding',
      cwd: wsDir,
      onProgress: (ev) => forwardedEvents.push(ev),
    });
    assert.equal(res.ok, true);
    assert.ok(forwardedEvents.length >= 1, 'caller onProgress must receive heartbeat events');
    assert.ok(
      forwardedEvents.some((ev) => ev && Number(ev.eventCount) >= 1),
      'forwarded heartbeat must carry eventCount >= 1 for JobRuntime touchActivity',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 9. Client-side auto-continue loops (shared original absolute deadline)
 * ------------------------------------------------------------------ */

/**
 * Boot the real stdio client against a scripted bridge that records every call.
 *
 * @param {(call: {method: string, pathname: string, body: any, index: number}) => any} handler
 * @param {(ctx: {client: any, calls: any[]}) => Promise<void>} fn
 * @param {Record<string, string>} [extraEnv]
 */
async function withScriptedBridgeClient(handler, fn, extraEnv = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const entry = {
        method: req.method,
        pathname: url.pathname,
        secret: req.headers['x-bridge-secret'],
        body,
      };
      calls.push(entry);

      let scripted;
      try {
        scripted = await handler({ ...entry, index: calls.length });
      } catch {
        scripted = { status: 500, body: { ok: false, code: 'MOCK_BRIDGE_ERROR' } };
      }
      const status =
        scripted && Number.isFinite(Number(scripted.status)) ? Number(scripted.status) : 200;
      const payload = scripted && scripted.body !== undefined ? scripted.body : scripted;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? {}));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2c-continue-'));
  const discoveryFile = path.join(dir, 'dsh-codex-client.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      clientId: 'codex',
      host: '127.0.0.1',
      port: server.address().port,
      readSecret: DIALOGUE_SECRETS.read,
      consultSecret: DIALOGUE_SECRETS.consult,
      execSecret: DIALOGUE_SECRETS.exec,
    }),
    'utf8',
  );

  const client = startClient({
    DSH_CODEX_CLIENT_FILE: discoveryFile,
    DSH_BRIDGE_VERBOSE_RESPONSE: '',
    DSH_BRIDGE_CLIENT_AUTO_CONTINUE: 'on',
    DSH_BRIDGE_CODEX_AUTO_CONTINUE: 'on',
    ...extraEnv,
  });
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
    });
    assert.ok(init.message.result, `initialize failed: ${JSON.stringify(init.message)}`);
    await fn({ client, calls });
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('agy_wait auto-continues within the original deadline and stops on completion', async () => {
  let waitCalls = 0;
  await withScriptedBridgeClient(
    ({ pathname }) => {
      if (pathname !== '/bridge/peer/agy/wait') {
        return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
      }
      waitCalls += 1;
      if (waitCalls < 3) {
        return {
          status: 200,
          body: {
            ok: true,
            provider: 'agy',
            jobId: 'agj_auto_1',
            status: 'running',
            settled: false,
            taskStatus: 'running',
            waitStatus: 'timeout',
            isNormalTimeout: true,
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          provider: 'agy',
          jobId: 'agj_auto_1',
          status: 'completed',
          settled: true,
          taskStatus: 'completed',
          waitStatus: 'completed',
          result: { text: 'merged-final' },
        },
      };
    },
    async ({ client, calls }) => {
      const result = parseBridgeResult(
        await callTool(client, 'agy_wait', { jobId: 'agj_auto_1', timeoutMs: 2000, verbose: true }),
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      assert.equal(result.body.jobId, 'agj_auto_1');
      assert.equal(result.body.waitStatus, 'completed');
      assert.equal(result.body.taskStatus, 'completed');
      assert.deepEqual(result.body.result, { text: 'merged-final' });

      const waits = calls.filter((call) => call.pathname === '/bridge/peer/agy/wait');
      assert.equal(waits.length, 3, 'two continuation rounds plus the terminal round');
      for (const call of waits) {
        assert.equal(call.body.jobId, 'agj_auto_1', 'every round must reuse the same jobId');
        assert.ok(call.body.timeoutMs > 0 && call.body.timeoutMs <= 2000);
      }
      assert.ok(
        waits[1].body.timeoutMs < waits[0].body.timeoutMs,
        'continuation must be sliced from the remaining budget, never refresh the deadline',
      );
    },
  );
});

test('agy_wait stops at the original deadline and returns timeout', async () => {
  await withScriptedBridgeClient(
    ({ pathname }) => {
      if (pathname !== '/bridge/peer/agy/wait') {
        return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          provider: 'agy',
          jobId: 'agj_deadline_1',
          status: 'running',
          settled: false,
          taskStatus: 'running',
          waitStatus: 'timeout',
          isNormalTimeout: true,
        },
      };
    },
    async ({ client, calls }) => {
      const result = parseBridgeResult(
        await callTool(client, 'agy_wait', {
          jobId: 'agj_deadline_1',
          timeoutMs: 400,
          verbose: true,
        }),
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      assert.equal(result.body.waitStatus, 'timeout');
      assert.equal(result.body.taskStatus, 'running');

      const waits = calls.filter((call) => call.pathname === '/bridge/peer/agy/wait');
      assert.ok(waits.length >= 2, 'must continue more than once while inside the original deadline');
      for (const call of waits) {
        assert.equal(call.body.jobId, 'agj_deadline_1');
        assert.ok(
          call.body.timeoutMs > 0 && call.body.timeoutMs <= 400,
          'each segment timeout must stay within the original deadline',
        );
      }
    },
  );
});

test('agy_wait auto-continue is disabled by DSH_BRIDGE_CODEX_AUTO_CONTINUE=off', async () => {
  await withScriptedBridgeClient(
    ({ pathname }) => {
      if (pathname !== '/bridge/peer/agy/wait') {
        return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          provider: 'agy',
          jobId: 'agj_off_1',
          status: 'running',
          settled: false,
          taskStatus: 'running',
          waitStatus: 'timeout',
        },
      };
    },
    async ({ client, calls }) => {
      const result = parseBridgeResult(
        await callTool(client, 'agy_wait', { jobId: 'agj_off_1', timeoutMs: 2000, verbose: true }),
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.waitStatus, 'timeout');
      assert.equal(
        calls.filter((call) => call.pathname === '/bridge/peer/agy/wait').length,
        1,
        'env opt-out must fall back to a single wait segment',
      );
    },
    { DSH_BRIDGE_CODEX_AUTO_CONTINUE: 'off' },
  );
});

test('dsh_create_session continues by waiting on the created session and never recreates it', async () => {
  let waitCalls = 0;
  await withScriptedBridgeClient(
    ({ pathname }) => {
      if (pathname === '/bridge/session/create') {
        return {
          status: 200,
          body: {
            ok: true,
            sessionId: 'sess-auto-1',
            promptSent: true,
            waitCompleted: false,
            waitId: 'w-create-1',
            receiptStatus: 'still_running_budget',
            waitStatus: 'timeout',
            taskStatus: 'running',
            nextSeq: 0,
            waitResult: {
              ok: true,
              sessionId: 'sess-auto-1',
              running: true,
              status: 'still_running',
              replyReceived: false,
              waitStatus: 'timeout',
              taskStatus: 'running',
              messages: [],
              nextSeq: 0,
            },
          },
        };
      }
      if (pathname === '/bridge/wait') {
        waitCalls += 1;
        if (waitCalls === 1) {
          return {
            status: 200,
            body: {
              ok: true,
              sessionId: 'sess-auto-1',
              running: true,
              status: 'still_running',
              replyReceived: false,
              waitStatus: 'timeout',
              taskStatus: 'running',
              receiptStatus: 'still_running_budget',
              targetCursors: [{ sessionId: 'sess-auto-1', nextSeq: 4 }],
              messages: [{ seq: 4, text: 'partial' }],
            },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            sessionId: 'sess-auto-1',
            running: false,
            status: 'completed',
            replyReceived: true,
            waitStatus: 'completed',
            taskStatus: 'completed',
            receiptStatus: 'completed',
            waitCompleted: true,
            targetCursors: [{ sessionId: 'sess-auto-1', nextSeq: 7 }],
            nextSeq: 7,
            messages: [{ seq: 7, text: 'final' }],
          },
        };
      }
      return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
    },
    async ({ client, calls }) => {
      const result = parseBridgeResult(
        await callTool(client, 'dsh_create_session', {
          prompt: 'continue me',
          waitTimeoutSec: 2,
          verbose: true,
        }),
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      assert.equal(result.body.sessionId, 'sess-auto-1');
      assert.equal(result.body.waitStatus, 'completed');
      assert.equal(result.body.waitCompleted, true);

      const creates = calls.filter((call) => call.pathname === '/bridge/session/create');
      const waits = calls.filter((call) => call.pathname === '/bridge/wait');
      assert.equal(creates.length, 1, 'the create route must be called exactly once');
      assert.equal(waits.length, 2, 'continuation must go through /bridge/wait');
      assert.equal(waits[0].body.sessionId, 'sess-auto-1');
      assert.equal(waits[0].body.sinceSeq, 0);
      assert.equal(waits[1].body.sessionId, 'sess-auto-1');
      assert.equal(waits[1].body.sinceSeq, 4, 'next wait uses the delivered cursor');
      for (const wait of waits) {
        assert.equal(wait.body.waitTimeoutSec, undefined, 'must not replay create-session args');
        assert.equal(wait.body.prompt, undefined, 'must not replay create-session args');
        assert.equal(wait.body.requestId, undefined, 'must not replay create-session args');
        assert.ok(wait.body.timeoutMs > 0 && wait.body.timeoutMs <= 2000);
        assert.ok(wait.body.timeoutSec > 0 && wait.body.timeoutSec <= 2);
      }

      const messages = Array.isArray(result.body.messages) ? result.body.messages : [];
      assert.deepEqual(
        messages.map((message) => message.seq).sort((left, right) => left - right),
        [4, 7],
        'messages from every wait round must be merged',
      );
    },
  );
});

test('dsh_create_session stops at the original deadline without re-calling create', async () => {
  await withScriptedBridgeClient(
    ({ pathname }) => {
      if (pathname === '/bridge/session/create') {
        return {
          status: 200,
          body: {
            ok: true,
            sessionId: 'sess-deadline-1',
            waitCompleted: false,
            receiptStatus: 'still_running_budget',
            waitStatus: 'timeout',
            taskStatus: 'running',
            nextSeq: 0,
            waitResult: {
              ok: true,
              sessionId: 'sess-deadline-1',
              running: true,
              status: 'still_running',
              messages: [],
            },
          },
        };
      }
      if (pathname === '/bridge/wait') {
        return {
          status: 200,
          body: {
            ok: true,
            sessionId: 'sess-deadline-1',
            running: true,
            status: 'still_running',
            waitStatus: 'timeout',
            taskStatus: 'running',
            receiptStatus: 'still_running_budget',
            waitCompleted: false,
            targetCursors: [{ sessionId: 'sess-deadline-1', nextSeq: 0 }],
          },
        };
      }
      return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
    },
    async ({ client, calls }) => {
      const result = parseBridgeResult(
        await callTool(client, 'dsh_create_session', {
          prompt: 'deadline test',
          waitTimeoutSec: 0.4,
          verbose: true,
        }),
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      assert.equal(result.body.sessionId, 'sess-deadline-1');
      assert.equal(result.body.waitStatus, 'timeout');
      assert.notEqual(result.body.waitCompleted, true);

      const creates = calls.filter((call) => call.pathname === '/bridge/session/create');
      const waits = calls.filter((call) => call.pathname === '/bridge/wait');
      assert.equal(creates.length, 1, 'deadline continuation must never recreate the session');
      assert.ok(waits.length >= 2, 'must poll /bridge/wait more than once within the budget');
      for (const wait of waits) {
        assert.equal(wait.body.sessionId, 'sess-deadline-1');
        assert.ok(wait.body.timeoutMs > 0 && wait.body.timeoutMs <= 400);
      }
    },
  );
});
