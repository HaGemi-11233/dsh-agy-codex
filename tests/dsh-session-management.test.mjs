import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerUnifiedDshTools } from '../dsh-plugin/lib/tools/dsh-tools.mjs';
import { DshSessionManager } from '../dsh-plugin/lib/core/dsh-session-management.mjs';
import { createBridgePanel } from '../dsh-plugin/lib/bridge-panel.mjs';
import { addReceipt, matchAgentSession, normalizeSessionSnapshot } from '../dsh-plugin/lib/core/agent-history.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { createHostAdapter } from '../dsh-plugin/lib/core/dsh-host-adapter.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { dispatchTool as callTool } from '../clients/agy-plugin/bin/tri-agy-mcp.mjs';

const DAY = 86400000;
const bridgeRpc = 'agy-bridge-94597da9-75ed-4417-9638-2947edb29bc4';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sessions-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const workspaceRoot = path.join(stateDir, 'alpha');
  const other = path.join(stateDir, 'beta');
  const now = { time: 1700000000000 };
  const pending = new Set(), busy = new Set(), pinned = new Set();
  const items = [], history = new Map(), operations = [];
  const registry = {
    archivedSessionIds: [], pinnedSessionIds: [],
    async archiveSession(id, options) {
      assert.equal(options, undefined);
      operations.push(['archive', id]);
      if (id === 'activity') throw new Error('still active');
      if (id !== 'unconfirmed') this.archivedSessionIds.push(id);
    },
    async unarchiveSession(id) {
      operations.push(['restore', id]);
      this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id);
    },
  };
  const services = {
    workspaceRegistry: registry,
    sessionController: { list: async () => ({ items }) },
    sessionQuery: { readSession: async id => history.get(id) },
  };
  let command, removed = 0;
  let notify;
  const host = { on(name, fn) {
    assert.equal(name, 'domain/changed');
    notify = () => fn({ domain: 'workspace', table: '', operation: 'put', value: registry });
  }, inject(keys, fn) {
    assert.deepEqual(keys, ['commands']);
    fn({ commands: { register(def) { command = def; return () => removed++; } } });
  } };
  function makeManager(defaultAuto = false) {
    const manager = new DshSessionManager({
      defaultAuto, getService: key => services[key], stateDir, now: () => now.time,
      busy: id => busy.has(id), preference: id => ({ pinned: pinned.has(id) }),
      store: { listPendingAsks: ({ sessionId }) => pending.has(sessionId) ? [{}] : [] },
    });
    manager.start(host);
    t.after(() => manager.dispose());
    return manager;
  }
  const manager = makeManager();
  const add = (sessionId, end = 'completed', cwd = workspaceRoot, tracked = true) => {
    const item = { sessionId, cwd, updatedAt: now.time, running: false, title: 'Session ' + sessionId };
    items.push(item);
    const events = [];
    history.set(sessionId, { header: { id: sessionId, cwd }, events });
    if (tracked) manager.remember({ sessionId, workspaceRoot: cwd, clientId: 'agy' });
    if (end) {
      events.push({ type: 'turn/start', time: now.time },
        { type: 'user/message', time: now.time, data: { source: { kind: 'user', rpcId: bridgeRpc }, content: 'private body' } },
        { type: 'turn/end', time: now.time, data: { reason: { kind: end } } });
      for (const event of events) manager.onEvent(sessionId, event);
    }
    return item;
  };
  const local = rawInput => command.handler({ agent: { session: { id: 'local' } }, rawInput });
  add('local', '', workspaceRoot, false);
  return { manager, makeManager, local, now, add, workspaceRoot, other, pending, busy, pinned, history, registry,
    operations, services, notify: () => notify(), removed: () => removed, allowed: root => root === workspaceRoot };
}

test('normalize known host envelopes without accepting conflicting workspace, parent or missing data', () => {
  const cwd = os.tmpdir(), named = { sessionId: 'native', workspaceRoot: cwd }, plain = { id: 'native', cwd };
  const events = [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }];
  for (const snapshot of [
    { header: plain, events }, { session: plain, events }, { session:{ header: named, events } },
    { session: { header: plain }, events }, { ...named, events }, { session: named, header: plain, events },
  ]) {
    const normal = normalizeSessionSnapshot(snapshot);
    assert.equal(normal.header.id, 'native');
    assert.equal(normal.header.cwd, cwd);
  }
  for (const conflict of [
    { session: { ...plain, id: 'other' } }, { session:{ cwd:path.join(cwd,'other') } },
    { parentSessionId: 'parent' }, { session: { origin:'subagent' } }, { inheritedEventCount:1 },
    { header: { id: 'native' }, session: { cwd } }, { events:null }, { events:[{type:'user/message'}] },
    { session: { header: named, events: [] } }, { cwd:'relative' }, { session: { carved: true } },
  ]) assert.equal(normalizeSessionSnapshot({ header:plain, events, ...conflict }), null);
});

