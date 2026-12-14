#!/usr/bin/env node
/**
 * Offline dialogue-library builder + diagnostics CLI (Wave 2 / chunk 2C).
 *
 * The CLI is a thin, deterministic shell around the frozen 2A library contract:
 *
 *   const lib = createDialogueLibrary({
 *     product, archiveRoot, providers, concurrency, dshHome, agyHome, codexHome,
 *   });
 *   const result = await lib.sync({
 *     providers, sinceMs, limit, concurrency, force, dryRun,
 *   });
 *
 * Everything is programmatic: `parseSyncCliArgs` and `runSyncCli` are exported
 * so tests never need a child process, and every effect is injectable through
 * `deps` (stdout/stderr writers, zstd probe, library factory, environment,
 * clock). The real `dialogue-library.mjs` is imported lazily, so this chunk
 * stays usable while 2A lands in parallel and `--check-capabilities` never
 * needs it.
 *
 * Zero npm dependencies. Node >= 20.
 */

import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveIndexPaths } from '../dsh-plugin/lib/core/dialogue-index-store.mjs';
import { detectZstdCapability } from '../dsh-plugin/lib/core/zstd-decoder.mjs';

// ---------------------------------------------------------------------------
// Frozen vocabulary and exit codes
// ---------------------------------------------------------------------------

/** Providers the registry knows about. `dual` deployments may not use codex. */
export const PROVIDER_IDS = Object.freeze(['dsh', 'agy', 'codex']);

/** Product ids accepted by the index store. */
export const PRODUCTS = Object.freeze(['tri', 'dual']);

export const DEFAULT_PRODUCT = 'tri';

/** Library-side worker bounds mirrored here so bad input fails at the CLI. */
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 8;

export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_USAGE = 2;

export const ARCHIVE_DIR_ENV = 'DSH_BRIDGE_ARCHIVE_DIR';
export const DSH_HOME_ENV = 'DSH_BRIDGE_DSH_HOME';
export const AGY_HOME_ENV = 'DSH_BRIDGE_AGY_HOME';
export const CODEX_HOME_ENV = 'DSH_BRIDGE_CODEX_HOME';

/** Stats keys the frozen `lib.sync()` result exposes. */
const STAT_KEYS = Object.freeze([
  'discovered',
  'decoded',
  'exported',
  'searchable',
  'degraded',
  'skipped',
  'removed',
  'errors',
]);

const LIBRARY_MODULE_URL = new URL('../dsh-plugin/lib/core/dialogue-library.mjs', import.meta.url);

const RELATIVE_UNIT_MS = Object.freeze({
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
});

/** One source of truth for `--help` and for JSON help output. */
export const USAGE_LINES = Object.freeze([
  'Usage: node scripts/sync-dialogue-library.mjs [options]',
  '',
  'Build or refresh the offline dialogue library, or inspect the environment.',
  '',
  'Options:',
  '  --product <tri|dual>       Index product to build (default: tri)',
  '  --providers <csv>          Providers to sync: dsh,agy,codex (default: every',
  '                             provider the product allows; dual rejects codex)',
  '  --limit <n>                Maximum sessions per provider (positive integer)',
  '  --concurrency <n>          Parallel provider workers, 1-8',
  '  --since <iso|ms|duration>  Only sessions newer than this point: an ISO',
  '                             timestamp, Unix milliseconds, or 30m/24h/7d/2w',
  '  --force                    Rebuild entries even when the source is unchanged',
  '  --dry-run                  Discover and decode without writing the index',
  '  --check-capabilities       Print zstd / Node / provider / index diagnostics only',
  '  --archive-dir <path>       Override the archive root (default: library choice)',
  '  --json                     Print one structured JSON object, no prose',
  '  -h, --help                 Show this help',
  '',
  'Exit codes: 0 success, 1 runtime failure, 2 invalid arguments.',
]);

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

