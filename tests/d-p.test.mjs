/**
 * Batch D Wave 0 - Chunk P (D-2 Codex long wait).
 *
 * Covers:
 *   - host budget formula: unproven 60s host => 40s business wait; 75s/180s/
 *     300s/600s/660s proven tiers => 55s/160s/280s/540s/540s;
 *   - two-phase calibration challenge, proof file content and immediate
 *     invalidation on epoch/fingerprint/expiry/explicit invalidation;
 *   - D-2 shard planning: 540s -> 225s + 225s + 90s, HTTP fragments <= 240s;
 *   - Batch B (D-2 off) stays at 270s waitOptions cap / 240s total budget /
 *     max two extra continuations;
 *   - D-2 guard continues without attempt cap or progress but stops on
 *     terminal / stalled / ask / approval / cancellation;
 *   - real stdio-free MCP client calls against a loopback mock bridge with a
 *     virtual clock (no 540s sleeps, no child_process, never writes $HOME);
 *   - notifications/cancelled destroys the in-flight HTTP request in well
 *     under 2s, never hot-retries and never disturbs another wait consumer.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  CALIBRATION_TIERS_SEC,
  beginBudgetCalibrationProbe,
  computeCodexD2WaitBudget,
  confirmBudgetCalibrationReceipt,
  hostBudgetProofPath,
  invalidateHostBudgetProof,
  loadHostBudgetProof,
} from '../clients/codex-plugin/bin/lib/host-budget.mjs';
import {
  D2_WAIT_HTTP_FRAGMENT_MAX_MS,
  D2_WAIT_MAX_TOTAL_MS,
  D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS,
  WAIT_SEGMENT_MAX_MS,
  WAIT_TOTAL_BUDGET_MS,
  planD2WaitFragments,
  resolveWaitDeadlineAt,
  resolveWaitFragmentBudget,
  waitOptions,
} from '../clients/codex-plugin/bin/lib/wait-timeout.mjs';
import {
  shouldAutoContinueBatchWait,
  shouldAutoContinueWait,
} from '../clients/codex-plugin/bin/lib/economy-guard.mjs';
import { callTool, dispatch } from '../clients/codex-plugin/bin/tri-codex-mcp.mjs';

const temporaryDirs = [];
after(() => {
  for (const dir of temporaryDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failures */
    }
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

const ENV_KEYS = [
  'DSH_CODEX_CLIENT_FILE',
  'DSH_CODEX_RUNTIME_DIR',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_PILOT_CODEX_LONG_WAIT',
  'DSH_BRIDGE_CLIENT_AUTO_CONTINUE',
  'DSH_BRIDGE_CODEX_AUTO_CONTINUE',
  'DSH_BRIDGE_VERBOSE_RESPONSE',
];

