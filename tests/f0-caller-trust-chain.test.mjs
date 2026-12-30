/**
 * F0-A regression: AGY main-control trusted caller identity chain.
 *
 * Covers:
 *   1. caller-ticket jti + sign/verify time bounds (forged/expired/cross-boot);
 *   2. PreToolUse signs only quote/dialogue tools (never wait/exec);
 *   3. tri-agy-mcp strips the ticket from the body and forwards it as a header;
 *   4. bridge-client never coalesces ticket-bearing or identity-sensitive calls;
 *   5. bridge-server verifies tickets, requires them for AGY D1, rejects replay
 *      and unmapped routes, keeps F0-B self-workspace auth off by default and
 *      rejects confirmation without explicit decision/grantMode;
 *   6. PreInvocation prefers lastUserInput for first-round D1 registration.
 *
 * Everything is in-process under os.tmpdir(); no real ~/.dsh state is touched.
 * Run: node --test --test-isolation=none tests/f0-caller-trust-chain.test.mjs
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  CALLER_TICKET_FIELD,
  CALLER_TICKET_HEADER,
  issueCallerTicket,
  verifyCallerTicket,
} from '../dsh-plugin/lib/core/caller-ticket.mjs';
import { handlePreToolUse } from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import { buildIntentGrantBody } from '../clients/agy-plugin/bin/hook-pre-invocation.mjs';
import { dispatchTool } from '../clients/agy-plugin/bin/tri-agy-mcp.mjs';
import {
  callBridge,
  resetBridgeClientStateForTests,
} from '../clients/agy-plugin/bin/lib/bridge-client.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';

const TMP_ROOTS = [];

after(() => {
  for (const root of TMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_ROOTS.push(dir);
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve(json);
    });
    req.on('error', reject);
  });
}

function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(20_000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

function systemRootRecord(root, stepIndex = 0) {
  return {
    step_index: stepIndex,
    source: 'SYSTEM_MESSAGE',
    type: 'SYSTEM_MESSAGE',
    content: [
      '<user_information>',
      `Command Working Directory: ${root}`,
      'Active Workspaces:',
      `- ${root}`,
      '</user_information>',
    ].join('\n'),
  };
}

function writeAgyTranscript(sessionDir, name, records) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, name),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

function normalizedRoot(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/* ------------------------------------------------------------------ *
 * 1. Shared ticket helper
 * ------------------------------------------------------------------ */

test('F0 caller-ticket helper: valid, forged, expired and cross-boot cases', () => {
  const nowMs = 1_900_000_000_000;
  const bootId = 'f0-boot-a';
  const hookSecret = 'a'.repeat(64);
  const ticket = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-f0',
    toolName: 'dsh_quote_session',
    ttlMs: 60_000,
    nowMs,
  });
  assert.equal(typeof ticket, 'string');
  assert.match(ticket, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  const valid = verifyCallerTicket(ticket, {
    hookSecret,
    bootId,
    clientId: 'agy',
    expectedToolName: 'dsh_quote_session',
    nowMs: nowMs + 1,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.payload.v, 1);
  assert.equal(valid.payload.bootId, bootId);
  assert.equal(valid.payload.clientId, 'agy');
  assert.equal(valid.payload.callerSessionId, 'caller-f0');
  assert.equal(valid.payload.toolName, 'dsh_quote_session');
  assert.equal(valid.payload.iatMs, nowMs);
  assert.equal(valid.payload.expMs, nowMs + 60_000);
  assert.match(valid.payload.jti, /^[0-9a-f]{24}$/);

  const second = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-f0',
    toolName: 'dsh_quote_session',
    ttlMs: 60_000,
    nowMs,
  });
  assert.notEqual(JSON.parse(Buffer.from(second.split('.')[1], 'base64url').toString('utf8')).jti, valid.payload.jti);

  const tooLong = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-f0',
    toolName: 'dsh_quote_session',
    ttlMs: 70_000,
    nowMs,
  });
  assert.equal(
    verifyCallerTicket(tooLong, { hookSecret, bootId, nowMs }).code,
    'TICKET_TTL_INVALID',
  );

  const futureIat = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-f0',
    toolName: 'dsh_quote_session',
    iatMs: nowMs + 6_000,
    nowMs,
  });
  assert.equal(
    verifyCallerTicket(futureIat, { hookSecret, bootId, nowMs }).code,
    'TICKET_IAT_FUTURE',
  );

  const parts = ticket.split('.');
  const forged = `${parts[0]}.${parts[1]}.${Buffer.from('forged-signature-0000000000000000').toString('base64url')}`;
  const forgedVerdict = verifyCallerTicket(forged, { hookSecret, bootId, nowMs });
  assert.equal(forgedVerdict.ok, false);
  assert.equal(forgedVerdict.code, 'TICKET_BAD_SIGNATURE');

  const expired = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-f0',
    toolName: 'dsh_quote_session',
    nowMs: nowMs - 120_000,
    ttlMs: 60_000,
  });
  assert.equal(
    verifyCallerTicket(expired, { hookSecret, bootId, nowMs }).code,
    'TICKET_EXPIRED',
  );
  assert.equal(
    verifyCallerTicket(ticket, { hookSecret, bootId: 'another-boot', nowMs }).code,
    'TICKET_BOOT_MISMATCH',
  );
  assert.equal(
    verifyCallerTicket(ticket, { hookSecret, bootId, clientId: 'codex', nowMs }).code,
    'TICKET_CLIENT_MISMATCH',
  );
  assert.equal(
    verifyCallerTicket(ticket, { hookSecret, bootId, expectedToolName: 'dsh_dialogue_library', nowMs }).code,
    'TICKET_TOOL_MISMATCH',
  );
});

