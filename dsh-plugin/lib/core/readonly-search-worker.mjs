/**
 * readonly-search-worker.mjs -- isolated worker_threads scan engine for
 * `readonlySearch` (readonly-io.mjs).
 *
 * Directory walking, file reads and regex/text matching all run here, off the
 * bridge's main event loop, so a slow regex or a large workspace scan can
 * never block HTTP handling on the main thread. The main thread validates
 * inputs / path boundaries / UNSAFE_REGEX and enforces a hard timeout with
 * `worker.terminate()`; this worker still honours the soft `maxScanBytes`,
 * `maxFiles` and `maxDurationMs` budgets and returns the exact same result
 * shape as the legacy inline scan.
 *
 * Zero external dependencies; Node.js >= 22 built-ins only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';

import {
  READONLY_MAX_SCAN_BYTES,
  READONLY_MAX_SEARCH_DURATION_MS,
  READONLY_MAX_SEARCH_FILES,
  READONLY_MAX_SEARCH_FILE_BYTES,
  READONLY_MAX_SEARCH_MATCHES,
  isReadonlySensitivePath,
} from './readonly-io.mjs';

const SEARCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.tmp',
  '.next',
  '.cache',
  'coverage',
  '.turbo',
  'target',
  'vendor',
]);

const MAX_WALK_DEPTH = 32;
const SOFT_DEADLINE_CHECK_LINES = 2048;

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {string} p */
function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** @param {string} p */
function realpathOrEmpty(p) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return '';
  }
}