async function withEnv(overrides, fn) {
  const previous = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function writeDiscovery(dir, port, extra = {}) {
  const file = path.join(dir, 'dsh-codex-client.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: 1,
        clientId: 'codex',
        host: '127.0.0.1',
        port,
        url: `http://127.0.0.1:${port}`,
        bootId: 'boot-dp',
        readSecret: 'r'.repeat(32),
        consultSecret: 'c'.repeat(32),
        execSecret: 'e'.repeat(32),
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
  return file;
}

/**
 * Loopback mock bridge.  The handler returns `{body, status?}` to send a JSON
 * response, or `undefined` to hold the request open (used by the cancellation
 * test).  Requests are recorded with a per-request `aborted` flag.
 */
function startBridge(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch {
        body = null;
      }
      const record = {
        method: req.method,
        pathname: new URL(req.url || '/', 'http://127.0.0.1').pathname,
        body,
        aborted: false,
        closed: false,
        res,
      };
      // On the server side the *response* close event is the reliable
      // disconnect signal: request 'close' fires as soon as the body is read.
      res.on('close', () => {
        record.closed = true;
        if (!res.writableEnded) record.aborted = true;
      });
      requests.push(record);
      try {
        const result = await handler(record, requests);
        if (result && !res.writableEnded) {
          const status = typeof result.status === 'number' ? result.status : 200;
          const payload = Object.prototype.hasOwnProperty.call(result, 'body')
            ? result.body
            : result;
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        }
      } catch {
        if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'MOCK_BRIDGE_ERROR' }));
        }
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        respond(record, payload, status = 200) {
          if (!record || record.res.writableEnded) return false;
          record.res.writeHead(status, { 'content-type': 'application/json' });
          record.res.end(JSON.stringify(payload));
          return true;
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

function fakeClock(start) {
  const originalNow = Date.now;
  const clock = { now: start };
  Date.now = () => clock.now;
  clock.restore = () => {
    Date.now = originalNow;
  };
  return clock;
}

function parseHttpResult(result, expectError = false) {
  assert.equal(result.isError === true, expectError, JSON.stringify(result));
  assert.ok(Array.isArray(result.content) && result.content.length === 1);
  const text = String(result.content[0].text);
  const newline = text.indexOf('\n');
  if (newline === -1) return { status: null, body: null, text };
  const statusMatch = /^HTTP (\d{3})$/.exec(text.slice(0, newline));
  let body = null;
  try {
    body = JSON.parse(text.slice(newline + 1));
  } catch {
    body = null;
  }
  return { status: statusMatch ? Number(statusMatch[1]) : null, body, text };
}

function parseToolResult(result) {
  return parseHttpResult(result, false).body;
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = performance.now();
  while (!predicate()) {
    if (performance.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function seedProof({ runtimeDir, epoch, fingerprint, clock, tierSec = 600, declaredBudgetMs = 660_000 }) {
  const begin = await beginBudgetCalibrationProbe({
    tierSec,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    declaredBudgetMs,
    now: () => clock.now,
    waitFn: async (ms) => {
      clock.now += ms;
    },
  });
  const confirmed = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: () => clock.now,
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  return confirmed.proof;
}

/* ------------------------------------------------------------------ *
 * 1. Budget formula
 * ------------------------------------------------------------------ */

test('D-2 budget formula: unproven 60s => 40s; proven 75/180/300/600/660 => 55/160/280/540/540s', () => {
  const base = 1_000_000;
  const cases = [
    [0, 40_000],
    [75_000, 55_000],
    [180_000, 160_000],
    [300_000, 280_000],
    [600_000, 540_000],
    [660_000, 540_000],
  ];
  for (const [proven, expected] of cases) {
    const budget = computeCodexD2WaitBudget({
      requestedWaitMs: 540_000,
      provenHostBudgetMs: proven,
      startedAt: base,
      now: base,
    });
    assert.equal(budget.effectiveWaitMs, expected, `proven=${proven}`);
  }
  for (const bad of [0, -1, NaN, 'oops', null, undefined]) {
    const budget = computeCodexD2WaitBudget({
      requestedWaitMs: 540_000,
      provenHostBudgetMs: bad,
      startedAt: base,
      now: base,
    });
    assert.equal(budget.effectiveWaitMs, 40_000, `invalid proven=${String(bad)}`);
  }
  // A shorter request wins; a declaration can never raise the proven ceiling.
  assert.equal(
    computeCodexD2WaitBudget({
      requestedWaitMs: 20_000,
      provenHostBudgetMs: 600_000,
      startedAt: base,
      now: base,
    }).effectiveWaitMs,
    20_000,
  );
  assert.equal(
    computeCodexD2WaitBudget({
      requestedWaitMs: 540_000,
      provenHostBudgetMs: 0,
      declaredBudgetMs: 660_000,
      startedAt: base,
      now: base,
    }).effectiveWaitMs,
    40_000,
  );
  // An inherited absolute deadline can only shorten the wait.
  assert.equal(
    computeCodexD2WaitBudget({
      requestedWaitMs: 540_000,
      provenHostBudgetMs: 600_000,
      inheritedDeadline: base + 60_000,
      startedAt: base,
      now: base,
    }).effectiveWaitMs,
    45_000,
  );
  assert.equal(D2_WAIT_MAX_TOTAL_MS, 540_000);
  assert.deepEqual([...CALIBRATION_TIERS_SEC], [75, 180, 300, 600]);
  assert.equal(Object.isFrozen(CALIBRATION_TIERS_SEC), true);
  assert.equal(D2_WAIT_HTTP_FRAGMENT_MAX_MS, 240_000);
  assert.equal(D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS, 225_000);
});

/* ------------------------------------------------------------------ *
 * 2. Two-phase challenge calibration
 * ------------------------------------------------------------------ */

test('two-phase challenge proves 600s and writes the atomic proof file', async () => {
  const dir = tempDir('d-p-host-ok-');
  const runtimeDir = path.join(dir, 'runtime');
  let now = 5_000_000;
  const epoch = 'epoch-ok';
  const fingerprint = 'fp-ok';

  const begin = await beginBudgetCalibrationProbe({
    tierSec: 600,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    declaredBudgetMs: 660_000,
    now: () => now,
    waitFn: async (ms) => {
      now += ms;
    },
  });
  assert.equal(begin.ok, true);
  assert.equal(begin.targetBudgetMs, 600_000);
  assert.equal(begin.completedWaitAt - begin.startedAt, 600_000);
  assert.match(begin.probeId, /^probe_/);
  assert.match(begin.challenge, /^[0-9a-f]{64}$/);

  const confirmed = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: () => now,
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.proofFile, hostBudgetProofPath(runtimeDir));

  const stored = JSON.parse(fs.readFileSync(confirmed.proofFile, 'utf8'));
  assert.deepEqual(
    Object.keys(stored).sort(),
    [
      'connectionEpoch',
      'declaredBudgetMs',
      'evidenceType',
      'expiresAt',
      'hostFingerprint',
      'provenHostBudgetMs',
      'schemaVersion',
      'verifiedAt',
    ].sort(),
  );
  assert.equal(stored.schemaVersion, 1);
  assert.equal(stored.evidenceType, 'roundtrip_probe');
  assert.equal(stored.hostFingerprint, fingerprint);
  assert.equal(stored.connectionEpoch, epoch);
  assert.equal(stored.declaredBudgetMs, 660_000);
  assert.equal(stored.provenHostBudgetMs, 600_000);
  assert.equal(stored.verifiedAt, now);
  assert.ok(stored.expiresAt > stored.verifiedAt);

  // The challenge is single-use.
  const replay = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: () => now,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'PROBE_NOT_FOUND');

  const loaded = loadHostBudgetProof({
    runtimeDir,
    now: () => now,
    hostFingerprint: fingerprint,
    connectionEpoch: epoch,
  });
  assert.equal(loaded.provenHostBudgetMs, 600_000);
  assert.equal(
    computeCodexD2WaitBudget({
      requestedWaitMs: 540_000,
      provenHostBudgetMs: loaded.provenHostBudgetMs,
      startedAt: now,
      now,
    }).effectiveWaitMs,
    540_000,
  );
  assert.deepEqual(
    fs.readdirSync(path.dirname(confirmed.proofFile)).filter((name) => name.endsWith('.tmp')),
    [],
    'atomic write must not leave temporary files behind',
  );
});

test('challenge failures: wrong challenge, epoch, fingerprint, early wait, late receipt', async () => {
  const dir = tempDir('d-p-host-fail-');
  const runtimeDir = path.join(dir, 'runtime');
  const epoch = 'epoch-fail';
  const fingerprint = 'fp-fail';

  async function issue({ tierSec = 75, advance = true, start = 1_000_000 } = {}) {
    let now = start;
    const begin = await beginBudgetCalibrationProbe({
      tierSec,
      connectionEpoch: epoch,
      hostFingerprint: fingerprint,
      runtimeDir,
      now: () => now,
      waitFn: advance ? async (ms) => { now += ms; } : async () => {},
    });
    return { begin, getNow: () => now };
  }

  let { begin } = await issue();
  let result = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: '0'.repeat(64),
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: begin.completedWaitAt,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CHALLENGE_MISMATCH');
  result = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: begin.completedWaitAt,
  });
  assert.equal(result.code, 'PROBE_NOT_FOUND', 'a failed redemption still consumes the challenge');

  ({ begin } = await issue());
  result = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: 'epoch-other',
    hostFingerprint: fingerprint,
    runtimeDir,
    now: begin.completedWaitAt,
  });
  assert.equal(result.code, 'PROBE_EPOCH_MISMATCH');

  ({ begin } = await issue());
  result = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: 'fp-other',
    runtimeDir,
    now: begin.completedWaitAt,
  });
  assert.equal(result.code, 'PROBE_FINGERPRINT_MISMATCH');

  ({ begin } = await issue({ advance: false }));
  result = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: begin.startedAt + 1000,
  });
  assert.equal(result.code, 'PROBE_WAIT_INCOMPLETE');

  ({ begin } = await issue());
  result = confirmBudgetCalibrationReceipt({
    probeId: begin.probeId,
    challenge: begin.challenge,
    connectionEpoch: epoch,
    hostFingerprint: fingerprint,
    runtimeDir,
    now: begin.completedWaitAt + 5 * 60_000 + 1,
  });
  assert.equal(result.code, 'RECEIPT_EXPIRED');

  await assert.rejects(
    () =>
      beginBudgetCalibrationProbe({
        tierSec: 123,
        connectionEpoch: epoch,
        hostFingerprint: fingerprint,
        runtimeDir,
      }),
    /INVALID_CALIBRATION_TIER/,
  );
  assert.equal(fs.existsSync(hostBudgetProofPath(runtimeDir)), false);
});

