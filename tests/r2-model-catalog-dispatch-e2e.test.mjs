import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProductionModelAdapters, probeDispatchModelCatalog, resolveSavedDispatchModel } from '../dsh-plugin/lib/core/model-catalog.mjs';
import { patchSharedSettings } from '../dsh-plugin/lib/core/plugin-settings.mjs';
import { AgyDriver } from '../dsh-plugin/lib/drivers/agy/agy-driver.mjs';
import { runViaAcp } from '../dsh-plugin/lib/drivers/agy/acp-driver.mjs';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';

const helium = 'gemini-4-helium-medium';

async function saveDiscoveredModel(t) {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapters = createProductionModelAdapters({
    agyDriver: { listModels: async () => [{ id: helium }] },
  });
  const catalog = await probeDispatchModelCatalog({ adapters, cache: new Map() });
  assert.deepEqual(catalog.models.slice(0, 3), ['inherit', 'auto', helium]);
  const file = join(root, 'settings.json');
  const save = (model, revision) => {
    const result = patchSharedSettings(
      { overrides: { 'modelScene.agyModel': model } },
      { settingsPath: file, expectedRevision: revision },
    );
    assert.equal(result.ok, true, String(result.error || result.code));
  };
  save(catalog.models[2], 0);
  return { root, file, save };
}

test('catalog deduplicates reads, isolates instances and ignores out-of-order refreshes', async () => {
  const waiting = [];
  const adapter = () => new Promise((resolve) => waiting.push(resolve));
  const options = { adapter, cache: new Map() };
  const first = probeDispatchModelCatalog(options);
  const shared = probeDispatchModelCatalog(options);
  const fresh = probeDispatchModelCatalog({ ...options, refresh: true });
  const other = probeDispatchModelCatalog({ ...options, cache: new Map() });
  await Promise.resolve();
  assert.equal(waiting.length, 3);
  waiting[1]([helium]);
  waiting[2](['other']);
  assert.deepEqual((await fresh).dynamicModels, [helium]);
  assert.deepEqual((await other).dynamicModels, ['other']);
  waiting[0](['retired']);
  assert.deepEqual((await shared).models, (await first).models);
  const cached = await probeDispatchModelCatalog(options);
  assert.equal(cached.status, 'cache-hit');
  assert.deepEqual(cached.dynamicModels, [helium]);
});

test('production adapters report actionable failures and keep a bounded offline list', async () => {
  for (const [code, reason] of [['NOT_LOGGED_IN', 'not-logged-in'], ['ETIMEDOUT', 'timeout'], ['ENOENT', 'unsupported']]) {
    const adapters = createProductionModelAdapters({
      agyDriver: { listModels() { throw Object.assign(new Error('private detail'), { code }); } },
    });
    const result = await probeDispatchModelCatalog({ cache: new Map(), adapters });
    assert.equal(result.fallbackReason, reason);
    assert.ok(result.staticModels.length > 0 && result.staticModels.length < 10);
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
  const settings = { overrides: { modelScene: { defaultModel: helium, agyModel: 'inherit' } } };
  assert.equal(resolveSavedDispatchModel({ settings }).passModel, false);
  assert.equal(resolveSavedDispatchModel({ settings, model: 'override' }).model, 'override');
  delete settings.overrides.modelScene.agyModel;
  assert.equal(resolveSavedDispatchModel({ settings }).model, helium);
});

test('saved dynamic model reaches native agy_run CLI arguments, inherit removes the switch', async (t) => {
  const { root, file, save } = await saveDiscoveredModel(t);
  const agyDriver = new AgyDriver({
    allowedWorkspaces: [root],
    probeFn: () => ({ available: true, provider: 'agy', binPath: process.execPath }),
  });
  const calls = [];
  agyDriver._spawnCli = async (_bin, args) => {
    calls.push(args);
    const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'target-default';
    const stdout = [
      { event: 'init', init: { model } },
      { event: 'result', result: { response: 'done' } },
    ].map((row) => JSON.stringify(row)).join('\n');
    return { stdout, exitCode: 0 };
  };
  const ctx = { tools: { register() {} } };
  const handle = await registerUnifiedDshTools(ctx, {
    settingsPath: file, store: { listWorkspaces: () => [root] }, agyDriver,
    probes: { agy: { available: true }, codex: { available: false } },
  });
  const run = handle.tools.get('agy_run');
  const first = await run.handler({ cwd: root, prompt: 'test' });
  assert.equal(first.ok, true, first.error);
  assert.equal(calls[0][calls[0].indexOf('--model') + 1], helium);
  assert.equal(first.requestedModel, helium);
  assert.equal(first.confirmedModel, helium);
  assert.equal(first.text, 'done');
  const explicit = await run.handler({ cwd: root, prompt: 'test', model: 'INHERIT' });
  assert.equal(explicit.confirmedModel, 'target-default');
  save('inherit', 1);
  const inherited = await run.handler({ cwd: root, prompt: 'test' });
  assert.equal(inherited.confirmedModel, 'target-default');
  assert.ok(calls.slice(1).every((args) => !args.includes('--model')));
});

test('real ACP transport sends set_model before prompt and reports rejected switches honestly', async (t) => {
  const { root } = await saveDiscoveredModel(t);
  const binary = join(root, 'acp-fixture.cjs');
  writeFileSync(binary, `
    const calls = [];
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, params, id } = JSON.parse(line);
      calls.push([method, params.modelId]);
      const reply = { jsonrpc: '2.0', id, result: {} };
      if (method === 'session/new') reply.result.sessionId = 'test-session';
      if (method === 'session/set_model') {
        if (params.sessionId !== 'test-session' || params.modelId === 'rejected') {
          delete reply.result;
          reply.error = { code: -32602, message: 'invalid model' };
        } else reply.result.modelId = params.modelId;
      }
      if (method === 'session/prompt') reply.result.text = JSON.stringify(calls);
      console.log(JSON.stringify(reply));
    });
  `);
  const turn = (model) => runViaAcp({
    agyBin: process.execPath, extraArgs: [binary], cwd: root, task: 'test', model, timeoutSec: 5,
  });
  const accepted = await turn(helium);
  assert.equal(accepted.ok, true, accepted.error);
  assert.deepEqual(JSON.parse(accepted.text).slice(-2), [['session/set_model', helium], ['session/prompt', null]]);
  assert.equal(accepted.requestedModel, helium);
  assert.equal(accepted.confirmedModel, helium);
  const rejected = await turn('rejected');
  assert.equal(rejected.ok, true, rejected.error);
  assert.equal(rejected.model, null);
  assert.equal(rejected.modelConfirmationStatus, 'unconfirmed');
  assert.equal(rejected.fallbackFrom, 'rejected');
  assert.equal(rejected.modelSwitchFailureKind, 'rejected');
  const inherited = await turn('inherit');
  assert.equal(inherited.ok, true, inherited.error);
  assert.doesNotMatch(inherited.text, /set_model|inherit/);
});

test('local model cache supplies visible model IDs without creating a session', async (t) => {
  const { root } = await saveDiscoveredModel(t);
  writeFileSync(join(root, 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'gpt-next' }, { slug: 'hidden', visibility: 'hide' }],
  }));
  const adapters = createProductionModelAdapters({ codexHome: root });
  const result = await probeDispatchModelCatalog({ target: 'codex', adapters, cache: new Map() });
  assert.deepEqual(result.dynamicModels, ['gpt-next']);
});
