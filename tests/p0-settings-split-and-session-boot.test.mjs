/**
 * P0 Wave 2 gates: standalone settings split + session boot isolation (codex).
 *
 * Gate 1  settings.html is a standalone product with no session markers; the
 *         settings page/client only ever request settings / pilots tools.
 * Gate 2  a complete dsh_settings_panel first packet causes zero extra
 *         dsh_settings(get) / dsh_pilots(status) requests.
 * Gate 3/4 ordinary edits never auto-pin, explicit pin + restore inheritance
 *         work, stale revisions return 409 REVISION_CONFLICT, and the settings
 *         page keeps the user draft after a conflict.
 * Gate 5  GET /bridge/pilots is strictly read-only.
 * Gate 6  the daily settings page hides the six compatibility fields while
 *         keeping softWarnTokens / maxContextTokens / autoArchiveOldSession.
 *
 * Every temp directory is created below os.tmpdir(); the real HOME is never
 * touched. No child_process import and no Codex tool dependency.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSettingsView } from '../dsh-plugin/lib/core/plugin-settings.mjs';
import {
  HIDDEN_DAILY_FIELD_KEYS,
  HIDDEN_DAILY_MODEL_SCENE_KEYS,
  REPO_SWITCH_DAILY_FIELD_KEYS,
  REPO_SWITCH_DAILY_PILOT_KEYS,
  filterViewForPanel,
  getDailyUiVisibilityMap,
} from '../clients/agy-plugin/ui/src/panel-preferences.mjs';
import {
  SETTINGS_TOOL_NAMES,
  createSettingsClient,
} from '../clients/agy-plugin/ui/src/settings-client.mjs';
import { createSettingsPage } from '../clients/agy-plugin/ui/src/settings-main.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'dsh-plugin');
const SETTINGS_HTML = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'ui', 'settings.html');
const PRODUCT_SCOPE = 'dsh-agy-codex';
const SETTINGS_TOOL_SET = new Set(Object.values(SETTINGS_TOOL_NAMES));
const SESSION_QUOTA_TOOL_NAMES = new Set([
  'dsh_cli_sessions',
  'dsh_session_manage',
  'dsh_quota',
  'dsh_usage',
  'dsh_dispatch_chunks',
  'dsh_handoff_draft',
]);

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort cleanup */
  }
}

function tempRoot(t, prefix) {
  const root = mkTemp(prefix);
  t.after(() => cleanupDir(root));
  return root;
}

function isolatedEnv(root) {
  const home = path.join(root, 'home');
  const runtimeDir = path.join(root, 'runtime');
  return {
    env: {
      DSH_BRIDGE_DSH_HOME: path.join(root, 'dsh-home'),
      HOME: home,
      USERPROFILE: home,
    },
    runtimeDir,
  };
}

function fullSettingsPacket(env, runtimeDir) {
  const settings = {
    schemaVersion: 1,
    revision: 0,
    presetVersion: 1,
    basePreset: 'balanced',
    overrides: {},
    pinnedKeys: [],
    tokenUsageMode: 'both',
  };
  const view = resolveSettingsView(settings, env, { dsh: true, agy: true, codex: true }, null, {
    productScope: PRODUCT_SCOPE,
    runtimeDir,
  });
  const pilots = view.pilots || {};
  const pilotCapability = Object.fromEntries(
    Object.entries(pilots).map(([id, entry]) => [id, entry && entry.effectiveActive === true]),
  );
  return { ok: true, view, revision: 0, pilots, pilotCapability };
}

function findField(view, key) {
  return Array.isArray(view && view.fields)
    ? view.fields.find((field) => field && field.key === key) || null
    : null;
}

