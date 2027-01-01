/**
 * Wave P0-B1 acceptance tests: bridge-server WorkspacePolicy, D1/D4 grants,
 * peer/job ownership, health snapshot, read-only exec status and L2 isolation.
 *
 * Run: node --test --test-isolation=none tests/p0b-bridge-server-security.test.mjs
 *
 * Every path is derived from os.tmpdir() at runtime; nothing touches ~/.dsh.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HEALTH_FILE_ENV,
  HOST_SECRET_ENV,
  startUnifiedBridgeServer,
} from '../dsh-plugin/lib/core/bridge-server.mjs';
import { POLICY_VERSION } from '../dsh-plugin/lib/core/workspace-policy.mjs';
import { issueCallerTicket } from '../dsh-plugin/lib/core/caller-ticket.mjs';
import { IMPORT_CODEX_TRUSTED_ENV, READONLY_WORKSPACES_FILE_ENV } from '../dsh-plugin/lib/core/readonly-roots.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p0b-bridge-'));
let caseCounter = 0;

const OWNED_ENV_KEYS = [
  'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS',
  'DSH_BRIDGE_ALLOWED_WORKSPACES',
  READONLY_WORKSPACES_FILE_ENV,
  IMPORT_CODEX_TRUSTED_ENV,
  HEALTH_FILE_ENV,
  HOST_SECRET_ENV,
];
/** @type {Record<string, string|undefined>} */
const savedEnv = {};

before(() => {
  for (const key of OWNED_ENV_KEYS) savedEnv[key] = process.env[key];
  process.env[IMPORT_CODEX_TRUSTED_ENV] = 'off';
  process.env[READONLY_WORKSPACES_FILE_ENV] = path.join(sandboxRoot, 'readonly-workspaces.json');
  delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  delete process.env.DSH_BRIDGE_ALLOWED_WORKSPACES;
  delete process.env[HEALTH_FILE_ENV];
  delete process.env[HOST_SECRET_ENV];
});

after(() => {
  for (const key of OWNED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

function mkTemp(prefix) {
  caseCounter += 1;
  const dir = path.join(sandboxRoot, `${prefix}-${caseCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function canonical(target) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function samePath(left, right) {
  const norm = (value) =>
    String(canonical(value) ?? '')
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  return norm(left) === norm(right);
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
            json = JSON.parse(text);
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

const auth = (secret) => ({ authorization: `Bearer ${secret}` });

const HOOK_SOURCES = Object.freeze({ agy: 'agy-pre-invocation', codex: 'codex-user-prompt' });

function hookAuth(discovery, source) {
  return {
    ...auth(discovery.readSecret),
    'x-bridge-hook-secret': discovery.hookSecret,
    'x-bridge-hook-source': source ?? HOOK_SOURCES[discovery.clientId] ?? '',
  };
}

function callerTicketAuth(discovery, callerSessionId, toolName = 'dsh_quote_session') {
  const callerTicket = issueCallerTicket({
    hookSecret: discovery.hookSecret,
    bootId: discovery.bootId,
    callerSessionId,
    toolName,
  });
  return { ...auth(discovery.readSecret), 'x-bridge-caller-ticket': callerTicket };
}

function readDiscovery(server) {
  return JSON.parse(fs.readFileSync(server.discoveryFiles.agy, 'utf8'));
}

async function startBridge(t, options = {}) {
  const root = mkTemp('bridge');
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(root, 'discovery'),
    jobsRoot: path.join(root, 'jobs'),
    healthFile: path.join(root, 'bridge-health.json'),
    ...options,
  });
  t.after(async () => {
    try {
      await server.close();
    } catch {
      /* best-effort */
    }
  });
  return { server, root, discovery: readDiscovery(server) };
}

function writeAgySession(root, sessionId, prompt, reply, cwd) {
  const logs = path.join(root, 'agy-brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const records = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>${prompt}</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":${JSON.stringify(cwd)}}</ADDITIONAL_METADATA>`,
    },
    { step_index: 1, source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', content: 'host noise', cwd },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: reply, thinking: 'internal' },
  ];
  fs.writeFileSync(
    path.join(logs, 'transcript_full.jsonl'),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

function dialogueOptions(root) {
  return {
    agyBrainRoot: path.join(root, 'agy-brain'),
    dialogueArchiveRoot: path.join(root, 'archive'),
    codexSessionsRoot: path.join(root, 'codex-sessions'),
    dshSessionsRoot: path.join(root, 'dsh-sessions'),
    dialogueProviders: ['agy', 'dsh'],
  };
}

/* ------------------------------------------------------------------ *
 * 1. Dialogue allow roots never enter the exec boundary
 * ------------------------------------------------------------------ */

test('DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS only enters dialogueRoots, never exec', async (t) => {
  const wsMain = mkTemp('ws-main');
  const docsRoot = mkTemp('docs-root');
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const root = mkTemp('env-root');
  writeAgySession(root, sessionId, '白名单问题', '白名单回答', docsRoot);

  const previous = process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS = docsRoot;
  try {
    const { server, discovery } = await startBridge(t, {
      allowedWorkspaces: [wsMain],
      ...dialogueOptions(root),
      dialogueProviders: ['agy'],
    });

    assert.equal(
      server.workspacePolicy.listExecRoots().some((root) => samePath(root, docsRoot)),
      false,
      'dialogue allow root must not enter execRoots',
    );
    assert.equal(
      server.workspacePolicy.listDialogueRoots().some((root) => samePath(root, docsRoot)),
      true,
      'dialogue allow root must land in dialogueRoots',
    );

    const quoted = await requestJson(`${server.url}/bridge/quote`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { sessionId, provider: 'agy', view: 'dialogue' },
    });
    assert.equal(quoted.status, 200, quoted.text);
    assert.equal(quoted.json.ok, true);
    assert.match(quoted.json.text, /白名单回答/);

    const execDenied = await requestJson(`${server.url}/bridge/exec`, {
      method: 'POST',
      headers: auth(discovery.execSecret),
      body: {
        command: process.execPath,
        args: ['--version'],
        cwd: docsRoot,
        callerSessionId: 'caller-dialogue-allow',
      },
    });
    assert.equal(execDenied.status, 403, execDenied.text);
    assert.equal(execDenied.json.ok, false);
    assert.equal(execDenied.json.recoverable, true);
    assert.equal(execDenied.json.code, 'WORKSPACE_NOT_ALLOWED');
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
    else process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS = previous;
  }
});

/* ------------------------------------------------------------------ *
 * 2. Project markers no longer implicitly register an exec workspace
 * ------------------------------------------------------------------ */

test('hasProjectMarker directories are not implicitly registered or executed', async (t) => {
  const wsMain = mkTemp('ws-main-marker');
  const markerDir = mkTemp('marked-project');
  fs.writeFileSync(path.join(markerDir, 'package.json'), '{"name":"marked"}\n', 'utf8');
  fs.writeFileSync(path.join(markerDir, 'README.md'), '# marked\n', 'utf8');
  fs.mkdirSync(path.join(markerDir, '.git'), { recursive: true });

  const consulted = [];
  const agyDriver = {
    probe: async () => ({ available: true, provider: 'agy' }),
    consult: async (options) => {
      consulted.push(options);
      return { ok: true, provider: 'agy', text: 'should not run' };
    },
    review: async () => ({ ok: true, provider: 'agy' }),
  };

  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    agyDriver,
  });

  const execDenied = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: markerDir,
      callerSessionId: 'caller-marker-exec',
    },
  });
  assert.equal(execDenied.status, 403, execDenied.text);
  assert.equal(execDenied.json.ok, false);
  assert.equal(execDenied.json.recoverable, true);
  assert.equal(execDenied.json.code, 'WORKSPACE_NOT_ALLOWED');
  assert.equal(server.store.hasWorkspace(markerDir), false);
  assert.equal(
    server.workspacePolicy.listExecRoots().some((root) => samePath(root, markerDir)),
    false,
  );

  const consultDenied = await requestJson(`${server.url}/bridge/peer/agy/consult`, {
    method: 'POST',
    headers: auth(discovery.consultSecret),
    body: {
      cwd: markerDir,
      prompt: 'read marked project',
      hopDepth: 0,
      callerSessionId: 'caller-marker-consult',
    },
  });
  assert.equal(consultDenied.status, 403, consultDenied.text);
  assert.equal(consultDenied.json.code, 'WORKSPACE_NOT_ALLOWED');
  assert.equal(consulted.length, 0, 'marker-only project must never reach the driver');
  assert.equal(server.store.hasWorkspace(markerDir), false);

  const status = await requestJson(`${server.url}/bridge/status`, {
    headers: auth(discovery.readSecret),
  });
  assert.equal(status.status, 200);
  assert.equal(
    status.json.workspaces.some((root) => samePath(root, markerDir)),
    false,
  );
});

