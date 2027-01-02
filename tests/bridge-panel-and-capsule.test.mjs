import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgePanel, mountBridgePanel } from '../dsh-plugin/lib/bridge-panel.mjs';
import bridgePlugin from '../dsh-plugin/index.js';
import { withIsolatedHome } from './helpers/isolated-home.mjs';
import { ignoresQuota, patchSharedSettings, readSharedSettings, resolveSettingsView } from '../dsh-plugin/lib/core/plugin-settings.mjs';
import { usageChanges } from '../dsh-plugin/lib/core/usage-policy.mjs';
import { quickHandoff, capsuleScript, createHandoffMonitor } from '../clients/agy-plugin/bin/lib/quick-handoff.mjs';
import { BridgeCapsuleRuntime } from '../clients/agy-plugin/bin/lib/bridge-capsule.mjs';
import { buildIntentGrantBody } from '../clients/agy-plugin/bin/hook-pre-invocation.mjs';

const providers = ['agy', 'codex'];
const src = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const target = '11111111-2222-3333-4444-555555555555';
function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'bridge-panel-'));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

test('Cordis default entry resolves to void, retains the list route and releases the bridge on unload', async () => {
  await withIsolatedHome(async ({ dshHome }) => {
    const routes = new Map();
    const disposers = [];
    let service;
    const ctx = {
      provide(name, value) { if (name === 'dshAgyCodexBridge') service = value; },
      inject(deps, setup) { if (deps.includes('connection')) setup(ctx); },
      connection: { fetch: { register(route) { routes.set(route.path, route); } } },
      effect(setup, label) {
        const dispose = setup();
        if (label === 'dsh-agy-codex:lifecycle') disposers.push(dispose);
        return dispose;
      },
    };
    let status;
    try {
      const result = await bridgePlugin.apply(ctx, {
        port: 0, discoveryDir: dshHome, peerTools: false, injectPromptContext: false, progressRules: false,
      });
      // Cordis 4.3 rejects a service object as an invalid teardown effect.
      assert.equal(result, undefined);
      assert.equal(typeof service?.dispose, 'function');
      assert.equal(disposers.length, 1);
      const discovery = JSON.parse(readFileSync(join(dshHome, 'dsh-codex-client.json'), 'utf8'));
      status = () => fetch('http://127.0.0.1:' + discovery.port + '/bridge/status', {
        headers: { authorization: 'Bearer ' + discovery.readSecret, connection: 'close' },
        signal: AbortSignal.timeout(2500),
      });
      assert.equal((await (await status()).json()).ok, true);
      const route = routes.get('/api/bridge-panel/list');
      const res = await route.fetch(new Request('http://localhost' + route.path, {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', method: 'bridge-panel/list', rpcId: 'probe', payload: {} }),
      }));
      assert.equal(res.status, 200);
      assert.equal((await res.json()).result.ok, true);
    } finally {
      for (const dispose of disposers) await dispose();
      if (!disposers.length) await service?.dispose();
    }
    await assert.rejects(status, /fetch failed/);
  });
});

test('DSH owner routes use the shared API, apply only to the selected session and clear on auto', async () => {
  const panel = createBridgePanel({ providers, runtime: () => null });
  let prompt;
  const handlers = new Map();
  const ctx = {
    inject: (_, cb) => cb(ctx), effect: cb => cb(),
    systemPrompt: { context: def => { prompt = def.text; } },
    connection: { fetch: { register: api => handlers.set(api.path, api) } },
  };
  mountBridgePanel(ctx, panel, c => c.agent.id);
  const route = handlers.get('/api/bridge-panel/route');
  assert.deepEqual(route.methods, ['POST']);
  const post = body => route.fetch(new Request('http://localhost/api/bridge-panel/route',
    { method: 'POST', body: JSON.stringify(body) }));
  assert.equal((await post({ provider: 'agy' })).status, 400);
  const choose = async provider => (await (await post({
    type: 'client-request', method: 'bridge-panel/route', rpcId: '123', payload: { session: 'a', provider },
  })).json()).result;
  assert.equal((await choose('invalid')).ok, false);
  for (const app of providers) {
    assert.equal((await choose(app)).value.provider, app);
    assert.ok(prompt({ agent: { id: 'a' } }).includes(app + '_run'));
    assert.equal(prompt({ agent: { id: 'b' } }), '');
  }
  await choose('auto');
  assert.equal(prompt({ agent: { id: 'a' } }), '');
});

