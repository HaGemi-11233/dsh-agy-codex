/**
 * Chunk A: read-scope, hard-locked read-only file I/O routes.
 *
 * Coverage:
 *   1. dsh_read_batch valid slices / head / outline over the read secret.
 *   2. 4096-byte hard cap on both read-batch and search responses.
 *   3. Path traversal / symlink escape / sensitive credential path rejection.
 *   4. dsh_search multi-pattern aggregation, glob/path filters and dir skipping.
 *   5. Read-scope auth: readSecret alone works; no execSecret or exec ticket.
 *
 * The bridge binds port 0 under os.tmpdir(); nothing touches the real ~/.dsh.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import {
  analyzeRegexSafety,
  readonlyReadBatch,
  readonlySearch,
} from '../dsh-plugin/lib/core/readonly-io.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');

// Strict environment isolation: never read the host ~/.codex, ~/.dsh or
// readonly persistence file. Every path points inside a throwaway temp tree.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-readonly-env-'));
const TEST_HOME = path.join(TEST_ROOT, 'home');
const TEST_CODEX_HOME = path.join(TEST_ROOT, 'codex-home');
const TEST_READONLY_FILE = path.join(TEST_ROOT, 'readonly-workspaces.json');
fs.mkdirSync(TEST_HOME, { recursive: true });
fs.mkdirSync(TEST_CODEX_HOME, { recursive: true });
const ISOLATED_ENV = {
  HOME: TEST_HOME,
  USERPROFILE: TEST_HOME,
  CODEX_HOME: TEST_CODEX_HOME,
  DSH_BRIDGE_READONLY_WORKSPACES_FILE: TEST_READONLY_FILE,
};
/** @type {Map<string, string|undefined>} */
const SAVED_ENV = new Map();
for (const [key, value] of Object.entries(ISOLATED_ENV)) {
  SAVED_ENV.set(key, process.env[key]);
  process.env[key] = value;
}

/** @param {string} url @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options] */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    'x-bridge-caller-session': 'readonly-io-test-session',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** @param {string} secret */
function auth(secret) {
  return { authorization: `Bearer ${secret}` };
}

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** @type {null | object} */
let H = null;

async function harness() {
  if (H) return H;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-readonly-'));
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });

  const sample = [
    'export function alpha() {',
    '  return 1;',
    '}',
    'export class Beta {',
    '  run() {',
    '    return 2;',
    '  }',
    '}',
    '// NEEDLE_A',
    '// NEEDLE_A',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(workspace, 'src', 'sample.mjs'), sample);

  const other = ['const a = "needle_a";', 'export const b = 1;', ''].join('\n');
  fs.writeFileSync(path.join(workspace, 'src', 'other.mjs'), other);

  fs.writeFileSync(
    path.join(workspace, 'src', 'many.mjs'),
    Array.from({ length: 12 }, (_, index) => `export const hit_${index} = "NEEDLE_A";`).join('\n') + '\n',
  );

  fs.writeFileSync(
    path.join(workspace, 'docs.md'),
    ['# Title', '', '## Section', 'NEEDLE_B appears here.', ''].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspace, 'src', 'big.txt'),
    Array.from({ length: 400 }, (_, index) => `line ${index + 1} ${'x'.repeat(80)}`).join('\n') + '\n',
  );

  fs.writeFileSync(
    path.join(workspace, 'src', 'bulk.txt'),
    Array.from({ length: 400 }, (_, index) => `BULK_TOKEN line ${index + 1} ${'z'.repeat(60)}`).join('\n') + '\n',
  );

  fs.writeFileSync(
    path.join(workspace, 'node_modules', 'pkg', 'index.js'),
    'const hidden = "NEEDLE_A";\n',
  );
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=TOPSECRET\nNEEDLE_A=1\n');
  fs.writeFileSync(path.join(workspace, 'private.key'), 'KEYDATA\n');
  fs.writeFileSync(path.join(workspace, 'id_rsa'), 'RSA\n');
  fs.writeFileSync(path.join(workspace, 'dsh-agy-client.json'), '{"readSecret":"x"}\n');
  fs.writeFileSync(path.join(sandbox, 'outside.txt'), 'OUTSIDE_SECRET\n');

  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(sandbox, 'outside.txt'), path.join(workspace, 'link-out.txt'));
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
    allowedWorkspaces: [workspace],
  });
  const discovery = readJson(path.join(sandbox, 'discovery', 'dsh-codex-client.json'));
  H = { sandbox, workspace, server, discovery, symlinkCreated };
  return H;
}