/* ------------------------------------------------------------------ *
 * 3. D1 UserIntentSessionGrant: popup-free single-session quote, no exec pollution
 * ------------------------------------------------------------------ */

test('D1 intent-grant unlocks one session dialogue/evidence view without touching execRoots', async (t) => {
  const wsMain = mkTemp('ws-main-d1');
  const wsOther = mkTemp('other-workspace');
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const root = mkTemp('d1-root');
  writeAgySession(root, sessionId, '跨区问题', '跨区回答', wsOther);

  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    ...dialogueOptions(root),
  });

  const beforeExecRoots = server.workspacePolicy.listExecRoots().map((rootPath) => canonical(rootPath));

  // No user intent yet: cross-workspace quote is refused with a host challenge.
  const denied = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: {
      sessionId,
      provider: 'agy',
      view: 'dialogue',
      callerSessionId: 'caller-session-1',
    },
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(typeof denied.json.challengeId, 'string');
  assert.equal(denied.json.grantToken, undefined, 'model must never receive a redeemable grantToken');

  const destination = '43214321-1111-4111-8111-111111111111';
  const register = ids => requestJson(server.url + '/v1/dialogue/intent-grant', {
    method: 'POST', headers: hookAuth(discovery, 'agy-handoff'),
    body: { source:'agy-handoff', callerSessionId:destination, targetSessionIds:ids },
  });
  assert.equal((await register([sessionId, destination])).status, 403);
  assert.equal((await register([sessionId.slice(0,8)])).status, 403);
  assert.equal((await register([destination])).status, 403);
  assert.equal((await register([sessionId])).status, 200);
  const read = (caller, view) => requestJson(server.url + '/bridge/quote', {
    method:'POST', headers:callerTicketAuth(discovery, caller),
    body:{sessionId, provider:'agy', view, lastTurns:1},
  });
  const last = await read(destination,'dialogue');
  assert.equal(last.status,200,last.text);
  assert.equal(last.json.accessMode,'user-intent-session-grant');
  assert.deepEqual(last.json.returnedRange,{fromTurn:2,toTurn:2});
  assert.equal((await read(destination,'evidence')).status,403);
  assert.equal((await read('unrelated','dialogue')).status,403);

  // Hook registers explicit user intent for the single session via an >=8 char prefix.
  const intent = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: hookAuth(discovery, 'agy-pre-invocation'),
    body: {
      callerSessionId: 'caller-session-1',
      targetSessionIds: [sessionId.slice(0, 8)],
      source: 'agy-pre-invocation',
    },
  });
  assert.equal(intent.status, 200, intent.text);
  assert.equal(intent.json.ok, true);
  assert.equal(intent.json.scope, 'dialogue-session-only');
  assert.equal(intent.json.granted.length, 1);
  assert.equal(intent.json.granted[0].targetSessionId, sessionId);

  // Direct popup-free read for dialogue and evidence views.
  const quoted = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: callerTicketAuth(discovery, 'caller-session-1'),
    body: { sessionId, provider: 'agy', view: 'dialogue', callerSessionId: 'caller-session-1' },
  });
  assert.equal(quoted.status, 200, quoted.text);
  assert.equal(quoted.json.ok, true);
  assert.equal(quoted.json.accessMode, 'user-intent-session-grant');
  assert.match(quoted.json.text, /跨区问题/);
  assert.match(quoted.json.text, /跨区回答/);

  const evidence = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: callerTicketAuth(discovery, 'caller-session-1'),
    body: {
      sessionId,
      provider: 'agy',
      view: 'evidence',
      turn: 1,
      maxChars: 300,
      callerSessionId: 'caller-session-1',
    },
  });
  assert.equal(evidence.status, 200, evidence.text);
  assert.equal(evidence.json.ok, true);
  assert.equal(evidence.json.view, 'evidence');

  // Another caller session cannot ride the grant.
  const wrongCaller = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: callerTicketAuth(discovery, 'caller-session-2'),
    body: { sessionId, provider: 'agy', view: 'dialogue', callerSessionId: 'caller-session-2' },
  });
  assert.equal(wrongCaller.status, 403, wrongCaller.text);
  assert.equal(wrongCaller.json.ok, false);

  // D1 never widens file exec/read roots or the persisted workspace list.
  const afterExecRoots = server.workspacePolicy.listExecRoots().map((rootPath) => canonical(rootPath));
  assert.deepEqual(afterExecRoots, beforeExecRoots);
  assert.equal(server.store.hasWorkspace(wsOther), false);
  assert.equal(server.workspacePolicy.listDialogueRoots().length, 0);
});