test('unrecognized plugin messages, mixed headers and missing histories remain untouched', async t => {
  const f = fixture(t);
  for (const id of ['mixed', 'missing', 'unknown', 'context-with-rpc']) f.add(id);
  f.history.get('mixed').session = { sessionId: 'someone-else', workspaceRoot:f.workspaceRoot };
  f.history.delete('missing');
  for (const [id,source] of [['unknown',{kind:'plugin:other'}],['context-with-rpc',{kind:'runtime-context',rpcId:'someone'}]]) {
    f.history.get(id).events.splice(1,0,{type:'user/message',data:{source}});
  }
  f.now.time += 9 * DAY;
  assert.equal((await f.manager.tidyAgents(['mixed','missing','unknown','context-with-rpc'])).archived, 0);
  assert.deepEqual(f.operations, []);
});

test('desktop session headers and injected context do not prevent verified cleanup', async t => {
  const f = fixture(t);
  const row = f.add('native');
  const original = f.history.get(row.sessionId);
  const context = { type: 'user/message', time: f.now.time, data: { source: { kind:'runtime-context' } } };
  original.events.splice(2, 0, context);
  f.history.set(row.sessionId, { session: original.header, events: original.events });
  f.manager.onEvent(row.sessionId, context);
  assert.equal(f.manager.records.get(row.sessionId).keep, undefined);
  f.now.time += DAY + 1;
  assert.equal((await f.manager.tidyAgents(['native'])).archived, 1);
  assert.equal((await f.manager.agentHistory())[0].canRestore, true);
});

test('sidebar verifies at most three sessions simultaneously and preserves order', async t => {
  const f = fixture(t);
  const ids = ['one', 'two', 'three', 'four'];
  ids.forEach(id => f.add(id));
  const first = Promise.withResolvers();
  let reading = 0, peak = 0;
  f.services.sessionQuery.readSession = async id => {
    reading++;
    peak = Math.max(peak, reading);
    if (id === 'one') await first.promise;
    if (id === 'four') first.resolve();
    reading--;
    return f.history.get(id);
  };
  const panel = createBridgePanel({ sessions: () => f.manager });
  const result = await panel.handle('history', { action: 'sidebar' });
  assert.deepEqual(result.value.ids, ids);
  assert.equal(peak <= 3 && peak > 1, true);
  assert.deepEqual(f.operations, []);
});

test('a cold 500-row history renders before all proofs finish and shares batches with the sidebar', async t => {
  const f = fixture(t);
  f.manager.persist = () => true;
  const ids = Array.from({ length: 500 }, (_, n) => 'session-' + n);
  for (const id of ids) f.add(id);
  const reads = new Set();
  let duplicate = false;
  f.services.sessionQuery.readSession = async id => {
    if (reads.has(id)) duplicate = true;
    reads.add(id);
    return f.history.get(id);
  };
  const panel = createBridgePanel({ sessions: () => f.manager });
  const read = action => panel.handle('history', { action });
  let rounds = 0;
  do {
    const before = reads.size;
    const [list, sidebar] = await Promise.all([read('list'), read('sidebar')]);
    assert.equal(list.value.rows.length, 500);
    assert.equal(list.value.ids, undefined);
    assert.equal(sidebar.value.rows, undefined);
    assert.deepEqual(sidebar.value.ids, ids.slice(0, reads.size));
    assert.deepEqual(list.value.rows.filter(row => row.agentArchive).map(row => row.id), sidebar.value.ids);
    assert.equal(sidebar.value.pending || 0, ids.length - reads.size);
    assert.equal(list.value.pending, sidebar.value.pending);
    assert.ok(reads.size > before && reads.size - before <= 32);
    assert.ok(++rounds <= 500);
  } while (reads.size < ids.length);
  assert.equal(duplicate, false);
  assert.deepEqual(f.operations, []);
});

test('display checks follow native revisions and events and cannot authorize a mutation', async t => {
  const f = fixture(t);
  const item = f.add('updated');
  f.add('manual');
  f.add('unknown').updatedAt = undefined;
  const panel = createBridgePanel({ sessions: () => f.manager });
  const sidebar = async () => (await panel.handle('history', { action: 'sidebar' })).value.ids;
  assert.deepEqual(await sidebar(), ['updated', 'manual']);
  assert.equal(f.manager.archiveProof.size, 0);
  f.history.delete('updated');
  assert.equal((await f.manager.agentHistory()).find(row => row.id === 'updated').agentArchive, false);
  item.updatedAt++;
  assert.deepEqual(await sidebar(), ['manual']);
  f.manager.onEvent('manual', { type: 'user/message', data: { source: { kind: 'user' } } });
  assert.deepEqual(await sidebar(), []);
  assert.deepEqual(f.operations, []);
});

test('history and sidebar release slow host reads and stop scheduling after the deadline', async t => {
  const f = fixture(t);
  for (let n = 0; n < 10; n++) f.add('row' + n);
  const blocked = Promise.withResolvers();
  let reads = 0;
  f.services.sessionQuery.readSession = () => { reads++; return blocked.promise; };
  const panel = createBridgePanel({ sessions: () => f.manager });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['sidebar', 'list']) {
    const pending = panel.handle('history', { action });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(6000);
    const reply = await pending;
    assert.equal(reply.ok, false);
    assert.match(reply.error.message, /超时/);
  }
  blocked.resolve(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 6);
  assert.deepEqual(f.operations, []);
  assert.equal((await panel.handle('history', { action: 'sidebar' })).ok, true);
});