after(async () => {
  try {
    if (H) {
      await H.server.close();
      fs.rmSync(H.sandbox, { recursive: true, force: true });
      H = null;
    }
  } finally {
    for (const [key, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  }
});

test('read-scope auth: readSecret alone reaches both readonly routes without execSecret or a ticket', async () => {
  const h = await harness();
  assert.notEqual(h.discovery.readSecret, h.discovery.execSecret);
  assert.match(h.discovery.readSecret, /^[0-9a-f]{64}$/);

  const noAuth = await requestJson(`${h.server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    body: { items: [{ path: 'src/sample.mjs', headLines: 1 }] },
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.code, 'UNAUTHORIZED');

  const batch = await requestJson(`${h.server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { items: [{ path: 'src/sample.mjs', headLines: 1 }] },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.ok, true);
  assert.equal(batch.json.items[0].content, 'export function alpha() {');

  const search = await requestJson(`${h.server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { queries: [{ pattern: 'alpha' }] },
  });
  assert.equal(search.status, 200);
  assert.equal(search.json.ok, true);
});

test('read-batch: line slice, headLines and outlineOnly', async () => {
  const h = await harness();
  const res = await requestJson(`${h.server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: {
      cwd: h.workspace,
      items: [
        { path: 'src/sample.mjs', startLine: 2, endLine: 3 },
        { path: 'src/sample.mjs', headLines: 2 },
        { path: 'src/sample.mjs', outlineOnly: true },
        { path: 'docs.md', outlineOnly: true },
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const [slice, head, outline, mdOutline] = res.json.items;

  assert.equal(slice.path, 'src/sample.mjs');
  assert.equal(slice.totalLines, 10);
  assert.equal(slice.startLine, 2);
  assert.equal(slice.endLine, 3);
  assert.equal(slice.content, '  return 1;\n}');
  assert.equal(slice.truncated, true);
  assert.equal(slice.nextStartLine, 4);

  assert.equal(head.startLine, 1);
  assert.equal(head.endLine, 2);
  assert.equal(head.content, 'export function alpha() {\n  return 1;');
  assert.equal(head.truncated, true);
  assert.equal(head.nextStartLine, 3);

  assert.equal(outline.startLine, 1);
  assert.equal(outline.endLine, 10);
  assert.equal(outline.truncated, false);
  assert.deepEqual(
    outline.outline.map((entry) => entry.line),
    [1, 4],
  );
  assert.match(outline.outline[0].text, /export function alpha/);

  assert.deepEqual(
    mdOutline.outline.map((entry) => entry.line),
    [1, 3],
  );
});

test('4096-byte hard cap: read-batch trims content and reports nextStartLine', async () => {
  const h = await harness();
  const res = await requestJson(`${h.server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { items: [{ path: 'src/big.txt', startLine: 1, endLine: 400 }] },
  });
  assert.equal(res.status, 200);
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= 4096, `response exceeded 4096 bytes: ${res.text.length}`);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.truncated, true);
  const item = res.json.items[0];
  assert.equal(item.truncated, true);
  assert.ok(item.endLine < 400);
  assert.equal(item.nextStartLine, item.endLine + 1);
  assert.ok(item.content.length > 0);

  const small = await requestJson(`${h.server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { items: [{ path: 'src/big.txt' }], maxTotalBytes: 512 },
  });
  assert.equal(small.status, 200);
  assert.ok(Buffer.byteLength(small.text, 'utf8') <= 512, `response exceeded 512 bytes: ${small.text.length}`);
  assert.equal(small.json.ok, true);
  assert.equal(small.json.truncated, true);

  const huge = await requestJson(`${h.server.url}/bridge/readonly/read-batch`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { items: [{ path: 'src/big.txt' }], maxTotalBytes: 999999 },
  });
  assert.equal(huge.status, 200);
  assert.ok(Buffer.byteLength(huge.text, 'utf8') <= 4096, 'maxTotalBytes must be capped at 4096');
});

test('path traversal, symlink escape and sensitive credential paths are refused', async () => {
  const h = await harness();
  const post = (route, body) =>
    requestJson(`${h.server.url}${route}`, {
      method: 'POST',
      headers: auth(h.discovery.readSecret),
      body,
    });

  const cases = [
    [{ path: '../outside.txt' }, 'PATH_OUTSIDE_WORKSPACE'],
    [{ path: path.join(h.sandbox, 'outside.txt') }, 'PATH_OUTSIDE_WORKSPACE'],
    [{ path: '.env' }, 'SENSITIVE_PATH_DENIED'],
    [{ path: 'private.key' }, 'SENSITIVE_PATH_DENIED'],
    [{ path: 'id_rsa' }, 'SENSITIVE_PATH_DENIED'],
    [{ path: 'dsh-agy-client.json' }, 'SENSITIVE_PATH_DENIED'],
  ];
  for (const [item, code] of cases) {
    const res = await post('/bridge/readonly/read-batch', { cwd: h.workspace, items: [item] });
    assert.equal(res.status, 403, `expected 403 for ${item.path}, got ${res.status}`);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, code, `unexpected code for ${item.path}`);
  }

  if (h.symlinkCreated) {
    const link = await post('/bridge/readonly/read-batch', {
      cwd: h.workspace,
      items: [{ path: 'link-out.txt' }],
    });
    assert.equal(link.status, 403);
    assert.equal(link.json.code, 'PATH_OUTSIDE_WORKSPACE');
  }

  const badCwd = await post('/bridge/readonly/read-batch', {
    cwd: h.sandbox,
    items: [{ path: 'outside.txt' }],
  });
  assert.equal(badCwd.status, 403);
  assert.equal(badCwd.json.code, 'PATH_OUTSIDE_WORKSPACE');

  const searchSensitive = await post('/bridge/readonly/search', {
    cwd: h.workspace,
    queries: [{ pattern: 'SECRET', path: '.env' }],
  });
  assert.equal(searchSensitive.status, 403);
  assert.equal(searchSensitive.json.code, 'SENSITIVE_PATH_DENIED');

  const searchTraversal = await post('/bridge/readonly/search', {
    cwd: h.workspace,
    queries: [{ pattern: 'OUTSIDE', path: '../outside.txt' }],
  });
  assert.equal(searchTraversal.status, 403);
  assert.equal(searchTraversal.json.code, 'PATH_OUTSIDE_WORKSPACE');
});

test('search: multi-pattern aggregation, glob/path filters and skipped dirs/secrets', async () => {
  const h = await harness();
  const res = await requestJson(`${h.server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: {
      cwd: h.workspace,
      queries: [
        { pattern: 'NEEDLE_A', glob: '*.mjs' },
        { pattern: 'NEEDLE_[AB]', regex: true },
        { pattern: 'NEEDLE_A', path: 'src', maxHits: 1 },
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const [globQuery, regexQuery, cappedQuery] = res.json.queries;

  // NEEDLE_A in *.mjs: sample.mjs x2 + other.mjs x1 + many.mjs x12 = 15.
  assert.equal(globQuery.pattern, 'NEEDLE_A');
  assert.equal(globQuery.regex, false);
  assert.equal(globQuery.totalMatches, 15);
  assert.equal(globQuery.filesWithHits, 3);
  assert.equal(globQuery.hits.length, 15);
  for (const hit of globQuery.hits) {
    assert.match(hit.path, /\.mjs$/);
    assert.ok(!hit.path.startsWith('node_modules/'));
  }

  // NEEDLE_[AB] across workspace: glob query files + docs.md; node_modules/.env skipped.
  assert.equal(regexQuery.regex, true);
  assert.equal(regexQuery.totalMatches, 16);
  assert.equal(regexQuery.filesWithHits, 4);
  for (const hit of regexQuery.hits) {
    assert.ok(!hit.path.startsWith('node_modules/'));
    assert.notEqual(hit.path, '.env');
  }

  // maxHits caps returned hits but totalMatches stays truthful.
  assert.equal(cappedQuery.totalMatches, 15);
  assert.equal(cappedQuery.hits.length, 1);
  assert.equal(cappedQuery.truncated, true);

  assert.equal(res.json.totalMatches, 15 + 16 + 15);
  assert.equal(res.json.truncated, false);

  const invalidRegex = await requestJson(`${h.server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { queries: [{ pattern: '(', regex: true }] },
  });
  assert.equal(invalidRegex.status, 400);
  assert.equal(invalidRegex.json.code, 'INVALID_REGEX');
});

test('search: 4096-byte hard cap trims hits and marks truncated', async () => {
  const h = await harness();
  const res = await requestJson(`${h.server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body: { queries: [{ pattern: 'BULK_TOKEN', maxHits: 100 }] },
  });
  assert.equal(res.status, 200);
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= 4096, `search response exceeded 4096 bytes: ${res.text.length}`);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.truncated, true);
  const query = res.json.queries[0];
  assert.equal(query.totalMatches, 400);
  assert.equal(query.truncated, true);
  assert.ok(query.hits.length > 0 && query.hits.length < 100);
});

/** @param {object} h @param {object} body */
function postSearch(h, body) {
  return requestJson(`${h.server.url}/bridge/readonly/search`, {
    method: 'POST',
    headers: auth(h.discovery.readSecret),
    body,
  });
}

test('search: unsafe regex patterns are rejected fast with UNSAFE_REGEX', async () => {
  const h = await harness();
  const unsafePatterns = [
    '(a+)+',
    '([a-zA-Z]+)*',
    '(a|aa)+',
    '(.+)+',
    '(a+)\\1+',
    '(?:x+x+)+y',
    'a'.repeat(2000),
  ];

  assert.equal(analyzeRegexSafety('NEEDLE_[AB]').safe, true);
  assert.equal(analyzeRegexSafety('(?:alpha|beta)+').safe, true);

  for (const pattern of unsafePatterns) {
    const started = performance.now();
    const verdict = analyzeRegexSafety(pattern);
    const elapsed = performance.now() - started;
    assert.equal(verdict.safe, false, `expected unsafe pattern: ${pattern.slice(0, 40)}`);
    assert.ok(verdict.reason.length > 0, 'unsafe verdict must carry a reason');
    assert.ok(elapsed < 50, `safety analysis took ${elapsed}ms for ${pattern.slice(0, 40)}`);

    const directStart = performance.now();
    const direct = await readonlySearch(
      { queries: [{ pattern, regex: true }] },
      { allowedRoots: [h.workspace] },
    );
    const directElapsed = performance.now() - directStart;
    assert.equal(direct.status, 400);
    assert.equal(direct.body.ok, false);
    assert.equal(direct.body.code, 'UNSAFE_REGEX');
    assert.ok(directElapsed < 50, `direct rejection took ${directElapsed}ms`);
  }

  for (const pattern of ['(a+)+', '([a-zA-Z]+)*', '(a|aa)+', '(.+)+']) {
    const res = await postSearch(h, {
      cwd: h.workspace,
      queries: [{ pattern, regex: true }],
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'UNSAFE_REGEX');
    assert.match(res.json.error, /literal|simplif/i);
  }
});

test('search: scan byte, file and duration budgets truncate gracefully with reasons', async () => {
  const h = await harness();
  const dir = path.join(h.workspace, 'scan-budget');
  fs.mkdirSync(dir, { recursive: true });
  for (let index = 0; index < 12; index += 1) {
    fs.writeFileSync(
      path.join(dir, `file-${String(index).padStart(2, '0')}.txt`),
      `BUDGET_TOKEN line ${index}\n${'q'.repeat(400)}\n`,
    );
  }

  const byteRes = await postSearch(h, {
    cwd: h.workspace,
    queries: [{ pattern: 'BUDGET_TOKEN', path: 'scan-budget' }],
    maxScanBytes: 512,
  });
  assert.equal(byteRes.status, 200);
  assert.equal(byteRes.json.ok, true);
  assert.equal(byteRes.json.truncated, true);
  assert.equal(byteRes.json.truncatedReason, 'MAX_SCAN_BYTES');
  assert.ok(byteRes.json.queries[0].totalMatches >= 1);
  assert.equal(byteRes.json.queries[0].truncated, true);
  assert.equal(byteRes.json.queries[0].truncatedReason, 'MAX_SCAN_BYTES');

  const fileRes = await postSearch(h, {
    cwd: h.workspace,
    queries: [{ pattern: 'BUDGET_TOKEN', path: 'scan-budget' }],
    maxFiles: 3,
  });
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.json.ok, true);
  assert.equal(fileRes.json.truncated, true);
  assert.equal(fileRes.json.truncatedReason, 'MAX_FILES');
  assert.ok(fileRes.json.queries[0].totalMatches <= 3);
  assert.equal(fileRes.json.queries[0].truncated, true);

  const timeRes = await postSearch(h, {
    cwd: h.workspace,
    queries: [{ pattern: 'BUDGET_TOKEN', path: 'scan-budget' }],
    maxDurationMs: 0,
  });
  assert.equal(timeRes.status, 200);
  assert.equal(timeRes.json.ok, true);
  assert.equal(timeRes.json.truncated, true);
  assert.equal(timeRes.json.truncatedReason, 'MAX_DURATION_MS');
  assert.equal(timeRes.json.queries[0].truncated, true);
});

test('search: event loop stays responsive while scanning a large directory', async () => {
  const h = await harness();
  const dir = path.join(h.workspace, 'event-loop');
  fs.mkdirSync(dir, { recursive: true });
  const content = `EVENT_LOOP_TOKEN only here\n${`filler ${'w'.repeat(220)}\n`.repeat(1199)}`;
  for (let index = 0; index < 16; index += 1) {
    fs.writeFileSync(path.join(dir, `part-${String(index).padStart(2, '0')}.txt`), content);
  }

  let ticks = 0;
  let maxGapMs = 0;
  let last = performance.now();
  let done = false;
  const tick = () => {
    if (done) return;
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGapMs) maxGapMs = gap;
    last = now;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);

  let res;
  try {
    res = await postSearch(h, {
      cwd: h.workspace,
      queries: [{ pattern: 'EVENT_LOOP_TOKEN', path: 'event-loop' }],
    });
  } finally {
    done = true;
  }

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.queries[0].totalMatches, 16);
  assert.ok(ticks >= 4, `expected event loop ticks during search, got ${ticks}`);
  assert.ok(maxGapMs < 200, `event loop was blocked for ${maxGapMs}ms`);
});

test('search worker: normal scan returns consistent results off the main thread', async () => {
  const h = await harness();
  let ticks = 0;
  let done = false;
  const tick = () => {
    if (done) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);

  let res;
  try {
    res = await postSearch(h, {
      cwd: h.workspace,
      queries: [{ pattern: 'BULK_TOKEN', glob: '*.txt', maxHits: 5 }],
    });
  } finally {
    done = true;
  }

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.truncated, false);
  const query = res.json.queries[0];
  assert.equal(query.pattern, 'BULK_TOKEN');
  assert.equal(query.regex, false);
  assert.equal(query.totalMatches, 400);
  assert.equal(query.filesWithHits, 1);
  assert.equal(query.hits.length, 5);
  assert.equal(query.truncated, true);
  assert.equal(query.truncatedReason, 'MAX_HITS');
  assert.ok(query.hits.every((hit) => hit.path === 'src/bulk.txt'));
  assert.ok(ticks >= 2, `expected main event loop ticks during worker scan, got ${ticks}`);
});

test('search worker: timeout returns MAX_DURATION_MS and keeps the main loop responsive', async () => {
  const h = await harness();
  const dir = path.join(h.workspace, 'worker-timeout');
  fs.mkdirSync(dir, { recursive: true });
  const chunk = `TIMEOUT_TOKEN ${'a'.repeat(200)}\n`;
  for (let index = 0; index < 40; index += 1) {
    fs.writeFileSync(path.join(dir, `t-${String(index).padStart(2, '0')}.txt`), chunk.repeat(128));
  }

  let ticks = 0;
  let maxGapMs = 0;
  let last = performance.now();
  let done = false;
  const tick = () => {
    if (done) return;
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGapMs) maxGapMs = gap;
    last = now;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);

  let res;
  const started = performance.now();
  try {
    res = await postSearch(h, {
      cwd: h.workspace,
      queries: [{ pattern: 'TIMEOUT_TOKEN', path: 'worker-timeout' }],
      maxDurationMs: 0,
    });
  } finally {
    done = true;
  }
  const elapsed = performance.now() - started;

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.truncated, true);
  assert.equal(res.json.truncatedReason, 'MAX_DURATION_MS');
  const query = res.json.queries[0];
  assert.equal(query.truncated, true);
  assert.equal(query.truncatedReason, 'MAX_DURATION_MS');
  assert.ok(Array.isArray(query.hits));
  assert.ok(elapsed < 1500, `timeout response took ${elapsed}ms`);
  assert.ok(ticks >= 2, `expected main event loop ticks during timeout, got ${ticks}`);
  assert.ok(maxGapMs < 200, `main loop was blocked for ${maxGapMs}ms during timeout`);
});

test('search worker: UNSAFE_REGEX is still rejected on the main thread before worker launch', async () => {
  const h = await harness();
  const started = performance.now();
  const direct = await readonlySearch(
    { cwd: h.workspace, queries: [{ pattern: '(a+)+', regex: true }] },
    { allowedRoots: [h.workspace] },
  );
  const elapsed = performance.now() - started;
  assert.equal(direct.status, 400);
  assert.equal(direct.body.ok, false);
  assert.equal(direct.body.code, 'UNSAFE_REGEX');
  assert.ok(elapsed < 50, `UNSAFE_REGEX rejection took ${elapsed}ms`);

  const viaHttp = await postSearch(h, {
    cwd: h.workspace,
    queries: [{ pattern: '(a|aa)+', regex: true }],
  });
  assert.equal(viaHttp.status, 400);
  assert.equal(viaHttp.json.ok, false);
  assert.equal(viaHttp.json.code, 'UNSAFE_REGEX');
});

test('default cwd: multi-root never gets hijacked by a trusted project root', async () => {
  const h = await harness();
  assert.equal(process.env.CODEX_HOME, TEST_CODEX_HOME);
  assert.equal(process.env.HOME, TEST_HOME);
  assert.equal(process.env.USERPROFILE, TEST_HOME);
  assert.equal(process.env.DSH_BRIDGE_READONLY_WORKSPACES_FILE, TEST_READONLY_FILE);

  const trusted = path.join(h.sandbox, 'codex-trusted-project');
  fs.mkdirSync(trusted, { recursive: true });
  fs.writeFileSync(path.join(trusted, 'trusted.txt'), 'TRUSTED_SECRET\n', 'utf8');
  const allowedRoots = [trusted, h.workspace];

  // No explicit cwd + multiple roots + no verified default => structured error.
  const batchNoDefault = readonlyReadBatch(
    { items: [{ path: 'docs.md' }] },
    { allowedRoots },
  );
  assert.equal(batchNoDefault.status, 400);
  assert.equal(batchNoDefault.body.ok, false);
  assert.equal(batchNoDefault.body.code, 'CWD_REQUIRED');
  assert.match(batchNoDefault.body.error, /explicit cwd/i);

  const searchNoDefault = await readonlySearch(
    { queries: [{ pattern: 'NEEDLE_B' }] },
    { allowedRoots },
  );
  assert.equal(searchNoDefault.status, 400);
  assert.equal(searchNoDefault.body.ok, false);
  assert.equal(searchNoDefault.body.code, 'CWD_REQUIRED');

  // Caller-verified current workspace wins over any other authorized root.
  for (const option of [
    { defaultCwd: h.workspace },
    { currentWorkspace: h.workspace },
    { execRoots: [trusted, h.workspace] },
    { primaryRoots: [h.workspace] },
  ]) {
    const effective =
      'execRoots' in option
        ? { allowedRoots, primaryRoots: [h.workspace], ...option }
        : { allowedRoots, ...option };
    const res = readonlyReadBatch(
      { items: [{ path: 'docs.md' }] },
      effective,
    );
    if ('execRoots' in option) {
      // Multiple explicit execRoots are ambiguous; on their own they must not
      // pick roots[0]. The unique primaryRoots fallback is not consulted when
      // execRoots itself is ambiguous.
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'CWD_REQUIRED');
      continue;
    }
    assert.equal(res.status, 200, `expected success for ${JSON.stringify(Object.keys(option))}`);
    assert.equal(res.body.ok, true);
    assert.match(res.body.items[0].content, /NEEDLE_B/);
  }

  const batchExecUnique = readonlyReadBatch(
    { items: [{ path: 'docs.md' }] },
    { allowedRoots, execRoots: [h.workspace] },
  );
  assert.equal(batchExecUnique.status, 200);
  assert.equal(batchExecUnique.body.ok, true);
  assert.match(batchExecUnique.body.items[0].content, /NEEDLE_B/);

  const searchDefault = await readonlySearch(
    { queries: [{ pattern: 'NEEDLE_B' }] },
    { allowedRoots, primaryRoots: [h.workspace] },
  );
  assert.equal(searchDefault.status, 200);
  assert.equal(searchDefault.body.ok, true);
  assert.ok(searchDefault.body.totalMatches >= 1);

  // A caller default outside every authorized root fails closed.
  const outsideDefault = readonlyReadBatch(
    { items: [{ path: 'docs.md' }] },
    { allowedRoots, defaultCwd: h.sandbox },
  );
  assert.equal(outsideDefault.status, 403);
  assert.equal(outsideDefault.body.code, 'PATH_OUTSIDE_WORKSPACE');
});
