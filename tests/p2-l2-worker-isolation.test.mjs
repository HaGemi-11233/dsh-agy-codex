/**
 * P2-A L2 fault isolation tests.
 *
 * Covers:
 *   - worker supervisor timeout abort -> L2_WORKER_TIMEOUT
 *   - worker crash auto-restart, consecutive crash degrade + cooldown recovery
 *   - real worker_threads isolation (execute + timeout kill + rebuild)
 *   - SQLite lock -> LEDGER_LOCKED degraded/retryable + recovery
 *   - SQLite corrupt file -> safe quarantine rename + auto rebuild empty ledger
 *   - Zstd missing / timeout / crash -> stable ZSTD_DECODER_UNAVAILABLE result
 *   - Dialogue library L2 supervisor wiring + graceful degradation
 *
 * No child_process usage; every filesystem mutation is inside throwaway temp dirs.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';

import { createL2WorkerSupervisor } from '../dsh-plugin/lib/core/l2-worker-supervisor.mjs';
import {
  SqliteDeltaLedger,
  isSqliteAvailable,
} from '../dsh-plugin/lib/core/sqlite-ledger.mjs';
import {
  createZstdError,
  decodeZstdSourceResult,
  openZstdStream,
  openZstdStreamSafe,
} from '../dsh-plugin/lib/core/zstd-decoder.mjs';
import { createDialogueLibrary } from '../dsh-plugin/lib/core/dialogue-library.mjs';

const tempRoots = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failures */
    }
  }
});

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withKeepAlive(promise, ms = 3000) {
  let timer;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __watchdog: true }), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
}

function stubRegistry() {
  return {
    async discoverAll() {
      return { descriptors: [], byProvider: {}, errors: [], complete: true };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Supervisor: timeout / crash / degrade / recovery
// ---------------------------------------------------------------------------

test('supervisor: timeout aborts task and returns structured L2_WORKER_TIMEOUT', async () => {
  let aborted = false;
  const supervisor = createL2WorkerSupervisor({
    name: 'timeout-unit',
    timeoutMs: 40,
    maxRestarts: 2,
    backoffMs: 5,
    executor: (task, context) => {
      context.signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise(() => {});
    },
  });
  try {
    const startedAt = Date.now();
    const result = await supervisor.run(() => 'never');
    assert.equal(result.ok, false);
    assert.equal(result.degraded, true);
    assert.equal(result.code, 'L2_WORKER_TIMEOUT');
    assert.equal(result.retryable, true);
    assert.equal(aborted, true);
    assert.ok(Date.now() - startedAt < 2000);
    const snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.timeoutCount, 1);
    assert.equal(snapshot.degraded, false);
    assert.equal(snapshot.timeoutMs, 40);
    assert.equal(snapshot.tier, 'L2');
  } finally {
    supervisor.dispose();
  }
});

test('supervisor: crashes auto-restart, degrade past threshold, then recover after cooldown', async () => {
  let mode = 'crash';
  let degradedInfo = null;
  let recoveredInfo = null;
  const supervisor = createL2WorkerSupervisor({
    name: 'crash-unit',
    timeoutMs: 200,
    maxRestarts: 2,
    backoffMs: 5,
    cooldownMs: 70,
    executor: async () => {
      if (mode === 'crash') throw new Error('simulated worker crash');
      return 'ok';
    },
    onDegraded: (info) => {
      degradedInfo = info;
    },
    onRecovered: (info) => {
      recoveredInfo = info;
    },
  });
  try {
    const first = await supervisor.run(() => 1);
    assert.equal(first.ok, false);
    assert.equal(first.degraded, true);
    assert.equal(first.code, 'L2_WORKER_CRASHED');
    assert.equal(first.retryable, true);
    let snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.crashCount, 1);
    assert.equal(snapshot.restartCount, 1);
    assert.equal(snapshot.degraded, false);

    const second = await supervisor.run(() => 2);
    assert.equal(second.code, 'L2_WORKER_CRASHED');
    snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.crashCount, 2);
    assert.equal(snapshot.restartCount, 2);
    assert.equal(snapshot.degraded, false);

    const third = await supervisor.run(() => 3);
    assert.equal(third.code, 'L2_WORKER_CRASHED');
    snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.crashCount, 3);
    assert.equal(snapshot.degraded, true);
    assert.equal(snapshot.status, 'degraded');
    assert.ok(snapshot.circuitOpenUntil > 0);
    assert.ok(degradedInfo, 'onDegraded must fire when threshold is exceeded');
    assert.equal(degradedInfo.degraded, true);

    const blocked = await supervisor.run(() => 4);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.degraded, true);
    assert.equal(blocked.code, 'L2_WORKER_DEGRADED');
    assert.equal(blocked.retryable, true);

    mode = 'ok';
    for (let i = 0; i < 120 && recoveredInfo === null; i += 1) {
      await delay(10);
    }
    assert.ok(recoveredInfo, 'onRecovered must fire after cooldown probe');
    assert.equal(recoveredInfo.recoveredBy, 'probe');
    snapshot = supervisor.getHealthSnapshot();
    assert.equal(snapshot.degraded, false);
    assert.equal(snapshot.status, 'ready');
    assert.ok(snapshot.recoveryCount >= 1);

    const healed = await supervisor.run(() => 5);
    assert.equal(healed.ok, true);
    assert.equal(healed.result, 'ok');
  } finally {
    supervisor.dispose();
  }
});