test('F0 caller-ticket module copies stay byte-identical', () => {
  const serverCopy = fs.readFileSync(
    new URL('../dsh-plugin/lib/core/caller-ticket.mjs', import.meta.url),
  );
  const clientCopy = fs.readFileSync(
    new URL('../clients/agy-plugin/bin/lib/caller-ticket.mjs', import.meta.url),
  );
  assert.equal(serverCopy.equals(clientCopy), true);
});

/* ------------------------------------------------------------------ *
 * 2. PreToolUse local ticket injection
 * ------------------------------------------------------------------ */

test('F0 PreToolUse signs only quote/dialogue tickets and never signs wait/exec', () => {
  const dir = tempDir('dsh-f0-hook-');
  const discoveryFile = path.join(dir, 'dsh-agy-client.json');
  const bootId = 'f0-hook-boot';
  const hookSecret = 'h'.repeat(64);
  writeJson(discoveryFile, {
    clientId: 'agy',
    bootId,
    hookSecret,
    host: '127.0.0.1',
    port: 1,
    readSecret: 'r'.repeat(64),
    consultSecret: 'c'.repeat(64),
    execSecret: 'e'.repeat(64),
  });
  const nowMs = 1_900_000_100_000;
  const env = {
    DSH_AGY_CLIENT_FILE: discoveryFile,
    DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: path.join(dir, 'wait-deadline-state.json'),
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_HOOK_BUDGET: 'off',
  };
  const lazyQuote = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_quote_session',
      Arguments: {
        sessionId: 'session-f0',
        provider: 'agy',
        preserved: 'yes',
      },
    },
  };
  const quote = handlePreToolUse(
    { conversationId: 'conv-f0-hook', toolCall: lazyQuote },
    env,
    { now: () => nowMs },
  );
  assert.equal(quote.decision, 'allow');
  assert.equal(quote.overwrite.Arguments.sessionId, 'session-f0');
  assert.equal(quote.overwrite.Arguments.provider, 'agy');
  assert.equal(quote.overwrite.Arguments.preserved, 'yes');
  const ticket = quote.overwrite.Arguments[CALLER_TICKET_FIELD];
  assert.equal(typeof ticket, 'string');
  const verified = verifyCallerTicket(ticket, {
    hookSecret,
    bootId,
    clientId: 'agy',
    expectedToolName: 'dsh_quote_session',
    nowMs,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.payload.callerSessionId, 'conv-f0-hook');
  assert.equal(verified.payload.expMs, nowMs + 60_000);

  const directLibrary = {
    name: 'mcp_dsh-bridge_dsh_dsh_dialogue_library',
    args: { action: 'list', scope: 'allowed' },
  };
  const library = handlePreToolUse(
    { conversation_id: 'conv-f0-direct', toolCall: directLibrary },
    env,
    { now: () => nowMs },
  );
  assert.equal(library.decision, 'allow');
  assert.equal(Object.hasOwn(library.overwrite, 'action'), false);
  const directTicket = library.overwrite[CALLER_TICKET_FIELD];
  const directVerified = verifyCallerTicket(directTicket, {
    hookSecret,
    bootId,
    expectedToolName: 'dsh_dialogue_library',
    nowMs,
  });
  assert.equal(directVerified.ok, true);
  assert.equal(directVerified.payload.callerSessionId, 'conv-f0-direct');

  const lazyWait = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: {
        sessionId: 'session-wait',
        timeoutSec: 30,
        waitMode: 'turn_end',
        preserved: 'yes',
      },
    },
  };
  const wait = handlePreToolUse(
    { conversationId: 'conv-f0-wait', toolCall: lazyWait },
    env,
    { now: () => nowMs, makeWaitId: () => 'wrc_f0_wait' },
  );
  assert.equal(wait.decision, 'allow');
  assert.equal(wait.overwrite.Arguments.waitId, 'wrc_f0_wait');
  assert.equal(wait.overwrite.Arguments.sessionId, 'session-wait');
  assert.equal(wait.overwrite.Arguments.preserved, 'yes');
  assert.equal(wait.overwrite.Arguments[CALLER_TICKET_FIELD], undefined);

  const execCall = {
    name: 'mcp_dsh-bridge_dsh_dsh_exec',
    args: { command: 'echo hi' },
  };
  const exec = handlePreToolUse(
    { conversationId: 'conv-f0-exec', toolCall: execCall },
    env,
    { now: () => nowMs },
  );
  assert.equal(exec.decision, 'ask');
  assert.equal(exec.overwrite, undefined);
});