test('the history read deadline never reports an unfinished archive as complete', async t => {
  const done = Promise.withResolvers();
  const manager = { tidyAgents: () => done.promise, agentHistory: async () => [] };
  const panel = createBridgePanel({ sessions: () => manager });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let returned = false;
  const pending = panel.handle('history', { action: 'archive', ids: ['one'] }).then(value => {
    returned = true;
    return value;
  });
  t.mock.timers.tick(11000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false);
  done.resolve({ ok: true, archived: 1 });
  assert.equal((await pending).value.archived, 1);
});

test('Agent archive is separate from manual archives and keeps human or uncertain sessions visible', async t => {
  const f = fixture(t);
  const ids = ['done','mixed','pinned','busy','attention','unknown','manual','agent-archived','offline','unverified'];
  for (const id of ids) f.add(id);
  f.add('personal', 'completed', f.workspaceRoot, false);
  f.pinned.add('pinned');
  f.busy.add('busy');
  f.pending.add('attention');
  f.history.delete('unknown');
  f.manager.onEvent('mixed',{type:'user/message',data:{source:{kind:'user',rpcId:'from-desktop'}}});
  f.manager.onEvent('mixed',{type:'turn/end',data:{reason:{kind:'completed'}}});
  f.history.get('offline').events.splice(2,0,{type:'user/message',data:{source:{kind:'user',rpcId:'user-input'}}});
  f.history.get('unverified').events.splice(2,0,{type:'user/message',data:{source:{kind:'third-party'}}});
  f.registry.archivedSessionIds = ['manual','agent-archived'];
  f.manager.records.get('agent-archived').archivedByBridge = true;
  assert.deepEqual(await f.manager.agentArchiveIds(), ['done','agent-archived']);
  const rows = await f.manager.agentHistory();
  assert.equal(rows.find(x=>x.id==='manual').label,'手动归档');
  assert.equal(rows.find(x=>x.id==='agent-archived').canRestore,true);
  assert.equal(rows.find(x=>x.id==='done').archived,false);
  assert.equal(rows.find(x=>x.id==='done').agentArchive,true);
  assert.equal(rows.find(x=>x.id==='mixed').agentArchive,false);
  await f.manager.change('dshKeep','done',{local:true,allowed:f.allowed});
  assert.deepEqual(await f.manager.agentArchiveIds(),['agent-archived']);
  assert.deepEqual(f.registry.archivedSessionIds,['manual','agent-archived']);
  assert.deepEqual(f.operations, []);
});

test('legacy Agent Invoke proof ties the project, initiating session and wave together without granting remote access', async t => {
  const f = fixture(t);
  const id = 'f5738cc5-8fed-4441-81aa-22ce99954cf0';
  const index = new Map();
  const inputs = ['left', 'right', 'manual', 'later', 'elsewhere', 'aborted', 'expiry'];
  for (const key of inputs) {
    f.add(key, key === 'aborted' ? 'aborted' : 'completed', key === 'elsewhere' ? f.other : f.workspaceRoot, false);
    const original = f.history.get(key), event = original.events[1];
    event.data.source.rpcId = 'legacy-' + key;
    event.data.content = [{ type: 'text', text: 'Implement routine ' + key }];
    original.header.createdAt = f.now.time;
    if (key === 'manual') original.events.push({ ...event, data: { ...event.data, source: { kind:'user', rpcId:'desktop-ui' } } });
    f.history.set(key, { session: original.header, events: original.events });
  }
  addReceipt(index, { type: 'PLANNER_RESPONSE', created_at: f.now.time, step_index: 5, tool_calls: [{
    name:'call_mcp_tool', args: { ServerName:'dsh-bridge_dsh', ToolName:'dsh_dispatch_chunks',
      Arguments:{ cwd: f.workspaceRoot, chunks: inputs.map(key=>({ title:key+' v1.2.3', prompt:'Implement routine '+key })) } },
  }] }, id, new Map([[id, '应用适配']]));
  f.now.time += 3 * DAY;
  assert.equal((await f.manager.indexAgents(index)).count, 6);
  const rows = await f.manager.agentHistory();
  assert.equal(rows.length, 6);
  assert.equal(rows.find(x => x.id === 'left').series, '应用适配');
  assert.equal(rows.find(x => x.id === 'right').seriesId, id);
  assert.ok(rows.every(x => x.batch === '5' && x.version === 'v1.2.3'));
  assert.ok(!rows.find(x=>x.id==='manual').candidate);
  assert.equal((await f.manager.list(f.allowed)).length, 0);
  assert.equal(await f.manager.recover('left','agy', f.allowed), null);
  assert.deepEqual(f.operations, []);
  for (const r of f.manager.records.values()) r.cleanupUntil = f.now.time + (r.sessionId === 'expiry' ? -1 : DAY);
  f.pinned.add('right');
  f.history.get('later').events[1].data.content[0].text = 'Edited after preview';
  assert.deepEqual(await f.manager.agentArchiveIds(), ['left', 'aborted','expiry']);
  await f.manager.resumeCleanup();
  await f.manager.resumeCleanup();
  assert.deepEqual(f.operations, [['archive', 'left']]);
  assert.ok((await f.local('restore left')).kind === 'success');
  assert.equal((await f.manager.tidyAgents(['left'])).archived, 0);
  assert.equal((await f.manager.indexAgents(index)).count, 0);
  assert.ok(!fs.readFileSync(f.manager.file, 'utf8').includes('Implement routine'));
});

