/**
 * Product-isolated dialogue library index.
 *
 * Zero npm dependencies. Node >= 20.
 *
 * Layout (per product, so `tri` and `dual` can never overwrite each other):
 *   <archiveRoot>/indexes/<product>/library-index.json
 *   <archiveRoot>/indexes/<product>/library-index.json.bak
 *   <archiveRoot>/indexes/<product>/library-index.json.lock
 *
 * Document shape (schemaVersion 2):
 *   {
 *     schemaVersion: 2,
 *     product: 'tri' | 'dual',
 *     revision: number,
 *     updatedAt: string,           // ISO-8601
 *     entries: { [key]: IndexEntry }
 *   }
 *
 * Every write goes through a short-held exclusive lock + an atomic rename, and
 * merges into the freshly re-read on-disk document. A full-file overwrite from a
 * stale in-memory copy is never performed.
 *
 * @module core/dialogue-index-store
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { atomicWriteFile, canonicalLockPath, withFileLock } from './dialogue-lock.mjs';
import { normalizeWorkspacePath } from './dialogue-workspace-policy.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * On-disk schema version.
 *
 * v2 adds `workspaceRoots[]` and `metadataComplete`, so Every-Root
 * authorization can see the complete multi-root metadata. A v1 document is
 * reported as `schemaMismatch: true` by `readIndex()` and the library forces
 * one rescan of every stored session to backfill the new fields.
 */
export const INDEX_SCHEMA_VERSION = 2;

/** Products that own an independent index. */
export const INDEX_PRODUCTS = Object.freeze(['tri', 'dual']);

/** Directory holding every index, relative to `archiveRoot`. */
export const INDEX_DIR_NAME = 'indexes';

/** Primary index file name. */
export const INDEX_FILE_NAME = 'library-index.json';

/** Backup index file name. */
export const INDEX_BACKUP_NAME = `${INDEX_FILE_NAME}.bak`;

/** Lock file name. */
export const INDEX_LOCK_NAME = `${INDEX_FILE_NAME}.lock`;

/** Allowed `status` values for an index entry. */
export const INDEX_ENTRY_STATUSES = Object.freeze(['ok', 'empty', 'degraded', 'error']);

/**
 * Machine-local path fields that must never be persisted in the shared index.
 * Kept as an explicit denylist as well as an allowlist below, so a future field
 * addition cannot silently leak a local path.
 */
export const SENSITIVE_ENTRY_FIELDS = Object.freeze([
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
]);

/**
 * Fields copied into a persisted entry. Anything else on the raw object is dropped.
 */
export const INDEX_ENTRY_FIELDS = Object.freeze([
  'provider',
  'sessionId',
  'title',
  'workspaceRoot',
  'workspaceRoots',
  'metadataComplete',
  'workspaceSummaryKey',
  'turnCount',
  'firstTurnAt',
  'lastTurnAt',
  'sourceFingerprint',
  'sourceMtimeMs',
  'sourceSize',
  'sourceFormat',
  'exporterVersion',
  'status',
  'reasonCode',
  'retryable',
  'searchable',
  'indexedAt',
]);

/** Status assumed when a raw entry carries an unknown/missing status. */
export const DEFAULT_ENTRY_STATUS = 'degraded';

/** Default batch trigger size for `createBatchIndexCommitter()`. */
export const DEFAULT_BATCH_MAX_SIZE = 50;