/**
 * Parse and validate the whole CLI surface.
 *
 * The result is flat so callers and tests can read `parsed.providers` directly.
 * `ok` is false when any option is invalid; `errors` then holds stable codes:
 * UNKNOWN_OPTION, UNEXPECTED_ARGUMENT, MISSING_OPTION_VALUE,
 * INVALID_OPTION_VALUE, INVALID_PRODUCT, INVALID_PROVIDERS,
 * PROVIDER_NOT_IN_PRODUCT, INVALID_LIMIT, INVALID_CONCURRENCY, INVALID_SINCE,
 * INVALID_ARCHIVE_DIR.
 *
 * `--help` short-circuits validation and always parses successfully, matching
 * ordinary CLI behaviour.
 *
 * @param {string[]} argv
 * @param {{ now?: number }} [options] injected clock for relative `--since`
 * @returns {{
 *   ok: boolean,
 *   errors: Array<{ code: string, message: string, option?: string }>,
 *   help: boolean,
 *   checkCapabilities: boolean,
 *   json: boolean,
 *   product: 'tri' | 'dual',
 *   providers: string[] | null,
 *   providersExplicit: boolean,
 *   limit: number | null,
 *   concurrency: number | null,
 *   sinceMs: number | null,
 *   sinceRaw: string | null,
 *   force: boolean,
 *   dryRun: boolean,
 *   archiveDir: string | null,
 * }}
 */