/* ------------------------------------------------------------------ *
 * 4. challengeId cannot be model self-signed; workspace grant is dialogue-only
 * ------------------------------------------------------------------ */

test('challengeId requires trusted host channel; grantMode workspace only writes dialogueRoots', async (t) => {
  const wsMain = mkTemp('ws-main-challenge');
  const wsOther = mkTemp('other-dialogue-root');
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const root = mkTemp('challenge-root');
  writeAgySession(root, sessionId, '挑战问题', '挑战回答', wsOther);
  const hostSecret = 'host-only-secret-for-p0b-tests';

  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    hostConfirmationSecret: hostSecret,
    ...dialogueOptions(root),
  });

  const denied = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: { sessionId, provider: 'agy', view: 'dialogue', callerSessionId: 'caller-challenge' },
  });
  assert.equal(denied.status, 403, denied.text);
  const challengeId = denied.json.challengeId;
  assert.equal(typeof challengeId, 'string');
  assert.ok(challengeId.length > 8);

  // Model/client secrets are not the trusted host channel.
  const modelConfirm = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: { challengeId, decision: 'allow' },
  });
  assert.equal(modelConfirm.status, 403, modelConfirm.text);
  assert.equal(modelConfirm.json.code, 'CHALLENGE_UNTRUSTED_CHANNEL');

  const forgedHeader = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: { ...auth(discovery.readSecret), 'x-bridge-host-secret': discovery.readSecret },
    body: { challengeId, decision: 'allow' },
  });
  assert.equal(forgedHeader.status, 403);
  assert.equal(forgedHeader.json.code, 'CHALLENGE_UNTRUSTED_CHANNEL');

  // Client-submitted redeem fields are rejected on quote as well.
  for (const field of ['grantToken', 'challengeId', 'confirmationId']) {
    const redeem = await requestJson(`${server.url}/bridge/quote`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { sessionId, provider: 'agy', view: 'dialogue', [field]: challengeId },
    });
    assert.equal(redeem.status, 403, `${field}: ${redeem.text}`);
    assert.equal(redeem.json.code, 'QUOTE_GRANT_INVALID');
  }

  // Trusted host UI confirms with grantMode workspace.
  const hostConfirm = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: { 'x-bridge-host-secret': hostSecret },
    body: { challengeId, decision: 'allow', grantMode: 'workspace' },
  });
  assert.equal(hostConfirm.status, 200, hostConfirm.text);
  assert.equal(hostConfirm.json.ok, true);
  assert.equal(hostConfirm.json.dialogueRoot, true);

  assert.equal(
    server.workspacePolicy.listDialogueRoots().some((rootPath) => samePath(rootPath, wsOther)),
    true,
    'workspace grant must add the root to dialogueRoots',
  );
  assert.equal(
    server.workspacePolicy.listExecRoots().some((rootPath) => samePath(rootPath, wsOther)),
    false,
    'workspace grant must never add the root to execRoots',
  );
  assert.equal(server.store.hasWorkspace(wsOther), false);
  assert.equal(
    server.store.listDialogueRoots().some((rootPath) => samePath(rootPath, wsOther)),
    true,
  );

  // Replay is atomically rejected, and the now-authorized quote reads without a popup.
  const replay = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: { 'x-bridge-host-secret': hostSecret },
    body: { challengeId, decision: 'allow', grantMode: 'workspace' },
  });
  assert.equal(replay.status, 403);

  const quoted = await requestJson(`${server.url}/bridge/quote`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: { sessionId, provider: 'agy', view: 'dialogue' },
  });
  assert.equal(quoted.status, 200, quoted.text);
  assert.equal(quoted.json.ok, true);
  assert.match(quoted.json.text, /挑战回答/);
});

/* ------------------------------------------------------------------ *
 * 5. D4: unregistered exec -> host confirmation -> session exec lease
 * ------------------------------------------------------------------ */

test('exec on an unregistered slug dir requires host-confirmed SessionExecLease', async (t) => {
  const wsMain = mkTemp('ws-main-d4');
  const slugDir = mkTemp('slug-project');
  const hostSecret = 'host-only-secret-for-p0b-exec';
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    hostConfirmationSecret: hostSecret,
  });

  const first = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: slugDir,
      callerSessionId: 'caller-exec-1',
    },
  });
  assert.equal(first.status, 403, first.text);
  assert.equal(first.json.ok, false);
  assert.equal(first.json.code, 'WORKSPACE_NOT_ALLOWED');
  assert.equal(first.json.recoverable, true);
  assert.equal(typeof first.json.challengeId, 'string');
  assert.equal(first.json.actionRequired, 'CONFIRM_IN_HOST_UI');
  assert.equal(first.json.exitCode, undefined, 'denied exec must not run');

  // Model self-confirmation is rejected and does not consume the challenge.
  const selfConfirm = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: { challengeId: first.json.challengeId, decision: 'allow' },
  });
  assert.equal(selfConfirm.status, 403);
  assert.equal(selfConfirm.json.code, 'CHALLENGE_UNTRUSTED_CHANNEL');

  // Still blocked after the failed self-confirm attempt.
  const stillBlocked = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: slugDir,
      callerSessionId: 'caller-exec-1',
    },
  });
  assert.equal(stillBlocked.status, 403);

  // Host confirms once -> session exec lease.
  const confirmed = await requestJson(`${server.url}/v1/workspace/challenge/confirm`, {
    method: 'POST',
    headers: { 'x-bridge-host-secret': hostSecret },
    body: { challengeId: first.json.challengeId, decision: 'allow' },
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.ok, true);
  assert.equal(confirmed.json.permission, 'exec');
  assert.equal(typeof confirmed.json.leaseId, 'string');
  assert.equal(samePath(confirmed.json.workspaceRoot, slugDir), true);

  const allowed = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: slugDir,
      callerSessionId: 'caller-exec-1',
    },
  });
  assert.notEqual(allowed.status, 403, allowed.text);
  assert.notEqual(allowed.json?.code, 'WORKSPACE_NOT_ALLOWED');
  if (allowed.status === 200) {
    assert.equal(allowed.json.ok, true);
    assert.equal(allowed.json.exitCode, 0);
  } else {
    // Some confined test sandboxes deny child_process spawn with EPERM; the
    // authorization/lease step still succeeded (it is not a permission denial).
    assert.equal(allowed.json.ok, false);
    assert.equal(allowed.json.code, 'EXEC_SPAWN_ERROR');
  }

  // Session lease never pollutes permanent exec roots or the workspace list.
  assert.equal(
    server.workspacePolicy.listExecRoots().some((rootPath) => samePath(rootPath, slugDir)),
    false,
  );
  assert.equal(server.store.hasWorkspace(slugDir), false);
});

