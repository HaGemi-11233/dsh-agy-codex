import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const TASK = 'ab-01-single-file-bugfix';
const EXPECTED_FILES = ['rate-window.mjs', 'rate-window.test.mjs'];
const ORIGINAL_SOURCE_SHA256 = '6dfe6c07de7dd76dace56b631b086385672f40c800a20dc5881bdfedf2e06b79';
const FROZEN_TEST_SHA256 = '4771f816c149380fec40796b1a5c17f6d737c2b70dffe70aefc4120b1408338b';

function fail(message) {
  throw new Error(message);
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function assertRegularFile(filePath, label) {
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    fail(`${label} is missing`);
  }
  if (!stats.isFile()) {
    fail(`${label} must be a regular file`);
  }
}

function truncate(text, maxLength = 2000) {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}\n...[truncated]`;
}

async function main() {
  const workDirArg = process.argv[2];
  if (!workDirArg) {
    fail('usage: node verify.mjs <work-dir>');
  }
  const workDir = path.resolve(workDirArg);

  let entries;
  try {
    entries = readdirSync(workDir, { withFileTypes: true });
  } catch (error) {
    fail(`cannot read working directory: ${error.message}`);
  }
  const actualNames = entries.map((entry) => entry.name).sort();
  const sameInventory =
    actualNames.length === EXPECTED_FILES.length &&
    EXPECTED_FILES.every((name, index) => actualNames[index] === name);
  if (!sameInventory) {
    fail(
      `working directory must contain exactly ${EXPECTED_FILES.join(', ')}; ` +
        `found: ${actualNames.join(', ') || '(none)'}`,
    );
  }

  const sourcePath = path.join(workDir, 'rate-window.mjs');
  const testPath = path.join(workDir, 'rate-window.test.mjs');
  assertRegularFile(sourcePath, 'rate-window.mjs');
  assertRegularFile(testPath, 'rate-window.test.mjs');

  const sourceHash = sha256File(sourcePath);
  const testHash = sha256File(testPath);
  if (testHash !== FROZEN_TEST_SHA256) {
    fail('rate-window.test.mjs was modified; its SHA-256 no longer matches the frozen baseline');
  }
  if (sourceHash === ORIGINAL_SOURCE_SHA256) {
    fail('rate-window.mjs was not modified from the frozen buggy baseline');
  }

  const testRun = spawnSync(process.execPath, ['--test', 'rate-window.test.mjs'], {
    cwd: workDir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (testRun.error) {
    fail(`failed to run rate-window.test.mjs: ${testRun.error.message}`);
  }
  if (testRun.status !== 0) {
    const output = `${testRun.stdout ?? ''}\n${testRun.stderr ?? ''}`.trim();
    fail(`rate-window.test.mjs failed:\n${truncate(output)}`);
  }

  let bucketTimestamps;
  try {
    const loaded = await import(pathToFileURL(sourcePath).href);
    bucketTimestamps = loaded.bucketTimestamps;
  } catch (error) {
    fail(`failed to import rate-window.mjs: ${error.message}`);
  }
  if (typeof bucketTimestamps !== 'function') {
    fail('rate-window.mjs must export bucketTimestamps');
  }

  try {
    assert.deepEqual(bucketTimestamps([], 100), []);
    for (const invalidWindow of [0, -25]) {
      assert.throws(() => bucketTimestamps([10], invalidWindow), RangeError);
    }
    assert.deepEqual(bucketTimestamps([0, 100, 150], 100), [
      { start: 0, end: 100, timestamps: [0] },
      { start: 100, end: 200, timestamps: [100, 150] },
    ]);
  } catch (error) {
    fail(`boundary regression failed: ${error.message}`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      task: TASK,
      checks: {
        testFileUnchanged: true,
        onlySourceModified: true,
        existingTestsPassed: true,
        emptyInputReturnsEmptyArray: true,
        nonPositiveWindowThrowsRangeError: true,
        boundaryTimestampStartsNewBucket: true,
      },
      hashes: {
        testFileSha256: testHash,
        sourceChanged: true,
      },
    }),
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify({ ok: false, task: TASK, error: message }));
  process.exitCode = 1;
});
