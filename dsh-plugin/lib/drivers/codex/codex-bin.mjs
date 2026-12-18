/**
 * `codex-bin.mjs` — Codex CLI binary resolution and availability probe (P1-C).
 *
 * Zero external dependencies. Resolution order (frozen):
 *   1. an explicit `options.binPath` (unit-test injection)
 *   2. `env.CODEX_BIN`
 *   3. `codex.exe` / `codex` on `env.PATH`
 *   4. `OpenAI.Codex_*` packages under the WindowsApps directory derived from
 *      `ProgramFiles` / `ProgramW6432` at runtime (never a compiled-in path),
 *      including a one-shot PowerShell `Get-AppxPackage` fallback when the
 *      directory listing itself is denied.
 *
 * `probeCodexCli()` must never let a missing binary escape as an uncaught
 * exception: every failure path returns a structured `{ available: false }`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { sanitizePeerSpawnEnv } from '../../core/security-policy.mjs';

const CODEX_PACKAGE_PREFIX = 'OpenAI.Codex_';
const EXECUTABLE_NAMES = Object.freeze(['codex.exe', 'codex']);

/** Relative locations of the CLI inside an AppX package directory. */
const PACKAGE_RELATIVE_CANDIDATES = Object.freeze([
  'app/resources/codex.exe',
  'app/resources/codex',
  'resources/codex.exe',
  'codex.exe',
]);

const POWERSHELL_PROBE_COMMAND =
  '(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation';

/** In-memory cache; only used for the ambient (no custom inputs) lookup. */
let cachedResolution = null;
/** Timestamp (ms) when `cachedResolution` was recorded. */
let cachedResolutionAt = 0;
/** Short TTL for negative resolution results so transient startup/update glitches self-heal. */
const NEGATIVE_CACHE_TTL_MS = 15_000;
/** Last failed PowerShell fallback timestamp (ms); cooled down instead of latching forever. */
let powerShellFallbackFailedAt = 0;

/**
 * Extract a numeric version tuple from an arbitrary folder / version string.
 *
 * @param {unknown} text
 * @returns {number[]}
 */
export function parseSemverTuple(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text.replace(/[_,+\-\s]+/g, '.');
  const candidates = normalized.match(/\d+(?:\.\d+)*/g);
  if (!candidates || candidates.length === 0) return [];

  let best = candidates[0];
  let bestSegments = best.split('.').length;
  for (const candidate of candidates) {
    const segments = candidate.split('.').length;
    if (segments > bestSegments) {
      best = candidate;
      bestSegments = segments;
    }
  }

  const tuple = [];
  for (const segment of best.split('.')) {
    const value = Number.parseInt(segment, 10);
    if (!Number.isFinite(value)) continue;
    tuple.push(value);
  }
  return tuple;
}

/**
 * Derive the WindowsApps directory from the runtime environment so the package
 * never carries a machine-specific path literal.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {string}
 */
function defaultWindowsAppsRoot(env) {
  const base = readEnv(env, 'ProgramW6432') || readEnv(env, 'ProgramFiles') || '';
  const text = stripWrappingQuotes(String(base).trim());
  return text === '' ? '' : path.join(text, 'WindowsApps');
}

/**
 * Resolve the Codex CLI binary.
 *
 * @param {{ env?: Record<string, string|undefined>, windowsAppsRoot?: string, binPath?: string, skipCache?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   binaryPath: string,
 *   source: 'explicit'|'env'|'path'|'windowsApps'|'missing',
 *   versionDir?: string,
 *   error?: string,
 * }}
 */