test('proof invalidates on epoch change, fingerprint change, expiry and explicit invalidation', async () => {
  const dir = tempDir('d-p-host-invalidate-');
  const runtimeDir = path.join(dir, 'runtime');
  let now = 2_000_000;
  const epoch = 'epoch-A';
  const fingerprint = 'fp-A';
  const file = hostBudgetProofPath(runtimeDir);

  async function issueGood() {
    const begin = await beginBudgetCalibrationProbe({
      tierSec: 75,
      connectionEpoch: epoch,
      hostFingerprint: fingerprint,
      runtimeDir,
      now: () => now,
      waitFn: async (ms) => {
        now += ms;
      },
    });
    const confirmed = confirmBudgetCalibrationReceipt({
      probeId: begin.probeId,
      challenge: begin.challenge,
      connectionEpoch: epoch,
      hostFingerprint: fingerprint,
      runtimeDir,
      now: () => now,
    });
    assert.equal(confirmed.ok, true);
    return confirmed.proof;
  }

  let proof = await issueGood();
  assert.equal(
    loadHostBudgetProof({ runtimeDir, now: () => now, hostFingerprint: fingerprint, connectionEpoch: epoch })
      .provenHostBudgetMs,
    75_000,
  );

  // connectionEpoch changed
  assert.equal(
    loadHostBudgetProof({
      runtimeDir,
      now: () => now,
      hostFingerprint: fingerprint,
      connectionEpoch: 'epoch-B',
    }),
    null,
  );
  assert.equal(fs.existsSync(file), false);

  // hostFingerprint changed
  await issueGood();
  assert.equal(
    loadHostBudgetProof({ runtimeDir, now: () => now, hostFingerprint: 'fp-B', connectionEpoch: epoch }),
    null,
  );
  assert.equal(fs.existsSync(file), false);

  // expiry
  proof = await issueGood();
  assert.equal(
    loadHostBudgetProof({ runtimeDir, now: () => proof.expiresAt, hostFingerprint: fingerprint, connectionEpoch: epoch }),
    null,
  );
  assert.equal(fs.existsSync(file), false);

  // explicit invalidation (host timeout / disconnect / operator request)
  await issueGood();
  const invalidated = invalidateHostBudgetProof({ runtimeDir, now: () => now, reason: 'host_timeout' });
  assert.equal(invalidated.ok, true);
  assert.equal(invalidated.invalidated, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(loadHostBudgetProof({ runtimeDir, now: () => now }), null);
  const again = invalidateHostBudgetProof({ runtimeDir, now: () => now, reason: 'host_timeout' });
  assert.equal(again.ok, true);
  assert.equal(again.invalidated, false);
});

/* ------------------------------------------------------------------ *
 * 3. Shard planning + Batch B compatibility
 * ------------------------------------------------------------------ */

test('D-2 plans 540s as 225s + 225s + 90s while Batch B stays at 270s/240s', () => {
  const base = 1_800_000_000_000;
  const plan = planD2WaitFragments({
    requestedWaitMs: 540_000,
    provenHostBudgetMs: 600_000,
    startedAt: base,
    now: base,
  });
  assert.equal(plan.budget.effectiveWaitMs, 540_000);
  assert.deepEqual(plan.fragments.map((fragment) => fragment.payloadMs), [225_000, 225_000, 90_000]);
  assert.deepEqual(plan.fragments.map((fragment) => fragment.transportMs), [240_000, 240_000, 105_000]);
  assert.equal(plan.totalPayloadMs, 540_000);
  for (const fragment of plan.fragments) {
    assert.ok(fragment.payloadMs <= D2_WAIT_PAYLOAD_FRAGMENT_MAX_MS);
    assert.ok(fragment.transportMs <= D2_WAIT_HTTP_FRAGMENT_MAX_MS);
    assert.ok(fragment.transportMs - fragment.payloadMs >= 15_000);
    assert.equal(fragment.feasible, true);
  }

  const with660 = planD2WaitFragments({
    requestedWaitMs: 540_000,
    provenHostBudgetMs: 660_000,
    startedAt: base,
    now: base,
  });
  assert.deepEqual(with660.fragments.map((fragment) => fragment.payloadMs), [225_000, 225_000, 90_000]);

  const expectations = [
    [0, [40_000]],
    [75_000, [55_000]],
    [180_000, [160_000]],
    [300_000, [225_000, 55_000]],
    [600_000, [225_000, 225_000, 90_000]],
  ];
  for (const [proven, expected] of expectations) {
    const planned = planD2WaitFragments({
      requestedWaitMs: 540_000,
      provenHostBudgetMs: proven,
      startedAt: base,
      now: base,
    });
    assert.deepEqual(
      planned.fragments.map((fragment) => fragment.payloadMs),
      expected,
      `proven=${proven}`,
    );
  }
  const inherited = planD2WaitFragments({
    requestedWaitMs: 540_000,
    provenHostBudgetMs: 600_000,
    inheritedDeadline: base + 60_000,
    startedAt: base,
    now: base,
  });
  assert.deepEqual(inherited.fragments.map((fragment) => fragment.payloadMs), [45_000]);

  // Batch B (D-2 off) is untouched.
  assert.equal(WAIT_TOTAL_BUDGET_MS, 240_000);
  assert.equal(WAIT_SEGMENT_MAX_MS, 270_000);
  const legacy = waitOptions({ timeoutSec: 540 });
  assert.equal(legacy.payload.timeoutMs, 270_000);
  assert.equal(legacy.payload.timeoutSec, 270);
  assert.equal(legacy.httpMs, 285_000);
  const legacyFragment = resolveWaitFragmentBudget({
    remainingMs: 240_000,
    requestedPayloadMs: 270_000,
  });
  assert.equal(legacyFragment.transportMs, 240_000);
  assert.equal(legacyFragment.payloadMs, 225_000);
  const locked = resolveWaitDeadlineAt({
    nowMs: base,
    totalBudgetMs: 240_000,
    deadlineAtMs: base + 900_000,
  });
  assert.equal(locked.deadlineAtMs, base + 240_000);
});

/* ------------------------------------------------------------------ *
 * 4. Economy guard D-2 branch
 * ------------------------------------------------------------------ */

test('D-2 guard ignores attempt cap/progress but stops on terminal, stalled, ask, approval or cancel', () => {
  const active = { ok: true, status: 'still_running', sessionId: 'sess-guard', streamedChars: 10 };
  const d2 = { attempt: 99, maxExtraAttempts: 2, remainingBudgetMs: 60_000, d2LongWaitActive: true };
  assert.equal(shouldAutoContinueWait(null, active, d2), true);
  assert.equal(
    shouldAutoContinueWait(active, active, d2),
    true,
    'D-2 continuation is controlled by the target being active, not by stream progress',
  );
  assert.equal(shouldAutoContinueWait(null, active, { ...d2, remainingBudgetMs: 1 }), true);
  assert.equal(shouldAutoContinueWait(null, active, { ...d2, remainingBudgetMs: 0 }), false);
  assert.equal(shouldAutoContinueWait(null, active, { ...d2, signalAborted: true }), false);
  assert.equal(
    shouldAutoContinueWait(null, active, { ...d2, totalDeadline: 100, now: 101, remainingBudgetMs: undefined }),
    false,
  );

  for (const payload of [
    { ...active, stalled: true },
    { ...active, timedOut: true },
    { ...active, status: 'completed', replyReceived: true },
    { ...active, status: 'waiting_for_user', blockedOnUserQuestion: true },
    { ...active, pendingApprovalsCount: 1 },
    { ...active, pendingAsksCount: 1 },
    { ...active, status: 'failed' },
    { ...active, ok: false },
    { ...active, steerInterrupted: true },
  ]) {
    assert.equal(shouldAutoContinueWait(null, payload, d2), false, JSON.stringify(payload));
  }
  assert.equal(
    shouldAutoContinueWait(
      null,
      { ok: true, waitStatus: 'timeout', taskStatus: 'running', running: true },
      d2,
    ),
    true,
    'a normal shard timeout against a live target keeps waiting',
  );

  // Batch B default behavior must remain unchanged.
  assert.equal(
    shouldAutoContinueWait(null, active, { attempt: 2, maxExtraAttempts: 2, remainingBudgetMs: 60_000 }),
    false,
  );
  assert.equal(
    shouldAutoContinueWait(
      null,
      { ok: true, status: 'still_running', sessionId: 'sess-guard' },
      { attempt: 0, maxExtraAttempts: 2, remainingBudgetMs: 60_000 },
    ),
    false,
  );

  const batchActive = {
    ok: true,
    results: [
      { sessionId: 'a', status: 'still_running', streamedChars: 10 },
      { sessionId: 'b', status: 'still_running', phase: 'p' },
    ],
  };
  const batchD2 = { attempt: 99, d2LongWaitActive: true, remainingBudgetMs: 60_000 };
  assert.equal(shouldAutoContinueBatchWait(null, batchActive, batchD2), true);
  assert.equal(shouldAutoContinueBatchWait(null, batchActive, { ...batchD2, remainingBudgetMs: 0 }), false);
  for (const blocked of [
    { sessionId: 'b', status: 'waiting_for_user' },
    { sessionId: 'b', status: 'still_running', pendingAsksCount: 1 },
    { sessionId: 'b', status: 'still_running', pendingApprovalsCount: 1 },
    { sessionId: 'b', status: 'still_running', stalled: true },
    { sessionId: 'b', status: 'still_running', timedOut: true },
    { sessionId: 'b', status: 'completed', replyReceived: true },
  ]) {
    assert.equal(
      shouldAutoContinueBatchWait(null, { ok: true, results: [batchActive.results[0], blocked] }, batchD2),
      false,
      JSON.stringify(blocked),
    );
  }
  assert.equal(
    shouldAutoContinueBatchWait(null, batchActive, {
      attempt: 2,
      maxExtraAttempts: 2,
      remainingBudgetMs: 60_000,
    }),
    false,
    'Batch B attempt cap still applies when D-2 is off',
  );
});

/* ------------------------------------------------------------------ *
 * 5. MCP dsh_pilots + initialize invalidation
 * ------------------------------------------------------------------ */

test('dsh_pilots reports identity/status, validates actions, and initialize invalidates the proof', async () => {
  const dir = tempDir('d-p-pilots-');
  const runtimeDir = path.join(dir, 'runtime');
  const server = await startBridge(() => ({ body: { ok: true } }));
  const clock = fakeClock(3_000_000);
  try {
    const discovery = writeDiscovery(dir, server.port);
    await withEnv(
      {
        DSH_CODEX_CLIENT_FILE: discovery,
        DSH_CODEX_RUNTIME_DIR: runtimeDir,
        DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: 'off',
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: undefined,
        DSH_BRIDGE_VERBOSE_RESPONSE: undefined,
      },
      async () => {
        const status = parseToolResult(await callTool('dsh_pilots', { action: 'status' }));
        assert.equal(status.ok, true);
        assert.match(status.connectionEpoch, /^epoch_/);
        assert.match(status.hostFingerprint, /^[0-9a-f]{32}$/);
        assert.equal(status.pilot.codexLongWait, false);
        assert.equal(status.provenHostBudgetMs, 0);
        assert.ok(status.declaredBudgetMs > 0);
        assert.equal(status.budget.effectiveWaitMs, 40_000);
        assert.equal(status.budget.maxTotalWaitMs, 540_000);

        const invalidTier = await callTool('dsh_pilots', {
          action: 'calibrate_host_budget',
          tierSec: 123,
        });
        assert.equal(invalidTier.isError, true);
        assert.match(invalidTier.content[0].text, /INVALID_CALIBRATION_TIER/);

        const missingProbe = await callTool('dsh_pilots', {
          action: 'confirm_host_budget',
          probeId: 'probe_missing',
          challenge: 'x',
        });
        assert.equal(missingProbe.isError, true);
        assert.match(missingProbe.content[0].text, /PROBE_NOT_FOUND/);

        await seedProof({
          runtimeDir,
          epoch: status.connectionEpoch,
          fingerprint: status.hostFingerprint,
          clock,
        });
        assert.equal(fs.existsSync(hostBudgetProofPath(runtimeDir)), true);

        const afterSeed = parseToolResult(await callTool('dsh_pilots', { action: 'status' }));
        assert.equal(afterSeed.provenHostBudgetMs, 600_000);
        assert.equal(afterSeed.budget.effectiveWaitMs, 540_000);

        // Re-initialize: a new connection epoch must drop the old proof.
        const initFrames = [];
        await dispatch(
          {
            jsonrpc: '2.0',
            id: 900,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'd-p-test', version: '0.0.1' },
            },
          },
          'line',
          { writeFrame: (message) => initFrames.push(message) },
        );
        assert.equal(initFrames.length, 1);
        assert.ok(initFrames[0].result);
        assert.equal(fs.existsSync(hostBudgetProofPath(runtimeDir)), false);

        const afterInit = parseToolResult(await callTool('dsh_pilots', { action: 'status' }));
        assert.notEqual(afterInit.connectionEpoch, status.connectionEpoch);
        assert.equal(afterInit.provenHostBudgetMs, 0);
        assert.equal(afterInit.budget.effectiveWaitMs, 40_000);

        const listFrames = [];
        await dispatch({ jsonrpc: '2.0', id: 901, method: 'tools/list', params: {} }, 'line', {
          writeFrame: (message) => listFrames.push(message),
        });
        const pilotsTool = listFrames[0].result.tools.find((tool) => tool.name === 'dsh_pilots');
        assert.ok(pilotsTool, 'dsh_pilots must be advertised');
        assert.deepEqual(pilotsTool.annotations, {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        });

        const invalidated = parseToolResult(await callTool('dsh_pilots', { action: 'invalidate_host_budget' }));
        assert.equal(invalidated.ok, true);
      },
    );
  } finally {
    clock.restore();
    await server.close();
  }
});

