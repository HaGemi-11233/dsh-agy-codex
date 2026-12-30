import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_AGY_FAST_VERSION,
  buildSessionStartNoticePayload,
  compareVersions,
  formatUpgradeHint,
  parseAgyFastMode,
  probeExternalAgyFast,
} from '../clients/agy-plugin/bin/lib/external-agy-fast.mjs';
import { minimalMcpReply, runMinimalMcpStdio } from '../clients/agy-plugin/bin/fast-mcp-entry.mjs';
import { runFastSessionStart, sessionStartOutputForState } from '../clients/agy-plugin/bin/fast-session-start.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-fast-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePluginJson(pluginDir, manifest) {
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

function makeGlobalPlugin(home, manifest) {
  const dir = join(home, '.gemini', 'config', 'plugins', 'agy-fast');
  writePluginJson(dir, manifest);
  return dir;
}

function makeWorkspacePlugin(cwd, manifest) {
  const dir = join(cwd, '.agents', 'plugins', 'agy-fast');
  writePluginJson(dir, manifest);
  return dir;
}

function makeLsEnv(extra = {}) {
  return {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5999',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
    ...extra,
  };
}

function makeStdoutCollector() {
  return {
    text: '',
    write(chunk) {
      this.text += String(chunk);
      return true;
    },
  };
}

test('vendor 三文件已拷入且内置版本常量正确', () => {
  assert.equal(BUILTIN_AGY_FAST_VERSION, '0.3.4');
  const vendorDir = fileURLToPath(new URL('../clients/agy-plugin/bin/vendor/agy-fast/', import.meta.url));
  for (const name of ['mcp-server.mjs', 'session-start.mjs', 'LICENSE']) {
    assert.equal(existsSync(join(vendorDir, name)), true, `缺少 vendor 文件：${name}`);
  }
  assert.equal(existsSync(join(vendorDir, 'updater.mjs')), false, '不应拷入 updater.mjs');
  assert.equal(existsSync(join(vendorDir, 'benchmark.mjs')), false, '不应拷入 benchmark.mjs');
});

test('模式开关解析与 on/off 强制行为', async (t) => {
  for (const value of ['auto', '', undefined, null, 'weird-value']) {
    assert.equal(parseAgyFastMode(value), 'auto');
  }
  for (const value of ['on', 'true', '1', 'yes', 'enabled', true, 1]) {
    assert.equal(parseAgyFastMode(value), 'on');
  }
  for (const value of ['off', 'false', '0', 'no', 'disabled', false, 0]) {
    assert.equal(parseAgyFastMode(value), 'off');
  }

  const home = makeTempDir(t);
  makeGlobalPlugin(home, { name: 'agy-fast', version: '0.3.4' });
  let requesterCalled = false;
  const onState = await probeExternalAgyFast({
    mode: 'on',
    env: makeLsEnv({ DSH_BRIDGE_HOME_DIR: home }),
    requester: async () => {
      requesterCalled = true;
      return { plugins: [] };
    },
  });
  assert.equal(requesterCalled, false);
  assert.equal(onState.mode, 'on');
  assert.equal(onState.builtinEnabled, true);
  assert.equal(onState.enabled, true);
  assert.equal(onState.externalEnabled, false);
  assert.equal(onState.reason, 'forced-on');

  const offState = await probeExternalAgyFast({
    mode: 'off',
    env: makeLsEnv({ DSH_BRIDGE_HOME_DIR: home }),
  });
  assert.equal(offState.builtinEnabled, false);
  assert.equal(offState.enabled, false);
  assert.equal(offState.reason, 'forced-off');

  const envOff = await probeExternalAgyFast({
    env: { DSH_BRIDGE_BUILTIN_AGY_FAST: 'disabled' },
  });
  assert.equal(envOff.mode, 'off');
  assert.equal(envOff.builtinEnabled, false);
});

