/**
 * Wave P2-B: stdio MCP hot-restart self-healing (AGY + Codex clients).
 *
 * Uses real loopback HTTP mock bridges and temporary discovery files only:
 * never reads or writes the real ~/.dsh directory.
 */

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  callBridge,
  getBridgeClientState,
  readClientDiscovery,
  resetBridgeClientStateForTests,
} from '../clients/agy-plugin/bin/lib/bridge-client.mjs';
import {
  callTool as callCodexTool,
  getBridgeHotRestartState,
  resetBridgeHotRestartState,
} from '../clients/codex-plugin/bin/tri-codex-mcp.mjs';

const sandboxes = [];
const originalEnv = {
  DSH_CODEX_CLIENT_FILE: process.env.DSH_CODEX_CLIENT_FILE,
  DSH_BRIDGE_DSH_HOME: process.env.DSH_BRIDGE_DSH_HOME,
};

function makeSandbox(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

function writeDiscoveryAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const text = JSON.stringify(data);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    fs.writeFileSync(file, text, 'utf8');
  }
}

function agyDiscovery(port, bootId, prefix) {
  return {
    version: 1,
    clientId: 'agy',
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    bootId,
    readSecret: `${prefix}-read`,
    consultSecret: `${prefix}-consult`,
    execSecret: `${prefix}-exec`,
  };
}

function codexDiscovery(port, bootId, prefix) {
  return {
    version: 1,
    clientId: 'codex',
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    bootId,
    readSecret: `${prefix}-read`,
    consultSecret: `${prefix}-consult`,
    execSecret: `${prefix}-exec`,
  };
}

/**
 * Real loopback mock bridge.
 * @param {{
 *   bootId: string,
 *   prefix: string,
 *   handlers?: Record<string, (ctx: any) => void>,
 * }} options
 */
