import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createContext } from 'node:vm';

import {
  COMPOSER_BINDING_NAME, COMPOSER_WORLD_NAME, createComposerSubmissionMonitor,
  createComposerWaitRegistry, probeBridgeCapsuleCapability,
} from '../clients/agy-plugin/bin/lib/capsule-injector.mjs';
import { dispatchTool, setComposerWaitMonitor } from '../clients/agy-plugin/bin/tri-agy-mcp.mjs';
import { resetBridgeClientStateForTests } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

test('real Inspector Runtime.addBinding accepts the detector payload and discloses no draft', async (t) => {
  const inspector = new Session();
  inspector.connect();
  t.after(() => inspector.disconnect());
  let contextId;
  inspector.on('Runtime.executionContextCreated', ({ params: { context } }) => {
    if (context.name === COMPOSER_WORLD_NAME) contextId = context.id;
  });
  await inspector.post('Runtime.enable');
  const handlers = new Map();
  const input = { tagName: 'TEXTAREA', value: 'private-draft' };
  const world = createContext({
    document: {
      querySelector: (selector) => selector === 'textarea' ? input : null,
      addEventListener: (name, listener) => handlers.set(name, listener),
      removeEventListener: (name) => handlers.delete(name),
    },
  }, { name: COMPOSER_WORLD_NAME });
  assert.ok(contextId > 0);
  // Node has no Page domain. Runtime methods and events all use the real agent.
  const cdp = Object.assign(new EventEmitter(), {
    targetId: 'page', frameId: 'frame', sessionId: 'transport',
    send(method, params) {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: contextId };
      if (method.startsWith('Page.')) return {};
      return inspector.post(method, params);
    },
  });
  const packets = [];
  inspector.on('Runtime.bindingCalled', (packet) => {
    packets.push(packet.params.payload);
    cdp.emit(packet.method, packet);
  });
  const submissions = [];
  const monitor = createComposerSubmissionMonitor({
    cdp, generation: 7, dshSessionId: 'session-B', waitContextId: 'wait-B',
    onComposerSubmitted: (event) => submissions.push(event),
  });
  assert.equal((await monitor.start()).ok, true);
  const submit = () => handlers.get('keydown')({ key: 'Enter', target: input, isTrusted: true });
  submit();
  assert.equal(packets.length, 1);
  assert.deepEqual(JSON.parse(packets[0]), { type: 'composer_submitted', generation: 7 });
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].cdpSessionId, 'transport');
  assert.equal(submissions[0].dshSessionId, 'session-B');
  assert.equal(submissions[0].waitContextId, 'wait-B');
  assert.equal('sessionId' in submissions[0], false);
  assert.doesNotMatch(JSON.stringify(submissions), /private-draft/);
  world[COMPOSER_BINDING_NAME] = () => { throw new Error('private-draft'); };
  submit();
  assert.equal(world.__dshBridgeComposerSendFailures, 1);
  await monitor.stop();
  assert.equal(handlers.size, 0);
  assert.equal(cdp.eventNames().length, 0);
});

test('stop cancels pending start and cleans EventEmitter listeners and partially installed binding', async () => {
  for (const legacy of [true, false]) {
    let release;
    const delayed = new Promise((resolve) => { release = resolve; });
    const cdp = Object.assign(new EventEmitter(), { targetId: 'target', frameId: 'frame' });
    if (legacy) cdp.off = undefined;
    const calls = [];
    cdp.send = async (method) => {
      calls.push(method);
      if (method === 'Runtime.addBinding') {
        cdp.emit('installing');
        await delayed;
      }
      return method === 'Page.createIsolatedWorld' ? { executionContextId: 42 } : {};
    };
    const monitor = createComposerSubmissionMonitor({ cdp });
    const installing = once(cdp, 'installing');
    const start = monitor.start();
    await installing;
    const stop = monitor.stop();
    release();
    assert.equal((await start).code, 'MONITOR_START_CANCELLED');
    await stop;
    assert.equal(cdp.eventNames().length, 0);
    assert.equal(monitor.started, false);
    assert.equal(monitor.available, false);
    assert.equal(calls.at(-1), 'Runtime.removeBinding');
    assert.equal((await monitor.start()).ok, true);
    await monitor.stop();
    assert.equal(cdp.eventNames().length, 0);
  }
});