test('quota preferences are independent of inherited history limits, persist and reach DSH guidance', t => {
  const env = { DSH_BRIDGE_DSH_HOME: temp(t) };
  const read = () => readSharedSettings({ env });
  for (const app of providers) {
    const key = 'endpointQuota.' + app + '.ignoreQuota';
    const before = resolveSettingsView(read(), {}, {}).presets.usage;
    assert.deepEqual(usageChanges(before, before.basePreset, { [key]: true }), [{ key, before: false, after: true }]);
    assert.ok(patchSharedSettings({ overrides: { [key]: true } }, { env }).ok);
    assert.ok(patchSharedSettings({ basePreset: 'economy' }, { env }).ok);
    const panel = createBridgePanel({ providers, runtime: () => null, ignoreQuota: name => ignoresQuota(read(), name) });
    assert.match(panel.guidance('a'), /不用考虑剩余额度/);
    for (const name of providers) assert.equal(ignoresQuota(read(), name), name === app);
    assert.deepEqual(usageChanges(resolveSettingsView(read(), {}, {}).presets.usage, 'economy'), []);
    assert.ok(patchSharedSettings({ overrides: { [key]: false } }, { env }).ok);
    assert.equal(panel.guidance('a'), '');
  }
});

test('DSH shows active jobs and synchronous runs, and opens results only by a known DSH job id', async t => {
  const jobsRoot = temp(t);
  const rows = [
    { jobId: 'a1', provider: 'agy', metadata: { sessionId: 'parent', stage: 'agy_run' },
      promptPreview: 'first task', status: 'waiting_input', pids: [13], resultPath: 'private' },
    { jobId: 'b2', provider: 'agy', status: 'completed', metadata: { source: 'other' } },
  ];
  const runtime = { jobsRoot, listJobs: () => rows, getJob: id => ({ job: rows.find(row => row.jobId === id) }) };
  const panel = createBridgePanel({ providers, runtime: () => runtime });
  const list = async () => (await panel.handle('list')).value.rows;
  const [one] = await list();
  assert.equal((await list()).length, 1);
  assert.ok(one.active);
  assert.equal(one.session, 'parent');
  assert.equal(one.resultPath, undefined);
  assert.equal(one.pids, undefined);
  assert.equal((await panel.handle('detail', { id: 'b2' })).ok, false);
  rows[0].status = 'completed';
  mkdirSync(join(jobsRoot, 'a1'));
  writeFileSync(join(jobsRoot, 'a1', 'result.md'), 'verified result');
  assert.equal((await panel.handle('detail', { id: 'a1' })).value.text, 'verified result');
  const result = await panel.track({ session: 'p', provider: 'agy', prompt: 'review' }, async () => {
    assert.equal((await list())[0].status, 'running');
    return { ok: false, error: 'failed', model: 'local-model' };
  });
  assert.equal(result.ok, false);
  const sync = (await list()).find(row => row.session === 'p');
  assert.equal(sync.status, 'failed');
  assert.equal(sync.model, 'local-model');
  assert.equal((await panel.handle('detail', { id: sync.id })).value.text, 'failed');
});

