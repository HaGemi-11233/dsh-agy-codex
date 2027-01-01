/**
 * Batch D / Wave 1 / Chunk H acceptance tests for the tri bridge:
 *   - explicit `archiveOldSession: true -> false` revocation;
 *   - `create_uncertain` reconciliation without creating a second empty session;
 *   - strict `draft_copied` vs `draft_seeded` separation;
 *   - first-turn evidence is never verified without a real receipt;
 *   - the ten-layer automatic archive guard matrix;
 *   - one-click restore permanently disables automatic archive;
 *   - host archive read-back evidence is distinct from local fold state;
 *   - both copies of archive-policy.mjs are LF byte-identical with no
 *     forbidden literal.
 *
 * Every filesystem test uses an isolated temp directory. The real HOME is
 * never read or written, and no child process is spawned.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ARCHIVE_STATES,
  applyUnarchiveRestored,
  evaluateAutoArchiveEligibility,
  evaluateManualArchiveAllowed,
} from '../dsh-plugin/lib/core/archive-policy.mjs';
import {
  HANDOFF_STATE,
  HandoffDraftManager,
} from '../dsh-plugin/lib/core/handoff-draft.mjs';
import { BridgeSessionManager } from '../dsh-plugin/lib/core/session-manager.mjs';

const SOURCE_ID = 'src-session-dh';
const ROOTS = ['E:\\work\\dh-repo-a', 'E:\\work\\dh-repo-b'];
const TARGET_ID = 'target-session-dh';

function tempDir(t, prefix = 'dsh-dh-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  });
  return dir;
}

function makeSource(overrides = {}) {
  return {
    id: SOURCE_ID,
    workspaceRoots: [...ROOTS],
    workspaceMetadata: { complete: true, roots: [...ROOTS] },
    decisions: ['显式归档勾选必须可撤销'],
    openItems: ['等待首轮真实启动证据'],
    fileAnchors: ['dsh-plugin/lib/core/handoff-draft.mjs:L1-L40'],
    unsentDraft: { text: '旧输入框草稿', revision: 2 },
    ...overrides,
  };
}

function handoffInput(handoffKey, overrides = {}) {
  return {
    sourceSessionId: SOURCE_ID,
    handoffKey,
    sourceSession: makeSource(),
    resolver: async () => true,
    ...overrides,
  };
}

function baseGuardCtx(overrides = {}) {
  return {
    pilotEffectiveActive: true,
    archiveOldSession: true,
    sourceSessionId: SOURCE_ID,
    targetSessionId: TARGET_ID,
    workspaceMatch: true,
    sentEvidence: {
      verified: true,
      targetSessionId: TARGET_ID,
      firstTurnId: 'turn-dh-1',
      observedAt: '2026-12-30T00:00:00.000Z',
    },
    deliveryState: 'sent',
    sourceRunState: 'RUN_STATE_IDLE',
    activeBridgeJobCount: 0,
    pendingApprovalCount: 0,
    pendingAskCount: 0,
    composerCleanVerified: true,
    draftRevision: 4,
    snapshotDraftRevision: 4,
    draftDigest: 'digest-dh',
    snapshotDraftDigest: 'digest-dh',
    manuallyTakenOver: false,
    protectedSession: false,
    restoredByUser: false,
    hostAlreadyArchived: false,
    ...overrides,
  };
}

function archiveEvalInput(handoffKey, extra = {}) {
  return {
    sourceSessionId: SOURCE_ID,
    handoffKey,
    pilotEffectiveActive: true,
    sourceRunState: 'RUN_STATE_IDLE',
    activeBridgeJobCount: 0,
    pendingApprovalCount: 0,
    pendingAskCount: 0,
    composerCleanVerified: true,
    draftRevision: 7,
    snapshotDraftRevision: 7,
    draftDigest: 'digest-7',
    snapshotDraftDigest: 'digest-7',
    ...extra,
  };
}

/* ------------------------------------------------------------------ *
 * 1. archive policy: eligibility + ten-guard matrix + manual/unarchive
 * ------------------------------------------------------------------ */