test('supervisor: injected worker factory crash is rebuilt with backoff', async () => {
  class FakeWorker extends EventEmitter {
    constructor(mode) {
      super();
      this.mode = mode;
      this.terminated = false;
    }

    postMessage(message) {
      if (this.mode === 'crash') {
        queueMicrotask(() => {
          this.emit('exit', 1);
        });
        return;
      }
      this.emit('message', {
        type: 'result',
        id: message.id,
        ok: true,
        value: (message.task.args[0] ?? 0) * 2,
      });
    }

    terminate() {
      this.terminated = true;
      return Promise.resolve(1);
    }
  }
  let created = 0;
  const supervisor = createL2WorkerSupervisor({
    name: 'factory-unit',
    timeoutMs: 200,
    maxRestarts: 2,
    backoffMs: 5,
    workerFactory: () => {
      created += 1;
      return new FakeWorker(created === 1 ? 'crash' : 'ok');
    },
  });
  try {
    const crashed = await supervisor.run((n) => n, [3]);
    assert.equal(crashed.ok, false);
    assert.equal(crashed.code, 'L2_WORKER_CRASHED');
    assert.equal(supervisor.getHealthSnapshot().crashCount, 1);
    assert.equal(supervisor.getHealthSnapshot().restartCount, 1);

    const rebuilt = await supervisor.run((n) => n, [21]);
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.result, 42);
    assert.ok(created >= 2, 'a new worker must be created after crash');
    assert.equal(supervisor.getHealthSnapshot().degraded, false);
  } finally {
    supervisor.dispose();
  }
});

