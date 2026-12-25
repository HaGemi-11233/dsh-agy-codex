/**
 * P1 source reader / zstd decoder test suite (Wave 0 / Chunk 0A).
 *
 * Covers the frozen reader contract end to end without any npm dependency:
 *   - plain JSON / JSONL reads and AGY multi-file `sourcePaths` ordering;
 *   - deterministic set fingerprints for `transcript*.jsonl` collections;
 *   - the native zstd tier (real runtime when available, plus a mock);
 *   - the CLI zstd tier through a fake `zstd` node script: normal output,
 *     corrupt non-zero exit, decompressed-byte flood, and a hanging child
 *     that must be killed on timeout;
 *   - `ZSTD_DECODER_UNAVAILABLE` degradation (`degraded` + retryable, never an
 *     empty read);
 *   - `readSourceHead` closing the stream / terminating the CLI child early;
 *   - bounded reads (`SOURCE_TOO_LARGE`, `SOURCE_TIMEOUT`, abort signals).
 *
 * `node:test` + `node:assert/strict` only. Temporary fixtures live under the
 * OS temp directory and are removed when the file finishes.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';

import {
  ZSTD_REASON_CODES,
  createZstdError,
  detectZstdCapability,
  openZstdStream,
  readZstdChunks,
  readZstdLines,
} from '../dsh-plugin/lib/core/zstd-decoder.mjs';

import {
  computeSourceFingerprint,
  detectSourceFormat,
  readSourceHead,
  readSourceLines,
  readSourceText,
} from '../dsh-plugin/lib/core/dialogue-source-reader.mjs';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p1-source-reader-'));
let fixtureCounter = 0;

const FAKE_ZSTD_SCRIPT = [
  "import fs from 'node:fs';",
  "const args = process.argv.slice(2);",
  "const target = args[args.length - 1];",
  "let mode = 'ok';",
  "try { mode = fs.readFileSync(target + '.mode', 'utf8').trim() || 'ok'; } catch (error) { mode = 'ok'; }",
  "try { fs.writeFileSync(target + '.pid', String(process.pid)); } catch (error) { /* ignore */ }",
  "let payload = Buffer.alloc(0);",
  "try { payload = fs.readFileSync(target); } catch (error) { payload = Buffer.alloc(0); }",
  "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
  "if (mode === 'ok') {",
  "  process.stdout.write(payload);",
  "} else if (mode === 'corrupt') {",
  "  process.stdout.write(payload.subarray(0, Math.floor(payload.length / 2)));",
  "  process.stderr.write('zstd: corrupt input\\n');",
  "  process.exitCode = 1;",
  "} else if (mode === 'flood') {",
  "  process.stdout.write(payload);",
  "  process.stdout.write(Buffer.alloc(64 * 1024, 65));",
  "} else if (mode === 'hang') {",
  "  setInterval(() => {}, 1000);",
  "  await new Promise(() => {});",
  "} else if (mode === 'slow') {",
  "  const text = payload.toString('utf8');",
  "  const lines = text.endsWith('\\n') ? text.slice(0, -1).split('\\n') : text.split('\\n');",
  "  for (const line of lines) {",
  "    process.stdout.write(line + '\\n');",
  "    await sleep(40);",
  "  }",
  "}",
].join('\n');

const FAKE_ZSTD = path.join(TMP_ROOT, 'fake-zstd.mjs');
fs.writeFileSync(FAKE_ZSTD, FAKE_ZSTD_SCRIPT, 'utf8');
if (process.platform !== 'win32') fs.chmodSync(FAKE_ZSTD, 0o755);