export function resolveCodexBinary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  const explicit = typeof opts.binPath === 'string' ? stripWrappingQuotes(opts.binPath.trim()) : '';
  if (explicit !== '') {
    if (isFile(explicit)) return { ok: true, binaryPath: explicit, source: 'explicit' };
    return {
      ok: false,
      binaryPath: '',
      source: 'missing',
      error: `codex binary not found at the injected binPath: ${explicit}`,
    };
  }

  const hasCustomEnv = Object.prototype.hasOwnProperty.call(opts, 'env') && opts.env !== undefined && opts.env !== null;
  const hasCustomRoot = typeof opts.windowsAppsRoot === 'string' && opts.windowsAppsRoot.trim() !== '';
  const useCache = opts.skipCache !== true && !hasCustomEnv && !hasCustomRoot;

  if (useCache && cachedResolution) {
    if (cachedResolution.ok === true) {
      if (isFile(cachedResolution.binaryPath)) return { ...cachedResolution };
      cachedResolution = null;
      cachedResolutionAt = 0;
    } else if (Date.now() - cachedResolutionAt < NEGATIVE_CACHE_TTL_MS) {
      return { ...cachedResolution };
    } else {
      cachedResolution = null;
      cachedResolutionAt = 0;
    }
  }

  const env = hasCustomEnv ? opts.env : process.env;
  const windowsAppsRoot = hasCustomRoot ? path.resolve(String(opts.windowsAppsRoot).trim()) : defaultWindowsAppsRoot(env);
  const resolution = resolveUncached(env, windowsAppsRoot, { skipCache: opts.skipCache === true });

  if (useCache) {
    cachedResolution = { ...resolution };
    cachedResolutionAt = Date.now();
  }
  return { ...resolution };
}

