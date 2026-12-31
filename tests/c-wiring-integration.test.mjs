/**
 * Batch C Wave 1 integration: real loopback bridge server.
 *
 * Covers:
 *   - /bridge/settings (read / preview / atomic writes / revision conflict);
 *   - /bridge/sessions/manage (C1 multi-root grouping, authorized attention
 *     alerts, display-preference separation, DSH -> AGY/Codex dispatch history);
 *   - /bridge/handoff/draft (C2 brief preview, double-click idempotency,
 *     disconnect recovery, unverified metadata stays draft_local_only);
 *   - the DSH host tool `bridge_sessions_manage`.
 *
 * Everything lives under one isolated temp home + explicit settings/state/jobs
 * paths; the real user HOME is never read or written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { HandoffDraftManager } from '../dsh-plugin/lib/core/handoff-draft.mjs';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import { cleanupIsolatedHome, createIsolatedHome } from './helpers/isolated-home.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', 'dsh-plugin');

function auth(secret) {
  return { authorization: `Bearer ${secret}` };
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
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
      },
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

function stubDriver(provider) {
  return {
    probe: async () => ({ available: true, provider }),
    consult: async () => ({ ok: true, provider, action: 'consult', text: 'stub' }),
    review: async () => ({ ok: true, provider, action: 'review', text: 'stub' }),
  };
}

function findField(view, key) {
  return view.fields.find((field) => field.key === key);
}

test('Batch C Wave 1: settings, sessions, handoff draft and bridge_sessions_manage', async (t) => {
  const home = createIsolatedHome({ prefix: 'c-wiring-home-' });
  let server = null;
  t.after(async () => {
    try {
      await server?.close();
    } catch {
      /* best-effort shutdown */
    }
    try {
      cleanupIsolatedHome(home);
    } catch {
      /* best-effort cleanup */
    }
  });

  const sandbox = fs.mkdtempSync(path.join(home.root, 'case-'));
  const WS_A = path.join(sandbox, 'workspace-a');
  const WS_B = path.join(sandbox, 'workspace-b');
  const WS_C = path.join(sandbox, 'workspace-c-unregistered');
  const SUB_A_APP = path.join(WS_A, 'packages', 'app');
  const SUB_A_LIB = path.join(WS_A, 'packages', 'lib');
  const SUB_B_API = path.join(WS_B, 'services', 'api');
  const SUB_C = path.join(WS_C, 'scratch');
  for (const dir of [WS_A, WS_B, WS_C, SUB_A_APP, SUB_A_LIB, SUB_B_API, SUB_C]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const settingsPath = path.join(sandbox, 'settings', 'dsh-bridge-settings.json');
  const stateDir = path.join(sandbox, 'state');
  const handoffStateDir = path.join(sandbox, 'handoff-state');
  const store = new BridgeStore();

  const handoffCalls = { create: 0, seed: 0, send: 0 };
  let failSeedOnce = true;
  const handoffManager = new HandoffDraftManager({
    stateDir: handoffStateDir,
    resolver: async () => true,
    createSession: async (payload) => {
      handoffCalls.create += 1;
      return {
        sessionId: `handoff-target-${handoffCalls.create}`,
        workspaceRoots: [...payload.workspaceRoots],
      };
    },
    seedDraft: async () => {
      handoffCalls.seed += 1;
      if (failSeedOnce) {
        failSeedOnce = false;
        throw new Error('simulated disconnect before seed finished');
      }
    },
    sendFirstMessage: async () => {
      handoffCalls.send += 1;
    },
  });

  server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    healthFile: path.join(sandbox, 'bridge-health.json'),
    jobsRoot: path.join(sandbox, 'jobs'),
    settingsPath,
    stateDir,
    allowedWorkspaces: [WS_A, WS_B],
    store,
    handoffDraftManager: handoffManager,
    agyDriver: stubDriver('agy'),
    codexDriver: stubDriver('codex'),
    dialogueArchiveRoot: path.join(sandbox, 'archive'),
    agyBrainRoot: path.join(sandbox, 'agy-brain'),
    codexSessionsRoot: path.join(sandbox, 'codex-sessions'),
    dshSessionsRoot: path.join(sandbox, 'dsh-sessions'),
  });

  const base = server.url;
  const agy = server.clients.agy;

  /* ------------------------------------------------------------------ *
   * 1. /bridge/settings
   * ------------------------------------------------------------------ */
  await t.test('settings: read, preview, atomic writes and revision conflict', async () => {
    const read = await requestJson(`${base}/bridge/settings`, { headers: auth(agy.readSecret) });
    assert.equal(read.status, 200, read.text);
    assert.equal(read.json.ok, true);
    assert.equal(read.json.revision, 0);
    assert.equal(typeof read.json.settings, 'object');
    assert.equal(read.json.view.currentPreset, 'balanced');
    assert.equal(read.json.endpointStates.dsh.status, 'installed');
    assert.equal(read.json.endpointStates.agy.status, 'installed');
    assert.equal(read.json.endpointStates.codex.status, 'installed');

    const denied = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.readSecret),
      body: { action: 'patch', expectedRevision: 0, patch: { basePreset: 'economy' } },
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');

    const preview = await requestJson(`${base}/bridge/settings/preview`, {
      method: 'POST',
      headers: auth(agy.readSecret),
      body: { nextPreset: 'turbo' },
    });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.ok, true);
    assert.equal(preview.json.preview.fromPreset, 'balanced');
    assert.equal(preview.json.preview.toPreset, 'turbo');
    assert.ok(Array.isArray(preview.json.preview.willChange));

    const patched = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { action: 'patch', expectedRevision: 0, patch: { basePreset: 'economy' } },
    });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.ok, true);
    assert.equal(patched.json.revision, 1);
    assert.equal(patched.json.view.currentPreset, 'economy');

    const conflict = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { action: 'patch', expectedRevision: 0, patch: { basePreset: 'balanced' } },
    });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json.code, 'REVISION_CONFLICT');

    const pinned = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { action: 'pin', expectedRevision: 1, key: 'modeBudget.maxRounds', value: 5 },
    });
    assert.equal(pinned.status, 200, pinned.text);
    assert.equal(pinned.json.revision, 2);
    const pinnedField = findField(pinned.json.view, 'modeBudget.maxRounds');
    assert.equal(pinnedField.savedValue, 5);
    assert.equal(pinnedField.pinned, true);

    const switched = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { action: 'switchPreset', expectedRevision: 2, preset: 'turbo' },
    });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.revision, 3);
    assert.equal(switched.json.view.currentPreset, 'turbo');
    assert.equal(findField(switched.json.view, 'modeBudget.maxRounds').savedValue, 5);
    assert.equal(findField(switched.json.view, 'modeBudget.maxRounds').pinned, true);
    assert.equal(findField(switched.json.view, 'collabWait.maxWaitMs').effectiveValue, 300000);

    const previewFromTurbo = await requestJson(`${base}/bridge/settings/preview`, {
      method: 'POST',
      headers: auth(agy.readSecret),
      body: { nextPreset: 'economy' },
    });
    assert.equal(previewFromTurbo.status, 200, previewFromTurbo.text);
    assert.equal(previewFromTurbo.json.preview.fromPreset, 'turbo');

    const restored = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { action: 'restore', expectedRevision: 3, key: 'modeBudget.maxRounds' },
    });
    assert.equal(restored.status, 200, restored.text);
    assert.equal(restored.json.revision, 4);
    const restoredField = findField(restored.json.view, 'modeBudget.maxRounds');
    assert.equal(restoredField.pinned, false);
    assert.equal(restoredField.savedValue, 10);
    assert.equal(restoredField.source, 'preset');

    const noop = await requestJson(`${base}/bridge/settings`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { action: 'restore', expectedRevision: 4, key: 'modeBudget.maxRounds' },
    });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.revision, 4);
    assert.equal(noop.json.changed, false);

    assert.equal(fs.existsSync(settingsPath), true, 'explicit settingsPath must receive the document');
    assert.equal(
      fs.existsSync(path.join(home.dshHome, 'dsh-bridge-settings.json')),
      false,
      'default $HOME settings must stay untouched',
    );
  });

  /* ------------------------------------------------------------------ *
   * 2. /bridge/sessions/manage
   * ------------------------------------------------------------------ */
  let dispatchJobId = '';
  await t.test('sessions: root grouping, scoped alerts, preferences, dispatch history', async () => {
    store.createSession({
      sessionId: 'sess-a-app',
      workspaceRoot: WS_A,
      cwd: SUB_A_APP,
      clientId: 'agy',
      title: 'A app',
    });
    store.createSession({
      sessionId: 'sess-a-lib',
      workspaceRoot: WS_A,
      cwd: SUB_A_LIB,
      clientId: 'agy',
      title: 'A lib',
    });
    store.createSession({
      sessionId: 'sess-b-api',
      workspaceRoot: WS_B,
      cwd: SUB_B_API,
      clientId: 'codex',
      title: 'B api',
    });
    store.createSession({
      sessionId: 'sess-c',
      workspaceRoot: WS_C,
      cwd: SUB_C,
      clientId: 'agy',
      title: 'C scratch',
    });

    const submitted = server.jobRuntime.submitJob({
      provider: 'agy',
      action: 'agy_run',
      workspaceRoot: WS_A,
      callerSessionId: 'dsh-caller-1',
      prompt: 'Batch C dispatch history probe',
      budgets: { executionTimeoutSec: 30 },
      run: async () => ({ ok: true, text: 'done' }),
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    dispatchJobId = submitted.jobId;
    await server.jobRuntime.waitJob(dispatchJobId, { timeoutMs: 5000 });

    const overview = await requestJson(`${base}/bridge/sessions/manage`, {
      headers: auth(agy.readSecret),
    });
    assert.equal(overview.status, 200, overview.text);
    assert.equal(overview.json.ok, true);

    const groupA = overview.json.groups.find((group) => group.sessionIds.includes('sess-a-app'));
    assert.ok(groupA, 'session A must be grouped');
    assert.deepEqual(groupA.sessionIds.slice().sort(), ['sess-a-app', 'sess-a-lib']);
    assert.equal(groupA.registered, true);
    const groupB = overview.json.groups.find((group) => group.sessionIds.includes('sess-b-api'));
    assert.ok(groupB);
    assert.deepEqual(groupB.sessionIds, ['sess-b-api']);
    const groupC = overview.json.groups.find((group) => group.sessionIds.includes('sess-c'));
    assert.equal(groupC, undefined);
    assert.equal(overview.json.sessions.some((session) => session.sessionId === 'sess-c'), false);

    const dispatch = overview.json.dispatchHistory.find((item) => item.jobId === dispatchJobId);
    assert.ok(dispatch, 'DSH -> AGY dispatch must be in history');
    assert.equal(dispatch.provider, 'agy');
    assert.equal(dispatch.callerSessionId, 'dsh-caller-1');
    assert.ok(dispatch.resultRef && dispatch.resultRef.jobId === dispatchJobId);
    assert.equal(dispatch.status, 'completed');

    server.sessionManager.requestAsk('sess-a-app', { askId: 'ask-a', targetAnchor: 'ask:a' });
    server.sessionManager.requestApproval('sess-b-api', { approvalId: 'apr-b' });
    server.sessionManager.requestApproval('sess-c', { approvalId: 'apr-c' });

    const alerts = await requestJson(`${base}/bridge/sessions/manage`, {
      headers: auth(agy.readSecret),
    });
    const pendingIds = alerts.json.attentionAlerts.map((alert) => alert.pendingId);
    assert.ok(pendingIds.includes('ask-a'));
    assert.ok(pendingIds.includes('apr-b'));
    assert.equal(pendingIds.includes('apr-c'), false, 'unregistered workspace alerts must not leak');

    const narrowed = await requestJson(
      `${base}/bridge/sessions/manage?workspaceRoot=${encodeURIComponent(WS_A)}`,
      { headers: auth(agy.readSecret) },
    );
    assert.equal(narrowed.status, 200, narrowed.text);
    const narrowedIds = narrowed.json.attentionAlerts.map((alert) => alert.pendingId);
    assert.ok(narrowedIds.includes('ask-a'));
    assert.equal(narrowedIds.includes('apr-b'), false);

    const denied = await requestJson(`${base}/bridge/sessions/manage`, {
      method: 'POST',
      headers: auth(agy.readSecret),
      body: { sessionId: 'sess-a-app', action: 'pin' },
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');

    const pinned = await requestJson(`${base}/bridge/sessions/manage`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { sessionId: 'sess-a-app', action: 'pin' },
    });
    assert.equal(pinned.status, 200, pinned.text);
    assert.equal(pinned.json.ok, true);
    assert.equal(pinned.json.displayPreference.pinned, true);
    assert.equal(pinned.json.displayPreference.autoFold, false);
    assert.equal(pinned.json.displayPreference.hostArchived, false);

    const archived = await requestJson(`${base}/bridge/sessions/manage`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { sessionId: 'sess-b-api', action: 'hostArchive' },
    });
    assert.equal(archived.status, 200, archived.text);
    assert.equal(archived.json.displayPreference.hostArchived, true);
    assert.equal(archived.json.displayPreference.autoFold, false);
    assert.equal(archived.json.displayPreference.pinned, false);

    const listAfter = await requestJson(`${base}/bridge/sessions/manage`, {
      headers: auth(agy.readSecret),
    });
    const sessionB = listAfter.json.sessions.find((item) => item.sessionId === 'sess-b-api');
    assert.equal(sessionB.displayPreference.hostArchived, true);
    assert.equal(sessionB.displayPreference.pinned, false);

    const foldPinned = await requestJson(`${base}/bridge/sessions/manage`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { sessionId: 'sess-a-app', action: 'autoFold' },
    });
    assert.equal(foldPinned.json.displayPreference.autoFold, false, 'pinned sessions must not auto-fold');

    const unpinned = await requestJson(`${base}/bridge/sessions/manage`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { sessionId: 'sess-a-app', action: 'unpin' },
    });
    assert.equal(unpinned.json.displayPreference.pinned, false);
    const folded = await requestJson(`${base}/bridge/sessions/manage`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: { sessionId: 'sess-a-app', action: 'autoFold' },
    });
    assert.equal(folded.json.displayPreference.autoFold, true);
    assert.equal(folded.json.displayPreference.hostArchived, false);

    assert.equal(
      fs.existsSync(path.join(stateDir, 'bridge-session-manager.json')),
      true,
      'session preferences must persist under the injected stateDir',
    );
  });

  /* ------------------------------------------------------------------ *
   * 3. /bridge/handoff/draft
   * ------------------------------------------------------------------ */
  await t.test('handoff: brief preview, double click, disconnect recovery, local draft', async () => {
    const source = {
      id: 'src-c1',
      workspaceRoots: [WS_A, WS_B],
      workspaceRootsComplete: true,
      decisions: ['Keep the HTTP surface stable'],
      openItems: ['Verify the migration script'],
      fileAnchors: ['packages/app/src/index.mjs'],
      inFlightJobs: [{ jobId: 'job-inflight-1', title: 'long-running task' }],
      unsentDraft: 'never send this automatically',
    };

    const preparedResponse = await requestJson(`${base}/bridge/handoff/draft`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: {
        action: 'prepare',
        sourceSessionId: 'src-c1',
        handoffKey: 'handoff-1',
        sourceSession: source,
      },
    });
    assert.equal(preparedResponse.status, 200, preparedResponse.text);
    assert.equal(preparedResponse.json.ok, true);
    const prepared = preparedResponse.json.handoff;
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.equal(prepared.status, 'draft_prepared');
    assert.match(prepared.brief, /新会话续接简报/);
    assert.match(prepared.brief, /计费与权限说明/);
    assert.ok(prepared.brief.includes('Keep the HTTP surface stable'));
    assert.ok(prepared.briefMeta.finalBytes <= 4096);
    assert.equal(prepared.unsentDraftPreserved, true);
    assert.equal(handoffCalls.create, 0);

    const repeatPrepare = await requestJson(`${base}/bridge/handoff/draft`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: {
        action: 'prepare',
        sourceSessionId: 'src-c1',
        handoffKey: 'handoff-1',
        sourceSession: source,
      },
    });
    assert.equal(repeatPrepare.status, 200, repeatPrepare.text);
    assert.equal(repeatPrepare.json.handoff.handoffId, prepared.handoffId);
    assert.equal(handoffCalls.create, 0);

    const continueBody = {
      action: 'continue',
      sourceSessionId: 'src-c1',
      handoffKey: 'handoff-1',
      sourceSession: source,
    };
    const [firstContinue, secondContinue] = await Promise.all([
      requestJson(`${base}/bridge/handoff/draft`, {
        method: 'POST',
        headers: auth(agy.execSecret),
        body: continueBody,
      }),
      requestJson(`${base}/bridge/handoff/draft`, {
        method: 'POST',
        headers: auth(agy.execSecret),
        body: continueBody,
      }),
    ]);
    assert.equal(firstContinue.status, 200, firstContinue.text);
    assert.equal(secondContinue.status, 200, secondContinue.text);
    assert.equal(handoffCalls.create, 1, 'double click must create exactly one target session');
    assert.equal(handoffCalls.seed, 2, 'the failed seed must be retried once');
    const outcomes = [firstContinue.json.handoff, secondContinue.json.handoff];
    assert.ok(outcomes.some((item) => item.status === 'draft_seeded'));
    assert.ok(
      outcomes.some(
        (item) => item.status === 'session_created' && item.ok === false && item.code === 'SEED_DRAFT_FAILED',
      ),
    );
    assert.equal(outcomes[0].handoffId, outcomes[1].handoffId);
    assert.equal(outcomes[0].targetSessionId, outcomes[1].targetSessionId);

    const sent = await requestJson(`${base}/bridge/handoff/draft`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: {
        action: 'send',
        sourceSessionId: 'src-c1',
        handoffKey: 'handoff-1',
        sourceSession: source,
      },
    });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.json.ok, true);
    assert.equal(sent.json.handoff.status, 'sent');
    assert.equal(handoffCalls.send, 1);

    const unverifiedSource = {
      id: 'src-unverified',
      workspaceRoots: [WS_C],
      workspaceRootsComplete: false,
      decisions: ['still keep this local draft'],
    };
    const beforeUnverified = handoffCalls.create;
    const unverified = await requestJson(`${base}/bridge/handoff/draft`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: {
        action: 'prepare',
        sourceSessionId: 'src-unverified',
        handoffKey: 'handoff-unverified',
        sourceSession: unverifiedSource,
      },
    });
    assert.equal(unverified.status, 200, unverified.text);
    assert.equal(unverified.json.ok, true);
    assert.equal(unverified.json.handoff.status, 'draft_local_only');
    assert.equal(unverified.json.handoff.step, 'draft_local_only');
    assert.equal(unverified.json.handoff.ok, false);
    assert.match(unverified.json.handoff.brief, /新会话续接简报/);
    assert.equal(handoffCalls.create, beforeUnverified);

    const unverifiedContinue = await requestJson(`${base}/bridge/handoff/draft`, {
      method: 'POST',
      headers: auth(agy.execSecret),
      body: {
        action: 'continue',
        sourceSessionId: 'src-unverified',
        handoffKey: 'handoff-unverified',
        sourceSession: unverifiedSource,
      },
    });
    assert.equal(unverifiedContinue.status, 200, unverifiedContinue.text);
    assert.equal(unverifiedContinue.json.handoff.status, 'draft_local_only');
    assert.equal(handoffCalls.create, beforeUnverified);

    // No ConversationService attached: a verified workspace still stays local.
    const localOnlyServer = await startUnifiedBridgeServer({
      pluginRoot: PLUGIN_ROOT,
      host: '127.0.0.1',
      port: 0,
      discoveryDir: path.join(sandbox, 'local-only-discovery'),
      healthFile: path.join(sandbox, 'local-only-health.json'),
      jobsRoot: path.join(sandbox, 'local-only-jobs'),
      settingsPath: path.join(sandbox, 'local-only-settings', 'dsh-bridge-settings.json'),
      stateDir: path.join(sandbox, 'local-only-state'),
      allowedWorkspaces: [WS_A],
      store: new BridgeStore(),
      agyDriver: stubDriver('agy'),
      codexDriver: stubDriver('codex'),
    });
    try {
      const localOnly = await requestJson(`${localOnlyServer.url}/bridge/handoff/draft`, {
        method: 'POST',
        headers: auth(localOnlyServer.clients.agy.execSecret),
        body: {
          action: 'prepare',
          sourceSessionId: 'src-no-service',
          handoffKey: 'handoff-no-service',
          sourceSession: {
            id: 'src-no-service',
            workspaceRoots: [WS_A],
            workspaceRootsComplete: true,
            decisions: ['no host conversation service'],
          },
        },
      });
      assert.equal(localOnly.status, 200, localOnly.text);
      assert.equal(localOnly.json.ok, true);
      assert.equal(localOnly.json.handoff.status, 'draft_local_only');
      assert.equal(localOnly.json.handoff.ok, false);
      assert.equal(localOnly.json.handoff.code, 'WORKSPACE_METADATA_UNVERIFIED');
    } finally {
      await localOnlyServer.close();
    }
  });

  /* ------------------------------------------------------------------ *
   * 4. DSH host tool: bridge_sessions_manage
   * ------------------------------------------------------------------ */
  await t.test('dsh-tools: bridge_sessions_manage lists history and sets preferences', async () => {
    const registered = [];
    const ctx = {
      tools: {
        register(definition) {
          registered.push(definition);
        },
      },
    };
    const mounted = await registerUnifiedDshTools(ctx, {
      serverHandle: server,
      store,
      peerTools: false,
    });
    assert.ok(mounted.registered.includes('bridge_sessions_manage'));
    const definition = mounted.tools.get('bridge_sessions_manage');
    assert.ok(definition);

    const listed = await definition.handler({ action: 'list' });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.ok(
      listed.groups.some(
        (group) => group.sessionIds.includes('sess-a-app') && group.sessionIds.includes('sess-a-lib'),
      ),
    );
    const dispatch = listed.dispatchHistory.find((item) => item.jobId === dispatchJobId);
    assert.ok(dispatch);
    assert.equal(dispatch.callerSessionId, 'dsh-caller-1');
    assert.ok(dispatch.resultRef && dispatch.resultRef.jobId === dispatchJobId);

    const history = await definition.handler({ action: 'history', status: 'completed' });
    assert.equal(history.ok, true, JSON.stringify(history));
    assert.ok(history.dispatchHistory.some((item) => item.jobId === dispatchJobId));

    const pinned = await definition.handler({ action: 'pin', sessionId: 'sess-b-api' });
    assert.equal(pinned.ok, true);
    assert.equal(pinned.displayPreference.pinned, true);
    const unarchived = await definition.handler({
      action: 'hostArchive',
      sessionId: 'sess-b-api',
      value: false,
    });
    assert.equal(unarchived.displayPreference.hostArchived, false);
    assert.equal(unarchived.displayPreference.pinned, true);

    const missingContext = { tools: { register() {} } };
    const unmounted = await registerUnifiedDshTools(missingContext, { peerTools: false });
    const missing = await unmounted.tools.get('bridge_sessions_manage').handler({ action: 'list' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'SESSION_MANAGER_UNAVAILABLE');
  });
});