/* ------------------------------------------------------------------ *
 * 6. MCP dsh_wait: D-2 off keeps Batch B
 * ------------------------------------------------------------------ */

test('D-2 off keeps Batch B: 240s total budget, max two extra attempts, 225s fragment payload', async () => {
  const dir = tempDir('d-p-batchb-');
  const runtimeDir = path.join(dir, 'runtime');
  const server = await startBridge((record, requests) => {
    const index = requests.length;
    return {
      body: {
        ok: true,
        status: 'still_running',
        sessionId: record.body.sessionId,
        streamedChars: index * 10,
        phase: `p${index}`,
      },
    };
  });
  const clock = fakeClock(4_000_000);
  try {
    const discovery = writeDiscovery(dir, server.port);
    await withEnv(
      {
        DSH_CODEX_CLIENT_FILE: discovery,
        DSH_CODEX_RUNTIME_DIR: runtimeDir,
        DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: undefined,
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: undefined,
        DSH_BRIDGE_VERBOSE_RESPONSE: undefined,
      },
      async () => {
        const result = await callTool('dsh_wait', { sessionId: 'sess-batchb', timeoutSec: 540 });
        assert.equal(result.isError, false);
        assert.equal(server.requests.length, 3, 'initial wait + at most two extra continuations');
        for (const request of server.requests) {
          assert.equal(request.pathname, '/bridge/wait');
          assert.equal(request.body.timeoutMs, 225_000, 'Batch B fragment payload (240s - 15s)');
          assert.equal(request.body.timeoutSec, 225);
        }
        const parsed = parseToolResult(result);
        assert.equal(parsed.status, 'still_running');
      },
    );
  } finally {
    clock.restore();
    await server.close();
  }
});