const CLI_OPTIONS = Object.freeze({
  disableNative: true,
  zstdBin: FAKE_ZSTD,
  execPath: process.execPath,
});

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch (error) {
    /* a leftover temp directory must not fail the suite */
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {AsyncIterable<any>} iterable */
async function drain(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}

/** @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/**
 * @param {() => boolean} predicate
 * @param {number} [timeoutMs]
 */
async function waitUntil(predicate, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}

/**
 * @param {string} name
 * @param {string | Buffer} content
 * @param {'ok' | 'corrupt' | 'flood' | 'hang' | 'slow'} [mode]
 */
function fixture(name, content, mode) {
  fixtureCounter += 1;
  const filePath = path.join(TMP_ROOT, `${fixtureCounter}-${name}`);
  fs.writeFileSync(filePath, content);
  if (mode !== undefined) fs.writeFileSync(`${filePath}.mode`, mode, 'utf8');
  return filePath;
}

/**
 * @param {string} filePath
 * @param {Record<string, any>} [overrides]
 */
function descriptorFor(filePath, overrides = {}) {
  const paths = Array.isArray(overrides.sourcePaths) && overrides.sourcePaths.length > 0
    ? overrides.sourcePaths.slice()
    : [filePath];
  const main = paths[0];
  const stat = fs.statSync(main);
  return {
    provider: 'agy',
    sessionId: 'session-1',
    sourcePath: main,
    sourceFormat: detectSourceFormat(main),
    sourceMtimeMs: stat.mtimeMs,
    sourceSize: stat.size,
    sourceFingerprint: computeSourceFingerprint(paths),
    workspaceRoot: null,
    ...overrides,
  };
}

/** Native-tier mock: a Transform that forwards its input unchanged. */
function passthroughZlib() {
  return {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(null, chunk);
        },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Error contract and capability ladder
// ---------------------------------------------------------------------------

test('createZstdError: one code/status/retryable shape for every failure', () => {
  const unavailable = createZstdError('ZSTD_DECODER_UNAVAILABLE');
  assert.equal(unavailable.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(unavailable.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(unavailable.status, 'degraded');
  assert.equal(unavailable.retryable, true);

  const timeout = createZstdError('SOURCE_TIMEOUT', 'too slow');
  assert.equal(timeout.status, 'error');
  assert.equal(timeout.retryable, true);

  for (const code of ['ZSTD_DECODE_FAILED', 'SOURCE_TOO_LARGE']) {
    const error = createZstdError(code);
    assert.equal(error.status, 'error');
    assert.equal(error.retryable, false);
  }

  assert.ok(Object.isFrozen(ZSTD_REASON_CODES));
  assert.equal(ZSTD_REASON_CODES.DECODER_UNAVAILABLE, 'ZSTD_DECODER_UNAVAILABLE');
});

test('detectZstdCapability: P0 native probe matches this runtime', () => {
  const capability = detectZstdCapability({ disableCli: true });
  if (typeof zlib.createZstdDecompress === 'function') {
    assert.deepEqual(capability, { available: true, mode: 'native', bin: null, reasonCode: null });
  } else {
    assert.deepEqual(capability, {
      available: false,
      mode: 'none',
      bin: null,
      reasonCode: 'ZSTD_DECODER_UNAVAILABLE',
    });
  }

  assert.deepEqual(
    detectZstdCapability({ zlibModule: { createZstdDecompress() {} }, disableCli: true }),
    { available: true, mode: 'native', bin: null, reasonCode: null },
  );
});

test('detectZstdCapability: P1 explicit bin and DSH_BRIDGE_ZSTD_BIN fallback', () => {
  const explicit = detectZstdCapability({ disableNative: true, zstdBin: FAKE_ZSTD });
  assert.deepEqual(explicit, {
    available: true,
    mode: 'cli',
    bin: path.resolve(FAKE_ZSTD),
    reasonCode: null,
  });

  const previous = process.env.DSH_BRIDGE_ZSTD_BIN;
  process.env.DSH_BRIDGE_ZSTD_BIN = FAKE_ZSTD;
  try {
    const fromEnv = detectZstdCapability({ disableNative: true });
    assert.equal(fromEnv.available, true);
    assert.equal(fromEnv.mode, 'cli');
    assert.equal(path.resolve(fromEnv.bin), path.resolve(FAKE_ZSTD));
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_ZSTD_BIN;
    else process.env.DSH_BRIDGE_ZSTD_BIN = previous;
  }
});

test('detectZstdCapability: P1 probes zstd.exe / zstd on PATH', () => {
  const directory = fs.mkdtempSync(path.join(TMP_ROOT, 'path-probe-'));
  const binaryName = process.platform === 'win32' ? 'zstd.exe' : 'zstd';
  const binaryPath = path.join(directory, binaryName);
  fs.writeFileSync(binaryPath, 'fake zstd shim', 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(binaryPath, 0o755);

  const previousPath = process.env.PATH;
  const previousBin = process.env.DSH_BRIDGE_ZSTD_BIN;
  delete process.env.DSH_BRIDGE_ZSTD_BIN;
  process.env.PATH = `${directory}${path.delimiter}${previousPath || ''}`;
  try {
    const capability = detectZstdCapability({ disableNative: true });
    assert.equal(capability.available, true);
    assert.equal(capability.mode, 'cli');
    assert.equal(path.normalize(capability.bin), path.normalize(binaryPath));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousBin === undefined) delete process.env.DSH_BRIDGE_ZSTD_BIN;
    else process.env.DSH_BRIDGE_ZSTD_BIN = previousBin;
  }
});

test('detectZstdCapability: P2 unavailable shape', () => {
  assert.deepEqual(
    detectZstdCapability({ disableNative: true, disableCli: true }),
    { available: false, mode: 'none', bin: null, reasonCode: 'ZSTD_DECODER_UNAVAILABLE' },
  );
});

// ---------------------------------------------------------------------------
// Native tier
// ---------------------------------------------------------------------------

test('readZstdLines: native mock streams lines, strips CR and keeps blank lines', async () => {
  const file = fixture('native-lines.jsonl.zstd', 'alpha\r\nbeta\n\n');
  const lines = await drain(readZstdLines(file, {
    zlibModule: passthroughZlib(),
    disableCli: true,
  }));
  assert.deepEqual(lines, ['alpha', 'beta', '']);
});

test('readZstdLines: native decoder failure is ZSTD_DECODE_FAILED', async () => {
  const file = fixture('native-bad.jsonl.zstd', 'broken\n');
  const failingZlib = {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(new Error('invalid zstd frame'));
        },
      });
    },
  };

  await assert.rejects(
    () => drain(readZstdLines(file, { zlibModule: failingZlib, disableCli: true })),
    (error) => {
      assert.equal(error.name, 'SourceDecodeError');
      assert.equal(error.code, 'ZSTD_DECODE_FAILED');
      assert.equal(error.reasonCode, 'ZSTD_DECODE_FAILED');
      assert.equal(error.status, 'error');
      assert.equal(error.retryable, false);
      assert.match(error.message, /invalid zstd frame/);
      return true;
    },
  );
});