export function parseSyncCliArgs(argv, options = {}) {
  const tokens = Array.isArray(argv) ? argv.map((token) => String(token)) : [];
  const nowMs = Number.isFinite(options?.now) ? Number(options.now) : Date.now();

  const errors = [];
  const parsed = {
    ok: false,
    errors,
    help: false,
    checkCapabilities: false,
    json: false,
    product: DEFAULT_PRODUCT,
    providers: null,
    providersExplicit: false,
    limit: null,
    concurrency: null,
    sinceMs: null,
    sinceRaw: null,
    force: false,
    dryRun: false,
    archiveDir: null,
  };

  /** @param {string} code @param {string} message @param {string} [option] */
  const fail = (code, message, option) => {
    errors.push(option === undefined ? { code, message } : { code, message, option });
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (token === '--help' || token === '-h') {
      parsed.help = true;
      continue;
    }
    if (!token.startsWith('-')) {
      fail('UNEXPECTED_ARGUMENT', `unexpected positional argument ${JSON.stringify(token)}`);
      continue;
    }
    if (!token.startsWith('--')) {
      fail('UNKNOWN_OPTION', `unknown option ${JSON.stringify(token)}`, token);
      continue;
    }

    let name = token.slice(2);
    let inlineValue = null;
    const equals = name.indexOf('=');
    if (equals >= 0) {
      inlineValue = name.slice(equals + 1);
      name = name.slice(0, equals);
    }
    if (name === '') {
      fail('UNKNOWN_OPTION', `unknown option ${JSON.stringify(token)}`, token);
      continue;
    }

    const optionName = `--${name}`;
    const takeValue = () => {
      if (inlineValue !== null) return inlineValue;
      const next = tokens[index + 1];
      if (next === undefined || next.startsWith('--')) {
        fail('MISSING_OPTION_VALUE', `option ${optionName} requires a value`, optionName);
        return null;
      }
      index += 1;
      return next;
    };
    const rejectInlineValue = () => {
      if (inlineValue === null) return true;
      fail('INVALID_OPTION_VALUE', `option ${optionName} does not take a value`, optionName);
      return false;
    };

    switch (name) {
      case 'product': {
        const value = takeValue();
        if (value === null) break;
        const normalized = value.trim().toLowerCase();
        if (normalized === '') {
          fail('MISSING_OPTION_VALUE', `option ${optionName} requires a value`, optionName);
          break;
        }
        if (!PRODUCTS.includes(normalized)) {
          fail('INVALID_PRODUCT', `--product must be one of ${PRODUCTS.join(', ')} (got ${JSON.stringify(value)})`, optionName);
          break;
        }
        parsed.product = normalized;
        break;
      }
      case 'providers': {
        const value = takeValue();
        if (value === null) break;
        const providers = parseProviderList(value);
        if (providers === null) {
          fail(
            'INVALID_PROVIDERS',
            `--providers must be a comma-separated subset of ${PROVIDER_IDS.join(', ')} (got ${JSON.stringify(value)})`,
            optionName,
          );
          break;
        }
        parsed.providers = providers;
        parsed.providersExplicit = true;
        break;
      }
      case 'limit': {
        const value = takeValue();
        if (value === null) break;
        const limit = parsePositiveInteger(value);
        if (limit === null) {
          fail('INVALID_LIMIT', `--limit must be a positive integer (got ${JSON.stringify(value)})`, optionName);
          break;
        }
        parsed.limit = limit;
        break;
      }
      case 'concurrency': {
        const value = takeValue();
        if (value === null) break;
        const concurrency = parsePositiveInteger(value);
        if (concurrency === null || concurrency < MIN_CONCURRENCY || concurrency > MAX_CONCURRENCY) {
          fail(
            'INVALID_CONCURRENCY',
            `--concurrency must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY} (got ${JSON.stringify(value)})`,
            optionName,
          );
          break;
        }
        parsed.concurrency = concurrency;
        break;
      }
      case 'since': {
        const value = takeValue();
        if (value === null) break;
        const sinceMs = parseSinceValue(value, nowMs);
        if (sinceMs === null) {
          fail(
            'INVALID_SINCE',
            `--since must be an ISO timestamp, Unix milliseconds, or a duration like 30m/24h/7d (got ${JSON.stringify(value)})`,
            optionName,
          );
          break;
        }
        parsed.sinceMs = sinceMs;
        parsed.sinceRaw = value;
        break;
      }
      case 'force': {
        if (rejectInlineValue()) parsed.force = true;
        break;
      }
      case 'dry-run': {
        if (rejectInlineValue()) parsed.dryRun = true;
        break;
      }
      case 'check-capabilities': {
        if (rejectInlineValue()) parsed.checkCapabilities = true;
        break;
      }
      case 'json': {
        if (rejectInlineValue()) parsed.json = true;
        break;
      }
      case 'archive-dir': {
        const value = takeValue();
        if (value === null) break;
        const trimmed = value.trim();
        if (trimmed === '') {
          fail('INVALID_ARCHIVE_DIR', `option ${optionName} requires a non-empty path`, optionName);
          break;
        }
        parsed.archiveDir = trimmed;
        break;
      }
      default: {
        fail('UNKNOWN_OPTION', `unknown option ${optionName}`, optionName);
        break;
      }
    }
  }

  if (parsed.help) {
    return { ...parsed, ok: true, errors: [] };
  }

  if (parsed.providersExplicit && parsed.product === 'dual' && parsed.providers.includes('codex')) {
    fail('PROVIDER_NOT_IN_PRODUCT', 'provider codex is not available for product dual', '--providers');
  }

  return { ...parsed, ok: errors.length === 0, errors };
}

/**
 * @param {unknown} value
 * @returns {string[] | null} null means the list is invalid
 */
function parseProviderList(value) {
  const items = String(value)
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  if (items.length === 0) return null;

  const providers = [];
  const seen = new Set();
  for (const item of items) {
    const id = item.toLowerCase();
    if (!PROVIDER_IDS.includes(id)) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    providers.push(id);
  }
  return providers;
}

/**
 * Strict positive decimal integer: rejects signs, floats, exponents and 0.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
function parsePositiveInteger(value) {
  const text = String(value).trim();
  if (!/^[0-9]+$/.test(text)) return null;
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return number;
}

/**
 * `--since` accepts three disjoint shapes:
 *   1. all digits            -> Unix milliseconds (0 allowed: the epoch)
 *   2. `<n><m|h|d|w>`        -> relative to `now`
 *   3. anything Date.parse understands (ISO-8601)
 *
 * @param {unknown} value
 * @param {number} nowMs
 * @returns {number | null}
 */