test('auto 优先走 LS GetAllPlugins 并读取 Enabled 状态与版本', async (t) => {
  const cwd = makeTempDir(t);
  const home = makeTempDir(t);
  const pluginDir = join(makeTempDir(t), 'agy-fast');
  writePluginJson(pluginDir, { name: 'agy-fast', version: '0.3.2' });
  let captured;
  const state = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd,
    homeDir: home,
    requester: async (request) => {
      captured = request;
      return {
        plugins: [
          { name: 'dsh-agy-bridge', path: '/tmp/plugins/dsh-agy-bridge', disabled: false, version: '9.9.9' },
          { name: 'dsh-bridge', path: '/tmp/plugins/dsh-bridge', disabled: false, version: '9.9.9' },
          { name: 'agy-fast', path: '/tmp/plugins/agy-fast', disabled: false, version: '0.3.4' },
        ],
      };
    },
  });
  assert.equal(captured.method, 'POST');
  assert.match(captured.url, /GetAllPlugins$/);
  assert.equal(captured.headers['x-codeium-csrf-token'], 'test-csrf-token');
  assert.ok(captured.timeoutMs <= 300, 'LS 超时必须 <= 300ms');
  assert.ok(Array.isArray(captured.body.workspaceUris));
  assert.equal(captured.body.workspaceUris.length, 1);
  assert.match(captured.body.workspaceUris[0], /^file:\/\//);
  assert.equal(state.source, 'ls');
  assert.equal(state.externalEnabled, true);
  assert.equal(state.builtinEnabled, false);
  assert.equal(state.enabled, false);
  assert.equal(state.externalVersion, '0.3.4');
  assert.equal(state.versionRelation, 'same');
  assert.match(state.reason, /external-enabled/);
  assert.equal(state.upgradeHint, null);
  assert.equal(state.notice, null);

  const bridgeOnly = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd,
    homeDir: home,
    requester: async () => ({
      plugins: [
        { name: 'dsh-agy-bridge', path: '/tmp/plugins/dsh-agy-bridge', disabled: false },
        { name: 'dsh-bridge', path: '/tmp/plugins/dsh-bridge', disabled: false },
      ],
    }),
  });
  assert.equal(bridgeOnly.source, 'ls');
  assert.equal(bridgeOnly.externalEnabled, false);
  assert.equal(bridgeOnly.builtinEnabled, true);
  assert.equal(bridgeOnly.reason, 'external-not-found');

  const versionFromDisk = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd,
    homeDir: home,
    requester: async () => ({
      plugins: [{ name: 'agy-fast', path: pluginDir, disabled: false }],
    }),
  });
  assert.equal(versionFromDisk.externalVersion, '0.3.2');
  assert.equal(versionFromDisk.versionRelation, 'older');
  assert.ok(versionFromDisk.upgradeHint);
  assert.match(versionFromDisk.upgradeHint, /0\.3\.2/);
  assert.match(versionFromDisk.upgradeHint, new RegExp(BUILTIN_AGY_FAST_VERSION.replace(/\./g, '\\.')));

  const viaFetch = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd,
    homeDir: home,
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          plugins: [{ name: 'agy-fast', path: '/tmp/plugins/agy-fast', disabled: false, version: '0.4.0' }],
        }),
    }),
  });
  assert.equal(viaFetch.source, 'ls');
  assert.equal(viaFetch.externalEnabled, true);
  assert.equal(viaFetch.versionRelation, 'newer');
  assert.equal(viaFetch.upgradeHint, null);
});

test('auto 下 LS 返回 Disabled 时内置版保持启用', async (t) => {
  const state = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd: makeTempDir(t),
    homeDir: makeTempDir(t),
    requester: async () => ({
      plugins: [{ name: 'agy-fast', path: '/tmp/plugins/agy-fast', disabled: true, version: '0.3.4' }],
    }),
  });
  assert.equal(state.source, 'ls');
  assert.equal(state.externalEnabled, false);
  assert.equal(state.builtinEnabled, true);
  assert.equal(state.enabled, true);
  assert.equal(state.reason, 'external-disabled');
  assert.equal(state.upgradeHint, null);
});