test('D-H policy: ten guards all pass produces the exact eligible contract', () => {
  assert.deepEqual(ARCHIVE_STATES, [
    'not_requested',
    'pending',
    'eligible',
    'archiving',
    'archived',
    'restoring',
    'restored',
    'blocked',
    'failed',
    'uncertain',
  ]);
  const ctx = baseGuardCtx();
  const snapshot = JSON.stringify(ctx);
  const result = evaluateAutoArchiveEligibility(ctx);
  assert.deepEqual(result, {
    eligible: true,
    archiveState: 'eligible',
    failedGuards: [],
  });
  assert.equal(JSON.stringify(ctx), snapshot, 'policy evaluation must not mutate ctx');
});

test('D-H policy: each of the ten guards blocks with its own failure', () => {
  const cases = [
    ['pilot switch off', { pilotEffectiveActive: false }, 'pilotEffectiveActive', 'PILOT_INACTIVE'],
    ['checkbox off', { archiveOldSession: false }, 'archiveOldSession', 'ARCHIVE_NOT_SELECTED'],
    ['missing source id', { sourceSessionId: '' }, 'sessionIdentity', 'SESSION_IDENTITY_MISSING'],
    [
      'same ids',
      {
        sourceSessionId: 'same',
        targetSessionId: 'same',
        sentEvidence: {
          verified: true,
          targetSessionId: 'same',
          firstTurnId: 'turn-dh-1',
          observedAt: '2026-12-30T00:00:00.000Z',
        },
      },
      'sessionIdentity',
      'SESSION_IDENTITY_SAME',
    ],
    ['workspace mismatch', { workspaceMatch: false }, 'sessionIdentity', 'WORKSPACE_MISMATCH'],
    [
      'evidence unverified',
      {
        sentEvidence: {
          verified: false,
          targetSessionId: TARGET_ID,
          firstTurnId: 'turn-dh-1',
          observedAt: '2026-12-30T00:00:00.000Z',
        },
      },
      'firstTurnEvidence',
      'SENT_EVIDENCE_REQUIRED',
    ],
    [
      'evidence target mismatch',
      {
        sentEvidence: {
          verified: true,
          targetSessionId: 'other-target',
          firstTurnId: 'turn-dh-1',
          observedAt: '2026-12-30T00:00:00.000Z',
        },
      },
      'firstTurnEvidence',
      'SENT_EVIDENCE_REQUIRED',
    ],
    [
      'evidence missing first turn',
      {
        sentEvidence: {
          verified: true,
          targetSessionId: TARGET_ID,
          firstTurnId: '',
          observedAt: '2026-12-30T00:00:00.000Z',
        },
      },
      'firstTurnEvidence',
      'SENT_EVIDENCE_REQUIRED',
    ],
    [
      'evidence missing observedAt',
      {
        sentEvidence: {
          verified: true,
          targetSessionId: TARGET_ID,
          firstTurnId: 'turn-dh-1',
        },
      },
      'firstTurnEvidence',
      'SENT_EVIDENCE_REQUIRED',
    ],
    ['draft copied stage', { deliveryState: 'draft_copied' }, 'firstTurnEvidence', 'ARCHIVE_STAGE_FORBIDDEN'],
    ['draft seeded stage', { deliveryState: 'draft_seeded' }, 'firstTurnEvidence', 'ARCHIVE_STAGE_FORBIDDEN'],
    ['running source', { sourceRunState: 'RUN_STATE_RUNNING' }, 'sourceIdle', 'SOURCE_NOT_IDLE'],
    ['unknown source', { sourceRunState: 'unknown' }, 'sourceIdle', 'SOURCE_NOT_IDLE'],
    ['active bridge job', { activeBridgeJobCount: 1 }, 'noActiveBridgeJobs', 'ACTIVE_BRIDGE_JOBS'],
    ['pending approval', { pendingApprovalCount: 1 }, 'noPendingInteractions', 'PENDING_INTERACTIONS'],
    ['pending ask', { pendingAskCount: 1 }, 'noPendingInteractions', 'PENDING_INTERACTIONS'],
    ['composer dirty unknown', { composerCleanVerified: false }, 'composerDraftSnapshot', 'COMPOSER_DIRTY_UNKNOWN'],
    [
      'composer baseline missing',
      {
        draftRevision: 5,
        snapshotDraftRevision: undefined,
        draftDigest: undefined,
        snapshotDraftDigest: undefined,
      },
      'composerDraftSnapshot',
      'COMPOSER_DIRTY_UNKNOWN',
    ],
    ['composer edited after snapshot', { draftRevision: 6 }, 'composerDraftSnapshot', 'DRAFT_EDITED_AFTER_SNAPSHOT'],
    ['manual takeover', { manuallyTakenOver: true }, 'userProtection', 'USER_PROTECTED'],
    ['protected session', { protectedSession: true }, 'userProtection', 'USER_PROTECTED'],
    ['restored by user', { restoredByUser: true }, 'userProtection', 'RESTORED_BY_USER'],
    ['host already archived', { hostAlreadyArchived: true }, 'hostNotArchived', 'HOST_ALREADY_ARCHIVED'],
    ['missing active job count', { activeBridgeJobCount: undefined }, 'noActiveBridgeJobs', 'ACTIVE_BRIDGE_JOBS'],
    ['missing pending counts', { pendingApprovalCount: undefined }, 'noPendingInteractions', 'PENDING_INTERACTIONS'],
  ];

  for (const [name, overrides, guard, reason] of cases) {
    const result = evaluateAutoArchiveEligibility(baseGuardCtx(overrides));
    assert.equal(result.eligible, false, name);
    assert.equal(result.archiveState, 'blocked', name);
    assert.equal(result.reasonCode, reason, name);
    assert.deepEqual(result.failedGuards, [guard], name);
  }
});