/* ------------------------------------------------------------------ *
 * 3. tri-agy-mcp strips and forwards the ticket header
 * ------------------------------------------------------------------ */

test('F0 tri-agy-mcp strips _bridgeCallerTicket and forwards x-bridge-caller-ticket', async (t) => {
  const dir = tempDir('dsh-f0-mcp-');
  const requests = [];
  const mock = http.createServer(async (req, res) => {
    const body = req.method === 'POST' ? await readRequestBody(req) : null;
    requests.push({ path: req.url, headers: req.headers, body });
    const payload = {
      ok: true,
      provider: 'agy',
      sessionId: 'target-f0',
      source: 'live',
      accessMode: 'user-intent-session-grant',
    };
    const text = JSON.stringify(payload);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
    res.end(text);
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const port = mock.address().port;
  const discoveryFile = path.join(dir, 'dsh-agy-client.json');
  const bootId = 'f0-mcp-boot';
  const hookSecret = 'm'.repeat(64);
  writeJson(discoveryFile, {
    clientId: 'agy',
    bootId,
    hookSecret,
    host: '127.0.0.1',
    port,
    readSecret: 'r'.repeat(64),
    consultSecret: 'c'.repeat(64),
    execSecret: 'e'.repeat(64),
  });
  const previousDiscovery = process.env.DSH_AGY_CLIENT_FILE;
  process.env.DSH_AGY_CLIENT_FILE = discoveryFile;
  resetBridgeClientStateForTests();
  t.after(async () => {
    resetBridgeClientStateForTests();
    if (previousDiscovery === undefined) delete process.env.DSH_AGY_CLIENT_FILE;
    else process.env.DSH_AGY_CLIENT_FILE = previousDiscovery;
    await new Promise((resolve) => mock.close(resolve));
  });

  const ticket = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'conv-f0-mcp',
    toolName: 'dsh_quote_session',
  });
  assert.equal(typeof ticket, 'string');
  const quote = await dispatchTool('dsh_quote_session', {
    provider: 'agy',
    sessionId: 'target-f0',
    [CALLER_TICKET_FIELD]: ticket,
  });
  assert.notEqual(quote.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/bridge/quote');
  assert.equal(requests[0].headers[CALLER_TICKET_HEADER], ticket);
  assert.ok(Object.hasOwn(requests[0].body, 'provider'));
  assert.equal(Object.hasOwn(requests[0].body, CALLER_TICKET_FIELD), false);
  assert.equal(requests[0].body.sessionId, 'target-f0');

  const libraryTicket = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'conv-f0-mcp',
    toolName: 'dsh_dialogue_library',
  });
  const library = await dispatchTool('dsh_dialogue_library', {
    action: 'search',
    query: 'workspace',
    scope: 'allowed',
    [CALLER_TICKET_FIELD]: libraryTicket,
  });
  assert.notEqual(library.isError, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].path, '/bridge/dialogue-library/search');
  assert.equal(requests[1].headers[CALLER_TICKET_HEADER], libraryTicket);
  assert.equal(Object.hasOwn(requests[1].body, CALLER_TICKET_FIELD), false);
  assert.equal(Object.hasOwn(requests[1].body, 'action'), false);
  assert.equal(requests[1].body.query, 'workspace');
});

