/**
 * W3-C wiring tests: delta ledger routes on the unified bridge server,
 * graceful degradation without a ledger, and the local ledger-report CLI helpers.
 *
 * Zero external dependencies; no child_process, no network beyond loopback.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { SqliteDeltaLedger, isSqliteAvailable } from '../dsh-plugin/lib/core/sqlite-ledger.mjs';
import { parseLedgerReportArgs, runLedgerReport } from '../scripts/ledger-report.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3c-bridge-delta-'));
const dbPath = path.join(sandboxRoot, 'ledger.sqlite');
const sqliteAvailable = isSqliteAvailable();

/** @type {SqliteDeltaLedger|null} */
let ledger = null;

if (sqliteAvailable) {
  ledger = new SqliteDeltaLedger({ dbPath });
  // baseline codex: 1 request, input 1000 / cached 400 / output 200
  ledger.recordRequestDelta({
    provider: 'codex',
    mode: 'consult',
    experimentTag: 'exp-w3c',
    cohort: 'baseline',
    timestamp: '2026-07-01T00:00:00.000Z',
    sessionId: 's-base',
    turnId: 't-base',
    requestSeq: 0,
    model: 'gpt-5.1-codex',
    inputTokens: 1000,
    cachedInputTokens: 400,
    uncachedInputTokens: 600,
    outputTokens: 200,
    elapsedMs: 1200,
    toolCallsCount: 2,
  });
  // baseline agy: 1 request, input 500 / cached 100 / output 50
  ledger.recordRequestDelta({
    provider: 'agy',
    mode: 'consult',
    experimentTag: 'exp-w3c',
    cohort: 'baseline',
    timestamp: '2026-07-01T00:00:01.000Z',
    sessionId: 's-agy',
    turnId: 't-agy',
    requestSeq: 0,
    model: 'gemini-4',
    inputTokens: 500,
    cachedInputTokens: 100,
    uncachedInputTokens: 400,
    outputTokens: 50,
    elapsedMs: 500,
    toolCallsCount: 0,
  });
  // treatment codex: 1 request, input 600 / cached 500 / output 100
  ledger.recordRequestDelta({
    provider: 'codex',
    mode: 'consult',
    experimentTag: 'exp-w3c',
    cohort: 'treatment',
    timestamp: '2026-07-01T00:00:05.000Z',
    sessionId: 's-treat',
    turnId: 't-treat',
    requestSeq: 0,
    model: 'gpt-5.1-codex',
    inputTokens: 600,
    cachedInputTokens: 500,
    uncachedInputTokens: 100,
    outputTokens: 100,
    elapsedMs: 800,
    toolCallsCount: 1,
  });
}

