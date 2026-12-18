/**
 * Chunk 2 core-module merge tests (in-process only).
 *
 * Pure logic / state-machine verification for the five Wave B/C core modules:
 * workspace-lease, verify-fsm, worktree-gate, verifiable-handoff, capability-handshake.
 * No child_process calls and no git subprocesses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WorkspaceLeaseManager,
  normalizeWorkspacePath,
  isHostMetadataPath,
} from '../dsh-plugin/lib/core/workspace-lease.mjs';
import {
  VerifyStateMachine,
  captureFrozenTestHashes,
  detectTamperedTestFiles,
} from '../dsh-plugin/lib/core/verify-fsm.mjs';
import {
  shouldUseWorktree,
  isPathInOwnedScope,
  normalizeRepoRelPath,
} from '../dsh-plugin/lib/core/worktree-gate.mjs';
import {
  createVerifiableHandoff,
  formatHandoffEnvelope,
  parseHandoffEnvelope,
  matchInvalidators,
  computeEvidenceRef,
  SLIM_HANDOFF_MAX_TOKENS,
  SLIM_HANDOFF_MAX_CHARS,
  validateSlimHandoff,
  createSlimHandoff,
} from '../dsh-plugin/lib/core/verifiable-handoff.mjs';
import {
  PROVIDER_CACHE_TTL_SEC,
  resolveProviderCacheTtlSec,
  CONTEXT_WATERMARKS,
  evaluateContextWatermark,
  computeSwitchBreakEvenSteps,
  evaluateHandoffRoute,
} from '../dsh-plugin/lib/core/economy-policy.mjs';
import {
  negotiateHandshake,
  probeCapabilities,
} from '../dsh-plugin/lib/core/capability-handshake.mjs';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('WorkspaceLeaseManager: conflict, renew, heartbeat, fencing and release', () => {
  const root = path.resolve(os.tmpdir(), 'tri-merge-lease-fixture');
  const manager = new WorkspaceLeaseManager({ now: () => 10_000 });

  const first = manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-1',
    chunkId: 'chunk-1',
    mode: 'write',
    ownedFiles: ['src/a.mjs'],
    ttlMs: 60_000,
  });
  assert.equal(first.ok, true);
  assert.equal(first.renewed, false);
  assert.ok(Number.isFinite(first.fencingToken));
  assert.deepEqual(first.lease.ownedFiles, ['src/a.mjs']);

  // A second writer on the same root must conflict.
  const conflict = manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-2',
    chunkId: 'chunk-2',
    mode: 'write',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'WRITE_LEASE_CONFLICT');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.conflict.leaseId, first.leaseId);

  // Same run+chunk renews and merges ownedFiles, bumping the fencing token.
  const renewed = manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-1',
    chunkId: 'chunk-1',
    mode: 'write',
    ownedFiles: ['src/b.mjs', 'src/a.mjs'],
    ttlMs: 90_000,
  });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.leaseId, first.leaseId);
  assert.ok(renewed.fencingToken > first.fencingToken);
  assert.deepEqual([...renewed.lease.ownedFiles].sort(), ['src/a.mjs', 'src/b.mjs']);

  // Read leases may coexist with an active write lease.
  const reader = manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-reader',
    chunkId: 'chunk-reader',
    mode: 'read',
  });
  assert.equal(reader.ok, true);

  // Heartbeat with a stale fencing token is rejected; current token extends TTL.
  const staleHeartbeat = manager.heartbeatLease({
    leaseId: renewed.leaseId,
    fencingToken: first.fencingToken,
  });
  assert.equal(staleHeartbeat.ok, false);
  assert.equal(staleHeartbeat.code, 'FENCING_TOKEN_MISMATCH');
  assert.equal(staleHeartbeat.currentFencingToken, renewed.fencingToken);

  const heartbeat = manager.heartbeatLease({
    leaseId: renewed.leaseId,
    fencingToken: renewed.fencingToken,
    ttlMs: 120_000,
  });
  assert.equal(heartbeat.ok, true);
  assert.equal(heartbeat.lease.ttlMs, 120_000);

  // Release requires the current fencing token.
  const staleRelease = manager.releaseLease({
    leaseId: renewed.leaseId,
    fencingToken: first.fencingToken,
  });
  assert.equal(staleRelease.ok, false);
  assert.equal(staleRelease.code, 'FENCING_TOKEN_MISMATCH');

  const released = manager.releaseLease({
    leaseId: renewed.leaseId,
    fencingToken: renewed.fencingToken,
  });
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(released.fencingToken, renewed.fencingToken);
  assert.equal(manager.getLease(renewed.leaseId), null);

  const missing = manager.releaseLease({
    leaseId: renewed.leaseId,
    fencingToken: renewed.fencingToken,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'LEASE_NOT_FOUND');
});

test('WorkspaceLeaseManager: expiry prunes leases and rejects stale heartbeat', () => {
  const root = path.resolve(os.tmpdir(), 'tri-merge-lease-expiry');
  let nowMs = 1_000;
  const manager = new WorkspaceLeaseManager({ now: () => nowMs });

  const lease = manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-exp',
    chunkId: 'chunk-exp',
    mode: 'write',
    ttlMs: 500,
  });
  assert.equal(lease.ok, true);

  nowMs = 1_600;
  const heartbeat = manager.heartbeatLease({
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
  });
  assert.equal(heartbeat.ok, false);
  assert.equal(heartbeat.code, 'LEASE_EXPIRED');
  assert.equal(manager.getLease(lease.leaseId), null);

  // After expiry a different writer can acquire the root.
  nowMs = 1_700;
  const next = manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-next',
    chunkId: 'chunk-next',
    mode: 'write',
  });
  assert.equal(next.ok, true);
  assert.notEqual(next.leaseId, lease.leaseId);
});

test('workspace-lease path normalization and host metadata detection', () => {
  const root = path.resolve(os.tmpdir(), 'tri-merge-ws-root');
  assert.equal(
    normalizeWorkspacePath('src/../src/a.mjs', root, { caseInsensitive: false }),
    'src/a.mjs',
  );
  assert.throws(
    () => normalizeWorkspacePath('../outside.mjs', root, { caseInsensitive: false }),
    (err) => err && err.code === 'PATH_OUTSIDE_WORKSPACE',
  );
  assert.equal(isHostMetadataPath('.dsh-context/session.json'), true);
  assert.equal(isHostMetadataPath('.dsh-ops/run.json'), true);
  assert.equal(isHostMetadataPath('src/.dsh-context/file'), false);
});

test('VerifyFSM: state transitions, duplicate fingerprint and review escalation', () => {
  let nowMs = 1_700_000_000_000;
  const fsm = new VerifyStateMachine({ now: () => nowMs });
  const key = 'r1::c1';
  const admitted = fsm.admit({
    runId: 'r1',
    chunkId: 'c1',
    verifyCmd: 'node --test',
    maxAttempts: 3,
  });
  assert.equal(admitted.state, 'admitted');
  assert.equal(fsm.admit({ runId: 'r1', chunkId: 'c1', verifyCmd: 'node --test' }).state, 'admitted');

  const first = fsm.evaluateTransition(key, {
    ok: false,
    exitCode: 1,
    output: 'AssertionError at 2026-01-01T00:00:00Z line 12',
  });
  assert.equal(first.state, 'failed');
  assert.equal(first.nextAction, 'retry');
  assert.equal(first.duplicate, false);

  // Different timestamp/line number normalizes to the same failure fingerprint.
  const duplicate = fsm.evaluateTransition(key, {
    ok: false,
    exitCode: 1,
    output: 'AssertionError at 2026-12-31T23:59:59Z line 987',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.state, 'escalated');
  assert.equal(duplicate.escalationReason, 'duplicate_failure_fingerprint');

  // A scope violation escalates immediately without retry.
  const scopeFsm = new VerifyStateMachine({ now: () => nowMs });
  scopeFsm.admit({ runId: 'r2', chunkId: 'c1', verifyCmd: 'node --test', maxAttempts: 3 });
  const scope = scopeFsm.evaluateTransition('r2::c1', {
    ok: false,
    exitCode: 1,
    scopeViolation: true,
  });
  assert.equal(scope.state, 'escalated');
  assert.equal(scope.escalationReason, 'scope_violation');

  // Duplicate failure allows one review when reviewAvailable is enabled.
  const reviewFsm = new VerifyStateMachine({ now: () => nowMs });
  reviewFsm.admit({
    runId: 'r3',
    chunkId: 'c1',
    verifyCmd: 'node --test',
    maxAttempts: 5,
    reviewAvailable: true,
  });
  reviewFsm.evaluateTransition('r3::c1', { ok: false, exitCode: 2, output: 'boom line 1' });
  const review = reviewFsm.evaluateTransition('r3::c1', {
    ok: false,
    exitCode: 2,
    output: 'boom line 99',
  });
  assert.equal(review.state, 'review');
  assert.equal(review.nextAction, 'review');
  assert.equal(review.duplicate, true);
  const afterReview = reviewFsm.evaluateTransition('r3::c1', {
    ok: false,
    exitCode: 2,
    output: 'boom line 42',
  });
  assert.equal(afterReview.state, 'escalated');
  assert.equal(afterReview.escalationReason, 'duplicate_failure_fingerprint');

  // Budget exhaustion escalates on a fresh failure fingerprint.
  const budgetFsm = new VerifyStateMachine({ now: () => nowMs });
  budgetFsm.admit({ runId: 'r4', chunkId: 'c1', verifyCmd: 'node --test', maxAttempts: 2 });
  budgetFsm.evaluateTransition('r4::c1', { ok: false, exitCode: 1, output: 'alpha failure' });
  const exhausted = budgetFsm.evaluateTransition('r4::c1', {
    ok: false,
    exitCode: 1,
    output: 'beta failure',
  });
  assert.equal(exhausted.state, 'escalated');
  assert.equal(exhausted.escalationReason, 'budget_exhausted');

  // Passing outcome reaches passed/accept.
  const passed = budgetFsm.evaluateTransition('r4::c1', { ok: true, exitCode: 0 });
  assert.equal(passed.state, 'passed');
  assert.equal(passed.nextAction, 'accept');
});

test('VerifyFSM: frozen test baseline verification and async pass with injected runner', async (t) => {
  const workspace = tempDir(t, 'tri-merge-verify-');
  const testRel = 'tests/frozen.test.mjs';
  const testAbs = path.join(workspace, ...testRel.split('/'));
  fs.mkdirSync(path.dirname(testAbs), { recursive: true });
  fs.writeFileSync(testAbs, 'export const frozen = true;\n', 'utf8');

  const hashes = captureFrozenTestHashes(workspace, [testRel]);
  assert.match(hashes[testRel], /^[0-9a-f]{64}$/);
  assert.deepEqual(detectTamperedTestFiles(workspace, hashes), []);

  let runnerCalls = 0;
  const fsm = new VerifyStateMachine({
    runner: async () => {
      runnerCalls += 1;
      return { ok: true, exitCode: 0, stdout: 'should not run' };
    },
  });
  const admitted = fsm.admit({
    runId: 'rf',
    chunkId: 'cf',
    workspaceRoot: workspace,
    verifyCmd: 'node --test tests/frozen.test.mjs',
    frozenTestFiles: [testRel],
    maxAttempts: 2,
  });
  assert.equal(admitted.workspaceRoot, workspace);
  assert.equal(admitted.frozenTestHashes[testRel], hashes[testRel]);

  fs.writeFileSync(testAbs, 'export const frozen = false;\n', 'utf8');
  assert.deepEqual(detectTamperedTestFiles(workspace, hashes), [testRel]);

  const tampered = await fsm.triggerAsyncVerify('rf::cf');
  assert.equal(tampered.state, 'escalated');
  assert.equal(tampered.escalationReason, 'test_baseline_tampered');
  assert.equal(runnerCalls, 0);

  // Fresh state machine with an injected passing runner reaches passed.
  const okFsm = new VerifyStateMachine({
    runner: async () => ({ ok: true, exitCode: 0, stdout: 'all green' }),
  });
  okFsm.admit({
    sessionId: 'session-ok',
    workspaceRoot: workspace,
    verifyCmd: 'node --test',
  });
  const result = await okFsm.triggerAsyncVerify('session-ok');
  assert.equal(result.state, 'passed');
  assert.equal(result.nextAction, 'accept');
  assert.equal(result.pending, false);
  assert.equal(okFsm.getStatus('session-ok').state, 'passed');
});

test('worktree-gate: shouldUseWorktree and owned scope pure logic', () => {
  assert.equal(shouldUseWorktree([]), false);
  assert.equal(shouldUseWorktree([{ ownedFiles: ['src/a.mjs'] }]), false);
  assert.equal(shouldUseWorktree([{ ownedFiles: ['src/a.mjs'] }, { mode: 'write' }]), true);
  assert.equal(
    shouldUseWorktree([
      { mode: 'read', ownedFiles: [] },
      { ownedFiles: ['src/a.mjs'] },
      { ownedFiles: ['src/b.mjs'] },
    ]),
    true,
  );
  assert.equal(shouldUseWorktree([{ mode: 'read', highRisk: true }]), true);

  assert.equal(normalizeRepoRelPath('./src//lib/a.mjs'), 'src/lib/a.mjs');
  assert.equal(isPathInOwnedScope('src/lib/a.mjs', ['src/lib/a.mjs']), true);
  assert.equal(isPathInOwnedScope('src/lib/a.mjs', ['src/lib/']), true);
  assert.equal(isPathInOwnedScope('src/lib/a.mjs', ['src/lib']), true);
  assert.equal(isPathInOwnedScope('src/other/a.mjs', ['src/lib']), false);
  assert.equal(isPathInOwnedScope('.dsh-context/state.json', ['src/lib']), false);
  assert.equal(isPathInOwnedScope('.dsh-context/state.json', ['.dsh-context']), false);
  assert.equal(isPathInOwnedScope('src/lib/a.mjs', []), false);
});

test('verifiable-handoff: handoff creation, envelope round-trip and invalidators', () => {
  const handoff = createVerifiableHandoff({
    repoRoot: '',
    runId: 'run-9',
    baseCommit: 'abc123',
    changedFiles: ['./src/a.mjs', 'src/a.mjs', 'tests/x.test.mjs'],
    verified: ['unit tests'],
    pending: ['e2e'],
    invalidatedBy: ['src/**', 'tests/'],
    summaryText: 'did work',
  });
  assert.equal(handoff.schemaVersion, 1);
  assert.equal(handoff.runId, 'run-9');
  assert.equal(handoff.baseCommit, 'abc123');
  assert.deepEqual(handoff.changedFiles, ['src/a.mjs', 'tests/x.test.mjs']);
  assert.deepEqual(handoff.invalidatedBy, ['src/**', 'tests']);

  const expectedRef = computeEvidenceRef({
    runId: 'run-9',
    baseCommit: 'abc123',
    changedFiles: ['src/a.mjs', 'tests/x.test.mjs'],
    verified: ['unit tests'],
    pending: ['e2e'],
    summaryText: 'did work',
  });
  assert.equal(handoff.evidenceRef, expectedRef);
  assert.match(handoff.evidenceRef, /^sha256:[0-9a-f]{64}$/);
  // Evidence ref is key-order independent.
  assert.equal(
    computeEvidenceRef({ b: 1, a: 2 }),
    computeEvidenceRef({ a: 2, b: 1 }),
  );

  const envelope = formatHandoffEnvelope(handoff, 'summary line');
  assert.ok(envelope.startsWith('<!-- bridge-handoff-meta: '));
  const parsed = parseHandoffEnvelope(envelope);
  assert.ok(parsed);
  assert.deepEqual(parsed.handoff, handoff);
  assert.equal(parsed.summaryText, 'summary line');
  assert.equal(parseHandoffEnvelope('no envelope here'), null);
  assert.equal(parseHandoffEnvelope(null), null);

  const matches = matchInvalidators(
    ['src/a.mjs', 'tests/x.test.mjs', 'docs/readme.md'],
    ['src/**', 'tests/'],
  );
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((m) => m.file).sort(),
    ['src/a.mjs', 'tests/x.test.mjs'],
  );
  assert.deepEqual(matches.matchedFiles, ['src/a.mjs', 'tests/x.test.mjs']);
  assert.equal(matchInvalidators(['docs/readme.md'], ['src/**']).length, 0);
  assert.equal(matches.matchedFiles.includes('docs/readme.md'), false);
});

test('capability-handshake: negotiation across single/dual/tri topologies', (t) => {
  const single = negotiateHandshake(
    {
      protocolVersion: '1.0.0',
      tier: 'none',
      endpoints: { dsh: true, agy: false, codex: false },
      domains: ['read', 'exec'],
      isolationLevel: 'phase1-lease',
    },
    {
      protocolVersion: '1.0.0',
      endpoints: { dsh: false, agy: false, codex: false },
      domains: ['read'],
      isolationLevel: 'phase1-lease',
    },
  );
  assert.equal(single.effectiveTier, 'single');
  assert.equal(single.fromTier, 'none');
  assert.equal(single.toTier, 'single');
  assert.equal(single.upgraded, true);
  assert.equal(single.compatible, true);
  assert.deepEqual(single.sharedDomains, ['read']);
  assert.equal(single.isolationLevel, 'phase1-lease');
  assert.deepEqual(single.endpoints, { dsh: true, agy: false, codex: false });

  const dual = negotiateHandshake(
    {
      protocolVersion: '1.0.0',
      tier: 'single',
      endpoints: { dsh: true, agy: true, codex: false },
      domains: ['read', 'exec'],
      isolationLevel: 'phase1-lease',
    },
    {
      protocolVersion: '1.0.0',
      endpoints: { dsh: false, agy: false, codex: false },
      domains: ['read', 'exec'],
      isolationLevel: 'phase2-worktree',
    },
  );
  assert.equal(dual.effectiveTier, 'dual');
  assert.equal(dual.upgraded, true);
  assert.equal(dual.isolationLevel, 'phase2-worktree');
  assert.deepEqual(dual.sharedDomains, ['read', 'exec']);

  const tri = negotiateHandshake(
    {
      protocolVersion: '1.0.0',
      tier: 'dual',
      endpoints: { dsh: true, agy: true, codex: false },
      domains: ['read', 'exec', 'read'],
      isolationLevel: 'phase1-lease',
    },
    {
      protocolVersion: '1.0.0',
      endpoints: { dsh: false, agy: false, codex: true },
      domains: ['read', 'exec', 'consult'],
      isolationLevel: 'phase1-lease',
    },
  );
  assert.equal(tri.effectiveTier, 'tri');
  assert.equal(tri.fromTier, 'dual');
  assert.equal(tri.toTier, 'tri');
  assert.equal(tri.upgraded, true);
  assert.equal(tri.compatible, true);
  assert.deepEqual(tri.sharedDomains, ['read', 'exec']);
  assert.deepEqual(tri.endpoints, { dsh: true, agy: true, codex: true });

  const incompatible = negotiateHandshake(
    {
      protocolVersion: '1.0.0',
      tier: 'tri',
      endpoints: { dsh: true, agy: true, codex: true },
      domains: ['read', 'consult', 'exec'],
    },
    {
      protocolVersion: '2.0.0',
      endpoints: { dsh: true },
      domains: ['read'],
    },
  );
  assert.equal(incompatible.compatible, false);
  assert.equal(incompatible.effectiveTier, 'tri');

  const none = negotiateHandshake({}, {});
  assert.equal(none.effectiveTier, 'none');
  assert.equal(none.upgraded, false);
  assert.equal(none.compatible, false);
  assert.deepEqual(none.sharedDomains, []);
  assert.equal(none.isolationLevel, 'phase1-lease');

  // probeCapabilities: single/dual/tri derivation + isolation level without git subprocess.
  const base = tempDir(t, 'tri-merge-caps-');
  const dshHome = path.join(base, 'dsh');
  const agyHome = path.join(base, 'agy');
  const codexHome = path.join(base, 'codex');
  fs.mkdirSync(dshHome);
  const p1 = probeCapabilities({ dshHome, agyHome, codexHome, env: {}, gitAvailable: false });
  assert.equal(p1.tier, 'single');
  assert.equal(p1.isolationLevel, 'phase1-lease');
  assert.equal(p1.singleEndpointReady, true);
  assert.deepEqual(p1.domains, ['read', 'exec']);

  fs.mkdirSync(agyHome);
  const p2 = probeCapabilities({ dshHome, agyHome, codexHome, env: {}, gitAvailable: true });
  assert.equal(p2.tier, 'dual');
  assert.equal(p2.isolationLevel, 'phase2-worktree');
  assert.equal(p2.recommendedProfile, 'dual');

  fs.mkdirSync(codexHome);
  const p3 = probeCapabilities({ dshHome, agyHome, codexHome, env: {}, gitAvailable: true });
  assert.equal(p3.tier, 'tri');
  assert.equal(p3.recommendedProfile, 'tri');
  assert.deepEqual(p3.domains, ['read', 'consult', 'exec']);

  const empty = tempDir(t, 'tri-merge-caps-empty-');
  const pNone = probeCapabilities({
    dshHome: path.join(empty, 'dsh'),
    agyHome: path.join(empty, 'agy'),
    codexHome: path.join(empty, 'codex'),
    env: {},
    gitAvailable: false,
  });
  assert.equal(pNone.tier, 'none');
  assert.equal(pNone.singleEndpointReady, false);
});

test('economy-policy: per-provider cache TTL (AGY 300s vs Codex Astra 1800s)', () => {
  assert.equal(PROVIDER_CACHE_TTL_SEC.agy, 300);
  assert.equal(PROVIDER_CACHE_TTL_SEC.codex_astra, 1800);
  assert.equal(PROVIDER_CACHE_TTL_SEC.codex, 1800);
  assert.equal(resolveProviderCacheTtlSec('agy'), 300);
  assert.equal(resolveProviderCacheTtlSec('AGY'), 300);
  assert.equal(resolveProviderCacheTtlSec('codex_astra'), 1800);
  assert.equal(resolveProviderCacheTtlSec('codex-astra'), 1800);
  assert.equal(resolveProviderCacheTtlSec('codex'), 1800);
});

test('economy-policy: two-tier context watermarks never interrupt in-flight work', () => {
  assert.equal(CONTEXT_WATERMARKS.softWarnMin, 65_000);
  assert.equal(CONTEXT_WATERMARKS.softWarnMax, 80_000);
  assert.equal(CONTEXT_WATERMARKS.hardStopMin, 120_000);
  assert.equal(CONTEXT_WATERMARKS.hardStopMax, 150_000);

  const ok = evaluateContextWatermark({ contextTokens: 64_999, inFlightStep: true });
  assert.equal(ok.level, 'ok');
  assert.equal(ok.shouldHandoff, false);
  assert.equal(ok.interruptAllowed, false);
  assert.equal(ok.allowNewBranch, true);

  // 65k soft warning: prompt compaction / no new side branches, never interrupt Step A.
  const soft = evaluateContextWatermark({ contextTokens: 65_000, inFlightStep: true });
  assert.equal(soft.level, 'soft_warn');
  assert.equal(soft.shouldHandoff, false);
  assert.equal(soft.interruptAllowed, false);
  assert.equal(soft.shouldCompact, true);
  assert.equal(soft.allowNewBranch, false);

  const softHigh = evaluateContextWatermark({ contextTokens: 100_000, inFlightStep: false });
  assert.equal(softHigh.level, 'soft_warn');
  assert.equal(softHigh.interruptAllowed, false);
  assert.equal(softHigh.shouldHandoff, false);

  // 120k hard stop: handoff at a safe checkpoint; in-flight step still not interrupted.
  const hardInFlight = evaluateContextWatermark({ contextTokens: 120_000, inFlightStep: true });
  assert.equal(hardInFlight.level, 'hard_stop');
  assert.equal(hardInFlight.shouldHandoff, true);
  assert.equal(hardInFlight.interruptAllowed, false);
  assert.equal(hardInFlight.requiresSafeCheckpoint, true);

  // 150k hard cap at a safe checkpoint allows interruption + handoff.
  const hardCap = evaluateContextWatermark({ contextTokens: 150_000, inFlightStep: false });
  assert.equal(hardCap.level, 'hard_stop');
  assert.equal(hardCap.shouldHandoff, true);
  assert.equal(hardCap.interruptAllowed, true);
  assert.equal(hardCap.atHardLimit, true);

  // TTL expiry forces hard_stop even with low context.
  const ttl = evaluateContextWatermark({ contextTokens: 10_000, inFlightStep: true, ttlExpired: true });
  assert.equal(ttl.level, 'hard_stop');
  assert.equal(ttl.shouldHandoff, true);
  assert.equal(ttl.reason, 'ttl_expired');
});

test('economy-policy: K* break-even and handoff route gating', () => {
  // U=30k, J=20k => K* = 24 * 30k / 20k = 36 steps.
  assert.equal(
    computeSwitchBreakEvenSteps({ rereadUncachedTokens: 30_000, droppedContextTokens: 20_000 }),
    36,
  );
  assert.equal(
    computeSwitchBreakEvenSteps({ rereadUncachedTokens: 30_000, droppedContextTokens: 0 }),
    Infinity,
  );
  assert.equal(
    computeSwitchBreakEvenSteps({ rereadUncachedTokens: 30_000, droppedContextTokens: -5 }),
    Infinity,
  );

  const hold = evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 30,
    slimHandoffTokens: 2400,
    contextTokens: 70_000,
    ttlExpired: false,
  });
  assert.equal(hold.route, 'keep');
  assert.equal(hold.shouldSwitch, false);
  assert.equal(hold.kStar, 36);
  assert.equal(hold.watermark.level, 'soft_warn');
  assert.equal(hold.watermark.interruptAllowed, false);

  const swap = evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 40,
    slimHandoffTokens: 2400,
    contextTokens: 70_000,
    ttlExpired: false,
  });
  assert.equal(swap.route, 'switch');
  assert.equal(swap.shouldSwitch, true);
  assert.equal(swap.kStar, 36);
  assert.equal(swap.reason, 'economics_remaining_steps_exceed_break_even');

  // Over-budget handoff packet blocks the economic switch.
  const fatPacket = evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 40,
    slimHandoffTokens: 5000,
    contextTokens: 70_000,
    ttlExpired: false,
  });
  assert.equal(fatPacket.route, 'keep');
  assert.equal(fatPacket.shouldSwitch, false);
  assert.equal(fatPacket.reason, 'slim_handoff_over_budget');

  // TTL expiry switches even when remaining steps are short.
  const expired = evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 5,
    slimHandoffTokens: 8000,
    contextTokens: 50_000,
    ttlExpired: true,
  });
  assert.equal(expired.route, 'switch');
  assert.equal(expired.shouldSwitch, true);
  assert.equal(expired.reason, 'ttl_expired');

  // Touching 120k-150k hard stop switches regardless of K*.
  const hardStop = evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 5,
    slimHandoffTokens: 5000,
    contextTokens: 125_000,
    ttlExpired: false,
  });
  assert.equal(hardStop.route, 'switch');
  assert.equal(hardStop.shouldSwitch, true);
  assert.equal(hardStop.reason, 'context_hard_stop');
});

test('verifiable-handoff: slim handoff <= 4k budget passes and over-budget packet is rejected', () => {
  assert.equal(SLIM_HANDOFF_MAX_TOKENS, 4000);
  assert.equal(SLIM_HANDOFF_MAX_CHARS, 12000);

  const packet = createSlimHandoff({
    repoRoot: '',
    runId: 'slim-1',
    baseCommit: 'abc123',
    goal: 'Finish Wave 2-A economy policy modules',
    anchors: [
      'dsh-plugin/lib/core/economy-policy.mjs:L1-L200',
      'tests/tri-merge-core-modules.test.mjs:L356-L410',
    ],
    evidence: ['node --check green', 'tri-merge tests appended'],
    openItems: ['wire policy into docs in another chunk'],
    verifyCmd: 'node --test tests/tri-merge-core-modules.test.mjs',
    changedFiles: ['./dsh-plugin/lib/core/economy-policy.mjs'],
    verified: ['unit tests added'],
    pending: ['host verify'],
    invalidatedBy: ['dsh-plugin/lib/core/**'],
  });

  assert.equal(packet.goal, 'Finish Wave 2-A economy policy modules');
  assert.deepEqual(packet.anchors, [
    'dsh-plugin/lib/core/economy-policy.mjs:L1-L200',
    'tests/tri-merge-core-modules.test.mjs:L356-L410',
  ]);
  assert.deepEqual(packet.evidence, ['node --check green', 'tri-merge tests appended']);
  assert.deepEqual(packet.openItems, ['wire policy into docs in another chunk']);
  assert.equal(packet.verifyCmd, 'node --test tests/tri-merge-core-modules.test.mjs');
  assert.equal(packet.baseCommit, 'abc123');
  assert.match(packet.evidenceRef, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(packet.changedFiles, ['dsh-plugin/lib/core/economy-policy.mjs']);

  const valid = validateSlimHandoff(packet);
  assert.equal(valid.ok, true);
  assert.equal(valid.code, null);
  assert.deepEqual(valid.errors, []);
  assert.ok(valid.tokens <= SLIM_HANDOFF_MAX_TOKENS);
  assert.ok(valid.chars <= SLIM_HANDOFF_MAX_CHARS);
  assert.equal(valid.overBudget, false);

  // Oversized packet fails with SLIM_HANDOFF_OVER_BUDGET and clear excess amounts.
  const oversized = createSlimHandoff({
    repoRoot: '',
    runId: 'slim-big',
    baseCommit: 'abc123',
    goal: `Finish ${'x'.repeat(20_000)}`,
    anchors: ['src/a.mjs:L1-L2'],
    evidence: ['big'],
    openItems: [],
    verifyCmd: 'node --check src/a.mjs',
  });
  const rejected = validateSlimHandoff(oversized);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'SLIM_HANDOFF_OVER_BUDGET');
  assert.equal(rejected.overBudget, true);
  assert.ok(rejected.tokens > SLIM_HANDOFF_MAX_TOKENS);
  assert.ok(rejected.overByTokens > 0);
  assert.ok(rejected.overByChars > 0);
  assert.equal(rejected.excessTokens, rejected.overByTokens);
  assert.equal(rejected.excessChars, rejected.overByChars);
  assert.deepEqual(rejected.overBy, { tokens: rejected.overByTokens, chars: rejected.overByChars });

  // Structural validation: malformed anchor and missing goal are rejected.
  const badAnchor = validateSlimHandoff({
    goal: 'g',
    anchors: ['not-an-anchor'],
    evidence: ['e'],
    openItems: [],
    verifyCmd: 'node --test',
  });
  assert.equal(badAnchor.ok, false);
  assert.equal(badAnchor.code, 'SLIM_HANDOFF_INVALID_FIELD');
  assert.ok(badAnchor.errors.some((line) => line.includes('anchor')));

  const missingGoal = validateSlimHandoff({
    anchors: ['src/a.mjs:L1-L2'],
    evidence: ['e'],
    openItems: [],
    verifyCmd: 'node --test',
  });
  assert.equal(missingGoal.ok, false);
  assert.equal(missingGoal.code, 'SLIM_HANDOFF_INVALID_FIELD');
  assert.ok(missingGoal.errors.some((line) => line.includes('goal')));
});