/** Default auto-flush interval for `createBatchIndexCommitter()`, in ms. */
export const DEFAULT_BATCH_FLUSH_INTERVAL_MS = 2_000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function asString(value, fallback = '') {
  if (value == null) return fallback;
  return String(value).trim();
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function asNullableString(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/**
 * Normalize an entry's multi-root list: trimmed, de-duplicated by canonical
 * workspace path, authoritative order kept.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeRootList(value) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const text = asNullableString(item);
    if (text === null) continue;
    const key = normalizeWorkspacePath(text) || text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/**
 * Merge the legacy single root into the authoritative root list (and derive a
 * primary root when only the list is present).
 *
 * @param {unknown} workspaceRoot
 * @param {unknown} workspaceRoots
 * @returns {{ workspaceRoot: string | null, workspaceRoots: string[] }}
 */
function normalizeEntryWorkspaceRoots(workspaceRoot, workspaceRoots) {
  const primary = asNullableString(workspaceRoot);
  const roots = normalizeRootList(workspaceRoots);
  if (primary !== null) {
    const key = normalizeWorkspacePath(primary) || primary.toLowerCase();
    const present = roots.some((root) => (normalizeWorkspacePath(root) || root.toLowerCase()) === key);
    if (!present) roots.unshift(primary);
  }
  return { workspaceRoot: primary ?? roots[0] ?? null, workspaceRoots: roots };
}

/**
 * Whether two stored entries describe the same multi-root attribution.
 *
 * @param {Record<string, any>} left
 * @param {Record<string, any>} right
 * @returns {boolean}
 */
function sameWorkspaceMetadata(left, right) {
  const leftRoots = Array.isArray(left.workspaceRoots) ? left.workspaceRoots : [];
  const rightRoots = Array.isArray(right.workspaceRoots) ? right.workspaceRoots : [];
  if (leftRoots.length !== rightRoots.length) return false;
  for (let index = 0; index < leftRoots.length; index += 1) {
    if (normalizeWorkspacePath(leftRoots[index]) !== normalizeWorkspacePath(rightRoots[index])) return false;
  }
  if ((left.metadataComplete ?? undefined) !== (right.metadataComplete ?? undefined)) return false;
  if ((left.workspaceSummaryKey ?? null) !== (right.workspaceSummaryKey ?? null)) return false;
  return true;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function asNumber(value, fallback) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function asIsoString(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : text;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return null;
}

/**
 * Validate/normalize a product id.
 *
 * @param {unknown} product
 * @returns {'tri' | 'dual'}
 */
export function assertProduct(product) {
  const value = asString(product).toLowerCase();
  if (!INDEX_PRODUCTS.includes(value)) {
    const error = /** @type {any} */ (
      new RangeError(`invalid index product ${JSON.stringify(product)}; expected one of ${INDEX_PRODUCTS.join(', ')}`)
    );
    error.code = 'INVALID_PRODUCT';
    error.product = product;
    throw error;
  }
  return /** @type {'tri' | 'dual'} */ (value);
}

/**
 * Validate/normalize the archive root.
 *
 * @param {unknown} archiveRoot
 * @returns {string}
 */
export function assertArchiveRoot(archiveRoot) {
  const value = asString(archiveRoot);
  if (value === '') {
    const error = /** @type {any} */ (new TypeError('archiveRoot must be a non-empty string'));
    error.code = 'INVALID_ARCHIVE_ROOT';
    throw error;
  }
  return canonicalLockPath(value);
}

/**
 * Resolve the three product-scoped paths plus the directory.
 *
 * @param {string} archiveRoot
 * @param {'tri' | 'dual'} product
 * @returns {{ archiveRoot: string, product: 'tri' | 'dual', dir: string, indexPath: string, backupPath: string, lockPath: string }}
 */
export function resolveIndexPaths(archiveRoot, product) {
  const root = assertArchiveRoot(archiveRoot);
  const resolvedProduct = assertProduct(product);
  const dir = path.join(root, INDEX_DIR_NAME, resolvedProduct);
  const indexPath = path.join(dir, INDEX_FILE_NAME);
  return {
    archiveRoot: root,
    product: resolvedProduct,
    dir,
    indexPath,
    backupPath: path.join(dir, INDEX_BACKUP_NAME),
    lockPath: path.join(dir, INDEX_LOCK_NAME),
  };
}

/**
 * Compose the stable entry key.
 *
 * @param {unknown} provider
 * @param {unknown} sessionId
 * @returns {string}
 */
export function indexEntryKey(provider, sessionId) {
  return `${asString(provider)}:${asString(sessionId)}`;
}

/**
 * Build the empty document used for a missing index file.
 *
 * @param {'tri' | 'dual'} product
 * @returns {{ schemaVersion: number, product: 'tri' | 'dual', revision: number, updatedAt: string, entries: Record<string, any> }}
 */
export function createEmptyIndex(product) {
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    product: assertProduct(product),
    revision: 0,
    updatedAt: new Date(0).toISOString(),
    entries: {},
  };
}

// ---------------------------------------------------------------------------
// Entry normalization
// ---------------------------------------------------------------------------

/**
 * Normalize one raw entry into the frozen persisted shape.
 *
 * Internal machine paths (`sourcePath`, `dialoguePath`, `manifestPath`, ...) are
 * explicitly dropped: the index is a metadata catalogue, not a path registry.
 *
 * @param {Record<string, unknown>} raw
 * @returns {{ key: string, entry: Record<string, any> }}
 */
export function normalizeIndexEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('index entry must be an object');
  }
  const provider = asString(raw.provider);
  const sessionId = asString(raw.sessionId);
  if (provider === '') throw new TypeError('index entry requires a provider');
  if (sessionId === '') throw new TypeError('index entry requires a sessionId');

  const rawStatus = asString(raw.status).toLowerCase();
  const status = INDEX_ENTRY_STATUSES.includes(rawStatus) ? rawStatus : DEFAULT_ENTRY_STATUS;
  const turnCountRaw = asNumber(raw.turnCount, 0);
  const turnCount = Number.isFinite(turnCountRaw) ? Math.max(0, Math.trunc(turnCountRaw)) : 0;
  const indexedAt = asIsoString(raw.indexedAt) ?? new Date().toISOString();
  const workspace = normalizeEntryWorkspaceRoots(raw.workspaceRoot, raw.workspaceRoots);
  const metadataComplete =
    raw.metadataComplete === true ? true : raw.metadataComplete === false ? false : undefined;

  /** @type {Record<string, any>} */
  const entry = {
    provider,
    sessionId,
    title: asString(raw.title),
    workspaceRoot: workspace.workspaceRoot,
    workspaceRoots: workspace.workspaceRoots,
    ...(metadataComplete === undefined ? {} : { metadataComplete }),
    ...(/^[a-f0-9]{64}$/.test(raw.workspaceSummaryKey ?? '') ? { workspaceSummaryKey: raw.workspaceSummaryKey } : {}),
    turnCount,
    firstTurnAt: asIsoString(raw.firstTurnAt),
    lastTurnAt: asIsoString(raw.lastTurnAt),
    sourceFingerprint: asNullableString(raw.sourceFingerprint),
    sourceMtimeMs: raw.sourceMtimeMs == null ? null : asNumber(raw.sourceMtimeMs, 0),
    sourceSize: raw.sourceSize == null ? null : asNumber(raw.sourceSize, 0),
    sourceFormat: asString(raw.sourceFormat),
    exporterVersion: asString(raw.exporterVersion),
    status,
    reasonCode: asNullableString(raw.reasonCode),
    retryable: raw.retryable === undefined ? status === 'degraded' || status === 'error' : Boolean(raw.retryable),
    searchable: raw.searchable === undefined ? status === 'ok' || status === 'empty' : Boolean(raw.searchable),
    indexedAt,
  };

  // Belt and braces: an allowlist copy plus a hard denylist of path fields.
  for (const field of SENSITIVE_ENTRY_FIELDS) {
    if (field in entry) delete entry[field];
  }
  for (const field of Object.keys(entry)) {
    if (!INDEX_ENTRY_FIELDS.includes(field)) delete entry[field];
  }

  return { key: indexEntryKey(provider, sessionId), entry };
}