after(() => {
  try {
    if (ledger) ledger.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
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

test(
  'bridge ledger routes: 401 without auth, filtered deltas, A/B comparison, status summary',
  { skip: !sqliteAvailable },
  async () => {
    const server = await startUnifiedBridgeServer({
      port: 0,
      discoveryDir: false,
      pluginRoot: PLUGIN_ROOT,
      deltaLedger: ledger,
    });
    try {
      const readSecret = server.clients.codex.readSecret;

      // Unauthenticated access is refused.
      const anon = await requestJson(`${server.url}/bridge/ledger/deltas`);
      assert.equal(anon.status, 401);
      assert.equal(anon.json.ok, false);

      // GET deltas with a provider filter.
      const getDeltas = await requestJson(
        `${server.url}/bridge/ledger/deltas?provider=codex&limit=10`,
        { headers: auth(readSecret) },
      );
      assert.equal(getDeltas.status, 200);
      assert.equal(getDeltas.json.ok, true);
      assert.equal(getDeltas.json.available, true);
      assert.equal(getDeltas.json.count, 2);
      assert.equal(getDeltas.json.deltas.length, 2);
      assert.ok(getDeltas.json.deltas.every((delta) => delta.provider === 'codex'));
      assert.equal(getDeltas.json.summary.totalRequests, 2);
      assert.equal(getDeltas.json.summary.totalTurns, 2);
      assert.equal(getDeltas.json.summary.totals.inputTokens, 1600);

      // POST deltas reads filters from the body.
      const postDeltas = await requestJson(`${server.url}/bridge/ledger/deltas`, {
        method: 'POST',
        headers: auth(readSecret),
        body: { provider: 'agy', limit: 5 },
      });
      assert.equal(postDeltas.status, 200);
      assert.equal(postDeltas.json.available, true);
      assert.equal(postDeltas.json.count, 1);
      assert.equal(postDeltas.json.deltas[0].provider, 'agy');
      assert.equal(postDeltas.json.summary.totalRequests, 1);

      // GET A/B comparison (cohort mode).
      const abGet = await requestJson(
        `${server.url}/bridge/ledger/ab?provider=codex&experimentTag=exp-w3c`,
        { headers: auth(readSecret) },
      );
      assert.equal(abGet.status, 200);
      assert.equal(abGet.json.ok, true);
      assert.equal(abGet.json.available, true);
      assert.equal(abGet.json.comparison.baseline.totalRequests, 1);
      assert.equal(abGet.json.comparison.treatment.totalRequests, 1);
      assert.equal(abGet.json.comparison.baseline.inputTokensPerTurn, 1000);
      assert.equal(abGet.json.comparison.treatment.inputTokensPerTurn, 600);
      assert.equal(abGet.json.comparison.delta.inputTokensPerTurnPct, -40);
      assert.equal(abGet.json.comparison.delta.requestsPerTurnPct, 0);
      assert.equal(abGet.json.comparison.delta.cacheHitRateDiff, 0.4333);

      // POST A/B comparison (split-at mode).
      const abPost = await requestJson(`${server.url}/bridge/ledger/ab`, {
        method: 'POST',
        headers: auth(readSecret),
        body: {
          provider: 'codex',
          splitAtMs: Date.parse('2026-07-01T00:00:03.000Z'),
        },
      });
      assert.equal(abPost.status, 200);
      assert.equal(abPost.json.available, true);
      assert.equal(abPost.json.comparison.baseline.totalRequests, 1);
      assert.equal(abPost.json.comparison.treatment.totalRequests, 1);

      // Status exposes the lightweight ledger summary alongside legacy fields.
      const status = await requestJson(`${server.url}/bridge/status`, {
        headers: auth(readSecret),
      });
      assert.equal(status.status, 200);
      assert.equal(status.json.ok, true);
      assert.equal(status.json.deltaLedger.available, true);
      assert.equal(status.json.deltaLedger.totalRequests, 3);
      assert.equal(status.json.deltaLedger.totalTurns, 3);
      assert.equal(status.json.deltaLedger.cacheHitRate, 0.4762);
    } finally {
      await server.close();
    }
  },
);

test('bridge ledger routes degrade gracefully when no deltaLedger is injected', async () => {
  const server = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: false,
    pluginRoot: PLUGIN_ROOT,
  });
  try {
    const readSecret = server.clients.codex.readSecret;

    const deltas = await requestJson(
      `${server.url}/bridge/ledger/deltas?provider=codex`,
      { headers: auth(readSecret) },
    );
    assert.equal(deltas.status, 200);
    assert.deepEqual(deltas.json, { ok: true, available: false, deltas: [] });

    const ab = await requestJson(`${server.url}/bridge/ledger/ab?provider=codex`, {
      headers: auth(readSecret),
    });
    assert.equal(ab.status, 200);
    assert.deepEqual(ab.json, { ok: true, available: false, comparison: null });

    const status = await requestJson(`${server.url}/bridge/status`, {
      headers: auth(readSecret),
    });
    assert.equal(status.status, 200);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.deltaLedger, undefined);
  } finally {
    await server.close();
  }
});

