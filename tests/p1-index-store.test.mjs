/**
 * P1 index-store + dialogue-lock contract tests.
 *
 * ZERO npm dependencies. `node:test` + `node:assert/strict` only.
 * No child processes, no network, no model. Every case runs under its own
 * `fs.mkdtempSync(os.tmpdir())` sandbox and shuts down its committer.
 *
 * Run with:
 *   node --test --test-isolation=none tests/p1-index-store.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STALE_MS,
  acquireFileLock,
  atomicWriteFile,
  canonicalLockPath,
  isLockTimeoutError,
  releaseFileLock,
  withFileLock,
  withOrderedLocks,
} from '../dsh-plugin/lib/core/dialogue-lock.mjs';

import {
  INDEX_PRODUCTS,
  INDEX_SCHEMA_VERSION,
  SENSITIVE_ENTRY_FIELDS,
  commitIndexDelta,
  createBatchIndexCommitter,
  createEmptyIndex,
  indexEntryKey,
  normalizeIndexEntry,
  readIndex,
  resolveIndexPaths,
  writeIndex,
} from '../dsh-plugin/lib/core/dialogue-index-store.mjs';

// ---------------------------------------------------------------------------
// Sandbox helpers
// ---------------------------------------------------------------------------

const sandboxes = new Set();

test.after(() => {
  for (const dir of sandboxes) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  sandboxes.clear();
});

/**
 * @param {string} label
 * @returns {string}
 */
