/**
 * `usage-probe.mjs` — AGY CLI binary resolution and quota snapshot
 * normalisation (P1-C).
 *
 * The probe never throws: a missing binary yields the frozen
 * `{ available: false, provider: 'agy', binPath: '', version: '',
 *    reason: 'AGY_BINARY_NOT_FOUND' }` shape so the caller can degrade to the
 * Codex-only subscription without an uncaught exception.
 *
 * Zero external dependencies; Node.js >= 22 built-in ESM only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { sanitizePeerSpawnEnv } from '../../core/security-policy.mjs';

const EXECUTABLE_NAMES = Object.freeze(['agy.exe', 'agy']);
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/**
 * @param {Record<string, string|undefined>} env
 * @param {string} key
 * @returns {string|undefined}
 */
function readEnv(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key)) {
    const direct = env[key];
    if (direct !== undefined && direct !== null) return direct;
  }
  const wanted = key.toLowerCase();
  for (const candidateKey of Object.keys(env)) {
    if (candidateKey.toLowerCase() !== wanted) continue;
    const value = env[candidateKey];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * @param {string} value
 * @returns {string}
 */
function stripWrappingQuotes(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return value;
}

/**
 * @param {string} candidate
 * @returns {boolean}
 */
function isFile(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return false;
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Runtime-derived default install locations (never hardcoded user paths).
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string[]}
 */
function defaultAgyCandidates(env = process.env) {
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = readEnv(env, 'LOCALAPPDATA');
    if (localAppData) candidates.push(path.join(String(localAppData), 'agy', 'bin', 'agy.exe'));
    const home = os.homedir();
    if (home) candidates.push(path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  } else {
    const home = os.homedir();
    if (home) candidates.push(path.join(home, '.local', 'bin', 'agy'));
  }
  return candidates;
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {string|null}
 */
function resolveFromPath(env) {
  const rawPath = readEnv(env, 'PATH');
  if (rawPath === undefined || rawPath === null) return null;
  for (const entry of String(rawPath).split(path.delimiter)) {
    const directory = stripWrappingQuotes(entry.trim());
    if (directory === '') continue;
    for (const name of EXECUTABLE_NAMES) {
      const candidate = path.join(directory, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve the AGY CLI binary without throwing.
 *
 * @param {{ binPath?: string, env?: Record<string,string|undefined> }} [options]
 * @returns {{
 *   ok: boolean,
 *   binaryPath: string,
 *   source: 'explicit'|'env'|'path'|'default'|'missing',
 *   error?: string,
 * }}
 */
export function resolveAgyBinary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;

  const explicit = typeof opts.binPath === 'string' ? stripWrappingQuotes(opts.binPath.trim()) : '';
  if (explicit !== '') {
    if (isFile(explicit)) return { ok: true, binaryPath: explicit, source: 'explicit' };
    return {
      ok: false,
      binaryPath: '',
      source: 'missing',
      error: `agy binary not found at the injected binPath: ${explicit}`,
    };
  }

  const configured = readEnv(env, 'AGY_BIN');
  if (configured !== undefined) {
    const candidate = stripWrappingQuotes(String(configured).trim());
    if (candidate !== '' && isFile(candidate)) {
      return { ok: true, binaryPath: candidate, source: 'env' };
    }
  }

  const fromPath = resolveFromPath(env);
  if (fromPath !== null) return { ok: true, binaryPath: fromPath, source: 'path' };

  for (const candidate of defaultAgyCandidates(env)) {
    if (isFile(candidate)) return { ok: true, binaryPath: candidate, source: 'default' };
  }

  return { ok: false, binaryPath: '', source: 'missing', error: 'agy binary not found (AGY_BIN, PATH, defaults)' };
}

/**
 * @param {unknown} raw
 * @param {{ binPath?: string }} options
 * @returns {{ available: boolean, provider: 'agy', binPath: string, version: string, reason?: string }}
 */
function normalizeProbeResult(raw, options = {}) {
  const fallbackBin = typeof options.binPath === 'string' ? options.binPath : '';

  if (raw === true || raw === false) {
    return raw
      ? { available: true, provider: 'agy', binPath: fallbackBin, version: '' }
      : { available: false, provider: 'agy', binPath: '', version: '', reason: 'AGY_BINARY_NOT_FOUND' };
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') {
      return { available: false, provider: 'agy', binPath: '', version: '', reason: 'AGY_BINARY_NOT_FOUND' };
    }
    return { available: true, provider: 'agy', binPath: text, version: '' };
  }
  if (raw && typeof raw === 'object') {
    const available = raw.available === true || raw.ok === true;
    const binPath = String(raw.binPath || raw.binaryPath || raw.binary || fallbackBin || '').trim();
    if (available) {
      return { available: true, provider: 'agy', binPath, version: String(raw.version || '').trim() };
    }
    return {
      available: false,
      provider: 'agy',
      binPath: '',
      version: '',
      reason: String(raw.reason || raw.error || 'AGY_BINARY_NOT_FOUND'),
    };
  }
  return { available: false, provider: 'agy', binPath: '', version: '', reason: 'AGY_PROBE_FAILED' };
}

/**
 * @param {string} text
 * @returns {string}
 */
function extractVersion(text) {
  const trimmed = String(text || '').trim();
  if (trimmed === '') return '';
  const match = /(\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?)/.exec(trimmed);
  return match ? match[1] : trimmed.split(/\r?\n/)[0].slice(0, 80);
}

/**
 * Probe the AGY CLI. Missing binaries degrade gracefully; the return shape is
 * stable for both sync and async `probeFn` mocks.
 *
 * @param {{
 *   binPath?: string,
 *   probeFn?: Function,
 *   versionFn?: Function,
 *   env?: Record<string,string|undefined>,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<object>|object}
 */
export function probeAgyCli(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  if (typeof opts.probeFn === 'function') {
    let raw;
    try {
      raw = opts.probeFn({ binPath: opts.binPath || '', provider: 'agy' });
    } catch (error) {
      return {
        available: false,
        provider: /** @type {'agy'} */ ('agy'),
        binPath: '',
        version: '',
        reason: `AGY_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
      };
    }
    if (raw && typeof raw.then === 'function') {
      return Promise.resolve(raw).then(
        (value) => normalizeProbeResult(value, opts),
        (error) => ({
          available: false,
          provider: 'agy',
          binPath: '',
          version: '',
          reason: `AGY_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
        }),
      );
    }
    return normalizeProbeResult(raw, opts);
  }

  let resolution;
  try {
    resolution = resolveAgyBinary({ binPath: opts.binPath, env: opts.env });
  } catch (error) {
    return {
      available: false,
      provider: /** @type {'agy'} */ ('agy'),
      binPath: '',
      version: '',
      reason: `AGY_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
    };
  }

  if (!resolution || resolution.ok !== true || !resolution.binaryPath) {
    return { available: false, provider: /** @type {'agy'} */ ('agy'), binPath: '', version: '', reason: 'AGY_BINARY_NOT_FOUND' };
  }

  let version = '';
  try {
    const versionFn =
      typeof opts.versionFn === 'function'
        ? opts.versionFn
        : (binPath) =>
            execFileSync(binPath, ['--version'], {
              encoding: 'utf8',
              timeout: Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : DEFAULT_PROBE_TIMEOUT_MS,
              windowsHide: true,
              env: sanitizePeerSpawnEnv(process.env),
            });
    version = extractVersion(String(versionFn(resolution.binaryPath) ?? ''));
  } catch {
    version = '';
  }

  return { available: true, provider: /** @type {'agy'} */ ('agy'), binPath: resolution.binaryPath, version };
}

/**
 * @param {string} label
 * @returns {string}
 */
function familyKey(label) {
  const text = String(label || '').trim().toLowerCase();
  if (/gemini/.test(text)) return 'gemini';
  if (/claude|gpt/.test(text)) return 'claude';
  if (/argon/.test(text)) return 'argon';
  return text.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other';
}

/**
 * @param {string} metric
 * @returns {'fiveHour'|'weekly'|'argon'|null}
 */
function bucketKey(metric) {
  const text = String(metric || '').toLowerCase();
  if (/five\s*hour|5\s*hour|5h/.test(text)) return 'fiveHour';
  if (/weekly|7\s*day|7d/.test(text)) return 'weekly';
  if (/argon/.test(text)) return 'argon';
  return null;
}

/**
 * @param {string} value
 * @returns {number|null}
 */
function parsePercent(value) {
  const text = String(value || '').trim();
  if (text === '' || /^disabled$/i.test(text)) return null;
  const match = /^(\d+(?:\.\d+)?)\s*%$/.exec(text);
  if (!match) return null;
  const numeric = Number(match[1]);
  return Number.isFinite(numeric) ? Math.max(0, Math.min(100, numeric)) : null;
}

/**
 * Parse the TSV emitted by `agy -p /usage --output-format text` (and tolerate
 * an already-structured snapshot).
 *
 * @param {string} rawText
 * @returns {{
 *   ok: boolean,
 *   buckets: Record<string, object>,
 *   families: Record<string, Record<string, object>>,
 *   lowestRemainingPct: number|null,
 *   rawSummary: string,
 *   error?: string,
 * }}
 */
export function parseAgyUsageOutput(rawText) {
  const raw = String(rawText ?? '');
  const families = {};
  const buckets = {};
  let numericCount = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const fields = trimmed.split('\t').map((field) => field.trim());
    if (fields.length < 3) continue;

    const family = familyKey(fields[0]);
    const bucket = bucketKey(fields[1]);
    if (!bucket) continue;

    const percent = parsePercent(fields[2]);
    const entry = {
      remainingPct: percent,
      resetText: fields[3] || '',
      ...(percent === null ? { disabled: true } : {}),
    };
    if (!families[family]) families[family] = {};
    families[family][bucket] = entry;
    if (percent !== null) numericCount += 1;
    if (!buckets[bucket] || family === 'gemini') buckets[bucket] = entry;
  }

  const gemini = families.gemini;
  const pool = gemini ? [gemini] : Object.values(families);
  const values = [];
  for (const family of pool) {
    for (const entry of Object.values(family)) {
      if (entry && typeof entry.remainingPct === 'number') values.push(entry.remainingPct);
    }
  }
  const lowestRemainingPct = values.length > 0 ? Math.min(...values) : null;

  if (numericCount === 0) {
    return {
      ok: false,
      buckets,
      families,
      lowestRemainingPct: null,
      rawSummary: raw.trim().slice(0, 500),
      error: raw.trim() === '' ? 'empty usage output' : 'no quota buckets recognized',
    };
  }

  return {
    ok: true,
    buckets,
    families,
    lowestRemainingPct,
    rawSummary: raw.trim().slice(0, 500),
  };
}

/**
 * Normalise an AGY quota snapshot (object or TSV text) without ever throwing.
 *
 * @param {unknown} raw
 * @returns {{
 *   provider: 'agy',
 *   ok: boolean,
 *   buckets: Record<string, object>,
 *   families: Record<string, Record<string, object>>,
 *   lowestRemainingPct: number|null,
 *   fiveHourRemainingPct: number|null,
 *   weeklyRemainingPct: number|null,
 *   capturedAt: string,
 *   rawSummary: string,
 *   error?: string,
 * }}
 */
export function normalizeAgyQuotaSnapshot(raw) {
  let parsed;
  try {
    if (typeof raw === 'string') {
      parsed = parseAgyUsageOutput(raw);
    } else if (raw && typeof raw === 'object') {
      const record = /** @type {Record<string, any>} */ (raw);
      const buckets = record.buckets && typeof record.buckets === 'object' ? record.buckets : {};
      const families = record.families && typeof record.families === 'object' ? record.families : {};
      const numeric = Object.values(buckets)
        .map((entry) => (entry && typeof entry === 'object' ? Number(entry.remainingPct) : Number.NaN))
        .filter((value) => Number.isFinite(value));
      const lowest = Number.isFinite(Number(record.lowestRemainingPct))
        ? Number(record.lowestRemainingPct)
        : numeric.length > 0
          ? Math.min(...numeric)
          : null;
      parsed = {
        ok: record.ok !== false,
        buckets,
        families,
        lowestRemainingPct: lowest,
        rawSummary: String(record.rawSummary || '').slice(0, 500),
        ...(record.error ? { error: String(record.error) } : {}),
      };
    } else {
      parsed = {
        ok: false,
        buckets: {},
        families: {},
        lowestRemainingPct: null,
        rawSummary: '',
        error: 'empty quota snapshot',
      };
    }
  } catch (error) {
    parsed = {
      ok: false,
      buckets: {},
      families: {},
      lowestRemainingPct: null,
      rawSummary: '',
      error: error && error.message ? String(error.message) : 'invalid quota snapshot',
    };
  }

  const fiveHour = parsed.buckets.fiveHour;
  const weekly = parsed.buckets.weekly;
  return {
    provider: 'agy',
    ok: parsed.ok,
    buckets: parsed.buckets,
    families: parsed.families,
    lowestRemainingPct: parsed.lowestRemainingPct,
    fiveHourRemainingPct:
      fiveHour && Number.isFinite(Number(fiveHour.remainingPct)) ? Number(fiveHour.remainingPct) : null,
    weeklyRemainingPct: weekly && Number.isFinite(Number(weekly.remainingPct)) ? Number(weekly.remainingPct) : null,
    capturedAt: new Date().toISOString(),
    rawSummary: parsed.rawSummary,
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}