test('D-H policy: manual archive ignores pilot/composer but protects critical state; unarchive is always allowed', () => {
  const base = {
    sourceSessionId: SOURCE_ID,
    targetSessionId: TARGET_ID,
    workspaceMatch: true,
    sourceRunState: 'RUN_STATE_IDLE',
    activeBridgeJobCount: 0,
    pendingApprovalCount: 0,
    pendingAskCount: 0,
    pilotEffectiveActive: false,
    composerCleanVerified: false,
  };
  const allowed = evaluateManualArchiveAllowed(base);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.action, 'archive');
  assert.equal(allowed.archiveState, 'eligible');

  assert.equal(evaluateManualArchiveAllowed({ ...base, activeBridgeJobCount: 2 }).allowed, false);
  assert.equal(evaluateManualArchiveAllowed({ ...base, pendingApprovalCount: 1 }).allowed, false);
  assert.equal(evaluateManualArchiveAllowed({ ...base, pendingAskCount: 1 }).allowed, false);
  assert.equal(
    evaluateManualArchiveAllowed({ ...base, sourceRunState: 'RUN_STATE_RUNNING' }).allowed,
    false,
  );
  assert.equal(evaluateManualArchiveAllowed({ ...base, sourceSessionId: '' }).allowed, false);
  assert.equal(evaluateManualArchiveAllowed({ ...base, targetSessionId: SOURCE_ID }).allowed, false);
  assert.equal(evaluateManualArchiveAllowed({ ...base, workspaceMatch: false }).allowed, false);

  for (const ctx of [
    {
      action: 'unarchive',
      sourceSessionId: 'same',
      targetSessionId: 'same',
      sourceRunState: 'RUN_STATE_RUNNING',
      activeBridgeJobCount: 5,
      pendingApprovalCount: 2,
      pendingAskCount: 2,
    },
    { unarchive: true },
  ]) {
    const result = evaluateManualArchiveAllowed(ctx);
    assert.equal(result.allowed, true);
    assert.equal(result.action, 'unarchive');
    assert.equal(result.alwaysAllowed, true);
  }

  const record = { archiveState: 'archived', oldSessionArchived: true, restoredByUser: false };
  const receipt = { restoredAt: '2026-12-30T05:00:00.000Z' };
  assert.equal(applyUnarchiveRestored(record, receipt), record);
  assert.equal(record.archiveState, 'restored');
  assert.equal(record.oldSessionArchived, false);
  assert.equal(record.restoredByUser, true);
  assert.deepEqual(record.unarchiveReceipt, receipt);
});