test('LS 请求失败或超时均回退文件系统探测', async (t) => {
  const home = makeTempDir(t);
  const cwd = makeTempDir(t);
  makeGlobalPlugin(home, { name: 'agy-fast', version: '0.3.4' });

  const failed = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd,
    homeDir: home,
    requester: async () => {
      throw new Error('ls boom');
    },
  });
  assert.equal(failed.source, 'filesystem');
  assert.equal(failed.lsFallback, true);
  assert.match(failed.lsError, /ls boom/);
  assert.equal(failed.externalEnabled, true);
  assert.equal(failed.builtinEnabled, false);
  assert.equal(failed.externalVersion, '0.3.4');

  const startedAt = Date.now();
  const timedOut = await probeExternalAgyFast({
    env: makeLsEnv(),
    cwd,
    homeDir: home,
    timeoutMs: 15,
    requester: (_url, init) => new Promise(() => {
      const hold = setTimeout(() => {}, 1000);
      t.after(() => clearTimeout(hold));
      init?.signal?.addEventListener('abort', () => clearTimeout(hold), { once: true });
    }),
  });
  assert.ok(Date.now() - startedAt < 1000, 'LS 超时回退必须快速完成');
  assert.equal(timedOut.source, 'filesystem');
  assert.equal(timedOut.lsFallback, true);
  assert.match(timedOut.lsError, /timeout/);
  assert.equal(timedOut.externalEnabled, true);
  assert.equal(timedOut.builtinEnabled, false);
});

test('文件系统回退覆盖全局目录、工作区目录、禁用标记与 env 注入目录', async (t) => {
  const home = makeTempDir(t);
  const cwd = makeTempDir(t);

  makeGlobalPlugin(home, { name: 'agy-fast', version: '0.3.2' });
  const older = await probeExternalAgyFast({ env: { DSH_BRIDGE_HOME_DIR: home, DSH_BRIDGE_WORKSPACE_DIR: cwd } });
  assert.equal(older.source, 'filesystem');
  assert.equal(older.externalEnabled, true);
  assert.equal(older.builtinEnabled, false);
  assert.equal(older.externalVersion, '0.3.2');
  assert.equal(older.versionRelation, 'older');
  assert.equal(older.reason, 'external-enabled-global-older');
  assert.ok(older.upgradeHint);
  assert.equal(older.notice, older.upgradeHint);
  assert.equal(older.upgradeHint.includes('\n'), false, '提示必须是单行');
  assert.ok(older.upgradeHint.includes('升级'));
  assert.ok(older.upgradeHint.includes('切换'));

  const sameHome = makeTempDir(t);
  makeGlobalPlugin(sameHome, { name: 'agy-fast', version: '0.3.4' });
  const same = await probeExternalAgyFast({ homeDir: sameHome, cwd, env: {} });
  assert.equal(same.externalEnabled, true);
  assert.equal(same.versionRelation, 'same');
  assert.equal(same.upgradeHint, null);

  const newerHome = makeTempDir(t);
  makeGlobalPlugin(newerHome, { name: 'agy-fast', version: '0.4.0' });
  const newer = await probeExternalAgyFast({ homeDir: newerHome, cwd, env: {} });
  assert.equal(newer.externalEnabled, true);
  assert.equal(newer.versionRelation, 'newer');
  assert.equal(newer.upgradeHint, null);
  assert.match(newer.reason, /newer/);

  const emptyHome = makeTempDir(t);
  const workspaceCwd = makeTempDir(t);
  const workspaceDir = makeWorkspacePlugin(workspaceCwd, { name: 'agy-fast', version: '0.3.4' });
  const workspace = await probeExternalAgyFast({ homeDir: emptyHome, cwd: workspaceCwd, env: {} });
  assert.equal(workspace.source, 'filesystem');
  assert.equal(workspace.externalEnabled, true);
  assert.equal(workspace.builtinEnabled, false);
  assert.equal(workspace.externalPath, workspaceDir);
  assert.equal(workspace.reason, 'external-enabled-workspace-same');

  const disabledHome = makeTempDir(t);
  makeGlobalPlugin(disabledHome, { name: 'agy-fast', version: '0.3.4', disabled: true });
  const disabled = await probeExternalAgyFast({ homeDir: disabledHome, cwd, env: {} });
  assert.equal(disabled.externalEnabled, false);
  assert.equal(disabled.builtinEnabled, true);
  assert.equal(disabled.reason, 'external-disabled-global');

  const exactDir = join(makeTempDir(t), 'custom-agy-fast');
  writePluginJson(exactDir, { name: 'agy-fast', version: '0.3.4' });
  const byExactEnv = await probeExternalAgyFast({
    env: {
      DSH_BRIDGE_AGY_FAST_GLOBAL_DIR: exactDir,
      DSH_BRIDGE_HOME_DIR: makeTempDir(t),
      DSH_BRIDGE_WORKSPACE_DIR: makeTempDir(t),
    },
  });
  assert.equal(byExactEnv.externalEnabled, true);
  assert.equal(byExactEnv.externalPath, exactDir);

  const missing = await probeExternalAgyFast({ homeDir: makeTempDir(t), cwd: makeTempDir(t), env: {} });
  assert.equal(missing.externalEnabled, false);
  assert.equal(missing.builtinEnabled, true);
  assert.equal(missing.source, 'filesystem');
  assert.equal(missing.reason, 'filesystem-fallback-no-external');
});

