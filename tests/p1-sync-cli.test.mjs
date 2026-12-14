import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

import {
  parseSyncCliArgs,
  runSyncCli,
  EXIT_OK,
  EXIT_RUNTIME,
  EXIT_USAGE,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
  PROVIDER_IDS,
} from '../scripts/sync-dialogue-library.mjs';

const SCRIPT_URL = new URL('../scripts/sync-dialogue-library.mjs', import.meta.url);
const LIBRARY_URL = new URL('../dsh-plugin/lib/core/dialogue-library.mjs', SCRIPT_URL);

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

function sink() {
  const chunks = [];
  return {
    write(text) {
      chunks.push(String(text));
    },
    get text() {
      return chunks.join('');
    },
    get lines() {
      return chunks.join('').split('\n');
    },
  };
}

function fakeEnv(overrides = {}) {
  return {
    DSH_BRIDGE_ARCHIVE_DIR: path.join(os.tmpdir(), 'p1-sync-cli-archive'),
    DSH_BRIDGE_DSH_HOME: path.join(os.tmpdir(), 'p1-dsh-home'),
    DSH_BRIDGE_AGY_HOME: path.join(os.tmpdir(), 'p1-agy-home'),
    DSH_BRIDGE_CODEX_HOME: path.join(os.tmpdir(), 'p1-codex-home'),
    ...overrides,
  };
}

function availableZstd() {
  return { available: true, mode: 'native', bin: null, reasonCode: null };
}

function unavailableZstd() {
  return { available: false, mode: 'none', bin: null, reasonCode: 'ZSTD_DECODER_UNAVAILABLE' };
}

function fakeResult(overrides = {}) {
  return {
    ok: true,
    product: 'tri',
    startedAt: new Date(NOW).toISOString(),
    finishedAt: new Date(NOW + 12).toISOString(),
    durationMs: 12,
    complete: true,
    dryRun: false,
    stats: {
      discovered: 3,
      decoded: 3,
      exported: 3,
      searchable: 3,
      degraded: 0,
      skipped: 0,
      removed: 0,
      errors: 0,
    },
    byProvider: { dsh: { discovered: 3 } },
    errors: [],
    indexRevision: 5,
    ...overrides,
  };
}

function makeState() {
  return { created: 0, syncCalls: 0, config: null, syncOptions: null };
}

function fakeFactory(state, impl) {
  return (config) => {
    state.created += 1;
    state.config = config;
    return {
      sync: async (options) => {
        state.syncCalls += 1;
        state.syncOptions = options;
        if (typeof impl === 'function') return impl(options, config);
        return fakeResult();
      },
    };
  };
}

/** Convenience: run with deterministic seams, returning output + state. */
async function run(argv, overrides = {}) {
  const out = sink();
  const err = sink();
  const state = makeState();
  const outcome = await runSyncCli(argv, {
    stdout: out,
    stderr: err,
    env: fakeEnv(),
    now: NOW,
    detectZstdCapability: availableZstd,
    createDialogueLibrary: fakeFactory(state),
    ...overrides,
  });
  return { outcome, out, err, state };
}

// ---------------------------------------------------------------------------
// parseSyncCliArgs: shape, defaults, every option
// ---------------------------------------------------------------------------

test('parseSyncCliArgs applies safe defaults', () => {
  const parsed = parseSyncCliArgs([], { now: NOW });

  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.help, false);
  assert.equal(parsed.checkCapabilities, false);
  assert.equal(parsed.json, false);
  assert.equal(parsed.product, 'tri');
  assert.equal(parsed.providers, null);
  assert.equal(parsed.providersExplicit, false);
  assert.equal(parsed.limit, null);
  assert.equal(parsed.concurrency, null);
  assert.equal(parsed.sinceMs, null);
  assert.equal(parsed.force, false);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.archiveDir, null);
});

