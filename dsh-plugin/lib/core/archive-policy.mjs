/**
 * Old-session archive safety policy (Batch D / D-4 and Chunk H).
 *
 * This is a pure, dependency-free policy layer. It never touches the
 * filesystem and never performs host calls. The same source is kept
 * byte-identical (after LF normalisation) in both product repositories.
 *
 * Automatic archiving is intentionally paranoid. All ten guards must pass and
 * a first-turn start receipt is mandatory. Copying a draft, seeding a composer,
 * creating an empty target session or observing a timeout all fail closed.
 * Manual one-click archive/restore stays available so the user always keeps a
 * recovery path.
 */

export const ARCHIVE_STATES = Object.freeze([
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

export const ARCHIVE_GUARD_IDS = Object.freeze([
  'pilotEffectiveActive',
  'archiveOldSession',
  'sessionIdentity',
  'firstTurnEvidence',
  'sourceIdle',
  'noActiveBridgeJobs',
  'noPendingInteractions',
  'composerDraftSnapshot',
  'userProtection',
  'hostNotArchived',
]);

export const ARCHIVE_ACTIVE_JOB_STATUSES = Object.freeze([
  'queued',
  'starting',
  'running',
  'waiting_input',
  'finalizing',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function trimText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeIdentifier(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function normalizeObservedAt(value) {
  if (value === undefined || value === null) return '';
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  }
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function pickValue(source, keys) {
  if (!isPlainObject(source)) return { found: false, value: undefined };
  for (const key of keys) {
    if (!hasOwn(source, key)) continue;
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    return { found: true, value };
  }
  return { found: false, value: undefined };
}

function resolveCount(source, countKeys, arrayKeys) {
  for (const key of countKeys) {
    if (!hasOwn(source, key)) continue;
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  for (const key of arrayKeys) {
    if (!hasOwn(source, key)) continue;
    const value = source[key];
    if (Array.isArray(value)) return value.length;
  }
  return null;
}

function isExactIdleRunState(value) {
  let candidate = value;
  if (typeof candidate === 'string') candidate = candidate.trim();
  if (candidate === 'RUN_STATE_IDLE' || candidate === 'idle') return true;
  if (isPlainObject(candidate)) {
    if (candidate.exactIdle === true) return true;
    const nested = candidate.state ?? candidate.runState ?? candidate.value;
    return nested === 'RUN_STATE_IDLE' || nested === 'idle';
  }
  return false;
}

function resolveDraftRevisionPair(source) {
  const snapshotObject = isPlainObject(source.draftSnapshot) ? source.draftSnapshot : null;
  const current = pickValue(source, [
    'draftRevision',
    'currentDraftRevision',
    'composerDraftRevision',
    'composerRevision',
  ]);
  let snapshot = pickValue(source, [
    'snapshotDraftRevision',
    'draftSnapshotRevision',
    'baselineDraftRevision',
  ]);
  if (!snapshot.found && snapshotObject) {
    snapshot = pickValue(snapshotObject, ['revision', 'draftRevision', 'value']);
  }
  return { current, snapshot };
}

function resolveDraftDigestPair(source) {
  const snapshotObject = isPlainObject(source.draftSnapshot) ? source.draftSnapshot : null;
  const current = pickValue(source, [
    'draftDigest',
    'currentDraftDigest',
    'composerDraftDigest',
    'composerDigest',
  ]);
  let snapshot = pickValue(source, [
    'snapshotDraftDigest',
    'draftSnapshotDigest',
    'baselineDraftDigest',
  ]);
  if (!snapshot.found && snapshotObject) {
    snapshot = pickValue(snapshotObject, ['digest', 'draftDigest', 'value']);
  }
  return { current, snapshot };
}

function hasUnsnapshottedDraft(source) {
  if (source.hasUnsnapshottedDraft === true || source.unsnapshottedDraft === true) return true;
  const count = source.unsnapshottedDraftCount;
  if (typeof count === 'number' && Number.isFinite(count) && count > 0) return true;
  const drafts = source.unsnapshottedDrafts;
  if (Array.isArray(drafts) && drafts.length > 0) return true;
  return false;
}

function evaluateComposerDraftGuard(source) {
  if (source.composerCleanVerified !== true) {
    return { ok: false, reasonCode: 'COMPOSER_DIRTY_UNKNOWN' };
  }
  if (hasUnsnapshottedDraft(source)) {
    return { ok: false, reasonCode: 'UNSNAPSHOTTED_DRAFT' };
  }

  const revision = resolveDraftRevisionPair(source);
  const digest = resolveDraftDigestPair(source);
  const revisionPresent = revision.current.found && revision.snapshot.found;
  const digestPresent = digest.current.found && digest.snapshot.found;
  const revisionMatch = revisionPresent
    && String(revision.current.value) === String(revision.snapshot.value);
  const digestMatch = digestPresent
    && String(digest.current.value) === String(digest.snapshot.value);

  if (!revisionPresent && !digestPresent) {
    return { ok: false, reasonCode: 'COMPOSER_DIRTY_UNKNOWN' };
  }
  if ((revisionPresent && !revisionMatch) || (digestPresent && !digestMatch)) {
    return { ok: false, reasonCode: 'DRAFT_EDITED_AFTER_SNAPSHOT' };
  }
  if (!revisionMatch && !digestMatch) {
    return { ok: false, reasonCode: 'COMPOSER_DIRTY_UNKNOWN' };
  }
  return { ok: true };
}

/**
 * Evaluate the ten preconditions for automatic old-session archiving.
 *
 * Every guard is mandatory. A single failure returns:
 *   `{ eligible: false, archiveState: 'blocked', reasonCode, failedGuards }`
 * with all failed guard ids listed in declaration order. Missing evidence
 * never defaults to success; in particular an unobservable source composer
 * returns `COMPOSER_DIRTY_UNKNOWN` and can only be overridden through the
 * explicit manual archive path.
 *
 * @param {Record<string, any>} [ctx]
 * @returns {{ eligible: boolean, archiveState: 'eligible' | 'blocked',
 *   reasonCode?: string, failedGuards: string[] }}
 */
export function evaluateAutoArchiveEligibility(ctx = {}) {
  const source = isPlainObject(ctx) ? ctx : {};
  const failedGuards = [];
  let reasonCode = null;

  const fail = (guard, code) => {
    failedGuards.push(guard);
    if (reasonCode === null) reasonCode = code;
  };

  // Guard 1: the global default-off pilot must be effective and verified.
  if (source.pilotEffectiveActive !== true) {
    fail('pilotEffectiveActive', 'PILOT_INACTIVE');
  }

  // Guard 2: per-handoff explicit checkbox, never inferred.
  if (source.archiveOldSession !== true) {
    fail('archiveOldSession', 'ARCHIVE_NOT_SELECTED');
  }

  // Guard 3: both identities present, distinct, and same workspace.
  const sourceSessionId = normalizeIdentifier(source.sourceSessionId ?? source.sourceId);
  const targetSessionId = normalizeIdentifier(source.targetSessionId ?? source.targetId);
  if (sourceSessionId === '' || targetSessionId === '') {
    fail('sessionIdentity', 'SESSION_IDENTITY_MISSING');
  } else if (sourceSessionId === targetSessionId) {
    fail('sessionIdentity', 'SESSION_IDENTITY_SAME');
  } else if (source.workspaceMatch !== true) {
    fail('sessionIdentity', 'WORKSPACE_MISMATCH');
  }

  // Guard 4: real first-turn start evidence, only after the draft was sent.
  const evidence = isPlainObject(source.sentEvidence) ? source.sentEvidence : null;
  const deliveryState = trimText(
    source.deliveryState ?? source.deliveryStage ?? source.stage ?? source.status,
  );
  const forbiddenStage = deliveryState === 'draft_copied' || deliveryState === 'draft_seeded';
  const evidenceTarget = evidence ? normalizeIdentifier(evidence.targetSessionId) : '';
  const evidenceFirstTurn = evidence ? normalizeIdentifier(evidence.firstTurnId) : '';
  const evidenceObservedAt = evidence ? normalizeObservedAt(evidence.observedAt) : '';
  if (forbiddenStage) {
    fail('firstTurnEvidence', 'ARCHIVE_STAGE_FORBIDDEN');
  } else if (
    !evidence
    || evidence.verified !== true
    || evidenceTarget === ''
    || evidenceTarget !== targetSessionId
    || evidenceFirstTurn === ''
    || evidenceObservedAt === ''
  ) {
    fail('firstTurnEvidence', 'SENT_EVIDENCE_REQUIRED');
  }

  // Guard 5: exact idle source run state. Unknown/running are never idle.
  if (!isExactIdleRunState(source.sourceRunState)) {
    fail('sourceIdle', 'SOURCE_NOT_IDLE');
  }

  // Guard 6: zero in-flight bridge jobs.
  const activeJobCount = resolveCount(
    source,
    ['activeBridgeJobCount', 'inFlightActiveJobCount'],
    ['activeBridgeJobs', 'activeBridgeJobRefs'],
  );
  if (activeJobCount === null || activeJobCount !== 0) {
    fail('noActiveBridgeJobs', 'ACTIVE_BRIDGE_JOBS');
  }

  // Guard 7: zero pending approvals and zero pending asks.
  const pendingApprovals = resolveCount(
    source,
    ['pendingApprovalCount', 'approvalCount'],
    ['pendingApprovals'],
  );
  const pendingAsks = resolveCount(source, ['pendingAskCount', 'askCount'], ['pendingAsks']);
  if (
    pendingApprovals === null
    || pendingAsks === null
    || pendingApprovals !== 0
    || pendingAsks !== 0
  ) {
    fail('noPendingInteractions', 'PENDING_INTERACTIONS');
  }

  // Guard 8: reliable source composer snapshot evidence.
  const composer = evaluateComposerDraftGuard(source);
  if (!composer.ok) {
    fail('composerDraftSnapshot', composer.reasonCode);
  }

  // Guard 9: user protection and permanent post-restore stop.
  if (
    source.manuallyTakenOver === true
    || source.protectedSession === true
    || source.restoredByUser === true
  ) {
    fail(
      'userProtection',
      source.restoredByUser === true ? 'RESTORED_BY_USER' : 'USER_PROTECTED',
    );
  }

  // Guard 10: the host must be re-read and must not already be archived.
  if (source.hostAlreadyArchived === true) {
    fail('hostNotArchived', 'HOST_ALREADY_ARCHIVED');
  }

  if (failedGuards.length === 0) {
    return { eligible: true, archiveState: 'eligible', failedGuards: [] };
  }
  return {
    eligible: false,
    archiveState: 'blocked',
    reasonCode: reasonCode || 'AUTO_ARCHIVE_BLOCKED',
    failedGuards,
  };
}

function isUnarchiveAction(source) {
  if (source.unarchive === true || source.restored === true) return true;
  const action = trimText(
    source.action ?? source.operation ?? source.requestedAction ?? source.manualAction,
  ).toLowerCase();
  return action === 'unarchive'
    || action === 'restore'
    || action === 'restored'
    || action === 'cancel_archive';
}

/**
 * Evaluate a user-initiated one-click archive. This path deliberately does
 * not depend on the default-off pilot or on the source composer probe. It
 * still protects session identity, explicit workspace mismatches, a running
 * source, in-flight bridge jobs and pending interactions. Restoring
 * (`unarchive`) is always allowed so the user keeps the final recovery right.
 *
 * @param {Record<string, any>} [ctx]
 * @returns {{ allowed: boolean, action: 'archive' | 'unarchive',
 *   archiveState: string, reasonCode: string | null, failedGuards: string[],
 *   alwaysAllowed?: boolean }}
 */
export function evaluateManualArchiveAllowed(ctx = {}) {
  const source = isPlainObject(ctx) ? ctx : {};

  if (isUnarchiveAction(source)) {
    return {
      allowed: true,
      action: 'unarchive',
      archiveState: 'restoring',
      reasonCode: null,
      failedGuards: [],
      alwaysAllowed: true,
    };
  }

  const failedGuards = [];
  let reasonCode = null;
  const fail = (guard, code) => {
    failedGuards.push(guard);
    if (reasonCode === null) reasonCode = code;
  };

  const sourceSessionId = normalizeIdentifier(source.sourceSessionId ?? source.sourceId);
  const targetSessionId = normalizeIdentifier(source.targetSessionId ?? source.targetId);
  if (sourceSessionId === '' || targetSessionId === '') {
    fail('sessionIdentity', 'SESSION_IDENTITY_MISSING');
  } else if (sourceSessionId === targetSessionId) {
    fail('sessionIdentity', 'SESSION_IDENTITY_SAME');
  }
  if (source.workspaceMatch === false) {
    fail('workspaceMatch', 'WORKSPACE_MISMATCH');
  }

  // A missing run state is allowed for an explicit manual click; any known
  // non-idle state is still protected.
  const runState = source.sourceRunState;
  if (
    runState !== undefined
    && runState !== null
    && runState !== ''
    && !isExactIdleRunState(runState)
  ) {
    fail('sourceRunning', 'SOURCE_NOT_IDLE');
  }

  const activeJobCount = resolveCount(
    source,
    ['activeBridgeJobCount', 'inFlightActiveJobCount'],
    ['activeBridgeJobs', 'activeBridgeJobRefs'],
  );
  if (activeJobCount !== null && activeJobCount !== 0) {
    fail('activeBridgeJobs', 'ACTIVE_BRIDGE_JOBS');
  }

  const pendingApprovals = resolveCount(
    source,
    ['pendingApprovalCount', 'approvalCount'],
    ['pendingApprovals'],
  );
  if (pendingApprovals !== null && pendingApprovals !== 0) {
    fail('pendingApprovals', 'PENDING_APPROVALS');
  }
  const pendingAsks = resolveCount(source, ['pendingAskCount', 'askCount'], ['pendingAsks']);
  if (pendingAsks !== null && pendingAsks !== 0) {
    fail('pendingAsks', 'PENDING_ASKS');
  }

  if (failedGuards.length > 0) {
    return {
      allowed: false,
      action: 'archive',
      archiveState: 'blocked',
      reasonCode: reasonCode || 'MANUAL_ARCHIVE_BLOCKED',
      failedGuards,
    };
  }
  return {
    allowed: true,
    action: 'archive',
    archiveState: 'eligible',
    reasonCode: null,
    failedGuards: [],
  };
}

/**
 * Mark a handoff as restored by the user. This is the permanent guard that
 * prevents the same handoff from ever being auto-archived again. It also
 * clears the host-archived flag and leaves an optional unarchive receipt.
 *
 * @param {Record<string, any>} record
 * @param {unknown} [receipt]
 * @returns {Record<string, any>} the same record for convenient chaining
 */
export function applyUnarchiveRestored(record, receipt) {
  if (!isPlainObject(record)) return record;
  record.archiveState = 'restored';
  record.oldSessionArchived = false;
  record.restoredByUser = true;
  if (receipt !== undefined) record.unarchiveReceipt = receipt;
  return record;
}
