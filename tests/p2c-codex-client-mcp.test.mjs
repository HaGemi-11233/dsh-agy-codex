/**
 * P2-C: thin Codex MCP client for the unified DSH x AGY x Codex bridge.
 *
 * Exercises the real stdio process against a real in-memory bridge server:
 *   1. initialize + tools/list advertise the full 14-tool catalogue, over both
 *      NDJSON and Content-Length framing.
 *   2. tri_status authenticates with the read secret and reports clientId=codex.
 *   3. Zero-hop agy_consult round-trips; hopDepth=1 is refused server-side with
 *      403 RECURSIVE_CONSULT_DENIED before the driver is reached.
 *   4. A tampered consultSecret (read key) is refused with 403 INSUFFICIENT_SCOPE;
 *      a missing discovery file fails closed without leaking secrets.
 *   5. .mcp.json keeps default_tools_approval_mode=approve and the four exec
 *      tools explicitly at prompt; marketplace.json points at ./clients/codex-plugin.
 *   6. The client ships no hardcoded local absolute paths, no dsh-plugin imports,
 *      and only Node.js built-in modules.
 *
 * The bridge binds port 0 under os.tmpdir(); nothing touches the real ~/.dsh.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { isWaitRoute, resolveWaitTimeoutMs, waitOptions } from '../clients/codex-plugin/bin/lib/wait-timeout.mjs';
import { resolveWaitTimeoutMs as agyResolveWaitTimeoutMs } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_DIR = path.join(ROOT, 'clients', 'codex-plugin');
const CLIENT_BIN = path.join(CLIENT_DIR, 'bin', 'tri-codex-mcp.mjs');
const PLUGIN_ROOT = path.join(ROOT, 'dsh-plugin');

const REQUEST_TIMEOUT_MS = 30_000;

const EXEC_TOOLS = ['dsh_exec', 'dsh_create_session', 'dsh_send_message', 'dsh_cancel_turn'];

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
  'dsh_exec',
  'dsh_notify',
  'dsh_quote_session',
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
    allowedWorkspaces: [workspace],
    agyDriver: recordingDriver('agy', calls),
    codexDriver: recordingDriver('codex', []),
  });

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
    env: { ...process.env, ...extraEnv },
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
 * 1. Handshake: 14 tools, both framings
 * ------------------------------------------------------------------ */

test('initialize and tools/list advertise all 14 tools over both framings', async () => {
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
    assert.equal(names.length, 17, `expected 17 tools, got ${names.length}: ${names.join(', ')}`);
    assert.deepEqual(names, [...EXPECTED_TOOLS].sort());

    for (const tool of listed.message.result.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.inputSchema.type, 'object');
    }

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

    const ok = parseBridgeResult(await callTool(client, 'agy_consult', { prompt: 'p2c zero-hop consult' }));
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

    const reviewed = parseBridgeResult(await callTool(client, 'agy_review', { diffText: 'diff --git a/x b/x' }));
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

  assert.equal(entry.default_tools_approval_mode, 'approve');
  assert.equal(entry.command, 'node');
  assert.deepEqual(entry.args, ['./bin/tri-codex-mcp.mjs']);
  assert.ok(Array.isArray(entry.env_vars) && entry.env_vars.includes('DSH_CODEX_CLIENT_FILE'));
  assert.ok(entry.env_vars.includes('DSH_BRIDGE_DSH_HOME'));

  assert.deepEqual(Object.keys(entry.tools).sort(), [...EXEC_TOOLS].sort());
  for (const toolName of EXEC_TOOLS) {
    assert.equal(entry.tools[toolName].approval_mode, 'prompt', `${toolName} must prompt on every call`);
  }

  const plugin = readJson(path.join(CLIENT_DIR, '.codex-plugin', 'plugin.json'));
  assert.equal(plugin.name, 'dsh-agy-codex');
  assert.equal(plugin.version, '0.4.0');
  assert.equal(plugin.mcpServers, './.mcp.json');
  assert.equal(plugin.skills, './skills/');

  const marketplace = readJson(path.join(ROOT, '.agents', 'plugins', 'marketplace.json'));
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, 'dsh-agy-codex');
  assert.equal(marketplace.plugins[0].source.source, 'local');
  assert.equal(marketplace.plugins[0].source.path, './clients/codex-plugin');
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