test('parseSyncCliArgs parses every supported option', () => {
  const parsed = parseSyncCliArgs(
    [
      '--product', 'dual',
      '--providers', 'dsh,agy',
      '--limit', '25',
      '--concurrency', '3',
      '--since', '7d',
      '--force',
      '--dry-run',
      '--check-capabilities',
      '--json',
      '--archive-dir', '/tmp/archive-override',
    ],
    { now: NOW },
  );

  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.equal(parsed.product, 'dual');
  assert.deepEqual(parsed.providers, ['dsh', 'agy']);
  assert.equal(parsed.providersExplicit, true);
  assert.equal(parsed.limit, 25);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.sinceMs, NOW - 7 * DAY_MS);
  assert.equal(parsed.sinceRaw, '7d');
  assert.equal(parsed.force, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.checkCapabilities, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.archiveDir, '/tmp/archive-override');
});

test('parseSyncCliArgs supports the --name=value form', () => {
  const parsed = parseSyncCliArgs(
    ['--providers=dsh,codex', '--limit=5', '--concurrency=8', '--since=24h'],
    { now: NOW },
  );

  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.deepEqual(parsed.providers, ['dsh', 'codex']);
  assert.equal(parsed.limit, 5);
  assert.equal(parsed.concurrency, 8);
  assert.equal(parsed.sinceMs, NOW - DAY_MS);
});

// ---------------------------------------------------------------------------
// parseSyncCliArgs: --since variants and boundaries
// ---------------------------------------------------------------------------

test('--since accepts ISO timestamps, Unix ms, durations and epoch zero', () => {
  const iso = '2026-01-01T00:00:00.000Z';
  assert.equal(parseSyncCliArgs(['--since', iso]).sinceMs, Date.parse(iso));
  assert.equal(parseSyncCliArgs(['--since', '1767225600000']).sinceMs, 1767225600000);
  assert.equal(parseSyncCliArgs(['--since', '30m'], { now: NOW }).sinceMs, NOW - 30 * 60_000);
  assert.equal(parseSyncCliArgs(['--since', '24h'], { now: NOW }).sinceMs, NOW - DAY_MS);
  assert.equal(parseSyncCliArgs(['--since', '2w'], { now: NOW }).sinceMs, NOW - 14 * DAY_MS);
  assert.equal(parseSyncCliArgs(['--since', '0']).sinceMs, 0);
});

test('--since rejects garbage and non-safe magnitudes', () => {
  for (const value of ['soon', '1.5h', '99999999999999999999', '']) {
    const parsed = parseSyncCliArgs(['--since', value]);
    assert.equal(parsed.ok, false, `--since ${JSON.stringify(value)} should fail`);
    assert.equal(parsed.errors[0]?.code, 'INVALID_SINCE');
  }

  const missing = parseSyncCliArgs(['--since']);
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0]?.code, 'MISSING_OPTION_VALUE');
});

// ---------------------------------------------------------------------------
// parseSyncCliArgs: product / providers coupling
// ---------------------------------------------------------------------------

test('product dual rejects an explicit codex provider while tri accepts it', () => {
  const dual = parseSyncCliArgs(['--product', 'dual', '--providers', 'dsh,codex']);
  assert.equal(dual.ok, false);
  assert.ok(dual.errors.some((entry) => entry.code === 'PROVIDER_NOT_IN_PRODUCT'));

  const tri = parseSyncCliArgs(['--product', 'tri', '--providers', 'dsh,agy,codex']);
  assert.equal(tri.ok, true, JSON.stringify(tri.errors));
  assert.deepEqual(tri.providers, ['dsh', 'agy', 'codex']);
});

test('provider lists are normalised, de-duplicated and validated', () => {
  const deduped = parseSyncCliArgs(['--providers', 'DSH, agy ,dsh']);
  assert.equal(deduped.ok, true, JSON.stringify(deduped.errors));
  assert.deepEqual(deduped.providers, ['dsh', 'agy']);

  for (const value of ['dsh,gemini', ' , ', '']) {
    const parsed = parseSyncCliArgs(['--providers', value]);
    assert.equal(parsed.ok, false, `--providers ${JSON.stringify(value)} should fail`);
    assert.equal(parsed.errors[0]?.code, 'INVALID_PROVIDERS');
  }

  assert.deepEqual(PROVIDER_IDS, ['dsh', 'agy', 'codex']);
});