test('history distinguishes failed loads from empty results and stops scheduling when closed', async t => {
  const source = readFileSync(new URL('../dsh-plugin/lib/bridge-client.mjs', import.meta.url), 'utf8');
  const logic = source.slice(source.indexOf('function grouped('), source.indexOf('function Panel('));
  const state = [], effects = [];
  let cursor, calls = 0;
  const useState = initial => {
    const i = cursor++;
    if (!(i in state)) state[i] = initial;
    return [state[i], value => { state[i] = value; }];
  };
  const History = new Function('h', 'useState', 'useEffect', logic + '\nreturn History')(
    (type, props, ...children) => ({ type, props, children }), useState, fn => effects.push(fn));
  const rpc = async () => {
    if (++calls === 1) throw new Error('读取会话历史超时，请稍后刷新。');
    return { rows: [], pending: calls === 2 ? 10 : 0 };
  };
  const render = () => {
    cursor = effects.length = 0;
    return History({ rpc }).children[0];
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  render();
  effects[0]();
  await new Promise(resolve => setImmediate(resolve));
  const failed = render();
  assert.match(JSON.stringify(failed), /读取会话历史超时/);
  assert.doesNotMatch(JSON.stringify(failed), /暂无记录/);
  const refresh = failed.children[0].children[1].props.onClick;
  await refresh();
  assert.match(JSON.stringify(render()), /剩余 10 条/);
  const cleanup = effects[1]();
  cleanup();
  t.mock.timers.tick(1000);
  assert.equal(calls, 2);
  effects[1]();
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(JSON.stringify(render()), /暂无记录/);
});

test('the Agent switch survives each personal filter and a round trip through Agent only', () => {
  const source = readFileSync(new URL('../dsh-plugin/lib/bridge-client.mjs', import.meta.url), 'utf8');
  const logic = source.slice(source.indexOf('function sidebarView('), source.indexOf('function sidebarFilter('));
  const [restore, pick] = new Function(logic + '\nreturn [sidebarView, sidebarChoice]')();
  for (const base of ['default', 'show', 'only']) {
    const hidden = restore(base);
    assert.deepEqual(hidden, { base, include:false, solo:false });
    const included = pick(hidden, 'include');
    assert.equal(included.include, true);
    for (const before of [hidden, included]) {
      for (const choice of ['default','show','only']) assert.deepEqual(pick(before, choice), { ...before, base:choice });
      const solo = pick(before, 'solo');
      assert.equal(solo.solo,true);
      assert.deepEqual(pick(restore('show', JSON.parse(JSON.stringify(solo))), 'solo'), before);
    }
    assert.deepEqual(pick(restore('show', included),'include'),hidden);
  }
});

test('the AGY desktop owns the handoff sidecar independently of MCP stdio', () => {
  const root = new URL('../clients/agy-plugin/sidecars/bridge_handoff/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('sidecar.json',root)));
  assert.equal(manifest.has_web_ui, false);
  assert.equal(manifest.command,'node');
  assert.equal(manifest.args.length,1);
  const code = readFileSync(new URL(manifest.args[0],root),'utf8');
  assert.match(code, /createHandoffMonitor\(\)/);
  assert.match(code, /monitor\.stop\(\)/);
});

test('AGY waits for a verified editor and reattaches once after navigation or disconnection', async () => {
  const tasks = [], pages = [];
  let attempts = 0;
  const monitor = createHandoffMonitor({
    schedule(fn) { tasks.push(fn); return { unref() {} }; },
    discover: async opts => {
      assert.equal(opts.force, true);
      return { verified: true, matched: ++attempts > 1 };
    },
    connect: async () => {
      const page = new EventEmitter();
      pages.push(page);
      page.close = () => page.emit('disconnected');
      page.send = async method => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 123 };
        if (method === 'Runtime.evaluate') return { result: { value: attempts > 2 } };
      };
      return page;
    },
  });
  await Promise.all([monitor.start(), monitor.start()]);
  assert.equal(pages.length, 0);
  assert.equal(tasks.length, 1);
  await tasks.shift()();
  assert.equal(await monitor.mounted(), false);
  await tasks.shift()();
  assert.equal(await monitor.mounted(), true);
  pages.at(-1).emit('Runtime.executionContextDestroyed', { executionContextId: 321 });
  assert.equal(tasks.length, 0);
  pages.at(-1).emit('Runtime.executionContextDestroyed', { executionContextId: 123 });
  pages.at(-1).close();
  assert.equal(tasks.length, 1);
  await tasks.shift()();
  pages.at(-1).close();
  await tasks.shift()();
  assert.equal(attempts, 5);
  assert.equal(tasks.length, 0);
  assert.equal(await monitor.mounted(), true);
  await monitor.stop();
  assert.equal(await monitor.mounted(), false);
  await monitor.start();
  assert.equal(tasks.length, 0);
  assert.equal(attempts, 5);
});