test('a title or conflicting parent receipts cannot identify an old human conversation', () => {
  const index = new Map(), cwd = os.tmpdir();
  const event = { type:'user/message', time:1500, data:{ source:{kind:'user',rpcId:'ui'}, content:'sample prompt only' } };
  const snapshot = { header: { id:'old', cwd, createdAt:1500, title:'Agent Invoke' }, events:[event] };
  assert.equal(matchAgentSession(snapshot, index), null);
  for (const id of ['f5738cc5-8fed-4441-81aa-22ce99954cf0','f5738cc5-8fed-4441-81aa-22ce99954cf1']) {
    addReceipt(index,{type:'PLANNER_RESPONSE',created_at:1500,tool_calls:[{name:'call_mcp_tool',
      args:{ ServerName:'dsh', ToolName:'dsh_create_session', Arguments:{ cwd, prompt:event.data.content } } }]},id);
  }
  assert.equal(matchAgentSession(snapshot, index), null);
});

test('one dispatched batch retains its common origin even when workers use separate thread bindings', async t => {
  const f = fixture(t);
  for (const sessionId of ['first', 'second', 'standalone']) {
    f.add(sessionId, 'completed', f.workspaceRoot, false);
    f.manager.remember({ sessionId, workspaceRoot: f.workspaceRoot, clientId: 'agy',
      ...(sessionId === 'standalone' ? { sourceConversationId: 'mcp-agy-123-random' } :
        { threadOrConvId: sessionId, batchId: 'batch', sourceConversationId: 'parent' }) });
  }
  const sessions = await f.manager.list(f.allowed);
  assert.equal(sessions.filter(row => row.sourceConversationId === 'parent').length, 2);
  assert.equal(sessions.find(row => row.sessionId === 'standalone').sourceConversationId, '');
});

test('host default, per-client switches, task labels and manual overrides survive a restart', async t => {
  const f = fixture(t);
  f.add('a'); f.add('b'); f.add('other', 'completed', f.other);
  const root = f.workspaceRoot;
  const request = (action, input = {}) => f.manager.request({ action, clientId: 'agy', roots: [root],
    allowed: f.allowed, input: { workspaceRoot: root, ...input } });
  assert.equal((await request('dshSettings')).workspaces[0].automatic, false);
  assert.equal((await request('dshSetAuto', { value: true, workspaceRoot: f.other })).ok, false);
  assert.equal((await request('dshSetAuto', { value: 'yes' })).ok, false);
  assert.equal((await request('dshSetAuto', { value: true })).automatic, true);
  assert.equal(f.manager.automatic(root, 'codex'), false);
  assert.equal((await request('dshAssignTask', { sessionIds: ['a', 'other'], taskName: 'wrong' })).ok, false);
  assert.equal((await request('dshList')).sessions.find(r => r.sessionId === 'a').taskName, '');
  assert.equal((await request('dshAssignTask', { sessionIds: ['a', 'b'], taskName: ' 联调 ' })).count, 2);
  f.manager.dispose();
  const next = f.makeManager();
  assert.equal(next.automatic(root, 'agy'), true);
  assert.deepEqual((await next.list(f.allowed)).map(row => row.taskName), ['联调', '联调']);
  assert.equal((await next.assignTask(['a'], '', f.allowed)).ok, true);
  assert.equal((await next.list(f.allowed)).find(row => row.sessionId === 'a').taskDetached, true);
  assert.equal(next.setAuto(root, false).ok, true);
  next.dispose();
  const enabled = f.makeManager(true);
  assert.equal(enabled.automatic(root, 'agy'), false);
  assert.equal(enabled.automatic(f.other, 'agy'), true);
  assert.equal(enabled.setAuto(f.other, false, 'agy').ok, true);
  assert.equal(enabled.automatic(f.other, 'agy'), false);
  assert.equal(enabled.automatic(f.other, 'codex'), true);
});

