/**
 * P1 Wave 0 Chunk P1-B acceptance tests.
 *
 * Covers:
 *   - `createComposerWaitRegistry()` concurrent wait contexts with exact
 *     abort payloads, explicit unsubscribe, duplicate-id refusal, callback
 *     isolation and `clear()`;
 *   - `probeBridgeCapsuleCapability()` for available CDP, ambiguous targets
 *     and unavailable/error discovery, including the injected probe target;
 *   - zero `ws://` endpoint or page-content leakage in probe results.
 *
 * Pure mocks only: no $HOME access, no child_process, no network call.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPABILITY_PROBE_FALLBACK_LAUNCH_GUIDE,
  CAPABILITY_PROBE_STATES,
  createComposerWaitRegistry,
  probeBridgeCapsuleCapability,
} from '../clients/agy-plugin/bin/lib/capsule-injector.mjs';
import {
  createComposerWaitRegistry as createWaitRegistryFromBridgeCapsule,
} from '../clients/agy-plugin/bin/lib/bridge-capsule.mjs';

const SECRET_ENDPOINT = 'ws://127.0.0.1:9333/devtools/page/secret-target';
const SECRET_PAGE_TEXT = 'SECRET_PAGE_CONTENT';

function assertNoEndpointOrPageLeak(result) {
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('ws://'), false, 'probe must not leak ws:// endpoints');
  assert.equal(serialized.includes('wss://'), false, 'probe must not leak wss:// endpoints');
  assert.equal(serialized.includes('webSocketDebuggerUrl'), false, 'probe must not leak debugger fields');
  assert.equal(serialized.includes(SECRET_PAGE_TEXT), false, 'probe must not leak page content');
}

/* ------------------------------------------------------------------ *
 * 1. Concurrent-safe composer wait registry
 * ------------------------------------------------------------------ */

test('wait registry: capsule-injector re-exports the browser-safe factory', () => {
  assert.equal(createComposerWaitRegistry, createWaitRegistryFromBridgeCapsule);
  assert.deepEqual(CAPABILITY_PROBE_STATES.cdpService, ['ready', 'unavailable', 'error']);
  assert.deepEqual(CAPABILITY_PROBE_STATES.targetInstance, ['matched', 'ambiguous', 'missing']);
  assert.deepEqual(CAPABILITY_PROBE_STATES.bridgeCapsule, ['mounted', 'unmounted', 'unavailable']);
  assert.deepEqual(CAPABILITY_PROBE_STATES.composerDetector, ['active', 'inactive', 'unavailable']);
});

test('wait registry: concurrent waits are triggered by matching session only', () => {
  const registry = createComposerWaitRegistry();
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  const controllerC = new AbortController();
  const submittedA = [];
  const submittedB = [];
  const submittedC = [];

  assert.equal(
    registry.subscribe('wait-a', {
      abortController: controllerA,
      sessionId: 'session-a',
      onSubmit: (event) => submittedA.push(event),
    }).ok,
    true,
  );
  assert.equal(
    registry.subscribe('wait-b', {
      abortController: controllerB,
      sessionId: 'session-b',
      onSubmit: (event) => submittedB.push(event),
    }).ok,
    true,
  );
  assert.equal(
    registry.subscribe('wait-c', {
      abortController: controllerC,
      sessionId: 'session-c',
      onSubmit: (event) => submittedC.push(event),
    }).ok,
    true,
  );
  assert.equal(registry.getActiveCount(), 3);
  assert.deepEqual(registry.getActiveWaitContextIds().sort(), ['wait-a', 'wait-b', 'wait-c']);

  const first = registry.notifyComposerSubmit({
    text: 'hello A',
    sessionId: 'session-a',
    timestamp: 111,
  });
  assert.equal(first.ok, true);
  assert.equal(first.notified, 1);
  assert.deepEqual(first.waitContextIds, ['wait-a']);
  assert.equal(controllerA.signal.aborted, true);
  assert.deepEqual(controllerA.signal.reason, {
    reason: 'steer_interrupted',
    text: 'hello A',
    timestamp: 111,
  });
  assert.equal(controllerB.signal.aborted, false, 'wait-b must not be aborted');
  assert.equal(controllerC.signal.aborted, false, 'wait-c must not be aborted');
  assert.equal(submittedA.length, 1);
  assert.equal(submittedA[0].text, 'hello A');
  assert.equal(submittedA[0].waitContextId, 'wait-a');
  assert.equal(submittedA[0].sessionId, 'session-a');
  assert.equal(submittedB.length, 0);
  assert.equal(submittedC.length, 0);

  const second = registry.notifyComposerSubmit({
    text: 'hello B',
    sessionId: 'session-b',
    timestamp: 222,
  });
  assert.equal(second.notified, 1);
  assert.deepEqual(second.waitContextIds, ['wait-b']);
  assert.equal(controllerB.signal.aborted, true);
  assert.deepEqual(controllerB.signal.reason, {
    reason: 'steer_interrupted',
    text: 'hello B',
    timestamp: 222,
  });
  assert.equal(controllerA.signal.reason.text, 'hello A', 'previous wait stays untouched');
  assert.equal(submittedA.length, 1);
  assert.equal(submittedB.length, 1);
  assert.equal(submittedC.length, 0);
  assert.equal(registry.getActiveCount(), 3, 'triggered waits stay registered until explicit unsubscribe');
});