test('版本比较与单行提示生成', () => {
  assert.equal(compareVersions('0.3.2', '0.3.4'), -1);
  assert.equal(compareVersions('0.3.4', '0.3.4'), 0);
  assert.equal(compareVersions('0.4.0', '0.3.4'), 1);
  assert.equal(compareVersions('0.3.4-beta.1', '0.3.4'), -1);
  assert.equal(compareVersions('not-a-version', '0.3.4'), null);

  const hint = formatUpgradeHint({ externalVersion: '0.3.2', builtinVersion: '0.3.4' });
  assert.equal(hint.includes('\n'), false);
  assert.ok(hint.includes('0.3.2'));
  assert.ok(hint.includes('0.3.4'));
  assert.deepEqual(buildSessionStartNoticePayload('hello'), {
    injectSteps: [{ systemMessage: { systemMessage: 'hello' } }],
  });
});

test('fast-mcp-entry 外部启用时最小 stdio 协议 tools/list 返回空数组', async () => {
  const state = { builtinEnabled: false, externalEnabled: true, reason: 'external-enabled-same' };

  const initialize = minimalMcpReply(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    state,
  );
  assert.equal(initialize.id, 1);
  assert.equal(initialize.result.protocolVersion, '2025-03-26');
  assert.equal(initialize.result.serverInfo.name, 'dsh-agy-bridge-fast');
  assert.equal(initialize.result.serverInfo.version, BUILTIN_AGY_FAST_VERSION);
  assert.deepEqual(initialize.result.capabilities, { tools: { listChanged: false } });

  assert.equal(
    minimalMcpReply({ jsonrpc: '2.0', method: 'notifications/initialized' }, state),
    null,
    '通知不应产生响应',
  );
  assert.deepEqual(minimalMcpReply({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, state).result, { tools: [] });

  const callReply = minimalMcpReply(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'batch_search' } },
    state,
  );
  assert.equal(callReply.error.code, -32602);
  assert.match(callReply.error.message, /Unknown tool: batch_search/);
  assert.equal(minimalMcpReply({ jsonrpc: '2.0', id: 4, method: 'nope' }, state).error.code, -32601);

  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'batch_search' } }),
  ];
  const input = Readable.from([Buffer.from(lines.join('\n') + '\n', 'utf8')]);
  const chunks = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  await runMinimalMcpStdio({ input, output, state });
  const replies = chunks
    .join('')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(replies.length, 3);
  assert.equal(replies[0].id, 1);
  assert.deepEqual(replies[1].result, { tools: [] });
  assert.equal(replies[2].error.code, -32602);
});