test('a preview is scoped, expires, and never archives new, unchecked or newly protected sessions', async t => {
  const f = fixture(t);
  for (const id of ['first', 'pinned', 'unchecked']) f.add(id);
  for (const id of ['legacy', 'personal', 'unknown-client']) f.add(id, 'completed', f.workspaceRoot, false);
  f.history.get('personal').events[1].data.source.rpcId = 'native-ui';
  f.history.get('unknown-client').events[1].data.source.rpcId = bridgeRpc.replace('agy-', 'tri-');
  f.now.time += 8 * DAY;
  const request = (action, args = {}, owner = 'parent') => f.manager.request({ action,
    input: { workspaceRoot: f.workspaceRoot, ...args }, allowed: f.allowed, owner, clientId: 'agy' });
  const expired = await request('dshPreview');
  f.now.time += 600_001;
  assert.equal((await request('dshTidy', { previewId: expired.previewId })).code, 'PREVIEW_REQUIRED');
  const view = await request('dshPreview');
  assert.deepEqual(view.sessions.map(s => s.sessionId).sort(), ['first', 'legacy', 'pinned', 'unchecked']);
  assert.deepEqual(f.operations, []);
  const previewId = view.previewId;
  f.add('new');
  assert.equal((await request('dshTidy', { previewId })).code, 'INVALID_SELECTION');
  assert.equal((await request('dshTidy', { previewId }, 'other')).code, 'PREVIEW_REQUIRED');
  assert.equal((await request('dshTidy', { previewId, sessionIds: ['new'] })).code, 'INVALID_SELECTION');
  f.registry.pinnedSessionIds.push('pinned');
  const result = await request('dshTidy', { previewId, sessionIds: ['first', 'pinned', 'legacy'] });
  assert.equal(result.archived, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(f.operations, [['archive', 'first'], ['archive', 'legacy']]);
  assert.equal((await request('dshTidy', { previewId })).code, 'PREVIEW_REQUIRED');
  assert.equal((await request('dshList')).sessions.find(s => s.sessionId === 'legacy').canRestore, true);
});

test('native assistant manages its own workspace and protects the caller without slash commands', async t => {
  const f = fixture(t);
  f.add('done'); f.add('foreign', 'completed', f.other);
  f.now.time += 8 * DAY;
  const tools = new Map();
  const ctx = { tools: { register(def) { tools.set(def.name, def); return () => {}; } } };
  await registerUnifiedDshTools(ctx, { serverHandle: { dshSessions: f.manager }, peerTools: false });
  const tool = tools.get('bridge_sessions_manage');
  assert.ok(tool.parameters.properties.action.enum.includes('dshPreview'));
  const call = async (action, args = {}, id = 'local') =>
    (await tool.execute({ action, ...args }, { agent: { id: 'different', session: { id } } })).data;
  const settings = await call('dshSettings');
  assert.equal(settings.workspaces.length, 1);
  assert.equal(settings.workspaces[0].workspaceRoot, f.workspaceRoot);
  assert.equal((await call('dshSetAuto', { value: true })).automatic, true);
  assert.equal(f.manager.automatic(f.other, 'agy'), false);
  assert.equal((await call('dshArchive', { sessionId: 'done' }, 'done')).ok, false);
  const preview = await call('dshPreview');
  assert.deepEqual(preview.sessions.map(r => r.sessionId), ['done']);
  assert.equal((await call('dshTidy', { previewId: preview.previewId, sessionIds: ['done'] })).archived, 1);
  assert.deepEqual(f.operations, [['archive', 'done']]);
});

test('native command classifies historical sessions, previews without changes, and persists workspace opt-in', async t => {
  const f = fixture(t);
  f.add('done');
  f.add('empty', '');
  f.add('foreign', 'completed', f.other);
  f.add('legacy', 'completed', f.workspaceRoot, false);
  f.now.time += DAY;
  assert.deepEqual((await f.manager.sweep()).completed, []);
  assert.match((await f.local('preview')).text, /Session done/);
  assert.doesNotMatch((await f.local('preview')).text, /Session empty/);
  assert.deepEqual(f.operations, []);
  assert.equal((await f.local('auto on')).kind, 'success');
  assert.deepEqual((await f.manager.sweep()).completed.map(x => x.sessionId), ['done']);
  f.now.time += 7 * DAY;
  assert.match((await f.local('old')).text, /历史桥调用/);
  assert.equal((await f.local('archive foreign')).kind, 'error');
  assert.equal((await f.local('archive local')).kind, 'error');
  assert.deepEqual((await f.manager.sweep()).completed.map(x => x.sessionId), ['empty']);
  assert.match((await f.local('archived')).text, /Session done/);
  assert.equal((await f.local('restore done')).kind, 'success');
  assert.doesNotMatch(fs.readFileSync(f.manager.file, 'utf8'), /private body|Session done|rpcId/);
  f.manager.dispose();
  assert.equal(f.removed(), 1);
  const restarted = f.makeManager();
  f.now.time += 10 * DAY;
  const done = (await restarted.list(f.allowed)).find(row => row.sessionId === 'done');
  assert.equal(done.keep, true);
  assert.equal(done.automatic, true);
  assert.equal(done.canArchive, false);
  assert.deepEqual((await restarted.sweep()).completed, []);
  assert.equal((await f.local('auto off')).kind, 'success');
  assert.equal(restarted.enabled.size, 0);
});

test('explicit historical cleanup requires an all-bridge, completed, quiet transcript', async t => {
  const f = fixture(t);
  const old = (id, end = 'completed') => f.add(id, end, f.workspaceRoot, false);
  old('marked');
  old('just-title').title = 'Agent Invoke';
  f.history.get('just-title').events[1].data.source.rpcId = 'native-ui';
  old('adopted');
  f.history.get('adopted').events.push({ type: 'user/message', data: {}, time: f.now.time },
    { type: 'turn/end', data: { reason: { kind: 'completed' } }, time: f.now.time });
  old('interrupted', 'aborted');
  old('unreadable');
  f.history.delete('unreadable');
  old('empty', '');
  old('active').running = true;
  old('pinned'); f.registry.pinnedSessionIds.push('pinned');
  old('typed-command'); f.history.get('typed-command').events.push({ type: 'command/run' });
  f.add('foreign', 'completed', f.other, false);
  f.now.time += 7 * DAY;
  old('recent');
  await f.local('auto on');
  assert.deepEqual((await f.manager.sweep()).completed, []);
  assert.deepEqual((await f.manager.sweep({ historical: true })).completed, []);
  const preview = await f.local('preview-old');
  assert.match(preview.text, /历史桥调用 · 已完成.*Session marked/);
  assert.doesNotMatch(preview.text, /Agent Invoke|Session (adopted|interrupted|empty|unreadable|typed-command|recent)/);
  assert.deepEqual(f.operations, []);
  assert.match((await f.local('tidy-old')).text, /已归档 1 个/);
  assert.deepEqual(f.operations, [['archive', 'marked']]);
  assert.equal((await f.manager.list(f.allowed)).length, 0);
  assert.equal((await f.local('restore marked')).kind, 'success');
  assert.equal((await f.local('tidy-old')).text.includes('已归档 0 个'), true);
});

test('no auto archive for active jobs, questions, pinned, manually adopted, failed or uncertain sessions', async t => {
  const f = fixture(t);
  f.add('active').running = true;
  delete f.add('unknown').running;
  f.add('waiting'); f.pending.add('waiting');
  f.add('bridge-job'); f.busy.add('bridge-job');
  f.add('pinned'); f.registry.pinnedSessionIds.push('pinned');
  f.add('pinned-view'); f.pinned.add('pinned-view');
  f.add('human'); f.history.get('human').events[1].data.source.rpcId = 'native-ui';
  f.add('command'); f.manager.onEvent('command', { type: 'command/run' });
  assert.equal((await f.manager.list(f.allowed)).find(row => row.sessionId === 'command').keep, true);
  f.add('taken'); f.manager.onEvent('taken', { type: 'user/message', data: { source: { kind: 'user' } } });
  f.add('sub').origin = 'subagent';
  f.add('failed', 'error'); f.add('cancelled', 'aborted');
  f.add('unreadable'); f.history.delete('unreadable');
  f.add('manual'); await f.local('keep manual');
  f.add('moved').cwd = f.other;
  f.now.time += 9 * DAY;
  const report = await f.manager.sweep({ workspaceRoot: f.workspaceRoot });
  assert.equal(report.completed.length, 0);
  assert.deepEqual(f.operations, []);
  for (const id of ['waiting', 'pinned', 'active', 'unknown', 'sub', 'moved', 'pinned-view', 'manual']) {
    assert.equal((await f.local('archive ' + id)).kind, 'error', id);
  }
});

test('host readback, workspace scope, manual archives and send versus cleanup races', async t => {
  const f = fixture(t);
  for (const id of ['owned', 'manual', 'unconfirmed', 'activity', 'sending', 'race']) f.add(id);
  f.add('outside', 'completed', f.other);
  const change = (sessionId, action = 'dshArchive') => f.manager.request({ sessionId, action, allowed: f.allowed });
  assert.equal((await change('outside')).status, 404);
  assert.equal((await change('activity')).code, 'DSH_ARCHIVE_REFUSED');
  assert.equal((await change('unconfirmed')).code, 'DSH_ARCHIVE_UNCONFIRMED');
  f.registry.archivedSessionIds.push('manual');
  assert.equal((await f.manager.deliver('manual', () => assert.fail('must stay archived'))).code, 'DSH_SESSION_ARCHIVED');
  assert.equal((await change('manual', 'dshRestore')).ok, false);
  assert.equal((await change('owned')).archived, true);
  assert.equal((await f.manager.list(f.allowed)).find(row => row.sessionId === 'owned').archived, true);
  assert.equal(f.registry.archivedSessionIds.includes('owned'), true);
  const result = await f.manager.deliver('owned', async () => {
    assert.equal(f.registry.archivedSessionIds.includes('owned'), false);
    return 'accepted';
  });
  assert.equal(result, 'accepted');
  let finish;
  const sending = f.manager.deliver('sending', () => new Promise(resolve => { finish = resolve; }));
  assert.equal((await change('sending')).code, 'SESSION_BUSY');
  finish(true);
  await sending;
  f.now.time += 2 * DAY;
  f.services.sessionQuery.readSession = async id => {
    if (id === 'race') f.registry.pinnedSessionIds.push(id);
    return f.history.get(id);
  };
  await f.manager.sweep({ workspaceRoot: f.workspaceRoot });
  assert.equal(f.registry.archivedSessionIds.includes('race'), false);
  delete f.registry.unarchiveSession;
  assert.equal((await change('owned')).code, 'DSH_ARCHIVE_UNAVAILABLE');
});

test('a native restore or human takeover invalidates bridge wake permission before a cold agent resolves', async t => {
  const f = fixture(t);
  for (const id of ['manual', 'cycled', 'taken']) f.add(id);
  f.registry.archivedSessionIds.push('manual');
  for (const id of ['cycled', 'taken']) assert.equal((await f.local('archive ' + id)).kind, 'success');
  await f.registry.unarchiveSession('cycled');
  f.notify();
  await f.registry.archiveSession('cycled');
  f.notify();
  f.manager.onEvent('taken', { type: 'user/message', data: { source: { kind: 'user', rpcId: 'human' } } });
  f.manager.dispose();
  const restarted = f.makeManager();
  let resolutions = 0;
  f.services.sessionController.resolveAgent = async () => { resolutions++; };
  for (const id of ['manual', 'cycled', 'taken']) {
    const r = await restarted.recover(id, 'agy', f.allowed);
    assert.equal(r.code, 'DSH_SESSION_ARCHIVED', id);
    assert.equal(restarted.cold.has(id), true);
    assert.equal((await restarted.deliver(id, () => assert.fail('unexpected delivery'))).code, 'DSH_SESSION_ARCHIVED');
    assert.equal(f.registry.archivedSessionIds.includes(id), true);
  }
  assert.equal(resolutions, 0);
});

test('AGY MCP to DSH host: scoped list, read versus exec, native archive, wake by id and restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-dsh-'));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const config = { port: 0, allowedWorkspaces: [cwd], jobsRoot: path.join(root, 'jobs'),
    dialogueArchiveRoot: path.join(root, 'archives'),
    stateDir: path.join(root, 'state'), discoveryDir: root, discoveryFile: path.join(root, 'bridge.json') };
  const sessionId = '019ff1aa-1a2b-7c3d-8e4f-000000000001';
  const dshHome = path.join(root, 'dsh');
  const sessions = path.join(dshHome, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const transcript = path.join(sessions, sessionId + '.jsonl');
  const originalText = [
    { cwd, role: 'user', text: 'Question' },
    { role: 'assistant', text: 'DSH original answer' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  fs.writeFileSync(transcript, originalText);
  config.dshSessionsRoot = sessions;
  const actions = [];
  const items = [{ sessionId: 'personal', cwd, running: false }];
  const workspaces = [{ id: 'workspace', workspaceId: 'workspace', path: cwd }];
  const registry = {
    list: () => workspaces, get: id => workspaces.find(ws => ws.id === id), resolveByPath: () => workspaces[0],
    archivedSessionIds: [], pinnedSessionIds: [],
    async archiveSession(id) { actions.push('archive'); this.archivedSessionIds.push(id); },
    async unarchiveSession(id) { actions.push('restore'); this.archivedSessionIds = this.archivedSessionIds.filter(i => i !== id); },
  };
  const agents = new Map();
  const services = {
    sessionQuery: { readSession: async id => ({ header: { id, cwd }, events: [] }) },
    agents, workspaceRegistry: registry,
    permissionPresets: { names: ['workspace-write'], set: () => true, current: () => 'workspace-write' },
    approval: { setPolicy: () => true, getPolicy: () => 'ask' },
    sessionController: {
      async list() { return { items }; },
      async create() {
        actions.push('create');
        agents.set(sessionId, { session: { id: sessionId, header: { id: sessionId, cwd } } });
        items.push({ sessionId, cwd, running: false, updatedAt: Date.now() });
        return { sessionId };
      },
      async prompt(input) {
        assert.equal(input.sessionId, sessionId);
        assert.deepEqual(registry.archivedSessionIds, []);
        actions.push('send');
        return { ok: true, accepted: true };
      },
    },
  };
  const ctx = { ...services, get: key => services[key] };
  const envKey = 'DSH_AGY_CLIENT_FILE';
  const previous = process.env[envKey];
  const previousHome = process.env.DSH_BRIDGE_DSH_HOME;
  process.env.DSH_BRIDGE_DSH_HOME = dshHome;
  let server, store, adapter;
  const stop = async () => {
    await server?.close();
    adapter?.dispose();
    store?.dispose();
  };
  t.after(async () => {
    await stop();
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
    if (previousHome === undefined) delete process.env.DSH_BRIDGE_DSH_HOME;
    else process.env.DSH_BRIDGE_DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const start = async () => {
    store = new BridgeStore();
    store.registerWorkspace(cwd, { source: 'host' });
    adapter = createHostAdapter(ctx, store);
    server = await startUnifiedBridgeServer({ ...config, hostAdapter: adapter, store });
    process.env[envKey] = server.discoveryFiles.agy;
  };
  await start();
  const tool = async (name, args = {}) => {
    const result = await callTool(name, { ...args, callerSessionId: 'agy-panel' });
    const data = result.structuredContent ?? result;
    assert.notEqual(data.ok, false, data.code || data.error);
    return data;
  };
  const manage = action => tool('dsh_session_manage', { action, ...(action === 'dshList' ? {} : { sessionId }) });
  const send = () => tool('dsh_send_message', { sessionId, text: 'new turn' });
  const empty = await manage('dshList');
  assert.equal(empty.available, true);
  assert.deepEqual(empty.sessions, []);
  const nativeRestore = registry.unarchiveSession;
  delete registry.unarchiveSession;
  assert.equal((await manage('dshList')).available, false);
  registry.unarchiveSession = nativeRestore;
  const created = await tool('dsh_create_session', { cwd, prompt: 'initial turn' });
  assert.equal(created.sessionId, sessionId);
  assert.deepEqual(actions, ['create', 'send']);
  const list = await manage('dshList');
  assert.equal(list.available, true);
  assert.deepEqual(list.sessions.map(s => s.sessionId), [sessionId]);
  const panel = (action, args = {}) => tool('dsh_session_manage', { action, ...args });
  const settings = await panel('dshSettings');
  assert.ok(settings.workspaces.some(row => path.relative(row.workspaceRoot, cwd) === '' && row.automatic === false));
  assert.equal((await panel('dshSetAuto', { workspaceRoot: cwd, value: true })).automatic, true);
  assert.equal((await manage('dshList')).sessions[0].automatic, true);
  assert.equal((await panel('dshSetAuto', { workspaceRoot: cwd, value: false })).automatic, false);
  assert.equal((await panel('dshPreview', { workspaceRoot: cwd })).count, 0);
  assert.equal((await panel('dshAssignTask', { sessionIds: [sessionId], taskName: '登录页改版' })).taskName, '登录页改版');
  assert.equal((await manage('dshList')).sessions[0].taskName, '登录页改版');
  const read = JSON.parse(fs.readFileSync(server.discoveryFiles.agy)).readSecret;
  const visible = await fetch('http://127.0.0.1:' + server.port + '/bridge/sessions/manage?action=dshList', {
    headers: { authorization: 'Bearer ' + read },
  });
  assert.equal(visible.status, 200);
  assert.deepEqual((await visible.json()).sessions.map(s => s.sessionId), [sessionId]);
  const denied = await fetch('http://127.0.0.1:' + server.port + '/bridge/sessions/manage', {
    method: 'POST', headers: { authorization: 'Bearer ' + read, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'dshArchive', sessionId }),
  });
  assert.ok([401, 403].includes(denied.status), String(denied.status));
  assert.deepEqual(actions, ['create', 'send']);
  assert.equal((await manage('dshArchive')).archived, true);
  assert.equal((await manage('dshList')).sessions[0].archived, true);
  await send();
  assert.deepEqual(actions, ['create', 'send', 'archive', 'restore', 'send']);
  await manage('dshArchive');
  await stop();
  await start();
  assert.equal((await manage('dshList')).sessions[0].archived, true);
  const quote = await callTool('dsh_quote_session', {
    provider: 'dsh', sessionId, view: 'dialogue', callerSessionId: 'agy-panel',
  });
  assert.match(quote.content[0].text, /DSH original answer/);
  assert.equal(fs.readFileSync(transcript, 'utf8'), originalText);
  assert.deepEqual(registry.archivedSessionIds, [sessionId]);
  // A cold host may need to resolve the agent before reading permissions.
  const original = agents.get(sessionId);
  agents.delete(sessionId);
  services.sessionController.resolveAgent = async id => id === sessionId ? { agent: original } : null;
  const policy = services.permissionPresets.current;
  services.permissionPresets.current = () => 'read-only';
  await assert.rejects(send, /PERMISSION_NOT_CONFIRMED|403/);
  assert.deepEqual(registry.archivedSessionIds, [sessionId]);
  services.permissionPresets.current = policy;
  const restore = registry.unarchiveSession;
  registry.unarchiveSession = async () => { throw new Error('refused'); };
  await assert.rejects(send, /DSH_RESTORE_REFUSED/);
  registry.unarchiveSession = async () => {};
  await assert.rejects(send, /DSH_RESTORE_UNCONFIRMED/);
  registry.unarchiveSession = restore;
  services.permissionPresets.current = () => 'read-only';
  await assert.rejects(send, /PERMISSION_NOT_CONFIRMED|403/);
  services.permissionPresets.current = policy;
  assert.deepEqual(registry.archivedSessionIds, [sessionId]);
  assert.deepEqual(actions, ['create', 'send', 'archive', 'restore', 'send', 'archive']);
  await send();
  assert.deepEqual(actions, ['create', 'send', 'archive', 'restore', 'send', 'archive', 'restore', 'send']);

  // A legacy invocation has no record in this installation. Confirm that
  // the actual MCP route can recover it and still omits other conversations.
  const old = '019ff1aa-1a2b-7c3d-8e4f-000000000002';
  const time = Date.now() - 8 * DAY;
  items.push({ sessionId: old, cwd, running: false, title: 'Agent Invoke', updatedAt: time });
  services.sessionQuery.readSession = async id => ({ header: { id, cwd }, events: id === old ? [
    { type: 'turn/start', time },
    { type: 'user/message', time, data: { source: { kind: 'user', rpcId: bridgeRpc } } },
    { type: 'turn/end', time, data: { reason: { kind: 'completed' } } },
  ] : [] });
  const preview = await panel('dshPreview', { workspaceRoot: cwd });
  assert.deepEqual(preview.sessions.map(row => row.sessionId), [old]);
  const result = await panel('dshTidy', { workspaceRoot: cwd, sessionIds: [old], previewId: preview.previewId });
  assert.equal(result.archived, 1);
  assert.equal(result.skipped, 0);
  assert.deepEqual(registry.archivedSessionIds, [old]);
  const history = await manage('dshList');
  assert.equal(history.sessions.find(row => row.sessionId === old).canRestore, true);
  assert.ok(!history.sessions.some(row => row.sessionId === 'personal'));
  await panel('dshRestore', { sessionId: old });
  assert.deepEqual(registry.archivedSessionIds, []);
  assert.equal((await manage('dshList')).sessions.find(row => row.sessionId === old).keep, true);

});