test('F0 bridge-client keeps concurrent same-body calls apart by path and callerTicket', async (t) => {
  const dir = tempDir('dsh-f0-dedupe-');
  const requests = [];
  const mock = http.createServer(async (req, res) => {
    const body = req.method === 'POST' ? await readRequestBody(req) : null;
    requests.push({ path: req.url, headers: req.headers, body });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const payload = { ok: true, seen: requests.length };
    const text = JSON.stringify(payload);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
    res.end(text);
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const discoveryFile = path.join(dir, 'dsh-agy-client.json');
  const bootId = 'f0-dedupe-boot';
  const hookSecret = 'd'.repeat(64);
  writeJson(discoveryFile, {
    clientId: 'agy',
    bootId,
    hookSecret,
    host: '127.0.0.1',
    port: mock.address().port,
    readSecret: 'r'.repeat(64),
    consultSecret: 'c'.repeat(64),
    execSecret: 'e'.repeat(64),
  });
  const previousDiscovery = process.env.DSH_AGY_CLIENT_FILE;
  process.env.DSH_AGY_CLIENT_FILE = discoveryFile;
  resetBridgeClientStateForTests();
  t.after(async () => {
    resetBridgeClientStateForTests();
    if (previousDiscovery === undefined) delete process.env.DSH_AGY_CLIENT_FILE;
    else process.env.DSH_AGY_CLIENT_FILE = previousDiscovery;
    await new Promise((resolve) => mock.close(resolve));
  });

  const ticketA = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-a',
    toolName: 'dsh_quote_session',
  });
  const ticketB = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-b',
    toolName: 'dsh_quote_session',
  });
  const quoteBody = { sessionId: 'same-session', provider: 'agy', view: 'dialogue' };
  await Promise.all([
    callBridge('/bridge/quote', { scope: 'read', method: 'POST', body: quoteBody, callerTicket: ticketA }),
    callBridge('/bridge/quote', { scope: 'read', method: 'POST', body: quoteBody, callerTicket: ticketB }),
  ]);
  assert.equal(requests.length, 2, 'identical quote bodies with different tickets must both hit the bridge');
  assert.deepEqual(
    requests.map((entry) => entry.headers[CALLER_TICKET_HEADER]).sort(),
    [ticketA, ticketB].sort(),
  );

  const contextTicketA = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-a',
    toolName: 'dsh_context',
  });
  const contextTicketB = issueCallerTicket({
    hookSecret,
    bootId,
    callerSessionId: 'caller-b',
    toolName: 'dsh_context',
  });
  const contextBody = { sessionId: 'same-session' };
  await Promise.all([
    callBridge('/bridge/context', { scope: 'read', method: 'POST', body: contextBody, callerTicket: contextTicketA }),
    callBridge('/bridge/context', { scope: 'read', method: 'POST', body: contextBody, callerTicket: contextTicketB }),
  ]);
  assert.equal(requests.length, 4, 'ticket-bearing calls must not coalesce even on non-sensitive paths');
  assert.deepEqual(
    requests.slice(2).map((entry) => entry.headers[CALLER_TICKET_HEADER]).sort(),
    [contextTicketA, contextTicketB].sort(),
  );
});

test('F0 PreInvocation prefers lastUserInput for first-round D1 registration', () => {
  const uuidA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const uuidB = '11111111-2222-3333-4444-555555555555';
  const preferred = buildIntentGrantBody(
    {
      conversationId: 'caller-last-user',
      lastUserInput: `请引用 session ${uuidA}`,
      prompt: `请引用 session ${uuidB}`,
    },
    {},
  );
  assert.deepEqual(preferred, {
    callerSessionId: 'caller-last-user',
    targetSessionIds: [uuidA],
    source: 'agy-pre-invocation',
  });

  const snake = buildIntentGrantBody(
    {
      conversation_id: 'caller-last-user-snake',
      last_user_input: '请引用 session abcd1234',
    },
    {},
  );
  assert.deepEqual(snake, {
    callerSessionId: 'caller-last-user-snake',
    targetSessionIds: ['abcd1234'],
    source: 'agy-pre-invocation',
  });
});