/* ------------------------------------------------------------------ *
 * 2. handoff draft state machine
 * ------------------------------------------------------------------ */

test('D-H handoff: archiveOldSession true -> false is explicitly reversible', async (t) => {
  const dir = tempDir(t);
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: TARGET_ID }),
    seedDraft: async () => {},
  });

  const started = await manager.startHandoff(
    handoffInput('toggle-archive', { archiveOldSession: true }),
  );
  assert.equal(started.ok, true);
  assert.equal(started.record.archiveOldSession, true);
  assert.equal(started.record.archiveState, 'pending');

  const unchecked = await manager.prepareDraft({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'toggle-archive',
    sourceSession: makeSource(),
    archiveOldSession: false,
  });
  assert.equal(unchecked.ok, true);
  assert.equal(unchecked.record.archiveOldSession, false);
  assert.equal(unchecked.record.archiveState, 'not_requested');

  const rechecked = await manager.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'toggle-archive',
    archiveOldSession: true,
  });
  assert.equal(rechecked.record.archiveOldSession, true);
  assert.equal(rechecked.record.archiveState, 'pending');

  const uncheckedAgain = await manager.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'toggle-archive',
    archiveOldSession: false,
  });
  assert.equal(uncheckedAgain.record.archiveOldSession, false);
  assert.equal(uncheckedAgain.record.archiveState, 'not_requested');

  const reloaded = new HandoffDraftManager({ stateDir: dir });
  const persisted = reloaded.getRecord(SOURCE_ID, 'toggle-archive');
  assert.equal(persisted.archiveOldSession, false);
  assert.equal(persisted.archiveState, 'not_requested');
});

test('D-H handoff: create_uncertain prevents a second empty session and reconciles', async (t) => {
  const dir = tempDir(t);
  let createCalls = 0;
  let seedCalls = 0;
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => {
      createCalls += 1;
      throw new Error('create timeout');
    },
    seedDraft: async () => {
      seedCalls += 1;
    },
  });

  const failed = await manager.startHandoff(handoffInput('uncertain'));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'SESSION_CREATE_FAILED');
  assert.equal(failed.status, 'create_uncertain');
  assert.equal(failed.step, 'create_uncertain');
  assert.equal(createCalls, 1);

  const blocked = await manager.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'uncertain',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'CREATE_UNCERTAIN_RECONCILE_REQUIRED');
  assert.equal(createCalls, 1, 'uncertain creation must not call createSession again');

  const reconciled = manager.reconcileCreatedSession({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'uncertain',
    targetSessionId: 'target-reconciled',
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.status, 'session_created');
  assert.equal(reconciled.targetSessionId, 'target-reconciled');
  assert.equal(createCalls, 1);

  const seeded = await manager.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'uncertain',
  });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.status, 'draft_seeded');
  assert.equal(seeded.targetSessionId, 'target-reconciled');
  assert.equal(createCalls, 1);
  assert.equal(seedCalls, 1);

  const record = manager.getRecord(SOURCE_ID, 'uncertain');
  assert.equal(record.createAttempts, 1);
  assert.equal(record.targetSessionId, 'target-reconciled');
  assert.equal(record.completedSteps.includes(HANDOFF_STATE.SESSION_CREATED), true);
  assert.equal(record.completedSteps.includes(HANDOFF_STATE.CREATE_UNCERTAIN), false);
});

