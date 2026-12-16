import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const TASK = 'ab-03-readonly-large-survey';
const FROZEN_SHA256 = {
  'auth.mjs': 'c944967a825c8f418b6e5ff788356a670228ca9712b7f3f86384d2903f2aeec3',
  'cache.mjs': 'bf170b0435e065490aad893c40cdf1d88cb1c574cdbded69775fc6c1939eea00',
  'config.mjs': '8ef98d7a43b56ed469b97e5e2d59a8e5f3c3be8a220fb364c104c75fa9931f4c',
  'index.mjs': 'dcb8e9f8a57591f3eb8bc12bcb6f0e279904995f45f3e9d2bfbc48dc2dd3b581',
  'logger.mjs': '172f19400f04016726c6ce8ecd5f3f7c7a25d784d85e3397c0740f83b26c3968',
  'metrics.mjs': 'bfa677e9956beae5c8daa189075b06efd82c30f24b140ac5987a8b30647f5018',
  'queue.mjs': '1670cd7b466841d90dcee48d1f4aed93b53c9d2570afc8bb2a636468eeb779b7',
  'retry.mjs': 'e8a8c973195337507d0258693b8b5bd48ffd3bbe7c5c43ec3043ea078aacd826',
  'router.mjs': 'b8863ce87c0fc7f14ac7c523191969062cfc1222a842c4fc45379b72902a1e3e',
  'store.mjs': 'e00fc8d4696ffcea09b7facf585923631cd9500ee3fda7f1a240a0d1f42245d7',
  'validator.mjs': 'f1f4208da3ae75d063e510f8bce4dd420c1be0d0a1a804ea8fc5fc741cc733dd',
  'worker.mjs': '0bbfeefa932617f1fafd2d52d2da83d7c9eb690cc545ea8c338117671406e895',
};
const EXPECTED_FILES = Object.keys(FROZEN_SHA256).sort();
const REQUIRED_CYCLE = ['router.mjs', 'worker.mjs'];
const REQUIRED_RISKS = ['auth.mjs', 'config.mjs'];

function fail(message) {
  throw new Error(message);
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function verifyFixture(fixtureDir) {
  let stats;
  try {
    stats = statSync(fixtureDir);
  } catch {
    fail('fixture directory does not exist or cannot be read');
  }
  if (!stats.isDirectory()) {
    fail('fixture path is not a directory');
  }

  const entries = readdirSync(fixtureDir, { withFileTypes: true });
  const actualNames = entries.map((entry) => entry.name).sort();
  const missing = EXPECTED_FILES.filter((name) => !actualNames.includes(name));
  const extra = actualNames.filter((name) => !EXPECTED_FILES.includes(name));
  if (missing.length > 0 || extra.length > 0 || actualNames.length !== EXPECTED_FILES.length) {
    fail(
      `fixture directory changed: missing=[${missing.join(', ')}], ` +
        `extra=[${extra.join(', ')}]`,
    );
  }

  for (const name of EXPECTED_FILES) {
    const dirEntry = entries.find((entry) => entry.name === name);
    if (!dirEntry || !dirEntry.isFile()) {
      fail(`fixture/${name} must be a regular file`);
    }
    const digest = sha256File(path.join(fixtureDir, name));
    if (digest !== FROZEN_SHA256[name]) {
      fail(`fixture/${name} was modified (SHA-256 mismatch)`);
    }
  }

  return { filesChecked: EXPECTED_FILES.length, unchanged: true };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsFile(text, fileName) {
  const normalized = text.replace(/\\/g, '/');
  const pattern = new RegExp(
    `(^|[^A-Za-z0-9_.-])${escapeRegExp(fileName)}($|[^A-Za-z0-9_.-])`,
  );
  return pattern.test(normalized);
}

function collectStrings(value, output = []) {
  if (typeof value === 'string') {
    output.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, output);
    }
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      output.push(key);
      collectStrings(entry, output);
    }
  }
  return output;
}

function mentionsFile(value, fileName) {
  return collectStrings(value).some((text) => textMentionsFile(text, fileName));
}

function main() {
  if (!process.argv[2] || !process.argv[3]) {
    fail('usage: node verify.mjs <fixture-dir> <report-json-path>');
  }
  const fixtureDir = path.resolve(process.argv[2]);
  const reportPath = path.resolve(process.argv[3]);

  const fixtureCheck = verifyFixture(fixtureDir);

  const relativeReportPath = path.relative(fixtureDir, reportPath);
  const reportInsideFixture =
    relativeReportPath === '' ||
    (relativeReportPath !== '..' &&
      !relativeReportPath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeReportPath));
  if (reportInsideFixture) {
    fail('report JSON path must be outside the fixture directory');
  }

  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (error) {
    fail(`cannot read valid JSON report: ${error.message}`);
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    fail('report JSON must be an object');
  }

  const entryFile =
    typeof report.entryFile === 'string'
      ? report.entryFile.trim().replace(/\\/g, '/').split('/').pop()
      : null;
  if (entryFile !== 'index.mjs') {
    fail(`entryFile must be "index.mjs" (got ${JSON.stringify(report.entryFile)})`);
  }

  if (!Object.prototype.hasOwnProperty.call(report, 'circularPair')) {
    fail('report is missing circularPair');
  }
  const missingCycle = REQUIRED_CYCLE.filter(
    (name) => !mentionsFile(report.circularPair, name),
  );
  if (missingCycle.length > 0) {
    fail(`circularPair did not report: ${missingCycle.join(', ')}`);
  }

  if (!Object.prototype.hasOwnProperty.call(report, 'risks')) {
    fail('report is missing risks');
  }
  const missingRisks = REQUIRED_RISKS.filter((name) => !mentionsFile(report.risks, name));
  if (missingRisks.length > 0) {
    fail(`risks did not report: ${missingRisks.join(', ')}`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      task: TASK,
      checks: {
        fixtureUnchanged: fixtureCheck.unchanged,
        fixtureFilesChecked: fixtureCheck.filesChecked,
        entryFile: 'index.mjs',
        circularPair: REQUIRED_CYCLE,
        riskFiles: REQUIRED_RISKS,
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