/* ------------------------------------------------------------------ *
 * 7. MCP dsh_wait: D-2 unproven cap
 * ------------------------------------------------------------------ */

test('D-2 on without proof caps dsh_wait at 40s from the 60s conservative host budget', async () => {
  const dir = tempDir('d-p-unproven-');
  const runtimeDir = path.join(dir, 'runtime');
  const server = await startBridge((record) => {
    clock.now += Number(record.body.timeoutMs) || 0;
    return {
      body: {
        ok: true,
        status: 'still_running',
        sessionId: record.body.sessionId,
        streamedChars: 10,
      },
    };
  });
  const clock = fakeClock(4_500_000);
  try {
    const discovery = writeDiscovery(dir, server.port);
    await withEnv(
      {
        DSH_CODEX_CLIENT_FILE: discovery,
        DSH_CODEX_RUNTIME_DIR: runtimeDir,
        DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: 'on',
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: undefined,
        DSH_BRIDGE_VERBOSE_RESPONSE: undefined,
      },
      async () => {
        const result = await callTool('dsh_wait', { sessionId: 'sess-unproven', timeoutMs: 540_000 });
        assert.equal(result.isError, false);
        assert.equal(server.requests.length, 1);
        assert.equal(server.requests[0].body.timeoutMs, 40_000);
        assert.equal(server.requests[0].body.timeoutSec, 40);
        const parsed = parseToolResult(result);
        assert.equal(parsed.status, 'still_running');
        assert.equal(parsed.waitStatus, 'timeout');
        assert.equal(parsed.isNormalTimeout, true);
        assert.equal(parsed.backgroundRunning, true);
        assert.equal(parsed.deadlineAtMs, 4_500_000 + 40_000);
      },
    );
  } finally {
    clock.restore();
    await server.close();
  }
});