test('supervisor: real worker_threads isolation executes, times out and rebuilds', async () => {
  const supervisor = createL2WorkerSupervisor({
    name: 'thread-unit',
    timeoutMs: 120,
    maxRestarts: 2,
    backoffMs: 5,
  });
  try {
    const good = await supervisor.run((a, b) => a + b, [2, 3]);
    assert.equal(good.ok, true);
    assert.equal(good.result, 5);
    assert.equal(supervisor.getHealthSnapshot().mode, 'worker-thread');

    const hung = await supervisor.run(() => new Promise(() => {}));
    assert.equal(hung.ok, false);
    assert.equal(hung.degraded, true);
    assert.equal(hung.code, 'L2_WORKER_TIMEOUT');
    assert.equal(hung.retryable, true);

    const rebuilt = await supervisor.run((n) => n * 2, [21]);
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.result, 42);
  } finally {
    supervisor.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. SQLite ledger: lock / corruption isolation
// ---------------------------------------------------------------------------

test(
  'sqlite ledger: locked database returns LEDGER_LOCKED degraded/retryable and recovers',
  { skip: !isSqliteAvailable() },
  async () => {
    const dir = tempDir('p2-ledger-lock-');
    const dbPath = path.join(dir, 'ledger.sqlite');
    const ledger = new SqliteDeltaLedger({ dbPath, busyTimeoutMs: 30 });
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const blocker = new DatabaseSync(dbPath);
    let blockerClosed = false;
    try {
      blocker.exec('PRAGMA journal_mode = WAL;');
      blocker.exec('BEGIN IMMEDIATE;');

      const locked = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 's-lock',
        inputTokens: 10,
        outputTokens: 5,
      });
      assert.equal(locked.ok, false);
      assert.equal(locked.degraded, true);
      assert.equal(locked.code, 'LEDGER_LOCKED');
      assert.equal(locked.retryable, true);
      assert.equal(typeof locked.writeError, 'string');

      const snapshot = ledger.getHealthSnapshot();
      assert.equal(snapshot.degraded, true);
      assert.equal(snapshot.code, 'LEDGER_LOCKED');

      // WAL mode lets readers proceed while a writer holds the lock; the read
      // must never throw even though the ledger is in LEDGER_LOCKED degraded state.
      const rows = ledger.queryDeltas({ provider: 'agy' });
      assert.ok(Array.isArray(rows));
      assert.equal(rows.length, 0);

      blocker.exec('ROLLBACK;');
      blocker.close();
      blockerClosed = true;

      const healed = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 's-lock',
        inputTokens: 10,
        outputTokens: 5,
      });
      assert.equal(healed.writeError, undefined);
      assert.equal(typeof healed.id, 'number');
      const after = ledger.queryDeltas({ provider: 'agy' });
      assert.equal(after.length, 1);
      assert.equal(ledger.getHealthSnapshot().degraded, false);
    } finally {
      if (!blockerClosed) {
        try {
          blocker.close();
        } catch {
          /* ignore */
        }
      }
      ledger.close();
    }
  },
);

test(
  'sqlite ledger: corrupt file is quarantined, rebuilt empty and reports LEDGER_CORRUPTED',
  { skip: !isSqliteAvailable() },
  () => {
    const dir = tempDir('p2-ledger-corrupt-');
    const dbPath = path.join(dir, 'ledger.sqlite');
    fs.writeFileSync(dbPath, 'this is definitely not a sqlite database file');
    const ledger = new SqliteDeltaLedger({ dbPath });
    try {
      const snapshot = ledger.getHealthSnapshot();
      assert.equal(snapshot.degraded, true);
      assert.equal(snapshot.code, 'LEDGER_CORRUPTED');
      assert.ok(Array.isArray(snapshot.quarantinedPaths));
      assert.ok(snapshot.quarantinedPaths.length >= 1);

      const first = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 's-corrupt',
        inputTokens: 7,
        outputTokens: 3,
      });
      assert.equal(first.ok, false);
      assert.equal(first.degraded, true);
      assert.equal(first.code, 'LEDGER_CORRUPTED');
      assert.equal(first.retryable, true);
      assert.equal(first.recovered, true);

      const files = fs.readdirSync(dir);
      assert.ok(
        files.some((name) => name.includes('corrupted')),
        'corrupt database file must be renamed into quarantine',
      );

      const healed = ledger.recordRequestDelta({
        provider: 'agy',
        sessionId: 's-corrupt',
        inputTokens: 7,
        outputTokens: 3,
      });
      assert.equal(healed.writeError, undefined);
      assert.equal(typeof healed.id, 'number');
      const rows = ledger.queryDeltas({ sessionId: 's-corrupt' });
      assert.equal(rows.length, 1);
      assert.equal(ledger.getHealthSnapshot().degraded, false);
    } finally {
      ledger.close();
    }
  },
);

// ---------------------------------------------------------------------------
// 3. Zstd decoder: missing / timeout / crash isolation
// ---------------------------------------------------------------------------