// ---------------------------------------------------------------------------
// parseSyncCliArgs: numeric and structural validation
// ---------------------------------------------------------------------------

test('--limit rejects everything that is not a positive integer', () => {
  for (const value of ['0', '-1', '1.5', 'abc', '1e3', '']) {
    const parsed = parseSyncCliArgs(['--limit', value]);
    assert.equal(parsed.ok, false, `--limit ${JSON.stringify(value)} should fail`);
    assert.equal(parsed.errors[0]?.code, 'INVALID_LIMIT');
  }

  const positive = parseSyncCliArgs(['--limit', '1']);
  assert.equal(positive.ok, true);
  assert.equal(positive.limit, 1);
});

test('--concurrency is bounded to the library range', () => {
  for (const value of ['0', String(MAX_CONCURRENCY + 1), '2.5', 'x', '-2']) {
    const parsed = parseSyncCliArgs(['--concurrency', value]);
    assert.equal(parsed.ok, false, `--concurrency ${JSON.stringify(value)} should fail`);
    assert.equal(parsed.errors[0]?.code, 'INVALID_CONCURRENCY');
  }

  assert.equal(parseSyncCliArgs(['--concurrency', String(MIN_CONCURRENCY)]).concurrency, MIN_CONCURRENCY);
  assert.equal(parseSyncCliArgs(['--concurrency', String(MAX_CONCURRENCY)]).concurrency, MAX_CONCURRENCY);
});

test('unknown options, positionals, missing values and bad products are rejected', () => {
  assert.equal(parseSyncCliArgs(['--wat']).errors[0]?.code, 'UNKNOWN_OPTION');
  assert.equal(parseSyncCliArgs(['-x']).errors[0]?.code, 'UNKNOWN_OPTION');
  assert.equal(parseSyncCliArgs(['stray']).errors[0]?.code, 'UNEXPECTED_ARGUMENT');
  assert.equal(parseSyncCliArgs(['--limit']).errors[0]?.code, 'MISSING_OPTION_VALUE');
  assert.equal(parseSyncCliArgs(['--product', 'quart']).errors[0]?.code, 'INVALID_PRODUCT');
  assert.equal(parseSyncCliArgs(['--archive-dir', '   ']).errors[0]?.code, 'INVALID_ARCHIVE_DIR');

  const inlineBoolean = parseSyncCliArgs(['--force=1']);
  assert.equal(inlineBoolean.ok, false);
  assert.equal(inlineBoolean.errors[0]?.code, 'INVALID_OPTION_VALUE');
});

test('--help short-circuits validation and always parses cleanly', () => {
  const parsed = parseSyncCliArgs(['--help', '--limit', '0', '--product', 'quart']);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.help, true);
  assert.deepEqual(parsed.errors, []);
});

// ---------------------------------------------------------------------------
// runSyncCli: help and usage errors
// ---------------------------------------------------------------------------

test('--help prints usage, writes no stderr and exits 0', async () => {
  const out = sink();
  const err = sink();
  const outcome = await runSyncCli(['--help'], { stdout: out, stderr: err, env: fakeEnv() });

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(outcome.mode, 'help');
  assert.match(out.text, /^Usage: /);
  assert.match(out.text, /--check-capabilities/);
  assert.match(out.text, /--archive-dir/);
  assert.equal(err.text, '');
});

test('--help --json stays a single strict JSON document', async () => {
  const out = sink();
  const outcome = await runSyncCli(['--help', '--json'], { stdout: out, stderr: sink(), env: fakeEnv() });

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(out.text.trim().split('\n').length, 1);
  const payload = JSON.parse(out.text);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'help');
  assert.ok(Array.isArray(payload.usage));
});