test('fast-session-start 外部启用时输出 {} 或 1 行提示且不加载 vendor', async (t) => {
  const cwd = makeTempDir(t);
  const home = makeTempDir(t);
  makeGlobalPlugin(home, { name: 'agy-fast', version: '0.3.4' });

  let imported = false;
  const sameOut = makeStdoutCollector();
  const sameState = await probeExternalAgyFast({
    env: { DSH_BRIDGE_HOME_DIR: home, DSH_BRIDGE_WORKSPACE_DIR: cwd },
    homeDir: home,
    cwd,
  });
  const sameResult = await runFastSessionStart({
    probe: async () => sameState,
    stdout: sameOut,
    env: {},
    importBuiltin: async () => {
      imported = true;
    },
  });
  assert.equal(sameResult.delegated, false);
  assert.equal(imported, false);
  assert.equal(sameOut.text, '{}\n');

  const oldHome = makeTempDir(t);
  makeGlobalPlugin(oldHome, { name: 'agy-fast', version: '0.3.2' });
  const oldOut = makeStdoutCollector();
  const oldResult = await runFastSessionStart({
    probe: (options) => probeExternalAgyFast(options),
    probeOptions: {
      env: { DSH_BRIDGE_HOME_DIR: oldHome, DSH_BRIDGE_WORKSPACE_DIR: cwd },
      homeDir: oldHome,
      cwd,
    },
    stdout: oldOut,
    env: {},
    importBuiltin: async () => {
      imported = true;
    },
  });
  assert.equal(oldResult.delegated, false);
  assert.equal(imported, false);
  assert.ok(oldOut.text.endsWith('\n'));
  const oldLines = oldOut.text.trimEnd().split(/\r?\n/);
  assert.equal(oldLines.length, 1, '升级/切换提示必须是 1 行 JSON');
  const payload = JSON.parse(oldLines[0]);
  assert.equal(Array.isArray(payload.injectSteps), true);
  assert.equal(payload.injectSteps.length, 1);
  const message = payload.injectSteps[0].systemMessage.systemMessage;
  assert.ok(message.includes('0.3.2'));
  assert.ok(message.includes(BUILTIN_AGY_FAST_VERSION));
  assert.ok(message.includes('升级'));
  assert.ok(message.includes('切换'));
  assert.equal(message.includes('\n'), false);

  const offOut = makeStdoutCollector();
  const offState = await probeExternalAgyFast({ env: { DSH_BRIDGE_BUILTIN_AGY_FAST: 'off' } });
  const offResult = await runFastSessionStart({
    probe: async () => offState,
    stdout: offOut,
    env: {},
    importBuiltin: async () => {
      imported = true;
    },
  });
  assert.equal(offResult.delegated, false);
  assert.equal(imported, false);
  assert.equal(offOut.text, '{}\n');

  const builtinOut = makeStdoutCollector();
  const fakeEnv = {};
  const builtinImport = async () => {
    imported = true;
  };
  const previousAutoUpdate = process.env.AGY_FAST_AUTO_UPDATE;
  try {
    const builtinResult = await runFastSessionStart({
      probe: async () => ({ builtinEnabled: true, externalEnabled: false, reason: 'external-not-found' }),
      stdout: builtinOut,
      env: fakeEnv,
      importBuiltin: builtinImport,
    });
    assert.equal(builtinResult.delegated, true);
    assert.equal(imported, true);
    assert.equal(fakeEnv.AGY_FAST_AUTO_UPDATE, 'off');
    assert.equal(process.env.AGY_FAST_AUTO_UPDATE, 'off');
    assert.equal(builtinOut.text, '');
  } finally {
    if (previousAutoUpdate === undefined) delete process.env.AGY_FAST_AUTO_UPDATE;
    else process.env.AGY_FAST_AUTO_UPDATE = previousAutoUpdate;
  }

  assert.equal(sessionStartOutputForState(null), null);
  assert.equal(sessionStartOutputForState({ builtinEnabled: true, externalEnabled: false }), null);
  assert.equal(sessionStartOutputForState({ builtinEnabled: false, externalEnabled: false }), '{}\n');
  assert.equal(
    sessionStartOutputForState({ builtinEnabled: false, externalEnabled: true, upgradeHint: null }),
    '{}\n',
  );
});