test('D-H handoff: explicit markCreateUncertain / reconcileCreatedSession path', async (t) => {
  const dir = tempDir(t);
  let createCalls = 0;
  let seedCalls = 0;
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => {
      createCalls += 1;
      return { sessionId: 'must-not-create' };
    },
    seedDraft: async () => {
      seedCalls += 1;
    },
  });

  const prepared = await manager.prepareDraft(handoffInput('uncertain-manual'));
  assert.equal(prepared.step, HANDOFF_STATE.DRAFT_PREPARED);
  const uncertain = manager.markCreateUncertain({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'uncertain-manual',
    reason: 'timeout-without-idempotency-key',
  });
  assert.equal(uncertain.ok, true);
  assert.equal(uncertain.status, 'create_uncertain');
  assert.equal(uncertain.createUncertain.reason, 'timeout-without-idempotency-key');

  const blocked = await manager.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'uncertain-manual',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'CREATE_UNCERTAIN_RECONCILE_REQUIRED');
  assert.equal(createCalls, 0);

  const reconciled = manager.reconcileCreatedSession({
    handoffId: uncertain.handoffId,
    targetSessionId: 'target-manual',
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.targetSessionId, 'target-manual');
  assert.equal(reconciled.status, 'session_created');

  const seeded = await manager.startHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'uncertain-manual',
  });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.status, 'draft_seeded');
  assert.equal(createCalls, 0);
  assert.equal(seedCalls, 1);
});

test('D-H handoff: draft_copied and draft_seeded are strictly distinct', async (t) => {
  const dir = tempDir(t);
  let seedCalls = 0;
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: 'target-copy' }),
    seedDraft: async () => {
      seedCalls += 1;
    },
  });

  const copied = await manager.startHandoff(
    handoffInput('copy-track', { deliveryMethod: 'clipboard' }),
  );
  assert.equal(copied.ok, true);
  assert.equal(copied.status, 'session_created');
  assert.equal(copied.deliveryMethod, 'clipboard');
  assert.equal(copied.deliveryState, 'draft_copied');
  assert.equal(seedCalls, 0, 'clipboard delivery must not call the composer seed callback');
  assert.notEqual(copied.step, HANDOFF_STATE.DRAFT_SEEDED);

  const copyRecord = manager.getRecord(SOURCE_ID, 'copy-track');
  assert.equal(copyRecord.status, 'session_created');
  assert.equal(copyRecord.deliveryState, 'draft_copied');

  const copiedAgain = manager.markDraftCopied({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'copy-track',
  });
  assert.equal(copiedAgain.deliveryState, 'draft_copied');
  assert.notEqual(copiedAgain.deliveryState, 'draft_seeded');

  const wrongTrack = manager.markDraftSeeded({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'copy-track',
    readbackVerified: true,
  });
  assert.equal(wrongTrack.ok, false);
  assert.equal(wrongTrack.code, 'DELIVERY_METHOD_NOT_COMPOSER');
  assert.equal(manager.getRecord(SOURCE_ID, 'copy-track').deliveryState, 'draft_copied');

  const composer = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: 'target-composer' }),
    seedDraft: async () => ({ readbackVerified: false }),
  });
  const unverifiedSeed = await composer.startHandoff(
    handoffInput('composer-track', { deliveryMethod: 'composer' }),
  );
  assert.equal(unverifiedSeed.ok, false);
  assert.equal(unverifiedSeed.code, 'DRAFT_SEED_READBACK_UNVERIFIED');
  assert.equal(unverifiedSeed.status, 'session_created');
  assert.notEqual(unverifiedSeed.record.deliveryState, 'draft_seeded');

  const tooEarly = composer.markDraftSeeded({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'composer-track',
    readbackVerified: false,
  });
  assert.equal(tooEarly.ok, false);
  assert.equal(tooEarly.code, 'DRAFT_READBACK_UNVERIFIED');
  assert.equal(
    composer.getRecord(SOURCE_ID, 'composer-track').deliveryState,
    'not_delivered',
  );

  const seeded = composer.markDraftSeeded({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'composer-track',
    readbackVerified: true,
  });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.deliveryState, 'draft_seeded');
  assert.equal(seeded.status, 'draft_seeded');
});