function createFakeDom() {
  const elements = new Map();
  const makeElement = () => ({
    innerHTML: '',
    textContent: '',
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  });
  const get = (selector) => {
    if (!elements.has(selector)) elements.set(selector, makeElement());
    return elements.get(selector);
  };
  const root = {
    innerHTML: '',
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    querySelector: get,
    querySelectorAll() {
      return [];
    },
  };
  const storage = new Map();
  const document = {
    body: root,
    documentElement: { setAttribute() {} },
    getElementById(id) {
      return id === 'settings-app' ? root : null;
    },
  };
  const window = {
    document,
    localStorage: {
      getItem(key) {
        return storage.has(key) ? storage.get(key) : null;
      },
      setItem(key, value) {
        storage.set(key, String(value));
      },
      removeItem(key) {
        storage.delete(key);
      },
    },
  };
  return { root, elements, document, window };
}

function makeFakeAppClass(calls, respond) {
  return class FakeApp {
    constructor(info, options) {
      this.info = info;
      this.options = options;
      this.ontoolinput = null;
      this.ontoolresult = null;
      this.onhostcontextchanged = null;
    }
    connect() {
      return Promise.resolve();
    }
    getHostCapabilities() {
      return {};
    }
    getHostContext() {
      return {};
    }
    async callServerTool(input) {
      const record = {
        name: input && input.name,
        arguments: input && input.arguments ? { ...input.arguments } : {},
      };
      calls.push(record);
      return respond(record);
    }
    sendMessage() {
      return Promise.resolve();
    }
    updateModelContext() {
      return Promise.resolve();
    }
  };
}

async function bootPage(initial, respond) {
  const dom = createFakeDom();
  const calls = [];
  const AppClass = makeFakeAppClass(calls, respond);
  const page = createSettingsPage({
    root: dom.root,
    window: dom.window,
    document: dom.document,
    initial,
    AppClass,
  });
  await page.boot();
  return { page, calls, dom };
}