/* ------------------------------------------------------------------ *
 * 6. Peer/exec job ownership + session client ownership
 * ------------------------------------------------------------------ */

test('peer/exec job lookup and session send/cancel enforce caller client ownership', async (t) => {
  const wsMain = mkTemp('ws-main-owner');
  const codexDriver = {
    probe: async () => ({ available: true, provider: 'codex' }),
    consult: async () => ({ ok: true, provider: 'codex', action: 'consult', text: 'peer done' }),
    review: async () => ({ ok: true, provider: 'codex', action: 'review', text: 'review done' }),
    getConsultJob: () => ({ ok: false, code: 'JOB_NOT_FOUND' }),
  };
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    codexDriver,
  });
  const agySecrets = server.clients.agy;
  const codexSecrets = server.clients.codex;

  // Submit an async peer job as client "agy".
  const submitted = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: auth(agySecrets.consultSecret),
    body: {
      async: true,
      cwd: wsMain,
      prompt: 'owned peer job',
      hopDepth: 0,
      callerSessionId: 'caller-owner',
    },
  });
  assert.equal(submitted.status, 200, submitted.text);
  const peerJobId = submitted.json.jobId;
  assert.equal(typeof peerJobId, 'string');
  assert.ok(peerJobId.length > 0);

  // Cross-client (codex secret) status / wait / cancel are denied.
  for (const route of ['status', 'wait', 'cancel']) {
    const denied = await requestJson(`${server.url}/bridge/peer/codex/${route}`, {
      method: 'POST',
      headers: auth(codexSecrets.consultSecret),
      body: { jobId: peerJobId, timeoutMs: 10, callerSessionId: 'caller-owner' },
    });
    assert.equal(denied.status, 403, `${route}: ${denied.text}`);
    assert.equal(denied.json.code, 'JOB_OWNERSHIP_DENIED');
  }

  // Same-client (agy) status still works.
  const ownStatus = await requestJson(`${server.url}/bridge/peer/codex/status`, {
    method: 'POST',
    headers: auth(agySecrets.consultSecret),
    body: { jobId: peerJobId, callerSessionId: 'caller-owner' },
  });
  assert.equal(ownStatus.status, 200, ownStatus.text);
  assert.equal(ownStatus.json.ok, true);

  // Session ownership: create an agy-owned session, then deny codex send/cancel.
  const created = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: auth(agySecrets.execSecret),
    body: {
      cwd: wsMain,
      workspaceRoot: wsMain,
      threadOrConvId: 'owner-conv-1',
      title: 'owned',
      callerSessionId: 'caller-owner',
    },
  });
  assert.equal(created.status, 200, created.text);
  const sessionId = created.json.sessionId;
  assert.equal(typeof sessionId, 'string');

  for (const route of ['send', 'cancel']) {
    const denied = await requestJson(`${server.url}/bridge/session/${route}`, {
      method: 'POST',
      headers: auth(codexSecrets.execSecret),
      body: { sessionId, text: 'nope', reason: 'nope', callerSessionId: 'caller-owner' },
    });
    assert.equal(denied.status, 403, `${route}: ${denied.text}`);
    assert.equal(denied.json.code, 'SESSION_CLIENT_MISMATCH');
  }
  const ownSend = await requestJson(`${server.url}/bridge/session/send`, {
    method: 'POST',
    headers: auth(agySecrets.execSecret),
    body: { sessionId, text: 'own message', callerSessionId: 'caller-owner' },
  });
  assert.equal(ownSend.status, 200, ownSend.text);

  // Exec job ownership: submit async exec as agy, then query as codex.
  const execSubmitted = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(agySecrets.execSecret),
    body: {
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30)'],
      cwd: wsMain,
      async: true,
      callerSessionId: 'caller-owner',
    },
  });
  assert.equal(execSubmitted.status, 200, execSubmitted.text);
  const execJobId = execSubmitted.json.jobId;
  assert.equal(typeof execJobId, 'string');

  const statusPath = `${server.url}/v1/exec/status`;
  const foreignExecStatus = await requestJson(statusPath, {
    method: 'POST',
    headers: auth(codexSecrets.readSecret),
    body: { jobId: execJobId, callerSessionId: 'caller-owner' },
  });
  assert.equal(foreignExecStatus.status, 403, foreignExecStatus.text);
  assert.equal(foreignExecStatus.json.code, 'JOB_OWNERSHIP_DENIED');

  const ownExecStatus = await requestJson(statusPath, {
    method: 'POST',
    headers: auth(agySecrets.readSecret),
    body: { jobId: execJobId, callerSessionId: 'caller-owner' },
  });
  assert.equal(ownExecStatus.status, 200, ownExecStatus.text);
  assert.equal(ownExecStatus.json.ok, true);

  const foreignExecClaim = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(codexSecrets.execSecret),
    body: { jobId: execJobId, callerSessionId: 'caller-owner' },
  });
  assert.equal(foreignExecClaim.status, 403);
  assert.equal(foreignExecClaim.json.code, 'JOB_OWNERSHIP_DENIED');
});