test('AGY stops retrying when no unique verified editor becomes available', async () => {
  const tasks = [];
  let connections = 0;
  const monitor = createHandoffMonitor({
    schedule(fn) { tasks.push(fn); return {}; },
    discover: async () => ({ verified: false, matched: true }),
    connect: async () => { connections++; },
  });
  await monitor.start();
  for (let i = 0; i < 10 && tasks.length; i++) await tasks.shift()();
  assert.equal(tasks.length, 0);
  assert.equal(connections, 0);
  assert.equal(await monitor.mounted(), false);
});

test('the AGY capsule recovers when the composer arrives after initial page loading', t => {
  let anchor = null, changed;
  class Observer {
    constructor(handler) { changed = handler; }
    observe() {}
    disconnect() {}
  }
  const runtime = new BridgeCapsuleRuntime({
    window: {}, document: {}, MutationObserver: Observer,
    getAnchor: () => anchor, mountFailureLimit: 1,
  });
  t.after(() => runtime.stop());
  runtime.start();
  assert.equal(runtime.isCircuitOpen(), true);
  changed([{ type: 'childList', target: {} }]);
  assert.equal(runtime.isCircuitOpen(), true);
  anchor = {};
  changed([{ type: 'childList', target: {} }]);
  assert.equal(runtime.isCircuitOpen(), false);
});


test('AGY remounts after a footer replacement while a previous frame is suspended', async t => {
  let change, mounts = 0;
  const cancelled = [];
  class Observer {
    constructor(handler) { change = handler; }
    observe() {}
    disconnect() {}
  }
  const anchor = {};
  const runtime = new BridgeCapsuleRuntime({
    window: {}, document: {}, MutationObserver: Observer, getAnchor: () => anchor,
    requestAnimationFrame: () => 42, cancelAnimationFrame: handle => cancelled.push(handle),
    measureAvailablePx: () => 300,
  });
  runtime._ensureMounted = () => {
    mounts++;
    runtime._mountedHost = { isConnected:true };
    return { ok:true, host:runtime._mountedHost };
  };
  t.after(() => runtime.stop());
  runtime.start();
  runtime.refresh();
  const host = runtime.getHost();
  host.isConnected = false;
  const removal = [{ type:'childList', target:anchor, removedNodes:[host] }];
  change(removal);
  change(removal);
  await new Promise(resolve => setTimeout(resolve, 190));
  assert.equal(mounts, 2);
  assert.deepEqual(cancelled, [42]);
  change([{ type:'childList', target:anchor, addedNodes:[runtime.getHost()] }]);
  assert.equal(runtime._repairTimer, null);
  runtime._mountedHost.isConnected = false;
  change(removal);
  runtime.stop();
  assert.equal(runtime._repairTimer, null);
});

test('empty handoff never sends a prompt, coalesces clicks, links once and preserves the complete source ID', async () => {
  let calls = 0, links = 0;
  const deps = {
    create: async input => {
      calls++;
      assert.equal(input.requireIdleSource, true);
      assert.equal(Object.hasOwn(input, 'prompt'), false);
      return { ok: true, verified: true, targetConversationId: target };
    },
    link: async (from, to) => { links++; assert.equal(from, src); assert.equal(to, target); },
  };
  const [first, second] = await Promise.all([quickHandoff(src, deps), quickHandoff(src, deps)]);
  assert.deepEqual(first, second);
  assert.equal(calls, 1);
  assert.equal(links, 1);
  assert.equal(first.target, target);
  assert.ok(first.draft.includes(src));
  assert.match(first.draft, /dsh_quote_session.*provider="agy".*view="dialogue".*lastTurns=6/);
  assert.ok(first.draft.length < 180);
  const intent = buildIntentGrantBody({ conversationId:target, prompt:first.draft + '\n\n未发送的草稿：\n另一个 ID ' + target });
  assert.deepEqual(intent, { callerSessionId:target, targetSessionIds:[src], source:'agy-handoff' });
  assert.doesNotThrow(() => new Function(capsuleScript()));
});