test('zstd: missing decoder returns ZSTD_DECODER_UNAVAILABLE degraded/retryable', async () => {
  const dir = tempDir('p2-zstd-missing-');
  const file = path.join(dir, 'sample.jsonl.zstd');
  fs.writeFileSync(file, '{"a":1}\n');
  const noDecoder = { disableNative: true, disableCli: true };

  const safeOpen = await openZstdStreamSafe(file, noDecoder);
  assert.equal(safeOpen.ok, false);
  assert.equal(safeOpen.degraded, true);
  assert.equal(safeOpen.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(safeOpen.retryable, true);

  const decoded = await decodeZstdSourceResult(file, noDecoder);
  assert.equal(decoded.ok, false);
  assert.equal(decoded.degraded, true);
  assert.equal(decoded.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(decoded.retryable, true);

  const error = createZstdError('ZSTD_DECODER_UNAVAILABLE');
  assert.equal(error.ok, false);
  assert.equal(error.degraded, true);
  assert.equal(error.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(error.retryable, true);

  await assert.rejects(
    () => openZstdStream(file, noDecoder),
    (thrown) => {
      assert.equal(thrown.code, 'ZSTD_DECODER_UNAVAILABLE');
      assert.equal(thrown.status, 'degraded');
      assert.equal(thrown.retryable, true);
      return true;
    },
  );
});

test('zstd: replays bytes after a short write and enforces one budget across frames', async () => {
  const file = path.join(tempDir('zstd-multiframe-'), 'frames.jsonl.zstd');
  fs.writeFileSync(file, 'one\ntwo\nthree\n');
  // Model the native first-frame-only behavior even on Node builds without zstd.
  const zlibModule = {
    createZstdDecompress() {
      const stream = new Transform({
        transform(chunk, encoding, callback) {
          const n = chunk.indexOf(10) + 1;
          this.bytesWritten += n;
          this.push(chunk.subarray(0, n));
          if (n < chunk.length) this.push(null);
          callback();
        },
      });
      stream.bytesWritten = 0;
      return stream;
    },
  };
  const opts = { zlibModule, disableCli: true };
  const decoded = await decodeZstdSourceResult(file, opts);
  assert.equal(decoded.text, 'one\ntwo\nthree\n');
  const limited = await decodeZstdSourceResult(file, { ...opts, maxDecompressedBytes: 8 });
  assert.equal(limited.reasonCode, 'SOURCE_TOO_LARGE');
  fs.appendFileSync(file, 'invalid');
  const bad = await decodeZstdSourceResult(file, opts);
  assert.equal(bad.reasonCode, 'ZSTD_DECODE_FAILED', 'zero progress must never truncate or loop');
});

test('zstd: native concatenated frames span stream chunks and preserve UTF-8 boundaries', async t => {
  if (!zlib.createZstdDecompress || !zlib.zstdCompressSync) return t.skip('native zstd unavailable');
  const file = path.join(tempDir('zstd-native-'), 'session.v4.jsonl.zstd');
  const text = '头\n' + randomBytes(90_000).toString('base64') + '\n尾\n';
  const bytes = Buffer.from(text);
  const frames = [bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4, -4), bytes.subarray(-4)];
  fs.writeFileSync(file, Buffer.concat(frames.map(chunk => zlib.zstdCompressSync(chunk))));
  const result = await decodeZstdSourceResult(file, { disableCli: true });
  assert.equal(result.bytes, bytes.length);
  assert.equal(result.text, text);
  fs.appendFileSync(file, 'invalid-frame');
  const corrupt = await decodeZstdSourceResult(file, { disableCli: true });
  assert.equal(corrupt.reasonCode, 'ZSTD_DECODE_FAILED');
});

test('zstd: decoder crash returns stable ZSTD_DECODER_UNAVAILABLE without crashing host', async () => {
  const dir = tempDir('p2-zstd-crash-');
  const file = path.join(dir, 'crash.jsonl.zstd');
  fs.writeFileSync(file, '{"a":1}\n');
  const failingZlib = {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(new Error('simulated decoder crash'));
        },
      });
    },
  };

  const result = await decodeZstdSourceResult(file, {
    zlibModule: failingZlib,
    disableCli: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, true);
  assert.equal(result.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(result.retryable, true);
  assert.equal(result.reasonCode, 'ZSTD_DECODE_FAILED');
});