test('invalid arguments exit 2 with stderr in human mode', async () => {
  const out = sink();
  const err = sink();
  const outcome = await runSyncCli(['--limit', '0'], { stdout: out, stderr: err, env: fakeEnv() });

  assert.equal(outcome.exitCode, EXIT_USAGE);
  assert.equal(outcome.mode, 'usage-error');
  assert.equal(out.text, '');
  assert.match(err.text, /--limit must be a positive integer/);
  assert.match(err.text, /Run with --help/);
});

test('invalid arguments exit 2 with one JSON error object in json mode', async () => {
  const out = sink();
  const err = sink();
  const outcome = await runSyncCli(['--limit', '0', '--json'], { stdout: out, stderr: err, env: fakeEnv() });

  assert.equal(outcome.exitCode, EXIT_USAGE);
  assert.equal(err.text, '');
  assert.equal(out.text.trim().split('\n').length, 1);

  const payload = JSON.parse(out.text);
  assert.equal(payload.ok, false);
  assert.equal(payload.mode, 'usage-error');
  assert.equal(payload.error.code, 'INVALID_ARGUMENTS');
  assert.equal(payload.error.details[0]?.code, 'INVALID_LIMIT');
});

// ---------------------------------------------------------------------------
// runSyncCli: --check-capabilities
// ---------------------------------------------------------------------------

test('--check-capabilities --json reports every diagnostic field without syncing', async () => {
  const state = makeState();
  const out = sink();
  const outcome = await runSyncCli(['--check-capabilities', '--json'], {
    stdout: out,
    stderr: sink(),
    env: fakeEnv(),
    detectZstdCapability: availableZstd,
    createDialogueLibrary: fakeFactory(state),
  });

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(state.created, 0, 'capability check must not build the library');
  assert.equal(state.syncCalls, 0);
  assert.equal(out.text.trim().split('\n').length, 1);

  const report = JSON.parse(out.text);
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'check-capabilities');
  assert.equal(report.product, 'tri');
  assert.deepEqual(report.providers, ['dsh', 'agy', 'codex']);
  assert.equal(report.node, process.version);
  assert.match(report.node, /^v\d+/);
  assert.ok(report.platform.length > 0);
  assert.equal(report.capabilities.zstd.available, true);
  assert.equal(report.capabilities.zstd.mode, 'native');
  assert.ok(report.indexPath.endsWith('library-index.json'));
  assert.ok(report.indexPath.includes('indexes'));
  assert.ok(report.archiveRoot.endsWith('p1-sync-cli-archive'));
  assert.ok(report.homes.dsh.endsWith('p1-dsh-home'));
  assert.equal(typeof report.library.present, 'boolean');
});