test('handoff supplies the clipboard draft before creating and preserves it on failure', async () => {
  const id='cccccccc-1111-2222-3333-444444444444';
  const order=[];
  const reply=await quickHandoff(id,{
    onDraft:async x=>order.push(x.draft),
    create:async input=>{order.push('create');return {ok:false,errorCode:'SOURCE_METADATA_MISSING'};},
  });
  assert.deepEqual(order,[reply.draft,'create']);
  assert.ok(reply.draft.includes('dsh_quote_session') && reply.draft.includes(id));
  assert.match(reply.error,/工作区/);
  assert.doesNotMatch(reply.error,/Bridge/);
  const fallback=await quickHandoff(id,{
    create:async()=>{throw Error('unknown');},
  });
  assert.equal(fallback.draft, reply.draft);
  assert.ok(fallback.draft.includes(id));
  assert.equal(fallback.uncertain,true);
  assert.doesNotMatch(capsuleScript(),/showModal\(/);
});

test('a reload carries the explicitly included draft to the verified destination only', async t => {
  const from = 'aaaacccc-1111-2222-3333-444444444444';
  const prepared = await quickHandoff(from, {
    create: async () => ({ ok:true, verified:true, targetConversationId:target }),
    link: async () => {},
  });
  const carried = prepared.draft + '\n\n未发送的草稿：\n刚才的输入';
  const tasks = [], resumed = [], grants = [];
  let page, route = from;
  const monitor = createHandoffMonitor({
    request: async (path, options) => {
      grants.push({path, options});
      return {ok:true, granted:[{scope:'dialogue-session-only', targetSessionId:from}]};
    },
    discover: async () => ({ matched:true, verified:true }),
    schedule(fn) { tasks.push(fn); return { unref() {} }; },
    connect: async () => {
      page = new EventEmitter();
      page.close = () => {};
      page.send = async (method, options) => {
        if (method === 'Page.getFrameTree') return { frameTree:{ frame:{ id:'main', url:'http://127.0.0.1:9999/c/' + route } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 12 };
        if (method !== 'Runtime.evaluate') return;
        const code = options.expression;
        if (code.startsWith('window.__bridgeHandoffDraft(')) return { result:{ value:carried } };
        if (code.startsWith('void window.__bridgeHandoffResume(')) resumed.push(code);
        return { result:{value:true} };
      };
      return page;
    },
  });
  t.after(() => monitor.stop());
  await monitor.start();
  const activate = page.listeners('Runtime.bindingCalled')[0];
  await activate({ name:'__bridgeQuickHandoff', executionContextId:42, payload:from });
  assert.equal(grants.length,0);
  await page.listeners('Runtime.bindingCalled')[0]({ name:'__bridgeQuickHandoff', executionContextId:12, payload:from });
  assert.equal(grants.length,1);
  assert.equal(grants[0].path,'/v1/dialogue/intent-grant');
  assert.equal(grants[0].options.hookSource,'agy-handoff');
  assert.deepEqual(grants[0].options.body,{source:'agy-handoff', callerSessionId:target, targetSessionIds:[from]});
  for (route of [src, target, target]) {
    page.emit('Runtime.executionContextsCleared');
    await tasks.shift()();
    if (route !== target) assert.equal(resumed.length,0);
  }
  assert.equal(resumed.length,1);
  assert.ok(resumed[0].includes(JSON.stringify(carried)));
  assert.ok(resumed[0].includes('"granted":true'));
  assert.equal(prepared.draft.includes('刚才的输入'),false);
});

test('busy, unverified and uncertain creates do not switch the active conversation', async () => {
  let linked = false, reconciled = 0;
  const run = result => quickHandoff(target, {
    create: async () => result, link: async () => { linked = true; },
    reconcile: async () => { reconciled++; return { ok: false }; },
  });
  assert.match((await run({ ok: false, errorCode: 'SOURCE_NOT_IDLE' })).error, /还在运行/);
  assert.equal((await run({ ok: true, verified: false })).target, undefined);
  assert.equal((await run({ status: 'create_uncertain' })).uncertain, true);
  assert.equal(reconciled, 1);
  assert.equal(linked, false);
});