test('parseLedgerReportArgs parses every flag and validates bad input', () => {
  const defaults = parseLedgerReportArgs([]);
  assert.equal(defaults.dbPath, '');
  assert.equal(defaults.provider, '');
  assert.equal(defaults.limit, 20);
  assert.equal(defaults.ab, false);
  assert.equal(defaults.splitAtMs, null);
  assert.equal(defaults.experimentTag, '');
  assert.equal(defaults.readGuardMetricsPath, '');
  assert.equal(defaults.json, false);

  const parsed = parseLedgerReportArgs([
    '--db',
    '/tmp/ledger.sqlite',
    '--provider',
    'codex',
    '--limit',
    '5',
    '--ab',
    '--split-at',
    '2026-06-01T12:00:00.000Z',
    '--experiment',
    'exp-1',
    '--read-guard',
    '/tmp/read-guard.jsonl',
    '--json',
  ]);
  assert.equal(parsed.dbPath, '/tmp/ledger.sqlite');
  assert.equal(parsed.provider, 'codex');
  assert.equal(parsed.limit, 5);
  assert.equal(parsed.ab, true);
  assert.equal(parsed.splitAtMs, Date.parse('2026-06-01T12:00:00.000Z'));
  assert.equal(parsed.experimentTag, 'exp-1');
  assert.equal(parsed.readGuardMetricsPath, '/tmp/read-guard.jsonl');
  assert.equal(parsed.json, true);

  const numericSplit = parseLedgerReportArgs(['--split-at', '1780000000000']);
  assert.equal(numericSplit.splitAtMs, 1780000000000);

  assert.throws(() => parseLedgerReportArgs(['--provider', 'bogus']), /invalid --provider/);
  assert.throws(() => parseLedgerReportArgs(['--limit', '0']), /invalid --limit/);
  assert.throws(() => parseLedgerReportArgs(['--split-at', 'not-a-date']), /invalid --split-at/);
  assert.throws(() => parseLedgerReportArgs(['--db']), /missing value/);
  assert.throws(() => parseLedgerReportArgs(['--bogus']), /unknown argument/);
});

test(
  'runLedgerReport renders recent deltas, JSON output and A/B comparison on a temp SQLite db',
  { skip: !sqliteAvailable },
  () => {
    // Human-readable detail output (most recent 2 rows).
    const human = runLedgerReport({ dbPath, limit: 2 });
    assert.equal(human.ok, true);
    assert.equal(human.summary.totalRequests, 3);
    assert.equal(human.deltas.length, 2);
    assert.equal(human.deltas[1].provider, 'codex');
    assert.equal(human.deltas[1].model, 'gpt-5.1-codex');
    assert.match(human.output, /总请求数: 3/);
    assert.match(human.output, /总 turn: 3/);
    assert.match(human.output, /平均请求\/turn: 1/);
    assert.match(human.output, /input: 2100/);
    assert.match(human.output, /cached: 1000/);
    assert.match(human.output, /uncached: 1100/);
    assert.match(human.output, /output: 350/);
    assert.match(human.output, /缓存命中率: 47\.6%/);
    assert.match(human.output, /gpt-5\.1-codex/);
    assert.ok(human.output.includes('toolCalls') && human.output.includes('elapsedMs'));

    // Provider-filtered human report.
    const codexOnly = runLedgerReport({ dbPath, provider: 'codex', limit: 5 });
    assert.equal(codexOnly.summary.totalRequests, 2);
    assert.equal(codexOnly.deltas.length, 2);
    assert.ok(codexOnly.deltas.every((delta) => delta.provider === 'codex'));
    assert.ok(!codexOnly.output.includes('gemini-4'));

    // JSON report is directly parseable.
    const jsonReport = runLedgerReport({ dbPath, limit: 2, json: true });
    const parsedJson = JSON.parse(jsonReport.output);
    assert.equal(parsedJson.ok, true);
    assert.equal(parsedJson.summary.totalRequests, 3);
    assert.equal(parsedJson.deltas.length, 2);
    assert.equal(parsedJson.comparison, undefined);

    // A/B comparison (cohort mode) prints baseline vs treatment table.
    const ab = runLedgerReport({
      dbPath,
      provider: 'codex',
      experimentTag: 'exp-w3c',
      ab: true,
    });
    assert.equal(ab.comparison.baseline.totalRequests, 1);
    assert.equal(ab.comparison.treatment.totalRequests, 1);
    assert.equal(ab.comparison.delta.inputTokensPerTurnPct, -40);
    assert.match(ab.output, /baseline vs treatment/);
    assert.match(ab.output, /指标 \| baseline \| treatment \| delta/);
    assert.match(ab.output, /inputTokensPerTurn/);
    assert.match(ab.output, /-40\.0%/);

    // A/B comparison (split-at mode) and JSON output.
    const split = runLedgerReport({
      dbPath,
      provider: 'codex',
      ab: true,
      splitAtMs: Date.parse('2026-07-01T00:00:03.000Z'),
      json: true,
    });
    const parsedSplit = JSON.parse(split.output);
    assert.equal(parsedSplit.comparison.baseline.totalRequests, 1);
    assert.equal(parsedSplit.comparison.treatment.totalRequests, 1);

    // A missing database file fails loudly instead of silently creating an empty one.
    assert.throws(
      () => runLedgerReport({ dbPath: path.join(sandboxRoot, 'missing.sqlite') }),
      /ledger database not found/,
    );
  },
);
