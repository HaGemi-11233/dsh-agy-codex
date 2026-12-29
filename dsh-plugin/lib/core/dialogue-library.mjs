/**
 * dialogue-library.mjs -- archive-first dialogue library (Wave 2 / Chunk 2A).
 *
 * One object owns the whole read path of the dialogue library:
 *
 *   registry.discoverAll()  ->  exportDialogue()  ->  IndexEntry  ->  index store
 *                                                        |
 *                                        list / search / status / host summary
 *
 * Frozen outward contract (consumed by 2B Scheduler, 2C CLI and Wave 3 HTTP):
 *
 *   createDialogueLibrary({ product, archiveRoot, ... }) -> {
 *     sync(opts), list(opts), search(request), status(opts), getHostSessionsSummary(opts),
 *   }
 *
 * Design rules this module must keep:
 *
 *   1. **Incremental, never a full rebuild.** A `status: 'ok' | 'empty'` entry
 *      whose `sourceFingerprint` and `exporterVersion` still match is skipped
 *      without reading one source byte (O(1) per session).
 *   2. **Degraded is not terminal.** An entry with `status: 'degraded'` and
 *      `retryable: true` is re-attempted even when mtime/fingerprint are
 *      unchanged, so a host that gains a zstd decoder heals itself.
 *   3. **Partial scans never delete.** A disappeared source is only retired
 *      when the enumeration was `complete: true`, fully covered the provider,
 *      and no `sinceMs` / `limit` / `dryRun` narrowing was requested.
 *   4. **Authorization before metadata.** Every read surface resolves a policy
 *      context first, fails closed when nothing authorizes the caller, and
 *      only then counts, sorts or paginates.
 *   5. **No machine-local paths leave this module.** The index already drops
 *      them; every public projection below is an explicit allowlist so a future
 *      field cannot leak a path by accident.
 *   6. Writes go through `createBatchIndexCommitter()`: small deltas under a
 *      short-held lock, never a whole stale document overwrite.
 *
 * Zero npm dependencies; Node 20+.
 *
 * @module core/dialogue-library
 */

import fs from 'node:fs';

import {
  EXPORTER_VERSION,
  workspaceSummaryKey,
  exportDialogue,
  resolveArchiveRoot,
  resolveSessionPaths,
} from './dialogue-exporter.mjs';
import {
  createBatchIndexCommitter,
  indexEntryKey,
  readIndex,
} from './dialogue-index-store.mjs';
import { createDefaultProviderRegistry } from './dialogue-provider-registry.mjs';
import { searchDialogueLibrary } from './dialogue-search.mjs';
import {
  POLICY_CODES,
  filterAllowedSessions,
  normalizeWorkspacePath,
  resolveEffectiveRoots,
} from './dialogue-workspace-policy.mjs';
import { detectZstdCapability } from './zstd-decoder.mjs';
import { createL2WorkerSupervisor } from './l2-worker-supervisor.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Products that own an independent index document. */
export const LIBRARY_PRODUCTS = Object.freeze(['tri', 'dual']);

/** Default provider set per product. `dual` never contains Codex. */
export const PRODUCT_DEFAULT_PROVIDERS = Object.freeze({
  tri: Object.freeze(['dsh', 'agy', 'codex']),
  dual: Object.freeze(['dsh', 'agy']),
});

/**
 * Providers the `dual` product must never enumerate, export or index, even when
 * a caller (or an injected registry) still knows about them.
 */
export const DUAL_EXCLUDED_PROVIDERS = Object.freeze(['codex']);

/** Allowed `IndexEntry.status` values, mirroring the index store. */
export const LIBRARY_STATUSES = Object.freeze(['ok', 'empty', 'degraded', 'error']);

/** Stable machine-readable library outcomes. */
export const LIBRARY_ERROR_CODES = Object.freeze({
  OK: 'OK',
  INVALID_PRODUCT: 'INVALID_PRODUCT',
  INVALID_ARCHIVE_ROOT: 'INVALID_ARCHIVE_ROOT',
  INVALID_CURSOR: 'INVALID_CURSOR',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  PROVIDER_NOT_ENABLED: 'PROVIDER_NOT_ENABLED',
  EXPORT_FAILED: 'EXPORT_FAILED',
  ABORTED: 'ABORTED',
});

/** Default page size for `list()`. */
export const DEFAULT_PAGE_LIMIT = 20;

/** Hard ceiling for `list()` pages. */
export const MAX_PAGE_LIMIT = 100;

/** `recent` rows returned by `getHostSessionsSummary()`. */
export const HOST_SESSIONS_RECENT_LIMIT = 5;

/** Default batch trigger size for the incremental index committer. */
export const DEFAULT_BATCH_SIZE = 50;

/** Default auto-flush interval for the incremental index committer, in ms. */
export const DEFAULT_BATCH_INTERVAL_MS = 2_000;

/** Default number of sources exported in parallel. */
export const DEFAULT_CONCURRENCY = 2;

/** Cursor version prefix for `list()` pagination. */
export const LIBRARY_CURSOR_VERSION = 'lv1';

/**
 * Entry fields a public projection may expose. Everything else -- above all
 * `sourcePath` / `sourcePaths` / `dialoguePath` / `manifestPath` -- is dropped.
 */
export const PUBLIC_ENTRY_FIELDS = Object.freeze([
  'provider',
  'sessionId',
  'title',
  'workspaceRoot',
  'workspaceRoots',
  'metadataComplete',
  'turnCount',
  'firstTurnAt',
  'lastTurnAt',
  'status',
  'reasonCode',
  'retryable',
  'searchable',
  'sourceFormat',
  'indexedAt',
]);

/** `recent` row fields for `getHostSessionsSummary()`. */
export const HOST_SUMMARY_FIELDS = Object.freeze([
  'provider',
  'sessionId',
  'title',
  'workspaceRoot',
  'workspaceRoots',
  'metadataComplete',
  'turnCount',
  'lastTurnAt',
  'status',
]);