function makeSandbox(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p1c-${label}-`));
  sandboxes.add(dir);
  return dir;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Recursively list every file under `dir`.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/**
 * @param {string} filePath
 * @returns {Record<string, any>}
 */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Build a raw upsert payload.
 *
 * @param {string} sessionId
 * @param {Partial<Record<string, any>>} [overrides]
 * @returns {Record<string, any>}
 */
function entry(sessionId, overrides = {}) {
  return {
    provider: 'agy',
    sessionId,
    title: `session ${sessionId}`,
    workspaceRoot: '/work/sample-bridge-repo',
    turnCount: 3,
    firstTurnAt: '2026-12-14T00:00:00.000Z',
    lastTurnAt: '2026-12-14T00:10:00.000Z',
    sourceFingerprint: `fp-${sessionId}`,
    sourceMtimeMs: 1_700_000_000_000,
    sourceSize: 1024,
    sourceFormat: 'markdown',
    exporterVersion: '1.0.0',
    status: 'ok',
    reasonCode: null,
    retryable: false,
    searchable: true,
    indexedAt: '2026-12-14T00:20:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Path isolation + document shape
// ---------------------------------------------------------------------------

test('resolveIndexPaths keeps tri and dual in separate product directories', () => {
  const root = makeSandbox('paths');
  const tri = resolveIndexPaths(root, 'tri');
  const dual = resolveIndexPaths(root, 'dual');

  assert.equal(tri.product, 'tri');
  assert.equal(tri.dir, path.join(path.resolve(root), 'indexes', 'tri'));
  assert.equal(tri.indexPath, path.join(tri.dir, 'library-index.json'));
  assert.equal(tri.backupPath, path.join(tri.dir, 'library-index.json.bak'));
  assert.equal(tri.lockPath, path.join(tri.dir, 'library-index.json.lock'));

  assert.equal(dual.dir, path.join(path.resolve(root), 'indexes', 'dual'));
  assert.notEqual(tri.indexPath, dual.indexPath);
  assert.notEqual(tri.lockPath, dual.lockPath);

  assert.deepEqual([...INDEX_PRODUCTS], ['tri', 'dual']);
  assert.equal(INDEX_SCHEMA_VERSION, 1);
  assert.equal(Object.isFrozen(INDEX_PRODUCTS), true);

  assert.throws(() => resolveIndexPaths(root, 'quad'), (error) => {
    assert.equal(error.code, 'INVALID_PRODUCT');
    return true;
  });
  assert.throws(() => resolveIndexPaths('', 'tri'), (error) => {
    assert.equal(error.code, 'INVALID_ARCHIVE_ROOT');
    return true;
  });
});

test('readIndex returns the empty schemaVersion 1 document when nothing exists yet', async () => {
  const root = makeSandbox('empty');
  const index = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.product, 'tri');
  assert.equal(index.revision, 0);
  assert.deepEqual(index.entries, {});
  assert.equal(index.source, 'empty');
  assert.equal(index.recoveredFromBackup, false);

  const fresh = createEmptyIndex('dual');
  assert.equal(fresh.schemaVersion, 1);
  assert.equal(fresh.revision, 0);
  assert.deepEqual(fresh.entries, {});
});

// ---------------------------------------------------------------------------
// 2. Concurrent incremental merge — no lost updates
// ---------------------------------------------------------------------------

test('concurrent commitIndexDelta on different keys keeps every entry and revision', async () => {
  const root = makeSandbox('concurrent-distinct');
  const writers = 10;

  await Promise.all(
    Array.from({ length: writers }, (_unused, index) =>
      commitIndexDelta({
        archiveRoot: root,
        product: 'tri',
        upserts: [entry(`s${index}`)],
      }),
    ),
  );

  const index = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(Object.keys(index.entries).length, writers);
  assert.equal(index.revision, writers, 'each commit is one revision under the lock');
  for (let index_ = 0; index_ < writers; index_ += 1) {
    assert.ok(index.entries[indexEntryKey('agy', `s${index_}`)], `s${index_} survived the merge`);
  }

  // The on-disk document must still be a single valid JSON file.
  const paths = resolveIndexPaths(root, 'tri');
  const onDisk = readJson(paths.indexPath);
  assert.equal(onDisk.schemaVersion, 1);
  assert.equal(Object.keys(onDisk.entries).length, writers);
});

test('concurrent commitIndexDelta on the same key never regresses to an older indexedAt', async () => {
  const root = makeSandbox('concurrent-same');
  const key = indexEntryKey('agy', 'shared');

  const payloads = Array.from({ length: 8 }, (_unused, index) =>
    entry('shared', {
      indexedAt: new Date(Date.UTC(2026, 11, 14, 0, 0, index)).toISOString(),
      sourceFingerprint: `fp-${index}`,
    }),
  );

  // Fire in a deliberately scrambled order to prove the merge is order independent.
  const order = [3, 0, 7, 1, 6, 2, 5, 4];
  await Promise.all(
    order.map((index) =>
      commitIndexDelta({
        archiveRoot: root,
        product: 'tri',
        upserts: [payloads[index]],
      }),
    ),
  );

  const index = await readIndex({ archiveRoot: root, product: 'tri' });
  const stored = index.entries[key];
  assert.ok(stored, 'entry exists');
  assert.equal(stored.sourceFingerprint, 'fp-7', 'newest indexedAt wins regardless of commit order');
  assert.equal(index.revision, payloads.length, 'no commit was dropped');
  assert.equal(Object.keys(index.entries).length, 1);
});

test('commitIndexDelta applies deletes and keeps deletes out of later scans', async () => {
  const root = makeSandbox('deletes');
  const key = indexEntryKey('agy', 'gone');

  await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('gone'), entry('kept')] });
  const result = await commitIndexDelta({ archiveRoot: root, product: 'tri', deletes: [key] });
  assert.equal(result.deleted, 1);
  assert.equal(result.entries, 1);

  const index = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(index.entries[key], undefined);
  assert.ok(index.entries[indexEntryKey('agy', 'kept')]);
});

// ---------------------------------------------------------------------------
// 3. Stale lock reclaim
// ---------------------------------------------------------------------------

test('acquireFileLock reclaims an expired lock file and reports the reason', async () => {
  const root = makeSandbox('stale-expired');
  const lockPath = path.join(root, 'res.lock');

  const stale = {
    pid: 999_999,
    hostname: 'dead-host',
    token: 'stale-token',
    acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(stale)}\n`, 'utf8');

  /** @type {string[]} */
  const reasons = [];
  const handle = await acquireFileLock(lockPath, {
    timeoutMs: 2000,
    staleMs: DEFAULT_STALE_MS,
    onStaleReclaim: (info) => reasons.push(info.reason),
  });

  assert.ok(handle.token);
  assert.notEqual(handle.token, 'stale-token');
  assert.deepEqual(reasons, ['expired']);

  const payload = readJson(lockPath);
  assert.equal(payload.token, handle.token);
  assert.equal(payload.pid, process.pid);
  assert.ok(Date.parse(payload.expiresAt) > Date.now() - 1000);

  assert.equal(await releaseFileLock(handle), true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireFileLock reclaims a corrupt lock file only once it is older than staleMs', async () => {
  const root = makeSandbox('stale-corrupt');

  const agedPath = path.join(root, 'aged.lock');
  fs.writeFileSync(agedPath, '{not-json', 'utf8');
  const past = new Date(Date.now() - 90_000);
  fs.utimesSync(agedPath, past, past);

  const handle = await acquireFileLock(agedPath, { timeoutMs: 2000, staleMs: 30_000 });
  assert.ok(handle.token);
  await releaseFileLock(handle);

  const freshPath = path.join(root, 'fresh.lock');
  fs.writeFileSync(freshPath, '{not-json', 'utf8');

  await assert.rejects(
    acquireFileLock(freshPath, { timeoutMs: 120, staleMs: 30_000, pollMs: 10 }),
    (error) => {
      assert.equal(error.code, 'LOCK_TIMEOUT');
      assert.equal(isLockTimeoutError(error), true);
      assert.equal(error.timeoutMs, 120);
      return true;
    },
  );
  // The fresh corrupt lock is untouched: no over-eager theft.
  assert.equal(fs.readFileSync(freshPath, 'utf8'), '{not-json');
});