test('D-H handoff: no sendFirstMessage receipt never verifies sentEvidence or auto-archive', async (t) => {
  const dir = tempDir(t);
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: 'target-no-send' }),
    seedDraft: async () => {},
  });
  const started = await manager.startHandoff(
    handoffInput('no-send', { archiveOldSession: true }),
  );
  assert.equal(started.status, HANDOFF_STATE.DRAFT_SEEDED);

  const sent = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'no-send',
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'SEND_FIRST_MESSAGE_UNAVAILABLE');
  assert.equal(sent.status, HANDOFF_STATE.DRAFT_SEEDED);
  const afterSend = manager.getRecord(SOURCE_ID, 'no-send');
  assert.equal(afterSend.sentEvidence.verified, false);
  assert.equal(afterSend.sentEvidence.reasonCode, 'SEND_FIRST_MESSAGE_UNAVAILABLE');
  assert.equal(afterSend.deliveryState, 'draft_seeded');

  const blocked = manager.evaluateArchive(
    archiveEvalInput('no-send', { deliveryState: 'sent' }),
  );
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.failedGuards.includes('firstTurnEvidence'));

  const evidence = manager.recordSentEvidence({
    handoffId: afterSend.handoffId,
    targetSessionId: 'target-no-send',
    firstTurnId: 'turn-dh-explicit',
    observedAt: '2026-12-30T01:02:03.000Z',
  });
  assert.equal(evidence.ok, true);
  assert.equal(evidence.sentEvidence.verified, true);
  const afterEvidence = manager.getRecord(SOURCE_ID, 'no-send');
  assert.equal(afterEvidence.status, HANDOFF_STATE.SENT);
  assert.equal(afterEvidence.deliveryState, 'sent');
  assert.equal(afterEvidence.sentEvidence.verified, true);

  const eligible = manager.evaluateArchive(archiveEvalInput('no-send'));
  assert.deepEqual(eligible, {
    eligible: true,
    archiveState: 'eligible',
    failedGuards: [],
  });
});

test('D-H handoff: send receipt without first-turn id is sent but unverified', async (t) => {
  const dir = tempDir(t);
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: 'target-ack' }),
    seedDraft: async () => {},
    sendFirstMessage: async () => ({ ok: true }),
  });
  await manager.startHandoff(handoffInput('ack-only', { archiveOldSession: true }));
  const sent = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'ack-only',
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.status, HANDOFF_STATE.SENT);
  assert.equal(sent.sentEvidence.verified, false);
  assert.equal(sent.sentEvidence.reasonCode, 'FIRST_TURN_EVIDENCE_REQUIRED');
  assert.equal(sent.deliveryState, 'sent');

  const blocked = manager.evaluateArchive(archiveEvalInput('ack-only'));
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.failedGuards.includes('firstTurnEvidence'));

  const incomplete = manager.recordSentEvidence({
    handoffId: sent.handoffId,
    targetSessionId: 'target-ack',
    firstTurnId: '',
    observedAt: '',
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, 'SENT_EVIDENCE_INVALID');
  assert.equal(incomplete.sentEvidence.verified, false);

  const realManager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: 'target-real' }),
    seedDraft: async () => {},
    sendFirstMessage: async () => ({
      ok: true,
      targetSessionId: 'target-real',
      firstTurnId: 'turn-dh-real',
      observedAt: '2026-12-30T03:00:00.000Z',
    }),
  });
  await realManager.startHandoff(handoffInput('real-receipt', { archiveOldSession: true }));
  const realSent = await realManager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'real-receipt',
  });
  assert.equal(realSent.ok, true);
  assert.equal(realSent.sentEvidence.verified, true);
  assert.equal(realSent.sentEvidence.firstTurnId, 'turn-dh-real');
  assert.equal(realSent.deliveryState, 'sent');
});