/**
 * Re-normalize an entry read from disk, tolerating legacy/partial shapes.
 *
 * @param {unknown} raw
 * @param {string} [fallbackKey]
 * @returns {{ key: string, entry: Record<string, any> } | null}
 */
function normalizeStoredEntry(raw, fallbackKey) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  try {
    return normalizeIndexEntry(/** @type {Record<string, unknown>} */ (raw));
  } catch {
    if (!fallbackKey) return null;
    const separator = fallbackKey.indexOf(':');
    if (separator <= 0) return null;
    try {
      return normalizeIndexEntry({
        ...(/** @type {Record<string, unknown>} */ (raw)),
        provider: fallbackKey.slice(0, separator),
        sessionId: fallbackKey.slice(separator + 1),
      });
    } catch {
      return null;
    }
  }
}

/**
 * Whether `candidate` should replace `existing` on disk.
 *
 * Newest-wins by `indexedAt`, tie-broken by `sourceMtimeMs`, so an older scan
 * finishing late can never clobber a newer commit for the same key.
 *
 * @param {Record<string, any>} existing
 * @param {Record<string, any>} candidate
 * @returns {boolean}
 */
export function shouldReplaceEntry(existing, candidate) {
  if (!existing) return true;
  const existingAt = Date.parse(String(existing.indexedAt ?? '')) || 0;
  const candidateAt = Date.parse(String(candidate.indexedAt ?? '')) || 0;
  if (candidateAt !== existingAt) return candidateAt > existingAt;
  const existingMtime = asNumber(existing.sourceMtimeMs, -1);
  const candidateMtime = asNumber(candidate.sourceMtimeMs, -1);
  if (candidateMtime !== existingMtime) return candidateMtime > existingMtime;
  // Same timestamp and same mtime: allow replacement when fingerprint, status,
  // or exporterVersion changed (e.g. degraded -> ok recovery within the same tick).
  if (existing.sourceFingerprint !== candidate.sourceFingerprint) return true;
  if (existing.status !== candidate.status) return true;
  if (existing.exporterVersion !== candidate.exporterVersion) return true;
  if (!sameWorkspaceMetadata(existing, candidate)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/**
 * Normalize a whole parsed document.
 *
 * @param {unknown} parsed
 * @param {'tri' | 'dual'} product
 * @returns {{ index: Record<string, any>, entryCount: number, dropped: number, schemaMismatch: boolean }}
 */
function normalizeDocument(parsed, product) {
  const base = createEmptyIndex(product);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { index: base, entryCount: 0, dropped: 0, schemaMismatch: false };
  }
  const doc = /** @type {Record<string, any>} */ (parsed);
  const schemaMismatch = doc.schemaVersion !== INDEX_SCHEMA_VERSION;
  /** @type {Record<string, any>} */
  const entries = {};
  let entryCount = 0;
  let dropped = 0;
  const rawEntries = doc.entries && typeof doc.entries === 'object' && !Array.isArray(doc.entries) ? doc.entries : {};
  for (const [key, value] of Object.entries(rawEntries)) {
    const normalized = normalizeStoredEntry(value, key);
    if (!normalized) {
      dropped += 1;
      continue;
    }
    entries[normalized.key] = normalized.entry;
    entryCount += 1;
  }
  return {
    index: {
      schemaVersion: INDEX_SCHEMA_VERSION,
      product,
      revision: Math.max(0, Math.trunc(asNumber(doc.revision, 0))),
      updatedAt: asIsoString(doc.updatedAt) ?? base.updatedAt,
      entries,
    },
    entryCount,
    dropped,
    schemaMismatch,
  };
}

/**
 * Read + parse one JSON file, distinguishing "missing" from "corrupt".
 *
 * @param {string} filePath
 * @returns {Promise<{ status: 'ok' | 'missing' | 'corrupt', parsed?: unknown }>}
 */
async function readJsonFile(filePath) {
  let raw;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error)?.code;
    if (code === 'ENOENT') return { status: 'missing' };
    // A Windows transient lock on the reader surfaces as EPERM/EBUSY: treat as corrupt
    // so the caller can fall back to the backup instead of throwing.
    return { status: 'corrupt' };
  }
  try {
    return { status: 'ok', parsed: JSON.parse(raw) };
  } catch {
    return { status: 'corrupt' };
  }
}