async function requestJson(base, route, options = {}) {
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${route}`, { method, headers, body });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function stubDriver(provider) {
  return {
    probe: async () => ({ available: true, provider }),
    consult: async () => ({ ok: true, provider, action: 'consult', text: 'stub' }),
    review: async () => ({ ok: true, provider, action: 'review', text: 'stub' }),
  };
}

function recursiveFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...recursiveFiles(abs, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

async function startTestServer(t) {
  const root = mkTemp('dsh-p0-codex-server-');
  const settingsPath = path.join(root, 'settings', 'dsh-bridge-settings.json');
  const pilotRuntimeDir = path.join(root, 'pilot-runtime');
  const store = new BridgeStore();
  let server;
  try {
    server = await startUnifiedBridgeServer({
      pluginRoot: PLUGIN_ROOT,
      host: '127.0.0.1',
      port: 0,
      discoveryDir: path.join(root, 'discovery'),
      healthFile: path.join(root, 'health.json'),
      jobsRoot: path.join(root, 'jobs'),
      settingsPath,
      stateDir: path.join(root, 'state'),
      pilotRuntimeDir,
      allowedWorkspaces: [root],
      store,
      dialogueArchiveRoot: path.join(root, 'archive'),
      agyBrainRoot: path.join(root, 'agy-brain'),
      codexSessionsRoot: path.join(root, 'codex-sessions'),
      dshSessionsRoot: path.join(root, 'dsh-sessions'),
      dialogueLibrary: {},
      dialogueSyncScheduler: { dispose: async () => ({ ok: true }) },
      agyDriver: stubDriver('agy'),
      codexDriver: stubDriver('codex'),
    });
  } catch (error) {
    cleanupDir(root);
    throw error;
  }
  t.after(async () => {
    try {
      await server.close();
    } catch {
      /* best-effort shutdown */
    }
    cleanupDir(root);
  });
  const agy = server.clients.agy;
  return {
    root,
    store,
    server,
    settingsPath,
    pilotRuntimeDir,
    base: server.url,
    readHeaders: { authorization: `Bearer ${agy.readSecret}` },
    execHeaders: { authorization: `Bearer ${agy.execSecret}` },
  };
}

test('P0 gates 1 & 2: standalone settings page and complete first packet stay inside settings/pilots', async (t) => {
  const root = tempRoot(t, 'dsh-p0-settings-');
  const html = fs.readFileSync(SETTINGS_HTML, 'utf8');
  assert.match(html, /<div id="settings-app"><\/div>/);
  assert.match(html, /<meta name="dsh-app" content="settings"/);
  assert.equal(html.includes('__DSH_INITIAL_VIEW__'), false);
  for (const marker of [
    'data-manager-action',
    'data-attention-session',
    'data-toggle-archived',
    'data-dispatch-history',
    'data-handoff-action',
    'data-quote-card',
    'data-billing-notice',
    'content="cli-sessions"',
  ]) {
    assert.equal(html.includes(marker), false, `settings.html must not contain session marker ${marker}`);
  }

  const { env, runtimeDir } = isolatedEnv(root);
  const packet = fullSettingsPacket(env, runtimeDir);

  // Complete dsh_settings_panel first packet: no fallback tool calls at all.
  const fullPage = await bootPage(packet, () => {
    throw new Error('unexpected fallback tool call for a complete first packet');
  });
  assert.equal(fullPage.calls.length, 0);
  assert.equal(fullPage.page.getState().snapshot.hasView, true);
  assert.equal(fullPage.page.getState().snapshot.hasPilots, true);
  const loaded = fullPage.page.getState();
  loaded.draft.values.set('collabWait.maxWaitMs', 92000);
  loaded.host.ontoolresult({ structuredContent: packet });
  assert.equal(loaded.draft.values.get('collabWait.maxWaitMs'), 92000, 'late launch packets preserve edits');
  fullPage.page.dispose();

  const fullClientCalls = [];
  const fullClient = createSettingsClient({
    initial: packet,
    callTool: async (request) => {
      fullClientCalls.push(request);
      throw new Error('unexpected fallback tool call for a complete first packet');
    },
  });
  await fullClient.ensureInitial();
  assert.equal(fullClientCalls.length, 0);
  assert.equal(fullClient.getSnapshot().complete, true);
  fullClient.dispose();

  // A first packet missing the pilots view must fall back to dsh_pilots only.
  const partialView = { ...packet.view };
  delete partialView.pilots;
  delete partialView.pilotCapability;
  const partial = { ok: true, view: partialView, revision: 0 };

  const partialPage = await bootPage(partial, (record) => {
    if (record.name === SETTINGS_TOOL_NAMES.pilots) {
      return {
        structuredContent: {
          ok: true,
          pilots: packet.pilots,
          pilotCapability: packet.pilotCapability,
        },
      };
    }
    throw new Error(`unexpected settings fallback tool: ${record.name}`);
  });
  assert.deepEqual(partialPage.calls.map((call) => call.name), [SETTINGS_TOOL_NAMES.pilots]);
  assert.equal(
    partialPage.calls.filter((call) => SESSION_QUOTA_TOOL_NAMES.has(call.name)).length,
    0,
  );
  assert.equal(partialPage.calls.every((call) => SETTINGS_TOOL_SET.has(call.name)), true);
  partialPage.page.dispose();

  const partialClientCalls = [];
  const partialClient = createSettingsClient({
    initial: partial,
    callTool: async (request) => {
      partialClientCalls.push(request);
      if (request.name === SETTINGS_TOOL_NAMES.pilots) {
        return {
          structuredContent: {
            ok: true,
            pilots: packet.pilots,
            pilotCapability: packet.pilotCapability,
          },
        };
      }
      throw new Error(`unexpected settings fallback tool: ${request.name}`);
    },
  });
  await partialClient.ensureInitial();
  assert.deepEqual(partialClientCalls.map((call) => call.name), [SETTINGS_TOOL_NAMES.pilots]);
  assert.equal(
    partialClientCalls.filter((call) => SESSION_QUOTA_TOOL_NAMES.has(call.name)).length,
    0,
  );
  partialClient.dispose();
});

test('P0 gate 6: daily settings hides six compatibility fields and keeps repo-switch controls', async (t) => {
  const visibility = getDailyUiVisibilityMap();
  assert.equal(visibility.hiddenFields.length, 6);
  assert.deepEqual(new Set(visibility.hiddenFields), new Set(HIDDEN_DAILY_FIELD_KEYS));
  assert.equal(HIDDEN_DAILY_MODEL_SCENE_KEYS.length, 5);
  assert.deepEqual(
    visibility.repoSwitch.fields,
    ['modeBudget.softWarnTokens', 'modeBudget.maxContextTokens'],
  );
  assert.deepEqual(visibility.repoSwitch.pilots, ['pilots.autoArchiveOldSession']);
  assert.deepEqual(REPO_SWITCH_DAILY_FIELD_KEYS, ['modeBudget.softWarnTokens', 'modeBudget.maxContextTokens']);
  assert.deepEqual(REPO_SWITCH_DAILY_PILOT_KEYS, ['pilots.autoArchiveOldSession']);

  const root = tempRoot(t, 'dsh-p0-visibility-');
  const { env, runtimeDir } = isolatedEnv(root);
  const packet = fullSettingsPacket(env, runtimeDir);
  const filtered = filterViewForPanel(packet.view, {
    includeRepoSwitch: true,
    includePilotControls: true,
  });
  const visibleKeys = new Set(filtered.fields.map((field) => field.key));
  for (const key of HIDDEN_DAILY_FIELD_KEYS) {
    assert.equal(visibleKeys.has(key), false, `filtered view must hide ${key}`);
  }
  for (const key of REPO_SWITCH_DAILY_FIELD_KEYS) {
    assert.equal(visibleKeys.has(key), true, `filtered view must keep ${key}`);
  }
  assert.equal(visibleKeys.has('pilots.autoArchiveOldSession'), true);

  const page = await bootPage(packet, () => {
    throw new Error('unexpected tool call for a complete first packet');
  });
  const content = page.dom.elements.get('[data-settings-content]').innerHTML;
  // The four daily tasks and diagnostics start folded. Narrow each check to its own group.
  const groups = new Map(content.split('<details class="settings-category"').slice(1).map((html) => {
    const header = html.slice(0, html.indexOf('>'));
    assert.doesNotMatch(header, /\bopen\b/);
    const id = header.match(/data-settings-group="([^"]+)"/)[1];
    return [id, html.split(`data-settings-advanced="${id}"`)];
  }));
  assert.deepEqual([...groups.keys()], ['mode_budget', 'collab_wait', 'model_scene', 'security_perms', 'diagnostics']);
  assert.match(groups.get('mode_budget')[0], /data-preset-select/);
  assert.match(groups.get('mode_budget')[0], /data-app-mode="endpointQuota\.agy\.mode"/);
  assert.doesNotMatch(content, /data-field-key="endpointQuota\.[^.]+\.(tokenBudget|requestSoftLimit)"/);
  assert.match(groups.get('mode_budget')[1], /modeBudget\.maxRounds/);
  assert.match(groups.get('collab_wait')[0], /data-settings-action="archive-settings"/);
  assert.match(groups.get('collab_wait')[1], /data-settings-section="repo-switch"/);
  assert.match(groups.get('model_scene')[0], /data-model-key="modelScene\.defaultModel"/);
  assert.doesNotMatch(groups.get('model_scene')[0], /data-model-key="modelScene\.agyModel"/);
  assert.match(groups.get('model_scene')[1], /data-model-key="modelScene\.agyModel"/);
  assert.match(groups.get('security_perms')[0], /securityPerms\.approvalPolicy/);
  assert.match(groups.get('security_perms')[1], /securityPerms\.readOnlyRootsMode/);
  assert.match(groups.get('diagnostics')[0], /data-cdp-card-host/);
  assert.match(groups.get('diagnostics')[1], /data-pilots-section/);
  for (const key of HIDDEN_DAILY_FIELD_KEYS) {
    assert.equal(content.includes(`data-field-key="${key}"`), false, `daily page must hide ${key}`);
  }
  for (const key of REPO_SWITCH_DAILY_FIELD_KEYS) {
    assert.equal(content.includes(`data-field-key="${key}"`), true, `daily page must keep ${key}`);
  }
  assert.match(content, /data-pilot-key="pilots\.autoArchiveOldSession"/);
  page.page.dispose();
});

test('target models can follow the shared default, explicitly select auto, and return to inheritance', async (t) => {
  const { env, runtimeDir } = isolatedEnv(tempRoot(t, 'dsh-settings-models-'));
  const key = 'modelScene.agyModel';
  for (const overridden of [false, true]) {
    const packet = fullSettingsPacket(env, runtimeDir);
    if (overridden) {
      packet.view = resolveSettingsView({ overrides: { [key]: 'auto' } }, env, { agy: true, dsh: true });
    }
    const { page, dom, calls } = await bootPage(packet, () => ({ structuredContent: packet }));
    const target = {
      nodeType: 1,
      dataset: { modelKey: key, modelTarget: 'agy' },
      closest(selector) { return selector === '[data-model-select]' ? this : null; },
      value: overridden ? '' : 'auto',
    };
    dom.root.listeners.change({ target });
    await page.save();
    const patch = calls.find((call) => call.arguments.action === 'patch')?.arguments;
    assert.ok(patch);
    if (overridden) assert.deepEqual(patch.unsetKeys, [key]);
    else assert.equal(patch.overrides[key], 'auto');
    assert.equal(patch.overrides?.['modelScene.defaultModel'], undefined);
    page.dispose();
  }
});

test('usage preferences change history previews and handoff thresholds, never subscription limits or the stored reply', async (t) => {
  const answer = 'R'.repeat(3800);
  const { root, base, store, server, readHeaders, execHeaders } = await startTestServer(t);
  const history = (clientId) => {
    const session = store.createSession({ workspaceRoot: root, clientId, threadOrConvId: 'mode-' + clientId });
    store.appendMessage(session.sessionId, { role: 'assistant', text: answer });
    return async (options = {}) => {
      const res = await requestJson(base, '/bridge/context', {
        method: 'POST', headers: { authorization: `Bearer ${server.clients[clientId].readSecret}` },
        body: { sessionId: session.sessionId, ...options },
      });
      assert.equal(res.status, 200, res.text);
      return res.json.messages.find((message) => message.role === 'assistant');
    };
  };
  const read = history('agy');
  const codex = history('codex');
  const patch = async (expectedRevision, changes) => requestJson(base, '/bridge/settings', {
    method: 'POST', headers: execHeaders, body: { action: 'patch', expectedRevision, patch: changes },
  });
  const key = 'endpointQuota.agy.mode';
  const invalid = await patch(0, { overrides: { [key]: 'unknown' } });
  assert.equal(invalid.status, 400);
  const saved = await patch(0, { overrides: {
    [key]: 'economy', 'endpointQuota.agy.tokenBudget': 1,
    'modelScene.agyModel': 'inherit', 'securityPerms.approvalPolicy': 'on-request',
  } });
  assert.equal(saved.status, 200, saved.text);
  const view = (await requestJson(base, '/bridge/settings', { headers: readHeaders })).json.view;
  assert.equal(findField(view, key).effectiveValue, 'economy');
  assert.equal(findField(view, 'modeBudget.softWarnTokens').effectiveValue, 40000);
  assert.equal(findField(view, 'modeBudget.maxContextTokens').effectiveValue, 80000);
  const preview = await read();
  assert.equal(preview.truncated, true);
  assert.equal(preview.originalChars, answer.length);
  assert.equal(preview.text.match(/^R+/)[0].length, 1200);
  assert.equal((await read({ full: true })).text, answer);
  assert.equal((await read({ maxMessageChars: 2100 })).text.match(/^R+/)[0].length, 2100);
  const automatic = { maxMessageChars: 3000, clientDefaultPreview: true };
  assert.equal((await codex(automatic)).text.match(/^R+/)[0].length, 3000);
  const switched = await patch(1, { basePreset: 'turbo' });
  assert.equal(switched.status, 200, switched.text);
  assert.equal(findField(switched.json.view, key).savedValue, 'economy');
  assert.equal(findField(switched.json.view, 'modelScene.agyModel').savedValue, 'inherit');
  assert.equal(findField(switched.json.view, 'securityPerms.approvalPolicy').savedValue, 'on-request');
  assert.equal(findField(switched.json.view, 'endpointQuota.agy.tokenBudget').savedValue, 1);
  assert.equal((await codex(automatic)).text, answer);
  assert.equal((await codex({ maxMessageChars: 1700 })).text.match(/^R+/)[0].length, 1700);
  const reset = await patch(2, { overrides: { [key]: 'inherit' } });
  assert.equal(findField(reset.json.view, 'modeBudget.softWarnTokens').effectiveValue, 80000);
  assert.equal((await read()).text, answer);
});

test('P0 gates 3 & 4: edits, explicit pin, inherit restoration, 409 conflict, and draft retention', async (t) => {
  const { base, readHeaders, execHeaders } = await startTestServer(t);

  const read0 = await requestJson(base, '/bridge/settings', { headers: readHeaders });
  assert.equal(read0.status, 200, read0.text);
  assert.equal(read0.json.revision, 0);

  const ordinary = await requestJson(base, '/bridge/settings', {
    method: 'POST',
    headers: execHeaders,
    body: {
      action: 'patch',
      expectedRevision: 0,
      patch: { overrides: { 'collabWait.maxWaitMs': 90000 } },
    },
  });
  assert.equal(ordinary.status, 200, ordinary.text);
  assert.equal(ordinary.json.revision, 1);
  const ordinaryField = findField(ordinary.json.view, 'collabWait.maxWaitMs');
  assert.equal(ordinaryField.savedValue, 90000);
  assert.equal(ordinaryField.pinned, false);
  assert.equal(
    Array.isArray(ordinary.json.settings.pinnedKeys)
      && ordinary.json.settings.pinnedKeys.includes('collabWait.maxWaitMs'),
    false,
    'ordinary edits must never auto-pin',
  );

  const pinned = await requestJson(base, '/bridge/settings', {
    method: 'POST',
    headers: execHeaders,
    body: {
      action: 'patch',
      expectedRevision: 1,
      patch: { fieldActions: [{ type: 'pin', key: 'modeBudget.maxRounds' }] },
    },
  });
  assert.equal(pinned.status, 200, pinned.text);
  assert.equal(pinned.json.revision, 2);
  const pinnedField = findField(pinned.json.view, 'modeBudget.maxRounds');
  assert.equal(pinnedField.pinned, true);
  assert.equal(pinnedField.savedValue, 20);

  const restored = await requestJson(base, '/bridge/settings', {
    method: 'POST',
    headers: execHeaders,
    body: { action: 'restore', expectedRevision: 2, key: 'modeBudget.maxRounds' },
  });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json.revision, 3);
  const restoredField = findField(restored.json.view, 'modeBudget.maxRounds');
  assert.equal(restoredField.pinned, false);
  assert.equal(restoredField.savedValue, 20);
  assert.equal(restoredField.source, 'preset');

  const stale = await requestJson(base, '/bridge/settings', {
    method: 'POST',
    headers: execHeaders,
    body: {
      action: 'patch',
      expectedRevision: 0,
      patch: { overrides: { 'collabWait.maxWaitMs': 12345 } },
    },
  });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.code, 'REVISION_CONFLICT');
  assert.equal(
    stale.json.currentRevision ?? stale.json.actualRevision ?? stale.json.revision,
    3,
  );

  const after = await requestJson(base, '/bridge/settings', { headers: readHeaders });
  assert.equal(after.status, 200, after.text);
  assert.equal(after.json.revision, 3);
  assert.equal(findField(after.json.view, 'collabWait.maxWaitMs').savedValue, 90000);

  // Frontend: a conflict response must leave the user draft and current snapshot intact.
  const page = await bootPage(after.json, (record) => {
    if (record.name === 'dsh_settings' && record.arguments.action === 'patch') {
      return {
        isError: true,
        structuredContent: { ...stale.json, status: 409 },
      };
    }
    throw new Error(`unexpected settings page tool call: ${record.name}`);
  });
  assert.equal(page.calls.length, 0, 'complete first packet must not trigger boot requests');
  page.page.getState().draft.values.set('collabWait.maxWaitMs', 12345);
  await page.page.save();
  const state = page.page.getState();
  assert.equal(state.conflict && state.conflict.code, 'REVISION_CONFLICT');
  assert.equal(state.draft.values.get('collabWait.maxWaitMs'), 12345);
  assert.equal(state.snapshot.revision, 3);
  assert.equal(
    page.calls.some(
      (call) => call.name === 'dsh_settings' && call.arguments.action === 'patch',
    ),
    true,
  );
  page.page.dispose();
});

test('P0 gate 5: GET /bridge/pilots is strictly read-only', async (t) => {
  const { base, readHeaders, pilotRuntimeDir, settingsPath } = await startTestServer(t);
  const evidencePath = path.join(pilotRuntimeDir, PRODUCT_SCOPE, 'pilot-capabilities.json');
  const settingsBefore = fs.existsSync(settingsPath)
    ? fs.readFileSync(settingsPath, 'utf8')
    : null;
  const evidenceBefore = fs.existsSync(evidencePath)
    ? fs.readFileSync(evidencePath, 'utf8')
    : null;
  const treeBefore = recursiveFiles(pilotRuntimeDir);

  const status = await requestJson(base, '/bridge/pilots?action=status', { headers: readHeaders });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.ok, true);

  const record = await requestJson(
    base,
    '/bridge/pilots?action=record&pilotId=codexLongWait',
    { headers: readHeaders },
  );
  assert.equal(record.status, 405, record.text);
  assert.equal(record.json.code, 'READ_ONLY_ROUTE');

  const invalidate = await requestJson(
    base,
    '/bridge/pilots?action=invalidate&pilotId=codexLongWait',
    { headers: readHeaders },
  );
  assert.equal(invalidate.status, 405, invalidate.text);
  assert.equal(invalidate.json.code, 'READ_ONLY_ROUTE');

  const writeParam = await requestJson(
    base,
    '/bridge/pilots?action=status&enabled=true',
    { headers: readHeaders },
  );
  assert.equal(writeParam.status, 403, writeParam.text);
  assert.equal(writeParam.json.code, 'FORBIDDEN_GET_PARAM');

  const evidenceWrite = await requestJson(
    base,
    '/bridge/pilots?action=status&capabilityState=verified&pilotId=codexLongWait',
    { headers: readHeaders },
  );
  assert.equal(evidenceWrite.status, 403, evidenceWrite.text);
  assert.equal(evidenceWrite.json.code, 'FORBIDDEN_GET_PARAM');

  const settingsAfter = fs.existsSync(settingsPath)
    ? fs.readFileSync(settingsPath, 'utf8')
    : null;
  const evidenceAfter = fs.existsSync(evidencePath)
    ? fs.readFileSync(evidencePath, 'utf8')
    : null;
  assert.equal(settingsAfter, settingsBefore, 'GET /bridge/pilots must not modify settings');
  assert.equal(evidenceAfter, evidenceBefore, 'GET /bridge/pilots must not modify pilot evidence');
  assert.deepEqual(recursiveFiles(pilotRuntimeDir), treeBefore);
});