/* ------------------------------------------------------------------ *
 * 7. Longest legal ancestor matching allows subdirectories + chunk policy
 * ------------------------------------------------------------------ */

test('registered parent workspace allows child dirs via longest ancestor; chunks pass policy too', async (t) => {
  const wsParent = mkTemp('ws-parent');
  const child = path.join(wsParent, 'src', 'nested');
  fs.mkdirSync(child, { recursive: true });
  const outside = mkTemp('outside-sibling');
  const { server, discovery } = await startBridge(t, { allowedWorkspaces: [wsParent] });

  const verdict = server.workspacePolicy.authorizePath({
    permission: 'exec',
    targetPath: child,
    cwd: child,
    caller: { bootId: server.bootId, clientId: 'agy', callerSessionId: 'caller-ancestor' },
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.matchedRoot !== undefined && samePath(verdict.matchedRoot, wsParent), true);

  const ok = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: child,
      callerSessionId: 'caller-ancestor',
    },
  });
  assert.notEqual(ok.status, 403, ok.text);
  if (ok.status === 200) {
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.exitCode, 0);
  } else {
    // Confined test sandboxes may deny child_process spawn (EPERM); the
    // longest-ancestor authorization step still passed (not a 403 denial).
    assert.equal(ok.json.ok, false);
    assert.equal(ok.json.code, 'EXEC_SPAWN_ERROR');
  }

  const denied = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      command: process.execPath,
      args: ['--version'],
      cwd: outside,
      callerSessionId: 'caller-ancestor',
    },
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.recoverable, true);

  // Chunk cwd override outside the boundary is rejected before session creation.
  const chunkDenied = await requestJson(`${server.url}/bridge/chunks/dispatch`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      cwd: wsParent,
      callerSessionId: 'caller-ancestor',
      chunks: [
        {
          chunkId: 'bad',
          ownedFiles: ['bad.mjs'],
          verifyCmd: 'node --check bad.mjs',
          cwd: outside,
          prompt: 'should not dispatch',
        },
      ],
    },
  });
  assert.equal(chunkDenied.status, 403, chunkDenied.text);
  assert.equal(chunkDenied.json.ok, false);
  assert.equal(chunkDenied.json.code, 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(chunkDenied.json.recoverable, true);
  assert.deepEqual(chunkDenied.json.targets, []);

  // A chunk under an authorized subdirectory dispatches normally.
  const chunkAllowed = await requestJson(`${server.url}/bridge/chunks/dispatch`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: {
      cwd: child,
      callerSessionId: 'caller-ancestor',
      chunks: [
        {
          chunkId: 'good',
          ownedFiles: ['good.mjs'],
          verifyCmd: 'node --check good.mjs',
          prompt: 'dispatch ok',
        },
      ],
    },
  });
  assert.equal(chunkAllowed.status, 200, chunkAllowed.text);
  assert.equal(chunkAllowed.json.ok, true);
  assert.equal(chunkAllowed.json.targets.length, 1);
});

/* ------------------------------------------------------------------ *
 * 8. Credential-free /v1/health + atomic snapshot file + probe timeout
 * ------------------------------------------------------------------ */

test('/v1/health and the health snapshot are credential-free, no secrets on disk', async (t) => {
  const wsMain = mkTemp('ws-main-health');
  const { server } = await startBridge(t, { allowedWorkspaces: [wsMain] });

  const health = await requestJson(`${server.url}/v1/health`);
  assert.equal(health.status, 200, health.text);
  assert.equal(health.json.reachable, true);
  assert.equal(health.json.bootId, server.bootId);
  assert.equal(health.json.policyVersion, POLICY_VERSION);
  assert.equal(health.json.capabilities.L0.Transport.status, 'ready');
  assert.equal(health.json.capabilities.L0.WorkspacePolicy.status, 'ready');
  assert.equal(health.json.existsOnDisk, undefined);

  const snapshotFile = server.healthFile;
  assert.ok(typeof snapshotFile === 'string' && snapshotFile !== '');
  assert.equal(fs.existsSync(snapshotFile), true, 'snapshot must be written during startup');
  const raw = fs.readFileSync(snapshotFile, 'utf8');
  const snapshot = JSON.parse(raw);
  assert.equal(snapshot.reachable, true);
  assert.equal(snapshot.bootId, server.bootId);
  assert.equal(typeof snapshot.expiresAt, 'number');
  assert.equal(snapshot.capabilities.L0.Transport.status, 'ready');

  // Neither the HTTP payload nor the snapshot file may contain any secret.
  const secrets = Object.values(server.clients).flatMap((record) => [
    record.readSecret,
    record.consultSecret,
    record.execSecret,
  ]);
  for (const secret of secrets) {
    assert.equal(JSON.stringify(health.json).includes(secret), false, 'health route leaked a secret');
    assert.equal(raw.includes(secret), false, 'health snapshot file leaked a secret');
  }
  assert.equal(raw.includes('lastError'), false, 'snapshot must not carry raw errors');
});

test('hanging driver probe is bounded by withTimeoutProbe instead of blocking status', async (t) => {
  const wsMain = mkTemp('ws-main-probe');
  const hangingDriver = {
    probe: () => new Promise(() => {}),
    consult: async () => ({ ok: true, provider: 'codex' }),
    review: async () => ({ ok: true, provider: 'codex' }),
  };
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    codexDriver: hangingDriver,
    driverProbeTimeoutMs: 80,
  });
  const startedAt = Date.now();
  const status = await requestJson(`${server.url}/bridge/status`, {
    headers: auth(discovery.readSecret),
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.drivers.codex.available, false);
  assert.equal(status.json.drivers.codex.reason, 'PROBE_TIMEOUT');
  assert.ok(elapsed < 4000, `status must not hang on a stuck driver probe (elapsed=${elapsed}ms)`);
});

/* ------------------------------------------------------------------ *
 * 9. Read-only exec status never consumes a one-shot exec ticket
 * ------------------------------------------------------------------ */