async function startMockBridge({ bootId, prefix, handlers = {} }) {
  const sockets = new Set();
  const hits = [];
  const state = { force401: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch {
        body = null;
      }
      const hit = {
        method: req.method,
        pathname: url.pathname,
        headers: req.headers,
        body,
      };
      hits.push(hit);

      const custom = handlers[url.pathname];
      if (custom) {
        custom({ req, res, body, hit, state });
        return;
      }
      if (state.force401) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'stale credentials' }));
        return;
      }
      const expected =
        url.pathname.startsWith('/bridge/peer/')
          ? 'consult'
          : url.pathname.startsWith('/bridge/exec') || url.pathname.startsWith('/bridge/session/')
            ? 'exec'
            : 'read';
      const expectedSecret = `${prefix}-${expected}`;
      const authorization = req.headers.authorization || '';
      const supplied =
        authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : req.headers['x-bridge-secret'];
      if (supplied !== expectedSecret) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'stale credentials' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bootId, pathname: url.pathname, method: req.method }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    state,
    hits,
    count(pathname) {
      return hits.filter((hit) => hit.pathname === pathname).length;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test.beforeEach(() => {
  resetBridgeClientStateForTests();
  resetBridgeHotRestartState();
  delete process.env.DSH_CODEX_CLIENT_FILE;
  delete process.env.DSH_BRIDGE_DSH_HOME;
});

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of sandboxes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

test('AGY client: ECONNREFUSED triggers rediscovery, bootId switch, and safe read retry', async () => {
  const dir = makeSandbox('p2b-agy-refused-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2b-agy' };
  const serverA = await startMockBridge({ bootId: 'boot-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'boot-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, agyDiscovery(serverA.port, 'boot-A', 'A'));
    const first = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(first.ok, true);
    assert.equal(first.bootId, 'boot-A');
    assert.equal(serverA.count('/bridge/status'), 1);
    assert.equal(getBridgeClientState(env).bootId, 'boot-A');

    await serverA.close();
    writeDiscoveryAtomic(file, agyDiscovery(serverB.port, 'boot-B', 'B'));

    const second = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(second.ok, true);
    assert.equal(second.bootId, 'boot-B');
    assert.equal(serverB.count('/bridge/status'), 1);
    assert.equal(second.reconnected, true);
    assert.equal(second.previousBootId, 'boot-A');
    assert.equal(second.currentBootId, 'boot-B');
    const state = getBridgeClientState(env);
    assert.equal(state.bootId, 'boot-B');
    assert.equal(state.lastReconnect.previousBootId, 'boot-A');
    assert.equal(state.lastReconnect.currentBootId, 'boot-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('AGY client: HTTP 401 on stale credentials re-reads discovery and retries read once', async () => {
  const dir = makeSandbox('p2b-agy-401-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2b-agy' };
  const serverA = await startMockBridge({ bootId: 'boot-401-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'boot-401-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, agyDiscovery(serverA.port, 'boot-401-A', 'A'));
    const first = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(first.ok, true);

    serverA.state.force401 = true;
    writeDiscoveryAtomic(file, agyDiscovery(serverB.port, 'boot-401-B', 'B'));

    const second = await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    assert.equal(second.ok, true);
    assert.equal(second.bootId, 'boot-401-B');
    assert.equal(serverA.count('/bridge/status'), 2);
    assert.equal(serverB.count('/bridge/status'), 1);
    assert.equal(second.reconnected, true);
    assert.equal(second.previousBootId, 'boot-401-A');
    assert.equal(second.currentBootId, 'boot-401-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('AGY client: requestId write retries safely once and duplicate requestId is deduped', async () => {
  const dir = makeSandbox('p2b-agy-rid-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2b-agy' };
  const serverA = await startMockBridge({ bootId: 'boot-rid-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'boot-rid-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, agyDiscovery(serverA.port, 'boot-rid-A', 'A'));
    await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    await serverA.close();
    writeDiscoveryAtomic(file, agyDiscovery(serverB.port, 'boot-rid-B', 'B'));

    const result = await callBridge('/bridge/exec', {
      scope: 'exec',
      method: 'POST',
      body: { command: 'echo safe', requestId: 'req-safe-1' },
      env,
    });
    assert.equal(result.ok, true);
    assert.equal(result.bootId, 'boot-rid-B');
    assert.equal(serverB.count('/bridge/exec'), 1);

    const duplicate = await callBridge('/bridge/exec', {
      scope: 'exec',
      method: 'POST',
      body: { command: 'echo safe', requestId: 'req-safe-1' },
      env,
    });
    assert.equal(duplicate.ok, true);
    assert.equal(serverB.count('/bridge/exec'), 1, 'same requestId must reuse the completed dedupe window');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('AGY client: unsafe exec without requestId never resends after ECONNRESET', async () => {
  const dir = makeSandbox('p2b-agy-unsafe-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2b-agy' };
  const serverA = await startMockBridge({
    bootId: 'boot-unsafe-A',
    prefix: 'A',
    handlers: {
      '/bridge/exec': ({ req }) => {
        req.socket.destroy();
      },
    },
  });
  const serverB = await startMockBridge({ bootId: 'boot-unsafe-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, agyDiscovery(serverA.port, 'boot-unsafe-A', 'A'));
    await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    writeDiscoveryAtomic(file, agyDiscovery(serverB.port, 'boot-unsafe-B', 'B'));

    await assert.rejects(
      () =>
        callBridge('/bridge/exec', {
          scope: 'exec',
          method: 'POST',
          body: { command: 'echo side-effect' },
          env,
        }),
      (error) => {
        assert.equal(error.code, 'BRIDGE_RECONNECTED_UNSAFE_RETRY');
        assert.equal(error.reconnected, true);
        assert.equal(error.retryable, true);
        assert.equal(error.previousBootId, 'boot-unsafe-A');
        assert.equal(error.currentBootId, 'boot-unsafe-B');
        assert.equal(error.body.code, 'BRIDGE_RECONNECTED_UNSAFE_RETRY');
        assert.equal(error.body.reconnected, true);
        assert.equal(error.body.retryable, true);
        return true;
      },
    );
    assert.equal(serverA.count('/bridge/exec'), 1, 'old bridge received the original request once');
    assert.equal(serverB.count('/bridge/exec'), 0, 'new bridge must not receive a blind retry');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('AGY client: concurrent duplicate requestId during restart is coalesced', async () => {
  const dir = makeSandbox('p2b-agy-dup-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2b-agy' };
  const serverA = await startMockBridge({ bootId: 'boot-dup-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'boot-dup-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, agyDiscovery(serverA.port, 'boot-dup-A', 'A'));
    await callBridge('/bridge/status', { scope: 'read', method: 'GET', env });
    await serverA.close();
    writeDiscoveryAtomic(file, agyDiscovery(serverB.port, 'boot-dup-B', 'B'));

    const options = {
      scope: 'exec',
      method: 'POST',
      body: { command: 'echo once', requestId: 'req-dup-1' },
      env,
    };
    const [a, b] = await Promise.all([callBridge('/bridge/exec', options), callBridge('/bridge/exec', options)]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(serverB.count('/bridge/exec'), 1, 'concurrent duplicates must send one request');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('Codex MCP: read recovers via rediscovery after ECONNREFUSED and bootId changes', async () => {
  const dir = makeSandbox('p2b-codex-refused-');
  const file = path.join(dir, 'dsh-codex-client.json');
  process.env.DSH_CODEX_CLIENT_FILE = file;
  process.env.DSH_BRIDGE_DSH_HOME = dir;
  const serverA = await startMockBridge({ bootId: 'codex-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'codex-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, codexDiscovery(serverA.port, 'codex-A', 'A'));
    const first = await callCodexTool('tri_status', {});
    assert.equal(first.isError, false);
    assert.match(first.content[0].text, /"bootId":"codex-A"/);
    assert.equal(serverA.count('/bridge/status'), 1);

    await serverA.close();
    writeDiscoveryAtomic(file, codexDiscovery(serverB.port, 'codex-B', 'B'));

    const second = await callCodexTool('tri_status', {});
    assert.equal(second.isError, false);
    assert.match(second.content[0].text, /"bootId":"codex-B"/);
    assert.equal(serverB.count('/bridge/status'), 1);
    const state = getBridgeHotRestartState();
    assert.equal(state.bootId, 'codex-B');
    assert.equal(state.lastReconnect.previousBootId, 'codex-A');
    assert.equal(state.lastReconnect.currentBootId, 'codex-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('Codex MCP: 401 stale secret refreshes discovery and requestId write retries once', async () => {
  const dir = makeSandbox('p2b-codex-401-');
  const file = path.join(dir, 'dsh-codex-client.json');
  process.env.DSH_CODEX_CLIENT_FILE = file;
  process.env.DSH_BRIDGE_DSH_HOME = dir;
  const serverA = await startMockBridge({ bootId: 'codex-401-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'codex-401-B', prefix: 'B' });
  const serverC = await startMockBridge({ bootId: 'codex-401-C', prefix: 'C' });
  try {
    writeDiscoveryAtomic(file, codexDiscovery(serverA.port, 'codex-401-A', 'A'));
    const first = await callCodexTool('tri_status', {});
    assert.equal(first.isError, false);
    serverA.state.force401 = true;
    writeDiscoveryAtomic(file, codexDiscovery(serverB.port, 'codex-401-B', 'B'));

    const second = await callCodexTool('tri_status', {});
    assert.equal(second.isError, false);
    assert.match(second.content[0].text, /"bootId":"codex-401-B"/);
    assert.equal(serverA.count('/bridge/status'), 2);
    assert.equal(serverB.count('/bridge/status'), 1);

    await serverA.close();
    await serverB.close();
    writeDiscoveryAtomic(file, codexDiscovery(serverC.port, 'codex-401-C', 'C'));
    const writeResult = await callCodexTool('dsh_create_session', {
      requestId: 'codex-req-safe-1',
      prompt: 'hello',
    });
    assert.equal(writeResult.isError, false);
    assert.match(writeResult.content[0].text, /"bootId":"codex-401-C"/);
    assert.equal(serverC.count('/bridge/session/create'), 1);
  } finally {
    await serverA.close();
    await serverB.close();
    await serverC.close();
  }
});

test('async peer retries see released locks and current status from both MCP clients', async () => {
  const dir = makeSandbox('peer-replay-');
  const codexFile = path.join(dir, 'dsh-codex-client.json');
  process.env.DSH_CODEX_CLIENT_FILE = codexFile;
  process.env.DSH_BRIDGE_DSH_HOME = dir;
  const agyFile = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: agyFile, DSH_BRIDGE_DSH_HOME: dir };
  const codexPath = '/bridge/peer/codex/consult';
  const agyPath = '/bridge/peer/agy/consult';
  const handler = ({ res, state }) => {
    const busy = !state.taskStatus;
    res.writeHead(busy ? 409 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(busy ? { ok: false, code: 'SESSION_BUSY' } : { ok: true, taskStatus: state.taskStatus }));
  };
  const mock = await startMockBridge({ bootId: 'busy', prefix: 'R', handlers: { [agyPath]: handler, [codexPath]: handler } });
  try {
    writeDiscoveryAtomic(codexFile, codexDiscovery(mock.port, 'busy', 'R'));
    writeDiscoveryAtomic(agyFile, agyDiscovery(mock.port, 'busy', 'R'));
    const body = { prompt: 'same prompt', hopDepth: 0, requestId: 'same-retry', async: true };
    const submit = () => callCodexTool('agy_consult', body);
    const peer = () => callBridge(codexPath, { scope: 'consult', method: 'POST', body, env });
    assert.match((await submit()).content[0].text, /SESSION_BUSY/);
    await assert.rejects(peer, { code: 'SESSION_BUSY' });
    for (const status of ['running', 'completed']) {
      mock.state.taskStatus = status;
      assert.match((await submit()).content[0].text, new RegExp(status));
      assert.equal((await peer()).taskStatus, status);
    }
  } finally {
    await mock.close();
  }
});

test('Codex MCP preserves JSON and the exact cursor under escaped and verbose quote budgets', async () => {
  const dir = makeSandbox('quote-wire-');
  const file = path.join(dir, 'dsh-codex-client.json');
  process.env.DSH_CODEX_CLIENT_FILE = file;
  process.env.DSH_BRIDGE_DSH_HOME = dir;
  const full = '长文"\\\n🚀'.repeat(7200);
  const mock = await startMockBridge({
    bootId: 'quotes', prefix: 'Q',
    handlers: {
      '/bridge/quote': ({ res, body }) => {
        const charOffset = body.charOffset ?? 0;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, view: 'dialogue', provider: 'agy', sessionId: 'one',
          returnedRange: { fromTurn: 2, toTurn: 2 }, charOffset, truncated: false,
          text: full.slice(charOffset), turns: [{ heading: 'details'.repeat(4000) }] }));
      },
    },
  });
  try {
    writeDiscoveryAtomic(file, codexDiscovery(mock.port, 'quotes', 'Q'));
    for (const verbose of [true, false]) {
      let joined = '';
      while (joined.length < full.length) {
        const result = await callCodexTool('dsh_quote_session', {
          provider: 'agy', sessionId: 'one', view: 'dialogue', fromTurn: 2, toTurn: 2,
          charOffset: joined.length, maxChars: 80000, verbose,
        });
        const wire = result.content[0].text;
        assert.ok(wire.length <= 24000);
        const page = JSON.parse(wire.slice(wire.indexOf('\n') + 1));
        assert.ok(page.text.length && page.text.isWellFormed());
        joined += page.text;
        assert.equal(page.nextCharOffset, joined.length < full.length ? joined.length : undefined);
      }
      assert.equal(joined, full);
    }
  } finally {
    await mock.close();
  }
});

test('Codex MCP: unsafe exec without requestId is never resent and returns structured error', async () => {
  const dir = makeSandbox('p2b-codex-unsafe-');
  const file = path.join(dir, 'dsh-codex-client.json');
  process.env.DSH_CODEX_CLIENT_FILE = file;
  process.env.DSH_BRIDGE_DSH_HOME = dir;
  const serverA = await startMockBridge({
    bootId: 'codex-unsafe-A',
    prefix: 'A',
    handlers: {
      '/bridge/exec': ({ req }) => {
        req.socket.destroy();
      },
    },
  });
  const serverB = await startMockBridge({ bootId: 'codex-unsafe-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, codexDiscovery(serverA.port, 'codex-unsafe-A', 'A'));
    const warm = await callCodexTool('tri_status', {});
    assert.equal(warm.isError, false);
    writeDiscoveryAtomic(file, codexDiscovery(serverB.port, 'codex-unsafe-B', 'B'));

    const result = await callCodexTool('dsh_exec', { command: 'echo side-effect' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /BRIDGE_RECONNECTED_UNSAFE_RETRY/);
    const jsonLine = result.content[0].text.split('\n').find((line) => line.startsWith('{'));
    assert.ok(jsonLine, 'structured reconnect JSON must be present');
    const structured = JSON.parse(jsonLine);
    assert.equal(structured.code, 'BRIDGE_RECONNECTED_UNSAFE_RETRY');
    assert.equal(structured.reconnected, true);
    assert.equal(structured.retryable, true);
    assert.equal(structured.previousBootId, 'codex-unsafe-A');
    assert.equal(structured.currentBootId, 'codex-unsafe-B');
    assert.equal(serverA.count('/bridge/exec'), 1);
    assert.equal(serverB.count('/bridge/exec'), 0);
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('AGY discovery cache exposes mtime/signature and never reads ~/.dsh in this test', async () => {
  const dir = makeSandbox('p2b-agy-cache-');
  const file = path.join(dir, 'dsh-agy-client.json');
  const env = { DSH_AGY_CLIENT_FILE: file, DSH_CALLER_SESSION_ID: 'p2b-agy' };
  const discovery = readClientDiscovery(env);
  assert.equal(discovery.ok, false);
  assert.equal(discovery.code, 'DSH_BRIDGE_OFFLINE');
  assert.equal(discovery.file, file);
  assert.match(discovery.file, /p2b-agy-cache-/);
  assert.equal(discovery.file.includes(`${path.sep}.dsh${path.sep}`), false);
});
