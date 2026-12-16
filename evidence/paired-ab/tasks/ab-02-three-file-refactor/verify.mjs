import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const TASK = 'ab-02-three-file-refactor';
const FROZEN_SUITE_SHA256 = '10806c605fe66a8f75ddf0ec653b0345636b92ef76a4b7b004fc7eaaa3bc19f1';
const SHARED_FILE = 'shared-normalize.mjs';
const MODULES = ['alpha.mjs', 'beta.mjs', 'gamma.mjs'];
const SHARED_IMPORT = /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]\.\/shared-normalize\.mjs['"]/;
const LOCAL_HELPER =
  /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+normalizeAndRedact\b|(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+normalizeAndRedact\s*=/;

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

function main() {
  const workDirArg = process.argv[2];
  if (!workDirArg) {
    fail('usage: node verify.mjs <work-dir>');
  }
  const workDir = path.resolve(workDirArg);

  const suitePath = path.join(workDir, 'suite.test.mjs');
  const sharedPath = path.join(workDir, SHARED_FILE);
  assertRegularFile(suitePath, 'suite.test.mjs');

  const suiteHash = sha256File(suitePath);
  if (suiteHash !== FROZEN_SUITE_SHA256) {
    fail('suite.test.mjs was modified; its SHA-256 no longer matches the frozen baseline');
  }

  assertRegularFile(sharedPath, SHARED_FILE);

  const moduleChecks = {};
  for (const moduleName of MODULES) {
    const modulePath = path.join(workDir, moduleName);
    assertRegularFile(modulePath, moduleName);
    const source = readFileSync(modulePath, 'utf8');

    if (!SHARED_IMPORT.test(source)) {
      fail(`${moduleName} must import ./${SHARED_FILE}`);
    }
    if (LOCAL_HELPER.test(source)) {
      fail(`${moduleName} still defines the legacy local normalizeAndRedact helper`);
    }
    moduleChecks[moduleName] = {
      importsSharedModule: true,
      legacyHelperRemoved: true,
    };
  }

  const testRun = spawnSync(process.execPath, ['--test', 'suite.test.mjs'], {
    cwd: workDir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (testRun.error) {
    fail(`failed to run suite.test.mjs: ${testRun.error.message}`);
  }
  if (testRun.status !== 0) {
    const output = `${testRun.stdout ?? ''}\n${testRun.stderr ?? ''}`.trim();
    fail(`suite.test.mjs failed:\n${truncate(output)}`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      task: TASK,
      checks: {
        suiteFileUnchanged: true,
        sharedModuleExists: true,
        modules: moduleChecks,
        suiteTestsPassed: true,
      },
      hashes: {
        suiteFileSha256: suiteHash,
      },
    }),
  );
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify({ ok: false, task: TASK, error: message }));
  process.exitCode = 1;
}