test('zstd: decoder timeout returns stable ZSTD_DECODER_UNAVAILABLE without hanging', async () => {
  const dir = tempDir('p2-zstd-timeout-');
  const file = path.join(dir, 'hang.jsonl.zstd');
  fs.writeFileSync(file, '{"a":1}\n');
  const hangingZlib = {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback();
        },
        flush() {
          /* never finishes */
        },
      });
    },
  };

  const startedAt = Date.now();
  const result = await withKeepAlive(
    decodeZstdSourceResult(file, {
      zlibModule: hangingZlib,
      disableCli: true,
      timeoutMs: 60,
    }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.degraded, true);
  assert.equal(result.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(result.retryable, true);
  assert.equal(result.reasonCode, 'SOURCE_TIMEOUT');
  assert.ok(Date.now() - startedAt < 2500);
});

// ---------------------------------------------------------------------------
// 4. Dialogue library: supervisor wiring + graceful degradation
// ---------------------------------------------------------------------------

test('library migration has a separate budget, respects operator limits and cancels timed out work', async () => {
  const budgets = [];
  const library = createDialogueLibrary({
    archiveRoot: tempDir('library-budgets-'), providers: ['dsh'], registry: stubRegistry(),
    l2Executor: (task, context) => {
      budgets.push(context.timeoutMs);
      return task(context);
    },
  });
  await library.list();
  assert.equal((await library.sync()).ok, true);
  assert.deepEqual(budgets, [30_000, 300_000]);
  let aborted = false;
  const slow = createDialogueLibrary({
    archiveRoot: tempDir('library-timeout-'), providers: ['dsh'], registry: stubRegistry(),
    l2TimeoutMs: 40,
    l2Executor: (_task, context) => new Promise((resolve) => {
      context.signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
    }),
  });
  assert.equal((await slow.sync()).code, 'L2_WORKER_TIMEOUT');
  assert.equal(aborted, true);
});

test('dialogue library: health tracking exposes degraded zstd state and sync still works', async () => {
  const dir = tempDir('p2-library-');
  const library = createDialogueLibrary({
    archiveRoot: dir,
    providers: ['dsh'],
    registry: stubRegistry(),
    zstdOptions: { disableNative: true, disableCli: true },
    l2TimeoutMs: 2000,
  });
  const snapshot = library.getHealthSnapshot();
  assert.equal(snapshot.degraded, true);
  assert.equal(snapshot.status, 'degraded');
  assert.equal(snapshot.zstd.available, false);
  assert.equal(snapshot.supervisors.zstd.degraded, true);

  const status = await library.status();
  assert.equal(status.ok, true);
  assert.equal(status.capabilities.zstd.available, false);
  assert.equal(status.capabilities.l2.zstd.degraded, true);

  const sync = await library.sync();
  assert.equal(sync.ok, true);
  assert.equal(sync.stats.discovered, 0);
});

test('dialogue library: hanging L2 operation degrades gracefully instead of throwing', async () => {
  const dir = tempDir('p2-library-timeout-');
  const library = createDialogueLibrary({
    archiveRoot: dir,
    providers: ['dsh'],
    registry: stubRegistry(),
    zstdOptions: { disableNative: true, disableCli: true },
    l2Executor: () => new Promise(() => {}),
    l2TimeoutMs: 40,
    l2MaxRestarts: 1,
    l2BackoffMs: 5,
  });
  const listed = await library.list();
  assert.equal(listed.ok, false);
  assert.equal(listed.degraded, true);
  assert.equal(listed.code, 'L2_WORKER_TIMEOUT');
  assert.equal(listed.retryable, true);
  assert.deepEqual(listed.items, []);
});
