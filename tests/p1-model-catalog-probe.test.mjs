/**
 * P1-C: 三端仓外派模型目录按需探测 + 缓存管理。
 *
 * Pure in-process unit tests: adapters are inline functions, no subprocess use,
 * no network access, and no $HOME / filesystem mutation. Run with:
 *   node --test --test-isolation=none tests/p1-model-catalog-probe.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS,
  DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS,
  DISPATCH_MODEL_AUTO,
  DISPATCH_MODEL_DEFAULT,
  DISPATCH_MODEL_FIXED_HEAD,
  DISPATCH_MODEL_INHERIT,
  DISPATCH_MODEL_POLICY,
  DISPATCH_MODEL_ROUTES,
  DISPATCH_MODEL_TARGETS,
  DUAL_DISPATCH_MODEL_ROUTES,
  DUAL_DISPATCH_MODEL_TARGETS,
  TRI_DISPATCH_MODEL_ROUTES,
  TRI_DISPATCH_MODEL_TARGETS,
  clearDispatchModelCatalogCache,
  getDispatchModelCatalogCacheSize,
  invalidateDispatchModelCatalogCache,
  probeDispatchModelCatalog,
  resolveDispatchModelSelection,
} from '../dsh-plugin/lib/core/model-catalog.mjs';

function newCache() {
  return new Map();
}

/* ------------------------------------------------------------------ *
 * 1. Route surface, dual isolation, fixed option head
 * ------------------------------------------------------------------ */

test('P1-C: 三端路由齐备且 dual 视图仅 dsh->agy、无对端目标残留', () => {
  assert.deepEqual([...DISPATCH_MODEL_ROUTES], ['dsh->agy', 'agy->codex', 'codex->agy']);
  assert.deepEqual([...DISPATCH_MODEL_TARGETS], ['agy', 'codex']);
  assert.deepEqual([...TRI_DISPATCH_MODEL_ROUTES], [...DISPATCH_MODEL_ROUTES]);
  assert.deepEqual([...TRI_DISPATCH_MODEL_TARGETS], [...DISPATCH_MODEL_TARGETS]);
  assert.deepEqual([...DUAL_DISPATCH_MODEL_ROUTES], ['dsh->agy']);
  assert.deepEqual([...DUAL_DISPATCH_MODEL_TARGETS], ['agy']);
  assert.equal(
    DUAL_DISPATCH_MODEL_ROUTES.some((route) => route.includes('codex')),
    false,
    'dual surface must not expose a codex route',
  );
  assert.equal(
    DUAL_DISPATCH_MODEL_TARGETS.includes('codex'),
    false,
    'dual surface must not expose a codex target',
  );

  assert.deepEqual([...DISPATCH_MODEL_FIXED_HEAD], ['inherit', 'auto']);
  assert.equal(DISPATCH_MODEL_INHERIT, 'inherit');
  assert.equal(DISPATCH_MODEL_AUTO, 'auto');
  assert.equal(DISPATCH_MODEL_DEFAULT, 'inherit');
  assert.equal(DISPATCH_MODEL_POLICY.dshModelOwner, 'dsh');
  assert.equal(DISPATCH_MODEL_POLICY.defaultSelection, 'inherit');
  assert.equal(DISPATCH_MODEL_POLICY.automaticCrossEndpointFallback, false);
  assert.equal(DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS > 0, true);
  assert.equal(DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS, 5 * 60 * 1000);

  for (const value of [undefined, null, '', '   ', 'inherit', 'INHERIT', ' Inherit ']) {
    const selection = resolveDispatchModelSelection(value);
    assert.equal(selection.mode, 'inherit');
    assert.equal(selection.passModel, false, 'inherit must not pass a model parameter');
    assert.equal(selection.model, '');
  }
  const auto = resolveDispatchModelSelection('auto');
  assert.equal(auto.mode, 'auto');
  assert.equal(auto.model, 'auto');
  assert.equal(auto.passModel, true);
  const explicit = resolveDispatchModelSelection('gpt-5-codex');
  assert.equal(explicit.mode, 'explicit');
  assert.equal(explicit.model, 'gpt-5-codex');
  assert.equal(explicit.passModel, true);
});

/* ------------------------------------------------------------------ *
 * 2. On-demand dynamic merge for agy and codex
 * ------------------------------------------------------------------ */