/** Path-ish keys that must never survive a projection (belt and braces). */
const FORBIDDEN_PUBLIC_FIELDS = Object.freeze([
  'sourcePath',
  'sourcePaths',
  'dialoguePath',
  'manifestPath',
  'archiveRoot',
  'absolutePath',
  'localPath',
  'filePath',
  'tmpPath',
  'tempPath',
  'backupPath',
  'indexPath',
  'lockPath',
  'lockInfo',
  'dir',
  'root',
]);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {string}
 */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function toOptions(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function asNumberOrNull(value) {
  if (value === undefined || value === null) return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Parse an optional positive integer; `null` means "not requested".
 *
 * @param {unknown} value
 * @returns {number | null}
 */
function asPositiveInt(value) {
  const number = asNumberOrNull(value);
  if (number === null || number <= 0) return null;
  return Math.max(1, Math.trunc(number));
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function errorMessage(value) {
  if (value instanceof Error) return value.message;
  return asText(value) || 'Unknown library error.';
}

/**
 * ISO timestamp from an injectable clock.
 *
 * @param {() => number} now
 * @returns {string}
 */
function isoNow(now) {
  const ms = Number(now());
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

/**
 * Stable, dependency-free fingerprint used to bind a pagination cursor to its
 * filter set (FNV-1a, 8 hex chars). Never used for security decisions.
 *
 * @param {unknown} value
 * @returns {string}
 */
function filterFingerprint(value) {
  const text = JSON.stringify(value ?? null);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Coerce a value to a valid library product.
 *
 * @param {unknown} product
 * @returns {'tri' | 'dual'}
 */
export function normalizeLibraryProduct(product) {
  const value = asText(product).trim().toLowerCase();
  const resolved = value === '' ? 'tri' : value;
  if (!LIBRARY_PRODUCTS.includes(resolved)) {
    const error = /** @type {any} */ (
      new RangeError(
        `${LIBRARY_ERROR_CODES.INVALID_PRODUCT}: ${JSON.stringify(product)}; expected one of ${LIBRARY_PRODUCTS.join(', ')}`,
      )
    );
    error.code = LIBRARY_ERROR_CODES.INVALID_PRODUCT;
    throw error;
  }
  return /** @type {'tri' | 'dual'} */ (resolved);
}

/**
 * Normalize a requested provider list for one product.
 *
 * `dual` silently drops excluded providers instead of failing: the product
 * promise is "Codex is unreachable", not "the caller must remember to trim".
 *
 * @param {unknown} value
 * @param {'tri' | 'dual'} product
 * @returns {string[]} possibly empty (callers then fall back to the defaults)
 */
export function normalizeLibraryProviders(value, product) {
  const excluded = product === 'dual' ? new Set(DUAL_EXCLUDED_PROVIDERS) : null;
  const raw = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  /** @type {string[]} */
  const out = [];
  for (const entry of raw) {
    const id = asText(entry).trim().toLowerCase();
    if (id === '') continue;
    if (excluded !== null && excluded.has(id)) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeStringFilter(value) {
  const raw = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  /** @type {string[]} */
  const out = [];
  for (const entry of raw) {
    const text = asText(entry).trim().toLowerCase();
    if (text === '' || out.includes(text)) continue;
    out.push(text);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Authorization projection
// ---------------------------------------------------------------------------

/**
 * Build the policy context for one read surface.
 *
 * Two accepted shapes:
 *
 *   1. `{ policyContext }` -- an already-resolved context (bridge/MCP glue);
 *   2. the root arguments `resolveEffectiveRoots()` understands
 *      (`scope`, `registeredRoots`, `allowRoots`, `callerRoots`,
 *      `currentWorkspace`, `allowAllEnabled`, `callerAllowAll`, `env`).
 *
 * With neither, the policy module is called with empty root lists, which
 * resolves to `denied` -- these read paths fail closed rather than falling back
 * to "everything".
 *
 * @param {Record<string, any>} source
 * @returns {{
 *   context: { denied: boolean, allowAll: boolean, code: string, effectiveRoots: string[], scope: string },
 *   summary: { scope: string, denied: boolean, allowAll: boolean, code: string, rootCount: number },
 * }}
 */
function resolvePolicy(source) {
  const opts = toOptions(source);
  const given = opts.policyContext;

  /** @type {Record<string, any>} */
  let context;
  if (given && typeof given === 'object' && !Array.isArray(given)) {
    const record = /** @type {Record<string, any>} */ (given);
    context = {
      denied: record.denied === true,
      allowAll: record.allowAll === true,
      code: asText(record.code) || (record.denied === true ? POLICY_CODES.WORKSPACE_SCOPE_DENIED : POLICY_CODES.OK),
      effectiveRoots: Array.isArray(record.effectiveRoots) ? record.effectiveRoots.slice() : [],
      scope: asText(record.scope) || 'current',
    };
  } else {
    const resolved = resolveEffectiveRoots({
      registeredRoots: opts.registeredRoots,
      allowRoots: opts.allowRoots,
      callerRoots: opts.callerRoots,
      currentWorkspace: opts.currentWorkspace,
      scope: opts.scope,
      allowAllEnabled: opts.allowAllEnabled,
      callerAllowAll: opts.callerAllowAll,
      ...(opts.env === undefined ? {} : { env: opts.env }),
    });
    context = {
      denied: resolved.denied === true,
      allowAll: resolved.allowAll === true,
      code: asText(resolved.code) || POLICY_CODES.OK,
      effectiveRoots: Array.isArray(resolved.effectiveRoots) ? resolved.effectiveRoots.slice() : [],
      scope: asText(resolved.scope) || 'current',
    };
  }

  // An allowAll context without a single root is still meaningful; a denied one
  // never carries roots onward, so an accidental root list cannot widen it.
  if (context.denied === true) {
    context.allowAll = false;
    context.effectiveRoots = [];
  }

  return {
    context,
    summary: {
      scope: context.scope,
      denied: context.denied,
      allowAll: context.allowAll,
      code: context.code,
      // Deliberately a count: the roots themselves are machine-local paths.
      rootCount: context.effectiveRoots.length,
    },
  };
}

/**
 * Explicit allowlist projection for one index entry.
 *
 * @param {Record<string, any>} entry
 * @param {readonly string[]} fields
 * @returns {Record<string, any>}
 */
function projectEntry(entry, fields) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const field of fields) {
    if (FORBIDDEN_PUBLIC_FIELDS.includes(field)) continue;
    const value = entry[field];
    out[field] = value === undefined ? null : value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Index read helpers
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} index
 * @returns {Array<Record<string, any>>}
 */
function indexEntries(index) {
  const entries = index && typeof index === 'object' ? index.entries : null;
  if (!entries || typeof entries !== 'object') return [];
  /** @type {Array<Record<string, any>>} */
  const out = [];
  for (const value of Object.values(entries)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out.push(/** @type {Record<string, any>} */ (value));
    }
  }
  return out;
}

/**
 * Sort key for "most recent conversation first".
 *
 * @param {Record<string, any>} entry
 * @returns {number}
 */
function recencyMs(entry) {
  const parsed = Date.parse(asText(entry.lastTurnAt));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * @param {Record<string, any>} entry
 * @returns {number}
 */
function indexedMs(entry) {
  const parsed = Date.parse(asText(entry.indexedAt));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Stable descending order: `lastTurnAt`, then `indexedAt`, then key.
 *
 * @param {Record<string, any>} left
 * @param {Record<string, any>} right
 * @returns {number}
 */
function compareEntries(left, right) {
  const byRecency = recencyMs(right) - recencyMs(left);
  if (byRecency !== 0) return byRecency;
  const byIndexed = indexedMs(right) - indexedMs(left);
  if (byIndexed !== 0) return byIndexed;
  const leftKey = indexEntryKey(left.provider, left.sessionId);
  const rightKey = indexEntryKey(right.provider, right.sessionId);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * `sinceMs`/`untilMs` window applied to `lastTurnAt`, falling back to
 * `indexedAt` when a session never reported a turn timestamp.
 *
 * @param {Record<string, any>} entry
 * @param {number | null} sinceMs
 * @param {number | null} untilMs
 * @returns {boolean}
 */
function withinTimeWindow(entry, sinceMs, untilMs) {
  if (sinceMs === null && untilMs === null) return true;
  const candidates = [recencyMs(entry), indexedMs(entry)].filter((value) => value > 0);
  if (candidates.length === 0) return false;
  const value = candidates[0];
  if (sinceMs !== null && value < sinceMs) return false;
  if (untilMs !== null && value > untilMs) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Pagination cursors
// ---------------------------------------------------------------------------

/**
 * @param {{ offset: number, fingerprint: string }} payload
 * @returns {string}
 */
function encodeListCursor(payload) {
  const offset = Math.max(0, Math.trunc(Number(payload.offset) || 0));
  return `${LIBRARY_CURSOR_VERSION}:${offset}:${payload.fingerprint}`;
}

/**
 * @param {unknown} cursor
 * @returns {{ ok: true, offset: number, fingerprint: string } | { ok: false, error: string }}
 */
function decodeListCursor(cursor) {
  const text = asText(cursor).trim();
  const match = /^lv1:(\d{1,9}):([0-9a-f]{8})$/.exec(text);
  if (match === null) return { ok: false, error: 'cursor is malformed' };
  return { ok: true, offset: Math.max(0, Math.trunc(Number(match[1]) || 0)), fingerprint: match[2] };
}

// ---------------------------------------------------------------------------
// Archive presence / incremental skip
// ---------------------------------------------------------------------------

/**
 * Both archive artifacts must exist before an `ok` entry may be skipped.
 *
 * @param {string} archiveRoot
 * @param {string} provider
 * @param {string} sessionId
 * @returns {boolean}
 */
function archivePresent(archiveRoot, provider, sessionId) {
  const paths = resolveSessionPaths({ archiveRoot, provider, sessionId });
  try {
    const dialogue = fs.statSync(paths.dialoguePath);
    const manifest = fs.statSync(paths.manifestPath);
    return dialogue.isFile() && manifest.isFile();
  } catch {
    return false;
  }
}

/**
 * Compare the stored identity of a source with a freshly discovered one.
 *
 * Fingerprints win when both sides have one; otherwise mtime + size is the
 * legacy identity the first integration used.
 *
 * @param {Record<string, any>} entry
 * @param {Record<string, any>} item
 * @returns {boolean}
 */
function sourceIdentityMatches(entry, item) {
  const storedFingerprint = asText(entry.sourceFingerprint).trim();
  const freshFingerprint = asText(item.sourceFingerprint).trim();
  if (storedFingerprint !== '' && freshFingerprint !== '') {
    return storedFingerprint === freshFingerprint;
  }
  const storedMtime = asNumberOrNull(entry.sourceMtimeMs);
  const freshMtime = asNumberOrNull(item.sourceMtimeMs);
  const storedSize = asNumberOrNull(entry.sourceSize);
  const freshSize = asNumberOrNull(item.sourceSize);
  if (storedMtime === null || freshMtime === null || storedMtime !== freshMtime) return false;
  if (storedSize === null || freshSize === null || storedSize !== freshSize) return false;
  return true;
}

/**
 * O(1) incremental skip decision.
 *
 * Only a healthy (`ok` / `empty`) entry with a matching fingerprint and the
 * current exporter version may be skipped, and only an `ok` entry additionally
 * has to prove both archive files still exist. A `degraded` / `error` entry is
 * therefore *always* re-attempted -- which is exactly how a host that regains a
 * zstd decoder heals entries it could not decode earlier, even though the
 * source mtime and fingerprint never moved.
 *
 * @param {Record<string, any> | undefined} entry
 * @param {Record<string, any>} item
 * @param {{ archiveRoot: string, force: boolean }} context
 * @returns {boolean}
 */
export function shouldSkipIndexedSource(entry, item, context) {
  if (!entry || context.force === true) return false;
  const status = asText(entry.status).trim().toLowerCase();
  if (status !== 'ok' && status !== 'empty') return false;
  if (asText(entry.exporterVersion) !== String(EXPORTER_VERSION)) return false;
  if (!sourceIdentityMatches(entry, item)) return false;
  if (!workspaceMetadataMatches(entry, item)) return false;
  if (status === 'ok' && !archivePresent(context.archiveRoot, item.provider, item.sessionId)) {
    return false;
  }
  return true;
}

/**
 * Compare stored vs freshly discovered multi-root attribution. A legacy entry
 * carrying only `workspaceRoot` still matches a single-root item, but a newly
 * discovered second root or completeness flag forces a re-export so the index
 * cannot silently keep stale Every-Root data.
 *
 * @param {Record<string, any>} entry
 * @param {Record<string, any>} item
 * @returns {boolean}
 */
function workspaceMetadataMatches(entry, item) {
  if ((entry.workspaceSummaryKey ?? null) !== workspaceSummaryKey(item.hostWorkspaceSummary)) return false;
  // An unchanged, fully scanned archive can contain more trusted roots than
  // the bounded discovery head. Never discard any of those additional roots.
  const scanned = item.provider === 'agy' && item.metadataComplete === false &&
    entry.metadataComplete === true && !!item.sourceFingerprint &&
    entry.sourceFingerprint === item.sourceFingerprint;
  const itemRoots = Array.isArray(item.workspaceRoots)
    ? item.workspaceRoots
    : item.workspaceRoot
      ? [item.workspaceRoot]
      : [];
  if (itemRoots.length > 0) {
    const entryRoots = Array.isArray(entry.workspaceRoots) && entry.workspaceRoots.length > 0
      ? entry.workspaceRoots
      : entry.workspaceRoot
        ? [entry.workspaceRoot]
        : [];
    const itemSet = new Set(itemRoots.map((root) => normalizeWorkspacePath(root) || asText(root)));
    const entrySet = new Set(entryRoots.map((root) => normalizeWorkspacePath(root) || asText(root)));
    if (!scanned && itemSet.size !== entrySet.size) return false;
    for (const root of itemSet) {
      if (!entrySet.has(root)) return false;
    }
  }
  if (!scanned && item.metadataComplete !== undefined && entry.metadataComplete !== item.metadataComplete) {
    return false;
  }
  return true;
}

/**
 * Normalize and union workspace root lists from descriptor/manifest records.
 *
 * @param {Array<Record<string, any> | null | undefined>} records
 * @returns {string[]}
 */
function mergeWorkspaceRoots(records) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  /** @param {unknown} value */
  const push = (value) => {
    const text = asText(value).trim();
    if (text === '') return;
    const key = normalizeWorkspacePath(text) || text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (Array.isArray(record.workspaceRoots)) {
      for (const root of record.workspaceRoots) push(root);
    }
    push(record.workspaceRoot);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Discovery descriptors -> work items
// ---------------------------------------------------------------------------

/**
 * Normalize one adapter descriptor into the flat shape this module exports.
 *
 * @param {Record<string, any>} descriptor
 * @param {'tri' | 'dual'} product
 * @param {Set<string>} enabled
 * @returns {Record<string, any> | null}
 */
function toWorkItem(descriptor, product, enabled) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return null;
  const provider = asText(descriptor.provider).trim().toLowerCase();
  const sessionId = asText(descriptor.sessionId).trim();
  if (provider === '' || sessionId === '') return null;
  // The product boundary is enforced here too: a registry that still knows
  // about Codex can never smuggle a Codex descriptor into a dual library.
  if (!enabled.has(provider)) return null;

  const rawPaths = Array.isArray(descriptor.sourcePaths) ? descriptor.sourcePaths : [];
  /** @type {string[]} */
  const sourcePaths = [];
  for (const entry of rawPaths) {
    const value = typeof entry === 'string' ? entry : asText(entry?.path);
    if (value.trim() === '') continue;
    sourcePaths.push(value.trim());
  }
  const sourcePath = asText(descriptor.sourcePath).trim();
  const workspaceRoots = mergeWorkspaceRoots([descriptor]);
  const metadataComplete =
    typeof descriptor.metadataComplete === 'boolean' ? descriptor.metadataComplete : undefined;

  return {
    provider,
    sessionId,
    ...(provider === 'agy' && descriptor.hostWorkspaceSummary
      ? { hostWorkspaceSummary: descriptor.hostWorkspaceSummary } : {}),
    sourcePath: sourcePath !== '' ? sourcePath : sourcePaths[0] ?? '',
    sourcePaths,
    sourceFormat: asText(descriptor.sourceFormat).trim() || null,
    sourceFingerprint: asText(descriptor.sourceFingerprint).trim() || null,
    sourceMtimeMs: asNumberOrNull(descriptor.sourceMtimeMs),
    sourceSize: asNumberOrNull(descriptor.sourceSize),
    title: asText(descriptor.title).trim(),
    workspaceRoot: asText(descriptor.workspaceRoot).trim() || workspaceRoots[0] || null,
    workspaceRoots,
    ...(metadataComplete === undefined ? {} : { metadataComplete }),
  };
}

/**
 * Run `worker` over `items` with a bounded number of in-flight calls.
 *
 * Results keep the input order so statistics never depend on completion order.
 *
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<any>} worker
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<Array<any | undefined>>}
 */
async function runPool(items, concurrency, worker, signal) {
  /** @type {Array<any | undefined>} */
  const results = new Array(items.length).fill(undefined);
  if (items.length === 0) return results;
  let cursor = 0;
  const width = Math.max(1, Math.min(concurrency, items.length));
  /** @type {Promise<void>[]} */
  const runners = [];
  for (let slot = 0; slot < width; slot += 1) {
    runners.push(
      (async () => {
        for (;;) {
          if (signal && signal.aborted === true) return;
          const index = cursor;
          cursor += 1;
          if (index >= items.length) return;
          results[index] = await worker(items[index], index);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

// ---------------------------------------------------------------------------
// Result classification
// ---------------------------------------------------------------------------

/**
 * Turn one `exportDialogue()` result into an `IndexEntry`.
 *
 * `status`:
 *   - `ok`        archive written (or freshly reused) and turns were extracted;
 *   - `empty`     archive written but the transcript carried no turns;
 *   - `degraded`  source could not be decoded (e.g. `ZSTD_DECODER_UNAVAILABLE`)
 *                 -- retryable, so a later sync re-attempts it;
 *   - `error`     hard failure (missing source, extract/write failure).
 *
 * @param {Record<string, any>} item
 * @param {Record<string, any>} result
 * @param {() => number} now
 * @returns {{ entry: Record<string, any>, status: string }}
 */
function buildEntryFromExport(item, result, now) {
  const raw = toOptions(result);
  const manifest = toOptions(raw.manifest);
  const turnCountRaw = asNumberOrNull(raw.turnCount) ?? asNumberOrNull(manifest.turnCount) ?? 0;
  const turnCount = Math.max(0, Math.trunc(turnCountRaw));

  const degraded = raw.degraded === true || (raw.ok === true && asText(raw.status) === 'degraded');
  const failed = raw.ok !== true;

  /** @type {string} */
  let status;
  /** @type {string | null} */
  let reasonCode = null;
  /** @type {boolean} */
  let retryable = false;

  if (degraded) {
    status = 'degraded';
    reasonCode = asText(raw.reasonCode).trim() || 'SOURCE_READ_DEGRADED';
    retryable = raw.retryable !== false;
  } else if (failed) {
    const declaredStatus = asText(raw.status).trim().toLowerCase();
    status = declaredStatus === 'degraded' ? 'degraded' : 'error';
    reasonCode = asText(raw.reasonCode).trim() || asText(raw.error).trim() || 'EXPORT_FAILED';
    retryable = raw.retryable === undefined ? true : raw.retryable !== false;
  } else if (turnCount > 0) {
    status = 'ok';
  } else {
    status = 'empty';
  }

  const title = asText(manifest.title).trim() || item.title;
  const workspaceRoots = mergeWorkspaceRoots([manifest, result, item]);
  const workspaceRoot =
    asText(manifest.workspaceRoot).trim() || item.workspaceRoot || workspaceRoots[0] || null;
  const metadataComplete =
    typeof manifest.metadataComplete === 'boolean'
      ? manifest.metadataComplete
      : typeof raw.metadataComplete === 'boolean'
        ? raw.metadataComplete
        : typeof item.metadataComplete === 'boolean'
          ? item.metadataComplete
          : undefined;

  const entry = {
    provider: item.provider,
    sessionId: item.sessionId,
    title,
    workspaceRoot,
    workspaceRoots,
    ...(metadataComplete === undefined ? {} : { metadataComplete }),
    turnCount,
    firstTurnAt: asText(manifest.firstTurnAt).trim() || null,
    lastTurnAt: asText(manifest.lastTurnAt).trim() || null,
    sourceFingerprint:
      asText(raw.sourceFingerprint).trim() || item.sourceFingerprint || null,
    sourceMtimeMs: item.sourceMtimeMs,
    sourceSize: item.sourceSize,
    sourceFormat: asText(raw.sourceFormat).trim() || item.sourceFormat || '',
    exporterVersion: EXPORTER_VERSION,
    ...(item.hostWorkspaceSummary ? { workspaceSummaryKey: workspaceSummaryKey(item.hostWorkspaceSummary) } : {}),
    status,
    reasonCode,
    retryable,
    // A degraded/empty archive is a catalogue row, not a search target.
    searchable: status === 'ok',
    indexedAt: isoNow(now),
  };

  return { entry, status };
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

/**
 * Create one archive-first dialogue library.
 *
 * @param {{
 *   product?: 'tri' | 'dual',
 *   archiveRoot?: string,
 *   providers?: string[],
 *   registry?: { discoverAll?: Function } | null,
 *   searchBackend?: { search?: Function } | Function | null,
 *   batchSize?: number,
 *   batchIntervalMs?: number,
 *   concurrency?: number,
 *   exporterOptions?: Record<string, any>,
 *   zstdOptions?: Record<string, any>,
 *   dshHome?: string,
 *   agyHome?: string,
 *   codexHome?: string,
 *   now?: () => number,
 * }} [options]
 * @returns {{
 *   product: 'tri' | 'dual',
 *   archiveRoot: string,
 *   providers: string[],
 *   indexPath: string,
 *   sync: (opts?: Record<string, any>) => Promise<Record<string, any>>,
 *   list: (opts?: Record<string, any>) => Promise<Record<string, any>>,
 *   search: (request?: Record<string, any>) => Promise<Record<string, any>>,
 *   status: (opts?: Record<string, any>) => Promise<Record<string, any>>,
 *   getHostSessionsSummary: (opts?: Record<string, any>) => Promise<Record<string, any>>,
 * }}
 */
export function createDialogueLibrary(options = {}) {
  const cfg = toOptions(options);
  const product = normalizeLibraryProduct(cfg.product);
  const archiveRoot =
    asText(cfg.archiveRoot).trim() === ''
      ? resolveArchiveRoot()
      : resolveArchiveRoot(asText(cfg.archiveRoot).trim());

  const defaultProviders = PRODUCT_DEFAULT_PROVIDERS[product];
  const requestedProviders = normalizeLibraryProviders(cfg.providers, product);
  const providers = requestedProviders.length > 0 ? requestedProviders : defaultProviders.slice();
  const enabledProviders = new Set(providers);

  const batchSize = asPositiveInt(cfg.batchSize) ?? DEFAULT_BATCH_SIZE;
  const batchIntervalMs =
    asNumberOrNull(cfg.batchIntervalMs) !== null && Number(cfg.batchIntervalMs) >= 0
      ? Math.trunc(Number(cfg.batchIntervalMs))
      : DEFAULT_BATCH_INTERVAL_MS;
  const concurrency = asPositiveInt(cfg.concurrency) ?? DEFAULT_CONCURRENCY;
  const exporterOptions = toOptions(cfg.exporterOptions);
  const zstdOptions = toOptions(cfg.zstdOptions);
  const searchBackend = cfg.searchBackend && cfg.searchBackend !== null ? cfg.searchBackend : null;
  const now = typeof cfg.now === 'function' ? cfg.now : () => Date.now();

  // -------------------------------------------------------------------------
  // L2 fault isolation: supervised operations + zstd degraded state tracking
  // -------------------------------------------------------------------------
  const l2Config = toOptions(cfg.l2);
  const injectedExecutor =
    cfg.l2Executor !== undefined
      ? cfg.l2Executor
      : cfg.taskExecutor !== undefined
        ? cfg.taskExecutor
        : l2Config.executor;
  const inProcessExecutor = {
    execute(task, context) {
      if (typeof task !== 'function') {
        return Promise.reject(new TypeError('DialogueLibrary L2 task must be a function'));
      }
      return Promise.resolve().then(() => task(context));
    },
  };
  const l2TimeoutRaw = cfg.l2TimeoutMs ?? l2Config.timeoutMs;
  const l2MaxRestartsRaw = cfg.l2MaxRestarts ?? l2Config.maxRestarts;
  const l2BackoffRaw = cfg.l2BackoffMs ?? l2Config.backoffMs;
  const l2CooldownRaw = cfg.l2CooldownMs ?? l2Config.cooldownMs;
  const l2BackoffMs =
    asNumberOrNull(l2BackoffRaw) !== null && Number(l2BackoffRaw) >= 0
      ? Math.trunc(Number(l2BackoffRaw))
      : 100;
  const l2CooldownMs =
    asNumberOrNull(l2CooldownRaw) !== null && Number(l2CooldownRaw) >= 0
      ? Math.trunc(Number(l2CooldownRaw))
      : undefined;
  const l2Supervisor = createL2WorkerSupervisor({
    name: 'DialogueLibrary',
    timeoutMs: asPositiveInt(l2TimeoutRaw) ?? 30_000,
    maxRestarts: asPositiveInt(l2MaxRestartsRaw) ?? 3,
    backoffMs: l2BackoffMs,
    ...(l2CooldownMs === undefined ? {} : { cooldownMs: l2CooldownMs }),
    autoProbe: cfg.l2AutoProbe !== false,
    executor: injectedExecutor !== undefined ? injectedExecutor : inProcessExecutor,
    onDegraded: typeof cfg.onL2Degraded === 'function' ? cfg.onL2Degraded : l2Config.onDegraded,
    onRecovered: typeof cfg.onL2Recovered === 'function' ? cfg.onL2Recovered : l2Config.onRecovered,
  });
  const zstdBackoffRaw = cfg.zstdBackoffMs;
  const zstdSupervisor = createL2WorkerSupervisor({
    name: 'Zstd',
    timeoutMs: asPositiveInt(cfg.zstdTimeoutMs ?? zstdOptions.timeoutMs) ?? 30_000,
    maxRestarts: asPositiveInt(cfg.zstdMaxRestarts) ?? 3,
    backoffMs:
      asNumberOrNull(zstdBackoffRaw) !== null && Number(zstdBackoffRaw) >= 0
        ? Math.trunc(Number(zstdBackoffRaw))
        : 100,
    autoProbe: false,
    executor: inProcessExecutor,
  });
  let lastZstdAvailable = null;

  /** @type {{ discoverAll: Function }} */
  const registry =
    cfg.registry && typeof cfg.registry === 'object' && typeof cfg.registry.discoverAll === 'function'
      ? cfg.registry
      : createDefaultProviderRegistry({
          providers,
          ...(asText(cfg.dshHome).trim() === '' ? {} : { dshHome: asText(cfg.dshHome).trim() }),
          ...(asText(cfg.agyHome).trim() === '' ? {} : { agyHome: asText(cfg.agyHome).trim() }),
          // A dual product must never even construct the Codex adapter, so its
          // home is not forwarded at all.
          ...(product === 'tri' && asText(cfg.codexHome).trim() !== ''
            ? { codexHome: asText(cfg.codexHome).trim() }
            : {}),
        });

  /**
   * Probe the decoder with the caller's seams (tests inject `zlibModule`, a
   * `zstdBin`, or `disableNative`/`disableCli` to force degradation).
   *
   * @returns {{ available: boolean, mode: string, reasonCode: string | null, bin: string | null }}
   */
  function detectCapability() {
    const capability = detectZstdCapability({ ...zstdOptions });
    return {
      available: capability?.available === true,
      mode: asText(capability?.mode) || 'none',
      reasonCode: capability?.reasonCode ? asText(capability.reasonCode) : null,
      bin: capability?.bin ? asText(capability.bin) : null,
    };
  }

  /**
   * Build the `exportDialogue()` request for one work item.
   *
   * Explicit per-item fields win over `exporterOptions`, while the decoder
   * seams are applied last so a test (or a host) can force degradation without
   * rewriting every option.
   *
   * @param {Record<string, any>} item
   * @param {{ force: boolean, signal?: AbortSignal }} context
   * @returns {Record<string, any>}
   */
  function buildExportRequest(item, context) {
    /** @type {Record<string, any>} */
    const request = {
      ...exporterOptions,
      provider: item.provider,
      sessionId: item.sessionId,
      archiveRoot,
      force: context.force === true,
      ...(item.title !== '' ? { title: item.title } : {}),
      ...(item.workspaceRoot !== null ? { workspaceRoot: item.workspaceRoot } : {}),
      ...(Array.isArray(item.workspaceRoots) && item.workspaceRoots.length > 0
        ? { workspaceRoots: item.workspaceRoots.slice() }
        : {}),
      ...(item.metadataComplete === undefined ? {} : { metadataComplete: item.metadataComplete }),
      ...(item.hostWorkspaceSummary ? { hostWorkspaceSummary: item.hostWorkspaceSummary } : {}),
      ...(item.sourceFormat !== null ? { sourceFormat: item.sourceFormat } : {}),
      ...(item.sourcePaths.length > 0
        ? { sourcePaths: item.sourcePaths.slice() }
        : item.sourcePath !== ''
          ? { sourcePath: item.sourcePath }
          : {}),
      ...zstdOptions,
    };
    const signal = context.signal ?? exporterOptions.signal;
    if (signal !== undefined) request.signal = signal;
    return request;
  }

  // -------------------------------------------------------------------------
  // sync()
  // -------------------------------------------------------------------------

  /**
   * Incrementally synchronize the index with what is on disk.
   *
   * @param {{
   *   providers?: string[],
   *   sinceMs?: number,
   *   limit?: number,
   *   concurrency?: number,
   *   force?: boolean,
   *   dryRun?: boolean,
   *   signal?: AbortSignal,
   *   onProgress?: (progress: Record<string, any>) => void,
   * }} [opts]
   * @returns {Promise<Record<string, any>>}
   */
  async function syncInternal(opts = {}) {
    const syncOpts = toOptions(opts);
    const force = syncOpts.force === true;
    const dryRun = syncOpts.dryRun === true;
    const startedAt = isoNow(now);
    const startedMs = Number(now());
    const signal = syncOpts.signal instanceof AbortSignal || syncOpts.signal ? syncOpts.signal : undefined;
    const onProgress = typeof syncOpts.onProgress === 'function' ? syncOpts.onProgress : null;

    const capability = trackZstdCapability(detectCapability());
    const indexBefore = await readIndex({ archiveRoot, product });
    // A schema bump (v1 -> v2 added multi-root attribution) makes every stored
    // entry stale: force one re-export/rescan so AGY sessions get their full
    // workspaceRoots[]/metadataComplete backfilled.
    const schemaMigration = indexBefore.schemaMismatch === true;
    const effectiveForce = force || schemaMigration;

    const requestedRaw = normalizeLibraryProviders(syncOpts.providers, product);
    const requestedProviders =
      requestedRaw.length > 0 ? requestedRaw.filter((id) => enabledProviders.has(id)) : providers.slice();

    const stats = {
      discovered: 0,
      decoded: 0,
      exported: 0,
      searchable: 0,
      degraded: 0,
      skipped: 0,
      removed: 0,
      errors: 0,
    };

    /** @type {Record<string, any>} */
    const byProvider = {};
    for (const provider of requestedProviders) {
      byProvider[provider] = {
        discovered: 0,
        decoded: 0,
        exported: 0,
        searchable: 0,
        degraded: 0,
        skipped: 0,
        removed: 0,
        errors: 0,
      };
    }

    /** @type {Array<{ provider: string | null, sessionId?: string, code: string, message: string }>} */
    const errors = [];
    /** @type {Record<string, string>} */
    const failedProviders = {};

    if (requestedProviders.length === 0) {
      return {
        ok: false,
        product,
        startedAt,
        finishedAt: isoNow(now),
        durationMs: Math.max(0, Number(now()) - startedMs),
        complete: false,
        dryRun,
        stats,
        byProvider,
        errors: [
          {
            provider: null,
            code: LIBRARY_ERROR_CODES.PROVIDER_NOT_ENABLED,
            message: 'No provider is enabled for this product.',
          },
        ],
        indexRevision: indexBefore.revision,
      };
    }

    // --- discovery -------------------------------------------------------
    let discovery;
    try {
      discovery = await registry.discoverAll({
        providers: requestedProviders.slice(),
        // Discovery must peek full workspace metadata unless explicitly disabled.
        peekWorkspace: syncOpts.peekWorkspace !== false,
        ...(asNumberOrNull(syncOpts.sinceMs) !== null ? { sinceMs: Number(syncOpts.sinceMs) } : {}),
      });
    } catch (error) {
      discovery = {
        descriptors: [],
        byProvider: {},
        errors: [
          {
            provider: null,
            code: LIBRARY_ERROR_CODES.EXPORT_FAILED,
            message: errorMessage(error),
          },
        ],
        complete: false,
      };
    }

    const discoveryRecord = toOptions(discovery);
    /** @type {Array<Record<string, any>>} */
    let descriptors = Array.isArray(discoveryRecord.descriptors) ? discoveryRecord.descriptors : [];
    for (const failure of Array.isArray(discoveryRecord.errors) ? discoveryRecord.errors : []) {
      const record = toOptions(failure);
      const providerId = asText(record.provider).trim().toLowerCase();
      if (providerId !== '') failedProviders[providerId] = true;
      errors.push({
        provider: providerId === '' ? null : providerId,
        code: asText(record.code) || LIBRARY_ERROR_CODES.EXPORT_FAILED,
        message: asText(record.message) || 'Discovery failed.',
      });
    }
    const enumerationComplete = discoveryRecord.complete === true && errors.length === 0;

    // --- limit: newest mtime first, and never a "complete" enumeration ---
    const sinceMs = asNumberOrNull(syncOpts.sinceMs);
    const limit = asPositiveInt(syncOpts.limit);
    /** @type {Record<string, any>} */
    const seenKeys = new Set();

    /** @type {Array<Record<string, any>>} */
    let items = [];
    for (const descriptor of descriptors) {
      const item = toWorkItem(descriptor, product, enabledProviders);
      if (item === null) continue;
      const key = indexEntryKey(item.provider, item.sessionId);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(item);
    }

    let truncatedByLimit = false;
    if (limit !== null && items.length > limit) {
      items = items
        .slice()
        .sort((left, right) => (right.sourceMtimeMs ?? 0) - (left.sourceMtimeMs ?? 0))
        .slice(0, limit);
      truncatedByLimit = true;
    }

    stats.discovered += items.length;
    for (const item of items) {
      const bucket = byProvider[item.provider];
      if (bucket) bucket.discovered += 1;
    }

    const progress = (phase, extra = {}) => {
      if (!onProgress) return;
      try {
        onProgress({
          phase,
          product,
          discovered: items.length,
          decoded: stats.decoded,
          exported: stats.exported,
          skipped: stats.skipped,
          degraded: stats.degraded,
          errors: stats.errors,
          ...extra,
        });
      } catch {
        /* a broken progress sink must never abort a sync */
      }
    };

    progress('discovered', { capability });

    // --- skip pass -------------------------------------------------------
    /** @type {Array<Record<string, any>>} */
    const pending = [];
    for (const item of items) {
      const key = indexEntryKey(item.provider, item.sessionId);
      const existing = indexBefore.entries ? indexBefore.entries[key] : undefined;
      if (shouldSkipIndexedSource(existing, item, { archiveRoot, force: effectiveForce })) {
        stats.skipped += 1;
        if (byProvider[item.provider]) byProvider[item.provider].skipped += 1;
        continue;
      }
      pending.push(item);
    }

    // --- dry run: report the plan, write nothing -------------------------
    if (dryRun) {
      stats.decoded = pending.length;
      stats.exported = pending.length;
      for (const item of pending) {
        if (byProvider[item.provider]) {
          byProvider[item.provider].decoded += 1;
          byProvider[item.provider].exported += 1;
        }
      }
      if (truncatedByLimit || sinceMs !== null) {
        // No removal was planned either way; keep the contract explicit.
      }
      finalizeZstdHealth(capability, stats);
      return {
        ok: true,
        product,
        startedAt,
        finishedAt: isoNow(now),
        durationMs: Math.max(0, Number(now()) - startedMs),
        complete: enumerationComplete && !truncatedByLimit,
        dryRun: true,
        stats,
        byProvider,
        errors,
        indexRevision: indexBefore.revision,
        planned: pending.map((item) => ({
          provider: item.provider,
          sessionId: item.sessionId,
          reason: 'pending-export',
        })),
      };
    }

    // --- export ----------------------------------------------------------
    /** @type {Record<string, any> | null} */
    let committer = null;
    if (pending.length > 0) {
      committer = createBatchIndexCommitter({
        archiveRoot,
        product,
        maxBatchSize: batchSize,
        flushIntervalMs: batchIntervalMs,
        onError: (error) => {
          errors.push({
            provider: null,
            code: LIBRARY_ERROR_CODES.EXPORT_FAILED,
            message: `index commit failed: ${errorMessage(error)}`,
          });
        },
      });
    }

    const effectiveConcurrency = asPositiveInt(syncOpts.concurrency) ?? concurrency;
    let aborted = false;

    const outcomes = await runPool(
      pending,
      effectiveConcurrency,
      async (item) => {
        if (signal && signal.aborted === true) {
          aborted = true;
          return null;
        }
        const request = buildExportRequest(item, { force: effectiveForce, signal });
        let result;
        try {
          result = await exportDialogue(request);
        } catch (error) {
          result = {
            ok: false,
            status: 'error',
            reasonCode: LIBRARY_ERROR_CODES.EXPORT_FAILED,
            retryable: true,
            error: errorMessage(error),
          };
        }

        if (signal?.aborted) {
          aborted = true;
          return null;
        }
        const { entry, status } = buildEntryFromExport(item, result, now);

        stats.decoded += 1;
        const bucket = byProvider[item.provider];
        if (bucket) bucket.decoded += 1;

        if (status === 'ok' || status === 'empty') {
          stats.exported += 1;
          if (bucket) bucket.exported += 1;
          if (entry.searchable === true) {
            stats.searchable += 1;
            if (bucket) bucket.searchable += 1;
          }
        } else if (status === 'degraded') {
          stats.degraded += 1;
          if (bucket) bucket.degraded += 1;
        } else {
          stats.errors += 1;
          if (bucket) bucket.errors += 1;
          const record = toOptions(result);
          errors.push({
            provider: item.provider,
            sessionId: item.sessionId,
            code: asText(record.reasonCode) || asText(record.error) || LIBRARY_ERROR_CODES.EXPORT_FAILED,
            message: asText(record.detail) || asText(record.error) || 'Export failed.',
          });
        }

        if (committer !== null) committer.enqueueUpsert(entry);
        progress('exported', { provider: item.provider, sessionId: item.sessionId, status });
        return entry;
      },
      signal,
    );

    // --- disappearance cleanup -------------------------------------------
    // Only a complete, untruncated, full enumeration may retire a source; a
    // partial scan must never delete what it simply did not look at.
    const removalAllowed =
      !signal?.aborted &&
      enumerationComplete === true &&
      !truncatedByLimit &&
      sinceMs === null &&
      limit === null &&
      aborted === false;

    if (removalAllowed) {
      const removedKeys = new Set();
      for (const [key, entry] of Object.entries(indexBefore.entries ?? {})) {
        const record = toOptions(entry);
        const providerId = asText(record.provider).trim().toLowerCase();
        if (!requestedProviders.includes(providerId)) continue;
        if (failedProviders[providerId] === true) continue;
        if (seenKeys.has(key)) continue;
        removedKeys.add(key);
        stats.removed += 1;
        if (byProvider[providerId]) byProvider[providerId].removed += 1;
        if (committer === null) {
          // Nothing else to write: still need a committer for the deletion.
          committer = createBatchIndexCommitter({
            archiveRoot,
            product,
            maxBatchSize: batchSize,
            flushIntervalMs: batchIntervalMs,
          });
        }
        committer.enqueueDelete(key);
      }
      if (removedKeys.size > 0) progress('removed', { removed: removedKeys.size });
    }

    // --- publish the deltas ----------------------------------------------
    if (committer !== null) {
      try {
        await committer.close();
      } catch (error) {
        errors.push({
          provider: null,
          code: LIBRARY_ERROR_CODES.EXPORT_FAILED,
          message: `index flush failed: ${errorMessage(error)}`,
        });
      }
    }

    const indexAfter = await readIndex({ archiveRoot, product });

    // Any outcome slot left `undefined` belongs to an abort: report it once.
    if (aborted) {
      errors.push({
        provider: null,
        code: LIBRARY_ERROR_CODES.ABORTED,
        message: 'sync() was aborted before every source was processed.',
      });
    }

    void outcomes;

    finalizeZstdHealth(capability, stats);
    return {
      ok: true,
      product,
      startedAt,
      finishedAt: isoNow(now),
      durationMs: Math.max(0, Number(now()) - startedMs),
      complete: enumerationComplete && !truncatedByLimit && !aborted,
      dryRun: false,
      stats,
      byProvider,
      errors,
      indexRevision: indexAfter.revision,
    };
  }

  async function sync(opts = {}) {
    const syncOpts = toOptions(opts);
    // A whole-library migration has a different budget from a single lookup.
    // Explicit operator limits still take precedence. Stop work on timeout.
    const timeoutMs = asPositiveInt(l2TimeoutRaw) ?? 300_000;
    const outcome = await l2Supervisor.run(async (context = {}) => {
      const caller = syncOpts.signal;
      const worker = context.signal;
      const signal = worker && caller instanceof AbortSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([worker, caller])
        : caller ?? worker;
      return syncInternal({ ...syncOpts, signal });
    }, { timeoutMs });
    if (outcome.ok === true) return outcome.result;
    const capability = detectCapability();
    return {
      ok: false,
      degraded: true,
      code: outcome.code || 'L2_WORKER_TIMEOUT',
      retryable: outcome.retryable !== false,
      product,
      startedAt: isoNow(now),
      finishedAt: isoNow(now),
      durationMs: 0,
      complete: false,
      dryRun: syncOpts.dryRun === true,
      stats: {
        discovered: 0,
        decoded: 0,
        exported: 0,
        searchable: 0,
        degraded: capability.available ? 0 : 1,
        skipped: 0,
        removed: 0,
        errors: 1,
      },
      byProvider: {},
      errors: [
        {
          provider: null,
          code: outcome.code || 'L2_WORKER_TIMEOUT',
          message: outcome.message || 'Dialogue library sync failed in the L2 worker.',
        },
      ],
      indexRevision: null,
      supervisor: publicSupervisorSnapshot(l2Supervisor.getHealthSnapshot()),
    };
  }

  // -------------------------------------------------------------------------
  // list()
  // -------------------------------------------------------------------------

  /**
   * Page through the catalogue.
   *
   * Authorization runs first, on the whole index, so `total` and `byProvider`
   * describe only what the caller may see.
   *
   * @param {{
   *   policyContext?: Record<string, any>,
   *   scope?: string,
   *   registeredRoots?: string[],
   *   allowRoots?: string[],
   *   callerRoots?: string[],
   *   currentWorkspace?: string,
   *   allowAllEnabled?: boolean,
   *   callerAllowAll?: boolean,
   *   env?: Record<string, string | undefined> | null,
   *   providers?: string[],
   *   status?: string | string[],
   *   searchableOnly?: boolean,
   *   sinceMs?: number,
   *   untilMs?: number,
   *   limit?: number,
   *   cursor?: string,
   * }} [listOptions]
   * @returns {Promise<Record<string, any>>}
   */
  async function list(listOptions = {}) {
    const opts = toOptions(listOptions);
    const { context: policyContext, summary: policy } = resolvePolicy(opts);
    const index = await readIndex({ archiveRoot, product });

    // The product boundary also applies to reads: a `dual` library can never be
    // asked about a provider it is forbidden to touch.
    const rawProviderFilter =
      opts.providers === undefined ? providers : normalizeStringFilter(opts.providers);
    const hasExplicitProviderFilter =
      opts.providers !== undefined && rawProviderFilter.length > 0;
    const providerFilter = normalizeStringFilter(rawProviderFilter).filter((id) =>
      enabledProviders.has(id),
    );
    const statusFilter = normalizeStringFilter(opts.status ?? opts.statuses);
    const searchableOnly = opts.searchableOnly === true;
    const sinceMs = asNumberOrNull(opts.sinceMs);
    const untilMs = asNumberOrNull(opts.untilMs);
    const limit = Math.min(MAX_PAGE_LIMIT, asPositiveInt(opts.limit) ?? DEFAULT_PAGE_LIMIT);

    const fingerprint = filterFingerprint([
      hasExplicitProviderFilter ? rawProviderFilter : providerFilter,
      statusFilter,
      searchableOnly,
      sinceMs,
      untilMs,
      policy.scope,
      policy.denied,
      policy.allowAll,
      policy.rootCount,
    ]);

    let offset = 0;
    if (asText(opts.cursor).trim() !== '') {
      const decoded = decodeListCursor(opts.cursor);
      if (decoded.ok !== true) {
        return {
          ok: false,
          code: LIBRARY_ERROR_CODES.INVALID_CURSOR,
          error: decoded.error,
          policy,
        };
      }
      if (decoded.fingerprint !== fingerprint) {
        return {
          ok: false,
          code: LIBRARY_ERROR_CODES.INVALID_CURSOR,
          error: 'cursor does not belong to this filter set',
          policy,
        };
      }
      offset = decoded.offset;
    }

    // Authorization first: a refused entry never reaches a count or a title.
    const { allowedEntries } = filterAllowedSessions(indexEntries(index), policyContext);

    const visible = allowedEntries
      .map((entry) => toOptions(entry))
      .filter((entry) => {
        const providerId = asText(entry.provider).trim().toLowerCase();
        const status = asText(entry.status).trim().toLowerCase();
        if ((hasExplicitProviderFilter || providerFilter.length > 0) && !providerFilter.includes(providerId)) return false;
        if (statusFilter.length > 0 && !statusFilter.includes(status)) return false;
        if (searchableOnly && entry.searchable !== true) return false;
        return withinTimeWindow(entry, sinceMs, untilMs);
      })
      .sort(compareEntries);

    /** @type {Record<string, number>} */
    const byProvider = {};
    for (const entry of visible) {
      const providerId = asText(entry.provider).trim().toLowerCase() || 'unknown';
      byProvider[providerId] = (byProvider[providerId] ?? 0) + 1;
    }

    const total = visible.length;
    const page = visible.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const nextCursor = nextOffset < total ? encodeListCursor({ offset: nextOffset, fingerprint }) : null;

    return {
      ok: true,
      items: page.map((entry) => projectEntry(entry, PUBLIC_ENTRY_FIELDS)),
      total,
      byProvider,
      indexedAt: asText(index.updatedAt) || null,
      nextCursor,
      truncated: nextOffset < total,
      policy,
    };
  }

  // -------------------------------------------------------------------------
  // search()
  // -------------------------------------------------------------------------

  /**
   * Search the archive through the injected backend (or the bundled file scan).
   *
   * The index is the only source of candidates: a search never enumerates
   * native session sources, never inflates a zstd stream and never triggers a
   * lazy export.
   *
   * @param {Record<string, any>} [request]
   * @returns {Promise<Record<string, any>>}
   */
  async function search(request = {}) {
    const req = toOptions(request);
    const { context: policyContext, summary: policy } = resolvePolicy(req);

    if (policyContext.denied === true) {
      // Fail closed before the backend reads a single candidate.
      return {
        ok: true,
        query: asText(req.query),
        view: 'search',
        hits: [],
        nextCursor: null,
        partial: false,
        truncated: false,
        stopReason: null,
        scannedSessions: 0,
        scannedBytes: 0,
        matchedTotal: 0,
        denied: true,
        policy,
      };
    }

    const index = await readIndex({ archiveRoot, product });
    const { allowedEntries } = filterAllowedSessions(indexEntries(index), policyContext);

    /** @type {Record<string, any>} */
    const searchRequest = {
      ...req,
      archiveRoot,
      entries: allowedEntries,
      policyContext,
    };
    delete searchRequest.policy;
    if (searchRequest.providers !== undefined) {
      const scoped = normalizeStringFilter(searchRequest.providers).filter((id) => enabledProviders.has(id));
      searchRequest.providers = scoped;
    }

    let response;
    try {
      if (searchBackend && typeof searchBackend.search === 'function') {
        response = await searchBackend.search(searchRequest);
      } else if (typeof searchBackend === 'function') {
        response = await searchBackend(searchRequest);
      } else {
        response = await searchDialogueLibrary(searchRequest);
      }
    } catch (error) {
      return {
        ok: false,
        code: LIBRARY_ERROR_CODES.EXPORT_FAILED,
        error: errorMessage(error),
        query: asText(req.query),
        policy,
      };
    }

    const record = toOptions(response);
    if (record.ok !== true) {
      return { ...record, policy };
    }

    // Re-project the hits: the envelope contract is path-free, and this module
    // must not become the place that breaks it.
    const hits = Array.isArray(record.hits) ? record.hits : [];
    return {
      ...record,
      hits: hits.map((hit) => {
        const row = toOptions(hit);
        return projectEntry(row, [
          'provider',
          'sessionId',
          'title',
          'turnStart',
          'turnEnd',
          'snippet',
          'matchedIn',
          'lastTurnAt',
        ]);
      }),
      policy,
    };
  }

  // -------------------------------------------------------------------------
  // status()
  // -------------------------------------------------------------------------

  /**
   * Counts for the caller's authorized scope only.
   *
   * @param {Record<string, any>} [statusOptions]
   * @returns {Promise<Record<string, any>>}
   */
  async function status(statusOptions = {}) {
    const opts = toOptions(statusOptions);
    const { context: policyContext, summary: policy } = resolvePolicy(opts);
    const index = await readIndex({ archiveRoot, product });
    const capability = trackZstdCapability(detectCapability());

    const { allowedEntries } = filterAllowedSessions(indexEntries(index), policyContext);

    /** @type {Record<string, number>} */
    const byProvider = {};
    /** @type {Record<string, number>} */
    const byStatus = {};
    let searchableCount = 0;
    let degradedCount = 0;

    for (const provider of providers) byProvider[provider] = 0;
    for (const name of LIBRARY_STATUSES) byStatus[name] = 0;

    for (const raw of allowedEntries) {
      const entry = toOptions(raw);
      const providerId = asText(entry.provider).trim().toLowerCase() || 'unknown';
      const entryStatus = asText(entry.status).trim().toLowerCase() || 'degraded';
      byProvider[providerId] = (byProvider[providerId] ?? 0) + 1;
      byStatus[entryStatus] = (byStatus[entryStatus] ?? 0) + 1;
      if (entry.searchable === true) searchableCount += 1;
      if (entryStatus === 'degraded') degradedCount += 1;
    }

    return {
      ok: true,
      product,
      indexedAt: asText(index.updatedAt) || null,
      revision: index.revision,
      total: allowedEntries.length,
      byProvider,
      byStatus,
      searchableCount,
      degradedCount,
      capabilities: {
        // `bin` is a machine-local path: the projection stops at mode.
        zstd: {
          available: capability.available,
          mode: capability.mode,
          reasonCode: capability.reasonCode,
        },
        l2: {
          dialogueLibrary: publicSupervisorSnapshot(l2Supervisor.getHealthSnapshot()),
          zstd: publicSupervisorSnapshot(zstdSupervisor.getHealthSnapshot()),
        },
      },
      policy,
    };
  }

  // -------------------------------------------------------------------------
  // L2 health tracking & graceful degradation helpers
  // -------------------------------------------------------------------------

  function publicSupervisorSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return snapshot;
    const copy = { ...snapshot };
    if (typeof copy.lastError === 'string' && copy.lastError !== '') {
      const text = copy.lastError;
      const hasPath =
        (archiveRoot !== '' && text.includes(archiveRoot)) ||
        /[A-Za-z]:[\\/]/.test(text) ||
        /(?:^|[\s'" (])\/(?:home|Users|tmp|var|etc)\//.test(text);
      if (hasPath) copy.lastError = 'L2 error detail redacted';
    }
    return copy;
  }

  function trackZstdCapability(capability) {
    const available = capability && capability.available === true;
    if (!available) {
      if (lastZstdAvailable !== false) {
        lastZstdAvailable = false;
        zstdSupervisor.recordFailure(
          {
            code:
              capability && capability.reasonCode
                ? capability.reasonCode
                : 'ZSTD_DECODER_UNAVAILABLE',
            message: 'zstd decoder unavailable',
          },
          { circuitOpen: true },
        );
      }
      return capability;
    }
    if (lastZstdAvailable !== true) {
      lastZstdAvailable = true;
      zstdSupervisor.recordSuccess();
    }
    return capability;
  }

  function finalizeZstdHealth(capability, stats) {
    if (!capability || capability.available !== true) return;
    const degradedCount =
      stats && Number.isFinite(Number(stats.degraded)) ? Number(stats.degraded) : 0;
    lastZstdAvailable = true;
    if (degradedCount > 0) {
      zstdSupervisor.recordFailure(
        { code: 'ZSTD_DECODE_FAILED', message: 'zstd decode degraded during dialogue sync' },
        { circuitOpen: true },
      );
    } else {
      zstdSupervisor.recordSuccess();
    }
  }

  function safePolicySummary(opts) {
    try {
      return resolvePolicy(toOptions(opts)).summary;
    } catch {
      return null;
    }
  }

  function degradedBase(failure) {
    const record = toOptions(failure);
    const code = asText(record.code) || 'L2_WORKER_TIMEOUT';
    return {
      ok: false,
      degraded: true,
      code,
      reasonCode: code,
      retryable: record.retryable !== false,
      message: asText(record.message) || 'L2 operation degraded',
      supervisor: publicSupervisorSnapshot(l2Supervisor.getHealthSnapshot()),
    };
  }

  function degradedListResult(failure, opts) {
    return {
      ...degradedBase(failure),
      items: [],
      total: 0,
      byProvider: {},
      indexedAt: null,
      nextCursor: null,
      truncated: false,
      policy: safePolicySummary(opts),
    };
  }

  function degradedSearchResult(failure, request) {
    const req = toOptions(request);
    return {
      ...degradedBase(failure),
      query: asText(req.query),
      view: 'search',
      hits: [],
      nextCursor: null,
      partial: false,
      truncated: false,
      stopReason: null,
      scannedSessions: 0,
      scannedBytes: 0,
      matchedTotal: 0,
      policy: safePolicySummary(req),
    };
  }

  function degradedStatusResult(failure, opts) {
    const capability = trackZstdCapability(detectCapability());
    return {
      ...degradedBase(failure),
      product,
      indexedAt: null,
      revision: null,
      total: 0,
      byProvider: {},
      byStatus: {},
      searchableCount: 0,
      degradedCount: 0,
      capabilities: {
        zstd: {
          available: capability.available,
          mode: capability.mode,
          reasonCode: capability.reasonCode,
        },
        l2: {
          dialogueLibrary: publicSupervisorSnapshot(l2Supervisor.getHealthSnapshot()),
          zstd: publicSupervisorSnapshot(zstdSupervisor.getHealthSnapshot()),
        },
      },
      policy: safePolicySummary(opts),
    };
  }

  function degradedHostSummaryResult(failure, opts) {
    return {
      ...degradedBase(failure),
      total: 0,
      byProvider: {},
      recent: [],
      indexedAt: null,
      truncated: false,
      policy: safePolicySummary(opts),
    };
  }

  async function runLibraryOperation(task, fallbackFactory) {
    const outcome = await l2Supervisor.run(task);
    if (outcome.ok === true) return outcome.result;
    return fallbackFactory(outcome);
  }

  function getHealthSnapshot() {
    const capability = trackZstdCapability(detectCapability());
    const l2 = l2Supervisor.getHealthSnapshot();
    const zs = zstdSupervisor.getHealthSnapshot();
    const degraded = l2.degraded === true || zs.degraded === true || capability.available !== true;
    const code = degraded
      ? l2.degraded
        ? l2.lastErrorCode || 'L2_WORKER_DEGRADED'
        : zs.degraded
          ? zs.lastErrorCode || 'ZSTD_DECODER_UNAVAILABLE'
          : capability.reasonCode || 'ZSTD_DECODER_UNAVAILABLE'
      : null;
    return {
      name: 'DialogueLibrary',
      tier: 'L2',
      ok: !degraded,
      status: degraded ? 'degraded' : 'ready',
      degraded,
      code,
      reasonCode: code,
      retryable: degraded,
      product,
      zstd: {
        available: capability.available,
        mode: capability.mode,
        reasonCode: capability.reasonCode,
      },
      supervisors: {
        dialogueLibrary: publicSupervisorSnapshot(l2),
        zstd: publicSupervisorSnapshot(zs),
      },
      updatedAt: Math.max(Number(l2.updatedAt) || 0, Number(zs.updatedAt) || 0),
    };
  }

  // -------------------------------------------------------------------------
  // getHostSessionsSummary()
  // -------------------------------------------------------------------------

  /**
   * Read-only summary for `dsh_cli_sessions`.
   *
   * Index only: this call never triggers a sync, an export or a decoder probe.
   *
   * @param {Record<string, any>} [summaryOptions]
   * @returns {Promise<Record<string, any>>}
   */
  async function getHostSessionsSummary(summaryOptions = {}) {
    const opts = toOptions(summaryOptions);
    const { context: policyContext, summary: policy } = resolvePolicy(opts);
    const index = await readIndex({ archiveRoot, product });

    const { allowedEntries } = filterAllowedSessions(indexEntries(index), policyContext);
    const visible = allowedEntries.map((entry) => toOptions(entry)).sort(compareEntries);

    /** @type {Record<string, number>} */
    const byProvider = {};
    for (const provider of providers) byProvider[provider] = 0;
    for (const entry of visible) {
      const providerId = asText(entry.provider).trim().toLowerCase() || 'unknown';
      byProvider[providerId] = (byProvider[providerId] ?? 0) + 1;
    }

    const requested = asPositiveInt(opts.limit) ?? HOST_SESSIONS_RECENT_LIMIT;
    const recentLimit = Math.min(HOST_SESSIONS_RECENT_LIMIT, requested);
    const recent = visible.slice(0, recentLimit).map((entry) => projectEntry(entry, HOST_SUMMARY_FIELDS));

    return {
      total: visible.length,
      byProvider,
      recent,
      indexedAt: asText(index.updatedAt) || null,
      truncated: visible.length > recent.length,
      policy,
    };
  }

  return Object.freeze({
    product,
    archiveRoot,
    providers: providers.slice(),
    async sync(opts) {
      return sync(opts);
    },
    async list(opts) {
      return runLibraryOperation(
        () => list(opts),
        (failure) => degradedListResult(failure, opts),
      );
    },
    async search(request) {
      return runLibraryOperation(
        () => search(request),
        (failure) => degradedSearchResult(failure, request),
      );
    },
    async status(opts) {
      return runLibraryOperation(
        () => status(opts),
        (failure) => degradedStatusResult(failure, opts),
      );
    },
    async getHostSessionsSummary(opts) {
      return runLibraryOperation(
        () => getHostSessionsSummary(opts),
        (failure) => degradedHostSummaryResult(failure, opts),
      );
    },
    getHealthSnapshot() {
      return getHealthSnapshot();
    },
  });
}

export default {
  LIBRARY_PRODUCTS,
  PRODUCT_DEFAULT_PROVIDERS,
  DUAL_EXCLUDED_PROVIDERS,
  LIBRARY_STATUSES,
  LIBRARY_ERROR_CODES,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  HOST_SESSIONS_RECENT_LIMIT,
  DEFAULT_BATCH_SIZE,
  DEFAULT_BATCH_INTERVAL_MS,
  DEFAULT_CONCURRENCY,
  PUBLIC_ENTRY_FIELDS,
  HOST_SUMMARY_FIELDS,
  normalizeLibraryProduct,
  normalizeLibraryProviders,
  shouldSkipIndexedSource,
  createDialogueLibrary,
};