function parseSinceValue(value, nowMs) {
  const text = String(value).trim();
  if (text === '') return null;

  if (/^[0-9]+$/.test(text)) {
    const milliseconds = Number(text);
    return Number.isSafeInteger(milliseconds) ? milliseconds : null;
  }

  const relative = /^([0-9]+)([mhdw])$/i.exec(text);
  if (relative !== null) {
    const amount = Number(relative[1]);
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    const unitMs = RELATIVE_UNIT_MS[/** @type {'m'|'h'|'d'|'w'} */ (relative[2].toLowerCase())];
    return Math.max(0, nowMs - amount * unitMs);
  }

  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------
// CLI execution
// ---------------------------------------------------------------------------

/**
 * Run one CLI invocation without touching `process.exitCode`.
 *
 * `deps` seams:
 *   - `createDialogueLibrary` fake factory (default: lazy real 2A module)
 *   - `detectZstdCapability` fake probe (default: real zstd-decoder)
 *   - `stdout` / `stderr` function or `{ write(text) }` sink
 *   - `env` environment record (default: process.env)
 *   - `now` clock for relative `--since` (default: Date.now)
 *
 * @param {string[]} argv
 * @param {{
 *   createDialogueLibrary?: Function,
 *   detectZstdCapability?: Function,
 *   stdout?: Function | { write(text: string): any },
 *   stderr?: Function | { write(text: string): any },
 *   env?: Record<string, string | undefined>,
 *   now?: number,
 * }} [deps]
 * @returns {Promise<{ exitCode: number, mode: string, args?: object, capabilities?: object, result?: object, error?: unknown, errors?: object[] }>}
 */
export async function runSyncCli(argv, deps = {}) {
  const injected = deps !== null && typeof deps === 'object' ? deps : {};
  const env = injected.env !== null && typeof injected.env === 'object' ? injected.env : process.env;
  const out = makeWriter(injected.stdout, process.stdout);
  const err = makeWriter(injected.stderr, process.stderr);

  const parsed = parseSyncCliArgs(argv, { now: injected.now });

  if (!parsed.ok) {
    if (parsed.json) {
      out.write(
        `${JSON.stringify({
          ok: false,
          mode: 'usage-error',
          error: {
            code: 'INVALID_ARGUMENTS',
            message: 'invalid command line arguments',
            details: parsed.errors,
          },
        })}\n`,
      );
    } else {
      for (const entry of parsed.errors) err.write(`error: ${entry.message}\n`);
      err.write('Run with --help for usage.\n');
    }
    return { exitCode: EXIT_USAGE, mode: 'usage-error', args: parsed, errors: parsed.errors };
  }

  if (parsed.help) {
    if (parsed.json) {
      out.write(`${JSON.stringify({ ok: true, mode: 'help', usage: USAGE_LINES })}\n`);
    } else {
      out.write(`${USAGE_LINES.join('\n')}\n`);
    }
    return { exitCode: EXIT_OK, mode: 'help', args: parsed };
  }

  const context = resolveContext(env, parsed);
  const zstd = probeZstd(injected.detectZstdCapability, env);

  if (parsed.checkCapabilities) {
    const report = buildCapabilityReport(context, zstd);
    if (parsed.json) out.write(`${JSON.stringify(report)}\n`);
    else out.write(`${formatCapabilities(report)}\n`);
    return { exitCode: EXIT_OK, mode: 'check-capabilities', args: parsed, capabilities: report };
  }

  const failRun = (code, error) => {
    const message = error instanceof Error ? error.message : String(error);
    const reasonCode = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined;
    if (parsed.json) {
      out.write(
        `${JSON.stringify({
          ok: false,
          mode: 'sync',
          product: context.product,
          capabilities: { zstd },
          error: { code, message, ...(reasonCode === undefined ? {} : { reasonCode }) },
        })}\n`,
      );
    } else {
      err.write(`error: ${message}\n`);
    }
    return { exitCode: EXIT_RUNTIME, mode: 'sync', args: parsed, capabilities: { zstd }, error };
  };

  let factory;
  try {
    factory = await resolveLibraryFactory(injected.createDialogueLibrary);
  } catch (error) {
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'LIBRARY_UNAVAILABLE';
    return failRun(code, error);
  }

  const libraryConfig = {
    product: context.product,
    providers: context.providers,
    dshHome: context.homes.dsh,
    agyHome: context.homes.agy,
    codexHome: context.homes.codex,
  };
  if (parsed.concurrency !== null) libraryConfig.concurrency = parsed.concurrency;
  if (parsed.archiveDir !== null) libraryConfig.archiveRoot = context.archiveRoot;

  let library;
  try {
    library = factory(libraryConfig);
  } catch (error) {
    return failRun('LIBRARY_CREATE_FAILED', error);
  }
  if (library === null || typeof library !== 'object' || typeof library.sync !== 'function') {
    const error = new Error('createDialogueLibrary() must return an object with a sync(options) method');
    error.code = 'LIBRARY_CONTRACT_INVALID';
    return failRun('LIBRARY_CONTRACT_INVALID', error);
  }

  const syncOptions = { force: parsed.force === true, dryRun: parsed.dryRun === true };
  if (parsed.providersExplicit) syncOptions.providers = [...parsed.providers];
  if (parsed.limit !== null) syncOptions.limit = parsed.limit;
  if (parsed.concurrency !== null) syncOptions.concurrency = parsed.concurrency;
  if (parsed.sinceMs !== null) syncOptions.sinceMs = parsed.sinceMs;

  const startedAt = Date.now();
  let result;
  try {
    result = await library.sync(syncOptions);
  } catch (error) {
    return failRun('SYNC_FAILED', error);
  }
  const elapsedMs = Math.max(0, Date.now() - startedAt);

  if (result === null || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean') {
    const error = new Error('lib.sync() must resolve to the frozen result object ({ ok, stats, ... })');
    error.code = 'LIBRARY_CONTRACT_INVALID';
    return failRun('LIBRARY_CONTRACT_INVALID', error);
  }

  const payload = {
    ok: result.ok === true,
    mode: 'sync',
    product: context.product,
    dryRun: parsed.dryRun === true,
    capabilities: { zstd },
    result,
  };

  if (parsed.json) out.write(`${JSON.stringify(payload)}\n`);
  else out.write(`${formatSyncOutcome(payload, context, elapsedMs)}\n`);

  return {
    exitCode: result.ok ? EXIT_OK : EXIT_RUNTIME,
    mode: 'sync',
    args: parsed,
    capabilities: { zstd },
    result,
  };
}

/**
 * Resolve the frozen 2A factory. Injected fakes win; otherwise the real module
 * is imported lazily so this CLI and `--check-capabilities` work before 2A
 * lands.
 *
 * @param {unknown} injected
 * @returns {Promise<Function>}
 */
async function resolveLibraryFactory(injected) {
  if (typeof injected === 'function') return injected;
  if (injected !== undefined && injected !== null) {
    const error = new Error('deps.createDialogueLibrary must be a function when provided');
    error.code = 'LIBRARY_CONTRACT_INVALID';
    throw error;
  }

  let libraryModule;
  try {
    libraryModule = await import(LIBRARY_MODULE_URL.href);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const error = new Error(`cannot load dialogue library (${LIBRARY_MODULE_URL.pathname}): ${detail}`);
    error.code = 'LIBRARY_UNAVAILABLE';
    error.cause = cause;
    throw error;
  }

  const factory = libraryModule?.createDialogueLibrary;
  if (typeof factory !== 'function') {
    const error = new Error('dialogue library must export createDialogueLibrary()');
    error.code = 'LIBRARY_CONTRACT_INVALID';
    throw error;
  }
  return factory;
}

/**
 * @param {Record<string, any>} env
 * @param {{ product: 'tri' | 'dual', archiveDir: string | null }} parsed
 */
function resolveContext(env, parsed) {
  const home = os.homedir();

  const archiveDir = firstNonEmpty(parsed.archiveDir, env[ARCHIVE_DIR_ENV]);
  const archiveRoot = archiveDir === null
    ? path.resolve(path.join(home, '.dsh', 'bridge-sessions'))
    : path.resolve(archiveDir);

  const homes = {
    dsh: path.resolve(firstNonEmpty(env[DSH_HOME_ENV], path.join(home, '.dsh')) ?? path.join(home, '.dsh')),
    agy: path.resolve(firstNonEmpty(env[AGY_HOME_ENV], path.join(home, '.gemini', 'antigravity')) ?? path.join(home, '.gemini', 'antigravity')),
    codex: path.resolve(firstNonEmpty(env[CODEX_HOME_ENV], path.join(home, '.codex')) ?? path.join(home, '.codex')),
  };

  const providers = parsed.providersExplicit
    ? [...parsed.providers]
    : parsed.product === 'dual'
      ? ['dsh', 'agy']
      : [...PROVIDER_IDS];

  let indexPath = null;
  try {
    indexPath = resolveIndexPaths(archiveRoot, parsed.product).indexPath;
  } catch {
    indexPath = null;
  }

  return { product: parsed.product, providers, archiveRoot, homes, indexPath };
}

/**
 * @param {unknown} probe
 * @param {Record<string, any>} env
 * @returns {{ available: boolean, mode: string, bin: string | null, reasonCode: string | null, error?: string }}
 */
function probeZstd(probe, env) {
  const detect = typeof probe === 'function' ? probe : detectZstdCapability;
  let capability;
  try {
    capability = detect({ env });
  } catch (error) {
    return {
      available: false,
      mode: 'none',
      bin: null,
      reasonCode: 'DETECTION_FAILED',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (capability === null || typeof capability !== 'object') {
    return { available: false, mode: 'none', bin: null, reasonCode: 'INVALID_DETECTION_RESULT' };
  }

  return {
    available: capability.available === true,
    mode: typeof capability.mode === 'string' ? capability.mode : capability.available === true ? 'native' : 'none',
    bin: typeof capability.bin === 'string' ? capability.bin : null,
    reasonCode: typeof capability.reasonCode === 'string' ? capability.reasonCode : null,
  };
}

/**
 * @param {ReturnType<typeof resolveContext>} context
 * @param {ReturnType<typeof probeZstd>} zstd
 */
function buildCapabilityReport(context, zstd) {
  let libraryPath = '';
  let libraryPresent = false;
  try {
    libraryPath = fileURLToPath(LIBRARY_MODULE_URL);
    libraryPresent = existsSync(libraryPath);
  } catch {
    libraryPath = '';
  }

  return {
    ok: true,
    mode: 'check-capabilities',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    product: context.product,
    providers: [...context.providers],
    capabilities: { zstd },
    archiveRoot: context.archiveRoot,
    indexPath: context.indexPath,
    homes: { ...context.homes },
    library: { path: libraryPath, present: libraryPresent },
  };
}

/**
 * @param {ReturnType<typeof buildCapabilityReport>} report
 */
function formatCapabilities(report) {
  const zstd = report.capabilities?.zstd;
  return [
    'DSH dialogue library capabilities',
    `  node                ${report.node}`,
    `  platform            ${report.platform} ${report.arch}`,
    `  product             ${report.product}`,
    `  providers           ${report.providers.join(', ')}`,
    `  capabilities.zstd   ${formatZstd(zstd)}`,
    `  zstd bin            ${zstd?.bin ?? '-'}`,
    `  archive             ${report.archiveRoot}`,
    `  index               ${report.indexPath ?? 'unresolved'}`,
    `  dsh home            ${report.homes?.dsh ?? '-'}`,
    `  agy home            ${report.homes?.agy ?? '-'}`,
    `  codex home          ${report.homes?.codex ?? '-'}`,
    `  library             ${report.library?.present ? 'present' : 'missing'} (${report.library?.path || 'unknown'})`,
  ].join('\n');
}

/**
 * @param {{ ok: boolean, product: string, dryRun: boolean, capabilities: { zstd: any }, result: any }} payload
 * @param {ReturnType<typeof resolveContext>} context
 * @param {number} elapsedMs
 */
function formatSyncOutcome(payload, context, elapsedMs) {
  const result = payload.result ?? {};
  const stats = normalizeStats(result.stats);
  const durationMs = Number.isFinite(result.durationMs) ? result.durationMs : elapsedMs;

  const lines = [
    'DSH dialogue library sync',
    `  product             ${payload.product}`,
    `  capabilities.zstd   ${formatZstd(payload.capabilities?.zstd)}`,
    `  providers           ${context.providers.join(', ')}`,
    `  archive             ${context.archiveRoot}`,
    `  dry run             ${payload.dryRun === true ? 'yes' : 'no'}`,
    ...STAT_KEYS.map((key) => `  ${key.padEnd(19)} ${stats[key]}`),
    `  duration            ${formatDuration(durationMs)}`,
    `  complete            ${result.complete === true ? 'yes' : 'no'}`,
    `  index revision      ${result.indexRevision ?? 'unknown'}`,
  ];

  if (result.ok !== true) lines.push('  status              FAILED');

  const errorList = Array.isArray(result.errors) ? result.errors : [];
  if (errorList.length > 0) {
    lines.push('  error details:');
    for (const entry of errorList.slice(0, 10)) {
      if (entry !== null && typeof entry === 'object') {
        lines.push(`    - ${entry.code ?? 'ERROR'}: ${entry.message ?? JSON.stringify(entry)}`);
      } else {
        lines.push(`    - ERROR: ${String(entry)}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * @param {unknown} raw
 * @returns {Record<string, number>}
 */
function normalizeStats(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const stats = {};
  for (const key of STAT_KEYS) {
    stats[key] = Number.isFinite(source[key]) ? Number(source[key]) : 0;
  }
  return stats;
}

/**
 * @param {unknown} zstd
 */
function formatZstd(zstd) {
  if (zstd === null || typeof zstd !== 'object') return 'unknown';
  if (zstd.available === true) {
    const mode = typeof zstd.mode === 'string' ? zstd.mode : 'available';
    return zstd.bin ? `${mode} (${zstd.bin})` : mode;
  }
  const mode = typeof zstd.mode === 'string' ? zstd.mode : 'none';
  return `${mode} (unavailable${zstd.reasonCode ? `: ${zstd.reasonCode}` : ''})`;
}

/**
 * @param {unknown} value
 */
function formatDuration(value) {
  if (!Number.isFinite(value) || Number(value) < 0) return 'unknown';
  const ms = Number(value);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

/**
 * @param {unknown} first
 * @param {unknown} second
 * @returns {string | null}
 */
function firstNonEmpty(first, second) {
  for (const value of [first, second]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/**
 * Accept a function sink, a stream-like sink, or fall back to the process one.
 *
 * @param {unknown} candidate
 * @param {{ write(text: string): any }} fallback
 */
function makeWriter(candidate, fallback) {
  if (typeof candidate === 'function') return { write: (text) => candidate(text) };
  if (candidate !== null && typeof candidate === 'object' && typeof candidate.write === 'function') {
    return { write: (text) => candidate.write(text) };
  }
  return { write: (text) => fallback.write(text) };
}

// ---------------------------------------------------------------------------
// Main-script entry
// ---------------------------------------------------------------------------

function isDirectExecution() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    const outcome = await runSyncCli(process.argv.slice(2));
    process.exitCode = Number.isInteger(outcome?.exitCode) ? outcome.exitCode : EXIT_RUNTIME;
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`sync-dialogue-library: unexpected failure: ${message}\n`);
    process.exitCode = EXIT_RUNTIME;
  }
}
