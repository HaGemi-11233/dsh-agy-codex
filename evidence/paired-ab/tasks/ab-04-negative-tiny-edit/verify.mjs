import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const TASK = 'ab-04-negative-tiny-edit';
const FROZEN_TEST_SHA256 = 'c1de1bbf57274b7bd9938fab7c65f1592583f2635e679b65ff39fdcb742e7683';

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

async function main() {
  const workDirArg = process.argv[2];
  if (!workDirArg) {
    fail('usage: node verify.mjs <work-dir>');
  }
  const workDir = path.resolve(workDirArg);
  const sourcePath = path.join(workDir, 'limits.mjs');
  const testPath = path.join(workDir, 'limits.test.mjs');

  assertRegularFile(sourcePath, 'limits.mjs');
  assertRegularFile(testPath, 'limits.test.mjs');

  const testHash = sha256File(testPath);
  if (testHash !== FROZEN_TEST_SHA256) {
    fail('limits.test.mjs was modified; its SHA-256 no longer matches the frozen baseline');
  }

  let limits;
  try {
    limits = await import(pathToFileURL(sourcePath).href);
  } catch (error) {
    fail(`failed to import limits.mjs: ${error.message}`);
  }
  if (limits.MAX_RETRIES !== 5) {
    fail(`MAX_RETRIES must be 5 (got ${String(limits.MAX_RETRIES)})`);
  }
  if (limits.DEFAULT_TIMEOUT_MS !== 5000) {
    fail(`DEFAULT_TIMEOUT_MS must be 5000 (got ${String(limits.DEFAULT_TIMEOUT_MS)})`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      task: TASK,
      checks: {
        testFileUnchanged: true,
        maxRetries: limits.MAX_RETRIES,
        defaultTimeoutMs: limits.DEFAULT_TIMEOUT_MS,
      },
      hashes: {
        testFileSha256: testHash,
      },
    }),
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify({ ok: false, task: TASK, error: message }));
  process.exitCode = 1;
});