test('P1-C: AGY/Codex 动态型号分别合并去重，首两项固定且静态目录只补充不越位', async () => {
  const calls = [];
  const adapters = {
    agy: async (context) => {
      calls.push(context);
      return [
        'Model-B',
        'model-a',
        'MODEL-B',
        'inherit',
        'auto',
        { id: 'model-c' },
        'Gemini 4 Neon (High)',
      ];
    },
    codex: async (context) => {
      calls.push(context);
      return ['gpt-5-codex', 'GPT-5-CODEX', 'auto', 'inherit', { model: 'gpt-5.1-codex' }];
    },
  };
  const cache = newCache();

  const agy = await probeDispatchModelCatalog({
    target: 'agy',
    endpointVersion: '2026.12',
    adapters,
    staticModels: ['gemini-4-neon-medium', 'model-a'],
    cache,
    now: 1_000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, 'dsh->agy');
  assert.equal(calls[0].source, 'dsh');
  assert.equal(agy.profile, 'tri');
  assert.deepEqual(agy.models, [
    'inherit',
    'auto',
    'model-b',
    'model-a',
    'model-c',
    'gemini-4-neon-high',
    'gemini-4-neon-medium',
  ]);
  assert.equal(agy.models[0], 'inherit');
  assert.equal(agy.models[1], 'auto');
  assert.deepEqual(agy.options.map((option) => option.value), agy.models);
  assert.equal(agy.options[0].kind, 'inherit');
  assert.equal(agy.options[1].kind, 'auto');
  assert.equal(agy.degraded, false);
  assert.equal(agy.fallbackReason, '');
  assert.equal(agy.cacheKey, 'agy:2026.12');
  assert.equal(new Set(agy.models).size, agy.models.length);

  const codex = await probeDispatchModelCatalog({
    target: 'codex',
    endpointVersion: '0.99.2',
    adapters,
    cache,
    now: 2_000,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].route, 'agy->codex');
  assert.equal(calls[1].source, 'agy');
  assert.equal(codex.route, 'agy->codex');
  assert.equal(codex.source, 'agy');
  assert.equal(codex.degraded, false);
  assert.equal(codex.cacheKey, 'codex:0.99.2');
  assert.deepEqual(codex.models, ['inherit', 'auto', 'gpt-5-codex', 'gpt-5.1-codex']);
  assert.equal(new Set(codex.models).size, codex.models.length);

  const reverse = await probeDispatchModelCatalog({
    source: 'codex',
    target: 'agy',
    endpointVersion: 'reverse',
    adapters,
    cache: newCache(),
    now: 3_000,
  });
  assert.equal(reverse.route, 'codex->agy');
  assert.equal(reverse.degraded, false);
  assert.equal(reverse.models[2], 'model-b');
  assert.equal(reverse.cacheKey, 'agy:reverse');
});

/* ------------------------------------------------------------------ *
 * 3. Unsupported routes and dual-profile isolation
 * ------------------------------------------------------------------ */

test('P1-C: 仅允许已声明的跨端路由，dual 视图不探测 Codex', async () => {
  let codexCalls = 0;
  const adapters = {
    agy: () => ['model-a'],
    codex: () => {
      codexCalls += 1;
      return ['gpt-5-codex'];
    },
  };

  const viaDsh = await probeDispatchModelCatalog({
    source: 'dsh',
    target: 'codex',
    adapters,
    staticModels: ['gpt-5-codex'],
    cache: newCache(),
    now: 10,
  });
  assert.equal(viaDsh.degraded, true);
  assert.equal(viaDsh.fallbackReason, 'unsupported-route');
  assert.deepEqual(viaDsh.models, ['inherit', 'auto', 'gpt-5-codex']);

  const dualCodex = await probeDispatchModelCatalog({
    profile: 'dual',
    target: 'codex',
    adapters,
    staticModels: ['gpt-5-codex'],
    cache: newCache(),
    now: 20,
  });
  assert.equal(dualCodex.degraded, true);
  assert.equal(dualCodex.fallbackReason, 'unsupported-route');
  assert.equal(dualCodex.profile, 'dual');
  assert.equal(codexCalls, 0, 'unsupported routes must not invoke adapters');

  const dualAgy = await probeDispatchModelCatalog({
    profile: 'dual',
    target: 'agy',
    adapters,
    cache: newCache(),
    now: 30,
  });
  assert.equal(dualAgy.degraded, false);
  assert.equal(dualAgy.profile, 'dual');
  assert.equal(dualAgy.route, 'dsh->agy');
  assert.deepEqual(dualAgy.models, ['inherit', 'auto', 'model-a']);
});

/* ------------------------------------------------------------------ *
 * 4. Cache by target + endpoint version
 * ------------------------------------------------------------------ */

test('P1-C: 按 target:endpointVersion 缓存，forceRefresh/refresh 刷新，TTL 过期重探', async () => {
  let probes = 0;
  const cache = newCache();
  const adapters = {
    agy: async () => {
      probes += 1;
      return [`agy-${probes}`];
    },
    codex: async () => {
      probes += 1;
      return [`codex-${probes}`];
    },
  };
  const t0 = 10_000;
  const base = { target: 'codex', adapters, cache };

  const first = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v1', now: t0 });
  assert.equal(first.cacheHit, false);
  assert.equal(first.cacheKey, 'codex:v1');
  assert.deepEqual(first.models.slice(0, 3), ['inherit', 'auto', 'codex-1']);
  assert.equal(probes, 1);

  const second = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v1', now: t0 + 1_000 });
  assert.equal(second.cacheHit, true);
  assert.deepEqual(second.models, first.models);
  assert.equal(second.probedAt, first.probedAt);
  assert.equal(probes, 1);

  const otherTarget = await probeDispatchModelCatalog({
    target: 'agy',
    endpointVersion: 'v1',
    adapters,
    cache,
    now: t0 + 2_000,
  });
  assert.equal(otherTarget.cacheHit, false);
  assert.equal(otherTarget.cacheKey, 'agy:v1');
  assert.equal(otherTarget.models[2], 'agy-2');
  assert.equal(probes, 2);

  const defaultVersion = await probeDispatchModelCatalog({ ...base, now: t0 + 3_000 });
  assert.equal(defaultVersion.cacheHit, false);
  assert.equal(defaultVersion.cacheKey, 'codex:default');
  assert.equal(defaultVersion.models[2], 'codex-3');
  assert.equal(probes, 3);

  const forced = await probeDispatchModelCatalog({
    ...base,
    endpointVersion: 'v1',
    now: t0 + 4_000,
    forceRefresh: true,
  });
  assert.equal(forced.cacheHit, false);
  assert.equal(forced.models[2], 'codex-4');
  assert.equal(probes, 4);

  const refreshed = await probeDispatchModelCatalog({
    ...base,
    endpointVersion: 'v1',
    now: t0 + 5_000,
    refresh: true,
  });
  assert.equal(refreshed.cacheHit, false);
  assert.equal(refreshed.models[2], 'codex-5');
  assert.equal(probes, 5);

  const cachedAgain = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v1', now: t0 + 6_000 });
  assert.equal(cachedAgain.cacheHit, true);
  assert.equal(cachedAgain.models[2], 'codex-5');
  assert.equal(probes, 5);

  const afterTtl = await probeDispatchModelCatalog({
    ...base,
    endpointVersion: 'v1',
    now: t0 + 5_000 + DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS + 1,
  });
  assert.equal(afterTtl.cacheHit, false);
  assert.equal(afterTtl.models[2], 'codex-6');
  assert.equal(probes, 6);
});

/* ------------------------------------------------------------------ *
 * 5. Failure fallback for both targets
 * ------------------------------------------------------------------ */

test('P1-C: 适配器缺失/报错/超时无缝回退 inherit+auto+静态目录，失败不写缓存', async () => {
  const codexStatic = ['gpt-5-codex'];
  const agyStatic = ['gemini-4-neon-medium'];
  const now = 20_000;

  const missing = await probeDispatchModelCatalog({ target: 'agy', cache: newCache(), staticModels: agyStatic, now });
  assert.equal(missing.degraded, true);
  assert.equal(missing.fallbackReason, 'adapter-unavailable');
  assert.deepEqual(missing.models, ['inherit', 'auto', 'gemini-4-neon-medium']);
  assert.equal(missing.options[0].value, 'inherit');
  assert.equal(missing.options[1].value, 'auto');

  const failedCodex = await probeDispatchModelCatalog({
    target: 'codex',
    adapters: {
      codex: () => {
        throw new Error('offline');
      },
    },
    cache: newCache(),
    staticModels: codexStatic,
    now,
  });
  assert.equal(failedCodex.degraded, true);
  assert.equal(failedCodex.fallbackReason, 'adapter-error');
  assert.equal(failedCodex.route, 'agy->codex');
  assert.deepEqual(failedCodex.models, ['inherit', 'auto', 'gpt-5-codex']);

  const failedAgy = await probeDispatchModelCatalog({
    target: 'agy',
    adapters: {
      agy: async () => {
        throw new Error('offline');
      },
    },
    cache: newCache(),
    staticModels: agyStatic,
    now,
  });
  assert.equal(failedAgy.degraded, true);
  assert.equal(failedAgy.fallbackReason, 'adapter-error');
  assert.deepEqual(failedAgy.models, ['inherit', 'auto', 'gemini-4-neon-medium']);

  let calls = 0;
  let shouldFail = true;
  const cache = newCache();
  const adapters = {
    codex: async () => {
      calls += 1;
      if (shouldFail) throw new Error('offline');
      return ['recovered-codex-model'];
    },
  };
  const failed = await probeDispatchModelCatalog({ target: 'codex', adapters, cache, now, endpointVersion: 'v1' });
  assert.equal(failed.degraded, true);
  assert.equal(getDispatchModelCatalogCacheSize(cache), 0, 'failed probe must not be cached');
  shouldFail = false;
  const recovered = await probeDispatchModelCatalog({
    target: 'codex',
    adapters,
    cache,
    now: now + 1,
    endpointVersion: 'v1',
  });
  assert.equal(recovered.degraded, false);
  assert.equal(recovered.cacheHit, false);
  assert.deepEqual(recovered.models, ['inherit', 'auto', 'recovered-codex-model']);
  assert.equal(calls, 2);

  const timeout = await probeDispatchModelCatalog({
    target: 'codex',
    adapters: { codex: () => new Promise(() => {}) },
    cache: newCache(),
    staticModels: codexStatic,
    timeoutMs: 20,
    now,
  });
  assert.equal(timeout.degraded, true);
  assert.equal(timeout.fallbackReason, 'timeout');
  assert.deepEqual(timeout.models, ['inherit', 'auto', 'gpt-5-codex']);
  assert.equal(timeout.cacheHit, false);

  const partial = await probeDispatchModelCatalog({
    target: 'agy',
    adapters: {
      agy: () => ({ models: ['partial-agy-model'], degraded: true, reason: 'quota-offline' }),
    },
    cache: newCache(),
    staticModels: agyStatic,
    now,
  });
  assert.equal(partial.degraded, true);
  assert.equal(partial.fallbackReason, 'quota-offline');
  assert.deepEqual(partial.models, ['inherit', 'auto', 'partial-agy-model', 'gemini-4-neon-medium']);
});

/* ------------------------------------------------------------------ *
 * 6. Cache management
 * ------------------------------------------------------------------ */

test('P1-C: 默认缓存按需生效，可按 target+version 失效或整体清理', async () => {
  let probes = 0;
  const adapters = {
    codex: async () => {
      probes += 1;
      return [`codex-model-${probes}`];
    },
  };
  const version = 'p1c-codex-default-cache';
  clearDispatchModelCatalogCache();

  const first = await probeDispatchModelCatalog({ target: 'codex', endpointVersion: version, adapters, now: 30_000 });
  assert.equal(first.cacheHit, false);
  assert.ok(getDispatchModelCatalogCacheSize() >= 1);

  const second = await probeDispatchModelCatalog({
    target: 'codex',
    endpointVersion: version,
    adapters,
    now: 30_100,
  });
  assert.equal(second.cacheHit, true);
  assert.equal(probes, 1);

  assert.equal(invalidateDispatchModelCatalogCache('codex', { endpointVersion: version }), true);
  const afterInvalidate = await probeDispatchModelCatalog({
    target: 'codex',
    endpointVersion: version,
    adapters,
    now: 30_200,
  });
  assert.equal(afterInvalidate.cacheHit, false);
  assert.equal(probes, 2);

  clearDispatchModelCatalogCache();
  assert.equal(getDispatchModelCatalogCacheSize(), 0);
});