test('exec status queries do not consume a one-shot exec ticket', async (t) => {
  const wsMain = mkTemp('ws-main-ticket');
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    requireServerTicket: true,
  });

  const submitTicket = server.issueExecTicket({ scope: 'exec' });
  const submitted = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(discovery.execSecret), 'x-exec-ticket': submitTicket.ticket },
    body: {
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 80)'],
      cwd: wsMain,
      async: true,
      callerSessionId: 'caller-ticket',
    },
  });
  assert.equal(submitted.status, 200, submitted.text);
  const jobId = submitted.json.jobId;
  assert.equal(typeof jobId, 'string');

  // Status via /v1/exec/status needs no ticket at all.
  const statusNoTicket = await requestJson(`${server.url}/v1/exec/status`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: { jobId, callerSessionId: 'caller-ticket' },
  });
  assert.equal(statusNoTicket.status, 200, statusNoTicket.text);
  assert.equal(statusNoTicket.json.ok, true);

  // Status via /bridge/exec (legacy dsh_exec jobId lookup) also skips tickets.
  const legacyStatus = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: { jobId, callerSessionId: 'caller-ticket' },
  });
  assert.equal(legacyStatus.status, 200, legacyStatus.text);

  // A status query carrying a ticket must not consume it.
  const reusable = server.issueExecTicket({ scope: 'exec' });
  const statusWithTicket = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(discovery.execSecret), 'x-exec-ticket': reusable.ticket },
    body: { jobId, callerSessionId: 'caller-ticket' },
  });
  assert.equal(statusWithTicket.status, 200, statusWithTicket.text);

  // Use a nonexistent script so the engine rejects before spawning (works even
  // in confined sandboxes), while still proving the ticket gate accepted it.
  const realExec = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(discovery.execSecret), 'x-exec-ticket': reusable.ticket },
    body: {
      file: path.join(wsMain, 'missing-script.mjs'),
      cwd: wsMain,
      callerSessionId: 'caller-ticket',
    },
  });
  assert.notEqual(realExec.status, 403, realExec.text);
  assert.equal(realExec.json.ok, false);
  assert.notEqual(realExec.json.code, 'EXEC_TICKET_REQUIRED');

  // The same ticket is now spent for a real execution attempt.
  const spent = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(discovery.execSecret), 'x-exec-ticket': reusable.ticket },
    body: {
      file: path.join(wsMain, 'missing-script.mjs'),
      cwd: wsMain,
      callerSessionId: 'caller-ticket',
    },
  });
  assert.equal(spent.status, 403, spent.text);
  assert.equal(spent.json.code, 'EXEC_TICKET_REQUIRED');
});

/* ------------------------------------------------------------------ *
 * 10. R1: readonly routes consume the caller's D4 Session Read Lease
 * ------------------------------------------------------------------ */

test('R1 readonly routes include caller D4 read lease roots and verified default cwd', async (t) => {
  const wsMain = mkTemp('ws-r1-main');
  const slugDir = mkTemp('slug-r1');
  fs.writeFileSync(path.join(slugDir, 'note.txt'), 'r1-lease-needle\n', 'utf8');
  fs.writeFileSync(path.join(wsMain, 'main.txt'), 'r1-main-needle\n', 'utf8');
  const { server, discovery } = await startBridge(t, { allowedWorkspaces: [wsMain] });

  const hostContext = { channel: server.workspacePolicy.trustedHostChannel, verified: true };
  const issued = server.workspacePolicy.issueSessionReadLease({
    bootId: server.bootId,
    clientId: 'agy',
    callerSessionId: 'caller-r1',
    workspaceRoot: slugDir,
    hostContext,
    ttlMs: 60_000,
  });
  assert.equal(issued.ok, true, JSON.stringify(issued));

  // The lease root is readable only for the exact caller session.
  const read = await requestJson(`${server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: {
      callerSessionId: 'caller-r1',
      cwd: slugDir,
      items: [{ path: 'note.txt' }],
    },
  });
  assert.equal(read.status, 200, read.text);
  assert.match(read.json.items[0].content, /r1-lease-needle/);

  const otherSession = await requestJson(`${server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: {
      callerSessionId: 'caller-r1-other',
      cwd: slugDir,
      items: [{ path: 'note.txt' }],
    },
  });
  assert.equal(otherSession.status, 403, otherSession.text);

  // Search uses the same lease roots; omitted cwd resolves via verified workspaceRoot.
  const search = await requestJson(`${server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: {
      callerSessionId: 'caller-r1',
      workspaceRoot: slugDir,
      queries: [{ pattern: 'r1-lease-needle' }],
    },
  });
  assert.equal(search.status, 200, search.text);
  assert.ok(search.json.queries[0].totalMatches >= 1, search.text);

  // A verified workspaceRoot inside the permanent read domain also supplies defaultCwd.
  const mainSearch = await requestJson(`${server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: {
      callerSessionId: 'caller-r1',
      workspaceRoot: wsMain,
      queries: [{ pattern: 'r1-main-needle' }],
    },
  });
  assert.equal(mainSearch.status, 200, mainSearch.text);
  assert.ok(mainSearch.json.queries[0].totalMatches >= 1, mainSearch.text);
});

/* ------------------------------------------------------------------ *
 * 11. R2: cross-session / expired leases never leak read roots
 * ------------------------------------------------------------------ */