test('releaseFileLock never unlinks a lock another process re-acquired', async () => {
  const root = makeSandbox('token-check');
  const lockPath = path.join(root, 'guarded.lock');

  const handle = await acquireFileLock(lockPath, { timeoutMs: 1000 });
  // Simulate a reclaim + re-acquire by another owner (different token).
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({
      pid: 42,
      hostname: 'other-host',
      token: 'someone-else',
      acquiredAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })}\n`,
    'utf8',
  );

  assert.equal(await releaseFileLock(handle), false);
  assert.equal(readJson(lockPath).token, 'someone-else', 'foreign lock survived release');
  fs.rmSync(lockPath, { force: true });
});

test('withFileLock serializes same-process callers through the in-process queue', async () => {
  const root = makeSandbox('inproc-queue');
  const lockPath = path.join(root, 'burst.lock');
  let active = 0;
  let maxActive = 0;
  let runs = 0;

  await Promise.all(
    Array.from({ length: 12 }, () =>
      withFileLock(
        lockPath,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          runs += 1;
          await wait(5);
          active -= 1;
        },
        { timeoutMs: 5000 },
      ),
    ),
  );

  assert.equal(runs, 12);
  assert.equal(maxActive, 1, 'cross-process lock allows exactly one holder');
  assert.equal(fs.existsSync(lockPath), false, 'every holder released');
});

// ---------------------------------------------------------------------------
// 4. Fixed-order multi-lock (deadlock freedom)
// ---------------------------------------------------------------------------

test('withOrderedLocks acquires in canonical order and never deadlocks', async () => {
  const root = makeSandbox('ordered');
  const sessionLock = path.join(root, 'sessions', 's1.lock');
  const indexLock = path.join(root, 'indexes', 'tri', 'library-index.json.lock');

  // Canonical (lexicographic) order, guaranteed by the implementation.
  const canonical = [canonicalLockPath(indexLock), canonicalLockPath(sessionLock)].sort();
  const observed = [];
  const handle = await withOrderedLocks([sessionLock, indexLock, sessionLock], async () => {
    // Dedupe happened, both are held at once.
    assert.equal(fs.existsSync(canonical[0]), true);
    assert.equal(fs.existsSync(canonical[1]), true);
    observed.push('inside');
    return 'done';
  });
  assert.equal(handle, 'done');
  assert.deepEqual(observed, ['inside']);
  assert.equal(fs.existsSync(sessionLock), false);
  assert.equal(fs.existsSync(indexLock), false);

  // Opposite request orders must not deadlock or time out.
  const batches = Array.from({ length: 8 }, (_unused, index) => {
    const order = index % 2 === 0 ? [sessionLock, indexLock] : [indexLock, sessionLock];
    return withOrderedLocks(
      order,
      async () => {
        await wait(3);
        return index;
      },
      { timeoutMs: 5000 },
    );
  });

  const results = await Promise.all(batches);
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(fs.existsSync(sessionLock), false, 'all ordered locks released');
  assert.equal(fs.existsSync(indexLock), false, 'all ordered locks released');
});

test('withOrderedLocks releases already-held locks when a later acquisition times out', async () => {
  const root = makeSandbox('ordered-fail');
  const first = path.join(root, 'a.lock');
  const second = path.join(root, 'b.lock');

  // Hold `second` for the whole attempt so the pair can never be completed.
  const blocker = await acquireFileLock(second, { timeoutMs: 1000 });

  await assert.rejects(
    withOrderedLocks([first, second], async () => 'unreachable', { timeoutMs: 120, pollMs: 10 }),
    (error) => error.code === 'LOCK_TIMEOUT',
  );

  assert.equal(fs.existsSync(first), false, 'the first lock was released on failure');
  await releaseFileLock(blocker);
  assert.equal(fs.existsSync(second), false);
});

// ---------------------------------------------------------------------------
// 5. Windows rename retry / failure safety
// ---------------------------------------------------------------------------

/**
 * @param {string} code
 * @param {number} failures
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
function makeFlakyRename(code, failures) {
  let attempts = 0;
  return async (from, to) => {
    attempts += 1;
    if (attempts <= failures) {
      const error = /** @type {any} */ (new Error(`${code}: simulated transient rename failure`));
      error.code = code;
      throw error;
    }
    await fsp.rename(from, to);
  };
}

test('atomicWriteFile retries EPERM/EBUSY renames with backoff and then succeeds', async () => {
  for (const code of ['EPERM', 'EBUSY']) {
    const root = makeSandbox(`rename-${code.toLowerCase()}`);
    const target = path.join(root, 'library-index.json');
    fs.writeFileSync(target, '{"schemaVersion":1,"entries":{}}\n', 'utf8');

    const flaky = makeFlakyRename(code, 2);
    const result = await atomicWriteFile(target, '{"value":42}\n', { renameImpl: flaky, retryBaseDelayMs: 2 });

    assert.equal(result.renameAttempts, 3, `${code} retried twice then succeeded`);
    assert.equal(result.bytes, Buffer.byteLength('{"value":42}\n'));
    assert.equal(fs.readFileSync(target, 'utf8'), '{"value":42}\n');
    assert.deepEqual(
      listFiles(root).filter((file) => file.endsWith('.tmp')),
      [],
      'no temp file left behind',
    );
  }
});

test('atomicWriteFile keeps the previous file intact and cleans tmp when every rename fails', async () => {
  const root = makeSandbox('rename-exhausted');
  const target = path.join(root, 'library-index.json');
  const original = '{"schemaVersion":1,"revision":7,"entries":{"agy:keep":{"provider":"agy"}}}\n';
  fs.writeFileSync(target, original, 'utf8');
  const before = fs.statSync(target);

  let attempts = 0;
  const alwaysBusy = async () => {
    attempts += 1;
    const error = /** @type {any} */ (new Error('EBUSY: file is locked by another process'));
    error.code = 'EBUSY';
    throw error;
  };

  await assert.rejects(atomicWriteFile(target, '{"revision":8}\n', { renameImpl: alwaysBusy }), (error) => {
    assert.equal(error.code, 'EBUSY');
    assert.equal(error.renameAttempts, 7, 'initial attempt plus 6 retries');
    assert.ok(error.tmpPath.endsWith('.tmp'));
    return true;
  });

  assert.equal(attempts, 7);
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'the live file is byte-identical');
  assert.equal(fs.statSync(target).size, before.size);
  assert.deepEqual(
    listFiles(root).filter((file) => file.endsWith('.tmp')),
    [],
    'the temp file was removed',
  );
});

test('atomicWriteFile refreshes the optional backup before swapping the live file', async () => {
  const root = makeSandbox('backup-write');
  const target = path.join(root, 'library-index.json');
  const backupPath = path.join(root, 'library-index.json.bak');

  fs.writeFileSync(target, '{"revision":1}\n', 'utf8');
  await atomicWriteFile(target, '{"revision":2}\n', { backupPath });
  assert.equal(fs.readFileSync(backupPath, 'utf8'), '{"revision":1}\n');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"revision":2}\n');

  await atomicWriteFile(target, '{"revision":3}\n', { backupPath });
  assert.equal(fs.readFileSync(backupPath, 'utf8'), '{"revision":2}\n', 'backup holds the previous good file');
});

test('commitIndexDelta surfaces rename failure without damaging the existing index', async () => {
  const root = makeSandbox('commit-rename-fail');
  const paths = resolveIndexPaths(root, 'tri');

  const seeded = await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('keep-me')] });
  assert.equal(seeded.revision, 1);
  const beforeText = fs.readFileSync(paths.indexPath, 'utf8');

  const alwaysBusy = async (from, to) => {
    const error = /** @type {any} */ (new Error('EPERM: simulated Windows rename denial'));
    error.code = 'EPERM';
    throw error;
  };

  await assert.rejects(
    commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('lost-otherwise')], renameImpl: alwaysBusy }),
    (error) => error.code === 'EPERM',
  );

  assert.equal(fs.readFileSync(paths.indexPath, 'utf8'), beforeText, 'index untouched after a failed commit');
  const index = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(index.revision, 1);
  assert.equal(Object.keys(index.entries).length, 1);
  assert.ok(index.entries[indexEntryKey('agy', 'keep-me')]);
  assert.deepEqual(
    listFiles(paths.dir).filter((file) => file.endsWith('.tmp')),
    [],
    'no temp file is orphaned by the failed commit',
  );
  assert.equal(fs.existsSync(paths.lockPath), false, 'the index lock was released after the failure');
});

// ---------------------------------------------------------------------------
// 6. Corrupt primary -> backup recovery
// ---------------------------------------------------------------------------

test('readIndex falls back to the .bak file when the primary is corrupt', async () => {
  const root = makeSandbox('corrupt-fallback');
  const paths = resolveIndexPaths(root, 'tri');

  // First commit creates the primary; the second commit snapshots it into .bak.
  await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('backed-up')] });
  await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('newer')] });

  assert.equal(fs.existsSync(paths.backupPath), true, 'the backup exists after two commits');
  const backupDoc = readJson(paths.backupPath);
  assert.equal(backupDoc.revision, 1);

  fs.writeFileSync(paths.indexPath, '{"schemaVersion":1, "entries": { truncated', 'utf8');

  const recovered = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(recovered.recoveredFromBackup, true);
  assert.equal(recovered.source, 'backup');
  assert.equal(recovered.primaryCorrupt, true);
  assert.equal(recovered.revision, 1);
  assert.ok(recovered.entries[indexEntryKey('agy', 'backed-up')]);
  assert.equal(recovered.entries[indexEntryKey('agy', 'newer')], undefined);

  // A recovery must be written back cleanly on the next commit.
  const healed = await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('healed')] });
  assert.equal(healed.recoveredFromBackup, true);
  const afterHeal = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(afterHeal.source, 'primary');
  assert.equal(afterHeal.recoveredFromBackup, false);
  assert.ok(afterHeal.entries[indexEntryKey('agy', 'healed')]);
  assert.ok(afterHeal.entries[indexEntryKey('agy', 'backed-up')], 'backup entries survived the heal');
});

test('readIndex degrades gracefully when primary and backup are both corrupt', async () => {
  const root = makeSandbox('corrupt-both');
  const paths = resolveIndexPaths(root, 'tri');
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.indexPath, 'not json at all', 'utf8');
  fs.writeFileSync(paths.backupPath, '}{', 'utf8');

  const index = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.equal(index.source, 'empty');
  assert.equal(index.primaryCorrupt, true);
  assert.equal(index.revision, 0);
  assert.deepEqual(index.entries, {});
});

// ---------------------------------------------------------------------------
// 7. tri / dual isolation
// ---------------------------------------------------------------------------

test('tri and dual indexes never share files or entries', async () => {
  const root = makeSandbox('isolation');
  const tri = resolveIndexPaths(root, 'tri');
  const dual = resolveIndexPaths(root, 'dual');

  await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('tri-only')] });
  await commitIndexDelta({ archiveRoot: root, product: 'dual', upserts: [entry('dual-only')] });

  const triIndex = await readIndex({ archiveRoot: root, product: 'tri' });
  const dualIndex = await readIndex({ archiveRoot: root, product: 'dual' });

  assert.equal(triIndex.product, 'tri');
  assert.equal(dualIndex.product, 'dual');
  assert.deepEqual(Object.keys(triIndex.entries), [indexEntryKey('agy', 'tri-only')]);
  assert.deepEqual(Object.keys(dualIndex.entries), [indexEntryKey('agy', 'dual-only')]);
  assert.equal(triIndex.revision, 1);
  assert.equal(dualIndex.revision, 1);

  assert.equal(readJson(tri.indexPath).product, 'tri');
  assert.equal(readJson(dual.indexPath).product, 'dual');
  assert.equal(fs.existsSync(tri.dir), true);
  assert.equal(fs.existsSync(dual.dir), true);

  // Deleting from one product must not touch the other.
  await commitIndexDelta({ archiveRoot: root, product: 'dual', deletes: [indexEntryKey('agy', 'dual-only')] });
  const triAfter = await readIndex({ archiveRoot: root, product: 'tri' });
  assert.ok(triAfter.entries[indexEntryKey('agy', 'tri-only')]);
});

// ---------------------------------------------------------------------------
// 8. Sensitive local path fields are stripped
// ---------------------------------------------------------------------------

test('normalizeIndexEntry drops machine-local path fields from the persisted entry', () => {
  const { key, entry: normalized } = normalizeIndexEntry({
    ...entry('sensitive'),
    sourcePath: 'E:/archive/agy/sensitive/dialogue.md',
    sourcePaths: ['E:/archive/agy/sensitive/dialogue.md'],
    dialoguePath: 'E:/archive/agy/sensitive/dialogue.md',
    manifestPath: 'E:/archive/agy/sensitive/manifest.json',
    archiveRoot: 'E:/archive',
    absolutePath: 'E:/archive/agy/sensitive',
    tmpPath: 'E:/archive/x.tmp',
    backupPath: 'E:/archive/x.bak',
    indexPath: 'E:/archive/indexes/tri/library-index.json',
    lockPath: 'E:/archive/indexes/tri/library-index.json.lock',
    someFutureInternals: { deep: true },
  });

  assert.equal(key, 'agy:sensitive');
  for (const field of SENSITIVE_ENTRY_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(normalized, field), false, `${field} was dropped`);
  }
  assert.equal('someFutureInternals' in normalized, false, 'unknown fields are dropped too');
  assert.equal(normalized.dialoguePath, undefined);
  assert.equal(normalized.sourcePath, undefined);

  assert.equal(normalized.provider, 'agy');
  assert.equal(normalized.sessionId, 'sensitive');
  assert.equal(normalized.title, 'session sensitive');
  assert.equal(normalized.status, 'ok');
  assert.equal(normalized.turnCount, 3);
  assert.equal(normalized.searchable, true);
});

test('committed index files contain no local path fields', async () => {
  const root = makeSandbox('sensitive-disk');
  const paths = resolveIndexPaths(root, 'tri');

  await commitIndexDelta({
    archiveRoot: root,
    product: 'tri',
    upserts: [
      {
        ...entry('no-paths'),
        sourcePath: 'E:/archive/agy/no-paths/dialogue.md',
        dialoguePath: 'E:/archive/agy/no-paths/dialogue.md',
        manifestPath: 'E:/archive/agy/no-paths/manifest.json',
      },
    ],
  });

  const text = fs.readFileSync(paths.indexPath, 'utf8');
  for (const forbidden of ['sourcePath', 'sourcePaths', 'dialoguePath', 'manifestPath', '.md', 'no-paths/dialogue']) {
    assert.equal(text.includes(forbidden), false, `index JSON must not contain ${forbidden}`);
  }
  const doc = JSON.parse(text);
  const stored = doc.entries['agy:no-paths'];
  assert.ok(stored);
  assert.equal(stored.title, 'session no-paths');
  assert.equal(stored.status, 'ok');

  // Invalid status values are normalized into the frozen set.
  const degraded = normalizeIndexEntry(entry('bad-status', { status: 'totally-unknown' }));
  assert.equal(degraded.entry.status, 'degraded');
  assert.throws(() => normalizeIndexEntry({ sessionId: 'no-provider' }), TypeError);
});

// ---------------------------------------------------------------------------
// 9. Batch committer
// ---------------------------------------------------------------------------

test('createBatchIndexCommitter flushes the queue into a single revision', async () => {
  const root = makeSandbox('batch-basic');
  const committer = createBatchIndexCommitter({
    archiveRoot: root,
    product: 'tri',
    maxBatchSize: 50,
    flushIntervalMs: 60_000,
  });

  try {
    assert.equal(committer.pendingSize(), 0);
    committer.enqueueUpsert(entry('b1'));
    committer.enqueueUpsert(entry('b2'));
    committer.enqueueUpsert(entry('b3'));
    // Same key twice: the newer payload wins and still counts as one pending entry.
    committer.enqueueUpsert(entry('b3', { title: 'updated b3', indexedAt: '2026-12-14T01:00:00.000Z' }));
    assert.equal(committer.pendingSize(), 3);

    const flushed = await committer.flush();
    assert.ok(flushed);
    assert.equal(flushed.revision, 1);
    assert.equal(flushed.added, 3);
    assert.equal(flushed.entries, 3);
    assert.equal(committer.pendingSize(), 0);

    const index = await readIndex({ archiveRoot: root, product: 'tri' });
    assert.equal(index.revision, 1);
    assert.equal(index.entries[indexEntryKey('agy', 'b3')].title, 'updated b3');
    assert.equal(Object.keys(index.entries).length, 3);
  } finally {
    await committer.close({ flush: false });
  }
});

test('createBatchIndexCommitter flushes automatically at maxBatchSize and serializes flushes', async () => {
  const root = makeSandbox('batch-auto');
  const committer = createBatchIndexCommitter({
    archiveRoot: root,
    product: 'tri',
    maxBatchSize: 10,
    flushIntervalMs: 60_000,
  });

  try {
    for (let index = 0; index < 25; index += 1) {
      committer.enqueueUpsert(entry(`auto${index}`));
    }
    // The threshold drains the queue on a microtask; wait for it to settle.
    for (let spin = 0; spin < 100 && committer.pendingSize() > 0; spin += 1) {
      await wait(5);
    }
    assert.equal(committer.pendingSize(), 0, 'the batch threshold drained the queue eagerly');

    await committer.flush();
    const afterAuto = await readIndex({ archiveRoot: root, product: 'tri' });
    assert.equal(Object.keys(afterAuto.entries).length, 25, 'every auto-flushed entry reached disk');
    assert.ok(afterAuto.revision >= 1);
  } finally {
    await committer.close({ flush: false });
  }

  // Concurrency contract on an idle chain: exactly one of two simultaneous
  // flushes performs the commit, and neither loses queued work.
  const serialRoot = makeSandbox('batch-serialize');
  const serial = createBatchIndexCommitter({
    archiveRoot: serialRoot,
    product: 'tri',
    maxBatchSize: 50,
    flushIntervalMs: 60_000,
  });

  try {
    serial.enqueueUpsert(entry('late-1'));
    serial.enqueueUpsert(entry('late-2'));
    const [first, second] = await Promise.all([serial.flush(), serial.flush()]);

    assert.ok(first, 'the first flush committed the queued batch');
    assert.equal(second, null, 'the second flush found nothing left to commit');
    assert.equal(serial.pendingSize(), 0);
    assert.equal(await serial.flush(), null, 'a drained committer is a no-op');

    const index = await readIndex({ archiveRoot: serialRoot, product: 'tri' });
    assert.equal(Object.keys(index.entries).length, 2);
    assert.equal(index.revision, first.revision);
    assert.ok(index.entries[indexEntryKey('agy', 'late-1')]);
    assert.ok(index.entries[indexEntryKey('agy', 'late-2')]);
  } finally {
    await serial.close();
  }
});

test('createBatchIndexCommitter coalesces deletes and flushes them on close', async () => {
  const root = makeSandbox('batch-delete');
  await commitIndexDelta({ archiveRoot: root, product: 'tri', upserts: [entry('d1'), entry('d2')] });

  const committer = createBatchIndexCommitter({
    archiveRoot: root,
    product: 'tri',
    maxBatchSize: 50,
    flushIntervalMs: 60_000,
  });

  try {
    committer.enqueueDelete(indexEntryKey('agy', 'd1'));
    committer.enqueueDelete({ provider: 'agy', sessionId: 'd2' });
    assert.equal(committer.pendingSize(), 2);

    const result = await committer.close();
    assert.ok(result);
    assert.equal(result.deleted, 2);
    assert.equal(committer.isClosed(), true);

    const index = await readIndex({ archiveRoot: root, product: 'tri' });
    assert.deepEqual(Object.keys(index.entries), []);
  } finally {
    await committer.close({ flush: false });
  }
});

test('writeIndex seeds a full document for migration only', async () => {
  const root = makeSandbox('seed');
  const seeded = await writeIndex({
    archiveRoot: root,
    product: 'dual',
    revision: 3,
    entries: { 'agy:seeded': entry('seeded') },
  });
  assert.equal(seeded.revision, 3);
  assert.equal(seeded.entries, 1);

  const index = await readIndex({ archiveRoot: root, product: 'dual' });
  assert.equal(index.revision, 3);
  assert.ok(index.entries[indexEntryKey('agy', 'seeded')]);

  // A later incremental commit builds on the seeded revision.
  const merged = await commitIndexDelta({ archiveRoot: root, product: 'dual', upserts: [entry('more')] });
  assert.equal(merged.revision, 4);
});

test('lock defaults keep the documented budgets', () => {
  assert.equal(DEFAULT_LOCK_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_STALE_MS, 30_000);
});