/* ------------------------------------------------------------------ *
 * 4. bridge-server verification, D1, forged tickets and AGY self-proof
 * ------------------------------------------------------------------ */

test('F0 bridge-server verifies tickets, drives D1 exact match, and self-proof stays read-only', async (t) => {
  const home = tempDir('dsh-f0-server-');
  const brainRoot = path.join(home, 'brain');
  const discoveryDir = path.join(home, 'discovery');
  const allowedRoot = path.join(home, 'allowed');
  const controlRoot = path.join(home, 'control-workspace');
  const grantedRoot = path.join(home, 'granted-workspace');
  for (const root of [allowedRoot, controlRoot, grantedRoot]) fs.mkdirSync(root, { recursive: true });

  const controlId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const grantedId = '11111111-2222-3333-4444-555555555555';
  const selfTargetId = '99999999-8888-7777-6666-555555555555';
  for (const [sessionId, root] of [
    [controlId, controlRoot],
    [grantedId, grantedRoot],
    [selfTargetId, controlRoot],
  ]) {
    writeAgyTranscript(path.join(brainRoot, sessionId), 'transcript_full.jsonl', [
      systemRootRecord(root, 0),
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'inspect this session' },
    ]);
  }

  const hostSecret = 'f0-host-confirm-secret';
  const previousSelfAuth = process.env.DSH_BRIDGE_AGY_SELF_WORKSPACE_AUTH;
  delete process.env.DSH_BRIDGE_AGY_SELF_WORKSPACE_AUTH;
  const server = await startUnifiedBridgeServer({
    host: '127.0.0.1',
    port: 0,
    discoveryDir,
    allowedWorkspaces: [allowedRoot],
    agyBrainRoot: brainRoot,
    hostConfirmationSecret: hostSecret,
  });
  t.after(async () => {
    if (previousSelfAuth === undefined) delete process.env.DSH_BRIDGE_AGY_SELF_WORKSPACE_AUTH;
    else process.env.DSH_BRIDGE_AGY_SELF_WORKSPACE_AUTH = previousSelfAuth;
    await server.close();
  });

  const discovery = JSON.parse(fs.readFileSync(server.discoveryFiles.agy, 'utf8'));
  const readAuth = { authorization: `Bearer ${discovery.readSecret}` };
  const ticketFor = (overrides = {}) => issueCallerTicket({
    hookSecret: discovery.hookSecret,
    bootId: discovery.bootId,
    callerSessionId: controlId,
    toolName: 'dsh_quote_session',
    ...overrides,
  });
  const quote = (ticket, sessionId, extraHeaders = {}) => requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: {
      ...readAuth,
      'x-bridge-client': 'agy',
      'x-bridge-caller-session': 'wrong-self-reported-caller',
      ...(ticket ? { [CALLER_TICKET_HEADER]: ticket } : {}),
      ...extraHeaders,
    },
    body: { provider: 'agy', sessionId },
  });

  const intent = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: {
      ...readAuth,
      'x-bridge-hook-secret': discovery.hookSecret,
      'x-bridge-hook-source': 'agy-pre-invocation',
    },
    body: {
      callerSessionId: controlId,
      targetSessionIds: [grantedId],
      source: 'agy-pre-invocation',
    },
  });
  assert.equal(intent.status, 200, intent.text);
  assert.equal(intent.json.ok, true);

  const execBefore = server.workspacePolicy.snapshot().execRoots;
  const dialogueBefore = server.workspacePolicy.snapshot().dialogueRoots;

  // P0-2: an AGY client with a plain self-reported callerSessionId but no
  // valid ticket must not trigger the already-registered D1 grant.
  const noTicketD1 = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: {
      ...readAuth,
      'x-bridge-client': 'agy',
      'x-bridge-caller-session': controlId,
    },
    body: { provider: 'agy', sessionId: grantedId, callerSessionId: controlId },
  });
  assert.equal(noTicketD1.status, 403, noTicketD1.text);
  assert.equal(noTicketD1.json.ok, false);
  assert.notEqual(noTicketD1.json.accessMode, 'user-intent-session-grant');
  assert.equal(noTicketD1.json.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(typeof noTicketD1.json.challengeId, 'string');

  // P1-6: challenge confirmation must not default a missing decision/grantMode.
  const missingDecision = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: { 'x-bridge-host-secret': hostSecret },
    body: { challengeId: noTicketD1.json.challengeId },
  });
  assert.equal(missingDecision.status, 403, missingDecision.text);
  assert.equal(missingDecision.json.code, 'CHALLENGE_INVALID_DECISION');
  const missingGrantMode = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: { 'x-bridge-host-secret': hostSecret },
    body: { challengeId: noTicketD1.json.challengeId, decision: 'allow' },
  });
  assert.equal(missingGrantMode.status, 403, missingGrantMode.text);
  assert.equal(missingGrantMode.json.code, 'CHALLENGE_INVALID_DECISION');

  // D1: the verified ticket identity wins over the wrong self-reported header.
  const d1Ticket = ticketFor();
  const grantedQuote = await quote(d1Ticket, grantedId);
  assert.equal(grantedQuote.status, 200, grantedQuote.text);
  assert.equal(grantedQuote.json.ok, true);
  assert.equal(grantedQuote.json.accessMode, 'user-intent-session-grant');

  // P0-4: the same jti cannot be consumed twice.
  const replay = await quote(d1Ticket, grantedId);
  assert.equal(replay.status, 403, replay.text);
  assert.equal(replay.json.code, 'CALLER_TICKET_REPLAYED');

  // P0-5: F0-B self-workspace authorization is off by default, so the
  // historical main-control root is not promoted into this request.
  const selfQuote = await quote(ticketFor(), selfTargetId);
  assert.equal(selfQuote.status, 403, selfQuote.text);
  assert.equal(selfQuote.json.ok, false);
  assert.notEqual(selfQuote.json.accessMode, 'user-intent-session-grant');

  // P0-4: tickets are accepted only on the two mapped read-only routes.
  const routeTicket = ticketFor();
  const unsupportedRoute = await requestJson(`${server.url}/bridge/context`, {
    method: 'POST',
    headers: { ...readAuth, [CALLER_TICKET_HEADER]: routeTicket },
    body: {},
  });
  assert.equal(unsupportedRoute.status, 403, unsupportedRoute.text);
  assert.equal(unsupportedRoute.json.code, 'CALLER_TICKET_ROUTE_UNSUPPORTED');

  // F0-A must not persist roots or widen execRoots.
  const execAfter = server.workspacePolicy.snapshot().execRoots;
  const dialogueAfter = server.workspacePolicy.snapshot().dialogueRoots;
  assert.deepEqual(execAfter, execBefore);
  assert.deepEqual(dialogueAfter, dialogueBefore);
  assert.equal(execAfter.some((root) => normalizedRoot(root) === normalizedRoot(controlRoot)), false);
  assert.equal(execAfter.some((root) => normalizedRoot(root) === normalizedRoot(grantedRoot)), false);

  // Forged, expired and cross-boot tickets are rejected before routing.
  const validTicket = ticketFor();
  const [head, payloadPart] = validTicket.split('.');
  const forged = `${head}.${payloadPart}.${Buffer.from('tampered-signature-00000000000').toString('base64url')}`;
  const forgedResponse = await quote(forged, grantedId);
  assert.equal(forgedResponse.status, 403);
  assert.equal(forgedResponse.json.code, 'CALLER_TICKET_INVALID');

  const expired = ticketFor({ nowMs: Date.now() - 120_000, ttlMs: 60_000 });
  const expiredResponse = await quote(expired, grantedId);
  assert.equal(expiredResponse.status, 403);
  assert.equal(expiredResponse.json.code, 'CALLER_TICKET_INVALID');
  assert.equal(expiredResponse.json.ticketCode, 'TICKET_EXPIRED');

  const foreignBoot = ticketFor({ bootId: 'foreign-boot' });
  const foreignResponse = await quote(foreignBoot, grantedId);
  assert.equal(foreignResponse.status, 403);
  assert.equal(foreignResponse.json.code, 'CALLER_TICKET_INVALID');
  assert.equal(foreignResponse.json.ticketCode, 'TICKET_BOOT_MISMATCH');
});