test('R2 D4 read leases are isolated by session, client, expiry and drop out of read roots', async (t) => {
  const wsMain = mkTemp('ws-r2-main');
  const slugDir = mkTemp('slug-r2');
  fs.writeFileSync(path.join(slugDir, 'note.txt'), 'r2-lease-needle\n', 'utf8');
  const { server, discovery } = await startBridge(t, { allowedWorkspaces: [wsMain] });
  const codexSecrets = server.clients.codex;
  const hostContext = { channel: server.workspacePolicy.trustedHostChannel, verified: true };

  const active = server.workspacePolicy.issueSessionReadLease({
    bootId: server.bootId,
    clientId: 'agy',
    callerSessionId: 'caller-r2-a',
    workspaceRoot: slugDir,
    hostContext,
    ttlMs: 60_000,
  });
  assert.equal(active.ok, true, JSON.stringify(active));
  const expired = server.workspacePolicy.issueSessionReadLease({
    bootId: server.bootId,
    clientId: 'agy',
    callerSessionId: 'caller-r2-expired',
    workspaceRoot: slugDir,
    hostContext,
    ttlMs: 1,
  });
  assert.equal(expired.ok, true, JSON.stringify(expired));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const request = (headers, callerSessionId) =>
    requestJson(`${server.url}/bridge/readonly/read-batch`, {
      method: 'POST',
      headers,
      body: {
        callerSessionId,
        cwd: slugDir,
        items: [{ path: 'note.txt' }],
      },
    });

  const owner = await request(auth(discovery.readSecret), 'caller-r2-a');
  assert.equal(owner.status, 200, owner.text);

  const crossSession = await request(auth(discovery.readSecret), 'caller-r2-b');
  assert.equal(crossSession.status, 403, crossSession.text);

  const expiredResult = await request(auth(discovery.readSecret), 'caller-r2-expired');
  assert.equal(expiredResult.status, 403, expiredResult.text);

  const crossClient = await request(auth(codexSecrets.readSecret), 'caller-r2-a');
  assert.equal(crossClient.status, 403, crossClient.text);

  // Root list helper itself also excludes expired/foreign leases.
  const roots = server.getBridgeHealth({ cwd: slugDir });
  assert.equal(roots.workspaceAuthorized, false, 'lease root is not a permanent workspace');
});

/* ------------------------------------------------------------------ *
 * 12. R4: missing caller identity never downgrades to client-level
 * ------------------------------------------------------------------ */

test('R4 missing callerSessionId fails closed on exec/session/peer/readonly routes', async (t) => {
  const wsMain = mkTemp('ws-r4-main');
  fs.writeFileSync(path.join(wsMain, 'note.txt'), 'r4-needle\n', 'utf8');
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    codexDriver: {
      probe: async () => ({ available: true, provider: 'codex' }),
      consult: async () => ({ ok: true, provider: 'codex', text: 'should not run' }),
      review: async () => ({ ok: true, provider: 'codex' }),
    },
  });

  const execMissing = await requestJson(`${server.url}/bridge/exec`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: { command: process.execPath, args: ['--version'], cwd: wsMain },
  });
  assert.equal(execMissing.status, 403, execMissing.text);
  assert.equal(execMissing.json.code, 'CALLER_SESSION_REQUIRED');

  const sessionMissing = await requestJson(`${server.url}/bridge/session/create`, {
    method: 'POST',
    headers: auth(discovery.execSecret),
    body: { cwd: wsMain, workspaceRoot: wsMain, title: 'no identity' },
  });
  assert.equal(sessionMissing.status, 403, sessionMissing.text);
  assert.equal(sessionMissing.json.code, 'CALLER_SESSION_REQUIRED');

  const peerMissing = await requestJson(`${server.url}/bridge/peer/codex/consult`, {
    method: 'POST',
    headers: auth(discovery.consultSecret),
    body: { cwd: wsMain, prompt: 'no identity', hopDepth: 0 },
  });
  assert.equal(peerMissing.status, 403, peerMissing.text);
  assert.equal(peerMissing.json.code, 'CALLER_SESSION_REQUIRED');

  const readonlyMissing = await requestJson(`${server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: { cwd: wsMain, queries: [{ pattern: 'r4-needle' }] },
  });
  assert.equal(readonlyMissing.status, 403, readonlyMissing.text);
  assert.equal(readonlyMissing.json.code, 'CALLER_SESSION_REQUIRED');

  // Header-supplied identity is accepted as the trusted caller identity.
  const headerRead = await requestJson(`${server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: { ...auth(discovery.readSecret), 'x-bridge-caller-session': 'caller-r4-header' },
    body: { cwd: wsMain, queries: [{ pattern: 'r4-needle' }] },
  });
  assert.equal(headerRead.status, 200, headerRead.text);
});

/* ------------------------------------------------------------------ *
 * 13. R5: read secret alone cannot self-sign intent-grant
 * ------------------------------------------------------------------ */

test('R5 intent-grant requires trusted local Hook channel credential and source', async (t) => {
  const wsMain = mkTemp('ws-r5-main');
  const sessionId = '55555555-5555-4555-8555-555555555555';
  const root = mkTemp('r5-root');
  writeAgySession(root, sessionId, 'R5 问题', 'R5 回答', wsMain);
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    ...dialogueOptions(root),
  });

  const payload = {
    callerSessionId: 'caller-r5',
    targetSessionIds: [sessionId],
    source: 'agy-pre-invocation',
  };

  const readOnly = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: auth(discovery.readSecret),
    body: payload,
  });
  assert.equal(readOnly.status, 403, readOnly.text);
  assert.equal(readOnly.json.code, 'HOOK_CHANNEL_UNTRUSTED');

  const wrongSecret = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: {
      ...auth(discovery.readSecret),
      'x-bridge-hook-secret': 'f'.repeat(64),
      'x-bridge-hook-source': 'agy-pre-invocation',
    },
    body: payload,
  });
  assert.equal(wrongSecret.status, 403, wrongSecret.text);
  assert.equal(wrongSecret.json.code, 'HOOK_CHANNEL_UNTRUSTED');

  const missingSource = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: {
      ...auth(discovery.readSecret),
      'x-bridge-hook-secret': discovery.hookSecret,
    },
    body: payload,
  });
  assert.equal(missingSource.status, 403, missingSource.text);
  assert.equal(missingSource.json.code, 'HOOK_SOURCE_INVALID');

  const wrongSource = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: {
      ...auth(discovery.readSecret),
      'x-bridge-hook-secret': discovery.hookSecret,
      'x-bridge-hook-source': 'codex-user-prompt',
    },
    body: payload,
  });
  assert.equal(wrongSource.status, 403, wrongSource.text);
  assert.equal(wrongSource.json.code, 'HOOK_SOURCE_INVALID');

  const trusted = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: hookAuth(discovery, 'agy-pre-invocation'),
    body: payload,
  });
  assert.equal(trusted.status, 200, trusted.text);
  assert.equal(trusted.json.ok, true);
  assert.equal(trusted.json.granted[0].targetSessionId, sessionId);
});

/* ------------------------------------------------------------------ *
 * 14. R6: layered session dirs, unique prefix hit, ambiguous rejection
 * ------------------------------------------------------------------ */