/* ------------------------------------------------------------------ *
 * 8. MCP dsh_wait: proven 600s => 225 + 225 + 90
 * ------------------------------------------------------------------ */

test('D-2 proven 600s splits a 540s dsh_wait into 225s + 225s + 90s with delivered-watermark sinceSeq', async () => {
  const dir = tempDir('d-p-split-');
  const runtimeDir = path.join(dir, 'runtime');
  let waitCount = 0;
  const clock = fakeClock(1_800_000_000_000);
  const server = await startBridge((record) => {
    waitCount += 1;
    const index = waitCount;
    clock.now += Number(record.body.timeoutMs) || 0;
    const sid = record.body.sessionId;
    if (index === 1) {
      return {
        body: {
          ok: true,
          status: 'still_running',
          sessionId: sid,
          streamedChars: 10,
          messages: [{ seq: 3, text: 'part-1' }],
        },
      };
    }
    if (index === 2) {
      return {
        body: {
          ok: true,
          status: 'still_running',
          sessionId: sid,
          streamedChars: 20,
          messages: [{ seq: 5, text: 'part-2' }],
        },
      };
    }
    return {
      body: {
        ok: true,
        status: 'completed',
        sessionId: sid,
        replyReceived: true,
        nextSeq: 8,
        messages: [{ seq: 8, text: 'final' }],
      },
    };
  });
  try {
    const discovery = writeDiscovery(dir, server.port);
    await withEnv(
      {
        DSH_CODEX_CLIENT_FILE: discovery,
        DSH_CODEX_RUNTIME_DIR: runtimeDir,
        DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: 'on',
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: undefined,
        DSH_BRIDGE_VERBOSE_RESPONSE: undefined,
      },
      async () => {
        const status = parseToolResult(await callTool('dsh_pilots', { action: 'status' }));
        await seedProof({
          runtimeDir,
          epoch: status.connectionEpoch,
          fingerprint: status.hostFingerprint,
          clock,
        });

        const result = await callTool('dsh_wait', {
          sessionId: 'sess-d2-split',
          timeoutMs: 540_000,
        });
        assert.equal(result.isError, false);
        assert.equal(server.requests.length, 3);
        assert.deepEqual(
          server.requests.map((request) => request.body.timeoutMs),
          [225_000, 225_000, 90_000],
        );
        assert.deepEqual(
          server.requests.map((request) => request.body.timeoutSec),
          [225, 225, 90],
        );
        assert.equal(server.requests[0].body.sinceSeq, undefined);
        assert.equal(server.requests[1].body.sinceSeq, 3);
        assert.equal(server.requests[2].body.sinceSeq, 5);
        for (const request of server.requests) {
          assert.ok(request.body.timeoutMs <= 225_000);
          assert.ok(request.body.stallTimeoutMs <= request.body.timeoutMs);
          assert.equal(Object.hasOwn(request.body, 'deadlineAtMs'), false);
          assert.equal(Object.hasOwn(request.body, 'conversationId'), false);
        }
        const parsed = parseToolResult(result);
        assert.equal(parsed.status, 'completed');
        assert.deepEqual(
          parsed.messages.map((message) => message.seq),
          [3, 5, 8],
          'messages from every shard are merged',
        );
      },
    );
  } finally {
    clock.restore();
    await server.close();
  }
});