test('--check-capabilities works before 2A lands and degrades without zstd', async () => {
  // No createDialogueLibrary injection at all: capability mode must not import it.
  const out = sink();
  const outcome = await runSyncCli(['--check-capabilities', '--json'], {
    stdout: out,
    stderr: sink(),
    env: fakeEnv(),
    detectZstdCapability: unavailableZstd,
  });

  assert.equal(outcome.exitCode, EXIT_OK);
  const report = JSON.parse(out.text);
  assert.equal(report.capabilities.zstd.available, false);
  assert.equal(report.capabilities.zstd.mode, 'none');
  assert.equal(report.capabilities.zstd.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
});

test('--check-capabilities human output names zstd, node and the index path', async () => {
  const out = sink();
  const outcome = await runSyncCli(['--check-capabilities'], {
    stdout: out,
    stderr: sink(),
    env: fakeEnv(),
    detectZstdCapability: availableZstd,
  });

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.match(out.text, /DSH dialogue library capabilities/);
  assert.match(out.text, /capabilities\.zstd\s+native/);
  assert.match(out.text, /node\s+v\d+/);
  assert.match(out.text, /index\s+.*library-index\.json/);
});

// ---------------------------------------------------------------------------
// runSyncCli: option passthrough into lib.sync()
// ---------------------------------------------------------------------------

test('sync forwards providers, limit, concurrency, since, force and dryRun', async () => {
  const { outcome, out, state } = await run([
    '--providers', 'dsh,agy',
    '--limit', '10',
    '--concurrency', '2',
    '--since', '7d',
    '--dry-run',
    '--force',
    '--json',
  ]);

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(state.created, 1);
  assert.equal(state.syncCalls, 1);
  assert.equal(state.config.product, 'tri');
  assert.deepEqual(state.config.providers, ['dsh', 'agy']);
  assert.equal(state.config.concurrency, 2);

  assert.deepEqual(state.syncOptions, {
    force: true,
    dryRun: true,
    providers: ['dsh', 'agy'],
    limit: 10,
    concurrency: 2,
    sinceMs: NOW - 7 * DAY_MS,
  });

  assert.equal(out.text.trim().split('\n').length, 1);
  const payload = JSON.parse(out.text);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'sync');
  assert.equal(payload.product, 'tri');
  assert.equal(payload.dryRun, true);
  assert.equal(payload.capabilities.zstd.mode, 'native');
  assert.equal(payload.result.indexRevision, 5);
  assert.deepEqual(payload.result.stats, {
    discovered: 3,
    decoded: 3,
    exported: 3,
    searchable: 3,
    degraded: 0,
    skipped: 0,
    removed: 0,
    errors: 0,
  });
});

test('sync omits optional overrides when the flags are absent', async () => {
  const { outcome, state } = await run(['--json']);

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(Object.hasOwn(state.syncOptions, 'providers'), false);
  assert.equal(Object.hasOwn(state.syncOptions, 'limit'), false);
  assert.equal(Object.hasOwn(state.syncOptions, 'concurrency'), false);
  assert.equal(Object.hasOwn(state.syncOptions, 'sinceMs'), false);
  assert.equal(state.syncOptions.force, false);
  assert.equal(state.syncOptions.dryRun, false);
  assert.deepEqual(state.config.providers, ['dsh', 'agy', 'codex']);
  assert.equal(Object.hasOwn(state.config, 'archiveRoot'), false);
});

test('product dual defaults to dsh+agy and never passes codex', async () => {
  const { outcome, state } = await run(['--product', 'dual', '--json']);

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(state.config.product, 'dual');
  assert.deepEqual(state.config.providers, ['dsh', 'agy']);
  assert.equal(state.config.providers.includes('codex'), false);
});

test('--archive-dir overrides the archive root for the library and the report', async () => {
  const custom = path.join(os.tmpdir(), 'p1-sync-cli-custom-archive');
  const { outcome, state } = await run(['--archive-dir', custom, '--json']);

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.equal(state.config.archiveRoot, path.resolve(custom));

  const out = sink();
  const reportOutcome = await runSyncCli(['--check-capabilities', '--archive-dir', custom, '--json'], {
    stdout: out,
    stderr: sink(),
    env: fakeEnv(),
    detectZstdCapability: availableZstd,
  });

  assert.equal(reportOutcome.exitCode, EXIT_OK);
  const report = JSON.parse(out.text);
  assert.equal(report.archiveRoot, path.resolve(custom));
  assert.ok(report.indexPath.startsWith(path.resolve(custom)));
});

// ---------------------------------------------------------------------------
// runSyncCli: failures and exit codes
// ---------------------------------------------------------------------------

test('a failing sync result exits 1 while staying valid JSON', async () => {
  const failed = fakeResult({
    ok: false,
    complete: false,
    errors: [{ code: 'DECODE_FAILED', message: 'cannot decode session' }],
  });
  const { outcome, out, err } = await run(['--json'], {
    createDialogueLibrary: fakeFactory(makeState(), () => failed),
  });

  assert.equal(outcome.exitCode, EXIT_RUNTIME);
  assert.equal(err.text, '');
  assert.equal(out.text.trim().split('\n').length, 1);

  const payload = JSON.parse(out.text);
  assert.equal(payload.ok, false);
  assert.equal(payload.result.ok, false);
  assert.equal(payload.result.stats.errors, 0);
  assert.equal(payload.result.errors[0].code, 'DECODE_FAILED');
});