test('wait registry: explicit scope, unsubscribe, duplicate refusal and clear isolation', () => {
  const registry = createComposerWaitRegistry();
  const abortCalls = [];
  const aborted = [];
  const replacementCalls = [];
  const mockController = {
    abort(reason) {
      abortCalls.push(reason);
    },
  };

  registry.subscribe('wait-1', {
    abortController: mockController,
    sessionId: 'session-1',
    onSubmit: (event) => aborted.push(event),
  });

  // A direct waitContextId targets exactly that wait, even for another session.
  const direct = registry.notifyComposerSubmit({
    text: 'direct',
    sessionId: 'session-9',
    timestamp: 333,
    waitContextId: 'wait-1',
  });
  assert.equal(direct.notified, 1);
  assert.deepEqual(direct.waitContextIds, ['wait-1']);
  assert.deepEqual(abortCalls[0], {
    reason: 'steer_interrupted',
    text: 'direct',
    timestamp: 333,
  });
  assert.deepEqual(Object.keys(abortCalls[0]).sort(), ['reason', 'text', 'timestamp']);

  // An existing waitContextId is never overwritten by a second subscription.
  const duplicate = registry.subscribe('wait-1', {
    abortController: new AbortController(),
    sessionId: 'session-1',
    onSubmit: (event) => replacementCalls.push(event),
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'WAIT_CONTEXT_ALREADY_ACTIVE');
  assert.equal(registry.getActiveCount(), 1);
  registry.notifyComposerSubmit({ text: 'again', sessionId: 'session-1', timestamp: 444 });
  assert.equal(replacementCalls.length, 0, 'rejected replacement must never receive events');
  assert.equal(aborted.length, 2, 'the original subscription still owns the scope');

  assert.equal(registry.unsubscribe('wait-1'), true);
  assert.equal(registry.unsubscribe('wait-1'), false);
  assert.equal(registry.getActiveCount(), 0);
  const afterUnsubscribe = registry.notifyComposerSubmit({
    text: 'after unsubscribe',
    sessionId: 'session-1',
    timestamp: 555,
  });
  assert.equal(afterUnsubscribe.notified, 0);
  assert.equal(aborted.length, 2, 'unsubscribed waits never fire again');
  assert.equal(abortCalls.length, 2);

  registry.subscribe('wait-reset', {
    sessionId: 'session-1',
    onSubmit: (event) => aborted.push(event),
  });
  assert.equal(registry.getActiveCount(), 1);
  assert.equal(registry.clear(), 1);
  assert.equal(registry.getActiveCount(), 0);
  registry.notifyComposerSubmit({ text: 'after clear', sessionId: 'session-1', timestamp: 666 });
  assert.equal(aborted.length, 2, 'clear unregisters every wait');

  assert.equal(registry.subscribe('', {}).ok, false);
  assert.equal(
    registry.subscribe('wait-bad', { abortController: { abort: 'not-a-function' } }).ok,
    false,
  );
});

test('wait registry: one failing listener cannot block concurrent abort and callback', () => {
  const registry = createComposerWaitRegistry();
  const controllerGood = new AbortController();
  const controllerBad = new AbortController();
  const goodSubmitted = [];
  const globalSubmitted = [];

  registry.subscribe('wait-bad', {
    abortController: controllerBad,
    sessionId: 'session-x',
    onSubmit: () => {
      throw new Error('listener failure');
    },
  });
  registry.subscribe('wait-good', {
    abortController: controllerGood,
    sessionId: 'session-x',
    onSubmit: (event) => goodSubmitted.push(event),
  });
  registry.subscribe('wait-global', {
    sessionId: '',
    onSubmit: (event) => globalSubmitted.push(event),
  });

  const result = registry.notifyComposerSubmit({
    text: 'both',
    sessionId: 'session-x',
    timestamp: 777,
  });
  assert.equal(result.notified, 3, 'two session waiters plus one unscoped global waiter');
  assert.equal(controllerBad.signal.aborted, true);
  assert.equal(controllerGood.signal.aborted, true);
  assert.equal(controllerGood.signal.reason.text, 'both');
  assert.equal(goodSubmitted.length, 1);
  assert.equal(globalSubmitted.length, 1);
  assert.equal(globalSubmitted[0].waitContextId, 'wait-global');

  // An event without any session id never interrupts a session-scoped wait.
  const unscopedEvent = registry.notifyComposerSubmit({ text: 'no session', timestamp: 888 });
  assert.deepEqual(unscopedEvent.waitContextIds, ['wait-global']);
  assert.equal(goodSubmitted.length, 1);
  assert.equal(globalSubmitted.length, 2);
});

/* ------------------------------------------------------------------ *
 * 2. Read-only capability probe
 * ------------------------------------------------------------------ */

test('capability probe: ready CDP, matched target, mounted capsule and active detector', async () => {
  let receivedOptions = null;
  const result = await probeBridgeCapsuleCapability({
    discoverFn: async (options) => {
      receivedOptions = options;
      return {
        ok: true,
        targets: [
          {
            id: 'target-1',
            title: SECRET_PAGE_TEXT,
            url: 'http://127.0.0.1:3000/secret',
            webSocketDebuggerUrl: SECRET_ENDPOINT,
          },
        ],
        bridgeCapsule: 'mounted',
        composerDetector: 'active',
        reasonCode: 'CDP_READY',
        launchGuide: `open ${SECRET_ENDPOINT} manually`,
      };
    },
    targetTitle: 'AGY',
    platform: 'win32',
    checkedAt: '2026-12-31T00:00:00.000Z',
  });

  assert.equal(receivedOptions.targetTitle, 'AGY');
  assert.equal(receivedOptions.platform, 'win32');
  assert.equal(result.cdpService, 'ready');
  assert.equal(result.targetInstance, 'matched');
  assert.equal(result.bridgeCapsule, 'mounted');
  assert.equal(result.composerDetector, 'active');
  assert.equal(result.reasonCode, 'CDP_READY');
  assert.equal(result.checkedAt, '2026-12-31T00:00:00.000Z');
  assert.equal(typeof result.launchGuide, 'string');
  assert.ok(result.launchGuide.length > 0);
  assert.ok(result.launchGuide.includes('[redacted]'), 'launch guide endpoint is redacted');
  assertNoEndpointOrPageLeak(result);
});

test('capability probe: injected read-only page probe reports live DOM capability states', async () => {
  let probedTarget = null;
  const result = await probeBridgeCapsuleCapability({
    discoverFn: async () => ({
      ok: true,
      status: 'ready',
      targets: [
        {
          id: 'target-live',
          title: SECRET_PAGE_TEXT,
          webSocketDebuggerUrl: SECRET_ENDPOINT,
        },
      ],
    }),
    probeTarget: async (target) => {
      probedTarget = target;
      return { capsuleMounted: true, composerDetectorActive: true };
    },
    getCdpLaunchGuide: (platform) => `launch-guide-${platform}`,
    platform: 'win32',
    now: () => 1_700_000_000_000,
  });

  assert.equal(probedTarget.id, 'target-live');
  assert.equal(result.cdpService, 'ready');
  assert.equal(result.targetInstance, 'matched');
  assert.equal(result.bridgeCapsule, 'mounted');
  assert.equal(result.composerDetector, 'active');
  assert.equal(result.reasonCode, 'OK');
  assert.equal(result.launchGuide, 'launch-guide-win32');
  assert.equal(result.checkedAt, '2023-11-14T22:13:20.000Z');
  assertNoEndpointOrPageLeak(result);
});

test('capability probe: ambiguous target instances never guess capability states', async () => {
  let probeCalls = 0;
  const result = await probeBridgeCapsuleCapability({
    discoverFn: async () => ({
      ok: true,
      targets: [
        { id: 'target-a', title: SECRET_PAGE_TEXT, webSocketDebuggerUrl: `${SECRET_ENDPOINT}-a` },
        { id: 'target-b', title: SECRET_PAGE_TEXT, webSocketDebuggerUrl: `${SECRET_ENDPOINT}-b` },
      ],
      bridgeCapsule: 'mounted',
      composerDetector: 'active',
      reasonCode: 'CDP_TARGET_AMBIGUOUS',
      launchGuide: SECRET_ENDPOINT,
    }),
    probeTarget: async () => {
      probeCalls += 1;
      return { bridgeCapsule: 'mounted', composerDetector: 'active' };
    },
    platform: 'win32',
    checkedAt: '2026-12-31T00:00:00.000Z',
  });

  assert.equal(probeCalls, 0, 'ambiguous targets must not be probed');
  assert.equal(result.cdpService, 'ready');
  assert.equal(result.targetInstance, 'ambiguous');
  assert.equal(result.bridgeCapsule, 'unavailable');
  assert.equal(result.composerDetector, 'unavailable');
  assert.equal(result.reasonCode, 'CDP_TARGET_AMBIGUOUS');
  assert.ok(result.launchGuide.includes('[redacted]'));
  assertNoEndpointOrPageLeak(result);
});

test('capability probe: unavailable CDP and discovery failures degrade without throwing', async () => {
  const unavailable = await probeBridgeCapsuleCapability({
    discoverFn: async () => ({
      ok: false,
      cdpService: 'unavailable',
      targetInstance: 'missing',
      targets: [],
      reasonCode: 'CDP_SERVICE_UNAVAILABLE',
      launchGuide: 'start AGY with its automatic remote debugging port',
    }),
    platform: 'win32',
    checkedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(unavailable.cdpService, 'unavailable');
  assert.equal(unavailable.targetInstance, 'missing');
  assert.equal(unavailable.bridgeCapsule, 'unavailable');
  assert.equal(unavailable.composerDetector, 'unavailable');
  assert.equal(unavailable.reasonCode, 'CDP_SERVICE_UNAVAILABLE');
  assert.equal(unavailable.launchGuide, 'start AGY with its automatic remote debugging port');
  assert.equal(unavailable.checkedAt, '2026-12-31T00:00:00.000Z');
  assertNoEndpointOrPageLeak(unavailable);

  const failed = await probeBridgeCapsuleCapability({
    discoverFn: async () => {
      throw new Error('discovery exploded');
    },
    launchGuide: 'retry after restarting AGY',
    platform: 'win32',
    checkedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(failed.cdpService, 'error');
  assert.equal(failed.targetInstance, 'missing');
  assert.equal(failed.bridgeCapsule, 'unavailable');
  assert.equal(failed.composerDetector, 'unavailable');
  assert.equal(failed.reasonCode, 'CDP_DISCOVERY_FAILED');
  assert.equal(failed.launchGuide, 'retry after restarting AGY');
  assertNoEndpointOrPageLeak(failed);

  const fallback = await probeBridgeCapsuleCapability({
    discoverFn: async () => ({ ok: false, cdpService: 'unavailable' }),
    platform: 'linux',
    checkedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(fallback.cdpService, 'unavailable');
  assert.equal(fallback.launchGuide, CAPABILITY_PROBE_FALLBACK_LAUNCH_GUIDE);
  assertNoEndpointOrPageLeak(fallback);
});