/* ------------------------------------------------------------------ *
 * 9. MCP dsh_wait: urgent early exit + discovery pilot switch
 * ------------------------------------------------------------------ */

test('D-2 discovery pilot and urgent ask/approval/stalled each stop after one shard', async () => {
  const dir = tempDir('d-p-urgent-');
  const runtimeDir = path.join(dir, 'runtime');
  const server = await startBridge((record) => {
    const sid = record.body.sessionId;
    if (sid === 'sess-approval') {
      return {
        body: {
          ok: true,
          status: 'still_running',
          sessionId: sid,
          pendingApprovalsCount: 1,
          liveTextPreview: 'need approval',
        },
      };
    }
    if (sid === 'sess-question') {
      return {
        body: {
          ok: true,
          status: 'still_running',
          sessionId: sid,
          blockedOnUserQuestion: true,
        },
      };
    }
    return { body: { ok: true, status: 'still_running', sessionId: sid, stalled: true } };
  });
  const clock = fakeClock(5_000_000);
  try {
    const discovery = writeDiscovery(dir, server.port, {
      pilots: { codexLongWait: true },
    });
    await withEnv(
      {
        DSH_CODEX_CLIENT_FILE: discovery,
        DSH_CODEX_RUNTIME_DIR: runtimeDir,
        DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: undefined,
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: undefined,
        DSH_BRIDGE_VERBOSE_RESPONSE: undefined,
      },
      async () => {
        const status = parseToolResult(await callTool('dsh_pilots', { action: 'status' }));
        assert.equal(status.pilot.codexLongWait, true, 'discovery pilots.codexLongWait enables D-2');
        await seedProof({
          runtimeDir,
          epoch: status.connectionEpoch,
          fingerprint: status.hostFingerprint,
          clock,
        });

        for (const sessionId of ['sess-approval', 'sess-question', 'sess-stalled']) {
          const before = server.requests.length;
          const result = await callTool('dsh_wait', {
            sessionId,
            timeoutMs: 540_000,
          });
          assert.equal(result.isError, false);
          assert.equal(server.requests.length, before + 1, `${sessionId} must stop after one shard`);
          assert.equal(server.requests[before].body.timeoutMs, 225_000);
          const parsed = parseToolResult(result);
          assert.equal(parsed.status, 'still_running');
        }
      },
    );
  } finally {
    clock.restore();
    await server.close();
  }
});