test('discovered or invalid single page never overrides failed verification or unavailable CDP', async () => {
  for (const row of [
    { ok: true, discovered: true, verified: false },
    { ok: false, targetStatus: 'invalid' },
    { cdpService: 'unavailable', targetInstance: 'matched', matched: true },
  ]) {
    let probes = 0;
    const result = await probeBridgeCapsuleCapability({
      discoverFn: async () => ({ ...row, targets: [{ id: 'one' }] }),
      probeTarget: () => { probes += 1; },
    });
    assert.equal(result.targetInstance, 'missing');
    assert.equal(probes, 0);
  }
});

test('empty scopes and CDP transport ids never broadcast to DSH waiters', () => {
  const registry = createComposerWaitRegistry();
  registry.subscribe('A', { dshSessionIds: ['one', 'two'] });
  registry.subscribe('B', {});
  assert.equal(registry.notifyComposerSubmit({}).notified, 0);
  assert.equal(registry.notifyComposerSubmit({ cdpSessionId: 'one', sessionId: 'one' }).notified, 0);
  assert.deepEqual(registry.notifyComposerSubmit({ dshSessionId: 'two' }).waitContextIds, ['A']);
  assert.deepEqual(registry.notifyComposerSubmit({ waitContextId: 'B' }).waitContextIds, ['B']);
});

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'composer-wait-'));
  const changes = {
    DSH_AGY_CLIENT_FILE: join(root, 'private-file.json'),
    DSH_BRIDGE_STEER_SIGNAL_FILE: join(root, 'signal.json'),
    DSH_BRIDGE_HOOK_STEER_CHECK: 'on',
  };
  const before = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  resetBridgeClientStateForTests();
  t.after(() => {
    setComposerWaitMonitor(null);
    resetBridgeClientStateForTests();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
}

test('offline models never forwards the exception or a local discovery path', async (t) => {
  isolate(t);
  const result = await dispatchTool('dsh_settings', { action: 'models', target: 'agy' });
  assert.equal(result.structuredContent.degraded, true);
  assert.doesNotMatch(JSON.stringify(result), /ENOENT|private-file|composer-wait-|[a-z]:\\|wss?:\/\//i);
});

test('HTTP batch wait observes its second target and prompt interruption is not timeout', async (t) => {
  isolate(t);
  const monitor = {};
  setComposerWaitMonitor(monitor);
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/bridge/wait-batch') {
      monitor.onComposerSubmitted({ cdpSessionId: 'session-A' });
      monitor.onComposerSubmitted({ dshSessionId: 'session-B' });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, waitStatus: 'timeout', status: 'waiting_for_user', blockedOnUserQuestion: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  writeFileSync(process.env.DSH_AGY_CLIENT_FILE, JSON.stringify({
    clientId: 'agy', bootId: 'composer-boot', host: '127.0.0.1', port: server.address().port,
    hookSecret: 'h'.repeat(64), readSecret: 'r'.repeat(64),
    consultSecret: 'c'.repeat(64), execSecret: 'e'.repeat(64),
  }));
  const batch = await dispatchTool('dsh_wait', {
    targets: [{ sessionId: 'session-A', sinceSeq: 1 }, { sessionId: 'session-B', sinceSeq: 9 }],
    waitMode: 'turn_end', timeoutSec: 2,
  });
  assert.equal(batch.structuredContent.waitStatus, 'steer_interrupted');
  assert.equal(batch.structuredContent.sessionId, 'session-B');
  assert.equal(batch.structuredContent.nextSeq, 9);
  assert.equal(monitor.onComposerSubmitted, null);
  const single = await dispatchTool('dsh_wait', {
    sessionId: 'session-A', sinceSeq: 2, waitMode: 'turn_end', timeoutSec: 2,
  });
  assert.equal(single.structuredContent.waitStatus, 'waiting_for_user');
});