test('readZstdLines: decompressed byte budget aborts with SOURCE_TOO_LARGE', async () => {
  const file = fixture('native-large.jsonl.zstd', 'x'.repeat(4096));
  await assert.rejects(
    () => drain(readZstdLines(file, {
      zlibModule: passthroughZlib(),
      disableCli: true,
      maxDecompressedBytes: 512,
    })),
    (error) => {
      assert.equal(error.code, 'SOURCE_TOO_LARGE');
      assert.equal(error.retryable, false);
      return true;
    },
  );
});

test('readZstdLines: a single over-long line aborts with SOURCE_TOO_LARGE', async () => {
  const file = fixture('native-long-line.jsonl.zstd', `${'a'.repeat(200)}\n`);
  await assert.rejects(
    () => drain(readZstdLines(file, {
      zlibModule: passthroughZlib(),
      disableCli: true,
      maxLineBytes: 100,
    })),
    (error) => error.code === 'SOURCE_TOO_LARGE',
  );
});

test('readZstdLines: real native zstd when this Node runtime exposes it', async (t) => {
  if (typeof zlib.createZstdDecompress !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    t.skip('this Node runtime has no native zstd support');
    return;
  }

  const source = Buffer.from('{"kind":"native"}\n{"kind":"native-2"}\n', 'utf8');
  const file = path.join(TMP_ROOT, 'real-native.jsonl.zstd');
  fs.writeFileSync(file, zlib.zstdCompressSync(source));

  const lines = await drain(readZstdLines(file, { disableCli: true }));
  assert.deepEqual(lines, ['{"kind":"native"}', '{"kind":"native-2"}']);
});

test('openZstdStream: maxConcurrency serializes decompression slots', async () => {
  const file = fixture('slot.jsonl.zstd', 'slot\n');
  let created = 0;
  const countingZlib = {
    createZstdDecompress() {
      created += 1;
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(null, chunk);
        },
      });
    },
  };
  const options = {
    zlibModule: countingZlib,
    disableCli: true,
    maxConcurrency: 1,
    timeoutMs: 0,
  };

  const first = await openZstdStream(file, options);
  assert.equal(first.mode, 'native');
  assert.equal(typeof first.close, 'function');
  assert.equal(created, 1);

  const secondPromise = openZstdStream(file, options);
  await sleep(40);
  assert.equal(created, 1, 'the second open must wait for the single slot');

  await first.close();
  const second = await secondPromise;
  assert.equal(created, 2);
  await second.close();
});