test('a throwing lib.sync exits 1 with SYNC_FAILED', async () => {
  const jsonRun = await run(['--json'], {
    createDialogueLibrary: fakeFactory(makeState(), () => {
      throw new Error('kaboom');
    }),
  });

  assert.equal(jsonRun.outcome.exitCode, EXIT_RUNTIME);
  const payload = JSON.parse(jsonRun.out.text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'SYNC_FAILED');
  assert.match(payload.error.message, /kaboom/);

  const humanRun = await run([], {
    createDialogueLibrary: fakeFactory(makeState(), () => {
      throw new Error('kaboom human');
    }),
  });

  assert.equal(humanRun.outcome.exitCode, EXIT_RUNTIME);
  assert.equal(humanRun.out.text, '');
  assert.match(humanRun.err.text, /kaboom human/);
});

test('factory failures and contract violations exit 1 with stable codes', async () => {
  const throwingFactory = await run(['--json'], {
    createDialogueLibrary: () => {
      throw new Error('factory exploded');
    },
  });
  assert.equal(throwingFactory.outcome.exitCode, EXIT_RUNTIME);
  assert.equal(JSON.parse(throwingFactory.out.text).error.code, 'LIBRARY_CREATE_FAILED');

  const notAnObject = await run(['--json'], { createDialogueLibrary: () => null });
  assert.equal(notAnObject.outcome.exitCode, EXIT_RUNTIME);
  assert.equal(JSON.parse(notAnObject.out.text).error.code, 'LIBRARY_CONTRACT_INVALID');

  const wrongShape = await run(['--json'], {
    createDialogueLibrary: fakeFactory(makeState(), () => null),
  });
  assert.equal(wrongShape.outcome.exitCode, EXIT_RUNTIME);
  assert.equal(JSON.parse(wrongShape.out.text).error.code, 'LIBRARY_CONTRACT_INVALID');
});

// ---------------------------------------------------------------------------
// runSyncCli: human-readable sync output
// ---------------------------------------------------------------------------

test('human sync output shows product, zstd, every stat and duration', async () => {
  const { outcome, out } = await run(['--providers', 'dsh']);
  const text = out.text;

  assert.equal(outcome.exitCode, EXIT_OK);
  assert.match(text, /DSH dialogue library sync/);
  assert.match(text, /product\s+tri/);
  assert.match(text, /capabilities\.zstd\s+native/);
  assert.match(text, /providers\s+dsh/);
  assert.match(text, /dry run\s+no/);

  for (const key of ['discovered', 'decoded', 'exported', 'searchable', 'degraded', 'skipped', 'removed', 'errors']) {
    assert.match(text, new RegExp(`^  ${key}\\s+\\d+$`, 'm'), `missing stat line for ${key}`);
  }

  assert.match(text, /duration\s+12ms/);
  assert.match(text, /complete\s+yes/);
  assert.match(text, /index revision\s+5/);
});

// ---------------------------------------------------------------------------
// Frozen 2A import target (tolerate the parallel landing window)
// ---------------------------------------------------------------------------

test('script wires the frozen 2A module path and factory name', async () => {
  const source = await readFile(SCRIPT_URL, 'utf8');
  assert.match(source, /\.\.\/dsh-plugin\/lib\/core\/dialogue-library\.mjs/);
  assert.match(source, /createDialogueLibrary/);
});

test('default library target exports createDialogueLibrary when 2A lands', async (t) => {
  let libraryModule;
  try {
    libraryModule = await import(LIBRARY_URL.href);
  } catch (error) {
    const code = error?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      t.diagnostic(`2A dialogue-library.mjs not landed yet: ${error.message}`);
      return;
    }
    throw error;
  }

  assert.equal(typeof libraryModule.createDialogueLibrary, 'function');
});