/* ------------------------------------------------------------------ *
 * 10. Cancellation chain
 * ------------------------------------------------------------------ */

test('notifications/cancelled destroys only the wait HTTP request in <2s without retry or disturbing a sibling', async () => {
  const dir = tempDir('d-p-cancel-');
  const runtimeDir = path.join(dir, 'runtime');
  const server = await startBridge(() => undefined); // hold every request
  try {
    const discovery = writeDiscovery(dir, server.port);
    await withEnv(
      {
        DSH_CODEX_CLIENT_FILE: discovery,
        DSH_CODEX_RUNTIME_DIR: runtimeDir,
        DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: 'on',
        DSH_BRIDGE_CLIENT_AUTO_CONTINUE: undefined,
        DSH_BRIDGE_VERBOSE_RESPONSE: undefined,
      },
      async () => {
        const framesA = [];
        const framesB = [];
        const args = { sessionId: 'sess-cancel', timeoutMs: 540_000 };
        const callA = dispatch(
          {
            jsonrpc: '2.0',
            id: 501,
            method: 'tools/call',
            params: { name: 'dsh_wait', arguments: args },
          },
          'line',
          { writeFrame: (message) => framesA.push(message) },
        );
        const callB = dispatch(
          {
            jsonrpc: '2.0',
            id: 502,
            method: 'tools/call',
            params: { name: 'dsh_wait', arguments: { ...args } },
          },
          'line',
          { writeFrame: (message) => framesB.push(message) },
        );

        await waitFor(() => server.requests.length >= 2, 3000);
        assert.equal(
          server.requests.length,
          2,
          'identical wait requests from two consumers must not share one inflight call',
        );

        let bDone = false;
        callB.then(
          () => {
            bDone = true;
          },
          () => {
            bDone = true;
          },
        );

        const started = performance.now();
        await dispatch(
          {
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 501 },
          },
          'line',
          { writeFrame: () => {} },
        );
        await Promise.race([
          callA,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('cancelled call did not settle')), 2000),
          ),
        ]);
        const elapsed = performance.now() - started;
        assert.ok(elapsed < 2000, `cancellation took ${elapsed}ms (must be <= 2s)`);

        await waitFor(() => server.requests.filter((request) => request.aborted).length >= 1, 1000);
        assert.equal(
          server.requests.filter((request) => request.aborted).length,
          1,
          'only the cancelled HTTP request is destroyed',
        );
        assert.equal(bDone, false, 'the other consumer is still waiting');

        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(server.requests.length, 2, 'cancellation must not trigger a hot-restart retry');
        assert.ok(server.requests.every((request) => request.pathname === '/bridge/wait'));
        assert.equal(
          server.requests.some((request) => /cancel/i.test(request.pathname)),
          false,
          'cancelling the wait must never send a business cancel request',
        );

        const sibling = server.requests.find((request) => !request.aborted);
        assert.ok(sibling);
        server.respond(sibling, {
          ok: true,
          status: 'completed',
          sessionId: 'sess-cancel',
          replyReceived: true,
          nextSeq: 2,
          messages: [{ seq: 2, text: 'done' }],
        });
        await Promise.race([
          callB,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('sibling wait did not finish')), 2000),
          ),
        ]);
        const resultB = framesB.find((message) => message.id === 502);
        assert.ok(resultB && resultB.result);
        assert.equal(resultB.result.isError, false);
        assert.match(resultB.result.content[0].text, /"status":"completed"/);

        const resultA = framesA.find((message) => message.id === 501);
        assert.ok(resultA && resultA.result);
        assert.equal(resultA.result.isError, true);
        assert.match(resultA.result.content[0].text, /BRIDGE_REQUEST_CANCELLED/);

        // Already-aborted requests must not start HTTP (nor hot-retry).
        const before = server.requests.length;
        const preAborted = await callTool(
          'dsh_wait',
          { sessionId: 'sess-preaborted', timeoutMs: 540_000 },
          { signal: AbortSignal.abort() },
        );
        assert.equal(preAborted.isError, true);
        assert.match(preAborted.content[0].text, /BRIDGE_REQUEST_CANCELLED/);
        assert.equal(server.requests.length, before, 'pre-aborted request must never reach the bridge');
      },
    );
  } finally {
    await server.close();
  }
});