/** Drop the memoized resolution so the next ambient lookup re-scans. */
export function clearCodexBinaryCache() {
  cachedResolution = null;
  cachedResolutionAt = 0;
  powerShellFallbackFailedAt = 0;
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {string} windowsAppsRoot
 * @param {{ skipCache?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   binaryPath: string,
 *   source: 'env'|'path'|'windowsApps'|'missing',
 *   versionDir?: string,
 *   error?: string,
 * }}
 */
function resolveUncached(env, windowsAppsRoot, options = {}) {
  const configured = readEnv(env, 'CODEX_BIN');
  if (configured !== undefined) {
    const candidate = stripWrappingQuotes(String(configured).trim());
    if (candidate !== '' && isFile(candidate)) {
      return { ok: true, binaryPath: candidate, source: 'env' };
    }
  }

  const fromPath = resolveFromPath(env);
  if (fromPath !== null) return { ok: true, binaryPath: fromPath, source: 'path' };

  if (process.platform === 'win32' && windowsAppsRoot !== '') {
    const apps = resolveFromWindowsApps(windowsAppsRoot, env, options);
    if (apps.resolution) return apps.resolution;
    return {
      ok: false,
      binaryPath: '',
      source: 'missing',
      error: apps.error || `codex binary not found (CODEX_BIN, PATH, ${windowsAppsRoot})`,
    };
  }

  return {
    ok: false,
    binaryPath: '',
    source: 'missing',
    error: 'codex binary not found (CODEX_BIN, PATH)',
  };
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
 * @param {string} windowsAppsRoot
 * @returns {{
 *   resolution: null|{ ok: true, binaryPath: string, source: 'windowsApps', versionDir: string },
 *   error: string|null,
 * }}
 */
function resolveFromWindowsApps(windowsAppsRoot, env = process.env, options = {}) {
  const packages = [];
  try {
    for (const dirent of fs.readdirSync(windowsAppsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      if (!dirent.name.toLowerCase().startsWith(CODEX_PACKAGE_PREFIX.toLowerCase())) continue;
      packages.push({
        name: dirent.name,
        version: parseSemverTuple(dirent.name.slice(CODEX_PACKAGE_PREFIX.length)),
      });
    }
  } catch (error) {
    const code = error && error.code ? String(error.code) : 'UNKNOWN';
    if (code === 'EACCES' || code === 'EPERM') {
      const fromConfig = resolveFromCodexConfig(env);
      if (fromConfig) return { resolution: fromConfig, error: null };
      return resolveViaPowerShell(options);
    }
    return { resolution: null, error: `windowsApps listing failed (${code}) at ${windowsAppsRoot}` };
  }

  packages.sort((left, right) => compareTuplesDescending(left.version, right.version));
  for (const entry of packages) {
    const versionDir = path.join(windowsAppsRoot, entry.name);
    for (const relative of PACKAGE_RELATIVE_CANDIDATES) {
      const candidate = path.join(versionDir, relative);
      if (!isFile(candidate)) continue;
      return { resolution: { ok: true, binaryPath: candidate, source: 'windowsApps', versionDir }, error: null };
    }
  }

  return {
    resolution: null,
    error: `no ${CODEX_PACKAGE_PREFIX}* package providing app/resources/codex.exe under ${windowsAppsRoot}`,
  };
}

/**
 * Zero-subprocess fallback: read `CODEX_CLI_PATH` from `$CODEX_HOME/config.toml`
 * (or `%USERPROFILE%/.codex/config.toml`) when WindowsApps listing is denied.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {null|{ ok: true, binaryPath: string, source: 'windowsApps', versionDir: string }}
 */
function resolveFromCodexConfig(env) {
  const explicitHome = readEnv(env, 'CODEX_HOME');
  const userProfile = readEnv(env, 'USERPROFILE') || readEnv(env, 'HOME');
  const codexHome =
    explicitHome && String(explicitHome).trim() !== ''
      ? stripWrappingQuotes(String(explicitHome).trim())
      : userProfile && String(userProfile).trim() !== ''
        ? path.join(stripWrappingQuotes(String(userProfile).trim()), '.codex')
        : '';
  if (codexHome === '') return null;
  const configPath = path.join(codexHome, 'config.toml');
  let content = '';
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  const match = /^\s*CODEX_CLI_PATH\s*=\s*(['"])(.+?)\1/m.exec(content);
  if (!match) return null;
  const rawPath = match[1] === '"' ? match[2].replace(/\\\\/g, '\\') : match[2];
  const candidate = rawPath.trim();
  if (candidate === '' || !isFile(candidate)) return null;
  const versionDir = path.dirname(path.dirname(path.dirname(candidate)));
  return { ok: true, binaryPath: candidate, source: 'windowsApps', versionDir };
}

/**
 * Cooled-down fallback for a denied WindowsApps listing.
 *
 * @param {{ skipCache?: boolean }} [options]
 * @returns {{
 *   resolution: null|{ ok: true, binaryPath: string, source: 'windowsApps', versionDir: string },
 *   error: string|null,
 * }}
 */
function resolveViaPowerShell(options = {}) {
  if (
    options.skipCache !== true &&
    powerShellFallbackFailedAt > 0 &&
    Date.now() - powerShellFallbackFailedAt < NEGATIVE_CACHE_TTL_MS
  ) {
    return { resolution: null, error: 'windowsApps listing denied (EACCES); PowerShell probe in cooldown' };
  }

  let stdout = '';
  try {
    stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_PROBE_COMMAND], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    });
  } catch (error) {
    powerShellFallbackFailedAt = Date.now();
    const reason = error && error.message ? error.message : String(error);
    return { resolution: null, error: `windowsApps denied (EACCES) and PowerShell probe failed: ${reason}` };
  }

  const installLocation = stripWrappingQuotes(String(stdout || '').trim());
  if (installLocation === '') {
    powerShellFallbackFailedAt = Date.now();
    return { resolution: null, error: 'windowsApps denied (EACCES) and PowerShell probe returned no InstallLocation' };
  }

  for (const relative of PACKAGE_RELATIVE_CANDIDATES) {
    const candidate = path.join(installLocation, relative);
    if (!isFile(candidate)) continue;
    powerShellFallbackFailedAt = 0;
    return { resolution: { ok: true, binaryPath: candidate, source: 'windowsApps', versionDir: installLocation }, error: null };
  }

  powerShellFallbackFailedAt = Date.now();
  return {
    resolution: null,
    error: `PowerShell probe InstallLocation lacks app/resources/codex.exe: ${installLocation}`,
  };
}

/**
 * Normalise whatever a caller-injected `probeFn` returned.
 *
 * @param {unknown} raw
 * @param {{ binPath?: string }} options
 * @returns {{ available: boolean, provider: 'codex', binPath: string, version: string, reason?: string }}
 */
function normalizeProbeResult(raw, options = {}) {
  const fallbackBin = typeof options.binPath === 'string' ? options.binPath : '';

  if (raw === true || raw === false) {
    return raw
      ? { available: true, provider: 'codex', binPath: fallbackBin, version: '' }
      : { available: false, provider: 'codex', binPath: '', version: '', reason: 'CODEX_BINARY_NOT_FOUND' };
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') {
      return { available: false, provider: 'codex', binPath: '', version: '', reason: 'CODEX_BINARY_NOT_FOUND' };
    }
    return { available: true, provider: 'codex', binPath: text, version: '' };
  }
  if (raw && typeof raw === 'object') {
    const available = raw.available === true || raw.ok === true;
    const binPath = String(raw.binPath || raw.binaryPath || raw.binary || fallbackBin || '').trim();
    const version = String(raw.version || '').trim();
    const reason = raw.reason || raw.error || '';
    if (available) {
      return { available: true, provider: 'codex', binPath, version };
    }
    return {
      available: false,
      provider: 'codex',
      binPath: '',
      version: '',
      reason: String(reason || 'CODEX_BINARY_NOT_FOUND'),
    };
  }

  return { available: false, provider: 'codex', binPath: '', version: '', reason: 'CODEX_PROBE_FAILED' };
}

/**
 * Extract a display version from `codex --version` output.
 *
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
 * Probe the Codex CLI without ever throwing.
 *
 * The function is synchronous for the ambient/injected-`binPath` case. When an
 * injected `probeFn` returns a promise (async unit-test mock), that promise is
 * returned instead; callers in this package always `await` the probe.
 *
 * @param {{
 *   binPath?: string,
 *   probeFn?: Function,
 *   versionFn?: Function,
 *   env?: Record<string, string|undefined>,
 *   windowsAppsRoot?: string,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<{available: boolean, provider: 'codex', binPath: string, version: string, reason?: string}>
 *   | {available: boolean, provider: 'codex', binPath: string, version: string, reason?: string}}
 */
export function probeCodexCli(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  if (typeof opts.probeFn === 'function') {
    let raw;
    try {
      raw = opts.probeFn({ binPath: opts.binPath || '', provider: 'codex' });
    } catch (error) {
      return {
        available: false,
        provider: 'codex',
        binPath: '',
        version: '',
        reason: `CODEX_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
      };
    }
    if (raw && typeof raw.then === 'function') {
      return Promise.resolve(raw).then(
        (value) => normalizeProbeResult(value, opts),
        (error) => ({
          available: false,
          provider: 'codex',
          binPath: '',
          version: '',
          reason: `CODEX_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
        }),
      );
    }
    return normalizeProbeResult(raw, opts);
  }

  let resolution;
  try {
    resolution = resolveCodexBinary({
      env: opts.env,
      windowsAppsRoot: opts.windowsAppsRoot,
      binPath: opts.binPath,
      skipCache: opts.skipCache === true,
    });
  } catch (error) {
    return {
      available: false,
      provider: 'codex',
      binPath: '',
      version: '',
      reason: `CODEX_PROBE_FAILED: ${error && error.message ? error.message : String(error)}`,
    };
  }

  if (!resolution || resolution.ok !== true || !resolution.binaryPath) {
    return { available: false, provider: 'codex', binPath: '', version: '', reason: 'CODEX_BINARY_NOT_FOUND' };
  }

  let version = '';
  try {
    const versionFn =
      typeof opts.versionFn === 'function'
        ? opts.versionFn
        : (binPath) =>
            execFileSync(binPath, ['--version'], {
              encoding: 'utf8',
              timeout: Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 10_000,
              windowsHide: true,
              env: sanitizePeerSpawnEnv(process.env),
            });
    const rawVersion = versionFn(resolution.binaryPath);
    version = extractVersion(String(rawVersion === undefined || rawVersion === null ? '' : rawVersion));
  } catch {
    // A binary that exists but fails `--version` is still usable; keep version ''.
    version = '';
  }

  return { available: true, provider: 'codex', binPath: resolution.binaryPath, version };
}

/**
 * @param {number[]} left
 * @param {number[]} right
 * @returns {number}
 */
function compareTuplesDescending(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftValue = left[index] === undefined ? 0 : left[index];
    const rightValue = right[index] === undefined ? 0 : right[index];
    if (leftValue !== rightValue) return rightValue - leftValue;
  }
  return 0;
}

/**
 * Case-insensitive environment lookup.
 *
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