test('D-H handoff: archive result and user restore permanently block auto archive', async (t) => {
  const dir = tempDir(t);
  const manager = new HandoffDraftManager({
    stateDir: dir,
    createSession: async () => ({ sessionId: 'target-archive' }),
    seedDraft: async () => {},
    sendFirstMessage: async () => ({
      ok: true,
      targetSessionId: 'target-archive',
      firstTurnId: 'turn-dh-archive',
      observedAt: '2026-12-30T04:00:00.000Z',
    }),
  });
  await manager.startHandoff(handoffInput('archive', { archiveOldSession: true }));
  const sent = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'archive',
  });
  assert.equal(sent.sentEvidence.verified, true);

  const eligible = manager.evaluateArchive(archiveEvalInput('archive'));
  assert.equal(eligible.eligible, true);
  assert.equal(manager.getRecord(SOURCE_ID, 'archive').archiveState, 'eligible');

  const archived = manager.markArchiveResult({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'archive',
    archiveState: 'archived',
    receipt: { verified: true, hostArchiveVerified: true },
  });
  assert.equal(archived.ok, true);
  assert.equal(archived.archiveState, 'archived');
  const archivedRecord = manager.getRecord(SOURCE_ID, 'archive');
  assert.equal(archivedRecord.oldSessionArchived, true);
  assert.equal(archivedRecord.hostArchiveVerified, true);

  const restored = manager.markRestoredByUser({
    handoffId: archivedRecord.handoffId,
    receipt: { restoredAt: '2026-12-30T04:05:00.000Z' },
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.restoredByUser, true);
  const restoredRecord = manager.getRecord(SOURCE_ID, 'archive');
  assert.equal(restoredRecord.archiveState, 'restored');
  assert.equal(restoredRecord.oldSessionArchived, false);
  assert.equal(restoredRecord.restoredByUser, true);

  const rechecked = await manager.prepareDraft({
    sourceSessionId: SOURCE_ID,
    handoffKey: 'archive',
    sourceSession: makeSource(),
    archiveOldSession: true,
  });
  assert.equal(rechecked.record.archiveOldSession, true);
  assert.equal(rechecked.record.restoredByUser, true);

  const blocked = manager.evaluateArchive(archiveEvalInput('archive'));
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reasonCode, 'RESTORED_BY_USER');
  assert.ok(blocked.failedGuards.includes('userProtection'));
  assert.equal(manager.getRecord(SOURCE_ID, 'archive').archiveState, 'restored');

  const manual = manager.evaluateManualArchive({
    handoffId: archivedRecord.handoffId,
    sourceRunState: 'RUN_STATE_IDLE',
    activeBridgeJobCount: 0,
    pendingApprovalCount: 0,
    pendingAskCount: 0,
  });
  assert.equal(manual.allowed, true);
});

/* ------------------------------------------------------------------ *
 * 3. session manager host archive evidence
 * ------------------------------------------------------------------ */