test('R6 session prefix resolution scans layered dirs and rejects ambiguous prefixes', async (t) => {
  const wsMain = mkTemp('ws-r6-main');
  const uuid1 = 'deadbeef-1111-4111-8111-111111111111';
  const uuid2 = 'deadbeef-2222-4222-8222-222222222222';
  const root = mkTemp('r6-root');
  const dshRoot = path.join(root, 'dsh-sessions');
  const layered = path.join(dshRoot, '2026', '12', '29');
  fs.mkdirSync(layered, { recursive: true });
  fs.writeFileSync(path.join(layered, `${uuid1}.jsonl`), '{}\n', 'utf8');
  fs.writeFileSync(path.join(layered, `${uuid2}.jsonl`), '{}\n', 'utf8');
  fs.writeFileSync(path.join(root, 'archive-placeholder'), '');
  const { server, discovery } = await startBridge(t, {
    allowedWorkspaces: [wsMain],
    ...dialogueOptions(root),
    dialogueProviders: ['dsh'],
  });

  const ambiguous = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: hookAuth(discovery, 'agy-pre-invocation'),
    body: {
      callerSessionId: 'caller-r6',
      targetSessionIds: ['deadbeef'],
      source: 'agy-pre-invocation',
    },
  });
  assert.equal(ambiguous.status, 403, ambiguous.text);
  assert.equal(ambiguous.json.ok, false);
  assert.equal(ambiguous.json.rejected[0].code, 'SESSION_ID_AMBIGUOUS');

  const unique = await requestJson(`${server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: hookAuth(discovery, 'agy-pre-invocation'),
    body: {
      callerSessionId: 'caller-r6',
      targetSessionIds: [uuid1.slice(0, 12)],
      source: 'agy-pre-invocation',
    },
  });
  assert.equal(unique.status, 200, unique.text);
  assert.equal(unique.json.granted[0].targetSessionId, uuid1);
});

/* ------------------------------------------------------------------ *
 * 15. R7: workspaceAuthorized follows the request cwd
 * ------------------------------------------------------------------ */

test('R7 workspaceAuthorized is judged for the request cwd, not any registered root', async (t) => {
  const wsMain = mkTemp('ws-r7-main');
  const child = path.join(wsMain, 'src');
  fs.mkdirSync(child, { recursive: true });
  const outside = mkTemp('r7-outside');
  const { server } = await startBridge(t, { allowedWorkspaces: [wsMain] });

  const allowed = await requestJson(`${server.url}/v1/health?cwd=${encodeURIComponent(wsMain)}`);
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allowed.json.workspaceAuthorized, true);

  const childHealth = await requestJson(`${server.url}/v1/health?cwd=${encodeURIComponent(child)}`);
  assert.equal(childHealth.status, 200, childHealth.text);
  assert.equal(childHealth.json.workspaceAuthorized, true);

  const denied = await requestJson(`${server.url}/v1/health?cwd=${encodeURIComponent(outside)}`);
  assert.equal(denied.status, 200, denied.text);
  assert.equal(denied.json.workspaceAuthorized, false);

  assert.equal(server.getBridgeHealth({ cwd: wsMain }).workspaceAuthorized, true);
  assert.equal(server.getBridgeHealth({ cwd: outside }).workspaceAuthorized, false);
});

/* ------------------------------------------------------------------ *
 * 16. D1: full UUID grant, cross-session isolation, restart invalidation
 * ------------------------------------------------------------------ */

test('D1 full UUID grant, cross-session isolation and bootId change invalidation', async (t) => {
  const wsMain = mkTemp('ws-d1-restart');
  const wsOther = mkTemp('d1-restart-other');
  const sessionId = '66666666-6666-4666-8666-666666666666';
  const root = mkTemp('d1-restart-root');
  writeAgySession(root, sessionId, '重启前问题', '重启前回答', wsOther);
  const options = {
    allowedWorkspaces: [wsMain],
    ...dialogueOptions(root),
    dialogueProviders: ['agy'],
  };

  const first = await startBridge(t, options);
  const grant = await requestJson(`${first.server.url}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: hookAuth(first.discovery, 'agy-pre-invocation'),
    body: {
      callerSessionId: 'caller-d1-full',
      targetSessionIds: [sessionId],
      source: 'agy-pre-invocation',
    },
  });
  assert.equal(grant.status, 200, grant.text);
  assert.equal(grant.json.granted[0].targetSessionId, sessionId);

  const ownQuote = await requestJson(`${first.server.url}/bridge/quote`, {
    method: 'POST',
    headers: callerTicketAuth(first.discovery, 'caller-d1-full'),
    body: {
      sessionId,
      provider: 'agy',
      view: 'dialogue',
      callerSessionId: 'caller-d1-full',
    },
  });
  assert.equal(ownQuote.status, 200, ownQuote.text);
  assert.equal(ownQuote.json.accessMode, 'user-intent-session-grant');

  const otherQuote = await requestJson(`${first.server.url}/bridge/quote`, {
    method: 'POST',
    headers: callerTicketAuth(first.discovery, 'caller-d1-other'),
    body: {
      sessionId,
      provider: 'agy',
      view: 'dialogue',
      callerSessionId: 'caller-d1-other',
    },
  });
  assert.equal(otherQuote.status, 403, otherQuote.text);

  // Restart: a new bridge has a different bootId and no grantees survive.
  await first.server.close();
  const second = await startBridge(t, options);
  assert.notEqual(second.server.bootId, first.server.bootId);

  const afterRestart = await requestJson(`${second.server.url}/bridge/quote`, {
    method: 'POST',
    headers: callerTicketAuth(second.discovery, 'caller-d1-full'),
    body: {
      sessionId,
      provider: 'agy',
      view: 'dialogue',
      callerSessionId: 'caller-d1-full',
    },
  });
  assert.equal(afterRestart.status, 403, afterRestart.text);

  const oldBootGrant = second.server.workspacePolicy.authorizeUserIntentSession({
    caller: {
      bootId: first.server.bootId,
      clientId: 'agy',
      callerSessionId: 'caller-d1-full',
    },
    targetSessionId: sessionId,
    view: 'dialogue',
  });
  assert.equal(oldBootGrant.ok, false, JSON.stringify(oldBootGrant));
});