/**
 * Read the product index, falling back to the backup when the primary is corrupt.
 *
 * Never throws for a missing/corrupt file. Metadata about the read is attached to
 * the returned document: `source` (`primary` | `backup` | `empty`),
 * `recoveredFromBackup`, `primaryCorrupt`, `schemaMismatch`, `droppedEntries`.
 *
 * @param {{ archiveRoot: string, product: 'tri' | 'dual' }} options
 * @returns {Promise<Record<string, any>>}
 */
export async function readIndex(options) {
  const paths = resolveIndexPaths(options.archiveRoot, options.product);

  const primary = await readJsonFile(paths.indexPath);
  if (primary.status === 'ok') {
    const normalized = normalizeDocument(primary.parsed, paths.product);
    return {
      ...normalized.index,
      source: 'primary',
      recoveredFromBackup: false,
      primaryCorrupt: false,
      schemaMismatch: normalized.schemaMismatch,
      droppedEntries: normalized.dropped,
    };
  }

  if (primary.status === 'missing') {
    // A missing primary may still leave a usable backup (crash between unlink+rename
    // never happens here, but a manual delete might).
    const backupOnMissing = await readJsonFile(paths.backupPath);
    if (backupOnMissing.status === 'ok') {
      const normalized = normalizeDocument(backupOnMissing.parsed, paths.product);
      return {
        ...normalized.index,
        source: 'backup',
        recoveredFromBackup: true,
        primaryCorrupt: false,
        schemaMismatch: normalized.schemaMismatch,
        droppedEntries: normalized.dropped,
      };
    }
    const empty = createEmptyIndex(paths.product);
    return {
      ...empty,
      source: 'empty',
      recoveredFromBackup: false,
      primaryCorrupt: false,
      schemaMismatch: false,
      droppedEntries: 0,
    };
  }

  // Primary is corrupt: recover from the backup when possible.
  const backup = await readJsonFile(paths.backupPath);
  if (backup.status === 'ok') {
    const normalized = normalizeDocument(backup.parsed, paths.product);
    return {
      ...normalized.index,
      source: 'backup',
      recoveredFromBackup: true,
      primaryCorrupt: true,
      schemaMismatch: normalized.schemaMismatch,
      droppedEntries: normalized.dropped,
    };
  }
  const empty = createEmptyIndex(paths.product);
  return {
    ...empty,
    source: 'empty',
    recoveredFromBackup: false,
    primaryCorrupt: true,
    schemaMismatch: false,
    droppedEntries: 0,
  };
}