/** @param {string} target @param {string} root */
function isWithin(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** @param {{resolved:string, real:string}[]} roots @param {string} real */
function isReallyInsideRoots(roots, real) {
  return roots.some((root) => isWithin(real, root.real));
}

/** @param {string} text */
function splitLines(text) {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function nowMs() {
  return performance.now();
}

/** @param {unknown} raw @param {number} fallback */
function positiveLimit(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/** @param {unknown} limits */
function createBudget(limits) {
  const raw = limits && typeof limits === 'object' ? limits : {};
  const duration = Number(raw.maxDurationMs);
  const maxDurationMs =
    Number.isFinite(duration) && duration >= 0
      ? Math.floor(duration)
      : READONLY_MAX_SEARCH_DURATION_MS;
  return {
    maxBytes: positiveLimit(raw.maxBytes, READONLY_MAX_SCAN_BYTES),
    maxFiles: positiveLimit(raw.maxFiles, READONLY_MAX_SEARCH_FILES),
    maxDurationMs,
    bytesScanned: 0,
    filesScanned: 0,
    startedAt: nowMs(),
    exhaustedReason: '',
  };
}

function markExhausted(budget, reason) {
  if (!budget.exhaustedReason) budget.exhaustedReason = reason;
  return budget.exhaustedReason;
}

function timeBudgetExhausted(budget) {
  if (budget.exhaustedReason === 'MAX_DURATION_MS') return true;
  if (nowMs() - budget.startedAt >= budget.maxDurationMs) {
    markExhausted(budget, 'MAX_DURATION_MS');
    return true;
  }
  return false;
}

function budgetExhaustedReason(budget) {
  if (budget.exhaustedReason) return budget.exhaustedReason;
  if (budget.filesScanned >= budget.maxFiles) return markExhausted(budget, 'MAX_FILES');
  if (budget.bytesScanned >= budget.maxBytes) return markExhausted(budget, 'MAX_SCAN_BYTES');
  if (nowMs() - budget.startedAt >= budget.maxDurationMs) return markExhausted(budget, 'MAX_DURATION_MS');
  return '';
}

/**
 * Collect candidate files under a validated start path, stopping at the
 * file/time budget. Runs synchronously inside the worker thread only.
 *
 * @param {string} startReal
 * @param {string} cwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string | undefined} home
 * @param {number} limit
 * @param {object} budget
 */
function collectSearchFiles(startReal, cwd, roots, home, limit, budget) {
  const files = [];
  let limitReached = false;
  let truncatedReason = '';
  if (budget.exhaustedReason) {
    return { files, limitReached: true, truncatedReason: budget.exhaustedReason };
  }
  const stat = safeStat(startReal);
  if (!stat) return { files, limitReached, truncatedReason };
  const toRel = (real) => {
    const rel = path.relative(cwd, real);
    return (rel === '' ? path.basename(real) : rel).replace(/\\/g, '/');
  };
  if (stat.isFile()) {
    files.push({ real: startReal, rel: toRel(startReal) });
    return { files, limitReached, truncatedReason };
  }
  if (!stat.isDirectory()) return { files, limitReached, truncatedReason };

  const walk = (dir, depth) => {
    if (limitReached || depth > MAX_WALK_DEPTH) return;
    if (timeBudgetExhausted(budget)) {
      limitReached = true;
      truncatedReason = budget.exhaustedReason || 'MAX_DURATION_MS';
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      if (limitReached) return;
      if (timeBudgetExhausted(budget)) {
        limitReached = true;
        truncatedReason = budget.exhaustedReason || 'MAX_DURATION_MS';
        return;
      }
      const name = asText(entry.name);
      if (name === '' || entry.isSymbolicLink()) continue;
      const full = path.join(dir, name);
      if (isReadonlySensitivePath(full, home)) continue;
      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(name.toLowerCase())) continue;
        const realDir = realpathOrEmpty(full);
        if (realDir === '' || !isReallyInsideRoots(roots, realDir)) continue;
        walk(realDir, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= limit) {
        limitReached = true;
        truncatedReason = 'MAX_FILES';
        return;
      }
      const realFile = realpathOrEmpty(full);
      if (realFile === '' || !isReallyInsideRoots(roots, realFile)) continue;
      files.push({ real: realFile, rel: toRel(realFile) });
    }
  };
  walk(startReal, 0);
  return { files, limitReached, truncatedReason };
}

/**
 * Execute one already-validated readonly search job and return the same
 * result object the legacy in-process scan produced.
 *
 * @param {object} job
 */
export function runReadonlySearchJob(job) {
  const data = job && typeof job === 'object' ? job : {};
  const cwd = asText(data.cwd);
  const roots = (Array.isArray(data.roots) ? data.roots : [])
    .filter((root) => root && typeof root === 'object' && typeof root.real === 'string' && root.real !== '')
    .map((root) => ({ resolved: asText(root.resolved) || root.real, real: root.real }));
  const home = typeof data.home === 'string' ? data.home : undefined;
  const compiled = (Array.isArray(data.queries) ? data.queries : []).map((raw) => {
    const query = raw && typeof raw === 'object' ? raw : {};
    const globSource = asText(query.globSource);
    const maxHits = Number(query.maxHits);
    return {
      pattern: asText(query.pattern),
      isRegex: query.isRegex === true,
      matcher: new RegExp(asText(query.matcherSource), asText(query.matcherFlags)),
      startReal: asText(query.startReal),
      startKey: asText(query.startKey),
      globMatcher: globSource !== '' ? new RegExp(globSource, asText(query.globFlags)) : null,
      globHasSlash: query.globHasSlash === true,
      maxHits: Number.isFinite(maxHits) && maxHits > 0 ? Math.floor(maxHits) : 20,
    };
  });

  const scanBudget = createBudget(data.limits);
  const collectionLimit = Math.min(READONLY_MAX_SEARCH_FILES, scanBudget.maxFiles);
  const fileCache = new Map();
  const queries = [];
  let totalMatches = 0;
  let scanTruncated = false;
  let scanTruncatedReason = '';
  const noteScanTruncation = (reason) => {
    scanTruncated = true;
    if (!scanTruncatedReason) scanTruncatedReason = reason || 'MAX_FILES';
  };

  for (const query of compiled) {
    if (!fileCache.has(query.startKey)) {
      if (scanBudget.exhaustedReason) {
        fileCache.set(query.startKey, {
          files: [],
          limitReached: true,
          truncatedReason: scanBudget.exhaustedReason,
        });
      } else {
        fileCache.set(
          query.startKey,
          collectSearchFiles(query.startReal, cwd, roots, home, collectionLimit, scanBudget),
        );
      }
    }
    const collected = fileCache.get(query.startKey);
    if (collected.limitReached) noteScanTruncation(collected.truncatedReason || 'MAX_FILES');

    const hits = [];
    let queryMatches = 0;
    let filesWithHits = 0;
    let queryTruncated = collected.limitReached;
    let queryTruncatedReason = collected.limitReached ? collected.truncatedReason || 'MAX_FILES' : '';
    let stoppedByBudget = false;

    for (const file of collected.files) {
      if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) {
        queryTruncated = true;
        if (!queryTruncatedReason) queryTruncatedReason = 'MAX_MATCHES';
        break;
      }
      const exhausted = budgetExhaustedReason(scanBudget);
      if (exhausted) {
        noteScanTruncation(exhausted);
        queryTruncated = true;
        if (!queryTruncatedReason) queryTruncatedReason = exhausted;
        break;
      }
      if (query.globMatcher) {
        const base = file.rel.slice(file.rel.lastIndexOf('/') + 1);
        const target = query.globHasSlash ? file.rel : base;
        if (!query.globMatcher.test(target)) continue;
      }
      const stat = safeStat(file.real);
      if (!stat || !stat.isFile() || stat.size > READONLY_MAX_SEARCH_FILE_BYTES) continue;
      if (scanBudget.bytesScanned > 0 && scanBudget.bytesScanned + stat.size > scanBudget.maxBytes) {
        const reason = markExhausted(scanBudget, 'MAX_SCAN_BYTES');
        noteScanTruncation(reason);
        queryTruncated = true;
        if (!queryTruncatedReason) queryTruncatedReason = reason;
        break;
      }
      let text;
      try {
        text = fs.readFileSync(file.real, 'utf8');
      } catch {
        continue;
      }
      scanBudget.filesScanned += 1;
      const fileBytes = Buffer.byteLength(text, 'utf8');
      scanBudget.bytesScanned += fileBytes;

      if (!text.includes('\u0000')) {
        const lines = splitLines(text);
        let fileMatched = false;
        for (let index = 0; index < lines.length; index += 1) {
          if (index > 0 && index % SOFT_DEADLINE_CHECK_LINES === 0) {
            if (timeBudgetExhausted(scanBudget)) {
              const reason = scanBudget.exhaustedReason || 'MAX_DURATION_MS';
              noteScanTruncation(reason);
              queryTruncated = true;
              if (!queryTruncatedReason) queryTruncatedReason = reason;
              stoppedByBudget = true;
              break;
            }
          }
          const line = lines[index];
          if (!query.matcher.test(line)) continue;
          fileMatched = true;
          queryMatches += 1;
          if (hits.length < query.maxHits) {
            hits.push({ path: file.rel, line: index + 1, text: line.trim().slice(0, 160) });
          }
          if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) {
            queryTruncated = true;
            if (!queryTruncatedReason) queryTruncatedReason = 'MAX_MATCHES';
            break;
          }
        }
        if (fileMatched) filesWithHits += 1;
      }
      if (stoppedByBudget) break;
      if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) break;
    }

    if (queryMatches > hits.length) {
      queryTruncated = true;
      if (!queryTruncatedReason) queryTruncatedReason = 'MAX_HITS';
    }
    totalMatches += queryMatches;
    const queryResult = {
      pattern: query.pattern,
      regex: query.isRegex,
      totalMatches: queryMatches,
      filesWithHits,
      truncated: queryTruncated,
      hits,
    };
    if (queryTruncated && queryTruncatedReason) queryResult.truncatedReason = queryTruncatedReason;
    queries.push(queryResult);
  }

  if (scanBudget.exhaustedReason && !scanTruncated) noteScanTruncation(scanBudget.exhaustedReason);
  const result = {
    ok: true,
    queries,
    totalMatches,
    truncated: scanTruncated,
  };
  if (scanTruncated) result.truncatedReason = scanTruncatedReason || 'MAX_FILES';
  return result;
}

if (parentPort) {
  try {
    const result = runReadonlySearchJob(workerData);
    parentPort.postMessage({ ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      error: error && error.message ? String(error.message) : 'readonly search worker failed',
    });
  }
}