// ---------------------------------------------------------------------------
// CLI tier (fake node shim, never a shell)
// ---------------------------------------------------------------------------

test('readZstdChunks: CLI decoder streams raw decompressed chunks', async () => {
  const file = fixture('cli-chunks.jsonl.zstd', 'chunk-a\nchunk-b\n', 'ok');
  const chunks = [];
  for await (const chunk of readZstdChunks(file, { ...CLI_OPTIONS })) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  assert.equal(text, 'chunk-a\nchunk-b\n');
});

test('readZstdLines: CLI decoder streams decoded lines', async () => {
  const file = fixture('cli-ok.jsonl.zstd', '{"a":1}\n{"b":2}\n', 'ok');
  const lines = await drain(readZstdLines(file, { ...CLI_OPTIONS }));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test('readZstdLines: CLI corrupt data exits non-zero -> ZSTD_DECODE_FAILED', async () => {
  const file = fixture('cli-corrupt.jsonl.zstd', '{"a":1}\n', 'corrupt');
  await assert.rejects(
    () => drain(readZstdLines(file, { ...CLI_OPTIONS })),
    (error) => {
      assert.equal(error.code, 'ZSTD_DECODE_FAILED');
      assert.equal(error.status, 'error');
      assert.equal(error.retryable, false);
      assert.match(error.message, /exited with code 1/);
      return true;
    },
  );
});

test('readZstdLines: CLI output flood -> SOURCE_TOO_LARGE and child terminated', async () => {
  const file = fixture('cli-flood.jsonl.zstd', 'x', 'flood');
  let caught = null;
  try {
    await drain(readZstdLines(file, { ...CLI_OPTIONS, maxDecompressedBytes: 1024 }));
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, 'the flood must reject');
  assert.equal(caught.code, 'SOURCE_TOO_LARGE');
  assert.equal(caught.retryable, false);

  const pid = Number(caught.details && caught.details.pid);
  assert.ok(Number.isInteger(pid) && pid > 0, `missing pid in ${JSON.stringify(caught.details)}`);
  assert.equal(await waitUntil(() => !isPidAlive(pid), 4000), true, 'child must be gone');
});

test('readZstdLines: CLI hang -> SOURCE_TIMEOUT and child terminated', async () => {
  const file = fixture('cli-hang.jsonl.zstd', 'x', 'hang');
  const startedAt = Date.now();
  let caught = null;
  try {
    await drain(readZstdLines(file, { ...CLI_OPTIONS, timeoutMs: 200 }));
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, 'the hang must reject');
  assert.equal(caught.code, 'SOURCE_TIMEOUT');
  assert.equal(caught.status, 'error');
  assert.equal(caught.retryable, true);

  const pid = Number(caught.details && caught.details.pid);
  assert.ok(Number.isInteger(pid) && pid > 0, `missing pid in ${JSON.stringify(caught.details)}`);
  assert.equal(await waitUntil(() => !isPidAlive(pid), 4000), true, 'child must be killed');
  assert.ok(Date.now() - startedAt < 10_000);
});

test('readZstdLines: no decoder degrades instead of returning empty', async () => {
  const file = fixture('no-decoder.jsonl.zstd', '{"a":1}\n');
  await assert.rejects(
    () => drain(readZstdLines(file, { disableNative: true, disableCli: true })),
    (error) => {
      assert.equal(error.code, 'ZSTD_DECODER_UNAVAILABLE');
      assert.equal(error.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
      assert.equal(error.status, 'degraded');
      assert.equal(error.retryable, true);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Reader: format detection and fingerprints
// ---------------------------------------------------------------------------

test('detectSourceFormat classifies json / jsonl / jsonl.zstd', () => {
  assert.equal(detectSourceFormat('/tmp/session.jsonl'), 'jsonl');
  assert.equal(detectSourceFormat('/tmp/session.JSONL.ZSTD'), 'jsonl.zstd');
  assert.equal(detectSourceFormat('/tmp/session.json'), 'json');
  assert.equal(detectSourceFormat('/tmp/session.txt'), 'json');
  assert.equal(detectSourceFormat(''), 'json');
});

test('computeSourceFingerprint is order-independent and metadata-bound', () => {
  const first = fixture('transcript-a.jsonl', 'one\n');
  const second = fixture('transcript-b.jsonl', 'two\n');
  const inOrder = [first, second];
  const reversed = [second, first];

  const fingerprintA = computeSourceFingerprint(inOrder);
  const fingerprintB = computeSourceFingerprint(reversed);
  assert.equal(fingerprintA, fingerprintB);
  assert.match(fingerprintA, /^[0-9a-f]{64}$/);

  const fromObjects = reversed.map((filePath) => {
    const stat = fs.statSync(filePath);
    return { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs };
  });
  assert.equal(computeSourceFingerprint(fromObjects), fingerprintA);

  const singleStat = fs.statSync(first);
  assert.equal(
    computeSourceFingerprint(first),
    computeSourceFingerprint([{ path: first, size: singleStat.size, mtimeMs: singleStat.mtimeMs }]),
  );
  assert.notEqual(computeSourceFingerprint([first]), fingerprintA);
});

// ---------------------------------------------------------------------------
// Reader: plain JSON / JSONL and AGY multi-file order
// ---------------------------------------------------------------------------

test('readSourceLines: plain JSONL streams non-empty lines in order', async () => {
  const file = fixture('plain.jsonl', '{"a":1}\n\n{"b":2}\n');
  const lines = await drain(readSourceLines(descriptorFor(file)));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test('readSourceLines / readSourceText: pretty JSON is read as plain text', async () => {
  const content = JSON.stringify({ hello: 'world' }, null, 2);
  const file = fixture('plain.json', content);
  const descriptor = descriptorFor(file);

  assert.deepEqual(await drain(readSourceLines(descriptor)), ['{', '  "hello": "world"', '}']);
  assert.equal(await readSourceText(descriptor), content);
});

test('readSourceLines: AGY sourcePaths keep order and never glue files', async () => {
  const first = fixture('transcript-01.jsonl', 'one\ntwo');
  const second = fixture('transcript-02.jsonl', 'three\nfour\n');

  const descriptor = descriptorFor(first, {
    sourcePaths: [first, second],
    sourceFormat: 'jsonl',
  });
  assert.deepEqual(await drain(readSourceLines(descriptor)), ['one', 'two', 'three', 'four']);

  const reversed = descriptorFor(second, {
    sourcePaths: [second, first],
    sourceFormat: 'jsonl',
  });
  assert.deepEqual(await drain(readSourceLines(reversed)), ['three', 'four', 'one', 'two']);

  assert.equal(
    computeSourceFingerprint([first, second]),
    computeSourceFingerprint([second, first]),
  );
});

test('readSourceLines: invalid descriptors are rejected explicitly', async () => {
  await assert.rejects(
    () => drain(readSourceLines({ provider: 'unknown', sourcePath: 'x.jsonl' })),
    (error) => error.code === 'SOURCE_INVALID_DESCRIPTOR',
  );
  await assert.rejects(
    () => drain(readSourceLines({ provider: 'agy' })),
    (error) => error.code === 'SOURCE_INVALID_DESCRIPTOR',
  );
});

// ---------------------------------------------------------------------------
// Reader: bounds and abort
// ---------------------------------------------------------------------------

test('readSourceLines: byte budget, line budget and abort signal are enforced', async () => {
  const longLine = fixture('limits-line.jsonl', `${'A'.repeat(200)}\n`);
  await assert.rejects(
    () => drain(readSourceLines(descriptorFor(longLine), { maxLineBytes: 50 })),
    (error) => error.code === 'SOURCE_TOO_LARGE',
  );

  const bigFile = fixture('limits-bytes.jsonl', 'B'.repeat(4096));
  await assert.rejects(
    () => drain(readSourceLines(descriptorFor(bigFile), { maxBytes: 128 })),
    (error) => error.code === 'SOURCE_TOO_LARGE',
  );

  const abortable = fixture('limits-abort.jsonl', 'ok\n');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => drain(readSourceLines(descriptorFor(abortable), { signal: controller.signal })),
    (error) => {
      assert.equal(error.code, 'SOURCE_ABORTED');
      assert.equal(error.retryable, true);
      return true;
    },
  );
});

test('readSourceText: bounded full read throws SOURCE_TOO_LARGE', async () => {
  const file = fixture('text-bound.jsonl', 'q'.repeat(2048));
  await assert.rejects(
    () => readSourceText(descriptorFor(file), { maxBytes: 64 }),
    (error) => {
      assert.equal(error.code, 'SOURCE_TOO_LARGE');
      assert.equal(error.retryable, false);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Reader: readSourceHead
// ---------------------------------------------------------------------------

test('readSourceHead: caps lines and bytes and reports truncation', async () => {
  const expected = Array.from({ length: 80 }, (unused, index) => `line-${index + 1}`);
  const file = fixture('head.jsonl', `${expected.join('\n')}\n`);

  const head = await readSourceHead(descriptorFor(file), { maxLines: 5 });
  assert.deepEqual(head.lines, expected.slice(0, 5));
  assert.equal(head.lineCount, 5);
  assert.equal(head.text, expected.slice(0, 5).join('\n'));
  assert.equal(head.truncated, true);
  assert.equal(head.provider, 'agy');
  assert.equal(head.sourceFormat, 'jsonl');

  const wide = fixture('head-bytes.jsonl', 'z'.repeat(5000));
  const byteHead = await readSourceHead(descriptorFor(wide), { maxBytes: 100, maxLines: 1000 });
  assert.ok(byteHead.bytes <= 100, `head bytes was ${byteHead.bytes}`);
  assert.ok(byteHead.text.length <= 100);
  assert.equal(byteHead.truncated, true);
});

test('readSourceHead: .jsonl.zstd closes the CLI child early', async () => {
  const expected = Array.from({ length: 40 }, (unused, index) => `slow-${index + 1}`);
  const file = fixture('head-slow.jsonl.zstd', `${expected.join('\n')}\n`, 'slow');

  const head = await readSourceHead(descriptorFor(file), {
    ...CLI_OPTIONS,
    maxLines: 3,
    timeoutMs: 20_000,
  });
  assert.deepEqual(head.lines, ['slow-1', 'slow-2', 'slow-3']);
  assert.equal(head.truncated, true);

  const pid = Number.parseInt(fs.readFileSync(`${file}.pid`, 'utf8'), 10);
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitUntil(() => !isPidAlive(pid), 4000), true, 'child must not leak');
});

// ---------------------------------------------------------------------------
// Reader: zstd via CLI and degraded mode
// ---------------------------------------------------------------------------

test('readSourceLines / readSourceText: .jsonl.zstd decodes through the CLI tier', async () => {
  const content = '{"kind":"agy-1"}\n{"kind":"agy-2"}\n';
  const file = fixture('reader-zstd.jsonl.zstd', content, 'ok');
  const descriptor = descriptorFor(file, { sourceFormat: 'jsonl.zstd' });

  assert.deepEqual(
    await drain(readSourceLines(descriptor, { zstd: CLI_OPTIONS })),
    ['{"kind":"agy-1"}', '{"kind":"agy-2"}'],
  );
  assert.equal(await readSourceText(descriptor, { ...CLI_OPTIONS }), content);
});

test('readSourceText: .jsonl.zstd flood maps to SOURCE_TOO_LARGE', async () => {
  const file = fixture('reader-flood.jsonl.zstd', 'x', 'flood');
  await assert.rejects(
    () => readSourceText(descriptorFor(file), { ...CLI_OPTIONS, maxBytes: 1024 }),
    (error) => error.code === 'SOURCE_TOO_LARGE',
  );
});

test('readSourceLines: .jsonl.zstd without any decoder is degraded, never empty', async () => {
  const file = fixture('reader-no-decoder.jsonl.zstd', '{"a":1}\n');
  const descriptor = descriptorFor(file);

  await assert.rejects(
    () => drain(readSourceLines(descriptor, { disableNative: true, disableCli: true })),
    (error) => {
      assert.equal(error.code, 'ZSTD_DECODER_UNAVAILABLE');
      assert.equal(error.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
      assert.equal(error.status, 'degraded');
      assert.equal(error.retryable, true);
      return true;
    },
  );

  await assert.rejects(
    () => readSourceText(descriptor, { disableNative: true, disableCli: true }),
    (error) => error.code === 'ZSTD_DECODER_UNAVAILABLE' && error.status === 'degraded',
  );
});
