import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { readClientDiscovery } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';
import { withIsolatedHome } from './helpers/isolated-home.mjs';

async function withServer(run) {
  await withIsolatedHome(async ({ root }) => {
    const allowed = join(root, 'workspace');
    const outside = join(root, 'workspace-private');
    const stateDir = join(root, 'state');
    const settingsPath = join(root, 'settings.json');
    for (const path of [allowed, outside]) mkdirSync(path);
    const store = new BridgeStore();
    let calls = 0;
    const server = await startUnifiedBridgeServer({
      port: 0, host: '127.0.0.1', store, allowedWorkspaces: [allowed],
      stateDir, settingsPath, discoveryDir: join(root, 'discovery'),
      jobsRoot: join(root, 'jobs'), healthFile: join(root, 'health.json'),
      agyDriver: {
        listModels() {
          calls++;
          return { models: ['gemini-4-helium-medium'], version: 'wss://private.invalid/devtools' };
        },
      },
      codexDriver: {
        listModels() {
          throw new Error('ENOENT /private/data/secrets.txt');
        },
      },
    });
    const request = async (route, body, extra = {}) => {
      const secret = body ? server.clients.agy.execSecret : server.clients.agy.readSecret;
      const response = await fetch(server.url + '/bridge/' + route, {
        headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', ...extra },
        method: body ? 'POST' : 'GET',
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, data: await response.json() };
    };
    try {
      await run({ server, store, request, allowed, outside, stateDir, settingsPath, calls: () => calls });
    } finally {
      await server.close();
    }
  });
}

test('session overview authorizes before reading and scopes all four collections without writing history', async () => {
  await withServer(async ({ server, store, request, allowed, outside, stateDir }) => {
    const file = join(stateDir, 'bridge-session-manager.json');
    const original = store.listSessions.bind(store);
    let reads = 0;
    store.listSessions = (...args) => { reads++; return original(...args); };
    const denied = await request('sessions/manage?workspaceRoot=' + encodeURIComponent(outside));
    assert.equal(denied.status, 403);
    assert.equal(reads, 0);
    for (const [id, workspaceRoot] of [['visible', allowed], ['private', outside]]) {
      store.createSession({ sessionId: id, workspaceRoot, cwd: workspaceRoot, title: id, clientId: 'agy' });
      server.sessionManager.upsertSession({ sessionId: id, workspaceRoot, cwd: workspaceRoot });
      server.sessionManager.requestAsk(id, { askId: 'ask-' + id });
    }
    server.jobRuntime.listJobs = () => [
      { jobId: 'job-visible', provider: 'agy', status: 'completed', workspaceRoot: allowed },
      { jobId: 'job-private', provider: 'agy', status: 'completed', workspaceRoot: outside },
    ];
    assert.equal(existsSync(file), false);
    const { data, status } = await request('sessions/manage');
    assert.equal(status, 200);
    assert.deepEqual(data.sessions.map((x) => x.sessionId), ['visible']);
    assert.deepEqual(data.groups.map((x) => x.sessionIds), [['visible']]);
    assert.deepEqual(data.attentionAlerts.map((x) => x.pendingId), ['ask-visible']);
    assert.deepEqual(data.dispatchHistory.map((x) => x.jobId), ['job-visible']);
    assert.doesNotMatch(JSON.stringify(data), /private/);
    assert.equal(existsSync(file), false);
    const foreign = await request('sessions/manage', { action: 'pin', sessionId: 'private' });
    assert.equal(foreign.status, 403);
    assert.equal(existsSync(file), false);
    const own = await request('sessions/manage', { action: 'pin', sessionId: 'visible' });
    assert.equal(own.status, 200, JSON.stringify(own.data));
    assert.doesNotMatch(readFileSync(file, 'utf8'), /job-private|job-visible/);
  });
});

test('settings, preview and pilot views expose only public values and leave persisted fields intact', async () => {
  await withServer(async ({ request, settingsPath }) => {
    const marker = 'sensitive-local-marker';
    const raw = JSON.stringify({
      schemaVersion: 1, revision: 7, basePreset: 'balanced', privateToken: marker,
      pinnedKeys: [marker, 'modelScene.agyModel'],
      overrides: { unknown: marker, 'modelScene.agyModel': 'gemini-4-helium-medium',
        modeBudget: { maxRounds: 8, private: marker }, 'modelScene.defaultModel': { secret: marker } },
      progressRules: { private: marker, enabled: true },
      endpointStates: { private: marker, agy: { installed: true, message: marker } },
    });
    writeFileSync(settingsPath, raw);
    const { data, status } = await request('settings');
    assert.equal(status, 200);
    assert.equal(data.revision, 7);
    assert.equal(data.settings.overrides['modelScene.agyModel'], 'gemini-4-helium-medium');
    assert.equal(data.settings.overrides.modeBudget.maxRounds, 8);
    assert.deepEqual(data.view.pinnedKeys, ['modelScene.agyModel']);
    for (const value of [data, (await request('settings/preview', { nextPreset: 'turbo' })).data,
      (await request('pilots')).data]) {
      assert.doesNotMatch(JSON.stringify(value), /sensitive-local-marker|runtimeDir|evidencePath/);
    }
    assert.equal(readFileSync(settingsPath, 'utf8'), raw);
    assert.equal((await request('pilots', { action: 'record', pilotId: 'missing-pilot' })).status, 400);
  });
});

test('on-demand model route uses driver and instance cache and redacts local diagnostics', async () => {
  await withServer(async ({ request, calls }) => {
    assert.equal(calls(), 0);
    const first = await request('models/catalog');
    assert.equal(first.status, 200);
    assert.equal(first.data.models[2], 'gemini-4-helium-medium');
    assert.doesNotMatch(JSON.stringify(first.data), /wss?:|private.invalid/);
    assert.equal((await request('models/catalog')).data.status, 'cache-hit');
    assert.equal(calls(), 1);
    await request('models/catalog?refresh=true');
    assert.equal(calls(), 2);
    const failed = await request('models/catalog?target=codex');
    assert.equal(failed.data.degraded, true);
    assert.doesNotMatch(JSON.stringify(failed.data), /ENOENT|secrets\.txt/);
    const bad = await request('models/catalog?target=' + encodeURIComponent('/private/data/secrets.txt'));
    assert.equal(bad.status, 400);
    assert.doesNotMatch(JSON.stringify(bad.data), /secrets\.txt/);
    for (const origin of ['http://127.0.0.2', 'http://127.1', 'http://localhost:80@remote.invalid']) {
      assert.equal((await request('settings', undefined, { origin })).status, 403);
    }
  });
});

test('discovery only accepts explicit loopback literals', async () => {
  await withIsolatedHome(async ({ root }) => {
    const file = join(root, 'bridge.json');
    const read = (host) => {
      writeFileSync(file, JSON.stringify({ host, port: 1234, readSecret: 'r', consultSecret: 'c', execSecret: 'e' }));
      return readClientDiscovery({ DSH_AGY_CLIENT_FILE: file }, { force: true });
    };
    for (const host of ['127.0.0.2', '[::1].invalid', 'localhost.invalid', '127.1', '::ffff:127.0.0.1']) {
      assert.equal(read(host).code, 'NON_LOOPBACK_DISCOVERY');
    }
    assert.equal(read('::1').url, 'http://[::1]:1234');
    assert.equal(read('localhost').ok, true);
  });
});