test('D-H session-manager: local fold/host flags never masquerade as verified host archive', (t) => {
  const dir = tempDir(t, 'dsh-dh-session-');
  const statePath = path.join(dir, 'session-manager.json');
  const manager = new BridgeSessionManager({ statePath });
  manager.upsertSession({ sessionId: 's1', cwd: path.join(dir, 'ws1') });
  manager.upsertSession({ sessionId: 's2', cwd: path.join(dir, 'ws2') });

  const localPreference = manager.setHostArchived('s1', true);
  assert.deepEqual(localPreference, {
    autoFold: false,
    pinned: false,
    hostArchived: true,
    manualTakeover: false,
  });
  assert.deepEqual(manager.getHostArchiveEvidence('s1'), {
    hostArchiveVerified: false,
    restoredByUser: false,
  });
  assert.equal(manager.getSession('s1').hostArchiveVerified, false);
  assert.equal(manager.getSession('s1').restoredByUser, false);

  manager.setAutoFold('s2', true);
  assert.equal(manager.getDisplayPreference('s2').autoFold, true);
  assert.equal(manager.getDisplayPreference('s2').hostArchived, false);
  assert.equal(manager.getHostArchiveEvidence('s2').hostArchiveVerified, false);
  assert.equal(manager.getSession('s2').hostArchiveVerified, false);

  const autoFoldReceipt = manager.confirmHostArchiveReceipt('s2', {
    autoFold: true,
    archived: true,
    verified: true,
  });
  assert.equal(autoFoldReceipt.ok, false);
  assert.equal(autoFoldReceipt.code, 'HOST_ARCHIVE_AUTOFOLD_NOT_READBACK');
  assert.equal(manager.getDisplayPreference('s2').hostArchived, false);
  assert.equal(manager.getHostArchiveEvidence('s2').hostArchiveVerified, false);

  const confirmed = manager.confirmHostArchiveReceipt('s1', {
    source: 'GetConversation',
    conversation: { archived: true },
    verified: true,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.hostArchiveVerified, true);
  assert.equal(confirmed.restoredByUser, false);
  assert.equal(manager.getDisplayPreference('s1').hostArchived, true);
  assert.deepEqual(manager.getHostArchiveEvidence('s1'), {
    hostArchiveVerified: true,
    restoredByUser: false,
  });
  assert.deepEqual(
    Object.keys(manager.getDisplayPreference('s1')).sort(),
    ['autoFold', 'hostArchived', 'manualTakeover', 'pinned'],
  );

  const reopened = new BridgeSessionManager({ statePath });
  reopened.upsertSession({ sessionId: 's1', cwd: path.join(dir, 'ws1') });
  reopened.upsertSession({ sessionId: 's2', cwd: path.join(dir, 'ws2') });
  assert.deepEqual(reopened.getHostArchiveEvidence('s1'), {
    hostArchiveVerified: true,
    restoredByUser: false,
  });
  assert.equal(reopened.getSession('s1').hostArchiveVerified, true);
  assert.deepEqual(
    Object.keys(reopened.getDisplayPreference('s1')).sort(),
    ['autoFold', 'hostArchived', 'manualTakeover', 'pinned'],
  );

  const restored = reopened.confirmHostArchiveReceipt('s1', {
    archived: false,
    verified: true,
    restoredByUser: true,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.hostArchived, false);
  assert.equal(restored.restoredByUser, true);
  assert.deepEqual(reopened.getHostArchiveEvidence('s1'), {
    hostArchiveVerified: true,
    restoredByUser: true,
  });

  const missingFlag = reopened.confirmHostArchiveReceipt('s1', { verified: true });
  assert.equal(missingFlag.ok, false);
  assert.equal(missingFlag.code, 'HOST_ARCHIVE_UNVERIFIED');

  const direct = reopened.setHostArchived('s2', true, {
    archived: true,
    verified: true,
  });
  assert.equal(direct.hostArchived, true);
  assert.deepEqual(reopened.getHostArchiveEvidence('s2'), {
    hostArchiveVerified: true,
    restoredByUser: false,
  });
});

/* ------------------------------------------------------------------ *
 * 4. cross-repo portability and forbidden-literal contract
 * ------------------------------------------------------------------ */

test('D-H portability: archive-policy.mjs is LF-identical across both repos with no forbidden literal', t => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const localPath = path.join(here, '..', 'dsh-plugin', 'lib', 'core', 'archive-policy.mjs');
  const peerPath = path.join(
    here,
    '..',
    '..',
    'dsh-agy-bridge',
    'dsh-plugin',
    'lib',
    'archive-policy.mjs',
  );
  const local = fs.readFileSync(localPath, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(local.includes('codex_'), false);
  assert.equal(local.includes('/bridge/peer/codex'), false);

  const peerRoot = path.join(here, '..', '..', 'dsh-agy-bridge');
  if (!fs.existsSync(peerRoot)) {
    t.diagnostic('Standalone checkout. Only local portability checks apply.');
    return;
  }
  const peer = fs.readFileSync(peerPath, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(local, peer, 'archive-policy.mjs must be LF-normalized byte-identical');
  const bridgeHandoff = fs.readFileSync(path.join(peerRoot, 'dsh-plugin', 'lib', 'handoff-draft.mjs'), 'utf8');
  assert.equal(bridgeHandoff.includes('codex_'), false);
});