/**
 * Read the index *without* taking the lock. Callers must already hold it.
 *
 * @param {{ archiveRoot: string, product: 'tri' | 'dual' }} options
 * @returns {Promise<Record<string, any>>}
 */
async function readIndexUnlocked(options) {
  return readIndex(options);
}

/**
 * Serialize one document to its canonical on-disk text.
 *
 * @param {Record<string, any>} index
 * @returns {string}
 */
export function serializeIndex(index) {
  const doc = {
    schemaVersion: INDEX_SCHEMA_VERSION,
    product: index.product,
    revision: index.revision,
    updatedAt: index.updatedAt,
    entries: index.entries ?? {},
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Overwrite the whole index document. Only intended for seeding/migration; the
 * normal path is `commitIndexDelta()`.
 *
 * @param {{ archiveRoot: string, product: 'tri' | 'dual', index?: Record<string, any>, entries?: Record<string, any>, revision?: number, renameImpl?: Function, lockOptions?: object }} options
 * @returns {Promise<{ indexPath: string, revision: number, entries: number }>}
 */
export async function writeIndex(options) {
  const paths = resolveIndexPaths(options.archiveRoot, options.product);
  const doc = {
    schemaVersion: INDEX_SCHEMA_VERSION,
    product: paths.product,
    revision: Math.max(0, Math.trunc(asNumber(options.revision ?? options.index?.revision, 0))),
    updatedAt: asIsoString(options.index?.updatedAt) ?? new Date().toISOString(),
    entries: (options.entries ?? options.index?.entries) ?? {},
  };
  await fsp.mkdir(paths.dir, { recursive: true });
  await withFileLock(
    paths.lockPath,
    async () =>
      atomicWriteFile(paths.indexPath, serializeIndex(doc), {
        backupPath: paths.backupPath,
        renameImpl: typeof options.renameImpl === 'function' ? options.renameImpl : undefined,
      }),
    options.lockOptions ?? {},
  );
  return { indexPath: paths.indexPath, revision: doc.revision, entries: Object.keys(doc.entries).length };
}

// ---------------------------------------------------------------------------
// Short-lock incremental commit
// ---------------------------------------------------------------------------

/**
 * Merge `upserts` / `deletes` into the live on-disk index under a short-held lock.
 *
 * Never writes a whole stale snapshot: the lock is taken, the document is re-read,
 * the delta is merged, `revision` bumps by one, then one atomic rename publishes it.
 *
 * @param {{
 *   archiveRoot: string,
 *   product: 'tri' | 'dual',
 *   upserts?: Array<Record<string, any>>,
 *   deletes?: Array<string | { provider?: string, sessionId?: string, key?: string }>,
 *   expectedFingerprints?: Record<string, string | null>,
 *   renameImpl?: (from: string, to: string) => Promise<void>,
 *   lockOptions?: object,
 * }} options
 * @returns {Promise<{
 *   product: 'tri' | 'dual',
 *   revision: number,
 *   updatedAt: string,
 *   added: number,
 *   updated: number,
 *   unchanged: number,
 *   deleted: number,
 *   conflicts: string[],
 *   skipped: string[],
 *   entries: number,
 *   recoveredFromBackup: boolean,
 * }>}
 */
export async function commitIndexDelta(options) {
  const paths = resolveIndexPaths(options.archiveRoot, options.product);

  /** @type {Array<{ key: string, entry: Record<string, any> }>} */
  const upserts = [];
  for (const raw of options.upserts ?? []) {
    upserts.push(normalizeIndexEntry(raw));
  }

  /** @type {string[]} */
  const deletes = [];
  for (const raw of options.deletes ?? []) {
    if (raw == null) continue;
    if (typeof raw === 'string') {
      const key = raw.trim();
      if (key !== '') deletes.push(key);
      continue;
    }
    if (typeof raw === 'object') {
      if (typeof raw.key === 'string' && raw.key.trim() !== '') {
        deletes.push(raw.key.trim());
        continue;
      }
      if (raw.provider != null && raw.sessionId != null) {
        deletes.push(indexEntryKey(raw.provider, raw.sessionId));
      }
    }
  }

  const expected = options.expectedFingerprints && typeof options.expectedFingerprints === 'object'
    ? options.expectedFingerprints
    : null;

  await fsp.mkdir(paths.dir, { recursive: true });

  return withFileLock(
    paths.lockPath,
    async () => {
      const disk = await readIndexUnlocked({ archiveRoot: paths.archiveRoot, product: paths.product });
      /** @type {Record<string, any>} */
      const entries = { ...(disk.entries ?? {}) };

      let added = 0;
      let updated = 0;
      let unchanged = 0;
      /** @type {string[]} */
      const conflicts = [];
      /** @type {string[]} */
      const skipped = [];

      for (const { key, entry } of upserts) {
        const existing = entries[key];
        if (expected && Object.prototype.hasOwnProperty.call(expected, key)) {
          const wanted = expected[key] ?? null;
          const currentFingerprint = existing ? existing.sourceFingerprint ?? null : null;
          if (existing && currentFingerprint !== wanted) {
            conflicts.push(key);
          }
        }
        if (!shouldReplaceEntry(existing, entry)) {
          // The disk copy is newer (a different scan finished first): keep it.
          if (existing && existing.sourceFingerprint !== entry.sourceFingerprint) skipped.push(key);
          else unchanged += 1;
          continue;
        }
        if (existing) {
          if (
            existing.sourceFingerprint === entry.sourceFingerprint &&
            existing.exporterVersion === entry.exporterVersion &&
            existing.status === entry.status &&
            existing.turnCount === entry.turnCount &&
            existing.title === entry.title &&
            sameWorkspaceMetadata(existing, entry)
          ) {
            unchanged += 1;
            continue;
          }
          updated += 1;
        } else {
          added += 1;
        }
        entries[key] = entry;
      }

      let deleted = 0;
      for (const key of deletes) {
        if (Object.prototype.hasOwnProperty.call(entries, key)) {
          delete entries[key];
          deleted += 1;
        }
      }

      const nextRevision = Math.max(0, Math.trunc(asNumber(disk.revision, 0))) + 1;
      const updatedAt = new Date().toISOString();
      const doc = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        product: paths.product,
        revision: nextRevision,
        updatedAt,
        entries,
      };

      // Only refresh the backup from a healthy primary. If this commit is healing a
      // corrupt/missing primary, the live file is not a known-good snapshot and must
      // not be allowed to clobber the last valid backup.
      const refreshBackup = disk.source === 'primary';

      await atomicWriteFile(paths.indexPath, serializeIndex(doc), {
        backupPath: refreshBackup ? paths.backupPath : undefined,
        renameImpl: typeof options.renameImpl === 'function' ? options.renameImpl : undefined,
      });

      return {
        product: paths.product,
        revision: nextRevision,
        updatedAt,
        added,
        updated,
        unchanged,
        deleted,
        conflicts,
        skipped,
        entries: Object.keys(entries).length,
        recoveredFromBackup: Boolean(disk.recoveredFromBackup),
      };
    },
    options.lockOptions ?? {},
  );
}

// ---------------------------------------------------------------------------
// Batched committer
// ---------------------------------------------------------------------------

/**
 * Coalesce many entry updates into few `commitIndexDelta()` calls.
 *
 * `flush()` calls are serialized through one promise chain, so two concurrent
 * flushes cannot interleave read-modify-write cycles or lose queued work. A flush
 * timer fires every `flushIntervalMs`; the pending queue is flushed immediately
 * once it reaches `maxBatchSize`.
 *
 * @param {{
 *   archiveRoot: string,
 *   product: 'tri' | 'dual',
 *   maxBatchSize?: number,
 *   flushIntervalMs?: number,
 *   renameImpl?: (from: string, to: string) => Promise<void>,
 *   lockOptions?: object,
 *   onError?: (error: unknown) => void,
 *   autoStart?: boolean,
 * }} options
 * @returns {{
 *   enqueueUpsert: (entry: Record<string, unknown>) => number,
 *   enqueueDelete: (key: string | { provider?: string, sessionId?: string, key?: string }) => number,
 *   pendingSize: () => number,
 *   flush: () => Promise<Record<string, any> | null>,
 *   close: (options?: { flush?: boolean }) => Promise<Record<string, any> | null>,
 *   lastError: () => unknown,
 *   isClosed: () => boolean,
 * }}
 */
export function createBatchIndexCommitter(options) {
  const paths = resolveIndexPaths(options.archiveRoot, options.product);
  const maxBatchSize =
    Number.isFinite(options.maxBatchSize) && Number(options.maxBatchSize) > 0
      ? Math.floor(Number(options.maxBatchSize))
      : DEFAULT_BATCH_MAX_SIZE;
  const flushIntervalMs =
    Number.isFinite(options.flushIntervalMs) && Number(options.flushIntervalMs) >= 0
      ? Math.floor(Number(options.flushIntervalMs))
      : DEFAULT_BATCH_FLUSH_INTERVAL_MS;

  /** @type {Map<string, Record<string, any>>} */
  let pendingUpserts = new Map();
  /** @type {Set<string>} */
  let pendingDeletes = new Set();

  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();
  let closed = false;
  let lastError = null;
  let timer = null;

  const pendingSize = () => pendingUpserts.size + pendingDeletes.size;

  const commitOnce = async () => {
    if (pendingUpserts.size === 0 && pendingDeletes.size === 0) return null;
    const upserts = [...pendingUpserts.values()];
    const deletes = [...pendingDeletes.values()];
    // Snapshot-and-clear before awaiting, so entries enqueued during the commit
    // land in the next batch instead of being dropped.
    pendingUpserts = new Map();
    pendingDeletes = new Set();
    return commitIndexDelta({
      archiveRoot: paths.archiveRoot,
      product: paths.product,
      upserts,
      deletes,
      renameImpl: options.renameImpl,
      lockOptions: options.lockOptions,
    });
  };

  /**
   * Serialize every flush through one chain.
   *
   * @returns {Promise<Record<string, any> | null>}
   */
  const flush = () => {
    const run = chain.then(commitOnce, commitOnce);
    chain = run.catch(() => undefined);
    return run.catch((error) => {
      lastError = error;
      try {
        options.onError?.(error);
      } catch {
        /* never mask the original failure */
      }
      throw error;
    });
  };

  const scheduleFlush = () => {
    flush().catch(() => undefined);
  };

  const onEnqueue = () => {
    if (pendingSize() >= maxBatchSize) scheduleFlush();
  };

  if (flushIntervalMs > 0 && options.autoStart !== false) {
    timer = setInterval(() => {
      if (pendingSize() > 0) scheduleFlush();
    }, flushIntervalMs);
    // Never keep the process alive just for the flush timer.
    if (typeof timer === 'object' && timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    /**
     * @param {Record<string, unknown>} entry
     * @returns {number} queue size after enqueue
     */
    enqueueUpsert(entry) {
      const normalized = normalizeIndexEntry(entry);
      pendingUpserts.set(normalized.key, normalized.entry);
      pendingDeletes.delete(normalized.key);
      onEnqueue();
      return pendingSize();
    },

    /**
     * @param {string | { provider?: string, sessionId?: string, key?: string }} key
     * @returns {number} queue size after enqueue
     */
    enqueueDelete(key) {
      let resolved = '';
      if (typeof key === 'string') resolved = key.trim();
      else if (key && typeof key === 'object') {
        if (typeof key.key === 'string' && key.key.trim() !== '') resolved = key.key.trim();
        else if (key.provider != null && key.sessionId != null) resolved = indexEntryKey(key.provider, key.sessionId);
      }
      if (resolved === '') throw new TypeError('enqueueDelete requires a key, or provider + sessionId');
      pendingDeletes.add(resolved);
      pendingUpserts.delete(resolved);
      onEnqueue();
      return pendingSize();
    },

    pendingSize,

    flush,

    /**
     * @param {{ flush?: boolean }} [closeOptions]
     * @returns {Promise<Record<string, any> | null>}
     */
    async close(closeOptions = {}) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      closed = true;
      if (closeOptions.flush === false) return null;
      return flush();
    },

    lastError: () => lastError,
    isClosed: () => closed,
  };
}

export default {
  INDEX_SCHEMA_VERSION,
  INDEX_PRODUCTS,
  INDEX_ENTRY_STATUSES,
  SENSITIVE_ENTRY_FIELDS,
  INDEX_ENTRY_FIELDS,
  DEFAULT_BATCH_MAX_SIZE,
  DEFAULT_BATCH_FLUSH_INTERVAL_MS,
  resolveIndexPaths,
  assertProduct,
  assertArchiveRoot,
  indexEntryKey,
  createEmptyIndex,
  normalizeIndexEntry,
  shouldReplaceEntry,
  readIndex,
  serializeIndex,
  writeIndex,
  commitIndexDelta,
  createBatchIndexCommitter,
};
